import { expect, test } from "bun:test";
import path from "node:path";
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { categorizeLoopProfile, createLoopProfiler, LOOP_PROFILE_ARM_MS, LOOP_PROFILE_BYTES, trimLoopProfile,
  type LoopProfile, type LoopGapProfile, type LoopProfilerPorts } from "./loopProfiler";
import { createViewerLoopMonitor } from "./viewerLoopMonitor";
import { createPerformanceSpans } from "./performanceSpans";
import { loopProfilerEnabled, loopProfilerSettings, loopProfilerControl } from "./loopProfilerServing";

const root = path.resolve(".");
const frame = { name: "syntheticThreeSecondBlock", sourceURL: path.join(root, "src/lib/loopProfiler.fixture.ts"), line: 8, column: 1 };
const sample: LoopProfile = { traces: [{ frames: [frame] }] };
function harness(expires = LOOP_PROFILE_ARM_MS) {
  let at = 0, enabled = true, reads = 0, calls = 0;
  let finish: ((result: { stackTraces: unknown }) => void) | undefined;
  const sleeps: number[] = [], phases: string[] = [], emitted: LoopGapProfile[] = [];
  const ports: LoopProfilerPorts = { now: () => at, enabled: async () => { reads++; return enabled; },
    collect: () => { calls++; return new Promise(resolve => { finish = resolve; }); },
    sleep: async ms => { sleeps.push(ms); at += ms; },
    flushTick: () => {}, root, phase: (phase, work) => { phases.push(phase); return work(); } };
  const recorder = createLoopProfiler(ports, expires);
  return { ports, recorder, emitted, phases, sleeps, get calls() { return calls; }, get reads() { return reads; },
    time: (value: number) => { at = value; }, disable: () => { enabled = false; },
    finish: (value: { stackTraces: unknown } = { stackTraces: sample }) => { if (!finish) throw new Error("not collecting"); finish(value); },
    gap: (from = 0, to = at, ms = 3000) => recorder.correlate(from, to, ms, value => emitted.push(value)),
  };
}
const turn = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

test("healthy windows discard returned profiles without reading stacks", async () => {
  const h = harness(5000); const done = h.recorder.start(); await turn();
  expect(h.calls).toBe(1);
  h.time(5000);
  expect(h.gap(0, 5000, 499)).toBe(false);
  h.finish({ get stackTraces(): unknown { throw new Error("healthy profile was walked"); } });
  await done;
  expect(h.emitted).toEqual([]); expect(h.phases).toEqual(["settings", "settings", "collect"]);
});

test("only overlapping gaps at the exact threshold correlate and retention is bounded", async () => {
  const h = harness(5000); const done = h.recorder.start(); await turn(); h.time(5000);
  expect(h.gap(-3000, -1)).toBe(true);
  expect(h.gap(6000, 8000)).toBe(true);
  expect(h.emitted).toEqual(Array.from({ length: 2 }, () => ({ status: "skipped", reason: "outside-window" })));
  h.emitted.length = 0;
  for (let i = 0; i < 4; i++) expect(h.gap(0, 5000, 2000)).toBe(true);
  expect(h.gap()).toBe(true);
  expect(h.emitted.pop()).toEqual({ status: "skipped", reason: "pending-limit" });
  h.finish(); await done;
  expect(h.emitted).toHaveLength(4);
  expect(h.emitted[0]).toMatchObject({ status: "captured", from: 0, to: 5000, intervalUs: 10000,
    frames: { rows: [{ function: "syntheticThreeSecondBlock", file: "src/lib/loopProfiler.fixture.ts", column: 1, selfWeight: 1, totalWeight: 1 }] } });
  expect(Buffer.byteLength(JSON.stringify(h.emitted[0]))).toBeLessThanOrEqual(LOOP_PROFILE_BYTES);
});

test("profile completion before the poll flushes into the same loop-gap sequence", async () => {
  const h = harness(5000), lines: string[] = [];
  let at = 0;
  const monitor = createViewerLoopMonitor(line => lines.push(line), () => at, createPerformanceSpans(() => at));
  monitor.setProfiler(h.recorder); h.ports.flushTick = () => monitor.tick();
  const done = h.recorder.start(); await turn();
  at = 3010; h.time(at);
  monitor.run("http.render", () => {});
  // No poll occurred yet. The collection boundary must observe it.
  h.finish(); h.disable(); await done;
  expect(lines).toHaveLength(1);
  expect(lines[0]!.startsWith("[viewer loop-gap] ")).toBe(true);
  expect(JSON.parse(lines[0]!.slice("[viewer loop-gap] ".length))).toMatchObject({ sequence: 1, gapMs: 3000,
    jsProfile: { status: "captured", frames: { rows: [{ function: "syntheticThreeSecondBlock" }] } } });
  monitor.stop();
});

test("three long gaps in consecutive slow windows each carry captured frames on their gap record", async () => {
  const h = harness(18000), lines: string[] = [];
  const monitor = createViewerLoopMonitor(line => lines.push(line), h.ports.now, createPerformanceSpans(h.ports.now));
  monitor.setProfiler(h.recorder); h.ports.flushTick = monitor.tick;
  const done = h.recorder.start(); await turn();
  try {
    for (let index = 0; index < 3; index++) {
      expect(h.calls).toBe(index + 1);
      h.time((index + 1) * 6000);
      // The collection timer recovers before the polling timer each time.
      h.finish(); await turn();
      expect(lines).toHaveLength(index + 1);
      const gap = JSON.parse(lines[index]!.slice("[viewer loop-gap] ".length));
      expect(gap).toMatchObject({ sequence: index + 1, gapMs: 5990,
        jsProfile: { status: "captured", from: index * 6000, to: (index + 1) * 6000, intervalUs: 10000,
          frames: { rows: [{ function: "syntheticThreeSecondBlock", file: "src/lib/loopProfiler.fixture.ts" }] } } });
      expect(Buffer.byteLength(JSON.stringify(gap.jsProfile))).toBeLessThanOrEqual(LOOP_PROFILE_BYTES);
    }
    await done;
    expect(h.calls).toBe(3); expect(h.sleeps).toEqual([]);
  } finally { monitor.stop(); }
});

test("slow windows without a qualifying gap discard stacks and immediately sample again", async () => {
  const h = harness(12000); const done = h.recorder.start(); await turn();
  for (const at of [6000, 12000]) {
    h.time(at);
    h.finish({ get stackTraces(): unknown { throw new Error("healthy profile was walked"); } });
    await turn();
  }
  await done;
  expect(h.calls).toBe(2); expect(h.sleeps).toEqual([]);
  expect(h.emitted).toEqual([]); expect(h.phases).not.toContain("trim");
});

test.each([5000, 6000])("consecutive %s ms windows stop when the kill switch is read at the boundary", async duration => {
  const h = harness(); const done = h.recorder.start(); await turn();
  h.time(duration); if (duration > 5000) h.gap();
  h.finish(); await turn(); expect(h.calls).toBe(2);
  h.disable(); h.time(duration * 2); h.finish(); await done;
  expect(h.calls).toBe(2); expect(h.reads).toBe(5); expect(h.sleeps).toEqual([]);
});

test("thirty-minute expiry and disable during an awaited setting read admit no next collection", async () => {
  const h = harness(); const done = h.recorder.start(); await turn();
  h.time(LOOP_PROFILE_ARM_MS); h.finish(); await done; expect(h.calls).toBe(1);
  const expired = harness(0); await expired.recorder.start(); expect(expired.calls).toBe(0);
  for (const action of ["expiry", "stop"] as const) {
    const held = harness(); let release!: (value: boolean) => void;
    held.ports.enabled = () => new Promise(resolve => { release = resolve; });
    const run = held.recorder.start(); await turn();
    if (action === "expiry") held.time(LOOP_PROFILE_ARM_MS); else held.recorder.stop();
    release(true); await run; expect(held.calls).toBe(0);
  }
});

test.each(["kill-switch", "arm-expired", "stopped"] as const)(
  "a %s change during the final asynchronous admission prevents native collection", async change => {
    const h = harness();
    let enabledReads = 0;
    h.ports.enabled = async () => ++enabledReads === 1;
    h.ports.beforeCollect = async () => {
      if (change === "stopped") h.recorder.stop();
      if (change === "arm-expired") h.time(LOOP_PROFILE_ARM_MS);
      return true;
    };
    await h.recorder.start();
    expect(h.calls).toBe(0);
  });

test("off admits nothing and the last window is shortened to the remaining arm budget", async () => {
  const off = harness(); off.disable(); await off.recorder.start(); expect(off.calls).toBe(0);
  const h = harness(1234);
  h.ports.collect = async (work, interval) => { expect(interval).toBe(10000); await work(); return { stackTraces: sample }; };
  await h.recorder.start(); expect(h.sleeps).toEqual([1234]);
});

test("collection and conversion failures release pending gap records and stop retrying", async () => {
  for (const kind of ["collect", "trim"] as const) {
    const h = harness(); let reject!: (error: Error) => void;
    if (kind === "collect") h.ports.collect = () => new Promise((_, fail) => { reject = fail; });
    const run = h.recorder.start(); await turn(); h.time(3000); expect(h.gap()).toBe(true);
    if (kind === "collect") reject(new Error("private diagnostic failure")); else h.finish({ stackTraces: null });
    await run; expect(h.emitted).toEqual([{ status: "unavailable", reason: "capture-failed", phase: kind, code: "UNKNOWN" }]);
    expect(h.gap()).toBe(true);
    expect(h.emitted).toEqual(Array.from({ length: 2 }, () => ({ status: "unavailable", reason: "capture-failed", phase: kind, code: "UNKNOWN" })));
  }
});

test.each(["no-active-window", "arm-expired", "kill-switch", "stopped"] as const)(
  "a long gap without a pending capture logs its reason: %s", async reason => {
    const h = harness(), lines: string[] = [];
    const monitor = createViewerLoopMonitor(line => lines.push(line), h.ports.now, createPerformanceSpans(h.ports.now));
    monitor.setProfiler(h.recorder);
    try {
      if (reason === "arm-expired") { h.time(LOOP_PROFILE_ARM_MS); await h.recorder.start(); }
      else if (reason === "kill-switch") { h.disable(); await h.recorder.start(); }
      else if (reason === "stopped") h.recorder.stop();
      // No collection exists to retain this report, including at the exact threshold.
      if (reason !== "arm-expired") h.time(2010);
      monitor.tick();
      const gap = JSON.parse(lines[0]!.slice("[viewer loop-gap] ".length));
      expect(gap.jsProfile).toEqual({ status: reason === "no-active-window" ? "skipped" : "not-armed", reason });
      expect(h.calls).toBe(0);
    } finally { monitor.stop(); }
  });

test("a gap during the next settings read logs the missing window while sampling resumes", async () => {
  const h = harness(), lines: string[] = [];
  const monitor = createViewerLoopMonitor(line => lines.push(line), h.ports.now, createPerformanceSpans(h.ports.now));
  monitor.setProfiler(h.recorder);
  const done = h.recorder.start(); await turn();
  let release!: (value: boolean) => void;
  let held = true;
  h.ports.enabled = () => held ? new Promise(resolve => { release = value => { held = false; resolve(value); }; }) : Promise.resolve(true);
  h.time(5000); h.finish(); await turn();
  h.time(7010); monitor.tick();
  expect(JSON.parse(lines[0]!.slice("[viewer loop-gap] ".length)).jsProfile).toEqual({ status: "skipped", reason: "no-active-window" });
  release(true); await turn(); expect(h.calls).toBe(2);
  h.ports.enabled = async () => false;
  h.time(12010); h.finish(); await done; monitor.stop();
  expect(h.calls).toBe(2);
});

test("privacy filter rejects outside paths, URL payloads, dynamic names and native frames", () => {
  const marker = "privateSyntheticMarker";
  const bad = [
    { ...frame, sourceURL: path.resolve(root, "../private.ts") },
    { ...frame, sourceURL: path.join(root, "node_modules/package/index.ts") },
    { ...frame, sourceURL: `file://${frame.sourceURL}?message=private` },
    { ...frame, sourceURL: "https://example.invalid/private.ts" },
    { ...frame, name: "message text\nprivate" }, { ...frame, name: "native function" }, { ...frame, name: marker },
    { ...frame, sourceURL: undefined }, { ...frame, line: NaN },
  ];
  expect(trimLoopProfile({ traces: bad.map(value => ({ frames: [value] })) }, root).rows).toEqual([]);
  expect(trimLoopProfile({ traces: [{ frames: [{ ...frame, name: marker }] }] }, root).rows).toEqual([]);
  const recursive = trimLoopProfile({ traces: [{ frames: [frame, frame] }] }, root);
  expect(recursive.rows[0]).toMatchObject({ self: 1, total: 1 });
});

test("columns keep same-line locations distinct and sort ties numerically", () => {
  const result = trimLoopProfile({ traces: [12, 2].map(column => ({ frames: [
    { ...frame, column }, { ...frame, column },
  ] })) }, root);
  expect(result.rows.map(row => ({ column: row.column, self: row.self, total: row.total }))).toEqual([
    { column: 2, self: 1, total: 1 }, { column: 12, self: 1, total: 1 },
  ]);
});

test.each([undefined, null, "2", NaN, Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, 4294967295])(
  "invalid columns are dropped: %s", column => {
    expect(trimLoopProfile({ traces: [{ frames: [{ ...frame, column: column as number }] }] }, root).rows).toEqual([]);
  });

test("sentinel lines are dropped for source files and emitted Viewer chunks", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "loop-profile-sentinel-"));
  const chunkDirectory = path.join(directory, ".next/server/chunks");
  await mkdir(chunkDirectory, { recursive: true });
  const sourceURL = path.join(chunkDirectory, "viewer.js");
  await writeFile(sourceURL, "function emittedViewerLoopOwner(){}");
  try {
    const result = trimLoopProfile({ traces: [{ frames: [
      { ...frame, line: 4294967295 },
      { name: "emittedViewerLoopOwner", sourceURL, line: 4294967295, column: 1 },
    ] }] }, directory);
    expect(result.rows).toEqual([]);
    expect(trimLoopProfile({ traces: [{ frames: [{ ...frame, line: 4294967295 }] }] }, root).rows).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a correctly attributed low-sample profile keeps its frame without a count threshold", () => {
  const result = trimLoopProfile({ traces: Array.from({ length: 119 }, () => ({ frames: [frame] })) }, root);
  expect(result.rows[0]).toMatchObject({ function: "syntheticThreeSecondBlock", file: "src/lib/loopProfiler.fixture.ts", self: 119, total: 119 });
});

test("static names remain attributable beyond the old declaration lookback", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "loop-profile-long-function-"));
  const sourceDirectory = path.join(directory, "src");
  await mkdir(sourceDirectory, { recursive: true });
  const sourceURL = path.join(sourceDirectory, "long.ts");
  const lines = ["function ordinaryLongFunction() {"];
  for (let index = 0; index < 48; index++) lines.push(`  const value${index} = ${index};`);
  lines.push("  return value47;", "}");
  await writeFile(sourceURL, lines.join("\n"));
  try {
    const result = trimLoopProfile({ traces: Array.from({ length: 20 }, () => ({ frames: [
      { name: "ordinaryLongFunction", sourceURL, line: 49, column: 3 },
    ] })) }, directory);
    expect(result.rows[0]).toMatchObject({ function: "ordinaryLongFunction", file: "src/long.ts", line: 49, self: 20, total: 20 });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("static callables from emitted Viewer chunks are retained with repository-relative paths", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "loop-profile-emitted-bundle-"));
  const chunkDirectory = path.join(directory, ".next/server/chunks");
  await mkdir(chunkDirectory, { recursive: true });
  const sourceURL = path.join(chunkDirectory, "viewer.js");
  await writeFile(sourceURL, "function emittedViewerLoopOwner(){for(;;){}};const computed={['privateSyntheticMarker'](){}};");
  try {
    const good = trimLoopProfile({ traces: Array.from({ length: 20 }, () => ({ frames: [
      { name: "emittedViewerLoopOwner", sourceURL, line: 1, column: 1 },
    ] })) }, directory);
    expect(good.rows[0]).toMatchObject({ function: "emittedViewerLoopOwner", file: ".next/server/chunks/viewer.js", line: 1, self: 20, total: 20 });
    const computed = trimLoopProfile({ traces: [{ frames: [
      { name: "privateSyntheticMarker", sourceURL, line: 1, column: 1 },
    ] }] }, directory);
    expect(computed.rows).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("large profiles visit at most 4096 samples and 32 frames with at most 16 retained rows", async () => {
  const source = await namedSource("function", 100);
  try {
    let visits = 0;
    const frames = source.frames.map(value => ({ ...value, get line() { visits++; return value.line; } }));
    const raw = { traces: Array.from({ length: 10000 }, () => ({ frames })) };
    const result = trimLoopProfile(raw, source.directory);
    expect(result.inspectedSamples).toBe(4096); expect(visits).toBeLessThanOrEqual(2 * 4096 * 32 * 3);
    expect(result.rows).toHaveLength(16); expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(LOOP_PROFILE_BYTES);
  } finally { await source.cleanup(); }
});

test("a late hot blocker survives candidate churn and long locations respect the byte cap", async () => {
  const source = await namedSource("cold", 257);
  try {
    const hot = source.frames[256]!;
    const traces = source.frames.slice(0, 256).map(value => ({ frames: [value] }));
    traces.push(...Array.from({ length: 300 }, () => ({ frames: [hot] })));
    expect(trimLoopProfile({ traces }, source.directory).rows[0]).toMatchObject({ function: hot.name, self: 300, total: 300 });
    const large = trimLoopProfile({ traces: Array.from({ length: 16 }, (_, i) => ({ frames: [{
      ...hot, name: `long${i}`, sourceURL: path.join(source.directory, `src/${"x".repeat(650)}${i}.ts`),
    }] })) }, source.directory);
    expect(large.rows.length).toBeLessThan(16);
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(LOOP_PROFILE_BYTES - 512);
  } finally { await source.cleanup(); }
});

async function child(args: string[], directory: string) {
  const home = path.join(directory, "home"), config = path.join(directory, "config"), temp = path.join(directory, "tmp");
  for (const dir of [home, config, temp]) await mkdir(dir, { recursive: true });
  const processChild = Bun.spawn([process.execPath, path.join(import.meta.dir, "loopProfiler.fixture.ts"), ...args], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config, TMPDIR: temp, LLV_STATE_DIR: directory,
      LLV_STATE_OWNER: undefined, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, stdout: "pipe", stderr: "pipe" });
  const deadline = setTimeout(() => processChild.kill("SIGKILL"), 20_000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(processChild.stdout).text(), new Response(processChild.stderr).text(), processChild.exited]);
    expect(stderr).toBe(""); expect(code).toBe(0); return JSON.parse(stdout);
  } finally { clearTimeout(deadline); processChild.kill("SIGKILL"); await processChild.exited; }
}

async function namedSource(prefix: string, count: number) {
  const directory = await mkdtemp(path.join(tmpdir(), "loop-profile-names-"));
  const sourceDirectory = path.join(directory, "src");
  await mkdir(sourceDirectory, { recursive: true });
  const sourceURL = path.join(sourceDirectory, "names.ts");
  const names = Array.from({ length: count }, (_, index) => `${prefix}${index}`);
  await writeFile(sourceURL, names.map(name => `function ${name}() {}`).join("\n"));
  const frames = names.map((name, index) => ({ name, sourceURL, line: index + 1, column: 1 }));
  return { directory, frames, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

test("settings default to thirty minutes and accept the bounded arm duration", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-settings-"));
  try {
    expect(await loopProfilerSettings(dir)).toEqual({ enabled: true, armMs: LOOP_PROFILE_ARM_MS });
    for (const value of ["not json", " ".repeat(513), "null", JSON.stringify({ enabled: true })]) {
      await writeFile(path.join(dir, "loop-profiler.json"), value);
      expect(await loopProfilerSettings(dir)).toEqual({ enabled: true, armMs: LOOP_PROFILE_ARM_MS });
    }
    for (const minutes of [30, 90, 120]) {
      await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({ armMinutes: minutes, enabled: false }));
      expect(await loopProfilerSettings(dir)).toEqual({ enabled: false, armMs: minutes * 60_000 });
      expect(await loopProfilerEnabled(dir)).toBe(false);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("lifetime settings use explicit booleans and finite timestamps with the bounded reader", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-control-"));
  try {
    for (const value of ["null", "invalid", " ".repeat(513), JSON.stringify({ enabled: "false", automatic: "false", manualUntil: "1000000" })]) {
      await writeFile(path.join(dir, "loop-profiler.json"), value);
      expect(await loopProfilerControl(dir)).toEqual({ enabled: true, automatic: true, manualUntil: 0 });
    }
    await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({ enabled: false, automatic: false, manualUntil: 1000000 }));
    expect(await loopProfilerControl(dir)).toEqual({ enabled: false, automatic: false, manualUntil: 1000000 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test.each([29, 121, -1, 0, "90", "privateSyntheticMarker", null, true, {}, []].map(value => [value]))(
  "invalid arm duration logs a fixed refusal and falls back to thirty minutes: %j", async armMinutes => {
    const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-invalid-settings-"));
    try {
      await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({ armMinutes }));
      expect(await child(["settings"], dir)).toEqual({ enabled: true, armMs: LOOP_PROFILE_ARM_MS,
        messages: ["[loop-profiler] invalid armMinutes; expected a number from 30 to 120; using 30 minutes"] });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

test("same-revision restarts arm after a stall and preserve cooldown and storage cap", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-arm-window-"));
  try {
    expect(await child(["claim", dir, "a".repeat(40)], dir)).toBe(true);
    const ledger = await readFile(path.join(dir, "loop-profiler-deploy.json"), "utf8");
    expect(await child(["lifetime", "1000000", "4000"], dir)).toMatchObject({ calls: 0, profiles: 0 });
    expect(await child(["lifetime", "1000000", "6000"], dir)).toMatchObject({ calls: 1, profiles: 1 });
    expect(await child(["lifetime", "1000000", "6000"], dir)).toMatchObject({ calls: 0, profiles: 1 });
    for (let i = 1; i <= 13; i++) {
      expect(await child(["lifetime", String(1000000 + i * (600000 + 6_010)), "6000"], dir))
        .toMatchObject({ calls: 1, profiles: Math.min(i + 1, 12) });
    }
    expect(await readFile(path.join(dir, "loop-profiler-deploy.json"), "utf8")).toBe(ledger);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("cooldown begins at native sampling after delayed admission and survives a process restart", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-delayed-cooldown-"));
  try {
    const firstStart = 1_000_000 + 6_010 + 600_000;
    expect(await child(["lifetime", "1000000", "6000", "late-admission-delay"], dir))
      .toMatchObject({ calls: 1, profiles: 1 });
    const restartDuringCooldown = await child(["lifetime", String(firstStart + 6_010), "6000"], dir);
    expect(restartDuringCooldown).toMatchObject({ calls: 0, profiles: 1 });
    const restartAfterCooldown = await child(["lifetime", String(firstStart + 600_000), "6000"], dir);
    expect(restartAfterCooldown).toMatchObject({ calls: 1, profiles: 2 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a ninety-minute window still rechecks the kill switch and cannot extend its deadline", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-kill-switch-"));
  try {
    const settingsFile = path.join(dir, "loop-profiler.json");
    await writeFile(settingsFile, JSON.stringify({ armMinutes: 90 }));
    const { armMs } = await loopProfilerSettings(dir);
    const h = harness(armMs);
    h.ports.enabled = () => loopProfilerEnabled(dir);
    // Use an explicit handshake because settings are read through the filesystem.
    let collected!: () => void;
    const ready = new Promise<void>(resolve => { collected = resolve; });
    const collect = h.ports.collect;
    h.ports.collect = (work, interval) => { collected(); return collect(work, interval); };
    const run = h.recorder.start(); await ready;
    await writeFile(settingsFile, JSON.stringify({ armMinutes: 120, enabled: false }));
    h.time(31 * 60_000); h.finish(); await run;
    expect(h.calls).toBe(1);
    expect(h.gap()).toBe(true);
    expect(h.emitted).toEqual([{ status: "not-armed", reason: "kill-switch" }]);
    h.time(armMs); h.gap();
    expect(h.emitted[1]).toEqual({ status: "not-armed", reason: "arm-expired" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("fresh processes cannot renew a consumed deploy budget; runtime host never claims it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-restart-"));
  try {
    expect(await loopProfilerEnabled(dir)).toBe(true);
    for (const value of ["not json", JSON.stringify({ enabled: "false" }), " ".repeat(513), JSON.stringify({ enabled: true })]) {
      await writeFile(path.join(dir, "loop-profiler.json"), value); expect(await loopProfilerEnabled(dir)).toBe(true);
    }
    await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({ enabled: false }));
    expect(await loopProfilerEnabled(dir)).toBe(false);
    await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({ enabled: true }));
    expect(await child(["host", dir], dir)).toBe(true);
    expect(await readdir(dir)).not.toContain("loop-profiler-deploy.json");
    expect(await child(["claim", dir, "a".repeat(40)], dir)).toBe(true);
    const original = await readFile(path.join(dir, "loop-profiler-deploy.json"), "utf8");
    expect(await child(["claim", dir, "a".repeat(40)], dir)).toBe(false);
    expect(await readFile(path.join(dir, "loop-profiler-deploy.json"), "utf8")).toBe(original);
    expect(await child(["claim", dir, "b".repeat(40)], dir)).toBe(true);
    const contenders = await Promise.all([child(["claim", dir, "c".repeat(40)], dir), child(["claim", dir, "c".repeat(40)], dir)]);
    expect(contenders.filter(Boolean)).toHaveLength(1);
    await writeFile(path.join(dir, "loop-profiler-deploy.json"), "malformed");
    expect(await child(["claim", dir, "c".repeat(40)], dir)).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("explicit enabled:false suppresses serving capture without consuming a deploy claim", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-off-"));
  try {
    const lines: string[] = await child(["disabled"], dir);
    expect(lines.some(line => line.includes('"jsProfile"'))).toBe(false);
    expect(await readdir(dir)).not.toContain("loop-profiler-deploy.json");
    expect(await readdir(dir)).not.toContain("loop-profiler-captures.json");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("running serving adapter notices a manual switch after a disabled start and expires it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-manual-switch-"));
  try {
    await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({ enabled: false }));
    const result = await child(["lifetime", "1000000", "4000", "manual-switch"], dir);
    expect(result).toMatchObject({ calls: 1, profiles: 1 });
    expect(result.reasons).toEqual(["kill-switch", "armed-manual", "cooldown", "automatic-disabled"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test.each([
  ["late-kill", "kill-switch"], ["late-automatic-off", "automatic-disabled"], ["late-manual-expiry", "manual-expired"],
  ["late-admission-kill", "kill-switch"], ["late-admission-automatic-off", "automatic-disabled"],
  ["late-admission-manual-expiry", "manual-expired"],
])("serving rechecks %s after its last asynchronous admission", async (scenario, reason) => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-late-control-"));
  try {
    if (!scenario?.includes("automatic-off")) {
      await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({ automatic: false, manualUntil: 1_030_000 }));
    }
    const result = await child(["lifetime", "1000000", "6000", scenario!], dir);
    expect(result).toMatchObject({ calls: 0, profiles: 0 });
    expect(result.reasons).toContain(reason);
    await writeFile(path.join(dir, "loop-profiler.json"), JSON.stringify({}));
    expect(await child(["lifetime", "1000000", "6000"], dir)).toMatchObject({ calls: 1, profiles: 1 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("manual capture names a Bun main-thread three-second block on its actual loop-gap record", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-native-"));
  try {
    const lines: string[] = await child(["native"], dir);
    const gaps = lines.filter(line => line.startsWith("[viewer loop-gap] ")).map(line => JSON.parse(line.slice("[viewer loop-gap] ".length)));
    const gap = gaps.find(row => row.gapMs >= 2000);
    expect(gap?.jsProfile?.status).toBe("captured");
    expect(gap.operations.some((op: { name: string }) => op.name === "loop-profiler.collect")).toBe(true);
    const target = gap.jsProfile.frames.rows.find((row: { function: string }) => row.function === "syntheticThreeSecondBlock");
    expect(target).toMatchObject({ file: "src/lib/loopProfiler.fixture.ts" });
    expect(target.line).toBeGreaterThan(0);
    expect(Number.isSafeInteger(target.column) && target.column > 0).toBe(true);
    expect(Number.isSafeInteger(target.self) && target.self >= 0).toBe(true);
    expect(Number.isSafeInteger(target.total) && target.total >= target.self).toBe(true);
    expect(target.total).toBeLessThanOrEqual(gap.jsProfile.frames.inspectedSamples);
    expect(Buffer.byteLength(JSON.stringify(gap.jsProfile))).toBeLessThanOrEqual(LOOP_PROFILE_BYTES);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 25_000);

test("production bundle block is named on its correlated loop-gap record", async () => {
  if (process.env.LLV_LOOP_PROFILER_COMPILED_TEST !== "1") return;
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-compiled-"));
  try {
    const lines: string[] = await child(["native-compiled"], dir);
    const gaps = lines.filter(line => line.startsWith("[viewer loop-gap] ")).map(line => JSON.parse(line.slice("[viewer loop-gap] ".length)));
    const gap = gaps.find(row => row.gapMs >= 2000);
    expect(gap?.jsProfile?.status).toBe("captured");
    const target = gap.jsProfile.frames.rows.find((row: { file: string }) => row.file.startsWith(".next/server/"));
    expect(target).toBeDefined();
    expect(target.function).toMatch(/^[A-Za-z_$][\w$]{0,95}$/);
    expect(target.line).toBeGreaterThan(0);
    expect(Number.isSafeInteger(target.column) && target.column > 0).toBe(true);
    expect(target.self).toBeGreaterThan(100);
    expect(target.total).toBeGreaterThanOrEqual(target.self);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 25_000);

test("runtime computed method keys never appear in a native loop-gap profile", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loop-profile-computed-key-"));
  try {
    const lines: string[] = await child(["native-computed"], dir);
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain("privateSyntheticMarker");
    const gaps = lines.filter(line => line.startsWith("[viewer loop-gap] ")).map(line => JSON.parse(line.slice("[viewer loop-gap] ".length)));
    const gap = gaps.find(row => row.gapMs >= 2000);
    expect(gap?.jsProfile?.status).toBe("captured");
    expect(gap.jsProfile.frames.rows.some((row: { function: string }) => row.function === "privateSyntheticMarker")).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 25_000);

/* Native leaves as the engine reports them: no script location, a category. */
const native = (name: string, category = "Unknown Executable") => ({ name, line: 4294967295, column: 4294967295, category });
const chunk = path.join(root, ".next/server/chunks/57539.js");
const caller = (line: number, column: number) => ({ name: "anything", sourceURL: chunk, line, column, category: "DFG" });

test("a gap shorter than two seconds carries where the sampled time went, without reading sources", async () => {
  const h = harness(5000); const done = h.recorder.start(); await turn(); h.time(5000);
  expect(h.gap(0, 5000, 600)).toBe(true);
  expect(h.gap(0, 5000, 3000)).toBe(true);
  h.finish({ stackTraces: { traces: [
    ...Array.from({ length: 6 }, () => ({ frames: [native("structuredClone"), caller(1, 4411)] })),
    ...Array.from({ length: 3 }, () => ({ frames: [native("parse"), caller(1, 90210)] })),
    { frames: [frame] },
  ] } });
  await done;
  const [short, long] = h.emitted as Extract<LoopGapProfile, { status: "captured" }>[];
  expect(short).toMatchObject({ status: "captured", from: 0, to: 5000, intervalUs: 10000 });
  expect(short!.frames).toBeUndefined();
  expect(short!.categories).toEqual({ samples: 10, inspectedSamples: 10, native: [["structuredClone", 6], ["parse", 3]], regexp: 0, script: 1, empty: 0,
    files: [["src/lib/loopProfiler.fixture.ts", 1]],
    callers: [{ native: "structuredClone", positions: [[".next/server/chunks/57539.js:1:4411", 6]] },
      { native: "parse", positions: [[".next/server/chunks/57539.js:1:90210", 3]] }] });
  expect(long!.categories).toEqual(short!.categories);
  expect(long!.frames!.rows[0]).toMatchObject({ function: "syntheticThreeSecondBlock" });
  expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(LOOP_PROFILE_BYTES);
});

test("short gaps are bounded per window and never add a field when no window can serve them", async () => {
  const idle = harness(5000);
  expect(idle.gap(0, 100, 600)).toBe(false);
  expect(idle.emitted).toEqual([]);
  const h = harness(5000); const done = h.recorder.start(); await turn(); h.time(5000);
  expect(h.gap(6000, 6600, 600)).toBe(false);
  for (let i = 0; i < 8; i++) expect(h.gap(0, 5000, 600)).toBe(true);
  expect(h.gap(0, 5000, 600)).toBe(true);
  expect(h.emitted).toEqual([{ status: "skipped", reason: "pending-limit" }]);
  // A full set of short gaps leaves room for the long ones.
  for (let i = 0; i < 4; i++) expect(h.gap(0, 5000, 2000)).toBe(true);
  h.finish(); await done;
  expect(h.emitted.filter(row => row.status === "captured")).toHaveLength(12);
});

test("the histogram names only listed native functions and repository files", () => {
  const lessonPattern = "/(?:alpha-private-lesson|beta)/giu";
  const outside = path.join(path.dirname(root), "elsewhere-private", "tool.js");
  const categories = categorizeLoopProfile({ traces: [
    { frames: [{ name: lessonPattern, line: 4294967295, column: 4294967295, category: "RegExp" }, caller(3, 9)] },
    { frames: [native(lessonPattern)] },
    { frames: [native("computedPrivateName"), { name: "x", sourceURL: outside, line: 2, column: 2 }] },
    { frames: [native("all"), { name: "x", sourceURL: `${chunk}?token=private`, line: 2, column: 2 }] },
    { frames: [{ name: "run", sourceURL: outside, line: 5, column: 5 }] },
    { frames: [{ name: "handler", sourceURL: path.join(root, "node_modules/next/dist/server.js"), line: 5, column: 5 }] },
    { frames: [{ name: "handler", sourceURL: chunk, line: 5, column: 5 }] },
    { frames: [] },
  ] }, root);
  expect(categories).toEqual({ samples: 8, inspectedSamples: 8, native: [["all", 1], ["other", 1]], regexp: 2, script: 3, empty: 1,
    files: [["elsewhere", 2], [".next/server/chunks/57539.js", 1]],
    callers: [{ native: "all", positions: [["elsewhere", 1]] }, { native: "other", positions: [["elsewhere", 1]] }] });
  const text = JSON.stringify(categories);
  for (const hidden of ["private", "alpha", "token", path.dirname(root)]) expect(text).not.toContain(hidden);
});

test("a native call made through a Bun module is credited to the repository frame that made it", () => {
  const sqlite = (line: number) => ({ name: "[prepareOwned]", sourceURL: "bun:sqlite", line, column: 37, category: "Baseline" });
  const categories = categorizeLoopProfile({ traces: [
    { frames: [native("prepare"), sqlite(330), { ...sqlite(347), name: "query" }, caller(2, 11833)] },
    { frames: [native("prepare"), sqlite(330), caller(2, 11833)] },
    { frames: [native("run"), { name: "run", sourceURL: "node:sqlite", line: 1, column: 1 }, caller(7, 70)] },
    { frames: [native("prepare"), sqlite(330)] },
  ] }, root);
  expect(categories.callers).toEqual([
    { native: "prepare", positions: [[".next/server/chunks/57539.js:2:11833", 2], ["elsewhere", 1]] },
    { native: "run", positions: [[".next/server/chunks/57539.js:7:70", 1]] },
  ]);
  expect(JSON.stringify(categories)).not.toContain("sqlite");
});

const sourceFrame = (file: string, name: string, line: number, column: number) =>
  ({ ...caller(line, column), name, sourceURL: path.join(root, "src/lib", file) });
const readForward = "delegatusReadAttributionForward";
const performanceSync = "delegatusPerformanceSync";
const sqliteFrame = "delegatusSqliteInstrumentation";

// Replayed from the Bun 1.4.0 source and SWC probes used to review caller attribution.
test("snapshot work keeps its source position across deeper instrumentation wrappers", () => {
  const categories = categorizeLoopProfile({ traces: [{ frames: [native("sort"),
    sourceFrame("readAttribution.ts", "snapshot", 295, 22),
    sourceFrame("stallReviewProbe.ts", "snapshot", 38, 39),
    sourceFrame("readAttribution.ts", readForward, 257, 20),
    sourceFrame("readAttribution.ts", readForward, 257, 20),
    sourceFrame("performanceSpans.ts", performanceSync, 96, 36)] }] }, root);
  expect(categories.callers).toEqual([
    { native: "sort", positions: [["src/lib/readAttribution.ts:295:22", 1]] },
  ]);
});

test("synchronous instrumentation credits native work to the application with recording on and off", () => {
  const parse = [native("parse"), native("bound parse")];
  const app = sourceFrame("stallReviewTwoWrappers.ts", "syncValue", 21, 37);
  const categories = categorizeLoopProfile({ traces: [
    { frames: [...parse,
      sourceFrame("readAttribution.ts", readForward, 257, 20),
      sourceFrame("performanceSpans.ts", performanceSync, 96, 36), app] },
    { frames: [...parse, app] },
    { frames: [...parse,
      { ...caller(1, 36), name: readForward },
      { ...caller(1, 53), name: performanceSync },
      { ...caller(2, 11), name: "sync" }] },
  ] }, root);
  expect(categories.callers).toEqual([
    { native: "parse", positions: [["src/lib/stallReviewTwoWrappers.ts:21:37", 2], [".next/server/chunks/57539.js:2:11", 1]] },
  ]);
});

test("SQLite JSON parsing is credited to the row reader through instrumentation", () => {
  const decode = sourceFrame("stallReviewProbe.ts", "decodeValue", 19, 34);
  const parse = [native("parse"), native("bound parse")];
  const categories = categorizeLoopProfile({ traces: [
    { frames: [...parse, sourceFrame("readAttribution.ts", readForward, 257, 20), decode] },
    { frames: [...parse, decode] },
    { frames: [...parse, { ...caller(1, 203), name: readForward },
      { ...caller(1, 403), name: sqliteFrame }, caller(5, 48)] },
    { frames: [...parse, sourceFrame("sqliteReadAttribution.ts", sqliteFrame, 144, 26)] },
  ] }, root);
  expect(categories.callers).toEqual([
    { native: "parse", positions: [["src/lib/stallReviewProbe.ts:19:34", 2], [".next/server/chunks/57539.js:5:48", 1], ["elsewhere", 1]] },
  ]);
});

test("minified SQLite wrappers leave the same caller as a direct native call", async () => {
  const { Database } = await import("bun:sqlite");
  const { loadBindings, transform, minify } = await import("next/dist/build/swc");
  await loadBindings();
  const filename = path.join(import.meta.dir, "sqliteReadAttribution.ts");
  const js = await transform(await readFile(filename, "utf8"), {
    filename, jsc: { parser: { syntax: "typescript" }, target: "es2022" }, module: { type: "es6" },
  });
  const code = js.code.replace(/from "([.][^"]+)"/g, (_match: string, specifier: string) =>
    `from ${JSON.stringify(path.resolve(import.meta.dir, specifier))}`);
  const compiled = await minify(code, { module: true, compress: { inline: 2 }, mangle: true });
  const dir = await mkdtemp(path.join(tmpdir(), "sqlite-frames-"));
  const db = new Database(":memory:");
  try {
    const file = path.join(dir, "sqlite.mjs");
    await writeFile(file, compiled.code);
    const sqlite: typeof import("./sqliteReadAttribution") = await import(file);
    sqlite.observeSqlite(db, "registry");
    db.run("CREATE TABLE rows (value_json TEXT)");
    const insert = db.prepare("INSERT INTO rows VALUES (?)");
    insert.run("42");
    const rows = db.query<{ value_json: string }, []>("SELECT value_json FROM rows");
    expect(sqlite.parseSqliteJson(rows.get()!.value_json, db)).toBe(42);
    expect(rows.all()).toHaveLength(1);

    // A real application function can have the same short name as a former wrapper.
    const app = { ...caller(1, 900), name: "q" };
    for (const [name, wrapper] of [["parse", sqlite.parseSqliteJson], ["all", rows.all],
      ["get", rows.get], ["run", insert.run], ["run", db.run]] as const) {
      const categories = categorizeLoopProfile({ traces: [
        { frames: [native(name), { ...caller(1, 100), name: readForward },
          { ...caller(1, 200), name: wrapper.name }, app] },
        { frames: [native(name), app] },
      ] }, root);
      expect(categories.callers).toEqual([{ native: name, positions: [[".next/server/chunks/57539.js:1:900", 2]] }]);
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SWC SQLite samples cross forwarding calls and keep the bookkeeping caller", () => {
  const emitted = (name: string, column: number) => ({ ...caller(58, column), name,
    sourceURL: path.join(root, ".next/server/stallReviewSWC.js") });
  const all = emitted("eS", 17810);
  const categories = categorizeLoopProfile({ traces: [
    { frames: [native("all"), native("bound #allNoArgs"), emitted(readForward, 2470), all] },
    { frames: [native("get"), emitted("", 3426), emitted(readForward, 4713), all] },
    { frames: [native("next"), native("bound next"), emitted(readForward, 2470),
      emitted(sqliteFrame, 14731), emitted(sqliteFrame, 16584), emitted("ex", 17920)] },
  ] }, root);
  expect(categories.callers).toEqual([
    { native: "all", positions: [[".next/server/stallReviewSWC.js:58:17810", 1]] },
    { native: "get", positions: [[".next/server/stallReviewSWC.js:58:3426", 1]] },
    { native: "next", positions: [[".next/server/stallReviewSWC.js:58:17920", 1]] },
  ]);
});

test("SQLite prepare passes through Bun and compiled SQLite instrumentation", () => {
  const categories = categorizeLoopProfile({ traces: [
    { frames: [native("prepare"),
      { ...caller(347, 37), name: "prepare", sourceURL: "bun:sqlite" },
      { ...caller(1, 215), name: "delegatusSqliteInstrumentation" },
      { ...caller(1, 307), name: readForward },
      { ...caller(1, 418), name: "delegatusSqliteInstrumentation" }, caller(7, 12)] },
  ] }, root);
  expect(categories.callers).toEqual([{ native: "prepare", positions: [[".next/server/chunks/57539.js:7:12", 1]] }]);
});

test("the histogram stays within its byte budget for many files and callers", () => {
  const traces = Array.from({ length: 6000 }, (_, i) => i % 2
    ? { frames: [native(["structuredClone", "parse", "all", "stringify", "get"][i % 5]!), { name: "f", sourceURL: path.join(root, `.next/server/chunks/${"c".repeat(180)}${i % 300}.js`), line: 1, column: i + 1 }] }
    : { frames: [{ name: "f", sourceURL: path.join(root, `.next/server/chunks/${"d".repeat(180)}${i % 300}.js`), line: 1, column: 1 }] });
  const categories = categorizeLoopProfile({ traces }, root);
  expect(categories.inspectedSamples).toBe(4096);
  expect(Buffer.byteLength(JSON.stringify(categories))).toBeLessThanOrEqual(2048);
  expect(categories.native.map(row => row[0]).sort()).toEqual(["all", "get", "parse", "stringify", "structuredClone"]);
});

test("the real sampler names a block spent copying and parsing", async () => {
  const { profile } = await import("bun:jsc");
  const rows = Array.from({ length: 4000 }, (_, i) => ({ i, text: `row ${i}`, nested: { list: [i, i + 1], flag: true } }));
  const encoded = JSON.stringify(rows);
  const raw = await profile(() => {
    const until = performance.now() + 700;
    let total = 0;
    while (performance.now() < until) total += structuredClone(rows).length + JSON.parse(encoded).length;
    return total;
  }, 1000) as unknown as { stackTraces: LoopProfile };
  const categories = categorizeLoopProfile(raw.stackTraces, root);
  const named = new Map(categories.native as [string, number][]);
  expect(categories.inspectedSamples).toBeGreaterThan(50);
  expect((named.get("structuredClone") ?? 0) + (named.get("parse") ?? 0)).toBeGreaterThan(categories.inspectedSamples * 0.6);
  expect(named.get("structuredClone") ?? 0).toBeGreaterThan(0);
  expect(named.get("parse") ?? 0).toBeGreaterThan(0);
  expect(categories.callers.find(row => row.native === "structuredClone")!.positions[0]![0]).toMatch(/^src\/lib\/loopProfiler\.test\.ts:\d+:\d+$/);
});

test("route chunks with dynamic segments and groups keep their own file", () => {
  const route = path.join(root, ".next/server/app/(board)/tasks/[id]/page.js");
  const source = path.join(root, "src/app/(board)/tasks/[id]/page.tsx");
  const categories = categorizeLoopProfile({ traces: [
    { frames: [{ name: "f", sourceURL: route, line: 1, column: 7 }] },
    { frames: [native("structuredClone"), { name: "f", sourceURL: source, line: 12, column: 3 }] },
    { frames: [{ name: "f", sourceURL: path.join(root, ".next/server/app/(board)/../../../../outside.js"), line: 1, column: 1 }] },
    { frames: [{ name: "f", sourceURL: path.join(root, ".next/server/app/[id]/node_modules/x.js"), line: 1, column: 1 }] },
  ] }, root);
  expect(categories.files).toEqual([["elsewhere", 2], [".next/server/app/(board)/tasks/[id]/page.js", 1]]);
  expect(categories.callers).toEqual([{ native: "structuredClone", positions: [["src/app/(board)/tasks/[id]/page.tsx:12:3", 1]] }]);
});

test("a long gap with full frames and a full histogram stays within the record budget", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "loop-profile-budget-"));
  try {
    // Long locations fill the frames' own budget, so the histogram has to be made room for.
    const deep = `src/${Array.from({ length: 6 }, (_, i) => `${"deeply-nested-folder-".repeat(2)}${i}`).join("/")}`;
    await mkdir(path.join(directory, deep), { recursive: true });
    const names = Array.from({ length: 40 }, (_, i) => `blockingFunctionWithALongDescriptiveName${i}`);
    const wide = path.join(directory, deep, "wide.ts");
    await writeFile(wide, names.map(name => `function ${name}() {}`).join("\n"));
    const long = (i: number) => path.join(directory, `.next/server/chunks/${"segment-".repeat(18)}${i % 40}.js`);
    const traces = [
      ...Array.from({ length: 2000 }, (_, i) => ({ frames: [{ name: names[i % 40]!, sourceURL: wide, line: i % 40 + 1, column: 1 }] })),
      ...Array.from({ length: 2000 }, (_, i) => ({ frames: [native(["structuredClone", "parse", "all", "get", "run", "set", "has", "stringify"][i % 8]!),
        { name: "f", sourceURL: long(i), line: 1, column: i + 1 }] })),
    ];
    const h = harness(5000); h.ports.root = directory;
    const done = h.recorder.start(); await turn(); h.time(5000);
    expect(h.gap(0, 5000, 3000)).toBe(true);
    h.finish({ stackTraces: { traces } }); await done;
    const [record] = h.emitted as Extract<LoopGapProfile, { status: "captured" }>[];
    expect(record!.frames!.rows.length).toBeGreaterThan(0);
    // The fixture is large enough to need the cut: frames and histogram at their own limits pass the budget.
    expect(Buffer.byteLength(JSON.stringify(trimLoopProfile({ traces }, directory))) + Buffer.byteLength(JSON.stringify(record!.categories)))
      .toBeGreaterThan(LOOP_PROFILE_BYTES);
    expect(record!.categories!.native.length).toBe(8);
    expect(Buffer.byteLength(JSON.stringify(record!.categories))).toBeGreaterThan(1500);
    expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(LOOP_PROFILE_BYTES);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a native name shared by several built-ins keeps its callers below the busiest four", () => {
  const busy = ["structuredClone", "stringify", "split", "replace", "sort"];
  const traces = [
    ...busy.flatMap((name, rank) => Array.from({ length: 10 - rank }, () => ({ frames: [native(name), caller(1, rank + 1)] }))),
    { frames: [native("get"), caller(1, 700)] },
    { frames: [native("toLowerCase"), caller(1, 800)] },
  ];
  const named = categorizeLoopProfile({ traces }, root).callers.map(row => row.native);
  expect(named).toEqual(["structuredClone", "stringify", "split", "replace", "get"]);
});
