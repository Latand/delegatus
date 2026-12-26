import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolatedEnvironment } from "../../../scripts/local-gate";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";
import { seatTickWakePayload } from "@/lib/monitor/report";
import { defaultSeatTickSettings, effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { emptySeatTickState, type SeatTickCheckInput, type SeatTickProjectState, type SeatTickSignalInput } from "@/lib/monitor/types";
import { DEFAULT_SEAT_TICK_POLICY, seatTickCatchUpItemCursor, seatTickDecision, seatTickSignalVersion, seatTickWakeCommit, seatTickWakeCommitPlan } from "@/lib/monitor/seatTick";
import { recordDiskCleanerReport, diskCleanerSignals, reconcileDiskCleanerReport } from "./diskReport";
import type { DiskCleanerPass } from "./diskState";
import { diskCleanerReportsFile } from "./diskJournal";

const roots: string[] = [];
const saved = { state: process.env.LLV_STATE_DIR, home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME, tmp: process.env.TMPDIR };
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries({ LLV_STATE_DIR: saved.state, HOME: saved.home, XDG_CONFIG_HOME: saved.xdg, TMPDIR: saved.tmp })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("a seat lookup with no Cleaner reports leaves the queue absent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-unstarted-")); roots.push(root);
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const archive = diskCleanerReportsFile();
  expect(await diskCleanerSignals("repo-unstarted-cleaner")).toEqual([]);
  expect(fs.existsSync(path.dirname(archive))).toBeFalse();
});

test("a retry metadata rename failure still archives and signals the completed pass", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-retry-write-failure-")); roots.push(root);
  const env = isolatedEnvironment(root, process.env);
  process.env.HOME = env.HOME!; process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME!; process.env.TMPDIR = env.TMPDIR!;
  process.env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state");
  const id = "00000000-0000-0000-0000-000000000490", project = "repo-retry-write-fixture";
  const pass: DiskCleanerPass = {
    id, project, episode: null, mode: "on", startedAt: 1, before: [],
    finished: { at: 2, after: [], removed: { "attempt-temp": 0, release: 0, evidence: 0 }, uncertain: 0,
      kept: [], errors: 1, incomplete: true, missingErrorDetails: 1, journalReadFailed: true },
  };
  const rename = fs.renameSync, archive = diskCleanerReportsFile();
  const failure = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === `${archive}.journal-retries`) throw Object.assign(new Error("retry metadata denied"), { code: "EACCES" });
    rename(from, to);
  });
  try {
    await expect(recordDiskCleanerReport(pass)).resolves.toEqual(pass);
  } finally { failure.mockRestore(); }
  expect(JSON.parse(fs.readFileSync(archive, "utf8"))).toEqual([pass]);
  const [signal] = await diskCleanerSignals(project);
  expect(signal).toMatchObject({ id: `disk-cleaner:${id}` });
  expect(signal!.label).toContain(`Журнал disk-cleaner/${id}.ndjson`);
});

test("Cleaner completions stay pending past 24 later reports until the intended seat receipt appears", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-report-receipts-")); roots.push(root);
  const env = isolatedEnvironment(root, process.env);
  process.env.HOME = env.HOME!; process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME!; process.env.TMPDIR = env.TMPDIR!;
  process.env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state");
  const project = "repo-cleaner-report-fixture";
  const seat = { conversationId: "seat-fixture", seatEpoch: 7 };
  const pass = (index: number): DiskCleanerPass => ({
    id: `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`, project, episode: null, mode: "on", startedAt: index,
    before: [], finished: { at: index + 1, after: [], removed: { "attempt-temp": 0, release: 0, evidence: 0 }, uncertain: 0, kept: [], errors: 0, incomplete: false },
  });
  for (let i = 0; i < 26; i++) await recordDiskCleanerReport(pass(i));
  const pending = await diskCleanerSignals(project);
  expect(pending).toHaveLength(26);
  const otherSeat = { conversationId: "other-seat", seatEpoch: 7 };
  const wrongSeatVersion = seatTickSignalVersion(pending[0]!, otherSeat);
  expect(await diskCleanerSignals(project, [wrongSeatVersion], seat)).toHaveLength(26);
  const firstVersion = seatTickSignalVersion(pending[0]!, seat);
  const afterFirstDelivery = await diskCleanerSignals(project, [firstVersion], seat);
  expect(afterFirstDelivery).toHaveLength(25);
  expect(afterFirstDelivery.some(signal => signal.id === pending[0]!.id)).toBeFalse();
  expect(await diskCleanerSignals(project)).toHaveLength(25);
  expect(await diskCleanerSignals("repo-another-project")).toEqual([]);
});

test("seat lookup reads only outstanding reports as acknowledged history grows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-bounded-reports-")); roots.push(root);
  const env = isolatedEnvironment(root, process.env);
  process.env.HOME = env.HOME!; process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME!; process.env.TMPDIR = env.TMPDIR!;
  process.env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state");
  const project = "repo-bounded-report-fixture", seat = { conversationId: "seat-bounded", seatEpoch: 3 };
  const pass = (index: number): DiskCleanerPass => ({
    id: `${String(index).padStart(8, "0")}-2222-4222-8222-222222222222`, project, episode: null, mode: "on", startedAt: index,
    before: [], finished: { at: index + 1, after: [], removed: { "attempt-temp": 0, release: 0, evidence: 0 }, uncertain: 0, kept: [], errors: 0, incomplete: false },
  });
  for (let i = 0; i < 512; i++) await recordDiskCleanerReport(pass(i));
  const all = await diskCleanerSignals(project);
  await diskCleanerSignals(project, all.map(signal => seatTickSignalVersion(signal, seat)), seat);
  const archive = `${path.join(process.env.LLV_STATE_DIR!, "disk-cleaner", "reports.json")}`;
  fs.writeFileSync(archive, "invalid archive deliberately unavailable to the hot lookup");
  expect(await diskCleanerSignals(project)).toEqual([]);
});

test.each([false, true])("late release recovery redelivers the original pass once (archive write interrupted=%s)", async interrupted => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-late-report-")); roots.push(root);
  const env = isolatedEnvironment(root, process.env);
  process.env.HOME = env.HOME!; process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME!; process.env.TMPDIR = env.TMPDIR!;
  process.env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state");
  const id = "00000000-0000-0000-0000-000000000000", project = "repo-late-report-fixture";
  const original: DiskCleanerPass = { id, project, episode: null, mode: "on", startedAt: 1, before: [],
    finished: { at: 2, after: [], removed: { "attempt-temp": 0, release: 0, evidence: 0 }, uncertain: 1, kept: [], errors: 0, incomplete: true } };
  await recordDiskCleanerReport(original);
  const { createCleanerJournal, cleanerJournal } = await import("./diskJournal");
  createCleanerJournal(id);
  const journal = cleanerJournal(id, "release");
  journal("intent", "/fixture/old-release", 5 * 1024 ** 3, "validated recovery");
  journal("removed", "/fixture/old-release", 5 * 1024 ** 3, "validated recovery");
  const seat = { conversationId: "seat-late", seatEpoch: 1 };
  const signal = (await diskCleanerSignals(project))[0]!;
  await diskCleanerSignals(project, [seatTickSignalVersion(signal, seat)], seat);
  if (interrupted) {
    const rename = fs.renameSync, archive = diskCleanerReportsFile();
    const failure = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === archive) throw new Error("interrupted archive write");
      rename(from, to);
    });
    try { await expect(reconcileDiskCleanerReport(id)).rejects.toThrow("interrupted archive write"); }
    finally { failure.mockRestore(); }
  } else await reconcileDiskCleanerReport(id);
  const corrected = await diskCleanerSignals(project);
  expect(corrected).toHaveLength(1);
  expect(corrected[0]!.label).toContain("релізи 5.00 GiB");
  expect(corrected[0]!.label).not.toContain("Неповний прохід");
  await diskCleanerSignals(project, [seatTickSignalVersion(corrected[0]!, seat)], seat);
  await reconcileDiskCleanerReport(id);
  expect(await diskCleanerSignals(project)).toEqual([]);
});

function cleanerOutcome(id: string, changes: Partial<NonNullable<DiskCleanerPass["finished"]>> = {}): DiskCleanerPass {
  return {
    id, project: "repo-cleaner-outcomes", mode: "on", episode: null, startedAt: 1, before: [],
    finished: {
      at: 2, after: [], pressureLevels: { data: "ok" }, removedCount: 0,
      removed: { "attempt-temp": 0, release: 0, evidence: 0 }, errors: 0, uncertain: 0,
      incomplete: true, kept: [{ path: "fixture/scratch", reason: "owner unknown", bytes: 42 }],
      retained: { fingerprint: "held", stamp: "first", retryAt: 900002 }, ...changes,
    },
  };
}

function outcomeQueue() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cleaner-outcomes-")); roots.push(root);
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const seat = { conversationId: "outcome-seat", seatEpoch: 1 };
  const lookup = (shown: string[] = []) => diskCleanerSignals("repo-cleaner-outcomes", shown, seat);
  return { lookup, seat };
}

test("idle Cleaner retries never wake the seat and old pending idle reports drain", async () => {
  const { lookup } = outcomeQueue();
  const idle = cleanerOutcome("idle");
  await recordDiskCleanerReport(idle);
  const archive = diskCleanerReportsFile();
  fs.writeFileSync(`${archive}.pending`, JSON.stringify([idle]));
  expect(await lookup()).toEqual([]);
  await recordDiskCleanerReport(cleanerOutcome("retry"));
  expect(await lookup()).toEqual([]);
  expect(JSON.parse(fs.readFileSync(`${archive}.pending`, "utf8"))).toEqual([]);
  expect(JSON.parse(fs.readFileSync(archive, "utf8"))).toHaveLength(2);
});

test("unchanged retained pressure wakes once across retries before and after delivery", async () => {
  const { lookup, seat } = outcomeQueue();
  const pressureLevels = { data: "ok", scratch: "warning" } as const;
  await recordDiskCleanerReport(cleanerOutcome("warning", { pressureLevels }));
  const [first] = await lookup();
  expect(first).toBeDefined();
  const receipt = seatTickSignalVersion(first!, seat);
  await recordDiskCleanerReport(cleanerOutcome("retry", { pressureLevels,
    retained: { fingerprint: "held", stamp: "later", retryAt: 1800002 } }));
  expect(await lookup()).toEqual([first!]);
  expect(await lookup([receipt])).toEqual([]);
  await recordDiskCleanerReport(cleanerOutcome("later", { pressureLevels }));
  expect(await lookup([receipt])).toEqual([]);
  await recordDiskCleanerReport(cleanerOutcome("changed", { pressureLevels,
    retained: { fingerprint: "other", stamp: "changed", retryAt: 2700002 } }));
  expect(await lookup([receipt])).toHaveLength(1);
});

test("removal, legacy bytes, errors and pressure escalation each survive until delivery", async () => {
  const { lookup, seat } = outcomeQueue();
  for (const pass of [
    cleanerOutcome("count", { removedCount: 1 }),
    cleanerOutcome("bytes", { removedCount: undefined, removed: { "attempt-temp": 0, release: 4, evidence: 0 } }),
    cleanerOutcome("error", { errors: 1 }),
    cleanerOutcome("warning", { pressureLevels: { data: "warning" } }),
    cleanerOutcome("critical", { pressureLevels: { data: "critical" } }),
  ]) {
    await recordDiskCleanerReport(pass);
    const signals = await lookup();
    expect(signals).toHaveLength(1);
    expect(await lookup([seatTickSignalVersion(signals[0]!, seat)])).toEqual([]);
    expect(await lookup()).toEqual([]);
  }
});

test("pre-upgrade retries drain with the original receipt and leave other projects pending", async () => {
  const { lookup, seat } = outcomeQueue();
  const pressureLevels = { scratch: "warning", data: "ok" } as const;
  const first = cleanerOutcome("original", { pressureLevels });
  await recordDiskCleanerReport(first);
  const [signal] = await lookup();
  const other = { ...first, project: "repo-neighbor", id: "neighbor" };
  const duplicate = cleanerOutcome("duplicate", { pressureLevels: { data: "ok", scratch: "warning" } });
  fs.writeFileSync(`${diskCleanerReportsFile()}.pending`, JSON.stringify([first, other, duplicate]));
  expect(await lookup([seatTickSignalVersion(signal!, seat)])).toEqual([]);
  expect(await lookup()).toEqual([]);
  expect(await diskCleanerSignals(other.project)).toHaveLength(1);
});

describe("Cleaner delivery on a slowed seat", () => {
  const now = Date.parse("2026-12-20T22:30:00Z");
  const project = "repo-cleaner-outcomes";
  const settings = effectiveSeatTickSettings(defaultSeatTickSettings(project), now, 180 * 60_000);
  const recent = () => ({ ...emptySeatTickState(), lastWakeAt: new Date(now - 60_000).toISOString(),
    lastProposalAt: new Date(now - 60_000).toISOString() });
  const clean = (id: string, changes: Partial<NonNullable<DiskCleanerPass["finished"]>> = {}) =>
    cleanerOutcome(id, { incomplete: false, kept: [], retained: undefined, removedCount: 1,
      removed: { "attempt-temp": 0, release: 4096, evidence: 0 }, ...changes });
  const ask = { id: "worker", key: "request", label: "Choose an output format" };
  function check(signals: SeatTickSignalInput[], state: SeatTickProjectState, over: Partial<SeatTickCheckInput> = {}) {
    const input: SeatTickCheckInput = {
      project, now, settings, state, policy: DEFAULT_SEAT_TICK_POLICY, changeFingerprint: "board",
      seat: { conversationId: "outcome-seat", seatEpoch: 1, path: null, designatedAt: null, turn: "idle", activity: null },
      tasks: [], pipelines: [], ownLanes: [], events: [], children: [], childrenUnavailable: null,
      signals, pullRequests: [], pullRequestsUnavailable: null, ...over,
    };
    const decision = seatTickDecision(input);
    const { verdict } = decision;
    if (verdict.kind !== "wake") return { reasons: [], items: [], text: "", landed: decision.state };
    const payload = seatTickWakePayload({ ...input, ...verdict, mandateCarriesContract: true });
    const commit = seatTickWakeCommitPlan({ ...verdict, items: [...payload.items] },
      { fingerprint: input.changeFingerprint, eventsThrough: input.events.at(-1)?.seq ?? state.eventsThrough ?? 0, frozenText: payload.text })!;
    return { reasons: verdict.reasons.map(reason => reason.kind), items: payload.items.map(item => item.id),
      text: payload.text, landed: seatTickWakeCommit(decision.state, commit, input.now) };
  }

  test("80 ledger warnings leave room for the reason and only printed reports drain", async () => {
    const { lookup, seat } = outcomeQueue();
    await recordDiskCleanerReport(clean("failed", { errors: 1 }));
    const warnings = Array.from({ length: 80 }, (_, i) => ({ id: `child-ledger:${i}:generation`,
      actionable: true, episode: "missing", label: "incomplete evidence (ledger-missing)" }));
    const [report] = await lookup();
    const first = check([...warnings, report!], recent());
    expect(first.reasons).toEqual(["disk-cleaner"]);
    expect(first.items).toEqual([report!.id, ...warnings.slice(0, 4).map(row => row.id)]);
    expect(first.text).toContain(report!.label);
    expect(first.landed.itemsShown).toContain(seatTickSignalVersion(report!, seat));
    expect(first.landed.itemsShown).not.toContain(seatTickSignalVersion(warnings[4]!, seat));
    expect(await lookup()).toEqual([report!]);
    const remaining = await lookup(first.landed.itemsShown);
    expect(remaining).toEqual([]);
    expect(check([...warnings, ...remaining], first.landed, { now: now + 5 * 60_000 }).reasons).toEqual([]);
  });

  test("ten healthy removals stay quiet and travel on the next unrelated wake", async () => {
    const { lookup } = outcomeQueue();
    for (let i = 0; i < 10; i++) {
      await recordDiskCleanerReport(clean(`ok-${i}`));
      expect(check(await lookup(), recent(), { now: now + i * 3 * 60_000 }).reasons).toEqual([]);
    }
    const signals = await lookup();
    expect(check(signals, recent(), { now: now + 180 * 60_000 }).reasons).toEqual([]);
    const next = check(signals, recent(), { workerAsks: [ask] });
    expect(next.reasons).toEqual(["worker-ask"]);
    expect(next.items[0]).toBe(ask.id);
    expect(next.text).toContain("Проходів із видаленнями: 10");
    expect(next.items.length).toBeLessThanOrEqual(DEFAULT_SEAT_TICK_POLICY.itemsPerWake);
    await recordDiskCleanerReport(clean("later"));
    expect((await lookup(next.landed.itemsShown)).map(row => row.id)).toEqual(["disk-cleaner:later"]);
    expect(JSON.parse(fs.readFileSync(diskCleanerReportsFile(), "utf8"))).toHaveLength(11);
  });

  test("a routine report waits for a complete line and can ride an agenda-only wake", async () => {
    const { lookup } = outcomeQueue();
    await recordDiskCleanerReport(clean("single"));
    const signals = await lookup();
    const crowded = check(signals, recent(), { workerAsks: [ask, { id: "other", key: "two", label: "x".repeat(4000) }] });
    expect(crowded.reasons).toEqual(["worker-ask"]);
    expect(crowded.text).not.toContain(signals[0]!.label);
    expect(await lookup(crowded.landed.itemsShown)).toEqual(signals);
    const message = { seq: 1, id: "request", kind: "legatus-message" as const, target: project,
      source_project: "legatus:fixture", ref: "request", task_id: null, text: "Check progress", sender: "sender", urgent: 0 as const, pending: 1 as const };
    const next = check(signals, crowded.landed, { now: now + settings.wakeIntervalMs, seatAgenda: [message] });
    expect(next.reasons).toEqual(["legatus-message"]);
    expect(next.text).toContain(signals[0]!.label);
    expect(await lookup(next.landed.itemsShown)).toEqual([]);
  });

  test("a full message page still carries the cleaner alert and the worker ask", async () => {
    const { lookup } = outcomeQueue();
    await recordDiskCleanerReport(clean("failure", { errors: 1 }));
    const seatAgenda = Array.from({ length: 5 }, (_, seq) => ({ seq, id: `msg-${seq}`, kind: "legatus-message" as const,
      target: project, source_project: "legatus:fixture", ref: "request", task_id: null, text: "Check progress",
      sender: "sender", urgent: 0 as const, pending: 1 as const }));
    const first = check(await lookup(), recent(), { seatAgenda, workerAsks: [ask] });
    expect(first.reasons).toEqual(["disk-cleaner", "worker-ask", "legatus-message"]);
    expect(first.items).toEqual([ask.id, "disk-cleaner:failure", "msg-0", "msg-1", "msg-2"]);
    expect(await lookup(first.landed.itemsShown)).toEqual([]);
  });

  test.each(["stage_failed", "publication_language_hint", "pipeline_merged"] as const)(
    "a mixed page delivers %s once and holds the cursor for the next event", async type => {
      const { lookup } = outcomeQueue();
      await recordDiskCleanerReport(clean("failed", { errors: 1 }));
      const seatAgenda = Array.from({ length: 4 }, (_, seq) => ({ seq, id: `msg-${seq}`, kind: "legatus-message" as const,
        target: project, source_project: "legatus:fixture", ref: "request", task_id: null, text: "Check progress",
        sender: "sender", urgent: 0 as const, pending: 1 as const }));
      const at = new Date(now - 30_000).toISOString();
      const pipelines = type === "stage_failed" ? [{ id: "lane", title: "Export", state: "active" as const,
        updatedAt: at, stageId: "build", stageActivity: null }] : [];
      const events = [42, 43].map(seq => ({ seq, type, at, pipelineId: "lane", pipelineTerminal: type !== "stage_failed",
        summary: `Check the affected stage ${seq}` }));
      const first = check(await lookup(), { ...recent(), eventsThrough: 41 }, { seatAgenda, pipelines, events });
      expect(first.reasons).toContain("lane-event");
      expect(first.items).toEqual(["disk-cleaner:failed", "lane", "msg-0", "msg-1", "msg-2"]);
      expect(first.text).toContain(events[0]!.summary);
      expect(first.text).not.toContain(events[1]!.summary);
      expect(first.landed.eventsThrough).toBe(42);
      const next = check(await lookup(first.landed.itemsShown), first.landed, { now: now + settings.wakeIntervalMs,
        seatAgenda: seatAgenda.slice(3), pipelines, events: events.filter(event => event.seq > first.landed.eventsThrough!) });
      expect(next.items).toEqual(["msg-3", "lane"]);
      expect(next.text).not.toContain(events[0]!.summary);
      expect(next.text).toContain(events[1]!.summary);
      expect(next.landed.eventsThrough).toBe(43);

      const full = check([], { ...recent(), eventsThrough: 41 },
        { seatAgenda, pipelines, events, policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 4 } });
      expect(full.items).toEqual(seatAgenda.map(message => message.id));
      expect(full.landed.eventsThrough).toBe(41);
      const retry = check([], full.landed, { now: now + settings.wakeIntervalMs, pipelines, events });
      expect(retry.text).toContain(events[0]!.summary);
      expect(retry.text).toContain(events[1]!.summary);
      expect(retry.landed.eventsThrough).toBe(43);
    });

  test.each([600, 800, 1050])("a catch-up with %i asks credits only a complete cleanup summary", async count => {
    const { lookup, seat } = outcomeQueue();
    for (let i = 0; i < 10; i++) await recordDiskCleanerReport(clean(`ok-${i}`));
    const signals = await lookup();
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const input: SeatTickCheckInput = {
      project, now, settings, policy: DEFAULT_SEAT_TICK_POLICY, changeFingerprint: "board",
      state: { ...recent(), unreachableSince: ago(300), lastWakeAt: ago(310) },
      seat: { ...seat, path: null, designatedAt: null, turn: "idle", activity: null },
      tasks: [], pipelines: [], ownLanes: [], events: [], children: [], childrenUnavailable: null,
      signals, pullRequests: [], pullRequestsUnavailable: null,
      workerAsks: Array.from({ length: count }, (_, i) => ({ id: `worker-request-${String(i).padStart(4, "0")}`,
        key: `key-${i}`, label: "answer this request" })),
    };
    const { verdict, state } = seatTickDecision(input);
    if (verdict.kind !== "wake" || !verdict.catchUp) throw new Error("expected catch-up");
    const payload = seatTickWakePayload({ ...input, ...verdict, mandateCarriesContract: true });
    expect(Buffer.byteLength(payload.text)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
    const line = payload.text.split("\n").find(row => row.includes("disk-cleaner:summary"));
    if (count === 1050) {
      expect(payload.items.length).toBeLessThan(verdict.items.length);
      expect(line).toBeUndefined();
      const page = { ...verdict, items: [...payload.items], catchUp: { ...verdict.catchUp,
        pending: true, after: seatTickCatchUpItemCursor(payload.items.at(-1)!) } };
      const commit = seatTickWakeCommitPlan(page, { fingerprint: input.changeFingerprint, eventsThrough: 0, frozenText: payload.text })!;
      const landed = seatTickWakeCommit(state, commit, now);
      expect(await lookup(landed.itemsShown)).toEqual(signals);
      const next = check(signals, landed, { now: now + settings.wakeIntervalMs, workerAsks: input.workerAsks });
      expect(next.text).toContain("Проходів із видаленнями: 10");
      expect(await lookup(next.landed.itemsShown)).toEqual([]);
      return;
    }
    expect(line).toContain("Проходів із видаленнями: 10");
    expect(line).toContain("disk-cleaner/reports.json");
    const plan = (frozenText: string) => seatTickWakeCommitPlan({ ...verdict, items: [...payload.items] },
      { fingerprint: input.changeFingerprint, eventsThrough: 0, frozenText })!;
    const commit = plan(payload.text);
    for (const fragment of ["- [signal] disk-cleaner:summary — …", "- s disk-cleaner:summary time-unavailable"]) {
      const text = payload.text.replace(line!, fragment);
      const clipped = seatTickWakeCommit(state, plan(text), now);
      expect(await lookup(clipped.itemsShown)).toEqual(signals);
      const replay = seatTickWakeCommit({ ...state, outstandingWake: { ...seat, text, commit,
        clientMessageId: "catch-up", operationId: null } }, commit, now);
      expect(await lookup(replay.itemsShown)).toEqual(signals);
    }
    expect(await lookup(seatTickWakeCommit(state, commit, now).itemsShown)).toEqual([]);
  });

  test("old pending removals cannot start a wake or displace a new error", async () => {
    const { lookup } = outcomeQueue();
    const archive = diskCleanerReportsFile();
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const old = Array.from({ length: 101 }, (_, i) => clean(`old-${i}`, { removedCount: undefined }));
    for (const file of [archive, `${archive}.pending`]) fs.writeFileSync(file, JSON.stringify(old));
    expect(check(await lookup(), recent()).reasons).toEqual([]);
    await recordDiskCleanerReport(clean("new-error", { errors: 1 }));
    const first = check(await lookup(), recent());
    expect(first.reasons).toEqual(["disk-cleaner"]);
    expect(first.items[0]).toBe("disk-cleaner:new-error");
    const left = await lookup(first.landed.itemsShown);
    expect(left.map(signal => signal.id)).toEqual(["disk-cleaner:old-100"]);
    expect(check(left, first.landed).reasons).toEqual([]);
    expect(JSON.parse(fs.readFileSync(archive, "utf8"))).toHaveLength(102);
  });

  test("a pass started under pressure still wakes when its final reading is healthy", async () => {
    const { lookup } = outcomeQueue();
    await recordDiskCleanerReport({ ...clean("recovered"), pressureLevels: { data: "warning" } });
    expect(check(await lookup(), recent()).reasons).toEqual(["disk-cleaner"]);
  });

  const urgent: Record<string, Partial<NonNullable<DiskCleanerPass["finished"]>>> = {
    error: { errors: 1 }, uncertain: { uncertain: 1 }, owners: { ownersUnreadable: true },
    journal: { journalReadFailed: true }, pressure: { pressureLevels: { data: "ok", scratch: "warning" } },
    critical: { pressureLevels: { data: "critical" } }, unknown: { pressureLevels: { data: "unknown" } },
    legacy: { pressureLevels: undefined },
  };
  for (const [id, changes] of Object.entries(urgent)) test(`${id} still wakes immediately once`, async () => {
    const { lookup } = outcomeQueue();
    await recordDiskCleanerReport(clean(id, changes));
    const first = check(await lookup(), recent());
    expect(first.reasons).toEqual(["disk-cleaner"]);
    expect(first.items).toEqual([`disk-cleaner:${id}`]);
    expect(check(await lookup(first.landed.itemsShown), first.landed).reasons).toEqual([]);
  });

  test("pressure, nothing-freed and worker asks keep their order and the item bound", async () => {
    const { lookup } = outcomeQueue();
    await recordDiskCleanerReport(clean("routine"));
    const alarm = { id: "disk-cleaner:alarm:nothing-freed", label: "No space freed", episode: "low", actionable: true };
    const disk = { id: "disk-space", label: "Disk low", episode: "low" };
    const signals = [...await lookup(), alarm, disk];
    const over = { workerAsks: [ask], policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 3 } };
    const first = check(signals, recent(), over);
    expect(first.reasons).toEqual(["disk-cleaner", "disk-pressure", "worker-ask"]);
    expect(first.items).toEqual([disk.id, ask.id, alarm.id]);
    expect(first.text).toContain(alarm.label);
    expect(await lookup(first.landed.itemsShown)).toHaveLength(1);
    expect(check(signals, first.landed, over).reasons).toEqual([]);
  });
});
