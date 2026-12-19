import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { bytes as coreBytes } from "../bytes";
import { extractObjectKeys } from "../encode-fields";
import { createColumnProjection, emptyColumnarResult } from "../parse/analytics";
import {
  CELL_FALSE,
  CELL_NUM,
  CELL_TRUE,
  parseRowsSlicePacked,
} from "../parse/bytes";
import type { PackedRowsSlice } from "../parse/bytes";
import { createObjectRowBuilder } from "../parse/row-builder";
import { POW10_F64 } from "../parse/cast";
import { detectCellDelimiterBytes, detectLineDelimiterBytes } from "../parse/detect";
import { detectDelimiter, detectNewline, parse as coreParse } from "../parse/index";
import { bytes as coreStreamBytes, parse as coreStreamParse, stringify as coreStreamStringify } from "../stream";
import { getCompiledScannerModule, WASM_CHUNK_SIZE } from "../parse/wasm-simd";
import {
  createColumnarEncodeSession,
  createEncodeSession,
  DEFAULT_SERIALIZE,
  extractColumnarLayout,
  isColumnarInput,
  resolveEncodeOptions,
  stringify as coreStringify,
} from '../stringify';
import type { CSVEncodeInput, CSVOptions, CSVStreamEncodeInput, CSVSyncStreamEncodeInput } from "../types";
import { BooleanColumn } from "./boolean-column";
import { createFileSlice, parseBytesPackedColumnar, unpackWorkerGroups, StringColumn } from './string-column';
import type { PackedColumnResult, PackedSliceResult } from './string-column';
import {
  abortSharedF64,
  runSharedF64Lane,
  SHARED_CTRL_ABORT,
  SHARED_CTRL_COL_COUNT,
  SHARED_CTRL_LEN,
  SHARED_CTRL_NUM_LANES,
  SHARED_CTRL_OUT_CAP_ROWS,
  SHARED_CTRL_OUT_COL_COUNT,
  SHARED_CTRL_PHASE1_DONE,
  SHARED_CTRL_PHASE1_GO,
  SHARED_CTRL_ROW_STARTS_BASE,
  SHARED_CTRL_SLICE_ENDS_BASE,
  SHARED_CTRL_SLICE_STARTS_BASE,
  SHARED_CTRL_TOTAL_ROWS,
} from "./shared-f64";
import type { SharedF64LaneResult } from "./shared-f64";
import type {
  EncodeDiscardRequest,
  EncodePreparedResponse,
  EncodeSliceRequest,
  EncodeSliceResponse,
  EncodeStringResponse,
  EncodeWriteRequest,
  EncodeWriteResponse,
  MergeF64Request,
  MergeF64Response,
  ParseDirectResponse,
  ParseRowsSliceRequest,
  ParseRowsSliceResponse,
  ParseSharedF64Request,
  ParseSliceRequest,
  ParseSliceResponse,
  ThreadWorkerResponse,
} from "./threads-worker";
import type {
  BooleanColumnChunk,
  ParallelColumnarResult,
  ParallelColumnData,
  ParallelEncodeOptions,
  ParallelInput,
  ParallelParseOptions,
  StringColumnChunk,
} from "./types";
import {
  getCompiledPackerModule,
  getCompiledSharedPackerModule,
  resetSharedPackerCache,
} from "./wasm-packer";
import {
  WASM_PACK_MAX_COLS,
  WASM_SHARED_COL_MAP_OFFSET,
  WASM_SHARED_CTRL_OFFSET,
  WASM_SHARED_INPUT_OFFSET,
  WASM_SHARED_MAX_PAGES,
  WASM_SHARED_POW10_OFFSET,
} from "./wasm-packer-bytes";

export { BooleanColumn, detectDelimiter, detectNewline, StringColumn };
export * from "../types";
export type {
  BooleanColumnChunk,
  ParallelColumnarResult,
  ParallelColumnData,
  ParallelEncodeOptions,
  ParallelInput,
  ParallelParseOptions,
  StringColumnChunk,
};

const IS_BUN = (globalThis as Record<string, unknown>).Bun !== undefined;
const SHARED_F64_MAX_LANES = 32;
const PARALLEL_MIN_BYTES = 3 * 1024 * 1024;
const MIN_SLICE_BYTES = 128 * 1024;
const HEAD_SAMPLE_BYTES = 64 * 1024;
const MULTILINE_QUOTE_SCAN_BYTES = 16 * 1024;
const INITIAL_PROBE_BYTES = 4096;
const BOUNDARY_PROBE_BYTES = 64 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 10_000;
const ENCODE_PARALLEL_MIN_ROWS = 4000;
const ENCODE_JIT_MAX_COLS = 1024;
const ENCODE_JIT_TILE_COLS = 64;
const PACKED_STRINGS_MIN_CELLS = 10_000;
const PACKED_NULL = 0xff_ff_ff_fc;
const PACKED_FALSE = 0xff_ff_ff_fd;
const PACKED_TRUE = 0xff_ff_ff_fe;
const PACKED_OTHER = 0xff_ff_ff_ff;

interface PoolWorker {
  worker: Worker;
  retired: boolean;
  sabBusy: boolean;
  numericInput?: SharedArrayBuffer;
  pending: Map<
    number,
    {
      resolve: (value: ThreadWorkerResponse) => void;
      reject: (err: Error) => void;
    }
  >;
}

let pool: Array<PoolWorker> = [];
let nextReqId = 1;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let cachedWorkerURL: URL | null = null;
let sharedF64ScratchMem: WebAssembly.Memory | null = null;
let generation = 0;
let activeOperations = 0;
// Each acquisition returns a unique worker array, even when it reuses every worker.
let sharedF64Owner: Array<PoolWorker> | null = null;
let rowInputSab: SharedArrayBuffer | null = null;
let rowInputOwner: Array<PoolWorker> | null = null;

function resolveWorkerURL(): URL {
  if (cachedWorkerURL !== null) {return cachedWorkerURL;}
  const selfURL = new URL(import.meta.url);
  // Built dist/ bundle: parallel-threads.mjs -> parallel-threads-worker.mjs
  // Source execution (bun test / tsx): threads.ts -> threads-worker.ts
  const isSource = selfURL.pathname.endsWith(".ts");
  cachedWorkerURL = new URL(
    isSource ? "./threads-worker.ts" : "./parallel-threads-worker.mjs",
    selfURL
  );
  return cachedWorkerURL;
}

function getAvailableCPUs(): number {
  return typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : os.cpus().length;
}

function getDefaultWorkerCount(): number {
  return Math.max(1, getAvailableCPUs() - 1);
}

function resolveWorkerCount(opt: ParallelParseOptions["workers"]): number {
  if (opt === false || opt === 1) {return 1;}
  if (opt === true || opt === "auto" || opt === undefined) {
    return getDefaultWorkerCount();
  }
  if (typeof opt === "number" && Number.isFinite(opt)) {
    return Math.max(1, Math.floor(opt));
  }
  return getDefaultWorkerCount();
}

function getDefaultEncodeWorkerCount(): number {
  return Math.max(1, getAvailableCPUs() - 1);
}

function resolveEncodeWorkerCount(opt: ParallelParseOptions["workers"]): number {
  if (opt === false || opt === 1) {return 1;}
  if (opt === true || opt === "auto" || opt === undefined) {
    return getDefaultEncodeWorkerCount();
  }
  if (typeof opt === "number" && Number.isFinite(opt)) {
    return Math.max(1, Math.floor(opt));
  }
  return getDefaultEncodeWorkerCount();
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function releasePool(ownerGeneration: number, timeoutMs: number): void {
  if (ownerGeneration !== generation) {return;}
  activeOperations--;
  if (activeOperations !== 0) {return;}
  clearIdleTimer();
  if (pool.length === 0) {return;}
  for (let i = 0; i < pool.length; i++) {
    pool[i]!.worker.unref();
  }
  idleTimer = setTimeout(() => {
    if (generation !== ownerGeneration || activeOperations !== 0) {return;}
    idleTimer = null;
    void terminatePool();
  }, timeoutMs);
  if (typeof idleTimer.unref === "function") {
    idleTimer.unref();
  }
}

interface WorkerModules {
  scannerModule: WebAssembly.Module | null;
  packerModule: WebAssembly.Module | null;
  sharedPackerModule: WebAssembly.Module | null;
}

function createPoolWorker(workerURL: URL, workerData?: WorkerModules): PoolWorker {
  const worker = new Worker(workerURL, { execArgv: [], workerData });
  const entry: PoolWorker = {
    worker,
    retired: false,
    sabBusy: false,
    pending: new Map(),
  };

  worker.on("message", (msg: ThreadWorkerResponse) => {
    const req = entry.pending.get(msg.id);
    if (!req) {return;}
    entry.pending.delete(msg.id);
    if (msg.kind === "error") {
      req.reject(new Error(msg.message));
    } else {
      req.resolve(msg);
    }
  });

  worker.on("error", (error) => {
    retireWorker(entry, error instanceof Error ? error : new Error(String(error)));
  });
  worker.on("exit", (code) => retireWorker(entry, new Error(`Worker exited with code ${code}`)));
  return entry;
}

function retireWorker(entry: PoolWorker, error: Error): void {
  if (entry.retired) {return;}
  entry.retired = true;
  const index = pool.indexOf(entry);
  if (index !== -1) {pool.splice(index, 1);}
  for (const req of entry.pending.values()) {req.reject(error);}
  entry.pending.clear();
}

function getPool(count: number, workerData?: WorkerModules): Array<PoolWorker> {
  clearIdleTimer();
  const workerURL = resolveWorkerURL();
  while (pool.length < count) {
    pool.push(createPoolWorker(workerURL, workerData));
  }
  const selected = pool.slice(0, count);
  for (let i = 0; i < selected.length; i++) {
    selected[i]!.worker.ref();
  }
  activeOperations++;
  return selected;
}

function dispatchWorker<T extends ThreadWorkerResponse>(
  pw: PoolWorker,
  msg:
    | ParseSliceRequest
    | ParseSharedF64Request
    | ParseRowsSliceRequest
    | EncodeSliceRequest
    | EncodeWriteRequest
    | EncodeDiscardRequest
    | MergeF64Request,
  transfer: Array<ArrayBuffer> = []
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (pw.retired) {throw new Error("Worker retired before dispatch");}
    pw.pending.set(msg.id, {
      resolve: resolve as (v: ThreadWorkerResponse) => void,
      reject,
    });
    try {
      pw.worker.postMessage(msg, transfer);
    } catch (error) {
      pw.pending.delete(msg.id);
      throw error;
    }
  });
}

/** Terminates all pooled `worker_threads` immediately. */
export async function terminatePool(): Promise<void> {
  clearIdleTimer();
  sharedF64ScratchMem = null;
  generation++;
  activeOperations = 0;
  sharedF64Owner = null;
  rowInputSab = null;
  rowInputOwner = null;
  resetSharedPackerCache();
  const current = pool;
  pool = [];
  await Promise.all(
    current.map((pw) => {
      retireWorker(pw, new Error("Worker pool terminated"));
      return pw.worker.terminate();
    })
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
}

function resolveFileInfo(input: ParallelInput): { path: string; size: number | null } | null {
  if (input instanceof URL) {return { path: fileURLToPath(input), size: null };}
  if (typeof input === "string") {
    if (input.length === 0 || input.length > 4096) {return null;}
    if (input.indexOf("\n") !== -1 || input.indexOf("\r") !== -1) {return null;}
    try {
      const st = fs.statSync(input);
      if (st.isFile()) {return { path: input, size: st.size };}
    } catch {
      return null;
    }
  }
  return null;
}

interface HeaderInfo {
  dataStart: number;
  delimCode: number;
  lineDelim: string;
  headers: Array<string> | null;
  colCount: number;
  hasMultilineQuotes: boolean;
}

function inspectHeaderBytes(
  head: Uint8Array,
  totalLength: number,
  options?: ParallelParseOptions,
  checkMultilineQuotes = true
): HeaderInfo | null {
  if (head.length === 0) {return null;}
  const bomOffset =
    head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  if (bomOffset >= head.length) {return null;}

  const lineDelim = options?.newline || detectLineDelimiterBytes(head);
  if (lineDelim === "\r") {return null;}
  const cellDelim = options?.delimiter || detectCellDelimiterBytes(head, lineDelim);
  if (cellDelim.length !== 1 || cellDelim.charCodeAt(0) >= 128) {return null;}
  const delimCode = cellDelim.charCodeAt(0);
  if (delimCode === 34) {return null;}

  let headerStart = bomOffset;
  while (headerStart < head.length && (head[headerStart] === 10 || head[headerStart] === 13)) {
    headerStart++;
  }
  if (headerStart >= head.length) {return null;}

  // Find end of the first record first; only scan the sample for multiline quotes when parallelizing.
  let firstLineEnd = -1;
  let hasMultilineQuotes = false;

  const firstQuote = head.indexOf(34, headerStart);
  if (firstQuote === -1) {
    const lf = head.indexOf(10, headerStart);
    const cr = head.subarray(0, lf === -1 ? head.length : lf).indexOf(13, headerStart);
    if (cr !== -1) {firstLineEnd = cr + (lf === cr + 1 ? 2 : 1);}
    else if (lf !== -1) {firstLineEnd = lf + 1;}
  } else {
    let inQuotes = false;
    let atFieldStart = true;
    const scanLimit = checkMultilineQuotes
      ? Math.min(head.length, MULTILINE_QUOTE_SCAN_BYTES)
      : head.length;

    for (let i = headerStart; i < head.length; i++) {
      const b = head[i]!;
      if (inQuotes) {
        if (b === 34) {
          if (i + 1 < head.length && head[i + 1] === 34) {
            i++;
          } else {
            inQuotes = false;
          }
        } else if (b === 10 || b === 13) {
          hasMultilineQuotes = true;
          if (!checkMultilineQuotes && firstLineEnd !== -1) {break;}
        }
        continue;
      }
      if (atFieldStart && b === 34) {
        inQuotes = true;
        atFieldStart = false;
      } else if (b === delimCode) {
        atFieldStart = true;
      } else if (b === 10) {
        if (firstLineEnd === -1) {
          firstLineEnd = i + 1;
          if (!checkMultilineQuotes) {break;}
        }
        atFieldStart = true;
      } else if (b === 13) {
        const nextEnd = i + 1 < head.length && head[i + 1] === 10 ? i + 2 : i + 1;
        if (firstLineEnd === -1) {
          firstLineEnd = nextEnd;
          if (!checkMultilineQuotes) {break;}
        }
        if (nextEnd === i + 2) {i++;}
        atFieldStart = true;
      } else {
        atFieldStart = false;
      }
      if (firstLineEnd !== -1 && i >= scanLimit) {break;}
    }
  }
  if (firstLineEnd === -1) {
    if (head.length < totalLength) {return null;}
    firstLineEnd = totalLength;
  }
  // Decode the original prefix so only a BOM at absolute offset zero is stripped.
  const firstRow = coreParse<Array<string>>(
    Buffer.from(head.buffer, head.byteOffset, firstLineEnd).toString("utf8"),
    { header: false, cast: false, delimiter: cellDelim, newline: lineDelim }
  )[0];
  if (!firstRow || firstRow.length === 0) {return null;}

  const headerOpt = options?.header ?? true;
  if (headerOpt === true) {
    return {
      dataStart: firstLineEnd,
      delimCode,
      lineDelim,
      headers: firstRow,
      colCount: firstRow.length,
      hasMultilineQuotes,
    };
  }
  if (Array.isArray(headerOpt)) {
    return {
      dataStart: headerStart,
      delimCode,
      lineDelim,
      headers: headerOpt.slice(),
      colCount: headerOpt.length,
      hasMultilineQuotes,
    };
  }
  return {
    dataStart: headerStart,
    delimCode,
    lineDelim,
    headers: null,
    colCount: firstRow.length,
    hasMultilineQuotes,
  };
}

// The dense packed types cannot represent an absent field. Only the columns
// with short rows need plain arrays, matching the browser columnar result.
function materializeNullableColumn(
  slices: Array<PackedSliceResult>, c: number, totalRows: number
): Array<unknown> {
  const booleanOnly = slices.every(slice => {
    if (!slice.rowCount) {return true;}
    const col = slice.columns[c];
    return !col || col.kind === "bool" || col.missingRows?.length === slice.rowCount;
  });
  let out: Array<unknown> = [];
  let start = 0;
  for (const slice of slices) {
    const length = slice.rowCount;
    if (!length) {continue;}
    const col = slice.columns[c];
    // A single packed string slice can use its decoded array as the result.
    if (!out.length && (length < totalRows || !col || col.kind !== "str" || col.missingRows?.length === length)) {
      out.length = totalRows;
    }
    if (!col || col.missingRows?.length === length) {
      out.fill(undefined, start, start + length);
    } else if (col.kind === "str") {
      const strings = new StringColumn([{
        data: col.data!, offsets: col.offsets!, startRow: 0, length,
      }]).toArray();
      if (length === totalRows) {out = strings;}
      else {for (let i = 0; i < length; i++) {out[start + i] = strings[i];}}
    } else if (col.kind === "bool") {
      for (let i = 0; i < length; i++) {
        const value = (col.bits![i >>> 3]! & (1 << (i & 7))) !== 0;
        out[start + i] = booleanOnly ? value : String(value);
      }
    } else {
      for (let i = 0; i < length; i++) {out[start + i] = String(col.f64![i]);}
    }
    if (col?.missingRows && col.missingRows.length < length) {
      for (const i of col.missingRows) {out[start + i] = undefined;}
    }
    start += length;
  }
  return out;
}

function mergePackedSlices(
  slices: Array<PackedSliceResult>,
  names: Array<string> | null,
  preMergedCols?: Array<Float64Array | null>
): ParallelColumnarResult | Array<ParallelColumnData> {
  const numSlices = slices.length;
  let colCount = 0;
  if (names !== null) {
    colCount = names.length;
  } else {
    for (let s = 0; s < numSlices; s++) {
      if (slices[s]!.columns.length > colCount) {colCount = slices[s]!.columns.length;}
    }
  }

  let totalRows = 0;
  for (let s = 0; s < numSlices; s++) {totalRows += slices[s]!.rowCount;}

  const outCols = new Array<ParallelColumnData>(colCount);

  for (let c = 0; c < colCount; c++) {
    if (preMergedCols && preMergedCols[c] !== null && preMergedCols[c] !== undefined) {
      outCols[c] = preMergedCols[c]!;
      continue;
    }
    let allF64 = totalRows > 0;
    let allStr = true;
    let allBool = totalRows > 0;
    let nullable = false;

    for (let s = 0; s < numSlices; s++) {
      if (slices[s]!.rowCount === 0) {continue;}
      const col = slices[s]!.columns[c];
      if (!col || col.missingRows) {
        nullable = true;
        allF64 = allStr = allBool = false;
        break;
      }
      if (col.kind !== "f64") {allF64 = false;}
      if (col.kind !== "str") {allStr = false;}
      if (col.kind !== "bool") {allBool = false;}
    }

    if (nullable) {
      outCols[c] = materializeNullableColumn(slices, c, totalRows);
      continue;
    }
    if (allF64) {
      const single = numSlices === 1 ? slices[0]!.columns[c]!.f64 : undefined;
      if (single && !(single.buffer instanceof SharedArrayBuffer)) {
        outCols[c] = single;
      } else {
        const merged = new Float64Array(totalRows);
        let offset = 0;
        for (const slice of slices) {
          if (slice.rowCount === 0) {continue;}
          merged.set(slice.columns[c]!.f64!, offset);
          offset += slice.rowCount;
        }
        outCols[c] = merged;
      }
      continue;
    }

    if (allStr) {
      const chunks: Array<StringColumnChunk> = [];
      let startRow = 0;
      for (let s = 0; s < numSlices; s++) {
        const rc = slices[s]!.rowCount;
        if (rc === 0) {continue;}
        const col = slices[s]!.columns[c]!;
        const data = col.data!;
        const offsets = col.offsets!;
        chunks.push({ data, offsets, startRow, length: rc });
        startRow += rc;
      }
      outCols[c] = new StringColumn(chunks);
      continue;
    }

    if (allBool) {
      const chunks: Array<BooleanColumnChunk> = [];
      let startRow = 0;
      for (let s = 0; s < numSlices; s++) {
        const rc = slices[s]!.rowCount;
        if (rc === 0) {continue;}
        const col = slices[s]!.columns[c]!;
        const bits = col.bits!;
        chunks.push({ bits, startRow, length: rc });
        startRow += rc;
      }
      outCols[c] = new BooleanColumn(chunks);
      continue;
    }

    // Mixed types across slices — unify into packed StringColumn (column-typed like Arrow/Polars)
    const chunks: Array<StringColumnChunk> = [];
    let startRow = 0;
    for (let s = 0; s < numSlices; s++) {
      const rc = slices[s]!.rowCount;
      if (rc === 0) {continue;}
      const col = slices[s]!.columns[c]!;
      if (col.kind === "str") {
        const data = col.data!;
        const offsets = col.offsets!;
        chunks.push({ data, offsets, startRow, length: rc });
      } else if (col.kind === "bool") {
        const offsets = new Uint32Array(rc + 1);
        const buf = new Uint8Array(rc * 5);
        const bits = col.bits!;
        let pos = 0;
        for (let i = 0; i < rc; i++) {
          if (((bits[i >>> 3]! >>> (i & 7)) & 1) !== 0) {
            buf[pos] = 116;
            buf[pos + 1] = 114;
            buf[pos + 2] = 117;
            buf[pos + 3] = 101;
            pos += 4;
          } else {
            buf[pos] = 102;
            buf[pos + 1] = 97;
            buf[pos + 2] = 108;
            buf[pos + 3] = 115;
            buf[pos + 4] = 101;
            pos += 5;
          }
          offsets[i + 1] = pos;
        }
        chunks.push({ data: buf.subarray(0, pos), offsets, startRow, length: rc });
      } else {
        const offsets = new Uint32Array(rc + 1);
        let buf = new Uint8Array(rc * 12);
        let pos = 0;
        const f64 = col.f64!;
        for (let i = 0; i < rc; i++) {
          const str = String(f64[i]!);
          const sLen = str.length;
          if (pos + sLen > buf.length) {
            const next = new Uint8Array(Math.max(buf.length * 2, pos + sLen));
            next.set(buf);
            buf = next;
          }
          for (let k = 0; k < sLen; k++) {buf[pos++] = str.charCodeAt(k);}
          offsets[i + 1] = pos;
        }
        chunks.push({ data: buf.subarray(0, pos), offsets, startRow, length: rc });
      }
      startRow += rc;
    }
    outCols[c] = new StringColumn(chunks);
  }

  if (names === null) {return outCols;}
  const result: ParallelColumnarResult = {};
  for (let c = 0; c < colCount; c++) {
    const key = names[c]!;
    if (key === "__proto__") {
      Object.defineProperty(result, "__proto__", {
        value: outCols[c],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      result[key] = outCols[c]!;
    }
  }
  return result;
}

async function mergeF64ColumnsParallel(
  slices: Array<PackedSliceResult>,
  colCount: number,
  workers: Array<PoolWorker>,
  signal?: AbortSignal
): Promise<Array<Float64Array | null> | undefined> {
  const numSlices = slices.length;
  if (numSlices <= 1 || workers.length < 2) {return undefined;}

  let totalRows = 0;
  for (let s = 0; s < numSlices; s++) {totalRows += slices[s]!.rowCount;}
  if (totalRows * 8 < 2 * 1024 * 1024) {return undefined;}

  const parallelCols: Array<number> = [];
  for (let c = 0; c < colCount; c++) {
    let ok = true;
    for (let s = 0; s < numSlices; s++) {
      if (slices[s]!.rowCount === 0) {continue;}
      const col = slices[s]!.columns[c];
      if (!col || col.kind !== "f64" || col.missingRows || !(col.f64!.buffer instanceof SharedArrayBuffer)) {
        ok = false;
        break;
      }
    }
    if (ok) {parallelCols.push(c);}
  }
  if (parallelCols.length < 2 || parallelCols.length * totalRows * 8 < 16 * 1024 * 1024) {
    return undefined;
  }

  const preMerged = new Array<Float64Array | null>(colCount).fill(null);
  let nextTask = 0;
  await Promise.all(
    workers.map(async (pw) => {
      while (true) {
        const ti = nextTask++;
        if (ti >= parallelCols.length) {break;}
        throwIfAborted(signal);
        const c = parallelCols[ti]!;
        const sabs: Array<SharedArrayBuffer> = [];
        const offs: Array<number> = [];
        const lens: Array<number> = [];
        for (let s = 0; s < numSlices; s++) {
          const rc = slices[s]!.rowCount;
          if (rc === 0) {continue;}
          const values = slices[s]!.columns[c]!.f64!;
          sabs.push(values.buffer as SharedArrayBuffer);
          offs.push(values.byteOffset);
          lens.push(values.length);
        }
        const resp = await dispatchWorker<MergeF64Response>(pw, {
          id: nextReqId++,
          kind: "merge-f64",
          colIdx: c,
          totalRows,
          sabs,
          offs,
          lens,
        });
        preMerged[c] = new Float64Array(resp.buffer, resp.byteOffset, resp.length);
      }
    })
  );
  return preMerged;
}

function isFirstDataRowAllNumeric(
  head: Uint8Array,
  dataStart: number,
  delimCode: number,
  colCount: number
): boolean {
  const nl = head.indexOf(10, dataStart);
  if (nl === -1 || nl <= dataStart) {return false;}
  let end = nl;
  if (end > dataStart && head[end - 1] === 13) {end--;}
  if (end <= dataStart) {return false;}
  let fieldStart = dataStart;
  let colsSeen = 0;
  for (let i = dataStart; i <= end; i++) {
    if (i === end || head[i] === delimCode) {
      if (i <= fieldStart) {return false;}
      const b0 = head[fieldStart]!;
      // Leading digit, '-', '+', or '.' (unquoted)
      if (!((b0 >= 48 && b0 <= 57) || b0 === 45 || b0 === 43 || b0 === 46)) {
        return false;
      }
      colsSeen++;
      fieldStart = i + 1;
    } else if (head[i] === 34) {
      return false;
    }
  }
  return colsSeen === colCount;
}

function estimateAvgRowBytes(head: Uint8Array, dataStart: number, colCount: number): number {
  const limit = Math.min(head.length, dataStart + 4096);
  let lines = 0;
  let lastNl = dataStart;
  let pos = dataStart;
  while (pos < limit) {
    const nl = head.indexOf(10, pos);
    if (nl === -1 || nl >= limit) {break;}
    if (nl > lastNl) {
      lines++;
      lastNl = nl + 1;
    }
    pos = nl + 1;
  }
  if (lines >= 2 && lastNl > dataStart) {
    return Math.max(8, (lastNl - dataStart) / lines);
  }
  return Math.max(16, colCount * 8);
}

function readFileRangeSync(fd: number, start: number, len: number): Uint8Array {
  const buf = Buffer.allocUnsafe(len);
  const read = createFileSlice(fd, start, start + len, fs.readSync).readInto(buf, 0, len, 0);
  return read === len ? buf : buf.subarray(0, read);
}

// A physical LF ends a record only outside a quoted field. Work backward:
// an odd quote run at a field start toggles the incoming state. After ordinary
// text it can only close a quote or be literal, so both states end outside.
// Even runs leave both states unchanged (escaped quotes or literal quotes).
function createRecordBoundaryCheck(bytes: Uint8Array | null, fd: number | null, start: number, delimiter: number) {
  // Numeric exports often have no quotes. A single native forward search proves
  // every LF is safe, avoiding a backward scan at each worker cut.
  if (bytes && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(34, start) === -1) {
    return () => true;
  }
  const scratch = bytes === null ? Buffer.allocUnsafe(BOUNDARY_PROBE_BYTES) : null;
  let checked = start;
  let quoted = false;
  return (cut: number): boolean => {
    let flipped = false;
    let odd = false;
    let end = cut;
    while (end > checked) {
      const window = end === cut ? INITIAL_PROBE_BYTES : BOUNDARY_PROBE_BYTES;
      const begin = scratch ? Math.max(checked, end - window) : checked;
      let part: Uint8Array;
      if (bytes) {
        part = bytes.subarray(begin, end);
      } else {
        const length = end - begin;
        const read = createFileSlice(fd!, begin, end, fs.readSync).readInto(scratch!, 0, length, 0);
        if (read !== length) {return false;}
        part = scratch!.subarray(0, length);
      }
      let i = part.length - 1;
      while (i >= 0) {
        if (!odd) {
          i = part.lastIndexOf(34, i);
          if (i < 0) {break;}
        }
        while (i >= 0 && part[i] === 34) {
          odd = !odd;
          i--;
        }
        if (i < 0) {break;} // A quote run may continue in the preceding window.
        if (odd) {
          const before = part[i]!;
          if (before !== delimiter && before !== 10 && before !== 13) {
            quoted = flipped;
            checked = cut;
            return !quoted;
          }
          flipped = !flipped;
          odd = false;
        }
      }
      end = begin;
    }
    // The inspected range starts at the CSV body or immediately after an LF.
    if (odd) {flipped = !flipped;}
    quoted = quoted !== flipped;
    checked = cut;
    return !quoted;
  };
}

// Find an exact record boundary at or after `approx` in `bytes`, even when `approx`
// lands inside a multiline quoted cell. Uses `checkBoundary` to determine whether the
// first LF after `approx` is outside quotes; if inside quotes, scans forward past the
// closing quote to the end of that record.
function findMultilineRecordBoundary(
  bytes: Uint8Array,
  approx: number,
  totalSize: number,
  delimCode: number,
  checkBoundary: (cut: number) => boolean
): number {
  const nlIdx = bytes.indexOf(10, approx);
  if (nlIdx === -1 || nlIdx + 1 >= totalSize) {return -1;}
  if (checkBoundary(nlIdx + 1)) {return nlIdx + 1;}
  // Strictly inside a quoted field at nlIdx + 1; scan forward to closing quote then record LF.
  let p = nlIdx + 1;
  let inQ = true;
  let atFieldStart = false;
  while (p < totalSize) {
    if (inQ) {
      const q = bytes.indexOf(34, p);
      if (q === -1) {return -1;}
      if (q + 1 < totalSize && bytes[q + 1] === 34) {
        p = q + 2;
        continue;
      }
      inQ = false;
      p = q + 1;
      continue;
    }
    const b = bytes[p]!;
    if (b === 10) {
      return p + 1 < totalSize ? p + 1 : -1;
    }
    if (b === delimCode) {
      atFieldStart = true;
    } else if (b === 34 && atFieldStart) {
      inQ = true;
      atFieldStart = false;
    } else if (b !== 13) {
      atFieldStart = false;
    }
    p++;
  }
  return -1;
}

function shouldParallelizeRowParse(headBytes: Uint8Array, headerInfo: HeaderInfo): boolean {
  const dataStart = headerInfo.dataStart;
  const scanEnd = Math.min(headBytes.length, dataStart + 4096);
  const scanLen = scanEnd - dataStart;
  if (scanLen <= 0) {return false;}
  // Dense UTF-8 is faster on the single-pass TextDecoder + parseString path
  // than per-cell UTF-8 decoding in unpackPackedRowsSlices.
  let nonAscii = 0;
  let escapedQuotes = 0;
  for (let i = dataStart; i < scanEnd; i++) {
    const b = headBytes[i]!;
    if (b >= 0x80) {nonAscii++;}
    else if (b === 34 && i + 1 < scanEnd && headBytes[i + 1] === 34) {
      escapedQuotes++;
      i++;
    }
  }
  if (nonAscii * 4 >= scanLen) {return false;}
  if (headerInfo.hasMultilineQuotes) {return true;}
  if (headBytes.indexOf(34, dataStart) === -1) {return false;}
  const avgRow = estimateAvgRowBytes(headBytes, dataStart, headerInfo.colCount);
  return avgRow >= 512 || escapedQuotes >= 32;
}

function unpackPackedRowsSlices(
  slices: ReadonlyArray<PackedRowsSlice>,
  headers: Array<string> | null,
  decodedStrings?: ReadonlyArray<string | null>
): Array<Record<string, unknown>> | Array<Array<unknown>> {
  let totalRows = 0;
  for (let s = 0; s < slices.length; s++) {totalRows += slices[s]!.rowCount;}
  if (headers !== null) {
    const headerLen = headers.length;
    const rowBuilder = createObjectRowBuilder(headers);
    const out = new Array<Record<string, unknown>>(totalRows);
    const scratch = new Array<unknown>(headerLen);
    let outIdx = 0;
    for (let s = 0; s < slices.length; s++) {
      const sr = slices[s]!;
      const rc = sr.rowCount;
      if (rc === 0) {continue;}
      const meta = sr.cellMeta;
      const nums = sr.numValues;
      let mi = 0;
      let ni = 0;
      let pos = 0;
      if (sr.strIsAscii) {
        const str = decodedStrings?.[s] ?? (sr.strLen > 0
          ? Buffer.from(sr.strBuf, 0, sr.strLen).toString("latin1")
          : "");
        for (let r = 0; r < rc; r++) {
          for (let c = 0; c < headerLen; c++) {
            const tag = meta[mi++]!;
            if (tag < CELL_NUM) {
              scratch[c] = tag === 0
                ? ""
                : IS_BUN
                  // oxlint-disable-next-line unicorn/prefer-string-slice -- JSC substring is faster on Bun
                  ? str.substring(pos, pos + tag)
                  : str.slice(pos, pos + tag);
              pos += tag;
            } else if (tag === CELL_NUM) {
              scratch[c] = nums[ni++]!;
            } else if (tag === CELL_TRUE) {
              scratch[c] = true;
            } else if (tag === CELL_FALSE) {
              scratch[c] = false;
            } else {
              scratch[c] = undefined;
            }
          }
          out[outIdx++] = rowBuilder(scratch);
        }
      } else {
        const buf = Buffer.from(sr.strBuf, 0, sr.strLen);
        for (let r = 0; r < rc; r++) {
          for (let c = 0; c < headerLen; c++) {
            const tag = meta[mi++]!;
            if (tag < CELL_NUM) {
              if (tag === 0) {
                scratch[c] = "";
              } else {
                let st = pos;
                const en = pos + tag;
                if (tag >= 3 && buf[st] === 0xef && buf[st + 1] === 0xbb && buf[st + 2] === 0xbf) {
                  st += 3;
                }
                scratch[c] = buf.toString("utf8", st, en);
              }
              pos += tag;
            } else if (tag === CELL_NUM) {
              scratch[c] = nums[ni++]!;
            } else if (tag === CELL_TRUE) {
              scratch[c] = true;
            } else if (tag === CELL_FALSE) {
              scratch[c] = false;
            } else {
              scratch[c] = undefined;
            }
          }
          out[outIdx++] = rowBuilder(scratch);
        }
      }
    }
    return out;
  }

  // Headerless array-of-arrays mode
  const out = new Array<Array<unknown>>(totalRows);
  let outIdx = 0;
  for (let s = 0; s < slices.length; s++) {
    const sr = slices[s]!;
    const rc = sr.rowCount;
    if (rc === 0) {continue;}
    const meta = sr.cellMeta;
    const nums = sr.numValues;
    const rowCols = sr.rowCols;
    const fixedCols = sr.expectedCols;
    let mi = 0;
    let ni = 0;
    let pos = 0;
    if (sr.strIsAscii) {
      const str = decodedStrings?.[s] ?? (sr.strLen > 0
        ? Buffer.from(sr.strBuf, 0, sr.strLen).toString("latin1")
        : "");
      for (let r = 0; r < rc; r++) {
        const cols = rowCols !== null ? rowCols[r]! : fixedCols;
        const row = new Array<unknown>(cols);
        for (let c = 0; c < cols; c++) {
          const tag = meta[mi++]!;
          if (tag < CELL_NUM) {
            row[c] = tag === 0
              ? ""
              : IS_BUN
                // oxlint-disable-next-line unicorn/prefer-string-slice -- JSC substring is faster on Bun
                ? str.substring(pos, pos + tag)
                : str.slice(pos, pos + tag);
            pos += tag;
          } else if (tag === CELL_NUM) {
            row[c] = nums[ni++]!;
          } else if (tag === CELL_TRUE) {
            row[c] = true;
          } else if (tag === CELL_FALSE) {
            row[c] = false;
          } else {
            row[c] = undefined;
          }
        }
        out[outIdx++] = row;
      }
    } else {
      const buf = Buffer.from(sr.strBuf, 0, sr.strLen);
      for (let r = 0; r < rc; r++) {
        const cols = rowCols !== null ? rowCols[r]! : fixedCols;
        const row = new Array<unknown>(cols);
        for (let c = 0; c < cols; c++) {
          const tag = meta[mi++]!;
          if (tag < CELL_NUM) {
            if (tag === 0) {
              row[c] = "";
            } else {
              let st = pos;
              const en = pos + tag;
              if (tag >= 3 && buf[st] === 0xef && buf[st + 1] === 0xbb && buf[st + 2] === 0xbf) {
                st += 3;
              }
              row[c] = buf.toString("utf8", st, en);
            }
            pos += tag;
          } else if (tag === CELL_NUM) {
            row[c] = nums[ni++]!;
          } else if (tag === CELL_TRUE) {
            row[c] = true;
          } else if (tag === CELL_FALSE) {
            row[c] = false;
          } else {
            row[c] = undefined;
          }
        }
        out[outIdx++] = row;
      }
    }
  }
  return out;
}

async function tryParseRowsParallel(
  input: ParallelInput,
  filePath: string | null,
  fileSize: number | null,
  maxWorkers: number,
  options?: ParallelParseOptions
): Promise<Array<Record<string, unknown>> | Array<Array<unknown>> | null> {
  if (typeof SharedArrayBuffer === "undefined" || maxWorkers <= 1) {return null;}
  const minParallelBytes =
    options?.workers === "auto" || options?.workers === undefined
      ? PARALLEL_MIN_BYTES
      : MIN_SLICE_BYTES * 2;

  let rawBytes: Uint8Array;
  let inputSAB: SharedArrayBuffer | null = null;
  let totalSize: number;

  if (filePath !== null) {
    totalSize = fileSize ?? fs.statSync(filePath).size;
    if (totalSize < minParallelBytes) {return null;}
    rawBytes = await fs.promises.readFile(filePath);
    throwIfAborted(options?.signal);
    totalSize = rawBytes.byteLength;
    if (totalSize < minParallelBytes) {return null;}
  } else if (input instanceof SharedArrayBuffer) {
    inputSAB = input;
    rawBytes = new Uint8Array(input);
    totalSize = rawBytes.byteLength;
  } else if (input instanceof ArrayBuffer) {
    rawBytes = new Uint8Array(input);
    totalSize = rawBytes.byteLength;
  } else if (input instanceof Uint8Array) {
    rawBytes = input;
    totalSize = input.byteLength;
  } else {
    return null;
  }

  if (totalSize < minParallelBytes) {return null;}
  const headBytes = rawBytes.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
  const headerInfo = inspectHeaderBytes(headBytes, totalSize, options, true);
  if (headerInfo === null) {return null;}
  if (!shouldParallelizeRowParse(headBytes, headerInfo)) {return null;}

  const bodySize = totalSize - headerInfo.dataStart;
  if (bodySize < minParallelBytes) {return null;}

  const sliceTargetBytes = IS_BUN ? 512 * 1024 : 1280 * 1024;
  const targetLanes = Math.min(maxWorkers, Math.max(2, Math.ceil(bodySize / sliceTargetBytes)));
  const slices: Array<[number, number]> = [];
  let prev = headerInfo.dataStart;

  if (headerInfo.hasMultilineQuotes) {
    for (let w = 1; w < targetLanes; w++) {
      const approx = headerInfo.dataStart + Math.floor((bodySize * w) / targetLanes);
      if (approx <= prev) {continue;}
      const check = createRecordBoundaryCheck(rawBytes, null, prev, headerInfo.delimCode);
      const cut = findMultilineRecordBoundary(rawBytes, approx, totalSize, headerInfo.delimCode, check);
      if (cut > prev && cut < totalSize) {
        slices.push([prev, cut]);
        prev = cut;
      }
    }
  } else {
    const check = createRecordBoundaryCheck(rawBytes, null, prev, headerInfo.delimCode);
    for (let w = 1; w < targetLanes; w++) {
      const approx = headerInfo.dataStart + Math.floor((bodySize * w) / targetLanes);
      if (approx <= prev) {continue;}
      const cut = findMultilineRecordBoundary(rawBytes, approx, totalSize, headerInfo.delimCode, check);
      if (cut > prev && cut < totalSize) {
        slices.push([prev, cut]);
        prev = cut;
      }
    }
  }
  if (prev < totalSize) {
    slices.push([prev, totalSize]);
  }
  if (slices.length < 2) {return null;}

  // Prepare SharedArrayBuffer for zero-copy worker reads
  let sab: SharedArrayBuffer;
  let sabBaseOffset = 0;
  if (inputSAB !== null) {
    sab = inputSAB;
  } else {
    const bodyLen = totalSize - headerInfo.dataStart;
    if (rowInputOwner === null) {
      if (rowInputSab === null || rowInputSab.byteLength < bodyLen) {
        rowInputSab = new SharedArrayBuffer(bodyLen);
      }
      sab = rowInputSab;
    } else {
      sab = new SharedArrayBuffer(bodyLen);
    }
    Buffer.from(rawBytes.buffer, rawBytes.byteOffset + headerInfo.dataStart, bodyLen)
      .copy(Buffer.from(sab, 0, bodyLen));
    sabBaseOffset = headerInfo.dataStart;
  }

  const workerSliceCount = slices.length - 1;
  const cast = options?.cast !== false;
  const isHeaderMode = headerInfo.headers !== null;
  const headerLen = isHeaderMode ? headerInfo.headers!.length : headerInfo.colCount;
  const estAvgRow = headerInfo.hasMultilineQuotes
    ? Math.max(64, Math.floor(bodySize / Math.max(1, slices.length * 64)))
    : estimateAvgRowBytes(headBytes, headerInfo.dataStart, headerInfo.colCount);
  const idleMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  const ownerGeneration = generation;
  const workers = getPool(workerSliceCount);
  if (sab === rowInputSab) {rowInputOwner = workers;}
  try {
    const promises = new Array<Promise<ParseRowsSliceResponse>>(workerSliceCount);
    const decodedStrings = new Array<string | null>(slices.length).fill(null);
    for (let i = 0; i < workerSliceCount; i++) {
      const [sStart, sEnd] = slices[i]!;
      const estRows = Math.max(16, Math.ceil(((sEnd - sStart) / estAvgRow) * 1.15));
      const idx = i;
      promises[i] = dispatchWorker<ParseRowsSliceResponse>(workers[i]!, {
        id: nextReqId++,
        kind: "parse-rows-slice",
        sab,
        start: sStart - sabBaseOffset,
        end: sEnd - sabBaseOffset,
        delimCode: headerInfo.delimCode,
        cast,
        headerLen,
        isHeaderMode,
        estimatedRows: estRows,
      }).then((res) => {
        if (res.rowCount > 0 && res.strIsAscii && res.strLen > 0) {
          decodedStrings[idx] = Buffer.from(res.strBuf, 0, res.strLen).toString("latin1");
        }
        return res;
      });
    }

    let localRes: PackedRowsSlice;
    let remoteRes: Array<ParseRowsSliceResponse>;
    try {
      const [lStart, lEnd] = slices[workerSliceCount]!;
      const localEst = Math.max(16, Math.ceil(((lEnd - lStart) / estAvgRow) * 1.15));
      localRes = parseRowsSlicePacked(
        new Uint8Array(sab),
        lStart - sabBaseOffset,
        lEnd - sabBaseOffset,
        headerInfo.delimCode,
        cast,
        headerLen,
        isHeaderMode,
        localEst
      );
      if (localRes.rowCount > 0 && localRes.strIsAscii && localRes.strLen > 0) {
        decodedStrings[workerSliceCount] = Buffer.from(localRes.strBuf, 0, localRes.strLen).toString("latin1");
      }
      remoteRes = await Promise.all(promises);
    } catch (error) {
      await Promise.allSettled(promises);
      throw error;
    }
    throwIfAborted(options?.signal);
    const allSlices: Array<PackedRowsSlice> = [...remoteRes, localRes];
    return unpackPackedRowsSlices(allSlices, headerInfo.headers, decodedStrings);
  } finally {
    if (rowInputOwner === workers) {
      rowInputOwner = null;
    }
    releasePool(ownerGeneration, idleMs);
  }
}

/**
 * Multi-core CSV/TSV parser powered by `node:worker_threads` + WASM SIMD128.
 *
 * Automatically runs inline below 3 MB and scales across worker threads on larger
 * files or buffers when `layout: "columns"` is used.
 */
export function parse(
  input: ParallelInput,
  options: ParallelParseOptions & { header?: true | ReadonlyArray<string>; layout: "columns" }
): Promise<ParallelColumnarResult>;
export function parse(
  input: ParallelInput,
  options: ParallelParseOptions & { header: false; layout: "columns" }
): Promise<Array<ParallelColumnData>>;
/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export function parse<T = Array<any>>(
  input: ParallelInput,
  options: ParallelParseOptions & { header: false }
): Promise<Array<T>>;
export function parse<T = Record<string, any>>(
  input: ParallelInput,
  options?: ParallelParseOptions
): Promise<Array<T>>;
/* oxlint-enable typescript/no-explicit-any */
export async function parse(
  input: ParallelInput,
  options?: ParallelParseOptions
): Promise<ParallelColumnarResult | Array<ParallelColumnData> | Array<Record<string, unknown>> | Array<Array<unknown>>> {
  throwIfAborted(options?.signal);
  const fileInfo = resolveFileInfo(input);
  const filePath = fileInfo !== null ? fileInfo.path : null;
  const layout = options?.layout;
  const maxWorkers = resolveWorkerCount(options?.workers);
  const hasCustomCast = Array.isArray(options?.cast);
  const newline = options?.newline;
  const customNewline = newline !== undefined && newline !== "\n" && newline !== "\r" && newline !== "\r\n";
  const hasSkipOrLimit =
    (options?.skip !== undefined && options.skip > 0) || options?.limit !== undefined;

  // Non-columnar row-object parsing or custom cast/skip/limit
  if (layout !== "columns" || hasCustomCast || hasSkipOrLimit || customNewline) {
    if (
      layout !== "columns" &&
      !hasCustomCast &&
      !hasSkipOrLimit &&
      !customNewline &&
      options?.columns === undefined &&
      maxWorkers > 1
    ) {
      const parallelRows = await tryParseRowsParallel(
        input,
        filePath,
        fileInfo?.size ?? null,
        maxWorkers,
        options
      );
      if (parallelRows !== null) {
        return parallelRows;
      }
    }
    if (filePath !== null) {
      const buf = await fs.promises.readFile(filePath);
      throwIfAborted(options?.signal);
      return coreParse<Record<string, unknown>>(buf, options);
    }
    const bytesInput =
      input instanceof SharedArrayBuffer || input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : input;
    return coreParse<Record<string, unknown>>(bytesInput as string | Uint8Array, options);
  }

  // Columnar mode: inspect header and total byte size
  let totalSize: number;
  let headBytes: Uint8Array;
  let sharedBytes: Uint8Array | null = null;
  let inputSAB: SharedArrayBuffer | null = null;
  let openFd: number | null = null;

  try {
    if (filePath !== null) {
      totalSize = fileInfo!.size ?? fs.statSync(filePath).size;
      if (totalSize === 0) {return emptyColumnarResult(options?.header, options?.columns);}
      openFd = fs.openSync(filePath, "r");
      headBytes = readFileRangeSync(openFd, 0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (input instanceof SharedArrayBuffer) {
      inputSAB = input;
      sharedBytes = new Uint8Array(input);
      totalSize = sharedBytes.length;
      if (totalSize === 0) {return emptyColumnarResult(options?.header, options?.columns);}
      headBytes = sharedBytes.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (input instanceof ArrayBuffer) {
      sharedBytes = new Uint8Array(input);
      totalSize = sharedBytes.length;
      if (totalSize === 0) {return emptyColumnarResult(options?.header, options?.columns);}
      headBytes = sharedBytes.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (input instanceof Uint8Array) {
      sharedBytes = input;
      totalSize = input.length;
      if (totalSize === 0) {return emptyColumnarResult(options?.header, options?.columns);}
      headBytes = input.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (typeof input === "string") {
      const encoded = new TextEncoder().encode(input);
      sharedBytes = encoded;
      totalSize = encoded.length;
      if (totalSize === 0) {return emptyColumnarResult(options?.header, options?.columns);}
      headBytes = encoded.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else {
      throw new Error("Incompatible format!");
    }

    const minParallelBytes =
      options?.workers === "auto" || options?.workers === undefined
        ? PARALLEL_MIN_BYTES
        : MIN_SLICE_BYTES * 2;
    const headerInfo = inspectHeaderBytes(
      headBytes,
      totalSize,
      options,
      maxWorkers > 1 && totalSize >= minParallelBytes
    );
    const cast = options?.cast !== false;

    if (headerInfo === null) {
      let fullBytes: Uint8Array;
      if (sharedBytes !== null) {
        if (openFd !== null) {
          fs.closeSync(openFd);
          openFd = null;
        }
        fullBytes = sharedBytes;
      } else if (openFd !== null) {
        if (totalSize <= headBytes.length) {
          fs.closeSync(openFd);
          openFd = null;
          fullBytes = headBytes;
        } else {
          const buf = Buffer.allocUnsafe(totalSize);
          buf.set(headBytes, 0);
          let read = headBytes.length;
          while (read < totalSize) {
            const n = fs.readSync(openFd, buf, read, totalSize - read, read);
            if (n <= 0) {break;}
            read += n;
          }
          fs.closeSync(openFd);
          openFd = null;
          fullBytes = read === totalSize ? buf : buf.subarray(0, read);
        }
      } else {
        fullBytes = filePath !== null ? await fs.promises.readFile(filePath) : new Uint8Array(0);
      }
      return coreParse(fullBytes, { ...options, layout: "columns" }) as
        | ParallelColumnarResult
        | Array<ParallelColumnData>;
    }

    const proj =
      options?.columns && headerInfo.headers
        ? createColumnProjection(headerInfo.headers, options.columns)
        : null;
    const outNames = proj ? proj.names : headerInfo.headers;
    const sourceIndices = proj ? proj.sourceIndices : null;
    const bodySize = totalSize - headerInfo.dataStart;

    if (bodySize <= 0) {
      return mergePackedSlices([], outNames);
    }

    if (headerInfo.hasMultilineQuotes) {
      // Stack traces can span dozens of physical lines. Size column offsets
      // using complete records and feed file bytes through the fixed WASM window.
      const endsRecord = createRecordBoundaryCheck(headBytes, null, headerInfo.dataStart, headerInfo.delimCode);
      let last = headerInfo.dataStart;
      let rows = 0;
      for (let pos = headBytes.indexOf(10, last); pos !== -1; pos = headBytes.indexOf(10, pos + 1)) {
        if (endsRecord(pos + 1)) {
          last = pos + 1;
          rows++;
        }
      }
      const body = openFd !== null
        ? createFileSlice(openFd, headerInfo.dataStart, totalSize, fs.readSync)
        : sharedBytes!.subarray(headerInfo.dataStart);
      const estimated = rows ? Math.ceil(bodySize * rows / (last - headerInfo.dataStart) * 1.12) : 1024;
      const slice = parseBytesPackedColumnar(
        body,
        headerInfo.delimCode,
        headerInfo.colCount,
        cast,
        sourceIndices,
        estimated,
        undefined,
        undefined,
        headerInfo.headers === null
      );
      return mergePackedSlices([slice], outNames);
    }

    const avgRowBytes = estimateAvgRowBytes(headBytes, headerInfo.dataStart, headerInfo.colCount);

    const autoWorkers = options?.workers === "auto" || options?.workers === undefined;
    const smallAuto = autoWorkers && bodySize < 24 * 1024 * 1024;
    const numericColumns = cast && (sourceIndices === null || sourceIndices.length >= 2) &&
      isFirstDataRowAllNumeric(headBytes, headerInfo.dataStart, headerInfo.delimCode, headerInfo.colCount);
    const useCaller = smallAuto || (autoWorkers && numericColumns);
    const numericMaxLanes =
      autoWorkers && numericColumns
        ? Math.min(SHARED_F64_MAX_LANES, maxWorkers)
        : maxWorkers;
    const sliceFloor = autoWorkers
      ? numericColumns
        ? 1024 * 1024
        : bodySize < 32 * 1024 * 1024
          ? 4 * 1024 * 1024
          : 256 * 1024
      : MIN_SLICE_BYTES;
    const effectiveWorkers = bodySize < minParallelBytes ? 1 : Math.min(
      numericMaxLanes, Math.max(2, Math.ceil(bodySize / sliceFloor))
    );

    // Inline fast path for small inputs or workers === 1
    if (effectiveWorkers <= 1) {
      let body: Uint8Array;
      if (sharedBytes !== null) {
        if (openFd !== null) {
          fs.closeSync(openFd);
          openFd = null;
        }
        body = sharedBytes.subarray(headerInfo.dataStart);
      } else if (openFd !== null) {
        if (totalSize <= headBytes.length) {
          fs.closeSync(openFd);
          openFd = null;
          body = headBytes.subarray(headerInfo.dataStart);
        } else {
          const bodyLen = totalSize - headerInfo.dataStart;
          const buf = Buffer.allocUnsafe(bodyLen);
          const headAvail = Math.max(0, headBytes.length - headerInfo.dataStart);
          if (headAvail > 0) {
            buf.set(headBytes.subarray(headerInfo.dataStart), 0);
          }
          let read = headAvail;
          while (read < bodyLen) {
            const n = fs.readSync(openFd, buf, read, bodyLen - read, headerInfo.dataStart + read);
            if (n <= 0) {break;}
            read += n;
          }
          fs.closeSync(openFd);
          openFd = null;
          body = read === bodyLen ? buf : buf.subarray(0, read);
        }
      } else {
        body = (await fs.promises.readFile(filePath!)).subarray(headerInfo.dataStart);
      }
      const estRows = Math.max(32, Math.ceil((body.length / avgRowBytes) * 1.12));
      const sliceRes = parseBytesPackedColumnar(
        body,
        headerInfo.delimCode,
        headerInfo.colCount,
        cast,
        sourceIndices,
        estRows,
        undefined,
        undefined,
        headerInfo.headers === null
      );
      return mergePackedSlices([sliceRes], outNames);
    }

    const useWorkSteal =
      autoWorkers &&
      bodySize >= 96 * 1024 * 1024 &&
      effectiveWorkers >= 4 &&
      !numericColumns;
    const targetTasks = useWorkSteal
      ? effectiveWorkers * 2
      : effectiveWorkers;

    // Compute newline-aligned byte slices and per-slice row estimates across `targetTasks`
    const slices: Array<[number, number]> = [];
    const sliceEstAvg: Array<number> = [avgRowBytes];
    let prev = headerInfo.dataStart;
    const sharedPackerModule = getCompiledSharedPackerModule();
    let sharedColMap: Int32Array | null = null;
    let sharedProjectionOk = true;
    if (sourceIndices !== null) {
      sharedColMap = new Int32Array(headerInfo.colCount).fill(-1);
      for (let i = 0; i < sourceIndices.length; i++) {
        const si = sourceIndices[i]!;
        if (si < 0 || si >= headerInfo.colCount || sharedColMap[si] !== -1) {
          sharedProjectionOk = false;
          break;
        }
        sharedColMap[si] = i;
      }
    }
    const canTrySharedF64 =
      numericColumns &&
      sharedProjectionOk &&
      sharedF64Owner === null &&
      sharedPackerModule !== null &&
      typeof SharedArrayBuffer !== "undefined" &&
      targetTasks >= 2 &&
      targetTasks <= SHARED_F64_MAX_LANES &&
      headerInfo.colCount >= 2 &&
      headerInfo.colCount <= WASM_PACK_MAX_COLS;
    const optimisticQuoteFree =
      canTrySharedF64 &&
      sharedBytes !== null &&
      headBytes.indexOf(34, prev) === -1;
    const quoteFree =
      optimisticQuoteFree ||
      (sharedBytes !== null &&
        Buffer.from(sharedBytes.buffer, sharedBytes.byteOffset, sharedBytes.byteLength).indexOf(
          34,
          prev
        ) === -1);
    const isRecordBoundary = quoteFree
      ? () => true
      : createRecordBoundaryCheck(sharedBytes, openFd, prev, headerInfo.delimCode);

    if (openFd !== null) {
      const probeBuf = Buffer.allocUnsafe(INITIAL_PROBE_BYTES);
      for (let w = 1; w < targetTasks; w++) {
        const approx = headerInfo.dataStart + Math.floor((bodySize * w) / targetTasks);
        if (approx <= prev) {continue;}
        const fastLen = Math.min(INITIAL_PROBE_BYTES, totalSize - approx);
        const fastRead = fs.readSync(openFd, probeBuf, 0, fastLen, approx);
        let nlIdx = probeBuf.subarray(0, fastRead).indexOf(10);
        if (nlIdx === -1 && totalSize - approx > fastLen) {
          const wideLen = Math.min(BOUNDARY_PROBE_BYTES, totalSize - approx);
          const wideProbe = readFileRangeSync(openFd, approx, wideLen);
          nlIdx = wideProbe.indexOf(10);
        }
        if (nlIdx === -1) {continue;}
        const cut = approx + nlIdx + 1;
        if (cut > prev && cut < totalSize && isRecordBoundary(cut)) {
          slices.push([prev, cut]);
          const localAvg =
            fastRead - (nlIdx + 1) >= 256
              ? estimateAvgRowBytes(probeBuf.subarray(0, fastRead), nlIdx + 1, headerInfo.colCount)
              : avgRowBytes;
          sliceEstAvg.push(localAvg);
          prev = cut;
        }
      }
      if (!useCaller || slices.length === 0) {
        fs.closeSync(openFd);
        openFd = null;
      }
    } else {
      const bytes = sharedBytes!;
      for (let w = 1; w < targetTasks; w++) {
        const approx = headerInfo.dataStart + Math.floor((bodySize * w) / targetTasks);
        if (approx <= prev) {continue;}
        const nlIdx = bytes.indexOf(10, approx);
        if (nlIdx === -1 || nlIdx + 1 >= totalSize) {continue;}
        const cut = nlIdx + 1;
        if (cut > prev && cut < totalSize && isRecordBoundary(cut)) {
          slices.push([prev, cut]);
          sliceEstAvg.push(estimateAvgRowBytes(bytes, cut, headerInfo.colCount));
          prev = cut;
        }
      }
    }
    if (prev < totalSize) {
      slices.push([prev, totalSize]);
    }

    const callerTakesSlice = useCaller && slices.length > 1;
    const workerSliceCount = callerTakesSlice ? slices.length - 1 : slices.length;
    const poolCount = Math.min(effectiveWorkers, workerSliceCount);
    const scannerModule = getCompiledScannerModule();
    const ownerGeneration = generation;
    const workers = getPool(poolCount, {
      scannerModule,
      packerModule: scannerModule && getCompiledPackerModule(),
      sharedPackerModule,
    });
    const idleMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const acquiredSabWorkers: Array<PoolWorker> = [];
    const oneToOne = workerSliceCount === poolCount;

    const estimatedSliceRows = (idx: number): number => {
      const [start, end] = slices[idx]!;
      const localAvg = sliceEstAvg[idx] ?? avgRowBytes;
      return Math.max(256, Math.ceil(((end - start) / localAvg) * 1.12));
    };

    const dispatchSliceTask = (
      pw: PoolWorker,
      idx: number,
      allowF64Sab: boolean
    ): Promise<ParseSliceResponse> => {
      const [start, end] = slices[idx]!;
      const request: ParseSliceRequest = {
        id: nextReqId++,
        kind: "parse-slice",
        start, end, cast, sourceIndices, allowF64Sab,
        delimCode: headerInfo.delimCode,
        colCount: headerInfo.colCount,
        estimatedRows: estimatedSliceRows(idx),
        dynamicColumns: headerInfo.headers === null,
      };
      if (!smallAuto || !numericColumns || filePath !== null || inputSAB !== null) {
        pw.numericInput = undefined;
      }
      if (filePath !== null) {
        request.filePath = filePath;
      } else if (inputSAB !== null) {
        request.sab = inputSAB;
      } else if (smallAuto && numericColumns && allowF64Sab && end - start <= 4 * 1024 * 1024) {
        // Numeric output cannot reuse the raw bytes. Snapshot into this worker’s
        // exclusive scratch so repeated parses can reuse the same native pages.
        const length = end - start;
        if (!pw.numericInput || pw.numericInput.byteLength < length) {
          pw.numericInput = new SharedArrayBuffer(length);
        }
        Buffer.from(sharedBytes!.buffer, sharedBytes!.byteOffset + start, length)
          .copy(Buffer.from(pw.numericInput, 0, length));
        request.sab = pw.numericInput;
        request.start = 0;
        request.end = length;
      } else if (smallAuto && !numericColumns) {
        const blocks: Array<ArrayBuffer> = [];
        for (let pos = start; pos < end; pos += WASM_CHUNK_SIZE * 2) {
          const bytes = sharedBytes!.subarray(pos, Math.min(end, pos + WASM_CHUNK_SIZE * 2));
          const block = Buffer.allocUnsafeSlow(bytes.length);
          block.set(bytes);
          blocks.push(block.buffer);
        }
        request.blocks = blocks;
        return dispatchWorker<ParseSliceResponse>(pw, request, blocks);
      } else {
        const length = end - start;
        const slow = Buffer.allocUnsafeSlow(length);
        let ownedBuf: ArrayBuffer;
        if (slow.byteOffset === 0 && slow.buffer.byteLength === length) {
          Buffer.from(sharedBytes!.buffer, sharedBytes!.byteOffset + start, length).copy(slow, 0);
          ownedBuf = slow.buffer;
        } else {
          ownedBuf = new Uint8Array(sharedBytes!.subarray(start, end)).buffer;
        }
        request.buffer = ownedBuf;
        request.start = 0;
        request.end = length;
        return dispatchWorker<ParseSliceResponse>(pw, request, [ownedBuf]);
      }
      return dispatchWorker<ParseSliceResponse>(pw, request);
    };

    try {
      let grouped: Array<Array<PackedSliceResult>>;
      const maybeQuoteFree =
        filePath !== null
          ? headBytes.indexOf(34, headerInfo.dataStart) === -1
          : quoteFree;

      if (
        oneToOne &&
        canTrySharedF64 &&
        maybeQuoteFree &&
        slices.length >= 2 &&
        slices.length <= SHARED_F64_MAX_LANES
      ) {
        const outColCount = sourceIndices !== null ? sourceIndices.length : headerInfo.colCount;
        const baseStart = slices[0]![0];
        const totalSpanLen = slices.at(-1)![1] - baseStart;
        const inputBase = WASM_SHARED_INPUT_OFFSET;
        const chunkRows = Math.max(
          64,
          Math.min(2048, Math.floor((256 * 1024) / (outColCount * 8)))
        );
        // Leave >= 16 zero bytes after inputEnd (EOF sentinel) and align scratchBase to 64 B.
        const scratchBase = (inputBase + totalSpanLen + 16 + 63) & ~63;
        const laneScratchBytes = outColCount * chunkRows * 8;
        const rowsOutBase = scratchBase + slices.length * laneScratchBytes;
        const neededScratchBytes = rowsOutBase + slices.length * 64;
        const neededScratchPages = Math.ceil(neededScratchBytes / 65_536);

        let sharedMem: WebAssembly.Memory | null = null;
        if (neededScratchPages <= WASM_SHARED_MAX_PAGES) {
          try {
            if (sharedF64ScratchMem === null) {
              sharedF64ScratchMem = new WebAssembly.Memory({
                initial: neededScratchPages,
                maximum: WASM_SHARED_MAX_PAGES,
                shared: true,
              });
              new Float64Array(
                sharedF64ScratchMem.buffer,
                WASM_SHARED_POW10_OFFSET,
                POW10_F64.length
              ).set(POW10_F64);
            } else {
              const curPages = sharedF64ScratchMem.buffer.byteLength >>> 16;
              if (neededScratchPages > curPages) {
                sharedF64ScratchMem.grow(neededScratchPages - curPages);
              }
            }
            sharedMem = sharedF64ScratchMem;
          } catch {
            sharedMem = null;
          }
        }

        if (sharedMem !== null) {
          const estRows = Math.ceil((totalSpanLen / avgRowBytes) * 1.05) + 256;
          const outSab = new SharedArrayBuffer(outColCount * estRows * 8);
          sharedF64Owner = workers;
          try {
            const ctrl = new Int32Array(
              sharedMem.buffer,
              WASM_SHARED_CTRL_OFFSET,
              SHARED_CTRL_LEN
            );
            ctrl[SHARED_CTRL_PHASE1_DONE] = 0;
            ctrl[SHARED_CTRL_PHASE1_GO] = 0;
            ctrl[SHARED_CTRL_TOTAL_ROWS] = 0;
            ctrl[SHARED_CTRL_OUT_CAP_ROWS] = estRows;
            ctrl[SHARED_CTRL_NUM_LANES] = slices.length;
            ctrl[SHARED_CTRL_COL_COUNT] = headerInfo.colCount;
            ctrl[SHARED_CTRL_OUT_COL_COUNT] = outColCount;
            ctrl[SHARED_CTRL_ABORT] = 0;
            for (let i = 0; i < slices.length; i++) {
              ctrl[SHARED_CTRL_SLICE_STARTS_BASE + i] = inputBase + (slices[i]![0] - baseStart);
              ctrl[SHARED_CTRL_SLICE_ENDS_BASE + i] = inputBase + (slices[i]![1] - baseStart);
            }
            if (sharedColMap !== null) {
              new Int32Array(
                sharedMem.buffer,
                WASM_SHARED_COL_MAP_OFFSET,
                sharedColMap.length
              ).set(sharedColMap);
            }
            // Clear 16-byte EOF sentinel after inputEnd since scratchMem is reused across calls.
            new Uint8Array(sharedMem.buffer, inputBase + totalSpanLen, 16).fill(0);

            if (filePath === null && inputSAB === null) {
              // Snapshot ordinary input synchronously before the first await so caller mutations
              // cannot corrupt worker or caller lanes.
              Buffer.from(
                sharedBytes!.buffer,
                sharedBytes!.byteOffset + baseStart,
                totalSpanLen
              ).copy(Buffer.from(sharedMem.buffer, inputBase, totalSpanLen));
            }

            const hasProjection = sharedColMap !== null;
            const parsePromises = workers.map((pw, idx) => {
              const req: ParseSharedF64Request = {
                id: nextReqId++,
                kind: "parse-shared-f64",
                sharedMem,
                outSab,
                laneScratchOff: scratchBase + idx * laneScratchBytes,
                rowsOutPtr: rowsOutBase + idx * 64,
                chunkRows,
                laneIdx: idx,
                delimCode: headerInfo.delimCode,
                colCount: headerInfo.colCount,
                cast,
                sourceIndices,
                hasProjection,
                estimatedRows: estimatedSliceRows(idx),
                dynamicColumns: headerInfo.headers === null,
              };
              if (filePath !== null) {
                req.filePath = filePath;
                req.fileStart = slices[idx]![0];
              } else if (inputSAB !== null) {
                req.inputSab = inputSAB;
                req.inputSabStart = slices[idx]![0];
              }
              return dispatchWorker<ParseSliceResponse | ParseDirectResponse>(pw, req);
            });

            let localTask: SharedF64LaneResult | Promise<SharedF64LaneResult> | undefined;
            let localLane: SharedF64LaneResult | undefined;
            let remoteRes: Array<ParseSliceResponse | ParseDirectResponse>;
            try {
              if (callerTakesSlice) {
                localTask = runSharedF64Lane({
                  sharedMem,
                  outSab,
                  laneScratchOff: scratchBase + workerSliceCount * laneScratchBytes,
                  rowsOutPtr: rowsOutBase + workerSliceCount * 64,
                  chunkRows,
                  laneIdx: workerSliceCount,
                  delimCode: headerInfo.delimCode,
                  colCount: headerInfo.colCount,
                  cast,
                  sourceIndices,
                  hasProjection,
                  estimatedRows: estimatedSliceRows(workerSliceCount),
                  dynamicColumns: headerInfo.headers === null,
                  filePath: filePath ?? undefined,
                  openFd,
                  fileStart: filePath !== null ? slices[workerSliceCount]![0] : undefined,
                  inputSab: inputSAB ?? undefined,
                  inputSabStart: inputSAB !== null ? slices[workerSliceCount]![0] : undefined,
                }, true);
                if (openFd !== null) {
                  fs.closeSync(openFd);
                  openFd = null;
                }
              }
              if (localTask instanceof Promise) {
                [remoteRes, localLane] = await Promise.all([Promise.all(parsePromises), localTask]);
              } else {
                localLane = localTask;
                remoteRes = await Promise.all(parsePromises);
              }
            } catch (error) {
              abortSharedF64(ctrl);
              await Promise.allSettled([...parsePromises, localTask]);
              throw error;
            }
            throwIfAborted(options?.signal);

            const totalRows = Atomics.load(ctrl, SHARED_CTRL_TOTAL_ROWS);
            const localDirectOk = !callerTakesSlice || localLane!.kind === "direct-ok";
            const allDirectOk =
              totalRows > 0 &&
              localDirectOk &&
              remoteRes.every((r) => r.kind === "parse-direct-ok");

            if (allDirectOk) {
              const outCols = new Array<Float64Array>(outColCount);
              for (let c = 0; c < outColCount; c++) {
                outCols[c] = new Float64Array(outSab, c * totalRows * 8, totalRows);
              }
              if (outNames === null) {return outCols;}
              const result: ParallelColumnarResult = {};
              for (let c = 0; c < outColCount; c++) {
                const key = outNames[c]!;
                if (key === "__proto__") {
                  Object.defineProperty(result, "__proto__", {
                    value: outCols[c],
                    enumerable: true,
                    writable: true,
                    configurable: true,
                  });
                } else {
                  result[key] = outCols[c]!;
                }
              }
              return result;
            }

            // If we skipped the full-file quote scan optimistically and quotes actually appeared
            // after the 64 KB head sample, naive LF cuts may have split a multiline quoted field.
            const body = Buffer.from(sharedMem.buffer, inputBase, totalSpanLen);
            if (optimisticQuoteFree && body.indexOf(34) !== -1) {
              const slice = parseBytesPackedColumnar(
                body,
                headerInfo.delimCode,
                headerInfo.colCount,
                cast,
                sourceIndices,
                estRows,
                undefined,
                undefined,
                headerInfo.headers === null
              );
              return mergePackedSlices([slice], outNames);
            }

            // Fallback if any slice demoted a column, had blank lines, ragged rows, or exceeded estRows.
            const fallbackSlices: Array<PackedSliceResult> = [];
            for (let i = 0; i < workerSliceCount; i++) {
              const r = remoteRes[i]!;
              if (r.kind === "parse-direct-ok") {
                const rc = r.rowCount;
                const rowStart = ctrl[SHARED_CTRL_ROW_STARTS_BASE + i]!;
                const cols = new Array<PackedColumnResult>(outColCount);
                for (let c = 0; c < outColCount; c++) {
                  cols[c] = {
                    kind: "f64" as const,
                    f64: new Float64Array(outSab, (c * totalRows + rowStart) * 8, rc),
                  };
                }
                fallbackSlices.push({ rowCount: rc, columns: cols });
              } else {
                fallbackSlices.push(...unpackWorkerGroups(r));
              }
            }
            if (callerTakesSlice) {
              if (localLane!.kind === "direct-ok") {
                const rc = localLane!.rowCount;
                const rowStart = ctrl[SHARED_CTRL_ROW_STARTS_BASE + workerSliceCount]!;
                const cols = new Array<PackedColumnResult>(outColCount);
                for (let c = 0; c < outColCount; c++) {
                  cols[c] = {
                    kind: "f64" as const,
                    f64: new Float64Array(outSab, (c * totalRows + rowStart) * 8, rc),
                  };
                }
                fallbackSlices.push({ rowCount: rc, columns: cols });
              } else {
                fallbackSlices.push(localLane!.slice);
              }
            }
            return mergePackedSlices(fallbackSlices, outNames);
          } finally {
            if (sharedF64Owner === workers) {sharedF64Owner = null;}
          }
        }
      }
      if (oneToOne) {
        const promises = workers.map((pw, idx) => {
          let allowF64Sab = false;
          if (!callerTakesSlice && !pw.sabBusy) {
            pw.sabBusy = true;
            allowF64Sab = true;
            acquiredSabWorkers.push(pw);
          }
          return dispatchSliceTask(pw, idx, allowF64Sab).then(unpackWorkerGroups);
        });
        try {
          if (callerTakesSlice) {
            const [start, end] = slices[workerSliceCount]!;
            const body = sharedBytes !== null
              ? sharedBytes.subarray(start, end)
              : createFileSlice(openFd!, start, end, fs.readSync);
            const local = parseBytesPackedColumnar(
              body, headerInfo.delimCode, headerInfo.colCount, cast, sourceIndices,
              estimatedSliceRows(workerSliceCount),
              undefined,
              undefined,
              headerInfo.headers === null
            );
            if (openFd !== null) {
              fs.closeSync(openFd);
              openFd = null;
            }
            const remote = await Promise.all(promises);
            throwIfAborted(options?.signal);
            return mergePackedSlices([...remote.flat(), local], outNames);
          }
          grouped = await Promise.all(promises);
        } catch (error) {
          // A failed local or worker slice must not release input still in use by its peers.
          await Promise.allSettled(promises);
          throw error;
        }
      } else if (filePath === null && inputSAB === null) {
        // Snapshot every ordinary input range before the first await. A caller can
        // change its bytes while workers are still consuming their private copies.
        grouped = await Promise.all(slices.map((_, i) =>
          dispatchSliceTask(workers[i % poolCount]!, i, false).then(unpackWorkerGroups)
        ));
      } else {
        // Dynamic work-stealing queue: keeps reusableF64Sab disabled to prevent cross-task aliasing per worker
        grouped = new Array<Array<PackedSliceResult>>(slices.length);
        let nextSliceIdx = 0;
        await Promise.all(
          workers.map(async (pw) => {
            while (true) {
              const idx = nextSliceIdx++;
              if (idx >= slices.length) {break;}
              throwIfAborted(options?.signal);
              grouped[idx] = unpackWorkerGroups(await dispatchSliceTask(pw, idx, false));
            }
          })
        );
      }
      throwIfAborted(options?.signal);
      const groups = grouped.flat();
      let outColCount = 0;
      if (outNames !== null) {
        outColCount = outNames.length;
      } else {
        for (const g of groups) {
          if (g.columns.length > outColCount) {outColCount = g.columns.length;}
        }
      }
      const preMerged = await mergeF64ColumnsParallel(
        groups,
        outColCount,
        workers,
        options?.signal
      );
      throwIfAborted(options?.signal);
      return mergePackedSlices(groups, outNames, preMerged);
    } finally {
      for (let i = 0; i < acquiredSabWorkers.length; i++) {
        acquiredSabWorkers[i]!.sabBusy = false;
      }
      releasePool(ownerGeneration, idleMs);
    }
  } finally {
    if (openFd !== null) {
      fs.closeSync(openFd);
    }
  }
}

type EncodeScratchColumn = Array<unknown> | Float64Array;

interface ProjectedSlice {
  kind: "packed" | "flat" | "columnar" | "rows";
  numCols?: Array<EncodeScratchColumn>;
  cells?: Array<unknown>;
  packedText?: string;
  packedLengths?: Uint32Array;
  packedOther?: Array<unknown>;
  colMap?: ReadonlyArray<number>;
  stride?: number;
  tags?: string;
  columns?: Array<EncodeScratchColumn>;
  keys?: ReadonlyArray<string>;
  rows?: ReadonlyArray<unknown>;
  transfer: Array<ArrayBuffer>;
}

type RowProjector = (rows: ReadonlyArray<unknown>, start: number, end: number) => ProjectedSlice;

function sampleRowsIndices(len: number): Array<number> {
  if (len <= 5) {return Array.from({ length: len }, (_, i) => i);}
  const step = Math.floor((len - 1) / 4);
  return [0, step, 2 * step, 3 * step, len - 1];
}

function sampleDataProperty(row: unknown, key: PropertyKey): unknown {
  if (row === null || typeof row !== "object") {return undefined;}
  try {
    return Object.getOwnPropertyDescriptor(row, key)?.value;
  } catch {
    return undefined;
  }
}

function encodeCellPrimitive(value: unknown): unknown {
  const type = typeof value;
  return value !== null && value !== undefined && type !== "boolean" && type !== "number" && type !== "string"
    ? String(value)
    : value;
}

function promoteEncodeColumn(column: EncodeScratchColumn, index: number, value: unknown): Array<unknown> {
  const mixed = column instanceof Float64Array ? Array.from(column.subarray(0, index)) : column;
  mixed[index] = encodeCellPrimitive(value);
  return mixed;
}

function sampleColumnTags(
  rowCount: number,
  width: number,
  read: (column: number, row: number) => unknown
): string {
  const samples = sampleRowsIndices(rowCount);
  let tags = "";
  for (let c = 0; c < width; c++) {
    let tag = "";
    let quoted = false;
    for (const row of samples) {
      const value = read(c, row);
      const kind =
        typeof value === "string" ? "s"
          : typeof value === "number" ? "n"
            : typeof value === "boolean" ? "b"
              : "x";
      if (kind === "x" || (tag && kind !== tag)) {
        tag = "x";
        break;
      }
      tag = kind;
      if (typeof value === "string" && value.includes('"')) {quoted = true;}
    }
    if (tag === "s" && quoted) {tag = "q";}
    tags += tag;
  }
  return tags;
}

type SliceWriteFn = (
  rows: ReadonlyArray<unknown>,
  start: number,
  end: number,
  columns: Array<EncodeScratchColumn>,
  cells: Array<unknown>
) => void;

type PackedSliceWriteFn = (
  rows: ReadonlyArray<unknown>,
  start: number,
  end: number,
  columns: Array<EncodeScratchColumn>,
  lengths: Uint32Array,
  other: Array<unknown>
) => string;

const rowProjectorCache = new Map<string, SliceWriteFn>();
const packedProjectorCache = new Map<string, PackedSliceWriteFn>();
let sharedCellsScratch: Array<unknown> = [];

function packNonStr(
  v: unknown,
  lengths: Uint32Array,
  idx: number,
  other: Array<unknown>
): string {
  if (typeof v === "string") {
    lengths[idx] = v.length;
    return v;
  }
  if (v === null || v === undefined) {
    lengths[idx] = PACKED_NULL;
    return "";
  }
  if (typeof v === "boolean") {
    lengths[idx] = v ? PACKED_TRUE : PACKED_FALSE;
    return "";
  }
  if (typeof v === "number") {
    lengths[idx] = PACKED_OTHER;
    other.push(v);
    return "";
  }
  const s = String(v);
  lengths[idx] = s.length;
  return s;
}

function getRowProjectorPackedWriteFn(
  fields: ReadonlyArray<string | number>,
  numeric: ReadonlyArray<boolean>,
  colMap: ReadonlyArray<number>,
  colCount: number,
  stride: number,
  tags: string
): PackedSliceWriteFn | null {
  const width = fields.length;
  const cacheKey = `P|${stride}|${tags}|${numeric.map((n) => (n ? "1" : "0")).join("")}|${JSON.stringify(fields)}`;
  const cached = packedProjectorCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  let write: PackedSliceWriteFn;
  try {
    if (width <= ENCODE_JIT_TILE_COLS) {
      const reads = fields.map((key, c) => `const v${c} = row[${JSON.stringify(key)}];`).join("\n");
      const load = Array.from({ length: colCount }, (_, i) => `let c${i} = columns[${i}];`).join("\n");
      const writes = colMap.map((index, c) => {
        const value = `v${c}`;
        if (numeric[c]) {
          return `if (typeof ${value} === "number") c${index}[i] = ${value}; else c${index} = columns[${index}] = promote(c${index}, i, ${value});`;
        }
        const off = -1 - index;
        if (tags[c] === "b") {
          return `if (typeof ${value} === "boolean") lengths[si + ${off}] = ${value} ? ${PACKED_TRUE} : ${PACKED_FALSE}; else chunk += packNonStr(${value}, lengths, si + ${off}, other);`;
        }
        return `if (typeof ${value} === "string") { const l = ${value}.length; lengths[si + ${off}] = l; if (l > 0) chunk += ${value}; } else chunk += packNonStr(${value}, lengths, si + ${off}, other);`;
      }).join("\n");
      const factory = new Function(
        "promote",
        "packNonStr",
        `return function(rows, start, end, columns, lengths, other) {
          ${load}
          let out = "";
          let r = start, i = 0, si = 0;
          while (r < end) {
            let stop = r + 64;
            if (stop > end) stop = end;
            let chunk = "";
            for (; r < stop; r++, i++, si += ${stride}) {
              const row = rows[r];
              ${reads}
              ${writes}
            }
            out += chunk;
          }
          return out;
        };`
      ) as (promote: typeof promoteEncodeColumn, pack: typeof packNonStr) => PackedSliceWriteFn;
      write = factory(promoteEncodeColumn, packNonStr);
    } else {
      type SegPackedRowFn = (
        row: unknown,
        i: number,
        si: number,
        columns: Array<EncodeScratchColumn>,
        lengths: Uint32Array,
        other: Array<unknown>
      ) => string;
      const segs: Array<SegPackedRowFn> = [];
      for (let segStart = 0; segStart < width; segStart += ENCODE_JIT_TILE_COLS) {
        const segEnd = Math.min(width, segStart + ENCODE_JIT_TILE_COLS);
        const reads: Array<string> = [];
        const writes: Array<string> = [];
        for (let c = segStart; c < segEnd; c++) {
          const index = colMap[c]!;
          reads.push(`const v${c} = row[${JSON.stringify(fields[c]!)}];`);
          if (numeric[c]) {
            writes.push(
              `if (typeof v${c} === "number") columns[${index}][i] = v${c}; else columns[${index}] = promote(columns[${index}], i, v${c});`
            );
          } else {
            const off = -1 - index;
            if (tags[c] === "b") {
              writes.push(
                `if (typeof v${c} === "boolean") lengths[si + ${off}] = v${c} ? ${PACKED_TRUE} : ${PACKED_FALSE}; else chunk += packNonStr(v${c}, lengths, si + ${off}, other);`
              );
            } else {
              writes.push(
                `if (typeof v${c} === "string") { const l = v${c}.length; lengths[si + ${off}] = l; if (l > 0) chunk += v${c}; } else chunk += packNonStr(v${c}, lengths, si + ${off}, other);`
              );
            }
          }
        }
        const segFactory = new Function(
          "promote",
          "packNonStr",
          `return function(row, i, si, columns, lengths, other) {
            let chunk = "";
            ${reads.join("\n")}
            ${writes.join("\n")}
            return chunk;
          };`
        ) as (promote: typeof promoteEncodeColumn, pack: typeof packNonStr) => SegPackedRowFn;
        segs.push(segFactory(promoteEncodeColumn, packNonStr));
      }
      const segCount = segs.length;
      write = (dataRows, start, end, columns, lengths, other) => {
        let out = "";
        let r = start;
        let i = 0;
        let si = 0;
        while (r < end) {
          const stop = Math.min(r + 64, end);
          let chunk = "";
          for (; r < stop; r++, i++, si += stride) {
            const row = dataRows[r];
            for (let s = 0; s < segCount; s++) {chunk += segs[s]!(row, i, si, columns, lengths, other);}
          }
          out += chunk;
        }
        return out;
      };
    }
  } catch {
    return null;
  }
  if (packedProjectorCache.size >= 64) {
    const oldest = packedProjectorCache.keys().next().value;
    if (oldest !== undefined) {packedProjectorCache.delete(oldest);}
  }
  packedProjectorCache.set(cacheKey, write);
  return write;
}

function primExpr(v: string): string {
  return `typeof ${v} === "string" || typeof ${v} === "number" || typeof ${v} === "boolean" || ${v} == null ? ${v} : String(${v})`;
}

function getRowProjectorWriteFn(
  fields: ReadonlyArray<string | number>,
  numeric: ReadonlyArray<boolean>,
  colMap: ReadonlyArray<number>,
  colCount: number,
  flat: boolean,
  stride: number
): SliceWriteFn | null {
  const width = fields.length;
  const cacheKey = `${flat ? 1 : 0}|${stride}|${numeric.map((n) => (n ? "1" : "0")).join("")}|${JSON.stringify(fields)}`;
  const cached = rowProjectorCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  let write: SliceWriteFn;
  try {
    if (width <= ENCODE_JIT_TILE_COLS) {
      const reads = fields.map((key, c) => `const v${c} = row[${JSON.stringify(key)}];`).join("\n");
      const load = Array.from({ length: colCount }, (_, i) => `let c${i} = columns[${i}];`).join("\n");
      const writes = colMap.map((index, c) => {
        const value = `v${c}`;
        if (numeric[c]) {
          return `if (typeof ${value} === "number") c${index}[i] = ${value}; else c${index} = columns[${index}] = promote(c${index}, i, ${value});`;
        }
        const dest = flat ? `cells[si + ${-1 - index}]` : `c${index}[i]`;
        return `${dest} = ${primExpr(value)};`;
      }).join("\n");
      const factory = new Function(
        "promote",
        `return function(rows, start, end, columns, cells) {
          ${load}
          for (let r = start, i = 0, si = 0; r < end; r++, i++, si += ${stride}) {
            const row = rows[r];
            ${reads}
            ${writes}
          }
        };`
      ) as (promote: typeof promoteEncodeColumn) => SliceWriteFn;
      write = factory(promoteEncodeColumn);
    } else {
      type SegRowFn = (
        row: unknown,
        i: number,
        si: number,
        columns: Array<EncodeScratchColumn>,
        cells: Array<unknown>
      ) => void;
      const segs: Array<SegRowFn> = [];
      for (let segStart = 0; segStart < width; segStart += ENCODE_JIT_TILE_COLS) {
        const segEnd = Math.min(width, segStart + ENCODE_JIT_TILE_COLS);
        const reads: Array<string> = [];
        const writes: Array<string> = [];
        for (let c = segStart; c < segEnd; c++) {
          const index = colMap[c]!;
          reads.push(`const v${c} = row[${JSON.stringify(fields[c]!)}];`);
          if (numeric[c]) {
            writes.push(
              `if (typeof v${c} === "number") columns[${index}][i] = v${c}; else columns[${index}] = promote(columns[${index}], i, v${c});`
            );
          } else {
            const dest = flat ? `cells[si + ${-1 - index}]` : `columns[${index}][i]`;
            writes.push(`${dest} = ${primExpr(`v${c}`)};`);
          }
        }
        const segFactory = new Function(
          "promote",
          `return function(row, i, si, columns, cells) {
            ${reads.join("\n")}
            ${writes.join("\n")}
          };`
        ) as (promote: typeof promoteEncodeColumn) => SegRowFn;
        segs.push(segFactory(promoteEncodeColumn));
      }
      const segCount = segs.length;
      write = (dataRows, start, end, columns, cells) => {
        for (let r = start, i = 0, si = 0; r < end; r++, i++, si += stride) {
          const row = dataRows[r];
          for (let s = 0; s < segCount; s++) {segs[s]!(row, i, si, columns, cells);}
        }
      };
    }
  } catch {
    return null;
  }
  if (rowProjectorCache.size >= 64) {
    const oldest = rowProjectorCache.keys().next().value;
    if (oldest !== undefined) {rowProjectorCache.delete(oldest);}
  }
  rowProjectorCache.set(cacheKey, write);
  return write;
}

interface RowProjectorPlan {
  project: RowProjector;
  numericDominant: boolean;
}

function createRowProjector(
  rows: ReadonlyArray<unknown>,
  header: boolean | ReadonlyArray<string>
): RowProjectorPlan | null {
  const sample = rows[0];
  if (sample === null || typeof sample !== "object") {return null;}
  const keys = extractObjectKeys(sample, header) ?? undefined;
  const width = keys?.length ?? (Array.isArray(sample) ? sample.length : undefined);
  if (!width || width > ENCODE_JIT_MAX_COLS) {return null;}

  const tags = sampleColumnTags(rows.length, width, (c, r) => {
    const row = rows[r];
    if (keys) {return sampleDataProperty(row, keys[c]!);}
    return Array.isArray(row) && row.length === width ? row[c] : undefined;
  });

  const fields: ReadonlyArray<string | number> =
    keys ?? Array.from({ length: width }, (_, index) => index);
  const last = rows.length - 1;
  const probes = last >= 3
    ? [
        1, 2, 3, Math.min(last, 17), Math.min(last, 200),
        Math.floor((last + 1) * 0.25), Math.floor((last + 1) * 0.5), Math.floor((last + 1) * 0.75), last,
      ]
    : [];
  const firstNumeric = fields.map((key) => typeof sampleDataProperty(sample, key) === "number");
  const sampledNumeric = fields.map(
    (key, c) =>
      tags[c] === "n" &&
      firstNumeric[c]! &&
      probes.every((i) => typeof sampleDataProperty(rows[i], key) === "number")
  );
  const numCount = sampledNumeric.filter(Boolean).length;
  const nonNumCount = width - numCount;
  const flat =
    tags.length === width &&
    (nonNumCount >= 2 || (nonNumCount === 1 && rows.length >= PACKED_STRINGS_MIN_CELLS));
  const numeric = flat ? sampledNumeric : firstNumeric;

  const colIsNumeric: Array<boolean> = [];
  let numericColCount = 0;
  let stride = 0;
  const colMap = numeric.map((isNum) => {
    if (flat && !isNum) {return -1 - stride++;}
    colIsNumeric.push(isNum);
    if (isNum) {numericColCount++;}
    return colIsNumeric.length - 1;
  });
  const colCount = colIsNumeric.length;

  const usePacked = flat && rows.length * stride >= PACKED_STRINGS_MIN_CELLS;
  const writePacked = usePacked
    ? getRowProjectorPackedWriteFn(fields, numeric, colMap, colCount, stride, tags)
    : null;
  const write = writePacked === null
    ? getRowProjectorWriteFn(fields, numeric, colMap, colCount, flat, stride)
    : null;
  if (writePacked === null && write === null) {return null;}

  const names = keys ?? [];
  const project: RowProjector = (dataRows, start, end) => {
    if (!keys) {
      for (let r = start; r < end; r++) {
        const row = dataRows[r];
        if (!Array.isArray(row) || row.length !== width) {
          const fallbackRows = dataRows.slice(start, end).map((item) => {
            const src = item as ReadonlyArray<unknown>;
            const out = new Array<unknown>(src.length);
            for (let c = 0; c < src.length; c++) {out[c] = encodeCellPrimitive(src[c]);}
            return out;
          });
          return { kind: "rows", rows: fallbackRows, transfer: [] };
        }
      }
    }
    const rowCount = end - start;
    const columns = new Array<EncodeScratchColumn>(colCount);
    const f64Slab = numericColCount > 0 ? new ArrayBuffer(numericColCount * rowCount * 8) : null;
    let f64Off = 0;
    for (let c = 0; c < colCount; c++) {
      if (colIsNumeric[c]) {
        columns[c] = new Float64Array(f64Slab!, f64Off, rowCount);
        f64Off += rowCount * 8;
      } else {
        columns[c] = new Array<unknown>(rowCount);
      }
    }
    const transfer: Array<ArrayBuffer> = [];
    if (writePacked !== null) {
      const cellCount = rowCount * stride;
      const lengths = new Uint32Array(cellCount);
      const other: Array<unknown> = [];
      const packedText = writePacked(dataRows, start, end, columns, lengths, other);
      if (f64Slab !== null) {
        for (let c = 0; c < colCount; c++) {
          const col = columns[c]!;
          if (col instanceof Float64Array && col.buffer === f64Slab) {
            transfer.push(f64Slab);
            break;
          }
        }
      }
      transfer.push(lengths.buffer);
      return {
        kind: "packed",
        numCols: columns,
        packedText,
        packedLengths: lengths,
        packedOther: other.length > 0 ? other : undefined,
        colMap,
        stride,
        tags,
        keys: names,
        transfer,
      };
    }
    const cellCount = rowCount * stride;
    if (flat && sharedCellsScratch.length !== cellCount) {
      sharedCellsScratch = new Array<unknown>(cellCount).fill("");
    }
    const cells = sharedCellsScratch;
    write!(dataRows, start, end, columns, cells);
    if (f64Slab !== null) {
      // Only transfer the shared slab if at least one column still references it.
      for (let c = 0; c < colCount; c++) {
        const col = columns[c]!;
        if (col instanceof Float64Array && col.buffer === f64Slab) {
          transfer.push(f64Slab);
          break;
        }
      }
    }
    if (flat) {
      return {
        kind: "flat",
        numCols: columns,
        cells,
        colMap,
        stride,
        tags,
        keys: names,
        transfer,
      };
    }
    return {
      kind: "columnar",
      columns,
      tags,
      keys: names,
      transfer,
    };
  };
  return { project, numericDominant: numCount * 2 >= width };
}

function dispatchEncodeSlice<T extends ThreadWorkerResponse>(
  pw: PoolWorker,
  data: CSVEncodeInput,
  layout: ReturnType<typeof extractColumnarLayout> | null,
  projector: RowProjector | null,
  start: number,
  end: number,
  includeHeader: boolean,
  coreOpts: CSVOptions,
  mode: { asString?: boolean; stash?: boolean }
) {
  const id = nextReqId++;
  if (layout !== null) {
    const sliceCols = new Array<Float64Array | ReadonlyArray<unknown>>(layout.columns.length);
    const transfer: Array<ArrayBuffer> = [];
    for (let ci = 0; ci < layout.columns.length; ci++) {
      const col = layout.columns[ci]!;
      if (col instanceof Float64Array) {
        if (col.buffer instanceof SharedArrayBuffer) {
          sliceCols[ci] = col.subarray(start, end);
        } else {
          const sub = col.slice(start, end);
          sliceCols[ci] = sub;
          transfer.push(sub.buffer);
        }
      } else {
        sliceCols[ci] = col.slice(start, end);
      }
    }
    return {
      reqId: id,
      promise: dispatchWorker<T>(
        pw,
        {
          id,
          kind: "encode-slice",
          columns: sliceCols,
          keys: layout.keys,
          rowCount: end - start,
          includeHeader,
          options: coreOpts,
          asString: mode.asString,
          stash: mode.stash,
        },
        transfer
      ),
    };
  }
  if (projector !== null) {
    const projected = projector(data as ReadonlyArray<unknown>, start, end);
    if (projected.kind === "packed") {
      return {
        reqId: id,
        promise: dispatchWorker<T>(
          pw,
          {
            id,
            kind: "encode-slice",
            numCols: projected.numCols,
            packedText: projected.packedText,
            packedLengths: projected.packedLengths,
            packedOther: projected.packedOther,
            colMap: projected.colMap,
            stride: projected.stride,
            tags: projected.tags,
            keys: projected.keys,
            rowCount: end - start,
            includeHeader,
            options: coreOpts,
            asString: mode.asString,
            stash: mode.stash,
          },
          projected.transfer
        ),
      };
    }
    if (projected.kind === "flat") {
      return {
        reqId: id,
        promise: dispatchWorker<T>(
          pw,
          {
            id,
            kind: "encode-slice",
            numCols: projected.numCols,
            cells: projected.cells,
            colMap: projected.colMap,
            stride: projected.stride,
            tags: projected.tags,
            keys: projected.keys,
            rowCount: end - start,
            includeHeader,
            options: coreOpts,
            asString: mode.asString,
            stash: mode.stash,
          },
          projected.transfer
        ),
      };
    }
    if (projected.kind === "columnar") {
      return {
        reqId: id,
        promise: dispatchWorker<T>(
          pw,
          {
            id,
            kind: "encode-slice",
            columns: projected.columns,
            tags: projected.tags,
            keys: projected.keys,
            rowCount: end - start,
            includeHeader,
            options: coreOpts,
            asString: mode.asString,
            stash: mode.stash,
          },
          projected.transfer
        ),
      };
    }
    return {
      reqId: id,
      promise: dispatchWorker<T>(pw, {
        id,
        kind: "encode-slice",
        rows: projected.rows,
        includeHeader,
        options: coreOpts,
        asString: mode.asString,
        stash: mode.stash,
      }),
    };
  }
  const rowsSlice = (data as ReadonlyArray<unknown>).slice(start, end);
  return {
    reqId: id,
    promise: dispatchWorker<T>(pw, {
      id,
      kind: "encode-slice",
      rows: rowsSlice,
      includeHeader,
      options: coreOpts,
      asString: mode.asString,
      stash: mode.stash,
    }),
  };
}

function prepareEncodePlan(
  data: CSVEncodeInput,
  options?: ParallelEncodeOptions,
  forBytes = false
) {
  const maxWorkers = resolveEncodeWorkerCount(options?.workers);
  const hasFnCast = Array.isArray(options?.cast);
  if (maxWorkers <= 1 || hasFnCast) {return null;}

  const isCol = isColumnarInput(data);
  const resolved = resolveEncodeOptions(data, options);
  const layout = isCol ? extractColumnarLayout(data, resolved.header) : null;
  const totalRows = layout !== null ? layout.rowCount : Array.isArray(data) ? data.length : 0;
  if (totalRows < ENCODE_PARALLEL_MIN_ROWS) {return null;}

  const rowsPerWorker = 1000;
  const workerCount = Math.min(maxWorkers, Math.max(1, Math.floor(totalRows / rowsPerWorker)));
  if (workerCount <= 1) {return null;}

  const projectorPlan =
    layout === null ? createRowProjector(data as ReadonlyArray<unknown>, resolved.header) : null;
  // Without a compiled projector (e.g. No-JIT CSP or >1024 cols), structured-cloning raw JS
  // objects across worker_threads costs more than encoding inline. Even explicit workers
  // must stay inline for empty schemas or each slice infers its own keys.
  if (
    layout === null &&
    projectorPlan === null &&
    (options?.workers === undefined || options?.workers === "auto" ||
      extractObjectKeys((data as ReadonlyArray<unknown>)[0], resolved.header)?.length === 0)
  ) {
    return null;
  }
  // On Bun (JSC), single-threaded rope stringify on string-dominant row arrays (500–2,400 MB/s)
  // is faster than worker_threads string transfer; keep stringify auto-inline on Bun while
  // unlocking parallel flat-packed UTF-8 encoding for bytes() and stream.bytes().
  if (
    IS_BUN &&
    !forBytes &&
    layout === null &&
    (options?.workers === undefined || options?.workers === "auto") &&
    projectorPlan !== null &&
    !projectorPlan.numericDominant
  ) {
    return null;
  }

  const coreOpts: CSVOptions = {
    header: resolved.header,
    cast: options?.cast,
    delimiter: resolved.cellDelimiter,
    newline: resolved.lineDelimiter,
  };
  return {
    resolved,
    layout,
    projector: projectorPlan?.project ?? null,
    totalRows,
    workerCount,
    coreOpts,
  };
}

/**
 * Encodes tabular or columnar data to UTF-8 `Uint8Array` chunks in parallel across worker threads.
 */
async function* streamBytes(
  data: CSVStreamEncodeInput,
  options?: ParallelEncodeOptions
): AsyncIterableIterator<Uint8Array> {
  throwIfAborted(options?.signal);
  if (!Array.isArray(data) && !isColumnarInput(data)) {
    const iter =
      data !== null && typeof data === "object" && Symbol.asyncIterator in data
        ? coreStreamBytes(data, options)
        : coreStreamBytes(data as CSVSyncStreamEncodeInput, options);
    for await (const chunk of iter) {
      throwIfAborted(options?.signal);
      yield chunk;
    }
    return;
  }
  const plan = prepareEncodePlan(data, options, true);
  if (plan === null) {
    const out = coreBytes(data, options);
    if (out.byteLength > 0) {yield out;}
    return;
  }

  const { resolved, layout, projector, totalRows, workerCount, coreOpts } = plan;
  const ownerGeneration = generation;
  const workers = getPool(workerCount);
  const idleMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const nlBytes = new TextEncoder().encode(resolved.lineDelimiter);

  try {
    const promises: Array<Promise<EncodeSliceResponse>> = [];
    const totalSlices = workerCount + 1;
    const sliceRows = Math.ceil(totalRows / totalSlices);
    for (let w = 0; w < workerCount; w++) {
      const start = w * sliceRows;
      if (start >= totalRows) {break;}
      const end = Math.min(totalRows, start + sliceRows);
      promises.push(
        dispatchEncodeSlice<EncodeSliceResponse>(
          workers[w]!,
          data,
          layout,
          projector,
          start,
          end,
          w === 0,
          coreOpts,
          {}
        ).promise
      );
    }

    const localStart = workerCount * sliceRows;
    let localBytes: Uint8Array | null = null;
    if (localStart < totalRows) {
      const session = layout !== null
        ? createColumnarEncodeSession(layout.columns, layout.keys, layout.rowCount, resolved, DEFAULT_SERIALIZE)
        : createEncodeSession(data as ReadonlyArray<unknown>, resolved, DEFAULT_SERIALIZE);
      localBytes = session.encodeRangeBytes(localStart, totalRows, promises.length === 0);
    }

    const parts = await Promise.all(promises);
    throwIfAborted(options?.signal);
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (i > 0 && nlBytes.byteLength > 0) {yield nlBytes;}
      if (p.byteLength > 0) {
        yield new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
      }
    }
    if (localBytes !== null && localBytes.byteLength > 0) {
      if (parts.length > 0 && nlBytes.byteLength > 0) {yield nlBytes;}
      yield localBytes;
    }
  } finally {
    releasePool(ownerGeneration, idleMs);
  }
}

/** Encodes tabular or columnar data to a single UTF-8 `Uint8Array` using worker threads for large inputs. */
export async function bytes(
  data: CSVEncodeInput,
  options?: ParallelEncodeOptions
): Promise<Uint8Array> {
  throwIfAborted(options?.signal);
  const plan = prepareEncodePlan(data, options, true);
  if (plan === null) {
    return coreBytes(data, options);
  }

  if (typeof SharedArrayBuffer === "undefined") {
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    for await (const chunk of streamBytes(data, options)) {
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    if (chunks.length === 0) {return new Uint8Array(0);}
    if (chunks.length === 1) {return chunks[0]!;}
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i]!, offset);
      offset += chunks[i]!.byteLength;
    }
    return out;
  }

  const { resolved, layout, projector, totalRows, workerCount, coreOpts } = plan;
  const ownerGeneration = generation;
  const workers = getPool(workerCount);
  const idleMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const nlBytes = new TextEncoder().encode(resolved.lineDelimiter);

  const tasks: Array<{
    pw: PoolWorker;
    reqId: number;
    promise: Promise<EncodePreparedResponse>;
  }> = [];

  let written = false;
  try {
    // Use all workerCount workers + the main thread for the final slice so the main thread
    // overlaps local encoding with the final worker's deserialization and encoding.
    const totalSlices = workerCount + 1;
    const sliceRows = Math.ceil(totalRows / totalSlices);
    // Phase 1: each worker encodes its slice into worker-local memory and reports byteLength.
    for (let w = 0; w < workerCount; w++) {
      const start = w * sliceRows;
      if (start >= totalRows) {break;}
      const end = Math.min(totalRows, start + sliceRows);
      const pw = workers[w]!;
      const { reqId, promise } = dispatchEncodeSlice<EncodePreparedResponse>(
        pw,
        data,
        layout,
        projector,
        start,
        end,
        w === 0,
        coreOpts,
        { stash: true }
      );
      tasks.push({ pw, reqId, promise });
    }

    const localStart = workerCount * sliceRows;
    let localBytes: Uint8Array | null = null;
    if (localStart < totalRows) {
      const session = layout !== null
        ? createColumnarEncodeSession(layout.columns, layout.keys, layout.rowCount, resolved, DEFAULT_SERIALIZE)
        : createEncodeSession(data as ReadonlyArray<unknown>, resolved, DEFAULT_SERIALIZE);
      localBytes = session.encodeRangeBytes(localStart, totalRows, tasks.length === 0);
    }

    const prepared = await Promise.all(tasks.map((t) => t.promise));
    throwIfAborted(options?.signal);

    let totalBytes = 0;
    const offsets = new Array<number>(tasks.length);
    for (let i = 0; i < prepared.length; i++) {
      offsets[i] = totalBytes;
      if (i > 0) {totalBytes += nlBytes.byteLength;}
      totalBytes += prepared[i]!.byteLength;
    }
    let localOffset = 0;
    if (localBytes !== null) {
      localOffset = totalBytes;
      if (prepared.length > 0) {totalBytes += nlBytes.byteLength;}
      totalBytes += localBytes.byteLength;
    }

    if (totalBytes === 0) {
      written = true;
      await Promise.all(
        tasks.map((t) =>
          dispatchWorker<EncodeWriteResponse>(t.pw, {
            id: nextReqId++,
            kind: "encode-discard",
            prepId: t.reqId,
          })
        )
      );
      return new Uint8Array(0);
    }

    // Phase 2: allocate one shared output buffer and have every worker + main thread write disjoint slices.
    const outSab = new SharedArrayBuffer(totalBytes);
    written = true;
    const writePromises = tasks.map((t, i) =>
      dispatchWorker<EncodeWriteResponse>(t.pw, {
        id: nextReqId++,
        kind: "encode-write",
        prepId: t.reqId,
        outSab,
        offset: offsets[i]!,
        nlBytes: i > 0 && nlBytes.byteLength > 0 ? nlBytes : undefined,
      })
    );
    if (localBytes !== null) {
      const outView = new Uint8Array(outSab);
      let pos = localOffset;
      if (prepared.length > 0 && nlBytes.byteLength > 0) {
        outView.set(nlBytes, pos);
        pos += nlBytes.byteLength;
      }
      if (localBytes.byteLength > 0) {
        outView.set(localBytes, pos);
      }
    }
    await Promise.all(writePromises);
    throwIfAborted(options?.signal);
    return new Uint8Array(outSab);
  } finally {
    if (!written && tasks.length > 0) {
      void Promise.allSettled(
        tasks.map((t) =>
          t.promise.then(
            () =>
              dispatchWorker<EncodeWriteResponse>(t.pw, {
                id: nextReqId++,
                kind: "encode-discard",
                prepId: t.reqId,
              }),
            () => undefined
          )
        )
      );
    }
    releasePool(ownerGeneration, idleMs);
  }
}

/** Encodes tabular or columnar data to a CSV/TSV string using worker threads for large inputs. */
export async function stringify(
  data: CSVEncodeInput,
  options?: ParallelEncodeOptions
): Promise<string> {
  throwIfAborted(options?.signal);
  const plan = prepareEncodePlan(data, options);
  if (plan === null) {
    return coreStringify(data, options);
  }

  const { resolved, layout, projector, totalRows, workerCount, coreOpts } = plan;
  const ownerGeneration = generation;
  const workers = getPool(workerCount);
  const idleMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  try {
    const promises: Array<Promise<EncodeStringResponse>> = [];
    const totalSlices = workerCount + 1;
    const sliceRows = Math.ceil(totalRows / totalSlices);
    for (let w = 0; w < workerCount; w++) {
      const start = w * sliceRows;
      if (start >= totalRows) {break;}
      const end = Math.min(totalRows, start + sliceRows);
      promises.push(
        dispatchEncodeSlice<EncodeStringResponse>(
          workers[w]!,
          data,
          layout,
          projector,
          start,
          end,
          w === 0,
          coreOpts,
          { asString: true }
        ).promise
      );
    }

    const localStart = workerCount * sliceRows;
    let localText: string | null = null;
    if (localStart < totalRows) {
      const session = layout !== null
        ? createColumnarEncodeSession(layout.columns, layout.keys, layout.rowCount, resolved, DEFAULT_SERIALIZE)
        : createEncodeSession(data as ReadonlyArray<unknown>, resolved, DEFAULT_SERIALIZE);
      localText = session.encodeRange(localStart, totalRows, promises.length === 0);
    }

    const parts = await Promise.all(promises);
    throwIfAborted(options?.signal);
    const outLen = parts.length + (localText !== null ? 1 : 0);
    const out = new Array<string>(outLen);
    for (let i = 0; i < parts.length; i++) {
      out[i] = parts[i]!.text;
    }
    if (localText !== null) {
      out[parts.length] = localText;
    }
    return out.join(resolved.lineDelimiter);
  } finally {
    releasePool(ownerGeneration, idleMs);
  }
}

export const stream = {
  parse: coreStreamParse,
  stringify: coreStreamStringify,
  bytes: streamBytes,
};
