# supacsv benchmarks

**`supacsv` is the fastest Python CSV/TSV library — 3.6×–10.3× faster parsing (crossing 1.6 GB/s), 5.4×–16.1× faster constant-memory streaming (crossing 1.9 GB/s), and 4.6×–109.7× faster encoding (up to 12.5 GB/s) on CPython, plus 3.0×–13.5× faster on Pyodide WebAssembly SIMD128 with zero dependencies.**

## Summary

Geometric-mean speedup ranges across all 6 core datasets (+ 1M-row streaming on CPython) for both the default top-level `supacsv` API and the `from supacsv import csv` stdlib drop-in (measured against Python's builtin `csv` module):

| Operation | CPython `3.15.2` | Pyodide `WASM` |
| --- | ---: | ---: |
| `parse` (`load` / `loads`) | **3.6×–10.3×** faster (127–1,651 MB/s) | **3.4×–8.5×** faster (63–318 MB/s) |
| `stream.parse` (`stream.load`) | **5.4×–16.1×** faster (126–1,958 MB/s) | **3.0×–7.8×** faster (59–289 MB/s) |
| `dumps` | **4.6×–109.7×** faster (2,517–12,464 MB/s) | **10.6×–13.3×** faster (191–735 MB/s) |
| `stream.dumps` | **7.2×–83.2×** faster (1,947–9,048 MB/s) | **10.8×–13.5×** faster (192–734 MB/s) |
| `csv.reader` | **2.8×** faster (`2.1×–3.4×`, 187–649 MB/s) | **1.8×** faster (`1.1×–2.5×`, 59–329 MB/s) |
| `csv.DictReader` | **3.3×** faster (`3.0×–4.0×`, 139–479 MB/s) | **2.2×** faster (`1.8×–2.5×`, 40–208 MB/s) |
| `csv.writer.writerows` | **15.9×** faster (`5.7×–50.3×`, 710–3,249 MB/s) | **5.7×** faster (`2.8×–9.8×`, 131–663 MB/s) |
| `csv.DictWriter.writerows` | **16.1×** faster (`4.2×–70.3×`, 436–2,673 MB/s) | **7.2×** faster (`4.0×–11.3×`, 92–508 MB/s) |

## Charts

![](../../assets/speed-vs-ram-cpython.svg)

![](../../assets/encode-speed-vs-ram-cpython.svg)

![](../../assets/speed-vs-ram-pyodide.svg)

![](../../assets/encode-speed-vs-ram-pyodide.svg)

## Methodology

- **Throughput & memory:** Throughput is measured sequentially with [`pyperf`](https://pyperf.readthedocs.io/) across isolated worker subprocesses with automatic loop calibration and warmup discarding; Peak RSS Δ (`ru_maxrss`) is measured in separate isolated subprocesses after a 2-row init warmup and before full-file execution so allocator arenas cannot skew memory readings.
- **Apples-to-apples row materialization:** `supacsv` uses its default top-level API (`supacsv.load`, `supacsv.stream.load`, `supacsv.dumps`, `supacsv.stream.dumps`, which auto-casts and strips UTF-8 BOMs), returning immutable `tuple` / `frozendict` rows; `stdlib csv` uses `reader` / `DictReader` / `writer` / `DictWriter`; `polars` and `pandas` materialize Python rows/dicts (`.rows()`, `.values.tolist()`, `.to_dicts()`, `.to_dict("records")`) for apples-to-apples comparison.
- **Pyodide measurements:** Built with `wasm32-unknown-emscripten` + `-C target-feature=+simd128` and executed in isolated `.pyodide-venv/bin/python` subprocesses (one per mode, dataset, and library) across the same 6 core datasets, comparing `supacsv` against stdlib `csv` and `pandas`.
- **Environment:** Apple M3 Max (`arm64`) · `CPython 3.15.2` & `Pyodide` (`wasm32-emscripten`, SIMD128) · `supacsv 0.1.0`, Python stdlib `csv`, `polars 2.2.0`, `pyarrow 26.0.1`, and `pandas 3.1.2`.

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

- [cpython.csv](cpython.csv) — whole-file parsing, streaming parsing, whole-file encoding (`dumps`), and streaming encoding (`stream.dumps`) across all 6 core datasets + 1M rows (median ms, MB/s, Peak RSS Δ)
- [pyodide.csv](pyodide.csv) — Pyodide WebAssembly SIMD128 `parse`, `stream.parse`, `dumps`, and `stream.dumps` across all 6 core datasets (median ms, MB/s, Peak RSS Δ)
