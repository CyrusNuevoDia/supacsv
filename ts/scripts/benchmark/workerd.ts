/**
 * Cloudflare workerd benchmark runner for supacsv (static WASM SIMD128) and workerd-compatible CSV libraries.
 *
 * Usage:
 *   bun run scripts/benchmark/workerd.ts [filter] [--lib a,b,c|all] [--json <path>] [--fresh|--no-cache]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { defineCommand, runMain } from "citty";
import {
  CACHE_DIR,
  DATASETS_DIR,
  TS_ROOT,
  getDatasetStat,
  getHarnessHash,
  getLibFingerprint,
} from "./cache";

const TMP_DIR = "/tmp/supacsv-workerd-bench";
const WORKERD_BIN = path.join(TS_ROOT, "node_modules", ".bin", "workerd");

const DATASETS = [
  "titanic.csv",
  "airports.csv",
  "i18n-catalog-utf8.csv",
  "crm-multiline-crlf.csv",
  "telemetry-wide-120cols.csv",
  "iot-numeric-dense.csv",
];

type LibKey = "supacsv" | "d3" | "papa" | "stdcsv" | "csv";
type Operation = "parse" | "stream.parse" | "bytes" | "stream.bytes";

// d3-dsv's csvParse/tsvParse calls `new Function()` unconditionally without a fallback,
// which throws EvalError in Cloudflare Workers (workerd). Its encoder (csvFormat) has no
// dynamic codegen and runs cleanly in workerd.
const PARSE_LIBS: Array<LibKey> = ["supacsv", "papa", "stdcsv", "csv"];
const STREAM_PARSE_LIBS: Array<LibKey> = ["supacsv", "papa", "stdcsv", "csv"];
const BYTES_LIBS: Array<LibKey> = ["supacsv", "d3", "stdcsv", "papa", "csv"];
const STREAM_BYTES_LIBS: Array<LibKey> = ["supacsv", "d3", "stdcsv", "papa", "csv"];

const LIB_DISPLAY_NAME: Record<LibKey, string> = {
  supacsv: "supacsv",
  d3: "d3-dsv",
  papa: "PapaParse",
  stdcsv: "@std/csv",
  csv: "csv",
};

const LIB_ALIASES = new Map<string, LibKey>([
  ["supacsv", "supacsv"],
  ["supacsv/workerd", "supacsv"],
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

interface WorkerdMetric {
  dataset: string;
  sizeBytes: number;
  operation: Operation;
  header: boolean;
  cast: boolean | null;
  parser: string;
  mbPerSec: number;
  p50Ms: number;
  rssDeltaMB: number;
  rows: number;
}

interface WorkerdCacheKey {
  runtime: "workerd";
  runtimeVersion: string;
  arch: string;
  platform: string;
  operation: Operation;
  dataset: string;
  datasetStat: string;
  header: boolean;
  cast: boolean | null;
  lib: string;
  libFingerprint: string;
  harnessHash: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function getCacheFilePath(key: WorkerdCacheKey): string {
  const digest = crypto.createHash("sha256").update(stableStringify(key)).digest("hex");
  return path.join(CACHE_DIR, `${digest}.json`);
}

function readWorkerdCache(key: WorkerdCacheKey): WorkerdMetric | null {
  const filePath = getCacheFilePath(key);
  if (!fs.existsSync(filePath)) {return null;}
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { value?: WorkerdMetric };
    return parsed?.value ?? null;
  } catch {
    return null;
  }
}

function writeWorkerdCache(key: WorkerdCacheKey, value: WorkerdMetric): void {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const filePath = getCacheFilePath(key);
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(
    tmpPath,
    JSON.stringify({ key, value, cachedAt: new Date().toISOString() }, null, 2)
  );
  fs.renameSync(tmpPath, filePath);
}

async function getWorkerdVersion(): Promise<string> {
  if (!(await Bun.file(WORKERD_BIN).exists())) {
    throw new Error(`workerd binary not found at ${WORKERD_BIN}. Run \`bun add -d workerd\` in ts/.`);
  }
  const proc = Bun.spawn([WORKERD_BIN, "--version"], { stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(proc.stdout).text()).trim();
  const err = (await new Response(proc.stderr).text()).trim();
  await proc.exited;
  return out || err || "workerd unknown";
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

function readProcessRssKB(pid: number): number {
  try {
    const proc = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) {return 0;}
    const kb = Number.parseInt(proc.stdout.toString().trim(), 10);
    return Number.isFinite(kb) ? kb : 0;
  } catch {
    return 0;
  }
}

function detectNewlineFromHead(filePath: string): "\r\n" | "\n" {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    return buf.subarray(0, n).toString("utf8").includes("\r\n") ? "\r\n" : "\n";
  } finally {
    fs.closeSync(fd);
  }
}

function median(values: Array<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;}
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function buildWorkerdBundle(): Promise<string> {
  await rm(TMP_DIR, { recursive: true, force: true });
  await mkdir(TMP_DIR, { recursive: true });

  const workerdDistEntry = path.join(TS_ROOT, "dist", "workerd", "index.mjs");
  const cacheDir = path.join(TS_ROOT, "node_modules", ".cache");
  await mkdir(cacheDir, { recursive: true });
  const entryPath = path.join(cacheDir, "_workerd_bench_entry.ts");

  const workerSource = `import { parse as supaParse, bytes as supaBytes, stream as supaStream } from ${JSON.stringify(workerdDistEntry)};
import {
  parse as stdCsvParse,
  stringify as stdCsvStringify,
  CsvParseStream as StdCsvParseStream,
  CsvStringifyStream as StdCsvStringifyStream,
} from "@std/csv";
import { parse as csvSyncParse } from "csv-parse/browser/esm/sync";
import { parse as csvStreamParse } from "csv-parse/browser/esm";
import { stringify as csvSyncStringify } from "csv-stringify/browser/esm/sync";
import { stringify as csvStreamStringify } from "csv-stringify/browser/esm";
import {
  autoType as d3AutoType,
  csvFormat as d3CsvFormat,
  csvFormatBody as d3CsvFormatBody,
  csvParse as d3CsvParse,
  tsvFormat as d3TsvFormat,
  tsvFormatBody as d3TsvFormatBody,
  tsvParse as d3TsvParse,
} from "d3-dsv";
import Papa from "papaparse";

const state: {
  bytes: Uint8Array | null;
  text: string | null;
  rows: Array<Record<string, unknown>> | null;
  cols: Array<string> | null;
  delim: string;
  nl: "\\r\\n" | "\\n";
} = {
  bytes: null,
  text: null,
  rows: null,
  cols: null,
  delim: ",",
  nl: "\\n",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const STREAM_ENCODE_CHUNK_ROWS = 2000;
const STREAM_PARSE_CHUNK_BYTES = 64 * 1024;

async function streamParseStdCsv(bytes: Uint8Array, delim: string): Promise<number> {
  let offset = 0;
  const rs = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (offset >= bytes.byteLength) {
        ctrl.close();
        return;
      }
      const end = Math.min(offset + STREAM_PARSE_CHUNK_BYTES, bytes.byteLength);
      ctrl.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  })
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new StdCsvParseStream({ skipFirstRow: true, separator: delim }));
  const reader = rs.getReader();
  let count = 0;
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
    count++;
  }
  return count;
}

async function streamParseCsv(text: string, delim: string, cast: boolean): Promise<number> {
  let count = 0;
  const parser = csvStreamParse({ columns: true, delimiter: delim, cast, bom: true });
  const done = new Promise<number>((resolve, reject) => {
    parser.on("data", () => { count++; });
    parser.on("end", () => resolve(count));
    parser.on("error", reject);
  });
  for (let i = 0; i < text.length; i += STREAM_PARSE_CHUNK_BYTES) {
    parser.write(text.slice(i, i + STREAM_PARSE_CHUNK_BYTES));
  }
  parser.end();
  return await done;
}

async function streamBytesStdCsv(
  rows: Array<Record<string, unknown>>,
  cols: Array<string>,
  delim: string
): Promise<number> {
  let idx = 0;
  const rs = new ReadableStream<Record<string, unknown>>({
    pull(ctrl) {
      const end = Math.min(idx + STREAM_ENCODE_CHUNK_ROWS, rows.length);
      while (idx < end) ctrl.enqueue(rows[idx++]!);
      if (idx >= rows.length) ctrl.close();
    },
  })
    .pipeThrough(new StdCsvStringifyStream({ columns: cols, separator: delim }))
    .pipeThrough(new TextEncoderStream());
  const reader = rs.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
  }
  return total;
}

async function streamBytesCsv(rows: Array<Record<string, unknown>>, delim: string): Promise<number> {
  let total = 0;
  const stringifier = csvStreamStringify({ header: true, delimiter: delim });
  const done = new Promise<number>((resolve, reject) => {
    stringifier.on("data", (chunk: string | Uint8Array) => {
      total += typeof chunk === "string" ? encoder.encode(chunk).byteLength : chunk.byteLength;
    });
    stringifier.on("end", () => resolve(total));
    stringifier.on("error", reject);
  });
  for (let i = 0; i < rows.length; i++) {
    stringifier.write(rows[i]);
  }
  stringifier.end();
  return await done;
}

function streamBytesPapa(rows: Array<Record<string, unknown>>, delim: string): number {
  let total = 0;
  for (let start = 0; start < rows.length; start += STREAM_ENCODE_CHUNK_ROWS) {
    const slice = rows.slice(start, start + STREAM_ENCODE_CHUNK_ROWS);
    const text = Papa.unparse(slice, { header: start === 0, delimiter: delim, newline: "\\n" });
    total += encoder.encode(start === 0 ? text : "\\n" + text).byteLength;
  }
  return total;
}

function streamBytesD3(rows: Array<Record<string, unknown>>, isTsv: boolean): number {
  let total = 0;
  for (let start = 0; start < rows.length; start += STREAM_ENCODE_CHUNK_ROWS) {
    const slice = rows.slice(start, start + STREAM_ENCODE_CHUNK_ROWS);
    const text =
      start === 0
        ? isTsv ? d3TsvFormat(slice) : d3CsvFormat(slice)
        : "\\n" + (isTsv ? d3TsvFormatBody(slice) : d3CsvFormatBody(slice));
    total += encoder.encode(text).byteLength;
  }
  return total;
}

async function runOnce(op: string, lib: string, cast: boolean): Promise<number> {
  const delim = state.delim;
  const nl = state.nl;
  const isTsv = delim === "\\t";

  if (op === "parse") {
    if (lib === "supacsv") {
      const rows = await supaParse(state.bytes!, { header: true, cast, delimiter: delim, newline: nl });
      return rows.length;
    }
    const text = state.text!;
    if (lib === "d3") {
      const fn = isTsv ? d3TsvParse : d3CsvParse;
      const rows = cast ? fn(text, d3AutoType) : fn(text);
      return rows.length;
    }
    if (lib === "papa") {
      const res = Papa.parse(text, {
        header: true,
        delimiter: delim,
        newline: nl,
        dynamicTyping: cast,
        skipEmptyLines: true,
      });
      return res.data.length;
    }
    if (lib === "stdcsv") {
      const rows = stdCsvParse(text, { skipFirstRow: true, separator: delim });
      return rows.length;
    }
    if (lib === "csv") {
      const rows = csvSyncParse(text, { columns: true, delimiter: delim, cast, bom: true });
      return rows.length;
    }
    throw new Error(\`Unknown parse lib: \${lib}\`);
  }

  if (op === "stream.parse") {
    if (lib === "supacsv") {
      let count = 0;
      await supaStream.parse(
        state.bytes!,
        { header: true, cast, delimiter: delim, newline: nl },
        () => {
          count++;
        }
      );
      return count;
    }
    if (lib === "papa") {
      let count = 0;
      Papa.parse(state.text!, {
        header: true,
        delimiter: delim,
        newline: nl,
        dynamicTyping: cast,
        skipEmptyLines: true,
        step: () => { count++; },
      });
      return count;
    }
    if (lib === "stdcsv") {
      return await streamParseStdCsv(state.bytes!, delim);
    }
    if (lib === "csv") {
      return await streamParseCsv(state.text!, delim, cast);
    }
    throw new Error(\`Unknown stream.parse lib: \${lib}\`);
  }

  if (op === "bytes") {
    const rows = state.rows!;
    const cols = state.cols!;
    if (lib === "supacsv") {
      const out = await supaBytes(rows, { header: true, delimiter: delim, newline: "\\n" });
      return out.byteLength;
    }
    if (lib === "d3") {
      const out = encoder.encode(isTsv ? d3TsvFormat(rows) : d3CsvFormat(rows));
      return out.byteLength;
    }
    if (lib === "papa") {
      const out = encoder.encode(Papa.unparse(rows, { header: true, delimiter: delim, newline: "\\n" }));
      return out.byteLength;
    }
    if (lib === "stdcsv") {
      const out = encoder.encode(stdCsvStringify(rows, { columns: cols, separator: delim }));
      return out.byteLength;
    }
    if (lib === "csv") {
      const out = encoder.encode(csvSyncStringify(rows, { header: true, delimiter: delim }));
      return out.byteLength;
    }
    throw new Error(\`Unknown bytes lib: \${lib}\`);
  }

  if (op === "stream.bytes") {
    const rows = state.rows!;
    const cols = state.cols!;
    if (lib === "supacsv") {
      let total = 0;
      for await (const chunk of supaStream.bytes(rows, { header: true, delimiter: delim, newline: "\\n" })) {
        total += chunk.byteLength;
      }
      return total;
    }
    if (lib === "d3") {
      return streamBytesD3(rows, isTsv);
    }
    if (lib === "papa") {
      return streamBytesPapa(rows, delim);
    }
    if (lib === "stdcsv") {
      return await streamBytesStdCsv(rows, cols, delim);
    }
    if (lib === "csv") {
      return await streamBytesCsv(rows, delim);
    }
    throw new Error(\`Unknown stream.bytes lib: \${lib}\`);
  }

  throw new Error(\`Unknown op: \${op}\`);
}

export default {
  async fetch(request: Request): Promise<Response> {
    try {
    const url = new URL(request.url);

    if (url.pathname === "/ping") {
      return new Response("ok");
    }

    if (url.pathname === "/load") {
      const delim = url.searchParams.get("delim") === "tab" ? "\\t" : ",";
      const nl = url.searchParams.get("nl") === "crlf" ? "\\r\\n" : "\\n";
      const mode = url.searchParams.get("mode") ?? "parse";
      const buf = await request.arrayBuffer();
      const bytes = new Uint8Array(buf);
      state.delim = delim;
      state.nl = nl;

      if (mode === "bytes" || mode === "stream.bytes") {
        const rows = await supaParse<Record<string, unknown>>(bytes, {
          header: true,
          cast: true,
          delimiter: delim,
          newline: nl,
        });
        state.rows = rows;
        state.cols = rows.length > 0 ? Object.keys(rows[0]!) : [];
        state.bytes = null;
        state.text = null;
        return Response.json({ ok: true, sizeBytes: bytes.byteLength, rows: rows.length });
      }

      state.bytes = bytes;
      state.text = decoder.decode(bytes);
      state.rows = null;
      state.cols = null;
      return Response.json({ ok: true, sizeBytes: bytes.byteLength });
    }

    if (url.pathname === "/warmup-tiny") {
      const op = url.searchParams.get("op") ?? "parse";
      const lib = url.searchParams.get("lib") ?? "supacsv";
      const cast = url.searchParams.get("cast") === "1";
      const delim = url.searchParams.get("delim") === "tab" ? "\\t" : ",";
      const isTsv = delim === "\\t";

      if (op === "parse" || op === "stream.parse") {
        const tinyStr = isTsv ? 'a\\tb\\n"x\\t1"\\t2\\n' : 'a,b\\n"x,1",2\\n';
        const tinyBytes = encoder.encode(tinyStr);
        if (lib === "supacsv") {
          const tinyWasm = encoder.encode("a".repeat(9000) + delim + 'b\\n"x",2\\n');
          if (op === "stream.parse") {
            await supaStream.parse(tinyWasm, { header: true, cast, delimiter: delim, newline: "\\n" }, () => {});
          } else {
            await supaParse(tinyWasm, { header: true, cast, delimiter: delim, newline: "\\n" });
          }
        } else if (lib === "d3") {
          const fn = isTsv ? d3TsvParse : d3CsvParse;
          if (cast) {fn(tinyStr, d3AutoType);}
          else {fn(tinyStr);}
        } else if (lib === "papa") {
          Papa.parse(tinyStr, { header: true, delimiter: delim, newline: "\\n", dynamicTyping: cast, skipEmptyLines: true });
        } else if (lib === "stdcsv") {
          if (op === "stream.parse") {await streamParseStdCsv(tinyBytes, delim);}
          else {stdCsvParse(tinyStr, { skipFirstRow: true, separator: delim });}
        } else if (lib === "csv") {
          if (op === "stream.parse") {await streamParseCsv(tinyStr, delim, cast);}
          else {csvSyncParse(tinyStr, { columns: true, delimiter: delim, cast, bom: true });}
        }
      } else {
        const tinyRows = state.rows ? [state.rows[0]!, state.rows[1] ?? state.rows[0]!] : [{ a: "x", b: 1 }];
        const cols = state.cols ?? ["a", "b"];
        if (lib === "supacsv") {
          if (op === "stream.bytes") {
            for await (const _ of supaStream.bytes(tinyRows, { header: true, delimiter: delim, newline: "\\n" })) {}
          } else {
            await supaBytes(tinyRows, { header: true, delimiter: delim, newline: "\\n" });
          }
        } else if (lib === "d3") {
          if (op === "stream.bytes") {streamBytesD3(tinyRows, isTsv);}
          else {encoder.encode(isTsv ? d3TsvFormat(tinyRows) : d3CsvFormat(tinyRows));}
        } else if (lib === "papa") {
          if (op === "stream.bytes") {streamBytesPapa(tinyRows, delim);}
          else {encoder.encode(Papa.unparse(tinyRows, { header: true, delimiter: delim, newline: "\\n" }));}
        } else if (lib === "stdcsv") {
          if (op === "stream.bytes") {await streamBytesStdCsv(tinyRows, cols, delim);}
          else {encoder.encode(stdCsvStringify(tinyRows, { columns: cols, separator: delim }));}
        } else if (lib === "csv") {
          if (op === "stream.bytes") {await streamBytesCsv(tinyRows, delim);}
          else {encoder.encode(csvSyncStringify(tinyRows, { header: true, delimiter: delim }));}
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/run") {
      const op = url.searchParams.get("op") ?? "parse";
      const lib = url.searchParams.get("lib") ?? "supacsv";
      const cast = url.searchParams.get("cast") === "1";
      const iters = Math.max(1, Number.parseInt(url.searchParams.get("iters") ?? "1", 10) || 1);

      let last = 0;
      for (let i = 0; i < iters; i++) {
        last = await runOnce(op, lib, cast);
      }
      return Response.json({ rows: last, iters });
    }

    return new Response("Not found", { status: 404 });
    } catch (err) {
      return new Response(
        err instanceof Error ? (err.stack ?? err.message) : String(err),
        { status: 500 }
      );
    }
  },
};
`;

  await Bun.write(entryPath, workerSource);

  const build = await Bun.build({
    entrypoints: [entryPath],
    outdir: TMP_DIR,
    naming: "worker.mjs",
    format: "esm",
    target: "browser",
    minify: true,
    external: ["*.wasm"],
  });
  await rm(entryPath, { force: true });

  if (!build.success) {
    throw new Error(`workerd worker bundle failed:\n${build.logs.map(String).join("\n")}`);
  }

  // Normalize relative .wasm import paths so workerd resolves sibling wasm modules in config.capnp
  const workerPath = path.join(TMP_DIR, "worker.mjs");
  const bundled = await Bun.file(workerPath).text();
  const normalized = bundled
    .replaceAll("../scanner.wasm", "./scanner.wasm")
    .replaceAll("../encoder.wasm", "./encoder.wasm");
  await Bun.write(workerPath, normalized);

  await Bun.write(
    path.join(TMP_DIR, "scanner.wasm"),
    Bun.file(path.join(TS_ROOT, "dist", "scanner.wasm"))
  );
  await Bun.write(
    path.join(TMP_DIR, "encoder.wasm"),
    Bun.file(path.join(TS_ROOT, "dist", "encoder.wasm"))
  );

  const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "bench", worker = .benchWorker),
  ],
  sockets = [
    (
      name = "http",
      address = "127.0.0.1:0",
      http = (),
      service = "bench",
    ),
  ],
);

const benchWorker :Workerd.Worker = (
  modules = [
    (name = "worker.mjs", esModule = embed "worker.mjs"),
    (name = "scanner.wasm", wasm = embed "scanner.wasm"),
    (name = "encoder.wasm", wasm = embed "encoder.wasm"),
  ],
  compatibilityDate = "2026-01-01",
  compatibilityFlags = ["nodejs_compat"],
);
`;

  const configPath = path.join(TMP_DIR, "config.capnp");
  await Bun.write(configPath, capnp);
  return configPath;
}

async function waitForServer(baseUrl: string, proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      const stderr = proc.stderr ? await new Response(proc.stderr as ReadableStream<Uint8Array>).text() : "";
      throw new Error(`workerd exited early with code ${proc.exitCode}:\n${stderr}`);
    }
    try {
      const res = await fetch(`${baseUrl}/ping`);
      if (res.ok) {return;}
    } catch {
      // Server not listening yet
    }
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for workerd HTTP server to start");
}

async function stopWorkerd(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(1000).then(() => false),
  ]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Ignore already exited
    }
    await proc.exited;
  }
}

async function runIsolatedCase(opts: {
  configPath: string;
  dataset: string;
  datasetBytes: Uint8Array<ArrayBuffer>;
  delim: "," | "\t";
  nl: "\r\n" | "\n";
  operation: Operation;
  cast: boolean | null;
  lib: LibKey;
}): Promise<WorkerdMetric> {
  const { configPath, dataset, datasetBytes, delim, nl, operation, cast, lib } = opts;
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn([WORKERD_BIN, "serve", "-s", `http=127.0.0.1:${port}`, configPath], {
    stdout: "ignore",
    stderr: "pipe",
  });

  try {
    await waitForServer(baseUrl, proc);

    // 1. Measure baseline empty-echo RTT
    const pingTimes: Array<number> = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/ping`);
      await res.text();
      pingTimes.push(performance.now() - t0);
    }
    const pingMs = median(pingTimes);

    // 2. Load dataset bytes into the isolate
    const delimParam = delim === "\t" ? "tab" : "comma";
    const nlParam = nl === "\r\n" ? "crlf" : "lf";
    const loadRes = await fetch(
      `${baseUrl}/load?delim=${delimParam}&nl=${nlParam}&mode=${operation}`,
      { method: "POST", body: datasetBytes }
    );
    if (!loadRes.ok) {
      throw new Error(`workerd /load failed (${loadRes.status}): ${await loadRes.text()}`);
    }
    const loadInfo = (await loadRes.json()) as { sizeBytes: number; rows?: number };

    // 3. Warm up active library on a tiny 2-row sample BEFORE recording baseline RSS
    const castParam = cast ? "1" : "0";
    const warmTinyRes = await fetch(
      `${baseUrl}/warmup-tiny?op=${operation}&lib=${lib}&cast=${castParam}&delim=${delimParam}`,
      { method: "POST" }
    );
    if (!warmTinyRes.ok) {
      throw new Error(`workerd /warmup-tiny failed (${warmTinyRes.status}): ${await warmTinyRes.text()}`);
    }
    await warmTinyRes.text();

    // 4. Measure Peak RSS Δ on first full-file execution
    const baseRssKB = readProcessRssKB(proc.pid);
    let peakRssKB = baseRssKB;
    const rssTimer = setInterval(() => {
      const cur = readProcessRssKB(proc.pid);
      if (cur > peakRssKB) {peakRssKB = cur;}
    }, 10);

    let firstPassMs = 0;
    let firstPassResult: { rows: number; iters: number };
    try {
      const t0 = performance.now();
      const res = await fetch(
        `${baseUrl}/run?op=${operation}&lib=${lib}&cast=${castParam}&iters=1`,
        { method: "POST" }
      );
      if (!res.ok) {
        throw new Error(`workerd /run failed (${res.status}): ${await res.text()}`);
      }
      firstPassResult = (await res.json()) as { rows: number; iters: number };
      firstPassMs = Math.max(0.001, performance.now() - t0 - pingMs);
      const afterRssKB = readProcessRssKB(proc.pid);
      if (afterRssKB > peakRssKB) {peakRssKB = afterRssKB;}
    } finally {
      clearInterval(rssTimer);
    }

    const rssDeltaMB = Math.max(0, Number(((peakRssKB - baseRssKB) / 1024).toFixed(2)));

    // 5. Adaptive JIT warmup + batched multi-iteration median timing
    let warmups: number;
    let iters: number;
    let samples: number;
    if (firstPassMs < 2) {
      warmups = 20;
      iters = Math.min(200, Math.max(20, Math.round(60 / Math.max(firstPassMs, 0.05))));
      samples = 5;
    } else if (firstPassMs < 20) {
      warmups = 5;
      iters = Math.max(3, Math.round(80 / firstPassMs));
      samples = 5;
    } else if (firstPassMs < 150) {
      warmups = 2;
      iters = 1;
      samples = 5;
    } else if (firstPassMs < 500) {
      warmups = 1;
      iters = 1;
      samples = 3;
    } else {
      warmups = 0;
      iters = 1;
      samples = 3;
    }

    if (warmups > 0) {
      const wRes = await fetch(
        `${baseUrl}/run?op=${operation}&lib=${lib}&cast=${castParam}&iters=${warmups}`,
        { method: "POST" }
      );
      if (!wRes.ok) {
        throw new Error(`workerd warmup /run failed (${wRes.status}): ${await wRes.text()}`);
      }
      await wRes.text();
    }

    const isEncodeOp = operation === "bytes" || operation === "stream.bytes";
    const sampleTimesMs: Array<number> = [];
    let rowCount = isEncodeOp ? (loadInfo.rows ?? 0) : firstPassResult.rows;
    for (let s = 0; s < samples; s++) {
      const t0 = performance.now();
      const sRes = await fetch(
        `${baseUrl}/run?op=${operation}&lib=${lib}&cast=${castParam}&iters=${iters}`,
        { method: "POST" }
      );
      if (!sRes.ok) {
        throw new Error(`workerd timed /run failed (${sRes.status}): ${await sRes.text()}`);
      }
      const body = (await sRes.json()) as { rows: number; iters: number };
      const elapsedMs = performance.now() - t0;
      sampleTimesMs.push(Math.max(0.001, (elapsedMs - pingMs) / iters));
      if (!isEncodeOp) {
        rowCount = body.rows;
      }
    }

    const p50Ms = Number(median(sampleTimesMs).toFixed(3));
    const mbPerSec = Number(((datasetBytes.byteLength / 1_048_576) / (p50Ms / 1000)).toFixed(1));

    return {
      dataset,
      sizeBytes: datasetBytes.byteLength,
      operation,
      header: true,
      cast: isEncodeOp ? null : Boolean(cast),
      parser: LIB_DISPLAY_NAME[lib],
      mbPerSec,
      p50Ms,
      rssDeltaMB,
      rows: rowCount,
    };
  } finally {
    await stopWorkerd(proc);
  }
}

function printTables(results: Array<WorkerdMetric>, cachedKeys: Set<string>): void {
  const groups = new Map<string, Array<WorkerdMetric>>();
  for (const r of results) {
    const modeLabel =
      r.operation === "bytes"
        ? "bytes (objects)"
        : r.operation === "stream.bytes"
          ? "stream.bytes (objects)"
          : r.operation === "stream.parse"
            ? `stream.parse (header: true, cast: ${String(r.cast)})`
            : `parse (header: true, cast: ${String(r.cast)})`;
    const gKey = `${r.dataset} (${formatSize(r.sizeBytes)}, ${r.rows.toLocaleString()} rows) — ${modeLabel}`;
    const list = groups.get(gKey);
    if (list) {list.push(r);}
    else {groups.set(gKey, [r]);}
  }

  for (const [title, rows] of groups) {
    console.log(`\n=== ${title} ===`);
    console.log(
      `${"Parser".padEnd(16)} ${"Speed (MB/s)".padStart(14)} ${"p50 (ms)".padStart(11)} ${"RSS Δ (MB)".padStart(12)} ${"Rows".padStart(9)}`
    );
    console.log("-".repeat(66));
    for (const r of rows) {
      const cKey = `${r.dataset}|${r.operation}|${String(r.cast)}|${r.parser}`;
      const tag = cachedKeys.has(cKey) ? "  (cached)" : "";
      console.log(
        `${r.parser.padEnd(16)} ${r.mbPerSec.toFixed(1).padStart(14)} ${r.p50Ms.toFixed(3).padStart(11)} ${r.rssDeltaMB.toFixed(2).padStart(12)} ${String(r.rows).padStart(9)}${tag}`
      );
    }
  }
}

const main = defineCommand({
  meta: {
    name: "workerd",
    description: "Cloudflare workerd isolate benchmark runner for supacsv and JS CSV libraries",
  },
  args: {
    filter: {
      type: "positional",
      description: "Optional substring filter on dataset or operation (e.g. titanic, airports, encode)",
      required: false,
    },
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
    const filter = args.filter?.trim().toLowerCase() ?? "";
    const jsonPath = args.json;
    const fresh = Boolean(args.fresh) || args.cache === false;
    const libFilterRaw = args.lib;

    const allowedLibs: Set<LibKey> | null = (() => {
      if (!libFilterRaw || libFilterRaw.trim() === "*" || libFilterRaw.trim().toLowerCase() === "all") {
        return null;
      }
      const set = new Set<LibKey>();
      for (const raw of libFilterRaw.split(",")) {
        const mapped = LIB_ALIASES.get(raw.trim().toLowerCase());
        if (mapped) {set.add(mapped);}
      }
      return set;
    })();

    const workerdVersion = await getWorkerdVersion();
    const harnessHash = getHarnessHash([path.join(import.meta.dirname, "workerd.ts")]);
    console.log(`Cloudflare ${workerdVersion} (${process.platform} ${process.arch})`);

    interface CaseSpec {
      dataset: string;
      datasetPath: string;
      operation: Operation;
      cast: boolean | null;
      lib: LibKey;
      cacheKey: WorkerdCacheKey;
    }

    const cases: Array<CaseSpec> = [];
    const modes: Array<{ operation: Operation; cast: boolean | null; libs: Array<LibKey> }> = [
      { operation: "parse", cast: false, libs: PARSE_LIBS },
      { operation: "parse", cast: true, libs: PARSE_LIBS.filter((l) => l !== "stdcsv") },
      { operation: "stream.parse", cast: false, libs: STREAM_PARSE_LIBS },
      { operation: "bytes", cast: null, libs: BYTES_LIBS },
      { operation: "stream.bytes", cast: null, libs: STREAM_BYTES_LIBS },
    ];

    for (const dataset of DATASETS) {
      const datasetPath = path.join(DATASETS_DIR, dataset);
      if (!fs.existsSync(datasetPath)) {continue;}
      const datasetStat = getDatasetStat(datasetPath);

      for (const mode of modes) {
        const modeTag =
          mode.operation === "bytes"
            ? "bytes encode"
            : mode.operation === "stream.bytes"
              ? "stream.bytes stream encode"
              : mode.operation === "stream.parse"
                ? "stream.parse stream parse"
                : mode.cast
                  ? "parse cast"
                  : "parse raw";
        if (filter && !dataset.toLowerCase().includes(filter) && !modeTag.includes(filter)) {
          continue;
        }
        for (const lib of mode.libs) {
          if (allowedLibs && !allowedLibs.has(lib)) {continue;}
          cases.push({
            dataset,
            datasetPath,
            operation: mode.operation,
            cast: mode.cast,
            lib,
            cacheKey: {
              runtime: "workerd",
              runtimeVersion: workerdVersion,
              arch: process.arch,
              platform: process.platform,
              operation: mode.operation,
              dataset,
              datasetStat,
              header: true,
              cast: mode.cast,
              lib: LIB_DISPLAY_NAME[lib],
              libFingerprint: getLibFingerprint(LIB_DISPLAY_NAME[lib], { sourceMode: "dist" }),
              harnessHash,
            },
          });
        }
      }
    }

    const results: Array<WorkerdMetric> = [];
    const cachedKeys = new Set<string>();
    const missing: Array<CaseSpec> = [];

    for (const c of cases) {
      if (!fresh) {
        const cached = readWorkerdCache(c.cacheKey);
        if (cached) {
          results.push(cached);
          cachedKeys.add(`${c.dataset}|${c.operation}|${String(c.cast)}|${LIB_DISPLAY_NAME[c.lib]}`);
          continue;
        }
      }
      missing.push(c);
    }

    if (missing.length > 0) {
      const configPath = await buildWorkerdBundle();
      const bytesMemo = new Map<string, { bytes: Uint8Array<ArrayBuffer>; nl: "\r\n" | "\n"; delim: "," | "\t" }>();

      try {
        for (const c of missing) {
          let loaded = bytesMemo.get(c.datasetPath);
          if (!loaded) {
            const bytes = new Uint8Array(await Bun.file(c.datasetPath).arrayBuffer());
            const nl = detectNewlineFromHead(c.datasetPath);
            const delim: "," | "\t" = c.dataset.endsWith(".tsv") ? "\t" : ",";
            loaded = { bytes, nl, delim };
            bytesMemo.set(c.datasetPath, loaded);
          }

          const metric = await runIsolatedCase({
            configPath,
            dataset: c.dataset,
            datasetBytes: loaded.bytes,
            delim: loaded.delim,
            nl: loaded.nl,
            operation: c.operation,
            cast: c.cast,
            lib: c.lib,
          });
          writeWorkerdCache(c.cacheKey, metric);
          results.push(metric);
        }
      } finally {
        await rm(TMP_DIR, { recursive: true, force: true });
      }
    }

    // Reorder results to match the canonical case order
    const byKey = new Map<string, WorkerdMetric>();
    for (const r of results) {
      byKey.set(`${r.dataset}|${r.operation}|${String(r.cast)}|${r.parser}`, r);
    }
    const ordered: Array<WorkerdMetric> = [];
    for (const c of cases) {
      const m = byKey.get(`${c.dataset}|${c.operation}|${String(c.cast)}|${LIB_DISPLAY_NAME[c.lib]}`);
      if (m) {ordered.push(m);}
    }

    printTables(ordered, cachedKeys);

    if (jsonPath) {
      await mkdir(path.dirname(jsonPath), { recursive: true });
      await Bun.write(jsonPath, JSON.stringify({ runtime: workerdVersion, results: ordered }, null, 2));
      console.log(`\nWrote JSON results to ${jsonPath}`);
    }
  },
});

await runMain(main);
