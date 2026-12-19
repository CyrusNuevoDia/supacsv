/// <reference lib="es2024.sharedmemory" />
import fs from "node:fs";
import { parseBytesPackedColumnar } from "./string-column";
import type { PackedSliceResult } from "./string-column";
import { instantiateSharedPacker } from "./wasm-packer";
import type { WASMSharedColumnarPacker } from "./wasm-packer";
import { WASM_SHARED_CTRL_OFFSET } from "./wasm-packer-bytes";

const HAS_NODE_BUFFER = typeof Buffer !== "undefined";

export const SHARED_CTRL_PHASE1_DONE = 0;
export const SHARED_CTRL_PHASE1_GO = 1;
export const SHARED_CTRL_TOTAL_ROWS = 2;
export const SHARED_CTRL_OUT_CAP_ROWS = 3;
export const SHARED_CTRL_NUM_LANES = 4;
export const SHARED_CTRL_COL_COUNT = 5;
export const SHARED_CTRL_OUT_COL_COUNT = 6;
export const SHARED_CTRL_ABORT = 7;
export const SHARED_CTRL_COUNTS_BASE = 8; // 32 ints (8..39)
export const SHARED_CTRL_ROW_STARTS_BASE = 40; // 32 ints (40..71)
export const SHARED_CTRL_SLICE_STARTS_BASE = 72; // 32 ints (72..103)
export const SHARED_CTRL_SLICE_ENDS_BASE = 104; // 32 ints (104..135)
export const SHARED_CTRL_LEN = 136;

export interface SharedF64LaneParams {
  sharedMem: WebAssembly.Memory;
  outSab: SharedArrayBuffer;
  laneScratchOff: number;
  rowsOutPtr: number;
  chunkRows: number;
  laneIdx: number;
  delimCode: number;
  colCount: number;
  cast: boolean;
  sourceIndices: Int32Array | null;
  hasProjection: boolean;
  estimatedRows: number;
  filePath?: string;
  openFd?: number | null;
  fileStart?: number;
  inputSab?: SharedArrayBuffer;
  inputSabStart?: number;
  dynamicColumns?: boolean;
}

export type SharedF64LaneResult =
  | { kind: "direct-ok"; rowCount: number }
  | { kind: "fallback"; slice: PackedSliceResult };

export function abortSharedF64(ctrl: Int32Array): void {
  Atomics.store(ctrl, SHARED_CTRL_ABORT, 1);
  Atomics.store(ctrl, SHARED_CTRL_PHASE1_GO, -1);
  Atomics.notify(ctrl, SHARED_CTRL_PHASE1_GO);
}

// A lost worker can only be detected by servicing the host event loop.
async function waitForBarrier(ctrl: Int32Array): Promise<void> {
  while (Atomics.load(ctrl, SHARED_CTRL_PHASE1_GO) === 0) {
    await Atomics.waitAsync(ctrl, SHARED_CTRL_PHASE1_GO, 0).value;
  }
}

/**
 * Executes one lane of the pooled shared-scratch numeric path:
 * optional parallel file/SAB load -> SIMD128 line/quote/blank check -> Atomics
 * barrier -> chunked `packAllF64SharedChunk` streaming into `outSab` (with per-lane fallback).
 */
export function runSharedF64Lane(params: SharedF64LaneParams): SharedF64LaneResult;
export function runSharedF64Lane(
  params: SharedF64LaneParams, caller: true
): SharedF64LaneResult | Promise<SharedF64LaneResult>;
export function runSharedF64Lane(
  params: SharedF64LaneParams, caller = false
): SharedF64LaneResult | Promise<SharedF64LaneResult> {
  const {
    sharedMem,
    laneIdx,
    filePath,
    openFd,
    fileStart,
    inputSab,
    inputSabStart,
  } = params;

  const ctrl = new Int32Array(sharedMem.buffer, WASM_SHARED_CTRL_OFFSET, SHARED_CTRL_LEN);
  const sliceStart = ctrl[SHARED_CTRL_SLICE_STARTS_BASE + laneIdx]!;
  const sliceEnd = ctrl[SHARED_CTRL_SLICE_ENDS_BASE + laneIdx]!;
  const sliceLen = sliceEnd - sliceStart;
  let actualLen = sliceLen;
  let packer: WASMSharedColumnarPacker | null;

  try {
    if (openFd !== undefined && openFd !== null) {
      const target = new Uint8Array(sharedMem.buffer, sliceStart, sliceLen);
      let copied = 0;
      while (copied < sliceLen) {
        const n = fs.readSync(openFd, target, copied, sliceLen - copied, fileStart! + copied);
        if (n <= 0) {break;}
        copied += n;
      }
      actualLen = copied;
    } else if (filePath !== undefined) {
      const fd = fs.openSync(filePath, "r");
      try {
        const target = new Uint8Array(sharedMem.buffer, sliceStart, sliceLen);
        let copied = 0;
        while (copied < sliceLen) {
          const n = fs.readSync(fd, target, copied, sliceLen - copied, fileStart! + copied);
          if (n <= 0) {break;}
          copied += n;
        }
        actualLen = copied;
      } finally {
        fs.closeSync(fd);
      }
    } else if (inputSab !== undefined) {
      if (HAS_NODE_BUFFER) {
        Buffer.from(inputSab, inputSabStart, sliceLen).copy(
          Buffer.from(sharedMem.buffer, sliceStart, sliceLen)
        );
      } else {
        new Uint8Array(sharedMem.buffer, sliceStart, sliceLen).set(
          new Uint8Array(inputSab, inputSabStart, sliceLen)
        );
      }
    }

    packer = instantiateSharedPacker(sharedMem);
    const count =
      packer !== null && actualLen === sliceLen
        ? packer.countLinesShared(sliceStart, sliceEnd)
        : -1;

    Atomics.store(ctrl, SHARED_CTRL_COUNTS_BASE + laneIdx, count);
    const numLanes = ctrl[SHARED_CTRL_NUM_LANES]!;
    const done = Atomics.add(ctrl, SHARED_CTRL_PHASE1_DONE, 1) + 1;

    if (done === numLanes) {
      const outCapRows = ctrl[SHARED_CTRL_OUT_CAP_ROWS]!;
      let valid = Atomics.load(ctrl, SHARED_CTRL_ABORT) === 0;
      let acc = 0;
      if (valid) {
        for (let i = 0; i < numLanes; i++) {
          const c = Atomics.load(ctrl, SHARED_CTRL_COUNTS_BASE + i);
          if (c <= 0) {
            valid = false;
            break;
          }
          ctrl[SHARED_CTRL_ROW_STARTS_BASE + i] = acc;
          acc += c;
        }
      }
      if (valid && acc > 0 && acc <= outCapRows) {
        Atomics.store(ctrl, SHARED_CTRL_TOTAL_ROWS, acc);
        Atomics.store(ctrl, SHARED_CTRL_PHASE1_GO, 1);
      } else {
        Atomics.store(ctrl, SHARED_CTRL_TOTAL_ROWS, -1);
        Atomics.store(ctrl, SHARED_CTRL_PHASE1_GO, -1);
      }
      Atomics.notify(ctrl, SHARED_CTRL_PHASE1_GO);
    } else {
      let go = 0;
      for (let spin = 0; spin < 64; spin++) {
        go = Atomics.load(ctrl, SHARED_CTRL_PHASE1_GO);
        if (go !== 0) {break;}
      }
      if (caller && go === 0 && Atomics.wait(ctrl, SHARED_CTRL_PHASE1_GO, 0, 50) === "timed-out") {
        return waitForBarrier(ctrl).then(() => packLane(params, ctrl, packer, actualLen));
      }
      while (!caller && go === 0) {
        Atomics.wait(ctrl, SHARED_CTRL_PHASE1_GO, 0);
        go = Atomics.load(ctrl, SHARED_CTRL_PHASE1_GO);
      }
    }
  } catch (error) {
    abortSharedF64(ctrl);
    throw error;
  }
  return packLane(params, ctrl, packer, actualLen);
}

function packLane(
  params: SharedF64LaneParams,
  ctrl: Int32Array,
  packer: WASMSharedColumnarPacker | null,
  actualLen: number
): SharedF64LaneResult {
  const {
    sharedMem, outSab, laneScratchOff, rowsOutPtr, chunkRows, laneIdx, delimCode,
    colCount, cast, sourceIndices, hasProjection, estimatedRows, dynamicColumns = false,
  } = params;
  const sliceStart = ctrl[SHARED_CTRL_SLICE_STARTS_BASE + laneIdx]!;
  const sliceEnd = ctrl[SHARED_CTRL_SLICE_ENDS_BASE + laneIdx]!;
  if (Atomics.load(ctrl, SHARED_CTRL_ABORT)) {throw new Error("Numeric parse aborted");}
  if (Atomics.load(ctrl, SHARED_CTRL_PHASE1_GO) === 1 && packer !== null) {
    const expectedRows = ctrl[SHARED_CTRL_COUNTS_BASE + laneIdx]!;
    const rowStart = ctrl[SHARED_CTRL_ROW_STARTS_BASE + laneIdx]!;
    const totalRows = ctrl[SHARED_CTRL_TOTAL_ROWS]!;
    const outColCount = ctrl[SHARED_CTRL_OUT_COL_COUNT]!;
    const scratchStride = chunkRows * 8;
    const totalColBytes = totalRows * 8;
    const packChunk = hasProjection
      ? packer.packAllF64SharedChunkProj
      : packer.packAllF64SharedChunk;
    const rowsOutView = new Int32Array(sharedMem.buffer, rowsOutPtr, 1);
    const srcBuf = HAS_NODE_BUFFER ? Buffer.from(sharedMem.buffer) : null;
    const dstBuf = HAS_NODE_BUFFER ? Buffer.from(outSab) : null;
    const srcU8 = HAS_NODE_BUFFER ? null : new Uint8Array(sharedMem.buffer);
    const dstU8 = HAS_NODE_BUFFER ? null : new Uint8Array(outSab);

    let p = sliceStart;
    let written = 0;
    let ok = true;
    while (written < expectedRows && p < sliceEnd) {
      const want = Math.min(chunkRows, expectedRows - written);
      const nextP = packChunk(
        p,
        sliceEnd,
        delimCode,
        colCount,
        want,
        laneScratchOff,
        scratchStride,
        rowsOutPtr
      );
      if (nextP < 0) {
        ok = false;
        break;
      }
      const got = rowsOutView[0]!;
      if (got <= 0) {
        ok = false;
        break;
      }
      const gotBytes = got * 8;
      const dstRowOff = (rowStart + written) * 8;
      if (srcBuf !== null && dstBuf !== null) {
        for (let c = 0; c < outColCount; c++) {
          const sOff = laneScratchOff + c * scratchStride;
          srcBuf.copy(dstBuf, c * totalColBytes + dstRowOff, sOff, sOff + gotBytes);
        }
      } else {
        for (let c = 0; c < outColCount; c++) {
          const sOff = laneScratchOff + c * scratchStride;
          dstU8!.set(srcU8!.subarray(sOff, sOff + gotBytes), c * totalColBytes + dstRowOff);
        }
      }
      written += got;
      p = nextP;
    }
    if (ok && written === expectedRows && p === sliceEnd) {
      return { kind: "direct-ok", rowCount: written };
    }
  }

  const view = HAS_NODE_BUFFER
    ? Buffer.from(sharedMem.buffer, sliceStart, actualLen)
    : new Uint8Array(sharedMem.buffer, sliceStart, actualLen);
  const slice = parseBytesPackedColumnar(
    view,
    delimCode,
    colCount,
    cast,
    sourceIndices,
    estimatedRows,
    undefined,
    undefined,
    dynamicColumns
  );
  return { kind: "fallback", slice };
}
