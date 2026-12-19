import type {
  CSVColumnData,
  CSVColumnarResult,
  CSVOptions,
  CSVParseInput,
  CSVRowCallback,
  ResolvedParseOptions,
} from "../types";
import { emptyColumnarResult } from "./analytics";
import { parseBytes, skipRowsBytes, stripBOMBytes } from "./bytes";
import { DEFAULT_DESERIALIZE } from "./cast";
import {
  detectCellDelimiter,
  detectCellDelimiterBytes,
  detectLineDelimiter,
  detectLineDelimiterBytes,
} from "./detect";
import type { skipRowsString } from "./skip";
import { parseString, parseStringRows } from "./string";

const LIMIT_SENTINEL = /*#__PURE__*/ new Error("limit");

function emptyResult(options: CSVOptions): unknown {
  return options.layout === "columns"
    ? emptyColumnarResult(options.header, options.columns)
    : [];
}

function sliceColumn(column: CSVColumnData, limit: number): CSVColumnData {
  return column instanceof Float64Array ? column.subarray(0, limit) : column.slice(0, limit);
}

function parseWhole<Input extends CSVParseInput>(
  data: Input,
  options: CSVOptions,
  lineDelimiter: string,
  cellDelimiter: string,
  engine: (
    data: Input,
    options: ResolvedParseOptions,
    deserialize: typeof DEFAULT_DESERIALIZE,
    callback?: CSVRowCallback
  ) => unknown,
  callback?: CSVRowCallback
): Array<unknown> | CSVColumnarResult | Array<CSVColumnData> | undefined {
  const resolved = {
    header: options.header ?? true,
    cast: options.cast ?? true,
    lineDelimiter,
    cellDelimiter,
    columns: options.columns,
    layout: options.layout,
  };
  if (options.limit === undefined) {
    return engine(data, resolved, DEFAULT_DESERIALIZE, callback) as
      | Array<unknown>
      | CSVColumnarResult
      | Array<CSVColumnData>
      | undefined;
  }

  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0) {
    return emptyResult(options) as Array<unknown> | CSVColumnarResult | Array<CSVColumnData>;
  }

  if (resolved.layout === "columns" && !callback) {
    // Later rows determine column types even when the caller requests a shorter view.
    const columns = engine(data, resolved, DEFAULT_DESERIALIZE) as CSVColumnarResult | Array<CSVColumnData>;
    if (Array.isArray(columns)) {return columns.map(column => sliceColumn(column, limit));}
    // The collector has already defined __proto__ as an own data property.
    for (const name of Object.keys(columns)) {
      columns[name] = sliceColumn(columns[name]!, limit);
    }
    return columns;
  }

  const rows: Array<unknown> = [];
  let count = 0;
  try {
    engine(data, resolved, DEFAULT_DESERIALIZE, (row, index) => {
      if (callback) {callback(row, index);}
      else {rows.push(row);}
      if (++count >= limit) {throw LIMIT_SENTINEL;}
    });
  } catch (error) {
    if (error !== LIMIT_SENTINEL) {throw error;}
  }
  return rows;
}

export function parseStringInput(
  data: string,
  options: CSVOptions = {},
  skipRows: typeof skipRowsString
): unknown {
  const skip = Math.floor(options.skip ?? 0);
  if (data.charCodeAt(0) === 0xfe_ff) {data = data.slice(1);}
  if (skip > 0) {
    const { offset, remaining } = skipRows(data, skip, false, false, options.newline, options.delimiter);
    if (remaining > 0 || offset === data.length) {return emptyResult(options);}
    data = data.slice(offset);
  }
  const newline = options.newline || detectLineDelimiter(data, options.delimiter, 0);
  const delimiter = options.delimiter || detectCellDelimiter(data, newline, 0);
  const engine = options.limit !== undefined && options.layout !== "columns" ? parseStringRows : parseString;
  return parseWhole(data, options, newline, delimiter, engine);
}

function readByteRows(
  data: Uint8Array, options: ResolvedParseOptions, deserialize: typeof DEFAULT_DESERIALIZE,
  callback?: CSVRowCallback
): unknown {
  return parseBytes(data, options, deserialize, callback, true);
}

export function parseByteInput(data: Uint8Array, options: CSVOptions = {}, callback?: CSVRowCallback): unknown {
  const skip = Math.floor(options.skip ?? 0);
  data = stripBOMBytes(data);
  if (skip > 0) {
    const { offset, remaining } = skipRowsBytes(data, skip, false, false, options.newline, options.delimiter);
    if (remaining > 0 || offset === data.length) {return emptyResult(options);}
    data = data.subarray(offset);
  }
  const newline = options.newline || detectLineDelimiterBytes(data, options.delimiter, 0);
  const delimiter = options.delimiter || detectCellDelimiterBytes(data, newline, 0);
  const readRows = callback || (options.limit !== undefined && options.layout !== "columns");
  return parseWhole(data, options, newline, delimiter, readRows ? readByteRows : parseBytes, callback);
}

export function parseByteRows<T>(data: Uint8Array, options: CSVOptions, callback: CSVRowCallback<T>): void {
  parseByteInput(data, options, callback as CSVRowCallback);
}
