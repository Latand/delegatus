import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import { claudeSignIn } from "@/lib/accounts/claudeSignIn.fixture";
import fs from "node:fs";
import crypto from "node:crypto";
import { Database } from "bun:sqlite";
import { RuntimeJournal } from "@/runtime-host/journal";
import { runtimeScope } from "@/lib/runtime/contracts";
import os from "node:os";
import path from "node:path";
import { cancelSeatQuotaOnControl, defaultSeatQuotaRecoveryPorts, prepareSeatReplacementCapacityCheck, recoverSeatQuota, readSeatQuotaControlPage, readSeatQuotaObligation, seatQuotaDispatchGuard, type SeatQuotaObservation, type SeatQuotaRecoveryPorts } from "./seatQuotaRecovery";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { dispatchStructuredControl } from "@/lib/runtime/structuredControls";
import { StructuredDispatchDeferredError, StructuredSendRefusedError } from "@/lib/runtime/engineHost";
import type { StructuredMessageRequest } from "@/lib/runtime/structuredMessageDelivery";
import { SEAT_QUOTA_RECOVERY_ROLE } from "@/lib/runtime/recoveryNotices";
import { RegistryTransactionError } from "@/lib/agent/registryTransaction";
import { SeatTickWork } from "./seatTickWork";
import { bindAccountToProject, unbindAccountFromProject } from "@/lib/accounts/projectBindings";
import { createManagedClaudeAccount, setClaudeAccountInactive } from "@/lib/accounts/claude";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { readClaudeAccountDecisions } from "@/lib/accounts/claudeAccountDecisions";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-quota-check-"));
const previous = process.env.LLV_STATE_DIR;
const CUT = Date.parse("2026-10-26T10:00:00.000Z");
const RESET = CUT + 600_000;
let ordinal = 0;
afterEach(() => { setSystemTime(); setAgentRegistryForTests(null); if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous; });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function harness() {
  process.env.LLV_STATE_DIR = path.join(root, `case-${++ordinal}`);
  const seat = { conversationId: "conversation_seat", seatEpoch: 7, designatedAt: new Date(CUT - 60_000).toISOString() };
  const observation: SeatQuotaObservation = { engine: "claude", accountId: "account-a", path: "seat.jsonl",
    evidence: { turn: "terminal", message: null, promptHistoryComplete: true, requestedCutOpen: true,
      terminalProviderMessage: { ts: CUT, text: "You've hit your session limit", errorClass: "rate_limit", usageLimit: { resetsAt: RESET / 1000 } } },
    request: { operationId: "original-operation", clientMessageId: "original-submission", createdAt: new Date(CUT - 1000).toISOString() },
    capacity: "exhausted", observedAt: CUT, resetsAt: RESET / 1000 };
  const sent: StructuredMessageRequest[] = [];
  const h = { seat: seat as typeof seat | null, observation, now: CUT + 1, stopped: false, held: false, current: true, sent,
    observeHook: undefined as (() => void) | undefined, controlHook: undefined as (() => void) | undefined };
  const ports: SeatQuotaRecoveryPorts = {
    now: () => h.now, seat: () => h.seat, held: () => h.held, current: () => h.current,
    observe: async () => { h.observeHook?.(); return h.observation; },
    stopped: async () => { h.controlHook?.(); return h.stopped; },
    send: async (request, eligible) => { if (await eligible()) sent.push(request); },
  };
  return { h, ports, recover: () => recoverSeatQuota("fixture", ports), read: () => readSeatQuotaObligation("fixture"),
    guard: () => seatQuotaDispatchGuard("fixture", ports) };
}

/** The refusal a Codex turn records when its account is out of quota. */
const codexRefusal = (observation: SeatQuotaObservation) => {
  observation.engine = "codex";
  observation.evidence = { ...observation.evidence, terminalProviderMessage: {
    ts: CUT, text: "usage limit", errorClass: "usage_limit_exceeded", usageLimit: { resetsAt: RESET / 1000 } } };
};

test.each(["recovered", "rotated", "deadline", "permanent"] as const)("quota observation retries only transient store admission: %s", async scenario => {
  const f = harness();
  let instant = 0, calls = 0;
  const work = new SeatTickWork("fixture", 800, () => instant);
  const observe = f.ports.observe;
  f.ports.observe = async (...args) => {
    calls++;
    if (calls === 1 || scenario === "deadline") {
      if (scenario === "permanent") throw new Error("permanent observation failure");
      if (scenario === "rotated") f.h.seat = null;
      if (scenario === "deadline") instant += 400;
      throw new RegistryTransactionError();
    }
    return observe(...args);
  };
  try {
    const result = work.run(() => recoverSeatQuota("fixture", f.ports));
    if (scenario === "permanent") {
      await expect(result).rejects.toThrow("permanent observation failure");
      expect(calls).toBe(1);
    } else if (scenario === "deadline") {
      await expect(result).rejects.toThrow("seat project deadline exceeded");
      expect(calls).toBe(2);
    } else {
      expect(await result).toBe(scenario === "recovered");
      expect(calls).toBe(scenario === "recovered" ? 2 : 1);
    }
    expect(f.h.sent).toEqual([]);
    expect(f.read()?.state ?? null).toBe(scenario === "recovered" ? "owed" : null);
  } finally { work.close(); }
});

test("retains the ask before reset, then submits its stable recovery identity with Viewer authorship", async () => {
  const f = harness();
  expect(await f.recover()).toBe(true);
  const owed = f.read()!;
  expect(owed.state).toBe("owed");
  expect(f.h.sent).toEqual([]);
  f.h.now = RESET - 1; f.h.observation.capacity = "unknown";
  await f.recover(); expect(f.h.sent).toEqual([]);
  f.h.now = RESET;
  await f.recover(); await f.recover();
  expect(f.h.sent).toHaveLength(2);
  expect(new Set(f.h.sent.map(row => row.clientMessageId))).toEqual(new Set([owed.id]));
  expect(f.h.sent[0]).toMatchObject({ operationId: owed.id, conversationId: "conversation_seat", policy: "queue", turnId: null,
    origin: { kind: "agent", role: SEAT_QUOTA_RECOVERY_ROLE, project: "fixture" }, cohortAt: owed.original.createdAt });
  expect(f.read()?.original).toEqual(owed.original);
});

test.each(["exhausted", "old-sample", "unknown-reset", "drain"])("withholds recovery on %s", async condition => {
  const f = harness();
  if (condition === "unknown-reset") f.h.observation.evidence.terminalProviderMessage!.usageLimit = { resetsAt: null };
  if (condition === "unknown-reset") f.h.observation.resetsAt = null;
  await f.recover();
  f.h.now = condition === "old-sample" ? RESET - 1 : RESET + 1;
  if (condition === "exhausted") f.h.observation.observedAt = RESET;
  if (condition === "old-sample") f.h.observation.capacity = "available";
  if (condition === "unknown-reset") f.h.observation.capacity = "unknown";
  if (condition === "drain") { f.h.observation.capacity = "unknown"; f.h.held = true; }
  await f.recover();
  expect(f.h.sent).toEqual([]);
  expect(f.read()?.state).toBe("owed");
});

test("the elapsed provider reset releases its older exhausted sample, while a later window still holds", async () => {
  const f = harness(); await f.recover(); f.h.now = RESET;
  f.h.observation.resetsAt = (RESET + 60_000) / 1000;
  await f.recover(); expect(f.h.sent).toEqual([]);
  f.h.observation.resetsAt = RESET / 1000;
  await f.recover(); expect(f.h.sent).toHaveLength(1);
});

test("a delivered submitted continuation settles before threshold evaluation", async () => {
  const f = harness();
  await f.recover();
  f.h.now = RESET;
  f.h.observation.observedAt = RESET + 1;
  f.h.observation.capacity = "available";
  await f.recover();
  expect(f.read()?.state).toBe("submitted");
  const sends = f.h.sent.length;
  f.ports.delivery = () => "delivered";
  f.h.observation.usedPercent = 95;
  f.h.observation.observedAt = RESET + 2;
  await f.recover();
  expect(f.read()?.state).toBe("settled");
  expect(f.h.sent).toHaveLength(sends);
});

test("a newer exhausted reading keeps its reset after that reading becomes stale", async () => {
  const f = harness(); await f.recover();
  const later = RESET + 3_600_000;
  f.h.now = RESET; f.h.observation.observedAt = RESET; f.h.observation.resetsAt = later / 1000;
  await f.recover(); expect(f.read()?.resetsAt).toBe(later / 1000);
  f.h.now = RESET + 600_000; f.h.observation.capacity = "unknown";
  await f.recover(); expect(f.h.sent).toEqual([]);
  f.h.now = later; await f.recover(); expect(f.h.sent).toHaveLength(1);
});

test("confirmed exhaustion after the recorded reset needs new evidence when no later reset is known", async () => {
  const f = harness(); await f.recover();
  f.h.now = RESET + 1; f.h.observation.observedAt = RESET + 1;
  await f.recover(); expect(f.read()?.resetsAt).toBeNull();
  f.h.now = RESET + 600_000; f.h.observation.capacity = "unknown";
  await f.recover(); expect(f.h.sent).toEqual([]);
  f.h.observation.capacity = "available"; f.h.observation.observedAt = f.h.now;
  await f.recover(); expect(f.h.sent).toHaveLength(1);
});

test.each([null, (RESET + 3_600_000) / 1000])("dispatch persists newer exhaustion with reset %s before deferring", async nextReset => {
  const f = harness(); await f.recover();
  f.h.now = RESET + 1; f.h.observation.observedAt = f.h.now; f.h.observation.resetsAt = nextReset;
  await expect(f.guard()).rejects.toBeInstanceOf(StructuredDispatchDeferredError);
  expect(f.read()?.capacityObservedAt).toBe(RESET + 1);
  expect(f.read()?.resetsAt).toBe(nextReset);
  f.h.observation.capacity = "unknown"; f.h.now += 600_000;
  await expect(f.guard()).rejects.toBeInstanceOf(StructuredDispatchDeferredError);
  expect(f.h.sent).toEqual([]);
  if (nextReset !== null) f.h.now = nextReset * 1000;
  else { f.h.observation.capacity = "available"; f.h.observation.observedAt = f.h.now; }
  expect(await f.guard()).toBeFunction();
});

test.each(["account", "snapshot"])("dispatch does not retain exhaustion from changed %s authority", async changed => {
  const f = harness(); await f.recover();
  f.h.now = RESET + 1; f.h.observation.observedAt = f.h.now; f.h.observation.resetsAt = null;
  if (changed === "account") f.h.observation.accountId = "account-b";
  else f.h.current = false;
  await expect(f.guard()).rejects.toBeInstanceOf(changed === "account" ? StructuredSendRefusedError : StructuredDispatchDeferredError);
  expect(f.read()?.capacityObservedAt).toBe(CUT);
  expect(f.read()?.resetsAt).toBe(RESET / 1000);
  expect(f.h.sent).toEqual([]);
});

test("a fresh eligible sample can end an unknown-reset hold; its earlier sample cannot", async () => {
  const f = harness();
  f.h.observation.evidence.terminalProviderMessage!.usageLimit = { resetsAt: null }; f.h.observation.resetsAt = null;
  await f.recover();
  f.h.observation.capacity = "available";
  await f.recover(); expect(f.h.sent).toEqual([]);
  f.h.observation.observedAt = CUT + 1;
  await f.recover(); expect(f.h.sent).toHaveLength(1);
});

test.each(["rotation", "revoke", "reply", "prompt", "account", "control"])("%s does not duplicate an owed ask across later checks", async condition => {
  const f = harness(); await f.recover();
  if (condition === "rotation") f.h.seat = { ...f.h.seat!, seatEpoch: 8, conversationId: "conversation_successor" };
  if (condition === "revoke") f.h.seat = null;
  if (condition === "reply") { f.h.observation.evidence.terminalProviderMessage = null; f.h.observation.evidence.message = { text: "answered", ts: CUT + 1 }; }
  if (condition === "prompt") f.h.observation.evidence.externalPromptAfterCut = true;
  if (condition === "account") f.h.observation.accountId = "account-b";
  if (condition === "control") f.h.stopped = true;
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  await f.recover(); await f.recover();
  expect(f.h.sent).toEqual([]);
  expect(f.read()?.state).toBe(condition === "rotation" || condition === "revoke" ? "owed" : "cancelled");
  if (condition === "rotation" || condition === "revoke") expect(await f.recover()).toBe(true);
});

test("a same-conversation rollback transfers the retained obligation to its restored epoch", async () => {
  const f = harness();
  expect(await f.recover()).toBe(true);
  const receiptId = f.read()?.id;
  f.h.now = RESET;
  f.h.observation.observedAt = RESET + 1;
  f.h.observation.capacity = "available";
  expect(await f.recover()).toBe(true);
  expect(f.read()).toMatchObject({ id: receiptId, state: "submitted", receiptSeat: { seatEpoch: 7 } });
  expect(f.h.sent).toHaveLength(1);
  f.ports.delivery = () => "unknown";
  f.h.seat = { ...f.h.seat!, seatEpoch: f.h.seat!.seatEpoch + 1 };
  expect(await f.recover()).toBe(true);
  expect(f.read()).toMatchObject({ id: receiptId, receiptSeat: { seatEpoch: 7 }, state: "submitted",
    seat: { conversationId: "conversation_seat", seatEpoch: 8 } });
  expect(f.h.sent).toHaveLength(1);
});

test("an unattributed Codex quota cut evaluates rotation without creating a continuation", async () => {
  const f = harness();
  codexRefusal(f.h.observation);
  f.h.observation.request = null;
  f.h.observation.usedPercent = 100;
  let rotations = 0;
  let report = "";
  f.ports.rotate = (async () => { rotations++; return { status: 202, body: { ok: true } }; }) as never;
  const refusals: unknown[] = [];
  f.ports.reportRotationWait = detail => { report = detail; };
  f.ports.reportWakes = evidence => { if (evidence.kind === "refused") refusals.push(evidence.refusal); };
  expect(await f.recover()).toBe(true);
  expect(refusals).toEqual([{ cause: "limit", conversationId: "conversation_seat", episode: `cut-conversation_seat-${CUT}`, engine: "codex", accountId: "account-a", refusedAt: CUT, resetsAt: RESET / 1000 }]);
  expect(rotations).toBe(0);
  expect(report).toContain("No allowed account");
  expect(f.read()).toBeNull();
  expect(f.h.sent).toEqual([]);
});

test("a Codex seat above the threshold with no other account keeps its wakes, also through a stale probe", async () => {
  const f = harness();
  f.h.observation.engine = "codex";
  f.h.observation.request = null;
  f.h.observation.evidence = { turn: "terminal", message: { ts: CUT, text: "Inspected." } as never };
  f.h.observation.usedPercent = 95;
  f.h.observation.capacity = "available";
  const reports: string[] = [];
  f.ports.reportRotationWait = detail => { reports.push(detail); };
  f.ports.rotate = async () => { throw new Error("no eligible replacement"); };
  expect(await f.recover()).toBe(false);
  expect(f.read()).toBeNull();
  const above = f.h.observation;
  f.h.observation = null as never;
  expect(await f.recover()).toBe(false);
  // The threshold is remembered, so a free account is still looked for.
  f.h.observation = { ...above, usedPercent: null };
  reports.length = 0;
  expect(await f.recover()).toBe(false);
  expect(reports).toEqual([expect.stringContaining("No allowed account")]);
  f.h.observation = { ...above, observedAt: CUT + 1, usedPercent: 94 };
  reports.length = 0;
  expect(await f.recover()).toBe(false);
  expect(reports).toEqual([]);
});

test("a Claude seat at 95% stays on its account and keeps working", async () => {
  const f = harness();
  f.h.observation.request = null;
  f.h.observation.usedPercent = 95;
  f.h.observation.capacity = "available";
  let rotations = 0;
  const reports: string[] = [];
  f.ports.rotate = (async () => { rotations++; return { status: 202, body: { ok: true } }; }) as never;
  f.ports.reportRotationWait = detail => { reports.push(detail); };
  expect(await f.recover()).toBe(false);
  f.h.observation.usedPercent = 99;
  expect(await f.recover()).toBe(false);
  expect(rotations).toBe(0);
  expect(reports).toEqual([]);
  expect(f.h.sent).toEqual([]);
  expect(readClaudeAccountDecisions()).toEqual([]);
});

test("a Claude seat cut by its limit waits on its account and raises one decision form", async () => {
  const f = harness();
  let rotations = 0;
  const reports: string[] = [];
  f.ports.rotate = (async () => { rotations++; return { status: 202, body: { ok: true } }; }) as never;
  f.ports.reportRotationWait = detail => { reports.push(detail); };
  expect(await f.recover()).toBe(true);
  expect(await f.recover()).toBe(true);
  f.h.now = CUT + 60_000;
  expect(await f.recover()).toBe(true);
  expect(rotations).toBe(0);
  expect(f.h.sent).toEqual([]);
  const rows = readClaudeAccountDecisions();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ accountId: "account-a", problem: "limit", resetsAt: RESET / 1000, state: "requested",
    work: { kind: "seat", project: "fixture", seatEpoch: 7, conversationId: "conversation_seat", episode: f.read()!.id } });
  expect(reports.length).toBeGreaterThan(0);
  expect(reports.at(-1)).toContain("account-a");

  f.h.now = RESET;
  f.h.observation.observedAt = RESET + 1;
  f.h.observation.capacity = "available";
  expect(await f.recover()).toBe(true);
  expect(f.h.sent).toHaveLength(1);
  expect(rotations).toBe(0);
  // The account may refuse the continuation too, so the form waits for an answer.
  expect(readClaudeAccountDecisions()).toMatchObject([{ state: "requested" }]);
  f.ports.delivery = () => "delivered";
  f.h.observation.evidence = { turn: "terminal", message: { ts: RESET + 5, text: "Inspected." } as never };
  expect(await f.recover()).toBe(false);
  expect(readClaudeAccountDecisions()).toMatchObject([{ state: "closed" }]);
});

test("binding revocation fences a continuation at the final admission check", async () => {
  const f = harness();
  expect(bindAccountToProject("claude", "account-a", "fixture").ok).toBe(true);
  expect(bindAccountToProject("claude", "account-b", "fixture").ok).toBe(true);
  await f.recover();
  f.h.now = RESET;
  f.h.observation.observedAt = RESET + 1;
  f.h.observation.capacity = "available";
  const assert = await f.guard();
  expect(unbindAccountFromProject("claude", "account-a", "fixture").ok).toBe(true);
  expect(assert).toThrow(StructuredSendRefusedError);
});

test("operator-cancelled request does not suppress the Codex 95% capacity alarm or replay", async () => {
  const f = harness();
  codexRefusal(f.h.observation);
  const begun = beginOrchestratorSeatIntent({ project: "fixture", mandate: "seat", clientRequestId: "fixture-seat-control",
    mode: "existing", conversationId: f.h.seat!.conversationId, engine: "claude", now: new Date(CUT - 60_000).toISOString() });
  if (begun.kind !== "begun") throw new Error("fixture seat intent was not begun");
  const completed = completeOrchestratorSeatIntent({ project: "fixture", clientRequestId: "fixture-seat-control",
    conversationId: f.h.seat!.conversationId, path: "seat.jsonl", now: new Date(CUT - 60_000).toISOString() });
  if (completed.kind !== "activated") throw new Error("fixture seat intent was not activated");
  f.h.seat = { ...f.h.seat!, seatEpoch: completed.seat.seatEpoch };
  f.h.observation.usedPercent = 95;
  setSystemTime(CUT + 1);
  await cancelSeatQuotaOnControl(f.h.seat.conversationId);
  f.ports.rotate = async () => { throw new Error("no eligible replacement"); };
  let report = "";
  f.ports.reportRotationWait = detail => { report = detail; };
  expect(await f.recover()).toBe(true);
  expect(report).toContain("No allowed account");
  expect(f.h.sent).toEqual([]);
  expect(f.read()).toBeNull();
});

test.each(["fresh", "missing"] as const)("an owned pending Codex quota intent is reconciled before selection with %s telemetry", async telemetry => {
  const f = harness();
  f.h.observation.engine = "codex";
  f.h.observation.request = null;
  f.h.observation.usedPercent = 95;
  if (telemetry === "missing") f.ports.observe = async () => null;
  const prefix = `quota-reserve-${crypto.createHash("sha256").update(JSON.stringify(["fixture", f.h.seat])).digest("hex")}-`;
  expect(beginOrchestratorSeatIntent({ project: "fixture", mandate: "quota rotation", clientRequestId: `${prefix}pending`,
    mode: "spawn", engine: "claude", now: new Date(CUT).toISOString() }).kind).toBe("begun");
  expect(orchestratorSeatFor("fixture").pending?.intent.clientRequestId).toBe(`${prefix}pending`);
  let reconciled = 0;
  let launches = 0;
  f.ports.reconcilePendingRotation = async project => {
    expect(project).toBe("fixture");
    expect(orchestratorSeatFor(project).pending?.intent.clientRequestId).toBe(`${prefix}pending`);
    reconciled++;
  };
  f.ports.rotate = (async () => { launches++; return { status: 202, body: { ok: true } }; }) as never;
  expect(await f.recover()).toBe(true);
  expect(reconciled).toBe(1);
  expect(launches).toBe(0);
});

test.each(["observe", "control", "host-write"])("rotation at %s cannot send to the predecessor", async boundary => {
  const f = harness(); await f.recover();
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  const rotate = () => { f.h.seat = { ...f.h.seat!, seatEpoch: 8 }; };
  if (boundary === "observe") f.h.observeHook = rotate;
  if (boundary === "control") f.h.controlHook = rotate;
  if (boundary === "host-write") { const guard = await f.guard(); rotate(); expect(guard).toThrow(StructuredSendRefusedError); }
  else await f.recover();
  expect(f.h.sent).toEqual([]);
});

test("a late transcript or quota change defers the claimed send without giving it another identity", async () => {
  const f = harness(); await f.recover();
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  const guard = await f.guard();
  f.h.current = false;
  expect(guard).toThrow(StructuredDispatchDeferredError);
  const current = f.ports.current;
  f.ports.current = () => { throw new Error("authority read unavailable"); };
  expect(guard).toThrow(StructuredDispatchDeferredError);
  f.ports.current = current;
  const id = f.read()!.id;
  f.h.current = true; await f.recover();
  expect(f.h.sent[0]?.clientMessageId).toBe(id);
});

test("an unreadable control source keeps the durable obligation and dispatches nothing", async () => {
  const f = harness(); f.h.now = RESET; f.h.observation.capacity = "unknown";
  f.ports.stopped = async () => { throw new Error("control unavailable"); };
  await expect(f.recover()).rejects.toThrow("control unavailable");
  expect(f.read()?.state).toBe("owed"); expect(f.h.sent).toEqual([]);
});

test.each(["unknown", "empty-terminal", "incomplete-history"])("%s evidence keeps the obligation retryable", async condition => {
  const f = harness(); await f.recover();
  const evidence = structuredClone(f.h.observation.evidence);
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  if (condition === "incomplete-history") f.h.observation.evidence.promptHistoryComplete = false;
  else { f.h.observation.evidence.turn = condition === "unknown" ? "unknown" : "terminal"; f.h.observation.evidence.terminalProviderMessage = null; }
  await f.recover(); expect(f.read()?.state).toBe("owed"); expect(f.h.sent).toEqual([]);
  await expect(f.guard()).rejects.toBeInstanceOf(StructuredDispatchDeferredError);
  f.h.observation.evidence = evidence;
  await f.recover(); expect(f.h.sent).toHaveLength(1);
});

test("an ACK loss retains the exact submitted key and a second provider cut cannot create a second ask", async () => {
  const f = harness(); await f.recover(); f.h.now = RESET; f.h.observation.capacity = "unknown";
  f.ports.send = async request => { f.h.sent.push(request); throw new Error("ack lost"); };
  await expect(f.recover()).rejects.toThrow("ack lost");
  const id = f.read()!.id;
  f.ports.send = async request => { f.h.sent.push(request); };
  await f.recover(); expect(f.h.sent.map(row => row.clientMessageId)).toEqual([id, id]);
  f.h.observation.evidence.terminalProviderMessage!.ts = RESET + 1;
  await f.recover(); await f.recover();
  expect(f.h.sent).toHaveLength(2);
});

test("reboot replays the owed and ACK-lost submission through the real journal exactly once", async () => {
  const directory = path.join(root, `process-${++ordinal}`);
  fs.mkdirSync(directory, { recursive: true });
  const fixture = path.join(import.meta.dir, "fixtures/seatQuotaReplay.ts");
  const run = async (phase: string) => {
    const child = Bun.spawn([process.execPath, fixture, phase], { env: { ...process.env, LLV_STATE_DIR: directory },
      stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0);
    return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  const owed = await run("before-reset");
  expect(owed.state).toBe("owed"); expect(owed.count).toBe(0);
  const lost = await run("ack-lost");
  const replay = await run("replay");
  expect(lost.id).toBe(owed.id); expect(replay.id).toBe(owed.id);
  expect(replay.count).toBe(1); expect(replay.replayed).toBe(true);
  const controlDirectory = path.join(root, `controls-${++ordinal}`);
  fs.mkdirSync(controlDirectory, { recursive: true });
  const control = async (phase: string) => {
    const child = Bun.spawn([process.execPath, fixture, phase], { env: { ...process.env, LLV_STATE_DIR: controlDirectory }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0); return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  const page = await control("control-page");
  expect(page.state).toBe("owed"); expect(page.cursor).toBeGreaterThan(0); expect(page.count).toBe(0);
  const cancelled = await control("control-replay");
  expect(cancelled.state).toBe("cancelled"); expect(cancelled.count).toBe(0);
});

test("operator control before detection fences the old request without granting a new obligation", async () => {
  const f = harness();
  const at = new Date(CUT - 60_000).toISOString();
  beginOrchestratorSeatIntent({ project: "fixture", mandate: "coordinate work", clientRequestId: "controlled-seat", mode: "existing", now: at });
  const activated = completeOrchestratorSeatIntent({ project: "fixture", clientRequestId: "controlled-seat", conversationId: "conversation_seat", path: "seat.jsonl", now: at });
  expect(activated.kind).toBe("activated");
  const { orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
  f.h.seat!.seatEpoch = orchestratorSeatFor("fixture").active!.seatEpoch;
  setSystemTime(CUT + 1); await cancelSeatQuotaOnControl("conversation_seat");
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  await f.recover(); expect(f.h.sent).toEqual([]); expect(f.read()).toBeNull();
});

test.each(["before-detection", "after-detection", "after-succession"])("operator cancellation survives project succession %s", async boundary => {
  const f = harness();
  const at = f.h.seat!.designatedAt;
  beginOrchestratorSeatIntent({ project: "fixture", mandate: "coordinate work", clientRequestId: "alias-seat", mode: "existing", now: at });
  completeOrchestratorSeatIntent({ project: "fixture", clientRequestId: "alias-seat", conversationId: "conversation_seat", path: "seat.jsonl", now: at });
  f.h.seat!.seatEpoch = orchestratorSeatFor("fixture").active!.seatEpoch;
  if (boundary !== "before-detection") await f.recover();
  const original = f.read();
  const succeed = () => expect(persistProjectAliases([{ source: "fixture", target: "middle", displayName: "Project" },
    { source: "middle", target: "current", displayName: "Project" }])).toBe(true);
  if (boundary === "after-succession") succeed();
  setSystemTime(CUT + 1); await cancelSeatQuotaOnControl("conversation_seat");
  if (boundary !== "after-succession") succeed();
  expect(orchestratorSeatFor("current").active?.seatEpoch).toBe(f.h.seat!.seatEpoch);
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  for (const project of ["fixture", "middle", "current"]) {
    await recoverSeatQuota(project, f.ports);
    await expect(seatQuotaDispatchGuard(project, f.ports)).rejects.toBeInstanceOf(StructuredSendRefusedError);
    expect(readSeatQuotaObligation(project)?.id ?? null).toBe(original?.id ?? null);
    expect(readSeatQuotaObligation(project)?.state ?? null).toBe(original ? "cancelled" : null);
  }
  expect(f.h.sent).toEqual([]);
});

test("succession retains an owed delivery identity through dispatch and later cancellation", async () => {
  const f = harness(); await f.recover(); const original = f.read()!;
  expect(persistProjectAliases([{ source: "fixture", target: "current", displayName: "Project" }])).toBe(true);
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  const guard = await seatQuotaDispatchGuard("current", f.ports);
  await recoverSeatQuota("current", f.ports);
  expect(f.h.sent[0]?.clientMessageId).toBe(original.id);
  expect(f.h.sent[0]?.origin?.project).toBe("fixture");
  expect(readSeatQuotaObligation("current")?.project).toBe("fixture");
  f.h.stopped = true;
  await recoverSeatQuota("fixture", f.ports);
  expect(guard).toThrow(StructuredSendRefusedError);
  expect(readSeatQuotaObligation("current")?.state).toBe("cancelled");
});

test("conflicting obligations across an alias family withhold dispatch", async () => {
  const f = harness(); await f.recover();
  await recoverSeatQuota("current", f.ports);
  expect(persistProjectAliases([{ source: "fixture", target: "current", displayName: "Project" }])).toBe(true);
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  expect(() => readSeatQuotaObligation("current")).toThrow("conflicting seat quota obligations");
  await expect(seatQuotaDispatchGuard("fixture", f.ports)).rejects.toThrow("conflicting seat quota obligations");
  expect(f.h.sent).toEqual([]);
});

test.each(["exhaustion", "alias-control"])("%s remains fenced after reopening in another process", async scenario => {
  const directory = path.join(root, `restart-${++ordinal}`);
  fs.mkdirSync(directory, { recursive: true });
  const fixture = path.join(import.meta.dir, "fixtures/seatQuotaReplay.ts");
  const run = async (phase: string) => {
    const child = Bun.spawn([process.execPath, fixture, phase], { env: { ...process.env, LLV_STATE_DIR: directory }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0); return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  const before = await run(`${scenario}-persist`);
  const after = await run(`${scenario}-reopen`);
  expect(after.id).toBe(before.id);
  expect(after.count).toBe(0);
  expect(after.refused).toBe(true);
  expect(after.state).toBe(scenario === "exhaustion" ? "owed" : "cancelled");
});

test.each([
  ["later", "guard"], ["later", "recover"], ["unknown", "guard"], ["unknown", "recover"],
  ["positive", "guard"], ["positive", "recover"],
])("delayed native quota %s evidence via %s survives restart and replay", async (scenario, entry) => {
  const directory = path.join(root, `delayed-${++ordinal}`);
  fs.mkdirSync(directory, { recursive: true });
  const fixture = path.join(import.meta.dir, "fixtures/seatQuotaReplay.ts");
  const run = async (phase: string) => {
    const child = Bun.spawn([process.execPath, fixture, `native-${phase}`, scenario], {
      env: { ...process.env, LLV_STATE_DIR: directory }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0);
    return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  const before = await run("persist");
  expect(before.state).toBe("owed");
  expect(before.resetsAt).toBe(RESET / 1000);
  const delayed = await run(entry);
  expect(delayed.count).toBe(0);
  expect(delayed.refused).toBe(true);
  expect(delayed.id).toBe(before.id);
  expect(delayed.state).toBe("owed");
  expect(delayed.resetsAt).toBe(scenario === "positive" ? RESET / 1000 : scenario === "unknown" ? null : (RESET + 3_600_000) / 1000);
  expect(delayed.capacityObservedAt).toBe(scenario === "positive" ? CUT : RESET + 1);
  const replay = await run("replay");
  expect(replay).toEqual(delayed);
  const released = await run("release");
  expect(released.id).toBe(before.id);
  expect(released.refused).toBe(false);
  expect(released.count).toBe(1);
});

test.each(["authority", ...(process.platform !== "win32" && process.getuid?.() !== 0 ? ["authority-permission"] : []), "retry"])("native %s uncertainty preserves the obligation across restart", async scenario => {
  const directory = path.join(root, `uncertain-${++ordinal}`);
  fs.mkdirSync(directory, { recursive: true });
  const fixture = path.join(import.meta.dir, "fixtures/seatQuotaReplay.ts");
  const run = async (phase: string) => {
    const child = Bun.spawn([process.execPath, fixture, `native-${phase}`, scenario === "authority-permission" ? "permission" : "later"], {
      env: { ...process.env, LLV_STATE_DIR: directory }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0);
    return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  const before = await run("persist");
  expect(before.state).toBe("owed");
  if (scenario.startsWith("authority")) {
    expect(await run("authority-denied")).toMatchObject({ id: before.id, state: "owed", refused: true, count: 0 });
    expect(await run("authority-release")).toMatchObject({ id: before.id, state: "submitted", count: 1 });
  } else {
    expect(await run("retry-submit")).toMatchObject({ id: before.id, state: "submitted", count: 0,
      delivery: "absent", admission: { outcome: "admitted", state: "failed" } });
    const unavailable = await run("retry-outage");
    expect(unavailable).toMatchObject({ id: before.id, state: "submitted", count: 0, delivery: "unknown" });
    expect(await run("retry-outage")).toEqual(unavailable);
    const released = await run("retry-release");
    expect(released).toMatchObject({ id: before.id, state: "submitted", count: 1, delivery: "delivered",
      admission: { outcome: "admitted", state: "delivered" } });
    expect(released.admission.operationId).not.toBe(unavailable.admission.operationId);
    expect(await run("retry-replay")).toMatchObject({ id: before.id, state: "settled", count: 1 });
    expect(await run("retry-replay")).toMatchObject({ id: before.id, state: "settled", count: 1 });
  }
});

test("a distinct delivered request gets its own native recovery boundary after two quota cuts", async () => {
  const directory = path.join(root, `replacement-${++ordinal}`);
  fs.mkdirSync(directory, { recursive: true }); process.env.LLV_STATE_DIR = directory;
  const transcript = path.join(directory, "22222222-2222-\x34222-8222-222222222222.jsonl");
  const prompt = (at: number) => ({ type: "user", timestamp: new Date(at).toISOString(), message: { role: "user", content: "check existing work" } });
  const quota = (at: number) => ({ type: "assistant", timestamp: new Date(at).toISOString(), isApiErrorMessage: true, error: "rate_limit",
    message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your session limit · resets 10:10am (UTC)" }] } });
  const append = (...rows: unknown[]) => fs.appendFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const registry = new AgentRegistry(path.join(directory, "registry.json")); setAgentRegistryForTests(registry);
  try {
    setSystemTime(CUT - 1000);
    append(prompt(CUT - 500), quota(CUT));
    registry.reconcileConversations([{ engine: "claude", path: transcript, accountId: "account-a",
      launchProfile: emptyLaunchProfile({ cwd: directory, project: "fixture", model: "opus" }),
      turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: new Date(CUT - 1000).toISOString() }]);
    const conversation = registry.conversationForPath(transcript)!;
    const a = registry.holdDelivery(conversation.id, "check existing work", "submission-a", "text", [], null, { operationId: "operation-a" });
    setSystemTime(CUT + 1); registry.recordDeliveryOutcome(a.id, "delivered");
    const designatedAt = new Date(CUT - 60_000).toISOString();
    beginOrchestratorSeatIntent({ project: "fixture", mandate: "coordinate work", clientRequestId: "replacement-seat", mode: "existing", now: designatedAt });
    completeOrchestratorSeatIntent({ project: "fixture", clientRequestId: "replacement-seat", conversationId: conversation.id, path: transcript, now: designatedAt });
    const sent: StructuredMessageRequest[] = [];
    let delivered = false;
    const ports = { ...defaultSeatQuotaRecoveryPorts(), held: () => false, stopped: async () => false,
      delivery: () => delivered ? "delivered" as const : "absent" as const,
      send: async (request: StructuredMessageRequest, allowed: () => Promise<boolean>) => { if (await allowed()) { sent.push(request); delivered = true; } } };
    await recoverSeatQuota("fixture", ports); const first = readSeatQuotaObligation("fixture")!;
    expect(first.original.operationId).toBe("operation-a");
    setSystemTime(CUT + 1000);
    const b = registry.holdDelivery(conversation.id, "check other work", "submission-b", "text", [], null, { operationId: "operation-b" });
    append(prompt(CUT + 1500), quota(CUT + 2000));
    setSystemTime(CUT + 2001); registry.recordDeliveryOutcome(b.id, "delivered");
    const observation = await ports.observe("fixture", ports.seat("fixture")!, CUT);
    expect(observation?.request?.operationId).toBe("operation-b");
    expect(observation?.evidence.terminalProviderMessage?.ts).toBe(CUT + 2000);
    await recoverSeatQuota("fixture", ports);
    // Keep the new cut durable on this tick so a concurrent replacement
    // can inherit it immediately.
    const second = readSeatQuotaObligation("fixture")!;
    expect(second.original).toMatchObject({ operationId: "operation-b", clientMessageId: "submission-b" });
    expect(second.state).toBe("owed"); expect(second.id).not.toBe(first.id);
    setSystemTime(RESET - 1); await recoverSeatQuota("fixture", ports); expect(sent).toEqual([]);
    setSystemTime(RESET); await recoverSeatQuota("fixture", ports); await recoverSeatQuota("fixture", ports);
    expect(sent).toHaveLength(1); expect(sent[0]?.clientMessageId).toBe(second.id);
    expect(readSeatQuotaObligation("fixture")?.state).toBe("settled");
    const own = registry.holdDelivery(conversation.id, "continue", second.id, "text", [], null,
      { operationId: second.id, origin: { kind: "agent", role: SEAT_QUOTA_RECOVERY_ROLE, project: "fixture" } });
    append(prompt(RESET + 500), quota(RESET + 1000));
    setSystemTime(RESET + 1001); registry.recordDeliveryOutcome(own.id, "delivered");
    await recoverSeatQuota("fixture", ports); await recoverSeatQuota("fixture", ports);
    expect(readSeatQuotaObligation("fixture")?.id).toBe(second.id); expect(sent).toHaveLength(1);
  } finally { registry.close(); }
});

test("native Claude quota evidence joins the request whose turn failed and invalidates on later output", async () => {
  const directory = path.join(root, `native-${++ordinal}`);
  fs.mkdirSync(directory, { recursive: true }); process.env.LLV_STATE_DIR = directory;
  const transcript = path.join(directory, "11111111-1111-\x34111-8111-111111111111.jsonl");
  const started = CUT - 500;
  const native = [
    { type: "user", timestamp: new Date(started).toISOString(), message: { role: "user", content: "check existing work" } },
    { type: "assistant", timestamp: new Date(CUT).toISOString(), isApiErrorMessage: true, error: "rate_limit",
      message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your session limit · resets 10:10am (UTC)" }] } },
  ];
  fs.writeFileSync(transcript, native.map(row => JSON.stringify(row)).join("\n") + "\n");
  setSystemTime(CUT - 1000);
  const registry = new AgentRegistry(path.join(directory, "registry.json")); setAgentRegistryForTests(registry);
  try {
    registry.reconcileConversations([{ engine: "claude", path: transcript, accountId: "account-a",
      launchProfile: emptyLaunchProfile({ cwd: directory, project: "fixture", model: "opus" }),
      turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: new Date(CUT - 1000).toISOString() }]);
    const conversation = registry.conversationForPath(transcript)!;
    const reservation = registry.holdDelivery(conversation.id, "check existing work", "native-submission", "text", [], null, { operationId: "native-operation" });
    setSystemTime(CUT + 1); registry.recordDeliveryOutcome(reservation.id, "delivered");
    const seat = { conversationId: conversation.id, seatEpoch: 7, designatedAt: new Date(CUT - 60_000).toISOString() };
    const ports = defaultSeatQuotaRecoveryPorts();
    const observation = await ports.observe("fixture", seat);
    expect(observation?.evidence.terminalProviderMessage).toMatchObject({ ts: CUT, usageLimit: { resetsAt: RESET / 1000 } });
    expect(observation?.request).toMatchObject({ operationId: "native-operation", clientMessageId: "native-submission" });
    expect(ports.current(observation!)).toBe(true);
    const again = await ports.observe("fixture", seat);
    expect(again?.evidence).toBe(observation?.evidence);
    fs.appendFileSync(transcript, JSON.stringify({ type: "user", timestamp: new Date(CUT + 1).toISOString(),
      interruptedByShutdown: true, message: { role: "user", content: "[Request interrupted by user]" } }) + "\n");
    const afterRestart = await ports.observe("fixture", seat, CUT);
    expect(afterRestart?.evidence.terminalProviderMessage?.ts).toBe(CUT);
    expect(afterRestart?.evidence.turnStartedAt).toBe(started);
    beginOrchestratorSeatIntent({ project: "fixture", mandate: "coordinate work", clientRequestId: "native-seat", mode: "existing", now: seat.designatedAt });
    completeOrchestratorSeatIntent({ project: "fixture", clientRequestId: "native-seat", conversationId: conversation.id,
      path: transcript, now: seat.designatedAt });
    const recoveryPorts = { ...ports, stopped: async () => false, send: async () => { throw new Error("must wait for reset"); } };
    await recoverSeatQuota("fixture", recoveryPorts);
    expect(readSeatQuotaObligation("fixture")?.state).toBe("owed");
    setSystemTime(RESET);
    const dispatchGuard = await seatQuotaDispatchGuard("fixture", recoveryPorts);
    await dispatchStructuredControl({ path: transcript, conversationId: conversation.id, action: "resume", controlOrigin: { kind: "operator" } },
      { registry, enabled: () => true, client: null });
    expect(readSeatQuotaObligation("fixture")?.state).toBe("cancelled");
    expect(dispatchGuard).toThrow(StructuredSendRefusedError);
    expect(await recoverSeatQuota("fixture", recoveryPorts)).toBe(false);
    fs.appendFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date(CUT + 2).toISOString(),
      message: { role: "assistant", model: "opus", stop_reason: "end_turn", content: [{ type: "text", text: "work checked" }] } }) + "\n");
    expect(ports.current(observation!)).toBe(false);
    expect((await ports.observe("fixture", seat, CUT))?.evidence.terminalProviderMessage).toBeNull();
    registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: "fixture-pipeline", role: "builder", slot: "build",
      stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
    expect(await ports.observe("fixture", seat, CUT)).toBeNull();
  } finally { registry.close(); }
});


test("quota control verification ignores 18747 unrelated retained effects and preserves real operator stop", async () => {
  const directory = path.join(root, `control-scale-${++ordinal}`); fs.mkdirSync(directory);
  const filename = path.join(directory, "journal.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => CUT });
  journal.close();
  const db = new Database(filename);
  const payload = JSON.stringify({ conversationId: "conversation_unrelated", origin: "operator", originAuthenticated: true, admittedAt: new Date(CUT).toISOString() });
  db.query(`WITH RECURSIVE inventory(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM inventory WHERE n < 18747)
    INSERT INTO outbox(id,kind,payload_json,event_seq,state) SELECT 'retained-control-'||n,'runtime.stop-boundary',?,n,'retained' FROM inventory`).run(payload);
  db.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => CUT + 1 });
  const calls: unknown[] = [];
  const client = { effectBatch: async (kinds: readonly string[] | undefined, cursor = 0, options?: { conversationId?: string }) => {
    calls.push(options); return journal.effectBatch(100, kinds, cursor, options?.conversationId);
  } };
  expect(await readSeatQuotaControlPage(client as never, "conversation_seat", new Date(CUT - 1000).toISOString(), 0, 20000)).toMatchObject({ stopped: false, complete: true, cursor: 20000 });
  expect(calls).toEqual([{ conversationId: "conversation_seat" }]);
  journal.append({ scope: runtimeScope("session", "conversation_seat"), kind: "session-status", payload: {
    conversationId: "conversation_seat", sessionKey: { engine: "claude", sessionId: "seat-session" }, host: "hosted", turn: "idle", activeTurnId: null, attentionIds: [] } });
  journal.executeOperation({ kind: "kill", conversationId: "conversation_seat", operationId: "seat-stop", idempotencyKey: "seat-stop",
    origin: { kind: "operator" }, sessionKey: { engine: "claude", sessionId: "seat-session" } });
  journal.transitionOperation("seat-stop", "delivering"); journal.transitionOperation("seat-stop", "delivered");
  journal.close(); journal = new RuntimeJournal(filename, { structuredHosts: true });
  try { expect(await readSeatQuotaControlPage(client as never, "conversation_seat", new Date(CUT - 1000).toISOString(), 0)).toMatchObject({ stopped: true, complete: true }); }
  finally { journal.close(); }
});

test("incomplete control verification retains its finite watermark and does not become a tick error", async () => {
  const f = harness();
  let pages = 0;
  f.ports.stopped = async (_id, _since, cursor, through) => {
    pages++;
    if (pages === 1) return { stopped: false, cursor: 100, complete: false, through: 200 };
    expect(cursor).toBe(100); expect(through).toBe(200);
    return { stopped: false, cursor: 200, complete: true, through: 200 };
  };
  expect(await f.recover()).toBe(true);
  expect(f.read()).toMatchObject({ state: "owed", controlCursor: 100, controlThrough: 200, reason: expect.stringContaining("verification pending") });
  // Every invocation reads the durable obligation; no cursor lives in a loop.
  await recoverSeatQuota("fixture", { ...f.ports });
  expect(f.read()).toMatchObject({ state: "owed", controlCursor: 200 });
});


test("a captured control watermark terminates despite newer effects and the next guard sees a later stop", async () => {
  const effects = Array.from({ length: 101 }, (_, index) => ({ id: `control-${index + 1}`, kind: "runtime.stop-boundary", eventSeq: index + 1,
    payload: { conversationId: "conversation_seat", origin: index === 74 ? "operator" : "system", originAuthenticated: true, admittedAt: new Date(CUT).toISOString() } }));
  const client = { effectBatch: async (_kinds: readonly string[], cursor: number) => effects.filter(effect => effect.eventSeq > cursor).slice(0, 100) };
  expect(await readSeatQuotaControlPage(client as never, "conversation_seat", new Date(CUT - 1000).toISOString(), 0, 50)).toMatchObject({ stopped: false, complete: true, cursor: 50 });
  expect(await readSeatQuotaControlPage(client as never, "conversation_seat", new Date(CUT - 1000).toISOString(), 50, 101)).toMatchObject({ stopped: true, complete: true, cursor: 75 });
});

test.each([false, true])("a stale control page preserves newer completed verification (late complete: %s)", async lateComplete => {
  const f = harness();
  const effect = (eventSeq: number) => ({ id: `effect-${eventSeq}`, kind: "runtime.stop-boundary", eventSeq,
    payload: { conversationId: f.h.seat!.conversationId, origin: "system", admittedAt: new Date(CUT).toISOString() } });
  let effects = lateComplete ? [effect(100)] : [...Array.from({ length: 100 }, (_, index) => effect(index + 1)), effect(200)];
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  let first = true;
  f.ports.stopped = async (conversation, since, cursor, through) => {
    const slow = first; first = false;
    const answer = await readSeatQuotaControlPage({ effectBatch: async () => effects.filter(effect => effect.eventSeq > cursor).slice(0, 100) } as never,
      conversation, since, cursor, through ?? (slow ? 200 : 300));
    if (slow) { entered(); await blocked; }
    return answer;
  };
  const slow = f.recover();
  await reading;
  let verified: ReturnType<typeof f.read> = null;
  try {
    // Settlement/compaction removes the older effects before the new scan.
    effects = [effect(300)];
    await f.recover();
    expect(f.read()).toMatchObject({ controlCursor: 300, state: "owed" });
    expect(f.read()?.controlThrough).toBeUndefined();
    verified = f.read();
  } finally { release(); await slow; }
  // Reopen the writer's actual persisted output, then allow capacity to return.
  expect(f.read()).toMatchObject({ controlCursor: 300, state: "owed" });
  expect(f.read()?.controlThrough).toBeUndefined();
  expect(f.read()).toEqual(verified);
  f.h.now = RESET; f.h.observation.capacity = "unknown";
  await f.recover();
  expect(f.h.sent).toHaveLength(1);
});

/* 851/852: a launch that already ran was failed at activation on a stale
   reading of a free account. Only affirmative evidence may end it. */
test.each(["fresh", "stale", "stale-with-fallback", "spent", "threshold", "unbound", "disabled", "fallback-only"] as const)(
  "replacement capacity at activation is affirmative only for a decided %s target", async evidence => {
    const directory = path.join(root, `capacity-${++ordinal}`);
    fs.mkdirSync(directory, { recursive: true });
    const env = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CLAUDE_HOME: process.env.LLV_CLAUDE_HOME };
    process.env.LLV_STATE_DIR = path.join(directory, "state");
    process.env.LLV_CLAUDE_HOME = path.join(directory, "legacy-claude");
    setSystemTime(new Date(CUT));
    const registry = new AgentRegistry(path.join(directory, "registry.json"));
    setAgentRegistryForTests(registry);
    try {
      const project = "fixture-capacity", at = new Date(CUT).toISOString();
      const [target, fallback] = ["capacity-primary", "capacity-fallback"].map(id => {
        const account = createManagedClaudeAccount(id, undefined, { id });
        fs.writeFileSync(path.join(account.home, ".credentials.json"), claudeSignIn(), { mode: 0o600 });
        expect(bindAccountToProject("claude", account.id, project, () => at).ok).toBe(true);
        return account.id;
      });
      const sample = (accountId: string, weekly: number, session: number, observed = CUT): DurableQuotaObservation => ({
        engine: "claude", accountId, authenticated: true, observedAt: new Date(observed).toISOString(),
        authCheckedAt: new Date(observed).toISOString(), bootId: "fixture",
        limits: { session: { usedPercent: session, resetsAt: RESET / 1000 }, weekly: { usedPercent: weekly, resetsAt: (CUT + 3_600_000) / 1000 },
          plan: null, capturedAt: observed / 1000 },
        provenance: { source: "live", reason: null, staleSince: null },
      });
      const incumbentPath = path.join(directory, "incumbent.jsonl");
      fs.writeFileSync(incumbentPath, "");
      const incumbent = registry.ensureConversation("claude", incumbentPath, target!);
      beginOrchestratorSeatIntent({ project, clientRequestId: "capacity-incumbent", mandate: "Coordinate.", mode: "existing", engine: "claude", now: at });
      const activated = completeOrchestratorSeatIntent({ project, clientRequestId: "capacity-incumbent", conversationId: incumbent.id, path: incumbentPath, now: at });
      if (activated.kind !== "activated") throw new Error("fixture seat was not activated");
      const key = "capacity-replacement";
      beginOrchestratorSeatIntent({ project, clientRequestId: key, mandate: "Coordinate.", mode: "spawn", engine: "claude", model: "opus", now: at,
        automaticReplacement: { conversationId: incumbent.id, seatEpoch: activated.seat.seatEpoch, quotaAccountId: target!,
          recheckCapacity: true, capacityPolicy: "quota" } });
      const reservation = registry.beginSpawnRequest({ engine: "claude", cwd: directory, accountId: target!, clientAttemptId: key,
        transport: "structured", explicitProject: project, launchProfile: emptyLaunchProfile({ cwd: directory, project, model: "opus", title: "Seat successor" }) });
      if (reservation.kind !== "created") throw new Error("fixture launch was not reserved");
      const successorPath = path.join(directory, "successor.jsonl");
      fs.writeFileSync(successorPath, "");
      registry.settleSpawn(reservation.receipt.launchId, { key: { engine: "claude", sessionId: "capacity-successor" }, artifactPath: successorPath,
        cwd: directory, accountId: target!, launchProfile: reservation.receipt.launchProfile, status: "idle", host: null,
        claimEpoch: 0, claimOwner: null, pendingAction: null });
      const stale = evidence === "stale" || evidence === "stale-with-fallback";
      registry.recordQuotaObservations([
        sample(target!, evidence === "spent" ? 100 : 20, evidence === "threshold" ? 96 : 20, stale ? CUT - 10 * 60_000 : CUT),
        // The fallback qualifies only where the case says another account is the current pick.
        sample(fallback!, evidence === "stale-with-fallback" ? 10 : 100, 10),
      ]);
      const pending = orchestratorSeatFor(project).pending!;
      expect(pending.intent.clientRequestId).toBe(key);
      const check = await prepareSeatReplacementCapacityCheck(pending,
        { conversationId: reservation.receipt.conversationId, launchId: reservation.receipt.launchId });
      if (evidence === "disabled") setClaudeAccountInactive(target!, true);
      if (evidence === "fallback-only") expect(bindAccountToProject("claude", target!, project, () => at, true).ok).toBe(true);
      if (evidence === "unbound") expect(unbindAccountFromProject("claude", target!, project).ok).toBe(true);
      expect(check!(CUT)).toEqual({ eligible: evidence === "fresh", launchId: reservation.receipt.launchId, terminal: true,
        affirmative: evidence !== "fresh" && evidence !== "stale" });
    } finally {
      registry.close();
      for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
