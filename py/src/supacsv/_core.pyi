from __future__ import annotations

from collections.abc import Callable, Iterator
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
