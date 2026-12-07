# supacsv benchmarks

**`supacsv` is the fastest Python CSV/TSV library — 3.3×–7.3× faster parsing (crossing 1.6 GB/s), 6.3×–14.4× faster constant-memory streaming (crossing 1.0 GB/s), and 3.3×–115.4× faster encoding (up to 13.6 GB/s) with zero dependencies.**

## Summary

Geometric-mean speedup ranges of the default top-level `supacsv` API (`supacsv.load`, `supacsv.stream.load`, `supacsv.dumps`) across rows and dicts:

| Operation | CPython `3.15.2` |
| --- | ---: |
| Parsing | **3.3×–7.3×** faster (270–1,631 MB/s) |
| Streaming | **6.3×–14.4×** faster (706–1,024 MB/s, <7 MB RSS) |
| Encoding | **3.3×–115.4×** faster (3,227–13,587 MB/s) |

## Charts

![](../../assets/speed-vs-ram-cpython.svg)

![](../../assets/encode-speed-vs-ram-cpython.svg)

## Methodology

- **Throughput & memory:** Throughput is measured sequentially with [`pyperf`](https://pyperf.readthedocs.io/) across isolated worker subprocesses with automatic loop calibration and warmup discarding; Peak RSS Δ (`ru_maxrss`) is measured in separate isolated subprocesses after a 2-row init warmup and before full-file execution so allocator arenas cannot skew memory readings.
- **Apples-to-apples row materialization:** `supacsv` uses its default top-level API (`supacsv.load`, `supacsv.stream.load`, `supacsv.dumps`, which auto-casts and strips UTF-8 BOMs), returning immutable `tuple` / `frozendict` rows; `stdlib csv` uses `reader` / `DictReader` / `writer` / `DictWriter`; `polars` and `pandas` materialize Python rows/dicts (`.rows()`, `.values.tolist()`, `.to_dicts()`, `.to_dict("records")`) for apples-to-apples comparison.
- **Environment:** Apple M3 Max (`arm64`) · `CPython 3.15.2` · `supacsv 1.0.0`, Python stdlib `csv`, `polars 2.2.0`, `pyarrow 26.0.1`, and `pandas 3.1.2`.

## Reproducing the results

Run benchmarks with `just` or `uv` (datasets live in `datasets/`, populated by `bun run datasets/prepare.ts` or `just benchmark`):

```bash
just py benchmark --lib all
```

Or run the individual scripts in `py/scripts/benchmark/`:

```bash
cd py
uv sync --reinstall-package supacsv
uv run --with pyperf --with pandas --with polars --with pyarrow python scripts/benchmark/export_csv.py
uv run python scripts/benchmark/charts.py
```

## Raw results

These benchmarks compare `supacsv` against Python's stdlib `csv`, `polars`, `pyarrow`, and `pandas` across whole-file row/dict parsing, 1M-row streaming, and row/dict encoding, from `12.2 MB` (86,437 rows) to `165 MB` (1,000,000 rows).

Full raw results are published right in this directory:

- [cpython.csv](cpython.csv) — whole-file parsing, 1M-row streaming, and encoding across rows and dicts (median ms, MB/s, Peak RSS Δ)
