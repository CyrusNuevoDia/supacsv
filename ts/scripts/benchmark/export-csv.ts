import fs from "node:fs";
import path from "node:path";
import type { stringify as csvStringify } from "../../src/index";

interface CSVModule {
  stringify: typeof csvStringify;
}

const benchDir = import.meta.dirname;
const DATASETS_DIR = path.resolve(benchDir, "..", "..", "..", "datasets");
const BENCH_DIR = path.resolve(benchDir, "..", "..", "benchmarks");
fs.mkdirSync(BENCH_DIR, { recursive: true });

const distEntry = new URL("../../dist/index.mjs", import.meta.url).href;
const CSV = (await import(distEntry)) as CSVModule;

const rt = process.argv[2] as "bun" | "node" | "chrome";
const dataDirIdx = process.argv.indexOf("--data-dir");
const DATA =
  dataDirIdx !== -1 && process.argv[dataDirIdx + 1]
    ? process.argv[dataDirIdx + 1]!
    : "/tmp/supacsv-bench";

function readJson<T>(p: string): T {
  return JSON.parse(fs.readFileSync(p, "utf8")) as T;
}

function readJsonl<T>(p: string): Array<T> {
  if (!fs.existsSync(p)) {return [];}
  return fs
    .readFileSync(p, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as T);
}

const LIB_KEY_TO_NAME = new Map<string, string>([
  ["supacsv", "supacsv"],
  ["supacsv/parallel", "supacsv/parallel"],
  ["csvjs-wasm", "supacsv"],
  ["csvjs-str", "supacsv"],
  ["papa", "PapaParse"],
  ["d3", "d3-dsv"],
  ["stdcsv", "@std/csv"],
  ["csvparser", "csv-parser"],
  ["neatcsv", "neat-csv"],
  ["csvsync", "csv"],
  ["fastcsv", "fast-csv"],
  ["polars", "nodejs-polars"],
]);

const MITATA_NAME_TO_CANON = new Map<string, string>([
  ["supacsv", "supacsv"],
  ["supacsv/parallel", "supacsv/parallel"],
  ["PapaParse", "PapaParse"],
  ["d3-dsv", "d3-dsv"],
  ["@std/csv", "@std/csv"],
  ["csv (sync)", "csv"],
  ["csv (sync cast: true)", "csv"],
  ["fast-csv", "fast-csv"],
  ["csv-parser", "csv-parser"],
  ["neat-csv", "neat-csv"],
  ["nodejs-polars", "nodejs-polars"],
  ["nodejs-polars (toRecords)", "nodejs-polars (toRecords)"],
]);

if (rt === "bun" || rt === "node") {
  interface MitataRow {
    group: string;
    name: string;
    byteSize: number;
    p50Ns: number;
    mbPerSec: number;
  }
  interface RamRow {
    file: string;
    lib: string;
    mode: string;
    header?: boolean;
    cast?: boolean | null;
    rows: number;
    elapsedMs?: number;
    mbPerSec?: number;
    rssDeltaMB: number;
    peakHeapDeltaMB: number;
  }

  const mitataPayload = readJson<{ runtime: string; results: Array<MitataRow> }>(
    path.join(DATA, `mitata-${rt}.json`)
  );
  const inmem = readJsonl<RamRow>(path.join(DATA, `ram-inmem-${rt}.jsonl`));
  const encRam = readJsonl<RamRow>(path.join(DATA, `ram-encode-${rt}.jsonl`));
  const colRam = readJsonl<RamRow>(path.join(DATA, `ram-columnar-${rt}.jsonl`));
  const s1m = readJsonl<RamRow>(path.join(DATA, `ram-stream-${rt}.jsonl`));
  const s10m = readJsonl<RamRow>(path.join(DATA, `ram-10m-${rt}.jsonl`));

  const outRows: Array<Record<string, unknown>> = [];
  const seenKeys = new Set<string>();

  const pushUnique = (row: Record<string, unknown>) => {
    const key = [
      row.dataset,
      row.operation,
      row.header,
      row.cast,
      row.parser,
    ].join("|");
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate benchmark CSV row key: ${key}`);
    }
    seenKeys.add(key);
    outRows.push(row);
  };

  // 1. Mitata results (parse header true/false × cast false/true, encode, columnar)
  for (const r of mitataPayload.results) {
    const [prefix = "", modeRaw = ""] = r.group.split(" — ");
    const dataset = prefix.split(" ")[0]!;
    const parser = MITATA_NAME_TO_CANON.get(r.name) ?? r.name;
    const isEncode = modeRaw.includes("encode");
    const isColumnar = modeRaw.includes("columnar");
    const operation = isEncode ? "encode" : isColumnar ? "columnar" : "parse";
    const header = isEncode || isColumnar ? true : modeRaw.includes("header: true");
    const cast: boolean | "" = isEncode
      ? ""
      : isColumnar
        ? true
        : modeRaw.includes("cast: true");

    let ramMatch: RamRow | undefined;
    if (isEncode) {
      ramMatch = encRam.find(
        (x) => x.file === dataset && (LIB_KEY_TO_NAME.get(x.lib) ?? x.lib) === parser
      );
    } else if (isColumnar) {
      ramMatch = colRam.find(
        (x) => x.file === dataset && (LIB_KEY_TO_NAME.get(x.lib) ?? x.lib) === parser
      );
    } else {
      ramMatch = inmem.find(
        (x) =>
          x.file === dataset &&
          (LIB_KEY_TO_NAME.get(x.lib) ?? x.lib) === parser &&
          (x.header ?? true) === header &&
          Boolean(x.cast) === Boolean(cast)
      );
    }

    pushUnique({
      runtime: mitataPayload.runtime,
      dataset,
      size_bytes: r.byteSize,
      operation,
      header,
      cast,
      parser,
      mib_per_sec: Number(r.mbPerSec.toFixed(1)),
      p50_ms: Number((r.p50Ns / 1e6).toFixed(3)),
      peak_rss_delta_mib: ramMatch ? ramMatch.rssDeltaMB : "",
    });
  }

  // 2. Streaming 1M and 10M
  for (const row of [...s1m, ...s10m]) {
    const fullPath = path.join(DATASETS_DIR, row.file);
    const size = fs.existsSync(fullPath) ? fs.statSync(fullPath).size : 0;
    pushUnique({
      runtime: mitataPayload.runtime,
      dataset: row.file,
      size_bytes: size,
      operation: "stream",
      header: row.header ?? true,
      cast: Boolean(row.cast),
      parser: LIB_KEY_TO_NAME.get(row.lib) ?? row.lib,
      mib_per_sec: Number((row.mbPerSec ?? 0).toFixed(1)),
      p50_ms: Number((row.elapsedMs ?? 0).toFixed(1)),
      peak_rss_delta_mib: row.rssDeltaMB,
    });
  }

  const csvOut = CSV.stringify(outRows, { header: true, newline: "\n" });
  const outPath = path.join(BENCH_DIR, `${rt}.csv`);
  fs.writeFileSync(outPath, csvOut + "\n", "utf8");
  console.log(`Wrote ${outRows.length} rows to ${outPath}`);
} else if (rt === "chrome") {
  interface ChromeRow {
    dataset: string;
    sizeBytes: number;
    operation?: "parse" | "encode";
    header?: boolean;
    cast?: boolean | null;
    mode: string;
    worker: boolean;
    wallMs: number;
    maxFrameDeltaMs: number;
    heapDeltaMB: number;
    rows: number;
  }

  const candidateFiles: Array<string> = [];
  for (const f of [
    "chrome-parse-raw.json",
    "chrome-parse-cast.json",
    "chrome-encode.json",
    "chrome-bench.json",
  ]) {
    const p = path.join(DATA, f);
    if (fs.existsSync(p)) {candidateFiles.push(p);}
  }

  if (candidateFiles.length === 0) {
    throw new Error(`No Chrome benchmark JSON files found in ${DATA}`);
  }

  const outRows: Array<Record<string, unknown>> = [];
  const seenKeys = new Set<string>();
  let chromeLabel = "Chrome 158";

  for (const filePath of candidateFiles) {
    const payload = readJson<{ userAgent: string; results: Array<ChromeRow> }>(filePath);
    const verMatch = payload.userAgent.match(/Chrome\/(\d+)/);
    if (verMatch?.[1]) {chromeLabel = `Chrome ${verMatch[1]}`;}

    const inferredEncode = path.basename(filePath).includes("encode");
    const inferredCast = path.basename(filePath).includes("cast");

    for (const r of payload.results) {
      const mb = r.sizeBytes / (1024 * 1024);
      const operation = r.operation ?? (inferredEncode ? "encode" : "parse");
      const header = r.header ?? true;
      const cast =
        operation === "encode" ? "" : r.cast !== undefined && r.cast !== null ? r.cast : inferredCast;
      const key = [r.dataset, operation, header, cast, r.mode].join("|");
      if (seenKeys.has(key)) {continue;}
      seenKeys.add(key);

      outRows.push({
        runtime: chromeLabel,
        dataset: r.dataset,
        size_bytes: r.sizeBytes,
        operation,
        header,
        cast,
        parser: r.mode,
        worker: r.worker,
        mib_per_sec: Number((mb / (r.wallMs / 1000)).toFixed(1)),
        wall_ms: Number(r.wallMs.toFixed(2)),
        max_raf_ms: Number(r.maxFrameDeltaMs.toFixed(1)),
        peak_js_heap_delta_mib: r.heapDeltaMB,
        rows: r.rows,
      });
    }
  }

  const csvOut = CSV.stringify(outRows, { header: true, newline: "\n" });
  const outPath = path.join(BENCH_DIR, "chrome.csv");
  fs.writeFileSync(outPath, csvOut + "\n", "utf8");
  console.log(`Wrote ${outRows.length} rows to ${outPath}`);
}
