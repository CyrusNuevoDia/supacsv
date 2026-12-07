# supacsv

**Fast, zero-dependency, SIMD-accelerated RFC 4180 CSV/TSV libraries for JavaScript/TypeScript and Python.**

- **JavaScript & TypeScript ([`ts/`](ts/README.md)):** 2.8×–21.2× faster parsing, crossing 1.9 GB/s on Bun and holding 60fps in Chrome with inline WebAssembly SIMD128 and Web Workers.
- **Python ([`py/`](py/README.md)):** Opinionated `json`-inspired API (`load`, `loads`, `dump`, `dumps`, `stream`, columnar `array.array`) plus a byte-for-byte stdlib `csv` drop-in (`from supacsv import csv`) — 2.8×–6.1× faster parsing (crossing 1.1 GB/s), 2.8×–6.5× faster constant-memory streaming, and 3.2×–101.1× faster encoding (up to 11.5 GB/s) powered by a native Rust SIMD extension for Python `3.10–3.15` and free-threaded `3.14t`/`3.15t`.

## Packages

| Package | Directory | Install | Engine | Docs & Benchmarks |
| --- | --- | --- | --- | --- |
| **JavaScript / TypeScript** | [`ts/`](ts/) | `npm install supacsv` / `bun add supacsv` | JS + inline WASM SIMD128 + Web Workers | [README](ts/README.md) · [Benchmarks](ts/benchmarks/README.md) |
| **Python** | [`py/`](py/) | `pip install supacsv` / `uv add supacsv` | Native Rust SIMD (`pyo3`) · Python 3.10–3.15 (`3.14t`/`3.15t`) | [README](py/README.md) · [Benchmarks](py/benchmarks/README.md) |

## Benchmarks

Geometric-mean speedup ranges of `supacsv` over every benchmarked library across each runtime:

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` | CPython `3.15.2` |
| --- | ---: | ---: | ---: | ---: |
| Parsing | **2.8×–21.2×** faster | **2.7×–20.2×** faster | **2.9×–16.9×** faster | **2.8×–6.1×** faster |
| Streaming | **2.5×–40.4×** faster | **4.3×–41.8×** faster | — | **2.8×–6.5×** faster |
| Encoding | **3.0×–8.2×** faster | **2.1×–5.7×** faster | **4.0×–11.1×** faster | **3.2×–101.1×** faster |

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
just py check               # cargo test, clippy, ruff, ty, pyright, and pytest
just ts benchmark bun       # run Bun throughput + RAM benchmarks
just py benchmark           # run CPython pyperf + RAM benchmarks
```

## License

MIT — see [LICENSE](LICENSE).
