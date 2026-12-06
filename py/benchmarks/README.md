# supacsv (Python) benchmarks

**`supacsv` is a zero-dependency Rust SIMD CSV/TSV engine for Python 3.10–3.14 — up to 4.6× faster typed row parsing, 3.4× faster constant-memory streaming, and 9.9× faster CSV encoding than Python's stdlib `csv`.**

## Summary

Throughput and peak memory (RSS Δ) on Apple M3 Max (`arm64`, Python `3.14.10`):

| Operation | `supacsv` | `supacsv.csv` (drop-in) | Python stdlib `csv` | `polars` | `pyarrow` | `pandas` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Typed dicts (`diamonds.csv`, 2.8 MB) | **184 MB/s** (23 MB) | 74 MB/s (37 MB) | 39 MB/s (37 MB) | 48 MB/s (50 MB) | — | 18 MB/s (43 MB) |
| Typed dicts (`customers-100k`, 17 MB) | **224 MB/s** (132 MB) | 153 MB/s (117 MB) | 68 MB/s (117 MB) | 104 MB/s (165 MB) | — | 23 MB/s (155 MB) |
| Row arrays (`airports.csv`, 13 MB) | 244 MB/s (81 MB) | **247 MB/s** (<1 MB) | 103 MB/s (<1 MB) | 119 MB/s (116 MB) | — | 86 MB/s (144 MB) |
| Streaming (`customers-1M`, 173 MB) | **386 MB/s** (5 MB) | **267 MB/s** (<1 MB) | 113 MB/s (<1 MB) | — | — | 776 MB/s (206 MB) |
| Columnar numeric (`iot-numeric`, 19 MB) | **1,913 MB/s** (62 MB) | — | — | 1,927 MB/s (49 MB) | 2,097 MB/s (76 MB) | 1,428 MB/s (94 MB) |
| Columnar string (`customers-1M`, 173 MB) | 722 MB/s (751 MB) | — | — | 5,921 MB/s (414 MB) | 4,929 MB/s (455 MB) | 4,257 MB/s (468 MB) |
| Encode (`diamonds.csv`, 2.8 MB) | 358 MB/s (3 MB) | **360 MB/s** (7 MB) | 97 MB/s (7 MB) | 648 MB/s (13 MB) | 141 MB/s (8 MB) | 26 MB/s (11 MB) |
| Encode (`customers-100k`, 17 MB) | **955 MB/s** (37 MB) | **937 MB/s** (37 MB) | 94 MB/s (37 MB) | 2,433 MB/s (30 MB) | 852 MB/s (52 MB) | 72 MB/s (25 MB) |

> **Where each tool shines:** `supacsv` dominates whenever your code wants Python objects (`list[dict]`, `list[list]`, `csv.reader`, `csv.DictReader`, `stream.parse`) or fast CSV encoding with zero dependencies. On numeric-heavy columnar inputs (`iot-numeric-dense.csv`), `supacsv`'s `layout="columns"` matches Arrow/Polars speeds while returning native Python `array('d')` / `list`. On 1M-row string-heavy columnar loads (`customers-1000000.csv`), DataFrame engines (`polars`, `pyarrow`, `pandas`) stay faster because they keep strings in packed Arrow buffers instead of allocating 12 million CPython `PyUnicode` objects.

## Charts

![](../../assets/speed-vs-ram-cpython.svg)

![](../../assets/encode-speed-vs-ram-cpython.svg)

## Methodology

- **Throughput & memory:** Every `(mode, dataset, library)` point runs sequentially in its own fresh Python subprocess so allocator arenas from earlier runs cannot skew later measurements. Each subprocess executes a tiny 2-row init warmup before recording baseline RSS (`ru_maxrss`), runs a cold pass to capture Peak RSS Δ, and reports the median MB/s of warmed samples (5 samples for ≤ 20 MB datasets, 3 samples for 173 MB datasets).
- **Fair row-oriented comparisons:** In `objects` and `reader` panels, `polars` and `pandas` materialize Python `list[dict]` (`.to_dicts()` / `.to_dict("records")`) or `list[list]` (`.rows()` / `.values.tolist()`). In `columns` panels, `polars`, `pyarrow`, and `pandas` stay in their native columnar tables while `supacsv` returns `dict[str, array('d') | list]`.
- **Environment:** Apple M3 Max (`arm64`) · Python `3.14.10` · `supacsv 1.0.0`, Python stdlib `csv`, `polars`, `pyarrow`, and `pandas`.

## Reproducing the results

```bash
cd py
uv sync --reinstall-package supacsv
uv run --with pandas --with polars --with pyarrow python benchmarks/run.py
uv run python benchmarks/charts.py
```

## Raw results

Full raw results are published right in this directory:

- [cpython.csv](cpython.csv) — all 39 isolated-subprocess measurements (median ms, MB/s, and Peak RSS Δ)
