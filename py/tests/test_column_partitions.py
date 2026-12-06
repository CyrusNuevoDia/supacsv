from __future__ import annotations

import pytest

from supacsv import parse


def test_partitioned_strings_with_ragged_rows_and_new_values() -> None:
    prefix = b"x" * 130
    labels = [None, b"", b'"a""b"', "café".encode(), "東京".encode()]
    fields = labels * 1800 + [f"unique-{i}".encode() for i in range(3000)]
    fields += labels * 1800 + [b"z" * 300]
    data = b"padding,label\n" + b"".join(
        prefix + (b"," + field if field is not None else b"") + b"\n"
        for field in fields
    )
    # A mutable input runs the serial scanner over the same records.
    assert parse(data, layout="columns") == parse(bytearray(data), layout="columns")


@pytest.mark.parametrize("bad", [b"later\xfe", b"L" * 256 + b"\xfe"])
def test_partitioned_strings_decode_in_column_order(bad: bytes) -> None:
    prefix = b"x" * 130 + b","
    good = prefix + b"first,second\n"
    data = (
        b"padding,a,b\n"
        + good * 5000
        + prefix
        + b"first,early\xff\n"
        + good * 10_000
        + prefix
        + bad
        + b",second\n"
        + prefix
        + b"last\xff,second\n"
        + good * 5000
    )
    with pytest.raises(UnicodeDecodeError) as exc:
        parse(data, layout="columns")
    assert exc.value.object == bad


def test_source_offsets_survive_long_fields_escapes_and_skips() -> None:
    labels = [f"label-{i}" for i in range(18000)]
    other: list[str | None] = [f"value-{i}" for i in range(len(labels))]
    labels[8000] = "X" * (2**24 + 31)
    other[8001] = '😀"quoted"\x00'
    other[8101] = ""
    other[9999] = None
    records = [
        label if val is None else label + ',"' + val.replace('"', '""') + '"'
        for label, val in zip(labels, other)
    ]
    raw = ("\ufeffskip\r\nlabel,value\r\n" + "\r\n".join(records)).encode()
    assert parse(raw, skip=1, layout="columns", cast=False) == {
        "label": labels,
        "value": other,
    }
