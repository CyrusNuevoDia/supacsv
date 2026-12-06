from __future__ import annotations

import array
import builtins
import sys
from collections.abc import Mapping
from typing import Any

import pytest

import supacsv


def test_columnar_packed_and_immutable_types() -> None:
    text = "id,score,ok,name\n1,1.5,true,Alice\n2,2.5,false,Bob\n3,3.5,true,Cara\n"

    cols = supacsv.loads(text, layout="columns")
    assert isinstance(cols, Mapping)
    if sys.version_info >= (3, 15):
        frozendict_type: type[object] = getattr(builtins, "frozendict")
        assert isinstance(cols, frozendict_type)
        with pytest.raises(TypeError):
            cols["id"] = ()  # type: ignore[index]

    assert isinstance(cols["id"], array.array) and cols["id"].typecode == "q"
    assert list(cols["id"]) == [1, 2, 3]
    assert isinstance(cols["score"], array.array) and cols["score"].typecode == "d"
    assert list(cols["score"]) == [1.5, 2.5, 3.5]
    assert type(cols["ok"]) is tuple and cols["ok"] == (True, False, True)
    assert type(cols["name"]) is tuple and cols["name"] == ("Alice", "Bob", "Cara")


def test_columnar_header_false() -> None:
    text = "1,1.5,Alice\n2,2.5,Bob\n"

    cols = supacsv.loads(text, header=False, layout="columns")
    assert type(cols) is tuple
    assert len(cols) == 3
    assert isinstance(cols[0], array.array) and cols[0].typecode == "q"
    assert list(cols[0]) == [1, 2]
    assert isinstance(cols[1], array.array) and cols[1].typecode == "d"
    assert list(cols[1]) == [1.5, 2.5]
    assert type(cols[2]) is tuple and cols[2] == ("Alice", "Bob")


def test_columnar_type_promotions() -> None:
    # Safe int + float promotes to array('d')
    mixed_num = "v\n1\n2.5\n3\n"
    cols_num = supacsv.loads(mixed_num, layout="columns")
    assert isinstance(cols_num["v"], array.array) and cols_num["v"].typecode == "d"
    assert list(cols_num["v"]) == [1.0, 2.5, 3.0]

    # Unsafe 64-bit int (> 2^53 - 1) + float stays exact in a tuple
    unsafe_int = 9_007_199_254_740_993
    mixed_unsafe = f"v\n{unsafe_int}\n1.5\n"
    cols_unsafe = supacsv.loads(mixed_unsafe, layout="columns")
    assert type(cols_unsafe["v"]) is tuple
    assert cols_unsafe["v"] == (unsafe_int, 1.5)
    assert type(cols_unsafe["v"][0]) is int
    assert type(cols_unsafe["v"][1]) is float

    # Float + string promotes entire column to tuple[str, ...]
    float_to_str = "v\n1.5\n2.25\nhello\n3.5\n"
    cols_str = supacsv.loads(float_to_str, layout="columns")
    assert type(cols_str["v"]) is tuple
    assert cols_str["v"] == ("1.5", "2.25", "hello", "3.5")

    # Int + empty unquoted field promotes to tuple[str, ...]
    int_and_empty = "a,v\n1,10\n2,\n3,20\n"
    cols_empty = supacsv.loads(int_and_empty, layout="columns")
    assert isinstance(cols_empty["a"], array.array) and list(cols_empty["a"]) == [
        1,
        2,
        3,
    ]
    assert type(cols_empty["v"]) is tuple
    assert cols_empty["v"] == ("10", "", "20")

    # Ragged short row fills missing trailing cell with None
    ragged = "a,b\n1,10\n2\n3,30\n"
    cols_ragged = supacsv.loads(ragged, layout="columns")
    assert list(cols_ragged["a"]) == [1, 2, 3]
    assert type(cols_ragged["b"]) is tuple and cols_ragged["b"] == (10, None, 30)


def test_columnar_projection_skip_limit_and_empty() -> None:
    text = "skip me\na,b,c\n1,10,x\n2,20,y\n3,30,z\n"
    projected = supacsv.loads(
        text, layout="columns", skip=1, limit=2, columns=["c", "a", "missing"]
    )
    assert list(projected.keys()) == ["c", "a", "missing"]
    assert type(projected["c"]) is tuple and projected["c"] == ("x", "y")
    assert isinstance(projected["a"], array.array) and list(projected["a"]) == [1, 2]
    assert type(projected["missing"]) is tuple and projected["missing"] == (None, None)

    # Empty & header-only inputs
    assert supacsv.loads("", layout="columns") == {}
    assert supacsv.loads("", header=False, layout="columns") == ()
    assert supacsv.loads("a,b\n", layout="columns") == {"a": (), "b": ()}


def test_columnar_dumps_roundtrip() -> None:
    text = 'id,score,ok,name\r\n1,1.5,true,"Alice"\r\n2,2.5,false,"Bob"\r\n'
    cols = supacsv.loads(text, layout="columns")

    # Auto-detect columnar mapping in dumps and explicit layout="columns"
    encoded_auto = supacsv.dumps(cols)
    encoded_explicit = supacsv.dumps(cols, layout="columns")
    assert encoded_auto == encoded_explicit
    assert supacsv.loads(encoded_auto, layout="columns") == cols

    # Plain dict of lists also encodes cleanly in columnar layout
    plain_cols: dict[str, list[Any]] = {
        "id": [1, 2],
        "score": [1.5, 2.5],
        "ok": [True, False],
        "name": ["Alice", "Bob"],
    }
    assert supacsv.dumps(plain_cols, layout="columns") == encoded_auto

    # Explicit header projection when dumping columnar data
    subset = supacsv.dumps(cols, header=["name", "id"], layout="columns")
    assert supacsv.loads(subset) == [
        {"name": "Alice", "id": 1},
        {"name": "Bob", "id": 2},
    ]


def test_columnar_large_categorical_and_numeric() -> None:
    categories = ("alpha", "beta", "gamma", "delta")
    lines = ["id,val,cat"]
    for i in range(2500):
        lines.append(f"{i},{i * 0.5},{categories[i % 4]}")
    payload = ("\n".join(lines) + "\n").encode("utf-8")

    cols: Any = supacsv.loads(payload, layout="columns")
    assert isinstance(cols["id"], array.array) and len(cols["id"]) == 2500
    assert cols["id"][0] == 0 and cols["id"][-1] == 2499
    assert isinstance(cols["val"], array.array) and len(cols["val"]) == 2500
    assert cols["val"][-1] == 2499 * 0.5
    assert type(cols["cat"]) is tuple and len(cols["cat"]) == 2500
    assert cols["cat"][:4] == categories
    assert cols["cat"][-1] == categories[2499 % 4]
