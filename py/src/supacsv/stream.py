"""Streaming CSV/TSV parsing and encoding API."""

from __future__ import annotations

import os
from collections.abc import Callable, Iterable, Iterator, Mapping
from typing import Any, BinaryIO, Protocol, TextIO

from . import _core
from .api import (
    ColumnSelector,
    HeaderOption,
    ParseCastOption,
    PathInput,
    _apply_callable_to_rows,
    _apply_mapping_to_rows,
    _classify_cast,
    _is_binary_fp,
    _normalize_columns,
    _prepare_pos_casts,
    _project_positional_rows,
    _resolve_frozendict_cls,
    _resolve_header_selection,
    _resolve_mapping_for_headers,
    _validate_header_arg,
)

__all__ = ["dump", "dumps", "load", "loads"]

_CHUNK_SIZE = 262_144


class RowStream(Iterator[Any], Protocol):
    """Streaming row iterator supporting ``with`` and ``.close()``."""

    def close(self) -> None: ...
    def __enter__(self) -> RowStream: ...
    def __exit__(
        self,
        exc_type: Any = None,
        exc_val: Any = None,
        exc_tb: Any = None,
    ) -> None: ...


class _WrappedRowStream:
    """Iterator wrapper preserving ``close()`` and context-manager cleanup."""

    def __init__(self, iterator: Iterator[Any], on_close: Callable[[], None]) -> None:
        self._iter = iterator
        self._on_close = on_close
        self._closed = False

    def __iter__(self) -> _WrappedRowStream:
        return self

    def __next__(self) -> Any:
        if self._closed:
            raise StopIteration
        try:
            return next(self._iter)
        except StopIteration:
            self.close()
            raise
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self._on_close()

    def __enter__(self) -> _WrappedRowStream:
        return self

    def __exit__(
        self,
        exc_type: Any = None,
        exc_val: Any = None,
        exc_tb: Any = None,
    ) -> None:
        self.close()


def _iter_chunks(
    source: Any, mode: str
) -> tuple[Iterator[str | bytes | bytearray | memoryview], Callable[[], None]]:
    if mode == "str":

        def _gen_str() -> Iterator[str]:
            for i in range(0, len(source), _CHUNK_SIZE):
                yield source[i : i + _CHUNK_SIZE]

        return (_gen_str(), lambda: None)

    if mode == "bytes":
        mv = memoryview(source)

        def _gen_bytes() -> Iterator[memoryview]:
            for i in range(0, len(mv), _CHUNK_SIZE):
                yield mv[i : i + _CHUNK_SIZE]

        return (_gen_bytes(), lambda: None)

    if mode == "path":
        fh = open(source, "rb")

        def _gen_file() -> Iterator[bytes]:
            while True:
                chunk = fh.read(_CHUNK_SIZE)
                if not chunk:
                    break
                yield chunk

        return (_gen_file(), fh.close)

    if mode == "read":
        accepts_size = True

        def _gen_read() -> Iterator[str | bytes | bytearray | memoryview]:
            nonlocal accepts_size
            while True:
                if accepts_size:
                    try:
                        chunk = source.read(_CHUNK_SIZE)
                    except TypeError:
                        accepts_size = False
                        chunk = source.read()
                else:
                    chunk = source.read()
                if not chunk:
                    break
                yield chunk

        return (_gen_read(), lambda: None)

    it = iter(source)

    def _gen_iter() -> Iterator[str | bytes | bytearray | memoryview]:
        for chunk in it:
            if chunk:
                yield chunk

    def _close_iter() -> None:
        close_fn = getattr(it, "close", None)
        if callable(close_fn):
            close_fn()

    return (_gen_iter(), _close_iter)


def _create_stream(
    source: Any,
    *,
    mode: str,
    header: HeaderOption,
    cast: ParseCastOption,
    columns: ColumnSelector | None,
    skip: int,
    limit: int | None,
    delimiter: str | None,
    newline: str | None,
) -> RowStream:
    cast_kind, cast_val = _classify_cast(cast)
    norm_cols, has_int_cols = _normalize_columns(columns)

    # Fast path: zero Python wrapper overhead.
    if cast_kind == "core" and not has_int_cols:
        str_cols = (
            [c for c in norm_cols if isinstance(c, str)]
            if norm_cols
            else ([] if norm_cols is not None else None)
        )
        return _core.create_stream_reader(
            source,
            mode=mode,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast_val,
            columns=str_cols,
            skip=skip,
            limit=limit,
            frozen=True,
        )

    explicit_headers = _validate_header_arg(header)
    has_header = header is not False
    frozen_cls = _resolve_frozendict_cls()

    if limit == 0:
        return _WrappedRowStream(iter(()), lambda: None)

    need_header_peek = (
        has_header
        and explicit_headers is None
        and (
            has_int_cols
            or (
                cast_kind == "mapping"
                and any(isinstance(k, int) for k in cast_val.keys())
            )
        )
    )

    if cast_kind == "callable" and not has_int_cols:
        reader = _core.create_stream_reader(
            source,
            mode=mode,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=False,
            columns=[str(c) for c in norm_cols] if norm_cols is not None else None,
            skip=skip,
            limit=limit,
            frozen=False,
        )

        def _gen_callable() -> Iterator[Any]:
            try:
                for row in reader:
                    yield from _apply_callable_to_rows(
                        [row],
                        cast_val,
                        has_header=has_header,
                        frozen_cls=frozen_cls,
                    )
            finally:
                reader.close()

        return _WrappedRowStream(_gen_callable(), reader.close)

    chunks_iter, close_chunks = _iter_chunks(source, mode)
    pending_chunks: list[str | bytes | bytearray | memoryview] = []
    resolved_headers = explicit_headers

    if need_header_peek:
        header_feed = _core.create_async_stream_feed(
            delimiter=delimiter,
            newline=newline,
            header=False,
            cast=False,
            skip=skip,
            limit=1,
            frozen=True,
        )
        hdr_rows: list[Any] = []
        try:
            for chunk in chunks_iter:
                pending_chunks.append(chunk)
                rows = header_feed.feed(chunk)
                if rows:
                    hdr_rows.extend(rows)
                    break
                if header_feed.limit_reached:
                    break
            else:
                hdr_rows.extend(header_feed.finish())
        except BaseException:
            close_chunks()
            raise
        if not hdr_rows:
            close_chunks()
            return _WrappedRowStream(iter(()), lambda: None)
        resolved_headers = list(hdr_rows[0])

    core_cols: list[str] | None = None
    pos_spec: list[tuple[str, int]] | None = None
    headerless_indices: list[int] | None = None

    try:
        if norm_cols is not None:
            if not has_header:
                if any(isinstance(c, str) for c in norm_cols):
                    raise TypeError(
                        "Column names require header=True or an explicit header"
                    )
                headerless_indices = [int(c) for c in norm_cols]
            elif resolved_headers is not None:
                core_cols, pos_spec = _resolve_header_selection(
                    resolved_headers, norm_cols
                )
            else:
                core_cols = [str(c) for c in norm_cols]
    except BaseException:
        close_chunks()
        raise

    def _replay_and_rest() -> Iterator[str | bytes | bytearray | memoryview]:
        for ch in pending_chunks:
            yield ch
        pending_chunks.clear()
        yield from chunks_iter

    def _feed_dual_or_single(
        primary: _core.AsyncStreamFeed,
        secondary: _core.AsyncStreamFeed | None,
        transform: Callable[[list[Any], list[Any]], list[Any]],
    ) -> Iterator[Any]:
        try:
            for chunk in _replay_and_rest():
                r1 = primary.feed(chunk)
                r2 = secondary.feed(chunk) if secondary is not None else []
                if r1:
                    yield from transform(r1, r2)
                if primary.limit_reached:
                    break
            else:
                r1 = primary.finish()
                r2 = secondary.finish() if secondary is not None else []
                if r1:
                    yield from transform(r1, r2)
        finally:
            close_chunks()

    # Duplicate header collision with int indices or headerless int projection.
    if pos_spec is not None or headerless_indices is not None:
        parse_limit = (limit + 1) if (header is True and limit is not None) else limit
        seq_casts_on_pos, base_cast, by_idx = _prepare_pos_casts(
            pos_spec, cast_kind, cast_val
        )
        primary = _core.create_async_stream_feed(
            delimiter=delimiter,
            newline=newline,
            header=False,
            cast=base_cast,
            skip=skip,
            limit=parse_limit,
            frozen=False,
        )
        secondary: _core.AsyncStreamFeed | None = None
        if cast_kind == "mapping":
            secondary = _core.create_async_stream_feed(
                delimiter=delimiter,
                newline=newline,
                header=False,
                cast=False,
                skip=skip,
                limit=parse_limit,
                frozen=False,
            )
            _, by_idx = _resolve_mapping_for_headers(cast_val, resolved_headers)
            if pos_spec is not None and resolved_headers is not None:
                for k, fn in cast_val.items():
                    if isinstance(k, str):
                        for i, hname in enumerate(resolved_headers):
                            if hname == k:
                                by_idx[i] = fn

        skipped_header_row = header is not True

        def _transform_pos(r1: list[Any], r2: list[Any]) -> list[Any]:
            nonlocal skipped_header_row
            if not skipped_header_row:
                r1 = r1[1:]
                if secondary is not None:
                    r2 = r2[1:]
                skipped_header_row = True
            if not r1:
                return []
            if cast_kind == "callable":
                r1 = _apply_callable_to_rows(
                    r1,
                    cast_val,
                    has_header=False,
                    frozen_cls=None,
                    freeze=False,
                )
            raw_untyped = (
                r2 if secondary is not None else (r1 if seq_casts_on_pos else None)
            )
            return _project_positional_rows(
                r1,
                pos_spec,
                headerless_indices,
                by_idx,
                raw_untyped,
                frozen_cls=frozen_cls,
                freeze=True,
            )

        return _WrappedRowStream(
            _feed_dual_or_single(primary, secondary, _transform_pos),
            close_chunks,
        )

    if cast_kind == "callable":
        feed = _core.create_async_stream_feed(
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=False,
            columns=core_cols,
            skip=skip,
            limit=limit,
            frozen=False,
        )
        return _WrappedRowStream(
            _feed_dual_or_single(
                feed,
                None,
                lambda r1, _: _apply_callable_to_rows(
                    r1,
                    cast_val,
                    has_header=has_header,
                    frozen_cls=frozen_cls,
                ),
            ),
            close_chunks,
        )

    if cast_kind == "core":
        feed = _core.create_async_stream_feed(
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast_val,
            columns=core_cols,
            skip=skip,
            limit=limit,
            frozen=True,
        )
        return _WrappedRowStream(
            _feed_dual_or_single(feed, None, lambda r1, _: r1),
            close_chunks,
        )

    # cast_kind == "mapping"
    by_name, by_idx = _resolve_mapping_for_headers(cast_val, resolved_headers)
    if has_header:
        mapped_cols: list[str] | None = (
            [c for c in core_cols if c in by_name]
            if core_cols is not None
            else list(by_name.keys())
        )
    else:
        mapped_cols = None

    if (has_header and not mapped_cols) or (not has_header and not by_idx):
        feed = _core.create_async_stream_feed(
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=True,
            columns=core_cols,
            skip=skip,
            limit=limit,
            frozen=True,
        )
        return _WrappedRowStream(
            _feed_dual_or_single(feed, None, lambda r1, _: r1),
            close_chunks,
        )

    primary = _core.create_async_stream_feed(
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=True,
        columns=core_cols,
        skip=skip,
        limit=limit,
        frozen=False,
    )
    secondary = _core.create_async_stream_feed(
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=False,
        columns=mapped_cols,
        skip=skip,
        limit=limit,
        frozen=False,
    )
    return _WrappedRowStream(
        _feed_dual_or_single(
            primary,
            secondary,
            lambda r1, r2: _apply_mapping_to_rows(
                r1,
                r2,
                has_header=has_header,
                by_name=by_name,
                by_idx=by_idx,
                frozen_cls=frozen_cls,
            ),
        ),
        close_chunks,
    )


def loads(
    data: (
        str
        | bytes
        | bytearray
        | memoryview
        | Iterable[str | bytes | bytearray | memoryview]
    ),
    *,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: ColumnSelector | None = None,
    skip: int = 0,
    limit: int | None = None,
    delimiter: str | None = None,
    newline: str | None = None,
) -> RowStream:
    """Stream-parse CSV/TSV rows from in-memory data or an iterable of chunks."""
    if isinstance(data, os.PathLike):
        raise TypeError("Incompatible format!")
    if isinstance(data, str):
        mode = "str"
        normalized: Any = data
    elif isinstance(data, (bytes, bytearray, memoryview)):
        mode = "bytes"
        normalized = data
    elif isinstance(data, Mapping):
        raise TypeError("Incompatible format!")
    elif isinstance(data, Iterable):
        mode = "iter"
        normalized = data
    else:
        try:
            mv = memoryview(data)
        except TypeError as exc:
            raise TypeError("Incompatible format!") from exc
        mode = "bytes"
        normalized = mv

    return _create_stream(
        normalized,
        mode=mode,
        header=header,
        cast=cast,
        columns=columns,
        skip=skip,
        limit=limit,
        delimiter=delimiter,
        newline=newline,
    )


def load(
    fp_or_path: PathInput | TextIO | BinaryIO,
    *,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: ColumnSelector | None = None,
    skip: int = 0,
    limit: int | None = None,
    delimiter: str | None = None,
    newline: str | None = None,
) -> RowStream:
    """Stream-parse CSV/TSV rows from a filesystem path or readable file-like object."""
    if isinstance(fp_or_path, (str, os.PathLike)):
        path = os.fsdecode(os.fspath(fp_or_path))
        return _create_stream(
            path,
            mode="path",
            header=header,
            cast=cast,
            columns=columns,
            skip=skip,
            limit=limit,
            delimiter=delimiter,
            newline=newline,
        )

    read_fn = getattr(fp_or_path, "read", None)
    if not callable(read_fn):
        raise TypeError("Incompatible format!")

    return _create_stream(
        fp_or_path,
        mode="read",
        header=header,
        cast=cast,
        columns=columns,
        skip=skip,
        limit=limit,
        delimiter=delimiter,
        newline=newline,
    )


def _validate_stream_encode_input(rows: Any, batch_size: int) -> None:
    if batch_size <= 0:
        raise ValueError("batch_size must be a positive integer")
    if isinstance(rows, (str, bytes, bytearray, memoryview)):
        raise TypeError("Incompatible format!")
    if not isinstance(rows, (Mapping, Iterable)):
        raise TypeError("Incompatible format!")


def _encode_sync_chunks(
    rows: Any,
    *,
    header: HeaderOption | None,
    delimiter: str,
    newline: str,
    batch_size: int,
    as_bytes: bool,
) -> Iterator[Any]:
    _validate_stream_encode_input(rows, batch_size)

    if isinstance(rows, Mapping):
        out, _ = _core.encode_batch_py(
            rows,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=None,
            emit_header=None,
            prepend_newline=False,
            explicit_keys=None,
            as_bytes=as_bytes,
            layout=None,
        )
        if out:
            yield out
        return

    if isinstance(rows, (list, tuple)):
        total = len(rows)
        if total == 0:
            return
        keys: list[str] | None = None
        for start in range(0, total, batch_size):
            batch = rows[start : start + batch_size]
            first = start == 0
            chunk, batch_keys = _core.encode_batch_py(
                batch,
                delimiter=delimiter,
                newline=newline,
                header=header,
                cast=None,
                emit_header=None if first else False,
                prepend_newline=not first,
                explicit_keys=keys,
                as_bytes=as_bytes,
                layout=None,
            )
            if first:
                keys = batch_keys
            if chunk:
                yield chunk
        return

    batch_buf: list[Any] = []
    keys = None
    first = True
    for row in rows:
        batch_buf.append(row)
        if len(batch_buf) == batch_size:
            chunk, batch_keys = _core.encode_batch_py(
                batch_buf,
                delimiter=delimiter,
                newline=newline,
                header=header,
                cast=None,
                emit_header=None if first else False,
                prepend_newline=not first,
                explicit_keys=keys,
                as_bytes=as_bytes,
                layout=None,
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
            cast=None,
            emit_header=None if first else False,
            prepend_newline=not first,
            explicit_keys=keys,
            as_bytes=as_bytes,
            layout=None,
        )
        if chunk:
            yield chunk


def dumps(
    rows: Iterable[Any],
    *,
    header: HeaderOption | None = None,
    delimiter: str = ",",
    newline: str = "\r\n",
    batch_size: int = 1024,
) -> Iterator[str]:
    """Stream-encode ``rows`` into RFC 4180 CSV/TSV ``str`` chunks."""
    return _encode_sync_chunks(
        rows,
        header=header,
        delimiter=delimiter,
        newline=newline,
        batch_size=batch_size,
        as_bytes=False,
    )


def dump(
    rows: Iterable[Any],
    fp_or_path: PathInput | TextIO | BinaryIO,
    *,
    header: HeaderOption | None = None,
    delimiter: str = ",",
    newline: str = "\r\n",
    batch_size: int = 1024,
) -> None:
    """Stream-encode ``rows`` directly to a path or writable file-like object."""
    _validate_stream_encode_input(rows, batch_size)

    if isinstance(fp_or_path, (str, os.PathLike)):
        path = os.fsdecode(os.fspath(fp_or_path))
        chunks = _encode_sync_chunks(
            rows,
            header=header,
            delimiter=delimiter,
            newline=newline,
            batch_size=batch_size,
            as_bytes=True,
        )
        with open(path, "wb") as fh:
            for chunk in chunks:
                fh.write(chunk)
        return

    write_fn = getattr(fp_or_path, "write", None)
    if not callable(write_fn):
        raise TypeError("Incompatible format!")

    as_bytes = _is_binary_fp(fp_or_path)
    for chunk in _encode_sync_chunks(
        rows,
        header=header,
        delimiter=delimiter,
        newline=newline,
        batch_size=batch_size,
        as_bytes=as_bytes,
    ):
        write_fn(chunk)
