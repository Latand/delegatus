import { expect, test } from "bun:test";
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

test("late settlement cannot close a recycled slot or label detached work", async () => {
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
    expect(poll().opening).toMatchObject({ requestsOmitted: 1,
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
    for (let i = 0; i < 129; i++) ring.beginRequest("http:/");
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
