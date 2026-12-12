import type { CSVColumnData, CSVOptions } from "../types";

/**
 * Minimal structural WebGPU interfaces so `supacsv/webgpu` stays strictly
 * zero-dependency and typechecks with or without `@webgpu/types`.
 */
export interface WebGPUBufferLike {
  readonly size: number;
  readonly usage: number;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

export interface WebGPUShaderModuleLike {
  getCompilationInfo?(): Promise<{
    readonly messages: ReadonlyArray<{ readonly type: string; readonly message: string }>;
  }>;
}

export interface WebGPUComputePipelineLike {
  getBindGroupLayout(index: number): unknown;
}

export interface WebGPUComputePassEncoderLike {
  setPipeline(pipeline: WebGPUComputePipelineLike): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}

export interface WebGPUCommandEncoderLike {
  beginComputePass(descriptor?: unknown): WebGPUComputePassEncoderLike;
  copyBufferToBuffer(
    source: WebGPUBufferLike,
    sourceOffset: number,
    destination: WebGPUBufferLike,
    destinationOffset: number,
    size: number
  ): void;
  finish(): unknown;
}

export interface WebGPUQueueLike {
  writeBuffer(
    buffer: WebGPUBufferLike,
    bufferOffset: number,
    data: ArrayBufferLike | ArrayBufferView,
    dataOffset?: number,
    size?: number
  ): void;
  submit(commandBuffers: ReadonlyArray<unknown>): void;
  onSubmittedWorkDone(): Promise<void>;
}

export interface WebGPUDeviceLike {
  readonly limits: {
    readonly maxStorageBufferBindingSize: number;
    readonly maxBufferSize: number;
    readonly maxComputeWorkgroupsPerDimension: number;
  };
  readonly queue: WebGPUQueueLike;
  readonly lost?: Promise<{ readonly reason: string; readonly message: string }>;
  createShaderModule(descriptor: { code: string }): WebGPUShaderModuleLike;
  createComputePipeline(descriptor: {
    layout: "auto" | unknown;
    compute: { module: WebGPUShaderModuleLike; entryPoint: string };
  }): WebGPUComputePipelineLike;
  createBuffer(descriptor: {
    size: number;
    usage: number;
    mappedAtCreation?: boolean;
  }): WebGPUBufferLike;
  createBindGroup(descriptor: {
    layout: unknown;
    entries: ReadonlyArray<{ binding: number; resource: { buffer: WebGPUBufferLike } }>;
  }): unknown;
  createCommandEncoder(): WebGPUCommandEncoderLike;
  destroy(): void;
}

export interface WebGPUAdapterLike {
  readonly limits: {
    readonly maxStorageBufferBindingSize: number;
    readonly maxBufferSize: number;
    readonly maxComputeWorkgroupsPerDimension: number;
  };
  requestDevice(descriptor?: {
    requiredLimits?: Record<string, number>;
  }): Promise<WebGPUDeviceLike>;
}

export interface WebGPUNavigatorGPU {
  requestAdapter(options?: {
    powerPreference?: "low-power" | "high-performance";
  }): Promise<WebGPUAdapterLike | null>;
}

// Standard WebGPU numeric bitflags (W3C WebGPU spec) — avoids global GPUBufferUsage dependency.
export const GPU_MAP_READ = 1;
export const GPU_USAGE_MAP_READ = 1;
export const GPU_USAGE_COPY_SRC = 4;
export const GPU_USAGE_COPY_DST = 8;
export const GPU_USAGE_UNIFORM = 64;
export const GPU_USAGE_STORAGE = 128;

export type WebGPUCSVInput = Uint8Array | ArrayBuffer | Blob | string;
export type WebGPUPrecision = "f64" | "f32";
export type WebGPUColumnData = Float64Array | Float32Array | CSVColumnData;

export interface WebGPUColumnBuffer {
  /** Contiguous GPU storage buffer containing all columns back-to-back (`colIndex * rowCount * bytesPerElement`). */
  readonly buffer: WebGPUBufferLike;
  /** Byte offset of this column inside `buffer`. */
  readonly byteOffset: number;
  /** Byte length of this column (`rowCount * bytesPerElement`). */
  readonly byteLength: number;
  /** Number of rows in this column. */
  readonly length: number;
  /** Numeric element format stored in the GPU buffer. */
  readonly precision: WebGPUPrecision;
}

export interface WebGPUResidentColumnarResult {
  /** Per-column views into the shared contiguous GPU storage buffer. */
  readonly columns: Record<string, WebGPUColumnBuffer>;
  /** Ordered column names matching `columns`. */
  readonly names: ReadonlyArray<string>;
  /** Underlying contiguous GPU storage buffer containing all columns. */
  readonly buffer: WebGPUBufferLike;
  /** Number of parsed data rows. */
  readonly rowCount: number;
  /** Numeric element format (`"f64"` = 8 bytes/elem, `"f32"` = 4 bytes/elem). */
  readonly precision: WebGPUPrecision;
  /** Release the GPU buffer once downstream shaders finish using it. */
  dispose(): void;
}

export interface WebGPURowScanOptions {
  /** Single-byte ASCII line terminator override (`"\n"`, `"\r\n"`, or `"\r"`). Auto-detected when omitted. */
  newline?: string;
  /** Optional caller-owned WebGPU device. */
  device?: WebGPUDeviceLike;
  /** Abort signal to cancel before upload or readback completes. */
  signal?: AbortSignal;
  /**
   * When `true` (default), falls back to CPU scanning if WebGPU is unavailable or input exceeds GPU limits.
   * Set to `false` to require GPU execution and throw `WebGPUParseError` otherwise.
   */
  fallback?: boolean;
}

export interface WebGPURowScanResult {
  /** Number of physical non-empty lines/records discovered (including header row if present). */
  readonly rowCount: number;
  /** Byte start offset of each row (`length === rowCount + 1`, with `rowOffsets[rowCount]` = end of last row). */
  readonly rowOffsets: Uint32Array;
  /** Whether the scan ran on the GPU (`"webgpu"`) or fell back to CPU (`"cpu"`). */
  readonly backend: "webgpu" | "cpu";
}

export interface WebGPUParseOptions extends Omit<CSVOptions, "layout" | "cast"> {
  /** Numeric precision for GPU-parsed columns. Default `"f64"` (bit-exact IEEE-754 Float64Array). */
  precision?: WebGPUPrecision;
  /**
   * Output destination:
   * - `"cpu"` (default): read back typed arrays (`Record<string, Float64Array | Float32Array | ...>`).
   * - `"gpu"`: keep parsed columns in a GPU `GPUBuffer` with zero readback for WebGPU shaders/ML/viz.
   */
  output?: "cpu" | "gpu";
  /** Optional caller-owned WebGPU device (recommended when `output: "gpu"`). */
  device?: WebGPUDeviceLike;
  /** Abort signal to cancel parsing. */
  signal?: AbortSignal;
  /**
   * When `true` (default), transparently falls back to CPU `supacsv` when WebGPU is unavailable,
   * inputs are tiny/unsupported, or columns contain non-numeric values (only valid for `output: "cpu"`).
   * Set to `false` to require GPU execution and throw `WebGPUParseError` otherwise.
   */
  fallback?: boolean;
  /** Minimum byte size before routing to WebGPU when `fallback: true`. Default `256 * 1024` (256 KB). */
  minBytes?: number;
}

export type WebGPUCPUColumnarResult = Record<string, WebGPUColumnData>;

export class WebGPUParseError extends Error {
  readonly code:
    | "UNAVAILABLE"
    | "UNSUPPORTED_OPTIONS"
    | "BUFFER_TOO_LARGE"
    | "NON_NUMERIC_COLUMN"
    | "GPU_EXECUTION_FAILED";

  constructor(
    code: WebGPUParseError["code"],
    message: string
  ) {
    super(message);
    this.name = "WebGPUParseError";
    this.code = code;
  }
}
