# supacsv benchmarks

**`supacsv` is the fastest drop-in replacement for Python's built-in `csv` module — up to 3.1× faster reading, 2.6× faster constant-memory streaming, and 14.2× faster writing than stdlib `csv` (crossing 1.4 GB/s) with zero dependencies.**

## Summary

Geometric-mean speedup ranges of `supacsv` (`import supacsv as csv`) over every library across rows and dicts (`reader`, `DictReader`, `writer`, `DictWriter`):

| Operation | CPython `3.14.10` |
| --- | ---: |
| Parsing | **1.5×–3.1×** faster (79–177 MB/s) |
| Streaming | **1.8×–2.6×** faster (196–287 MB/s, <1 MB RSS) |
| Encoding | **14.2×** faster than stdlib `csv` · **2.9×–22.3×** vs. PyArrow/pandas (592–1,490 MB/s) |

## Charts

![](../../assets/speed-vs-ram-cpython.svg)

![](../../assets/encode-speed-vs-ram-cpython.svg)

## Methodology

- **Throughput & memory:** Every `(mode, dataset, library)` point runs sequentially in an isolated Python subprocess after a 2-row init warmup and before full-file execution so allocator arenas cannot skew Peak RSS Δ (`ru_maxrss`). Reported speeds are warmed medians (5 samples for ≤ 20 MB datasets, 3 samples for 173 MB datasets).
- **Drop-in parity:** In reading and streaming modes, `supacsv` and stdlib `csv` produce identical `list[str]` / `dict[str, str]` rows while preserving exact text file cursor position and live `field_size_limit()` enforcement; `polars` and `pandas` materialize Python rows/dicts (`.rows()`, `.to_dicts()`, `.to_dict("records")`) for apples-to-apples comparison.
- **Environment:** Apple M3 Max (`arm64`) · `CPython 3.14.10` · `supacsv 1.0.0`, Python stdlib `csv`, `polars`, `pyarrow`, and `pandas`.

## Reproducing the results

Run benchmarks with `uv` (datasets live in `ts/scripts/datasets/`, populated by `just benchmark`):

```bash
cd py
uv sync --reinstall-package supacsv
uv run --with pandas --with polars --with pyarrow python benchmarks/run.py
uv run python benchmarks/charts.py
```

## Raw results

These benchmarks compare `supacsv` against Python's stdlib `csv`, `polars`, `pyarrow`, and `pandas` across `reader`, `DictReader`, 1M-row streaming, `writer`, and `DictWriter`, from `2.8 MB` (53,940 rows) to `173 MB` (1,000,000 rows).

Full raw results are published right in this directory:

- [cpython.csv](cpython.csv) — `reader`, `DictReader`, 1M-row streaming, `writer`, and `DictWriter` (median ms, MB/s, Peak RSS Δ)
