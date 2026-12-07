import { encodeBytes, encodeUTF8 } from "./stringify";
import type { CSVEncodeInput, CSVOptions } from "./types";

export const encodeUTF8String = encodeUTF8;

export function bytes(data: CSVEncodeInput, options?: CSVOptions): Uint8Array {
  return encodeBytes(data, options);
}
