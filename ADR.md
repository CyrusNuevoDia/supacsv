# Architectural Decision Records (ADR)

Key design and performance decisions for `supacsv` (`1.0.0`, formerly `comma-separated-values` / `CSV.js`), including approaches we benchmarked and intentionally rejected.

---

## ADR-001: Omit `reuseRow` (shared mutable row object)

- **Status:** Accepted (rejected feature)
- **Context:** Streaming 1M–10M rows allocates millions of row objects. Reusing a single mutable pre-shaped row object across `CSV.stream` / `CSV.forEach` callbacks seemed like a natural way to cut GC pressure.
- **Evidence:** Microbenchmarked on 100k × 12-column rows in both Bun `1.4.5` (JSC) and Node `v26.14.0` (V8):
  - Mutating a long-lived row object triggered old-gen GC write barriers and ran **slower** than allocating fresh pre-shaped object literals (`262 µs` vs `55.2 µs` on Bun; `1.57 ms` vs `128.1 µs` on Node).
  - For callers that keep rows (`{ ...row }` / `[...row]`), defensive copying was `1.7×–3.1×` slower (`3.13 ms` / `5.66 ms` vs `1.84 ms`) and created a sharp footgun for `rows.push(row)`.
- **Decision:** Do not ship `reuseRow`. Rely on compiled monomorphic object-literal builders (`src/row-builder.ts`) and opt-in `layout: "columns"` / `columns` projection (`src/analytics.ts`) when callers want to eliminate row allocations.

---

## ADR-002: Reject categorical short-string interning on `Uint8Array`

- **Status:** Accepted (rejected optimization)
- **Context:** Low-cardinality string columns (`cut`/`color`/`clarity` in `diamonds.csv`, `Country` in `customers-100k.csv`) repeat the same short strings across rows. We tested a 512-slot FNV-1a ASCII byte-to-string interner per column with detached string storage (`>= 12` chars) to reduce retained heap and `SlicedString` parent pinning.
- **Evidence:**
  - Regressed `customers-100000.csv [wasm cast=true]` on Bun by `-61%` (`564.5 → 219.7 MB/s`) and `diamonds.csv [wasm cast=true]` on both Bun (`285 → 236 MB/s`) and Node (`178 → 167 MB/s`).
  - Produced `0 MB` retained heap savings on Node for `customers-100000.csv` (`60.2 → 60.2 MB`).
- **Decision:** Reverted. Keep direct `chunkStr.slice()` on ASCII chunks.

---

## ADR-003: Lazy 8 KB WASM SIMD128 crossover (`WASM_CROSSOVER_BYTES = 8192`)

- **Status:** Accepted
- **Context:** Compiling the 844-byte WASM SIMD128 kernel (`src/wasm-simd-bytes.ts`) and allocating its ~1.3 MB linear memory adds fixed overhead that hurts small buffers. Previously, buffers below the threshold fell back to the cell-by-cell `parseBytesJS` loop (`79 MB/s` Bun / `38 MB/s` Node on `iris.tsv`).
- **Decision:**
  - Set `WASM_CROSSOVER_BYTES = 8192` (`8 KB`) in `src/wasm-simd.ts`.
  - Route `Uint8Array`/`Buffer` inputs `< 8 KB` through a single `TextDecoder("utf-8").decode(bytes)` into `parseString` (`src/parser-bytes.ts`), skipping WASM compilation/allocation completely while speeding up `iris.tsv` (`3.8 KB`) to `306 MB/s` on Bun (`3.9×`) and `237 MB/s` on Node (`6.2×`).
  - Lazily compile and instantiate WASM on first `Uint8Array` input `>= 8 KB`. Keep `parseBytesJS` as the CSP/no-WASM fallback for large buffers.

---

## ADR-004: Separate monomorphic ASCII chunk parsers in `src/parser-bytes.ts`

- **Status:** Accepted
- **Context:** Routing quoted ASCII `cast: false` chunks (`diamonds.csv`, `customers-100k.csv`, `worldbank.csv`) through the general-purpose `parseChunkGeneral` loop caused a `2.5×–3×` JavaScriptCore FTL deopt in multi-schema runs (`diamonds.csv` dropped from `315 → 103 MB/s`, `customers-100k.csv` from `900 → 290 MB/s`).
- **Decision:**
  - Keep dedicated, small, monomorphic chunk parsers (`parseChunkUnquotedRawASCII`, `parseChunkUnquotedCastASCII`, `parseChunkQuotedRawASCII`, `parseChunkQuotedCastASCII`) separate from `parseChunkGeneral` and `parseChunkAnalytics`.
  - Make `createWASMUnquotedRawChunkReader` (`src/row-builder.ts`) break on quote events (`lk === 0 || lk === 3`) so `parseChunkQuotedRawASCII` can batch quote-free rows inside quoted files without leaving the fast path. This recovered the JSC deopt and pushed `10M` row streaming to `1.04 GB/s` on Bun and `648.5 MB/s` on Node.

---

## ADR-005: Per-64B-block non-ASCII bitmap in the WASM kernel

- **Status:** Accepted
- **Context:** Previously, a single non-ASCII byte anywhere in a 256 KB chunk dropped the entire chunk out of chunk-level string slicing into per-cell `TextDecoder.decode()` calls (`126 MB/s` Bun / `63 MB/s` Node on `airports.csv`).
- **Decision:** Add a 4096-byte `nonAsciiMap` (1 byte per 64-byte SIMD stride, offset `1310720` in existing WASM linear memory, +4 instructions/stride, 844 B total binary). On mixed UTF-8 chunks, decode the chunk once via `TextDecoder("latin1")` (exact 1:1 byte-to-UTF-16 index mapping), slice ASCII cells in O(1) when `isRangeASCII(nonAsciiMap, start, end)` is true, and call `TextDecoder("utf-8")` only on cells touching a non-ASCII 64-byte block.

---

## ADR-006: Zero-dependency browser subpath (`supacsv/client`) with 3 MB auto-offload

- **Status:** Accepted
- **Context:** Spawning an ephemeral Web Worker per call (as PapaParse does) adds `5–9 ms` of overhead on small uploads (`iris.csv`, `titanic.csv`), and files up to `2.6 MB` (`diamonds.csv`) parse inline in `17.7 ms` without dropping 60fps frames, while parsing `12–16 MB+` files on the main thread blocks 60fps UI frames (`66–716 ms` `rAF` stalls).
- **Decision:** Ship a zero-dependency `./client` subpath (`src/client.ts`, `src/client-worker.ts`) with `worker: "auto"` defaulting to a `3 MB` threshold:
  - Inputs `< 3 MB` parse inline on the main thread (`0.3–17.7 ms`, zero worker startup cost or `postMessage` clone overhead, `<= 16.7 ms` `rAF`).
  - Inputs `>= 3 MB` transfer `ArrayBuffer` zero-copy to a warm singleton module worker with `2,000`-row streaming batches (`16.7 ms` max `rAF`), `AbortSignal` cancellation, and a 10s idle teardown timer.

---

## ADR-007: Cap default parallelism at `OS cores - 1` across all runtimes

- **Status:** Accepted
- **Context:** Different parallel engines had drifted on their default worker budgets: Node/Bun parse (`ts/src/parallel/threads.ts`) and CPython's Rust thread pool (`py/rust/core/mod.rs`) capped `>= 12`-core machines at `floor(cpus * 3 / 4)`, browser parse (`ts/src/client/parse.ts`) used all `hardwareConcurrency` cores, and numeric columnar briefly used all `cpus` cores. Capping at `3/4` left throughput on the table on high-core machines, while saturating all `cpus` cores starved the main thread and OS scheduler (e.g., on a 16-core machine, `iot-numeric-dense.csv` columnar on Bun ran faster at 15 lanes than 16 lanes: `3,883.6 MB/s` vs `3,603.8 MB/s`, with lower RSS).
- **Decision:** Standardize the default automatic parallelism cap to `max(1, cpus - 1)` everywhere:
  - Node/Bun `worker_threads` parse, numeric columnar, and encode (`ts/src/parallel/threads.ts`)
  - Browser Web Worker parse and encode (`ts/src/client/parse.ts`, `ts/src/client/encode.ts`)
  - CPython native Rust thread pool (`py/rust/core/mod.rs`)
  - Always reserve at least 1 core for the main thread / OS event loop and compositor.

---

## ADR-008: Skip bare blank lines across tabular APIs

- **Status:** Accepted
- **Context:** Record-oriented parsers such as Python's stdlib `csv` emit `[]` for bare blank lines (`\n\n`, `\r\n\r\n`), whereas tabular loaders (Pandas, Polars, DuckDB, Go `encoding/csv`, Rust's `csv` crate) skip them so stray blank lines in exported CSVs do not become phantom headers, empty rows, or spurious column type demotions. Across `supacsv` TypeScript and Python, parsing and streaming already skipped bare blank lines, while delimiter auto-detection (`ts/src/parse/detect.ts`, `py/rust/core/detect.rs`), Node/Bun parallel header inspection (`ts/src/parallel/threads.ts`), and empty `layout: "columns"` results with explicit `header: [...]` still drifted on blank-line inputs.
- **Decision:** Standardize tabular-loader blank-line skipping across every `supacsv` tabular API (`parse`, `parseString`, `parseBytes`, `stream.parse`, parallel workers, browser Web Workers, and Python `loads`/`load`/`stream.*`), while preserving stdlib behavior in the drop-in `csv` module:
  - Skip bare blank lines (zero bytes/characters between line terminators — leading, middle, or trailing, across `\n`, `\r\n`, `\r`, and custom `newline`s) during parsing, streaming, parallel slicing, and delimiter auto-detection.
  - Preserve explicit empty cells (`,,`, `""`) and whitespace-only lines inside nonblank files (`"a,b\n   \n1,2"`); treat completely empty or whitespace-only inputs as empty results (`[]`, or `{}` / `{ col: empty }` for `layout: "columns"` with explicit headers).
  - Count physical records (quote-aware) in `skip`, then apply blank-line skipping uniformly.
  - Keep `from supacsv import csv` exempted (`preserve_empty=True`), emitting `[]` for bare blank lines to maintain byte-for-byte CPython stdlib parity.
