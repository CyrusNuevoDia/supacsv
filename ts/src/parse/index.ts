import {
  detectCellDelimiter,
  detectCellDelimiterBytes,
  detectLineDelimiter,
  detectLineDelimiterBytes,
} from "./detect";
import { skipRowsString as skipRowsWithWASM } from "./bytes";
import { skipRowsString } from "./skip";
import { parseByteInput, parseStringInput } from "./whole";
import type {
  CSVColumnData,
  CSVColumnarResult,
  CSVOptions,
  CSVParseInput,
} from "../types";

export function detectNewline(input: CSVParseInput): string {
  return typeof input === "string"
    ? detectLineDelimiter(input)
    : detectLineDelimiterBytes(input);
}

export function detectDelimiter(input: CSVParseInput, newline?: string): string {
  if (typeof input === "string") {
    return detectCellDelimiter(input, newline ?? detectLineDelimiter(input));
  }
  return detectCellDelimiterBytes(input, newline ?? detectLineDelimiterBytes(input));
}

export function parseString(
  data: string,
  options: CSVOptions & { header?: true | ReadonlyArray<string>; layout: "columns" }
): CSVColumnarResult;
export function parseString(
  data: string,
  options: CSVOptions & { header: false; layout: "columns" }
): Array<CSVColumnData>;
/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export function parseString<T = Array<any>>(
  data: string,
  options: CSVOptions & { header: false }
): Array<T>;
export function parseString<T = Record<string, any>>(
  data: string,
  options?: CSVOptions
): Array<T>;
/* oxlint-enable typescript/no-explicit-any */
export function parseString(data: string, options?: CSVOptions): unknown {
  return parseStringInput(data, options, skipRowsString);
}

export function parseBytes(
  data: Uint8Array,
  options: CSVOptions & { header?: true | ReadonlyArray<string>; layout: "columns" }
): CSVColumnarResult;
export function parseBytes(
  data: Uint8Array,
  options: CSVOptions & { header: false; layout: "columns" }
): Array<CSVColumnData>;
/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export function parseBytes<T = Array<any>>(
  data: Uint8Array,
  options: CSVOptions & { header: false }
): Array<T>;
export function parseBytes<T = Record<string, any>>(
  data: Uint8Array,
  options?: CSVOptions
): Array<T>;
/* oxlint-enable typescript/no-explicit-any */
export function parseBytes(data: Uint8Array, options?: CSVOptions): unknown {
  return parseByteInput(data, options);
}

export function parse(
  data: CSVParseInput,
  options: CSVOptions & { header?: true | ReadonlyArray<string>; layout: "columns" }
): CSVColumnarResult;
export function parse(
  data: CSVParseInput,
  options: CSVOptions & { header: false; layout: "columns" }
): Array<CSVColumnData>;
/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export function parse<T = Array<any>>(
  data: CSVParseInput,
  options: CSVOptions & { header: false }
): Array<T>;
export function parse<T = Record<string, any>>(
  data: CSVParseInput,
  options?: CSVOptions
): Array<T>;
/* oxlint-enable typescript/no-explicit-any */
export function parse(data: CSVParseInput, options?: CSVOptions): unknown {
  if (typeof data === "string") {return parseStringInput(data, options, skipRowsWithWASM);}
  if (data instanceof Uint8Array) {return parseBytes(data, options);}
  throw new Error("Incompatible format!");
}
