"""Drop-in replacement for Python's standard library ``csv`` module.

Usage::

    from supacsv import csv

Standard readers and writers use native paths for supported inputs and dialects.
"""

from __future__ import annotations

import csv as _stdlib_csv
import io
import sys
from _csv import Error as _builtin_error
from _csv import Writer as _CSVWriter
from _csv import field_size_limit as _builtin_field_size_limit
from _csv import reader as _builtin_reader
from _csv import writer as _builtin_writer
from collections.abc import Iterable, Iterator
from functools import partial
from types import FunctionType, MethodType
from typing import Any, cast

from . import _core

QUOTE_ALL = _stdlib_csv.QUOTE_ALL
QUOTE_MINIMAL = _stdlib_csv.QUOTE_MINIMAL
QUOTE_NONE = _stdlib_csv.QUOTE_NONE
QUOTE_NONNUMERIC = _stdlib_csv.QUOTE_NONNUMERIC
Dialect = _stdlib_csv.Dialect
Error = _stdlib_csv.Error
Sniffer = _stdlib_csv.Sniffer
excel = _stdlib_csv.excel
excel_tab = _stdlib_csv.excel_tab
field_size_limit = _stdlib_csv.field_size_limit
get_dialect = _stdlib_csv.get_dialect
list_dialects = _stdlib_csv.list_dialects
register_dialect = _stdlib_csv.register_dialect
unix_dialect = _stdlib_csv.unix_dialect
unregister_dialect = _stdlib_csv.unregister_dialect

__version__: str = getattr(_stdlib_csv, "__version__")
__all__ = list(_stdlib_csv.__all__)  # pyright: ignore[reportUnsupportedDunderAll]

if sys.version_info >= (3, 12):
    QUOTE_STRINGS: int = getattr(_stdlib_csv, "QUOTE_STRINGS")
    QUOTE_NOTNULL: int = getattr(_stdlib_csv, "QUOTE_NOTNULL")


_READER_STRING_QUOTING = (QUOTE_MINIMAL, QUOTE_ALL)


_DICT_QUOTE_MODES = {QUOTE_ALL, QUOTE_NONNUMERIC, QUOTE_NONE}
if sys.version_info >= (3, 12):
    _DICT_QUOTE_MODES.update((QUOTE_STRINGS, QUOTE_NOTNULL))


def _is_rfc4180_fast_dialect(
    resolved: Any, quoting_modes: tuple[int, ...] = (QUOTE_MINIMAL,)
) -> bool:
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
        and resolved.quoting in quoting_modes
        and not bool(resolved.strict)
    )


_FastReader = _core.CSVReader


def reader(*args: Any, **fmtparams: Any) -> Iterator[list[str]]:
    """Read one CSV record at a time from an iterable of text lines."""
    if not 1 <= len(args) <= 2 or _stdlib_csv.reader is not _builtin_reader:
        return _stdlib_csv.reader(*args, **fmtparams)

    source = args[0]
    source_type = type(source)
    if source_type is list or source_type is tuple:
        lines = iter(source)
    elif source_type is io.TextIOWrapper or source_type is io.StringIO:
        lines = source
    else:
        return _stdlib_csv.reader(*args, **fmtparams)

    # Files are already iterators. Calling iter(file) separately can invoke
    # buffer.closed a second time before validating the named dialect.
    fallback = _builtin_reader(lines, *args[1:], **fmtparams)
    file_guard = None
    if source_type is io.TextIOWrapper:
        # Custom buffers and codecs can re-enter the reader inside next(file).
        # Delegate those calls to the active runtime's _csv implementation.
        buffer = source.buffer
        buffer_type = type(buffer)
        if buffer_type is io.BufferedReader or buffer_type is io.BufferedRandom:
            attributes = buffer.__dict__
            if type(attributes) is not dict or attributes:
                return fallback
            buffer = buffer.raw
        # BytesIO.read1 can be replaced even on exact instances. Ordinary
        # FileIO objects carry only their name in the instance dictionary.
        if type(buffer) is not io.FileIO:
            return fallback
        raw_attributes: Any = vars(buffer)
        if type(raw_attributes) is not dict or any(
            type(key) is not str or key != "name" for key in raw_attributes
        ):
            return fallback
        encoding = source.encoding
        errors = source.errors
        if (
            type(encoding) is not str
            or type(errors) is not str
            or encoding.lower()
            not in ("utf-8", "utf8", "utf-8-sig", "utf_8_sig", "ascii", "latin-1")
            or errors != "strict"
        ):
            return fallback
        file_guard = (fallback, source.buffer, buffer, next(iter(raw_attributes), None))
    resolved = fallback.dialect
    if not _is_rfc4180_fast_dialect(resolved, _READER_STRING_QUOTING):
        return fallback
    return _FastReader(
        lines,
        resolved,
        ord(resolved.delimiter),
        _builtin_field_size_limit,
        _builtin_error,
        sys.version_info < (3, 11),
        file_guard,
    )


class _BoundWriterTarget:
    __slots__ = ("write",)

    def __init__(self, write: Any) -> None:
        self.write = write


def writer(*args: Any, **fmtparams: Any) -> Any:
    """Serialize each record and send it to the target's write method."""
    if not 1 <= len(args) <= 2 or _stdlib_csv.writer is not _builtin_writer:
        return _stdlib_csv.writer(*args, **fmtparams)
    target = args[0]
    if len(args) == 1 and not fmtparams:
        return _core.default_writer(target, _builtin_writer)
    return _configured_writer(target, args[1:], fmtparams, dict_rows=False)


def _configured_writer(
    target: Any, dialects: tuple[Any, ...], options: dict[str, Any], *, dict_rows: bool
) -> Any:
    # _csv binds write before it validates any dialect or format arguments.
    write = getattr(target, "write", None)
    fallback = _builtin_writer(_BoundWriterTarget(write), *dialects, **options)
    resolved = fallback.dialect
    terminator = resolved.lineterminator
    if (
        type(terminator) is str
        and terminator == "\r\n"
        and _is_rfc4180_fast_dialect(resolved)
    ):
        return _core.MinimalWriter(
            write, _builtin_writer, ord(resolved.delimiter), fallback
        )
    # For exact string fields, ALL, NONNUMERIC, STRINGS and NOTNULL all quote
    # every value. NONE emits ordinary fields verbatim.
    if (
        dict_rows
        and type(terminator) is str
        and terminator in ("\r\n", "\n")
        and resolved.quoting in _DICT_QUOTE_MODES
        and resolved.quotechar == '"'
        and resolved.doublequote
        and not resolved.skipinitialspace
        and ord(resolved.delimiter) < 128
        and resolved.delimiter not in ('"', "\r", "\n")
        and ((escape := resolved.escapechar) is None or ord(escape) < 128)
    ):
        return _core.MinimalWriter(
            write,
            _builtin_writer,
            ord(resolved.delimiter),
            fallback,
            quote_strings=resolved.quoting != QUOTE_NONE,
            escapechar=None if escape is None else ord(escape),
            lf=terminator == "\n",
        )
    return fallback


_stdlib_dict_to_list: Any = vars(_stdlib_csv.DictWriter).get("_dict_to_list")
_stdlib_dict_writerow: Any = vars(_stdlib_csv.DictWriter).get("writerow")
if (
    type(_stdlib_dict_to_list) is not FunctionType
    or type(_stdlib_dict_writerow) is not FunctionType
    or _stdlib_dict_to_list.__globals__ is not vars(_stdlib_csv)
    or _stdlib_dict_to_list.__module__ != "csv"
    or _stdlib_dict_to_list.__code__.co_name != "_dict_to_list"
    or _stdlib_dict_to_list.__code__.co_filename
    != _stdlib_dict_writerow.__code__.co_filename
):
    # A preinstalled converter must bind through the writer instance.
    _stdlib_dict_to_list = object()


class DictWriter(_stdlib_csv.DictWriter):  # type: ignore[type-arg]
    """Write mappings in fieldname order using the active CSV dialect."""

    writer: Any
    extrasaction: Any
    _dict_to_list: Any

    def __init__(
        self,
        f: Any,
        fieldnames: Any,
        restval: Any = "",
        extrasaction: Any = "raise",
        dialect: Any = "excel",
        *args: Any,
        **kwds: Any,
    ) -> None:
        if (
            type(self) is DictWriter
            and (type(fieldnames) is list or type(fieldnames) is tuple)
            and type(extrasaction) is str
            and extrasaction in ("raise", "ignore")
            and not args
            and "csvfile" not in kwds
            and _stdlib_csv.writer is _builtin_writer
        ):
            self.fieldnames = fieldnames
            self.restval = restval
            # 3.12 began storing the result of lower() on the instance.
            self.extrasaction = (
                extrasaction.lower() if sys.version_info >= (3, 12) else extrasaction
            )
            self.writer = _configured_writer(f, (dialect,), kwds, dict_rows=True)
        else:
            super().__init__(
                f,
                fieldnames,
                restval,
                extrasaction,  # pyright: ignore[reportArgumentType]
                dialect,
                *args,
                **kwds,
            )

    def writerow(self, rowdict: Any) -> Any:
        return _dict_dispatch.writerow(self, rowdict)

    def writeheader(self) -> Any:
        if type(self) is DictWriter:
            attrs = _dict_dispatch.attrs(self)
            if (
                attrs is not None
                and type(writer := attrs.get("writer")) is _core.MinimalWriter
                and "writerow" not in attrs
                and "_dict_to_list" not in attrs
                and _dict_class_get("writerow") is _dict_writerow_method
                and _dict_class_get(
                    "_dict_to_list", _base_dict_class_get("_dict_to_list")
                )
                is _stdlib_dict_to_list
            ):
                return _dict_dispatch.header(self, writer, super().writeheader)
        return _stdlib_csv.DictWriter.writeheader(self)

    def writerows(self, rowdicts: Any) -> Any:
        if type(self) is not DictWriter:
            return _stdlib_csv.DictWriter.writerows(self, rowdicts)
        writer = self.writer
        write = writer.writerows
        convert = self._dict_to_list
        if (
            (type(writer) is _core.MinimalWriter or type(writer) is _CSVWriter)
            and type(convert) is MethodType
            and convert.__func__ is _stdlib_dict_to_list
            and convert.__self__ is self
        ):
            if type(writer) is _core.MinimalWriter:
                return _dict_dispatch.writerows(self, writer, convert, rowdicts)
            project = partial(_dict_dispatch.values, self, convert)
            return write(map(project, rowdicts))
        return write(map(convert, rowdicts))


_dict_writerow_method = DictWriter.writerow
_dict_class_get = vars(DictWriter).get
_dict_dispatch = _core.DictWriterDispatch(
    DictWriter, _stdlib_csv.DictWriter, _stdlib_dict_to_list, MethodType, _CSVWriter
)
_base_dict_class_get = vars(_stdlib_csv.DictWriter).get


class DictReader(_stdlib_csv.DictReader):  # type: ignore[type-arg]
    """Read each record as a dictionary, using the same cursor as ``.reader``."""

    def __init__(
        self,
        f: Iterable[str],
        fieldnames: Iterable[Any] | None = None,
        restkey: Any = None,
        restval: Any = None,
        dialect: str | type[Dialect] | Dialect = "excel",
        *args: Any,
        **kwds: Any,
    ) -> None:
        if (
            sys.version_info >= (3, 12)
            and fieldnames is not None
            and iter(fieldnames) is fieldnames
        ):
            fieldnames = list(fieldnames)
        self._fieldnames = fieldnames
        self.restkey = restkey
        self.restval = restval
        self.reader: Any = reader(f, dialect, *args, **kwds)
        self.dialect = dialect
        self.line_num = 0

    def __next__(self) -> dict[Any, Any]:
        if self.line_num == 0:
            self.fieldnames
        return _dict_reader_next(self)


def _finish_dict_row(owner: DictReader, row: Any) -> dict[Any, Any]:
    # On trailing blanks stdlib leaves line_num at the first blank.
    while row == []:
        row = next(owner.reader)
    fields = cast(Any, owner.fieldnames)
    result = dict(zip(fields, row))
    # A key callback can replace any of these attributes while building result.
    fields = cast(Any, owner.fieldnames)
    lf = len(fields)
    lr = len(row)
    if lf < lr:
        result[owner.restkey] = row[lf:]
    elif lf > lr:
        fields = cast(Any, owner.fieldnames)
        for key in fields[lr:]:
            result[key] = owner.restval
    return result


def _read_dict_row(owner: DictReader, current: Any) -> dict[Any, Any]:
    row = next(current)
    owner.line_num = owner.reader.line_num
    return _finish_dict_row(owner, row)


_dict_reader_next = _core.DictReaderMethods(
    DictReader,
    _stdlib_csv.DictReader.__next__,
    _read_dict_row,
    _finish_dict_row,
    vars(_stdlib_csv.DictReader)["fieldnames"],
    sys.version_info.minor
    if sys.implementation.name == "cpython"
    and (3, 12) <= sys.version_info[:2] <= (3, 15)
    and "t" not in getattr(sys, "abiflags", "")
    else 0,
).next
