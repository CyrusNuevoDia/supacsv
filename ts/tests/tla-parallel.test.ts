import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { afterAll, expect, test } from "bun:test";
import { bytes as coreBytes, stringify as coreStringify } from "../src/sync";
import {
  BooleanColumn, bytes, parse, stream, StringColumn, stringify, terminatePool,
} from "../src/parallel/threads";

const columns = { workers: 2, layout: "columns" } as const;
afterAll(terminatePool);

// Isolate worker faults and process-liveness checks. An in-process timer cannot
// interrupt a caller blocked in Atomics.wait.
function runChild(source: string): void {
  const modulePath = import.meta.resolve("../src/parallel/threads.ts");
  const program = `
    import assert from "node:assert/strict";
    import { Worker } from "node:worker_threads";
    import { bytes, parse, stringify, terminatePool } from ${JSON.stringify(modulePath)};
    const send = Worker.prototype.postMessage;
    const columns = { workers: 2, layout: "columns" };
    ${source}
    console.log("completed");
  `;
  const child = spawnSync(process.execPath, ["-e", program], {
    encoding: "utf8", timeout: 4000, killSignal: "SIGKILL",
  });
  if (child.error) {throw child.error;}
  expect(child.stderr).toBe("");
  expect(child.status).toBe(0);
  expect(child.stdout.trim()).toBe("completed");
}

for (const rows of [false, true]) {
  test(`pool restart preserves the next ${rows ? "row" : "numeric"} snapshot`, async () => {
    await terminatePool();
    async function read(value: number) {
      const input = Buffer.from("a,b\n" + (value + (rows ? ',"x\ny"\n' : ",2000\n")).repeat(30_000));
      if (rows) {
        const result = await parse<{ a: number }>(input, { workers: 2 });
        return result.map((row) => row.a);
      }
      return (await parse(input, columns)).a as Float64Array;
    }
    const first = read(1000);
    const stopping = terminatePool();
    const second = read(2000);
    await expect(first).rejects.toThrow("Worker pool terminated");
    const [b, c] = await Promise.all([second, read(3000)]);
    expect(b.length).toBe(30_000);
    expect(c.length).toBe(30_000);
    expect(b.every((v) => v === 2000)).toBe(true);
    expect(c.every((v) => v === 3000)).toBe(true);
    await stopping;
  });
}

for (const keepAlive of [false, true]) {
  test(keepAlive ? "idle teardown waits for the last parse" : "an active parse keeps the process alive", () => {
    runChild(`
      const keep = ${keepAlive} ? setInterval(() => {}, 1000) : undefined;
      const encoding = stringify(Array(4000).fill([1]), { workers: 2, idleTimeoutMs: ${keepAlive ? 1 : 10_000} });
      const parsing = parse("x,y\\n" + "foo,bar\\n".repeat(500000), columns);
      const [, result] = await Promise.all([encoding, parsing]);
      assert.equal(result.x.length, 500000);
      clearInterval(keep);
    `);
  });
}

test("a silent exit rejects the pending request and the pool recovers", () => {
  runChild(`
    Worker.prototype.postMessage = function (msg, ...args) {
      if (msg.id === 1) { void this.terminate(); return; }
      return send.call(this, msg, ...args);
    };
    const rows = Array(4000).fill([1]);
    await assert.rejects(stringify(rows, columns), /exited/);
    assert.equal((await stringify(rows, columns)).split("\\r\\n").length, 4000);
    await terminatePool();
  `);
});

test("bytes rejects when a prepared slice loses its worker before writing", () => {
  runChild(`
    Worker.prototype.postMessage = function (msg, ...args) {
      if (msg.id === 1) this.once("message", () => {
        this.emit("error", new Error("lost prepared slice"));
        void this.terminate();
      });
      return send.call(this, msg, ...args);
    };
    await assert.rejects(bytes(Array(4000).fill([1]), columns), /retired/);
    await terminatePool();
  `);
});

for (const fault of ["post", "exit"]) {
  for (const caller of [false, true]) {
    test.skipIf(caller && availableParallelism() < 3)(
      `numeric barrier releases after ${fault} failure with ${caller ? "caller" : "worker-only"} lanes`,
      () => {
        runChild(`
          Worker.prototype.postMessage = function (msg, ...args) {
            if (msg.kind === "parse-shared-f64" && msg.laneIdx === 0) {
              ${fault === "post" ? 'throw Error("post failed");' : "void this.terminate(); return;"}
            }
            return send.call(this, msg, ...args);
          };
          const tick = new Promise(resolve => setTimeout(resolve, 10));
          const input = "a,b\\n" + "1000,2000\\n".repeat(${caller ? 320_000 : 30_000});
          await assert.rejects(parse(input, ${caller ? '{ layout: "columns" }' : "columns"}), /${fault === "post" ? "post failed" : "exited"}/);
          await tick;
          await terminatePool();
        `);
      }
    );
  }
}

test("late quotes reparse the original body even after the caller reuses its buffer", async () => {
  for (const tail of ["", "111,222\n".repeat(30_000)]) {
    const input = Buffer.from('pad:a,b\n' + "111,222\n".repeat(30_000) + '333,"abc"\n' + tail).subarray(4);
    const result = parse(input, columns);
    input[4] = 57;
    const { a } = await result;
    expect(a).toBeInstanceOf(Float64Array);
    const values = a as Float64Array;
    expect(values.length).toBe(tail ? 60_001 : 30_001);
    expect(values[0]).toBe(111);
    expect(values[30_000]).toBe(333);
  }
});

test("the first record can end at or beyond the sample boundary", async () => {
  for (const n of [65_533, 65_534, 65_536]) {
    const key = "h".repeat(n);
    for (const field of [key, `"${key}"`]) {
      const result = await parse(`${field},b\n1,2\n`, columns);
      expect(result[key]).toEqual(Float64Array.of(1));
      expect(result.b).toEqual(Float64Array.of(2));
    }
  }
});

test("custom newlines and mixed physical endings preserve the first row", async () => {
  for (const [input, newline] of [["a,b|0,1|2,3", "|"], ["a,b\r0,1\n2,3\n", "\n"]] as const) {
    const result = await parse(input, { ...columns, delimiter: ",", newline });
    expect(result.a).toEqual(Float64Array.of(0, 2));
    expect(result.b).toEqual(Float64Array.of(1, 3));
  }
});

test("only the absolute leading BOM is stripped from header keys", async () => {
  for (const prefix of ["\uFEFF", "\n\uFEFF", "\uFEFF\uFEFF"]) {
    const result = await parse(prefix + "a,\uFEFFb\n1,2\n", columns);
    expect(Object.keys(result)).toEqual([prefix.length === 1 ? "a" : "\uFEFFa", "\uFEFFb"]);
  }
});

test("direct stringify preserves UTF-8 headers with ASCII data", async () => {
  const rows = Array.from({ length: 4000 }, () => ({ é: 1, "🌏": 2 }));
  expect(await stringify(rows, { workers: 2 })).toBe(coreStringify(rows));
});

// Both witnesses leave 32 bytes after the string, too few for four signed integers.
for (const [count, length] of [[4000, 98_748], [10_000, 246_748]] as const) {
  test(`long strings reserve space for trailing digits and CRLF in ${count} rows`, async () => {
    const rows = Array.from({ length: count }, (_, i) => [
      i === 0 ? "x".repeat(length) : "x", -1_234_567_890, -1_234_567_890, -1_234_567_890, -1_234_567_890,
    ]);
    const result = await bytes(rows, { workers: 2, header: false });
    expect(Buffer.from(result).equals(coreBytes(rows, { header: false }))).toBe(true);
  });
}

test("all encode slices preserve a zero-width first object", async () => {
  const rows = Array.from({ length: 4000 }, (_, i) => i === 0 ? {} : { a: i, b: "x" });
  const options = { workers: 2, newline: "\n" };
  const expected = "\n".repeat(3999);
  expect(await stringify(rows, options)).toBe(expected);
  expect(Buffer.from(await bytes(rows, options)).toString()).toBe(expected);
  const chunks = [];
  for await (const chunk of stream.bytes(rows, options)) {chunks.push(chunk);}
  expect(Buffer.concat(chunks).toString()).toBe(expected);
});

test("packed accessors reject fractional and NaN indices", async () => {
  const { x, b } = await parse("x,b\nabc,true\ndef,false", columns);
  if (!(x instanceof StringColumn && b instanceof BooleanColumn)) {throw new Error("Expected packed columns");}
  for (const index of [0.5, Number.NaN]) {
    expect(x.get(index)).toBeUndefined();
    expect(x.getBytes(index)).toBeUndefined();
    expect(b.get(index)).toBeUndefined();
  }
});
