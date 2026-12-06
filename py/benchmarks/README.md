# supacsv (Python) benchmarks

**`supacsv` is a zero-dependency Rust SIMD CSV/TSV engine for Python 3.10–3.14 — up to 4.6× faster typed row parsing, 3.5× faster constant-memory streaming, and 17.2× faster drop-in CSV encoding (crossing 1.6 GB/s) than Python's stdlib `csv`.**

## Summary

Throughput and peak memory (RSS Δ) on Apple M3 Max (`arm64`, Python `3.14.10`):

| Operation | `supacsv` | `supacsv.csv` (drop-in) | Python stdlib `csv` | `polars` | `pyarrow` | `pandas` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Typed dicts (`diamonds.csv`, 2.8 MB) | **157 MB/s** (23 MB) | 81 MB/s (37 MB) | 34 MB/s (37 MB) | 41 MB/s (50 MB) | — | 18 MB/s (43 MB) |
| Typed dicts (`customers-100k`, 17 MB) | **232 MB/s** (132 MB) | 154 MB/s (116 MB) | 69 MB/s (116 MB) | 101 MB/s (166 MB) | — | 22 MB/s (155 MB) |
| Row arrays (`airports.csv`, 13 MB) | 245 MB/s (83 MB) | **259 MB/s** (<1 MB) | 102 MB/s (<1 MB) | 118 MB/s (117 MB) | — | 84 MB/s (152 MB) |
| Streaming (`customers-1M`, 173 MB) | **384 MB/s** (5 MB) | **258 MB/s** (<1 MB) | 110 MB/s (<1 MB) | — | — | 742 MB/s (232 MB) |
| Columnar numeric (`iot-numeric`, 19 MB) | **1,979 MB/s** (60 MB) | — | — | 1,934 MB/s (49 MB) | 2,035 MB/s (76 MB) | 1,134 MB/s (94 MB) |
| Columnar string (`customers-1M`, 173 MB) | 718 MB/s (751 MB) | — | — | 5,504 MB/s (401 MB) | 4,787 MB/s (454 MB) | 3,774 MB/s (467 MB) |
| Encode (`diamonds.csv`, 2.8 MB) | **349 MB/s** (3 MB) | 330 MB/s (7 MB) | 62 MB/s (7 MB) | 638 MB/s (13 MB) | 139 MB/s (9 MB) | 26 MB/s (11 MB) |
| Encode (`customers-100k`, 17 MB) | 923 MB/s (37 MB) | **1,625 MB/s** (35 MB) | 94 MB/s (37 MB) | 2,293 MB/s (27 MB) | 826 MB/s (54 MB) | 73 MB/s (24 MB) |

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
