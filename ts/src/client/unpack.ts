import type { PackedRows, SpanBatch } from "./worker";

// Keep span sentinel constants identical to ./client-worker without importing runtime worker code into client.mjs.
const SPAN_DICT = 0x3f_fb;
const SPAN_FALSE = 0x3f_fc;
const SPAN_TRUE = 0x3f_fd;
const SPAN_NUM = 0x3f_fe;
const SPAN_OTHER_LEN = 0x3f_ff;

const UNPACK_MAX_COLS = 256;
const UNPACK_TILE_COLS = 32;

type Batch = PackedRows | SpanBatch;
type BatchReader = (batch: Batch, target?: Array<unknown>) => Array<unknown>;
type BatchCallback = (batch: Batch, cb: (row: unknown, idx: number) => void, idx: number) => number;

function buildCellDecode(
  c: number, spans: boolean, masks: SpanMaskState, vector: string, reads: Array<string>
): string {
  const cell = `v${c}`;
  reads.push(`const ${cell} = ${vector}[i+${c}];`);
  if (!spans) {
    // Only text cells advance the UTF-16 offset in a length-packed batch.
    const value = `text.slice(offset, offset += ${cell})`;
    return masks.otherMask ? `(${cell} === 65535 ? other[next++] : ${value})` : value;
  }
  const start = `a${c}`;
  reads.push(`const ${start} = ${cell} >>> 14;`);
  const slice = `text.slice(${start}, ${start} + (${cell} & ${SPAN_OTHER_LEN}))`;
  const bit = 1 << (c < 31 ? c : 31);
  const booleans = (masks.boolMask & bit) !== 0;
  const textVal = c < 32 && (masks.dictMask & (1 << c)) !== 0
    ? `((${cell} & ${SPAN_OTHER_LEN}) === ${SPAN_DICT} ? dict[${start}] : ${slice})`
    : slice;
  let value = booleans ? `${cell} === ${SPAN_TRUE}` : textVal;
  if (masks.otherMask & bit) {value = `(${cell} === ${SPAN_OTHER_LEN} ? other[next++] : ${value})`;}
  if (masks.numMask & bit) {value = `(${cell} === ${SPAN_NUM} ? nums[numNext++] : ${value})`;}
  if (booleans) {value = `((${cell} & ${SPAN_OTHER_LEN}) < ${SPAN_FALSE} ? ${textVal} : ${value})`;}
  return value;
}

function compileBatchReader(
  width: number, spans: boolean, masks: SpanMaskState, headers: ReadonlyArray<string> | undefined, callback: boolean
) {
  const vector = spans ? "spans" : "lengths";
  if (width <= UNPACK_TILE_COLS) {
    const reads: Array<string> = [];
    const values: Array<string> = [];
    for (let c = 0; c < width; c++) {
      const value = buildCellDecode(c, spans, masks, vector, reads);
      values.push(headers ? `${JSON.stringify(headers[c])}: ${value}` : value);
    }
    const row = headers ? `{${values.join(",")}}` : `[${values.join(",")}]`;
    return new Function("batch", callback ? "cb" : "target", "idx", `
      const {text, other, ${spans ? "spans, nums, dict" : "lengths"}} = batch;
      const count = ${vector}.length / ${width};
      ${callback ? "" : "const base = target ? target.length : 0, out = target ?? new Array(count);"}
      let offset = 0, next = 0, numNext = 0;
      for (let r = 0, i = 0; r < count; r++, i += ${width}) {
        ${reads.join("\n")}
        ${callback ? `cb(${row}, idx++);` : `out[base + r] = ${row};`}
      }
      return ${callback ? "idx" : "out"};
    `);
  }

  // Tile > 32 columns into 32-column segment writers so V8 compiles wide schemas without bytecode bloat.
  const segFns: Array<unknown> = [];
  const segNames: Array<string> = [];
  for (let segStart = 0, sIdx = 0; segStart < width; segStart += UNPACK_TILE_COLS, sIdx++) {
    const segEnd = Math.min(width, segStart + UNPACK_TILE_COLS);
    const reads: Array<string> = [];
    const writes: Array<string> = [];
    for (let c = segStart; c < segEnd; c++) {
      const value = buildCellDecode(c, spans, masks, vector, reads);
      writes.push(`row[${headers ? JSON.stringify(headers[c]) : c}] = ${value};`);
    }
    const init = spans
      ? "let next = cur[1], numNext = cur[2];"
      : "let offset = cur[0], next = cur[1];";
    const save = spans
      ? "cur[1] = next; cur[2] = numNext;"
      : "cur[0] = offset; cur[1] = next;";
    const params = spans
      ? ["row", "i", "cur", "text", "other", "spans", "nums", "dict"]
      : ["row", "i", "cur", "text", "other", "lengths"];
    segFns.push(new Function(...params, `${init}\n${reads.join("\n")}\n${writes.join("\n")}\n${save}`));
    segNames.push(`s${sIdx}`);
  }
  const segArgs = spans
    ? "row, i, cur, text, other, spans, nums, dict"
    : "row, i, cur, text, other, lengths";
  const calls = segNames.map(name => `${name}(${segArgs});`).join("\n");
  const factory = new Function(...segNames, `
    return function(batch, ${callback ? "cb" : "target"}, idx) {
      const {text, other, ${spans ? "spans, nums, dict" : "lengths"}} = batch;
      const count = ${vector}.length / ${width};
      ${callback ? "" : "const base = target ? target.length : 0, out = target ?? new Array(count);"}
      const cur = [0, 0, 0];
      for (let r = 0, i = 0; r < count; r++, i += ${width}) {
        const row = ${headers ? "{}" : `new Array(${width})`};
        ${calls}
        ${callback ? "cb(row, idx++);" : "out[base + r] = row;"}
      }
      return ${callback ? "idx" : "out"};
    };
  `) as (...args: Array<unknown>) => BatchReader | BatchCallback;
  return factory(...segFns);
}

function batchReaderCache<B extends BatchReader | BatchCallback>(callback: boolean, spans: boolean) {
  const readers = new Map<string, B | null>();
  const byHeaders = new WeakMap<ReadonlyArray<string>, Map<string, B | null>>();
  return (width: number, masks: SpanMaskState, headers?: ReadonlyArray<string>): B | null => {
    if (width > UNPACK_MAX_COLS || (headers && (headers.length !== width || headers.includes("__proto__")))) {return null;}
    const shape = `${width}|${masks.otherMask}|${masks.numMask}|${masks.boolMask}|${masks.dictMask}`;
    let local: Map<string, B | null> | undefined;
    if (headers) {
      local = byHeaders.get(headers);
      if (!local) {byHeaders.set(headers, local = new Map<string, B | null>());}
      const cached = local.get(shape);
      if (cached !== undefined) {return cached;}
    }
    const key = headers ? shape + JSON.stringify(headers) : shape;
    let reader = readers.get(key);
    if (reader === undefined) {
      try {
        reader = compileBatchReader(width, spans, masks, headers, callback) as B;
      } catch {
        reader = null; // CSP can disallow compilation.
      }
      if (readers.size >= 64) {readers.delete(readers.keys().next().value!);}
      readers.set(key, reader);
    }
    local?.set(shape, reader);
    return reader;
  };
}

const spanReader = /* @__PURE__ */ batchReaderCache<BatchReader>(false, true);
const packedReader = /* @__PURE__ */ batchReaderCache<BatchReader>(false, false);
const spanCallback = /* @__PURE__ */ batchReaderCache<BatchCallback>(true, true);
const packedCallback = /* @__PURE__ */ batchReaderCache<BatchCallback>(true, false);

export interface SpanMaskState {
  otherMask: number;
  numMask: number;
  boolMask: number;
  dictMask: number;
}

function resolveSpanMasks(
  batch: SpanBatch,
  maskState?: SpanMaskState
): SpanMaskState {
  const otherMask = batch.otherMask ?? (batch.other.length ? -1 : 0);
  const numMask = batch.numMask ?? (batch.nums ? -1 : 0);
  const boolMask = batch.boolMask ?? 0;
  const dictMask = batch.dictMask ?? 0;
  if (!maskState) {return { otherMask, numMask, boolMask, dictMask };}
  maskState.otherMask |= otherMask;
  if (numMask) {maskState.numMask |= numMask;}
  if (boolMask) {maskState.boolMask |= boolMask;}
  if (dictMask) {maskState.dictMask |= dictMask;}
  return maskState;
}

function selectReader<B extends BatchReader | BatchCallback>(
  batch: Batch, headers: ReadonlyArray<string> | undefined, masks: SpanMaskState | undefined,
  spans: (width: number, masks: SpanMaskState, headers?: ReadonlyArray<string>) => B | null,
  lengths: typeof spans
): B | null {
  return "spans" in batch
    ? spans(batch.width, resolveSpanMasks(batch, masks), headers)
    : lengths(batch.width, { otherMask: Number(batch.other.length > 0), numMask: 0, boolMask: 0, dictMask: 0 }, headers);
}

function decodeFallback<T>(
  batch: Batch, buildRow: ((values: Array<unknown>) => unknown) | undefined, onRow: (row: T, index: number) => void, idx: number
): number {
  const { text, other, width } = batch;
  const spans = "spans" in batch;
  const vector = spans ? batch.spans : batch.lengths;
  const count = vector.length / width;
  const scratch = buildRow ? new Array<unknown>(width) : undefined;
  let index = 0, offset = 0, num = 0, next = 0;
  for (let r = 0; r < count; r++) {
    const row = scratch ?? new Array<unknown>(width);
    for (let c = 0; c < width; c++) {
      const value = vector[index++]!;
      if (!spans) {
        row[c] = value === 65_535 ? other[next++] : text.slice(offset, offset += value);
      } else if (value === SPAN_NUM) {row[c] = batch.nums![num++];}
      else if (value === SPAN_OTHER_LEN) {row[c] = other[next++];}
      else if (value === SPAN_TRUE || value === SPAN_FALSE) {row[c] = value === SPAN_TRUE;}
      else if ((value & SPAN_OTHER_LEN) === SPAN_DICT) {row[c] = batch.dict![value >>> 14];}
      else {
        const start = value >>> 14;
        row[c] = text.slice(start, start + (value & SPAN_OTHER_LEN));
      }
    }
    onRow((buildRow ? buildRow(row) : row) as T, idx++);
  }
  return idx;
}

export function materializeBatch<T>(
  batch: Array<T> | PackedRows | SpanBatch,
  buildRow?: (values: Array<unknown>) => unknown,
  headers?: ReadonlyArray<string>,
  maskState?: SpanMaskState,
  target?: Array<T>
): Array<T> {
  if (Array.isArray(batch)) {
    if (!buildRow && !target) {return batch;}
    const out = target ?? batch;
    const base = target?.length ?? 0;
    for (let i = 0; i < batch.length; i++) {
      out[base + i] = buildRow ? buildRow(batch[i] as Array<unknown>) as T : batch[i]!;
    }
    return out;
  }

  const reader = selectReader(batch, headers, maskState, spanReader, packedReader);
  if (reader) {return reader(batch, target) as Array<T>;}
  const size = "spans" in batch ? batch.spans.length : batch.lengths.length;
  const out = target ?? new Array<T>(size / batch.width);
  decodeFallback<T>(batch, buildRow, (row, i) => { out[i] = row; }, target?.length ?? 0);
  return out;
}

export function emitBatchWithCallback<T>(
  batch: Array<T> | PackedRows | SpanBatch,
  cb: (row: T, idx: number) => void,
  startIdx: number,
  buildRow?: (values: Array<unknown>) => unknown,
  headers?: ReadonlyArray<string>,
  maskState?: SpanMaskState
): number {
  let idx = startIdx;
  if (Array.isArray(batch)) {
    if (buildRow) {
      for (let j = 0; j < batch.length; j++) {cb(buildRow(batch[j] as Array<unknown>) as T, idx++);}
    } else {
      for (let j = 0; j < batch.length; j++) {cb(batch[j]!, idx++);}
    }
    return idx;
  }
  const runner = selectReader(batch, headers, maskState, spanCallback, packedCallback);
  return runner ? runner(batch, cb as (r: unknown, i: number) => void, idx) : decodeFallback<T>(batch, buildRow, cb, idx);
}
