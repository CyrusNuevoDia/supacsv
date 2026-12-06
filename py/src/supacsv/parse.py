"""RFC 4180 CSV/TSV parsing and delimiter/newline detection."""

from __future__ import annotations

import builtins as _builtins
import os
from collections.abc import Sequence
from typing import Any, Literal, overload

from . import _core
from .types import (
    BufferLike,
    ColumnarResult,
    ColumnVector,
    HeaderOption,
    LayoutOption,
    ParseCastOption,
    ParseInput,
)

__all__ = [
    "detect_delimiter",
    "detect_newline",
    "parse",
    "parse_bytes",
    "parse_str",
]


def _read_detect_sample(source: ParseInput) -> str | BufferLike:
    if isinstance(source, (str, _builtins.bytes, bytearray, memoryview)):
        return source[:8192]
    if isinstance(source, os.PathLike):
        path = os.fsdecode(os.fspath(source))
        with open(path, "rb") as f:
            return f.read(8192)
    read_fn = getattr(source, "read", None)
    if callable(read_fn):
        try:
            chunk = read_fn(8192)
        except TypeError:
            chunk = read_fn()
        if isinstance(chunk, (str, _builtins.bytes, bytearray, memoryview)):
            return chunk[:8192]
        raise TypeError("Incompatible format!")
    try:
        mv = memoryview(source)  # type: ignore[arg-type]
    except TypeError as exc:
        raise TypeError("Incompatible format!") from exc
    return mv[:8192]


def detect_newline(source: ParseInput) -> str:
    """Detect the line delimiter (``'\\r\\n'``, ``'\\r'``, or ``'\\n'``)."""
    sample = _read_detect_sample(source)
    return _core.detect_newline_py(sample)


def detect_delimiter(source: ParseInput, newline: str | None = None) -> str:
    """Detect the field delimiter (``','``, ``';'``, ``'\\t'``, ``'|'``, or ``'^'``)."""
    _ = newline
    sample = _read_detect_sample(source)
    return _core.detect_delimiter_py(sample)


@overload
def parse_str(
    data: str,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["columns"],
    skip: int = 0,
    limit: int | None = None,
) -> list[ColumnVector]: ...


@overload
def parse_str(
    data: str,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["columns"],
    skip: int = 0,
    limit: int | None = None,
) -> ColumnarResult: ...


@overload
def parse_str(
    data: str,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["rows"] = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> list[list[Any]]: ...


@overload
def parse_str(
    data: str,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["rows"] = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> list[dict[str, Any]]: ...


@overload
def parse_str(
    data: str,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: LayoutOption = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> Any: ...


def parse_str(
    data: str,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: LayoutOption = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> Any:
    """Parse an in-memory CSV/TSV string."""
    if not isinstance(data, str):
        raise TypeError("Incompatible format!")
    return _core.parse_str(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        columns=columns,
        layout=layout,
        skip=skip,
        limit=limit,
    )


@overload
def parse_bytes(
    data: BufferLike,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["columns"],
    skip: int = 0,
    limit: int | None = None,
) -> list[ColumnVector]: ...


@overload
def parse_bytes(
    data: BufferLike,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["columns"],
    skip: int = 0,
    limit: int | None = None,
) -> ColumnarResult: ...


@overload
def parse_bytes(
    data: BufferLike,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["rows"] = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> list[list[Any]]: ...


@overload
def parse_bytes(
    data: BufferLike,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["rows"] = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> list[dict[str, Any]]: ...


@overload
def parse_bytes(
    data: BufferLike,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: LayoutOption = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> Any: ...


def parse_bytes(
    data: BufferLike,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: LayoutOption = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> Any:
    """Parse UTF-8 bytes, bytearray, or memoryview CSV/TSV data."""
    if isinstance(data, str):
        raise TypeError("Incompatible format!")
    return _core.parse_bytes(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        columns=columns,
        layout=layout,
        skip=skip,
        limit=limit,
    )


@overload
def parse(
    source: ParseInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["columns"],
    skip: int = 0,
    limit: int | None = None,
) -> list[ColumnVector]: ...


@overload
def parse(
    source: ParseInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["columns"],
    skip: int = 0,
    limit: int | None = None,
) -> ColumnarResult: ...


@overload
def parse(
    source: ParseInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[False],
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["rows"] = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> list[list[Any]]: ...


@overload
def parse(
    source: ParseInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: Literal[True] | Sequence[str] = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: Literal["rows"] = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> list[dict[str, Any]]: ...


@overload
def parse(
    source: ParseInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: LayoutOption = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> Any: ...


def parse(
    source: ParseInput,
    *,
    delimiter: str | None = None,
    newline: str | None = None,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    columns: Sequence[str] | None = None,
    layout: LayoutOption = "rows",
    skip: int = 0,
    limit: int | None = None,
) -> Any:
    """Parse CSV/TSV from str, bytes-like, PathLike, or a readable file-like object."""
    if isinstance(source, str):
        return _core.parse_str(
            source,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            columns=columns,
            layout=layout,
            skip=skip,
            limit=limit,
        )
    if isinstance(source, (_builtins.bytes, bytearray, memoryview)):
        return _core.parse_bytes(
            source,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            columns=columns,
            layout=layout,
            skip=skip,
            limit=limit,
        )
    if isinstance(source, os.PathLike):
        path = os.fsdecode(os.fspath(source))
        return _core.parse_path(
            path,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast,
            columns=columns,
            layout=layout,
            skip=skip,
            limit=limit,
        )
    read_fn = getattr(source, "read", None)
    if callable(read_fn):
        data = read_fn()
        if isinstance(data, str):
            return _core.parse_str(
                data,
                delimiter=delimiter,
                newline=newline,
                header=header,
                cast=cast,
                columns=columns,
                layout=layout,
                skip=skip,
                limit=limit,
            )
        if isinstance(data, (_builtins.bytes, bytearray, memoryview)):
            return _core.parse_bytes(
                data,
                delimiter=delimiter,
                newline=newline,
                header=header,
                cast=cast,
                columns=columns,
                layout=layout,
                skip=skip,
                limit=limit,
            )
        raise TypeError("Incompatible format!")

    try:
        mv = memoryview(source)  # type: ignore[arg-type]
    except TypeError as exc:
        raise TypeError("Incompatible format!") from exc
    return _core.parse_bytes(
        mv,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
        columns=columns,
        layout=layout,
        skip=skip,
        limit=limit,
    )
