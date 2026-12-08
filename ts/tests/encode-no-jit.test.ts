import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { escapeQuotesAt, writeUtf8Quoted } from "../src/encode-fields";

const tsRoot = path.resolve(import.meta.dir, "..");
const syncDist = path.join(tsRoot, "dist", "sync.mjs");

describe("encode-fields helpers", () => {
  test("escapeQuotesAt escapes 1, 2, and 3+ quotes from known first index", () => {
    for (const s of ['"', 'a"b', '"a"b', 'a"b"c', 'a"b"c"d', '""""']) {
      const first = s.indexOf('"');
      expect(escapeQuotesAt(s, first)).toBe(s.replaceAll('"', '""'));
    }
  });

  test("writeUtf8Quoted matches TextEncoder + RFC 4180 across ASCII, UTF-8, and surrogates", () => {
    const encoder = new TextEncoder();
    const cases = [
      "",
      "plain",
      'say "hi"',
      '""',
      "café naïve",
      "日本語テスト",
      "rocket 🚀 and 👨‍👩‍👧‍👦",
      "lone high \uD800 mid",
      "lone high end \uDBFF",
      "lone low \uDC00 mid",
      "reversed \uDC00\uD800 pair",
      "high+ascii \uD83Da",
      'quote " + 🚀 + \r\n + ,',
    ];
    for (const delimCode of [44, 9, 124]) {
      const delim = String.fromCharCode(delimCode);
      for (const s of cases) {
        const buf = new Uint8Array(s.length * 3 + 4);
        const end = writeUtf8Quoted(buf, 0, s, delimCode);
        const expected = encoder.encode(`"${s.replaceAll('"', '""')}"${delim}`);
        expect(buf.subarray(0, end)).toEqual(expected);
      }
    }
  });
});

describe("non-JIT V8 encode parity (--disallow-code-generation-from-strings)", () => {
  test("bytes(), stream.bytes(), and stringify() match byte-for-byte across all 3 engines and edge cases", () => {
    const script = `
      import assert from "node:assert/strict";
      import { bytes, stringify, stream } from ${JSON.stringify(syncDist)};

      const encoder = new TextEncoder();

      function checkAll(label, rows, opts) {
        const expected = encoder.encode(stringify(rows, opts));
        const gotBytes = bytes(rows, opts);
        assert.deepEqual(gotBytes, expected, label + " bytes() mismatch");

        const chunks = [];
        for (const chunk of stream.bytes(rows, opts)) chunks.push(chunk);
        const gotStream = Buffer.concat(chunks);
        assert.deepEqual(new Uint8Array(gotStream.buffer, gotStream.byteOffset, gotStream.byteLength), expected, label + " stream.bytes() mismatch");
      }

      // 1. Engine 1: WASM SIMD128 (large ASCII text-heavy, avgStrLen > 12, with and without quotes)
      const wasmRows = [];
      for (let i = 0; i < 2500; i++) {
        wasmRows.push({
          id: i,
          title: 'Long ASCII description number ' + i + (i % 17 === 0 ? ' with "quoted" text' : ''),
          notes: 'Multi-line\\ncontent for record ' + i + ', including, commas',
          region: 'north-america-east-' + (i % 9),
          active: i % 2 === 0,
        });
      }
      checkAll("engine1-lf", wasmRows, { header: true, newline: "\\n" });
      checkAll("engine1-crlf", wasmRows, { header: true, newline: "\\r\\n" });
      checkAll("engine1-tsv-nohdr", wasmRows, { header: false, delimiter: "\\t", newline: "\\n" });

      // Engine 1 mid-stream non-ASCII bail into Engine 3
      const bailRows = wasmRows.map((r, i) =>
        i === 1800 ? { ...r, title: "Late UTF-8 🚀 日本語 café" } : r
      );
      checkAll("engine1-bail-utf8", bailRows, { header: true, newline: "\\n" });

      // 2. Engine 2: Direct-to-Uint8Array (numeric-heavy >= 1024 rows with F64 cache)
      const numRows = [];
      for (let i = 0; i < 2500; i++) {
        numRows.push({
          id: i - 1250,
          temp: (i % 100) * 0.25 - 12.5,
          precise: i === 500 ? -0 : i === 501 ? Number.NaN : i === 502 ? Number.POSITIVE_INFINITY : i === 503 ? Number.NEGATIVE_INFINITY : i === 504 ? -2147483648 : i * 1.123456789,
          flag: i % 3 === 0,
          tag: i % 5 === 0 ? "" : "s" + (i % 20),
          empty: i % 4 === 0 ? null : i % 4 === 1 ? undefined : i,
        });
      }
      checkAll("engine2-numeric", numRows, { header: true, newline: "\\n" });
      checkAll("engine2-numeric-crlf", numRows, { header: true, newline: "\\r\\n" });

      // Engine 2 short strings + wide schema (> 64 cols)
      const wideRows = [];
      for (let i = 0; i < 1200; i++) {
        const o = {};
        for (let c = 0; c < 80; c++) o["c" + c] = c % 2 === 0 ? i + c : "v" + c;
        wideRows.push(o);
      }
      checkAll("engine2-wide", wideRows, { header: true, newline: "\\n" });

      // 3. Engine 3: Flat row-join (UTF-8 heavy, long strings, custom multi-byte delimiters/newlines)
      const utf8Rows = [];
      for (let i = 0; i < 1200; i++) {
        utf8Rows.push({
          name: 'Über "Produkt" 🚀 ' + i + ' — 日本語テスト長い文字列',
          desc: 'Emoji 👨‍👩‍👧‍👦 & café naïve & lone \\uD800 \\uDC00 ' + i,
          price: i * 1.5,
          ok: i % 2 === 0,
        });
      }
      checkAll("engine3-utf8", utf8Rows, { header: true, newline: "\\n" });
      checkAll("engine3-custom-delim-nl", utf8Rows.slice(0, 50), { header: true, delimiter: "§", newline: "||" });

      // 4. All JS value types, sparse keys, explicit header, and re-entrant toString()
      let reentered = false;
      const edgeRows = [
        {
          s: 'a"b,c\\nd',
          n: -0,
          f: Number.NaN,
          inf: Number.POSITIVE_INFINITY,
          ninf: Number.NEGATIVE_INFINITY,
          b: true,
          nul: null,
          undef: undefined,
          dt: new Date(0),
          bi: 9007199254740993n,
          obj: { toString: () => 'custom "obj" 🚀' },
          sym: Symbol("k"),
          re: {
            toString() {
              if (!reentered) {
                reentered = true;
                const inner = bytes([{ x: "inner", y: 42 }], { header: true, newline: "\\n" });
                assert.equal(new TextDecoder().decode(inner), '"x","y"\\n"inner",42');
              }
              return "outer";
            },
          },
        },
        {
          s: "",
          n: -2147483648,
          f: 2147483647,
          inf: 3.14159,
          ninf: -0.0001,
          b: false,
          // sparse missing keys
        },
      ];
      checkAll("edge-types-direct", edgeRows, { header: true, newline: "\\n" });
      checkAll("edge-types-flat", edgeRows, { header: true, delimiter: "::", newline: "\\n" });
      checkAll("edge-types-explicit-header", edgeRows, { header: ["bi", "dt", "s", "missing"], newline: "\\n" });
      assert.equal(reentered, true, "reentrant toString should have executed");
    `;

    execFileSync("node", ["--disallow-code-generation-from-strings", "--input-type=module", "-e", script], {
      cwd: tsRoot,
      stdio: "inherit",
    });
  });
});
