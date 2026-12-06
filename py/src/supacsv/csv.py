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
from _csv import Dialect as _RegisteredDialect
from _csv import get_dialect as _registered_dialect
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


_FastReader = _core.CSVReader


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
        if sys.version_info < (3, 11):
            # A NUL on 3.10 discards the open record and consumes exactly one
            # source iterator item. Text chunks cannot reconstruct that boundary.
            return _FastReader(_stdlib_csv.reader(csvfile, dialect=resolved), resolved)
        stream = _core.create_stream_reader(
            csvfile,
            mode="read",
            delimiter=resolved.delimiter,
            newline="\n",
            header=False,
            cast=False,
            preserve_empty=True,
            strip_bom=False,
        )
        return _FastReader(stream, resolved)
    return _stdlib_csv.reader(csvfile, dialect=dialect, **fmtparams)


class _BoundWriterTarget:
    __slots__ = ("write",)

    def __init__(self, write: Any) -> None:
        self.write = write


_EXCEL = "excel"
_STDLIB_WRITER = _stdlib_csv.writer
_cached_excel: Any = None


def _fallback_writerow(write: Any, dialect: Any) -> Any:
    return _STDLIB_WRITER(_BoundWriterTarget(write), dialect=dialect).writerow


def writer(
    csvfile: Any,
    dialect: str | type[Dialect] | Dialect = _EXCEL,
    **fmtparams: Any,
) -> Any:
    """Return a writer object responsible for converting data into delimited strings."""
    global _cached_excel
    default_file = (
        dialect is _EXCEL
        and not fmtparams
        and (type(csvfile) is io.StringIO or type(csvfile) is io.TextIOWrapper)
        and _stdlib_csv.writer is _STDLIB_WRITER
    )
    if default_file:
        # Exact file instances can have their write method replaced. Capture
        # it before looking up the named dialect, in the order _csv uses.
        write = csvfile.write
        if not callable(write):
            return _STDLIB_WRITER(_BoundWriterTarget(write), dialect=dialect)
        registered = _registered_dialect(_EXCEL)
        if registered is _cached_excel:
            return _core.MinimalWriter(write, registered, 44, _fallback_writerow)
        fallback = _STDLIB_WRITER(_BoundWriterTarget(write), dialect=registered)
    else:
        # _csv looks up write before validating the dialect and accepts any callable.
        write = getattr(csvfile, "write", None)
        fallback = _stdlib_csv.writer(
            _BoundWriterTarget(write), dialect=dialect, **fmtparams
        )
    resolved = fallback.dialect
    terminator = resolved.lineterminator
    if (
        type(terminator) is str
        and terminator == "\r\n"
        and _is_rfc4180_fast_dialect(resolved)
    ):
        delimiter = ord(resolved.delimiter)
        if default_file and delimiter == 44 and type(resolved) is _RegisteredDialect:
            _cached_excel = resolved
        return _core.MinimalWriter(
            write, resolved, delimiter, _fallback_writerow, fallback.writerow
        )
    return fallback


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

        fields = self.fieldnames
        if fields is None:
            return {}
        if type(self) is DictReader and type(self.reader) is _FastReader:
            regular = _core.regular_dict_row(fields, row)
            if regular is not None:
                return regular

        d: dict[Any, Any] = dict(zip(fields, row))
        # A key's __hash__ can replace fieldnames, restkey, or restval.
        fields = self.fieldnames
        if fields is None:
            return d
        lf = len(fields)
        lr = len(row)
        if lf < lr:
            d[self.restkey] = row[lf:]
        elif lf > lr:
            fields = self.fieldnames
            if fields is not None:
                for key in fields[lr:]:
                    d[key] = self.restval
        return d
