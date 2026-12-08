# supacsv

**Fast, zero-dependency, SIMD-accelerated RFC 4180 CSV/TSV libraries for JavaScript/TypeScript and Python.**

**[Live Browser Demo & Benchmarks →](https://cyrusnuevodia.github.io/supacsv/)**

- **JavaScript & TypeScript ([`ts/`](ts/README.md)):** 2.5×–19.5× faster parsing, 1.2×–19.2× faster streaming, and 3.9×–13.3× faster UTF-8 byte encoding (`bytes` / `stream.bytes`), crossing 1.3 GB/s on Bun and holding 60fps in Chrome with inline WebAssembly SIMD128 and Web Workers.
- **Python ([`py/`](py/README.md)):** Opinionated `json`-inspired API (`load`, `loads`, `dump`, `dumps`, `stream`, columnar `array.array`) plus a byte-for-byte stdlib `csv` drop-in (`from supacsv import csv`) — 3.6×–10.3× faster parsing (crossing 1.6 GB/s), 5.4×–16.1× faster constant-memory streaming (crossing 1.9 GB/s), and 4.6×–109.7× faster encoding (up to 12.5 GB/s) on CPython `3.10–3.15` (`3.14t`/`3.15t`) plus 3.0×–13.5× faster on Pyodide WebAssembly SIMD128.

## Packages

| Package | Directory | Install | Engine | Docs & Benchmarks |
| --- | --- | --- | --- | --- |
| **JavaScript / TypeScript** | [`ts/`](ts/) | `npm install supacsv` / `bun add supacsv` | JS + inline WASM SIMD128 + Web Workers | [README](ts/README.md) · [Benchmarks](ts/benchmarks/README.md) |
| **Python** | [`py/`](py/) | `pip install supacsv` / `uv add supacsv` | Native Rust SIMD (`pyo3`) · Python 3.10–3.15 (`3.14t`/`3.15t`) | [README](py/README.md) · [Benchmarks](py/benchmarks/README.md) |

## Benchmarks

Geometric-mean speedup ranges of `supacsv` over every benchmarked library across each runtime:

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` | Workerd `2026-12` | CPython `3.15.2` | Pyodide `WASM` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `parse` | **2.5×–19.5×** faster | **2.7×–16.8×** faster | **2.9×–16.8×** faster | **2.6×–8.5×** faster | **3.6×–10.3×** faster | **3.4×–8.5×** faster |
| `stream.parse` | **1.2×–14.8×** faster | **2.1×–17.6×** faster | **4.1×–19.2×** faster | **1.9×–9.4×** faster | **5.4×–16.1×** faster | **3.0×–7.8×** faster |
| `bytes` / `dumps` | **4.4×–11.2×** faster | **3.9×–10.7×** faster | **4.5×–12.6×** faster | **1.1×–3.7×** faster | **4.6×–109.7×** faster | **10.6×–13.3×** faster |
| `stream.bytes` / `stream.dumps` | **4.8×–12.8×** faster | **4.4×–10.7×** faster | **5.2×–13.3×** faster | **1.1×–11.6×** faster | **7.2×–83.2×** faster | **10.8×–13.5×** faster |

See [ts/benchmarks/README.md](ts/benchmarks/README.md) for Bun, Node, Chrome, and Workerd charts and raw CSVs, and [py/benchmarks/README.md](py/benchmarks/README.md) for CPython and Pyodide charts and raw CSVs.

## Quickstart

**TypeScript / JavaScript**

```ts
import * as CSV from "supacsv";

// Async by default — auto-routes across worker_threads (Node/Bun) or Web Workers (browser)
const rows = await CSV.parse("id,name,score\r\n1,Ada,98.5\r\n");
// -> [{ id: 1, name: "Ada", score: 98.5 }]

const text = await CSV.stringify(rows);

// Or synchronous single-threaded core:
import { parse, stringify } from "supacsv/sync";
const syncRows = parse("id,name,score\r\n1,Ada,98.5\r\n");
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
