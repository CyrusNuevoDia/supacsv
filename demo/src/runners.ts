import { parse as stdCsvParse } from "../../ts/node_modules/@std/csv/parse.js";
import { parse as csvSyncParse } from "../../ts/node_modules/csv-parse/dist/esm/sync.js";
import { autoType as d3AutoType, dsvFormat as d3DsvFormat } from "../../ts/node_modules/d3-dsv/dist/d3-dsv.mjs";
import { parse as supacsvParse } from "../../ts/dist/browser.mjs";
import type { LoadedDataset } from "./datasets";
import type { BouncingStage } from "./stage";

interface PapaConfig {
  header: boolean;
  delimiter: string;
  dynamicTyping: boolean;
  skipEmptyLines: boolean;
}

interface PapaResult {
  data: Array<Record<string, unknown>>;
  errors: Array<{ code: string; message: string }>;
}

declare global {
  interface Window {
    Papa?: {
      parse: (
        input: File | string,
        config: PapaConfig & {
          complete: (results: PapaResult) => void;
          error: (err: unknown) => void;
        }
      ) => void;
    };
  }
}

export type ParserId =
  | "supacsv"
  | "d3-dsv"
  | "papaparse"
  | "papaparse-worker"
  | "std-csv"
  | "csv-parse";

export interface ParserSpec {
  id: ParserId;
  name: string;
  shortName: string;
  accent: string;
  isSupacsv: boolean;
  supportsCast: boolean;
  engineLabel: (sizeBytes: number) => string;
}

export const BENCHMARK_RUNS = 3;
const ITERATION_GAP_MS = 180;

export interface ParseRunSample {
  wallMs: number;
  maxFrameDeltaMs: number;
  droppedFrames: number;
}

export interface ParseRunMetrics {
  parserId: ParserId;
  wallMs: number;
  throughputMBs: number;
  maxFrameDeltaMs: number;
  droppedFrames: number;
  samples: Array<ParseRunSample>;
  rowCount: number;
  engineLabel: string;
}

export interface RunBenchmarkOptions {
  runs?: number;
  onProgress?: (runIndex: number, totalRuns: number) => void;
  signal?: AbortSignal;
  shouldAbort?: () => boolean;
}

const SUPA_WORKER_THRESHOLD = 3 * 1024 * 1024;

let papaReadyPromise: Promise<NonNullable<Window["Papa"]>> | null = null;

function ensurePapaLoaded(): Promise<NonNullable<Window["Papa"]>> {
  if (window.Papa) {
    return Promise.resolve(window.Papa);
  }
  if (!papaReadyPromise) {
    const script = document.createElement("script");
    papaReadyPromise = new Promise<NonNullable<Window["Papa"]>>((resolve, reject) => {
      script.src = "./papaparse.min.js";
      script.onload = () => {
        if (window.Papa) {
          resolve(window.Papa);
        } else {
          reject(new Error("PapaParse script loaded without exposing window.Papa."));
        }
      };
      script.onerror = () => reject(new Error("Could not load papaparse.min.js."));
      document.head.appendChild(script);
    }).catch((err) => {
      papaReadyPromise = null;
      script.remove();
      throw err;
    });
  }
  return papaReadyPromise;
}

export const ALL_PARSERS: ReadonlyArray<ParserSpec> = [
  {
    id: "supacsv",
    name: "supacsv",
    shortName: "supacsv",
    accent: "#3b82f6",
    isSupacsv: true,
    supportsCast: true,
    engineLabel(sizeBytes) {
      if (sizeBytes >= SUPA_WORKER_THRESHOLD) {
        const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4;
        const workers = Math.max(1, cores - 1);
        const workerNoun = workers === 1 ? "Web Worker" : "Web Workers";
        return `WebAssembly SIMD in ${workers} ${workerNoun}`;
      }
      return "Inline WebAssembly SIMD";
    },
  },
  {
    id: "d3-dsv",
    name: "d3-dsv",
    shortName: "d3-dsv",
    accent: "#94a3b8",
    isSupacsv: false,
    supportsCast: true,
    engineLabel: () => "JavaScript on the main thread",
  },
  {
    id: "papaparse",
    name: "PapaParse",
    shortName: "PapaParse",
    accent: "#94a3b8",
    isSupacsv: false,
    supportsCast: true,
    engineLabel: () => "JavaScript on the main thread",
  },
  {
    id: "papaparse-worker",
    name: "PapaParse (worker)",
    shortName: "Papa worker",
    accent: "#94a3b8",
    isSupacsv: false,
    supportsCast: true,
    engineLabel: () => "JavaScript in one Web Worker",
  },
  {
    id: "std-csv",
    name: "@std/csv",
    shortName: "@std/csv",
    accent: "#94a3b8",
    isSupacsv: false,
    supportsCast: false,
    engineLabel: () => "JavaScript on the main thread (strings only)",
  },
  {
    id: "csv-parse",
    name: "csv-parse",
    shortName: "csv-parse",
    accent: "#94a3b8",
    isSupacsv: false,
    supportsCast: true,
    engineLabel: () => "JavaScript on the main thread",
  },
];

export function getActiveParsers(cast: boolean): Array<ParserSpec> {
  return ALL_PARSERS.filter((p) => !cast || p.supportsCast);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mean(values: ReadonlyArray<number>): number {
  let sum = 0;
  for (const v of values) {
    sum += v;
  }
  return sum / values.length;
}

async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
    }
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// Papa's worker mode hides the Worker handle and doesn't forward fatal errors.
// Own the worker so Stop can terminate it even when Papa never calls complete.
const PAPA_WORKER = `
  self.onmessage = ({ data: { url, file, config } }) => {
    importScripts(url);
    self.Papa.parse(file, {
      ...config,
      complete: result => self.postMessage({ result }),
      error: err => self.postMessage({ error: String(err) }),
    });
  };
`;

async function parsePapaWorker(
  file: File,
  config: PapaConfig,
  signal?: AbortSignal
): Promise<PapaResult> {
  const workerURL = URL.createObjectURL(new Blob([PAPA_WORKER], { type: "text/javascript" }));
  let worker: Worker;
  try {
    worker = new Worker(workerURL);
  } finally {
    URL.revokeObjectURL(workerURL);
  }
  try {
    const result = new Promise<PapaResult>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<{ result: PapaResult } | { error: string }>) => {
        if ("error" in data) {
          reject(new Error(data.error));
        } else {
          resolve(data.result);
        }
      };
      worker.onerror = (event) => reject(new Error(event.message || "PapaParse worker failed."));
      worker.onmessageerror = () => reject(new Error("Couldn’t read the PapaParse worker result."));
      worker.postMessage({ url: new URL("./papaparse.min.js", import.meta.url).href, file, config });
    });
    return await withAbort(result, signal);
  } finally {
    worker.terminate();
  }
}

async function parsePapa(
  file: File,
  worker: boolean,
  delimiter: string,
  cast: boolean,
  signal?: AbortSignal
): Promise<Array<Record<string, unknown>>> {
  const config = { header: true, delimiter, dynamicTyping: cast, skipEmptyLines: true };
  let result: PapaResult;
  if (worker) {
    result = await parsePapaWorker(file, config, signal);
  } else {
    const parsed = new Promise<PapaResult>((resolve, reject) => {
      window.Papa!.parse(file, { ...config, complete: resolve, error: reject });
    });
    result = await withAbort(parsed, signal);
  }
  const error = result.errors[0];
  if (error) {
    throw new Error(`${error.code}: ${error.message}`);
  }
  return result.data;
}

async function executeParser(
  spec: ParserSpec,
  dataset: LoadedDataset,
  cast: boolean,
  signal?: AbortSignal
): Promise<Array<Record<string, unknown>>> {
  const { file, delimiter } = dataset;

  switch (spec.id) {
    case "supacsv":
      return (await supacsvParse(file, {
        header: true,
        cast,
        delimiter,
        worker: "auto",
        signal,
      })) as Array<Record<string, unknown>>;

    case "d3-dsv": {
      const text = await file.text();
      const fmt = d3DsvFormat(delimiter);
      return (cast ? fmt.parse(text, d3AutoType) : fmt.parse(text)) as Array<Record<string, unknown>>;
    }

    case "papaparse":
    case "papaparse-worker":
      return parsePapa(file, spec.id === "papaparse-worker", delimiter, cast, signal);

    case "std-csv": {
      const text = await file.text();
      return stdCsvParse(text, {
        skipFirstRow: true,
        separator: delimiter,
      }) as Array<Record<string, unknown>>;
    }

    case "csv-parse": {
      const text = await file.text();
      return csvSyncParse(text, {
        columns: true,
        delimiter,
        cast,
        bom: true,
      }) as Array<Record<string, unknown>>;
    }
  }
}

export async function runParserBenchmark(
  spec: ParserSpec,
  dataset: LoadedDataset,
  cast: boolean,
  stage: BouncingStage,
  options: RunBenchmarkOptions = {}
): Promise<ParseRunMetrics | null> {
  const totalRuns = Math.max(1, options.runs ?? BENCHMARK_RUNS);
  const shouldAbort = () => options.signal?.aborted || options.shouldAbort?.();
  if (shouldAbort()) {
    return null;
  }
  if (spec.id === "papaparse" || spec.id === "papaparse-worker") {
    await withAbort(ensurePapaLoaded(), options.signal);
  }

  const samples: Array<ParseRunSample> = [];
  let rowCount = 0;

  for (let i = 0; i < totalRuns; i++) {
    if (shouldAbort()) {
      return null;
    }
    const runIndex = i + 1;
    options.onProgress?.(runIndex, totalRuns);
    await nextFrame();
    await nextFrame();

    if (shouldAbort()) {
      return null;
    }
    stage.beginProbe(spec.shortName, spec.accent, spec.isSupacsv, {
      showMarker: i === 0,
      runIndex,
      totalRuns,
    });
    let wallMs: number;
    let probe;
    try {
      if (shouldAbort()) {
        return null;
      }
      const t0 = performance.now();
      const rows = await executeParser(spec, dataset, cast, options.signal);
      wallMs = Math.max(0.1, performance.now() - t0);
      rowCount = rows.length;
      if (shouldAbort()) {
        return null;
      }
      await nextFrame();
      await nextFrame();
    } finally {
      probe = stage.endProbe();
    }

    if (shouldAbort() || !probe.maxFrameDeltaMs) {
      return null;
    }
    samples.push({ wallMs, ...probe });
    if (runIndex < totalRuns) {
      await sleep(ITERATION_GAP_MS);
    }
  }

  const avgWallMs = mean(samples.map((s) => s.wallMs));
  const mb = dataset.sizeBytes / (1024 * 1024);

  return {
    parserId: spec.id,
    wallMs: avgWallMs,
    throughputMBs: mb / (avgWallMs / 1000),
    maxFrameDeltaMs: Math.max(...samples.map((s) => s.maxFrameDeltaMs)),
    droppedFrames: samples.reduce((total, s) => total + s.droppedFrames, 0),
    samples,
    rowCount,
    engineLabel: spec.engineLabel(dataset.sizeBytes),
  };
}
