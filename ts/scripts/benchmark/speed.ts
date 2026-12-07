/**
 * Mitata throughput runner for Bun and Node.
 *
 * Usage:
 *   bun run scripts/benchmark/speed.ts [filter] [--lib a,b,c|*] [--json <path>] [--quiet]
 *   node scripts/benchmark/speed.ts [filter] [--lib a,b,c|*] [--json <path>] [--quiet]
 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { parse as denoParse, stringify as denoStringify } from "@std/csv";
import csvParser from "csv-parser";
import { parse as csvSyncParse, stringify as csvSyncStringify } from "csv/sync";
import { autoType, csvFormat, csvParse, csvParseRows, tsvFormat, tsvParse, tsvParseRows } from "d3-dsv";
import { parseString as fastCsvParseString, writeToString as fastCsvWriteToString } from "fast-csv";
import { do_not_optimize, measure } from "mitata";
import neatCsv from "neat-csv";
import pl from "nodejs-polars";
import Papa from "papaparse";
import type { parse as csvParseFn, stringify as csvStringifyFn } from "../../src/index";
import type { parse as parallelParseFn, terminateWorkers as terminateWorkersFn } from "../../src/parallel/threads";

interface CSVModule {
  parse: typeof csvParseFn;
  stringify: typeof csvStringifyFn;
}

interface ParallelModule {
  parse: typeof parallelParseFn;
  terminateWorkers: typeof terminateWorkersFn;
}

interface PolarsReadOpts {
  sep: string;
  hasHeader: boolean;
  inferSchemaLength?: number;
}

const distEntry = new URL("../../dist/index.mjs", import.meta.url).href;
const CSV = (await import(distEntry)) as CSVModule;
const parallelEntry = new URL("../../dist/parallel-threads.mjs", import.meta.url).href;
const { parse: parallelParse, terminateWorkers } = (await import(parallelEntry)) as ParallelModule;

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const DATASETS_DIR = path.join(REPO_ROOT, "datasets");

// Parse CLI args: [filter] [--lib a,b,c|*] [--json <path>] [--quiet]
let filterArg: string | undefined;
let jsonOutPath: string | undefined;
let libFilterRaw: string | undefined;
let quiet = false;
const rawArgs = process.argv.slice(2);
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]!;
  if (arg === "--json" && i + 1 < rawArgs.length) {
    jsonOutPath = rawArgs[++i]!;
  } else if (arg === "--lib" && i + 1 < rawArgs.length) {
    libFilterRaw = rawArgs[++i]!;
  } else if (arg.startsWith("--lib=")) {
    libFilterRaw = arg.slice(6);
  } else if (arg === "--quiet") {
    quiet = true;
  } else if (!arg.startsWith("-")) {
    filterArg = arg.toLowerCase();
  }
}

const LIB_ALIASES = new Map<string, string>([
  ["supacsv", "supacsv"],
  ["supacsv/parallel", "supacsv"],
  ["csvjs", "supacsv"],
  ["csvjs-wasm", "supacsv"],
  ["csvjs-str", "supacsv"],
  ["papa", "papaparse"],
  ["papaparse", "papaparse"],
  ["d3", "d3-dsv"],
  ["d3-dsv", "d3-dsv"],
  ["stdcsv", "@std/csv"],
  ["@std/csv", "@std/csv"],
  ["csv", "csv"],
  ["csvsync", "csv"],
  ["csv (sync)", "csv"],
  ["csv (sync cast: true)", "csv"],
  ["fastcsv", "fast-csv"],
  ["fast-csv", "fast-csv"],
  ["csvparser", "csv-parser"],
  ["csv-parser", "csv-parser"],
  ["neatcsv", "neat-csv"],
  ["neat-csv", "neat-csv"],
  ["polars", "nodejs-polars"],
  ["nodejs-polars", "nodejs-polars"],
  ["nodejs-polars (torecords)", "nodejs-polars"],
]);

function normalizeLib(name: string): string {
  const key = name.trim().toLowerCase();
  return LIB_ALIASES.get(key) ?? key;
}

const allowedLibs: Set<string> | null = (() => {
  if (!libFilterRaw || libFilterRaw.trim() === "*" || libFilterRaw.trim().toLowerCase() === "all") {
    return null;
  }
  return new Set(
    libFilterRaw
      .split(",")
      .map((s) => normalizeLib(s))
      .filter(Boolean)
  );
})();

function isLibEnabled(name: string): boolean {
  if (!allowedLibs) {return true;}
  return allowedLibs.has(normalizeLib(name));
}

function loadOptionalDataset(filename: string): { text: string; bytes: Uint8Array } | null {
  const fullPath = path.join(DATASETS_DIR, filename);
  if (!fs.existsSync(fullPath)) {return null;}
  const text = fs.readFileSync(fullPath, "utf8");
  return { text, bytes: new TextEncoder().encode(text) };
}

function fastCsvParseAll(input: string, delimiter: string, headers: boolean): Promise<Array<unknown>> {
  return new Promise((resolve, reject) => {
    const out: Array<unknown> = [];
    fastCsvParseString(input, { headers, delimiter })
      .on("error", reject)
      .on("data", (row) => out.push(row))
      .on("end", () => resolve(out));
  });
}

function csvParserAll(input: Uint8Array, delimiter: string): Promise<Array<unknown>> {
  return new Promise((resolve, reject) => {
    const out: Array<unknown> = [];
    const s = csvParser({ separator: delimiter });
    s.on("error", reject)
      .on("data", (row) => out.push(row))
      .on("end", () => resolve(out));
    // csv-parser mutates Buffer in place when unescaping; copy per iteration
    s.write(Buffer.from(input));
    s.end();
  });
}

function detectLine(csv: string): "\r\n" | "\n" {
  return csv.includes("\r\n") ? "\r\n" : "\n";
}

interface BenchTask {
  group: string;
  name: string;
  byteSize: number;
  fn: () => unknown;
}

const tasks: Array<BenchTask> = [];

function shouldRunGroup(groupName: string): boolean {
  if (!filterArg) {return true;}
  return groupName.toLowerCase().includes(filterArg);
}

function addTask(groupName: string, name: string, byteSize: number, fn: () => unknown): void {
  if (!isLibEnabled(name)) {return;}
  tasks.push({ group: groupName, name, byteSize, fn });
}

function addParseGroup(
  label: string,
  text: string,
  bytes: Uint8Array,
  delim: "," | "\t",
  opts: { header: boolean; cast: boolean }
) {
  const hLabel = opts.header ? "header: true" : "header: false";
  const cLabel = opts.cast ? "cast: true" : "cast: false";
  const gName = `${label} — parse (${hLabel}, ${cLabel})`;
  if (!shouldRunGroup(gName)) {return;}

  const nl = detectLine(text);
  const size = bytes.byteLength;
  const isTsv = delim === "\t";
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Auto-routing supacsv: < 8 KB decodes to string engine, >= 8 KB uses WASM SIMD128
  addTask(gName, "supacsv", size, () =>
    do_not_optimize(CSV.parse(bytes, { delimiter: delim, newline: nl, header: opts.header, cast: opts.cast }))
  );

  addTask(gName, "PapaParse", size, () =>
    do_not_optimize(
      Papa.parse(text, {
        delimiter: delim,
        newline: nl,
        header: opts.header,
        dynamicTyping: opts.cast,
        skipEmptyLines: true,
      })
    )
  );

  if (opts.header && !opts.cast) {
    addTask(gName, "d3-dsv", size, () =>
      do_not_optimize(isTsv ? tsvParse(text) : csvParse(text))
    );

    addTask(gName, "@std/csv", size, () =>
      do_not_optimize(denoParse(text, { skipFirstRow: true, separator: delim }))
    );

    addTask(gName, "csv (sync)", size, () =>
      do_not_optimize(csvSyncParse(text, { columns: true, delimiter: delim, bom: true }))
    );

    addTask(gName, "fast-csv", size, async () =>
      do_not_optimize(await fastCsvParseAll(text, delim, true))
    );

    addTask(gName, "csv-parser", size, async () =>
      do_not_optimize(await csvParserAll(bytes, delim))
    );

    addTask(gName, "neat-csv", size, async () =>
      do_not_optimize(await neatCsv(Readable.from([Buffer.from(bytes)]), { separator: delim }))
    );

    addTask(gName, "nodejs-polars", size, () =>
      do_not_optimize(pl.readCSV(buf, { sep: delim, inferSchemaLength: 0, hasHeader: true }).toObject())
    );

    addTask(gName, "nodejs-polars (toRecords)", size, () =>
      do_not_optimize(pl.readCSV(buf, { sep: delim, inferSchemaLength: 0, hasHeader: true }).toRecords())
    );
  } else {
    addTask(gName, "d3-dsv", size, () =>
      do_not_optimize(
        opts.header
          ? opts.cast
            ? isTsv
              ? tsvParse(text, autoType)
              : csvParse(text, autoType)
            : isTsv
              ? tsvParse(text)
              : csvParse(text)
          : opts.cast
            ? isTsv
              ? tsvParseRows(text, autoType as never)
              : csvParseRows(text, autoType as never)
            : isTsv
              ? tsvParseRows(text)
              : csvParseRows(text)
      )
    );

    if (!opts.cast) {
      addTask(gName, "@std/csv", size, () =>
        do_not_optimize(denoParse(text, { skipFirstRow: opts.header, separator: delim }))
      );
    }

    addTask(gName, "csv (sync)", size, () =>
      do_not_optimize(csvSyncParse(text, { columns: opts.header, delimiter: delim, cast: opts.cast, bom: true }))
    );

    const polarsOpts: PolarsReadOpts = {
      sep: delim,
      hasHeader: opts.header,
    };
    if (!opts.cast) {polarsOpts.inferSchemaLength = 0;}

    addTask(gName, "nodejs-polars", size, () =>
      do_not_optimize(pl.readCSV(buf, polarsOpts).toObject())
    );

    addTask(gName, "nodejs-polars (toRecords)", size, () =>
      do_not_optimize(pl.readCSV(buf, polarsOpts).toRecords())
    );
  }
}

function addEncodeGroup(label: string, text: string, bytes: Uint8Array, delim: "," | "\t") {
  const gName = `${label} — encode (objects)`;
  if (!shouldRunGroup(gName)) {return;}

  const nl = detectLine(text);
  const rows = CSV.parse<Record<string, unknown>>(text, { delimiter: delim, newline: nl, header: true, cast: true });
  const cols = Object.keys(rows[0]!);
  const size = bytes.byteLength;
  const isTsv = delim === "\t";

  addTask(gName, "supacsv", size, () =>
    do_not_optimize(CSV.stringify(rows, { header: true, delimiter: delim, newline: "\n" }))
  );

  addTask(gName, "PapaParse", size, () =>
    do_not_optimize(Papa.unparse(rows, { header: true, delimiter: delim, newline: "\n" }))
  );

  addTask(gName, "d3-dsv", size, () =>
    do_not_optimize(isTsv ? tsvFormat(rows) : csvFormat(rows))
  );

  addTask(gName, "@std/csv", size, () =>
    do_not_optimize(denoStringify(rows, { columns: cols, separator: delim }))
  );

  addTask(gName, "csv (sync)", size, () =>
    do_not_optimize(csvSyncStringify(rows, { header: true, delimiter: delim }))
  );

  addTask(gName, "fast-csv", size, async () =>
    do_not_optimize(await fastCsvWriteToString(rows, { headers: true, delimiter: delim }))
  );

  addTask(gName, "nodejs-polars", size, () =>
    do_not_optimize(pl.DataFrame(rows).writeCSV({ separator: delim }).toString("utf8"))
  );
}

function addColumnarGroup(label: string, bytes: Uint8Array, delim: "," | "\t") {
  const gName = `${label} — columnar (cast: true)`;
  if (!shouldRunGroup(gName)) {return;}

  const size = bytes.byteLength;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  addTask(gName, "supacsv/parallel", size, async () =>
    do_not_optimize(await parallelParse(bytes, { delimiter: delim, layout: "columns", cast: true }))
  );

  addTask(gName, "nodejs-polars", size, () =>
    do_not_optimize(pl.readCSV(buf, { sep: delim, hasHeader: true }))
  );
}

// Hardened benchmark roster shown in BENCHMARKS.md & SVG charts
const datasets: Array<{
  file: string;
  label: string;
  delim: "," | "\t";
  columnar?: boolean;
}> = [
  { file: "titanic.csv", label: "titanic.csv (59 KB)", delim: "," },
  { file: "titanic.tsv", label: "titanic.tsv (57 KB)", delim: "\t" },
  { file: "airports.csv", label: "airports.csv (12.2 MB)", delim: "," },
  { file: "i18n-catalog-utf8.csv", label: "i18n-catalog-utf8.csv (15.9 MB)", delim: "," },
  { file: "crm-multiline-crlf.csv", label: "crm-multiline-crlf.csv (14.9 MB)", delim: "," },
  { file: "telemetry-wide-120cols.csv", label: "telemetry-wide-120cols.csv (17.8 MB)", delim: "," },
  { file: "iot-numeric-dense.csv", label: "iot-numeric-dense.csv (18.5 MB)", delim: ",", columnar: true },
];

for (const ds of datasets) {
  const loaded = loadOptionalDataset(ds.file);
  if (!loaded) {
    console.log(`Note: ${ds.file} in datasets/ is missing; run \`bun run datasets/prepare.ts\` first.`);
    continue;
  }
  addParseGroup(ds.label, loaded.text, loaded.bytes, ds.delim, { header: true, cast: false });
  addParseGroup(ds.label, loaded.text, loaded.bytes, ds.delim, { header: true, cast: true });
  addParseGroup(ds.label, loaded.text, loaded.bytes, ds.delim, { header: false, cast: false });
  addParseGroup(ds.label, loaded.text, loaded.bytes, ds.delim, { header: false, cast: true });
  addEncodeGroup(ds.label, loaded.text, loaded.bytes, ds.delim);
  if (ds.columnar) {
    addColumnarGroup(ds.label, loaded.bytes, ds.delim);
  }
}

const isBun = (globalThis as Record<string, unknown>).Bun !== undefined;
const runtimeLabel = isBun
  ? `Bun ${(globalThis as { Bun: { version: string } }).Bun.version} (JavaScriptCore)`
  : `Node ${process.version} (V8)`;

if (!quiet) {
  console.log(`\nRuntime: ${runtimeLabel} | arch: ${process.arch}`);
}

interface ExportRow {
  group: string;
  name: string;
  byteSize: number;
  p50Ns: number;
  avgNs: number;
  minNs: number;
  maxNs: number;
  mbPerSec: number;
}

const rows: Array<ExportRow> = [];
let curGroup = "";

for (const task of tasks) {
  const isLarge = task.byteSize >= 1024 * 1024;
  const stats = await measure(
    task.fn,
    isLarge
      ? {
          min_cpu_time: 180e6, // 180 ms
          warmup_samples: 2,
          min_samples: 5,
          max_samples: 25,
        }
      : {
          // Small files (< 1 MB) need full CPU time so V8/JSC JIT tiers up before sampling
          min_cpu_time: 250e6, // 250 ms
          warmup_samples: 2,
          min_samples: 12,
        }
  );
  const mb = task.byteSize / (1024 * 1024);
  const mbPerSec = mb / (stats.p50 / 1e9);
  rows.push({
    group: task.group,
    name: task.name,
    byteSize: task.byteSize,
    p50Ns: stats.p50,
    avgNs: stats.avg,
    minNs: stats.min,
    maxNs: stats.max,
    mbPerSec,
  });
  if (!quiet) {
    if (task.group !== curGroup) {
      curGroup = task.group;
      console.log(`\n${curGroup}`);
    }
    const ms = stats.p50 / 1e6;
    console.log(
      `  ${task.name.padEnd(26)} ${mbPerSec.toFixed(1).padStart(7)} MB/s  (${ms.toFixed(3).padStart(9)} ms p50)`
    );
  }
}

await terminateWorkers();

if (jsonOutPath) {
  fs.writeFileSync(jsonOutPath, JSON.stringify({ runtime: runtimeLabel, results: rows }, null, 2));
}
