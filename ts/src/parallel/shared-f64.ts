import fs from "node:fs";
import { parseBytesPackedColumnar } from "./string-column";
import type { PackedSliceResult } from "./string-column";
import { instantiateSharedPacker } from "./wasm-packer";
import { WASM_SHARED_CTRL_OFFSET } from "./wasm-packer-bytes";

const HAS_NODE_BUFFER = typeof Buffer !== "undefined";

export const SHARED_CTRL_PHASE1_DONE = 0;
export const SHARED_CTRL_PHASE1_GO = 1;
export const SHARED_CTRL_TOTAL_ROWS = 2;
export const SHARED_CTRL_OUTPUT_BASE = 3;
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
}

export type SharedF64LaneResult =
  | { kind: "direct-ok"; rowCount: number }
  | { kind: "fallback"; slice: PackedSliceResult };

/**
 * Executes one lane of the single-pass shared WebAssembly.Memory numeric path:
 * optional parallel file/SAB load -> SIMD128 line/quote/blank check -> Atomics
 * barrier -> zero-copy direct `packAllF64Shared` (with automatic per-lane fallback).
 */
export function runSharedF64Lane(params: SharedF64LaneParams): SharedF64LaneResult {
  const {
    sharedMem,
    laneIdx,
    delimCode,
    colCount,
    cast,
    sourceIndices,
    hasProjection,
    estimatedRows,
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
  let phase1Counted = false;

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

    const packer = instantiateSharedPacker(sharedMem);
    const count =
      packer !== null && actualLen === sliceLen
        ? packer.countLinesShared(sliceStart, sliceEnd)
        : -1;

    Atomics.store(ctrl, SHARED_CTRL_COUNTS_BASE + laneIdx, count);
    const numLanes = ctrl[SHARED_CTRL_NUM_LANES]!;
    const done = Atomics.add(ctrl, SHARED_CTRL_PHASE1_DONE, 1) + 1;
    phase1Counted = true;

    if (done === numLanes) {
      const outputBase = ctrl[SHARED_CTRL_OUTPUT_BASE]!;
      const outColCount = ctrl[SHARED_CTRL_OUT_COL_COUNT]!;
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
      if (valid && acc > 0) {
        const neededBytes = outputBase + outColCount * acc * 8;
        const curBytes = sharedMem.buffer.byteLength;
        if (neededBytes > curBytes) {
          const extraPages = Math.ceil((neededBytes - curBytes) / 65_536);
          try {
            sharedMem.grow(extraPages);
          } catch {
            valid = false;
          }
        }
      }
      if (valid && acc > 0) {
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
      while (go === 0) {
        Atomics.wait(ctrl, SHARED_CTRL_PHASE1_GO, 0);
        go = Atomics.load(ctrl, SHARED_CTRL_PHASE1_GO);
      }
    }

    if (Atomics.load(ctrl, SHARED_CTRL_PHASE1_GO) === 1 && packer !== null) {
      const expectedRows = ctrl[SHARED_CTRL_COUNTS_BASE + laneIdx]!;
      const rowStart = ctrl[SHARED_CTRL_ROW_STARTS_BASE + laneIdx]!;
      const totalRows = ctrl[SHARED_CTRL_TOTAL_ROWS]!;
      const outputBase = ctrl[SHARED_CTRL_OUTPUT_BASE]!;
      const outColBase = outputBase + rowStart * 8;
      const colStride = totalRows * 8;
      const rowsDone = packer.packAllF64Shared(
        sliceStart,
        sliceEnd,
        delimCode,
        colCount,
        expectedRows,
        outColBase,
        colStride,
        hasProjection ? 1 : 0
      );
      if (rowsDone === expectedRows) {
        return { kind: "direct-ok", rowCount: rowsDone };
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
      estimatedRows
    );
    return { kind: "fallback", slice };
  } catch (error) {
    if (!phase1Counted) {
      Atomics.store(ctrl, SHARED_CTRL_ABORT, 1);
      Atomics.store(ctrl, SHARED_CTRL_PHASE1_GO, -1);
      Atomics.notify(ctrl, SHARED_CTRL_PHASE1_GO);
    }
    throw error;
  }
}
