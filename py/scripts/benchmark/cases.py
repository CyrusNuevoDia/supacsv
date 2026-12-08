"""Shared benchmark suite definitions and runners for CPython benchmarks."""

from __future__ import annotations

import csv as stdlib_csv
import io
from collections.abc import Callable
from pathlib import Path
from typing import Any

BENCH_SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_SCRIPTS_DIR.parents[2]
DATASETS_DIR = REPO_ROOT / "datasets"
OUT_CSV = REPO_ROOT / "py" / "benchmarks" / "cpython.csv"
ASSETS_DIR = REPO_ROOT / "assets"

CORE_DATASETS: list[str] = [
    "titanic.csv",
    "airports.csv",
    "i18n-catalog-utf8.csv",
    "crm-multiline-crlf.csv",
    "telemetry-wide-120cols.csv",
    "iot-numeric-dense.csv",
]

READ_LIBS: list[str] = ["supacsv", "stdlib csv", "polars", "pandas"]
WRITE_LIBS: list[str] = ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"]

SUITE: list[tuple[str, str, list[str]]] = [
    # parse (dict_reader on all 6 core datasets + reader on 3)
    *[("dict_reader", ds, READ_LIBS) for ds in CORE_DATASETS],
    ("reader", "airports.csv", READ_LIBS),
    ("reader", "i18n-catalog-utf8.csv", READ_LIBS),
    ("reader", "iot-numeric-dense.csv", READ_LIBS),
    # stream.parse (stream_dict on 6 core + customers-1M; stream_reader on 1M)
    *[
        ("stream_dict", ds, READ_LIBS)
        for ds in (*CORE_DATASETS, "customers-1000000.csv")
    ],
    ("stream_reader", "customers-1000000.csv", READ_LIBS),
    # dumps (write_dicts on all 6 core datasets + customers-1M; write_rows on 4)
    *[
        ("write_dicts", ds, WRITE_LIBS)
        for ds in (*CORE_DATASETS, "customers-1000000.csv")
    ],
    ("write_rows", "airports.csv", WRITE_LIBS),
    ("write_rows", "i18n-catalog-utf8.csv", WRITE_LIBS),
    ("write_rows", "iot-numeric-dense.csv", WRITE_LIBS),
    ("write_rows", "customers-1000000.csv", WRITE_LIBS),
    # stream.dumps (stream_write_dicts on 6 core + 1M; stream_write_rows on 1M)
    *[
        ("stream_write_dicts", ds, WRITE_LIBS)
        for ds in (*CORE_DATASETS, "customers-1000000.csv")
    ],
    ("stream_write_rows", "customers-1000000.csv", WRITE_LIBS),
]

STREAM_ENCODE_BATCH = 8192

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
        import supacsv

        supacsv.loads(tiny)
        supacsv.dumps([{"a": 1, "b": 2}])
        list(supacsv.stream.dumps([{"a": 1, "b": 2}]))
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


def _parse_numeric_cell(cell: str) -> int | float:
    return float(cell) if ("." in cell or "e" in cell or "E" in cell) else int(cell)


def _text_encoding(dataset: str) -> str:
    return "utf-8-sig" if dataset == "crm-multiline-crlf.csv" else "utf-8"


def prepare_case(mode: str, dataset: str, lib: str) -> tuple[int, Callable[[], int]]:
    """Preload any write inputs and return (size_bytes, run_once)."""
    path = DATASETS_DIR / dataset
    size_bytes = path.stat().st_size
    enc = _text_encoding(dataset)

    write_payload: Any = None
    fieldnames: list[str] = []
    if mode in ("write_rows", "stream_write_rows"):
        if lib in ("supacsv", "stdlib csv"):
            with path.open("r", encoding=enc, newline="") as f:
                r = stdlib_csv.reader(f)
                if dataset == "iot-numeric-dense.csv":
                    header = next(r)
                    write_payload = [
                        header,
                        *([_parse_numeric_cell(c) for c in row] for row in r),
                    ]
                else:
                    write_payload = list(r)
        elif lib == "polars":
            import polars as pl

            write_payload = pl.read_csv(path)
        elif lib == "pyarrow":
            import pyarrow.csv as pa_csv

            write_payload = pa_csv.read_csv(
                path,
                parse_options=pa_csv.ParseOptions(newlines_in_values=True),
            )
        elif lib == "pandas":
            import pandas as pd

            write_payload = pd.read_csv(path)
    elif mode in ("write_dicts", "stream_write_dicts"):
        if lib in ("supacsv", "stdlib csv"):
            with path.open("r", encoding=enc, newline="") as f:
                dr = stdlib_csv.DictReader(f)
                fieldnames = list(dr.fieldnames or [])
                if dataset == "iot-numeric-dense.csv":
                    write_payload = [
                        {k: _parse_numeric_cell(v) for k, v in row.items()}
                        for row in dr
                    ]
                else:
                    write_payload = list(dr)
        elif lib == "polars":
            import polars as pl

            write_payload = pl.read_csv(path)
        elif lib == "pyarrow":
            import pyarrow.csv as pa_csv

            write_payload = pa_csv.read_csv(
                path,
                parse_options=pa_csv.ParseOptions(newlines_in_values=True),
            )
        elif lib == "pandas":
            import pandas as pd

            write_payload = pd.read_csv(path)

    if mode == "reader":
        if lib == "supacsv":
            import supacsv

            def run_once() -> int:
                return len(supacsv.load(path, header=False))

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding=enc, newline="") as f:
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
            import supacsv

            def run_once() -> int:
                return len(supacsv.load(path))

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding=enc, newline="") as f:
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
            import supacsv

            def run_once() -> int:
                with supacsv.stream.load(path, header=False) as rows:
                    return sum(1 for _ in rows)

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding=enc, newline="") as f:
                    return sum(1 for _ in stdlib_csv.reader(f))

            return size_bytes, run_once
        if lib == "polars":
            import polars as pl

            def run_once() -> int:
                total = 0
                for df in pl.scan_csv(path, has_header=False).collect_batches(
                    chunk_size=50_000
                ):
                    total += len(df.rows())
                return total

            return size_bytes, run_once
        if lib == "pandas":
            import pandas as pd

            def run_once() -> int:
                total = 0
                for chunk in pd.read_csv(path, header=None, chunksize=50_000):
                    total += len(chunk.values.tolist())
                return total

            return size_bytes, run_once

    elif mode == "stream_dict":
        if lib == "supacsv":
            import supacsv

            def run_once() -> int:
                with supacsv.stream.load(path) as rows:
                    return sum(1 for _ in rows)

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                with path.open("r", encoding=enc, newline="") as f:
                    return sum(1 for _ in stdlib_csv.DictReader(f))

            return size_bytes, run_once
        if lib == "polars":
            import polars as pl

            def run_once() -> int:
                total = 0
                for df in pl.scan_csv(path).collect_batches(chunk_size=50_000):
                    total += len(df.to_dicts())
                return total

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
            import supacsv

            def run_once() -> int:
                return len(supacsv.dumps(write_payload, header=False))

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
            import supacsv

            def run_once() -> int:
                return len(supacsv.dumps(write_payload))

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

    elif mode == "stream_write_rows":
        if lib == "supacsv":
            import supacsv

            def run_once() -> int:
                return sum(
                    len(chunk)
                    for chunk in supacsv.stream.dumps(write_payload, header=False)
                )

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                total = 0
                for i in range(0, len(write_payload), STREAM_ENCODE_BATCH):
                    buf = io.StringIO()
                    stdlib_csv.writer(buf).writerows(
                        write_payload[i : i + STREAM_ENCODE_BATCH]
                    )
                    total += len(buf.getvalue())
                return total

            return size_bytes, run_once
        if lib == "polars":

            def run_once() -> int:
                total = 0
                for i, chunk in enumerate(
                    write_payload.iter_slices(n_rows=STREAM_ENCODE_BATCH)
                ):
                    total += len(chunk.write_csv(include_header=(i == 0)))
                return total

            return size_bytes, run_once
        if lib == "pyarrow":
            import pyarrow as pa
            import pyarrow.csv as pa_csv

            def run_once() -> int:
                total = 0
                n = write_payload.num_rows
                opts_hdr = pa_csv.WriteOptions(include_header=True)
                opts_no_hdr = pa_csv.WriteOptions(include_header=False)
                for i in range(0, n, STREAM_ENCODE_BATCH):
                    sink = pa.BufferOutputStream()
                    pa_csv.write_csv(
                        write_payload.slice(i, STREAM_ENCODE_BATCH),
                        sink,
                        write_options=opts_hdr if i == 0 else opts_no_hdr,
                    )
                    total += sink.getvalue().size
                return total

            return size_bytes, run_once
        if lib == "pandas":

            def run_once() -> int:
                total = 0
                n = len(write_payload)
                for i in range(0, n, STREAM_ENCODE_BATCH):
                    total += len(
                        write_payload.iloc[i : i + STREAM_ENCODE_BATCH].to_csv(
                            index=False, header=(i == 0)
                        )
                    )
                return total

            return size_bytes, run_once

    elif mode == "stream_write_dicts":
        if lib == "supacsv":
            import supacsv

            def run_once() -> int:
                return sum(len(chunk) for chunk in supacsv.stream.dumps(write_payload))

            return size_bytes, run_once
        if lib == "stdlib csv":

            def run_once() -> int:
                total = 0
                for i in range(0, len(write_payload), STREAM_ENCODE_BATCH):
                    buf = io.StringIO()
                    w = stdlib_csv.DictWriter(buf, fieldnames=fieldnames)
                    if i == 0:
                        w.writeheader()
                    w.writerows(write_payload[i : i + STREAM_ENCODE_BATCH])
                    total += len(buf.getvalue())
                return total

            return size_bytes, run_once
        if lib == "polars":

            def run_once() -> int:
                total = 0
                for i, chunk in enumerate(
                    write_payload.iter_slices(n_rows=STREAM_ENCODE_BATCH)
                ):
                    total += len(chunk.write_csv(include_header=(i == 0)))
                return total

            return size_bytes, run_once
        if lib == "pyarrow":
            import pyarrow as pa
            import pyarrow.csv as pa_csv

            def run_once() -> int:
                total = 0
                n = write_payload.num_rows
                opts_hdr = pa_csv.WriteOptions(include_header=True)
                opts_no_hdr = pa_csv.WriteOptions(include_header=False)
                for i in range(0, n, STREAM_ENCODE_BATCH):
                    sink = pa.BufferOutputStream()
                    pa_csv.write_csv(
                        write_payload.slice(i, STREAM_ENCODE_BATCH),
                        sink,
                        write_options=opts_hdr if i == 0 else opts_no_hdr,
                    )
                    total += sink.getvalue().size
                return total

            return size_bytes, run_once
        if lib == "pandas":

            def run_once() -> int:
                total = 0
                n = len(write_payload)
                for i in range(0, n, STREAM_ENCODE_BATCH):
                    total += len(
                        write_payload.iloc[i : i + STREAM_ENCODE_BATCH].to_csv(
                            index=False, header=(i == 0)
                        )
                    )
                return total

            return size_bytes, run_once

    raise ValueError(f"Unsupported combination: {mode} / {lib}")
