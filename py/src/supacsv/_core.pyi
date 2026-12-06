from __future__ import annotations

import builtins as _builtins
from collections.abc import Callable, Iterator, Sequence
from typing import Any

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

class CSVReader:
    def __init__(self, stream: Iterator[list[str]], dialect: Any) -> None: ...
    @property
    def line_num(self) -> int: ...
    @property
    def dialect(self) -> Any: ...
    def __iter__(self) -> CSVReader: ...
    def __next__(self) -> list[str]: ...
    def _regular_dict_row(
        self, fields: list[Any], row: list[str]
    ) -> dict[Any, Any] | None: ...

class AsyncStreamFeed:
    def feed(
        self, chunk: str | _builtins.bytes | bytearray | memoryview
    ) -> list[Any]: ...
    def finish(self) -> list[Any]: ...
    @property
    def limit_reached(self) -> bool: ...

def regular_dict_row(fields: list[Any], row: list[str]) -> dict[Any, Any] | None: ...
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
) -> Any: ...
def parse_path(
    path: str,
    delimiter: str | None = None,
    newline: str | None = None,
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[str], Any]] | None = None,
    columns: Sequence[str] | None = None,
    layout: str = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> Any: ...
def detect_delimiter_py(
    source: str | _builtins.bytes | bytearray | memoryview,
) -> str: ...
def detect_newline_py(
    source: str | _builtins.bytes | bytearray | memoryview,
) -> str: ...
def stringify_py(
    data: Any,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[Any], Any]] | None = None,
) -> str: ...
def bytes_py(
    data: Any,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[Any], Any]] | None = None,
) -> _builtins.bytes: ...
def encode_batch_py(
    batch: Any,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: bool | Sequence[str] | None = None,
    cast: bool | Sequence[str | Callable[[Any], Any]] | None = None,
    emit_header: bool | None = None,
    prepend_newline: bool = False,
    explicit_keys: list[str] | None = None,
    as_bytes: bool = False,
) -> tuple[Any, list[str] | None]: ...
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
) -> AsyncStreamFeed: ...

class MinimalWriter:
    def __init__(
        self,
        write: Any,
        dialect: Any,
        delimiter: int,
        fallback_factory: Any,
        fallback_row: Any = None,
    ) -> None: ...
    @property
    def dialect(self) -> Any: ...
    def writerow(self, row: Any, /) -> Any: ...
    def writerows(self, rows: Any, /) -> None: ...
