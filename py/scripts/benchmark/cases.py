"""Shared benchmark suite definitions and runners for CPython benchmarks."""

from __future__ import annotations

import csv as stdlib_csv
import io
from collections.abc import Callable
from pathlib import Path
from typing import Any

BENCH_SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_SCRIPTS_DIR.parents[2]
DATASETS_DIR = REPO_ROOT / "ts" / "scripts" / "datasets"
OUT_CSV = REPO_ROOT / "py" / "benchmarks" / "cpython.csv"
ASSETS_DIR = REPO_ROOT / "assets"

SUITE: list[tuple[str, str, list[str]]] = [
    ("reader", "diamonds.csv", ["supacsv", "stdlib csv", "polars", "pandas"]),
    ("reader", "airports.csv", ["supacsv", "stdlib csv", "polars", "pandas"]),
    ("dict_reader", "diamonds.csv", ["supacsv", "stdlib csv", "polars", "pandas"]),
    (
        "dict_reader",
        "customers-100000.csv",
        ["supacsv", "stdlib csv", "polars", "pandas"],
    ),
    ("stream_reader", "customers-1000000.csv", ["supacsv", "stdlib csv", "pandas"]),
    ("stream_dict", "customers-1000000.csv", ["supacsv", "stdlib csv", "pandas"]),
    (
        "write_rows",
        "diamonds.csv",
        ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"],
    ),
    (
        "write_rows",
        "customers-100000.csv",
        ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"],
    ),
    (
        "write_dicts",
        "diamonds.csv",
        ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"],
    ),
    (
        "write_dicts",
        "customers-100000.csv",
        ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"],
    ),
]

LIB_ALIASES: dict[str, str] = {
    "supacsv": "supacsv",
    "stdlib": "stdlib csv",
    "csv": "stdlib csv",
    "stdlib csv": "stdlib csv",
    "stdlib-csv": "stdlib csv",
    "polars": "polars",
    "pyarrow": "pyarrow",
    "arrow": "pyarrow",
    "pandas": "pandas",
}


def normalize_lib(name: str) -> str:
    key = name.strip().lower()
    return LIB_ALIASES.get(key, key)


def filter_suite(
    flt: str | None = None, lib_filter: str | None = None
) -> list[tuple[str, str, str]]:
    allowed: set[str] | None = None
    if lib_filter and lib_filter.strip().lower() not in ("*", "all"):
        allowed = {normalize_lib(x) for x in lib_filter.split(",") if x.strip()}
    flt_low = flt.lower() if flt else None

    out: list[tuple[str, str, str]] = []
    for mode, dataset, libs in SUITE:
        if flt_low and flt_low not in mode.lower() and flt_low not in dataset.lower():
            continue
        for lib in libs:
            if allowed is not None and normalize_lib(lib) not in allowed:
                continue
            out.append((mode, dataset, lib))
    return out


def warmup_tiny(lib: str) -> None:
    """Tiny 2-row init warmup BEFORE recording baseline RSS or timing."""
    tiny = "a,b\n1,2\n3,4\n"
    tiny_bytes = tiny.encode("utf-8")

    if lib == "supacsv":
        import supacsv as scsv

        list(scsv.reader(io.StringIO(tiny)))
    elif lib == "stdlib csv":
        list(stdlib_csv.reader(io.StringIO(tiny)))
    elif lib == "polars":
        import polars as pl

        pl.read_csv(io.BytesIO(tiny_bytes))
    elif lib == "pyarrow":
        import pyarrow.csv as pa_csv

        pa_csv.read_csv(io.BytesIO(tiny_bytes))
    elif lib == "pandas":
        import pandas as pd

        pd.read_csv(io.BytesIO(tiny_bytes))
    else:
        raise ValueError(f"Unknown lib: {lib}")


def prepare_case(mode: str, dataset: str, lib: str) -> tuple[int, Callable[[], int]]:
    """Preload any write inputs and return (size_bytes, run_once)."""
    path = DATASETS_DIR / dataset
    size_bytes = path.stat().st_size

    write_payload: Any = None
    fieldnames: list[str] = []
    if mode == "write_rows":
        if lib in ("supacsv", "stdlib csv"):
            with path.open("r", encoding="utf-8", newline="") as f:
                write_payload = list(stdlib_csv.reader(f))
        elif lib == "polars":
            import polars as pl

            write_payload = pl.read_csv(path)
        elif lib == "pyarrow":
            import pyarrow.csv as pa_csv

            write_payload = pa_csv.read_csv(path)
        elif lib == "pandas":
            import pandas as pd

            write_payload = pd.read_csv(path)
    elif mode == "write_dicts":
        if lib in ("supacsv", "stdlib csv"):
            with path.open("r", encoding="utf-8", newline="") as f:
                dr = stdlib_csv.DictReader(f)
                fieldnames = list(dr.fieldnames or [])
                write_payload = list(dr)
        elif lib == "polars":
            import polars as pl

            write_payload = pl.read_csv(path)
        elif lib == "pyarrow":
            import pyarrow.csv as pa_csv

            write_payload = pa_csv.read_csv(path)
        elif lib == "pandas":
            import pandas as pd

            write_payload = pd.read_csv(path)

    if mode == "reader":
        if lib == "supacsv":
            import supacsv as scsv

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(scsv.reader(f)))

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(stdlib_csv.reader(f)))

            return size_bytes, run_once
        if lib == "polars":
            import polars as pl

            def run_once() -> int:
                return len(pl.read_csv(path, has_header=False).rows())

            return size_bytes, run_once
        if lib == "pandas":
            import pandas as pd

            def run_once() -> int:
                return len(pd.read_csv(path, header=None).values.tolist())

            return size_bytes, run_once

    elif mode == "dict_reader":
        if lib == "supacsv":
            import supacsv as scsv

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(scsv.DictReader(f)))

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(stdlib_csv.DictReader(f)))

            return size_bytes, run_once
        if lib == "polars":
            import polars as pl

            def run_once() -> int:
                return len(pl.read_csv(path).to_dicts())

            return size_bytes, run_once
        if lib == "pandas":
            import pandas as pd

            def run_once() -> int:
                return len(pd.read_csv(path).to_dict("records"))

            return size_bytes, run_once

    elif mode == "stream_reader":
        if lib == "supacsv":
            import supacsv as scsv

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in scsv.reader(f))

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in stdlib_csv.reader(f))

            return size_bytes, run_once
        if lib == "pandas":
            import pandas as pd

            def run_once() -> int:
                total = 0
                for chunk in pd.read_csv(path, chunksize=50_000):
                    total += len(chunk)
                return total

            return size_bytes, run_once

    elif mode == "stream_dict":
        if lib == "supacsv":
            import supacsv as scsv

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in scsv.DictReader(f))

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in stdlib_csv.DictReader(f))

            return size_bytes, run_once
        if lib == "pandas":
            import pandas as pd

            def run_once() -> int:
                total = 0
                for chunk in pd.read_csv(path, chunksize=50_000):
                    total += len(chunk.to_dict("records"))
                return total

            return size_bytes, run_once

    elif mode == "write_rows":
        if lib == "supacsv":
            import supacsv as scsv

            def run_once() -> int:
                buf = io.StringIO()
                scsv.writer(buf).writerows(write_payload)
                return len(buf.getvalue())

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                buf = io.StringIO()
                stdlib_csv.writer(buf).writerows(write_payload)
                return len(buf.getvalue())

            return size_bytes, run_once
        if lib == "polars":

            def run_once() -> int:
                return len(write_payload.write_csv())

            return size_bytes, run_once
        if lib == "pyarrow":
            import pyarrow as pa
            import pyarrow.csv as pa_csv

            def run_once() -> int:
                sink = pa.BufferOutputStream()
                pa_csv.write_csv(write_payload, sink)
                return sink.getvalue().size

            return size_bytes, run_once
        if lib == "pandas":

            def run_once() -> int:
                return len(write_payload.to_csv(index=False))

            return size_bytes, run_once

    elif mode == "write_dicts":
        if lib == "supacsv":
            import supacsv as scsv

            def run_once() -> int:
                buf = io.StringIO()
                w = scsv.DictWriter(buf, fieldnames=fieldnames)
                w.writeheader()
                w.writerows(write_payload)
                return len(buf.getvalue())

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                buf = io.StringIO()
                w = stdlib_csv.DictWriter(buf, fieldnames=fieldnames)
                w.writeheader()
                w.writerows(write_payload)
                return len(buf.getvalue())

            return size_bytes, run_once
        if lib == "polars":

            def run_once() -> int:
                return len(write_payload.write_csv())

            return size_bytes, run_once
        if lib == "pyarrow":
            import pyarrow as pa
            import pyarrow.csv as pa_csv

            def run_once() -> int:
                sink = pa.BufferOutputStream()
                pa_csv.write_csv(write_payload, sink)
                return sink.getvalue().size

            return size_bytes, run_once
        if lib == "pandas":

            def run_once() -> int:
                return len(write_payload.to_csv(index=False))

            return size_bytes, run_once

    raise ValueError(f"Unsupported combination: {mode} / {lib}")
