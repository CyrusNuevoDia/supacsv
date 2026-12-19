import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { CSVOptions } from "../src/sync";
import { bytes, detectDelimiter, detectNewline, parse, stream, stringify } from "../src/sync";

const encoder = new TextEncoder();
const raw = { header: false, cast: false, delimiter: ",", newline: "\n" } as const;

function inputs(text: string) {
  return [text, encoder.encode(text), Buffer.from(text)];
}

function excluded(): never {
  throw new Error("cast on a discarded cell");
}

describe("whole input and streaming CSV readers", () => {
  test("a nested parse cannot replace numeric values in the outer callback", () => {
    const outer = encoder.encode("1,2\n".repeat(2300));
    const inner = encoder.encode("8,9\n".repeat(2300));
    const rows: Array<Array<number>> = [];
    stream.parse<Array<number>>(outer, { header: false }, (row, index) => {
      if (index === 0) {
        expect(parse(inner, { header: false }).at(-1)).toEqual([8, 9]);
      }
      rows.push(row);
    });
    expect(rows).toHaveLength(2300);
    expect(rows.find(([a, b]) => a !== 1 || b !== 2)).toBeUndefined();
  });

  test("custom record separators do not count toward delimiter scores", () => {
    for (const input of inputs("a,b||c,d||")) {
      expect(detectDelimiter(input, "||")).toBe(",");
      expect(parse(input, { header: false, newline: "||" })).toEqual([["a", "b"], ["c", "d"]]);
    }
  });

  test("a quote inside an unquoted field does not hide separators", () => {
    for (const input of inputs('a"b|c\nd|e')) {
      expect(detectNewline(input)).toBe("\n");
      expect(detectDelimiter(input)).toBe("|");
      expect(parse(input, { header: false })).toEqual([['a"b', "c"], ["d", "e"]]);
    }
  });

  test("skip distinguishes literal quotes from multiline fields", () => {
    for (const newline of ["\n", "||"]) {
      const opts = { ...raw, newline, skip: 1 };
      for (const prefix of ['x"', 'x,"a' + newline + 'b"']) {
        for (const input of inputs(prefix + newline + "next")) {
          expect(parse(input, opts)).toEqual([["next"]]);
          expect([...stream.parse([input.slice(0, -5), input.slice(-5)], opts)]).toEqual([["next"]]);
        }
      }
    }
  });

  test("bulk skip ignores a literal quote even across a chunk boundary", () => {
    const prefix = ("x".repeat(130) + "\n").repeat(63) + 'x"\n';
    const options = { ...raw, skip: 64 };
    for (const input of inputs(prefix + "next")) {
      expect(parse(input, options)).toEqual([["next"]]);
      expect([...stream.parse([input.slice(0, -6), input.slice(-6)], options)]).toEqual([["next"]]);
    }
  });

  test("a tab-only TSV record contains two empty fields", () => {
    for (const input of inputs("\t")) {
      for (const limit of [undefined, 1]) {
        const opts = { ...raw, delimiter: "\t", limit };
        expect(parse(input, opts)).toEqual([["", ""]]);
        expect([...stream.parse([input], opts)]).toEqual([["", ""]]);
      }
    }
  });

  for (const [name, text, opts, expected] of [
    ["repeated file marker", "\uFEFF\uFEFFx", raw, [["\uFEFFx"]]],
    ["decoded stream", "\uFEFF\uFEFFx", { ...raw, delimiter: "::" }, [["\uFEFFx"]]],
    ["after skip", "x\n\uFEFFz", { ...raw, skip: 1 }, [["\uFEFFz"]]],
    ["before quoted skip", '\uFEFF"a\nb"\n\uFEFFx', { ...raw, skip: 1 }, [["\uFEFFx"]]],
    ["dialect detection", '\uFEFF\uFEFF"a;b', { header: false }, [['\uFEFF"a', "b"]]],
    ["after header", "a\n\uFEFFb", { ...raw, header: true }, [{ a: "\uFEFFb" }]],
    ["second field", "a,\uFEFFz\n", raw, [["a", "\uFEFFz"]]],
  ] satisfies Array<[string, string, CSVOptions, Array<unknown>]>) {
    test(`only one BOM at file offset zero is stripped (${name})`, () => {
      for (const input of inputs(text)) {
        for (const limit of [undefined, 1]) {
          const options = { ...opts, limit };
          expect(parse<unknown>(input, options)).toEqual(expected);
          for (let i = 0; i <= input.length; i++) {
            expect([...stream.parse<unknown>([input.slice(0, i), input.slice(i)], options)]).toEqual(expected);
          }
        }
      }
    });
  }

  test("large byte fields preserve a leading U+FEFF with and without a limit", () => {
    for (const size of [8191, 8192, 262_151]) {
      const first = "x".repeat(size - 6);
      for (const input of inputs(first + ",\uFEFFz\n")) {
        for (const limit of [undefined, 1]) {
          expect(parse(input, { ...raw, limit })[0]?.[1]).toBe("\uFEFFz");
        }
      }
    }
  });

  for (const [name, input, delimiter, count] of [
    ["synthetic final cell", 'x,y\n"1",', ",", 1],
    ["scalar bytes", encoder.encode("x||y\n" + "1||2\n".repeat(3000)), "||", 3000],
    ["unterminated SIMD row", encoder.encode("x,y\n" + "1,2\n".repeat(3000) + "3,4"), ",", 3001],
  ] as const) {
    test(`projection skips excluded casts (${name})`, () => {
      const rows = parse(input, { columns: ["x"], delimiter, cast: [String, excluded] });
      expect(rows).toHaveLength(count);
      expect(rows[0]).toEqual({ x: "1" });
    });
  }

  test("excess fields beyond the header are never cast", () => {
    for (const input of inputs('a\nx,y\n"z"')) {
      for (const limit of [undefined, 3]) {
        const opts = { ...raw, header: true, cast: [String, excluded], limit };
        expect(parse(input, opts)).toEqual([{ a: "x" }, { a: "z" }]);
        expect([...stream.parse([input], opts)]).toEqual([{ a: "x" }, { a: "z" }]);
      }
    }
  });
});

describe("stream boundaries and source lifetime", () => {
  test("premature Node close rejects without committing an unfinished record", async () => {
    const source = new Readable({ read() {} });
    const rows: Array<unknown> = [];
    const done = stream.parse(source, { ...raw, header: true }, row => rows.push(row));
    const received = once(source, "data");
    source.push('a,b\nx,"partial');
    await received;
    source.destroy();
    await expect(done).rejects.toThrow("Premature close");
    expect(rows).toEqual([]);
  });

  test("skip owns partial separators when the producer reuses a Buffer", () => {
    function* chunks() {
      const buffer = Buffer.alloc(4);
      for (const piece of ["xxx<", ">a<>", "1"]) {
        buffer.write(piece);
        yield buffer.subarray(0, piece.length);
      }
    }
    expect([...stream.parse(chunks(), { ...raw, newline: "<>", skip: 1 })]).toEqual([["a"], ["1"]]);
  });

  test("a partial first nonblank row is insufficient for dialect detection", () => {
    for (const input of inputs("\n".repeat(4095) + "a;b\n1;2")) {
      expect([...stream.parse([input.slice(0, 4096), input.slice(4096)])]).toEqual([{ a: 1, b: 2 }]);
    }
  });

  test("a delimiter takes precedence over a shorter newline at any split", () => {
    const options = { ...raw, delimiter: "||", newline: "|" };
    for (const input of inputs("a||b|c||d|")) {
      for (let i = 0; i <= input.length; i++) {
        expect([...stream.parse([input.slice(0, i), input.slice(i)], options)]).toEqual([
          ["a", "b"], ["c", "d"],
        ]);
      }
    }
  });

  test("return before the first pull never acquires a source", async () => {
    let acquired = 0;
    async function* chunks() { yield "a"; }
    const sync = {
      [Symbol.iterator]() {
        acquired++;
        return ["a"].values();
      },
    };
    const asyncSource = {
      [Symbol.asyncIterator]() {
        acquired++;
        return chunks();
      },
    };
    stream.parse(sync).return?.();
    await stream.parse(asyncSource).return?.();
    expect(acquired).toBe(0);
  });

  test("callback failure wins over cleanup failure, while limit cleanup failures propagate", async () => {
    const primary = new Error("callback");
    const cleanup = new Error("cleanup");
    function source(): Iterable<string> {
      return {
        [Symbol.iterator]() {
          const chunks = ["a\nb\n"].values();
          return {
            next: () => chunks.next(),
            return(): never { throw cleanup; },
          };
        },
      };
    }
    async function* asyncSource() { yield* source(); }
    const fail = () => { throw primary; };
    const limited = { ...raw, limit: 1 };
    const noop = () => {};
    for (const [run, error] of [
      [() => stream.parse(source(), raw, fail), primary],
      [() => stream.parse(asyncSource(), raw, fail), primary],
      [() => stream.parse(source(), limited, noop), cleanup],
      [() => stream.parse(asyncSource(), limited, noop), cleanup],
    ] as const) {
      await expect(Promise.resolve().then(run)).rejects.toBe(error);
    }
  });

  test("iterators deliver complete rows before a later cast error in the same chunk", async () => {
    const error = new Error("bad");
    function cast(value: string) {
      if (value === "bad") {throw error;}
      return value;
    }
    const options = { ...raw, cast: [cast] };
    const chunk = "ok\nbad\n";
    async function* source() { yield chunk; }
    for (const rows of [stream.parse([chunk], options), stream.parse(source(), options)]) {
      expect((await rows.next()).value).toEqual(["ok"]);
      await expect(Promise.resolve().then(() => rows.next())).rejects.toBe(error);
    }
  });
});

describe("whole input and streaming CSV writers", () => {
  for (const [separator, value] of [["1", 12], ["r", true], [".", 1.5], ["-", -3]] as const) {
    test(`primitive values containing ${separator} stay in one cell`, () => {
      const rows = [[value, 3], [2, 4]];
      const options = separator === "." ? { newline: separator } : { delimiter: separator };
      const expected = [[String(value), "3"], ["2", "4"]];
      for (const csv of [stringify(rows, options), bytes(rows, options)]) {
        expect(parse(csv, { ...raw, ...options })).toEqual(expected);
      }
    });
  }

  test("projecting a shorter column preserves trailing empty records", () => {
    const columns = { a: [1], b: [1, 2] };
    const options = { header: ["a"] };
    const expected = '"a"\r\n1\r\n';
    expect(stringify(columns, options)).toBe(expected);
    expect(bytes(columns, options)).toEqual(encoder.encode(expected));
    expect([...stream.stringify(columns, options)].join("")).toBe(expected);
  });

  test("missing own cells never serialize Object.prototype properties", () => {
    const rows: Array<Record<string, unknown>> = [{ constructor: "a", toString: "b", q: 1 }, { q: 2 }];
    const expected = '"constructor","toString","q"\r\n"a","b",1\r\n,,2';
    expect(stringify(rows)).toBe(expected);
    expect(bytes(rows)).toEqual(encoder.encode(expected));
    const missing = (value: unknown) => value === undefined ? "missing" : String(value);
    expect(stringify(rows, { cast: [missing, missing] })).toBe(
      '"constructor","toString","q"\r\na,b,1\r\nmissing,missing,2'
    );
  });

  test("callable objects can implement either iterable protocol", async () => {
    const producer = Object.assign(() => {}, {
      *[Symbol.iterator]() { yield ["a"]; },
    });
    const asyncProducer = Object.assign(() => {}, {
      async *[Symbol.asyncIterator]() { yield ["a"]; },
    });
    expect([...stream.stringify(producer)]).toEqual(['"a"']);
    expect([...stream.bytes(producer)]).toEqual([encoder.encode('"a"')]);
    const text = [];
    const binary = [];
    for await (const chunk of stream.stringify(asyncProducer)) {text.push(chunk);}
    for await (const chunk of stream.bytes(asyncProducer)) {binary.push(chunk);}
    expect(text).toEqual(['"a"']);
    expect(binary).toEqual([encoder.encode('"a"')]);
  });

  test("a high surrogate at row 512 pairs with the next page's leading low surrogate", () => {
    const rows = Array.from({ length: 513 }, (_, i) => [i === 511 ? "\uD800" : "a"]);
    const options = { newline: "\uDC00", cast: [(value: unknown) => value] };
    const expected = encoder.encode("a\uDC00".repeat(511) + "\u{10000}a");
    expect(bytes(rows, options)).toEqual(expected);
  });
});
