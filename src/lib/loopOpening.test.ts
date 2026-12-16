import { expect, spyOn, test } from "bun:test";
import { createPerformanceSpans } from "./performanceSpans";
import { createReadAttribution } from "./readAttribution";
import { requestWorkload } from "./requestWorkload";
import { createViewerLoopMonitor } from "./viewerLoopMonitor";

function fixture() {
  let at = 0;
  const now = () => at;
  const lines: string[] = [];
  const reads = createReadAttribution(now, () => null);
  const spans = createPerformanceSpans(now, reads);
  const monitor = createViewerLoopMonitor(line => lines.push(line), now, spans);
  return { monitor, spans, reads, lines, advance(ms: number) { at += ms; },
    poll() {
      monitor.tick();
      return JSON.parse(lines.at(-1)!.slice("[viewer loop-gap] ".length));
    } };
}

test("the missed deadline survives later work, ring rotation, private inputs and a thrown handler", () => {
  const { monitor, spans, advance, poll, lines } = fixture();
  try {
    monitor.run("history.read", () => advance(10)); // ends exactly at the boundary
    expect(() => requestWorkload.withRoute("/api/files?private", () =>
      monitor.run("files.get", () => spans.sync("files.scan", () => {
        advance(2); throw Error("private");
      })))).toThrow("private");
    for (let i = 0; i < 1100; i++) monitor.run("registry.read", () => spans.sync("registry.snapshot", () => advance(3)));
    const gap = poll();
    expect(gap.completedDropped).toBeGreaterThan(0);
    expect(gap.attribution.dropped).toBeGreaterThan(0);
    expect(gap.opening.at).toBe(10);
    expect(gap.opening.longest).toMatchObject({ operation: "registry.read", phase: "registry.snapshot", start: 12, durationMs: 3 });
    expect(gap.opening.synchronous).toEqual([
      { operation: "files.get", request: "http:/api/files", phase: "files.scan", start: 10, durationMs: 2, overlapMs: 2 },
      { operation: "files.get", request: "http:/api/files", phase: "operation", start: 10, durationMs: 2, overlapMs: 2 },
      { operation: "http:/api/files", request: "http:/api/files", phase: "dispatch", start: 10, durationMs: 2, overlapMs: 2 },
    ]);
    expect(gap.opening.requests).toEqual([{ operation: "http:/api/files", phase: "in-flight", durationMs: 2, completed: true }]);
    expect(lines[0]).not.toContain("private");
    advance(2009);
    expect(poll()).not.toHaveProperty("opening");
    advance(2009.6);
    expect(poll().opening).toMatchObject({ status: "no-synchronous-frame", synchronous: [], requests: [], operations: [] });
  } finally { monitor.stop(); }
});

test("resumed SQLite reads name the live tick and tool while unrelated promises stay separate", async () => {
  const { monitor, reads, advance, poll } = fixture();
  const gate = Promise.withResolvers<void>();
  const peer = monitor.run("controller.pipelines", () => gate.promise);
  try {
    advance(4);
    await requestWorkload.withTool("get_task", () => monitor.run("runtime.delivery-wake", async () => {
      await Promise.resolve();
      advance(2);
      reads.sync("registry.get", () => advance(2004));
    }));
    const gap = poll();
    expect(gap.gapMs).toBe(2000);
    expect(gap.opening.synchronous).toEqual([
      { operation: "runtime.delivery-wake", phase: "registry.get", request: "mcp:get_task", start: 6, durationMs: 2004, overlapMs: 2000 },
    ]);
    expect(gap.opening.operations).toEqual([
      { operation: "runtime.delivery-wake", phase: "in-flight", durationMs: 2006, completed: true },
      { operation: "controller.pipelines", phase: "in-flight", durationMs: 2010, completed: false },
    ]);
    advance(2010);
    expect(poll().opening).toMatchObject({ synchronous: [], requests: [],
      operations: [{ operation: "controller.pipelines", durationMs: 4020, completed: false }] });
  } finally { gate.resolve(); await peer; monitor.stop(); }
});

test.each([0, 2010])("an awaited scan contributes only its %i ms synchronous prefix while pending", async prefix => {
  const { monitor, spans, advance, poll } = fixture();
  const gate = Promise.withResolvers<void>();
  const pending = requestWorkload.withRoute("/api/files", () => monitor.run("files.get", async () => {
    await Promise.resolve();
    await spans.wait("files.scan", async () => {
      advance(prefix);
      await gate.promise;
    });
  }));
  try {
    await Promise.resolve();
    advance(2010 - prefix);
    const gap = poll();
    expect(gap.attribution.pending).toBe(1);
    expect(gap.gapMs).toBe(2000);
    const frame = { operation: "files.get", phase: "files.scan", request: "http:/api/files",
      start: 0, durationMs: 2010, overlapMs: 2000 };
    expect(gap.opening.synchronous).toEqual(prefix ? [frame] : []);
    expect(gap.opening.longest).toEqual(prefix ? frame : null);
    expect(gap.opening.operations).toMatchObject([{ operation: "files.get", durationMs: 2010, completed: false }]);
    expect(gap.opening.requests).toMatchObject([{ operation: "http:/api/files", durationMs: 2010, completed: false }]);
  } finally { gate.resolve(); await pending; monitor.stop(); }
});

test("a throwing wait callback retains the prefix and propagates the failure", async () => {
  const { monitor, spans, advance, poll } = fixture();
  try {
    await expect(spans.wait("files.scan", () => { advance(2010); throw Error("scan failed"); })).rejects.toThrow("scan failed");
    expect(poll().opening.synchronous).toMatchObject([{ phase: "files.scan", durationMs: 2010, overlapMs: 2000 }]);
  } finally { monitor.stop(); }
});

test.each([false, true])("the timer starts after the sink returns (early profiler flush: %s)", flush => {
  let at = 0;
  const now = () => at;
  const lines: string[] = [];
  const spans = createPerformanceSpans(now, createReadAttribution(now, () => null));
  const monitor = createViewerLoopMonitor(line => { lines.push(line); at += 6; }, now, spans, undefined, () => ({
    ready: Promise.resolve(), heartbeat: () => BigInt(0), site() {}, latestRss: () => null,
    snapshot: () => ({ available: false, samples: [], stall: null }), stop: async () => {},
  }));
  let fire!: () => void;
  let due = 0;
  const schedule = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay: number) => {
    fire = run;
    due = at + delay;
    return { unref() {} };
  }) as never);
  const cancel = spyOn(globalThis, "clearTimeout").mockImplementation(() => {});
  try {
    monitor.start();
    at = 1000;
    fire();
    expect(due).toBe(1016);
    at = 1008;
    monitor.run("history.read", () => { at = 1012; });
    if (flush) monitor.tick();
    expect(due).toBe(1016);
    expect(cancel).not.toHaveBeenCalled();
    monitor.run("files.get", () => { at = 3016; });
    fire();
    const gap = JSON.parse(lines[1]!.slice("[viewer loop-gap] ".length));
    expect(gap.gapMs).toBe(2006); // historical poll-to-poll measure
    expect(gap.opening.at).toBe(1016);
    expect(gap.opening.synchronous).toEqual([
      { operation: "files.get", phase: "operation", start: 1012, durationMs: 2004, overlapMs: 2000 },
    ]);
    expect(gap.opening.operations).toEqual([
      { operation: "files.get", phase: "in-flight", durationMs: 2004, completed: true },
    ]);
    expect(due).toBe(3032);
    at = 5032;
    monitor.tick();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(JSON.parse(lines[2]!.slice("[viewer loop-gap] ".length)).opening.at).toBe(3032);
    expect(due).toBe(5048);
  } finally { monitor.stop(); cancel.mockRestore(); schedule.mockRestore(); }
});

test("short requests across ordinary polls leave a pending route intact", async () => {
  const { monitor, advance, poll } = fixture();
  const gate = Promise.withResolvers<void>();
  const pending = requestWorkload.withRoute("/api/files", () => gate.promise);
  try {
    for (let i = 0; i < 128; i++) {
      requestWorkload.withRoute("/", () => {});
      advance(10);
      monitor.tick();
    }
    advance(10);
    monitor.tick();
    advance(2010);
    const opening = poll().opening;
    expect(opening.requests).toEqual([{ operation: "http:/api/files", phase: "in-flight", durationMs: 3300, completed: false }]);
    expect(opening.requestsOmitted).toBe(0);
  } finally { gate.resolve(); await pending; monitor.stop(); }
});

test("only overflow spanning the deadline counts and pending overflow survives ordinary polls", async () => {
  const { monitor, advance, poll } = fixture();
  const first = Promise.withResolvers<void>(), last = Promise.withResolvers<void>();
  const run = (gate: Promise<void>) => requestWorkload.withRoute("/", () => monitor.run("history.read", () => gate));
  const held = Array.from({ length: 128 }, () => run(first.promise));
  const extra = run(last.promise);
  try {
    await run(Promise.resolve());
    advance(11);
    await run(Promise.resolve());
    advance(1999);
    expect(poll().opening).toMatchObject({ requestsOmitted: 113, operationsOmitted: 113 });
    first.resolve();
    await Promise.all(held);
    advance(10);
    monitor.tick();
    advance(2010);
    expect(poll().opening).toMatchObject({ requests: [], operations: [], requestsOmitted: 1, operationsOmitted: 1 });
    last.resolve();
    await extra;
    advance(2010);
    expect(poll().opening).toMatchObject({ requests: [], operations: [], requestsOmitted: 0, operationsOmitted: 0 });
  } finally { first.resolve(); last.resolve(); await Promise.all([...held, extra]); monitor.stop(); }
});

test("overflow starting after one deadline can finish across the next deadline", async () => {
  const { monitor, advance, poll } = fixture();
  const first = Promise.withResolvers<void>(), last = Promise.withResolvers<void>();
  const run = (gate: Promise<void>) => requestWorkload.withRoute("/api/files", () => monitor.run("files.get", () => gate));
  const held = Array.from({ length: 128 }, () => run(first.promise));
  advance(11);
  const extra = run(last.promise);
  try {
    advance(1999);
    expect(poll().opening).toMatchObject({ requestsOmitted: 112, operationsOmitted: 112 });
    first.resolve();
    await Promise.all(held);
    advance(11);
    last.resolve();
    await extra;
    advance(1999);
    expect(poll().opening).toMatchObject({
      requests: [{ operation: "http:/api/files", durationMs: 2010, completed: true }], requestsOmitted: 0,
      operations: [{ operation: "files.get", durationMs: 2010, completed: true }], operationsOmitted: 0,
    });
  } finally { first.resolve(); last.resolve(); await Promise.all([...held, extra]); monitor.stop(); }
});

test("a short resumed tick survives eviction from the longest completed operations", async () => {
  const { monitor, advance, poll } = fixture();
  try {
    await monitor.run("runtime.delivery-wake", async () => { await Promise.resolve(); advance(11); });
    for (let i = 0; i < 128; i++) monitor.run("registry.read", () => advance(16));
    const gap = poll();
    expect(gap.tick).toBe(2059);
    expect(gap.completedDropped).toBe(1);
    expect(gap.opening.operations).toEqual([
      { operation: "runtime.delivery-wake", phase: "in-flight", durationMs: 11, completed: true },
    ]);
    expect(gap.opening.operationsOmitted).toBe(0);
  } finally { monitor.stop(); }
});

test("completed opening scopes have independent omission counts", async () => {
  const { monitor, advance, poll } = fixture();
  try {
    const gate = Promise.withResolvers<void>();
    const pending = Array.from({ length: 17 }, () => monitor.run("runtime.delivery-wake", () => gate.promise));
    advance(11);
    gate.resolve();
    await Promise.all(pending);
    advance(1999);
    const gap = poll();
    expect(gap.completedDropped).toBe(0);
    expect(gap.opening.operations).toHaveLength(16);
    expect(gap.opening.operationsOmitted).toBe(1);
    advance(2010);
    expect(poll().opening).toMatchObject({ operations: [], operationsOmitted: 0 });
  } finally { monitor.stop(); }
});

test("settlement before the deadline leaves no omission or label on detached work", async () => {
  const { monitor, reads, advance, poll } = fixture();
  const first = Promise.withResolvers<void>(), last = Promise.withResolvers<void>();
  const old = requestWorkload.withRoute("/api/files", () => first.promise);
  for (let i = 0; i < 127; i++) requestWorkload.withRoute("/", () => {});
  const replacement = requestWorkload.withRoute("/api/private", () => last.promise);
  try {
    first.resolve(); await old;
    const run = Promise.withResolvers<void>();
    let detached!: Promise<void>;
    requestWorkload.withRoute("/api/files", () => monitor.run("files.get", () => {
      detached = run.promise.then(() => reads.sync("state.all", () => advance(2010)));
    }));
    run.resolve(); await detached;
    expect(poll().opening).toMatchObject({ requestsOmitted: 0,
      requests: [{ operation: "http:other", completed: false }],
      synchronous: [{ operation: "state.all", phase: "state.all", durationMs: 2010 }] });
  } finally { last.resolve(); await replacement; monitor.stop(); }
});

test("nested stacks retain the innermost calls and report truncation", () => {
  const { monitor, spans, advance, poll } = fixture();
  function nested(depth: number): void {
    if (depth === 0) return spans.sync("state.json", () => advance(2010));
    spans.sync("registry.snapshot", () => nested(depth - 1));
  }
  try {
    nested(20);
    const opening = poll().opening;
    expect(opening.omitted).toBe(5);
    expect(opening.synchronous).toHaveLength(16);
    expect(opening.synchronous[0].phase).toBe("state.json");
  } finally { monitor.stop(); }
});

test("a fresh process starts with no opening slots or overflow from its predecessor", async () => {
  const script = `
    const { createLoopOpening } = await import(${JSON.stringify(new URL("loopOpening.ts", import.meta.url).href)});
    const ring = createLoopOpening(() => undefined, () => undefined, () => 1);
    ring.reset(10);
    const before = ring.snapshot(2010);
    for (let i = 0; i < 129; i++) ring.requests.begin({ name: "http:/", start: 1 });
    const { cacheCounter } = await import(${JSON.stringify(new URL("cacheTelemetry.ts", import.meta.url).href)});
    const { createViewerLoopMonitor } = await import(${JSON.stringify(new URL("viewerLoopMonitor.ts", import.meta.url).href)});
    const target = {};
    for (let i = 0; i < 256; i++) cacheCounter(target, "cache-" + i + "a".repeat(80), "owner".repeat(18), "bytes");
    let at = 0, gap;
    const monitor = createViewerLoopMonitor(line => { gap = line; }, () => at);
    at = 15000;
    monitor.tick();
    const history = monitor.memorySamples().samples[0].caches.length;
    monitor.stop();
    const row = JSON.parse(gap.slice("[viewer loop-gap] ".length));
    console.log(JSON.stringify([before, ring.snapshot(2010), { bytes: Buffer.byteLength(gap), history,
      retained: row.caches.length, omitted: row.omitted, deadline: row.opening.at }]));
  `;
  for (let i = 0; i < 2; i++) {
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ exit, err }).toEqual({ exit: 0, err: "" });
    const [before, after, report] = JSON.parse(out);
    expect(report.bytes).toBeLessThan(48 * 1024);
    expect(report.deadline).toBe(10);
    expect(report.history).toBe(256);
    expect(report.retained).toBeLessThan(report.history);
    expect(report.omitted).toBeGreaterThanOrEqual(report.history - report.retained);
    expect(before).toMatchObject({ requests: [], requestsOmitted: 0 });
    expect(after.requests).toHaveLength(16);
    expect(after.requestsOmitted).toBe(113);
  }
});
