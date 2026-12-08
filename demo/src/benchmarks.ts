import bunCsv from "../../ts/benchmarks/bun.csv" with { type: "text" };
import nodeCsv from "../../ts/benchmarks/node.csv" with { type: "text" };
import workerdCsv from "../../ts/benchmarks/workerd.csv" with { type: "text" };
import cpythonCsv from "../../py/benchmarks/cpython.csv" with { type: "text" };
import pyodideCsv from "../../py/benchmarks/pyodide.csv" with { type: "text" };
import { parse as parseCSV } from "../../ts/dist/sync.mjs";

export type StaticTargetId = "node" | "bun" | "workerd" | "python" | "pyodide";

export interface BenchmarkEntry {
  library: string;
  mbPerSec: number;
  medianMs: number;
  rssMB: number | null;
}

export interface BenchmarkDatasetBucket {
  sizeBytes: number;
  entries: Array<BenchmarkEntry>;
}

export interface BenchmarkOperationData {
  id: string;
  label: string;
  datasets: Record<string, BenchmarkDatasetBucket>;
}

export interface TargetBenchmarks {
  id: StaticTargetId;
  label: string;
  runtime: string;
  engine: string;
  csvUrl: string;
  operations: Array<BenchmarkOperationData>;
}

const TS_OP_SPECS: ReadonlyArray<{
  id: string;
  label: string;
  operation: string;
  header: boolean;
  cast?: boolean;
}> = [
  { id: "parse-typed", label: "Parse (typed)", operation: "parse", header: true, cast: true },
  { id: "parse-raw", label: "Parse (strings)", operation: "parse", header: true, cast: false },
  { id: "stream-parse", label: "Stream parse", operation: "stream.parse", header: true, cast: false },
  { id: "bytes", label: "Encode bytes", operation: "bytes", header: true },
  { id: "stream-bytes", label: "Stream encode", operation: "stream.bytes", header: true },
  { id: "columnar", label: "Columnar", operation: "columnar", header: true, cast: true },
];

const PY_OP_SPECS: ReadonlyArray<{ id: string; label: string; mode: string }> = [
  { id: "dict_reader", label: "Load dicts", mode: "dict_reader" },
  { id: "reader", label: "Load tuples", mode: "reader" },
  { id: "stream_dict", label: "Stream dicts", mode: "stream_dict" },
  { id: "stream_reader", label: "Stream tuples", mode: "stream_reader" },
  { id: "write_dicts", label: "Dump dicts", mode: "write_dicts" },
  { id: "stream_write_dicts", label: "Stream dump", mode: "stream_write_dicts" },
];

function numOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    return v;
  }
  const parsed = Number(v);
  return Number.isFinite(parsed) && String(v).trim() !== "" ? parsed : null;
}

function parseTsTarget(
  id: "node" | "bun" | "workerd",
  label: string,
  engine: string,
  csvRelPath: string,
  raw: string
): TargetBenchmarks {
  const rows = parseCSV(raw, { header: true, cast: true }) as Array<Record<string, unknown>>;
  const runtime = String(rows[0]?.runtime ?? label);
  const operations: Array<BenchmarkOperationData> = [];

  for (const spec of TS_OP_SPECS) {
    const datasets: Record<string, BenchmarkDatasetBucket> = {};
    for (const row of rows) {
      if (row.operation !== spec.operation) {
        continue;
      }
      if (Boolean(row.header) !== spec.header) {
        continue;
      }
      if (spec.cast !== undefined && Boolean(row.cast) !== spec.cast) {
        continue;
      }
      const dataset = String(row.dataset ?? "");
      const library = String(row.parser ?? "");
      const mbPerSec = numOrNull(row.mib_per_sec);
      const medianMs = numOrNull(row.p50_ms);
      if (!dataset || !library || mbPerSec === null || medianMs === null) {
        continue;
      }
      const bucket =
        datasets[dataset] ??
        (datasets[dataset] = { sizeBytes: Number(row.size_bytes) || 0, entries: [] });
      bucket.entries.push({
        library,
        mbPerSec,
        medianMs,
        rssMB: numOrNull(row.peak_rss_delta_mib),
      });
    }

    for (const bucket of Object.values(datasets)) {
      bucket.entries.sort((a, b) => b.mbPerSec - a.mbPerSec);
    }
    if (Object.keys(datasets).length > 0) {
      operations.push({ id: spec.id, label: spec.label, datasets });
    }
  }

  return {
    id,
    label,
    runtime,
    engine,
    csvUrl: `https://github.com/CyrusNuevoDia/supacsv/blob/master/${csvRelPath}`,
    operations,
  };
}

function parsePyTarget(
  id: "python" | "pyodide",
  label: string,
  runtime: string,
  engine: string,
  csvRelPath: string,
  raw: string
): TargetBenchmarks {
  const rows = parseCSV(raw, { header: true, cast: true }) as Array<Record<string, unknown>>;
  const operations: Array<BenchmarkOperationData> = [];

  for (const spec of PY_OP_SPECS) {
    const datasets: Record<string, BenchmarkDatasetBucket> = {};
    for (const row of rows) {
      if (row.mode !== spec.mode) {
        continue;
      }
      const dataset = String(row.dataset ?? "");
      const library = String(row.library ?? "");
      const mbPerSec = numOrNull(row.mib_per_s);
      const medianMs = numOrNull(row.median_ms);
      if (!dataset || !library || mbPerSec === null || medianMs === null) {
        continue;
      }
      const bucket =
        datasets[dataset] ??
        (datasets[dataset] = { sizeBytes: Number(row.size_bytes) || 0, entries: [] });
      bucket.entries.push({
        library,
        mbPerSec,
        medianMs,
        rssMB: numOrNull(row.peak_rss_delta_mib),
      });
    }

    for (const bucket of Object.values(datasets)) {
      bucket.entries.sort((a, b) => b.mbPerSec - a.mbPerSec);
    }
    if (Object.keys(datasets).length > 0) {
      operations.push({ id: spec.id, label: spec.label, datasets });
    }
  }

  return {
    id,
    label,
    runtime,
    engine,
    csvUrl: `https://github.com/CyrusNuevoDia/supacsv/blob/master/${csvRelPath}`,
    operations,
  };
}

let cachedMap: Record<StaticTargetId, TargetBenchmarks> | null = null;

export function getTargetBenchmarks(id: StaticTargetId): TargetBenchmarks {
  if (!cachedMap) {
    // Dogfood supacsv/sync to parse the bundled benchmark CSVs on demand.
    cachedMap = {
      node: parseTsTarget(
        "node",
        "Node",
        "JavaScript with WebAssembly SIMD128 and worker_threads",
        "ts/benchmarks/node.csv",
        nodeCsv
      ),
      bun: parseTsTarget(
        "bun",
        "Bun",
        "JavaScript with WebAssembly SIMD128 and worker_threads",
        "ts/benchmarks/bun.csv",
        bunCsv
      ),
      workerd: parseTsTarget(
        "workerd",
        "Workerd",
        "JavaScript with static WebAssembly SIMD128",
        "ts/benchmarks/workerd.csv",
        workerdCsv
      ),
      python: parsePyTarget(
        "python",
        "Python",
        "CPython 3.15.2 on Apple M3 Max",
        "Native Rust SIMD extension via PyO3",
        "py/benchmarks/cpython.csv",
        cpythonCsv
      ),
      pyodide: parsePyTarget(
        "pyodide",
        "Pyodide",
        "Pyodide WebAssembly (wasm32-emscripten)",
        "Rust compiled to WebAssembly SIMD128 with zero dependencies",
        "py/benchmarks/pyodide.csv",
        pyodideCsv
      ),
    };
  }
  return cachedMap[id];
}

const DATASET_LABELS: Record<string, string> = {
  "iot-numeric-dense.csv": "IoT numeric",
  "airports.csv": "Airports",
  "crm-multiline-crlf.csv": "CRM multiline",
  "telemetry-wide-120cols.csv": "Wide 120-column",
  "i18n-catalog-utf8.csv": "i18n UTF-8",
  "titanic.csv": "Titanic",
  "titanic.tsv": "Titanic TSV",
  "customers-1000000.csv": "Customers 1M",
  "customers-10000000.csv": "Customers 10M",
};

const DATASET_ORDER = [
  "iot-numeric-dense.csv",
  "crm-multiline-crlf.csv",
  "airports.csv",
  "telemetry-wide-120cols.csv",
  "i18n-catalog-utf8.csv",
  "customers-1000000.csv",
  "customers-10000000.csv",
  "titanic.csv",
  "titanic.tsv",
];

export function formatDatasetLabel(filename: string): string {
  return DATASET_LABELS[filename] ?? filename.replace(/\.(csv|tsv)$/i, "");
}

export function sortDatasetNames(names: Array<string>): Array<string> {
  return [...names].sort((a, b) => {
    const ia = DATASET_ORDER.indexOf(a);
    const ib = DATASET_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) {
      return a.localeCompare(b);
    }
    if (ia === -1) {
      return 1;
    }
    if (ib === -1) {
      return -1;
    }
    return ia - ib;
  });
}

export function formatSizeMB(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}\u00A0GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)}\u00A0MB`;
  }
  return `${(bytes / 1024).toFixed(0)}\u00A0KB`;
}

export function formatThroughput(mbPerSec: number): string {
  if (mbPerSec >= 1000) {
    return `${Math.round(mbPerSec).toLocaleString()}\u00A0MB/s`;
  }
  if (mbPerSec >= 100) {
    return `${mbPerSec.toFixed(0)}\u00A0MB/s`;
  }
  return `${mbPerSec.toFixed(1)}\u00A0MB/s`;
}

export function formatLatency(ms: number): string {
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}\u00A0s`;
  }
  if (ms >= 100) {
    return `${Math.round(ms)}\u00A0ms`;
  }
  if (ms >= 10) {
    return `${ms.toFixed(1)}\u00A0ms`;
  }
  return `${ms.toFixed(2)}\u00A0ms`;
}

export function isSupacsvEntry(library: string): boolean {
  return library.toLowerCase().startsWith("supacsv");
}

export function getSnippetForOperation(
  targetId: StaticTargetId,
  opId: string,
  dataset: string
): string {
  if (targetId === "python" || targetId === "pyodide") {
    switch (opId) {
      case "dict_reader":
        return `import supacsv\nrows = supacsv.load("${dataset}")`;
      case "reader":
        return `import supacsv\nrows = supacsv.load("${dataset}", header=False)`;
      case "stream_dict":
        return `import supacsv\nfor row in supacsv.stream.load("${dataset}"):\n    process(row)`;
      case "stream_reader":
        return `import supacsv\nfor row in supacsv.stream.load("${dataset}", header=False):\n    process(row)`;
      case "write_dicts":
        return `import supacsv\ncsv_text = supacsv.dumps(rows)`;
      case "stream_write_dicts":
        return `import supacsv\nfor chunk in supacsv.stream.dumps(rows):\n    out.write(chunk)`;
      default:
        return `import supacsv\nrows = supacsv.load("${dataset}")`;
    }
  }

  switch (opId) {
    case "parse-typed":
      return `import { parse } from "supacsv";\nconst rows = await parse(input);`;
    case "parse-raw":
      return `import { parse } from "supacsv";\nconst rows = await parse(input, { cast: false });`;
    case "stream-parse":
      return `import { stream } from "supacsv";\nfor await (const row of stream.parse(input, { cast: false })) {\n  process(row);\n}`;
    case "bytes":
      return `import { bytes } from "supacsv";\nconst encoded = await bytes(rows);`;
    case "stream-bytes":
      return `import { stream } from "supacsv";\nfor await (const chunk of stream.bytes(rows)) {\n  await writer.write(chunk);\n}`;
    case "columnar":
      return `import { parse } from "supacsv";\nconst cols = await parse(input, { layout: "columns" });`;
    default:
      return `import { parse } from "supacsv";\nconst rows = await parse(input);`;
  }
}
