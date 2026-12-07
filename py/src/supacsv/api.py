"""High-level CSV/TSV parsing, encoding, and format detection API."""

from __future__ import annotations

import builtins
import io
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from typing import Any, BinaryIO, Literal, TextIO
from typing import cast as _typing_cast

from . import _core

__all__ = [
    "detect_delimiter",
    "detect_newline",
    "dump",
    "dumps",
    "load",
    "loads",
]

ParseCastOption = (
    bool
    | Callable[[str], Any]
    | Mapping[str | int, str | Callable[[str], Any]]
    | Sequence[str | Callable[[str], Any]]
)
HeaderOption = bool | Sequence[str]
ColumnSelector = Sequence[str | int]
PathInput = os.PathLike[str] | os.PathLike[bytes] | str


def _is_binary_fp(fp: Any) -> bool:
    mode = getattr(fp, "mode", "")
    if isinstance(mode, str) and "b" in mode:
        return True
    return isinstance(fp, (io.RawIOBase, io.BufferedIOBase))


def _resolve_frozendict_cls() -> Callable[[Any], Any] | None:
    if sys.version_info >= (3, 15):
        cls = getattr(builtins, "frozendict")
        return cls if callable(cls) else None
    try:
        mod = __import__("frozendict")
        cls = getattr(mod, "frozendict", None)
        return cls if callable(cls) else None
    except ImportError:
        return None


def _freeze_mapping(mapping: dict[str, Any], frozen_cls: Any) -> Any:
    return frozen_cls(mapping) if frozen_cls is not None else mapping


def _cast_number_str(val: str) -> int | float:
    if val == "":
        return 0
    try:
        return int(val)
    except ValueError:
        return float(val)


def _cast_int_str(val: str) -> int:
    return 0 if val == "" else int(val)


def _cast_float_str(val: str) -> float:
    return 0.0 if val == "" else float(val)


def _cast_bool_str(val: str) -> bool:
    return val not in ("", "false", "0")


def _resolve_cast_fn(spec: Any) -> Callable[[str], Any]:
    if isinstance(spec, str):
        low = spec.lower()
        if low in ("str", "string"):
            return str
        if low == "number":
            return _cast_number_str
        if low in ("int", "integer"):
            return _cast_int_str
        if low == "float":
            return _cast_float_str
        if low in ("bool", "boolean"):
            return _cast_bool_str
        raise ValueError(f"Unknown cast type: {spec}")
    if callable(spec):
        return _typing_cast(Callable[[str], Any], spec)
    raise TypeError("cast mapping values must be cast type names or callables")


def _compile_sequence_casts(cast_seq: Sequence[Any]) -> dict[int, Callable[[str], Any]]:
    compiled: dict[int, Callable[[str], Any]] = {}
    for idx, spec in enumerate(cast_seq):
        if isinstance(spec, str) or callable(spec):
            compiled[idx] = _resolve_cast_fn(spec)
        else:
            compiled[idx] = str
    return compiled


def _prepare_pos_casts(
    pos_spec: list[tuple[str, int]] | None,
    cast_kind: str,
    cast_val: Any,
) -> tuple[bool, Any, dict[int, Callable[[str], Any]] | None]:
    if pos_spec is not None and cast_kind == "core" and isinstance(cast_val, Sequence):
        return (True, False, _compile_sequence_casts(cast_val))
    base_cast = (
        True
        if cast_kind == "mapping"
        else (False if cast_kind == "callable" else cast_val)
    )
    return (False, base_cast, None)


def _normalize_columns(
    columns: ColumnSelector | None,
) -> tuple[list[str | int] | None, bool]:
    if columns is None:
        return (None, False)
    if isinstance(columns, (str, bytes, bytearray, memoryview)) or not isinstance(
        columns, Sequence
    ):
        raise TypeError("columns must be a sequence of column names or indices")
    normalized: list[str | int] = []
    has_int = False
    for col in columns:
        if isinstance(col, str):
            normalized.append(col)
        elif isinstance(col, int) and not isinstance(col, bool):
            if col < 0:
                raise ValueError("Column index must be non-negative")
            normalized.append(col)
            has_int = True
        else:
            raise TypeError("columns entries must be str or int")
    return (normalized, has_int)


def _classify_cast(
    cast: Any,
) -> tuple[str, Any]:
    """Return (kind, normalized_value) for cast dispatch.

    kind is one of: 'core', 'callable', 'mapping'.
    """
    if isinstance(cast, bool):
        return ("core", cast)
    if isinstance(cast, (str, bytes, bytearray, memoryview)) or isinstance(cast, int):
        raise TypeError(
            "cast must be a bool, callable, mapping, or sequence of cast specs"
        )
    if isinstance(cast, Mapping):
        if len(cast) == 0:
            return ("core", True)
        resolved: dict[str | int, Callable[[str], Any]] = {}
        for k, v in cast.items():
            if isinstance(k, str):
                resolved[k] = _resolve_cast_fn(v)
            elif isinstance(k, int) and not isinstance(k, bool):
                if k < 0:
                    raise ValueError(
                        "Column index in cast mapping must be non-negative"
                    )
                resolved[k] = _resolve_cast_fn(v)
            else:
                raise TypeError("cast mapping keys must be str or int")
        return ("mapping", resolved)
    if isinstance(cast, Sequence):
        return ("core", cast)
    if callable(cast):
        if cast is str:
            return ("core", False)
        return ("callable", cast)
    raise TypeError("cast must be a bool, callable, mapping, or sequence of cast specs")


def _validate_header_arg(header: HeaderOption) -> list[str] | None:
    if isinstance(header, bool):
        return None
    if isinstance(header, (str, bytes, bytearray)) or not isinstance(header, Sequence):
        raise TypeError("header must be a bool or sequence of strings")
    names: list[str] = []
    for item in header:
        if not isinstance(item, str):
            raise TypeError("header must be a bool or sequence of strings")
        names.append(item)
    return names


def _resolve_header_selection(
    headers: list[str],
    columns: list[str | int],
) -> tuple[list[str] | None, list[tuple[str, int]] | None]:
    """Resolve `columns` against `headers`.

    Returns `(core_col_names, None)` when `_core` name projection matches exact
    positions, or `(None, [(out_name, src_idx_or_neg1), ...])` when duplicate
    header names require positional indexing.
    """
    name_to_last_idx: dict[str, int] = {}
    name_counts: dict[str, int] = {}
    for idx, name in enumerate(headers):
        name_to_last_idx[name] = idx
        name_counts[name] = name_counts.get(name, 0) + 1

    has_dup_int_collision = any(
        isinstance(c, int) and c < len(headers) and name_counts.get(headers[c], 0) > 1
        for c in columns
    )
    out_names: list[str] = []
    pos_spec: list[tuple[str, int]] = []
    for col in columns:
        if isinstance(col, int):
            if col >= len(headers):
                raise IndexError(
                    f"Column index {col} out of range for {len(headers)} headers"
                )
            name = headers[col]
            out_names.append(name)
            pos_spec.append((name, col))
        else:
            out_names.append(col)
            pos_spec.append((col, name_to_last_idx.get(col, -1)))

    if has_dup_int_collision:
        return (None, pos_spec)
    return (out_names, None)


def _resolve_mapping_for_headers(
    cast_map: dict[str | int, Callable[[str], Any]],
    headers: list[str] | None,
) -> tuple[dict[str, Callable[[str], Any]], dict[int, Callable[[str], Any]]]:
    by_name: dict[str, Callable[[str], Any]] = {}
    by_idx: dict[int, Callable[[str], Any]] = {}
    for key, fn in cast_map.items():
        if isinstance(key, str):
            by_name[key] = fn
        elif headers is not None:
            if key < len(headers):
                by_name[headers[key]] = fn
                by_idx[key] = fn
        else:
            by_idx[key] = fn
    return (by_name, by_idx)


def _apply_callable_to_rows(
    rows: list[Any],
    fn: Callable[[str], Any],
    has_header: bool,
    frozen_cls: Any,
    *,
    freeze: bool = True,
) -> list[Any]:
    if not rows:
        return rows
    if has_header:
        out: list[Any] = []
        for row in rows:
            mapped = {k: (None if v is None else fn(v)) for k, v in row.items()}
            out.append(_freeze_mapping(mapped, frozen_cls) if freeze else mapped)
        return out
    if freeze:
        return [tuple(None if v is None else fn(v) for v in row) for row in rows]
    return [[None if v is None else fn(v) for v in row] for row in rows]


def _apply_callable_to_columns(
    cols: Any,
    fn: Callable[[str], Any],
    has_header: bool,
    frozen_cls: Any,
) -> Any:
    if has_header:
        out: dict[str, Any] = {
            k: tuple(None if v is None else fn(v) for v in vec)
            for k, vec in cols.items()
        }
        return _freeze_mapping(out, frozen_cls)
    return tuple(tuple(None if v is None else fn(v) for v in vec) for vec in cols)


def _apply_mapping_to_rows(
    auto_rows: list[Any],
    raw_rows: list[Any],
    has_header: bool,
    by_name: dict[str, Callable[[str], Any]],
    by_idx: dict[int, Callable[[str], Any]],
    frozen_cls: Any,
) -> list[Any]:
    if not auto_rows:
        return auto_rows
    if has_header:
        for auto_row, raw_row in zip(auto_rows, raw_rows):
            for k, fn in by_name.items():
                if k in auto_row and k in raw_row:
                    raw_val = raw_row[k]
                    if raw_val is not None:
                        auto_row[k] = fn(raw_val)
        return [_freeze_mapping(r, frozen_cls) for r in auto_rows]

    for auto_row, raw_row in zip(auto_rows, raw_rows):
        n = len(auto_row)
        rn = len(raw_row)
        for idx, fn in by_idx.items():
            if idx < n and idx < rn:
                raw_val = raw_row[idx]
                if raw_val is not None:
                    auto_row[idx] = fn(raw_val)
    return [tuple(r) for r in auto_rows]


def _apply_mapping_to_columns(
    auto_cols: Any,
    raw_cols: Any,
    has_header: bool,
    by_name: dict[str, Callable[[str], Any]],
    by_idx: dict[int, Callable[[str], Any]],
    frozen_cls: Any,
) -> Any:
    if has_header:
        for k, fn in by_name.items():
            if k in auto_cols and k in raw_cols:
                auto_cols[k] = tuple(None if v is None else fn(v) for v in raw_cols[k])
        for k, vec in auto_cols.items():
            if isinstance(vec, list):
                auto_cols[k] = tuple(vec)
        return _freeze_mapping(auto_cols, frozen_cls)

    out = list(auto_cols)
    for idx, fn in by_idx.items():
        if idx < len(out) and idx < len(raw_cols):
            out[idx] = tuple(None if v is None else fn(v) for v in raw_cols[idx])
    return tuple(tuple(vec) if isinstance(vec, list) else vec for vec in out)


def _project_positional_rows(
    raw_rows: list[list[Any]],
    pos_spec: list[tuple[str, int]] | None,
    col_indices: list[int] | None,
    by_idx: dict[int, Callable[[str], Any]] | None,
    raw_untyped_rows: list[list[Any]] | None,
    frozen_cls: Any,
    *,
    freeze: bool = True,
) -> list[Any]:
    out: list[Any] = []
    if pos_spec is not None:
        for r_idx, row in enumerate(raw_rows):
            rlen = len(row)
            raw_row = raw_untyped_rows[r_idx] if raw_untyped_rows is not None else None
            d: dict[str, Any] = {}
            for name, src_idx in pos_spec:
                if src_idx < 0 or src_idx >= rlen:
                    d[name] = None
                elif by_idx is not None and src_idx in by_idx and raw_row is not None:
                    raw_val = raw_row[src_idx]
                    d[name] = None if raw_val is None else by_idx[src_idx](raw_val)
                else:
                    d[name] = row[src_idx]
            out.append(_freeze_mapping(d, frozen_cls) if freeze else d)
        return out

    assert col_indices is not None
    for r_idx, row in enumerate(raw_rows):
        rlen = len(row)
        raw_row = raw_untyped_rows[r_idx] if raw_untyped_rows is not None else None
        projected: list[Any] = []
        for idx in col_indices:
            if idx >= rlen:
                projected.append(None)
            elif by_idx is not None and idx in by_idx and raw_row is not None:
                raw_val = raw_row[idx]
                projected.append(None if raw_val is None else by_idx[idx](raw_val))
            else:
                projected.append(row[idx])
        out.append(tuple(projected) if freeze else projected)
    return out


def _transpose_rows_to_columns(
    rows: list[Any],
    names: list[str] | None,
    frozen_cls: Any,
) -> Any:
    if names is not None:
        out: dict[str, Any] = {name: tuple(r[name] for r in rows) for name in names}
        return _freeze_mapping(out, frozen_cls)
    if not rows:
        return ()
    width = len(rows[0])
    return tuple(tuple(r[c] for r in rows) for c in range(width))


def _core_parse(
    kind: Literal["str", "bytes", "path"],
    source: Any,
    *,
    delimiter: str | None,
    newline: str | None,
    header: HeaderOption,
    cast: Any,
    columns: list[str] | None,
    layout: str,
    skip: int,
    limit: int | None,
    frozen: bool = True,
    packed: bool = True,
) -> Any:
    if kind == "str":
        return _core.parse_str(
            source,
            delimiter,
            newline,
            header,
            cast,
            columns,
            layout,
            skip,
            limit,
            frozen,
            packed,
        )
    if kind == "path":
        return _core.parse_path(
            source,
            delimiter,
            newline,
            header,
            cast,
            columns,
            layout,
            skip,
            limit,
            frozen,
            packed,
        )
    return _core.parse_bytes(
        source,
        delimiter,
        newline,
        header,
        cast,
        columns,
        layout,
        skip,
        limit,
        frozen,
        packed,
    )


def _peek_headers(
    kind: Literal["str", "bytes", "path"],
    source: Any,
    *,
    delimiter: str | None,
    newline: str | None,
    skip: int,
) -> list[str] | None:
    mode = "path" if kind == "path" else ("str" if kind == "str" else "bytes")
    reader = _core.create_stream_reader(
        source,
        mode=mode,
        delimiter=delimiter,
        newline=newline,
        header=False,
        cast=False,
        skip=skip,
        limit=1,
        frozen=True,
    )
    try:
        row = next(reader, None)
    finally:
        reader.close()
    if row is None:
        return None
    return list(row)


def _execute_whole_parse(
    kind: Literal["str", "bytes", "path"],
    source: Any,
    *,
    header: HeaderOption,
    cast: ParseCastOption,
    layout: Literal["rows", "columns"],
    columns: ColumnSelector | None,
    skip: int,
    limit: int | None,
    delimiter: str | None,
    newline: str | None,
) -> Any:
    if layout not in ("rows", "columns"):
        raise ValueError(f"Invalid layout: {layout!r}. Expected 'rows' or 'columns'.")
    cast_kind, cast_val = _classify_cast(cast)
    norm_cols, has_int_cols = _normalize_columns(columns)

    # Fast path: standard bool/sequence cast and string-only (or no) columns.
    if cast_kind == "core" and not has_int_cols:
        str_cols = (
            [c for c in norm_cols if isinstance(c, str)]
            if norm_cols
            else ([] if norm_cols is not None else None)
        )
        return _core_parse(
            kind,
            source,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast_val,
            columns=str_cols,
            layout=layout,
            skip=skip,
            limit=limit,
            frozen=True,
            packed=True,
        )

    explicit_headers = _validate_header_arg(header)
    has_header = header is not False
    frozen_cls = _resolve_frozendict_cls()

    if limit == 0:
        if layout == "columns" and has_header:
            if explicit_headers is not None:
                empty_names: list[str]
                if norm_cols is not None and not has_int_cols:
                    empty_names = [str(c) for c in norm_cols]
                elif norm_cols is not None:
                    res_names, empty_pos_spec = _resolve_header_selection(
                        explicit_headers, norm_cols
                    )
                    empty_names = (
                        res_names
                        if res_names is not None
                        else [n for n, _ in (empty_pos_spec or [])]
                    )
                else:
                    empty_names = explicit_headers
                return _freeze_mapping({name: () for name in empty_names}, frozen_cls)
            return _freeze_mapping({}, frozen_cls)
        return () if layout == "columns" else []

    resolved_headers: list[str] | None = explicit_headers
    need_header_peek = False
    if has_header and resolved_headers is None:
        if has_int_cols:
            need_header_peek = True
        elif cast_kind == "mapping" and any(
            isinstance(k, int) for k in cast_val.keys()
        ):
            need_header_peek = True

    if need_header_peek:
        resolved_headers = _peek_headers(
            kind, source, delimiter=delimiter, newline=newline, skip=skip
        )
        if resolved_headers is None:
            if layout == "columns" and has_header:
                return _freeze_mapping({}, frozen_cls)
            return () if layout == "columns" else []

    core_cols: list[str] | None = None
    pos_spec: list[tuple[str, int]] | None = None
    headerless_indices: list[int] | None = None

    if norm_cols is not None:
        if not has_header:
            if any(isinstance(c, str) for c in norm_cols):
                raise TypeError(
                    "Column names require header=True or an explicit header sequence"
                )
            headerless_indices = [int(c) for c in norm_cols]
        elif resolved_headers is not None:
            core_cols, pos_spec = _resolve_header_selection(resolved_headers, norm_cols)
        else:
            core_cols = [str(c) for c in norm_cols]

    # Duplicate header collision with int indices, or headerless int projection.
    if pos_spec is not None or (
        headerless_indices is not None and (cast_kind != "core" or layout == "rows")
    ):
        parse_limit = (limit + 1) if (header is True and limit is not None) else limit
        seq_casts_on_pos, base_cast, by_idx = _prepare_pos_casts(
            pos_spec, cast_kind, cast_val
        )
        raw_rows = _core_parse(
            kind,
            source,
            delimiter=delimiter,
            newline=newline,
            header=False,
            cast=base_cast,
            columns=None,
            layout="rows",
            skip=skip,
            limit=parse_limit,
            frozen=False,
            packed=False,
        )
        raw_untyped: list[list[Any]] | None = None
        if cast_kind == "mapping":
            raw_untyped = _core_parse(
                kind,
                source,
                delimiter=delimiter,
                newline=newline,
                header=False,
                cast=False,
                columns=None,
                layout="rows",
                skip=skip,
                limit=parse_limit,
                frozen=False,
                packed=False,
            )
            _, by_idx = _resolve_mapping_for_headers(cast_val, resolved_headers)
            if pos_spec is not None and resolved_headers is not None:
                # Duplicate header selection by name or index needs key-level mapping.
                for k, fn in cast_val.items():
                    if isinstance(k, str):
                        for i, hname in enumerate(resolved_headers):
                            if hname == k:
                                by_idx[i] = fn
        if header is True:
            raw_rows = raw_rows[1:]
            if raw_untyped is not None:
                raw_untyped = raw_untyped[1:]
        if seq_casts_on_pos:
            raw_untyped = raw_rows

        if cast_kind == "callable":
            raw_rows = _apply_callable_to_rows(
                raw_rows,
                cast_val,
                has_header=False,
                frozen_cls=None,
                freeze=False,
            )

        if layout == "columns":
            projected_rows = _project_positional_rows(
                raw_rows,
                pos_spec,
                headerless_indices,
                by_idx,
                raw_untyped,
                frozen_cls=None,
                freeze=False,
            )
            out_names = [n for n, _ in pos_spec] if pos_spec is not None else None
            return _transpose_rows_to_columns(projected_rows, out_names, frozen_cls)

        return _project_positional_rows(
            raw_rows,
            pos_spec,
            headerless_indices,
            by_idx,
            raw_untyped,
            frozen_cls=frozen_cls,
            freeze=True,
        )

    # Headerless columnar projection with integer column indices and core casts.
    if headerless_indices is not None and layout == "columns" and cast_kind == "core":
        cols_res = _core_parse(
            kind,
            source,
            delimiter=delimiter,
            newline=newline,
            header=False,
            cast=cast_val,
            columns=None,
            layout="columns",
            skip=skip,
            limit=limit,
            frozen=True,
            packed=True,
        )
        if not cols_res:
            return ()
        row_count = max((len(c) for c in cols_res), default=0)
        missing_col = (None,) * row_count
        return tuple(
            cols_res[idx] if idx < len(cols_res) else missing_col
            for idx in headerless_indices
        )

    if cast_kind == "core":
        return _core_parse(
            kind,
            source,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=cast_val,
            columns=core_cols,
            layout=layout,
            skip=skip,
            limit=limit,
            frozen=True,
            packed=True,
        )

    if cast_kind == "callable":
        parsed = _core_parse(
            kind,
            source,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=False,
            columns=core_cols,
            layout=layout,
            skip=skip,
            limit=limit,
            frozen=False,
            packed=False,
        )
        if layout == "columns":
            return _apply_callable_to_columns(
                parsed, cast_val, has_header=has_header, frozen_cls=frozen_cls
            )
        return _apply_callable_to_rows(
            parsed, cast_val, has_header=has_header, frozen_cls=frozen_cls
        )

    # cast_kind == "mapping"
    by_name, by_idx = _resolve_mapping_for_headers(cast_val, resolved_headers)
    if has_header:
        mapped_cols = (
            [c for c in core_cols if c in by_name]
            if core_cols is not None
            else list(by_name.keys())
        )
    else:
        mapped_cols = None

    if (has_header and not mapped_cols) or (not has_header and not by_idx):
        return _core_parse(
            kind,
            source,
            delimiter=delimiter,
            newline=newline,
            header=header,
            cast=True,
            columns=core_cols,
            layout=layout,
            skip=skip,
            limit=limit,
            frozen=True,
            packed=True,
        )

    auto_res = _core_parse(
        kind,
        source,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=True,
        columns=core_cols,
        layout=layout,
        skip=skip,
        limit=limit,
        frozen=False,
        packed=True,
    )
    raw_res = _core_parse(
        kind,
        source,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=False,
        columns=mapped_cols,
        layout=layout,
        skip=skip,
        limit=limit,
        frozen=False,
        packed=False,
    )
    if layout == "columns":
        return _apply_mapping_to_columns(
            auto_res,
            raw_res,
            has_header=has_header,
            by_name=by_name,
            by_idx=by_idx,
            frozen_cls=frozen_cls,
        )
    return _apply_mapping_to_rows(
        auto_res,
        raw_res,
        has_header=has_header,
        by_name=by_name,
        by_idx=by_idx,
        frozen_cls=frozen_cls,
    )


def loads(
    data: str | bytes | bytearray | memoryview,
    *,
    header: HeaderOption = True,
    cast: ParseCastOption = True,
    layout: Literal["rows", "columns"] = "rows",
    columns: ColumnSelector | None = None,
    skip: int = 0,
    limit: int | None = None,
    delimiter: str | None = None,
    newline: str | None = None,
) -> Any:
    """Parse CSV/TSV from an in-memory ``str`` or buffer-like object."""
    kind: Literal["str", "bytes"] = "str" if isinstance(data, str) else "bytes"
    return _execute_whole_parse(
        kind,
        data,
        header=header,
        cast=cast,
        layout=layout,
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
    layout: Literal["rows", "columns"] = "rows",
    columns: ColumnSelector | None = None,
    skip: int = 0,
    limit: int | None = None,
    delimiter: str | None = None,
    newline: str | None = None,
) -> Any:
    """Parse CSV/TSV from a filesystem path or readable file-like object."""
    if isinstance(fp_or_path, (str, os.PathLike)):
        path = os.fsdecode(os.fspath(fp_or_path))
        return _execute_whole_parse(
            "path",
            path,
            header=header,
            cast=cast,
            layout=layout,
            columns=columns,
            skip=skip,
            limit=limit,
            delimiter=delimiter,
            newline=newline,
        )

    read_fn = getattr(fp_or_path, "read", None)
    if not callable(read_fn):
        raise TypeError("Incompatible format!")
    raw = read_fn()
    if not isinstance(raw, (str, bytes, bytearray, memoryview)):
        raise TypeError("Incompatible format!")
    return loads(
        raw,
        header=header,
        cast=cast,
        layout=layout,
        columns=columns,
        skip=skip,
        limit=limit,
        delimiter=delimiter,
        newline=newline,
    )


def dumps(
    data: Any,
    *,
    header: HeaderOption | None = None,
    delimiter: str = ",",
    newline: str = "\r\n",
    layout: Literal["rows", "columns"] | None = None,
) -> str:
    """Serialize rows or columnar data into an RFC 4180 CSV/TSV ``str``."""
    return _core.stringify_py(
        data,
        delimiter,
        newline,
        header,
        None,
        layout,
    )


def dump(
    data: Any,
    fp_or_path: PathInput | TextIO | BinaryIO,
    *,
    header: HeaderOption | None = None,
    delimiter: str = ",",
    newline: str = "\r\n",
    layout: Literal["rows", "columns"] | None = None,
) -> None:
    """Serialize rows or columnar data to a path or writable file-like object."""
    if isinstance(fp_or_path, (str, os.PathLike)):
        _core.dump_path_py(
            data,
            os.fsdecode(os.fspath(fp_or_path)),
            delimiter,
            newline,
            header,
            None,
            layout,
        )
        return

    write_fn = getattr(fp_or_path, "write", None)
    if not callable(write_fn):
        raise TypeError("Incompatible format!")
    if _is_binary_fp(fp_or_path):
        write_fn(_core.bytes_py(data, delimiter, newline, header, None, layout))
    else:
        write_fn(_core.stringify_py(data, delimiter, newline, header, None, layout))


def detect_delimiter(data: str | bytes | bytearray | memoryview) -> str:
    """Detect the field delimiter used in ``data``."""
    return _core.detect_delimiter_py(data)


def detect_newline(data: str | bytes | bytearray | memoryview) -> str:
    """Detect the line terminator used in ``data``."""
    return _core.detect_newline_py(data)
