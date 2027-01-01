import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";

import { persistProjectAliases } from "@/lib/projects/aliases";
import { readTaskFacts } from "@/lib/state/taskFacts";
import { taskFactsSql } from "@/lib/state/taskListIndexes";
import { closedTasksOf, loadClosedTasks, loadOpenTasksForList, loadOpenTasksForListAsync, loadTasksForList, mutateTasks, saveTasks, type ClosedTasks } from "./store";
import type { BoardTask } from "./types";

/* The open half of the task list and the closed half as facts. Together they
   must answer what the whole list answers, at every revision. */

const previous = process.env.LLV_STATE_DIR;
const directories: string[] = [];
afterEach(() => {
  process.env.LLV_STATE_DIR = previous;
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const AT = "2026-09-01T00:00:00.000Z";
const ref = "monitor-ref: seat-tick-settings";
const round = (id: string, over: object) => ({ id, taskId: id, project: "proj", title: "Choose", createdAt: AT, source: { conversationId: null },
  publicationKey: id, inputDigest: "fixture", variants: [], ...over }) as unknown as NonNullable<BoardTask["prototypeReviews"]>[number];
const delivery = (state: string) => ({ decision: { chosen: [], comment: "", at: AT, delivery: { state, clientMessageId: "m", conversationId: null, text: "t" } } });

function task(id: string, over: Partial<BoardTask> = {}): BoardTask {
  return { id, project: "proj", status: "done", text: `task ${id}`, placement: "unplaced", assignments: [], createdAt: AT, updatedAt: AT, ...over };
}
function seed(): { file: string; database: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-open-task-list-"));
  directories.push(directory);
  process.env.LLV_STATE_DIR = directory;
  const file = path.join(directory, "tasks.json");
  saveTasks([
    task("done-first"), task("open-first", { status: "inbox" }),
    task("marker-text", { text: `Notice\n${ref}\nmore` }), task("marker-details", { details: `Context\n${ref}` }),
    task("marker-prose", { text: `Explains ${ref}`, details: "monitor-ref: two words" }), task("marker-open", { status: "assigned", text: `Notice\n${ref}` }),
    task("round-failed", { prototypeReviews: [round("round-failed", delivery("failed"))] }), task("round-sent", { prototypeReviews: [round("round-sent", delivery("sent"))] }),
    task("round-post", { prototypeReviews: [round("round-post", { telegramPost: { state: "uncertain", key: "k", at: AT } })] }),
    task("hidden", { board: "hidden" }), task("grouped", { groupHidden: { at: AT, by: "operator" } }), task("chosen", { chosen: true }),
    task("held", { hold: { kind: "external", note: "Очікує «відповіді»", since: AT, by: "agent" } }),
    task("elsewhere", { project: "old-key" }), task("open-last", { status: "blocked", project: "old-key" }),
  ], file);
  return { file, database: path.join(directory, "state.sqlite") };
}
const change = (file: string, edit: (tasks: BoardTask[]) => BoardTask[]) => mutateTasks(tasks => ({ tasks: edit(tasks), result: null }), file);
const patch = (file: string, id: string, over: Partial<BoardTask>) => change(file, tasks => tasks.map(row => row.id === id ? { ...row, ...over } : row));

/** What a seat check can ask of the closed half. Order numbers differ between
    the two, so the ids they sort are compared. */
function answers(closed: ClosedTasks, ids: readonly string[]) {
  const facts = (rows: ReturnType<ClosedTasks["inProject"]>) => rows.map(({ order: _order, ...fact }) => fact).sort((a, b) => a.id.localeCompare(b.id));
  return { proj: facts(closed.inProject("proj")), renamed: facts(closed.inProject("new-key")), old: facts(closed.inProject("old-key")),
    rounds: closed.unsettledRounds.map(fact => fact.id).sort(), order: [...ids].sort((a, b) => closed.order(a) - closed.order(b)) };
}
async function agree(file: string) {
  const whole = loadTasksForList(file), expected = whole.filter(row => row.status !== "done");
  expect(loadOpenTasksForList(file)).toEqual(expected);
  expect(await loadOpenTasksForListAsync(file)).toEqual(expected);
  const ids = whole.map(row => row.id), closed = answers(loadClosedTasks(file), [...ids].reverse());
  expect(closed).toEqual(answers(closedTasksOf(whole), [...ids].reverse()));
  expect(closed.order).toEqual(ids);
  return closed;
}

test("the open list and the closed facts follow every kind of write", async () => {
  const { file } = seed();
  const first = await agree(file);
  expect(first.rounds).toEqual(["round-failed", "round-post"]);
  expect(first.proj.filter(fact => fact.monitorRef).map(fact => fact.id)).toEqual(["marker-details", "marker-text"]);
  expect(first.proj.filter(fact => !fact.shown).map(fact => fact.id)).toEqual(["grouped", "hidden"]);
  const open = loadOpenTasksForList(file), closed = loadClosedTasks(file);
  expect(loadOpenTasksForList(file)).toBe(open);
  expect(loadClosedTasks(file)).toBe(closed);
  patch(file, "done-first", { text: "Edited while closed" }); await agree(file);
  patch(file, "done-first", { status: "inbox" }); await agree(file);
  expect(loadOpenTasksForList(file)[0]!.id).toBe("done-first");
  patch(file, "open-first", { status: "done", doneAt: AT }); await agree(file);
  change(file, tasks => tasks.filter(row => row.id !== "open-last" && row.id !== "hidden")); await agree(file);
  change(file, tasks => [task("new-open", { status: "inbox" }), ...tasks, task("new-closed")]); await agree(file);
  persistProjectAliases([{ source: "old-key", target: "new-key", displayName: "Fixture" }]);
  expect((await agree(file)).renamed.map(fact => fact.id)).toEqual(["elsewhere"]);
});

test("facts are sought again only for changed rows, and whole when the journal cannot prove the gap", () => {
  const { file, database } = seed();
  const first = readTaskFacts(database);
  expect(readTaskFacts(database, first)).toBe(first);
  patch(file, "held", { board: "hidden" });
  const second = readTaskFacts(database, first);
  expect(second.rows.get("held")!.shown).toBe(false);
  expect(second.rows.get("chosen")).toBe(first.rows.get("chosen"));
  patch(file, "held", { board: "shown" });
  const db = new Database(database);
  try { db.run("DELETE FROM state_changes WHERE collection = 'tasks'"); } finally { db.close(); }
  const third = readTaskFacts(database, second);
  expect(third.rows.get("held")!.shown).toBe(true);
  expect(third.rows.get("chosen")).not.toBe(first.rows.get("chosen"));
  expect(third.rows).toEqual(readTaskFacts(database).rows);
});

// SQLite learned to count an indexed expression as covered after the release
// macOS 13 ships; there the answers are the same and the read is a longer one.
const version = new Database(":memory:").query<{ v: string }, []>("SELECT sqlite_version() AS v").get()!.v.split(".").map(Number);
test.skipIf(version[0] === 3 && version[1]! < 43)("the facts query is answered by its index alone", () => {
  const { database } = seed();
  const db = new Database(database, { readonly: true });
  try {
    for (const sql of [taskFactsSql, `${taskFactsSql} AND row_key='t:held'`]) {
      const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join("\n");
      expect(plan).toContain("USING COVERING INDEX state_rows_task_facts_v1");
      // No parse of a stored task, whatever the plan is called.
      const calls = db.query<{ opcode: string; p4: string }, []>(`EXPLAIN ${sql}`).all().filter(row => /^Function|^PureFunc/.test(row.opcode) && /json/.test(row.p4 ?? ""));
      expect(calls).toEqual([]);
    }
  } finally { db.close(); }
});
