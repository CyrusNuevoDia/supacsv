import {
  GPU_USAGE_COPY_DST,
  GPU_USAGE_STORAGE,
  WebGPUParseError,
} from "./gpu-types";
import type {
  WebGPUAdapterLike,
  WebGPUBufferLike,
  WebGPUComputePipelineLike,
  WebGPUDeviceLike,
  WebGPUNavigatorGPU,
} from "./gpu-types";
import { getPow5Table } from "./pow5-table";
import { PARSE_F32_WGSL, PARSE_WGSL, SCAN_WGSL } from "./shaders";

export interface WebGPUContext {
  readonly device: WebGPUDeviceLike;
  readonly owned: boolean;
  readonly pipeScanBlocks: WebGPUComputePipelineLike;
  readonly pipeResolveBlocks: WebGPUComputePipelineLike;
  readonly pipeScatterOffsets: WebGPUComputePipelineLike;
  readonly pipeParseF64: WebGPUComputePipelineLike;
  readonly pipeParseF32: WebGPUComputePipelineLike;
  readonly pow5Buffer: WebGPUBufferLike;
}

let singletonPromise: Promise<WebGPUContext | null> | null = null;
let singletonContext: WebGPUContext | null = null;
let availabilityPromise: Promise<boolean> | null = null;
const externalContexts = new WeakMap<WebGPUDeviceLike, Promise<WebGPUContext>>();

interface NavigatorWithGPU extends Navigator {
  readonly gpu?: WebGPUNavigatorGPU;
}

function getNavigatorGPU(): WebGPUNavigatorGPU | null {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) {return null;}
  const candidate = (navigator as NavigatorWithGPU).gpu;
  return candidate && typeof candidate.requestAdapter === "function" ? candidate : null;
}

async function compileShaderModule(device: WebGPUDeviceLike, code: string) {
  const mod = device.createShaderModule({ code });
  if (typeof mod.getCompilationInfo === "function") {
    const info = await mod.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === "error");
    if (errors.length > 0) {
      throw new WebGPUParseError(
        "GPU_EXECUTION_FAILED",
        `WGSL compilation failed: ${errors.map((e) => e.message).join("; ")}`
      );
    }
  }
  return mod;
}

async function buildContext(device: WebGPUDeviceLike, owned: boolean): Promise<WebGPUContext> {
  const [scanMod, f64Mod, f32Mod] = await Promise.all([
    compileShaderModule(device, SCAN_WGSL),
    compileShaderModule(device, PARSE_WGSL),
    compileShaderModule(device, PARSE_F32_WGSL),
  ]);

  const pow5Data = getPow5Table();
  const pow5Buffer = device.createBuffer({
    size: pow5Data.byteLength,
    usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
  });
  device.queue.writeBuffer(pow5Buffer, 0, pow5Data);

  const ctx: WebGPUContext = {
    device,
    owned,
    pipeScanBlocks: device.createComputePipeline({
      layout: "auto",
      compute: { module: scanMod, entryPoint: "scan_blocks" },
    }),
    pipeResolveBlocks: device.createComputePipeline({
      layout: "auto",
      compute: { module: scanMod, entryPoint: "resolve_blocks" },
    }),
    pipeScatterOffsets: device.createComputePipeline({
      layout: "auto",
      compute: { module: scanMod, entryPoint: "scatter_offsets" },
    }),
    pipeParseF64: device.createComputePipeline({
      layout: "auto",
      compute: { module: f64Mod, entryPoint: "parse_f64_cols" },
    }),
    pipeParseF32: device.createComputePipeline({
      layout: "auto",
      compute: { module: f32Mod, entryPoint: "parse_f32_cols" },
    }),
    pow5Buffer,
  };

  if (owned && device.lost) {
    void device.lost.then(() => {
      if (singletonContext === ctx) {
        singletonContext = null;
        singletonPromise = null;
      }
    });
  }

  return ctx;
}

async function requestDefaultDevice(): Promise<WebGPUDeviceLike | null> {
  const gpu = getNavigatorGPU();
  if (!gpu) {return null;}
  let adapter: WebGPUAdapterLike | null;
  try {
    adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  } catch {
    return null;
  }
  if (!adapter) {return null;}

  const maxStorage = Math.min(adapter.limits.maxStorageBufferBindingSize, 1024 * 1024 * 1024);
  const maxBuffer = Math.min(adapter.limits.maxBufferSize, 1024 * 1024 * 1024);
  try {
    return await adapter.requestDevice({
      requiredLimits: {
        maxStorageBufferBindingSize: maxStorage,
        maxBufferSize: maxBuffer,
      },
    });
  } catch {
    return adapter.requestDevice();
  }
}

/**
 * Checks whether a usable WebGPU adapter is available in the current runtime.
 */
export function isWebGPUAvailable(): Promise<boolean> {
  if (singletonContext !== null) {return Promise.resolve(true);}
  if (availabilityPromise !== null) {return availabilityPromise;}

  const gpu = getNavigatorGPU();
  if (!gpu) {return Promise.resolve(false);}

  availabilityPromise = gpu
    .requestAdapter({ powerPreference: "high-performance" })
    .then((adapter) => adapter !== null)
    .catch(() => false);
  return availabilityPromise;
}

/**
 * Acquires (and caches) a WebGPU context with compiled CSV compute pipelines.
 * External devices are cached in a WeakMap and never destroyed by `disposeGPU()`.
 */
export function getWebGPUContext(externalDevice?: WebGPUDeviceLike): Promise<WebGPUContext | null> {
  if (externalDevice) {
    let pending = externalContexts.get(externalDevice);
    if (!pending) {
      pending = buildContext(externalDevice, false);
      externalContexts.set(externalDevice, pending);
    }
    return pending;
  }

  if (singletonPromise === null) {
    singletonPromise = (async () => {
      const device = await requestDefaultDevice();
      if (!device) {
        singletonPromise = null;
        return null;
      }
      const ctx = await buildContext(device, true);
      singletonContext = ctx;
      return ctx;
    })();
  }
  return singletonPromise;
}

/**
 * Releases the cached singleton WebGPU device and pipeline resources.
 * Caller-supplied devices passed via `options.device` are not affected.
 */
export function disposeGPU(): void {
  const ctx = singletonContext;
  singletonContext = null;
  singletonPromise = null;
  availabilityPromise = null;
  if (ctx) {
    ctx.pow5Buffer.destroy();
    ctx.device.destroy();
  }
}
