# supacsv

**`supacsv` is the fastest CSV/TSV library for JavaScript — 2.5×–19.5× faster parsing, 1.2×–19.2× faster streaming, and 3.9×–13.3× faster UTF-8 byte encoding, crossing 1.3 GB/s on Bun and holding 60fps in Chrome with zero dependencies.**

Zero dependencies, RFC 4180 CSV/TSV parsing, sync and async streaming, stringifying and byte encoding, and inline WebAssembly SIMD128 acceleration for `Uint8Array` and `Buffer` inputs. Tree-shakeable functional exports (`"sideEffects": false`) across Node, Bun, Deno, browsers, and edge runtimes.

## Benchmarks

![](../assets/speed-vs-ram-bun.svg)

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` | Workerd `2026-12` |
| --- | ---: | ---: | ---: | ---: |
| `parse` | **2.5×–19.5×** faster | **2.7×–16.8×** faster | **2.9×–16.8×** faster | **2.6×–8.5×** faster |
| `stream.parse` | **1.2×–14.8×** faster | **2.1×–17.6×** faster | **4.1×–19.2×** faster | **1.9×–9.4×** faster |
| `bytes` | **4.4×–11.2×** faster | **3.9×–10.7×** faster | **4.5×–12.6×** faster | **1.1×–3.7×** faster |
| `stream.bytes` | **4.8×–12.8×** faster | **4.4×–10.7×** faster | **5.2×–13.3×** faster | **1.1×–11.6×** faster |

See [benchmarks/README.md](benchmarks/README.md) for charts, methodology, and raw results across Bun `1.4.5`, Node `v26.14.0`, Headless Chrome `158`, and Cloudflare `workerd` ([bun.csv](benchmarks/bun.csv), [node.csv](benchmarks/node.csv), [chrome.csv](benchmarks/chrome.csv), [workerd.csv](benchmarks/workerd.csv)).

## Installation

```bash
npm install supacsv
# or
bun add supacsv
```

## Quickstart

`supacsv` is **async by default** across every runtime: small inputs run inline with zero worker overhead, while large inputs automatically scale across `worker_threads` on Node/Bun or Web Workers in the browser (and inline static WASM on Cloudflare Workers / `workerd`).

```ts
import * as CSV from "supacsv";
// Or tree-shakeable named imports:
// import { parse, stringify, bytes, stream, terminatePool } from "supacsv";

// Parse strings, Uint8Array, Buffer, File/Blob (browser), or file paths (Node/Bun)
// Defaults: header: true, cast: true
const rows = await CSV.parse("year,age,people\r\n1850,20,1017281\r\n");
// -> [{ year: 1850, age: 20, people: 1017281 }]

// Pass header: false for array-of-arrays
const matrix = await CSV.parse("1,2\n3,4\n", { header: false });
// -> [[1, 2], [3, 4]]

// Async streaming over ReadableStream, File/Blob, Bun.file().stream(), fetch().body, or fs.createReadStream
for await (const row of CSV.stream.parse(fileStream)) {
  console.log(row);
}

// Callback mode skips per-row Promise/iterator overhead on multi-GB files
await CSV.stream.parse(fileStream, { cast: false }, (row, index) => {
  // process row in O(1) memory
});

// Project specific columns or parse into packed TypedArray / StringColumn / BooleanColumn columns
const subset = await CSV.parse(csvBytes, { columns: ["id", "amount"] });
const cols = await CSV.parse(csvBytes, { layout: "columns" });
// -> { id: Float64Array, amount: Float64Array, ... }

// Stringify to string or UTF-8 Uint8Array (defaults: header: true for objects/columnar, false for arrays)
const csvText = await CSV.stringify(rows);
const csvBuf = await CSV.bytes(rows);

// Stream-encode large datasets into Uint8Array chunks (zero-copy worker transfer on large inputs)
for await (const chunk of CSV.stream.bytes(rows)) {
  // write chunk
}
```

### Synchronous core (`supacsv/sync`)

When you want zero-Promise, single-threaded execution (or granular tree-shakeable sync subpaths):

```ts
import * as CSV from "supacsv/sync";

const rows = CSV.parse("year,age,people\r\n1850,20,1017281\r\n");
const csvText = CSV.stringify(rows);
const csvBuf = CSV.bytes(rows);

for (const row of CSV.stream.parse(csvText)) {
  if (row.age > 30) break;
}
```

### Browser 60fps File Uploads & Downloads

In browser bundlers, `"supacsv"` automatically resolves to the browser build. Files under `3 MB` parse inline on the main thread; larger inputs offload to a warm multi-worker `File.slice()` pool. `stream.bytes()` transfers zero-copy `Uint8Array` chunks from workers so building a download `Blob` avoids materializing a giant JS string or dropping 60fps frames:

```ts
import * as CSV from "supacsv";

const rows = await CSV.parse(file); // worker: "auto" (3 MB threshold)

for await (const row of CSV.stream.parse(file, { signal: controller.signal })) {
  // streams 2,000-row batches without blocking 60fps UI frames
}

const chunks = await Array.fromAsync(
  CSV.stream.bytes(rows, {
    onProgress: ({ completedRows, totalRows, encodedBytes, ratio }) => {
      // smooth 60fps progress updates as workers finish chunks
    },
  })
);
const blob = new Blob(chunks, { type: "text/csv;charset=utf-8" });
const url = URL.createObjectURL(blob); // ready for <a download="export.csv">
```

### WebGPU Columnar Acceleration (`supacsv/webgpu`)

For large numeric tables in browsers (no `COOP`/`COEP` headers required), `"supacsv/webgpu"` runs portable WGSL compute shaders for quote-aware RFC 4180 scanning and bit-exact IEEE-754 `f64` (pure 32-bit Eisel-Lemire) or native `f32` columnar parsing, with transparent CPU fallback for non-numeric columns or environments without WebGPU:

```ts
import { parseColumns, scanRows, isWebGPUAvailable, disposeGPU } from "supacsv/webgpu";

// Bit-exact Float64Array columns on CPU (or precision: "f32" for Float32Array)
const cols = await parseColumns(file, { precision: "f64", columns: ["axis_x", "temperature"] });

// Zero-readback GPU-resident storage buffer for WebGPU shaders / ML / visualization
const gpuCols = await parseColumns(file, { output: "gpu", precision: "f32", device });
// Bind gpuCols.columns.axis_x.buffer directly in a compute or render pass
gpuCols.dispose();

// Quote-aware RFC 4180 structural row indexer
const { rowCount, rowOffsets } = await scanRows(file);
```

## API and subpath exports

```ts
// Root ("supacsv") — async by default with runtime-specific conditional exports
// (browser -> Web Workers, workerd -> static WASM inline, Node/Bun -> worker_threads)
parse<T = Record<string, any>>(data, options?): Promise<T[] | ParallelColumnarResult>
stringify(data, options?): Promise<string>
bytes(data, options?): Promise<Uint8Array>
stream.parse(source, optionsOrCallback?, callback?)
stream.stringify(data, options?)
stream.bytes(data, options?)
detectDelimiter(input, newline?): string
detectNewline(input): string
terminatePool(): void | Promise<void>

// Synchronous core & granular tree-shakeable subpaths
import { parse, parseBytes, parseString, stringify, bytes, stream, detectDelimiter, detectNewline } from "supacsv/sync";
import { parse, parseBytes, parseString, detectDelimiter, detectNewline } from "supacsv/parse";
import { stringify } from "supacsv/stringify";
import { bytes } from "supacsv/bytes";
import { parse, stringify, bytes } from "supacsv/stream";
import { parseColumns, scanRows, isWebGPUAvailable, disposeGPU } from "supacsv/webgpu";
```

### Options

- **`header`** (`boolean | string[]`): Defaults to `true` when parsing (first row becomes object keys; pass `false` for arrays). When stringifying or encoding, defaults to `true` for object and columnar inputs and `false` for array-of-arrays. Pass `string[]` to supply explicit column names.
- **`cast`** (`boolean | Array<CastName | Function>`, default `true`): Cast unquoted finite numbers and `true`/`false` booleans automatically while keeping quoted cells and `""` as strings. Pass a per-column array of cast names or functions to customize.
- **`delimiter`** (`string`): Quote-aware autodetection (`","`, `";"`, `"\t"`, `"|"`, `"^"`) when parsing; `","` when stringifying.
- **`newline`** (`string`): Quote-aware autodetection when parsing; `"\r\n"` when stringifying.
- **`columns`** (`readonly string[]`): Project only the requested columns, skipping slicing, decoding, and casting for all other columns.
- **`layout`** (`"rows" | "columns"`, default `"rows"`): Return `{ [column]: Float64Array | string[] | unknown[] }` with unboxed `Float64Array` storage for numeric columns and zero per-row objects.
- **`skip`** (`number`, default `0`): Skip the first `N` physical rows before parsing headers or data (quote-aware, useful for preamble or metadata rows).
- **`limit`** (`number`): Stop parsing after emitting at most `N` data rows (cancels underlying streams early).
- **`worker`** (browser) / **`workers`** (Node/Bun) (`"auto" | boolean | number`, default `"auto"` / `3 MB`): Offload large payloads to a warm worker pool; pass `false` to force inline execution.

## Development

Run from the repository root with [`just`](https://github.com/casey/just):

```bash
just ts check               # typecheck, build dist/, and run tests
just ts build               # build ESM, CJS, browser, workerd, ./sync, and .d.ts
just ts test                # run Bun test suite
just ts benchmark bun       # fetch datasets + run mitata & RAM probes on Bun
just ts benchmark node      # fetch datasets + run mitata & RAM probes on Node
just ts benchmark chrome    # fetch datasets + run Headless Chrome browser benchmark
just ts benchmark all       # reproduce everything (Bun, Node, and Chrome)
```
