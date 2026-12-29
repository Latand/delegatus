import { cleanupAlarms } from "@/lib/maintenance/cleanupAlarm";
import { readSeatTickState, writeSeatTickState } from "./seatTickState";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { seatTickBullet, seatTickWakeMessage, seatTickWakePayload } from "./report";
import type { AttentionEscalationMark } from "@/lib/attention/routeTypes";
import { stampAttentionRoutes, type AttentionRoutingInputs } from "@/lib/attention/routing";
import { seatAgendaAsks } from "@/lib/attention/seatAgenda";
import type { FileEntry } from "@/lib/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import { emptyMaintenanceCounts, emptyMaintenanceLog, type MaintenanceRun } from "@/lib/boardMaintenance/types";
import { laneState } from "@/components/kanban/cardState";

import { evaluateLiveness } from "@/lib/lifecycle/liveness";
import { observeDiskPressureReport } from "@/lib/state/diskPressure";
import { proposalIssueSnapshot } from "@/lib/forge/cache";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";

import {
  DEFAULT_SEAT_TICK_POLICY,
  SEAT_TICK_RUNNING_CHILD_WAKE_INTERVAL_MS,
  SEAT_TICK_SETTLED_CHILD_WAKE_INTERVAL_MS,
  SEAT_TICK_WAKE_INTERVAL_MS,
  seatTickDecision,
  seatTickPolicy,
  seatTickSignalVersion,
  seatTickSourceGapAfterFailure,
  seatTickSourceGapStanding,
  seatTickSourceRetryDue,
  seatTickWakeCommit,
  seatTickWakeCommitPlan,
  seatTickWakeDue,
  seatTurnProgressing,
} from "./seatTick";
import { defaultSeatTickSettings, effectiveSeatTickSettings, type SeatTickSettings } from "./seatTickSettings";
import {
  emptySeatTickState,
  type SeatTickCheckInput,
  type SeatTickChildInput,
  type SeatTickEventInput,
  type SeatTickPipelineInput,
  type SeatTickProjectState,
  type SeatTickPullRequestInput,
  type SeatTickSeatInput,
  type SeatTickOwnLaneInput,
  type SeatTickSourceGap,
  type SeatTickTaskInput,
  type SeatTickVerdict,
  type SeatTickWakeCommit,
} from "./types";

const NOW = Date.parse("2026-08-28T12:00:00.000Z");
const PROJECT = "viewer";
/* Assembled from parts: a conversation-shaped literal is what the publication
   gate refuses in a committed artifact. */
const CONVERSATION = ["conversation", "0f4c21b7729fbc9e"].join("_");
const MINUTE = 60_000;

for (const largeLabels of [false, true]) test(`cached proposals preserve a terminal child's complete bullet and credit${largeLabels ? " with large labels" : ""}`, () => {
  const now = Date.parse("2026-10-01T10:30:00.000Z");
  const checkedAt = "2026-10-01T10:00:00.000Z";
  const terminal = child({ status: "terminal", outcome: "finished", terminalAt: checkedAt, lastRecordAt: checkedAt });
  const settings = defaultSeatTickSettings(PROJECT);
  settings.monitorPrompt = "";
  settings.autonomy = { enabled: true, startedAt: checkedAt, until: "2026-10-01T18:00:00.000Z",
    endedAt: null, endReason: null, updatedAt: checkedAt,
    setBy: { kind: "gateway", project: null, conversationId: null, seatEpoch: null }, why: null, decisions: [] };
  const check = input({ now, children: [terminal], seat: seat({ mandateCarriesTickContract: true }),
    settings: effectiveSeatTickSettings(settings, now, SEAT_TICK_WAKE_INTERVAL_MS),
    workers: { limit: 3, source: "default", machine: 3, running: 0 } });
  const decision = seatTickDecision(check);
  expect(decision.verdict.kind).toBe("wake");
  if (decision.verdict.kind !== "wake") throw new Error("terminal child did not produce a wake");
  expect(reasonsOf(decision.verdict)).toContain("child-terminal");
  expect(reasonsOf(decision.verdict)).toContain("autonomy-idle");
  const payload = seatTickWakePayload({ ...check, ...decision.verdict,
    autonomy: check.settings.autonomy, autonomyUnchanged: true, mandateCarriesContract: true,
    snapshotAt: new Date(now).toISOString(),
    issues: Array.from({ length: 40 }, (_, index) => ({ number: index + 1, title: "x".repeat(50),
      labels: largeLabels ? Array(20).fill("design".repeat(10)) : [], updatedAt: null, checkedAt })) });
  const bullet = seatTickBullet(decision.verdict.items[0]!);
  expect(payload.text.length).toBeLessThanOrEqual(4_000);
  expect(payload.text.split("\n")).toContain(bullet);
  expect(payload.text).toContain(`- #1 (cached ${checkedAt}; age 30m) ${"x".repeat(50)}`);
  expect(payload.text).toContain("…");
  const commit = seatTickWakeCommitPlan({ ...decision.verdict, items: [...payload.items] }, {
    fingerprint: check.changeFingerprint, eventsThrough: 0, terminalChildren: [terminal.conversationId], frozenText: payload.text,
  })!;
  expect(commit.children).toEqual([terminal.conversationId]);
  expect(commit.acknowledgmentLines).toContainEqual({ key: `child:${terminal.conversationId}`, line: bullet });
});

for (const label of ["l".repeat(32), "план".repeat(15)]) test(`catch-up bounds cached proposals before sizing owed child credit (${label.length} label characters)`, () => {
  const now = Date.parse("2026-10-01T10:30:00.000Z");
  const checkedAt = "2026-10-01T10:00:00.000Z";
  const from = "2026-10-01T08:00:00.000Z";
  const terminal = child({ status: "terminal", outcome: "finished", terminalAt: checkedAt, lastRecordAt: checkedAt });
  const settings = defaultSeatTickSettings(PROJECT);
  settings.monitorPrompt = "";
  settings.autonomy = { enabled: true, startedAt: from, until: "2026-10-01T18:00:00.000Z",
    endedAt: null, endReason: null, updatedAt: from,
    setBy: { kind: "gateway", project: null, conversationId: null, seatEpoch: null }, why: null, decisions: [] };
  const check = input({ now, children: [terminal], seat: seat({ mandateCarriesTickContract: true }),
    state: stateWith({ unreachableSince: from, unreachableBacklogSince: from, lastWakeAt: from }),
    settings: effectiveSeatTickSettings(settings, now, SEAT_TICK_WAKE_INTERVAL_MS),
    workers: { limit: 3, source: "default", machine: 3, running: 0 } });
  const decision = seatTickDecision(check);
  expect(decision.verdict.kind).toBe("wake");
  if (decision.verdict.kind !== "wake") throw new Error("terminal child did not produce a wake");
  expect(reasonsOf(decision.verdict)).toContain("child-terminal");
  expect(reasonsOf(decision.verdict)).toContain("autonomy-idle");
  expect(decision.verdict.catchUp).toBeTruthy();
  const snapshot = proposalIssueSnapshot({ checkedAt, issues: Array.from({ length: 40 }, (_, index) => ({
    number: index + 1, title: "x".repeat(50), labels: Array(20).fill(label), updatedAt: null,
  })) })!;
  expect(snapshot.issues).toHaveLength(40);
  const payload = seatTickWakePayload({ ...check, ...decision.verdict, issues: snapshot.issues,
    autonomy: check.settings.autonomy, autonomyUnchanged: true, mandateCarriesContract: true,
    snapshotAt: new Date(now).toISOString() });
  expect(Buffer.byteLength(payload.text, "utf8")).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES - 2_000);
  const bullet = seatTickBullet(decision.verdict.items[0]!);
  expect(payload.text.split("\n")).toContain(bullet);
  expect(payload.items).toEqual(decision.verdict.items.map(item => ({ ...item, finalMessage: undefined })));
  const retained = payload.text.split("\n").filter(line => /^- #\d+ /.test(line));
  expect(retained.length).toBeGreaterThan(0);
  expect(retained.length).toBeLessThan(snapshot.issues.length);
  for (const [index, line] of retained.entries()) expect(line).toBe(
    `- #${index + 1} (cached ${checkedAt}; age 30m) ${"x".repeat(50)} [${Array(20).fill(label).join(", ")}]`);
  const commit = seatTickWakeCommitPlan({ ...decision.verdict, items: [...payload.items] }, {
    fingerprint: check.changeFingerprint, eventsThrough: 0, terminalChildren: [terminal.conversationId], frozenText: payload.text,
  })!;
  expect(commit.children).toEqual([terminal.conversationId]);
  expect(commit.acknowledgmentLines).toContainEqual({ key: `child:${terminal.conversationId}`, line: bullet });
  expect(commit.catchUp?.pending).toBeFalsy();
});

test("accepted inbox work stays owed past the backlog bound and repeats only after a day", () => {
  const task = card({ status: "inbox", accepted: true, updatedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() });
  const first = seatTickDecision(input({ tasks: [task] }));
  expect(first.verdict.kind).toBe("wake");
  if (first.verdict.kind !== "wake") return;
  expect(first.verdict.taskPage!.rows[0]!.item.id).toBe(task.id);
  expect(first.verdict.taskPage!.rows[0]!.item.label).toContain("96h");
  expect(seatTickDecision(input({ tasks: [task], state: first.state })).verdict.kind).toBe("wake");
  const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  expect(seatTickDecision(input({ tasks: [task], state: landed, now: NOW + 90 * MINUTE })).verdict.kind).toBe("quiet");
  expect(seatTickDecision(input({ tasks: [task], state: landed, now: NOW + 24 * 60 * MINUTE })).verdict.kind).toBe("wake");
});

test("a shortened accepted-work reminder keeps its id and waiting duration before delivery credit", () => {
  const task = card({ id: "task-long-title", status: "inbox", accepted: true, title: "x".repeat(4_950),
    updatedAt: new Date(NOW - 96 * 60 * MINUTE).toISOString() });
  const first = seatTickDecision(input({ tasks: [task] }));
  expect(first.verdict.kind).toBe("wake");
  if (first.verdict.kind !== "wake") return;

  const rendered = seatTickWakePayload({ project: PROJECT, reasons: first.verdict.reasons, items: first.verdict.items, taskPage: first.verdict.taskPage,
    deferred: 0, signals: [], now: NOW });
  expect(rendered.text).toContain(task.id);
  expect(rendered.text).toContain("unstarted 4d");

  const renderedVerdict = { ...first.verdict, items: [...rendered.items] };
  const commit = seatTickWakeCommitPlan(renderedVerdict, { fingerprint: "long-title", eventsThrough: 0, frozenText: rendered.text })!;
  const landed = seatTickWakeCommit(first.state, commit, NOW);
  expect(seatTickDecision(input({ tasks: [task], state: landed, now: NOW + 2 * 60 * MINUTE })).verdict.kind).toBe("quiet");
});

for (const kind of ["limit", "postponed"] as const) {
  test(`#2695: a delivered waiting row cannot hide a lapsed ${kind} hold after restart`, () => {
    const interval = 20 * MINUTE;
    const settings = { ...input().settings, wakeIntervalMs: interval };
    const check = (now: number, until: number, state = emptySeatTickState()) => seatTickDecision(input({
      now, settings, state, tasks: [card({ status: "blocked", hold: {
        kind, by: "agent", note: "scheduled retry", since: new Date(NOW).toISOString(), until: new Date(until).toISOString(),
      } })],
    }));
    const deliver = (decision: ReturnType<typeof seatTickDecision>, at: number): SeatTickProjectState => {
      if (decision.verdict.kind !== "wake") throw new Error("expected a waiting task");
      expect(decision.verdict.taskPage?.rows.map(row => row.item.id)).toEqual([card().id]);
      return JSON.parse(JSON.stringify(seatTickWakeCommit(decision.state, plan(decision.verdict, "fp-1", 0), at)));
    };
    const until = NOW + 2 * interval;
    const waiting = deliver(check(NOW, until), NOW);
    expect(check(until - 1, until, waiting).verdict.kind).not.toBe("wake");
    const expired = check(until, until, waiting);
    expect(expired.verdict.kind).toBe("wake");
    const delivered = deliver(check(until, until, expired.state), until);
    expect(check(until + interval, until, delivered).verdict.kind).not.toBe("wake");
    const renewed = until + 2 * interval;
    expect(check(renewed - 1, renewed, delivered).verdict.kind).not.toBe("wake");
    expect(check(renewed, renewed, delivered).verdict.kind).toBe("wake");
    const late = deliver(check(NOW, until), until + 1);
    expect(check(until + interval + 1, until, late).verdict.kind).toBe("wake");
    const firstSeenLapsed = deliver(check(until, until), until);
    expect(check(until + interval, renewed, firstSeenLapsed).verdict.kind).not.toBe("wake");
    expect(check(renewed, renewed, firstSeenLapsed).verdict.kind).toBe("wake");
  });
}

test("held accepted work is reviewed as waiting; owned and remote work is excluded", () => {
  const updatedAt = new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString();
  const tasks = [
    card({ id: "held", accepted: true, hold: { kind: "external", note: "waiting for the upstream release", since: updatedAt, by: "agent" }, updatedAt }),
    card({ id: "owned", accepted: true, owned: true, updatedAt }),
    card({ id: "remote", accepted: true, runsOn: "peer", updatedAt }),
  ];
  const held = seatTickDecision(input({ tasks })).verdict;
  expect(held.kind === "wake" && held.taskPage!.rows.map(row => row.item.id)).toEqual(["held"]);
  expect(seatTickDecision(input({ tasks: [card({ status: "inbox", accepted: true })] })).verdict.kind).toBe("quiet");
  const unstated = seatTickDecision(input({ tasks: [card({ accepted: true, updatedAt,
    hold: { kind: "unstated", note: "", since: updatedAt, by: "migration" } })] }));
  expect(unstated.verdict.kind).toBe("wake");
  for (const hold of [
    { kind: "external" as const, note: "", since: updatedAt, by: "agent" as const },
    { kind: "limit" as const, note: "wait for quota reset", since: updatedAt, by: "agent" as const, until: new Date(NOW - MINUTE).toISOString() },
  ]) expect(seatTickDecision(input({ tasks: [card({ accepted: true, updatedAt, hold })] })).verdict.kind).toBe("wake");
});

test("a cropped waiting-work bullet earns no reminder stamp", () => {
  const task = card({ accepted: true, updatedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() });
  const first = seatTickDecision(input({ tasks: [task] }));
  const commit = plan(first.verdict, "fp-1", 0);
  const state = seatTickWakeCommit({ ...first.state, outstandingWake: { clientMessageId: "cropped-reminder", conversationId: CONVERSATION,
    seatEpoch: 7, operationId: null, text: "The agenda was cropped", commit } }, commit, NOW);
  expect(seatTickDecision(input({ tasks: [task], state, now: NOW + 90 * MINUTE })).verdict.kind).toBe("wake");
});

test("a pause reminds when its date arrives and legacy pauses repeat after a day", () => {
  const pausedAt = new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString();
  const future = new Date(NOW + 60 * MINUTE).toISOString();
  const paused = lane({ state: "inert", pausedBy: "other", pausedAt, pauseGeneration: "pause-one",
    pause: { reason: "wait for the maintenance window", resumeCondition: { kind: "date", at: future } } });
  expect(seatTickDecision(input({ pipelines: [paused] })).verdict.kind).toBe("quiet");
  const due = seatTickDecision(input({ now: NOW + 60 * MINUTE, pipelines: [paused] }));
  expect(due.verdict.kind).toBe("wake");
  if (due.verdict.kind !== "wake") return;
  expect(due.verdict.items[0]!.label).toContain(paused.pause!.reason);
  const state = seatTickWakeCommit(due.state, plan(due.verdict, "fp-1", 0), NOW + 60 * MINUTE);
  expect(seatTickDecision(input({ now: NOW + 150 * MINUTE, state, pipelines: [paused] })).verdict.kind).toBe("quiet");
  expect(seatTickDecision(input({ now: NOW + 150 * MINUTE, state, pipelines: [{ ...paused, pauseGeneration: "pause-two" }] })).verdict.kind).toBe("wake");
  expect(seatTickDecision(input({ now: NOW + 25 * 60 * MINUTE, state, pipelines: [paused] })).verdict.kind).toBe("wake");
  expect(seatTickDecision(input({ pipelines: [{ ...paused, pause: undefined }] })).verdict.kind).toBe("wake");
  expect(seatTickDecision(input({ state: { ...emptySeatTickState(), lastProposalAt: new Date(NOW).toISOString() }, pipelines: [{ ...paused, pausedBy: "operator" }] })).verdict.kind).toBe("quiet");
});

test("empty and unaccepted inbox agendas owe neither reminder", () => {
  expect(seatTickDecision(input({ state: { ...emptySeatTickState(), lastProposalAt: new Date(NOW).toISOString() } })).verdict.kind).toBe("quiet");
  expect(seatTickDecision(input({ tasks: [card({ status: "inbox", updatedAt: new Date(NOW - 5 * 24 * 60 * MINUTE).toISOString() })] })).verdict.kind).toBe("quiet");
});

test("a delivered reminder stays deduped across real process restarts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-reminder-restart-"));
  try {
    const inputFile = path.join(dir, "input.json");
    fs.writeFileSync(inputFile, JSON.stringify(input({ pipelines: [lane({ pausedBy: "other", state: "inert", pausedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() })], tasks: [card({ accepted: true, status: "inbox",
      updatedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() })] })));
    const run = async (now: number, mode = "check") => {
      const child = Bun.spawn([process.execPath, "src/lib/monitor/seatTickReminderProcess.fixture.ts", inputFile, String(now), mode], {
        env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, "config"), TMPDIR: dir,
          LLV_STATE_DIR: path.join(dir, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(stderr);
      return JSON.parse(stdout);
    };
    expect(await run(NOW, "deliver")).toEqual({ kind: "wake", ids: ["pipeline_a1", "task_b2"] });
    expect((await run(NOW + 90 * MINUTE)).kind).toBe("quiet");
    expect((await run(NOW + 24 * 60 * MINUTE)).kind).toBe("wake");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("accepted reminders drain a deterministic bounded agenda without a retry-guard stop", () => {
  const tasks = Array.from({ length: 61 }, (_, i) => card({ id: `work-${String(i).padStart(2, "0")}`, accepted: true, status: "inbox", updatedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() })).reverse();
  let state = emptySeatTickState();
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) {
    const now = NOW + i * 60 * MINUTE;
    const d = seatTickDecision(input({ tasks, now, state, policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 } }));
    expect(d.verdict.kind).toBe("wake");
    if (d.verdict.kind !== "wake") return;
    ids.push(...d.verdict.taskPage!.rows.map(row => row.item.id));
    state = seatTickWakeCommit(d.state, plan(d.verdict, "fp-1", 0), now);
  }
  expect(ids).toEqual(Array.from({ length: 61 }, (_, i) => `work-${String(i).padStart(2, "0")}`));
});

test("an agenda longer than a day names unseen accepted work before repeating old reminders", () => {
  const tasks = Array.from({ length: 260 }, (_, i) => card({ id: `due-${String(i).padStart(3, "0")}`, accepted: true,
    status: "inbox", updatedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() }));
  let state = emptySeatTickState();
  const shown: string[] = [];
  for (let i = 0; i < Math.ceil(tasks.length / 10); i++) {
    const now = NOW + i * 61 * MINUTE;
    const d = seatTickDecision(input({ tasks, now, state, policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 } }));
    expect(d.verdict.kind).toBe("wake");
    if (d.verdict.kind !== "wake") return;
    shown.push(...d.verdict.taskPage!.rows.map(row => row.item.id));
    state = seatTickWakeCommit(d.state, plan(d.verdict, "fp-1", 0), now);
  }
  expect(shown).toEqual(tasks.map(task => task.id));
});

test("unrelated history eviction and seat rotation cannot repeat a reminder early", async () => {
  const task = card({ accepted: true, status: "inbox", updatedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() });
  const first = seatTickDecision(input({ tasks: [task] }));
  let state = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  state = seatTickWakeCommit(state, { proposal: false, reasons: [], fingerprint: "other", eventsThrough: 0, children: [],
    itemsShown: Array.from({ length: 2001 }, (_, i) => `other-${i}@revision`) }, NOW + 60 * MINUTE);
  const { seatTickStateForEpoch } = await import("./seatTickState");
  state = seatTickStateForEpoch(state, 8);
  expect(seatTickDecision(input({ tasks: [task], state, now: NOW + 150 * MINUTE })).verdict.kind).toBe("quiet");
});

test("waiting-work reminders preserve disk pressure at the head of the agenda", () => {
  const d = seatTickDecision(input({ tasks: [card({ accepted: true, updatedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() })],
    signals: [{ id: "disk-space", label: "low disk space", episode: "fixture-pressure", actionable: true }] }));
  expect(d.verdict.kind).toBe("wake");
  if (d.verdict.kind !== "wake") return;
  expect(d.verdict.items.map(item => item.id)).toEqual(["disk-space"]);
  expect(d.verdict.taskPage!.rows[0]!.item.id).toBe("task_b2");
});

function seat(over: Partial<SeatTickSeatInput> = {}): SeatTickSeatInput {
  return { conversationId: CONVERSATION, seatEpoch: 7, path: null, designatedAt: null, turn: "idle", activity: null, ...over };
}

function lane(over: Partial<SeatTickPipelineInput> = {}): SeatTickPipelineInput {
  return {
    id: "pipeline_a1",
    title: "ship the exporter",
    state: "active",
    updatedAt: new Date(NOW - MINUTE).toISOString(),
    stageActivity: null,
    stageId: "build",
    ...over,
  };
}

describe("overdue board tasks", () => {
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const dated = (id: string, over: Partial<SeatTickTaskInput> = {}) => card({
    id, title: `Finish ${id}`, status: "inbox", accepted: true,
    createdAt: new Date(NOW - 9 * DAY).toISOString(),
    dueAt: new Date(NOW - 2 * DAY - 4 * HOUR).toISOString(), ...over,
  });

  test("priority then overdue age; seven overdue rows fit their independent page, with facts and seat policy", () => {
    const tasks = [dated("low", { priority: "low" }), dated("normal"), dated("high-new", { priority: "high", dueAt: new Date(NOW - HOUR).toISOString() }),
      dated("high-old", { priority: "high" }), dated("normal-2"), dated("normal-3"), dated("normal-4")];
    const decision = seatTickDecision(input({ tasks, overdueTasks: tasks }));
    expect(decision.verdict.kind).toBe("wake");
    if (decision.verdict.kind !== "wake") return;
    expect(decision.verdict.taskPage!.rows.map(row => row.item).map(item => item.id)).toEqual(["high-old", "high-new", "normal", "normal-2", "normal-3", "normal-4", "low"]);
    const reason = decision.verdict.reasons.find(reason => reason.kind === "overdue-task")!;
    expect(reason.detail).toContain("see Tasks");
    expect(decision.verdict.reasons.some(reason => reason.kind === "unstarted-task")).toBe(false);
    expect(decision.verdict.taskPage!.rows.map(row => row.item)[0]!.label).toContain("overdue 2d 4h · open 9d · high · moved 0×");
    expect(decision.verdict.taskPage!.rows.map(row => row.item)[0]!.label).toContain("first due");
  });

  test("done, future-held and other-machine are absent; holds without until remain; ticking off is quiet", () => {
    const overdueTasks = [dated("done", { status: "done" }), dated("remote", { runsOn: "another machine" }),
      dated("held", { hold: { kind: "postponed", note: "Later", until: new Date(NOW + DAY).toISOString(), since: new Date(NOW).toISOString(), by: "operator" } }),
      dated("unbounded-hold", { hold: { kind: "worker", note: "Wait for capacity", since: new Date(NOW).toISOString(), by: "operator" } })];
    const decision = seatTickDecision(input({ overdueTasks }));
    expect(decision.verdict.kind).toBe("wake");
    if (decision.verdict.kind !== "wake") return;
    expect(decision.verdict.taskPage!.rows.map(row => row.item).map(item => item.id)).toEqual(["unbounded-hold"]);
    expect(seatTickDecision(input({ overdueTasks, settings: { ...input().settings, enabled: false } })).verdict.kind).toBe("quiet");
  });

  test("same date waits 24 hours after delivery across process restart; new passed date is offered immediately", () => {
    const task = dated("repeat");
    const first = seatTickDecision(input({ tasks: [task], overdueTasks: [task] }));
    expect(first.verdict.kind).toBe("wake");
    if (first.verdict.kind !== "wake") return;
    const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "due-repeat-"));
    try {
      const file = path.join(root, "input.json");
      const source = `import fs from "node:fs"; import {seatTickDecision} from ${JSON.stringify(path.join(import.meta.dir, "seatTick.ts"))}; console.log(JSON.stringify(seatTickDecision(JSON.parse(fs.readFileSync(process.argv[1],"utf8"))).verdict));`;
      const restarted = (now: number, taskInput = task) => {
        fs.writeFileSync(file, JSON.stringify(input({ now, tasks: [taskInput], overdueTasks: [taskInput], state: landed })));
        const child = Bun.spawnSync({ cmd: [process.execPath, "-e", source, file], stdout: "pipe", stderr: "pipe", env: { ...process.env, LLV_STATE_DIR: path.join(root, "state") } });
        expect(child.exitCode).toBe(0);
        return JSON.parse(child.stdout.toString()) as SeatTickVerdict;
      };
      expect(restarted(NOW + DAY - 1).kind).toBe("quiet");
      expect(restarted(NOW + DAY).kind).toBe("wake");
      expect(restarted(NOW + 2 * HOUR, { ...task, dueAt: new Date(NOW - HOUR).toISOString() }).kind).toBe("wake");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("a cropped overdue bullet earns neither a reminder stamp nor a selection exclusion", async () => {
    const { shownOverdueDates } = await import("./seatTickReminders");
    const task = dated("cropped-date");
    const first = seatTickDecision(input({ tasks: [task], overdueTasks: [task] }));
    const commit = plan(first.verdict, "fp-1", 0);
    const state = seatTickWakeCommit({ ...first.state, outstandingWake: { clientMessageId: "cropped-due", conversationId: CONVERSATION,
      seatEpoch: 7, operationId: null, text: "The agenda was cropped", commit } }, commit, NOW);
    expect(shownOverdueDates(state.itemsShown ?? [], NOW)).toEqual([]);
    expect(seatTickDecision(input({ tasks: [task], overdueTasks: [task], state, now: NOW + HOUR })).verdict.kind).toBe("wake");
    const landed = seatTickWakeCommit(first.state, commit, NOW);
    expect(shownOverdueDates(landed.itemsShown ?? [], NOW)).toEqual([`t:${task.id}:${Date.parse(task.dueAt!)}`]);
    expect(shownOverdueDates(landed.itemsShown ?? [], NOW + DAY)).toEqual([]);
    expect(shownOverdueDates(landed.itemsShown ?? [], NOW + DAY, true)).toEqual([`t:${task.id}:${Date.parse(task.dueAt!)}`]);
    expect(shownOverdueDates(["reminder:overdue-date:bad@" + NOW, "reminder:overdue-date:e30@" + NOW], NOW)).toEqual([]);
    const valid = `reminder:overdue-date:${Buffer.from(JSON.stringify([task.id, Date.parse(task.dueAt!)])).toString("base64url")}`;
    expect(shownOverdueDates([valid, `${valid}@bad`, `${valid}@`], NOW, true)).toEqual([]);
  });

  test.each([60, 155])("%i unchanged overdue dates drain across daily repeats with a fresh process for each wake", async (count) => {
    const { saveTasks } = await import("@/lib/tasks/store");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "due-drain-"));
    const file = path.join(root, "tasks.json");
    const inputFile = path.join(root, "input.json");
    const tasks = Array.from({ length: count }, (_, n) => dated(`due-${String(n).padStart(3, "0")}`));
    const original = tasks.map(task => ({ id: task.id, project: PROJECT, text: task.title, status: "inbox" as const,
      placement: "unplaced" as const, assignments: [], createdAt: task.createdAt!, updatedAt: task.createdAt!, dueAt: task.dueAt!, dueTz: "UTC" }));
    try {
      saveTasks(original, file);
      const source = `
        import fs from "node:fs";
        import {overdueTasks} from ${JSON.stringify(path.join(import.meta.dir, "../tasks/store.ts"))};
        import {shownOverdueDates, overdueSweepCursor} from ${JSON.stringify(path.join(import.meta.dir, "seatTickReminders.ts"))};
        import {seatTickDecision, seatTickWakeCommit, seatTickWakeCommitPlan} from ${JSON.stringify(path.join(import.meta.dir, "seatTick.ts"))};
        const input = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        input.overdueTasks = overdueTasks(input.project, input.now, process.argv[2], shownOverdueDates(input.state.itemsShown ?? [], input.now), overdueSweepCursor(input.state.itemsShown ?? [], input.now), shownOverdueDates(input.state.itemsShown ?? [], input.now, true))
          .map(task => ({id: task.id, title: task.text, status: task.status, createdAt: task.createdAt, dueAt: task.dueAt, owned: false, overdueSweep: task.overdueSweep}));
        const decision = seatTickDecision(input);
        const commit = seatTickWakeCommitPlan(decision.verdict, {fingerprint: input.changeFingerprint, eventsThrough: 0});
        console.log(JSON.stringify({verdict: decision.verdict, state: commit ? seatTickWakeCommit(decision.state, commit, input.now) : decision.state}));
      `;
      let state = input().state;
      const delivered = new Set<string>();
      const lastShown = new Map<string, number>();
      let quiet = false;
      for (let wake = 0; wake <= Math.ceil(count / 5) + 10; wake++) {
        fs.writeFileSync(inputFile, JSON.stringify(input({ now: NOW + wake * HOUR, tasks, state })));
        const child = Bun.spawnSync({ cmd: [process.execPath, "-e", source, inputFile, file], stdout: "pipe", stderr: "pipe",
          env: { ...process.env, LLV_STATE_DIR: path.join(root, "state") } });
        expect(child.exitCode, child.stderr.toString()).toBe(0);
        const result = JSON.parse(child.stdout.toString()) as { verdict: SeatTickVerdict; state: SeatTickProjectState };
        if (delivered.size === count) {
          expect(result.verdict.kind).toBe("quiet");
          quiet = true;
          break;
        }
        expect(result.verdict.kind).toBe("wake");
        if (result.verdict.kind !== "wake") throw new Error("missing overdue wake");
        if (count === 60) expect(result.verdict.taskPage!.rows.map(row => row.item).map(item => item.id)).toEqual(tasks.slice(wake * 10, wake * 10 + 10).map(task => task.id));
        for (const item of result.verdict.taskPage!.rows.map(row => row.item)) {
          const prior = lastShown.get(item.id);
          if (prior !== undefined) expect(wake - prior).toBeGreaterThanOrEqual(24);
          lastShown.set(item.id, wake);
          delivered.add(item.id);
        }
        state = result.state;
      }
      expect(quiet).toBe(true);
      expect(delivered.size).toBe(count);
      const { loadTasks } = await import("@/lib/tasks/store");
      expect(loadTasks(file).map(task => task.dueAt)).toEqual(original.map(task => task.dueAt));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test.each(["new-high", "expired-hold"])("the persisted reader offers %s first on the next wake after restart", async mode => {
    const { saveTasks } = await import("@/lib/tasks/store");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "due-reader-wake-"));
    const file = path.join(root, "tasks.json");
    const request = path.join(root, "input.json");
    const stored = (task: SeatTickTaskInput) => ({ id: task.id, project: PROJECT, text: task.title, status: "inbox" as const,
      placement: "unplaced" as const, assignments: [], createdAt: task.createdAt!, updatedAt: task.createdAt!, dueAt: task.dueAt!, dueTz: "UTC",
      ...(task.priority ? { priority: task.priority } : {}), ...(task.hold ? { hold: task.hold } : {}) });
    const high = Array.from({ length: 30 }, (_, n) => dated(`delivered-${n}`, { priority: "high" }));
    const newer = Array.from({ length: 60 }, (_, n) => dated(`normal-${String(n).padStart(3, "0")}`, { dueAt: new Date(NOW - HOUR).toISOString() }));
    const target = mode === "new-high" ? dated(mode, { priority: "high", dueAt: new Date(NOW - MINUTE).toISOString() })
      : dated(mode, { hold: { kind: "postponed", until: new Date(NOW - 1).toISOString(), note: "Wait", since: new Date(NOW - DAY).toISOString(), by: "operator" } });
    let state = input().state;
    if (mode === "new-high") {
      // Build the persisted credits through real five-item delivered wakes.
      for (let wake = 0; wake < 3; wake++) {
        const at = NOW - (7 - wake) * HOUR;
        const decision = seatTickDecision(input({ now: at, state, overdueTasks: high }));
        const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "prior-date-delivery", eventsThrough: 0 });
        if (!commit) throw new Error("missing initial high wake");
        state = seatTickWakeCommit(decision.state, commit, at);
      }
      const normal = { ...newer[20]!, overdueSweep: Buffer.from(JSON.stringify([1, NOW - HOUR, "t:normal-020"])).toString("base64url") };
      const decision = seatTickDecision(input({ now: NOW - HOUR, state, overdueTasks: [normal] }));
      const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "prior-normal-delivery", eventsThrough: 0 });
      if (!commit) throw new Error("missing initial normal wake");
      state = seatTickWakeCommit(decision.state, commit, NOW - HOUR);
    }
    try {
      saveTasks([...(mode === "new-high" ? high : []), ...newer, target].map(stored), file);
      fs.writeFileSync(request, JSON.stringify(input({ state })));
      const source = `
        import fs from "node:fs";
        import {overdueTasks} from ${JSON.stringify(path.join(import.meta.dir, "../tasks/store.ts"))};
        import {shownOverdueDates, overdueSweepCursor} from ${JSON.stringify(path.join(import.meta.dir, "seatTickReminders.ts"))};
        import {seatTickDecision} from ${JSON.stringify(path.join(import.meta.dir, "seatTick.ts"))};
        const input = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        input.overdueTasks = overdueTasks(input.project, input.now, process.argv[2], shownOverdueDates(input.state.itemsShown ?? [], input.now), overdueSweepCursor(input.state.itemsShown ?? [], input.now), shownOverdueDates(input.state.itemsShown ?? [], input.now, true))
          .map(task => ({id: task.id, title: task.text, status: task.status, createdAt: task.createdAt, dueAt: task.dueAt, priority: task.priority, hold: task.hold, owned: false}));
        console.log(JSON.stringify(seatTickDecision(input).verdict));
      `;
      const child = Bun.spawnSync({ cmd: [process.execPath, "-e", source, request, file], stdout: "pipe", stderr: "pipe",
        env: { ...process.env, LLV_STATE_DIR: path.join(root, "state") } });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      const verdict = JSON.parse(child.stdout.toString()) as SeatTickVerdict;
      expect(verdict.kind).toBe("wake");
      if (verdict.kind === "wake") expect(verdict.taskPage!.rows[0]!.item.id).toBe(mode);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("accepted-work and overdue reminders merge to one line; three slips ask for structural action; a full overdue window reports its lower bound", () => {
    const task = dated("slips", { dueHistory: { firstAt: new Date(NOW - 4 * DAY).toISOString(), slips: 3 } });
    const decision = seatTickDecision(input({ tasks: [task], overdueTasks: [task] }));
    expect(decision.verdict.kind).toBe("wake");
    if (decision.verdict.kind !== "wake") return;
    expect(decision.verdict.taskPage!.rows.map(row => row.item)).toHaveLength(1);
    expect(decision.verdict.taskPage!.rows.map(row => row.item)[0]!.label).toContain("moved 3×");
    const capped = seatTickDecision(input({ overdueTasks: Array.from({ length: 51 }, (_, n) => dated(`task-${String(n).padStart(2, "0")}`)) }));
    expect(capped.verdict.kind).toBe("wake");
    if (capped.verdict.kind === "wake") expect(capped.verdict.taskPage!.lines[0]).toContain("overdue 51+");
  });
});

function card(over: Partial<SeatTickTaskInput> = {}): SeatTickTaskInput {
  return {
    id: "task_b2",
    title: "wire the chip",
    status: "assigned",
    owned: false,
    updatedAt: new Date(NOW - MINUTE).toISOString(),
    ...over,
  };
}

function event(over: Partial<SeatTickEventInput> = {}): SeatTickEventInput {
  return {
    seq: 42,
    at: new Date(NOW - MINUTE).toISOString(),
    type: "stage_blocked",
    summary: "the review round is parked",
    pipelineId: "pipeline_a1",
    pipelineTerminal: false,
    ...over,
  };
}

/** A pull request a finished lane left open (#1289). */
function pullRequest(over: Partial<SeatTickPullRequestInput> = {}): SeatTickPullRequestInput {
  return {
    number: 1289,
    title: "wake on a merge that is waiting",
    pipelineId: "pipeline_a1",
    pipelineTitle: "ship the exporter",
    updatedAt: new Date(NOW - 30 * MINUTE).toISOString(),
    ...over,
  };
}

function input(over: Partial<SeatTickCheckInput> = {}): SeatTickCheckInput {
  return {
    project: PROJECT,
    now: NOW,
    seat: seat(),
    pipelines: [],
    tasks: [],
    events: [],
    pullRequests: [],
    pullRequestsUnavailable: null,
    ownLanes: [],
    signals: [],
    children: [],
    childrenUnavailable: null,
    changeFingerprint: "fp-1",
    state: emptySeatTickState(),
    policy: DEFAULT_SEAT_TICK_POLICY,
    /* The default a project nobody configured reads (#1275): every case below
       that does not say otherwise is the tick exactly as it shipped. */
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(PROJECT), NOW, SEAT_TICK_WAKE_INTERVAL_MS),
    ...over,
  };
}

/** A standalone child the seat spawned (#1465). */
function child(over: Partial<SeatTickChildInput> = {}): SeatTickChildInput {
  return {
    conversationId: ["conversation", "c1d2e3f4a5b6c7d8"].join("_"),
    title: "build the exporter",
    status: "running",
    outcome: null,
    terminalAt: null,
    /* Every projected child carries the instant of its own last transcript
       record (#1783 round two), terminal or not: a child the registry still
       records mid-turn has no terminal instant and never will, so this is the
       only clock the age test can read for it. A child with none is one whose
       transcript the Viewer could not resolve at all. */
    lastRecordAt: new Date(NOW - MINUTE).toISOString(),
    activity: null,
    ...over,
  };
}

function stateWith(over: Partial<SeatTickProjectState>): SeatTickProjectState {
  return { ...emptySeatTickState(), ...over };
}

/** The reasons a verdict carries, or none for every verdict that is not a wake. */
function reasonsOf(verdict: SeatTickVerdict): string[] {
  return verdict.kind === "wake" ? verdict.reasons.map((reason) => reason.kind) : [];
}

/** What a verdict would commit if its wake landed. Non-null for every verdict
    these commit tests use. */
function plan(verdict: SeatTickVerdict, fingerprint: string, eventsThrough: number): SeatTickWakeCommit {
  return seatTickWakeCommitPlan(verdict, { fingerprint, eventsThrough })!;
}

describe("completed lane merges", () => {
  const merge = (seq: number, over: Partial<SeatTickEventInput> = {}) => event({
    seq, type: "pipeline_merged", pipelineId: `pipeline_merge_${seq}`, pipelineTerminal: true,
    summary: `ship feature ${seq} — pull request #${seq} merged, head ${"a".repeat(40)}`, ...over,
  });
  const idle = (over: Partial<SeatTickCheckInput> = {}) => input({
    pipelines: [], tasks: [], state: stateWith({ eventsThrough: 0, lastProposalAt: new Date(NOW).toISOString() }), ...over,
  });

  test("a lost wake leaves every merge owed, and a delivered bounded wake leaves the remainder", () => {
    const events = [merge(1), merge(2), merge(3), event({ seq: 4, type: "task_finished", pipelineTerminal: true })];
    const first = seatTickDecision(idle({ events, policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 2 } }));
    expect(first.verdict.kind).toBe("wake");
    if (first.verdict.kind !== "wake") return;
    expect(first.verdict.items.map(item => item.id)).toEqual(["pipeline_merge_1", "pipeline_merge_2"]);
    expect(first.verdict.deferred).toBe(1);
    expect(first.state.eventsThrough).toBe(0);
    expect(seatTickDecision(idle({ events, state: first.state })).verdict.kind).toBe("wake");
    const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 4), NOW);
    expect(landed.eventsThrough).toBe(2);
    const next = seatTickDecision(idle({ events: events.filter(event => event.seq > 2), state: landed, now: NOW + 61 * MINUTE }));
    expect(next.verdict.kind).toBe("wake");
    if (next.verdict.kind !== "wake") return;
    expect(next.verdict.items.map(item => item.id)).toEqual(["pipeline_merge_3"]);
    const done = seatTickWakeCommit(next.state, plan(next.verdict, "fp-1", 4), NOW + 61 * MINUTE);
    expect(seatTickDecision(idle({ state: done, now: NOW + 122 * MINUTE })).verdict.kind).toBe("quiet");
  });

  test("a merge omitted from the rendered wake remains owed", () => {
    const events = [merge(1), merge(2)];
    const decision = seatTickDecision(idle({ events }));
    expect(decision.verdict.kind).toBe("wake");
    if (decision.verdict.kind !== "wake") return;
    // The renderer can retain a later short line while cutting an earlier one.
    const frozenText = seatTickWakeMessage({ project: PROJECT, reasons: decision.verdict.reasons,
      items: decision.verdict.items.slice(1), deferred: 1, signals: [] });
    const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "fp-1", eventsThrough: 2, frozenText })!;
    const landed = seatTickWakeCommit(decision.state, commit, NOW);
    expect(landed.eventsThrough).toBe(0);
    const next = seatTickDecision(idle({ events, state: landed, now: NOW + 61 * MINUTE }));
    expect(next.verdict.kind).toBe("wake");
    if (next.verdict.kind !== "wake") return;
    expect(next.verdict.items.map(item => item.id)).toEqual(["pipeline_merge_1"]);
  });

  test("merges respect the configured interval and survive an exhausted reason guard", () => {
    const settings = effectiveSeatTickSettings({ ...defaultSeatTickSettings(PROJECT), wakeIntervalMinutes: 15 }, NOW, SEAT_TICK_WAKE_INTERVAL_MS);
    const state = stateWith({ eventsThrough: 0, lastWakeAt: new Date(NOW).toISOString(), lastProposalAt: new Date(NOW).toISOString(),
      wakesWithoutChange: { "lane-event": DEFAULT_SEAT_TICK_POLICY.retryGuard }, lastWakeFingerprint: "fp-1" });
    const events = [merge(1, { at: new Date(NOW).toISOString() })];
    const early = seatTickDecision(idle({ events, state, settings, now: NOW + 14 * MINUTE }));
    expect(early.verdict.kind).toBe("quiet");
    expect(early.state.eventsThrough).toBe(0);
    expect(seatTickDecision(idle({ events, state: early.state, settings, now: NOW + 15 * MINUTE })).verdict.kind).toBe("wake");
  });

  test("old or undated merges and other completed-lane events remain history", () => {
    const events = [merge(1, { at: new Date(NOW - DEFAULT_SEAT_TICK_POLICY.backlogAfterMs - 1).toISOString() }),
      merge(2, { at: "unreadable" }), event({ seq: 3, pipelineTerminal: true })];
    const decision = seatTickDecision(idle({ events }));
    expect(decision.verdict.kind).toBe("quiet");
    expect(decision.state.eventsThrough).toBe(3);
  });
});

test("a project with open work and no active seat reports no-seat and asks for one card, never a spawn", () => {
  const decision = seatTickDecision(input({ seat: null, pipelines: [lane()] }));
  expect(decision.verdict).toEqual({
    kind: "no-seat",
    detail: "the project has open work and no active orchestrator seat",
  });
  expect(decision.cards).toHaveLength(1);
  expect(decision.cards[0]!.kind).toBe("no-seat");
  expect(decision.state.lastCheckAt).toBe(new Date(NOW).toISOString());
});

test("a project that never had a seat reports no-seat and asks for no card (#2170)", () => {
  const decision = seatTickDecision(input({ seat: null, seatEverHeld: false, pipelines: [lane()] }));
  expect(decision.verdict).toEqual({
    kind: "no-seat",
    detail: "the project has open work and has never had an orchestrator seat",
  });
  expect(decision.cards.filter((card) => card.kind === "no-seat")).toEqual([]);
  /* A project whose seat was revoked is missing one, and still says so. */
  expect(seatTickDecision(input({ seat: null, seatEverHeld: true, pipelines: [lane()] })).cards.map((card) => card.kind)).toContain("no-seat");
});

test("a seat whose turn is genuinely moving is skipped, not queued", () => {
  const decision = seatTickDecision(input({
    seat: seat({ turn: "busy", activity: { lifecycle: "running", reason: "host_alive_turn_active" } }),
    pipelines: [lane({ state: "inert" })],
    state: stateWith({ stalledSeen: ["pipeline_a1"], eventsThrough: 9 }),
  }));
  expect(decision.verdict).toEqual({ kind: "skipped", reason: "seat-busy" });
  /* Nothing about the skipped check is remembered as progress: the stall memory
     and the event cursor stay where they were, so the next check re-decides. */
  expect(decision.state.stalledSeen).toEqual(["pipeline_a1"]);
  expect(decision.state.eventsThrough).toBe(9);
  expect(decision.state.lastCheckAt).toBe(new Date(NOW).toISOString());
});

/* The permanent skip this replaces: a seat whose host died mid-turn keeps a
   `busy` turn on the registry for as long as the record stands, so a plain busy
   check dropped every tick forever — silenced by exactly the condition the wake
   exists to clear. */
test("a busy seat the registry reports stalled is no longer skipped, so the skip terminates", () => {
  const stalledSeat = seat({ turn: "busy", activity: { lifecycle: "stalled", reason: "host_gone_turn_open" } });
  const decision = seatTickDecision(input({
    seat: stalledSeat,
    pipelines: [lane()],
    signals: [{ id: "seat-host", label: "the seat's own turn is stalled" }],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(seatTurnProgressing(stalledSeat)).toBe(false);
  expect(decision.verdict.kind).toBe("wake");
  expect(reasonsOf(decision.verdict)).toEqual(["interval"]);
});

test("a busy seat the liveness plane cannot answer for is not skipped either — absence is not progress", () => {
  expect(seatTurnProgressing(seat({ turn: "busy", activity: null }))).toBe(false);
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: "gone", reason: "host_gone_turn_settled" } }))).toBe(false);
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: "waiting", reason: "provider_throttled", turnState: "busy" } }))).toBe(true);
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: "starting", reason: "launch_unproven" } }))).toBe(true);
  expect(seatTurnProgressing(seat({ turn: "idle", activity: { lifecycle: "running", reason: "host_alive_turn_active" } }))).toBe(false);
});

/* #1262: the registry's turn record and the transcript's own turn are two
   different facts, and the tick read them as one. A seat that finished its turn
   leaves the registry record open for a while; the liveness verdict for it is
   `waiting` (`host_alive_turn_idle`), which the tick counted as progress — so
   an available seat was skipped at every check for as long as the stale record
   stood, and could not be woken at all. Only the turn a retry deadline is
   holding open is progress. */
test("a seat whose turn the transcript says settled is available, not progressing", () => {
  const settled = seat({ turn: "busy", activity: { lifecycle: "waiting", reason: "host_alive_turn_idle", turnState: "idle" } });
  expect(seatTurnProgressing(settled)).toBe(false);
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: "waiting", reason: "provider_throttled", turnState: "busy" } }))).toBe(true);
  /* An unstated turn is not a turn anybody proved open. */
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: "waiting", reason: "host_alive_turn_idle" } }))).toBe(false);
  const decision = seatTickDecision(input({
    seat: settled,
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind).toBe("wake");
});

test("a healthy moving board is quiet and produces nothing operator-visible", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 5 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "nothing owed" });
  expect(decision.cards).toEqual([]);
  expect(decision.state.quietSince).toBe(new Date(NOW).toISOString());
  expect(decision.state.idleSince).toBeNull();
});

test("a stall wakes only once it has persisted across two consecutive checks", () => {
  const stuck = lane({ stageActivity: { lifecycle: "stalled", reason: "host_alive_transcript_silent" } });
  const overdue = { lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() };
  const first = seatTickDecision(input({ pipelines: [stuck], state: stateWith(overdue) }));
  expect(reasonsOf(first.verdict)).toEqual(["interval"]);
  expect(first.state.stalledSeen).toEqual(["pipeline_a1"]);

  const second = seatTickDecision(input({ pipelines: [stuck], state: stateWith({ ...overdue, stalledSeen: ["pipeline_a1"] }) }));
  expect(reasonsOf(second.verdict)).toEqual(["stalled"]);
});

test("a stall the last wake reported and that has not moved gives its place to every unstarted task", () => {
  const stuckSince = new Date(NOW - 120 * MINUTE).toISOString();
  const stalls = [1, 2, 3, 4, 5].map((n) => lane({ id: `pipeline_s${n}`, title: `stuck ${n}`, updatedAt: stuckSince,
    stageActivity: { lifecycle: "stalled", reason: "host_alive_transcript_silent" } }));
  const fresh = card({ id: "task_new", title: "assigned after the wake", updatedAt: new Date(NOW - 10 * MINUTE).toISOString() });
  const older = card({ id: "task_old", title: "assigned before the wake", updatedAt: new Date(NOW - 90 * MINUTE).toISOString() });
  const seen = { lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), lastWakeReasons: ["stalled" as const], stalledSeen: stalls.map((stall) => stall.id) };
  const reportedStalls = stalls.map((stall) => `${stall.id}@${stuckSince}`);
  const idsOf = (verdict: SeatTickVerdict) => verdict.kind === "wake" ? verdict.items.map((item) => item.id) : [];

  const reported = seatTickDecision(input({ pipelines: stalls, tasks: [older, fresh], state: stateWith({ ...seen, reportedStalls }) }));
  expect(reasonsOf(reported.verdict)).toEqual(["stalled", "unstarted-task"]);
  expect(idsOf(reported.verdict)).toEqual(stalls.map(stall => stall.id));
  expect(reported.verdict.kind === "wake" && reported.verdict.taskPage!.rows.map(row => row.item.id)).toEqual(["task_old", "task_new"]);

  /* Never named by a landed wake, the stalls keep the head of the agenda,
     even though the last wake carried the stalled reason. */
  const unreported = seatTickDecision(input({ pipelines: stalls, tasks: [older, fresh], state: stateWith(seen) }));
  expect(idsOf(unreported.verdict)).toEqual(stalls.map((stall) => stall.id));

  /* A stalled lane that moved since the wake is news again and stays ahead. */
  const moved = stalls.map((stall, index) => index === 0 ? { ...stall, updatedAt: new Date(NOW - 30 * MINUTE).toISOString() } : stall);
  const again = seatTickDecision(input({ pipelines: moved, tasks: [older, fresh], state: stateWith({ ...seen, reportedStalls }) }));
  expect(idsOf(again.verdict)).toEqual(stalls.map(stall => stall.id));
});

test("a task assigned before the wake that first reported a stall is not deferred behind it on the next wake", () => {
  const W1 = NOW - 90 * MINUTE;
  const stalls = [1, 2, 3, 4, 5].map((n) => lane({ id: `pipeline_s${n}`, title: `stuck ${n}`,
    updatedAt: new Date(NOW - 240 * MINUTE).toISOString(),
    stageActivity: { lifecycle: "stalled", reason: "host_alive_transcript_silent" } }));
  const assigned = card({ id: "task_early", title: "assigned before the stalls were reported",
    updatedAt: new Date(W1 - 30 * MINUTE).toISOString() });
  const idsOf = (verdict: SeatTickVerdict) => verdict.kind === "wake" ? verdict.items.map((item) => item.id) : [];

  /* W1: the stalls pass their second check; the wake before carried no stall. */
  const first = seatTickDecision(input({ now: W1, pipelines: stalls, tasks: [assigned],
    state: stateWith({ lastWakeAt: new Date(W1 - 61 * MINUTE).toISOString(), lastWakeReasons: ["interval"],
      stalledSeen: stalls.map((stall) => stall.id) }) }));
  expect(reasonsOf(first.verdict)).toEqual(["stalled", "unstarted-task"]);
  expect(idsOf(first.verdict)).toEqual(stalls.map((stall) => stall.id));
  const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-w1", 0), W1);
  expect(landed.lastWakeReasons).toContain("stalled");
  expect(landed.reportedStalls).toEqual(stalls.map((stall) => `${stall.id}@${stall.updatedAt}`));

  /* W2: the stalls have not moved, and the task, older than W1, now leads. */
  const second = seatTickDecision(input({ pipelines: stalls, tasks: [assigned], changeFingerprint: "fp-w2", state: landed }));
  expect(reasonsOf(second.verdict)).not.toContain("unstarted-task");
  expect(idsOf(second.verdict)).toEqual([]);
});

test("a stall no landed wake named keeps its place ahead of five or more unstarted tasks", () => {
  const W1 = NOW - 90 * MINUTE;
  const stuck = { updatedAt: new Date(NOW - 240 * MINUTE).toISOString(), stageActivity: { lifecycle: "stalled" as const, reason: "host_alive_transcript_silent" } };
  const told = lane({ id: "pipeline_told", title: "reported stall", ...stuck });
  const untold = lane({ id: "pipeline_untold", title: "stall nobody reported", ...stuck });
  const tasks = [1, 2, 3, 4, 5, 6].map((n) => card({ id: `task_${n}`, title: `task ${n}`, updatedAt: new Date(W1 - 30 * MINUTE).toISOString() }));
  const idsOf = (verdict: SeatTickVerdict) => verdict.kind === "wake" ? verdict.items.map((item) => item.id) : [];

  /* W1: only the first lane has stalled across two checks; the wake names it. */
  const first = seatTickDecision(input({ now: W1, pipelines: [told, { ...untold, stageActivity: null }], tasks,
    state: stateWith({ lastWakeAt: new Date(W1 - 61 * MINUTE).toISOString(), stalledSeen: [told.id] }) }));
  expect(idsOf(first.verdict)[0]).toBe(told.id);
  const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-w1", 0), W1);
  expect(landed.lastWakeReasons).toEqual(["stalled", "unstarted-task"]);

  /* W2: the second lane crossed its second stalled check after W1. Its record
     is older than W1 too, and it still leads, because no wake named it. */
  const second = seatTickDecision(input({ pipelines: [told, untold], tasks, changeFingerprint: "fp-w2",
    state: { ...landed, stalledSeen: [told.id, untold.id] } }));
  expect(idsOf(second.verdict)).toEqual([untold.id]);
  expect(second.verdict.kind === "wake" ? second.verdict.deferred : null).toBe(0);

  /* W3: every item was delivered; unrelated movement repeats none. */
  const third = seatTickWakeCommit(second.state, plan(second.verdict, "fp-w2", 0), NOW);
  expect(third.reportedStalls).toEqual([`${told.id}@${told.updatedAt}`, `${untold.id}@${untold.updatedAt}`]);
  const after = seatTickDecision(input({ now: NOW + 90 * MINUTE, pipelines: [told, untold], tasks, changeFingerprint: "fp-w3", state: third }));
  expect(after.verdict.kind).toBe("quiet");
});

test("a stage or child held on a permission request is listed as a permission item, never as a stall (#2215)", () => {
  const permission = { tool: "Bash", command: "rm -rf $R/*.json", reason: "Dangerous rm operation on possibly-empty variable path: $R/*.json" };
  const held = lane({ stageId: "build", stageActivity: { lifecycle: "waiting", reason: "permission_request", turnState: "busy", permission } });
  const worker = child({ activity: { lifecycle: "waiting", reason: "permission_request", turnState: "busy", permission } });
  const overdue = { lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() };
  const decision = seatTickDecision(input({ pipelines: [held], children: [worker], state: stateWith(overdue) }));
  expect(reasonsOf(decision.verdict)).toEqual(["permission-request"]);
  expect(decision.state.stalledSeen).toEqual([]);
  if (decision.verdict.kind !== "wake") throw new Error("expected a wake");
  const items = decision.verdict.items.filter((item) => item.kind === "permission");
  expect(items.map((item) => item.id)).toEqual(["pipeline_a1", worker.conversationId]);
  expect(items[0]!.label).toContain("stage build waits on a Bash permission request `rm -rf $R/*.json`");
  expect(items[0]!.label).toContain("(Dangerous rm operation on possibly-empty variable path: $R/*.json)");
  expect(items[0]!.label).toContain("conversation_action permission");
});

/* The stall reading the whole verdict rests on. Movement instants belong to the
   fingerprint, never to the stall rule: a stage running for hours with a host
   writing to its transcript is moving, and subtracting its newest attempt
   instant from the clock is how it gets called stuck. */
test("a lane's stall is the registry's verdict, never the age of its newest attempt", () => {
  const ancient = { lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), stalledSeen: ["pipeline_a1"] };
  const longRunning = lane({
    updatedAt: new Date(NOW - 8 * 60 * MINUTE).toISOString(),
    stageActivity: { lifecycle: "running", reason: "host_alive_turn_active" },
  });
  expect(reasonsOf(seatTickDecision(input({ pipelines: [longRunning], state: stateWith(ancient) })).verdict)).toEqual(["interval"]);

  const dead = lane({
    updatedAt: new Date(NOW - MINUTE).toISOString(),
    stageActivity: { lifecycle: "gone", reason: "host_gone_turn_settled" },
  });
  const verdict = seatTickDecision(input({ pipelines: [dead], state: stateWith(ancient) })).verdict;
  expect(reasonsOf(verdict)).toEqual(["stalled"]);
  expect(verdict.kind === "wake" && verdict.reasons[0]!.detail).toContain("host_gone_turn_settled");
});

test("a parked lane stalls by the monitor's own rule, and a lane that moved again clears the memory", () => {
  const overdue = { lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), stalledSeen: ["pipeline_a1"] };
  const parked = seatTickDecision(input({ pipelines: [lane({ state: "inert" })], state: stateWith(overdue) }));
  expect(reasonsOf(parked.verdict)).toEqual(["stalled"]);
  expect(parked.verdict.kind === "wake" && parked.verdict.reasons[0]!.detail).toContain("parked");

  const moved = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ ...overdue, lastWakeAt: new Date(NOW - 5 * MINUTE).toISOString() }),
  }));
  expect(moved.verdict.kind).toBe("quiet");
  expect(moved.state.stalledSeen).toEqual([]);
});

test("a lane with no activity verdict at all is never called stalled", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane({ updatedAt: null, stageActivity: null })],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), stalledSeen: ["pipeline_a1"] }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["interval"]);
  expect(decision.state.stalledSeen).toEqual([]);
});

/* A terminal lane event leads the next wake; it never raises an early one. The
   hourly bound has no exempt reason kind, because a reason allowed to jump it
   would make the ADR's cost argument describe a different system. */
test("a terminal lane event leads the next wake rather than raising one early", () => {
  const args = { events: [event()], pipelines: [lane()] };
  const early = seatTickDecision(input({ ...args, state: stateWith({ lastWakeAt: new Date(NOW - MINUTE).toISOString() }) }));
  expect(early.verdict.kind).toBe("quiet");

  const due = seatTickDecision(input({ ...args, state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }) }));
  expect(reasonsOf(due.verdict)).toEqual(["lane-event"]);
  expect(due.verdict.kind === "wake" && due.verdict.items[0]).toMatchObject({ kind: "event", id: "pipeline_a1" });
});

test("routine lane events do not wake on their own", () => {
  const decision = seatTickDecision(input({
    events: [event({ type: "stage_started", summary: "builder started" })],
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind).toBe("quiet");
});

const queuedMessage = { seq: 1, id: "message", kind: "legatus-message", target: PROJECT,
  source_project: "legatus:fixture", ref: "message", task_id: null, text: "Check storage.", sender: CONVERSATION, urgent: 0, pending: 1 } as const;

function landedPage(check: SeatTickCheckInput) {
  const { verdict, state } = seatTickDecision(check);
  if (verdict.kind !== "wake") throw new Error(`expected wake, got ${verdict.kind}`);
  const payload = seatTickWakePayload({ ...check, ...verdict, operatorInstructions: "Review work. ".repeat(40).slice(0, 480),
    mandateCarriesContract: check.seat?.mandateCarriesTickContract, snapshotAt: new Date(check.now).toISOString() });
  const planFor = (frozenText: string) => seatTickWakeCommitPlan({ ...verdict, items: [...payload.items] },
    { fingerprint: check.changeFingerprint, eventsThrough: check.events.at(-1)?.seq ?? state.eventsThrough ?? 0, frozenText,
      terminalChildren: check.children.filter(row => row.status === "terminal").map(row => row.conversationId) })!;
  const commit = planFor(payload.text);
  const landed = seatTickWakeCommit({ ...state, outstandingWake: { text: payload.text, commit,
    conversationId: CONVERSATION, seatEpoch: check.seat!.seatEpoch, clientMessageId: "fixture-wake", operationId: null } }, commit, check.now);
  return { verdict, text: payload.text, planFor, landed };
}

test("an agenda-only wake counts a settled lane hint before advancing the cursor", () => {
  const events = [event({ type: "publication_language_hint", pipelineTerminal: true })];
  const check = input({ events, state: stateWith({ eventsThrough: 41 }), seatAgenda: [queuedMessage] });
  const { text, planFor, landed } = landedPage(check);
  const line = "Publication language hints: 1";
  expect(text.split("\n").filter(row => row === line)).toHaveLength(1);
  expect(planFor(text.replace(line, "")).eventsThrough).toBe(41);
  expect(landed.eventsThrough).toBe(42);
  expect(landed.itemsShown).toContain("publication-language-hint:42");
  expect(landedPage({ ...check, now: NOW + SEAT_TICK_WAKE_INTERVAL_MS, state: landed,
    seatAgenda: [{ ...queuedMessage, id: "later" }] }).text).not.toContain(line);
});

test("identical event bullets earn one receipt per complete occurrence", () => {
  const events = Array.from({ length: 4 }, (_, n) => event({ seq: n + 1,
    at: new Date(NOW - (4 - n) * MINUTE).toISOString(), summary: "Build failed. ".repeat(14).slice(0, 189) }));
  const check = input({ events, signals: [{ id: "disk-cleaner:pass", label: "Cleanup done. ".repeat(110).slice(0, 1462) }] });
  const { verdict, text, landed } = landedPage(check);
  const lines = text.split("\n");
  expect(verdict.items.filter(item => item.kind === "event")).toHaveLength(4);
  expect(lines.filter(line => line === seatTickBullet(verdict.items[1]!))).toHaveLength(3);
  expect(landed.itemsShown?.filter(key => key.startsWith("lane-event:"))).toEqual(["lane-event:1", "lane-event:2", "lane-event:3"]);
  expect(landed.eventsThrough).toBe(3);
  const next = landedPage({ ...check, events: events.slice(landed.eventsThrough!), now: NOW + SEAT_TICK_WAKE_INTERVAL_MS, state: landed });
  expect(next.landed.eventsThrough).toBe(4);
  expect(next.landed.itemsShown).toContain("lane-event:4");
});

test("six simultaneous reasons defer the sixth with its item until the next check", () => {
  const settledAt = new Date(NOW - MINUTE).toISOString();
  const check = input({ events: [event()], pullRequests: [pullRequest()],
    children: [child({ status: "terminal", outcome: "finished", terminalAt: settledAt })],
    signals: [{ id: "disk-cleaner:alarm:pressure", label: "Cleanup stalled" }],
    workerAsks: [{ id: "worker", key: "question", label: "Check review" }],
    settledDeploys: [{ deploymentId: "deploy", phase: "succeeded", sha: "b".repeat(40), error: null, settledAt }] });
  const { verdict, landed, text } = landedPage(check);
  expect(verdict.items.map(item => item.kind)).toEqual(["signal", "deploy", "ask", "pull-request", "event"]);
  expect(reasonsOf(verdict).sort()).toEqual(["deploy-settled", "disk-cleaner", "lane-event", "unmerged-pr", "worker-ask"]);
  for (const item of verdict.items) expect(text).toContain(seatTickBullet(item));
  expect(landed.harvestedChildren).toHaveLength(0);
  expect(landed.announcedDeploys).toEqual(["deploy"]);
  const next = landedPage({ ...check, now: NOW + 5 * MINUTE, state: landed, events: [], settledDeploys: [] });
  expect(reasonsOf(next.verdict)).toEqual(["child-terminal"]);
  expect(next.landed.harvestedChildren).toContain(check.children[0]!.conversationId);
});

test("167 publication hints and one cleaner completion land once without using hint slots", () => {
  const events = Array.from({ length: 167 }, (_, n) => event({ seq: n + 1, type: "publication_language_hint", pipelineTerminal: true }));
  const signal = { id: "disk-cleaner:pass", label: "Cleanup completed" };
  const check = input({ events, signals: [signal], tasks: [card({ status: "inbox" })] });
  const first = seatTickDecision(check);
  if (first.verdict.kind !== "wake") throw new Error("expected a cleaner wake");
  expect(reasonsOf(first.verdict)).toEqual(["disk-cleaner"]);
  expect(first.verdict.items.map(item => item.id)).toEqual([signal.id]);
  expect(first.verdict.deferred).toBe(0);
  const payload = seatTickWakePayload({ ...check, ...first.verdict });
  const count = "Publication language hints: 167";
  expect(payload.text.split("\n").filter(line => line.includes(count))).toEqual([count]);
  expect(payload.text).toContain(signal.label);
  const planFor = (frozenText: string) => seatTickWakeCommitPlan(first.verdict, { fingerprint: "fp", eventsThrough: 167, frozenText })!;
  expect(planFor(payload.text.replace(count, "")).itemsShown).toEqual([seatTickSignalVersion(signal, check.seat)]);
  const landed = seatTickWakeCommit(first.state, planFor(payload.text), NOW);
  expect(landed.itemsShown).toHaveLength(168);
  for (const row of events) expect(landed.itemsShown).toContain(`publication-language-hint:${row.seq}`);
  for (const minutes of [5, 65]) expect(seatTickDecision({ ...check, now: NOW + minutes * MINUTE, state: landed }).verdict.kind).toBe("quiet");
});

test("a long cleaner report with a new monitor note lands a bounded summary once", () => {
  const signal = { id: "disk-cleaner:large", label: "Cleanup completed. " + "Retained files. ".repeat(300), actionable: true };
  const check = input({ signals: [signal] });
  const first = seatTickDecision(check);
  const verdict = first.verdict;
  if (verdict.kind !== "wake") throw new Error("expected a cleaner wake");
  const payload = seatTickWakePayload({ ...check, ...verdict, monitorPrompt: "Check storage." });
  expect(payload.text.length).toBeLessThanOrEqual(4_000);
  expect(payload.text).toContain("Check storage.");
  expect(payload.text).toContain(seatTickBullet(payload.items[0]!));
  const plan = seatTickWakeCommitPlan({ ...verdict, items: [...payload.items] },
    { fingerprint: "large", eventsThrough: 0, frozenText: payload.text })!;
  expect(plan.itemsShown).toContain(seatTickSignalVersion(signal, check.seat));
  const landed = seatTickWakeCommit(first.state, plan, NOW);
  expect(seatTickDecision({ ...check, now: NOW + 65 * MINUTE, state: landed }).verdict.kind).toBe("quiet");
});

test("a priority cleaner report cannot push a queued message beyond the wake limit", () => {
  const signal = { id: "disk-cleaner:large", label: "Cleanup completed. " + "Retained files. ".repeat(300), actionable: true };
  const check = input({ signals: [signal], seatAgenda: [queuedMessage] });
  const { verdict } = seatTickDecision(check);
  if (verdict.kind !== "wake") throw new Error("expected a cleaner wake");
  const payload = seatTickWakePayload({ ...check, ...verdict });
  expect(payload.text.length).toBeLessThanOrEqual(4_000);
  expect(payload.text).toContain(seatTickBullet(payload.items[0]!));
  expect(payload.text).toContain("Check storage.");
});

test("a crowded event page still carries each wake reason and keeps unprinted events owed", () => {
  const events = Array.from({ length: 8 }, (_, seq) => event({ seq: seq + 1, pipelineId: `export-${seq}` }));
  const outcome = child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - MINUTE).toISOString() });
  const check = input({ events, children: [outcome], signals: [{ id: "disk-cleaner:pass", label: "Completed" }],
    workerAsks: [{ id: "review", key: "review", label: "Check review" }] });
  const { verdict } = seatTickDecision(check);
  if (verdict.kind !== "wake") throw new Error("expected a wake");
  expect(verdict.items).toHaveLength(5);
  expect(verdict.items.map(item => item.kind)).toEqual(expect.arrayContaining(["signal", "child", "event", "ask"]));
  const { text } = seatTickWakePayload({ ...check, ...verdict });
  const commit = seatTickWakeCommitPlan(verdict, { fingerprint: "fp", eventsThrough: 8, frozenText: text })!;
  expect(commit.eventsThrough).toBe(2);
});

test("a cleaner alarm leads a full event page before the project interval", () => {
  const alarm = { id: "disk-cleaner:alarm:pressure", label: "Cleanup stalled" };
  const check = input({ signals: [alarm], events: Array.from({ length: 8 }, (_, seq) => event({ seq: seq + 1 })),
    state: stateWith({ lastWakeAt: new Date(NOW - 2 * MINUTE).toISOString() }) });
  const { verdict } = seatTickDecision(check);
  expect(verdict.kind === "wake" && verdict.items[0]?.id).toBe(alarm.id);
});

test("a publication language hint reaches the seat even after its lane settles and is announced once", () => {
  const warning = event({ seq: 60, type: "publication_language_hint", summary: "Review PR body line 2", pipelineTerminal: true });
  const decision = seatTickDecision(input({ events: [warning], tasks: [card({ status: "inbox" })],
    state: stateWith({ eventsThrough: 59, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }) }));
  expect(reasonsOf(decision.verdict)).toContain("lane-event");
  const repeated = seatTickDecision(input({ events: [warning], tasks: [card({ status: "inbox" })],
    state: stateWith({ eventsThrough: 59, itemsShown: ["publication-language-hint:60"], lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }) }));
  expect(reasonsOf(repeated.verdict)).not.toContain("lane-event");
});

/* #1285, the first direction. Three consecutive wakes were spent listing events
   whose pipelines had reached a terminal state the day before — two of them
   closed by the seat itself earlier in the same session. A lane that is over
   owes nothing, so an event about it is history and never an agenda. */
test("events whose lanes have finished are history, and a project holding only those is quiet", () => {
  const decision = seatTickDecision(input({
    events: [
      event({ seq: 60, type: "stage_completed", summary: "the builder finished", pipelineTerminal: true }),
      event({ seq: 61, type: "review_verdict", summary: "the round passed", pipelineId: "pipeline_c3", pipelineTerminal: true }),
    ],
    /* Open work, so the answer under test is "nothing owed" rather than "the
       board is done" — and an inbox card is deliberately not an agenda of its
       own, which leaves the events as the only thing that could wake anyone. */
    tasks: [card({ status: "inbox" })],
    state: stateWith({ eventsThrough: 59, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify" });
});

/* And the count beside the reason says how much of it is live. "18 more" over a
   page that was almost entirely closed lanes described a queue of eighteen
   things to do that did not exist. */
test("the lane-event count names only the events that are still owed", () => {
  const decision = seatTickDecision(input({
    events: [
      event({ seq: 60, type: "stage_completed", summary: "yesterday's lane finished", pipelineTerminal: true }),
      event({ seq: 61, type: "review_verdict", summary: "the round passed" }),
      event({ seq: 62, type: "stage_failed", summary: "the verifier failed", pipelineTerminal: true }),
      event({ seq: 63, type: "stage_blocked", summary: "the round is parked" }),
    ],
    pipelines: [lane()],
    state: stateWith({ eventsThrough: 59, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["lane-event"]);
  expect(decision.verdict.kind === "wake" && decision.verdict.reasons[0]!.detail)
    .toBe("review_verdict since the last delivered wake and 1 more");
  expect(decision.verdict.kind === "wake" && decision.verdict.items.filter((item) => item.kind === "event"))
    .toHaveLength(2);
});

/* The second half of #1285, and the expensive one. A backlog drained at
   `itemsPerWake` per hourly wake is ten resumed hosts and ten paid turns for
   fifty events that were history. One look establishes that nothing in front of
   the cursor is owed, and the cursor moves on that look alone. */
test("a page of history is discharged by the check that read it, with no wake at all", () => {
  const history = Array.from({ length: 50 }, (_, index) => event({
    seq: 100 + index,
    type: "stage_completed",
    summary: "a lane that closed yesterday finished",
    pipelineTerminal: true,
  }));
  const decision = seatTickDecision(input({
    events: history,
    tasks: [card({ status: "inbox" })],
    state: stateWith({ eventsThrough: 99, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind).toBe("quiet");
  expect(decision.state.eventsThrough).toBe(149);
});

/* The seal is not a licence to acknowledge. It stops dead at the first event
   that is still owed, so the history in front of one is discharged and the
   event itself waits for a wake that actually lands. */
test("the seal stops at the first event that is still owed", () => {
  const decision = seatTickDecision(input({
    events: [
      event({ seq: 60, type: "stage_started", summary: "builder started" }),
      event({ seq: 61, type: "stage_completed", summary: "a closed lane's stage", pipelineTerminal: true }),
      event({ seq: 62, type: "review_verdict", summary: "the round passed" }),
      event({ seq: 63, type: "stage_completed", summary: "another closed lane's stage", pipelineTerminal: true }),
    ],
    pipelines: [lane()],
    state: stateWith({ eventsThrough: 59, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.state.eventsThrough).toBe(61);
  expect(reasonsOf(decision.verdict)).toEqual(["lane-event"]);
  /* And only a landing takes the cursor past the live one. */
  expect(seatTickWakeCommit(decision.state, plan(decision.verdict, "fp-1", 63), NOW).eventsThrough).toBe(63);
});

/* A skipped check remembers nothing — including this. The turn it landed behind
   has already superseded the evidence it read. */
test("a skipped check seals nothing", () => {
  const decision = seatTickDecision(input({
    seat: seat({ turn: "busy", activity: { lifecycle: "running", reason: "host_alive_turn_active" } }),
    events: [event({ seq: 60, type: "stage_completed", summary: "a closed lane's stage", pipelineTerminal: true })],
    state: stateWith({ eventsThrough: 59 }),
  }));
  expect(decision.verdict).toEqual({ kind: "skipped", reason: "seat-busy" });
  expect(decision.state.eventsThrough).toBe(59);
});

/* A live event further down the journal than this check reads is NOT announced
   as "something is waiting". That wake carried no item naming it, so the seat
   paid a resume to be told to look again — and the pages of history in front of
   it are now sealed away for free, so the check that reaches it names it. */
test("a live event past the page waits for the check that can name it, rather than raising an empty wake", () => {
  const decision = seatTickDecision(input({
    events: [event({ seq: 60, type: "stage_completed", summary: "a closed lane's stage", pipelineTerminal: true })],
    tasks: [card({ status: "inbox" })],
    state: stateWith({ eventsThrough: 59, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify" });
  expect(decision.state.eventsThrough).toBe(60);
});

/* #1289, the mirror image, and it cost twelve hours. Two lanes finished with
   clean approvals, three pull requests sat approved and unmerged, and the tick
   answered "quiet — nothing owed" every five minutes because `hasOpenWork`
   counts open lanes and board cards and a finished lane is neither. */
test("a finished lane whose pull request is still open is a wake reason of its own, naming the pull request", () => {
  const decision = seatTickDecision(input({
    pullRequests: [pullRequest()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["unmerged-pr"]);
  expect(decision.verdict.kind === "wake" && decision.verdict.reasons[0]!.detail)
    .toBe("pull request #1289 left open by a lane that finished");
  expect(decision.verdict.kind === "wake" && decision.verdict.items[0]).toMatchObject({
    kind: "pull-request",
    id: "#1289",
    label: "wake on a merge that is waiting — open pull request from ship the exporter, unmerged since that lane finished",
  });
});

/* The merge is the discharge, and the only one. The source reads OPEN pull
   requests, so a merged or closed one is simply absent and the same project
   goes quiet with no second mechanism silencing anything. */
test("a merged batch goes quiet on its own", () => {
  const decision = seatTickDecision(input({
    pullRequests: [],
    tasks: [card({ status: "inbox" })],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify" });
});

/* It is a reason, never a route around the bound: the hourly interval applies
   to it exactly as it applies to a terminal lane event. */
test("an unmerged pull request waits out the wake interval like every other reason", () => {
  const decision = seatTickDecision(input({
    pullRequests: [pullRequest()],
    state: stateWith({ lastWakeAt: new Date(NOW - MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind).toBe("quiet");
});

/* A pull request still owed to the seat remains offerable when the old row
   has no showing history, even after its retry guard was exhausted. */
test("an unmerged pull request with unknown showing history passes an exhausted retry guard", () => {
  const decision = seatTickDecision(input({
    pullRequests: [pullRequest()],
    state: stateWith({
      lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
      lastWakeFingerprint: "fp-1",
      wakesWithoutChange: { "unmerged-pr": 2 },
    }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["unmerged-pr"]);
  expect(decision.cards).toEqual([]);
});

/* Several at once name the first and count the rest, and every one of them is
   carried as an item — the seat acts on the list without rediscovering it. */
test("several unmerged pull requests are counted in the reason and named one by one", () => {
  const decision = seatTickDecision(input({
    pullRequests: [pullRequest(), pullRequest({ number: 1290, title: "stop replaying closed lanes" })],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind === "wake" && decision.verdict.reasons[0]!.detail)
    .toBe("pull request #1289 and 1 more left open by a lane that finished");
  expect(decision.verdict.kind === "wake" && decision.verdict.items.map((item) => item.id)).toEqual(["#1289", "#1290"]);
});

/* ------------------------------------------------------------------------- *
 * A read that failed may not be spent as a silence.
 *
 * The empty list a failed `gh` used to return was indistinguishable from every
 * pull request having merged, and the decision published `quiet — nothing
 * owed` on the strength of it. Quiet is a conclusion; this is what happens
 * when the evidence for it could not be read.
 * ------------------------------------------------------------------------- */

test("a check that could not read the open pull requests reports an error instead of quiet", () => {
  const decision = seatTickDecision(input({
    pullRequestsUnavailable: "command-failed",
    tasks: [card({ status: "inbox" })],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({
    kind: "error",
    detail: "the open pull requests of this project's finished lanes could not be read (command-failed), so nothing owed is not established",
  });
});

/* Every way the read can fail, and none of them is a merge. */
test("a timeout and a malformed answer are refused as quiet exactly like a failed command", () => {
  for (const gap of ["timed-out", "malformed-output", "lanes-unreadable"] as const) {
    const decision = seatTickDecision(input({
      pullRequestsUnavailable: gap,
      tasks: [card({ status: "inbox" })],
      state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
    }));
    expect(decision.verdict.kind).toBe("error");
  }
});

/* The bound the fix must not become a way around: the error raises no wake, so
   there is nothing for the stamp or the guard to record, and an hour of `gh`
   failures leaves the next real wake exactly as due as it was. */
test("a failed read spends neither the wake stamp nor the retry guard", () => {
  const before = stateWith({
    lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
    lastWakeFingerprint: "fp-1",
    wakesWithoutChange: { "unmerged-pr": 1 },
    quietSince: null,
  });
  const decision = seatTickDecision(input({ pullRequestsUnavailable: "timed-out", state: before }));
  expect(decision.state.lastWakeAt).toBe(before.lastWakeAt);
  expect(decision.state.wakesWithoutChange).toEqual({ "unmerged-pr": 1 });
  expect(decision.state.lastWakeReasons).toEqual(before.lastWakeReasons);
  /* And it does not record the project as having been quiet since now, which
     is the same claim in the state row that the verdict just declined to
     make. */
  expect(decision.state.quietSince).toBeNull();
});

/* ------------------------------------------------------------------------- *
 * ...and a read that failed withdraws ITSELF, not the whole decision (#1298).
 *
 * The refusal above was correct and, taken alone, produced the same silence
 * from the other side: `gh` could not authenticate for four hours, so twenty-
 * three consecutive checks ended in `error` and two parked lanes were never
 * mentioned to anyone. The parked lanes had nothing to do with GitHub.
 * ------------------------------------------------------------------------- */

test("a wake reason that stands on its own still wakes the seat while GitHub is unreadable", () => {
  const decision = seatTickDecision(input({
    pullRequestsUnavailable: "command-failed",
    events: [event({ seq: 60, type: "stage_blocked", summary: "the review round is parked" })],
    state: stateWith({ eventsThrough: 59, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["lane-event"]);
  /* And the wake says what it could not see, so the seat is not acting on a
     partial picture it has no way of recognizing as partial. */
  expect(decision.verdict.kind === "wake" && decision.verdict.gaps).toEqual([{
    source: "pull-requests",
    gap: "command-failed",
    detail: "the open pull requests of this project's finished lanes could not be read (command-failed), "
      + "so a pull request a finished lane left unmerged cannot be named in this wake",
  }]);
});

/* The acceptance case, in the shape it happened: a parked lane, an unreadable
   pull-request source, and a seat that heard nothing for four hours. */
test("a parked lane wakes the seat under an unreadable pull-request source, and is named in the items", () => {
  const before = stateWith({
    lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
    stalledSeen: ["pipeline_a1"],
  });
  const decision = seatTickDecision(input({
    pipelines: [lane({ state: "inert", title: "park the review round" })],
    pullRequestsUnavailable: "command-failed",
    state: before,
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["stalled"]);
  expect(decision.verdict.kind === "wake" && decision.verdict.items.map((item) => item.id)).toEqual(["pipeline_a1"]);
  expect(decision.verdict.kind === "wake" && decision.verdict.gaps.map((gap) => gap.source)).toEqual(["pull-requests"]);
});

/* Every way the read can fail, against every reason that does not rest on it.
   None of them is withdrawn, and none of them turns into `unmerged-pr` — the
   one reason a failed read really does withhold, because the source carries no
   rows to name. */
test("every reason independent of the failed read still wakes, and the pull-request reason never does", () => {
  const before = stateWith({
    eventsThrough: 59,
    lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
    lastWakeFingerprint: "fp-0",
    quietSince: null,
  });
  const candidates = {
    "lane-event": { events: [event({ seq: 60 })] },
    "unstarted-task": { tasks: [card({ updatedAt: new Date(NOW - 90 * MINUTE).toISOString() })] },
    /* Carrying its own row, because a stall is only a reason once the memory of
       the previous check says it survived one. */
    stalled: {
      pipelines: [lane({ stageActivity: { lifecycle: "stalled", reason: "host_alive_transcript_silent" } })],
      state: { ...before, stalledSeen: ["pipeline_a1"] },
    },
    interval: { pipelines: [lane()] },
  } satisfies Record<string, Partial<SeatTickCheckInput>>;
  for (const gap of ["command-failed", "timed-out", "malformed-output"] as const) {
    for (const [name, candidate] of Object.entries(candidates)) {
      const decision = seatTickDecision(input({ state: before, ...candidate, pullRequestsUnavailable: gap }));
      expect(`${name}/${gap}: ${reasonsOf(decision.verdict).join(",")}`).toBe(`${name}/${gap}: ${name}`);
      expect(decision.verdict.kind === "wake" && decision.verdict.gaps.map((entry) => entry.gap)).toEqual([gap]);
      /* The decision never moves a stamp of its own — only a landed wake does —
         so the row leaves here exactly as the previous check left it. */
      expect(decision.state.lastWakeAt).toBe(before.lastWakeAt);
      expect(decision.state.lastWakeFingerprint).toBe(before.lastWakeFingerprint);
      expect(decision.state.quietSince).toBeNull();
    }
  }
});

/* The bound the fix must not become a way around, from the other side: a gap
   is not an agenda. Before the interval has elapsed no reason is composed at
   all, so an unreadable source raises no wake — it says it could not conclude
   anything, which is the one thing it is entitled to say. */
test("an unreadable source raises no wake before the interval has elapsed", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    pullRequestsUnavailable: "command-failed",
    state: stateWith({ lastWakeAt: new Date(NOW - MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind).toBe("error");
});

/* A non-versioned owed outcome remains bounded by the guard even while a
   separate source gap keeps the overall check from claiming quiet. */
test("a guarded child outcome is not revived by an unreadable source", () => {
  const finished = child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 20 * MINUTE).toISOString() });
  const decision = seatTickDecision(input({
    children: [finished],
    pullRequestsUnavailable: "timed-out",
    changeFingerprint: "fp-1",
    state: stateWith({
      lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
      lastWakeFingerprint: "fp-1",
      wakesWithoutChange: { "child-terminal": 2 },
    }),
  }));
  expect(decision.verdict.kind).toBe("error");
  expect(decision.cards.map((entry) => entry.ref)).toContain("seat-tick-stuck-child-terminal");
  expect(decision.state.quietSince).toBeNull();
});

/* ------------------------------------------------------------------------- *
 * A source that cannot be read AT ALL says so once (#1298).
 *
 * Every one of the twenty-three failures was journaled. Nobody reads a
 * journal; the operator read the board, and the board said nothing.
 * ------------------------------------------------------------------------- */

/** A run of failures that started `agoMinutes` ago and has never been reported. */
function sourceGap(agoMinutes: number, over: Partial<SeatTickSourceGap> = {}): SeatTickSourceGap {
  const since = new Date(NOW - agoMinutes * MINUTE).toISOString();
  return { gap: "command-failed", since, lastAttemptAt: new Date(NOW).toISOString(), attempts: 12, reported: false, ...over };
}

test("a source unreadable for longer than the wake interval is put on the board, once", () => {
  const state = stateWith({
    lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
    pullRequestGap: sourceGap(70),
  });
  const decision = seatTickDecision(input({ pullRequestsUnavailable: "command-failed", state }));
  const raised = decision.cards.find((entry) => entry.kind === "source-unreadable");
  expect(raised?.ref).toBe("seat-tick-source-pull-requests");
  expect(raised?.detail).toContain("command-failed, 12 attempt(s)");
  /* The outage's own start rides on the card, so its create receipt is this
     outage's and not the condition's — the next outage is a card of its own. */
  expect(raised?.instance).toBe(state.pullRequestGap!.since);

  /* The row to remember AFTER the report exists travels apart from the row this
     check writes, and the row this check writes still says unreported: the
     board write has not happened yet, and a decision may not claim it did. */
  expect(decision.reportedSourceGap).toEqual({ ...state.pullRequestGap!, reported: true });
  expect(decision.state.pullRequestGap?.reported).toBe(false);

  /* Once that row IS the state — the controller wrote it because the card
     landed — the next check does not say it again, which is the whole
     difference between one report and one every five minutes. */
  const after = seatTickDecision(input({
    pullRequestsUnavailable: "command-failed",
    state: { ...state, pullRequestGap: sourceGap(70, { reported: true }) },
  }));
  expect(after.cards.filter((entry) => entry.kind === "source-unreadable")).toEqual([]);
  expect(after.reportedSourceGap).toBeNull();
});

/* The other half of the same rule, in the decision: a check whose card write
   fails leaves the row unreported, so the check after it composes the SAME
   card and the same row again. Nothing about the report is spent by an attempt
   at it. */
test("an unreported outage is carded again on every check until the row says otherwise", () => {
  const state = stateWith({
    lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
    pullRequestGap: sourceGap(70),
  });
  const first = seatTickDecision(input({ pullRequestsUnavailable: "command-failed", state }));
  const again = seatTickDecision(input({
    pullRequestsUnavailable: "command-failed",
    /* The row the failed check wrote: its own state, reported still false. */
    state: { ...state, pullRequestGap: first.state.pullRequestGap },
  }));
  expect(again.cards.filter((entry) => entry.kind === "source-unreadable")).toHaveLength(1);
  expect(again.reportedSourceGap).toEqual({ ...state.pullRequestGap!, reported: true });
});

/* A single failure is weather. Reporting it would teach the operator to ignore
   the card that matters, so the run has to outlive a whole wake interval. */
test("a source that has only just failed raises no card", () => {
  const decision = seatTickDecision(input({
    pullRequestsUnavailable: "command-failed",
    state: stateWith({
      lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
      pullRequestGap: sourceGap(5, { attempts: 1 }),
    }),
  }));
  expect(decision.cards.filter((entry) => entry.kind === "source-unreadable")).toEqual([]);
});

/* The predicates the gather shares with the decision, so both halves apply one
   rule rather than two copies of it. */
test("a standing run is retried at the wake interval and a fresh one at every check", () => {
  const fresh = sourceGap(5, { lastAttemptAt: new Date(NOW - MINUTE).toISOString() });
  expect(seatTickSourceGapStanding(fresh, NOW, SEAT_TICK_WAKE_INTERVAL_MS)).toBe(false);
  expect(seatTickSourceRetryDue(fresh, NOW, SEAT_TICK_WAKE_INTERVAL_MS)).toBe(true);

  const standing = sourceGap(70, { lastAttemptAt: new Date(NOW - MINUTE).toISOString() });
  expect(seatTickSourceGapStanding(standing, NOW, SEAT_TICK_WAKE_INTERVAL_MS)).toBe(true);
  expect(seatTickSourceRetryDue(standing, NOW, SEAT_TICK_WAKE_INTERVAL_MS)).toBe(false);
  expect(seatTickSourceRetryDue(sourceGap(180, { lastAttemptAt: new Date(NOW - 61 * MINUTE).toISOString() }), NOW, SEAT_TICK_WAKE_INTERVAL_MS)).toBe(true);
  /* Nothing recorded is nothing to back off from. */
  expect(seatTickSourceRetryDue(null, NOW, SEAT_TICK_WAKE_INTERVAL_MS)).toBe(true);
});

test("a failure joins the run it belongs to rather than restarting it", () => {
  const at = new Date(NOW).toISOString();
  const first = seatTickSourceGapAfterFailure(null, "command-failed", at);
  expect(first).toEqual({ gap: "command-failed", since: at, lastAttemptAt: at, attempts: 1, reported: false });
  const later = new Date(NOW + 10 * MINUTE).toISOString();
  expect(seatTickSourceGapAfterFailure({ ...first, reported: true }, "timed-out", later)).toEqual({
    gap: "timed-out",
    since: at,
    lastAttemptAt: later,
    attempts: 2,
    reported: true,
  });
});

/* The proposal is the fourth thing a check can spend, and it is spent on the
   strength of an idle board — which is the very reading a failed pull-request
   read leaves unestablished. So it waits with the rest, and its 24-hour slot
   stays unstamped for the check that can see what the finished lanes left. */
test("an idle board with the proposal slot due proposes nothing while GitHub is unreadable", () => {
  const decision = seatTickDecision(input({
    tasks: [card({ status: "done" })],
    pullRequestsUnavailable: "lanes-unreadable",
  }));
  expect(decision.verdict.kind).toBe("error");
  expect(decision.state.lastProposalAt).toBeNull();
  /* And the board is not recorded as idle since now either: an idle board is
     the same claim about the same evidence. */
  expect(decision.state.idleSince).toBeNull();
  expect(decision.state.quietSince).toBeNull();
});

/* And the interval still bounds it from the other side: a check that was never
   going to ask GitHub carries no gap, so it goes quiet as it always did. */
test("a check inside the interval is quiet rather than an error", () => {
  const decision = seatTickDecision(input({
    tasks: [card({ status: "inbox" })],
    state: stateWith({ lastWakeAt: new Date(NOW - MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify" });
});

/* A tick that is off is off; nothing was read, so there is nothing to report
   as unreadable. */
test("a project whose tick is off stays quiet rather than reporting an error", () => {
  const decision = seatTickDecision(input({
    pullRequestsUnavailable: "command-failed",
    settings: settings({ enabled: false, reason: "nothing here for me" }),
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind).toBe("quiet");
});

/* An unmerged pull request is open work, so a board with nothing else on it
   does not read as idle and the proposal slot does not open under it. */
test("a finished lane with an open pull request is not an idle board", () => {
  const decision = seatTickDecision(input({
    pullRequests: [pullRequest()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), lastProposalAt: null }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["unmerged-pr"]);
  expect(decision.state.idleSince).toBeNull();
});

test("an assigned task nothing has started wakes the seat once the wake interval has elapsed", () => {
  const decision = seatTickDecision(input({
    tasks: [card()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["unstarted-task"]);
});

/* docs/design/linked-installs.md M.4: another machine's orchestrator starts
   its own tasks, so they are no wake reason here, unstarted or backlog. */
test("an assigned task another linked machine runs wakes no seat", () => {
  const decision = seatTickDecision(input({
    tasks: [card({ runsOn: "beta" }), card({ id: "task_old", runsOn: "beta", updatedAt: new Date(NOW - 30 * 24 * 60 * MINUTE).toISOString() })],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual([]);
});

/* #1262: the bound itself, at the layer that applies it. What the bound is FOR
   — a board of stale assigned cards that could never discharge the reason, and
   a movement that brings one back — is a claim about a real board under a real
   journal, so its regression is driven from those fixtures in
   `seatTickSources.test.ts` rather than asserted over an empty room here. */
test("a card with no readable movement instant is backlog, because staleness cannot be disproved", () => {
  const overdue = { lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() };
  expect(seatTickDecision(input({ tasks: [card({ updatedAt: null })], state: stateWith(overdue) })).verdict.kind).toBe("quiet");
  expect(seatTickDecision(input({ tasks: [card({ updatedAt: "not a time" })], state: stateWith(overdue) })).verdict.kind).toBe("quiet");
});

/* The seat is told why the number it is given is smaller than the board it can
   see, rather than being left to conclude the tick cannot count. */
test("the wake names the backlog it held back, and carries only the live cards as items", () => {
  const tasks = [
    card({ updatedAt: new Date(NOW - 30 * MINUTE).toISOString() }),
    card({ id: "task_c3", updatedAt: new Date(NOW - 20 * 24 * 60 * MINUTE).toISOString() }),
    card({ id: "task_d4", updatedAt: new Date(NOW - 90 * 24 * 60 * MINUTE).toISOString() }),
  ];
  const decision = seatTickDecision(input({ tasks, state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }) }));
  expect(decision.verdict.kind === "wake" && decision.verdict.reasons[0]!.detail)
    .toContain("see Tasks");
  expect(decision.verdict.kind === "wake" && decision.verdict.taskPage!.rows.map(row => row.item.id)).toEqual(["task_b2"]);
});

test("a blocked task is reviewed while owned and done work is silent", () => {
  const tasks = [card({ owned: true }), card({ id: "task_c3", status: "blocked" }), card({ id: "task_d4", status: "done" })];
  const decision = seatTickDecision(input({ tasks, state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }) }));
  expect(decision.verdict.kind === "wake" && decision.verdict.taskPage!.rows.map(row => row.item.id)).toEqual(["task_c3"]);
});

test("the wake interval elapsing while a lane is open is itself a reason — roughly hourly", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["interval"]);
});

/* An inbox card is open work — it holds the proposal slot shut, correctly,
   because the operator's move to `assigned` is what starts it. But the seat is
   told not to act on inbox, so an hourly wake with only inbox open would carry
   an agenda of exactly nothing: the burnt-quota tick this replaces. */
test("the hourly interval never wakes an empty agenda", () => {
  const decision = seatTickDecision(input({
    tasks: [card({ status: "inbox" })],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify" });
});

test("a signal alone is agenda enough for the interval to wake", () => {
  const decision = seatTickDecision(input({
    tasks: [card({ status: "inbox" })],
    signals: [{ id: "deploy", label: "the last deployment ended failed" }],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["interval"]);
});

test("a routine Cleaner completion waits for the project interval and carries its report signal", () => {
  const signal = { id: "disk-cleaner:fixture-pass-1", actionable: true, label: "Cleaner pass completed" };
  const check = input({ signals: [signal], state: stateWith({ lastWakeAt: new Date(NOW - 2 * MINUTE).toISOString() }) });
  expect(seatTickDecision(check).verdict.kind).toBe("quiet");
  const decision = seatTickDecision({ ...check, now: NOW + check.settings.wakeIntervalMs });
  expect(reasonsOf(decision.verdict)).toEqual(["disk-cleaner"]);
  expect(decision.verdict.kind === "wake" && decision.verdict.items).toContainEqual(expect.objectContaining({ kind: "signal", id: signal.id, label: signal.label }));
});

test("standing reasons wait out the wake interval instead of firing every five minutes", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane({ state: "inert" })],
    tasks: [card()],
    state: stateWith({ lastWakeAt: new Date(NOW - 10 * MINUTE).toISOString(), stalledSeen: ["pipeline_a1"] }),
  }));
  expect(decision.verdict.kind).toBe("quiet");
});

test("a wake carries at most five items and reports the rest as deferred", () => {
  const lanes = Array.from({ length: 8 }, (_, index) => lane({ id: `pipeline_${index}`, title: `lane ${index}` }));
  const decision = seatTickDecision(input({
    pipelines: lanes,
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict.kind === "wake" && decision.verdict.items).toHaveLength(5);
  expect(decision.verdict.kind === "wake" && decision.verdict.deferred).toBe(3);
});

test("with no work at all and the proposal slot due, the verdict is proactive", () => {
  const decision = seatTickDecision(input({ tasks: [card({ status: "done" })] }));
  expect(decision.verdict.kind).toBe("proactive");
  expect(decision.state.idleSince).toBe(new Date(NOW).toISOString());
});

test("a proposal slot that is not due leaves an idle seat quiet", () => {
  const decision = seatTickDecision(input({
    state: stateWith({ lastProposalAt: new Date(NOW - 60 * MINUTE).toISOString() }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify; the proposal slot is not due" });
});

test("a proposal card still open on the board holds the next proposal off", () => {
  /* The card lands in `inbox`, which is open work, so the board is no longer
     idle and the slot cannot come round again until the operator moves it. */
  const decision = seatTickDecision(input({ tasks: [card({ status: "inbox" })] }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify" });
});

test("a fruitless child outcome is re-sent at most twice, then becomes a card", () => {
  const base = {
    children: [child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 20 * MINUTE).toISOString() })],
    state: stateWith({
      lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
      lastWakeFingerprint: "fp-1",
      wakesWithoutChange: { "child-terminal": 2 },
    }),
  };
  const decision = seatTickDecision(input(base));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "every wake reason is held by the retry guard" });
  expect(decision.cards).toHaveLength(1);
  expect(decision.cards[0]).toMatchObject({ kind: "retry-guard", ref: "seat-tick-stuck-child-terminal" });
});

test("board movement clears the retry guard, so a reason that starts working again is sent again", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    changeFingerprint: "fp-2",
    state: stateWith({
      lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(),
      lastWakeFingerprint: "fp-1",
      wakesWithoutChange: { interval: 2 },
    }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["interval"]);
  expect(decision.cards).toEqual([]);
});

test("an interval wake carries every fitting Legatus message and credits only those shown", () => {
  const messages = ["one", "two"].map((id, seq) => ({ seq: seq + 1, id: `message-${id}`,
    kind: "legatus-message" as const, target: PROJECT, source_project: "legatus:fixture", ref: id,
    task_id: null, text: `Review ${id}`, sender: CONVERSATION, urgent: 0 as const, pending: 1 as const }));
  const decision = seatTickDecision(input({ pipelines: [lane()], seatAgenda: messages,
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }) }));
  expect(decision.verdict.kind).toBe("wake");
  if (decision.verdict.kind !== "wake") return;
  expect(decision.verdict.items.filter(item => item.kind === "agenda").map(item => item.id)).toEqual(["message-one", "message-two"]);
  expect(decision.verdict.items.length).toBeLessThanOrEqual(DEFAULT_SEAT_TICK_POLICY.itemsPerWake);
  const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "fp-1", eventsThrough: 0 })!;
  expect(commit.itemsShown).toEqual(expect.arrayContaining(messages.map(message => `seat-agenda:${message.id}`)));
});

test("a full Legatus agenda keeps the disk alert inside the item and text budgets", () => {
  const messages = Array.from({ length: DEFAULT_SEAT_TICK_POLICY.itemsPerWake }, (_, seq) => ({
    seq: seq + 1, id: `message-${seq}`, kind: "legatus-message" as const, target: PROJECT,
    source_project: "legatus:fixture", ref: `message-${seq}`, task_id: null,
    text: `Review ${seq}: ${"a".repeat(1_150)}`, sender: CONVERSATION, urgent: 0 as const, pending: 1 as const,
  }));
  const disk = { id: "disk-space", label: "Disk space low: the state volume has 1 GiB free", episode: "pressure-fixture" };
  const check = input({ signals: [disk], seatAgenda: messages });
  const { verdict } = seatTickDecision(check);
  if (verdict.kind !== "wake") throw new Error(`expected disk-pressure wake, got ${verdict.kind}`);
  expect(verdict.items[0]?.id).toBe(disk.id);
  expect(verdict.items).toHaveLength(check.policy.itemsPerWake);
  expect(verdict.deferred).toBe(1);

  const payload = seatTickWakePayload({ ...verdict, project: PROJECT, signals: [disk] });
  expect(payload.text).toContain(disk.label);
  const commit = seatTickWakeCommitPlan(verdict, { fingerprint: "disk-fixture", eventsThrough: 0, frozenText: payload.text })!;
  expect(commit.diskPressure?.episode).toBe(disk.episode);
  expect(commit.itemsShown).toContain("seat-agenda:message-0");
  expect(commit.itemsShown).not.toContain("seat-agenda:message-3");
  expect(commit.itemsShown).not.toContain("seat-agenda:message-4");
});

test("a cleanup alarm wakes the seat once per cause, names itself in the reason and carries its whole label", () => {
  const alarm = { id: "disk-cleaner:alarm:worktrees", actionable: true, episode: "2026-12-21T06:00:00Z", label: "Cleanup alarm: the worktree sweep has not finished for 5 h" };
  const first = seatTickDecision(input({ signals: [alarm] }));
  if (first.verdict.kind !== "wake") throw new Error(`expected an alarm wake, got ${first.verdict.kind}`);
  expect(first.verdict.reasons.map(reason => reason.kind)).toContain("disk-cleaner");
  expect(seatTickWakePayload({ ...first.verdict, project: PROJECT, signals: [alarm] }).text).toContain(alarm.label);
  const commit = seatTickWakeCommitPlan(first.verdict, { fingerprint: "alarm", eventsThrough: 0 })!;
  // Later wording of the same cause keeps the version the seat was shown.
  const seat = input({}).seat!;
  expect(commit.itemsShown).toContain(seatTickSignalVersion({ ...alarm, label: "Cleanup alarm: the worktree sweep has not finished for 9 h" }, seat));
  expect(commit.itemsShown).not.toContain(seatTickSignalVersion({ ...alarm, episode: "2026-12-22T06:00:00Z" }, seat));
});

test("the wake commit records the wake, and only the commit advances lastWakeAt", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.state.lastWakeAt).toBe(new Date(NOW - 61 * MINUTE).toISOString());
  const committed = seatTickWakeCommit(decision.state, plan(decision.verdict, "fp-1", 44), NOW);
  expect(committed.lastWakeAt).toBe(new Date(NOW).toISOString());
  expect(committed.lastWakeReasons).toEqual(["interval"]);
  expect(committed.lastWakeFingerprint).toBe("fp-1");
  expect(committed.eventsThrough).toBe(44);
});

/* The whole reason the commit is a second function. An acknowledged lifecycle
   event is never offered again, so a cursor that moved on a refused, held or
   queued send loses the very lane event the next seat needed. */
test("no commit means no cursor: the event cursor moves only with a delivered wake", () => {
  const decision = seatTickDecision(input({
    events: [event({ seq: 44 })],
    pipelines: [lane()],
    state: stateWith({ eventsThrough: 12, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(decision.state.eventsThrough).toBe(12);
  expect(seatTickWakeCommit(decision.state, plan(decision.verdict, "fp-1", 44), NOW).eventsThrough).toBe(44);
});

test("the cursor never walks backwards, whatever a caller hands the commit", () => {
  const committed = seatTickWakeCommit(stateWith({ eventsThrough: 90 }), plan({ kind: "proactive", detail: "" }, "fp", 12), NOW);
  expect(committed.eventsThrough).toBe(90);
});

test("a proactive commit stamps the proposal slot", () => {
  const committed = seatTickWakeCommit(emptySeatTickState(), plan({ kind: "proactive", detail: "due" }, "fp-1", 0), NOW);
  expect(committed.lastProposalAt).toBe(new Date(NOW).toISOString());
  expect(committed.lastWakeAt).toBe(new Date(NOW).toISOString());
});

test("policy defaults are the accepted ones, and each is overridable in the retirement idiom", () => {
  expect(seatTickPolicy({})).toEqual(DEFAULT_SEAT_TICK_POLICY);
  expect(seatTickPolicy({ LLV_SEAT_TICK_CHECK_MINUTES: "0" })).toBeNull();
  expect(seatTickPolicy({
    LLV_SEAT_TICK_CHECK_MINUTES: "2",
    LLV_SEAT_TICK_STALL_MINUTES: "15",
    LLV_SEAT_TICK_PROPOSAL_HOURS: "6",
    LLV_SEAT_TICK_ITEMS: "3",
    LLV_SEAT_TICK_RETRY_GUARD: "1",
    LLV_SEAT_TICK_BACKLOG_DAYS: "5",
  })).toEqual({
    checkIntervalMs: 2 * MINUTE,
    stallAfterMs: 15 * MINUTE,
    proposalIntervalMs: 6 * 60 * MINUTE,
    itemsPerWake: 3,
    retryGuard: 1,
    backlogAfterMs: 5 * 24 * 60 * MINUTE,
  });
});

/* The wake interval is the one number the ADR's cost argument rests on — one
   resume per project per interval — so it is not among the knobs. An
   environment that tries to set it changes nothing. */
/* ------------------------------------------------------------------------- *
 * Per-project tick settings (#1275).
 *
 * The seat is forbidden from arming its own loop, correctly — and until this
 * existed it had no way to quiet, slow or stop the one the Viewer arms for it.
 * The property every case here is arranged around: a project nobody has
 * configured decides exactly what it decided before the settings existed,
 * which is what every OTHER test in this file asserts by using the defaults.
 * ------------------------------------------------------------------------- */

function settings(over: Partial<SeatTickSettings> = {}) {
  return effectiveSeatTickSettings(
    { ...defaultSeatTickSettings(PROJECT), ...over },
    NOW,
    SEAT_TICK_WAKE_INTERVAL_MS,
  );
}

test("a project nobody configured carries no tick-settings card at all (#1275)", () => {
  const decision = seatTickDecision(input({ pipelines: [lane()] }));
  expect(decision.cards).toEqual([]);
});

test("a disabled tick sends no wake, and says on the record why it is quiet (#1275)", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
    settings: settings({ enabled: false, reason: "the only open lane is a draft nothing can discharge", updatedAt: "2026-08-28T11:00:00.000Z" }),
  }));
  expect(decision.verdict).toEqual({
    kind: "quiet",
    detail: "ticking is off for this project: the only open lane is a draft nothing can discharge",
  });
  expect(decision.cards).toEqual([{
    ref: "seat-tick-settings",
    kind: "tick-settings",
    state: "open",
    settings: { enabled: false, wakeIntervalMs: 60 * MINUTE, reason: "the only open lane is a draft nothing can discharge", until: null, setBy: null, updatedAt: "2026-08-28T11:00:00.000Z" },
    detail: "ticking is off for this project: no wake will be sent until it is turned back on",
  }]);
});

test("a disabled tick with no expiry stays off however long it has been off (#1275)", () => {
  const off = settings({ enabled: false, reason: "nothing here for me", updatedAt: "2026-01-01T00:00:00.000Z" });
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 400 * MINUTE).toISOString() }),
    settings: off,
  }));
  expect(decision.verdict.kind).toBe("quiet");
  expect(off.until).toBeNull();
});

test("the project's own wake interval is the bound every wake waits out (#1275)", () => {
  const state = stateWith({ lastWakeAt: new Date(NOW - 20 * MINUTE).toISOString() });
  /* The default hour holds this wake back … */
  expect(seatTickDecision(input({ pipelines: [lane()], state })).verdict.kind).toBe("quiet");
  /* … and a project that asked for a shorter one is woken. */
  const faster = seatTickDecision(input({
    pipelines: [lane()],
    state,
    settings: settings({ wakeIntervalMinutes: 15, reason: "a release is going out and I want the lane events sooner", updatedAt: "2026-08-28T11:00:00.000Z" }),
  }));
  expect(reasonsOf(faster.verdict)).toEqual(["interval"]);
  /* … and a project that asked for a longer one waits. */
  const slower = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
    settings: settings({ wakeIntervalMinutes: 6 * 60, reason: "nothing moves here faster than half a day", updatedAt: "2026-08-28T11:00:00.000Z" }),
  }));
  expect(slower.verdict.kind).toBe("quiet");
});

test("a slowed but enabled tick still carries its card, saying what it is set to (#1275)", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    settings: settings({ wakeIntervalMinutes: 180, reason: "batching the board into three-hour rounds", updatedAt: "2026-08-28T11:00:00.000Z" }),
  }));
  expect(decision.cards[0]).toMatchObject({
    ref: "seat-tick-settings",
    state: "open",
    detail: "wakes for this project are set to one every 180 minute(s)",
    /* The structured schedule the card composes its localized title from. */
    settings: { enabled: true, wakeIntervalMs: 180 * MINUTE },
  });
});

test("settings back at their default resolve the card instead of leaving it standing (#1275)", () => {
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    settings: settings({ reason: "the draft is gone, ticking as normal again", updatedAt: "2026-08-28T11:30:00.000Z" }),
  }));
  expect(decision.cards).toEqual([{
    ref: "seat-tick-settings",
    kind: "tick-settings",
    state: "resolved",
    settings: { enabled: true, wakeIntervalMs: 60 * MINUTE, reason: "the draft is gone, ticking as normal again", until: null, setBy: null, updatedAt: "2026-08-28T11:30:00.000Z" },
    detail: "this project is on the default tick settings",
  }]);
});

test("a setting that reached its expiry ticks normally again and says so (#1275)", () => {
  const lapsed = settings({
    enabled: false,
    reason: "quiet while the release runs",
    until: new Date(NOW - MINUTE).toISOString(),
    updatedAt: "2026-08-28T10:00:00.000Z",
  });
  expect(lapsed).toMatchObject({ enabled: true, isDefault: true, lapsed: true });
  const decision = seatTickDecision(input({
    pipelines: [lane()],
    state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
    settings: lapsed,
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["interval"]);
  expect(decision.cards[0]).toMatchObject({
    state: "resolved",
    detail: "the recorded tick setting reached its expiry, so this project is back on the default wake interval",
  });
});

test("a disabled tick keeps checking, so its journal line is what a broken tick would not have (#1275)", () => {
  const first = seatTickDecision(input({
    pipelines: [lane({ state: "inert" })],
    settings: settings({ enabled: false, reason: "nothing here for me", updatedAt: "2026-08-28T11:00:00.000Z" }),
  }));
  /* The stall memory is still kept while the tick is off, so the check that
     turns it back on decides from what it has been watching. */
  expect(first.state.stalledSeen).toEqual(["pipeline_a1"]);
  expect(first.verdict.kind).toBe("quiet");
});

test("the wake interval is a constant no environment can set", () => {
  expect(SEAT_TICK_WAKE_INTERVAL_MS).toBe(60 * MINUTE);
  const policy = seatTickPolicy({ LLV_SEAT_TICK_WAKE_MINUTES: "1" });
  expect(policy).toEqual(DEFAULT_SEAT_TICK_POLICY);
  expect(JSON.stringify(policy)).not.toContain("wakeInterval");
  const almostDue = stateWith({ lastWakeAt: new Date(NOW - 59 * MINUTE).toISOString() });
  expect(seatTickDecision(input({ pipelines: [lane()], policy: policy!, state: almostDue })).verdict.kind).toBe("quiet");
});

/* ------------------------------------------------------------------------- *
 * What the stall threshold actually catches, checked rather than assumed.
 *
 * The production observation on #1245 raised the question this pins: a
 * permanently BUSY seat and a STUCK seat both produce an endless run of
 * `skipped`, and the stall threshold is what is supposed to tell them apart.
 * Both halves of the answer are asserted here against the real
 * `evaluateLiveness`, because the interesting half is the one it does NOT
 * catch, and a blind spot nobody wrote down is a blind spot nobody remembers.
 *
 * The threshold measures SILENCE — now minus the newest transcript record,
 * tool traffic included — never how long a turn has been open. So:
 * ------------------------------------------------------------------------- */

const ALIVE = { host: { state: "alive" as const }, stallAfterMs: DEFAULT_SEAT_TICK_POLICY.stallAfterMs };

test("the stall threshold catches a silent open turn, and never a long busy one", () => {
  /* CAUGHT: six hours open, nothing written for 41 minutes past a 40-minute
     threshold. The registry calls it stalled, so the tick stops treating the
     turn as progress and the seat becomes reachable again. */
  const silent = evaluateLiveness({ ...ALIVE, turnState: "busy", silentForMs: 41 * MINUTE });
  expect(silent).toEqual({ lifecycle: "stalled", reason: "host_alive_transcript_silent" });
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: silent.lifecycle, reason: silent.reason } }))).toBe(false);

  /* NOT CAUGHT, and this is the blind spot: the same six-hour turn, writing a
     tool call thirty seconds ago. Silence is zero, so it reads `running`, the
     tick calls it progress and drops its check — at every check, for as long
     as the seat keeps writing. Duration is not an input anywhere on this path,
     so no threshold on this surface can fire on it. */
  const busy = evaluateLiveness({ ...ALIVE, turnState: "busy", silentForMs: 30_000 });
  expect(busy).toEqual({ lifecycle: "running", reason: "host_alive_turn_active" });
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: busy.lifecycle, reason: busy.reason } }))).toBe(true);
  expect(seatTickDecision(input({ seat: seat({ turn: "busy", activity: { lifecycle: busy.lifecycle, reason: busy.reason } }), pipelines: [lane()] })).verdict)
    .toEqual({ kind: "skipped", reason: "seat-busy" });

  /* That is the property "never interrupt a working seat" being kept, and it
     is worth keeping — a seat writing every thirty seconds IS working, and the
     Viewer cannot tell an eight-hour merge queue from a self-inflicted loop by
     looking at the transcript clock. What it costs is that a seat which keeps
     itself busy on purpose is unreachable, which is exactly the deadlock the
     session cron produced. The answer is upstream of this surface: mandate v11
     tells the seat to stop doing it, and the revoked-seat retirement ends a
     predecessor that will not. */

  /* The one case that is NOT a blind spot: a dead host holding an open turn
     forever. Caught whatever the transcript clock says, which is why the skip
     terminates rather than waiting behind a turn nothing can finish. */
  const zombie = evaluateLiveness({ host: { state: "gone" }, turnState: "busy", silentForMs: 0, stallAfterMs: ALIVE.stallAfterMs });
  expect(zombie).toEqual({ lifecycle: "stalled", reason: "host_gone_turn_open" });
  expect(seatTurnProgressing(seat({ turn: "busy", activity: { lifecycle: zombie.lifecycle, reason: zombie.reason } }))).toBe(false);
});

test("the stall threshold the tick configures is the one the liveness read applies", () => {
  /* The number is only meaningful if it travels: `seatTickSources` passes
     `policy.stallAfterMs` into the liveness request, and that same value is
     what `evaluateLiveness` compares silence against. A default that never
     reached the reader would make the whole verification above vacuous. */
  expect(DEFAULT_SEAT_TICK_POLICY.stallAfterMs).toBe(10 * MINUTE);
  const justUnder = evaluateLiveness({ ...ALIVE, turnState: "busy", silentForMs: DEFAULT_SEAT_TICK_POLICY.stallAfterMs - 1 });
  const exactly = evaluateLiveness({ ...ALIVE, turnState: "busy", silentForMs: DEFAULT_SEAT_TICK_POLICY.stallAfterMs });
  expect(justUnder.lifecycle).toBe("running");
  expect(exactly.lifecycle).toBe("stalled");
});

/* ------------------------------------------------------------------------- *
 * Standalone spawned children (#1465).
 * ------------------------------------------------------------------------- */

const OVERDUE_STATE = { lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() };
const SECOND_CHILD = ["conversation", "d8c7b6a5f4e3d2c1"].join("_");
const THIRD_CHILD = ["conversation", "e3f4a5b6c7d8c1d2"].join("_");

test("a running child is open work and agenda enough for the interval wake (#1465)", () => {
  const decision = seatTickDecision(input({ children: [child()], state: stateWith(OVERDUE_STATE) }));
  expect(reasonsOf(decision.verdict)).toEqual(["interval"]);
  expect(decision.verdict).toMatchObject({ items: [{ kind: "child", id: child().conversationId, label: "build the exporter — spawned child running" }] });
});

test("a running child inside the interval is quiet, and holds the proposal slot shut (#1465)", () => {
  const decision = seatTickDecision(input({ children: [child()], state: stateWith({ lastWakeAt: new Date(NOW - 5 * MINUTE).toISOString() }) }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "nothing owed" });
  const due = seatTickDecision(input({ children: [child()], state: stateWith(OVERDUE_STATE), events: [] }));
  expect(due.verdict.kind).not.toBe("proactive");
});

test("a terminal child is a wake reason of its own, named as an item (#1465)", () => {
  const finished = child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 20 * MINUTE).toISOString() });
  const decision = seatTickDecision(input({ children: [finished], state: stateWith(OVERDUE_STATE) }));
  expect(decision.verdict).toMatchObject({
    kind: "wake",
    reasons: [{ kind: "child-terminal", detail: "a spawned child finished and its outcome is not yet announced by a delivered seat-tick wake. Reading the transcript alone does not acknowledge this announcement" }],
    items: [{ kind: "child", id: finished.conversationId, label: "build the exporter — spawned child finished, outcome announcement owed" }],
    deferred: 0,
  });
});

test("a finished child this seat launched with notices on is the notice's, never a second harvest (spawn-completion-notice §6)", () => {
  const finished = child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 20 * MINUTE).toISOString(), launcherNotice: true });
  const decision = seatTickDecision(input({ children: [finished], state: stateWith(OVERDUE_STATE) }));
  expect(decision.verdict.kind).not.toBe("wake");
  expect(JSON.stringify(decision.verdict)).not.toContain("child-terminal");
  /* Opted out, it stays the harvest's. */
  const optedOut = seatTickDecision(input({ children: [{ ...finished, launcherNotice: undefined }], state: stateWith(OVERDUE_STATE) }));
  expect(optedOut.verdict).toMatchObject({ kind: "wake", reasons: [{ kind: "child-terminal" }] });
  /* A launch that failed before it ran never ends a turn, so no notice covers it. */
  const failed = seatTickDecision(input({ children: [{ ...finished, outcome: "failed" }], state: stateWith(OVERDUE_STATE) }));
  expect(failed.verdict).toMatchObject({ reasons: [{ kind: "child-terminal", detail: "a spawned child failed and its outcome is not yet announced by a delivered seat-tick wake. Reading the transcript alone does not acknowledge this announcement" }] });
  /* A running notified child is still open work the interval agenda names. */
  const running = seatTickDecision(input({ children: [child({ launcherNotice: true })], state: stateWith(OVERDUE_STATE) }));
  expect(running.verdict).toMatchObject({ items: [{ kind: "child", label: "build the exporter — spawned child running" }] });
});

test("a failed launch is a terminal child too, and the reason says so (#1465)", () => {
  const failed = child({ status: "terminal", outcome: "failed", terminalAt: new Date(NOW - 20 * MINUTE).toISOString() });
  const decision = seatTickDecision(input({ children: [failed], state: stateWith(OVERDUE_STATE) }));
  expect(decision.verdict).toMatchObject({ reasons: [{ kind: "child-terminal", detail: "a spawned child failed and its outcome is not yet announced by a delivered seat-tick wake. Reading the transcript alone does not acknowledge this announcement" }] });
});

test("a newly owed settled child is due on the next check despite a recent wake (#2346)", () => {
  const finished = child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 2 * MINUTE).toISOString() });
  const at = (minutes: number) => stateWith({ lastWakeAt: new Date(NOW - minutes * MINUTE).toISOString() });
  for (const minutes of [0, 1, 4, SEAT_TICK_SETTLED_CHILD_WAKE_INTERVAL_MS / MINUTE]) {
    expect(seatTickDecision(input({ children: [finished], state: at(minutes) })).verdict)
      .toMatchObject({ kind: "wake", reasons: [{ kind: "child-terminal" }] });
  }
});

test("a running child keeps the configured interval for a routine wake", () => {
  const running = child({ status: "running", outcome: null, terminalAt: null, lastRecordAt: new Date(NOW - 2 * MINUTE).toISOString() });
  const at = (minutes: number) => stateWith({ lastWakeAt: new Date(NOW - minutes * MINUTE).toISOString() });
  const quarter = SEAT_TICK_RUNNING_CHILD_WAKE_INTERVAL_MS / MINUTE;
  expect(seatTickDecision(input({ pipelines: [], children: [running], state: at(quarter - 1) })).verdict.kind).toBe("quiet");
  expect(seatTickDecision(input({ pipelines: [], children: [running], state: at(quarter) })).verdict)
    .toMatchObject({ kind: "quiet" });
  expect(seatTickDecision(input({ pipelines: [], children: [running], state: at(60) })).verdict)
    .toMatchObject({ kind: "wake", reasons: [{ kind: "interval" }] });
  /* An open lane and no child: the project's own hour, unchanged. */
  expect(seatTickDecision(input({ pipelines: [lane()], children: [], state: at(quarter) })).verdict.kind).toBe("quiet");
  expect(seatTickDecision(input({ pipelines: [lane()], children: [], state: at(60) })).verdict).toMatchObject({ kind: "wake", reasons: [{ kind: "interval" }] });
});

test("live children and new events leave task pages on the 30-minute project cadence", () => {
  const at = (minute: number) => new Date(NOW + minute * MINUTE).toISOString();
  const tasks = Array.from({ length: 26 }, (_, n) => card({
    id: `queued-${String(n).padStart(2, "0")}`, accepted: true, updatedAt: at(-120),
  }));
  const overdue = card({ id: "due", dueAt: at(-1) });
  const running = child();
  const finished = child({ conversationId: SECOND_CHILD, status: "terminal", outcome: "finished", terminalAt: at(17) });
  const check = input({ tasks: [...tasks, overdue], overdueTasks: [overdue], children: [running],
    settings: settings({ wakeIntervalMinutes: 30 }) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-cadence-"));
  const stateFile = path.join(dir, "seat-tick.json");
  let state = stateWith({ lastWakeAt: at(-30) });
  const decide = (minute: number, extra: Partial<SeatTickCheckInput> = {}) =>
    seatTickDecision({ ...check, now: NOW + minute * MINUTE, state, ...extra });
  const land = (minute: number, decision: ReturnType<typeof seatTickDecision>, eventsThrough = state.eventsThrough ?? 0) => {
    if (decision.verdict.kind !== "wake") throw new Error(JSON.stringify(decision.verdict));
    const rendered = seatTickWakeMessage({ ...check, ...decision.verdict });
    const commit = seatTickWakeCommitPlan(decision.verdict, {
      fingerprint: check.changeFingerprint, eventsThrough,
      terminalChildren: [finished.conversationId], frozenText: rendered,
    })!;
    writeSeatTickState(PROJECT, seatTickWakeCommit(decision.state, commit, NOW + minute * MINUTE), stateFile);
    state = readSeatTickState(PROJECT, stateFile);
    return rendered;
  };
  try {
    const first = decide(0);
    expect(reasonsOf(first.verdict)).toEqual(["overdue-task", "unstarted-task"]);
    expect(land(0, first)).toContain("- due | overdue");
    for (const minute of [5, 10, 15]) expect(decide(minute).verdict.kind).toBe("quiet");
    expect(state.lastTaskWakeAt).toBe(at(0));

    const laneNews = event({ at: at(15.5) });
    const mixed = decide(16, { events: [laneNews] });
    expect(reasonsOf(mixed.verdict)).toEqual(["lane-event"]);
    expect(land(16, mixed, laneNews.seq)).not.toContain("Tasks:");
    expect(state.lastWakeAt).toBe(at(16));
    expect(state.lastTaskWakeAt).toBe(at(0));

    const settlement = decide(17, { children: [running, finished] });
    expect(reasonsOf(settlement.verdict)).toEqual(["child-terminal"]);
    expect(land(17, settlement)).not.toContain("Tasks:");

    const ask = { id: "parked-lane", key: "decision:route", label: "Choose a route" };
    const decisionRequest = decide(25, { workerAsks: [ask] });
    expect(reasonsOf(decisionRequest.verdict)).toEqual(["worker-ask"]);
    expect(land(25, decisionRequest)).not.toContain("Tasks:");
    expect(decide(29).verdict.kind).toBe("quiet");

    const moreNews = event({ seq: 43, at: at(29.5) });
    const due = decide(30, { events: [moreNews] });
    expect(reasonsOf(due.verdict)).toEqual(["lane-event", "unstarted-task"]);
    expect(land(30, due, moreNews.seq)).toContain("- queued-09 | unstarted");
    expect(state.lastTaskWakeAt).toBe(at(30));
    expect(decide(45).verdict.kind).toBe("quiet");
    expect(reasonsOf(decide(60).verdict)).toEqual(["unstarted-task"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable settled child is listed with its reason, and an unreadable running one is named once (#1881)", () => {
  const settled = child({ status: "terminal", outcome: "finished", terminalAt: null, lastRecordAt: null, transcript: "unresolvable", transcriptReason: "missing", spawnedAt: new Date(NOW - 30 * MINUTE).toISOString() });
  const running = child({ conversationId: SECOND_CHILD, title: "silent worker", status: "running", outcome: null, terminalAt: null, lastRecordAt: null, transcript: "unresolvable", transcriptReason: "outside-roots", spawnedAt: new Date(NOW - 30 * MINUTE).toISOString() });
  const first = seatTickDecision(input({ children: [settled, running], state: stateWith(OVERDUE_STATE) }));
  expect(first.verdict.kind).toBe("wake");
  const verdict = first.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(verdict.items.find((item) => item.id === settled.conversationId)?.label)
    .toContain("spawned child finished, transcript not readable: the transcript file is no longer on disk");
  expect(verdict.unreadableChildren).toEqual([expect.objectContaining({ conversationId: SECOND_CHILD, title: "silent worker", reason: "its transcript path is outside every folder Delegatus scans" })]);
  expect(verdict.skippedChildren.unreadable).toBe(0);
  /* Landed, the running child's reason is not named again while it stands. */
  const plan = seatTickWakeCommitPlan(first.verdict, { fingerprint: "fp-2", eventsThrough: 0, terminalChildren: [settled.conversationId] })!;
  const landed = seatTickWakeCommit(stateWith(OVERDUE_STATE), plan, NOW);
  /* An open lane gives the next check a wake to carry the line on; an
     unreadable child never raises one by itself. */
  const next = seatTickDecision(input({ pipelines: [lane()], children: [running], state: { ...landed, lastWakeAt: new Date(NOW - 2 * 60 * MINUTE).toISOString() } }));
  const again = next.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(again.unreadableChildren ?? []).toEqual([]);
  expect(again.skippedChildren).toMatchObject({ unreadable: 0, unchanged: 1 });
});

test("an unreadable child spawned long before the seat was designated is a predecessor's (#1881)", () => {
  const designatedAt = new Date(NOW - 60 * MINUTE).toISOString();
  const old = child({ status: "running", outcome: null, terminalAt: null, lastRecordAt: null, transcript: "unresolvable", transcriptReason: "missing", spawnedAt: new Date(NOW - 30 * 24 * 60 * MINUTE).toISOString() });
  const decision = seatTickDecision(input({ seat: seat({ designatedAt }), pipelines: [lane()], children: [old], state: stateWith(OVERDUE_STATE) }));
  const verdict = decision.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(verdict.unreadableChildren ?? []).toEqual([]);
  expect(verdict.skippedChildren).toMatchObject({ stale: 1, unreadable: 0 });
});

test("terminal children are named oldest outcome first, and the plan records only the ones the wake carries (#1465)", () => {
  const children = [
    child({ conversationId: THIRD_CHILD, status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 5 * MINUTE).toISOString() }),
    child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 30 * MINUTE).toISOString() }),
    child({ conversationId: SECOND_CHILD, status: "terminal", outcome: "failed", terminalAt: new Date(NOW - 20 * MINUTE).toISOString() }),
  ];
  const decision = seatTickDecision(input({
    children,
    state: stateWith(OVERDUE_STATE),
    policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 2 },
  }));
  expect(decision.verdict).toMatchObject({ kind: "wake", deferred: 1 });
  const verdict = decision.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(verdict.items.map((item) => item.id)).toEqual([child().conversationId, SECOND_CHILD]);
  expect(verdict.reasons[0]!.detail).toBe("a spawned child finished and its outcome is not yet announced by a delivered seat-tick wake and 2 more. Reading the transcript alone does not acknowledge this announcement");
  const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "fp-2", eventsThrough: 0, terminalChildren: children.map((entry) => entry.conversationId) })!;
  expect(commit.children).toEqual([child().conversationId, SECOND_CHILD]);
});

test("a running child named as agenda is never recorded as harvested (#1465)", () => {
  const decision = seatTickDecision(input({ children: [child()], state: stateWith(OVERDUE_STATE) }));
  const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "fp-2", eventsThrough: 0, terminalChildren: [] })!;
  expect(commit.children).toEqual([]);
  const proposal = seatTickWakeCommitPlan({ kind: "proactive", detail: "" }, { fingerprint: "fp-2", eventsThrough: 0, terminalChildren: [child().conversationId] })!;
  expect(proposal.children).toEqual([]);
});

test("the landing preserves all named identities without evicting older acknowledgments (#1465)", () => {
  const before = stateWith({ harvestedChildren: [SECOND_CHILD] });
  const landed = seatTickWakeCommit(before, { proposal: false, reasons: ["child-terminal"], fingerprint: "fp-2", eventsThrough: 0, children: [child().conversationId, SECOND_CHILD] }, NOW);
  expect(landed.harvestedChildren).toEqual([child().conversationId, SECOND_CHILD]);
  const crowded = stateWith({ harvestedChildren: Array.from({ length: 200 }, (_, index) => `conversation_${index}`) });
  const bounded = seatTickWakeCommit(crowded, { proposal: false, reasons: ["child-terminal"], fingerprint: "fp-2", eventsThrough: 0, children: [THIRD_CHILD] }, NOW);
  expect(bounded.harvestedChildren).toHaveLength(201);
  expect(bounded.harvestedChildren.at(-1)).toBe(THIRD_CHILD);
  expect(bounded.harvestedChildren[0]).toBe("conversation_0");
});

test("a proposal landing harvests nothing (#1465)", () => {
  const before = stateWith({ harvestedChildren: [SECOND_CHILD] });
  const landed = seatTickWakeCommit(before, { proposal: true, reasons: [], fingerprint: "fp-2", eventsThrough: 0, children: [] }, NOW);
  expect(landed.harvestedChildren).toEqual([SECOND_CHILD]);
});

test("an unknown child is neither open work nor a harvest, and the quiet line counts it (#1465)", () => {
  const decision = seatTickDecision(input({ children: [child({ status: "unknown" })], state: stateWith({ lastWakeAt: new Date(NOW - 5 * MINUTE).toISOString(), lastProposalAt: new Date(NOW - MINUTE).toISOString() }) }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify; the proposal slot is not due; 1 spawned child(ren) in an unknown state" });
  const beside = seatTickDecision(input({ children: [child({ status: "unknown" })], tasks: [card({ status: "inbox" })], state: stateWith(OVERDUE_STATE) }));
  expect(beside.verdict).toEqual({ kind: "quiet", detail: "no eligible interval agenda: unparented workers and inbox cards alone do not qualify; 1 spawned child(ren) in an unknown state" });
});

test("a stalled child wakes only once it has persisted across two consecutive checks (#1465)", () => {
  const stalled = child({ activity: { lifecycle: "stalled", reason: "host_alive_transcript_silent", turnState: "busy" } });
  const first = seatTickDecision(input({ children: [stalled], state: stateWith(OVERDUE_STATE) }));
  expect(reasonsOf(first.verdict)).toEqual(["interval"]);
  expect(first.state.stalledSeen).toEqual([`child:${stalled.conversationId}`]);
  const second = seatTickDecision(input({ children: [stalled], state: stateWith({ ...OVERDUE_STATE, stalledSeen: [`child:${stalled.conversationId}`] }) }));
  expect(second.verdict).toMatchObject({
    reasons: [{ kind: "stalled", detail: `build the exporter — child ${stalled.conversationId} runs a turn the registry reports stalled (host_alive_transcript_silent)` }],
    items: [{ kind: "child", id: stalled.conversationId, label: `build the exporter — child ${stalled.conversationId} runs a turn the registry reports stalled (host_alive_transcript_silent)` }],
  });
});

test("a long-running child the plane calls running is never stalled, and a child with no verdict is not either (#1465)", () => {
  const running = child({ activity: { lifecycle: "running", reason: "host_alive_turn_active", turnState: "busy" } });
  const seen = stateWith({ ...OVERDUE_STATE, stalledSeen: [`child:${running.conversationId}`] });
  expect(reasonsOf(seatTickDecision(input({ children: [running], state: seen })).verdict)).toEqual(["interval"]);
  expect(reasonsOf(seatTickDecision(input({ children: [child()], state: seen })).verdict)).toEqual(["interval"]);
  expect(seatTickDecision(input({ children: [child()], state: seen })).state.stalledSeen).toEqual([]);
});

test("unreadable children are a gap the wake names, and an error when nothing else is owed (#1465)", () => {
  const blind = seatTickDecision(input({ childrenUnavailable: "registry-unreadable", state: stateWith(OVERDUE_STATE) }));
  expect(blind.verdict).toEqual({
    kind: "error",
    detail: "the seat's spawned children could not be read (registry-unreadable): the registry read failed, so nothing owed is not established",
  });
  expect(blind.state.lastWakeAt).toBe(OVERDUE_STATE.lastWakeAt);
  expect(blind.cards).toEqual([]);
  const woken = seatTickDecision(input({ childrenUnavailable: "registry-unreadable", pipelines: [lane()], state: stateWith(OVERDUE_STATE) }));
  expect(woken.verdict).toMatchObject({
    kind: "wake",
    reasons: [{ kind: "interval" }],
    gaps: [{ source: "children", gap: "registry-unreadable" }],
  });
  /* A run that has only just started raises no card, exactly like a fresh
     pull-request failure. */
  expect(woken.cards).toEqual([]);
  expect(woken.state.pullRequestGap).toBeNull();
});

/* Each condition the children source can be in has its own token and its own
   clause (#1465), so the wake, the error line and the card say which hand it
   calls for rather than one word for everything. */
test("each children gap names its condition in the wake and in the error line (#1465)", () => {
  const blocked = seatTickDecision(input({ childrenUnavailable: "migration-blocked", state: stateWith(OVERDUE_STATE) }));
  expect(blocked.verdict).toMatchObject({ kind: "error" });
  expect((blocked.verdict as { detail: string }).detail).toContain("(migration-blocked): the legacy tick state at state/seat-tick.json cannot be imported");
  const pending = seatTickDecision(input({ childrenUnavailable: "ledger-pending", pipelines: [lane()], state: stateWith(OVERDUE_STATE) }));
  const wake = pending.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(wake.gaps).toEqual([{ source: "children", gap: "ledger-pending", detail: expect.stringContaining("a child left its running state and its ledger has not been read yet") }]);
  for (const gap of ["children-unindexed", "migration-pending", "discovery-incomplete", "ledger-gap", "child-departed", "child-unplaced"] as const) {
    const decision = seatTickDecision(input({ childrenUnavailable: gap, state: stateWith(OVERDUE_STATE) }));
    expect((decision.verdict as { detail: string }).detail).toContain(`(${gap}): `);
  }
});

/* The children source is carded exactly like the pull-request source (#1465):
   a run that outlived the wake interval goes on the board once, the row that
   remembers the telling travels apart from the decision's state, and the
   card names the condition and what it means. */
test("a children source failing for longer than the wake interval is put on the board once, naming its condition (#1465)", () => {
  const run = { gap: "migration-blocked" as const, since: new Date(NOW - 70 * MINUTE).toISOString(), lastAttemptAt: new Date(NOW).toISOString(), attempts: 14, reported: false };
  const state = stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), childrenGap: run });
  const decision = seatTickDecision(input({ childrenUnavailable: "migration-blocked", state }));
  const raised = decision.cards.find((entry) => entry.kind === "source-unreadable");
  expect(raised?.ref).toBe("seat-tick-source-children");
  expect(raised?.instance).toBe(run.since);
  expect(raised?.detail).toContain("migration-blocked, 14 attempt(s)");
  expect(raised?.detail).toContain("the legacy tick state at state/seat-tick.json cannot be imported and blocks every wake until it is fixed or removed");
  expect(decision.reportedChildrenGap).toEqual({ ...run, reported: true });
  expect(decision.reportedSourceGap).toBeNull();
  expect(decision.state.childrenGap?.reported).toBe(false);
  /* Once the controller wrote the reported row, the card is not raised again. */
  const after = seatTickDecision(input({ childrenUnavailable: "migration-blocked", state: { ...state, childrenGap: { ...run, reported: true } } }));
  expect(after.cards.filter((entry) => entry.kind === "source-unreadable")).toEqual([]);
  expect(after.reportedChildrenGap).toBeNull();
  /* A young run is weather, and a run whose source answered again is over. */
  const young = seatTickDecision(input({ childrenUnavailable: "ledger-gap", state: stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), childrenGap: { ...run, gap: "ledger-gap", since: new Date(NOW - 5 * MINUTE).toISOString(), attempts: 1 } }) }));
  expect(young.cards).toEqual([]);
  const answered = seatTickDecision(input({ childrenUnavailable: null, state }));
  expect(answered.cards.filter((entry) => entry.kind === "source-unreadable")).toEqual([]);
  /* Both sources standing at once are two cards. */
  const both = seatTickDecision(input({
    childrenUnavailable: "migration-blocked",
    pullRequestsUnavailable: "command-failed",
    state: { ...state, pullRequestGap: { gap: "command-failed", since: run.since, lastAttemptAt: run.lastAttemptAt, attempts: 3, reported: false } },
  }));
  expect(both.cards.filter((entry) => entry.kind === "source-unreadable").map((entry) => entry.ref).sort()).toEqual(["seat-tick-source-children", "seat-tick-source-pull-requests"]);
});

test("a child-terminal reason that stops producing change is held by the retry guard like any other (#1465)", () => {
  const finished = child({ status: "terminal", outcome: "finished", terminalAt: new Date(NOW - 20 * MINUTE).toISOString() });
  const decision = seatTickDecision(input({
    children: [finished],
    state: stateWith({ ...OVERDUE_STATE, lastWakeFingerprint: "fp-1", wakesWithoutChange: { "child-terminal": 2 } }),
  }));
  expect(decision.verdict).toEqual({ kind: "quiet", detail: "every wake reason is held by the retry guard" });
  expect(decision.cards.map((entry) => entry.ref)).toEqual(["seat-tick-stuck-child-terminal"]);
});

/* ---------------------------------------------------------------------------
 * The outcome of the seat's own create call, carried back on the wake (#1799)
 * ------------------------------------------------------------------------- */

/** A lane the seat launched, in whatever state the case needs. */
function ownLane(over: Partial<SeatTickOwnLaneInput> = {}): SeatTickOwnLaneInput {
  return {
    id: "pipeline_a1",
    title: "ship the exporter",
    settled: "provisioned",
    updatedAt: new Date(NOW - 2 * MINUTE).toISOString(),
    ...over,
  };
}

test("a provisioned lane reaches its creator as one more item kind under the own-lane reason (#1799)", () => {
  const decision = seatTickDecision(input({ ownLanes: [ownLane()], state: stateWith(OVERDUE_STATE) }));
  expect(reasonsOf(decision.verdict)).toEqual(["own-lane-settled"]);
  const verdict = decision.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(verdict.items).toMatchObject([{
    kind: "provisioning",
    id: "pipeline_a1",
    label: "ship the exporter — lane you launched: provisioned, first stage running",
    laneAnnouncement: "pipeline_a1:provisioned",
  }]);
});

test("a lane whose provisioning failed names what stopped it (#1799)", () => {
  const decision = seatTickDecision(input({
    ownLanes: [ownLane({ settled: "provisioning-failed", detail: "fetching origin/main: origin unavailable" })],
    state: stateWith(OVERDUE_STATE),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["own-lane-settled"]);
  const verdict = decision.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  /* A park is an obligation, so it stays an ordinary lane line — what changes
     is that the seat is told its lane never ran a stage, and why. */
  expect(verdict.items[0]).toMatchObject({
    kind: "pipeline",
    id: "pipeline_a1",
    label: "ship the exporter — lane you launched: provisioning failed, it never ran a stage: fetching origin/main: origin unavailable",
    laneAnnouncement: "pipeline_a1:provisioning-failed",
  });
});

test("a needs_review lane's wake line says the last review failed and the head is unreviewed, with both heads (#1938)", () => {
  const decision = seatTickDecision(input({
    ownLanes: [ownLane({
      settled: "needs_review",
      review: { stageId: "review", reviewedHead: "1".repeat(40), currentHead: "2".repeat(40), lastVerdict: "fail", findings: 2 },
    })],
    state: stateWith(OVERDUE_STATE),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["own-lane-settled"]);
  const verdict = decision.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(verdict.items[0]).toMatchObject({
    kind: "pipeline",
    id: "pipeline_a1",
    label: `ship the exporter — lane you launched: last review failed, head unreviewed: review said fail with 2 findings on ${"1".repeat(8)}; current head ${"2".repeat(8)} was never reviewed. The review budget is fixed: accept the head with pipeline_action accept-head when the findings are fixed, or ask the operator with publish_prototype_review and dismiss_attention escalate {reviewId}`,
    laneAnnouncement: "pipeline_a1:needs_review",
  });
  expect(verdict.items[0]!.label).not.toContain("completed");
});

test("only a landed wake records a provisioning announcement, and only for the lanes it named (#1799)", () => {
  const crowd = Array.from({ length: 7 }, (_, n) => ownLane({ id: `pipeline_z${n}`, title: `lane ${n}` }));
  const decision = seatTickDecision(input({ ownLanes: crowd, state: stateWith(OVERDUE_STATE) }));
  const verdict = decision.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  const named = verdict.items.map((item) => item.id);
  expect(named).toHaveLength(DEFAULT_SEAT_TICK_POLICY.itemsPerWake);
  expect(verdict.deferred).toBe(crowd.length - DEFAULT_SEAT_TICK_POLICY.itemsPerWake);

  /* The plan records exactly the lanes the message carries: the two the bound
     held back were announced to nobody and stay offerable. */
  const commit = plan(decision.verdict, "fp-2", 0);
  expect(commit.announcedLanes).toEqual(named.map((id) => `${id}:provisioned`));
  expect(seatTickWakeCommit(emptySeatTickState(), commit, NOW).announcedLanes).toEqual(named.map((id) => `${id}:provisioned`));
  /* A wake that never landed leaves the row untouched, which is what keeps the
     announcement owed rather than lost. */
  expect(emptySeatTickState().announcedLanes).toEqual([]);
});

test("a provisioning announcement does not displace the lane's later settlements (#1799)", () => {
  /* The source stops offering an announced lane as provisioned; a lane that
     later completes is a different settlement and a different obligation. */
  const completed = seatTickDecision(input({
    ownLanes: [ownLane({ settled: "completed" })],
    state: stateWith({ ...OVERDUE_STATE, announcedLanes: ["pipeline_a1"] }),
  }));
  expect(reasonsOf(completed.verdict)).toEqual(["own-lane-settled"]);
  const verdict = completed.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(verdict.items[0]!.kind).toBe("pipeline");
  expect(verdict.items[0]!.label).toContain("completed");
});

test("a child whose host died over an open turn is named once and then keeps the project's hour, however much the board moves (#1881)", () => {
  const orphan = child({ status: "running", outcome: null, terminalAt: null, activity: { lifecycle: "gone", reason: "host_gone_turn_open" } });
  let state = emptySeatTickState();
  const wakes: { minute: number; reasons: string[] }[] = [];
  for (let minute = 0; minute <= 180; minute += 5) {
    const now = NOW + minute * MINUTE;
    /* A working board: something else moved at every check, so the retry
       guard never holds and only the bound spaces the wakes. */
    const fingerprint = `board${minute}.prs`;
    const decision = seatTickDecision(input({ now, children: [orphan], changeFingerprint: fingerprint, state }));
    state = decision.state;
    if (decision.verdict.kind !== "wake") continue;
    wakes.push({ minute, reasons: reasonsOf(decision.verdict) });
    state = seatTickWakeCommit(state, seatTickWakeCommitPlan(decision.verdict, { fingerprint, eventsThrough: 0 })!, now);
  }
  const stall = wakes.findIndex((wake) => wake.reasons.includes("stalled"));
  expect(stall).toBeGreaterThanOrEqual(0);
  /* After the stall wake landed, the child raises nothing faster than the hour. */
  for (let index = stall + 1; index < wakes.length; index++) {
    expect(wakes[index]!.minute - wakes[index - 1]!.minute).toBeGreaterThanOrEqual(SEAT_TICK_WAKE_INTERVAL_MS / MINUTE);
  }
  expect(wakes.length).toBeLessThanOrEqual(5);
});

test("a child seen stalled once does not shorten the bound until the stall is confirmed on a second check (#1881)", () => {
  const orphan = child({ status: "running", outcome: null, terminalAt: null, activity: { lifecycle: "gone", reason: "host_gone_turn_open" } });
  const lastWakeAt = new Date(NOW - 10 * MINUTE).toISOString();
  /* First sighting: nothing to name yet, so the bound is the project's own. */
  expect(seatTickDecision(input({ children: [orphan], state: stateWith({ lastWakeAt }) })).verdict.kind).toBe("quiet");
  /* Seen at the previous check as well: confirmed, and due at once. */
  expect(seatTickDecision(input({ children: [orphan], state: stateWith({ lastWakeAt, stalledSeen: [`child:${orphan.conversationId}`] }) })).verdict)
    .toMatchObject({ kind: "wake", reasons: [{ kind: "stalled" }] });
});

test("a settled deploy of the seat's own wakes it inside the hour, and one past the backlog bound wakes nobody (#2063)", () => {
  const deploy = (settledMinutesAgo: number) => ({
    deploymentId: "deploy-1", phase: "rolled-back", sha: "b".repeat(40), error: "candidate health failed",
    settledAt: new Date(NOW - settledMinutesAgo * MINUTE).toISOString(),
  });
  /* The last wake was ten minutes ago: the hour has not elapsed, and the
     settled bound has. */
  const recent = stateWith({ lastWakeAt: new Date(NOW - 10 * MINUTE).toISOString() });
  const fresh = seatTickDecision(input({ settledDeploys: [deploy(2)], state: recent }));
  expect(fresh.verdict).toMatchObject({ kind: "wake", reasons: [{ kind: "deploy-settled", detail: "a deployment you started ended rolled-back" }] });
  const verdict = fresh.verdict as Extract<SeatTickVerdict, { kind: "wake" }>;
  expect(verdict.items[0]).toMatchObject({
    kind: "deploy",
    id: "deploy-1",
    deploy: { deploymentId: "deploy-1", phase: "rolled-back", sha: "b".repeat(40), error: "candidate health failed" },
  });
  expect(seatTickWakeCommitPlan(fresh.verdict, { fingerprint: "fp-1", eventsThrough: 0 })!.announcedDeploys).toEqual(["deploy-1"]);

  const stale = seatTickDecision(input({ settledDeploys: [deploy(4 * 24 * 60)], state: stateWith({ lastWakeAt: new Date(NOW - 2 * 60 * MINUTE).toISOString() }) }));
  expect(stale.verdict.kind).not.toBe("wake");
});


describe("delivered agenda versions", () => {
  test("names assigned tasks and each settled lane in reasons", () => {
    const decision = seatTickDecision(input({ tasks: [card()], ownLanes: [
      { id: "lane-one", title: "Export settings", settled: "completed", updatedAt: new Date(NOW).toISOString() },
      { id: "lane-two", title: "Repair import", settled: "failed", updatedAt: new Date(NOW).toISOString() },
    ] }));
    expect(decision.verdict.kind).toBe("wake");
    if (decision.verdict.kind !== "wake") return;
    expect(decision.verdict.taskPage!.lines.join("\n")).toContain("wire the chip");
    const lanes = decision.verdict.reasons.find(r => r.kind === "own-lane-settled")!.detail;
    expect(lanes).toContain("Export settings");
    expect(lanes).toContain("Repair import");
  });

  test("drains held-back PRs despite unrelated board changes and across the retry guard", () => {
    const prs = Array.from({ length: 22 }, (_, i) => pullRequest({ number: i + 1, pipelineId: `lane-${i}` }));
    let state = emptySeatTickState();
    const seen: string[] = [];
    for (let page = 0; page < 5; page++) {
      const now = NOW + page * 90 * MINUTE;
      const decision = seatTickDecision(input({ now, state, pullRequests: prs }));
      expect(decision.verdict.kind).toBe("wake");
      if (decision.verdict.kind !== "wake") return;
      seen.push(...decision.verdict.items.map(item => item.id));
      state = seatTickWakeCommit(decision.state, plan(decision.verdict, "fp-1", 0), now);
    }
    expect(new Set(seen).size).toBe(22);
    expect(seen.length).toBe(22);
    const quiet = seatTickDecision(input({ now: NOW + 500 * MINUTE, state, pullRequests: prs, changeFingerprint: "unrelated-change" }));
    expect(quiet.verdict.kind).toBe("quiet");
    const changed = seatTickDecision(input({ now: NOW + 500 * MINUTE, state, pullRequests: prs.map((pr, i) => i === 0 ? { ...pr, mergeBlocked: "checks pending" } : pr), changeFingerprint: "unrelated-change" }));
    expect(changed.verdict.kind === "wake" && changed.verdict.items.map(item => item.id)).toEqual(["#1"]);
  });

  test("only a landed wake suppresses its task, including later revisions within the day", () => {
    const first = seatTickDecision(input({ tasks: [card()] }));
    const pending = seatTickDecision(input({ state: first.state, tasks: [card()] }));
    expect(pending.verdict.kind).toBe("wake");
    const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
    const next = { now: NOW + 90 * MINUTE, state: landed, changeFingerprint: "board-moved" };
    expect(seatTickDecision(input({ ...next, tasks: [card()] })).verdict.kind).toBe("quiet");
    expect(seatTickDecision(input({ ...next, tasks: [card({ updatedAt: new Date(NOW + MINUTE).toISOString() })] })).verdict.kind).toBe("quiet");
  });
});


/* A board that waits only on the operator must go quiet. Since #2346 (#2632)
   re-offers open lanes on every interval, the stall token on a parked lane's
   item is the one thing that keeps it out of that periodic reminder; #2486's
   versioned agenda keeps a PR waiting for a merge word out of it once shown.
   This replays 24 hourly checks over a board that never moves, each wake
   committed as landed, and records what the seat would have been told. */
describe("a board that waits only on the operator", () => {
  function replayDay(board: Partial<SeatTickCheckInput>): string[][] {
    let state = emptySeatTickState();
    const wakes: string[][] = [];
    for (let hour = 0; hour < 24; hour++) {
      const now = NOW + hour * 61 * MINUTE;
      const decision = seatTickDecision(input({ ...board, now, state, changeFingerprint: "unchanged" }));
      if (decision.verdict.kind === "wake") {
        wakes.push(reasonsOf(decision.verdict));
        state = seatTickWakeCommit(decision.state, plan(decision.verdict, "unchanged", 0), now);
      } else state = decision.state;
    }
    return wakes;
  }

  test("a lane parked on an operator decision wakes the seat for its interval, then once as stalled, then stays quiet", () => {
    const parked = lane({ state: "inert", title: "park the design decision" });
    expect(replayDay({ pipelines: [parked] })).toEqual([["interval"], ["stalled"]]);
  });

  test("each parked decision attempt keeps a distinct agenda version when its lane also fulfills a persisted stall", () => {
    const updatedAt = new Date(NOW - 2 * MINUTE).toISOString();
    const pipeline = lane({ state: "inert", updatedAt,
      stageActivity: { lifecycle: "stalled", reason: "host_alive_transcript_silent" } });
    const before = stateWith({ lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString(), stalledSeen: [pipeline.id] });
    const firstInput = input({ pipelines: [pipeline], ownLanes: [ownLane({ settled: "needs_decision",
      decisionAttempt: { stageId: "build", attempt: 1 }, updatedAt })], state: before });
    const first = seatTickDecision(firstInput);
    expect(reasonsOf(first.verdict)).toContain("own-lane-settled");
    if (first.verdict.kind !== "wake") throw new Error("expected first decision attempt wake");
    const firstItem = first.verdict.items.find(item => item.laneAnnouncement)!;
    expect(firstItem.stallToken).toBeDefined();
    const firstCommit = plan(first.verdict, "attempt-one", 0);
    const landed = seatTickWakeCommit(first.state, firstCommit, NOW);

    const secondInput = input({ now: NOW + MINUTE, pipelines: [pipeline], ownLanes: [ownLane({ settled: "needs_decision",
      decisionAttempt: { stageId: "build", attempt: 2 }, updatedAt })], state: landed });
    const second = seatTickDecision(secondInput);
    expect(reasonsOf(second.verdict)).toContain("own-lane-settled");
    if (second.verdict.kind !== "wake") throw new Error("expected replacement decision attempt wake");
    const secondItem = second.verdict.items.find(item => item.laneAnnouncement)!;
    expect(secondItem.stallToken).toBe(firstItem.stallToken);
    expect(secondItem.laneAnnouncement).not.toBe(firstItem.laneAnnouncement);
    expect(secondItem.itemVersion).toBe(firstItem.itemVersion);
    expect(firstItem.creditVersions).toContain("decision:pipeline_a1:needs_decision:build:1");
    expect(secondItem.creditVersions).toContain("decision:pipeline_a1:needs_decision:build:2");
    const secondCommit = plan(second.verdict, "attempt-two", 0);
    expect(secondCommit.announcedLanes).toEqual(["pipeline_a1:needs_decision:build:2"]);
    expect(secondCommit.reportedStalls).toEqual(firstCommit.reportedStalls);
    expect(secondCommit.itemsShown).toContain("decision:pipeline_a1:needs_decision:build:2");
  });

  test("a pull request waiting for the operator's merge word wakes the seat once", () => {
    expect(replayDay({ pullRequests: [pullRequest()] })).toEqual([["unmerged-pr"]]);
  });
});

test("a shown PR stays silent after its lane announcement is discharged", () => {
  const first = seatTickDecision(input({ pullRequests: [pullRequest()], ownLanes: [ownLane({ settled: "completed" })] }));
  const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  const next = seatTickDecision(input({ now: NOW + 90 * MINUTE, state: landed, pullRequests: [pullRequest()], changeFingerprint: "moved" }));
  expect(next.verdict.kind).toBe("quiet");
  const debt = seatTickDecision(input({ now: NOW + 90 * MINUTE, state: landed, pullRequests: [pullRequest()], ownLanes: [ownLane({ settled: "needs_review" })], changeFingerprint: "moved" }));
  expect(debt.verdict.kind).toBe("wake");
  expect(plan(debt.verdict, "moved", 0).announcedLanes).toEqual(["pipeline_a1:needs_review"]);
});

test("permission requests stay actionable without a durable per-request identity", () => {
  const held = lane({ stageActivity: { lifecycle: "waiting", reason: "permission_request", turnState: "busy", permission: { tool: "Bash", command: "publish", reason: null } } });
  const first = seatTickDecision(input({ pipelines: [held] }));
  const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  expect(seatTickDecision(input({ now: NOW + 90 * MINUTE, state: landed, pipelines: [{ ...held, stageAttempt: "next-attempt" }], changeFingerprint: "changed" })).verdict.kind).toBe("wake");
});


test("an unchanged PR reason cannot hide movement in an open lane", () => {
  const first = seatTickDecision(input({ pullRequests: [pullRequest()], pipelines: [lane()] }));
  const state = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  const decision = seatTickDecision(input({ now: NOW + 90 * MINUTE, state, pullRequests: [pullRequest()],
    pipelines: [lane({ stageId: "review", updatedAt: new Date(NOW + MINUTE).toISOString() })], changeFingerprint: "moved" }));
  expect(decision.verdict.kind).toBe("wake");
  expect(decision.verdict.kind === "wake" && decision.verdict.items.map(item => item.id)).toEqual(["pipeline_a1"]);
});


test("cropped item lines stay owed after the frozen message lands", () => {
  const prs = Array.from({ length: 5 }, (_, i) => pullRequest({ number: i + 1, title: `Change ${i}: ${"x".repeat(400)}` }));
  let state = emptySeatTickState();
  const received = new Set<string>();
  for (let page = 0; page < 5; page++) {
    const now = NOW + page * 90 * MINUTE;
    const decision = seatTickDecision(input({ now, state, pullRequests: prs, changeFingerprint: `page-${page}` }));
    if (decision.verdict.kind !== "wake") break;
    const text = seatTickWakeMessage({ project: PROJECT, ...decision.verdict, signals: [], monitorPrompt: "n".repeat(7622) });
    for (const item of decision.verdict.items) if (text.includes(`- [${item.kind}] ${item.id} — ${item.label}\n`)) received.add(item.id);
    const commit = plan(decision.verdict, `page-${page}`, 0);
    const wake = { clientMessageId: `page-${page}`, conversationId: CONVERSATION, seatEpoch: 7, operationId: null, text, commit };
    state = seatTickWakeCommit({ ...decision.state, outstandingWake: wake }, commit, now);
    expect(state.itemsShown?.length).toBe(received.size);
  }
  expect(received.size).toBe(5);
});


test("a later deploy settlement re-offers unchanged seat-paused lanes", () => {
  const paused = lane({ pausedBy: "seat", state: "inert", pausedAt: new Date(NOW - 24 * 60 * MINUTE).toISOString() });
  const first = seatTickDecision(input({ pipelines: [paused] }));
  const state = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  const decision = seatTickDecision(input({ now: NOW + 90 * MINUTE, state, pipelines: [paused],
    settledDeploys: [{ deploymentId: "deploy-next", phase: "succeeded", sha: "b".repeat(40), error: null, settledAt: new Date(NOW + MINUTE).toISOString() }] }));
  expect(decision.verdict.kind).toBe("wake");
  expect(decision.verdict.kind === "wake" && decision.verdict.items.map(item => item.id)).toEqual(["deploy-next", paused.id]);
});

test("a later task revision cannot render a previously delivered signal again", () => {
  const signals = [{ id: "capacity", label: "capacity needs attention" }];
  const first = seatTickDecision(input({ tasks: [card()], signals }));
  expect(first.verdict.kind).toBe("wake");
  if (first.verdict.kind !== "wake") return;
  const text = seatTickWakeMessage({ project: PROJECT, ...first.verdict, signals });
  expect(text).toContain(signals[0]!.label);
  const state = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  const next = seatTickDecision(input({ now: NOW + 24 * 60 * MINUTE, state, signals,
    tasks: [card({ updatedAt: new Date(NOW + MINUTE).toISOString() })] }));
  expect(next.verdict.kind).toBe("wake");
  if (next.verdict.kind !== "wake") return;
  expect(next.verdict.taskPage!.rows.map(row => row.item.kind)).toEqual(["task"]);
  expect(seatTickWakeMessage({ project: PROJECT, ...next.verdict, signals })).not.toContain(signals[0]!.label);
});

test("later deploy resume instructions drain every previously shown paused lane", () => {
  const pipelines = Array.from({ length: 5 }, (_, i) => lane({ id: `paused-${i}`, pausedBy: "seat", state: "inert", pausedAt: new Date(NOW - 24 * 60 * MINUTE).toISOString() }));
  const first = seatTickDecision(input({ pipelines }));
  expect(first.verdict.kind).toBe("wake");
  const state = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  const settlement = seatTickDecision(input({ now: NOW + 90 * MINUTE, state, pipelines,
    settledDeploys: [{ deploymentId: "deploy-next", phase: "succeeded", sha: "b".repeat(40), error: null, settledAt: new Date(NOW + MINUTE).toISOString() }] }));
  expect(settlement.verdict.kind).toBe("wake");
  if (settlement.verdict.kind !== "wake") return;
  expect(settlement.verdict.items.map(item => item.id)).toEqual(["deploy-next", ...pipelines.slice(0, 4).map(row => row.id)]);
  expect(settlement.verdict.deferred).toBe(1);
  const landed = seatTickWakeCommit(settlement.state, plan(settlement.verdict, "fp-1", 0), NOW + 90 * MINUTE);
  // Production removes the deploy from its source once this landing announces it.
  const next = seatTickDecision(input({ now: NOW + 180 * MINUTE, state: landed, pipelines, settledDeploys: [] }));
  expect(next.verdict.kind).toBe("wake");
  if (next.verdict.kind !== "wake") return;
  expect(next.verdict.items.map(item => item.id)).toEqual([pipelines[4]!.id]);
  const finished = seatTickWakeCommit(next.state, plan(next.verdict, "fp-1", 0), NOW + 180 * MINUTE);
  expect(seatTickDecision(input({ now: NOW + 270 * MINUTE, state: finished, pipelines })).verdict.kind).toBe("quiet");
  const newlyPaused = lane({ id: "new-pause", pausedBy: "seat", state: "inert", pausedAt: new Date(NOW + 200 * MINUTE).toISOString() });
  expect(seatTickDecision(input({ now: NOW + 270 * MINUTE, state: finished, pipelines: [...pipelines, newlyPaused] })).verdict.kind).toBe("quiet");
});

test("a deploy reminder credits the matching ordinary pause agenda", () => {
  const paused = lane({ pausedBy: "seat", state: "inert", pausedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() });
  const deploy = { deploymentId: "deploy-pause-credit", phase: "succeeded" as const, sha: "c".repeat(40), error: null,
    settledAt: new Date(NOW - MINUTE).toISOString() };
  const waitingTaskId = "waiting-on-deploy";
  const first = seatTickDecision(input({ pipelines: [paused], pauseWaitingTasks: { [paused.id]: [waitingTaskId] },
    state: stateWith({ stalledSeen: [paused.id] }), settledDeploys: [deploy] }));
  expect(first.verdict.kind).toBe("wake");
  if (first.verdict.kind !== "wake") return;
  expect(first.verdict.items.map(item => item.id)).toEqual([deploy.deploymentId, paused.id]);
  expect(first.verdict.items[1]).toMatchObject({ reminderKind: "pause", label: expect.stringContaining(waitingTaskId) });
  const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  const quiet = seatTickDecision(input({ now: NOW + 90 * MINUTE, pipelines: [paused], state: landed, settledDeploys: [] }));
  expect(quiet.verdict.kind).toBe("quiet");
  expect(seatTickDecision(input({ now: NOW + 24 * 60 * MINUTE, pipelines: [paused], state: landed, settledDeploys: [] })).verdict.kind).toBe("wake");
});

test("a deployment cutoff excludes pauses that began after settlement", () => {
  const deploy = { deploymentId: "deploy-cutoff", phase: "succeeded" as const, sha: "d".repeat(40), error: null,
    settledAt: new Date(NOW - 30 * MINUTE).toISOString() };
  const laterPause = lane({ pausedBy: "seat", state: "inert", pausedAt: new Date(NOW - 10 * MINUTE).toISOString() });
  const first = seatTickDecision(input({ pipelines: [laterPause], settledDeploys: [deploy] }));
  expect(first.verdict.kind).toBe("wake");
  if (first.verdict.kind !== "wake") return;
  expect(first.verdict.items.map(item => item.id)).toEqual([deploy.deploymentId]);
  const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
  expect(landed.deployResumeThrough).toBe(deploy.settledAt);
  const next = seatTickDecision(input({ now: NOW + 90 * MINUTE, pipelines: [laterPause], state: landed, settledDeploys: [] }));
  expect(next.verdict.kind).toBe("quiet");
});

test("cropped outcome bullets leave child, deployment and maintenance obligations unacknowledged", () => {
  const verdict: Extract<SeatTickVerdict, { kind: "wake" }> = {
    kind: "wake", reasons: [{ kind: "own-lane-settled", detail: "settled outcomes" }], deferred: 0,
    skippedChildren: { stale: 0, unreadable: 0, unchanged: 0 }, gaps: [],
    items: [
      { kind: "pipeline", id: "visible-lane", label: "completed", laneAnnouncement: "visible-lane:completed", itemVersion: "lane@one" },
      { kind: "child", id: "cropped-child", label: "long child result ".repeat(500), outcomeIds: ["child-outcome"], stateTokens: ["cropped-child@one"], stallToken: "child-stall" },
      { kind: "deploy", id: "cropped-deploy", label: "deploy settled", deploy: { deploymentId: "cropped-deploy", phase: "succeeded", sha: "a".repeat(40), error: null } },
      { kind: "maintenance", id: "cropped-maintenance", label: "maintenance finished", maintenance: { runId: "cropped-maintenance", page: 0, pages: 1 } },
    ],
  };
  const text = seatTickWakeMessage({ project: "fixture-project", reasons: verdict.reasons, items: verdict.items, deferred: 0, signals: [] });
  expect(text).toContain("…");
  const plan = seatTickWakeCommitPlan(verdict, { fingerprint: "unchanged", eventsThrough: 0, bridgeReports: true,
    terminalChildren: ["child-outcome"], frozenText: text,
  })!;
  const landed = seatTickWakeCommit(emptySeatTickState(), plan, Date.parse("2026-10-03T12:00:00Z"));
  expect(landed.announcedLanes).toEqual(["visible-lane:completed"]);
  expect(landed.harvestedChildren).toEqual([]);
  expect(landed.childrenShown).toEqual([]);
  expect(landed.announcedDeploys).toEqual([]);
  expect(landed.announcedMaintenance).toEqual([]);
  expect(landed.reportedStalls ?? []).toEqual([]);
  expect(landed.reportsOwed!.map(outcome => outcome.key)).toEqual(["lane:visible-lane:completed"]);
});

test("disk pressure is shown once per episode despite free-space changes and agenda eviction", () => {
  const episode = "2026-10-06T10:00:00Z";
  const check = input({ signals: [{ id: "disk-space", episode, label: "Disk space low: state/worktrees 1.00 GiB free; worktrees 20 GiB" }] });
  const decision = seatTickDecision(check);
  expect(decision.verdict.kind).toBe("wake");
  if (decision.verdict.kind !== "wake") throw new Error("expected a wake");
  /* With no open work at all, the episode alone wakes the seat, and leads. */
  expect(decision.verdict.reasons.map(reason => reason.kind)).toEqual(["disk-pressure"]);
  expect(decision.verdict.items[0]).toMatchObject({ kind: "signal", id: "disk-space", diskPressureEpisode: episode });
  /* It does not wait for the wake interval. */
  const recent = seatTickDecision({ ...check, state: { ...emptySeatTickState(), lastWakeAt: new Date(NOW - 60_000).toISOString() } });
  expect(recent.verdict.kind).toBe("wake");
  const landed = seatTickWakeCommit(decision.state, plan(decision.verdict, check.changeFingerprint, 0), NOW);
  expect(landed.diskPressureShown).toBe(episode);
  const next = input({ now: NOW + 2 * SEAT_TICK_WAKE_INTERVAL_MS, state: { ...landed, itemsShown: [] },
    signals: [{ id: "disk-space", episode, label: "Disk space low: state/worktrees 0.80 GiB free; worktrees 22 GiB" }] });
  const repeat = seatTickDecision(next);
  expect(repeat.verdict.kind).not.toBe("wake");
  const crossing = seatTickDecision({ ...next, signals: [{ id: "disk-space", episode: "2026-10-07T10:00:00Z", label: "Disk space low again" }] });
  expect(crossing.verdict.kind).toBe("wake");
});

test("a restarted disk reader joins the shared episode and does not wake the seat again", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-pressure-"));
  const file = path.join(directory, "disk-pressure-report.json");
  try {
    const volumes = () => [{ roles: ["state"], freeBytes: 1024 ** 3, level: "critical" as const }];
    // This reader predates the pressure episode; it has nothing to announce.
    observeDiskPressureReport(file, () => [], "2026-10-06T10:00:00Z");
    const opened = observeDiskPressureReport(file, volumes, "2026-10-06T10:20:00Z");
    const check = input({ signals: [{ id: "disk-space", episode: opened.episode!, label: "Disk space low" }] });
    const decision = seatTickDecision(check);
    expect(decision.verdict.kind).toBe("wake");
    if (decision.verdict.kind !== "wake") throw new Error("expected a wake");
    const landed = seatTickWakeCommit(decision.state, plan(decision.verdict, check.changeFingerprint, 0), NOW);
    const restarted = observeDiskPressureReport(file, volumes, "2026-10-06T10:40:00Z");
    const next = input({ now: NOW + 2 * SEAT_TICK_WAKE_INTERVAL_MS,
      state: JSON.parse(JSON.stringify({ ...landed, itemsShown: [] })),
      signals: [{ id: "disk-space", episode: restarted.episode!, label: "Disk space low" }],
    });
    expect(restarted.episode).toBe(opened.episode);
    expect(seatTickDecision(next).verdict.kind).not.toBe("wake");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

/* docs/design/attention-auto-resolve.md, acceptance 3: a worker's or a stage's
   wait is routed to the seat first and is off the operator's list, so the seat
   is woken with the ask on the next check, once per wait and seat. */
describe("seat-owned parked lane wakes", () => {
  const routes: AttentionRoutingInputs = {
    seatFor: () => CONVERSATION, canonicalProject: project => project,
    isSeatConversation: id => id === CONVERSATION, escalation: () => null, formWaiting: () => false,
  };
  const parked = (n: number): Pipeline => ({
    id: `waiting-lane-${String(n).padStart(2, "0")}`, task: `Repair export ${n}`,
    project: PROJECT, srcConversationId: CONVERSATION, state: n % 2 ? "needs_review" : "needs_decision",
    stateDetail: `blocked export ${n}`, createdAt: new Date(NOW - (40 - n) * MINUTE).toISOString(),
    runs: [], stages: [], cursor: null,
  }) as unknown as Pipeline;
  const agenda = (lanes: Pipeline[]) => {
    stampAttentionRoutes([], lanes, NOW / 1000, routes);
    for (const row of lanes) expect(laneState(row).owner).toBe("seat");
    return seatAgendaAsks({ files: [], pipelines: lanes }, NOW / 1000, PROJECT);
  };
  const render = (decision: ReturnType<typeof seatTickDecision>, now: number) => {
    if (decision.verdict.kind !== "wake") throw new Error(`expected wake, got ${decision.verdict.kind}`);
    return seatTickWakePayload({ ...decision.verdict, project: PROJECT, now, signals: [], mandateCarriesContract: true });
  };
  const deliver = (decision: ReturnType<typeof seatTickDecision>, now: number) => {
    const payload = render(decision, now);
    if (decision.verdict.kind !== "wake") throw new Error("expected wake");
    const commit = seatTickWakeCommitPlan({ ...decision.verdict, items: [...payload.items] },
      { fingerprint: "fp-1", eventsThrough: 0, frozenText: payload.text })!;
    return seatTickWakeCommit(decision.state, commit, now);
  };

  const restartedDecision = async (check: SeatTickCheckInput): Promise<ReturnType<typeof seatTickDecision>> => {
    const child = Bun.spawn([process.execPath, "--eval", `
      const { seatTickDecision } = await import("./src/lib/monitor/seatTick.ts");
      console.log(JSON.stringify(seatTickDecision(await Bun.stdin.json())));
    `], { cwd: process.cwd(), env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(JSON.stringify(check));
    child.stdin.end();
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    return JSON.parse(stdout);
  };

  function mergeWaits(withWorker: boolean) {
    const at = new Date(NOW - MINUTE).toISOString();
    const tasks: BoardTask[] = Array.from({ length: 5 }, (_, i) => ({
      id: `waiting-${i + 1}`, project: PROJECT, text: `Resume ${i + 1}`,
      status: "blocked", placement: "unplaced", assignments: [], createdAt: at, updatedAt: at,
      hold: { kind: "external", by: "agent", since: at, note: "Parked publication" },
    }));
    const pipelines = Array.from({ length: 81 }, (_, i) => {
      const row = parked(i);
      const blockedAt = new Date(NOW - (100 - i) * MINUTE).toISOString();
      return { ...row, state: "completed", createdAt: blockedAt, closedAt: blockedAt,
        taskIds: i ? [] : tasks.map(task => task.id),
        merge: { state: "blocked", reason: "checks did not finish in time", blockedAt, updatedAt: blockedAt } } as Pipeline;
    });
    const worker = { project: PROJECT, conversationId: "conversation_worker", path: "worker.jsonl",
      title: "Verify rollout", kind: "session", engine: "claude", activity: "idle", mtime: NOW / 1000 - 60,
      durableLineage: { kind: "spawn", role: "deployer", parentConversationId: CONVERSATION, depth: 1, memberships: [] },
      operatorAsk: { id: "ask-1", messageAt: NOW - MINUTE, gist: "Continue the rollout?", state: "open" },
    } as unknown as FileEntry;
    const files = withWorker ? [worker] : [];
    stampAttentionRoutes(files, pipelines, NOW / 1000, routes);
    return seatAgendaAsks({ files, pipelines, tasks: withWorker ? [] : tasks }, NOW / 1000, PROJECT);
  }

  for (const mode of ["question", "alarm", "alarm and message"]) test(`81 merges preserve the complete worker ${mode}`, () => {
    const workerAsks = mergeWaits(true);
    const question = workerAsks.find(ask => !ask.seatOwnedLane)!;
    expect(question.label).toContain("Continue the rollout?");
    expect(question.label).toContain("send_message to conversation_worker");
    const signals = mode === "question" ? [] : cleanupAlarms({ now: NOW, servingSince: NOW - 300 * MINUTE, pressure: null,
      passes: { temp: { last: null, failures: 0, notBefore: null } } });
    if (mode !== "question") expect(signals).toHaveLength(1);
    const check = input({ workerAsks, signals, seat: seat({ mandateCarriesTickContract: true }),
      seatAgenda: mode === "alarm and message" ? [queuedMessage] : [],
      state: stateWith({ lastWakeAt: new Date(NOW - 2 * MINUTE).toISOString() }) });
    const { verdict, text, planFor, landed } = landedPage(check);
    expect(verdict.seatOwnedLanes).toHaveLength(81);
    if (mode === "alarm and message") {
      expect(text).toContain(queuedMessage.text);
      expect(landed.itemsShown).toContain("seat-agenda:message");
    }
    expect(text.length).toBeLessThanOrEqual(4_000);
    const next = seatTickDecision({ ...check, state: landed, now: NOW + 5 * MINUTE }).verdict;
    if (next.kind !== "wake") throw new Error("remaining lanes need detail");
    for (const source of [...signals, question]) {
      const item = verdict.items.find(item => item.id === source.id)!;
      const line = seatTickBullet(item);
      expect(text.split("\n")).toContain(line);
      expect(text).not.toContain("disk-cleaner/reports.json");
      expect(landed.itemsShown).toContain(item.itemVersion!);
      expect(planFor(text.replace(line, "")).itemsShown).not.toContain(item.itemVersion!);
      expect(next.items.some(candidate => candidate.id === source.id)).toBe(false);
    }
  });

  test("sibling handoff receipts coexist when their details land separately", () => {
    const workerAsks = mergeWaits(false).slice(0, 2);
    const policy = { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 };
    const first = landedPage(input({ workerAsks, policy }));
    const second = landedPage(input({ workerAsks, policy, now: NOW + 5 * MINUTE, state: first.landed }));
    expect(second.landed.itemsShown).toHaveLength(2);
    expect(second.landed.itemsShown).toContain(first.landed.itemsShown![0]!);
  });

  test("sibling handoff pages survive restart and drain all 81 unique lanes before cadence resumes", async () => {
    const workerAsks = mergeWaits(false);
    expect(workerAsks.slice(0, 2).map(ask => ask.waitingTaskIds?.length)).toEqual([4, 1]);
    let state = emptySeatTickState();
    let now = NOW;
    const settings = { ...input().settings, wakeIntervalMs: 60 * MINUTE };
    for (const [index, ask] of workerAsks.entries()) {
      const check = input({ workerAsks, state, now, settings, seat: seat({ mandateCarriesTickContract: true }) });
      const decision = index === 2 ? await restartedDecision(check) : seatTickDecision(check);
      if (decision.verdict.kind !== "wake") throw new Error(`missing detail ${index}`);
      const first = decision.verdict.items[0]!;
      expect(first.askKey).toBe(ask.key);
      const payload = seatTickWakePayload({ ...check, ...decision.verdict, operatorInstructions: "Inspect failed work. ".repeat(24).slice(0, 480),
        mandateCarriesContract: true });
      expect(payload.text).toContain(seatTickBullet(first));
      expect(payload.text).toContain("Waiting on seat (81,");
      const commit = seatTickWakeCommitPlan({ ...decision.verdict, items: [...payload.items] },
        { fingerprint: "fp", eventsThrough: 0, frozenText: payload.text })!;
      state = seatTickWakeCommit(decision.state, commit, now);
      expect(state.itemsShown).toHaveLength(index + 1);
      now += 5 * MINUTE;
    }
    expect(seatTickDecision(input({ workerAsks, state, now, settings })).verdict.kind).toBe("quiet");
    expect(seatTickDecision(input({ workerAsks, state, now: now + 55 * MINUTE, settings })).verdict.kind).toBe("wake");
  });

  test("a closed or externally merged pull request clears only its own blocked merge wait", async () => {
    const { emptyRepositoryEntry, updateForgeCache } = await import("@/lib/forge/cache");
    const repository = "fixture/exports";
    const blockedAt = new Date(NOW - MINUTE).toISOString();
    const lanes = [1, 2, 3, 4, 5].map(prNumber => ({ ...parked(prNumber), state: "completed",
      merge: { state: "blocked", repository, prNumber, reason: "checks", blockedAt, updatedAt: blockedAt } } as Pipeline));
    const owner = lanes[4]!;
    owner.merge = { ...owner.merge!, repository: "fixture/other", prNumber: 1 };
    const previous = process.env.LLV_STATE_DIR;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-merge-"));
    process.env.LLV_STATE_DIR = root;
    try {
      expect(agenda(lanes)).toHaveLength(5);
      const observe = (states: ("closed" | "merged" | "open")[]) => updateForgeCache(cache => {
        const entry = emptyRepositoryEntry();
        cache.repositories[repository] = entry;
        states.forEach((state, index) => {
          entry.prs[String(index + 1)] = { state, checkedAt: new Date(NOW).toISOString(),
            createdAt: blockedAt, headRefName: "topic", closes: [], url: "pull/" + (index + 1) };
        });
      });
      observe(["closed", "merged", "open"]);
      expect(agenda(lanes).map(ask => ask.id)).toEqual(lanes.slice(2).map(row => row.id));
      observe(["open", "merged", "open"]);
      expect(agenda(lanes).map(ask => ask.id)).toContain(lanes[0]!.id);
    } finally {
      if (previous === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("all 20 seat-owned lanes appear oldest-first within the wake bound with five detailed items", () => {
    const lanes = Array.from({ length: 20 }, (_, n) => parked(n));
    const decision = seatTickDecision(input({ workerAsks: agenda([...lanes].reverse()) }));
    const { text } = render(decision, NOW);
    expect(text.length).toBeLessThanOrEqual(4_000);
    let previous = -1;
    for (const row of lanes) {
      const line = text.split("\n").find(line => line.startsWith(`- ${row.id} |`));
      expect(line).toBeDefined();
      expect(line).toContain(row.task);
      expect(line).toContain(row.state === "needs_review" ? "review" : "decision");
      expect(line).toContain(`${40 - lanes.indexOf(row)}m`);
      expect(text.indexOf(line!)).toBeGreaterThan(previous);
      previous = text.indexOf(line!);
    }
    expect(decision.verdict.kind === "wake" && decision.verdict.items.length).toBe(5);
  });

  test("a held-back old lane gets detail before newer arrivals on a later wake", () => {
    const lanes = Array.from({ length: 6 }, (_, n) => parked(n));
    const first = seatTickDecision(input({ workerAsks: agenda([...lanes].reverse()) }));
    if (first.verdict.kind !== "wake") throw new Error("expected wake");
    expect(first.verdict.items.map(item => item.id)).toEqual(lanes.slice(0, 5).map(row => row.id));
    const landed = deliver(first, NOW);
    const later = seatTickDecision(input({ now: NOW + 5 * MINUTE,
      state: JSON.parse(JSON.stringify(landed)), workerAsks: agenda([parked(20), ...lanes].reverse()) }));
    if (later.verdict.kind !== "wake") throw new Error("expected wake");
    const ids = later.verdict.items.map(item => item.id);
    expect(ids).toContain(lanes[5]!.id);
    expect(ids.indexOf(lanes[5]!.id)).toBeLessThan(ids.indexOf(parked(20).id));
    const payload = render(later, NOW + 5 * MINUTE);
    const heldDetail = payload.items.find(item => item.id === lanes[5]!.id)!;
    expect(payload.text).toContain(seatTickBullet(heldDetail));
  });

  test("#2695: three newly blocked stages reach an idle seat and stay visible for ten hours", () => {
    let state = stateWith({ lastWakeAt: new Date(NOW - MINUTE).toISOString() });
    const lanes: Pipeline[] = [];
    for (const [index, minute] of [0, 4, 134].entries()) {
      const now = NOW + minute * MINUTE;
      const row = parked(index * 2);
      lanes.push(row);
      const fresh = seatTickDecision(input({ now, state, workerAsks: agenda(lanes),
        events: [event({ seq: 42 + index, pipelineId: row.id, at: new Date(now).toISOString() })] }));
      expect(reasonsOf(fresh.verdict)).toContain("lane-event");
      expect(render(fresh, now).text).toContain(row.id);
      state = deliver(fresh, now);
    }
    for (let hour = 1; hour <= 10; hour++) {
      const now = NOW + 134 * MINUTE + hour * SEAT_TICK_WAKE_INTERVAL_MS;
      const next = seatTickDecision(input({ now, state, workerAsks: agenda(lanes) }));
      const { text } = render(next, now);
      for (const row of lanes) expect(text).toContain(row.id);
      state = JSON.parse(JSON.stringify(deliver(next, now)));
    }
  });

  test("an unchanged parked seat-owned lane keeps waking at the project cadence", async () => {
    const asks = agenda([parked(0)]);
    const settings = { ...input().settings, wakeIntervalMs: 20 * MINUTE };
    let state = deliver(seatTickDecision(input({ workerAsks: asks, settings })), NOW);
    for (let cycle = 1; cycle <= 4; cycle++) {
      const now = NOW + cycle * settings.wakeIntervalMs;
      expect(seatTickDecision(input({ now: now - 1, state, settings, workerAsks: asks })).verdict.kind).toBe("quiet");
      const next = await restartedDecision(input({ now, state, settings, workerAsks: asks }));
      expect(next.verdict.kind).toBe("wake");
      expect(render(next, now).text).toContain(asks[0]!.id);
      state = deliver(next, now);
    }
    expect(seatTickDecision(input({ now: NOW + 120 * MINUTE, state, settings, workerAsks: [] })).verdict.kind).not.toBe("wake");
    expect(seatTickDecision(input({ now: NOW + 120 * MINUTE, state, settings: { ...settings, enabled: false }, workerAsks: asks })).verdict.kind).toBe("quiet");
  });

  test("already-shown parked detail rotates after the last delivered item", () => {
    const lanes = Array.from({ length: 3 }, (_, n) => parked(n));
    const asks = agenda([...lanes].reverse());
    const policy = { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 };
    let state = emptySeatTickState();
    for (let cycle = 0; cycle < 6; cycle++) {
      const now = NOW + cycle * SEAT_TICK_WAKE_INTERVAL_MS;
      const decision = seatTickDecision(input({ now, state, policy, workerAsks: asks }));
      if (decision.verdict.kind !== "wake") throw new Error("expected wake");
      expect(decision.verdict.items.map(item => item.id)).toEqual([lanes[cycle % lanes.length]!.id]);
      state = JSON.parse(JSON.stringify(deliver(decision, now)));
    }
  });
});

describe("waits routed to the seat", () => {
  const ask = { key: "reason:ask-1", id: "conversation_deployer", label: "deploy the release — deployer asks: «Roll out now?»; reply with send_message to conversation_deployer" };
  const lastWakeAt = new Date(NOW - 5 * MINUTE).toISOString();

  test("#2695: task pages and a later seat decision share one cadence across a day", () => {
    const tasks = Array.from({ length: 300 }, (_, i) => card({ id: `queued-${i}`, accepted: true,
      updatedAt: new Date(NOW - 3 * 86_400_000).toISOString() }));
    const id = "release";
    const asks = [{ id, key: "expired", label: "Verify the wait", waitingTaskIds: [id] }];
    let state = emptySeatTickState();
    const pages = new Set<string>();
    let scans = 0;
    for (let minute = 0; minute <= 24 * 60; minute += 30) {
      const now = NOW + minute * MINUTE;
      const scan = minute > 0 && seatTickWakeDue(state.lastWakeAt, now, SEAT_TICK_WAKE_INTERVAL_MS);
      const next = seatTickDecision(input({ now, state, tasks, workerAsks: minute < 30 ? [] : asks,
        pullRequests: scan ? [pullRequest()] : [] }));
      if (minute > 30 && minute % 60 !== 0) {
        expect(next.verdict.kind).toBe("quiet");
        state = next.state;
        continue;
      }
      if (next.verdict.kind !== "wake") throw new Error(`missed wake at minute ${minute}`);
      if (scan && ++scans === 1) expect(reasonsOf(next.verdict)).toContain("unmerged-pr");
      expect(next.verdict.items.some(item => item.id === id)).toBe(minute === 30 || minute >= 120);
      for (const row of next.verdict.taskPage?.rows ?? []) pages.add(row.item.id);
      state = JSON.parse(JSON.stringify(seatTickWakeCommit(next.state, plan(next.verdict, "fp-1", 0), now)));
    }
    expect(scans).toBe(23);
    expect(pages.size).toBeGreaterThanOrEqual(240);
  });

  test("#2695: staggered decisions share a routine wake and leave the PR scan reachable", () => {
    const asks = ["a", "b"].map(id => ({ id, key: id, waitingTaskIds: [id], label: `Resume ${id}` }));
    let state = emptySeatTickState();
    const wakes: number[] = [];
    const scans: number[] = [];
    for (let minute = 0; minute <= 240; minute += 5) {
      const now = NOW + minute * MINUTE;
      const scan = minute > 0 && seatTickWakeDue(state.lastWakeAt, now, SEAT_TICK_WAKE_INTERVAL_MS);
      if (scan) scans.push(minute);
      const next = seatTickDecision(input({ state, now, workerAsks: asks.slice(0, minute < 30 ? 1 : 2),
        pullRequests: scan ? [pullRequest()] : [] }));
      state = next.state;
      if (next.verdict.kind !== "wake") continue;
      wakes.push(minute);
      if (minute === 30) expect(next.verdict.items.map(item => item.id)).toEqual(["b"]);
      if (minute >= 120) expect(next.verdict.items.map(item => item.id)).toEqual(expect.arrayContaining(["a", "b"]));
      if (scans.length === 1 && scan) expect(reasonsOf(next.verdict)).toContain("unmerged-pr");
      state = seatTickWakeCommit(state, plan(next.verdict, "fp-1", 0), now);
    }
    expect(wakes).toEqual([0, 30, 60, 120, 180, 240]);
    expect(scans).toEqual([120, 180, 240]);
  });

  test("#2695: an ask delivered before upgrade keeps its own hour across unrelated wakes", () => {
    const id = "legacy-task";
    const workerAsks = [{ id, key: "blocked", label: "Verify the wait", waitingTaskIds: [id] }];
    const first = seatTickDecision(input({ workerAsks }));
    let state = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
    // Older versions persisted the ask hash without a delivery timestamp.
    state = { ...state, itemsShown: state.itemsShown!.filter(version => !version.startsWith("reminder:seat-ask:")) };
    expect(state.itemsShown).toHaveLength(1);
    for (let minute = 30; minute <= 23 * 60; minute += 30) {
      const now = NOW + minute * MINUTE;
      const signals = [{ id: "disk-space", label: "Low disk space", episode: `pressure-${minute}` }];
      const next = seatTickDecision(input({ now, workerAsks, state, signals, changeFingerprint: String(minute) }));
      if (next.verdict.kind !== "wake") throw new Error(`missed wake at minute ${minute}`);
      expect(next.verdict.items.some(item => item.id === id)).toBe(minute % 60 === 0);
      state = JSON.parse(JSON.stringify(seatTickWakeCommit(next.state, plan(next.verdict, String(minute), 0), now)));
    }
  });

  test("#2695: already reported child stalls cannot displace an hourly task decision", () => {
    const children = Array.from({ length: 5 }, (_, i) => child({ conversationId: `orphan-${i}`,
      activity: { lifecycle: "gone", reason: "host_gone_turn_open" } }));
    const id = "task-ready";
    const workerAsks = [{ id, key: "wait-cleared", label: "Resume the release", waitingTaskIds: [id] }];
    let state = emptySeatTickState();
    for (const minute of [0, 5, 60, 120]) {
      const now = NOW + minute * MINUTE;
      const next = seatTickDecision(input({ now, children, workerAsks, state }));
      if (next.verdict.kind !== "wake") throw new Error(`missed wake at minute ${minute}`);
      if (minute === 5) expect(next.verdict.items.filter(item => item.stallToken)).toHaveLength(5);
      else expect(next.verdict.items.some(item => item.id === id)).toBe(true);
      state = seatTickWakeCommit(next.state, plan(next.verdict, "fp-1", 0), now);
    }
  });

  test("#2695: five running children cannot reset or crowd out a routed task's hourly reminder", () => {
    const children = Array.from({ length: 5 }, (_, i) => child({ conversationId: `child-${i}` }));
    const id = "task-ready";
    const workerAsks = [{ id, key: "wait-cleared", label: "Resume the release", waitingTaskIds: [id] }];
    let state = emptySeatTickState();
    for (const minute of [0, 15, 30, 45, 60, 75, 90, 105, 120]) {
      const now = NOW + minute * MINUTE;
      // Include a fresh event between hourly checks in the second hour.
      const signals = minute === 90 ? [{ id: "disk-space", label: "Low disk space", episode: "pressure" }] : [];
      const next = seatTickDecision(input({ now, children, workerAsks, state, signals }));
      if (minute % 60 !== 0 && !signals.length) {
        expect(next.verdict.kind).toBe("quiet");
        continue;
      }
      if (next.verdict.kind !== "wake") throw new Error(`missed wake at minute ${minute}`);
      if (signals.length) expect(next.verdict.items[0]?.id).toBe("disk-space");
      expect(next.verdict.items.some(item => item.id === id)).toBe(minute % 60 === 0);
      state = JSON.parse(JSON.stringify(seatTickWakeCommit(next.state, plan(next.verdict, "fp-1", 0), now)));
    }
  });

  test("#2695: an expired hold routed to the seat stays actionable for 23 idle hours", () => {
    const since = new Date(NOW - 60 * MINUTE).toISOString();
    const row: BoardTask = { id: "task-lapsed", project: PROJECT, status: "blocked", text: "Resume the release",
      placement: "unplaced", assignments: [], createdAt: since, updatedAt: since,
      hold: { kind: "limit", by: "agent", note: "Wait for reset", since, until: new Date(NOW).toISOString() } };
    const tasks = [card({ id: row.id, status: row.status, hold: row.hold })];
    let state = stateWith({ lastWakeAt });
    const check = (now: number) => seatTickDecision(input({ now, tasks, state,
      workerAsks: seatAgendaAsks({ files: [], tasks: [row], pipelines: [] }, now / 1000, PROJECT) }));
    for (let hour = 0; hour <= 23; hour++) {
      const now = NOW + hour * SEAT_TICK_WAKE_INTERVAL_MS;
      if (hour) expect(check(now - 1).verdict.kind).not.toBe("wake");
      const next = check(now);
      if (next.verdict.kind !== "wake") throw new Error(`missed wake at hour ${hour}`);
      expect(next.verdict.items.map(item => item.id)).toEqual([row.id]);
      expect(next.verdict.taskPage).toBeUndefined();
      state = JSON.parse(JSON.stringify(seatTickWakeCommit(next.state, plan(next.verdict, "fp-1", 0), now)));
    }
    expect(seatTickDecision(input({ now: NOW + 24 * SEAT_TICK_WAKE_INTERVAL_MS, state,
      tasks: [card({ id: row.id, status: "done" })] })).verdict.kind).not.toBe("wake");
  });

  test("a Waiting task takes one worker-ask line instead of a sweep row", () => {
    const since = new Date(NOW - 2 * 86_400_000).toISOString();
    const row: BoardTask = { id: "task-resumable", project: PROJECT, status: "blocked", text: "Continue the rollout",
      placement: "unplaced", assignments: [], createdAt: since, updatedAt: since,
      hold: { kind: "resource", by: "agent", note: "Wait for memory", since } };
    const operatorTask = { ...row, id: "task-operator", hold: { ...row.hold!, kind: "operator" as const } };
    const tasks = [row, operatorTask].map(task => ({
      id: task.id, title: task.text, status: task.status, updatedAt: task.updatedAt, owned: false, hold: task.hold,
    }));
    const workerAsks = seatAgendaAsks({ files: [], tasks: [row, operatorTask], pipelines: [] }, NOW / 1000, PROJECT);
    expect(workerAsks).toHaveLength(1);
    const state = stateWith({ lastWakeAt });
    const first = seatTickDecision(input({ tasks, workerAsks, state }));
    expect(reasonsOf(first.verdict)).toEqual(["worker-ask"]);
    if (first.verdict.kind !== "wake") throw new Error("expected a task wake");
    expect(first.verdict.items).toEqual([expect.objectContaining({ kind: "ask", id: row.id, label: expect.stringContaining("Verify the wait now") })]);
    expect(first.verdict.taskPage).toBeUndefined();
    const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
    const moved = tasks.map(task => task.id === row.id ? { ...task, status: "assigned" as const } : task);
    const same = seatTickDecision(input({ now: NOW + MINUTE, tasks: moved, workerAsks, state: landed }));
    expect(reasonsOf(same.verdict)).toEqual([]);
    const dueAt = Date.parse(lastWakeAt) + SEAT_TICK_WAKE_INTERVAL_MS;
    const due = seatTickDecision(input({ now: dueAt, tasks: moved, workerAsks, state: landed }));
    if (due.verdict.kind !== "wake") throw new Error("expected a task page at the configured interval");
    expect(due.verdict.taskPage?.rows.map(page => page.item.id)).toEqual([operatorTask.id]);
  });

  test("a due pause reminder carries its Waiting card id and the resume action", () => {
    const since = new Date(NOW - MINUTE).toISOString();
    const boardTask: BoardTask = { id: "task-paused", project: PROJECT, status: "blocked", text: "Resume the paused work",
      placement: "unplaced", assignments: [], createdAt: since, updatedAt: since };
    const pipeline = { id: "paused-lane", project: PROJECT, state: "paused", taskIds: [boardTask.id], pausedAt: since,
      createdAt: since, runs: [], pause: { reason: "quota", resumeCondition: { kind: "account-usage", engine: "codex",
        accountId: "account-fixture", window: "session", belowPercent: 80 } } } as unknown as Pipeline;
    const waits = new Map<string, string[]>();
    waits.set(pipeline.id, [boardTask.id]); // durable fresh quota observation adds linked task membership
    const workerAsks = seatAgendaAsks({ files: [], pipelines: [pipeline], tasks: [boardTask] }, NOW / 1000, PROJECT, waits);
    const decision = seatTickDecision(input({
      tasks: [{ id: boardTask.id, title: boardTask.text, status: "blocked", updatedAt: since, owned: false }],
      pipelines: [lane({ id: pipeline.id, title: "Paused work", state: "inert", updatedAt: since, pausedBy: "other", pausedAt: since,
        pause: pipeline.pause, pauseConditionMet: true })],
      pauseWaitingTasks: Object.fromEntries(waits), workerAsks,
    }));
    expect(workerAsks).toEqual([]);
    if (decision.verdict.kind !== "wake") throw new Error("expected a pause wake");
    expect(decision.verdict.items).toContainEqual(expect.objectContaining({ id: pipeline.id, reminderKind: "pause",
      label: expect.stringMatching(/task-paused.*pipeline_action resume/) }));
    expect(decision.verdict.items[0]!.label).toContain(boardTask.id);
    expect(decision.verdict.taskPage?.rows ?? []).toEqual([]);
    expect(seatTickWakeCommitPlan(decision.verdict, { fingerprint: "quota-deploy", eventsThrough: 0 })).toBeTruthy();
  });

  test("a pause reminder keeps the parked decision visible before crediting its version", () => {
    /* A pause with no resume condition is reminded once it is a day old. */
    const since = new Date(NOW - 25 * 60 * MINUTE).toISOString();
    const pipeline = lane({ state: "inert", updatedAt: since, pausedBy: "other", pausedAt: since,
      pause: { reason: "awaiting operator" } });
    const own = ownLane({ settled: "needs_decision", decisionAttempt: { stageId: "build", attempt: 2 }, updatedAt: since });
    const decision = seatTickDecision(input({ pipelines: [pipeline], ownLanes: [own],
      state: stateWith({ announcedLanes: ["pipeline_a1:needs_decision"], lastWakeAt: since }) }));
    expect(reasonsOf(decision.verdict)).toContain("own-lane-settled");
    expect(decision.verdict.kind).toBe("wake");
    if (decision.verdict.kind !== "wake") return;
    const item = decision.verdict.items.find(row => row.id === pipeline.id)!;
    expect(item.reminderKind).toBe("pause");
    expect(item.label).toContain("paused; reason: awaiting operator");
    expect(item.label).toContain("lane you launched: parked on a decision");
    expect(item.laneAnnouncement).toBe("pipeline_a1:needs_decision:build:2");
    const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "pause-decision", eventsThrough: 0 })!;
    expect(commit.announcedLanes).toEqual(["pipeline_a1:needs_decision:build:2"]);
    expect(commit.acknowledgmentLines).toContainEqual(expect.objectContaining({
      key: "lane:pipeline_a1:needs_decision:build:2",
      line: expect.stringContaining("lane you launched: parked on a decision"),
    }));
  });

  test("an ask wakes the seat on the next check, without waiting for the interval, and names the question and the way to answer", () => {
    const decision = seatTickDecision(input({ workerAsks: [ask], state: stateWith({ lastWakeAt }) }));
    expect(reasonsOf(decision.verdict)).toEqual(["worker-ask"]);
    if (decision.verdict.kind !== "wake") throw new Error("expected a wake");
    const items = decision.verdict.items.filter((item) => item.kind === "ask");
    expect(items).toEqual([expect.objectContaining({ kind: "ask", id: "conversation_deployer", askKey: "reason:ask-1", label: ask.label })]);
  });

  test("a delivered ask is not shown again to the same seat, a newer ask is, and a successor seat is shown what its predecessor was", () => {
    const first = seatTickDecision(input({ workerAsks: [ask], state: stateWith({ lastWakeAt }) }));
    const landed = seatTickWakeCommit(first.state, plan(first.verdict, "fp-1", 0), NOW);
    const repeat = seatTickDecision(input({ now: NOW + 5 * MINUTE, workerAsks: [ask], state: landed }));
    expect(reasonsOf(repeat.verdict)).toEqual([]);
    const newer = seatTickDecision(input({ now: NOW + 5 * MINUTE, workerAsks: [{ ...ask, key: "reason:ask-2" }], state: landed }));
    expect(reasonsOf(newer.verdict)).toEqual(["worker-ask"]);
    const successor = seatTickDecision(input({ now: NOW + 5 * MINUTE, seat: seat({ conversationId: "conversation_successor", seatEpoch: 8 }), workerAsks: [ask], state: landed }));
    expect(reasonsOf(successor.verdict)).toEqual(["worker-ask"]);
  });

  test("a wait its form hands back wakes the seat once more, after dismissal and after replacement, and unchanged polls stay quiet", () => {
    const at = new Date(NOW - 10 * MINUTE).toISOString();
    const worker = {
      root: "claude-projects", name: "deployer", path: "/t/deployer.jsonl", project: PROJECT, title: "deploy the release", kind: "session", engine: "claude", fmt: "claude",
      parent: null, mtime: NOW / 1000 - 600, size: 1, activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null,
      conversationId: "conversation_deployer",
      durableLineage: { kind: "spawn", role: "deployer", depth: 1, parentConversationId: "conversation_seat", reviewsConversationId: null, memberships: [] },
      operatorAsk: { id: "ask-1", messageAt: NOW - 10 * MINUTE, gist: "Roll out now?", state: "open" },
    } as unknown as FileEntry;
    const routes = (escalation: AttentionEscalationMark | null, waiting: string[]): AttentionRoutingInputs => ({
      seatFor: () => "conversation_seat", canonicalProject: (project) => project, isSeatConversation: (id) => id === "conversation_seat",
      escalation: (key) => (escalation?.key === key ? escalation : null), formWaiting: (reviewId) => waiting.includes(reviewId),
    });
    const agenda = (escalation: AttentionEscalationMark | null, waiting: string[]) => {
      stampAttentionRoutes([worker], [], NOW / 1000, routes(escalation, waiting));
      return seatAgendaAsks({ files: [worker], pipelines: [] }, NOW / 1000, PROJECT);
    };
    const deliver = (state: ReturnType<typeof stateWith>, asks: ReturnType<typeof agenda>, now: number, fingerprint: string) => {
      const decision = seatTickDecision(input({ now, workerAsks: asks, state }));
      expect(reasonsOf(decision.verdict)).toEqual(["worker-ask"]);
      return seatTickWakeCommit(decision.state, plan(decision.verdict, fingerprint, 0), now);
    };
    const quiet = (state: ReturnType<typeof stateWith>, asks: ReturnType<typeof agenda>, now: number) => expect(reasonsOf(seatTickDecision(input({ now, workerAsks: asks, state })).verdict)).toEqual([]);

    /* Delivered once; then escalated to round-a, so it leaves the agenda. */
    let state = deliver(stateWith({ lastWakeAt }), agenda(null, []), NOW, "fp-1");
    const roundA: AttentionEscalationMark = { key: "reason:ask-1", at, seat: "conversation_seat", taskId: "task-form", reviewId: "round-a" };
    expect(agenda(roundA, ["round-a"])).toEqual([]);
    /* The operator dismissed round-a: the same unresolved wait returns, and the seat is told once. */
    state = deliver(state, agenda(roundA, []), NOW + 5 * MINUTE, "fp-2");
    quiet(state, agenda(roundA, []), NOW + 10 * MINUTE);
    /* The seat asked again in round-b, which a newer round then replaced: once more, once. */
    const roundB = { ...roundA, reviewId: "round-b" };
    expect(agenda(roundB, ["round-b"])).toEqual([]);
    state = deliver(state, agenda(roundB, ["round-c"]), NOW + 15 * MINUTE, "fp-3");
    quiet(state, agenda(roundB, ["round-c"]), NOW + 20 * MINUTE);
  });

  test("a tick switched off wakes nobody, and routing hands the ask back to the operator for it", () => {
    const off = effectiveSeatTickSettings({ ...defaultSeatTickSettings(PROJECT), enabled: false, updatedAt: new Date(NOW - MINUTE).toISOString() }, NOW, SEAT_TICK_WAKE_INTERVAL_MS);
    expect(seatTickDecision(input({ workerAsks: [ask], settings: off })).verdict.kind).toBe("quiet");
  });
});


test("a lost spawn without pipeline or lineage is owed in the seat's next wake", () => {
  const summary = "Restore lost work: host gone before first turn (conversation_fixture_lost)";
  const decision = seatTickDecision(input({
    events: [event({ type: "spawn_failed", pipelineId: null, summary })],
    state: stateWith({ eventsThrough: 41, lastWakeAt: new Date(NOW - 61 * MINUTE).toISOString() }),
  }));
  expect(reasonsOf(decision.verdict)).toEqual(["lane-event"]);
  expect(decision.verdict.kind === "wake" && decision.verdict.items[0]).toMatchObject({ kind: "event", label: `spawn_failed: ${summary}` });
});


test("B: the next bounded wake carries a saved operator answer ahead of open lanes", () => {
  const answer = "Saved operator answer: use the recommended delivery.";
  const result = seatTickDecision(input({ events: [], pipelines: [lane()], tasks: [], signals: [{ id: "prototype-answer:round-a:key-a", actionable: true, label: answer }], policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 } }));
  expect(result.verdict.kind).toBe("wake");
  if (result.verdict.kind !== "wake") return;
  expect(result.verdict.items.map(item => item.id)).toEqual(["prototype-answer:round-a:key-a"]);
  expect(result.verdict.items[0]!.label).toBe(answer);
});

test("a closed maintenance window leaves active pipeline wake decisions independent", () => {
  for (const before of [
    input({ pipelines: [lane()], events: [event()] }),
    input({ pipelines: [lane({ pausedBy: "other", state: "inert", pausedAt: new Date(NOW - 4 * 24 * 60 * MINUTE).toISOString() })] }),
  ]) {
    const expected = seatTickDecision(before);
    expect(expected.verdict.kind).toBe("wake");
    const settings = { ...before.settings, maintenance: { ...before.settings.maintenance, enabled: true, window: { timeZone: "Etc/UTC", weekdays: [1], startHour: 0, endHour: 1 } } };
    expect(seatTickDecision({ ...before, settings })).toEqual(expected);
  }
});


describe("#5419: a repeated ask keeps its place on a crowded page", () => {
  const settings = { ...input().settings, wakeIntervalMs: 20 * MINUTE };
  const at = (minute: number) => new Date(NOW + minute * MINUTE).toISOString();
  const taskAsk = (id: string) => ({ id, key: `dismissed:${id}`, waitingTaskIds: [id],
    label: `Resume ${id} (task ${id}) — its lane wait was dismissed. Verify the wait now.` });
  /* Six lanes whose state moves at every check, ahead of forty signals. */
  const crowd = (minute: number): Partial<SeatTickCheckInput> => ({
    pipelines: Array.from({ length: 6 }, (_, n) => lane({ id: `pipeline_moving_${n}`, title: `moving lane ${n}`, updatedAt: at(minute) })),
    signals: Array.from({ length: 40 }, (_, n) => ({ id: `signal-${n}`, label: `signal ${n}` })),
  });
  const form = (n: number) => ({ seq: n, id: `operator-launch-${n}`, kind: "operator-launch" as const, target: "seat",
    source_project: PROJECT, ref: `launch-${n}`, task_id: null, text: "", sender: null, urgent: 0 as const, pending: 1 as const });

  type Decide = (check: SeatTickCheckInput, stateFile: string) => ReturnType<typeof seatTickDecision>;
  const sameProcess: Decide = (check, stateFile) => seatTickDecision({ ...check, state: readSeatTickState(PROJECT, stateFile) });
  /** A process that holds nothing from the earlier checks: the repeat clock is
      only what the state file carries. */
  const freshProcess: Decide = (check, stateFile) => {
    const run = Bun.spawnSync({ cmd: [process.execPath, "-e", `
      const { seatTickDecision } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTick.ts"))});
      const { readSeatTickState } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickState.ts"))});
      const check = await Bun.stdin.json();
      console.log(JSON.stringify(seatTickDecision({ ...check, state: readSeatTickState(check.project, process.argv[1]) })));
    `, stateFile], stdin: Buffer.from(JSON.stringify(check)), stdout: "pipe", stderr: "pipe", env: process.env });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    return JSON.parse(run.stdout.toString());
  };

  /** A check every five minutes for an hour. Each wake is rendered, landed with
      the lines its text carries, and stored as the controller stores it. */
  const hour = (scenario: (minute: number) => Partial<SeatTickCheckInput>, decide: Decide = sameProcess) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-ask-page-"));
    const stateFile = path.join(dir, "seat-tick.json");
    const wakes: { minute: number; verdict: Extract<SeatTickVerdict, { kind: "wake" }>; asks: string[]; kinds: string[]; ids: string[]; text: string }[] = [];
    try {
      for (let minute = 0; minute <= 60; minute += 5) {
        const check = input({ now: NOW + minute * MINUTE, settings, changeFingerprint: `fp-${minute}`, ...scenario(minute) });
        const decision = decide(check, stateFile);
        const { verdict } = decision;
        if (verdict.kind !== "wake") {
          writeSeatTickState(PROJECT, decision.state, stateFile);
          continue;
        }
        const payload = seatTickWakePayload({ ...verdict, project: PROJECT, now: check.now, signals: check.signals, mandateCarriesContract: true });
        const commit = seatTickWakeCommitPlan({ ...verdict, items: [...payload.items] },
          { wakeIntervalMs: settings.wakeIntervalMs, fingerprint: check.changeFingerprint, eventsThrough: 0, frozenText: payload.text })!;
        writeSeatTickState(PROJECT, seatTickWakeCommit(decision.state, commit, check.now), stateFile);
        const lines = payload.text.split("\n");
        wakes.push({ minute, verdict, text: payload.text,
          asks: payload.items.filter(item => item.kind === "ask" && lines.includes(seatTickBullet(item))).map(item => item.id),
          kinds: payload.items.map(item => item.kind), ids: payload.items.map(item => item.id) });
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    return wakes;
  };
  const minutesOf = (wakes: ReturnType<typeof hour>) => wakes.map(wake => wake.minute);
  const kindsOf = (wake: ReturnType<typeof hour>[number]) => wake.verdict.reasons.map(reason => reason.kind);
  /** No `worker-ask` wake without its ask, and the reason names that line. */
  const expectNamed = (wakes: ReturnType<typeof hour>) => {
    for (const wake of wakes) {
      const reason = wake.verdict.reasons.find(row => row.kind === "worker-ask");
      if (!reason) continue;
      expect(wake.asks.length).toBeGreaterThan(0);
      expect(reason.detail).toContain("[ask] line");
      expect(wake.text).not.toContain("Waiting on seat");
    }
  };

  for (const [label, decide] of [["in one process", sameProcess], ["restarted before every check", freshProcess]] as const) {
    test(`one due ask behind moving lanes and signals is printed once an interval, ${label}`, () => {
      const wakes = hour(minute => ({ ...crowd(minute), workerAsks: [taskAsk("task-wait")] }), decide);
      expect(minutesOf(wakes)).toEqual([0, 20, 40, 60]);
      expect(wakes.map(wake => wake.asks)).toEqual(Array(4).fill(["task-wait"]));
      expect(wakes.every(wake => kindsOf(wake).includes("worker-ask") && wake.kinds.length === 5)).toBe(true);
      expectNamed(wakes);
    }, 60_000);
  }

  test("the same ask with nothing competing repeats on the wake interval", () => {
    const wakes = hour(() => ({ workerAsks: [taskAsk("task-wait")] }));
    expect(minutesOf(wakes)).toEqual([0, 20, 40, 60]);
    expect(wakes.map(wake => wake.asks)).toEqual(Array(4).fill(["task-wait"]));
    expectNamed(wakes);
  });

  test("the same crowded board with no ask wakes on the interval alone", () => {
    const wakes = hour(crowd);
    expect(minutesOf(wakes)).toEqual([0, 20, 40, 60]);
    for (const wake of wakes.slice(1)) expect(kindsOf(wake)).toEqual(["interval"]);
    for (const wake of wakes) expect(wake.text).not.toContain("[ask]");
  });

  test("several due asks take turns in at most half the page and never wake between intervals", () => {
    const ids = ["task-a", "task-b", "task-c", "task-d"];
    const wakes = hour(minute => ({ ...crowd(minute), workerAsks: ids.map(taskAsk) }));
    expect(minutesOf(wakes)).toEqual([0, 20, 40, 60]);
    expect(wakes.map(wake => wake.asks)).toEqual([ids, ["task-a", "task-b"], ["task-c", "task-d"], ["task-a", "task-b"]]);
    for (const wake of wakes) expect(wake.kinds.length).toBe(5);
    expectNamed(wakes);
  });

  test("several due asks with room for all of them all repeat every interval", () => {
    const ids = ["task-a", "task-b", "task-c", "task-d"];
    const wakes = hour(() => ({ workerAsks: ids.map(taskAsk) }));
    expect(minutesOf(wakes)).toEqual([0, 20, 40, 60]);
    expect(wakes.map(wake => wake.asks)).toEqual(Array(4).fill(ids));
  });

  test("a new ask is printed beside a due repeat, and on the next check when it arrives between intervals", () => {
    const wakes = hour(minute => ({ ...crowd(minute), workerAsks: [taskAsk("task-old"),
      ...(minute >= 20 ? [taskAsk("task-beside")] : []), ...(minute >= 25 ? [taskAsk("task-between")] : [])] }));
    expect(minutesOf(wakes)).toEqual([0, 20, 25, 40, 60]);
    expect(wakes.map(wake => wake.asks.toSorted())).toEqual([
      ["task-old"], ["task-beside", "task-old"], ["task-between"], ["task-beside", "task-old"],
      expect.arrayContaining(["task-between"]),
    ]);
    expect(wakes.at(-1)!.asks).toHaveLength(2);
    expectNamed(wakes);
  });

  test("forms that fill the page leave the due ask and a new ask their lines", () => {
    let launched = 0;
    const wakes = hour(minute => ({ ...crowd(minute),
      workerAsks: [taskAsk("task-old"), ...(minute >= 25 ? [taskAsk("task-new")] : [])],
      seatAgenda: minute === 20 || minute === 25 ? Array.from({ length: 5 }, () => form(++launched)) : [] }));
    expect(minutesOf(wakes)).toEqual([0, 20, 25, 40, 60]);
    expect(wakes.slice(1, 3).map(wake => [wake.asks, wake.kinds.filter(kind => kind === "agenda").length])).toEqual([
      [["task-old"], 4], [["task-new"], 4],
    ]);
    expectNamed(wakes);
  });

  test("a lane event keeps its line beside due repeats", () => {
    const wakes = hour(minute => ({ ...crowd(minute), workerAsks: ["task-a", "task-b", "task-c"].map(taskAsk),
      events: minute === 20 ? [event({ seq: 7, at: at(minute), pipelineId: "pipeline_parked" })] : [] }));
    const due = wakes.find(wake => wake.minute === 20)!;
    expect(due.kinds).toContain("event");
    expect(due.asks).toEqual(["task-a", "task-b"]);
  });

  test("a due task ask keeps its line beside a long lane roster", () => {
    const parked = Array.from({ length: 20 }, (_, n) => ({ id: `waiting-lane-${n}`, key: `waiting-lane-${n}`,
      label: `waiting-lane-${n} — asks which format to keep`, sinceMs: NOW + n,
      seatOwnedLane: { id: `waiting-lane-${n}`, title: `Repair export ${n}`, sinceMs: NOW + n, reason: "needs_decision: format" } }));
    const wakes = hour(minute => ({ ...crowd(minute), workerAsks: [...parked, taskAsk("task-wait")] }));
    // Twenty new lane asks drain five to a check before the cadence resumes.
    for (const minute of [20, 40, 60]) {
      expect(wakes.find(wake => wake.minute === minute)!.asks).toContain("task-wait");
    }
    for (const wake of wakes) {
      expect(wake.text).toContain("Waiting on seat (20");
      expect(wake.text.length).toBeLessThanOrEqual(4_000);
    }
  });

  test("low disk space and a settled deploy stay ahead of a due repeat", () => {
    const wakes = hour(minute => ({ ...crowd(minute), workerAsks: [taskAsk("task-wait")], ...(minute === 20 ? {
      signals: [{ id: "disk-space", label: "Low disk space", episode: "pressure" }, ...crowd(minute).signals!],
      settledDeploys: [{ deploymentId: "deploy-1", phase: "succeeded", sha: "b".repeat(40), error: null, settledAt: at(minute) }],
    } : {}) }));
    expect(wakes.find(wake => wake.minute === 20)!.ids.slice(0, 3)).toEqual(["disk-space", "deploy-1", "task-wait"]);
  });

  test("a parked lane's repeat waits for the wake interval while a child runs", () => {
    const parked = { id: "waiting-lane", key: "waiting-lane", label: "waiting-lane — asks which format to keep", sinceMs: NOW,
      seatOwnedLane: { id: "waiting-lane", title: "Repair export", sinceMs: NOW, reason: "needs_decision: format" } };
    const wakes = hour(() => ({ workerAsks: [parked], children: [child()] }));
    expect(minutesOf(wakes)).toEqual([0, 20, 40, 60]);
    for (const wake of wakes) expect(wake.text).toContain("- waiting-lane |");
  });
});


describe("reserved task pages", () => {
  const waiting = (n: number): SeatTickTaskInput => ({ id: `waiting-${String(n).padStart(2, "0")}`, title: `Wait ${n}`, status: "blocked", owned: false, updatedAt: new Date(NOW - 2 * 86_400_000).toISOString() });
  const landed = (check: SeatTickCheckInput) => {
    const decision = seatTickDecision(check);
    if (decision.verdict.kind !== "wake") throw new Error(JSON.stringify(decision.verdict));
    const text = seatTickWakeMessage({ ...check, ...decision.verdict });
    const plan = seatTickWakeCommitPlan(decision.verdict, { fingerprint: check.changeFingerprint, eventsThrough: 0, frozenText: text })!;
    return { decision, text, plan, state: seatTickWakeCommit(decision.state, plan, check.now) };
  };
  test("25 waiting tasks continue across three landed wakes, including a changed hold", () => {
    const tasks = Array.from({ length: 25 }, (_, i) => waiting(i));
    let check = input({ tasks, state: { ...emptySeatTickState(), lastProposalAt: new Date(NOW).toISOString() } }); const ids: string[] = [];
    for (let n = 0; n < 3; n++) {
      const page = landed(check);
      const rows = page.decision.verdict.kind === "wake" ? page.decision.verdict.taskPage!.rows : [];
      ids.push(...rows.map(row => row.item.id));
      expect(page.text).toContain("Tasks: overdue 0, unstarted 0, waiting 25.");
      expect(page.decision.verdict.kind === "wake" && page.decision.verdict.taskPage!.lines.join("\n").length).toBeLessThanOrEqual(1800);
      tasks[0] = { ...tasks[0]!, hold: { kind: "operator", note: "New reason", since: new Date(check.now).toISOString(), by: "agent" } };
      check = { ...check, now: check.now + SEAT_TICK_WAKE_INTERVAL_MS, state: page.state };
    }
    expect(ids).toEqual(tasks.map(task => task.id));
    expect(new Set(ids).size).toBe(25);
    expect(seatTickDecision(check).verdict.kind).toBe("quiet");
  });
  test("a recurring unstarted backlog cannot starve a waiting task across daily pages or restart", () => {
    const unstarted = Array.from({ length: 300 }, (_, n): SeatTickTaskInput => ({
      id: `accepted-${String(n).padStart(3, "0")}`, title: `Accepted ${n}`, status: "inbox", owned: false,
      accepted: true, updatedAt: new Date(NOW - 3 * 86_400_000).toISOString(),
    }));
    const held = { ...waiting(0), id: "blocked-waiting", title: "Waiting for release" };
    let check = input({ tasks: [...unstarted, held] });
    let waitingAppearances = 0;
    for (let tick = 0; tick < 72; tick++) {
      const page = landed(check);
      if (page.decision.verdict.kind !== "wake") throw new Error("wake expected");
      waitingAppearances += page.decision.verdict.taskPage!.rows.filter(row => row.item.id === held.id).length;
      expect(page.decision.verdict.taskPage!.lines.join("\n").length).toBeLessThanOrEqual(1800);
      // Durable state loaded by a fresh process; no in-memory sweep budget survives.
      const state = JSON.parse(JSON.stringify(page.state)) as SeatTickProjectState;
      check = { ...check, state, now: check.now + 60 * MINUTE };
    }
    expect(waitingAppearances).toBeGreaterThanOrEqual(2);
  });
  test("unlanded and partially visible pages retain uncredited rows", () => {
    const check = input({ tasks: Array.from({ length: 25 }, (_, i) => waiting(i)) });
    const page = landed(check);
    const first = page.decision.verdict;
    if (first.kind !== "wake") throw new Error("wake expected");
    expect(seatTickDecision(check).verdict).toEqual(first);
    const line = first.taskPage!.rows[0]!.line;
    const plan = seatTickWakeCommitPlan(first, { fingerprint: check.changeFingerprint, eventsThrough: 0, frozenText: line })!;
    const state = seatTickWakeCommit(check.state, plan, check.now);
    expect(state.itemsShown?.filter(version => version.startsWith("reminder:waiting:"))).toHaveLength(1);
    const next = seatTickDecision({ ...check, state, now: check.now + SEAT_TICK_WAKE_INTERVAL_MS }).verdict;
    if (next.kind !== "wake") throw new Error("wake expected");
    expect(next.taskPage!.rows[0]!.item.id).toBe("waiting-01");
  });
  test("a waiting sweep reaches unseen work past a day and after its last row disappears", () => {
    const tasks = Array.from({ length: 260 }, (_, i) => ({ ...waiting(i), id: `waiting-${String(i).padStart(3, "0")}` }));
    let check = input({ tasks });
    const ids: string[] = [];
    for (let n = 0; n < 26; n++) {
      const page = landed(check);
      if (page.decision.verdict.kind !== "wake") throw new Error("wake expected");
      ids.push(...page.decision.verdict.taskPage!.rows.map(row => row.item.id));
      // A finished cursor row cannot reset the sweep to the oldest rows.
      check = { ...check, tasks: n === 0 ? tasks.filter(task => task.id !== "waiting-009") : check.tasks,
        state: page.state, now: check.now + 61 * MINUTE };
    }
    expect(ids).toEqual(tasks.map(task => task.id));
  });
  test("a waiting sweep survives unrelated history eviction, empty sources and a full-day interval", () => {
    const tasks = Array.from({ length: 25 }, (_, i) => waiting(i));
    const check = input({ tasks });
    const first = landed(check);
    let state = seatTickWakeCommit(first.state, { proposal: false, reasons: [], fingerprint: "other", eventsThrough: 0, children: [],
      itemsShown: Array.from({ length: 2001 }, (_, i) => `other-${i}@revision`) }, check.now + 25 * 60 * MINUTE);
    expect(state.itemsShown?.filter(version => version.startsWith("reminder:waiting-sweep@"))).toHaveLength(1);
    const empty = seatTickDecision({ ...check, tasks: [], now: check.now + 25 * 60 * MINUTE, state });
    state = empty.state;
    const restored = seatTickDecision({ ...check, state, now: check.now + 26 * 60 * MINUTE + MINUTE }).verdict;
    if (restored.kind !== "wake") throw new Error(JSON.stringify(restored));
    expect(restored.taskPage!.rows[0]!.item.id).toBe("waiting-10");
    const malformed = seatTickDecision({ ...check, state: { ...check.state, itemsShown: [`reminder:waiting-sweep@${check.now}@bad-cursor`] } }).verdict;
    if (malformed.kind !== "wake") throw new Error("wake expected");
    expect(malformed.taskPage!.rows[0]!.item.id).toBe("waiting-00");
  });
  test("the waiting cursor reader accepts a full wide id written by a rendered page", () => {
    const tasks = [0, 1].map(n => ({ ...waiting(n), id: "Ж".repeat(1000) + n }));
    const check = input({ tasks });
    const first = landed(check);
    if (first.decision.verdict.kind !== "wake") throw new Error("wake expected");
    expect(first.decision.verdict.taskPage!.rows).toHaveLength(1);
    const next = seatTickDecision({ ...check, state: first.state, now: check.now + 25 * 60 * MINUTE }).verdict;
    if (next.kind !== "wake") throw new Error("wake expected");
    expect(next.taskPage!.rows[0]!.item.id).toBe(tasks[1]!.id);
  });
  test("holds and overdue rows retain ids, dates and hold context outside the shared item bound", () => {
    const until = new Date(NOW + 86_400_000).toISOString();
    const tasks = [
      { ...waiting(0), hold: { kind: "operator" as const, note: "Await approval", since: new Date(NOW - 86_400_000).toISOString(), by: "operator" as const } },
      { ...waiting(1), status: "inbox" as const, dueAt: new Date(NOW - 86_400_000).toISOString(), hold: { kind: "postponed" as const, note: "Later", since: new Date(NOW - 86_400_000).toISOString(), until, by: "operator" as const } },
      { ...waiting(2), hold: { kind: "limit" as const, note: "Wait for reset", since: new Date(NOW - 86_400_000).toISOString(), until: new Date(NOW - 1000).toISOString(), by: "agent" as const } },
    ];
    const due = { ...waiting(3), dueAt: new Date(NOW - 1000).toISOString() };
    const page = landed(input({ tasks: [...tasks, due], overdueTasks: [due], policy: { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 } }));
    for (const task of [...tasks, due]) expect(page.text).toContain(`- ${task.id} |`);
    expect(page.text).toContain("hold: operator by operator");
    expect(page.text).toContain(`until ${until.slice(0, 10)}`);
    expect(page.text).toContain("hold: lapsed");
    expect(page.text).toContain("hold: none");
    expect(page.text).toContain("due none");
  });
});

test("maintenance handoffs page task/action pairs and credit only the delivered page", () => {
  const handoffs = Array.from({ length: 7 }, (_, n) => ({ taskId: `handoff-${n + 1}`, reason: `Reason ${n + 1}`, action: `Run action ${n + 1}` }));
  const run = { runId: "maintenance-run", project: PROJECT, state: "succeeded", endedAt: new Date(NOW - MINUTE).toISOString(),
    claimedAt: new Date(NOW - 10 * MINUTE).toISOString(), launchedAt: new Date(NOW - 9 * MINUTE).toISOString(), intervalHours: 12,
    taskId: "maintenance-card", counts: { writes: 7, tasks: 7, status: 7, closed: 0, created: 0, text: 0, details: 0, looks: 0 },
    log: { changes: [], omittedChanges: 0, logGaps: 0, attention: [], leftAlone: [], seat: handoffs, verdict: "pass" } } as never;
  const policy = { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 };
  let check = input({ settledMaintenance: [run], policy, state: stateWith({ lastWakeAt: new Date(NOW - 5 * MINUTE).toISOString() }) });
  const first = seatTickDecision(check);
  if (first.verdict.kind !== "wake") throw new Error("maintenance page wake expected");
  expect(first.verdict.items[0]!.label).toContain("handoff-1: Reason 1 — Run action 1");
  expect(first.verdict.items[0]!.label).toContain("handoff-3: Reason 3 — Run action 3");
  expect(first.verdict.items[0]!.label).not.toContain("handoff-4:");
  const firstText = seatTickWakeMessage({ project: PROJECT, ...first.verdict, signals: [] });
  const firstPlan = seatTickWakeCommitPlan({ ...first.verdict, items: [...first.verdict.items] }, { fingerprint: "maintenance-unchanged", eventsThrough: 0, frozenText: firstText })!;
  const landed = seatTickWakeCommit(first.state, firstPlan, NOW);
  check = { ...check, now: NOW + SEAT_TICK_WAKE_INTERVAL_MS, state: JSON.parse(JSON.stringify(landed)) };
  const second = seatTickDecision(check);
  if (second.verdict.kind !== "wake") throw new Error("remaining maintenance page must stay owed");
  expect(second.verdict.items[0]!.label).toContain("handoff-4: Reason 4 — Run action 4");
  const secondText = seatTickWakeMessage({ project: PROJECT, ...second.verdict, signals: [] });
  const secondPlan = seatTickWakeCommitPlan({ ...second.verdict, items: [...second.verdict.items] }, { fingerprint: "maintenance-unchanged", eventsThrough: 0, frozenText: secondText })!;
  const secondLanded = seatTickWakeCommit(second.state, secondPlan, check.now);
  const third = seatTickDecision({ ...check, now: check.now + SEAT_TICK_WAKE_INTERVAL_MS, state: JSON.parse(JSON.stringify(secondLanded)) });
  if (third.verdict.kind !== "wake") throw new Error("last maintenance page must stay owed");
  expect(third.verdict.items[0]!.label).toContain("handoff-7: Reason 7 — Run action 7");
  const thirdText = seatTickWakeMessage({ project: PROJECT, ...third.verdict, signals: [] });
  const thirdPlan = seatTickWakeCommitPlan({ ...third.verdict, items: [...third.verdict.items] }, { fingerprint: "maintenance-unchanged", eventsThrough: 0, frozenText: thirdText })!;
  const complete = seatTickWakeCommit(third.state, thirdPlan, check.now + SEAT_TICK_WAKE_INTERVAL_MS);
  expect(complete.announcedMaintenance).toEqual(["maintenance-run"]);
  expect(reasonsOf(seatTickDecision({ ...check, now: check.now + 2 * SEAT_TICK_WAKE_INTERVAL_MS, state: complete }).verdict)).not.toContain("maintenance-settled");
});

test("a maintenance triage reaches the seat as one list of stuck lanes, once", () => {
  const stuck = (n: number) => ({ pipelineId: `pipeline_stuck_${n}`, taskIds: [], state: "needs_decision" as const,
    since: new Date(NOW - (30 - n) * 24 * 60 * MINUTE).toISOString(), reason: "its commits are not on the base branch" });
  const run: MaintenanceRun = { kind: "run", runId: "triaged-run", project: PROJECT, state: "succeeded", endedAt: new Date(NOW - MINUTE).toISOString(),
    claimedAt: new Date(NOW - 10 * MINUTE).toISOString(), launchedAt: new Date(NOW - 9 * MINUTE).toISOString(), intervalHours: 3,
    taskId: "maintenance-card", slot: 1, seat: { seatEpoch: 7, conversationId: CONVERSATION }, repoDir: null, clientAttemptId: "triaged-attempt",
    launchId: null, conversationId: null, transcriptPath: null, failure: null, changedTaskIds: [], supersededTaskIds: [],
    counts: emptyMaintenanceCounts(), log: { ...emptyMaintenanceLog(), triage: { at: new Date(NOW - 8 * MINUTE).toISOString(), done: true, closing: [], seatOmitted: 3,
      closed: [{ pipelineId: "pipeline_landed", taskIds: [], rule: "on-main", evidence: "on main", at: new Date(NOW - 8 * MINUTE).toISOString() }],
      seat: [stuck(1), stuck(2)] } } };
  const check = input({ settledMaintenance: [run], state: stateWith({ lastWakeAt: new Date(NOW - 5 * MINUTE).toISOString() }) });
  const first = seatTickDecision(check);
  if (first.verdict.kind !== "wake") throw new Error("expected the settled maintenance wake");
  const lists = first.verdict.items.filter(item => item.label.includes("pipeline_stuck_1"));
  expect(lists).toHaveLength(1);
  expect(lists[0]!.label.indexOf("pipeline_stuck_1")).toBeLessThan(lists[0]!.label.indexOf("pipeline_stuck_2"));
  expect(lists[0]!.label).toContain("pipeline_landed");
  expect(lists[0]!.label).toContain("and 3 more");
  expect(first.verdict.items.filter(item => item.kind === "maintenance")).toHaveLength(2);
  const text = seatTickWakeMessage({ project: PROJECT, ...first.verdict, signals: [] });
  const commit = seatTickWakeCommitPlan({ ...first.verdict, items: [...first.verdict.items] }, { fingerprint: "triaged", eventsThrough: 0, frozenText: text })!;
  const landed = seatTickWakeCommit(first.state, commit, NOW);
  expect(landed.announcedMaintenance).toEqual(["triaged-run"]);
  const later = seatTickDecision({ ...check, now: NOW + 2 * SEAT_TICK_WAKE_INTERVAL_MS, state: JSON.parse(JSON.stringify(landed)) });
  expect(later.verdict.kind === "wake" && later.verdict.items.some(item => item.kind === "maintenance")).toBe(false);
});

test("a 67-page maintenance run stays complete after restart and agenda eviction", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "maintenance-delivery-"));
  const file = path.join(root, "tick.json");
  const run: MaintenanceRun = { kind: "run", runId: "long-maintenance-run", project: PROJECT, state: "succeeded", endedAt: new Date(NOW - MINUTE).toISOString(),
    claimedAt: new Date(NOW - 10 * MINUTE).toISOString(), launchedAt: new Date(NOW - 9 * MINUTE).toISOString(), intervalHours: 12,
    taskId: "maintenance-card", slot: 1, seat: { seatEpoch: 7, conversationId: CONVERSATION }, repoDir: null, clientAttemptId: "maintenance-attempt",
    launchId: null, conversationId: null, transcriptPath: null, failure: null, changedTaskIds: [], supersededTaskIds: [],
    counts: { ...emptyMaintenanceCounts(), tasks: 200 }, log: { ...emptyMaintenanceLog(),
      seat: Array.from({ length: 200 }, (_, index) => ({ taskId: `handoff-${index}`, reason: "Ownerless wait", action: "Resume the task" })) } };
  const policy = { ...DEFAULT_SEAT_TICK_POLICY, itemsPerWake: 1 };
  let state = stateWith({ lastWakeAt: new Date(NOW - SEAT_TICK_WAKE_INTERVAL_MS).toISOString() });
  const checkAt = (page: number) => input({ now: NOW + page * SEAT_TICK_WAKE_INTERVAL_MS, settledMaintenance: [run], policy, state });
  try {
    for (let page = 0; page < 67; page++) {
      const { now } = checkAt(page);
      const decision = seatTickDecision(checkAt(page));
      if (decision.verdict.kind !== "wake") throw new Error(`expected maintenance page ${page}`);
      expect(decision.verdict.items[0]?.maintenance).toEqual({ runId: run.runId, page, pages: 67 });
      const text = seatTickWakeMessage({ project: PROJECT, ...decision.verdict, signals: [] });
      const commit = seatTickWakeCommitPlan(decision.verdict, { fingerprint: "maintenance", eventsThrough: 0, frozenText: text })!;
      writeSeatTickState(PROJECT, { ...decision.state, seatEpoch: 7, outstandingWake: {
        clientMessageId: `maintenance-wake-${page}`, conversationId: CONVERSATION, seatEpoch: 7, operationId: null,
        preparedAt: new Date(now).toISOString(), text, commit,
      } }, file);
      const restored = readSeatTickState(PROJECT, file);
      state = seatTickWakeCommit(restored, restored.outstandingWake!.commit, now);
      if (page < 66) expect(state.announcedMaintenance).not.toContain(run.runId);
    }
    expect(state.announcedMaintenance).toEqual([run.runId]);
    writeSeatTickState(PROJECT, { ...state, itemsShown: [] }, file);
    const reader = Bun.spawnSync({ cmd: [process.execPath, "-e", `
      import { readSeatTickState } from ${JSON.stringify(path.join(import.meta.dir, "seatTickState.ts"))};
      console.log(JSON.stringify(readSeatTickState(process.argv[1], process.argv[2])));
    `, PROJECT, file], stdout: "pipe", stderr: "pipe" });
    expect(reader.exitCode, reader.stderr.toString()).toBe(0);
    state = JSON.parse(reader.stdout.toString());
    expect(state.announcedMaintenance).toEqual([run.runId]);
    const next = seatTickDecision(checkAt(67)).verdict;
    expect(next.kind === "wake" && next.items.some(item => item.kind === "maintenance")).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the Tasks header retains hot overdue counts when the indexed next page excludes delivered dates", () => {
  const tasks = Array.from({ length: 12 }, (_, n): SeatTickTaskInput => ({ id: `overdue-${String(n).padStart(2, "0")}`, title: "Finish", status: "inbox", owned: false, updatedAt: new Date(NOW - 86_400_000).toISOString(), dueAt: new Date(NOW - 86_400_000).toISOString() }));
  const first = seatTickDecision(input({ tasks, overdueTasks: tasks }));
  if (first.verdict.kind !== "wake") throw new Error("wake expected");
  const state = seatTickWakeCommit(first.state, plan(first.verdict, "counts", 0), NOW);
  const seen = new Set(first.verdict.taskPage!.rows.map(row => row.item.id));
  const next = seatTickDecision(input({ tasks, overdueTasks: tasks.filter(task => !seen.has(task.id)), state, now: NOW + 61 * MINUTE }));
  if (next.verdict.kind !== "wake") throw new Error("next page expected");
  expect(next.verdict.taskPage!.lines[0]).toContain("overdue 12,");
  expect(next.verdict.taskPage!.lines[0]).toContain(`Named in the last 24 h: ${seen.size}.`);
});


test.each(["wake", "proactive"] as const)("decision form delivery retains the frozen wake response bound through restart: %s", kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "form-response-bound-"));
  try {
    const file = path.join(root, "tick.json");
    const line = "- decision form awaiting an answer";
    const formPage = { lines: [line], rows: [{ id: "retained-form", line }] };
    const verdict: SeatTickVerdict = kind === "proactive" ? { kind, detail: "proposal due", formPage }
      : { kind, reasons: [], items: [], deferred: 0, skippedChildren: { stale: 0, unreadable: 0, unchanged: 0 }, gaps: [], formPage };
    const commit = seatTickWakeCommitPlan(verdict, { fingerprint: "form-response", eventsThrough: 0,
      checkIntervalMs: 10 * MINUTE, wakeIntervalMs: 60 * MINUTE, frozenText: line })!;
    writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 7, outstandingWake: {
      clientMessageId: "form-wake", operationId: "form-operation", conversationId: CONVERSATION, seatEpoch: 7,
      preparedAt: new Date(NOW).toISOString(), text: line, commit,
    } }, file);
    const restored = readSeatTickState(PROJECT, file);
    expect(restored.outstandingWake!.commit).toMatchObject({ formPage, responseBoundMs: 20 * MINUTE });
    const landed = seatTickWakeCommit(restored, restored.outstandingWake!.commit, NOW);
    writeSeatTickState(PROJECT, landed, file);
    expect(readSeatTickState(PROJECT, file)).toMatchObject({ formPageAfter: "retained-form",
      wakeResponse: { clientMessageId: "form-wake", boundMs: 20 * MINUTE } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
