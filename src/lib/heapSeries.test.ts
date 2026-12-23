import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { servingHeapDiagnostics } from "./heapDiagnostics";
import { initializeStateCollections } from "./state/sqliteStateStore";
import { cacheCounter } from "./cacheTelemetry";
import { sampleFullGc, HEAP_FULL_GC_INTERVAL_MS, createHeapSeriesRecorder, createHeapSeriesStore, readHeapSeries, sampleHeapSeries, HEAP_SERIES_INTERVAL_MS, HEAP_SERIES_MAX_ROWS, HEAP_SERIES_RETENTION_MS, type HeapSeriesRow } from "./heapSeries";
import { heapStats } from "bun:jsc";

const row = (at: number): HeapSeriesRow => ({ id: `${at}-123`, at, pid: 123, uptimeSeconds: 60, censusAt: new Date(at).toISOString(),
  heapSize: 100, extraMemorySize: 20, rss: 300, heapCapacity: null, heapTotal: null, external: null, arrayBuffers: null,
  memoryBreakdown: null, censusMs: 2, gc: { mode: "none", durationMs: 0 }, types: { Subprocess: 3 }, attribution: { processes: { running: 1, exited: 2 } } });

test("historical samples expose null for measurements that were never recorded", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heap-series-legacy-"));
  const filename = path.join(root, "state.sqlite");
  const store = createHeapSeriesStore(filename);
  const at = Date.UTC(2026, 0, 1);
  const prior = row(at);
  delete prior.heapCapacity; delete prior.heapTotal; delete prior.external; delete prior.arrayBuffers; delete prior.memoryBreakdown;
  try {
    store.append(prior);
    expect(readHeapSeries(filename, at).samples).toEqual([row(at)]);
    store.append({ ...row(at + 1), id: "legacy" });
    store.append(row(at + 1 + HEAP_SERIES_RETENTION_MS));
    expect(readHeapSeries(filename, at).samples).toEqual([row(at + 1 + HEAP_SERIES_RETENTION_MS)]);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("new series samples persist the RSS breakdown and stay cheap on real sources", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heap-series-memory-"));
  const filename = path.join(root, "state.sqlite");
  const store = createHeapSeriesStore(filename);
  try {
    const memoryUsage = process.memoryUsage(), heap = heapStats();
    const at = Date.UTC(2026, 0, 1);
    const durations: number[] = [];
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      const sample = await sampleHeapSeries({ at: new Date(at).toISOString(), heap, memoryUsage,
        objectTypeCounts: heap.objectTypeCounts, blockedMs: 1, gc: { mode: "none", durationMs: 0 }, attribution: {} });
      durations.push(performance.now() - started);
      expect(sample).toMatchObject({ heapCapacity: heap.heapCapacity, heapTotal: memoryUsage.heapTotal,
        external: memoryUsage.external, arrayBuffers: memoryUsage.arrayBuffers });
      expect(sample.memoryBreakdown).toMatchObject({ sqlite: { memoryUsedBytes: null, unavailableWorkers: 0 } });
      expect(sample.memoryBreakdown?.sqlite?.openConnections).toBeGreaterThan(0);
      expect(sample.memoryBreakdown?.memorySampleMs).toBeGreaterThanOrEqual(0);
      if (process.platform === "linux") {
        expect(sample.memoryBreakdown?.procStatus?.rssAnonBytes).toBeGreaterThan(0);
        expect(sample.memoryBreakdown?.smapsRollup?.anonymousBytes).toBeGreaterThan(0);
      }
      // Fixed storage identities keep the round trip independent of the clock.
      const stored = { ...sample, id: String(i), at: at + i };
      expect(readHeapSeries(filename, at).samples).toHaveLength(i);
      store.append(stored);
      expect(readHeapSeries(filename, at).samples.at(-1)).toEqual(stored);
    }
    console.info("heap series memory sample elapsed ms:", durations.map(ms => ms.toFixed(2)).join(", "));
    // Keep the timings as evidence; an external runner watchdog owns hangs.
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("history survives reopening, expires rows and caps count even on frequent restarts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heap-series-"));
  const filename = path.join(root, "state.sqlite");
  const now = Date.UTC(2026, 0, 1);
  // Seed the boundary in one transaction so the test exercises retention
  // independently of the cost of a thousand durable commits.
  initializeStateCollections(filename, [{ collection: "heap_series", schemaVersion: 1, migrationId: "heap-series-v1",
    loadRecords: () => [row(now - HEAP_SERIES_RETENTION_MS), ...Array.from({ length: HEAP_SERIES_MAX_ROWS - 1 }, (_, i) => row(now + i))],
    key: (sample: HeapSeriesRow) => sample.id }]);
  let store = createHeapSeriesStore(filename);
  try {
    store.append(row(now + HEAP_SERIES_MAX_ROWS - 1));
    expect(readHeapSeries(filename, now - 1).samples[0]!.at).toBe(now);
    store.append(row(now + HEAP_SERIES_MAX_ROWS));
    expect(readHeapSeries(filename, now).samples).toHaveLength(HEAP_SERIES_MAX_ROWS);
    expect(readHeapSeries(filename, now).samples[0]!.at).toBe(now + 1);
    store.close(); store = createHeapSeriesStore(filename);
    const samples = readHeapSeries(filename, now).samples;
    expect(samples.at(-1)).toEqual(row(now + HEAP_SERIES_MAX_ROWS));
    samples[0]!.heapSize = 0;
    expect(readHeapSeries(filename, now).samples[0]!.heapSize).toBe(100);
    store.append(row(now + HEAP_SERIES_RETENTION_MS + HEAP_SERIES_MAX_ROWS));
    expect(readHeapSeries(filename, now + HEAP_SERIES_RETENTION_MS + HEAP_SERIES_MAX_ROWS).samples).toHaveLength(1);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a read of absent history creates no database; oversized samples are refused", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heap-series-empty-"));
  const filename = path.join(root, "state.sqlite");
  expect(readHeapSeries(filename).samples).toEqual([]);
  expect(fs.existsSync(filename)).toBe(false);
  const store = createHeapSeriesStore(filename);
  try {
    expect(() => store.append({ ...row(Date.now()), attribution: "x".repeat(65_536) })).toThrow("budget");
    expect(readHeapSeries(filename).samples).toEqual([]);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("the autonomous recorder samples every ten minutes, retries errors and checks ownership after awaiting", async () => {
  const callbacks: (() => void)[] = [];
  const rows: HeapSeriesRow[] = [];
  let current = true, fail = true;
  const recorder = createHeapSeriesRecorder({
    schedule: (work, ms) => { expect(ms).toBe(HEAP_SERIES_INTERVAL_MS); callbacks.push(work); return {}; }, cancel: () => {},
    current: () => current,
    sample: async () => { if (fail) throw new Error("busy"); return row(Date.now()); }, append: value => rows.push(value),
  });
  const tick = async () => { callbacks.shift()!(); await Bun.sleep(1); };
  await tick(); expect(recorder.failures).toBe(1);
  fail = false;
  await tick(); expect(rows).toHaveLength(1);
  current = false;
  await tick(); expect(rows).toHaveLength(1);
  recorder.stop();
});

test("a release demoted during a sample writes nothing and stopping cancels the timer", async () => {
  const sample = Promise.withResolvers<HeapSeriesRow>();
  let tick: (() => void) | undefined, current = true, writes = 0, cancelled = false;
  const recorder = createHeapSeriesRecorder({
    current: () => current, sample: () => sample.promise, append: () => { writes++; },
    schedule: work => { tick = work; return {}; }, cancel: () => { cancelled = true; },
  });
  tick!();
  current = false;
  sample.resolve(row(Date.now()));
  await Bun.sleep(1);
  expect(writes).toBe(0);
  recorder.stop();
  expect(cancelled).toBe(true);
});

test("the ordinary sample survives timer lag, a failed GC and demotion during GC", async () => {
  let clock = 0, current = true, attempts = 0;
  let next!: () => void;
  let scheduled = Promise.withResolvers<void>();
  const rows: number[] = [];
  const recorder = createHeapSeriesRecorder({
    current: () => current, monotonic: () => clock,
    schedule: work => { next = work; scheduled.resolve(); return {}; }, cancel: () => {},
    sample: async () => row(1), append: sample => rows.push(sample.at),
    fullGc: async () => {
      if (++attempts === 1) throw new Error("unavailable");
      if (attempts === 3) current = false;
      return row(2);
    },
  });
  for (const delay of [100, 0, 0, 0]) {
    scheduled = Promise.withResolvers<void>();
    clock += HEAP_SERIES_INTERVAL_MS + delay;
    next();
    await scheduled.promise;
  }
  recorder.stop();
  expect(rows).toEqual([1, 1, 1, 2, 1]);
  expect(attempts).toBe(3);
  expect(recorder.failures).toBe(1);
});

test("handoff, drain, expensive heaps, lost ownership and lag prevent collection", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "heap-guards-"));
  const at = Date.UTC(2026, 0, 1);
  const gates = path.join(directory, "self-update");
  fs.mkdirSync(gates);
  let current = true, elapsed = 0, calls = 0;
  const source = (await servingHeapDiagnostics())!;
  const run = (change = () => {}, prior = row(at)) => sampleFullGc(prior, () => current, {
    directory, now: () => at, monotonic: () => elapsed,
    diagnostics: async () => { change(); return { ...source, stats: () => { calls++; throw new Error("unexpected GC"); } }; },
  });
  try {
    for (const name of ["auto-admission.json", "auto-drain.json"]) {
      const file = path.join(gates, name);
      const activate = () => fs.writeFileSync(file, JSON.stringify({ id: "gate", target: "update", since: new Date(at).toISOString(), until: at + 1 }));
      expect(await run(activate)).toBeNull();
      expect(await run()).toBeNull();
      fs.unlinkSync(file);
    }
    expect(await run(undefined, { ...row(at), censusMs: 5001 })).toBeNull();
    expect(await run(undefined, { ...row(at), heapSize: 25 * 1024 ** 3 })).toBeNull();
    expect(await run(() => { elapsed = 100; })).toBeNull();
    expect(await run(() => { current = false; })).toBeNull();
    expect(calls).toBe(0);
    expect(fs.readdirSync(directory)).toEqual(["self-update"]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a fresh full census survives SQLite replay and a cached read cannot pose as another point", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "heap-full-"));
  const filename = path.join(directory, "state.sqlite");
  const store = createHeapSeriesStore(filename);
  const counter = cacheCounter(store, "fixture", "series-test", "bytes");
  counter.set(3, 42);
  try {
    const source = (await servingHeapDiagnostics())!;
    const sample = (await sampleFullGc(row(1), () => true, { directory, diagnostics: async () => source, monotonic: () => 0 }))!;
    expect(structuredClone(sample.gc)).toMatchObject({ mode: "full", durationMs: expect.any(Number) });
    expect(sample.heapUsed).toBeGreaterThan(0);
    expect(sample.uptimeSeconds).toBeGreaterThan(0);
    expect(sample.types.Object).toBeGreaterThan(0);
    expect(sample.cacheOwners?.owners["series-test"]).toEqual({ count: 3, bytes: 42, unmeasured: 0 });
    expect(structuredClone(sample.attribution)).toMatchObject({ hosts: { count: expect.any(Number) },
      processes: { exited: expect.any(Number), running: expect.any(Number), groups: expect.any(Array) } });
    store.append(sample);
    expect(readHeapSeries(filename, sample.at).samples).toEqual([sample]);
    const cached = await sampleHeapSeries(source.stats(false, false).body);
    expect(cached.heapUsed).toBeUndefined();
    expect(cached.cacheOwners).toBeUndefined();
    console.info("isolated Bun GC", sample.gc, "heapUsed", sample.heapUsed, "censusMs", sample.censusMs);
  } finally { counter.set(0, 0); store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a failed collection spends the two-hour interval across a process restart", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "heap-restart-"));
  try {
    const code = `
      import { sampleFullGc } from "./src/lib/heapSeries";
      await sampleFullGc({ heapSize: 100, censusMs: 1 }, () => true, {
        directory: process.env.LLV_STATE_DIR, monotonic: () => 0,
        diagnostics: async () => ({ stats() { throw new Error("interrupted"); } }),
      }).catch(error => { if (error.message !== "interrupted") throw error; });
    `;
    const child = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, LLV_STATE_DIR: directory } });
    expect(await child.exited).toBe(0);
    const last = fs.statSync(path.join(directory, "heap-series-gc-attempt")).mtimeMs;
    const run = (delta: number) => sampleFullGc(row(1), () => true, { directory, now: () => last + delta,
      monotonic: () => 0, diagnostics: async () => { throw new Error("due"); } });
    expect(await run(HEAP_FULL_GC_INTERVAL_MS - 1)).toBeNull();
    await expect(run(HEAP_FULL_GC_INTERVAL_MS)).rejects.toThrow("due");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
