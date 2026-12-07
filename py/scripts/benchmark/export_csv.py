"""Run pyperf speed + isolated RAM probes and export py/benchmarks/cpython.csv.

Python counterpart to ``ts/scripts/benchmark/export-csv.ts``.

Usage:
    uv run --with pyperf --with pandas --with polars --with pyarrow \\
        python scripts/benchmark/export_csv.py [filter] [--lib a,b,c|*] [--fast]
"""

from __future__ import annotations

import csv as stdlib_csv
import json
import platform
import subprocess
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cases import OUT_CSV, filter_suite
from speed import _bench_case

BENCH_SCRIPTS_DIR = Path(__file__).resolve().parent


def _probe_ram(mode: str, dataset: str, lib: str) -> dict[str, Any]:
    proc = subprocess.run(
        [sys.executable, str(BENCH_SCRIPTS_DIR / "ram.py"), mode, dataset, lib],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout.strip().splitlines()[-1])


def main() -> None:
    raw_args = sys.argv[1:]
    flt: str | None = None
    lib_filter: str = "supacsv"
    fast = False

    i = 0
    while i < len(raw_args):
        arg = raw_args[i]
        if arg == "--lib" and i + 1 < len(raw_args):
            i += 1
            lib_filter = raw_args[i]
        elif arg.startswith("--lib="):
            lib_filter = arg.split("=", 1)[1]
        elif arg == "--fast":
            fast = True
        elif not arg.startswith("-") and flt is None:
            flt = arg
        i += 1

    is_all_libs = lib_filter.strip().lower() in ("*", "all")
    cases = filter_suite(flt, None if is_all_libs else lib_filter)
    print(
        "Running CPython benchmarks (pyperf + isolated RSS) on "
        f"{platform.machine()} · Python {platform.python_version()} "
        f"({len(cases)} cases)"
    )

    rows: list[dict[str, Any]] = []
    for mode, dataset, lib in cases:
        speed_rec = _bench_case(mode, dataset, lib, fast=fast)
        ram_rec = _probe_ram(mode, dataset, lib)
        rec = {
            "mode": mode,
            "dataset": dataset,
            "size_bytes": speed_rec["size_bytes"],
            "library": lib,
            "rows_or_bytes": ram_rec["rows_or_bytes"],
            "median_ms": speed_rec["median_ms"],
            "mib_per_s": speed_rec["mib_per_s"],
            "peak_rss_delta_mib": ram_rec["peak_rss_delta_mib"],
        }
        rows.append(rec)
        print(
            f"  {mode:13s} | {dataset:26s} | {lib:11s} | "
            f"{rec['mib_per_s']:8.1f} MB/s | "
            f"RSS Δ {rec['peak_rss_delta_mib']:6.1f} MB"
        )

    fieldnames = [
        "mode",
        "dataset",
        "size_bytes",
        "library",
        "rows_or_bytes",
        "median_ms",
        "mib_per_s",
        "peak_rss_delta_mib",
    ]
    if flt is None and is_all_libs:
        OUT_CSV.parent.mkdir(parents=True, exist_ok=True)
        with OUT_CSV.open("w", encoding="utf-8", newline="") as f:
            w = stdlib_csv.DictWriter(f, fieldnames=fieldnames)
            w.writeheader()
            w.writerows(rows)
        print(f"\nWrote {len(rows)} rows to {OUT_CSV}")
        subprocess.run(
            [sys.executable, str(BENCH_SCRIPTS_DIR / "charts.py")], check=True
        )
    elif flt is None and OUT_CSV.exists():
        updates = {(r["mode"], r["dataset"], r["library"]): r for r in rows}
        with OUT_CSV.open("r", encoding="utf-8", newline="") as f:
            existing = list(stdlib_csv.DictReader(f))
        merged = [
            updates.get((r["mode"], r["dataset"], r["library"]), r) for r in existing
        ]
        with OUT_CSV.open("w", encoding="utf-8", newline="") as f:
            w = stdlib_csv.DictWriter(f, fieldnames=fieldnames)
            w.writeheader()
            w.writerows(merged)
        print(f"\nUpdated {len(rows)} rows in {OUT_CSV}")
        subprocess.run(
            [sys.executable, str(BENCH_SCRIPTS_DIR / "charts.py")], check=True
        )


if __name__ == "__main__":
    main()
