import type { CSVColumnarEncodeInput } from "../stringify";
import type { CSVOptions, CSVStreamInput } from "../types";

export type ClientCSVInput = File | Blob | Uint8Array | string;
export type ClientCSVStreamInput = ClientCSVInput | CSVStreamInput;
export type ClientCSVEncodeRow = ReadonlyArray<unknown> | Record<string, unknown>;
export type ClientCSVEncodeInput =
  | ReadonlyArray<ClientCSVEncodeRow>
  | CSVColumnarEncodeInput
  | Iterable<ClientCSVEncodeRow>
  | AsyncIterable<ClientCSVEncodeRow>;

export interface ClientCSVEncodeProgress {
  completedRows: number;
  totalRows?: number;
  encodedBytes: number;
  ratio?: number;
}

export interface ClientCSVOptions extends CSVOptions {
  worker?: "auto" | boolean | number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  workerUrl?: string | URL;
  onProgress?: (progress: ClientCSVEncodeProgress) => void;
}
