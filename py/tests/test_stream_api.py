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


def test_stream_large_multiblock_parity(tmp_path: Path) -> None:
    """Exercise background block streaming across >512 KB chunk boundaries."""
    lines = ["# preamble 1", "# preamble 2", "id,label,score,note"]
    for i in range(25_000):
        label = f"cat_{i % 12}"
        score = f"{(i % 100) * 0.25:.2f}"
        if i % 500 == 0:
            lines.append(f'{i},{label},{score},"multi\r\nline ""quoted"" {i}"')
        elif i % 700 == 0:
            lines.append(f"{i},{label}")  # short row
        elif i % 900 == 0:
            lines.append(f"{i},{label},{score},ok,extra_col")  # wide row
        else:
            lines.append(f"{i},{label},{score},plain_{i}")
    raw = b"\xef\xbb\xbf" + ("\r\n".join(lines) + "\r\n").encode("utf-8")
    assert len(raw) > 512 * 1024

    path = tmp_path / "multiblock.csv"
    path.write_bytes(raw)

    expected_dicts = supacsv.load(path, skip=2)
    with supacsv.stream.load(path, skip=2) as rows:
        assert list(rows) == expected_dicts

    with supacsv.stream.loads(raw, skip=2) as rows:
        assert list(rows) == expected_dicts

    expected_tuples = supacsv.load(path, header=False, skip=2)
    with supacsv.stream.load(path, header=False, skip=2) as rows:
        assert list(rows) == expected_tuples

    # Limit and early close stop the background producer cleanly.
    with supacsv.stream.load(path, skip=2, limit=150) as rows:
        assert list(rows) == expected_dicts[:150]

    with supacsv.stream.load(path, skip=2) as rows:
        first_five = [next(rows) for _ in range(5)]
    assert first_five == expected_dicts[:5]


def test_stream_parallel_numeric_dense_parity_and_early_close(tmp_path: Path) -> None:
    """Exercise parallel unquoted numeric-dense streaming across >512 KB chunks."""
    lines = ["seq,sensor,x,y,temp,ok,tag"]
    for i in range(18_000):
        ok = "true" if i % 2 == 0 else "false"
        tag = f"t{i % 5}"
        lines.append(
            f"{i},{i % 900},{i * 0.000125:.6f},{(i % 7) * 1.5e-7:.2e},"
            f"{20 + (i % 40) * 0.5:.1f},{ok},{tag}"
        )
    raw = ("\n".join(lines) + "\n").encode("utf-8")
    assert len(raw) > 512 * 1024

    path = tmp_path / "numeric_dense.csv"
    path.write_bytes(raw)

    expected_dicts = supacsv.load(path)
    with supacsv.stream.load(path) as rows:
        assert list(rows) == expected_dicts

    with supacsv.stream.loads(raw) as rows:
        assert list(rows) == expected_dicts

    expected_tuples = supacsv.load(path, header=False)
    with supacsv.stream.load(path, header=False) as rows:
        assert list(rows) == expected_tuples

    with supacsv.stream.load(path, limit=150) as rows:
        assert list(rows) == expected_dicts[:150]

    with supacsv.stream.load(path) as rows:
        first_five = [next(rows) for _ in range(5)]
    assert first_five == expected_dicts[:5]


def test_stream_columnar_parallel_parity() -> None:
    """Exercise parallel columnar streaming across >MIN_PARALLEL_ROWS batches."""
    import array

    n = 2500
    ascii_cols = {
        "id": array.array("q", range(n)),
        "score": array.array("d", (i * 0.25 for i in range(n))),
        "label": [f'item "{i}"' if i % 50 == 0 else f"item_{i}" for i in range(n)],
        "flag": [i % 2 == 0 for i in range(n)],
    }
    expected_ascii = supacsv.dumps(ascii_cols)
    chunks = list(supacsv.stream.dumps(ascii_cols, batch_size=1024))
    assert len(chunks) >= 3
    assert "".join(chunks) == expected_ascii
    assert "".join(supacsv.stream.dumps(ascii_cols)) == expected_ascii

    assert "".join(supacsv.stream.dumps(ascii_cols, header=False)) == supacsv.dumps(
        ascii_cols, header=False
    )
    assert "".join(
        supacsv.stream.dumps(ascii_cols, delimiter="\t", newline="\n")
    ) == supacsv.dumps(ascii_cols, delimiter="\t", newline="\n")

    bio = io.BytesIO()
    supacsv.stream.dump(ascii_cols, bio)
    assert bio.getvalue() == expected_ascii.encode("utf-8")

    # Non-ASCII columnar exercises 2-pass PyUnicode & UTF-8 fallback.
    cities = ("caf\u00e9", "\u20ac10", "hi \U0001f600")
    unicode_cols = {
        "id": array.array("q", range(n)),
        "city": [cities[i % 3] for i in range(n)],
    }
    expected_uni = supacsv.dumps(unicode_cols)
    uni_chunks = list(supacsv.stream.dumps(unicode_cols, batch_size=1024))
    assert len(uni_chunks) >= 3
    assert "".join(uni_chunks) == expected_uni
    assert "".join(supacsv.stream.dumps(unicode_cols)) == expected_uni

    bio_uni = io.BytesIO()
    supacsv.stream.dump(unicode_cols, bio_uni)
    assert bio_uni.getvalue() == expected_uni.encode("utf-8")
