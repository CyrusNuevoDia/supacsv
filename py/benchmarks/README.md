# supacsv (Python) benchmarks

**`supacsv` is a zero-dependency Rust SIMD CSV/TSV engine for Python 3.10–3.14 — up to 4.6× faster typed row parsing, 3.4× faster constant-memory streaming, and 9.9× faster CSV encoding than Python's stdlib `csv`.**

## Summary

Throughput and peak memory (RSS Δ) on Apple M3 Max (`arm64`, Python `3.14.10`):

| Operation | `supacsv` | `supacsv.csv` (drop-in) | Python stdlib `csv` | `polars` | `pyarrow` | `pandas` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Typed dicts (`diamonds.csv`, 2.8 MB) | **183 MB/s** (23 MB) | 72 MB/s (40 MB) | 40 MB/s (37 MB) | 49 MB/s (50 MB) | — | 17 MB/s (43 MB) |
| Typed dicts (`customers-100k`, 17 MB) | **230 MB/s** (132 MB) | 163 MB/s (120 MB) | 69 MB/s (116 MB) | 104 MB/s (166 MB) | — | 23 MB/s (156 MB) |
| Row arrays (`airports.csv`, 13 MB) | 244 MB/s (81 MB) | **260 MB/s** (10 MB) | 104 MB/s (<1 MB) | 117 MB/s (116 MB) | — | 86 MB/s (145 MB) |
| Streaming (`customers-1M`, 173 MB) | **372 MB/s** (5 MB) | **374 MB/s** (6 MB) | 111 MB/s (<1 MB) | — | — | 760 MB/s (206 MB) |
| Columnar numeric (`iot-numeric`, 19 MB) | **1,874 MB/s** (62 MB) | — | — | 1,972 MB/s (48 MB) | 2,103 MB/s (77 MB) | 1,438 MB/s (94 MB) |
| Columnar string (`customers-1M`, 173 MB) | 679 MB/s (751 MB) | — | — | 5,208 MB/s (398 MB) | 4,679 MB/s (453 MB) | 4,343 MB/s (467 MB) |
| Encode (`diamonds.csv`, 2.8 MB) | **361 MB/s** (3 MB) | 282 MB/s (7 MB) | 97 MB/s (7 MB) | 638 MB/s (13 MB) | 137 MB/s (9 MB) | 26 MB/s (11 MB) |
| Encode (`customers-100k`, 17 MB) | **933 MB/s** (37 MB) | 826 MB/s (37 MB) | 94 MB/s (37 MB) | 2,416 MB/s (30 MB) | 848 MB/s (53 MB) | 73 MB/s (26 MB) |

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
