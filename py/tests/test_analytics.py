from __future__ import annotations

import array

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
