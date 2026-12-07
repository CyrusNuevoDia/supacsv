import { expect, test } from "bun:test";
import { parse } from "../src/index";

test("byte autocast rounds decimal exponents once and keeps unsafe integer IDs", () => {
  const numeric = [
    "-1.23e-7", "+.125E+2", "1.e-20", ".0000000000000000000001",
    "9007199254740991e-22", "9007199254740991e22", "9007199254740991",
    "-9007199254740991", "+00000009007199254740991", "9007199254740993.0",
    "1.234567890123456789e-12", "1e-23", "5e-324", "-1e-500", "-0e999",
  ];
  const text = ["9007199254740992", "-9007199254740993", "+9999999999999999999",
    "1e309", "1e", "1e+", "-.e1", "1.e2.2", "1e2e3", "1e0x10"];
  const fields = [...numeric, ...text];
  const expected = [...numeric.map(token => Number(token) || 0), ...text];
  // Cross the WASM threshold and the column-kind sampling window.
  const csv = "value\n" + (fields.join("\n") + "\n").repeat(64);
  const rows = parse<{ value: number | string }>(new TextEncoder().encode(csv));
  expect(rows.slice(-fields.length).map(row => row.value)).toEqual(expected);
});

test("leading plus fast path and non-numeric suffix rejection match between string and bytes", () => {
  const numeric = ["+0", "+1", "+42", "+123456789", "+1.5", "+0.00025", "+123.", "+.5", "-0", "-42.25"];
  const text = ["+", "-", ".", "+.", "-.", "++1", "+-1", "123abc", "2024-01-01T12:00:00Z", "99.5%", "42ms", "1.5 ", " 1.5"];
  const fields = [...numeric, ...text];
  const expected = [...numeric.map(t => Number(t) || 0), ...text];
  const csv = "v\n" + (fields.join("\n") + "\n").repeat(64);
  const fromStr = parse<{ v: number | string }>(csv);
  const fromBytes = parse<{ v: number | string }>(new TextEncoder().encode(csv));
  expect(fromStr.slice(-fields.length).map(r => r.v)).toEqual(expected);
  expect(fromBytes.slice(-fields.length).map(r => r.v)).toEqual(expected);
});
