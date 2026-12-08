import type { ResolvedEncodeOptions } from "./types";

const QUOTE_REGEX = /"/g;
const HAS_NODE_BUFFER = typeof Buffer !== "undefined";
const MAX_RETAINED_SCRATCH = 262_144;
let quoteInScratch: Buffer | undefined;
let quoteOutScratch: Buffer | undefined;

function getQuoteInScratch(need: number): Buffer {
  if (need > MAX_RETAINED_SCRATCH) {return Buffer.allocUnsafe(need);}
  if (quoteInScratch === undefined || quoteInScratch.length < need) {
    quoteInScratch = Buffer.allocUnsafe(Math.min(MAX_RETAINED_SCRATCH, Math.max(65_536, need)));
  }
  return quoteInScratch;
}

function getQuoteOutScratch(need: number): Buffer {
  if (need > MAX_RETAINED_SCRATCH) {return Buffer.allocUnsafe(need);}
  if (quoteOutScratch === undefined || quoteOutScratch.length < need) {
    quoteOutScratch = Buffer.allocUnsafe(Math.min(MAX_RETAINED_SCRATCH, Math.max(131_072, need)));
  }
  return quoteOutScratch;
}

function escapeLongQuotes(str: string): string {
  const len = str.length;
  const inBuf = getQuoteInScratch(len * 3);
  const n = inBuf.write(str, 0, "utf8");
  const isAscii = n === len;
  if (!isAscii) {
    const wf = (str as string & { isWellFormed?: () => boolean }).isWellFormed;
    if (typeof wf !== "function" || !wf.call(str)) {
      return str.replaceAll(QUOTE_REGEX, '""');
    }
  }
  const outBuf = getQuoteOutScratch(n * 2);
  let p = 0;
  for (let i = 0; i < n; i++) {
    const c = inBuf[i]!;
    outBuf[p++] = c;
    if (c === 34) {outBuf[p++] = 34;}
  }
  return outBuf.toString(isAscii ? "latin1" : "utf8", 0, p);
}

export function extractObjectKeys(
  sample: unknown,
  header: ResolvedEncodeOptions["header"],
  arrayRows = Array.isArray(sample),
  explicitObjectKeys?: ReadonlyArray<string> | null
): Array<string> | null {
  if (arrayRows || sample === null || sample === undefined || typeof sample !== "object") {
    return null;
  }
  const keys =
    explicitObjectKeys ?? (Array.isArray(header) ? (header as ReadonlyArray<string>) : undefined);
  return keys === undefined ? Object.keys(sample) : keys.slice();
}

export function escapeQuotesAt(str: string, first: number): string {
  const second = str.indexOf('"', first + 1);
  if (second === -1) {return str.slice(0, first + 1) + str.slice(first);}
  if (str.indexOf('"', second + 1) === -1) {
    return str.slice(0, first + 1) + str.slice(first, second + 1) + str.slice(second);
  }
  if (HAS_NODE_BUFFER && str.length >= 256) {
    return escapeLongQuotes(str);
  }
  return str.replaceAll(QUOTE_REGEX, '""');
}

export function escapeQuotes(str: string): string {
  const first = str.indexOf('"');
  return first === -1 ? str : escapeQuotesAt(str, first);
}

function writeUtf8QuotedSlow(
  buf: Uint8Array,
  p: number,
  s: string,
  startIdx: number,
  delimCode: number
): number {
  const len = s.length;
  if (startIdx < 0) {
    if (s.indexOf('"') === -1) {
      p += Buffer.isBuffer(buf)
        ? buf.write(s, p, "utf8")
        : Buffer.from(buf.buffer, buf.byteOffset + p, buf.byteLength - p).write(s, 0, "utf8");
      buf[p++] = 34;
      buf[p++] = delimCode;
      return p;
    }
    if (len >= 128) {
      const inBuf = getQuoteInScratch(len * 3);
      const n = inBuf.write(s, 0, "utf8");
      for (let i = 0; i < n; i++) {
        const c = inBuf[i]!;
        buf[p++] = c;
        if (c === 34) {buf[p++] = 34;}
      }
      buf[p++] = 34;
      buf[p++] = delimCode;
      return p;
    }
    startIdx = 0;
  }
  for (let i = startIdx; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 128) {
      buf[p++] = c;
      if (c === 34) {buf[p++] = 34;}
    } else if (c < 2048) {
      buf[p++] = 0xc0 | (c >> 6);
      buf[p++] = 0x80 | (c & 0x3f);
    } else if (c >= 0xd8_00 && c <= 0xdb_ff && i + 1 < len) {
      const c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xdc_00 && c2 <= 0xdf_ff) {
        const cp = 0x1_00_00 + (((c - 0xd8_00) << 10) | (c2 - 0xdc_00));
        buf[p++] = 0xf0 | (cp >> 18);
        buf[p++] = 0x80 | ((cp >> 12) & 0x3f);
        buf[p++] = 0x80 | ((cp >> 6) & 0x3f);
        buf[p++] = 0x80 | (cp & 0x3f);
        i++;
      } else {
        buf[p++] = 0xef;
        buf[p++] = 0xbf;
        buf[p++] = 0xbd;
      }
    } else if (c >= 0xd8_00 && c <= 0xdf_ff) {
      buf[p++] = 0xef;
      buf[p++] = 0xbf;
      buf[p++] = 0xbd;
    } else {
      buf[p++] = 0xe0 | (c >> 12);
      buf[p++] = 0x80 | ((c >> 6) & 0x3f);
      buf[p++] = 0x80 | (c & 0x3f);
    }
  }
  buf[p++] = 34;
  buf[p++] = delimCode;
  return p;
}

/**
 * Writes a quoted RFC 4180 UTF-8 string cell plus trailing 1-byte ASCII delimiter directly
 * into `buf` at offset `p`. Caller must ensure `p + s.length * 3 + 3 <= buf.length`.
 */
export function writeUtf8Quoted(
  buf: Uint8Array,
  p: number,
  s: string,
  delimCode: number
): number {
  const len = s.length;
  buf[p++] = 34;
  if (HAS_NODE_BUFFER && len >= 48) {
    return writeUtf8QuotedSlow(buf, p, s, -1, delimCode);
  }
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 128) {
      buf[p++] = c;
      if (c === 34) {buf[p++] = 34;}
    } else {
      return writeUtf8QuotedSlow(buf, p, s, i, delimCode);
    }
  }
  buf[p++] = 34;
  buf[p++] = delimCode;
  return p;
}

export function encodeHeaderRow(headers: ReadonlyArray<string>, delim: string): string {
  if (headers.length === 0) {return "";}
  const boundary = '"' + delim + '"';
  let line = '"' + escapeQuotes(String(headers[0]!));
  for (let i = 1; i < headers.length; i++) {
    line += boundary + escapeQuotes(String(headers[i]!));
  }
  return line + '"';
}

export function escapeTemplateText(s: string): string {
  // A template preserves LF and Unicode line separators, but normalizes bare CR.
  return s.replaceAll(/[\\`$]/g, String.raw`\$&`).replaceAll('\r', String.raw`\r`);
}

// 2-digit ASCII table "000102...99" for zero-allocation int32 formatting.
let digits2: Uint8Array | undefined;
let intTmp: Uint8Array | undefined;

export function initInt32Table(): Uint8Array {
  if (digits2 === undefined) {
    digits2 = new Uint8Array(200);
    for (let i = 0; i < 100; i++) {
      digits2[i * 2] = 48 + ((i / 10) | 0);
      digits2[i * 2 + 1] = 48 + (i % 10);
    }
    intTmp = new Uint8Array(12);
  }
  return digits2;
}

export function writeInt32(buf: Uint8Array, p: number, v: number, delimCode: number): number {
  const d2 = digits2 ?? initInt32Table();
  let u: number;
  if (v < 0) {
    buf[p++] = 45;
    u = -v >>> 0;
  } else {
    u = v >>> 0;
  }
  if (u < 10) {
    buf[p++] = 48 + u;
    buf[p++] = delimCode;
    return p;
  }
  if (u < 100) {
    const i = u << 1;
    buf[p++] = d2[i]!;
    buf[p++] = d2[i + 1]!;
    buf[p++] = delimCode;
    return p;
  }
  const tmp = intTmp!;
  let t = 12;
  while (u >= 100) {
    const q = (u / 100) | 0;
    const r = (u - q * 100) << 1;
    u = q;
    tmp[--t] = d2[r + 1]!;
    tmp[--t] = d2[r]!;
  }
  if (u >= 10) {
    const r = u << 1;
    buf[p++] = d2[r]!;
    buf[p++] = d2[r + 1]!;
  } else {
    buf[p++] = 48 + u;
  }
  while (t < 12) {
    buf[p++] = tmp[t++]!;
  }
  buf[p++] = delimCode;
  return p;
}

export const F64_CACHE_BITS = 13;
export const F64_CACHE_SLOTS = 1 << F64_CACHE_BITS;
export const F64_MISS_LIMIT = 2048;

let f64HashF: Float64Array | undefined;
let f64HashU: Uint32Array | undefined;

export function hashF64Slot(v: number): number {
  if (f64HashF === undefined) {
    f64HashF = new Float64Array(1);
    f64HashU = new Uint32Array(f64HashF.buffer);
  }
  f64HashF[0] = v;
  return Math.imul(f64HashU![0]! ^ f64HashU![1]!, 0x9e_37_79_b1) >>> (32 - F64_CACHE_BITS);
}

export interface F64ByteCache {
  readonly keys: Float64Array;
  readonly words: Uint32Array;
  readonly lens: Uint8Array;
  colMiss: Int32Array;
  delimCode: number;
}

let sharedF64Cache: F64ByteCache | undefined;
let sharedF64InUse = false;

function createF64Cache(delimCode: number, width: number): F64ByteCache {
  initInt32Table();
  if (f64HashF === undefined) {
    f64HashF = new Float64Array(1);
    f64HashU = new Uint32Array(f64HashF.buffer);
  }
  return {
    keys: new Float64Array(F64_CACHE_SLOTS).fill(Number.NaN),
    words: new Uint32Array(F64_CACHE_SLOTS * 6),
    lens: new Uint8Array(F64_CACHE_SLOTS),
    colMiss: new Int32Array(width),
    delimCode,
  };
}

export function acquireF64Cache(delimCode: number, width: number): F64ByteCache {
  if (sharedF64InUse) {
    return createF64Cache(delimCode, width);
  }
  sharedF64InUse = true;
  if (sharedF64Cache === undefined) {
    sharedF64Cache = createF64Cache(delimCode, width);
    return sharedF64Cache;
  }
  if (sharedF64Cache.delimCode !== delimCode) {
    sharedF64Cache.keys.fill(Number.NaN);
    sharedF64Cache.delimCode = delimCode;
  }
  if (sharedF64Cache.colMiss.length < width) {
    sharedF64Cache.colMiss = new Int32Array(width);
  } else {
    sharedF64Cache.colMiss.fill(0, 0, width);
  }
  return sharedF64Cache;
}

export function releaseF64Cache(cache: F64ByteCache): void {
  if (cache === sharedF64Cache) {
    sharedF64InUse = false;
  }
}

export function writeF64Cached(
  cache: F64ByteCache,
  buf: Uint8Array,
  view: DataView,
  p: number,
  v: number,
  colIdx: number
): number {
  const delimCode = cache.delimCode;
  if ((v | 0) === v) {
    return writeInt32(buf, p, v, delimCode);
  }
  if (Number.isNaN(v)) {
    buf[p] = 78;
    buf[p + 1] = 97;
    buf[p + 2] = 78;
    buf[p + 3] = delimCode;
    return p + 4;
  }
  const colMiss = cache.colMiss;
  const canCache = colMiss[colIdx]! < F64_MISS_LIMIT;
  let slot = 0;
  if (canCache) {
    f64HashF![0] = v;
    slot = Math.imul(f64HashU![0]! ^ f64HashU![1]!, 0x9e_37_79_b1) >>> (32 - F64_CACHE_BITS);
    const f64Keys = cache.keys;
    if (f64Keys[slot] === v && (v !== 0 || Object.is(f64Keys[slot], v))) {
      const f64Words = cache.words;
      const base = slot * 6;
      const len = cache.lens[slot]!;
      view.setUint32(p, f64Words[base]!, true);
      view.setUint32(p + 4, f64Words[base + 1]!, true);
      view.setUint32(p + 8, f64Words[base + 2]!, true);
      if (len > 12) {
        view.setUint32(p + 12, f64Words[base + 3]!, true);
        view.setUint32(p + 16, f64Words[base + 4]!, true);
        view.setUint32(p + 20, f64Words[base + 5]!, true);
      }
      if (colMiss[colIdx]! > 0) {colMiss[colIdx]!--;}
      return p + len;
    }
    colMiss[colIdx]!++;
  }
  const s = String(v);
  const sLen = s.length;
  for (let i = 0; i < sLen; i++) {buf[p + i] = s.charCodeAt(i);}
  buf[p + sLen] = delimCode;
  const total = sLen + 1;
  if (canCache && total <= 24) {
    const f64Words = cache.words;
    const base = slot * 6;
    f64Words[base] = view.getUint32(p, true);
    f64Words[base + 1] = view.getUint32(p + 4, true);
    f64Words[base + 2] = view.getUint32(p + 8, true);
    if (total > 12) {
      f64Words[base + 3] = view.getUint32(p + 12, true);
      f64Words[base + 4] = view.getUint32(p + 16, true);
      f64Words[base + 5] = view.getUint32(p + 20, true);
    }
    cache.lens[slot] = total;
    cache.keys[slot] = v;
  }
  return p + total;
}

export type F64ByteWriter = (
  buf: Uint8Array,
  view: DataView,
  p: number,
  v: number,
  colIdx: number
) => number;

export function createF64ByteWriter(delimCode: number, width: number): F64ByteWriter {
  const cache = createF64Cache(delimCode, width);
  return (buf, view, p, v, colIdx) => writeF64Cached(cache, buf, view, p, v, colIdx);
}
