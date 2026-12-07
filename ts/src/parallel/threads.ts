import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { bytes as coreBytes } from "../bytes";
import { createColumnProjection } from "../parse/analytics";
import { parseBytesJS } from "../parse/bytes";
import { DEFAULT_DESERIALIZE, POW10_F64 } from "../parse/cast";
import { detectCellDelimiterBytes, detectLineDelimiterBytes } from "../parse/detect";
import { parse as coreParse } from "../parse/index";
import { getCompiledScannerModule, WASM_CHUNK_SIZE } from "../parse/wasm-simd";
import {
  extractColumnarLayout,
  isColumnarInput,
  resolveEncodeOptions,
  stringify as coreStringify,
} from '../stringify';
import type { CSVEncodeInput, CSVOptions } from "../types";
import { BooleanColumn } from "./boolean-column";
import { createFileSlice, parseBytesPackedColumnar, unpackWorkerGroups, StringColumn } from './string-column';
import type { PackedColumnResult, PackedSliceResult } from './string-column';
import {
  runSharedF64Lane,
  SHARED_CTRL_ABORT,
  SHARED_CTRL_COL_COUNT,
  SHARED_CTRL_LEN,
  SHARED_CTRL_NUM_LANES,
  SHARED_CTRL_OUT_COL_COUNT,
  SHARED_CTRL_OUTPUT_BASE,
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
import { getCompiledPackerModule, getCompiledSharedPackerModule } from "./wasm-packer";
import {
  WASM_PACK_MAX_COLS,
  WASM_SHARED_COL_MAP_OFFSET,
  WASM_SHARED_CTRL_OFFSET,
  WASM_SHARED_INPUT_OFFSET,
  WASM_SHARED_MAX_PAGES,
  WASM_SHARED_POW10_OFFSET,
} from "./wasm-packer-bytes";

export { BooleanColumn, StringColumn };
export type {
  BooleanColumnChunk,
  ParallelColumnarResult,
  ParallelColumnData,
  ParallelEncodeOptions,
  ParallelInput,
  ParallelParseOptions,
  StringColumnChunk,
};

const SHARED_F64_MAX_LANES = 32;
const PARALLEL_MIN_BYTES = 2 * 1024 * 1024;
const MIN_SLICE_BYTES = 128 * 1024;
const HEAD_SAMPLE_BYTES = 64 * 1024;
const MULTILINE_QUOTE_SCAN_BYTES = 16 * 1024;
const INITIAL_PROBE_BYTES = 4096;
const BOUNDARY_PROBE_BYTES = 64 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 10_000;
const ENCODE_PARALLEL_MIN_ROWS = 20_000;
const ENCODE_PARALLEL_MIN_OBJECT_ROWS = 100_000;

interface PoolWorker {
  worker: Worker;
  busy: boolean;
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

function getDefaultWorkerCount(): number {
  const cpus =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  // Reserve headroom for the main thread / OS I/O and avoid efficiency-core stragglers on hybrid CPUs.
  const target = cpus >= 12 ? Math.floor((cpus * 3) / 4) : Math.max(1, cpus - 1);
  return Math.max(1, target);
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

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTeardown(timeoutMs: number): void {
  clearIdleTimer();
  if (pool.length === 0) {return;}
  for (let i = 0; i < pool.length; i++) {
    pool[i]!.worker.unref();
  }
  idleTimer = setTimeout(() => {
    idleTimer = null;
    void terminateWorkers();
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
    busy: false,
    sabBusy: false,
    pending: new Map(),
  };

  worker.on("message", (msg: ThreadWorkerResponse) => {
    const req = entry.pending.get(msg.id);
    if (!req) {return;}
    entry.pending.delete(msg.id);
    if (entry.pending.size === 0) {entry.busy = false;}
    if (msg.kind === "error") {
      req.reject(new Error(msg.message));
    } else {
      req.resolve(msg);
    }
  });

  worker.on("error", (err) => {
    for (const req of entry.pending.values()) {
      req.reject(err instanceof Error ? err : new Error(String(err)));
    }
    entry.pending.clear();
    entry.busy = false;
    pool = pool.filter((w) => w !== entry);
  });

  return entry;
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
  return selected;
}

function dispatchWorker<T extends ThreadWorkerResponse>(
  pw: PoolWorker,
  msg:
    | ParseSliceRequest
    | ParseSharedF64Request
    | EncodeSliceRequest
    | EncodeWriteRequest
    | EncodeDiscardRequest
    | MergeF64Request,
  transfer: Array<ArrayBuffer> = []
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pw.busy = true;
    pw.pending.set(msg.id, {
      resolve: resolve as (v: ThreadWorkerResponse) => void,
      reject,
    });
    pw.worker.postMessage(msg, transfer);
  });
}

/** Terminates all pooled `worker_threads` immediately. */
export async function terminateWorkers(): Promise<void> {
  clearIdleTimer();
  const current = pool;
  pool = [];
  await Promise.all(
    current.map((pw) => {
      for (const req of pw.pending.values()) {
        req.reject(new Error("Worker pool terminated"));
      }
      pw.pending.clear();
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

  // Find end of the first record first; only scan the sample for multiline quotes when parallelizing.
  let firstLineEnd = -1;
  let hasMultilineQuotes = false;

  const firstQuote = head.indexOf(34, bomOffset);
  if (firstQuote === -1) {
    const nl = head.indexOf(10, bomOffset);
    firstLineEnd = nl !== -1 ? nl + 1 : totalLength;
  } else {
    let inQuotes = false;
    let atFieldStart = true;
    const scanLimit = checkMultilineQuotes
      ? Math.min(head.length, MULTILINE_QUOTE_SCAN_BYTES)
      : head.length;

    for (let i = bomOffset; i < head.length; i++) {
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
    if (firstLineEnd === -1) {firstLineEnd = totalLength;}
  }
  const firstRow = (
    parseBytesJS(
      head.subarray(bomOffset, Math.min(firstLineEnd, head.length)),
      { header: false, cast: false, cellDelimiter: cellDelim, lineDelimiter: lineDelim },
      DEFAULT_DESERIALIZE
    ) as Array<Array<string>>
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
      dataStart: bomOffset,
      delimCode,
      lineDelim,
      headers: headerOpt.slice(),
      colCount: headerOpt.length,
      hasMultilineQuotes,
    };
  }
  return {
    dataStart: bomOffset,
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
    const col = slice.columns[c]!;
    return col.kind === "bool" || col.missingRows?.length === slice.rowCount;
  });
  let out: Array<unknown> = [];
  let start = 0;
  for (const slice of slices) {
    const length = slice.rowCount;
    if (!length) {continue;}
    const col = slice.columns[c]!;
    // A single packed string slice can use its decoded array as the result.
    if (!out.length && (length < totalRows || col.kind !== "str" || col.missingRows?.length === length)) {
      out.length = totalRows;
    }
    if (col.missingRows?.length === length) {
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
    if (col.missingRows && col.missingRows.length < length) {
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
  const colCount =
    names !== null
      ? names.length
      : numSlices > 0
        ? slices[0]!.columns.length
        : 0;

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
      const col = slices[s]!.columns[c]!;
      if (col.missingRows) {nullable = true;}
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
      const col = slices[s]!.columns[c]!;
      if (col.kind !== "f64" || col.missingRows || !(col.f64!.buffer instanceof SharedArrayBuffer)) {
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

/**
 * Multi-core CSV/TSV parser powered by `node:worker_threads` + WASM SIMD128.
 *
 * Automatically runs inline below 2 MB and scales across worker threads on larger
 * files or buffers when `layout: "columns"` is used.
 */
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
  const hasSkipOrLimit =
    (options?.skip !== undefined && options.skip > 0) || options?.limit !== undefined;

  // Non-columnar row-object parsing or custom cast/skip/limit runs inline via core parse()
  if (layout !== "columns" || hasCustomCast || hasSkipOrLimit) {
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
      if (totalSize === 0) {return (options?.header ?? true) ? {} : [];}
      openFd = fs.openSync(filePath, "r");
      headBytes = readFileRangeSync(openFd, 0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (input instanceof SharedArrayBuffer) {
      inputSAB = input;
      sharedBytes = new Uint8Array(input);
      totalSize = sharedBytes.length;
      if (totalSize === 0) {return (options?.header ?? true) ? {} : [];}
      headBytes = sharedBytes.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (input instanceof ArrayBuffer) {
      sharedBytes = new Uint8Array(input);
      totalSize = sharedBytes.length;
      if (totalSize === 0) {return (options?.header ?? true) ? {} : [];}
      headBytes = sharedBytes.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (input instanceof Uint8Array) {
      sharedBytes = input;
      totalSize = input.length;
      if (totalSize === 0) {return (options?.header ?? true) ? {} : [];}
      headBytes = input.subarray(0, Math.min(totalSize, HEAD_SAMPLE_BYTES));
    } else if (typeof input === "string") {
      const encoded = new TextEncoder().encode(input);
      sharedBytes = encoded;
      totalSize = encoded.length;
      if (totalSize === 0) {return (options?.header ?? true) ? {} : [];}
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
      const slice = parseBytesPackedColumnar(body, headerInfo.delimCode, headerInfo.colCount, cast, sourceIndices, estimated);
      return mergePackedSlices([slice], outNames);
    }

    const avgRowBytes = estimateAvgRowBytes(headBytes, headerInfo.dataStart, headerInfo.colCount);

    const autoWorkers = options?.workers === "auto" || options?.workers === undefined;
    const smallAuto = autoWorkers && bodySize < 24 * 1024 * 1024;
    const numericColumns = cast && (sourceIndices === null || sourceIndices.length >= 2) &&
      isFirstDataRowAllNumeric(headBytes, headerInfo.dataStart, headerInfo.delimCode, headerInfo.colCount);
    const useCaller = smallAuto || (autoWorkers && numericColumns);
    const sliceFloor = autoWorkers ? (bodySize < 32 * 1024 * 1024 ? 4 * 1024 * 1024 : 256 * 1024) : MIN_SLICE_BYTES;
    const effectiveWorkers = bodySize < minParallelBytes ? 1 : Math.min(
      maxWorkers, Math.max(2, Math.ceil(bodySize / sliceFloor))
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
        estRows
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
    const quoteFree =
      sharedBytes !== null &&
      Buffer.from(sharedBytes.buffer, sharedBytes.byteOffset, sharedBytes.byteLength).indexOf(
        34,
        prev
      ) === -1;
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
    const sharedPackerModule = getCompiledSharedPackerModule();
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

      if (
        oneToOne &&
        numericColumns &&
        maybeQuoteFree &&
        sharedProjectionOk &&
        sharedPackerModule !== null &&
        typeof SharedArrayBuffer !== "undefined" &&
        slices.length >= 2 &&
        slices.length <= SHARED_F64_MAX_LANES &&
        headerInfo.colCount >= 2 &&
        headerInfo.colCount <= WASM_PACK_MAX_COLS
      ) {
        const outColCount = sourceIndices !== null ? sourceIndices.length : headerInfo.colCount;
        const baseStart = slices[0]![0];
        const totalSpanLen = slices.at(-1)![1] - baseStart;
        const inputBase = WASM_SHARED_INPUT_OFFSET;
        // Leave >= 16 zero bytes after inputEnd (EOF sentinel) and align outputBase to 64 B.
        const outputBase = (inputBase + totalSpanLen + 16 + 63) & ~63;
        const estRows = Math.ceil((totalSpanLen / avgRowBytes) * 1.05) + 256;
        const initBytes = outputBase + outColCount * estRows * 8;
        const initPages = Math.ceil(initBytes / 65_536);
        const maxPossibleRows = Math.ceil(totalSpanLen / (2 * headerInfo.colCount)) + 4096;
        const maxBytes = outputBase + outColCount * maxPossibleRows * 8;
        const maxPages = Math.min(
          WASM_SHARED_MAX_PAGES,
          Math.max(initPages, Math.ceil(maxBytes / 65_536))
        );

        let sharedMem: WebAssembly.Memory | null = null;
        if (initPages <= WASM_SHARED_MAX_PAGES) {
          try {
            sharedMem = new WebAssembly.Memory({
              initial: initPages,
              maximum: maxPages,
              shared: true,
            });
          } catch {
            sharedMem = null;
          }
        }

        if (sharedMem !== null) {
          new Float64Array(sharedMem.buffer, WASM_SHARED_POW10_OFFSET, POW10_F64.length).set(
            POW10_F64
          );
          const ctrl = new Int32Array(
            sharedMem.buffer,
            WASM_SHARED_CTRL_OFFSET,
            SHARED_CTRL_LEN
          );
          ctrl[SHARED_CTRL_PHASE1_DONE] = 0;
          ctrl[SHARED_CTRL_PHASE1_GO] = 0;
          ctrl[SHARED_CTRL_TOTAL_ROWS] = 0;
          ctrl[SHARED_CTRL_OUTPUT_BASE] = outputBase;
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
              laneIdx: idx,
              delimCode: headerInfo.delimCode,
              colCount: headerInfo.colCount,
              cast,
              sourceIndices,
              hasProjection,
              estimatedRows: estimatedSliceRows(idx),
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

          let localLane: SharedF64LaneResult | undefined;
          let remoteRes: Array<ParseSliceResponse | ParseDirectResponse>;
          try {
            if (callerTakesSlice) {
              localLane = runSharedF64Lane({
                sharedMem,
                laneIdx: workerSliceCount,
                delimCode: headerInfo.delimCode,
                colCount: headerInfo.colCount,
                cast,
                sourceIndices,
                hasProjection,
                estimatedRows: estimatedSliceRows(workerSliceCount),
                filePath: filePath ?? undefined,
                openFd,
                fileStart: filePath !== null ? slices[workerSliceCount]![0] : undefined,
                inputSab: inputSAB ?? undefined,
                inputSabStart: inputSAB !== null ? slices[workerSliceCount]![0] : undefined,
              });
              if (openFd !== null) {
                fs.closeSync(openFd);
                openFd = null;
              }
            }
            remoteRes = await Promise.all(parsePromises);
          } catch (error) {
            await Promise.allSettled(parsePromises);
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
              outCols[c] = new Float64Array(
                sharedMem.buffer,
                outputBase + c * totalRows * 8,
                totalRows
              );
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

          // Fallback if any slice demoted a column, had blank lines/quotes, or ragged rows.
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
                  f64: new Float64Array(
                    sharedMem.buffer,
                    outputBase + (c * totalRows + rowStart) * 8,
                    rc
                  ),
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
                  f64: new Float64Array(
                    sharedMem.buffer,
                    outputBase + (c * totalRows + rowStart) * 8,
                    rc
                  ),
                };
              }
              fallbackSlices.push({ rowCount: rc, columns: cols });
            } else {
              fallbackSlices.push(localLane!.slice);
            }
          }
          return mergePackedSlices(fallbackSlices, outNames);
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
              estimatedSliceRows(workerSliceCount)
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
      const outColCount = outNames !== null ? outNames.length : groups[0]?.columns.length ?? 0;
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
      scheduleIdleTeardown(idleMs);
    }
  } finally {
    if (openFd !== null) {
      fs.closeSync(openFd);
    }
  }
}

function dispatchEncodeSlice<T extends ThreadWorkerResponse>(
  pw: PoolWorker,
  data: CSVEncodeInput,
  layout: ReturnType<typeof extractColumnarLayout> | null,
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

function prepareEncodePlan(data: CSVEncodeInput, options?: ParallelEncodeOptions) {
  const maxWorkers = resolveWorkerCount(options?.workers);
  const hasFnCast = Array.isArray(options?.cast);
  if (maxWorkers <= 1 || hasFnCast) {return null;}

  const isCol = isColumnarInput(data);
  const resolved = resolveEncodeOptions(data, options);
  const layout = isCol ? extractColumnarLayout(data, resolved.header) : null;
  const totalRows = layout !== null ? layout.rowCount : Array.isArray(data) ? data.length : 0;
  const minRows = layout !== null ? ENCODE_PARALLEL_MIN_ROWS : ENCODE_PARALLEL_MIN_OBJECT_ROWS;
  if (totalRows < minRows) {return null;}

  const rowsPerWorker = layout !== null ? 10_000 : 25_000;
  const workerCount = Math.min(maxWorkers, Math.max(1, Math.floor(totalRows / rowsPerWorker)));
  if (workerCount <= 1) {return null;}

  const coreOpts: CSVOptions = {
    header: resolved.header,
    cast: options?.cast,
    delimiter: resolved.cellDelimiter,
    newline: resolved.lineDelimiter,
  };
  return { resolved, layout, totalRows, workerCount, coreOpts };
}

/**
 * Encodes tabular or columnar data to UTF-8 `Uint8Array` chunks in parallel across worker threads.
 */
async function* streamBytes(
  data: CSVEncodeInput,
  options?: ParallelEncodeOptions
): AsyncIterableIterator<Uint8Array> {
  throwIfAborted(options?.signal);
  const plan = prepareEncodePlan(data, options);
  if (plan === null) {
    const out = coreBytes(data, options);
    if (out.byteLength > 0) {yield out;}
    return;
  }

  const { resolved, layout, totalRows, workerCount, coreOpts } = plan;
  const workers = getPool(workerCount);
  const idleMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const nlBytes = new TextEncoder().encode(resolved.lineDelimiter);

  try {
    const promises: Array<Promise<EncodeSliceResponse>> = [];
    for (let w = 0; w < workerCount; w++) {
      const start = Math.floor((totalRows * w) / workerCount);
      const end = Math.floor((totalRows * (w + 1)) / workerCount);
      if (end <= start) {continue;}
      promises.push(
        dispatchEncodeSlice<EncodeSliceResponse>(
          workers[w]!,
          data,
          layout,
          start,
          end,
          w === 0,
          coreOpts,
          {}
        ).promise
      );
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
  } finally {
    scheduleIdleTeardown(idleMs);
  }
}

/** Encodes tabular or columnar data to a single UTF-8 `Uint8Array` using worker threads for large inputs. */
export async function bytes(
  data: CSVEncodeInput,
  options?: ParallelEncodeOptions
): Promise<Uint8Array> {
  throwIfAborted(options?.signal);
  const plan = prepareEncodePlan(data, options);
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

  const { resolved, layout, totalRows, workerCount, coreOpts } = plan;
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
    // Phase 1: each worker encodes its slice into worker-local memory and reports byteLength.
    for (let w = 0; w < workerCount; w++) {
      const start = Math.floor((totalRows * w) / workerCount);
      const end = Math.floor((totalRows * (w + 1)) / workerCount);
      if (end <= start) {continue;}
      const pw = workers[w]!;
      const { reqId, promise } = dispatchEncodeSlice<EncodePreparedResponse>(
        pw,
        data,
        layout,
        start,
        end,
        w === 0,
        coreOpts,
        { stash: true }
      );
      tasks.push({ pw, reqId, promise });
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

    // Phase 2: allocate one shared output buffer and have every worker write its disjoint slice in parallel.
    const outSab = new SharedArrayBuffer(totalBytes);
    written = true;
    await Promise.all(
      tasks.map((t, i) =>
        dispatchWorker<EncodeWriteResponse>(t.pw, {
          id: nextReqId++,
          kind: "encode-write",
          prepId: t.reqId,
          outSab,
          offset: offsets[i]!,
          nlBytes: i > 0 && nlBytes.byteLength > 0 ? nlBytes : undefined,
        })
      )
    );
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
    scheduleIdleTeardown(idleMs);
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

  const { resolved, layout, totalRows, workerCount, coreOpts } = plan;
  const workers = getPool(workerCount);
  const idleMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  try {
    const promises: Array<Promise<EncodeStringResponse>> = [];
    for (let w = 0; w < workerCount; w++) {
      const start = Math.floor((totalRows * w) / workerCount);
      const end = Math.floor((totalRows * (w + 1)) / workerCount);
      if (end <= start) {continue;}
      promises.push(
        dispatchEncodeSlice<EncodeStringResponse>(
          workers[w]!,
          data,
          layout,
          start,
          end,
          w === 0,
          coreOpts,
          { asString: true }
        ).promise
      );
    }

    const parts = await Promise.all(promises);
    throwIfAborted(options?.signal);
    const out = new Array<string>(parts.length);
    for (let i = 0; i < parts.length; i++) {
      out[i] = parts[i]!.text;
    }
    return out.join(resolved.lineDelimiter);
  } finally {
    scheduleIdleTeardown(idleMs);
  }
}

export const stream = {
  bytes: streamBytes,
};
