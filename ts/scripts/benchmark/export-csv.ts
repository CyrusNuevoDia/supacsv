import path from "node:path";
import { defineCommand, runMain } from "citty";
import type { stringify as csvStringify } from "../../src/sync";

interface CSVModule {
  stringify: typeof csvStringify;
}

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const DATASETS_DIR = path.join(REPO_ROOT, "datasets");
const BENCH_DIR = path.resolve(import.meta.dir, "..", "..", "benchmarks");

async function readJson<T>(p: string): Promise<T> {
  return (await Bun.file(p).json()) as T;
}

async function readJsonl<T>(p: string): Promise<Array<T>> {
  const file = Bun.file(p);
  if (!(await file.exists())) {return [];}
  return (await file.text())
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as T);
}

const LIB_KEY_TO_NAME = new Map<string, string>([
  ["supacsv", "supacsv"],
  ["supacsv/parallel", "supacsv"],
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
  ["supacsv/parallel", "supacsv"],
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

const main = defineCommand({
  meta: {
    name: "export-csv",
    description: "Merge raw benchmark JSON/JSONL outputs into ts/benchmarks/{bun,node,chrome,workerd}.csv",
  },
  args: {
    runtime: {
      type: "positional",
      description: "Target runtime to export (bun | node | chrome | workerd)",
      required: true,
    },
    "data-dir": {
      type: "string",
      default: "/tmp/supacsv-bench",
      description: "Directory containing raw mitata/ram/chrome/workerd JSON outputs",
      valueHint: "dir",
    },
  },
  async run({ args }) {
    const rt = args.runtime;
    if (rt !== "bun" && rt !== "node" && rt !== "chrome" && rt !== "workerd") {
      throw new Error(`Invalid runtime "${rt}". Expected one of: bun, node, chrome, workerd`);
    }
    const DATA = args["data-dir"];

    const distEntry = new URL("../../dist/sync.mjs", import.meta.url).href;
    const CSV = (await import(distEntry)) as CSVModule;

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

      const mitataPayload = await readJson<{ runtime: string; results: Array<MitataRow> }>(
        path.join(DATA, `mitata-${rt}.json`)
      );
      const inmem = await readJsonl<RamRow>(path.join(DATA, `ram-inmem-${rt}.jsonl`));
      const bytesRam = [
        ...(await readJsonl<RamRow>(path.join(DATA, `ram-bytes-${rt}.jsonl`))),
        ...(await readJsonl<RamRow>(path.join(DATA, `ram-encode-${rt}.jsonl`))),
      ];
      const streamBytesRam = await readJsonl<RamRow>(path.join(DATA, `ram-stream-bytes-${rt}.jsonl`));
      const colRam = await readJsonl<RamRow>(path.join(DATA, `ram-columnar-${rt}.jsonl`));
      const s1m = await readJsonl<RamRow>(path.join(DATA, `ram-stream-${rt}.jsonl`));
      const s10m = await readJsonl<RamRow>(path.join(DATA, `ram-10m-${rt}.jsonl`));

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

      // 1. Mitata results (parse header true/false × cast false/true, bytes, stream.bytes, columnar)
      for (const r of mitataPayload.results) {
        const [prefix = "", modeRaw = ""] = r.group.split(" — ");
        const dataset = prefix.split(" ")[0]!;
        const parser = MITATA_NAME_TO_CANON.get(r.name) ?? r.name;
        const isStreamBytes = modeRaw.includes("stream.bytes");
        const isBytes = !isStreamBytes && (modeRaw.includes("bytes") || modeRaw.includes("encode"));
        const isColumnar = modeRaw.includes("columnar");
        const operation = isStreamBytes
          ? "stream.bytes"
          : isBytes
            ? "bytes"
            : isColumnar
              ? "columnar"
              : "parse";
        const header = isBytes || isStreamBytes || isColumnar ? true : modeRaw.includes("header: true");
        const cast: boolean | "" =
          isBytes || isStreamBytes
            ? ""
            : isColumnar
              ? true
              : modeRaw.includes("cast: true");

        let ramMatch: RamRow | undefined;
        if (isStreamBytes) {
          ramMatch = streamBytesRam.find(
            (x) => x.file === dataset && (LIB_KEY_TO_NAME.get(x.lib) ?? x.lib) === parser
          );
        } else if (isBytes) {
          ramMatch = bytesRam.find(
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

      // 2. Streaming parse (core datasets, 1M, and 10M)
      for (const row of [...s1m, ...s10m]) {
        const file = Bun.file(path.join(DATASETS_DIR, row.file));
        const size = (await file.exists()) ? file.size : 0;
        pushUnique({
          runtime: mitataPayload.runtime,
          dataset: row.file,
          size_bytes: size,
          operation: "stream.parse",
          header: row.header ?? true,
          cast: Boolean(row.cast),
          parser: LIB_KEY_TO_NAME.get(row.lib) ?? row.lib,
          mib_per_sec: Number((row.mbPerSec ?? 0).toFixed(1)),
          p50_ms: Number((row.elapsedMs ?? 0).toFixed(3)),
          peak_rss_delta_mib: row.rssDeltaMB,
        });
      }

      const csvOut = CSV.stringify(outRows, { header: true, newline: "\n" });
      const outPath = path.join(BENCH_DIR, `${rt}.csv`);
      await Bun.write(outPath, csvOut + "\n");
      console.log(`Wrote ${outRows.length} rows to ${outPath}`);
    } else if (rt === "workerd") {
      interface WorkerdRow {
        dataset: string;
        sizeBytes: number;
        operation: "parse" | "stream.parse" | "bytes" | "stream.bytes";
        header: boolean;
        cast: boolean | null;
        parser: string;
        mbPerSec: number;
        p50Ms: number;
        rssDeltaMB: number;
        rows: number;
      }

      const workerdPath = path.join(DATA, "workerd.json");
      if (!(await Bun.file(workerdPath).exists())) {
        throw new Error(`No workerd benchmark JSON file found at ${workerdPath}`);
      }
      const payload = await readJson<{ runtime: string; results: Array<WorkerdRow> }>(workerdPath);

      const outRows: Array<Record<string, unknown>> = [];
      const seenKeys = new Set<string>();
      for (const r of payload.results) {
        const isEncodeOp = r.operation === "bytes" || r.operation === "stream.bytes";
        const castVal: boolean | "" = isEncodeOp ? "" : Boolean(r.cast);
        const key = [r.dataset, r.operation, r.header, castVal, r.parser].join("|");
        if (seenKeys.has(key)) {continue;}
        seenKeys.add(key);

        outRows.push({
          runtime: payload.runtime,
          dataset: r.dataset,
          size_bytes: r.sizeBytes,
          operation: r.operation,
          header: r.header,
          cast: castVal,
          parser: r.parser,
          mib_per_sec: Number(r.mbPerSec.toFixed(1)),
          p50_ms: Number(r.p50Ms.toFixed(3)),
          peak_rss_delta_mib: Number(r.rssDeltaMB.toFixed(2)),
        });
      }

      const csvOut = CSV.stringify(outRows, { header: true, newline: "\n" });
      const outPath = path.join(BENCH_DIR, "workerd.csv");
      await Bun.write(outPath, csvOut + "\n");
      console.log(`Wrote ${outRows.length} rows to ${outPath}`);
    } else {
      interface ChromeRow {
        dataset: string;
        sizeBytes: number;
        operation?: "parse" | "stream.parse" | "bytes" | "stream.bytes" | "encode" | "stream";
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
        "chrome-bytes.json",
        "chrome-stream-bytes.json",
        "chrome-stream.json",
        "chrome-encode.json",
        "chrome-bench.json",
      ]) {
        const p = path.join(DATA, f);
        if (await Bun.file(p).exists()) {candidateFiles.push(p);}
      }

      if (candidateFiles.length === 0) {
        throw new Error(`No Chrome benchmark JSON files found in ${DATA}`);
      }

      const outRows: Array<Record<string, unknown>> = [];
      const seenKeys = new Set<string>();
      let chromeLabel = "Chrome 158";

      for (const filePath of candidateFiles) {
        const payload = await readJson<{ userAgent: string; results: Array<ChromeRow> }>(filePath);
        const verMatch = payload.userAgent.match(/Chrome\/(\d+)/);
        if (verMatch?.[1]) {chromeLabel = `Chrome ${verMatch[1]}`;}

        const baseName = path.basename(filePath);
        const inferredStreamBytes = baseName.includes("stream-bytes");
        const inferredBytes = !inferredStreamBytes && (baseName.includes("bytes") || baseName.includes("encode"));
        const inferredStreamParse = !inferredStreamBytes && baseName.includes("stream");
        const inferredCast = baseName.includes("cast");

        for (const r of payload.results) {
          const mb = r.sizeBytes / (1024 * 1024);
          const rawOp =
            r.operation ??
            (inferredStreamBytes
              ? "stream.bytes"
              : inferredBytes
                ? "bytes"
                : inferredStreamParse
                  ? "stream.parse"
                  : "parse");
          const operation =
            rawOp === "encode" ? "bytes" : rawOp === "stream" ? "stream.parse" : rawOp;
          const isEncodeOp = operation === "bytes" || operation === "stream.bytes";
          const header = r.header ?? true;
          const cast =
            isEncodeOp ? "" : r.cast !== undefined && r.cast !== null ? r.cast : inferredCast;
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
      await Bun.write(outPath, csvOut + "\n");
      console.log(`Wrote ${outRows.length} rows to ${outPath}`);
    }
  },
});

await runMain(main);
