import { emptyColumnarResult } from "../parse/analytics";
import { skipRowsBytes } from "../parse/bytes";
import { detectCellDelimiterBytes, detectLineDelimiterBytes } from "../parse/detect";
import { parse as coreParse } from "../parse/index";
import type { CSVColumnData, CSVOptions } from "../types";
import { getWebGPUContext } from "./device";
import type { WebGPUContext } from "./device";
import {
  GPU_MAP_READ,
  GPU_USAGE_COPY_DST,
  GPU_USAGE_COPY_SRC,
  GPU_USAGE_MAP_READ,
  GPU_USAGE_STORAGE,
  GPU_USAGE_UNIFORM,
  WebGPUParseError,
} from "./gpu-types";
import type {
  WebGPUBufferLike,
  WebGPUColumnBuffer,
  WebGPUCPUColumnarResult,
  WebGPUCSVInput,
  WebGPUParseOptions,
  WebGPUPrecision,
  WebGPUResidentColumnarResult,
  WebGPURowScanOptions,
  WebGPURowScanResult,
} from "./gpu-types";

const DEFAULT_MIN_GPU_BYTES = 256 * 1024;
const BLOCK_BYTES = 4096;
const WORKGROUP_SIZE = 256;
const utf8Encoder = /*#__PURE__*/ new TextEncoder();
const utf8Decoder = /*#__PURE__*/ new TextDecoder();

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {return;}
  if (signal.reason instanceof Error) {throw signal.reason;}
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  throw err;
}

async function toBytes(input: WebGPUCSVInput, signal?: AbortSignal): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (input instanceof Uint8Array) {return input;}
  if (input instanceof ArrayBuffer) {return new Uint8Array(input);}
  if (typeof input === "string") {return utf8Encoder.encode(input);}
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    const ab = await input.arrayBuffer();
    throwIfAborted(signal);
    return new Uint8Array(ab);
  }
  throw new TypeError("Unsupported input type for supacsv/webgpu. Expected Uint8Array, ArrayBuffer, Blob, or string.");
}

function stripUTF8BOM(bytes: Uint8Array): Uint8Array {
  return bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? bytes.subarray(3)
    : bytes;
}

function isSupportedNewline(nl: string): boolean {
  return nl === "\n" || nl === "\r\n" || nl === "\r";
}

function resolveLineByte(nl: string): number {
  return nl === "\r" ? 13 : 10;
}

const SKIP_COL = 0xff_ff_ff_ff;

function splatByte(b: number): number {
  return ((b & 0xff) * 0x01_01_01_01) >>> 0;
}

interface Dispatch2D {
  x: number;
  y: number;
  stride: number;
}

function computeDispatch2D(totalWorkgroups: number, maxDim: number): Dispatch2D {
  const cap = Math.max(1, Math.min(maxDim, 65_535));
  if (totalWorkgroups <= cap) {
    return { x: totalWorkgroups, y: 1, stride: totalWorkgroups };
  }
  return { x: cap, y: Math.ceil(totalWorkgroups / cap), stride: cap };
}

interface UploadedBytes {
  buffer: WebGPUBufferLike;
  paddedLength: number;
}

/**
 * Uploads `bytes` into a 4-byte-padded GPU buffer without allocating a full-file copy on CPU.
 */
function uploadBytesAligned(
  ctx: WebGPUContext,
  bytes: Uint8Array
): UploadedBytes {
  const len = bytes.byteLength;
  const alignedLen = len & ~3;
  const rem = len & 3;
  const paddedLength = Math.max(4, rem === 0 ? len : alignedLen + 4);
  const buffer = ctx.device.createBuffer({
    size: paddedLength,
    usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
  });

  if (alignedLen > 0) {
    ctx.device.queue.writeBuffer(
      buffer,
      0,
      bytes.buffer,
      bytes.byteOffset,
      alignedLen
    );
  }
  if (rem > 0) {
    const tail = new Uint8Array(4);
    for (let i = 0; i < rem; i++) {
      tail[i] = bytes[alignedLen + i]!;
    }
    ctx.device.queue.writeBuffer(buffer, alignedLen, tail);
  }

  return { buffer, paddedLength };
}

function cpuScanRowOffsets(bytes: Uint8Array, nlByte: number): Uint32Array {
  const len = bytes.byteLength;
  if (len === 0) {return new Uint32Array([0]);}
  const offsets: Array<number> = [0];
  let inQuotes = false;
  for (let i = 0; i < len; i++) {
    const b = bytes[i]!;
    if (b === 34) {
      inQuotes = !inQuotes;
    } else if (b === nlByte && !inQuotes) {
      offsets.push(i + 1);
    }
  }
  if ((offsets.at(-1) ?? 0) < len) {
    offsets.push(len);
  }
  return Uint32Array.from(offsets);
}

interface GPUScanOutput {
  rowOffsetsBuf: WebGPUBufferLike;
  totalRows: number;
  hasTrailingLine: boolean;
}

/**
 * Runs the 3-pass RFC 4180 quote-aware structural row scanner on GPU.
 * Returns a GPU storage buffer containing `rowOffsets[0..totalRows]`.
 */
async function runGPURowScan(
  ctx: WebGPUContext,
  csvBuf: WebGPUBufferLike,
  byteLen: number,
  nlByte: number,
  lastByte: number,
  signal?: AbortSignal
): Promise<GPUScanOutput> {
  const { device } = ctx;
  const numBlocks = Math.max(1, Math.ceil(byteLen / BLOCK_BYTES));
  const dispatch = computeDispatch2D(numBlocks, device.limits.maxComputeWorkgroupsPerDimension);

  const paramsBuf = device.createBuffer({
    size: 16,
    usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
  });
  device.queue.writeBuffer(
    paramsBuf,
    0,
    new Uint32Array([byteLen, numBlocks, splatByte(nlByte), dispatch.stride])
  );

  const blockInfoBuf = device.createBuffer({
    size: numBlocks * 16,
    usage: GPU_USAGE_STORAGE,
  });
  const blockResBuf = device.createBuffer({
    size: (numBlocks + 1) * 8,
    usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
  });
  const countReadBuf = device.createBuffer({
    size: 8,
    usage: GPU_USAGE_COPY_DST | GPU_USAGE_MAP_READ,
  });

  try {
    const bg1 = device.createBindGroup({
      layout: ctx.pipeScanBlocks.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: { buffer: csvBuf } },
        { binding: 2, resource: { buffer: blockInfoBuf } },
      ],
    });
    const bg2 = device.createBindGroup({
      layout: ctx.pipeResolveBlocks.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 2, resource: { buffer: blockInfoBuf } },
        { binding: 3, resource: { buffer: blockResBuf } },
      ],
    });

    const enc1 = device.createCommandEncoder();
    const p1 = enc1.beginComputePass();
    p1.setPipeline(ctx.pipeScanBlocks);
    p1.setBindGroup(0, bg1);
    p1.dispatchWorkgroups(dispatch.x, dispatch.y);
    p1.end();

    const p2 = enc1.beginComputePass();
    p2.setPipeline(ctx.pipeResolveBlocks);
    p2.setBindGroup(0, bg2);
    p2.dispatchWorkgroups(1);
    p2.end();

    enc1.copyBufferToBuffer(blockResBuf, numBlocks * 8, countReadBuf, 0, 8);
    device.queue.submit([enc1.finish()]);

    await countReadBuf.mapAsync(GPU_MAP_READ);
    const summary = new Uint32Array(countReadBuf.getMappedRange(0, 8).slice(0));
    countReadBuf.unmap();
    throwIfAborted(signal);

    const totalNewlines = summary[1]!;
    const hasTrailingLine = byteLen > 0 && lastByte !== nlByte;
    const totalRows = totalNewlines + (hasTrailingLine ? 1 : 0);

    const rowOffsetsBuf = device.createBuffer({
      size: Math.max(16, (totalRows + 2) * 4),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC | GPU_USAGE_COPY_DST,
    });

    const bg3 = device.createBindGroup({
      layout: ctx.pipeScatterOffsets.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: { buffer: csvBuf } },
        { binding: 3, resource: { buffer: blockResBuf } },
        { binding: 4, resource: { buffer: rowOffsetsBuf } },
      ],
    });

    const enc2 = device.createCommandEncoder();
    const p3 = enc2.beginComputePass();
    p3.setPipeline(ctx.pipeScatterOffsets);
    p3.setBindGroup(0, bg3);
    p3.dispatchWorkgroups(dispatch.x, dispatch.y);
    p3.end();
    device.queue.submit([enc2.finish()]);

    if (hasTrailingLine) {
      device.queue.writeBuffer(rowOffsetsBuf, totalRows * 4, new Uint32Array([byteLen]));
    }

    return { rowOffsetsBuf, totalRows, hasTrailingLine };
  } finally {
    paramsBuf.destroy();
    blockInfoBuf.destroy();
    blockResBuf.destroy();
    countReadBuf.destroy();
  }
}

/**
 * Finds RFC 4180 quote-aware row byte offsets using WebGPU compute shaders.
 * Handles escaped quotes (`""`), quoted delimiters, and multiline quoted fields across tile boundaries.
 */
export async function scanRows(
  input: WebGPUCSVInput,
  options: WebGPURowScanOptions = {}
): Promise<WebGPURowScanResult> {
  const fallback = options.fallback ?? true;
  const raw = stripUTF8BOM(await toBytes(input, options.signal));
  const nl = options.newline ?? detectLineDelimiterBytes(raw);

  if (!isSupportedNewline(nl)) {
    if (!fallback) {
      throw new WebGPUParseError("UNSUPPORTED_OPTIONS", `Unsupported newline for WebGPU scan: ${JSON.stringify(nl)}`);
    }
    return { rowCount: 0, rowOffsets: new Uint32Array([0]), backend: "cpu" };
  }

  const nlByte = resolveLineByte(nl);
  if (raw.byteLength === 0) {
    return { rowCount: 0, rowOffsets: new Uint32Array([0]), backend: "cpu" };
  }

  const ctx = await getWebGPUContext(options.device);
  if (!ctx) {
    if (!fallback) {
      throw new WebGPUParseError("UNAVAILABLE", "WebGPU is not available in this environment.");
    }
    const offsets = cpuScanRowOffsets(raw, nlByte);
    return { rowCount: Math.max(0, offsets.length - 1), rowOffsets: offsets, backend: "cpu" };
  }

  const maxBinding = Math.min(ctx.device.limits.maxStorageBufferBindingSize, ctx.device.limits.maxBufferSize);
  if (raw.byteLength + 4 > maxBinding) {
    if (!fallback) {
      throw new WebGPUParseError(
        "BUFFER_TOO_LARGE",
        `Input size (${raw.byteLength} bytes) exceeds WebGPU maxStorageBufferBindingSize (${maxBinding} bytes).`
      );
    }
    const offsets = cpuScanRowOffsets(raw, nlByte);
    return { rowCount: Math.max(0, offsets.length - 1), rowOffsets: offsets, backend: "cpu" };
  }

  const { buffer: csvBuf } = uploadBytesAligned(ctx, raw);
  let rowOffsetsBuf: WebGPUBufferLike | null = null;
  let readBuf: WebGPUBufferLike | null = null;
  try {
    const scan = await runGPURowScan(
      ctx,
      csvBuf,
      raw.byteLength,
      nlByte,
      raw[raw.byteLength - 1]!,
      options.signal
    );
    rowOffsetsBuf = scan.rowOffsetsBuf;

    const readBytes = (scan.totalRows + 1) * 4;
    readBuf = ctx.device.createBuffer({
      size: readBytes,
      usage: GPU_USAGE_COPY_DST | GPU_USAGE_MAP_READ,
    });
    const enc = ctx.device.createCommandEncoder();
    enc.copyBufferToBuffer(rowOffsetsBuf, 0, readBuf, 0, readBytes);
    ctx.device.queue.submit([enc.finish()]);

    await readBuf.mapAsync(GPU_MAP_READ);
    const out = new Uint32Array(readBuf.getMappedRange(0, readBytes).slice(0));
    readBuf.unmap();
    throwIfAborted(options.signal);

    return { rowCount: scan.totalRows, rowOffsets: out, backend: "webgpu" };
  } finally {
    csvBuf.destroy();
    rowOffsetsBuf?.destroy();
    readBuf?.destroy();
  }
}

interface FirstLineInfo {
  headers: Array<string>;
  leadingBlankBytes: number;
  headerEndOffset: number;
}

/**
 * Parses just the first non-blank line on CPU to extract column headers and detect
 * leading blank lines without scanning the whole file.
 */
function parseFirstLineHeaders(
  bytes: Uint8Array,
  delim: string,
  nl: string
): FirstLineInfo {
  const len = bytes.byteLength;
  const nlByte = resolveLineByte(nl);
  let start = 0;

  // Skip leading bare blank lines (ADR-008)
  while (start < len) {
    const b = bytes[start]!;
    if (b === 10 || b === 13) {
      start++;
      continue;
    }
    break;
  }
  if (start >= len) {
    return { headers: [], leadingBlankBytes: len, headerEndOffset: len };
  }

  let inQuotes = false;
  let end = start;
  for (; end < len; end++) {
    const b = bytes[end]!;
    if (b === 34) {
      inQuotes = !inQuotes;
    } else if (b === nlByte && !inQuotes) {
      break;
    }
  }

  const lineEnd = end > start && nlByte === 10 && bytes[end - 1] === 13 ? end - 1 : end;
  const lineText = utf8Decoder.decode(bytes.subarray(start, lineEnd));
  const parsed = coreParse<Array<string>>(lineText, {
    header: false,
    cast: false,
    delimiter: delim,
    newline: nl,
  });
  const headers = parsed[0] ?? [];
  const headerEndOffset = end < len ? end + 1 : len;
  return { headers, leadingBlankBytes: start, headerEndOffset };
}

function buildCPUCoreOptions(options: WebGPUParseOptions, delim: string, nl: string): CSVOptions {
  return {
    header: options.header ?? true,
    cast: true,
    delimiter: delim,
    newline: nl,
    columns: options.columns,
    layout: "columns",
    skip: options.skip,
    limit: options.limit,
  };
}

function runCPUFallback(
  bytes: Uint8Array,
  options: WebGPUParseOptions,
  delim: string,
  nl: string
): WebGPUCPUColumnarResult {
  const res = coreParse(bytes, buildCPUCoreOptions(options, delim, nl));
  if (Array.isArray(res)) {
    const obj: WebGPUCPUColumnarResult = {};
    for (let i = 0; i < res.length; i++) {
      obj[String(i)] = res[i] as CSVColumnData;
    }
    return obj;
  }
  return res;
}

interface ColumnMapping {
  outNames: Array<string>;
  colMap: Uint32Array;
  missingNames: Array<string>;
}

function buildColumnMapping(
  sourceHeaders: ReadonlyArray<string>,
  requestedColumns?: ReadonlyArray<string>
): ColumnMapping {
  const numSrc = sourceHeaders.length;
  const colMap = new Uint32Array(Math.max(1, numSrc));
  colMap.fill(SKIP_COL);

  if (!requestedColumns) {
    const outNames = sourceHeaders.slice();
    for (let i = 0; i < numSrc; i++) {colMap[i] = i;}
    return { outNames, colMap, missingNames: [] };
  }

  const headerToSrc = new Map<string, number>();
  for (let i = 0; i < numSrc; i++) {
    headerToSrc.set(sourceHeaders[i]!, i);
  }

  const outNames: Array<string> = [];
  const missingNames: Array<string> = [];
  for (const name of requestedColumns) {
    const srcIdx = headerToSrc.get(name);
    if (srcIdx !== undefined && colMap[srcIdx] === SKIP_COL) {
      colMap[srcIdx] = outNames.length;
      outNames.push(name);
    } else if (srcIdx === undefined) {
      missingNames.push(name);
    }
  }
  return { outNames, colMap, missingNames };
}

/**
 * Parses CSV numeric columns on the GPU via portable WebGPU WGSL shaders.
 *
 * - Default (`output: "cpu"`, `precision: "f64"`): returns bit-exact IEEE-754 `Float64Array`
 *   columns using pure 32-bit Eisel-Lemire in WGSL, transparently falling back to `supacsv`
 *   CPU for any non-numeric columns or when WebGPU is unavailable.
 * - `output: "gpu"`: keeps parsed numeric columns inside a contiguous GPU storage buffer
 *   with zero CPU readback for direct binding in WebGPU compute/render shaders or ML pipelines.
 */
export async function parseColumns(
  input: WebGPUCSVInput,
  options: WebGPUParseOptions & { output: "gpu" }
): Promise<WebGPUResidentColumnarResult>;
export async function parseColumns(
  input: WebGPUCSVInput,
  options?: WebGPUParseOptions & { output?: "cpu" }
): Promise<WebGPUCPUColumnarResult>;
export async function parseColumns(
  input: WebGPUCSVInput,
  options: WebGPUParseOptions = {}
): Promise<WebGPUCPUColumnarResult | WebGPUResidentColumnarResult> {
  const outputMode = options.output ?? "cpu";
  const precision: WebGPUPrecision = options.precision ?? "f64";
  const fallback = outputMode === "gpu" ? false : (options.fallback ?? true);
  const minBytes = options.minBytes ?? DEFAULT_MIN_GPU_BYTES;

  const raw = stripUTF8BOM(await toBytes(input, options.signal));
  const nl = options.newline ?? detectLineDelimiterBytes(raw);
  const delim = options.delimiter ?? detectCellDelimiterBytes(raw, nl);

  const canUseGPUOptions =
    isSupportedNewline(nl) &&
    delim.length === 1 &&
    delim.charCodeAt(0) < 128 &&
    delim.charCodeAt(0) !== 34;

  if (!canUseGPUOptions) {
    if (!fallback) {
      throw new WebGPUParseError(
        "UNSUPPORTED_OPTIONS",
        `WebGPU parser requires single-byte ASCII delimiter and standard newline (got delimiter=${JSON.stringify(delim)}, newline=${JSON.stringify(nl)}).`
      );
    }
    return runCPUFallback(raw, options, delim, nl);
  }

  // Empty input
  if (raw.byteLength === 0) {
    if (outputMode === "gpu") {
      const ctx = await getWebGPUContext(options.device);
      if (!ctx) {
        throw new WebGPUParseError("UNAVAILABLE", "WebGPU is not available in this environment.");
      }
      const emptyBuf = ctx.device.createBuffer({
        size: 16,
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
      });
      return {
        columns: {},
        names: [],
        buffer: emptyBuf,
        rowCount: 0,
        precision,
        dispose() {emptyBuf.destroy();},
      };
    }
    return emptyColumnarResult(options.header ?? true, options.columns) as WebGPUCPUColumnarResult;
  }

  // Below threshold: avoid GPU upload/readback overhead when fallback is allowed
  if (fallback && raw.byteLength < minBytes) {
    return runCPUFallback(raw, options, delim, nl);
  }

  const ctx = await getWebGPUContext(options.device);
  if (!ctx) {
    if (!fallback) {
      throw new WebGPUParseError("UNAVAILABLE", "WebGPU is not available in this environment.");
    }
    return runCPUFallback(raw, options, delim, nl);
  }

  // Apply quote-aware physical row skip before header & GPU upload (matches supacsv skip semantics)
  const skip = Math.max(0, options.skip ?? 0);
  let afterSkip = raw;
  if (skip > 0) {
    const skipped = skipRowsBytes(raw, skip, false, false, nl);
    afterSkip = skipped.remaining > 0 ? raw.subarray(raw.byteLength) : raw.subarray(skipped.offset);
  }

  // Trim leading bare blank lines before uploading so row 0 is always the first record
  const firstLine = parseFirstLineHeaders(afterSkip, delim, nl);
  const trimmed = firstLine.leadingBlankBytes > 0 ? afterSkip.subarray(firstLine.leadingBlankBytes) : afterSkip;
  if (trimmed.byteLength === 0) {
    if (outputMode === "gpu") {
      const emptyBuf = ctx.device.createBuffer({
        size: 16,
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
      });
      return {
        columns: {},
        names: [],
        buffer: emptyBuf,
        rowCount: 0,
        precision,
        dispose() {emptyBuf.destroy();},
      };
    }
    return emptyColumnarResult(options.header ?? true, options.columns) as WebGPUCPUColumnarResult;
  }

  const headerOpt = options.header ?? true;
  let sourceHeaders: Array<string>;
  let headerRowCount: number;
  if (headerOpt === true) {
    sourceHeaders = firstLine.headers;
    headerRowCount = 1;
  } else if (headerOpt === false) {
    sourceHeaders = firstLine.headers.map((_, idx) => String(idx));
    headerRowCount = 0;
  } else {
    sourceHeaders = [...headerOpt];
    headerRowCount = 0;
  }

  if (sourceHeaders.length === 0) {
    if (!fallback) {
      throw new WebGPUParseError("UNSUPPORTED_OPTIONS", "No columns detected in CSV input.");
    }
    return runCPUFallback(raw, options, delim, nl);
  }

  const { outNames, colMap, missingNames } = buildColumnMapping(sourceHeaders, options.columns);
  if (outNames.length === 0 || (missingNames.length > 0 && outputMode === "gpu")) {
    if (!fallback) {
      throw new WebGPUParseError(
        "UNSUPPORTED_OPTIONS",
        `Requested columns not found in header: ${missingNames.join(", ")}`
      );
    }
    return runCPUFallback(raw, options, delim, nl);
  }

  const maxBinding = Math.min(ctx.device.limits.maxStorageBufferBindingSize, ctx.device.limits.maxBufferSize);
  if (trimmed.byteLength + 4 > maxBinding) {
    if (!fallback) {
      throw new WebGPUParseError(
        "BUFFER_TOO_LARGE",
        `Input size (${trimmed.byteLength} bytes) exceeds WebGPU maxStorageBufferBindingSize (${maxBinding} bytes).`
      );
    }
    return runCPUFallback(raw, options, delim, nl);
  }

  const nlByte = resolveLineByte(nl);
  const delimByte = delim.charCodeAt(0);
  const elemBytes = precision === "f64" ? 8 : 4;

  const { buffer: csvBuf } = uploadBytesAligned(ctx, trimmed);
  let rowOffsetsBuf: WebGPUBufferLike | null = null;
  let parseParamsBuf: WebGPUBufferLike | null = null;
  let colMapBuf: WebGPUBufferLike | null = null;
  let invalidBuf: WebGPUBufferLike | null = null;
  let invalidReadBuf: WebGPUBufferLike | null = null;
  let outBuf: WebGPUBufferLike | null = null;
  let outReadBuf: WebGPUBufferLike | null = null;
  let keepOutBuf = false;

  try {
    const scan = await runGPURowScan(
      ctx,
      csvBuf,
      trimmed.byteLength,
      nlByte,
      trimmed[trimmed.byteLength - 1]!,
      options.signal
    );
    rowOffsetsBuf = scan.rowOffsetsBuf;

    const availableRows = Math.max(0, scan.totalRows - headerRowCount);
    const numRows = options.limit !== undefined
      ? Math.max(0, Math.min(availableRows, options.limit))
      : availableRows;
    const firstRowIdx = headerRowCount;

    if (numRows === 0) {
      if (outputMode === "gpu") {
        const emptyBuf = ctx.device.createBuffer({
          size: 16,
          usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
        });
        const columns: Record<string, WebGPUColumnBuffer> = {};
        for (const name of outNames) {
          columns[name] = { buffer: emptyBuf, byteOffset: 0, byteLength: 0, length: 0, precision };
        }
        return {
          columns,
          names: outNames,
          buffer: emptyBuf,
          rowCount: 0,
          precision,
          dispose() {emptyBuf.destroy();},
        };
      }
      const empty: WebGPUCPUColumnarResult = {};
      for (const name of outNames) {
        empty[name] = precision === "f64" ? new Float64Array(0) : new Float32Array(0);
      }
      return empty;
    }

    const outBytes = numRows * outNames.length * elemBytes;
    if (outBytes > maxBinding) {
      if (!fallback) {
        throw new WebGPUParseError(
          "BUFFER_TOO_LARGE",
          `Output size (${outBytes} bytes) exceeds WebGPU maxStorageBufferBindingSize (${maxBinding} bytes).`
        );
      }
      return runCPUFallback(raw, options, delim, nl);
    }

    const numOut = outNames.length;
    const totalParseWGs = Math.ceil(numRows / WORKGROUP_SIZE);
    const parseDispatch = computeDispatch2D(totalParseWGs, ctx.device.limits.maxComputeWorkgroupsPerDimension);

    parseParamsBuf = ctx.device.createBuffer({
      size: 32,
      usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
    });
    ctx.device.queue.writeBuffer(
      parseParamsBuf,
      0,
      new Uint32Array([
        numRows,
        firstRowIdx,
        sourceHeaders.length,
        numOut,
        delimByte,
        nlByte,
        parseDispatch.stride,
        0,
      ])
    );

    colMapBuf = ctx.device.createBuffer({
      size: colMap.byteLength,
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    ctx.device.queue.writeBuffer(colMapBuf, 0, colMap);

    const invalidLen = numOut + 1;
    invalidBuf = ctx.device.createBuffer({
      size: invalidLen * 4,
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC | GPU_USAGE_COPY_DST,
    });
    ctx.device.queue.writeBuffer(invalidBuf, 0, new Uint32Array(invalidLen));

    invalidReadBuf = ctx.device.createBuffer({
      size: invalidLen * 4,
      usage: GPU_USAGE_COPY_DST | GPU_USAGE_MAP_READ,
    });

    outBuf = ctx.device.createBuffer({
      size: outBytes,
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
    });

    const pipe = precision === "f64" ? ctx.pipeParseF64 : ctx.pipeParseF32;
    const bg = ctx.device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries:
        precision === "f64"
          ? [
              { binding: 0, resource: { buffer: parseParamsBuf } },
              { binding: 1, resource: { buffer: csvBuf } },
              { binding: 2, resource: { buffer: rowOffsetsBuf } },
              { binding: 3, resource: { buffer: colMapBuf } },
              { binding: 4, resource: { buffer: ctx.pow5Buffer } },
              { binding: 5, resource: { buffer: invalidBuf } },
              { binding: 6, resource: { buffer: outBuf } },
            ]
          : [
              { binding: 0, resource: { buffer: parseParamsBuf } },
              { binding: 1, resource: { buffer: csvBuf } },
              { binding: 2, resource: { buffer: rowOffsetsBuf } },
              { binding: 3, resource: { buffer: colMapBuf } },
              { binding: 4, resource: { buffer: invalidBuf } },
              { binding: 5, resource: { buffer: outBuf } },
            ],
    });

    const enc = ctx.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(parseDispatch.x, parseDispatch.y);
    pass.end();
    enc.copyBufferToBuffer(invalidBuf, 0, invalidReadBuf, 0, invalidLen * 4);
    ctx.device.queue.submit([enc.finish()]);

    await invalidReadBuf.mapAsync(GPU_MAP_READ);
    const invalidFlags = new Uint32Array(invalidReadBuf.getMappedRange(0, invalidLen * 4).slice(0));
    invalidReadBuf.unmap();
    throwIfAborted(options.signal);

    const hasStructuralAnomaly = invalidFlags[numOut]! !== 0;
    const invalidColNames: Array<string> = [];
    for (let c = 0; c < numOut; c++) {
      if (invalidFlags[c]! !== 0) {invalidColNames.push(outNames[c]!);}
    }

    if (hasStructuralAnomaly) {
      if (!fallback) {
        throw new WebGPUParseError(
          "NON_NUMERIC_COLUMN",
          "Input contains blank lines or ragged row lengths that require CPU fallback."
        );
      }
      return runCPUFallback(raw, options, delim, nl);
    }

    if (outputMode === "gpu") {
      if (invalidColNames.length > 0) {
        throw new WebGPUParseError(
          "NON_NUMERIC_COLUMN",
          `Non-numeric or unsupported values encountered in GPU column(s): ${invalidColNames.join(", ")}`
        );
      }
      keepOutBuf = true;
      const ownedOutBuf = outBuf;
      const colByteLen = numRows * elemBytes;
      const columns: Record<string, WebGPUColumnBuffer> = {};
      for (let c = 0; c < numOut; c++) {
        columns[outNames[c]!] = {
          buffer: ownedOutBuf,
          byteOffset: c * colByteLen,
          byteLength: colByteLen,
          length: numRows,
          precision,
        };
      }
      return {
        columns,
        names: outNames,
        buffer: ownedOutBuf,
        rowCount: numRows,
        precision,
        dispose() {
          ownedOutBuf.destroy();
        },
      };
    }

    // output === "cpu"
    if (invalidColNames.length > 0) {
      if (!fallback) {
        throw new WebGPUParseError(
          "NON_NUMERIC_COLUMN",
          `Non-numeric or unsupported values encountered in GPU column(s): ${invalidColNames.join(", ")}`
        );
      }
      // If all columns failed or headerless mode is used, do a single clean CPU parse
      if (invalidColNames.length === numOut || headerOpt === false) {
        return runCPUFallback(raw, options, delim, nl);
      }
    }

    // Read back the GPU-parsed numeric columns in one contiguous transfer
    outReadBuf = ctx.device.createBuffer({
      size: outBytes,
      usage: GPU_USAGE_COPY_DST | GPU_USAGE_MAP_READ,
    });
    const encR = ctx.device.createCommandEncoder();
    encR.copyBufferToBuffer(outBuf, 0, outReadBuf, 0, outBytes);
    ctx.device.queue.submit([encR.finish()]);

    await outReadBuf.mapAsync(GPU_MAP_READ);
    const mappedCopy = outReadBuf.getMappedRange(0, outBytes).slice(0);
    outReadBuf.unmap();
    throwIfAborted(options.signal);

    // Hybrid repair: let CPU parse only the invalid/string columns + any requested missing columns
    let cpuRepaired: WebGPUCPUColumnarResult | null = null;
    if (invalidColNames.length > 0 || missingNames.length > 0) {
      const needCPU = [...invalidColNames, ...missingNames];
      cpuRepaired = runCPUFallback(raw, { ...options, columns: needCPU }, delim, nl);
    }

    const colByteLen = numRows * elemBytes;
    const result: WebGPUCPUColumnarResult = {};
    const finalOrder = options.columns ?? outNames;
    const outIndex = new Map<string, number>();
    for (let c = 0; c < numOut; c++) {outIndex.set(outNames[c]!, c);}

    for (const name of finalOrder) {
      const idx = outIndex.get(name);
      if (idx === undefined || invalidFlags[idx]! !== 0) {
        result[name] = cpuRepaired?.[name] ?? [];
      } else {
        result[name] =
          precision === "f64"
            ? new Float64Array(mappedCopy, idx * colByteLen, numRows)
            : new Float32Array(mappedCopy, idx * colByteLen, numRows);
      }
    }
    return result;
  } finally {
    csvBuf.destroy();
    rowOffsetsBuf?.destroy();
    parseParamsBuf?.destroy();
    colMapBuf?.destroy();
    invalidBuf?.destroy();
    invalidReadBuf?.destroy();
    outReadBuf?.destroy();
    if (!keepOutBuf) {
      outBuf?.destroy();
    }
  }
}
