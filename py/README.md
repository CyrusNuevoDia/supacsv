# supacsv

**Fast, zero-dependency, Rust SIMD-accelerated RFC 4180 CSV/TSV parser, encoder, and stdlib `csv` drop-in for Python — 3.6×–10.3× faster parsing (crossing 1.6 GB/s), 5.4×–16.1× faster constant-memory streaming (crossing 1.9 GB/s), and 4.6×–109.7× faster encoding (up to 12.5 GB/s) on CPython, plus 3.0×–13.5× faster on Pyodide WebAssembly SIMD128.**

Built for CPython `3.10–3.15`, including free-threaded `3.14t` and `3.15t` (`gil_used = false`). Ships an opinionated, `json`-inspired top-level API (`load`, `loads`, `dump`, `dumps`, `stream`) alongside a byte-for-byte stdlib `csv` drop-in (`from supacsv import csv`).

## Benchmarks

![](../assets/speed-vs-ram-cpython.svg)

| Operation | CPython `3.15.2` | Pyodide `WASM` |
| --- | ---: | ---: |
| `parse` (`load` / `loads`) | **3.6×–10.3×** faster (127–1,651 MB/s) | **3.4×–8.5×** faster (63–318 MB/s) |
| `stream.parse` (`stream.load`) | **5.4×–16.1×** faster (126–1,958 MB/s) | **3.0×–7.8×** faster (59–289 MB/s) |
| `dumps` | **4.6×–109.7×** faster (2,517–12,464 MB/s) | **10.6×–13.3×** faster (191–735 MB/s) |
| `stream.dumps` | **7.2×–83.2×** faster (1,947–9,048 MB/s) | **10.8×–13.5×** faster (192–734 MB/s) |

See [benchmarks/README.md](benchmarks/README.md) for CPython and Pyodide charts, `pyperf` methodology, and raw results ([cpython.csv](benchmarks/cpython.csv), [pyodide.csv](benchmarks/pyodide.csv)).

## Installation

```bash
pip install supacsv
# or
uv add supacsv

# Optional: immutable frozendict rows on Python <3.15 (native on 3.15+)
pip install "supacsv[compat]"
```

## Quickstart

### Top-level API (`supacsv`)

`supacsv` defaults to `header=True` and `cast=True` with quote-aware delimiter and newline autodetection:

```python
import supacsv

# Parse from str, bytes, path, or file-like object
rows = supacsv.loads("id,name,score\r\n1,Ada,98.5\r\n")
# -> [frozendict({'id': 1, 'name': 'Ada', 'score': 98.5})]  (dict on <3.15 without [compat])

rows = supacsv.load("data.csv")

# Pass header=False for tuples
matrix = supacsv.loads("1,2\n3,4\n", header=False)
# -> [(1, 2), (3, 4)]

# Columnar layout: packed array.array('q' | 'd') for numeric columns, tuples for strings
cols = supacsv.load("data.csv", layout="columns", columns=["id", "score"])
# -> {'id': array('q', [1, ...]), 'score': array('d', [98.5, ...])}

# Constant-memory streaming parse & encode
for row in supacsv.stream.load("large.csv"):
    ...

for row in supacsv.stream.loads(chunks):
    ...

# Serialize to str, file-like object, or path
text = supacsv.dumps(rows)
supacsv.dump(rows, "out.csv")
supacsv.stream.dump(rows, "large_out.csv")
for chunk in supacsv.stream.dumps(rows):
    ...
```

### Stdlib `csv` drop-in (`from supacsv import csv`)

For existing code that expects exact CPython `csv` behavior, import the drop-in module:

```python
from supacsv import csv

with open("data.csv", encoding="utf-8", newline="") as f:
    for row in csv.reader(f):
        ...

with open("data.csv", encoding="utf-8", newline="") as f:
    for row in csv.DictReader(f):
        ...

with open("out.csv", "w", encoding="utf-8", newline="") as f:
    writer = csv.writer(f)
    writer.writerows(rows)

with open("out_dicts.csv", "w", encoding="utf-8", newline="") as f:
    writer = csv.DictWriter(f, fieldnames=["id", "name"])
    writer.writeheader()
    writer.writerows(records)
```

## API

### Top-level (`import supacsv`)

- **Whole-input:** `load(fp_or_path, ...)`, `loads(data, ...)`, `dump(data, fp_or_path, ...)`, `dumps(data, ...)`
- **Streaming:** `stream.load(fp_or_path, ...)`, `stream.loads(data_or_chunks, ...)`, `stream.dump(rows, fp_or_path, ...)`, `stream.dumps(rows, ...)`
- **Detection:** `detect_delimiter(data)`, `detect_newline(data)`
- **Options:** `header` (default `True`), `cast` (default `True` — `bool`, callable, sequence, or column mapping), `layout` (`"rows"` | `"columns"`), `columns`, `skip`, `limit`, `delimiter`, `newline`
- **Return shapes:**
  - `header=True`: `frozendict` (native PEP 814 on Python 3.15+, `frozendict` package via `supacsv[compat]` on `<3.15`, or `dict` fallback)
  - `header=False`: `tuple` per row
  - `layout="columns"`: `dict[str, array.array | tuple]` with packed `array.array('q')` / `array.array('d')` for numeric columns

### Stdlib parity (`from supacsv import csv`)

Matches CPython's `csv` module byte-for-byte across Python `3.10–3.15` and free-threaded `3.14t`/`3.15t`:

- **Readers and writers:** `reader`, `DictReader`, `writer`, `DictWriter`
- **Dialects:** `Dialect`, `excel`, `excel_tab`, `unix_dialect`, `register_dialect`, `unregister_dialect`, `get_dialect`, `list_dialects`, `Sniffer`
- **Constants and controls:** `QUOTE_MINIMAL`, `QUOTE_ALL`, `QUOTE_NONNUMERIC`, `QUOTE_NONE`, `QUOTE_STRINGS`, `QUOTE_NOTNULL`, `field_size_limit`, `Error`
- **Exact semantics:** Early exits and parse errors leave `TextIOWrapper` at the exact stdlib file cursor position; `field_size_limit()` changes take effect immediately; zero runtime dependencies.

## Development

Run from the repository root with [`just`](https://github.com/casey/just):

```bash
just py check               # rebuild extension, cargo test, clippy, ruff, ty, pyright, pytest
just py build               # build wheel and sdist via uv/maturin
just py test                # run Rust unit tests and pytest
just py lint                # run ruff, ty, pyright, and clippy
just py benchmark           # run sequential pyperf + isolated RSS suite
```
