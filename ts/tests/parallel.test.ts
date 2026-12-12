import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { bytes as coreBytes, parse as coreParse, stringify as coreStringify } from "../src/sync";
import {
  BooleanColumn,
  bytes as parallelBytes,
  parse as parallelParse,
  stream as parallelStream,
  stringify as parallelStringify,
  StringColumn,
  terminatePool,
} from '../src/parallel/threads';
import type { ParallelColumnarResult } from '../src/parallel/threads';

function makeLargeCSV(rowCount: number): Uint8Array {
  const lines = new Array<string>(rowCount + 1);
  lines[0] = "id,name,score,active,city,note";
  for (let i = 0; i < rowCount; i++) {
    const score = (i * 1.25).toFixed(2);
    const active = (i & 1) === 0 ? "true" : "false";
    const city = i % 3 === 0 ? `"San Francisco, CA"` : i % 3 === 1 ? "Tokyo 🗼" : `"New ""York"""`;
    lines[i + 1] = `${i + 1},user_${i},${score},${active},${city},row-${i}-payload-abcdef`;
  }
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

afterAll(async () => {
  await terminatePool();
});

describe("supacsv/parallel/threads", () => {
  test("inline packed StringColumn and BooleanColumn match core columnar parse with quotes and UTF-8", async () => {
    const csv = [
      "id,name,city,active",
      `1,"Alice, A.","Tokyo 🗼",true`,
      `2,"Bob ""B""",London,false`,
      `3,Carol,"New York, NY",true`,
    ].join("\n") + "\n";

    const packed = (await parallelParse(csv, {
      layout: "columns",
    }));

    const expected = coreParse(csv, { layout: "columns" }) as Record<string, unknown>;

    expect(packed.id).toBeInstanceOf(Float64Array);
    expect(Array.from(packed.id as Float64Array)).toEqual(Array.from(expected.id as Float64Array));

    expect(packed.name).toBeInstanceOf(StringColumn);
    const nameCol = packed.name as StringColumn;
    expect(nameCol.length).toBe(3);
    expect(nameCol.get(0)).toBe("Alice, A.");
    expect(nameCol.get(1)).toBe('Bob "B"');
    expect(nameCol.get(2)).toBe("Carol");
    expect(nameCol.get(3)).toBeUndefined();
    expect(nameCol.toArray()).toEqual(expected.name as Array<string>);
    expect([...nameCol]).toEqual(expected.name as Array<string>);
    expect(new TextDecoder().decode(nameCol.getBytes(1))).toBe('Bob "B"');

    expect((packed.city as StringColumn).toArray()).toEqual(expected.city as Array<string>);
    expect(packed.active).toBeInstanceOf(BooleanColumn);
    const activeCol = packed.active as BooleanColumn;
    expect(activeCol.length).toBe(3);
    expect(activeCol.get(0)).toBe(true);
    expect(activeCol.get(1)).toBe(false);
    expect(activeCol.get(2)).toBe(true);
    expect(activeCol.get(-1)).toBeUndefined();
    expect(activeCol.get(3)).toBeUndefined();
    expect(activeCol.toArray()).toEqual(expected.active as Array<boolean>);
    expect([...activeCol]).toEqual(expected.active as Array<boolean>);
  });

  test("bulk string decoding keeps cell boundaries across malformed and multibyte UTF-8", () => {
    for (const cells of [
      [[0x61], [0xff], [], [0x62]],
      [[0xc3], [0xa9], [0xf0, 0x9f, 0x8c, 0x8e], [0xef, 0xbb, 0xbf, 0x61]],
    ]) {
      const offsets = [0];
      for (const cell of cells) {offsets.push(offsets.at(-1)! + cell.length);}
      const column = new StringColumn([{
        startRow: 0, length: cells.length,
        data: Uint8Array.from(cells.flat()), offsets: Uint32Array.from(offsets),
      }]);
      expect(column.toArray()).toEqual([...column]);
    }
  });

  test("multi-worker file-backed and SharedArrayBuffer columnar parse matches core parse exactly", async () => {
    // ~3.5 MB CSV (> 3 MB parallel threshold)
    const payload = makeLargeCSV(55_000);
    expect(payload.byteLength).toBeGreaterThan(3 * 1024 * 1024);

    const tmpFile = path.join(os.tmpdir(), `supacsv-parallel-test-${Date.now()}.csv`);
    fs.writeFileSync(tmpFile, payload);

    try {
      const expected = coreParse(payload, { layout: "columns" }) as Record<string, unknown>;

      // 1. File-backed parallel parse
      const fromFile = (await parallelParse(tmpFile, {
        layout: "columns",
        workers: 4,
      }));

      expect(fromFile.id).toBeInstanceOf(Float64Array);
      expect(fromFile.score).toBeInstanceOf(Float64Array);
      expect(fromFile.active).toBeInstanceOf(BooleanColumn);
      expect(fromFile.name).toBeInstanceOf(StringColumn);
      expect(fromFile.city).toBeInstanceOf(StringColumn);

      expect((fromFile.id as Float64Array).length).toBe(55_000);
      expect(Array.from(fromFile.id as Float64Array)).toEqual(
        Array.from(expected.id as Float64Array)
      );
      expect(Array.from(fromFile.score as Float64Array)).toEqual(
        Array.from(expected.score as Float64Array)
      );
      expect((fromFile.active as BooleanColumn).toArray()).toEqual(expected.active as Array<boolean>);
      expect((fromFile.active as BooleanColumn).get(0)).toBe(true);
      expect((fromFile.active as BooleanColumn).get(1)).toBe(false);
      expect((fromFile.active as BooleanColumn).get(54_999)).toBe(false);
      expect((fromFile.name as StringColumn).toArray()).toEqual(expected.name as Array<string>);
      expect((fromFile.city as StringColumn).toArray()).toEqual(expected.city as Array<string>);
      expect((fromFile.note as StringColumn).toArray()).toEqual(expected.note as Array<string>);

      // 2. SharedArrayBuffer zero-copy parse with column projection
      const sab = new SharedArrayBuffer(payload.byteLength);
      new Uint8Array(sab).set(payload);

      const projected = (await parallelParse(sab, {
        layout: "columns",
        columns: ["score", "active", "city"],
        workers: 4,
      }));

      expect(Object.keys(projected)).toEqual(["score", "active", "city"]);
      expect(Array.from(projected.score as Float64Array)).toEqual(
        Array.from(expected.score as Float64Array)
      );
      expect(projected.active).toBeInstanceOf(BooleanColumn);
      expect((projected.active as BooleanColumn).toArray()).toEqual(expected.active as Array<boolean>);
      expect(projected.city).toBeInstanceOf(StringColumn);
      expect((projected.city as StringColumn).toArray()).toEqual(expected.city as Array<string>);
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  });

  test("file parsing preserves a doubled quote across a read boundary and the last row at EOF", async () => {
    const prefix = '1,"';
    // The first quote of the pair ends the first 256 KiB read of the CSV body.
    const padding = "x".repeat(256 * 1024 - prefix.length - 1);
    const tail = "y".repeat(256 * 1024);
    const file = path.join(os.tmpdir(), `supacsv-quoted-${crypto.randomUUID()}.csv`);
    fs.writeFileSync(file, `id,text\n${prefix}${padding}""edge"\n2,${tail}`);

    try {
      const result = (await parallelParse(file, {
        layout: "columns", workers: 2,
      }));
      expect(Array.from(result.id as Float64Array)).toEqual([1, 2]);
      expect((result.text as StringColumn).toArray()).toEqual([padding + '"edge', tail]);
    } finally {
      fs.unlinkSync(file);
    }
  });

  test("concurrent auto parses preserve input view bounds, row order and result ownership", async () => {
    const rows = 55_000;
    const payload = makeLargeCSV(rows);
    const backing = new Uint8Array(new SharedArrayBuffer(payload.length + 128));
    backing.fill(0x21);
    const view = backing.subarray(64, 64 + payload.length);
    view.set(payload);

    // Start the ordinary byte input at record 2, so any swapped slices have different IDs.
    const nextRow = payload.indexOf(10, payload.indexOf(10) + 1) + 1;
    const options = { layout: "columns", columns: ["id", "name", "active"] } as const;
    const pending = Promise.all([
      parallelParse(view, options),
      parallelParse(payload.subarray(nextRow), {
        ...options, header: ["id", "name", "score", "active", "city", "note"],
      }),
    ]);
    view.fill(0);
    const [first, second] = await pending;
    await terminatePool();

    const firstIds = first.id as Float64Array;
    const secondIds = second.id as Float64Array;
    expect(firstIds).toHaveLength(rows);
    expect(secondIds).toHaveLength(rows - 1);
    expect(firstIds.every((id, i) => id === i + 1)).toBe(true);
    expect(secondIds.every((id, i) => id === i + 2)).toBe(true);
    expect((first.name as StringColumn).get(0)).toBe("user_0");
    expect((first.name as StringColumn).get(rows - 1)).toBe(`user_${rows - 1}`);
    expect((first.active as BooleanColumn).get(rows - 1)).toBe(false);
    expect(second.name).toBeInstanceOf(StringColumn);
    expect((second.name as StringColumn).get(0)).toBe("user_1");
    expect(second.active).toBeInstanceOf(BooleanColumn);
    expect((second.active as BooleanColumn).get(0)).toBe(false);
  });

  test("ordinary byte input is snapshotted across long quoted fields and late type changes", async () => {
    const rows = 16_000;
    const encoder = new TextEncoder();
    const longASCII = "street ".repeat(6000);
    const longUTF8 = "東京".repeat(8000);
    const expected: Record<"name" | "note" | "score" | "active", Array<string>> = {
      name: [], note: [], score: [], active: [],
    };
    const lines = ["id,name,note,score,active"];
    for (let i = 0; i < rows; i++) {
      const name = `customer_${i}`;
      const body = i % 251 === 73 ? (i % 2 ? longUTF8 : longASCII) : "address";
      const note = `${body}, suite "${i}"`;
      const score = i % 2003 === 1897 ? "unrated" : String(i);
      const active = i % 2009 === 1903 ? "unknown" : String(i % 2 === 0);
      expected.name.push(name);
      expected.note.push(note);
      expected.score.push(score);
      expected.active.push(active);
      lines.push(`${i},${name},"${note.replaceAll('"', '""')}",${score},${active}`);
    }
    const csv = lines.join("\r\n");

    const input = encoder.encode(csv);
    const pending = parallelParse(input, { layout: "columns" });
    input.fill(0x21);
    const result = (await pending);

    for (const key of ["name", "note", "score", "active"] as const) {
      const column = result[key]!;
      expect(column).toBeInstanceOf(StringColumn);
      expect((column as StringColumn).toArray()).toEqual(expected[key]);
    }
    const notes = result.note as StringColumn;
    for (const chunk of notes.chunks) {
      const last = chunk.startRow + chunk.length - 1;
      expect(notes.get(chunk.startRow)).toBe(expected.note[chunk.startRow]);
      expect(notes.getBytes(last)).toEqual(encoder.encode(expected.note[last]));
    }
    expect(notes.getBytes(73)).toEqual(encoder.encode(expected.note[73]));
  });

  test("parallel bytes() and stream.bytes() match core bytes() byte-for-byte", async () => {
    const rows = Array.from({ length: 25_000 }, (_, i) => ({
      id: i + 1,
      name: `item_${i}`,
      price: Number((i * 0.5).toFixed(1)),
    }));

    const expected = coreBytes(rows, { newline: "\n" });
    const actual = await parallelBytes(rows, { newline: "\n", workers: 4 });
    expect(actual).toEqual(expected);

    const chunks: Array<Uint8Array> = [];
    for await (const c of parallelStream.bytes(rows, { newline: "\n", workers: 4 })) {
      chunks.push(c);
    }
    const merged = Buffer.concat(chunks);
    expect(new Uint8Array(merged)).toEqual(new Uint8Array(expected));
  });

  test("mixed columns (including bool -> string demotion) normalize identically across core, client, and parallel", async () => {
    const csv = "id,phone,flag,mixedFlag\n1,555-0100,true,true\n2,5550101,false,false\n3,555-0102,true,maybe\n";
    const coreCols = coreParse(csv, { layout: "columns" }) as Record<string, unknown>;
    expect(coreCols.phone).toEqual(["555-0100", "5550101", "555-0102"]);
    expect(coreCols.flag).toEqual([true, false, true]);
    expect(coreCols.mixedFlag).toEqual(["true", "false", "maybe"]);

    const parCols = (await parallelParse(csv, { layout: "columns" }));
    expect(parCols.phone).toBeInstanceOf(StringColumn);
    expect((parCols.phone as StringColumn).toArray()).toEqual(["555-0100", "5550101", "555-0102"]);
    expect(parCols.flag).toBeInstanceOf(BooleanColumn);
    expect((parCols.flag as BooleanColumn).toArray()).toEqual([true, false, true]);
    expect(parCols.mixedFlag).toBeInstanceOf(StringColumn);
    expect((parCols.mixedFlag as StringColumn).toArray()).toEqual(["true", "false", "maybe"]);

    // Cross-slice bool -> string demotion across workers (> 1MB explicit workers: 2)
    const rowCount = 40_000;
    const lines = new Array<string>(rowCount + 1);
    lines[0] = "id,flag,label";
    for (let i = 0; i < rowCount; i++) {
      const f = i === rowCount - 10 ? "N/A" : (i & 1) === 0 ? "true" : "false";
      lines[i + 1] = `${i},${f},payload_string_padding_for_slice_${i}`;
    }
    const bigMixed = new TextEncoder().encode(lines.join("\n") + "\n");
    const bigExpected = coreParse(bigMixed, { layout: "columns" }) as Record<string, unknown>;
    const bigPacked = (await parallelParse(bigMixed, {
      layout: "columns",
      workers: 2,
    }));
    expect(bigPacked.flag).toBeInstanceOf(StringColumn);
    expect((bigPacked.flag as StringColumn).toArray()).toEqual(bigExpected.flag as Array<string>);

    const { parse: clientParse, BooleanColumn: ClientBoolCol, StringColumn: ClientStrCol } = await import(
      "../src/client/index"
    );
    const clientPackedRaw: unknown = await clientParse(csv, {
      layout: "columns",
      worker: false,
    });
    const clientPacked = clientPackedRaw as ParallelColumnarResult;
    expect(clientPacked.phone).toBeInstanceOf(ClientStrCol);
    expect((clientPacked.phone as StringColumn).toArray()).toEqual(["555-0100", "5550101", "555-0102"]);
    expect(clientPacked.flag).toBeInstanceOf(ClientBoolCol);
    expect((clientPacked.flag as BooleanColumn).toArray()).toEqual([true, false, true]);
  });

  test("WASM packChunk parity across >2048 rows, bool bit boundaries, CRLF, quoted commas, escapes, -0, exponents, and demotions", async () => {
    const rowCount = 6000; // crosses multiple 2048-row WASM batches and 256KB chunks when padded
    const lines = ["id,negZero,sci,bigInt,boolA,boolB,quoted,demoteBool,demoteNum"];
    for (let i = 0; i < rowCount; i++) {
      const negZero = i % 5 === 0 ? "-0" : String(-(i * 0.25));
      const sci = i % 100 === 50 ? "1.25e-4" : String(i * 1.5);
      const bigInt = i === 3000 ? "9007199254740993" : String(i);
      const boolA = (i % 3 === 0).toString();
      const boolB = (i % 7 < 3).toString();
      const quoted =
        i % 10 === 0
          ? `"escaped ""q"", row ${i}"`
          : i % 3 === 0
            ? `"comma, inside, ${i}"`
            : `plain_${i}_padding_to_cross_chunks`;
      const demoteBool = i === 4500 ? "unknown" : (i % 2 === 0).toString();
      const demoteNum = i === 4501 ? "NaN" : String(i + 0.125);
      lines.push(`${i},${negZero},${sci},${bigInt},${boolA},${boolB},${quoted},${demoteBool},${demoteNum}`);
    }
    const payload = new TextEncoder().encode(lines.join("\r\n") + "\r\n");
    const expected = coreParse(payload, { layout: "columns" }) as Record<string, unknown>;

    const actual = (await parallelParse(payload, {
      layout: "columns",
      workers: 2,
    }));

    expect(Array.from(actual.id as Float64Array)).toEqual(Array.from(expected.id as Float64Array));
    expect(Array.from(actual.negZero as Float64Array)).toEqual(
      Array.from(expected.negZero as Float64Array)
    );
    expect(Array.from(actual.sci as Float64Array)).toEqual(
      Array.from(expected.sci as Float64Array)
    );
    expect(Object.is((actual.negZero as Float64Array)[0], 0)).toBe(true);

    expect(actual.bigInt).toBeInstanceOf(StringColumn);
    expect((actual.bigInt as StringColumn).toArray()).toEqual(expected.bigInt as Array<string>);

    expect(actual.boolA).toBeInstanceOf(BooleanColumn);
    expect(actual.boolB).toBeInstanceOf(BooleanColumn);
    expect((actual.boolA as BooleanColumn).toArray()).toEqual(expected.boolA as Array<boolean>);
    expect((actual.boolB as BooleanColumn).toArray()).toEqual(expected.boolB as Array<boolean>);

    expect((actual.boolA as BooleanColumn).get(7)).toBe((expected.boolA as Array<boolean>)[7]);
    expect((actual.boolA as BooleanColumn).get(8)).toBe((expected.boolA as Array<boolean>)[8]);
    expect((actual.boolA as BooleanColumn).get(5999)).toBe((expected.boolA as Array<boolean>)[5999]);
    expect([...(actual.boolB as BooleanColumn)]).toEqual(expected.boolB as Array<boolean>);

    expect(actual.quoted).toBeInstanceOf(StringColumn);
    expect((actual.quoted as StringColumn).toArray()).toEqual(expected.quoted as Array<string>);

    expect(actual.demoteBool).toBeInstanceOf(StringColumn);
    expect((actual.demoteBool as StringColumn).toArray()).toEqual(expected.demoteBool as Array<string>);

    expect(actual.demoteNum).toBeInstanceOf(StringColumn);
    expect((actual.demoteNum as StringColumn).toArray()).toEqual(expected.demoteNum as Array<string>);
  });

  test("WASM packChunk parity for TSV, escaped quotes, high-precision/scientific floats, unsafe ints, and Infinity", async () => {
    const rowCount = 4500;
    const tsvLines = ["id\tlat\tlon\tsci\tsignDot\tbigUnsafe\tinfStr\tquotedEsc\tflag"];
    for (let i = 0; i < rowCount; i++) {
      const lat = (34.86479949951172 + (i % 50) * 0.0001).toFixed(14);
      const lon = i % 3 === 0 ? "-112.16500091552734" : "-86.77030181884766";
      const sci = i % 4 === 0 ? "1.25e-4" : i % 4 === 1 ? "-3.5E+2" : i % 4 === 2 ? "0e-10" : "42.5";
      const signDot = i % 3 === 0 ? "+42" : i % 3 === 1 ? ".5" : "-0";
      const bigUnsafe = i === 2500 ? "9007199254740992" : String(i * 7);
      const infStr = i === 2501 ? "1e500" : String(i * 0.25);
      const quotedEsc =
        i % 2 === 0
          ? `"Item ""#${i}"", ok"`
          : `"Triple """"q"""" end_pad_${i} """"x"""""`;
      const flag = (i % 5 === 0).toString();
      tsvLines.push(`${i}\t${lat}\t${lon}\t${sci}\t${signDot}\t${bigUnsafe}\t${infStr}\t${quotedEsc}\t${flag}`);
    }
    const payload = new TextEncoder().encode(tsvLines.join("\n") + "\n");
    const expected = coreParse(payload, { layout: "columns", delimiter: "\t" }) as Record<string, unknown>;

    const actual = (await parallelParse(payload, {
      layout: "columns",
      workers: 2,
    }));

    for (const key of ["id", "lat", "lon", "sci", "signDot"]) {
      expect(actual[key]).toBeInstanceOf(Float64Array);
      expect(Array.from(actual[key] as Float64Array)).toEqual(Array.from(expected[key] as Float64Array));
    }
    expect(Object.is((actual.signDot as Float64Array)[2], 0)).toBe(true);
    expect(actual.bigUnsafe).toBeInstanceOf(StringColumn);
    expect((actual.bigUnsafe as StringColumn).toArray()).toEqual(expected.bigUnsafe as Array<string>);
    expect(actual.infStr).toBeInstanceOf(StringColumn);
    expect((actual.infStr as StringColumn).toArray()).toEqual(expected.infStr as Array<string>);
    expect(actual.quotedEsc).toBeInstanceOf(StringColumn);
    expect((actual.quotedEsc as StringColumn).toArray()).toEqual(expected.quotedEsc as Array<string>);
    expect(actual.flag).toBeInstanceOf(BooleanColumn);
    expect((actual.flag as BooleanColumn).toArray()).toEqual(expected.flag as Array<boolean>);

    // Also test column projection on the same TSV payload
    const proj = (await parallelParse(payload, {
      layout: "columns",
      columns: ["lat", "quotedEsc", "missingCol"],
      workers: 2,
    }));
    expect(Object.keys(proj)).toEqual(["lat", "quotedEsc", "missingCol"]);
    expect(Array.from(proj.lat as Float64Array)).toEqual(Array.from(expected.lat as Float64Array));
    expect((proj.quotedEsc as StringColumn).toArray()).toEqual(expected.quotedEsc as Array<string>);
    expect((proj.missingCol as StringColumn).toArray()).toEqual(new Array(rowCount).fill(""));
  });

  test("wide CSV (> 64 cols) and concurrent parallelParse calls maintain exact parity", async () => {
    const colCount = 80;
    const rowCount = 4000;
    const hdr = Array.from({ length: colCount }, (_, c) => `c${c}`).join(",");
    const lines = [hdr];
    for (let r = 0; r < rowCount; r++) {
      const row = new Array<string>(colCount);
      for (let c = 0; c < colCount; c++) {
        row[c] = (c & 1) === 0 ? String(r + c * 0.5) : `"q""${r}_${c}"""`;
      }
      lines.push(row.join(","));
    }
    const payload = new TextEncoder().encode(lines.join("\n") + "\n");
    const expected = coreParse(payload, { layout: "columns" }) as Record<string, unknown>;

    const [r1, r2] = await Promise.all([
      parallelParse(payload, { layout: "columns", workers: 2 }),
      parallelParse(payload.slice(), { layout: "columns", workers: 2 }),
    ]);

    expect(Object.keys(r1)).toHaveLength(colCount);
    expect(Array.from(r1.c0 as Float64Array)).toEqual(Array.from(expected.c0 as Float64Array));
    expect(Array.from(r2.c78 as Float64Array)).toEqual(Array.from(expected.c78 as Float64Array));
    expect((r1.c1 as StringColumn).toArray()).toEqual(expected.c1 as Array<string>);
    expect((r2.c79 as StringColumn).toArray()).toEqual(expected.c79 as Array<string>);
  });

  test("packAllF64 multi-chunk direct path handles CRLF, -0, leading dot, EOF no-LF, and mid-file demotion", async () => {
    const rowCount = 12_000; // >600 KB -> spans multiple 256 KB WASM chunks
    const lines = ["a,b,c,d"];
    for (let r = 0; r < rowCount; r++) {
      if (r === 8500) {
        lines.push(`${r},demote_here,.5,1.25e-4`);
      } else {
        const a = r % 5 === 0 ? "-0" : String(r);
        const b = r >= 8500 ? String(r * 0.125) : (r * 0.125).toFixed(3);
        const c = r % 7 === 0 ? ".5" : `-${(r % 99) + 1}`;
        const d = r % 11 === 0 ? "1.25e-4" : "34.86479949951172";
        lines.push(`${a},${b},${c},${d}`);
      }
    }
    // CRLF endings with no trailing newline on final row
    const pureNumeric = new TextEncoder().encode(
      lines.slice(0, 8000).join("\r\n")
    );
    const expPure = coreParse(pureNumeric, { layout: "columns" }) as Record<string, unknown>;
    const actPure = (await parallelParse(pureNumeric, {
      layout: "columns",
      workers: 2,
    }));
    expect(actPure.a).toBeInstanceOf(Float64Array);
    expect(Object.is((actPure.a as Float64Array)[0], 0)).toBe(true);
    expect(Array.from(actPure.a as Float64Array)).toEqual(Array.from(expPure.a as Float64Array));
    expect(Array.from(actPure.b as Float64Array)).toEqual(Array.from(expPure.b as Float64Array));
    expect(Array.from(actPure.c as Float64Array)).toEqual(Array.from(expPure.c as Float64Array));
    expect(Array.from(actPure.d as Float64Array)).toEqual(Array.from(expPure.d as Float64Array));

    const withDemotion = new TextEncoder().encode(lines.join("\r\n"));
    const expDem = coreParse(withDemotion, { layout: "columns" }) as Record<string, unknown>;
    const actDem = (await parallelParse(withDemotion, {
      layout: "columns",
      workers: 2,
    }));
    expect(actDem.a).toBeInstanceOf(Float64Array);
    expect(actDem.b).toBeInstanceOf(StringColumn);
    expect((actDem.b as StringColumn).toArray()).toEqual(expDem.b as Array<string>);
    expect(Array.from(actDem.d as Float64Array)).toEqual(Array.from(expDem.d as Float64Array));
  });

  test("concurrent numeric snapshots stay independent across pool reuse", async () => {
    const rows = 200_000;
    const encode = (n: number) =>
      new TextEncoder().encode("a,b\n" + (n + "," + (n + 1) + "\n").repeat(rows));
    const parse = (n: number) => {
      const bytes = encode(n);
      const pending = parallelParse(bytes, { layout: "columns" });
      bytes.fill(0);
      return pending;
    };

    const [first, second] = await Promise.all([parse(1_000_000), parse(2_000_000)]);
    const third = await parse(3_000_000);
    for (const [col, value] of [[first.a, 1_000_000], [second.b, 2_000_001], [third.a, 3_000_000]] as const) {
      expect(col).toBeInstanceOf(Float64Array);
      expect((col as Float64Array).length).toBe(rows);
      expect((col as Float64Array).every((cell) => cell === value)).toBe(true);
    }
  });

  test("parallel Float64 column merge (>= 16 MB F64 output) matches coreParse", async () => {
    const rowCount = 262_200; // 8 cols * 262,200 * 8 B = 16.78 MB -> triggers merge-f64
    const chunk = "1,2.5,-3,4,5.25,-6,7,8\n".repeat(1000);
    const payload = new TextEncoder().encode("c0,c1,c2,c3,c4,c5,c6,c7\n" + chunk.repeat(262) + "1,2.5,-3,4,5.25,-6,7,8\n".repeat(200));
    const act = (await parallelParse(payload, {
      layout: "columns",
      workers: 4,
    }));
    expect((act.c0 as Float64Array).length).toBe(rowCount);
    expect((act.c0 as Float64Array)[0]).toBe(1);
    expect((act.c1 as Float64Array)[rowCount - 1]).toBe(2.5);
    expect((act.c2 as Float64Array)[123_456]).toBe(-3);
    expect((act.c4 as Float64Array)[rowCount - 1]).toBe(5.25);
    expect((act.c7 as Float64Array)[0]).toBe(8);
  });

  test("direct-write numeric outputSAB handles blank lines and mid-file demotion with exact parity", async () => {
    const baseRow = "1,2.5,-3,4.25\n";
    const block = baseRow.repeat(60_000);
    // 1. Blank line mid-file (exercises countLinesFast -> -1 fallback with caller mutation)
    const withBlank = new TextEncoder().encode("a,b,c,d\n" + block + "\n" + block + block + block);
    const expectedBlank = coreParse(withBlank, { layout: "columns", header: true, cast: true }) as Record<
      string,
      Float64Array
    >;
    const mutableBlank = new Uint8Array(withBlank);
    const blankPromise = parallelParse(mutableBlank, { layout: "columns", header: true, cast: true });
    mutableBlank.fill(0);
    const actualBlank = (await blankPromise);
    expect((actualBlank.a as Float64Array).length).toBe(expectedBlank.a!.length);
    expect(Array.from(actualBlank.b as Float64Array)).toEqual(Array.from(expectedBlank.b!));

    // 2. Late non-numeric demotion in a >3 MB quote-free numeric-looking file
    const withDemote = new TextEncoder().encode("a,b,c,d\n" + block + block + "1,oops,-3,4.25\n" + block + block);
    const expectedDemote = coreParse(withDemote, { layout: "columns", header: true, cast: true }) as Record<
      string,
      unknown
    >;
    const actualDemote = (await parallelParse(withDemote, {
      layout: "columns",
      header: true,
      cast: true,
    }));
    expect(actualDemote.a).toBeInstanceOf(Float64Array);
    expect(actualDemote.b).toBeInstanceOf(StringColumn);
    expect((actualDemote.b as StringColumn).toArray()).toEqual(expectedDemote.b as Array<string>);
    expect(Array.from(actualDemote.c as Float64Array)).toEqual(Array.from(expectedDemote.c as Float64Array));
  });

  test("shared-WASM direct path handles parallel file reads, projection, CRLF no-trailing-LF, and SharedArrayBuffer", async () => {
    const rowCount = 120_000; // > 3.3 MB all-numeric
    const lines = new Array<string>(rowCount + 1);
    lines[0] = "a,b,c,d";
    for (let i = 0; i < rowCount; i++) {
      const a = i % 7 === 0 ? "-0" : String(i);
      const b = (i * 0.25).toFixed(2);
      const c = i % 11 === 0 ? "1.5e-3" : String(-i);
      const d = i % 5 === 0 ? ".75" : "34.86479949951172";
      lines[i + 1] = `${a},${b},${c},${d}`;
    }
    // CRLF without trailing newline at EOF
    const payload = new TextEncoder().encode(lines.join("\r\n"));
    expect(payload.byteLength).toBeGreaterThan(3 * 1024 * 1024);

    // Payloads below 3 MB stay inline in auto mode (no SharedArrayBuffer worker offload)
    const belowCutoff = new TextEncoder().encode(lines.slice(0, 70_001).join("\r\n"));
    expect(belowCutoff.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    expect(belowCutoff.byteLength).toBeLessThan(3 * 1024 * 1024);
    const inlineResult = await parallelParse(belowCutoff, { layout: "columns" });
    expect((inlineResult.a as Float64Array).buffer).not.toBeInstanceOf(SharedArrayBuffer);

    const tmpFile = path.join(os.tmpdir(), `supacsv-shared-f64-${crypto.randomUUID()}.csv`);
    fs.writeFileSync(tmpFile, payload);
    try {
      const expected = coreParse(payload, { layout: "columns" }) as Record<string, Float64Array>;

      // 1. Parallel file-path read directly into shared WebAssembly.Memory (auto workers)
      const fromFile = (await parallelParse(tmpFile, {
        layout: "columns",
      }));
      for (const k of ["a", "b", "c", "d"] as const) {
        expect(fromFile[k]).toBeInstanceOf(Float64Array);
        expect((fromFile[k] as Float64Array).buffer).toBeInstanceOf(SharedArrayBuffer);
        expect(Array.from(fromFile[k] as Float64Array)).toEqual(Array.from(expected[k]!));
      }
      expect(Object.is((fromFile.a as Float64Array)[0], 0)).toBe(true);

      // 2. Reordered column projection on file path (explicit workers: 4)
      const projected = (await parallelParse(tmpFile, {
        layout: "columns",
        columns: ["d", "b"],
        workers: 4,
      }));
      expect(Object.keys(projected)).toEqual(["d", "b"]);
      expect(Array.from(projected.d as Float64Array)).toEqual(Array.from(expected.d!));
      expect(Array.from(projected.b as Float64Array)).toEqual(Array.from(expected.b!));

      // 3. SharedArrayBuffer input through shared-WASM direct path
      const sab = new SharedArrayBuffer(payload.byteLength);
      new Uint8Array(sab).set(payload);
      const fromSab = (await parallelParse(sab, {
        layout: "columns",
        columns: ["c", "a"],
      }));
      expect(Object.keys(fromSab)).toEqual(["c", "a"]);
      expect(Array.from(fromSab.c as Float64Array)).toEqual(Array.from(expected.c!));
      expect(Array.from(fromSab.a as Float64Array)).toEqual(Array.from(expected.a!));
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  });

  test("shared-WASM path grows memory on dense tails and falls back cleanly on late quotes, blank lines, and ragged rows", async () => {
    // 1. Wide first 4 KB followed by ultra-dense 1-digit rows forces sharedMem.grow() in Phase 1
    const wideRow = "123456789012345,123456789012345,123456789012345,123456789012345\n";
    const denseRow = "1,2,3,4\n";
    const densePayload = new TextEncoder().encode(
      "a,b,c,d\n" + wideRow.repeat(80) + denseRow.repeat(400_000)
    );
    expect(densePayload.byteLength).toBeGreaterThan(3 * 1024 * 1024);
    const denseRes = (await parallelParse(densePayload, {
      layout: "columns",
    }));
    const totalDense = 80 + 400_000;
    expect((denseRes.a as Float64Array).length).toBe(totalDense);
    expect((denseRes.a as Float64Array)[0]).toBe(123_456_789_012_345);
    expect((denseRes.a as Float64Array)[80]).toBe(1);
    expect((denseRes.d as Float64Array)[totalDense - 1]).toBe(4);

    // 2. File-backed late quote ("42" must remain a string -> demotes column to StringColumn)
    const block = "1,2.5,-3,4.25\n".repeat(60_000);
    const lateQuoteFile = path.join(os.tmpdir(), `supacsv-late-quote-${crypto.randomUUID()}.csv`);
    const lateQuotePayload = new TextEncoder().encode(
      "a,b,c,d\n" + block + block + '1,"42",-3,4.25\n' + block + block
    );
    fs.writeFileSync(lateQuoteFile, lateQuotePayload);
    try {
      const expQuote = coreParse(lateQuotePayload, { layout: "columns" }) as Record<string, unknown>;
      const actQuote = (await parallelParse(lateQuoteFile, {
        layout: "columns",
      }));
      expect(actQuote.a).toBeInstanceOf(Float64Array);
      expect(actQuote.b).toBeInstanceOf(StringColumn);
      expect((actQuote.b as StringColumn).get(120_000)).toBe("42");
      expect((actQuote.b as StringColumn).length).toBe((expQuote.b as Array<string>).length);
      expect(Array.from(actQuote.c as Float64Array)).toEqual(Array.from(expQuote.c as Float64Array));
    } finally {
      fs.rmSync(lateQuoteFile, { force: true });
    }

    // 3. Ragged short row mid-file (missing column 'd' -> falls back cleanly with undefined cell)
    const raggedPayload = new TextEncoder().encode(
      "a,b,c,d\n" + block + block + "1,2.5,-3\n" + block + block
    );
    const expRagged = coreParse(raggedPayload, { layout: "columns" }) as Record<string, unknown>;
    const actRagged = (await parallelParse(raggedPayload, {
      layout: "columns",
    }));
    expect(actRagged.a).toBeInstanceOf(Float64Array);
    expect(Array.isArray(actRagged.d)).toBe(true);
    expect((actRagged.d as Array<unknown>)[120_000]).toBeUndefined();
    expect((actRagged.d as Array<unknown>).length).toBe((expRagged.d as Array<unknown>).length);
  });

  test("parallel stringify() and SharedArrayBuffer-backed columnar bytes() match core byte-for-byte", async () => {
    const rowCount = 24_000;
    const sabA = new SharedArrayBuffer(rowCount * 8);
    const sabB = new SharedArrayBuffer(rowCount * 8);
    const colA = new Float64Array(sabA);
    const colB = new Float64Array(sabB);
    const colLabel = new Array<string>(rowCount);
    for (let i = 0; i < rowCount; i++) {
      colA[i] = i + 1;
      colB[i] = Number((i * 0.25).toFixed(2));
      colLabel[i] = i % 10 === 0 ? `quoted "item", ${i}` : `item_${i}`;
    }
    const cols = { a: colA, b: colB, label: colLabel };

    const expectedBytes = coreBytes(cols, { newline: "\n" });
    const actualBytes = await parallelBytes(cols, { newline: "\n", workers: 4 });
    expect(new Uint8Array(actualBytes)).toEqual(new Uint8Array(expectedBytes));

    const expectedStr = coreStringify(cols, { newline: "\n" });
    const actualStr = await parallelStringify(cols, { newline: "\n", workers: 4 });
    expect(actualStr).toBe(expectedStr);

    // Row-object input + inline small input parity
    const rows = Array.from({ length: 22_000 }, (_, i) => ({
      id: i,
      name: i % 7 === 0 ? `hello, "world" ${i}` : `row_${i}`,
      flag: i % 2 === 0,
    }));
    expect(await parallelStringify(rows, { newline: "\r\n", workers: 4 })).toBe(
      coreStringify(rows, { newline: "\r\n" })
    );
    expect(await parallelStringify(rows.slice(0, 5), { newline: "\n" })).toBe(
      coreStringify(rows.slice(0, 5), { newline: "\n" })
    );
  });

  test("projected parallel stringify() and bytes() preserve parity for numeric, mixed/promoted, Unicode, and wide object rows", async () => {
    // 1. Pure-numeric object rows (takes projected columnar + direct-bytes path)
    const numRows = Array.from({ length: 6000 }, (_, i) => ({
      seq: i,
      x: (i % 97) * 0.125,
      y: -i * 0.01,
      z: i % 2 === 0 ? 0 : 1,
    }));
    expect(await parallelStringify(numRows, { newline: "\n", workers: 4 })).toBe(
      coreStringify(numRows, { newline: "\n" })
    );
    expect(new Uint8Array(await parallelBytes(numRows, { newline: "\n", workers: 4 }))).toEqual(
      new Uint8Array(coreBytes(numRows, { newline: "\n" }))
    );

    // 2. Mixed string/numeric/boolean with late column promotion, Latin-1, UTF-8, and quotes
    const mixedRows = Array.from({ length: 5000 }, (_, i) => ({
      id: i,
      city: i % 11 === 0 ? "München" : i % 23 === 0 ? "東京🗼" : `city_${i}`,
      elev: i === 3333 ? "N/A" : i % 5 === 0 ? "" : i * 3,
      note: i % 9 === 0 ? `line1\n"quoted" ${i}` : `plain_${i}`,
      active: i % 2 === 0,
    }));
    expect(await parallelStringify(mixedRows, { newline: "\n", workers: 4 })).toBe(
      coreStringify(mixedRows, { newline: "\n" })
    );
    expect(new Uint8Array(await parallelBytes(mixedRows, { newline: "\n", workers: 4 }))).toEqual(
      new Uint8Array(coreBytes(mixedRows, { newline: "\n" }))
    );

    // 3. Wide >64-column tiled projection
    const wideRows = Array.from({ length: 4500 }, (_, r) => {
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < 72; c++) {
        obj[`c${c}`] = c % 3 === 0 ? r + c * 0.5 : c % 3 === 1 ? `v${r}_${c}` : (r + c) % 2 === 0;
      }
      return obj;
    });
    expect(await parallelStringify(wideRows, { newline: "\n", workers: 4 })).toBe(
      coreStringify(wideRows, { newline: "\n" })
    );
    expect(new Uint8Array(await parallelBytes(wideRows, { newline: "\n", workers: 4 }))).toEqual(
      new Uint8Array(coreBytes(wideRows, { newline: "\n" }))
    );
  });

  test("packed flat-string worker encoding preserves parity across quotes, UTF-8, nulls/mixed fallbacks, wide schemas, and stream.bytes", async () => {
    const collectStreamBytes = async (
      data: Parameters<typeof parallelStream.bytes>[0],
      opts?: Parameters<typeof parallelStream.bytes>[1]
    ) => {
      const chunks: Array<Uint8Array> = [];
      for await (const c of parallelStream.bytes(data, opts)) {chunks.push(c);}
      return new Uint8Array(Buffer.concat(chunks));
    };

    // 1. String-dominant rows (>= 10,000 string cells -> packed path), quote-free slices + quoted slices,
    //    UTF-8 surrogates, empty strings vs null/undefined, late number/boolean/object fallbacks, and promoted numeric col.
    const richRows = Array.from({ length: 4500 }, (_, i) => ({
      id: i === 2222 ? "late-str" : i,
      first: i % 10 === 0 ? "" : i % 17 === 0 ? null : i % 29 === 0 ? undefined : `Alice_${i}`,
      city: i % 13 === 0 ? "München" : i % 19 === 0 ? "東京🗼🎉" : `City_${i}`,
      bio: i >= 2000 && i % 7 === 0 ? `Line1\r\n"quoted, ""bio"" ${i}"` : `plain_bio_${i}`,
      tag: i === 3100 ? 42.5 : i === 3101 ? true : i === 3102 ? false : i === 3103 ? { toString: () => 'obj"val' } : `t_${i}`,
      flag: i === 4000 ? "maybe" : i === 4001 ? null : i % 2 === 0,
    }));
    const expRichBytes = new Uint8Array(coreBytes(richRows, { newline: "\r\n" }));
    const expRichStr = coreStringify(richRows, { newline: "\r\n" });

    // Auto workers (tests Bun unlocked auto-parallel bytes & stream.bytes) + explicit workers: 4
    expect(new Uint8Array(await parallelBytes(richRows, { newline: "\r\n" }))).toEqual(expRichBytes);
    expect(await collectStreamBytes(richRows, { newline: "\r\n" })).toEqual(expRichBytes);
    expect(new Uint8Array(await parallelBytes(richRows, { newline: "\r\n", workers: 4 }))).toEqual(expRichBytes);
    expect(await collectStreamBytes(richRows, { newline: "\r\n", workers: 4 })).toEqual(expRichBytes);
    expect(await parallelStringify(richRows, { newline: "\r\n", workers: 4 })).toBe(expRichStr);

    // 2. Single string column with >= 10,000 rows (triggers 1-col packed path)
    const singleStrRows = Array.from({ length: 10_500 }, (_, i) => ({
      a: i,
      b: i * 0.5,
      label: i % 100 === 0 ? "" : i % 250 === 0 ? `q"${i}"` : `lbl_${i}`,
    }));
    const expSingle = new Uint8Array(coreBytes(singleStrRows, { newline: "\n" }));
    expect(new Uint8Array(await parallelBytes(singleStrRows, { newline: "\n", workers: 4 }))).toEqual(expSingle);
    expect(await collectStreamBytes(singleStrRows, { newline: "\n", workers: 4 })).toEqual(expSingle);
    expect(await parallelStringify(singleStrRows, { newline: "\n", workers: 4 })).toBe(
      coreStringify(singleStrRows, { newline: "\n" })
    );

    // 3. Wide >64-column schema with >= 10,000 packed string/bool cells, quotes, nulls, and UTF-8
    const widePacked = Array.from({ length: 4200 }, (_, r) => {
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < 72; c++) {
        if (c % 3 === 0) {
          obj[`c${c}`] = r + c * 0.25;
        } else if (c % 3 === 1) {
          obj[`c${c}`] = r % 50 === 0 && c === 1 ? `w"${r}",é` : r % 75 === 0 && c === 4 ? null : `s${r}_${c}`;
        } else {
          obj[`c${c}`] = (r + c) % 2 === 0;
        }
      }
      return obj;
    });
    const expWide = new Uint8Array(coreBytes(widePacked, { newline: "\n" }));
    expect(new Uint8Array(await parallelBytes(widePacked, { newline: "\n", workers: 4 }))).toEqual(expWide);
    expect(await collectStreamBytes(widePacked, { newline: "\n", workers: 4 })).toEqual(expWide);
    expect(await parallelStringify(widePacked, { newline: "\n", workers: 4 })).toBe(
      coreStringify(widePacked, { newline: "\n" })
    );
  });

  test("parallel row-object parse handles huge multiline quoted cells, escapes, UTF-8, ragged rows, and headerless mode", async () => {
    const chunk = `<div class=""card"" data-id=""x""><p>Text with ""quotes"", commas,\nand newlines.</p></div>,`;
    const hugeBody = chunk.repeat(40);
    const lines: Array<string> = ["id,flag,blob"];
    for (let i = 0; i < 120; i++) {
      const flag = i % 3 === 0 ? "true" : i % 3 === 1 ? "false" : "note";
      const extra = i === 15 ? `,surplus` : "";
      if (i === 25) {
        lines.push(`${i},true`); // short ragged row
      } else if (i === 50) {
        lines.push("", `${i},${flag},"${hugeBody}café 🚀 ""end"""`);
      } else {
        lines.push(`${i},${flag},"${hugeBody}row=${i}"${extra}`);
      }
    }
    const raw = Buffer.from(lines.join("\n"), "utf8");
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);

    // Header mode, cast: false and cast: true
    expect(await parallelParse(bytes, { header: true, cast: false, workers: 4 })).toEqual(
      coreParse(bytes, { header: true, cast: false })
    );
    expect(await parallelParse(bytes, { header: true, cast: true, workers: 4 })).toEqual(
      coreParse(bytes, { header: true, cast: true })
    );

    // Headerless mode
    expect(await parallelParse(bytes, { header: false, cast: true, workers: 4 })).toEqual(
      coreParse(bytes, { header: false, cast: true })
    );

    // Caller mutation safety after dispatch
    const mutable = bytes.slice();
    const pending = parallelParse(mutable, { header: true, cast: true, workers: 4 });
    mutable.fill(65);
    expect(await pending).toEqual(coreParse(bytes, { header: true, cast: true }));
  });
});
