# supacsv benchmarks

**`supacsv` is the fastest drop-in replacement for Python's built-in `csv` module — up to 2.9× faster reading, 2.8× faster constant-memory streaming, and 47.8× faster writing than stdlib `csv` (crossing 4.3 GB/s) with zero dependencies.**

## Summary

Geometric-mean speedup ranges of `supacsv` (`from supacsv import csv`) over every library across rows and dicts (`reader`, `DictReader`, `writer`, `DictWriter`):

| Operation | CPython `3.14.10` |
| --- | ---: |
| Parsing | **1.5×–2.9×** faster (76–160 MB/s) |
| Streaming | **1.9×–4.4×** faster (221–331 MB/s, <1 MB RSS) |
| Encoding | **1.7×–65.8×** faster (2,252–4,377 MB/s) |

## Charts

![](../../assets/speed-vs-ram-cpython.svg)

![](../../assets/encode-speed-vs-ram-cpython.svg)

## Methodology

- **Throughput & memory:** Throughput is measured sequentially with [`pyperf`](https://pyperf.readthedocs.io/) across isolated worker subprocesses with automatic loop calibration and warmup discarding; Peak RSS Δ (`ru_maxrss`) is measured in separate isolated subprocesses after a 2-row init warmup and before full-file execution so allocator arenas cannot skew memory readings.
- **Drop-in parity:** In reading and streaming modes, `supacsv` and stdlib `csv` produce identical `list[str]` / `dict[str, str]` rows while preserving exact text file cursor position and live `field_size_limit()` enforcement; `polars` and `pandas` materialize Python rows/dicts (`.rows()`, `.values.tolist()`, `.to_dicts()`, `.to_dict("records")`) for apples-to-apples comparison.
- **Environment:** Apple M3 Max (`arm64`) · `CPython 3.14.10` · `supacsv 1.0.0`, Python stdlib `csv`, `polars`, `pyarrow`, and `pandas`.

## Reproducing the results

Run benchmarks with `just` or `uv` (datasets live in `datasets/`, populated by `bun run datasets/prepare.ts` or `just benchmark`):

```bash
just py benchmark
```

Or run the individual scripts in `py/scripts/benchmark/`:

```bash
cd py
uv sync --reinstall-package supacsv
uv run --with pyperf --with pandas --with polars --with pyarrow python scripts/benchmark/export_csv.py
uv run python scripts/benchmark/charts.py
```

## Raw results

These benchmarks compare `supacsv` against Python's stdlib `csv`, `polars`, `pyarrow`, and `pandas` across `reader`, `DictReader`, 1M-row streaming, `writer`, and `DictWriter`, from `2.8 MB` (53,940 rows) to `173 MB` (1,000,000 rows).

Full raw results are published right in this directory:

- [cpython.csv](cpython.csv) — `reader`, `DictReader`, 1M-row streaming, `writer`, and `DictWriter` (median ms, MB/s, Peak RSS Δ)
