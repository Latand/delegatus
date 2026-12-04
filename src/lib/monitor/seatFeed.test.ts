import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { patchTask, createTask, type PatchTaskInput, type PatchTaskOptions } from "@/lib/tasks/commands";
import { fieldHash } from "@/lib/tasks/fieldEdits";
import { loadTasks, mutateTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { feedBoard } from "./seatFeedBoard";
import { feedAuthor, feedPointer, feedSectionBytes, renderFeed, type FeedUnit } from "./seatFeed";
import { ShadowStore } from "./seatFeedShadow";
import { sanitizeSeatTickRecord } from "./journalStore";
import { SeatTickAccounting } from "./seatTickAccounting";
import { defaultSeatTickSettings, applySeatTickSettingsChange, readSeatTickSettings, writeSeatTickSettings } from "./seatTickSettings";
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

test("reopening in another process preserves the pending set and order after a clock step", async () => {
  const f = fixture();
  f.create("a"); f.create("z"); f.observe();
  f.patch("z", { priority: "high" }, { actor: "operator" });
  f.observe(now + 1000);
  f.patch("a", { priority: "low" }, { actor: "operator" });
  const check = f.observe(now - 1000);
  expect(check.units.map(u => u.id)).toEqual(["z", "a"]);
  expect(await check.forecast(0, 3_600_000)).toBe("urgent");
  const child = Bun.spawn([process.execPath, "-e", `
    const { ShadowStore } = await import(${JSON.stringify(path.join(import.meta.dir, "seatFeedShadow.ts"))});
    const { defaultSeatTickSettings } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickSettings.ts"))});
    const { feedBoard } = await import(${JSON.stringify(path.join(import.meta.dir, "seatFeedBoard.ts"))});
    const { loadTasks } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../tasks/store.ts"))});
    const store = new ShadowStore(${JSON.stringify(f.db)});
    const board = feedBoard(loadTasks(${JSON.stringify(f.file)}), [], { self: null });
    const observation = store.observe(board, defaultSeatTickSettings(${JSON.stringify(project)}), ${JSON.stringify(seat)}, ${now});
    console.log(JSON.stringify({ units: observation.units, forecast: await observation.forecast(0, 3_600_000) ?? null }));
    store.close();
  `], { env: { ...process.env, HOME: f.dir, TMPDIR: f.dir, XDG_CONFIG_HOME: f.dir, LLV_STATE_DIR: f.dir,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, error).toBe(0);
  expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ units: check.units, forecast: null });
});

test("only a matching landed wake advances its frozen values across rotation", async () => {
  const f = fixture();
  f.create("a"); f.observe();
  f.patch("a", { priority: "high" }, { actor: "operator" });
  const check = f.observe();
  const ledger = new SeatTickAccounting(f.db, project);
  ledger.initialize(emptySeatTickState(), null);
  const wake = { clientMessageId: "first", ...seat, operationId: null, text: "Ordinary wake", preparedAt: at,
    commit: { proposal: false, reasons: [], fingerprint: "board", eventsThrough: 0, children: [], shadowObservation: await check.freeze() } };
  expect(wake.commit.shadowObservation).toBeGreaterThan(0);
  expect(ledger.prepare(ledger.readState(), wake)).toBe(true);
  expect(ledger.settle("other", ledger.readState(), "landed")).toBe(false);
  expect(ledger.settle("first", ledger.readState(), "unsent")).toBe(true);
  expect(f.observe(now, ledger.readState().shadowLanded).units).toEqual(check.units);
  expect(ledger.prepare(ledger.readState(), { ...wake, clientMessageId: "next" })).toBe(true);
  f.patch("a", { priority: "low" }, { actor: "agent", ...seat });
  const refresh = f.observe();
  expect(await refresh.freeze(wake.commit.shadowObservation)).toBeGreaterThan(wake.commit.shadowObservation!);
  expect(ledger.settle("next", { ...ledger.readState(), lastWakeAt: at }, "landed")).toBe(true);
  const successor = { conversationId: "next-seat", seatEpoch: 4 };
  const after = f.observe(now, ledger.readState().shadowLanded, successor);
  expect(after.units).toHaveLength(1);
  expect(after.units[0]).toMatchObject({ field: "priority", value: "low", restored: false });
  expect(after.counts.self).toBe(0);
  const final = await after.freeze();
  const revoked = { ...wake, clientMessageId: "revoked", commit: { ...wake.commit, shadowObservation: final } };
  expect(ledger.prepare(ledger.readState(), revoked)).toBe(true);
  expect(ledger.retire(revoked, at, { reason: "seat-superseded", supersededBy: successor }).retired).toBe(true);
  expect(ledger.settleRetired("revoked")).toBe(true);
  expect(f.observe(now, ledger.readState().shadowLanded, successor).units).toEqual(after.units);
  expect(f.observe(now, final, successor).units).toEqual([]);
});

test("machine routing is applied to raw tasks before reading any task or round facts", () => {
  const f = fixture();
  const task = { ...f.create("remote"), machine: "peer" };
  Object.defineProperty(task, "prototypeReviews", { get() { throw new Error("read a foreign round"); } });
  const check = f.store.observe(feedBoard([task], [], linked), defaultSeatTickSettings(project), seat, now);
  expect(check.counts).toMatchObject({ tasks: 0, pending: 0 });
  expect(check.units).toEqual([]);
});

test("bounded rendering is deterministic and preserves exact reads for shortened and omitted items", () => {
  const units: FeedUnit[] = Array.from({ length: 240 }, (_, i) => ({ kind: "task", id: "board-" + i + "a".repeat(240),
    field: "priority", value: "high", sequence: i + 1, since: now, restored: false }));
  const stage = { ...units[0]!, kind: "lane" as const, id: "lane-a", field: "attempt/build%2Fweb/2" };
  expect(feedPointer(stage)).toBe('get_pipeline {"pipelineId":"lane-a","stageId":"build/web","attempt":2}');
  const page = renderFeed(units, seat);
  expect(renderFeed([...units].reverse(), seat)).toEqual(page);
  expect(page.bytes).toBe(Buffer.byteLength(page.text));
  expect(page.bytes).toBeLessThanOrEqual(feedSectionBytes);
  expect(page.bytes).toBeGreaterThan(30_000);
  expect(page.overflow.length).toBeGreaterThan(0);
  const pointers = new Set(page.pointers);
  for (const item of units) expect(page.text.includes(feedPointer(item)) || pointers.has(feedPointer(item))).toBe(true);
  const record = sanitizeSeatTickRecord({ schemaVersion: 1, at, project, verdict: "quiet", feed: { pending: 240, title: "Private fixture title" } });
  expect(record?.feed?.pending).toBe(240);
  expect(JSON.stringify(record)).not.toContain("Private fixture title");
});

test("large synthetic board measures the added observation work at p90", () => {
  const f = fixture();
  const settings = defaultSeatTickSettings(project);
  const task = f.create("template");
  const history: BoardTask[] = Array.from({ length: 50_000 }, (_, i) => Object.freeze({ ...task,
    id: "row-" + String(i).padStart(6, "0"), status: i < 48_800 ? "done" : "inbox" }));
  const sample = (tasks: readonly BoardTask[]) => {
    const start = performance.now();
    const check = f.store.observe(feedBoard(tasks, [], linked, true, true), settings, seat, now);
    return { ms: performance.now() - start, counts: check.counts };
  };
  const cold = sample(Object.freeze(history));
  expect(cold.counts).toMatchObject({ tasks: 1000, excludedTasks: 200, pending: 0 });
  const warm: number[] = [], changed: number[] = [];
  let rows: readonly BoardTask[] = history;
  for (let n = 0; n < 20; n++) {
    warm.push(sample(rows).ms);
    const replacement = rows.slice();
    replacement[48_800] = Object.freeze({ ...rows[48_800]!, priority: n % 2 ? "low" : "high" });
    rows = Object.freeze(replacement);
    const next = sample(rows);
    expect(next.counts.pending).toBe(1);
    changed.push(next.ms);
  }
  const p90 = (samples: number[]) => samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.9) - 1]!;
  const times = { coldMs: cold.ms, warmP90Ms: p90(warm), changedP90Ms: p90(changed) };
  console.info("seat-tick.feed (50,000 tasks, 20 checks per series)", times);
  expect(times.warmP90Ms).toBeLessThanOrEqual(50);
  expect(times.changedP90Ms).toBeLessThanOrEqual(50);
});
