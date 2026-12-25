import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { RuntimeJournal } from "@/runtime-host/journal";
import { parseRuntimeCommand } from "./commands";

import type { DeliveryReceipt, EngineHost, HostState, QueueEntry, RuntimeEvent, RuntimeInjectOutcome, RuntimeInjectRequest } from "./engineHost";
import { hostSupportsInject, StructuredDispatchDeferredError, StructuredInjectError } from "./engineHost";
import type { StructuredDeliveryEffect, StructuredDeliveryQueuePort } from "./structuredDeliveryQueue";
import {
  INJECTION_ACKNOWLEDGED_BUT_UNOBSERVED,
  INJECTION_INTO_HISTORY,
  INJECTION_INTO_RUNNING_TURN,
  StructuredDeliveryQueue,
} from "./structuredDeliveryQueue";
import { structuredContent } from "./structuredContent";

interface Transition {
  operationId: string;
  status: string;
  turnId?: string | null;
  reason?: string | null;
}

function state(activeTurnRef: string | null, sessionKey = "thread-one"): HostState {
  return {
    status: activeTurnRef ? "active" : "idle",
    sessionKey,
    endpoint: "test:host",
    pid: 1,
    processStartIdentity: "1",
    eventCursor: 0,
    protocolVersion: "0.154.0",
    activeTurnRef,
    pendingAttention: [],
    activeFlags: ["native-inject"],
    account: null,
  };
}

interface HostProbe {
  host: EngineHost;
  sends: QueueEntry[];
  interrupts: string[];
  injections: RuntimeInjectRequest[];
  turnId: string | null;
}

function probeHost(options: {
  activeTurnRef?: string | null;
  inject?: (request: RuntimeInjectRequest) => Promise<RuntimeInjectOutcome>;
  observe?: () => Promise<boolean>;
  canInject?: boolean;
  sessionKey?: string;
} = {}): HostProbe {
  const sends: QueueEntry[] = [];
  const interrupts: string[] = [];
  const injections: RuntimeInjectRequest[] = [];
  const base = {
    supportsSteer: true,
    attach: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {} }),
    send: async (entry: QueueEntry): Promise<DeliveryReceipt> => {
      sends.push(entry);
      return { outcome: "turn-started", turnId: "turn-from-send" };
    },
    interrupt: async (turnRef: string) => { interrupts.push(turnRef); },
    answer: async () => {},
    health: async () => state(options.activeTurnRef ?? null, options.sessionKey),
    release: async () => {},
  };
  const host = (options.canInject === false ? base : {
    ...base,
    inject: async (request: RuntimeInjectRequest) => {
      injections.push(request);
      return options.inject
        ? options.inject(request)
        : {
            placement: request.expectedTurnId || options.activeTurnRef ? "pending-input" as const : "history" as const,
            turnId: options.activeTurnRef ?? null,
            observe: options.observe ?? (async () => true),
          };
    },
  }) as EngineHost;
  return { host, sends, interrupts, injections, turnId: options.activeTurnRef ?? null };
}

function injectQueue(probe: HostProbe, payload: Record<string, unknown> = {}, authorizeDispatch?: StructuredDeliveryQueuePort["authorizeDispatch"]) {
  const transitions: Transition[] = [];
  let writerClaim = "owner:1";
  let afterClaim: (() => void) | undefined;
  const text = typeof payload.text === "string" ? payload.text : "extra context";
  const queue = new StructuredDeliveryQueue({
    authorizeDispatch,
    effects: async () => [{
      id: "effect:inject-one",
      kind: "runtime.inject",
      eventSeq: 1,
      payload: {
        kind: "inject",
        operationId: "inject-one", turnId: probe.turnId,
        conversationId: "conversation-one",
        text,
        contentDigest: structuredContent(text, []).contentDigest,
        binding: { threadId: "thread-one", accountId: null, writerClaim: "owner:1" },
        ...payload,
      },
    }],
    status: async () => ({ status: "queued", revision: 1 }),
    hostClaim: async () => "owner:1",
    injectionBinding: () => ({ threadId: "thread-one", accountId: null, writerClaim }),
    transition: async (operationId, status, details) => {
      transitions.push({ operationId, status, ...details });
      if (status === "delivering") afterClaim?.();
    },
  }, () => probe.host);
  return {
    queue, transitions,
    replaceWriterAfterClaim: () => { afterClaim = () => { writerClaim = "owner:2"; }; },
  };
}

test("an injection reaches the host and never interrupts, steers or starts a turn", async () => {
  const probe = probeHost({ activeTurnRef: "turn-live" });
  const { queue, transitions } = injectQueue(probe);
  await queue.drain();

  expect(probe.injections).toHaveLength(1);
  expect(probe.injections[0]!.text).toBe("extra context");
  expect(probe.injections[0]!.threadId).toBe("thread-one");
  // Only the context operation may reach the host. The host chooses the
  // protocol method for the specified placement.
  expect(probe.interrupts).toEqual([]);
  expect(probe.sends).toEqual([]);

  const terminal = transitions.at(-1)!;
  expect(terminal.status).toBe("delivered");
  expect(terminal.turnId).toBe("turn-live");
  expect(terminal.reason).toBe(INJECTION_INTO_RUNNING_TURN);
});

test("an idle injection settles with the history wording, not the running-turn wording", async () => {
  const probe = probeHost({ activeTurnRef: null });
  const { queue, transitions } = injectQueue(probe);
  await queue.drain();

  const terminal = transitions.at(-1)!;
  expect(terminal.status).toBe("delivered");
  expect(terminal.reason).toBe(INJECTION_INTO_HISTORY);
  expect(probe.interrupts).toEqual([]);
  expect(probe.sends).toEqual([]);
});

test("an acknowledged but unobserved insertion settles uncertain, never delivered", async () => {
  const probe = probeHost({ activeTurnRef: "turn-live", observe: async () => false });
  const { queue, transitions } = injectQueue(probe);
  await queue.drain();

  const terminal = transitions.at(-1)!;
  /* An empty acknowledgement is a statement about the request, not about the
     thread. `uncertain` is the status that says exactly that, and it is
     absorbing — so nothing retries this insertion into a duplicate. */
  expect(terminal.status).toBe("uncertain");
  expect(terminal.reason).toContain(INJECTION_ACKNOWLEDGED_BUT_UNOBSERVED);
  expect(transitions.some((entry) => entry.status === "delivered")).toBe(false);
  expect(transitions.some((entry) => entry.status === "queued")).toBe(false);
});

test("a host without the capability fails the operation and never falls back to a send", async () => {
  const probe = probeHost({ activeTurnRef: "turn-live", canInject: false });
  const { queue, transitions } = injectQueue(probe);
  await queue.drain();

  const terminal = transitions.at(-1)!;
  expect(terminal.status).toBe("failed");
  expect(terminal.reason).toBe("unsupported-injection");
  /* NO SILENT SUBSTITUTE. The operator asked for injection; an engine that
     cannot do it says so rather than delivering a message. */
  expect(probe.sends).toEqual([]);
  expect(probe.interrupts).toEqual([]);
});

test("a refused injection fails and an unverified one is absorbed as uncertain", async () => {
  for (const [phase, status] of [["refused", "failed"], ["unverified", "uncertain"]] as const) {
    const probe = probeHost({
      activeTurnRef: null,
      inject: async () => { throw new StructuredInjectError("engine said no", phase); },
    });
    const { queue, transitions } = injectQueue(probe);
    await queue.drain();
    const terminal = transitions.at(-1)!;
    expect(terminal.status).toBe(status);
    /* Neither branch may put the row back in the queue: a requeued injection
       is a second insertion, and the engine does not deduplicate. */
    expect(transitions.some((entry) => entry.status === "queued")).toBe(false);
  }
});

test("a stale turn fence is refused before the host is entered at all", async () => {
  const probe = probeHost({ activeTurnRef: "turn-live" });
  /* `null` asks for the idle placement while a turn is running. */
  const { queue, transitions } = injectQueue(probe, { turnId: null });
  await queue.drain();

  expect(probe.injections).toEqual([]);
  const terminal = transitions.at(-1)!;
  expect(terminal.status).toBe("failed");
  expect(terminal.reason).toBe("stale-turn");
  /* Refused BEFORE `delivering`, so a stale fence leaves no actuation record. */
  expect(transitions.some((entry) => entry.status === "delivering")).toBe(false);
});

test("an injection effect carrying images is not executed at all", async () => {
  const probe = probeHost({ activeTurnRef: null });
  const { queue, transitions } = injectQueue(probe, {
    images: [{ sha256: "a".repeat(64), mime: "image/png", bytes: 12 }],
  });
  await queue.drain();

  /* A corrupt record is never executed in a REDUCED form — the operator's
     payload is not silently shrunk to the part that fits — and it is not left
     stranded either: the effect fails to parse, so the queue terminalizes the
     operation instead of retrying it for ever. */
  expect(probe.injections).toEqual([]);
  expect(probe.sends).toEqual([]);
  expect(transitions).toEqual([{
    operationId: "inject-one",
    status: "failed",
    reason: "structured delivery effect is invalid",
  }]);
});

test("a message admitted during a slow injection is not held behind its observation", async () => {
  /* THE STALL THIS GUARDS AGAINST. An active injection's item is written when
     its turn reaches the next model request, so the observation legitimately
     waits behind a long tool call — minutes, by design.

     `drainAfterAdmission` awaits the drain already running before it starts its
     own pass. So an observation awaited INSIDE the pass makes every later
     admission — a send, a steer, an interrupt, on any conversation — wait out
     the whole window before it is even looked at. Nothing else here holds a
     pass that long: a compaction is detached for exactly this reason. */
  let releaseObservation: (() => void) | null = null;
  const held = new Promise<void>((resolve) => { releaseObservation = resolve; });
  const sends: QueueEntry[] = [];
  const injections: RuntimeInjectRequest[] = [];
  const transitions: Transition[] = [];

  const slowHost = {
    supportsSteer: true,
    attach: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {} }),
    send: async (entry: QueueEntry): Promise<DeliveryReceipt> => {
      sends.push(entry);
      return { outcome: "turn-started", turnId: "turn-other" };
    },
    interrupt: async () => {},
    answer: async () => {},
    health: async () => state("turn-live", "thread-slow"),
    release: async () => {},
    inject: async (request: RuntimeInjectRequest) => {
      injections.push(request);
      /* The acknowledgement comes back at once, as the engine's does. What is
         slow is reading the insertion back, which is the phase held here. */
      return {
        placement: "pending-input" as const,
        turnId: "turn-live",
        observe: async () => { await held; return true; },
      };
    },
  } as EngineHost;
  const otherHost = { ...slowHost, health: async () => state(null, "thread-other") } as EngineHost;

  const injectEffect: StructuredDeliveryEffect = {
    id: "effect:slow-inject",
    kind: "runtime.inject",
    eventSeq: 1,
    payload: {
      kind: "inject",
      operationId: "slow-inject", turnId: "turn-live",
      binding: { threadId: "thread-slow", accountId: null, writerClaim: "owner:1" },
      conversationId: "conversation-slow",
      text: "context for the busy thread",
      contentDigest: structuredContent("context for the busy thread", []).contentDigest,
    },
  };
  const laterSend: StructuredDeliveryEffect = {
    id: "effect:later-send",
    kind: "runtime.send",
    eventSeq: 2,
    payload: {
      kind: "send",
      operationId: "later-send",
      conversationId: "conversation-other",
      text: "an unrelated message",
      policy: "queue",
    },
  };
  /* The later send does not exist yet — it is admitted while the injection's
     observation is in flight, which is the case that matters. */
  let effects: StructuredDeliveryEffect[] = [injectEffect];

  const queue = new StructuredDeliveryQueue({
    effects: async () => effects,
    status: async () => ({ status: "queued", revision: 1 }),
    hostClaim: async () => "owner:1",
    injectionBinding: () => ({ threadId: "thread-slow", accountId: null, writerClaim: "owner:1" }),
    transition: async (operationId, status, details) => { transitions.push({ operationId, status, ...details }); },
  }, (conversationId) => (conversationId === "conversation-slow" ? slowHost : otherHost));

  const pass = queue.drain();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(injections).toHaveLength(1);

  effects = [injectEffect, laterSend];
  const admitted = queue.drainAfterAdmission();

  /* The admission's own pass must run rather than queue behind an observation
     on a different thread. Bounded so a regression fails instead of hanging. */
  await Promise.race([admitted, new Promise((resolve) => setTimeout(resolve, 500))]);
  expect(sends.map((entry) => entry.id)).toEqual(["later-send"]);

  releaseObservation!();
  await pass;
  await admitted;
  await queue.drain();

  /* And the injection still settles correctly once its observation lands. */
  const settled = transitions.filter((entry) => entry.operationId === "slow-inject").at(-1)!;
  expect(settled.status).toBe("delivered");
  expect(settled.reason).toBe(INJECTION_INTO_RUNNING_TURN);
});

for (const [name, binding] of [
  ["thread", { threadId: "thread-old", accountId: null, writerClaim: "owner:1" }],
  ["account", { threadId: "thread-one", accountId: "account-old", writerClaim: "owner:1" }],
  ["writer generation", { threadId: "thread-one", accountId: null, writerClaim: "owner:0" }],
  ["missing binding", undefined],
] as const) {
  test(`injection refuses changed ${name} before delivery with zero writes`, async () => {
    const probe = probeHost();
    const { queue, transitions } = injectQueue(probe, { binding });
    await queue.drain();
    expect(probe.injections).toEqual([]);
    expect(transitions).toEqual([{ operationId: "inject-one", status: "failed", reason: "stale-generation" }]);
  });
}

test("the admitted binding is also compared with the actual host thread", async () => {
  const probe = probeHost({ sessionKey: "thread-other" });
  const { queue, transitions } = injectQueue(probe);
  await queue.drain();
  expect(probe.injections).toEqual([]);
  expect(transitions).toEqual([{ operationId: "inject-one", status: "failed", reason: "stale-generation" }]);
});

test("a writer replacement during the delivery claim refuses the bound injection before dispatch", async () => {
  const probe = probeHost({ activeTurnRef: "turn-live" });
  const { queue, transitions, replaceWriterAfterClaim } = injectQueue(probe, { turnId: "turn-live" });
  replaceWriterAfterClaim();
  await queue.drain();
  expect(probe.injections).toEqual([]);
  expect(transitions.map(({ status }) => status)).toEqual(["delivering", "failed"]);
  expect(transitions.at(-1)?.reason).toBe("stale-generation");
});

test("a fresh injection admission propagates the bound writer's delayed refusal", async () => {
  let refuse!: (error: Error) => void;
  let inserted = 0;
  let settled = false;
  const delayed = new Promise<RuntimeInjectOutcome>((_resolve, reject) => { refuse = reject; });
  const probe = probeHost({ activeTurnRef: "turn-live", inject: async () => delayed.then(outcome => { inserted += 1; return outcome; }) });
  const { queue, transitions } = injectQueue(probe, { turnId: "turn-live" });
  const admission = queue.drainFreshAdmission("conversation-one", "inject-one").then(() => {
    settled = true;
    return null;
  }, error => error);
  for (let turn = 0; turn < 100 && !transitions.some(row => row.status === "delivering"); turn += 1) await Promise.resolve();
  expect(transitions.map(row => row.status)).toEqual(["delivering"]);
  expect(settled).toBe(false);
  refuse(new StructuredInjectError("stale-turn", "refused"));
  const refusal = await admission;
  expect(refusal).toBeInstanceOf(Error);
  expect((refusal as Error).message).toContain("writer did not acknowledge");
  expect(settled).toBe(false);
  expect(inserted).toBe(0);
  expect(transitions.at(-1)).toMatchObject({ status: "failed", reason: "stale-turn" });
});

test("a failed journal delivery claim releases the injection waiter and allows a clean retry", async () => {
  let rejectClaim!: (error: Error) => void;
  let holdClaim = true;
  let claimEntered!: () => void;
  let releaseClaim!: () => void;
  const claimStarted = new Promise<void>(resolve => { claimEntered = resolve; });
  const claimHeld = new Promise<void>(resolve => { releaseClaim = resolve; });
  const claimFailure = new Promise<void>((_resolve, reject) => { rejectClaim = reject; });
  const probe = probeHost({ activeTurnRef: null });
  const effects: StructuredDeliveryEffect[] = [{
    id: "effect:retry-inject", kind: "runtime.inject", eventSeq: 1,
    payload: { kind: "inject", operationId: "retry-inject", turnId: null, conversationId: "conversation-one",
      text: "retry after journal refusal", contentDigest: structuredContent("retry after journal refusal", []).contentDigest,
      binding: { threadId: "thread-one", accountId: null, writerClaim: "owner:1" } },
  }];
  const transitions: Transition[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async () => effects,
    status: async () => ({ status: "queued", revision: 1 }),
    hostClaim: async () => "owner:1",
    injectionBinding: () => ({ threadId: "thread-one", accountId: null, writerClaim: "owner:1" }),
    transition: async (operationId, status, details) => {
      if (status === "delivering" && holdClaim) {
        holdClaim = false;
        claimEntered();
        await Promise.race([claimHeld, claimFailure]);
      }
      transitions.push({ operationId, status, ...details });
    },
  }, () => probe.host, undefined, undefined, undefined, undefined, undefined, undefined, { passBudgetMs: 5 });

  let firstRejected = false;
  const firstAdmission = queue.drainFreshAdmission("conversation-one", "retry-inject").catch(() => { firstRejected = true; });
  await claimStarted;
  expect(firstRejected).toBe(false);
  expect(probe.injections).toEqual([]);
  expect(transitions).toEqual([]);
  rejectClaim(new Error("journal delivering transition refused"));
  releaseClaim();
  await firstAdmission;
  expect(firstRejected).toBe(true);
  expect(probe.injections).toEqual([]);

  await queue.drainFreshAdmission("conversation-one", "retry-inject");
  expect(probe.injections).toHaveLength(1);
  expect(transitions.filter(row => row.operationId === "retry-inject").map(row => row.status))
    .toEqual(["delivering", "delivered"]);
});


for (const denied of [false, true]) test(`context injection rechecks the durable wake origin before writing (denied=${denied})`, async () => {
  const probe = probeHost({ activeTurnRef: "turn-live" });
  if (!hostSupportsInject(probe.host)) throw new Error("injection fixture lacks its declared capability");
  const inject = probe.host.inject.bind(probe.host);
  let afterWait = false;
  let checks = 0;
  probe.host.inject = async (request, authorize) => {
    await Promise.resolve();
    afterWait = true;
    authorize?.();
    return inject(request);
  };
  const origin = { kind: "agent", role: "seat-tick" } as const;
  const { queue, transitions } = injectQueue(probe, { origin }, (_operation, _conversation, observed) => {
    checks++;
    expect(observed).toEqual(origin);
    if (afterWait && denied) throw new StructuredDispatchDeferredError("seat-mcp-unavailable");
  });
  await queue.drain();
  expect(checks).toBeGreaterThanOrEqual(2);
  expect(probe.injections).toHaveLength(denied ? 0 : 1);
  expect(transitions.at(-1)).toMatchObject(denied ? { status: "queued", reason: "seat-mcp-unavailable" } : { status: "delivered" });
  expect(probe.sends).toHaveLength(0);
});

test("a missing durable target never adopts the host turn and conflicting placement stays uncertain", async () => {
  const probe = probeHost({ activeTurnRef: "turn-a", inject: async () => ({
    placement: "pending-input", turnId: "turn-b", observe: async () => true,
  }) });
  const missing = injectQueue(probe, { turnId: undefined });
  await missing.queue.drain();
  expect(missing.transitions.at(-1)).toMatchObject({ status: "failed", reason: "stale-turn" });
  expect(probe.injections).toHaveLength(0);
  const conflict = injectQueue(probe);
  await conflict.queue.drain();
  expect(conflict.transitions.at(-1)?.status).toBe("uncertain");
  expect(probe.injections).toHaveLength(1);
});

function operatorQueue(policy: string, turnId: string | null | undefined, active: string | null) {
  const snapshot = { activeTurnRef: active };
  const probe = probeHost(snapshot);
  const steers: QueueEntry[] = [];
  const transitions: Transition[] = [];
  const host = Object.assign(probe.host, {
    steer: async (entry: QueueEntry) => {
      steers.push(entry);
      return { turnId: "turn-A", observe: async () => "landed" as const };
    },
  });
  const create = () => new StructuredDeliveryQueue({
    effects: async () => [{
      id: "effect:send-one", kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: "send-one", conversationId: "conversation-one",
        text: "note", origin: { kind: "operator" }, policy, turnId },
    }],
    status: async () => ({ status: (transitions.at(-1)?.status ?? "queued") as "queued",
      reason: transitions.at(-1)?.reason, revision: transitions.length + 1 }),
    hostClaim: async () => "owner:1",
    transition: async (operationId, status, details) => { transitions.push({ operationId, status, ...details }); },
  }, () => host, undefined, undefined, undefined, undefined, undefined, undefined, { now: () => 1_800_000_000_000 });
  return { ...probe, snapshot, steers, transitions, create };
}

test.each([
  ["steer-if-active", undefined, "turn-A"],
  ["steer-if-active", "turn-A", "turn-B"],
  ["steer-if-active", "turn-A", null],
  ["replace-turn", "turn-A", "turn-B"],
  ["replace-turn", "turn-A", null],
  ["idle-only", null, "turn-A"],
  ["interrupt-active", undefined, "turn-A"],
] as const)("operator %s with target %s refuses current %s before engine calls", async (policy, target, active) => {
  const run = operatorQueue(policy, target, active);
  await run.create().drain();
  expect(run.transitions.at(-1)).toMatchObject({ status: "failed" });
  expect([run.steers, run.interrupts, run.sends]).toEqual([[], [], []]);
});

test("a missing receiver capability cannot turn explicit steering into a send", async () => {
  const run = operatorQueue("steer-if-active", "turn-A", "turn-A");
  Object.assign(run.host, { supportsSteer: false });
  await run.create().drain();
  expect(run.transitions.at(-1)).toMatchObject({ status: "failed", reason: "unsupported-steering" });
  expect([run.steers, run.interrupts, run.sends]).toEqual([[], [], []]);
});

test("a steer timeout leaves the targeted input uncertain without replay", async () => {
  const run = operatorQueue("steer-if-active", "turn-A", "turn-A");
  Object.assign(run.host, { steer: async (entry: QueueEntry) => {
    run.steers.push(entry);
    throw new Error("Codex app-server request timed out: thread/read");
  } });
  await run.create().drain();
  expect(run.steers).toMatchObject([{ id: "send-one", expectedTurnId: "turn-A" }]);
  expect(run.transitions.map(row => row.status)).toEqual(["delivering", "uncertain"]);
  expect([run.interrupts, run.sends]).toEqual([[], []]);
});

test("steering uses the target and operation from admission and cannot fall back to a turn start", async () => {
  const run = operatorQueue("steer-if-active", "turn-A", "turn-A");
  await run.create().drain();
  expect(run.steers).toMatchObject([{ id: "send-one", expectedTurnId: "turn-A" }]);
  expect(run.transitions.at(-1)).toMatchObject({ status: "delivered", turnId: "turn-A" });
  expect([run.interrupts, run.sends]).toEqual([[], []]);
});

test.each([null, "turn-B"])("a replacement interrupted once resumes against %s after restart", async next => {
  const run = operatorQueue("replace-turn", "turn-A", "turn-A");
  await run.create().drain();
  expect(run.transitions.at(-1)).toMatchObject({ status: "queued", reason: "interrupt-requested" });
  await run.create().drain();
  expect(run.interrupts).toEqual(["turn-A"]);
  run.snapshot.activeTurnRef = next;
  await run.create().drain();
  expect(run.interrupts).toEqual(["turn-A"]);
  expect(run.steers).toEqual([]);
  expect(run.sends).toMatchObject(next ? [] : [{ id: "send-one", expectedTurnId: null }]);
  expect(run.transitions.at(-1)?.status).toBe(next ? "failed" : "delivered");
});

/* The real journal lists the effects, so its order and its own fences decide
   what a pass sees. */
function journalQueue() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "live-input-order-"));
  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_live-order";
  const native = state("turn-A");
  const hits: string[] = [];
  const events = { claim: "owner:1", duringInject: undefined as (() => void) | undefined };
  const publish = (turn: string | null) => {
    native.activeTurnRef = turn;
    native.status = turn ? "active" : "idle";
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: native.sessionKey }, hostKind: "codex-app-server", host: "hosted",
      turn: turn ? "running" : "idle", activeTurnId: turn, writerClaim: "owner:1", provenance: "structured",
      capabilities: { steer: true, inject: true, structuredAttention: true },
    } });
  };
  publish("turn-A");
  const host = {
    supportsSteer: true,
    attach: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {} }),
    health: async () => ({ ...native }),
    inject: async (request: RuntimeInjectRequest) => {
      hits.push(`inject:${request.operationId}`);
      events.duringInject?.();
      return { placement: "pending-input" as const, turnId: request.expectedTurnId!, observe: async () => true };
    },
    steer: async (entry: QueueEntry) => { hits.push(`steer:${entry.id}`); return { turnId: entry.expectedTurnId!, observe: async () => "landed" as const }; },
    send: async (entry: QueueEntry): Promise<DeliveryReceipt> => { hits.push(`send:${entry.id}`); return { outcome: "turn-started", turnId: `turn-${entry.id}` }; },
    interrupt: async () => { hits.push("interrupt"); }, answer: async () => {}, release: async () => {},
  } as unknown as EngineHost;
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
    hostClaim: () => events.claim, currentHostClaim: () => events.claim,
    injectionBinding: () => ({ threadId: native.sessionKey, accountId: null, writerClaim: events.claim }),
  }, () => host);
  const admit = (operationId: string, kind: "send" | "inject", options: Record<string, unknown>) => journal.executeOperation({
    ...parseRuntimeCommand(kind, { operationId, conversationId, idempotencyKey: `key-${operationId}`, text: `Check ${operationId}`, ...options }),
    origin: { kind: "operator" } } as Parameters<RuntimeJournal["executeOperation"]>[0]);
  return { journal, queue, hits, events, publish, admit, conversationId,
    status: (id: string) => journal.operationResult(id)?.receipt.status,
    settled: async (...ids: string[]) => {
      for (let i = 0; i < 200 && ids.some(id => journal.operationResult(id)?.receipt.status === "delivering"); i += 1) await Bun.sleep(5);
    },
    close: () => { queue.retire(); journal.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test("context and steering reach the running turn past a follow-up that waits for it to end", async () => {
  const run = journalQueue();
  try {
    run.admit("note", "send", { policy: "queue" });
    run.admit("second-note", "send", { policy: "queue" });
    run.admit("context", "inject", { turnId: "turn-A" });
    run.admit("steering", "send", { policy: "steer-if-active", turnId: "turn-A" });
    await run.queue.drainFreshAdmission(run.conversationId, "context");
    await run.settled("context", "steering");
    await run.queue.drain();
    expect(run.hits).toEqual(["inject:context", "steer:steering"]);
    expect(["note", "second-note", "context", "steering"].map(run.status)).toEqual(["queued", "queued", "delivered", "delivered"]);
    run.publish(null);
    await run.queue.drain();
    await run.queue.drain();
    expect(run.hits.slice(0, 3)).toEqual(["inject:context", "steer:steering", "send:note"]);
    expect(run.hits.filter(hit => hit === "send:note" || hit.startsWith("inject") || hit.startsWith("steer"))).toHaveLength(3);
  } finally { run.close(); }
});

test("a turn that ends while its input passes a waiting follow-up reorders nothing and reaches no later turn", async () => {
  const run = journalQueue();
  try {
    run.admit("note", "send", { policy: "queue" });
    run.admit("context", "inject", { turnId: "turn-A" });
    run.admit("second-note", "send", { policy: "queue" });
    run.admit("steering", "send", { policy: "steer-if-active", turnId: "turn-A" });
    run.events.duringInject = () => run.publish(null);
    await run.queue.drain();
    await run.settled("context");
    // The steer found its turn over, and the later note did not overtake the first.
    expect(run.hits).toEqual(["inject:context"]);
    expect(run.status("steering")).toBe("failed");
    run.events.duringInject = undefined;
    await run.queue.drain();
    expect(run.hits.slice(0, 2)).toEqual(["inject:context", "send:note"]);
    expect(run.hits.filter(hit => hit.startsWith("steer"))).toEqual([]);
  } finally { run.close(); }
});

test("a writer change while passing a queued note fences the remaining steer", async () => {
  const run = journalQueue();
  try {
    run.admit("note", "send", { policy: "queue" });
    run.admit("context", "inject", { turnId: "turn-A" });
    run.admit("steering", "send", { policy: "steer-if-active", turnId: "turn-A" });
    run.events.duringInject = () => { run.events.claim = "owner:2"; };
    await run.queue.drain();
    await run.settled("context");
    expect(run.hits).toEqual(["inject:context"]);
    expect(run.status("steering")).toBe("queued");
  } finally { run.close(); }
});

test.each(["a possibly sent message", "a model switch", "another turn's input"] as const)(
  "live input keeps its place behind %s", async fence => {
    const run = journalQueue();
    try {
      run.admit("note", "send", { policy: "queue" });
      if (fence === "a possibly sent message") {
        run.journal.transitionOperation("note", "delivering");
        run.journal.transitionOperation("note", "queued", { reason: "delivery-auto-retry", deliveryUnverified: true });
      }
      if (fence === "a model switch") run.journal.executeOperation({ kind: "reconfigure", operationId: "switch",
        conversationId: run.conversationId, idempotencyKey: "key-switch", sessionKey: { engine: "codex", sessionId: "thread-one" }, model: "fixture-model", effort: "high", fast: false });
      if (fence === "another turn's input") run.publish("turn-B");
      run.admit("steering", "send", { policy: "steer-if-active", turnId: fence === "another turn's input" ? "turn-B" : "turn-A" });
      if (fence === "another turn's input") run.publish("turn-C");
      await run.queue.drain();
      expect(run.hits).toEqual([]);
      if (fence === "a model switch") expect(run.status("switch")).toBe("queued");
    } finally { run.close(); }
  });
