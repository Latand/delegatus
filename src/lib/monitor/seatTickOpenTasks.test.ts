import { expect, spyOn, test } from "bun:test";

import { CONVERSATION, MINUTE, NOW, OPEN_LANE, PROJECT, defaultSeatTickSettings, harness, runSeatTickCheck } from "./seatTickController.fixture";
import { closedHeavyBoard } from "./seatTickOpenTasks.fixture";
import type { BoardTask } from "@/lib/tasks/types";

/* A seat check reads open tasks. What it still needs of a closed one it finds
   in an index and loads by id, and the wake says what the whole list said. */

const { boardStatuses, defaultSeatTickSources, gatherSeatTickInput, refreshSeatTickInput } = await import("./seatTickSources");
const { loadTasksForList, mutateTasks, saveTasks } = await import("@/lib/tasks/store");
const { waitingRoute, waitingRouteIndex } = await import("@/lib/tasks/waitingRoute");

const SETTINGS = { ...defaultSeatTickSettings(PROJECT), reason: "Continue after closed-named",
  instructionLines: [{ text: "Continue after closed-named", author: null, at: new Date(NOW - 60 * MINUTE).toISOString() }] };
const board = (open = 30, closed = 300) => closedHeavyBoard({ project: PROJECT, seat: CONVERSATION, at: NOW, open, closed });

/** The waiting routes as the response worker computes them, over its own list. */
async function workerAsks(project: string) {
  const tasks = loadTasksForList().filter(task => task.project === project), index = waitingRouteIndex(tasks, []);
  return tasks.flatMap(task => {
    const route = waitingRoute(task, index, NOW);
    return route?.owner === "seat" && route.rule === "wait-cleared" ? [{ id: task.id, key: route.key, label: `${task.text}: ${route.why}`, waitingTaskIds: [task.id] }] : [];
  });
}

/** One seat over the stored board, reading it whole or as production does. */
function seat(reads: "whole list" | "open tasks") {
  const rig = harness({ pipelines: OPEN_LANE, settings: SETTINGS });
  const production = defaultSeatTickSources(), sources = rig.deps.sources!;
  Object.assign(sources, { workerAsks, overdueTasks: production.overdueTasks }, reads === "open tasks"
    ? { tasks: production.tasks, closedTasks: production.closedTasks, tasksByIds: production.tasksByIds, allTasks: production.allTasks }
    : { tasks: () => loadTasksForList() });
  return { rig, async check(minutes: number) {
    sources.now = () => NOW + minutes * MINUTE;
    const sent = rig.sent.length;
    const { timing: _timing, ...verdict } = (await runSeatTickCheck(PROJECT, rig.deps))!;
    const state = rig.deps.readState!(PROJECT);
    return { verdict, messages: rig.sent.slice(sent).map(message => message.text), cards: rig.cards.map(entry => entry.card),
      fingerprints: [state.lastWakeFingerprint, state.checkFingerprint, state.reportFingerprint], shown: state.itemsShown };
  } };
}

const change = (id: string, patch: Partial<BoardTask>) =>
  mutateTasks(tasks => ({ tasks: tasks.map(task => task.id === id ? { ...task, ...patch } : task), result: null }));

test("a board of mostly closed tasks wakes the seat with the same words from its open tasks", async () => {
  saveTasks(board());
  const whole = seat("whole list"), open = seat("open tasks");
  const both = async (minutes: number) => {
    const before = await whole.check(minutes), after = await open.check(minutes);
    expect(after).toEqual(before);
    return after;
  };
  const first = await both(0);
  expect(first.messages).toHaveLength(1);
  const text = first.messages[0]!;
  expect(text).toContain("open-wait-cleared");
  expect(text).toContain("names closed-named, completed");
  expect(text).toContain(`Saved answer pr_${"a".repeat(32)}`);
  expect(text.indexOf(`Saved answer pr_${"a".repeat(32)}`)).toBeLessThan(text.indexOf(`Saved answer pr_${"b".repeat(32)}`));
  expect(text).not.toContain(`pr_${"c".repeat(32)}`);
  expect(text).not.toContain("Work on open-wait-standing:");

  // The prerequisite closes: the card that waited on it is now the seat's.
  const at = new Date(NOW + 30 * MINUTE).toISOString();
  change("open-prerequisite", { status: "done", doneAt: at, updatedAt: at });
  const closed = await both(61);
  expect(closed.messages[0]).toContain("Work on open-wait-standing:");
  expect(closed.fingerprints).not.toEqual(first.fingerprints);

  // A closed card changes, one is deleted, one is reopened, one comes and goes.
  const later = new Date(NOW + 90 * MINUTE).toISOString();
  change("closed-4", { updatedAt: later });
  const edited = await both(122);
  mutateTasks(tasks => ({ tasks: [...tasks.filter(task => task.id !== "closed-5"), { ...board()[0]!, id: "closed-between", updatedAt: later }], result: null }));
  const between = await both(183);
  expect(between.fingerprints).not.toEqual(edited.fingerprints);
  change("closed-7", { status: "assigned", updatedAt: later, doneAt: undefined });
  await both(244);
});

test("a check decodes the closed tasks it names and no other, cold and after a write", async () => {
  saveTasks(board());
  const open = seat("open tasks");
  Object.assign(open.rig.deps.sources!, { workerAsks: undefined });
  const decoded = new Set<string>();
  const parse = JSON.parse;
  const reading = spyOn(JSON, "parse").mockImplementation((text, ...rest) => {
    const value = parse(text, ...rest);
    if (value && typeof value === "object" && value.status === "done" && typeof value.id === "string") decoded.add(value.id);
    return value;
  });
  const named = ["closed-answer", "closed-answer-elsewhere", "closed-named"];
  try {
    expect((await open.check(0)).messages).toHaveLength(1);
    expect([...decoded].sort()).toEqual(named);
    change("open-1", { text: "Renamed work", updatedAt: new Date(NOW + 30 * MINUTE).toISOString() });
    decoded.clear();
    expect((await open.check(61)).messages).toHaveLength(1);
    expect([...decoded].filter(id => !named.includes(id))).toEqual([]);
    // Every row changes at once. The check still reads only the named ones,
    // and the same recorder sees a reader of the whole list decode the rest.
    saveTasks(board().map(task => ({ ...task, details: "Rewritten" })));
    decoded.clear();
    expect((await open.check(122)).messages).toHaveLength(1);
    expect([...decoded].sort()).toEqual(named);
    decoded.clear();
    expect((await seat("whole list").check(0)).messages).toHaveLength(1);
    expect(decoded.size).toBeGreaterThan(290);
  } finally { reading.mockRestore(); }
});

test("a refresh before delivery sees a card close, and reuses the projection while nothing moved", async () => {
  saveTasks(board());
  const { rig } = seat("open tasks");
  const sources = rig.deps.sources!;
  Object.assign(sources, { now: () => NOW, pipelines: (held => () => held)(Object.freeze([])) });
  const gathered = await gatherSeatTickInput(PROJECT, rig.deps.readState!(PROJECT), rig.deps.policy!, sources);
  const refreshed = refreshSeatTickInput(gathered, sources);
  expect(refreshed.changeFingerprint).toBe(gathered.changeFingerprint);
  expect(refreshSeatTickInput(refreshed, sources).tasks).toBe(refreshed.tasks);
  // Only a closed row moves here, so the open list stays the same object.
  const at = new Date(NOW + MINUTE).toISOString();
  change("closed-4", { updatedAt: at });
  const moved = refreshSeatTickInput(refreshed, sources);
  expect(moved.tasks.map(task => task.id)).toEqual(gathered.tasks.map(task => task.id));
  expect(moved.changeFingerprint).not.toBe(gathered.changeFingerprint);
  change("open-prerequisite", { status: "done", doneAt: at, updatedAt: at });
  expect(refreshSeatTickInput(refreshed, sources).tasks.some(task => task.id === "open-prerequisite")).toBe(false);
});

test("a deploy snapshot records every task's status without loading closed ones", () => {
  saveTasks([...board(), { ...board()[0]!, id: "closed-shown", board: "shown" }, { ...board()[0]!, id: "closed-group", board: "shown", groupHidden: { at: new Date(NOW).toISOString(), by: "operator" } }]);
  const shown = (tasks: readonly Pick<BoardTask, "id" | "status" | "board" | "groupHidden">[]) =>
    tasks.filter(task => task.board !== "hidden" && !task.groupHidden).map(task => [task.id, task.status]);
  const expected = shown(loadTasksForList().filter(task => task.project === PROJECT));
  expect(expected).toContainEqual(["closed-shown", "done"]);
  expect(shown(boardStatuses(PROJECT))).toEqual(expected);
});
