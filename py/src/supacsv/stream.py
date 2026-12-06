"""Synchronous and asynchronous streaming CSV/TSV parsing and encoding."""

from __future__ import annotations

import builtins as _builtins
import inspect
import os
from collections.abc import (
    AsyncGenerator,
    AsyncIterable,
    AsyncIterator,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from typing import Any, Literal, overload

from . import _core
from .types import (
    AsyncRowStream,
    AsyncStreamEncodeInput,
    AsyncStreamInput,
    BufferLike,
    EncodeCastOption,
    EncodeRow,
    HeaderOption,
    ParseCastOption,
    RowStream,
    StreamEncodeInput,
    StreamInput,
    SyncStreamEncodeInput,
    SyncStreamInput,
)

__all__ = ["abytes", "aparse", "astringify", "bytes", "parse", "stringify"]

_STREAM_ENCODE_BATCH = 2000
_ASYNC_READ_SIZE = 262_144


def _is_async_source(source: Any) -> bool:
    if hasattr(source, "__aiter__"):
        return True
    read_fn = getattr(source, "read", None)
    return callable(read_fn) and inspect.iscoroutinefunction(read_fn)


def _detect_sync_mode(source: Any) -> tuple[str, Any]:
    if isinstance(source, str):
        return ("str", source)
    if isinstance(source, (_builtins.bytes, bytearray, memoryview)):
        return ("bytes", source)
    if isinstance(source, os.PathLike):
        return ("path", os.fsdecode(os.fspath(source)))
    if isinstance(source, dict):
        raise TypeError("Incompatible format!")
    read_fn = getattr(source, "read", None)
    if callable(read_fn):
        return ("read", source)
    if isinstance(source, Iterable):
        return ("iter", source)
    try:
        mv = memoryview(source)
    except TypeError as exc:
        raise TypeError("Incompatible format!") from exc
    return ("bytes", mv)


def _is_columnar_mapping(data: Any) -> bool:
    return isinstance(data, Mapping)


def _validate_chunk(chunk: Any) -> str | BufferLike:
    if isinstance(chunk, (str, _builtins.bytes, bytearray, memoryview)):
        return chunk
    try:
        return memoryview(chunk)
    except TypeError as exc:
        raise TypeError("Incompatible format!") from exc


async def _aparse_gen(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncGenerator[Any, None]:
    if isinstance(source, AsyncIterable):
        feeder = _core.create_async_stream_feed(
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            columns=columns,
            skip=skip,
            limit=limit,
        )
        aiter = source.__aiter__()
        try:
            async for raw_chunk in aiter:
                chunk = _validate_chunk(raw_chunk)
                rows = feeder.feed(chunk)
                for row in rows:
                    yield row
                if feeder.limit_reached:
                    break
            else:
                for row in feeder.finish():
                    yield row
        finally:
            aclose = getattr(aiter, "aclose", None)
            if callable(aclose):
                try:
                    res = aclose()
                    if inspect.isawaitable(res):
                        await res
                except Exception:
                    pass
        return

    read_fn = getattr(source, "read", None)
    if callable(read_fn) and inspect.iscoroutinefunction(read_fn):
        feeder = _core.create_async_stream_feed(
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            columns=columns,
            skip=skip,
            limit=limit,
        )
        while not feeder.limit_reached:
            try:
                raw_chunk = await read_fn(_ASYNC_READ_SIZE)
            except TypeError:
                raw_chunk = await read_fn()
            if not raw_chunk:
                break
            rows = feeder.feed(_validate_chunk(raw_chunk))
            for row in rows:
                yield row
        if not feeder.limit_reached:
            for row in feeder.finish():
                yield row
        return

    reader = _sync_parse_reader(
        source,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        columns=columns,
        skip=skip,
        limit=limit,
    )
    try:
        for row in reader:
            yield row
    finally:
        reader.close()


def _sync_parse_reader(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> _core.StreamReader:
    mode, normalized = _detect_sync_mode(source)
    return _core.create_stream_reader(
        normalized,
        mode=mode,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        columns=columns,
        skip=skip,
        limit=limit,
    )


@overload
def parse(
    source: SyncStreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> RowStream[list[Any]]: ...


@overload
def parse(
    source: SyncStreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> RowStream[dict[str, Any]]: ...


@overload
def parse(
    source: SyncStreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> RowStream[Any]: ...


@overload
def parse(
    source: AsyncStreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncRowStream[list[Any]]: ...


@overload
def parse(
    source: AsyncStreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncRowStream[dict[str, Any]]: ...


@overload
def parse(
    source: AsyncStreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncRowStream[Any]: ...


@overload
def parse(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> RowStream[Any] | AsyncRowStream[Any]: ...


def parse(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> RowStream[Any] | AsyncRowStream[Any]:
    """Stream-parse CSV/TSV rows synchronously or asynchronously."""
    if _is_async_source(source):
        return _aparse_gen(
            source,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            columns=columns,
            skip=skip,
            limit=limit,
        )
    return _sync_parse_reader(
        source,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        columns=columns,
        skip=skip,
        limit=limit,
    )


@overload
def aparse(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncRowStream[list[Any]]: ...


@overload
def aparse(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncRowStream[dict[str, Any]]: ...


@overload
def aparse(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncRowStream[Any]: ...


def aparse(
    source: StreamInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
) -> AsyncRowStream[Any]:
    """Return an AsyncIterator parsing CSV/TSV rows from sync or async sources."""
    return _aparse_gen(
        source,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        columns=columns,
        skip=skip,
        limit=limit,
    )


def _encode_sync_gen(
    data: SyncStreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
    as_bytes: bool = False,
) -> Iterator[Any]:
    if isinstance(data, (str, _builtins.bytes, bytearray, memoryview)):
        raise TypeError("Incompatible format!")

    if _is_columnar_mapping(data):
        out, _ = _core.encode_batch_py(
            data,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            emit_header=None,
            prepend_newline=False,
            explicit_keys=None,
            as_bytes=as_bytes,
        )
        if out:
            yield out
        return

    if isinstance(data, (list, tuple)):
        total = len(data)
        if total == 0:
            return
        keys: list[str] | None = None
        for start in range(0, total, _STREAM_ENCODE_BATCH):
            batch = data[start : start + _STREAM_ENCODE_BATCH]
            first = start == 0
            chunk, batch_keys = _core.encode_batch_py(
                batch,
                delimiter=delimiter,
                newline=newline,
                header=header,
                cast=cast,
                emit_header=None if first else False,
                prepend_newline=not first,
                explicit_keys=keys,
                as_bytes=as_bytes,
            )
            if first:
                keys = batch_keys
            if chunk:
                yield chunk
        return

    if not isinstance(data, Iterable):
        raise TypeError("Incompatible format!")

    batch_buf: list[EncodeRow] = []
    keys = None
    first = True
    for row in data:
        batch_buf.append(row)
        if len(batch_buf) == _STREAM_ENCODE_BATCH:
            chunk, batch_keys = _core.encode_batch_py(
                batch_buf,
                delimiter=delimiter,
                newline=newline,
                header=header,
                cast=cast,
                emit_header=None if first else False,
                prepend_newline=not first,
                explicit_keys=keys,
                as_bytes=as_bytes,
            )
            if first:
                keys = batch_keys
                first = False
            if chunk:
                yield chunk
            batch_buf.clear()

    if batch_buf:
        chunk, _ = _core.encode_batch_py(
            batch_buf,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            emit_header=None if first else False,
            prepend_newline=not first,
            explicit_keys=keys,
            as_bytes=as_bytes,
        )
        if chunk:
            yield chunk


async def _encode_async_gen(
    data: StreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
    as_bytes: bool = False,
) -> AsyncIterator[Any]:
    if not isinstance(data, AsyncIterable):
        for chunk in _encode_sync_gen(
            data,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            as_bytes=as_bytes,
        ):
            yield chunk
        return

    batch_buf: list[EncodeRow] = []
    keys: list[str] | None = None
    first = True
    async for row in data:
        batch_buf.append(row)
        if len(batch_buf) == _STREAM_ENCODE_BATCH:
            chunk, batch_keys = _core.encode_batch_py(
                batch_buf,
                delimiter=delimiter,
                newline=newline,
                header=header,
                cast=cast,
                emit_header=None if first else False,
                prepend_newline=not first,
                explicit_keys=keys,
                as_bytes=as_bytes,
            )
            if first:
                keys = batch_keys
                first = False
            if chunk:
                yield chunk
            batch_buf.clear()

    if batch_buf:
        chunk, _ = _core.encode_batch_py(
            batch_buf,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            emit_header=None if first else False,
            prepend_newline=not first,
            explicit_keys=keys,
            as_bytes=as_bytes,
        )
        if chunk:
            yield chunk


@overload
def stringify(
    data: AsyncStreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> AsyncIterator[str]: ...


@overload
def stringify(
    data: SyncStreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> Iterator[str]: ...


@overload
def stringify(
    data: StreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> Iterator[str] | AsyncIterator[str]: ...


def stringify(
    data: StreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> Iterator[str] | AsyncIterator[str]:
    """Stream-encode rows or columnar dicts into CSV/TSV str chunks."""
    if isinstance(data, AsyncIterable) and not isinstance(data, (list, tuple, Mapping)):
        return _encode_async_gen(
            data,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            as_bytes=False,
        )
    return _encode_sync_gen(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        as_bytes=False,
    )


def astringify(
    data: StreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> AsyncIterator[str]:
    """Return an AsyncIterator of encoded CSV/TSV str chunks."""
    return _encode_async_gen(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        as_bytes=False,
    )


@overload
def bytes(
    data: AsyncStreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> AsyncIterator[_builtins.bytes]: ...


@overload
def bytes(
    data: SyncStreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> Iterator[_builtins.bytes]: ...


@overload
def bytes(
    data: StreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> Iterator[_builtins.bytes] | AsyncIterator[_builtins.bytes]: ...


def bytes(
    data: StreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> Iterator[_builtins.bytes] | AsyncIterator[_builtins.bytes]:
    """Stream-encode rows or columnar dicts into UTF-8 bytes chunks."""
    if isinstance(data, AsyncIterable) and not isinstance(data, (list, tuple, Mapping)):
        return _encode_async_gen(
            data,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            as_bytes=True,
        )
    return _encode_sync_gen(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        as_bytes=True,
    )


def abytes(
    data: StreamEncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> AsyncIterator[_builtins.bytes]:
    """Return an AsyncIterator of encoded UTF-8 bytes chunks."""
    return _encode_async_gen(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        as_bytes=True,
    )
