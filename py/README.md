# supacsv

**`supacsv` is the fastest drop-in replacement for Python's built-in `csv` module — up to 2.9× faster reading, 2.8× faster constant-memory streaming, and 45.1× faster writing than stdlib `csv` (crossing 4.2 GB/s) with zero dependencies.**

A zero-dependency Rust SIMD extension for CPython 3.10–3.14 that matches Python's standard library `csv` module byte-for-byte — including dialects, quoting modes, `field_size_limit()`, error types, and exact text file cursor semantics.

## Benchmarks

![](../assets/speed-vs-ram-cpython.svg)

| Operation | CPython `3.14.10` |
| --- | ---: |
| Parsing | **1.5×–2.9×** faster (76–160 MB/s) |
| Streaming | **2.0×–2.8×** faster (221–331 MB/s, <1 MB RSS) |
| Encoding | **2.4×–71.1×** faster (2,252–4,267 MB/s) |

See [benchmarks/README.md](benchmarks/README.md) for reading and writing charts, `pyperf` methodology, and raw results ([cpython.csv](benchmarks/cpython.csv)).

## Installation

```bash
pip install supacsv
# or
uv add supacsv
```

## Quickstart

Swap one import line:

```python
import supacsv as csv
# or:
# from supacsv import csv

# Read rows as list[str]
with open("data.csv", encoding="utf-8", newline="") as f:
    for row in csv.reader(f):
        ...

# Read rows as dict[str, str]
with open("data.csv", encoding="utf-8", newline="") as f:
    for row in csv.DictReader(f):
        ...

# Write rows or dicts
with open("out.csv", "w", encoding="utf-8", newline="") as f:
    writer = csv.writer(f)
    writer.writerows(rows)

with open("out_dicts.csv", "w", encoding="utf-8", newline="") as f:
    writer = csv.DictWriter(f, fieldnames=["id", "name"])
    writer.writeheader()
    writer.writerows(records)
```

## API and stdlib parity

`supacsv` exports the full stdlib `csv` surface at the top level and via `supacsv.csv`:

- **Readers and writers:** `reader`, `DictReader`, `writer`, `DictWriter`
- **Dialects:** `Dialect`, `excel`, `excel_tab`, `unix_dialect`, `register_dialect`, `unregister_dialect`, `get_dialect`, `list_dialects`, `Sniffer`
- **Constants and controls:** `QUOTE_MINIMAL`, `QUOTE_ALL`, `QUOTE_NONNUMERIC`, `QUOTE_NONE`, `QUOTE_STRINGS`, `QUOTE_NOTNULL`, `field_size_limit`, `Error`

Behavior matches CPython's `csv` module across Python 3.10–3.14:

- **Exact file cursors:** Early exits and parse errors leave `TextIOWrapper` at the exact stdlib position.
- **Live limits and callbacks:** `field_size_limit()` changes take effect immediately, and custom sinks, dialects, and reentrant callbacks follow stdlib semantics.
- **Zero runtime dependencies:** Ships as a self-contained native extension with no Python runtime dependencies.

## Development

Run from the repository root with [`just`](https://github.com/casey/just):

```bash
just py check               # rebuild extension, cargo test, clippy, ruff, mypy, pyright, pytest
just py build               # build wheel and sdist via uv/maturin
just py test                # run Rust unit tests and pytest
just py lint                # run ruff, mypy, pyright, and clippy
just py benchmark           # run sequential pyperf + isolated RSS suite
```
