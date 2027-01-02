import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { RuntimeHostUnavailableError } from "./client";
import { DeliveryProgressStore } from "./deliveryProgress";
import type { EngineHost, HostState, QueueEntry, RuntimeEvent } from "./engineHost";
import { StructuredDeliveryQueue, type StructuredDeliveryEffect, type StructuredDeliveryQueuePort } from "./structuredDeliveryQueue";

/*
 * Incident 2026-12-22: a message waited two minutes after its recipient's turn
 * ended. The journal keeps every kill boundary forever, each general pass paged
 * through all of them, and the one pass at a time held every conversation. The
 * clock here is virtual, and the journal is a fake with a set answer time.
 */

const START = Date.parse("2026-12-22T08:00:00Z");
const PAGE = 100;
const TERMINAL = new Set(["delivered", "failed", "uncertain"]);
const RPC_DEADLINE_MS = 10_000;

beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(START); });
afterEach(() => { jest.useRealTimers(); });

/** Moves the clock in small steps and lets every settled promise run between. */
async function advance(ms: number, until: () => boolean = () => false): Promise<number> {
  let passed = 0;
  while (passed < ms && !until()) {
    jest.advanceTimersByTime(25);
    passed += 25;
    for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
  }
  return passed;
}

type Op = { id: string; conversationId: string; status: string; reason: string | null; revision: number; seq: number };

function journal(options: { boundaries?: number; answerMs?: number } = {}) {
  const ops = new Map<string, Op>();
  const boundaries: StructuredDeliveryEffect[] = Array.from({ length: options.boundaries ?? 0 }, (_, index) => ({
    id: `kill-boundary:old-${index}`, kind: "runtime.kill-boundary", eventSeq: index + 1,
    payload: { operationId: `old-${index}`, conversationId: `conversation_old-${index}`, admissionEventSeq: index + 1 },
  }));
  let seq = boundaries.length;
  const reads = { general: 0, keyed: 0 };
  /** Conversations whose keyed reads never answer, and how many more do not. */
  const hung = new Map<string, number>();
  let hangGeneral = false;
  const answer = async <T>(value: () => T, silent = false): Promise<T> => {
    await new Promise(resolve => setTimeout(resolve, silent ? RPC_DEADLINE_MS : options.answerMs ?? 0));
    if (silent) throw new RuntimeHostUnavailableError("runtime host request timed out");
    return value();
  };
  const list = (kinds: readonly string[] | undefined, after = 0, conversationId?: string) => [
    ...boundaries,
    ...[...ops.values()].filter(op => !TERMINAL.has(op.status)).map(op => ({
      id: `effect:${op.id}`, kind: "runtime.send", eventSeq: op.seq,
      payload: { kind: "send", operationId: op.id, conversationId: op.conversationId, text: op.id, policy: "queue" },
    })),
  ].filter(effect => (!kinds || kinds.includes(effect.kind)) && effect.eventSeq > after
    && (conversationId === undefined || effect.payload.conversationId === conversationId)).slice(0, PAGE);
  const port: StructuredDeliveryQueuePort = {
    effects: async (kinds, after) => {
      reads.general += 1;
      return answer(() => list(kinds, after), hangGeneral);
    },
    effectsForConversation: async (conversationId, kinds, after) => {
      reads.keyed += 1;
      const left = hung.get(conversationId) ?? 0;
      if (left > 0) hung.set(conversationId, left - 1);
      return answer(() => list(kinds, after, conversationId), left > 0);
    },
    status: async id => answer(() => {
      const op = ops.get(id);
      return op ? { status: op.status, revision: op.revision, reason: op.reason } : null;
    }),
    settled: async () => false,
    hostClaim: async () => "owner:1",
    diagnosticError: () => {},
    transition: async (id, status, details, transitionOptions) => answer(() => {
      const op = ops.get(id)!;
      if (transitionOptions?.fromStatuses && !transitionOptions.fromStatuses.includes(op.status as never)) {
        throw new Error("runtime operation moved before its transition");
      }
      if (op.status !== status) op.revision += 1;
      op.status = status;
      op.reason = details?.reason ?? null;
    }),
  };
  return {
    port, ops, reads, hung,
    hangGeneral(value: boolean) { hangGeneral = value; },
    admit(id: string, conversationId: string) {
      seq += 1;
      ops.set(id, { id, conversationId, status: "queued", reason: null, revision: 1, seq });
    },
  };
}

function recipient(controlState: boolean) {
  const sent: Array<{ id: string; at: number }> = [];
  let turn: string | null = "turn-running";
  let flags: string[] = [];
  const state = (): HostState => ({
    status: turn ? "active" : "idle", sessionKey: "session", endpoint: "test:host", pid: 1, processStartIdentity: "1",
    eventCursor: 0, protocolVersion: "test", activeTurnRef: turn, pendingAttention: [], activeFlags: flags, account: null,
  });
  const host: EngineHost = {
    supportsSteer: false, sendWaitsForRunningTurn: true,
    attach: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {} }),
    send: async (entry: QueueEntry) => {
      sent.push({ id: entry.id, at: Date.now() });
      return { outcome: "turn-started", turnId: `turn-${entry.id}` };
    },
    interrupt: async () => {}, answer: async () => {}, health: async () => state(), release: async () => {},
    ...(controlState ? { agentControlState: () => ({ status: turn ? "active" as const : "idle" as const, turnId: turn,
      idle: turn === null, sessionKey: "session", activeFlags: flags }) } : {}),
  } as EngineHost;
  return { host, sent,
    endTurn() { turn = null; flags = []; },
    compactInsideTurn() { flags = ["compacting"]; } };
}

function fixture(options: { boundaries?: number; answerMs?: number; controlState?: boolean } = {}) {
  const j = journal(options);
  const hosts = new Map<string, ReturnType<typeof recipient>>();
  const at = (id: string) => {
    let entry = hosts.get(id);
    if (!entry) { entry = recipient(options.controlState ?? true); hosts.set(id, entry); }
    return entry;
  };
  const progress = new DeliveryProgressStore(null, () => Date.now());
  const start = () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The controller's own wiring: a scheduled retry and a one-second watchdog.
    const drain = () => void queue.drain().catch(() => retry());
    const retry = () => { timer ??= setTimeout(() => { timer = undefined; drain(); }, 1_000); };
    const queue: StructuredDeliveryQueue = new StructuredDeliveryQueue({ ...j.port, progress }, id => hosts.get(id)?.host ?? null, async () => false, retry);
    const watchdog = setInterval(() => void queue.tick().catch(() => {}), 1_000);
    return { queue, drain, stop: () => { clearInterval(watchdog); clearTimeout(timer); queue.retire(); } };
  };
  return { ...j, at, start, progress };
}

const A = "conversation_a";
const B = "conversation_b";

/** The incident's journal: 8 425 boundaries, each request answered in 0.7 s. */
const INCIDENT = { boundaries: 8_425, answerMs: 700 };

test("a message waiting for a turn is dispatched within 5 seconds of its end, with a pass already running", async () => {
  const f = fixture(INCIDENT);
  const run = f.start();
  f.admit("waiting", A);
  const a = f.at(A);
  run.drain();
  await advance(400_000, () => f.progress.get("waiting")?.waitReason === "awaiting-turn");
  a.compactInsideTurn();
  await advance(10_000);
  run.drain();
  await advance(100);
  a.endTurn();
  void run.queue.wakeConversation(A);
  const waited = await advance(400_000, () => a.sent.length > 0);
  expect(waited).toBeLessThanOrEqual(5_000);
  run.stop();
});

test("a general pass reads no page of retained boundaries, and an older boundary still ends its message", async () => {
  const f = fixture({ boundaries: 8_425 });
  const run = f.start();
  f.at(A).endTurn();
  f.admit("after-boundary", A);
  const old = "conversation_old-7";
  f.at(old).endTurn();
  f.ops.set("before-boundary", { id: "before-boundary", conversationId: old, status: "queued", reason: null, revision: 1, seq: 3 });
  const before = f.reads.general;
  run.drain();
  await advance(500);
  expect(f.reads.general - before).toBe(1);
  expect(f.at(A).sent.map(entry => entry.id)).toEqual(["after-boundary"]);
  expect(f.at(old).sent).toEqual([]);
  expect(f.ops.get("before-boundary")?.status).toBe("failed");
  run.stop();
});

test("a journal read of one conversation that hangs does not hold another's turn end", async () => {
  const f = fixture({ answerMs: 50 });
  const run = f.start();
  f.admit("for-a", A);
  f.admit("for-b", B);
  f.at(A); f.at(B);
  run.drain();
  await advance(1_000);
  f.hung.set(A, Infinity);
  f.hangGeneral(true);
  f.at(A).endTurn();
  void run.queue.wakeConversation(A).catch(() => {});
  run.drain();
  await advance(500);
  f.at(B).endTurn();
  void run.queue.wakeConversation(B);
  const waited = await advance(60_000, () => f.at(B).sent.length > 0);
  expect(waited).toBeLessThanOrEqual(1_000);
  expect(f.at(A).sent).toEqual([]);
  // And A recovers within the back-off once its journal answers again.
  f.hung.delete(A); f.hangGeneral(false);
  const recovered = await advance(60_000, () => f.at(A).sent.length > 0);
  expect(recovered).toBeLessThanOrEqual(5_000);
  run.stop();
});

test("a single unanswered read of the recipient itself is asked again within a second or two", async () => {
  const f = fixture({ answerMs: 50 });
  const run = f.start();
  f.admit("waiting", A);
  f.at(A);
  run.drain();
  await advance(1_000);
  f.hung.set(A, 1);
  f.at(A).endTurn();
  void run.queue.wakeConversation(A);
  expect(await advance(60_000, () => f.at(A).sent.length > 0)).toBeLessThanOrEqual(2_000);
  await advance(30_000);
  expect(f.at(A).sent).toHaveLength(1);
  run.stop();
});

test("a turn that ends while its own conversation is being drained gets a fresh pass", async () => {
  const f = fixture({ answerMs: 400 });
  const run = f.start();
  f.admit("waiting", A);
  f.at(A);
  void run.queue.wakeConversation(A);
  // The pass has judged the turn still running when it ends.
  await advance(60_000, () => f.progress.get("waiting")?.waitReason === "awaiting-turn");
  f.at(A).endTurn();
  void run.queue.wakeConversation(A);
  expect(await advance(60_000, () => f.at(A).sent.length > 0)).toBeLessThanOrEqual(5_000);
  run.stop();
});

test("two waiting messages keep their order and are each sent once under repeated wakes", async () => {
  const f = fixture({ answerMs: 200 });
  const run = f.start();
  f.admit("first", A);
  f.admit("second", A);
  f.at(A);
  run.drain();
  await advance(2_000);
  f.at(A).endTurn();
  for (let wake = 0; wake < 5; wake += 1) { void run.queue.wakeConversation(A); run.drain(); }
  await advance(20_000);
  expect(f.at(A).sent.map(entry => entry.id)).toEqual(["first", "second"]);
  run.stop();
});

test.each([["states its turn", true], ["answers only a health read", false]] as const)(
  "a restart between the turn end and its wake costs at most 5 seconds (host %s)", async (_name, controlState) => {
    const f = fixture({ answerMs: 50, controlState });
    const first = f.start();
    f.admit("waiting", A);
    f.at(A);
    first.drain();
    await advance(1_000);
    expect(f.progress.get("waiting")?.waitReason).toBe("awaiting-turn");
    first.stop();
    f.at(A).endTurn();
    // The successor hears of no turn end and starts no pass of its own: every
    // general listing hangs, so only its watchdog can find the message.
    f.hangGeneral(true);
    const second = f.start();
    expect(await advance(60_000, () => f.at(A).sent.length > 0)).toBeLessThanOrEqual(5_000);
    await advance(20_000);
    expect(f.at(A).sent).toHaveLength(1);
    second.stop();
  });

test("failed listings are retried a few seconds apart, however long the journal has been away", async () => {
  const f = fixture();
  const attempts: number[] = [];
  const effects = f.port.effects;
  let away = true;
  f.port.effects = async (...args) => {
    attempts.push(Date.now());
    if (away) throw new RuntimeHostUnavailableError("runtime host is unavailable");
    return effects(...args);
  };
  const run = f.start();
  run.drain();
  await advance(120_000);
  const gaps = attempts.slice(1).map((at, index) => at - attempts[index]!);
  expect(gaps.length).toBeGreaterThan(20);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(3_100);
  away = false;
  f.at(A).endTurn();
  f.admit("waiting", A);
  expect(await advance(60_000, () => f.at(A).sent.length > 0)).toBeLessThanOrEqual(5_000);
  run.stop();
});
