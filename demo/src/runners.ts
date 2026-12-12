import { parse as stdCsvParse } from "../../ts/node_modules/@std/csv/parse.js";
import { parse as csvSyncParse } from "../../ts/node_modules/csv-parse/dist/esm/sync.js";
import { autoType as d3AutoType, dsvFormat as d3DsvFormat } from "../../ts/node_modules/d3-dsv/dist/d3-dsv.mjs";
import { parse as supacsvParse } from "../../ts/dist/browser.mjs";
import type { LoadedDataset } from "./datasets";
import type { BouncingStage } from "./stage";

declare global {
  interface Window {
    Papa?: {
      parse: (
        input: File | string,
        config: {
          header?: boolean;
          delimiter?: string;
          dynamicTyping?: boolean;
          skipEmptyLines?: boolean;
          worker?: boolean;
          complete: (results: { data: Array<Record<string, unknown>> }) => void;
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
  shouldAbort?: () => boolean;
}

const SUPA_WORKER_THRESHOLD = 3 * 1024 * 1024;

let papaReadyPromise: Promise<NonNullable<Window["Papa"]>> | null = null;

function ensurePapaLoaded(): Promise<NonNullable<Window["Papa"]>> {
  if (window.Papa) {
    return Promise.resolve(window.Papa);
  }
  if (!papaReadyPromise) {
    papaReadyPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      // Classic script lets PapaParse resolve document.currentScript.src for worker: true.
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

async function parsePapa(
  file: File,
  worker: boolean,
  delimiter: string,
  cast: boolean
): Promise<Array<Record<string, unknown>>> {
  const Papa = await ensurePapaLoaded();
  return new Promise((resolve, reject) => {
    Papa.parse(file, {
      header: true,
      delimiter,
      dynamicTyping: cast,
      skipEmptyLines: true,
      worker,
      complete: (res) => resolve(res.data),
      error: (err) => reject(err instanceof Error ? err : new Error(String(err))),
    });
  });
}

async function executeParser(
  spec: ParserSpec,
  dataset: LoadedDataset,
  cast: boolean
): Promise<Array<Record<string, unknown>>> {
  const { file, delimiter } = dataset;

  switch (spec.id) {
    case "supacsv":
      return (await supacsvParse(file, {
        header: true,
        cast,
        delimiter,
        worker: "auto",
      })) as Array<Record<string, unknown>>;

    case "d3-dsv": {
      const text = await file.text();
      const fmt = d3DsvFormat(delimiter);
      return (cast ? fmt.parse(text, d3AutoType) : fmt.parse(text)) as Array<Record<string, unknown>>;
    }

    case "papaparse":
      return await parsePapa(file, false, delimiter, cast);

    case "papaparse-worker":
      return await parsePapa(file, true, delimiter, cast);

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
  if (spec.id === "papaparse" || spec.id === "papaparse-worker") {
    await ensurePapaLoaded();
  }

  const samples: Array<ParseRunSample> = [];
  let rowCount = 0;

  for (let i = 0; i < totalRuns; i++) {
    if (options.shouldAbort?.()) {
      return null;
    }
    const runIndex = i + 1;
    options.onProgress?.(runIndex, totalRuns);
    await nextFrame();
    await nextFrame();

    stage.beginProbe(spec.shortName, spec.accent, spec.isSupacsv, {
      showMarker: i === 0,
      runIndex,
      totalRuns,
    });
    const t0 = performance.now();
    const rows = await executeParser(spec, dataset, cast);
    const wallMs = Math.max(0.1, performance.now() - t0);

    await nextFrame();
    await nextFrame();
    const probe = stage.endProbe();

    rowCount = rows.length;
    samples.push({
      wallMs,
      maxFrameDeltaMs: probe.maxFrameDeltaMs,
      droppedFrames: probe.droppedFrames,
    });

    if (runIndex < totalRuns) {
      if (options.shouldAbort?.()) {
        return null;
      }
      await sleep(ITERATION_GAP_MS);
    }
  }

  const avgWallMs = mean(samples.map((s) => s.wallMs));
  const avgMaxFrameDeltaMs = mean(samples.map((s) => s.maxFrameDeltaMs));
  const avgDroppedFrames = Math.round(mean(samples.map((s) => s.droppedFrames)));
  const mb = dataset.sizeBytes / (1024 * 1024);

  return {
    parserId: spec.id,
    wallMs: avgWallMs,
    throughputMBs: mb / (avgWallMs / 1000),
    maxFrameDeltaMs: avgMaxFrameDeltaMs,
    droppedFrames: avgDroppedFrames,
    samples,
    rowCount,
    engineLabel: spec.engineLabel(dataset.sizeBytes),
  };
}
