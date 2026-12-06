"""Drop-in replacement for Python's standard library ``csv`` module.

Usage::

    from supacsv import csv

Routes standard RFC 4180 ``reader`` and ``DictReader`` streams over text files
through ``supacsv``'s Rust SIMD core, while preserving 100% stdlib ``csv``
semantics and falling back transparently to stdlib ``csv`` for custom dialects
and non-file iterables.
"""

from __future__ import annotations

import csv as _stdlib_csv
import io
import sys
from collections.abc import Iterable, Iterator, Sequence
from csv import (
    QUOTE_ALL,
    QUOTE_MINIMAL,
    QUOTE_NONE,
    QUOTE_NONNUMERIC,
    Dialect,
    DictWriter,
    Error,
    Sniffer,
    excel,
    excel_tab,
    field_size_limit,
    get_dialect,
    list_dialects,
    register_dialect,
    unix_dialect,
    unregister_dialect,
)
from typing import Any

from . import _core

__all__ = [
    "QUOTE_ALL",
    "QUOTE_MINIMAL",
    "QUOTE_NONE",
    "QUOTE_NONNUMERIC",
    "Dialect",
    "DictReader",
    "DictWriter",
    "Error",
    "Sniffer",
    "excel",
    "excel_tab",
    "field_size_limit",
    "get_dialect",
    "list_dialects",
    "reader",
    "register_dialect",
    "unix_dialect",
    "unregister_dialect",
    "writer",
]

if sys.version_info >= (3, 12):
    QUOTE_STRINGS: int = getattr(_stdlib_csv, "QUOTE_STRINGS")
    QUOTE_NOTNULL: int = getattr(_stdlib_csv, "QUOTE_NOTNULL")
    __all__.extend(["QUOTE_STRINGS", "QUOTE_NOTNULL"])

_DEFAULT_FIELD_SIZE_LIMIT = 131_072


def _resolve_dialect(
    dialect: str | type[Dialect] | Dialect,
    fmtparams: dict[str, Any],
) -> Any:
    """Validate and resolve dialect + fmtparams using stdlib's exact rules."""
    return _stdlib_csv.reader((), dialect=dialect, **fmtparams).dialect


def _is_rfc4180_fast_dialect(resolved: Any) -> bool:
    delim = resolved.delimiter
    return (
        isinstance(delim, str)
        and len(delim) == 1
        and ord(delim) < 128
        and delim not in ("\r", "\n", '"')
        and resolved.quotechar == '"'
        and bool(resolved.doublequote)
        and resolved.escapechar is None
        and not bool(resolved.skipinitialspace)
        and resolved.quoting == QUOTE_MINIMAL
        and not bool(resolved.strict)
    )


def _count_embedded_newlines(row: list[str]) -> int:
    extra = 0
    for cell in row:
        if "\n" in cell or "\r" in cell:
            extra += cell.count("\n") + cell.count("\r") - cell.count("\r\n")
    return extra


class _FastReader:
    """Stdlib-compatible CSV reader backed by supacsv's Rust SIMD stream core."""

    __slots__ = ("_stream", "dialect", "line_num")

    def __init__(self, csvfile: io.TextIOBase, resolved_dialect: Any) -> None:
        self.dialect: Any = resolved_dialect
        self.line_num: int = 0
        self._stream: _core.StreamReader = _core.create_stream_reader(
            csvfile,
            mode="read",
            delimiter=resolved_dialect.delimiter,
            newline="\n",
            header=False,
            cast=False,
            preserve_empty=True,
            strip_bom=False,
        )

    def __iter__(self) -> _FastReader:
        return self

    def __next__(self) -> list[str]:
        row: list[str] = next(self._stream)
        self.line_num += 1 + _count_embedded_newlines(row)
        return row


def reader(
    csvfile: Iterable[str],
    dialect: str | type[Dialect] | Dialect = "excel",
    **fmtparams: Any,
) -> Iterator[list[str]]:
    """Return a reader object that iterates over rows in ``csvfile``.

    Uses ``supacsv``'s Rust SIMD streaming engine for ``io.TextIOBase`` inputs
    with standard RFC 4180 dialects, and falls back to stdlib ``csv.reader``
    for custom dialects or arbitrary line iterables.
    """
    resolved = _resolve_dialect(dialect, fmtparams)
    if (
        isinstance(csvfile, io.TextIOBase)
        and _is_rfc4180_fast_dialect(resolved)
        and field_size_limit() >= _DEFAULT_FIELD_SIZE_LIMIT
    ):
        return _FastReader(csvfile, resolved)
    return _stdlib_csv.reader(csvfile, dialect=dialect, **fmtparams)


def writer(
    csvfile: Any,
    dialect: str | type[Dialect] | Dialect = "excel",
    **fmtparams: Any,
) -> Any:
    """Return a writer object responsible for converting data into delimited strings."""
    return _stdlib_csv.writer(csvfile, dialect=dialect, **fmtparams)


class DictReader:
    """Drop-in replacement for ``csv.DictReader`` backed by ``supacsv.csv.reader``."""

    def __init__(
        self,
        f: Iterable[str],
        fieldnames: Sequence[Any] | None = None,
        restkey: Any = None,
        restval: Any = None,
        dialect: str | type[Dialect] | Dialect = "excel",
        *args: Any,
        **kwds: Any,
    ) -> None:
        self._fieldnames: list[Any] | None = (
            list(fieldnames) if fieldnames is not None else None
        )
        self.restkey: Any = restkey
        self.restval: Any = restval
        self.reader: Any = reader(f, dialect, *args, **kwds)
        self.dialect: str | type[Dialect] | Dialect = dialect
        self.line_num: int = 0

    def __iter__(self) -> DictReader:
        return self

    @property
    def fieldnames(self) -> list[Any] | None:
        if self._fieldnames is None:
            try:
                self._fieldnames = next(self.reader)
            except StopIteration:
                pass
        self.line_num = self.reader.line_num
        return self._fieldnames

    @fieldnames.setter
    def fieldnames(self, value: Sequence[Any] | None) -> None:
        self._fieldnames = list(value) if value is not None else None

    def __next__(self) -> dict[Any, Any]:
        if self.line_num == 0:
            # Trigger lazy header reading on the first call, matching stdlib.
            _ = self.fieldnames
        row: list[str] = next(self.reader)
        self.line_num = self.reader.line_num

        # Match stdlib DictReader: skip completely empty rows.
        while row == []:
            row = next(self.reader)
            self.line_num = self.reader.line_num

        fields = self._fieldnames
        if fields is None:
            return {}

        lf = len(fields)
        lr = len(row)
        d: dict[Any, Any] = dict(zip(fields, row))
        if lf < lr:
            d[self.restkey] = row[lf:]
        elif lf > lr:
            for key in fields[lr:]:
                d[key] = self.restval
        return d
