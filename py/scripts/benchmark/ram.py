"""Isolated Peak RSS Δ probe (Python counterpart to ts/scripts/benchmark/ram.ts).

Usage:
    uv run --with pandas --with polars --with pyarrow \\
        python scripts/benchmark/ram.py <mode> <dataset> <lib> [--fresh]
"""

from __future__ import annotations

import gc
import json
import resource
import sys
from pathlib import Path
from typing import Annotated

import typer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cache import cache_key, load_cached, save_cached
from cases import normalize_lib, prepare_case, warmup_tiny

app = typer.Typer(
    add_completion=False,
    help="Isolated Peak RSS Δ probe for a single benchmark case.",
)


def _rss_mb() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return rss / (1024.0 * 1024.0)
    return rss / 1024.0


@app.command()
def main(
    mode: Annotated[
        str,
        typer.Argument(
            help="Benchmark mode (e.g. reader, dict_reader, write_rows).",
        ),
    ],
    dataset: Annotated[
        str,
        typer.Argument(
            help="Dataset filename under datasets/ (e.g. airports.csv).",
        ),
    ],
    lib: Annotated[
        str,
        typer.Argument(
            help="Library to benchmark (e.g. supacsv, stdlib csv, polars, pandas).",
        ),
    ],
    fresh: Annotated[
        bool,
        typer.Option(
            "--fresh",
            "--no-cache",
            help="Bypass cached result and overwrite it.",
        ),
    ] = False,
) -> None:
    norm_lib = normalize_lib(lib)
    key = cache_key("ram", mode, dataset, norm_lib)
    if not fresh:
        cached = load_cached(key)
        if cached is not None:
            print(json.dumps(cached))
            return

    warmup_tiny(norm_lib)
    size_bytes, run_once = prepare_case(mode, dataset, norm_lib)

    gc.collect()
    base_rss = _rss_mb()
    rows_or_bytes = run_once()
    peak_rss_delta = max(0.0, _rss_mb() - base_rss)

    payload = {
        "mode": mode,
        "dataset": dataset,
        "size_bytes": size_bytes,
        "library": norm_lib,
        "rows_or_bytes": rows_or_bytes,
        "peak_rss_delta_mib": round(peak_rss_delta, 2),
    }
    save_cached(key, payload)
    print(json.dumps(payload))


if __name__ == "__main__":
    app()
