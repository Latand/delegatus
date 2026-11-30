import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTask, patchTask } from "./commands";
import { loadTasks, saveTasks } from "./store";
import type { BoardTask } from "./types";

const NOW = "2026-10-23T12:00:00.000Z";
const PAST = "2026-10-22T12:00:00.000Z";
const FUTURE = "2026-10-24T12:00:00.000Z";
const task = (extra: Partial<BoardTask> = {}): BoardTask => ({
  id: "due-task", project: "fixture", text: "Finish the work", status: "inbox", placement: "unplaced",
  assignments: [], createdAt: PAST, updatedAt: PAST, dueAt: PAST, dueTz: "UTC", ...extra,
});
function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

test("agent slip refuses missing, blank and oversized reasons without changing the row; records a reason and first date", () => {
  const row = task();
  const before = structuredClone(row);
  for (const dueReason of [undefined, "  ", "x".repeat(201), 7]) {
    expect(patchTask([row], row.id, { dueAt: FUTURE, dueReason }, NOW, { actor: "agent" }))
      .toMatchObject({ ok: false, code: "TASK_DUE_REASON_REQUIRED", field: "dueReason" });
    expect(row).toEqual(before);
  }
  const moved = ok(patchTask([row], row.id, { dueAt: FUTURE, dueReason: "  Start after the dependency  " }, NOW,
    { actor: "agent", conversationId: "conversation_fixture" })).task;
  expect(moved.updatedAt).toBe(NOW);
  expect(moved.dueHistory).toEqual({ firstAt: PAST, slips: 1, last: {
    at: NOW, from: PAST, to: FUTURE, by: "agent", reason: "Start after the dependency", conversationId: "conversation_fixture",
  } });
  const fourth = ok(patchTask([{ ...row, dueHistory: { firstAt: PAST, slips: 3 } }], row.id,
    { dueAt: FUTURE, dueReason: "A running lane will complete it", dueStep: { action: "launch", pipelineId: "pipeline_running" } }, NOW, { actor: "agent" })).task;
  expect(fourth.dueHistory?.slips).toBe(4);
  expect(fourth.dueHistory?.last?.step).toEqual({ action: "launch", pipelineId: "pipeline_running" });
  const later = "2026-10-26T12:00:00.000Z";
  const twice = ok(patchTask([moved], moved.id, { dueAt: later }, "2026-10-25T12:00:00.000Z", { actor: "operator" })).task;
  expect(twice.dueHistory?.slips).toBe(2);
  expect(twice.dueHistory?.firstAt).toBe(PAST);
  expect(twice.dueHistory?.last).toEqual({ at: "2026-10-25T12:00:00.000Z", from: FUTURE, to: later, by: "operator" });
});

test("create records the first date; planning and earlier moves preserve it without slips", () => {
  const made = ok(createTask([], { project: "fixture", text: "Ship the outcome", placement: "unplaced", dueAt: FUTURE, dueTz: "UTC" }, [], { now: () => NOW, id: () => "created" })).task;
  expect(made.dueHistory).toEqual({ firstAt: FUTURE, slips: 0 });
  for (const [row, dueAt, actor] of [
    [made, "2026-10-25T12:00:00.000Z", "agent"],
    [task(), "2026-10-21T12:00:00.000Z", "operator"],
    [task(), PAST, "operator"],
  ] as const) {
    const updated = ok(patchTask([row], row.id, { dueAt }, NOW, { actor })).task;
    expect(updated.dueHistory).toEqual({ firstAt: row.dueAt!, slips: 0 });
  }
});

test("agent past dates and every clear shape refuse; operator clear removes all date fields", () => {
  const row = task({ dueHistory: { firstAt: PAST, slips: 0 } });
  for (const dueAt of [PAST, NOW]) expect(patchTask([row], row.id, { dueAt, dueReason: "Move" }, NOW, { actor: "agent" }))
    .toMatchObject({ ok: false, code: "TASK_DUE_PAST", field: "dueAt" });
  for (const input of [{ dueAt: null }, { dueAt: null, dueTz: null }, { dueTz: null }]) {
    expect(patchTask([row], row.id, input, NOW, { actor: "agent" })).toMatchObject({ ok: false, code: "TASK_DUE_REQUIRED" });
  }
  const undated = task({ dueAt: undefined, dueTz: undefined });
  expect(ok(patchTask([undated], undated.id, { text: "Continue the old work" }, NOW, { actor: "agent" })).task.dueAt).toBeUndefined();
  const cleared = ok(patchTask([row], row.id, { dueAt: null }, NOW, { actor: "operator" })).task;
  for (const key of ["dueAt", "dueTz", "dueHistory"]) expect(Object.hasOwn(cleared, key)).toBe(false);
});

test("history survives a fresh process; malformed records load without history", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-due-"));
  const file = path.join(root, "tasks.json");
  try {
    const moved = ok(patchTask([task()], "due-task", { dueAt: FUTURE, dueReason: "Dependency" }, NOW, { actor: "agent" })).task;
    saveTasks([moved], file);
    const source = `import {loadTasks} from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify(loadTasks(process.argv[1])[0].dueHistory));`;
    const child = Bun.spawnSync({ cmd: [process.execPath, "-e", source, file], stdout: "pipe", stderr: "pipe", env: { ...process.env, LLV_STATE_DIR: path.join(root, "state") } });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual(moved.dueHistory);
    for (const history of [null, [], { firstAt: "bad", slips: 0 }, { firstAt: PAST, slips: -1 }, { firstAt: PAST, slips: 1.5 },
      { firstAt: PAST, slips: 1, last: { at: NOW, from: PAST, to: FUTURE, by: "unknown" } },
      { firstAt: PAST, slips: 1, last: { at: NOW, from: PAST, to: FUTURE, by: "agent", reason: 7 } }]) {
      saveTasks([{ ...task(), dueHistory: history } as BoardTask], file);
      expect(loadTasks(file)[0]?.dueHistory).toBeUndefined();
      expect(loadTasks(file)[0]?.id).toBe("due-task");
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const slipped = (slips: number, extra: Partial<BoardTask> = {}) => task({ dueHistory: { firstAt: PAST, slips }, ...extra });
const move = (row: BoardTask, input: Record<string, unknown>, options: Parameters<typeof patchTask>[4] = { actor: "agent" }) =>
  patchTask([row], row.id, { dueAt: FUTURE, dueReason: "Waiting on the work", ...input }, NOW, options);

test("the first two moves need only a reason; the third and fourth name a concrete step or leave the row alone", () => {
  for (const slips of [0, 1]) expect(ok(move(slipped(slips), {})).task.dueHistory?.slips).toBe(slips + 1);
  for (const slips of [2, 3]) {
    const row = slipped(slips);
    const before = structuredClone(row);
    for (const dueStep of [undefined, null, "launch", {}, { action: "promise" }, { action: "launch" }, { action: "merge" },
      { action: "launch", pipelineId: "two words" }, { action: "merge", pr: "soon" }, { action: "launch", pr: "#12" }]) {
      expect(move(row, { dueStep })).toMatchObject({ ok: false, code: "TASK_DUE_STEP_REQUIRED", field: "dueStep" });
      expect(row).toEqual(before);
    }
    for (const dueStep of [{ action: "launch", pipelineId: "pipeline_next" }, { action: "merge", pr: 41 }, { action: "merge", pr: "owner/repo#41" },
      { action: "merge", pr: "https://github.com/owner/repo/pull/41" }, { action: "merge", pipelineId: "pipeline_next" }, { action: "close" }]) {
      expect(ok(move(row, { dueStep })).task.dueHistory?.slips).toBe(slips + 1);
    }
  }
});

test("from the fifth move an agent is refused with the way out, while finishing the task and the operator stay free", () => {
  for (const slips of [4, 15]) {
    const row = slipped(slips);
    const before = structuredClone(row);
    for (const dueStep of [undefined, { action: "close" }, { action: "merge", pr: "#41" }]) {
      const refused = move(row, { dueStep });
      expect(refused).toMatchObject({ ok: false, code: "TASK_DUE_LIMIT", field: "dueAt", status: 409 });
      if (!refused.ok) expect(refused.error).toContain("done");
      expect(row).toEqual(before);
    }
    expect(ok(patchTask([row], row.id, { status: "done" }, NOW, { actor: "agent" })).task.status).toBe("done");
    expect(ok(move(row, { status: "done" })).task.dueHistory?.slips).toBe(slips + 1);
    expect(ok(move(row, {}, { actor: "operator" })).task.dueHistory?.slips).toBe(slips + 1);
    /* A hold, an earlier date and an unrelated edit move no date later. */
    expect(ok(patchTask([row], row.id, { hold: { kind: "external", note: "Waiting upstream" } }, NOW, { actor: "agent" })).task.hold?.kind).toBe("external");
    expect(ok(patchTask([{ ...row, dueAt: FUTURE }], row.id, { dueAt: "2026-10-23T13:00:00.000Z" }, NOW, { actor: "agent" })).task.dueHistory?.slips).toBe(slips);
    expect(ok(patchTask([row], row.id, { note: "Still being worked on" }, NOW, { actor: "agent" })).task.dueHistory).toEqual(row.dueHistory);
  }
});

test("a task that slipped twice cannot walk the bounds by moving its date before it passes", () => {
  const later = (days: number) => new Date(Date.parse(FUTURE) + days * 86_400_000).toISOString();
  const early = (row: BoardTask, days: number, input: Record<string, unknown> = {}, actor: "agent" | "operator" = "agent") =>
    patchTask([row], row.id, { dueAt: later(days), ...input }, NOW, { actor });
  /* Planning ahead of the date counts nothing until the task has slipped twice, and never for the operator. */
  expect(ok(early(slipped(1, { dueAt: FUTURE }), 1)).task.dueHistory?.slips).toBe(1);
  expect(ok(early(slipped(2, { dueAt: FUTURE }), 1, {}, "operator")).task.dueHistory?.slips).toBe(2);
  const row = slipped(2, { dueAt: FUTURE });
  expect(early(row, 1)).toMatchObject({ ok: false, code: "TASK_DUE_STEP_REQUIRED" });
  const third = ok(early(row, 1, { dueStep: { action: "close" } })).task;
  expect(third.dueHistory).toMatchObject({ slips: 3, last: { from: FUTURE, to: later(1), step: { action: "close" } } });
  const fourth = ok(early(third, 2, { dueStep: { action: "close" } })).task;
  expect(fourth.dueHistory?.slips).toBe(4);
  expect(early(fourth, 3, { dueStep: { action: "close" } })).toMatchObject({ ok: false, code: "TASK_DUE_LIMIT" });
});

test("a step's pipeline must be a live lane of the task's project when the writer can read lanes", () => {
  const row = slipped(2);
  const lanes: Record<string, { project: string; state: string; taskIds: string[] }> = {
    live: { project: "fixture", state: "needs_decision", taskIds: [] },
    done: { project: "fixture", state: "completed", taskIds: [] },
    shut: { project: "fixture", state: "closed", taskIds: [] },
    foreign: { project: "elsewhere", state: "running", taskIds: [] },
    linked: { project: "elsewhere", state: "running", taskIds: [row.id] },
  };
  const at = (action: string, pipelineId: string) => move(row, { dueStep: { action, pipelineId } },
    { actor: "agent", dueStepLane: id => lanes[id] ?? null });
  for (const [action, id] of [["launch", "missing"], ["launch", "done"], ["launch", "shut"], ["merge", "shut"], ["launch", "foreign"]] as const) {
    expect(at(action, id)).toMatchObject({ ok: false, code: "TASK_DUE_STEP_REQUIRED", field: "dueStep" });
  }
  for (const [action, id] of [["launch", "live"], ["merge", "done"], ["launch", "linked"]] as const) expect(at(action, id).ok).toBe(true);
});

test("a task with many recorded slips loads and takes edits, whatever its stored step says", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-due-many-"));
  const file = path.join(root, "tasks.json");
  try {
    const history = { firstAt: PAST, slips: 16, last: { at: NOW, from: PAST, to: PAST, by: "agent", reason: "Again", step: { action: "something-older" } } };
    saveTasks([{ ...task(), dueHistory: history } as unknown as BoardTask], file);
    const loaded = loadTasks(file)[0]!;
    expect(loaded.dueHistory).toEqual(history as unknown as BoardTask["dueHistory"]);
    const edited = ok(patchTask([loaded], loaded.id, { text: "Finish it now", status: "assigned" }, NOW, { actor: "agent" })).task;
    expect(edited.dueHistory?.slips).toBe(16);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
