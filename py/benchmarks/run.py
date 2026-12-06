"""Sequential Python CSV benchmark harness with isolated-subprocess RSS probes.

Measures median throughput (MB/s) and Peak RSS delta (MB) across:
  - supacsv (parse, stream.parse, layout="columns", bytes/stringify)
  - supacsv.csv (drop-in reader, DictReader, writerows)
  - stdlib csv (reader, DictReader, writerows)
  - polars, pyarrow, pandas

Writes raw results to ``py/benchmarks/python.csv``.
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
        import supacsv

        supacsv.parse(tiny_bytes)
    elif lib == "supacsv.csv":
        from supacsv import csv as scsv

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

    # Preload input for encode benchmarks BEFORE baseline RSS
    encode_payload: Any = None
    if mode.startswith("encode"):
        if lib == "supacsv":
            import supacsv

            encode_payload = supacsv.parse(path, header=True, cast=True)
        elif lib in ("supacsv.csv", "stdlib csv"):
            with path.open("r", encoding="utf-8", newline="") as f:
                encode_payload = list(stdlib_csv.reader(f))
        elif lib == "polars":
            import polars as pl

            encode_payload = pl.read_csv(path)
        elif lib == "pyarrow":
            import pyarrow.csv as pa_csv

            encode_payload = pa_csv.read_csv(path)
        elif lib == "pandas":
            import pandas as pd

            encode_payload = pd.read_csv(path)

    gc.collect()
    base_rss = _rss_mb()

    def run_once() -> int:
        if mode == "objects":
            if lib == "supacsv":
                import supacsv

                return len(supacsv.parse(path, header=True, cast=True))
            if lib == "supacsv.csv":
                from supacsv import csv as scsv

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

        elif mode == "reader":
            if lib == "supacsv":
                import supacsv

                return len(supacsv.parse(path, header=False, cast=False))
            if lib == "supacsv.csv":
                from supacsv import csv as scsv

                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in scsv.reader(f))
            if lib == "stdlib csv":
                with path.open("r", encoding="utf-8", newline="") as f:
                    return sum(1 for _ in stdlib_csv.reader(f))
            if lib == "polars":
                import polars as pl

                return len(pl.read_csv(path, has_header=False).rows())
            if lib == "pandas":
                import pandas as pd

                return len(pd.read_csv(path, header=None).values.tolist())

        elif mode == "stream":
            if lib == "supacsv":
                import supacsv

                return sum(1 for _ in supacsv.stream.parse(path))
            if lib == "supacsv.csv":
                from supacsv import csv as scsv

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

        elif mode == "columns":
            if lib == "supacsv":
                import supacsv

                res = supacsv.parse(path, layout="columns")
                first = next(iter(res.values()))
                return len(first)
            if lib == "polars":
                import polars as pl

                return pl.read_csv(path).height
            if lib == "pyarrow":
                import pyarrow.csv as pa_csv

                return pa_csv.read_csv(path).num_rows
            if lib == "pandas":
                import pandas as pd

                return len(pd.read_csv(path))

        elif mode == "encode":
            if lib == "supacsv":
                import supacsv

                return len(supacsv.bytes(encode_payload))
            if lib == "supacsv.csv":
                from supacsv import csv as scsv

                buf = io.StringIO()
                scsv.writer(buf).writerows(encode_payload)
                return len(buf.getvalue())
            if lib == "stdlib csv":
                buf = io.StringIO()
                stdlib_csv.writer(buf).writerows(encode_payload)
                return len(buf.getvalue())
            if lib == "polars":
                return len(encode_payload.write_csv())
            if lib == "pyarrow":
                import pyarrow as pa
                import pyarrow.csv as pa_csv

                sink = pa.BufferOutputStream()
                pa_csv.write_csv(encode_payload, sink)
                return sink.getvalue().size
            if lib == "pandas":
                return len(encode_payload.to_csv(index=False))

        raise ValueError(f"Unsupported combination: {mode} / {lib}")

    # First run captures cold-to-steady peak RSS delta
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

    # Use median of warmed runs (skipping first cold run when multiple samples exist)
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
    ("objects", "diamonds.csv", ["supacsv", "supacsv.csv", "stdlib csv", "polars", "pandas"]),
    ("reader", "airports.csv", ["supacsv", "supacsv.csv", "stdlib csv", "polars", "pandas"]),
    ("objects", "customers-100000.csv", ["supacsv", "supacsv.csv", "stdlib csv", "polars", "pandas"]),
    ("stream", "customers-1000000.csv", ["supacsv", "supacsv.csv", "stdlib csv", "pandas"]),
    ("columns", "iot-numeric-dense.csv", ["supacsv", "polars", "pyarrow", "pandas"]),
    ("columns", "customers-1000000.csv", ["supacsv", "polars", "pyarrow", "pandas"]),
    ("encode", "diamonds.csv", ["supacsv", "supacsv.csv", "stdlib csv", "polars", "pyarrow", "pandas"]),
    ("encode", "customers-100000.csv", ["supacsv", "supacsv.csv", "stdlib csv", "polars", "pyarrow", "pandas"]),
]


def main() -> None:
    if len(sys.argv) == 5 and sys.argv[1] == "--worker":
        res = _run_case(sys.argv[2], sys.argv[3], sys.argv[4])
        print(json.dumps(res))
        return

    print(
        f"Running Python benchmarks on {platform.machine()} · Python {platform.python_version()}"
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
                f"  {mode:8s} | {dataset:22s} | {lib:12s} | "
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
