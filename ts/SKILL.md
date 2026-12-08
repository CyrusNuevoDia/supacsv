---
name: supacsv-ts
description: >-
  Migrate JavaScript and TypeScript codebases to supacsv (v0.1.0) from
  papaparse, csv-parse / csv-stringify / csv, d3-dsv, fast-csv, csv-parser,
  neat-csv, @std/csv, or legacy comma-separated-values (csv.js). Use when
  replacing an existing JS/TS CSV or TSV parser/encoder, adopting supacsv or
  supacsv/sync, converting streaming CSV pipelines, or fixing post-migration
  differences in headers, type casting, newlines, or columnar layouts.
---

# Migrating JS/TS Codebases to `supacsv`

Use this guide when replacing another CSV/TSV library with `supacsv` (`0.1.0`, zero runtime dependencies, `"sideEffects": false`).

## 1. Install & Choose the Right Entrypoint

```bash
npm install supacsv
# or: bun add supacsv / pnpm add supacsv / yarn add supacsv
```

Pick the entrypoint that matches the call site's sync/async contract and bundle budget:

| Import path | Execution | Exports | When to use |
| --- | --- | --- | --- |
| `"supacsv"` | Async (`Promise`) | `parse`, `stringify`, `bytes`, `stream.{parse,stringify,bytes}`, `detectDelimiter`, `detectNewline`, `terminatePool`, `StringColumn`, `BooleanColumn` | Default choice for Node, Bun, browsers, and Cloudflare Workers. |
| `"supacsv/sync"` | Sync | `parse`, `parseBytes`, `parseString`, `stringify`, `bytes`, `stream.{parse,stringify,bytes}`, `detectDelimiter`, `detectNewline` | Synchronous call sites or zero-worker bundles. |
| `"supacsv/parse"` | Sync | `parse`, `parseBytes`, `parseString`, `detectDelimiter`, `detectNewline` | Minimal parse-only bundle. |
| `"supacsv/stringify"` | Sync | `stringify` | Minimal string-encode bundle. |
| `"supacsv/bytes"` | Sync | `bytes` | Minimal UTF-8 `Uint8Array` encode bundle. |
| `"supacsv/stream"` | Sync / Async | `parse`, `stringify`, `bytes` | Minimal streaming-only bundle. |

### Runtime behavior of root `"supacsv"`

- **Node / Bun (`import` / `require`)**: `parse` accepts `string | URL | Uint8Array | SharedArrayBuffer | ArrayBuffer` (including file paths and `file:` URLs). Runs inline below `2 MB` and auto-scales across `node:worker_threads` at `>= 2 MB` (`workers?: "auto" | boolean | number`, default `"auto"`, plus `signal?: AbortSignal`, `idleTimeoutMs?: number`).
- **Browser (`browser`)**: `parse` accepts `File | Blob | Uint8Array | string`. Runs inline below `3 MB` and offloads `>= 3 MB` to a warm Web Worker pool (`worker?: "auto" | boolean | number`, default `"auto"`, plus `signal`, `onProgress`, `workerUrl`, `idleTimeoutMs`).
- **Cloudflare Workers (`workerd`)**: Resolves to an inline async wrapper using static `.wasm` imports with no worker threads (`terminatePool()` is a no-op).
- **`terminatePool()`**: Worker pools auto-teardown after `idleTimeoutMs` (default `10_000` ms). Call `await terminatePool()` in short-lived CLIs or test teardown so worker threads do not keep the event loop alive.

## 2. Default Behavior Gotchas (Check Before Editing)

Check these four defaults before converting any call site:

1. **`cast: true` is on by default.** Unquoted finite numbers and `true`/`false` booleans are cast automatically (quoted cells and `""` stay strings).
   - **Rule:** Pass `cast: false` whenever migrating from a string-only parser (`csv-parse`, `d3-dsv`, `fast-csv`, `csv-parser`, `neat-csv`, `@std/csv`, or `papaparse` without `dynamicTyping: true`), unless the caller explicitly wants numeric/boolean coercion.
   - Per-column casting is supported via `cast: ["string", "number", "boolean", (v) => ...]` (`"string" | "number" | "boolean" | "String" | "Number" | "Boolean"` or `(value: string) => unknown`).
2. **`header: true` is on by default for `parse`.** First row becomes object keys (`Record<string, any>[]`).
   - Pass `header: false` for array-of-arrays (`any[][]`).
   - Pass `header: ["colA", "colB"]` to supply explicit column names for headerless inputs.
3. **`stringify` / `bytes` `header` default depends on input shape.** Defaults to `true` for object arrays and columnar inputs, and `false` for array-of-arrays. Pass `header: false` to suppress headers, or `header: ["colA", "colB"]` to select/order columns.
4. **`delimiter` and `newline` defaults.**
   - **Parsing:** Both auto-detect (quote-aware) across `","`, `";"`, `"\t"`, `"|"`, `"^"` and `"\r\n"` / `"\n"`. Pass `delimiter: "\t"` or `delimiter: ","` explicitly when input may be a single column or ambiguous.
   - **Encoding (`stringify` / `bytes`):** Defaults to `delimiter: ","` and RFC 4180 `newline: "\r\n"`. Pass `newline: "\n"` if migrating from a library that emits LF by default (`d3-dsv`, `csv-stringify`, `fast-csv`, `@std/csv`) and downstream snapshots/consumers expect LF.

## 3. Side-by-Side Migration Recipes

### `papaparse`

```ts
// Before
import Papa from "papaparse";

const { data } = Papa.parse(text, { header: true, skipEmptyLines: true });
const typed = Papa.parse(text, { header: true, dynamicTyping: true }).data;
const rows = Papa.parse(text, { header: false }).data;
const csv = Papa.unparse(data);

Papa.parse(file, {
  header: true,
  worker: true,
  step: ({ data: row }) => handleRow(row),
  complete: () => done(),
});
```

```ts
// After (sync)
import { parse, stringify } from "supacsv/sync";

const data = parse(text, { cast: false });
const typed = parse(text); // header: true, cast: true by default
const rows = parse(text, { header: false, cast: false });
const csv = stringify(data);

// After (browser File / worker streaming)
import { stream } from "supacsv";

for await (const row of stream.parse(file, { cast: false })) {
  handleRow(row);
}
done();
```

Notes: `supacsv` returns the rows array directly (no `{ data, errors, meta }` wrapper). For `Papa.parse(..., { step })` on Node/Bun streams, use callback mode: `await stream.parse(readable, { cast: false }, (row, index) => handleRow(row))`.

### `csv-parse` / `csv-stringify` (`csv`)

```ts
// Before
import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { parse as parseStream } from "csv-parse";

const records = parse(buf, { columns: true, from_line: 2, to_line: 101 });
const renamed = parse(buf, { columns: ["id", "name"], delimiter: ";" });
const out = stringify(records, { header: true });

for await (const row of fs.createReadStream(file).pipe(parseStream({ columns: true }))) {
  processRow(row);
}
```

```ts
// After
import { parse, stringify } from "supacsv/sync";
import { stream } from "supacsv";

// skip is 0-indexed physical rows skipped before header/data; limit caps emitted data rows
const records = parse(buf, { cast: false, skip: 1, limit: 100 });
const renamed = parse(buf, { header: ["id", "name"], delimiter: ";", cast: false });
const out = stringify(records, { newline: "\n" }); // omit newline if CRLF is fine

for await (const row of stream.parse(fs.createReadStream(file), { cast: false })) {
  processRow(row);
}
```

### `d3-dsv`

```ts
// Before
import { csvParse, csvParseRows, tsvParse, csvFormat, autoType } from "d3-dsv";

const rows = csvParse(text);
const typed = csvParse(text, autoType);
const matrix = csvParseRows(text);
const tsv = tsvParse(tsvText);
const out = csvFormat(rows);
```

```ts
// After
import { parse, stringify } from "supacsv/sync";

const rows = parse(text, { cast: false });
const typed = parse(text); // casts numbers & booleans; dates stay strings unless custom-cast
const matrix = parse(text, { header: false, cast: false });
const tsv = parse(tsvText, { delimiter: "\t", cast: false });
const out = stringify(rows, { newline: "\n" });
```

Note: Unlike `d3.autoType`, `supacsv` does not turn ISO date strings into `Date` objects or `""` into `null`. If you rely on that, pass a custom per-column cast array or map after parsing.

### `fast-csv`

```ts
// Before
import { parseStream, writeToString } from "fast-csv";

await new Promise<void>((resolve, reject) => {
  fs.createReadStream(file)
    .pipe(parseStream({ headers: true, ignoreEmpty: true }))
    .on("data", (row) => handleRow(row))
    .on("error", reject)
    .on("end", resolve);
});
const out = await writeToString(rows, { headers: true });
```

```ts
// After
import { stream, stringify } from "supacsv";

await stream.parse(fs.createReadStream(file), { cast: false }, (row) => {
  handleRow(row);
});
const out = await stringify(rows, { newline: "\n" });
```

### `csv-parser` / `neat-csv`

```ts
// Before
import csv from "csv-parser";
import neatCsv from "neat-csv";

const rows = await neatCsv(input);

for await (const row of fs.createReadStream(file).pipe(csv({ separator: "\t" }))) {
  handleRow(row);
}
```

```ts
// After
import { parse, stream } from "supacsv";

const rows = await parse(input, { cast: false });

for await (const row of stream.parse(fs.createReadStream(file), {
  delimiter: "\t",
  cast: false,
})) {
  handleRow(row);
}
```

### `@std/csv` (Deno / JSR)

```ts
// Before
import { parse, stringify, CsvParseStream } from "@std/csv";

const objects = parse(text, { skipFirstRow: true });
const matrix = parse(text);
const out = stringify(objects, { columns: ["id", "name"] });

const rows = webStream.pipeThrough(new TextDecoderStream()).pipeThrough(new CsvParseStream({ skipFirstRow: true }));
```

```ts
// After
import { parse, stringify, stream } from "supacsv/sync";

const objects = parse(text, { cast: false });
const matrix = parse(text, { header: false, cast: false });
const out = stringify(objects, { header: ["id", "name"], newline: "\n" });

// Pass the raw ReadableStream<Uint8Array> directly — no TextDecoderStream needed
for await (const row of stream.parse(webStream, { cast: false })) {
  handleRow(row);
}
```

### Legacy `comma-separated-values` (`csv.js`)

```ts
// Before
import CSV from "comma-separated-values";

const rows = new CSV(text, { header: true, cellDelimiter: ";", lineDelimiter: "\n" }).parse();
const encoded = new CSV(rows, { header: true, lineDelimiter: "\n" }).encode();
CSV.forEach(text, { header: false }, (row) => handleRow(row));
```

```ts
// After
import { parse, stringify, stream } from "supacsv/sync";

const rows = parse(text, { delimiter: ";", newline: "\n" }); // header: true, cast: true default
const encoded = stringify(rows, { newline: "\n" });
stream.parse(text, { header: false }, (row) => handleRow(row));
```

Key renames from legacy `csv.js`: `cellDelimiter` -> `delimiter`, `lineDelimiter` -> `newline`, `new CSV(...).encode()` -> `stringify(...)`, `CSV.forEach(...)` -> `stream.parse(..., cb)`, and `header` now defaults to `true` (was `false`).

## 4. Streaming, UTF-8 Bytes, Projection, Windowing & Columnar Layout

### Streaming (`stream.parse`, `stream.stringify`, `stream.bytes`)

- **Sync sources** (`string | Uint8Array | Iterable<Uint8Array | string>`) return `IterableIterator<T>`, or `void` in callback mode.
- **Async sources** (`ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>`, including `fs.createReadStream`, `fetch().body`, `Bun.file().stream()`, and browser `File`/`Blob`) return `AsyncIterableIterator<T>`, or `Promise<void>` in callback mode.
- Prefer **callback mode** (`stream.parse(source, opts, (row, index) => ...)`) on multi-GB files to avoid per-row Promise/iterator overhead.
- Use **`bytes(data, opts)`** or **`stream.bytes(data, opts)`** instead of `new TextEncoder().encode(stringify(data))` when writing to files, HTTP responses, or browser download `Blob`s:

```ts
import { bytes, stream } from "supacsv";

const payload: Uint8Array = await bytes(rows);

for await (const chunk of stream.bytes(rows)) {
  // Uint8Array chunks (~2,000 rows each; zero-copy worker transfer on large inputs)
  writable.write(chunk);
}
```

### Projection (`columns`) and Windowing (`skip` / `limit`)

```ts
// Only decode and materialize requested columns; all other columns are skipped
const subset = await parse(csvBytes, { columns: ["id", "amount"] });

// Skip 2 preamble/metadata rows (quote-aware) and stop after 500 data rows
const page = await parse(csvBytes, { skip: 2, limit: 500 });
```

In `stream.parse`, `limit` cancels the underlying stream as soon as `N` data rows have been emitted.

### Columnar Layout (`layout: "columns"`)

Avoids per-row object allocation and stores numeric columns in unboxed `Float64Array`s. Return types differ between async root and sync:

- **`supacsv` (async root on Node/Bun/Browser):** returns `ParallelColumnarResult` (`Record<string, Float64Array | StringColumn | BooleanColumn | CSVColumnData>`).
  - `StringColumn` exposes `.length`, `.byteLength`, `.get(i)`, `.getBytes(i)`, `.toArray()`, and `for (const s of col)`.
  - `BooleanColumn` exposes `.length`, `.byteLength`, `.get(i)`, `.toArray()`, and `for (const b of col)`.
  - On `workerd` (inline async), returns `CSVColumnarResult` (plain arrays + `Float64Array`).
- **`supacsv/sync`:** returns `CSVColumnarResult` (`Record<string, Float64Array | string[] | boolean[] | unknown[]>`).
- With `{ header: false, layout: "columns" }`, both return an array of columns instead of a keyed object.

```ts
import { parse, StringColumn } from "supacsv";

const cols = await parse(csvBytes, { layout: "columns", columns: ["id", "city"] });
const ids = cols.id as Float64Array;
const firstCity = cols.city instanceof StringColumn ? cols.city.get(0) : cols.city[0];
```

## 5. Post-Migration Verification Checklist

Run through these checks before finishing a migration:

- [ ] **Typecheck (`tsc --noEmit`)**: Confirm async (`supacsv`) vs sync (`supacsv/sync`) return types, `header: false` array typing, and `StringColumn`/`BooleanColumn` handling if using `layout: "columns"`.
- [ ] **Cast parity**: Verify `cast: false` is set on every call site migrated from a string-only parser. Test values that silently change under `cast: true`: leading-zero strings (`"00123"`), `"true"`/`"false"` strings, and >53-bit integer IDs.
- [ ] **Row & header parity**: Compare row counts, column names, empty-cell values (`""`), and `header: false` vs `header: true` shapes against the previous library.
- [ ] **Newline & quoting edge cases**: Check whether tests or downstream consumers expect `"\n"` instead of default RFC 4180 `"\r\n"` on `stringify`/`bytes`, and verify embedded commas, quotes (`""`), and multiline quoted fields round-trip identically.
- [ ] **Worker cleanup**: In Node/Bun CLIs or test suites using root `"supacsv"` on `>= 2 MB` payloads, verify processes exit cleanly (call `await terminatePool()` in teardown, or pass `workers: false` / import `supacsv/sync`).
- [ ] **Remove old dependency**: Uninstall the replaced CSV package and its `@types/*` package once tests pass.
