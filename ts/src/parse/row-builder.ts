import { COL_BOOL, COL_NUM } from "./cast";

const IS_BUN = (globalThis as Record<string, unknown>).Bun !== undefined;
// On JSC (Bun), String.prototype.substring with known non-negative bounds beats .slice;
// on V8 (Node), .slice avoids substring's start > end swap check.
const STR_SLICE = IS_BUN ? "substring" : "slice";

export type ObjectRowBuilder = (values: ReadonlyArray<unknown>) => Record<string, unknown>;

/**
 * Batch reader for WASM unquoted raw ASCII chunks.
 * Updates cursor[0] = k, cursor[1] = localCellStart, cursor[2] = rowIndex.
 */
export type WASMUnquotedRawChunkReader = (
  chunkStr: string,
  bytes: Uint8Array,
  chunkStart: number,
  totalLen: number,
  tapeU32: Uint32Array,
  eventCount: number,
  cursor: Array<number> | Int32Array,
  out: Array<unknown> | null,
  callback: ((row: unknown, index: number) => void) | undefined,
  findQuote?: (t: Uint32Array, k: number, end: number) => number,
  nonAsciiMapOrUnescape?: Uint8Array | ((b: Uint8Array, start: number, end: number) => string),
  decodeUTF8Field?: (b: Uint8Array, s: string, cs: number, st: number, en: number) => string,
  unescapeField?: (b: Uint8Array, start: number, end: number) => string
) => void;

export type WASMColumnarChunkReader = (
  chunkStr: string | null,
  bytes: Uint8Array,
  chunkStart: number,
  totalLen: number,
  tapeU32: Uint32Array,
  eventCount: number,
  cursor: Array<number> | Int32Array,
  arrCols: Array<Array<unknown> | null>,
  f64Cols: Array<Float64Array | null>,
  parseNum: (bytes: Uint8Array, start: number, end: number) => number | undefined,
  parseBool: (bytes: Uint8Array, start: number, end: number) => boolean | undefined,
  castLead: Uint8Array,
  pow10: Float64Array,
  castLeadCell: (b: Uint8Array, s: string, cs: number, st: number, en: number, na?: Uint8Array, du?: (b: Uint8Array, s: string, cs: number, st: number, en: number) => string) => unknown,
  growF64: (fc: Array<Float64Array | null>, j: number, need: number) => Float64Array,
  growArr: (ac: Array<Array<unknown> | null>, j: number, need: number) => Array<unknown>,
  findQuote: (t: Uint32Array, k: number, end: number) => number,
  nonAsciiMap?: Uint8Array,
  decodeUTF8Field?: (b: Uint8Array, s: string, cs: number, st: number, en: number) => string,
  numF64?: Float64Array,
  rowsMax?: number
) => void;

export interface CompiledWASMColumnarReader {
  fn: WASMColumnarChunkReader;
  needsStr: boolean;
  wasmF64?: boolean;
  wasmNumCols?: number;
  wasmColMask?: Uint8Array;
}

export type WASMRowCastChunkReader = (
  chunkStr: string | null,
  bytes: Uint8Array,
  chunkStart: number,
  totalLen: number,
  tapeU32: Uint32Array,
  eventCount: number,
  cursor: Array<number> | Int32Array,
  out: Array<unknown> | null,
  callback: ((row: unknown, index: number) => void) | undefined,
  parseNum: (bytes: Uint8Array, start: number, end: number) => number | undefined,
  parseBool: (bytes: Uint8Array, start: number, end: number) => boolean | undefined,
  castLead: Uint8Array,
  pow10: Float64Array,
  castLeadCell: (b: Uint8Array, s: string, cs: number, st: number, en: number, na?: Uint8Array, du?: (b: Uint8Array, s: string, cs: number, st: number, en: number) => string) => unknown,
  findQuoteOrNumF64?: ((t: Uint32Array, k: number, end: number) => number) | Float64Array,
  nonAsciiMapOrUnescapeOrRows?: Uint8Array | ((b: Uint8Array, start: number, end: number) => string) | number,
  decodeUTF8FieldOrFallback?:
    | ((b: Uint8Array, s: string, cs: number, st: number, en: number) => string)
    | ((b: Uint8Array, s: string | null, cs: number, t: Uint32Array, k: number, col: number, p0: number) => unknown),
  unescapeField?: (b: Uint8Array, start: number, end: number) => string
) => void;

export function findNextQuoteEvent(t: Uint32Array, k: number, end: number, skipEsc?: number): number {
  for (; k < end; k++) {
    const e = t[k]!;
    if ((e & 3) === 3) {
      if (skipEsc && t[k + 1] === ((((e >>> 2) + 1) << 2) | 3)) {
        k++;
        continue;
      }
      return k;
    }
  }
  return -1;
}

export interface CompiledWASMRowChunkReader {
  fn: WASMRowCastChunkReader;
  needsStr: boolean;
  tagged?: boolean;
  wasmF64?: boolean;
  numCols?: number;
}

let cachedCanUseJIT: boolean | null = null;

function canUseJIT(): boolean {
  if (cachedCanUseJIT !== null) {return cachedCanUseJIT;}
  try {
    const probe = new Function("return 1") as () => number;
    cachedCanUseJIT = probe() === 1;
  } catch {
    cachedCanUseJIT = false;
  }
  return cachedCanUseJIT;
}

function hasProtoHeader(headers: ReadonlyArray<string>): boolean {
  for (let i = 0, len = headers.length; i < len; i++) {
    if (headers[i] === "__proto__") {return true;}
  }
  return false;
}

const CACHE_LIMIT = 64;
const rowBuilderCache = /* @__PURE__ */ new Map<string, ObjectRowBuilder>();
const wasmRawChunkCache = /* @__PURE__ */ new Map<string, WASMUnquotedRawChunkReader>();
const wasmCanonicalRawChunkCache = /* @__PURE__ */ new Map<string, WASMUnquotedRawChunkReader>();
const wasmQuotedRawChunkCache = /* @__PURE__ */ new Map<string, WASMUnquotedRawChunkReader>();
const wasmQuotedCastChunkCache = /* @__PURE__ */ new Map<string, CompiledWASMRowChunkReader>();
const wasmCanonicalCastChunkCache = /* @__PURE__ */ new Map<string, CompiledWASMRowChunkReader>();
const wasmProjRowChunkCache = /* @__PURE__ */ new Map<string, CompiledWASMRowChunkReader>();
export type StringUnquotedRawRowReader = (
  text: string,
  delim: string,
  pos: number,
  lineEnd: number
) => Record<string, unknown> | null;

export type StringUnquotedCastRowReader = (
  text: string,
  delim: string,
  pos: number,
  lineEnd: number,
  parseNum: (str: string, start: number, end: number) => number | undefined,
  parseBool: (str: string, start: number, end: number) => boolean | undefined,
  castLead: Uint8Array
) => Record<string, unknown> | null;

export type StringUnquotedRawChunkReader = (
  text: string,
  delim: string,
  cur: Array<number> | Int32Array,
  out: Array<unknown> | null,
  callback: ((row: unknown, index: number) => void) | undefined
) => void;

export type StringUnquotedCastChunkReader = (
  text: string,
  delim: string,
  cur: Array<number> | Int32Array,
  out: Array<unknown> | null,
  callback: ((row: unknown, index: number) => void) | undefined,
  parseNum: (str: string, start: number, end: number) => number | undefined,
  parseBool: (str: string, start: number, end: number) => boolean | undefined,
  castLead: Uint8Array,
  pow10: Float64Array
) => void;

const wasmCastChunkCache = /* @__PURE__ */ new Map<string, CompiledWASMRowChunkReader>();
const strRawRowCache = /* @__PURE__ */ new Map<string, StringUnquotedRawRowReader>();
const strCastRowCache = /* @__PURE__ */ new Map<string, StringUnquotedCastRowReader>();
const strRawChunkCache = /* @__PURE__ */ new Map<string, StringUnquotedRawChunkReader>();
const strCastChunkCache = /* @__PURE__ */ new Map<string, StringUnquotedCastChunkReader>();
const wasmColChunkCache = /* @__PURE__ */ new Map<string, CompiledWASMColumnarReader>();

function cachePut<K, T>(map: Map<K, T>, key: K, val: T): void {
  if (map.size >= CACHE_LIMIT) {
    map.clear();
  }
  map.set(key, val);
}

function headerCacheKey(headers: ReadonlyArray<string>): string {
  return JSON.stringify(headers);
}

function kindsCacheKey(headers: ReadonlyArray<string>, colKinds: Int32Array): string {
  let k = headerCacheKey(headers) + ":";
  const len = headers.length;
  for (let i = 0; i < len; i++) {
    k += i < colKinds.length ? colKinds[i]! : 0;
  }
  return k;
}

function rowCastCacheKey(shape: ReadonlyArray<string> | number, colKinds: Int32Array): string {
  return typeof shape === "number"
    ? `array:${shape}:${colKinds.subarray(0, shape).join(",")}`
    : `object:${kindsCacheKey(shape, colKinds)}`;
}

/**
 * Builds a monomorphic object constructor for a fixed header list.
 * Guards against __proto__ pollution and CSP Function() restrictions.
 */
export function createObjectRowBuilder(
  headers: ReadonlyArray<string>,
  sourceIndices?: Int32Array
): ObjectRowBuilder {
  const len = headers.length;
  const hasProto = hasProtoHeader(headers);
  const maxCompiled = IS_BUN ? 2048 : 1024;
  if (!hasProto && len > 0 && len <= maxCompiled && canUseJIT()) {
    // The same projected headers can select different positions in the source.
    const key = sourceIndices ? undefined : headerCacheKey(headers);
    if (key !== undefined) {
      const cached = rowBuilderCache.get(key);
      if (cached !== undefined) {return cached;}
    }

    try {
      let fn: ObjectRowBuilder;
      if (IS_BUN || len <= 128) {
        const props = new Array<string>(len);
        for (let i = 0; i < len; i++) {
          const source = sourceIndices ? sourceIndices[i]! : i;
          props[i] = `${JSON.stringify(headers[i]!)}:${source < 0 ? "undefined" : `v[${source}]`}`;
        }
        fn = new Function("v", `return {${props.join(",")}};`) as ObjectRowBuilder;
      } else {
        const assigns = new Array<string>(len);
        for (let i = 0; i < len; i++) {
          const source = sourceIndices ? sourceIndices[i]! : i;
          assigns[i] = `this[${JSON.stringify(headers[i]!)}]=${source < 0 ? "undefined" : `v[${source}]`};`;
        }
        const Ctor = new Function("v", assigns.join("")) as new (
          v: ReadonlyArray<unknown>
        ) => Record<string, unknown>;
        Ctor.prototype = Object.prototype;
        fn = (v: ReadonlyArray<unknown>) => new Ctor(v);
      }
      if (key !== undefined) {cachePut(rowBuilderCache, key, fn);}
      return fn;
    } catch {
      // Fall through when dynamic code generation is blocked.
    }
  }

  const keys = headers.slice();
  return (values: ReadonlyArray<unknown>) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < len; i++) {
      const key = keys[i]!;
      const source = sourceIndices ? sourceIndices[i]! : i;
      const value = source < 0 ? undefined : values[source];
      if (hasProto && key === "__proto__") {
        Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
      } else {
        obj[key] = value;
      }
    }
    return obj;
  };
}

/**
 * Compiles an unrolled whole-chunk batch reader directly from WASM structural tapeU32
 * and decoded ASCII chunkStr into monomorphic row objects (zero scratch array, 1 call/chunk).
 */
export function createWASMUnquotedRawChunkReader(
  shape: ReadonlyArray<string> | number,
  materialized: boolean = true
): WASMUnquotedRawChunkReader | null {
  return createWASMRawReader(shape, materialized, false, false);
}

function emitWASMRowHead(len: number): Array<string> {
  return ["let k=cur[0],p0=cur[1],ri=cur[2];", `const lim=ec-${len};`];
}

function emitUnquotedRowScan(lines: Array<string>, len: number, needed?: Uint8Array): void {
  lines.push("while(k<=lim){");
  for (let i = 0; i < len; i++) {
    lines.push(`const e${i}=t[k+${i}];`, i === len - 1
      ? `const lk=e${i}&3;if(lk===0||lk===3)break;`
      : `if((e${i}&3)!==0)break;`);
    if (!needed || i === len - 1 || needed[i] || needed[i + 1]) {
      lines.push(`const p${i + 1}=e${i}>>>2;`);
    }
  }
  if (len === 1) {lines.push("if(p1===p0)break;");}
}

function fieldStart(i: number, quoted: boolean): string {
  return quoted ? `s${i}` : i === 0 ? "p0" : `p${i}+1`;
}

function fieldEnd(i: number, quoted: boolean): string {
  return quoted ? `d${i}` : `p${i + 1}`;
}

function finishWASMRow(
  lines: Array<string>, width: number, shape: ReadonlyArray<string> | number, fields: Array<string>,
  materialized: boolean, quoted: boolean
): string {
  lines.push(`const row=${rowLiteral(shape, fields)};`, materialized ? "out.push(row);" : "cb(row,ri++);");
  if (quoted) {emitSimpleQuotedRowAdvance(lines, width);}
  else {emitUnquotedRowAdvance(lines, width);}
  lines.push("cur[0]=k;cur[1]=p0;cur[2]=ri;");
  return lines.join("");
}

const WASM_ROW_ARGS = "s,b,cs,tl,t,ec,cur,out,cb";
const WASM_CAST_PARAMS = ",pn,pb,cl,pw,lc";

function emitInlineNumParse(
  v: string,
  stExpr: string,
  enExpr: string,
  onFail: string
): string {
  // Inline unsigned finite decimals cleanly to keep multi-column FTL bytecode compact;
  // negative numbers, leading '+', exponents, and >15-digit inputs fall back to `pn`.
  return `{let _p=cs+(${stExpr});const _pe=cs+(${enExpr});let _c=b[_p]-48;if(_c>=0&&_c<=9){const _ns=_p;let _acc=_c,_dot=0;for(_p++;_p<_pe;_p++){_c=b[_p];const _dg=_c-48;if(_dg>=0&&_dg<=9)_acc=_acc*10+_dg;else if(_c===46&&!_dot)_dot=_p+1;else{_dot=-1;break;}}if(_dot>=0&&_pe-_ns<=(_dot?16:15))${v}=_dot&&_pe>_dot?_acc/pw[_pe-_dot]:_acc;}if(${v}===undefined){${v}=pn(b,cs+(${stExpr}),cs+(${enExpr}));if(${v}===undefined){${onFail}}}}`;
}

function emitFastStrCast(
  v: string,
  stExpr: string,
  enExpr: string,
  slice: string,
  lcCall: string
): string {
  return `{const _f=b[cs+(${stExpr})];if(cl[_f]===0)${v}=${slice};else if(_f>57)${v}=((_f===116&&(${enExpr})-(${stExpr})===4)||(_f===102&&(${enExpr})-(${stExpr})===5))&&b[cs+(${enExpr})-1]===101?${lcCall}:${slice};else{const _l=b[cs+(${enExpr})-1];if(((_l-48)>>>0)<=9||_l===46){const _ln=(${enExpr})-(${stExpr});const _m=_ln>=5?b[cs+(${stExpr})+3]:48,_m2=_ln>=5?b[cs+(${stExpr})+4]:48;if((_m===45&&(b[cs+(${stExpr})+2]|32)!==101)||(_m2===45&&(_m|32)!==101)||(_m>57&&(_m|32)!==101)||(_m2>57&&(_m2|32)!==101))${v}=${slice};else ${v}=${lcCall};}else ${v}=${slice};}}`;
}

function emitInlineByteCast(
  lines: Array<string>,
  v: string,
  ck: number,
  stExpr: string,
  enExpr: string,
  quotedVar: string | null,
  hasStr: boolean,
  inlineNum: boolean = true,
  utf8: boolean = false,
  allowEscaped: boolean = false
): void {
  const utf8StrExpr = `(((${enExpr})-(${stExpr})<=64&&(na[(${stExpr})>>>6]|na[((${enExpr})-1)>>>6])===0)?s.${STR_SLICE}(${stExpr},${enExpr}):du(b,s,cs,${stExpr},${enExpr}))`;
  const sliceFallback = utf8
    ? (hasStr ? `${v}=${utf8StrExpr};` : `${v}=du(b,s,cs,${stExpr},${enExpr});`)
    : (hasStr ? `${v}=s.${STR_SLICE}(${stExpr},${enExpr});` : `if(s===null)break;${v}=s.${STR_SLICE}(${stExpr},${enExpr});`);
  const prefix =
    quotedVar !== null
      ? allowEscaped
        ? `if(${stExpr}===${enExpr})${v}="";else if(${quotedVar}===1){${sliceFallback}}else if(${quotedVar}===2){${v}=ue(b,cs+(${stExpr}),cs+(${enExpr}));}else`
        : `if(${stExpr}===${enExpr})${v}="";else if(${quotedVar}===1){${sliceFallback}}else`
      : `if(${stExpr}===${enExpr})${v}="";else`;

  if (ck === COL_NUM) {
    if (inlineNum) {
      lines.push(
        `${prefix}${emitInlineNumParse(v, stExpr, enExpr, `${v}=pb(b,cs+(${stExpr}),cs+(${enExpr}));if(${v}===undefined){${sliceFallback}}`)}`
      );
    } else {
      lines.push(
        `${prefix}{${v}=pn(b,cs+(${stExpr}),cs+(${enExpr}));if(${v}===undefined){${v}=pb(b,cs+(${stExpr}),cs+(${enExpr}));if(${v}===undefined){${sliceFallback}}}}`
      );
    }
  } else if (ck === COL_BOOL) {
    lines.push(
      `${prefix}{${v}=pb(b,cs+(${stExpr}),cs+(${enExpr}));if(${v}===undefined){${v}=pn(b,cs+(${stExpr}),cs+(${enExpr}));if(${v}===undefined){${sliceFallback}}}}`
    );
  } else {
    const slice = utf8 ? utf8StrExpr : `s.${STR_SLICE}(${stExpr},${enExpr})`;
    const lcCall = utf8 ? `lc(b,s,cs,${stExpr},${enExpr},na,du)` : `lc(b,s,cs,${stExpr},${enExpr})`;
    lines.push(`${prefix}${emitFastStrCast(v, stExpr, enExpr, slice, lcCall)}`);
  }
}

/**
 * Compiles a column-kind-specialized whole-chunk batch reader directly from WASM
 * tapeU32 and raw bytes/chunkStr into monomorphic row objects or arrays.
 */
export function createWASMUnquotedCastChunkReader(
  shape: ReadonlyArray<string> | number,
  colKinds: Int32Array,
  materialized: boolean
): CompiledWASMRowChunkReader | null {
  return createWASMCastReader(shape, colKinds, materialized, false, false);
}

/**
 * Compiles an unrolled whole-row reader for unquoted string lines using indexOf.
 * Returns null on jagged short rows so the caller can fall back safely.
 */
export function createStringUnquotedRawRowReader(
  headers: ReadonlyArray<string>
): StringUnquotedRawRowReader | null {
  return createStringReader(strRawRowCache, headers, null);
}

function emitStringCellCast(
  lines: Array<string>,
  ck: number,
  v: string,
  a: string,
  e: string,
  inlineNum: boolean
): void {
  if (ck === COL_NUM) {
    if (inlineNum) {
      lines.push(
        `if(${a}===${e})${v}="";else{let _p=${a};const _c=s.charCodeAt(_p)-48;if(_c>=0&&_c<=9){const _ns=_p;let _acc=_c,_dot=0;for(_p++;_p<${e};_p++){const _x=s.charCodeAt(_p),_dg=_x-48;if(_dg>=0&&_dg<=9)_acc=_acc*10+_dg;else if(_x===46&&!_dot)_dot=_p+1;else{_dot=-1;break;}}if(_dot>=0&&${e}-_ns<=(_dot?16:15))${v}=_dot&&${e}>_dot?_acc/pw[${e}-_dot]:_acc;}if(${v}===undefined){${v}=pn(s,${a},${e});if(${v}===undefined){${v}=pb(s,${a},${e});if(${v}===undefined)${v}=s.${STR_SLICE}(${a},${e});}}}`
      );
    } else {
      lines.push(
        `if(${a}===${e})${v}="";else{${v}=pn(s,${a},${e});if(${v}===undefined){${v}=pb(s,${a},${e});if(${v}===undefined)${v}=s.${STR_SLICE}(${a},${e});}}`
      );
    }
  } else if (ck === COL_BOOL) {
    lines.push(
      `if(${a}===${e})${v}="";else{${v}=pb(s,${a},${e});if(${v}===undefined){${v}=pn(s,${a},${e});if(${v}===undefined)${v}=s.${STR_SLICE}(${a},${e});}}`
    );
  } else {
    lines.push(
      `if(${a}===${e})${v}="";else{const f=s.charCodeAt(${a});const ld=f<128?cl[f]:0;if(ld===0)${v}=s.${STR_SLICE}(${a},${e});else if(ld===1){${v}=pn(s,${a},${e});if(${v}===undefined)${v}=s.${STR_SLICE}(${a},${e});}else{${v}=((f===116&&${e}-${a}===4)||(f===102&&${e}-${a}===5))?pb(s,${a},${e}):undefined;if(${v}===undefined)${v}=s.${STR_SLICE}(${a},${e});}}`
    );
  }
}

/**
 * Compiles a column-kind-specialized whole-row reader for unquoted string lines.
 */
export function createStringUnquotedCastRowReader(
  headers: ReadonlyArray<string>,
  colKinds: Int32Array
): StringUnquotedCastRowReader | null {
  return createStringReader(strCastRowCache, headers, colKinds);
}

function emitStringRowHead(lines: Array<string>, len: number): void {
  for (let i = 0; i < len - 1; i++) {
    const startExpr = i === 0 ? "p0" : `p${i}+1`;
    lines.push(`const p${i + 1}=s.indexOf(d,${startExpr});`, `if(p${i + 1}===-1||p${i + 1}>=le)return null;`);
  }
  const lastStart = len === 1 ? "p0" : `p${len - 1}+1`;
  lines.push(`let p${len}=s.indexOf(d,${lastStart});if(p${len}===-1||p${len}>le)p${len}=le;`);
}

function emitStringUnquotedChunkHead(
  lines: Array<string>,
  shape: ReadonlyArray<string> | number,
  len: number,
  charScan: boolean
): void {
  if (charScan) {
    lines.push("let pos=cur[0],ri=cur[1];const sl=s.length,dc=d.charCodeAt(0);", "while(pos<sl){if(s.charCodeAt(pos)===10){pos++;continue;}const _rs=pos;");
    for (let i = 0; i < len - 1; i++) {
      lines.push(
        `let a${i}=pos,e${i}=pos;for(;pos<sl;pos++){const c=s.charCodeAt(pos);if(c===dc){e${i}=pos++;break;}if(c===10){e${i}=-1;break;}}if(e${i}<0||pos>=sl){pos=_rs;break;}`
      );
    }
    const li = len - 1;
    lines.push(
      `let a${li}=pos,e${li}=sl,hitNL=0;for(;pos<sl;pos++){const c=s.charCodeAt(pos);if(c===10){e${li}=pos++;hitNL=1;break;}if(c===dc){e${li}=-1;break;}}if(e${li}<0){pos=_rs;break;}`
    );
    return;
  }
  lines.push("let pos=cur[0],ri=cur[1];const sl=s.length;", String.raw`while(pos<sl){if(s.charCodeAt(pos)===10){pos++;continue;}const nl=s.indexOf('\n',pos);const le=nl===-1?sl:nl;`);
  for (let i = 0; i < len - 1; i++) {
    const startExpr = i === 0 ? "pos" : `p${i}+1`;
    lines.push(`const p${i + 1}=s.indexOf(d,${startExpr});if(p${i + 1}===-1||p${i + 1}>=le)break;`);
  }
  const lastStart = len === 1 ? "pos" : `p${len - 1}+1`;
  if (typeof shape === "number") {
    lines.push(`const _px=s.indexOf(d,${lastStart});if(_px!==-1&&_px<le)break;const p${len}=le;`);
  } else {
    lines.push(`let p${len}=s.indexOf(d,${lastStart});if(p${len}===-1||p${len}>le)p${len}=le;`);
  }
}

/**
 * Compiles a whole-chunk unquoted raw reader for LF-separated string inputs (objects or arrays).
 */
export function createStringUnquotedRawChunkReader(
  shape: ReadonlyArray<string> | number,
  materialized: boolean,
  charScan: boolean = false
): StringUnquotedRawChunkReader | null {
  return createStringReader(strRawChunkCache, shape, null, materialized, charScan);
}

/**
 * Compiles a whole-chunk unquoted autocasting reader for LF-separated string inputs (objects or arrays).
 */
export function createStringUnquotedCastChunkReader(
  shape: ReadonlyArray<string> | number,
  colKinds: Int32Array,
  materialized: boolean,
  charScan: boolean = false
): StringUnquotedCastChunkReader | null {
  return createStringReader(strCastChunkCache, shape, colKinds, materialized, charScan);
}

// A row reader receives an explicit line end. A chunk reader finds each newline
// itself and emits a sequence of rows. Only the generated field reads are shared.
function createStringReader<Fn>(
  cache: Map<string, Fn>,
  shape: ReadonlyArray<string> | number,
  kinds: Int32Array | null,
  materialized?: boolean,
  charScan = false
): Fn | null {
  const len = typeof shape === "number" ? shape : shape.length;
  if (len === 0 || len > 128 || (typeof shape !== "number" && hasProtoHeader(shape)) || !canUseJIT()) {return null;}

  const chunk = materialized !== undefined;
  const key = `${charScan}|${materialized}|` + (kinds ? rowCastCacheKey(shape, kinds) : JSON.stringify(shape));
  const cached = cache.get(key);
  if (cached !== undefined) {return cached;}

  const lines: Array<string> = [];
  if (chunk) {emitStringUnquotedChunkHead(lines, shape, len, charScan);}
  else {emitStringRowHead(lines, len);}

  let numeric = 0;
  if (kinds && chunk) {
    for (let i = 0; i < len; i++) {if (kinds[i] === COL_NUM) {numeric++;}}
  }
  const fields = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    const start = charScan ? `a${i}` : i ? `p${i}+1` : chunk ? "pos" : "p0";
    const end = charScan ? `e${i}` : `p${i + 1}`;
    if (kinds === null) {
      fields[i] = `${start}===${end}?"":s.${STR_SLICE}(${start},${end})`;
    } else {
      const a = charScan ? start : chunk ? `sa${i}` : `a${i}`;
      const v = `v${i}`;
      if (!charScan) {lines.push(`const ${a}=${start};`);}
      lines.push(`let ${v};`);
      emitStringCellCast(lines, kinds[i] ?? 0, v, a, end, chunk && numeric <= 8);
      fields[i] = v;
    }
  }
  const row = rowLiteral(shape, fields);
  let args = chunk ? "s,d,cur,out,cb" : "s,d,p0,le";
  if (kinds) {args += chunk ? ",pn,pb,cl,pw" : ",pn,pb,cl";}
  if (chunk) {
    lines.push(`const row=${row};`, materialized ? "out.push(row);" : "cb(row,ri++);", charScan ? "if(!hitNL)break;}cur[0]=pos;cur[1]=ri;" : "pos=nl===-1?sl:nl+1;}cur[0]=pos;cur[1]=ri;");
  } else {
    lines.push(`return ${row};`);
  }

  try {
    const fn = new Function(args, lines.join("")) as Fn;
    cachePut(cache, key, fn);
    return fn;
  } catch {
    return null;
  }
}

/**
 * Compiles an unrolled whole-chunk batch reader directly from WASM structural tapeU32
 * into ColumnarCollector vectors (Float64Array for MODE_F64, Array for MODE_ARR),
 * skipping unprojected columns completely and avoiding per-row scratch arrays.
 * Quote-safe: breaks on any quote, jagged row, or F64-column type mismatch.
 */
export function createWASMColumnarChunkReader(
  inputColCount: number,
  sourceIndices: Int32Array | null,
  modes: Uint8Array,
  outColCount: number,
  castBool: boolean,
  quoted: boolean = false,
  utf8: boolean = false
): CompiledWASMColumnarReader | null {
  if (inputColCount <= 0 || inputColCount > 128 || outColCount <= 0 || outColCount > 128 || !canUseJIT()) {
    return null;
  }

  let needsStr = false;
  let cacheKey = `${inputColCount}|${outColCount}|${castBool ? 1 : 0}|${quoted ? 1 : 0}|${utf8 ? 1 : 0}|`;
  for (let j = 0; j < outColCount; j++) {
    const mode = modes[j]!;
    if (mode === 0) {return null;} // MODE_UNSET: wait until row 0 initializes modes
    const src = sourceIndices !== null ? sourceIndices[j]! : j;
    cacheKey += `${src}:${mode},`;
    if (mode === 1) {
      if (src < 0 || src >= inputColCount) {return null;}
    } else {
      if (src >= 0 && src < inputColCount) {needsStr = true;}
    }
  }

  const cached = wasmColChunkCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  const f64Indices: Array<number> = [];
  for (let j = 0; j < outColCount; j++) {
    if (modes[j] === 1) {f64Indices.push(j);}
  }

  // Track which source column boundaries we actually need to extract,
  // and which source columns are strictly MODE_F64 (never quoted on the fast path).
  const neededSrc = new Uint8Array(inputColCount);
  // A source feeding both a numeric and an array column needs both paths.
  const sourceModes = new Uint8Array(inputColCount);
  for (let j = 0; j < outColCount; j++) {
    const src = sourceIndices?.[j] ?? j;
    if (src >= 0 && src < inputColCount) {
      neededSrc[src] = 1;
      sourceModes[src] = sourceModes[src]! | modes[j]!;
    }
  }

  const useWasmF64 = !quoted && f64Indices.length > 0;
  const lines: Array<string> = [];

  if (useWasmF64) {
    const wasmColMask = new Uint8Array(inputColCount);
    const srcToDense = new Int32Array(inputColCount);
    srcToDense.fill(-1);
    let wasmNumCols = 0;
    for (let src = 0; src < inputColCount; src++) {
      if ((sourceModes[src]! & 1) !== 0) {
        wasmColMask[src] = 1;
        srcToDense[src] = wasmNumCols++;
      }
    }

    lines.push("let k=cur[0],p0=cur[1],ri=cur[2],ni=0;", "const need=ri+rm;");
    for (let j = 0; j < outColCount; j++) {
      if (modes[j] === 1) {
        lines.push(`let f${j}=fc[${j}];if(f${j}.length<need)f${j}=gf(fc,${j},need);`);
      } else {
        lines.push(`let a${j}=ac[${j}];if(a${j}.length<need)a${j}=ga(ac,${j},need);`);
      }
    }
    lines.push("for(let _r=0;_r<rm;_r++){");

    // Validate all numeric columns before committing any part of the row.
    for (const j of f64Indices) {
      const src = sourceIndices?.[j] ?? j;
      const dense = srcToDense[src]!;
      const startExpr = src === 0 ? "p0" : `(t[k+${src - 1}]>>>2)+1`;
      lines.push(
        `let n${j}=nf[ni+${dense}];if(n${j}!==n${j}){const _s${j}=${startExpr},_e${j}=t[k+${src}]>>>2;if(_s${j}===_e${j})break;n${j}=pn(b,cs+_s${j},cs+_e${j});if(n${j}===undefined)break;}`
      );
    }

    for (let j = 0; j < outColCount; j++) {
      const src = sourceIndices?.[j] ?? j;
      if (modes[j] === 1) {
        lines.push(`f${j}[ri]=n${j};`);
      } else if (src < 0 || src >= inputColCount) {
        lines.push(`a${j}[ri]=undefined;`);
      } else {
        const startExpr = src === 0 ? "p0" : `(t[k+${src - 1}]>>>2)+1`;
        lines.push(`{const _st=${startExpr},_en=t[k+${src}]>>>2;`);
        if (castBool) {
          lines.push("let _v;");
          emitInlineByteCast(lines, "_v", 0, "_st", "_en", null, true, false, utf8, false);
          lines.push(`a${j}[ri]=_v;}`);
        } else if (utf8) {
          lines.push(
            `a${j}[ri]=_st===_en?"":((_en-_st<=64&&(na[_st>>>6]|na[(_en-1)>>>6])===0)?s.${STR_SLICE}(_st,_en):du(b,s,cs,_st,_en));}`
          );
        } else {
          lines.push(`a${j}[ri]=_st===_en?"":s.${STR_SLICE}(_st,_en);}`);
        }
      }
    }

    lines.push(
      `ri++;ni+=${wasmNumCols};`,
      `const _le=t[k+${inputColCount - 1}],_lp=_le>>>2;`,
      `if((_le&3)===2&&k+${inputColCount}<ec&&t[k+${inputColCount}]===(((_lp+1)<<2)|1)){k+=${inputColCount + 1};p0=_lp+2;}else{k+=${inputColCount};p0=_lp+1;}`,
      "}cur[0]=k;cur[1]=p0;cur[2]=ri;"
    );

    try {
      const fn = new Function(
        "s", "b", "cs", "tl", "t", "ec", "cur", "ac", "fc",
        "pn", "pb", "cl", "pw", "lc", "gf", "ga", "fq", "na", "du", "nf", "rm",
        lines.join("")
      ) as WASMColumnarChunkReader;
      const entry: CompiledWASMColumnarReader = { fn, needsStr, wasmF64: true, wasmNumCols, wasmColMask };
      cachePut(wasmColChunkCache, cacheKey, entry);
      return entry;
    } catch {
      return null;
    }
  }

  lines.push("let k=cur[0],p0=cur[1],ri=cur[2];", `const lim=ec-${inputColCount};`, `const maxR=((ec-k)/${inputColCount})|0;const need=ri+maxR;`);
  for (let j = 0; j < outColCount; j++) {
    if (modes[j] === 1) {
      lines.push(`let f${j}=fc[${j}];if(f${j}.length<need)f${j}=gf(fc,${j},need);`);
    } else {
      lines.push(`let a${j}=ac[${j}];if(a${j}.length<need)a${j}=ga(ac,${j},need);`);
    }
  }
  const inlineNum = f64Indices.length <= 8;

  if (quoted) {emitSimpleQuotedRowScan(lines, inputColCount, sourceModes, true, false, true);}
  else {emitUnquotedRowScan(lines, inputColCount, neededSrc);}

  // Validate all numeric columns before committing any part of the row.
  for (const j of f64Indices) {
    const src = sourceIndices?.[j] ?? j;
    const start = fieldStart(src, quoted);
    const end = fieldEnd(src, quoted);
    const guard = (quoted && sourceModes[src] !== COL_NUM ? `q${src}===1||` : "") + `${start}===${end}`;
    if (inlineNum) {
      lines.push(`let n${j};if(${guard})break;${emitInlineNumParse(`n${j}`, start, end, "break;")}`);
    } else {
      lines.push(`const n${j}=${guard}?undefined:pn(b,cs+${start},cs+${end});if(n${j}===undefined)break;`);
    }
  }

  for (let j = 0; j < outColCount; j++) {
    const src = sourceIndices?.[j] ?? j;
    if (modes[j] === 1) {
      lines.push(`f${j}[ri]=n${j};`);
    } else if (src < 0 || src >= inputColCount) {
      lines.push(`a${j}[ri]=undefined;`);
    } else {
      const start = fieldStart(src, quoted);
      const end = fieldEnd(src, quoted);
      if (castBool) {
        lines.push("{let _v;");
        emitInlineByteCast(lines, "_v", 0, start, end, quoted ? `q${src}` : null, true, false, utf8, false);
        lines.push(`a${j}[ri]=_v;}`);
      } else if (utf8) {
        lines.push(
          `a${j}[ri]=${start}===${end}?"":(((${end})-(${start})<=64&&(na[(${start})>>>6]|na[((${end})-1)>>>6])===0)?s.${STR_SLICE}(${start},${end}):du(b,s,cs,${start},${end}));`
        );
      } else {
        lines.push(`a${j}[ri]=${start}===${end}?"":s.${STR_SLICE}(${start},${end});`);
      }
    }
  }

  lines.push("ri++;");
  if (quoted) {emitSimpleQuotedRowAdvance(lines, inputColCount);}
  else {emitUnquotedRowAdvance(lines, inputColCount);}
  lines.push("cur[0]=k;cur[1]=p0;cur[2]=ri;");

  try {
    const fn = new Function(
      "s", "b", "cs", "tl", "t", "ec", "cur", "ac", "fc",
      "pn", "pb", "cl", "pw", "lc", "gf", "ga", "fq", "na", "du",
      lines.join("")
    ) as WASMColumnarChunkReader;
    const entry: CompiledWASMColumnarReader = { fn, needsStr };
    cachePut(wasmColChunkCache, cacheKey, entry);
    return entry;
  } catch {
    return null;
  }
}

function emitUnquotedRowAdvance(lines: Array<string>, colCount: number): void {
  lines.push(
    `if(lk===2){const _rp=p${colCount}+1;if(k+${colCount}<ec){if(t[k+${colCount}]===((_rp<<2)|1)||b[cs+_rp]===10){k+=${colCount + 1};p0=_rp+1;continue;}}else if(cs+_rp<tl&&b[cs+_rp]===10){k+=${colCount};p0=_rp+1;cur[3]=cs+_rp;break;}}k+=${colCount};p0=p${colCount}+1;}`
  );
}

function emitEscapedQuoteLoop(lines: Array<string>, i: number, onEsc: string): void {
  lines.push(
    `let qEnd=t[close]>>>2,ed=t[close+1];if(ed===(((qEnd+1)<<2)|3)){${onEsc};close=fq(t,close+2,lim+${i},1);if(close<0)break;qEnd=t[close]>>>2;ed=t[close+1];}`
  );
}

function emitSimpleQuotedRowScan(
  lines: Array<string>,
  colCount: number,
  colKinds: Int32Array | Uint8Array | null = null,
  trackQ: boolean = true,
  tagged = false,
  columnar = false,
  allowEscaped = false
): void {
  lines.push("while(k<=lim){let rk=k,rp=p0;");
  for (let i = 0; i < colCount; i++) {
    const isLast = i === colCount - 1;
    if (columnar) {lines.push("if(rk>=ec)break;");}
    if (tagged) {lines.push(`const tag${i}=t[ec+rk]|0;`);}
    const skipQ = colKinds !== null && i < colKinds.length && colKinds[i] === COL_NUM;
    if (skipQ) {
      if (columnar) {
        lines.push(`const e${i}=t[rk],ek${i}=e${i}&3;`, isLast ? `if(ek${i}===0||ek${i}===3)break;` : `if(ek${i}!==0)break;`, `const s${i}=rp,d${i}=e${i}>>>2;`);
      } else {
        const quoteFlag = trackQ ? `,q${i}=0` : "";
        lines.push(`const e${i}=t[rk],ek${i}=e${i}&3,s${i}=rp,d${i}=e${i}>>>2${quoteFlag};`, isLast ? `if(ek${i}===0||ek${i}===3)break;` : `if(ek${i}!==0)break;`);
      }
      lines.push(`rp=d${i}+1;rk++;`);
    } else {
      lines.push(
        trackQ
          ? `let e${i}=t[rk],ek${i}=e${i}&3,s${i}=rp,d${i}=0,q${i}=0;`
          : `const e${i}=t[rk];let ek${i}=e${i}&3,s${i}=rp,d${i}=0${allowEscaped ? `,esc${i}=0` : ""};`
      );
      if (!trackQ) {
        const hotCond = isLast ? `ek${i}===1||ek${i}===2` : `ek${i}===0`;
        const failCond = isLast ? `(ek${i}!==1&&ek${i}!==2)` : `(ed&3)!==0`;
        lines.push(`if(${hotCond}){d${i}=e${i}>>>2;rp=d${i}+1;rk++;}`, `else if(ek${i}===3){if((e${i}>>>2)!==rp)break;let close=rk+1;`, `if(close>=lim+${i})break;if((t[close]&3)!==3){close=fq(t,close+1,lim+${i});if(close<0)break;}`);
        if (allowEscaped) {emitEscapedQuoteLoop(lines, i, `esc${i}=1`);}
        else {lines.push("const qEnd=t[close]>>>2,ed=t[close+1];");}
        lines.push(`${isLast ? `ek${i}=ed&3;` : ""}if(${failCond}||(ed>>>2)!==qEnd+1)break;`, `s${i}=rp+1;d${i}=qEnd;rp=qEnd+2;rk=close+2;}else break;`);
      } else {
        // Leave one tape event for every remaining column and one after the closing quote.
        lines.push(`if(ek${i}===3){if((e${i}>>>2)!==rp)break;let close=rk+1;`, `if(close>=lim+${i})break;if((t[close]&3)!==3){close=fq(t,close+1,lim+${i});if(close<0)break;}`);
        if (allowEscaped) {
          lines.push(`q${i}=1;`);
          emitEscapedQuoteLoop(lines, i, `q${i}=2`);
        } else {
          lines.push(`const qEnd=t[close]>>>2,ed=t[close+1];q${i}=1;`);
        }
        lines.push(
          `ek${i}=ed&3;if((ed>>>2)!==qEnd+1)break;`,
          isLast ? `if(ek${i}===0||ek${i}===3)break;` : `if(ek${i}!==0)break;`,
          `s${i}=rp+1;d${i}=qEnd;rp=qEnd+2;rk=close+2;}else{`,
          isLast ? `if(ek${i}===0||ek${i}===3)break;` : `if(ek${i}!==0)break;`,
          `d${i}=e${i}>>>2;rp=d${i}+1;rk++;}`
        );
      }
    }
  }
  if (colCount === 1) {
    const isSkipQ = colKinds !== null && colKinds.length > 0 && colKinds[0] === COL_NUM;
    if (isSkipQ) {lines.push("if(d0===s0)break;");}
    else if (trackQ) {lines.push("if(q0===0&&d0===s0)break;");}
    else {lines.push("if(d0===s0&&rp===d0+1)break;");}
  }
}

function emitSimpleQuotedRowAdvance(lines: Array<string>, colCount: number): void {
  const lastIdx = colCount - 1;
  lines.push(
    `if(ek${lastIdx}===2){if(rk<ec){if(t[rk]===((rp<<2)|1)||b[cs+rp]===10){k=rk+1;p0=rp+1;continue;}}else if(cs+rp<tl&&b[cs+rp]===10){k=rk;p0=rp+1;cur[3]=cs+rp;break;}}k=rk;p0=rp;}`
  );
}

function rowLiteral(shape: ReadonlyArray<string> | number, values: Array<string>): string {
  if (typeof shape === "number") {return `[${values.join(",")}]`;}
  const props = values.map((value, i) => `${JSON.stringify(shape[i]!)}:${value}`);
  return `{${props.join(",")}}`;
}

export function createWASMQuotedRawChunkReader(
  shape: ReadonlyArray<string> | number,
  materialized: boolean = true,
  utf8: boolean = false
): WASMUnquotedRawChunkReader | null {
  return createWASMRawReader(shape, materialized, true, utf8);
}

/**
 * Unrolled whole-chunk batch reader for canonical-quoted ASCII chunks where
 * the WASM prefix-XOR scanner emitted only real separators (no quote events).
 * Trims leading/trailing `"` inline and breaks immediately on any raw quote event.
 */
export function createWASMCanonicalRawChunkReader(
  shape: ReadonlyArray<string> | number,
  materialized: boolean = true,
  utf8: boolean = false
): WASMUnquotedRawChunkReader | null {
  const len = typeof shape === "number" ? shape : shape.length;
  if (len === 0 || len > 128 || (typeof shape !== "number" && hasProtoHeader(shape)) || !canUseJIT()) {
    return null;
  }

  const key = `${materialized}|${utf8}|${JSON.stringify(shape)}`;
  const cached = wasmCanonicalRawChunkCache.get(key);
  if (cached !== undefined) {return cached;}

  const lines = emitWASMRowHead(len);
  emitUnquotedRowScan(lines, len);
  const props = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    const a = `a${i}`;
    const en = `p${i + 1}`;
    lines.push(`const ${a}=${fieldStart(i, false)};`);
    if (utf8) {
      lines.push(`const _q${i}=${a}<${en}&&b[cs+${a}]===34,_s${i}=_q${i}?${a}+1:${a},_e${i}=_q${i}?${en}-1:${en};`);
      props[i] = `(_s${i}>=_e${i}?"":(_e${i}-_s${i}<=64&&(na[_s${i}>>>6]|na[(_e${i}-1)>>>6])===0?s.${STR_SLICE}(_s${i},_e${i}):du(b,s,cs,_s${i},_e${i})))`;
    } else {
      props[i] = `(${a}===${en}?"":b[cs+${a}]===34?(${a}+2>=${en}?"":s.${STR_SLICE}(${a}+1,${en}-1)):s.${STR_SLICE}(${a},${en}))`;
    }
  }
  const body = finishWASMRow(lines, len, shape, props, materialized, false);
  try {
    const args = WASM_ROW_ARGS + (utf8 ? ",fq,na,du" : "");
    const fn = new Function(args, body) as WASMUnquotedRawChunkReader;
    cachePut(wasmCanonicalRawChunkCache, key, fn);
    return fn;
  } catch {
    return null;
  }
}

/**
 * Unrolled whole-chunk autocasting batch reader for canonical-quoted ASCII or UTF-8 chunks.
 * Quoted fields (`b[cs + a] === 34`) trim quotes inline without casting; unquoted
 * fields use column-kind-specialized inline numeric/boolean parsing.
 */
export function createWASMCanonicalCastChunkReader(
  shape: ReadonlyArray<string> | number,
  colKinds: Int32Array,
  materialized: boolean,
  utf8: boolean = false
): CompiledWASMRowChunkReader | null {
  const len = typeof shape === "number" ? shape : shape.length;
  if (len === 0 || len > 128 || (typeof shape !== "number" && hasProtoHeader(shape)) || !canUseJIT()) {
    return null;
  }

  const key = `${materialized}|${utf8}|${rowCastCacheKey(shape, colKinds)}`;
  const cached = wasmCanonicalCastChunkCache.get(key);
  if (cached !== undefined) {return cached;}

  let numCols = 0;
  for (let i = 0; i < len; i++) {
    if ((i < colKinds.length ? colKinds[i]! : 0) === COL_NUM) {numCols++;}
  }
  const inlineNum = numCols <= 8;

  const lines = emitWASMRowHead(len);
  emitUnquotedRowScan(lines, len);
  const props = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    const v = `v${i}`;
    const a = `a${i}`;
    const en = `p${i + 1}`;
    const ck = i < colKinds.length ? colKinds[i]! : 0;
    lines.push(`const ${a}=${fieldStart(i, false)};let ${v};`);
    if (ck === COL_NUM) {
      const qSlice = utf8
        ? `(${en}-${a}-2<=64&&(na[(${a}+1)>>>6]|na[(${en}-2)>>>6])===0?s.${STR_SLICE}(${a}+1,${en}-1):du(b,s,cs,${a}+1,${en}-1))`
        : `s.${STR_SLICE}(${a}+1,${en}-1)`;
      const uSlice = utf8
        ? `(${en}-${a}<=64&&(na[${a}>>>6]|na[(${en}-1)>>>6])===0?s.${STR_SLICE}(${a},${en}):du(b,s,cs,${a},${en}))`
        : `s.${STR_SLICE}(${a},${en})`;
      const qPrefix = `if(${a}===${en})${v}="";else if(b[cs+${a}]===34)${v}=${a}+2>=${en}?"":${qSlice};else`;
      if (inlineNum) {
        lines.push(
          `${qPrefix}${emitInlineNumParse(v, a, en, `${v}=pb(b,cs+${a},cs+${en});if(${v}===undefined)${v}=${uSlice};`)}`
        );
      } else {
        lines.push(
          `${qPrefix}{${v}=pn(b,cs+${a},cs+${en});if(${v}===undefined){${v}=pb(b,cs+${a},cs+${en});if(${v}===undefined)${v}=${uSlice};}}`
        );
      }
    } else if (ck === COL_BOOL) {
      const sVar = `_s${i}`, eVar = `_e${i}`, qVar = `_q${i}`;
      const slice = utf8
        ? `(${eVar}-${sVar}<=64&&(na[${sVar}>>>6]|na[(${eVar}-1)>>>6])===0?s.${STR_SLICE}(${sVar},${eVar}):du(b,s,cs,${sVar},${eVar}))`
        : `s.${STR_SLICE}(${sVar},${eVar})`;
      lines.push(
        `const ${qVar}=${a}<${en}&&b[cs+${a}]===34,${sVar}=${qVar}?${a}+1:${a},${eVar}=${qVar}?${en}-1:${en};`,
        `if(${sVar}>=${eVar})${v}="";else if(${qVar})${v}=${slice};else{${v}=pb(b,cs+${a},cs+${en});if(${v}===undefined){${v}=pn(b,cs+${a},cs+${en});if(${v}===undefined)${v}=${slice};}}`
      );
    } else {
      const sVar = `_s${i}`, eVar = `_e${i}`, qVar = `_q${i}`;
      const slice = utf8
        ? `(${eVar}-${sVar}<=64&&(na[${sVar}>>>6]|na[(${eVar}-1)>>>6])===0?s.${STR_SLICE}(${sVar},${eVar}):du(b,s,cs,${sVar},${eVar}))`
        : `s.${STR_SLICE}(${sVar},${eVar})`;
      const lcCall = utf8 ? `lc(b,s,cs,${a},${en},na,du)` : `lc(b,s,cs,${a},${en})`;
      lines.push(
        `const ${qVar}=${a}<${en}&&b[cs+${a}]===34,${sVar}=${qVar}?${a}+1:${a},${eVar}=${qVar}?${en}-1:${en};`,
        `if(${sVar}>=${eVar})${v}="";else if(${qVar})${v}=${slice};else${emitFastStrCast(v, a, en, slice, lcCall)}`
      );
    }
    props[i] = v;
  }

  const body = finishWASMRow(lines, len, shape, props, materialized, false);
  try {
    const args = WASM_ROW_ARGS + WASM_CAST_PARAMS + (utf8 ? ",fq,na,du" : "");
    const fn = new Function(args, body) as WASMRowCastChunkReader;
    const entry: CompiledWASMRowChunkReader = { fn, needsStr: true };
    cachePut(wasmCanonicalCastChunkCache, key, entry);
    return entry;
  } catch {
    return null;
  }
}

function createWASMRawReader(
  shape: ReadonlyArray<string> | number, materialized: boolean, quoted: boolean, utf8: boolean
): WASMUnquotedRawChunkReader | null {
  const len = typeof shape === "number" ? shape : shape.length;
  if (len === 0 || len > 128 || (typeof shape !== "number" && hasProtoHeader(shape)) || !canUseJIT()) {
    return null;
  }

  const cache = quoted ? wasmQuotedRawChunkCache : wasmRawChunkCache;
  const key = `${materialized}|${utf8}|${JSON.stringify(shape)}`;
  const cached = cache.get(key);
  if (cached !== undefined) {return cached;}

  const lines = emitWASMRowHead(len);
  if (quoted) {emitSimpleQuotedRowScan(lines, len, null, false, false, false, true);}
  else {emitUnquotedRowScan(lines, len);}
  const props = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    props[i] = utf8
      ? `(s${i}===d${i}?"":esc${i}?ue(b,cs+s${i},cs+d${i}):(d${i}-s${i}<=64&&(na[s${i}>>>6]|na[(d${i}-1)>>>6])===0?s.${STR_SLICE}(s${i},d${i}):du(b,s,cs,s${i},d${i})))`
      : quoted
        ? `(esc${i}?ue(b,cs+s${i},cs+d${i}):s.${STR_SLICE}(s${i},d${i}))`
        : `s.${STR_SLICE}(${fieldStart(i, false)},${fieldEnd(i, false)})`;
  }
  const body = finishWASMRow(lines, len, shape, props, materialized, quoted);
  try {
    const args = WASM_ROW_ARGS + (quoted ? ",fq" : "") + (utf8 ? ",na,du" : "") + (quoted ? ",ue" : "");
    const fn = new Function(args, body) as WASMUnquotedRawChunkReader;
    cachePut(cache, key, fn);
    return fn;
  } catch {
    return null;
  }
}

/**
 * Simple-quote-aware whole-chunk JIT reader for autocast ASCII (or non-ASCII with 64B ASCII bitmap) row objects.
 * Keeps quoted CSVs (e.g. diamonds.csv, airports.csv) on a single unrolled fast path with pre-sized output writes.
 */
export function createWASMQuotedCastChunkReader(
  shape: ReadonlyArray<string> | number,
  colKinds: Int32Array,
  materialized: boolean,
  utf8: boolean = false,
  allowTagged: boolean = !materialized
): CompiledWASMRowChunkReader | null {
  return createWASMCastReader(shape, colKinds, materialized, true, utf8, allowTagged);
}

function createWASMCastReader(
  shape: ReadonlyArray<string> | number, colKinds: Int32Array,
  materialized: boolean, quoted: boolean, utf8: boolean, allowTagged: boolean = false
): CompiledWASMRowChunkReader | null {
  const len = typeof shape === "number" ? shape : shape.length;
  if (len === 0 || len > 128 || (typeof shape !== "number" && hasProtoHeader(shape)) || !canUseJIT()) {
    return null;
  }

  let needsStr = false;
  let numCols = 0;
  for (let i = 0; i < len; i++) {
    const ck = i < colKinds.length ? colKinds[i]! : 0;
    if (ck === COL_NUM) {numCols++;}
    else if (ck !== COL_BOOL) {needsStr = true;}
  }
  const useTagged = quoted && !utf8 && allowTagged && !materialized;
  const useWasmF64 = !quoted && !utf8 && numCols > 0;
  if (useTagged) {needsStr = true;}
  const cache = quoted ? wasmQuotedCastChunkCache : wasmCastChunkCache;
  const key = `${materialized}|${utf8}|${useTagged ? 1 : 0}|${useWasmF64 ? 1 : 0}|${rowCastCacheKey(shape, colKinds)}`;
  const cached = cache.get(key);
  if (cached !== undefined) {return cached;}

  if (useWasmF64) {
    const lines = ["let k=cur[0],p0=cur[1],ri=cur[2],ni=0;", "for(let _r=0;_r<rm;_r++){"];
    const props = new Array<string>(len);
    for (let i = 0; i < len; i++) {
      const v = `v${i}`;
      const ck = i < colKinds.length ? colKinds[i]! : 0;
      if (ck === COL_NUM) {
        if (needsStr) {
          lines.push(`let ${v}=nf[ni++];if(${v}!==${v})${v}=fb(b,s,cs,t,k,${i},p0);`);
        } else {
          lines.push(`let ${v}=nf[ni++];if(${v}!==${v}){${v}=fb(b,s,cs,t,k,${i},p0);if(${v}===undefined)break;}`);
        }
      } else {
        const start = `a${i}`;
        const end = `p${i + 1}`;
        lines.push(
          i === 0 ? `const ${start}=p0;` : `const ${start}=(t[k+${i - 1}]>>>2)+1;`,
          `const ${end}=t[k+${i}]>>>2;`,
          `let ${v};`
        );
        emitInlineByteCast(lines, v, ck, start, end, null, needsStr, false, false, false);
      }
      props[i] = v;
    }
    lines.push(
      `const row=${rowLiteral(shape, props)};`,
      materialized ? "out.push(row);" : "cb(row,ri++);",
      `const _le=t[k+${len - 1}],_lp=_le>>>2;`,
      `if((_le&3)===2&&k+${len}<ec&&t[k+${len}]===(((_lp+1)<<2)|1)){k+=${len + 1};p0=_lp+2;}else{k+=${len};p0=_lp+1;}`,
      "}cur[0]=k;cur[1]=p0;cur[2]=ri;"
    );
    try {
      const args = WASM_ROW_ARGS + WASM_CAST_PARAMS + ",nf,rm,fb";
      const fn = new Function(args, lines.join("")) as WASMRowCastChunkReader;
      // Pre-warm V8's object-literal Map with both a Smi (0) and a HeapNumber (0.5)
      // so COL_NUM properties accept both without per-column `reason: Smi` deopts
      // when sharing the transition tree with a prior cast:false parse.
      if (!IS_BUN && typeof shape !== "number") {
        const dummyT = new Uint32Array(len * 2);
        for (let i = 0; i < len; i++) {dummyT[i] = i << 2; dummyT[len + i] = (len + i) << 2;}
        const dummyF64 = new Float64Array(numCols * 2);
        dummyF64.fill(0.5, numCols);
        const dummyB = new Uint8Array(0);
        const dummyP = new Float64Array(0);
        const dummyCb = materialized ? undefined : () => {};
        const dummyCur = materialized ? new Int32Array(4) : [0, 0, 0, -1];
        for (let w = 0; w < 12; w++) {
          dummyCur[0] = 0; dummyCur[1] = 0; dummyCur[2] = 0; dummyCur[3] = -1;
          fn("", dummyB, 0, 0, dummyT, len * 2, dummyCur, materialized ? [] : null,
            dummyCb, undefined as never, undefined as never,
            dummyB, dummyP, undefined as never, dummyF64, 2, undefined);
        }
      }
      const entry: CompiledWASMRowChunkReader = { fn, needsStr, wasmF64: true, numCols };
      cachePut(cache, key, entry);
      return entry;
    } catch {
      return null;
    }
  }

  const inlineNum = numCols <= 8;

  const lines = emitWASMRowHead(len);
  if (quoted) {emitSimpleQuotedRowScan(lines, len, useTagged ? null : colKinds, !useTagged, useTagged, false, true);}
  else {emitUnquotedRowScan(lines, len);}

  const props = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    if (useTagged) {
      const slice = `s.${STR_SLICE}(s${i},d${i})`;
      props[i] = `esc${i}?ue(b,cs+s${i},cs+d${i}):(tag${i}===-1?${slice}:tag${i}>=0?tag${i}:lc(b,s,cs,s${i},d${i}))`;
      continue;
    }
    const v = `v${i}`;
    const ck = i < colKinds.length ? colKinds[i]! : 0;
    const start = quoted ? fieldStart(i, true) : `a${i}`;
    if (!quoted) {lines.push(`const ${start}=${fieldStart(i, false)};`);}
    lines.push(`let ${v};`);
    const qVar = quoted && ck !== COL_NUM ? `q${i}` : null;
    emitInlineByteCast(lines, v, ck, start, fieldEnd(i, quoted), qVar, needsStr, inlineNum, utf8, quoted);
    props[i] = v;
  }

  const body = finishWASMRow(lines, len, shape, props, materialized, quoted);
  try {
    const args = WASM_ROW_ARGS + WASM_CAST_PARAMS + (quoted ? ",fq" : "") + (utf8 ? ",na,du" : "") + (quoted ? ",ue" : "");
    const fn = new Function(args, body) as WASMRowCastChunkReader;
    const entry: CompiledWASMRowChunkReader = { fn, needsStr, tagged: useTagged };
    cachePut(cache, key, entry);
    return entry;
  } catch {
    return null;
  }
}

/**
 * Projected whole-chunk JIT reader for `columns: [...]` with `layout: "rows"`.
 * Skips slicing, decoding, and casting all unprojected columns completely.
 */
export function createWASMProjectedRowChunkReader(
  inputColCount: number,
  names: ReadonlyArray<string>,
  sourceIndices: Int32Array,
  castBool: boolean,
  quoted: boolean,
  materialized: boolean = true
): CompiledWASMRowChunkReader | null {
  const outLen = names.length;
  if (
    inputColCount <= 0 ||
    inputColCount > 128 ||
    outLen === 0 ||
    outLen > 128 ||
    hasProtoHeader(names) ||
    !canUseJIT()
  ) {
    return null;
  }

  let cacheKey = `${inputColCount}|${castBool ? 1 : 0}|${quoted ? 1 : 0}|${materialized ? 1 : 0}|`;
  for (let j = 0; j < outLen; j++) {
    cacheKey += `${names[j]}:${sourceIndices[j]},`;
  }
  const cached = wasmProjRowChunkCache.get(cacheKey);
  if (cached !== undefined) {return cached;}

  const lines = emitWASMRowHead(inputColCount);
  const neededSrc = new Uint8Array(inputColCount);
  let needsStr = false;
  for (let j = 0; j < outLen; j++) {
    const src = sourceIndices[j]!;
    if (src >= 0 && src < inputColCount) {
      neededSrc[src] = 1;
      needsStr = true;
    }
  }

  if (quoted) {emitSimpleQuotedRowScan(lines, inputColCount, null, castBool);}
  else {emitUnquotedRowScan(lines, inputColCount, neededSrc);}

  const props = new Array<string>(outLen);
  for (let j = 0; j < outLen; j++) {
    const src = sourceIndices[j]!;
    if (src < 0 || src >= inputColCount) {
      props[j] = "undefined";
      continue;
    }
    const start = fieldStart(src, quoted);
    const end = fieldEnd(src, quoted);
    if (castBool) {
      const v = `v${j}`;
      lines.push(`let ${v};`);
      emitInlineByteCast(lines, v, 0, start, end, quoted ? `q${src}` : null, true, false);
      props[j] = v;
    } else {
      props[j] = `s.${STR_SLICE}(${start},${end})`;
    }
  }

  const body = finishWASMRow(lines, inputColCount, names, props, materialized, quoted);
  try {
    const fn = new Function(WASM_ROW_ARGS + WASM_CAST_PARAMS + ",fq", body) as WASMRowCastChunkReader;
    const entry: CompiledWASMRowChunkReader = { fn, needsStr };
    cachePut(wasmProjRowChunkCache, cacheKey, entry);
    return entry;
  } catch {
    return null;
  }
}
