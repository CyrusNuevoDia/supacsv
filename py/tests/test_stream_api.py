from __future__ import annotations

import builtins
import io
import sys
from collections.abc import Iterator, Mapping
from pathlib import Path
from typing import Any

import pytest

import supacsv


def test_stream_loads_parity_and_chunked_iterables() -> None:
    text = (
        "\ufeffid,name,note,ok\r\n"
        '1,"Alice","hello\r\n""world""",true\r\n'
        '2,"café","a,b,c",false\r\n'
        "3,Bob,42.5,true\r\n"
    )
    raw = text.encode("utf-8")
    expected = supacsv.loads(text)

    assert list(supacsv.stream.loads(text)) == expected
    assert list(supacsv.stream.loads(raw)) == expected
    assert list(supacsv.stream.loads(bytearray(raw))) == expected
    assert list(supacsv.stream.loads(memoryview(raw))) == expected

    # Chunked string and byte iterables splitting inside quotes and CRLF
    str_chunks = (text[i : i + 7] for i in range(0, len(text), 7))
    assert list(supacsv.stream.loads(str_chunks)) == expected

    byte_chunks = (raw[i : i + 5] for i in range(0, len(raw), 5))
    assert list(supacsv.stream.loads(byte_chunks)) == expected

    # header=False, explicit header, cast=False, auto-detected delimiter
    assert list(supacsv.stream.loads(text, header=False)) == supacsv.loads(
        text, header=False
    )
    assert list(supacsv.stream.loads("1,2\n3,4\n", header=["x", "y"])) == [
        {"x": 1, "y": 2},
        {"x": 3, "y": 4},
    ]
    assert list(supacsv.stream.loads(text, cast=False)) == supacsv.loads(
        text, cast=False
    )
    semi = "a;b\n1;2\n3;4\n"
    assert list(supacsv.stream.loads(semi)) == supacsv.loads(semi)


def test_stream_load_sources_and_early_break(tmp_path: Path) -> None:
    payload = "a,b,c\r\n1,hello,true\r\n2,world,false\r\n3,test,true\r\n"
    csv_path = tmp_path / "stream.csv"
    csv_path.write_bytes(payload.encode("utf-8"))
    expected = supacsv.load(csv_path)

    assert list(supacsv.stream.load(csv_path)) == expected
    assert list(supacsv.stream.load(str(csv_path))) == expected
    assert list(supacsv.stream.load(io.BytesIO(payload.encode("utf-8")))) == expected
    assert list(supacsv.stream.load(io.StringIO(payload))) == expected

    # Early exit via context manager closes cleanly
    with supacsv.stream.load(csv_path) as reader:
        first = next(reader)
        assert first == expected[0]


def test_stream_immutable_row_types(tmp_path: Path) -> None:
    payload = "a,b\n1,x\n2,y\n"
    csv_path = tmp_path / "frozen.csv"
    csv_path.write_text(payload, encoding="utf-8")

    streamed_dicts = list(supacsv.stream.loads(payload))
    assert streamed_dicts == [{"a": 1, "b": "x"}, {"a": 2, "b": "y"}]
    for row in streamed_dicts:
        assert isinstance(row, Mapping)
        if sys.version_info >= (3, 15):
            frozendict_type: type[object] = getattr(builtins, "frozendict")
            assert isinstance(row, frozendict_type)
            with pytest.raises(TypeError):
                row["a"] = 99  # type: ignore[index]

    streamed_tuples = list(supacsv.stream.load(csv_path, header=False))
    assert streamed_tuples == [("a", "b"), (1, "x"), (2, "y")]
    assert all(type(row) is tuple for row in streamed_tuples)


def test_stream_columns_skip_and_limit(tmp_path: Path) -> None:
    payload = '# preamble 1\n"# multiline\npreamble 2"\na,b,c\n1,10,x\n2,20,y\n3,30,z\n'
    csv_path = tmp_path / "opts.csv"
    csv_path.write_text(payload, encoding="utf-8")

    expected = supacsv.loads(payload, skip=2, limit=2, columns=["c", "a", "missing"])
    assert (
        list(
            supacsv.stream.loads(
                payload, skip=2, limit=2, columns=["c", "a", "missing"]
            )
        )
        == expected
    )
    assert (
        list(
            supacsv.stream.load(
                csv_path, skip=2, limit=2, columns=["c", "a", "missing"]
            )
        )
        == expected
    )
    assert list(supacsv.stream.loads(payload, skip=2, limit=0)) == []


def test_stream_dumps_and_dump_parity(tmp_path: Path) -> None:
    rows: list[dict[str, Any]] = [
        {"id": i, "name": f'user "_{i}"', "score": i + 0.5, "ok": i % 2 == 0}
        for i in range(50)
    ]

    def row_gen() -> Iterator[dict[str, Any]]:
        yield from rows

    expected_csv = supacsv.dumps(rows)
    chunks = list(supacsv.stream.dumps(row_gen()))
    assert all(isinstance(chunk, str) for chunk in chunks)
    assert "".join(chunks) == expected_csv

    # Custom header, delimiter, newline
    expected_custom = supacsv.dumps(
        rows, header=["name", "id"], delimiter=";", newline="\n"
    )
    assert (
        "".join(
            supacsv.stream.dumps(
                row_gen(), header=["name", "id"], delimiter=";", newline="\n"
            )
        )
        == expected_custom
    )

    # Sequence rows (header=False default)
    matrix = [[i, f"v{i}", i % 2 == 0] for i in range(20)]
    assert "".join(supacsv.stream.dumps(iter(matrix))) == supacsv.dumps(matrix)

    # Empty iterator
    assert "".join(supacsv.stream.dumps(iter([]))) == ""

    # Immutable rows returned by loads streaming dump
    parsed_rows = supacsv.loads(expected_csv)
    assert "".join(supacsv.stream.dumps(iter(parsed_rows))) == expected_csv

    # stream.dump to Path, str path, BytesIO, StringIO
    out_path = tmp_path / "stream_out.csv"
    supacsv.stream.dump(row_gen(), out_path)
    assert out_path.read_bytes() == expected_csv.encode("utf-8")
    assert list(supacsv.stream.load(out_path)) == rows

    out_str_path = tmp_path / "stream_out_str.csv"
    supacsv.stream.dump(row_gen(), str(out_str_path))
    assert out_str_path.read_bytes() == expected_csv.encode("utf-8")

    bio = io.BytesIO()
    supacsv.stream.dump(row_gen(), bio)
    assert bio.getvalue() == expected_csv.encode("utf-8")

    sio = io.StringIO()
    supacsv.stream.dump(row_gen(), sio)
    assert sio.getvalue() == expected_csv
