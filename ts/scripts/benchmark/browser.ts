import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineCommand, runMain } from "citty";
import type { CacheKey } from "./cache";
import {
  DATASETS_DIR,
  TS_ROOT,
  getDatasetStat,
  getHarnessHash,
  getLibFingerprint,
  readCache,
  writeCache,
} from "./cache";

const TMP_DIR = "/tmp/csvjs-client-bench";
const CHROME_CANDIDATES = [
  Bun.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

const PARSE_DATASETS = [
  "titanic.csv",
  "airports.csv",
  "i18n-catalog-utf8.csv",
  "crm-multiline-crlf.csv",
  "telemetry-wide-120cols.csv",
  "iot-numeric-dense.csv",
];

const STREAM_DATASETS = [
  "titanic.csv",
  "airports.csv",
  "i18n-catalog-utf8.csv",
  "crm-multiline-crlf.csv",
  "telemetry-wide-120cols.csv",
  "iot-numeric-dense.csv",
  "customers-1000000.csv",
];

const PARSE_LIBS = ["supacsv", "d3", "papa", "stdcsv", "csv"];
const ENCODE_LIBS = ["supacsv", "d3", "stdcsv", "papa", "csv"];
const STREAM_LIBS = ["supacsv", "papa", "stdcsv", "csv"];

async function findChromeBinary(): Promise<string> {
  for (const candidate of CHROME_CANDIDATES) {
    if (await Bun.file(candidate).exists()) {return candidate;}
  }
  throw new Error(
    `Could not find Chrome/Chromium binary. Checked: ${CHROME_CANDIDATES.join(", ")}`
  );
}

async function getChromeVersion(chromeBin: string): Promise<string> {
  const proc = Bun.spawn([chromeBin, "--version"], { stdout: "pipe", stderr: "ignore" });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text.trim() || "unknown";
}

interface BenchMetric {
  dataset: string;
  sizeBytes: number;
  operation?: "parse" | "stream.parse" | "bytes" | "stream.bytes";
  header?: boolean;
  cast?: boolean | null;
  mode: string;
  worker: boolean;
  wallMs: number;
  maxFrameDeltaMs: number;
  heapDeltaMB: number;
  rows: number;
}

interface CachedBrowserEntry {
  userAgent: string;
  metrics: Array<BenchMetric>;
}

interface CDPResponse {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class CDPClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private listeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as CDPResponse;
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) {return;}
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const handler of handlers) {
            handler(msg.params ?? {});
          }
        }
      }
    };
  }

  static async connect(wsUrl: string): Promise<CDPClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => resolve(new CDPClient(ws));
      ws.onerror = (err) => reject(new Error(`CDP WebSocket error: ${String(err)}`));
    });
  }

  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): void {
    const existing = this.listeners.get(method);
    if (existing) {
      existing.push(handler);
    } else {
      this.listeners.set(method, [handler]);
    }
  }

  close(): void {
    this.ws.close();
  }
}

async function buildBenchBundle(): Promise<void> {
  await rm(TMP_DIR, { recursive: true, force: true });
  await mkdir(TMP_DIR, { recursive: true });

  const browserBuild = await Bun.build({
    entrypoints: [path.join(TS_ROOT, "dist", "browser.mjs")],
    outdir: TMP_DIR,
    naming: "browser.mjs",
    format: "esm",
    target: "browser",
    minify: true,
  });
  if (!browserBuild.success) {
    throw new Error(`dist/browser.mjs build failed: ${browserBuild.logs.join("\n")}`);
  }

  await Bun.write(
    path.join(TMP_DIR, "client-worker.mjs"),
    Bun.file(path.join(TS_ROOT, "dist", "client-worker.mjs"))
  );

  await Bun.write(
    path.join(TMP_DIR, "papaparse.min.js"),
    Bun.file(path.join(TS_ROOT, "node_modules", "papaparse", "papaparse.min.js"))
  );

  // Bundle browser-compatible ESM competitors (d3-dsv, @std/csv, csv-parse/browser)
  const compEntry = path.join(TS_ROOT, "node_modules", ".cache", "_bench_competitors.ts");
  await Bun.write(
    compEntry,
    `export { csvParse as d3CsvParse, tsvParse as d3TsvParse, csvParseRows as d3CsvParseRows, tsvParseRows as d3TsvParseRows, csvFormat as d3CsvFormat, tsvFormat as d3TsvFormat, autoType as d3AutoType } from "d3-dsv";
export { parse as stdCsvParse, stringify as stdCsvStringify, CsvParseStream as StdCsvParseStream } from "@std/csv";
export { parse as csvSyncParse } from "csv-parse/browser/esm/sync";
export { parse as csvStreamParse } from "csv-parse/browser/esm";
export { stringify as csvSyncStringify } from "csv-stringify/browser/esm/sync";
`
  );
  const compBuild = await Bun.build({
    entrypoints: [compEntry],
    outdir: TMP_DIR,
    naming: "competitors.mjs",
    format: "esm",
    target: "browser",
    minify: true,
  });
  await rm(compEntry, { force: true });
  if (!compBuild.success) {
    throw new Error(`competitors build failed: ${compBuild.logs.join("\n")}`);
  }

  const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>supacsv Browser Benchmark</title>
  <script src="/papaparse.min.js"></script>
</head>
<body>
  <script type="module">
    import { parse, bytes, stream, terminatePool } from "/browser.mjs";
    import { d3CsvParse, d3TsvParse, d3CsvParseRows, d3TsvParseRows, d3CsvFormat, d3TsvFormat, d3AutoType, stdCsvParse, stdCsvStringify, StdCsvParseStream, csvSyncParse, csvStreamParse, csvSyncStringify } from "/competitors.mjs";
    const utf8Encoder = new TextEncoder();

    function nextFrame() {
      return new Promise((resolve) => requestAnimationFrame(resolve));
    }

    function getHeapMB() {
      return performance.memory ? performance.memory.usedJSHeapSize / (1024 * 1024) : 0;
    }

    async function measureRun(fn) {
      if (typeof window.gc === "function") {
        window.gc();
        window.gc();
      }
      // Let rAF and GC settle before measuring.
      await nextFrame();
      await nextFrame();

      const baseHeapMB = getHeapMB();
      let peakHeapMB = baseHeapMB;

      let running = true;
      let maxFrameDeltaMs = 0;
      let lastFrame = performance.now();

      const rafLoop = (now) => {
        const delta = now - lastFrame;
        if (delta > maxFrameDeltaMs) maxFrameDeltaMs = delta;
        lastFrame = now;
        const h = getHeapMB();
        if (h > peakHeapMB) peakHeapMB = h;
        if (running) requestAnimationFrame(rafLoop);
      };
      requestAnimationFrame(rafLoop);

      const t0 = performance.now();
      const rows = await fn();
      const wallMs = performance.now() - t0;
      const afterHeapMB = getHeapMB();
      if (afterHeapMB > peakHeapMB) peakHeapMB = afterHeapMB;

      // Wait two frames so any post-resolve deserialization flushes.
      await nextFrame();
      await nextFrame();
      running = false;

      const heapDeltaMB = Math.max(0, Number((peakHeapMB - baseHeapMB).toFixed(1)));
      return { wallMs, maxFrameDeltaMs, heapDeltaMB, rows };
    }

    function median(values) {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    }

    async function runMedian(runs, fn) {
      const results = [];
      for (let i = 0; i < runs; i++) {
        results.push(await measureRun(fn));
      }
      return {
        wallMs: median(results.map((r) => r.wallMs)),
        maxFrameDeltaMs: median(results.map((r) => r.maxFrameDeltaMs)),
        heapDeltaMB: median(results.map((r) => r.heapDeltaMB)),
        rows: results[results.length - 1].rows,
      };
    }

    function parsePapa(file, worker, delim, header, cast) {
      return new Promise((resolve, reject) => {
        window.Papa.parse(file, {
          header,
          delimiter: delim,
          dynamicTyping: cast,
          skipEmptyLines: true,
          worker,
          complete: (res) => resolve(res.data.length),
          error: (err) => reject(err),
        });
      });
    }

    function streamPapa(file, worker, delim) {
      return new Promise((resolve, reject) => {
        let count = 0;
        window.Papa.parse(file, {
          header: true,
          delimiter: delim,
          dynamicTyping: false,
          skipEmptyLines: true,
          worker,
          step: () => { count++; },
          complete: () => resolve(count),
          error: (err) => reject(err),
        });
      });
    }

    async function streamStdCsv(file, delim) {
      let count = 0;
      const reader = file
        .stream()
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new StdCsvParseStream({ skipFirstRow: true, separator: delim }))
        .getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
        count++;
      }
      return count;
    }

    async function streamCsvParse(file, delim) {
      let count = 0;
      const parser = csvStreamParse({ columns: true, delimiter: delim, cast: false, bom: true });
      const done = new Promise((resolve, reject) => {
        parser.on("data", () => { count++; });
        parser.on("end", () => resolve(count));
        parser.on("error", (err) => reject(err));
      });
      const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { done: eof, value } = await reader.read();
        if (eof) break;
        parser.write(value);
      }
      parser.end();
      return await done;
    }

    window.__runBench = async (plan, header = false, cast = true) => {
      const results = [];

      for (const [name, libs] of Object.entries(plan)) {
        if (!libs || libs.length === 0) continue;
        const libOn = (k) => libs.includes(k);
        const resp = await fetch("/datasets/" + name);
        const buf = await resp.arrayBuffer();
        const sizeBytes = buf.byteLength;
        const isTsv = name.endsWith(".tsv");
        const delim = isTsv ? "\\t" : ",";
        const makeFile = () => new File([buf], name, { type: isTsv ? "text/tab-separated-values" : "text/csv" });
        const warmRuns = sizeBytes > 5 * 1024 * 1024 ? 3 : 5;
        const supaOpts = { header, cast, delimiter: delim };

        // 1. supacsv/client (auto: inline < 3 MB, warm Web Worker pool >= 3 MB — full materialization)
        if (libOn("supacsv")) {
          const usesWorker = sizeBytes >= 3 * 1024 * 1024;
          const warmups = sizeBytes < 100 * 1024 ? 30 : sizeBytes < 500 * 1024 ? 5 : usesWorker ? 1 : 2;
          for (let w = 0; w < warmups; w++) {
            await parse(makeFile(), { ...supaOpts, worker: "auto" }); // JIT + WASM + Worker tier-up
          }
          const res = await runMedian(warmRuns, async () => {
            const rows = await parse(makeFile(), { ...supaOpts, worker: "auto" });
            return rows.length;
          });
          results.push({
            dataset: name,
            sizeBytes,
            operation: "parse",
            header,
            cast,
            mode: usesWorker ? "supacsv/client (worker)" : "supacsv/client",
            worker: usesWorker,
            ...res,
          });
          terminatePool();
        }

        // 2. d3-dsv (main thread)
        if (libOn("d3")) {
          const d3Parse = header
            ? isTsv ? d3TsvParse : d3CsvParse
            : isTsv ? d3TsvParseRows : d3CsvParseRows;
          const conv = cast ? d3AutoType : undefined;
          const warmups = sizeBytes < 100 * 1024 ? 30 : sizeBytes < 500 * 1024 ? 5 : 1;
          for (let w = 0; w < warmups; w++) d3Parse(await makeFile().text(), conv);
          const d3Main = await runMedian(warmRuns, async () => {
            const rows = d3Parse(await makeFile().text(), conv);
            return rows.length;
          });
          results.push({ dataset: name, sizeBytes, operation: "parse", header, cast, mode: "d3-dsv", worker: false, ...d3Main });
        }

        // 3. PapaParse (main thread) & 4. PapaParse (worker: true)
        if (libOn("papa")) {
          const warmups = sizeBytes < 500 * 1024 ? 3 : 1;
          for (let w = 0; w < warmups; w++) await parsePapa(makeFile(), false, delim, header, cast);
          const papaMain = await runMedian(warmRuns, () => parsePapa(makeFile(), false, delim, header, cast));
          results.push({ dataset: name, sizeBytes, operation: "parse", header, cast, mode: "PapaParse (main)", worker: false, ...papaMain });

          const papaWorker = await runMedian(Math.min(warmRuns, 3), () => parsePapa(makeFile(), true, delim, header, cast));
          results.push({ dataset: name, sizeBytes, operation: "parse", header, cast, mode: "PapaParse (worker)", worker: true, ...papaWorker });
        }

        // 5. @std/csv (main thread, string-only)
        if (!cast && libOn("stdcsv")) {
          stdCsvParse(await makeFile().text(), { skipFirstRow: header, separator: delim }); // JIT warm
          const stdMain = await runMedian(Math.min(warmRuns, 3), async () => {
            const rows = stdCsvParse(await makeFile().text(), { skipFirstRow: header, separator: delim });
            return rows.length;
          });
          results.push({ dataset: name, sizeBytes, operation: "parse", header, cast, mode: "@std/csv", worker: false, ...stdMain });
        }

        // 6. csv (csv-parse/browser/esm/sync, main thread)
        if (libOn("csv")) {
          csvSyncParse(await makeFile().text(), { columns: header, delimiter: delim, cast, bom: true }); // JIT warm
          const csvSyncMain = await runMedian(Math.min(warmRuns, 3), async () => {
            const rows = csvSyncParse(await makeFile().text(), { columns: header, delimiter: delim, cast, bom: true });
            return rows.length;
          });
          results.push({ dataset: name, sizeBytes, operation: "parse", header, cast, mode: "csv", worker: false, ...csvSyncMain });
        }
      }

      return {
        userAgent: navigator.userAgent,
        results,
      };
    };

    window.__runBytesBench = async (plan) => {
      const results = [];

      for (const [name, libs] of Object.entries(plan)) {
        if (!libs || libs.length === 0) continue;
        const libOn = (k) => libs.includes(k);
        const resp = await fetch("/datasets/" + name);
        const buf = await resp.arrayBuffer();
        const sizeBytes = buf.byteLength;
        const isTsv = name.endsWith(".tsv");
        const delim = isTsv ? "\\t" : ",";
        const mime = isTsv ? "text/tab-separated-values;charset=utf-8" : "text/csv;charset=utf-8";
        const file = new File([buf], name, { type: mime });
        const rows = await parse(file, { header: true, cast: true, delimiter: delim, worker: false });
        const cols = Object.keys(rows[0]);
        const warmRuns = sizeBytes > 5 * 1024 * 1024 ? 3 : 5;
        const warmups = sizeBytes < 100 * 1024 ? 30 : sizeBytes < 500 * 1024 ? 5 : 1;

        // 1. supacsv/client bytes() -> Uint8Array (auto worker pool >= 3 MB)
        if (libOn("supacsv")) {
          const usesWorker = rows.length >= 4000 || sizeBytes >= 512 * 1024;
          for (let w = 0; w < warmups; w++) {
            await bytes(rows, { header: true, delimiter: delim, newline: "\\n", worker: "auto" });
          }
          const res = await runMedian(warmRuns, async () => {
            const out = await bytes(rows, { header: true, delimiter: delim, newline: "\\n", worker: "auto" });
            return out.byteLength;
          });
          results.push({ dataset: name, sizeBytes, operation: "bytes", header: true, cast: null, mode: "supacsv/client", worker: usesWorker, ...res, rows: rows.length });
          terminatePool();
        }

        // 2. d3-dsv (main thread + TextEncoder.encode)
        if (libOn("d3")) {
          const fmt = isTsv ? d3TsvFormat : d3CsvFormat;
          for (let w = 0; w < warmups; w++) utf8Encoder.encode(fmt(rows));
          const res = await runMedian(warmRuns, async () => {
            return utf8Encoder.encode(fmt(rows)).byteLength;
          });
          results.push({ dataset: name, sizeBytes, operation: "bytes", header: true, cast: null, mode: "d3-dsv", worker: false, ...res, rows: rows.length });
        }

        // 3. @std/csv (main thread + TextEncoder.encode)
        if (libOn("stdcsv")) {
          for (let w = 0; w < Math.min(warmups, 1); w++) {
            utf8Encoder.encode(stdCsvStringify(rows, { columns: cols, separator: delim }));
          }
          const res = await runMedian(Math.min(warmRuns, 3), async () => {
            return utf8Encoder.encode(stdCsvStringify(rows, { columns: cols, separator: delim })).byteLength;
          });
          results.push({ dataset: name, sizeBytes, operation: "bytes", header: true, cast: null, mode: "@std/csv", worker: false, ...res, rows: rows.length });
        }

        // 4. PapaParse (main thread + TextEncoder.encode)
        if (libOn("papa")) {
          for (let w = 0; w < Math.min(warmups, 1); w++) {
            utf8Encoder.encode(window.Papa.unparse(rows, { header: true, delimiter: delim, newline: "\\n" }));
          }
          const res = await runMedian(Math.min(warmRuns, 3), async () => {
            return utf8Encoder.encode(window.Papa.unparse(rows, { header: true, delimiter: delim, newline: "\\n" })).byteLength;
          });
          results.push({ dataset: name, sizeBytes, operation: "bytes", header: true, cast: null, mode: "PapaParse", worker: false, ...res, rows: rows.length });
        }

        // 5. csv (csv-stringify/browser/esm/sync, main thread + TextEncoder.encode)
        if (libOn("csv")) {
          utf8Encoder.encode(csvSyncStringify(rows, { header: true, delimiter: delim }));
          const res = await runMedian(Math.min(warmRuns, 3), async () => {
            return utf8Encoder.encode(csvSyncStringify(rows, { header: true, delimiter: delim })).byteLength;
          });
          results.push({ dataset: name, sizeBytes, operation: "bytes", header: true, cast: null, mode: "csv", worker: false, ...res, rows: rows.length });
        }
      }

      return {
        userAgent: navigator.userAgent,
        results,
      };
    };

    window.__runStreamBytesBench = async (plan) => {
      const results = [];

      for (const [name, libs] of Object.entries(plan)) {
        if (!libs || libs.length === 0) continue;
        const libOn = (k) => libs.includes(k);
        const resp = await fetch("/datasets/" + name);
        const buf = await resp.arrayBuffer();
        const sizeBytes = buf.byteLength;
        const isTsv = name.endsWith(".tsv");
        const delim = isTsv ? "\\t" : ",";
        const mime = isTsv ? "text/tab-separated-values;charset=utf-8" : "text/csv;charset=utf-8";
        const file = new File([buf], name, { type: mime });
        const rows = await parse(file, { header: true, cast: true, delimiter: delim, worker: false });
        const cols = Object.keys(rows[0]);
        const warmRuns = sizeBytes > 5 * 1024 * 1024 ? 3 : 5;
        const warmups = sizeBytes < 100 * 1024 ? 30 : sizeBytes < 500 * 1024 ? 5 : 1;

        // 1. supacsv/client stream.bytes() -> Blob (zero-copy worker Uint8Array chunks)
        if (libOn("supacsv")) {
          const usesWorker = rows.length >= 4000 || sizeBytes >= 512 * 1024;
          for (let w = 0; w < warmups; w++) {
            const parts = [];
            for await (const c of stream.bytes(rows, { header: true, delimiter: delim, newline: "\\n", worker: "auto" })) parts.push(c);
            new Blob(parts, { type: mime });
          }
          const res = await runMedian(warmRuns, async () => {
            const parts = [];
            for await (const c of stream.bytes(rows, { header: true, delimiter: delim, newline: "\\n", worker: "auto" })) parts.push(c);
            const blob = new Blob(parts, { type: mime });
            return blob.size;
          });
          results.push({ dataset: name, sizeBytes, operation: "stream.bytes", header: true, cast: null, mode: "supacsv/client", worker: usesWorker, ...res, rows: rows.length });
          terminatePool();
        }

        // 2. d3-dsv (main thread + Blob wrap)
        if (libOn("d3")) {
          const fmt = isTsv ? d3TsvFormat : d3CsvFormat;
          for (let w = 0; w < warmups; w++) new Blob([fmt(rows)], { type: mime });
          const res = await runMedian(warmRuns, async () => {
            const blob = new Blob([fmt(rows)], { type: mime });
            return blob.size;
          });
          results.push({ dataset: name, sizeBytes, operation: "stream.bytes", header: true, cast: null, mode: "d3-dsv", worker: false, ...res, rows: rows.length });
        }

        // 3. @std/csv (main thread + Blob wrap)
        if (libOn("stdcsv")) {
          for (let w = 0; w < Math.min(warmups, 1); w++) {
            new Blob([stdCsvStringify(rows, { columns: cols, separator: delim })], { type: mime });
          }
          const res = await runMedian(Math.min(warmRuns, 3), async () => {
            const blob = new Blob([stdCsvStringify(rows, { columns: cols, separator: delim })], { type: mime });
            return blob.size;
          });
          results.push({ dataset: name, sizeBytes, operation: "stream.bytes", header: true, cast: null, mode: "@std/csv", worker: false, ...res, rows: rows.length });
        }

        // 4. PapaParse (main thread + Blob wrap)
        if (libOn("papa")) {
          for (let w = 0; w < Math.min(warmups, 1); w++) {
            new Blob([window.Papa.unparse(rows, { header: true, delimiter: delim, newline: "\\n" })], { type: mime });
          }
          const res = await runMedian(Math.min(warmRuns, 3), async () => {
            const blob = new Blob([window.Papa.unparse(rows, { header: true, delimiter: delim, newline: "\\n" })], { type: mime });
            return blob.size;
          });
          results.push({ dataset: name, sizeBytes, operation: "stream.bytes", header: true, cast: null, mode: "PapaParse", worker: false, ...res, rows: rows.length });
        }

        // 5. csv (csv-stringify/browser/esm/sync, main thread + Blob wrap)
        if (libOn("csv")) {
          new Blob([csvSyncStringify(rows, { header: true, delimiter: delim })], { type: mime });
          const res = await runMedian(Math.min(warmRuns, 3), async () => {
            const blob = new Blob([csvSyncStringify(rows, { header: true, delimiter: delim })], { type: mime });
            return blob.size;
          });
          results.push({ dataset: name, sizeBytes, operation: "stream.bytes", header: true, cast: null, mode: "csv", worker: false, ...res, rows: rows.length });
        }
      }

      return {
        userAgent: navigator.userAgent,
        results,
      };
    };

    window.__runStreamBench = async (plan) => {
      const results = [];

      for (const [name, libs] of Object.entries(plan)) {
        if (!libs || libs.length === 0) continue;
        const libOn = (k) => libs.includes(k);
        const resp = await fetch("/datasets/" + name);
        const blob = await resp.blob();
        const sizeBytes = blob.size;
        const isTsv = name.endsWith(".tsv");
        const delim = isTsv ? "\\t" : ",";
        const mime = isTsv ? "text/tab-separated-values" : "text/csv";
        const makeFile = () => new File([blob], name, { type: mime });
        const tinyFile = () => new File(["a" + delim + "b\\n1" + delim + "2\\n"], "warm.csv", { type: mime });
        const isHuge = sizeBytes > 50 * 1024 * 1024;
        const warmRuns = isHuge ? 1 : 3;

        // 1. supacsv/client stream.parse (callback fast path, auto worker pool >= 3 MB)
        if (libOn("supacsv")) {
          const usesWorker = sizeBytes >= 3 * 1024 * 1024;
          const streamOpts = { header: true, cast: false, delimiter: delim, worker: "auto" };
          await stream.parse(makeFile(), streamOpts, () => {}); // JIT + WASM + Worker pool warmup
          const res = await runMedian(warmRuns, async () => {
            let count = 0;
            await stream.parse(makeFile(), streamOpts, () => { count++; });
            return count;
          });
          results.push({
            dataset: name,
            sizeBytes,
            operation: "stream.parse",
            header: true,
            cast: false,
            mode: usesWorker ? "supacsv/client (worker)" : "supacsv/client",
            worker: usesWorker,
            ...res,
          });
          terminatePool();
        }

        // 2. PapaParse (main thread, step callback) & 3. PapaParse (worker: true, step callback)
        if (libOn("papa")) {
          await streamPapa(isHuge ? tinyFile() : makeFile(), false, delim);
          const papaMain = await runMedian(warmRuns, () => streamPapa(makeFile(), false, delim));
          results.push({ dataset: name, sizeBytes, operation: "stream.parse", header: true, cast: false, mode: "PapaParse (main)", worker: false, ...papaMain });

          const papaWorker = await runMedian(warmRuns, () => streamPapa(makeFile(), true, delim));
          results.push({ dataset: name, sizeBytes, operation: "stream.parse", header: true, cast: false, mode: "PapaParse (worker)", worker: true, ...papaWorker });
        }

        // 4. @std/csv (CsvParseStream over File.stream())
        if (libOn("stdcsv")) {
          await streamStdCsv(isHuge ? tinyFile() : makeFile(), delim);
          const stdRes = await runMedian(warmRuns, () => streamStdCsv(makeFile(), delim));
          results.push({ dataset: name, sizeBytes, operation: "stream.parse", header: true, cast: false, mode: "@std/csv", worker: false, ...stdRes });
        }

        // 5. csv (csv-parse/browser/esm streaming over File.stream())
        if (libOn("csv")) {
          await streamCsvParse(isHuge ? tinyFile() : makeFile(), delim);
          const csvRes = await runMedian(warmRuns, () => streamCsvParse(makeFile(), delim));
          results.push({ dataset: name, sizeBytes, operation: "stream.parse", header: true, cast: false, mode: "csv", worker: false, ...csvRes });
        }
      }

      return {
        userAgent: navigator.userAgent,
        results,
      };
    };
  </script>
</body>
</html>
`;

  await Bun.write(path.join(TMP_DIR, "bench.html"), html);
}

function startStaticServer() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const secHeaders = {
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
      };
      if (url.pathname.startsWith("/datasets/")) {
        const fileName = path.basename(url.pathname);
        const file = Bun.file(path.join(DATASETS_DIR, fileName));
        if (!(await file.exists())) {
          return new Response("Not found", { status: 404 });
        }
        return new Response(file, {
          headers: { "content-type": "text/csv; charset=utf-8", ...secHeaders },
        });
      }

      const rel = url.pathname === "/" ? "bench.html" : url.pathname.slice(1);
      const filePath = path.join(TMP_DIR, path.basename(rel));
      const file = Bun.file(filePath);
      if (!(await file.exists())) {
        return new Response("Not found", { status: 404 });
      }

      const ext = path.extname(filePath);
      const contentType =
        ext === ".html"
          ? "text/html; charset=utf-8"
          : ext === ".mjs" || ext === ".js"
            ? "application/javascript; charset=utf-8"
            : "application/octet-stream";

      return new Response(file, {
        headers: { "content-type": contentType, ...secHeaders },
      });
    },
  });
}

async function waitForDevToolsPort(stderr: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) {break;}
    buffer += decoder.decode(value, { stream: true });
    const match = buffer.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (match?.[1]) {
      reader.releaseLock();
      return Number(match[1]);
    }
  }
  throw new Error(`Timed out waiting for Chrome DevTools port. Stderr:\n${buffer}`);
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;}
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function modeToLibKey(mode: string): string {
  if (mode.startsWith("supacsv")) {return "supacsv";}
  if (mode === "d3-dsv") {return "d3";}
  if (mode.startsWith("PapaParse")) {return "papa";}
  if (mode === "@std/csv") {return "stdcsv";}
  if (mode === "csv") {return "csv";}
  return mode;
}

function formatTable(results: Array<BenchMetric>, cachedKeys: Set<string>): void {
  const byDataset = new Map<string, Array<BenchMetric>>();
  for (const row of results) {
    const list = byDataset.get(row.dataset);
    if (list) {list.push(row);}
    else {byDataset.set(row.dataset, [row]);}
  }

  for (const [dataset, rows] of byDataset) {
    const size = formatSize(rows[0]!.sizeBytes);
    console.log(`\n=== ${dataset} (${size}, ${rows[0]!.rows.toLocaleString()} rows) ===`);
    console.log(
      `${"Mode".padEnd(28)} ${"Wall (ms)".padStart(11)} ${"Max rAF (ms)".padStart(14)} ${"Heap Δ (MB)".padStart(13)} ${"Rows".padStart(9)}`
    );
    console.log("-".repeat(80));
    for (const r of rows) {
      const tag = cachedKeys.has(`${dataset}|${modeToLibKey(r.mode)}`) ? "  (cached)" : "";
      console.log(
        `${r.mode.padEnd(28)} ${r.wallMs.toFixed(2).padStart(11)} ${r.maxFrameDeltaMs.toFixed(1).padStart(14)} ${r.heapDeltaMB.toFixed(1).padStart(13)} ${String(r.rows).padStart(9)}${tag}`
      );
    }
  }
}

const main = defineCommand({
  meta: {
    name: "browser",
    description: "Headless Chrome benchmark runner for supacsv/client and browser CSV libraries",
  },
  args: {
    lib: {
      type: "string",
      description: "Comma-separated libraries to run (supacsv,d3,papa,stdcsv,csv or '*' / 'all')",
      valueHint: "a,b,c|all",
    },
    json: {
      type: "string",
      description: "Write JSON benchmark results to path",
      valueHint: "path",
    },
    header: {
      type: "boolean",
      default: true,
      description: "Parse first row as header",
      negativeDescription: "Treat all rows as data (no header)",
    },
    cast: {
      type: "boolean",
      default: false,
      description: "Enable type autocasting (parse mode)",
    },
    bytes: {
      type: "boolean",
      default: false,
      description: "Run whole-input UTF-8 Uint8Array bytes encode benchmark",
    },
    "stream-bytes": {
      type: "boolean",
      default: false,
      description: "Run streaming UTF-8 chunk encode to Blob benchmark",
    },
    encode: {
      type: "boolean",
      default: false,
      description: "Alias for --bytes",
    },
    stream: {
      type: "boolean",
      default: false,
      description: "Run streaming parse benchmark",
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
    const jsonPath = args.json;
    const header = args.header !== false;
    const cast = Boolean(args.cast);
    const isStreamBytes = Boolean(args["stream-bytes"]);
    const isBytes = Boolean(args.bytes) || Boolean(args.encode);
    const isStream = Boolean(args.stream);
    const fresh = Boolean(args.fresh) || args.cache === false;
    const libFilterRaw = args.lib;

    const allowedLibs: Set<string> | null = (() => {
      if (!libFilterRaw || libFilterRaw.trim() === "*" || libFilterRaw.trim().toLowerCase() === "all") {return null;}
      const map = new Map<string, string>([
        ["supacsv", "supacsv"],
        ["supacsv/client", "supacsv"],
        ["csvjs", "supacsv"],
        ["d3", "d3"],
        ["d3-dsv", "d3"],
        ["papa", "papa"],
        ["papaparse", "papa"],
        ["stdcsv", "stdcsv"],
        ["@std/csv", "stdcsv"],
        ["csv", "csv"],
        ["csvsync", "csv"],
      ]);
      return new Set(
        libFilterRaw
          .split(",")
          .map((s) => map.get(s.trim().toLowerCase()) ?? s.trim().toLowerCase())
          .filter(Boolean)
      );
    })();

    const chromeBin = await findChromeBinary();
    const chromeVersion = await getChromeVersion(chromeBin);
    const harnessHash = getHarnessHash([path.join(import.meta.dirname, "browser.ts")]);

    const operation: "parse" | "stream.parse" | "bytes" | "stream.bytes" = isStreamBytes
      ? "stream.bytes"
      : isBytes
        ? "bytes"
        : isStream
          ? "stream.parse"
          : "parse";
    const isEncodeOp = isBytes || isStreamBytes;
    const activeDatasets = isStream ? STREAM_DATASETS : PARSE_DATASETS;
    const activeLibs = (isEncodeOp ? ENCODE_LIBS : isStream ? STREAM_LIBS : PARSE_LIBS).filter((lib) => {
      if (operation === "parse" && cast && lib === "stdcsv") {return false;}
      if (allowedLibs && !allowedLibs.has(lib)) {return false;}
      return true;
    });

    const effectiveHeader = isEncodeOp || isStream ? true : header;
    const effectiveCast: boolean | null = isEncodeOp ? null : isStream ? false : cast;

    interface PlannedPair {
      dataset: string;
      lib: string;
      pairKey: string;
      cacheKey: CacheKey;
    }

    const planPairs: Array<PlannedPair> = [];
    const cachedMap = new Map<string, CachedBrowserEntry>();
    const cachedKeys = new Set<string>();
    const missingByDataset: Record<string, Array<string>> = {};

    for (const dataset of activeDatasets) {
      const datasetPath = path.join(DATASETS_DIR, dataset);
      const datasetStat = getDatasetStat(datasetPath);
      for (const lib of activeLibs) {
        const pairKey = `${dataset}|${lib}`;
        const cacheKey: CacheKey = {
          runtime: "chrome",
          runtimeVersion: chromeVersion,
          arch: process.arch,
          platform: process.platform,
          operation,
          dataset,
          datasetStat,
          header: effectiveHeader,
          cast: effectiveCast,
          lib,
          libFingerprint: getLibFingerprint(lib, { sourceMode: "src" }),
          harnessHash,
        };
        planPairs.push({ dataset, lib, pairKey, cacheKey });

        const cached = fresh ? null : readCache<CachedBrowserEntry>(cacheKey);
        if (cached) {
          cachedMap.set(pairKey, cached);
          cachedKeys.add(pairKey);
        } else {
          const list = missingByDataset[dataset];
          if (list) {list.push(lib);}
          else {missingByDataset[dataset] = [lib];}
        }
      }
    }

    const freshMap = new Map<string, Array<BenchMetric>>();
    let userAgent = chromeVersion;

    for (const entry of cachedMap.values()) {
      if (entry.userAgent) {
        userAgent = entry.userAgent;
        break;
      }
    }

    const hasMissing = Object.keys(missingByDataset).length > 0;

    if (hasMissing) {
      await buildBenchBundle();

      const server = startStaticServer();
      const profileDir = await mkdtemp(path.join(os.tmpdir(), "csvjs-chrome-"));

      const chrome = Bun.spawn(
        [
          chromeBin,
          "--headless=new",
          "--remote-debugging-port=0",
          `--user-data-dir=${profileDir}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          "--enable-precise-memory-info",
          "--js-flags=--expose-gc",
          "--disable-background-timer-throttling",
          "--disable-renderer-backgrounding",
          "--disable-backgrounding-occluded-windows",
          "about:blank",
        ],
        {
          stdout: "ignore",
          stderr: "pipe",
        }
      );

      let cdp: CDPClient | null = null;
      try {
        const debugPort = await waitForDevToolsPort(chrome.stderr);
        const targetsResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = (await targetsResp.json()) as Array<{
          type: string;
          webSocketDebuggerUrl?: string;
        }>;
        const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (!pageTarget?.webSocketDebuggerUrl) {
          throw new Error(`No inspectable page target found: ${JSON.stringify(targets)}`);
        }

        cdp = await CDPClient.connect(pageTarget.webSocketDebuggerUrl);
        await cdp.send("Page.enable");
        await cdp.send("Runtime.enable");

        cdp.on("Runtime.exceptionThrown", (params) => {
          console.error("[Chrome exception]", JSON.stringify(params));
        });

        const loadPromise = new Promise<void>((resolve) => {
          cdp!.on("Page.loadEventFired", () => resolve());
        });

        await cdp.send("Page.navigate", {
          url: `http://127.0.0.1:${server.port}/bench.html`,
        });
        await loadPromise;

        const evalRes = await cdp.send("Runtime.evaluate", {
          expression: isStreamBytes
            ? `window.__runStreamBytesBench(${JSON.stringify(missingByDataset)})`
            : isBytes
              ? `window.__runBytesBench(${JSON.stringify(missingByDataset)})`
              : isStream
                ? `window.__runStreamBench(${JSON.stringify(missingByDataset)})`
                : `window.__runBench(${JSON.stringify(missingByDataset)}, ${JSON.stringify(header)}, ${JSON.stringify(cast)})`,
          awaitPromise: true,
          returnByValue: true,
        });

        if (evalRes.exceptionDetails) {
          throw new Error(`Benchmark failed in browser: ${JSON.stringify(evalRes.exceptionDetails)}`);
        }

        const value = (evalRes.result as { value?: { userAgent: string; results: Array<BenchMetric> } })
          ?.value;
        if (!value) {
          throw new Error("Empty benchmark result from Chrome");
        }

        userAgent = value.userAgent;
        for (const metric of value.results) {
          const pk = `${metric.dataset}|${modeToLibKey(metric.mode)}`;
          const list = freshMap.get(pk);
          if (list) {list.push(metric);}
          else {freshMap.set(pk, [metric]);}
        }

        for (const pair of planPairs) {
          const freshMetrics = freshMap.get(pair.pairKey);
          if (freshMetrics && freshMetrics.length > 0) {
            writeCache<CachedBrowserEntry>(pair.cacheKey, {
              userAgent,
              metrics: freshMetrics,
            });
          }
        }
      } finally {
        cdp?.close();
        chrome.kill();
        await chrome.exited;
        void server.stop(true);
        await rm(profileDir, { recursive: true, force: true });
        await rm(TMP_DIR, { recursive: true, force: true });
      }
    }

    const mergedResults: Array<BenchMetric> = [];
    for (const pair of planPairs) {
      const cached = cachedMap.get(pair.pairKey);
      if (cached) {
        mergedResults.push(...cached.metrics);
        continue;
      }
      const freshMetrics = freshMap.get(pair.pairKey);
      if (freshMetrics) {
        mergedResults.push(...freshMetrics);
      }
    }

    console.log(`Browser: ${userAgent}${hasMissing ? "" : " (all cached — skipped Chrome launch)"}`);
    formatTable(mergedResults, cachedKeys);
    if (jsonPath) {
      await Bun.write(jsonPath, JSON.stringify({ userAgent, results: mergedResults }, null, 2));
      console.log(`Wrote JSON to ${jsonPath}`);
    }
  },
});

await runMain(main);
