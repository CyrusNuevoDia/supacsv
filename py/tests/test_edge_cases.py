from __future__ import annotations

import array
import csv as stdlib_csv
import io
import math
from collections.abc import Callable
from pathlib import Path
from typing import Any

import supacsv
from supacsv import _core, csv


def _chunk_bytes(raw: bytes, size: int) -> list[bytes]:
    return [raw[i : i + size] for i in range(0, len(raw), size)]


def _chunk_str(text: str, size: int) -> list[str]:
    return [text[i : i + size] for i in range(0, len(text), size)]


def _assert_all_python_engines_match(
    tmp_path: Path,
    text: str,
    *,
    header: bool | list[str] = True,
    cast: bool = True,
    delimiter: str | None = None,
    newline: str | None = None,
    columns: list[str] | None = None,
    skip: int = 0,
    limit: int | None = None,
    expected: Any = None,
    allow_str_chunks: bool = True,
) -> Any:
    raw = text.encode("utf-8")
    p = tmp_path / "case.csv"
    p.write_bytes(raw)

    kwargs: dict[str, Any] = {
        "header": header,
        "cast": cast,
        "skip": skip,
    }
    if delimiter is not None:
        kwargs["delimiter"] = delimiter
    if newline is not None:
        kwargs["newline"] = newline
    if columns is not None:
        kwargs["columns"] = columns
    if limit is not None:
        kwargs["limit"] = limit

    res_str = supacsv.loads(text, **kwargs)
    if expected is not None:
        assert res_str == expected
    res_bytes = supacsv.loads(raw, **kwargs)
    assert res_bytes == res_str
    assert supacsv.load(p, **kwargs) == res_str
    assert supacsv.load(io.BytesIO(raw), **kwargs) == res_str
    assert supacsv.load(io.StringIO(text, newline=""), **kwargs) == res_str

    assert list(supacsv.stream.loads(text, **kwargs)) == res_str
    assert list(supacsv.stream.loads(raw, **kwargs)) == res_str
    assert list(supacsv.stream.loads(_chunk_bytes(raw, 7), **kwargs)) == res_str
    if allow_str_chunks:
        assert list(supacsv.stream.loads(_chunk_str(text, 7), **kwargs)) == res_str
    with supacsv.stream.load(p, **kwargs) as reader:
        assert list(reader) == res_str
    return res_str


def test_simd_vector_and_chunk_boundary_offsets(tmp_path: Path) -> None:
    boundaries = (16, 32, 64, 8192, 65536)
    header = "k,q,v\r\n"

    for boundary in boundaries:
        for delta in (-1, 0, 1):
            target = boundary + delta
            pad = "a" * max(0, target - len(header) - 4)
            cases = [
                f'{header}{pad},"x""y",10\r\n{pad},"z",20\r\n',
                f"{header}{pad}1,2\r\n{pad}3,4\r\n",
                f'{header}{pad}"a\r\nb",30\r\n',
                f'{header}{"x" * max(0, boundary - len(header) - 1)}\r\n"end",99\r\n',
            ]
            for text in cases:
                raw = text.encode("utf-8")
                expected = supacsv.loads(text)
                assert supacsv.loads(raw) == expected
                assert list(supacsv.stream.loads(_chunk_bytes(raw, 16))) == expected

    # Exact payload lengths around 8192 and 65536
    row = "12345678,abcdefgh,true,1.5\r\n"
    hdr = "a,b,c,d\r\n"
    for exact_len in (8191, 8192, 8193, 65535, 65536, 65537):
        count = math.ceil((exact_len - len(hdr)) / len(row))
        text = (hdr + row * count)[:exact_len]
        raw = text.encode("utf-8")
        assert len(raw) == exact_len
        expected = _assert_all_python_engines_match(tmp_path, text)
        cols = supacsv.loads(raw, layout="columns")
        if expected:
            assert len(cols["a"]) == len(expected)


def test_crlf_utf8_and_skip_pending_cr_across_tiny_and_block_chunks(
    tmp_path: Path,
) -> None:
    # Split \r|\n at exact chunk end (outside quotes and inside quotes)
    crlf_chunks = [
        b"a,b\r",
        b'\n"hello\r',
        b'\nworld",1\r',
        b"\nplain,2\r",
        b"\n",
    ]
    full_crlf = b"".join(crlf_chunks)
    expected_crlf = [{"a": "hello\r\nworld", "b": 1}, {"a": "plain", "b": 2}]
    assert supacsv.loads(full_crlf) == expected_crlf
    assert list(supacsv.stream.loads(crlf_chunks)) == expected_crlf

    # Split \r|\n at the exact end of the final skipped row (`skip_pending_cr`)
    for nl_opt in (None, "\r\n"):
        skip_chunks = [b"skip_row\r", b"\na,b\r\n1,2\r\n"]
        assert list(supacsv.stream.loads(skip_chunks, skip=1, newline=nl_opt)) == [
            {"a": 1, "b": 2}
        ]
        skip_str_chunks = ["skip_row\r", "\na,b\r\n1,2\r\n"]
        assert list(supacsv.stream.loads(skip_str_chunks, skip=1, newline=nl_opt)) == [
            {"a": 1, "b": 2}
        ]
        assert list(
            _core.create_stream_reader(
                skip_chunks, skip=1, newline=nl_opt, preserve_empty=True, header=False
            )
        ) == [["a", "b"], [1, 2]]

    # Large >128 KB stream where skipped line ends with \r at FIRST_BLOCK_SIZE (128 KiB)
    # Test exact (128 KiB - 1) + CR so \n starts the next read.
    first_block = 128 * 1024
    skip_prefix = ("s" * (first_block - 1)) + "\r"
    tail = "\na,b\r\n1,2\r\n3,4\r\n" + ("5,6\r\n" * 5000)
    big_skip_raw = (skip_prefix + tail).encode("utf-8")
    big_skip_path = tmp_path / "skip_cr_128k.csv"
    big_skip_path.write_bytes(big_skip_raw)
    assert supacsv.load(big_skip_path, skip=1, newline="\r\n") == list(
        supacsv.stream.load(big_skip_path, skip=1, newline="\r\n")
    )
    assert supacsv.load(big_skip_path, skip=1) == list(
        supacsv.stream.load(big_skip_path, skip=1)
    )

    # Multi-byte UTF-8 (2B, 3B, 4B, ZWJ emoji, combining mark) split at 1/2/3/7 bytes
    uni_text = (
        '"h\u00e9\u20ac\u65e5\u672c\u8a9e\U0001f680","combining_e\u0301"\r\n'
        '"\U0001f468\u200d\U0001f469\u200d\U0001f467\u200d\U0001f466""q""",plain_\u00e9\u20ac\U0001f680\r\n'
        "\u65e5\u672c\u8a9e,e\u0301_end\r\n"
    )
    uni_raw = uni_text.encode("utf-8")
    expected_uni = supacsv.loads(uni_text, cast=False)
    assert supacsv.loads(uni_raw, cast=False) == expected_uni
    for step in (1, 2, 3, 7):
        assert (
            list(supacsv.stream.loads(_chunk_bytes(uni_raw, step), cast=False))
            == expected_uni
        )
        assert (
            list(supacsv.stream.loads(_chunk_str(uni_text, step), cast=False))
            == expected_uni
        )

    # Multi-byte UTF-8 spanning 256 KB / 512 KB parallel stream boundaries
    uni_row = '1,"\u00e9\u20ac\u65e5\u672c\u8a9e \U0001f680 ""ok""",2\r\n'
    large_uni = "id,txt,n\r\n" + uni_row * 18_000
    assert len(large_uni.encode("utf-8")) > 512 * 1024
    expected_large = supacsv.loads(large_uni)
    assert list(supacsv.stream.loads(large_uni)) == expected_large
    assert list(supacsv.stream.loads(large_uni.encode("utf-8"))) == expected_large


def test_utf8_bom_and_zero_length_chunks(tmp_path: Path) -> None:
    # Empty BOM-only
    assert supacsv.loads("\ufeff") == []
    assert supacsv.loads(b"\xef\xbb\xbf") == []
    assert list(supacsv.stream.loads([b"\xef", b"", b"\xbb", b"", b"\xbf"])) == []

    # Single-column & quoted headers with BOM across 1-byte chunks & zero-length chunks
    for text, expected in (
        ("\ufeffcol\n1\n2\n", [{"col": 1}, {"col": 2}]),
        ('\ufeff"a,b",c\n1,2\n', [{"a,b": 1, "c": 2}]),
    ):
        _assert_all_python_engines_match(tmp_path, text, expected=expected)
        raw = text.encode("utf-8")
        interleaved = [b""]
        for b in _chunk_bytes(raw, 1):
            interleaved.extend((b, b""))
        assert list(supacsv.stream.loads(interleaved)) == expected

    # Mid-file BOM bytes MUST be preserved (never stripped)
    mid_bom = 'a,b\nfoo\ufeffbar,1\n"\ufeffbaz",2\n\ufeffx,3\n'
    _assert_all_python_engines_match(
        tmp_path,
        mid_bom,
        expected=[
            {"a": "foo\ufeffbar", "b": 1},
            {"a": "\ufeffbaz", "b": 2},
            {"a": "\ufeffx", "b": 3},
        ],
    )


def test_quoting_and_malformed_rfc4180_corners(tmp_path: Path) -> None:
    # Purely "", """", """""" at start, middle, end
    pure_quotes = (
        's,m,e\n"","",""\n"""","""",""""\n"""""","""""",""""""\n"","""""",""""\n'
    )
    _assert_all_python_engines_match(
        tmp_path,
        pure_quotes,
        cast=False,
        expected=[
            {"s": "", "m": "", "e": ""},
            {"s": '"', "m": '"', "e": '"'},
            {"s": '""', "m": '""', "e": '""'},
            {"s": "", "m": '""', "e": '"'},
        ],
    )

    # Unclosed quotes at EOF (small & > 8 KB)
    _assert_all_python_engines_match(
        tmp_path,
        'a,b\n1,"unclosed\nline2',
        header=False,
        cast=False,
        expected=[("a", "b"), ("1", "unclosed\nline2")],
    )
    large_unclosed = 'a,b\n1,"' + ("x" * 10_000) + "\nmore\n2,3"
    expected_unclosed = _assert_all_python_engines_match(
        tmp_path, large_unclosed, header=True, cast=False
    )
    assert supacsv.loads(large_unclosed, layout="columns", cast=False)["b"] == tuple(
        r["b"] for r in expected_unclosed
    )

    # Bare mid-field quote & trailing chars after closing quote
    malformed = 'a"b,c\n"x"y,z\n""tail,end\n"p""q"tail,"r"\n'
    _assert_all_python_engines_match(
        tmp_path,
        malformed,
        header=False,
        cast=False,
        expected=[
            ('a"b', "c"),
            ("xy", "z"),
            ("tail", "end"),
            ('p"qtail', "r"),
        ],
    )

    # Embedded \r, \n, \r\n, NUL, delimiters, consecutive blank lines inside quotes
    embedded = (
        "id,body,tail\r\n"
        '1,"line1\rline2\n\n\nline3\r\n\x00a,b;c\t|",ok\r\n'
        '2,""\r\n\r\n"",done\r\n'
    )
    _assert_all_python_engines_match(tmp_path, embedded, delimiter=",", newline="\r\n")

    # Ragged rows + blank lines + trailing EOLs (\n, \r\n, \r)
    for eol in ("\n", "\r\n", "\r"):
        ragged = eol.join(["a,b,c", "", "1,2", "3,4,5,6", "", "7", ""]) + eol
        _assert_all_python_engines_match(
            tmp_path,
            ragged,
            header=True,
            newline=eol,
            expected=[
                {"a": 1, "b": 2, "c": None},
                {"a": 3, "b": 4, "c": 5},
                {"a": 7, "b": None, "c": None},
            ],
        )
        _assert_all_python_engines_match(
            tmp_path,
            ragged,
            header=False,
            newline=eol,
            expected=[("a", "b", "c"), (1, 2), (3, 4, 5, 6), (7,)],
        )
        cols_h = supacsv.loads(ragged, header=True, newline=eol, layout="columns")
        assert tuple(cols_h["c"]) == (None, 5, None)
        cols_nh = supacsv.loads(ragged, header=False, newline=eol, layout="columns")
        assert len(cols_nh) == 4
        assert cols_nh[3] == (None, None, 6, None)


def test_autocast_numeric_boundaries_and_parallel_columnar_promotion(
    tmp_path: Path,
) -> None:
    hdr = (
        "safe,u92,u93,i64max,i64over,i64min,i64under,maxf,overf,minsub,"
        "nzero,pzero,nzerodot,lead0,hexv,uscore,nanv,infv,ninfv,bt,bf,bU,bT,ws,emp,qemp"
    )
    row = (
        "9007199254740991,9007199254740992,9007199254740993,"
        "9223372036854775807,9223372036854775808,-9223372036854775808,-9223372036854775809,"
        "1e308,1e309,5e-324,"
        '-0,+0,-0.0,007,0x10,1_000,NaN,Infinity,-Infinity,true,false,TRUE,True, 42 ,,""'
    )
    text = f"{hdr}\n{row}\n"
    res = _assert_all_python_engines_match(tmp_path, text)
    r = res[0]
    assert r["safe"] == 9007199254740991 and type(r["safe"]) is int
    assert r["u92"] == 9007199254740992 and type(r["u92"]) is int
    assert r["u93"] == 9007199254740993 and type(r["u93"]) is int
    assert r["i64max"] == 9223372036854775807 and type(r["i64max"]) is int
    assert r["i64over"] == 9223372036854775808 and type(r["i64over"]) is int
    assert r["i64min"] == -9223372036854775808 and type(r["i64min"]) is int
    assert r["i64under"] == -9223372036854775809 and type(r["i64under"]) is int
    assert r["maxf"] == 1e308 and type(r["maxf"]) is float
    assert r["overf"] == "1e309" and type(r["overf"]) is str
    assert r["minsub"] == 5e-324 and type(r["minsub"]) is float
    assert r["nzero"] == 0 and type(r["nzero"]) is int
    assert r["pzero"] == 0 and type(r["pzero"]) is int
    assert r["nzerodot"] == 0.0 and math.copysign(1.0, r["nzerodot"]) > 0
    assert r["lead0"] == 7 and type(r["lead0"]) is int
    assert r["hexv"] == "0x10"
    assert r["uscore"] == "1_000"
    assert r["nanv"] == "NaN"
    assert r["infv"] == "Infinity"
    assert r["ninfv"] == "-Infinity"
    assert r["bt"] is True and r["bf"] is False
    assert r["bU"] == "TRUE" and r["bT"] == "True"
    assert r["ws"] == " 42 "
    assert r["emp"] == "" and r["qemp"] == ""

    cols = supacsv.loads(text, layout="columns")
    assert isinstance(cols["i64max"], array.array) and cols["i64max"].typecode == "q"
    assert isinstance(cols["i64min"], array.array) and cols["i64min"].typecode == "q"
    assert type(cols["i64over"]) is tuple and cols["i64over"] == (9223372036854775808,)
    assert type(cols["i64under"]) is tuple and cols["i64under"] == (
        -9223372036854775809,
    )

    # >2 MB parallel columnar edge cases:
    # 1) Int across chunks + float + unsafe > MAX_SAFE_INTEGER int stays exact tuple
    n = 90_000
    block_rows = ["a,b"] + ["1,10" for _ in range(n)]
    block_rows[1] = "9007199254740993,10"
    block_rows[60_000] = "1.5,20"
    payload = ("\n".join(block_rows) + "\n").encode("utf-8")
    assert len(payload) < 2 * 1024 * 1024
    # Pad column b so payload exceeds 2 MB threshold for parallel columnar pool
    padded_rows = ["a,b"] + [f"1,pad_{i:06d}_payload_data" for i in range(n)]
    padded_rows[1] = "9007199254740993,pad_x_payload_data"
    padded_rows[60_000] = "1.5,pad_y_payload_data"
    big_payload = ("\n".join(padded_rows) + "\n").encode("utf-8")
    assert len(big_payload) > 2 * 1024 * 1024

    big_cols = supacsv.loads(big_payload, layout="columns")
    assert type(big_cols["a"]) is tuple
    assert big_cols["a"][0] == 9007199254740993 and type(big_cols["a"][0]) is int
    assert big_cols["a"][59_999] == 1.5 and type(big_cols["a"][59_999]) is float

    # 2) Mixed Int + Float + None across partitions in >2 MB parallel columnar
    lines2 = ["k,v"] + [f"pad_{i:06d}_payload_data,1" for i in range(n)]
    lines2[50_000] = "pad_f_payload_data,1.5"
    lines2[85_000] = "pad_none_payload_data"  # missing col v -> None
    p2 = ("\n".join(lines2) + "\n").encode("utf-8")
    assert len(p2) > 2 * 1024 * 1024
    c2 = supacsv.loads(p2, layout="columns")
    assert type(c2["v"]) is tuple
    assert c2["v"][49_999] == 1.5
    assert c2["v"][84_999] is None


def test_headers_projection_skip_limit_and_detect_traps(tmp_path: Path) -> None:
    # Duplicate, empty, whitespace, special-char headers with projection
    special = ', ,dup,dup,"a:0,b","h\n1","h\\q"\n1,2,3,4,5,6,7\n8,9,10,11,12,13,14\n'
    _assert_all_python_engines_match(tmp_path, special)
    _assert_all_python_engines_match(
        tmp_path,
        special,
        columns=["a:0,b", "", " ", "h\n1", "missing"],
    )

    # Quote-aware skip + limit across tiny and >8 KB inputs
    multi_skip = (
        '# pre1\r\n"quoted\r\nmultiline\r\npreamble"\r\n'
        "a,b,c\r\n1,2,x\r\n3,4,y\r\n5,6,z\r\n"
    )
    _assert_all_python_engines_match(
        tmp_path,
        multi_skip,
        skip=2,
        limit=2,
        expected=[{"a": 1, "b": 2, "c": "x"}, {"a": 3, "b": 4, "c": "y"}],
    )
    _assert_all_python_engines_match(tmp_path, multi_skip, skip=99, expected=[])
    _assert_all_python_engines_match(tmp_path, multi_skip, skip=2, limit=0, expected=[])

    # Delimiter / newline auto-detection traps
    semi_trap = '"a;b;c",1,2\n"x;y;z",3,4\n'
    assert supacsv.detect_delimiter(semi_trap) == ","
    assert supacsv.detect_delimiter(semi_trap.encode()) == ","
    _assert_all_python_engines_match(tmp_path, semi_trap)

    tab_trap = '"a\tb\tc",1,2\n"x\ty\tz",3,4\n'
    assert supacsv.detect_delimiter(tab_trap) == ","
    assert supacsv.detect_delimiter(tab_trap.encode()) == ","
    _assert_all_python_engines_match(tmp_path, tab_trap)

    lone_cr = "a,b\r1,2\r3,4\r"
    assert supacsv.detect_newline(lone_cr) == "\r"
    assert supacsv.detect_newline(lone_cr.encode()) == "\r"
    _assert_all_python_engines_match(tmp_path, lone_cr)

    single_col = "only\n1\n2\n3\n"
    assert supacsv.detect_delimiter(single_col) == ","
    assert supacsv.detect_newline(single_col) == "\n"
    _assert_all_python_engines_match(tmp_path, single_col)

    mixed_nl = "a,b\r\n1,2\n3,4\r\n"
    _assert_all_python_engines_match(tmp_path, mixed_nl)

    # Custom multi-char / multi-byte delim & newline + skip across 1B / 1-char chunks
    custom_multi = '\ufeffskip_pre||"a||b";;c||1;;"x;;""y"""||2;;3||'
    exp_multi = _assert_all_python_engines_match(
        tmp_path, custom_multi, delimiter=";;", newline="||", skip=1
    )
    assert (
        list(
            supacsv.stream.loads(
                _chunk_bytes(custom_multi.encode("utf-8"), 1),
                delimiter=";;",
                newline="||",
                skip=1,
            )
        )
        == exp_multi
    )
    assert (
        list(
            supacsv.stream.loads(
                _chunk_str(custom_multi, 1),
                delimiter=";;",
                newline="||",
                skip=1,
            )
        )
        == exp_multi
    )

    custom_emoji = 'ignore🚀"h🚀1"€val🚀1€"a€b"🚀2€3🚀'
    exp_emoji = _assert_all_python_engines_match(
        tmp_path, custom_emoji, delimiter="€", newline="🚀", skip=1
    )
    assert (
        list(
            supacsv.stream.loads(
                _chunk_bytes(custom_emoji.encode("utf-8"), 1),
                delimiter="€",
                newline="🚀",
                skip=1,
            )
        )
        == exp_emoji
    )

    for tiny_skip in ("\na", "\ra"):
        _assert_all_python_engines_match(
            tmp_path, tiny_skip, header=False, skip=1, expected=[("a",)]
        )


def test_csv_dropin_cursor_and_exotic_dialect_parity(tmp_path: Path) -> None:
    def _event_with_tell(reader: Any, stream: Any) -> tuple[Any, int, int | None]:
        pos: int | None
        try:
            pos = stream.tell()
        except OSError:
            pos = None
        try:
            return (next(reader), reader.line_num, pos)
        except Exception as exc:
            try:
                err_pos = stream.tell()
            except OSError:
                err_pos = None
            return ((type(exc), exc.args), reader.line_num, err_pos)

    # 1. Exact file cursor position on early break & errors (disk & StringIO)
    payload = 'a,b\r\n"m1\nm2",10\r\n2,"unclosed\r\n3,4\r\n'
    f_path = tmp_path / "cursor_edge.csv"
    f_path.write_bytes(payload.encode("utf-8"))

    for nl in ("", None, "\r\n"):
        for strict in (False, True):

            def run_cursor(factory: Callable[..., Any], *, use_file: bool) -> list[Any]:
                fp = (
                    f_path.open("r", encoding="utf-8", newline=nl)
                    if use_file
                    else io.StringIO(payload, newline=nl)
                )
                with fp:
                    r = factory(fp, strict=strict)
                    events: list[Any] = [_event_with_tell(r, fp) for _ in range(4)]
                    events.append((fp.tell(), fp.read()))
                    return events

            assert run_cursor(csv.reader, use_file=True) == run_cursor(
                stdlib_csv.reader, use_file=True
            )
            assert run_cursor(csv.reader, use_file=False) == run_cursor(
                stdlib_csv.reader, use_file=False
            )

    # 2. field_size_limit exact cursor position after error
    limit_payload = "ok,1\ntoolongfield,2\nafter,3\n"
    limit_path = tmp_path / "limit_cursor.csv"
    limit_path.write_text(limit_payload, encoding="utf-8")
    prev = stdlib_csv.field_size_limit(5)
    try:

        def _tell_or_err(fp: Any) -> int | str:
            try:
                return int(fp.tell())
            except OSError as exc:
                return f"OSError:{exc}"

        def run_limit(factory: Callable[..., Any]) -> list[Any]:
            with limit_path.open("r", encoding="utf-8", newline="") as fp:
                r = factory(fp)
                return [
                    _event_with_tell(r, fp),
                    _event_with_tell(r, fp),
                    _tell_or_err(fp),
                    fp.read(),
                ]

        assert run_limit(csv.reader) == run_limit(stdlib_csv.reader)
    finally:
        stdlib_csv.field_size_limit(prev)

    # 3. doublequote=False + escapechar & skipinitialspace & QUOTE_* parity
    escape_cases = [
        r'a,"b\"c",d\,e' + "\n" + r'x,"y\\",z\\' + "\n",
        r'1, "hello\"world",  "spaced" ,tail' + "\n",
        'a,b,""\n"line1\r\nline2",\\,end\n',
    ]
    for case in escape_cases:
        for skipinit in (False, True):
            for dq in (False, True):
                for strict in (False, True):

                    def run_reader(factory: Callable[..., Any]) -> list[Any]:
                        r = factory(
                            io.StringIO(case),
                            escapechar="\\",
                            doublequote=dq,
                            skipinitialspace=skipinit,
                            strict=strict,
                        )
                        out: list[Any] = []
                        while True:
                            try:
                                out.append(("ok", next(r), r.line_num))
                            except StopIteration:
                                out.append(("stop", r.line_num))
                                break
                            except Exception as exc:
                                out.append(("err", type(exc), exc.args, r.line_num))
                                break
                        return out

                    assert run_reader(csv.reader) == run_reader(stdlib_csv.reader)

    # Writer parity: doublequote=False, escapechar, QUOTE_NONNUMERIC/NOTNULL/STRINGS
    writer_rows: list[list[Any]] = [
        ["plain", 'say "hi"', r"back\slash", "10", 42, 3.5, None, ""],
        ["a,b", "c\nd", "", None, -7, 0.25, "x", "z"],
    ]
    for quoting in (
        csv.QUOTE_MINIMAL,
        csv.QUOTE_ALL,
        csv.QUOTE_NONNUMERIC,
        csv.QUOTE_NONE,
        *(
            (getattr(csv, name),)
            for name in ("QUOTE_NOTNULL", "QUOTE_STRINGS")
            if hasattr(stdlib_csv, name)
        ),
    ):
        for dq in (False, True):
            kwargs_w: dict[str, Any] = {
                "quoting": quoting,
                "doublequote": dq,
                "escapechar": "\\",
                "lineterminator": "\n",
            }
            std_buf = io.StringIO()
            sup_buf = io.StringIO()
            try:
                stdlib_csv.writer(std_buf, **kwargs_w).writerows(writer_rows)
                std_out: Any = ("ok", std_buf.getvalue())
            except Exception as exc:
                std_out = ("err", type(exc), exc.args)
            try:
                csv.writer(sup_buf, **kwargs_w).writerows(writer_rows)
                sup_out: Any = ("ok", sup_buf.getvalue())
            except Exception as exc:
                sup_out = ("err", type(exc), exc.args)
            assert sup_out == std_out

    # Roundtrip strict=True malformed inputs
    for bad in ('"a"b,c\n', 'a"b,c\n', '"unclosed\n'):
        for strict in (False, True):

            def run_bad(factory: Callable[..., Any]) -> Any:
                try:
                    return ("ok", list(factory(io.StringIO(bad), strict=strict)))
                except Exception as exc:
                    return ("err", type(exc), exc.args)

            assert run_bad(csv.reader) == run_bad(stdlib_csv.reader)

    # QUOTE_NONE without escapechar raises identical csv.Error in writer
    for row in (["a,b"], ['quote"here'], ["line\nbreak"]):

        def run_qnone(factory: Callable[..., Any]) -> Any:
            buf = io.StringIO()
            try:
                factory(buf, quoting=csv.QUOTE_NONE).writerow(row)
                return ("ok", buf.getvalue())
            except Exception as exc:
                return ("err", type(exc), exc.args)

        assert run_qnone(csv.writer) == run_qnone(stdlib_csv.writer)

    # DictReader / DictWriter duplicate headers, empty header names, extrasaction
    dr_text = ",a,a\n1,2,3\n4\n"
    assert list(csv.DictReader(io.StringIO(dr_text))) == list(
        stdlib_csv.DictReader(io.StringIO(dr_text))
    )
    for extras in ("raise", "ignore"):

        def run_dw(factory: Callable[..., Any]) -> Any:
            buf = io.StringIO()
            try:
                dw = factory(buf, ["", "a"], extrasaction=extras, lineterminator="\n")
                dw.writeheader()
                dw.writerow({"": "v0", "a": "v1", "extra": "x"})
                return ("ok", buf.getvalue())
            except Exception as exc:
                return ("err", type(exc), exc.args)

        assert run_dw(csv.DictWriter) == run_dw(stdlib_csv.DictWriter)


def test_standardized_tabular_blank_line_skipping_and_stdlib_exemption(
    tmp_path: Path,
) -> None:
    # Delimiter detection with 2, 25, and 10,000 leading blank lines + mid-file blanks
    expected_semi = [
        {"a": 1, "b": 2},
        {"a": "3,4,5", "b": 6},
        {"a": "7,8,9", "b": 10},
    ]
    for lead_count in (2, 25, 10_000):
        semi_text = ("\n" * lead_count) + "a;b\n\n1;2\n\n3,4,5;6\n\n7,8,9;10\n\n"
        semi_bytes = semi_text.encode("utf-8")
        assert supacsv.detect_delimiter(semi_text) == ";"
        assert supacsv.detect_delimiter(semi_bytes) == ";"
        assert [
            dict(r) for r in _assert_all_python_engines_match(tmp_path, semi_text)
        ] == expected_semi
        assert [
            dict(r) for r in supacsv.stream.loads(_chunk_bytes(semi_bytes, 7))
        ] == expected_semi

    # BOM + leading CRLF blanks
    bom_semi = "\ufeff\r\n\r\na;b\r\n\r\n1,2;3\r\n"
    assert [dict(r) for r in supacsv.loads(bom_semi.encode("utf-8"))] == [
        {"a": "1,2", "b": 3}
    ]

    # Cross-API blank-line skipping parity across \n, \r\n, \r, custom newline "||",
    # header=True/False/list, columns, skip, limit, and layout="columns"
    for nl_opt, eol in ((None, "\n"), (None, "\r\n"), ("\r", "\r"), ("||", "||")):
        kw_nl: dict[str, Any] = (
            {} if nl_opt is None else {"newline": nl_opt, "delimiter": ","}
        )
        sample = f"{eol}{eol}a,b{eol}{eol}1,2{eol}{eol}3,4{eol}{eol}"
        res_hdr = _assert_all_python_engines_match(
            tmp_path, sample, header=True, cast=True, **kw_nl
        )
        assert [dict(r) for r in res_hdr] == [{"a": 1, "b": 2}, {"a": 3, "b": 4}]

        _assert_all_python_engines_match(
            tmp_path,
            sample,
            header=False,
            cast=True,
            expected=[("a", "b"), (1, 2), (3, 4)],
            **kw_nl,
        )
        _assert_all_python_engines_match(
            tmp_path,
            sample,
            header=["x", "y"],
            cast=False,
            columns=["y"],
            skip=1,
            limit=2,
            expected=[{"y": "b"}, {"y": "2"}],
            **kw_nl,
        )
        _assert_all_python_engines_match(
            tmp_path,
            sample,
            header=["x", "y"],
            cast=False,
            columns=["y"],
            skip=3,
            limit=2,
            expected=[{"y": "2"}, {"y": "4"}],
            **kw_nl,
        )
        cols = supacsv.loads(sample, layout="columns", **kw_nl)
        assert tuple(cols["a"]) == (1, 3)
        assert tuple(cols["b"]) == (2, 4)

    # Explicit empty cells (,, / "") and nonblank whitespace-only lines remain preserved
    nonblank_ws = '\na,b\n,\n""\n   \n1,2\n\n'
    ws_rows = _assert_all_python_engines_match(tmp_path, nonblank_ws, cast=False)
    assert [dict(r) for r in ws_rows] == [
        {"a": "", "b": ""},
        {"a": "", "b": None},
        {"a": "   ", "b": None},
        {"a": "1", "b": "2"},
    ]

    # Empty / blank / skip-exhausted / limit=0 explicit-header columnar parity
    for text, skip_n, limit_n in (
        ("", 0, None),
        ("\n\n  \r\n", 0, None),
        ("\n", 1, None),
        ("1,2\n", 0, 0),
    ):
        for cols_arg, expected_keys in ((None, {"a": (), "b": ()}), (["b"], {"b": ()})):
            res_str = supacsv.loads(
                text,
                header=["a", "b"],
                columns=cols_arg,
                layout="columns",
                skip=skip_n,
                limit=limit_n,
            )
            res_bytes = supacsv.loads(
                text.encode("utf-8"),
                header=["a", "b"],
                columns=cols_arg,
                layout="columns",
                skip=skip_n,
                limit=limit_n,
            )
            assert dict(res_str) == expected_keys
            assert dict(res_bytes) == expected_keys

    # >2 MB parallel input with leading, mid-file, and trailing blank lines
    half = "1,2\n" * 300_000
    big_blank = f"\n\na,b\n\n{half}\n\n\n{half}\n\n9,10\n\n"
    big_raw = big_blank.encode("utf-8")
    assert len(big_raw) > 2 * 1024 * 1024
    expected_rows = _assert_all_python_engines_match(
        tmp_path, big_blank, allow_str_chunks=False
    )
    assert len(expected_rows) == 600_001
    big_cols = supacsv.loads(big_raw, layout="columns")
    assert len(big_cols["a"]) == 600_001
    assert big_cols["a"][-1] == 9
    assert big_cols["b"][-1] == 10

    # Stdlib drop-in (from supacsv import csv) stays exempted (bare blanks -> [])
    stdlib_text = "\na,b\n\n1,2\n\n3,4\n\n"
    assert list(csv.reader(io.StringIO(stdlib_text))) == list(
        stdlib_csv.reader(io.StringIO(stdlib_text))
    )
    assert list(csv.reader(io.StringIO(stdlib_text))) == [
        [],
        ["a", "b"],
        [],
        ["1", "2"],
        [],
        ["3", "4"],
        [],
    ]
