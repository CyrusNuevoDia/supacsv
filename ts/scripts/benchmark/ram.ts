/**
 * Isolated Peak RSS Δ probe for Bun and Node.
 *
 * Usage:
 *   bun run scripts/benchmark/ram.ts <filename> <lib> [--stream|--bytes|--stream-bytes|--columnar] [--cast] [--no-header] [--adaptive] [--fresh|--no-cache]
 *   node --expose-gc scripts/benchmark/ram.ts <filename> <lib> [--stream|--bytes|--stream-bytes|--columnar] [--cast] [--no-header] [--adaptive] [--fresh|--no-cache]
 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { defineCommand, runMain } from "citty";
import type { bytes as csvBytes, parse as csvParse, stream as csvStream, terminatePool as terminatePoolFn } from "../../src/index";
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
  parse: typeof csvParse;
  bytes: typeof csvBytes;
  stream: typeof csvStream;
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

function parsePositiveInt(raw: string | undefined, def: number): number {
  if (raw === undefined) {return def;}
  const v = Number(raw);
  if (Number.isFinite(v) && v >= 0) {return Math.floor(v);}
  return def;
}

function detectLineFromHead(p: string): "\r\n" | "\n" {
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    const head = buf.subarray(0, n).toString("utf8");
    return head.includes("\r\n") ? "\r\n" : "\n";
  } finally {
    fs.closeSync(fd);
  }
}

function forceGC(): void {
  const bunGlobal = (globalThis as Record<string, unknown>).Bun as
    | { gc?: (force: boolean) => void; shrink?: () => void }
    | undefined;
  if (bunGlobal?.gc) {
    bunGlobal.gc(true);
    bunGlobal.shrink?.();
    return;
  }
  const gcFn = (globalThis as Record<string, unknown>).gc as (() => void) | undefined;
  if (gcFn) {gcFn();}
}

async function settleMemory(): Promise<void> {
  // Yield a macrotask so JSC's conservative stack scanner drops dead setup frames before baseline RSS.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 20);
  });
  forceGC();
}

async function loadCSV(): Promise<CSVModule> {
  const distEntry = new URL("../../dist/index.mjs", import.meta.url).href;
  return (await import(distEntry)) as CSVModule;
}

async function loadSyncCSV(): Promise<SyncCSVModule> {
  const syncEntry = new URL("../../dist/sync.mjs", import.meta.url).href;
  return (await import(syncEntry)) as SyncCSVModule;
}

const toMB = (n: number) => Number((n / 1_048_576).toFixed(2));
const utf8Encoder = new TextEncoder();
const STREAM_ENCODE_CHUNK_ROWS = 2000;

function streamByteLen(chunk: string | Uint8Array): number {
  return typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
}

const main = defineCommand({
  meta: {
    name: "ram",
    description: "Isolated Peak RSS Δ and streaming probe for Bun and Node",
  },
  args: {
    filename: {
      type: "positional",
      description: "Dataset filename in datasets/ (e.g. titanic.csv)",
      required: true,
    },
    lib: {
      type: "positional",
      description: "Library key (supacsv|supacsv/parallel|papa|d3|stdcsv|csvsync|fastcsv|csvparser|neatcsv|polars)",
      required: true,
    },
    stream: {
      type: "boolean",
      default: false,
      description: "Run timed streaming parse probe",
    },
    bytes: {
      type: "boolean",
      default: false,
      description: "Run whole-input UTF-8 bytes encode RSS probe",
    },
    "stream-bytes": {
      type: "boolean",
      default: false,
      description: "Run streaming UTF-8 bytes encode RSS probe",
    },
    encode: {
      type: "boolean",
      default: false,
      description: "Alias for --bytes",
    },
    columnar: {
      type: "boolean",
      default: false,
      description: "Run parallel columnar RSS probe",
    },
    adaptive: {
      type: "boolean",
      default: false,
      description: "Use adaptive sample counts in streaming mode",
    },
    cast: {
      type: "boolean",
      default: false,
      description: "Enable type autocasting",
    },
    header: {
      type: "boolean",
      default: true,
      description: "Parse first row as header",
      negativeDescription: "Treat all rows as data (no header)",
    },
    samples: {
      type: "string",
      default: "1",
      description: "Number of timed samples in non-adaptive streaming mode",
      valueHint: "n",
    },
    warmups: {
      type: "string",
      default: "0",
      description: "Number of warmup passes in non-adaptive streaming mode",
      valueHint: "n",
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
    const file = args.filename;
    const rawLib = args.lib;
    const isStream = Boolean(args.stream);
    const isStreamBytes = Boolean(args["stream-bytes"]);
    const isBytes = Boolean(args.bytes) || Boolean(args.encode);
    const isColumnar = Boolean(args.columnar);
    const isAdaptive = Boolean(args.adaptive);
    const isCast = Boolean(args.cast);
    const useHeader = args.header !== false;
    const streamSamples = parsePositiveInt(args.samples, 1);
    const streamWarmups = parsePositiveInt(args.warmups, 0);
    const fresh = Boolean(args.fresh) || args.cache === false;

    // Normalize aliases while preserving original lib label in JSON output for chart compatibility
    const lib = rawLib === "csvjs-wasm" || rawLib === "csvjs-str" || rawLib === "supacsv/parallel" ? "supacsv" : rawLib;
    const outLib = rawLib;

    const fullPath = path.join(DATASETS_DIR, file);
    const { runtime, runtimeVersion } = getJsRuntimeInfo();
    const isEncodeOp = isBytes || isStreamBytes;
    const operation = isStream
      ? "stream.parse"
      : isColumnar
        ? "columnar"
        : isStreamBytes
          ? "stream.bytes"
          : isBytes
            ? "bytes"
            : "in-memory";

    const cacheKey: CacheKey = {
      runtime,
      runtimeVersion,
      arch: process.arch,
      platform: process.platform,
      operation,
      dataset: file,
      datasetStat: getDatasetStat(fullPath),
      header: isColumnar || isEncodeOp ? true : useHeader,
      cast: isEncodeOp ? null : isColumnar ? true : isCast,
      lib: outLib,
      libFingerprint: getLibFingerprint(outLib, { sourceMode: "dist" }),
      harnessHash: getHarnessHash([path.join(import.meta.dirname, "ram.ts")]),
      extra: isStream
        ? isAdaptive
          ? { adaptive: true }
          : { adaptive: false, samples: streamSamples, warmups: streamWarmups }
        : undefined,
    };

    if (!fresh) {
      const cached = readCache<Record<string, unknown>>(cacheKey);
      if (cached) {
        console.log(JSON.stringify(cached));
        return;
      }
    }

    const delim = file.endsWith(".tsv") ? "\t" : ",";
    const isTsv = delim === "\t";
    const fileSize = fs.statSync(fullPath).size;
    const nl = detectLineFromHead(fullPath);

    // Warm up ONLY the active library on a tiny 2-row sample BEFORE GC & baseMem
    const tinyStr = isTsv ? 'a\tb\n"x\t1"\t2\n' : 'a,b\n"x,1",2\n';
    const tinyWasmBytes = new TextEncoder().encode("a".repeat(9000) + delim + 'b\n"x",2\n');

    if (isStream) {
      let runStreamPass: () => Promise<number>;

      if (lib === "supacsv") {
        const CSV = await loadCSV();
        CSV.stream.parse([tinyWasmBytes], { delimiter: delim, newline: "\n", header: useHeader, cast: isCast }, () => {});
        runStreamPass = async () => {
          let count = 0;
          await CSV.stream.parse(
            fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 }),
            { delimiter: delim, newline: nl, header: useHeader, cast: isCast },
            () => {
              count++;
            }
          );
          return count;
        };
      } else if (lib === "papa") {
        const { default: Papa } = await import("papaparse");
        Papa.parse(tinyStr, { delimiter: delim, newline: "\n", header: useHeader, dynamicTyping: isCast });
        runStreamPass = async () => {
          let count = 0;
          await new Promise<void>((resolve, reject) => {
            Papa.parse(fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 }), {
              delimiter: delim,
              newline: nl,
              header: useHeader,
              dynamicTyping: isCast,
              skipEmptyLines: true,
              chunk: (r: { data: Array<unknown> }) => {
                count += r.data.length;
              },
              complete: () => resolve(),
              error: reject,
            });
          });
          return count;
        };
      } else if (lib === "d3") {
        const d3 = await import("d3-dsv");
        const parseD3 = (src: string) =>
          useHeader
            ? isCast
              ? isTsv ? d3.tsvParse(src, d3.autoType) : d3.csvParse(src, d3.autoType)
              : isTsv ? d3.tsvParse(src) : d3.csvParse(src)
            : isCast
              ? isTsv ? d3.tsvParseRows(src, d3.autoType as never) : d3.csvParseRows(src, d3.autoType as never)
              : isTsv ? d3.tsvParseRows(src) : d3.csvParseRows(src);
        parseD3(tinyStr);
        runStreamPass = async () => {
          let count = 0;
          const text = fs.readFileSync(fullPath, "utf8");
          const conv = (row: unknown) => {
            if (isCast) {(d3.autoType as (r: unknown) => unknown)(row);}
            count++;
            return null;
          };
          if (useHeader) {
            if (isTsv) {d3.tsvParse(text, conv as never);}
            else {d3.csvParse(text, conv as never);}
          } else {
            if (isTsv) {d3.tsvParseRows(text, conv as never);}
            else {d3.csvParseRows(text, conv as never);}
          }
          return count;
        };
      } else if (lib === "stdcsv") {
        const { CsvParseStream } = await import("@std/csv");
        const rs = Readable.toWeb(Readable.from([Buffer.from(tinyStr)]))
          .pipeThrough(new TextDecoderStream() as never)
          .pipeThrough(new CsvParseStream({ skipFirstRow: useHeader, separator: delim }) as never) as AsyncIterable<unknown>;
        for await (const _ of rs) {
          // warmup
        }
        runStreamPass = async () => {
          let count = 0;
          const webStream = Readable.toWeb(fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 }))
            .pipeThrough(new TextDecoderStream() as never)
            .pipeThrough(new CsvParseStream({ skipFirstRow: useHeader, separator: delim }) as never) as AsyncIterable<unknown>;
          for await (const _ of webStream) {count++;}
          return count;
        };
      } else if (lib === "csvsync") {
        const { parse: csvParse } = await import("csv");
        await new Promise<void>((resolve, reject) => {
          Readable.from([tinyStr])
            .pipe(csvParse({ columns: useHeader, delimiter: delim, cast: isCast, bom: true }))
            .on("data", () => {})
            .on("end", resolve)
            .on("error", reject);
        });
        runStreamPass = async () => {
          let count = 0;
          await new Promise<void>((resolve, reject) => {
            fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 })
              .pipe(csvParse({ columns: useHeader, delimiter: delim, cast: isCast, bom: true }))
              .on("data", () => {
                count++;
              })
              .on("end", resolve)
              .on("error", reject);
          });
          return count;
        };
      } else if (lib === "fastcsv") {
        const { parseFile: fastCsvParseFile, parseString: fastCsvParseString } = await import("fast-csv");
        await new Promise<void>((resolve, reject) => {
          fastCsvParseString(tinyStr, { headers: useHeader, delimiter: delim })
            .on("data", () => {})
            .on("end", resolve)
            .on("error", reject);
        });
        runStreamPass = async () => {
          let count = 0;
          await new Promise<void>((resolve, reject) => {
            fastCsvParseFile(fullPath, { headers: useHeader, delimiter: delim })
              .on("data", () => {
                count++;
              })
              .on("end", resolve)
              .on("error", reject);
          });
          return count;
        };
      } else if (lib === "csvparser") {
        const { default: csvParser } = await import("csv-parser");
        await new Promise<void>((resolve, reject) => {
          const s = csvParser({ separator: delim });
          s.on("data", () => {}).on("end", resolve).on("error", reject);
          s.write(Buffer.from(tinyStr));
          s.end();
        });
        runStreamPass = async () => {
          let count = 0;
          await new Promise<void>((resolve, reject) => {
            fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 })
              .pipe(csvParser({ separator: delim }))
              .on("data", () => {
                count++;
              })
              .on("end", resolve)
              .on("error", reject);
          });
          return count;
        };
      } else if (lib === "neatcsv") {
        const { default: neatCsv } = await import("neat-csv");
        await neatCsv(Readable.from([Buffer.from(tinyStr)]), { separator: delim });
        runStreamPass = async () => {
          const rows = await neatCsv(fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 }), {
            separator: delim,
          });
          return rows.length;
        };
      } else {
        throw new Error(`Unknown stream lib: ${lib}`);
      }

      forceGC();
      const baseMem = process.memoryUsage();
      let peakRss = baseMem.rss;
      let peakHeap = baseMem.heapUsed;

      const timer = setInterval(() => {
        const m = process.memoryUsage();
        if (m.rss > peakRss) {peakRss = m.rss;}
        if (m.heapUsed > peakHeap) {peakHeap = m.heapUsed;}
      }, 15);
      timer.unref?.();

      let rowCount = 0;
      let warmupsUsed = 0;
      const timesMs: Array<number> = [];
      try {
        if (isAdaptive) {
          const t0 = performance.now();
          rowCount = await runStreamPass();
          const pass1Ms = performance.now() - t0;
          if (pass1Ms >= 10_000) {
            // Slow pass (>= 10 s): JIT already settled in first ~1% of stream; 1 pass is sufficient
            timesMs.push(pass1Ms);
          } else if (pass1Ms >= 2500) {
            timesMs.push(pass1Ms);
            const t1 = performance.now();
            rowCount = await runStreamPass();
            timesMs.push(performance.now() - t1);
          } else {
            // Fast pass (< 2.5 s): treat pass 1 as warmup and take median of 3 warm passes
            warmupsUsed = 1;
            for (let s = 0; s < 3; s++) {
              const ts = performance.now();
              rowCount = await runStreamPass();
              timesMs.push(performance.now() - ts);
            }
          }
        } else {
          warmupsUsed = streamWarmups;
          for (let w = 0; w < streamWarmups; w++) {
            await runStreamPass();
          }
          for (let s = 0; s < Math.max(1, streamSamples); s++) {
            const t0 = performance.now();
            rowCount = await runStreamPass();
            timesMs.push(performance.now() - t0);
          }
        }
      } finally {
        clearInterval(timer);
      }

      timesMs.sort((a, b) => a - b);
      const p50Ms = timesMs[Math.floor((timesMs.length - 1) * 0.5)]!;
      const endMem = process.memoryUsage();
      if (endMem.rss > peakRss) {peakRss = endMem.rss;}
      if (endMem.heapUsed > peakHeap) {peakHeap = endMem.heapUsed;}

      forceGC();
      const postGCMem = process.memoryUsage();
      if (postGCMem.rss > peakRss) {peakRss = postGCMem.rss;}

      const mbPerSec = Number(((fileSize / 1_048_576) / (Math.max(p50Ms, 0.001) / 1000)).toFixed(2));
      const payload = {
        file,
        lib: outLib,
        mode: "stream.parse",
        header: useHeader,
        cast: isCast,
        samples: timesMs.length,
        warmups: warmupsUsed,
        rows: rowCount,
        elapsedMs: Number(p50Ms.toFixed(3)),
        mbPerSec,
        rssDeltaMB: toMB(Math.max(0, peakRss - baseMem.rss)),
        peakHeapDeltaMB: toMB(Math.max(0, peakHeap - baseMem.heapUsed)),
        retainedHeapMB: toMB(Math.max(0, postGCMem.heapUsed - baseMem.heapUsed)),
      };
      writeCache(cacheKey, payload);
      console.log(JSON.stringify(payload));
    } else if (isColumnar) {
      const bytes = fs.readFileSync(fullPath);
      let colFn: () => Promise<unknown> | unknown;
      let cleanup: (() => Promise<void>) | undefined;

      if (lib === "supacsv") {
        const CSV = await loadCSV();
        await CSV.parse(tinyWasmBytes, { delimiter: delim, layout: "columns", cast: true });
        colFn = () => CSV.parse(bytes, { delimiter: delim, layout: "columns", cast: true });
        cleanup = CSV.terminatePool;
      } else if (lib === "polars") {
        const { default: pl } = await import("nodejs-polars");
        pl.readCSV(Buffer.from(tinyStr), { sep: delim, hasHeader: true });
        colFn = () => pl.readCSV(bytes, { sep: delim, hasHeader: true });
      } else {
        throw new Error(`Unknown columnar lib: ${lib}`);
      }

      try {
        forceGC();
        const baseMem = process.memoryUsage();
        const result = (await colFn()) as Record<string, { length: number }> | { height: number };
        const peakMem = process.memoryUsage();
        forceGC();
        const postGCMem = process.memoryUsage();

        const rowCount =
          "height" in result && typeof result.height === "number"
            ? result.height
            : (Object.values(result as Record<string, { length: number }>)[0]?.length ?? 0);

        const payload = {
          file,
          lib: outLib,
          mode: "columnar",
          header: true,
          cast: true,
          rows: rowCount,
          peakHeapDeltaMB: toMB(Math.max(0, peakMem.heapUsed - baseMem.heapUsed, postGCMem.heapUsed - baseMem.heapUsed)),
          retainedHeapMB: toMB(Math.max(0, postGCMem.heapUsed - baseMem.heapUsed)),
          rssDeltaMB: toMB(Math.max(0, peakMem.rss - baseMem.rss, postGCMem.rss - baseMem.rss)),
        };
        writeCache(cacheKey, payload);
        console.log(JSON.stringify(payload));
      } finally {
        if (cleanup) {await cleanup();}
      }
    } else if (isStreamBytes) {
      const loadEncodeData = async () => {
        const syncCSV = await loadSyncCSV();
        const bytes = fs.readFileSync(fullPath);
        const rows = syncCSV.parse<Record<string, unknown>>(bytes, { delimiter: delim, newline: nl, header: true, cast: true });
        return { rows, cols: Object.keys(rows[0]!) };
      };
      const { rows, cols } = await loadEncodeData();
      const tinyRows = [rows[0]!, rows[1] ?? rows[0]!];

      let streamBytesFn: () => Promise<number> | number;
      let encodeCleanup: (() => Promise<void>) | undefined;

      if (lib === "supacsv") {
        const CSV = await loadCSV();
        for await (const _ of CSV.stream.bytes(tinyRows, { header: true, delimiter: delim, newline: "\n" })) {
          // warmup
        }
        streamBytesFn = async () => {
          let total = 0;
          for await (const c of CSV.stream.bytes(rows, { header: true, delimiter: delim, newline: "\n" })) {
            total += c.byteLength;
          }
          return total;
        };
        encodeCleanup = CSV.terminatePool;
      } else if (lib === "papa") {
        const { default: Papa } = await import("papaparse");
        utf8Encoder.encode(Papa.unparse(tinyRows, { header: true, delimiter: delim, newline: "\n" }));
        streamBytesFn = () => {
          let total = 0;
          for (let start = 0; start < rows.length; start += STREAM_ENCODE_CHUNK_ROWS) {
            const slice = rows.slice(start, start + STREAM_ENCODE_CHUNK_ROWS);
            const text = Papa.unparse(slice, { header: start === 0, delimiter: delim, newline: "\n" });
            total += utf8Encoder.encode(start === 0 ? text : `\n${text}`).byteLength;
          }
          return total;
        };
      } else if (lib === "d3") {
        const d3 = await import("d3-dsv");
        utf8Encoder.encode(isTsv ? d3.tsvFormat(tinyRows) : d3.csvFormat(tinyRows));
        streamBytesFn = () => {
          let total = 0;
          for (let start = 0; start < rows.length; start += STREAM_ENCODE_CHUNK_ROWS) {
            const slice = rows.slice(start, start + STREAM_ENCODE_CHUNK_ROWS);
            const text =
              start === 0
                ? isTsv
                  ? d3.tsvFormat(slice)
                  : d3.csvFormat(slice)
                : `\n${isTsv ? d3.tsvFormatBody(slice) : d3.csvFormatBody(slice)}`;
            total += utf8Encoder.encode(text).byteLength;
          }
          return total;
        };
      } else if (lib === "stdcsv") {
        const { CsvStringifyStream } = await import("@std/csv");
        const runDeno = async (input: Array<Record<string, unknown>>) => {
          let idx = 0;
          const reader = new ReadableStream<Record<string, unknown>>({
            pull(ctrl) {
              const end = Math.min(idx + STREAM_ENCODE_CHUNK_ROWS, input.length);
              while (idx < end) {ctrl.enqueue(input[idx++]);}
              if (idx >= input.length) {ctrl.close();}
            },
          })
            .pipeThrough(new CsvStringifyStream({ columns: cols, separator: delim }) as never)
            .pipeThrough(new TextEncoderStream())
            .getReader();
          let total = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {break;}
            total += value.byteLength;
          }
          return total;
        };
        await runDeno(tinyRows);
        streamBytesFn = () => runDeno(rows);
      } else if (lib === "csvsync") {
        const { stringify: csvStreamStringify } = await import("csv");
        const runCsv = (input: Array<Record<string, unknown>>) =>
          new Promise<number>((resolve, reject) => {
            let total = 0;
            csvStreamStringify(input, { header: true, delimiter: delim })
              .on("data", (chunk: string | Buffer) => {
                total += streamByteLen(chunk);
              })
              .on("end", () => resolve(total))
              .on("error", reject);
          });
        await runCsv(tinyRows);
        streamBytesFn = () => runCsv(rows);
      } else if (lib === "fastcsv") {
        const { write: fastCsvWrite } = await import("fast-csv");
        const runFast = (input: Array<Record<string, unknown>>) =>
          new Promise<number>((resolve, reject) => {
            let total = 0;
            fastCsvWrite(input, { headers: true, delimiter: delim })
              .on("data", (chunk: string | Buffer) => {
                total += streamByteLen(chunk);
              })
              .on("end", () => resolve(total))
              .on("error", reject);
          });
        await runFast(tinyRows);
        streamBytesFn = () => runFast(rows);
      } else {
        throw new Error(`Unknown stream.bytes lib: ${lib}`);
      }

      await settleMemory();
      const baseMem = process.memoryUsage();
      let peakRss = baseMem.rss;
      let peakHeap = baseMem.heapUsed;
      const timer = setInterval(() => {
        const m = process.memoryUsage();
        if (m.rss > peakRss) {peakRss = m.rss;}
        if (m.heapUsed > peakHeap) {peakHeap = m.heapUsed;}
      }, 5);
      timer.unref?.();
      let bytesOut: number;
      try {
        bytesOut = await streamBytesFn();
      } finally {
        clearInterval(timer);
        if (encodeCleanup) {await encodeCleanup();}
      }
      const peakMem = process.memoryUsage();
      if (peakMem.rss > peakRss) {peakRss = peakMem.rss;}
      if (peakMem.heapUsed > peakHeap) {peakHeap = peakMem.heapUsed;}
      forceGC();
      const postGCMem = process.memoryUsage();
      if (postGCMem.rss > peakRss) {peakRss = postGCMem.rss;}

      const payload = {
        file,
        lib: outLib,
        mode: "stream.bytes",
        header: true,
        cast: null,
        rows: rows.length,
        bytesOut,
        peakHeapDeltaMB: toMB(Math.max(0, peakHeap - baseMem.heapUsed, postGCMem.heapUsed - baseMem.heapUsed)),
        retainedHeapMB: toMB(Math.max(0, postGCMem.heapUsed - baseMem.heapUsed)),
        rssDeltaMB: toMB(Math.max(0, peakRss - baseMem.rss)),
      };
      writeCache(cacheKey, payload);
      console.log(JSON.stringify(payload));
    } else if (isBytes) {
      const loadEncodeData = async () => {
        const syncCSV = await loadSyncCSV();
        const bytes = fs.readFileSync(fullPath);
        const rows = syncCSV.parse<Record<string, unknown>>(bytes, { delimiter: delim, newline: nl, header: true, cast: true });
        return { rows, cols: Object.keys(rows[0]!) };
      };
      const { rows, cols } = await loadEncodeData();
      const tinyRows = [rows[0]!, rows[1] ?? rows[0]!];

      let encodeFn: () => Promise<Uint8Array> | Uint8Array;
      let encodeCleanup: (() => Promise<void>) | undefined;

      if (lib === "supacsv") {
        const CSV = await loadCSV();
        await CSV.bytes(tinyRows, { header: true, delimiter: delim, newline: "\n" });
        encodeFn = () => CSV.bytes(rows, { header: true, delimiter: delim, newline: "\n" });
        encodeCleanup = CSV.terminatePool;
      } else if (lib === "papa") {
        const { default: Papa } = await import("papaparse");
        utf8Encoder.encode(Papa.unparse(tinyRows, { header: true, delimiter: delim, newline: "\n" }));
        encodeFn = () => utf8Encoder.encode(Papa.unparse(rows, { header: true, delimiter: delim, newline: "\n" }));
      } else if (lib === "d3") {
        const d3 = await import("d3-dsv");
        utf8Encoder.encode(isTsv ? d3.tsvFormat(tinyRows) : d3.csvFormat(tinyRows));
        encodeFn = () => utf8Encoder.encode(isTsv ? d3.tsvFormat(rows) : d3.csvFormat(rows));
      } else if (lib === "stdcsv") {
        const { stringify: denoStringify } = await import("@std/csv");
        utf8Encoder.encode(denoStringify(tinyRows, { columns: cols, separator: delim }));
        encodeFn = () => utf8Encoder.encode(denoStringify(rows, { columns: cols, separator: delim }));
      } else if (lib === "csvsync") {
        const { stringify: csvSyncStringify } = await import("csv/sync");
        utf8Encoder.encode(csvSyncStringify(tinyRows, { header: true, delimiter: delim }));
        encodeFn = () => utf8Encoder.encode(csvSyncStringify(rows, { header: true, delimiter: delim }));
      } else if (lib === "fastcsv") {
        const { writeToBuffer: fastCsvWriteToBuffer } = await import("fast-csv");
        await fastCsvWriteToBuffer(tinyRows, { headers: true, delimiter: delim });
        encodeFn = () => fastCsvWriteToBuffer(rows, { headers: true, delimiter: delim });
      } else if (lib === "polars") {
        const { default: pl } = await import("nodejs-polars");
        pl.DataFrame(tinyRows).writeCSV({ separator: delim });
        encodeFn = () => pl.DataFrame(rows).writeCSV({ separator: delim });
      } else {
        throw new Error(`Unknown bytes lib: ${lib}`);
      }

      await settleMemory();
      const baseMem = process.memoryUsage();
      let peakRss = baseMem.rss;
      let peakHeap = baseMem.heapUsed;
      const timer = setInterval(() => {
        const m = process.memoryUsage();
        if (m.rss > peakRss) {peakRss = m.rss;}
        if (m.heapUsed > peakHeap) {peakHeap = m.heapUsed;}
      }, 5);
      timer.unref?.();
      let out: Uint8Array;
      try {
        out = await encodeFn();
      } finally {
        clearInterval(timer);
        if (encodeCleanup) {await encodeCleanup();}
      }
      const peakMem = process.memoryUsage();
      if (peakMem.rss > peakRss) {peakRss = peakMem.rss;}
      if (peakMem.heapUsed > peakHeap) {peakHeap = peakMem.heapUsed;}
      forceGC();
      const postGCMem = process.memoryUsage();
      if (postGCMem.rss > peakRss) {peakRss = postGCMem.rss;}

      const payload = {
        file,
        lib: outLib,
        mode: "bytes",
        header: true,
        cast: null,
        rows: rows.length,
        bytesOut: out.byteLength,
        peakHeapDeltaMB: toMB(Math.max(0, peakHeap - baseMem.heapUsed, postGCMem.heapUsed - baseMem.heapUsed)),
        retainedHeapMB: toMB(Math.max(0, postGCMem.heapUsed - baseMem.heapUsed)),
        rssDeltaMB: toMB(Math.max(0, peakRss - baseMem.rss)),
      };
      writeCache(cacheKey, payload);
      console.log(JSON.stringify(payload));
    } else {
      const bytes = fs.readFileSync(fullPath);
      const text = bytes.toString("utf8");
      let parseFn: () => Promise<unknown> | unknown;
      let parseCleanup: (() => Promise<void>) | undefined;

      if (lib === "supacsv") {
        const CSV = await loadCSV();
        await CSV.parse(tinyWasmBytes, { delimiter: delim, newline: "\n", header: useHeader, cast: isCast });
        parseFn = () => CSV.parse(bytes, { delimiter: delim, newline: nl, header: useHeader, cast: isCast });
        parseCleanup = CSV.terminatePool;
      } else if (lib === "papa") {
        const { default: Papa } = await import("papaparse");
        Papa.parse(tinyStr, { delimiter: delim, newline: "\n", header: useHeader, dynamicTyping: isCast, skipEmptyLines: true });
        parseFn = () =>
          Papa.parse(text, { delimiter: delim, newline: nl, header: useHeader, dynamicTyping: isCast, skipEmptyLines: true }).data;
      } else if (lib === "d3") {
        const d3 = await import("d3-dsv");
        const parseD3 = (src: string) =>
          useHeader
            ? isCast
              ? isTsv ? d3.tsvParse(src, d3.autoType) : d3.csvParse(src, d3.autoType)
              : isTsv ? d3.tsvParse(src) : d3.csvParse(src)
            : isCast
              ? isTsv ? d3.tsvParseRows(src, d3.autoType as never) : d3.csvParseRows(src, d3.autoType as never)
              : isTsv ? d3.tsvParseRows(src) : d3.csvParseRows(src);
        parseD3(tinyStr);
        parseFn = () => parseD3(text);
      } else if (lib === "stdcsv") {
        const { parse: denoParse } = await import("@std/csv");
        denoParse(tinyStr, { skipFirstRow: useHeader, separator: delim });
        parseFn = () => denoParse(text, { skipFirstRow: useHeader, separator: delim });
      } else if (lib === "csvsync") {
        const { parse: csvSyncParse } = await import("csv/sync");
        csvSyncParse(tinyStr, { columns: useHeader, delimiter: delim, cast: isCast, bom: true });
        parseFn = () => csvSyncParse(text, { columns: useHeader, delimiter: delim, cast: isCast, bom: true });
      } else if (lib === "fastcsv") {
        const { parseString: fastCsvParseString } = await import("fast-csv");
        const parseAll = (input: string) =>
          new Promise<Array<unknown>>((resolve, reject) => {
            const out: Array<unknown> = [];
            fastCsvParseString(input, { headers: useHeader, delimiter: delim })
              .on("error", reject)
              .on("data", (row) => out.push(row))
              .on("end", () => resolve(out));
          });
        await parseAll(tinyStr);
        parseFn = () => parseAll(text);
      } else if (lib === "csvparser") {
        const { default: csvParser } = await import("csv-parser");
        const parseAll = (input: Uint8Array) =>
          new Promise<Array<unknown>>((resolve, reject) => {
            const out: Array<unknown> = [];
            const s = csvParser({ separator: delim });
            s.on("error", reject)
              .on("data", (row) => out.push(row))
              .on("end", () => resolve(out));
            s.write(Buffer.from(input));
            s.end();
          });
        await parseAll(Buffer.from(tinyStr));
        parseFn = () => parseAll(bytes);
      } else if (lib === "neatcsv") {
        const { default: neatCsv } = await import("neat-csv");
        await neatCsv(Readable.from([Buffer.from(tinyStr)]), { separator: delim });
        parseFn = () => neatCsv(Readable.from([bytes]), { separator: delim });
      } else if (lib === "polars") {
        const { default: pl } = await import("nodejs-polars");
        const polarsOpts: PolarsReadOpts = {
          sep: delim,
          hasHeader: useHeader,
        };
        if (!isCast) {polarsOpts.inferSchemaLength = 0;}
        pl.readCSV(Buffer.from(tinyStr), polarsOpts).toObject();
        parseFn = () => pl.readCSV(bytes, polarsOpts).toObject();
      } else {
        throw new Error(`Unknown lib: ${lib}`);
      }

      await settleMemory();
      const baseMem = process.memoryUsage();
      let peakRss = baseMem.rss;
      let peakHeap = baseMem.heapUsed;
      const timer = setInterval(() => {
        const m = process.memoryUsage();
        if (m.rss > peakRss) {peakRss = m.rss;}
        if (m.heapUsed > peakHeap) {peakHeap = m.heapUsed;}
      }, 5);
      timer.unref?.();
      let result: unknown;
      try {
        result = await parseFn();
      } finally {
        clearInterval(timer);
        if (parseCleanup) {await parseCleanup();}
      }
      const peakMem = process.memoryUsage();
      if (peakMem.rss > peakRss) {peakRss = peakMem.rss;}
      if (peakMem.heapUsed > peakHeap) {peakHeap = peakMem.heapUsed;}
      forceGC();
      const postGCMem = process.memoryUsage();
      if (postGCMem.rss > peakRss) {peakRss = postGCMem.rss;}

      const rowCount = Array.isArray(result)
        ? result.length
        : result && typeof result === "object"
          ? (Object.values(result as Record<string, Array<unknown>>)[0]?.length ?? 0)
          : 0;

      const payload = {
        file,
        lib: outLib,
        mode: "in-memory",
        header: useHeader,
        cast: isCast,
        rows: rowCount,
        peakHeapDeltaMB: toMB(Math.max(0, peakHeap - baseMem.heapUsed, postGCMem.heapUsed - baseMem.heapUsed)),
        retainedHeapMB: toMB(Math.max(0, postGCMem.heapUsed - baseMem.heapUsed)),
        rssDeltaMB: toMB(Math.max(0, peakRss - baseMem.rss)),
      };
      writeCache(cacheKey, payload);
      console.log(JSON.stringify(payload));
    }
  },
});

await runMain(main);
