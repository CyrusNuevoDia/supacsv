import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import {
  createF64ByteWriter,
  encodeHeaderRow,
  escapeQuotes,
  escapeTemplateText,
  F64_CACHE_SLOTS,
  hashF64Slot,
  writeInt32,
} from "../encode-fields";
import type { F64ByteWriter } from "../encode-fields";
import {
  createColumnarEncodeSession,
  createEncodeSession,
  DEFAULT_SERIALIZE,
  encodeUTF8,
  resolveEncodeOptions,
} from "../stringify";
import { parseRowsSlicePacked } from "../parse/bytes";
import type { PackedRowsSlice } from "../parse/bytes";
import { getWASMSIMDScanner } from "../parse/wasm-simd";
import type { CSVOptions, ResolvedEncodeOptions } from "../types";
import { createFileSlice, parseBytesPackedColumnar } from './string-column';
import type { PackedGroups, PackedInputReader, PackedSliceResult } from './string-column';
import { runSharedF64Lane } from "./shared-f64";
import { getCompiledPackerModule, getCompiledSharedPackerModule } from "./wasm-packer";

const HAS_NODE_BUFFER = typeof Buffer !== "undefined";
const USE_ROPE_CONCAT = (globalThis as Record<string, unknown>).Bun !== undefined;
const MAX_CACHED_F64_SAB_BYTES = 12 * 1024 * 1024;
let reusableF64Sab: SharedArrayBuffer | null = null;
const stashedEncoded = new Map<number, Uint8Array>();

const WORKER_JIT_MAX_COLS = 256;
const WORKER_JIT_TILE_COLS = 64;
const PACKED_NULL = 0xff_ff_ff_fc;
const PACKED_FALSE = 0xff_ff_ff_fd;
const PACKED_TRUE = 0xff_ff_ff_fe;
const PACKED_OTHER = 0xff_ff_ff_ff;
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

type PackedEncodeBatchFn = (
  numCols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  text: string,
  lengths: Uint32Array,
  other: ReadonlyArray<unknown> | undefined,
  rowCount: number,
  hdr: string,
  hasHdr: boolean,
  esc: (s: string) => string,
  fmt: typeof workerFormatDecimal
) => string;

const flatEncodeCache = new Map<string, FlatEncodeBatchFn>();
const packedEncodeCache = new Map<string, PackedEncodeBatchFn>();
const f64WriterCache = new Map<string, F64ByteWriter>();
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
  return tags.includes("f") || tags.includes("D") ? `\`${fast}\`` : `\`${slow}\``;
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
    const nlLit = JSON.stringify(nl);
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
      const parts = buildBatchRowParts(tags, delim, width, (i) => {
        const cm = colMap[i]!;
        return cm >= 0 ? `nc${cm}[r]` : `cells[si+${-1 - cm}]`;
      });
      const rowExpr = workerRowExpr(parts, tags);
      const ncInit = ncDecls.length ? `var ${ncDecls.join(",")};` : "";
      const body = USE_ROPE_CONCAT
        ? ncInit +
          `var r=0,si=0,out=hdr,nlStr=${nlLit};` +
          `if(!hasHdr&&rowCount>0){var ${parts.vars.join(",")};out=${rowExpr};r=1;si=${stride};}` +
          `while(r<rowCount){var stop=r+256;if(stop>rowCount)stop=rowCount;var chunk="";` +
          `for(;r<stop;r++,si+=${stride}){var ${parts.vars.join(",")};chunk+=nlStr+(${rowExpr});}` +
          `out+=chunk;}return out;`
        : ncInit +
          `var r=0,si=0,out=hdr,nlStr=${nlLit},buf=new Array(512);` +
          `while(r<rowCount){` +
          `var n=rowCount-r;if(n>512)n=512;` +
          `var prefix=r===0&&!hasHdr?"":nlStr;` +
          `for(var i=0;i<n;i++,r++,si+=${stride}){var ${parts.vars.join(",")};buf[i]=${rowExpr};}` +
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
      const body = USE_ROPE_CONCAT
        ? `return function(numCols,cells,rowCount,hdr,hasHdr,esc,fmt){` +
          `var r=0,si=0,out=hdr,nlStr=${nlLit};` +
          `if(!hasHdr&&rowCount>0){out=${joinExpr};r=1;si=${stride};}` +
          `while(r<rowCount){var stop=r+256;if(stop>rowCount)stop=rowCount;var chunk="";` +
          `for(;r<stop;r++,si+=${stride}){chunk+=nlStr+${joinExpr};}` +
          `out+=chunk;}return out;};`
        : `return function(numCols,cells,rowCount,hdr,hasHdr,esc,fmt){` +
          `var r=0,si=0,out=hdr,nlStr=${nlLit},buf=new Array(512);` +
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

function buildPackedRowParts(
  colMap: ReadonlyArray<number>,
  segStart: number,
  tags: string,
  delim: string,
  count: number,
  noQuotes: boolean,
  numExpr: (cm: number) => string
) {
  const dLit = escapeTemplateText(delim);
  const stmts: Array<string> = [];
  const guards: Array<string> = [];
  const fast = new Array<string>(count);
  const slow = new Array<string>(count);
  for (let i = 0; i < count; i++) {
    const cm = colMap[segStart + i]!;
    const tag = tags[i];
    let sep = i + 1 < count ? dLit : "";
    if (cm >= 0) {
      const v = `v${i}`;
      stmts.push(`var ${v}=${numExpr(cm)};`);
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
      } else {
        fast[i] = `\${${gen}}`;
      }
      fast[i] += sep;
      slow[i] = `\${${gen}}`;
    } else {
      const l = `l${i}`;
      const p = `p${i}`;
      const o = `o${i}`;
      stmts.push(
        `var ${l}=lengths[li++],${p}=pos,${o};if(${l}<${PACKED_NULL})pos+=${l};else if(${l}===${PACKED_OTHER})${o}=other[oi++];`
      );
      const slice = `text.slice(${p},${p}+${l})`;
      const strExpr = noQuotes ? slice : `esc(${slice})`;
      const slowGen = `(${l}<${PACKED_NULL}?'"'+${strExpr}+'"':${l}===${PACKED_TRUE}?'true':${l}===${PACKED_FALSE}?'false':${l}===${PACKED_OTHER}?${o}:'')`;
      if (tag === "s" || tag === "q") {
        guards.push(`${l}<${PACKED_NULL}`);
        fast[i] = `"\${${strExpr}}"`;
      } else if (tag === "b") {
        guards.push(`(${l}===${PACKED_TRUE}||${l}===${PACKED_FALSE})`);
        const suffix = i + 1 < count ? delim : "";
        sep = "";
        fast[i] = `\${${l}===${PACKED_TRUE}?${JSON.stringify("true" + suffix)}:${JSON.stringify("false" + suffix)}}`;
      } else {
        fast[i] = `\${${slowGen}}`;
      }
      fast[i] += sep;
      slow[i] = `\${${slowGen}}`;
    }
  }
  return { stmts: stmts.join(""), guards, fast: fast.join(""), slow: slow.join(dLit) };
}

function getPackedEncodeBatchFn(
  colMap: ReadonlyArray<number>,
  tags: string,
  delim: string,
  nl: string,
  noQuotes: boolean
): PackedEncodeBatchFn | null {
  const width = colMap.length;
  if (workerJitDisabled || width > WORKER_JIT_MAX_COLS) {return null;}
  const key = `${noQuotes ? 1 : 0}|${colMap.join(",")}|${tags}|${delim.length}:${delim}${nl}`;
  const cached = packedEncodeCache.get(key);
  if (cached !== undefined) {return cached;}
  try {
    let fn: PackedEncodeBatchFn;
    const nlLit = JSON.stringify(nl);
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
      const parts = buildPackedRowParts(colMap, 0, tags, delim, width, noQuotes, (cm) => `nc${cm}[r]`);
      const rowExpr = parts.guards.length > 0
        ? `(${parts.guards.join("&&")})?\`${parts.fast}\`:\`${parts.slow}\``
        : `\`${parts.fast}\``;
      const ncInit = ncDecls.length ? `var ${ncDecls.join(",")};` : "";
      const body = USE_ROPE_CONCAT
        ? ncInit +
          `var r=0,li=0,pos=0,oi=0,out=hdr,nlStr=${nlLit};` +
          `if(!hasHdr&&rowCount>0){${parts.stmts}out=${rowExpr};r=1;}` +
          `while(r<rowCount){var stop=r+256;if(stop>rowCount)stop=rowCount;var chunk="";` +
          `for(;r<stop;r++){${parts.stmts}chunk+=nlStr+(${rowExpr});}` +
          `out+=chunk;}return out;`
        : ncInit +
          `var r=0,li=0,pos=0,oi=0,out=hdr,nlStr=${nlLit},buf=new Array(512);` +
          `while(r<rowCount){` +
          `var n=rowCount-r;if(n>512)n=512;` +
          `var prefix=r===0&&!hasHdr?"":nlStr;` +
          `for(var i=0;i<n;i++,r++){${parts.stmts}buf[i]=${rowExpr};}` +
          `buf.length=n;out+=prefix+buf.join(nlStr);` +
          `}return out;`;
      fn = new Function(
        "numCols", "text", "lengths", "other", "rowCount", "hdr", "hasHdr", "esc", "fmt", body
      ) as PackedEncodeBatchFn;
    } else {
      const segFns: Array<unknown> = [];
      const segNames: Array<string> = [];
      for (let segStart = 0, sIdx = 0; segStart < width; segStart += WORKER_JIT_TILE_COLS, sIdx++) {
        const segLen = Math.min(WORKER_JIT_TILE_COLS, width - segStart);
        const segTags = tags.slice(segStart, segStart + segLen);
        const parts = buildPackedRowParts(
          colMap, segStart, segTags, delim, segLen, noQuotes, (cm) => `numCols[${cm}][r]`
        );
        const rowExpr = parts.guards.length > 0
          ? `(${parts.guards.join("&&")})?\`${parts.fast}\`:\`${parts.slow}\``
          : `\`${parts.fast}\``;
        segFns.push(
          new Function(
            "numCols", "text", "lengths", "other", "r", "st", "esc", "fmt",
            `var li=st[0],pos=st[1],oi=st[2];${parts.stmts}st[0]=li;st[1]=pos;st[2]=oi;return ${rowExpr};`
          )
        );
        segNames.push(`s${sIdx}`);
      }
      const joinExpr = segNames
        .map((n) => `${n}(numCols,text,lengths,other,r,st,esc,fmt)`)
        .join(`+${JSON.stringify(delim)}+`);
      const body = USE_ROPE_CONCAT
        ? `return function(numCols,text,lengths,other,rowCount,hdr,hasHdr,esc,fmt){` +
          `var r=0,st=new Int32Array(3),out=hdr,nlStr=${nlLit};` +
          `if(!hasHdr&&rowCount>0){out=${joinExpr};r=1;}` +
          `while(r<rowCount){var stop=r+256;if(stop>rowCount)stop=rowCount;var chunk="";` +
          `for(;r<stop;r++){chunk+=nlStr+${joinExpr};}` +
          `out+=chunk;}return out;};`
        : `return function(numCols,text,lengths,other,rowCount,hdr,hasHdr,esc,fmt){` +
          `var r=0,st=new Int32Array(3),out=hdr,nlStr=${nlLit},buf=new Array(512);` +
          `while(r<rowCount){` +
          `var n=rowCount-r;if(n>512)n=512;` +
          `var prefix=r===0&&!hasHdr?"":nlStr;` +
          `for(var i=0;i<n;i++,r++){buf[i]=${joinExpr};}` +
          `buf.length=n;out+=prefix+buf.join(nlStr);` +
          `}return out;};`;
      const factory = new Function(...segNames, body) as (...args: Array<unknown>) => PackedEncodeBatchFn;
      fn = factory(...segFns);
    }
    if (packedEncodeCache.size >= 64) {packedEncodeCache.delete(packedEncodeCache.keys().next().value!);}
    packedEncodeCache.set(key, fn);
    return fn;
  } catch {
    workerJitDisabled = true;
    return null;
  }
}

function unpackPackedColumns(
  numCols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  colMap: ReadonlyArray<number>,
  stride: number,
  rowCount: number,
  packedText: string,
  packedLengths: Uint32Array,
  packedOther: ReadonlyArray<unknown> | undefined
): Array<Float64Array | ReadonlyArray<unknown>> {
  const unpacked = new Array<Array<unknown>>(stride);
  for (let s = 0; s < stride; s++) {unpacked[s] = new Array<unknown>(rowCount);}
  let li = 0;
  let pos = 0;
  let oi = 0;
  for (let r = 0; r < rowCount; r++) {
    for (let s = 0; s < stride; s++) {
      const len = packedLengths[li++]!;
      if (len < PACKED_NULL) {
        unpacked[s]![r] = packedText.slice(pos, pos + len);
        pos += len;
      } else if (len === PACKED_TRUE) {
        unpacked[s]![r] = true;
      } else if (len === PACKED_FALSE) {
        unpacked[s]![r] = false;
      } else if (len === PACKED_OTHER) {
        unpacked[s]![r] = packedOther![oi++];
      } else {
        unpacked[s]![r] = null;
      }
    }
  }
  return colMap.map((cm) => (cm >= 0 ? numCols[cm]! : unpacked[-1 - cm]!));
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
    } else if (ch !== "s" && ch !== "b") {
      return false;
    }
  }
  return numCols > 0 && numCols * 2 >= width;
}

function encodeProjectedDirectBytes(
  numCols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  cells: ReadonlyArray<unknown> | undefined,
  colMap: ReadonlyArray<number> | undefined,
  stride: number,
  rowCount: number,
  tags: string,
  resolved: ResolvedEncodeOptions,
  hdr: string,
  includeHeader: boolean,
  packedText?: string,
  packedLengths?: Uint32Array
): Uint8Array | null {
  const delim = resolved.cellDelimiter;
  const nl = resolved.lineDelimiter;
  if (!canEncodeDirectBytes(tags, delim, nl)) {return null;}
  const isPacked = packedText !== undefined && packedLengths !== undefined;
  if (isPacked && packedText.indexOf('"') !== -1) {return null;}

  const width = tags.length;
  const delimCode = delim.charCodeAt(0);
  const crlf = nl === "\r\n";

  // kind: 0 = Float64Array, 1 = generic number, 2 = bool, 4 = string
  const kinds = new Uint8Array(width);
  const f64Cols = new Array<Float64Array | undefined>(width);
  const arrCols = new Array<ReadonlyArray<unknown> | undefined>(width);
  const cellOffs = new Int32Array(width);

  for (let c = 0; c < width; c++) {
    const tag = tags[c]!;
    const cm = colMap ? colMap[c]! : c;
    if (cm >= 0) {
      const vec = numCols[cm]!;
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
  }

  const writerKey = `${delimCode}:${width}`;
  let writeFloat = f64WriterCache.get(writerKey);
  if (!writeFloat) {
    writeFloat = createF64ByteWriter(delimCode, width);
    if (f64WriterCache.size >= 16) {f64WriterCache.delete(f64WriterCache.keys().next().value!);}
    f64WriterCache.set(writerKey, writeFloat);
  }

  const hdrBytes = includeHeader && hdr.length > 0 ? encodeUTF8(hdr) : null;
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

  if (hdrBytes !== null) {
    ensure(hdrLen + 4);
    buf.set(hdrBytes, p);
    p += hdrLen;
    if (crlf) {buf[p++] = 13;}
    buf[p++] = 10;
  }

  // Restore the fixed-width budget after each variable-length field.
  const rowGuard = width * 28 + 32;
  let li = 0;
  let tPos = 0;
  for (let r = 0, si = 0; r < rowCount; r++, si += stride) {
    if (p + rowGuard > buf.length) {ensure(rowGuard);}
    for (let c = 0; c < width; c++) {
      const kind = kinds[c]!;
      if (kind === 0) {
        const v = f64Cols[c]![r]!;
        p = (v | 0) === v ? writeInt32(buf, p, v, delimCode) : writeFloat(buf, view, p, v, c);
      } else if (kind === 1) {
        const arr = arrCols[c];
        if (arr === undefined && isPacked) {return null;}
        const v = arr !== undefined ? arr[r] : cells![si + cellOffs[c]!];
        if (typeof v !== "number") {return null;}
        p = (v | 0) === v ? writeInt32(buf, p, v, delimCode) : writeFloat(buf, view, p, v, c);
      } else if (kind === 2) {
        const arr = arrCols[c];
        let b: boolean;
        if (arr !== undefined) {
          const v = arr[r];
          if (typeof v !== "boolean") {return null;}
          b = v;
        } else if (isPacked) {
          const len = packedLengths[li++]!;
          if (len === PACKED_TRUE) {b = true;}
          else if (len === PACKED_FALSE) {b = false;}
          else {return null;}
        } else {
          const v = cells![si + cellOffs[c]!];
          if (typeof v !== "boolean") {return null;}
          b = v;
        }
        if (b) {
          buf[p++] = 116; buf[p++] = 114; buf[p++] = 117; buf[p++] = 101; buf[p++] = delimCode;
        } else {
          buf[p++] = 102; buf[p++] = 97; buf[p++] = 108; buf[p++] = 115; buf[p++] = 101; buf[p++] = delimCode;
        }
      } else {
        const arr = arrCols[c];
        if (arr === undefined && isPacked) {
          const len = packedLengths[li++]!;
          if (len >= PACKED_NULL) {return null;}
          if (p + len + rowGuard > buf.length) {ensure(len + rowGuard);}
          buf[p++] = 34;
          for (let k = 0; k < len; k++) {
            const ch = packedText.charCodeAt(tPos + k);
            if (ch > 127) {return null;}
            buf[p++] = ch;
          }
          tPos += len;
          buf[p++] = 34;
          buf[p++] = delimCode;
        } else {
          const v = arr !== undefined ? arr[r] : cells![si + cellOffs[c]!];
          if (typeof v !== "string") {return null;}
          const len = v.length;
          if (p + len + rowGuard > buf.length) {ensure(len + rowGuard);}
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

function decodeDirect(bytes: Uint8Array, header: string): string {
  // Direct writers accept only ASCII cells, but the header is encoded separately.
  const encoding = /[\u0080-\uFFFF]/.test(header) ? "utf8" : "latin1";
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(encoding);
}

function refineFlatTags(
  baseTags: string,
  numCols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  colMap: ReadonlyArray<number>
): string {
  let tags = baseTags;
  for (let c = 0; c < tags.length; c++) {
    const cm = colMap[c]!;
    const tag = tags[c]!;
    let next = tag;
    if (cm >= 0) {
      const vec = numCols[cm];
      if (vec instanceof Float64Array) {
        next = "f";
      } else if (tag === "f") {
        next = "x";
      }
    }
    if (next !== tag) {tags = tags.slice(0, c) + next + tags.slice(c + 1);}
  }
  return tags;
}

function resolveSliceHeader(
  resolved: ResolvedEncodeOptions,
  keys: ReadonlyArray<string> | undefined
) {
  if (!resolved.header) {return { hdr: "", hasHdr: false };}
  const fields = Array.isArray(resolved.header) ? resolved.header : (keys ?? []);
  if (fields.length > 0 || Array.isArray(resolved.header)) {
    return { hdr: encodeHeaderRow(fields, resolved.cellDelimiter), hasHdr: true };
  }
  return { hdr: "", hasHdr: false };
}

export interface ParseSliceRequest {
  id: number;
  kind: "parse-slice";
  filePath?: string;
  sab?: SharedArrayBuffer;
  buffer?: ArrayBuffer;
  blocks?: Array<ArrayBuffer>;
  start: number;
  end: number;
  delimCode: number;
  colCount: number;
  cast: boolean;
  sourceIndices: Int32Array | null;
  estimatedRows: number;
  allowF64Sab?: boolean;
  outputSab?: SharedArrayBuffer;
  rowStart?: number;
  expectedRows?: number;
  totalRows?: number;
  dynamicColumns?: boolean;
}

export interface ParseSharedF64Request {
  id: number;
  kind: "parse-shared-f64";
  sharedMem: WebAssembly.Memory;
  outSab: SharedArrayBuffer;
  laneScratchOff: number;
  rowsOutPtr: number;
  chunkRows: number;
  laneIdx: number;
  delimCode: number;
  colCount: number;
  cast: boolean;
  sourceIndices: Int32Array | null;
  hasProjection: boolean;
  estimatedRows: number;
  filePath?: string;
  fileStart?: number;
  inputSab?: SharedArrayBuffer;
  inputSabStart?: number;
  dynamicColumns?: boolean;
}

export interface EncodeSliceRequest {
  id: number;
  kind: "encode-slice";
  rows?: ReadonlyArray<unknown>;
  columns?: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>;
  numCols?: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>;
  cells?: ReadonlyArray<unknown>;
  packedText?: string;
  packedLengths?: Uint32Array;
  packedOther?: ReadonlyArray<unknown>;
  colMap?: ReadonlyArray<number>;
  stride?: number;
  tags?: string;
  keys?: ReadonlyArray<string>;
  rowCount?: number;
  includeHeader: boolean;
  options: CSVOptions;
  asString?: boolean;
  stash?: boolean;
}

export interface EncodeWriteRequest {
  id: number;
  kind: "encode-write";
  prepId: number;
  outSab: SharedArrayBuffer;
  offset: number;
  nlBytes?: Uint8Array;
}

export interface EncodeDiscardRequest {
  id: number;
  kind: "encode-discard";
  prepId: number;
}

export interface MergeF64Request {
  id: number;
  kind: "merge-f64";
  colIdx: number;
  totalRows: number;
  sabs: Array<SharedArrayBuffer>;
  offs: Array<number>;
  lens: Array<number>;
}

export interface ParseRowsSliceRequest {
  id: number;
  kind: "parse-rows-slice";
  sab?: SharedArrayBuffer;
  filePath?: string;
  start: number;
  end: number;
  delimCode: number;
  cast: boolean;
  headerLen: number;
  isHeaderMode: boolean;
  estimatedRows: number;
}

export interface ParseRowsSliceResponse extends PackedRowsSlice {
  id: number;
  kind: "parse-rows-ok";
}

export type ThreadWorkerRequest =
  | ParseSliceRequest
  | ParseSharedF64Request
  | ParseRowsSliceRequest
  | EncodeSliceRequest
  | EncodeWriteRequest
  | EncodeDiscardRequest
  | MergeF64Request;

export interface ParseSliceResponse extends PackedSliceResult {
  id: number;
  kind: "parse-ok";
  groupData?: Array<ArrayBuffer>;
  groupSlabs?: Array<ArrayBuffer>;
}

export interface ParseDirectResponse {
  id: number;
  kind: "parse-direct-ok";
  rowCount: number;
}

export interface EncodeSliceResponse {
  id: number;
  kind: "encode-ok";
  buffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;
}

export interface EncodeStringResponse {
  id: number;
  kind: "encode-str-ok";
  text: string;
}

export interface EncodePreparedResponse {
  id: number;
  kind: "encode-prepared";
  byteLength: number;
}

export interface EncodeWriteResponse {
  id: number;
  kind: "encode-write-ok";
}

export interface MergeF64Response {
  id: number;
  kind: "merge-f64-ok";
  colIdx: number;
  buffer: ArrayBuffer;
  byteOffset: number;
  length: number;
}

export interface WorkerErrorResponse {
  id: number;
  kind: "error";
  message: string;
}

export type ThreadWorkerResponse =
  | ParseSliceResponse
  | ParseDirectResponse
  | ParseRowsSliceResponse
  | EncodeSliceResponse
  | EncodeStringResponse
  | EncodePreparedResponse
  | EncodeWriteResponse
  | MergeF64Response
  | WorkerErrorResponse;

function readOwnedBlocks(buffers: Array<ArrayBuffer>, length: number): PackedInputReader {
  const blocks = buffers.map(buffer => new Uint8Array(buffer));
  const stride = blocks[0]!.length;
  return {
    blocks,
    length,
    readInto(target, targetOffset, size, position) {
      let i = Math.floor(position / stride);
      let from = position % stride;
      let copied = 0;
      while (copied < size) {
        const block = blocks[i++]!;
        const count = Math.min(size - copied, block.length - from);
        const bytes = count === block.length ? block : block.subarray(from, from + count);
        target.set(bytes, targetOffset + copied);
        copied += count;
        from = 0;
      }
      return copied;
    },
  };
}

function transferColumns(
  result: PackedSliceResult,
  shared: SharedArrayBuffer | null,
  transfer: Array<ArrayBuffer>
): void {
  let sharedOffset = 0;
  for (const col of result.columns) {
    if (col.kind === "str") {
      transfer.push(col.data!.buffer as ArrayBuffer, col.offsets!.buffer as ArrayBuffer);
    } else if (col.kind === "bool") {
      transfer.push(col.bits!.buffer as ArrayBuffer);
    } else if (shared) {
      const values = col.f64!;
      col.f64 = new Float64Array(shared, sharedOffset, values.length);
      col.f64.set(values);
      sharedOffset += values.byteLength;
    } else if (!(col.f64!.buffer instanceof SharedArrayBuffer)) {
      transfer.push(col.f64!.buffer);
    }
  }
}

if (parentPort) {
  const initData = workerData as
    | {
        scannerModule?: WebAssembly.Module;
        packerModule?: WebAssembly.Module;
        sharedPackerModule?: WebAssembly.Module;
      }
    | null
    | undefined;
  if (initData?.scannerModule) {getWASMSIMDScanner(initData.scannerModule);}
  if (initData?.packerModule) {getCompiledPackerModule(initData.packerModule);}
  if (initData?.sharedPackerModule) {getCompiledSharedPackerModule(initData.sharedPackerModule);}
  parentPort.on("message", (msg: ThreadWorkerRequest) => {
    try {
      if (msg.kind === "parse-rows-slice") {
        let src: Uint8Array;
        let sliceStart = msg.start;
        let sliceEnd = msg.end;
        if (msg.sab !== undefined) {
          src = new Uint8Array(msg.sab);
        } else if (msg.filePath !== undefined) {
          const len = msg.end - msg.start;
          const buf = Buffer.allocUnsafe(len);
          const fd = fs.openSync(msg.filePath, "r");
          try {
            let copied = 0;
            while (copied < len) {
              const n = fs.readSync(fd, buf, copied, len - copied, msg.start + copied);
              if (n === 0) {break;}
              copied += n;
            }
            src = copied === len ? buf : buf.subarray(0, copied);
          } finally {
            fs.closeSync(fd);
          }
          sliceStart = 0;
          sliceEnd = src.length;
        } else {
          throw new Error("Missing input source for parse-rows-slice");
        }
        const res = parseRowsSlicePacked(
          src,
          sliceStart,
          sliceEnd,
          msg.delimCode,
          msg.cast,
          msg.headerLen,
          msg.isHeaderMode,
          msg.estimatedRows
        );
        const transfer: Array<ArrayBuffer> = [res.strBuf, res.cellMeta.buffer as ArrayBuffer];
        if (res.numValues.byteLength > 0) {
          transfer.push(res.numValues.buffer as ArrayBuffer);
        }
        if (res.rowCols !== null) {
          transfer.push(res.rowCols.buffer as ArrayBuffer);
        }
        const response: ParseRowsSliceResponse = {
          id: msg.id,
          kind: "parse-rows-ok",
          ...res,
        };
        parentPort!.postMessage(response, transfer);
        return;
      }

      if (msg.kind === "parse-shared-f64") {
        const laneRes = runSharedF64Lane({
          sharedMem: msg.sharedMem,
          outSab: msg.outSab,
          laneScratchOff: msg.laneScratchOff,
          rowsOutPtr: msg.rowsOutPtr,
          chunkRows: msg.chunkRows,
          laneIdx: msg.laneIdx,
          delimCode: msg.delimCode,
          colCount: msg.colCount,
          cast: msg.cast,
          sourceIndices: msg.sourceIndices,
          hasProjection: msg.hasProjection,
          estimatedRows: msg.estimatedRows,
          filePath: msg.filePath,
          fileStart: msg.fileStart,
          inputSab: msg.inputSab,
          inputSabStart: msg.inputSabStart,
          dynamicColumns: msg.dynamicColumns,
        });
        if (laneRes.kind === "direct-ok") {
          const response: ParseDirectResponse = {
            id: msg.id,
            kind: "parse-direct-ok",
            rowCount: laneRes.rowCount,
          };
          parentPort!.postMessage(response);
          return;
        }
        const transfer: Array<ArrayBuffer> = [];
        transferColumns(laneRes.slice, null, transfer);
        const response: ParseSliceResponse = {
          id: msg.id,
          kind: "parse-ok",
          rowCount: laneRes.slice.rowCount,
          columns: laneRes.slice.columns,
        };
        parentPort!.postMessage(response, transfer);
        return;
      }

      if (msg.kind === "parse-slice") {
        const fd = msg.filePath === undefined ? null : fs.openSync(msg.filePath, "r");
        let result;
        let groups: PackedGroups | undefined;
        let directF64Out: Array<Float64Array> | undefined;
        if (
          msg.outputSab !== undefined &&
          msg.rowStart !== undefined &&
          msg.expectedRows !== undefined &&
          msg.totalRows !== undefined
        ) {
          const outCols = msg.sourceIndices ? msg.sourceIndices.length : msg.colCount;
          directF64Out = new Array<Float64Array>(outCols);
          for (let c = 0; c < outCols; c++) {
            directF64Out[c] = new Float64Array(
              msg.outputSab,
              (c * msg.totalRows + msg.rowStart) * 8,
              msg.expectedRows
            );
          }
        }
        try {
          let slice: Uint8Array | PackedInputReader;
          if (fd !== null) {
            slice = createFileSlice(fd, msg.start, msg.end, fs.readSync);
          } else if (msg.sab !== undefined) {
            slice = HAS_NODE_BUFFER
              ? Buffer.from(msg.sab, msg.start, msg.end - msg.start)
              : new Uint8Array(msg.sab, msg.start, msg.end - msg.start);
          } else if (msg.buffer !== undefined) {
            slice = new Uint8Array(msg.buffer);
            groups = { slabs: [], data: [] };
          } else if (msg.blocks) {
            slice = readOwnedBlocks(msg.blocks, msg.end - msg.start);
            groups = { slabs: [], data: [] };
          } else {
            throw new Error("Missing slice input");
          }
          result = parseBytesPackedColumnar(
            slice,
            msg.delimCode,
            msg.colCount,
            msg.cast,
            msg.sourceIndices,
            msg.estimatedRows,
            groups,
            directF64Out,
            msg.dynamicColumns
          );
        } finally {
          if (fd !== null) {fs.closeSync(fd);}
        }

        if (
          directF64Out !== undefined &&
          result.rowCount === msg.expectedRows &&
          result.columns.length === directF64Out.length &&
          result.columns.every(
            (col) => col.kind === "f64" && !col.missingRows && col.f64!.buffer === msg.outputSab
          )
        ) {
          const response: ParseDirectResponse = {
            id: msg.id,
            kind: "parse-direct-ok",
            rowCount: result.rowCount,
          };
          parentPort!.postMessage(response);
          return;
        }

        // Only a multi-column numeric merge benefits from shared storage. String and
        // boolean builders already own transferable, zero-initialized backing buffers.
        const numeric = msg.allowF64Sab && !groups?.slabs.length
          ? result.columns.filter(col => col.kind === "f64")
          : [];
        const sharedBytes = numeric.length > 1
          ? numeric.reduce((n, col) => n + col.f64!.byteLength, 0)
          : 0;
        let shared: SharedArrayBuffer | null = null;
        if (sharedBytes > 0 && sharedBytes <= MAX_CACHED_F64_SAB_BYTES) {
          if (!reusableF64Sab || reusableF64Sab.byteLength < sharedBytes) {
            reusableF64Sab = new SharedArrayBuffer(sharedBytes);
          }
          shared = reusableF64Sab;
        }

        const transfer: Array<ArrayBuffer> = [];
        transferColumns(result, shared, transfer);
        const response: ParseSliceResponse = {
          id: msg.id,
          kind: "parse-ok",
          rowCount: result.rowCount,
          columns: result.columns,
        };
        if (groups?.slabs.length) {
          response.groupData = groups.data;
          response.groupSlabs = groups.slabs;
          for (const buffer of groups.data) {transfer.push(buffer);}
          for (const slab of groups.slabs) {
            transfer.push(slab);
            response.rowCount += new Int32Array(slab, 0, 1)[0]!;
          }
        }
        parentPort!.postMessage(response, transfer);
        return;
      }

      if (msg.kind === "encode-slice") {
        if (
          msg.numCols &&
          msg.packedText !== undefined &&
          msg.packedLengths !== undefined &&
          msg.colMap &&
          msg.stride !== undefined &&
          msg.rowCount !== undefined &&
          msg.tags !== undefined
        ) {
          const resolved: ResolvedEncodeOptions = {
            header: msg.options.header ?? false,
            cast: msg.options.cast ?? true,
            lineDelimiter: msg.options.newline || "\r\n",
            cellDelimiter: msg.options.delimiter || ",",
          };
          const tags = refineFlatTags(msg.tags, msg.numCols, msg.colMap);
          const { hdr, hasHdr } = resolveSliceHeader(resolved, msg.keys);
          const useHdr = msg.includeHeader && hasHdr;
          const noQuotes = msg.packedText.indexOf('"') === -1;

          const encodePackedString = (): string => {
            const fn = getPackedEncodeBatchFn(
              msg.colMap!, tags, resolved.cellDelimiter, resolved.lineDelimiter, noQuotes
            );
            if (fn !== null) {
              return fn(
                msg.numCols!,
                msg.packedText!,
                msg.packedLengths!,
                msg.packedOther,
                msg.rowCount!,
                useHdr ? hdr : "",
                useHdr,
                escapeQuotes,
                workerFormatDecimal
              );
            }
            const cols = unpackPackedColumns(
              msg.numCols!, msg.colMap!, msg.stride!, msg.rowCount!,
              msg.packedText!, msg.packedLengths!, msg.packedOther
            );
            return createColumnarEncodeSession(
              cols, msg.keys ?? [], msg.rowCount!, resolved, DEFAULT_SERIALIZE
            ).encodeRange(0, msg.rowCount!, msg.includeHeader);
          };

          if (msg.asString) {
            let text: string;
            if (
              !USE_ROPE_CONCAT &&
              HAS_NODE_BUFFER &&
              msg.rowCount > 0 &&
              noQuotes &&
              canEncodeDirectBytes(tags, resolved.cellDelimiter, resolved.lineDelimiter)
            ) {
              const direct = encodeProjectedDirectBytes(
                msg.numCols, undefined, msg.colMap, msg.stride, msg.rowCount, tags, resolved, hdr, useHdr,
                msg.packedText, msg.packedLengths
              );
              text = direct !== null
                ? decodeDirect(direct, useHdr ? hdr : "")
                : encodePackedString();
            } else {
              text = encodePackedString();
            }
            const response: EncodeStringResponse = {
              id: msg.id,
              kind: "encode-str-ok",
              text,
            };
            parentPort!.postMessage(response);
            return;
          }

          let encoded: Uint8Array | null = null;
          if (msg.rowCount > 0 && noQuotes) {
            encoded = encodeProjectedDirectBytes(
              msg.numCols, undefined, msg.colMap, msg.stride, msg.rowCount, tags, resolved, hdr, useHdr,
              msg.packedText, msg.packedLengths
            );
          }
          if (encoded === null) {
            encoded = encodeUTF8(encodePackedString());
          }

          if (msg.stash) {
            stashedEncoded.set(msg.id, encoded);
            const response: EncodePreparedResponse = {
              id: msg.id,
              kind: "encode-prepared",
              byteLength: encoded.byteLength,
            };
            parentPort!.postMessage(response);
            return;
          }

          const owned =
            encoded.byteOffset === 0 &&
            encoded.byteLength === encoded.buffer.byteLength &&
            !(encoded.buffer instanceof SharedArrayBuffer)
              ? encoded
              : encoded.slice();
          const buf = owned.buffer as ArrayBuffer;
          const response: EncodeSliceResponse = {
            id: msg.id,
            kind: "encode-ok",
            buffer: buf,
            byteOffset: owned.byteOffset,
            byteLength: owned.byteLength,
          };
          parentPort!.postMessage(response, [buf]);
          return;
        }

        if (msg.numCols && msg.cells && msg.colMap && msg.stride !== undefined && msg.rowCount !== undefined && msg.tags !== undefined) {
          const resolved: ResolvedEncodeOptions = {
            header: msg.options.header ?? false,
            cast: msg.options.cast ?? true,
            lineDelimiter: msg.options.newline || "\r\n",
            cellDelimiter: msg.options.delimiter || ",",
          };
          const tags = refineFlatTags(msg.tags, msg.numCols, msg.colMap);
          const { hdr, hasHdr } = resolveSliceHeader(resolved, msg.keys);
          const useHdr = msg.includeHeader && hasHdr;

          if (msg.asString) {
            let text: string;
            if (!USE_ROPE_CONCAT && HAS_NODE_BUFFER && msg.rowCount > 0 && canEncodeDirectBytes(tags, resolved.cellDelimiter, resolved.lineDelimiter)) {
              const direct = encodeProjectedDirectBytes(
                msg.numCols, msg.cells, msg.colMap, msg.stride, msg.rowCount, tags, resolved, hdr, useHdr
              );
              if (direct !== null) {
                text = decodeDirect(direct, useHdr ? hdr : "");
              } else {
                const fn = getFlatEncodeBatchFn(msg.stride, msg.colMap, tags, resolved.cellDelimiter, resolved.lineDelimiter);
                text = fn !== null
                  ? fn(msg.numCols, msg.cells, msg.rowCount, useHdr ? hdr : "", useHdr, escapeQuotes, workerFormatDecimal)
                  : createColumnarEncodeSession(
                      msg.colMap.map((cm) => {
                        if (cm >= 0) {return msg.numCols![cm]!;}
                        const off = -1 - cm;
                        const arr = new Array<unknown>(msg.rowCount!);
                        for (let r = 0, si = off; r < msg.rowCount!; r++, si += msg.stride!) {arr[r] = msg.cells![si];}
                        return arr;
                      }),
                      msg.keys ?? [],
                      msg.rowCount,
                      resolved,
                      DEFAULT_SERIALIZE
                    ).encodeRange(0, msg.rowCount, msg.includeHeader);
              }
            } else {
              const fn = getFlatEncodeBatchFn(msg.stride, msg.colMap, tags, resolved.cellDelimiter, resolved.lineDelimiter);
              text = fn !== null
                ? fn(msg.numCols, msg.cells, msg.rowCount, useHdr ? hdr : "", useHdr, escapeQuotes, workerFormatDecimal)
                : createColumnarEncodeSession(
                    msg.colMap.map((cm) => {
                      if (cm >= 0) {return msg.numCols![cm]!;}
                      const off = -1 - cm;
                      const arr = new Array<unknown>(msg.rowCount!);
                      for (let r = 0, si = off; r < msg.rowCount!; r++, si += msg.stride!) {arr[r] = msg.cells![si];}
                      return arr;
                    }),
                    msg.keys ?? [],
                    msg.rowCount,
                    resolved,
                    DEFAULT_SERIALIZE
                  ).encodeRange(0, msg.rowCount, msg.includeHeader);
            }
            const response: EncodeStringResponse = {
              id: msg.id,
              kind: "encode-str-ok",
              text,
            };
            parentPort!.postMessage(response);
            return;
          }

          let encoded: Uint8Array | null = null;
          if (msg.rowCount > 0) {
            encoded = encodeProjectedDirectBytes(
              msg.numCols, msg.cells, msg.colMap, msg.stride, msg.rowCount, tags, resolved, hdr, useHdr
            );
          }
          if (encoded === null) {
            const fn = getFlatEncodeBatchFn(msg.stride, msg.colMap, tags, resolved.cellDelimiter, resolved.lineDelimiter);
            const text = fn !== null
              ? fn(msg.numCols, msg.cells, msg.rowCount, useHdr ? hdr : "", useHdr, escapeQuotes, workerFormatDecimal)
              : createColumnarEncodeSession(
                  msg.colMap.map((cm) => {
                    if (cm >= 0) {return msg.numCols![cm]!;}
                    const off = -1 - cm;
                    const arr = new Array<unknown>(msg.rowCount!);
                    for (let r = 0, si = off; r < msg.rowCount!; r++, si += msg.stride!) {arr[r] = msg.cells![si];}
                    return arr;
                  }),
                  msg.keys ?? [],
                  msg.rowCount,
                  resolved,
                  DEFAULT_SERIALIZE
                ).encodeRange(0, msg.rowCount, msg.includeHeader);
            encoded = encodeUTF8(text);
          }

          if (msg.stash) {
            stashedEncoded.set(msg.id, encoded);
            const response: EncodePreparedResponse = {
              id: msg.id,
              kind: "encode-prepared",
              byteLength: encoded.byteLength,
            };
            parentPort!.postMessage(response);
            return;
          }

          const owned =
            encoded.byteOffset === 0 &&
            encoded.byteLength === encoded.buffer.byteLength &&
            !(encoded.buffer instanceof SharedArrayBuffer)
              ? encoded
              : encoded.slice();
          const buf = owned.buffer as ArrayBuffer;
          const response: EncodeSliceResponse = {
            id: msg.id,
            kind: "encode-ok",
            buffer: buf,
            byteOffset: owned.byteOffset,
            byteLength: owned.byteLength,
          };
          parentPort!.postMessage(response, [buf]);
          return;
        }

        if (msg.columns && msg.tags && msg.rowCount !== undefined && msg.rowCount > 0) {
          const resolved: ResolvedEncodeOptions = {
            header: msg.options.header ?? false,
            cast: msg.options.cast ?? true,
            lineDelimiter: msg.options.newline || "\r\n",
            cellDelimiter: msg.options.delimiter || ",",
          };
          const tags = refineFlatTags(msg.tags, msg.columns, msg.columns.map((_, i) => i));
          const { hdr, hasHdr } = resolveSliceHeader(resolved, msg.keys);
          const useHdr = msg.includeHeader && hasHdr;
          const direct = encodeProjectedDirectBytes(
            msg.columns, undefined, undefined, 0, msg.rowCount, tags, resolved, hdr, useHdr
          );
          if (direct !== null) {
            if (msg.asString) {
              const text = HAS_NODE_BUFFER
                ? decodeDirect(direct, useHdr ? hdr : "")
                : new TextDecoder().decode(direct);
              const response: EncodeStringResponse = {
                id: msg.id,
                kind: "encode-str-ok",
                text,
              };
              parentPort!.postMessage(response);
              return;
            }
            if (msg.stash) {
              stashedEncoded.set(msg.id, direct);
              const response: EncodePreparedResponse = {
                id: msg.id,
                kind: "encode-prepared",
                byteLength: direct.byteLength,
              };
              parentPort!.postMessage(response);
              return;
            }
            const owned =
              direct.byteOffset === 0 &&
              direct.byteLength === direct.buffer.byteLength &&
              !(direct.buffer instanceof SharedArrayBuffer)
                ? direct
                : direct.slice();
            const buf = owned.buffer as ArrayBuffer;
            const response: EncodeSliceResponse = {
              id: msg.id,
              kind: "encode-ok",
              buffer: buf,
              byteOffset: owned.byteOffset,
              byteLength: owned.byteLength,
            };
            parentPort!.postMessage(response, [buf]);
            return;
          }
        }

        if (msg.asString) {
          let text = "";
          if (msg.columns && msg.keys && msg.rowCount !== undefined) {
            const resolved = resolveEncodeOptions(msg.columns, msg.options);
            const session = createColumnarEncodeSession(
              msg.columns,
              msg.keys,
              msg.rowCount,
              resolved,
              DEFAULT_SERIALIZE
            );
            text = session.encodeRange(0, msg.rowCount, msg.includeHeader);
          } else if (msg.rows) {
            const resolved = resolveEncodeOptions(msg.rows, msg.options);
            const session = createEncodeSession(msg.rows, resolved, DEFAULT_SERIALIZE);
            text = session.encodeRange(0, msg.rows.length, msg.includeHeader);
          }
          const response: EncodeStringResponse = {
            id: msg.id,
            kind: "encode-str-ok",
            text,
          };
          parentPort!.postMessage(response);
          return;
        }

        let encoded: Uint8Array;
        if (msg.columns && msg.keys && msg.rowCount !== undefined) {
          const resolved = resolveEncodeOptions(msg.columns, msg.options);
          const session = createColumnarEncodeSession(
            msg.columns,
            msg.keys,
            msg.rowCount,
            resolved,
            DEFAULT_SERIALIZE
          );
          encoded = session.encodeRangeBytes(0, msg.rowCount, msg.includeHeader);
        } else if (msg.rows) {
          const resolved = resolveEncodeOptions(msg.rows, msg.options);
          const session = createEncodeSession(msg.rows, resolved, DEFAULT_SERIALIZE);
          encoded = session.encodeRangeBytes(0, msg.rows.length, msg.includeHeader);
        } else {
          encoded = new Uint8Array(0);
        }

        if (msg.stash) {
          stashedEncoded.set(msg.id, encoded);
          const response: EncodePreparedResponse = {
            id: msg.id,
            kind: "encode-prepared",
            byteLength: encoded.byteLength,
          };
          parentPort!.postMessage(response);
          return;
        }

        const owned =
          encoded.byteOffset === 0 &&
          encoded.byteLength === encoded.buffer.byteLength &&
          !(encoded.buffer instanceof SharedArrayBuffer)
            ? encoded
            : encoded.slice();
        const buf = owned.buffer as ArrayBuffer;
        const response: EncodeSliceResponse = {
          id: msg.id,
          kind: "encode-ok",
          buffer: buf,
          byteOffset: owned.byteOffset,
          byteLength: owned.byteLength,
        };
        parentPort!.postMessage(response, [buf]);
        return;
      }

      if (msg.kind === "encode-write") {
        const encoded = stashedEncoded.get(msg.prepId);
        stashedEncoded.delete(msg.prepId);
        let pos = msg.offset;
        if (msg.nlBytes && msg.nlBytes.byteLength > 0) {
          if (HAS_NODE_BUFFER) {
            Buffer.from(msg.nlBytes.buffer, msg.nlBytes.byteOffset, msg.nlBytes.byteLength).copy(
              Buffer.from(msg.outSab, pos, msg.nlBytes.byteLength)
            );
          } else {
            new Uint8Array(msg.outSab, pos, msg.nlBytes.byteLength).set(msg.nlBytes);
          }
          pos += msg.nlBytes.byteLength;
        }
        if (encoded && encoded.byteLength > 0) {
          if (HAS_NODE_BUFFER) {
            Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength).copy(
              Buffer.from(msg.outSab, pos, encoded.byteLength)
            );
          } else {
            new Uint8Array(msg.outSab, pos, encoded.byteLength).set(encoded);
          }
        }
        const response: EncodeWriteResponse = {
          id: msg.id,
          kind: "encode-write-ok",
        };
        parentPort!.postMessage(response);
        return;
      }

      if (msg.kind === "encode-discard") {
        stashedEncoded.delete(msg.prepId);
        const response: EncodeWriteResponse = {
          id: msg.id,
          kind: "encode-write-ok",
        };
        parentPort!.postMessage(response);
        return;
      }

      if (msg.kind === "merge-f64") {
        const bLen = msg.totalRows * 8;
        const dst = HAS_NODE_BUFFER && bLen >= 8192 ? Buffer.allocUnsafeSlow(bLen) : null;
        const useSlow =
          dst !== null && (dst.byteOffset & 7) === 0 && dst.buffer.byteLength === bLen;
        const outBuf = useSlow ? (dst.buffer) : new ArrayBuffer(bLen);
        const dstView = useSlow ? dst : new Uint8Array(outBuf);
        let byteOff = 0;
        for (let s = 0; s < msg.sabs.length; s++) {
          const cBytes = msg.lens[s]! * 8;
          if (cBytes === 0) {continue;}
          if (HAS_NODE_BUFFER) {
            Buffer.from(msg.sabs[s]!, msg.offs[s], cBytes).copy(dstView as Buffer, byteOff);
          } else {
            dstView.set(new Uint8Array(msg.sabs[s]!, msg.offs[s], cBytes), byteOff);
          }
          byteOff += cBytes;
        }
        if (useSlow && byteOff < bLen) {dst.fill(0, byteOff, bLen);}
        const response: MergeF64Response = {
          id: msg.id,
          kind: "merge-f64-ok",
          colIdx: msg.colIdx,
          buffer: outBuf,
          byteOffset: 0,
          length: msg.totalRows,
        };
        parentPort!.postMessage(response, [outBuf]);
      }
    } catch (error) {
      const response: WorkerErrorResponse = {
        id: msg.id,
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      };
      parentPort!.postMessage(response);
    }
  });
}
