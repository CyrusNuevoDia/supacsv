import { describe, expect, test } from "bun:test";
import { parse as syncParse } from "../src/parse/index";
import {
  WebGPUParseError,
  disposeGPU,
  isWebGPUAvailable,
  parseColumns,
  scanRows,
} from "../src/webgpu/index";
import { POW5_MAX_Q, POW5_MIN_Q, POW5_TABLE_LEN, getPow5Table } from "../src/webgpu/pow5-table";

describe("supacsv/webgpu", () => {
  test("getPow5Table produces normalized 128-bit entries across [-342, 308]", () => {
    const table = getPow5Table();
    expect(table.length).toBe(POW5_TABLE_LEN * 4);
    expect(POW5_MIN_Q).toBe(-342);
    expect(POW5_MAX_Q).toBe(308);

    // Every entry must be normalized so bit 127 (MSB of word 0) is 1
    for (let i = 0; i < POW5_TABLE_LEN; i++) {
      expect((table[i * 4]! >>> 31) & 1).toBe(1);
    }

    // q = 0 -> 5^0 = 1 -> normalized 128-bit value is 2^127 (0x80000000, 0, 0, 0)
    const zeroIdx = (0 - POW5_MIN_Q) * 4;
    expect(table[zeroIdx]).toBe(0x80_00_00_00);
    expect(table[zeroIdx + 1]).toBe(0);
    expect(table[zeroIdx + 2]).toBe(0);
    expect(table[zeroIdx + 3]).toBe(0);

    // q = 1 -> 5^1 = 5 -> 0b101 << 125 = 0xA0000000, 0, 0, 0
    const oneIdx = (1 - POW5_MIN_Q) * 4;
    expect(table[oneIdx]).toBe(0xa0_00_00_00);
    expect(table[oneIdx + 1]).toBe(0);
    expect(table[oneIdx + 2]).toBe(0);
    expect(table[oneIdx + 3]).toBe(0);

    // Memoized singleton
    expect(getPow5Table()).toBe(table);
  });

  test("isWebGPUAvailable returns false cleanly without navigator.gpu", async () => {
    disposeGPU();
    expect(await isWebGPUAvailable()).toBe(false);
  });

  test("scanRows falls back to CPU with quote-aware multiline CRLF and BOM handling", async () => {
    const csv = '\uFEFFa,b\r\n1,"hello\r\n""world"""\r\n2,3';
    const res = await scanRows(csv);
    expect(res.backend).toBe("cpu");
    expect(res.rowCount).toBe(3);
    expect(res.rowOffsets.length).toBe(4);
    expect(res.rowOffsets[0]).toBe(0);
    expect(res.rowOffsets[3]).toBe(new TextEncoder().encode(csv.slice(1)).byteLength);
  });

  test("scanRows throws WebGPUParseError when fallback is false and WebGPU is unavailable", async () => {
    try {
      await scanRows("a,b\n1,2\n", { fallback: false });
      expect.unreachable("Expected WebGPUParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(WebGPUParseError);
      expect((error as WebGPUParseError).code).toBe("UNAVAILABLE");
    }
  });

  test("parseColumns falls back cleanly to CPU columnar parse with exact parity", async () => {
    const csv = "a,b,c\n1,2.5,-3.25e-2\n4,5.75,0\n";
    const fromStr = await parseColumns(csv);
    const fromBytes = await parseColumns(new TextEncoder().encode(csv));
    const fromAB = await parseColumns(new TextEncoder().encode(csv).buffer);
    const fromBlob = await parseColumns(new Blob([csv]));
    const expected = syncParse(csv, { layout: "columns", cast: true });

    expect(fromStr).toEqual(expected);
    expect(fromBytes).toEqual(expected);
    expect(fromAB).toEqual(expected);
    expect(fromBlob).toEqual(expected);
    expect(fromStr.a).toBeInstanceOf(Float64Array);
  });

  test("parseColumns supports projection, skip, limit, custom headers, and blank lines on fallback", async () => {
    const csv = '# report\n"multi\nline"\nx;y;z\n1;10;100\n\n2;20;200\n3;30;300\n4;40;400\n';
    const cols = await parseColumns(csv, {
      delimiter: ";",
      columns: ["z", "x"],
      skip: 2,
      limit: 2,
    });
    expect(Object.keys(cols)).toEqual(["z", "x"]);
    expect(Array.from(cols.z as Float64Array)).toEqual([100, 200]);
    expect(Array.from(cols.x as Float64Array)).toEqual([1, 2]);

    const customHdr = await parseColumns("1,2\n3,4\n", { header: ["first", "second"] });
    expect(Array.from(customHdr.first as Float64Array)).toEqual([1, 3]);
    expect(Array.from(customHdr.second as Float64Array)).toEqual([2, 4]);
  });

  test("parseColumns throws WebGPUParseError for output='gpu' or fallback=false without WebGPU", async () => {
    try {
      await parseColumns("a,b\n1,2\n", { output: "gpu" });
      expect.unreachable("Expected WebGPUParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(WebGPUParseError);
      expect((error as WebGPUParseError).code).toBe("UNAVAILABLE");
    }

    try {
      await parseColumns("a,b\n1,2\n", { fallback: false });
      expect.unreachable("Expected WebGPUParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(WebGPUParseError);
      expect((error as WebGPUParseError).code).toBe("UNAVAILABLE");
    }
  });

  test("parseColumns honors AbortSignal", async () => {
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await expect(parseColumns("a,b\n1,2\n", { signal: ac.signal })).rejects.toThrow("cancelled");
  });

  test("dist/webgpu.mjs exports public API cleanly", async () => {
    const mod = await import("../dist/webgpu.mjs");
    expect(typeof mod.isWebGPUAvailable).toBe("function");
    expect(typeof mod.parseColumns).toBe("function");
    expect(typeof mod.scanRows).toBe("function");
    expect(typeof mod.disposeGPU).toBe("function");
    expect(typeof mod.WebGPUParseError).toBe("function");
  });
});
