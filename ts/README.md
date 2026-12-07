# supacsv

**`supacsv` is the fastest CSV/TSV library for JavaScript — 2.9×–21.3× faster parsing, crossing 2 GB/s on Bun and 2.3 GB/s on Node, and holding 60fps in Chrome with zero dependencies.**

Zero dependencies, RFC 4180 CSV/TSV parsing, sync and async streaming, stringifying and byte encoding, and inline WebAssembly SIMD128 acceleration for `Uint8Array` and `Buffer` inputs. Tree-shakeable functional exports (`"sideEffects": false`) across Node, Bun, Deno, browsers, and edge runtimes.

## Benchmarks

![](../assets/speed-vs-ram-bun.svg)

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` |
| --- | ---: | ---: | ---: |
| Parsing | **2.9×–21.3×** faster | **2.8×–20.2×** faster | **2.9×–16.0×** faster |
| Streaming | **2.6×–39.6×** faster | **4.3×–42.1×** faster | **5.5×–29.2×** faster |
| Encoding | **2.9×–8.1×** faster | **2.0×–5.7×** faster | **4.1×–10.7×** faster |

See [benchmarks/README.md](benchmarks/README.md) for charts, methodology, and raw results across Bun `1.4.5`, Node `v26.14.0`, and Headless Chrome `158` ([bun.csv](benchmarks/bun.csv), [node.csv](benchmarks/node.csv), [chrome.csv](benchmarks/chrome.csv)).

## Installation

```bash
npm install supacsv
# or
bun add supacsv
```

## Quickstart

```ts
import * as CSV from "supacsv";
// Or tree-shakeable named / subpath imports:
// import { parse, stringify, bytes, stream } from "supacsv";

// Parse strings, Uint8Array, or Buffer (defaults: header: true, cast: true)
const rows = CSV.parse("year,age,people\r\n1850,20,1017281\r\n");
// -> [{ year: 1850, age: 20, people: 1017281 }]

// Pass header: false for array-of-arrays
const matrix = CSV.parse("1,2\n3,4\n", { header: false });
// -> [[1, 2], [3, 4]]

// Sync streaming over strings, Uint8Array, or sync Iterable chunks (zero Promises)
for (const row of CSV.stream.parse(csvText)) {
  if (row.age > 30) break;
}

// Async streaming over ReadableStream, Bun.file().stream(), fetch().body, or fs.createReadStream
for await (const row of CSV.stream.parse(fileStream)) {
  console.log(row);
}

// Callback mode skips per-row Promise/iterator overhead on multi-GB files
await CSV.stream.parse(fileStream, { cast: false }, (row, index) => {
  // process row in O(1) memory
});

// Project specific columns or parse into unboxed TypedArray columns
const subset = CSV.parse(csvBytes, { columns: ["id", "amount"] });
const cols = CSV.parse(csvBytes, { layout: "columns" });
// -> { id: Float64Array, amount: Float64Array, ... }

// Stringify to string or UTF-8 Uint8Array (defaults: header: true for objects/columnar, false for arrays)
const csvText = CSV.stringify(rows);
const csvBuf = CSV.bytes(rows);

// Stream-encode large datasets into string or Uint8Array chunks
for (const chunk of CSV.stream.bytes(rows)) {
  // write chunk
}
```

### Browser Web Worker client (`supacsv/client`)

For browser file uploads and downloads, `supacsv/client` mirrors the core API asynchronously (`Promise` / `AsyncIterable`). Files under `3 MB` parse inline on the main thread; larger inputs offload to a warm multi-worker `File.slice()` pool. `stream.bytes()` transfers zero-copy `Uint8Array` chunks from workers so building a download `Blob` avoids materializing a giant JS string or dropping 60fps frames:

```ts
import * as CSV from "supacsv/client";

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

## API and subpath exports

```ts
// Root ("supacsv") — also import * as CSV from "supacsv"
parse<T = Record<string, any>>(data: string | Uint8Array, options?: CSVOptions): T[] | CSVColumnarResult
stringify(data: CSVEncodeInput, options?: CSVOptions): string
bytes(data: CSVEncodeInput, options?: CSVOptions): Uint8Array
stream.parse<T = Record<string, any>>(source, optionsOrCallback?, callback?): IterableIterator<T> | AsyncIterableIterator<T> | void | Promise<void>
stream.stringify(data: CSVStreamEncodeInput, options?: CSVOptions): IterableIterator<string> | AsyncIterableIterator<string>
stream.bytes(data: CSVStreamEncodeInput, options?: CSVOptions): IterableIterator<Uint8Array> | AsyncIterableIterator<Uint8Array>

// Manual and tree-shakeable subpaths
import { parse, parseBytes, parseString, detectDelimiter, detectNewline } from "supacsv/parse";
import { stringify } from "supacsv/stringify";
import { bytes } from "supacsv/bytes";
import { parse, stringify, bytes } from "supacsv/stream";
import { parse, stringify, bytes, stream, terminateWorker } from "supacsv/client";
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
- **`worker`** (`"auto" | boolean | number`, `supacsv/client` only, default `"auto"` / `3 MB`): Offload payloads at or above the byte threshold to a warm module Web Worker; pass `false` to force main-thread execution or `true` to require a worker.

## Development

Run from the repository root with [`just`](https://github.com/casey/just):

```bash
just ts check               # typecheck, build dist/, and run tests
just ts build               # build ESM, CJS, subpaths, ./client, and .d.ts
just ts test                # run Bun test suite
just ts benchmark bun       # fetch datasets + run mitata & RAM probes on Bun
just ts benchmark node      # fetch datasets + run mitata & RAM probes on Node
just ts benchmark chrome    # fetch datasets + run Headless Chrome /client benchmark
just ts benchmark all       # reproduce everything (Bun, Node, and Chrome)
```
