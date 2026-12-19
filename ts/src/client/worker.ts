import {
  escapeQuotes,
  escapeTemplateText,
  encodeHeaderRow,
  writeInt32,
  createF64ByteWriter,
  hashF64Slot,
  F64_CACHE_SLOTS,
} from "../encode-fields";
import type { F64ByteWriter } from "../encode-fields";
import { parse } from "../parse/index";
import { parse as streamParse } from "../stream";
import {
  CAST_LEAD,
  DEFAULT_DESERIALIZE,
  parseBooleanFromBytes,
  parseNumberFromBytes,
} from "../parse/cast";
import { detectCellDelimiterBytes, detectLineDelimiterBytes } from "../parse/detect";
import { parseBytesJS } from "../parse/bytes";
import { getWASMSIMDScanner, WASM_CHUNK_SIZE, WASM_CROSSOVER_BYTES, WASM_INPUT_OFFSET } from '../parse/wasm-simd';
import type { WASMSIMDScanner } from '../parse/wasm-simd';
import {
  createColumnarEncodeSession,
  createEncodeSession,
  DEFAULT_SERIALIZE,
} from "../stringify";
import type { CSVColumnData, CSVOptions, ResolvedEncodeOptions } from "../types";

const SPAN_DICT = 0x3f_fb;
const SPAN_FALSE = 0x3f_fc;
const SPAN_TRUE = 0x3f_fd;
const SPAN_NUM = 0x3f_fe;
const SPAN_OTHER_LEN = 0x3f_ff;

/** Packed WASM chunk spans: `(localStart << 14) | len`, `(dictId << 14) | SPAN_DICT`, booleans (`SPAN_FALSE`/`SPAN_TRUE`), `SPAN_NUM` (`nums`), or `SPAN_OTHER_LEN` (`other`). */
export interface SpanBatch {
  width: number;
  text: string;
  spans: Uint32Array;
  nums?: Float64Array;
  other: Array<unknown>;
  dict?: Array<string>;
  numMask: number;
  boolMask: number;
  otherMask: number;
  dictMask?: number;
}

export interface PackedStrings {
  text: string;
  lengths: Uint8Array | Uint32Array;
}

/** Row-major UTF-16 lengths. 0xffff consumes the next non-string value. */
export interface PackedRows {
  width: number;
  lengths: Uint16Array;
  text: string;
  other: Array<unknown>;
}

export interface PackedStringChunk {
  kind: "str";
  data: Uint8Array;
  offsets: Uint32Array;
  length: number;
}

export interface PackedBoolChunk {
  kind: "bool";
  bits: Uint8Array;
  length: number;
}

export type ColumnPart = CSVColumnData | PackedStringChunk | PackedBoolChunk;

export type EncodeColumnSlice = Float64Array | ReadonlyArray<unknown> | PackedStrings;

export type EncodePayload =
  | { type: "encode"; data: ReadonlyArray<unknown>; keys?: ReadonlyArray<string> }
  | {
      type: "encode-columnar";
      columns: ReadonlyArray<EncodeColumnSlice>;
      keys?: ReadonlyArray<string>;
      rowCount: number;
      tags?: string;
    }
  | {
      type: "encode-flat";
      numCols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>;
      cells: ReadonlyArray<unknown>;
      colMap?: ReadonlyArray<number>;
      stride?: number;
      tags?: string;
      keys?: ReadonlyArray<string>;
      rowCount: number;
    };

export type ClientToWorkerMessage =
  | {
      type: "parse";
      id: number;
      payload: string | ArrayBuffer | Blob;
      options: CSVOptions;
      packColumns?: boolean;
      checkBoundary?: boolean;
      delimCode?: number;
    }
  | {
      type: "preload";
      id: number;
      payload: Blob;
    }
  | {
      type: "cancel-preload";
      id: number;
    }
  | {
      type: "stream-head";
      id: number;
      payload: Blob;
      nominalEnd: number;
      totalSize: number;
      options: CSVOptions;
      batchSize: number;
      initialCredits?: number;
      compactRows?: boolean;
      checkBoundary?: boolean;
    }
  | {
      type: "stream";
      id: number;
      payload?: string | ArrayBuffer | Blob;
      preloadId?: number;
      nominalEnd?: number;
      trimHead?: boolean;
      options: CSVOptions;
      batchSize: number;
      initialCredits?: number;
      rowWidth?: number;
      compactRows?: boolean;
      checkBoundary?: boolean;
      delimCode?: number;
    }
  | {
      type: "stream-credit";
      id: number;
      count: number;
    }
  | (EncodePayload & {
      id: number;
      configId?: number;
      options?: CSVOptions;
      omitHeader?: boolean;
      prefixNewline?: boolean;
      blobResult?: boolean;
      stringResult?: boolean;
      boundary?: { prefix: string; suffix: string };
    })
  | {
      type: "cancel";
      id: number;
    };

export type WorkerToClientMessage =
  | {
      type: "parse-result";
      id: number;
      rows: unknown;
    }
  | {
      type: "encode-result";
      id: number;
      blob: Blob;
    }
  | { type: "encode-result"; id: number; buffer: ArrayBuffer }
  | { type: "encode-result"; id: number; text: string }
  | {
      type: "slice-unsafe";
      id: number;
      offset?: number;
    }
  | {
      type: "stream-meta";
      id: number;
      canSplit: boolean;
      options?: CSVOptions;
      delimCode?: number;
      headers?: Array<string>;
    }
  | {
      type: "stream-batch";
      id: number;
      rows: Array<unknown> | PackedRows | SpanBatch;
      startIndex: number;
      headOffset?: number;
    }
  | {
      type: "stream-end";
      id: number;
    }
  | {
      type: "error";
      id: number;
      message: string;
      name?: string;
      stack?: string;
    };

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<ClientToWorkerMessage>) => void) | null;
  postMessage(message: WorkerToClientMessage, transfer?: Array<Transferable>): void;
}

// oxlint-disable-next-line quality/no-chained-type-assertions -- DedicatedWorkerGlobalScope is not in DOM lib
const workerScope = self as unknown as WorkerScopeLike;
const activeParseIds = new Set<number>();
const cancelledIds = new Set<number>();

interface StreamCreditState {
  remaining: number;
  wake?: () => void;
}
const streamCredits = new Map<number, StreamCreditState>();

function initStreamCredits(id: number, initialCredits: number | undefined): StreamCreditState | undefined {
  if (initialCredits === undefined || initialCredits <= 0) {return undefined;}
  const state: StreamCreditState = { remaining: initialCredits };
  streamCredits.set(id, state);
  return state;
}

function consumeStreamCredit(id: number, state: StreamCreditState): Promise<boolean> | boolean {
  state.remaining--;
  if (state.remaining > 0) {return true;}
  if (cancelledIds.has(id)) {
    cancelledIds.delete(id);
    return false;
  }
  return new Promise<boolean>((resolve) => {
    state.wake = () => {
      state.wake = undefined;
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        resolve(false);
      } else {
        resolve(true);
      }
    };
  });
}

// Yield periodically during long single-worker streams so incoming "cancel" messages can
// interrupt without incurring yield latency on short parallel worker slices.
const YIELD_EVERY_BATCHES = 16;

let workerYieldChannel: MessageChannel | undefined;
let workerYieldQueue: Array<() => void> = [];

function yieldTurn(): Promise<void> {
  if (typeof MessageChannel === "undefined") {
    return Promise.resolve();
  }
  if (!workerYieldChannel) {
    workerYieldChannel = new MessageChannel();
    workerYieldChannel.port1.onmessage = () => {
      const q = workerYieldQueue;
      workerYieldQueue = [];
      for (let i = 0; i < q.length; i++) {q[i]!();}
    };
    const p1: unknown = workerYieldChannel.port1;
    const p2: unknown = workerYieldChannel.port2;
    (p1 as { unref?: () => void }).unref?.();
    (p2 as { unref?: () => void }).unref?.();
  }
  return new Promise<void>((resolve) => {
    workerYieldQueue.push(resolve);
    if (workerYieldQueue.length === 1) {
      workerYieldChannel!.port2.postMessage(null);
    }
  });
}

/**
 * Verifies that a byte slice starting at STATE_CELL_START contains no stray mid-field
 * quotes and does not end inside an open quoted field (which would mean the split point
 * landed inside a multiline quoted value). Fast-paths quote-free slices via indexOf(34).
 */
function checkSliceBoundarySafe(bytes: Uint8Array, delimCode: number): boolean {
  if (bytes.indexOf(34) < 0) {return true;}
  const lastQuote = bytes.lastIndexOf(34);
  // After ordinary field text a quote can only close a field or be literal.
  // With no further quotes the following physical newline ends a record.
  const prev = bytes[lastQuote - 1];
  if (prev !== undefined && prev !== delimCode && prev !== 34 && prev !== 10 && prev !== 13) {
    return true;
  }

  const len = bytes.length;
  // 0 = CELL_START, 1 = IN_CELL, 2 = IN_QUOTE, 3 = AFTER_QUOTE
  let state = 0;
  for (let i = 0; i < len; i++) {
    const b = bytes[i]!;
    if (state === 2) {
      if (b === 34) {
        if (i + 1 < len && bytes[i + 1] === 34) {
          i++;
        } else {
          state = 3;
        }
      }
      continue;
    }
    if (b === delimCode || b === 10 || b === 13) {
      state = 0;
      continue;
    }
    if (state === 0) {
      state = b === 34 ? 2 : 1;
    } else if (b === 34) {
      // Stray quote in unquoted cell or after closing quote — fall back to single-worker
      return false;
    }
  }
  return state !== 2;
}

/**
 * Deterministically locates a record-ending LF within `bytes[start..end)` using only bytes
 * inside that probe window, so adjacent workers sharing the same probe window agree on the
 * exact byte offset even across multiline quoted fields.
 * Returns the byte offset immediately after the LF, or -1 if no provably safe cut exists.
 */
function findBoundaryCut(bytes: Uint8Array, start: number, end: number, delimCode: number): number {
  const firstQuote = bytes.indexOf(34, start);
  if (firstQuote < 0 || firstQuote >= end) {
    const nl = bytes.indexOf(10, start);
    if (nl < 0 || nl + 1 >= end || bytes[nl + 1] === 0xef || !hasContent(bytes, nl + 1, end)) {
      return -1;
    }
    return nl + 1;
  }

  // Track all 4 possible parser states at `start` as a bitmask:
  // bit 0 = CELL_START, bit 1 = IN_CELL, bit 2 = IN_QUOTE, bit 3 = QUOTE_MAYBE_END.
  // Once all paths converge to {CELL_START} (mask === 1) at an LF, that LF is provably
  // outside quotes regardless of the unknown state before `start`.
  let mask = 0b1111;
  for (let i = start; i < end - 1; i++) {
    const b = bytes[i]!;
    let next = 0;
    if (b === 34) {
      if (mask & 0b0001) {next |= 0b0100;} // CELL_START -> IN_QUOTE
      if (mask & 0b0010) {next |= 0b0010;} // IN_CELL -> IN_CELL (literal quote)
      if (mask & 0b0100) {next |= 0b1000;} // IN_QUOTE -> QUOTE_MAYBE_END
      if (mask & 0b1000) {next |= 0b0100;} // QUOTE_MAYBE_END -> IN_QUOTE (escaped "")
    } else if (b === delimCode || b === 10 || b === 13) {
      if (mask & 0b1011) {next |= 0b0001;} // CELL_START / IN_CELL / QUOTE_MAYBE_END -> CELL_START
      if (mask & 0b0100) {next |= 0b0100;} // IN_QUOTE -> IN_QUOTE
    } else {
      if (mask & 0b1011) {next |= 0b0010;} // CELL_START / IN_CELL / QUOTE_MAYBE_END -> IN_CELL
      if (mask & 0b0100) {next |= 0b0100;} // IN_QUOTE -> IN_QUOTE
    }
    mask = next;
    if (b === 10 && mask === 1) {
      const cut = i + 1;
      if (bytes[cut] !== 0xef && hasContent(bytes, cut, end)) {
        return cut;
      }
    }
  }
  return -1;
}

async function resolvePayload(
  payload: string | ArrayBuffer | Blob
): Promise<string | Uint8Array> {
  if (typeof payload === "string") {return payload;}
  if (payload instanceof ArrayBuffer) {return new Uint8Array(payload);}
  return new Uint8Array(await payload.arrayBuffer());
}

function addTransferableBuffer(
  value: unknown,
  seen: Set<ArrayBuffer>,
  out: Array<Transferable>
): void {
  if (value instanceof ArrayBuffer) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
    return;
  }
  if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer) {
    if (!seen.has(value.buffer)) {
      seen.add(value.buffer);
      out.push(value.buffer);
    }
  }
}

function collectTransferables(value: unknown, isColumnar: boolean): Array<Transferable> {
  if (value === null || typeof value !== "object") {
    return [];
  }

  // Fast path: standard row arrays never contain transferable buffers.
  if (Array.isArray(value) && !isColumnar) {
    return [];
  }

  const seen = new Set<ArrayBuffer>();
  const out: Array<Transferable> = [];

  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    addTransferableBuffer(value, seen, out);
    return out;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      addTransferableBuffer(value[i], seen, out);
    }
    return out;
  }

  // Support columnar results (e.g. `{ col: Float64Array }` or nested objects).
  for (const prop of Object.values(value as Record<string, unknown>)) {
    if (prop === null || typeof prop !== "object") {continue;}
    if (prop instanceof ArrayBuffer || ArrayBuffer.isView(prop)) {
      addTransferableBuffer(prop, seen, out);
    } else if (!Array.isArray(prop)) {
      for (const nested of Object.values(prop as Record<string, unknown>)) {
        addTransferableBuffer(nested, seen, out);
      }
    }
  }

  return out;
}

function postError(id: number, err: unknown): void {
  if (err instanceof Error) {
    workerScope.postMessage({
      type: "error",
      id,
      message: err.message,
      name: err.name,
      stack: err.stack,
    });
    return;
  }
  workerScope.postMessage({
    type: "error",
    id,
    message: String(err),
  });
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8LossyDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Decode short UTF-8 cell slices in JS without crossing WebIDL, delegating >=4-byte or invalid bytes. */
function decodeUTF8CellFast(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  let i = start;
  while (i < end) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i++;
    } else if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < end) {
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) !== 0x80) {return utf8LossyDecoder.decode(bytes.subarray(start, end));}
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef && i + 2 < end) {
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        return utf8LossyDecoder.decode(bytes.subarray(start, end));
      }
      if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 >= 0xa0)) {
        return utf8LossyDecoder.decode(bytes.subarray(start, end));
      }
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      i += 3;
    } else {
      return utf8LossyDecoder.decode(bytes.subarray(start, end));
    }
  }
  return out;
}

// Non-ASCII cells travel separately in SpanBatch.other. Keep the shared text
// one byte per character, including in blocks that mix ASCII and UTF-8.
function decodeSpanText(scanner: WASMSIMDScanner, length: number): string {
  const { memoryU32, memoryU8, nonAsciiMap } = scanner;
  for (let offset = 0; offset < length; offset += 64) {
    if (nonAsciiMap[offset >>> 6] === 0) {continue;}
    const first = (WASM_INPUT_OFFSET + offset) >>> 2;
    for (let word = first; word < first + 16; word++) {
      memoryU32[word] = memoryU32[word]! & 0x7f_7f_7f_7f;
    }
  }
  return utf8LossyDecoder.decode(memoryU8.subarray(WASM_INPUT_OFFSET, WASM_INPUT_OFFSET + length));
}

const preloadBuffers = new Map<number, Promise<Uint8Array>>();
const HEAD_SAMPLE_BYTES = 64 * 1024;
const BOUNDARY_PROBE_BYTES = 4096;

function hasContent(bytes: Uint8Array, start = 0, end = bytes.length): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i]! > 32) {return true;}
  }
  return false;
}

function isRangeASCII(nonAsciiMap: Uint8Array, localStart: number, localEnd: number): boolean {
  if (localStart >= localEnd) {return true;}
  const b0 = localStart >>> 6;
  const b1 = (localEnd - 1) >>> 6;
  if (b0 === b1) {return nonAsciiMap[b0] === 0;}
  for (let b = b0; b <= b1; b++) {
    if (nonAsciiMap[b] !== 0) {return false;}
  }
  return true;
}

function isBytesASCII(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i]! >= 128) {return false;}
  }
  return true;
}

function isAllASCII(bytes: Uint8Array): boolean {
  const len = bytes.length;
  let i = 0;
  const unaligned = (4 - (bytes.byteOffset & 3)) & 3;
  const pre = Math.min(len, unaligned);
  for (; i < pre; i++) {
    if (bytes[i]! >= 128) {return false;}
  }
  const words = (len - i) >>> 2;
  if (words > 0) {
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset + i, words);
    for (let w = 0; w < words; w++) {
      if ((u32[w]! & 0x80_80_80_80) !== 0) {return false;}
    }
    i += words << 2;
  }
  for (; i < len; i++) {
    if (bytes[i]! >= 128) {return false;}
  }
  return true;
}

function utf8HasBOM(bytes: Uint8Array): boolean {
  for (let i = bytes.indexOf(0xef); i !== -1; i = bytes.indexOf(0xef, i + 1)) {
    if (bytes[i + 1] === 0xbb && bytes[i + 2] === 0xbf) {return true;}
  }
  return false;
}

function chooseParseInput(data: string | Uint8Array): string | Uint8Array {
  if (typeof data === "string" || data.length < 64 * 1024 || isAllASCII(data)) {return data;}
  try {
    const text = utf8Decoder.decode(data);
    // The byte parser strips a BOM at the start of a field as well as at the start of the file.
    if (!text.includes("\uFEFF")) {return text;}
  } catch {
    // Keep byte-parser replacement behavior for invalid UTF-8.
  }
  return data;
}

const COL_MODE_F64 = 1;
const COL_MODE_STR = 2;
const COL_MODE_BOOL = 3;

function growF64(buf: Float64Array, minCap: number): Float64Array {
  let cap = buf.length || 1024;
  while (cap < minCap) {cap *= 2;}
  const next = new Float64Array(cap);
  next.set(buf);
  return next;
}

function growU32(buf: Uint32Array, minCap: number): Uint32Array {
  let cap = buf.length || 1025;
  while (cap < minCap) {cap *= 2;}
  const next = new Uint32Array(cap);
  next.set(buf);
  return next;
}

function growU8(buf: Uint8Array, minCap: number): Uint8Array {
  let cap = buf.length || 4096;
  while (cap < minCap) {cap *= 2;}
  const next = new Uint8Array(cap);
  next.set(buf);
  return next;
}

function unescapeQuotedBytes(
  src: Uint8Array, start: number, end: number, dst: Uint8Array, dstPos: number
): number {
  let p = dstPos;
  for (let i = start; i < end; i++) {
    const b = src[i]!;
    dst[p++] = b;
    if (b === 34 && i + 1 < end && src[i + 1] === 34) {i++;}
  }
  return p;
}

/**
 * Parses a UTF-8 byte slice directly into Float64Array / PackedStringChunk / PackedBoolChunk
 * using the WASM SIMD128 scanner with zero JS string allocations.
 * Returns null on edge cases (BOM, ragged rows, skip/limit, custom casts) to fall back to core parse().
 */
function parseBytesDirectPackedColumnar(
  bytes: Uint8Array,
  delimCode: number,
  options: CSVOptions,
  transfer: Array<Transferable>
): Array<ColumnPart> | Record<string, ColumnPart> | null {
  const totalLen = bytes.length;
  if (
    totalLen === 0 ||
    delimCode >= 128 ||
    delimCode === 34 ||
    options.header === true ||
    options.skip !== undefined ||
    options.limit !== undefined ||
    Array.isArray(options.cast) ||
    (options.newline !== undefined && options.newline !== "\n" && options.newline !== "\r\n") ||
    utf8HasBOM(bytes)
  ) {return null;}

  const scanner = getWASMSIMDScanner();
  if (!scanner) {return null;}

  const headers: ReadonlyArray<string> | null = Array.isArray(options.header) ? options.header : null;
  if (!headers && options.columns) {return null;}

  let expectedWidth = headers ? headers.length : 0;
  let outNames: Array<string> | null = headers ? Array.from(headers) : null;
  let srcToOut: Int32Array | null = null;
  let outCols = expectedWidth;
  let maxNeededSrc = expectedWidth - 1;

  if (options.columns && headers) {
    const headerIndex = new Map<string, number>();
    for (let i = 0; i < headers.length; i++) {headerIndex.set(headers[i]!, i);}
    const seen = new Uint8Array(headers.length);
    outCols = options.columns.length;
    outNames = Array.from(options.columns);
    srcToOut = new Int32Array(headers.length).fill(-1);
    maxNeededSrc = -1;
    for (let i = 0; i < outCols; i++) {
      const si = headerIndex.get(outNames[i]!);
      if (si === undefined || seen[si] === 1) {return null;}
      seen[si] = 1;
      srcToOut[si] = i;
      if (si > maxNeededSrc) {maxNeededSrc = si;}
    }
  }

  const castBool = options.cast !== false;
  const estRows = Math.max(64, Math.min(262_144, Math.ceil(totalLen / Math.max(16, (expectedWidth || 8) * 6))));
  const initBytesCap = Math.max(256, Math.min(2 * 1024 * 1024, Math.ceil(totalLen / Math.max(1, outCols || 8))));

  let modes = new Uint8Array(outCols);
  const f64Cols = new Array<Float64Array | null>(outCols).fill(null);
  const strData = new Array<Uint8Array | null>(outCols).fill(null);
  const strOffs = new Array<Uint32Array | null>(outCols).fill(null);
  let strPos = new Uint32Array(outCols);
  const boolBits = new Array<Uint8Array | null>(outCols).fill(null);

  const ensureOutCol = (c: number): void => {
    if (c < outCols) {return;}
    const nextCount = c + 1;
    const nextModes = new Uint8Array(nextCount);
    nextModes.set(modes);
    modes = nextModes;
    const nextPos = new Uint32Array(nextCount);
    nextPos.set(strPos);
    strPos = nextPos;
    while (f64Cols.length < nextCount) {
      f64Cols.push(null);
      strData.push(null);
      strOffs.push(null);
      boolBits.push(null);
    }
    outCols = nextCount;
  };

  let rowCount = 0;
  let colIdx = 0;

  const demoteF64ToStr = (c: number): void => {
    const f64 = f64Cols[c]!;
    let data: Uint8Array = new Uint8Array(Math.max(initBytesCap, rowCount * 12));
    const offs = new Uint32Array(Math.max(estRows + 1, rowCount + 2));
    let pos = 0;
    for (let i = 0; i < rowCount; i++) {
      const s = String(f64[i]!);
      const sLen = s.length;
      if (pos + sLen > data.length) {data = growU8(data, pos + sLen);}
      for (let k = 0; k < sLen; k++) {data[pos++] = s.charCodeAt(k);}
      offs[i + 1] = pos;
    }
    f64Cols[c] = null;
    strData[c] = data;
    strOffs[c] = offs;
    strPos[c] = pos;
    modes[c] = COL_MODE_STR;
  };

  const demoteBoolToStr = (c: number): void => {
    const bits = boolBits[c]!;
    const data = new Uint8Array(Math.max(initBytesCap, rowCount * 5));
    const offs = new Uint32Array(Math.max(estRows + 1, rowCount + 2));
    let pos = 0;
    for (let i = 0; i < rowCount; i++) {
      if (((bits[i >>> 3]! >>> (i & 7)) & 1) !== 0) {
        data[pos] = 116; data[pos + 1] = 114; data[pos + 2] = 117; data[pos + 3] = 101;
        pos += 4;
      } else {
        data[pos] = 102; data[pos + 1] = 97; data[pos + 2] = 108; data[pos + 3] = 115; data[pos + 4] = 101;
        pos += 5;
      }
      offs[i + 1] = pos;
    }
    boolBits[c] = null;
    strData[c] = data;
    strOffs[c] = offs;
    strPos[c] = pos;
    modes[c] = COL_MODE_STR;
  };

  const appendToStrCol = (c: number, src: Uint8Array, start: number, end: number, hasEscaped: boolean): void => {
    const len = end - start;
    let data = strData[c]!;
    let pos = strPos[c]!;
    if (pos + len > data.length) {
      data = growU8(data, pos + len);
      strData[c] = data;
    }
    if (hasEscaped) {
      pos = unescapeQuotedBytes(src, start, end, data, pos);
    } else if (len <= 32) {
      for (let i = 0; i < len; i++) {data[pos++] = src[start + i]!;}
    } else {
      data.set(src.subarray(start, end), pos);
      pos += len;
    }
    strPos[c] = pos;
    let offs = strOffs[c]!;
    if (rowCount + 1 >= offs.length) {
      offs = growU32(offs, rowCount + 2);
      strOffs[c] = offs;
    }
    offs[rowCount + 1] = pos;
  };

  const appendASCIIStrToCol = (c: number, s: string): void => {
    const sLen = s.length;
    let data = strData[c]!;
    let pos = strPos[c]!;
    if (pos + sLen > data.length) {
      data = growU8(data, pos + sLen);
      strData[c] = data;
    }
    for (let k = 0; k < sLen; k++) {data[pos++] = s.charCodeAt(k);}
    strPos[c] = pos;
    let offs = strOffs[c]!;
    if (rowCount + 1 >= offs.length) {
      offs = growU32(offs, rowCount + 2);
      strOffs[c] = offs;
    }
    offs[rowCount + 1] = pos;
  };

  const pushCell = (src: Uint8Array, start: number, end: number, quoted: boolean, hasEscaped: boolean): void => {
    const srcCol = colIdx++;
    if (expectedWidth > 0 && srcCol > maxNeededSrc) {return;}
    let c: number;
    if (srcToOut !== null) {
      c = srcToOut[srcCol]!;
      if (c < 0) {return;}
    } else {
      c = srcCol;
      if (expectedWidth === 0) {ensureOutCol(c);}
    }

    const len = end - start;
    const m = modes[c]!;
    if (m === COL_MODE_STR) {
      if (castBool && !quoted && len > 0 && CAST_LEAD[src[start]!] === 1) {
        const num = parseNumberFromBytes(src, start, end);
        if (num !== undefined) {
          appendASCIIStrToCol(c, String(num));
          return;
        }
      }
      appendToStrCol(c, src, start, end, hasEscaped);
      return;
    }
    if (m === COL_MODE_F64) {
      if (!quoted && len > 0 && CAST_LEAD[src[start]!] === 1) {
        const num = parseNumberFromBytes(src, start, end);
        if (num !== undefined) {
          let f64 = f64Cols[c]!;
          if (rowCount >= f64.length) {
            f64 = growF64(f64, rowCount + 1);
            f64Cols[c] = f64;
          }
          f64[rowCount] = num;
          return;
        }
      }
      demoteF64ToStr(c);
      appendToStrCol(c, src, start, end, hasEscaped);
      return;
    }
    if (m === COL_MODE_BOOL) {
      if (!quoted && len > 0 && CAST_LEAD[src[start]!] === 2) {
        const b = parseBooleanFromBytes(src, start, end);
        if (b !== undefined) {
          const byteIdx = rowCount >>> 3;
          let bits = boolBits[c]!;
          if (byteIdx >= bits.length) {
            bits = growU8(bits, byteIdx + 1);
            boolBits[c] = bits;
          }
          if (b) {bits[byteIdx]! |= 1 << (rowCount & 7);}
          return;
        }
      }
      demoteBoolToStr(c);
      if (castBool && !quoted && len > 0 && CAST_LEAD[src[start]!] === 1) {
        const num = parseNumberFromBytes(src, start, end);
        if (num !== undefined) {
          appendASCIIStrToCol(c, String(num));
          return;
        }
      }
      appendToStrCol(c, src, start, end, hasEscaped);
      return;
    }

    // COL_MODE_UNSET (first row)
    if (castBool && !quoted && len > 0) {
      const ld = CAST_LEAD[src[start]!];
      if (ld === 1) {
        const num = parseNumberFromBytes(src, start, end);
        if (num !== undefined) {
          const f64 = new Float64Array(estRows);
          f64[0] = num;
          f64Cols[c] = f64;
          modes[c] = COL_MODE_F64;
          return;
        }
      } else if (ld === 2) {
        const b = parseBooleanFromBytes(src, start, end);
        if (b !== undefined) {
          const bits = new Uint8Array((estRows + 7) >>> 3);
          if (b) {bits[0] = 1;}
          boolBits[c] = bits;
          modes[c] = COL_MODE_BOOL;
          return;
        }
      }
    }
    modes[c] = COL_MODE_STR;
    strData[c] = new Uint8Array(initBytesCap);
    strOffs[c] = new Uint32Array(estRows + 1);
    appendToStrCol(c, src, start, end, hasEscaped);
  };

  let carry = new Uint8Array(0);
  let carryLen = 0;
  const appendCarry = (src: Uint8Array, start: number, end: number): void => {
    const add = end - start;
    if (add <= 0) {return;}
    if (carryLen + add > carry.length) {
      const next = new Uint8Array(Math.max(256, (carryLen + add) * 2));
      if (carryLen > 0) {next.set(carry.subarray(0, carryLen), 0);}
      carry = next;
    }
    carry.set(src.subarray(start, end), carryLen);
    carryLen += add;
  };

  const finishRow = (): boolean => {
    if (colIdx === 0) {return false;}
    if (expectedWidth === 0) {
      expectedWidth = colIdx;
      maxNeededSrc = colIdx - 1;
    } else if (colIdx !== expectedWidth) {
      return false;
    }
    rowCount++;
    colIdx = 0;
    return true;
  };

  const { memoryU8, headerI32, tapeU32 } = scanner;
  let state = 0; // 0 = UNQUOTED, 1 = IN_QUOTE, 2 = AFTER_QUOTE
  let hasEscaped = false;
  let skipPos = -1;

  for (let chunkStart = 0; chunkStart < totalLen; chunkStart += WASM_CHUNK_SIZE) {
    const chunkLen = Math.min(WASM_CHUNK_SIZE, totalLen - chunkStart);
    const isLastChunk = chunkStart + chunkLen === totalLen;
    memoryU8.set(bytes.subarray(chunkStart, chunkStart + chunkLen), WASM_INPUT_OFFSET);
    const eventCount = scanner.scan(chunkLen, delimCode);
    const hasQuotes = headerI32[1]! !== 0;

    let localCellStart = 0;
    let contentStart = 0;
    let contentEnd = 0;

    if (!hasQuotes && state === 0) {
      for (let k = 0; k < eventCount; k++) {
        const ev = tapeU32[k]!;
        const lp = ev >>> 2;
        const absPos = chunkStart + lp;
        if (absPos === skipPos) {skipPos = -1; continue;}
        const kind = ev & 3;
        if (kind === 0) {
          if (carryLen > 0) {
            appendCarry(bytes, chunkStart + localCellStart, absPos);
            pushCell(carry, 0, carryLen, false, false);
            carryLen = 0;
          } else {
            pushCell(bytes, chunkStart + localCellStart, absPos, false, false);
          }
          localCellStart = lp + 1;
          continue;
        }
        let nextLocal = lp + 1;
        if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
          skipPos = absPos + 1;
          nextLocal = lp + 2;
        }
        if (colIdx === 0 && lp === localCellStart && carryLen === 0) {
          localCellStart = nextLocal;
          continue;
        }
        if (carryLen > 0) {
          appendCarry(bytes, chunkStart + localCellStart, absPos);
          pushCell(carry, 0, carryLen, false, false);
          carryLen = 0;
        } else {
          pushCell(bytes, chunkStart + localCellStart, absPos, false, false);
        }
        localCellStart = nextLocal;
        if (!finishRow()) {return null;}
      }
    } else {
      for (let k = 0; k < eventCount; k++) {
        const ev = tapeU32[k]!;
        const lp = ev >>> 2;
        const absPos = chunkStart + lp;
        if (absPos === skipPos) {skipPos = -1; continue;}
        const kind = ev & 3;
        if (state === 0) {
          if (kind === 3) {
            if (lp === localCellStart && carryLen === 0) {
              state = 1;
              contentStart = lp + 1;
              hasEscaped = false;
            }
            continue;
          }
          let nextLocal = lp + 1;
          if (kind !== 0) {
            if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
              skipPos = absPos + 1;
              nextLocal = lp + 2;
            }
            if (colIdx === 0 && lp === localCellStart && carryLen === 0) {
              localCellStart = nextLocal;
              continue;
            }
          }
          if (carryLen > 0) {
            appendCarry(bytes, chunkStart + localCellStart, absPos);
            pushCell(carry, 0, carryLen, false, false);
            carryLen = 0;
          } else {
            pushCell(bytes, chunkStart + localCellStart, absPos, false, false);
          }
          localCellStart = nextLocal;
          if (kind !== 0 && !finishRow()) {return null;}
        } else if (state === 1) {
          if (kind === 3) {
            if (absPos + 1 < totalLen && bytes[absPos + 1] === 34) {
              hasEscaped = true;
              skipPos = absPos + 1;
            } else {
              contentEnd = lp;
              state = 2;
            }
          }
        } else {
          if (kind === 3 || lp > contentEnd + 1) {return null;}
          let nextLocal = lp + 1;
          if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
            skipPos = absPos + 1;
            nextLocal = lp + 2;
          }
          if (carryLen > 0) {
            appendCarry(bytes, chunkStart + contentStart, chunkStart + contentEnd);
            pushCell(carry, 0, carryLen, true, hasEscaped);
            carryLen = 0;
          } else {
            pushCell(bytes, chunkStart + contentStart, chunkStart + contentEnd, true, hasEscaped);
          }
          state = 0;
          hasEscaped = false;
          localCellStart = nextLocal;
          if (kind !== 0 && !finishRow()) {return null;}
        }
      }
    }

    if (!isLastChunk) {
      if (state === 2 || (state === 1 && skipPos === chunkStart + chunkLen)) {return null;}
      if (state === 0 && localCellStart < chunkLen) {
        appendCarry(bytes, chunkStart + localCellStart, chunkStart + chunkLen);
      } else if (state === 1) {
        appendCarry(bytes, chunkStart + contentStart, chunkStart + chunkLen);
      }
    } else {
      if (state === 1) {
        if (carryLen > 0) {
          appendCarry(bytes, chunkStart + contentStart, totalLen);
          pushCell(carry, 0, carryLen, true, hasEscaped);
        } else {
          pushCell(bytes, chunkStart + contentStart, totalLen, true, hasEscaped);
        }
        if (!finishRow()) {return null;}
      } else if (state === 2) {
        if (chunkLen > contentEnd + 1) {return null;}
        if (carryLen > 0) {
          appendCarry(bytes, chunkStart + contentStart, chunkStart + contentEnd);
          pushCell(carry, 0, carryLen, true, hasEscaped);
        } else {
          pushCell(bytes, chunkStart + contentStart, chunkStart + contentEnd, true, hasEscaped);
        }
        if (!finishRow()) {return null;}
      } else if (localCellStart < chunkLen || carryLen > 0 || colIdx > 0) {
        if (carryLen > 0) {
          appendCarry(bytes, chunkStart + localCellStart, totalLen);
          pushCell(carry, 0, carryLen, false, false);
        } else {
          pushCell(bytes, chunkStart + localCellStart, totalLen, false, false);
        }
        if (!finishRow()) {return null;}
      }
    }
  }

  if (rowCount === 0) {return null;}

  const cols = new Array<ColumnPart>(outCols);
  for (let c = 0; c < outCols; c++) {
    const m = modes[c]!;
    if (m === COL_MODE_F64) {
      const raw = f64Cols[c]!;
      const f64 = rowCount * 2 < raw.length ? raw.slice(0, rowCount) : raw.subarray(0, rowCount);
      transfer.push(f64.buffer as ArrayBuffer);
      cols[c] = f64;
    } else if (m === COL_MODE_BOOL) {
      const raw = boolBits[c]!;
      const byteLen = (rowCount + 7) >>> 3;
      const bits = byteLen * 2 < raw.length ? raw.slice(0, byteLen) : raw.subarray(0, byteLen);
      transfer.push(bits.buffer as ArrayBuffer);
      cols[c] = { kind: "bool", bits, length: rowCount };
    } else if (m === COL_MODE_STR) {
      const rawData = strData[c]!;
      const pos = strPos[c]!;
      const data = pos > 0 && pos * 2 < rawData.length ? rawData.slice(0, pos) : rawData.subarray(0, pos);
      const rawOffs = strOffs[c]!;
      const offsLen = rowCount + 1;
      const offsets = offsLen * 2 < rawOffs.length ? rawOffs.slice(0, offsLen) : rawOffs.subarray(0, offsLen);
      transfer.push(data.buffer as ArrayBuffer, offsets.buffer as ArrayBuffer);
      cols[c] = { kind: "str", data, offsets, length: rowCount };
    } else {
      cols[c] = [];
    }
  }

  return outNames ? Object.fromEntries(outNames.map((name, i) => [name, cols[i]!])) : cols;
}

function packColumn(values: CSVColumnData, transfer: Array<Transferable>): ColumnPart {
  if (values instanceof Float64Array) {
    transfer.push(values.buffer as ArrayBuffer);
    return values;
  }
  const len = values.length;
  if (len === 0) {return values;}
  const firstType = typeof values[0];
  if (firstType === "boolean") {
    const bits = new Uint8Array((len + 7) >>> 3);
    for (let i = 0; i < len; i++) {
      const v = values[i];
      if (typeof v !== "boolean") {return values;}
      if (v) {bits[i >>> 3]! |= 1 << (i & 7);}
    }
    transfer.push(bits.buffer);
    return { kind: "bool", bits, length: len };
  }
  if (firstType !== "string") {return values;}

  let totalChars = 0;
  for (let i = 0; i < len; i++) {
    const v = values[i];
    if (typeof v !== "string") {return values;}
    totalChars += v.length;
  }
  const offsets = new Uint32Array(len + 1);
  let buf = new Uint8Array(Math.max(16, totalChars));
  let pos = 0;
  for (let i = 0; i < len; i++) {
    const s = values[i] as string;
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
      const { written } = utf8Encoder.encodeInto(s, buf.subarray(pos));
      pos += written;
    }
    offsets[i + 1] = pos;
  }
  const data = pos > 0 && pos * 2 < buf.length ? buf.slice(0, pos) : buf.subarray(0, pos);
  transfer.push(data.buffer, offsets.buffer);
  return { kind: "str", data, offsets, length: len };
}

async function handleParse(
  id: number,
  payload: string | ArrayBuffer | Blob,
  options: CSVOptions,
  checkBoundary?: boolean,
  delimCode?: number,
  packColumns?: boolean
): Promise<void> {
  activeParseIds.add(id);
  try {
    const data = await resolvePayload(payload);
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }

    if (checkBoundary && data instanceof Uint8Array && delimCode !== undefined) {
      if (!checkSliceBoundarySafe(data, delimCode)) {
        workerScope.postMessage({ type: "slice-unsafe", id });
        return;
      }
    }

    if (packColumns && options.layout === "columns" && data instanceof Uint8Array) {
      const code = delimCode ?? (options.delimiter?.length === 1 ? options.delimiter.charCodeAt(0) : undefined);
      if (code !== undefined) {
        const transfer: Array<Transferable> = [];
        const direct = parseBytesDirectPackedColumnar(data, code, options, transfer);
        if (direct !== null) {
          if (cancelledIds.has(id)) {
            cancelledIds.delete(id);
            return;
          }
          workerScope.postMessage({ type: "parse-result", id, rows: direct }, transfer);
          return;
        }
      }
    }

    const rows: unknown = parse(packColumns ? chooseParseInput(data) : data, options);
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }

    if (packColumns && options.layout === "columns") {
      const transfer: Array<Transferable> = [];
      const columns = rows as Array<CSVColumnData> | Record<string, CSVColumnData>;
      const result = Array.isArray(columns)
        ? columns.map(column => packColumn(column, transfer))
        : Object.fromEntries(Object.entries(columns).map(([key, column]) => [key, packColumn(column, transfer)]));
      workerScope.postMessage({ type: "parse-result", id, rows: result }, transfer);
      return;
    }

    const transfer = collectTransferables(rows, options.layout === "columns");
    if (transfer.length > 0) {
      workerScope.postMessage({ type: "parse-result", id, rows }, transfer);
    } else {
      workerScope.postMessage({ type: "parse-result", id, rows });
    }
  } catch (error) {
    cancelledIds.delete(id);
    postError(id, error);
  } finally {
    activeParseIds.delete(id);
  }
}

/** Compact one rectangular batch. A non-string cell occupies one slot in other. */
function packRows(rows: Array<unknown>): PackedRows | undefined {
  const sample = rows[0];
  if (!Array.isArray(sample) || sample.length === 0 || sample.length * rows.length > 128_000) {return;}
  const width = sample.length;
  const totalCells = width * rows.length;
  const lengths = new Uint16Array(totalCells);
  const parts = new Array<string>(totalCells);
  let partCount = 0;
  const other: Array<unknown> = [];
  let characters = 0;
  let index = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== width) {return;}
    const cells = row as ReadonlyArray<unknown>;
    for (let c = 0; c < width; c++) {
      const cell = cells[c];
      if (typeof cell === "string") {
        if (cell.length >= 65_535 || (characters += cell.length) > 1024 * 1024) {return;}
        lengths[index++] = cell.length;
        parts[partCount++] = cell;
      } else {
        other.push(cell);
        lengths[index++] = 65_535;
      }
    }
  }
  parts.length = partCount;
  return { width, lengths, text: parts.join(""), other };
}

function peelStreamHeader(bytes: Uint8Array, coreOptions: CSVOptions, totalSize: number) {
  const headEnd = Math.min(bytes.length, HEAD_SAMPLE_BYTES);
  const bomOffset =
    headEnd >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  if (bomOffset >= headEnd) {return null;}

  const explicitLine = coreOptions.newline;
  const explicitCell = coreOptions.delimiter;
  const head = bytes.subarray(0, headEnd);
  const lineDelim = explicitLine || detectLineDelimiterBytes(head);
  if (lineDelim === "\r") {return null;}
  const cellDelim = explicitCell || detectCellDelimiterBytes(head, lineDelim);
  if (cellDelim.length !== 1 || cellDelim.charCodeAt(0) >= 128) {return null;}

  const first = head[bomOffset]!;
  if (first === 10 || first === 13) {return null;}

  const delimCode = cellDelim.charCodeAt(0);
  if (delimCode === 34) {return null;}

  let dataStart = bomOffset;
  let header = coreOptions.header ?? true;
  if (header === true) {
    let quoted = false;
    let atFieldStart = true;
    let headerEnd = -1;
    for (let i = bomOffset; i < headEnd; i++) {
      const b = head[i]!;
      if (quoted) {
        if (b === 34) {
          if (i + 1 < headEnd && head[i + 1] === 34) {i++;}
          else {quoted = false;}
        }
        continue;
      }
      if (atFieldStart && b === 34) {
        quoted = true;
        atFieldStart = false;
      } else if (b === delimCode) {
        atFieldStart = true;
      } else if (b === 10) {
        headerEnd = i + 1;
        break;
      } else if (b === 13) {
        headerEnd = i + 1 < headEnd && head[i + 1] === 10 ? i + 2 : i + 1;
        break;
      } else {
        atFieldStart = false;
      }
    }
    if (headerEnd < 0 || headerEnd >= totalSize || headerEnd >= bytes.length) {return null;}
    const parsedHeaders = (
      parseBytesJS(
        bytes.subarray(0, headerEnd),
        { header: false, cast: false, cellDelimiter: cellDelim, lineDelimiter: lineDelim },
        DEFAULT_DESERIALIZE
      ) as Array<Array<string>>
    )[0];
    if (!parsedHeaders || parsedHeaders.length === 0) {return null;}
    dataStart = headerEnd;
    header = parsedHeaders;
  }

  if ((dataStart > 0 && bytes[dataStart] === 0xef) || !hasContent(bytes, dataStart, headEnd)) {
    return null;
  }

  return {
    dataStart,
    delimCode,
    headers: Array.isArray(header) ? Array.from(header) : undefined,
    workerOptions: { ...coreOptions, header, delimiter: cellDelim, newline: lineDelim },
  };
}

const POOL_SETS = 2048;
const POOL_SET_MASK = POOL_SETS - 1;
const POOL_MAX_UNIQUE = 2048;
const POOL_MIN_LEN = 2;
const POOL_MAX_LEN = 128;
const POOL_EARLY_ROWS = 32;
const POOL_EARLY_HITS = 12;
const POOL_CONFIRM_ROWS = 256;
const POOL_CONFIRM_HITS = 96;

interface ColStringPool {
  tags: Uint32Array;
  ids: Uint16Array;
  offsets: Uint32Array;
  entryGen: Uint32Array;
  entryBatchId: Uint32Array;
  strings: Array<string>;
  arena: Uint8Array;
  arenaPos: number;
  uniqueCount: number;
  probes: number;
  hits: number;
  confirmed: boolean;
}

function createColStringPool(): ColStringPool {
  return {
    tags: new Uint32Array(POOL_SETS * 2),
    ids: new Uint16Array(POOL_SETS * 2),
    offsets: new Uint32Array(POOL_MAX_UNIQUE),
    entryGen: new Uint32Array(POOL_MAX_UNIQUE),
    entryBatchId: new Uint32Array(POOL_MAX_UNIQUE),
    strings: [],
    arena: new Uint8Array(4096),
    arenaPos: 0,
    uniqueCount: 0,
    probes: 0,
    hits: 0,
    confirmed: false,
  };
}

function arenaMatches(arena: Uint8Array, off: number, bytes: Uint8Array, absS: number, len: number): boolean {
  for (let i = 0; i < len; i++) {
    if (arena[off + i] !== bytes[absS + i]) {return false;}
  }
  return true;
}

function decodeASCIIDetached(bytes: Uint8Array, absS: number, len: number): string {
  let out = "";
  const end = absS + len;
  for (let i = absS; i < end; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

class WorkerStringPool {
  activeMask = -1;
  private cols = new Array<ColStringPool | undefined>(32);

  intern(
    col: number,
    bytes: Uint8Array,
    absS: number,
    len: number,
    gen: number,
    batchDict: Array<string>
  ): number {
    let pool = this.cols[col];
    if (pool === undefined) {
      pool = createColStringPool();
      this.cols[col] = pool;
    }

    let h = 2_166_136_261;
    const absE = absS + len;
    for (let i = absS; i < absE; i++) {
      h = Math.imul(h ^ bytes[i]!, 16_777_619);
    }
    const set = ((h >>> 16) ^ h) & POOL_SET_MASK;
    const tag = ((h & 0xff_ff_ff_00) | len) >>> 0;
    const slot0 = set << 1;
    const slot1 = slot0 + 1;
    const { tags, ids, offsets, arena } = pool;

    let hitIdx = -1;
    if (tags[slot0] === tag) {
      const idx = ids[slot0]!;
      if (arenaMatches(arena, offsets[idx]!, bytes, absS, len)) {hitIdx = idx;}
    }
    if (hitIdx < 0 && tags[slot1] === tag) {
      const idx = ids[slot1]!;
      if (arenaMatches(arena, offsets[idx]!, bytes, absS, len)) {hitIdx = idx;}
    }

    pool.probes++;
    if (hitIdx >= 0) {
      pool.hits++;
      if (!pool.confirmed) {
        if (pool.probes === POOL_EARLY_ROWS && pool.hits < POOL_EARLY_HITS) {
          this.activeMask &= ~(1 << col);
          this.cols[col] = undefined;
        } else if (pool.probes === POOL_CONFIRM_ROWS) {
          if (pool.hits < POOL_CONFIRM_HITS) {
            this.activeMask &= ~(1 << col);
            this.cols[col] = undefined;
          } else {
            pool.confirmed = true;
          }
        }
      }
      if (pool.entryGen[hitIdx] !== gen) {
        pool.entryGen[hitIdx] = gen;
        const bid = batchDict.length;
        batchDict.push(pool.strings[hitIdx]!);
        pool.entryBatchId[hitIdx] = bid;
        return bid;
      }
      return pool.entryBatchId[hitIdx]!;
    }

    if (!pool.confirmed) {
      if (pool.probes === POOL_EARLY_ROWS && pool.hits < POOL_EARLY_HITS) {
        this.activeMask &= ~(1 << col);
        this.cols[col] = undefined;
        return -1;
      }
      if (pool.probes === POOL_CONFIRM_ROWS) {
        if (pool.hits < POOL_CONFIRM_HITS) {
          this.activeMask &= ~(1 << col);
          this.cols[col] = undefined;
          return -1;
        }
        pool.confirmed = true;
      }
    }

    if (pool.uniqueCount >= POOL_MAX_UNIQUE) {
      if (!pool.confirmed) {
        this.activeMask &= ~(1 << col);
        this.cols[col] = undefined;
      }
      return -1;
    }

    if (pool.arenaPos + len > pool.arena.length) {
      const next = new Uint8Array(Math.max(pool.arena.length * 2, pool.arenaPos + len));
      next.set(pool.arena.subarray(0, pool.arenaPos));
      pool.arena = next;
    }
    const off = pool.arenaPos;
    pool.arena.set(bytes.subarray(absS, absE), off);
    pool.arenaPos = off + len;

    const str = decodeASCIIDetached(bytes, absS, len);
    const idx = pool.uniqueCount++;
    offsets[idx] = off;
    pool.strings[idx] = str;

    const slot = tags[slot0] === 0 ? slot0 : tags[slot1] === 0 ? slot1 : slot0 + (pool.probes & 1);
    tags[slot] = tag;
    ids[slot] = idx;

    const bid = batchDict.length;
    batchDict.push(str);
    pool.entryGen[idx] = gen;
    pool.entryBatchId[idx] = bid;
    return bid;
  }
}

async function streamBytesWithWASM(
  id: number,
  bytes: Uint8Array,
  delimCode: number,
  castBool: boolean,
  rowWidth: number | undefined,
  startOffset: number,
  headOffset?: number
): Promise<{ done: boolean; fallbackOffset: number; rowIndex: number }> {
  const scanner = getWASMSIMDScanner();
  if (!scanner) {return { done: false, fallbackOffset: startOffset, rowIndex: 0 };}

  const totalLen = bytes.length;
  const { memoryU8, headerI32, tapeU32, nonAsciiMap } = scanner;
  let numsBuf = new Float64Array(8192);
  let expectedWidth = rowWidth ?? 0;
  let rowIndex = 0;
  let batchesSent = 0;
  const pool = new WorkerStringPool();
  let batchGen = 0;

  for (let chunkStart = startOffset; chunkStart < totalLen; ) {
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return { done: true, fallbackOffset: -1, rowIndex };
    }

    const remaining = totalLen - chunkStart;
    const chunkLen = remaining > WASM_CHUNK_SIZE ? WASM_CHUNK_SIZE : remaining;
    const isLastChunk = chunkStart + chunkLen === totalLen;

    const chunk = bytes.subarray(chunkStart, chunkStart + chunkLen);
    memoryU8.set(chunk, WASM_INPUT_OFFSET);
    const eventCount = scanner.scan(chunkLen, delimCode);
    const hasNonAscii = headerI32[0]! !== 0;
    const hasQuotes = headerI32[1]! !== 0;

    const spansBuf = new Uint32Array(eventCount + 1);
    let chunkStr: string | undefined;
    const getChunkStr = (): string =>
      (chunkStr ??= hasNonAscii ? decodeSpanText(scanner, chunkLen) : utf8LossyDecoder.decode(chunk));
    const other: Array<unknown> = [];
    const batchDict: Array<string> = [];
    batchGen++;
    let usedText = false;
    let rowUsedText = false;
    let numMask = 0;
    let boolMask = 0;
    let otherMask = 0;
    let dictMask = 0;
    let sp = 0;
    let numSp = 0;
    let col = 0;
    let batchRows = 0;
    let localCellStart = 0;
    let rowSpStart = 0;
    let rowNumStart = 0;
    let rowOtherStart = 0;
    let rowDictLen = 0;
    let rowNumMask = 0;
    let rowBoolMask = 0;
    let rowOtherMask = 0;
    let rowDictMask = 0;
    let rowStartAbs = chunkStart;
    let raggedAtAbs = -1;
    let skipPos = -1;

    let state = 0;
    let contentStart = 0;
    let contentEnd = 0;
    let tailStart = 0;
    let hasEscaped = false;

    const pushOther = (val: unknown) => {
      other.push(val);
      spansBuf[sp++] = SPAN_OTHER_LEN;
      otherMask |= 1 << (col < 31 ? col : 31);
    };

    const pushNum = (val: number) => {
      if (numSp >= numsBuf.length) {
        const next = new Float64Array(numsBuf.length * 2);
        next.set(numsBuf);
        numsBuf = next;
      }
      numsBuf[numSp++] = val;
      spansBuf[sp++] = SPAN_NUM;
      numMask |= 1 << (col < 31 ? col : 31);
    };

    const pushBool = (val: boolean) => {
      spansBuf[sp++] = val ? SPAN_TRUE : SPAN_FALSE;
      boolMask |= 1 << (col < 31 ? col : 31);
    };

    const pushUnquotedCell = (ls: number, le: number) => {
      const len = le - ls;
      if (len <= 0) {
        spansBuf[sp++] = 0;
        return;
      }
      const absS = chunkStart + ls;
      const absE = chunkStart + le;
      if (hasNonAscii && !isRangeASCII(nonAsciiMap, ls, le) && !isBytesASCII(bytes, absS, absE)) {
        pushOther(decodeUTF8CellFast(bytes, absS, absE));
        return;
      }
      if (castBool) {
        const first = bytes[absS]!;
        const ld = first < 128 ? CAST_LEAD[first]! : 0;
        if (ld === 1) {
          const num = parseNumberFromBytes(bytes, absS, absE);
          if (num !== undefined) {
            pushNum(num);
            return;
          }
        } else if (ld === 2) {
          const b = parseBooleanFromBytes(bytes, absS, absE);
          if (b !== undefined) {
            pushBool(b);
            return;
          }
        }
      }
      if (col < 32 && len >= POOL_MIN_LEN && len <= POOL_MAX_LEN && (pool.activeMask & (1 << col)) !== 0) {
        const dictId = pool.intern(col, bytes, absS, len, batchGen, batchDict);
        if (dictId >= 0) {
          spansBuf[sp++] = (dictId << 14) | SPAN_DICT;
          dictMask |= 1 << col;
          return;
        }
      }
      if (len < SPAN_DICT) {
        usedText = true;
        spansBuf[sp++] = (ls << 14) | len;
      } else {
        pushOther(getChunkStr().slice(ls, le));
      }
    };

    const pushQuotedCell = (lp: number) => {
      const qLen = contentEnd - contentStart;
      if (contentStart === contentEnd && tailStart >= lp) {
        spansBuf[sp++] = 0;
        return;
      }
      const contentNonAscii =
        hasNonAscii &&
        !isRangeASCII(nonAsciiMap, contentStart, contentEnd) &&
        !isBytesASCII(bytes, chunkStart + contentStart, chunkStart + contentEnd);
      const tailNonAscii =
        tailStart < lp &&
        hasNonAscii &&
        !isRangeASCII(nonAsciiMap, tailStart, lp) &&
        !isBytesASCII(bytes, chunkStart + tailStart, chunkStart + lp);
      if (!hasEscaped && tailStart >= lp && !contentNonAscii) {
        if (col < 32 && qLen >= POOL_MIN_LEN && qLen <= POOL_MAX_LEN && (pool.activeMask & (1 << col)) !== 0) {
          const dictId = pool.intern(col, bytes, chunkStart + contentStart, qLen, batchGen, batchDict);
          if (dictId >= 0) {
            spansBuf[sp++] = (dictId << 14) | SPAN_DICT;
            dictMask |= 1 << col;
            return;
          }
        }
        if (qLen < SPAN_DICT) {
          if (qLen > 0) {usedText = true;}
          spansBuf[sp++] = (contentStart << 14) | qLen;
          return;
        }
      }
      let str =
        qLen === 0
          ? ""
          : contentNonAscii
            ? decodeUTF8CellFast(bytes, chunkStart + contentStart, chunkStart + contentEnd)
            : getChunkStr().slice(contentStart, contentEnd);
      if (hasEscaped) {str = str.replaceAll('""', '"');}
      if (tailStart < lp) {
        str += tailNonAscii
          ? decodeUTF8CellFast(bytes, chunkStart + tailStart, chunkStart + lp)
          : getChunkStr().slice(tailStart, lp);
      }
      pushOther(str);
    };

    const finishRow = (nextAbs: number): boolean => {
      if (expectedWidth === 0 && col <= 256) {expectedWidth = col;}
      if (col === 0 || col !== expectedWidth) {
        raggedAtAbs = rowStartAbs;
        return false;
      }
      batchRows++;
      col = 0;
      rowSpStart = sp;
      rowNumStart = numSp;
      rowOtherStart = other.length;
      rowDictLen = batchDict.length;
      rowNumMask = numMask;
      rowBoolMask = boolMask;
      rowOtherMask = otherMask;
      rowDictMask = dictMask;
      rowUsedText = usedText;
      rowStartAbs = nextAbs;
      return true;
    };

    if (!hasQuotes) {
      for (let k = 0; k < eventCount; k++) {
        const ev = tapeU32[k]!;
        const lp = ev >>> 2;
        const absPos = chunkStart + lp;
        if (absPos === skipPos) {
          skipPos = -1;
          continue;
        }
        const kind = ev & 3;
        if (kind === 0) {
          pushUnquotedCell(localCellStart, lp);
          col++;
          localCellStart = lp + 1;
          continue;
        }
        let nextLocal = lp + 1;
        if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
          skipPos = absPos + 1;
          nextLocal = lp + 2;
        }
        if (col === 0 && lp === localCellStart) {
          localCellStart = nextLocal;
          rowStartAbs = chunkStart + nextLocal;
          continue;
        }
        pushUnquotedCell(localCellStart, lp);
        col++;
        localCellStart = nextLocal;
        if (!finishRow(chunkStart + nextLocal)) {break;}
      }
    } else {
      for (let k = 0; k < eventCount; k++) {
        const ev = tapeU32[k]!;
        const lp = ev >>> 2;
        const absPos = chunkStart + lp;
        if (absPos === skipPos) {
          skipPos = -1;
          continue;
        }
        const kind = ev & 3;
        if (state === 0) {
          if (kind === 3) {
            if (lp === localCellStart) {
              state = 1;
              contentStart = lp + 1;
              hasEscaped = false;
            }
            continue;
          }
          let nextLocal = lp + 1;
          if (kind !== 0) {
            if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
              skipPos = absPos + 1;
              nextLocal = lp + 2;
            }
            if (col === 0 && lp === localCellStart) {
              localCellStart = nextLocal;
              rowStartAbs = chunkStart + nextLocal;
              continue;
            }
          }
          pushUnquotedCell(localCellStart, lp);
          col++;
          localCellStart = nextLocal;
          if (kind !== 0 && !finishRow(chunkStart + nextLocal)) {break;}
        } else if (state === 1) {
          if (kind === 3) {
            if (absPos + 1 < totalLen && bytes[absPos + 1] === 34) {
              hasEscaped = true;
              skipPos = absPos + 1;
            } else {
              contentEnd = lp;
              tailStart = lp + 1;
              state = 2;
            }
          }
        } else {
          if (kind === 3) {continue;}
          let nextLocal = lp + 1;
          if (kind !== 0 && kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
            skipPos = absPos + 1;
            nextLocal = lp + 2;
          }
          pushQuotedCell(lp);
          col++;
          state = 0;
          localCellStart = nextLocal;
          if (kind !== 0 && !finishRow(chunkStart + nextLocal)) {break;}
        }
      }
    }

    if (raggedAtAbs < 0 && isLastChunk) {
      if (state === 1) {
        contentEnd = chunkLen;
        tailStart = chunkLen;
        pushQuotedCell(chunkLen);
        col++;
        finishRow(totalLen);
      } else if (state === 2) {
        pushQuotedCell(chunkLen);
        col++;
        finishRow(totalLen);
      } else if (localCellStart < chunkLen || col > 0) {
        pushUnquotedCell(localCellStart, chunkLen);
        col++;
        finishRow(totalLen);
      }
    }

    if (!isLastChunk || raggedAtAbs >= 0) {
      // Only publish complete records. The next scan starts at the unfinished
      // row, so its quotes and UTF-8 sequences have their original context.
      if (rowStartAbs === chunkStart) {return { done: false, fallbackOffset: chunkStart, rowIndex };}
      sp = rowSpStart;
      numSp = rowNumStart;
      other.length = rowOtherStart;
      batchDict.length = rowDictLen;
      numMask = rowNumMask;
      boolMask = rowBoolMask;
      otherMask = rowOtherMask;
      dictMask = rowDictMask;
      usedText = rowUsedText;
    }

    if (batchRows > 0) {
      const spans = sp * 2 < spansBuf.length ? spansBuf.slice(0, sp) : spansBuf.subarray(0, sp);
      const transfer: Array<Transferable> = [spans.buffer];
      let nums: Float64Array | undefined;
      if (numSp > 0) {
        nums = numsBuf.slice(0, numSp);
        transfer.push(nums.buffer);
      }
      workerScope.postMessage(
        {
          type: "stream-batch",
          id,
          rows: {
            width: expectedWidth,
            text: usedText ? getChunkStr() : "",
            spans,
            nums,
            other,
            dict: batchDict.length > 0 ? batchDict : undefined,
            numMask,
            boolMask,
            otherMask,
            dictMask,
          },
          startIndex: rowIndex,
          headOffset: batchesSent === 0 ? headOffset : undefined,
        },
        transfer
      );
      rowIndex += batchRows;
      batchesSent++;
      const credits = streamCredits.get(id);
      if (credits) {
        const ok = consumeStreamCredit(id, credits);
        if (ok !== true && !(await ok)) {
          return { done: true, fallbackOffset: -1, rowIndex };
        }
      } else if (batchesSent % YIELD_EVERY_BATCHES === 0) {
        await yieldTurn();
        if (cancelledIds.has(id)) {
          cancelledIds.delete(id);
          return { done: true, fallbackOffset: -1, rowIndex };
        }
      }
    }

    if (raggedAtAbs >= 0) {
      return { done: false, fallbackOffset: raggedAtAbs, rowIndex };
    }
    chunkStart = isLastChunk ? totalLen : rowStartAbs;
  }

  return { done: true, fallbackOffset: -1, rowIndex };
}

async function emitStandardStream(
  id: number,
  bytesOrStr: string | Uint8Array,
  options: CSVOptions,
  batchSize: number,
  delimCode: number | undefined,
  rowWidth: number | undefined,
  compactRows: boolean | undefined,
  startRowIndex: number,
  headOffset?: number
): Promise<void> {
  const size = batchSize > 0 ? batchSize : 2000;
  let batch: Array<unknown> = [];
  let startIndex = startRowIndex;
  let rowIndex = startRowIndex;
  let batchesSent = 0;

  const source = delimCode === undefined ? bytesOrStr : chooseParseInput(bytesOrStr);
  const byteFallback =
    source instanceof Uint8Array &&
    (source.length < WASM_CROSSOVER_BYTES ||
      getWASMSIMDScanner() === null ||
      (delimCode === undefined && utf8HasBOM(source)));
  const postBatch = () => {
    const compact = compactRows && delimCode !== undefined ? packRows(batch) : undefined;
    workerScope.postMessage(
      {
        type: "stream-batch",
        id,
        rows: compact ?? batch,
        startIndex,
        headOffset: batchesSent === 0 ? headOffset : undefined,
      },
      compact ? [compact.lengths.buffer] : []
    );
  };
  const rows = byteFallback
    ? parse(source, { ...options, layout: "rows" })
    : streamParse(source, options);
  for (const row of rows) {
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }
    if (batch.length === 0) {startIndex = rowIndex;}
    if (rowWidth !== undefined && Array.isArray(row) && row.length > rowWidth) {row.length = rowWidth;}
    batch.push(row);
    rowIndex++;
    if (batch.length >= size) {
      postBatch();
      batch = [];
      batchesSent++;
      const credits = streamCredits.get(id);
      if (credits) {
        const ok = consumeStreamCredit(id, credits);
        if (ok !== true && !(await ok)) {return;}
      } else if (batchesSent % YIELD_EVERY_BATCHES === 0) {
        await yieldTurn();
        if (cancelledIds.has(id)) {
          cancelledIds.delete(id);
          return;
        }
      }
    }
  }
  if (cancelledIds.has(id)) {
    cancelledIds.delete(id);
    return;
  }
  if (batch.length > 0) {postBatch();}
  workerScope.postMessage({ type: "stream-end", id });
}

async function handleStreamSlice(
  id: number,
  data: string | Uint8Array,
  options: CSVOptions,
  batchSize: number,
  delimCode: number | undefined,
  rowWidth: number | undefined,
  compactRows: boolean | undefined,
  headOffset?: number
): Promise<void> {
  let rowIndex = 0;
  let streamInput: string | Uint8Array = data;

  if (
    compactRows &&
    delimCode !== undefined &&
    data instanceof Uint8Array &&
    data.length >= WASM_CROSSOVER_BYTES &&
    options.columns === undefined &&
    !Array.isArray(options.cast) &&
    options.header !== true &&
    options.skip === undefined &&
    options.limit === undefined &&
    (rowWidth === undefined || rowWidth <= 256) &&
    getWASMSIMDScanner() !== null
  ) {
    const res = await streamBytesWithWASM(
      id,
      data,
      delimCode,
      options.cast !== false,
      rowWidth,
      0,
      headOffset
    );
    if (res.done) {
      if (res.fallbackOffset === -1) {
        workerScope.postMessage({ type: "stream-end", id });
      }
      return;
    }
    rowIndex = res.rowIndex;
    streamInput = data.subarray(res.fallbackOffset);
  }

  await emitStandardStream(
    id,
    streamInput,
    options,
    batchSize,
    delimCode,
    rowWidth,
    compactRows,
    rowIndex,
    rowIndex === 0 ? headOffset : undefined
  );
}

async function handleStreamHead(
  msg: Extract<ClientToWorkerMessage, { type: "stream-head" }>
): Promise<void> {
  const { id, payload, nominalEnd, totalSize, options, batchSize, initialCredits, compactRows, checkBoundary } = msg;
  initStreamCredits(id, initialCredits);
  activeParseIds.add(id);
  try {
    const bytes = new Uint8Array(await payload.arrayBuffer());
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }

    const head = peelStreamHeader(bytes, options, totalSize);
    if (!head || head.dataStart >= nominalEnd) {
      workerScope.postMessage({ type: "stream-meta", id, canSplit: false });
      return;
    }

    let sliceEnd = bytes.length;
    if (checkBoundary) {
      const cut = findBoundaryCut(
        bytes,
        nominalEnd,
        Math.min(bytes.length, nominalEnd + BOUNDARY_PROBE_BYTES),
        head.delimCode
      );
      if (cut < 0) {
        workerScope.postMessage({ type: "stream-meta", id, canSplit: false });
        return;
      }
      sliceEnd = cut;
      if (!checkSliceBoundarySafe(bytes.subarray(head.dataStart, sliceEnd), head.delimCode)) {
        workerScope.postMessage({ type: "stream-meta", id, canSplit: false });
        return;
      }
    }

    workerScope.postMessage({
      type: "stream-meta",
      id,
      canSplit: true,
      options: head.workerOptions,
      delimCode: head.delimCode,
      headers: head.headers,
    });

    const projectCols = head.workerOptions.columns === undefined;
    const transportOpts = head.headers && projectCols
      ? { ...head.workerOptions, header: false }
      : head.workerOptions;
    const rowWidth = projectCols ? head.headers?.length : undefined;
    await handleStreamSlice(
      id,
      bytes.subarray(head.dataStart, sliceEnd),
      transportOpts,
      batchSize,
      head.delimCode,
      rowWidth,
      compactRows
    );
  } catch (error) {
    cancelledIds.delete(id);
    postError(id, error);
  } finally {
    activeParseIds.delete(id);
    streamCredits.delete(id);
  }
}

async function handleStream(
  id: number,
  payload: string | ArrayBuffer | Blob | undefined,
  preloadId: number | undefined,
  nominalEnd: number | undefined,
  trimHead: boolean | undefined,
  options: CSVOptions,
  batchSize: number,
  initialCredits: number | undefined,
  checkBoundary?: boolean,
  delimCode?: number,
  rowWidth?: number,
  compactRows?: boolean
): Promise<void> {
  initStreamCredits(id, initialCredits);
  activeParseIds.add(id);
  try {
    let data: string | Uint8Array;
    if (preloadId !== undefined) {
      const pending = preloadBuffers.get(preloadId);
      preloadBuffers.delete(preloadId);
      data = pending ? await pending : await resolvePayload(payload!);
    } else {
      data = await resolvePayload(payload!);
    }
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }

    let trimSliceStart = 0;
    if (data instanceof Uint8Array && delimCode !== undefined) {
      let sliceStart = 0;
      let sliceEnd = data.length;
      if (trimHead) {
        const cut = findBoundaryCut(data, 0, Math.min(data.length, BOUNDARY_PROBE_BYTES), delimCode);
        if (cut < 0) {
          workerScope.postMessage({ type: "slice-unsafe", id, offset: 0 });
          return;
        }
        sliceStart = cut;
        trimSliceStart = sliceStart;
      }
      if (checkBoundary) {
        if (nominalEnd !== undefined) {
          const cut = findBoundaryCut(
            data,
            nominalEnd,
            Math.min(data.length, nominalEnd + BOUNDARY_PROBE_BYTES),
            delimCode
          );
          if (cut < 0) {
            workerScope.postMessage({ type: "slice-unsafe", id, offset: sliceStart });
            return;
          }
          sliceEnd = cut;
        }
        if (!checkSliceBoundarySafe(data.subarray(sliceStart, sliceEnd), delimCode)) {
          workerScope.postMessage({ type: "slice-unsafe", id, offset: sliceStart });
          return;
        }
      }
      if (sliceStart > 0 || sliceEnd < data.length) {
        data = data.subarray(sliceStart, sliceEnd);
      }
    }

    await handleStreamSlice(id, data, options, batchSize, delimCode, rowWidth, compactRows, trimHead ? trimSliceStart : undefined);
  } catch (error) {
    cancelledIds.delete(id);
    postError(id, error);
  } finally {
    activeParseIds.delete(id);
    streamCredits.delete(id);
  }
}

function unpackEncodeColumn(column: EncodeColumnSlice): Float64Array | ReadonlyArray<unknown> {
  if (column instanceof Float64Array || Array.isArray(column)) {return column;}
  const { text, lengths } = column as PackedStrings;
  const values = new Array<string>(lengths.length);
  let offset = 0;
  for (let i = 0; i < lengths.length; i++) {
    const end = offset + lengths[i]!;
    values[i] = text.slice(offset, end);
    offset = end;
  }
  return values;
}

function isPackedStrings(v: unknown): v is PackedStrings {
  return v !== null && typeof v === "object" && !(v instanceof Float64Array) && !Array.isArray(v) && "lengths" in v;
}

const utf8Encoder = new TextEncoder();

const WORKER_JIT_MAX_COLS = 256;
const WORKER_JIT_TILE_COLS = 64;
let workerF64Keys: Float64Array | undefined;
let workerF64Texts: Array<string | undefined> | undefined;

function workerFormatDecimal(value: number): string | number {
  if ((value | 0) === value) {return value;}
  if (workerF64Keys === undefined) {
    workerF64Keys = new Float64Array(F64_CACHE_SLOTS).fill(Number.NaN);
    workerF64Texts = new Array<string | undefined>(F64_CACHE_SLOTS);
  }
  const slot = hashF64Slot(value);
  if (workerF64Keys[slot] !== value) {
    workerF64Keys[slot] = value;
    workerF64Texts![slot] = undefined;
    return value;
  }
  return workerF64Texts![slot] ??= String(value);
}

type FlatEncodeBatchFn = (
  numCols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  cells: ReadonlyArray<unknown>,
  rowCount: number,
  hdr: string,
  hasHdr: boolean,
  esc: (s: string) => string,
  fmt: typeof workerFormatDecimal
) => string;

type ColEncodeBatchFn = (
  cols: ReadonlyArray<EncodeColumnSlice>,
  rowCount: number,
  hdr: string,
  hasHdr: boolean,
  esc: (s: string) => string,
  fmt: typeof workerFormatDecimal
) => string;

interface WorkerEncodeConfig {
  resolved: ResolvedEncodeOptions;
  keys?: ReadonlyArray<string>;
  colMap?: ReadonlyArray<number>;
  stride?: number;
  tags?: string;
  hdr: string;
  hasHdr: boolean;
  flatFn?: FlatEncodeBatchFn | null;
  colFn?: ColEncodeBatchFn | null;
  writeFloat?: F64ByteWriter;
}

const flatEncodeCache = new Map<string, FlatEncodeBatchFn>();
const colEncodeCache = new Map<string, ColEncodeBatchFn>();
const encodeConfigs = new Map<number, WorkerEncodeConfig>();
let workerJitDisabled = false;

function buildBatchRowParts(
  tags: string,
  delim: string,
  count: number,
  getExpr: (i: number) => string
) {
  const dLit = escapeTemplateText(delim);
  const vars = new Array<string>(count);
  const guards: Array<string> = [];
  const fast = new Array<string>(count);
  const slow = new Array<string>(count);
  for (let i = 0; i < count; i++) {
    const v = `v${i}`;
    vars[i] = `${v}=${getExpr(i)}`;
    const tag = tags[i];
    let sep = i + 1 < count ? dLit : "";
    const gen = `(${v}==null?'':typeof ${v}==='string'?('"'+esc(${v})+'"'):(typeof ${v}==='number'||typeof ${v}==='boolean')?${v}:'"'+esc(String(${v}))+'"')`;
    if (tag === "f") {
      fast[i] = `\${${v}}`;
    } else if (tag === "D") {
      fast[i] = `\${fmt(${v})}`;
    } else if (tag === "d") {
      guards.push(`typeof ${v}==='number'`);
      fast[i] = `\${fmt(${v})}`;
    } else if (tag === "n") {
      guards.push(`typeof ${v}==='number'`);
      fast[i] = `\${${v}}`;
    } else if (tag === "S") {
      fast[i] = `"\${${v}}"`;
    } else if (tag === "Q") {
      fast[i] = `"\${${v}.indexOf('"')===-1?${v}:esc(${v})}"`;
    } else if (tag === "s") {
      guards.push(`typeof ${v}==='string'&&${v}.indexOf('"')===-1`);
      fast[i] = `"\${${v}}"`;
    } else if (tag === "q") {
      guards.push(`typeof ${v}==='string'`);
      fast[i] = `"\${${v}.replaceAll('"','""')}"`;
    } else if (tag === "b") {
      guards.push(`typeof ${v}==='boolean'`);
      const suffix = i + 1 < count ? delim : "";
      sep = "";
      fast[i] = `\${${v}?${JSON.stringify("true" + suffix)}:${JSON.stringify("false" + suffix)}}`;
    } else {
      fast[i] = `\${${gen}}`;
    }
    fast[i] += sep;
    slow[i] = `\${${gen}}`;
  }
  return { vars, guards, fast: fast.join(""), slow: slow.join(dLit) };
}

function workerRowExpr(
  { guards, fast, slow }: ReturnType<typeof buildBatchRowParts>,
  tags: string
): string {
  if (guards.length > 0) {
    return `(${guards.join("&&")})?\`${fast}\`:\`${slow}\``;
  }
  return tags.includes("f") || tags.includes("D") || tags.includes("S") || tags.includes("Q")
    ? `\`${fast}\``
    : `\`${slow}\``;
}

function getFlatEncodeBatchFn(
  stride: number,
  colMap: ReadonlyArray<number>,
  tags: string,
  delim: string,
  nl: string
): FlatEncodeBatchFn | null {
  const width = colMap.length;
  if (workerJitDisabled || width > WORKER_JIT_MAX_COLS) {return null;}
  const key = `${stride}|${colMap.join(",")}|${tags}|${delim.length}:${delim}${nl}`;
  const cached = flatEncodeCache.get(key);
  if (cached !== undefined) {return cached;}
  try {
    let fn: FlatEncodeBatchFn;
    if (width <= WORKER_JIT_TILE_COLS) {
      const ncDecls: Array<string> = [];
      const seenNc = new Set<number>();
      for (let i = 0; i < width; i++) {
        const cm = colMap[i]!;
        if (cm >= 0 && !seenNc.has(cm)) {
          seenNc.add(cm);
          ncDecls.push(`nc${cm}=numCols[${cm}]`);
        }
      }
      const { vars, guards, fast, slow } = buildBatchRowParts(tags, delim, width, (i) => {
        const cm = colMap[i]!;
        return cm >= 0 ? `nc${cm}[r]` : `cells[si+${-1 - cm}]`;
      });
      const rowExpr = workerRowExpr({ vars, guards, fast, slow }, tags);
      const ncInit = ncDecls.length ? `var ${ncDecls.join(",")};` : "";
      const body =
        ncInit +
        `var r=0,si=0,out=hdr,nlStr=${JSON.stringify(nl)},buf=new Array(512);` +
        `while(r<rowCount){` +
        `var n=rowCount-r;if(n>512)n=512;` +
        `var prefix=r===0&&!hasHdr?"":nlStr;` +
        `for(var i=0;i<n;i++,r++,si+=${stride}){var ${vars.join(",")};buf[i]=${rowExpr};}` +
        `buf.length=n;out+=prefix+buf.join(nlStr);` +
        `}return out;`;
      fn = new Function("numCols", "cells", "rowCount", "hdr", "hasHdr", "esc", "fmt", body) as FlatEncodeBatchFn;
    } else {
      const segFns: Array<unknown> = [];
      const segNames: Array<string> = [];
      for (let segStart = 0, sIdx = 0; segStart < width; segStart += WORKER_JIT_TILE_COLS, sIdx++) {
        const segLen = Math.min(WORKER_JIT_TILE_COLS, width - segStart);
        const segTags = tags.slice(segStart, segStart + segLen);
        const parts = buildBatchRowParts(segTags, delim, segLen, (j) => {
          const cm = colMap[segStart + j]!;
          return cm >= 0 ? `numCols[${cm}][r]` : `cells[si+${-1 - cm}]`;
        });
        const rowExpr = workerRowExpr(parts, segTags);
        segFns.push(new Function("numCols", "cells", "r", "si", "esc", "fmt", `var ${parts.vars.join(",")};return ${rowExpr};`));
        segNames.push(`s${sIdx}`);
      }
      const joinExpr = segNames.map(n => `${n}(numCols,cells,r,si,esc,fmt)`).join(`+${JSON.stringify(delim)}+`);
      const body =
        `return function(numCols,cells,rowCount,hdr,hasHdr,esc,fmt){` +
        `var r=0,si=0,out=hdr,nlStr=${JSON.stringify(nl)},buf=new Array(512);` +
        `while(r<rowCount){` +
        `var n=rowCount-r;if(n>512)n=512;` +
        `var prefix=r===0&&!hasHdr?"":nlStr;` +
        `for(var i=0;i<n;i++,r++,si+=${stride}){buf[i]=${joinExpr};}` +
        `buf.length=n;out+=prefix+buf.join(nlStr);` +
        `}return out;};`;
      const factory = new Function(...segNames, body) as (...args: Array<unknown>) => FlatEncodeBatchFn;
      fn = factory(...segFns);
    }
    if (flatEncodeCache.size >= 64) {flatEncodeCache.delete(flatEncodeCache.keys().next().value!);}
    flatEncodeCache.set(key, fn);
    return fn;
  } catch {
    workerJitDisabled = true;
    return null;
  }
}

function getColEncodeBatchFn(
  colsCount: number,
  tags: string,
  delim: string,
  nl: string
): ColEncodeBatchFn | null {
  if (workerJitDisabled || colsCount > WORKER_JIT_MAX_COLS) {return null;}
  const key = `${colsCount}|${tags}|${delim.length}:${delim}${nl}`;
  const cached = colEncodeCache.get(key);
  if (cached !== undefined) {return cached;}
  try {
    let fn: ColEncodeBatchFn;
    if (colsCount <= WORKER_JIT_TILE_COLS) {
      const decls: Array<string> = [];
      for (let i = 0; i < colsCount; i++) {
        const t = tags[i];
        if (t === "S" || t === "Q") {
          decls.push(`t${i}=cols[${i}].text,l${i}=cols[${i}].lengths,o${i}=0`);
        } else {
          decls.push(`c${i}=cols[${i}]`);
        }
      }
      const parts = buildBatchRowParts(tags, delim, colsCount, (i) => {
        const t = tags[i];
        return t === "S" || t === "Q" ? `t${i}.slice(o${i},o${i}+=l${i}[r])` : `c${i}[r]`;
      });
      const rowExpr = workerRowExpr(parts, tags);
      const body =
        `var ${decls.join(",")};` +
        `var r=0,out=hdr,nlStr=${JSON.stringify(nl)},buf=new Array(512);` +
        `while(r<rowCount){` +
        `var n=rowCount-r;if(n>512)n=512;` +
        `var prefix=r===0&&!hasHdr?"":nlStr;` +
        `for(var i=0;i<n;i++,r++){var ${parts.vars.join(",")};buf[i]=${rowExpr};}` +
        `buf.length=n;out+=prefix+buf.join(nlStr);` +
        `}return out;`;
      fn = new Function("cols", "rowCount", "hdr", "hasHdr", "esc", "fmt", body) as ColEncodeBatchFn;
    } else {
      const segFns: Array<unknown> = [];
      const segNames: Array<string> = [];
      for (let segStart = 0, sIdx = 0; segStart < colsCount; segStart += WORKER_JIT_TILE_COLS, sIdx++) {
        const segLen = Math.min(WORKER_JIT_TILE_COLS, colsCount - segStart);
        const segTags = tags.slice(segStart, segStart + segLen);
        const parts = buildBatchRowParts(segTags, delim, segLen, (j) => {
          const ci = segStart + j;
          const t = tags[ci];
          return t === "S" || t === "Q"
            ? `cols[${ci}].text.slice(offs[${ci}],offs[${ci}]+=cols[${ci}].lengths[r])`
            : `cols[${ci}][r]`;
        });
        const rowExpr = workerRowExpr(parts, segTags);
        segFns.push(new Function("cols", "r", "offs", "esc", "fmt", `var ${parts.vars.join(",")};return ${rowExpr};`));
        segNames.push(`s${sIdx}`);
      }
      const joinExpr = segNames.map(n => `${n}(cols,r,offs,esc,fmt)`).join(`+${JSON.stringify(delim)}+`);
      const body =
        `return function(cols,rowCount,hdr,hasHdr,esc,fmt){` +
        `var r=0,out=hdr,nlStr=${JSON.stringify(nl)},buf=new Array(512),offs=new Int32Array(${colsCount});` +
        `while(r<rowCount){` +
        `var n=rowCount-r;if(n>512)n=512;` +
        `var prefix=r===0&&!hasHdr?"":nlStr;` +
        `for(var i=0;i<n;i++,r++){buf[i]=${joinExpr};}` +
        `buf.length=n;out+=prefix+buf.join(nlStr);` +
        `}return out;};`;
      const factory = new Function(...segNames, body) as (...args: Array<unknown>) => ColEncodeBatchFn;
      fn = factory(...segFns);
    }
    if (colEncodeCache.size >= 64) {colEncodeCache.delete(colEncodeCache.keys().next().value!);}
    colEncodeCache.set(key, fn);
    return fn;
  } catch {
    workerJitDisabled = true;
    return null;
  }
}

function canEncodeDirectBytes(tags: string, delim: string, nl: string): boolean {
  const width = tags.length;
  if (width === 0 || delim.length !== 1 || delim.charCodeAt(0) >= 128 || (nl !== "\n" && nl !== "\r\n")) {
    return false;
  }
  let numCols = 0;
  for (let i = 0; i < width; i++) {
    const ch = tags[i]!;
    if (ch === "f" || ch === "D" || ch === "d" || ch === "n" || ch === "i" || ch === "I" || ch === "p") {
      numCols++;
    } else if (ch !== "s" && ch !== "S" && ch !== "b") {
      return false;
    }
  }
  return numCols > 0 && numCols * 2 >= width;
}

function encodeDirectBytes(
  msg: Extract<ClientToWorkerMessage, { type: "encode-flat" | "encode-columnar" }>,
  cfg: WorkerEncodeConfig,
  tags: string
): Uint8Array | null {
  const { resolved } = cfg;
  const delim = resolved.cellDelimiter;
  const nl = resolved.lineDelimiter;
  if (!canEncodeDirectBytes(tags, delim, nl)) {return null;}

  const rowCount = msg.rowCount;
  const width = tags.length;
  const isFlat = msg.type === "encode-flat";
  const colMap = isFlat ? (msg.colMap ?? cfg.colMap!) : undefined;
  const stride = isFlat ? (msg.stride ?? cfg.stride!) : 0;
  const delimCode = delim.charCodeAt(0);
  const crlf = nl === "\r\n";

  // Precompute per-column descriptors:
  // kind: 0 = Float64Array, 1 = generic number, 2 = bool, 3 = PackedStrings ("S"), 4 = string ("s")
  const kinds = new Uint8Array(width);
  const f64Cols = new Array<Float64Array | undefined>(width);
  const arrCols = new Array<ReadonlyArray<unknown> | undefined>(width);
  const psTexts = new Array<string | undefined>(width);
  const psLens = new Array<Uint8Array | Uint32Array | undefined>(width);
  const psOffs = new Int32Array(width);
  const cellOffs = new Int32Array(width);

  for (let c = 0; c < width; c++) {
    const tag = tags[c]!;
    if (isFlat) {
      const cm = colMap![c]!;
      if (cm >= 0) {
        const vec = msg.numCols[cm]!;
        if (vec instanceof Float64Array) {
          kinds[c] = 0;
          f64Cols[c] = vec;
        } else {
          kinds[c] = tag === "b" ? 2 : tag === "s" ? 4 : 1;
          arrCols[c] = vec;
        }
      } else {
        cellOffs[c] = -1 - cm;
        kinds[c] = tag === "b" ? 2 : tag === "s" ? 4 : 1;
      }
    } else {
      const vec = msg.columns[c]!;
      if (vec instanceof Float64Array) {
        kinds[c] = 0;
        f64Cols[c] = vec;
      } else if (tag === "S" && isPackedStrings(vec)) {
        kinds[c] = 3;
        psTexts[c] = vec.text;
        psLens[c] = vec.lengths;
      } else if (Array.isArray(vec)) {
        kinds[c] = tag === "b" ? 2 : tag === "s" ? 4 : 1;
        arrCols[c] = vec;
      } else {
        return null;
      }
    }
  }

  const writeFloat = (cfg.writeFloat ??= createF64ByteWriter(delimCode, width));
  const includeHdr = !msg.omitHeader && cfg.hasHdr;
  const hdrBytes = includeHdr ? utf8Encoder.encode(cfg.hdr) : null;
  const hdrLen = hdrBytes ? hdrBytes.byteLength : 0;

  let buf = new Uint8Array(Math.max(4096, rowCount * (width * 14 + 4) + hdrLen + 64));
  let view = new DataView(buf.buffer);
  let p = 0;

  const ensure = (need: number) => {
    if (p + need <= buf.length) {return;}
    const next = new Uint8Array(Math.max(buf.length * 2, p + need));
    next.set(buf.subarray(0, p));
    buf = next;
    view = new DataView(buf.buffer);
  };

  if (msg.prefixNewline) {
    if (crlf) {buf[p++] = 13;}
    buf[p++] = 10;
  }
  if (hdrBytes !== null) {
    ensure(hdrLen + 4);
    buf.set(hdrBytes, p);
    p += hdrLen;
    if (crlf) {buf[p++] = 13;}
    buf[p++] = 10;
  }

  const rowGuard = width * 28 + 32;
  const cells = isFlat ? msg.cells : undefined;

  for (let r = 0, si = 0; r < rowCount; r++, si += stride) {
    if (p + rowGuard > buf.length) {ensure(rowGuard);}
    for (let c = 0; c < width; c++) {
      const kind = kinds[c]!;
      if (kind === 0) {
        const v = f64Cols[c]![r]!;
        p = (v | 0) === v ? writeInt32(buf, p, v, delimCode) : writeFloat(buf, view, p, v, c);
      } else if (kind === 1) {
        const arr = arrCols[c];
        const v = arr !== undefined ? arr[r] : cells![si + cellOffs[c]!];
        if (typeof v !== "number") {return null;}
        p = (v | 0) === v ? writeInt32(buf, p, v, delimCode) : writeFloat(buf, view, p, v, c);
      } else if (kind === 2) {
        const arr = arrCols[c];
        const v = arr !== undefined ? arr[r] : cells![si + cellOffs[c]!];
        if (typeof v !== "boolean") {return null;}
        if (v) {
          buf[p++] = 116; buf[p++] = 114; buf[p++] = 117; buf[p++] = 101; buf[p++] = delimCode;
        } else {
          buf[p++] = 102; buf[p++] = 97; buf[p++] = 108; buf[p++] = 115; buf[p++] = 101; buf[p++] = delimCode;
        }
      } else if (kind === 3) {
        const len = psLens[c]![r]!;
        const start = psOffs[c]!;
        psOffs[c] = start + len;
        if (p + len + 32 > buf.length) {ensure(len + 32);}
        const psText = psTexts[c]!;
        buf[p++] = 34;
        for (let k = 0; k < len; k++) {
          const ch = psText.charCodeAt(start + k);
          if (ch > 127) {return null;}
          buf[p++] = ch;
        }
        buf[p++] = 34;
        buf[p++] = delimCode;
      } else {
        const arr = arrCols[c];
        const v = arr !== undefined ? arr[r] : cells![si + cellOffs[c]!];
        if (typeof v !== "string") {return null;}
        const len = v.length;
        if (p + len + 32 > buf.length) {ensure(len + 32);}
        buf[p++] = 34;
        for (let k = 0; k < len; k++) {
          const ch = v.charCodeAt(k);
          if (ch > 127 || ch === 34) {return null;}
          buf[p++] = ch;
        }
        buf[p++] = 34;
        buf[p++] = delimCode;
      }
    }
    if (r + 1 < rowCount) {
      if (crlf) {
        buf[p - 1] = 13;
        buf[p++] = 10;
      } else {
        buf[p - 1] = 10;
      }
    } else {
      p--;
    }
  }

  return buf.subarray(0, p);
}

function handleEncode(msg: Extract<ClientToWorkerMessage, EncodePayload>): void {
  const { id } = msg;
  try {
    if (cancelledIds.delete(id)) {return;}
    let cfg = msg.configId !== undefined ? encodeConfigs.get(msg.configId) : undefined;
    if (!cfg || msg.options !== undefined) {
      const options = msg.options!;
      const resolved: ResolvedEncodeOptions = {
        header: options.header ?? false,
        cast: options.cast ?? true,
        lineDelimiter: options.newline || "\r\n",
        cellDelimiter: options.delimiter || ",",
      };
      const keys = msg.keys;
      const colMap = msg.type === "encode-flat" ? msg.colMap : undefined;
      const stride = msg.type === "encode-flat" ? msg.stride : undefined;
      const tags = msg.type === "encode-flat" || msg.type === "encode-columnar" ? msg.tags : undefined;
      let hasHdr = false;
      let hdr = "";
      if (resolved.header) {
        const fields = Array.isArray(resolved.header) ? resolved.header : (keys ?? []);
        if (fields.length > 0 || Array.isArray(resolved.header)) {
          hdr = encodeHeaderRow(fields, resolved.cellDelimiter);
          hasHdr = true;
        }
      }
      cfg = { resolved, keys, colMap, stride, tags, hdr, hasHdr };
      if (msg.configId !== undefined) {
        if (encodeConfigs.size >= 32) {encodeConfigs.delete(encodeConfigs.keys().next().value!);}
        encodeConfigs.set(msg.configId, cfg);
      }
    }

    // Specialize for the actual transferred vectors. A projected column can
    // promote from Float64Array to a mixed array without changing its slot,
    // and PackedStrings columns are checked once per batch for quotes.
    if (cfg.tags && msg.type !== "encode") {
      const vectors = msg.type === "encode-flat" ? msg.numCols : msg.columns;
      let tags = cfg.tags;
      for (let c = 0; c < tags.length; c++) {
        const vector = vectors[cfg.colMap?.[c] ?? c];
        const tag = tags[c]!;
        let next: string;
        if (vector instanceof Float64Array) {
          next = "f";
        } else if (msg.type === "encode-columnar" && isPackedStrings(vector)) {
          next = vector.text.indexOf('"') === -1 ? "S" : "Q";
        } else {
          next = tag === "f" || tag === "S" || tag === "Q" ? "x" : tag;
        }
        if (next !== tag) {tags = tags.slice(0, c) + next + tags.slice(c + 1);}
      }
      if (tags !== cfg.tags) {
        cfg.tags = tags;
        cfg.flatFn = cfg.colFn = undefined;
      }
    }

    const { resolved } = cfg;
    const keys = msg.keys ?? cfg.keys;

    // Direct-to-Uint8Array fast path for ASCII-delimited numeric-dominant batches.
    if (
      !msg.stringResult &&
      msg.type !== "encode" &&
      !msg.boundary &&
      !Array.isArray(resolved.cast) &&
      msg.rowCount > 0 &&
      cfg.tags !== undefined
    ) {
      const columnarValid =
        msg.type === "encode-flat" ||
        (msg.columns.length > 0 &&
          msg.columns.every((c) =>
            c instanceof Float64Array
              ? c.length >= msg.rowCount
              : Array.isArray(c)
                ? c.length >= msg.rowCount
                : (c as PackedStrings).lengths.length >= msg.rowCount
          ));
      if (columnarValid) {
        const u8 = encodeDirectBytes(msg, cfg, cfg.tags);
        if (u8 !== null) {
          if (msg.blobResult) {
            workerScope.postMessage({ type: "encode-result", id, blob: new Blob([u8 as Uint8Array<ArrayBuffer>]) });
          } else {
            const buffer =
              u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
                ? (u8.buffer as ArrayBuffer)
                : u8.slice().buffer;
            workerScope.postMessage({ type: "encode-result", id, buffer }, [buffer]);
          }
          return;
        }
      }
    }

    let text: string | null = null;
    if (msg.type === "encode-flat" && !Array.isArray(resolved.cast)) {
      const colMap = msg.colMap ?? cfg.colMap!;
      const stride = msg.stride ?? cfg.stride!;
      const tags = cfg.tags!;
      const fn =
        cfg.flatFn !== undefined
          ? cfg.flatFn
          : (cfg.flatFn = getFlatEncodeBatchFn(stride, colMap, tags, resolved.cellDelimiter, resolved.lineDelimiter));
      if (fn !== null) {
        text = fn(
          msg.numCols,
          msg.cells,
          msg.rowCount,
          msg.omitHeader ? "" : cfg.hdr,
          msg.omitHeader ? false : cfg.hasHdr,
          escapeQuotes,
          workerFormatDecimal
        );
      } else {
        // Fallback when JIT is disabled by CSP: reconstruct columns for core encoder.
        const cols = colMap.map((cm) => {
          if (cm >= 0) {return msg.numCols[cm]!;}
          const off = -1 - cm;
          const arr = new Array<unknown>(msg.rowCount);
          for (let r = 0, si = off; r < msg.rowCount; r++, si += stride) {arr[r] = msg.cells[si];}
          return arr;
        });
        text = createColumnarEncodeSession(cols, keys ?? [], msg.rowCount, resolved, DEFAULT_SERIALIZE)
          .encodeRange(0, msg.rowCount, !msg.omitHeader);
      }
    } else if (
      msg.type === "encode-columnar" &&
      (msg.tags ?? cfg.tags) !== undefined &&
      !Array.isArray(resolved.cast) &&
      msg.rowCount > 0 &&
      msg.columns.length > 0 &&
      msg.columns.every((c) =>
        c instanceof Float64Array
          ? c.length >= msg.rowCount
          : Array.isArray(c)
            ? c.length >= msg.rowCount
            : (c as PackedStrings).lengths.length >= msg.rowCount
      )
    ) {
      const fn =
        cfg.colFn !== undefined
          ? cfg.colFn
          : (cfg.colFn = getColEncodeBatchFn(
              msg.columns.length,
              cfg.tags!,
              resolved.cellDelimiter,
              resolved.lineDelimiter
            ));
      if (fn !== null) {
        text = fn(
          msg.columns,
          msg.rowCount,
          msg.omitHeader ? "" : cfg.hdr,
          msg.omitHeader ? false : cfg.hasHdr,
          escapeQuotes,
          workerFormatDecimal
        );
      }
    }

    if (text === null) {
      const session = msg.type === "encode"
        ? createEncodeSession(msg.data, resolved, DEFAULT_SERIALIZE, keys)
        : msg.type === "encode-columnar"
          ? createColumnarEncodeSession(
              msg.columns.map(unpackEncodeColumn), keys ?? [], msg.rowCount, resolved, DEFAULT_SERIALIZE
            )
          : null!;
      text = session.encodeRange(0, session.totalRows, !msg.omitHeader);
    }

    const csv = msg.boundary
      ? msg.boundary.prefix + text + msg.boundary.suffix
      : msg.prefixNewline ? resolved.lineDelimiter + text : text;
    if (msg.stringResult) {
      workerScope.postMessage({ type: "encode-result", id, text: csv });
    } else if (msg.blobResult) {
      // Composing Blob handles on the page avoids holding and copying all UTF-8 buffers there.
      workerScope.postMessage({ type: "encode-result", id, blob: new Blob([csv]) });
    } else {
      const buffer = utf8Encoder.encode(csv).buffer;
      workerScope.postMessage({ type: "encode-result", id, buffer }, [buffer]);
    }
  } catch (error) {
    postError(id, error);
  }
}

workerScope.onmessage = (event: MessageEvent<ClientToWorkerMessage>) => {
  const msg = event.data;
  if (!msg) {return;}

  if (msg.type === "cancel") {
    // A reply may already be in transit when the client cancels.
    if (!activeParseIds.has(msg.id)) {return;}
    cancelledIds.add(msg.id);
    const credits = streamCredits.get(msg.id);
    if (credits) {
      streamCredits.delete(msg.id);
      credits.wake?.();
    }
    return;
  }

  if (msg.type === "stream-credit") {
    const credits = streamCredits.get(msg.id);
    if (credits) {
      credits.remaining += msg.count;
      if (credits.remaining > 0) {credits.wake?.();}
    }
    return;
  }

  if (msg.type === "preload") {
    preloadBuffers.set(msg.id, msg.payload.arrayBuffer().then((ab) => new Uint8Array(ab)));
    return;
  }

  if (msg.type === "cancel-preload") {
    preloadBuffers.delete(msg.id);
    return;
  }

  if (msg.type === "parse") {
    void handleParse(msg.id, msg.payload, msg.options, msg.checkBoundary, msg.delimCode, msg.packColumns);
    return;
  }

  if (msg.type === "encode" || msg.type === "encode-columnar" || msg.type === "encode-flat") {
    handleEncode(msg);
    return;
  }

  if (msg.type === "stream-head") {
    void handleStreamHead(msg);
    return;
  }

  if (msg.type === "stream") {
    void handleStream(
      msg.id,
      msg.payload,
      msg.preloadId,
      msg.nominalEnd,
      msg.trimHead,
      msg.options,
      msg.batchSize,
      msg.initialCredits,
      msg.checkBoundary,
      msg.delimCode,
      msg.rowWidth,
      msg.compactRows
    );
  }
};
