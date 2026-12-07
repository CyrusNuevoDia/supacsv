/**
 * Deterministic filesystem cache for TypeScript benchmark runners (Bun, Node, Chrome).
 *
 * Compatible with both Bun and Node (uses only node:crypto, node:fs, node:path).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const TS_ROOT = path.resolve(import.meta.dirname, "..", "..");
export const REPO_ROOT = path.resolve(TS_ROOT, "..");
export const DATASETS_DIR = path.join(REPO_ROOT, "datasets");
export const CACHE_DIR = path.join(TS_ROOT, "benchmarks", ".cache");

export interface CacheKey {
  runtime: "bun" | "node" | "chrome";
  runtimeVersion: string;
  arch: string;
  platform: string;
  operation: string;
  dataset: string;
  datasetStat: string;
  header: boolean;
  cast: boolean | null;
  lib: string;
  libFingerprint: string;
  harnessHash: string;
  extra?: Record<string, unknown>;
}

interface CacheEnvelope<T> {
  key: CacheKey;
  value: T;
  cachedAt: string;
}

const SUPACSV_LIBS = new Set([
  "supacsv",
  "supacsv/parallel",
  "supacsv/client",
  "supacsv/client (worker)",
  "csvjs",
  "csvjs-wasm",
  "csvjs-str",
]);

const COMPETITOR_PACKAGE_MAP = new Map<string, string>([
  ["papa", "papaparse"],
  ["papaparse", "papaparse"],
  ["papaparse (main)", "papaparse"],
  ["papaparse (worker)", "papaparse"],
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

const fingerprintMemo = new Map<string, string>();
const fileHashMemo = new Map<string, string>();
const datasetStatMemo = new Map<string, string>();

function collectFilesRecursive(dir: string, exts: Set<string>, out: Array<string>): void {
  if (!fs.existsSync(dir)) {return;}
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, exts, out);
    } else if (entry.isFile() && exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

function hashDirectory(dir: string, exts: Set<string>): string {
  const files: Array<string> = [];
  collectFilesRecursive(dir, exts, files);
  files.sort();
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(path.relative(dir, file));
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Computes a deterministic fingerprint for a benchmarked library:
 * - For supacsv / supacsv/parallel / supacsv/client: SHA-256 of built ts/dist/ JS/WASM files
 *   (or ts/src/** when `sourceMode === "src"` or ts/dist/ does not exist).
 * - For competitor packages: installed version from ts/node_modules/<pkg>/package.json.
 */
export function getLibFingerprint(
  lib: string,
  opts?: { sourceMode?: "dist" | "src" }
): string {
  const norm = lib.trim().toLowerCase();
  const mode = opts?.sourceMode ?? "dist";
  const memoKey = `${mode}:${norm}`;
  const cached = fingerprintMemo.get(memoKey);
  if (cached !== undefined) {return cached;}

  let result: string;
  if (SUPACSV_LIBS.has(norm)) {
    const distDir = path.join(TS_ROOT, "dist");
    const srcDir = path.join(TS_ROOT, "src");
    if (mode === "src" || !fs.existsSync(distDir)) {
      result = `src:${hashDirectory(srcDir, new Set([".ts", ".mts", ".js", ".mjs", ".wasm"]))}`;
    } else {
      result = `dist:${hashDirectory(distDir, new Set([".mjs", ".cjs", ".js", ".wasm"]))}`;
    }
  } else {
    const pkgName = COMPETITOR_PACKAGE_MAP.get(norm) ?? norm;
    const pkgJsonPath = path.join(TS_ROOT, "node_modules", pkgName, "package.json");
    if (fs.existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { version?: string };
      result = `${pkgName}@${pkg.version ?? "unknown"}`;
    } else {
      result = `${pkgName}@missing`;
    }
  }

  fingerprintMemo.set(memoKey, result);
  return result;
}

/**
 * Fast stat-based fingerprint (`${size}:${Math.trunc(mtimeMs)}`) so multi-GB datasets
 * are never read just to compute a cache key.
 */
export function getDatasetStat(datasetPath: string): string {
  const cached = datasetStatMemo.get(datasetPath);
  if (cached !== undefined) {return cached;}
  const st = fs.statSync(datasetPath);
  const statStr = `${st.size}:${Math.trunc(st.mtimeMs)}`;
  datasetStatMemo.set(datasetPath, statStr);
  return statStr;
}

/**
 * SHA-256 digest of one or more benchmark harness script files.
 */
export function getHarnessHash(scriptPaths: Array<string>): string {
  const memoKey = scriptPaths.join("|");
  const cached = fileHashMemo.get(memoKey);
  if (cached !== undefined) {return cached;}

  const hash = crypto.createHash("sha256");
  for (const p of scriptPaths) {
    hash.update(path.basename(p));
    hash.update("\0");
    hash.update(fs.readFileSync(p));
    hash.update("\0");
  }
  const digest = hash.digest("hex");
  fileHashMemo.set(memoKey, digest);
  return digest;
}

export interface JsRuntimeInfo {
  runtime: "bun" | "node";
  runtimeVersion: string;
  runtimeLabel: string;
}

export function getJsRuntimeInfo(): JsRuntimeInfo {
  const bunObj = (globalThis as { Bun?: { version: string } }).Bun;
  if (bunObj) {
    return {
      runtime: "bun",
      runtimeVersion: bunObj.version,
      runtimeLabel: `Bun ${bunObj.version} (JavaScriptCore)`,
    };
  }
  return {
    runtime: "node",
    runtimeVersion: process.version,
    runtimeLabel: `Node ${process.version} (V8)`,
  };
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

export function computeCacheDigest(key: CacheKey): string {
  return crypto.createHash("sha256").update(stableStringify(key)).digest("hex");
}

function getCacheFilePath(key: CacheKey): string {
  return path.join(CACHE_DIR, `${computeCacheDigest(key)}.json`);
}

export function readCache<T>(key: CacheKey): T | null {
  const filePath = getCacheFilePath(key);
  if (!fs.existsSync(filePath)) {return null;}
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as CacheEnvelope<T>;
    if (!parsed || typeof parsed !== "object" || !("value" in parsed)) {return null;}
    return parsed.value;
  } catch {
    return null;
  }
}

export interface CacheModule {
  TS_ROOT: string;
  REPO_ROOT: string;
  DATASETS_DIR: string;
  CACHE_DIR: string;
  getLibFingerprint: typeof getLibFingerprint;
  getDatasetStat: typeof getDatasetStat;
  getHarnessHash: typeof getHarnessHash;
  getJsRuntimeInfo: typeof getJsRuntimeInfo;
  computeCacheDigest: typeof computeCacheDigest;
  readCache: typeof readCache;
  writeCache: typeof writeCache;
}

export function writeCache<T>(key: CacheKey, value: T): void {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const filePath = getCacheFilePath(key);
  const envelope: CacheEnvelope<T> = {
    key,
    value,
    cachedAt: new Date().toISOString(),
  };
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2));
  fs.renameSync(tmpPath, filePath);
}
