import { hostControlFactsFromHealth } from "@/lib/agentState/control";
import { DeliveryEffectPages } from "./deliveryEffectPages";
import { RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import { expect, test, setSystemTime } from "bun:test";

import { StructuredSendRefusedError, type DeliveryReceipt, type EngineHost, type HostState, type QueueEntry, type RuntimeEvent } from "./engineHost";
import { DeliveryProgressStore } from "./deliveryProgress";
import { cancelDeliveryWakeForKick, DeliveryWake } from "./deliveryWake";
import { DELIVERY_WAIT_REASONS } from "./deliveryWaitReason";
import {
  StructuredDeliveryQueue,
  type StructuredDeliveryEffect,
  type StructuredDeliveryQueuePort,
  type StructuredDeliveryQueueTiming,
} from "./structuredDeliveryQueue";
import { deliveryStalledText } from "@/components/runtime/deliveryWait";
import { translate } from "@/lib/i18n";
import { structuredContent } from "./structuredContent";
import { en } from "@/lib/i18n/en";
import { uk } from "@/lib/i18n/uk";
import { observeDeliveryEcho } from "./structuredDeliveryController";

/*
 * Incident 2026-10-06: two operator messages waited 409 s and 515 s before
 * host dispatch and nothing recorded why. These drive the delivery queue with
 * fault injection on fakes only: no registry, no runtime host, no state
 * directory. A hanging target, a lost wake, a lock delay and a late
 * acknowledgement each have to leave the other conversation's delivery alone,
 * leave a truthful wait reason, and produce at most one host input for the
 * original operation.
 */

const TERMINAL = new Set(["delivered", "failed", "uncertain", "rejected", "turn-started", "steered"]);

interface JournalOp {
  operationId: string;
  conversationId: string;
  text: string;
  policy: "queue" | "interrupt-active" | "steer-if-active" | "steer-or-queue";
  status: string;
  revision: number;
  reason: string | null;
  seq: number;
}

/** An in-memory journal with the real one's two rules that matter here: a
    terminal operation leaves the effect listing, and no transition leaves a
    terminal status. */
function fakeJournal() {
  const ops = new Map<string, JournalOp>();
  let seq = 0;
  const transitions: Array<[string, string]> = [];
  let delay: (operationId: string, status: string) => Promise<void> = async () => {};
  let loseAck: (operationId: string, status: string) => boolean = () => false;
  return {
    ops,
    transitions,
    admit(operationId: string, conversationId: string, policy: JournalOp["policy"] = "queue") {
      seq += 1;
      ops.set(operationId, { operationId, conversationId, text: `text of ${operationId}`, policy, status: "queued", revision: 1, reason: null, seq });
    },
    delayTransitions(next: typeof delay) { delay = next; },
    loseAcknowledgements(next: typeof loseAck) { loseAck = next; },
    port(extra: Partial<StructuredDeliveryQueuePort> = {}, claim = "owner:1"): StructuredDeliveryQueuePort {
      return {
        effects: async (): Promise<StructuredDeliveryEffect[]> => [...ops.values()]
          .filter((op) => !TERMINAL.has(op.status))
          .map((op) => ({
            id: `effect:${op.operationId}`,
            kind: "runtime.send",
            eventSeq: op.seq,
            payload: { kind: "send", operationId: op.operationId, conversationId: op.conversationId, text: op.text, policy: op.policy },
          })),
        status: async (operationId) => {
          const op = ops.get(operationId);
          return op ? { status: op.status, revision: op.revision, reason: op.reason } : null;
        },
        settled: async () => false,
        hostClaim: async () => claim,
        transition: async (operationId, status, details, options) => {
          await delay(operationId, status);
          const op = ops.get(operationId);
          if (!op) throw new Error("runtime operation is unknown");
          if (options?.fromStatuses && !options.fromStatuses.includes(op.status as never)) {
            throw new Error("runtime operation moved before its transition");
          }
          if (TERMINAL.has(op.status)) {
            if (op.status === status) return;
            throw new Error("runtime operation transition is invalid");
          }
          if (op.status !== status) {
            op.status = status;
            op.revision += 1;
          }
          op.reason = details?.reason ?? (status === "queued" ? op.reason : null);
          transitions.push([operationId, status]);
          if (loseAck(operationId, status)) throw new Error("runtime host request timed out");
        },
        ...extra,
      };
    },
  };
}

function idleState(activeTurnRef: string | null = null): HostState {
  return {
    status: activeTurnRef ? "active" : "idle",
    sessionKey: "session-one",
    endpoint: "test:host",
    pid: 1,
    processStartIdentity: "1",
    eventCursor: 0,
    protocolVersion: "test",
    activeTurnRef,
    pendingAttention: [],
    activeFlags: [],
    account: null,
  };
}

function fakeHost(send: (entry: QueueEntry) => Promise<DeliveryReceipt>, health: () => HostState = () => idleState()) {
  const inputs: string[] = [];
  const interrupts: string[] = [];
  const engine: EngineHost = {
    supportsSteer: true,
    attach: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {} }),
    send: async (entry) => { inputs.push(entry.id); return send(entry); },
    interrupt: async (turnRef) => { interrupts.push(turnRef); },
    answer: async () => {},
    health: async () => health(),
    release: async () => {},
  };
  return { engine, inputs, interrupts };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const delivered = (): Promise<DeliveryReceipt> => Promise.resolve({ outcome: "turn-started", turnId: "turn-next" });
const never = (): Promise<DeliveryReceipt> => new Promise(() => {});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function clock(start = Date.parse("2026-10-06T12:00:00.000Z")) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

function queueFor(
  port: StructuredDeliveryQueuePort,
  hosts: Record<string, EngineHost>,
  timing: Partial<StructuredDeliveryQueueTiming>,
  onWake: () => void = () => {},
): StructuredDeliveryQueue {
  return new StructuredDeliveryQueue(port, (conversationId) => hosts[conversationId] ?? null,
    undefined, onWake, undefined, undefined, undefined, undefined, timing);
}

test("operation timing splits one real queue delivery without changing its phases", async () => {
  const time = clock();
  const progress = new DeliveryProgressStore(null, time.now);
  const journal = fakeJournal();
  journal.admit("timed-send", "timed-conversation");
  progress.note("timed-send", "timed-conversation", { waitReason: "queued" });
  const host = fakeHost(delivered);
  host.engine.send = async (entry, _first, authorize, mark) => {
    host.inputs.push(entry.id);
    for (const name of ["codex-prepare", "codex-confirmed-read", "codex-confirmed", "codex-input-ready", "codex-rpc-start", "codex-rpc-end"] as const) {
      time.advance(100);
      mark?.(name);
    }
    authorize?.();
    time.advance(100);
    const at = new Date(time.now()).toISOString();
    time.advance(100);
    observeDeliveryEcho(progress, "timed-conversation", { operationId: entry.id, at, attachedAt: new Date(time.now()).toISOString() });
    return delivered();
  };
  const queue = queueFor(journal.port({ progress }), { "timed-conversation": host.engine }, { now: time.now });
  try {
    await queue.drainFreshAdmission("timed-conversation");
    const record = progress.get("timed-send")!;
    expect(host.inputs).toEqual(["timed-send"]);
    expect(record.terminal?.state).toBe("delivered");
    expect(record.timingMarks?.map(m => m.mark)).toEqual([
      "queue-kick", "host-send", "codex-prepare", "codex-confirmed-read", "codex-confirmed", "codex-input-ready",
      "codex-rpc-start", "codex-rpc-end", "echo-received", "echo-attached",
    ]);
    const stamps = record.timingMarks!.map(m => Date.parse(m.at));
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
    expect(stamps.slice(2).map((at, i) => at - stamps[i + 1]!)).toEqual(Array(8).fill(100));
    expect(record.phaseHistory?.filter(p => p.phase === "engine-echo")).toHaveLength(1);
  } finally { queue.retire(); progress.close(); }
});

test("a failed timing sink cannot refuse queue dispatch", async () => {
  const journal = fakeJournal();
  journal.admit("timing-refused", "conversation");
  const progress = new DeliveryProgressStore(null);
  progress.mark = () => { throw new Error("timing unavailable"); };
  const host = fakeHost(delivered);
  const queue = queueFor(journal.port({ progress }), { conversation: host.engine }, {});
  try {
    await queue.drain();
    expect(host.inputs).toEqual(["timing-refused"]);
    expect(progress.get("timing-refused")?.terminal?.state).toBe("delivered");
  } finally { queue.retire(); progress.close(); }
});

test("batch timing stays with each original operation and ignores foreign or replayed echoes", async () => {
  const time = clock();
  const progress = new DeliveryProgressStore(null, time.now);
  const journal = fakeJournal();
  for (const id of ["batch-a", "batch-b"]) {
    journal.admit(id, "batch-conversation");
    progress.note(id, "batch-conversation", { waitReason: "queued" });
  }
  const host = fakeHost(delivered);
  Object.assign(host.engine, { coalescesQueuedInput: true, sendWaitsForRunningTurn: true, supportsSteer: false, supportsQueuedSend: false });
  const at = new Date(time.now()).toISOString();
  host.engine.send = async (entry, _first, authorize, mark) => {
    authorize?.();
    host.inputs.push(entry.id);
    expect(entry.parts?.map(p => p.operationId)).toEqual(["batch-a", "batch-b"]);
    mark?.("codex-prepare");
    const echo = { operationId: entry.id, memberOperationIds: ["batch-a", "batch-b"], at, attachedAt: at };
    observeDeliveryEcho(progress, "foreign-conversation", echo);
    observeDeliveryEcho(progress, "batch-conversation", echo, false);
    expect(progress.get("batch-a")?.engineEchoAt).toBeUndefined();
    observeDeliveryEcho(progress, "batch-conversation", echo);
    return delivered();
  };
  const queue = queueFor(journal.port({ progress, coalescesConversation: () => true,
    bindDeliveryBatch: async () => true }), { "batch-conversation": host.engine }, { now: time.now });
  try {
    await queue.drainFreshAdmission("batch-conversation");
    expect(host.inputs).toHaveLength(1);
    for (const id of ["batch-a", "batch-b"]) {
      const record = progress.get(id)!;
      expect(record.terminal?.state).toBe("delivered");
      expect(record.engineEchoAt).toBe(at);
      expect(record.timingMarks?.map(m => m.mark)).toEqual([
        "queue-kick", "host-send", "codex-prepare", "echo-received", "echo-attached",
      ]);
    }
  } finally { queue.retire(); progress.close(); }
});

test("every wait reason has a sentence in both interface languages", () => {
  for (const reason of DELIVERY_WAIT_REASONS) {
    expect(en[`delivery.wait.${reason}` as keyof typeof en]).toBeTruthy();
    expect(uk[`delivery.wait.${reason}` as keyof typeof uk]).toBeTruthy();
  }
});

test("an observer during listing backoff preserves the accepted retry deadline", async () => {
  const time = clock(0);
  let timerId = 0;
  const timers = new Map<number, { at: number; work: () => void }>();
  const queueRef: { current: StructuredDeliveryQueue | null } = { current: null };
  const wake = new DeliveryWake(() => { void queueRef.current?.drain(); }, {
    now: time.now,
    set: (work, delay) => { const id = ++timerId; timers.set(id, { at: time.now() + delay, work }); return id as unknown as ReturnType<typeof setTimeout>; },
    clear: id => { timers.delete(id as unknown as number); },
  });
  const journal = fakeJournal();
  let listings = 0;
  const port = journal.port({
    effects: async () => { listings++; throw new Error("effect listing refused"); },
    progress: new DeliveryProgressStore(null, time.now),
  });
  const queue = new StructuredDeliveryQueue(port, () => null, undefined, () => wake.schedule(1_000), undefined, undefined, undefined, undefined,
    { now: time.now });
  queueRef.current = queue;

  await expect(queue.drain()).rejects.toThrow("effect listing refused");
  expect(listings).toBe(1);
  expect(queue.canStartPass()).toBe(false);

  // The controller's initial retry is due at t=25. Running it finds the queue
  // still in listing backoff and accepts the next wake for t=1,025.
  expect(wake.schedule(25)).toBe(true);
  time.advance(25);
  const [retry] = [...timers.entries()];
  expect(retry?.[1].at).toBe(25);
  timers.delete(retry![0]);
  retry![1].work();
  expect([...timers.values()].map(timer => timer.at)).toEqual([1_025]);
  time.advance(900);

  // A non-fresh observer cannot start a pass during backoff, so it must leave
  // the accepted wake in place. drain() asks for another retry, which must not
  // move the earlier deadline.
  cancelDeliveryWakeForKick(wake, false, queue.canStartPass());
  await queue.drain();
  expect(listings).toBe(1);
  expect([...timers.values()].map(timer => timer.at)).toEqual([1_025]);

  cancelDeliveryWakeForKick(wake, true, queue.canStartPass());
  expect(timers.size).toBe(0);
});

test("a hanging target holds only its own conversation: another delivers within its pass budget and the hung send is never repeated", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const hung = fakeHost(never);
  const other = fakeHost(delivered);
  journal.admit("op-a", "conversation-a");
  journal.admit("op-b", "conversation-b");
  const queue = queueFor(journal.port({ progress }), { "conversation-a": hung.engine, "conversation-b": other.engine },
    { passBudgetMs: 40, stallMs: 5_000, safetyPassMs: 60_000, interruptReconcileMs: 30_000, now: time.now });

  const started = performance.now();
  await queue.drain();
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(journal.ops.get("op-b")!.status).toBe("delivered");
  expect(progress.get("op-b")?.terminal?.state).toBe("delivered");

  /* The next admission to the other conversation is not held behind the hang. */
  journal.admit("op-b2", "conversation-b");
  const admitted = performance.now();
  await queue.drainAfterAdmission();
  expect(performance.now() - admitted).toBeLessThan(1_000);
  expect(journal.ops.get("op-b2")!.status).toBe("delivered");

  /* Passes and watchdog ticks keep finding the hung send and never hand it over again. */
  for (let pass = 0; pass < 3; pass += 1) {
    time.advance(2_000);
    await queue.drain();
    await queue.tick();
  }
  expect(hung.inputs).toEqual(["op-a"]);
  expect(other.inputs).toEqual(["op-b", "op-b2"]);
  const record = progress.get("op-a")!;
  expect(record.waitReason).toBe("dispatching");
  expect(record.attempt).toBe(1);
  /* Past the stall bound the record says it is stalled, within ten seconds of the hang. */
  expect(record.stalledSince).not.toBeNull();
  expect(Date.parse(record.stalledSince!) - Date.parse(record.phaseSince)).toBeLessThanOrEqual(10_000);
});

test("a lost admission wake is replaced by the watchdog, and the record keeps the evidence", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const target = fakeHost(delivered);
  const queue = queueFor(journal.port({ progress }), { "conversation-a": target.engine },
    { passBudgetMs: 1_000, safetyPassMs: 5_000, now: time.now });
  /* Admitted, and the drain request that should follow never arrives. */
  journal.admit("op-lost", "conversation-a");
  time.advance(5_000);
  await queue.tick();
  expect(target.inputs).toEqual(["op-lost"]);
  const record = progress.get("op-lost")!;
  expect(record.terminal?.state).toBe("delivered");
  expect(record.wakeLostAt).not.toBeNull();
});

test("an overdue wake of a send the journal does not hold yet goes to the drain that holds it, and the queue does not spin on it", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  let listings = 0;
  const handed: string[][] = [];
  const base = journal.port({ progress });
  const queue = queueFor({
    ...base,
    effects: async (...args) => { listings += 1; return base.effects(...args); },
    unlistedWakeDue: (records) => { handed.push(records.map((record) => record.operationId)); },
  }, {}, { safetyPassMs: 60_000, now: time.now });
  await queue.drain();
  const listedBefore = listings;
  /* Held before the journal, with a wake from the drain that holds it. */
  time.advance(10);
  progress.note("op-held", "conversation-a", { waitReason: "evidence-unreadable", nextWakeMs: 1_000 });
  time.advance(3_000);
  await queue.tick();
  /* Newer than the last listing: one pass looks for it in the journal. */
  expect(listings).toBe(listedBefore + 1);
  expect(handed).toEqual([]);
  time.advance(1_000);
  await queue.tick();
  await queue.tick();
  expect(listings).toBe(listedBefore + 1);
  expect(handed).toEqual([["op-held"], ["op-held"]]);
});

test("a lost turn-end wake costs less than one safety interval: the waiting send is delivered once by the watchdog", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  let turn: string | null = "turn-running";
  const target = fakeHost(delivered, () => idleState(turn));
  const queue = queueFor(journal.port({ progress }), { "conversation-a": target.engine },
    { passBudgetMs: 1_000, safetyPassMs: 5_000, now: time.now });
  journal.admit("op-wait", "conversation-a");
  await queue.drain();
  expect(progress.get("op-wait")?.waitReason).toBe("awaiting-turn");
  expect(progress.get("op-wait")?.nextWakeAt).toBe(new Date(time.now() + 5_000).toISOString());

  /* The turn ends and the event that would have woken the queue is lost. */
  turn = null;
  /* This host cannot say by itself that it is idle, so it is asked again after
     three seconds and not on every tick. */
  time.advance(2_000);
  await queue.tick();
  expect(target.inputs).toEqual([]);
  time.advance(2_000);
  await queue.tick();
  expect(target.inputs).toEqual(["op-wait"]);
  time.advance(1_000);
  await queue.tick();
  expect(target.inputs).toEqual(["op-wait"]);
  time.advance(10_000);
  await queue.tick();
  expect(target.inputs).toEqual(["op-wait"]);
});

test("a lock delay on one conversation's delivery write leaves the other's pass alone and still produces one input", async () => {
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null);
  const slow = fakeHost(delivered);
  const fast = fakeHost(delivered);
  const held = deferred<void>();
  journal.delayTransitions(async (operationId, status) => {
    if (operationId === "op-slow" && status === "delivering") await held.promise;
  });
  journal.admit("op-slow", "conversation-slow");
  journal.admit("op-fast", "conversation-fast");
  const queue = queueFor(journal.port({ progress }), { "conversation-slow": slow.engine, "conversation-fast": fast.engine },
    { passBudgetMs: 50, safetyPassMs: 60_000 });
  await queue.drain();
  expect(slow.inputs).toEqual([]);
  expect(journal.ops.get("op-fast")!.status).toBe("delivered");
  expect(journal.ops.get("op-slow")!.status).toBe("queued");
  /* A pass during the delay leaves the slow conversation to the lane that owns it. */
  await queue.drain();
  held.resolve();
  await sleep(1);
  await queue.drain();
  expect(journal.ops.get("op-slow")!.status).toBe("delivered");
  expect(slow.inputs).toEqual(["op-slow"]);
  expect(fast.inputs).toEqual(["op-fast"]);
});

test("a late acknowledgement after the background deadline fenced the send is refused, delivers nothing twice, and frees the conversation", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const first = deferred<DeliveryReceipt>();
  let calls = 0;
  const target = fakeHost(() => (calls++ === 0 ? first.promise : delivered()));
  journal.admit("op-late", "conversation-a");
  const queue = queueFor(journal.port({ progress }), { "conversation-a": target.engine },
    { passBudgetMs: 30, stallMs: 1_000, safetyPassMs: 60_000, now: time.now });
  await queue.drain();
  expect(journal.ops.get("op-late")!.status).toBe("delivering");

  /* The settlement deadline ends it the way `fenceOperation` does: unverified. */
  journal.ops.get("op-late")!.status = "uncertain";
  time.advance(2_000);
  journal.admit("op-next", "conversation-a");
  await queue.drain();
  expect(journal.ops.get("op-next")!.status).toBe("delivered");

  /* The host's answer for the first send arrives after all of that. */
  first.resolve({ outcome: "turn-started", turnId: "turn-late" });
  await sleep(10);
  await queue.drain();
  expect(journal.ops.get("op-late")!.status).toBe("uncertain");
  expect(target.inputs).toEqual(["op-late", "op-next"]);
});

test("a lost acknowledgement of the delivered transition never brings the send back", async () => {
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null);
  const target = fakeHost(delivered);
  journal.loseAcknowledgements((operationId, status) => operationId === "op-ack" && status === "delivered");
  journal.admit("op-ack", "conversation-a");
  const queue = queueFor(journal.port({ progress }), { "conversation-a": target.engine }, { safetyPassMs: 60_000 });
  await queue.drain();
  await queue.drain();
  await queue.drain();
  expect(journal.ops.get("op-ack")!.status).toBe("delivered");
  expect(target.inputs).toEqual(["op-ack"]);
  expect(progress.get("op-ack")?.terminal?.state).toBe("delivered");
});

test("across executor succession the original operation reaches the host at most once", async () => {
  for (const claimMoved of [false, true]) {
    const journal = fakeJournal();
    const answer = deferred<DeliveryReceipt>();
    const target = fakeHost(() => answer.promise);
    journal.admit("op-succession", "conversation-a");
    const predecessor = queueFor(journal.port(), { "conversation-a": target.engine }, { passBudgetMs: 20, safetyPassMs: 60_000 });
    await predecessor.drain();
    expect(journal.ops.get("op-succession")!.status).toBe("delivering");
    predecessor.retire();

    /* The successor reads the same journal. With the writer claim unchanged the
       row stays its owner's; with the claim moved it is ended unverified. */
    const successor = queueFor(journal.port({}, claimMoved ? "owner:2" : "owner:1"), { "conversation-a": target.engine },
      { passBudgetMs: 20, safetyPassMs: 60_000 });
    await successor.drain();
    await successor.drain();
    answer.resolve({ outcome: "turn-started", turnId: "turn-one" });
    await sleep(10);
    await successor.drain();
    expect(target.inputs).toEqual(["op-succession"]);
    expect(journal.ops.get("op-succession")!.status).toBe(claimMoved ? "uncertain" : "delivered");
  }
});

test("a crash at the transport and confirmation boundary leaves one input and an unverified answer, under any later executor", async () => {
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null);
  /* The host took the input and the connection broke before it answered. */
  const target = fakeHost(async () => { throw new Error("structured host connection closed"); });
  journal.admit("op-boundary", "conversation-a");
  const first = queueFor(journal.port({ progress }), { "conversation-a": target.engine }, { safetyPassMs: 60_000 });
  await first.drain();
  expect(journal.ops.get("op-boundary")!.status).toBe("uncertain");
  const successor = queueFor(journal.port({ progress }), { "conversation-a": target.engine }, { safetyPassMs: 60_000 });
  await successor.drain();
  await successor.tick();
  expect(target.inputs).toEqual(["op-boundary"]);
  expect(progress.get("op-boundary")?.terminal?.state).toBe("uncertain");
});

test("an interrupt-active send whose interrupt makes no progress for thirty seconds reconciles under its original key", async () => {
  for (const evidence of [false, true]) {
    const time = clock();
    const journal = fakeJournal();
    const progress = new DeliveryProgressStore(null, time.now);
    let turn: string | null = "turn-stuck";
    const target = fakeHost(delivered, () => idleState(turn));
    const probes: string[] = [];
    journal.admit("op-interrupt", "conversation-a", "interrupt-active");
    const queue = queueFor(journal.port({
      progress,
      confirmedDelivery: async (operationId) => { probes.push(operationId); return evidence; },
    }), { "conversation-a": target.engine }, { passBudgetMs: 1_000, safetyPassMs: 60_000, interruptReconcileMs: 30_000, now: time.now });

    await queue.drain();
    expect(target.interrupts).toEqual(["turn-stuck"]);
    expect(progress.get("op-interrupt")?.waitReason).toBe("interrupting");
    time.advance(10_000);
    await queue.drain();
    expect(probes).toEqual([]);

    time.advance(21_000);
    await queue.drain();
    expect(probes).toEqual(["op-interrupt"]);
    if (evidence) {
      /* The host's own record shows it arrived: settled, nothing sent. */
      expect(journal.ops.get("op-interrupt")!.status).toBe("delivered");
      expect(target.inputs).toEqual([]);
      continue;
    }
    const record = progress.get("op-interrupt")!;
    expect(record.waitReason).toBe("interrupt-reconciling");
    expect(record.attempt).toBe(2);
    /* The next pass interrupts the running turn again, under the same operation. */
    await queue.drain();
    expect(target.interrupts).toEqual(["turn-stuck", "turn-stuck"]);
    expect(target.inputs).toEqual([]);
    turn = null;
    await queue.drain();
    await queue.drain();
    expect(target.inputs).toEqual(["op-interrupt"]);
    expect(journal.ops.get("op-interrupt")!.status).toBe("delivered");
  }
});

test("a lane whose host call does not answer is reconciled from host evidence and then let go", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  let arrived = false;
  let calls = 0;
  const target = fakeHost(() => (calls++ === 0 ? never() : delivered()));
  journal.admit("op-held", "conversation-a");
  const queue = queueFor(journal.port({ progress, confirmedDelivery: async () => arrived }), { "conversation-a": target.engine },
    { passBudgetMs: 20, stallMs: 5_000, interruptReconcileMs: 30_000, safetyPassMs: 600_000, now: time.now });
  await queue.drain();
  time.advance(31_000);
  await queue.tick();
  /* The watchdog starts the evidence read and waits for none of them. */
  await sleep(5);
  /* No evidence yet: the send keeps its delivering fence and is not repeated. */
  expect(journal.ops.get("op-held")!.status).toBe("delivering");
  expect(progress.get("op-held")?.detail).toContain("no host evidence");
  arrived = true;
  time.advance(31_000);
  await queue.tick();
  await sleep(5);
  expect(journal.ops.get("op-held")!.status).toBe("delivered");
  /* The conversation is free for its next message on the same executor. */
  journal.admit("op-after", "conversation-a");
  await queue.drain();
  await queue.drain();
  expect(target.inputs).toEqual(["op-held", "op-after"]);
  expect(journal.ops.get("op-after")!.status).toBe("delivered");
});

test("an operation that ended where this executor did not see it closes its open record on the next watchdog tick", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const target = fakeHost(delivered, () => idleState("turn-running"));
  journal.admit("op-discarded", "conversation-a");
  const queue = queueFor(journal.port({ progress }), { "conversation-a": target.engine }, { safetyPassMs: 600_000, now: time.now });
  await queue.drain();
  expect(progress.get("op-discarded")?.waitReason).toBe("awaiting-turn");
  /* The operator discards it from another surface. */
  journal.ops.get("op-discarded")!.status = "failed";
  journal.ops.get("op-discarded")!.reason = "delivery-discarded";
  await queue.drain();
  await queue.tick();
  await sleep(5);
  expect(progress.get("op-discarded")?.terminal).toMatchObject({ state: "failed", reason: "delivery-discarded" });
  expect(target.inputs).toEqual([]);
});

test("two executors that both read the operation as queued hand it over once", async () => {
  const journal = fakeJournal();
  const target = fakeHost(delivered);
  journal.admit("op-race", "conversation-a");
  /* Both executors reach the delivering write before either has made it. */
  let arrived = 0;
  const bothThere = deferred<void>();
  journal.delayTransitions(async (operationId, status) => {
    if (operationId !== "op-race" || status !== "delivering") return;
    arrived += 1;
    if (arrived === 2) bothThere.resolve();
    await bothThere.promise;
  });
  const first = queueFor(journal.port(), { "conversation-a": target.engine }, { safetyPassMs: 600_000 });
  const second = queueFor(journal.port(), { "conversation-a": target.engine }, { safetyPassMs: 600_000 });
  await Promise.allSettled([first.drain(), second.drain()]);
  await first.drain().catch(() => undefined);
  await second.drain().catch(() => undefined);
  expect(target.inputs).toEqual(["op-race"]);
  expect(journal.ops.get("op-race")!.status).toBe("delivered");
});

test("an evidence read that never answers holds nobody else: another conversation's lost wake is replaced and its stall is marked on time", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const hung = fakeHost(never);
  const alsoHung = fakeHost(never);
  const other = fakeHost(delivered);
  let evidenceReads = 0;
  journal.admit("op-a", "conversation-a");
  const queue = queueFor(
    journal.port({ progress, confirmedDelivery: () => { evidenceReads += 1; return new Promise<boolean>(() => {}); } }),
    { "conversation-a": hung.engine, "conversation-b": other.engine, "conversation-c": alsoHung.engine },
    { passBudgetMs: 20, stallMs: 4_000, interruptReconcileMs: 30_000, safetyPassMs: 5_000, reconcileReadMs: 30, now: time.now },
  );
  await queue.drain();
  expect(hung.inputs).toEqual(["op-a"]);

  /* B is admitted and its wake is lost; A's reconciliation starts and its
     evidence reader never resolves. */
  journal.admit("op-b", "conversation-b");
  time.advance(31_000);
  const started = performance.now();
  await queue.tick();
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(evidenceReads).toBe(1);
  expect(other.inputs).toEqual(["op-b"]);
  expect(journal.ops.get("op-b")!.status).toBe("delivered");

  /* Later ticks keep working while that read is still pending: a third
     conversation's hung send is marked stalled within its own bound. */
  journal.admit("op-c", "conversation-c");
  await queue.drain();
  time.advance(4_000);
  await queue.tick();
  expect(progress.get("op-c")?.stalledSince).not.toBeNull();
  expect(Date.parse(progress.get("op-c")!.stalledSince!) - Date.parse(progress.get("op-c")!.phaseSince)).toBeLessThanOrEqual(10_000);
  /* One read in flight per lane, and the unanswered one frees its lane at the bound. */
  expect(evidenceReads).toBe(1);
  await sleep(60);
  expect(progress.get("op-a")?.detail).toContain("has not answered");
  expect(progress.get("op-a")?.attempt).toBe(2);
  time.advance(31_000);
  await queue.tick();
  expect(evidenceReads).toBeGreaterThanOrEqual(2);
  expect(hung.inputs).toEqual(["op-a"]);
  expect(journal.ops.get("op-a")!.status).toBe("delivering");
});

test("evidence that answers after its bound still settles the original operation and writes no second input", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  let calls = 0;
  const target = fakeHost(() => (calls++ === 0 ? never() : delivered()));
  const evidence = deferred<boolean>();
  journal.admit("op-late", "conversation-a");
  const queue = queueFor(journal.port({ progress, confirmedDelivery: () => evidence.promise }), { "conversation-a": target.engine },
    { passBudgetMs: 20, stallMs: 4_000, interruptReconcileMs: 30_000, safetyPassMs: 600_000, reconcileReadMs: 20, now: time.now });
  await queue.drain();
  time.advance(31_000);
  await queue.tick();
  await sleep(50);
  expect(progress.get("op-late")?.detail).toContain("has not answered");
  expect(journal.ops.get("op-late")!.status).toBe("delivering");

  evidence.resolve(true);
  await sleep(10);
  expect(journal.ops.get("op-late")!.status).toBe("delivered");
  expect(progress.get("op-late")?.terminal?.state).toBe("delivered");
  /* The conversation moves on, and the original operation reached the host once. */
  journal.admit("op-next", "conversation-a");
  await queue.drain();
  await queue.drain();
  expect(target.inputs).toEqual(["op-late", "op-next"]);
});

for (const step of ["status", "health", "claim", "binding", "delivering-write"] as const) {
  test(`a ${step} step that does not answer is recorded as the step it is, from when it began, and never as a lost wake`, async () => {
    const time = clock();
    const journal = fakeJournal();
    const progress = new DeliveryProgressStore(null, time.now);
    const hang = <T>(): Promise<T> => new Promise<T>(() => {});
    const target = fakeHost(delivered);
    if (step === "health") target.engine.health = () => hang<HostState>();
    if (step === "delivering-write") journal.delayTransitions((_operationId, status) => status === "delivering" ? hang<void>() : Promise.resolve());
    const base = journal.port({ progress });
    const port: StructuredDeliveryQueuePort = {
      ...base,
      ...(step === "status" ? { status: () => hang() } : {}),
      ...(step === "claim" ? { hostClaim: () => hang<string | null>() } : {}),
      ...(step === "binding" ? { bindDeliveryGeneration: () => hang<boolean>() } : {}),
    };
    journal.admit("op-step", "conversation-a");
    const queue = queueFor(port, { "conversation-a": target.engine },
      { passBudgetMs: 20, stallMs: 4_000, safetyPassMs: 5_000, interruptReconcileMs: 30_000, now: time.now });
    const began = time.now();
    await queue.drain();
    /* Nothing is written on the ordinary pass. */
    expect(progress.get("op-step")).toBeNull();

    time.advance(6_000);
    await queue.tick();
    const record = progress.get("op-step")!;
    expect(record.waitReason).toBe("checking");
    expect(record.detail).toContain({
      status: "delivery journal status",
      health: "host state",
      claim: "host writer claim",
      binding: "binding the host generation",
      "delivering-write": "delivering fence",
    }[step]);
    expect(Date.parse(record.phaseSince)).toBe(began);
    expect(Date.parse(record.lastProgressAt)).toBe(began);
    expect(Date.parse(record.stalledSince!)).toBe(time.now());
    expect(record.wakeLostAt).toBeNull();
    expect(record.attempt).toBe(0);

    time.advance(31_000);
    await queue.tick();
    time.advance(11_000);
    await queue.tick();
    const later = progress.get("op-step")!;
    expect(later.waitReason).toBe("checking");
    expect(later.wakeLostAt).toBeNull();
    expect(Date.parse(later.lastProgressAt)).toBe(began);
    expect(target.inputs).toEqual([]);
  });
}

test("a delivery write refused for a busy record lock defers the message with that reason and is retried once", async () => {
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null);
  const target = fakeHost(delivered);
  let busy = true;
  journal.admit("op-busy", "conversation-a");
  let wakes = 0;
  const queue = queueFor(journal.port({
    progress,
    bindDeliveryGeneration: async () => {
      if (busy) throw new Error("the delivery record's write lock is held by another writer");
      return true;
    },
  }), { "conversation-a": target.engine }, { passBudgetMs: 1_000, safetyPassMs: 60_000 }, () => { wakes += 1; });
  await queue.drain();
  expect(target.inputs).toEqual([]);
  expect(journal.ops.get("op-busy")!.status).toBe("queued");
  expect(progress.get("op-busy")?.waitReason).toBe("evidence-unreadable");
  expect(progress.get("op-busy")?.detail).toContain("write lock is held by another writer");
  expect(wakes).toBeGreaterThan(0);
  busy = false;
  await queue.drain();
  expect(target.inputs).toEqual(["op-busy"]);
  expect(journal.ops.get("op-busy")!.status).toBe("delivered");
});

test("a steer whose observation never answers shows a truthful stall within ten seconds, is never called a lost wake and is never steered again", async () => {
  const journal = fakeJournal();
  const time = clock();
  const progress = new DeliveryProgressStore(null, time.now);
  const steers: string[] = [];
  const target = fakeHost(delivered, () => idleState("turn-live"));
  target.engine.steer = async (entry) => {
    steers.push(entry.id);
    /* The write is acknowledged; whether it landed in the turn is never told. */
    return { turnId: "turn-live", observe: () => new Promise(() => {}) };
  };
  const other = fakeHost(delivered);
  journal.admit("op-steer", "conversation-a", "steer-if-active");
  const queue = queueFor(journal.port({ progress }), { "conversation-a": target.engine, "conversation-b": other.engine },
    { passBudgetMs: 1_000, stallMs: 4_000, safetyPassMs: 5_000, now: time.now });

  await queue.drain();
  expect(steers).toEqual(["op-steer"]);
  expect(journal.ops.get("op-steer")!.status).toBe("delivering");
  const handedOverAt = progress.get("op-steer")!.lastProgressAt;

  /* Nine seconds on: the lane ended long ago and the observation still hangs. */
  time.advance(9_000);
  await queue.tick();
  await sleep(5);
  const record = progress.get("op-steer")!;
  expect(record.waitReason).toBe("dispatching");
  expect(record.lastProgressAt).toBe(handedOverAt);
  expect(record.stalledSince).not.toBeNull();
  expect(record.detail).toContain("arrival has not been confirmed");
  for (const lang of ["en", "uk"] as const) {
    const text = deliveryStalledText((key, params) => translate(lang, key, params), record, time.now());
    expect(text).toContain(translate(lang, "delivery.wait.dispatching"));
  }
  expect(steers).toEqual(["op-steer"]);

  /* Another conversation is delivered while this one waits. */
  journal.admit("op-other", "conversation-b");
  await queue.drain();
  expect(other.inputs).toEqual(["op-other"]);
  time.advance(9_000);
  await queue.tick();
  await sleep(5);
  expect(progress.get("op-steer")!.waitReason).toBe("dispatching");
  expect(steers).toEqual(["op-steer"]);
});

/** The injection half of the journal: one operation, and the real journal's
    rule that a `delivering` write over a `delivering` row is answered as a
    replay unless the writer named the statuses it may leave. */
function injectJournal() {
  const text = "extra context";
  const op = { status: "queued", revision: 1, reason: null as string | null };
  const port: StructuredDeliveryQueuePort = {
    effects: async () => ["delivered", "failed", "uncertain"].includes(op.status) ? [] : [{
      id: "effect:op-inject",
      kind: "runtime.inject",
      eventSeq: 1,
      payload: {
        kind: "inject",
        operationId: "op-inject",
        conversationId: "conversation-a",
        text,
        contentDigest: structuredContent(text, []).contentDigest,
        binding: { threadId: "session-one", accountId: null, writerClaim: "owner:1" },
      },
    }],
    status: async () => ({ ...op }),
    settled: async () => false,
    hostClaim: async () => "owner:1",
    injectionBinding: () => ({ threadId: "session-one", accountId: null, writerClaim: "owner:1" }),
    transition: async (_operationId, status, details, options) => {
      if (options?.fromStatuses && !options.fromStatuses.includes(op.status as never)) {
        throw new Error("runtime operation moved before its transition");
      }
      if (op.status === status) return;
      op.status = status;
      op.revision += 1;
      op.reason = details?.reason ?? null;
    },
  };
  return { op, port };
}

test("an injection whose first executor is replaced while its host read hangs reaches the engine once, and the late answer writes nothing", async () => {
  const { op, port } = injectJournal();
  const injections: string[] = [];
  const firstHealth = deferred<HostState>();
  let healthReads = 0;
  const observed = deferred<boolean>();
  const engine = {
    ...fakeHost(delivered).engine,
    health: async () => { healthReads += 1; return healthReads === 1 ? firstHealth.promise : idleState(); },
    inject: async (request: { operationId: string }) => {
      injections.push(request.operationId);
      /* The engine does not deduplicate, and history is not written yet. */
      return { placement: "history" as const, turnId: null, observe: () => observed.promise };
    },
  } as EngineHost;
  const timing = { passBudgetMs: 20, safetyPassMs: 600_000 };
  const first = queueFor(port, { "conversation-a": engine }, timing);
  const second = queueFor(port, { "conversation-a": engine }, timing);

  /* The first executor's pass ends on its budget with the host read open. */
  await first.drain();
  expect(injections).toEqual([]);
  first.retire();
  await second.drain();
  expect(injections).toEqual(["op-inject"]);
  expect(op.status).toBe("delivering");

  /* The late answer of the retired executor's read. */
  firstHealth.resolve(idleState());
  await sleep(20);
  expect(injections).toEqual(["op-inject"]);

  observed.resolve(true);
  await sleep(20);
  expect(op.status).toBe("delivered");
  expect(injections).toEqual(["op-inject"]);
});

test("two live executors that both read an injection as queued insert it once", async () => {
  const { op, port } = injectJournal();
  const injections: string[] = [];
  const bothThere = deferred<void>();
  let arrived = 0;
  const transition = port.transition;
  port.transition = async (operationId, status, details, options) => {
    if (status === "delivering") {
      arrived += 1;
      if (arrived === 2) bothThere.resolve();
      await bothThere.promise;
    }
    return transition(operationId, status, details, options);
  };
  const engine = {
    ...fakeHost(delivered).engine,
    inject: async (request: { operationId: string }) => {
      injections.push(request.operationId);
      return { placement: "history" as const, turnId: null, observe: async () => true };
    },
  } as EngineHost;
  const first = queueFor(port, { "conversation-a": engine }, { safetyPassMs: 600_000 });
  const second = queueFor(port, { "conversation-a": engine }, { safetyPassMs: 600_000 });
  await Promise.allSettled([first.drain(), second.drain()]);
  await sleep(20);
  expect(injections).toEqual(["op-inject"]);
  expect(op.status).toBe("delivered");
});

test("a lost terminal acknowledgement whose repair hangs holds no other conversation's delivery, and its projection still converges", async () => {
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null);
  const first = fakeHost(delivered);
  const second = fakeHost(delivered);
  journal.loseAcknowledgements((operationId, status) => operationId === "op-a" && status === "delivered");
  const repairs: string[] = [];
  const hung = deferred<boolean>();
  /* Owed after the first repair; the second never answers; the third writes it. */
  const projectTerminal = async (operationId: string) => {
    repairs.push(operationId);
    if (repairs.length === 1) return false;
    if (repairs.length === 2) return hung.promise;
    return true;
  };
  journal.admit("op-a", "conversation-a");
  const queue = queueFor(journal.port({ progress, projectTerminal }), { "conversation-a": first.engine, "conversation-b": second.engine },
    { passBudgetMs: 20, safetyPassMs: 60_000, reconcileReadMs: 30 });
  await queue.drain();
  await sleep(1);
  expect(journal.ops.get("op-a")!.status).toBe("delivered");
  expect(repairs).toEqual(["op-a"]);

  /* The next pass restarts the repair, which hangs; B is delivered regardless. */
  journal.admit("op-b", "conversation-b");
  await queue.drain();
  expect(first.inputs).toEqual(["op-a"]);
  expect(repairs).toHaveLength(2);
  expect(second.inputs).toEqual(["op-b"]);
  expect(progress.get("op-b")?.terminal?.state).toBe("delivered");
  /* Within its bound the hung attempt is the only one. */
  journal.admit("op-b2", "conversation-b");
  await queue.drain();
  expect(repairs).toHaveLength(2);
  expect(second.inputs).toEqual(["op-b", "op-b2"]);

  /* Past it, the next pass makes a fresh attempt, and once that one writes
     the projection nothing asks again, the abandoned attempt's late answer
     included. */
  await sleep(50);
  await queue.drain();
  await sleep(1);
  expect(repairs).toHaveLength(3);
  hung.resolve(false);
  await sleep(1);
  await queue.drain();
  await queue.drain();
  expect(repairs).toHaveLength(3);
  expect(first.inputs).toEqual(["op-a"]);
});

test("an interrupt reconciliation whose evidence read never answers lets its lane go at the bound: the send goes out once the turn ends, without a browser, and the late answer writes nothing", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  let turn: string | null = "turn-stuck";
  const target = fakeHost(delivered, () => idleState(turn));
  const evidence = deferred<boolean>();
  let reads = 0;
  journal.admit("op-interrupt", "conversation-a", "interrupt-active");
  const queue = queueFor(journal.port({ progress, confirmedDelivery: () => { reads += 1; return evidence.promise; } }),
    { "conversation-a": target.engine },
    { passBudgetMs: 1_000, stallMs: 4_000, safetyPassMs: 5_000, interruptReconcileMs: 30_000, reconcileReadMs: 10, now: time.now });
  await queue.drain();
  expect(target.interrupts).toEqual(["turn-stuck"]);

  /* Thirty seconds without progress: the evidence read starts and never answers. */
  time.advance(31_000);
  const started = performance.now();
  await queue.drain();
  expect(performance.now() - started).toBeLessThan(500);
  expect(reads).toBe(1);
  const reconciling = progress.get("op-interrupt")!;
  expect(reconciling.waitReason).toBe("interrupt-reconciling");
  expect(reconciling.detail).toContain("unanswered");

  /* The turn ends; only the watchdog runs. */
  turn = null;
  time.advance(31_000);
  await queue.tick();
  expect(target.inputs).toEqual(["op-interrupt"]);
  expect(journal.ops.get("op-interrupt")!.status).toBe("delivered");

  evidence.resolve(true);
  await sleep(5);
  for (let tick = 0; tick < 3; tick += 1) {
    time.advance(6_000);
    await queue.tick();
  }
  expect(target.inputs).toEqual(["op-interrupt"]);
  expect(journal.ops.get("op-interrupt")!.status).toBe("delivered");
});

test("an acknowledged interrupt whose turn keeps running shows a truthful stall within ten seconds after its lane ended, and nothing is sent", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const target = fakeHost(delivered, () => idleState("turn-long"));
  journal.admit("op-interrupt", "conversation-a", "interrupt-active");
  const queue = queueFor(journal.port({ progress }), { "conversation-a": target.engine },
    { passBudgetMs: 1_000, stallMs: 4_000, safetyPassMs: 5_000, interruptReconcileMs: 30_000, now: time.now });
  await queue.drain();
  expect(target.interrupts).toEqual(["turn-long"]);
  const progressedAt = progress.get("op-interrupt")!.lastProgressAt;
  for (let second = 0; second < 9; second += 1) {
    time.advance(1_000);
    await queue.tick();
  }
  const record = progress.get("op-interrupt")!;
  expect(record.waitReason).toBe("interrupting");
  expect(record.lastProgressAt).toBe(progressedAt);
  expect(record.stalledSince).not.toBeNull();
  expect(Date.parse(record.stalledSince!) - Date.parse(record.phaseSince)).toBeLessThanOrEqual(10_000);
  expect(record.wakeLostAt).toBeNull();
  for (const lang of ["en", "uk"] as const) {
    const text = deliveryStalledText((key, params) => translate(lang, key, params), record, time.now());
    expect(text).toContain(translate(lang, "delivery.wait.interrupting"));
  }
  expect(target.interrupts).toEqual(["turn-long"]);
  expect(target.inputs).toEqual([]);
});

test("an inherited delivering fence shows a truthful stall under the successor within ten seconds and is never handed over again", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const target = fakeHost(never);
  journal.admit("op-hung", "conversation-a");
  const timing = { passBudgetMs: 20, stallMs: 4_000, safetyPassMs: 5_000, interruptReconcileMs: 30_000, now: time.now };
  const predecessor = queueFor(journal.port({ progress }), { "conversation-a": target.engine }, timing);
  await predecessor.drain();
  expect(journal.ops.get("op-hung")!.status).toBe("delivering");
  const progressedAt = progress.get("op-hung")!.lastProgressAt;
  /* Retired before its first stall tick; the writer claim stays the same. */
  predecessor.retire();
  const successor = queueFor(journal.port({ progress }), { "conversation-a": target.engine }, timing);
  for (let second = 0; second < 12; second += 1) {
    time.advance(1_000);
    await successor.tick();
  }
  const record = progress.get("op-hung")!;
  expect(record.waitReason).toBe("dispatching");
  expect(record.lastProgressAt).toBe(progressedAt);
  expect(record.stalledSince).not.toBeNull();
  expect(Date.parse(record.stalledSince!) - Date.parse(record.phaseSince)).toBeLessThanOrEqual(10_000);
  expect(record.wakeLostAt).toBeNull();
  for (const lang of ["en", "uk"] as const) {
    const text = deliveryStalledText((key, params) => translate(lang, key, params), record, time.now());
    expect(text).toContain(translate(lang, "delivery.wait.dispatching"));
  }
  expect(target.inputs).toEqual(["op-hung"]);
});


test("a watchdog wake during an older listing immediately owes a fresh pass", async () => {
  const time = clock();
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null, time.now);
  const target = fakeHost(delivered);
  const gate = deferred<void>();
  const base = journal.port({ progress });
  let listings = 0;
  const queue = queueFor({ ...base, effects: async (...args) => {
    const snapshot = await base.effects(...args);
    if (++listings === 1) await gate.promise;
    return snapshot;
  } }, { "conversation-a": target.engine }, { safetyPassMs: 5000, now: time.now });
  const first = queue.drain();
  while (listings === 0) await Promise.resolve();
  journal.admit("op-during-list", "conversation-a");
  progress.note("op-during-list", "conversation-a", { waitReason: "checking", nextWakeMs: 0 });
  time.advance(5000);
  await queue.tick();
  gate.resolve();
  await first;
  expect(target.inputs).toEqual(["op-during-list"]);
  expect(listings).toBe(2);
  queue.retire();
});


test("a cached listing timeout delivers a free recipient and stale terminal effects never repeat input", async () => {
  const journal = fakeJournal();
  const progress = new DeliveryProgressStore(null);
  let turn: string | null = "busy-turn";
  const target = fakeHost(delivered, () => idleState(turn));
  journal.admit("cached-send", "conversation-a");
  let fail = false;
  let retries = 0;
  const base = journal.port({ progress });
  const pages = new DeliveryEffectPages({ effectBatch: async (kinds, after) => {
    if (fail) throw new RuntimeHostUnavailableError("runtime host request timed out");
    return base.effects(kinds, after);
  } } as RuntimeHostClient, () => { retries++; });
  const queue = queueFor({ ...base, effects: (...args) => pages.read(...args), takeEffectsReadFailure: () => pages.takeReadFailure() }, { "conversation-a": target.engine }, {});
  await queue.drain();
  expect(progress.get("cached-send")?.waitReason).toBe("awaiting-turn");
  fail = true;
  turn = null;
  await queue.drain();
  expect(target.inputs).toEqual(["cached-send"]);
  expect(retries).toBe(1);
  // Another positively admitted message owns an immediate new pass; the old
  // cached terminal operation still cannot actuate again.
  journal.admit("next-admission", "conversation-b");
  await queue.drainAfterAdmission(true);
  expect(target.inputs).toEqual(["cached-send"]);
  expect(progress.get("cached-send")?.terminal?.state).toBe("delivered");
  expect(retries).toBe(2);
  queue.retire();
});

test("a fresh admission immediately replaces the wake of a failed listing", async () => {
  const journal = fakeJournal();
  const target = fakeHost(delivered);
  const base = journal.port();
  let fail = true;
  const queue = queueFor({ ...base, effects: (...args) => {
    if (fail) return Promise.reject(new Error("listing timed out"));
    return base.effects(...args);
  } }, { "conversation-a": target.engine }, {});
  await expect(queue.drain()).rejects.toThrow("listing timed out");
  fail = false;
  journal.admit("fresh-after-failure", "conversation-a");
  await queue.drainAfterAdmission(true);
  expect(target.inputs).toEqual(["fresh-after-failure"]);
  queue.retire();
});

test("observer admission barriers retain the failed listing budget without new journal work", async () => {
  const journal = fakeJournal();
  const base = journal.port();
  let reads = 0;
  const queue = queueFor({ ...base, effects: async () => { reads++; throw new Error("listing unavailable"); } }, {}, {});
  setSystemTime(new Date("2026-10-16T12:00:00Z"));
  try {
    await expect(queue.drain()).rejects.toThrow("listing unavailable");
    for (let index=0; index<100; index++) await queue.drainAfterAdmission();
    expect(reads).toBe(1);
  } finally { queue.retire(); setSystemTime(); }
});


/* 16.12: two seat sends to a Claude stage waited about five hours in
   awaiting-turn while the stage stayed in its first turn. The installed CLI
   was a version native mid-turn delivery is not verified for, so the queue
   could only wait; the receipt never said why. A steer-or-queue send now
   joins such a turn; a queued one still waits and names the host's reason. */
test.each([
  ["an unverified engine version", "Claude Code 2.1.341 is not verified to take a message during a turn"],
  ["no reason the host can give", null],
] as const)("a send held for a running turn records why the host cannot take it mid-turn (%s)", async (_case, unavailable) => {
  const time = clock();
  const journal = fakeJournal(); journal.admit("seat-to-stage", "stage", "queue");
  const progress = new DeliveryProgressStore(null, time.now);
  let active: string | null = "stage-first-turn";
  const target = fakeHost(delivered, () => idleState(active));
  Object.assign(target.engine, { supportsSteer: false, coalescesQueuedInput: true, sendWaitsForRunningTurn: true,
    supportsQueuedSend: false, acceptsInputDuringTurn: true, midTurnInputUnavailable: unavailable });
  const queue = queueFor(journal.port({ progress }), { stage: target.engine }, { now: time.now });
  try {
    await queue.drain();
    const waiting = progress.get("seat-to-stage")!;
    const reason = `waits for running turn stage-first-turn to end: it was queued for the next turn${unavailable ? `; ${unavailable}` : ""}; an interrupt ends the turn sooner`;
    expect(waiting).toMatchObject({ waitReason: "awaiting-turn", detail: reason });
    expect(waiting.phaseHistory?.find(phase => phase.phase === "awaiting-turn")?.reason ?? null).toBe(reason);
    expect(target.inputs).toEqual([]);
    time.advance(60 * 60_000);
    await queue.tick(); await queue.drain();
    expect(progress.get("seat-to-stage")).toMatchObject({ waitReason: "awaiting-turn", detail: reason, deadlinePolicy: "turn-boundary" });
    expect(target.inputs).toEqual([]);
    active = null;
    await queue.drain(); await queue.drain();
    expect(target.inputs).toEqual(["seat-to-stage"]);
    expect(journal.ops.get("seat-to-stage")?.status).toBe("delivered");
  } finally { queue.retire(); progress.close(); }
});

test("a seat's message held on an unverified engine version names that version", async () => {
  const time = clock();
  const journal = fakeJournal(); journal.admit("operator-to-seat", "seat", "queue");
  const progress = new DeliveryProgressStore(null, time.now);
  const target = fakeHost(delivered, () => idleState("seat-turn"));
  Object.assign(target.engine, { supportsSteer: false, coalescesQueuedInput: true, sendWaitsForRunningTurn: true,
    supportsQueuedSend: false, acceptsInputDuringTurn: true,
    midTurnInputUnavailable: "Claude Code 2.1.999 is not verified to take a message during a turn" });
  const queue = queueFor(journal.port({ progress, coalescesConversation: () => true, bindDeliveryBatch: async () => true }),
    { seat: target.engine }, { now: time.now });
  try {
    await queue.drain();
    expect(progress.get("operator-to-seat")).toMatchObject({ waitReason: "awaiting-turn",
      detail: "waits for running turn seat-turn to end: a seat takes its inbox together when its turn ends; "
        + "Claude Code 2.1.999 is not verified to take a message during a turn; an interrupt ends the turn sooner" });
    expect(target.inputs).toEqual([]);
  } finally { queue.retire(); progress.close(); }
});

test("a live turn renews its boundary deadline without inventing a lost wake, then dispatches once", async () => {
  const time = clock();
  const journal = fakeJournal(); journal.admit("long-followup", "working");
  const progress = new DeliveryProgressStore(null, time.now);
  let active: string | null = "long-turn";
  const target = fakeHost(delivered, () => idleState(active));
  const queue = queueFor(journal.port({ progress }), { working: target.engine }, { now: time.now });
  await queue.drain();
  for (const minutes of [31, 91]) {
    time.advance(minutes * 60_000);
    await queue.tick(); await queue.drain();
    expect(progress.get("long-followup")?.phaseHistory?.some(phase => phase.phase === "wake-lost")).toBe(false);
    expect(progress.get("long-followup")).toMatchObject({ waitReason: "awaiting-turn", deadlinePolicy: "turn-boundary" });
    expect(Date.parse(progress.get("long-followup")!.deadlineAt!)).toBe(time.now() + 10 * 60_000);
    expect(target.inputs).toEqual([]);
  }
  active = null;
  await queue.drain(); await queue.drain();
  expect(target.inputs).toEqual(["long-followup"]);
  expect(journal.ops.get("long-followup")?.status).toBe("delivered");
});

test.each(["waiting", "single input", "unanswered", "late", "confirmed", "lost reply", "ordinary", "foreign", "revoked",
  "prewrite refusal", "delayed write", "large", "external"] as const)(
  "a bound urgent relay at the next supported tool boundary (%s)", async scenario => {
    const { bindLegatusRelay } = await import("@/lib/monitor/legatusRelay");
    const time = clock();
    const progress = new DeliveryProgressStore(null, time.now);
    const journal = fakeJournal();
    const recipient = "conversation_seat";
    const sender = "conversation_sender";
    const relay = `legatus_boundary_${scenario.replace(" ", "_")}`;
    expect(await bindLegatusRelay({ operation: relay, project: "seat-project", sender, sender_epoch: 1,
      recipient, recipient_epoch: 1, urgent: Number(scenario !== "ordinary"), digest: "fixture" })).toBe(true);
    const first = deferred<DeliveryReceipt>();
    const fenced = deferred<void>();
    const release = deferred<void>();
    const arrived = deferred<void>();
    const prewrite = scenario === "prewrite refusal" || scenario === "delayed write";
    const detached = prewrite || scenario === "large" || scenario === "external"
      || scenario === "unanswered" || scenario === "late" || scenario === "confirmed";
    let idle = false;
    let pendingWrite = prewrite;
    const written = deferred<void>();
    const requeued = deferred<void>();
    let attention = !detached;
    let revoked = false;
    const writes: string[][] = [];
    const host = fakeHost(delivered, () => idle ? idleState() : attention
      ? { ...idleState("running"), status: "attention", pendingAttention: ["permission"] } : idleState("running"));
    Object.assign(host.engine, { supportsSteer: false, supportsQueuedSend: scenario !== "single input", coalescesQueuedInput: true,
      sendWaitsForRunningTurn: true, acceptsInputDuringTurn: true, usesNativeInputIdentity: scenario !== "single input" });
    host.engine.send = async (entry, _dispatch, authorize, timing) => {
      authorize?.();
      if (pendingWrite && entry.id === "earlier") {
        await release.promise;
        pendingWrite = false;
        if (scenario === "prewrite refusal") return { outcome: "rejected", reason: "stale-turn",
          refusal: "claude-native-broker/admission: persistence-pending" };
      }
      writes.push(entry.parts?.map(part => part.operationId) ?? [entry.id]);
      timing?.("claude-write-end");
      written.resolve();
      if (detached && entry.id === "earlier") return first.promise;
      return delivered();
    };
    const source = journal.port();
    const queue = queueFor(journal.port({
      progress, coalescesConversation: () => true,
      confirmedDelivery: async id => scenario === "confirmed" && id === "earlier",
      bindDeliveryBatch: async () => { revoked = scenario === "revoked"; return true; },
      authorizeDispatch: id => {
        if (id === relay && revoked) throw new StructuredSendRefusedError("relay permission revoked");
      },
      effects: async () => (await source.effects()).map(effect => effect.payload.operationId === relay
        ? { ...effect, payload: { ...effect.payload, turnId: null,
          origin: { kind: "agent", role: "legatus", project: "source", conversationId: scenario === "foreign" ? "conversation_other" : sender } } }
        : effect),
      transition: async (...args) => {
        await source.transition(...args);
        if (scenario === "lost reply" && args[0] === "earlier" && args[1] === "delivering") {
          fenced.resolve();
          await release.promise;
          throw new RuntimeHostUnavailableError("runtime host request timed out");
        }
        if (args[0] === "earlier" && args[1] === "queued") requeued.resolve();
        if (args[0] === relay && TERMINAL.has(args[1])) arrived.resolve();
      },
    }), { [recipient]: host.engine }, { now: time.now });
    try {
      journal.admit("earlier", recipient, "steer-or-queue");
      if (scenario === "large") journal.ops.get("earlier")!.text = "a".repeat(31_600);
      await queue.drain();
      journal.admit(relay, recipient, "steer-or-queue");
      if (scenario === "large") journal.ops.get(relay)!.text = "b".repeat(500);
      progress.note(relay, recipient, { waitReason: "queued", nextWakeMs: 1000 });
      if (scenario === "single input") journal.admit("later", recipient, "steer-or-queue");
      if (attention) {
        await queue.drain();
        expect(writes).toEqual([]);
        expect(progress.get(relay)?.waitReason).toBe("awaiting-turn");
        attention = false;
      }
      if (scenario === "lost reply") {
        const writing = queue.drainFreshAdmission(recipient);
        await fenced.promise;
        await queue.drain();
        expect(progress.get(relay)?.waitReason).toBe("conversation-busy");
        time.advance(32_000);
        release.resolve();
        await writing;
        expect(writes).toEqual([]);
      }
      await queue.drain({ safety: true });
      if (prewrite) {
        expect(writes).toEqual([]);
        expect(journal.ops.get(relay)?.status).toBe("queued");
        release.resolve();
        await (scenario === "prewrite refusal" ? requeued.promise : written.promise);
        for (let pass = 0; pass < 3; pass++) await queue.drain();
      }
      if (scenario === "revoked") {
        expect(writes).toEqual([]);
        await arrived.promise;
        expect(journal.ops.get(relay)?.status).toBe("failed");
        await queue.drain();
        expect(writes).toEqual([["earlier"]]);
        return;
      }
      if (scenario === "ordinary" || scenario === "foreign") {
        expect(writes).toEqual([["earlier"]]);
        expect(journal.ops.get(relay)?.status).toBe("queued");
        return;
      }
      expect(writes.flat()).toEqual(["earlier", relay]);
      if (!detached) expect(writes).toHaveLength(1);
      expect(progress.get(relay)?.wakeLostAt).toBeNull();
      await arrived.promise;
      if (scenario === "external") {
        await source.transition("earlier", "delivered", { turnId: "running" });
        time.advance(11 * 60_000);
        idle = true;
        journal.admit("later", recipient, "steer-or-queue");
        await queue.tick();
        await queue.drain();
        expect(writes.flat()).toEqual(["earlier", relay, "later"]);
        const before = journal.transitions.filter(([id]) => id === "earlier");
        first.resolve({ outcome: "rejected", reason: "stale-turn" });
        await queue.drain();
        expect(journal.transitions.filter(([id]) => id === "earlier")).toEqual(before);
        expect(writes.flat()).toEqual(["earlier", relay, "later"]);
        return;
      }
      if (scenario === "late" || prewrite) first.resolve(await delivered());
      if (scenario === "single input") expect(journal.ops.get("later")?.status).toBe("queued");
      time.advance(39 * 60_000);
      await queue.tick();
      await queue.drain();
      expect(journal.ops.get("earlier")?.status).toBe(scenario === "unanswered" || scenario === "large" ? "uncertain" : "delivered");
      expect(journal.ops.get(relay)?.status).toBe("delivered");
      expect(writes.flat()).toEqual(["earlier", relay]);
    } finally { release.resolve(); first.resolve(await delivered()); queue.retire(); progress.close(); }
  },
);

test("the watchdog leaves an applied native add open for consumption or removal", async () => {
  const time = clock();
  const progress = new DeliveryProgressStore(null, time.now);
  const journal = fakeJournal();
  const queue = queueFor(journal.port({ progress, effects: async () => [] }), {}, { now: time.now });
  try {
    for (const id of ["applied", "delivered"]) {
      journal.admit(id, "conversation_fixture");
      journal.ops.get(id)!.status = id;
      progress.note(id, "conversation_fixture", { kind: "send", waitReason: "awaiting-turn" });
    }
    await queue.drain();
    await queue.tick();
    await Bun.sleep(0);
    expect(progress.get("delivered")?.terminal?.state).toBe("delivered");
    expect(progress.get("applied")?.terminal).toBeNull();
    journal.ops.get("applied")!.status = "failed";
    time.advance(60_000);
    await queue.drain();
    await queue.tick();
    await Bun.sleep(0);
    expect(progress.get("applied")?.terminal?.state).toBe("failed");
  } finally { queue.retire(); progress.close(); }
});

test.each(["refused", "disabled", "written"] as const)(
  "a notification turn waits through ten minutes of unrelated queue kicks (%s)", async mode => {
    const time = clock();
    const journal = fakeJournal();
    journal.admit("note", "recipient", "steer-or-queue");
    const progress = new DeliveryProgressStore(null, time.now);
    let writes = 0;
    for (const method of ["note", "deadline"] as const) {
      const original = progress[method].bind(progress);
      progress[method] = (...args: unknown[]) => {
        const before = progress.get("note");
        Reflect.apply(original, progress, args);
        if (progress.get("note") !== before) writes++;
      };
    }
    const turn = "claude-background:" + "a".repeat(64);
    let active: string | null = turn;
    const arrived = deferred<DeliveryReceipt>();
    const target = fakeHost(delivered, () => idleState(active));
    target.engine.agentControlState = () => hostControlFactsFromHealth(idleState(active));
    const sent: string[] = [];
    let attempts = 0;
    Object.assign(target.engine, { supportsSteer: false, supportsQueuedSend: mode !== "disabled",
      acceptsInputDuringTurn: mode !== "disabled", sendWaitsForRunningTurn: true, coalescesQueuedInput: true, usesNativeInputIdentity: true });
    target.engine.send = async (entry, _first, authorize, observe) => {
      authorize?.();
      attempts++;
      if (active && mode !== "written") return { outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: background-turn; outstanding=0" };
      sent.push(entry.id);
      observe?.("claude-write-end");
      return active ? arrived.promise : delivered();
    };
    const port = journal.port({ progress });
    let reads = 0;
    const queue = queueFor({ ...port, status: async id => { reads++; return port.status!(id); } },
      { recipient: target.engine }, { now: time.now });
    try {
      await queue.drain();
      for (let second = 1; second <= 600; second++) {
        time.advance(1000);
        await queue.tick();
        await queue.drain();
      }
      const record = progress.get("note")!;
      expect(attempts).toBe(mode === "disabled" ? 0 : 1);
      if (mode !== "written") expect(reads).toBeLessThanOrEqual(10);
      expect(writes + journal.transitions.length).toBeLessThanOrEqual(10);
      expect(record.refusal?.count ?? 0).toBe(mode === "refused" ? 1 : 0);
      expect(record.waitReason).toBe(mode === "written" ? "dispatching" : "awaiting-turn");
      expect(record.phaseHistory?.some(phase => phase.reason?.includes("engine to read"))).toBe(mode === "written");
      expect(sent).toEqual(mode === "written" ? ["note"] : []);
      active = null;
      arrived.resolve({ outcome: "steered", turnId: turn });
      await queue.wakeConversation("recipient");
      await queue.drain();
      expect(journal.ops.get("note")?.status).toBe("delivered");
      expect(sent).toEqual(["note"]);
    } finally { queue.retire(); progress.close(); }
  });
