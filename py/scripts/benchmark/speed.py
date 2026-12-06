"""pyperf-backed throughput runner (counterpart to ts/scripts/benchmark/speed.ts).

Usage:
    uv run --with pyperf --with pandas --with polars --with pyarrow \\
        python scripts/benchmark/speed.py [filter] [--lib a,b,c|*] [--json out] [--fast]
"""

from __future__ import annotations

import json
import os
import platform
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import pyperf

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cases import DATASETS_DIR, filter_suite, prepare_case, warmup_tiny


def _run_single_pyperf(mode: str, dataset: str, lib: str) -> None:
    """Entry point invoked inside an isolated pyperf subprocess."""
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
    size_bytes = (DATASETS_DIR / dataset).stat().st_size
    size_mib = size_bytes / (1024.0 * 1024.0)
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
    mib_s = size_mib / median_s

    return {
        "mode": mode,
        "dataset": dataset,
        "size_bytes": size_bytes,
        "library": lib,
        "median_ms": round(median_s * 1000.0, 3),
        "mean_ms": round(mean_s * 1000.0, 3),
        "stdev_ms": round(stdev_s * 1000.0, 3),
        "mib_per_s": round(mib_s, 2),
    }


def main() -> None:
    raw_args = sys.argv[1:]
    if "--single" in raw_args:
        idx = raw_args.index("--single")
        if idx + 3 < len(raw_args):
            mode, dataset, lib = (
                raw_args[idx + 1],
                raw_args[idx + 2],
                raw_args[idx + 3],
            )
            # Strip our 4 custom args before pyperf.Runner parses sys.argv
            remaining = raw_args[:idx] + raw_args[idx + 4 :]
            sys.argv = [sys.argv[0], *remaining]
            _run_single_pyperf(mode, dataset, lib)
            return

    flt: str | None = None
    lib_filter: str | None = None
    json_out: str | None = None
    fast = False
    quiet = False

    i = 0
    while i < len(raw_args):
        arg = raw_args[i]
        if arg == "--lib" and i + 1 < len(raw_args):
            i += 1
            lib_filter = raw_args[i]
        elif arg.startswith("--lib="):
            lib_filter = arg.split("=", 1)[1]
        elif arg == "--json" and i + 1 < len(raw_args):
            i += 1
            json_out = raw_args[i]
        elif arg == "--fast":
            fast = True
        elif arg == "--quiet":
            quiet = True
        elif not arg.startswith("-") and flt is None:
            flt = arg
        i += 1

    cases = filter_suite(flt, lib_filter)
    if not quiet:
        print(
            f"Running pyperf benchmarks on {platform.machine()} · "
            f"Python {platform.python_version()} ({len(cases)} cases)"
        )

    results: list[dict[str, Any]] = []
    for mode, dataset, lib in cases:
        rec = _bench_case(mode, dataset, lib, fast=fast)
        results.append(rec)
        if not quiet:
            print(
                f"  {mode:13s} | {dataset:26s} | {lib:11s} | "
                f"{rec['mib_per_s']:8.1f} MiB/s | "
                f"{rec['median_ms']:8.2f} ms (±{rec['stdev_ms']:.2f} ms)"
            )

    if json_out:
        Path(json_out).write_text(
            json.dumps(results, indent=2) + "\n", encoding="utf-8"
        )


if __name__ == "__main__":
    main()
