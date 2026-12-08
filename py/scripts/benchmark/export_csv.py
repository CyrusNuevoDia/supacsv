"""Run pyperf speed + isolated RAM probes and export py/benchmarks/cpython.csv.

Python counterpart to ``ts/scripts/benchmark/export-csv.ts``.

Usage:
    uv run --with pyperf --with pandas --with polars --with pyarrow \\
        python scripts/benchmark/export_csv.py [filter] [--lib a,b,c|*] \\
            [--fast] [--fresh]
"""

from __future__ import annotations

import csv as stdlib_csv
import json
import platform
import subprocess
import sys
from pathlib import Path
from typing import Annotated, Any

import typer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cache import cache_key, load_cached, save_cached
from cases import OUT_CSV, filter_suite
from speed import bench_case

BENCH_SCRIPTS_DIR = Path(__file__).resolve().parent

app = typer.Typer(
    add_completion=False,
    help="Run CPython speed + RAM benchmarks and export py/benchmarks/cpython.csv.",
)


def _probe_ram(mode: str, dataset: str, lib: str) -> dict[str, Any]:
    proc = subprocess.run(
        [
            sys.executable,
            str(BENCH_SCRIPTS_DIR / "ram.py"),
            mode,
            dataset,
            lib,
            "--fresh",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout.strip().splitlines()[-1])


def probe_ram(
    mode: str,
    dataset: str,
    lib: str,
    *,
    fresh: bool = False,
) -> tuple[dict[str, Any], bool]:
    """Run (or load cached) isolated Peak RSS Δ probe. Returns (record, from_cache)."""
    key = cache_key("ram", mode, dataset, lib)
    if not fresh:
        cached = load_cached(key)
        if cached is not None:
            return cached, True
    rec = _probe_ram(mode, dataset, lib)
    save_cached(key, rec)
    return rec, False


@app.command()
def main(
    flt: Annotated[
        str | None,
        typer.Argument(
            metavar="FILTER",
            help="Substring filter matching mode or dataset name.",
        ),
    ] = None,
    lib: Annotated[
        str,
        typer.Option(
            "--lib",
            help="Comma-separated libraries to run, or 'all'/'*'.",
        ),
    ] = "supacsv",
    fast: Annotated[
        bool,
        typer.Option(
            "--fast",
            help="Use pyperf --fast mode for quicker runs.",
        ),
    ] = False,
    fresh: Annotated[
        bool,
        typer.Option(
            "--fresh",
            "--no-cache",
            help="Bypass cached results and overwrite them.",
        ),
    ] = False,
) -> None:
    is_all_libs = lib.strip().lower() in ("*", "all")
    cases = filter_suite(flt, None if is_all_libs else lib)
    print(
        "Running CPython benchmarks (pyperf + isolated RSS) on "
        f"{platform.machine()} · Python {platform.python_version()} "
        f"({len(cases)} cases)"
    )

    rows: list[dict[str, Any]] = []
    for mode, dataset, lib_name in cases:
        speed_rec, speed_cached = bench_case(
            mode, dataset, lib_name, fast=fast, fresh=fresh
        )
        ram_rec, ram_cached = probe_ram(mode, dataset, lib_name, fresh=fresh)
        rec = {
            "mode": mode,
            "dataset": dataset,
            "size_bytes": speed_rec["size_bytes"],
            "library": lib_name,
            "rows_or_bytes": ram_rec["rows_or_bytes"],
            "median_ms": speed_rec["median_ms"],
            "mib_per_s": speed_rec["mib_per_s"],
            "peak_rss_delta_mib": ram_rec["peak_rss_delta_mib"],
        }
        rows.append(rec)
        if speed_cached and ram_cached:
            tag = " (cached)"
        elif speed_cached:
            tag = " (speed cached)"
        elif ram_cached:
            tag = " (ram cached)"
        else:
            tag = ""
        print(
            f"  {mode:18s} | {dataset:26s} | {lib_name:11s} | "
            f"{rec['mib_per_s']:8.1f} MB/s | "
            f"RSS Δ {rec['peak_rss_delta_mib']:6.1f} MB{tag}"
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
        seen: set[tuple[str, str, str]] = set()
        merged: list[dict[str, Any]] = []
        for r in existing:
            key = (r["mode"], r["dataset"], r["library"])
            seen.add(key)
            merged.append(updates.get(key, r))
        for key, r in updates.items():
            if key not in seen:
                merged.append(r)
        with OUT_CSV.open("w", encoding="utf-8", newline="") as f:
            w = stdlib_csv.DictWriter(f, fieldnames=fieldnames)
            w.writeheader()
            w.writerows(merged)
        print(f"\nUpdated {len(rows)} rows in {OUT_CSV}")
        subprocess.run(
            [sys.executable, str(BENCH_SCRIPTS_DIR / "charts.py")], check=True
        )


if __name__ == "__main__":
    app()
