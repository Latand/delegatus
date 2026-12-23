import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildPipeline } from "@/lib/pipelines/store";
import { readHistoryProjection, installHistoryProjection } from "@/lib/state/historyProjection";
import { installPipelineTaskMembership } from "@/lib/state/pipelineEvidenceIndex";
import type { BoardTask } from "@/lib/tasks/types";
import { firstStartedAtMs, indexedAttemptStarts, type TaskStartSources } from "./taskStart";

const T = Date.parse("2026-11-13T08:31:00Z");
const HOUR = 3_600_000;
const owned: string[] = [];
afterEach(() => { for (const root of owned.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** A state database holding the lane rows, the history projection and the task membership index, as the store installs them. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-start-")); owned.push(root);
  const filename = path.join(root, "state.sqlite");
  const db = new Database(filename);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,row_order INTEGER,PRIMARY KEY(collection,row_key))");
  db.exec("BEGIN IMMEDIATE");
  installHistoryProjection(db, root);
  installPipelineTaskMembership(db, new Set());
  db.exec("COMMIT");
  const role = { roleId: "builder" as const, engine: "claude" as const, model: null, effort: null, access: "read-write" as const, promptScaffold: "fixture" };
  const lane = (id: string, taskIds: string[], starts: number[], collection: "pipelines" | "pipelines_archive") => {
    const record = buildPipeline({ id, task: "fixture", project: "fixture", taskIds, repoDir: "/repo", srcPath: null, srcConversationId: null, now: new Date(T).toISOString(),
      stages: [{ id: "build", kind: "run", prompt: "", role: { roleId: "builder" }, effectiveRole: role, next: null }] });
    for (const [index, start] of starts.entries()) {
      record.runs[0]!.attempts.push({ n: index + 1, state: "passed", effectiveRole: role, launchId: null, conversationId: `conversation_${id}_${index}`, sessionId: null, agentPath: null, paneId: null,
        flowId: null, startedAt: new Date(start).toISOString(), completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null });
    }
    db.query("INSERT INTO state_rows VALUES (?,?,?,0)").run(collection, id, JSON.stringify(record));
  };
  const drain = () => readHistoryProjection(() => null, { filename });
  return { filename, lane, drain, db };
}

test("a task's first attempt start is the earliest across live and archived lanes, from one keyed read", async () => {
  const f = fixture();
  f.lane("archived", ["A"], [T, T + 4 * HOUR], "pipelines_archive");
  f.lane("live", ["A", "B"], [T + 30 * HOUR], "pipelines");
  f.lane("empty", ["C"], [], "pipelines");
  // The lanes are queued for projection: the index cannot answer yet, and says so by leaving the tasks out.
  expect(indexedAttemptStarts(f.filename, ["A", "B", "C", "D"])?.size).toBe(1);
  expect([...indexedAttemptStarts(f.filename, ["A", "B", "C", "D"])!.keys()]).toEqual(["D"]);
  await f.drain();
  const starts = indexedAttemptStarts(f.filename, ["A", "B", "C", "D"])!;
  expect(starts.get("A")).toBe(T);
  expect(starts.get("B")).toBe(T + 30 * HOUR);
  expect(starts.get("C")).toBeNull();
  expect(starts.get("D")).toBeNull();
});

test("a store without the membership index or the history tables cannot answer by key", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-start-bare-")); owned.push(root);
  const filename = path.join(root, "state.sqlite");
  const db = new Database(filename);
  db.exec("CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,row_order INTEGER,PRIMARY KEY(collection,row_key))");
  db.close();
  expect(indexedAttemptStarts(filename, ["A"])).toBeNull();
  expect(indexedAttemptStarts(path.join(root, "missing.sqlite"), ["A"])).toBeNull();
  expect(indexedAttemptStarts(filename, [])).toBeNull();
});

const task = (id: string, assignmentTimes: number[] = []) => ({ id, assignments: assignmentTimes.map(at => ({ at: new Date(at).toISOString() })) }) as unknown as BoardTask;
function sources(options: { tasks: BoardTask[]; indexed?: Record<string, number | null> | null; decoded?: Record<string, number | null | "throws"> }): TaskStartSources & { decodedCalls: string[] } {
  const decodedCalls: string[] = [];
  return {
    decodedCalls,
    tasks: ids => options.tasks.filter(item => ids.includes(item.id)),
    indexed: ids => options.indexed === null || options.indexed === undefined ? null : new Map(ids.flatMap(id => id in options.indexed! ? [[id, options.indexed![id]!] as const] : [])),
    decoded(id) { decodedCalls.push(id); const value = options.decoded?.[id]; if (value === "throws") throw new Error("lanes unreadable"); return value ?? null; },
  };
}

test("a task with only archived lanes answers its earliest archived attempt start", async () => {
  const answer = await firstStartedAtMs(["A"], sources({ tasks: [task("A")], indexed: { A: T } }));
  expect(answer).toEqual({ A: { firstStartedAtMs: T } });
});

test("an assignment earlier than any lane is the start; a later one never replaces an attempt start; none at all is null", async () => {
  const answer = await firstStartedAtMs(["early", "late", "none", "lanes-none"], sources({
    tasks: [task("early", [T - 2 * HOUR, T + HOUR]), task("late", [T + 5 * HOUR]), task("none"), task("lanes-none", [T])],
    indexed: { early: T, late: T, none: null, "lanes-none": null },
  }));
  expect(answer).toEqual({ early: { firstStartedAtMs: T - 2 * HOUR }, late: { firstStartedAtMs: T }, none: { firstStartedAtMs: null }, "lanes-none": { firstStartedAtMs: T } });
});

test("a task that does not exist answers null, and one the index cannot answer for is read from its lanes", async () => {
  const source = sources({ tasks: [task("pending"), task("broken", [T])], indexed: {}, decoded: { pending: T + HOUR, broken: "throws" } });
  const answer = await firstStartedAtMs(["pending", "broken", "nobody"], source);
  expect(answer["nobody"]).toBeNull();
  expect(answer["pending"]).toEqual({ firstStartedAtMs: T + HOUR });
  // Lanes that cannot be read leave the start unknown, not a later assignment time that would move once they can.
  expect(answer["broken"]).toBeNull();
  expect(source.decodedCalls.sort()).toEqual(["broken", "pending"]);
  const noIndex = sources({ tasks: [task("A")], indexed: null, decoded: { A: T } });
  expect(await firstStartedAtMs(["A"], noIndex)).toEqual({ A: { firstStartedAtMs: T } });
});
