import { normalizeColumnTypes } from "../parse/analytics";
import { BooleanColumn } from "../parallel/boolean-column";
import { StringColumn } from "../parallel/string-column";
import { parseBytesJS, skipRowsBytes } from "../parse/bytes";
import { DEFAULT_DESERIALIZE } from "../parse/cast";
import { detectLineDelimiterBytes, detectCellDelimiterBytes } from "../parse/detect";
import { parse as coreParse } from "../parse/index";
import { createObjectRowBuilder } from "../parse/row-builder";
import { createStringStreamState, parseStringChunk } from "../parse/string";
import { WASM_CROSSOVER_BYTES, getWASMSIMDScanner } from "../parse/wasm-simd";
import { parseByteRows } from "../parse/whole";
import { parse as coreStreamParse } from "../stream";
import type { CSVOptions, CSVColumnarResult, CSVColumnData, ResolvedParseOptions } from "../types";
import {
  resolveWorkerUrl,
  workersAvailable,
  throwIfAborted,
  mainThreadUtf8Encoder,
  yieldMacrotask,
  pendingRequests,
  poolIsIdle,
  createAbortError,
  terminatePool,
  scheduleIdleTerminate,
  getOrCreateWorkerPool,
  WorkerStartupError,
  allocateRequestId,
  extractCoreOptions,
  DEFAULT_IDLE_TIMEOUT_MS,
  usingBundledWorkers,
  activeStreams,
  isBundledWorker,
} from "./pool";
import type { ClientCSVInput, ClientCSVOptions, ClientCSVStreamInput } from "./types";
import { emitBatchWithCallback, materializeBatch } from './unpack';
import type { SpanMaskState } from './unpack';
import type { ColumnPart, ClientToWorkerMessage, WorkerToClientMessage, PackedRows, SpanBatch, PackedStringChunk, PackedBoolChunk } from "./worker";

const DEFAULT_WORKER_THRESHOLD = 3 * 1024 * 1024;
const STREAM_BATCH_SIZE = 2000;
const MAX_INFLIGHT_BATCHES = 6;
const INITIAL_PREFETCH_CREDITS = MAX_INFLIGHT_BATCHES;
const CREDIT_REFILL_BATCHES = 3;
const STREAM_FRAME_BUDGET_MS = 7.0;
const MIN_SLICE_BYTES = 512 * 1024;
const HEAD_SAMPLE_BYTES = 64 * 1024;
const BOUNDARY_PROBE_BYTES = 4096;
// V8's string parser avoids the WASM setup cost on small ASCII file uploads.
const INLINE_TEXT_MAX_BYTES = 64 * 1024;
const INLINE_QUOTED_MIN_BYTES = 256 * 1024;
const INLINE_SPLIT_MIN_BYTES = 1.5 * 1024 * 1024;
const INLINE_ADAPTIVE_SPLIT_MS = 5.0;
const INLINE_FRAME_BUDGET_MS = 9.0;

function getTargetPoolSize(): number {
  const hw =
    typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number"
      ? navigator.hardwareConcurrency
      : 4;
  return Math.max(1, hw - 1);
}

function sliceCount(bodySize: number): number {
  return Math.min(getTargetPoolSize(), Math.floor(bodySize / MIN_SLICE_BYTES));
}

function canSlice(size: number, options: CSVOptions): boolean {
  return size >= DEFAULT_WORKER_THRESHOLD && hasStandardDelimiters(options) &&
    !(options.skip !== undefined && options.skip > 0) && options.limit === undefined;
}

function getPreloadPoolWorkerCount(input: ClientCSVInput, options: CSVOptions, workerURL: URL): number {
  const count = isBlobInput(input) && canSlice(input.size, options) && workerURL.href === resolveWorkerUrl().href
    ? sliceCount(input.size) : 0;
  return count >= 2 ? count : 0;
}

function isBlobInput(input: ClientCSVStreamInput): input is Blob {
  return typeof Blob !== "undefined" && input instanceof Blob;
}

function isClientBufferInput(input: ClientCSVStreamInput): input is ClientCSVInput {
  return typeof input === "string" || input instanceof Uint8Array || isBlobInput(input);
}

function isReadableStreamInput(input: ClientCSVStreamInput): input is ReadableStream<Uint8Array | string> {
  return (
    input !== null &&
    input !== undefined &&
    typeof (input as ReadableStream<Uint8Array | string>).getReader === "function"
  );
}

function isAsyncIterableInput(input: ClientCSVStreamInput): input is AsyncIterable<Uint8Array | string> {
  return (
    input !== null &&
    input !== undefined &&
    typeof (input as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator] === "function"
  );
}

function isSyncIterableInput(input: ClientCSVStreamInput): input is Iterable<Uint8Array | string> {
  return (
    input !== null &&
    input !== undefined &&
    typeof (input as Iterable<Uint8Array | string>)[Symbol.iterator] === "function"
  );
}

function estimateByteSize(input: ClientCSVInput): number {
  if (isBlobInput(input)) {
    return input.size;
  }
  if (input instanceof Uint8Array) {
    return input.byteLength;
  }
  return input.length * 2;
}

function shouldUseWorker(input: ClientCSVInput, options?: ClientCSVOptions): boolean {
  const mode = options?.worker ?? "auto";
  if (!workersAvailable(mode, options?.cast)) {return false;}
  return mode === true || !(estimateByteSize(input) < (typeof mode === "number" ? mode : DEFAULT_WORKER_THRESHOLD));
}

async function readByteRange(
  input: Blob | Uint8Array,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (input instanceof Uint8Array) {
    return input.subarray(start, end);
  }
  const ab = await input.slice(start, end).arrayBuffer();
  throwIfAborted(signal);
  return new Uint8Array(ab);
}

function hasContent(bytes: Uint8Array, start = 0, end = bytes.length): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i]! > 32) {return true;}
  }
  return false;
}

function isStandardNewline(line: string | undefined): boolean {
  return !line || line === "\n" || line === "\r\n" || line === "\r";
}

function hasStandardDelimiters(options: CSVOptions): boolean {
  const cell = options.delimiter;
  const line = options.newline;
  return (!cell || (cell.length === 1 && cell.charCodeAt(0) < 128)) &&
    isStandardNewline(line);
}

function matchesBytes(bytes: Uint8Array, offset: number, token: Uint8Array): boolean {
  for (let i = 0; i < token.length; i++) {
    if (bytes[offset + i] !== token[i]) {return false;}
  }
  return true;
}

/** Locate complete records without treating quoted separators or escaped quotes as boundaries. */
function createRecordFramer(cell: string, line: string) {
  const delimiter = mainThreadUtf8Encoder.encode(cell);
  const newline = isStandardNewline(line) ? null : mainThreadUtf8Encoder.encode(line);
  const lineLength = (bytes: Uint8Array, i: number): number => {
    if (newline) {return matchesBytes(bytes, i, newline) ? newline.length : 0;}
    if (bytes[i] === 10) {return 1;}
    if (bytes[i] === 13 && i + 1 < bytes.length) {return bytes[i + 1] === 10 ? 2 : 1;}
    return 0;
  };
  const recordEnd = (bytes: Uint8Array, start: number, first: boolean): number => {
    let atFieldStart = true;
    let quoted = false;
    let end = -1;
    for (let i = start; i < bytes.length; i++) {
      if (quoted) {
        const quote = bytes.indexOf(34, i);
        if (quote === -1) {break;}
        if (bytes[quote + 1] === 34) {i = quote + 1;}
        else {
          quoted = false;
          i = quote;
        }
      } else if (atFieldStart && bytes[i] === 34) {
        quoted = true;
        atFieldStart = false;
      } else if (bytes[i] === delimiter[0] && matchesBytes(bytes, i, delimiter)) {
        atFieldStart = true;
        i += delimiter.length - 1;
      } else {
        const length = lineLength(bytes, i);
        atFieldStart = length !== 0;
        if (!length) {continue;}
        i += length - 1;
        // An interior BOM must stay with the preceding record in the same parse.
        if (!first && (i + 1 === bytes.length || bytes[i + 1] === 0xef)) {continue;}
        end = i + 1;
        if (first) {return end;}
      }
    }
    return end;
  };
  return { lineLength, recordEnd };
}

interface ParallelSlicePlan {
  slices: Array<[number, number]>;
  workerOptions: CSVOptions;
  delimCode: number;
}

async function readSliceHeader(
  input: Blob | Uint8Array,
  coreOptions: CSVOptions,
  totalSize: number,
  signal?: AbortSignal,
  allowLongHeader = false
) {
  const explicitLine = coreOptions.newline;
  const explicitCell = coreOptions.delimiter;

  let headEnd = Math.min(totalSize, HEAD_SAMPLE_BYTES);
  let headBytes = await readByteRange(input, 0, headEnd, signal);

  const bomOffset =
    headBytes.length >= 3 &&
    headBytes[0] === 0xef &&
    headBytes[1] === 0xbb &&
    headBytes[2] === 0xbf
      ? 3
      : 0;

  if (bomOffset >= headBytes.length) {return null;}

  const lineDelim = explicitLine || detectLineDelimiterBytes(headBytes);
  const cellDelim = explicitCell || detectCellDelimiterBytes(headBytes, lineDelim);
  const framer = createRecordFramer(cellDelim, lineDelim);
  const hasLeadingBlanks = framer.lineLength(headBytes, bomOffset) > 0;

  let dataStart = bomOffset;
  let header = coreOptions.header ?? true;
  if (header === true) {
    let headerStart = bomOffset;
    let headerEnd: number;
    for (;;) {
      while (headerStart < headBytes.length) {
        const blank = framer.lineLength(headBytes, headerStart);
        if (!blank) {break;}
        headerStart += blank;
      }
      headerEnd = framer.recordEnd(headBytes, headerStart, true);
      if (headerEnd >= 0) {break;}
      if (!allowLongHeader || headEnd === totalSize) {return null;}
      headEnd = Math.min(totalSize, 2 * headEnd);
      headBytes = await readByteRange(input, 0, headEnd, signal);
    }
    if (headerEnd >= totalSize) {return null;}
    // Use the full file's byte semantics even if the header alone is under 8 KiB.
    const parsedHeaderRows = parseBytesJS(headBytes.subarray(0, headerEnd), {
      header: false, cast: false, cellDelimiter: cellDelim, lineDelimiter: lineDelim,
    }, DEFAULT_DESERIALIZE) as Array<Array<string>>;
    const parsedHeaders = parsedHeaderRows[0];
    if (!parsedHeaders || parsedHeaders.length === 0) {
      return null;
    }
    dataStart = headerEnd;
    header = parsedHeaders;
  }
  return {
    dataStart,
    bomOffset,
    framer,
    // Starting a slice at an interior BOM changes whether a following quote opens a field.
    canSplit: !hasLeadingBlanks && lineDelim !== "\r" && (dataStart === 0 || headBytes[dataStart] !== 0xef) && hasContent(headBytes, dataStart),
    workerOptions: { ...coreOptions, header, delimiter: cellDelim, newline: lineDelim },
    delimCode: cellDelim.charCodeAt(0),
  };
}

/**
 * Plans newline-aligned byte slices for multi-worker File.slice() / Uint8Array parsing.
 * Returns null if the input or options should use the single-worker sequential path.
 */
async function planParallelSlices(
  input: ClientCSVInput,
  coreOptions: CSVOptions,
  signal?: AbortSignal
): Promise<ParallelSlicePlan | null> {
  if (!isBlobInput(input) && !(input instanceof Uint8Array)) {
    return null;
  }

  const totalSize = isBlobInput(input) ? input.size : input.byteLength;
  if (!canSlice(totalSize, coreOptions)) {return null;}

  const header = await readSliceHeader(input, coreOptions, totalSize, signal);
  if (!header?.canSplit) {return null;}
  const { dataStart, workerOptions, delimCode } = header;
  const bodySize = totalSize - dataStart;
  const maxSlices = sliceCount(bodySize);
  if (maxSlices < 2) {
    return null;
  }

  // Probe candidate newline boundaries in parallel across the file.
  const probePromises: Array<Promise<number>> = [];
  for (let w = 1; w < maxSlices; w++) {
    const approx = dataStart + Math.floor((bodySize * w) / maxSlices);
    const probeEnd = Math.min(totalSize, approx + BOUNDARY_PROBE_BYTES);
    probePromises.push(
      readByteRange(input, approx, probeEnd, signal).then((probe) => {
        const idx = probe.indexOf(10);
        // Each standalone worker must see some content. A whitespace-only range
        // in a nonblank file can contain real one-column or TSV records.
        if (idx < 0 || probe[idx + 1] === 0xef || !hasContent(probe, idx + 1)) {return -1;}
        return approx + idx + 1;
      })
    );
  }

  const cuts = await Promise.all(probePromises);
  throwIfAborted(signal);

  const slices: Array<[number, number]> = [];
  let prev = dataStart;
  for (let i = 0; i < cuts.length; i++) {
    const cut = cuts[i]!;
    if (cut === -1) {
      // Line exceeds probe window; fall back to single-worker sequential parse.
      return null;
    }
    if (cut > prev && cut < totalSize) {
      slices.push([prev, cut]);
      prev = cut;
    }
  }
  if (prev < totalSize) {
    slices.push([prev, totalSize]);
  }
  if (slices.length < 2) {
    return null;
  }

  return {
    slices,
    workerOptions,
    delimCode,
  };
}

function isPackedChunk(v: ColumnPart | undefined, kind: "str"): v is PackedStringChunk;
function isPackedChunk(v: ColumnPart | undefined, kind: "bool"): v is PackedBoolChunk;
function isPackedChunk(v: ColumnPart | undefined, kind: "str" | "bool"): boolean {
  return v !== undefined && !(v instanceof Float64Array) && !Array.isArray(v) && v.kind === kind;
}

function packASCIIValues(length: number, read: (i: number) => string, startRow: number) {
  const offsets = new Uint32Array(length + 1);
  let buf = new Uint8Array(Math.max(16, length * 8));
  let pos = 0;
  for (let i = 0; i < length; i++) {
    const s = read(i);
    const sLen = s.length;
    if (pos + sLen > buf.length) {
      const next = new Uint8Array(Math.max(buf.length * 2, pos + sLen));
      next.set(buf.subarray(0, pos), 0);
      buf = next;
    }
    for (let k = 0; k < sLen; k++) {buf[pos++] = s.charCodeAt(k);}
    offsets[i + 1] = pos;
  }
  return { data: buf.subarray(0, pos), offsets, startRow, length };
}

type ColumnarPart = Array<ColumnPart> | Record<string, ColumnPart>;
type ClientColumns = CSVColumnarResult | Array<CSVColumnData>;

async function mergeColumnarResults(
  parts: Array<ColumnarPart>,
  signal?: AbortSignal
): Promise<ClientColumns> {
  const first = parts[0]!;
  const keys = Array.isArray(first) ? undefined : Object.keys(first);
  // A headerless ragged file can introduce a column in a later slice.
  const width = keys?.length ?? Math.max(...parts.map(part => (part as Array<ColumnPart>).length));
  const counts = parts.map(part => {
    const vector = Array.isArray(part) ? part[0] : (keys!.length > 0 ? part[keys![0]!] : undefined);
    return vector ? vector.length : 0;
  });
  const total = counts.reduce((n, count) => n + count, 0);
  const columns = new Array<unknown>(width);
  let deadline = performance.now() + 4;
  for (let c = 0; c < width; c++) {
    if (total === 0) {
      columns[c] = [];
      continue;
    }
    const vectors = parts.map(part => Array.isArray(part) ? part[c] : part[keys![c]!]);
    let allF64 = true;
    let allBool = true;
    let allPacked = true;
    let nonEmpty = 0;
    let singleVec: ColumnPart | undefined;
    for (let i = 0; i < vectors.length; i++) {
      if (!counts[i]) {continue;}
      nonEmpty++;
      const v = singleVec = vectors[i];
      if (v instanceof Float64Array) {allBool = false;}
      else if (isPackedChunk(v, "str")) {allF64 = allBool = false;}
      else if (isPackedChunk(v, "bool")) {allF64 = false;}
      else {allF64 = allBool = allPacked = false;}
    }

    if (allF64) {
      if (nonEmpty === 1 && singleVec instanceof Float64Array) {
        columns[c] = singleVec;
      } else {
        const out = new Float64Array(total);
        let offset = 0;
        for (let i = 0; i < vectors.length; i++) {
          const count = counts[i]!;
          if (count > 0) {out.set(vectors[i] as Float64Array, offset); offset += count;}
        }
        columns[c] = out;
      }
      continue;
    }

    if (allBool) {
      const chunks = [];
      let offset = 0;
      for (let i = 0; i < vectors.length; i++) {
        const count = counts[i]!;
        if (count === 0) {continue;}
        const v = vectors[i] as PackedBoolChunk;
        chunks.push({ bits: v.bits, startRow: offset, length: v.length });
        offset += count;
      }
      columns[c] = new BooleanColumn(chunks);
      continue;
    }

    if (allPacked) {
      // Zero-copy assembly for all-string columns, and seamless promotion for cross-slice mixed primitives.
      const chunks = [];
      let offset = 0;
      for (let i = 0; i < vectors.length; i++) {
        const count = counts[i]!;
        if (count === 0) {continue;}
        const v = vectors[i]!;
        if (isPackedChunk(v, "str")) {
          chunks.push({ data: v.data, offsets: v.offsets, startRow: offset, length: v.length });
        } else if (v instanceof Float64Array) {
          chunks.push(packASCIIValues(v.length, r => String(v[r]!), offset));
        } else {
          const { bits, length } = v as PackedBoolChunk;
          chunks.push(packASCIIValues(length, r => (((bits[r >>> 3]! >>> (r & 7)) & 1) !== 0 ? "true" : "false"), offset));
        }
        offset += count;
      }
      columns[c] = new StringColumn(chunks);
      continue;
    }

    // General fallback for ragged columns with undefined or custom non-primitive arrays.
    const out = new Array<unknown>(total);
    let offset = 0;
    for (let part = 0; part < vectors.length; part++) {
      const vector = vectors[part];
      const count = counts[part]!;
      const unpacked = isPackedChunk(vector, "str")
        ? new StringColumn([{ data: vector.data, offsets: vector.offsets, startRow: 0, length: vector.length }]).toArray()
        : isPackedChunk(vector, "bool")
          ? new BooleanColumn([{ bits: vector.bits, startRow: 0, length: vector.length }]).toArray()
          : vector;
      for (let start = 0; start < count; start += 4096) {
        if (performance.now() >= deadline) {
          await yieldMacrotask();
          throwIfAborted(signal);
          deadline = performance.now() + 4;
        }
        const end = Math.min(start + 4096, count);
        if (!unpacked) {out.fill(undefined, offset + start, offset + end);}
        else {for (let i = start; i < end; i++) {out[offset + i] = unpacked[i];}}
      }
      offset += count;
    }
    normalizeColumnTypes(out);
    columns[c] = convertColumnarValue(out);
  }
  // fromEntries also defines "__proto__" as an ordinary own property.
  return (keys ? Object.fromEntries(keys.map((key, c) => [key, columns[c]!])) : columns) as ClientColumns;
}

function packStringArray(arr: ReadonlyArray<string>): StringColumn {
  const len = arr.length;
  const offsets = new Uint32Array(len + 1);
  let totalChars = 0;
  for (let i = 0; i < len; i++) {
    const s = arr[i];
    if (s) {totalChars += s.length;}
  }
  let buf = new Uint8Array(Math.min(Math.max(totalChars, 16), 4 * 1024 * 1024));
  let pos = 0;
  for (let i = 0; i < len; i++) {
    const s = arr[i] ?? "";
    const sLen = s.length;
    if (pos + sLen * 3 > buf.length) {
      const next = new Uint8Array(Math.max(buf.length * 2, pos + sLen * 3));
      next.set(buf.subarray(0, pos), 0);
      buf = next;
    }
    let ascii = true;
    const startPos = pos;
    for (let k = 0; k < sLen; k++) {
      const code = s.charCodeAt(k);
      if (code >= 0x80) {
        ascii = false;
        pos = startPos;
        break;
      }
      buf[pos++] = code;
    }
    if (!ascii) {
      const { written } = mainThreadUtf8Encoder.encodeInto(s, buf.subarray(pos));
      pos += written;
    }
    offsets[i + 1] = pos;
  }
  return new StringColumn([{ data: buf.subarray(0, pos), offsets, startRow: 0, length: len }]);
}

function packBooleanArray(arr: ReadonlyArray<boolean>): BooleanColumn {
  const len = arr.length;
  const bits = new Uint8Array((len + 7) >>> 3);
  for (let i = 0; i < len; i++) {
    if (arr[i]) {bits[i >>> 3]! |= 1 << (i & 7);}
  }
  return new BooleanColumn([{ bits, startRow: 0, length: len }]);
}

function convertColumnarValue(col: unknown): unknown {
  if (!Array.isArray(col) || col.length === 0) {return col;}
  const type = typeof col[0];
  if (type !== "string" && type !== "boolean") {return col;}
  for (let i = 1; i < col.length; i++) {if (typeof col[i] !== type) {return col;}}
  return type === "string" ? packStringArray(col as Array<string>) : packBooleanArray(col as Array<boolean>);
}

function maybePackColumnarStrings<T>(result: T, options?: ClientCSVOptions): T {
  if (options?.layout !== "columns") {return result;}
  if (Array.isArray(result)) {
    return (result as Array<unknown>).map(convertColumnarValue) as T;
  }
  if (result && typeof result === "object") {
    return Object.fromEntries(Object.entries(result).map(([key, col]) => [key, convertColumnarValue(col)])) as T;
  }
  return result;
}

interface WorkerPayload {
  payload: string | ArrayBuffer | Blob;
  transfer: Array<Transferable>;
}

function prepareWorkerPayload(
  input: ClientCSVInput,
  signal?: AbortSignal
): WorkerPayload {
  throwIfAborted(signal);
  if (input instanceof Uint8Array) {
    // Buffer.slice() can alias a caller-owned allocation. Copy the view exactly.
    const copy = new Uint8Array(input).buffer;
    return { payload: copy, transfer: [copy] };
  }
  return { payload: input, transfer: [] };
}

function makeSlicePayload(
  input: Blob | Uint8Array,
  start: number,
  end: number
): { payload: Blob | ArrayBuffer; transfer: Array<Transferable> } {
  const slice = input instanceof Uint8Array ? input.subarray(start, end) : input.slice(start, end);
  return prepareWorkerPayload(slice) as { payload: Blob | ArrayBuffer; transfer: Array<Transferable> };
}

function isInlineBoundarySafe(bytes: Uint8Array, start: number, end: number, delimCode: number): boolean {
  const firstQuote = bytes.indexOf(34, start);
  if (firstQuote < 0 || firstQuote >= end) {return true;}
  const lastQuote = bytes.lastIndexOf(34, end - 1);
  if (lastQuote > start) {
    const prev = bytes[lastQuote - 1]!;
    if (prev !== delimCode && prev !== 34 && prev !== 10 && prev !== 13) {return true;}
  }
  let state = 0;
  for (let i = start; i < end; i++) {
    const b = bytes[i]!;
    if (state === 2) {
      if (b === 34) {
        if (i + 1 < end && bytes[i + 1] === 34) {i++;}
        else {state = 3;}
      }
      continue;
    }
    if (b === delimCode || b === 10 || b === 13) {
      state = 0;
      continue;
    }
    if (state === 0) {state = b === 34 ? 2 : 1;}
    else if (b === 34) {return false;}
  }
  return state !== 2;
}

async function parseLargeInlineBytes<T>(
  bytes: Uint8Array,
  bodyStart: number,
  options: CSVOptions,
  delimCode: number,
  signal?: AbortSignal
): Promise<Array<T>> {
  const length = bytes.length;
  const span = length - bodyStart;
  const crlf = options.newline === "\r\n";
  const quarter = (n: number) => bytes.indexOf(10, bodyStart + Math.floor(span * n / 4)) + 1;
  const safe = (from: number, cut: number) => cut > from && cut < length &&
    (!crlf || bytes[cut - 2] === 13) && bytes[cut] !== 0xef && bytes[cut] !== 10 && bytes[cut] !== 13 &&
    isInlineBoundarySafe(bytes, from, cut, delimCode);
  const rows: Array<T> = [];
  const push = (row: T) => { rows.push(row); };
  const read = (from: number, to: number) => parseByteRows<T>(bytes.subarray(from, to), options, push);
  const first = quarter(1);
  if (!safe(bodyStart, first) || !hasContent(bytes, first)) {
    read(bodyStart, length);
    return rows;
  }
  let turnStart = performance.now();
  read(bodyStart, first);
  if (performance.now() - turnStart < INLINE_ADAPTIVE_SPLIT_MS) {
    read(first, length);
    return rows;
  }
  // On a slower CPU the first quarter has consumed this turn's budget.
  await yieldMacrotask();
  throwIfAborted(signal);
  turnStart = performance.now();
  const second = quarter(2);
  const third = quarter(3);
  const cuts = safe(first, second) && safe(second, third) && hasContent(bytes, third)
    ? [second, third, length] : [length];
  let start = first;
  for (const end of cuts) {
    read(start, end);
    start = end;
    if (end < length && performance.now() - turnStart >= INLINE_FRAME_BUDGET_MS) {
      await yieldMacrotask();
      throwIfAborted(signal);
      turnStart = performance.now();
    }
  }
  return rows;
}

async function parseOnMainThread<T>(
  input: ClientCSVInput,
  coreOptions: CSVOptions,
  signal?: AbortSignal
): Promise<Array<T>> {
  throwIfAborted(signal);
  if (!isBlobInput(input)) {return coreParse<T>(input, coreOptions);}

  const cell = coreOptions.delimiter;
  const standardRows = coreOptions.layout !== "columns" && coreOptions.skip === undefined &&
    coreOptions.limit === undefined && coreOptions.columns === undefined && !Array.isArray(coreOptions.cast) &&
    (!cell || cell === "," || cell === "\t") && hasStandardDelimiters(coreOptions);

  if (standardRows && input.size <= INLINE_TEXT_MAX_BYTES) {
    const text = await input.text();
    throwIfAborted(signal);
    // Equal lengths exclude multibyte input and a consumed BOM. U+FFFD excludes malformed bytes.
    if (text.length === input.size && !text.includes("\uFFFD")) {
      return coreParse<T>(text, coreOptions);
    }
  }

  const bytes = new Uint8Array(await input.arrayBuffer());
  throwIfAborted(signal);

  const length = bytes.length;
  if (!standardRows || length < WASM_CROSSOVER_BYTES || length >= DEFAULT_WORKER_THRESHOLD) {
    return coreParse<T>(bytes, coreOptions);
  }
  if (
    (length >= INLINE_SPLIT_MIN_BYTES ||
      (length >= INLINE_QUOTED_MIN_BYTES && bytes.subarray(0, HEAD_SAMPLE_BYTES).indexOf(34) !== -1)) &&
    getWASMSIMDScanner() !== null
  ) {
    const mode = coreOptions.header ?? true;
    if (mode === true || (mode === false && length >= INLINE_SPLIT_MIN_BYTES)) {
      const head = await readSliceHeader(bytes, coreOptions, length, signal);
      throwIfAborted(signal);
      if (head && head.workerOptions.newline !== "\r" && head.workerOptions.delimiter.length === 1 &&
          head.delimCode < 128 && head.delimCode !== 34 &&
          (!mode || (head.canSplit && length - head.dataStart >= WASM_CROSSOVER_BYTES))) {
        // Supplying the keys lets the first SIMD block select its object reader.
        const start = mode ? head.dataStart : 0;
        if (length >= INLINE_SPLIT_MIN_BYTES) {
          return parseLargeInlineBytes<T>(bytes, start, head.workerOptions, head.delimCode, signal);
        }
        return coreParse<T>(bytes.subarray(start), head.workerOptions);
      }
    }
    if (mode === false) {
      // Callback mode enables the compiled quoted-array reader once it knows the row width.
      const rows: Array<T> = [];
      parseByteRows<T>(bytes, coreOptions, row => rows.push(row));
      return rows;
    }
  }
  return coreParse<T>(bytes, coreOptions);
}

function checkDispatchSignal(signal?: AbortSignal): void {
  // A worker constructor can abort synchronously after acquisition cleared the idle timer.
  if (signal?.aborted) {
    scheduleIdleTerminate();
    throw createAbortError(signal);
  }
}

function cancelRequest(worker: Worker, id: number): void {
  try {worker.postMessage({ type: "cancel", id } satisfies ClientToWorkerMessage);}
  catch { /* Worker may have been terminated. */ }
}

function requestWorkerParse<T>(
  worker: Worker, message: Extract<ClientToWorkerMessage, { type: "parse" }>, transfer: Array<Transferable>, signal?: AbortSignal
): Promise<T> {
  return new Promise((resolve, reject) => {
    checkDispatchSignal(signal);
    const { id } = message;
    const release = () => {
      pendingRequests.delete(id);
      signal?.removeEventListener("abort", abort);
      scheduleIdleTerminate();
    };
    const fail = (error: unknown) => { release(); reject(error); };
    const abort = () => {
      cancelRequest(worker, id);
      fail(createAbortError(signal));
      if (poolIsIdle()) {terminatePool();}
    };
    pendingRequests.set(id, {
      receive(reply) {
        if (reply.type === "parse-result") {
          release();
          resolve(reply.rows as T);
        } else if (reply.type === "slice-unsafe") {
          fail(message.packColumns ? SLICE_UNSAFE_SENTINEL : new Error("Unsafe parallel slice boundary"));
        }
      },
      reject: fail,
    });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      worker.postMessage(message, transfer);
    } catch (error) {
      fail(error);
    }
  });
}

function getParseWorkers(url: URL, timeout: number, count: number): Array<Worker> {
  try {
    return getOrCreateWorkerPool(url, timeout, count);
  } catch (error) {
    throw new WorkerStartupError(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

const SLICE_UNSAFE_SENTINEL = /*#__PURE__*/ Symbol("slice-unsafe");

async function parseColumnsInWorkerPool(
  workers: Array<Worker>,
  input: Blob | Uint8Array,
  plan: ParallelSlicePlan,
  signal?: AbortSignal
): Promise<ClientColumns | typeof SLICE_UNSAFE_SENTINEL> {
  checkDispatchSignal(signal);
  const { slices, workerOptions, delimCode } = plan;
  const ids: Array<number> = [];
  const cancelPending = (error: Error) => {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const request = pendingRequests.get(id);
      if (!request) {continue;}
      cancelRequest(workers[i]!, id);
      request.reject(error);
    }
  };
  const abort = () => {
    cancelPending(createAbortError(signal));
    if (poolIsIdle()) {terminatePool();}
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const parts = await Promise.all(slices.map(([start, end], i) => {
      const { payload, transfer } = makeSlicePayload(input, start, end);
      const id = allocateRequestId();
      ids.push(id);
      return requestWorkerParse<ColumnarPart>(workers[i]!, {
        type: "parse", id, payload, options: workerOptions, packColumns: true,
        checkBoundary: i < slices.length - 1, delimCode,
      }, transfer);
    }));
    return await mergeColumnarResults(parts, signal);
  } catch (error) {
    cancelPending(error instanceof Error ? error : createAbortError());
    throwIfAborted(signal);
    if (error === SLICE_UNSAFE_SENTINEL) {return error;}
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    scheduleIdleTerminate();
  }
}

/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export async function parse<T = Record<string, any>>(
  input: ClientCSVInput,
  options: ClientCSVOptions & { header: true | ReadonlyArray<string> }
): Promise<Array<T>>;
export async function parse<T = Array<any>>(
  input: ClientCSVInput,
  options?: ClientCSVOptions & { header?: false }
): Promise<Array<T>>;
export async function parse<T = any>(
  input: ClientCSVInput,
  options?: ClientCSVOptions
): Promise<Array<T>>;
/* oxlint-enable typescript/no-explicit-any */
export async function parse<T = unknown>(
  input: ClientCSVInput,
  options?: ClientCSVOptions
): Promise<Array<T>> {
  const signal = options?.signal;
  throwIfAborted(signal);
  if (!isClientBufferInput(input)) {
    throw new Error("Incompatible format!");
  }

  const useWorker = shouldUseWorker(input, options);
  const coreOptions = extractCoreOptions(options);

  if (!useWorker) {
    return maybePackColumnarStrings(
      await parseOnMainThread<T>(input, coreOptions, signal),
      options
    );
  }

  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const workerUrl = resolveWorkerUrl(options?.workerUrl);

  try {
    if (coreOptions.layout !== "columns") {
      const preloadCount = getPreloadPoolWorkerCount(input, coreOptions, workerUrl);
      if (preloadCount > 0) {
        const workers = getParseWorkers(workerUrl, idleTimeoutMs, preloadCount);
        if (usingBundledWorkers(workers)) {
          const rows: Array<T> = [];
          await readWorkerSlices<T>(workers, input, coreOptions, workerUrl, idleTimeoutMs, signal, "preload", rows).next();
          return rows;
        }
      }
    }

    const plan = await planParallelSlices(input, coreOptions, signal);
    throwIfAborted(signal);
    if (plan && (isBlobInput(input) || input instanceof Uint8Array)) {
      const columnar = coreOptions.layout === "columns";
      const workers = getParseWorkers(workerUrl, idleTimeoutMs, plan.slices.length);
      if (columnar) {
        const columns = await parseColumnsInWorkerPool(workers, input, plan, signal);
        if (columns !== SLICE_UNSAFE_SENTINEL) {
          return maybePackColumnarStrings(columns as Array<T>, options);
        }
      } else {
        const rows: Array<T> = [];
        await readWorkerSlices<T>(workers, input, coreOptions, workerUrl, idleTimeoutMs, signal, plan, rows).next();
        return rows;
      }
    }
    const { payload, transfer } = prepareWorkerPayload(input, signal);
    const worker = getParseWorkers(workerUrl, idleTimeoutMs, 1)[0]!;
    if (coreOptions.layout === "columns") {
      const part = await requestWorkerParse<ColumnarPart>(
        worker,
        { type: "parse", id: allocateRequestId(), payload, options: coreOptions, packColumns: true },
        transfer,
        signal
      );
      return (await mergeColumnarResults([part], signal)) as Array<T>;
    }
    return await requestWorkerParse<Array<T>>(
      worker,
      { type: "parse", id: allocateRequestId(), payload, options: coreOptions },
      transfer,
      signal
    );
  } catch (error) {
    if (options?.worker === true || !(error instanceof WorkerStartupError)) {throw error;}
    return maybePackColumnarStrings(
      await parseOnMainThread<T>(input, coreOptions, signal),
      options
    );
  }
}

async function* inlineChunks(input: ClientCSVInput, signal?: AbortSignal) {
  const size = isBlobInput(input) ? input.size : input.length;
  const chunkSize = 64 * 1024;
  let startTime = performance.now();
  for (let offset = 0; offset < size; offset += chunkSize) {
    throwIfAborted(signal);
    const end = offset + chunkSize;
    if (isBlobInput(input)) {
      const buffer = await input.slice(offset, end).arrayBuffer();
      throwIfAborted(signal);
      yield new Uint8Array(buffer);
    } else {
      yield typeof input === "string" ? input.slice(offset, end) : input.subarray(offset, end);
    }
    if (performance.now() - startTime >= 4) {
      await yieldMacrotask();
      startTime = performance.now();
    }
  }
}

interface SliceStreamSlot<T> {
  id: number;
  worker: Worker;
  batches: Array<Array<T> | PackedRows | SpanBatch | undefined>;
  batchHead: number;
  done: boolean;
  unsafeOffset?: number;
  headOffset: number;
  error?: Error;
  creditEnabled: boolean;
  consumedSinceRefill: number;
}

type StreamMetaHandler = (message: Extract<WorkerToClientMessage, { type: "stream-meta" }>) => void;

function registerStreamSlot<T>(
  id: number, worker: Worker, wake: () => void, onMeta?: StreamMetaHandler
): SliceStreamSlot<T> {
  const slot: SliceStreamSlot<T> = {
    id, worker, batches: [], batchHead: 0, done: false, headOffset: 0,
    creditEnabled: isBundledWorker(worker), consumedSinceRefill: 0,
  };
  const finish = () => {
    pendingRequests.delete(id);
    slot.done = true;
    wake();
  };
  pendingRequests.set(id, {
    receive(reply) {
      switch (reply.type) {
        case "stream-meta":
          onMeta?.(reply);
          if (!reply.canSplit) {finish();}
          break;
        case "stream-batch":
          if (reply.headOffset !== undefined) {slot.headOffset = reply.headOffset;}
          slot.batches.push(reply.rows as Array<T> | PackedRows | SpanBatch);
          wake();
          break;
        case "slice-unsafe":
          slot.unsafeOffset = reply.offset ?? 0;
          finish();
          break;
        case "stream-end":
          finish();
          break;
        default:
          break;
      }
    },
    reject(error) {
      slot.error = error;
      finish();
    },
  });
  return slot;
}

function cancelSlots<T>(slots: Array<SliceStreamSlot<T>>, from: number): void {
  for (let i = from; i < slots.length; i++) {
    const slot = slots[i];
    if (!slot || slot.done) {continue;}
    slot.done = true;
    pendingRequests.delete(slot.id);
    cancelRequest(slot.worker, slot.id);
  }
}

function takeSlotBatch<T>(slot: SliceStreamSlot<T>): Array<T> | PackedRows | SpanBatch | undefined {
  const { batches } = slot;
  if (slot.batchHead >= batches.length) {return undefined;}
  const batch = batches[slot.batchHead]!;
  batches[slot.batchHead++] = undefined;
  if (slot.batchHead === batches.length) {
    batches.length = 0;
    slot.batchHead = 0;
  }
  if (slot.creditEnabled && !slot.done) {
    slot.consumedSinceRefill++;
    if (slot.consumedSinceRefill >= CREDIT_REFILL_BATCHES) {
      const count = slot.consumedSinceRefill;
      slot.consumedSinceRefill = 0;
      try {
        slot.worker.postMessage({ type: "stream-credit", id: slot.id, count } satisfies ClientToWorkerMessage);
      } catch {
        // The worker may already be terminated.
      }
    }
  }
  return batch;
}

interface SliceState {
  canSplit?: boolean;
  headers?: ReadonlyArray<string>;
  buildRow?: ReturnType<typeof createObjectRowBuilder>;
  workerOptions: CSVOptions;
  spanMasks?: SpanMaskState;
}
type RegisterSlot<T> = (
  index: number, id: number, onMeta?: StreamMetaHandler
) => SliceStreamSlot<T>;

function launchPreloadedSlices<T>(
  workers: Array<Worker>, input: Blob, coreOptions: CSVOptions, state: SliceState,
  sliceStarts: Array<number>, preloadIds: Array<number>, register: RegisterSlot<T>,
  cancelRange: (start: number) => void, wake: (i: number) => void
) {
  const count = workers.length;
  const totalSize = input.size;
  const s1 = MIN_SLICE_BYTES;
  sliceStarts[0] = 0;
  sliceStarts[1] = s1;
  for (let w = 2; w < count; w++) {
    sliceStarts[w] = s1 + Math.floor(((totalSize - s1) * (w - 1)) / (count - 1));
  }
  sliceStarts[count] = totalSize;
  let delimCode = 44;
  let launchedAll = false;
  const explicitCell = coreOptions.delimiter;
  const explicitLine = coreOptions.newline;
  const earlyLaunch =
    coreOptions.columns === undefined &&
    !Array.isArray(coreOptions.cast) &&
    explicitLine !== "\r" &&
    explicitCell !== undefined &&
    explicitCell.length === 1 &&
    explicitCell.charCodeAt(0) < 128 &&
    explicitCell.charCodeAt(0) !== 34;

  const sliceBlob = (w: number) => input.slice(sliceStarts[w], Math.min(totalSize, sliceStarts[w + 1]! + BOUNDARY_PROBE_BYTES));
  const launchWorkerSlot = (w: number, pid: number, opts: CSVOptions, code: number, rowWidth?: number) => {
    const id = allocateRequestId();
    register(w, id);
    const isLast = w === count - 1;
    const msg: ClientToWorkerMessage = {
      type: "stream",
      id,
      payload: pid < 0 ? sliceBlob(w) : undefined,
      preloadId: pid >= 0 ? pid : undefined,
      nominalEnd: isLast ? undefined : sliceStarts[w + 1]! - sliceStarts[w]!,
      trimHead: true,
      options: opts,
      batchSize: STREAM_BATCH_SIZE,
      initialCredits: INITIAL_PREFETCH_CREDITS,
      compactRows: true,
      rowWidth,
      checkBoundary: !isLast,
      delimCode: code,
    };
    workers[w]!.postMessage(msg);
  };

  const dispatchRemaining = () => {
    if (launchedAll) {return;}
    launchedAll = true;
    const projectCols = state.workerOptions.columns === undefined;
    const transportOpts = state.headers && projectCols
      ? { ...state.workerOptions, header: false }
      : state.workerOptions;
    const rowWidth = projectCols ? state.headers?.length : undefined;

    for (let w = 1; w < count; w++) {
      const pid = preloadIds[w]!;
      preloadIds[w] = -1;
      launchWorkerSlot(w, pid, transportOpts, delimCode, rowWidth);
    }
  };

  // Dispatch Slice 0 (head + parse) and preloads/early streams 1..count-1 simultaneously at t=0.
  const id0 = allocateRequestId();
  register(0, id0,
    (meta) => {
      state.canSplit = meta.canSplit;
      if (state.canSplit) {
        state.workerOptions = meta.options!;
        delimCode = meta.delimCode ?? 44;
        state.headers = meta.headers;
        if (state.headers && state.workerOptions.columns === undefined) {
          state.buildRow = createObjectRowBuilder(state.headers);
        }
        dispatchRemaining();
      } else {
        cancelRange(1);
      }
      wake(0);
    }
  );

  // Post slice 0 first so Chromium's Blob IPC services stream-head before large parallel slices.
  workers[0]!.postMessage({
    type: "stream-head",
    id: id0,
    payload: input.slice(0, Math.min(totalSize, s1 + BOUNDARY_PROBE_BYTES)),
    nominalEnd: s1,
    totalSize,
    options: coreOptions,
    batchSize: STREAM_BATCH_SIZE,
    initialCredits: MAX_INFLIGHT_BATCHES,
    compactRows: true,
    checkBoundary: true,
  });

  if (earlyLaunch) {
    launchedAll = true;
    const code = explicitCell.charCodeAt(0);
    const earlyOpts = { ...coreOptions, header: false as const, delimiter: explicitCell };
    for (let w = 1; w < count; w++) {
      preloadIds[w] = -1;
      launchWorkerSlot(w, -1, earlyOpts, code, undefined);
    }
  } else {
    for (let w = 1; w < count; w++) {
      const pid = allocateRequestId();
      preloadIds[w] = pid;
      workers[w]!.postMessage({
        type: "preload",
        id: pid,
        payload: sliceBlob(w),
      });
    }
  }

}

type SliceSource = ParallelSlicePlan | "preload" | "single";
type ConsumeBatch<T> = (batch: Array<T> | PackedRows | SpanBatch, state: SliceState) => void;

// The three transports share ordered draining, cancellation and frame budgeting.
// Only preload needs worker-reported header and boundary offsets.
async function* readWorkerSlices<T>(
  workers: Array<Worker>, input: ClientCSVInput, coreOptions: CSVOptions, workerUrl: URL,
  idleTimeoutMs: number, signal: AbortSignal | undefined, source: SliceSource,
  target?: Array<T>, consume?: ConsumeBatch<T>
): AsyncIterableIterator<Array<T>> {
  checkDispatchSignal(signal);
  const preload = source === "preload";
  const count = workers.length;
  const slots = new Array<SliceStreamSlot<T>>(count);
  const sliceStarts: Array<number> = [];
  const preloadIds: Array<number> = [];
  const state: SliceState = {
    canSplit: preload ? undefined : true, workerOptions: coreOptions,
    spanMasks: preload ? { otherMask: 0, numMask: 0, boolMask: 0, dictMask: 0 } : undefined,
  };
  let waiter: (() => void) | undefined;
  let waitingSlot = 0;
  let failure: Error | undefined;
  const wake = (i: number) => {
    if (waiter && (i === waitingSlot || i < 0)) {
      const resolve = waiter;
      waiter = undefined;
      resolve();
    }
  };
  const wait = (i: number) => new Promise<void>(resolve => { waitingSlot = i; waiter = resolve; });
  const cancelRange = (from: number) => {
    for (let w = 1; w < preloadIds.length; w++) {
      const id = preloadIds[w]!;
      if (id >= 0) {
        preloadIds[w] = -1;
        try { workers[w]!.postMessage({ type: "cancel-preload", id } satisfies ClientToWorkerMessage); }
        catch { /* Worker has already terminated. */ }
      }
    }
    cancelSlots(slots, from);
  };
  const register: RegisterSlot<T> = (i, id, onMeta) =>
    slots[i] = registerStreamSlot<T>(id, workers[i]!, () => wake(i), onMeta);

  const fail = (error: Error) => {
    failure = error;
    release();
    wake(-1);
  };
  const release = () => {
    if (!activeStreams.delete(fail)) {return;}
    cancelRange(0);
    signal?.removeEventListener("abort", abort);
    scheduleIdleTerminate();
  };
  const abort = () => {
    fail(createAbortError(signal));
    if (poolIsIdle()) {terminatePool();}
  };
  activeStreams.add(fail);
  signal?.addEventListener("abort", abort, { once: true });

  let retry = -1;
  try {
    if (preload) {
      launchPreloadedSlices(workers, input as Blob, coreOptions, state, sliceStarts, preloadIds, register, cancelRange, wake);
      while (state.canSplit === undefined && !failure && !slots[0]!.error) {await wait(0);}
      if (failure) {throw failure;}
      if (slots[0]!.error) {throw slots[0]!.error;}
      if (!state.canSplit) {retry = 0;}
    } else if (source === "single") {
      const { payload, transfer } = prepareWorkerPayload(input, signal);
      const id = allocateRequestId();
      register(0, id);
      workers[0]!.postMessage({
        type: "stream", id, payload, options: coreOptions, batchSize: STREAM_BATCH_SIZE,
        initialCredits: isBundledWorker(workers[0]!) ? MAX_INFLIGHT_BATCHES : undefined,
      } satisfies ClientToWorkerMessage, transfer);
    } else {
      const { slices, workerOptions, delimCode } = source;
      const headers = Array.isArray(workerOptions.header) && workerOptions.columns === undefined ? Array.from(workerOptions.header) : undefined;
      state.headers = headers;
      state.buildRow = headers && createObjectRowBuilder(headers);
      state.workerOptions = workerOptions;
      const options = headers ? { ...workerOptions, header: false } : workerOptions;
      for (let i = 0; i < count; i++) {
        const [start, end] = slices[i]!;
        sliceStarts[i] = start;
        const id = allocateRequestId();
        const { payload, transfer } = makeSlicePayload(input as Blob | Uint8Array, start, end);
        register(i, id);
        const bundled = isBundledWorker(workers[i]!);
        workers[i]!.postMessage({
          type: "stream", id, payload, options, batchSize: STREAM_BATCH_SIZE,
          initialCredits: bundled ? (i === 0 ? MAX_INFLIGHT_BATCHES : INITIAL_PREFETCH_CREDITS) : undefined,
          compactRows: bundled, rowWidth: headers?.length, checkBoundary: i < count - 1, delimCode,
        } satisfies ClientToWorkerMessage, transfer);
      }
    }

    let turnStart = performance.now();
    for (let i = 0; i < count && retry < 0; i++) {
      const slot = slots[i]!;
      if (i > 0 && slot.creditEnabled && !slot.done && MAX_INFLIGHT_BATCHES > INITIAL_PREFETCH_CREDITS) {
        try {
          slot.worker.postMessage({
            type: "stream-credit",
            id: slot.id,
            count: MAX_INFLIGHT_BATCHES - INITIAL_PREFETCH_CREDITS,
          } satisfies ClientToWorkerMessage);
        } catch {
          // The worker may already be terminated.
        }
      }
      let checkWidth = preload && i > 0;
      for (;;) {
        if (failure) {throw failure;}
        let batch = takeSlotBatch(slot);
        if (batch) {
          throwIfAborted(signal);
          if (checkWidth && state.headers && !Array.isArray(batch) && batch.width !== state.headers.length) {
            retry = sliceStarts[i]! + slot.headOffset;
            break;
          }
          checkWidth = false;
          if (consume) {
            consume(batch, state);
            if (!Array.isArray(batch)) {batch.text = "";}
            batch = undefined;
          } else {
            const rows = materializeBatch(batch, state.buildRow, state.headers, state.spanMasks, target);
            if (!Array.isArray(batch)) {batch.text = "";}
            batch = undefined;
            if (!target) {yield rows;}
          }
          if (source !== "single" && performance.now() - turnStart >= STREAM_FRAME_BUDGET_MS) {
            await yieldMacrotask();
            throwIfAborted(signal);
            turnStart = performance.now();
          }
        } else if (slot.error) {
          throw slot.error;
        } else if (slot.unsafeOffset !== undefined) {
          if (source === "single") {throw new Error("Unsafe parallel slice boundary");}
          retry = sliceStarts[i]! + (preload ? slot.unsafeOffset : 0);
          break;
        } else if (slot.done) {
          break;
        } else {
          await wait(i);
          turnStart = performance.now();
        }
      }
    }
  } finally {
    release();
  }
  if (retry >= 0) {
    throwIfAborted(signal);
    const worker = getParseWorkers(workerUrl, idleTimeoutMs, 1);
    const remainder = !retry ? input : input instanceof Uint8Array ? input.subarray(retry) : input.slice(retry);
    const options = state.canSplit && state.headers ? { ...state.workerOptions, header: state.headers } : state.workerOptions;
    // A single worker returns complete rows with the requested headers.
    yield* readWorkerSlices<T>(worker, remainder, options, workerUrl, idleTimeoutMs, signal, "single", target, consume);
  }
}

async function* streamBatches<T>(
  input: ClientCSVInput, options?: ClientCSVOptions
): AsyncIterableIterator<Array<T>> {
  const signal = options?.signal;
  throwIfAborted(signal);
  if (!isClientBufferInput(input)) {
    throw new Error("Incompatible format!");
  }
  const core = extractCoreOptions(options);
  const useWorker = shouldUseWorker(input, options);
  if (useWorker) {
    const timeout = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const url = resolveWorkerUrl(options?.workerUrl);
    let emitted = false;
    try {
      const preloadCount = getPreloadPoolWorkerCount(input, core, url);
      if (preloadCount > 0) {
        const workers = getParseWorkers(url, timeout, preloadCount);
        if (usingBundledWorkers(workers)) {
          for await (const batch of readWorkerSlices<T>(workers, input, core, url, timeout, signal, "preload")) {
            emitted = true;
            yield batch;
          }
          return;
        }
      }

      const plan = await planParallelSlices(input, core, signal);
      throwIfAborted(signal);
      let batches: AsyncIterableIterator<Array<T>>;
      if (plan && (isBlobInput(input) || input instanceof Uint8Array)) {
        batches = readWorkerSlices<T>(getParseWorkers(url, timeout, plan.slices.length), input, core, url, timeout, signal, plan);
      } else {
        batches = readWorkerSlices<T>(getParseWorkers(url, timeout, 1), input, core, url, timeout, signal, "single");
      }
      for await (const batch of batches) {
        emitted = true;
        yield batch;
      }
      return;
    } catch (error) {
      if (options?.worker === true || emitted || !(error instanceof WorkerStartupError)) {throw error;}
    }
  }
  yield* fallbackBatches<T>(input, core, signal);
}

async function* fallbackBatches<T>(
  input: ClientCSVInput, core: CSVOptions, signal?: AbortSignal
): AsyncIterableIterator<Array<T>> {
  throwIfAborted(signal);
  if (typeof input !== "string" && estimateByteSize(input) < WASM_CROSSOVER_BYTES) {
    // A complete small byte input uses the core text decoder, including its BOM rules.
    yield await parseOnMainThread<T>(input, { ...core, layout: "rows" }, signal);
    return;
  }
  if (typeof input !== "string" && core.limit === undefined &&
      (!hasStandardDelimiters(core) || getWASMSIMDScanner() === null)) {
    const size = estimateByteSize(input);
    const skip = Math.floor(core.skip ?? 0);
    if (skip > 0) {
      // Resolve the skip against the original bytes before sampling the new header.
      let end = Math.min(size, HEAD_SAMPLE_BYTES);
      while (end > 0) {
        const prefix = await readByteRange(input, 0, end, signal);
        const skipped = skipRowsBytes(prefix, skip, false, false, core.newline);
        if (skipped.remaining === 0 && (!skipped.pendingCR || end === size)) {
          const remaining = isBlobInput(input) ? input.slice(skipped.offset) : input.subarray(skipped.offset);
          yield* fallbackBatches<T>(remaining, { ...core, skip: 0 }, signal);
          return;
        }
        if (end === size) {return;}
        end = Math.min(size, end * 2);
      }
      return;
    }
    const header = await readSliceHeader(input, core, size, signal, true);
    if (header) {
      // The no-WASM byte parser handles field-leading BOMs differently from
      // decoding a whole text stream. Parse complete records with that same engine.
      const options: ResolvedParseOptions = {
        header: header.workerOptions.header ?? true,
        cast: header.workerOptions.cast ?? true,
        lineDelimiter: header.workerOptions.newline || "\r\n",
        cellDelimiter: header.workerOptions.delimiter || ",",
        columns: header.workerOptions.columns,
        layout: "rows",
        skip: header.workerOptions.skip,
        limit: header.workerOptions.limit,
      };
      let startTime = performance.now();
      const firstOptions = { ...options, header: core.header ?? true };
      let seenContent = false;
      for (let offset = 0; offset < size;) {
        let end = Math.min(size, Math.max(offset + HEAD_SAMPLE_BYTES, header.dataStart + 1));
        let bytes = await readByteRange(input, offset, end, signal);
        while (end < size) {
          const cut = header.framer.recordEnd(bytes, offset === 0 ? header.bomOffset : 0, false);
          if (cut > 0 && (offset > 0 || (cut >= header.dataStart && hasContent(bytes, 0, cut)))) {
            bytes = bytes.subarray(0, cut);
            break;
          }
          end = Math.min(size, offset + 2 * (end - offset));
          bytes = await readByteRange(input, offset, end, signal);
        }
        const chunkOptions = offset === 0 ? firstOptions : options;
        if (hasContent(bytes)) {
          seenContent = true;
          yield parseBytesJS(bytes, chunkOptions, DEFAULT_DESERIALIZE) as Array<T>;
        } else if (seenContent) {
          // The file is nonblank, so whitespace records in this ASCII chunk count.
          // The core chunk reader has no whole-file blank-input shortcut.
          const rows: Array<T> = [];
          const state = createStringStreamState(chunkOptions, row => rows.push(row as T));
          parseStringChunk(new TextDecoder().decode(bytes), chunkOptions, DEFAULT_DESERIALIZE, state);
          yield rows;
        }
        offset += bytes.length;
        if (performance.now() - startTime >= 4) {
          await yieldMacrotask();
          startTime = performance.now();
        }
      }
      return;
    }
    // A header-only or whitespace-only input needs the full byte parser to classify it.
    yield await parseOnMainThread<T>(input, { ...core, layout: "rows" }, signal);
    return;
  }
  let chunk: Array<T> = [];
  for await (const row of coreStreamParse<T>(inlineChunks(input, signal), core)) {
    throwIfAborted(signal);
    chunk.push(row);
    if (chunk.length >= 512) {
      yield chunk;
      chunk = [];
    }
  }
  if (chunk.length > 0) {yield chunk;}
}

function iterateRows<T>(
  batches: AsyncIterableIterator<Array<T>>,
  signal?: AbortSignal
): AsyncIterableIterator<T> {
  let current: Array<T> | null = null;
  let index = 0;
  let finished = false;
  const doneResult: IteratorResult<T> = { value: undefined, done: true };

  let pending: Promise<IteratorResult<T>> | undefined;
  const drainNext = async (): Promise<IteratorResult<T>> => {
    for (;;) {
      const res = await batches.next();
      if (res.done) {
        finished = true;
        current = null;
        return doneResult;
      }
      const batch = res.value;
      if (batch.length > 0) {
        if (signal?.aborted) {
          finished = true;
          current = null;
          void batches.return?.();
          throw createAbortError(signal);
        }
        current = batch.length > 1 ? batch : null;
        index = 1;
        return { value: batch[0]!, done: false };
      }
    }
  };

  const pull = (): Promise<IteratorResult<T>> => {
    if (finished) {return Promise.resolve(doneResult);}
    if (current !== null) {
      if (signal?.aborted) {
        finished = true;
        current = null;
        void batches.return?.();
        return Promise.reject(createAbortError(signal));
      }
      const value = current[index++]!;
      if (index >= current.length) {current = null;}
      return Promise.resolve({ value, done: false });
    }
    return drainNext();
  };

  const iterator: AsyncIterableIterator<T> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    next(): Promise<IteratorResult<T>> {
      // Only batch reads and overlapping pulls need a promise chain.
      if (!pending && (current || finished)) {return pull();}
      const result = pending ? pending.then(pull, pull) : pull();
      pending = result;
      const clear = () => {if (pending === result) {pending = undefined;}};
      void result.then(clear, clear);
      return result;
    },
    async return(): Promise<IteratorResult<T>> {
      finished = true;
      current = null;
      await batches.return?.();
      return doneResult;
    },
    async throw(err?: unknown): Promise<IteratorResult<T>> {
      finished = true;
      current = null;
      if (batches.throw) {
        await batches.throw(err);
      } else {
        await batches.return?.();
      }
      return doneResult;
    },
  };
  return iterator;
}

async function consumeStreamWithCallback<T>(
  batches: AsyncIterableIterator<Array<T>>, callback: (row: T, index: number) => void, signal?: AbortSignal, index = 0
): Promise<void> {
  for await (const batch of batches) {
    for (const row of batch) {
      throwIfAborted(signal);
      callback(row, index++);
    }
  }
}

async function* withAbortSignal(
  source: ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>,
  signal: AbortSignal
): AsyncIterableIterator<Uint8Array | string> {
  throwIfAborted(signal);
  if (isReadableStreamInput(source)) {
    const reader = source.getReader();
    let completed = false;
    const onAbort = () => {
      void reader.cancel(createAbortError(signal)).catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        throwIfAborted(signal);
        let res: Awaited<ReturnType<typeof reader.read>>;
        try {
          res = await reader.read();
        } catch (error) {
          throwIfAborted(signal);
          throw error;
        }
        throwIfAborted(signal);
        if (res.done) {
          completed = true;
          return;
        }
        if (res.value !== undefined) {
          yield res.value;
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!completed) {
        try {await reader.cancel();} catch { /* ignore cancel failures */ }
      }
      reader.releaseLock();
    }
  }
  const iter = source[Symbol.asyncIterator]();
  let completed = false;
  try {
    for (;;) {
      throwIfAborted(signal);
      let next: IteratorResult<Uint8Array | string>;
      try {
        next = await iter.next();
      } catch (error) {
        throwIfAborted(signal);
        throw error;
      }
      throwIfAborted(signal);
      if (next.done) {
        completed = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!completed && typeof iter.return === "function") {
      await iter.return();
    }
  }
}

async function* syncIterableToAsync(
  source: Iterable<Uint8Array | string>,
  signal?: AbortSignal
): AsyncIterableIterator<Uint8Array | string> {
  throwIfAborted(signal);
  for (const chunk of source) {
    throwIfAborted(signal);
    yield chunk;
  }
}

function streamExternalSource<T>(
  input: Exclude<ClientCSVStreamInput, ClientCSVInput>,
  core: CSVOptions,
  signal: AbortSignal | undefined,
  onRow: ((record: T, index: number) => void) | undefined
): AsyncIterableIterator<T> | Promise<void> {
  const isAsync = isReadableStreamInput(input) || isAsyncIterableInput(input);
  if (!isAsync && !isSyncIterableInput(input)) {
    throw new Error("Incompatible format!");
  }
  if (isAsync && !signal) {
    return onRow
      ? coreStreamParse<T>(input, core, onRow)
      : coreStreamParse<T>(input, core);
  }
  const source = isAsync
    ? withAbortSignal(input, signal!)
    : syncIterableToAsync(input, signal);
  if (onRow) {
    return (async () => {
      throwIfAborted(signal);
      const wrapped = signal
        ? (row: T, index: number) => {
            throwIfAborted(signal);
            onRow(row, index);
          }
        : onRow;
      await coreStreamParse<T>(source, core, wrapped);
      throwIfAborted(signal);
    })();
  }
  return (async function* (): AsyncIterableIterator<T> {
    throwIfAborted(signal);
    for await (const row of coreStreamParse<T>(source, core)) {
      throwIfAborted(signal);
      yield row;
    }
    throwIfAborted(signal);
  })();
}

/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export function stream<T = Record<string, any>>(
  input: ClientCSVStreamInput,
  options: ClientCSVOptions & { header: true | ReadonlyArray<string> }
): AsyncIterableIterator<T>;
export function stream<T = Array<any>>(
  input: ClientCSVStreamInput,
  options?: ClientCSVOptions & { header?: false }
): AsyncIterableIterator<T>;
export function stream<T = any>(
  input: ClientCSVStreamInput,
  callback: (record: T, index: number) => void
): Promise<void>;
export function stream<T = Record<string, any>>(
  input: ClientCSVStreamInput,
  options: ClientCSVOptions & { header: true | ReadonlyArray<string> },
  callback: (record: T, index: number) => void
): Promise<void>;
export function stream<T = any>(
  input: ClientCSVStreamInput,
  options: ClientCSVOptions,
  callback: (record: T, index: number) => void
): Promise<void>;
export function stream<T = any>(
  input: ClientCSVStreamInput,
  options?: ClientCSVOptions
): AsyncIterableIterator<T>;
/* oxlint-enable typescript/no-explicit-any */
export function stream<T = unknown>(
  input: ClientCSVStreamInput,
  optionsOrCallback?: ClientCSVOptions | ((record: T, index: number) => void),
  callback?: (record: T, index: number) => void
): AsyncIterableIterator<T> | Promise<void> {
  const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;
  const onRow = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
  if (!isClientBufferInput(input)) {
    return streamExternalSource<T>(input, extractCoreOptions(options), options?.signal, onRow);
  }
  const useWorker = shouldUseWorker(input, options);
  if (options?.worker !== true && !useWorker) {
    const core = extractCoreOptions(options);
    const signal = options?.signal;
    const smallBytes = typeof input !== "string" && estimateByteSize(input) < WASM_CROSSOVER_BYTES;
    if (smallBytes && onRow) {
      return readByteRange(input, 0, estimateByteSize(input), signal).then(bytes => {
        throwIfAborted(signal);
        coreStreamParse<T>(bytes, { ...core, layout: "rows" }, signal ? (row, index) => {
          throwIfAborted(signal);
          onRow(row, index);
        } : onRow);
      });
    }
    if (!signal && !smallBytes &&
        (typeof input === "string" || (hasStandardDelimiters(core) && getWASMSIMDScanner() !== null))) {
      const source = isBlobInput(input) ? input.stream() : inlineChunks(input);
      return onRow ? coreStreamParse<T>(source, core, onRow) : coreStreamParse<T>(source, core);
    }
  }
  if (onRow && useWorker && isBlobInput(input)) {
    const signal = options?.signal;
    const core = extractCoreOptions(options);
    const timeout = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const url = resolveWorkerUrl(options?.workerUrl);
    const preloadCount = getPreloadPoolWorkerCount(input, core, url);
    if (preloadCount > 0) {
      return (async () => {
        throwIfAborted(signal);
        try {
          const workers = getParseWorkers(url, timeout, preloadCount);
          if (usingBundledWorkers(workers)) {
            let rowIndex = 0;
            const emit = signal ? (row: T, index: number) => { throwIfAborted(signal); onRow(row, index); } : onRow;
            await readWorkerSlices<T>(workers, input, core, url, timeout, signal, "preload", undefined, (batch, state) => {
              rowIndex = emitBatchWithCallback(batch, emit, rowIndex, state.buildRow, state.headers, state.spanMasks);
            }).next();
            return;
          }
        } catch (error) {
          if (options?.worker === true || !(error instanceof WorkerStartupError)) {throw error;}
          await consumeStreamWithCallback(fallbackBatches<T>(input, core, signal), onRow, signal);
          return;
        }
        await consumeStreamWithCallback(streamBatches<T>(input, options), onRow, signal);
      })();
    }
  }
  const batches = streamBatches<T>(input, options);
  return onRow
    ? consumeStreamWithCallback(batches, onRow, options?.signal)
    : iterateRows(batches, options?.signal);
}
