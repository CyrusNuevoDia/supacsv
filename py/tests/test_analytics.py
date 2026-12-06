from __future__ import annotations

import array

import pytest

from supacsv import parse, stream, stringify


def test_columns_projection_matches_across_inputs() -> None:
    sample_csv = "\r\n".join(
        [
            "id,name,score,active,notes",
            '1,"Alice, A.",98.5,true,"hello ""world"""',
            '2,"Bob\nB.",42,false,"multi,comma,note"',
            "3,Charlie,77.25,true,plain",
        ]
    )
    expected = [
        {"active": True, "name": "Alice, A."},
        {"active": False, "name": "Bob\nB."},
        {"active": True, "name": "Charlie"},
    ]
    assert parse(sample_csv, columns=["active", "name"]) == expected
    assert parse(sample_csv.encode("utf-8"), columns=["active", "name"]) == expected
    assert list(stream.parse(sample_csv, columns=["active", "name"])) == expected
    assert (
        list(stream.parse(sample_csv.encode("utf-8"), columns=["active", "name"]))
        == expected
    )


def test_columns_projection_edge_cases() -> None:
    csv_text = "a,b,c\n1,2,3\n4,5,6\n"
    assert parse(csv_text, columns=["c", "missing", "a"]) == [
        {"c": 3, "missing": None, "a": 1},
        {"c": 6, "missing": None, "a": 4},
    ]
    assert parse(csv_text, columns=["c", "missing", "a"], cast=False) == [
        {"c": "3", "missing": None, "a": "1"},
        {"c": "6", "missing": None, "a": "4"},
    ]
    assert parse(csv_text, columns=[]) == [{}, {}]
    assert parse(csv_text.encode("utf-8"), columns=[]) == [{}, {}]
    assert parse(
        "10,20,30\n40,50,60\n", header=["x", "y", "z"], columns=["z", "x"]
    ) == [
        {"z": 30, "x": 10},
        {"z": 60, "x": 40},
    ]


def test_columnar_layout_types_and_mixed_normalization() -> None:
    csv_text = "\n".join(
        [
            "id,price,mixed,flag,label",
            "1,10.5,100,true,alpha",
            "2,20.25,200,false,beta",
            "3,-3.5,N/A,true,gamma",
        ]
    )
    for src in (csv_text, csv_text.encode("utf-8")):
        cols = parse(src, layout="columns")
        assert isinstance(cols["id"], array.array)
        assert cols["id"].typecode == "q"
        assert list(cols["id"]) == [1, 2, 3]

        assert isinstance(cols["price"], array.array)
        assert cols["price"].typecode == "d"
        assert list(cols["price"]) == [10.5, 20.25, -3.5]

        assert cols["mixed"] == ["100", "200", "N/A"]
        assert cols["flag"] == [True, False, True]
        assert cols["label"] == ["alpha", "beta", "gamma"]

        # Columnar roundtrip back to CSV
        expected_prefix = (
            '"id","price","mixed","flag","label"\n1,10.5,"100",true,"alpha"'
        )
        assert stringify(cols, newline="\n").startswith(expected_prefix)


def test_columnar_float_promotion_keeps_minimum_int64_integer() -> None:
    for source in ("x\n-9223372036854775808\n1.5", "x\n1.5\n-9223372036854775808"):
        values = parse(source, layout="columns")["x"]
        assert isinstance(values, list)
        minimum = next(value for value in values if value == -(2**63))
        assert type(minimum) is int


def test_columnar_layout_projection_ragged_and_custom_casts() -> None:
    rows = ["id,cut,price,x,y,z"]
    for i in range(1200):
        z_val = "bad" if i % 3 == 0 else str(i)
        rows.append(f'{i},"Ideal",{300 + i},{i * 0.1:.2f},{i * 0.2:.2f},{z_val}')
    big_csv = "\n".join(rows)
    cols_s = parse(big_csv, layout="columns", columns=["price", "cut", "z", "missing"])
    cols_b = parse(
        big_csv.encode("utf-8"),
        layout="columns",
        columns=["price", "cut", "z", "missing"],
    )
    assert list(cols_s.keys()) == ["price", "cut", "z", "missing"]
    assert list(cols_b.keys()) == ["price", "cut", "z", "missing"]
    assert isinstance(cols_s["price"], array.array)
    assert list(cols_s["price"]) == list(cols_b["price"])
    assert len(cols_s["price"]) == 1200
    assert cols_s["z"][:2] == ["bad", "1"]
    assert cols_s["missing"] == [None] * 1200

    # Ragged missing cells
    ragged = "event;detail;ok\nA;delivered;true\nB\nC;;false\nD;queued\n"
    rcols = parse(ragged, layout="columns", delimiter=";")
    assert rcols["detail"] == ["delivered", None, "", "queued"]
    assert rcols["ok"] == [True, None, False, None]

    # Empty & headerless columnar
    assert parse("", header=True, layout="columns") == {}
    assert parse("", header=False, layout="columns") == []
    assert parse("a,b\n", header=True, layout="columns") == {"a": [], "b": []}
    no_hdr = parse("1,a\n2,b\n", header=False, layout="columns")
    assert list(no_hdr[0]) == [1, 2]
    assert no_hdr[1] == ["a", "b"]

    # Custom cast list with columnar layout
    custom = parse("a,b\n1,2\n3,4\n", layout="columns", cast=["String", "Number"])
    assert custom == {"a": ["1", "3"], "b": [2, 4]}


def test_large_columnar_input_preserves_order_and_promotions() -> None:
    # Long fields reach the parallel threshold with a small number of Python rows.
    padding = b"z" * 16_384
    rows = [
        b"%d,%s%d,%d.25,%s\r\n" % (i, padding, i, i, b"true" if i % 2 else b"false")
        for i in range(200)
    ]
    data = b"id,label,reading,active\r\n" + b"".join(rows)
    promoted = data + b"pending,last,003.25,true\r\n0007,tail,1,false"
    for source in (data, promoted):
        assert parse(source, layout="columns") == parse(
            bytearray(source), layout="columns"
        )


def test_large_columnar_input_with_multiline_field_crossing_partitions() -> None:
    prefix = b"id,text\r\n" + (b"1," + b"x" * 16_384 + b"\r\n") * 8
    field = b'fragment ""in quotes""\r\n' * 110_000
    data = prefix + b'2,"' + field + b'"\r\n3,tail'
    assert parse(data, layout="columns") == parse(bytearray(data), layout="columns")


def test_columnar_repeated_strings_with_missing_and_distinct_values() -> None:
    labels: list[str | None] = [
        "café",
        None,
        "東京",
        "",
        "+001",
        "SI1",
        "VVS1",
        "x" * 300,
    ] * 128
    labels.extend(f"unique-{i}" for i in range(2200))
    labels.extend(["東京", "café", "+001", None])
    prefixes: tuple[list[str], list[str]] = (
        [],
        [f"group-{i % 32}" for i in range(512)],
    )
    for prefix in prefixes:
        expected = [*prefix, *labels]
        data = "\n".join(
            ["id,label"]
            + [
                str(i) if label is None else f"{i},{label}"
                for i, label in enumerate(expected)
            ]
        )
        assert parse(data, layout="columns")["label"] == expected


def test_columnar_skips_multiline_extra_field_and_pads_duplicate_header() -> None:
    prefix = b"id,tag,tag\r\n1,shadow,first," + b"p" * 48_000 + b"\r\n"
    ignored = (b"x" * 2048 + b'\xff, ""esc""\r\n') * 1100
    source = (
        prefix
        + b'2,shadow,second,"'
        + ignored
        + b'"\r\n3,shadow\r\n4,shadow,\r\n5,shadow,last'
    )
    assert parse(source, layout="columns", cast=False) == {
        "id": ["1", "2", "3", "4", "5"],
        "tag": ["first", "second", None, "", "last"],
    }
    with pytest.raises(UnicodeDecodeError):
        parse(source + b"\r\n6,shadow,bad\xff", layout="columns", cast=False)
