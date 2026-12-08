import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable } from "node:stream";
import { bytes, parse, stream, stringify } from "../src/sync";

const CSV = { bytes, parse, stream, stringify };

const spectrumDir = path.join(import.meta.dir, "fixtures", "spectrum");
const distDir = path.resolve(import.meta.dir, "..", "dist");
const require = createRequire(import.meta.url);
const enc = new TextEncoder();

const SPECTRUM_CASES = [
  "comma_in_quotes",
  "empty",
  "empty_crlf",
  "escaped_quotes",
  "json",
  "location_coordinates",
  "newlines",
  "newlines_crlf",
  "quotes_and_newlines",
  "simple",
  "simple_crlf",
  "utf8",
] as const;

function makePRNG(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_00_00_00_00;
  };
}

function* chunkStringSync(text: string, size: number): IterableIterator<string> {
  for (let i = 0; i < text.length; i += size) {
    yield text.slice(i, i + size);
  }
}

function* chunkBytesSync(bytes: Uint8Array, size: number): IterableIterator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) {
    yield bytes.subarray(i, i + size);
  }
}

async function* chunkStringAsync(text: string, size: number): AsyncGenerator<string> {
  for (let i = 0; i < text.length; i += size) {
    yield text.slice(i, i + size);
  }
}

async function* chunkBytesAsync(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) {
    yield bytes.subarray(i, i + size);
  }
}

function toReadableStream<T>(chunks: Array<T>): ReadableStream<T> {
  let idx = 0;
  return new ReadableStream<T>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]);
      } else {
        controller.close();
      }
    },
  });
}

async function collectAsync<T>(it: AsyncIterable<T>): Promise<Array<T>> {
  const out: Array<T> = [];
  for await (const item of it) {out.push(item);}
  return out;
}

describe("CSV.stream sync and async compliance", () => {
  for (const name of SPECTRUM_CASES) {
    const csvText = fs.readFileSync(path.join(spectrumDir, `${name}.csv`), "utf8");
    const csvBytes = fs.readFileSync(path.join(spectrumDir, `${name}.csv`));
    const expected = JSON.parse(
      fs.readFileSync(path.join(spectrumDir, `${name}.json`), "utf8")
    );

    test(`spectrum ${name} matches across sync and async streams at tiny chunk sizes`, async () => {
      // Direct single string & single Uint8Array sync iterators
      expect([...CSV.stream.parse(csvText, { header: true, cast: false })]).toEqual(expected);
      expect([...stream.parse(csvBytes, { header: true, cast: false })]).toEqual(expected);

      for (const size of [1, 3, 7, 17, 64]) {
        const syncStrOut = [...CSV.stream.parse(chunkStringSync(csvText, size), { header: true, cast: false })];
        expect(syncStrOut).toEqual(expected);

        const syncByteOut = [...stream.parse(chunkBytesSync(csvBytes, size), { header: true, cast: false })];
        expect(syncByteOut).toEqual(expected);

        const asyncStrOut = await collectAsync(
          CSV.stream.parse(chunkStringAsync(csvText, size), { header: true, cast: false })
        );
        expect(asyncStrOut).toEqual(expected);

        const asyncByteOut = await collectAsync(
          stream.parse(chunkBytesAsync(csvBytes, size), { header: true, cast: false })
        );
        expect(asyncByteOut).toEqual(expected);
      }

      const rsChunks: Array<Uint8Array> = [];
      for (let i = 0; i < csvBytes.length; i += 5) {
        rsChunks.push(csvBytes.subarray(i, i + 5));
      }
      const rsOut = await collectAsync(
        CSV.stream.parse(toReadableStream(rsChunks), { header: true, cast: false })
      );
      expect(rsOut).toEqual(expected);
    });
  }

  test("early break stops pulling sync Iterables and cancels async ReadableStreams cleanly", async () => {
    let syncPulls = 0;
    function* syncSource() {
      syncPulls++;
      yield "a,b\n1,2\n3,4\n";
      syncPulls++;
      yield "5,6\n7,8\n";
      syncPulls++;
      yield "9,10\n";
    }
    const firstSync: Array<unknown> = [];
    for (const row of CSV.stream.parse(syncSource(), {
      header: true,
      delimiter: ",",
      newline: "\n",
    })) {
      firstSync.push(row);
      if (firstSync.length === 1) {break;}
    }
    expect(firstSync).toEqual([{ a: 1, b: 2 }]);
    expect(syncPulls).toBe(1);

    let autoPulls = 0;
    const bigLine = "a,b\n" + "1,2\n".repeat(1200);
    function* autoSource() {
      autoPulls++;
      yield bigLine;
      autoPulls++;
      yield "3,4\n";
      autoPulls++;
      yield "5,6\n";
    }
    const firstAuto: Array<unknown> = [];
    for (const row of CSV.stream.parse(autoSource(), { header: true })) {
      firstAuto.push(row);
      if (firstAuto.length === 1) {break;}
    }
    expect(firstAuto).toEqual([{ a: 1, b: 2 }]);
    expect(autoPulls).toBe(1);

    let asyncCancelled = false;
    let asyncPulls = 0;
    const rs = new ReadableStream<Uint8Array>({
      pull(controller) {
        asyncPulls++;
        controller.enqueue(enc.encode(asyncPulls === 1 ? "x,y\n10,20\n" : "30,40\n"));
      },
      cancel() {
        asyncCancelled = true;
      },
    });
    const firstAsync: Array<unknown> = [];
    for await (const row of CSV.stream.parse(rs, { header: true })) {
      firstAsync.push(row);
      if (firstAsync.length === 1) {break;}
    }
    expect(firstAsync).toEqual([{ x: 10, y: 20 }]);
    expect(asyncCancelled).toBe(true);
  });

  test("120 seeded fuzz CSVs match CSV.parse across sync, async, iterator, and callback modes", async () => {
    const rand = makePRNG(0x57_ea_12_34);
    const delims = [",", ";", "\t", "|", "^"];
    const newlines = ["\r\n", "\n", "\r"];
    const tokens = [
      "abc",
      "123",
      "-45.67",
      "0",
      "true",
      "false",
      "",
      "café",
      "日本語",
      "🚀✨",
      'say "hi"',
      "a,b;c\td|e^f",
      "line1\nline2",
      "line1\r\nline2",
      "   ",
      "00123",
      "NaN",
      'a"b"c',
    ];

    const quoteCell = (val: string, delim: string) => {
      if (
        rand() < 0.35 ||
        val.includes('"') ||
        val.includes(delim) ||
        val.includes("\n") ||
        val.includes("\r")
      ) {
        return `"${val.replaceAll('"', '""')}"`;
      }
      return val;
    };

    for (let i = 0; i < 120; i++) {
      const delim = delims[i % delims.length]!;
      const nl = newlines[i % newlines.length]!;
      const cols = 1 + Math.floor(rand() * 7);
      const rows = 1 + Math.floor(rand() * 25);
      const useHeader = rand() < 0.5;
      const cast = rand() < 0.5;

      const lines: Array<string> = [];
      if (useHeader) {
        const hdrs = Array.from({ length: cols }, (_, c) => `h_${c}_${i}`);
        lines.push(hdrs.map((h) => quoteCell(h, delim)).join(delim));
      }
      for (let r = 0; r < rows; r++) {
        const rowCols = Math.max(1, cols + (rand() < 0.15 ? (rand() < 0.5 ? -1 : 1) : 0));
        const cells: Array<string> = [];
        for (let c = 0; c < rowCols; c++) {
          cells.push(quoteCell(tokens[Math.floor(rand() * tokens.length)]!, delim));
        }
        lines.push(cells.join(delim));
      }

      const csvText = lines.join(nl) + (rand() < 0.5 ? nl : "");
      const csvBytes = enc.encode(csvText);
      const opts = {
        delimiter: delim,
        newline: nl,
        header: useHeader,
        cast,
      };

      const expected = CSV.parse(csvText, opts);
      const expectedIndices = Array.from({ length: expected.length }, (_, k) => k);

      function* randSyncStrChunks() {
        let p = 0;
        while (p < csvText.length) {
          const step = 1 + Math.floor(rand() * 19);
          yield csvText.slice(p, p + step);
          p += step;
        }
      }
      expect([...CSV.stream.parse(randSyncStrChunks(), opts)]).toEqual(expected);

      // Sync callback returns undefined synchronously (not a Promise)
      const syncCbRows: Array<unknown> = [];
      const syncCbIndices: Array<number> = [];
      const syncRet = CSV.stream.parse(randSyncStrChunks(), opts, (row, idx) => {
        syncCbRows.push(row);
        syncCbIndices.push(idx);
      });
      expect(syncRet).toBeUndefined();
      expect(syncCbRows).toEqual(expected);
      expect(syncCbIndices).toEqual(expectedIndices);

      async function* randByteChunks() {
        let p = 0;
        while (p < csvBytes.length) {
          const step = 1 + Math.floor(rand() * 23);
          yield csvBytes.subarray(p, p + step);
          p += step;
        }
      }
      expect(await collectAsync(CSV.stream.parse(randByteChunks(), opts))).toEqual(expected);

      const asyncCbRows: Array<unknown> = [];
      const asyncCbIndices: Array<number> = [];
      const asyncRet = await CSV.stream.parse(randByteChunks(), opts, (row, idx) => {
        asyncCbRows.push(row);
        asyncCbIndices.push(idx);
      });
      expect(asyncRet).toBeUndefined();
      expect(asyncCbRows).toEqual(expected);
      expect(asyncCbIndices).toEqual(expectedIndices);
    }
  });

  test("large >300KB quoted & unquoted multi-chunk streams match CSV.parse across WASM & string engines", async () => {
    const header = "id,name,score,active,note\n";
    const rows: Array<string> = [];
    for (let i = 0; i < 6500; i++) {
      const note =
        i % 3 === 0
          ? `"note ""${i}"",\nline2 café"`
          : `plain_${i}`;
      rows.push(`${i},user_${i},${(i * 1.25).toFixed(2)},${i % 2 === 0},${note}`);
    }
    const bigText = header + rows.join("\n") + "\n";
    const bigBytes = enc.encode(bigText);

    const expectedCast = CSV.parse(bigText, { header: true, cast: true });
    const expectedRaw = CSV.parse(bigText, { header: true, cast: false });

    expect([...CSV.stream.parse(chunkStringSync(bigText, 11_177), { header: true, cast: true })]).toEqual(
      expectedCast
    );
    expect([...CSV.stream.parse(chunkBytesSync(bigBytes, 11_177), { header: true, cast: true })]).toEqual(
      expectedCast
    );

    const wasmRows: Array<unknown> = [];
    await CSV.stream.parse(chunkBytesAsync(bigBytes, 13_001), { header: true, cast: false }, (row) => {
      wasmRows.push(row);
    });
    expect(wasmRows).toEqual(expectedRaw);
  });

  test("adversarial chunk boundaries: split BOM, CRLF, escaped quotes, UTF-8, blanks, and custom delimiters", async () => {
    const bomPayload = enc.encode("a,b\n1,2\n");
    const splitBomStream = toReadableStream([
      new Uint8Array([0xef]),
      new Uint8Array([0xbb]),
      new Uint8Array([0xbf]),
      bomPayload.subarray(0, 3),
      bomPayload.subarray(3),
    ]);
    expect(await collectAsync(CSV.stream.parse(splitBomStream, { header: true }))).toEqual([
      { a: 1, b: 2 },
    ]);

    expect([...CSV.stream.parse(["\uFEFF", "a,b\n", "1,2"], { header: true })]).toEqual([
      { a: 1, b: 2 },
    ]);

    const emojiText = "k,v\r\nhello,\"🚀\r\nworld\"\r\nfoo,\"a\"\"b\"\"c\"\r\n";
    const emojiBytes = enc.encode(emojiText);
    const emojiExpected = CSV.parse(emojiText, { header: true });
    expect([...CSV.stream.parse(chunkBytesSync(emojiBytes, 1), { header: true })]).toEqual(
      emojiExpected
    );
    expect([...CSV.stream.parse(chunkStringSync(emojiText, 1), { header: true })]).toEqual(
      emojiExpected
    );

    expect([...CSV.stream.parse([] as Array<string>)]).toEqual([]);
    expect([...CSV.stream.parse(["", "   ", "\n  "])]).toEqual([]);
    expect(
      await collectAsync(
        CSV.stream.parse(
          toReadableStream([new Uint8Array([0xef, 0xbb]), new Uint8Array([0xbf, 32])])
        )
      )
    ).toEqual([]);

    const leadWs = "   \na,b\n1,2\n   ";
    expect([...CSV.stream.parse(chunkStringSync(leadWs, 2), { header: false })]).toEqual(
      CSV.parse(leadWs, { header: false })
    );
    expect([...CSV.stream.parse(chunkBytesSync(enc.encode(leadWs), 2), { header: false })]).toEqual(
      CSV.parse(leadWs, { header: false })
    );

    const malformed = 'a"b,c\n"unclosed,"still';
    expect([
      ...CSV.stream.parse(chunkStringSync(malformed, 2), { header: false, cast: false }),
    ]).toEqual(CSV.parse(malformed, { header: false, cast: false }));
    expect([
      ...CSV.stream.parse(chunkBytesSync(enc.encode(malformed), 2), {
        header: false,
        cast: false,
      }),
    ]).toEqual(CSV.parse(malformed, { header: false, cast: false }));

    const customDelim = "x::y;;10::true;;20::false";
    const customOpts = {
      delimiter: "::",
      newline: ";;",
      header: true,
      cast: [(v: string) => `#${v}`, "Boolean"] as const,
    };
    expect([...CSV.stream.parse(chunkStringSync(customDelim, 3), customOpts)]).toEqual(
      CSV.parse(customDelim, customOpts)
    );
    expect([...CSV.stream.parse(chunkBytesSync(enc.encode(customDelim), 3), customOpts)]).toEqual(
      CSV.parse(customDelim, customOpts)
    );

    const autoTsv = "col1\tcol2\n1\talpha\n2\tbeta\n";
    expect([...CSV.stream.parse(chunkBytesSync(enc.encode(autoTsv), 4), { header: true })]).toEqual(
      CSV.parse(autoTsv, { header: true })
    );
  });

  test("limit stops custom casting inside the current chunk and preserves user errors", () => {
    const invalid = new Error("invalid value");
    const cast = [(value: string) => {
      if (value === "bad") {throw invalid;}
      return value;
    }];
    for (const chunk of ["ok\nbad\n", enc.encode("ok\nbad\n")]) {
      const options = { header: false, cast, newline: "\n", delimiter: "," };
      expect([...CSV.stream.parse([chunk], { ...options, limit: 1 })]).toEqual([["ok"]]);
      expect(() => [...CSV.stream.parse([chunk], { ...options, limit: 2 })]).toThrow(invalid);
      expect(() => CSV.stream.parse([chunk], { ...options, limit: 1 }, () => {
        throw invalid;
      })).toThrow(invalid);
    }
  });

  test("a large input chunk yields buffered async rows in order and closes on return", async () => {
    let closed = 0;
    async function* source() {
      try {
        yield "a\nb\nc\n" + "x\n".repeat(150_000) + "bad\n";
        throw new Error("unexpected second pull");
      } finally {
        closed++;
      }
    }
    const rows = CSV.stream.parse(source(), {
      header: false,
      newline: "\n", delimiter: ",",
      cast: [(value: string) => {
        if (value === "bad") {throw new Error("parsed past buffered rows");}
        return value;
      }],
    });
    const [a, b] = await Promise.all([rows.next(), rows.next()]);
    expect([a.value, b.value]).toEqual([["a"], ["b"]]);
    const [c, end, after] = await Promise.all([rows.next(), rows.return!(), rows.next()]);
    expect(c).toEqual({ done: false, value: ["c"] });
    expect([end.done, after.done, closed]).toEqual([true, true, 1]);
  });

  test("async iteration awaits thenable rows already buffered from the same chunk", async () => {
    const rows = CSV.stream.parse(chunkStringAsync("then\na\nb\nc\n", 64), {
      header: true, delimiter: ",", newline: "\n",
      cast: [(value: string) => (resolve: (s: string) => void, reject: (e: Error) => void) => {
        if (value === "c") {reject(new Error("rejected row"));}
        else {resolve(value);}
      }],
    });
    expect((await rows.next()).value).toBe("a");
    expect((await rows.next()).value).toBe("b");
    await expect(rows.next()).rejects.toThrow("rejected row");
    expect((await rows.next()).done).toBe(true);
  });

  test("a fragmented multiline field survives reused byte buffers and split text", () => {
    const note = 'café,🚀"quoted"\r\n'.repeat(4500) + "end";
    const text = '1,"' + note.replaceAll('"', '""') + '"\r\n2,done';
    const bytes = enc.encode(text);
    function* reusedBuffers() {
      const buffer = Buffer.alloc(2039);
      for (const chunk of chunkBytesSync(bytes, buffer.length)) {
        buffer.set(chunk);
        yield buffer.subarray(0, chunk.length);
      }
    }
    const options = { header: false, delimiter: ",", newline: "\r\n", cast: false };
    for (const source of [reusedBuffers(), chunkStringSync(text, 2039)]) {
      expect([...CSV.stream.parse(source, options)]).toEqual([["1", note], ["2", "done"]]);
    }
  });

  test("projected byte streams discard fragmented fields through a closing quote or EOF", () => {
    const text = 'id,skip,tag\r\n1,"' + 'café""\r\n'.repeat(5000) + '",ok\r\n2,' + "x".repeat(40_000);
    const source = chunkBytesSync(enc.encode(text), 2039);
    expect([...CSV.stream.parse(source, { columns: ["id", "tag"] })]).toEqual([
      { id: 1, tag: "ok" }, { id: 2, tag: undefined },
    ]);
  });

  test("array rows keep their own width and later cells retain their observed type", () => {
    const prefix = '1,true,"x,y"\n'.repeat(1100);
    const text = prefix + 'false,2\n"3",text,42,extra\n0,"false",end';
    for (const cast of [false, true]) {
      const rows = [...CSV.stream.parse(chunkBytesSync(enc.encode(text), 4093), {
        header: false, cast, newline: "\n", delimiter: ",",
      })];
      expect(rows.length).toBe(1103);
      expect(rows[0]).not.toBe(rows[1]);
      expect(rows[0]).toEqual(cast ? [1, true, "x,y"] : ["1", "true", "x,y"]);
      expect(rows.slice(-3)).toEqual(cast
        ? [[false, 2], ["3", "text", 42, "extra"], [0, "false", "end"]]
        : [["false", "2"], ["3", "text", "42", "extra"], ["0", "false", "end"]]);
    }
  });

  test("iterator result completion is read once per upstream pull", async () => {
    function source() {
      let pulls = 0;
      return {
        [Symbol.iterator]() { return this; },
        next() {
          if (++pulls > 2) {return { done: true as const, value: "" };}
          let read = false;
          return {
            get done() {
              if (read) {throw new Error("read done twice");}
              read = true;
              return false as const;
            },
            value: pulls + "\n",
          };
        },
      };
    }
    const options = { header: false, newline: "\n", delimiter: "," };
    expect([...CSV.stream.parse(source(), options)]).toEqual([[1], [2]]);
    const sync = source();
    const rows: Array<unknown> = [];
    await CSV.stream.parse({ [Symbol.asyncIterator]: () => ({
      next: async () => sync.next(),
    }) }, options, row => rows.push(row));
    expect(rows).toEqual([[1], [2]]);
  });

  test("bulk byte skip preserves quoted lines, split CRLF, and an outer callback's tape", () => {
    const options = { header: false, newline: "\r\n", delimiter: ",", cast: false };
    const row = '"discard\r\nthis",x\r\n';
    const prefix = row.repeat(900);
    const bytes = enc.encode(prefix + "keep,1\r\nkeep,2");
    const source = [bytes.subarray(0, prefix.length - 1), bytes.subarray(prefix.length - 1)];
    expect([...CSV.stream.parse(source, { ...options, skip: 900 })]).toEqual([["keep", "1"], ["keep", "2"]]);
    const outer = "left,right\r\n".repeat(1024);
    const rows: Array<unknown> = [];
    CSV.stream.parse([enc.encode(outer)], options, (record, index) => {
      if (index === 20) {
        expect(CSV.parse(bytes, { ...options, skip: 1000 })).toEqual([]);
        expect(CSV.parse(bytes, { ...options, limit: 2 })).toEqual([
          ["discard\r\nthis", "x"], ["discard\r\nthis", "x"],
        ]);
      }
      rows.push(record);
    });
    expect(rows).toEqual(Array.from({ length: 1024 }, () => ["left", "right"]));
  });

  test("a short detection prefix followed by a large chunk preserves every projected row", () => {
    const values = Array.from({ length: 4200 }, (_, i) => ({
      id: i, note: i % 17 === 0 ? 'first\r\n"second"' : "left,right",
    }));
    const text = "\uFEFFid,unused,note\r\n" + values.map(({ id, note }) =>
      `${id},café,"${note.replaceAll('"', '""')}"`).join("\r\n");
    const options = { header: true as const, cast: true, columns: ["id", "note"] };
    const bytes = enc.encode(text);
    for (const chunks of [
      [text.slice(0, 2), text.slice(2)],
      [bytes.subarray(0, 1), bytes.subarray(1)],
    ]) {
      expect([...CSV.stream.parse(chunks, options)]).toEqual(values);
      const rows: Array<unknown> = [];
      CSV.stream.parse(chunks, options, (row, index) => { rows[index] = row; });
      expect(rows).toEqual(values);
    }
  });

  test("built ESM and CJS bundles expose stream.parse, stream.stringify, and stream.bytes", async () => {
    const esm = await import(path.join(distDir, "index.mjs"));
    expect(typeof esm.stream.parse).toBe("function");
    expect(typeof esm.stream.stringify).toBe("function");
    expect(typeof esm.stream.bytes).toBe("function");

    const cjsPath = path.join(distDir, "index.cjs");
    delete require.cache[cjsPath];
    const cjs = require(cjsPath);
    expect(typeof cjs.stream.parse).toBe("function");
    expect(typeof cjs.stream.stringify).toBe("function");
    expect(typeof cjs.stream.bytes).toBe("function");
  });

  test("callback block LF-snap boundaries (~32.6KB) preserve quoted commas, CRLF, long rows, and multiline records", () => {
    const header = "idx,name,city,note";
    const rows = Array.from({ length: 2400 }, (_, i) => {
      const name = i % 11 === 0 ? '"Last, First"' : `User_${i}`;
      const note =
        i % 350 === 0
          ? `"${"long_".repeat(140)}"` // >512B single cell crosses block boundary without LF within 512B
          : i % 251 === 0
            ? '"line1\r\nline2"'
            : `item_${i}_${"x".repeat(i % 19)}`;
      return `${i},${name},"Austin, TX",${note}`;
    });
    const text = [header, ...rows].join("\r\n") + "\r\n";
    expect(text.length).toBeGreaterThan(100_000);
    const bytes = enc.encode(text);

    for (const cast of [false, true]) {
      const opts = { header: true, cast, delimiter: ",", newline: "\r\n" } as const;
      const expected = CSV.parse(text, opts);
      const directRows: Array<unknown> = [];
      CSV.stream.parse(bytes, opts, (row, idx) => {
        directRows[idx] = row;
      });
      expect(directRows).toEqual(expected);

      const streamedRows: Array<unknown> = [];
      CSV.stream.parse([bytes], opts, (row, idx) => {
        streamedRows[idx] = row;
      });
      expect(streamedRows).toEqual(expected);
    }
  });

  test("ASCII autocast preserves cell types and row indices when a callback starts another byte stream", () => {
    const options = { header: false, cast: true, delimiter: ",", newline: "\r\n" } as const;
    const cells = [
      "000000001", "999999999", "1000000000", "9007199254740993", "-0", "+.5",
      ".1", "123.", "3E-2", "1e9999", "4.5.6", "1e+", "-", ".", "true", "false",
      "tall", "fable", '"42"', '"true"', "",
    ];
    const row = (i: number) => [i, '"x,y"', ...cells.slice(i % cells.length), ...cells.slice(0, i % cells.length)].join(",");
    const lines = Array.from({ length: 900 }, (_, i) => row(i));
    lines.splice(200, 0, '200,x"9,"a""b"');
    lines.splice(500, 0, '500,"' + "q".repeat(70_000) + '\r\nend",2', "501,1", "502,1,2,3");
    const text = lines.join("\r\n");
    const inner = enc.encode('91,"not a number",true\r\n'.repeat(600));
    const expected = CSV.parse(text, options);
    const actual: Array<unknown> = [];
    CSV.stream.parse([enc.encode(text)], options, (value, index) => {
      if (index === 111) {
        let innerCount = 0;
        CSV.stream.parse([inner], options, () => { innerCount++; });
        expect(innerCount).toBe(600);
      }
      expect(index).toBe(actual.length);
      actual.push(value);
    });
    expect(actual).toEqual(expected);
  });

  test("stream.stringify and stream.bytes match stringify and bytes across arrays, objects, columnar, and iterables", async () => {
    const objRows = Array.from({ length: 4500 }, (_, i) => ({
      id: i,
      label: i % 5 === 0 ? `say "hi", ${i}` : `item-${i}`,
      ok: i % 2 === 0,
    }));
    const expectedStr = CSV.stringify(objRows, { newline: "\n" });
    const expectedBytes = CSV.bytes(objRows, { newline: "\n" });

    expect([...CSV.stream.stringify(objRows, { newline: "\n" })].join("")).toBe(expectedStr);
    expect(Buffer.concat([...CSV.stream.bytes(objRows, { newline: "\n" })])).toEqual(
      Buffer.from(expectedBytes)
    );

    function* syncGen() {
      yield* objRows;
    }
    async function* asyncGen() {
      yield* objRows;
    }

    expect([...CSV.stream.stringify(syncGen(), { newline: "\n" })].join("")).toBe(expectedStr);
    expect(
      (await collectAsync(CSV.stream.stringify(asyncGen(), { newline: "\n" }))).join("")
    ).toBe(expectedStr);
    expect(
      Buffer.concat(await collectAsync(CSV.stream.bytes(asyncGen(), { newline: "\n" })))
    ).toEqual(Buffer.from(expectedBytes));

    const columnar = {
      id: Float64Array.from({ length: 4500 }, (_, i) => i),
      label: objRows.map((r) => r.label),
      ok: objRows.map((r) => r.ok),
    };
    expect([...CSV.stream.stringify(columnar, { newline: "\n" })].join("")).toBe(expectedStr);
  });

  test("dense UTF-8 stream fast path preserves split sequences, malformed UTF-8, and cell-leading BOM parity", async () => {
    // 1. Dense UTF-8 (>16 KB) with ASCII header, 2/3/4-byte chars, quotes, and cell-leading BOMs
    const bodyRow = (i: number) =>
      i % 40 === 0
        ? `${i},\uFEFF42,"\uFEFF日本語 ""青"" 👨‍👩‍👧‍👦",\uFEFF\uFEFFcafé`
        : `${i},ru-RU,"Термокружка 東京 العربية ${i}",café`;
    const csv =
      "id,locale,title,tag\r\n" +
      Array.from({ length: 400 }, (_, i) => bodyRow(i)).join("\r\n") +
      "\r\n";
    const bytes = enc.encode(csv);
    expect(bytes.byteLength).toBeGreaterThan(20_000);

    for (const cast of [false, true]) {
      const opts = { header: true, cast, delimiter: ",", newline: "\r\n" } as const;
      const expected = CSV.parse(bytes, opts);
      // Split at prime chunk size (137 bytes) to force mid-codepoint UTF-8 boundaries
      const chunks: Array<Uint8Array> = [];
      for (let off = 0; off < bytes.length; off += 137) {
        chunks.push(bytes.subarray(off, Math.min(off + 137, bytes.length)));
      }
      const syncRows: Array<unknown> = [];
      CSV.stream.parse(chunks, opts, (row, idx) => {
        expect(idx).toBe(syncRows.length);
        syncRows.push(row);
      });
      expect(syncRows).toEqual(expected);

      const asyncRows: Array<unknown> = [];
      await CSV.stream.parse(toReadableStream(chunks), opts, (row, idx) => {
        expect(idx).toBe(asyncRows.length);
        asyncRows.push(row);
      });
      expect(asyncRows).toEqual(expected);
    }

    // 2. Malformed/truncated/overlong/surrogate UTF-8 split at 1-byte and 3-byte chunks
    const header = enc.encode("a,b\n");
    const densePrefix = enc.encode("日本語,Термокружка\n".repeat(40));
    const malformed = new Uint8Array([
      0x61, 0x2c, 0xc3, 0x0a, // truncated 2-byte before LF
      0x62, 0x2c, 0xe3, 0x81, 0x0a, // truncated 3-byte
      0x63, 0x2c, 0xf0, 0x9f, 0x98, 0x0a, // truncated 4-byte
      0x64, 0x2c, 0xe0, 0x80, 0x80, 0x0a, // overlong 3-byte
      0x65, 0x2c, 0xed, 0xa0, 0x80, 0x0a, // surrogate
      0x66, 0x2c, 0xf4, 0x90, 0x80, 0x80, 0x0a, // above U+10FFFF
      0x67, 0x2c, 0xc0, 0xaf, 0xff, 0x80, 0x0a, // invalid leads
    ]);
    const combined = new Uint8Array(header.length + densePrefix.length + malformed.length);
    combined.set(header, 0);
    combined.set(densePrefix, header.length);
    combined.set(malformed, header.length + densePrefix.length);

    const refText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(combined);
    const expectedMalformed = CSV.parse(refText, { header: true, cast: false, delimiter: ",", newline: "\n" });
    for (const step of [1, 3]) {
      const tinyChunks: Array<Uint8Array> = [];
      for (let off = 0; off < combined.length; off += step) {
        tinyChunks.push(combined.subarray(off, Math.min(off + step, combined.length)));
      }
      const got: Array<unknown> = [];
      CSV.stream.parse(tinyChunks, { header: true, cast: false, delimiter: ",", newline: "\n" }, (row) => {
        got.push(row);
      });
      expect(got).toEqual(expectedMalformed);
    }
  });

  test("Node Readable callback fast path handles normal streams, limit teardown, callback errors, and stream errors", async () => {
    const csv = "id,name,note\n" + Array.from({ length: 600 }, (_, i) => `${i},"User, ${i}",ok`).join("\n") + "\n";
    const bytes = enc.encode(csv);
    const expected = CSV.parse(bytes, { header: true, cast: false });

    // 1. Normal multi-chunk Node Readable
    const chunks: Array<Buffer> = [];
    for (let off = 0; off < bytes.length; off += 4096) {
      chunks.push(Buffer.from(bytes.subarray(off, Math.min(off + 4096, bytes.length))));
    }
    const received: Array<unknown> = [];
    await CSV.stream.parse(Readable.from(chunks), { header: true, cast: false }, (row, idx) => {
      expect(idx).toBe(received.length);
      received.push(row);
    });
    expect(received).toEqual(expected);

    // 2. Early limit stops and destroys the Readable
    const limitStream = Readable.from(chunks);
    const limited: Array<unknown> = [];
    await CSV.stream.parse(limitStream, { header: true, cast: false, limit: 5 }, (row) => {
      limited.push(row);
    });
    expect(limited).toEqual(expected.slice(0, 5));
    expect(limitStream.destroyed).toBe(true);

    // 3. Callback error destroys the Readable and rejects with the exact error
    const errStream = Readable.from(chunks);
    const boom = new Error("callback boom");
    await expect(
      CSV.stream.parse(errStream, { header: true, cast: false }, (_row, idx) => {
        if (idx === 3) {throw boom;}
      })
    ).rejects.toThrow("callback boom");
    expect(errStream.destroyed).toBe(true);

    // 4. Upstream Readable "error" event rejects cleanly
    const failing = new Readable({
      read() {
        this.destroy(new Error("upstream failure"));
      },
    });
    await expect(
      CSV.stream.parse(failing, { header: true, cast: false }, () => {})
    ).rejects.toThrow("upstream failure");

    // 5. Empty / already-ended Readable resolves cleanly with 0 rows
    const emptyRows: Array<unknown> = [];
    await CSV.stream.parse(Readable.from([]), { header: true, cast: false }, (row) => {
      emptyRows.push(row);
    });
    expect(emptyRows).toEqual([]);
  });

  test("static quote-aware WASM ASCII raw reader matches CSV.parse before and across 2000-row promotion and canonical bailout", () => {
    const header = "id,name,quote,tail";
    const lines: Array<string> = [header];
    for (let i = 0; i < 2300; i++) {
      if (i % 97 === 0) {
        lines.push(`${i},"escaped ""quote"" ${i}","a,b",ok`);
      } else if (i % 131 === 0) {
        // Short row
        lines.push(`${i},"short,row"`);
      } else if (i % 157 === 0) {
        // Surplus columns
        lines.push(`${i},"surplus,row",q,t,extra1,extra2`);
      } else if (i % 173 === 0) {
        // Blank line + quoted literal tail
        lines.push("", `${i},"quoted"tail,mid"quote,ok`);
      } else {
        lines.push(`${i},"Normal, Name ${i}",plain,v${i}`);
      }
    }
    const text = lines.join("\r\n") + "\r\n";
    const bytes = enc.encode(text);

    for (const headerOpt of [true, false] as const) {
      const opts = { header: headerOpt, cast: false, delimiter: ",", newline: "\r\n" } as const;
      const expected = CSV.parse(text, opts);
      expect(CSV.parse(bytes, opts)).toEqual(expected);
      const streamed: Array<unknown> = [];
      CSV.stream.parse([bytes], opts, (row, idx) => {
        expect(idx).toBe(streamed.length);
        streamed.push(row);
      });
      expect(streamed).toEqual(expected);
    }
  });
});
