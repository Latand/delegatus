import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  backgroundWorkDescriptions,
  foldBackgroundTaskRecords,
  emptyBackgroundTaskLedger,
  killedBackgroundWorkNotice,
  pendingBackgroundTasks,
  readBackgroundTaskLedger,
  runningBackgroundTasks,
  verifiedBackgroundWork,
  verifiedBackgroundWorkWhole,
  VerifiedBackgroundWorkCache,
} from "./backgroundTasks";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "llv-background-tasks-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const T0 = Date.parse("2026-09-19T12:15:00.000Z");
const iso = (ts: number) => new Date(ts).toISOString();

/* Shapes read from real stage transcripts; ids are invented. */
function bashStart(ts: number, taskId: string) {
  return {
    type: "user",
    timestamp: iso(ts),
    message: { role: "user", content: [{ tool_use_id: `toolu_${taskId}`, type: "tool_result", content: `Command running in background with ID: ${taskId}.` }] },
    toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: taskId },
  };
}

function notice(taskId: string, status: string | null) {
  return [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    ...(status ? [`<status>${status}</status>`] : []),
    "<summary>done</summary>",
    "</task-notification>",
  ].join("\n");
}

function delivered(ts: number, taskId: string, status: string | null) {
  return { type: "user", timestamp: iso(ts), message: { role: "user", content: notice(taskId, status) } };
}

function expiredMonitorNotice(taskId: string) {
  return [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    "<summary>[Monitor expired after 5m with no events delivered]</summary>",
    "</task-notification>",
  ].join("\n");
}

function queuedMidTurn(ts: number, taskId: string, status: string) {
  return { type: "attachment", timestamp: iso(ts), attachment: { type: "queued_command", prompt: notice(taskId, status) } };
}

function enqueued(ts: number, taskId: string, status: string) {
  return { type: "queue-operation", operation: "enqueue", timestamp: iso(ts), content: notice(taskId, status) };
}

function wakeup(ts: number, scheduledFor: number) {
  return [
    {
      type: "assistant",
      timestamp: iso(ts),
      message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_wake", name: "ScheduleWakeup", input: { delaySeconds: 1500 } }] },
    },
    {
      type: "user",
      timestamp: iso(ts + 5),
      message: { role: "user", content: [{ tool_use_id: "toolu_wake", type: "tool_result", content: "Next wakeup scheduled." }] },
      toolUseResult: { scheduledFor, clampedDelaySeconds: 1500, wasClamped: false },
    },
  ];
}

test("a background command is running from its start record until its notification is delivered", () => {
  const started = [bashStart(T0, "bq1")];
  expect(runningBackgroundTasks(started, "claude", T0 + 60_000)).toEqual([
    { id: "bq1", kind: "command", startedAt: T0, expiresAt: null },
  ]);
  /* Enqueued is not delivered: the agent still owes the turn that reads it. */
  expect(runningBackgroundTasks([...started, enqueued(T0 + 1_000, "bq1", "completed")], "claude", T0 + 60_000)).toHaveLength(1);
  expect(runningBackgroundTasks([...started, delivered(T0 + 1_000, "bq1", "completed")], "claude", T0 + 60_000)).toEqual([]);
  expect(runningBackgroundTasks([...started, queuedMidTurn(T0 + 1_000, "bq1", "killed")], "claude", T0 + 60_000)).toEqual([]);
});

test("a monitor's event notices end nothing; its status notice or its own timeout does", () => {
  const start = {
    type: "user",
    timestamp: iso(T0),
    message: { role: "user", content: [{ tool_use_id: "toolu_m", type: "tool_result", content: "Monitor started (task bm1)." }] },
    toolUseResult: { taskId: "bm1", timeoutMs: 600_000, persistent: false },
  };
  expect(runningBackgroundTasks([start, delivered(T0 + 1_000, "bm1", null)], "claude", T0 + 60_000)).toHaveLength(1);
  expect(runningBackgroundTasks([start, delivered(T0 + 1_000, "bm1", "completed")], "claude", T0 + 60_000)).toEqual([]);
  expect(runningBackgroundTasks([start], "claude", T0 + 600_000)).toEqual([]);
  const persistent = { ...start, toolUseResult: { taskId: "bm1", timeoutMs: 600_000, persistent: true } };
  expect(runningBackgroundTasks([persistent], "claude", T0 + 5 * 3_600_000)).toHaveLength(1);
});

test("a monitor expiry notice ends only the named watch while its source can still run", () => {
  const expired = {
    type: "user",
    timestamp: iso(T0),
    message: { role: "user", content: [{ tool_use_id: "toolu_expired", type: "tool_result", content: "Monitor started (task bm-expired)." }] },
    toolUseResult: { taskId: "bm-expired", timeoutMs: 300_000, persistent: false },
  };
  const live = {
    type: "user",
    timestamp: iso(T0 + 1),
    message: { role: "user", content: [{ tool_use_id: "toolu_live", type: "tool_result", content: "Monitor started (task bm-live)." }] },
    toolUseResult: { taskId: "bm-live", timeoutMs: 300_000, persistent: true },
  };
  const expiry = { type: "user", timestamp: iso(T0 + 300_000), message: { role: "user", content: expiredMonitorNotice("bm-expired") } };

  expect(runningBackgroundTasks([expired, live, expiry], "claude", T0 + 300_001)).toEqual([
    { id: "bm-live", kind: "monitor", startedAt: T0 + 1, expiresAt: null },
  ]);
});

/* After a restart the harness reports every task the previous process left
   without a record in one notification, under one status, with a scan marker. */
function orphanNotice(taskIds: readonly string[]) {
  return [
    "<task-notification>",
    ...taskIds.map((id) => `<task-id>${id}</task-id>`),
    "<task-id>__orphan_summary__:shell</task-id>",
    "<status>stopped</status>",
    `<summary>${taskIds.length} background shell command task(s) from the previous session have no completion record. They have been marked stopped. Task ids: ${taskIds.join(", ")}.</summary>`,
    "</task-notification>",
  ].join("\n");
}

test("one orphan notification ends every task it lists and names no task of its own", () => {
  const started = [bashStart(T0, "bq1"), bashStart(T0 + 1, "bq2"), bashStart(T0 + 2, "bq3")];
  const orphaned = { type: "user", timestamp: iso(T0 + 60_000), message: { role: "user", content: orphanNotice(["bq1", "bq2", "bq3"]) } };
  const ledger = foldBackgroundTaskRecords(emptyBackgroundTaskLedger(), [...started, orphaned]);
  expect(pendingBackgroundTasks(ledger, T0 + 120_000)).toEqual([]);
  expect(ledger.ended).toEqual(["bq1", "bq2", "bq3"]);
  expect(ledger.lastReportedAt).toBe(T0 + 60_000);
});

test("TaskStop ends the task it names", () => {
  const stop = {
    type: "user",
    timestamp: iso(T0 + 1_000),
    message: { role: "user", content: [{ tool_use_id: "toolu_s", type: "tool_result", content: "{\"message\":\"Successfully stopped task: bq1\"}" }] },
    toolUseResult: { message: "Successfully stopped task: bq1 (bun run build)", task_id: "bq1", task_type: "local_bash" },
  };
  const ledger = foldBackgroundTaskRecords(emptyBackgroundTaskLedger(), [bashStart(T0, "bq1"), stop]);
  expect(pendingBackgroundTasks(ledger, T0 + 2_000)).toEqual([]);
  expect(ledger.lastReportedAt).toBe(T0 + 1_000);
});

test("a TaskStop no-task result ends only the printed monitor id", () => {
  const started = [
    {
      type: "user", timestamp: iso(T0),
      message: { role: "user", content: [{ tool_use_id: "toolu_old", type: "tool_result", content: "Monitor started (task bm-old)." }] },
      toolUseResult: { taskId: "bm-old", timeoutMs: 300_000, persistent: true },
    },
    {
      type: "user", timestamp: iso(T0 + 1),
      message: { role: "user", content: [{ tool_use_id: "toolu_current", type: "tool_result", content: "Monitor started (task bm-current)." }] },
      toolUseResult: { taskId: "bm-current", timeoutMs: 300_000, persistent: true },
    },
  ];
  const stop = {
    type: "assistant", timestamp: iso(T0 + 1_500),
    message: { role: "assistant", content: [{ id: "toolu_stop", type: "tool_use", name: "TaskStop", input: { task_id: "bm-old" } }] },
  };
  const stopMiss = {
    type: "user", timestamp: iso(T0 + 2_000),
    message: { role: "user", content: [{ tool_use_id: "toolu_stop", type: "tool_result", content: "<tool_use_error>No task found with ID: bm-old</tool_use_error>" }] },
    toolUseResult: { stderr: "No task found with ID: bm-old" },
  };

  expect(runningBackgroundTasks([...started, stop, stopMiss], "claude", T0 + 3_000)).toEqual([
    { id: "bm-current", kind: "monitor", startedAt: T0 + 1, expiresAt: null },
  ]);
});

test("an unrelated tool error cannot retire a monitor by repeating a TaskStop phrase", () => {
  const monitor = {
    type: "user", timestamp: iso(T0),
    message: { role: "user", content: [{ tool_use_id: "toolu_monitor", type: "tool_result", content: "Monitor started (task bm-live)." }] },
    toolUseResult: { taskId: "bm-live", timeoutMs: 300_000, persistent: true },
  };
  const quoted = {
    type: "user", timestamp: iso(T0 + 1_000),
    message: { role: "user", content: [{ tool_use_id: "toolu_bash", type: "tool_result", content: "No task found with ID: bm-live" }] },
    toolUseResult: { stderr: "No task found with ID: bm-live" },
  };

  expect(runningBackgroundTasks([monitor, quoted], "claude", T0 + 2_000)).toMatchObject([{ id: "bm-live" }]);
});

test("duplicate or late terminal records cannot reopen a monitor or clear its neighbour", () => {
  const terminal = { type: "user", timestamp: iso(T0), message: { role: "user", content: expiredMonitorNotice("bm-old") } };
  const lateStart = {
    type: "user", timestamp: iso(T0 + 1_000),
    message: { role: "user", content: [{ tool_use_id: "toolu_old", type: "tool_result", content: "Monitor started (task bm-old)." }] },
    toolUseResult: { taskId: "bm-old", timeoutMs: 300_000, persistent: true },
  };
  const neighbour = {
    type: "user", timestamp: iso(T0 + 2_000),
    message: { role: "user", content: [{ tool_use_id: "toolu_neighbour", type: "tool_result", content: "Monitor started (task bm-neighbour)." }] },
    toolUseResult: { taskId: "bm-neighbour", timeoutMs: 300_000, persistent: true },
  };
  const duplicate = { type: "user", timestamp: iso(T0 + 3_000), message: { role: "user", content: expiredMonitorNotice("bm-old") } };

  expect(runningBackgroundTasks([terminal, lateStart, neighbour, duplicate], "claude", T0 + 4_000)).toEqual([
    { id: "bm-neighbour", kind: "monitor", startedAt: T0 + 2_000, expiresAt: null },
  ]);
});

test("a scheduled wakeup is held until it is due, and a later ScheduleWakeup call replaces it", () => {
  const due = T0 + 1_500_000;
  expect(runningBackgroundTasks(wakeup(T0, due), "claude", T0 + 60_000)).toMatchObject([{ kind: "wakeup", expiresAt: due }]);
  expect(runningBackgroundTasks(wakeup(T0, due), "claude", due + 3 * 60_000)).toEqual([]);
  const cancelled = [
    ...wakeup(T0, due),
    {
      type: "assistant",
      timestamp: iso(T0 + 10_000),
      message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_wake_2", name: "ScheduleWakeup", input: { stop: true } }] },
    },
  ];
  expect(runningBackgroundTasks(cancelled, "claude", T0 + 60_000)).toEqual([]);
});

test("a notification quoted inside a tool result or typed by a person is not one", () => {
  const quoted = {
    type: "user",
    timestamp: iso(T0 + 1_000),
    message: { role: "user", content: [{ tool_use_id: "toolu_grep", type: "tool_result", content: notice("bq1", "completed") }] },
    toolUseResult: { stdout: notice("bq1", "completed"), stderr: "" },
  };
  const typed = { type: "user", timestamp: iso(T0 + 2_000), message: { role: "user", content: `look at this: ${notice("bq1", "completed")}` } };
  expect(runningBackgroundTasks([bashStart(T0, "bq1"), quoted, typed], "claude", T0 + 60_000)).toHaveLength(1);
});

test("Codex holds no harness-tracked background work", () => {
  expect(runningBackgroundTasks([bashStart(T0, "bq1")], "codex", T0 + 60_000)).toEqual([]);
});

test("the transcript reader folds the whole file incrementally and waits for a line to complete", async () => {
  const file = path.join(ROOT, "incremental.jsonl");
  const filler = { type: "user", timestamp: iso(T0), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_f", content: "x".repeat(300_000) }] } };
  fs.writeFileSync(file, `${JSON.stringify(bashStart(T0, "bq1"))}\n${JSON.stringify(filler)}\n`);
  expect(pendingBackgroundTasks((await readBackgroundTaskLedger(file))!, T0 + 60_000).map((task) => task.id)).toEqual(["bq1"]);

  /* Far behind a bounded tail, and a half-written notification line. */
  const line = JSON.stringify(delivered(T0 + 5_000, "bq1", "completed"));
  fs.appendFileSync(file, `${JSON.stringify(filler)}\n${line.slice(0, 40)}`);
  expect(pendingBackgroundTasks((await readBackgroundTaskLedger(file))!, T0 + 60_000)).toHaveLength(1);
  fs.appendFileSync(file, `${line.slice(40)}\n`);
  expect(pendingBackgroundTasks((await readBackgroundTaskLedger(file))!, T0 + 60_000)).toEqual([]);

  /* A replaced file starts over. */
  fs.rmSync(file);
  fs.writeFileSync(file, `${JSON.stringify(bashStart(T0, "bq2"))}\n`);
  expect(pendingBackgroundTasks((await readBackgroundTaskLedger(file))!, T0 + 60_000).map((task) => task.id)).toEqual(["bq2"]);
  expect(await readBackgroundTaskLedger(path.join(ROOT, "missing.jsonl"))).toBeNull();
});

test("the transcript reader applies a text-only TaskStop miss incrementally to only its requested monitor", async () => {
  const file = path.join(ROOT, "incremental-task-stop-miss.jsonl");
  const old = {
    type: "user", timestamp: iso(T0),
    message: { role: "user", content: [{ tool_use_id: "toolu_old", type: "tool_result", content: "Monitor started (task bm-old)." }] },
    toolUseResult: { taskId: "bm-old", timeoutMs: 300_000, persistent: true },
  };
  const live = {
    type: "user", timestamp: iso(T0 + 1),
    message: { role: "user", content: [{ tool_use_id: "toolu_live", type: "tool_result", content: "Monitor started (task bm-live)." }] },
    toolUseResult: { taskId: "bm-live", timeoutMs: 300_000, persistent: true },
  };
  const stop = {
    type: "assistant", timestamp: iso(T0 + 2),
    message: { role: "assistant", content: [{ id: "toolu_stop", type: "tool_use", name: "TaskStop", input: { task_id: "bm-old" } }] },
  };
  const miss = {
    type: "user", timestamp: iso(T0 + 3),
    message: { role: "user", content: [{ tool_use_id: "toolu_stop", type: "tool_result", content: "<tool_use_error>No task found with ID: bm-old</tool_use_error>" }] },
    toolUseResult: "No task found with ID: bm-old",
  };

  fs.writeFileSync(file, `${JSON.stringify(old)}\n${JSON.stringify(live)}\n${JSON.stringify(stop)}\n`);
  expect(pendingBackgroundTasks((await readBackgroundTaskLedger(file))!, T0 + 10).map((task) => task.id)).toEqual(["bm-old", "bm-live"]);

  fs.appendFileSync(file, `${JSON.stringify(miss)}\n`);
  expect(pendingBackgroundTasks((await readBackgroundTaskLedger(file))!, T0 + 10).map((task) => task.id)).toEqual(["bm-live"]);
});

/* The restart cut decision's reading (docs/design/restart-cut-recognition.md, B). */

function monitorStart(ts: number, taskId: string) {
  return {
    type: "user",
    timestamp: iso(ts),
    message: { role: "user", content: [{ tool_use_id: `toolu_${taskId}`, type: "tool_result", content: "Monitor started." }] },
    toolUseResult: { taskId, timeoutMs: 3_600_000, persistent: true },
  };
}

test("a continuation that names the work a restart killed ends that work and no other", () => {
  const told = `Viewer restarted and severed your structured host mid-turn. ${killedBackgroundWorkNotice(["background task bq1", "monitor mon1"])} Inspect your transcript.`;
  const records = [
    bashStart(T0, "bq1"),
    monitorStart(T0 + 1_000, "mon1"),
    bashStart(T0 + 2_000, "bq2"),
    { type: "user", timestamp: iso(T0 + 60_000), message: { role: "user", content: told } },
  ];
  expect(runningBackgroundTasks(records, "claude", T0 + 120_000).map((task) => task.id)).toEqual(["bq2"]);
  /* The report dates the moment the agent last heard work had ended. */
  expect(foldBackgroundTaskRecords(emptyBackgroundTaskLedger(), records).lastReportedAt).toBe(T0 + 60_000);
  /* A record that quotes the sentence in a tool result reports nothing. */
  const quoted = { type: "user", timestamp: iso(T0 + 60_000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: told }] } };
  expect(runningBackgroundTasks([bashStart(T0, "bq1"), quoted], "claude", T0 + 120_000).map((task) => task.id)).toEqual(["bq1"]);
});

test("a continuation written before recovery spared running commands still ends the work it names", () => {
  /* The sentence earlier Viewers wrote into transcripts, verbatim. */
  const told = "Your turn had ended while background work you started was still running (background task bq1, a scheduled wakeup)."
    + " The restart stopped it with your previous process, so its completion notice will not arrive: read its output, and re-run it if it did not finish.";
  const records = [
    bashStart(T0, "bq1"),
    bashStart(T0 + 1_000, "bq2"),
    { type: "user", timestamp: iso(T0 + 60_000), message: { role: "user", content: told } },
  ];
  expect(runningBackgroundTasks(records, "claude", T0 + 120_000).map((task) => task.id)).toEqual(["bq2"]);
});

test("the verified reading names pending work, and reads a repaired transcript as repaired", async () => {
  const file = path.join(ROOT, "verified.jsonl");
  const lines = [bashStart(T0, "bq1"), bashStart(T0 + 1_000, "bq2"), delivered(T0 + 2_000, "bq1", "completed")].map((record) => JSON.stringify(record));
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  expect(await verifiedBackgroundWork(file, T0 + 60_000)).toEqual({ state: "read", names: ["background task bq2"] });

  /* The record that ended bq1 is broken: its prefix would still hold bq1. */
  fs.writeFileSync(file, `${[lines[0], lines[1], `${lines[2]!.slice(0, -1)},BROKEN}`].join("\n")}\n`);
  expect((await readBackgroundTaskLedger(file)) && pendingBackgroundTasks((await readBackgroundTaskLedger(file))!, T0 + 60_000).map((task) => task.id))
    .toEqual(["bq1", "bq2"]);
  expect(await verifiedBackgroundWork(file, T0 + 60_000)).toMatchObject({ state: "unreadable" });
  expect(await verifiedBackgroundWork(file, T0 + 60_000)).toMatchObject({ state: "unreadable" });

  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  expect(await verifiedBackgroundWork(file, T0 + 60_000)).toEqual({ state: "read", names: ["background task bq2"] });
});

test.each([
  { shape: "an unterminated final record", content: `${JSON.stringify(bashStart(T0, "bq1"))}\n{"type":"user","toolUseResult":{"backgroundTaskId"` },
  { shape: "a background record that is no object", content: `${JSON.stringify(bashStart(T0, "bq1"))}\n"task-notification"\n` },
] as const)("the verified reading of a transcript with $shape is unreadable", async ({ content }) => {
  const file = path.join(ROOT, "verified-unreadable.jsonl");
  fs.writeFileSync(file, content);
  expect(await verifiedBackgroundWork(file, T0 + 60_000)).toMatchObject({ state: "unreadable" });
});

test("the verified reading skips a broken record that could move no background work", async () => {
  const file = path.join(ROOT, "verified-foreign.jsonl");
  fs.writeFileSync(file, `${JSON.stringify(bashStart(T0, "bq1"))}\n{"type":"progress",BROKEN}\n`);
  expect(await verifiedBackgroundWork(file, T0 + 60_000)).toEqual({ state: "read", names: ["background task bq1"] });
});

test("verified background cache invalidates rewrites, replacement, truncation and repaired records", async () => {
  const file = path.join(ROOT, "verified-versions.jsonl");
  const cache = new VerifiedBackgroundWorkCache(2);
  const write = (id: string) => fs.writeFileSync(file, JSON.stringify(bashStart(T0, id)) + "\n");
  write("bq1");
  expect(await cache.acquire(file, T0)).toEqual({ state: "read", names: ["background task bq1"] });
  const old = fs.statSync(file);
  write("bq2"); fs.utimesSync(file, old.atime, old.mtime);
  expect(await cache.acquire(file, T0)).toEqual({ state: "read", names: ["background task bq2"] });
  const replacement = path.join(ROOT, "replacement.jsonl");
  fs.writeFileSync(replacement, JSON.stringify(bashStart(T0, "bq3")) + "\n");
  fs.renameSync(replacement, file);
  expect(await cache.acquire(file, T0)).toEqual({ state: "read", names: ["background task bq3"] });
  fs.truncateSync(file, 0);
  expect(await cache.acquire(file, T0)).toEqual({ state: "read", names: [] });
  fs.writeFileSync(file, '{"toolUseResult":{"backgroundTaskId":BROKEN}}\n');
  expect(await cache.acquire(file, T0)).toMatchObject({ state: "unreadable" });
  expect(await cache.acquire(file, T0)).toMatchObject({ state: "unreadable" });
  write("bq4");
  expect(await cache.acquire(file, T0)).toEqual({ state: "read", names: ["background task bq4"] });
  // A new process/cache must reconstruct the fact from the same persisted file.
  expect(await new VerifiedBackgroundWorkCache().acquire(file, T0)).toEqual({ state: "read", names: ["background task bq4"] });
});

test("bounded background recovery advances across unchanged pages without proving an incomplete prefix", async () => {
  const file = path.join(ROOT, "verified-budget.jsonl");
  fs.writeFileSync(file, (JSON.stringify({ type: "metadata", padding: "x".repeat(100) }) + "\n").repeat(20)
    + JSON.stringify(bashStart(T0, "late-task")) + "\n");
  const cache = new VerifiedBackgroundWorkCache(1, 512);
  let result = await cache.acquire(file, T0);
  expect(result).toMatchObject({ state: "unreadable", reason: "background transcript recovery is pending" });
  for (let page = 0; page < 10 && result.state !== "read"; page++) result = await cache.acquire(file, T0);
  expect(result).toEqual({ state: "read", names: ["background task late-task"] });
  fs.appendFileSync(file, JSON.stringify(delivered(T0 + 1000, "late-task", "completed")) + "\n");
  expect(await cache.acquire(file, T0 + 1000)).toEqual({ state: "read", names: [] });
  expect(await cache.acquire(file, T0 + 1000)).toEqual({ state: "read", names: [] });
});

test("a full cache preserves unfinished transcript cursors and admits later recovery after EOF", async () => {
  const early = path.join(ROOT, "verified-capacity-early.jsonl");
  const later = path.join(ROOT, "verified-capacity-later.jsonl");
  fs.writeFileSync(early, (JSON.stringify({ type: "metadata", padding: "x".repeat(100) }) + "\n").repeat(20)
    + JSON.stringify(bashStart(T0, "early-task")) + "\n");
  fs.writeFileSync(later, JSON.stringify(bashStart(T0, "later-task")) + "\n");
  const cache = new VerifiedBackgroundWorkCache(1, 512);

  expect(await cache.acquire(early, T0)).toMatchObject({ state: "unreadable", reason: "background transcript recovery is pending" });
  expect(await cache.acquire(later, T0)).toMatchObject({ state: "unreadable", reason: "background transcript recovery is pending cache capacity" });
  let result = await cache.acquire(early, T0);
  for (let page = 0; page < 10 && result.state !== "read"; page++) result = await cache.acquire(early, T0);
  expect(result).toEqual({ state: "read", names: ["background task early-task"] });
  expect(await cache.acquire(later, T0)).toEqual({ state: "read", names: ["background task later-task"] });
});

test("a deleted transcript releases its abandoned cursor so a replacement can settle", async () => {
  const abandoned = path.join(ROOT, "verified-abandoned.jsonl");
  const replacement = path.join(ROOT, "verified-after-abandonment.jsonl");
  fs.writeFileSync(abandoned, (JSON.stringify({ type: "metadata", padding: "x".repeat(100) }) + "\n").repeat(20));
  fs.writeFileSync(replacement, JSON.stringify(bashStart(T0, "replacement-task")) + "\n");
  const cache = new VerifiedBackgroundWorkCache(1, 512);

  expect(await cache.acquire(abandoned, T0)).toMatchObject({ state: "unreadable", reason: "background transcript recovery is pending" });
  fs.unlinkSync(abandoned);
  expect(await cache.acquire(replacement, T0)).toEqual({ state: "read", names: ["background task replacement-task"] });
});

test("an unvisited cursor expires at a bounded idle age while an active recovery refreshes its lease", async () => {
  const active = path.join(ROOT, "verified-active-recovery.jsonl");
  const later = path.join(ROOT, "verified-after-idle.jsonl");
  fs.writeFileSync(active, (JSON.stringify({ type: "metadata", padding: "x".repeat(100) }) + "\n").repeat(20)
    + JSON.stringify(bashStart(T0, "active-task")) + "\n");
  fs.writeFileSync(later, JSON.stringify(bashStart(T0, "later-task")) + "\n");
  const cache = new VerifiedBackgroundWorkCache(1, 512);

  expect(await cache.acquire(active, T0)).toMatchObject({ state: "unreadable", reason: "background transcript recovery is pending" });
  expect(await cache.acquire(active, T0 + 4 * 60_000)).toMatchObject({ state: "unreadable", reason: "background transcript recovery is pending" });
  expect(await cache.acquire(later, T0 + 8 * 60_000)).toMatchObject({ state: "unreadable", reason: "background transcript recovery is pending cache capacity" });
  expect(await cache.acquire(later, T0 + 10 * 60_000)).toEqual({ state: "read", names: ["background task later-task"] });
});

const megabytes = (count: number) => (JSON.stringify({ type: "metadata", padding: "x".repeat(16_000) }) + "\n").repeat(Math.ceil(count * 1024 * 1024 / 16_040));

test("a whole reading folds a transcript of many read budgets in one call and lets the loop run between slices", async () => {
  const file = path.join(ROOT, "verified-whole.jsonl");
  fs.writeFileSync(file, `${JSON.stringify(bashStart(T0, "early"))}\n${megabytes(24)}${JSON.stringify(delivered(T0 + 1_000, "early", "completed"))}\n${JSON.stringify(bashStart(T0 + 2_000, "late"))}\n`);
  let turns = 0;
  const loop = setInterval(() => { turns += 1; }, 0);
  try {
    expect(await verifiedBackgroundWorkWhole(file, T0 + 3_000)).toEqual({ state: "read", names: ["background task late"] });
  } finally { clearInterval(loop); }
  expect(turns).toBeGreaterThan(0);
});

test("a whole reading out of its budget keeps its place, and the next one goes on from there", async () => {
  const file = path.join(ROOT, "verified-whole-budget.jsonl");
  fs.writeFileSync(file, (JSON.stringify({ type: "metadata", padding: "x".repeat(100) }) + "\n").repeat(20) + JSON.stringify(bashStart(T0, "late-task")) + "\n");
  const cache = new VerifiedBackgroundWorkCache(1, 512);
  let slices = 0;
  const read = (pathname: string, now: number) => { slices += 1; return cache.acquire(pathname, now); };
  expect(await verifiedBackgroundWorkWhole(file, T0, { budgetMs: 0, read })).toMatchObject({ state: "unreadable" });
  expect(slices).toBe(1);
  expect(await verifiedBackgroundWorkWhole(file, T0, { read })).toEqual({ state: "read", names: ["background task late-task"] });
  expect(slices).toBeLessThan(10);
});

test("readers that never finish their transcripts do not keep a whole reading out", async () => {
  const files = Array.from({ length: 64 }, (_, index) => path.join(ROOT, `verified-crowd-${index}.jsonl`));
  const crowd = megabytes(4.5);
  for (const file of files) fs.writeFileSync(file, crowd);
  for (const file of files) expect(await verifiedBackgroundWork(file, T0)).toMatchObject({ state: "unreadable" });
  const wanted = path.join(ROOT, "verified-crowded-out.jsonl");
  fs.writeFileSync(wanted, `${JSON.stringify(bashStart(T0, "wanted"))}\n`);
  try {
    expect(await verifiedBackgroundWorkWhole(wanted, T0)).toEqual({ state: "read", names: ["background task wanted"] });
  } finally { for (const file of files) fs.unlinkSync(file); }
});

test("a record longer than the read budget is passed over only when it names no background work", async () => {
  const file = path.join(ROOT, "verified-oversized.jsonl");
  const cache = () => new VerifiedBackgroundWorkCache(1, 512);
  const readAll = async (reader: VerifiedBackgroundWorkCache) => {
    let result = await reader.acquire(file, T0 + 1_000);
    for (let page = 0; page < 40 && result.state !== "read" && result.reason.includes("pending"); page++) result = await reader.acquire(file, T0 + 1_000);
    return result;
  };
  const blob = JSON.stringify({ type: "api-request-blob", message: "x".repeat(4_000) });
  fs.writeFileSync(file, `${JSON.stringify({ type: "metadata" })}\n${blob}\n${JSON.stringify(bashStart(T0, "after-blob"))}\n`);
  expect(await readAll(cache())).toEqual({ state: "read", names: ["background task after-blob"] });

  /* Wherever a read boundary falls inside the word, the record is refused. */
  for (let shift = 0; shift < 24; shift += 1) {
    const naming = JSON.stringify({ type: "user", padding: "x".repeat(990 + shift), toolUseResult: { backgroundTaskId: "hidden" }, more: "x".repeat(2_000) });
    fs.writeFileSync(file, `${naming}\n${JSON.stringify(bashStart(T0, "after-blob"))}\n`);
    expect(await readAll(cache())).toMatchObject({ state: "unreadable", reason: "the transcript record exceeds the background read budget" });
  }

  fs.writeFileSync(file, `${JSON.stringify({ type: "metadata" })}\n${blob}`);
  expect(await readAll(cache())).toMatchObject({ state: "unreadable", reason: "the transcript ends on an unterminated record" });
});

test("cut background work is described by the call that started it, and the described notice still ends it", async () => {
  const call = (taskId: string, input: Record<string, unknown>) => ({ type: "assistant", timestamp: iso(T0 - 1_000),
    message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${taskId}`, name: "Bash", input }] } });
  const records = [
    call("bq1", { command: "sleep 600", description: "Watch the\n  build" }), bashStart(T0, "bq1"),
    call("bq2", { command: "tail -f run.log" }), bashStart(T0 + 1_000, "bq2"),
    bashStart(T0 + 2_000, "bq3"),
  ];
  const transcript = path.join(ROOT, "described.jsonl");
  fs.writeFileSync(transcript, records.map(record => `${JSON.stringify(record)}\n`).join("") + '{"torn bq1');
  const names = ["background task bq1", "background task bq2", "background task bq3", "a scheduled wakeup"];
  const descriptions = await backgroundWorkDescriptions(transcript, names);
  expect(descriptions).toEqual(['background task bq1 was "Watch the build"', 'background task bq2 was "tail -f run.log"']);
  expect(await backgroundWorkDescriptions(path.join(ROOT, "absent.jsonl"), names)).toEqual([]);
  const told = { type: "user", timestamp: iso(T0 + 60_000), message: { role: "user", content: killedBackgroundWorkNotice(names.slice(0, 2), descriptions) } };
  expect(runningBackgroundTasks([...records, told], "claude", T0 + 120_000).map(task => task.id)).toEqual(["bq3"]);
});
