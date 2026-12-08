import type { ResolvedEncodeOptions } from "./types";

const QUOTE_REGEX = /"/g;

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

export function escapeQuotes(str: string): string {
  const first = str.indexOf('"');
  if (first === -1) {return str;}
  const second = str.indexOf('"', first + 1);
  if (second === -1) {return str.slice(0, first + 1) + str.slice(first);}
  if (str.indexOf('"', second + 1) === -1) {
    return str.slice(0, first + 1) + str.slice(first, second + 1) + str.slice(second);
  }
  return str.replaceAll(QUOTE_REGEX, '""');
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

export type F64ByteWriter = (
  buf: Uint8Array,
  view: DataView,
  p: number,
  v: number,
  colIdx: number
) => number;

export function createF64ByteWriter(delimCode: number, width: number): F64ByteWriter {
  initInt32Table();
  if (f64HashF === undefined) {
    f64HashF = new Float64Array(1);
    f64HashU = new Uint32Array(f64HashF.buffer);
  }
  const hashF = f64HashF;
  const hashU = f64HashU!;
  const f64Keys = new Float64Array(F64_CACHE_SLOTS).fill(Number.NaN);
  const f64Words = new Uint32Array(F64_CACHE_SLOTS * 6);
  const f64Lens = new Uint8Array(F64_CACHE_SLOTS);
  const colMiss = new Int32Array(width);

  return function writeFloat(
    buf: Uint8Array,
    view: DataView,
    p: number,
    v: number,
    colIdx: number
  ): number {
    if ((v | 0) === v) {
      return writeInt32(buf, p, v, delimCode);
    }
    if (colMiss[colIdx]! < F64_MISS_LIMIT) {
      hashF[0] = v;
      const slot = Math.imul(hashU[0]! ^ hashU[1]!, 0x9e_37_79_b1) >>> (32 - F64_CACHE_BITS);
      if (f64Keys[slot] === v && (v !== 0 || Object.is(f64Keys[slot], v))) {
        const base = slot * 6;
        const len = f64Lens[slot]!;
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
      const s = String(v);
      const sLen = s.length;
      for (let i = 0; i < sLen; i++) {buf[p + i] = s.charCodeAt(i);}
      buf[p + sLen] = delimCode;
      const total = sLen + 1;
      if (total <= 24 && !Number.isNaN(v)) {
        const base = slot * 6;
        f64Words[base] = view.getUint32(p, true);
        f64Words[base + 1] = view.getUint32(p + 4, true);
        f64Words[base + 2] = view.getUint32(p + 8, true);
        if (total > 12) {
          f64Words[base + 3] = view.getUint32(p + 12, true);
          f64Words[base + 4] = view.getUint32(p + 16, true);
          f64Words[base + 5] = view.getUint32(p + 20, true);
        }
        f64Lens[slot] = total;
        f64Keys[slot] = v;
      }
      return p + total;
    }
    const s = String(v);
    const sLen = s.length;
    for (let i = 0; i < sLen; i++) {buf[p + i] = s.charCodeAt(i);}
    buf[p + sLen] = delimCode;
    return p + sLen + 1;
  };
}
