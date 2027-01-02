import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";

import { persistProjectAliases } from "@/lib/projects/aliases";
import { taskMonitorRef } from "@/lib/monitor/cards";
import { readTaskFacts } from "@/lib/state/taskFacts";
import { taskFactsSql } from "@/lib/state/taskListIndexes";
import { SortedLines, type TaskFactsIndex } from "./closedTasks";
import { loadOpenTasksForList, loadOpenTasksForListAsync, loadTaskFacts, loadTasksForList, mutateTasks, saveTasks, taskFactsOf } from "./store";
import type { BoardTask } from "./types";

/* The open half of the task list and the whole of it as facts. Together they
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

const assignment = (state: "failed" | "linked") => ({ path: null, panePid: null, state, error: null, at: AT });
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
    task("linked", { assignments: [assignment("failed"), assignment("linked")] }), task("failed", { assignments: [{ ...assignment("failed"), error: '"state":"linked"' }] }),
    task("told-status", { statusBy: { actor: { kind: "agent", role: null, conversationId: null }, from: null, at: "2026-09-03T00:00:00.000Z" } }),
    task("bad-status", { statusBy: { actor: { kind: "someone" }, from: null, at: "2026-09-03T00:00:00.000Z" } as never }),
    task("bad-hold", { hold: { kind: "external", note: "no author", since: AT } as never }),
    task("text-hold", { hold: "later" as never }),
    task("elsewhere", { project: "old-key" }), task("open-last", { status: "blocked", project: "old-key" }),
  ], file);
  return { file, database: path.join(directory, "state.sqlite") };
}
const change = (file: string, edit: (tasks: BoardTask[]) => BoardTask[]) => mutateTasks(tasks => ({ tasks: edit(tasks), result: null }), file);
const patch = (file: string, id: string, over: Partial<BoardTask>) => change(file, tasks => tasks.map(row => row.id === id ? { ...row, ...over } : row));

const REFS = ["seat-tick-settings", "other-notice"];
/** What a seat check can ask of tasks it does not load. Order numbers differ
    between the two, so the ids they sort are compared; a stored fact keeps its
    project before aliases, so the project that lists it is compared. */
function answers(facts: TaskFactsIndex, ids: readonly string[]) {
  const project = (key: string) => {
    const rows = facts.inProject(key).map(({ order: _order, project: _project, ...fact }) => fact);
    return { rows, closed: rows.filter(fact => facts.closed(key, fact.id)).map(fact => fact.id),
      notices: REFS.map(ref => facts.closedNotices(key, ref).map(fact => fact.id).sort()),
      guard: facts.closedLines(key, "guard").woven([]).join("\n"), digest: facts.closedLines(key, "digest").woven([]).join("\n") };
  };
  return { proj: project("proj"), renamed: project("new-key"), old: project("old-key"),
    rounds: facts.unsettledRounds.map(fact => fact.id).sort(), order: [...ids].sort((a, b) => facts.order(a) - facts.order(b)) };
}
async function agree(file: string) {
  const whole = loadTasksForList(file), expected = whole.filter(row => row.status !== "done");
  expect(loadOpenTasksForList(file)).toEqual(expected);
  expect(await loadOpenTasksForListAsync(file)).toEqual(expected);
  const ids = whole.map(row => row.id), facts = answers(loadTaskFacts(file), [...ids].reverse());
  expect(facts).toEqual(answers(taskFactsOf(whole), [...ids].reverse()));
  expect(facts.order).toEqual(ids);
  return facts;
}

test("the open list and the facts follow every kind of write", async () => {
  const { file } = seed();
  const first = await agree(file);
  expect(first.rounds).toEqual(["round-failed", "round-post"]);
  expect(first.proj.notices[0]).toEqual(["marker-details", "marker-text"]);
  expect(first.proj.rows.filter(fact => !fact.shown).map(fact => fact.id)).toEqual(["hidden", "grouped"]);
  const open = loadOpenTasksForList(file), facts = loadTaskFacts(file);
  expect(loadOpenTasksForList(file)).toBe(open);
  expect(loadTaskFacts(file)).toBe(facts);
  patch(file, "done-first", { text: "Edited while closed" }); await agree(file);
  patch(file, "chosen", { updatedAt: "2026-09-02T00:00:00.000Z", assignments: [assignment("linked")] }); await agree(file);
  patch(file, "marker-text", { text: "No longer a notice" }); await agree(file);
  patch(file, "marker-prose", { details: "monitor-ref: other-notice" }); await agree(file);
  patch(file, "done-first", { status: "inbox" }); await agree(file);
  expect(loadOpenTasksForList(file)[0]!.id).toBe("done-first");
  patch(file, "open-first", { status: "done", doneAt: AT }); await agree(file);
  change(file, tasks => tasks.filter(row => row.id !== "open-last" && row.id !== "hidden")); await agree(file);
  change(file, tasks => [task("new-open", { status: "inbox" }), ...tasks, task("new-closed")]); await agree(file);
  persistProjectAliases([{ source: "old-key", target: "new-key", displayName: "Fixture" }]);
  expect((await agree(file)).renamed.rows.map(fact => fact.id)).toEqual(["elsewhere"]);
});

test("facts are sought again only for changed rows, and whole when the journal cannot prove the gap", () => {
  const { file, database } = seed();
  const first = readTaskFacts(database);
  expect(first.whole).toBe(true);
  expect(first.changed.size).toBe(loadTasksForList(file).length);
  expect(readTaskFacts(database, first)).toMatchObject({ whole: false, revision: first.revision, changed: new Map() });
  const before = loadTaskFacts(file), chosen = before.closed("proj", "chosen");
  patch(file, "held", { board: "hidden" });
  const second = readTaskFacts(database, first);
  expect([second.whole, [...second.changed.keys()]]).toEqual([false, ["held"]]);
  expect(second.changed.get("held")!.shown).toBe(false);
  change(file, tasks => tasks.filter(row => row.id !== "hidden"));
  expect(readTaskFacts(database, second).changed).toEqual(new Map([["hidden", null]]));
  const after = loadTaskFacts(file);
  expect(after.closed("proj", "chosen")).toBe(chosen!);
  expect(after.closed("proj", "hidden")).toBeUndefined();
  // A check that began before the writes still reads the board it began with.
  expect([before.closed("proj", "held")!.shown, before.closed("proj", "hidden")!.id]).toEqual([true, "hidden"]);
  patch(file, "held", { board: "shown" });
  const db = new Database(database);
  try { db.run("DELETE FROM state_changes WHERE collection = 'tasks'"); } finally { db.close(); }
  const third = readTaskFacts(database, second);
  expect(third).toEqual(readTaskFacts(database));
  expect([third.whole, third.changed.get("held")!.shown]).toEqual([true, true]);
  expect(loadTaskFacts(file).closed("proj", "held")!.shown).toBe(true);
  expect(loadTaskFacts(file).closed("proj", "chosen")).not.toBe(chosen!);
});

test("a fact names the monitor ref the card parser finds, wherever the line stands", () => {
  const { file } = seed();
  const valid = "monitor-ref: other-notice", invalid = "monitor-ref: invalid example", wide = " ".repeat(90);
  const cards: [string, Partial<BoardTask>][] = [
    ["invalid-first", { text: `${invalid}\n${valid}` }], ["invalid-only", { text: invalid }], ["valid-first", { text: `${valid}\n${invalid}` }],
    ["text-invalid", { text: invalid, details: valid }], ["both", { text: ref, details: valid }], ["next-line", { text: "monitor-ref:\n\nother-notice" }],
    ["windows-lines", { text: `Notice\r\n${valid}\r\nmore` }], ["bare-return", { text: `Notice\r${valid}` }], ["separator", { text: `Notice\u2028${valid}` }],
    ["wide-before", { text: `monitor-ref:${wide}other-notice` }], ["wide-after", { text: `${valid}${wide}` }], ["wide-then-word", { text: `${valid}${wide}word` }],
    ["long-tail", { text: `${valid}\n${"more text ".repeat(20)}` }], ["long-ref", { text: `monitor-ref: ${"r".repeat(64)}` }], ["too-long-ref", { text: `monitor-ref: ${"r".repeat(65)}` }],
    ["indented", { text: ` ${valid}` }], ["upper", { text: "Monitor-Ref: other-notice" }], ["in-summary", { text: "Work", summary: { text: valid } as never }], ["short-ref", { text: "monitor-ref: abc" }],
  ];
  saveTasks(cards.map(([id, over]) => task(id, over)), file);
  const facts = loadTaskFacts(file);
  const expected = loadTasksForList(file).map(row => [row.id, taskMonitorRef(row)]);
  expect(expected.filter(([, found]) => found).length).toBe(12);
  expect(facts.inProject("proj").map(fact => [fact.id, fact.monitorRef])).toEqual(expected);
});

test("lines woven into a sorted text come out as one sort of them all", () => {
  const all = ["t:a", "t:a-1", "t:a:x", "t:b", "t:c", "t:cc", "t:z"];
  // Every split of the lines into kept, replaced and added ones.
  for (let pick = 0; pick < 3 ** all.length; pick++) {
    const role = all.map((_line, index) => Math.floor(pick / 3 ** index) % 3);
    const kept = all.filter((_line, index) => role[index] === 0), gone = all.filter((_line, index) => role[index] === 1), added = all.filter((_line, index) => role[index] === 2);
    const held = new SortedLines([...kept, ...gone].sort());
    const expected = [...kept, ...added].sort().join("\n");
    expect(held.woven([...added].reverse(), gone).join("\n")).toBe(expected);
    expect(held.changed(added, gone).woven([]).join("\n")).toBe(expected);
  }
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
