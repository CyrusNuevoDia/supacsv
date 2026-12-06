from __future__ import annotations

import csv
import io
import json
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import pytest

from supacsv import bytes as csv_bytes
from supacsv import parse, stream, stringify

SPECTRUM_DIR = (
    Path(__file__).resolve().parents[2] / "ts" / "tests" / "fixtures" / "spectrum"
)
SPECTRUM_CASES = [
    "comma_in_quotes",
    "empty",
    "empty_crlf",
    "escaped_quotes",
    "json",
    "location_coordinates",
    "newlines",
    "newlines_crlf",
    "quotes_and_newlines",
    "simple",
    "simple_crlf",
    "utf8",
]


def chunk_str_sync(text: str, size: int) -> Iterator[str]:
    for i in range(0, len(text), size):
        yield text[i : i + size]


def chunk_bytes_sync(data: bytes, size: int) -> Iterator[bytes]:
    for i in range(0, len(data), size):
        yield data[i : i + size]


async def chunk_str_async(text: str, size: int) -> AsyncIterator[str]:
    for i in range(0, len(text), size):
        yield text[i : i + size]


async def chunk_bytes_async(data: bytes, size: int) -> AsyncIterator[bytes]:
    for i in range(0, len(data), size):
        yield data[i : i + size]


@pytest.mark.parametrize("name", SPECTRUM_CASES)
async def test_stream_spectrum_tiny_chunks(name: str) -> None:
    csv_raw = (SPECTRUM_DIR / f"{name}.csv").read_bytes()
    csv_text = csv_raw.decode("utf-8")
    expected = json.loads((SPECTRUM_DIR / f"{name}.json").read_text(encoding="utf-8"))

    for size in (1, 3, 7, 17, 64):
        assert (
            list(stream.parse(chunk_str_sync(csv_text, size), header=True, cast=False))
            == expected
        )
        assert (
            list(stream.parse(chunk_bytes_sync(csv_raw, size), header=True, cast=False))
            == expected
        )

        out_as: list[Any] = []
        async for row in stream.parse(
            chunk_str_async(csv_text, size), header=True, cast=False
        ):
            out_as.append(row)
        assert out_as == expected

        out_ab: list[Any] = []
        async for row in stream.parse(
            chunk_bytes_async(csv_raw, size), header=True, cast=False
        ):
            out_ab.append(row)
        assert out_ab == expected


async def test_early_break_and_limit_stop_pulling() -> None:
    import contextlib

    sync_pulls = 0

    def sync_src() -> Iterator[str]:
        nonlocal sync_pulls
        sync_pulls += 1
        yield "a,b\n1,2\n3,4\n"
        sync_pulls += 1
        yield "5,6\n7,8\n"

    first_sync = []
    for row in stream.parse(sync_src(), header=True, delimiter=",", newline="\n"):
        first_sync.append(row)
        break
    assert first_sync == [{"a": 1, "b": 2}]
    assert sync_pulls == 1

    auto_pulls = 0
    big_line = "a,b\n" + ("1,2\n" * 1200)

    def auto_src() -> Iterator[str]:
        nonlocal auto_pulls
        auto_pulls += 1
        yield big_line
        auto_pulls += 1
        yield "3,4\n"

    first_auto = []
    for row in stream.parse(auto_src(), header=True):
        first_auto.append(row)
        break
    assert first_auto == [{"a": 1, "b": 2}]
    assert auto_pulls == 1

    async_pulls = 0
    async_closed = False

    async def async_src() -> AsyncIterator[bytes]:
        nonlocal async_pulls, async_closed
        try:
            async_pulls += 1
            yield b"x,y\n10,20\n"
            async_pulls += 1
            yield b"30,40\n"
        finally:
            async_closed = True

    first_async = []
    async with contextlib.aclosing(
        stream.parse(async_src(), header=True, delimiter=",", newline="\n")
    ) as rows:
        async for row in rows:
            first_async.append(row)
            break
    assert first_async == [{"x": 10, "y": 20}]
    assert async_pulls == 1
    assert async_closed is True

    # limit=1 closes the underlying async generator immediately without aclosing()
    limit_pulls = 0
    limit_closed = False

    async def async_limit_src() -> AsyncIterator[bytes]:
        nonlocal limit_pulls, limit_closed
        try:
            limit_pulls += 1
            yield b"x,y\n10,20\n30,40\n"
            limit_pulls += 1
            yield b"50,60\n"
        finally:
            limit_closed = True

    limit_rows = []
    async for row in stream.parse(
        async_limit_src(), header=True, delimiter=",", newline="\n", limit=1
    ):
        limit_rows.append(row)
    assert limit_rows == [{"x": 10, "y": 20}]
    assert limit_pulls == 1
    assert limit_closed is True

    async_auto_pulls = 0

    async def async_auto_src() -> AsyncIterator[bytes]:
        nonlocal async_auto_pulls
        async_auto_pulls += 1
        yield big_line.encode("utf-8")
        async_auto_pulls += 1
        yield b"3,4\n"

    first_async_auto = []
    async for row in stream.parse(async_auto_src(), header=True):
        first_async_auto.append(row)
        break
    assert first_async_auto == [{"a": 1, "b": 2}]
    assert async_auto_pulls == 1


async def test_split_bom_utf8_and_escaped_quotes_1byte_chunks() -> None:
    text = '\ufeffid,msg\r\n1,"héllo 世界 🚀 ""quoted""\r\nnext"\r\n2,ok\r\n'
    raw = text.encode("utf-8")
    expected = [
        {"id": 1, "msg": 'héllo 世界 🚀 "quoted"\r\nnext'},
        {"id": 2, "msg": "ok"},
    ]

    assert list(stream.parse(chunk_bytes_sync(raw, 1))) == expected
    out: list[Any] = []
    async for row in stream.aparse(chunk_bytes_async(raw, 1)):
        out.append(row)
    assert out == expected


async def test_stream_file_like_and_async_reader(tmp_path: Path) -> None:
    p = tmp_path / "data.csv"
    p.write_bytes(b"a,b\n1,hello\n2,world\n3,!\n")

    with stream.parse(p, limit=2) as reader:
        assert list(reader) == [{"a": 1, "b": "hello"}, {"a": 2, "b": "world"}]

    assert list(stream.parse(io.BytesIO(b"a,b\n1,2\n"))) == [{"a": 1, "b": 2}]
    assert list(stream.parse(io.StringIO("a,b\n1,2\n"))) == [{"a": 1, "b": 2}]

    class AsyncFile:
        def __init__(self, data: bytes) -> None:
            self._data = data
            self._pos = 0

        async def read(self, size: int = 4) -> bytes:
            if self._pos >= len(self._data):
                return b""
            chunk = self._data[self._pos : self._pos + size]
            self._pos += size
            return chunk

    out: list[Any] = []
    async for row in stream.parse(AsyncFile(b"a,b\n1,x\n2,y\n")):
        out.append(row)
    assert out == [{"a": 1, "b": "x"}, {"a": 2, "b": "y"}]


async def test_stream_fuzz_parity() -> None:
    state = 0x57EA1234

    def rand() -> float:
        nonlocal state
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        return state / 0x100000000

    delims = [",", ";", "\t", "|", "^"]
    newlines = ["\r\n", "\n", "\r"]
    tokens = [
        "abc",
        "123",
        "-45.67",
        "0",
        "true",
        "false",
        "",
        "café",
        "日本語",
        "🚀✨",
        'say "hi"',
        "a,b;c\td|e^f",
        "line1\nline2",
        "line1\r\nline2",
        "   ",
        "00123",
        "NaN",
        'a"b"c',
    ]

    def quote_cell(val: str, delim: str) -> str:
        if rand() < 0.35 or '"' in val or delim in val or "\n" in val or "\r" in val:
            return '"' + val.replace('"', '""') + '"'
        return val

    for i in range(60):
        delim = delims[i % len(delims)]
        nl = newlines[i % len(newlines)]
        cols = 1 + int(rand() * 7)
        nrows = 1 + int(rand() * 25)
        use_header = rand() < 0.5
        cast = rand() < 0.5

        lines: list[str] = []
        if use_header:
            hdrs = [f"h_{c}_{i}" for c in range(cols)]
            lines.append(delim.join(quote_cell(h, delim) for h in hdrs))
        for _ in range(nrows):
            delta = (-1 if rand() < 0.5 else 1) if rand() < 0.15 else 0
            row_cols = max(1, cols + delta)
            cells = [
                quote_cell(tokens[int(rand() * len(tokens))], delim)
                for _ in range(row_cols)
            ]
            lines.append(delim.join(cells))

        csv_text = nl.join(lines) + (nl if rand() < 0.5 else "")
        csv_raw = csv_text.encode("utf-8")
        expected = parse(
            csv_text, delimiter=delim, newline=nl, header=use_header, cast=cast
        )

        assert (
            list(
                stream.parse(
                    chunk_bytes_sync(csv_raw, 5),
                    delimiter=delim,
                    newline=nl,
                    header=use_header,
                    cast=cast,
                )
            )
            == expected
        )

        async_out: list[Any] = []
        async for row in stream.parse(
            chunk_bytes_async(csv_raw, 7),
            delimiter=delim,
            newline=nl,
            header=use_header,
            cast=cast,
        ):
            async_out.append(row)
        assert async_out == expected


async def test_stream_stringify_and_bytes_batches() -> None:
    rows: list[dict[str, Any]] = [{"x": i, "y": "a"} for i in range(2000)]
    rows.append({"extra": "unused", "y": "last"})
    rows.append({})

    expected_str = stringify(rows)
    expected_b = csv_bytes(rows)

    assert "".join(stream.stringify(rows)) == expected_str
    assert "".join(stream.stringify(iter(rows))) == expected_str
    assert b"".join(stream.bytes(iter(rows))) == expected_b

    async def async_rows() -> AsyncIterator[dict[str, Any]]:
        for r in rows:
            yield r

    s_chunks: list[str] = []
    async for ch in stream.stringify(async_rows()):
        s_chunks.append(ch)
    assert "".join(s_chunks) == expected_str

    b_chunks: list[bytes] = []
    async for ch in stream.bytes(async_rows()):
        b_chunks.append(ch)
    assert b"".join(b_chunks) == expected_b

    # Final empty array row after batch boundary (2000 + [])
    arr_rows: list[list[Any]] = [["a"] for _ in range(2000)] + [[]]
    assert "".join(stream.stringify(iter(arr_rows))) == stringify(arr_rows)


def test_stream_record_boundaries_with_quotes_and_split_crlf() -> None:
    padding = b"x" * 5000
    chunks = [
        padding + b',alpha\r\nbare"quote,tail\r',
        b'\nsecond,"first ' + padding + b' ""note""\r\nnext',
        b' page"\r\nthird,"trailing ' + padding + b'"',
        b'" quote"\r\nlast,end',
    ]
    expected = list(csv.reader(io.StringIO(b"".join(chunks).decode(), newline="")))
    assert list(stream.parse(chunks, header=False, cast=False)) == expected


def test_stream_last_escaped_quote_before_embedded_line_break() -> None:
    prefix = b"x" * 6000
    chunks = [prefix + b',"one ""two""\n', b'three"\r', b'\nlast,bare"quote\n']
    assert list(stream.parse(chunks, header=False, cast=False)) == [
        [prefix.decode(), 'one "two"\nthree'],
        ["last", 'bare"quote'],
    ]


def test_stream_decodes_utf8_across_ascii_reads() -> None:
    padding = "x" * 5000
    raw = padding.encode()
    chunks = [
        b"0," + raw + b'\n1,"start \xe2',
        b'\x98\x83 end"\n2,' + raw + b'\n3,"' + "東京".encode(),
        b"!" + raw + b'"\n4,ASCII\n',
        b"5," + raw + b"\n",
    ]
    assert list(stream.parse(chunks, header=False, cast=False)) == [
        ["0", padding],
        ["1", "start ☃ end"],
        ["2", padding],
        ["3", "東京!" + padding],
        ["4", "ASCII"],
        ["5", padding],
    ]


def test_stream_large_read_reuses_header_keys_and_preserves_error_delivery() -> None:
    header = b"shared key,shared key,payload\n"
    record = b'1,2,"' + b"x" * 254 + b'""quote""\nnext"\n'
    batch = record * 700
    chunks = [header + record, batch, batch + b"3,4,\xff\n"]
    reader = iter(stream.parse(iter(chunks), delimiter=",", newline="\n"))
    first = next(reader)
    key = next(iter(first))
    for _ in range(700):
        row = next(reader)
        assert row == first
        assert next(iter(row)) is key
    with pytest.raises(UnicodeDecodeError):
        next(reader)
