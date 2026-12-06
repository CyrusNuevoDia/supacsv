from __future__ import annotations

from typing import Any

from supacsv import parse


def parse_both(text: str, **kwargs: Any) -> tuple[Any, Any]:
    return parse(text, **kwargs), parse(text.encode("utf-8"), **kwargs)


def test_utf8_bom_stripping() -> None:
    expected = [{"a": 1, "b": "two"}, {"a": 3, "b": "four"}]
    assert parse("\ufeffa,b\n1,two\n3,four\n") == expected
    assert parse(b"\xef\xbb\xbfa,b\n1,two\n3,four\n") == expected
    assert parse("\ufeff") == []
    assert parse(b"\xef\xbb\xbf") == []


def test_single_cell_blank_lines_and_empty_cells() -> None:
    assert parse_both("hello", header=False) == ([["hello"]], [["hello"]])
    assert parse_both("42", header=False) == ([[42]], [[42]])
    assert parse_both("a\nb\nc", header=False, cast=False) == (
        [["a"], ["b"], ["c"]],
        [["a"], ["b"], ["c"]],
    )
    assert parse_both("a,b,c\n", header=True) == ([], [])
    assert parse_both("a,b\r\n\r\n1,2\r\n\r\n3,4\r\n", header=False) == (
        [["a", "b"], [1, 2], [3, 4]],
        [["a", "b"], [1, 2], [3, 4]],
    )
    assert parse_both("a,b,c\n,,\n1,2,3", header=False, cast=False) == (
        [["a", "b", "c"], ["", "", ""], ["1", "2", "3"]],
        [["a", "b", "c"], ["", "", ""], ["1", "2", "3"]],
    )
    assert parse_both("a,b\n1,", header=False, cast=False) == (
        [["a", "b"], ["1", ""]],
        [["a", "b"], ["1", ""]],
    )


def test_mixed_line_endings() -> None:
    mixed = "a,b\r\n1,2\n3,4\r5,6\r\n"
    expected = [{"a": 1, "b": 2}, {"a": 3, "b": 4}, {"a": 5, "b": 6}]
    assert parse_both(mixed, header=True) == (expected, expected)


def test_quote_torture_and_malformed_quotes() -> None:
    assert parse_both('"", """", """"""', header=False, cast=False) == (
        [["", ' """"', ' """"""']],
        [["", ' """"', ' """"""']],
    )
    assert parse_both('"","""",""""""""', header=False, cast=False) == (
        [["", '"', '"""']],
        [["", '"', '"""']],
    )
    multiline_hdr = '"col\n1","col""2"\r\n"val\r\n1","a,b;c"\r\n'
    assert parse_both(multiline_hdr, header=True) == (
        [{"col\n1": "val\r\n1", 'col"2': "a,b;c"}],
        [{"col\n1": "val\r\n1", 'col"2': "a,b;c"}],
    )

    # Unclosed quote at EOF
    assert parse_both('a,b\n1,"unclosed field', header=False, cast=False) == (
        [["a", "b"], ["1", "unclosed field"]],
        [["a", "b"], ["1", "unclosed field"]],
    )
    # Stray quote mid-field
    assert parse_both('foo"bar,baz\n1,2', header=False, cast=False) == (
        [['foo"bar', "baz"], ["1", "2"]],
        [['foo"bar', "baz"], ["1", "2"]],
    )
    # Trailing characters after closing quote
    assert parse_both('"foo"bar,baz\n"x"y\n1,2', header=False, cast=False) == (
        [["foobar", "baz"], ["xy"], ["1", "2"]],
        [["foobar", "baz"], ["xy"], ["1", "2"]],
    )


def test_jagged_rows_duplicate_headers_and_special_keys() -> None:
    jagged = "a,b,c\n1,2\n4,5,6,7\n8"
    expected = [
        {"a": 1, "b": 2, "c": None},
        {"a": 4, "b": 5, "c": 6},
        {"a": 8, "b": None, "c": None},
    ]
    assert parse_both(jagged, header=True) == (expected, expected)
    assert parse_both("x,x\n1,2", header=True) == ([{"x": 2}], [{"x": 2}])

    weird = "__proto__,constructor,toString\n1,2,3\n"
    assert parse_both(weird, header=True) == (
        [{"__proto__": 1, "constructor": 2, "toString": 3}],
        [{"__proto__": 1, "constructor": 2, "toString": 3}],
    )


def test_autocasting_and_numeric_edge_cases() -> None:
    csv_text = "\n".join(
        [
            "i,neg,flt,sci,qs,b1,b2,qb,emp,ws,inf,nan,mix",
            '42,-7,3.14,1.5e2,"1.38E+03",true,false,"true",,   ,Infinity,NaN,10',
            '0,-0.5,.25,-2E-1,"02138",false,true,"false",, ,-Infinity,nan,hello',
        ]
    )
    expected = [
        {
            "i": 42,
            "neg": -7,
            "flt": 3.14,
            "sci": 150.0,
            "qs": "1.38E+03",
            "b1": True,
            "b2": False,
            "qb": "true",
            "emp": "",
            "ws": "   ",
            "inf": "Infinity",
            "nan": "NaN",
            "mix": 10,
        },
        {
            "i": 0,
            "neg": -0.5,
            "flt": 0.25,
            "sci": -0.2,
            "qs": "02138",
            "b1": False,
            "b2": True,
            "qb": "false",
            "emp": "",
            "ws": " ",
            "inf": "-Infinity",
            "nan": "nan",
            "mix": "hello",
        },
    ]
    assert parse_both(csv_text, header=True) == (expected, expected)

    # Numeric torture tokens + arbitrary precision ints
    tokens = [
        ("-1.23e-7", -1.23e-7),
        ("+.125E+2", 12.5),
        ("1.e-20", 1e-20),
        ("9007199254740991", 9007199254740991),
        ("9007199254740992", 9007199254740992),
        ("-9007199254740993", -9007199254740993),
        ("99999999999999999999", 99999999999999999999),
        ("5e-324", 5e-324),
        ("-0e999", 0.0),
        ("1e309", "1e309"),
        ("1e", "1e"),
        ("1e+", "1e+"),
        ("-.e1", "-.e1"),
        ("1.e2.2", "1.e2.2"),
        ("1e2e3", "1e2e3"),
        ("1e0x10", "1e0x10"),
        ("2026-12-04", "2026-12-04"),
        ("9ff9ac1234", "9ff9ac1234"),
    ]
    doc = "v\n" + "\n".join(raw for raw, _ in tokens) + "\n"
    rows_s, rows_b = parse_both(doc, header=True)
    assert rows_s == rows_b
    for row, (_, exp) in zip(rows_s, tokens):
        assert row["v"] == exp
        assert type(row["v"]) is type(exp)


def test_delimiter_autodetection_traps() -> None:
    semi = 'name;desc\n"a";"1,2,3,4,5,6,7,8,9,10"\n"b";"1,2,3,4,5,6,7,8,9,10"\n'
    assert parse(semi) == [
        {"name": "a", "desc": "1,2,3,4,5,6,7,8,9,10"},
        {"name": "b", "desc": "1,2,3,4,5,6,7,8,9,10"},
    ]

    tsv = "k\tv\nx\t1,2,3,4\ny\t5,6,7,8\n"
    assert parse(tsv) == [
        {"k": "x", "v": "1,2,3,4"},
        {"k": "y", "v": "5,6,7,8"},
    ]
    assert parse("a|b\n1|2") == [{"a": 1, "b": 2}]
    assert parse("a^b\n1^2") == [{"a": 1, "b": 2}]


def test_unicode_nul_and_large_chunk_boundaries() -> None:
    lines = []
    for i in range(40):
        pad = "x" * (i % 20)
        lines.append(f'{pad},"a""b{pad}日本語🚀\0",{i},{str(i % 2 == 0).lower()}')
    medium = "\r\n".join(lines) + "\r\n"
    assert parse(medium.encode("utf-8"), header=False) == parse(medium, header=False)

    chunk_line = '12345,"héllo 世界 🌍 ""test""",true,99.5\n'
    repeats = (320_000 // len(chunk_line)) + 1
    large = chunk_line * repeats
    large_bytes = large.encode("utf-8")
    assert len(large_bytes) > 300_000
    assert parse(large_bytes, header=False) == parse(large, header=False)
