import { expect, test } from "bun:test";
import { parse } from "../src/parse/index";
import { encodeBytes, stringify } from "../src/stringify";

test("wide objects keep CSV escaping and property access order across blocks", () => {
  const keys = Array.from({ length: 120 }, (_, i) => `sensor_${i}`);
  const values = Array.from({ length: 75 }, (_, row) =>
    keys.map((_, col) => [row + col / 10, false, 'quoted "水"\r\n', null, ""][(row + col) % 5])
  );
  const reads: Array<number> = [];
  const rows = values.map((cells, row) => {
    const obj = Object.fromEntries(keys.map((key, col) => [key, cells[col]]));
    for (const col of [0, 119]) {
      Object.defineProperty(obj, keys[col]!, {
        enumerable: true,
        get() {
          reads.push(120 * row + col);
          return cells[col];
        },
      });
    }
    return obj;
  });
  const options = { header: keys, delimiter: "||", newline: "\r\n" };
  expect(stringify(rows, options)).toBe(stringify(values, options));
  expect(reads).toEqual(rows.flatMap((_, row) => [120 * row, 120 * row + 119]));
});

test("sampled high-precision numeric tables retain later string values", () => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    position: i / 1e7 as number | string,
    gain: i % 2 ? 1.25 : -0,
  }));
  rows[2051]!.position = 'sensor "offline"';
  const options = { header: ["position", "gain"], newline: "\n" };
  expect(stringify(rows, options)).toBe(stringify(rows.map(row => [row.position, row.gain]), options));
});

test("long quoted strings (ASCII, UTF-8/emoji, unpaired surrogates) encode accurately", () => {
  const asciiLong = 'seg,"quoted ""val""",\nline\r\n'.repeat(20);
  const utf8Long = '東京"引用"🚀🔥,"a""b"\n'.repeat(25);
  const loneSurrogate = 'lead"\uD800"mid"quote"'.repeat(20);
  const rows = [
    { id: 1, text: asciiLong },
    { id: 2, text: utf8Long },
    { id: 3, text: loneSurrogate },
  ];
  const opts = { header: true, newline: "\n" } as const;
  const csv = stringify(rows, opts);
  expect(csv).toBe(
    `"id","text"\n1,"${asciiLong.replaceAll('"', '""')}"\n2,"${utf8Long.replaceAll('"', '""')}"\n3,"${loneSurrogate.replaceAll('"', '""')}"`
  );
  const u8 = encodeBytes(rows.slice(0, 2), opts);
  expect(new TextDecoder().decode(u8)).toBe(stringify(rows.slice(0, 2), opts));
});

test("300-column wide objects match array encoding for stringify and bytes", () => {
  const keys = Array.from({ length: 300 }, (_, i) => `col_${i}`);
  const values = Array.from({ length: 12 }, (_, r) =>
    keys.map((_, c) => (c % 3 === 0 ? r * 300 + c : c % 3 === 1 ? `v_${r}_${c}` : `q,"${r}"`))
  );
  const rows = values.map((cells) => Object.fromEntries(keys.map((k, c) => [k, cells[c]])));
  const opts = { header: keys, newline: "\n" } as const;
  const expected = stringify(values, opts);
  expect(stringify(rows, opts)).toBe(expected);
  expect(new TextDecoder().decode(encodeBytes(rows, opts))).toBe(expected);
});

test("500-column sparse CSV parses with plain Object.prototype rows", () => {
  const cols = 500;
  const header = Array.from({ length: cols }, (_, c) => `c${c}`).join(",");
  const row0 = Array.from({ length: cols }, (_, c) => (c % 50 === 0 ? String(c) : c % 50 === 1 ? `s_${c}` : "")).join(",");
  const csv = `${header}\n${row0}\n`;
  const raw = parse<Record<string, unknown>>(new TextEncoder().encode(csv), { cast: false });
  const cast = parse<Record<string, unknown>>(new TextEncoder().encode(csv), { cast: true });
  expect(raw.length).toBe(1);
  expect(Object.getPrototypeOf(raw[0])).toBe(Object.prototype);
  expect(raw[0]!.c0).toBe("0");
  expect(raw[0]!.c1).toBe("s_1");
  expect(raw[0]!.c2).toBe("");
  expect(raw[0]!.c450).toBe("450");
  expect(Object.getPrototypeOf(cast[0])).toBe(Object.prototype);
  expect(cast[0]!.c0).toBe(0);
  expect(cast[0]!.c1).toBe("s_1");
  expect(cast[0]!.c2).toBe("");
  expect(cast[0]!.c450).toBe(450);
});
