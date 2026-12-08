from __future__ import annotations

import builtins
import io
import math
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

import supacsv


def test_top_level_does_not_expose_stdlib_csv_names() -> None:
    for name in ("reader", "writer", "DictReader", "DictWriter"):
        assert not hasattr(supacsv, name)


def test_loads_input_types() -> None:
    text = "id,name,score,ok\n1,Alice,9.5,true\n2,Bob,-3,false\n"
    raw = text.encode("utf-8")
    expected: list[dict[str, Any]] = [
        {"id": 1, "name": "Alice", "score": 9.5, "ok": True},
        {"id": 2, "name": "Bob", "score": -3, "ok": False},
    ]

    assert supacsv.loads(text) == expected
    assert supacsv.loads(raw) == expected
    assert supacsv.loads(bytearray(raw)) == expected
    assert supacsv.loads(memoryview(raw)) == expected

    padded = b"XXXX" + raw + b"YYYY"
    assert supacsv.loads(memoryview(padded)[4 : 4 + len(raw)]) == expected


def test_load_path_str_and_file_objects(tmp_path: Path) -> None:
    payload = "a,b,c\r\n1,hello,true\r\n2,world,false\r\n"
    csv_path = tmp_path / "sample.csv"
    csv_path.write_bytes(payload.encode("utf-8"))
    expected: list[dict[str, Any]] = [
        {"a": 1, "b": "hello", "c": True},
        {"a": 2, "b": "world", "c": False},
    ]

    assert supacsv.load(csv_path) == expected
    assert supacsv.load(str(csv_path)) == expected
    assert supacsv.load(io.StringIO(payload)) == expected
    assert supacsv.load(io.BytesIO(payload.encode("utf-8"))) == expected

    with csv_path.open("r", encoding="utf-8", newline="") as text_fp:
        assert supacsv.load(text_fp) == expected
    with csv_path.open("rb") as bin_fp:
        assert supacsv.load(bin_fp) == expected


def test_header_modes_and_immutable_row_types() -> None:
    text = "a,b\n1,hello\n2,world\n"

    dict_rows = supacsv.loads(text, header=True)
    assert isinstance(dict_rows, list)
    assert dict_rows == [{"a": 1, "b": "hello"}, {"a": 2, "b": "world"}]
    for row in dict_rows:
        assert isinstance(row, Mapping)
        if sys.version_info >= (3, 15):
            frozendict_type: type[object] = getattr(builtins, "frozendict")
            assert isinstance(row, frozendict_type)
            with pytest.raises(TypeError):
                row["a"] = 99  # type: ignore[index]

    tuple_rows = supacsv.loads(text, header=False)
    assert tuple_rows == [("a", "b"), (1, "hello"), (2, "world")]
    assert all(type(row) is tuple for row in tuple_rows)

    custom_rows = supacsv.loads("1,2\n3,4\n", header=["x", "y"])
    assert custom_rows == [{"x": 1, "y": 2}, {"x": 3, "y": 4}]
    if sys.version_info >= (3, 15):
        frozendict_type = getattr(builtins, "frozendict")
        assert all(isinstance(row, frozendict_type) for row in custom_rows)


def test_cast_true_and_false() -> None:
    text = (
        "i,neg,big,f,sci,negzero,b_t,b_f,empty,q_num,q_bool,stays_str\n"
        '42,-7,99999999999999999999,3.14,1.5e2,-0.0,true,false,,"42","true",True\n'
        '0,+5,-9223372036854775808,.25,-1e-500,-0,false,true,,"3.14","false",0x10\n'
    )
    rows = supacsv.loads(text, cast=True)
    assert isinstance(rows, list)
    assert len(rows) == 2

    first = rows[0]
    assert first["i"] == 42 and type(first["i"]) is int
    assert first["neg"] == -7 and type(first["neg"]) is int
    assert first["big"] == 99999999999999999999 and type(first["big"]) is int
    assert first["f"] == 3.14 and type(first["f"]) is float
    assert first["sci"] == 150.0 and type(first["sci"]) is float
    assert first["negzero"] == 0.0 and not math.copysign(1.0, first["negzero"]) < 0
    assert first["b_t"] is True
    assert first["b_f"] is False
    assert first["empty"] == ""
    assert first["q_num"] == "42" and type(first["q_num"]) is str
    assert first["q_bool"] == "true" and type(first["q_bool"]) is str
    assert first["stays_str"] == "True"

    second = rows[1]
    assert second["i"] == 0
    assert second["neg"] == 5
    assert second["big"] == -9223372036854775808
    assert second["f"] == 0.25
    assert second["sci"] == 0.0
    assert second["negzero"] == 0 and type(second["negzero"]) is int
    assert second["stays_str"] == "0x10"

    # Non-castable numeric lookalikes stay strings
    non_num = "a,b,c,d,e,f\nNaN,Infinity, 42,2026-01-31,1e309,TRUE\n"
    assert supacsv.loads(non_num, cast=True) == [
        {
            "a": "NaN",
            "b": "Infinity",
            "c": " 42",
            "d": "2026-01-31",
            "e": "1e309",
            "f": "TRUE",
        }
    ]

    # cast=False keeps every field as str
    raw_rows = supacsv.loads("a,b,c\n1,true,3.5\n", cast=False)
    assert raw_rows == [{"a": "1", "b": "true", "c": "3.5"}]


def test_columns_projection() -> None:
    text = "a,b,c,d\n1,2,3,4\n5,6,7,8\n"
    assert supacsv.loads(text, columns=["c", "a"]) == [
        {"c": 3, "a": 1},
        {"c": 7, "a": 5},
    ]

    # Missing requested column resolves to None
    assert supacsv.loads(text, columns=["b", "missing"]) == [
        {"b": 2, "missing": None},
        {"b": 6, "missing": None},
    ]

    # Duplicate header: last column wins
    dup = "x,y,x\n1,2,3\n4,5,6\n"
    assert supacsv.loads(dup, columns=["x"]) == [{"x": 3}, {"x": 6}]


def test_skip_and_limit() -> None:
    text = '# comment 1\n"# multiline\ncomment 2"\na,b\n1,10\n2,20\n3,30\n'
    assert supacsv.loads(text, skip=2) == [
        {"a": 1, "b": 10},
        {"a": 2, "b": 20},
        {"a": 3, "b": 30},
    ]
    assert supacsv.loads(text, skip=2, limit=2) == [
        {"a": 1, "b": 10},
        {"a": 2, "b": 20},
    ]
    assert supacsv.loads(text, skip=2, limit=0) == []
    assert supacsv.loads(text, skip=100) == []


def test_detect_delimiter_and_newline() -> None:
    assert supacsv.detect_delimiter("a,b,c\n1,2,3\n") == ","
    assert supacsv.detect_delimiter("a;b;c\n1;2;3\n") == ";"
    assert supacsv.detect_delimiter("a\tb\tc\n1\t2\t3\n") == "\t"
    assert supacsv.detect_delimiter("a|b|c\n1|2|3\n") == "|"
    assert supacsv.detect_delimiter("a^b^c\n1^2^3\n") == "^"
    assert supacsv.detect_delimiter(b"a;b\r\n1;2\r\n") == ";"
    # Quoted semicolons should not fool comma detection
    assert supacsv.detect_delimiter('a,b\n"1;2;3",4\n') == ","

    assert supacsv.detect_newline("a,b\r\n1,2\r\n") == "\r\n"
    assert supacsv.detect_newline("a,b\n1,2\n") == "\n"
    assert supacsv.detect_newline("a,b\r1,2\r") == "\r"
    assert supacsv.detect_newline(b"a,b\n1,2\n") == "\n"
    # Newlines inside quotes are ignored
    assert supacsv.detect_newline('"a\nb",c\r\n1,2\r\n') == "\r\n"

    # Auto-detect inside loads
    assert supacsv.loads("k;v\r\nx;10\r\ny;20\r\n") == [
        {"k": "x", "v": 10},
        {"k": "y", "v": 20},
    ]
    assert supacsv.loads("k\tv\nx\t10\ny\t20\n") == [
        {"k": "x", "v": 10},
        {"k": "y", "v": 20},
    ]
    # Explicit delimiter override
    assert supacsv.loads("a:b\n1:2\n", delimiter=":") == [{"a": 1, "b": 2}]


def test_utf8_bom_multiline_and_escaped_quotes() -> None:
    text = (
        "\ufeffname,note,emoji\r\n"
        '"café","line1\r\nline2 ""quoted""","🚀"\r\n'
        '"日本語","a,b,c","🎉"\r\n'
    )
    expected: list[dict[str, Any]] = [
        {"name": "café", "note": 'line1\r\nline2 "quoted"', "emoji": "🚀"},
        {"name": "日本語", "note": "a,b,c", "emoji": "🎉"},
    ]
    assert supacsv.loads(text) == expected
    assert supacsv.loads(b"\xef\xbb\xbf" + text[1:].encode("utf-8")) == expected

    # Empty and header-only inputs
    assert supacsv.loads("") == []
    assert supacsv.loads(b"") == []
    assert supacsv.loads("a,b,c\n") == []


def test_dumps_and_dump_roundtrip(tmp_path: Path) -> None:
    rows: list[dict[str, Any]] = [
        {"id": 1, "name": 'Alice "A"', "score": 9.5, "ok": True, "note": "a\nb"},
        {"id": 2, "name": "Bob, Jr.", "score": -2, "ok": False, "note": ""},
    ]
    encoded = supacsv.dumps(rows)
    assert isinstance(encoded, str)
    assert "\r\n" in encoded
    assert supacsv.loads(encoded) == rows

    # Explicit header order, custom delimiter and newline
    reordered = supacsv.dumps(rows, header=["name", "id"], delimiter=";", newline="\n")
    assert "\r\n" not in reordered
    assert supacsv.loads(reordered, delimiter=";") == [
        {"name": 'Alice "A"', "id": 1},
        {"name": "Bob, Jr.", "id": 2},
    ]

    # Sequence of sequences defaults to header=False
    matrix = [(1, "a", True), (2, "b", False)]
    encoded_matrix = supacsv.dumps(matrix)
    assert supacsv.loads(encoded_matrix, header=False) == matrix

    # Empty input
    assert supacsv.dumps([]) == ""

    # Immutable rows returned by loads roundtrip through dumps
    parsed_rows = supacsv.loads(encoded)
    assert supacsv.dumps(parsed_rows) == encoded

    # dump to Path, str path, StringIO, BytesIO
    out_path = tmp_path / "out.csv"
    supacsv.dump(rows, out_path)
    assert out_path.read_bytes() == encoded.encode("utf-8")
    assert supacsv.load(out_path) == rows

    out_str_path = tmp_path / "out_str.csv"
    supacsv.dump(rows, str(out_str_path))
    assert out_str_path.read_bytes() == encoded.encode("utf-8")

    sio = io.StringIO()
    supacsv.dump(rows, sio)
    assert sio.getvalue() == encoded

    bio = io.BytesIO()
    supacsv.dump(rows, bio)
    assert bio.getvalue() == encoded.encode("utf-8")


def test_dumps_parallel_parity_and_bailouts() -> None:
    from supacsv import _core

    # Exercise parallel two-pass (strings/Unicode), single-pass (floats),
    # dicts, frozendicts, and fallback bailouts (>60-bit int, custom __str__,
    # reordered dict keys) above the 2048-row parallel threshold.
    n = 3000

    class CustomObj:
        def __str__(self) -> str:
            return 'custom,"val"'

    # 1. Mixed Unicode (ASCII, Latin-1, UCS-2, UCS-4), quotes, multiline, bool, None
    unicode_rows: list[list[Any]] = [
        [
            i,
            f'sku-{i} "quoted"',
            "café" if i % 4 == 0 else ("Термокружка" if i % 4 == 1 else "👨‍👩‍👧‍👦"),
            "line1\r\nline2",
            i % 2 == 0,
            None if i % 5 == 0 else -i,
        ]
        for i in range(n)
    ]
    assert supacsv.dumps(unicode_rows, header=False) == _core.bytes_py(
        unicode_rows, ",", "\r\n", False, None, None
    ).decode("utf-8")

    # 2. Float-heavy rows (hits single-pass chunked parallel path + Ryū + hundredths)
    float_rows: list[list[Any]] = [
        ["id", "x", "y", "z"],
        *[
            [
                i,
                round(i * 0.01, 2),
                (i + 1) * 1e-7,
                float("nan") if i == 10 else -i * 0.12345678,
            ]
            for i in range(n)
        ],
    ]
    assert supacsv.dumps(float_rows, header=False) == _core.bytes_py(
        float_rows, ",", "\r\n", False, None, None
    ).decode("utf-8")

    # 3. Dict rows (pointer-identity dense path) + frozendict roundtrip
    dict_rows = [{"a": f"row-{i}", "b": i, "c": 'q"u'} for i in range(n)]
    expected_dicts = _core.bytes_py(dict_rows, ",", "\r\n", None, None, None).decode(
        "utf-8"
    )
    assert supacsv.dumps(dict_rows) == expected_dicts
    parsed = supacsv.loads(expected_dicts)
    assert supacsv.dumps(parsed) == expected_dicts

    # 4. Bailout cases: oversized >60-bit int, custom __str__, mismatched dict key order
    bail_rows: list[list[Any]] = [[i, "ok"] for i in range(n)]
    bail_rows[n - 1] = [1 << 100, CustomObj()]
    assert supacsv.dumps(bail_rows, header=False) == _core.bytes_py(
        bail_rows, ",", "\r\n", False, None, None
    ).decode("utf-8")

    bail_dicts = [{"a": i, "b": "x"} for i in range(n)]
    bail_dicts[n - 1] = {"b": "x", "a": n - 1}
    assert supacsv.dumps(bail_dicts) == _core.bytes_py(
        bail_dicts, ",", "\r\n", None, None, None
    ).decode("utf-8")


def test_late_utf8_escaped_multiline_no_mojibake(tmp_path: Path) -> None:
    """Escaped UTF-8 cells after an ASCII prefix must not decode as ASCII/Latin-1."""
    lines: list[str] = ["id,title,body"]
    # >70 KB pure-ASCII prefix so block 0 starts with ASCII in non_ascii_blocks[0..].
    for i in range(1000):
        lines.append(
            f"{i},ascii_title_{i:04d},plain_ascii_payload_padding_{i:06d}_abcdefghijklmnopqrstuvwxyz"
        )
    # Dense CJK + 4-byte emoji + doubled quotes + multiline CRLF (>300 KB total).
    utf8_title = '日本語のテスト文字列データ 🚀🔥🎉🧬🤖, "quoted"'
    utf8_body = 'Line1 日本語 "escaped"\r\nLine2 emoji 🚀🔥\r\nLine3 end'
    for i in range(1000, 3500):
        t = f"{utf8_title} #{i}".replace('"', '""')
        b = f"{utf8_body} #{i}".replace('"', '""')
        lines.append(f'{i},"{t}","{b}"')
    csv_text = "\r\n".join(lines) + "\r\n"
    csv_bytes = csv_text.encode("utf-8")
    csv_path = tmp_path / "late_utf8_multiline.csv"
    csv_path.write_bytes(csv_bytes)

    expected_title_1000 = f"{utf8_title} #1000"
    expected_body_1000 = f"{utf8_body} #1000"
    expected_title_last = f"{utf8_title} #3499"
    expected_body_last = f"{utf8_body} #3499"

    # header=True (box_field_dict) across loads, load, and stream.loads
    for parsed in (
        supacsv.loads(csv_bytes, cast=False),
        supacsv.loads(csv_text, cast=False),
        supacsv.load(csv_path, cast=False),
        list(supacsv.stream.loads(csv_bytes, cast=False)),
        list(supacsv.stream.loads(csv_text, cast=False)),
    ):
        assert len(parsed) == 3500
        assert parsed[0]["title"] == "ascii_title_0000"
        assert parsed[1000]["title"] == expected_title_1000
        assert parsed[1000]["body"] == expected_body_1000
        assert parsed[-1]["title"] == expected_title_last
        assert parsed[-1]["body"] == expected_body_last

    # header=False (box_field_owned)
    for parsed_no_hdr in (
        supacsv.loads(csv_bytes, header=False, cast=False),
        supacsv.loads(csv_text, header=False, cast=False),
        supacsv.load(csv_path, header=False, cast=False),
    ):
        assert len(parsed_no_hdr) == 3501
        assert parsed_no_hdr[1001][1] == expected_title_1000
        assert parsed_no_hdr[1001][2] == expected_body_1000
        assert parsed_no_hdr[-1][1] == expected_title_last
        assert parsed_no_hdr[-1][2] == expected_body_last

    # layout="columns" across load(path), loads(bytes), loads(str)
    for cols in (
        supacsv.load(csv_path, layout="columns", cast=False),
        supacsv.loads(csv_bytes, layout="columns", cast=False),
        supacsv.loads(csv_text, layout="columns", cast=False),
    ):
        assert len(cols["title"]) == 3500
        assert cols["title"][1000] == expected_title_1000
        assert cols["body"][1000] == expected_body_1000
        assert cols["title"][-1] == expected_title_last
        assert cols["body"][-1] == expected_body_last


def test_parallel_dumps_dict_key_and_type_drift() -> None:
    """Parallel dumps must handle key/type drift + UTF-8 + special floats."""
    from supacsv import _core

    rows: list[dict[str, Any]] = []
    for i in range(2_000):
        if i < 1_000:
            rows.append(
                {
                    "id": i,
                    "val": i * 0.25,
                    "text": f'hello "🚀" {i}',
                    "opt": None if i % 4 == 0 else "ok",
                }
            )
        elif i < 1_500:
            d: dict[str, Any] = {
                "text": f'日本語 "{i}"',
                "id": i,
                "val": float("nan") if i % 3 == 0 else float("inf"),
                "extra": 99,
            }
            if i % 2 == 0:
                d["opt"] = f"v{i}"
            rows.append(d)
        else:
            # Dynamically constructed (non-interned) string key matching "text"
            dyn_text = "".join(["t", "e", "x", "t"])
            rows.append(
                {
                    "id": f"str-{i}",
                    "val": -0.0,
                    dyn_text: "dyn",
                    "opt": True,
                    "extra2": 1,
                }
            )

    s_dumps = supacsv.dumps(rows)
    s_stream = "".join(supacsv.stream.dumps(rows))
    assert s_dumps == s_stream
    assert s_dumps == _core.bytes_py(rows, ",", "\r\n", None, None, None).decode(
        "utf-8"
    )
