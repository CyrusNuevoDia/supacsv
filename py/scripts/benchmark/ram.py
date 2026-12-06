"""Isolated Peak RSS Δ probe (Python counterpart to ts/scripts/benchmark/ram.ts).

Usage:
    uv run --with pandas --with polars --with pyarrow \\
        python scripts/benchmark/ram.py <mode> <dataset> <lib>
"""

from __future__ import annotations

import gc
import json
import resource
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cases import prepare_case, warmup_tiny


def _rss_mb() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return rss / (1024.0 * 1024.0)
    return rss / 1024.0


def main() -> None:
    if len(sys.argv) != 4:
        print(
            "Usage: ram.py <mode> <dataset> <library>",
            file=sys.stderr,
        )
        sys.exit(1)

    mode, dataset, lib = sys.argv[1], sys.argv[2], sys.argv[3]
    warmup_tiny(lib)
    size_bytes, run_once = prepare_case(mode, dataset, lib)

    gc.collect()
    base_rss = _rss_mb()
    rows_or_bytes = run_once()
    peak_rss_delta = max(0.0, _rss_mb() - base_rss)

    print(
        json.dumps(
            {
                "mode": mode,
                "dataset": dataset,
                "size_bytes": size_bytes,
                "library": lib,
                "rows_or_bytes": rows_or_bytes,
                "peak_rss_delta_mib": round(peak_rss_delta, 2),
            }
        )
    )


if __name__ == "__main__":
    main()
