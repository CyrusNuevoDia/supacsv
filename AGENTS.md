# AGENTS.md

Operational guide for agents and maintainers working on `supacsv` (TypeScript in `ts/`, Python in `py/`).

## Quick commands

```bash
just check                                 # run full checks across both ts/ and py/
just build                                 # build both ts/ dist bundles and py/ wheel
just fmt / lint / test / benchmark         # run across both ts/ and py/
just ts <check|build|fmt|lint|test|run>    # scoped to ts/ (e.g. `just ts check`, `just ts run scripts/gen-wasm.ts`)
just py <check|build|fmt|lint|test|run>    # scoped to py/ (e.g. `just py check`, `just py run pytest`)
just benchmark [filter] [--lib a,b,c|all]  # run benchmarks sequentially across ts/ and py/ (defaults to --lib supacsv)
just ts benchmark [bun|node|chrome|all] [filter] [--lib a,b,c|all]
just py benchmark [filter] [--lib a,b,c|all]
```

Always use the mise-managed runtimes if multiple versions exist on `PATH` (`export PATH="$HOME/.local/share/mise/shims:$PATH"` — Bun, Node, Python, Rust). Run `just check` after every code change before claiming anything passes.

## Architecture map

### TypeScript (`ts/`)

- **Public entrypoints (`"sideEffects": false`)**
  - `"."` (`supacsv`) — async-by-default root with runtime conditional exports (`parse`, `stringify`, `bytes`, `stream.{parse,stringify,bytes}`, `detectDelimiter`, `detectNewline`, `terminatePool`, `StringColumn`, `BooleanColumn`, types):
    - `"workerd"` (`ts/src/async-inline.ts` -> `dist/workerd/index.mjs`) — inline async wrapper using static `.wasm` imports (no `node:worker_threads`).
    - `"browser"` (`ts/src/client/{index,pool,parse,stringify,bytes,stream,worker}.ts` -> `dist/browser.mjs`) — auto-routes `< 3 MB` inline on the main thread and offloads `>= 3 MB` `File`/`Blob`/`Uint8Array` payloads to a warm multi-worker pool with zero-copy `ArrayBuffer` transfers, `AbortSignal`, and 10s idle teardown.
    - `"import"` / `"require"` (`ts/src/index.ts` -> `ts/src/parallel/threads.ts` -> `dist/index.{mjs,cjs}`) — Node/Bun async auto-parallel engine scaling large inputs across `node:worker_threads`.
  - `"./sync"` (`ts/src/sync.ts`) — synchronous single-threaded core (`parse`, `parseBytes`, `parseString`, `stringify`, `bytes`, `stream.{parse,stringify,bytes}`, `detectDelimiter`, `detectNewline`, types) with zero worker/thread imports.
  - Granular sync subpaths: `ts/src/parse/index.ts` (`supacsv/parse`), `ts/src/stringify.ts` (`supacsv/stringify`), `ts/src/bytes.ts` (`supacsv/bytes`), `ts/src/stream.ts` (`supacsv/stream`).
- **Parsing & encoding engines**
  - `ts/src/parse/string.ts` — UTF-16 string parser with `indexOf` & short-field `charCodeAt` scanning, dedicated LF/CRLF quoted fast paths, and unrolled JIT chunk readers.
  - `ts/src/parse/bytes.ts` — `Uint8Array`/`Buffer` parser. Inputs `< WASM_CROSSOVER_BYTES` (`8192` B) skip WASM and decode once into `parseString`. Inputs `>= 8 KB` lazily instantiate the WASM SIMD128 kernel (`ts/src/parse/wasm-simd.ts` + `ts/src/parse/wasm-simd-bytes.ts`) with monomorphic fast paths and `parseBytesJS` as the CSP/no-WASM fallback.
  - `ts/src/parse/stream.ts` — sync & async `stream.parse` over `string`, `Uint8Array`, `Iterable`, `ReadableStream`, and `AsyncIterable` with quote-jumping string splitting and chunk-boundary WASM state handoff.
  - `ts/src/parse/row-builder.ts` — bounded 64-entry cache of compiled monomorphic row builders and whole-chunk/whole-row JIT readers, guarded against `__proto__` pollution and CSP `new Function` restrictions.
  - `ts/src/parse/analytics.ts` — `columns` projection (discards unrequested columns on the fly) and `layout: "columns"` unboxed `Float64Array` columnar collector.
  - `ts/src/parse/{cast,detect,skip}.ts`, `ts/src/stringify.ts`, `ts/src/types.ts` — autocasting, quote-aware delimiter/newline detection, quote-aware skip, RFC 4180 stringifier/sessions, and shared types.

### Python (`py/`)

Zero-dependency Rust SIMD CSV/TSV engine for Python (`CPython 3.10–3.15`, including free-threaded `3.14t` and `3.15t` with `#[pymodule(gil_used = false)]`, managed with `uv` and built with `maturin`).

- **Python surface (`py/src/supacsv/`)**
  - `py/src/supacsv/__init__.py` — opinionated, `json`-inspired top-level API (`load`, `loads`, `dump`, `dumps`, `stream`, `detect_delimiter`, `detect_newline`, `csv`). Top-level `supacsv` does not re-export stdlib `csv` names; `from supacsv import csv` is the sole stdlib drop-in replacement.
  - `py/src/supacsv/api.py` & `py/src/supacsv/stream.py` — high-level functional & streaming API (`header=True`, `cast=True`, `layout="rows"|"columns"`, `columns`, `skip`, `limit`, auto-detect `delimiter`/`newline`). Opinionated return types: `frozendict` (native PEP 814 on 3.15+, optional `supacsv[compat]` `frozendict` on `<3.15`, fallback `dict`) for `header=True`, `tuple` for `header=False`, and packed `array.array('q'|'d')` + `tuple` for `layout="columns"`.
  - `py/src/supacsv/csv.py` — strict stdlib `csv` drop-in (`reader`, `writer`, `DictReader`, `DictWriter`, `Sniffer`, dialects, `field_size_limit`, `Error`, `QUOTE_*`) wired to the native `_core` extension.
  - `py/src/supacsv/_core.pyi` — strict type stubs for `mypy --strict` and `pyright`.
- **Native Rust extension (`py/rust/`)**
  - `py/rust/lib.rs` — PyO3 module entrypoint (`supacsv._core`, `#[pymodule(gil_used = false)]`). Only crate dependencies: `itoa`, `memchr`, `pyo3`.
  - `py/rust/core/` — SIMD CSV scanner, autocaster, delimiter/newline detector, quote-aware row skipper, and encoder helpers.
  - `py/rust/py_parse.rs` + `py/rust/py_parse/` — parallel & SIMD row/columnar parser (`parse_bytes`, `parse_str`, `parse_path`) with `frozendict`/`tuple`/packed `array.array` builders.
  - `py/rust/py_encode.rs` & `py/rust/py_stream.rs` — native `dumps`/`dump` encoder (`stringify_py`, `bytes_py`, `encode_batch_py`) and thread-safe streaming reader (`StreamReader`, `AsyncStreamFeed`).
  - `py/rust/py_csv_reader.rs` + `py/rust/py_csv_reader/`, `py/rust/py_csv_dict.rs`, `py/rust/py_writer.rs` + `py/rust/py_writer/` — strict stdlib `csv` drop-in reader, `DictReader`, `writer`, and `DictWriter`.
  - `py/rust/py_util.rs` — CPython compact-ASCII string construction and FFI helpers.

## Non-negotiable invariants

1. **Zero runtime dependencies:** Neither `ts/src/` nor `py/src/` may import third-party runtime packages (`py/pyproject.toml` `dependencies = []`; `py/Cargo.toml` stays minimal with `itoa`, `memchr`, `pyo3`). Benchmark/test packages stay in dev/bench groups.
2. **TypeScript v1.0 API contract:** Pure functional exports (`parse`, `stringify`, `bytes`, `stream.{parse,stringify,bytes}`) with `delimiter`/`newline` options, `header: true, cast: true` parse defaults, and `header: true` default for object/columnar stringify (`false` for arrays). All test suites in `ts/tests/` must pass.
3. **Python stdlib `csv` drop-in parity:** `from supacsv import csv` must match CPython's `csv` module byte-for-byte across CPython 3.10–3.15 and free-threaded `3.14t`/`3.15t` (dialect rules, quoting, `field_size_limit`, file cursor position, reentrant callbacks, error types).
4. **Intelligent defaults & opinionated APIs:** Outside strict stdlib drop-in parity (`supacsv.csv`), pick the single fastest idiomatic return shape instead of exposing redundant container toggles. In Python, `supacsv.load`/`loads`/`stream.*` always return `frozendict` (native 3.15+ / optional `supacsv[compat]` on `<3.15` / `dict` fallback) for `header=True`, `tuple` for `header=False`, and packed `array.array` + `tuple` for `layout="columns"` — no `frozen` or `packed` knobs. In TypeScript, neither `supacsv` nor `supacsv/sync` exposes a `packed` knob: `supacsv/sync` `layout: "columns"` returns `Float64Array` + plain arrays, and async root `supacsv` `layout: "columns"` always returns packed `Float64Array` / `StringColumn` / `BooleanColumn`.
5. **Cross-engine parity (TS):** String, WASM SIMD128, JS byte fallback, sync/async `stream.parse`, browser worker, and Node/Bun `worker_threads` paths must produce byte-for-byte identical outputs (verified by seeded fuzz tests in `ts/tests/parity.test.ts` and `ts/tests/stream.test.ts`).
6. **Never edit generated WASM artifacts by hand:** Modify `ts/scripts/gen-wasm.ts` and run `just ts run scripts/gen-wasm.ts` to regenerate `ts/src/parse/wasm-simd-bytes.ts` and `ts/src/parse/scanner.wasm`.

See [ADR.md](ADR.md) for architectural decisions and rejected optimizations.

## Performance & engine gotchas

- **Avoid megamorphic hot loops in JSC (Bun):** Keep ASCII quoted/unquoted raw/cast chunk parsers as small, monomorphic functions in `ts/src/parse/bytes.ts` (see ADR-004).
- **Keep `wasmRawReader` quote-safe:** `createWASMUnquotedRawChunkReader` in `ts/src/parse/row-builder.ts` must break on quote events (`lk === 0 || lk === 3`) so it can safely batch quote-free rows inside quoted files.
- **Keep WASM lazy below 8 KB:** `WASM_CROSSOVER_BYTES = 8192` in `ts/src/parse/wasm-simd.ts` ensures small buffers never compile the module or allocate its ~1.3 MB linear memory (see ADR-003).
- **Cap default parallelism at `OS cores - 1`:** Keep automatic worker/thread counts capped at `max(1, cpus - 1)` across Node/Bun `worker_threads` (`ts/src/parallel/threads.ts`), browser Web Workers (`ts/src/client/{parse,encode}.ts`), and the CPython Rust pool (`py/rust/core/mod.rs`) so the main thread and OS retain headroom (see [ADR-007](ADR.md#adr-007-cap-default-parallelism-at-os-cores---1-across-all-runtimes)).
- **Preserve CPython file cursor semantics:** Never read ahead from `f.buffer` on `TextIOWrapper` in `py/rust/py_csv_reader`, as early exit or errors must leave the Python file cursor at the exact stdlib position.

## Benchmarking & chart workflow

- **Do not run CPU benchmarks in parallel** — run Bun, Node, Chrome, and CPython benchmarks sequentially so runs don't contend for CPU.
- **Script & result layout (mirrored across `ts/` and `py/`):**
  - Shared dataset generator lives at `datasets/prepare.ts` (writing `datasets/*.csv` and `datasets/*.tsv`). Benchmark scripts live in `ts/scripts/benchmark/` (`speed.ts`, `ram.ts`, `browser.ts`, `export-csv.ts`, `charts.ts`) and `py/scripts/benchmark/` (`cases.py`, `speed.py`, `ram.py`, `export_csv.py`, `charts.py`).
  - Published results and docs live in `ts/benchmarks/{bun,node,chrome}.csv`, `ts/benchmarks/README.md`, `py/benchmarks/cpython.csv`, and `py/benchmarks/README.md`.
- **Competitor quirks in `ts/scripts/benchmark/speed.ts`:**
  - `csv-parser@3.2.1` mutates input `Buffer`s in-place when unescaping `""` — always pass `Buffer.from(input)` copies.
  - `neat-csv@7.0.0` silently drops rows in Bun if given `Readable.from([bytes], { objectMode: false })` — pass `Readable.from([Buffer.from(bytes)])`.
- **Timing & RAM methodology:**
  - TS throughput uses `mitata` (`ts/scripts/benchmark/speed.ts`); CPython throughput uses `pyperf` (`py/scripts/benchmark/speed.py`).
  - RAM probes (`ts/scripts/benchmark/ram.ts`, `py/scripts/benchmark/ram.py`) record `baseMem` / `base_rss` after a tiny 2-row init warmup and *before* full-file execution, otherwise allocator arenas inflate `baseMem` and under-report Peak RSS Δ.
- **Static SVG charts (`ts/scripts/benchmark/charts.ts`, `py/scripts/benchmark/charts.py`):**
  - Emits `assets/{speed,encode-speed}-vs-ram-{bun,node,chrome,cpython}.svg`.
  - Visual rules: single blue diamond (`#2563EB`) for `supacsv` labeled directly in each panel with no top-right legend; gray dots for all other libraries; inverted linear Y-axis (`Peak RSS Δ (MB) · leaner →`, `0` at top so top-right = faster & leaner).
  - Always rasterize (`qlmanage -t -s 1600`) and visually inspect regenerated SVGs for label collisions before committing.
- **Docs & labels:** Keep `README.md` concise; put geometric-mean summaries, methodology, and raw CSV links in `ts/benchmarks/README.md` and `py/benchmarks/README.md`. In benchmark summaries, state aggregate speedup and throughput ranges (`X×–Y× faster (A–B MB/s)`) without separately calling out built-in modules or individual libraries, and always use `MB` / `MB/s` (never `MiB` / `MiB/s`).
