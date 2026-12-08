import { ColumnarCollector, createColumnProjection, createProjectedObjectRowBuilder } from './analytics';
import type { ColumnProjection } from './analytics';
import { CAST_LEAD, COL_BOOL, COL_NUM, POW10_F64, castUnquotedBytes, compileParseCasts, inferValueKind, mergeColumnKind, parseBooleanFromBytes, parseNumberFromBytes } from './cast';
import type { CompiledParseCastFn } from './cast';
import {
  createObjectRowBuilder,
  createWASMCanonicalCastChunkReader,
  createWASMCanonicalRawChunkReader,
  createWASMColumnarChunkReader,
  createWASMProjectedRowChunkReader,
  createWASMQuotedCastChunkReader,
  createWASMQuotedRawChunkReader,
  createWASMUnquotedCastChunkReader,
  createWASMUnquotedRawChunkReader,
  findNextQuoteEvent,
} from './row-builder';
import type { CompiledWASMColumnarReader, CompiledWASMRowChunkReader, ObjectRowBuilder, WASMUnquotedRawChunkReader } from './row-builder';
import { parseString, parseStringRows } from "./string";
import { skipRowsBytes as skipRowsBytesJS, skipRowsString as skipRowsStringJS } from './skip';
import type { SkipState } from './skip';
import type { CSVCell, CSVColumnData, CSVColumnarResult, CSVDeserializeMap, ResolvedParseOptions } from "../types";
import { WASM_CHUNK_SIZE, WASM_CROSSOVER_BYTES, WASM_INPUT_OFFSET, getWASMSIMDScanner, isWASMSIMDKnownUnavailable } from './wasm-simd';
import type { WASMSIMDScanner } from './wasm-simd';
import { WASM_COL_MAP_OFFSET, WASM_POW10_OFFSET, WASM_SCRATCH_OFFSET } from './wasm-simd-bytes';

const UTF8_DECODER = /* @__PURE__ */ new TextDecoder("utf-8");
const ASCII_DECODER = /* @__PURE__ */ new TextDecoder("ascii");
const LATIN1_DECODER = /* @__PURE__ */ new TextDecoder("latin1");
const HAS_NODE_BUFFER = typeof Buffer !== "undefined";
const USE_SUBSTRING = (globalThis as Record<string, unknown>).Bun !== undefined;
const SAMPLE_ROWS = 10;
const CALLBACK_BLOCK_SIZE = USE_SUBSTRING ? 32_640 : 65_472; // 64B-aligned; <32 KiB on JSC, <128 KiB LOH on V8
const WASM_NUM_F64_CAP = (24 * 65_536 - WASM_SCRATCH_OFFSET) >>> 3;

let cachedNumF64Buf: ArrayBuffer | null = null;
let cachedNumF64: Float64Array | null = null;

function getScannerNumF64(scanner: WASMSIMDScanner): Float64Array {
  const buf = scanner.memory.buffer;
  if (cachedNumF64Buf !== buf || cachedNumF64 === null) {
    cachedNumF64Buf = buf;
    cachedNumF64 = new Float64Array(buf, WASM_SCRATCH_OFFSET, WASM_NUM_F64_CAP);
  }
  return cachedNumF64;
}

function ensureScannerPow10(scanner: WASMSIMDScanner): void {
  const idx = WASM_POW10_OFFSET >>> 3;
  if (scanner.memoryF64[idx] !== 1) {
    scanner.memoryF64.set(POW10_F64, idx);
  }
}

function fallbackWASMNumCell(
  bytes: Uint8Array,
  chunkStr: string | null,
  chunkStart: number,
  tapeU32: Uint32Array,
  k: number,
  colIdx: number,
  p0: number
): string | number | boolean | undefined {
  const st = colIdx === 0 ? p0 : (tapeU32[k + colIdx - 1]! >>> 2) + 1;
  const en = tapeU32[k + colIdx]! >>> 2;
  if (st === en) {return "";}
  const absStart = chunkStart + st;
  const absEnd = chunkStart + en;
  const num = parseNumberFromBytes(bytes, absStart, absEnd);
  if (num !== undefined) {return num;}
  const b = parseBooleanFromBytes(bytes, absStart, absEnd);
  if (b !== undefined) {return b;}
  if (chunkStr === null) {return undefined;}
  return sliceStr(chunkStr, st, en);
}

function allocBytes(size: number): Uint8Array {
  return HAS_NODE_BUFFER ? Buffer.allocUnsafe(size) : new Uint8Array(size);
}

function asBufferView(bytes: Uint8Array): Uint8Array {
  return HAS_NODE_BUFFER && !USE_SUBSTRING && !Buffer.isBuffer(bytes)
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : bytes;
}

function copyIntoWASM(memoryU8: Uint8Array, bytes: Uint8Array, start: number, end: number): void {
  if (HAS_NODE_BUFFER && Buffer.isBuffer(bytes)) {
    (bytes).copy(memoryU8, WASM_INPUT_OFFSET, start, end);
  } else {
    memoryU8.set(bytes.subarray(start, end), WASM_INPUT_OFFSET);
  }
}

function decodeASCIIChunk(bytes: Uint8Array, chunkStart: number, chunkEnd: number): string {
  if (chunkStart >= chunkEnd) {return "";}
  if (HAS_NODE_BUFFER) {
    if (Buffer.isBuffer(bytes)) {
      return (bytes).toString("latin1", chunkStart, chunkEnd);
    }
    return Buffer.from(bytes.buffer, bytes.byteOffset + chunkStart, chunkEnd - chunkStart).toString("latin1");
  }
  return ASCII_DECODER.decode(bytes.subarray(chunkStart, chunkEnd));
}

function sliceStr(s: string, start: number, end: number): string {
  // oxlint-disable-next-line unicorn/prefer-string-slice -- JSC substring is faster than slice on Bun
  return USE_SUBSTRING ? s.substring(start, end) : s.slice(start, end);
}

function isRangeASCII(nonAsciiMap: Uint8Array, localStart: number, localEnd: number): boolean {
  if (localStart >= localEnd) {return true;}
  const last = localEnd - 1;
  const b0 = localStart >>> 6;
  const b1 = last >>> 6;
  const l0 = (localStart >>> 4) & 3;
  const l1 = (last >>> 4) & 3;
  if (b0 === b1) {return (nonAsciiMap[b0]! & ((2 << l1) - (1 << l0))) === 0;}
  if ((nonAsciiMap[b0]! & (0xf << l0)) !== 0) {return false;}
  for (let b = b0 + 1; b < b1; b++) {
    if (nonAsciiMap[b] !== 0) {return false;}
  }
  return (nonAsciiMap[b1]! & ((2 << l1) - 1)) === 0;
}

// A marked SIMD block can contain several ASCII fields beside one UTF-8 field.
// Checking the short field costs less than constructing a separate decoded string.
function isShortASCIIField(bytes: Uint8Array, start: number, end: number): boolean {
  if (end - start > 64) {return false;}
  for (let i = start; i < end; i++) {
    if (bytes[i]! >= 128) {return false;}
  }
  return true;
}

function stripBOMBytes(bytes: Uint8Array): Uint8Array {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return bytes.subarray(3);
  }
  return bytes;
}

function isBlankBytes(bytes: Uint8Array): boolean {
  for (let i = 0, len = bytes.length; i < len; i++) {
    if (bytes[i]! > 32) {return false;}
  }
  return true;
}

function decodeUTF8(bytes: Uint8Array, start: number, end: number): string {
  if (start >= end) {return "";}
  return UTF8_DECODER.decode(bytes.subarray(start, end));
}

function decodeBufferUTF8(bytes: Uint8Array, start: number, end: number): string {
  // Match TextDecoder's BOM handling even when a quoted cell begins with a BOM.
  if (end - start >= 3 && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf) {
    start += 3;
  }
  return (bytes as Buffer).toString("utf8", start, end);
}

function decodeCellUTF8(bytes: Uint8Array, chunkStr: string, chunkStart: number, st: number, en: number): string {
  const absStart = chunkStart + st;
  const absEnd = chunkStart + en;
  if (isShortASCIIField(bytes, absStart, absEnd)) {return sliceStr(chunkStr, st, en);}
  return HAS_NODE_BUFFER && Buffer.isBuffer(bytes) ? decodeBufferUTF8(bytes, absStart, absEnd) : decodeUTF8(bytes, absStart, absEnd);
}

function decodeQuotedBytes(
  bytes: Uint8Array,
  start: number,
  end: number,
  hasEscaped: boolean,
  decoder: (b: Uint8Array, s: number, e: number) => string
): string {
  const str = decoder(bytes, start, end);
  return hasEscaped ? str.replaceAll('""', '"') : str;
}

let unescapeScratch: Uint8Array | null = null;

function unescapeBytes(bytes: Uint8Array, start: number, end: number, utf8: boolean): string {
  const maxLen = end - start;
  if (maxLen <= 0) {return "";}
  if (unescapeScratch === null || unescapeScratch.length < maxLen) {
    unescapeScratch = allocBytes(Math.max(65_536, maxLen));
  }
  const buf = unescapeScratch;
  let out = 0;
  let p = start;
  if (maxLen >= 16) {
    const limit = end - 4;
    while (p <= limit) {
      const b0 = bytes[p]!;
      const b1 = bytes[p + 1]!;
      const b2 = bytes[p + 2]!;
      const b3 = bytes[p + 3]!;
      if (b0 !== 34 && b1 !== 34 && b2 !== 34 && b3 !== 34) {
        buf[out] = b0;
        buf[out + 1] = b1;
        buf[out + 2] = b2;
        buf[out + 3] = b3;
        out += 4;
        p += 4;
        continue;
      }
      buf[out++] = b0;
      p++;
      if (b0 === 34 && b1 === 34) {p++;}
    }
  }
  for (; p < end; p++) {
    const c = bytes[p]!;
    buf[out++] = c;
    if (c === 34 && p + 1 < end && bytes[p + 1] === 34) {p++;}
  }
  if (utf8) {return HAS_NODE_BUFFER ? decodeBufferUTF8(buf, 0, out) : UTF8_DECODER.decode(buf.subarray(0, out));}
  return HAS_NODE_BUFFER ? (buf as Buffer).toString("latin1", 0, out) : ASCII_DECODER.decode(buf.subarray(0, out));
}

const unescapeASCIIBytes = (b: Uint8Array, s: number, e: number): string => unescapeBytes(b, s, e, false);
const unescapeUTF8Bytes = (b: Uint8Array, s: number, e: number): string => unescapeBytes(b, s, e, true);

function recordSampledRowKinds(
  prevKinds: Int32Array | null,
  row: ReadonlyArray<unknown>,
  count: number,
  sampleCount: number
): Int32Array | null {
  // Skip row 0 in headerless array mode so an unparsed header row never taints numeric columns.
  if (sampleCount < 0) {return prevKinds;}
  let kinds = prevKinds;
  if (kinds === null || kinds.length < count) {
    const next = new Int32Array(count);
    if (kinds !== null) {next.set(kinds);}
    kinds = next;
  }
  for (let i = 0; i < count; i++) {
    kinds[i] = mergeColumnKind(kinds[i]!, inferValueKind(row[i] as CSVCell));
  }
  return kinds;
}

function castLeadCellBytes(
  bytes: Uint8Array,
  chunkStr: string,
  chunkStart: number,
  localStart: number,
  localEnd: number
): unknown {
  const absStart = chunkStart + localStart;
  const absEnd = chunkStart + localEnd;
  const ch = bytes[absStart]!;
  if (ch === 116 || ch === 102) {
    const b =
      (ch === 116 && absEnd - absStart === 4) || (ch === 102 && absEnd - absStart === 5)
        ? parseBooleanFromBytes(bytes, absStart, absEnd)
        : undefined;
    return b !== undefined ? b : sliceStr(chunkStr, localStart, localEnd);
  }
  const last = bytes[absEnd - 1]!;
  if ((last < 48 || last > 57) && last !== 46) {
    return sliceStr(chunkStr, localStart, localEnd);
  }
  const num = parseNumberFromBytes(bytes, absStart, absEnd);
  return num !== undefined ? num : sliceStr(chunkStr, localStart, localEnd);
}

function castLeadCellBytesUTF8(
  bytes: Uint8Array,
  chunkStr: string,
  chunkStart: number,
  localStart: number,
  localEnd: number,
  nonAsciiMap?: Uint8Array,
  decodeCell?: (b: Uint8Array, s: string, cs: number, st: number, en: number) => string
): unknown {
  const absStart = chunkStart + localStart;
  const absEnd = chunkStart + localEnd;
  const ch = bytes[absStart]!;
  if (ch === 116 || ch === 102) {
    const b =
      (ch === 116 && absEnd - absStart === 4) || (ch === 102 && absEnd - absStart === 5)
        ? parseBooleanFromBytes(bytes, absStart, absEnd)
        : undefined;
    if (b !== undefined) {return b;}
  } else {
    const last = bytes[absEnd - 1]!;
    if ((last >= 48 && last <= 57) || last === 46) {
      const num = parseNumberFromBytes(bytes, absStart, absEnd);
      if (num !== undefined) {return num;}
    }
  }
  return nonAsciiMap !== undefined && isRangeASCII(nonAsciiMap, localStart, localEnd)
    ? sliceStr(chunkStr, localStart, localEnd)
    : decodeCell!(bytes, chunkStr, chunkStart, localStart, localEnd);
}

function growF64Column(fc: Array<Float64Array | null>, j: number, need: number): Float64Array {
  const old = fc[j]!;
  let nc = old.length || 1024;
  while (nc < need) {nc *= 2;}
  const g = new Float64Array(nc);
  g.set(old);
  fc[j] = g;
  return g;
}

function growArrColumn(ac: Array<Array<unknown> | null>, j: number, need: number): Array<unknown> {
  const arr = ac[j]!;
  let nc = arr.length || 1024;
  while (nc < need) {nc *= 2;}
  arr.length = nc;
  return arr;
}

function tryCastBytesByKind(
  bytes: Uint8Array,
  start: number,
  end: number,
  colKind: number
): number | boolean | undefined {
  if (colKind === COL_NUM) {
    const num = parseNumberFromBytes(bytes, start, end);
    if (num !== undefined) {return num;}
    return parseBooleanFromBytes(bytes, start, end);
  }
  if (colKind === COL_BOOL) {
    const b = parseBooleanFromBytes(bytes, start, end);
    if (b !== undefined) {return b;}
    return parseNumberFromBytes(bytes, start, end);
  }
  const lead = CAST_LEAD[bytes[start]!]!;
  if (lead === 1) {
    const last = bytes[end - 1]!;
    if ((last < 48 || last > 57) && last !== 46) {return undefined;}
    return parseNumberFromBytes(bytes, start, end);
  }
  if (lead === 2) {return parseBooleanFromBytes(bytes, start, end);}
  return undefined;
}

const STATE_CELL_START = 0;
const STATE_IN_QUOTE = 1;
const STATE_AFTER_QUOTE = 2;
const STATIC_READER_PROMOTE_ROWS = 1000;

interface WASMParseState {
  scanner: WASMSIMDScanner;
  bytes: Uint8Array;
  totalLen: number;
  tapeU32: Uint32Array;
  nonAsciiMap: Uint8Array;
  out: Array<unknown> | null;
  callback: ((row: unknown, index: number) => void) | undefined;
  headers: Array<string> | null;
  needHeader: boolean;
  rowBuilder: ObjectRowBuilder | null;
  wasmRawReader: WASMUnquotedRawChunkReader | null | undefined;
  // Lazy reader slots are undefined until compilation and null if unavailable.
  wasmCanonicalRawReader: WASMUnquotedRawChunkReader | null | undefined;
  wasmCanonicalCastReader: CompiledWASMRowChunkReader | null | undefined;
  wasmCanonicalUtf8RawReader: WASMUnquotedRawChunkReader | null | undefined;
  wasmCanonicalUtf8CastReader: CompiledWASMRowChunkReader | null | undefined;
  disableCanonical: boolean;
  wasmQuotedRawReader: WASMUnquotedRawChunkReader | null | undefined;
  wasmQuotedCastReader: CompiledWASMRowChunkReader | null | undefined;
  wasmUtf8RawReader: WASMUnquotedRawChunkReader | null | undefined;
  wasmUtf8CastReader: CompiledWASMRowChunkReader | null | undefined;
  wasmProjRowReaders: Array<CompiledWASMRowChunkReader | null> | null;
  wasmCastReader: CompiledWASMRowChunkReader | null | undefined;
  batchCursor: Array<number> | Int32Array;
  headerLen: number;
  expectedCols: number;
  activeRow: Array<unknown>;
  col: number;
  rowIndex: number;
  colKinds: Int32Array | null;
  sampleCount: number;
  state: number;
  cellStart: number;
  contentStart: number;
  contentEnd: number;
  tailStart: number;
  hasEscaped: boolean;
  skipPos: number;
  requestedColumns: ReadonlyArray<string> | null;
  projection: ColumnProjection | null;
  keepMask: Uint8Array | null;
  columnar: ColumnarCollector | null;
  wasmColReaders: Array<CompiledWASMColumnarReader | null> | null;
  wasmColReaderVersion: number;
}

function applyWASMHeaderRow(st: WASMParseState, headers: Array<string>): Array<unknown> {
  st.headers = headers;
  st.headerLen = headers.length;
  if (st.requestedColumns !== null) {
    st.projection = createColumnProjection(headers, st.requestedColumns);
    st.keepMask = st.projection.keepMask;
    st.rowBuilder = createProjectedObjectRowBuilder(st.projection);
  } else {
    st.rowBuilder = createObjectRowBuilder(headers);
  }
  st.columnar?.initHeaders(headers, st.projection);
  st.needHeader = false;
  const nextRow = new Array(headers.length);
  st.activeRow = nextRow;
  return nextRow;
}

// Batch readers write complete rows directly. All four scalar tails share
// the same padding, scratch reuse and callback indexing rules.
function emitWASMRow(st: WASMParseState, values: Array<unknown>, count: number, final?: boolean): Array<unknown> {
  const { rowBuilder, out, callback } = st;
  let row: unknown = values;
  if (rowBuilder !== null) {
    while (count < st.headerLen) {values[count++] = undefined;}
    row = rowBuilder(values);
  } else {
    if (!st.expectedCols) {st.expectedCols = count;}
    else if (count < st.expectedCols) {values.length = count;}
  }
  if (out !== null) {out.push(row);}
  else {callback!(row, st.rowIndex++);}
  return rowBuilder === null && !final ? new Array(st.expectedCols) : values;
}

function resetBatchCursor(st: WASMParseState, k: number, fieldStart: number, row: number): Array<number> | Int32Array {
  const cur = st.batchCursor;
  cur[0] = k;
  cur[1] = fieldStart;
  cur[2] = row;
  cur[3] = -1;
  return cur;
}

function parseChunkUnquotedRawASCII(
  st: WASMParseState,
  chunkStart: number,
  chunkEnd: number,
  eventCount: number
): void {
  if (!eventCount) {return;}
  const { bytes, totalLen, tapeU32, out, callback } = st;
  const chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);

  let wasmRawReader = st.wasmRawReader;
  let needHeader = st.needHeader;
  let headerLen = st.headerLen;
  let activeRow = st.activeRow;
  let col = st.col;
  let skipPos = st.skipPos;
  let localCellStart = st.cellStart - chunkStart;

  for (let k = 0; k < eventCount; k++) {
    const ev = tapeU32[k]!;
    const localPos = ev >>> 2;
    const absPos = chunkStart + localPos;
    if (absPos === skipPos) {
      skipPos = -1;
      continue;
    }
    if (col === 0 && localCellStart >= 0 && !needHeader) {
      if (wasmRawReader === undefined && st.requestedColumns === null && st.columnar === null) {
        const shape = st.headers ?? (st.expectedCols > 0 ? st.expectedCols : null);
        if (shape !== null) {
          wasmRawReader = st.wasmRawReader = createWASMUnquotedRawChunkReader(shape, out !== null);
        }
      }
      if (wasmRawReader !== null && wasmRawReader !== undefined && k + (headerLen || st.expectedCols) <= eventCount) {
        const cur = resetBatchCursor(st, k, localCellStart, st.rowIndex);
        wasmRawReader(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur, out, callback);
        if (cur[0]! > k) {
          k = cur[0]! - 1;
          localCellStart = cur[1]!;
          st.rowIndex = cur[2]!;
          if (cur[3]! !== -1) {skipPos = cur[3]!;}
          continue;
        }
      }
    }
    const kind = ev & 3;
    if (kind === 0) {
      activeRow[col++] =
        localCellStart >= 0
          ? localCellStart === localPos
            ? ""
            : sliceStr(chunkStr, localCellStart, localPos)
          : decodeUTF8(bytes, chunkStart + localCellStart, absPos);
      localCellStart = localPos + 1;
    } else {
      let nextLocal = localPos + 1;
      if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
        skipPos = absPos + 1;
        nextLocal = localPos + 2;
      }
      if (col === 0 && localPos === localCellStart) {
        localCellStart = nextLocal;
        continue;
      }
      activeRow[col++] =
        localCellStart >= 0
          ? localCellStart === localPos
            ? ""
            : sliceStr(chunkStr, localCellStart, localPos)
          : decodeUTF8(bytes, chunkStart + localCellStart, absPos);

      if (needHeader) {
        activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
        headerLen = st.headerLen;
        wasmRawReader = st.wasmRawReader;
        needHeader = false;
      } else {
        activeRow = emitWASMRow(st, activeRow, col);
      }
      col = 0;
      localCellStart = nextLocal;
    }
  }

  st.needHeader = needHeader;
  st.activeRow = activeRow;
  st.col = col;
  st.skipPos = skipPos;
  st.cellStart = chunkStart + localCellStart;
}

function parseChunkUnquotedCastASCII(
  st: WASMParseState,
  chunkStart: number,
  chunkEnd: number,
  eventCount: number
): void {
  const { bytes, totalLen, tapeU32, out, callback } = st;
  let chunkStr: string | null = null;

  let needHeader = st.needHeader;
  let rowBuilder = st.rowBuilder;
  let headerLen = st.headerLen;
  let activeRow = st.activeRow;
  let col = st.col;
  let colKinds = st.colKinds;
  let sampleCount = st.sampleCount;
  let skipPos = st.skipPos;
  let localCellStart = st.cellStart - chunkStart;
  let k = 0;

  // Sampling phase: header row (if needed) + first 10 data rows
  for (; k < eventCount && sampleCount < SAMPLE_ROWS; k++) {
    const ev = tapeU32[k]!;
    const localPos = ev >>> 2;
    const absPos = chunkStart + localPos;
    if (absPos === skipPos) {
      skipPos = -1;
      continue;
    }
    const kind = ev & 3;
    let nextLocal = localPos + 1;
    if (kind !== 0) {
      if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
        skipPos = absPos + 1;
        nextLocal = localPos + 2;
      }
      if (col === 0 && localPos === localCellStart) {
        localCellStart = nextLocal;
        continue;
      }
    }

    let val: string | number | boolean;
    if (localCellStart < 0) {
      val = needHeader
        ? decodeUTF8(bytes, chunkStart + localCellStart, absPos)
        : castUnquotedBytes(bytes, chunkStart + localCellStart, absPos, decodeUTF8);
    } else if (localCellStart >= localPos) {
      val = "";
    } else {
      const casted = needHeader ? undefined : tryCastBytesByKind(bytes, chunkStart + localCellStart, absPos, 0);
      if (casted !== undefined) {
        val = casted;
      } else {
        if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
        val = sliceStr(chunkStr, localCellStart, localPos);
      }
    }
    activeRow[col++] = val;
    localCellStart = nextLocal;

    if (kind !== 0) {
      if (needHeader) {
        activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
        rowBuilder = st.rowBuilder;
        headerLen = st.headerLen;
        needHeader = false;
        col = 0;
        continue;
      }
      colKinds = recordSampledRowKinds(colKinds, activeRow, rowBuilder ? Math.min(col, headerLen) : col, sampleCount++);
      activeRow = emitWASMRow(st, activeRow, col);
      col = 0;
    }
  }

  // Specialized hot loop (sampleCount >= SAMPLE_ROWS)
  if (k < eventCount) {
    const kinds = colKinds!;
    const kLen = kinds.length;
    const rowWidth = headerLen || st.expectedCols;
    if (st.wasmCastReader === undefined && rowWidth > 0) {
      st.wasmCastReader = createWASMUnquotedCastChunkReader(st.headers ?? rowWidth, kinds, out !== null);
    }
    const wasmCastReader = st.wasmCastReader;
    if (wasmCastReader !== null && wasmCastReader !== undefined && wasmCastReader.needsStr && chunkStr === null) {
      chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);
    }

    for (; k < eventCount; k++) {
      const ev = tapeU32[k]!;
      const localPos = ev >>> 2;
      const absPos = chunkStart + localPos;
      if (absPos === skipPos) {
        skipPos = -1;
        continue;
      }
      if (
        wasmCastReader !== null &&
        wasmCastReader !== undefined &&
        col === 0 &&
        localCellStart >= 0 &&
        k + rowWidth <= eventCount
      ) {
        const cur = resetBatchCursor(st, k, localCellStart, st.rowIndex);
        if (wasmCastReader.wasmF64) {
          const numCols = wasmCastReader.numCols!;
          const maxRows = Math.min(Math.floor((eventCount - k) / rowWidth), Math.floor(WASM_NUM_F64_CAP / numCols));
          if (maxRows > 0) {
            const { scanner } = st;
            ensureScannerPow10(scanner);
            const memU8 = scanner.memoryU8;
            for (let c = 0; c < rowWidth; c++) {
              memU8[WASM_COL_MAP_OFFSET + c] = c < kLen && kinds[c] === COL_NUM ? 1 : 0;
            }
            const hdr = scanner.headerI32;
            hdr[2] = k; hdr[3] = localCellStart; hdr[4] = eventCount; hdr[5] = rowWidth; hdr[6] = maxRows;
            scanner.castTags(-1);
            const rowsDone = hdr[7]!;
            if (rowsDone > 0) {
              const prevNumLen = activeNumF64Length;
              if (callback !== undefined) {activeNumF64Length = rowsDone * numCols;}
              try {
                wasmCastReader.fn(
                  chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur, out, callback,
                  parseNumberFromBytes, parseBooleanFromBytes, CAST_LEAD, POW10_F64, castLeadCellBytes,
                  getScannerNumF64(scanner), rowsDone, fallbackWASMNumCell
                );
              } finally {
                activeNumF64Length = prevNumLen;
              }
            }
          }
        } else {
          wasmCastReader.fn(
            chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur, out, callback,
            parseNumberFromBytes, parseBooleanFromBytes, CAST_LEAD, POW10_F64, castLeadCellBytes
          );
        }
        if (cur[0]! > k) {
          k = cur[0]! - 1;
          localCellStart = cur[1]!;
          st.rowIndex = cur[2]!;
          if (cur[3]! !== -1) {skipPos = cur[3]!;}
          continue;
        }
      }
      const kind = ev & 3;
      let nextLocal = localPos + 1;
      if (kind !== 0) {
        if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
          skipPos = absPos + 1;
          nextLocal = localPos + 2;
        }
        if (col === 0 && localPos === localCellStart) {
          localCellStart = nextLocal;
          continue;
        }
      }

      let val: string | number | boolean;
      if (localCellStart < 0) {
        val = castUnquotedBytes(bytes, chunkStart + localCellStart, absPos, decodeUTF8);
      } else if (localCellStart >= localPos) {
        val = "";
      } else {
        const absStart = chunkStart + localCellStart;
        const ck = col < kLen ? kinds[col]! : 0;
        if (ck === COL_NUM) {
          const num = parseNumberFromBytes(bytes, absStart, absPos);
          if (num !== undefined) {
            val = num;
          } else {
            const b = parseBooleanFromBytes(bytes, absStart, absPos);
            if (b !== undefined) {val = b;}
            else {
              if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
              val = sliceStr(chunkStr, localCellStart, localPos);
            }
          }
        } else {
          const casted = tryCastBytesByKind(bytes, absStart, absPos, ck);
          if (casted !== undefined) {
            val = casted;
          } else {
            if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
            val = sliceStr(chunkStr, localCellStart, localPos);
          }
        }
      }

      activeRow[col++] = val;
      if (kind === 0) {
        localCellStart = localPos + 1;
        continue;
      }

      activeRow = emitWASMRow(st, activeRow, col);
      col = 0;
      localCellStart = nextLocal;
    }
  }

  st.needHeader = needHeader;
  st.activeRow = activeRow;
  st.col = col;
  st.colKinds = colKinds;
  st.sampleCount = sampleCount;
  st.skipPos = skipPos;
  st.cellStart = chunkStart + localCellStart;
}

function parseChunkCanonicalRawBatchStatic(
  st: WASMParseState,
  chunkStr: string,
  chunkStart: number,
  eventCount: number,
  cur: Array<number> | Int32Array,
  batch: Array<unknown>,
  batchCap: number
): number {
  const { bytes, totalLen, tapeU32, rowBuilder, activeRow } = st;
  const width = st.headerLen;
  let k = cur[0]!;
  let cs = cur[1]!;
  let skipPos = cur[3]!;
  if (skipPos !== -1) {
    if (k < eventCount && chunkStart + (tapeU32[k]! >>> 2) === skipPos) {skipPos = -1; k++;}
    else {return 0;}
  }

  let rowStartK = k;
  let rowStartCell = cs;
  let col = 0;
  let n = 0;

  while (k < eventCount && n < batchCap) {
    const ev = tapeU32[k]!;
    let pos = ev >>> 2;
    let kind = ev & 3;
    let val = "";
    let blank = false;

    if (kind === 3) {
      if (pos !== cs) {break;}
      const qIdx = findNextQuoteEvent(tapeU32, k + 1, eventCount, 1);
      if (qIdx === -1 || qIdx + 1 >= eventCount) {break;}
      const q = tapeU32[qIdx]! >>> 2;
      if (chunkStart + q + 1 < totalLen && bytes[chunkStart + q + 1] === 34) {break;}
      const ev2 = tapeU32[qIdx + 1]!;
      kind = ev2 & 3;
      if (kind === 3 || (ev2 >>> 2) !== q + 1) {break;}
      if (pos + 1 < q) {
        val = sliceStr(chunkStr, pos + 1, q);
        if (qIdx > k + 1) {val = val.replaceAll('""', '"');}
      }
      k = qIdx + 2;
      pos = q + 1;
    } else {
      k++;
      blank = kind !== 0 && col === 0 && pos === cs;
      if (!blank && cs < pos) {
        val = bytes[chunkStart + cs] === 34
          ? (cs + 2 >= pos ? "" : sliceStr(chunkStr, cs + 1, pos - 1))
          : sliceStr(chunkStr, cs, pos);
      }
    }

    if (!blank) {
      if (col < width) {activeRow[col] = val;}
      col++;
      if (kind === 0) {cs = pos + 1; continue;}
    }
    if (kind === 2 && chunkStart + pos + 1 < totalLen && bytes[chunkStart + pos + 1] === 10) {
      if (k < eventCount && (tapeU32[k]! >>> 2) === pos + 1) {k++;}
      else {skipPos = chunkStart + pos + 1;}
      cs = pos + 2;
    } else {
      cs = pos + 1;
    }
    if (!blank) {
      while (col < width) {activeRow[col++] = undefined;}
      batch[n++] = rowBuilder!(activeRow);
      col = 0;
    }
    rowStartK = k;
    rowStartCell = cs;
    if (skipPos !== -1) {break;}
  }

  cur[0] = rowStartK;
  cur[1] = rowStartCell;
  cur[2] = cur[2]! + n;
  cur[3] = skipPos;
  return n;
}

function flushCallbackBatch(
  cb: (row: unknown, index: number) => void,
  batch: Array<unknown>,
  n: number,
  base: number
): void {
  for (let i = 0; i < n; i++) {cb(batch[i], base + i);}
}

function parseChunkCanonicalRawCallbackStatic(
  st: WASMParseState,
  chunkStr: string,
  chunkStart: number,
  eventCount: number,
  cur: Array<number> | Int32Array,
  rowLimit: number
): void {
  const cb = st.callback!;
  const batch = new Array<unknown>(64);
  while (cur[0]! < eventCount && cur[2]! < rowLimit) {
    const base = cur[2]!;
    const n = parseChunkCanonicalRawBatchStatic(st, chunkStr, chunkStart, eventCount, cur, batch, Math.min(64, rowLimit - base));
    if (!n) {break;}
    flushCallbackBatch(cb, batch, n, base);
  }
}

function parseChunkQuotedRawASCII(
  st: WASMParseState,
  chunkStart: number,
  chunkEnd: number,
  eventCount: number,
  chunkCanonical = false
): void {
  if (!eventCount) {return;}
  const { bytes, totalLen, tapeU32, out, callback } = st;
  let needHeader = st.needHeader;
  let headerLen = st.headerLen;
  let quotedRawReader = st.wasmQuotedRawReader ?? st.wasmRawReader ?? null;
  let canonicalRawReader = st.wasmCanonicalRawReader;
  const chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);

  let activeRow = st.activeRow;
  let col = st.col;

  let state = st.state;
  let cellStart = st.cellStart;
  let contentStart = st.contentStart;
  let contentEnd = st.contentEnd;
  let tailStart = st.tailStart;
  let hasEscaped = st.hasEscaped;
  let skipPos = st.skipPos;
  let canonMisses = 0;

  for (let k = 0; k < eventCount; k++) {
    const ev = tapeU32[k]!;
    const absPos = chunkStart + (ev >>> 2);
    if (absPos === skipPos) {
      skipPos = -1;
      continue;
    }
    if (
      !needHeader &&
      state === STATE_CELL_START &&
      col === 0 &&
      cellStart >= chunkStart
    ) {
      const width = headerLen || st.expectedCols;
      if (width > 0 && st.requestedColumns === null && st.columnar === null) {
        if (
          chunkCanonical &&
          out === null &&
          st.rowBuilder !== null &&
          (st.rowIndex < STATIC_READER_PROMOTE_ROWS || st.disableCanonical)
        ) {
          const cur = resetBatchCursor(st, k, cellStart - chunkStart, st.rowIndex);
          if (skipPos !== -1) {cur[3] = skipPos;}
          const rowLimit = st.disableCanonical ? Infinity : STATIC_READER_PROMOTE_ROWS;
          parseChunkCanonicalRawCallbackStatic(st, chunkStr, chunkStart, eventCount, cur, rowLimit);
          if (cur[0]! > k) {
            k = cur[0]! - 1;
            cellStart = chunkStart + cur[1]!;
            st.rowIndex = cur[2]!;
            skipPos = cur[3]!;
            continue;
          }
        } else if (chunkCanonical && !st.disableCanonical) {
          if (canonicalRawReader === undefined) {
            canonicalRawReader = st.wasmCanonicalRawReader = createWASMCanonicalRawChunkReader(
              st.headers ?? width,
              out !== null
            );
          }
          if (canonicalRawReader !== null && k + width <= eventCount) {
            const cur = resetBatchCursor(st, k, cellStart - chunkStart, st.rowIndex);
            canonicalRawReader(
              chunkStr,
              bytes,
              chunkStart,
              totalLen,
              tapeU32,
              eventCount,
              cur,
              out,
              callback
            );
            if (cur[0]! > k) {
              k = cur[0]! - 1;
              cellStart = chunkStart + cur[1]!;
              st.rowIndex = cur[2]!;
              if (cur[3]! !== -1) {skipPos = cur[3]!;}
              continue;
            }
            if (++canonMisses > 8) {st.disableCanonical = true;}
          }
        } else if (!chunkCanonical) {
          if (st.wasmQuotedRawReader === undefined) {
            st.wasmQuotedRawReader = createWASMQuotedRawChunkReader(st.headers ?? width, out !== null);
            quotedRawReader = st.wasmQuotedRawReader ?? st.wasmRawReader ?? null;
          }
          if (quotedRawReader !== null && k + width <= eventCount) {
            const cur = resetBatchCursor(st, k, cellStart - chunkStart, st.rowIndex);
            quotedRawReader(
              chunkStr,
              bytes,
              chunkStart,
              totalLen,
              tapeU32,
              eventCount,
              cur,
              out,
              callback,
              findNextQuoteEvent,
              unescapeASCIIBytes
            );
            if (cur[0]! > k) {
              k = cur[0]! - 1;
              cellStart = chunkStart + cur[1]!;
              st.rowIndex = cur[2]!;
              if (cur[3]! !== -1) {skipPos = cur[3]!;}
              continue;
            }
          }
        }
      }
    }
    const kind = ev & 3;

    if (state === STATE_CELL_START) {
      if (kind === 3) {
        if (absPos === cellStart) {
          if (k + 2 < eventCount) {
            const ev1 = tapeU32[k + 1]!;
            const ev2 = tapeU32[k + 2]!;
            const local1 = ev1 >>> 2;
            const kind2 = ev2 & 3;
            if ((ev1 & 3) === 3 && kind2 <= 1 && (ev2 >>> 2) === local1 + 1) {
              const local0 = ev >>> 2;
              activeRow[col++] = local0 + 1 === local1 ? "" : sliceStr(chunkStr, local0 + 1, local1);
              cellStart = chunkStart + local1 + 2;
              k += 2;
              if (kind2 === 0) {continue;}
              if (needHeader) {
                activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
                headerLen = st.headerLen;
                needHeader = false;
              } else {
                activeRow = emitWASMRow(st, activeRow, col);
              }
              col = 0;
              continue;
            }
          }
          state = STATE_IN_QUOTE;
          contentStart = absPos + 1;
          hasEscaped = false;
        }
        continue;
      }

      let nextCellStart = absPos + 1;
      if (kind !== 0) {
        if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
          skipPos = absPos + 1;
          nextCellStart = absPos + 2;
        }
        if (col === 0 && absPos === cellStart) {
          cellStart = nextCellStart;
          continue;
        }
      }

      if (chunkCanonical && cellStart < absPos && bytes[cellStart] === 34) {
        activeRow[col++] =
          cellStart + 2 >= absPos
            ? ""
            : cellStart >= chunkStart
              ? sliceStr(chunkStr, cellStart - chunkStart + 1, absPos - chunkStart - 1)
              : decodeUTF8(bytes, cellStart + 1, absPos - 1);
      } else {
        activeRow[col++] =
          cellStart >= absPos
            ? ""
            : cellStart >= chunkStart
              ? sliceStr(chunkStr, cellStart - chunkStart, absPos - chunkStart)
              : decodeUTF8(bytes, cellStart, absPos);
      }
      cellStart = nextCellStart;
      if (kind === 0) {continue;}

      if (needHeader) {
        activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
        headerLen = st.headerLen;
        needHeader = false;
      } else {
        activeRow = emitWASMRow(st, activeRow, col);
      }
      col = 0;
      continue;
    }

    if (state === STATE_IN_QUOTE) {
      while (k < eventCount) {
        const qe = tapeU32[k]!;
        if ((qe & 3) === 3) {
          const qPos = chunkStart + (qe >>> 2);
          if (qPos === skipPos) {
            skipPos = -1;
            k++;
            continue;
          }
          if (qPos + 1 < totalLen && bytes[qPos + 1] === 34) {
            hasEscaped = true;
            if (k + 1 < eventCount && tapeU32[k + 1] === ((((qe >>> 2) + 1) << 2) | 3)) {
              k += 2;
              continue;
            }
            skipPos = qPos + 1;
            k++;
            continue;
          }
          contentEnd = qPos;
          tailStart = qPos + 1;
          state = STATE_AFTER_QUOTE;
          break;
        }
        k++;
      }
      continue;
    }

    if (kind === 3) {continue;}

    let nextCellStart = absPos + 1;
    if (kind !== 0 && kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
      skipPos = absPos + 1;
      nextCellStart = absPos + 2;
    }

    let str: string;
    if (contentStart === contentEnd && tailStart >= absPos) {
      str = "";
    } else if (contentStart >= chunkStart) {
      str = hasEscaped
        ? unescapeASCIIBytes(bytes, contentStart, contentEnd)
        : sliceStr(chunkStr, contentStart - chunkStart, contentEnd - chunkStart);
      if (tailStart < absPos) {
        str += sliceStr(chunkStr, tailStart - chunkStart, absPos - chunkStart);
      }
    } else {
      str = hasEscaped
        ? unescapeUTF8Bytes(bytes, contentStart, contentEnd)
        : decodeUTF8(bytes, contentStart, contentEnd);
      if (tailStart < absPos) {
        str += decodeUTF8(bytes, tailStart, absPos);
      }
    }

    activeRow[col++] = str;
    state = STATE_CELL_START;
    cellStart = nextCellStart;
    if (kind === 0) {continue;}

    if (needHeader) {
      activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
      headerLen = st.headerLen;
      needHeader = false;
    } else {
      activeRow = emitWASMRow(st, activeRow, col);
    }
    col = 0;
  }

  st.needHeader = needHeader;
  st.activeRow = activeRow;
  st.col = col;
  st.state = state;
  st.cellStart = cellStart;
  st.contentStart = contentStart;
  st.contentEnd = contentEnd;
  st.tailStart = tailStart;
  st.hasEscaped = hasEscaped;
  st.skipPos = skipPos;
}

// Keeping materialized object writes separate here limits V8's first-pass
// heap growth when a jagged quoted file repeatedly falls back from its batch reader.
function appendObjectRow(
  out: Array<unknown>, rowBuilder: ObjectRowBuilder, values: Array<unknown>, count: number, width: number
): void {
  while (count < width) {values[count++] = undefined;}
  out.push(rowBuilder(values));
}

function parseChunkQuotedCastASCII(
  st: WASMParseState,
  chunkStart: number,
  chunkEnd: number,
  eventCount: number,
  chunkCanonical = false
): void {
  const { bytes, totalLen, tapeU32, out, callback } = st;
  let chunkStr: string | null = null;

  let needHeader = st.needHeader;
  let rowBuilder = st.rowBuilder;
  let headerLen = st.headerLen;
  let activeRow = st.activeRow;
  let col = st.col;
  let colKinds = st.colKinds;
  let sampleCount = st.sampleCount;

  let state = st.state;
  let cellStart = st.cellStart;
  let contentStart = st.contentStart;
  let contentEnd = st.contentEnd;
  let tailStart = st.tailStart;
  let hasEscaped = st.hasEscaped;
  let skipPos = st.skipPos;
  let canonMisses = 0;

  for (let k = 0; k < eventCount; k++) {
    const ev = tapeU32[k]!;
    const absPos = chunkStart + (ev >>> 2);
    if (absPos === skipPos) {
      skipPos = -1;
      continue;
    }
    if (
      !needHeader &&
      state === STATE_CELL_START &&
      col === 0 &&
      cellStart >= chunkStart &&
      sampleCount >= SAMPLE_ROWS &&
      (headerLen || st.expectedCols) > 0 &&
      k + (headerLen || st.expectedCols) <= eventCount
    ) {
      if (chunkCanonical) {
        if (!st.disableCanonical) {
          if (st.wasmCanonicalCastReader === undefined && colKinds !== null) {
            st.wasmCanonicalCastReader = createWASMCanonicalCastChunkReader(
              st.headers ?? st.expectedCols,
              colKinds,
              out !== null
            );
          }
          const cCast = st.wasmCanonicalCastReader;
          if (cCast !== null && cCast !== undefined) {
            if (cCast.needsStr && chunkStr === null) {
              chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);
            }
            const cur = resetBatchCursor(st, k, cellStart - chunkStart, st.rowIndex);
            cCast.fn(
              chunkStr,
              bytes,
              chunkStart,
              totalLen,
              tapeU32,
              eventCount,
              cur,
              out,
              callback,
              parseNumberFromBytes,
              parseBooleanFromBytes,
              CAST_LEAD,
              POW10_F64,
              castLeadCellBytes
            );
            if (cur[0]! > k) {
              k = cur[0]! - 1;
              cellStart = chunkStart + cur[1]!;
              st.rowIndex = cur[2]!;
              if (cur[3]! !== -1) {skipPos = cur[3]!;}
              continue;
            }
            if (++canonMisses > 8) {st.disableCanonical = true;}
          }
        }
      } else {
        if (st.wasmQuotedCastReader === undefined && colKinds !== null) {
          st.wasmQuotedCastReader = createWASMQuotedCastChunkReader(
            st.headers ?? st.expectedCols,
            colKinds,
            out !== null,
            false,
            activeTapeLength === eventCount * 2
          );
        }
        const qCast = st.wasmQuotedCastReader;
        if (qCast !== null && qCast !== undefined) {
          if (qCast.needsStr && chunkStr === null) {
            chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);
          }
          const cur = resetBatchCursor(st, k, cellStart - chunkStart, st.rowIndex);
          qCast.fn(
            chunkStr,
            bytes,
            chunkStart,
            totalLen,
            tapeU32,
            eventCount,
            cur,
            out,
            callback,
            parseNumberFromBytes,
            parseBooleanFromBytes,
            CAST_LEAD,
            POW10_F64,
            castLeadCellBytes,
            findNextQuoteEvent,
            unescapeASCIIBytes
          );
          if (cur[0]! > k) {
            k = cur[0]! - 1;
            cellStart = chunkStart + cur[1]!;
            st.rowIndex = cur[2]!;
            if (cur[3]! !== -1) {skipPos = cur[3]!;}
            continue;
          }
        }
      }
    }
    const kind = ev & 3;

    if (state === STATE_CELL_START) {
      if (kind === 3) {
        if (absPos === cellStart) {
          if (k + 2 < eventCount) {
            const ev1 = tapeU32[k + 1]!;
            const ev2 = tapeU32[k + 2]!;
            const local1 = ev1 >>> 2;
            const kind2 = ev2 & 3;
            if ((ev1 & 3) === 3 && kind2 <= 1 && (ev2 >>> 2) === local1 + 1) {
              const local0 = ev >>> 2;
              let qVal: string;
              if (local0 + 1 === local1) {
                qVal = "";
              } else {
                if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
                qVal = sliceStr(chunkStr, local0 + 1, local1);
              }
              activeRow[col++] = qVal;
              cellStart = chunkStart + local1 + 2;
              k += 2;
              if (kind2 === 0) {continue;}
              if (needHeader) {
                activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
                rowBuilder = st.rowBuilder;
                headerLen = st.headerLen;
                needHeader = false;
                col = 0;
                continue;
              }
              if (sampleCount < SAMPLE_ROWS) {
                colKinds = recordSampledRowKinds(colKinds, activeRow, rowBuilder ? Math.min(col, headerLen) : col, sampleCount++);
              }
              if (rowBuilder !== null && out !== null) {appendObjectRow(out, rowBuilder, activeRow, col, headerLen);}
              else {activeRow = emitWASMRow(st, activeRow, col);}
              col = 0;
              continue;
            }
          }
          state = STATE_IN_QUOTE;
          contentStart = absPos + 1;
          hasEscaped = false;
        }
        continue;
      }

      let nextCellStart = absPos + 1;
      if (kind !== 0) {
        if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
          skipPos = absPos + 1;
          nextCellStart = absPos + 2;
        }
        if (col === 0 && absPos === cellStart) {
          cellStart = nextCellStart;
          continue;
        }
      }

      let val: string | number | boolean;
      if (cellStart >= absPos) {
        val = "";
      } else if (chunkCanonical && bytes[cellStart] === 34) {
        if (cellStart + 2 >= absPos) {
          val = "";
        } else if (cellStart >= chunkStart) {
          if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
          val = sliceStr(chunkStr, cellStart - chunkStart + 1, absPos - chunkStart - 1);
        } else {
          val = decodeUTF8(bytes, cellStart + 1, absPos - 1);
        }
      } else if (needHeader) {
        if (cellStart >= chunkStart) {
          if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
          val = sliceStr(chunkStr, cellStart - chunkStart, absPos - chunkStart);
        } else {
          val = decodeUTF8(bytes, cellStart, absPos);
        }
      } else {
        const ck =
          sampleCount >= SAMPLE_ROWS && colKinds !== null && col < colKinds.length
            ? colKinds[col]!
            : 0;
        if (ck === COL_NUM) {
          const num = parseNumberFromBytes(bytes, cellStart, absPos);
          if (num !== undefined) {
            val = num;
          } else {
            const b = parseBooleanFromBytes(bytes, cellStart, absPos);
            if (b !== undefined) {val = b;}
            else if (cellStart >= chunkStart) {
              if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
              val = sliceStr(chunkStr, cellStart - chunkStart, absPos - chunkStart);
            } else {
              val = decodeUTF8(bytes, cellStart, absPos);
            }
          }
        } else {
          const casted = tryCastBytesByKind(bytes, cellStart, absPos, ck);
          if (casted !== undefined) {
            val = casted;
          } else if (cellStart >= chunkStart) {
            if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
            val = sliceStr(chunkStr, cellStart - chunkStart, absPos - chunkStart);
          } else {
            val = decodeUTF8(bytes, cellStart, absPos);
          }
        }
      }

      activeRow[col++] = val;
      cellStart = nextCellStart;
      if (kind === 0) {continue;}

      if (needHeader) {
        activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
        rowBuilder = st.rowBuilder;
        headerLen = st.headerLen;
        needHeader = false;
        col = 0;
        continue;
      }
      if (sampleCount < SAMPLE_ROWS) {
        colKinds = recordSampledRowKinds(colKinds, activeRow, rowBuilder ? Math.min(col, headerLen) : col, sampleCount++);
      }
      if (rowBuilder !== null && out !== null) {appendObjectRow(out, rowBuilder, activeRow, col, headerLen);}
      else {activeRow = emitWASMRow(st, activeRow, col);}
      col = 0;
      continue;
    }

    if (state === STATE_IN_QUOTE) {
      while (k < eventCount) {
        const qe = tapeU32[k]!;
        if ((qe & 3) === 3) {
          const qPos = chunkStart + (qe >>> 2);
          if (qPos === skipPos) {
            skipPos = -1;
            k++;
            continue;
          }
          if (qPos + 1 < totalLen && bytes[qPos + 1] === 34) {
            hasEscaped = true;
            if (k + 1 < eventCount && tapeU32[k + 1] === ((((qe >>> 2) + 1) << 2) | 3)) {
              k += 2;
              continue;
            }
            skipPos = qPos + 1;
            k++;
            continue;
          }
          contentEnd = qPos;
          tailStart = qPos + 1;
          state = STATE_AFTER_QUOTE;
          break;
        }
        k++;
      }
      continue;
    }

    // STATE_AFTER_QUOTE
    if (kind === 3) {continue;}

    let nextCellStart = absPos + 1;
    if (kind !== 0) {
      if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
        skipPos = absPos + 1;
        nextCellStart = absPos + 2;
      }
    }

    let str: string;
    if (contentStart === contentEnd && tailStart >= absPos) {
      str = "";
    } else if (contentStart >= chunkStart) {
      if (hasEscaped) {
        str = unescapeASCIIBytes(bytes, contentStart, contentEnd);
      } else {
        if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
        str = sliceStr(chunkStr, contentStart - chunkStart, contentEnd - chunkStart);
      }
      if (tailStart < absPos) {
        if (chunkStr === null) {chunkStr = decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
        str += sliceStr(chunkStr, tailStart - chunkStart, absPos - chunkStart);
      }
    } else {
      str = hasEscaped
        ? unescapeUTF8Bytes(bytes, contentStart, contentEnd)
        : decodeUTF8(bytes, contentStart, contentEnd);
      if (tailStart < absPos) {
        str += decodeUTF8(bytes, tailStart, absPos);
      }
    }

    activeRow[col++] = str;
    state = STATE_CELL_START;
    cellStart = nextCellStart;

    if (kind !== 0) {
      if (needHeader) {
        activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
        rowBuilder = st.rowBuilder;
        headerLen = st.headerLen;
        needHeader = false;
        col = 0;
        continue;
      }
      if (sampleCount < SAMPLE_ROWS) {
        colKinds = recordSampledRowKinds(colKinds, activeRow, rowBuilder ? Math.min(col, headerLen) : col, sampleCount++);
      }
      if (rowBuilder !== null && out !== null) {appendObjectRow(out, rowBuilder, activeRow, col, headerLen);}
      else {activeRow = emitWASMRow(st, activeRow, col);}
      col = 0;
    }
  }

  st.needHeader = needHeader;
  st.activeRow = activeRow;
  st.col = col;
  st.colKinds = colKinds;
  st.sampleCount = sampleCount;
  st.state = state;
  st.cellStart = cellStart;
  st.contentStart = contentStart;
  st.contentEnd = contentEnd;
  st.tailStart = tailStart;
  st.hasEscaped = hasEscaped;
  st.skipPos = skipPos;
}

function decodeChunkStr(
  bytes: Uint8Array,
  chunkStart: number,
  chunkEnd: number,
  chunkNonAscii: boolean
): string {
  if (HAS_NODE_BUFFER || !chunkNonAscii) {
    return decodeASCIIChunk(bytes, chunkStart, chunkEnd);
  }
  return LATIN1_DECODER.decode(bytes.subarray(chunkStart, chunkEnd));
}

function parseChunkGeneral(
  st: WASMParseState,
  chunkStart: number,
  chunkEnd: number,
  eventCount: number,
  chunkNonAscii: boolean,
  chunkHasQuotes: boolean,
  castBool: boolean,
  compiledCasts: Array<CompiledParseCastFn> | null,
  chunkCanonical = false
): void {
  const { bytes, totalLen, tapeU32, nonAsciiMap, out, callback, columnar } = st;
  const decodeField =
    chunkNonAscii && HAS_NODE_BUFFER && Buffer.isBuffer(bytes) ? decodeBufferUTF8 : decodeUTF8;
  let chunkStr: string | null = null;

  function readField(start: number, end: number): string {
    if (start >= end) {return "";}
    if (start >= chunkStart && (!chunkNonAscii ||
        isRangeASCII(nonAsciiMap, start - chunkStart, end - chunkStart) ||
        isShortASCIIField(bytes, start, end))) {
      chunkStr ??= decodeChunkStr(bytes, chunkStart, chunkEnd, chunkNonAscii);
      return sliceStr(chunkStr, start - chunkStart, end - chunkStart);
    }
    return decodeField(bytes, start, end);
  }

  let needHeader = st.needHeader;
  let rowBuilder = st.rowBuilder;
  let keepMask = st.keepMask;
  const rowMode = columnar === null && st.requestedColumns === null;
  let headerLen = st.headerLen;
  let activeRow = st.activeRow;
  let col = st.col;
  let colKinds = st.colKinds;
  let sampleCount = st.sampleCount;

  let state = st.state;
  let cellStart = st.cellStart;
  let contentStart = st.contentStart;
  let contentEnd = st.contentEnd;
  let tailStart = st.tailStart;
  let hasEscaped = st.hasEscaped;
  let skipPos = st.skipPos;
  let colRowStart = st.cellStart;

  for (let k = 0; k < eventCount; k++) {
    const ev = tapeU32[k]!;
    let absPos = chunkStart + (ev >>> 2);
    if (absPos === skipPos) {
      skipPos = -1;
      continue;
    }

    if (!needHeader && compiledCasts === null && state === STATE_CELL_START && col === 0 &&
        cellStart >= chunkStart && (rowMode ? chunkNonAscii : (columnar !== null || !chunkNonAscii))) {
      const width = headerLen || (columnar?.colCount ?? st.expectedCols);
      if (width > 0 && k + width <= eventCount) {
        const cur = resetBatchCursor(st, k, cellStart - chunkStart, columnar?.rowCount ?? st.rowIndex);

        if (columnar !== null) {
          if (!castBool || columnar.rowCount > 0) {
            if (st.wasmColReaderVersion !== columnar.modeVersion) {
              st.wasmColReaders = [];
              st.wasmColReaderVersion = columnar.modeVersion;
            }
            const readers = st.wasmColReaders!;
            const index = (chunkHasQuotes ? 1 : 0) | (chunkNonAscii ? 2 : 0);
            let reader = readers[index];
            if (reader === undefined) {
              readers[index] = reader = createWASMColumnarChunkReader(width, columnar.sourceIndices,
                columnar.modes, columnar.colCount, castBool, chunkHasQuotes, chunkNonAscii);
            }
            if (reader !== null) {
              const leadCell = chunkNonAscii ? castLeadCellBytesUTF8 : castLeadCellBytes;
              if (reader.wasmF64) {
                const wasmNumCols = reader.wasmNumCols!;
                const maxRows = Math.min(Math.floor((eventCount - k) / width), Math.floor(WASM_NUM_F64_CAP / wasmNumCols));
                if (maxRows > 0) {
                  const { scanner } = st;
                  ensureScannerPow10(scanner);
                  const memU8 = scanner.memoryU8;
                  const srcMask = reader.wasmColMask!;
                  for (let c = 0; c < width; c++) {
                    memU8[WASM_COL_MAP_OFFSET + c] = srcMask[c]!;
                  }
                  const hdr = scanner.headerI32;
                  hdr[2] = k; hdr[3] = cellStart - chunkStart; hdr[4] = eventCount; hdr[5] = width; hdr[6] = maxRows;
                  scanner.castTags(-1);
                  const rowsDone = hdr[7]!;
                  if (rowsDone > 0) {
                    if (reader.needsStr) {chunkStr ??= decodeChunkStr(bytes, chunkStart, chunkEnd, chunkNonAscii);}
                    reader.fn(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur,
                      columnar.arrCols, columnar.f64Cols, parseNumberFromBytes, parseBooleanFromBytes,
                      CAST_LEAD, POW10_F64, leadCell, growF64Column, growArrColumn, findNextQuoteEvent,
                      nonAsciiMap, decodeCellUTF8, getScannerNumF64(scanner), rowsDone);
                  }
                }
              } else {
                if (reader.needsStr) {chunkStr ??= decodeChunkStr(bytes, chunkStart, chunkEnd, chunkNonAscii);}
                reader.fn(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur,
                  columnar.arrCols, columnar.f64Cols, parseNumberFromBytes, parseBooleanFromBytes,
                  CAST_LEAD, POW10_F64, leadCell, growF64Column, growArrColumn, findNextQuoteEvent,
                  nonAsciiMap, decodeCellUTF8);
              }
            }
          }
        } else if (st.projection !== null) {
          const readers = st.wasmProjRowReaders ??= [];
          const index = Number(chunkHasQuotes);
          let reader = readers[index];
          if (reader === undefined) {
            readers[index] = reader = createWASMProjectedRowChunkReader(width, st.projection.names,
              st.projection.sourceIndices, castBool, chunkHasQuotes, out !== null);
          }
          if (reader !== null) {
            if (reader.needsStr) {chunkStr ??= decodeASCIIChunk(bytes, chunkStart, chunkEnd);}
            reader.fn(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur, out, callback,
              parseNumberFromBytes, parseBooleanFromBytes, CAST_LEAD, POW10_F64, castLeadCellBytes, findNextQuoteEvent);
          }
        } else if (!castBool) {
          if (chunkCanonical) {
            if (st.wasmCanonicalUtf8RawReader === undefined) {
              st.wasmCanonicalUtf8RawReader = createWASMCanonicalRawChunkReader(st.headers ?? width, out !== null, true);
            }
            if (st.wasmCanonicalUtf8RawReader !== null) {
              chunkStr ??= decodeChunkStr(bytes, chunkStart, chunkEnd, true);
              st.wasmCanonicalUtf8RawReader(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur,
                out, callback, undefined, nonAsciiMap, decodeCellUTF8);
            }
          } else {
            if (st.wasmUtf8RawReader === undefined) {
              st.wasmUtf8RawReader = createWASMQuotedRawChunkReader(st.headers ?? width, out !== null, true);
            }
            if (st.wasmUtf8RawReader !== null) {
              chunkStr ??= decodeChunkStr(bytes, chunkStart, chunkEnd, true);
              st.wasmUtf8RawReader(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur,
                out, callback, findNextQuoteEvent, nonAsciiMap, decodeCellUTF8, unescapeUTF8Bytes);
            }
          }
        } else if (sampleCount >= SAMPLE_ROWS && colKinds !== null) {
          if (chunkCanonical) {
            if (st.wasmCanonicalUtf8CastReader === undefined) {
              st.wasmCanonicalUtf8CastReader = createWASMCanonicalCastChunkReader(st.headers ?? width, colKinds, out !== null, true);
            }
            const reader = st.wasmCanonicalUtf8CastReader;
            if (reader !== null) {
              if (reader.needsStr) {chunkStr ??= decodeChunkStr(bytes, chunkStart, chunkEnd, true);}
              reader.fn(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur, out, callback,
                parseNumberFromBytes, parseBooleanFromBytes, CAST_LEAD, POW10_F64, castLeadCellBytesUTF8,
                undefined, nonAsciiMap, decodeCellUTF8);
            }
          } else {
            if (st.wasmUtf8CastReader === undefined) {
              st.wasmUtf8CastReader = createWASMQuotedCastChunkReader(st.headers ?? width, colKinds, out !== null, true);
            }
            const reader = st.wasmUtf8CastReader;
            if (reader !== null) {
              if (reader.needsStr) {chunkStr ??= decodeChunkStr(bytes, chunkStart, chunkEnd, true);}
              reader.fn(chunkStr, bytes, chunkStart, totalLen, tapeU32, eventCount, cur, out, callback,
                parseNumberFromBytes, parseBooleanFromBytes, CAST_LEAD, POW10_F64, castLeadCellBytesUTF8,
                findNextQuoteEvent, nonAsciiMap, decodeCellUTF8, unescapeUTF8Bytes);
            }
          }
        }

        if (cur[0]! > k) {
          k = cur[0]! - 1;
          cellStart = chunkStart + cur[1]!;
          if (columnar !== null) {columnar.rowCount = cur[2]!;}
          else {st.rowIndex = cur[2]!;}
          if (cur[3]! !== -1) {skipPos = cur[3]!;}
          continue;
        }
      }
    }

    let kind = ev & 3;

    if (state === STATE_IN_QUOTE) {
      if (kind === 3) {
        if (absPos + 1 < totalLen && bytes[absPos + 1] === 34) {
          hasEscaped = true;
          skipPos = absPos + 1;
        } else {
          contentEnd = absPos;
          tailStart = absPos + 1;
          state = STATE_AFTER_QUOTE;
        }
      }
      continue;
    }

    if (kind === 3) {
      if (state !== STATE_CELL_START || absPos !== cellStart) {continue;}
      state = STATE_IN_QUOTE;
      contentStart = absPos + 1;
      hasEscaped = false;
      if (needHeader || compiledCasts !== null || k + 2 >= eventCount) {continue;}

      // A simple quoted cell can consume its closing quote and delimiter now.
      const close = tapeU32[k + 1]!;
      const after = tapeU32[k + 2]!;
      if ((close & 3) !== 3 || (after & 3) > 1 || (after >>> 2) !== (close >>> 2) + 1) {continue;}
      k += 2;
      contentEnd = chunkStart + (close >>> 2);
      absPos = tailStart = contentEnd + 1;
      kind = after & 3;
      state = STATE_AFTER_QUOTE;
    }

    let isEOL = false;
    let nextCellStart = absPos + 1;
    if (kind !== 0) {
      isEOL = true;
      if (kind === 2 && absPos + 1 < totalLen && bytes[absPos + 1] === 10) {
        skipPos = absPos + 1;
        nextCellStart = absPos + 2;
      }
      if (state === STATE_CELL_START && col === 0 && absPos === cellStart) {
        cellStart = nextCellStart;
        continue;
      }
    }

    const keep =
      needHeader || keepMask === null || (col < keepMask.length && keepMask[col] === 1);

    if (keep) {
      const cast = !needHeader ? compiledCasts?.[col] : undefined;
      let val: unknown;
      if (state === STATE_AFTER_QUOTE) {
        let raw = readField(contentStart, contentEnd);
        if (hasEscaped) {raw = raw.replaceAll('""', '"');}
        if (tailStart < absPos) {raw += readField(tailStart, absPos);}
        val = cast ? compiledCasts![col]!(raw) : raw;
      } else if (chunkCanonical && cellStart < absPos && bytes[cellStart] === 34) {
        const raw = cellStart + 2 >= absPos ? "" : readField(cellStart + 1, absPos - 1);
        val = cast ? compiledCasts![col]!(raw) : raw;
      } else if (castBool && !needHeader && cellStart < absPos) {
        const ck = sampleCount >= SAMPLE_ROWS ? colKinds?.[col] ?? 0 : 0;
        val = tryCastBytesByKind(bytes, cellStart, absPos, ck) ?? readField(cellStart, absPos);
      } else {
        const raw = readField(cellStart, absPos);
        val = cast ? compiledCasts![col]!(raw) : raw;
      }
      activeRow[col] = val;
    }
    state = STATE_CELL_START;
    col++;
    cellStart = nextCellStart;

    if (isEOL) {
      if (needHeader) {
        activeRow = applyWASMHeaderRow(st, activeRow as Array<string>);
        headerLen = st.headerLen;
        keepMask = st.keepMask;
        rowBuilder = st.rowBuilder;
        needHeader = false;
        colRowStart = nextCellStart;
      } else {
        if (castBool && compiledCasts === null && sampleCount < SAMPLE_ROWS) {
          colKinds = recordSampledRowKinds(colKinds, activeRow, rowBuilder ? Math.min(col, headerLen) : col, sampleCount++);
        }
        if (columnar !== null) {
          if (!columnar.rowCount) {
            // Sample complete records on larger inputs so an atypical first
            // row doesn't overallocate every numeric column.
            const sample = castBool && totalLen > WASM_CHUNK_SIZE && skipRowsBytesJS(bytes.subarray(colRowStart, colRowStart + 65_536), 128);
            const rowBytes = sample && !sample.remaining ? sample.offset / 128 : Math.max(col * 4, nextCellStart - colRowStart);
            columnar.setInitialRowEstimate(Math.ceil((totalLen / rowBytes) * 1.15));
          }
          columnar.pushRow(activeRow, col);
        } else {
          activeRow = emitWASMRow(st, activeRow, col);
        }
      }
      col = 0;
    }
  }

  st.needHeader = needHeader;
  st.activeRow = activeRow;
  st.col = col;
  st.colKinds = colKinds;
  st.sampleCount = sampleCount;
  st.state = state;
  st.cellStart = cellStart;
  st.contentStart = contentStart;
  st.contentEnd = contentEnd;
  st.tailStart = tailStart;
  st.hasEscaped = hasEscaped;
  st.skipPos = skipPos;
}

function createWASMParseState(
  scanner: WASMSIMDScanner,
  bytes: Uint8Array,
  totalLen: number,
  hasHeader: boolean,
  initialHeaders: ReadonlyArray<string> | null,
  callback?: (row: unknown, index: number) => void,
  requestedColumns: ReadonlyArray<string> | null = null,
  columnar: ColumnarCollector | null = null
): WASMParseState {
  const out: Array<unknown> | null = callback || columnar !== null ? null : [];
  const st: WASMParseState = {
    scanner,
    bytes,
    totalLen,
    tapeU32: scanner.tapeU32,
    nonAsciiMap: scanner.nonAsciiMap,
    out,
    callback,
    headers: null,
    needHeader: hasHeader,
    rowBuilder: null,
    wasmRawReader: undefined,
    wasmCanonicalRawReader: undefined,
    wasmCanonicalCastReader: undefined,
    wasmCanonicalUtf8RawReader: undefined,
    wasmCanonicalUtf8CastReader: undefined,
    disableCanonical: false,
    wasmQuotedRawReader: undefined,
    wasmQuotedCastReader: undefined,
    wasmUtf8RawReader: undefined,
    wasmUtf8CastReader: undefined,
    wasmProjRowReaders: null,
    wasmCastReader: undefined,
    batchCursor: callback || totalLen >= 2 ** 31 ? [0, 0, 0, -1] : new Int32Array(4),
    headerLen: 0,
    expectedCols: 0,
    activeRow: [],
    col: 0,
    rowIndex: 0,
    colKinds: null,
    sampleCount: !hasHeader && initialHeaders === null ? -1 : 0,
    state: STATE_CELL_START,
    cellStart: 0,
    contentStart: 0,
    contentEnd: 0,
    tailStart: 0,
    hasEscaped: false,
    skipPos: -1,
    requestedColumns,
    projection: null,
    keepMask: null,
    columnar,
    wasmColReaders: null,
    wasmColReaderVersion: -1,
  };
  if (initialHeaders !== null) {
    st.activeRow = applyWASMHeaderRow(st, initialHeaders.slice());
  }
  return st;
}

let activeTapeLength = 0;
let activeMapLength = 0;
let activeNumF64Length = 0;

/** Scan only quotes and record separators when discarding a long byte prefix. */
export function skipRowsBytes(
  bytes: Uint8Array,
  remaining: number,
  inQuote = false,
  pendingCR = false,
  lineDelimiter?: string
): SkipState {
  const standardLine = !lineDelimiter || lineDelimiter === "\n" ||
    lineDelimiter === "\r\n" || lineDelimiter === "\r";
  const scanner = remaining >= 64 && bytes.length >= WASM_CROSSOVER_BYTES &&
    standardLine && activeTapeLength === 0 ? getWASMSIMDScanner() : null;
  if (scanner === null) {
    return skipRowsBytesJS(bytes, remaining, inQuote, pendingCR, lineDelimiter);
  }

  return scanSkippedBytes(scanner, bytes, remaining, inQuote, pendingCR);
}

function scanSkippedBytes(
  scanner: WASMSIMDScanner, bytes: Uint8Array, remaining: number, inQuote: boolean, pendingCR: boolean
): SkipState {
  const { memoryU8, tapeU32 } = scanner;
  const length = bytes.length;
  let start = pendingCR && bytes[0] === 10 ? 1 : 0;
  while (start < length) {
    // Bound the speculative scan when the target lies near the beginning.
    const size = Math.min(length - start, WASM_CHUNK_SIZE, Math.max(WASM_CROSSOVER_BYTES, remaining * 128));
    if (bytes.buffer !== memoryU8.buffer || bytes.byteOffset + start !== WASM_INPUT_OFFSET) {
      copyIntoWASM(memoryU8, bytes, start, start + size);
    }
    // The scanner gives quotes precedence over the requested cell delimiter.
    const count = scanner.scan(size, 34);
    for (let k = 0; k < count; k++) {
      const event = tapeU32[k]!;
      const kind = event & 3;
      if (kind === 3) {
        inQuote = !inQuote;
        continue;
      }
      if (inQuote) {continue;}
      const pos = start + (event >>> 2);
      if (kind === 1 && pos > 0 && bytes[pos - 1] === 13) {continue;}
      if (--remaining === 0) {
        let offset = pos + 1;
        const pendingCR = kind === 2 && offset === length;
        if (kind === 2 && bytes[offset] === 10) {offset++;}
        return { offset, remaining, inQuote, pendingCR };
      }
    }
    start += size;
  }
  return { offset: length, remaining, inQuote, pendingCR: !inQuote && bytes[length - 1] === 13 };
}

let skipEncoder: TextEncoder | undefined;

export function skipRowsString(
  text: string, remaining: number, inQuote = false, pendingCR = false, lineDelimiter?: string
): SkipState {
  const standardLine = !lineDelimiter || lineDelimiter === "\n" ||
    lineDelimiter === "\r\n" || lineDelimiter === "\r";
  if (remaining < 64 || text.length < WASM_CROSSOVER_BYTES || !standardLine || activeTapeLength !== 0) {
    return skipRowsStringJS(text, remaining, inQuote, pendingCR, lineDelimiter);
  }
  // Native string searches are cheaper for sparse separators or non-ASCII text.
  const sample = text.slice(0, 1024);
  // oxlint-disable-next-line eslint/no-control-regex -- intentional ASCII 0x00-0x7f range check
  const scanner = /[\r\n]/.test(sample) && !/[^\u0000-\u007f]/.test(sample) ? getWASMSIMDScanner() : null;
  if (scanner === null) {return skipRowsStringJS(text, remaining, inQuote, pendingCR, lineDelimiter);}
  const encoder = skipEncoder ??= new TextEncoder();

  const target = scanner.memoryU8.subarray(WASM_INPUT_OFFSET, WASM_INPUT_OFFSET + WASM_CHUNK_SIZE);
  let start = 0;
  while (start < text.length) {
    if (pendingCR) {
      if (text.charCodeAt(start) === 10) {start++;}
      pendingCR = false;
      if (start === text.length) {break;}
    }
    const size = Math.min(text.length - start, target.length, Math.max(WASM_CROSSOVER_BYTES, remaining * 128));
    const input = text.slice(start, start + size);
    const encoded = encoder.encodeInto(input, target);
    if (encoded.read !== size || encoded.written !== size) {
      // UTF-8 and UTF-16 offsets agree only for ASCII.
      const res = skipRowsStringJS(text.slice(start), remaining, inQuote, pendingCR, lineDelimiter);
      return { ...res, offset: start + res.offset };
    }
    const res = scanSkippedBytes(scanner, target.subarray(0, size), remaining, inQuote, false);
    start += res.offset;
    remaining = res.remaining;
    inQuote = res.inQuote;
    pendingCR = res.pendingCR;
    if (remaining === 0) {
      if (pendingCR && start < text.length) {
        if (text.charCodeAt(start) === 10) {start++;}
        pendingCR = false;
      }
      break;
    }
  }
  return { offset: start, remaining, inQuote, pendingCR };
}

function processWASMRange(
  st: WASMParseState,
  scanner: WASMSIMDScanner,
  delimCode: number,
  castBool: boolean,
  compiledCasts: Array<CompiledParseCastFn> | null,
  start = 0,
  end = st.totalLen
): void {
  const { bytes } = st;
  // Smaller decoded strings keep callback-only scans out of large allocation arenas.
  // Snap each 32 KB block boundary back up to 512 bytes onto a physical LF so
  // chunk transitions land cleanly on row boundaries instead of splitting rows.
  const blockSize = st.callback && end - start > 65_472 ? CALLBACK_BLOCK_SIZE : WASM_CHUNK_SIZE;
  const { memoryU8, headerI32 } = scanner;

  // A user callback or cast may enter another parser before the outer chunk finishes.
  const outerTape = activeTapeLength ? scanner.tapeU32.slice(0, activeTapeLength) : null;
  const outerMap = outerTape ? scanner.nonAsciiMap.slice(0, activeMapLength) : null;
  const outerNumF64 = activeNumF64Length ? getScannerNumF64(scanner).slice(0, activeNumF64Length) : null;
  try {
    for (let nextStart = start; nextStart < end;) {
      const chunkStart = nextStart;
      let chunkEnd = Math.min(chunkStart + blockSize, end);
      if (chunkEnd < end && chunkEnd - chunkStart >= 4096) {
        const minEnd = Math.max(chunkStart + 1024, chunkEnd - 512);
        for (let p = chunkEnd; p >= minEnd; p--) {
          if (bytes[p - 1] === 10) {
            chunkEnd = p;
            break;
          }
        }
      }
      nextStart = chunkEnd;
      const chunkLen = chunkEnd - chunkStart;
      copyIntoWASM(memoryU8, bytes, chunkStart, chunkEnd);

      const useCanonical =
        !st.disableCanonical &&
        st.requestedColumns === null &&
        st.columnar === null &&
        compiledCasts === null &&
        st.state === STATE_CELL_START &&
        st.cellStart === chunkStart &&
        delimCode !== 34 &&
        delimCode !== 10 &&
        delimCode !== 13;
      const eventCount = scanner.scan(chunkLen, useCanonical ? (delimCode | 256) : delimCode);
      activeTapeLength = eventCount;
      activeMapLength = (chunkLen + 63) >>> 6;
      const chunkNonAscii = headerI32[0]! !== 0;
      const chunkHasQuotes = headerI32[1]! !== 0;
      const chunkCanonical = headerI32[2]! !== 0;

      if (st.requestedColumns !== null || st.columnar !== null) {
        parseChunkGeneral(st, chunkStart, chunkEnd, eventCount, chunkNonAscii, chunkHasQuotes, castBool, compiledCasts);
        continue;
      }

      if (!chunkHasQuotes && st.state === STATE_CELL_START && !chunkNonAscii && compiledCasts === null) {
        if (!castBool) {
          parseChunkUnquotedRawASCII(st, chunkStart, chunkEnd, eventCount);
        } else {
          parseChunkUnquotedCastASCII(st, chunkStart, chunkEnd, eventCount);
        }
        continue;
      }

      if (!chunkNonAscii && compiledCasts === null) {
        if (!castBool) {
          parseChunkQuotedRawASCII(st, chunkStart, chunkEnd, eventCount, chunkCanonical);
        } else {
          if (!chunkCanonical) {
            const qr = st.wasmQuotedCastReader;
            if (
              eventCount <= (WASM_CHUNK_SIZE >>> 1) &&
              (qr === undefined ? st.callback !== undefined : Boolean(qr?.tagged))
            ) {
              scanner.castTags(eventCount);
              activeTapeLength = eventCount * 2;
            } else if (qr?.tagged) {
              parseChunkGeneral(st, chunkStart, chunkEnd, eventCount, false, chunkHasQuotes, true, null);
              continue;
            }
          }
          parseChunkQuotedCastASCII(st, chunkStart, chunkEnd, eventCount, chunkCanonical);
        }
        continue;
      }

      parseChunkGeneral(st, chunkStart, chunkEnd, eventCount, chunkNonAscii, chunkHasQuotes, castBool, compiledCasts, chunkCanonical);
    }
  } finally {
    if (outerTape && outerMap) {
      scanner.tapeU32.set(outerTape);
      scanner.nonAsciiMap.set(outerMap);
    }
    if (outerNumF64) {
      getScannerNumF64(scanner).set(outerNumF64);
    }
    activeTapeLength = outerTape?.length ?? 0;
    activeMapLength = outerMap?.length ?? 0;
    activeNumF64Length = outerNumF64?.length ?? 0;
  }
}

function isOmittedField(st: WASMParseState, casts: Array<CompiledParseCastFn> | null): boolean {
  return !casts && st.keepMask !== null && !st.keepMask[st.col];
}

function finalizeWASMParseState(
  st: WASMParseState,
  castBool: boolean,
  compiledCasts: Array<CompiledParseCastFn> | null
): unknown {
  const { bytes, totalLen, out, columnar, activeRow } = st;
  let { col } = st;

  if (st.state === STATE_CELL_START && st.cellStart >= totalLen && col === 0) {
    return columnar !== null ? columnar.finish() : (out ?? undefined);
  }
  if (isOmittedField(st, compiledCasts)) {
    col++;
  } else if (st.state === STATE_CELL_START && st.cellStart < totalLen && castBool && !st.needHeader) {
    activeRow[col++] = castUnquotedBytes(bytes, st.cellStart, totalLen, decodeUTF8);
  } else {
    let raw = st.state === STATE_CELL_START
      ? decodeUTF8(bytes, st.cellStart, totalLen)
      : decodeQuotedBytes(bytes, st.contentStart,
        st.state === STATE_IN_QUOTE ? totalLen : st.contentEnd, st.hasEscaped, decodeUTF8);
    if (st.state === STATE_AFTER_QUOTE && st.tailStart < totalLen) {
      raw += decodeUTF8(bytes, st.tailStart, totalLen);
    }
    activeRow[col] = !st.needHeader && compiledCasts && col < compiledCasts.length ? compiledCasts[col]!(raw) : raw;
    col++;
  }

  if (columnar !== null) {
    if (st.needHeader) {
      const hdrs = activeRow as Array<string>;
      const projection = st.requestedColumns ? createColumnProjection(hdrs, st.requestedColumns) : null;
      columnar.initHeaders(hdrs, projection);
    } else {
      columnar.pushRow(activeRow, col);
    }
    return columnar.finish();
  }
  if (!st.needHeader) {emitWASMRow(st, activeRow, col, true);}
  return out ?? undefined;
}

function parseBytesWithWASM(
  bytes: Uint8Array,
  scanner: WASMSIMDScanner,
  delimCode: number,
  hasHeader: boolean,
  initialHeaders: ReadonlyArray<string> | null,
  castBool: boolean,
  compiledCasts: Array<CompiledParseCastFn> | null,
  callback?: (row: unknown, index: number) => void,
  requestedColumns: ReadonlyArray<string> | null = null,
  columnar: ColumnarCollector | null = null
): unknown {
  const st = createWASMParseState(
    scanner,
    asBufferView(bytes),
    bytes.length,
    hasHeader,
    initialHeaders,
    callback,
    requestedColumns,
    columnar
  );
  processWASMRange(st, scanner, delimCode, castBool, compiledCasts);
  return finalizeWASMParseState(st, castBool, compiledCasts);
}

const EMPTY_U8 = /* @__PURE__ */ new Uint8Array(0);

export interface WASMStreamParser {
  push(chunk: Uint8Array): void;
  finish(): Array<unknown> | undefined;
}

export function createWASMStreamParser(
  scanner: WASMSIMDScanner,
  delimCode: number,
  hasHeader: boolean,
  initialHeaders: ReadonlyArray<string> | null,
  castBool: boolean,
  compiledCasts: Array<CompiledParseCastFn> | null,
  callback?: (row: unknown, index: number) => void,
  requestedColumns: ReadonlyArray<string> | null = null
): WASMStreamParser {
  const st = createWASMParseState(
    scanner,
    EMPTY_U8,
    0,
    hasHeader,
    initialHeaders,
    callback,
    requestedColumns,
    null
  );
  let pending: Uint8Array = EMPTY_U8;
  let pendingLen = 0;
  let scanned = 0;

  function reserve(size: number): void {
    if (pending.length >= size) {return;}
    const next = allocBytes(Math.max(256, size, pending.length * 2));
    if (pendingLen > 0) {next.set(pending.subarray(0, pendingLen));}
    pending = next;
  }

  function consume(bytes: Uint8Array, length: number): void {
    // A final CR or quote needs one byte of lookahead. Earlier events can
    // already inspect that final byte, for example to recognize doubled quotes.
    const view = asBufferView(bytes);
    const tail = view[length - 1];
    const end = tail === 13 || tail === 34 ? length - 1 : length;
    st.bytes = view;
    st.totalLen = length;
    processWASMRange(st, scanner, delimCode, castBool, compiledCasts, scanned, end);

    // Keep the unfinished field for decoding, but scan each event only once.
    const fieldStart = st.state === STATE_CELL_START ? st.cellStart : st.contentStart;
    // Projection needs only the quote state and deferred lookahead byte of
    // an omitted field. Its start still distinguishes an empty row at EOF.
    const keepFrom = isOmittedField(st, compiledCasts) ? end : Math.max(0, Math.min(fieldStart, end));
    const keepLen = length - keepFrom;
    if (keepLen > 0) {
      if (bytes === pending) {
        if (keepFrom > 0) {pending.copyWithin(0, keepFrom, length);}
      } else {
        reserve(keepLen);
        pending.set(bytes.subarray(keepFrom, length));
      }
    }
    pendingLen = keepLen;
    scanned = end - keepFrom;
    st.cellStart -= keepFrom;
    st.contentStart -= keepFrom;
    st.contentEnd -= keepFrom;
    st.tailStart -= keepFrom;
    st.skipPos = st.skipPos >= keepFrom ? st.skipPos - keepFrom : -1;
    st.bytes = EMPTY_U8;
    st.totalLen = 0;
  }

  function append(chunk: Uint8Array): void {
    const length = pendingLen + chunk.length;
    reserve(length);
    pending.set(chunk, pendingLen);
    consume(pending, length);
  }

  return {
    push(chunk: Uint8Array): void {
      if (chunk.length === 0) {return;}
      if (pendingLen > 0) {
        // Complete the boundary row in owned memory. When this physical LF is
        // quoted, consume() retains the partial field and append() resumes it.
        if (chunk.length > 4096) {
          let lf = -1;
          for (let i = 0; i < 1024; i++) {
            if (chunk[i] === 10) {
              lf = i;
              break;
            }
          }
          if (lf !== -1) {
            append(chunk.subarray(0, lf + 1));
            chunk = chunk.subarray(lf + 1);
          }
        }
        if (pendingLen > 0) {
          append(chunk);
          return;
        }
      }
      consume(chunk, chunk.length);
    },

    finish(): Array<unknown> | undefined {
      st.bytes = pending;
      st.totalLen = pendingLen;
      processWASMRange(st, scanner, delimCode, castBool, compiledCasts, scanned, pendingLen);
      const result = finalizeWASMParseState(st, castBool, compiledCasts) as Array<unknown> | undefined;
      pending = EMPTY_U8;
      st.bytes = EMPTY_U8;
      return result;
    },
  };
}

/**
 * Pure TypeScript Uint8Array parser (used for small buffers, custom multi-char delimiters,
 * and automatic fallback when WASM SIMD128 is unavailable).
 */
function emptyByteResult(
  options: ResolvedParseOptions,
  callback: ((row: unknown, index: number) => void) | undefined
): Array<unknown> | CSVColumnarResult | Array<CSVColumnData> | undefined {
  if (callback) {return undefined;}
  if (options.layout !== "columns" || options.header === false) {return [];}
  const col = new ColumnarCollector(true, options.cast !== false);
  if (Array.isArray(options.header)) {
    const projection = options.columns ? createColumnProjection(options.header, options.columns) : null;
    col.initHeaders(options.header, projection);
  }
  return col.finish();
}

export function parseBytesJS(
  rawBytes: Uint8Array,
  options: ResolvedParseOptions,
  deserialize: CSVDeserializeMap,
  callback?: (row: unknown, index: number) => void,
  byteRowMode = false
): unknown {
  const bytes = stripBOMBytes(rawBytes);
  const hasHeader = options.header === true || Array.isArray(options.header);
  const initialHeaders = Array.isArray(options.header) ? options.header : null;
  const requestedColumns = hasHeader && options.columns !== undefined ? options.columns : null;
  const isColumnar = !callback && options.layout === "columns";

  if (isBlankBytes(bytes)) {return emptyByteResult(options, callback);}

  const len = bytes.length;
  const delimBytes = new TextEncoder().encode(options.cellDelimiter);
  const delimLen = delimBytes.length;
  // The SIMD scanner gives quote events precedence over the cell delimiter.
  const delim0 = byteRowMode && delimBytes[0] === 34 ? -1 : delimBytes[0]!;
  const nlBytes = new TextEncoder().encode(options.lineDelimiter);
  const nlLen = nlBytes.length;
  const nl0 = nlBytes[0]!;
  const standardNewline =
    options.lineDelimiter === "\r\n" ||
    options.lineDelimiter === "\n" ||
    options.lineDelimiter === "\r";

  const compiledCasts = compileParseCasts(options.cast, deserialize);
  const castBool = options.cast !== false && compiledCasts === null;
  const columnar = isColumnar ? new ColumnarCollector(hasHeader, castBool || compiledCasts !== null) : null;

  const out: Array<unknown> | null = callback || columnar !== null ? null : [];
  let headers: Array<string> | null = initialHeaders ? initialHeaders.slice() : null;
  let needHeader = hasHeader && headers === null;
  let projection: ColumnProjection | null =
    headers !== null && requestedColumns !== null
      ? createColumnProjection(headers, requestedColumns)
      : null;
  let rowBuilder: ObjectRowBuilder | null =
    headers !== null
      ? projection !== null
        ? createProjectedObjectRowBuilder(projection)
        : createObjectRowBuilder(headers)
      : null;
  if (columnar !== null && headers !== null) {
    columnar.initHeaders(headers, projection);
  }
  let headerLen = headers ? headers.length : 0;

  let pos = 0;
  let rowIndex = 0;

  const matchesAt = (offset: number, pattern: Uint8Array): boolean => {
    if (offset + pattern.length > len) {return false;}
    for (let i = 1; i < pattern.length; i++) {
      if (bytes[offset + i] !== pattern[i]) {return false;}
    }
    return true;
  };

  while (pos < len) {
    if (standardNewline) {
      const b = bytes[pos]!;
      if (b === 10 && !(byteRowMode && delim0 === 10)) {
        pos++;
        continue;
      }
      if (b === 13 && !(byteRowMode && delim0 === 13)) {
        pos += pos + 1 < len && bytes[pos + 1] === 10 ? 2 : 1;
        continue;
      }
    } else if (bytes[pos] === nl0 && matchesAt(pos, nlBytes)) {
      pos += nlLen;
      continue;
    }

    const row: Array<unknown> = [];
    let col = 0;

    while (true) {
      const start = pos;
      let quoted: string | undefined;
      if (bytes[pos] === 34) {
        const contentStart = ++pos;
        let hasEscaped = false;
        for (;;) {
          const quote = bytes.indexOf(34, pos);
          if (quote < 0) {
            quoted = decodeQuotedBytes(bytes, contentStart, len, hasEscaped, decodeUTF8);
            pos = len;
            break;
          }
          if (bytes[quote + 1] !== 34) {
            quoted = decodeQuotedBytes(bytes, contentStart, quote, hasEscaped, decodeUTF8);
            pos = quote + 1;
            break;
          }
          hasEscaped = true;
          pos = quote + 2;
        }
      }

      // Quoted cells can have a literal tail after the closing quote.
      // Both tails and unquoted cells end at the same delimiter.
      const tailStart = pos;
      let next = len;
      let rowEnd = true;
      while (pos < len) {
        const byte = bytes[pos]!;
        if (byte === delim0 && (delimLen === 1 || matchesAt(pos, delimBytes))) {
          next = pos + delimLen;
          rowEnd = false;
          break;
        }
        if (standardNewline ? byte === 10 || byte === 13 : byte === nl0 && matchesAt(pos, nlBytes)) {
          next = pos + (standardNewline ? (byte === 13 && bytes[pos + 1] === 10 ? 2 : 1) : nlLen);
          break;
        }
        pos++;
      }

      // Limited byte rows follow the stream reader: projection skips delimited
      // cells, while the final unterminated cell still goes through its cast.
      if (byteRowMode && projection !== null && !projection.keepMask[col] && pos < len) {
        row.push(undefined);
      } else if (quoted === undefined && castBool && !needHeader) {
        row.push(castUnquotedBytes(bytes, start, pos, decodeUTF8));
      } else {
        const raw = quoted === undefined ? decodeUTF8(bytes, start, pos)
          : tailStart < pos ? quoted + decodeUTF8(bytes, tailStart, pos) : quoted;
        row.push(!needHeader && compiledCasts !== null && col < compiledCasts.length ? compiledCasts[col]!(raw) : raw);
      }
      pos = next;
      col++;
      if (rowEnd) {break;}
    }

    if (needHeader) {
      headers = row as Array<string>;
      headerLen = headers.length;
      if (requestedColumns !== null) {
        projection = createColumnProjection(headers, requestedColumns);
        rowBuilder = createProjectedObjectRowBuilder(projection);
      } else {
        rowBuilder = createObjectRowBuilder(headers);
      }
      if (columnar !== null) {
        columnar.initHeaders(headers, projection);
      }
      needHeader = false;
      continue;
    }

    if (columnar !== null) {
      columnar.pushRow(row, row.length);
    } else if (rowBuilder !== null) {
      while (row.length < headerLen) {row.push(undefined);}
      const obj = rowBuilder(row);
      if (out !== null) {out.push(obj);}
      else {callback!(obj, rowIndex++);}
    } else {
      if (out !== null) {out.push(row);}
      else {callback!(row, rowIndex++);}
    }
  }

  return columnar !== null ? columnar.finish() : (out ?? undefined);
}

// With mostly multibyte text, decoding each field separately dominates row
// construction. Bound the temporary full-file string and sample across the
// input so a localized name or an ASCII header cannot decide the route alone.
function hasDenseUTF8(bytes: Uint8Array): boolean {
  if (bytes.length < WASM_CHUNK_SIZE || bytes.length > 32 * 1024 * 1024) {return false;}
  const stride = Math.floor(bytes.length / 64);
  let multibyte = 0;
  for (let i = stride >>> 1; i < stride * 64; i += stride) {
    if (bytes[i]! >= 128) {multibyte++;}
  }
  return multibyte >= 32;
}

export function parseBytes(
  rawBytes: Uint8Array,
  options: ResolvedParseOptions,
  deserialize: CSVDeserializeMap,
  callback?: (row: unknown, index: number) => void,
  byteRowMode = false
): unknown {
  const bytes = stripBOMBytes(rawBytes);
  const hasHeader = options.header === true || Array.isArray(options.header);
  const initialHeaders = Array.isArray(options.header) ? options.header : null;
  const requestedColumns = hasHeader && options.columns !== undefined ? options.columns : null;
  const isColumnar = !callback && options.layout === "columns";

  if (isBlankBytes(bytes)) {return emptyByteResult(options, callback);}

  const standardNewline =
    options.lineDelimiter === "\r\n" ||
    options.lineDelimiter === "\n" ||
    options.lineDelimiter === "\r";

  const standard = standardNewline && options.cellDelimiter.length === 1 && options.cellDelimiter.charCodeAt(0) < 128;
  if (bytes.length < WASM_CROSSOVER_BYTES) {
    if (!byteRowMode || rawBytes.length < 3) {
      return parseString(UTF8_DECODER.decode(bytes), options, deserialize, callback);
    }
    // The byte scanner strips field-leading BOMs. Its scalar counterpart can do
    // the same for short callback inputs without initializing the WASM module.
    if (standard && !isWASMSIMDKnownUnavailable()) {return parseBytesJS(rawBytes, options, deserialize, callback, true);}
  } else if (standard) {
    if (!callback && !isColumnar && requestedColumns === null &&
        !Array.isArray(options.cast) && hasDenseUTF8(bytes)) {
      const text = UTF8_DECODER.decode(rawBytes);
      // The byte readers also recognize a BOM at the start of individual cells.
      if (!text.includes("\uFEFF")) {return parseString(text, options, deserialize);}
    }
    const scanner = getWASMSIMDScanner();
    if (scanner !== null) {
      const compiledCasts = compileParseCasts(options.cast, deserialize);
      const castBool = options.cast !== false && compiledCasts === null;
      const columnar = isColumnar ? new ColumnarCollector(hasHeader, castBool || compiledCasts !== null) : null;
      return parseBytesWithWASM(
        bytes,
        scanner,
        options.cellDelimiter.charCodeAt(0),
        hasHeader,
        initialHeaders,
        castBool,
        compiledCasts,
        callback,
        requestedColumns,
        columnar
      );
    }
  }

  if (byteRowMode) {
    // Pull the next block only after callbacks have consumed the previous one.
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let offset = 0;
    return parseStringRows("", options, deserialize, callback, () => {
      if (offset === bytes.length) {return undefined;}
      const end = Math.min(offset + 262_144, bytes.length);
      const text = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.length });
      offset = end;
      return text;
    });
  }
  return parseBytesJS(rawBytes, options, deserialize, callback);
}

export const CELL_NUM = 0xff_ff_ff_fc;
export const CELL_FALSE = 0xff_ff_ff_fd;
export const CELL_TRUE = 0xff_ff_ff_fe;
export const CELL_UNDEF = 0xff_ff_ff_ff;

export interface PackedRowsSlice {
  rowCount: number;
  strBuf: ArrayBuffer;
  strLen: number;
  strIsAscii: boolean;
  cellMeta: Uint32Array;
  cellCount: number;
  numValues: Float64Array;
  numCount: number;
  rowCols: Uint32Array | null;
  expectedCols: number;
}

/**
 * Single-pass byte-to-packed-rows parser for worker_threads parallel row-object mode.
 * Unescapes quoted fields directly into a pre-sized flat byte buffer (zero reallocations)
 * so workers can transfer raw ArrayBuffers zero-copy back to the main thread.
 */
export function parseRowsSlicePacked(
  src: Uint8Array,
  start: number,
  end: number,
  delimCode: number,
  cast: boolean,
  headerLen: number,
  isHeaderMode: boolean,
  estimatedRows: number
): PackedRowsSlice {
  const sliceLen = Math.max(0, end - start);
  const strSlow = HAS_NODE_BUFFER && sliceLen >= 4096 ? Buffer.allocUnsafeSlow(sliceLen) : null;
  const useSlow =
    strSlow !== null && strSlow.byteOffset === 0 && strSlow.buffer.byteLength === sliceLen;
  const strBuf = useSlow ? (strSlow.buffer) : new ArrayBuffer(Math.max(64, sliceLen));
  const strU8 = useSlow ? strSlow : new Uint8Array(strBuf);

  const initCols = headerLen > 0 ? headerLen : 4;
  let cellMeta = new Uint32Array(Math.max(256, estimatedRows * initCols));
  let numValues = new Float64Array(cast ? Math.max(64, estimatedRows) : 0);
  let rowCols: Uint32Array | null = null;
  let expectedCols = headerLen;

  let strPos = 0;
  let asciiOr = 0;
  let cellIdx = 0;
  let numIdx = 0;
  let rowCount = 0;

  let p = start;
  let col = 0;
  let hadDelim = false;

  const ensureMeta = (need: number): void => {
    if (cellIdx + need <= cellMeta.length) {return;}
    let cap = cellMeta.length;
    while (cap < cellIdx + need) {cap *= 2;}
    const next = new Uint32Array(cap);
    next.set(cellMeta);
    cellMeta = next;
  };

  const ensureNum = (): void => {
    if (numIdx < numValues.length) {return;}
    const next = new Float64Array(Math.max(64, numValues.length * 2));
    next.set(numValues);
    numValues = next;
  };

  const finishRow = (): void => {
    if (isHeaderMode) {
      if (col < headerLen) {
        ensureMeta(headerLen - col);
        while (col < headerLen) {
          cellMeta[cellIdx++] = CELL_UNDEF;
          col++;
        }
      }
    } else {
      if (expectedCols === 0) {
        expectedCols = col;
      } else if (col !== expectedCols && rowCols === null) {
        rowCols = new Uint32Array(Math.max(64, estimatedRows, rowCount + 1));
        rowCols.fill(expectedCols, 0, rowCount);
      }
      if (rowCols !== null) {
        if (rowCount >= rowCols.length) {
          const next = new Uint32Array(rowCols.length * 2);
          next.set(rowCols);
          rowCols = next;
        }
        rowCols[rowCount] = col;
      }
    }
    rowCount++;
    col = 0;
    hadDelim = false;
  };

  while (p < end) {
    const b = src[p]!;

    // Skip blank lines at start of row
    if (col === 0 && !hadDelim && (b === 10 || b === 13)) {
      if (b === 13 && p + 1 < end && src[p + 1] === 10) {p += 2;}
      else {p++;}
      continue;
    }

    const discard = isHeaderMode && col >= headerLen;

    if (b === 34) {
      // Quoted field: single-pass scan + unescape directly into strU8
      p++;
      const strStart = strPos;
      const savedAsciiOr = asciiOr;
      let closed = false;
      const limit = end - 4;
      while (p <= limit) {
        const b0 = src[p]!;
        const b1 = src[p + 1]!;
        const b2 = src[p + 2]!;
        const b3 = src[p + 3]!;
        if (b0 !== 34 && b1 !== 34 && b2 !== 34 && b3 !== 34) {
          strU8[strPos] = b0;
          strU8[strPos + 1] = b1;
          strU8[strPos + 2] = b2;
          strU8[strPos + 3] = b3;
          asciiOr |= b0 | b1 | b2 | b3;
          strPos += 4;
          p += 4;
          continue;
        }
        if (b0 === 34) {
          if (b1 === 34) {
            strU8[strPos++] = 34;
            p += 2;
            continue;
          }
          p++;
          closed = true;
          break;
        }
        strU8[strPos++] = b0;
        asciiOr |= b0;
        if (b1 === 34) {
          p += 1;
          continue;
        }
        strU8[strPos++] = b1;
        asciiOr |= b1;
        if (b2 === 34) {
          p += 2;
          continue;
        }
        strU8[strPos++] = b2;
        asciiOr |= b2;
        p += 3;
      }
      if (!closed) {
        while (p < end) {
          const c = src[p++]!;
          if (c === 34) {
            if (p < end && src[p] === 34) {
              strU8[strPos++] = 34;
              p++;
              continue;
            }
            break;
          }
          strU8[strPos++] = c;
          asciiOr |= c;
        }
      }

      // Copy any rare trailing characters after closing quote before delimiter/newline
      let isRowEnd = true;
      while (p < end) {
        const c = src[p]!;
        if (c === delimCode) {
          p++;
          isRowEnd = false;
          hadDelim = true;
          break;
        }
        if (c === 10) {
          p++;
          break;
        }
        if (c === 13) {
          if (p + 1 < end && src[p + 1] === 10) {p += 2;}
          else {p++;}
          break;
        }
        strU8[strPos++] = c;
        asciiOr |= c;
        p++;
      }

      if (discard) {
        strPos = strStart;
        asciiOr = savedAsciiOr;
      } else {
        ensureMeta(1);
        cellMeta[cellIdx++] = strPos - strStart;
      }
      col++;
      if (isRowEnd) {
        finishRow();
      }
      continue;
    }

    // Unquoted field: scan to delimCode, LF, CR, or end
    const cellStart = p;
    let isRowEnd = true;
    while (p < end) {
      const c = src[p]!;
      if (c === delimCode) {
        isRowEnd = false;
        break;
      }
      if (c === 10 || c === 13) {
        break;
      }
      p++;
    }
    const cellEnd = p;
    if (p < end) {
      const sep = src[p]!;
      if (sep === delimCode) {
        p++;
        hadDelim = true;
      } else if (sep === 13 && p + 1 < end && src[p + 1] === 10) {
        p += 2;
      } else {
        p++;
      }
    }

    if (!discard) {
      ensureMeta(1);
      const cellLen = cellEnd - cellStart;
      if (cellLen === 0) {
        cellMeta[cellIdx++] = 0;
      } else {
        let casted = false;
        if (cast) {
          const lead = CAST_LEAD[src[cellStart]!]!;
          if (lead === 1) {
            const last = src[cellEnd - 1]!;
            if ((last >= 48 && last <= 57) || last === 46) {
              const num = parseNumberFromBytes(src, cellStart, cellEnd);
              if (num !== undefined) {
                ensureNum();
                numValues[numIdx++] = num;
                cellMeta[cellIdx++] = CELL_NUM;
                casted = true;
              }
            }
          } else if (lead === 2) {
            const bool = parseBooleanFromBytes(src, cellStart, cellEnd);
            if (bool !== undefined) {
              cellMeta[cellIdx++] = bool ? CELL_TRUE : CELL_FALSE;
              casted = true;
            }
          }
        }
        if (!casted) {
          for (let i = cellStart; i < cellEnd; i++) {
            const c = src[i]!;
            strU8[strPos++] = c;
            asciiOr |= c;
          }
          cellMeta[cellIdx++] = cellLen;
        }
      }
    }
    col++;
    if (isRowEnd) {
      finishRow();
    }
  }

  // Trailing delimiter at EOF (e.g. "a,b,") emits a final empty field
  if (hadDelim) {
    if (!(isHeaderMode && col >= headerLen)) {
      ensureMeta(1);
      cellMeta[cellIdx++] = 0;
    }
    col++;
    finishRow();
  }

  return {
    rowCount,
    strBuf,
    strLen: strPos,
    strIsAscii: (asciiOr & 0x80) === 0,
    cellMeta,
    cellCount: cellIdx,
    numValues,
    numCount: numIdx,
    rowCols,
    expectedCols,
  };
}
