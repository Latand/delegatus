import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test } from "bun:test";

import { runtimeScope } from "@/lib/runtime/contracts";
import { structuredContent } from "@/lib/runtime/structuredContent";

import { RuntimeJournal } from "./journal";

function sandbox(name: string): string {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), `llv-inject-${name}-`));
}

function journalWithSession(name: string, session: {
  turn: "idle" | "running";
  inject: boolean;
  host?: "hosted" | "dead";
  activeTurnId?: string | null;
}): RuntimeJournal {
  const journal = new RuntimeJournal(path.join(sandbox(name), "events.sqlite"), {
    maxEvents: 100,
    now: () => 100,
    structuredHosts: true,
  });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "session.status",
    payload: {
      conversationId: "conv-one",
      sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server",
      host: session.host ?? "hosted",
      turn: session.turn,
      provenance: "structured",
      accountId: "account-one",
      writerClaim: "owner:1",
      parentConversationId: null,
      flowId: null,
      workflowId: null,
      cwd: "/repo",
      artifactPath: "/sessions/one.jsonl",
      capabilities: { steer: true, structuredAttention: true, inject: session.inject },
      activeTurnId: session.activeTurnId ?? (session.turn === "running" ? "turn-live" : null),
    },
  });
  return journal;
}

function injectCommand(overrides: Record<string, unknown> = {}) {
  const text = typeof overrides.text === "string" ? overrides.text : "context for later";
  return {
    kind: "inject" as const,
    conversationId: "conv-one",
    idempotencyKey: "key-one",
    turnId: null,
    text,
    contentDigest: structuredContent(text, []).contentDigest,
    ...overrides,
  };
}

test("an injection is admitted against a RUNNING turn, which is what a send is not", () => {
  const journal = journalWithSession("running", { turn: "running", inject: true });
  const admitted = journal.executeOperation(injectCommand({ turnId: "turn-live" }) as never);
  /* A send against a busy host queues behind the turn; an injection has no
     reason to wait, because it never contends for the turn. */
  expect(admitted.receipt.status).toBe("queued");
  expect(admitted.receipt.kind).toBe("inject");
  expect(admitted.receipt.turnId).toBe("turn-live");
  journal.close();
});

test("an injection is admitted against an idle thread", () => {
  const journal = journalWithSession("idle", { turn: "idle", inject: true });
  const admitted = journal.executeOperation(injectCommand() as never);
  expect(admitted.receipt.status).toBe("queued");
  expect(admitted.receipt.turnId).toBeNull();
  journal.close();
});

test("a model change claim and live context admission arbitrate in the same journal", () => {
  const journal = journalWithSession("model-change", { turn: "running", inject: true });
  try {
    const change = {
      kind: "reconfigure" as const, conversationId: "conv-one",
      operationId: "fixture-model-change", idempotencyKey: "fixture-model-change",
      model: "fixture-model", effort: "high", fast: false,
    };
    journal.executeOperation(change);
    const first = journal.executeOperation(injectCommand({ turnId: "turn-live", operationId: "fixture-context-first" }));
    expect(first.receipt.status).toBe("queued");
    expect(journal.effectBatch(100, ["runtime.inject"])[0]?.payload.turnId).toBe("turn-live");
    // The change may have listed its effects before the inject was admitted.
    expect(() => journal.transitionOperation(change.operationId, "applying")).toThrow("waiting for current-turn context delivery");
    journal.transitionOperation(first.operationId, "delivering");
    expect(() => journal.transitionOperation(change.operationId, "applying")).toThrow("waiting for current-turn context delivery");
    journal.transitionOperation(first.operationId, "delivered", { turnId: "turn-live" });
    journal.transitionOperation(change.operationId, "applying");
    const late = injectCommand({ turnId: "turn-live", operationId: "fixture-context-late", idempotencyKey: "key-late" });
    const refused = journal.executeOperation(late);
    expect(refused.receipt).toMatchObject({ status: "rejected", reason: "model-change-context-unavailable" });
    expect(journal.effectBatch(100, ["runtime.inject"])).toEqual([]);
    journal.transitionOperation(change.operationId, "applied");
    expect(journal.executeOperation(late)).toMatchObject({ replayed: true, receipt: refused.receipt });
  } finally { journal.close(); }
});

test("an idle context injection is refused while a model change is queued", () => {
  const journal = journalWithSession("idle-model-change", { turn: "idle", inject: true });
  try {
    journal.executeOperation({
      kind: "reconfigure", conversationId: "conv-one", operationId: "fixture-model-change",
      idempotencyKey: "fixture-model-change", model: "fixture-model", effort: "high", fast: false,
    });
    expect(journal.executeOperation(injectCommand({ operationId: "fixture-idle-context" })).receipt)
      .toMatchObject({ status: "rejected", reason: "model-change-context-unavailable" });
    expect(journal.effectBatch(100, ["runtime.inject"])).toEqual([]);
  } finally { journal.close(); }
});

test("a dead-recipient fence cannot remove an inject after replacement writer custody is published", () => {
  const journal = journalWithSession("replacement-custody", { turn: "running", inject: true, activeTurnId: "turn-live" });
  try {
    const admitted = journal.executeOperation(injectCommand({ turnId: "turn-live", operationId: "fixture-replaced-inject" }));
    expect(admitted.receipt).toMatchObject({ status: "queued", turnId: "turn-live" });
    journal.append({ scope: runtimeScope("session", "conv-one"), kind: "session-status", payload: {
      conversationId: "conv-one", sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      writerClaim: "owner:2", accountId: "account-one", provenance: "structured",
      capabilities: { steer: true, structuredAttention: true, inject: true },
    } });
    expect(() => journal.transitionOperation(admitted.operationId, "failed", { reason: "dead recipient" }, {
      fromStatuses: ["pending", "queued"], requirePristineAdmission: true, preserveOnWriterReplacement: true,
    })).toThrow("recipient writer custody changed");
    expect(journal.operationResult(admitted.operationId)?.receipt).toMatchObject({ status: "queued", revision: 1 });
    expect(journal.effectBatch(100, ["runtime.inject"]).map(effect => effect.id)).toEqual([`effect:${admitted.operationId}`]);
  } finally { journal.close(); }
});

test("a pending model replacement protects a pristine injection before the new claim is published", () => {
  const journal = journalWithSession("pending-replacement-custody", { turn: "running", inject: true, activeTurnId: "turn-live" });
  try {
    const change = journal.executeOperation({ kind: "reconfigure", conversationId: "conv-one",
      operationId: "model-change-pending", idempotencyKey: "model-change-pending",
      model: "fixture-model", effort: "high", fast: false });
    const admitted = journal.executeOperation(injectCommand({ turnId: "turn-live", operationId: "pending-replacement-inject" }));
    journal.append({ scope: runtimeScope("session", "conv-one"), kind: "session-status", payload: {
      conversationId: "conv-one", sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      writerClaim: "owner:1", pendingReconfigure: { operationId: change.operationId, model: "fixture-model" },
    } });
    expect(() => journal.transitionOperation(admitted.operationId, "failed", { reason: "dead recipient" }, {
      fromStatuses: ["pending", "queued"], requirePristineAdmission: true, preserveOnWriterReplacement: true,
    })).toThrow("recipient writer custody is pending replacement");
    expect(journal.operationResult(admitted.operationId)?.receipt).toMatchObject({ status: "queued", revision: 1 });
  } finally { journal.close(); }
});

test("a registering writer publication protects a pristine injection during startup", () => {
  const journal = journalWithSession("registering-writer-custody", { turn: "idle", inject: true });
  try {
    const admitted = journal.executeOperation(injectCommand({ operationId: "registering-writer-inject" }));
    journal.append({ scope: runtimeScope("session", "conv-one"), kind: "session-status", payload: {
      conversationId: "conv-one", sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server", host: "registering", turn: "idle", activeTurnId: null,
      writerClaim: "owner:1",
    } });
    expect(journal.readSession({ conversationId: "conv-one" })?.writerStatus).toMatchObject({
      writerClaim: "owner:1", host: "registering", turn: "idle", activeTurnId: null,
    });
    expect(() => journal.transitionOperation(admitted.operationId, "failed", { reason: "dead recipient" }, {
      fromStatuses: ["pending", "queued"], requirePristineAdmission: true, preserveOnWriterReplacement: true,
    })).toThrow("recipient writer custody is pending replacement");
    expect(journal.operationResult(admitted.operationId)?.receipt).toMatchObject({ status: "queued", revision: 1 });
    expect(journal.effectBatch(100, ["runtime.inject"]).map(effect => effect.id)).toEqual([`effect:${admitted.operationId}`]);
  } finally { journal.close(); }
});

test("canonical read-back may settle the original inject operation", () => {
  const journal = journalWithSession("canonical-inject-ack", { turn: "idle", inject: true });
  try {
    const admitted = journal.executeOperation(injectCommand({ operationId: "canonical-inject-ack-operation" }));
    journal.transitionOperation(admitted.operationId, "delivering", { reason: "writer acknowledged" });
    const confirmed = journal.transitionOperation(admitted.operationId, "delivered", { turnId: null }, { confirmedDelivery: true });
    expect(confirmed.receipt).toMatchObject({ kind: "inject", status: "delivered", revision: 3 });
  } finally { journal.close(); }
});

test("a terminal uncertain reconfigure clears its projection and legacy stale projections do not fence idle context", () => {
  const journal = journalWithSession("terminal-reconfigure", { turn: "idle", inject: true });
  try {
    const change = journal.executeOperation({
      kind: "reconfigure", conversationId: "conv-one", operationId: "fixture-uncertain-model-change",
      idempotencyKey: "fixture-uncertain-model-change", model: "fixture-model", effort: "high", fast: false,
    });
    journal.transitionOperation(change.operationId, "applying");
    journal.transitionOperation(change.operationId, "uncertain", { reason: "switch acknowledgement unavailable" });
    expect(journal.readSession({ conversationId: "conv-one" })?.pendingReconfigure).toBeNull();
    // Older journals may already have persisted this stale display projection.
    journal.append({ scope: runtimeScope("session", "conv-one"), kind: "session-status", payload: {
      conversationId: "conv-one", pendingReconfigure: {
        operationId: change.operationId, model: "fixture-model", effort: "high", fast: false,
      },
    } });
    expect(journal.readSession({ conversationId: "conv-one" })?.pendingReconfigure?.operationId).toBe(change.operationId);
    const admitted = journal.executeOperation(injectCommand({ operationId: "fixture-after-uncertain-switch" }));
    expect(admitted.receipt).toMatchObject({ status: "queued", turnId: null });
    expect(journal.effectBatch(100, ["runtime.inject"]).map(effect => effect.id)).toEqual([`effect:${admitted.operationId}`]);
  } finally { journal.close(); }
});

test("a host that has not advertised the capability is refused at admission", () => {
  const journal = journalWithSession("uncapable", { turn: "idle", inject: false });
  const admitted = journal.executeOperation(injectCommand() as never);
  /* Refused NOW rather than admitted and failed later: an operation that dies
     downstream reads to the operator as a lost message. */
  expect(admitted.receipt.status).toBe("rejected");
  expect(admitted.receipt.reason).toBe("unsupported-injection");
  journal.close();
});

test("a dead host is refused at admission", () => {
  const journal = journalWithSession("dead", { turn: "idle", inject: true, host: "dead" });
  const admitted = journal.executeOperation(injectCommand() as never);
  expect(admitted.receipt.status).toBe("rejected");
  expect(admitted.receipt.reason).toBe("dead-host");
  journal.close();
});

test("an explicit idle fence is refused while a turn is running", () => {
  const journal = journalWithSession("fenced", { turn: "running", inject: true });
  const admitted = journal.executeOperation(injectCommand({ turnId: null }) as never);
  expect(admitted.receipt.status).toBe("rejected");
  expect(admitted.receipt.reason).toBe("stale-turn");
  journal.close();
});

test("a named fence naming another turn is refused", () => {
  const journal = journalWithSession("stale", { turn: "running", inject: true });
  const admitted = journal.executeOperation(injectCommand({ turnId: "turn-gone" }) as never);
  expect(admitted.receipt.status).toBe("rejected");
  expect(admitted.receipt.reason).toBe("stale-turn");
  journal.close();
});

test("replaying the same key returns the original operation, never a second insertion", () => {
  const journal = journalWithSession("replay", { turn: "idle", inject: true });
  const first = journal.executeOperation(injectCommand() as never);
  const second = journal.executeOperation(injectCommand() as never);
  expect(second.operationId).toBe(first.operationId);
  expect(second.replayed).toBe(true);
  journal.close();
});

test("the same key with different text is refused rather than admitted", () => {
  const journal = journalWithSession("changed", { turn: "idle", inject: true });
  journal.executeOperation(injectCommand() as never);
  expect(() => journal.executeOperation(injectCommand({ text: "something else" }) as never)).toThrow();
  journal.close();
});

test("an injection never becomes a native-queue add", () => {
  const journal = journalWithSession("no-queue", { turn: "idle", inject: true });
  const admitted = journal.executeOperation(injectCommand() as never);
  /* The native queue is a different operation with different semantics; an
     injection routed into it would wait for idle instead of appending now. */
  expect(admitted.receipt.nativeQueue).toBeUndefined();
  journal.close();
});

test("an injection carrying images is refused by the journal too", () => {
  const journal = journalWithSession("images", { turn: "idle", inject: true });
  expect(() => journal.executeOperation(injectCommand({
    images: [{ sha256: "a".repeat(64), mime: "image/png", bytes: 10 }],
  }) as never)).toThrow(/images/i);
  journal.close();
});

test("an injection does not support retry, because the engine does not deduplicate", () => {
  const journal = journalWithSession("retry", { turn: "idle", inject: true });
  const admitted = journal.executeOperation(injectCommand() as never);
  /* An unknown outcome must never be redispatched under a fresh key: a second
     `thread/inject_items` writes a second record. */
  expect(() => journal.claimDeliveryAction(admitted.operationId, "retry")).toThrow(/does not support/i);
  journal.close();
});

test("an inject receipt carries the operator's words, so its outcome can be shown", () => {
  const journal = journalWithSession("text", { turn: "idle", inject: true });
  const admitted = journal.executeOperation(injectCommand({ text: "the context the operator added" }) as never);
  /* EVERY composer surface that renders a receipt requires text. A null here
     is the difference between a failed or unverified injection being visible
     and it disappearing silently — and `uncertain` is the outcome this whole
     operation exists to report honestly. */
  expect(admitted.receipt.text).toBe("the context the operator added");
  journal.close();
});

test("a long injection's receipt text is bounded like a send's", () => {
  const journal = journalWithSession("bounded", { turn: "idle", inject: true });
  const admitted = journal.executeOperation(injectCommand({ text: "x".repeat(500) }) as never);
  expect(admitted.receipt.text).toHaveLength(240);
  journal.close();
});

test("admission freezes the thread, account and writer generation on the durable effect", () => {
  const journal = journalWithSession("binding", { turn: "idle", inject: true });
  journal.append({ scope: runtimeScope("session", "conv-one"), kind: "session-status", payload: { writerClaim: "owner:7" } });
  const admitted = journal.executeOperation(injectCommand() as never);
  expect(admitted.receipt.status).toBe("queued");
  const effect = journal.effectBatch(100, ["runtime.inject"])[0]!;
  expect(effect.payload.binding).toEqual({ threadId: "thread-one", accountId: "account-one", writerClaim: "owner:7" });
  journal.append({ scope: runtimeScope("session", "conv-one"), kind: "session-status", payload: { writerClaim: "owner:8", accountId: "account-two" } });
  expect(journal.effectBatch(100, ["runtime.inject"])[0]!.payload.binding).toEqual(effect.payload.binding);
  journal.close();
});

test("Codex rejects missing or stale context, steer and replacement targets before creating an effect", () => {
  const journal = journalWithSession("targets", { turn: "running", inject: true });
  try {
    for (const [index, command] of [
      { kind: "inject" }, { kind: "inject", turnId: "turn-b" }, { kind: "steer" },
      { kind: "send", policy: "idle-only", turnId: null },
      { kind: "send", policy: "steer-if-active" }, { kind: "send", policy: "steer-if-active", turnId: "turn-b" },
      { kind: "send", policy: "replace-turn", turnId: "turn-b" },
      { kind: "send", policy: "interrupt-active", origin: { kind: "operator" } },
    ].entries()) {
      const result = journal.executeOperation({ ...command, conversationId: "conv-one", text: "note",
        idempotencyKey: `key-${index}`, operationId: `operation-${index}` } as Parameters<RuntimeJournal["executeOperation"]>[0]);
      expect(result.receipt).toMatchObject({ status: "rejected", reason: "stale-turn" });
    }
    expect(journal.effectBatch(100)).toEqual([]);
    const command = { kind: "send", policy: "steer-if-active", turnId: "turn-live",
      conversationId: "conv-one", text: "note", idempotencyKey: "key-steer", operationId: "operation-steer" } as const;
    expect(journal.executeOperation(command).receipt.turnId).toBe("turn-live");
    expect(journal.effectBatch(100)[0]!.payload).toMatchObject(command);
    journal.transitionOperation(command.operationId, "delivering", { turnId: command.turnId });
    expect(() => journal.transitionOperation(command.operationId, "delivered", { turnId: "turn-b" })).toThrow();
    expect(journal.executeOperation(command).replayed).toBe(true);
    journal.transitionOperation(command.operationId, "delivered", { turnId: command.turnId });
  } finally { journal.close(); }
});
