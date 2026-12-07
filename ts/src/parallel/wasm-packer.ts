import { parseFloatValidatedBytes, POW10_F64 } from "../parse/cast";
import { growWASMScannerMemory, WASM_INPUT_OFFSET } from '../parse/wasm-simd';
import type { WASMSIMDScanner } from '../parse/wasm-simd';
import {
  createWASMPackerBytes,
  createWASMSharedPackerBytes,
  WASM_PACK_PAGES,
  WASM_POW10_OFFSET,
} from "./wasm-packer-bytes";

interface WASMColumnarPacker {
  packChunk: (
    k: number,
    p0: number,
    eventCount: number,
    chunkLen: number,
    inputColCount: number,
    outColCount: number,
    maxRows: number,
    boolBitOffset: number
  ) => number;
  packAllF64: (
    pStart: number,
    chunkLen: number,
    delimCode: number,
    colCount: number,
    maxRows: number
  ) => number;
}

export interface WASMSharedColumnarPacker {
  countLinesShared: (start: number, end: number) => number;
  packAllF64Shared: (
    pStart: number,
    pEnd: number,
    delimCode: number,
    colCount: number,
    maxRows: number,
    outColBase: number,
    colStride: number,
    hasProjection: number
  ) => number;
}

let compiledModule: WebAssembly.Module | null | undefined;
let compiledSharedModule: WebAssembly.Module | null | undefined;
let cachedPacker: WASMColumnarPacker | undefined;

export function getCompiledPackerModule(module?: WebAssembly.Module): WebAssembly.Module | null {
  if (compiledModule !== undefined) {return compiledModule;}
  try {
    compiledModule = module ?? new WebAssembly.Module(createWASMPackerBytes());
  } catch {
    compiledModule = null;
  }
  return compiledModule;
}

export function getCompiledSharedPackerModule(
  module?: WebAssembly.Module
): WebAssembly.Module | null {
  if (compiledSharedModule !== undefined) {return compiledSharedModule;}
  try {
    compiledSharedModule = module ?? new WebAssembly.Module(createWASMSharedPackerBytes());
  } catch {
    compiledSharedModule = null;
  }
  return compiledSharedModule;
}

export function instantiateSharedPacker(
  memory: WebAssembly.Memory,
  module?: WebAssembly.Module
): WASMSharedColumnarPacker | null {
  const mod = module ?? getCompiledSharedPackerModule();
  if (mod === null) {return null;}
  try {
    const memU8 = new Uint8Array(memory.buffer);
    const { exports } = new WebAssembly.Instance(mod, {
      env: {
        memory,
        parseF64Slow(fStart: number, fEnd: number): number {
          return parseFloatValidatedBytes(memU8, fStart, fEnd) ?? Number.NaN;
        },
      },
    });
    return {
      countLinesShared: exports.countLinesShared as WASMSharedColumnarPacker["countLinesShared"],
      packAllF64Shared: exports.packAllF64Shared as WASMSharedColumnarPacker["packAllF64Shared"],
    };
  } catch {
    return null;
  }
}

/** Bind the packer to the realm's scanner so it can read the tape in place. */
export function ensureWASMColumnarPacker(scanner: WASMSIMDScanner | null): WASMColumnarPacker | null {
  if (scanner === null) {return null;}
  if (cachedPacker !== undefined) {return cachedPacker;}
  const module = getCompiledPackerModule();
  if (module === null) {return null;}

  try {
    const { exports } = new WebAssembly.Instance(module, {
      env: {
        memory: scanner.memory,
        parseF64Slow(fStart: number, fEnd: number): number {
          return parseFloatValidatedBytes(
            scanner.memoryU8,
            WASM_INPUT_OFFSET + fStart,
            WASM_INPUT_OFFSET + fEnd
          ) ?? Number.NaN;
        },
      },
    });
    const pages = scanner.memory.buffer.byteLength >>> 16;
    if (pages < WASM_PACK_PAGES) {growWASMScannerMemory(scanner, WASM_PACK_PAGES - pages);}
    scanner.memoryF64.set(POW10_F64, WASM_POW10_OFFSET >>> 3);
    return (cachedPacker = {
      packChunk: exports.packChunk as WASMColumnarPacker["packChunk"],
      packAllF64: exports.packAllF64 as WASMColumnarPacker["packAllF64"],
    });
  } catch {
    return null;
  }
}
