"""Shared public type definitions for supacsv."""

from __future__ import annotations

import array
import builtins as _builtins
import os
from collections.abc import (
    AsyncIterable,
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from typing import Any, Literal, Protocol, TypeVar, Union

_T_co = TypeVar("_T_co", covariant=True)


class RowStream(Iterator[_T_co], Protocol):
    """Synchronous streaming row iterator supporting ``with`` and ``.close()``."""

    def close(self) -> None: ...
    def __enter__(self) -> RowStream[_T_co]: ...
    def __exit__(
        self,
        exc_type: Any = None,
        exc_val: Any = None,
        exc_tb: Any = None,
    ) -> None: ...


class AsyncRowStream(AsyncIterator[_T_co], Protocol):
    """Asynchronous streaming row iterator supporting ``await stream.aclose()``."""

    def aclose(self) -> Awaitable[None]: ...


CSVCell = Union[str, int, float, bool]
BufferLike = Union[_builtins.bytes, bytearray, memoryview]


class ReadableFile(Protocol):
    """Protocol for synchronous readable file-like objects."""

    def read(self, size: int = ..., /) -> str | BufferLike: ...


class AsyncReadableFile(Protocol):
    """Protocol for asynchronous readable file-like objects."""

    def read(self, size: int = ..., /) -> Awaitable[str | BufferLike]: ...


PathLikeInput = Union[os.PathLike[str], os.PathLike[_builtins.bytes]]
ParseInput = Union[str, BufferLike, PathLikeInput, ReadableFile]
SyncStreamInput = Union[
    str,
    BufferLike,
    PathLikeInput,
    ReadableFile,
    Iterable[Union[str, BufferLike]],
]
AsyncStreamInput = Union[
    AsyncIterable[Union[str, BufferLike]],
    AsyncReadableFile,
]
StreamInput = Union[SyncStreamInput, AsyncStreamInput]

ParseCastSpec = Union[str, Callable[[str], Any]]
ParseCastOption = Union[bool, Sequence[ParseCastSpec]]
EncodeCastSpec = Union[str, Callable[[Any], Any]]
EncodeCastOption = Union[bool, Sequence[EncodeCastSpec]]
HeaderOption = Union[bool, Sequence[str]]
LayoutOption = Literal["rows", "columns"]

ColumnVector = Union[array.array[Any], list[Any]]
ColumnarResult = dict[str, ColumnVector]

EncodeRow = Union[Mapping[str, Any], Sequence[Any]]
ColumnarInput = Mapping[str, Union[Sequence[Any], array.array[Any], memoryview]]
EncodeInput = Union[Sequence[EncodeRow], ColumnarInput]
SyncStreamEncodeInput = Union[EncodeInput, Iterable[EncodeRow]]
AsyncStreamEncodeInput = AsyncIterable[EncodeRow]
StreamEncodeInput = Union[SyncStreamEncodeInput, AsyncStreamEncodeInput]
