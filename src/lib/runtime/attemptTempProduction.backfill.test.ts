import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { AttemptTempStore } from "./attemptTempRetention";
import * as attemptTempFilesystem from "./attemptTempFilesystem";
import { measureAttemptAllocation, measureAttemptAllocations } from "./attemptTempFilesystem";
import { attemptScratchAuthority as attemptTempAuthority, backfillAttemptTempRetention, runAttemptTempSweep } from "./attemptTempProduction";
import { finishedLane } from "./attemptTempRetention.testSupport";
import { savePipelines } from "../pipelines/store";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { ATTEMPT_TEMP_REPLY_MARGIN_MS, sweepMonotonicNow, withAttemptTempDeadline } from "./attemptTempDeadline";

const roots: string[] = [], NOW = Date.parse("2035-01-15T00:00:00Z");
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-backfill-")); roots.push(root);
  const filename = path.join(root, "attempt-temp.sqlite"), store = new AttemptTempStore(filename);
  const pipeline = finishedLane(root, "2035-01-14T00:00:00Z"); savePipelines([pipeline]);
  const make = (name: string) => {
    const directory = path.join(root, `llv-stage-${name}`); fs.mkdirSync(directory);
    store.register({ directory, pipelineId: pipeline.id, launchId: name, retainUntilClose: true, createdAt: NOW - 1 });
    return directory;
  };
  const legacyRelease = (directory: string) => {
    const db = new Database(filename);
    try { db.query("UPDATE roots SET released=1 WHERE directory=?").run(directory); }
    finally { db.close(); }
  };
  return { root, filename, store, pipeline, make, legacyRelease };
}

const MiB = 1024 ** 2;
function allocationFixture(names: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "allocation-fault-")); roots.push(root);
  const previous = process.env.LLV_STATE_DIR, clock = spyOn(Date, "now").mockReturnValue(NOW);
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const lane = finishedLane(root, "2035-01-14T00:00:00Z"); lane.state = "running"; savePipelines([lane]);
  const store = new AttemptTempStore();
  const directories = names.map(name => {
    const directory = statePath("scratch", `llv-stage-${name}`);
    fs.mkdirSync(directory, { recursive: true });
    store.register({ directory, pipelineId: lane.id, launchId: name, retainUntilClose: false, createdAt: NOW - 61_000 });
    return directory;
  });
  const tick = (at: number, cap = 10 * MiB, budget = 5000) => {
    clock.mockReturnValue(at);
    return withAttemptTempDeadline(sweepMonotonicNow() + budget + ATTEMPT_TEMP_REPLY_MARGIN_MS, () =>
      runAttemptTempSweep({ scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true, availableBytes: () => 412e9 },
        { NODE_ENV: "test", LLV_TEMP_SWEEP: "on", LLV_ATTEMPT_TEMP_CAP_BYTES: String(cap) }));
  };
  const close = () => {
    store.close(); clock.mockRestore(); closeAgentRegistryForTests(); savePipelines([]);
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  };
  return { root, store, directories, tick, close };
}

// Apply the same per-operand fault to the native utility and the owned walker.
// Healthy operands use the real filesystem, including real allocation and links.
function faultAllocation(root: string, operand: string, fault: "stall" | "unreadable") {
  const bin = path.join(root, "bin"), preload = path.join(root, "allocation-preload.ts");
  fs.mkdirSync(bin);
  const realDu = Bun.which("du")!;
  fs.writeFileSync(path.join(bin, "du"), `#!/bin/sh
shift 2
for operand do
  if [ "$operand" = "$FIXTURE_ALLOCATION_OPERAND" ]; then
    ${fault === "stall" ? "exec sleep 30" : `echo "du: cannot read directory '$operand': Permission denied" >&2; exit 1`}
  fi
  "${realDu}" -skx -- "$operand" || exit
done
`, { mode: 0o700 });
  fs.writeFileSync(preload, `import fs from "node:fs";
const opendir = fs.opendirSync;
const stalled = fs.realpathSync(process.env.FIXTURE_ALLOCATION_OPERAND);
fs.opendirSync = (directory, ...args) => {
  if (fs.realpathSync(directory) === stalled) {
    ${fault === "stall" ? "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);" :
      'throw Object.assign(new Error("Permission denied"), { code: "EACCES" });'}
  }
  return opendir(directory, ...args);
};`);
  const bindings = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, FIXTURE_ALLOCATION_OPERAND: operand,
    BUN_OPTIONS: [process.env.BUN_OPTIONS, `--preload=${preload}`].filter(Boolean).join(" ") };
  const previous = Object.fromEntries(Object.keys(bindings).map(name => [name, process.env[name]]));
  Object.assign(process.env, bindings);
  return () => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } };
}

test.skipIf(process.platform === "win32").each([0, 1])("persistent allocation timeout in operand %i leaves the other root measurable", async slowIndex => {
  const f = allocationFixture(["timeout-a", "timeout-b"]);
  const slow = f.directories[slowIndex]!, healthy = f.directories[1 - slowIndex]!;
  const payload = path.join(healthy, "payload");
  fs.writeFileSync(payload, Buffer.alloc(MiB, 1));
  const restore = faultAllocation(f.root, slow, "stall");
  try {
    await f.tick(NOW, 10 * MiB, 750);
    expect(f.store.owner(slow)?.measuredAt).toBe(0);
    if (slowIndex === 1) expect(f.store.owner(healthy)?.bytes).toBeGreaterThanOrEqual(MiB);
    fs.appendFileSync(payload, Buffer.alloc(MiB, 2));
    await f.tick(NOW + 61_000, 10 * MiB, 750);
    expect(f.store.owner(healthy)?.bytes).toBeGreaterThanOrEqual(2 * MiB);
    expect(f.store.owner(healthy)?.measuredAt).toBeGreaterThanOrEqual(NOW + 61_000);
    expect(f.store.owner(slow)?.measuredAt).toBe(0);
  } finally { restore(); f.close(); }
}, 15_000);

test.skipIf(process.platform === "win32")("partial allocation retries charge a shared inode once until its physical allocation grows", async () => {
  const f = allocationFixture(["linked-a", "linked-b"]);
  const [first, second] = f.directories as [string, string];
  const payload = path.join(second, "payload");
  fs.writeFileSync(payload, Buffer.alloc(8 * MiB, 3)); fs.linkSync(payload, path.join(first, "payload"));
  try {
    expect((await f.tick(NOW))?.overCapBytes).toBe(0);
    const restore = faultAllocation(f.root, first, "unreadable");
    try {
      expect((await f.tick(NOW + 61_000))?.overCapBytes).toBe(0);
      expect(f.store.owner(second)?.measuredAt).toBeGreaterThanOrEqual(NOW + 61_000);
      expect((await f.tick(NOW + 122_000))?.overCapBytes).toBe(0);
      fs.appendFileSync(payload, Buffer.alloc(4 * MiB, 4));
      expect((await f.tick(NOW + 183_000))?.overCapBytes).toBeGreaterThan(0);
      expect(f.store.bytes()).toBeLessThan(13 * MiB);
    } finally { restore(); }
  } finally { f.close(); }
});

test.each(["before measurement", "before commit"] as const)("a root swapped %s keeps its prior sample while other results commit", async cut => {
  const f = allocationFixture(["swap-a", "swap-b"]);
  const [swapped, healthy] = f.directories as [string, string];
  const original = path.join(f.root, "original"), realMeasure = attemptTempFilesystem.measureAttemptAllocations;
  f.store.measure(swapped, 4096, NOW - 61_000);
  fs.writeFileSync(path.join(healthy, "payload"), Buffer.alloc(MiB, 5));
  const measurement = spyOn(attemptTempFilesystem, "measureAttemptAllocations").mockImplementation(async (...args) => {
    const observed = cut === "before commit" ? await realMeasure(...args) : undefined;
    fs.renameSync(swapped, original);
    fs.mkdirSync(swapped);
    fs.writeFileSync(path.join(swapped, "replacement"), Buffer.alloc(2 * MiB, 6));
    return observed ?? realMeasure(...args);
  });
  try {
    await f.tick(NOW);
    expect(f.store.owner(swapped)).toMatchObject({ bytes: 4096, measuredAt: NOW - 61_000 });
    expect(f.store.owner(healthy)?.bytes).toBeGreaterThanOrEqual(MiB);
  } finally { measurement.mockRestore(); f.close(); }
});

test.each(["closed", "completed"] as const)("release immediately records the %s lane deadline", async state => {
  const f = fixture(); f.pipeline.state = state; savePipelines([f.pipeline]);
  const directory = f.make("released");
  try {
    f.store.release(directory);
    const authority = await attemptTempAuthority(f.store.owner(directory)!, undefined, () => NOW);
    expect(f.store.retentionExpiry(directory)).toBe(authority.expiresAt!);
    expect(authority.state).toBe("closed");
  } finally { f.store.close(); }
});

test("one production allocation page measures nested probe copies beyond the first forty roots", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "allocation-page-")); roots.push(root);
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const store = new AttemptTempStore();
  const clock = spyOn(Date, "now").mockReturnValue(NOW + 61_000);
  try {
    const lane = finishedLane(root, "2035-01-14T00:00:00Z");
    lane.state = "running";
    savePipelines([lane]);
    const scratch = path.join(process.env.LLV_STATE_DIR, "scratch");
    const directories = Array.from({ length: 41 }, (_, index) => path.join(scratch, `llv-stage-${String(index).padStart(6, "0")}`));
    for (const [index, directory] of directories.entries()) {
      fs.mkdirSync(directory, { recursive: true });
      store.register({ directory, pipelineId: lane.id, launchId: `allocation-${index}`, retainUntilClose: false, createdAt: NOW - 1000 });
      store.measure(directory, 4096, NOW - (index === 40 ? 0 : 1000));
    }
    const live = directories.at(-1)!;
    const MiB = 1024 ** 2;
    const copies = [
      { file: path.join(live, "probe-a", "state", "registry.sqlite"), bytes: 24 * MiB },
      { file: path.join(live, "probe-b", "state", "registry.sqlite"), bytes: 24 * MiB },
      { file: path.join(live, "probe-b", "checkout", "objects"), bytes: 16 * MiB },
    ];
    for (const { file, bytes } of copies) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.alloc(bytes, 1));
    }
    const bytes = copies.reduce((total, copy) => total + copy.bytes, 0);
    const report = await runAttemptTempSweep({
      scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true, availableBytes: () => 412e9,
    }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on", LLV_ATTEMPT_TEMP_CAP_BYTES: String(bytes / 2) });
    expect(report?.overCapBytes).toBeGreaterThan(0);
    expect(store.bytes()).toBeGreaterThanOrEqual(bytes);
    expect(store.owner(live)?.measuredAt).toBeGreaterThanOrEqual(NOW + 61_000);
    expect(store.owner(live)?.measuredAt).toBeLessThan(NOW + 62_000);
    expect(store.owner(live)?.bytes).toBeGreaterThanOrEqual(bytes);
    for (const { file, bytes } of copies) expect(fs.statSync(file).size).toBe(bytes);
  } finally {
    clock.mockRestore();
    store.close();
    closeAgentRegistryForTests();
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
  }
});

test("a slow earlier root cannot hide a live allocation past the next bounded page", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "allocation-slow-first-")); roots.push(root);
  const priorState = process.env.LLV_STATE_DIR, priorCap = process.env.LLV_ATTEMPT_TEMP_CAP_BYTES;
  process.env.LLV_STATE_DIR = path.join(root, "state"); process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = String(4 * 1024 ** 2);
  const now = Date.parse("2035-01-15T00:00:00Z"), clock = spyOn(Date, "now").mockImplementation(() => now), MiB = 1024 ** 2;
  const lane = finishedLane(root, "2035-01-14T00:00:00Z"); lane.state = "running"; savePipelines([lane]);
  const scratch = statePath("scratch"); fs.mkdirSync(scratch, { recursive: true });
  const slow = path.join(scratch, "llv-stage-slow-allocation"), live = path.join(scratch, "llv-stage-live-allocation");
  fs.mkdirSync(slow); fs.mkdirSync(live); fs.writeFileSync(path.join(live, "payload"), Buffer.alloc(64 * MiB, 5));
  const store = new AttemptTempStore();
  const realMeasure = attemptTempFilesystem.measureAttemptAllocations;
  let interrupted = false;
  const measured = spyOn(attemptTempFilesystem, "measureAttemptAllocations").mockImplementation(async (...args) => {
    if (!interrupted) { interrupted = true; throw new AttemptTempBudgetDeferred("attempt measurement time budget exhausted"); }
    return realMeasure(...args);
  });
  try {
    for (const [index, directory] of [slow, live].entries()) {
      store.register({ directory, pipelineId: lane.id, launchId: `allocation-${index}`, retainUntilClose: false, createdAt: now - 10_000 + index });
      store.measure(directory, 4096, now - 60_000);
    }
    const ports = { scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true, availableBytes: () => 400e9 };
    const sweepEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", LLV_TEMP_SWEEP: "on", LLV_ATTEMPT_TEMP_CAP_BYTES: String(4 * MiB) };
    const incomplete = await runAttemptTempSweep(ports, sweepEnv);
    expect(incomplete?.overCapBytes).toBe(0);
    expect(store.owner(live)?.measuredAt).toBe(now - 60_000);
    clock.mockImplementation(() => now + 61_000);
    expect(store.allocationDue(now + 61_000).map(owner => owner.directory)).toEqual([live, slow]);
    const recovered = await runAttemptTempSweep(ports, sweepEnv);
    expect(recovered?.overCapBytes).toBeGreaterThan(0);
    expect(store.owner(live)?.bytes).toBeGreaterThanOrEqual(64 * MiB);
    expect(fs.existsSync(path.join(live, "payload"))).toBeTrue();
  } finally {
    measured.mockRestore(); clock.mockRestore(); store.close(); closeAgentRegistryForTests(); savePipelines([]);
    if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState;
    if (priorCap === undefined) delete process.env.LLV_ATTEMPT_TEMP_CAP_BYTES; else process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = priorCap;
  }
});

test("release queues a new allocation observation and rejects a pre-release checkpoint", () => {
  const f = fixture(), directory = f.make("release-allocation");
  try {
    const inflight = f.store.allocationDue(NOW)[0]!;
    // Compare-and-set must reject this observation even when measuredAt was zero.
    f.store.release(directory);
    f.store.recordAllocation(inflight, 1, NOW);
    expect(f.store.owner(directory)).toMatchObject({ released: 1, bytes: 0, measuredAt: 0 });
    f.store.measure(directory, 4096, NOW);
    expect(f.store.allocationDue(NOW + 1000)).toHaveLength(0);
    f.store.release(directory);
    expect(f.store.allocationDue(NOW + 1000)[0]).toMatchObject({ directory, measuredAt: 0 });
  } finally { f.store.close(); }
});

test("an incomplete allocation attempt cannot satisfy the post-release full measurement", () => {
  const f = fixture(), directory = f.make("incomplete-release"), due = f.store.allocationDue(NOW)[0]!;
  try {
    f.store.measure(directory, 4096, NOW - 10_000);
    f.store.release(directory);
    const released = f.store.allocationDue(NOW)[0]!;
    f.store.recordAllocation(released, 4096, NOW, false);
    expect(f.store.owner(directory)).toMatchObject({ bytes: 4096, measuredAt: 0, allocationAttemptAt: NOW });
    expect((f.store.owner(directory)?.measuredAt ?? 0) < (f.store.retentionExpiry(directory) ?? 1)).toBeTrue();
    expect(f.store.allocationDue(NOW + 61_000)[0]?.directory).toBe(directory);
    expect(due.directory).toBe(directory);
  } finally { f.store.close(); }
});

test.skipIf(process.platform === "win32")("one allocation page charges shared hardlinks once and retains the charge while a link survives", async () => {
  const f = fixture(), first = f.make("linked-a"), second = f.make("linked-b"), MiB = 1024 ** 2;
  const shared = path.join(first, "probe", "registry.sqlite"), alias = path.join(second, "probe", "registry.sqlite");
  fs.mkdirSync(path.dirname(shared)); fs.mkdirSync(path.dirname(alias)); fs.writeFileSync(shared, Buffer.alloc(8 * MiB, 7)); fs.linkSync(shared, alias);
  const sample = async (at: number) => {
    const owners = f.store.allocationObservationRoots();
    const observations = await measureAttemptAllocations(owners.map(owner => owner.directory), { budgetMs: 5000 });
    f.store.recordAllocationPage(owners, observations, at);
  };
  try {
    await sample(NOW);
    expect(f.store.bytes()).toBeGreaterThanOrEqual(8 * MiB);
    expect(f.store.bytes()).toBeLessThan(10 * MiB);
    fs.rmSync(shared);
    await sample(NOW + 1);
    expect(f.store.bytes()).toBeGreaterThanOrEqual(8 * MiB);
    fs.rmSync(first, { recursive: true });
    f.store.forget(first);
    await sample(NOW + 2);
    expect(f.store.owner(second)?.bytes).toBeGreaterThanOrEqual(8 * MiB);
    expect(f.store.bytes()).toBeGreaterThanOrEqual(8 * MiB);
    fs.rmSync(alias);
    await sample(NOW + 3);
    expect(f.store.owner(second)?.bytes).toBeLessThan(8 * MiB);
    expect(f.store.bytes()).toBeLessThan(8 * MiB);
  } finally { f.store.close(); }
});

test.skipIf(process.platform === "win32")("production allocation keeps hardlink attribution stable beyond the former 64-root page", async () => {
  const f = fixture(), directories = Array.from({ length: 70 }, (_, index) => f.make(`page-${String(index).padStart(2, "0")}`));
  const MiB = 1024 ** 2, first = path.join(directories[0]!, "registry.bin"), last = path.join(directories.at(-1)!, "registry.bin");
  fs.writeFileSync(first, Buffer.alloc(8 * MiB, 9)); fs.linkSync(first, last);
  try {
    const due = f.store.allocationObservationRoots();
    expect(due).toHaveLength(70);
    const observed = await measureAttemptAllocations(due.map(row => row.directory), { budgetMs: 5000 });
    expect(observed.size).toBe(70);
    f.store.recordAllocationPage(due, observed, NOW + 100_000);
    expect(f.store.bytes()).toBeLessThan(10 * MiB);
    expect(f.store.bytes()).toBeGreaterThanOrEqual(8 * MiB);
    fs.rmSync(directories[0]!, { recursive: true }); f.store.forget(directories[0]!);
    const surviving = f.store.allocationObservationRoots();
    expect(surviving.map(row => row.directory)).toContain(directories[directories.length - 1]!);
    const remeasured = await measureAttemptAllocations(surviving.map(row => row.directory), { budgetMs: 5000 });
    f.store.recordAllocationPage(surviving, remeasured, NOW + 100_001);
    expect(f.store.bytes()).toBeLessThan(10 * MiB);
    expect(f.store.bytes()).toBeGreaterThanOrEqual(8 * MiB);
  } finally { f.store.close(); }
});

test("backfill persists its page across real helper restarts and tolerates a vanished directory", async () => {
  const f = fixture(), directories = ["a", "b", "c", "d", "e"].map(f.make);
  for (const directory of directories) f.legacyRelease(directory);
  fs.rmSync(directories[2]!, { recursive: true });
  f.store.close();
  for (const expected of [2, 2, 1]) {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), f.filename, String(NOW), "backfill", "2"],
      { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, error).toBe(0); expect(JSON.parse(output)).toEqual({ checked: expected, updated: expected });
  }
  const store = new AttemptTempStore(f.filename);
  try {
    for (const directory of directories) expect(store.retentionExpiry(directory)).toBe(Date.parse("2035-01-15T00:00:00.001Z"));
    expect(fs.existsSync(directories[2]!)).toBeFalse();
    expect(await backfillAttemptTempRetention(store)).toEqual({ checked: 0, updated: 0 });
    expect(await backfillAttemptTempRetention(store)).toEqual({ checked: 5, updated: 0 });
  } finally { store.close(); }
});

test.each(["running", "paused", "needs_decision"] as const)("%s lanes receive no expiry and are found after they close", async state => {
  const f = fixture(), directory = f.make("open");
  f.pipeline.state = state; savePipelines([f.pipeline]); f.legacyRelease(directory);
  try {
    expect(await backfillAttemptTempRetention(f.store)).toEqual({ checked: 1, updated: 0 });
    expect(f.store.retentionExpiry(directory)).toBeNull();
    expect((await attemptTempAuthority(f.store.owner(directory)!)).state).toBe("unknown");
    f.pipeline.state = "closed"; savePipelines([f.pipeline]);
    await backfillAttemptTempRetention(f.store); // Wrap the durable cursor.
    expect(await backfillAttemptTempRetention(f.store)).toEqual({ checked: 1, updated: 1 });
  } finally { f.store.close(); }
});

test("releasing a reopened lane clears its old expiry even when the launch was replaced", async () => {
  const f = fixture(), directory = f.make("reopened");
  f.pipeline.state = "closed"; savePipelines([f.pipeline]);
  try {
    f.store.release(directory);
    expect(f.store.retentionExpiry(directory)).not.toBeNull();
    f.pipeline.state = "paused";
    savePipelines([f.pipeline]);
    f.store.release(directory);
    expect(f.store.retentionExpiry(directory)).toBeNull();
    const priorExpiry = Date.parse("2035-01-21T00:00:00Z");
    f.store.retainRoot(directory, priorExpiry); // Legacy row written before reopen handling.
    expect((await attemptTempAuthority(f.store.owner(directory)!)).state).toBe("unknown");
    expect(await backfillAttemptTempRetention(f.store)).toEqual({ checked: 1, updated: 1 });
    expect(f.store.retentionExpiry(directory)).toBeNull();
    expect(fs.existsSync(directory)).toBeTrue();
  } finally { f.store.close(); }
});

test.each(["reopen", "rebind", "unreleased"] as const)("backfill refuses %s ownership at its await boundary", async change => {
  const f = fixture(), directory = f.make("race");
  if (change !== "unreleased") f.legacyRelease(directory);
  try {
    const report = await backfillAttemptTempRetention(f.store, { authority: async owner => {
      const observed = await attemptTempAuthority(owner, undefined, () => NOW);
      if (change === "reopen") { f.pipeline.state = "paused"; savePipelines([f.pipeline]); }
      if (change === "rebind") {
        f.store.forget(directory);
        fs.unlinkSync(path.join(directory, ".delegatus-attempt-owner"));
        f.store.register({ ...owner, pipelineId: "another-lane" });
      }
      return observed;
    } });
    expect(report.updated).toBe(0); expect(f.store.retentionExpiry(directory)).toBeNull();
    expect(fs.existsSync(directory)).toBeTrue();
  } finally { f.store.close(); }
});

test("a refused authority read is reported and does not starve the next root", async () => {
  const f = fixture(), first = f.make("a-refused"), second = f.make("b-next");
  f.legacyRelease(first); f.legacyRelease(second);
  try {
    const result = await backfillAttemptTempRetention(f.store, { authority: async owner => {
      if (owner.directory === first) throw new Error("fixture owner read refusal");
      return attemptTempAuthority(owner, undefined, () => NOW);
    } });
    expect(result).toEqual({ checked: 2, updated: 1, errors: 1 });
    expect(f.store.retentionExpiry(first)).toBeNull();
    expect(f.store.retentionExpiry(second)).not.toBeNull();
  } finally { f.store.close(); }
});

test("a spent backfill deadline leaves the durable cursor available for the next process", async () => {
  const f = fixture(), directory = f.make("budget"); f.legacyRelease(directory);
  try {
    expect(await backfillAttemptTempRetention(f.store, { remaining: () => 0 })).toEqual({ checked: 0, updated: 0 });
    expect(await backfillAttemptTempRetention(f.store)).toEqual({ checked: 1, updated: 1 });
  } finally { f.store.close(); }
});

test("a newer scratch policy version fails closed without altering a root", () => {
  const f = fixture(), directory = f.make("future-policy");
  const db = new Database(f.filename);
  try {
    db.exec("PRAGMA user_version=2");
    expect(() => f.store.upgradeScratchRetention()).toThrow("unsupported scratch retention policy version");
    expect(fs.existsSync(directory)).toBeTrue(); expect(f.store.retentionExpiry(directory)).toBeNull();
  } finally { db.close(); f.store.close(); }
});

test("a fresh helper audits the old ledger after a crash before release, then respects its persisted strict deadline", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-audit-restart-")); roots.push(root);
  const state = path.join(root, "state"), previous = process.env.LLV_STATE_DIR;
  const directory = path.join(state, "scratch", "llv-stage-oldone");
  const unknown = path.join(state, "scratch", "llv-stage-noinfo");
  let filename: string;
  process.env.LLV_STATE_DIR = state;
  try {
    const closedAt = "2035-01-14T00:00:00Z", pipeline = finishedLane(root, closedAt);
    savePipelines([pipeline]);
    const history = new Database(path.join(state, "state.sqlite"));
    try { history.query("DELETE FROM state_changes WHERE collection=?").run("pipelines"); }
    finally { history.close(); }
    for (const target of [directory, unknown]) {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(target, "data"), "payload");
    }
    // Something wrote to the sibling within the last day, which keeps it ambiguous: an ownerless
    // root idle for 24 hours with no live reference is removed by the unregistered-scratch pass.
    const recent = new Date(NOW - 3_600_000);
    fs.utimesSync(path.join(unknown, "data"), recent, recent); fs.utimesSync(unknown, recent, recent);
    const store = new AttemptTempStore(); filename = store.filename;
    store.register({ directory, launchId: "legacy-launch", pipelineId: pipeline.id, retainUntilClose: true, createdAt: Date.parse(closedAt) - 1 });
    store.retainRoot(directory, Date.parse(closedAt) + 8 * 86400000);
    store.close();
    const old = new Database(filename);
    try { old.exec("DROP TABLE attempt_schedule; DROP TABLE attempt_cleanup_minutes; DROP INDEX roots_pipeline; PRAGMA user_version=0"); }
    finally { old.close(); }
  } finally { process.env.LLV_STATE_DIR = previous; }
  const tick = async (now: number) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), "--production-report", String(now), "--fixture-container-inventory"],
      { env: { ...process.env, LLV_STATE_DIR: state }, stdout: "pipe", stderr: "pipe" });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, error).toBe(0);
    return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  expect(await tick(NOW)).toMatchObject({ checked: 0, removed: 0, adopted: 1, backfill: { checked: 1, updated: 1 } });
  const reader = new AttemptTempStore(filename!);
  try {
    expect(reader.scratchRetentionVersion()).toBe(1);
    expect(reader.owner(directory)).toMatchObject({ released: 0 });
    expect(reader.retentionExpiry(directory)).toBe(NOW + 1);
    expect(reader.owner(unknown)).toMatchObject({ pipelineId: null, launchId: "adopted" });
    expect(await tick(NOW + 1)).toMatchObject({ checked: 1, removed: 1, errors: 0 });
    expect(reader.has(directory)).toBeFalse();
    expect(reader.retentionExpiry(unknown)).toBeNull();
    expect(fs.readFileSync(path.join(unknown, "data"), "utf8")).toBe("payload");
  } finally { reader.close(); }
  expect(fs.existsSync(path.join(state, "attempt-temp-report.json"))).toBeTrue();
});

test("retained change rows below the feed floor cannot restart the audit every tick", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-feed-gap-")); roots.push(root);
  const state = path.join(root, "state"), prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = state;
  const store = new AttemptTempStore();
  try {
    const completedAt = "2035-01-13T00:00:00Z", lane = finishedLane(path.join(root, "repo"), completedAt);
    lane.state = "needs_decision";
    fs.mkdirSync(path.join(lane.repoDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(lane.worktreeDir!, ".git"), { recursive: true });
    lane.runs = [{ stageId: "build", attempts: [{ n: 1, state: "failed", launchId: "finished", effectiveRole: lane.stages[0]!.effectiveRole,
      conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: completedAt,
      completedAt, input: null, activatedBy: null, output: null, verdict: { status: "fail" }, error: null }] }];
    savePipelines([lane]);
    const feed = new Database(path.join(state, "state.sqlite"));
    try {
      // Production pruning advances the floor even when its bounded DELETE
      // leaves older rows. None of those rows carries this attempt's change.
      feed.exec("DELETE FROM state_changes WHERE collection='pipelines'");
      const insert = feed.query("INSERT INTO state_changes(collection,revision,row_key,operation) VALUES('pipelines',?,'other-lane','upsert')");
      for (let i = 1; i <= 8; i++) insert.run(i);
      feed.exec("UPDATE state_collections SET revision=12,change_floor=10 WHERE collection='pipelines'");
    } finally { feed.close(); }
    const directories = Array.from({ length: 129 }, (_, i) => path.join(state, "scratch", `llv-stage-a${String(i).padStart(3, "0")}`));
    for (const directory of directories) fs.mkdirSync(directory, { recursive: true });
    const target = directories.at(-1)!;
    store.register(...directories.map(directory => ({ directory, launchId: directory === target ? "finished" : "unknown",
      pipelineId: lane.id, retainUntilClose: false, createdAt: Date.parse(completedAt) - 1 })));
    store.scheduleCheckpoint(0, "");
    const tick = async (at: number) => {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
        "--production-report", String(at), "--fixture-container-inventory"], { stdout: "pipe", stderr: "pipe" });
      const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, errors).toBe(0);
      return JSON.parse(output.trim().split("\n").at(-1)!);
    };
    let tickNumber = 0;
    await tick(NOW + tickNumber++ * 60_000);
    expect(store.schedulePosition().revision).toBe(12);
    let repaired = false;
    for (; tickNumber <= 4 && fs.existsSync(target); tickNumber++) {
      const report = await tick(NOW + tickNumber * 60_000);
      repaired ||= report.backfill.updated === 1;
      expect(report.errors).toBe(0);
    }
    expect(repaired).toBeTrue();
    expect(store.has(target)).toBeFalse();
    expect(fs.existsSync(target)).toBeFalse();
    expect(fs.existsSync(directories[0]!)).toBeTrue();
  } finally { store.close(); process.env.LLV_STATE_DIR = prior; }
}, 20_000);

test("cleanup metrics persist across ledger reopen and expire old minute buckets", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-metrics-")); roots.push(root);
  const filename = path.join(root, "attempt-temp.sqlite"), first = new AttemptTempStore(filename);
  const directory = path.join(root, "llv-stage-metrics"); fs.mkdirSync(directory);
  first.register({ directory, pipelineId: null, launchId: "metric-launch", createdAt: NOW - 5000, retainUntilClose: false });
  first.retainRoot(directory, NOW - 2000);
  expect(first.cleanupMetrics(NOW, 8192, 0.5)).toMatchObject({ reclaimedBytesLastHour: 8192, sweepCpuSecondsLastHour: 0.5, oldestEligibleRootAgeSeconds: 2 });
  first.close();
  const reopened = new AttemptTempStore(filename);
  try {
    expect(reopened.cleanupMetrics(NOW + 60_000, 4096, 0.75)).toMatchObject({ reclaimedBytesLastHour: 12288, sweepCpuSecondsLastHour: 1.25, oldestEligibleRootAgeSeconds: 62 });
    reopened.requireRootExpiry(directory, NOW + 7200_000);
    expect(reopened.cleanupMetrics(NOW + 3600_000, 0, 0.25)).toMatchObject({ reclaimedBytesLastHour: 4096, sweepCpuSecondsLastHour: 1, oldestEligibleRootAgeSeconds: 0 });
  } finally { reopened.close(); }
});

test("bounded allocation refresh counts live registered growth without expiry selection", async () => {
  const f = fixture(), directory = f.make("live-growth");
  fs.writeFileSync(path.join(directory, "payload"), Buffer.alloc(2 * 1024 ** 2, 1));
  try {
    expect(f.store.retentionExpiry(directory)).toBeNull();
    expect(f.store.due(NOW, 4, true)).toEqual([]);
    const [owner] = f.store.allocationDue(NOW, 4);
    expect(owner?.directory).toBe(directory);
    const measured = await measureAttemptAllocation(directory, { budgetMs: 5000 });
    f.store.measure(directory, measured.bytes, NOW);
    expect(f.store.bytes()).toBeGreaterThanOrEqual(2 * 1024 ** 2);
    expect(f.store.allocationDue(NOW + 30_000, 4)).toEqual([]);
  } finally { f.store.close(); }
});

test("an expiry retry leaves zero and stale allocations in the measurement queue", () => {
  const f = fixture(), zero = f.make("unmeasured"), stale = f.make("stale"), recent = f.make("recent");
  try {
    for (const directory of [zero, stale, recent]) {
      f.store.retainRoot(directory, NOW - 1);
      f.store.defer(directory, NOW + 86400_000);
    }
    f.store.measure(stale, 8192, NOW - 3600_000);
    f.store.measure(recent, 8192, NOW - 60_000);
    expect(f.store.allocationDue(NOW).map(row => row.directory)).toEqual([zero, stale]);
    expect(f.store.due(NOW, 4, true)).toEqual([]);
  } finally { f.store.close(); }
});

test("allocation observations include roots beyond the historical observation limit", () => {
  const f = fixture(), count = 8_205;
  const db = new Database(f.filename);
  try {
    db.transaction(() => {
      const insert = db.query("INSERT INTO roots(directory,pipelineId,launchId,retainUntilClose,createdAt,identity,checkedAt) VALUES(?,?,?,0,?,?,?)");
      for (let index = 0; index < count; index++) insert.run(path.join(f.root, `llv-stage-observe-${String(index).padStart(5, "0")}`), f.pipeline.id,
        `observe-${index}`, index + 1, "1:1", NOW);
    })();
    expect(f.store.allocationObservationRoots()).toHaveLength(count);
  } finally { db.close(); f.store.close(); }
});
