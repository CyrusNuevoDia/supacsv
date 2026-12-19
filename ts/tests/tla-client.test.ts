import { afterEach, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { parse, stream, stringify, terminatePool } from "../src/client";
import { poolIsIdle } from "../src/client/pool";

const NativeWorker = globalThis.Worker;
const hardware = Object.getOwnPropertyDescriptor(navigator, "hardwareConcurrency");
const workerURL = new URL("../src/client/worker.ts", import.meta.url);
const strict = { worker: true, workerUrl: workerURL } as const;
const rows = { worker: true, header: false, delimiter: "," } as const;
const CSV = ("a".repeat(253) + ",b\n").repeat(12_288);

// Exercise the bundled protocol directly from source, including the URL chosen at dispatch.
function trackWorkers(cores = 3, failAt = 0) {
  Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, value: cores });
  const stats = { spawned: 0, terminated: 0, recipients: [] as Array<string> };
  const dispatched = Promise.withResolvers<void>();
  globalThis.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      if (stats.spawned + 1 === failAt) {throw new Error("worker construction failed");}
      super(workerURL, options);
      stats.spawned++;
      const post = this.postMessage.bind(this);
      this.postMessage = (message, transfer) => {
        if (message.type === "parse") {stats.recipients.push(String(url));}
        if (message.packColumns || message.type === "stream-head") {dispatched.resolve();}
        if (Array.isArray(transfer)) {post(message, transfer);}
        else {post(message, transfer);}
      };
    }

    override terminate() {
      stats.terminated++;
      return super.terminate();
    }
  };
  return { stats, dispatched: dispatched.promise };
}

afterEach(() => {
  terminatePool();
  globalThis.Worker = NativeWorker;
  if (hardware) {Object.defineProperty(navigator, "hardwareConcurrency", hardware);}
  else {Reflect.deleteProperty(navigator, "hardwareConcurrency");}
});

test("a two-core browser reads all 12,288 rows of a 3 MiB bundled Blob", async () => {
  const { stats } = trackWorkers(2);
  const input = new Blob([CSV]);
  expect(input.size).toBe(3 * 1024 * 1024);
  expect(await parse(input, rows)).toHaveLength(12_288);
  expect(stats.spawned).toBe(1);
});

for (const layout of ["rows", "columns"] as const) {
  test(`successful ${layout} parsing releases its abort listener`, async () => {
    trackWorkers();
    const controller = new AbortController();
    const input = layout === "columns" ? new TextEncoder().encode(CSV) : "x\n1";
    await parse(input, { ...rows, ...strict, layout, signal: controller.signal });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    const next = parse("y\n2", { ...strict, header: true });
    await Promise.resolve();
    controller.abort();
    expect(await next).toEqual([{ y: 2 }]);
  });
}

test("aborting a pending parse leaves its worker's other request running", async () => {
  const { stats } = trackWorkers();
  const controller = new AbortController();
  const first = parse("x\n1", { ...strict, signal: controller.signal });
  const second = parse("y\n2", strict);
  const results = Promise.allSettled([first, second]);
  await Promise.resolve();
  expect(stats.recipients).toHaveLength(2);
  controller.abort();
  expect(await results).toMatchObject([
    { status: "rejected", reason: { name: "AbortError" } },
    { status: "fulfilled", value: [{ y: 2 }] },
  ]);
  expect(poolIsIdle()).toBe(true);
});

for (const layout of ["rows", "columns"] as const) {
  test(`aborting parallel ${layout} preserves unrelated work on the same pool`, async () => {
    const { dispatched } = trackWorkers();
    const controller = new AbortController();
    const first = parse(layout === "columns" ? new TextEncoder().encode(CSV) : new Blob([CSV]),
      { ...rows, layout, signal: controller.signal });
    await dispatched;
    const second = parse("y\n2", { worker: true, header: true });
    await Promise.resolve();
    const reason = new Error("stop these slices");
    controller.abort(reason);
    await expect(first).rejects.toBe(reason);
    expect(await second).toEqual([{ y: 2 }]);
    expect(poolIsIdle()).toBe(true);
  });
}

test("an unsplittable head releases the pool after single-worker fallback", async () => {
  const { stats } = trackWorkers();
  expect(await parse(new Blob(["\n", CSV]), { ...rows, idleTimeoutMs: 0 })).toHaveLength(12_288);
  expect(poolIsIdle()).toBe(true);
  expect(stats.terminated).toBe(stats.spawned);
});

test("concurrent pulls drain buffered rows in order before EOF", async () => {
  const iterator = stream.parse("x\n1\n2", { ...strict, header: true });
  expect(await Promise.all([iterator.next(), iterator.next(), iterator.next()])).toEqual([
    { value: { x: 1 }, done: false },
    { value: { x: 2 }, done: false },
    { value: undefined, done: true },
  ]);
});

test("overlapping and subsequent requests reach their selected worker URLs", async () => {
  const { stats } = trackWorkers();
  const a = new URL("./a.ts", workerURL);
  const b = new URL("./b.ts", workerURL);
  await Promise.all([a, b].map(workerUrl => parse("x\n1", { worker: true, workerUrl })));
  await parse("x\n2", { worker: true, workerUrl: b.href });
  expect(stats.recipients).toEqual([a.href, b.href, b.href]);
});

test("abort during planning never acquires a worker", async () => {
  const { stats } = trackWorkers();
  const controller = new AbortController();
  const result = parse("x\n1", { ...strict, signal: controller.signal, idleTimeoutMs: 0 });
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(stats.spawned).toBe(0);
});

test("failed pool growth terminates the workers created before the failure", async () => {
  const { stats } = trackWorkers(3, 2);
  await expect(stringify(Array(2001).fill([1]), strict)).rejects.toThrow("worker construction failed");
  expect(stats.spawned).toBe(1);
  expect(stats.terminated).toBe(1);
});
