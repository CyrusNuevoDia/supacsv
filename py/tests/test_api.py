from __future__ import annotations

import array
import io
import json
import math
from pathlib import Path
from typing import Any

import pytest

import supacsv
from supacsv import bytes as csv_bytes
from supacsv import parse, stream, stringify
from supacsv.bytes import bytes as subpath_bytes
from supacsv.parse import detect_delimiter, detect_newline, parse_bytes, parse_str

FIXTURES_DIR = (
    Path(__file__).resolve().parents[2] / "ts" / "tests" / "fixtures" / "historical"
)


def load_historical(name: str) -> tuple[str, Any]:
    csv_text = (FIXTURES_DIR / f"{name}.csv").read_text(encoding="utf-8")
    expected = json.loads((FIXTURES_DIR / f"{name}.json").read_text(encoding="utf-8"))
    return csv_text, expected


def test_exports_and_builtin_bytes_handling(tmp_path: Path) -> None:
    assert callable(supacsv.parse)
    assert callable(supacsv.stringify)
    assert callable(supacsv.bytes)
    assert supacsv.bytes is csv_bytes
    assert supacsv.bytes is subpath_bytes

    assert parse("a,b\n1,true\n2,false") == [
        {"a": 1, "b": True},
        {"a": 2, "b": False},
    ]
    assert parse_str("a,b\n1,2") == [{"a": 1, "b": 2}]
    assert parse_bytes(b"a,b\n1,2") == [{"a": 1, "b": 2}]
    assert parse(bytearray(b"a,b\n1,2")) == [{"a": 1, "b": 2}]
    assert parse(memoryview(b"a,b\n1,2")) == [{"a": 1, "b": 2}]

    csv_file = tmp_path / "sample.csv"
    csv_file.write_bytes(b"a,b\n1,hello\n2,world\n")
    assert parse(csv_file) == [{"a": 1, "b": "hello"}, {"a": 2, "b": "world"}]

    with open(csv_file, "rb") as fb:
        assert parse(fb) == [{"a": 1, "b": "hello"}, {"a": 2, "b": "world"}]
    with open(csv_file, "r", encoding="utf-8") as ft:
        assert parse(ft) == [{"a": 1, "b": "hello"}, {"a": 2, "b": "world"}]

    bio = io.BytesIO(b"skip_me\na,b\n10,20\n")
    assert bio.readline() == b"skip_me\n"
    assert parse(bio) == [{"a": 10, "b": 20}]

    sio = io.StringIO("a,b\n3.5,true\n")
    assert parse(sio) == [{"a": 3.5, "b": True}]

    assert detect_delimiter("a;b\n1;2") == ";"
    assert detect_newline("a,b\r\n1,2") == "\r\n"
    assert detect_delimiter(csv_file) == ","
    assert detect_newline(csv_file) == "\n"


def test_delimiters_newlines_and_header_options() -> None:
    assert parse("a|b;;1|2;;3|4", delimiter="|", newline=";;") == [
        {"a": 1, "b": 2},
        {"a": 3, "b": 4},
    ]
    assert parse("1;2\n3;4", header=False, delimiter=";", newline="\n") == [
        [1, 2],
        [3, 4],
    ]
    assert parse("1850,20,0\r\n1850,25,1\r\n", header=["year", "age", "status"]) == [
        {"year": 1850, "age": 20, "status": 0},
        {"year": 1850, "age": 25, "status": 1},
    ]


def test_stringify_and_bytes_defaults_and_options() -> None:
    assert stringify([{"a": 1, "b": "x"}]) == '"a","b"\r\n1,"x"'
    assert stringify([{"a": 1, "b": "x"}], header=False) == '1,"x"'
    assert stringify([[1, "x"], [2, "y"]]) == '1,"x"\r\n2,"y"'
    assert stringify([(1, "x"), (2, "y")]) == '1,"x"\r\n2,"y"'
    assert (
        stringify({"a": array.array("d", [1.5, 2.5]), "b": ["x", "y"]})
        == '"a","b"\r\n1.5,"x"\r\n2.5,"y"'
    )
    assert (
        stringify({"a": array.array("q", [1, 2]), "b": ["x", "y"]})
        == '"a","b"\r\n1,"x"\r\n2,"y"'
    )
    assert stringify([[1, 2], [3, 4]], delimiter="|", newline="\n") == "1|2\n3|4"

    assert supacsv.bytes([{"a": 1, "b": "x"}]) == b'"a","b"\r\n1,"x"'
    assert supacsv.bytes([[1, 2], [3, 4]], delimiter="|", newline="\n") == b"1|2\n3|4"
    assert stringify([]) == ""
    assert supacsv.bytes([]) == b""

    # Mixed column types across rows
    assert (
        stringify([[None, 1, True], ["a,b", None, "yes"]]) == ',1,true\r\n"a,b",,"yes"'
    )

    # Floats & special values
    special_vals = [[1.25, -0.0, float("nan"), float("-inf"), float("inf")]]
    assert stringify(special_vals, newline="\n") == "1.25,0.0,NaN,-Infinity,Infinity"


def test_invalid_inputs_raise_type_error() -> None:
    bad_parse: list[Any] = [123, None, {}]
    for bad in bad_parse:
        with pytest.raises(TypeError, match="Incompatible format!"):
            parse(bad)

    bad_encode: list[Any] = [123, None, {}, {"a": 123}, {"a": "not-a-vec"}]
    for bad in bad_encode:
        with pytest.raises(TypeError, match="Incompatible format!"):
            stringify(bad)
        with pytest.raises(TypeError, match="Incompatible format!"):
            supacsv.bytes(bad)

    bad_stream_parse: list[Any] = [{}, 123, None]
    for bad in bad_stream_parse:
        with pytest.raises(TypeError, match="Incompatible format!"):
            list(stream.parse(bad))

    bad_stream_encode: list[Any] = ["not-an-array", {}, 123]
    for bad in bad_stream_encode:
        with pytest.raises(TypeError, match="Incompatible format!"):
            list(stream.stringify(bad))
        with pytest.raises(TypeError, match="Incompatible format!"):
            list(stream.bytes(bad))


def test_empty_and_whitespace_inputs() -> None:
    assert parse("") == []
    assert parse("   \r\n  ") == []
    assert parse("", header=False) == []
    assert parse("   \r\n  ", header=False) == []
    assert parse(b"") == []


@pytest.mark.parametrize("kind", ["bytearray", "view", "readonly"])
def test_custom_cast_snapshots_mutable_input(kind: str) -> None:
    backing = bytearray('a,b\r\nfirst,"café, x"\r\n'.encode())
    offset = backing.index(b"x")
    source: bytearray | memoryview = backing
    if kind == "view":
        source = memoryview(backing)
    elif kind == "readonly":
        source = memoryview(backing).toreadonly()

    def update_later_field(value: str) -> str:
        backing[offset] = ord("y")
        return value

    assert parse(source, cast=[update_later_field, str]) == [
        {"a": "first", "b": "café, x"}
    ]
    assert backing[offset] == ord("y")


def test_custom_cast_options_without_mutation() -> None:
    cast_opts = ["String", "Number", "String"]
    cast_copy = list(cast_opts)
    parsed = parse(
        "name,age,tel\r\nWill,32,001009999\r\n",
        header=True,
        cast=cast_copy,
    )
    assert parsed == [{"name": "Will", "age": 32, "tel": "001009999"}]
    assert cast_copy == ["String", "Number", "String"]

    def custom_fn(val: str) -> str | None:
        return None if val == "" else val

    assert parse("123,456\r\n,\r\n", header=False, cast=[custom_fn, "String"]) == [
        ["123", "456"],
        [None, ""],
    ]
    assert parse("123,456\r\n,\r\n", header=False, cast=["String", "Number"]) == [
        ["123", 456],
        ["", 0],
    ]
    assert parse("123,456\r\n42,3.5\r\n", header=False, cast=[int, float]) == [
        [123, 456.0],
        [42, 3.5],
    ]

    # Encode cast options
    assert stringify([["123", None], [None, "456"]], cast=["String", "Primitive"]) == (
        '"123",\r\n"null",456'
    )

    def encode_cell(val: Any) -> str:
        return "" if val is None else f'"{val}"'

    assert stringify(
        [["123", None], [None, "456"]], cast=[encode_cell, encode_cell]
    ) == ('"123",\r\n,"456"')


def test_explicit_header_across_heterogeneous_dicts() -> None:
    assert (
        stringify(
            [{"a": 1, "b": 2}, {"a": 1, "b": 2, "c": 3}],
            header=["a", "b", "c"],
        )
        == '"a","b","c"\r\n1,2,\r\n1,2,3'
    )
    assert (
        stringify(
            [{"b": 2, "a": 1}, {"c": 3, "a": 4, "b": 5}],
            header=["a", "b", "c"],
            newline="\n",
        )
        == '"a","b","c"\n1,2,\n4,5,3'
    )


@pytest.mark.parametrize("encode", [stringify, supacsv.bytes])
def test_dict_encoding_reads_later_values_after_cell_conversion(encode: Any) -> None:
    class UpdateRow:
        def __str__(self) -> str:
            row["value"] = 42
            return "updated"

    row = {"prefix": 1, "trigger": UpdateRow(), "value": 0}
    result = encode([row], header=False)
    assert result == ('1,"updated",42' if encode is stringify else b'1,"updated",42')


def test_historical_datasets_roundtrip() -> None:
    for name in ("marriage_census", "worldbank"):
        csv_text, expected = load_historical(name)
        assert parse(csv_text, header=True) == expected
        assert parse(csv_text.encode("utf-8"), header=True) == expected
        assert stringify(expected, header=True, newline="\n") == csv_text


def test_skip_and_limit_parity(tmp_path: Path) -> None:
    preamble = (
        "Report: Q4 2026\r\n"
        '"Multiline\r\npreamble note"\r\n'
        "id,name,val\r\n"
        "1,alice,10\r\n"
        "2,bob,20\r\n"
        "3,carol,30\r\n"
        "4,dave,40\r\n"
    )
    raw = preamble.encode("utf-8")
    path = tmp_path / "preamble.csv"
    path.write_bytes(raw)

    expected_all = [
        {"id": 1, "name": "alice", "val": 10},
        {"id": 2, "name": "bob", "val": 20},
        {"id": 3, "name": "carol", "val": 30},
        {"id": 4, "name": "dave", "val": 40},
    ]
    expected_two = expected_all[:2]

    for src in (preamble, raw, path):
        assert parse(src, header=True, skip=2) == expected_all
        assert parse(src, header=True, skip=2, limit=2) == expected_two
        assert parse(src, header=True, skip=2, limit=0) == []
        assert parse(src, header=True, skip=99) == []

    cols = parse(preamble, header=True, skip=2, limit=2, layout="columns")
    assert list(cols["id"]) == [1, 2]
    assert cols["name"] == ["alice", "bob"]

    assert not math.isnan(parse("x\n1.5\n")[0]["x"])


def test_eager_field_decoding_preserves_projection_and_limits() -> None:
    prefix = b"first,second\n" + b'"A""B\0C",ASCII text\n' * 1024
    assert parse(prefix, header=False, cast=False)[-1] == ['A"B\0C', "ASCII text"]
    mixed = prefix + "end,東京\n".encode()
    assert parse(mixed)[-1] == {"first": "end", "second": "東京"}

    invalid = prefix + b"end,\xff\n"
    for source in (invalid, memoryview(invalid), bytearray(invalid)):
        assert parse(source, columns=["first"])[-1] == {"first": "end"}
        assert len(parse(source, limit=1024)) == 1024
        with pytest.raises(UnicodeDecodeError):
            parse(source)


def test_repeated_unicode_fields_and_quoted_numbers() -> None:
    records = 'aébcd,"42"\naêbcd,42\n' * 4096
    rows = parse("label,value\n" + records)
    assert (
        rows
        == [{"label": "aébcd", "value": "42"}, {"label": "aêbcd", "value": 42}] * 4096
    )
    raw = records.encode()
    with pytest.raises(UnicodeDecodeError):
        parse(raw + b"a\xff\xa9bcd,42\n", header=False, cast=False)


@pytest.mark.parametrize("header", [True, False])
def test_large_rows_with_quotes_crossing_blocks(header: bool) -> None:
    # Put a physical newline inside a quoted field on both sides of a block cut.
    record = b'1,2,"' + b"x" * 311 + b'""note""\nsecond",3.25,true\r\n'
    data = b"key,key,message,n,active\r\n" + record * 6300 + b'5,6,"unfinished\n'
    rows = parse(data, header=header)
    assert rows == parse(bytearray(data), header=header)
    if header:
        assert rows[-1] == {
            "key": 6,
            "message": "unfinished\n",
            "n": None,
            "active": None,
        }
        assert rows[0]["message"].endswith('"note"\nsecond')
    else:
        assert rows[-1] == [5, 6, "unfinished\n"]


@pytest.mark.parametrize("marks", [("q", "r"), ("é", "ê")])
def test_large_rows_preserve_distinct_floats_and_escaped_text(
    marks: tuple[str, str],
) -> None:
    # The two notes differ only in their middle. Adjacent floats and quoted
    # numeric spellings must survive repeated values across many blocks.
    prefix = "a" * 88
    suffix = "z" * 88
    tokens = ["1.0", "1.0000000000000002", "-1.0", "5e-324", '"1.0"']
    notes = [f'{prefix} {mark} "quoted" {suffix}' for mark in marks]
    quoted_notes = [note.replace('"', '""') for note in notes]
    records = [f'"{note}",{token}\n' for note in quoted_notes for token in tokens]
    data = ("note,value\n" + "".join(records) * 1200).encode()
    rows = parse(data)
    values = [1.0, math.nextafter(1.0, math.inf), -1.0, 5e-324, "1.0"]
    assert rows == [{"note": note, "value": v} for note in notes for v in values] * 1200
    invalid = records[0].encode().replace(marks[0].encode(), b"\xff", 1)
    with pytest.raises(UnicodeDecodeError):
        parse(data + invalid)


def test_short_field_copy_handles_ascii_and_utf8_boundaries() -> None:
    for width in (2, 3, 4, 7, 8, 15, 16, 31, 32):
        fields = [b"a" * width, b"x" * (width - 1) + b"\x00"]
        fields += [
            b"x" * i + "é".encode() + b"z" * (width - 2 - i) for i in range(width - 1)
        ]
        row = b"\t".join(fields)
        assert parse(row, delimiter="\t", header=False, cast=False) == [
            [f.decode("utf-8") for f in fields]
        ]
        for i in range(width):
            invalid = b"x" * i + b"\xff" + b"z" * (width - i - 1)
            with pytest.raises(UnicodeDecodeError) as exc:
                parse(b"ok," + invalid, header=False, cast=False)
            assert (exc.value.object, exc.value.start) == (invalid, i)
