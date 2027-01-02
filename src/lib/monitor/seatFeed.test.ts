import { afterEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { patchTask, createTask, type PatchTaskInput, type PatchTaskOptions } from "@/lib/tasks/commands";
import { fieldHash } from "@/lib/tasks/fieldEdits";
import { loadTasks, mutateTasks } from "@/lib/tasks/store";
import { pipelineCorpus } from "@/lib/pipelines/fixtures/corpus";
import { feedBoard, indexedFeedBoard } from "./seatFeedBoard";
import { feedAuthor, feedPointer, feedSectionBytes, renderFeed, type FeedUnit } from "./seatFeed";
import { ShadowStore } from "./seatFeedShadow";
import { sanitizeSeatTickRecord } from "./journalStore";
import { SeatTickAccounting } from "./seatTickAccounting";
import { removeSeatNoteLines, defaultSeatTickSettings, applySeatTickSettingsChange, readSeatTickSettings, writeSeatTickSettings } from "./seatTickSettings";
import { emptySeatTickState } from "./types";

const project = "feed-board";
const seat = { conversationId: "seat-fixture", seatEpoch: 3 };
const linked = { self: null, all: new Set<string>(), links: [], labels: new Map<string, string>() };
const at = "2026-10-01T10:00:00.000Z";
const now = Date.parse(at);
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-feed-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "state.sqlite");
  const file = path.join(dir, "tasks.json");
  const store = new ShadowStore(db);
  cleanup.push(() => store.close());
  function create(id: string) {
    return mutateTasks(tasks => {
      const result = createTask(tasks, { text: "Private fixture title", project, placement: "unplaced" }, [],
        { id: () => id, now: () => at, explicit: true, actor: "agent", ...seat });
      if (!result.ok) throw new Error(result.error);
      return { tasks: result.tasks, result: result.task };
    }, file);
  }
  function patch(id: string, input: PatchTaskInput, writer: PatchTaskOptions = {}) {
    return mutateTasks(tasks => {
      const change = patchTask(tasks, id, input, at, writer);
      if (!change.ok) throw new Error(change.error);
      return { tasks: change.tasks, result: change.task };
    }, file);
  }
  function observe(clock = now, landed?: number, recipient = seat) {
    return store.observe(feedBoard(loadTasks(file), [], linked), defaultSeatTickSettings(project), recipient, clock, landed);
  }
  return { dir, db, file, store, create, patch, observe };
}

async function reopenedObservation(f: ReturnType<typeof fixture>, landed?: number) {
  const child = Bun.spawn([process.execPath, "-e", `
    const { ShadowStore } = await import(${JSON.stringify(path.join(import.meta.dir, "seatFeedShadow.ts"))});
    const { defaultSeatTickSettings } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickSettings.ts"))});
    const { feedBoard } = await import(${JSON.stringify(path.join(import.meta.dir, "seatFeedBoard.ts"))});
    const { loadTasks } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../tasks/store.ts"))});
    const store = new ShadowStore(${JSON.stringify(f.db)});
    const board = feedBoard(loadTasks(${JSON.stringify(f.file)}), [], { self: null });
    const observation = store.observe(board, defaultSeatTickSettings(${JSON.stringify(project)}), ${JSON.stringify(seat)}, ${now}, ${JSON.stringify(landed)});
    console.log(JSON.stringify({ units: observation.units, forecast: await observation.forecast(0, 3_600_000) ?? null }));
    store.close();
  `], { env: { ...process.env, HOME: f.dir, TMPDIR: f.dir, XDG_CONFIG_HOME: f.dir, LLV_STATE_DIR: f.dir,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, error).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1)!) as { units: FeedUnit[]; forecast: string | null };
}

function testLane(attempts = 0) {
  setSystemTime(new Date(at));
  cleanup.push(() => setSystemTime());
  return { ...pipelineCorpus(2, attempts)[1]!, project };
}

function accounting(db: string) {
  const ledger = new SeatTickAccounting(db, project);
  ledger.initialize(emptySeatTickState(), null);
  return ledger;
}

function wake(id: string, generation: number | undefined) {
  expect(generation).toBeGreaterThan(0);
  return { clientMessageId: id, ...seat, operationId: null, text: "Wake", preparedAt: at,
    commit: { proposal: false, reasons: [], fingerprint: "board", eventsThrough: 0, children: [], shadowObservation: generation } };
}

test("a new card keeps creation and pre-landing field authors through transfer and restart", async () => {
  const f = fixture();
  f.observe();
  f.create("card");
  f.patch("card", { priority: "high" }, { actor: "operator" });
  const observation = f.observe();
  expect(observation.units.map(unit => [unit.field, feedAuthor(unit, seat)])).toEqual([["present", "self"], ["priority", "operator"]]);
  const ledger = accounting(f.db);
  const state = ledger.readState();
  const admitted = wake("first", await observation.freeze(state));
  expect(ledger.prepare(state, admitted)).toBe(true);
  mutateTasks(tasks => ({ tasks: tasks.map(task => ({ ...task, machine: "peer" })), result: null }), f.file);
  expect(f.observe().units).toEqual([]);
  expect(ledger.settle("first", { ...ledger.readState(), lastWakeAt: at }, "landed")).toBe(true);
  const landed = ledger.readState();
  const restarted = await reopenedObservation(f, landed.shadowLanded);
  const departure = f.observe(now, landed.shadowLanded);
  expect(departure.units).toEqual(restarted.units);
  expect(departure.units).toMatchObject([{ id: "card", field: "absent" }]);
  expect(ledger.prepare(landed, wake("departure", await departure.freeze(landed)))).toBe(true);
  expect(ledger.settle("departure", { ...ledger.readState(), lastWakeAt: at }, "landed")).toBe(true);
  expect(f.observe(now, ledger.readState().shadowLanded).units).toEqual([]);
  f.create("seat-only");
  expect(f.observe().counts).toMatchObject({ self: 1, urgent: 0 });
});

for (const restart of [false, true]) test(`re-entry credits only the reopening edit (restart=${restart})`, async () => {
  const f = fixture();
  f.create("card");
  f.observe();
  const state = accounting(f.db).readState();
  for (const change of [{ priority: "high" }, { status: "done" }]) {
    f.patch("card", change, { actor: "operator" });
    const landed = await f.observe().freeze(state);
    expect(landed).toBeGreaterThan(0);
    expect(f.observe(now, landed).units).toEqual([]);
  }
  f.patch("card", { status: "inbox" }, { actor: "operator" });
  const { units } = restart ? await reopenedObservation(f) : f.observe();
  expect(units.map(unit => [unit.field, feedAuthor(unit, seat)])).toEqual([["present", "operator"]]);
  expect(f.observe().units).toEqual(units);
  f.patch("card", { priority: "low" }, { actor: "agent", ...seat });
  expect(f.observe().units.map(unit => [unit.field, feedAuthor(unit, seat)])).toEqual([
    ["present", "operator"], ["priority", "self"],
  ]);
});

test("a losing prepare leaves the winner's credit and later fields' ordering intact", async () => {
  const f = fixture();
  f.create("a"); f.create("b"); f.observe();
  const ledger = accounting(f.db);
  const opening = ledger.readState();
  f.patch("a", { text: "A new heading" }, { actor: "operator", explicit: true });
  const first = wake("winner", await f.observe().freeze(opening));
  expect(ledger.prepare(opening, first)).toBe(true);
  f.patch("a", { priority: "high" }, { actor: "operator" });
  const older = f.observe(now + 1).units.find(unit => unit.field === "priority")!;
  f.patch("b", { priority: "low" }, { actor: "operator" });
  const other = f.observe(now + 2);
  const younger = other.units.find(unit => unit.id === "b")!;
  expect(ledger.prepare(opening, wake("loser", await other.freeze(opening)))).toBe(false);
  expect(ledger.settle("winner", { ...ledger.readState(), lastWakeAt: at }, "landed")).toBe(true);
  const remaining = f.observe(now + 3, ledger.readState().shadowLanded);
  expect(remaining.units).toEqual([older, younger]);
  expect(f.observe(now + 4, ledger.readState().shadowLanded).units).toEqual(remaining.units);
});

test("new lane attempts land once and subsequent pauses retain their actor", async () => {
  const f = fixture();
  const settings = defaultSeatTickSettings(project);
  const lane = testLane(1);
  const observe = (landed?: number) => f.store.observe(feedBoard([], [lane], linked), settings, seat, now, landed);
  f.observe();
  const entered = observe();
  expect(entered.units.map(unit => unit.field)).toEqual(["present", "attempt/build/1", "attempt/review/1"]);
  expect(entered.units.slice(1).map(unit => [unit.value, feedPointer(unit)])).toEqual(["build", "review"].map(stageId => [
    "pass", "get_pipeline " + JSON.stringify({ pipelineId: lane.id, stageId, attempt: 1 })]));
  const state = accounting(f.db).readState();
  expect(observe(await entered.freeze(state)).units).toEqual([]);
  lane.state = "paused";
  lane.pausedAt = at;
  lane.pause = { reason: "Wait", resumeCondition: { kind: "date", at }, actor: { kind: "operator" } };
  const paused = observe();
  expect(paused.units.map(unit => [unit.field, feedAuthor(unit, seat)])).toEqual(
    ["condition", "pauseAuthor", "state"].map(field => [field, "operator"]));
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const reads = viewerMcpBindings(undefined, undefined, { readPipelineRecord: (id: string) => id === lane.id ? lane : null } as never);
  for (const unit of paused.units.filter(unit => unit.field !== "state")) {
    const pointer = feedPointer(unit);
    expect(pointer.startsWith("get_pipeline ")).toBe(true);
    const result = await reads.get_pipeline(JSON.parse(pointer.slice("get_pipeline ".length)));
    expect(result).toMatchObject({ pipeline: { pause: { actor: { kind: "operator" }, resumeCondition: { kind: "date", at } } } });
  }
  lane.pause.actor = { kind: "agent", role: "builder", conversationId: seat.conversationId, via: { deputy: "deputy" } };
  expect(observe().units.every(unit => unit.edit?.conversationId === "deputy" && feedAuthor(unit, seat) === "agent")).toBe(true);
  lane.state = "completed";
  expect(observe().units).toMatchObject([{ field: "state", value: "completed" }]);
  expect(feedAuthor(observe().units[0]!, seat)).toBe("system");
});

test("a seat's own lane pause predicts no wake; a deputy's or an earlier seat's still counts", async () => {
  const f = fixture();
  const settings = defaultSeatTickSettings(project);
  const lane = testLane(1);
  const observe = () => f.store.observe(feedBoard([], [lane], linked), settings, seat, now);
  observe();
  lane.state = "paused";
  lane.pausedAt = at;
  lane.pause = { reason: "Wait", resumeCondition: { kind: "date", at },
    actor: { kind: "agent", role: "orchestrator", conversationId: seat.conversationId, seatEpoch: seat.seatEpoch } };
  const own = observe();
  expect(own.counts).toMatchObject({ pending: 3, self: 3 });
  expect(await own.forecast(now - 3_600_000, 600_000)).toBeUndefined();
  const { actor } = lane.pause;
  for (const other of [{ seatEpoch: seat.seatEpoch - 1 }, { seatEpoch: undefined }, { via: { deputy: "deputy" } }]) {
    lane.pause.actor = { ...actor!, ...other } as typeof actor;
    expect(observe().units.map(unit => feedAuthor(unit, seat))).toEqual(["agent", "agent", "agent"]);
  }
  expect(await observe().forecast(now - 3_600_000, 600_000)).toBe("routine");
});

test("a routine lane change after a simulated urgent wake waits for its deadline", async () => {
  const f = fixture();
  f.create("card");
  const lane = testLane();
  const observe = (clock: number) => f.store.observe(feedBoard(loadTasks(f.file), [lane], linked), defaultSeatTickSettings(project), seat, clock);
  const interval = 3_600_000;
  observe(now);
  f.patch("card", { priority: "high" }, { actor: "operator" });
  expect(await observe(now).forecast(now, interval)).toBe("urgent");
  lane.state = "completed";
  expect(await observe(now + 1).forecast(now, interval)).toBeUndefined();
  expect(await observe(now + interval).forecast(now, interval)).toBe("routine");
  f.patch("card", { priority: "low" }, { actor: "operator" });
  expect(await observe(now + interval + 1).forecast(now, interval)).toBe("urgent");
});

test("task writes retain the field author through a clear, another seat's edit, and unrecorded restoration", () => {
  const f = fixture();
  f.create("one");
  f.patch("one", { hold: { kind: "resource", note: "await capacity" }, priority: "low" }, { actor: "agent", ...seat });
  expect(f.observe().units).toEqual([]);
  f.patch("one", { hold: null, priority: "high" }, { actor: "operator" });
  let check = f.observe();
  expect(check.units.filter(u => ["hold", "priority"].includes(u.field)).map(u => u.edit?.by)).toEqual(["operator", "operator"]);
  f.patch("one", { priority: "low" }, { actor: "agent", conversationId: "earlier-seat", seatEpoch: 2 });
  const reverted = f.observe().units.find(u => u.field === "priority")!;
  expect(reverted).toMatchObject({ restored: true, edit: { conversationId: "earlier-seat" } });
  expect(feedAuthor(reverted, seat)).toBe("agent");
  f.patch("one", { priority: "high" });
  expect(f.observe().units.find(u => u.field === "priority")?.edit?.by).toBe("system");
  f.patch("one", { priority: "low" }, { actor: "agent", ...seat });
  expect(f.observe().counts.self).toBe(1);
  for (const priority of ["high", "low"] as const) {
    mutateTasks(tasks => ({ tasks: tasks.map(task => ({ ...task, priority })), result: null }), f.file);
    expect(loadTasks(f.file)[0]!.fieldEdits?.priority).toMatchObject({ by: "unknown", valueHash: fieldHash(priority) });
  }
  check = f.observe();
  expect(check.counts).toMatchObject({ self: 0, unknown: 1 });
  expect(renderFeed(check.units, seat).text).toContain("priority edited and restored (author unknown)");
});

test("a card body refresh preserves title provenance and a renamed heading produces one change", () => {
  const f = fixture();
  const task = f.create("notice");
  const operator = { actor: "operator", explicit: true } as const;
  f.observe();
  f.patch(task.id, { text: task.text + "\nUpdated observation" }, operator);
  expect(loadTasks(f.file)[0]!.fieldEdits).toEqual(task.fieldEdits);
  expect(f.observe().units).toEqual([]);
  f.patch(task.id, { text: "New heading\nUpdated observation" }, operator);
  expect(f.observe().units).toMatchObject([{ field: "title", value: fieldHash("New heading"), edit: { by: "operator" } }]);
});

test("settings authors survive reload and only the active seat's own field is self", () => {
  const f = fixture();
  const file = path.join(f.dir, "settings.json");
  const empty = defaultSeatTickSettings(project);
  const board = feedBoard([], [], linked);
  f.store.observe(board, empty, seat, now);
  const operator = applySeatTickSettingsChange(empty, { wakeIntervalMinutes: 45, reason: "Watch this board" },
    { at, actor: { kind: "gateway", project, conversationId: null, seatEpoch: null } });
  if (!operator.ok) throw new Error(operator.error);
  writeSeatTickSettings(project, operator.settings, file);
  const changed = applySeatTickSettingsChange(readSeatTickSettings(project, file), { monitorPrompt: "Local note" },
    { at, actor: { kind: "manager", project, ...seat } });
  if (!changed.ok) throw new Error(changed.error);
  writeSeatTickSettings(project, changed.settings, file);
  const settings = readSeatTickSettings(project, file);
  const shadow = f.store.observe(board, settings, seat, now);
  expect(shadow.counts).toMatchObject({ self: 1, urgent: 1, pending: 2 });
  expect(shadow.units.find(unit => unit.field === "wakeIntervalMinutes")?.edit?.by).toBe("operator");
  expect(f.store.observe(board, settings, { ...seat, seatEpoch: 4 }, now).counts.self).toBe(0);
});

test("ending a note line commits its author and revision with the decision", () => {
  const f = fixture();
  const file = path.join(f.dir, "settings.json");
  const context = { at, actor: { kind: "manager" as const, project, ...seat } };
  const initial = applySeatTickSettingsChange(defaultSeatTickSettings(project), { monitorPrompt: "Keep\nEnd" }, context);
  if (!initial.ok) throw new Error(initial.error);
  writeSeatTickSettings(project, initial.settings, file);
  const read = () => readSeatTickSettings(project, file);
  const before = read();
  const board = feedBoard([], [], linked);
  f.store.observe(board, before, seat, now);
  const remove = (write: () => void) => removeSeatNoteLines([project], () => new Set(["End"]), context, write, file);
  expect(() => remove(() => { throw new Error("decision failed"); })).toThrow("decision failed");
  expect(read()).toEqual(before);
  remove(() => {});
  const after = read();
  expect(after.monitorPrompt).toBe("Keep");
  expect(after.fieldEdits?.monitorPrompt).toMatchObject({ revision: 2, valueHash: fieldHash(fieldHash("Keep")), ...seat });
  const check = f.store.observe(board, after, seat, now);
  expect(check.counts).toMatchObject({ self: 1, urgent: 0, pending: 1 });
  expect(feedAuthor(check.units[0]!, { conversationId: "other", seatEpoch: 4 })).toBe("agent");
});

test("reopening in another process preserves the pending set and order after a clock step", async () => {
  const f = fixture();
  f.create("a"); f.create("z"); f.observe();
  f.patch("z", { priority: "high" }, { actor: "operator" });
  f.observe(now + 1000);
  f.patch("a", { priority: "low" }, { actor: "operator" });
  const check = f.observe(now - 1000);
  expect(check.units.map(u => u.id)).toEqual(["z", "a"]);
  expect(await check.forecast(0, 3_600_000)).toBe("urgent");
  expect(await reopenedObservation(f)).toEqual({ units: check.units, forecast: null });
});

test("only a matching landed wake advances its frozen values across rotation", async () => {
  const f = fixture();
  f.create("a"); f.observe();
  f.patch("a", { priority: "high" }, { actor: "operator" });
  const check = f.observe();
  const ledger = new SeatTickAccounting(f.db, project);
  ledger.initialize(emptySeatTickState(), null);
  const wake = { clientMessageId: "first", ...seat, operationId: null, text: "Ordinary wake", preparedAt: at,
    commit: { proposal: false, reasons: [], fingerprint: "board", eventsThrough: 0, children: [], shadowObservation: await check.freeze(ledger.readState()) } };
  expect(wake.commit.shadowObservation).toBeGreaterThan(0);
  expect(ledger.prepare(ledger.readState(), wake)).toBe(true);
  expect(ledger.settle("other", ledger.readState(), "landed")).toBe(false);
  expect(ledger.settle("first", ledger.readState(), "unsent")).toBe(true);
  expect(f.observe(now, ledger.readState().shadowLanded).units).toEqual(check.units);
  expect(ledger.prepare(ledger.readState(), { ...wake, clientMessageId: "next" })).toBe(true);
  f.patch("a", { priority: "low" }, { actor: "agent", ...seat });
  const refresh = f.observe();
  expect(await refresh.freeze(ledger.readState())).toBeGreaterThan(wake.commit.shadowObservation!);
  expect(ledger.settle("next", { ...ledger.readState(), lastWakeAt: at }, "landed")).toBe(true);
  const successor = { conversationId: "next-seat", seatEpoch: 4 };
  const after = f.observe(now, ledger.readState().shadowLanded, successor);
  expect(after.units).toHaveLength(1);
  expect(after.units[0]).toMatchObject({ field: "priority", value: "low", restored: false });
  expect(after.counts.self).toBe(0);
  const final = await after.freeze(ledger.readState());
  const revoked = { ...wake, clientMessageId: "revoked", commit: { ...wake.commit, shadowObservation: final } };
  expect(ledger.prepare(ledger.readState(), revoked)).toBe(true);
  expect(ledger.retire(revoked, at, { reason: "seat-superseded", supersededBy: successor }).retired).toBe(true);
  expect(ledger.settleRetired("revoked")).toBe(true);
  expect(f.observe(now, ledger.readState().shadowLanded, successor).units).toEqual(after.units);
  expect(f.observe(now, final, successor).units).toEqual([]);
});

test("machine routing is applied to raw tasks before reading any task or round facts", () => {
  const f = fixture();
  const local = f.create("remote");
  const task = { ...local, machine: "peer" };
  Object.defineProperty(task, "text", { get() { throw new Error("read a foreign title"); } });
  Object.defineProperty(task, "prototypeReviews", { get() { throw new Error("read a foreign round"); } });
  const check = f.store.observe(feedBoard([task], [], linked), defaultSeatTickSettings(project), seat, now);
  expect(check.counts).toMatchObject({ tasks: 0, pending: 0 });
  expect(check.units).toEqual([]);
  const added = f.observe();
  expect(added.units[0]?.field).toBe("present");
  // A transfer can also happen after the local task has been credited.
  const second = fixture();
  second.create(local.id);
  second.observe();
  const moved = second.store.observe(feedBoard([task], [], linked), defaultSeatTickSettings(project), seat, now);
  expect(moved.units.map(unit => unit.field)).toEqual(["absent"]);
});

function taskReads(text: string) {
  return text.split("\n").flatMap(line => {
    if (line.startsWith("- get_task ")) return [JSON.parse(line.slice(11).split(" · ")[0]!).taskId as string];
    if (!line.startsWith("- list_tasks ")) return [];
    const args = JSON.parse(line.slice(13));
    expect(args.full).toBe(true);
    expect(args.ids.length).toBeLessThanOrEqual(args.limit);
    return args.ids as string[];
  });
}

test("bounded rendering exposes every long id through the continuation named on each page", () => {
  expect(renderFeed([], seat)).toMatchObject({ text: "", bytes: 0, visible: [] });
  const units: FeedUnit[] = Array.from({ length: 240 }, (_, i) => ({ kind: "task", id: "board-" + i + "a".repeat(240),
    field: "priority", value: "high", sequence: i + 1, since: now, restored: false }));
  const stage = { ...units[0]!, kind: "lane" as const, id: "lane-a", field: "attempt/build%2Fweb/2" };
  expect(() => renderFeed([stage], seat, 1)).toThrow("feed budget cannot hold a read");
  expect(feedPointer(stage)).toBe('get_pipeline {"pipelineId":"lane-a","stageId":"build/web","attempt":2}');
  const page = renderFeed(units, seat);
  expect(renderFeed([...units].reverse(), seat).text).toEqual(page.text);
  expect(page.bytes).toBe(Buffer.byteLength(page.text));
  const ids: string[] = [];
  let text = page.text;
  let index = 0;
  for (;;) {
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(feedSectionBytes);
    ids.push(...taskReads(text));
    const next = text.match(/^- readFeedPage (.+)$/m);
    if (!next) break;
    const args = JSON.parse(next[1]!);
    expect(args.page).toBe(++index);
    text = page.readFeedPage(args)!;
  }
  expect(index).toBeGreaterThan(0);
  expect(ids).toEqual(units.map(unit => unit.id));
  const record = sanitizeSeatTickRecord({ schemaVersion: 1, at, project, verdict: "quiet", feed: { pending: 240, title: "Private fixture title" } });
  expect(record?.feed?.pending).toBe(240);
  expect(JSON.stringify(record)).not.toContain("Private fixture title");
});

test("one page names all 1,000 task reads and preserves the five oldest details", () => {
  const units: FeedUnit[] = Array.from({ length: 1000 }, (_, i) => ({ kind: "task", id: String(i).padStart(8, "0"),
    field: "priority", value: "high", sequence: i, since: now, restored: false }));
  const page = renderFeed(units, seat);
  expect(page.visible.map(item => item.sequence)).toEqual([0, 1, 2, 3, 4]);
  expect(page.bytes).toBeLessThanOrEqual(feedSectionBytes);
  expect(taskReads(page.text)).toEqual(units.map(unit => unit.id));
});

test("a retained completion occupies its slot until landing", async () => {
  const f = fixture();
  const template = f.create("template");
  const rows = Array.from({ length: 1001 }, (_, i) => ({ ...template, id: String(i).padStart(4, "0") }));
  const observe = (landed?: number) => f.store.observe(feedBoard(rows, [], linked), defaultSeatTickSettings(project), seat, now, landed);
  expect(observe().counts.excludedTasks).toBe(1);
  rows[0]!.status = "done";
  const pending = observe();
  expect(pending.counts).toMatchObject({ tasks: 1000, excludedTasks: 1 });
  expect(observe(await pending.freeze(accounting(f.db).readState())).counts).toMatchObject({ tasks: 1000, excludedTasks: 0 });
});

test("large indexed publications retain coverage and count only pending changes", async () => {
  const { prepareProjectRows } = await import("./seatTickSources");
  const f = fixture();
  const settings = defaultSeatTickSettings(project);
  const task = f.create("template");
  const lane = testLane();
  let tasks = Array.from({ length: 50_000 }, (_, i) => Object.freeze({ ...task, id: String(i).padStart(6, "0") }));
  let lanes = Array.from({ length: 2000 }, (_, i) => {
    const taskIds = [tasks[i]!.id];
    Object.freeze(taskIds);
    return Object.freeze({ ...lane, project, id: String(i).padStart(5, "0"), taskIds });
  });
  const sample = async () => {
    const taskRows = await prepareProjectRows(Object.freeze(tasks));
    const laneRows = await prepareProjectRows(Object.freeze(lanes));
    const board = indexedFeedBoard(taskRows.feed.get(project)!, laneRows.feed.get(project)!, linked, true, true);
    return f.store.observe(board, settings, seat, now).counts;
  };
  const coverage = { tasks: 1000, lanes: 500, excludedTasks: 49000, excludedLanes: 1500 };
  expect(await sample()).toMatchObject({ ...coverage, pending: 0 });
  for (let n = 0; n < 4; n++) {
    tasks = tasks.slice();
    tasks[0] = Object.freeze({ ...tasks[0]!, priority: n % 2 ? "low" : "high" });
    lanes = lanes.slice();
    lanes[0] = Object.freeze({ ...lanes[0]!, state: n % 2 ? "running" : "completed" });
    const changed = await sample();
    expect(changed).toMatchObject({ ...coverage, pending: n % 2 ? 1 : 3 });
    expect(await sample()).toEqual(changed);
  }
}, 30_000);
