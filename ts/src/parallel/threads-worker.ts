import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import {
  createColumnarEncodeSession,
  createEncodeSession,
  DEFAULT_SERIALIZE,
  resolveEncodeOptions,
} from "../stringify";
import { getWASMSIMDScanner } from "../parse/wasm-simd";
import type { CSVOptions } from "../types";
import { createFileSlice, parseBytesPackedColumnar } from './string-column';
import type { PackedGroups, PackedInputReader, PackedSliceResult } from './string-column';
import { runSharedF64Lane } from "./shared-f64";
import { getCompiledPackerModule, getCompiledSharedPackerModule } from "./wasm-packer";

const HAS_NODE_BUFFER = typeof Buffer !== "undefined";
const MAX_CACHED_F64_SAB_BYTES = 12 * 1024 * 1024;
let reusableF64Sab: SharedArrayBuffer | null = null;
const stashedEncoded = new Map<number, Uint8Array>();

export interface ParseSliceRequest {
  id: number;
  kind: "parse-slice";
  filePath?: string;
  sab?: SharedArrayBuffer;
  buffer?: ArrayBuffer;
  blocks?: Array<ArrayBuffer>;
  start: number;
  end: number;
  delimCode: number;
  colCount: number;
  cast: boolean;
  sourceIndices: Int32Array | null;
  estimatedRows: number;
  allowF64Sab?: boolean;
  outputSab?: SharedArrayBuffer;
  rowStart?: number;
  expectedRows?: number;
  totalRows?: number;
}

export interface ParseSharedF64Request {
  id: number;
  kind: "parse-shared-f64";
  sharedMem: WebAssembly.Memory;
  laneIdx: number;
  delimCode: number;
  colCount: number;
  cast: boolean;
  sourceIndices: Int32Array | null;
  hasProjection: boolean;
  estimatedRows: number;
  filePath?: string;
  fileStart?: number;
  inputSab?: SharedArrayBuffer;
  inputSabStart?: number;
}

export interface EncodeSliceRequest {
  id: number;
  kind: "encode-slice";
  rows?: ReadonlyArray<unknown>;
  columns?: ReadonlyArray<Float64Array | ReadonlyArray<unknown>>;
  keys?: ReadonlyArray<string>;
  rowCount?: number;
  includeHeader: boolean;
  options: CSVOptions;
  asString?: boolean;
  stash?: boolean;
}

export interface EncodeWriteRequest {
  id: number;
  kind: "encode-write";
  prepId: number;
  outSab: SharedArrayBuffer;
  offset: number;
  nlBytes?: Uint8Array;
}

export interface EncodeDiscardRequest {
  id: number;
  kind: "encode-discard";
  prepId: number;
}

export interface MergeF64Request {
  id: number;
  kind: "merge-f64";
  colIdx: number;
  totalRows: number;
  sabs: Array<SharedArrayBuffer>;
  offs: Array<number>;
  lens: Array<number>;
}

export type ThreadWorkerRequest =
  | ParseSliceRequest
  | ParseSharedF64Request
  | EncodeSliceRequest
  | EncodeWriteRequest
  | EncodeDiscardRequest
  | MergeF64Request;

export interface ParseSliceResponse extends PackedSliceResult {
  id: number;
  kind: "parse-ok";
  groupData?: Array<ArrayBuffer>;
  groupSlabs?: Array<ArrayBuffer>;
}

export interface ParseDirectResponse {
  id: number;
  kind: "parse-direct-ok";
  rowCount: number;
}

export interface EncodeSliceResponse {
  id: number;
  kind: "encode-ok";
  buffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;
}

export interface EncodeStringResponse {
  id: number;
  kind: "encode-str-ok";
  text: string;
}

export interface EncodePreparedResponse {
  id: number;
  kind: "encode-prepared";
  byteLength: number;
}

export interface EncodeWriteResponse {
  id: number;
  kind: "encode-write-ok";
}

export interface MergeF64Response {
  id: number;
  kind: "merge-f64-ok";
  colIdx: number;
  buffer: ArrayBuffer;
  byteOffset: number;
  length: number;
}

export interface WorkerErrorResponse {
  id: number;
  kind: "error";
  message: string;
}

export type ThreadWorkerResponse =
  | ParseSliceResponse
  | ParseDirectResponse
  | EncodeSliceResponse
  | EncodeStringResponse
  | EncodePreparedResponse
  | EncodeWriteResponse
  | MergeF64Response
  | WorkerErrorResponse;

function readOwnedBlocks(buffers: Array<ArrayBuffer>, length: number): PackedInputReader {
  const blocks = buffers.map(buffer => new Uint8Array(buffer));
  const stride = blocks[0]!.length;
  return {
    blocks,
    length,
    readInto(target, targetOffset, size, position) {
      let i = Math.floor(position / stride);
      let from = position % stride;
      let copied = 0;
      while (copied < size) {
        const block = blocks[i++]!;
        const count = Math.min(size - copied, block.length - from);
        const bytes = count === block.length ? block : block.subarray(from, from + count);
        target.set(bytes, targetOffset + copied);
        copied += count;
        from = 0;
      }
      return copied;
    },
  };
}

function transferColumns(
  result: PackedSliceResult,
  shared: SharedArrayBuffer | null,
  transfer: Array<ArrayBuffer>
): void {
  let sharedOffset = 0;
  for (const col of result.columns) {
    if (col.kind === "str") {
      transfer.push(col.data!.buffer as ArrayBuffer, col.offsets!.buffer as ArrayBuffer);
    } else if (col.kind === "bool") {
      transfer.push(col.bits!.buffer as ArrayBuffer);
    } else if (shared) {
      const values = col.f64!;
      col.f64 = new Float64Array(shared, sharedOffset, values.length);
      col.f64.set(values);
      sharedOffset += values.byteLength;
    } else if (!(col.f64!.buffer instanceof SharedArrayBuffer)) {
      transfer.push(col.f64!.buffer);
    }
  }
}

if (parentPort) {
  const initData = workerData as
    | {
        scannerModule?: WebAssembly.Module;
        packerModule?: WebAssembly.Module;
        sharedPackerModule?: WebAssembly.Module;
      }
    | null
    | undefined;
  if (initData?.scannerModule) {getWASMSIMDScanner(initData.scannerModule);}
  if (initData?.packerModule) {getCompiledPackerModule(initData.packerModule);}
  if (initData?.sharedPackerModule) {getCompiledSharedPackerModule(initData.sharedPackerModule);}
  parentPort.on("message", (msg: ThreadWorkerRequest) => {
    try {
      if (msg.kind === "parse-shared-f64") {
        const laneRes = runSharedF64Lane({
          sharedMem: msg.sharedMem,
          laneIdx: msg.laneIdx,
          delimCode: msg.delimCode,
          colCount: msg.colCount,
          cast: msg.cast,
          sourceIndices: msg.sourceIndices,
          hasProjection: msg.hasProjection,
          estimatedRows: msg.estimatedRows,
          filePath: msg.filePath,
          fileStart: msg.fileStart,
          inputSab: msg.inputSab,
          inputSabStart: msg.inputSabStart,
        });
        if (laneRes.kind === "direct-ok") {
          const response: ParseDirectResponse = {
            id: msg.id,
            kind: "parse-direct-ok",
            rowCount: laneRes.rowCount,
          };
          parentPort!.postMessage(response);
          return;
        }
        const transfer: Array<ArrayBuffer> = [];
        transferColumns(laneRes.slice, null, transfer);
        const response: ParseSliceResponse = {
          id: msg.id,
          kind: "parse-ok",
          rowCount: laneRes.slice.rowCount,
          columns: laneRes.slice.columns,
        };
        parentPort!.postMessage(response, transfer);
        return;
      }

      if (msg.kind === "parse-slice") {
        const fd = msg.filePath === undefined ? null : fs.openSync(msg.filePath, "r");
        let result;
        let groups: PackedGroups | undefined;
        let directF64Out: Array<Float64Array> | undefined;
        if (
          msg.outputSab !== undefined &&
          msg.rowStart !== undefined &&
          msg.expectedRows !== undefined &&
          msg.totalRows !== undefined
        ) {
          const outCols = msg.sourceIndices ? msg.sourceIndices.length : msg.colCount;
          directF64Out = new Array<Float64Array>(outCols);
          for (let c = 0; c < outCols; c++) {
            directF64Out[c] = new Float64Array(
              msg.outputSab,
              (c * msg.totalRows + msg.rowStart) * 8,
              msg.expectedRows
            );
          }
        }
        try {
          let slice: Uint8Array | PackedInputReader;
          if (fd !== null) {
            slice = createFileSlice(fd, msg.start, msg.end, fs.readSync);
          } else if (msg.sab !== undefined) {
            slice = HAS_NODE_BUFFER
              ? Buffer.from(msg.sab, msg.start, msg.end - msg.start)
              : new Uint8Array(msg.sab, msg.start, msg.end - msg.start);
          } else if (msg.buffer !== undefined) {
            slice = new Uint8Array(msg.buffer);
            groups = { slabs: [], data: [] };
          } else if (msg.blocks) {
            slice = readOwnedBlocks(msg.blocks, msg.end - msg.start);
            groups = { slabs: [], data: [] };
          } else {
            throw new Error("Missing slice input");
          }
          result = parseBytesPackedColumnar(
            slice,
            msg.delimCode,
            msg.colCount,
            msg.cast,
            msg.sourceIndices,
            msg.estimatedRows,
            groups,
            directF64Out
          );
        } finally {
          if (fd !== null) {fs.closeSync(fd);}
        }

        if (
          directF64Out !== undefined &&
          result.rowCount === msg.expectedRows &&
          result.columns.length === directF64Out.length &&
          result.columns.every(
            (col) => col.kind === "f64" && !col.missingRows && col.f64!.buffer === msg.outputSab
          )
        ) {
          const response: ParseDirectResponse = {
            id: msg.id,
            kind: "parse-direct-ok",
            rowCount: result.rowCount,
          };
          parentPort!.postMessage(response);
          return;
        }

        // Only a multi-column numeric merge benefits from shared storage. String and
        // boolean builders already own transferable, zero-initialized backing buffers.
        const numeric = msg.allowF64Sab && !groups?.slabs.length
          ? result.columns.filter(col => col.kind === "f64")
          : [];
        const sharedBytes = numeric.length > 1
          ? numeric.reduce((n, col) => n + col.f64!.byteLength, 0)
          : 0;
        let shared: SharedArrayBuffer | null = null;
        if (sharedBytes > 0 && sharedBytes <= MAX_CACHED_F64_SAB_BYTES) {
          if (!reusableF64Sab || reusableF64Sab.byteLength < sharedBytes) {
            reusableF64Sab = new SharedArrayBuffer(sharedBytes);
          }
          shared = reusableF64Sab;
        }

        const transfer: Array<ArrayBuffer> = [];
        transferColumns(result, shared, transfer);
        const response: ParseSliceResponse = {
          id: msg.id,
          kind: "parse-ok",
          rowCount: result.rowCount,
          columns: result.columns,
        };
        if (groups?.slabs.length) {
          response.groupData = groups.data;
          response.groupSlabs = groups.slabs;
          for (const buffer of groups.data) {transfer.push(buffer);}
          for (const slab of groups.slabs) {
            transfer.push(slab);
            response.rowCount += new Int32Array(slab, 0, 1)[0]!;
          }
        }
        parentPort!.postMessage(response, transfer);
        return;
      }

      if (msg.kind === "encode-slice") {
        if (msg.asString) {
          let text = "";
          if (msg.columns && msg.keys && msg.rowCount !== undefined) {
            const resolved = resolveEncodeOptions(msg.columns, msg.options);
            const session = createColumnarEncodeSession(
              msg.columns,
              msg.keys,
              msg.rowCount,
              resolved,
              DEFAULT_SERIALIZE
            );
            text = session.encodeRange(0, msg.rowCount, msg.includeHeader);
          } else if (msg.rows) {
            const resolved = resolveEncodeOptions(msg.rows, msg.options);
            const session = createEncodeSession(msg.rows, resolved, DEFAULT_SERIALIZE);
            text = session.encodeRange(0, msg.rows.length, msg.includeHeader);
          }
          const response: EncodeStringResponse = {
            id: msg.id,
            kind: "encode-str-ok",
            text,
          };
          parentPort!.postMessage(response);
          return;
        }

        let encoded: Uint8Array;
        if (msg.columns && msg.keys && msg.rowCount !== undefined) {
          const resolved = resolveEncodeOptions(msg.columns, msg.options);
          const session = createColumnarEncodeSession(
            msg.columns,
            msg.keys,
            msg.rowCount,
            resolved,
            DEFAULT_SERIALIZE
          );
          encoded = session.encodeRangeBytes(0, msg.rowCount, msg.includeHeader);
        } else if (msg.rows) {
          const resolved = resolveEncodeOptions(msg.rows, msg.options);
          const session = createEncodeSession(msg.rows, resolved, DEFAULT_SERIALIZE);
          encoded = session.encodeRangeBytes(0, msg.rows.length, msg.includeHeader);
        } else {
          encoded = new Uint8Array(0);
        }

        if (msg.stash) {
          stashedEncoded.set(msg.id, encoded);
          const response: EncodePreparedResponse = {
            id: msg.id,
            kind: "encode-prepared",
            byteLength: encoded.byteLength,
          };
          parentPort!.postMessage(response);
          return;
        }

        const owned =
          encoded.byteOffset === 0 &&
          encoded.byteLength === encoded.buffer.byteLength &&
          !(encoded.buffer instanceof SharedArrayBuffer)
            ? encoded
            : encoded.slice();
        const buf = owned.buffer as ArrayBuffer;
        const response: EncodeSliceResponse = {
          id: msg.id,
          kind: "encode-ok",
          buffer: buf,
          byteOffset: owned.byteOffset,
          byteLength: owned.byteLength,
        };
        parentPort!.postMessage(response, [buf]);
        return;
      }

      if (msg.kind === "encode-write") {
        const encoded = stashedEncoded.get(msg.prepId);
        stashedEncoded.delete(msg.prepId);
        let pos = msg.offset;
        if (msg.nlBytes && msg.nlBytes.byteLength > 0) {
          if (HAS_NODE_BUFFER) {
            Buffer.from(msg.nlBytes.buffer, msg.nlBytes.byteOffset, msg.nlBytes.byteLength).copy(
              Buffer.from(msg.outSab, pos, msg.nlBytes.byteLength)
            );
          } else {
            new Uint8Array(msg.outSab, pos, msg.nlBytes.byteLength).set(msg.nlBytes);
          }
          pos += msg.nlBytes.byteLength;
        }
        if (encoded && encoded.byteLength > 0) {
          if (HAS_NODE_BUFFER) {
            Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength).copy(
              Buffer.from(msg.outSab, pos, encoded.byteLength)
            );
          } else {
            new Uint8Array(msg.outSab, pos, encoded.byteLength).set(encoded);
          }
        }
        const response: EncodeWriteResponse = {
          id: msg.id,
          kind: "encode-write-ok",
        };
        parentPort!.postMessage(response);
        return;
      }

      if (msg.kind === "encode-discard") {
        stashedEncoded.delete(msg.prepId);
        const response: EncodeWriteResponse = {
          id: msg.id,
          kind: "encode-write-ok",
        };
        parentPort!.postMessage(response);
        return;
      }

      if (msg.kind === "merge-f64") {
        const bLen = msg.totalRows * 8;
        const dst = HAS_NODE_BUFFER && bLen >= 8192 ? Buffer.allocUnsafeSlow(bLen) : null;
        const useSlow =
          dst !== null && (dst.byteOffset & 7) === 0 && dst.buffer.byteLength === bLen;
        const outBuf = useSlow ? (dst.buffer) : new ArrayBuffer(bLen);
        const dstView = useSlow ? dst : new Uint8Array(outBuf);
        let byteOff = 0;
        for (let s = 0; s < msg.sabs.length; s++) {
          const cBytes = msg.lens[s]! * 8;
          if (cBytes === 0) {continue;}
          if (HAS_NODE_BUFFER) {
            Buffer.from(msg.sabs[s]!, msg.offs[s], cBytes).copy(dstView as Buffer, byteOff);
          } else {
            dstView.set(new Uint8Array(msg.sabs[s]!, msg.offs[s], cBytes), byteOff);
          }
          byteOff += cBytes;
        }
        if (useSlow && byteOff < bLen) {dst.fill(0, byteOff, bLen);}
        const response: MergeF64Response = {
          id: msg.id,
          kind: "merge-f64-ok",
          colIdx: msg.colIdx,
          buffer: outBuf,
          byteOffset: 0,
          length: msg.totalRows,
        };
        parentPort!.postMessage(response, [outBuf]);
      }
    } catch (error) {
      const response: WorkerErrorResponse = {
        id: msg.id,
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      };
      parentPort!.postMessage(response);
    }
  });
}
