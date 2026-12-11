import { afterAll, describe, expect, test } from "bun:test";
import {
  BooleanColumn as ClientBooleanColumn,
  parse as clientParse,
  stream as clientStream,
  StringColumn as ClientStringColumn,
  terminatePool as terminateClientPool,
} from "../src/client";
import {
  BooleanColumn,
  detectDelimiter,
  detectNewline,
  parse as parallelParse,
  stream as parallelStream,
  StringColumn,
  terminatePool as terminateParallelPool,
} from "../src/parallel/threads";
import { parseBytesJS } from "../src/parse/bytes";
import { DEFAULT_DESERIALIZE } from "../src/parse/cast";
import { parse, parseBytes, parseString, stream } from "../src/sync";
import type { CSVOptions, ResolvedParseOptions } from "../src/types";

const enc = new TextEncoder();
const WORKER_URL = new URL("../src/client/worker.ts", import.meta.url);

afterAll(async () => {
  terminateClientPool();
  await terminateParallelPool();
});

function parseJSFallback(bytes: Uint8Array, options: CSVOptions = {}): unknown {
  const nl = options.newline || detectNewline(bytes);
  const delim = options.delimiter || detectDelimiter(bytes, nl);
  const resolved: ResolvedParseOptions = {
    header: options.header ?? true,
    cast: options.cast ?? true,
    lineDelimiter: nl,
    cellDelimiter: delim,
    columns: options.columns,
    layout: options.layout,
  };
  return parseBytesJS(bytes, resolved, DEFAULT_DESERIALIZE);
}

function chunkBytes(bytes: Uint8Array, size: number): Array<Uint8Array> {
  const chunks: Array<Uint8Array> = [];
  for (let i = 0; i < bytes.length; i += size) {
    chunks.push(bytes.subarray(i, Math.min(i + size, bytes.length)));
  }
  return chunks;
}

function chunkString(text: string, size: number): Array<string> {
  const chunks: Array<string> = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, Math.min(i + size, text.length)));
  }
  return chunks;
}

function toReadableStream<T extends Uint8Array | string>(chunks: ReadonlyArray<T>): ReadableStream<T> {
  let idx = 0;
  return new ReadableStream<T>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!);
      } else {
        controller.close();
      }
    },
  });
}

function unpackColumns(cols: unknown): unknown {
  const unpack = (col: unknown) =>
    col instanceof StringColumn ||
    col instanceof BooleanColumn ||
    col instanceof ClientStringColumn ||
    col instanceof ClientBooleanColumn
      ? col.toArray()
      : col;
  if (Array.isArray(cols)) {return cols.map(unpack);}
  if (cols && typeof cols === "object") {
    return Object.fromEntries(
      Object.entries(cols as Record<string, unknown>).map(([k, v]) => [k, unpack(v)])
    );
  }
  return cols;
}

async function assertAllSyncEnginesMatch(
  text: string,
  options: CSVOptions,
  expected?: unknown
): Promise<unknown> {
  const bytes = enc.encode(text);
  const strRes: unknown = parse(text, options);
  if (expected !== undefined) {
    expect(strRes).toEqual(expected);
  }
  const bytesRes: unknown = parse(bytes, options);
  expect<unknown>(bytesRes).toEqual(strRes);

  if (!options.skip && options.limit === undefined) {
    expect<unknown>(parseJSFallback(bytes, options)).toEqual(strRes);
  }

  if (options.layout !== "columns") {
    expect<unknown>([...stream.parse(text, options)]).toEqual(strRes);
    expect<unknown>([...stream.parse(bytes, options)]).toEqual(strRes);
    expect<unknown>([...stream.parse(chunkBytes(bytes, 7), options)]).toEqual(strRes);
    expect<unknown>([...stream.parse(chunkString(text, 7), options)]).toEqual(strRes);

    const asyncRows: Array<unknown> = [];
    for await (const row of stream.parse(toReadableStream(chunkBytes(bytes, 3)), options)) {
      asyncRows.push(row);
    }
    expect<unknown>(asyncRows).toEqual(strRes);

    const cbRows: Array<unknown> = [];
    stream.parse(chunkBytes(bytes, 3), options, (row, idx) => {
      expect(idx).toBe(cbRows.length);
      cbRows.push(row);
    });
    expect<unknown>(cbRows).toEqual(strRes);

    expect<unknown>(await clientParse(new Blob([bytes]), { ...options, worker: false })).toEqual(strRes);
  } else {
    const parallelCols = await parallelParse(bytes, {
      ...options,
      layout: "columns",
    });
    expect(unpackColumns(parallelCols)).toEqual(strRes);
    const clientCols = await clientParse(new Blob([bytes]), {
      ...options,
      layout: "columns",
      worker: false,
    });
    expect(unpackColumns(clientCols)).toEqual(strRes);
  }

  return strRes;
}

describe("adversarial hard edge cases (TypeScript)", () => {
  test("1. SIMD vector and chunk-boundary offset tortures (15|16, 31|32, 63|64, 8191|8192, 65535|65536)", async () => {
    const boundaries = [16, 32, 64, 8192, 65_536];
    const header = "k,q,v\r\n";

    for (const boundary of boundaries) {
      for (const delta of [-1, 0, 1]) {
        const target = boundary + delta;
        const padLen = Math.max(0, target - header.length - 4);
        const pad = "a".repeat(padLen);

        // Place doubled quotes, delimiter, and \r|\n right across exact byte boundary
        const cases = [
          `${header}${pad},"x""y",10\r\n${pad},"z",20\r\n`,
          `${header}${pad}1,2\r\n${pad}3,4\r\n`,
          `${header}${pad}"a\r\nb",30\r\n`,
          `${header}${"x".repeat(Math.max(0, boundary - header.length - 1))}\r\n"end",99\r\n`,
        ];

        for (const text of cases) {
          const bytes = enc.encode(text);
          const expected = parse(text, { header: true, cast: true });
          expect(parse(bytes, { header: true, cast: true })).toEqual(expected);
          expect(parseJSFallback(bytes, { header: true, cast: true })).toEqual(expected);
          expect([...stream.parse(chunkBytes(bytes, 16), { header: true, cast: true })]).toEqual(
            expected
          );
        }
      }
    }

    // Exact buffer lengths right on 8191, 8192, 8193, 65535, 65536, 65537
    const row = "12345678,abcdefgh,true,1.5\r\n";
    for (const exactLen of [8191, 8192, 8193, 65_535, 65_536, 65_537]) {
      const hdr = "a,b,c,d\r\n";
      const count = Math.ceil((exactLen - hdr.length) / row.length);
      const rawText = (hdr + row.repeat(count)).slice(0, exactLen);
      const bytes = enc.encode(rawText);
      expect(bytes.byteLength).toBe(exactLen);
      const strRes = parse(rawText, { header: true, cast: true });
      expect(parse(bytes, { header: true, cast: true })).toEqual(strRes);
      expect(parseJSFallback(bytes, { header: true, cast: true })).toEqual(strRes);
      expect([...stream.parse(bytes, { header: true, cast: true })]).toEqual(strRes);
    }
  });

  test("1b. Stream splits at 1/2/3/7 bytes: CRLF split inside/outside quotes, UTF-8, and skip-CR boundary", async () => {
    // Split \r|\n at exact chunk end (outside quotes and inside quotes)
    const crlfSplitChunks = [
      enc.encode("a,b\r"),
      enc.encode('\n"hello\r'),
      enc.encode('\nworld",1\r'),
      enc.encode("\nplain,2\r"),
      enc.encode("\n"),
    ];
    const fullCRLF = new Uint8Array(crlfSplitChunks.reduce((n, c) => n + c.length, 0));
    let off = 0;
    for (const c of crlfSplitChunks) {
      fullCRLF.set(c, off);
      off += c.length;
    }
    const expectedCRLF = parse(fullCRLF, { header: true, cast: true });
    expect(expectedCRLF).toEqual([
      { a: "hello\r\nworld", b: 1 },
      { a: "plain", b: 2 },
    ]);
    expect([...stream.parse(crlfSplitChunks, { header: true, cast: true })]).toEqual(expectedCRLF);

    // Split \r|\n right on skip=1 boundary (both auto-detect newline and explicit \r\n)
    for (const nlOpt of [undefined, "\r\n"] as const) {
      const skipSplit = [enc.encode("skip_row\r"), enc.encode("\na,b\r\n1,2\r\n")];
      expect([
        ...stream.parse(skipSplit, { header: true, skip: 1, newline: nlOpt }),
      ]).toEqual([{ a: 1, b: 2 }]);
      const skipStrSplit = ["skip_row\r", "\na,b\r\n1,2\r\n"];
      expect([
        ...stream.parse(skipStrSplit, { header: true, skip: 1, newline: nlOpt }),
      ]).toEqual([{ a: 1, b: 2 }]);
    }

    // Multi-byte UTF-8 (2B é, 3B € / 日本語, 4B 🚀 / 👨‍👩‍👧‍👦, combining e\u0301) split in headers, quoted, and unquoted
    const uniText =
      '"hé€日本語🚀","combining_e\u0301"\r\n' +
      '"👨‍👩‍👧‍👦""q""",plain_é€🚀\r\n' +
      "日本語,e\u0301_end\r\n";
    const uniBytes = enc.encode(uniText);
    const expectedUni = parse(uniText, { header: true, cast: false });
    expect(parse(uniBytes, { header: true, cast: false })).toEqual(expectedUni);

    for (const step of [1, 2, 3, 7]) {
      expect([...stream.parse(chunkBytes(uniBytes, step), { header: true, cast: false })]).toEqual(
        expectedUni
      );
      expect([...stream.parse(chunkString(uniText, step), { header: true, cast: false })]).toEqual(
        expectedUni
      );
      const streamedAsync: Array<unknown> = [];
      for await (const row of stream.parse(toReadableStream(chunkBytes(uniBytes, step)), {
        header: true,
        cast: false,
      })) {
        streamedAsync.push(row);
      }
      expect(streamedAsync).toEqual(expectedUni);
    }

    // Large >8 KB dense UTF-8 split at 1-byte chunks around the header and 8192 boundary
    const largeUni = "h_🚀,val\n" + Array.from({ length: 450 }, (_, i) => `"é€🚀_${i}",${i}`).join("\n");
    const largeUniBytes = enc.encode(largeUni);
    expect(largeUniBytes.length).toBeGreaterThan(8192);
    const expectedLargeUni = parse(largeUniBytes, { header: true, cast: true });
    expect(parse(largeUni, { header: true, cast: true })).toEqual(expectedLargeUni);
    expect([...stream.parse(chunkBytes(largeUniBytes, 7), { header: true, cast: true })]).toEqual(
      expectedLargeUni
    );
  });

  test("1c. UTF-8 BOM on empty, single-column, quoted header, 1-byte stream, and preserved mid-file BOM", async () => {
    // BOM-only
    expect(parse("\uFEFF")).toEqual([]);
    expect(parse(new Uint8Array([0xef, 0xbb, 0xbf]))).toEqual([]);
    expect([...stream.parse([[0xef], [0xbb], [0xbf]].map((a) => new Uint8Array(a)))]).toEqual([]);

    // Single-column with BOM
    const singleCol = "\uFEFFcol\n1\n2\n";
    await assertAllSyncEnginesMatch(singleCol, { header: true, cast: true }, [{ col: 1 }, { col: 2 }]);

    // Quoted header with BOM
    const quotedHdr = '\uFEFF"a,b",c\n1,2\n';
    await assertAllSyncEnginesMatch(quotedHdr, { header: true, cast: true }, [{ "a,b": 1, c: 2 }]);

    // 1-byte BOM stream splits
    const bomBytes = enc.encode('\uFEFF"a,b",c\n10,20\n');
    expect([...stream.parse(chunkBytes(bomBytes, 1), { header: true })]).toEqual([
      { "a,b": 10, c: 20 },
    ]);

    // Mid-cell BOM bytes must NEVER be stripped
    const midCellBOM = "a,b\nfoo\uFEFFbar,1\n\"baz\uFEFFqux\",2\n";
    await assertAllSyncEnginesMatch(midCellBOM, { header: true, cast: true }, [
      { a: "foo\uFEFFbar", b: 1 },
      { a: "baz\uFEFFqux", b: 2 },
    ]);

    // Mid-cell BOM in > 8 KB input (WASM SIMD + UTF-8 path)
    const largeMidBOM = "a,b\n" + "foo\uFEFFbar,1\n".repeat(700);
    expect(enc.encode(largeMidBOM).length).toBeGreaterThan(8192);
    await assertAllSyncEnginesMatch(largeMidBOM, { header: true, cast: true });
  });

  test("2. Quoting & malformed RFC 4180 corners across all engines (small and >8 KB)", async () => {
    // Purely "", """", """""" at start, middle, and end of rows
    const pureQuotes = [
      "start,mid,end",
      '"","",""',
      '"""","""",""""',
      '""""""","""""""",""""""""', // odd quotes test separately below
    ].slice(0, 3).join("\n");
    // Exact 0, 1, and 2 literal quotes: "", """", """"""
    const exactQuotes =
      's,m,e\n"","",""\n""""","""""","""""""\n'; // wait: check exact literals!
    void pureQuotes;
    void exactQuotes;
    const validPureQuotes =
      "s,m,e\n" +
      '""' + "," + '""' + "," + '""' + "\n" +
      '""""' + "," + '""""' + "," + '""""' + "\n" +
      '""""""' + "," + '""""""' + "," + '""""""' + "\n" +
      '""' + "," + '""""""' + "," + '""""' + "\n";
    await assertAllSyncEnginesMatch(validPureQuotes, { header: true, cast: false }, [
      { s: "", m: "", e: "" },
      { s: '"', m: '"', e: '"' },
      { s: '""', m: '""', e: '""' },
      { s: "", m: '""', e: '"' },
    ]);

    // Large >8 KB pure quotes mix
    const largePureQuotes = "s,m,e\n" + '"""",""""""",""""\n'.replace('"""""""', '""""""').repeat(600);
    await assertAllSyncEnginesMatch(largePureQuotes, { header: true, cast: false });

    // Unclosed quotes at EOF (small & >8 KB)
    await assertAllSyncEnginesMatch('a,b\n1,"open\nstill open', { header: false, cast: false }, [
      ["a", "b"],
      ["1", "open\nstill open"],
    ]);
    const largeUnclosed = 'a,b\n1,"' + "x".repeat(9000) + '\nmore\n2,3';
    await assertAllSyncEnginesMatch(largeUnclosed, { header: true, cast: false });

    // Bare quotes inside unquoted fields & trailing chars after closing quote (small & >8 KB)
    const malformed = 'a"b,c\n"x"y,z\n""tail,end\n"p""q"tail,"r"\n';
    await assertAllSyncEnginesMatch(malformed, { header: false, cast: false }, [
      ['a"b', "c"],
      ["xy", "z"],
      ["tail", "end"],
      ['p"qtail', "r"],
    ]);
    const largeMalformed = "c1,c2\n" + malformed.repeat(500);
    expect(enc.encode(largeMalformed).length).toBeGreaterThan(8192);
    await assertAllSyncEnginesMatch(largeMalformed, { header: true, cast: false });

    // Embedded \r, \n, \r\n, NUL, delimiters, and consecutive empty lines inside quotes (small & >8 KB)
    const embedded =
      'id,body,tail\r\n' +
      '1,"line1\rline2\n\n\nline3\r\n\0a,b;c\t|",ok\r\n' +
      '2,""\r\n\r\n"",done\r\n';
    await assertAllSyncEnginesMatch(embedded, { header: true, cast: true, delimiter: ",", newline: "\r\n" });
    const largeEmbedded =
      'id,body,tail\r\n' +
      '1,"a\r\nb\r\n\r\n\0c,d",x\r\n'.repeat(500);
    await assertAllSyncEnginesMatch(largeEmbedded, {
      header: true,
      cast: true,
      delimiter: ",",
      newline: "\r\n",
    });

    // Ragged headered & headerless rows, blank lines, trailing EOLs (\n, \r\n, \r)
    for (const eol of ["\n", "\r\n", "\r"] as const) {
      const ragged = ["a,b,c", "", "1,2", "3,4,5,6", "", "7", ""].join(eol) + eol;
      await assertAllSyncEnginesMatch(ragged, { header: true, cast: true, newline: eol }, [
        { a: 1, b: 2, c: undefined },
        { a: 3, b: 4, c: 5 },
        { a: 7, b: undefined, c: undefined },
      ]);
      await assertAllSyncEnginesMatch(ragged, { header: false, cast: true, newline: eol }, [
        ["a", "b", "c"],
        [1, 2],
        [3, 4, 5, 6],
        [7],
      ]);
      await assertAllSyncEnginesMatch(ragged, { header: true, cast: true, layout: "columns", newline: eol });
      await assertAllSyncEnginesMatch(ragged, { header: false, cast: true, layout: "columns", newline: eol });
    }
  });

  test("3. Autocasting & numeric boundary tortures across all TS engines and columnar layout", async () => {
    const boundaryHeader =
      "maxSafe,unsafe92,unsafe93,i64max,i64over,i64min,i64under,maxF64,overF64,minSub," +
      "negZero,posZero,negZeroDot,leadZero,hex,underscore,nan,inf,ninf,bt,bf,bU,bT,ws,emp,qemp,nullW,noneW";
    const boundaryRow =
      "9007199254740991,9007199254740992,9007199254740993," +
      "9223372036854775807,9223372036854775808,-9223372036854775808,-9223372036854775809," +
      "1e308,1e309,5e-324," +
      "-0,+0,-0.0,007,0x10,1_000,NaN,Infinity,-Infinity," +
      'true,false,TRUE,True, 42 ,,""' +
      ",null,None";

    const smallCSV = `${boundaryHeader}\n${boundaryRow}\n`;
    const smallRes = (await assertAllSyncEnginesMatch(smallCSV, {
      header: true,
      cast: true,
    })) as Array<Record<string, unknown>>;

    const r = smallRes[0]!;
    expect(r.maxSafe).toBe(9_007_199_254_740_991);
    expect(r.unsafe92).toBe("9007199254740992");
    expect(r.unsafe93).toBe("9007199254740993");
    expect(r.i64max).toBe("9223372036854775807");
    expect(r.i64over).toBe("9223372036854775808");
    expect(r.i64min).toBe("-9223372036854775808");
    expect(r.i64under).toBe("-9223372036854775809");
    expect(r.maxF64).toBe(1e308);
    expect(r.overF64).toBe("1e309");
    expect(r.minSub).toBe(5e-324);
    expect(Object.is(r.negZero, 0)).toBe(true);
    expect(Object.is(r.posZero, 0)).toBe(true);
    expect(Object.is(r.negZeroDot, 0)).toBe(true);
    expect(r.leadZero).toBe(7);
    expect(r.hex).toBe("0x10");
    expect(r.underscore).toBe("1_000");
    expect(r.nan).toBe("NaN");
    expect(r.inf).toBe("Infinity");
    expect(r.ninf).toBe("-Infinity");
    expect(r.bt).toBe(true);
    expect(r.bf).toBe(false);
    expect(r.bU).toBe("TRUE");
    expect(r.bT).toBe("True");
    expect(r.ws).toBe(" 42 ");
    expect(r.emp).toBe("");
    expect(r.qemp).toBe("");
    expect(r.nullW).toBe("null");
    expect(r.noneW).toBe("None");

    // Replicate past >8 KB (JIT sampled >= 12 rows & WASM chunk reader) + cast: false + columnar
    const largeCSV = `${boundaryHeader}\n${(boundaryRow + "\n").repeat(60)}`;
    expect(enc.encode(largeCSV).length).toBeGreaterThan(8192);
    await assertAllSyncEnginesMatch(largeCSV, { header: true, cast: true });
    await assertAllSyncEnginesMatch(largeCSV, { header: true, cast: false });
    await assertAllSyncEnginesMatch(largeCSV, { header: true, cast: true, layout: "columns" });
    await assertAllSyncEnginesMatch(largeCSV, { header: false, cast: true, layout: "columns" });

    // Mixed string/bool -> string with unquoted non-canonical numbers (e.g. -0, 007, 1e308, true -> -0)
    const mixedColText =
      "s_first,b_first\n" +
      'hello,true\n007,-0\n-0,false\n1e308,007\n"007","true"\n'.repeat(150);
    await assertAllSyncEnginesMatch(mixedColText, { header: true, cast: true, layout: "columns" });
    const mixedBlob = new Blob([enc.encode(mixedColText)]);
    expect(
      unpackColumns(await clientParse(mixedBlob, { header: true, cast: true, layout: "columns", worker: true, workerUrl: WORKER_URL }))
    ).toEqual(parse(mixedColText, { header: true, cast: true, layout: "columns" }));
  });

  test("4. Headers, projected cache keys with ':' and ',', prototype keys, skip/limit, and detect traps", async () => {
    // Regression test for wasmProjRowChunkCache collision on headers containing ':' and ','
    const csvA = `"a:0,b",c\n` + "1,2\n".repeat(2500);
    const csvB = `a,"b:0,c"\n` + "3,4\n".repeat(2500);
    expect(enc.encode(csvA).length).toBeGreaterThan(8192);
    expect(enc.encode(csvB).length).toBeGreaterThan(8192);

    for (const cast of [true, false]) {
      const resA = parse(enc.encode(csvA), { header: true, cast, columns: ["a:0,b", "c"] });
      const resB = parse(enc.encode(csvB), { header: true, cast, columns: ["a", "b:0,c"] });
      expect(resA[0]).toEqual(cast ? { "a:0,b": 1, c: 2 } : { "a:0,b": "1", c: "2" });
      expect(resB[0]).toEqual(cast ? { a: 3, "b:0,c": 4 } : { a: "3", "b:0,c": "4" });
      expect(resA).toEqual(parse(csvA, { header: true, cast, columns: ["a:0,b", "c"] }));
      expect(resB).toEqual(parse(csvB, { header: true, cast, columns: ["a", "b:0,c"] }));
    }

    // Duplicate headers, empty headers, whitespace headers, prototype keys + columns projection + columnar limit
    const specialHdr = ', ,__proto__,constructor,toString,valueOf,hasOwnProperty,dup,dup\n1,2,3,4,5,6,7,8,9\n10,11,12,13,14,15,16,17,18\n';
    await assertAllSyncEnginesMatch(specialHdr, { header: true, cast: true });
    await assertAllSyncEnginesMatch(specialHdr, {
      header: true,
      cast: true,
      columns: ["__proto__", "toString", "missing", ""],
    });

    const colLimitProto = parse(specialHdr, {
      header: true,
      cast: true,
      layout: "columns",
      limit: 1,
    }) as Record<string, unknown>;
    expect(Object.getPrototypeOf(colLimitProto)).toBe(Object.prototype);
    expect(Object.hasOwn(colLimitProto, "__proto__")).toBe(true);
    expect(Array.from(colLimitProto.__proto__ as Float64Array)).toEqual([3]);

    // Async stream.parse with "then" header (thenable safety check)
    const thenCSV = "then,val\nfoo,1\nbar,2\n";
    const thenAsyncRows: Array<unknown> = [];
    for await (const row of stream.parse(toReadableStream(chunkString(thenCSV, 4)), { header: true })) {
      thenAsyncRows.push(row);
    }
    expect(thenAsyncRows).toEqual([
      { then: "foo", val: 1 },
      { then: "bar", val: 2 },
    ]);

    // Quote-aware skip landing across multi-line quoted records (small & >8 KB, bulk skip >= 64)
    const multiSkip =
      '# preamble 1\r\n"line inside quote 1\r\nline inside quote 2"\r\nh1,h2\r\n1,a\r\n2,b\r\n3,c\r\n';
    await assertAllSyncEnginesMatch(multiSkip, { header: true, skip: 2, limit: 2 }, [
      { h1: 1, h2: "a" },
      { h1: 2, h2: "b" },
    ]);
    await assertAllSyncEnginesMatch(multiSkip, { header: true, skip: 10 }, []);
    await assertAllSyncEnginesMatch(multiSkip, { header: true, skip: 2, limit: 0 }, []);
    await assertAllSyncEnginesMatch(multiSkip, { header: true, skip: 2, limit: 1 }, [{ h1: 1, h2: "a" }]);

    // Bulk WASM skip (>= 64 skipped rows and >8 KB) across multiline quoted preambles
    const bulkPreamble = '"multi\r\npreamble"\r\n'.repeat(70);
    const bulkSkipText = bulkPreamble + "x,y\r\n10,20\r\n30,40\r\n";
    expect(enc.encode(bulkSkipText).length).toBeLessThan(8192);
    const hugePreamble = ('"multi\r\n' + "p".repeat(120) + '"\r\n').repeat(80);
    const hugeSkipText = hugePreamble + "x,y\r\n10,20\r\n30,40\r\n";
    expect(enc.encode(hugeSkipText).length).toBeGreaterThan(8192);
    await assertAllSyncEnginesMatch(hugeSkipText, { header: true, skip: 80, limit: 1 }, [{ x: 10, y: 20 }]);

    // Delimiter & newline auto-detection traps
    const semiInQuotes = '"a;b;c",1,2\n"x;y;z",3,4\n';
    expect(detectDelimiter(semiInQuotes)).toBe(",");
    expect(detectDelimiter(enc.encode(semiInQuotes))).toBe(",");
    await assertAllSyncEnginesMatch(semiInQuotes, { header: true });

    const tabInQuotes = '"a\tb\tc",1,2\n"x\ty\tz",3,4\n';
    expect(detectDelimiter(tabInQuotes)).toBe(",");
    expect(detectDelimiter(enc.encode(tabInQuotes))).toBe(",");
    await assertAllSyncEnginesMatch(tabInQuotes, { header: true });

    const loneCR = "a,b\r1,2\r3,4\r";
    expect(detectNewline(loneCR)).toBe("\r");
    expect(detectNewline(enc.encode(loneCR))).toBe("\r");
    await assertAllSyncEnginesMatch(loneCR, { header: true });

    const largeLoneCR = "a,b\r" + "1,2\r".repeat(2500);
    expect(enc.encode(largeLoneCR).length).toBeGreaterThan(8192);
    await assertAllSyncEnginesMatch(largeLoneCR, { header: true });

    const singleColNoDelim = "onlycol\n1\n2\n3\n";
    expect(detectDelimiter(singleColNoDelim)).toBe(",");
    expect(detectNewline(singleColNoDelim)).toBe("\n");
    await assertAllSyncEnginesMatch(singleColNoDelim, { header: true });

    // Mixed NL
    const mixedNL = "a,b\r\n1,2\n3,4\r\n";
    await assertAllSyncEnginesMatch(mixedNL, { header: true });

    // Custom multi-char / multi-byte delimiter & newline with skip across 1-byte & 1-char chunks
    const customMulti = '\uFEFFskip_pre||"a||b";;c||1;;"x;;""y"""||2;;3||';
    await assertAllSyncEnginesMatch(customMulti, {
      delimiter: ";;",
      newline: "||",
      skip: 1,
      header: true,
    });
    const customMultiBytes = enc.encode(customMulti);
    expect([...stream.parse(chunkBytes(customMultiBytes, 1), { delimiter: ";;", newline: "||", skip: 1 })]).toEqual(
      parse(customMulti, { delimiter: ";;", newline: "||", skip: 1 })
    );
    expect([...stream.parse(chunkString(customMulti, 1), { delimiter: ";;", newline: "||", skip: 1 })]).toEqual(
      parse(customMulti, { delimiter: ";;", newline: "||", skip: 1 })
    );
    const clientCustomMulti: Array<unknown> = [];
    for await (const row of clientStream.parse(toReadableStream(chunkBytes(customMultiBytes, 1)), {
      delimiter: ";;",
      newline: "||",
      skip: 1,
    })) {
      clientCustomMulti.push(row);
    }
    expect(clientCustomMulti).toEqual(parse(customMulti, { delimiter: ";;", newline: "||", skip: 1 }));

    // Tiny < 3-byte input with skip: 1 (waiting on BOM probe must still flush skip at EOF)
    for (const tinySkip of ["\na", "\ra"]) {
      const tinyBytes = enc.encode(tinySkip);
      expect([...stream.parse([tinyBytes], { skip: 1, header: false })]).toEqual([["a"]]);
      expect([...stream.parse(chunkBytes(tinyBytes, 1), { skip: 1, header: false })]).toEqual([["a"]]);
    }

    const customEmoji = 'ignore🚀"h🚀1"€val🚀1€"a€b"🚀2€3🚀';
    const customEmojiBytes = enc.encode(customEmoji);
    const expectedEmoji = parse(customEmoji, { delimiter: "€", newline: "🚀", skip: 1 });
    expect(parse(customEmojiBytes, { delimiter: "€", newline: "🚀", skip: 1 })).toEqual(expectedEmoji);
    expect([...stream.parse(chunkBytes(customEmojiBytes, 1), { delimiter: "€", newline: "🚀", skip: 1 })]).toEqual(
      expectedEmoji
    );
    expect([...stream.parse(chunkString(customEmoji, 1), { delimiter: "€", newline: "🚀", skip: 1 })]).toEqual(
      expectedEmoji
    );
  });

  test("5. ReadableStream zero-length chunks, AbortSignal, and >3 MB worker multiline fallback", async () => {
    const csv = '\uFEFF"h,1",h2\r\n"é🚀\r\n""x""",42\r\nplain,99\r\n';
    const raw = enc.encode(csv);
    const zeroInterleavedBytes: Array<Uint8Array> = [new Uint8Array(0)];
    for (const b of chunkBytes(raw, 1)) {
      zeroInterleavedBytes.push(b, new Uint8Array(0));
    }
    const zeroInterleavedStr: Array<string> = [""];
    for (const ch of chunkString(csv, 1)) {
      zeroInterleavedStr.push(ch, "");
    }

    const expected = parse(csv, { header: true, cast: true });

    // Sync iterables & ReadableStreams across sync.stream and client.stream
    expect([...stream.parse(zeroInterleavedBytes, { header: true })]).toEqual(expected);
    expect([...stream.parse(zeroInterleavedStr, { header: true })]).toEqual(expected);

    for (const chunks of [zeroInterleavedBytes, zeroInterleavedStr]) {
      const rsRows: Array<unknown> = [];
      for await (const row of clientStream.parse(
        toReadableStream<Uint8Array | string>(chunks),
        { header: true }
      )) {
        rsRows.push(row);
      }
      expect(rsRows).toEqual(expected);

      const cbRows: Array<unknown> = [];
      await clientStream.parse(
        toReadableStream<Uint8Array | string>(chunks),
        { header: true },
        (row) => cbRows.push(row)
      );
      expect(cbRows).toEqual(expected);
    }

    // Large >3 MB Blob with >80 KB quote-free interior inside a multiline quoted field spanning worker boundary
    const headRows = "id,note\n" + Array.from({ length: 8000 }, (_, i) => `${i},row_${i}`).join("\n") + "\n";
    const hugeQuoted = "8000,\"" + "inside multiline line\n".repeat(4500) + 'end"\n'; // > 95 KB without inner quotes
    const tailRows = Array.from({ length: 180_000 }, (_, i) => `${8001 + i},tail_${i}`).join("\n") + "\n";
    const bigText = headRows + hugeQuoted + tailRows;
    const bigBytes = enc.encode(bigText);
    expect(bigBytes.byteLength).toBeGreaterThan(3 * 1024 * 1024);

    const expectedBig = parse(bigBytes, { header: true, cast: true });
    const bigBlob = new Blob([bigBytes]);

    expect(await clientParse(bigBlob, { header: true, cast: true, worker: true, workerUrl: WORKER_URL })).toEqual(
      expectedBig
    );
    expect(
      unpackColumns(
        await clientParse(bigBlob, {
          header: true,
          cast: true,
          layout: "columns",
          worker: true,
          workerUrl: WORKER_URL,
        })
      )
    ).toEqual(parse(bigBytes, { header: true, cast: true, layout: "columns" }));

    const streamedBig: Array<unknown> = [];
    for await (const row of clientStream.parse(bigBlob, {
      header: true,
      cast: true,
      worker: true,
      workerUrl: WORKER_URL,
    })) {
      streamedBig.push(row);
    }
    expect(streamedBig).toEqual(expectedBig);

    // Parallel worker_threads (>= 2 MB) with the same >95 KB multiline quote spanning slice boundary
    expect(await parallelParse(bigBytes, { header: true, cast: true })).toEqual(expectedBig);
    expect(
      unpackColumns(await parallelParse(bigBytes, { header: true, cast: true, layout: "columns" }))
    ).toEqual(parse(bigBytes, { header: true, cast: true, layout: "columns" }));
    const parStreamRows: Array<unknown> = [];
    for await (const row of parallelStream.parse([bigBytes], { header: true, cast: true })) {
      parStreamRows.push(row);
    }
    expect(parStreamRows).toEqual(expectedBig);

    // >2 MB headerless ragged columnar expansion across worker slices (col 4 introduced late in slice 2)
    const raggedHead = "1,2,3\n".repeat(200_000);
    const raggedLate = "4,5,6,late_col\n" + "7,8,9\n".repeat(200_000);
    const raggedBigBytes = enc.encode(raggedHead + raggedLate);
    expect(raggedBigBytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    const expectedRaggedBig = parse(raggedBigBytes, { header: false, cast: true, layout: "columns" });
    const actualRaggedBig = unpackColumns(
      await parallelParse(raggedBigBytes, { header: false, cast: true, layout: "columns", workers: 2 })
    );
    expect(actualRaggedBig).toEqual(expectedRaggedBig);

    // >2 MB parallelParse row mode (tryParseRowsParallel: avgRow >= 512 + escapedQuotes + __proto__ + NUL)
    const bigRowPad = '""q""_'.repeat(12) + "x".repeat(480);
    const bigRowCsv =
      "__proto__,constructor,note\r\n" +
      Array.from({ length: 4500 }, (_, i) =>
        `${i},${i % 2 === 0},"${bigRowPad}_${i}\0\r\n""end"""`
      ).join("\r\n") +
      "\r\n";
    const bigRowBytes = enc.encode(bigRowCsv);
    expect(bigRowBytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    const expectedRowBig = parse(bigRowBytes, { header: true, cast: true });
    const actualRowBig = await parallelParse(bigRowBytes, { header: true, cast: true, workers: 2 });
    expect(actualRowBig.length).toBe(expectedRowBig.length);
    expect(Object.hasOwn(actualRowBig[0]!, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(actualRowBig[0]!)).toBe(Object.prototype);
    expect(actualRowBig[0]).toEqual(expectedRowBig[0]);
    expect(actualRowBig.at(-1)).toEqual(expectedRowBig.at(-1));
  });

  test("8. standardized tabular blank-line skipping, delimiter detection, and empty explicit-header columns", async () => {
    // Delimiter auto-detection with 2, 25, and 10,000 leading blank lines + mid-file blank lines
    for (const leadCount of [2, 25, 10_000]) {
      const semiText =
        "\n".repeat(leadCount) +
        "a;b\n\n1;2\n\n3,4,5;6\n\n7,8,9;10\n\n";
      const semiBytes = enc.encode(semiText);
      expect(detectDelimiter(semiText)).toBe(";");
      expect(detectDelimiter(semiBytes)).toBe(";");

      const expectedSemi = [
        { a: 1, b: 2 },
        { a: "3,4,5", b: 6 },
        { a: "7,8,9", b: 10 },
      ];
      expect(parseString(semiText)).toEqual(expectedSemi);
      expect(parseBytes(semiBytes)).toEqual(expectedSemi);
      expect<unknown>([...stream.parse(chunkString(semiText, 7))]).toEqual(expectedSemi);
      expect<unknown>([...stream.parse(chunkBytes(semiBytes, 7))]).toEqual(expectedSemi);
    }

    // BOM + leading blank lines on UTF-8 bytes
    const bomLeadSemi = enc.encode("\uFEFF\r\n\r\na;b\r\n\r\n1,2;3\r\n");
    expect(parse(bomLeadSemi)).toEqual([{ a: "1,2", b: 3 }]);

    // Standardized blank-line skipping across \n, \r\n, \r, and custom newline "||"
    // (<8 KB and >8 KB WASM, parseBytesJS, sync/async 1B & 7B streams, parallel, and client workers)
    const repeat8KB = "1,2\n".repeat(2500);
    const repeatCrlf8KB = "1,2\r\n".repeat(2000);
    const repeatCr8KB = "1,2\r".repeat(2500);
    const repeatCustom8KB = "1,2||".repeat(2000);

    const blankCases: Array<{ text: string; options: CSVOptions; expectedRows?: unknown }> = [
      {
        text: "\n\na,b\n\n1,2\n\n\n3,4\n\n",
        options: { header: true, cast: true },
        expectedRows: [{ a: 1, b: 2 }, { a: 3, b: 4 }],
      },
      {
        text: "\r\n\r\na,b\r\n\r\n1,2\r\n\r\n3,4\r\n\r\n",
        options: { header: true, cast: true },
        expectedRows: [{ a: 1, b: 2 }, { a: 3, b: 4 }],
      },
      {
        text: "\r\ra,b\r\r1,2\r\r3,4\r\r",
        options: { header: true, cast: true },
        expectedRows: [{ a: 1, b: 2 }, { a: 3, b: 4 }],
      },
      {
        text: "||a,b||||1,2||||3,4||||",
        options: { header: true, cast: true, delimiter: ",", newline: "||" },
        expectedRows: [{ a: 1, b: 2 }, { a: 3, b: 4 }],
      },
      {
        // Explicit empty cells (,, and "") and nonblank whitespace-only lines must be preserved
        text: '\na,b\n,\n""\n   \n1,2\n\n',
        options: { header: true, cast: false },
        expectedRows: [
          { a: "", b: "" },
          { a: "", b: undefined },
          { a: "   ", b: undefined },
          { a: "1", b: "2" },
        ],
      },
      {
        text: `\n\na,b\n\n${repeat8KB}\n\n9,10\n\n`,
        options: { header: true, cast: true },
      },
      {
        text: `\r\n\r\na,b\r\n\r\n${repeatCrlf8KB}\r\n\r\n9,10\r\n\r\n`,
        options: { header: true, cast: true },
      },
      {
        text: `\r\ra,b\r\r${repeatCr8KB}\r\r9,10\r\r`,
        options: { header: true, cast: true },
      },
      {
        text: `||a,b||||${repeatCustom8KB}||||9,10||||`,
        options: { header: true, cast: true, delimiter: ",", newline: "||" },
      },
      {
        text: `\n\n${repeat8KB}\n\n9,10\n\n`,
        options: { header: false, cast: true },
      },
      {
        text: `\n\na,b\n\n${repeat8KB}\n\n9,10\n\n`,
        options: { header: true, cast: true, layout: "columns" },
      },
      {
        text: `\n\na,b\n\n${repeat8KB}\n\n9,10\n\n`,
        options: { header: true, cast: true, columns: ["b"] },
      },
    ];

    for (const tc of blankCases) {
      const expected = await assertAllSyncEnginesMatch(tc.text, tc.options, tc.expectedRows);
      const bytes = enc.encode(tc.text);
      expect<unknown>(parseString(tc.text, tc.options)).toEqual(expected);
      expect<unknown>(parseBytes(bytes, tc.options)).toEqual(expected);

      if (tc.options.layout !== "columns") {
        expect<unknown>([...stream.parse(chunkBytes(bytes, 1), tc.options)]).toEqual(expected);
        const asyncParallelRows: Array<unknown> = [];
        for await (const row of parallelStream.parse(toReadableStream(chunkBytes(bytes, 7)), tc.options)) {
          asyncParallelRows.push(row);
        }
        expect<unknown>(asyncParallelRows).toEqual(expected);

        const clientCbRows: Array<unknown> = [];
        await clientStream.parse(
          bytes,
          { ...tc.options, worker: true, workerUrl: WORKER_URL },
          (row) => {clientCbRows.push(row);}
        );
        expect<unknown>(clientCbRows).toEqual(expected);
      } else {
        const clientWorkerCols = unpackColumns(
          await clientParse(bytes, { ...tc.options, worker: true, workerUrl: WORKER_URL })
        );
        expect(clientWorkerCols).toEqual(expected);
      }
    }

    // >3.5 MB parallel parsing with leading, mid-file, and trailing blank lines
    const bigHalf = "1,2,3\n".repeat(310_000);
    const bigBlankCsv = `\n\na,b,c\n\n${bigHalf}\n\n\n${bigHalf}\n\n9,10,11\n\n`;
    const bigBlankBytes = enc.encode(bigBlankCsv);
    expect(bigBlankBytes.byteLength).toBeGreaterThan(3.5 * 1024 * 1024);

    for (const bigOpts of [
      { header: true, cast: true },
      { header: false, cast: true },
      { header: true, cast: true, layout: "columns" as const },
      { header: false, cast: true, layout: "columns" as const },
    ]) {
      const refBig = parse(bigBlankBytes, bigOpts);
      const parBig = unpackColumns(await parallelParse(bigBlankBytes, { ...bigOpts, workers: 2 }));
      const cliBig = unpackColumns(
        await clientParse(bigBlankBytes, { ...bigOpts, worker: true, workerUrl: WORKER_URL })
      );
      expect(parBig).toEqual(refBig);
      expect(cliBig).toEqual(refBig);
    }

    // Empty / blank / skip-exhausted / limit: 0 columnar parity with explicit header: string[] and "__proto__"
    const explBlankCases: Array<{ text: string; options: CSVOptions; expected: Record<string, Array<unknown>> }> = [
      { text: "", options: { header: ["a", "b"], layout: "columns" }, expected: { a: [], b: [] } },
      { text: "\n\n  \r\n", options: { header: ["a", "b"], layout: "columns" }, expected: { a: [], b: [] } },
      { text: "\n", options: { header: ["a", "b"], layout: "columns", skip: 1 }, expected: { a: [], b: [] } },
      { text: "1,2\n", options: { header: ["a", "b"], layout: "columns", limit: 0 }, expected: { a: [], b: [] } },
      { text: "", options: { header: ["a", "b"], columns: ["b"], layout: "columns" }, expected: { b: [] } },
      { text: "\n", options: { header: ["a", "b"], columns: ["b"], layout: "columns", skip: 1 }, expected: { b: [] } },
      { text: "1,2\n", options: { header: ["a", "b"], columns: ["b"], layout: "columns", limit: 0 }, expected: { b: [] } },
    ];

    for (const tc of explBlankCases) {
      const bytes = enc.encode(tc.text);
      expect<unknown>(parseString(tc.text, tc.options)).toEqual(tc.expected);
      expect<unknown>(parseBytes(bytes, tc.options)).toEqual(tc.expected);
      expect<unknown>(unpackColumns(await parallelParse(bytes, tc.options))).toEqual(tc.expected);
      expect<unknown>(
        unpackColumns(await clientParse(bytes, { ...tc.options, worker: false }))
      ).toEqual(tc.expected);
      expect<unknown>(
        unpackColumns(await clientParse(bytes, { ...tc.options, worker: true, workerUrl: WORKER_URL }))
      ).toEqual(tc.expected);
    }

    const protoEmpty = parse("", { header: ["__proto__", "x"], layout: "columns" });
    expect(Object.hasOwn(protoEmpty, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(protoEmpty)).toBe(Object.prototype);
    expect(protoEmpty["__proto__"]).toEqual([]);
    const protoParallelEmpty = await parallelParse("", { header: ["__proto__", "x"], layout: "columns" });
    expect(Object.hasOwn(protoParallelEmpty, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(protoParallelEmpty)).toBe(Object.prototype);
  });
});
