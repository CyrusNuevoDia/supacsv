import {
  extractObjectKeys,
  escapeQuotes,
  encodeHeaderRow,
  escapeTemplateText,
  writeInt32,
  createF64ByteWriter,
} from "./encode-fields";
import { createWASMEncodeBytes } from "./wasm-encode-bytes";
import { STATIC_ENCODE_MODULE, STATIC_WASM_ENCODE } from "./wasm-encode-module";
import type { CSVEncodeInput, CSVOptions, CSVSerializeMap, ResolvedEncodeOptions } from "./types";

export type CSVColumnarEncodeInput = Record<string, Float64Array | ReadonlyArray<unknown>>;

/**
 * Returns true for non-empty columnar objects (`{ col: Float64Array | unknown[] }`),
 * while rejecting `{}` and arbitrary plain objects so `new CSV({})` still throws.
 */
export function isColumnarInput<T>(data: T): data is Extract<T, CSVColumnarEncodeInput> {
  if (data === null || typeof data !== "object") {return false;}
  if (Array.isArray(data) || ArrayBuffer.isView(data)) {return false;}
  const record = data as Record<PropertyKey, unknown>;
  if (
    typeof record[Symbol.iterator] === "function" ||
    typeof record[Symbol.asyncIterator] === "function"
  ) {
    return false;
  }
  const keys = Object.keys(data);
  return keys.length > 0 && keys.every(key => {
    const column = record[key];
    return Array.isArray(column) || column instanceof Float64Array;
  });
}

const SAFE_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const JIT_MAX_KEYS = 256;
const JIT_TILE_COLS = 64;
const JIT_CACHE_MAX = 64;
const TREE_BATCH_SIZE = 256;
const V8_FLAT_BATCH_SIZE = 512;
const V8_FLATTEN_ROW_THRESHOLD = 1024;
const MIN_SCHEMA_SAMPLE_COUNT = 5;
const SCHEMA_SAMPLE_COUNT = 16;
const MIN_PROFILE_ROWS = 17;

const USE_NODE_BUFFER = typeof Buffer !== "undefined";
let utf8Encoder: TextEncoder | undefined;

export function encodeUTF8(str: string): Uint8Array {
  if (str.length === 0) {return new Uint8Array(0);}
  if (USE_NODE_BUFFER) {
    const buf = Buffer.from(str, "utf8");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return (utf8Encoder ??= new TextEncoder()).encode(str);
}

const BYTES_BATCH_ROWS = 512;

function encodeRangeToBytes<Data, Extra extends Array<unknown>>(
  write: RangeTree<Data, Extra>,
  data: Data,
  start: number,
  end: number,
  header: string | null,
  useHeader: boolean,
  hasPrefix: boolean,
  extra: Extra
): Uint8Array {
  const rowCount = end - start;
  if (rowCount <= BYTES_BATCH_ROWS) {
    return encodeUTF8(write(data, start, end, useHeader ? header! : "", hasPrefix, formatDecimal, ...extra));
  }
  const firstEnd = start + BYTES_BATCH_ROWS;
  const firstBytes = encodeUTF8(
    write(data, start, firstEnd, useHeader ? header! : "", hasPrefix, formatDecimal, ...extra)
  );
  if (firstEnd >= end) {return firstBytes;}

  const estPerRow = Math.ceil((firstBytes.byteLength / BYTES_BATCH_ROWS) * 1.15);
  let cap = Math.max(firstBytes.byteLength * 2, estPerRow * rowCount + 4096);
  let out = USE_NODE_BUFFER ? Buffer.allocUnsafe(cap) : new Uint8Array(cap);
  out.set(firstBytes, 0);
  let offset = firstBytes.byteLength;
  const encoder = USE_NODE_BUFFER ? null : (utf8Encoder ??= new TextEncoder());

  for (let r = firstEnd; r < end; r += BYTES_BATCH_ROWS) {
    const stop = Math.min(r + BYTES_BATCH_ROWS, end);
    const chunkStr = write(data, r, stop, "", true, formatDecimal, ...extra);
    const maxBytes = chunkStr.length * 3;
    if (offset + maxBytes > cap) {
      while (offset + maxBytes > cap) {cap = Math.max(cap * 2, offset + maxBytes + 4096);}
      const grown = USE_NODE_BUFFER ? Buffer.allocUnsafe(cap) : new Uint8Array(cap);
      grown.set(out.subarray(0, offset), 0);
      out = grown;
    }
    if (USE_NODE_BUFFER) {
      offset += (out as Buffer).write(chunkStr, offset, "utf8");
    } else {
      offset += encoder!.encodeInto(chunkStr, out.subarray(offset)).written;
    }
  }
  return new Uint8Array(out.buffer, out.byteOffset, offset);
}

function concatUint8Arrays(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  if (chunks.length === 0) {return new Uint8Array(0);}
  if (chunks.length === 1) {return chunks[0]!;}
  let total = 0;
  for (let i = 0; i < chunks.length; i++) {total += chunks[i]!.byteLength;}
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// JSC (Bun) uses cheap lazy rope strings where batched `+=` is fastest, whereas V8
// (Node/Chrome) accumulates large ConsString trees under `+=` that inflate RSS and GC;
// flattening fixed-size batches via `Array.prototype.join` is both faster and leaner on V8.
const USE_ROPE_CONCAT =
  (globalThis as Record<string, unknown>).Bun !== undefined;

// For a narrow range of decimal measurements, the cent value usually identifies
// a reusable spelling. Compare the original number so collisions never round it.
const DECIMAL_SLOTS = 8192;
let decimalValues: Float64Array | undefined;
let decimalTexts: Array<string | undefined> | undefined;

function ensureDecimalCache(): void {
  if (decimalValues === undefined) {
    decimalValues = new Float64Array(DECIMAL_SLOTS);
    decimalTexts = new Array<string | undefined>(DECIMAL_SLOTS);
  }
}

function formatDecimal(value: number): string | number {
  if (value === (value | 0)) {return value;}
  const slot = (value * 100 + 0.5) & (DECIMAL_SLOTS - 1);
  if (decimalValues![slot] !== value) {
    decimalValues![slot] = value;
    // A first occurrence can use native interpolation without retaining a string.
    decimalTexts![slot] = undefined;
    return value;
  }
  return decimalTexts![slot] ??= String(value);
}

function escapeCSVString(str: string): string {
  return '"' + escapeQuotes(str) + '"';
}

export const DEFAULT_SERIALIZE: CSVSerializeMap = {
  object(object: Record<string, unknown>): Array<unknown> {
    const keys = Object.keys(object);
    const serialized = new Array<unknown>(keys.length);
    for (let i = 0; i < keys.length; i++) {
      serialized[i] = serializeAuto(this, object[keys[i]!]);
    }
    return serialized;
  },
  array(array: ReadonlyArray<unknown>): Array<unknown> {
    const serialized = new Array<unknown>(array.length);
    for (let i = 0; i < array.length; i++) {
      serialized[i] = serializeAuto(this, array[i]);
    }
    return serialized;
  },
  string(value: unknown): string {
    return escapeCSVString(String(value));
  },
  null(): string {
    return "";
  },
  primitive(value: unknown): unknown {
    return value === null || value === undefined ? "" : value;
  },
};

function serializeAuto(
  map: CSVSerializeMap,
  val: unknown
): string | number | boolean | Array<unknown> {
  if (val === null || val === undefined) {return "";}
  if (typeof val === "string") {return escapeCSVString(val);}
  if (typeof val === "number" || typeof val === "boolean") {return val;}
  if (Array.isArray(val)) {return map.array(val);}
  if (typeof val === "object") {return map.object(val as Record<string, unknown>);}
  return String(val);
}

function encodeCellDefault(val: unknown): string {
  if (val === null || val === undefined) {return "";}
  if (typeof val === "string") {return escapeCSVString(val);}
  if (typeof val === "number" || typeof val === "boolean") {return String(val);}
  return escapeCSVString(String(val));
}

function resolveHeaderLine(
  header: ResolvedEncodeOptions["header"],
  keys: ReadonlyArray<string> | null,
  delim: string
): string | null {
  if (!header) {return null;}
  const explicit = Array.isArray(header);
  const fields = explicit ? header : keys;
  return fields && (fields.length > 0 || explicit) ? encodeHeaderRow(fields, delim) : null;
}

type CompiledEncodeFn = (value: unknown) => unknown;

function compileEncodeCasts(
  cast: ReadonlyArray<unknown>,
  serialize: CSVSerializeMap
): Array<CompiledEncodeFn> {
  const compiled = new Array<CompiledEncodeFn>(cast.length);
  for (let i = 0; i < cast.length; i++) {
    const entry = cast[i];
    if (typeof entry === "function") {
      compiled[i] = (entry as (this: CSVSerializeMap, v: unknown) => unknown).bind(serialize);
    } else if (typeof entry === "string") {
      const key = entry.toLowerCase();
      const fn = serialize[key];
      if (typeof fn !== "function") {
        throw new Error(`Unknown encode cast type: ${entry}`);
      }
      compiled[i] = (fn as CompiledEncodeFn).bind(serialize);
    } else {
      compiled[i] = (val: unknown) => encodeCellDefault(val);
    }
  }
  return compiled;
}

type CompiledObjectTreeFn = ((
  data: ReadonlyArray<Record<string, unknown>>,
  start: number,
  end: number,
  hdr: string,
  hasHdr: boolean,
  fmt: typeof formatDecimal,
  esc: (s: string) => string
) => string) & {
  encodeBytes?: BytesEncoder<ReadonlyArray<Record<string, unknown>>, [typeof escapeQuotes]>;
};

type CompiledObjectStreamFn = (
  data: ReadonlyArray<Record<string, unknown>>,
  cb: (line: string, index: number) => void,
  startIdx: number,
  fmt: typeof formatDecimal,
  esc: (s: string) => string
) => void;

type CompiledArrayTreeFn = (
  data: ReadonlyArray<ReadonlyArray<unknown>>,
  start: number,
  end: number,
  hdr: string,
  hasHdr: boolean,
  fmt: typeof formatDecimal,
  esc: (s: string) => string,
  fallbackRow: (row: ReadonlyArray<unknown>, delim: string) => string,
  delim: string
) => string;

type CompiledColumnarTreeFn = ((
  cols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  start: number,
  end: number,
  hdr: string,
  hasHdr: boolean,
  fmt: typeof formatDecimal,
  esc: (s: string) => string
) => string) & {
  encodeBytes?: BytesEncoder<ReadonlyArray<Float64Array | ReadonlyArray<unknown>>, [typeof escapeQuotes]>;
};

let jitDisabled = false;
const objectTreeCache = new Map<string, CompiledObjectTreeFn>();
const objectStreamCache = new Map<string, CompiledObjectStreamFn>();
const arrayTreeCache = new Map<string, CompiledArrayTreeFn>();
const columnarTreeCache = new Map<string, CompiledColumnarTreeFn>();

function propAccessExpr(key: string): string {
  if (SAFE_IDENT.test(key) && key !== "__proto__") {
    return `o.${key}`;
  }
  const kLit = JSON.stringify(key)
    .replaceAll('\u2028', String.raw`\u2028`)
    .replaceAll('\u2029', String.raw`\u2029`);
  return `o[${kLit}]`;
}

// Refine the existing type sample without reading user-provided rows a second time.
// Typed numeric columns can omit the per-cell type guard in the generated code.
function profileTag(tag: string, samples: Array<unknown>, typed = false): string {
  if (tag === "s") {
    for (const text of samples as Array<string>) {
      if (text.indexOf('"') !== -1) {return "q";}
    }
    return "s";
  }
  if (tag !== "n") {return typed ? "f" : tag;}
  let minCents = Infinity;
  let maxCents = -Infinity;
  let hasFraction = false;
  for (const value of samples as Array<number>) {
    const cents = Math.round(value * 100);
    if (cents / 100 !== value) {return typed ? "f" : "p";}
    minCents = Math.min(minCents, cents);
    maxCents = Math.max(maxCents, cents);
    hasFraction ||= !Number.isInteger(value);
  }
  // Uppercase tags can trust the numeric type of a full Float64Array.
  if (hasFraction && maxCents - minCents < DECIMAL_SLOTS) {return typed ? "D" : "d";}
  if (minCents === 0 && maxCents === 100) {return typed ? "I" : "i";}
  return typed ? "f" : "n";
}

/** Infer a schema from bounded samples without invoking object property getters. */
function inferSchemaTags(
  data: ReadonlyArray<unknown>,
  rowCount: number,
  width: number,
  layout: "object" | "array" | "columnar",
  keys?: ReadonlyArray<string>
): string {
  // A possible header in the first array row must not mask numeric columns.
  const firstRow = layout === "array" && rowCount >= MIN_PROFILE_ROWS ? 1 : 0;
  const span = rowCount - firstRow;
  const sampleCount = Math.min(span, rowCount >= 2000 ? SCHEMA_SAMPLE_COUNT : MIN_SCHEMA_SAMPLE_COUNT);
  const step = sampleCount > 1 ? Math.floor((span - 1) / (sampleCount - 1)) : 1;
  const samples = !jitDisabled && rowCount >= MIN_PROFILE_ROWS ? new Array<unknown>(sampleCount) : null;
  let tags = "";
  for (let c = 0; c < width; c++) {
    const key = keys?.[c];
    let vector: ReadonlyArray<unknown> | Float64Array | undefined;
    let typed = false;
    if (layout === "columnar") {
      vector = data[c] as ReadonlyArray<unknown> | Float64Array;
      typed = vector instanceof Float64Array && vector.length >= rowCount;
      if (typed && (samples === null || !ArrayBuffer.isView(vector))) {
        // A proxy around a typed array can intercept element reads during sampling.
        tags += "f";
        continue;
      }
      if (!typed && vector.length < rowCount) {
        tags += "x";
        continue;
      }
    }
    let tag = "";
    for (let s = 0; s < sampleCount; s++) {
      const row = s === sampleCount - 1 ? rowCount - 1 : firstRow + s * step;
      let value: unknown;
      if (layout === "object") {
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(data[row], key!);
        } catch {
          tag = "x";
          break;
        }
        if (!desc || !("value" in desc)) {
          tag = "x";
          break;
        }
        value = desc.value;
      } else if (vector !== undefined) {
        value = vector[row];
      } else {
        const cells = data[row] as ReadonlyArray<unknown>;
        if (cells.length !== width) {
          tag = "x";
          break;
        }
        value = cells[c];
      }
      if (samples !== null) {samples[s] = value;}
      const type = typeof value;
      const current = type === "string" ? "s" : type === "number" ? "n" : type === "boolean" ? "b" : "x";
      if (tag && tag !== current) {
        tag = "x";
        break;
      }
      tag = current;
    }
    tags += samples === null ? tag : profileTag(tag, samples, typed);
  }
  return tags;
}

function buildSpecializedRowParts(
  count: number,
  tags: string,
  delim: string,
  getVarExpr: (i: number) => string
) {
  const dLit = escapeTemplateText(delim);
  const vars = new Array<string>(count);
  const guards: Array<string> = [];
  const fastExprs = new Array<string>(count);
  const slowExprs = new Array<string>(count);
  let strColCount = 0;
  for (let i = 0; i < count; i++) {
    if (tags[i] === "s") {strColCount++;}
  }
  const inlineStrQuote = strColCount <= 4;

  for (let i = 0; i < count; i++) {
    const v = `v${i}`;
    vars[i] = `${v} = ${getVarExpr(i)}`;
    const tag = tags[i];
    let separator = i + 1 < count ? dLit : "";
    const genericCell =
      `(typeof ${v} === 'string' ? ` +
      `('"' + (${v}.indexOf('"') === -1 ? ${v} : esc(${v})) + '"') : ` +
      `(typeof ${v} === 'number' || typeof ${v} === 'boolean') ? ${v} : ` +
      `${v} == null ? '' : '"' + esc(String(${v})) + '"')`;

    if (tag === "i" || tag === "I") {
      if (tag === "i") {guards.push(`typeof ${v} === 'number'`);}
      const suffix = i + 1 < count && delim.length === 1 ? delim : "";
      if (suffix) {
        separator = "";
        fastExprs[i] = `\${${v} === 0 ? ${JSON.stringify("0" + suffix)} : ${v} === 1 ? ${JSON.stringify("1" + suffix)} : \`\${${v}}\` + ${JSON.stringify(suffix)}}`;
      } else {
        fastExprs[i] = `\${${v}}`;
      }
    } else if (tag === "d" || tag === "D") {
      if (tag === "d") {guards.push(`typeof ${v} === 'number'`);}
      fastExprs[i] = `\${fmt(${v})}`;
    } else if (tag === "f") {
      fastExprs[i] = `\${${v}}`;
    } else if (tag === "q") {
      guards.push(`typeof ${v} === 'string'`);
      fastExprs[i] = `"\${esc(${v})}"`;
    } else if (tag === "s") {
      if (inlineStrQuote) {
        guards.push(`typeof ${v} === 'string'`);
        fastExprs[i] = `"\${${v}.indexOf('"') === -1 ? ${v} : esc(${v})}"`;
      } else {
        guards.push(`typeof ${v} === 'string' && ${v}.indexOf('"') === -1`);
        fastExprs[i] = `"\${${v}}"`;
      }
    } else if (tag === "n" || tag === "p") {
      guards.push(`typeof ${v} === 'number'`);
      fastExprs[i] = `\${${v}}`;
    } else if (tag === "b") {
      guards.push(`typeof ${v} === 'boolean'`);
      const suffix = i + 1 < count ? delim : "";
      separator = "";
      fastExprs[i] = `\${${v} ? ${JSON.stringify("true" + suffix)} : ${JSON.stringify("false" + suffix)}}`;
    } else {
      fastExprs[i] = `\${${genericCell}}`;
    }
    fastExprs[i] += separator;
    slowExprs[i] = `\${${genericCell}}`;
  }

  return {
    varsDecl: vars.join(", "),
    guardExpr: guards.length > 0 ? guards.join(" && ") : null,
    fastRow: fastExprs.join(""),
    slowRow: slowExprs.join(dLit),
  };
}

function rowExpression(
  { guardExpr, fastRow, slowRow }: ReturnType<typeof buildSpecializedRowParts>,
  prefix = "",
  trustTypedColumns = false
): string {
  if (guardExpr) {return `(${guardExpr}) ? \`${prefix}${fastRow}\` : \`${prefix}${slowRow}\``;}
  return `\`${prefix}${trustTypedColumns ? fastRow : slowRow}\``;
}

function cacheSet<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= JIT_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {cache.delete(oldest);}
  }
  cache.set(key, value);
}

function buildTreeBody(
  nl: string,
  writeRow: (target: string, append: boolean) => string,
  init = ""
): string {
  const setup = init + "var r = start, out = hdr;";
  const ropeLoop =
    `if (!hasHdr) { ${writeRow("out", false)} r++; }` +
    `while (r < end) { var stop = r + ${TREE_BATCH_SIZE}; if (stop > end) stop = end; var chunk = "";` +
    `for (; r < stop; r++) { ${writeRow("chunk", true)} } out += chunk; } return out;`;
  if (USE_ROPE_CONCAT) {return setup + ropeLoop;}

  // Joining each block flattens its rows. Appending those blocks avoids a
  // second copy of the complete result and keeps V8's rope shallow.
  return setup +
    `if (end - start <= ${V8_FLATTEN_ROW_THRESHOLD}) { ${ropeLoop} }` +
    `var nlStr = ${JSON.stringify(nl)}, buf = new Array(${V8_FLAT_BATCH_SIZE});` +
    `while (r < end) { var n = Math.min(${V8_FLAT_BATCH_SIZE}, end - r);` +
    `var prefix = r === start && !hasHdr ? "" : nlStr;` +
    `for (var i = 0; i < n; i++, r++) { ${writeRow("buf[i]", false)} }` +
    `buf.length = n; out += prefix + buf.join(nlStr); } return out;`;
}

function buildV8PartsRow(
  width: number,
  tags: string,
  delim: string,
  nl: string,
  parts: ReturnType<typeof buildSpecializedRowParts>,
  trustTypedColumns: boolean
) {
  let strColCount = 0;
  for (let i = 0; i < width; i++) {
    if (tags[i] === "s") {strColCount++;}
  }
  const inlineStrQuote = strColCount <= 4;
  const isQuoted = (i: number) => tags[i] === "s" || tags[i] === "q";
  const openFirst = isQuoted(0) ? '"' : "";
  const openNext = isQuoted(0) ? nl + '"' : nl;

  const stmts: Array<string> = [];
  for (let i = 0; i < width; i++) {
    const v = `v${i}`;
    const tag = tags[i];
    if (tag === "d" || tag === "D") {
      stmts.push(`parts[p++]=fmt(${v});`);
    } else if (tag === "q") {
      stmts.push(`parts[p++]=esc(${v});`);
    } else if (tag === "s") {
      stmts.push(inlineStrQuote
        ? `parts[p++]=${v}.indexOf('"')===-1?${v}:esc(${v});`
        : `parts[p++]=${v};`);
    } else if (tag === "i" || tag === "I" || tag === "f" || tag === "n" || tag === "p") {
      stmts.push(`parts[p++]=${v};`);
    } else if (tag === "b") {
      stmts.push(`parts[p++]=${v}?"true":"false";`);
    } else {
      const genericCell =
        `(typeof ${v}==='string'?('"'+(${v}.indexOf('"')===-1?${v}:esc(${v}))+'"'):` +
        `(typeof ${v}==='number'||typeof ${v}==='boolean')?${v}:` +
        `${v}==null?'':'"'+esc(String(${v}))+'"')`;
      stmts.push(`parts[p++]=${genericCell};`);
    }
    const lit = (isQuoted(i) ? '"' : "") + (i + 1 < width ? delim + (isQuoted(i + 1) ? '"' : "") : "");
    if (lit) {stmts.push(`parts[p++]=${JSON.stringify(lit)};`);}
  }
  const body = stmts.join("");
  const maxSlots = stmts.length + 1;
  const wrap = (open: string, slowPrefix: string) => {
    const fast = (open ? `parts[p++]=${JSON.stringify(open)};` : "") + body;
    if (parts.guardExpr) {
      return `if(${parts.guardExpr}){${fast}}else{parts[p++]=\`${slowPrefix}${parts.slowRow}\`;}`;
    }
    return trustTypedColumns ? fast : `parts[p++]=\`${slowPrefix}${parts.slowRow}\`;`;
  };
  return {
    fastFirst: wrap(openFirst, ""),
    fastNext: wrap(openNext, escapeTemplateText(nl)),
    maxSlots,
  };
}

function compileRangeTree(
  layout: "object" | "array" | "columnar",
  width: number,
  tags: string,
  delim: string,
  nl: string,
  readCell: (column: number) => string
) {
  const columnar = layout === "columnar";
  const arrays = layout === "array";
  const parameters = [columnar ? "cols" : "data", "start", "end", "hdr", "hasHdr", "fmt", "esc"];
  if (arrays) {parameters.push("fb", "delim");}

  // Tile wide schemas (> 64 cols) into 64-col segments so each generated function
  // stays within V8 TurboFan / JSC FTL bytecode budgets with monomorphic ICs.
  if (width > JIT_TILE_COLS) {
    const segFns: Array<unknown> = [];
    const segParamNames: Array<string> = [];
    for (let segStart = 0, sIdx = 0; segStart < width; segStart += JIT_TILE_COLS, sIdx++) {
      const segLen = Math.min(JIT_TILE_COLS, width - segStart);
      const segTags = tags.slice(segStart, segStart + segLen);
      const segParts = buildSpecializedRowParts(
        segLen,
        segTags,
        delim,
        (j) => readCell(segStart + j)
      );
      const segRow = rowExpression(segParts, "", columnar);
      if (columnar) {
        const segInit = `var ${Array.from({ length: segLen }, (_, j) => `c${segStart + j} = cols[${segStart + j}]`).join(", ")};`;
        segFns.push(new Function("cols", "r", "fmt", "esc", `${segInit} var ${segParts.varsDecl}; return ${segRow};`));
      } else {
        segFns.push(new Function("o", "fmt", "esc", `var ${segParts.varsDecl}; return ${segRow};`));
      }
      segParamNames.push(`seg${sIdx}`);
    }
    const callSeg = (sIdx: number) =>
      columnar ? `seg${sIdx}(cols, r, fmt, esc)` : `seg${sIdx}(o, fmt, esc)`;
    const dLit = JSON.stringify(delim);
    const joinExpr = segParamNames.map((_, sIdx) => callSeg(sIdx)).join(` + ${dLit} + `);
    const body = buildTreeBody(
      nl,
      (target, append) => {
        const op = append ? "+=" : "=";
        const prefix = append ? `${JSON.stringify(nl)} + ` : "";
        if (columnar) {return `${target} ${op} ${prefix}${joinExpr};`;}
        if (!arrays) {return `var o = data[r]; ${target} ${op} ${prefix}${joinExpr};`;}
        const fallback = append ? `${JSON.stringify(nl)} + fb(o, delim)` : "fb(o, delim)";
        return `var o = data[r]; if (o.length === ${width}) { ${target} ${op} ${prefix}${joinExpr}; } else { ${target} ${op} ${fallback}; }`;
      },
      ""
    );
    const factory = new Function(...segParamNames, `return function(${parameters.join(", ")}) { ${body} };`) as (
      ...args: Array<unknown>
    ) => unknown;
    return factory(...segFns);
  }

  const parts = buildSpecializedRowParts(width, tags, delim, readCell);
  const row = rowExpression(parts, "", columnar);
  const rowWithNewline = rowExpression(parts, escapeTemplateText(nl), columnar);
  // A range captures each column reference before any cell access.
  const init = columnar
    ? `var ${Array.from({ length: width }, (_, i) => `c${i} = cols[${i}]`).join(", ")};`
    : "";

  // On V8 text-heavy schemas, flatten batches via pre-sized parts[] + join("")
  // instead of building 20-node per-row ConsStrings.
  const useV8FlatParts = !USE_ROPE_CONCAT && (tags.includes("s") || tags.includes("q"));
  if (useV8FlatParts) {
    const v8Parts = buildV8PartsRow(width, tags, delim, nl, parts, columnar);
    const rowsPerBatch = Math.max(16, Math.min(V8_FLAT_BATCH_SIZE, Math.floor(4096 / v8Parts.maxSlots)));
    const writeRope = (target: string, append: boolean) => {
      const op = append ? "+=" : "=";
      const write = `var ${parts.varsDecl}; ${target} ${op} ${append ? rowWithNewline : row};`;
      if (columnar) {return write;}
      if (!arrays) {return `var o = data[r]; ${write}`;}
      const fallback = append ? `${JSON.stringify(nl)} + fb(o, delim)` : "fb(o, delim)";
      return `var o = data[r]; if (o.length === ${width}) { ${write} } else { ${target} ${op} ${fallback}; }`;
    };
    const writeFlat = (firstRow: boolean) => {
      const code = `var ${parts.varsDecl}; ${firstRow ? v8Parts.fastFirst : v8Parts.fastNext}`;
      if (columnar) {return code;}
      if (!arrays) {return `var o = data[r]; ${code}`;}
      const fbPush = firstRow ? "parts[p++]=fb(o,delim);" : "parts[p++]=nlStr;parts[p++]=fb(o,delim);";
      return `var o = data[r]; if (o.length === ${width}) { ${code} } else { ${fbPush} }`;
    };
    const ropeLoop =
      `if (!hasHdr) { ${writeRope("out", false)} r++; }` +
      `while (r < end) { var stop = r + ${TREE_BATCH_SIZE}; if (stop > end) stop = end; var chunk = "";` +
      `for (; r < stop; r++) { ${writeRope("chunk", true)} } out += chunk; } return out;`;
    const body =
      init +
      "var r = start, out = hdr;" +
      `if (end - start <= ${V8_FLATTEN_ROW_THRESHOLD}) { ${ropeLoop} }` +
      `var nlStr = ${JSON.stringify(nl)}, parts = new Array(${rowsPerBatch * v8Parts.maxSlots});` +
      `while (r < end) { var stop = r + ${rowsPerBatch}; if (stop > end) stop = end; var p = 0;` +
      `if (r === start && !hasHdr) { ${writeFlat(true)} r++; }` +
      `for (; r < stop; r++) { ${writeFlat(false)} }` +
      `parts.length = p; out += parts.join(""); } return out;`;
    return new Function(...parameters, body);
  }

  const body = buildTreeBody(
    nl,
    (target, append) => {
      const op = append ? "+=" : "=";
      const write = `var ${parts.varsDecl}; ${target} ${op} ${append ? rowWithNewline : row};`;
      if (columnar) {return write;}
      if (!arrays) {return `var o = data[r]; ${write}`;}
      const fallback = append ? `${JSON.stringify(nl)} + fb(o, delim)` : "fb(o, delim)";
      return `var o = data[r]; if (o.length === ${width}) { ${write} } else { ${target} ${op} ${fallback}; }`;
    },
    init
  );
  return new Function(...parameters, body);
}

type BytesEncoder<Data, Extra extends Array<unknown>> = (
  data: Data,
  start: number,
  end: number,
  headerBytes: Uint8Array | null,
  hasHeader: boolean,
  format: typeof formatDecimal,
  ...extra: Extra
) => Uint8Array;

type RangeTree<Data, Extra extends Array<unknown>> = ((
  data: Data,
  start: number,
  end: number,
  header: string,
  hasHeader: boolean,
  format: typeof formatDecimal,
  ...extra: Extra
) => string) & {
  encodeBytes?: BytesEncoder<Data, Extra>;
};

const DEC_PROBE_ROWS = 16;
const decProbePages = new Set<number>();

function checkDecimalProbeVal(val: unknown): boolean {
  if (typeof val !== "number") {return true;}
  const cents = Math.round(val * 100);
  if (cents / 100 !== val) {return false;}
  decProbePages.add(Math.floor(cents / DECIMAL_SLOTS));
  return true;
}

function encodeProbePrefix<Data>(
  tags: string,
  delim: string,
  nl: string,
  readCell: (data: Data, row: number, col: number) => unknown,
  colCount: number,
  fallbackRow: ((data: Data, row: number) => string | null) | null,
  data: Data,
  start: number,
  end: number,
  header: string,
  hasHeader: boolean
) {
  decProbePages.clear();
  let narrow = true;
  let out = header;
  for (let r = start; r < end; r++) {
    let line: string;
    const fb = fallbackRow !== null ? fallbackRow(data, r) : null;
    if (fb !== null) {
      line = fb;
    } else {
      let rowStr = "";
      for (let c = 0; c < colCount; c++) {
        const val = readCell(data, r, c);
        const tag = tags[c];
        if ((tag === "d" || tag === "D") && !checkDecimalProbeVal(val)) {
          narrow = false;
        }
        if (c > 0) {rowStr += delim;}
        rowStr += encodeCellDefault(val);
      }
      line = rowStr;
    }
    if (r === start && !hasHeader) {out = line;}
    else {out += nl + line;}
  }
  return { text: out, narrow };
}

function confirmDecimalRange<Data, Extra extends Array<unknown>>(
  compiled: RangeTree<Data, Extra>,
  tags: string,
  delim: string,
  nl: string,
  colCount: number,
  readCell: (data: Data, row: number, col: number) => unknown,
  fallbackRow: ((data: Data, row: number) => string | null) | null,
  compileNative: (tags: string) => RangeTree<Data, Extra> | null,
  captureColumns?: (data: Data) => Data
): RangeTree<Data, Extra> {
  const count = tags.match(/[dD]/g)?.length ?? 0;
  if (count === 0) {return compiled;}
  const nativeTags = tags.replaceAll("d", "n").replaceAll("D", "f");
  let native: RangeTree<Data, Extra> | null = null;
  const wrapped: RangeTree<Data, Extra> = (data, start, end, header, hasHeader, format, ...extra) => {
    ensureDecimalCache();
    if (end - start <= 256) {return compiled(data, start, end, header, hasHeader, format, ...extra);}
    // Encode the prefix without passing a probe closure into `compiled`, keeping
    // `compiled`'s `fmt` parameter 100% monomorphic (`formatDecimal`) for JSC FTL inlining.
    const input = captureColumns ? captureColumns(data) : data;
    const prefixEnd = start + DEC_PROBE_ROWS;
    const { text: prefix, narrow } = encodeProbePrefix(
      tags, delim, nl, readCell, colCount, fallbackRow, input, start, prefixEnd, header, hasHeader
    );
    const rest = narrow && decProbePages.size <= 2 * count
      ? compiled
      : (native ??= compileNative(nativeTags)) ?? compiled;
    return rest(input, prefixEnd, end, prefix, true, format, ...extra);
  };
  if (compiled.encodeBytes) {
    wrapped.encodeBytes = (data, start, end, headerBytes, hasHeader, format, ...extra) => {
      ensureDecimalCache();
      if (end - start <= 256) {
        return compiled.encodeBytes!(data, start, end, headerBytes, hasHeader, format, ...extra);
      }
      const input = captureColumns ? captureColumns(data) : data;
      const prefixEnd = start + DEC_PROBE_ROWS;
      const { text: prefix, narrow } = encodeProbePrefix(
        tags, delim, nl, readCell, colCount, fallbackRow, input, start, prefixEnd, "", hasHeader
      );
      const rest = narrow && decProbePages.size <= 2 * count
        ? compiled
        : (native ??= compileNative(nativeTags)) ?? compiled;
      const prefixBytes = encodeUTF8(prefix);
      const combinedHeader = headerBytes && headerBytes.byteLength > 0
        ? concatUint8Arrays([headerBytes, prefixBytes])
        : prefixBytes;
      if (rest.encodeBytes) {
        return rest.encodeBytes(input, prefixEnd, end, combinedHeader, true, format, ...extra);
      }
      const tailBytes = encodeUTF8(rest(input, prefixEnd, end, "", true, format, ...extra));
      return concatUint8Arrays([combinedHeader, tailBytes]);
    };
  }
  return wrapped;
}

// Repeated short ASCII cells can be copied as words without allocating a row string.
// A cache hit compares the actual cell, so the hash never determines its spelling.
const STRING_WORD_SLOTS = 256;

function withPackedNumbers<T extends CompiledObjectTreeFn | CompiledColumnarTreeFn>(
  fallback: T,
  keys: ReadonlyArray<string> | null,
  width: number,
  tags: string,
  delim: string,
  nl: string
): T {
  const columnar = keys === null;
  const allowBool = !USE_ROPE_CONCAT;
  const numCols = allowBool ? tags.replaceAll("s", "").replaceAll("b", "").length : tags.replaceAll("s", "").length;
  if (width === 0 || numCols === 0 || (columnar ? (allowBool ? /[^dpnisfDIb]/ : /[^dpnisfDI]/) : (allowBool ? /[^dpnisb]/ : /[^dpnis]/)).test(tags) ||
      numCols < width / 2 ||
      delim.length !== 1 || delim.charCodeAt(0) > 127 || (nl !== "\n" && nl !== "\r\n")) {return fallback;}

  const delimCode = delim.charCodeAt(0);
  const crlf = nl === "\r\n";

  function buildSegCells(segStart: number, segEnd: number): string {
    const lines: Array<string> = [];
    for (let i = segStart; i < segEnd; i++) {
      const v = `v${i}`;
      const acc = columnar ? `data[${i}][r]` : propAccessExpr(keys[i]!);
      const tag = tags[i];
      if (tag === "s") {
        lines.push(
          `const ${v} = ${acc};` +
          `if (typeof ${v} !== "string") { bail.col = ${i}; bail.val = ${v}; return ~p; }` +
          `const np${i} = writeStr(buf, view, p, ${v});` +
          `if (np${i} < 0) { bail.col = ${i}; bail.val = ${v}; return ~p; }` +
          `p = np${i};`
        );
      } else if (tag === "I") {
        lines.push(
          `const ${v} = ${acc};` +
          `if (${v} === 0) { buf[p++] = 48; buf[p++] = ${delimCode}; }` +
          `else if (${v} === 1) { buf[p++] = 49; buf[p++] = ${delimCode}; }` +
          `else { p = writeNum(buf, view, p, ${v}, ${i}); }`
        );
      } else if (tag === "i") {
        lines.push(
          `const ${v} = ${acc};` +
          `if (${v} === 0) { buf[p++] = 48; buf[p++] = ${delimCode}; }` +
          `else if (${v} === 1) { buf[p++] = 49; buf[p++] = ${delimCode}; }` +
          `else if (typeof ${v} === "number") { p = writeNum(buf, view, p, ${v}, ${i}); }` +
          `else { bail.col = ${i}; bail.val = ${v}; return ~p; }`
        );
      } else if (tag === "b") {
        lines.push(
          `const ${v} = ${acc};` +
          `if (${v} === true) { buf[p++] = 116; buf[p++] = 114; buf[p++] = 117; buf[p++] = 101; buf[p++] = ${delimCode}; }` +
          `else if (${v} === false) { buf[p++] = 102; buf[p++] = 97; buf[p++] = 108; buf[p++] = 115; buf[p++] = 101; buf[p++] = ${delimCode}; }` +
          `else { bail.col = ${i}; bail.val = ${v}; return ~p; }`
        );
      } else if (tag === "f" || tag === "D") {
        lines.push(
          `const ${v} = ${acc};` +
          `p = (${v} | 0) === ${v} ? writeInt(buf, p, ${v}, ${delimCode}) : writeNum(buf, view, p, ${v}, ${i});`
        );
      } else {
        lines.push(
          `const ${v} = ${acc};` +
          `if (typeof ${v} !== "number") { bail.col = ${i}; bail.val = ${v}; return ~p; }` +
          `p = (${v} | 0) === ${v} ? writeInt(buf, p, ${v}, ${delimCode}) : writeNum(buf, view, p, ${v}, ${i});`
        );
      }
    }
    return lines.join("\n");
  }

  const compilePacked = (): T => {
    const writeFloat = createF64ByteWriter(delimCode, width);
    const strKeys = new Array<string | undefined>(STRING_WORD_SLOTS);
    const strWords = new Uint32Array(STRING_WORD_SLOTS * 3);
    const strLens = new Uint8Array(STRING_WORD_SLOTS);

    function writeShortAscii(buf: Uint8Array, view: DataView, p: number, v: string): number {
      const len = v.length;
      if (len <= 9) {
        const slot = (len * 31 + (len > 0 ? v.charCodeAt(0) * 7 + v.charCodeAt(len - 1) : 0)) & (STRING_WORD_SLOTS - 1);
        if (strKeys[slot] === v) {
          const base = slot * 3;
          view.setUint32(p, strWords[base]!, true);
          view.setUint32(p + 4, strWords[base + 1]!, true);
          view.setUint32(p + 8, strWords[base + 2]!, true);
          return p + strLens[slot]!;
        }
        let q = p;
        buf[q++] = 34;
        for (let i = 0; i < len; i++) {
          const code = v.charCodeAt(i);
          if (code > 127 || code === 34) {return -1;}
          buf[q++] = code;
        }
        buf[q++] = 34;
        buf[q++] = delimCode;
        const total = q - p;
        const base = slot * 3;
        strWords[base] = view.getUint32(p, true);
        strWords[base + 1] = view.getUint32(p + 4, true);
        strWords[base + 2] = view.getUint32(p + 8, true);
        strLens[slot] = total;
        strKeys[slot] = v;
        return q;
      }
      if (len <= 32) {
        let q = p;
        buf[q++] = 34;
        for (let i = 0; i < len; i++) {
          const code = v.charCodeAt(i);
          if (code > 127 || code === 34) {return -1;}
          buf[q++] = code;
        }
        buf[q++] = 34;
        buf[q++] = delimCode;
        return q;
      }
      return -1;
    }

    type RowSegFn = (
      oOrData: unknown,
      r: number,
      buf: Uint8Array,
      view: DataView,
      p: number,
      bail: { col: number; val: unknown }
    ) => number;

    const segs: Array<RowSegFn> = [];
    const argName = columnar ? "data" : "o";
    try {
      for (let s = 0; s < width; s += JIT_TILE_COLS) {
        const segEnd = Math.min(width, s + JIT_TILE_COLS);
        const fn = new Function(
          "writeInt", "writeNum", "writeStr",
          `return function(${argName}, r, buf, view, p, bail) {\n${buildSegCells(s, segEnd)}\nreturn p;\n};`
        ) as (
          wi: typeof writeInt32,
          wn: typeof writeFloat,
          ws: typeof writeShortAscii
        ) => RowSegFn;
        segs.push(fn(writeInt32, writeFloat, writeShortAscii));
      }
    } catch {
      return fallback;
    }

    const maxRowBytes = width * 36 + 32;
    const bufSize = Math.max(32_768, maxRowBytes * 2 + 1024);
    const flushLimit = bufSize - maxRowBytes;
    const sharedBuf = new Uint8Array(bufSize);
    const sharedView = new DataView(sharedBuf.buffer);
    const sharedNodeBuf = USE_NODE_BUFFER
      ? Buffer.from(sharedBuf.buffer, sharedBuf.byteOffset, sharedBuf.byteLength)
      : null;
    const decoder = new TextDecoder();
    const bail = { col: 0, val: undefined as unknown };
    let inUse = false;

    const finishBailRow = (data: unknown, r: number): string => {
      let rest = encodeCellDefault(bail.val);
      if (columnar) {
        const cols = data as ReadonlyArray<Float64Array | ReadonlyArray<unknown>>;
        for (let j = bail.col + 1; j < width; j++) {
          rest += delim + encodeCellDefault(cols[j]![r]);
        }
      } else {
        const o = (data as ReadonlyArray<Record<string, unknown>>)[r]!;
        for (let j = bail.col + 1; j < width; j++) {
          rest += delim + encodeCellDefault(o[keys[j]!]);
        }
      }
      return rest;
    };

    const run = (
      data: unknown,
      start: number,
      end: number,
      hdr: string,
      hdrBytes: Uint8Array | null,
      hasHdr: boolean,
      fmt: typeof formatDecimal,
      esc: (s: string) => string,
      asBytes: boolean
    ): string | Uint8Array => {
      const local = inUse;
      const buf = local ? new Uint8Array(bufSize) : sharedBuf;
      const view = local ? new DataView(buf.buffer) : sharedView;
      const nodeBuf = asBytes
        ? null
        : local
          ? (USE_NODE_BUFFER ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength) : null)
          : sharedNodeBuf;
      const flushStr = (len: number) =>
        nodeBuf ? nodeBuf.toString("latin1", 0, len) : decoder.decode(buf.subarray(0, len));
      if (!local) {inUse = true;}
      try {
        let out = hdr;
        const chunks: Array<Uint8Array> | null = asBytes ? [] : null;
        if (chunks && hdrBytes && hdrBytes.byteLength > 0) {chunks.push(hdrBytes);}
        let p = 0;
        const segCount = segs.length;
        const seg0 = segs[0]!;
        const rows = columnar ? null : (data as ReadonlyArray<Record<string, unknown>>);
        for (let r = start; r < end; r++) {
          if (p > flushLimit) {
            if (chunks) {chunks.push(buf.slice(0, p));}
            else {out += flushStr(p);}
            p = 0;
          }
          if (r !== start || hasHdr) {
            if (crlf) {buf[p++] = 13;}
            buf[p++] = 10;
          }
          const target = rows !== null ? rows[r]! : data;
          let nextP = seg0(target, r, buf, view, p, bail);
          for (let s = 1; nextP >= 0 && s < segCount; s++) {
            nextP = segs[s]!(target, r, buf, view, nextP, bail);
          }
          if (nextP >= 0) {
            p = nextP - 1; // Drop the final cell delimiter.
            continue;
          }
          const flushedP = ~nextP;
          const bailText = finishBailRow(data, r);
          if (chunks) {
            if (flushedP > 0) {chunks.push(buf.slice(0, flushedP));}
            chunks.push(encodeUTF8(bailText));
            if (r + 1 < end) {
              chunks.push(encodeRangeToBytes(fallback as RangeTree<unknown, [typeof escapeQuotes]>, data, r + 1, end, null, false, true, [esc]));
            }
            return concatUint8Arrays(chunks);
          }
          out += flushStr(flushedP) + bailText;
          return r + 1 < end ? (fallback as (d: unknown, s: number, e: number, h: string, hh: boolean, f: typeof formatDecimal, es: (s: string) => string) => string)(data, r + 1, end, out, true, fmt, esc) : out;
        }
        if (chunks) {
          if (p > 0) {chunks.push(buf.slice(0, p));}
          return concatUint8Arrays(chunks);
        }
        return p > 0 ? out + flushStr(p) : out;
      } finally {
        if (!local) {inUse = false;}
      }
    };

    const runRowsText = ((data: unknown, start: number, end: number, hdr: string, hasHdr: boolean, fmt: typeof formatDecimal, esc: (s: string) => string) =>
      run(data, start, end, hdr, null, hasHdr, fmt, esc, false) as string) as T;
    runRowsText.encodeBytes = ((data: unknown, start: number, end: number, hdrBytes: Uint8Array | null, hasHdr: boolean, fmt: typeof formatDecimal, esc: (s: string) => string) =>
      run(data, start, end, "", hdrBytes, hasHdr, fmt, esc, true) as Uint8Array) as T["encodeBytes"];
    return runRowsText;
  };

  let packed: T | undefined;
  const wrapped = ((data: unknown, start: number, end: number, hdr: string, hasHdr: boolean, fmt: typeof formatDecimal, esc: (s: string) => string) => {
    const encode = end - start >= 1024 ? (packed ??= compilePacked()) : fallback;
    return (encode as (d: unknown, s: number, e: number, h: string, hh: boolean, f: typeof formatDecimal, es: (s: string) => string) => string)(data, start, end, hdr, hasHdr, fmt, esc);
  }) as T;
  wrapped.encodeBytes = ((data: unknown, start: number, end: number, headerBytes: Uint8Array | null, hasHdr: boolean, fmt: typeof formatDecimal, esc: (s: string) => string) => {
    if (end - start >= 1024) {
      const encode = (packed ??= compilePacked());
      if (encode.encodeBytes) {
        return (encode.encodeBytes as BytesEncoder<unknown, [typeof escapeQuotes]>)(data, start, end, headerBytes, hasHdr, fmt, esc);
      }
    }
    const bodyBytes = encodeRangeToBytes(fallback as RangeTree<unknown, [typeof escapeQuotes]>, data, start, end, null, false, hasHdr, [esc]);
    return headerBytes && headerBytes.byteLength > 0
      ? concatUint8Arrays([headerBytes, bodyBytes])
      : bodyBytes;
  }) as T["encodeBytes"];
  return wrapped;
}

const PAGE_ROWS = 512;
const INPUT_LIMIT = 128 * 1024;
const OUTPUT_START = INPUT_LIMIT;
const META_START = 512 * 1024;

function createTextPageEncoder() {
  const module = STATIC_WASM_ENCODE
    ? STATIC_ENCODE_MODULE!
    : new WebAssembly.Module(createWASMEncodeBytes());
  const { exports } = new WebAssembly.Instance(module);
  const memory = (exports.memory as WebAssembly.Memory).buffer;
  const pageEncoder = new TextEncoder();
  const asciiDecoder = new TextDecoder();
  const input = new Uint8Array(memory, 0, INPUT_LIMIT);
  const output = new Uint8Array(memory);
  const nodeOutput = typeof Buffer === "undefined" ? undefined : Buffer.from(memory);
  const metadata = new Uint32Array(memory, META_START);
  const encode = exports.encode as (
    src: number, dst: number, meta: number, rows: number, width: number, delimiter: number, crlf: number
  ) => number;
  const encodeRaw = (
    raw: string, sizes: Int32Array, rows: number, width: number, delim: string, nl: string, prefix: boolean
  ): [number, number] | null => {
    if (raw.length > INPUT_LIMIT - 16) {return null;}
    // A truncated UTF-8 write ends within three bytes of the limit, beyond raw.length.
    const written = nodeOutput && !USE_ROPE_CONCAT
      ? nodeOutput.write(raw, 0, INPUT_LIMIT, "utf8")
      : pageEncoder.encodeInto(raw, input).written;
    if (written !== raw.length) {return null;}
    // Only primitive strings and local typed arrays are touched while WASM owns the page.
    const cellCount = rows * width;
    metadata.set(cellCount === sizes.length ? sizes : sizes.subarray(0, cellCount));
    const end = encode(0, OUTPUT_START, META_START, rows, width, delim.charCodeAt(0), +(nl === "\r\n"));
    const start = OUTPUT_START + (prefix ? 0 : nl.length);
    return [start, end];
  };
  return {
    encodeString(raw: string, sizes: Int32Array, rows: number, width: number, delim: string, nl: string, prefix: boolean): string | null {
      const range = encodeRaw(raw, sizes, rows, width, delim, nl, prefix);
      if (range === null) {return null;}
      const [start, end] = range;
      return nodeOutput ? nodeOutput.toString("latin1", start, end) : asciiDecoder.decode(output.subarray(start, end));
    },
    encodeBytes(raw: string, sizes: Int32Array, rows: number, width: number, delim: string, nl: string, prefix: boolean): Uint8Array | null {
      const range = encodeRaw(raw, sizes, rows, width, delim, nl, prefix);
      if (range === null) {return null;}
      return output.slice(range[0], range[1]);
    },
  };
}

let encodeTextPage: ReturnType<typeof createTextPageEncoder> | null | undefined;

function sampleTextPageStats(
  data: ReadonlyArray<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
  start: number,
  end: number
) {
  const span = end - start;
  const samples = Math.min(8, span);
  const step = Math.max(1, Math.floor(span / samples));
  let nonAsciiRows = 0;
  let nonLatin1Rows = 0;
  let totalChars = 0;
  for (let s = 0; s < samples; s++) {
    const row = data[s === samples - 1 ? end - 1 : start + s * step];
    if (!row) {continue;}
    let foundNonAscii = false;
    let foundNonLatin1 = false;
    for (let c = 0; c < keys.length; c++) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(row, keys[c]!);
      } catch {
        continue;
      }
      const v: unknown = desc && "value" in desc ? desc.value : undefined;
      if (typeof v === "string") {
        totalChars += v.length;
        if (!foundNonLatin1) {
          for (let i = 0; i < v.length; i++) {
            const code = v.charCodeAt(i);
            if (code > 127) {
              foundNonAscii = true;
              if (code > 255) {
                foundNonLatin1 = true;
                break;
              }
            }
          }
        }
      } else if (typeof v === "number") {
        totalChars += 8;
      } else if (typeof v === "boolean") {
        totalChars += 5;
      }
    }
    if (foundNonAscii) {nonAsciiRows++;}
    if (foundNonLatin1) {nonLatin1Rows++;}
  }
  return { nonAsciiRows, nonLatin1Rows, avgRowChars: Math.ceil(totalChars / Math.max(1, samples)) };
}

function writeLatin1QuotedStr(buf: Uint8Array, p: number, s: string, delimCode: number): number {
  const len = s.length;
  buf[p++] = 34;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c > 255) {return -1;}
    buf[p++] = c;
    if (c === 34) {buf[p++] = 34;}
  }
  buf[p++] = 34;
  buf[p++] = delimCode;
  return p;
}

function writeUtf8QuotedStr(buf: Uint8Array, p: number, s: string, delimCode: number): number {
  const len = s.length;
  buf[p++] = 34;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 128) {
      buf[p++] = c;
      if (c === 34) {buf[p++] = 34;}
    } else if (c < 2048) {
      buf[p++] = 0xc0 | (c >> 6);
      buf[p++] = 0x80 | (c & 0x3f);
    } else {
      return -1;
    }
  }
  buf[p++] = 34;
  buf[p++] = delimCode;
  return p;
}

function createLatin1BufferEncoder(
  fallback: CompiledObjectTreeFn,
  keys: ReadonlyArray<string>,
  delim: string,
  nl: string
): CompiledObjectTreeFn | null {
  const width = keys.length;
  const delimCode = delim.charCodeAt(0);
  const crlf = nl === "\r\n";
  const bufSize = 131_072;
  const writeFloat = createF64ByteWriter(delimCode, width);

  const cellLines = keys.map((key, i) =>
    `v=${propAccessExpr(key)};` +
    `if(typeof v==="string"){` +
    `n=(v.length<<1)+4;` +
    `if(p+n>${bufSize}){if(rs>0){fl(rs);b.copyWithin(0,rs,p);p-=rs;rs=0;}if(p+n>${bufSize})break row;}` +
    `p=ws(b,p,v,${delimCode});if(p<0)break row;` +
    `}else if(typeof v==="number"){p=(v|0)===v?wi(b,p,v,${delimCode}):wn(b,vw,p,v,${i});` +
    `}else if(v==null){b[p++]=${delimCode};` +
    `}else if(typeof v==="boolean"){` +
    `if(v){b[p++]=116;b[p++]=114;b[p++]=117;b[p++]=101;}else{b[p++]=102;b[p++]=97;b[p++]=108;b[p++]=115;b[p++]=101;}b[p++]=${delimCode};` +
    `}else break row;`
  ).join("");

  const flushLimit = bufSize - Math.max(4096, width * 32 + 64);
  const body = `
    const sb=Buffer.allocUnsafe(${bufSize}),sv=new DataView(sb.buffer,sb.byteOffset,sb.byteLength);
    let busy=false;
    function run(data,start,end,hdr,hdrB,hasHdr,fmt,esc,asB){
      const loc=busy,b=loc?Buffer.allocUnsafe(${bufSize}):sb,vw=loc?new DataView(b.buffer,b.byteOffset,b.byteLength):sv,ws=asB?wu:wl;
      if(!loc)busy=true;
      try{
        const sc=asB?null:[],bc=asB?[]:null;
        if(sc&&hdr.length)sc.push(hdr);
        if(bc&&hdrB&&hdrB.byteLength)bc.push(hdrB);
        const fl=m=>{if(m>0){if(bc)bc.push(Uint8Array.prototype.slice.call(b,0,m));else sc.push(b.toString("latin1",0,m));}};
        let p=0,bails=0,v,n;
        for(let r=start;r<end;r++){
          if(p>${flushLimit}){fl(p);p=0;}
          let rs=p;
          if(r!==start||hasHdr){${crlf ? "b[p++]=13;" : ""}b[p++]=10;}
          const o=data[r];
          row:{${cellLines}p--;continue;}
          p=rs;if(p>0){fl(p);p=0;}
          const f=(r!==start||hasHdr?nl:"")+er(o,keys,${width},delim);
          if(bc)bc.push(toU(f));else sc.push(f);
          if(++bails>=32&&(bails<<2)>r-start+1){
            if(bc){if(r+1<end)bc.push(toB(fb,data,r+1,end,null,false,true,[esc]));return cat(bc);}
            const pfx=sc.length===1?sc[0]:sc.join("");
            return r+1<end?fb(data,r+1,end,pfx,true,fmt,esc):pfx;
          }
        }
        if(p>0)fl(p);
        return bc?cat(bc):sc.length===0?"":sc.length===1?sc[0]:sc.join("");
      }finally{if(!loc)busy=false;}
    }
    function fn(d,s,e,h,hh,f,es){return run(d,s,e,h,null,hh,f,es,false);}
    fn.encodeBytes=function(d,s,e,hb,hh,f,es){return run(d,s,e,"",hb,hh,f,es,true);};
    return fn;`;

  try {
    return (new Function("wi", "wn", "wl", "wu", "er", "keys", "delim", "nl", "fb", "toU", "cat", "toB", body) as (
      wi: typeof writeInt32, wn: typeof writeFloat, wl: typeof writeLatin1QuotedStr, wu: typeof writeUtf8QuotedStr,
      er: typeof encodeObjectRowDefault, k: ReadonlyArray<string>, d: string, n: string,
      fb: CompiledObjectTreeFn, toU: typeof encodeUTF8, cat: typeof concatUint8Arrays, toB: typeof encodeRangeToBytes
    ) => CompiledObjectTreeFn)(
      writeInt32, writeFloat, writeLatin1QuotedStr, writeUtf8QuotedStr, encodeObjectRowDefault,
      keys, delim, nl, fallback, encodeUTF8, concatUint8Arrays, encodeRangeToBytes
    );
  } catch {
    return null;
  }
}

function renderTextPage(
  raw: string, sizes: Int32Array, rows: number, width: number,
  delim: string, nl: string, prefix: boolean
): string {
  const parts: Array<string> = [];
  let offset = 0, cell = 0;
  for (let r = 0; r < rows; r++) {
    if (r || prefix) {parts.push(nl);}
    for (let c = 0; c < width; c++) {
      if (c) {parts.push(delim);}
      const flags = sizes[cell++]!;
      if (flags >= 32) {
        parts.push(String(flags - 32));
        continue;
      }
      const end = offset + (flags < 0 ? ~flags : flags);
      const value = raw.slice(offset, end);
      parts.push(flags < 0 ? escapeCSVString(value) : value);
      offset = end;
    }
  }
  return parts.join("");
}

function withInterpretedTextPages(
  fallback: SessionWriter<ReadonlyArray<Record<string, unknown>>>,
  keys: ReadonlyArray<string>,
  tags: string,
  delim: string,
  nl: string
): SessionWriter<ReadonlyArray<Record<string, unknown>>> {
  if (keys.length < 4 || keys.length > JIT_TILE_COLS || tags.includes("q") || tags.split("s").length - 1 < keys.length / 2 ||
      delim.length !== 1 || delim.charCodeAt(0) > 127 || (nl !== "\n" && nl !== "\r\n")) {return fallback;}
  const kLen = keys.length;
  const pageRows = Math.min(PAGE_ROWS, Math.floor(8192 / kLen));
  const intCols = new Uint8Array(kLen);
  for (let i = 0; i < kLen; i++) {
    const t = tags[i];
    if (t === "n" || t === "p" || t === "i") {intCols[i] = 1;}
  }
  const sharedSizes = new Int32Array(pageRows * kLen);
  const sharedParts: Array<string> = [];
  return (data, start, end, hdr, hasHdr, fmt, esc, arrFallback, d) => {
    if (end - start >= 1024 && encodeTextPage !== null && sampleTextPageStats(data, keys, start, end).nonAsciiRows < 2) {
      if (encodeTextPage === undefined) {
        try {
          encodeTextPage = createTextPageEncoder();
        } catch {
          encodeTextPage = null;
        }
      }
      if (encodeTextPage) {
        let out = hdr;
        let consecMisses = 0;
        let misses = 0;
        for (let r = start; r < end;) {
          const first = r;
          const stop = Math.min(r + pageRows, end);
          const prefix = hasHdr || first !== start;
          let n = 0;
          let t = 0;
          for (; r < stop; r++) {
            const o = data[r]!;
            for (let c = 0; c < kLen; c++) {
              const v = o[keys[c]!];
              if (intCols[c] && typeof v === "number" && (v >>> 0) === v && v <= 2_147_483_615) {
                sharedSizes[t + c] = v + 32;
              } else if (typeof v === "string") {
                sharedParts[n++] = v;
                sharedSizes[t + c] = ~v.length;
              } else {
                const isNullish = v === null || v === undefined;
                const s = isNullish ? "" : String(v);
                sharedParts[n++] = s;
                sharedSizes[t + c] = !isNullish && typeof v !== "number" && typeof v !== "boolean" ? ~s.length : s.length;
              }
            }
            t += kLen;
          }
          sharedParts.length = n;
          const raw = sharedParts.join("");
          sharedParts.length = 0;
          const block = encodeTextPage.encodeString(raw, sharedSizes, r - first, kLen, delim, nl, prefix);
          if (block === null) {
            out += renderTextPage(raw, sharedSizes, r - first, kLen, delim, nl, prefix);
            consecMisses++;
            misses++;
            if (consecMisses >= 2 || misses >= 4) {
              return r < end ? fallback(data, r, end, out, true, fmt, esc, arrFallback, d) : out;
            }
            continue;
          }
          consecMisses = 0;
          out += block;
        }
        return out;
      }
    }
    return fallback(data, start, end, hdr, hasHdr, fmt, esc, arrFallback, d);
  };
}

function withTextPages(
  fallback: CompiledObjectTreeFn,
  keys: ReadonlyArray<string>,
  tags: string,
  delim: string,
  nl: string
): CompiledObjectTreeFn {
  let strColCount = 0;
  for (let i = 0; i < tags.length; i++) {
    if (tags[i] === "s" || tags[i] === "q") {strColCount++;}
  }
  if (keys.length < 4 || keys.length > JIT_TILE_COLS || strColCount < keys.length / 2 ||
      delim.length !== 1 || delim.charCodeAt(0) > 127 || (nl !== "\n" && nl !== "\r\n")) {return fallback;}
  const allowWasmText = !USE_ROPE_CONCAT || !tags.includes("q");
  const reads = keys.map((key, i) => `const v${i} = ${propAccessExpr(key)};`).join("\n");
  const cells = keys.map((_, i) => {
    const v = `v${i}`;
    const text = `typeof ${v} === 'string' ? ${v} : ${v} == null ? '' : String(${v})`;
    // Quoted cells store the ones' complement of the UTF-16 length. Unquoted native
    // numbers and booleans take fewer than 32 characters, leaving larger codes for integers.
    const size = `(typeof ${v} === 'string' || (${v} != null && typeof ${v} !== 'number' && typeof ${v} !== 'boolean')) ? ~s${i}.length : s${i}.length`;
    const store = (sizeExpr: string, raw = true) => USE_ROPE_CONCAT && raw
      ? `parts[n++] = s${i}; sizes[t+${i}] = ${sizeExpr};`
      : `sizes[t+${i}] = ${sizeExpr};`;
    if (tags[i] === "n" || tags[i] === "p" || tags[i] === "i") {
      return `let s${i};
        if (typeof ${v} === 'number' && (${v} >>> 0) === ${v} && ${v} <= 2147483615) {
          s${i} = ''; ${store(v + " + 32", false)}
        } else { s${i} = ${text}; ${store(size)} }`;
    }
    return `let s${i};
      if (typeof ${v} === 'string') {
        s${i} = ${v}; ${store(`~s${i}.length`)}
      } else { s${i} = ${text}; ${store(size)} }`;
  }).join("\n");
  // The 384 KiB output area fits worst-case quote doubling of 128 KiB input,
  // at most 11 extra bytes per cell, 1024 bytes of CRLF and the padded SIMD store.
  const maxPageRows = Math.min(PAGE_ROWS, Math.floor(8192 / keys.length));
  const row = USE_ROPE_CONCAT ? "" : `parts[n++] = ${keys.map((_, i) => `s${i}`).join("+")};`;
  const collectPage = `
    let n = 0, t = 0;
    for (; r < stop; r++) {
      const o = data[r]; ${reads}
      ${cells}
      ${row}
      t += ${keys.length};
    }
    parts.length = n;
    const raw = parts.join('');
    parts.length = 0;
  `;
  const body = `
    const sharedSizes = new Int32Array(${maxPageRows * keys.length});
    const sharedParts = [];
    let inUse = false;
    function run(data, start, end, hdr, hdrBytes, hasHdr, fmt, esc, asBytes, curPageRows) {
      const local = inUse;
      const sizes = local ? new Int32Array(${maxPageRows * keys.length}) : sharedSizes;
      const parts = local ? [] : sharedParts;
      if (!local) inUse = true;
      try {
        let out = hdr, consecMisses = 0, misses = 0;
        const chunks = asBytes ? [] : null;
        if (chunks && hdrBytes && hdrBytes.byteLength > 0) chunks.push(hdrBytes);
        for (let r = start; r < end;) {
          const first = r, stop = Math.min(r + curPageRows, end);
          const prefix = hasHdr || first !== start;
          ${collectPage}
          const block = asBytes
            ? page.encodeBytes(raw, sizes, r - first, ${keys.length}, delim, nl, prefix)
            : page.encodeString(raw, sizes, r - first, ${keys.length}, delim, nl, prefix);
          if (block === null) {
            const fb = render(raw, sizes, r - first, ${keys.length}, delim, nl, prefix);
            if (chunks) chunks.push(toUTF8(fb)); else out += fb;
            consecMisses++;
            misses++;
            if (consecMisses >= 2 || misses >= 4) {
              if (chunks) {
                if (r < end) chunks.push(toBytes(fallback, data, r, end, null, false, true, [esc]));
                return concat(chunks);
              }
              return r < end ? fallback(data, r, end, out, true, fmt, esc) : out;
            }
            continue;
          }
          consecMisses = 0;
          if (chunks) chunks.push(block); else out += block;
        }
        return chunks ? concat(chunks) : out;
      } finally {
        parts.length = 0;
        if (!local) inUse = false;
      }
    }
    function encodeStr(data, start, end, hdr, hasHdr, fmt, esc, curPageRows) {
      return run(data, start, end, hdr, null, hasHdr, fmt, esc, false, curPageRows);
    }
    encodeStr.encodeBytes = function(data, start, end, hdrBytes, hasHdr, fmt, esc, curPageRows) {
      return run(data, start, end, "", hdrBytes, hasHdr, fmt, esc, true, curPageRows);
    };
    return encodeStr;
  `;
  type PagedObjectTreeFn = ((
    data: ReadonlyArray<Record<string, unknown>>,
    start: number,
    end: number,
    hdr: string,
    hasHdr: boolean,
    fmt: typeof formatDecimal,
    esc: (s: string) => string,
    curPageRows: number
  ) => string) & {
    encodeBytes?: (
      data: ReadonlyArray<Record<string, unknown>>,
      start: number,
      end: number,
      hdrBytes: Uint8Array | null,
      hasHdr: boolean,
      fmt: typeof formatDecimal,
      esc: (s: string) => string,
      curPageRows: number
    ) => Uint8Array;
  };
  let packed: PagedObjectTreeFn | undefined;
  let latin1Buf: CompiledObjectTreeFn | null | undefined;
  const ensureLatin1 = (): CompiledObjectTreeFn | null => {
    if (latin1Buf === undefined) {
      latin1Buf = !USE_ROPE_CONCAT && USE_NODE_BUFFER
        ? createLatin1BufferEncoder(fallback, keys, delim, nl)
        : null;
    }
    return latin1Buf;
  };
  const wasmFallback: CompiledObjectTreeFn = (data, start, end, hdr, hasHdr, fmt, esc) => {
    if (!USE_ROPE_CONCAT && USE_NODE_BUFFER && end - start >= 1024 && sampleTextPageStats(data, keys, start, end).nonLatin1Rows < 2) {
      const fn = ensureLatin1();
      if (fn) {return fn(data, start, end, hdr, hasHdr, fmt, esc);}
    }
    return fallback(data, start, end, hdr, hasHdr, fmt, esc);
  };
  wasmFallback.encodeBytes = (data, start, end, hdrBytes, hasHdr, fmt, esc) => {
    if (!USE_ROPE_CONCAT && USE_NODE_BUFFER && end - start >= 1024 && sampleTextPageStats(data, keys, start, end).nonLatin1Rows < 2) {
      const fn = ensureLatin1();
      if (fn?.encodeBytes) {return fn.encodeBytes(data, start, end, hdrBytes, hasHdr, fmt, esc);}
    }
    if (fallback.encodeBytes) {
      return fallback.encodeBytes(data, start, end, hdrBytes, hasHdr, fmt, esc);
    }
    const bodyBytes = encodeRangeToBytes(fallback, data, start, end, null, false, hasHdr, [esc]);
    return hdrBytes && hdrBytes.byteLength > 0
      ? concatUint8Arrays([hdrBytes, bodyBytes])
      : bodyBytes;
  };
  const ensurePacked = (): PagedObjectTreeFn | undefined => {
    if (encodeTextPage === null) {return undefined;}
    try {
      encodeTextPage ??= createTextPageEncoder();
      if (!packed && encodeTextPage) {
        const factory = new Function("page", "render", "delim", "nl", "fallback", "toUTF8", "concat", "toBytes", body) as (
          page: NonNullable<typeof encodeTextPage>,
          render: typeof renderTextPage,
          d: string,
          n: string,
          fb: CompiledObjectTreeFn,
          toUTF8: typeof encodeUTF8,
          concat: typeof concatUint8Arrays,
          toBytes: typeof encodeRangeToBytes
        ) => PagedObjectTreeFn;
        packed = factory(encodeTextPage, renderTextPage, delim, nl, wasmFallback, encodeUTF8, concatUint8Arrays, encodeRangeToBytes);
      }
    } catch {
      encodeTextPage = null;
    }
    return packed;
  };
  const calcPageRows = (avgRowChars: number): number =>
    Math.max(16, Math.min(maxPageRows, Math.floor(110_000 / Math.max(1, avgRowChars))));

  const wrapped: CompiledObjectTreeFn = (data, start, end, hdr, hasHdr, fmt, esc) => {
    if (end - start >= 1024) {
      const stats = sampleTextPageStats(data, keys, start, end);
      if (allowWasmText && stats.nonAsciiRows === 0) {
        const fn = ensurePacked();
        if (fn) {return fn(data, start, end, hdr, hasHdr, fmt, esc, calcPageRows(stats.avgRowChars));}
      }
      if (!USE_ROPE_CONCAT && USE_NODE_BUFFER && stats.nonLatin1Rows < 2) {
        const fn = ensureLatin1();
        if (fn) {return fn(data, start, end, hdr, hasHdr, fmt, esc);}
      }
    }
    return fallback(data, start, end, hdr, hasHdr, fmt, esc);
  };
  wrapped.encodeBytes = (data, start, end, hdrBytes, hasHdr, fmt, esc) => {
    if (end - start >= 1024) {
      const stats = sampleTextPageStats(data, keys, start, end);
      if (allowWasmText && stats.nonAsciiRows === 0) {
        const fn = ensurePacked();
        if (fn?.encodeBytes) {return fn.encodeBytes(data, start, end, hdrBytes, hasHdr, fmt, esc, calcPageRows(stats.avgRowChars));}
      }
      if (!USE_ROPE_CONCAT && USE_NODE_BUFFER && stats.nonLatin1Rows < 2) {
        const fn = ensureLatin1();
        if (fn?.encodeBytes) {return fn.encodeBytes(data, start, end, hdrBytes, hasHdr, fmt, esc);}
      }
    }
    if (fallback.encodeBytes) {
      return fallback.encodeBytes(data, start, end, hdrBytes, hasHdr, fmt, esc);
    }
    const bodyBytes = encodeRangeToBytes(fallback, data, start, end, null, false, hasHdr, [esc]);
    return hdrBytes && hdrBytes.byteLength > 0
      ? concatUint8Arrays([hdrBytes, bodyBytes])
      : bodyBytes;
  };
  return wrapped;
}

function getObjectTreeEncoder(
  keys: ReadonlyArray<string>,
  tags: string,
  delim: string,
  nl: string,
  large: boolean
): CompiledObjectTreeFn | null {
  if (jitDisabled) {return null;}
  const cacheKey = `${large ? 1 : 0}${JSON.stringify(keys)}\0${tags}\0${delim.length}:${delim}${nl}`;
  const cached = objectTreeCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  try {
    const fn = compileRangeTree(
      "object",
      keys.length,
      tags,
      delim,
      nl,
      (i) => propAccessExpr(keys[i]!)
    ) as CompiledObjectTreeFn;
    const schemaKeys = /[dD]/.test(tags) ? keys.slice() : keys;
    const tree = confirmDecimalRange(
      large
        ? withTextPages(withPackedNumbers(fn, keys, keys.length, tags, delim, nl), keys, tags, delim, nl)
        : fn,
      tags,
      delim,
      nl,
      schemaKeys.length,
      (data, r, c) => data[r]![schemaKeys[c]!],
      null,
      (native) => getObjectTreeEncoder(schemaKeys, native, delim, nl, large)
    );
    cacheSet(objectTreeCache, cacheKey, tree);
    return tree;
  } catch {
    jitDisabled = true;
    return null;
  }
}

function getObjectStreamEncoder(
  keys: ReadonlyArray<string>,
  tags: string,
  delim: string
): CompiledObjectStreamFn | null {
  if (jitDisabled) {return null;}
  const cacheKey = `${JSON.stringify(keys)}\0${tags}\0${delim}`;
  const cached = objectStreamCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  try {
    const parts = buildSpecializedRowParts(
      keys.length,
      tags,
      delim,
      (i) => propAccessExpr(keys[i]!)
    );
    const body =
      `var len = data.length;` +
      `for (var r = 0; r < len; r++) {` +
      `var o = data[r]; var ${parts.varsDecl}; cb(${rowExpression(parts)}, idx++);` +
      `}`;
    if (/[dD]/.test(tags)) {ensureDecimalCache();}
    const fn = new Function("data", "cb", "idx", "fmt", "esc", body) as CompiledObjectStreamFn;
    cacheSet(objectStreamCache, cacheKey, fn);
    return fn;
  } catch {
    jitDisabled = true;
    return null;
  }
}

function getArrayTreeEncoder(
  cols: number,
  tags: string,
  delim: string,
  nl: string
): CompiledArrayTreeFn | null {
  if (jitDisabled) {return null;}
  const cacheKey = `${cols}\0${tags}\0${delim.length}:${delim}${nl}`;
  const cached = arrayTreeCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  try {
    const fn = compileRangeTree(
      "array",
      cols,
      tags,
      delim,
      nl,
      (i) => `o[${i}]`
    ) as CompiledArrayTreeFn;
    const tree = confirmDecimalRange(
      fn,
      tags,
      delim,
      nl,
      cols,
      (data, r, c) => data[r]![c],
      (data, r) => (data[r]!.length === cols ? null : encodeArrayRowDefault(data[r]!, delim)),
      (native) => getArrayTreeEncoder(cols, native, delim, nl)
    );
    cacheSet(arrayTreeCache, cacheKey, tree);
    return tree;
  } catch {
    jitDisabled = true;
    return null;
  }
}

function encodeArrayRowDefault(row: ReadonlyArray<unknown>, delim: string): string {
  const rLen = row.length;
  if (rLen === 0) {return "";}
  let line = encodeCellDefault(row[0]);
  for (let c = 1; c < rLen; c++) {
    line += delim + encodeCellDefault(row[c]);
  }
  return line;
}

function encodeArrayRowCasts(
  row: ReadonlyArray<unknown>,
  delim: string,
  compiledCasts: ReadonlyArray<CompiledEncodeFn>,
  castLen: number
): string {
  const rLen = row.length;
  if (rLen === 0) {return "";}
  const firstVal = 0 < castLen ? compiledCasts[0]!(row[0]) : encodeCellDefault(row[0]);
  let line = String(firstVal ?? "");
  for (let c = 1; c < rLen; c++) {
    const val = c < castLen ? compiledCasts[c]!(row[c]) : encodeCellDefault(row[c]);
    line += delim + String(val ?? "");
  }
  return line;
}

function encodeObjectRowDefault(
  obj: Record<string, unknown>,
  keys: ReadonlyArray<string>,
  kLen: number,
  delim: string
): string {
  let line = encodeCellDefault(obj[keys[0]!]);
  for (let c = 1; c < kLen; c++) {
    line += delim + encodeCellDefault(obj[keys[c]!]);
  }
  return line;
}

function encodeFlatObjectRows(
  rows: ReadonlyArray<Record<string, unknown>>, keys: ReadonlyArray<string>, start: number, end: number,
  header: string, hasHeader: boolean, delim: string, nl: string
): string {
  // Flatten a bounded number of cells at a time. Joining only at the end
  // would keep a string concatenation node for nearly every field.
  const rowsPerBlock = Math.max(1, Math.floor(4096 / keys.length));
  const parts = new Array<string | number | boolean>(Math.min(end - start, rowsPerBlock) * keys.length * 3);
  const quotedEnd = '"' + delim;
  const quotedNewline = '"' + nl;
  let out = header;
  for (let row = start; row < end;) {
    const stop = Math.min(end, row + rowsPerBlock);
    const prefix = row === start && !hasHeader ? "" : nl;
    let pos = 0;
    for (; row < stop; row++) {
      const obj = rows[row]!;
      for (const key of keys) {
        const value = obj[key];
        if (
          typeof value === "number" ||
          typeof value === "boolean" ||
          value === null ||
          value === undefined
        ) {
          parts[pos++] = value ?? "";
          parts[pos++] = delim;
        } else {
          parts[pos++] = '"';
          parts[pos++] = escapeQuotes(typeof value === "string" ? value : String(value));
          parts[pos++] = quotedEnd;
        }
      }
      const lastQuoted = parts[pos - 1] === quotedEnd;
      parts[pos - 1] = row + 1 === stop ? (lastQuoted ? '"' : "") : (lastQuoted ? quotedNewline : nl);
    }
    parts.length = pos;
    out += prefix + parts.join("");
  }
  return out;
}

function encodeObjectRowCasts(
  obj: Record<string, unknown>,
  keys: ReadonlyArray<string>,
  kLen: number,
  delim: string,
  compiledCasts: ReadonlyArray<CompiledEncodeFn>,
  castLen: number
): string {
  const firstVal =
    0 < castLen ? compiledCasts[0]!(obj[keys[0]!]) : encodeCellDefault(obj[keys[0]!]);
  let line = String(firstVal ?? "");
  for (let c = 1; c < kLen; c++) {
    const v = obj[keys[c]!];
    const encoded = c < castLen ? compiledCasts[c]!(v) : encodeCellDefault(v);
    line += delim + String(encoded ?? "");
  }
  return line;
}

function joinRows(
  start: number,
  end: number,
  hdr: string,
  hasHeader: boolean,
  nl: string,
  encodeRow: (r: number) => string
): string {
  let r = start;
  let out = hdr;
  if (USE_ROPE_CONCAT || end - start <= V8_FLATTEN_ROW_THRESHOLD) {
    if (!hasHeader) {out = encodeRow(r++);}
    while (r < end) {
      const stop = Math.min(r + TREE_BATCH_SIZE, end);
      let chunk = "";
      for (; r < stop; r++) {chunk += nl + encodeRow(r);}
      out += chunk;
    }
    return out;
  }

  const buf = new Array<string>(TREE_BATCH_SIZE);
  while (r < end) {
    const n = Math.min(TREE_BATCH_SIZE, end - r);
    const prefix = r === start && !hasHeader ? "" : nl;
    for (let i = 0; i < n; i++, r++) {buf[i] = encodeRow(r);}
    buf.length = n;
    out += prefix + buf.join(nl);
  }
  return out;
}

export interface EncodeRangeSession {
  readonly totalRows: number;
  readonly lineDelimiter: string;
  readonly objectKeys: ReadonlyArray<string> | null;
  readonly asciiBoundary: boolean;
  encodeRange(start: number, end: number, includeHeader: boolean): string;
  encodeRangeBytes(start: number, end: number, includeHeader: boolean, prefixNewline?: boolean): Uint8Array;
}

// The array writer uses the row encoder and delimiter when a row is ragged.
type SessionWriter<Data> = RangeTree<Data, [
  typeof escapeQuotes,
  typeof encodeArrayRowDefault,
  string,
]>;

function isAsciiStr(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) {return false;}
  }
  return true;
}

function createRangeSession<Data>(
  totalRows: number,
  lineDelimiter: string,
  objectKeys: ReadonlyArray<string> | null,
  header: string | null,
  data: Data,
  delim: string,
  write: SessionWriter<Data>,
  asciiBoundary = false
): EncodeRangeSession {
  let cachedHeaderBytes: Uint8Array | null | undefined;
  const getHeaderBytes = () => {
    if (cachedHeaderBytes === undefined) {
      cachedHeaderBytes = header !== null ? encodeUTF8(header) : null;
    }
    return cachedHeaderBytes;
  };
  return {
    totalRows,
    lineDelimiter,
    objectKeys,
    asciiBoundary,
    encodeRange(start, end, includeHeader) {
      if (start >= end) {return "";}
      const useHeader = includeHeader && header !== null;
      return write(
        data, start, end, useHeader ? header : "", useHeader,
        formatDecimal, escapeQuotes, encodeArrayRowDefault, delim
      );
    },
    encodeRangeBytes(start, end, includeHeader, prefixNewline = false) {
      if (start >= end) {return new Uint8Array(0);}
      const useHeader = includeHeader && header !== null;
      const hasPrefix = useHeader || prefixNewline;
      if (write.encodeBytes) {
        return write.encodeBytes(
          data, start, end, useHeader ? getHeaderBytes() : null, hasPrefix,
          formatDecimal, escapeQuotes, encodeArrayRowDefault, delim
        );
      }
      return encodeRangeToBytes(
        write, data, start, end, header, useHeader, hasPrefix,
        [escapeQuotes, encodeArrayRowDefault, delim]
      );
    },
  };
}

function emptyRangeSession(lineDelimiter: string, objectKeys: ReadonlyArray<string> | null): EncodeRangeSession {
  return {
    totalRows: 0,
    lineDelimiter,
    objectKeys,
    asciiBoundary: isAsciiStr(lineDelimiter),
    encodeRange: () => "",
    encodeRangeBytes: () => new Uint8Array(0),
  };
}

function encodeBlankRows(count: number, hdr: string, useHeader: boolean, nl: string): string {
  if (useHeader) {return hdr + nl.repeat(count);}
  return count <= 1 ? "" : nl.repeat(count - 1);
}

/**
 * Prepares a reusable zero-copy range encoder for time-sliced main-thread or chunked
 * worker encoding without slicing the input array or re-sampling the schema per chunk.
 */
export function createEncodeSession(
  data: ReadonlyArray<unknown>,
  options: ResolvedEncodeOptions,
  serialize: CSVSerializeMap = DEFAULT_SERIALIZE,
  explicitObjectKeys?: ReadonlyArray<string> | null,
  arrayRows?: boolean
): EncodeRangeSession {
  const len = data.length;
  const delim = options.cellDelimiter;
  const nl = options.lineDelimiter;

  if (len === 0) {
    return emptyRangeSession(nl, null);
  }

  const headerOpt = options.header;
  const sample: unknown = data[0];
  const isArrayMode = arrayRows ?? Array.isArray(sample);
  const compiledCasts = Array.isArray(options.cast)
    ? compileEncodeCasts(options.cast, serialize)
    : null;

  const objectKeys = extractObjectKeys(sample, headerOpt, isArrayMode, explicitObjectKeys);

  const header = resolveHeaderLine(headerOpt, objectKeys, delim);

  if (isArrayMode) {
    const arrData = data as ReadonlyArray<ReadonlyArray<unknown>>;
    const cols = arrData[0]!.length;
    const arrayTreeFn =
      compiledCasts === null && cols > 0 && cols <= JIT_MAX_KEYS
        ? getArrayTreeEncoder(cols, inferSchemaTags(arrData, arrData.length, cols, "array"), delim, nl)
        : null;

    const write: SessionWriter<typeof arrData> = arrayTreeFn ?? ((rows, start, end, hdr, useHdr) => {
      if (compiledCasts === null) {
        return joinRows(start, end, hdr, useHdr, nl, (r) =>
          encodeArrayRowDefault(rows[r]!, delim)
        );
      }
      const castLen = compiledCasts.length;
      return joinRows(start, end, hdr, useHdr, nl, (r) =>
        encodeArrayRowCasts(rows[r]!, delim, compiledCasts, castLen)
      );
    });
    const asciiBoundary = compiledCasts === null && isAsciiStr(delim) && isAsciiStr(nl);
    return createRangeSession(len, nl, null, header, arrData, delim, write, asciiBoundary);
  }

  if (objectKeys !== null) {
    const objData = data as ReadonlyArray<Record<string, unknown>>;
    const keys = objectKeys;
    const kLen = keys.length;
    const schemaTags =
      compiledCasts === null && kLen > 0 && kLen <= JIT_MAX_KEYS
        ? inferSchemaTags(objData, objData.length, keys.length, "object", keys)
        : null;
    const objTreeFn =
      schemaTags !== null
        ? getObjectTreeEncoder(keys, schemaTags, delim, nl, len >= 1024)
        : null;

    const fallbackWrite: SessionWriter<typeof objData> = (rows, start, end, hdr, useHdr) => {
      if (kLen === 0) {return encodeBlankRows(end - start, hdr, useHdr, nl);}
      if (compiledCasts === null) {
        if (USE_ROPE_CONCAT && kLen > JIT_MAX_KEYS) {
          return encodeFlatObjectRows(rows, keys, start, end, hdr, useHdr, delim, nl);
        }
        return joinRows(start, end, hdr, useHdr, nl, (r) =>
          encodeObjectRowDefault(rows[r]!, keys, kLen, delim)
        );
      }
      const castLen = compiledCasts.length;
      return joinRows(start, end, hdr, useHdr, nl, (r) =>
        encodeObjectRowCasts(rows[r]!, keys, kLen, delim, compiledCasts, castLen)
      );
    };

    const write: SessionWriter<typeof objData> =
      objTreeFn ??
      (STATIC_WASM_ENCODE && schemaTags !== null && len >= 1024
        ? withInterpretedTextPages(fallbackWrite, keys, schemaTags, delim, nl)
        : fallbackWrite);
    const asciiBoundary = compiledCasts === null && isAsciiStr(delim) && isAsciiStr(nl);
    return createRangeSession(len, nl, keys, header, objData, delim, write, asciiBoundary);
  }

  return {
    totalRows: len,
    lineDelimiter: nl,
    objectKeys: null,
    asciiBoundary: compiledCasts === null && isAsciiStr(delim) && isAsciiStr(nl),
    encodeRange(_start: number, _end: number, includeHeader: boolean): string {
      return includeHeader ? header ?? "" : "";
    },
    encodeRangeBytes(_start: number, _end: number, includeHeader: boolean): Uint8Array {
      return includeHeader && header ? encodeUTF8(header) : new Uint8Array(0);
    },
  };
}

function getColumnarTreeEncoder(
  colsCount: number,
  tags: string,
  delim: string,
  nl: string,
  large: boolean
): CompiledColumnarTreeFn | null {
  if (jitDisabled) {return null;}
  const cacheKey = `${large ? 1 : 0}${colsCount}\0${tags}\0${delim.length}:${delim}${nl}`;
  const cached = columnarTreeCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  try {
    const fn = compileRangeTree(
      "columnar",
      colsCount,
      tags,
      delim,
      nl,
      (i) => `c${i}[r]`
    ) as CompiledColumnarTreeFn;
    const tree = confirmDecimalRange(
      large ? withPackedNumbers(fn, null, colsCount, tags, delim, nl) : fn,
      tags,
      delim,
      nl,
      colsCount,
      (columns, r, c) => columns[c]![r],
      null,
      (native) => getColumnarTreeEncoder(colsCount, native, delim, nl, large),
      (columns) => {
        // Both parts of one range must observe the same column references.
        const captured = new Array<Float64Array | ReadonlyArray<unknown>>(colsCount);
        for (let i = 0; i < colsCount; i++) {captured[i] = columns[i]!;}
        return captured;
      }
    );
    cacheSet(columnarTreeCache, cacheKey, tree);
    return tree;
  } catch {
    jitDisabled = true;
    return null;
  }
}

function encodeColumnarRowDefault(
  cols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  cLen: number,
  rowIdx: number,
  delim: string
): string {
  let line = encodeCellDefault(cols[0]![rowIdx]);
  for (let c = 1; c < cLen; c++) {
    line += delim + encodeCellDefault(cols[c]![rowIdx]);
  }
  return line;
}

function encodeColumnarRowCasts(
  cols: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  cLen: number,
  rowIdx: number,
  delim: string,
  compiledCasts: ReadonlyArray<CompiledEncodeFn>,
  castLen: number
): string {
  const firstRaw = cols[0]![rowIdx];
  const firstVal = 0 < castLen ? compiledCasts[0]!(firstRaw) : encodeCellDefault(firstRaw);
  let line = String(firstVal ?? "");
  for (let c = 1; c < cLen; c++) {
    const raw = cols[c]![rowIdx];
    const encoded = c < castLen ? compiledCasts[c]!(raw) : encodeCellDefault(raw);
    line += delim + String(encoded ?? "");
  }
  return line;
}

export function createColumnarEncodeSession(
  columns: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>,
  keys: ReadonlyArray<string>,
  rowCount: number,
  options: ResolvedEncodeOptions,
  serialize: CSVSerializeMap = DEFAULT_SERIALIZE
): EncodeRangeSession {
  const delim = options.cellDelimiter;
  const nl = options.lineDelimiter;

  if (rowCount === 0) {
    return emptyRangeSession(nl, keys);
  }

  const headerOpt = options.header;
  const compiledCasts = Array.isArray(options.cast)
    ? compileEncodeCasts(options.cast, serialize)
    : null;

  const header = resolveHeaderLine(headerOpt, keys, delim);

  const cLen = columns.length;
  const colTreeFn =
    compiledCasts === null && cLen > 0 && cLen <= JIT_MAX_KEYS
      ? getColumnarTreeEncoder(cLen, inferSchemaTags(columns, rowCount, cLen, "columnar"), delim, nl, rowCount >= 1024)
      : null;

  const write: SessionWriter<typeof columns> = colTreeFn ?? ((data, start, end, hdr, useHdr) => {
    if (cLen === 0) {return encodeBlankRows(end - start, hdr, useHdr, nl);}
    if (compiledCasts === null) {
      return joinRows(start, end, hdr, useHdr, nl, (r) =>
        encodeColumnarRowDefault(data, cLen, r, delim)
      );
    }
    const castLen = compiledCasts.length;
    return joinRows(start, end, hdr, useHdr, nl, (r) =>
      encodeColumnarRowCasts(data, cLen, r, delim, compiledCasts, castLen)
    );
  });
  const asciiBoundary = compiledCasts === null && isAsciiStr(delim) && isAsciiStr(nl);
  return createRangeSession(rowCount, nl, keys, header, columns, delim, write, asciiBoundary);
}

export interface ColumnarLayout {
  keys: Array<string>;
  columns: Array<Float64Array | ReadonlyArray<unknown>>;
  rowCount: number;
}

export function extractColumnarLayout(
  data: CSVColumnarEncodeInput,
  headerOpt: boolean | ReadonlyArray<string>
): ColumnarLayout {
  const keys = Array.isArray(headerOpt)
    ? (headerOpt as ReadonlyArray<string>).slice()
    : Object.keys(data);
  const columns = new Array<Float64Array | ReadonlyArray<unknown>>(keys.length);
  let rowCount = 0;
  for (let i = 0; i < keys.length; i++) {
    const col = data[keys[i]!];
    if (col !== undefined) {
      columns[i] = col;
      if (col.length > rowCount) {rowCount = col.length;}
    } else {
      columns[i] = [];
    }
  }
  // If explicit header omitted all existing keys, still inspect existing columns for rowCount.
  if (rowCount === 0 && Array.isArray(headerOpt)) {
    for (const key of Object.keys(data)) {
      const col = data[key];
      if (col && col.length > rowCount) {rowCount = col.length;}
    }
  }
  return { keys, columns, rowCount };
}

function encodeAll(
  data: ReadonlyArray<unknown> | CSVColumnarEncodeInput,
  options: ResolvedEncodeOptions,
  serialize: CSVSerializeMap
): string {
  if (Array.isArray(data)) {
    const rowCount = data.length;
    if (rowCount === 0) {return "";}
    return createEncodeSession(data, options, serialize).encodeRange(0, rowCount, true);
  }

  const { keys, columns, rowCount } = extractColumnarLayout(
    data as CSVColumnarEncodeInput,
    options.header
  );
  if (rowCount === 0) {return "";}
  return createColumnarEncodeSession(columns, keys, rowCount, options, serialize).encodeRange(0, rowCount, true);
}

export function encodeData(
  data: ReadonlyArray<unknown> | CSVColumnarEncodeInput,
  options: ResolvedEncodeOptions,
  serialize: CSVSerializeMap,
  callback?: (line: string, index: number) => void
): string | undefined {
  if (!callback) {return encodeAll(data, options, serialize);}

  if (!Array.isArray(data)) {
    const { keys, columns, rowCount } = extractColumnarLayout(
      data as CSVColumnarEncodeInput,
      options.header
    );
    if (rowCount === 0) {
      return undefined;
    }
    const delim = options.cellDelimiter;
    const headerOpt = options.header;
    const compiledCasts = Array.isArray(options.cast)
      ? compileEncodeCasts(options.cast, serialize)
      : null;
    let lineIdx = 0;
    if (headerOpt) {
      const headerFields = Array.isArray(headerOpt)
        ? (headerOpt as ReadonlyArray<string>)
        : keys;
      if (headerFields.length > 0 || Array.isArray(headerOpt)) {
        callback(encodeHeaderRow(headerFields, delim), lineIdx++);
      }
    }
    const cLen = columns.length;
    if (cLen === 0) {
      for (let r = 0; r < rowCount; r++) {
        callback("", lineIdx++);
      }
      return undefined;
    }
    if (compiledCasts === null) {
      for (let r = 0; r < rowCount; r++) {
        callback(encodeColumnarRowDefault(columns, cLen, r, delim), lineIdx++);
      }
    } else {
      const castLen = compiledCasts.length;
      for (let r = 0; r < rowCount; r++) {
        callback(
          encodeColumnarRowCasts(columns, cLen, r, delim, compiledCasts, castLen),
          lineIdx++
        );
      }
    }
    return undefined;
  }

  const len = data.length;
  if (len === 0) {
    return undefined;
  }

  const delim = options.cellDelimiter;
  const headerOpt = options.header;
  const sample: unknown = (data as ReadonlyArray<unknown>)[0];
  const isArrayMode = Array.isArray(sample);
  const compiledCasts = Array.isArray(options.cast)
    ? compileEncodeCasts(options.cast, serialize)
    : null;

  const objectKeys = extractObjectKeys(sample, headerOpt, isArrayMode);

  let lineIdx = 0;
  if (headerOpt) {
    const headerFields = Array.isArray(headerOpt)
      ? (headerOpt as ReadonlyArray<string>)
      : (objectKeys ?? []);
    if (headerFields.length > 0 || Array.isArray(headerOpt)) {
      callback(encodeHeaderRow(headerFields, delim), lineIdx++);
    }
  }

  if (isArrayMode) {
    const arrData = data as ReadonlyArray<ReadonlyArray<unknown>>;
    if (compiledCasts === null) {
      for (let r = 0; r < len; r++) {
        callback(encodeArrayRowDefault(arrData[r]!, delim), lineIdx++);
      }
    } else {
      const castLen = compiledCasts.length;
      for (let r = 0; r < len; r++) {
        callback(encodeArrayRowCasts(arrData[r]!, delim, compiledCasts, castLen), lineIdx++);
      }
    }
    return undefined;
  }

  if (objectKeys !== null) {
    const objData = data as ReadonlyArray<Record<string, unknown>>;
    const kLen = objectKeys.length;
    if (kLen === 0) {
      for (let r = 0; r < len; r++) {
        callback("", lineIdx++);
      }
      return undefined;
    }
    if (compiledCasts === null) {
      if (kLen <= JIT_MAX_KEYS) {
        const tags = inferSchemaTags(objData, objData.length, objectKeys.length, "object", objectKeys);
        const streamFn = getObjectStreamEncoder(objectKeys, tags, delim);
        if (streamFn !== null) {
          streamFn(objData, callback, lineIdx, formatDecimal, escapeQuotes);
          return undefined;
        }
      }
      for (let r = 0; r < len; r++) {
        callback(encodeObjectRowDefault(objData[r]!, objectKeys, kLen, delim), lineIdx++);
      }
      return undefined;
    }
    const castLen = compiledCasts.length;
    for (let r = 0; r < len; r++) {
      callback(
        encodeObjectRowCasts(objData[r]!, objectKeys, kLen, delim, compiledCasts, castLen),
        lineIdx++
      );
    }
    return undefined;
  }

  return undefined;
}

export function defaultEncodeHeader(data: unknown): boolean {
  if (isColumnarInput(data)) {return true;}
  if (Array.isArray(data) && data.length > 0) {
    const first: unknown = (data as ReadonlyArray<unknown>)[0];
    return first !== null && typeof first === "object" && !Array.isArray(first);
  }
  return false;
}

export function resolveEncodeOptions(
  data: unknown,
  options?: CSVOptions
): ResolvedEncodeOptions {
  return {
    header: options?.header ?? defaultEncodeHeader(data),
    cast: options?.cast ?? true,
    lineDelimiter: options?.newline || "\r\n",
    cellDelimiter: options?.delimiter || ",",
  };
}

export function stringify(data: CSVEncodeInput, options?: CSVOptions): string {
  if (!Array.isArray(data) && !isColumnarInput(data)) {
    throw new Error("Incompatible format!");
  }
  return encodeAll(data, resolveEncodeOptions(data, options), DEFAULT_SERIALIZE);
}

export function encodeBytes(data: CSVEncodeInput, options?: CSVOptions): Uint8Array {
  if (!Array.isArray(data) && !isColumnarInput(data)) {
    throw new Error("Incompatible format!");
  }
  const resolved = resolveEncodeOptions(data, options);
  if (Array.isArray(data)) {
    const rowCount = data.length;
    if (rowCount === 0) {return new Uint8Array(0);}
    return createEncodeSession(data, resolved, DEFAULT_SERIALIZE).encodeRangeBytes(0, rowCount, true);
  }
  const { keys, columns, rowCount } = extractColumnarLayout(
    data,
    resolved.header
  );
  if (rowCount === 0) {return new Uint8Array(0);}
  return createColumnarEncodeSession(columns, keys, rowCount, resolved, DEFAULT_SERIALIZE)
    .encodeRangeBytes(0, rowCount, true);
}

export interface StreamEncodeSession {
  readonly asciiBoundary: boolean;
  encodeBatch(batch: ReadonlyArray<unknown>): string;
  encodeBatchBytes(batch: ReadonlyArray<unknown>): Uint8Array;
}

/**
 * Stateful streaming encoder that locks resolved options, keys, casts, schema tags,
 * and the compiled writer once on the first non-empty batch and reuses them for all
 * subsequent batches without re-sampling or re-creating sessions.
 */
export function createStreamEncodeSession(
  options?: CSVOptions,
  serialize: CSVSerializeMap = DEFAULT_SERIALIZE
): StreamEncodeSession {
  let initialized = false;
  let lineDelimiter = "\r\n";
  let delim = ",";
  let header: string | null = null;
  let headerBytes: Uint8Array | null = null;
  let asciiBoundary = false;
  let write: SessionWriter<ReadonlyArray<unknown>> | null = null;

  const init = (batch: ReadonlyArray<unknown>) => {
    initialized = true;
    const resolved = resolveEncodeOptions(batch, options);
    lineDelimiter = resolved.lineDelimiter;
    delim = resolved.cellDelimiter;
    const sample: unknown = batch[0];
    const isArrayMode = Array.isArray(sample);
    const compiledCasts = Array.isArray(resolved.cast)
      ? compileEncodeCasts(resolved.cast, serialize)
      : null;
    asciiBoundary = compiledCasts === null && isAsciiStr(delim) && isAsciiStr(lineDelimiter);
    const objectKeys = extractObjectKeys(sample, resolved.header, isArrayMode);
    header = resolveHeaderLine(resolved.header, objectKeys, delim);
    if (header !== null) {headerBytes = encodeUTF8(header);}

    if (isArrayMode) {
      const arrData = batch as ReadonlyArray<ReadonlyArray<unknown>>;
      const cols = arrData[0]!.length;
      const arrayTreeFn =
        compiledCasts === null && cols > 0 && cols <= JIT_MAX_KEYS
          ? getArrayTreeEncoder(cols, inferSchemaTags(arrData, arrData.length, cols, "array"), delim, lineDelimiter)
          : null;
      const arrWrite: SessionWriter<typeof arrData> = arrayTreeFn ?? ((rows, start, end, hdr, useHdr) => {
        if (compiledCasts === null) {
          return joinRows(start, end, hdr, useHdr, lineDelimiter, (r) =>
            encodeArrayRowDefault(rows[r]!, delim)
          );
        }
        const castLen = compiledCasts.length;
        return joinRows(start, end, hdr, useHdr, lineDelimiter, (r) =>
          encodeArrayRowCasts(rows[r]!, delim, compiledCasts, castLen)
        );
      });
      write = arrWrite as SessionWriter<ReadonlyArray<unknown>>;
      return;
    }

    if (objectKeys !== null) {
      const objData = batch as ReadonlyArray<Record<string, unknown>>;
      const keys = objectKeys;
      const kLen = keys.length;
      const schemaTags =
        compiledCasts === null && kLen > 0 && kLen <= JIT_MAX_KEYS
          ? inferSchemaTags(objData, objData.length, kLen, "object", keys)
          : null;
      // Streaming iterables routinely produce many batches; enable large-table writers
      // immediately when batch.length >= 1024 (e.g. STREAM_ENCODE_CHUNK_ROWS = 2000).
      const objTreeFn =
        schemaTags !== null
          ? getObjectTreeEncoder(keys, schemaTags, delim, lineDelimiter, batch.length >= 1024)
          : null;
      const fallbackWrite: SessionWriter<ReadonlyArray<Record<string, unknown>>> = (rows, start, end, hdr, useHdr) => {
        if (kLen === 0) {return encodeBlankRows(end - start, hdr, useHdr, lineDelimiter);}
        if (compiledCasts === null) {
          if (USE_ROPE_CONCAT && kLen > JIT_MAX_KEYS) {
            return encodeFlatObjectRows(rows, keys, start, end, hdr, useHdr, delim, lineDelimiter);
          }
          return joinRows(start, end, hdr, useHdr, lineDelimiter, (r) =>
            encodeObjectRowDefault(rows[r]!, keys, kLen, delim)
          );
        }
        const castLen = compiledCasts.length;
        return joinRows(start, end, hdr, useHdr, lineDelimiter, (r) =>
          encodeObjectRowCasts(rows[r]!, keys, kLen, delim, compiledCasts, castLen)
        );
      };
      write = (objTreeFn ??
        (STATIC_WASM_ENCODE && schemaTags !== null && batch.length >= 1024
          ? withInterpretedTextPages(fallbackWrite, keys, schemaTags, delim, lineDelimiter)
          : fallbackWrite)) as SessionWriter<ReadonlyArray<unknown>>;
    }
  };

  return {
    get asciiBoundary() {
      return asciiBoundary;
    },
    encodeBatch(batch: ReadonlyArray<unknown>): string {
      const first = !initialized;
      if (first) {init(batch);}
      if (!write) {
        return first ? header ?? "" : "";
      }
      if (first) {
        const useHeader = header !== null;
        return write(
          batch, 0, batch.length, useHeader ? header! : "", useHeader,
          formatDecimal, escapeQuotes, encodeArrayRowDefault, delim
        );
      }
      return write(
        batch, 0, batch.length, "", true,
        formatDecimal, escapeQuotes, encodeArrayRowDefault, delim
      );
    },
    encodeBatchBytes(batch: ReadonlyArray<unknown>): Uint8Array {
      const first = !initialized;
      if (first) {init(batch);}
      if (!write) {
        return first && headerBytes ? headerBytes : new Uint8Array(0);
      }
      if (write.encodeBytes) {
        if (first) {
          const useHeader = header !== null;
          return write.encodeBytes(
            batch, 0, batch.length, useHeader ? headerBytes : null, useHeader,
            formatDecimal, escapeQuotes, encodeArrayRowDefault, delim
          );
        }
        return write.encodeBytes(
          batch, 0, batch.length, null, true,
          formatDecimal, escapeQuotes, encodeArrayRowDefault, delim
        );
      }
      return encodeRangeToBytes(
        write, batch, 0, batch.length, header, first && header !== null,
        first ? header !== null : true,
        [escapeQuotes, encodeArrayRowDefault, delim]
      );
    },
  };
}
