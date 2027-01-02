import { expect, spyOn, test } from "bun:test";

import { CONVERSATION, MINUTE, NOW, OPEN_LANE, PROJECT, defaultSeatTickSettings, harness, reportPort, runSeatTickCheck } from "./seatTickController.fixture";
import { closedHeavyBoard } from "./seatTickOpenTasks.fixture";
import type { BoardTask } from "@/lib/tasks/types";

/* A seat check reads open tasks. What it still needs of a closed one it finds
   in an index and loads by id, and the wake says what the whole list said. */

const { boardStatuses, defaultSeatTickSources, gatherSeatTickInput, refreshSeatTickInput } = await import("./seatTickSources");
const { ensureSeatTickCard } = await import("./seatTickController");
const { readDeploySnapshot, recordDeploySnapshot } = await import("@/lib/bridge/taskChanges");
const store = await import("@/lib/tasks/store");
const { loadTasksForList, mutateTasks, saveTasks } = store;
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

/** One seat over the stored board, reading it whole or as production does,
    its preparation included. `steady` leaves it nothing but interval work. */
function seat(reads: "whole list" | "open tasks", steady = false) {
  const rig = harness({ pipelines: OPEN_LANE, ...(steady ? {} : { settings: SETTINGS }) });
  const production = defaultSeatTickSources(), sources = rig.deps.sources!;
  Object.assign(sources, steady ? { reports: reportPort(() => []) } : { workerAsks, overdueTasks: production.overdueTasks }, reads === "open tasks"
    ? { tasks: production.tasks, taskFacts: production.taskFacts, tasksByIds: production.tasksByIds, allTasks: production.allTasks, prepareRead: production.prepareRead }
    : { tasks: () => loadTasksForList() });
  return { rig, sources, async check(minutes: number) {
    sources.now = () => NOW + minutes * MINUTE;
    const sent = rig.sent.length;
    const { timing: _timing, ...verdict } = (await runSeatTickCheck(PROJECT, rig.deps))!;
    const state = rig.deps.readState!(PROJECT);
    return { verdict, messages: rig.sent.slice(sent).map(message => message.text), cards: rig.cards.map(entry => entry.card),
      fingerprints: [state.lastWakeFingerprint, state.checkFingerprint, state.reportFingerprint], shown: state.itemsShown };
  } };
}
/** One card and one running lane, where an interval wake says nothing but
    whether the board moved. */
function steadySeat() {
  const held = seat("open tasks", true);
  return { ...held, digestDue: async (minutes: number) => {
    const { messages } = await held.check(minutes);
    expect(messages).toHaveLength(1);
    return messages[0]!.includes("Digest due");
  } };
}
const iso = (minutes: number) => new Date(NOW + minutes * MINUTE).toISOString();
const card = (id: string, over: Partial<BoardTask> = {}): BoardTask => ({ id, project: PROJECT, status: "done", text: "Finished work", placement: "unplaced",
  assignments: [], createdAt: iso(-500), updatedAt: iso(-180), doneAt: iso(-180), ...over });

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

const assigned = (state: "linked" | "failed") => [{ path: null, panePid: null, state, error: null, at: iso(-400), conversationId: "conversation_worker" }];
for (const [name, over, moves] of [
  ["an unowned closed card", {}, true], ["a closed card with a failed assignment", { assignments: assigned("failed") }, true],
  ["a closed card the operator accepted", { chosen: true }, true],
  ["an accepted closed card with an agent", { chosen: true, assignments: assigned("linked") }, true],
  ["a closed card an agent already holds", { assignments: assigned("linked") }, false],
] as [string, Partial<BoardTask>, boolean][]) for (const frozen of [false, true]) {
  test(`a lane that takes up ${name} and lets it go ${moves ? "moves" : "leaves"} the board${frozen ? " of a published lane list" : ""}`, async () => {
    saveTasks([card("closed-only", over)]);
    const { sources, digestDue, rig } = steadySeat();
    const lanes = sources.pipelines!();
    const link = (taskIds: string[]) => {
      const next = lanes.map(lane => ({ ...lane, taskIds }));
      if (frozen) for (const lane of next) Object.freeze(Object.freeze(lane).taskIds);
      const published = frozen ? Object.freeze(next) : next;
      sources.pipelines = () => published;
    };
    link([]);
    await digestDue(0);
    expect(await digestDue(61)).toBe(false);
    link(["closed-only"]);
    expect(await digestDue(122)).toBe(moves);
    // The refresh before delivery reads the card the same way.
    const gathered = await gatherSeatTickInput(PROJECT, rig.deps.readState!(PROJECT), rig.deps.policy!, sources as never);
    const linked = refreshSeatTickInput(gathered, sources as never);
    expect([linked.changeFingerprint, linked.digestFingerprint]).toEqual([gathered.changeFingerprint, gathered.digestFingerprint]);
    link([]);
    const unlinked = refreshSeatTickInput(gathered, sources as never);
    expect(unlinked.digestFingerprint !== gathered.digestFingerprint).toBe(moves);
  });
}

/* Written by the release before this reader, which loaded every task, for the
   board below. A seat's stored baselines hold such values across an upgrade. */
const STORED = { guard: "59f4fd791d59212e35fe2a8cd20210a6.e3b0c44298fc1c149afbf4c8996fb924", digest: "digest-v1:1c242c7d70bb157ccce8e1a72d2f1fb3.unread" };
test("fingerprints stored by the release that read every task still compare", async () => {
  const before = [card("done-plain"), card("done-held", { hold: { kind: "task", ref: "open-work", note: "Чекає «відповіді»", since: iso(-300), by: "agent", conversationId: CONVERSATION } }),
    card("done-owned", { assignments: assigned("linked"), statusBy: { actor: { kind: "operator" }, from: "assigned", at: iso(-170) } }),
    card("done-accepted", { chosen: true, statusBy: { actor: { kind: "agent", role: null, conversationId: null }, from: null, at: iso(-160) } }),
    card("done-notice", { text: "Paused\nmonitor-ref: seat-tick-settings" }), card("done-elsewhere", { project: "another-project" }),
    card("open-work", { status: "inbox", doneAt: undefined }), card("z-open", { status: "inbox", doneAt: undefined })];
  saveTasks(before);
  const fresh = steadySeat();
  await fresh.digestDue(0);
  const state = fresh.rig.deps.readState!(PROJECT);
  expect({ guard: state.lastWakeFingerprint, digest: state.checkFingerprint }).toEqual(STORED);
  for (const closes of [false, true]) {
    saveTasks(before);
    const upgraded = steadySeat();
    upgraded.rig.deps.writeState!(PROJECT, { ...upgraded.rig.deps.readState!(PROJECT), lastWakeAt: state.lastWakeAt, lastWakeFingerprint: STORED.guard, checkFingerprint: STORED.digest, reportFingerprint: STORED.digest });
    if (closes) change("open-work", { status: "done", doneAt: iso(30), updatedAt: iso(30) });
    expect(await upgraded.digestDue(61)).toBe(closes);
  }
});

test("a notice whose ref follows a line that only looks like one is still the tick's own", async () => {
  const invalid = "monitor-ref: invalid example\n";
  saveTasks([card("open-work", { status: "inbox", doneAt: undefined }), card("notice", { text: `${invalid}Checks paused\nmonitor-ref: seat-tick-settings` })]);
  const { digestDue } = steadySeat();
  await digestDue(0);
  mutateTasks(tasks => ({ tasks: tasks.filter(task => task.id !== "notice"), result: null }));
  expect(await digestDue(61)).toBe(false);

  const notice = { kind: "mcp-unavailable", ref: "seat-fixture-notice", state: "open", detail: "fixture" } as const;
  saveTasks([]);
  expect(ensureSeatTickCard(PROJECT, notice, iso(0))).toBe(true);
  const raised = loadTasksForList()[0]!;
  saveTasks([{ ...structuredClone(raised), text: invalid + raised.text, status: "done", doneAt: iso(10) }]);
  const written = spyOn(store, "mutateTasksFile");
  try {
    expect(ensureSeatTickCard(PROJECT, notice, iso(61))).toBe(true);
    expect(written).not.toHaveBeenCalled();
  } finally { written.mockRestore(); }
  expect(loadTasksForList().map(task => task.status)).toEqual(["done"]);
});

test("a card that closes while a deploy snapshot is taken is recorded, at one revision", () => {
  const row = card("closing", { status: "assigned", board: "shown", doneAt: undefined });
  saveTasks([row, card("steady", { board: "shown" })]);
  let closes = 0;
  // Whichever reader goes first, the card closes as soon as it has answered.
  const readers = (["loadTaskFacts", "loadOpenTasksForList"] as const).map(name => {
    const read = store[name] as () => unknown;
    return spyOn(store, name).mockImplementation((() => {
      const answer = read();
      if (!closes++) saveTasks([{ ...row, status: "done", doneAt: iso(0) }, card("steady", { board: "shown" })]);
      return answer;
    }) as never);
  });
  const deployment = { deploymentId: "deploy-race", terminal: true, revision: "d".repeat(40), phase: "succeeded", updatedAt: iso(0) };
  try { expect(recordDeploySnapshot(PROJECT, deployment as never, boardStatuses(PROJECT), iso(0))).toBe(true); }
  finally { for (const reader of readers) reader.mockRestore(); }
  expect(closes).toBeGreaterThan(0);
  expect(readDeploySnapshot(PROJECT, "deploy-race")!.statuses).toEqual({ closing: "assigned", steady: "done" });
  expect(boardStatuses(PROJECT).map(task => [task.id, task.status])).toEqual([["closing", "done"], ["steady", "done"]]);
});

for (const closes of [true, false]) test(`a card ${closes ? "closed" : "reopened"} between the two reads of a check is not missing from it`, async () => {
  const open = card("moving", { status: "inbox", doneAt: undefined }), closed = card("moving");
  saveTasks([closes ? open : closed, card("steady")]);
  const { rig, sources } = steadySeat();
  sources.now = () => NOW;
  const gather = () => gatherSeatTickInput(PROJECT, rig.deps.readState!(PROJECT), rig.deps.policy!, sources as never);
  const { tasks, taskFacts } = sources;
  let moved = false;
  const then = <T,>(read: () => T) => () => {
    const answer = read();
    if (!moved) { moved = true; saveTasks([closes ? closed : open, card("steady")]); }
    return answer;
  };
  Object.assign(sources, { tasks: then(tasks!), taskFacts: then(taskFacts!) });
  const torn = await gather();
  expect(moved).toBe(true);
  expect(torn.tasks.map(task => task.id)).toEqual(closes ? [] : ["moving"]);
  expect(torn.digestFingerprint).toBe((await gather()).digestFingerprint);
});

test("a check of an unchanged history visits no closed task, and a write visits what it changed", async () => {
  const visits: number[][] = [];
  for (const size of [20, 2_000]) {
    saveTasks([card("open-work", { status: "inbox", doneAt: undefined }), ...Array.from({ length: size }, (_, index) => card(`closed-${index}`))]);
    const held = steadySeat();
    await held.digestDue(0);
    // Every fact the index holds now counts the reads of it.
    let reads = 0;
    for (const fact of held.sources.taskFacts!().inProject(PROJECT)) for (const [key, value] of Object.entries(fact)) {
      Object.defineProperty(fact, key, { enumerable: true, configurable: true, get: () => { reads += 1; return value; } });
    }
    const counted = async (minutes: number, moves: boolean) => { reads = 0; expect(await held.digestDue(minutes)).toBe(moves); return reads; };
    const unchanged = await counted(61, false);
    const hold = (at: number) => ({ hold: { kind: "external" as const, note: "Reply", since: iso(at), by: "agent" as const }, updatedAt: iso(at) });
    change("open-work", hold(70));
    const opened = await counted(122, true);
    change("closed-7", hold(130));
    visits.push([unchanged, opened, await counted(183, true)]);
  }
  expect(visits[0]![0]).toBe(0);
  expect(visits[1]).toEqual(visits[0]!);
});
