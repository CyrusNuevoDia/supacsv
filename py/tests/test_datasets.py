from __future__ import annotations

import array
import csv
import time
from pathlib import Path

import pytest

from supacsv import parse, stream

DATASETS_DIR = Path(__file__).resolve().parents[2] / "ts" / "scripts" / "datasets"

PARITY_DATASETS = [
    ("iris.csv", ","),
    ("titanic.csv", ","),
    ("diamonds.csv", ","),
    ("airports.csv", ","),
    ("customers-100000.csv", ","),
    ("crm-multiline-crlf.csv", ","),
    ("i18n-catalog-utf8.csv", ","),
    ("iot-numeric-dense.csv", ","),
    ("ledger-financial-strict.csv", ","),
    ("logs-semicolon-ragged.csv", ";"),
    ("telemetry-wide-120cols.csv", ","),
]


@pytest.mark.parametrize(("filename", "expected_delim"), PARITY_DATASETS)
def test_real_dataset_stdlib_parity(filename: str, expected_delim: str) -> None:
    path = DATASETS_DIR / filename
    if not path.is_file():
        pytest.skip(f"Dataset not present: {path}")

    raw_bytes = path.read_bytes()
    text = raw_bytes.decode("utf-8-sig")

    supa_rows = parse(path, header=False, cast=False)
    stream_rows = list(stream.parse(path, header=False, cast=False))
    assert stream_rows == supa_rows

    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        # Compare against stdlib csv.reader filtering empty physical lines.
        std_rows = [row for row in csv.reader(f, delimiter=expected_delim) if row]

    assert len(supa_rows) == len(std_rows)
    assert supa_rows[0] == std_rows[0]
    assert supa_rows[len(supa_rows) // 2] == std_rows[len(std_rows) // 2]
    assert supa_rows[-1] == std_rows[-1]

    # Quick parity check for cast=True and columnar layout on smaller/medium files
    if len(raw_bytes) <= 20_000_000:
        cols = parse(raw_bytes, layout="columns")
        assert isinstance(cols, dict)
        assert len(cols) == len(std_rows[0])
        if filename == "diamonds.csv":
            assert isinstance(cols["carat"], array.array)
            assert cols["carat"].typecode == "d"
            assert isinstance(cols["price"], array.array)
            assert cols["price"].typecode == "q"
            assert len(cols["price"]) == 53940
        _ = text


def test_quick_sanity_throughput_vs_stdlib() -> None:
    path = DATASETS_DIR / "diamonds.csv"
    if not path.is_file():
        pytest.skip(f"Dataset not present: {path}")

    data = path.read_bytes()
    text = data.decode("utf-8")

    # Warmup
    parse(data)

    t0 = time.perf_counter()
    rows_supa = parse(data, header=True, cast=True)
    t_supa = time.perf_counter() - t0

    t1 = time.perf_counter()
    cols_supa = parse(data, layout="columns")
    t_cols = time.perf_counter() - t1

    t2 = time.perf_counter()
    with open(path, "r", encoding="utf-8", newline="") as f:
        rows_std = list(csv.DictReader(f))
    t_std = time.perf_counter() - t2

    _ = text
    assert len(rows_supa) == len(rows_std) == 53940
    assert len(cols_supa["price"]) == 53940
    # Native Rust engine must comfortably beat stdlib csv.DictReader
    assert t_supa < t_std
    assert t_cols < t_std
