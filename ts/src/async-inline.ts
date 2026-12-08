import { bytes as syncBytes } from "./bytes";
import { detectDelimiter, detectNewline, parse as syncParse } from "./parse/index";
import { stringify as syncStringify } from "./stringify";
import type {
  CSVColumnarResult,
  CSVColumnData,
  CSVEncodeInput,
  CSVOptions,
  CSVParseInput,
} from "./types";

export { detectDelimiter, detectNewline };
export * as stream from "./stream";
export * from "./types";

export function parse(
  data: CSVParseInput,
  options: CSVOptions & { header?: true | ReadonlyArray<string>; layout: "columns" }
): Promise<CSVColumnarResult>;
export function parse(
  data: CSVParseInput,
  options: CSVOptions & { header: false; layout: "columns" }
): Promise<Array<CSVColumnData>>;
/* oxlint-disable typescript/no-explicit-any -- preserve v1.0 public generic defaults */
export function parse<T = Array<any>>(
  data: CSVParseInput,
  options: CSVOptions & { header: false }
): Promise<Array<T>>;
export function parse<T = Record<string, any>>(
  data: CSVParseInput,
  options?: CSVOptions
): Promise<Array<T>>;
/* oxlint-enable typescript/no-explicit-any */
export async function parse(data: CSVParseInput, options?: CSVOptions): Promise<unknown> {
  return syncParse(data, options);
}

export async function stringify(data: CSVEncodeInput, options?: CSVOptions): Promise<string> {
  return syncStringify(data, options);
}

export async function bytes(data: CSVEncodeInput, options?: CSVOptions): Promise<Uint8Array> {
  return syncBytes(data, options);
}

export async function terminatePool(): Promise<void> {
  // No worker pool in inline / workerd runtimes.
}
