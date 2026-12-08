/**
 * Mitata throughput runner for Bun and Node.
 *
 * Usage:
 *   bun run scripts/benchmark/speed.ts [filter] [--lib a,b,c|*] [--json <path>] [--quiet] [--fresh|--no-cache]
 *   node scripts/benchmark/speed.ts [filter] [--lib a,b,c|*] [--json <path>] [--quiet] [--fresh|--no-cache]
 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { parse as denoParse, stringify as denoStringify, CsvStringifyStream } from "@std/csv";
import { defineCommand, runMain } from "citty";
import { stringify as csvStreamStringify } from "csv";
import csvParser from "csv-parser";
import { parse as csvSyncParse, stringify as csvSyncStringify } from "csv/sync";
import {
  autoType,
  csvFormat,
  csvFormatBody,
  csvParse,
  csvParseRows,
  tsvFormat,
  tsvFormatBody,
  tsvParse,
  tsvParseRows,
} from "d3-dsv";
import {
  parseString as fastCsvParseString,
  write as fastCsvWrite,
  writeToBuffer as fastCsvWriteToBuffer,
} from "fast-csv";
import { do_not_optimize, measure } from "mitata";
import neatCsv from "neat-csv";
import pl from "nodejs-polars";
import Papa from "papaparse";
import type {
  bytes as csvBytesFn,
  parse as csvParseFn,
  stream as csvStreamFn,
  terminatePool as terminatePoolFn,
} from "../../src/index";
import type { parse as syncParseFn } from "../../src/sync";
import type { CacheKey, CacheModule } from "./cache";

const {
  DATASETS_DIR,
  getDatasetStat,
  getHarnessHash,
  getJsRuntimeInfo,
  getLibFingerprint,
  readCache,
  writeCache,
} = (await import(new URL("./cache.ts", import.meta.url).href)) as CacheModule;

interface CSVModule {
  parse: typeof csvParseFn;
  bytes: typeof csvBytesFn;
  stream: typeof csvStreamFn;
  terminatePool: typeof terminatePoolFn;
}

interface SyncCSVModule {
  parse: typeof syncParseFn;
}

interface PolarsReadOpts {
  sep: string;
  hasHeader: boolean;
  inferSchemaLength?: number;
}

interface LoadedDataset {
  text: string;
  bytes: Uint8Array;
  buf: Buffer;
  nl: "\r\n" | "\n";
  encodeRows?: Array<Record<string, unknown>>;
  encodeCols?: Array<string>;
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

interface BenchTask {
  dataset: string;
  datasetPath: string;
  operation: "parse" | "bytes" | "stream.bytes" | "columnar";
  header: boolean;
  cast: boolean | null;
  group: string;
  name: string;
  byteSize: number;
  buildFn: () => () => unknown;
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

const utf8Encoder = new TextEncoder();
const STREAM_ENCODE_CHUNK_ROWS = 2000;

function streamByteLen(chunk: string | Uint8Array): number {
  return typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
}

function fastCsvStreamBytes(rows: Array<Record<string, unknown>>, delimiter: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let total = 0;
    fastCsvWrite(rows, { headers: true, delimiter })
      .on("data", (chunk: string | Buffer) => {
        total += streamByteLen(chunk);
      })
      .on("end", () => resolve(total))
      .on("error", reject);
  });
}

function csvStreamBytes(rows: Array<Record<string, unknown>>, delimiter: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let total = 0;
    csvStreamStringify(rows, { header: true, delimiter })
      .on("data", (chunk: string | Buffer) => {
        total += streamByteLen(chunk);
      })
      .on("end", () => resolve(total))
      .on("error", reject);
  });
}

async function denoStreamBytes(
  rows: Array<Record<string, unknown>>,
  columns: Array<string>,
  delimiter: string
): Promise<number> {
  let idx = 0;
  const reader = new ReadableStream<Record<string, unknown>>({
    pull(ctrl) {
      const end = Math.min(idx + STREAM_ENCODE_CHUNK_ROWS, rows.length);
      while (idx < end) {
        ctrl.enqueue(rows[idx++]);
      }
      if (idx >= rows.length) {
        ctrl.close();
      }
    },
  })
    .pipeThrough(new CsvStringifyStream({ columns, separator: delimiter }) as never)
    .pipeThrough(new TextEncoderStream())
    .getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {break;}
    total += value.byteLength;
  }
  return total;
}

function papaStreamBytes(rows: Array<Record<string, unknown>>, delimiter: string): number {
  let total = 0;
  for (let start = 0; start < rows.length; start += STREAM_ENCODE_CHUNK_ROWS) {
    const slice = rows.slice(start, start + STREAM_ENCODE_CHUNK_ROWS);
    const text = Papa.unparse(slice, { header: start === 0, delimiter, newline: "\n" });
    total += utf8Encoder.encode(start === 0 ? text : `\n${text}`).byteLength;
  }
  return total;
}

function d3StreamBytes(rows: Array<Record<string, unknown>>, isTsv: boolean): number {
  let total = 0;
  for (let start = 0; start < rows.length; start += STREAM_ENCODE_CHUNK_ROWS) {
    const slice = rows.slice(start, start + STREAM_ENCODE_CHUNK_ROWS);
    const text =
      start === 0
        ? isTsv
          ? tsvFormat(slice)
          : csvFormat(slice)
        : `\n${isTsv ? tsvFormatBody(slice) : csvFormatBody(slice)}`;
    total += utf8Encoder.encode(text).byteLength;
  }
  return total;
}

// Hardened benchmark roster shown in BENCHMARKS.md & SVG charts
const DATASETS: Array<{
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

const main = defineCommand({
  meta: {
    name: "speed",
    description: "Mitata throughput benchmark runner for Bun and Node",
  },
  args: {
    filter: {
      type: "positional",
      description: "Optional substring filter for benchmark groups",
      required: false,
    },
    lib: {
      type: "string",
      description: "Comma-separated libraries to run (or '*' / 'all')",
      valueHint: "a,b,c|all",
    },
    json: {
      type: "string",
      description: "Write JSON benchmark results to path",
      valueHint: "path",
    },
    quiet: {
      type: "boolean",
      default: false,
      description: "Suppress console table output",
    },
    fresh: {
      type: "boolean",
      default: false,
      description: "Bypass cache reads and overwrite cached entries",
    },
    cache: {
      type: "boolean",
      default: true,
      description: "Use benchmark result cache",
      negativeDescription: "Bypass cache reads and overwrite cached entries",
    },
  },
  async run({ args }) {
    const filterArg = args.filter ? args.filter.toLowerCase() : undefined;
    const jsonOutPath = args.json;
    const libFilterRaw = args.lib;
    const quiet = Boolean(args.quiet);
    const fresh = Boolean(args.fresh) || args.cache === false;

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

    const isLibEnabled = (name: string): boolean => {
      if (!allowedLibs) {return true;}
      return allowedLibs.has(normalizeLib(name));
    };

    const shouldRunGroup = (groupName: string): boolean => {
      if (!filterArg) {return true;}
      return groupName.toLowerCase().includes(filterArg);
    };

    const distEntry = new URL("../../dist/index.mjs", import.meta.url).href;
    const CSV = (await import(distEntry)) as CSVModule;
    const syncEntry = new URL("../../dist/sync.mjs", import.meta.url).href;
    const syncCSV = (await import(syncEntry)) as SyncCSVModule;

    const datasetCache = new Map<string, LoadedDataset>();
    const loadDataset = (fullPath: string): LoadedDataset => {
      const existing = datasetCache.get(fullPath);
      if (existing) {return existing;}
      const text = fs.readFileSync(fullPath, "utf8");
      const bytes = new TextEncoder().encode(text);
      const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const loaded: LoadedDataset = { text, bytes, buf, nl: detectLine(text) };
      datasetCache.set(fullPath, loaded);
      return loaded;
    };

    const getEncodeData = (fullPath: string, delim: "," | "\t") => {
      const loaded = loadDataset(fullPath);
      if (!loaded.encodeRows || !loaded.encodeCols) {
        loaded.encodeRows = syncCSV.parse<Record<string, unknown>>(loaded.text, {
          delimiter: delim,
          newline: loaded.nl,
          header: true,
          cast: true,
        });
        loaded.encodeCols = Object.keys(loaded.encodeRows[0]!);
      }
      return { rows: loaded.encodeRows, cols: loaded.encodeCols };
    };

    const tasks: Array<BenchTask> = [];

    const addTask = (task: BenchTask): void => {
      if (!isLibEnabled(task.name)) {return;}
      tasks.push(task);
    };

    const addParseGroup = (
      dataset: string,
      datasetPath: string,
      byteSize: number,
      label: string,
      delim: "," | "\t",
      opts: { header: boolean; cast: boolean }
    ) => {
      const hLabel = opts.header ? "header: true" : "header: false";
      const cLabel = opts.cast ? "cast: true" : "cast: false";
      const gName = `${label} — parse (${hLabel}, ${cLabel})`;
      if (!shouldRunGroup(gName)) {return;}

      const isTsv = delim === "\t";
      const base = {
        dataset,
        datasetPath,
        operation: "parse" as const,
        header: opts.header,
        cast: opts.cast,
        group: gName,
        byteSize,
      };

      // Auto-routing async supacsv: inline for small inputs, parallel worker_threads for large inputs
      addTask({
        ...base,
        name: "supacsv",
        buildFn: () => {
          const { bytes, nl } = loadDataset(datasetPath);
          return async () =>
            do_not_optimize(await CSV.parse(bytes, { delimiter: delim, newline: nl, header: opts.header, cast: opts.cast }));
        },
      });

      addTask({
        ...base,
        name: "PapaParse",
        buildFn: () => {
          const { text, nl } = loadDataset(datasetPath);
          return () =>
            do_not_optimize(
              Papa.parse(text, {
                delimiter: delim,
                newline: nl,
                header: opts.header,
                dynamicTyping: opts.cast,
                skipEmptyLines: true,
              })
            );
        },
      });

      if (opts.header && !opts.cast) {
        addTask({
          ...base,
          name: "d3-dsv",
          buildFn: () => {
            const { text } = loadDataset(datasetPath);
            return () => do_not_optimize(isTsv ? tsvParse(text) : csvParse(text));
          },
        });

        addTask({
          ...base,
          name: "@std/csv",
          buildFn: () => {
            const { text } = loadDataset(datasetPath);
            return () => do_not_optimize(denoParse(text, { skipFirstRow: true, separator: delim }));
          },
        });

        addTask({
          ...base,
          name: "csv (sync)",
          buildFn: () => {
            const { text } = loadDataset(datasetPath);
            return () => do_not_optimize(csvSyncParse(text, { columns: true, delimiter: delim, bom: true }));
          },
        });

        addTask({
          ...base,
          name: "fast-csv",
          buildFn: () => {
            const { text } = loadDataset(datasetPath);
            return async () => do_not_optimize(await fastCsvParseAll(text, delim, true));
          },
        });

        addTask({
          ...base,
          name: "csv-parser",
          buildFn: () => {
            const { bytes } = loadDataset(datasetPath);
            return async () => do_not_optimize(await csvParserAll(bytes, delim));
          },
        });

        addTask({
          ...base,
          name: "neat-csv",
          buildFn: () => {
            const { bytes } = loadDataset(datasetPath);
            return async () => do_not_optimize(await neatCsv(Readable.from([Buffer.from(bytes)]), { separator: delim }));
          },
        });

        addTask({
          ...base,
          name: "nodejs-polars",
          buildFn: () => {
            const { buf } = loadDataset(datasetPath);
            return () =>
              do_not_optimize(pl.readCSV(buf, { sep: delim, inferSchemaLength: 0, hasHeader: true }).toObject());
          },
        });

        addTask({
          ...base,
          name: "nodejs-polars (toRecords)",
          buildFn: () => {
            const { buf } = loadDataset(datasetPath);
            return () =>
              do_not_optimize(pl.readCSV(buf, { sep: delim, inferSchemaLength: 0, hasHeader: true }).toRecords());
          },
        });
      } else {
        addTask({
          ...base,
          name: "d3-dsv",
          buildFn: () => {
            const { text } = loadDataset(datasetPath);
            return () =>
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
              );
          },
        });

        if (!opts.cast) {
          addTask({
            ...base,
            name: "@std/csv",
            buildFn: () => {
              const { text } = loadDataset(datasetPath);
              return () => do_not_optimize(denoParse(text, { skipFirstRow: opts.header, separator: delim }));
            },
          });
        }

        addTask({
          ...base,
          name: "csv (sync)",
          buildFn: () => {
            const { text } = loadDataset(datasetPath);
            return () =>
              do_not_optimize(csvSyncParse(text, { columns: opts.header, delimiter: delim, cast: opts.cast, bom: true }));
          },
        });

        const polarsOpts: PolarsReadOpts = {
          sep: delim,
          hasHeader: opts.header,
        };
        if (!opts.cast) {polarsOpts.inferSchemaLength = 0;}

        addTask({
          ...base,
          name: "nodejs-polars",
          buildFn: () => {
            const { buf } = loadDataset(datasetPath);
            return () => do_not_optimize(pl.readCSV(buf, polarsOpts).toObject());
          },
        });

        addTask({
          ...base,
          name: "nodejs-polars (toRecords)",
          buildFn: () => {
            const { buf } = loadDataset(datasetPath);
            return () => do_not_optimize(pl.readCSV(buf, polarsOpts).toRecords());
          },
        });
      }
    };

    const addBytesGroup = (
      dataset: string,
      datasetPath: string,
      byteSize: number,
      label: string,
      delim: "," | "\t"
    ) => {
      const gName = `${label} — bytes (objects)`;
      if (!shouldRunGroup(gName)) {return;}

      const isTsv = delim === "\t";
      const base = {
        dataset,
        datasetPath,
        operation: "bytes" as const,
        header: true,
        cast: null,
        group: gName,
        byteSize,
      };

      addTask({
        ...base,
        name: "supacsv",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return async () => do_not_optimize(await CSV.bytes(rows, { header: true, delimiter: delim, newline: "\n" }));
        },
      });

      addTask({
        ...base,
        name: "PapaParse",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return () =>
            do_not_optimize(utf8Encoder.encode(Papa.unparse(rows, { header: true, delimiter: delim, newline: "\n" })));
        },
      });

      addTask({
        ...base,
        name: "d3-dsv",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return () => do_not_optimize(utf8Encoder.encode(isTsv ? tsvFormat(rows) : csvFormat(rows)));
        },
      });

      addTask({
        ...base,
        name: "@std/csv",
        buildFn: () => {
          const { rows, cols } = getEncodeData(datasetPath, delim);
          return () => do_not_optimize(utf8Encoder.encode(denoStringify(rows, { columns: cols, separator: delim })));
        },
      });

      addTask({
        ...base,
        name: "csv (sync)",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return () => do_not_optimize(utf8Encoder.encode(csvSyncStringify(rows, { header: true, delimiter: delim })));
        },
      });

      addTask({
        ...base,
        name: "fast-csv",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return async () => do_not_optimize(await fastCsvWriteToBuffer(rows, { headers: true, delimiter: delim }));
        },
      });

      addTask({
        ...base,
        name: "nodejs-polars",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return () => do_not_optimize(pl.DataFrame(rows).writeCSV({ separator: delim }));
        },
      });
    };

    const addStreamBytesGroup = (
      dataset: string,
      datasetPath: string,
      byteSize: number,
      label: string,
      delim: "," | "\t"
    ) => {
      const gName = `${label} — stream.bytes (objects)`;
      if (!shouldRunGroup(gName)) {return;}

      const isTsv = delim === "\t";
      const base = {
        dataset,
        datasetPath,
        operation: "stream.bytes" as const,
        header: true,
        cast: null,
        group: gName,
        byteSize,
      };

      addTask({
        ...base,
        name: "supacsv",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return async () => {
            let total = 0;
            for await (const c of CSV.stream.bytes(rows, { header: true, delimiter: delim, newline: "\n" })) {
              total += c.byteLength;
            }
            return do_not_optimize(total);
          };
        },
      });

      addTask({
        ...base,
        name: "PapaParse",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return () => do_not_optimize(papaStreamBytes(rows, delim));
        },
      });

      addTask({
        ...base,
        name: "d3-dsv",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return () => do_not_optimize(d3StreamBytes(rows, isTsv));
        },
      });

      addTask({
        ...base,
        name: "@std/csv",
        buildFn: () => {
          const { rows, cols } = getEncodeData(datasetPath, delim);
          return async () => do_not_optimize(await denoStreamBytes(rows, cols, delim));
        },
      });

      addTask({
        ...base,
        name: "csv",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return async () => do_not_optimize(await csvStreamBytes(rows, delim));
        },
      });

      addTask({
        ...base,
        name: "fast-csv",
        buildFn: () => {
          const { rows } = getEncodeData(datasetPath, delim);
          return async () => do_not_optimize(await fastCsvStreamBytes(rows, delim));
        },
      });
    };

    const addColumnarGroup = (
      dataset: string,
      datasetPath: string,
      byteSize: number,
      label: string,
      delim: "," | "\t"
    ) => {
      const gName = `${label} — columnar (cast: true)`;
      if (!shouldRunGroup(gName)) {return;}

      const base = {
        dataset,
        datasetPath,
        operation: "columnar" as const,
        header: true,
        cast: true,
        group: gName,
        byteSize,
      };

      addTask({
        ...base,
        name: "supacsv",
        buildFn: () => {
          const { bytes } = loadDataset(datasetPath);
          return async () => do_not_optimize(await CSV.parse(bytes, { delimiter: delim, layout: "columns", cast: true }));
        },
      });

      addTask({
        ...base,
        name: "nodejs-polars",
        buildFn: () => {
          const { buf } = loadDataset(datasetPath);
          return () => do_not_optimize(pl.readCSV(buf, { sep: delim, hasHeader: true }));
        },
      });
    };

    for (const ds of DATASETS) {
      const fullPath = path.join(DATASETS_DIR, ds.file);
      if (!fs.existsSync(fullPath)) {
        console.log(`Note: ${ds.file} in datasets/ is missing; run \`bun run datasets/prepare.ts\` first.`);
        continue;
      }
      const byteSize = fs.statSync(fullPath).size;
      addParseGroup(ds.file, fullPath, byteSize, ds.label, ds.delim, { header: true, cast: false });
      addParseGroup(ds.file, fullPath, byteSize, ds.label, ds.delim, { header: true, cast: true });
      addParseGroup(ds.file, fullPath, byteSize, ds.label, ds.delim, { header: false, cast: false });
      addParseGroup(ds.file, fullPath, byteSize, ds.label, ds.delim, { header: false, cast: true });
      addBytesGroup(ds.file, fullPath, byteSize, ds.label, ds.delim);
      addStreamBytesGroup(ds.file, fullPath, byteSize, ds.label, ds.delim);
      if (ds.columnar) {
        addColumnarGroup(ds.file, fullPath, byteSize, ds.label, ds.delim);
      }
    }

    const { runtime, runtimeVersion, runtimeLabel } = getJsRuntimeInfo();
    const harnessHash = getHarnessHash([path.join(import.meta.dirname, "speed.ts")]);

    if (!quiet) {
      console.log(`\nRuntime: ${runtimeLabel} | arch: ${process.arch}`);
    }

    const rows: Array<ExportRow> = [];
    let curGroup = "";

    for (const task of tasks) {
      const cacheKey: CacheKey = {
        runtime,
        runtimeVersion,
        arch: process.arch,
        platform: process.platform,
        operation: task.operation,
        dataset: task.dataset,
        datasetStat: getDatasetStat(task.datasetPath),
        header: task.header,
        cast: task.cast,
        lib: task.name,
        libFingerprint: getLibFingerprint(task.name, { sourceMode: "dist" }),
        harnessHash,
      };

      let row: ExportRow | null = fresh ? null : readCache<ExportRow>(cacheKey);
      let fromCache = row !== null;

      if (!row) {
        fromCache = false;
        const fn = task.buildFn();
        const isLarge = task.byteSize >= 1024 * 1024;
        const stats = await measure(
          fn,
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
        row = {
          group: task.group,
          name: task.name,
          byteSize: task.byteSize,
          p50Ns: stats.p50,
          avgNs: stats.avg,
          minNs: stats.min,
          maxNs: stats.max,
          mbPerSec,
        };
        writeCache(cacheKey, row);
      }

      rows.push(row);
      if (!quiet) {
        if (task.group !== curGroup) {
          curGroup = task.group;
          console.log(`\n${curGroup}`);
        }
        const ms = row.p50Ns / 1e6;
        const tag = fromCache ? "  (cached)" : "";
        console.log(
          `  ${task.name.padEnd(26)} ${row.mbPerSec.toFixed(1).padStart(7)} MB/s  (${ms.toFixed(3).padStart(9)} ms p50)${tag}`
        );
      }
    }

    await CSV.terminatePool();

    if (jsonOutPath) {
      fs.writeFileSync(jsonOutPath, JSON.stringify({ runtime: runtimeLabel, results: rows }, null, 2));
    }
  },
});

await runMain(main);
