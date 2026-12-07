export type CSVCell = string | number | boolean;
export type CSVRow = Array<CSVCell>;
export type CSVObjectRow<T = Record<string, CSVCell>> = T;

export type CSVParseInput = string | Uint8Array;
export type CSVSyncStreamInput =
  | string
  | Uint8Array
  | Iterable<Uint8Array | string>;
export type CSVAsyncStreamInput =
  | ReadableStream<Uint8Array | string>
  | AsyncIterable<Uint8Array | string>;
export type CSVStreamInput = CSVSyncStreamInput | CSVAsyncStreamInput;

export type CSVEncodeRow = ReadonlyArray<unknown> | Record<string, unknown>;
export type CSVEncodeInput =
  | ReadonlyArray<CSVEncodeRow>
  | Record<string, Float64Array | ReadonlyArray<unknown>>;
export type CSVSyncStreamEncodeInput =
  | CSVEncodeInput
  | Iterable<CSVEncodeRow>;
export type CSVAsyncStreamEncodeInput = AsyncIterable<CSVEncodeRow>;
export type CSVStreamEncodeInput = CSVSyncStreamEncodeInput | CSVAsyncStreamEncodeInput;

export type CSVParseCastName =
  | "String"
  | "Number"
  | "Boolean"
  | "string"
  | "number"
  | "boolean";

export type CSVEncodeCastName =
  | "Array"
  | "Object"
  | "String"
  | "Null"
  | "Primitive"
  | "array"
  | "object"
  | "string"
  | "null"
  | "primitive";

export type CSVCustomParseCast = (value: string) => unknown;
export type CSVCustomEncodeCast = (this: CSVSerializeMap, value: unknown) => unknown;

export type CSVCastOption =
  | boolean
  | ReadonlyArray<CSVParseCastName | CSVEncodeCastName | CSVCustomParseCast | CSVCustomEncodeCast>;

export type CSVColumnData = Float64Array | Array<string> | Array<boolean> | Array<unknown>;
export type CSVColumnarResult = Record<string, CSVColumnData>;

export interface CSVOptions {
  header?: boolean | ReadonlyArray<string>;
  cast?: CSVCastOption;
  delimiter?: string;
  newline?: string;
  columns?: ReadonlyArray<string>;
  layout?: "rows" | "columns";
  skip?: number;
  limit?: number;
}

export interface CSVDeserializeMap {
  string: (value: string) => unknown;
  number: (value: string) => unknown;
  boolean: (value: string) => unknown;
  [key: string]: ((value: string) => unknown) | undefined;
}

export interface CSVSerializeMap {
  object: (value: Record<string, unknown>) => Array<unknown>;
  array: (value: ReadonlyArray<unknown>) => Array<unknown>;
  string: (value: unknown) => string;
  null: (value: unknown) => string;
  primitive: (value: unknown) => unknown;
  [key: string]: ((value: never) => unknown) | undefined;
}

export interface ResolvedParseOptions {
  header: boolean | ReadonlyArray<string>;
  cast: CSVCastOption;
  lineDelimiter: string;
  cellDelimiter: string;
  columns?: ReadonlyArray<string>;
  layout?: "rows" | "columns";
  skip?: number;
  limit?: number;
}

export interface ResolvedEncodeOptions {
  header: boolean | ReadonlyArray<string>;
  cast: CSVCastOption;
  lineDelimiter: string;
  cellDelimiter: string;
}

export type CSVRowCallback<T = unknown> = (record: T, index: number) => void;
