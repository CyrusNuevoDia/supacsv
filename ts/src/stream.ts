import { encodeUTF8String } from "./bytes";
import { DEFAULT_DESERIALIZE } from "./parse/cast";
import { streamCSV } from "./parse/stream";
import {
  createColumnarEncodeSession,
  createEncodeSession,
  createStreamEncodeSession,
  DEFAULT_SERIALIZE,
  extractColumnarLayout,
  isColumnarInput,
  resolveEncodeOptions,
} from "./stringify";
import type {
  CSVAsyncStreamEncodeInput,
  CSVAsyncStreamInput,
  CSVEncodeRow,
  CSVOptions,
  CSVStreamEncodeInput,
  CSVStreamInput,
  CSVSyncStreamEncodeInput,
  CSVSyncStreamInput,
} from "./types";

const STREAM_ENCODE_CHUNK_ROWS = 2000;

/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export function parse<T = Array<any>>(
  source: CSVSyncStreamInput,
  options: CSVOptions & { header: false }
): IterableIterator<T>;
export function parse<T = Record<string, any>>(
  source: CSVSyncStreamInput,
  options?: CSVOptions
): IterableIterator<T>;
export function parse<T = Record<string, any>>(
  source: CSVSyncStreamInput,
  callback: (record: T, index: number) => void
): void;
export function parse<T = Array<any>>(
  source: CSVSyncStreamInput,
  options: CSVOptions & { header: false },
  callback: (record: T, index: number) => void
): void;
export function parse<T = Record<string, any>>(
  source: CSVSyncStreamInput,
  options: CSVOptions,
  callback: (record: T, index: number) => void
): void;
export function parse<T = Array<any>>(
  source: CSVAsyncStreamInput,
  options: CSVOptions & { header: false }
): AsyncIterableIterator<T>;
export function parse<T = Record<string, any>>(
  source: CSVAsyncStreamInput,
  options?: CSVOptions
): AsyncIterableIterator<T>;
export function parse<T = Record<string, any>>(
  source: CSVAsyncStreamInput,
  callback: (record: T, index: number) => void
): Promise<void>;
export function parse<T = Array<any>>(
  source: CSVAsyncStreamInput,
  options: CSVOptions & { header: false },
  callback: (record: T, index: number) => void
): Promise<void>;
export function parse<T = Record<string, any>>(
  source: CSVAsyncStreamInput,
  options: CSVOptions,
  callback: (record: T, index: number) => void
): Promise<void>;
/* oxlint-enable typescript/no-explicit-any */
export function parse<T = unknown>(
  source: CSVStreamInput,
  optionsOrCallback?: CSVOptions | ((record: T, index: number) => void),
  callback?: (record: T, index: number) => void
): IterableIterator<T> | AsyncIterableIterator<T> | void | Promise<void> {
  const opts = typeof optionsOrCallback === "function" ? {} : (optionsOrCallback ?? {});
  const cb = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
  return streamCSV(
    source,
    opts,
    DEFAULT_DESERIALIZE,
    cb as ((row: unknown, index: number) => void) | undefined
  ) as IterableIterator<T> | AsyncIterableIterator<T> | void | Promise<void>;
}

function isAsyncIterable<T>(value: T): value is Extract<T, AsyncIterable<CSVEncodeRow>> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    Symbol.asyncIterator in value &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  );
}

function isSyncIterable<T>(value: T): value is Extract<T, Iterable<CSVEncodeRow>> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    Symbol.iterator in value &&
    typeof (value as Iterable<unknown>)[Symbol.iterator] === "function"
  );
}

function* stringifySyncGenerator(
  data: CSVSyncStreamEncodeInput,
  options?: CSVOptions
): IterableIterator<string> {
  if (isColumnarInput(data)) {
    const resolved = resolveEncodeOptions(data, options);
    const layout = extractColumnarLayout(data, resolved.header);
    const session = createColumnarEncodeSession(
      layout.columns,
      layout.keys,
      layout.rowCount,
      resolved,
      DEFAULT_SERIALIZE
    );
    const total = session.totalRows;
    if (total === 0) {
      const headerChunk = session.encodeRange(0, 0, true);
      if (headerChunk.length > 0) {yield headerChunk;}
      return;
    }
    const nl = session.lineDelimiter;
    for (let start = 0; start < total; start += STREAM_ENCODE_CHUNK_ROWS) {
      const end = Math.min(start + STREAM_ENCODE_CHUNK_ROWS, total);
      const chunk = session.encodeRange(start, end, start === 0);
      if (end < total) {yield chunk + nl;}
      else if (chunk) {yield chunk;}
    }
    return;
  }

  if (Array.isArray(data)) {
    const resolved = resolveEncodeOptions(data, options);
    const session = createEncodeSession(data, resolved, DEFAULT_SERIALIZE);
    const total = session.totalRows;
    if (total === 0) {
      const headerChunk = session.encodeRange(0, 0, true);
      if (headerChunk.length > 0) {yield headerChunk;}
      return;
    }
    const nl = session.lineDelimiter;
    for (let start = 0; start < total; start += STREAM_ENCODE_CHUNK_ROWS) {
      const end = Math.min(start + STREAM_ENCODE_CHUNK_ROWS, total);
      const chunk = session.encodeRange(start, end, start === 0);
      if (end < total) {yield chunk + nl;}
      else if (chunk) {yield chunk;}
    }
    return;
  }

  if (!isSyncIterable(data)) {
    throw new Error("Incompatible format!");
  }

  const batch: Array<CSVEncodeRow> = [];
  const session = createStreamEncodeSession(options);
  for (const row of data) {
    batch.push(row);
    if (batch.length === STREAM_ENCODE_CHUNK_ROWS) {
      yield session.encodeBatch(batch);
      batch.length = 0;
    }
  }
  if (batch.length) {yield session.encodeBatch(batch);}
}

async function* stringifyAsyncGenerator(
  data: CSVAsyncStreamEncodeInput,
  options?: CSVOptions
): AsyncIterableIterator<string> {
  const batch: Array<CSVEncodeRow> = [];
  const session = createStreamEncodeSession(options);
  for await (const row of data) {
    batch.push(row);
    if (batch.length === STREAM_ENCODE_CHUNK_ROWS) {
      yield session.encodeBatch(batch);
      batch.length = 0;
    }
  }
  if (batch.length) {yield session.encodeBatch(batch);}
}

export function stringify(
  data: CSVSyncStreamEncodeInput,
  options?: CSVOptions
): IterableIterator<string>;
export function stringify(
  data: CSVAsyncStreamEncodeInput,
  options?: CSVOptions
): AsyncIterableIterator<string>;
export function stringify(
  data: CSVStreamEncodeInput,
  options?: CSVOptions
): IterableIterator<string> | AsyncIterableIterator<string> {
  if (isAsyncIterable(data) && !Array.isArray(data) && !isColumnarInput(data)) {
    return stringifyAsyncGenerator(data, options);
  }
  return stringifySyncGenerator(data as CSVSyncStreamEncodeInput, options);
}

// A custom separator or cast can put the two halves of a surrogate pair in different chunks.
function createChunkEncoder() {
  let pending = "";
  return (chunk: string, flush = false) => {
    const text = pending + chunk;
    const last = text.charCodeAt(text.length - 1);
    if (!flush && last >= 0xd8_00 && last <= 0xdb_ff) {
      pending = text.slice(-1);
      return encodeUTF8String(text.slice(0, -1));
    }
    pending = "";
    return encodeUTF8String(text);
  };
}

function isAsciiOptions(options?: CSVOptions): boolean {
  if (Array.isArray(options?.cast)) {return false;}
  const d = options?.delimiter;
  if (d) {
    for (let i = 0; i < d.length; i++) {if (d.charCodeAt(i) > 127) {return false;}}
  }
  const nl = options?.newline;
  if (nl) {
    for (let i = 0; i < nl.length; i++) {if (nl.charCodeAt(i) > 127) {return false;}}
  }
  return true;
}

function* bytesSyncGenerator(
  data: CSVSyncStreamEncodeInput,
  options?: CSVOptions
): IterableIterator<Uint8Array> {
  if (isAsciiOptions(options)) {
    if (isColumnarInput(data)) {
      const resolved = resolveEncodeOptions(data, options);
      const layout = extractColumnarLayout(data, resolved.header);
      const session = createColumnarEncodeSession(
        layout.columns,
        layout.keys,
        layout.rowCount,
        resolved,
        DEFAULT_SERIALIZE
      );
      const total = session.totalRows;
      if (total === 0) {
        const hdr = session.encodeRangeBytes(0, 0, true);
        if (hdr.byteLength > 0) {yield hdr;}
        return;
      }
      for (let start = 0; start < total; start += STREAM_ENCODE_CHUNK_ROWS) {
        const end = Math.min(start + STREAM_ENCODE_CHUNK_ROWS, total);
        const chunk = session.encodeRangeBytes(start, end, start === 0, start > 0);
        if (chunk.byteLength > 0) {
          yield chunk;
        }
      }
      return;
    }
    if (Array.isArray(data)) {
      const resolved = resolveEncodeOptions(data, options);
      const session = createEncodeSession(data, resolved, DEFAULT_SERIALIZE);
      const total = session.totalRows;
      if (total === 0) {
        const hdr = session.encodeRangeBytes(0, 0, true);
        if (hdr.byteLength > 0) {yield hdr;}
        return;
      }
      for (let start = 0; start < total; start += STREAM_ENCODE_CHUNK_ROWS) {
        const end = Math.min(start + STREAM_ENCODE_CHUNK_ROWS, total);
        const chunk = session.encodeRangeBytes(start, end, start === 0, start > 0);
        if (chunk.byteLength > 0) {
          yield chunk;
        }
      }
      return;
    }
    if (isSyncIterable(data)) {
      const batch: Array<CSVEncodeRow> = [];
      const session = createStreamEncodeSession(options);
      for (const row of data) {
        batch.push(row);
        if (batch.length === STREAM_ENCODE_CHUNK_ROWS) {
          yield session.encodeBatchBytes(batch);
          batch.length = 0;
        }
      }
      if (batch.length) {
        const out = session.encodeBatchBytes(batch);
        if (out.byteLength > 0) {yield out;}
      }
      return;
    }
  }

  const encode = createChunkEncoder();
  for (const chunk of stringifySyncGenerator(data, options)) {yield encode(chunk);}
  const tail = encode("", true);
  if (tail.length) {yield tail;}
}

async function* bytesAsyncGenerator(
  data: CSVAsyncStreamEncodeInput,
  options?: CSVOptions
): AsyncIterableIterator<Uint8Array> {
  if (isAsciiOptions(options)) {
    const batch: Array<CSVEncodeRow> = [];
    const session = createStreamEncodeSession(options);
    for await (const row of data) {
      batch.push(row);
      if (batch.length === STREAM_ENCODE_CHUNK_ROWS) {
        yield session.encodeBatchBytes(batch);
        batch.length = 0;
      }
    }
    if (batch.length) {
      const out = session.encodeBatchBytes(batch);
      if (out.byteLength > 0) {yield out;}
    }
    return;
  }
  const encode = createChunkEncoder();
  for await (const chunk of stringifyAsyncGenerator(data, options)) {yield encode(chunk);}
  const tail = encode("", true);
  if (tail.length) {yield tail;}
}

export function bytes(
  data: CSVSyncStreamEncodeInput,
  options?: CSVOptions
): IterableIterator<Uint8Array>;
export function bytes(
  data: CSVAsyncStreamEncodeInput,
  options?: CSVOptions
): AsyncIterableIterator<Uint8Array>;
export function bytes(
  data: CSVStreamEncodeInput,
  options?: CSVOptions
): IterableIterator<Uint8Array> | AsyncIterableIterator<Uint8Array> {
  if (isAsyncIterable(data) && !Array.isArray(data) && !isColumnarInput(data)) {
    return bytesAsyncGenerator(data, options);
  }
  return bytesSyncGenerator(data as CSVSyncStreamEncodeInput, options);
}
