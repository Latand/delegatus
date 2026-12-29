import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PrePollCpuAdmissionQueue } from "./cpuAdmission.prePoll.fixture";
import { CpuAdmissionQueue, cpuAdmissionFile, CPU_QUEUE_ABANDONED_MS, CPU_QUEUE_MAX_WAIT_MS, CPU_QUEUE_SPACING_MS, CPU_QUEUE_STALE_GRACE_MS, CPU_QUEUE_UNPOLLED_MS } from "./cpuAdmission";
import { cpuQueueDetail, ordinal, parseCpuQueueDetail } from "./cpuQueueText";
import { captureProcessIdentity } from "../processIdentity";
import * as cpuPriority from "./cpuPriority";
import { CPU_TASK_PRIORITY_SQL, cpuPriorityEnv, cpuPriorityFromEnv, readCpuPriority } from "./cpuPriority";
import { cpuOwnerExited, cpuOwnerIdentity, cpuOwnerStatus } from "./signalSandboxContext";
import { machineCpuPressureGate, setMachineCpuPressureForTests, waitForCpuPressure } from "./cpuPressure";
import { instanceCpuAdmissionQueue } from "./cpuAdmissionScope";

const directories: string[] = [];
const queues: { close(): void }[] = [];
afterEach(() => { for (const q of queues.splice(0)) q.close(); for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
/* The ordering cases below move a fake clock across minutes between checks, so
   their tickets stand for waiters that poll throughout: `unpolledMs` is
   unbounded there. The cases that name polling pass the production bound. */
function fixture(unpolledMs = Number.POSITIVE_INFINITY) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpu-admission-")); directories.push(dir);
  const file = path.join(dir, "queue.sqlite");
  let now = 0;
  const open = () => { const q = new CpuAdmissionQueue(file, () => now, CPU_QUEUE_SPACING_MS, CPU_QUEUE_MAX_WAIT_MS, unpolledMs); queues.push(q); return q; };
  return { open, file, now: () => now, at: (value: number) => { now = value; } };
}
const FOREIGN = `stage:${"b".repeat(64)}:895e3de4:plan:1`, LIVE = `stage:${"0".repeat(64)}:762633d8:build:1`;

test("heavy gate readiness and claims use the durable pressure bound across process restarts", () => {
  const f = fixture(), owner = captureProcessIdentity(process.pid);
  const script = `const { CpuAdmissionQueue } = await import(process.argv[1]); const q = new CpuAdmissionQueue(process.argv[2], () => Number(process.argv[3])); try { process.stdout.write(JSON.stringify(q.check("command:heavy", process.argv[4] === "low", JSON.parse(process.argv[5]), process.argv[6] === "claim", undefined, true))); } finally { q.close(); }`;
  const check = (at: number, low: boolean, claim: boolean) => {
    const result = spawnSync(process.execPath, ["-e", script, path.join(import.meta.dir, "cpuAdmission.ts"), f.file, String(at), low ? "low" : "high", JSON.stringify(owner), claim ? "claim" : "peek"], { encoding: "utf8", env: process.env });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  expect(check(0, false, false)).toMatchObject({ position: 1, since: 0 });
  const before = CPU_QUEUE_MAX_WAIT_MS - 1;
  expect(check(before, false, false)).toMatchObject({ position: 1, since: 0, waitedMs: before, heldBy: "pressure" });
  expect(check(before, true, false)).toBeNull();
  // Pressure can rise between readiness and the shell acquiring its slot.
  expect(check(before, false, true)).toMatchObject({ position: 1, since: 0, heldBy: "pressure" });
  expect(check(CPU_QUEUE_MAX_WAIT_MS, false, false)).toBeNull();
  expect(check(CPU_QUEUE_MAX_WAIT_MS, false, true)).toBeNull();
});

test("low pressure admits a newly queued heavy gate immediately", () => {
  const f = fixture(), queue = f.open(), owner = captureProcessIdentity(process.pid);
  expect(queue.check("command:gate", true, owner, false, undefined, true)).toBeNull();
  expect(queue.check("command:gate", true, owner, true, undefined, true)).toBeNull();
});

test.skipIf(process.platform !== "linux")("legacy retirements survive reopen and incomplete coverage starts a new observation", () => {
  const f = fixture(), owner = cpuOwnerIdentity(process.pid), q = f.open();
  const key = `command:${owner.pid}:1:2`;
  const retire = () => {
    q.check(key, false, owner, false);
    q.cancel(key);
  };
  retire();
  expect(f.open().legacyGateHistory(owner.bootEpoch!).retirements).toEqual(new Set([owner.startIdentity!]));
  // The historical cancel and claim both retire their ticket. Overflow must
  // preserve uncertainty about every process already running at the boundary.
  for (let index = 0; index < 128; index++) retire();
  const restarted = f.open().legacyGateHistory(owner.bootEpoch!);
  expect(restarted.cutover.boot).toBe(owner.bootEpoch!);
  expect(restarted.cutover.uptime).toBeGreaterThan(0);
  expect(restarted.retirements.size).toBe(0);
  retire();
  const later = f.open().legacyGateHistory(owner.bootEpoch!);
  expect(later.cutover).toEqual(restarted.cutover);
  expect(later.retirements.has(owner.startIdentity!)).toBe(true);
});

test("legacy observation preserves the admission boundary used to classify pre-cutover hooks", () => {
  const f = fixture(), owner = cpuOwnerIdentity(process.pid), q = f.open();
  f.at(100);
  expect(q.check("command:prior", true, owner, true, undefined, true)).toBeNull();
  const prior = q.lastAdmission();
  expect(prior).toBe(100);
  const old = new Database(f.file);
  old.exec("DROP TRIGGER legacy_gate_retired; DROP TABLE legacy_gate_cutover; DROP TABLE legacy_gate_retirements");
  old.close();
  f.at(200);
  const opened = f.open(), history = opened.legacyGateHistory(owner.bootEpoch!);
  expect(history.cutover.admission).toBe(prior);
  f.at(prior! + CPU_QUEUE_SPACING_MS);
  expect(opened.check("command:later", true, owner, true, undefined, true)).toBeNull();
  expect(opened.legacyGateHistory(owner.bootEpoch!).cutover.admission).toBe(prior);
});

test("a slot observation made before another admission cannot consume a ready gate", () => {
  const f = fixture(), owner = captureProcessIdentity(process.pid), gate = f.open(), peer = f.open();
  const key = "command:bounded:probe";
  expect(gate.check(key, true, owner, false, undefined, true)).toBeNull();
  const lastBeforeProbe = gate.lastAdmission();
  expect(peer.check("stage:peer", true)).toBeNull();
  f.at(CPU_QUEUE_SPACING_MS);
  expect(gate.check(key, true, owner, true, undefined, true, { lastBeforeProbe, slot: 1, cap: 1 })).toMatchObject({ since: 0, heldBy: "queue" });
  expect(gate.lastAdmission()).toBe(0);
  expect(gate.check(key, true, owner, true, undefined, true, { lastBeforeProbe: gate.lastAdmission(), slot: 1, cap: 1 })).toBeNull();
  expect(gate.lastAdmission()).toBe(CPU_QUEUE_SPACING_MS);
  f.at(2 * CPU_QUEUE_SPACING_MS);
  // The live reservation affects the old command lane only.
  expect(peer.check("stage:next", true)).toBeNull();
});

test.each([[1, 2], [2, 1]] as const)("portable final claims enforce the minimum of holder cap %i and entrant cap %i", (holderCap, entrantCap) => {
  const f = fixture(), holder = f.open(), owner = captureProcessIdentity(process.pid);
  expect(holder.check("command:bounded:holder", true, owner, true, undefined, true, { lastBeforeProbe: null, slot: null, cap: holderCap })).toBeNull();
  const entrant = f.open(), key = "command:bounded:entrant";
  expect(entrant.check(key, false, owner, false, undefined, true)).toMatchObject({ since: 0, position: 1 });
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  const claim = () => entrant.check(key, false, owner, true, undefined, true, { lastBeforeProbe: entrant.lastAdmission(), slot: null, cap: entrantCap });
  expect(claim()).toMatchObject({ since: 0, position: 1, heldBy: "queue" });
  expect(entrant.lastAdmission()).toBe(0);
  const [lease] = entrant.activeGateSlots();
  entrant.releaseGateSlot(lease!.key, "a different owner");
  expect(claim()).toMatchObject({ since: 0, heldBy: "queue" });
  holder.releaseGateSlot(lease!.key, lease!.owner);
  expect(claim()).toBeNull();
  expect(entrant.lastAdmission()).toBe(CPU_QUEUE_MAX_WAIT_MS);
});

test("a bounded gate outwaits a legacy pressure-only head even with a different pressure setting", () => {
  const f = fixture(), owner = captureProcessIdentity(process.pid), queue = f.open();
  const legacy = "command:legacy", key = "command:bounded:current";
  expect(queue.check(legacy, false, owner, false, undefined, true)).toMatchObject({ position: 1, heldBy: "pressure" });
  expect(queue.check(key, true, owner, false, undefined, true)).toMatchObject({ position: 2, heldBy: "queue" });
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(queue.check(key, true, owner, true, undefined, true)).toBeNull();
  expect(queue.check(legacy, false, owner, false, undefined, true)).toMatchObject({ since: 0, position: 1 });
});

test.each(["stage", "workflow"])("a gate held for pressure at the head lets a %s start at its own bound; gates keep FIFO", prefix => {
  const f = fixture(), owner = captureProcessIdentity(process.pid), gates = f.open(), key = `${prefix}:s`;
  const gate = (name: string, low = false) => gates.check(name, low, owner, true, undefined, true);
  expect(gate("command:gate")).toMatchObject({ since: 0, position: 1 });
  f.at(1_000);
  // The stage's checker is another connection, as the Viewer is.
  const stages = f.open();
  expect(stages.check(key, false)).toMatchObject({ since: 1_000, position: 1 });
  f.at(2_000);
  expect(gate("command:later")).toMatchObject({ position: 2 });
  // Before its own bound the start lane is held by its pressure check.
  f.at(CPU_QUEUE_MAX_WAIT_MS - 1);
  expect(gate("command:gate")).toMatchObject({ position: 1 });
  expect(stages.check(key, false)).toMatchObject({ position: 1 });
  f.at(1_000 + CPU_QUEUE_MAX_WAIT_MS);
  expect(stages.check(key, false)).toBeNull();
  expect(gate("command:gate")).toMatchObject({ since: 0, position: 1, heldBy: "queue" });
  const firstClaim = 1_000 + CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS;
  f.at(firstClaim);
  expect(gate("command:later")).toMatchObject({ position: 2, heldBy: "queue" });
  expect(gate("command:gate")).toBeNull();
  f.at(firstClaim + CPU_QUEUE_SPACING_MS - 1);
  expect(gate("command:later")).toMatchObject({ position: 1, heldBy: "queue" });
  f.at(firstClaim + CPU_QUEUE_SPACING_MS);
  expect(gate("command:later")).toBeNull();
});

test("a stage past its bound under pressure still waits for spacing and for an older stage ahead of a held gate", () => {
  const f = fixture(), owner = captureProcessIdentity(process.pid), q = f.open();
  q.check("stage:older", false);
  f.at(1_000); q.check("command:gate", false, owner, true, undefined, true);
  f.at(2_000); q.check("stage:newer", false);
  f.at(2_000 + CPU_QUEUE_MAX_WAIT_MS);
  // The older stage keeps its place in the independent start lane.
  expect(q.check("stage:newer", false)).toMatchObject({ position: 2 });
  expect(q.check("stage:older", false)).toBeNull();
  expect(q.check("stage:newer", false)).toMatchObject({ position: 1, heldBy: "queue" });
  f.at(2_000 + CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS);
  expect(q.check("stage:newer", false)).toBeNull();
  expect(q.check("command:gate", false, owner, true, undefined, true)).toMatchObject({ position: 1 });
});

test("priority orders levels strictly and preserves FIFO within each level despite reverse polling", () => {
  const f = fixture(), q = f.open(), tasks = priorityTasks(f.file);
  const entries = [["low-first", "low"], ["normal-first", "normal"], ["high-first", "high"], ["low-second", "low"], ["normal-second", "normal"], ["high-second", "high"]] as const;
  for (const [key, priority] of entries) { tasks.set(key, priority); q.check(key, false, undefined, true, tasks.source([key])); }
  const order = ["high-first", "high-second", "normal-first", "normal-second", "low-first", "low-second"];
  for (const key of [...order].reverse()) expect(q.check(key, false)?.position).toBe(order.indexOf(key) + 1);
  for (const [index, key] of order.entries()) {
    f.at(index * CPU_QUEUE_SPACING_MS);
    expect(q.check(key, true)).toBeNull();
  }
  tasks.close();
});

function priorityTasks(file: string) {
  const database = `${file}.tasks`;
  const db = new Database(database, { create: true });
  let closed = false;
  const close = () => { if (!closed) { db.close(); closed = true; } };
  queues.push({ close });
  db.exec("CREATE TABLE state_rows (collection TEXT, row_key TEXT, value_json TEXT, PRIMARY KEY(collection, row_key))");
  const set = (id: string, priority: string) => db.query("INSERT OR REPLACE INTO state_rows VALUES ('tasks', ?, ?)").run(`t:${id}`, JSON.stringify({ priority }));
  set("first", "normal"); set("raised", "low");
  return { database, db, set, close, source: (taskIds: string[]) => ({ database, taskIds }) };
}

test("gate followers share one priority reader per store and wake on a promotion or a different slot option", () => {
  const f = fixture(), q = f.open(), tasks = priorityTasks(f.file);
  const owner = captureProcessIdentity(process.pid);
  const first = "command:bounded:first", second = "command:bounded:second";
  const poll = (key: string, cap = 6, firstSlotOnly = false) => q.check(key, false, owner, false,
    tasks.source([key === first ? "first" : "raised"]), true, { cap, firstSlotOnly, lastBeforeProbe: null });
  poll(first);
  const close = spyOn(Database.prototype, "close");
  try {
    expect(poll(second)?.position).toBe(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(q.behindGatePeer(second)).toBe(true);
    poll(first, 1);
    expect(q.behindGatePeer(second)).toBe(false);
    poll(first, 6, true);
    expect(q.behindGatePeer(second)).toBe(false);
    poll(first);
    tasks.set("raised", "high");
    expect(poll(first)?.position).toBe(2);
    expect(q.behindGatePeer(second)).toBe(false);
    expect(poll(second)?.position).toBe(1);
    tasks.db.exec("DROP TABLE state_rows");
    close.mockClear();
    expect(() => poll(first)).toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  } finally { close.mockRestore(); }
});

test("a waiting task raised by another writer moves ahead before its own next poll, retaining FIFO age", () => {
  const f = fixture(), q = f.open(), tasks = priorityTasks(f.file);
  try {
    q.check("stage:first", false, undefined, true, tasks.source(["first"]));
    f.at(10);
    q.check("stage:raised", false, undefined, true, tasks.source(["raised"]));
    tasks.set("raised", "high");
    expect(q.check("stage:first", true)).toMatchObject({ position: 2 });
    expect(q.check("stage:raised", false)).toMatchObject({ position: 1, priority: "high", since: 10 });
    tasks.set("raised", "low");
    expect(q.check("stage:raised", false)).toMatchObject({ position: 2, priority: "low", since: 10 });
  } finally { tasks.close(); }
});

test("legacy gates retain global priority order while current commands count their own lane", () => {
  const m = mixed(), older = m.older(), q = m.open(), tasks = priorityTasks(m.file);
  tasks.set("first", "high");
  q.check("stage:high", false, undefined, true, tasks.source(["first"]));

  // This is the pinned older helper: its SQL knows only seq and ignores the
  // priority/source columns introduced by the upgraded release.
  expect(older.check("command:normal", true, captureProcessIdentity(process.pid))).toMatchObject({ position: 2 });
  expect(older.check("command:normal-second", true, captureProcessIdentity(process.pid))).toMatchObject({ position: 3 });
  expect(q.check("stage:high", false)?.position).toBe(1);
  expect(q.check("command:normal", false, captureProcessIdentity(process.pid))?.position).toBe(1);
  expect(q.check("command:normal-second", false, captureProcessIdentity(process.pid))?.position).toBe(2);
  tasks.close();
});

test("legacy inserts restore priority and FIFO seq order even when the new normal rank is unchanged", () => {
  const m = mixed(), older = m.older(), q = m.open(), tasks = priorityTasks(m.file);
  try {
    tasks.set("first", "low");
    q.check("stage:low-first", false, undefined, true, tasks.source(["first"]));
    // The older helper inserts normal rows without knowing about priority or
    // fifo_seq. That insertion must still repair the fixed seq view.
    expect(older.check("command:normal-first", false, captureProcessIdentity(process.pid))).toMatchObject({ position: 1 });
    expect(older.check("command:normal-second", false, captureProcessIdentity(process.pid))).toMatchObject({ position: 2 });
    expect(m.read<{ key: string; seq: number; priority: number }>("SELECT key, seq, priority FROM tickets ORDER BY seq")).toEqual([
      { key: "command:normal-first", seq: 1, priority: 1 },
      { key: "command:normal-second", seq: 2, priority: 1 },
      { key: "stage:low-first", seq: 3, priority: 2 },
    ]);
    expect(older.check("command:normal-first", true, captureProcessIdentity(process.pid))).toBeNull();

    m.at(CPU_QUEUE_SPACING_MS);
    tasks.set("raised", "normal");
    expect(q.check("stage:normal-first", false, undefined, true, tasks.source(["raised"]))).toMatchObject({ position: 1 });
    m.at(CPU_QUEUE_SPACING_MS + 1);
    expect(older.check("command:normal-second", false, captureProcessIdentity(process.pid))).toMatchObject({ position: 1 });

    q.close(); queues.splice(queues.indexOf(q), 1);
    const reopened = m.open();
    expect(reopened.check("command:normal-second", false, captureProcessIdentity(process.pid))).toMatchObject({ position: 1 });
    tasks.set("first", "high");
    expect(reopened.check("stage:low-first", false, undefined, false, tasks.source(["first"]))).toMatchObject({ position: 1, priority: "high" });
    expect(reopened.check("command:normal-second", false, captureProcessIdentity(process.pid))).toMatchObject({ position: 1 });
    expect(reopened.check("stage:normal-first", false, undefined, false, tasks.source(["raised"]))).toMatchObject({ position: 2 });
    expect(older.check("command:normal-second", false, captureProcessIdentity(process.pid))).toMatchObject({ position: 2 });
  } finally { tasks.close(); }
});

test("opening a queue repairs the legacy sequence order left by an earlier checker", () => {
  const f = fixture(), q = f.open(), tasks = priorityTasks(f.file);
  try {
    tasks.set("first", "low");
    q.check("stage:low", false, undefined, true, tasks.source(["first"]));
    q.close(); queues.splice(queues.indexOf(q), 1);
    const older = new PrePollCpuAdmissionQueue(f.file); queues.push(older);
    expect(older.check("command:normal", false, captureProcessIdentity(process.pid))).toMatchObject({ position: 1 });
    older.close(); queues.splice(queues.indexOf(older), 1);
    const legacyDb = new Database(f.file);
    legacyDb.exec("UPDATE tickets SET seq = seq + 10");
    legacyDb.query("UPDATE tickets SET seq = 1 WHERE key = ?").run("stage:low");
    legacyDb.query("UPDATE tickets SET seq = 2 WHERE key = ?").run("command:normal");
    legacyDb.close();

    const reopened = f.open();
    expect(reopened.check("command:normal", true, captureProcessIdentity(process.pid))).toBeNull();
    expect(reopened.check("stage:low", false, undefined, false, tasks.source(["first"]))).toMatchObject({ position: 1 });
  } finally { tasks.close(); }
});

test("task priority reads only primary-key priorities, with normal defaults and the highest linked task", () => {
  const f = fixture(), tasks = priorityTasks(f.file);
  try {
    // Invalid unrelated payloads prove this lookup never decodes task history.
    tasks.db.transaction(() => { for (let i = 0; i < 5000; i++) tasks.db.query("INSERT INTO state_rows VALUES ('tasks', ?, 'unreadable')").run(`t:history-${i}`); })();
    expect(readCpuPriority(tasks.source([]))).toBe("normal");
    expect(readCpuPriority(tasks.source(["missing"]))).toBe("normal");
    expect(readCpuPriority(tasks.source(["raised", "missing"]))).toBe("low");
    expect(readCpuPriority(tasks.source(["raised", "first", "raised"]))).toBe("normal");
    tasks.set("first", "high");
    expect(readCpuPriority(tasks.source(["raised", "first"]))).toBe("high");
    const plan = tasks.db.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${CPU_TASK_PRIORITY_SQL}`).all("t:first");
    expect(plan.map(row => row.detail).join(" ")).toContain("SEARCH state_rows USING INDEX sqlite_autoindex_state_rows_1 (collection=? AND row_key=?)");
    expect(cpuPriorityFromEnv(cpuPriorityEnv(tasks.source(["first"])))).toEqual(tasks.source(["first"]));
    expect(cpuPriorityFromEnv({})).toEqual({ database: "", taskIds: [] });
    expect(() => cpuPriorityFromEnv({ LLV_GATE_CPU_PRIORITY_SOURCE: '{"priority":"urgent"}' })).toThrow("Invalid CPU task priority binding");
  } finally { tasks.close(); }
});

test("unavailable task priority refuses admission and recovers without replacing the ticket", () => {
  const f = fixture(), q = f.open(), tasks = priorityTasks(f.file);
  q.check("stage:one", false, undefined, true, tasks.source(["first"]));
  tasks.db.exec("BEGIN EXCLUSIVE");
  try { expect(() => q.check("stage:one", true)).toThrow(); }
  finally { tasks.db.exec("ROLLBACK"); }
  expect(q.check("stage:one", false)).toMatchObject({ since: 0, position: 1 });
  tasks.close();
});

test("a real checker restart and pending-stage recovery preserve priority, sequence and age", async () => {
  const f = fixture(), q = f.open(), tasks = priorityTasks(f.file);
  q.check("stage:normal", false);
  q.check("stage:high-first", false, undefined, true, tasks.source(["first"]));
  tasks.set("raised", "high");
  q.check("stage:high-second", false, undefined, true, tasks.source(["raised"]));
  tasks.set("first", "high");
  tasks.close();
  const script = `const { CpuAdmissionQueue } = await import(process.argv[1]); const q = new CpuAdmissionQueue(process.argv[2], () => 1); q.reconcile('stage:', new Set(['stage:normal', 'stage:high-first', 'stage:high-second'])); console.log(JSON.stringify(['stage:normal', 'stage:high-second', 'stage:high-first'].map(key => q.check(key, false)))); q.close();`;
  const child = Bun.spawn([process.execPath, "-e", script, path.join(import.meta.dir, "cpuAdmission.ts"), f.file], { stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(error).toBe(""); expect(code).toBe(0);
  expect(JSON.parse(out).map((wait: { position: number; since: number }) => [wait.position, wait.since])).toEqual([[3, 0], [2, 0], [1, 0]]);
});

test("the gate helper inherits a publication's task binding through wait and fresh claim processes", async () => {
  const f = fixture(), tasks = priorityTasks(f.file), directory = path.dirname(f.file);
  let observerTime = 0;
  const q = new CpuAdmissionQueue(path.join(directory, "admission.sqlite"), () => observerTime); queues.push(q);
  const owner = captureProcessIdentity(process.pid);
  const env = { ...process.env, ...cpuPriorityEnv(tasks.source(["first"])), LLV_GATE_LOCK_DIR: directory,
    LLV_GATE_SLOTS: "1", LLV_GATE_SLOT_LEASE: "", DELEGATUS_CPU_PRESSURE: "off",
    // Both checkers stay in this PID namespace; the queue's default observer
    // and its recorded owner use local identities, with no service handoff.
    LLV_SIGNAL_SANDBOX: undefined };
  const run = async (mode: string) => {
    const script = 'const now = Number(process.argv.pop()); Date.now = () => now; await import(process.argv[1]!);';
    const child = Bun.spawn([process.execPath, "-e", script, path.join(import.meta.dir, "../../../scripts/cpu-admission.ts"), mode, "command:publication-gate", String(process.pid), String(observerTime)], { env, stdout: "pipe", stderr: "pipe" });
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(out).toBe(""); expect(error).toBe(""); return code;
  };
  try {
    q.check("command:normal", false, owner);
    tasks.set("first", "high");
    expect(await run("--wait")).toBe(0);
    observerTime = CPU_QUEUE_SPACING_MS + 1;
    // Read the durable wait state without attempting admission: that check
    // would legitimately admit this entry after the spacing window elapsed.
    expect(q.check("command:normal", false, owner)?.position).toBe(2);
    tasks.set("first", "low");
    expect(await run("--claim")).toBe(75);
    tasks.set("first", "high");
    expect(await run("--claim")).toBe(0);
    expect(q.check("command:normal", false, owner)?.position).toBe(1);
  } finally { tasks.close(); }
});

test("a direct test invocation resolves its default queue inside its chosen state", () => {
  const environment = { ...process.env }, directory = fs.mkdtempSync(path.join(os.tmpdir(), "cpu-test-routing-"));
  directories.push(directory);
  try {
    delete process.env.LLV_GATE_LOCK_DIR;
    process.env.LLV_STATE_DIR = directory;
    expect(cpuAdmissionFile()).toBe(path.join(directory, "cpu-gate", "admission.sqlite"));
    process.env.LLV_GATE_LOCK_DIR = path.join(directory, "explicit");
    expect(cpuAdmissionFile()).toBe(path.join(directory, "explicit", "admission.sqlite"));
  } finally { process.env = environment; }
});

test("persistent high pressure admits the ten-minute head, then one at a time in FIFO order", () => {
  const f = fixture(), q = f.open();
  expect(q.check("stage:one", false)).toEqual({ since: 0, position: 1, waitedMs: 0, heldBy: "pressure" });
  expect(q.check("stage:two", false)?.position).toBe(2);
  expect(q.check("stage:three", false)?.position).toBe(3);
  f.at(CPU_QUEUE_MAX_WAIT_MS - 1);
  expect(q.check("stage:one", false)).not.toBeNull();
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(q.check("stage:three", false)?.position).toBe(3); // reverse tick order cannot overtake
  expect(q.check("stage:one", false)).toBeNull();
  expect(q.check("stage:two", false)?.heldBy).toBe("queue");
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS);
  expect(q.check("stage:three", false)?.position).toBe(2);
  expect(q.check("stage:two", false)).toBeNull();
  expect(q.check("stage:three", false)).not.toBeNull();
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS * 2);
  expect(q.check("stage:three", false)).toBeNull();
});

test("a restarted Viewer preserves timestamps and order alongside command tickets", () => {
  const f = fixture(), q = f.open();
  q.check("stage:one", false);
  f.at(10_000); q.check("command:two", false, captureProcessIdentity(process.pid));
  q.close(); queues.splice(queues.indexOf(q), 1);
  const restarted = f.open();
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(restarted.check("command:two", false)).toMatchObject({ since: 10_000, position: 1 });
  expect(restarted.check("stage:one", false)).toBeNull();
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS);
  expect(restarted.check("command:two", true)).toBeNull();
  expect(f.open().check("stage:three", true)).not.toBeNull(); // spacing survives reopening too
});

test.each(["stage", "workflow"])("a %s admission survives a restart before the stage checkpoint", prefix => {
  const f = fixture(), q = f.open(), one = `${prefix}:one`, two = `${prefix}:two`;
  q.check(one, false); f.at(10); q.check(two, false);
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(q.check(one, false)).toBeNull();
  // CPU admission committed, but the controller's durable row is still pending.
  q.close(); queues.splice(queues.indexOf(q), 1);
  const restarted = f.open();
  restarted.reconcile(`${prefix}:`, new Set([one, two]));
  expect(restarted.check(one, false)).toMatchObject({ since: 0, position: 1, heldBy: "queue" });
  expect(restarted.check(two, false)?.position).toBe(2);
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS);
  expect(restarted.check(one, false)).toBeNull();
  // The start checkpoint now owns the reservation, so the queue can settle it.
  restarted.reconcile(`${prefix}:`, new Set([two]));
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS * 2);
  expect(restarted.check(two, false)).toBeNull();
});

test("ownerless callers share FIFO, even when pressure is low or sampling failed", () => {
  const f = fixture(), q = f.open();
  q.check("stage:one", false); q.check("workflow:two", false);
  expect(q.check("workflow:two", true)?.position).toBe(2);
  expect(q.check("stage:one", true)).toBeNull();
  f.at(CPU_QUEUE_SPACING_MS);
  expect(q.check("workflow:two", true)).toBeNull();
});

test("waited time progresses independently of a permissive or held pressure sample", () => {
  const f = fixture(), q = f.open();
  q.check("stage:one", false);
  f.at(300_000);
  expect(q.check("workflow:two", true)).toEqual({
    since: 300_000, position: 2, waitedMs: 0, heldBy: "queue",
  });
  f.at(301_000);
  expect(q.check("workflow:two", false)?.waitedMs).toBe(1_000);
  f.at(302_000);
  expect(q.check("workflow:two", true)?.waitedMs).toBe(2_000);
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(q.check("stage:one", false)).toBeNull();
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS);
  expect(q.check("workflow:two", true)).toBeNull();
});

test("slot readiness leaves the head durable until claim; cancellation frees only its namespace", () => {
  const f = fixture(), q = f.open();
  expect(q.check("stage:one", true, undefined, false)).toBeNull();
  expect(q.check("other:one", true)?.position).toBe(2);
  q.reconcile("stage:", new Set());
  expect(q.check("other:one", true)).toBeNull();
});

test("queue details carry elapsed whole minutes and English ordinals", () => {
  expect(cpuQueueDetail(2, 61_000)).toBe("Waiting for the CPU queue · 2nd · waited 1 min · normal priority");
  expect(parseCpuQueueDetail(cpuQueueDetail(12, 0))).toEqual({ position: 12, minutes: 0, heldBy: "queue", priority: "normal" });
  expect(parseCpuQueueDetail(`${cpuQueueDetail(2, 61_000)} · Viewer publication: owner; owner viewer, epoch 1`)).toEqual({ position: 2, minutes: 1, heldBy: "queue", priority: "normal" });
  expect(parseCpuQueueDetail(`${cpuQueueDetail(2, 61_000)} · unknown detail`)).toBeNull();
  expect([1, 2, 3, 4, 11, 12, 13, 21].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st"]);
});

test("a proven stale command owner loses its ticket without discarding active stages", () => {
  const f = fixture(), q = f.open();
  q.check("command:gone", false, { ...captureProcessIdentity(process.pid), startIdentity: "gone" });
  q.check("stage:one", false);
  q.check("stage:two", false);
  q.reconcile("stage:", new Set(["stage:two"]));
  expect(q.check("stage:two", false)?.position).toBe(1);
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(q.check("stage:two", false)).toBeNull();
});

test("an update-held stage keeps its order and age across restart while eligible starts proceed", () => {
  const f = fixture(), q = f.open();
  q.check("stage:one", false); q.check("stage:two", false);
  q.reconcile("stage:", new Set(["stage:one", "stage:two"]), new Set());
  q.close(); queues.splice(queues.indexOf(q), 1);
  const restarted = f.open();
  expect(restarted.check("workflow:check", true)).toBeNull();
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  restarted.reconcile("stage:", new Set(["stage:one", "stage:two"]));
  expect(restarted.check("workflow:later", true)?.position).toBe(3);
  expect(restarted.check("stage:two", false)).toMatchObject({ since: 0, position: 2 });
  expect(restarted.check("stage:one", false)).toBeNull();
  expect(restarted.check("stage:two", false)?.heldBy).toBe("queue");
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_SPACING_MS);
  expect(restarted.check("stage:two", false)).toBeNull();
});

test("a foreign ownerless stage ticket nobody polls stops holding the head within the bound", () => {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS), q = f.open();
  // The incident: an isolated instance queued a stage start and went away.
  expect(q.check(FOREIGN, true, undefined, false)).toBeNull();
  f.at(1_000);
  const command = captureProcessIdentity(process.pid);
  expect(q.check(LIVE, true)).toMatchObject({ position: 2 });
  expect(q.check("command:push", true, command, false)).toBeNull();
  f.at(CPU_QUEUE_UNPOLLED_MS);
  expect(q.check(LIVE, true)).toMatchObject({ position: 2 }); // within the bound the orphan still counts
  f.at(CPU_QUEUE_UNPOLLED_MS + 1);
  expect(q.check("command:push", true, command, false)).toBeNull(); // only the start lane waits on the orphan
  expect(q.check(LIVE, true)).toBeNull();
  // Skipping the orphan admits one start at a time: the spacing still applies.
  expect(q.check("command:push", true, command)).toMatchObject({ since: 1_000, position: 1 });
  f.at(CPU_QUEUE_UNPOLLED_MS + CPU_QUEUE_SPACING_MS);
  expect(q.check("command:push", true, command)).not.toBeNull();
  f.at(CPU_QUEUE_UNPOLLED_MS + 1 + CPU_QUEUE_SPACING_MS);
  expect(q.check("command:push", true, command)).toBeNull();
});

test("a polled live stage keeps its sequence and age across the bound, and a skipped one returns to its place", () => {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS), q = f.open();
  const row = (key: string) => {
    const db = new Database(f.file, { readonly: true });
    try { return db.query<{ seq: number; since: number }, [string]>("SELECT seq, since FROM tickets WHERE key = ?").get(key); } finally { db.close(); }
  };
  expect(q.check(LIVE, false)).toMatchObject({ since: 0, position: 1 });
  expect(q.check("stage:later", false)).toMatchObject({ position: 2 });
  const first = row(LIVE)!;
  for (let at = 5_000; at <= CPU_QUEUE_UNPOLLED_MS * 3; at += 5_000) {
    f.at(at);
    expect(q.check(LIVE, false)).toMatchObject({ since: 0, position: 1 });
    expect(q.check("stage:later", false)).toMatchObject({ position: 2 });
  }
  expect(row(LIVE)).toEqual(first);
  // Its Viewer stops for longer than the bound: later work passes, the ticket stays.
  const stopped = CPU_QUEUE_UNPOLLED_MS * 3;
  f.at(stopped + CPU_QUEUE_UNPOLLED_MS + 1);
  expect(q.check("stage:later", false)).toMatchObject({ position: 1 });
  expect(row(LIVE)).toEqual(first);
  // Back again, it is ahead of everything queued after it, with its original age.
  expect(q.check(LIVE, false)).toMatchObject({ since: 0, position: 1 });
  expect(q.check("stage:later", false)).toMatchObject({ position: 2 });
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(q.check(LIVE, false)).toBeNull();
  expect(q.check("stage:later", false)).toMatchObject({ position: 1, heldBy: "queue" });
});

test("a stage released from a long hold is ahead of later work before its own next check", () => {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS), q = f.open(), held = new Set(["stage:one", "stage:two"]);
  q.check("stage:one", false); q.check("stage:two", false);
  q.reconcile("stage:", held, new Set());
  f.at(CPU_QUEUE_MAX_WAIT_MS - 1);
  q.reconcile("stage:", held); // the hold ends; neither stage has ticked yet
  expect(q.check("workflow:later", true)).toMatchObject({ position: 3 });
  expect(q.check("command:later", true, captureProcessIdentity(process.pid), false)).toBeNull();
  expect(q.check("stage:two", false)).toMatchObject({ since: 0, position: 2 });
  f.at(CPU_QUEUE_MAX_WAIT_MS);
  expect(q.check("stage:one", false)).toBeNull();
});

/* Command owners as the machine queue judges them (cpuOwnerStatus), here or
   in a signal sandbox: this process, a recorded start this process does not
   have, and a process recorded in a PID namespace nothing here can read. */
function owners() {
  const live = cpuOwnerIdentity(process.pid);
  const foreignEpoch = live.bootEpoch!.replace(/pid:\[\d+\]$/, "pid:[1]");
  expect(foreignEpoch).not.toBe(live.bootEpoch);
  return { live, dead: { ...live, startIdentity: `${live.pid}:1` }, foreign: { pid: 4242, startIdentity: "4242:1", bootEpoch: foreignEpoch } };
}
function ownerFixture(status = cpuOwnerStatus) {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS), lines: string[] = [];
  const open = () => { const q = new CpuAdmissionQueue(f.file, f.now, CPU_QUEUE_SPACING_MS, CPU_QUEUE_MAX_WAIT_MS, CPU_QUEUE_UNPOLLED_MS, { status: identity => status(identity), exited: cpuOwnerExited, log: line => lines.push(line) }); queues.push(q); return q; };
  const read = <T>(sql: string) => { const db = new Database(f.file, { readonly: true }); try { return db.query<T, []>(sql).all(); } finally { db.close(); } };
  return { ...f, open, lines, read };
}

test("the machine queue reads each fake owner as the incident's observer does", () => {
  const { live, dead, foreign } = owners();
  expect([cpuOwnerStatus(live), cpuOwnerStatus(dead), cpuOwnerStatus(foreign)]).toEqual(["alive", "dead", "unverified"]);
  expect(cpuOwnerExited(foreign)).toBe(false);
});

test("a dead owner at the head is removed at the next check with one reason line", () => {
  const f = ownerFixture(), q = f.open(), { live, dead } = owners();
  expect(q.check("command:gone", false, dead)).toMatchObject({ position: 1 });
  expect(f.lines).toEqual([]);
  expect(q.check("command:next", true, live)).toBeNull();
  expect(f.lines).toEqual([`removed command:gone: its owner process ${live.pid} has exited`]);
  expect(q.check("command:third", false, live)).toMatchObject({ position: 1 });
  expect(f.lines).toHaveLength(1);
  expect(f.read("SELECT key FROM tickets")).toEqual([{ key: "command:third" }]);
});

test("an owner from another PID namespace that stops checking in stops holding the head, once, and keeps its row", () => {
  const f = ownerFixture(), q = f.open(), { live, foreign } = owners();
  // The incident: a sandboxed gate queued under its own namespace's PID and went away.
  expect(q.check("command:foreign", false, foreign)).toMatchObject({ since: 0, position: 1 });
  f.at(CPU_QUEUE_UNPOLLED_MS);
  expect(q.check("command:here", false, live)).toMatchObject({ position: 2 }); // within the bound it still counts
  expect(f.lines).toEqual([]);
  // Hours later the stalled reading is what the lanes showed; one check ends it.
  const late = CPU_QUEUE_MAX_WAIT_MS + 12 * 60_000;
  f.at(late);
  expect(q.check("command:here", false, live, false)).toBeNull();
  expect(f.lines).toEqual([`passed over command:foreign: its owner process 4242 cannot be verified from here and has not checked in for ${(CPU_QUEUE_MAX_WAIT_MS + 12 * 60_000) / 1_000} s; its next check returns it to its place`]);
  expect(q.check("command:here", true, live)).toBeNull();
  for (let at = 5_000; at <= 20_000; at += 5_000) {
    f.at(late + at);
    expect(q.check("command:later", false, live)).toMatchObject({ since: late + 5_000, position: 1 });
  }
  expect(f.lines).toHaveLength(1);
  expect(f.read("SELECT key FROM tickets ORDER BY seq")).toEqual([{ key: "command:foreign" }, { key: "command:later" }]);
  // Its gate was only stopped: its own check returns it to its place and age.
  expect(q.check("command:foreign", false, foreign, false)).toBeNull();
  expect(q.check("command:later", false, live)).toMatchObject({ position: 2 });
  expect(f.read("SELECT key FROM suspended UNION ALL SELECT key FROM unpolled")).toEqual([]);
});

test("an owner from another PID namespace that keeps checking in holds the head past the bound", () => {
  const f = ownerFixture(), q = f.open(), { live, foreign } = owners();
  expect(q.check("command:foreign", true, foreign, false)).toBeNull();
  for (let at = 5_000; at <= CPU_QUEUE_UNPOLLED_MS * 3; at += 5_000) {
    f.at(at);
    expect(q.check("command:foreign", true, foreign, false)).toBeNull();
    expect(q.check("command:here", true, live)).toMatchObject({ position: 2 });
  }
  expect(f.lines).toEqual([]);
});

test("a live owner the kernel verifies keeps the head however long it stays silent", () => {
  const f = ownerFixture(), q = f.open(), { live } = owners();
  // A command waiting for a slot it cannot get stops checking only if it hangs.
  expect(q.check("command:holder", true, live, false)).toBeNull();
  for (const at of [CPU_QUEUE_UNPOLLED_MS + 1, CPU_QUEUE_MAX_WAIT_MS * 3, CPU_QUEUE_ABANDONED_MS + 1]) {
    f.at(at);
    expect(q.check("command:later", true, live)).toMatchObject({ position: 2 });
  }
  expect(f.lines).toEqual([]);
  expect(f.read("SELECT key FROM suspended")).toEqual([]);
});

for (const platform of ["linux", "win32"] as const) test.skipIf(platform === "linux" && process.platform !== "linux")(
  `an unpolled bounded gate and its peers keep a one-slot queue consistent (${platform})`, async () => {
    const f = ownerFixture();
    // Like the wrapper, keep each owner alive while fresh helpers open SQLite
    // for its polls and claims. Simulate portable admission on the same host
    // by switching only the queue policy after initializing native PID probes.
    const startOwner = () => Bun.spawn([process.execPath, "-e", "for await (const chunk of Bun.stdin.stream()) void chunk"], { stdin: "pipe" });
    const workers = { head: startOwner(), peer: startOwner(), later: startOwner(), restarted: undefined as ReturnType<typeof startOwner> | undefined };
    const script = `
      const [file, runtime, legacyRuntime, identityModule, platform, at, elapsed, action, key, pid] = process.argv.slice(1);
      const { CpuAdmissionQueue, ACTIVE_GATE_PREFIX } = await import(runtime);
      const { captureProcessIdentity } = await import(identityModule);
      const owner = captureProcessIdentity(Number(pid));
      if (!owner.startIdentity || !owner.bootEpoch) throw new Error("missing kernel owner identity");
      Object.defineProperty(process, "platform", { value: platform });
      if (action === "legacy-poll") {
        const { V2CpuAdmissionQueue } = await import(legacyRuntime);
        const legacy = new V2CpuAdmissionQueue(file, () => Number(at));
        try { console.log(JSON.stringify(legacy.check(key, true, owner, false, undefined, true))); }
        finally { legacy.close(); }
        process.exit(0);
      }
      const queue = new CpuAdmissionQueue(file, () => Number(at), undefined, undefined, undefined, undefined, undefined,
        () => ({ domain: "fixture-boot", ms: Number(elapsed) }));
      try {
        let wait = null;
        if (action === "release") queue.releaseGateSlot(ACTIVE_GATE_PREFIX + key, JSON.stringify(owner));
        else wait = queue.check(key, true, owner, action === "claim", undefined, true,
          action === "claim" ? { lastBeforeProbe: queue.lastAdmission(), slot: null, cap: 1 } : undefined);
        console.log(JSON.stringify({ wait, slots: queue.activeGateSlots().map(slot => slot.key) }));
      } finally { queue.close(); }
    `;
    const run = (name: keyof typeof workers, at: number, action = "claim", elapsed = at) => {
      const result = spawnSync(process.execPath, ["-e", script, f.file, path.join(import.meta.dir, "cpuAdmission.ts"),
        path.join(import.meta.dir, "cpuAdmission.v2.fixture.ts"), path.resolve(import.meta.dir, "../processIdentity.ts"), platform, String(at), String(elapsed), action,
        `command:bounded:${name}`, String(workers[name]!.pid)], { encoding: "utf8", timeout: 5_000 });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const activePeer = ["command:gate-active:command:bounded:peer"];
    const pastBound = CPU_QUEUE_UNPOLLED_MS + 1;
    try {
      const headWall = 300_000;
      const rolledBack = platform === "linux" ? 300_000 : 0;
      const wall = (elapsed: number) => headWall + elapsed - rolledBack;
      expect(run("head", headWall, "poll", 0)).toEqual({ wait: null, slots: [] });
      expect(run("peer", wall(CPU_QUEUE_UNPOLLED_MS), "claim", CPU_QUEUE_UNPOLLED_MS))
        .toMatchObject({ wait: { position: 2, since: wall(CPU_QUEUE_UNPOLLED_MS) }, slots: [] });
      if (platform === "win32") {
        expect(run("peer", wall(pastBound), "claim", pastBound)).toMatchObject({ wait: { position: 2 }, slots: [] });
        expect(f.read("SELECT key FROM unpolled")).toEqual([]);
        workers.head.stdin.end();
        expect(await workers.head.exited).toBe(0);
        expect(run("peer", wall(pastBound), "claim", pastBound)).toEqual({ wait: null, slots: activePeer });
        return;
      }

      expect(run("peer", wall(pastBound), "claim", pastBound)).toEqual({ wait: null, slots: activePeer });
      expect(f.read("SELECT key FROM unpolled")).toEqual([{ key: "command:bounded:head" }]);
      const whileHeld = wall(pastBound) + CPU_QUEUE_SPACING_MS;
      expect(run("later", pastBound, "poll")).toMatchObject({ wait: { position: 1 } });
      expect(run("head", whileHeld)).toMatchObject({ wait: { position: 1, since: headWall, heldBy: "queue" }, slots: activePeer });
      expect(run("later", whileHeld)).toMatchObject({ wait: { position: 2 }, slots: activePeer });
      expect(f.read("SELECT key FROM unpolled")).toEqual([]);

      workers.head.stdin.end();
      expect(await workers.head.exited).toBe(0);
      workers.restarted = startOwner();
      expect(run("restarted", whileHeld)).toMatchObject({ wait: { position: 2, since: whileHeld }, slots: activePeer });
      expect(f.read("SELECT key FROM tickets WHERE key = 'command:bounded:head'")).toEqual([]);
      expect(run("later", whileHeld)).toMatchObject({ wait: { position: 1, heldBy: "queue" }, slots: activePeer });
      expect(run("peer", whileHeld, "release")).toEqual({ wait: null, slots: [] });
      expect(run("later", whileHeld)).toEqual({ wait: null, slots: ["command:gate-active:command:bounded:later"] });

      // A mixed-version writer may repeat exactly the prior wall timestamp.
      // Its real poll still invalidates the old boot-relative sample.
      expect(run("later", whileHeld, "release")).toEqual({ wait: null, slots: [] });
      const replayWall = whileHeld + CPU_QUEUE_SPACING_MS;
      expect(run("restarted", replayWall, "poll")).toEqual({ wait: null, slots: [] });
      const sample = () => f.read("SELECT linux_poll FROM tickets WHERE key = 'command:bounded:restarted'");
      expect(sample()).toEqual([{ linux_poll: `fixture-boot:${replayWall}` }]);
      expect(run("restarted", replayWall, "legacy-poll")).toBeNull();
      expect(sample()).toEqual([{ linux_poll: null }]);
      const observed = replayWall + CPU_QUEUE_UNPOLLED_MS + 1;
      expect(run("peer", replayWall, "poll", observed)).toMatchObject({ wait: { position: 2 } });
      expect(sample()).toEqual([{ linux_poll: `fixture-boot:${observed}` }]);
    } finally {
      for (const worker of Object.values(workers)) if (worker?.exitCode === null) worker.kill();
      await Promise.all(Object.values(workers).map(worker => worker?.exited));
    }
  }, 15_000);

// Each poller converts its boot clock out of its own time namespace, so a
// silent head ages on one clock however its peers were launched. A boot-clock
// offset would also shift the start times procfs reports to that poller, so the
// shifted poller moves only its monotonic clock.
const timeNamespaces = process.platform === "linux" && spawnSync("unshare",
  ["--user", "--map-root-user", "--time", "--monotonic", "1", "--fork", "true"], { timeout: 5_000 }).status === 0;
test.skipIf(!timeNamespaces)("pollers in different time namespaces pass over a silent head at the bound and its next poll restores its place", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpu-admission-timens-")); directories.push(dir);
  const file = path.join(dir, "queue.sqlite"), bound = 1_200;
  const worker = `
    const [file, key, runtime, identityModule, sandboxModule, bound] = process.argv.slice(1);
    const { CpuAdmissionQueue } = await import(runtime);
    const { captureProcessIdentity } = await import(identityModule);
    const { cpuOwnerStatus, cpuOwnerExited } = await import(sandboxModule);
    const queue = new CpuAdmissionQueue(file, Date.now, 0, undefined, Number(bound), { status: cpuOwnerStatus, exited: cpuOwnerExited });
    const owner = captureProcessIdentity(process.pid);
    console.log(JSON.stringify({ domain: require("node:fs").readlinkSync("/proc/self/ns/time") }));
    for await (const _ of console) {
      const wait = queue.check("command:bounded:" + key, true, owner, false, undefined, true);
      console.log(JSON.stringify({ position: wait?.position ?? 1 }));
    }
    queue.close();
  `;
  const started: Bun.Subprocess<"pipe", "pipe", "inherit">[] = [];
  const start = async (key: string, namespace: string[]) => {
    const child = Bun.spawn([...namespace, process.execPath, "-e", worker, file, key, path.join(import.meta.dir, "cpuAdmission.ts"),
      path.resolve(import.meta.dir, "../processIdentity.ts"), path.join(import.meta.dir, "signalSandboxContext.ts"), String(bound)],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    started.push(child);
    const reader = child.stdout.getReader(), decoder = new TextDecoder();
    let buffered = "";
    const next = async () => {
      while (!buffered.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`${key} exited`);
        buffered += decoder.decode(chunk.value, { stream: true });
      }
      const line = buffered.slice(0, buffered.indexOf("\n"));
      buffered = buffered.slice(line.length + 1);
      return JSON.parse(line);
    };
    const { domain } = await next() as { domain: string };
    return { domain, poll: async () => { child.stdin.write("poll\n"); child.stdin.flush(); return (await next() as { position: number }).position; } };
  };
  const unshare = (...extra: string[]) => ["unshare", "--user", "--map-root-user", "--time", ...extra, "--fork"];
  const passedOver = () => {
    const db = new Database(file, { readonly: true });
    try { return db.query<{ key: string }, []>("SELECT key FROM unpolled ORDER BY key").all().map(row => row.key); }
    finally { db.close(); }
  };
  try {
    const head = await start("head", unshare("--pid", "--mount-proc"));
    const host = await start("host", []);
    const shifted = await start("shifted", unshare("--monotonic", "500000"));
    expect(new Set([head.domain, host.domain, shifted.domain]).size).toBe(3);
    expect(await head.poll()).toBe(1);
    const headPolled = performance.now();
    // Within the bound the silent head keeps its place for both pollers.
    expect([await host.poll(), await shifted.poll()]).toEqual([2, 3]);
    expect(passedOver()).toEqual([]);
    let pair: number[] = [];
    while (performance.now() - headPolled < bound + 600) {
      await Bun.sleep(200);
      pair = [await host.poll(), await shifted.poll()];
    }
    expect(pair).toEqual([1, 2]);
    expect(passedOver()).toEqual(["command:bounded:head"]);
    // The head's next poll returns it to the front of the queue.
    expect(await head.poll()).toBe(1);
    expect(passedOver()).toEqual([]);
    expect([await host.poll(), await shifted.poll()]).toEqual([2, 3]);
  } finally {
    for (const child of started) child.stdin.end();
    await Promise.all(started.map(child => Promise.race([child.exited, Bun.sleep(3_000).then(() => { child.kill(); return child.exited; })])));
  }
}, 20_000);

test("an unverifiable owner silent for a day is removed with one reason line", () => {
  const f = ownerFixture(), q = f.open(), { foreign } = owners();
  q.check("command:foreign", false, foreign);
  f.at(CPU_QUEUE_UNPOLLED_MS + 1);
  expect(q.check("stage:probe", false)).toMatchObject({ position: 1 });
  f.at(CPU_QUEUE_ABANDONED_MS + 1);
  expect(q.check("stage:probe", false, undefined, false)).toBeNull();
  expect(f.lines).toHaveLength(2);
  expect(f.lines[1]).toBe("removed command:foreign: its owner process 4242 cannot be verified from here and has not checked in for 24 h");
  expect(f.read("SELECT key FROM tickets UNION ALL SELECT key FROM suspended UNION ALL SELECT key FROM unpolled")).toEqual([{ key: "stage:probe" }]);
});

test("an owned ticket an older release keeps polling stays at the head for a checker that cannot verify its owner", async () => {
  // The older release runs where its owner is visible; the current checker
  // cannot see that process. The shared trigger records the older release's polls.
  const child = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try {
    const owner = captureProcessIdentity(child.pid);
    const f = ownerFixture(identity => identity.pid === child.pid ? "unverified" : cpuOwnerStatus(identity));
    const q = f.open(), older = new PrePollCpuAdmissionQueue(f.file, f.now); queues.push(older);
    expect(older.check("command:older", true, owner, false)).toBeNull();
    for (let at = 5_000; at <= CPU_QUEUE_UNPOLLED_MS * 3; at += 5_000) {
      f.at(at);
      expect(older.check("command:older", true, owner, false)).toBeNull();
      expect(q.check("command:later", true, captureProcessIdentity(process.pid))).toMatchObject({ position: 2 });
    }
    expect(f.lines).toEqual([]);
    // Its release stops checking: past the bound the current checker passes it over.
    f.at(CPU_QUEUE_UNPOLLED_MS * 4 + 1);
    expect(q.check("command:later", true, captureProcessIdentity(process.pid))).toBeNull();
    expect(f.lines).toEqual([`passed over command:older: its owner process ${child.pid} cannot be verified from here and has not checked in for 60 s; its next check returns it to its place`]);
  } finally { child.kill(); await child.exited; }
});

/* A release that predates polls shares the file with the current one for as
   long as it serves. These cases run its own queue class beside the current
   one, on one file and one clock. */
function mixed() {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS);
  let now = 0;
  const older = () => { const q = new PrePollCpuAdmissionQueue(f.file, () => now); queues.push(q); return q; };
  const read = <T>(sql: string) => { const db = new Database(f.file, { readonly: true }); try { return db.query<T, []>(sql).all(); } finally { db.close(); } };
  const row = (key: string) => read<{ key: string; seq: number; since: number }>("SELECT key, seq, since FROM tickets").find(ticket => ticket.key === key) ?? null;
  return { ...f, older, read, row, clock: () => now, at: (value: number) => { now = value; f.at(value); } };
}

test("a stage an older release keeps polling holds its place against a current checker", () => {
  const m = mixed(), older = m.older(), q = m.open();
  // An orphan at the head, then the older release's stage under pressure.
  q.check(FOREIGN, false);
  expect(older.check(LIVE, false)).toMatchObject({ position: 2 });
  const first = m.row(LIVE)!;
  for (let tick = 5_000; tick <= CPU_QUEUE_UNPOLLED_MS + 5_000; tick += 5_000) { m.at(tick); older.check(LIVE, false); }
  // The orphan is passed over; the polled stage is not, so later work waits behind it.
  expect(q.check("stage:later", true)).toMatchObject({ since: CPU_QUEUE_UNPOLLED_MS + 5_000, position: 2 });
  expect(q.check("stage:push", true)).toMatchObject({ position: 3 });
  expect(m.row(LIVE)).toEqual(first);
  // Its release stops: within the bound of its last poll it is passed over too.
  m.at(m.clock() + CPU_QUEUE_UNPOLLED_MS + 1);
  expect(q.check("stage:later", true)).toBeNull();
  expect(q.check("stage:push", true)).toMatchObject({ position: 1 }); // spacing still separates the two starts
  expect(m.row(LIVE)).toEqual(first);
  // Back again, the older release finds its stage where it left it, ahead of the command.
  expect(older.check(LIVE, false)).toMatchObject({ since: 0, position: 1 });
  expect(q.check("stage:push", true)).toMatchObject({ position: 2 });
});

test("a stage an older release polls for more than a day behind a live command keeps its row", () => {
  const m = mixed(), older = m.older(), q = m.open(), owner = captureProcessIdentity(process.pid);
  expect(older.check("command:long", true, owner, false)).toBeNull();
  expect(older.check(LIVE, true)).toMatchObject({ position: 2 });
  const first = m.row(LIVE)!;
  for (const tick of [5_000, CPU_QUEUE_UNPOLLED_MS, CPU_QUEUE_ABANDONED_MS - 5_000, CPU_QUEUE_ABANDONED_MS + 5_000]) { m.at(tick); older.check(LIVE, true); }
  m.at(CPU_QUEUE_ABANDONED_MS + 10_000);
  expect(q.check("stage:later", true)).toMatchObject({ position: 2 });
  expect(m.row(LIVE)).toEqual(first);
  expect(older.check(LIVE, true)).toMatchObject({ since: 0, position: 2 });
});

test("an orphan at the head stops holding an older release's live stage and a later command", () => {
  const m = mixed(), older = m.older(), q = m.open(), owner = captureProcessIdentity(process.pid);
  // The incident with two releases serving: the orphan, the older release's
  // stage, a command of the current one. Each waiter checks every five seconds.
  older.check(FOREIGN, false);
  const orphan = m.row(FOREIGN)!;
  const admitted: Record<string, number> = {};
  for (let tick = 0; tick <= CPU_QUEUE_UNPOLLED_MS + 20_000; tick += 5_000) {
    m.at(tick);
    if (!(LIVE in admitted)) {
      const wait = older.check(LIVE, true);
      if (!wait) admitted[LIVE] = tick;
      else if (tick <= CPU_QUEUE_UNPOLLED_MS) expect(wait).toMatchObject({ since: 0, position: 2 }); // within the bound the orphan counts
    }
    q.check("stage:observer", false); // housekeeping continues after the independent command starts
    if (!("command" in admitted)) {
      const wait = q.check("command:later", true, owner);
      if (!wait) admitted.command = tick;
      else expect(wait).toMatchObject({ position: 1 }); // shared spacing can hold the independent command
    }
  }
  // The first current check past the bound passes the orphan over for both
  // releases; the stage starts at its next tick. The independent command already ran.
  expect(admitted).toEqual({ [LIVE]: CPU_QUEUE_UNPOLLED_MS + 10_000, command: 0 });
  expect(m.row(FOREIGN)).toEqual(orphan);
  // Its instance was only restarting: its own check returns it to its place and age.
  expect(older.check(FOREIGN, false)).toMatchObject({ since: 0, position: 1 });
  expect(m.read("SELECT key FROM unpolled")).toEqual([]);
});

test("an older release's reconcile cannot return a passed-over ticket to the head, and removes it whole", () => {
  const m = mixed(), older = m.older(), q = m.open(), owner = captureProcessIdentity(process.pid);
  const orphan = "stage:orphan";
  older.check(orphan, false);
  m.at(CPU_QUEUE_UNPOLLED_MS + 1);
  expect(q.check("command:first", true, owner)).toBeNull();
  // Reconciling the ticket as eligible polls nothing, so it stays passed over.
  for (const tick of [70_000, 75_000, 80_000]) { m.at(tick); older.reconcile("stage:", new Set([orphan])); }
  expect(older.check(LIVE, true)).toBeNull();
  // A fence's hold replaces the passing over, and the release ends it once.
  older.reconcile("stage:", new Set([orphan]), new Set());
  expect(m.read("SELECT key FROM unpolled")).toEqual([]);
  expect(m.read("SELECT key FROM suspended")).toEqual([{ key: orphan }]);
  m.at(CPU_QUEUE_UNPOLLED_MS * 3);
  expect(q.check("command:second", true, owner)).toBeNull(); // held: it does not count
  older.reconcile("stage:", new Set([orphan]));
  m.at(CPU_QUEUE_UNPOLLED_MS * 3 + CPU_QUEUE_SPACING_MS);
  expect(q.check("command:third", true, owner, false)).toBeNull();
  m.at(CPU_QUEUE_UNPOLLED_MS * 4 + CPU_QUEUE_SPACING_MS + 1);
  expect(q.check("command:third", true, owner)).toBeNull();
  expect(m.read("SELECT key FROM unpolled")).toEqual([{ key: orphan }]);
  // The stage is gone for its release: nothing of the ticket stays behind.
  older.reconcile("stage:", new Set());
  expect(m.read("SELECT key FROM tickets UNION ALL SELECT key FROM suspended UNION ALL SELECT key FROM unpolled")).toEqual([]);
});

test("a stage an older release releases from a hold is ahead of later work before its next check", () => {
  const m = mixed(), older = m.older(), q = m.open(), active = new Set([LIVE]);
  older.check(LIVE, false);
  const first = m.row(LIVE)!;
  m.at(5_000);
  older.check(LIVE, false);
  older.reconcile("stage:", active, new Set()); // another fence holds it
  m.at(CPU_QUEUE_UNPOLLED_MS + 5_001);
  older.reconcile("stage:", active); // the hold ends; the stage has not ticked yet
  expect(q.check("stage:later", true)).toMatchObject({ position: 2 });
  expect(q.check("command:later", true, captureProcessIdentity(process.pid), false)).toBeNull();
  expect(older.check(LIVE, false)).toMatchObject({ since: 0, position: 1 });
  expect(m.row(LIVE)).toEqual(first);
});

test("a stage an older release held for more than a day keeps its row and its place at the release", () => {
  const m = mixed(), older = m.older(), q = m.open(), active = new Set([LIVE]), owner = captureProcessIdentity(process.pid);
  older.check(LIVE, false);
  const first = m.row(LIVE)!;
  m.at(5_000);
  older.reconcile("stage:", active, new Set());
  m.at(CPU_QUEUE_ABANDONED_MS + 10_000);
  expect(q.check("command:probe", true, owner)).toBeNull(); // held: passed, and kept
  expect(m.row(LIVE)).toEqual(first);
  m.at(CPU_QUEUE_ABANDONED_MS + 15_000);
  older.reconcile("stage:", active);
  expect(q.check("stage:later", true)).toMatchObject({ position: 2 });
  expect(q.check("command:later", true, owner, false)).toBeNull();
  expect(m.row(LIVE)).toEqual(first);
  expect(older.check(LIVE, false)).toBeNull(); // first in line and long past its own bound
  expect(q.check("command:later", true, owner)).toMatchObject({ position: 1 }); // spacing behind the stage
});

/* A second process that opens the file and checks at the moment the first one
   reads its clock, which the first cut of this change did between adding the
   column and giving the queued tickets their bound. */
function checkInAnotherProcess(file: string, clock: number, key: string, owner: ReturnType<typeof captureProcessIdentity>) {
  const script = `const { CpuAdmissionQueue } = await import(process.argv[1]); const q = new CpuAdmissionQueue(process.argv[2], () => Number(process.argv[3])); process.stdout.write(JSON.stringify(q.check(process.argv[4], true, JSON.parse(process.argv[5])))); q.close();`;
  const child = spawnSync(process.execPath, ["-e", script, path.join(import.meta.dir, "cpuAdmission.ts"), file, String(clock), key, JSON.stringify(owner)], { encoding: "utf8", timeout: 30_000 });
  if (child.status !== 0) throw new Error(`second checker failed: ${child.stderr}`);
  return JSON.parse(child.stdout) as { position: number } | null;
}

test("two releases opening an older queue at once never remove a live, just-polled stage", () => {
  const m = mixed(), older = m.older(), owner = captureProcessIdentity(process.pid);
  expect(older.check("command:long", true, owner, false)).toBeNull();
  expect(older.check(LIVE, true)).toMatchObject({ since: 0, position: 2 });
  const first = m.row(LIVE)!, day = 2 * CPU_QUEUE_ABANDONED_MS;
  m.at(day);
  older.check(LIVE, true);
  let other: ReturnType<typeof checkInAnotherProcess> | undefined;
  let installedSchema: unknown[] = [];
  const q = new CpuAdmissionQueue(m.file, () => {
    if (other === undefined) {
      other = checkInAnotherProcess(m.file, day, "command:later", owner);
      installedSchema = m.read("PRAGMA schema_version");
    }
    return m.clock();
  }, CPU_QUEUE_SPACING_MS, CPU_QUEUE_MAX_WAIT_MS, CPU_QUEUE_UNPOLLED_MS);
  queues.push(q);
  expect(other).toMatchObject({ position: 2 });
  expect(m.read("PRAGMA schema_version")).toEqual(installedSchema);
  expect(m.row(LIVE)).toEqual(first);
  expect(q.check("command:later", true, owner)).toMatchObject({ position: 2 });
  expect(older.check(LIVE, true)).toMatchObject({ since: 0, position: 2 });
});

test("releases racing to open an older queue describe it once and keep its live stage", async () => {
  const m = mixed(), older = m.older(), owner = captureProcessIdentity(process.pid);
  expect(older.check("command:long", true, owner, false)).toBeNull();
  older.check(LIVE, true);
  const first = m.row(LIVE)!, day = 2 * CPU_QUEUE_ABANDONED_MS;
  m.at(day);
  older.check(LIVE, true);
  const script = `const { CpuAdmissionQueue } = await import(process.argv[1]); const q = new CpuAdmissionQueue(process.argv[2], () => Number(process.argv[3])); process.stdout.write(JSON.stringify(q.check(process.argv[4], true, JSON.parse(process.argv[5])))); q.close();`;
  const children = Array.from({ length: 6 }, (_, index) => Bun.spawn([process.execPath, "-e", script, path.join(import.meta.dir, "cpuAdmission.ts"), m.file, String(day), `command:racer-${index}`, JSON.stringify(owner)], { stdout: "pipe", stderr: "pipe" }));
  const waits = await Promise.all(children.map(async child => {
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`racing checker failed: ${error}`);
    return (JSON.parse(out) as { position: number }).position;
  }));
  // Every racer queued behind the command in its lane, none in its place.
  expect(waits.sort()).toEqual([2, 3, 4, 5, 6, 7]);
  expect(m.row(LIVE)).toEqual(first);
  expect(m.read<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'")).toEqual([{ n: 9 }]);
  expect(older.check(LIVE, true)).toMatchObject({ since: 0, position: 2 });
});

test("a queue the first cut of this change left half-described keeps its live tickets", () => {
  const m = mixed(), older = m.older();
  older.check(LIVE, false);
  const first = m.row(LIVE)!;
  // The column and the single trigger of that cut, and no bound on the ticket.
  const cut = new Database(m.file);
  cut.exec("ALTER TABLE tickets ADD COLUMN polled INTEGER");
  cut.exec("CREATE TRIGGER tickets_polled BEFORE INSERT ON tickets BEGIN UPDATE tickets SET polled = NEW.since WHERE key = NEW.key; END");
  cut.close();
  m.at(2 * CPU_QUEUE_ABANDONED_MS);
  const q = m.open();
  expect(q.check("stage:later", true)).toMatchObject({ position: 2 });
  expect(m.row(LIVE)).toEqual(first);
  expect(m.read("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")).toEqual(
    ["legacy_gate_retired", "suspended_hold", "suspended_keep", "suspended_release", "tickets_fifo", "tickets_gone", "tickets_linux_poll_reset", "tickets_poll", "tickets_queued"].map(name => ({ name })));
  m.at(2 * CPU_QUEUE_ABANDONED_MS + CPU_QUEUE_UNPOLLED_MS + 1);
  expect(q.check("stage:later", true)).toBeNull();
});

test("a queue written before polls were recorded gives its tickets one bound from the first current open", () => {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS);
  const legacy = new Database(f.file, { create: true });
  legacy.exec("CREATE TABLE tickets (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, since INTEGER NOT NULL, owner TEXT)");
  legacy.query("INSERT INTO tickets (key, since, owner) VALUES (?, 0, NULL)").run(FOREIGN);
  legacy.close();
  // An hour-old ticket may belong to a release still polling it every five seconds.
  f.at(3_600_000);
  const q = f.open(), again = f.open(); // two releases opening the same file both migrate it
  expect(q.check(LIVE, true)).toMatchObject({ position: 2 });
  f.at(3_600_000 + CPU_QUEUE_UNPOLLED_MS);
  expect(q.check(LIVE, true)).toMatchObject({ position: 2 });
  f.at(3_600_000 + CPU_QUEUE_UNPOLLED_MS + 1);
  expect(q.check(LIVE, true)).toBeNull();
  expect(again.check(FOREIGN, true)).toMatchObject({ since: 0, position: 1 });
});

test("an ownerless ticket nobody has polled for a day is removed; a held one stays", () => {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS), q = f.open();
  const keys = () => {
    const db = new Database(f.file, { readonly: true });
    try { return db.query<{ key: string }, []>("SELECT key FROM tickets ORDER BY seq").all().map(row => row.key); } finally { db.close(); }
  };
  q.check(FOREIGN, false); q.check("stage:held", false); q.suspend("stage:held");
  f.at(CPU_QUEUE_ABANDONED_MS);
  expect(q.check("command:probe", true)).toBeNull();
  expect(keys()).toEqual([FOREIGN, "stage:held"]);
  f.at(CPU_QUEUE_ABANDONED_MS + CPU_QUEUE_SPACING_MS);
  expect(q.check("command:probe", true)).toBeNull();
  expect(keys()).toEqual(["stage:held"]);
});

test("a head past its bound while nothing is admitted reads as a stalled queue", () => {
  const f = fixture(CPU_QUEUE_UNPOLLED_MS), q = f.open();
  // A polled head that never claims, such as a command waiting for a slot.
  const holder = captureProcessIdentity(process.pid);
  expect(q.check("command:holder", true, holder, false)).toBeNull();
  expect(q.check("command:follower", true, holder)).toEqual({ since: 0, position: 2, waitedMs: 0, heldBy: "queue" });
  f.at(CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_STALE_GRACE_MS);
  q.check("command:holder", true, holder, false);
  expect(q.check("command:follower", true, holder)?.stalledMs).toBeUndefined();
  f.at(CPU_QUEUE_MAX_WAIT_MS + 62 * 60_000);
  q.check("command:holder", true, holder, false);
  const wait = q.check("command:follower", true, holder)!;
  expect(wait).toMatchObject({ position: 2, stalledMs: 62 * 60_000 });
  expect(cpuQueueDetail(wait.position, wait.waitedMs, wait.stalledMs)).toBe("Waiting for the CPU queue · 2nd · stalled for 62 min · normal priority");
  // Admission moving again clears the reading at once.
  expect(q.check("command:holder", true, holder)).toBeNull();
  expect(q.check("command:follower", true, holder)).toEqual({ since: 0, position: 1, waitedMs: CPU_QUEUE_MAX_WAIT_MS + 62 * 60_000, heldBy: "queue" });
});

test("elapsed queue and pressure details round-trip; obsolete estimates are rejected", () => {
  expect(parseCpuQueueDetail("Waiting for the CPU queue · 2nd · up to 7 min")).toBeNull();
  expect(cpuQueueDetail(1, 299_999, undefined, "high", "pressure")).toBe("Waiting for the CPU queue · 1st · held by CPU pressure · waited 4 min · high priority");
  for (const suffix of ["", " · Viewer publication: owner; owner viewer, epoch 1"]) {
    expect(parseCpuQueueDetail(`${cpuQueueDetail(1, 299_999, undefined, "high", "pressure")}${suffix}`)).toEqual({ position: 1, minutes: 4, heldBy: "pressure", priority: "high" });
  }
  expect(parseCpuQueueDetail(`${cpuQueueDetail(1, 0, undefined, "normal", "pressure")} · unknown detail`)).toBeNull();
  expect(parseCpuQueueDetail(cpuQueueDetail(7, 1, 62 * 60_000))).toEqual({ position: 7, minutes: 62, heldBy: "queue", priority: "normal", stalled: true });
  expect(parseCpuQueueDetail(`${cpuQueueDetail(7, 1, 90_000)} · Viewer publication: owner; owner viewer, epoch 1`)).toEqual({ position: 7, minutes: 1, heldBy: "queue", priority: "normal", stalled: true });
  expect(parseCpuQueueDetail("Waiting for the CPU queue · 2nd · stalled for 3 min · unknown detail")).toBeNull();
});

 test.each(["high", "normal", "low"] as const)("new %s queue text round-trips beside legacy text", priority => {
  expect(parseCpuQueueDetail(cpuQueueDetail(3, 120_000, undefined, priority))).toEqual({ position: 3, minutes: 2, heldBy: "queue", priority });
  expect(parseCpuQueueDetail(cpuQueueDetail(3, 0, 180_000, priority))).toEqual({ position: 3, minutes: 3, heldBy: "queue", priority, stalled: true });
 });

test("warm opens preserve schema and can restart while another connection owns the writer", () => {
  const f = fixture();
  f.open().check("stage:queued", false);
  const db = new Database(f.file); queues.push(db);
  const before = db.query("PRAGMA schema_version").get();
  const rows = db.query("SELECT * FROM tickets").all();
  for (let restart = 0; restart < 2; restart++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = spawnSync(process.execPath, ["-e", `
        const { CpuAdmissionQueue } = await import(process.argv[1]);
        const queue = new CpuAdmissionQueue(process.argv[2], () => 0, undefined, undefined, undefined, undefined, 0);
        queue.close();
      `, path.join(import.meta.dir, "cpuAdmission.ts"), f.file], { env: process.env, encoding: "utf8", timeout: 5000 });
      expect(result.status, result.stderr).toBe(0);
    } finally { db.exec("ROLLBACK"); }
    expect(db.query("PRAGMA schema_version").get()).toEqual(before);
    expect(db.query("SELECT * FROM tickets").all()).toEqual(rows);
  }
});

test("owner and task priority probes leave the real queue writer available", () => {
  const f = fixture(), owner = captureProcessIdentity(process.pid);
  f.open().check("command:first", false, owner, false);
  const db = new Database(f.file); queues.push(db);
  db.exec("PRAGMA busy_timeout=0");
  let ownerProbes = 0, priorityProbes = 0;
  const writerAvailable = () => { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); };
  const q = new CpuAdmissionQueue(f.file, f.now, 0, undefined, undefined, {
    status: () => { writerAvailable(); ownerProbes++; return "alive"; }, exited: () => false,
  }, 0); queues.push(q);
  const read = cpuPriority.readCpuPriority;
  const probe = spyOn(cpuPriority, "readCpuPriority").mockImplementation(source => {
    writerAvailable(); priorityProbes++; return read(source);
  });
  try {
    // The empty binding is the production default for an unbound helper.
    expect(q.check("command:second", false, owner, false, cpuPriorityFromEnv({})))
      .toMatchObject({ position: 2 });
    expect(ownerProbes).toBe(1);
    expect(priorityProbes).toBe(1);
  } finally { probe.mockRestore(); }
});

for (const change of ["owner", "binding", "poll", "suspend", "insert", "cancel"]) {
  test(`a peer's ${change} during owner observation uses current rows without applying a stale decision`, () => {
    const f = fixture(), owner = captureProcessIdentity(process.pid), initial = f.open();
    initial.check("command:first", false, owner, false);
    const db = new Database(f.file); queues.push(db);
    db.exec("PRAGMA busy_timeout=0");
    let changed = false;
    const q = new CpuAdmissionQueue(f.file, f.now, 0, undefined, undefined, {
      status: () => {
        if (!changed) {
          changed = true;
          if (change === "owner") db.query("UPDATE tickets SET owner = ? WHERE key = 'command:first'").run(JSON.stringify({ ...owner, pid: 42 }));
          else if (change === "binding") db.query("UPDATE tickets SET source = ? WHERE key = 'command:first'").run(JSON.stringify(cpuPriorityFromEnv({})));
          else if (change === "poll") db.exec("UPDATE tickets SET polled = 1 WHERE key = 'command:first'");
          else if (change === "suspend") db.exec("INSERT INTO suspended VALUES ('command:first')");
          else if (change === "insert") db.exec("INSERT INTO tickets (key, since, owner) VALUES ('command:peer', 0, NULL)");
          else db.exec("DELETE FROM tickets WHERE key = 'command:first'");
        }
        return "alive";
      }, exited: () => false,
    }, 0); queues.push(q);
    expect(q.check("command:next", true, owner, false)?.position ?? 1)
      .toBe(change === "cancel" || change === "suspend" ? 1 : 2);
    expect(changed).toBe(true);
    expect(db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last).toBeNull();
    expect(q.check("command:next", true, owner, false)?.position ?? 1)
      .toBe(change === "cancel" || change === "suspend" ? 1 : 2);
  });
}

test("a priority read failure leaves the queue unchanged and succeeds after its database returns", () => {
  const f = fixture(), q = f.open(), source = { database: path.join(path.dirname(f.file), "tasks.sqlite"), taskIds: ["one"] };
  expect(() => q.check("stage:one", true, undefined, true, source)).toThrow();
  const db = new Database(f.file); queues.push(db);
  expect(db.query("SELECT * FROM tickets").all()).toEqual([]);
  expect(db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last).toBeNull();
  const tasks = new Database(source.database); queues.push(tasks);
  tasks.exec("CREATE TABLE state_rows (collection TEXT, row_key TEXT, value_json TEXT)");
  tasks.query("INSERT INTO state_rows VALUES ('tasks', 't:one', ?)").run(JSON.stringify({ priority: "high" }));
  expect(q.check("stage:one", true, undefined, true, source)).toBeNull();
});

test("a binding replaced during its priority read holds admission and is refreshed on retry", () => {
  const f = fixture(), q = f.open(), owner = captureProcessIdentity(process.pid);
  const database = path.join(path.dirname(f.file), "tasks.sqlite"), tasks = new Database(database); queues.push(tasks);
  tasks.exec("CREATE TABLE state_rows (collection TEXT, row_key TEXT, value_json TEXT)");
  for (const [id, priority] of [["one", "high"], ["two", "low"]]) {
    tasks.query("INSERT INTO state_rows VALUES ('tasks', ?, ?)").run(`t:${id}`, JSON.stringify({ priority }));
  }
  const first = { database, taskIds: ["one"] }, replacement = { database, taskIds: ["two"] };
  q.check("command:first", false, owner, false, first);
  const db = new Database(f.file); queues.push(db);
  db.exec("PRAGMA busy_timeout=0");
  let replaced = false;
  const read = cpuPriority.readCpuPriority;
  const probe = spyOn(cpuPriority, "readCpuPriority").mockImplementation(source => {
    const result = read(source);
    if (!replaced) {
      replaced = true;
      db.query("UPDATE tickets SET source = ? WHERE key = 'command:first'").run(JSON.stringify(replacement));
    }
    return result;
  });
  try {
    expect(q.check("command:next", true, owner)).toMatchObject({ heldBy: "queue" });
    expect(replaced).toBe(true);
    expect(db.query("SELECT key FROM tickets WHERE key = 'command:next'").get()).toEqual({ key: "command:next" });
    expect(db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last).toBeNull();
    expect(q.check("command:next", true, owner, false)).toBeNull(); // normal now precedes the replaced low binding
    expect(db.query("SELECT priority FROM tickets WHERE key = 'command:first'").get()).toEqual({ priority: 2 });
  } finally { probe.mockRestore(); }
});

/** Interleave a peer after observations, just before the real SQLite writer. */
function beforeNextWriter(run: () => void) {
  const transaction = Database.prototype.transaction;
  let pending = true;
  return spyOn(Database.prototype, "transaction").mockImplementation(function (this: Database, body: (...args: unknown[]) => unknown) {
    const wrapped = transaction.call(this, body);
    return Object.assign((...args: unknown[]) => wrapped(...args), {
      deferred: wrapped.deferred, exclusive: wrapped.exclusive,
      immediate: (...args: unknown[]) => {
        if (pending) { pending = false; run(); }
        return wrapped.immediate(...args);
      },
    });
  } as typeof transaction);
}

test.each(["high", "normal"])("a completed peer refresh to %s cannot be overwritten by an older sample of the same binding", priority => {
  const f = fixture(), a = f.open(), b = f.open(), tasks = priorityTasks(f.file);
  a.check("stage:target", false, undefined, false, tasks.source(["raised"]));
  a.check("stage:normal", false, undefined, false);
  const db = new Database(f.file); queues.push(db);
  const probe = beforeNextWriter(() => {
    tasks.set("raised", priority);
    expect(b.check("stage:target", false, undefined, false)?.position).toBe(1);
  });
  try {
    expect(a.check("stage:normal", true)).toMatchObject({ position: 2, heldBy: "queue" });
    expect(db.query("SELECT priority FROM tickets WHERE key = 'stage:target'").get()).toEqual({ priority: priority === "high" ? 0 : 1 });
    expect(db.query("SELECT last FROM admission").get()).toEqual({ last: null });
    // A fresh observation recovers without losing either ticket's order.
    expect(a.check("stage:normal", true)).toMatchObject({ position: 2, heldBy: "queue" });
    expect(a.check("stage:target", true)).toBeNull();
    f.at(CPU_QUEUE_SPACING_MS);
    expect(a.check("stage:normal", true)).toBeNull();
  } finally { probe.mockRestore(); }
});

test.each(["admit", "cancel"])("the production pressure waiter survives a peer priority refresh and can %s", async outcome => {
  const f = fixture(), directory = path.dirname(f.file), tasks = priorityTasks(f.file);
  const previousLockDir = process.env.LLV_GATE_LOCK_DIR;
  const previousPressure = process.env.DELEGATUS_CPU_PRESSURE;
  process.env.LLV_GATE_LOCK_DIR = directory;
  process.env.DELEGATUS_CPU_PRESSURE = "off";
  let now = 10_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  setMachineCpuPressureForTests(undefined);
  let probe: ReturnType<typeof beforeNextWriter> | undefined;
  let queue: CpuAdmissionQueue | undefined;
  const abort = new AbortController();
  try {
    const gate = machineCpuPressureGate();
    queue = instanceCpuAdmissionQueue();
    const peer = new CpuAdmissionQueue(cpuAdmissionFile(), () => now); queues.push(peer);
    const owner = cpuOwnerIdentity(process.pid);
    expect(peer.check("command:raised", false, owner, false, tasks.source(["raised"])))
      .toMatchObject({ position: 1, priority: "low" });
    const db = new Database(cpuAdmissionFile()); queues.push(db);
    probe = beforeNextWriter(() => {
      tasks.set("raised", "high");
      expect(peer.check("command:raised", false, owner, false)).toMatchObject({ priority: "high" });
    });
    let holds = 0;
    expect(await waitForCpuPressure(gate, {
      subject: "publication-install", signal: abort.signal, pollMs: outcome === "cancel" ? 60_000 : 1,
      onReason: () => {
        holds++;
        expect(db.query("SELECT priority FROM tickets WHERE key = 'command:raised'").get()).toEqual({ priority: 0 });
        expect(db.query("SELECT last FROM admission").get()).toEqual({ last: null });
        expect(db.query("SELECT key FROM tickets").all()).toHaveLength(2);
        if (outcome === "cancel") queueMicrotask(() => abort.abort());
        else {
          expect(peer.check("command:raised", true, owner)).toBeNull();
          now += CPU_QUEUE_SPACING_MS;
        }
      },
    })).toBe(outcome === "admit");
    expect(holds).toBe(1);
    expect(db.query("SELECT key FROM tickets").all()).toEqual(outcome === "cancel" ? [{ key: "command:raised" }] : []);
    expect(db.query("SELECT last FROM admission").get()).toEqual({ last: outcome === "cancel" ? null : now });
    queue.cancel("command:raised");
  } finally {
    probe?.mockRestore();
    queue?.close();
    clock.mockRestore();
    setMachineCpuPressureForTests(undefined);
    if (previousLockDir === undefined) delete process.env.LLV_GATE_LOCK_DIR;
    else process.env.LLV_GATE_LOCK_DIR = previousLockDir;
    if (previousPressure === undefined) delete process.env.DELEGATUS_CPU_PRESSURE;
    else process.env.DELEGATUS_CPU_PRESSURE = previousPressure;
  }
}, 5_000);

test("an invalidated head keeps its ticket and waits for a fresh observation", () => {
  const f = fixture(), q = f.open(), peer = f.open(), tasks = priorityTasks(f.file);
  tasks.set("first", "low");
  tasks.set("raised", "high");
  q.check("stage:first", false, undefined, false, tasks.source(["first"]));
  q.check("stage:raised", false, undefined, false, tasks.source(["raised"]));
  q.check("stage:caller", false);
  const db = new Database(f.file); queues.push(db);
  const probe = beforeNextWriter(() => {
    // Refresh the rank seen by this caller, then change another task after
    // its sample. All samples from this invalidated observation must wait.
    tasks.set("raised", "low");
    peer.check("stage:raised", false, undefined, false);
    tasks.set("first", "high");
  });
  try {
    expect(q.check("stage:caller", true)).toMatchObject({ position: 1, heldBy: "queue" });
    expect(db.query("SELECT last FROM admission").get()).toEqual({ last: null });
    expect(db.query("SELECT key FROM tickets").all()).toHaveLength(3);
    expect(q.check("stage:caller", true)).toMatchObject({ position: 2 });
    expect(q.check("stage:first", true)).toBeNull();
    f.at(CPU_QUEUE_SPACING_MS);
    expect(q.check("stage:caller", true)).toBeNull();
    f.at(2 * CPU_QUEUE_SPACING_MS);
    expect(q.check("stage:raised", true)).toBeNull();
  } finally { probe.mockRestore(); }
});

test("a later invalidated binding leaves earlier sampled priorities unapplied", () => {
  const f = fixture(), q = f.open(), tasks = priorityTasks(f.file);
  tasks.set("first", "high");
  q.check("stage:first", false, undefined, false, tasks.source(["first"]));
  q.check("stage:raised", false, undefined, false, tasks.source(["raised"]));
  tasks.set("first", "low");
  const db = new Database(f.file); queues.push(db);
  const probe = beforeNextWriter(() => {
    db.query("UPDATE tickets SET source = ? WHERE key = 'stage:raised'").run(JSON.stringify(tasks.source(["replacement"])));
  });
  try {
    expect(q.check("stage:caller", true)).toMatchObject({ heldBy: "queue" });
    expect(db.query("SELECT priority FROM tickets WHERE key = 'stage:first'").get()).toEqual({ priority: 0 });
    expect(db.query("SELECT last FROM admission").get()).toEqual({ last: null });
    expect(q.check("stage:caller", true)).toMatchObject({ position: 2 });
    expect(db.query("SELECT priority FROM tickets WHERE key = 'stage:first'").get()).toEqual({ priority: 2 });
  } finally { probe.mockRestore(); }
});

test("admission time is sampled after acquiring a contended writer", async () => {
  const f = fixture(), directory = path.dirname(f.file);
  const clock = path.join(directory, "clock"), release = path.join(directory, "release");
  fs.writeFileSync(clock, "0");
  const q = new CpuAdmissionQueue(f.file, () => Number(fs.readFileSync(clock, "utf8"))); queues.push(q);
  q.check("stage:first", false, undefined, false);
  q.check("stage:second", false, undefined, false);
  const child = Bun.spawn([process.execPath, "-e", `
    const { Database } = require("bun:sqlite"), fs = require("node:fs");
    const [file, clock, release] = process.argv.slice(1);
    const db = new Database(file);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("held");
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(release)) {
      if (Date.now() > deadline) throw new Error("writer release was not signalled");
      await Bun.sleep(1);
    }
    fs.writeFileSync(clock, "3000");
    db.exec("COMMIT"); db.close();
  `, f.file, clock, release], { stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(child.stderr).text();
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
  let probe: ReturnType<typeof beforeNextWriter> | undefined;
  try {
    const reader = child.stdout.getReader();
    try { expect(new TextDecoder().decode((await reader.read()).value)).toBe("held"); }
    finally { reader.releaseLock(); }
    probe = beforeNextWriter(() => fs.writeFileSync(release, "release"));
    expect(q.check("stage:first", true)).toBeNull();
    expect(await child.exited, await stderr).toBe(0);
    const db = new Database(f.file); queues.push(db);
    expect(db.query("SELECT last FROM admission").get()).toEqual({ last: 3000 });
    expect(q.check("stage:second", true)).toMatchObject({ position: 1, waitedMs: 3000, heldBy: "queue" });
    fs.writeFileSync(clock, String(3000 + CPU_QUEUE_SPACING_MS - 1));
    expect(q.check("stage:second", true)).toMatchObject({ position: 1, heldBy: "queue" });
    fs.writeFileSync(clock, String(3000 + CPU_QUEUE_SPACING_MS));
    expect(q.check("stage:second", true)).toBeNull();
  } finally {
    probe?.mockRestore();
    clearTimeout(watchdog);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await stderr;
  }
});

test("an abandoned ticket's unavailable task database does not block its removal", () => {
  const f = fixture(), q = f.open(), database = path.join(path.dirname(f.file), "tasks.sqlite");
  const tasks = new Database(database);
  try {
    tasks.exec("CREATE TABLE state_rows (collection TEXT, row_key TEXT, value_json TEXT)");
    tasks.query("INSERT INTO state_rows VALUES ('tasks', 't:one', ?)").run(JSON.stringify({ priority: "high" }));
  } finally { tasks.close(); }
  q.check("stage:abandoned", false, undefined, false, { database, taskIds: ["one"] });
  fs.unlinkSync(database);
  f.at(CPU_QUEUE_ABANDONED_MS + 1);
  expect(q.check("stage:next", true)).toBeNull();
  const db = new Database(f.file); queues.push(db);
  expect(db.query("SELECT key FROM tickets WHERE key = 'stage:abandoned'").get()).toBeNull();
});

test("a replacement owner keeps its ticket when the former owner's probe says dead", () => {
  const f = fixture(), owner = captureProcessIdentity(process.pid);
  f.open().check("command:first", false, owner, false);
  const db = new Database(f.file); queues.push(db);
  db.exec("PRAGMA busy_timeout=0");
  const replacement = { ...owner, pid: 42, startIdentity: "42:1" };
  let replaced = false;
  const lines: string[] = [];
  const q = new CpuAdmissionQueue(f.file, f.now, 0, undefined, undefined, {
    status: identity => {
      if (!replaced) {
        replaced = true;
        db.query("UPDATE tickets SET owner = ? WHERE key = 'command:first'").run(JSON.stringify(replacement));
      }
      return identity.pid === owner.pid ? "dead" : "alive";
    }, exited: () => false, log: line => lines.push(line),
  }, 0); queues.push(q);
  expect(q.check("command:next", true, owner, false)?.position).toBe(2);
  expect(db.query("SELECT owner FROM tickets WHERE key = 'command:first'").get()).toEqual({ owner: JSON.stringify(replacement) });
  expect(lines).toEqual([]);
  // Its replacement is observed on the next poll and still retains its place.
  expect(q.check("stage:probe", false)?.position).toBe(1);
  expect(db.query("SELECT owner FROM tickets WHERE key = 'command:first'").get()).toEqual({ owner: JSON.stringify(replacement) });
});
