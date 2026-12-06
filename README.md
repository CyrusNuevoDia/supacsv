# supacsv

**Fast, zero-dependency, SIMD-accelerated RFC 4180 CSV/TSV libraries for JavaScript/TypeScript and Python.**

- **JavaScript & TypeScript ([`ts/`](ts/README.md)):** Up to 33× faster parsing, crossing 1.6 GB/s on Bun and holding 60fps in Chrome with inline WebAssembly SIMD128 and Web Workers.
- **Python ([`py/`](py/README.md)):** Opinionated `json`-inspired API (`load`, `loads`, `dump`, `dumps`, `stream`, columnar `array.array`) plus a byte-for-byte stdlib `csv` drop-in (`from supacsv import csv`) — up to 2.9× faster reading, 2.8× faster constant-memory streaming, and 47.8× faster writing (crossing 4.3 GB/s) powered by a native Rust SIMD extension for Python `3.10–3.15` and free-threaded `3.14t`/`3.15t`.

## Packages

| Package | Directory | Install | Engine | Docs & Benchmarks |
| --- | --- | --- | --- | --- |
| **JavaScript / TypeScript** | [`ts/`](ts/) | `npm install supacsv` / `bun add supacsv` | JS + inline WASM SIMD128 + Web Workers | [README](ts/README.md) · [Benchmarks](ts/benchmarks/README.md) |
| **Python** | [`py/`](py/) | `pip install supacsv` / `uv add supacsv` | Native Rust SIMD (`pyo3`) · Python 3.10–3.15 (`3.14t`/`3.15t`) | [README](py/README.md) · [Benchmarks](py/benchmarks/README.md) |

## Benchmarks

Geometric-mean speedup ranges of `supacsv` over every benchmarked library across each runtime:

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` | CPython `3.14.10` |
| --- | ---: | ---: | ---: | ---: |
| Parsing | **5.8×–33.0×** faster | **2.9×–22.4×** faster | **2.2×–10.9×** faster | **1.5×–2.9×** faster |
| Streaming | **4.6×–62.4×** faster | **5.2×–42.5×** faster | **5.5×–25.8×** faster | **1.9×–4.4×** faster |
| Encoding | **5.4×–20.3×** faster | **3.6×–15.0×** faster | **2.7×–9.1×** faster | **1.7×–65.8×** faster |

See [ts/benchmarks/README.md](ts/benchmarks/README.md) for Bun, Node, and Chrome charts and raw CSVs, and [py/benchmarks/README.md](py/benchmarks/README.md) for CPython charts and raw CSVs.

## Quickstart

**TypeScript / JavaScript**

```ts
import * as CSV from "supacsv";

const rows = CSV.parse("id,name,score\r\n1,Ada,98.5\r\n");
// -> [{ id: 1, name: "Ada", score: 98.5 }]

const text = CSV.stringify(rows);
```

**Python**

```python
import supacsv

rows = supacsv.loads("id,name,score\r\n1,Ada,98.5\r\n")
# -> [frozendict({'id': 1, 'name': 'Ada', 'score': 98.5})]  (dict on <3.15 without supacsv[compat])

cols = supacsv.load("data.csv", layout="columns")  # packed array.array + tuples
text = supacsv.dumps(rows)

# Constant-memory streaming
for row in supacsv.stream.load("large.csv"):
    ...

# Or strict stdlib csv drop-in:
from supacsv import csv

with open("data.csv", encoding="utf-8", newline="") as f:
    rows = list(csv.DictReader(f))
```

## Development

Use [`just`](https://github.com/casey/just) from the repository root — every command works across both packages or scoped to `ts` or `py`:

```bash
just check                  # run all checks across ts/ and py/
just build                  # build ts/ bundles and py/ wheel
just test                   # run all tests across ts/ and py/
just ts check               # typecheck, build, and test ts/
just py check               # cargo test, clippy, ruff, mypy, pyright, and pytest
just ts benchmark bun       # run Bun throughput + RAM benchmarks
just py benchmark           # run CPython pyperf + RAM benchmarks
```

## License

MIT — see [LICENSE](LICENSE).
