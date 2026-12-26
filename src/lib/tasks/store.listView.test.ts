import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";

import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { loadTasks, loadTasksForList, loadTasksForListAsync, mutateTasks, saveTasks } from "./store";
import type { BoardTask } from "./types";

/* The shared task list (viewer-hot-path-clones): the board, the task route and
   the MCP list read the same cached tasks, so none may change them, and every
   write must reach the next read. Each case owns a mkdtemp directory. */

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function task(id: string, overrides: Partial<BoardTask> = {}): BoardTask {
  return {
    id,
    project: "proj",
    status: "inbox",
    text: `task ${id}`,
    placement: "unplaced",
    assignments: [{ path: `/sessions/${id}.jsonl`, panePid: null, state: "delivered", error: null, at: "2026-09-01T00:00:00.000Z" }],
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function store(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-task-list-view-"));
  directories.push(directory);
  const file = path.join(directory, "tasks.json");
  fs.writeFileSync(file, JSON.stringify({ tasks: [task("a"), task("b"), task("c", { project: "other" })] }));
  return file;
}

function attempt(write: () => void): boolean {
  try {
    write();
    return true;
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return false;
  }
}

test("a reader cannot change the shared list, a task in it, or anything a task holds", () => {
  const file = store();
  const tasks = loadTasksForList(file);
  const list = tasks as BoardTask[];
  const first = tasks[0]!;
  expect(attempt(() => { list.push(task("pushed")); })).toBe(false);
  expect(attempt(() => { list.sort((left, right) => right.id.localeCompare(left.id)); })).toBe(false);
  expect(attempt(() => { first.text = "changed by a reader"; })).toBe(false);
  expect(attempt(() => { delete (first as Partial<BoardTask>).details; first.status = "done"; })).toBe(false);
  expect(attempt(() => { first.assignments.push(first.assignments[0]!); })).toBe(false);
  expect(attempt(() => { first.assignments[0]!.state = "failed"; })).toBe(false);

  const next = loadTasksForList(file);
  expect(next).toBe(tasks);
  expect(next.map((row) => row.id)).toEqual(["a", "b", "c"]);
  expect(next[0]).toMatchObject({ text: "task a", status: "inbox" });
  expect(next[0]!.assignments).toHaveLength(1);
  expect(next[0]!.assignments[0]!.state).toBe("delivered");
});

test("the list is the same tasks loadTasks copies, and loadTasks still hands out its own mutable copy", () => {
  const file = store();
  const shared = loadTasksForList(file);
  const copied = loadTasks(file);
  expect(copied).toEqual([...shared]);
  expect(Object.isFrozen(copied[0])).toBe(false);
  copied[0]!.text = "a caller's own copy";
  copied[0]!.assignments.push(copied[0]!.assignments[0]!);
  expect(loadTasksForList(file)[0]).toMatchObject({ text: "task a" });
  expect(loadTasksForList(file)[0]!.assignments).toHaveLength(1);
});

test("every write reaches the next list, and the list a reader already holds stays as it was", () => {
  const file = store();
  const before = loadTasksForList(file);

  mutateTasks((current) => ({ tasks: current.map((row) => row.id === "a" ? { ...row, text: "updated" } : row), result: null }), file);
  const updated = loadTasksForList(file);
  expect(updated).not.toBe(before);
  expect(updated.find((row) => row.id === "a")?.text).toBe("updated");
  expect(Object.isFrozen(updated.find((row) => row.id === "a"))).toBe(true);
  expect(before.find((row) => row.id === "a")?.text).toBe("task a");
  /* An unchanged row keeps its frozen task. */
  expect(updated.find((row) => row.id === "b")).toBe(before.find((row) => row.id === "b"));

  mutateTasks((current) => ({ tasks: [...current, task("d")], result: null }), file);
  expect(loadTasksForList(file).map((row) => row.id)).toEqual(["a", "b", "c", "d"]);

  mutateTasks((current) => ({ tasks: current.filter((row) => row.id !== "b"), result: null }), file);
  expect(loadTasksForList(file).map((row) => row.id)).toEqual(["a", "c", "d"]);
  expect(before.map((row) => row.id)).toEqual(["a", "b", "c"]);
});

test("task row batches refresh project aliases between reads and mutations", () => {
  const file = store();
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.dirname(file);
  const aliases = path.join(path.dirname(file), "project-aliases.json");
  const replaceAliases = (value: Record<string, string>) => fs.writeFileSync(aliases,
    JSON.stringify({ schemaVersion: 1, aliases: value, displayNames: {} }));
  try {
    replaceAliases({ proj: "first-project" });
    const first = loadTasksForList(file);
    expect(first.filter(row => row.id !== "c").map(row => row.project)).toEqual(["first-project", "first-project"]);
    replaceAliases({ proj: "first-project", "first-project": "second-project-name" });
    mutateTasks(current => {
      expect(current[0]!.project).toBe("second-project-name");
      current[0]!.text = "Updated in the current project";
      return { tasks: current, result: null };
    }, file);
    expect(loadTasks(file).filter(row => row.id !== "c").map(row => row.project)).toEqual(["second-project-name", "second-project-name"]);
    expect(first[0]!.project).toBe("first-project");
    expect(loadTasks(file).find(row => row.id === "c")?.project).toBe("other");
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
  }
});

test("warm list reads reuse project membership instead of resolving aliases per retained task", () => {
  const file = store();
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.dirname(file);
  try {
    saveTasks(Array.from({ length: 1000 }, (_, index) => task(`scaled-${index}`, { project: `project-${index % 5}` })), file);
    const expected = loadTasksForList(file);
    const stat = spyOn(fs, "statSync");
    try {
      for (let pass = 0; pass < 3; pass++) expect(loadTasksForList(file)).toBe(expected);
      const aliasChecks = stat.mock.calls.filter(([filename]) => String(filename).endsWith("project-aliases.json"));
      expect(aliasChecks.length).toBeLessThanOrEqual(3);
    } finally { stat.mockRestore(); }
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
  }
});

test("an async task list projects the rows it already read", async () => {
  const file = store();
  const expected = loadTasksForList(file);
  const read = spyOn(SqliteStateCollection.prototype, "loadReadonly");
  try {
    expect(await loadTasksForListAsync(file)).toBe(expected);
    expect(read).not.toHaveBeenCalled();
  } finally { read.mockRestore(); }
});
