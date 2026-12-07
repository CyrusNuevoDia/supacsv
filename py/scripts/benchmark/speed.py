"""pyperf-backed throughput runner (counterpart to ts/scripts/benchmark/speed.ts).

Usage:
    uv run --with pyperf --with pandas --with polars --with pyarrow \\
        python scripts/benchmark/speed.py [filter] [--lib a,b,c|*] \\
            [--json out] [--fast] [--fresh]
"""

from __future__ import annotations

import json
import os
import platform
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Annotated, Any

import typer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cache import cache_key, load_cached, save_cached
from cases import DATASETS_DIR, filter_suite, prepare_case, warmup_tiny

app = typer.Typer(
    add_completion=False,
    help="pyperf-backed throughput runner for CPython benchmarks.",
)


def _run_single_pyperf(mode: str, dataset: str, lib: str) -> None:
    """Entry point invoked inside an isolated pyperf subprocess."""
    import pyperf

    warmup_tiny(lib)
    _, run_once = prepare_case(mode, dataset, lib)

    def add_cmdline_args(cmd: list[str], args: Any) -> None:
        cmd.extend(["--single", mode, dataset, lib])

    runner = pyperf.Runner(add_cmdline_args=add_cmdline_args)
    runner.bench_func(f"{mode}:{dataset}:{lib}", run_once)


def _bench_case(
    mode: str,
    dataset: str,
    lib: str,
    *,
    fast: bool,
) -> dict[str, Any]:
    import pyperf

    size_bytes = (DATASETS_DIR / dataset).stat().st_size
    size_mb = size_bytes / (1024.0 * 1024.0)
    is_large = size_bytes > 50_000_000

    with tempfile.TemporaryDirectory(prefix="supacsv-pyperf-") as tmpdir:
        out_json = Path(tmpdir) / "bench.json"
        cmd = [
            sys.executable,
            str(Path(__file__).resolve()),
            "--single",
            mode,
            dataset,
            lib,
            "--quiet",
            "-o",
            str(out_json),
        ]
        if fast:
            cmd.extend(["--fast", "--loops", "1"] if is_large else ["--fast"])
        elif is_large:
            cmd.extend(
                [
                    "--processes",
                    "2",
                    "--values",
                    "2",
                    "--warmups",
                    "1",
                    "--loops",
                    "1",
                ]
            )
        else:
            cmd.extend(["--processes", "3", "--values", "3", "--warmups", "1"])

        env = os.environ.copy()
        subprocess.run(cmd, check=True, env=env)
        bench = pyperf.Benchmark.load(str(out_json))

    median_s = float(bench.median())
    mean_s = float(bench.mean())
    stdev_s = float(bench.stdev()) if bench.get_nvalue() > 1 else 0.0
    mb_s = size_mb / median_s

    return {
        "mode": mode,
        "dataset": dataset,
        "size_bytes": size_bytes,
        "library": lib,
        "median_ms": round(median_s * 1000.0, 3),
        "mean_ms": round(mean_s * 1000.0, 3),
        "stdev_ms": round(stdev_s * 1000.0, 3),
        "mib_per_s": round(mb_s, 2),
    }


def bench_case(
    mode: str,
    dataset: str,
    lib: str,
    *,
    fast: bool = False,
    fresh: bool = False,
) -> tuple[dict[str, Any], bool]:
    """Run or load a cached pyperf throughput benchmark.

    Returns ``(record, from_cache)``.
    """
    kind = "speed-fast" if fast else "speed"
    key = cache_key(kind, mode, dataset, lib)
    if not fresh:
        cached = load_cached(key)
        if cached is not None:
            return cached, True
    rec = _bench_case(mode, dataset, lib, fast=fast)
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
        str | None,
        typer.Option(
            "--lib",
            help="Comma-separated libraries to run, or 'all'/'*'.",
        ),
    ] = None,
    json_out: Annotated[
        Path | None,
        typer.Option(
            "--json",
            help="Write results as JSON to this path.",
        ),
    ] = None,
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
    quiet: Annotated[
        bool,
        typer.Option(
            "--quiet",
            help="Suppress progress output.",
        ),
    ] = False,
) -> None:
    cases = filter_suite(flt, lib)
    if not quiet:
        print(
            f"Running pyperf benchmarks on {platform.machine()} · "
            f"Python {platform.python_version()} ({len(cases)} cases)"
        )

    results: list[dict[str, Any]] = []
    for mode, dataset, lib_name in cases:
        rec, cached = bench_case(mode, dataset, lib_name, fast=fast, fresh=fresh)
        results.append(rec)
        if not quiet:
            tag = " (cached)" if cached else ""
            print(
                f"  {mode:13s} | {dataset:26s} | {lib_name:11s} | "
                f"{rec['mib_per_s']:8.1f} MB/s | "
                f"{rec['median_ms']:8.2f} ms (±{rec['stdev_ms']:.2f} ms){tag}"
            )

    if json_out is not None:
        json_out.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    raw_args = sys.argv[1:]
    if "--single" in raw_args:
        idx = raw_args.index("--single")
        if idx + 3 < len(raw_args):
            mode_arg, dataset_arg, lib_arg = (
                raw_args[idx + 1],
                raw_args[idx + 2],
                raw_args[idx + 3],
            )
            # Strip our 4 custom args before pyperf.Runner parses sys.argv
            remaining = raw_args[:idx] + raw_args[idx + 4 :]
            sys.argv = [sys.argv[0], *remaining]
            _run_single_pyperf(mode_arg, dataset_arg, lib_arg)
            sys.exit(0)
    app()
