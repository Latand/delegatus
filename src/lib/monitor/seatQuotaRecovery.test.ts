import { queueUsageLimit, deliverUsageLimits } from "./usageLimit";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import crypto from "node:crypto";
import { Database } from "bun:sqlite";
import { RuntimeJournal } from "@/runtime-host/journal";
import { runtimeScope } from "@/lib/runtime/contracts";
import os from "node:os";
import path from "node:path";
import { recoverSeatQuota, readSeatQuotaControlPage, readSeatQuotaObligation, seatQuotaDispatchGuard, type SeatQuotaObservation, type SeatQuotaRecoveryPorts } from "./seatQuotaRecovery";
import { setAgentRegistryForTests } from "@/lib/agent/registry";
import type { StructuredMessageRequest } from "@/lib/runtime/structuredMessageDelivery";
import { RegistryTransactionError } from "@/lib/agent/registryTransaction";
import { SeatTickWork } from "./seatTickWork";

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


test("a quota cut retains the original request across ticks and reset without rotation or dispatch", async () => {
  const f = harness();
  let rotations = 0;
  f.ports.rotate = async () => { rotations++; throw new Error("unexpected rotation"); };
  expect(await f.recover()).toBe(true);
  const original = f.read();
  expect(original?.state).toBe("owed");
  f.h.now = RESET + 1000;
  f.h.observation.capacity = "available";
  f.h.observation.observedAt = f.h.now;
  expect(await f.recover()).toBe(true);
  expect(f.read()).toEqual(original);
  expect(f.h.sent).toEqual([]);
  expect(rotations).toBe(0);
  await expect(f.guard()).rejects.toThrow("Explicit continuation");
  f.h.observation.evidence.externalPromptAfterCut = true;
  expect(await f.recover()).toBe(false);
  expect(f.read()?.state).toBe("settled");
});

test("high utilization alone never rotates the seat", async () => {
  const f = harness();
  f.h.observation.evidence = { turn: "terminal", message: null };
  f.h.observation.usedPercent = 99;
  f.ports.rotate = async () => { throw new Error("unexpected rotation"); };
  expect(await f.recover()).toBe(false);
  expect(f.read()).toBeNull();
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

test("a fresh process cannot deliver an acknowledged limit incident a second time", async () => {
  harness();
  const project = "project-limit-restart";
  await queueUsageLimit(project, "terminal-turn", "Review stopped");
  const delivered: string[] = [];
  await deliverUsageLimits(project, async key => { delivered.push(key); return true; });
  expect(delivered).toHaveLength(1);
  const modulePath = JSON.stringify(new URL("./usageLimit.ts", import.meta.url).pathname);
  const program = [
    "import { queueUsageLimit, deliverUsageLimits } from " + modulePath,
    'await queueUsageLimit("project-limit-restart", "terminal-turn", "Review stopped")',
    'await queueUsageLimit("project-limit-restart", "next-turn", "Another stop")',
    'await deliverUsageLimits("project-limit-restart", async (_, text) => { console.log(text); return true; })',
  ].join("\n");
  const child = Bun.spawn([process.execPath, "-e", program], { env: process.env, stdout: "pipe", stderr: "inherit" });
  expect(await child.exited).toBe(0);
  expect((await new Response(child.stdout).text()).trim()).toBe("Another stop");
});
