import type { CSVCell, CSVCastOption, CSVDeserializeMap } from "../types";

export const DEFAULT_DESERIALIZE: CSVDeserializeMap = {
  string: String,
  number: Number,
  boolean(value: string): boolean {
    if (value === "false" || value === "0" || value === "") {return false;}
    return Boolean(value);
  },
};

export const COL_UNKNOWN = 0;
export const COL_NUM = 1;
export const COL_BOOL = 2;
export const COL_STR = 3;
export const COL_MIXED = 4;

// Lookup table for fast first-byte dispatch: 1 = numeric lead, 2 = boolean lead.
// Sized to 256 so Uint8Array byte lookups never need a `< 128` guard.
export const CAST_LEAD = /*#__PURE__*/ createCastLeadTable();

function createCastLeadTable(): Uint8Array {
  const lead = new Uint8Array(256);
  lead.fill(1, 48, 58); // 0-9
  lead[43] = lead[45] = lead[46] = 1; // + - .
  lead[102] = lead[116] = 2; // f t
  return lead;
}

const POW10 = [
  1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
  1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
];

export const POW10_F64 = /*#__PURE__*/ new Float64Array(POW10);

const ASCII_DECODER = /*#__PURE__*/ new TextDecoder("ascii");
const USE_SUBSTRING = (globalThis as Record<string, unknown>).Bun !== undefined;

function sliceStr(s: string, start: number, end: number): string {
  // oxlint-disable-next-line unicorn/prefer-string-slice -- JSC substring is faster than slice on Bun
  return USE_SUBSTRING ? s.substring(start, end) : s.slice(start, end);
}

/**
 * Zero-allocation strict finite number parser over a string slice [start, end).
 * Rejects empty strings, whitespace, Infinity, NaN, and malformed syntax.
 */
export function parseNumberFromString(str: string, start: number, end: number): number | undefined {
  const len = end - start;
  if (len <= 0) {return undefined;}
  const last = str.charCodeAt(end - 1);
  if ((last < 48 || last > 57) && last !== 46) {return undefined;}

  let i = start;
  let neg = false;
  let c0 = str.charCodeAt(i);
  if (c0 === 45 || c0 === 43) {
    if (len === 1) {return undefined;}
    neg = c0 === 45;
    c0 = str.charCodeAt(++i);
  }
  const numStart = i;
  if (c0 >= 48 && c0 <= 57) {
    let acc = c0 - 48;
    for (i++; i < end; i++) {
      const ch = str.charCodeAt(i);
      const d = ch - 48;
      if (d >= 0 && d <= 9) {
        acc = acc * 10 + d;
      } else if (ch === 46) {
        const dotIdx = i;
        for (i++; i < end; i++) {
          const fc = str.charCodeAt(i);
          const fd = fc - 48;
          if (fd >= 0 && fd <= 9) {
            acc = acc * 10 + fd;
          } else if (fc === 101 || fc === 69) {
            return parseExponentString(str, start, end, i, i - numStart - 1, i - dotIdx - 1, acc, neg);
          } else {
            return undefined;
          }
        }
        if (end - numStart > 16) {return parseFloatValidatedString(str, start, end);}
        const fracDigits = end - dotIdx - 1;
        const val = fracDigits > 0 ? acc / POW10_F64[fracDigits]! : acc;
        return neg && val !== 0 ? -val : val;
      } else if (ch === 101 || ch === 69) {
        return parseExponentString(str, start, end, i, i - numStart, 0, acc, neg);
      } else {
        return undefined;
      }
    }
    if (end - numStart > 15) {return parseFloatValidatedString(str, start, end);}
    return neg && acc !== 0 ? -acc : acc;
  }

  return c0 === 46 ? parseFloatValidatedString(str, start, end) : undefined;
}

function parseExponentString(
  str: string,
  start: number,
  end: number,
  eIdx: number,
  digits: number,
  fracDigits: number,
  acc: number,
  neg: boolean
): number | undefined {
  let j = eIdx + 1;
  let ec = str.charCodeAt(j);
  const expNeg = ec === 45;
  if (expNeg || ec === 43) {ec = str.charCodeAt(++j);}
  let exp = ec - 48;
  if (j >= end || exp < 0 || exp > 9) {return undefined;}
  for (j++; j < end; j++) {
    const ed = str.charCodeAt(j) - 48;
    if (ed < 0 || ed > 9) {return undefined;}
    if (exp < 1000) {exp = exp * 10 + ed;}
  }
  const scale = (expNeg ? -exp : exp) - fracDigits;
  if (digits <= 15 && scale >= -22 && scale <= 22) {
    const val = scale < 0 ? acc / POW10_F64[-scale]! : acc * POW10_F64[scale]!;
    return neg && val !== 0 ? -val : val;
  }
  return parseFloatValidatedString(str, start, end);
}

function parseFloatValidatedString(str: string, start: number, end: number): number | undefined {
  const text = str.slice(start, end);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {return undefined;}
  const num = Number(text);
  if (!Number.isFinite(num) || (!Number.isSafeInteger(num) && !/[.eE]/.test(text))) {return undefined;}
  return num || 0;
}

/**
 * Zero-allocation strict finite number parser directly over Uint8Array bytes [start, end).
 */
export function parseNumberFromBytes(bytes: Uint8Array, start: number, end: number): number | undefined {
  const len = end - start;
  if (len <= 0) {return undefined;}
  const last = bytes[end - 1]!;
  if ((last < 48 || last > 57) && last !== 46) {return undefined;}

  let i = start;
  let neg = false;
  let b0 = bytes[i]!;
  if (b0 === 45 || b0 === 43) {
    if (len === 1) {return undefined;}
    neg = b0 === 45;
    b0 = bytes[++i]!;
  }
  const numStart = i;
  if (b0 >= 48 && b0 <= 57) {
    let acc = b0 - 48;
    for (i++; i < end; i++) {
      const b = bytes[i]!;
      const d = b - 48;
      if (d >= 0 && d <= 9) {
        acc = acc * 10 + d;
      } else if (b === 46) {
        const fracDigits = end - i - 1;
        for (i++; i < end; i++) {
          const fb = bytes[i]!;
          const fd = fb - 48;
          if (fd >= 0 && fd <= 9) {
            acc = acc * 10 + fd;
          } else if (fb === 101 || fb === 69) {
            return parseFloatValidatedBytes(bytes, start, end);
          } else {
            return undefined;
          }
        }
        if (end - numStart > 16) {return parseFloatValidatedBytes(bytes, start, end);}
        const val = fracDigits > 0 ? acc / POW10_F64[fracDigits]! : acc;
        return neg && val !== 0 ? -val : val;
      } else if (b === 101 || b === 69) {
        return parseFloatValidatedBytes(bytes, start, end);
      } else {
        return undefined;
      }
    }
    if (end - numStart > 15 && !Number.isSafeInteger(acc)) {return undefined;}
    return neg && acc !== 0 ? -acc : acc;
  }

  return b0 === 46 ? parseFloatValidatedBytes(bytes, start, end) : undefined;
}

export function parseFloatValidatedBytes(bytes: Uint8Array, start: number, end: number): number | undefined {
  if (start >= end) {return undefined;}
  const first = bytes[start]!;
  const negative = first === 45;
  let i = negative || first === 43 ? start + 1 : start;
  const mantissaStart = i;
  let mantissa = 0;
  let mantissaOverflow = false;
  let dot = -1;
  for (; i < end; i++) {
    const b = bytes[i]!;
    if (b >= 48 && b <= 57) {
      if (!mantissaOverflow) {
        if (mantissa <= 900_719_925_474_099) {mantissa = mantissa * 10 + (b - 48);}
        else {mantissaOverflow = true;}
      }
    } else if (b === 46 && dot < 0) {
      dot = i;
    } else {
      break;
    }
  }
  if (i - mantissaStart <= (dot < 0 ? 0 : 1)) {return undefined;}

  let scale = dot < 0 ? 0 : dot + 1 - i;
  if (i < end) {
    const eb = bytes[i]!;
    if (eb !== 101 && eb !== 69) {return undefined;}
    i++;
    if (i >= end) {return undefined;}
    const signByte = bytes[i]!;
    const minus = signByte === 45;
    if (minus || signByte === 43) {i++;}
    if (i >= end) {return undefined;}
    let exponent = 0;
    for (; i < end; i++) {
      const digit = bytes[i]! - 48;
      if (digit < 0 || digit > 9) {return undefined;}
      if (exponent < 1000) {exponent = exponent * 10 + digit;}
    }
    scale += minus ? -exponent : exponent;
  } else if (dot < 0 && (mantissaOverflow || !Number.isSafeInteger(mantissa))) {
    return undefined;
  }

  // Both operands are exact up through 10^22, so the multiply or divide
  // rounds once, exactly like reading the original decimal literal.
  if (!mantissaOverflow && mantissa <= Number.MAX_SAFE_INTEGER && scale >= -22 && scale <= 22) {
    const num = scale < 0 ? mantissa / POW10_F64[-scale]! : mantissa * POW10_F64[scale]!;
    return negative && num !== 0 ? -num : num;
  }
  const num = Number(ASCII_DECODER.decode(bytes.subarray(start, end)));
  return Number.isFinite(num) ? num || 0 : undefined;
}

export function parseBooleanFromString(str: string, start: number, end: number): boolean | undefined {
  const len = end - start;
  if (len === 4 && str.startsWith("true", start)) {return true;}
  if (len === 5 && str.startsWith("false", start)) {return false;}
  return undefined;
}

export function parseBooleanFromBytes(bytes: Uint8Array, start: number, end: number): boolean | undefined {
  const len = end - start;
  if (
    len === 4 &&
    bytes[start] === 116 &&
    bytes[start + 1] === 114 &&
    bytes[start + 2] === 117 &&
    bytes[start + 3] === 101
  ) {
    return true;
  }
  if (
    len === 5 &&
    bytes[start] === 102 &&
    bytes[start + 1] === 97 &&
    bytes[start + 2] === 108 &&
    bytes[start + 3] === 115 &&
    bytes[start + 4] === 101
  ) {
    return false;
  }
  return undefined;
}

export function castUnquotedString(str: string, start: number, end: number): CSVCell {
  if (start >= end) {return "";}
  const first = str.charCodeAt(start);
  if (first < 128) {
    const lead = CAST_LEAD[first]!;
    if (lead === 1) {
      const num = parseNumberFromString(str, start, end);
      if (num !== undefined) {return num;}
    } else if (lead === 2) {
      const bool = parseBooleanFromString(str, start, end);
      if (bool !== undefined) {return bool;}
    }
  }
  return sliceStr(str, start, end);
}

export function castUnquotedBytes(
  bytes: Uint8Array,
  start: number,
  end: number,
  decodeSlice: (bytes: Uint8Array, start: number, end: number) => string
): CSVCell {
  if (start >= end) {return "";}
  const lead = CAST_LEAD[bytes[start]!]!;
  if (lead === 1) {
    const num = parseNumberFromBytes(bytes, start, end);
    if (num !== undefined) {return num;}
  } else if (lead === 2) {
    const bool = parseBooleanFromBytes(bytes, start, end);
    if (bool !== undefined) {return bool;}
  }
  return decodeSlice(bytes, start, end);
}

export function inferValueKind(val: CSVCell): number {
  if (typeof val === "number") {return COL_NUM;}
  if (typeof val === "boolean") {return COL_BOOL;}
  if (val === "") {return COL_UNKNOWN;}
  return COL_STR;
}

export function mergeColumnKind(prev: number, next: number): number {
  if (next === COL_UNKNOWN) {return prev;}
  if (prev === COL_UNKNOWN) {return next;}
  return prev === next ? prev : COL_MIXED;
}

export type CompiledParseCastFn = (value: string) => unknown;

export function compileParseCasts(
  cast: CSVCastOption,
  deserialize: CSVDeserializeMap
): Array<CompiledParseCastFn> | null {
  if (!Array.isArray(cast)) {return null;}

  const castList = cast as ReadonlyArray<unknown>;
  const compiled = new Array<CompiledParseCastFn>(castList.length);
  for (let i = 0; i < castList.length; i++) {
    const entry = castList[i];
    if (typeof entry === "function") {
      compiled[i] = entry as CompiledParseCastFn;
    } else if (typeof entry === "string") {
      const key = entry.toLowerCase();
      const fn = deserialize[key];
      if (typeof fn !== "function") {
        throw new Error(`Unknown cast type: ${entry}`);
      }
      compiled[i] = fn;
    } else {
      compiled[i] = DEFAULT_DESERIALIZE.string;
    }
  }
  return compiled;
}
