import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { gzipSync } from "node:zlib";

const distDir = path.resolve(import.meta.dir, "..", "dist");
const pkgPath = path.resolve(distDir, "..", "package.json");
const pkgJson = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
  name: string;
  exports: Record<string, unknown>;
};
const pkgName = pkgJson.name;
const require = createRequire(import.meta.url);

describe("dist bundle smoke tests", () => {
  test("package.json exposes unified async root, ./sync, and granular sync subpaths (no /client or /parallel)", () => {
    const keys = Object.keys(pkgJson.exports);
    expect(keys).toEqual([".", "./sync", "./parse", "./stringify", "./bytes", "./stream", "./webgpu"]);
    expect(pkgJson.exports["./client"]).toBeUndefined();
    expect(pkgJson.exports["./client/stream"]).toBeUndefined();
    expect(pkgJson.exports["./parallel"]).toBeUndefined();
    expect(pkgJson.exports["./parallel/threads"]).toBeUndefined();
    expect(pkgJson.exports["./parallel/web"]).toBeUndefined();
  });

  test("ESM async root bundle (dist/index.mjs) exports async API, unified stream, and terminatePool", async () => {
    expect(fs.existsSync(path.join(distDir, "parallel-threads-worker.mjs"))).toBe(true);
    const mod = await import(path.join(distDir, "index.mjs"));
    expect(mod.default).toBeUndefined();
    expect(mod.CSV).toBeUndefined();
    expect(mod.encode).toBeUndefined();
    expect(mod.forEach).toBeUndefined();

    expect(typeof mod.parse).toBe("function");
    expect(typeof mod.stringify).toBe("function");
    expect(typeof mod.bytes).toBe("function");
    expect(typeof mod.detectDelimiter).toBe("function");
    expect(typeof mod.detectNewline).toBe("function");
    expect(typeof mod.terminatePool).toBe("function");
    expect(typeof mod.StringColumn).toBe("function");
    expect(typeof mod.BooleanColumn).toBe("function");
    expect(typeof mod.stream).toBe("object");
    expect(typeof mod.stream.parse).toBe("function");
    expect(typeof mod.stream.stringify).toBe("function");
    expect(typeof mod.stream.bytes).toBe("function");

    expect(await mod.parse("a,b\n1,2")).toEqual([{ a: 1, b: 2 }]);
    expect(await mod.parse("1,2\n3,4", { header: false })).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(await mod.stringify([{ a: 1, b: "x" }])).toBe('"a","b"\r\n1,"x"');
    expect(await mod.bytes([{ a: 1, b: "x" }])).toEqual(new TextEncoder().encode('"a","b"\r\n1,"x"'));
    expect(mod.detectDelimiter("a;b\n1;2")).toBe(";");
    expect(mod.detectNewline("a,b\r\n1,2")).toBe("\r\n");
    expect([...mod.stream.parse("a,b\n1,2")]).toEqual([{ a: 1, b: 2 }]);
    expect([...mod.stream.stringify([{ a: 1, b: "x" }])].join("")).toBe('"a","b"\r\n1,"x"');
    const byteChunks: Array<Uint8Array> = [];
    for await (const chunk of mod.stream.bytes([{ a: 1, b: "x" }])) {byteChunks.push(chunk);}
    expect(Buffer.concat(byteChunks).toString("utf8")).toBe('"a","b"\r\n1,"x"');
    await mod.terminatePool();
  });

  test("CJS async root bundle (dist/index.cjs) exports async API and supports destructuring", async () => {
    const cjsPath = path.join(distDir, "index.cjs");
    delete require.cache[cjsPath];
    const mod = require(cjsPath);
    expect(typeof mod.parse).toBe("function");
    expect(typeof mod.stringify).toBe("function");
    expect(typeof mod.bytes).toBe("function");
    expect(typeof mod.terminatePool).toBe("function");
    expect(typeof mod.detectDelimiter).toBe("function");
    expect(typeof mod.detectNewline).toBe("function");
    expect(typeof mod.stream).toBe("object");
    expect(typeof mod.stream.parse).toBe("function");
    expect(typeof mod.stream.stringify).toBe("function");
    expect(typeof mod.stream.bytes).toBe("function");

    const { parse, stringify, bytes, stream, terminatePool } = mod;
    expect(await parse("a,b\n1,2")).toEqual([{ a: 1, b: 2 }]);
    expect(await parse("1,2\n3,4", { header: false })).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(await stringify([[1, "hi"]])).toBe('1,"hi"');
    expect(await bytes([[1, "hi"]])).toEqual(new TextEncoder().encode('1,"hi"'));
    expect([...stream.parse("a,b\n1,2")]).toEqual([{ a: 1, b: 2 }]);
    await terminatePool();
  });

  test("Sync ESM & CJS bundles (dist/sync.mjs, dist/sync.cjs) export synchronous core API", async () => {
    const syncEsm = await import(path.join(distDir, "sync.mjs"));
    expect(typeof syncEsm.parse).toBe("function");
    expect(typeof syncEsm.parseBytes).toBe("function");
    expect(typeof syncEsm.parseString).toBe("function");
    expect(typeof syncEsm.stringify).toBe("function");
    expect(typeof syncEsm.bytes).toBe("function");
    expect(typeof syncEsm.detectDelimiter).toBe("function");
    expect(typeof syncEsm.detectNewline).toBe("function");
    expect(typeof syncEsm.stream).toBe("object");
    expect(typeof syncEsm.stream.parse).toBe("function");
    expect(typeof syncEsm.stream.stringify).toBe("function");
    expect(typeof syncEsm.stream.bytes).toBe("function");

    expect(syncEsm.parse("a,b\n1,2")).toEqual([{ a: 1, b: 2 }]);
    expect(syncEsm.parseString("a,b\n1,2")).toEqual([{ a: 1, b: 2 }]);
    expect(syncEsm.parseBytes(new TextEncoder().encode("a,b\n1,2"))).toEqual([{ a: 1, b: 2 }]);
    expect(syncEsm.stringify([{ a: 1, b: "x" }])).toBe('"a","b"\r\n1,"x"');
    expect(syncEsm.bytes([{ a: 1, b: "x" }])).toEqual(new TextEncoder().encode('"a","b"\r\n1,"x"'));
    expect(syncEsm.detectDelimiter("a;b\n1;2")).toBe(";");
    expect(syncEsm.detectNewline("a,b\r\n1,2")).toBe("\r\n");
    expect([...syncEsm.stream.parse("a,b\n1,2")]).toEqual([{ a: 1, b: 2 }]);
    expect([...syncEsm.stream.stringify([{ a: 1, b: "x" }])].join("")).toBe('"a","b"\r\n1,"x"');
    expect(Buffer.concat([...syncEsm.stream.bytes([{ a: 1, b: "x" }])]).toString("utf8")).toBe(
      '"a","b"\r\n1,"x"'
    );

    const syncCjsPath = path.join(distDir, "sync.cjs");
    delete require.cache[syncCjsPath];
    const syncCjs = require(syncCjsPath);
    expect(syncCjs.parse("a,b\n1,2")).toEqual([{ a: 1, b: 2 }]);
    expect(syncCjs.stringify([[1, "hi"]])).toBe('1,"hi"');
    expect(syncCjs.bytes([[1, "hi"]])).toEqual(new TextEncoder().encode('1,"hi"'));
    expect([...syncCjs.stream.parse("a,b\n1,2")]).toEqual([{ a: 1, b: 2 }]);
  });

  test("Subpath ESM & CJS bundles (parse, stringify, bytes, stream) work independently", async () => {
    const parseEsm = await import(path.join(distDir, "parse.mjs"));
    expect(typeof parseEsm.parse).toBe("function");
    expect(typeof parseEsm.parseBytes).toBe("function");
    expect(typeof parseEsm.parseString).toBe("function");
    expect(typeof parseEsm.detectDelimiter).toBe("function");
    expect(typeof parseEsm.detectNewline).toBe("function");
    expect(parseEsm.parse("a,b\n1,2")).toEqual([{ a: 1, b: 2 }]);
    expect(parseEsm.detectDelimiter("a;b\n1;2")).toBe(";");
    expect(parseEsm.detectNewline("a,b\r\n1,2")).toBe("\r\n");

    const parseCjsPath = path.join(distDir, "parse.cjs");
    delete require.cache[parseCjsPath];
    const parseCjs = require(parseCjsPath);
    expect(parseCjs.parseString("a,b\n1,2")).toEqual([{ a: 1, b: 2 }]);
    expect(parseCjs.parseBytes(new TextEncoder().encode("a,b\n1,2"))).toEqual([{ a: 1, b: 2 }]);

    const stringifyEsm = await import(path.join(distDir, "stringify.mjs"));
    expect(typeof stringifyEsm.stringify).toBe("function");
    expect(stringifyEsm.stringify([{ a: 1 }])).toBe('"a"\r\n1');

    const stringifyCjsPath = path.join(distDir, "stringify.cjs");
    delete require.cache[stringifyCjsPath];
    const stringifyCjs = require(stringifyCjsPath);
    expect(stringifyCjs.stringify([[1, "x"]])).toBe('1,"x"');

    const bytesEsm = await import(path.join(distDir, "bytes.mjs"));
    expect(typeof bytesEsm.bytes).toBe("function");
    expect(bytesEsm.bytes([{ a: 1 }])).toEqual(new TextEncoder().encode('"a"\r\n1'));

    const bytesCjsPath = path.join(distDir, "bytes.cjs");
    delete require.cache[bytesCjsPath];
    const bytesCjs = require(bytesCjsPath);
    expect(bytesCjs.bytes([[1, "x"]])).toEqual(new TextEncoder().encode('1,"x"'));

    const streamEsm = await import(path.join(distDir, "stream.mjs"));
    expect(typeof streamEsm.parse).toBe("function");
    expect(typeof streamEsm.stringify).toBe("function");
    expect(typeof streamEsm.bytes).toBe("function");
    expect([...streamEsm.parse("a,b\n1,2")]).toEqual([{ a: 1, b: 2 }]);
    expect([...streamEsm.stringify([{ a: 1 }])].join("")).toBe('"a"\r\n1');
    expect(Buffer.concat([...streamEsm.bytes([{ a: 1 }])]).toString("utf8")).toBe('"a"\r\n1');

    const streamCjsPath = path.join(distDir, "stream.cjs");
    delete require.cache[streamCjsPath];
    const streamCjs = require(streamCjsPath);
    expect([...streamCjs.parse("a,b\n1,2")]).toEqual([{ a: 1, b: 2 }]);
  });

  test("Browser ESM root bundle (dist/browser.mjs) and worker exist and expose unified async API", async () => {
    expect(fs.existsSync(path.join(distDir, "client-worker.mjs"))).toBe(true);
    const browserMod = await import(path.join(distDir, "browser.mjs"));
    expect(typeof browserMod.parse).toBe("function");
    expect(typeof browserMod.stringify).toBe("function");
    expect(typeof browserMod.bytes).toBe("function");
    expect(typeof browserMod.detectDelimiter).toBe("function");
    expect(typeof browserMod.detectNewline).toBe("function");
    expect(typeof browserMod.stream).toBe("object");
    expect(typeof browserMod.stream.parse).toBe("function");
    expect(typeof browserMod.stream.stringify).toBe("function");
    expect(typeof browserMod.stream.bytes).toBe("function");
    expect(typeof browserMod.terminatePool).toBe("function");
    expect(typeof browserMod.StringColumn).toBe("function");
    expect(typeof browserMod.BooleanColumn).toBe("function");

    const rows = await browserMod.parse("a,b\n1,2", { worker: false });
    expect(rows).toEqual([{ a: 1, b: 2 }]);
    expect(await browserMod.stringify([{ a: 1, b: 2 }], { worker: false })).toBe('"a","b"\r\n1,2');
    expect(await browserMod.bytes([{ a: 1, b: 2 }], { worker: false })).toEqual(
      new TextEncoder().encode('"a","b"\r\n1,2')
    );
    expect(browserMod.detectDelimiter("a;b\n1;2")).toBe(";");
    expect(browserMod.detectNewline("a,b\r\n1,2")).toBe("\r\n");
  });

  test("TypeScript declaration files exist in dist/ for all entrypoints", () => {
    for (const base of ["index", "sync", "parse", "stringify", "bytes", "stream"]) {
      expect(fs.existsSync(path.join(distDir, `${base}.d.mts`))).toBe(true);
      expect(fs.existsSync(path.join(distDir, `${base}.d.cts`))).toBe(true);
    }
    expect(fs.existsSync(path.join(distDir, "browser.d.mts"))).toBe(true);
    expect(fs.existsSync(path.join(distDir, "workerd", "index.d.mts"))).toBe(true);
  });
});

type ConsumerFixture = [
  packageName: string,
  operation: string,
  input: string,
  engine: "text" | "scan" | "encode",
  maxGzipBytes?: number,
];

// The relative budgets cut the original Bun browser bundles by 30% for generic
// parse and 35% for browser async parse and stringify, measured with gzip level 9.
const consumerFixtures: Array<ConsumerFixture> = [
  [pkgName, "parse", "file", "scan", 36_300],
  [pkgName, "stringify", "rows", "encode", 20_500],
  [pkgName, "bytes", "rows", "encode"],
  [pkgName, "stream.parse", "file", "scan"],
  [pkgName, "stream.stringify", "rows", "encode"],
  [`${pkgName}/sync`, "stringify", "rows", "encode", 15_100],
  [`${pkgName}/sync`, "bytes", "rows", "encode", 15_100],
  [`${pkgName}/sync`, "parse", "input", "scan", 27_300],
  [`${pkgName}/sync`, "stream.parse", "input", "scan"],
  [`${pkgName}/sync`, "stream.stringify", "rows", "encode"],
  [`${pkgName}/stringify`, "stringify", "rows", "encode", 15_100],
  [`${pkgName}/bytes`, "bytes", "rows", "encode", 15_100],
  [`${pkgName}/parse`, "parse", "input", "scan", 27_300],
  [`${pkgName}/parse`, "parseString", "input", "text", 10_400],
  [`${pkgName}/parse`, "parseBytes", "input", "scan"],
  [`${pkgName}/stream`, "parse", "input", "scan"],
  [`${pkgName}/stream`, "stringify", "rows", "encode"],
  [`${pkgName}/stream`, "bytes", "rows", "encode"],
];

function embeddedWASMExports(bundle: string): Array<string> {
  // Match the WASM magic and version bytes, then inspect the modules directly.
  // This catches an emitted payload even if the calls into it were removed.
  const binaries = bundle.matchAll(
    /\[\s*0,\s*97,\s*115,\s*109,\s*1,\s*0,\s*0,\s*0,(?:\s*\d+,)*\s*\d+\s*\]/g
  );
  return Array.from(binaries).flatMap(([literal]) => {
    const bytes = Uint8Array.from(JSON.parse(literal));
    return WebAssembly.Module.exports(new WebAssembly.Module(bytes)).map(({ name }) => name);
  });
}

describe("browser consumer bundles", () => {
  for (const [packageName, operation, input, engine, maxGzipBytes] of consumerFixtures) {
    test(`${packageName} tree-shakes a standalone ${operation} consumer`, async () => {
      // Resolve the package's published exports from a virtual consumer entrypoint.
      const entrypoint = path.resolve(distDir, "..", "consumer.mjs");
      const namespace = operation.startsWith("stream.");
      const binding = namespace ? "stream" : operation;
      const { outputs } = await Bun.build({
        entrypoints: [entrypoint],
        files: {
          [entrypoint]: `import { ${binding} } from "${packageName}";\nconsole.log(${operation}(${input}));\n`,
        },
        target: "browser",
        minify: true,
      });
      expect(outputs).toHaveLength(1);
      const bundle = await outputs[0]!.text();
      const wasmExports = embeddedWASMExports(bundle);
      const usesBrowserRoot = packageName === pkgName;

      expect(wasmExports.includes("scan")).toBe(engine === "scan");
      expect(wasmExports.includes("encode")).toBe(engine === "encode");
      expect(bundle.includes("Unknown cast type:")).toBe(engine !== "encode");
      expect(bundle.includes("Unknown encode cast type:")).toBe(engine === "encode");
      expect(/\bnew Worker\(/.test(bundle)).toBe(usesBrowserRoot);
      expect(bundle).not.toMatch(/node:worker_threads|parallel-threads-worker\.mjs/);
      expect(wasmExports).not.toContain("packChunk");
      expect(wasmExports).not.toContain("packAllF64");
      expect(wasmExports).not.toContain("packAllF64Shared");
      expect(wasmExports).not.toContain("countLinesShared");
      if (usesBrowserRoot) {
        expect(bundle.includes('"encode-result"')).toBe(engine === "encode");
        if (engine === "encode") {expect(bundle).not.toMatch(/["'](?:parse-result|stream-batch|slice-unsafe)["']/);}
      }
      if (!usesBrowserRoot || engine === "encode") {
        expect(bundle).not.toMatch(/\bgetBytes\(/);
        expect(bundle.includes(".getReader()")).toBe(
          (namespace || packageName === `${pkgName}/stream`) && engine === "scan"
        );
      }
      if (engine === "text") {
        expect(wasmExports).toEqual([]);
        expect(bundle).not.toContain("WebAssembly.");
        expect(bundle).not.toContain("s,b,cs,tl,t,ec,cur,out,cb");
        expect(bundle).not.toMatch(/new TextDecoder\(["']latin1["']\)/);
      }
      if (maxGzipBytes !== undefined) {
        expect(gzipSync(bundle, { level: 9 }).byteLength).toBeLessThanOrEqual(maxGzipBytes);
      }
    });
  }
});

describe("workerd (Cloudflare Workers) static WASM build", () => {
  test("ships valid static .wasm binaries and workerd entrypoints without runtime WASM compilation or worker_threads", () => {
    const scannerWasm = fs.readFileSync(path.join(distDir, "scanner.wasm"));
    const encoderWasm = fs.readFileSync(path.join(distDir, "encoder.wasm"));
    expect(WebAssembly.validate(scannerWasm)).toBe(true);
    expect(WebAssembly.validate(encoderWasm)).toBe(true);
    expect(WebAssembly.Module.exports(new WebAssembly.Module(scannerWasm)).map((e) => e.name)).toContain("scan");
    expect(WebAssembly.Module.exports(new WebAssembly.Module(encoderWasm)).map((e) => e.name)).toContain("encode");

    const workerdDir = path.join(distDir, "workerd");
    for (const entry of ["index.mjs", "sync.mjs", "parse.mjs", "stringify.mjs", "bytes.mjs", "stream.mjs"]) {
      expect(fs.existsSync(path.join(workerdDir, entry))).toBe(true);
    }

    const workerdFiles = fs.readdirSync(workerdDir).filter((f) => f.endsWith(".mjs"));
    let seesScannerImport = false;
    let seesEncoderImport = false;
    for (const file of workerdFiles) {
      const code = fs.readFileSync(path.join(workerdDir, file), "utf8");
      expect(code).not.toContain("new WebAssembly.Module");
      expect(code).not.toContain("node:worker_threads");
      expect(embeddedWASMExports(code)).toEqual([]);
      if (code.includes('"../scanner.wasm"')) {seesScannerImport = true;}
      if (code.includes('"../encoder.wasm"')) {seesEncoderImport = true;}
    }
    expect(seesScannerImport).toBe(true);
    expect(seesEncoderImport).toBe(true);

    // Workerd root index.mjs exports async parse/stringify/bytes matching the root contract
    const workerdIndex = fs.readFileSync(path.join(workerdDir, "index.mjs"), "utf8");
    expect(workerdIndex).toContain("async function parse");
    expect(workerdIndex).toContain("async function stringify");
    expect(workerdIndex).toContain("async function bytes");
    expect(workerdIndex).toContain("terminatePool");
  });

  test("workerd export conditions resolve static .wasm modules cleanly for standalone consumers", async () => {
    const entrypoint = path.resolve(distDir, "..", "workerd-consumer.mjs");
    for (const [subpath, binding, call, expectedWasm, forbiddenWasm] of [
      [pkgName, "parse", "await parse(input)", "scanner.wasm", "encoder.wasm"],
      [pkgName, "stringify", "await stringify(rows)", "encoder.wasm", "scanner.wasm"],
      [`${pkgName}/sync`, "parse", "parse(input)", "scanner.wasm", "encoder.wasm"],
      [`${pkgName}/parse`, "parse", "parse(input)", "scanner.wasm", "encoder.wasm"],
      [`${pkgName}/stringify`, "stringify", "stringify(rows)", "encoder.wasm", "scanner.wasm"],
      [`${pkgName}/bytes`, "bytes", "bytes(rows)", "encoder.wasm", "scanner.wasm"],
      [`${pkgName}/stream`, "parse", "parse(input)", "scanner.wasm", "encoder.wasm"],
    ] as const) {
      const { outputs } = await Bun.build({
        entrypoints: [entrypoint],
        files: {
          [entrypoint]: `import { ${binding} } from "${subpath}";\nconsole.log(${call});\n`,
        },
        conditions: ["workerd"],
        external: ["*.wasm"],
        minify: true,
      });
      expect(outputs).toHaveLength(1);
      const bundle = await outputs[0]!.text();
      expect(bundle).not.toContain("new WebAssembly.Module");
      expect(bundle).not.toContain("node:worker_threads");
      expect(embeddedWASMExports(bundle)).toEqual([]);
      expect(bundle).toContain(expectedWasm);
      expect(bundle).not.toContain(forbiddenWasm);
    }
  });
});
