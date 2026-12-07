from __future__ import annotations

import builtins as _builtins
import os
from collections.abc import Callable, Iterator, Sequence
from typing import Any

class DictReaderMethods:
    def __init__(
        self,
        canonical_type: type[Any],
        stdlib_next: Callable[..., Any],
        read_row: Callable[..., Any],
        finish_row: Callable[..., Any],
        fieldnames_descriptor: Any,
        tag_minor: int,
    ) -> None: ...
    def next(self, owner: Any) -> dict[Any, Any]: ...

class CSVReader:
    def __init__(
        self,
        lines: Iterator[str],
        dialect: Any,
        delimiter: int,
        field_size_limit: Callable[[], int],
        error: type[Exception],
        python_310: bool,
        file: tuple[Any, Any, Any, Any] | None = None,
    ) -> None: ...
    @property
    def line_num(self) -> int: ...
    @property
    def dialect(self) -> Any: ...
    def __iter__(self) -> CSVReader: ...
    def __next__(self) -> list[str]: ...

class DictWriterDispatch:
    def __init__(
        self,
        canonical: Any,
        base: Any,
        converter: Any,
        method_type: Any,
        csv_writer: Any,
    ) -> None: ...
    def attrs(self, owner: Any) -> dict[Any, Any] | None: ...
    def writerow(self, owner: Any, rowdict: Any) -> Any: ...
    def writerows(self, owner: Any, writer: Any, convert: Any, rows: Any) -> None: ...
    def header(self, owner: Any, writer: Any, fallback: Any) -> Any: ...
    def values(self, owner: Any, convert: Any, row: Any) -> Any: ...

def default_writer(target: Any, factory: Any) -> MinimalWriter: ...

class MinimalWriter:
    def __init__(
        self,
        write: Any,
        fallback_factory: Any,
        delimiter: int = 44,
        fallback: Any = None,
        *,
        quote_strings: bool | None = None,
        escapechar: int | None = None,
        lf: bool = False,
    ) -> None: ...
    @property
    def dialect(self) -> Any: ...
    def writerow(self, row: Any, /) -> Any: ...
    def writerows(self, rows: Any, /) -> None: ...

class StreamReader:
    @property
    def line_num(self) -> int: ...
    def __iter__(self) -> StreamReader: ...
    def __next__(self) -> Any: ...
    def close(self) -> None: ...
    def __enter__(self) -> StreamReader: ...
    def __exit__(
        self,
        exc_type: Any = None,
        exc_val: Any = None,
        exc_tb: Any = None,
    ) -> None: ...

class AsyncStreamFeed:
    def feed(
        self, chunk: str | _builtins.bytes | bytearray | memoryview
    ) -> list[Any]: ...
    def finish(self) -> list[Any]: ...
    @property
    def limit_reached(self) -> bool: ...

class StreamEncoder:
    def __init__(
        self,
        rows: Any,
        *,
        delimiter: str | None = None,
        newline: str | None = None,
        header: bool | Sequence[str] | None = None,
        batch_size: int = 1024,
        as_bytes: bool = False,
    ) -> None: ...
    def __iter__(self) -> StreamEncoder: ...
    def __next__(self) -> Any: ...

def parse_bytes(
    source: _builtins.bytes | bytearray | memoryview,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[str], Any]] | None = None,
    columns: Sequence[str] | None = None,
    layout: str = "rows",
    skip: int = 0,
    limit: int | None = None,
    frozen: bool = False,
    packed: bool | None = None,
) -> Any: ...
def parse_str(
    source: str,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[str], Any]] | None = None,
    columns: Sequence[str] | None = None,
    layout: str = "rows",
    skip: int = 0,
    limit: int | None = None,
    frozen: bool = False,
    packed: bool | None = None,
) -> Any: ...
def parse_path(
    path: str | os.PathLike[str],
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[str], Any]] | None = None,
    columns: Sequence[str] | None = None,
    layout: str = "rows",
    skip: int = 0,
    limit: int | None = None,
    frozen: bool = False,
    packed: bool | None = None,
) -> Any: ...
def detect_delimiter_py(
    source: str | _builtins.bytes | bytearray | memoryview,
) -> str: ...
def detect_newline_py(
    source: str | _builtins.bytes | bytearray | memoryview,
) -> str: ...
def stringify_py(
    data: Any,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[Any], Any]] | None = None,
    layout: str | None = None,
) -> str: ...
def bytes_py(
    data: Any,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[Any], Any]] | None = None,
    layout: str | None = None,
) -> _builtins.bytes: ...
def encode_batch_py(
    batch: Any,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[Any], Any]] | None = None,
    emit_header: bool | None = None,
    prepend_newline: bool = False,
    explicit_keys: list[str] | None = None,
    as_bytes: bool = False,
    layout: str | None = None,
) -> tuple[Any, list[str] | None]: ...
def dump_path_py(
    data: Any,
    path: str,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[Any], Any]] | None = None,
    layout: str | None = None,
) -> None: ...
def dump_stream_path_py(
    rows: Any,
    path: str,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    batch_size: int = 1024,
) -> None: ...
def create_stream_reader(
    source: Any,
    *,
    mode: str = "auto",
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[str], Any]] | None = None,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
    preserve_empty: bool = False,
    strip_bom: bool = True,
    frozen: bool = False,
) -> StreamReader: ...
def create_async_stream_feed(
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[str], Any]] | None = None,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
    frozen: bool = False,
) -> AsyncStreamFeed: ...
