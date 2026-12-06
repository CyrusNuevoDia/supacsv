"""Sequential CPython CSV benchmark harness with isolated-subprocess RSS probes.

Compares drop-in ``import supacsv as csv`` against Python stdlib ``csv``,
``polars``, ``pyarrow``, and ``pandas`` across reading (rows & dicts),
streaming (1M rows), and writing (rows & dicts).

Writes raw results to ``py/benchmarks/cpython.csv``.
"""

from __future__ import annotations

import csv as stdlib_csv
import gc
import io
import json
import platform
import resource
import statistics
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

BENCH_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_DIR.parents[1]
DATASETS_DIR = REPO_ROOT / "ts" / "scripts" / "datasets"
OUT_CSV = BENCH_DIR / "cpython.csv"


def _rss_mb() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return rss / (1024.0 * 1024.0)
    return rss / 1024.0


def _run_case(mode: str, dataset: str, lib: str) -> dict[str, Any]:
    path = DATASETS_DIR / dataset
    size_bytes = path.stat().st_size
    size_mb = size_bytes / 1_000_000.0
    is_large = size_bytes > 50_000_000
    samples = 3 if is_large else 5

    # Tiny 2-row init warmup BEFORE recording baseline RSS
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

    # Preload input for write benchmarks BEFORE baseline RSS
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

    gc.collect()
    base_rss = _rss_mb()

    def run_once() -> int:
        if mode == "reader":
            if lib == "supacsv":
                import supacsv as scsv

                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(scsv.reader(f)))
            if lib == "stdlib csv":
                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(stdlib_csv.reader(f)))
            if lib == "polars":
                import polars as pl

                return len(pl.read_csv(path, has_header=False).rows())
            if lib == "pandas":
                import pandas as pd

                return len(pd.read_csv(path, header=None).values.tolist())

        elif mode == "dict_reader":
            if lib == "supacsv":
                import supacsv as scsv

                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(scsv.DictReader(f)))
            if lib == "stdlib csv":
                with path.open("r", encoding="utf-8", newline="") as f:
                    return len(list(stdlib_csv.DictReader(f)))
            if lib == "polars":
                import polars as pl

                return len(pl.read_csv(path).to_dicts())
            if lib == "pandas":
                import pandas as pd

                return len(pd.read_csv(path).to_dict("records"))

        elif mode == "stream_reader":
            if lib == "supacsv":
                import supacsv as scsv

                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in scsv.reader(f))
            if lib == "stdlib csv":
                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in stdlib_csv.reader(f))
            if lib == "pandas":
                import pandas as pd

                total = 0
                for chunk in pd.read_csv(path, chunksize=50_000):
                    total += len(chunk)
                return total

        elif mode == "stream_dict":
            if lib == "supacsv":
                import supacsv as scsv

                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in scsv.DictReader(f))
            if lib == "stdlib csv":
                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in stdlib_csv.DictReader(f))
            if lib == "pandas":
                import pandas as pd

                total = 0
                for chunk in pd.read_csv(path, chunksize=50_000):
                    total += len(chunk.to_dict("records"))
                return total

        elif mode == "write_rows":
            if lib == "supacsv":
                import supacsv as scsv

                buf = io.StringIO()
                scsv.writer(buf).writerows(write_payload)
                return len(buf.getvalue())
            if lib == "stdlib csv":
                buf = io.StringIO()
                stdlib_csv.writer(buf).writerows(write_payload)
                return len(buf.getvalue())
            if lib == "polars":
                return len(write_payload.write_csv())
            if lib == "pyarrow":
                import pyarrow as pa
                import pyarrow.csv as pa_csv

                sink = pa.BufferOutputStream()
                pa_csv.write_csv(write_payload, sink)
                return sink.getvalue().size
            if lib == "pandas":
                return len(write_payload.to_csv(index=False))

        elif mode == "write_dicts":
            if lib == "supacsv":
                import supacsv as scsv

                buf = io.StringIO()
                w = scsv.DictWriter(buf, fieldnames=fieldnames)
                w.writeheader()
                w.writerows(write_payload)
                return len(buf.getvalue())
            if lib == "stdlib csv":
                buf = io.StringIO()
                w = stdlib_csv.DictWriter(buf, fieldnames=fieldnames)
                w.writeheader()
                w.writerows(write_payload)
                return len(buf.getvalue())
            if lib == "polars":
                return len(write_payload.write_csv())
            if lib == "pyarrow":
                import pyarrow as pa
                import pyarrow.csv as pa_csv

                sink = pa.BufferOutputStream()
                pa_csv.write_csv(write_payload, sink)
                return sink.getvalue().size
            if lib == "pandas":
                return len(write_payload.to_csv(index=False))

        raise ValueError(f"Unsupported combination: {mode} / {lib}")

    t0 = time.perf_counter()
    count = run_once()
    t1 = time.perf_counter()
    peak_rss_delta = max(0.0, _rss_mb() - base_rss)

    times = [t1 - t0]
    for _ in range(samples):
        s0 = time.perf_counter()
        count = run_once()
        s1 = time.perf_counter()
        times.append(s1 - s0)

    warm_times = times[1:] if len(times) > 1 else times
    med_s = statistics.median(warm_times)
    mb_s = size_mb / med_s

    return {
        "mode": mode,
        "dataset": dataset,
        "size_bytes": size_bytes,
        "library": lib,
        "rows_or_bytes": count,
        "median_ms": round(med_s * 1000.0, 3),
        "mb_per_s": round(mb_s, 2),
        "peak_rss_delta_mb": round(peak_rss_delta, 2),
    }


SUITE: list[tuple[str, str, list[str]]] = [
    ("reader", "diamonds.csv", ["supacsv", "stdlib csv", "polars", "pandas"]),
    ("reader", "airports.csv", ["supacsv", "stdlib csv", "polars", "pandas"]),
    ("dict_reader", "diamonds.csv", ["supacsv", "stdlib csv", "polars", "pandas"]),
    ("dict_reader", "customers-100000.csv", ["supacsv", "stdlib csv", "polars", "pandas"]),
    ("stream_reader", "customers-1000000.csv", ["supacsv", "stdlib csv", "pandas"]),
    ("stream_dict", "customers-1000000.csv", ["supacsv", "stdlib csv", "pandas"]),
    ("write_rows", "diamonds.csv", ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"]),
    ("write_rows", "customers-100000.csv", ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"]),
    ("write_dicts", "diamonds.csv", ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"]),
    ("write_dicts", "customers-100000.csv", ["supacsv", "stdlib csv", "polars", "pyarrow", "pandas"]),
]


def main() -> None:
    if len(sys.argv) == 5 and sys.argv[1] == "--worker":
        res = _run_case(sys.argv[2], sys.argv[3], sys.argv[4])
        print(json.dumps(res))
        return

    print(
        f"Running CPython benchmarks on {platform.machine()} · Python {platform.python_version()}"
    )
    rows: list[dict[str, Any]] = []
    for mode, dataset, libs in SUITE:
        for lib in libs:
            proc = subprocess.run(
                [sys.executable, str(Path(__file__).resolve()), "--worker", mode, dataset, lib],
                capture_output=True,
                text=True,
                check=True,
            )
            line = proc.stdout.strip().splitlines()[-1]
            rec = json.loads(line)
            rows.append(rec)
            print(
                f"  {mode:13s} | {dataset:22s} | {lib:11s} | "
                f"{rec['mb_per_s']:8.1f} MB/s | RSS Δ {rec['peak_rss_delta_mb']:6.1f} MB"
            )

    fieldnames = [
        "mode",
        "dataset",
        "size_bytes",
        "library",
        "rows_or_bytes",
        "median_ms",
        "mb_per_s",
        "peak_rss_delta_mb",
    ]
    with OUT_CSV.open("w", encoding="utf-8", newline="") as f:
        w = stdlib_csv.DictWriter(f, fieldnames=fieldnames)
        w.writeheader()
        w.writerows(rows)
    print(f"\nWrote {len(rows)} rows to {OUT_CSV}")


if __name__ == "__main__":
    main()
