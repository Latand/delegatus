import { runtimeHostKindForEngine, runtimeIdleFence } from "@/lib/runtime/contracts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";

import { mergeRuntimeReceipts } from "@/components/ConversationComposer";
import { applyEvent, installSnapshot } from "@/components/runtime/runtimeModel";
import { UnixRuntimeHostClient } from "@/lib/runtime/client";
import { runtimePresentationReceipt, runtimeScope, terminalRetryOperationId, type RuntimeWriterStatus } from "@/lib/runtime/contracts";
import { projectEngineHostEvent } from "@/lib/runtime/engineHostEvents";
import { LIVE_TURN_TEXT_LIMIT } from "@/lib/runtime/liveTurn";
import { structuredContentDigest, type StructuredImageRef } from "@/lib/runtime/structuredContent";
import { streamingVoiceDelivery } from "@/lib/runtime/voiceDelivery";

import { recoverHandoffWriterWork, type HandoffWriterWork } from "./handoffWriterWork";
import { RuntimeHost, RuntimeHostFence } from "./host";
import {
  RuntimeJournal,
  RuntimeJournalFault,
  RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS,
  RUNTIME_SNAPSHOT_TERMINAL_DEPLOYMENT_LIMIT,
} from "./journal";
import { serveRuntimeHost } from "./socket";
import { probeRuntimeHostSuccessor, RUNTIME_HOST_STARTUP_PHASES, RuntimeHostStartupStore } from "./runtimeHostStartup";

function sandbox(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `llv-runtime-${name}-`));
}

test("unverified send evidence survives requeues, attempted clearing, compaction and reopen", () => {
  const dir = sandbox("unverified-send"), filename = path.join(dir, "events.sqlite");
  const options = { structuredHosts: true, now: () => Date.parse("2026-10-29T00:00:00Z") };
  let journal = new RuntimeJournal(filename, options);
  try {
    journal.append({ scope: runtimeScope("session", "unverified-send"), kind: "session-status", payload: {
      sessionKey: { engine: "codex", sessionId: "unverified-thread" }, hostKind: "codex-app-server",
      host: "hosted", turn: "idle", activeTurnId: null, provenance: "structured",
    } });
    const command = { kind: "send" as const, operationId: "unverified-send", idempotencyKey: "unverified-send",
      conversationId: "unverified-send", text: "durable input", policy: "queue" as const };
    expect(journal.executeOperation(command).receipt.deliveryUnverified).toBe(false);
    journal.transitionOperation(command.operationId, "delivering");
    const retry: import("@/lib/runtime/contracts").RuntimeTransitionDetails = { reason: "delivery-auto-retry", deliveryUnverified: true };
    journal.transitionOperation(command.operationId, "queued", retry);
    journal.transitionOperation(command.operationId, "delivering");
    const forged = { deliveryUnverified: false } as unknown as typeof retry;
    expect(() => journal.transitionOperation(command.operationId, "queued", forged)).toThrow("runtime delivery evidence cannot be cleared");
    expect(journal.operationResult(command.operationId)?.receipt.status).toBe("delivering");
    const clearing = { reason: "automatic-update-handoff", deliveryUnverified: undefined };
    journal.transitionOperation(command.operationId, "queued", clearing);
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, options);
    expect(journal.executeOperation(command).receipt).toMatchObject({
      status: "queued", reason: "automatic-update-handoff", deliveryUnverified: true,
    });
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("ordered writer observations retain the earlier generation and require complete scoped history", () => {
  const dir = sandbox("writer-history"), filename = path.join(dir, "events.sqlite");
  const id = "writer-history", scope = runtimeScope("session", id);
  const journal = new RuntimeJournal(filename);
  const mark = (sessionId: string, cursor: number, turn: "running" | "idle") => journal.append({
    scope, kind: "session-status",
    producer: { kind: "viewer", eventKey: `agent-state:${sessionId}:${cursor}` },
    payload: { sessionKey: { engine: "codex", sessionId }, hostKind: "codex-app-server", writerClaim: "fixture:1",
      host: "hosted", turn, activeTurnId: turn === "running" ? "observed-turn" : null, nativeCursor: cursor },
  });
  try {
    mark("first-session", 5, "running");
    journal.append(projectEngineHostEvent(id, "codex:first-session", {
      kind: "turn-ended", seq: 5, turnId: "observed-turn", status: "completed",
    })!);
    mark("next-session", 9, "idle");
  } finally { journal.close(); }
  const db = new Database(filename);
  try {
    const stored = db.query<{ work: string }, [string]>(
      "SELECT state_json -> '$.handoffWriterWorkV2' AS work FROM entities WHERE kind='session' AND id=?",
    ).get(id);
    const expected: HandoffWriterWork = [
      { engine: "codex", sessionId: "first-session", cursor: 5, turns: [{ id: "observed-turn", cursor: 5, needsProjection: false }] },
      { engine: "codex", sessionId: "next-session", cursor: 9, turns: [] },
    ];
    expect(JSON.parse(stored!.work)).toEqual(expected);
    expect(recoverHandoffWriterWork(db, `session:${id}`, 3)).toEqual(expected);
    db.query("DELETE FROM events WHERE scope=? AND revision=2").run(`session:${id}`);
    expect(recoverHandoffWriterWork(db, `session:${id}`, 3)).toBeNull();
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each(["codex", "claude", "copilot", "antigravity"] as const)("native custody survives retention, reopen and foreign terminals (%s)", engine => {
  const dir = sandbox("native-custody"), filename = path.join(dir, "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  const id = "native-custody", key = { engine, sessionId: "native-thread" };
  const status = (writerClaim = "fixture:1") => journal.append({ scope: { type: "session", id }, kind: "session-status",
    payload: { sessionKey: key, writerClaim, hostKind: runtimeHostKindForEngine(engine), host: "hosted", turn: "idle", activeTurnId: null,
      idleSubject: "a".repeat(48), nativeTurnClaims: [] } });
  const terminal = (turnId: string, seq: number) => journal.append(projectEngineHostEvent(id, `${engine}:native-thread`,
    { kind: "turn-ended", turnId, seq, status: "completed" })!);
  const checkIdleCommands = (label: string, expected: "queued" | "rejected", writer = "fixture:1") => {
    status(writer);
    const onlyIfIdle = runtimeIdleFence(journal.readSession({ conversationId: id })!, writer);
    expect(onlyIfIdle.witness).toBeDefined();
    status(writer);
    expect(runtimeIdleFence(journal.readSession({ conversationId: id })!, writer)).toEqual(onlyIfIdle);
    for (const kind of ["kill", "send"] as const) {
      const operationId = `${kind}-${label}`;
      const common = { operationId, idempotencyKey: operationId, conversationId: id, onlyIfIdle };
      const result = journal.executeOperation(kind === "kill" ? { ...common, kind, sessionKey: key }
        : { ...common, kind, policy: "queue", turnId: null, text: "continue" });
      expect(result.receipt.status).toBe(expected);
      if (expected === "rejected") expect(journal.effectBatch(100, [`runtime.${kind}`]).some(effect =>
        effect.payload.operationId === operationId)).toBe(false);
    }
  };
  try {
    status();
    for (const turnId of ["native-a", "native-b"]) {
      journal.executeOperation({ kind: "send", operationId: turnId, idempotencyKey: turnId, conversationId: id, text: "continue", policy: "queue" });
      journal.completeOperation(turnId, "turn-started", { turnId });
    }
    // Evict both native receipts from the eight displayed entries.
    for (let i = 0; i < 10; i++) journal.executeOperation({ kind: "kill", operationId: `rejected-${i}`, idempotencyKey: `rejected-${i}`,
      conversationId: id, sessionKey: key, onlyIfIdle: { revision: 999, writerClaim: "fixture:1" } });
    journal.compact(1);
    journal.maintainProducerReceipts();
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(journal.readSession({ conversationId: id })!.recentReceipts.some((receipt) => receipt.status === "turn-started")).toBe(false);
    terminal("older-turn", 20);
    journal.append({ scope: { type: "session", id }, kind: "turn-ended", payload: { turnId: "native-a" },
      producer: { kind: "registry-fallback", eventKey: `engine-host:${engine}:native-thread:25` } });
    status(); // A publisher cannot replace the journal's custody.
    expect(journal.readSession({ conversationId: id })).toMatchObject({ nativeTurnClaims: [
      { turnId: "native-a", sessionKey: key, writerClaim: "fixture:1" },
      { turnId: "native-b", sessionKey: key, writerClaim: "fixture:1" },
    ] });
    checkIdleCommands("two-claims", "rejected");
    checkIdleCommands("successor-writer", "rejected", "fixture:2");
    terminal("native-a", 30); // A successor cannot settle the prior writer.
    expect(journal.readSession({ conversationId: id })!.nativeTurnClaims).toHaveLength(2);
    status();
    terminal("native-a", 40);
    expect(journal.readSession({ conversationId: id })!.nativeTurnClaims).toHaveLength(1);
    checkIdleCommands("one-claim", "rejected");
    terminal("native-b", 50);
    expect(journal.readSession({ conversationId: id })!.nativeTurnClaims).toEqual([]);
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(journal.readSession({ conversationId: id })!.nativeTurnClaims).toEqual([]);
    checkIdleCommands("both-ended", "queued");
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each(["send", "kill"] as const)("a pre-upgrade idle %s cannot claim a generation with native work", kind => {
  const dir = sandbox("native-claim"), filename = path.join(dir, "events.sqlite");
  const conversationId = "native-claim", sessionKey = { engine: "codex" as const, sessionId: "native-thread" };
  const scope = { type: "session" as const, id: conversationId }, writerClaim = "fixture:1";
  const status = { scope, kind: "session-status", payload: { sessionKey, hostKind: "codex-app-server", host: "hosted",
    turn: "idle", activeTurnId: null, idleSubject: "a".repeat(48), writerClaim } };
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  try {
    journal.append(status);
    journal.executeOperation({ kind: "send", operationId: "original", idempotencyKey: "original", conversationId, text: "work", policy: "queue" });
    journal.completeOperation("original", "turn-started", { turnId: "active" });
    journal.append(status);
    const session = journal.readSession({ conversationId })!;
    const onlyIfIdle = runtimeIdleFence(session, writerClaim);
    expect(session.nativeTurnClaims).toHaveLength(1);
    journal.append(status);
    const operationId = `older-${kind}`, common = { operationId, conversationId, idempotencyKey: operationId, onlyIfIdle };
    // Recreate the older admission while keeping the authentic request, hash
    // and effect. Restore its original custody checkpoint before reopening.
    const db = new Database(filename);
    try {
      const custody = db.query("UPDATE entities SET state_json = json_set(state_json, '$.nativeTurnClaims', json(?)) WHERE kind = 'session' AND id = ?");
      custody.run("[]", conversationId);
      const result = journal.executeOperation(kind === "send" ? { ...common, kind, policy: "queue", turnId: null, text: "continue" }
        : { ...common, kind, sessionKey });
      expect(result.receipt.status).toBe("queued");
      custody.run(JSON.stringify(session.nativeTurnClaims), conversationId);
    } finally { db.close(); }
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(journal.transitionOperation(operationId, "delivering").receipt).toMatchObject({ status: "failed",
      reason: kind === "send" ? "idle-continuation-pre-execution-refused" : "idle-retirement-deferred" });
    expect(journal.effectBatch(100, [`runtime.${kind}`])).toEqual([]);
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("late terminal from replay and its earlier start preserve a newer writer publication", () => {
  const dir = sandbox("replayed-start");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const id = "replayed-start", key = { engine: "codex" as const, sessionId: "current" };
  try {
    journal.append({ scope: { type: "session", id }, kind: "session-status", payload: {
      sessionKey: key, writerClaim: "writer:2", writerEventCursor: 3, host: "hosted", hostKind: "codex-app-server",
      turn: "running", activeTurnId: "B" } });
    for (const event of [
      { kind: "turn-started", turnId: "A", seq: 1 },
      { kind: "turn-ended", turnId: "A", seq: 2, status: "completed" },
      { kind: "turn-started", turnId: "B", seq: 3 },
    ] as const) {
      journal.append(projectEngineHostEvent(id, "codex:current", event)!);
      const session = journal.readSession({ conversationId: id })!;
      expect(session).toMatchObject({ turn: "running", activeTurnId: "B" });
      expect(journal.executeOperation({ kind: "kill", conversationId: id, sessionKey: key, operationId: `stop-${event.seq}`,
        idempotencyKey: `stop-${event.seq}`, onlyIfIdle: { revision: session.revision, writerClaim: "writer:2" } }).receipt.status).toBe("rejected");
    }
    expect(journal.replay(0).events.filter(e => e.kind === "turn-started" || e.kind === "turn-ended").map(e => e.payload.turnId)).toEqual(["A", "A", "B"]);
    journal.append(projectEngineHostEvent(id, "codex:current", { kind: "turn-ended", turnId: "B", seq: 4, status: "completed" })!);
    expect(journal.readSession({ conversationId: id })?.turn).toBe("idle");
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each(["old-generation", "old-turn", "unidentified-turn"])("late terminal from %s leaves the current turn running", source => {
  const dir = sandbox("late-terminal");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const id = "late-terminal", key = { engine: "codex" as const, sessionId: "current-generation" };
  const activeTurnId = source === "unidentified-turn" ? null : "current-turn";
  try {
    journal.append({ scope: { type: "session", id }, kind: "session-status", payload: {
      sessionKey: key, writerClaim: "fixture:2", host: "hosted", hostKind: "codex-app-server", turn: "running", activeTurnId } });
    journal.append(projectEngineHostEvent(id, source === "old-generation" ? "codex:old-generation" : "codex:current-generation",
      { kind: "turn-ended", turnId: source === "old-turn" ? "prior-turn" : "current-turn", seq: 20, status: "completed" })!);
    expect(journal.replay(0).events.filter(event => event.kind === "turn-ended")).toHaveLength(1);
    const session = journal.readSession({ conversationId: id })!;
    expect(session).toMatchObject({ turn: "running", activeTurnId });
    expect(journal.executeOperation({ kind: "kill", conversationId: id, sessionKey: key, operationId: "idle-kill",
      idempotencyKey: "idle-kill", onlyIfIdle: { revision: session.revision, writerClaim: "fixture:2" } }).receipt.status).toBe("rejected");
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a legacy native custody gap remains unknown after a later admission and idle publication", () => {
  const dir = sandbox("legacy-native-custody"), filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  const id = "legacy-native", payload = { sessionKey: { engine: "codex", sessionId: "legacy-native-thread" },
    writerClaim: "fixture:1", hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null };
  try {
    journal.append({ scope: { type: "session", id }, kind: "session-status", payload });
    const db = new Database(filename);
    try { db.query("UPDATE entities SET state_json = json_remove(state_json, '$.nativeTurnClaims') WHERE kind = 'session' AND id = ?").run(id); }
    finally { db.close(); }
    expect(journal.readSession({ conversationId: id })!.nativeTurnClaims).toBeUndefined();
    journal.executeOperation({ kind: "send", operationId: "legacy-send", idempotencyKey: "legacy-send", conversationId: id, text: "continue", policy: "queue" });
    journal.completeOperation("legacy-send", "turn-started", { turnId: "native-b" });
    journal.append({ scope: { type: "session", id }, kind: "session-status", payload });
    expect(journal.readSession({ conversationId: id })!.nativeTurnClaims).toBeNull();
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("journal assigns global sequences, consecutive scoped revisions, and idempotent producer keys", () => {
  const dir = sandbox("sequence");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const first = journal.append({ scope: runtimeScope("session", "one"), kind: "turn.started", payload: { turnId: "a" }, producerKey: "native:a" });
  const duplicate = journal.append({ scope: runtimeScope("session", "one"), kind: "turn.started", payload: { turnId: "a" }, producerKey: "native:a" });
  const second = journal.append({ scope: runtimeScope("session", "one"), kind: "turn.completed", payload: { turnId: "a" } });
  const third = journal.append({ scope: runtimeScope("flow", "one"), kind: "flow.ready", payload: {} });
  expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
  expect([first.revision, second.revision, third.revision]).toEqual([1, 2, 1]);
  expect(duplicate).toEqual(first);
  const snapshot = journal.snapshot();
  expect(snapshot.snapshotSeq).toBe(3);
  expect(snapshot.sessions).toHaveLength(1);
  expect(snapshot.sessions[0]).toMatchObject({ conversationId: "one", turn: "idle", revision: 2 });
  expect(snapshot.flows).toHaveLength(1);
  expect(snapshot.flows[0]).toMatchObject({ revision: 1, value: { id: "one" } });
  journal.close();
});

test("producer dedupe keys are isolated by producer identity", () => {
  const dir = sandbox("producer-dedupe");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const first = journal.append({
    scope: runtimeScope("session", "one"),
    kind: "turn.started",
    payload: { turnId: "a" },
    producer: { kind: "codex-app-server", eventKey: "native:a" },
  });
  const second = journal.append({
    scope: runtimeScope("session", "one"),
    kind: "turn.completed",
    payload: { turnId: "a" },
    producer: { kind: "claude-broker", eventKey: "native:a" },
  });
  expect([first.seq, second.seq]).toEqual([1, 2]);
  expect([first.revision, second.revision]).toEqual([1, 2]);
  journal.close();
});

test("ACP producer aliases replay the same receipt and retain its generation when compacted", () => {
  const dir = sandbox("acp-history"), filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { now: () => 100 });
  const key = "antigravity:acp-fixture";
  const native = projectEngineHostEvent("acp-conversation", key, { kind: "turn-started", turnId: "acp-turn", seq: 3 })!;
  try {
    const eventKey = `engine-host:${key}:3`;
    const legacy = journal.append({ ...native, producer: { kind: "claude-broker", eventKey } });
    expect(native.producer).toEqual({ kind: "antigravity-acp", eventKey });
    expect(journal.append(native)).toEqual(legacy);
    expect(journal.producerCursor("antigravity-acp", `engine-host:${key}:`)).toBe(3);
    journal.append(projectEngineHostEvent("acp-conversation", key, { kind: "turn-ended", turnId: "acp-turn", status: "completed", seq: 4 })!);
    journal.compact(1);
    expect(journal.maintainProducerReceipts().deleted).toBe(1);
    const db = new Database(filename, { readonly: true });
    try {
      expect(db.query("SELECT conversation_id, engine, session_id, cursor FROM handoff_native_cursors").all()).toEqual([
        { conversation_id: "acp-conversation", engine: "antigravity", session_id: "acp-fixture", cursor: 3 },
      ]);
    } finally { db.close(); }
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("producer cursor reports the highest durably acknowledged engine event", () => {
  const dir = sandbox("producer-cursor");
  const filename = path.join(dir, "events.sqlite");
  const sessionId = "thread-one";
  const prefix = `engine-host:codex:${sessionId}:`;
  const journal = new RuntimeJournal(filename, { maxEvents: 1, now: () => 100 });
  for (const sequence of [1, 2, 10]) {
    journal.append({
      scope: runtimeScope("session", "one"),
      kind: "delta",
      payload: { conversationId: "one", turnId: "turn-one", text: `delta ${sequence}` },
      producer: { kind: "codex-app-server", eventKey: `${prefix}${sequence}` },
    });
  }
  journal.compact(1);

  expect(journal.producerCursor("codex-app-server", prefix)).toBe(10);
  expect(journal.producerCursor("claude-broker", "engine-host:claude:thread-one:")).toBe(0);
  journal.close();

  const legacy = new Database(filename);
  const latest = legacy.query<{ event_json: string }, [string, string]>(
    "SELECT event_json FROM producer_receipts WHERE producer_kind = ? AND producer_key = ?",
  ).get("codex-app-server", `${prefix}10`)!;
  for (const sequence of [2, 9]) {
    legacy.query("INSERT INTO producer_receipts(producer_kind, producer_key, event_json) VALUES (?, ?, ?)")
      .run("codex-app-server", `${prefix}${sequence}`, latest.event_json);
  }
  legacy.close();

  const reopened = new RuntimeJournal(filename, { maxEvents: 1, now: () => 100 });
  expect(reopened.producerCursor("codex-app-server", prefix)).toBe(10);
  const stale = reopened.append({
    scope: runtimeScope("session", "one"),
    kind: "delta",
    payload: { conversationId: "one", turnId: "turn-one", text: "stale delta" },
    producer: { kind: "codex-app-server", eventKey: `${prefix}9` },
  });
  expect(stale.seq).toBe(3);
  reopened.close();

  const compacted = new Database(filename, { readonly: true });
  expect(compacted.query<{ count: number }, [string, string, string]>(
    "SELECT COUNT(*) AS count FROM producer_receipts WHERE producer_kind = ? AND producer_key >= ? AND producer_key < ?",
  ).get("codex-app-server", prefix, `${prefix}\uffff`)?.count).toBe(1);
  compacted.close();
});

test("canonical voice deliveries survive missed-running recovery and compaction until acknowledged", () => {
  const dir = sandbox("voice-delivery-recovery");
  const filename = path.join(dir, "events.sqlite");
  const unicode = `${"🫶🏽界".repeat(12_000)}\nterminal`;
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conversation_voice"),
    kind: "item",
    payload: {
      conversationId: "conversation_voice",
      turnId: "turn-recovered",
      phase: "completed",
      item: { type: "agentMessage", id: "bounded", text: "bounded" },
      voiceResponse: { responseId: "response-one", text: unicode },
    },
  });
  journal.append({
    scope: runtimeScope("session", "conversation_voice"),
    kind: "item",
    payload: {
      conversationId: "conversation_voice",
      turnId: "turn-recovered",
      phase: "completed",
      item: { type: "agentMessage", id: "bounded-two", text: "bounded" },
      voiceResponse: { responseId: "response-two", text: "second" },
    },
  });
  journal.append({
    scope: runtimeScope("session", "conversation_voice"),
    kind: "turn-ended",
    payload: {
      conversationId: "conversation_voice",
      turnId: "turn-recovered",
      outcome: "completed",
    },
  });
  journal.compact(1);
  journal.close();

  const recovered = new RuntimeJournal(filename, { maxEvents: 100, now: () => 200 });
  const delivery = recovered.snapshot().sessions[0]?.voiceDeliveries?.[0];
  expect(delivery).toEqual({
    deliveryId: 'voice:["turn-recovered",["response-one","response-two"]]',
    turnId: "turn-recovered",
    responses: [
      { responseId: "response-one", text: unicode },
      { responseId: "response-two", text: "second" },
    ],
    ready: true,
  });
  expect(new TextEncoder().encode(delivery!.responses[0]!.text).length).toBeGreaterThan(64 * 1024);

  recovered.append({
    scope: runtimeScope("session", "conversation_voice"),
    kind: "voice-delivery-progress",
    payload: {
      conversationId: "conversation_voice",
      deliveryId: delivery!.deliveryId,
      responseIndex: 0,
      offset: 8_192,
    },
  });
  expect(recovered.snapshot().sessions[0]).toMatchObject({
    revision: 4,
    voiceDeliveries: [delivery],
  });
  recovered.append({
    scope: runtimeScope("session", "conversation_voice"),
    kind: "voice-delivery-acknowledged",
    payload: {
      conversationId: "conversation_voice",
      deliveryId: delivery!.deliveryId,
    },
  });
  expect(recovered.snapshot().sessions[0]?.voiceDeliveries).toEqual([]);
  recovered.close();
});

test("semantic voice chunks become ready immediately and interruption removes their queued suffix", () => {
  const dir = sandbox("voice-semantic-chunks");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const delivery = streamingVoiceDelivery({
    sourceTurnId: "turn-streaming",
    chunkIndex: 0,
    startOffset: 0,
    endOffset: 19,
    text: "substantial phrase ",
  });
  journal.append({
    scope: runtimeScope("session", "conversation_streaming"),
    kind: "voice-chunk",
    payload: {
      conversationId: "conversation_streaming",
      turnId: "turn-streaming",
      voiceDelivery: delivery,
    },
  });
  expect(journal.snapshot().sessions[0]?.voiceDeliveries).toEqual([delivery]);
  journal.append({
    scope: runtimeScope("session", "conversation_streaming"),
    kind: "turn-ended",
    payload: {
      conversationId: "conversation_streaming",
      turnId: "turn-streaming",
      outcome: "interrupted",
    },
  });
  expect(journal.snapshot().sessions[0]?.voiceDeliveries).toEqual([]);
  journal.close();
});

test("acknowledged voice delivery stays retired after reload and terminal replay while an undelivered response hydrates", () => {
  const dir = sandbox("voice-delivery-reload");
  const filename = path.join(dir, "events.sqlite");
  const conversationId = "conversation_reload";
  const firstHostKey = "codex:thread-before-reload";
  const replayHostKey = "codex:thread-after-reload";
  const deliveredItem = {
    type: "agentMessage",
    id: "response-delivered",
    phase: "final_answer",
    text: "Delivered once before reload 🫶🏽",
  };
  const appendProjected = (
    journal: RuntimeJournal,
    hostKey: string,
    event: Parameters<typeof projectEngineHostEvent>[2],
  ) => {
    const projected = projectEngineHostEvent(conversationId, hostKey, event);
    expect(projected).not.toBeNull();
    return journal.append(projected!);
  };

  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  appendProjected(journal, firstHostKey, {
    kind: "item",
    turnId: "turn-delivered",
    item: deliveredItem,
    phase: "completed",
    seq: 1,
  });
  appendProjected(journal, firstHostKey, {
    kind: "turn-ended",
    turnId: "turn-delivered",
    status: "completed",
    seq: 2,
  });
  const firstMount = installSnapshot(journal.snapshot());
  const delivered = firstMount.sessions[conversationId]?.voiceDeliveries?.[0];
  expect(delivered).toMatchObject({
    turnId: "turn-delivered",
    responses: [{ responseId: "response-delivered", text: deliveredItem.text }],
    ready: true,
  });
  appendProjected(journal, firstHostKey, {
    kind: "realtime-delivery-acknowledged",
    deliveryId: delivered!.deliveryId,
    digest: "delivered-digest",
    seq: 3,
  });
  expect(journal.snapshot().sessions[0]?.voiceDeliveries).toEqual([]);
  expect(journal.snapshot().sessions[0]?.acknowledgedVoiceDeliveryIds).toEqual([
    delivered!.deliveryId,
  ]);
  journal.compact(1);
  journal.close();

  const recovered = new RuntimeJournal(filename, { maxEvents: 100, now: () => 200 });
  appendProjected(recovered, replayHostKey, {
    kind: "item",
    turnId: "turn-delivered",
    item: deliveredItem,
    phase: "completed",
    seq: 1,
  });
  appendProjected(recovered, replayHostKey, {
    kind: "turn-ended",
    turnId: "turn-delivered",
    status: "completed",
    seq: 2,
  });
  appendProjected(recovered, replayHostKey, {
    kind: "item",
    turnId: "turn-undelivered",
    item: {
      type: "agentMessage",
      id: "response-undelivered",
      phase: "final_answer",
      text: "Genuinely undelivered after reload 界",
    },
    phase: "completed",
    seq: 3,
  });
  appendProjected(recovered, replayHostKey, {
    kind: "turn-ended",
    turnId: "turn-undelivered",
    status: "completed",
    seq: 4,
  });

  const reloadMount = installSnapshot(recovered.snapshot());
  expect(reloadMount.sessions[conversationId]?.acknowledgedVoiceDeliveryIds).toEqual([
    delivered!.deliveryId,
  ]);
  expect(reloadMount.sessions[conversationId]?.voiceDeliveries).toEqual([{
    deliveryId: 'voice:["turn-undelivered",["response-undelivered"]]',
    turnId: "turn-undelivered",
    responses: [{
      responseId: "response-undelivered",
      text: "Genuinely undelivered after reload 界",
    }],
    ready: true,
  }]);
  recovered.close();
});

test("snapshot exposes the canonical projected runtime model", () => {
  const dir = sandbox("canonical-snapshot");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "session.status",
    payload: {
      conversationId: "conv-one",
      sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      accountId: "account-one",
      parentConversationId: null,
      flowId: null,
      workflowId: null,
      cwd: "/repo",
      artifactPath: "/sessions/one.jsonl",
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "turn.started",
    payload: { conversationId: "conv-one", turnId: "turn-one" },
  });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "attention.requested",
    payload: {
      id: "attention-one",
      conversationId: "conv-one",
      kind: "approval",
      state: "open",
      unowned: false,
      createdAt: "2026-07-10T00:00:00.000Z",
      request: { command: "bun test" },
      turnId: "turn-one",
    },
  });

  expect(journal.snapshot()).toEqual({
    schemaVersion: 1,
    snapshotSeq: 3,
    retentionFloorSeq: 0,
    serverTime: "1970-01-01T00:00:00.100Z",
    runtime: { hostEpoch: 1, health: "ready" },
    filesRevision: 0,
    sessions: [{
      conversationId: "conv-one",
      sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      revision: 3,
      sessionStatusEventSeq: 1,
      attentionIds: ["attention-one"],
      recentReceipts: [],
      nativeTurnClaims: [],
      accountId: "account-one",
      parentConversationId: null,
      flowId: null,
      workflowId: null,
      cwd: "/repo",
      artifactPath: "/sessions/one.jsonl",
      capabilities: {
        steer: true,
        structuredAttention: true,
        nativeQueue: false,
        /* #1560: the projection carries the injection axis, and a publisher
           that said nothing about it reads as no injection. */
        inject: false,
        imageInput: expect.objectContaining({
          supported: false,
          reason: "The selected Codex model does not advertise image input through app-server.",
        }),
      },
      activeTurnId: "turn-one",
      liveTurn: null,
      pendingReconfigure: null,
      drift: null,
    }],
    attentions: [{
      id: "attention-one",
      conversationId: "conv-one",
      kind: "approval",
      state: "open",
      unowned: false,
      isBlocking: true,
      createdAt: "2026-07-10T00:00:00.000Z",
      request: { command: "bun test" },
      turnId: "turn-one",
    }],
    recentOperations: [],
    edges: [],
    flows: [],
    workflows: [],
    tasks: [],
    deployments: [],
  });
  const session = journal.readSession({ conversationId: "conv-one" });
  expect(session?.activeTurnId).toBe("turn-one");
  expect(session).not.toHaveProperty("handoffWriterWorkV2");
  journal.close();
});

test("snapshot bounds inactive session history while retaining every active session", () => {
  const dir = sandbox("bounded-inactive-snapshot");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 2_000, now: () => 100 });
  const projectSession = (conversationId: string, host: "hosted" | "dead") => journal.append({
    scope: runtimeScope("session", conversationId),
    kind: "session-status",
    payload: {
      conversationId,
      sessionKey: { engine: "claude", sessionId: `session-${conversationId}` },
      hostKind: "claude-broker",
      host,
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: false, structuredAttention: true },
    },
  });

  projectSession("conversation_active_oldest", "hosted");
  for (let index = 0; index < 300; index += 1) {
    projectSession(`conversation_dead_${String(index).padStart(3, "0")}`, "dead");
  }

  const snapshot = journal.snapshot();
  const ids = new Set(snapshot.sessions.map((session) => session.conversationId));
  expect(snapshot.sessions).toHaveLength(129);
  expect(ids.has("conversation_active_oldest")).toBeTrue();
  expect(ids.has("conversation_dead_299")).toBeTrue();
  expect(ids.has("conversation_dead_000")).toBeFalse();
  expect(journal.sessionState("conversation_dead_000")).toMatchObject({ host: "dead" });
  journal.close();
});

test("snapshot drops large live turns from every hosted idle session", () => {
  const dir = sandbox("bounded-idle-live-turns");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 1_000, now: () => 100 });
  const sessionCount = 300;
  for (let index = 0; index < sessionCount; index += 1) {
    const conversationId = `conversation_idle_${String(index).padStart(3, "0")}`;
    journal.append({
      scope: runtimeScope("session", conversationId),
      kind: "session-status",
      payload: {
        conversationId,
        sessionKey: { engine: "codex", sessionId: `session-${index}` },
        hostKind: "codex-app-server",
        host: "hosted",
        turn: "idle",
        provenance: "structured",
        capabilities: { steer: true, structuredAttention: true },
      },
    });
  }

  // Recreate the oversized durable rows that predated live-turn bounding.
  const legacyText = "x".repeat(LIVE_TURN_TEXT_LIMIT);
  const raw = new Database(filename);
  raw.query(`
    UPDATE entities
    SET state_json = json_set(
      state_json,
      '$.liveTurn',
      json(?)
    )
    WHERE kind = 'session'
  `).run(JSON.stringify({ turnId: "turn-finished", text: legacyText }));
  raw.close();

  expect(sessionCount * Buffer.byteLength(legacyText)).toBeGreaterThan(16 * 1024 * 1024);
  expect(journal.sessionState("conversation_idle_000")?.liveTurn?.text).toHaveLength(LIVE_TURN_TEXT_LIMIT);
  const json = journal.snapshotJson();
  const snapshot = JSON.parse(json) as ReturnType<RuntimeJournal["snapshot"]>;
  expect(snapshot.sessions).toHaveLength(sessionCount);
  expect(snapshot.sessions.every((session) => session.liveTurn === null)).toBeTrue();
  expect(Buffer.byteLength(json)).toBeLessThan(4 * 1024 * 1024);
  journal.close();
});

test("snapshot nulls live turns for every non-running turn axis regardless of host", () => {
  const dir = sandbox("non-running-live-turns");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { now: () => 100 });
  for (const [turn, host] of [
    ["idle", "hosted"],
    ["unknown", "dead"],
    ["interrupt_requested", "unhosted"],
  ] as const) {
    journal.append({
      scope: runtimeScope("session", `conversation-${turn}`),
      kind: "session-status",
      payload: {
        conversationId: `conversation-${turn}`,
        host,
        turn,
        liveTurn: { turnId: `turn-${turn}`, text: "stale live text" },
      },
    });
  }

  expect(journal.snapshot().sessions.map((session) => session.liveTurn)).toEqual([null, null, null]);
  journal.close();
});

test("snapshot caps a legacy running live turn to its marked UTF-8 tail", () => {
  const dir = sandbox("bounded-running-live-turn");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conversation-running"),
    kind: "session-status",
    payload: {
      conversationId: "conversation-running",
      sessionKey: { engine: "codex", sessionId: "session-running" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: "turn-running",
    },
  });

  const tail = "tail-界";
  const legacyText = `${"🫶🏽".repeat(LIVE_TURN_TEXT_LIMIT)}${tail}`;
  const raw = new Database(filename);
  const row = raw.query<{ state_json: string }, [string, string]>(
    "SELECT state_json FROM entities WHERE kind = ? AND id = ?",
  ).get("session", "conversation-running")!;
  const state = JSON.parse(row.state_json) as Record<string, unknown>;
  state.liveTurn = { turnId: "turn-running", text: legacyText };
  raw.query("UPDATE entities SET state_json = ? WHERE kind = ? AND id = ?")
    .run(JSON.stringify(state), "session", "conversation-running");
  raw.close();

  expect(Buffer.byteLength(journal.sessionState("conversation-running")?.liveTurn?.text ?? ""))
    .toBeGreaterThan(LIVE_TURN_TEXT_LIMIT);
  const liveTurn = journal.snapshot().sessions[0]?.liveTurn;
  expect(liveTurn).not.toBeNull();
  expect(Buffer.byteLength(liveTurn?.text ?? "")).toBeLessThanOrEqual(LIVE_TURN_TEXT_LIMIT);
  expect(liveTurn?.text.endsWith(tail)).toBeTrue();
  expect(liveTurn?.items?.some((item) => (item.omittedChars ?? 0) > 0)).toBeTrue();
  journal.close();
});

test("snapshot retains active and newest terminal deployments without deleting history", () => {
  const dir = sandbox("bounded-deployments");
  let now = 100;
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { now: () => now });
  const terminalIds: string[] = [];
  for (let index = 0; index < RUNTIME_SNAPSHOT_TERMINAL_DEPLOYMENT_LIMIT + 5; index += 1) {
    const receipt = journal.admitViewerDeployment({
      idempotencyKey: `deployment-${index}`,
      requestedRevision: `requested-${index}`,
      revision: `revision-${index}`,
    }, { pid: index + 1, startIdentity: null });
    if (receipt.state !== "accepted") throw new Error("deployment fixture was not admitted");
    terminalIds.push(receipt.deploymentId);
    now += 1;
    journal.updateViewerDeployment(receipt.deploymentId, { phase: "succeeded", terminal: true });
    now += 1;
  }
  const active = journal.admitViewerDeployment({
    idempotencyKey: "deployment-active",
    requestedRevision: "requested-active",
    revision: "revision-active",
  }, { pid: 99, startIdentity: null });
  if (active.state !== "accepted") throw new Error("active deployment fixture was not admitted");

  const snapshotIds = new Set(journal.snapshot().deployments.map((deployment) => deployment.deploymentId));
  expect(snapshotIds.size).toBe(RUNTIME_SNAPSHOT_TERMINAL_DEPLOYMENT_LIMIT + 1);
  expect(snapshotIds.has(active.deploymentId)).toBeTrue();
  expect(snapshotIds.has(terminalIds[0]!)).toBeFalse();
  expect(snapshotIds.has(terminalIds.at(-1)!)).toBeTrue();
  expect(journal.viewerDeployment(terminalIds[0]!)).toMatchObject({ terminal: true, phase: "succeeded" });
  journal.close();
});

test("snapshot omits stale terminal-session edges while durable rows remain", () => {
  const dir = sandbox("bounded-edges");
  const filename = path.join(dir, "events.sqlite");
  let now = 100;
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => now });
  const spawn = (suffix: string) => journal.executeOperation({
    kind: "spawn",
    conversationId: `child-${suffix}`,
    operationId: `operation-${suffix}`,
    idempotencyKey: `spawn-${suffix}`,
    engine: "codex",
    cwd: "repo",
    "prompt": "Run the fixture",
    parentConversationId: "parent",
    sessionId: `session-${suffix}`,
  });
  const setHost = (suffix: string, host: "hosted" | "dead" | "unhosted") => journal.append({
    scope: runtimeScope("session", `child-${suffix}`),
    kind: "session-status",
    payload: { host, turn: "idle" },
  });

  spawn("stale-dead");
  setHost("stale-dead", "dead");
  spawn("recent-terminal");
  setHost("recent-terminal", "hosted");
  spawn("active-old");
  setHost("active-old", "hosted");
  now += RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS + 1;
  setHost("recent-terminal", "unhosted");

  const edgeIds = journal.snapshot().edges.map((edge) => edge.id);
  expect(edgeIds).toEqual(["edge-operation-active-old", "edge-operation-recent-terminal"]);
  const raw = new Database(filename, { readonly: true });
  expect(raw.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM entities WHERE kind = 'edge'",
  ).get()?.count).toBe(3);
  raw.close();
  journal.close();
});

test("snapshot retains an old edge when a recent terminal checkpoint was compacted", () => {
  const dir = sandbox("compacted-terminal-edge");
  const filename = path.join(dir, "events.sqlite");
  const day = 24 * 60 * 60 * 1_000;
  let now = 0;
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => now });
  journal.executeOperation({
    kind: "spawn",
    conversationId: "child-compacted-terminal",
    operationId: "operation-compacted-terminal",
    idempotencyKey: "spawn-compacted-terminal",
    engine: "codex",
    cwd: "repo",
    "prompt": "Run the fixture",
    parentConversationId: "parent",
    sessionId: "session-compacted-terminal",
  });

  now = 6 * day;
  journal.append({
    scope: runtimeScope("session", "child-compacted-terminal"),
    kind: "session-status",
    payload: { host: "dead", turn: "idle" },
  });
  journal.append({
    scope: runtimeScope("session", "unrelated-session"),
    kind: "session-status",
    payload: { host: "hosted", turn: "idle" },
  });
  journal.compact(1);
  now = 8 * day;

  const raw = new Database(filename, { readonly: true });
  expect(raw.query<{ count: number }, []>(`
    SELECT COUNT(*) AS count
    FROM entities AS session
    JOIN events AS event ON event.seq = session.checkpoint_seq
    WHERE session.kind = 'session' AND session.id = 'child-compacted-terminal'
  `).get()?.count).toBe(0);
  expect(raw.query<{ count: number }, []>(`
    SELECT COUNT(*) AS count FROM entities WHERE kind = 'edge'
  `).get()?.count).toBe(1);
  raw.close();

  expect(journal.snapshot().edges.map((edge) => edge.id))
    .toEqual(["edge-operation-compacted-terminal"]);
  journal.close();
});

test("journal backfills entity update times when reopening a legacy schema", () => {
  const dir = sandbox("legacy-entity-update-time");
  const filename = path.join(dir, "events.sqlite");
  const initial = new RuntimeJournal(filename, { now: () => 123 });
  initial.append({
    scope: runtimeScope("session", "legacy-session"),
    kind: "session-status",
    payload: { host: "dead", turn: "idle" },
  });
  initial.close();

  const legacy = new Database(filename);
  legacy.exec(`
    ALTER TABLE entities RENAME TO entities_with_update_time;
    CREATE TABLE entities (
      kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
      state_json TEXT NOT NULL, checkpoint_seq INTEGER NOT NULL,
      PRIMARY KEY(kind, id)
    );
    INSERT INTO entities(kind, id, revision, state_json, checkpoint_seq)
    SELECT kind, id, revision, state_json, checkpoint_seq FROM entities_with_update_time;
    DROP TABLE entities_with_update_time;
  `);
  legacy.close();

  const reopened = new RuntimeJournal(filename, { now: () => 999 });
  const migrated = new Database(filename, { readonly: true });
  expect(migrated.query<{ updated_at: number }, [string, string]>(`
    SELECT updated_at FROM entities WHERE kind = ? AND id = ?
  `).get("session", "legacy-session")?.updated_at).toBe(123);
  migrated.close();
  reopened.close();
});

test("issue 51 keeps tool work running until authoritative turn completion", () => {
  const dir = sandbox("terminal-axes");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "session-status",
    payload: { hostKind: "codex-app-server", host: "hosted", turn: "running", activeTurnId: "turn-one" },
  });
  journal.append({ scope: runtimeScope("session", "conv-one"), kind: "item.completed", payload: { itemType: "agentMessage" } });
  journal.append({ scope: runtimeScope("session", "conv-one"), kind: "item.completed", payload: { itemType: "commandExecution" } });
  expect(journal.snapshot().sessions[0]?.turn).toBe("running");
  journal.append({ scope: runtimeScope("session", "conv-one"), kind: "host.disconnected", payload: {} });
  expect(journal.snapshot().sessions[0]).toMatchObject({ host: "recovering", turn: "unknown", provenance: "replayed" });
  journal.append({ scope: runtimeScope("session", "conv-one"), kind: "turn.completed", payload: { turnId: "turn-one" } });
  expect(journal.snapshot().sessions[0]?.turn).toBe("idle");
  journal.close();
});

test("send operations converge by idempotency key and persist one receipt and effect", () => {
  const dir = sandbox("operation-dedupe");
  // Legacy (non-structured) receipt shape: opt out explicitly now that
  // structured hosting is the default.
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: false, maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "session-status",
    payload: {
      conversationId: "conv-one",
      sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: "turn-one",
    },
  });
  const command = {
    kind: "send" as const,
    operationId: "op-send-one",
    idempotencyKey: "send-key-one",
    conversationId: "conv-one",
    text: "keep going",
    policy: "steer-if-active" as const,
  };

  const first = journal.executeOperation(command);
  const duplicate = journal.executeOperation(command);

  expect(first.replayed).toBe(false);
  expect(duplicate).toEqual({ ...first, replayed: true });
  expect(first.receipt).toMatchObject({
    operationId: "op-send-one",
    idempotencyKey: "send-key-one",
    conversationId: "conv-one",
    kind: "send",
    status: "pending",
    turnId: "turn-one",
    revision: 1,
  });
  expect(journal.effectBatch()).toHaveLength(1);
  expect(journal.snapshot().recentOperations).toHaveLength(1);
  expect(journal.snapshot().sessions[0]?.recentReceipts).toHaveLength(1);
  expect(() => journal.executeOperation({ ...command, text: "different" })).toThrow("idempotency key already belongs to another request");
  expect(() => journal.executeOperation({ ...command, idempotencyKey: "send-key-two" })).toThrow("operationId already belongs to another request");
  /* #1117: authorship is server-derived metadata — caller attribution can
     lawfully differ between a call and its replay — so a changed origin must
     replay, never conflict. */
  expect(journal.executeOperation({ ...command, origin: { kind: "agent" as const, role: "reviewer" } }))
    .toEqual({ ...first, replayed: true });
  journal.close();
});

test("send receipt echoes the per-turn runtime settings snapshot (issue #499)", () => {
  const dir = sandbox("operation-runtime-echo");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true, maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-rt"),
    kind: "session-status",
    payload: {
      conversationId: "conv-rt",
      sessionKey: { engine: "codex", sessionId: "thread-rt" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: null,
    },
  });
  const runtime = { model: "gpt-5.6-sol", effort: "xhigh", fast: true };
  const command = {
    kind: "send" as const,
    operationId: "op-send-rt",
    idempotencyKey: "send-key-rt",
    conversationId: "conv-rt",
    text: "carry my selection",
    policy: "queue" as const,
    runtime,
  };

  const first = journal.executeOperation(command);
  const replay = journal.executeOperation(command);

  /* The receipt is the audit record the composer and the acceptance flow read:
     it must carry exactly the settings the send was admitted with, and a
     replayed key must return the identical echo. */
  expect(first.receipt.runtime).toEqual(runtime);
  expect(replay.receipt.runtime).toEqual(runtime);
  /* The durable effect delivers the same snapshot to the provider host. */
  const effects = journal.effectBatch();
  expect(effects).toHaveLength(1);
  expect((effects[0]!.payload as { runtime?: unknown }).runtime).toEqual(runtime);
  /* A send without a selection stays byte-identical to today's format. */
  const bare = journal.executeOperation({
    kind: "send",
    operationId: "op-send-bare",
    idempotencyKey: "send-key-bare",
    conversationId: "conv-rt",
    text: "no selection",
    policy: "queue",
  });
  expect("runtime" in bare.receipt).toBe(false);
  journal.close();
});

test("reconfigure admission durably replaces the session pending switch", () => {
  const dir = sandbox("reconfigure-last-write-wins");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-reconfigure"),
    kind: "session-status",
    payload: {
      conversationId: "conv-reconfigure",
      sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      provenance: "structured",
      accountId: "default",
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: "turn-one",
    },
  });

  const first = journal.executeOperation({
    kind: "reconfigure",
    operationId: "reconfigure-one",
    idempotencyKey: "reconfigure-one",
    conversationId: "conv-reconfigure",
    model: "gpt-5.6-sol",
    effort: "high",
    fast: false,
  });
  const second = journal.executeOperation({
    kind: "reconfigure",
    operationId: "reconfigure-two",
    idempotencyKey: "reconfigure-two",
    conversationId: "conv-reconfigure",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
    accountId: "work",
  });

  expect(first.receipt.status).toBe("queued");
  expect(second.receipt.status).toBe("queued");
  expect(journal.snapshot().sessions[0]?.pendingReconfigure).toEqual({
    operationId: "reconfigure-two",
    model: "gpt-5.6-terra",
    effort: "xhigh",
    fast: true,
    accountId: "work",
  });
  expect(journal.effectBatch(100, ["runtime.reconfigure"])).toHaveLength(2);
  expect(journal.transitionOperation(first.operationId, "failed", { reason: "superseded" }).receipt.status).toBe("failed");
  expect(journal.snapshot().sessions[0]?.pendingReconfigure?.operationId).toBe(second.operationId);
  expect(journal.transitionOperation(second.operationId, "applying").receipt.status).toBe("applying");
  expect(journal.effectBatch(100, ["runtime.reconfigure"])).toHaveLength(1);
  expect(journal.transitionOperation(second.operationId, "applied").receipt.status).toBe("applied");
  expect(journal.snapshot().sessions[0]?.pendingReconfigure).toBeNull();
  expect(journal.effectBatch(100, ["runtime.reconfigure"])).toHaveLength(0);
  journal.close();
});

test("image refs remain ordered and participate in journal idempotency", () => {
  const dir = sandbox("operation-images");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-images"),
    kind: "session-status",
    payload: {
      conversationId: "conv-images",
      sessionKey: { engine: "claude", sessionId: "session-images" },
      hostKind: "claude-broker",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: false, structuredAttention: true },
    },
  });
  const images: StructuredImageRef[] = [
    { sha256: "a".repeat(64), mime: "image/png", bytes: 67 },
    { sha256: "b".repeat(64), mime: "image/webp", bytes: 80 },
  ];
  const command = {
    kind: "send" as const,
    operationId: "op-images",
    idempotencyKey: "key-images",
    conversationId: "conv-images",
    text: "",
    images,
    contentDigest: structuredContentDigest({ text: "", images }),
    policy: "queue" as const,
  };

  const first = journal.executeOperation(command);
  expect(first.receipt).toMatchObject({ status: "queued", text: "", imageCount: 2 });
  expect(journal.effectBatch()[0]?.payload).toMatchObject({
    operationId: "op-images",
    text: "",
    images,
    contentDigest: command.contentDigest,
  });
  expect(Buffer.byteLength(JSON.stringify(journal.effectBatch()[0]))).toBeLessThan(16 * 1024);
  expect(() => journal.executeOperation({
    ...command,
    images: [{ ...images[0]!, sha256: "c".repeat(64) }, images[1]!],
    contentDigest: structuredContentDigest({
      text: "",
      images: [{ ...images[0]!, sha256: "c".repeat(64) }, images[1]!],
    }),
  })).toThrow("idempotency key already belongs to another request");
  journal.close();
});

test("runtime restart migrates a legacy operation with no conversation identity", () => {
  const dir = sandbox("operation-idempotency-missing-conversation");
  const filename = path.join(dir, "events.sqlite");
  const initial = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  const original = initial.executeOperation({
    kind: "send",
    operationId: "op-missing-conversation",
    idempotencyKey: "composer-message-without-conversation",
    conversationId: "conversation-removed-from-legacy-json",
    text: "survive the legacy migration",
    policy: "queue",
  });
  initial.close();

  const legacy = new Database(filename);
  legacy.exec(`
    BEGIN IMMEDIATE;
    ALTER TABLE operations RENAME TO operations_scoped_idempotency;
    CREATE TABLE operations (
      operation_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL, request_json TEXT NOT NULL,
      receipt_json TEXT NOT NULL, event_seq INTEGER NOT NULL
    );
    INSERT INTO operations(operation_id, idempotency_key, request_hash, request_json, receipt_json, event_seq)
    SELECT operation_id, idempotency_key, request_hash,
      json_remove(request_json, '$.conversationId'),
      json_remove(receipt_json, '$.conversationId'),
      event_seq
    FROM operations_scoped_idempotency;
    DROP TABLE operations_scoped_idempotency;
    COMMIT;
  `);
  legacy.close();

  const migrated = new RuntimeJournal(filename, { maxEvents: 100, now: () => 101 });
  expect(migrated.operationResult(original.operationId)?.receipt.operationId).toBe(original.operationId);
  migrated.close();
  const migratedDb = new Database(filename, { readonly: true });
  expect(migratedDb.query<{ conversation_id: string }, []>(
    "SELECT conversation_id FROM operations WHERE operation_id = 'op-missing-conversation'",
  ).get()?.conversation_id).toBe("");
  migratedDb.close();

  const reopened = new RuntimeJournal(filename, { maxEvents: 100, now: () => 102 });
  expect(reopened.operationResult(original.operationId)?.receipt.operationId).toBe(original.operationId);
  reopened.close();
});

test("runtime restart completes an interrupted operation table rename idempotently", () => {
  const dir = sandbox("operation-idempotency-interrupted-rename");
  const filename = path.join(dir, "events.sqlite");
  const command = {
    kind: "send" as const,
    operationId: "op-before-interrupted-rename",
    idempotencyKey: "composer-message-before-interrupted-rename",
    conversationId: "conversation-before-interrupted-rename",
    text: "survive the interrupted table rename",
    policy: "queue" as const,
  };
  const initial = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  const original = initial.executeOperation(command);
  initial.close();

  const interrupted = new Database(filename);
  interrupted.exec("ALTER TABLE operations RENAME TO operations_global_idempotency");
  interrupted.close();

  const recovered = new RuntimeJournal(filename, { maxEvents: 100, now: () => 101 });
  expect(recovered.executeOperation(command)).toEqual({ ...original, replayed: true });
  recovered.close();
  const recoveredDb = new Database(filename, { readonly: true });
  expect(recoveredDb.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM operations WHERE operation_id = 'op-before-interrupted-rename'",
  ).get()?.count).toBe(1);
  expect(recoveredDb.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'operations_global_idempotency'",
  ).get()?.count).toBe(0);
  recoveredDb.close();

  const reopened = new RuntimeJournal(filename, { maxEvents: 100, now: () => 102 });
  expect(reopened.executeOperation(command)).toEqual({ ...original, replayed: true });
  reopened.close();
});

test("structured send receipts advance through the durable delivery lifecycle", () => {
  const dir = sandbox("structured-delivery-lifecycle");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), {
    maxEvents: 100,
    now: () => 100,
    structuredHosts: true,
  });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "session-status",
    payload: {
      conversationId: "conv-one",
      sessionKey: { engine: "codex", sessionId: "thread-one" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      artifactPath: "/sessions/one.jsonl",
      capabilities: { steer: true, structuredAttention: true },
    },
  });

  const queued = journal.executeOperation({
    kind: "send",
    operationId: "op-lifecycle",
    idempotencyKey: "key-lifecycle",
    conversationId: "conv-one",
    text: "hello",
    policy: "queue",
  });
  expect(queued.receipt.status).toBe("queued");
  expect(journal.effectBatch()).toHaveLength(1);

  const delivering = journal.transitionOperation("op-lifecycle", "delivering");
  expect(delivering.receipt.status).toBe("delivering");
  expect(journal.effectBatch()).toHaveLength(1);

  const retryQueued = journal.transitionOperation("op-lifecycle", "queued", { reason: "dead-host" });
  expect(retryQueued.receipt).toMatchObject({ status: "queued", reason: "dead-host", revision: 3 });
  const retryDelivering = journal.transitionOperation("op-lifecycle", "delivering");
  expect(retryDelivering.receipt).toMatchObject({ status: "delivering", reason: null, revision: 4 });

  const delivered = journal.transitionOperation("op-lifecycle", "delivered", { turnId: "turn-one" });
  expect(delivered.receipt).toMatchObject({ status: "delivered", turnId: "turn-one", revision: 5 });
  expect(journal.effectBatch()).toEqual([]);
  expect(journal.snapshot().sessions[0]?.recentReceipts[0]).toMatchObject({ status: "delivered" });
  journal.close();
});

test("effectBatch omits an uncertain operation even when its outbox row remains pending", () => {
  const dir = sandbox("terminal-effect-filter");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-terminal"),
    kind: "session-status",
    payload: {
      conversationId: "conv-terminal",
      sessionKey: { engine: "codex", sessionId: "thread-terminal" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "op-terminal",
    idempotencyKey: "key-terminal",
    conversationId: "conv-terminal",
    text: "settle once",
    policy: "queue",
  });
  const payload = journal.effectBatch()[0]!.payload;
  journal.transitionOperation("op-terminal", "uncertain", { reason: "delivery outcome is unverified" });
  journal.close();

  const database = new Database(filename);
  database.query("UPDATE outbox SET state = 'pending', payload_json = ? WHERE id = ?")
    .run(JSON.stringify(payload), "effect:op-terminal");
  database.close();

  const reopened = new RuntimeJournal(filename, { structuredHosts: true });
  expect(reopened.effectBatch()).toEqual([]);
  reopened.close();
});

test("a terminal structured send retries from its full journaled request", () => {
  const dir = sandbox("structured-delivery-retry");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-retry"),
    kind: "session-status",
    payload: {
      conversationId: "conv-retry",
      sessionKey: { engine: "codex", sessionId: "thread-retry" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const text = "retry the complete payload ".repeat(20);
  journal.executeOperation({
    kind: "send",
    operationId: "op-retry-failed",
    idempotencyKey: "key-retry-failed",
    conversationId: "conv-retry",
    text,
    policy: "queue",
  });
  journal.transitionOperation("op-retry-failed", "delivering");
  journal.transitionOperation("op-retry-failed", "failed", { reason: "engine write failed" });
  expect(journal.effectBatch()).toEqual([]);

  const retried = journal.retryOperation("op-retry-failed");

  expect(retried.receipt).toMatchObject({ status: "queued", reason: null, revision: 4 });
  expect(journal.effectBatch()).toEqual([
    expect.objectContaining({
      id: "effect:op-retry-failed",
      kind: "runtime.send",
      payload: expect.objectContaining({ operationId: "op-retry-failed", text }),
    }),
  ]);
  journal.close();
});

test("an explicit uncertain retry re-arms the same durable operation once (#1226)", () => {
  const dir = sandbox("structured-delivery-uncertain-retry");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-uncertain-retry"),
    kind: "session-status",
    payload: {
      conversationId: "conv-uncertain-retry",
      sessionKey: { engine: "codex", sessionId: "thread-uncertain-retry" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "op-uncertain-retry",
    idempotencyKey: "key-uncertain-retry",
    conversationId: "conv-uncertain-retry",
    text: "deliver under one identity",
    policy: "queue",
  });
  journal.transitionOperation("op-uncertain-retry", "delivering");
  journal.transitionOperation("op-uncertain-retry", "uncertain", { reason: "confirmation timed out" });

  const retried = journal.retryOperation("op-uncertain-retry");
  const replayed = journal.retryOperation("op-uncertain-retry");
  expect(retried).toMatchObject({
    operationId: "op-uncertain-retry",
    replayed: false,
    receipt: { operationId: "op-uncertain-retry", idempotencyKey: "key-uncertain-retry", status: "queued" },
  });
  expect(replayed).toMatchObject({ operationId: "op-uncertain-retry", replayed: true });
  expect(journal.effectBatch()).toEqual([
    expect.objectContaining({
      id: "effect:op-uncertain-retry",
      payload: expect.objectContaining({ operationId: "op-uncertain-retry", idempotencyKey: "key-uncertain-retry" }),
    }),
  ]);
  journal.close();
});

test("a discard fence cannot overwrite a hand-over that began after its read (#1226)", () => {
  const dir = sandbox("structured-delivery-discard-fence");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-discard-fence"),
    kind: "session-status",
    payload: {
      conversationId: "conv-discard-fence",
      sessionKey: { engine: "codex", sessionId: "thread-discard-fence" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "op-discard-fence",
    idempotencyKey: "key-discard-fence",
    conversationId: "conv-discard-fence",
    text: "do not retire a live hand-over",
    policy: "queue",
  });
  journal.transitionOperation("op-discard-fence", "delivering");

  expect(() => journal.transitionOperation(
    "op-discard-fence",
    "failed",
    { reason: "delivery-discarded" },
    { fromStatuses: ["pending", "queued"] },
  )).toThrow("runtime operation moved before its transition");
  expect(journal.operationResult("op-discard-fence")?.receipt.status).toBe("delivering");
  expect(journal.effectBatch()).toHaveLength(1);
  journal.close();
});

test("a discarded send cannot be re-armed under either retry mode (#1226)", () => {
  const dir = sandbox("structured-delivery-discard-absorbing");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-discard-absorbing"),
    kind: "session-status",
    payload: {
      conversationId: "conv-discard-absorbing",
      sessionKey: { engine: "codex", sessionId: "thread-discard-absorbing" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "op-discard-absorbing",
    idempotencyKey: "key-discard-absorbing",
    conversationId: "conv-discard-absorbing",
    text: "discard permanently",
    policy: "queue",
  });
  journal.transitionOperation(
    "op-discard-absorbing",
    "failed",
    { reason: "delivery-discarded" },
    { fromStatuses: ["pending", "queued"] },
  );

  expect(() => journal.retryOperation("op-discard-absorbing"))
    .toThrow("discarded runtime operations cannot retry");
  expect(() => journal.retryOperation("op-discard-absorbing", "fresh-after-discard"))
    .toThrow("discarded runtime operations cannot retry");
  expect(journal.effectBatch()).toEqual([]);
  journal.close();
});

test("the delivery action winner survives a journal restart and fences low-level opposite actions (#1366 #1226)", () => {
  const dir = sandbox("delivery-action-winner-restart");
  const filename = path.join(dir, "events.sqlite");
  const conversationId = ["conv", "delivery", "action", "restart"].join("-");
  const discardOperationId = ["operation", "durable", "discard-winner"].join("-");
  const retryOperationId = ["operation", "durable", "retry-winner"].join("-");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", conversationId),
    kind: "session-status",
    payload: {
      conversationId,
      sessionKey: { engine: "codex", sessionId: "delivery-action-restart" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  for (const [operationId, idempotencyKey] of [
    [discardOperationId, ["message", "durable", "discard-winner"].join("-")],
    [retryOperationId, ["message", "durable", "retry-winner"].join("-")],
  ] as const) {
    journal.executeOperation({
      kind: "send",
      operationId,
      idempotencyKey,
      conversationId,
      text: `settle ${operationId} once`,
      policy: "queue",
    });
    journal.transitionOperation(operationId, "delivering");
    journal.transitionOperation(operationId, "uncertain", { reason: "confirmation timed out" });
  }
  expect(journal.claimDeliveryAction(discardOperationId, "discard")).toMatchObject({
    winner: "discard",
    replayed: false,
  });
  expect(journal.claimDeliveryAction(retryOperationId, "retry")).toMatchObject({
    winner: "retry",
    replayed: false,
  });
  journal.close();

  const reopened = new RuntimeJournal(filename, { structuredHosts: true });
  expect(reopened.claimDeliveryAction(discardOperationId, "retry")).toMatchObject({
    winner: "discard",
    replayed: true,
  });
  expect(reopened.claimDeliveryAction(retryOperationId, "discard")).toMatchObject({
    winner: "retry",
    replayed: true,
  });
  expect(() => reopened.retryOperation(discardOperationId)).toThrow(/discard.*won/i);
  expect(() => reopened.transitionOperation(
    retryOperationId,
    "failed",
    { reason: "delivery-discarded" },
    { fromStatuses: ["uncertain"] },
  )).toThrow(/retry.*won/i);
  reopened.close();
});

test("terminal delivery retry on a replacement host mints one fresh operation", () => {
  const dir = sandbox("fresh-terminal-retry");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const projectHost = (sessionId: string, host: "hosted" | "dead") => journal.append({
    scope: runtimeScope("session", "conv-fresh-retry"),
    kind: "session-status",
    payload: {
      conversationId: "conv-fresh-retry",
      sessionKey: { engine: "codex", sessionId },
      hostKind: "codex-app-server",
      host,
      turn: host === "hosted" ? "idle" : "unknown",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  projectHost("thread-before", "hosted");
  const text = "preserve the complete message across replacement";
  journal.executeOperation({
    kind: "send",
    operationId: "op-before-replacement",
    idempotencyKey: "key-before-replacement",
    conversationId: "conv-fresh-retry",
    text,
    policy: "queue",
  });
  journal.transitionOperation("op-before-replacement", "delivering");
  journal.transitionOperation("op-before-replacement", "failed", { reason: "dead-host" });
  projectHost("thread-before", "dead");
  projectHost("thread-after", "hosted");

  const retried = journal.retryOperation("op-before-replacement", "key-after-replacement");
  const replayed = journal.retryOperation("op-before-replacement", "key-after-replacement");
  const replayedAfterAnotherClick = journal.retryOperation("op-before-replacement", "key-after-reload");

  expect(retried.operationId).not.toBe("op-before-replacement");
  /* The Viewer writes the attempt's row and record under this id before it
     asks for the retry (docs/design/delivery-progress-and-drain.md, A2). */
  expect(retried.operationId).toBe(terminalRetryOperationId("op-before-replacement"));
  expect(retried.receipt).toMatchObject({
    idempotencyKey: "key-after-replacement",
    status: "queued",
    retryOfOperationId: "op-before-replacement",
  });
  expect(replayed).toMatchObject({
    operationId: retried.operationId,
    replayed: true,
  });
  expect(replayedAfterAnotherClick).toMatchObject({
    operationId: retried.operationId,
    replayed: true,
    receipt: { idempotencyKey: "key-after-replacement" },
  });
  expect(journal.operationResult("op-before-replacement")?.receipt).toMatchObject({
    idempotencyKey: "key-before-replacement",
    status: "failed",
  });
  expect(journal.effectBatch()).toEqual([
    expect.objectContaining({
      id: `effect:${retried.operationId}`,
      kind: "runtime.send",
      payload: expect.objectContaining({
        operationId: retried.operationId,
        idempotencyKey: "key-after-replacement",
        text,
      }),
    }),
  ]);
  journal.transitionOperation(retried.operationId, "delivering");
  const delivered = journal.transitionOperation(retried.operationId, "delivered", { turnId: "turn-after" });
  expect(delivered.receipt).toMatchObject({
    status: "delivered",
    retryOfOperationId: "op-before-replacement",
  });
  journal.close();

  const reopened = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  expect(reopened.operationResult(retried.operationId)?.receipt).toMatchObject({
    status: "delivered",
    retryOfOperationId: "op-before-replacement",
  });
  expect(reopened.operationResult("op-before-replacement")?.receipt.status).toBe("failed");
  reopened.close();
});

test("terminal retry admits no replacement when recovered host ownership is lost", () => {
  const dir = sandbox("terminal-retry-host-loss");
  const journal = new RuntimeJournal(path.join(dir, "runtime.sqlite"), { structuredHosts: true });
  const projectHost = (host: "hosted" | "dead") => journal.append({
    scope: runtimeScope("session", "conv-retry-host-loss"),
    kind: "session-status",
    payload: {
      conversationId: "conv-retry-host-loss",
      sessionKey: { engine: "codex", sessionId: `thread-${host}` },
      hostKind: "codex-app-server",
      host,
      turn: host === "hosted" ? "idle" : "unknown",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  projectHost("hosted");
  const original = journal.executeOperation({
    kind: "send",
    operationId: "op-retry-host-loss-original",
    idempotencyKey: "key-retry-host-loss-original",
    conversationId: "conv-retry-host-loss",
    text: "deliver after stable recovery",
    policy: "queue",
  });
  journal.transitionOperation(original.operationId, "delivering");
  journal.transitionOperation(original.operationId, "failed", { reason: "dead-host" });
  projectHost("dead");

  expect(() => journal.retryOperation(
    original.operationId,
    "key-retry-host-loss-replacement",
    { requireHostedConversationId: "conv-retry-host-loss" },
  )).toThrow("structured recovery ownership changed before retry admission");
  expect(journal.snapshot().recentOperations).toEqual([
    expect.objectContaining({ operationId: original.operationId, status: "failed" }),
  ]);
  expect(journal.effectBatch()).toEqual([]);

  projectHost("hosted");
  const replacement = journal.retryOperation(
    original.operationId,
    "key-retry-host-loss-replacement",
    { requireHostedConversationId: "conv-retry-host-loss" },
  );
  expect(replacement.receipt).toMatchObject({
    status: "queued",
    retryOfOperationId: original.operationId,
  });
  expect(journal.effectBatch()).toEqual([
    expect.objectContaining({
      id: `effect:${replacement.operationId}`,
      payload: expect.objectContaining({ text: "deliver after stable recovery" }),
    }),
  ]);
  journal.close();
});

test("a rejected dead-host retry replays after its replacement starts delivery", () => {
  const dir = sandbox("rejected-retry-in-flight-replay");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const projectHost = (host: "hosted" | "dead") => journal.append({
    scope: runtimeScope("session", "conv-rejected-replay"),
    kind: "session-status",
    payload: {
      conversationId: "conv-rejected-replay",
      sessionKey: { engine: "claude", sessionId: "thread-rejected-replay" },
      hostKind: "claude-broker",
      host,
      turn: host === "hosted" ? "idle" : "unknown",
      provenance: "structured",
      capabilities: { steer: false, structuredAttention: true },
    },
  });
  projectHost("dead");
  const original = journal.executeOperation({
    kind: "send",
    operationId: "op-rejected-replay-original",
    idempotencyKey: "key-rejected-replay-original",
    conversationId: "conv-rejected-replay",
    text: "deliver once after recovery",
    policy: "queue",
  });
  expect(original.receipt).toMatchObject({ status: "rejected", reason: "dead-host" });
  projectHost("hosted");

  const replacement = journal.retryOperation(
    original.operationId,
    "key-rejected-replay-replacement",
  );
  journal.transitionOperation(replacement.operationId, "delivering", { turnId: null });
  const replayed = journal.retryOperation(
    original.operationId,
    "key-rejected-replay-network-retry",
  );

  expect(replayed).toMatchObject({
    operationId: replacement.operationId,
    replayed: true,
    receipt: { status: "delivering", retryOfOperationId: original.operationId },
  });
  expect(journal.effectBatch()).toHaveLength(1);
  journal.close();
});

test("a terminal steer retry creates one deterministic replacement effect", () => {
  const dir = sandbox("terminal-steer-retry");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-steer-retry"),
    kind: "session-status",
    payload: {
      conversationId: "conv-steer-retry",
      sessionKey: { engine: "codex", sessionId: "thread-steer-retry" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-steer-retry",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const original = journal.executeOperation({
    kind: "steer",
    operationId: "op-steer-retry-original",
    idempotencyKey: "key-steer-retry-original",
    conversationId: "conv-steer-retry",
    text: "amend the active turn once",
    turnId: "turn-steer-retry",
  });
  journal.transitionOperation(original.operationId, "delivering", { turnId: "turn-steer-retry" });
  journal.transitionOperation(original.operationId, "failed", { reason: "dead-host" });

  const replacement = journal.retryOperation(original.operationId, "key-steer-retry-replacement");
  const replayed = journal.retryOperation(original.operationId, "key-steer-retry-network-replay");

  expect(replacement.receipt).toMatchObject({
    kind: "steer",
    status: "pending",
    turnId: "turn-steer-retry",
    retryOfOperationId: original.operationId,
  });
  expect(replayed).toMatchObject({ operationId: replacement.operationId, replayed: true });
  expect(journal.effectBatch()).toEqual([
    expect.objectContaining({
      id: `effect:${replacement.operationId}`,
      kind: "runtime.steer",
      payload: expect.objectContaining({
        operationId: replacement.operationId,
        text: "amend the active turn once",
        turnId: "turn-steer-retry",
      }),
    }),
  ]);
  journal.close();
});

test("a failed replacement retries from the current attempt and keeps one pending effect", () => {
  const dir = sandbox("replacement-retry-chain");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-retry-chain"),
    kind: "session-status",
    payload: {
      conversationId: "conv-retry-chain",
      sessionKey: { engine: "codex", sessionId: "thread-chain" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "op-chain-original",
    idempotencyKey: "key-chain-original",
    conversationId: "conv-retry-chain",
    text: "deliver once across generations",
    policy: "queue",
  });
  journal.transitionOperation("op-chain-original", "delivering");
  journal.transitionOperation("op-chain-original", "failed", { reason: "dead-host" });
  const replacement = journal.retryOperation("op-chain-original", "key-chain-replacement");
  journal.transitionOperation(replacement.operationId, "delivering");
  journal.transitionOperation(replacement.operationId, "failed", { reason: "dead-host" });

  const current = journal.retryOperation(replacement.operationId, "key-chain-current");
  const repeated = journal.retryOperation(replacement.operationId, "key-chain-another-click");

  expect(current.receipt).toMatchObject({
    status: "queued",
    retryOfOperationId: replacement.operationId,
  });
  expect(repeated).toMatchObject({ operationId: current.operationId, replayed: true });
  expect(journal.effectBatch()).toEqual([
    expect.objectContaining({
      id: `effect:${current.operationId}`,
      payload: expect.objectContaining({ text: "deliver once across generations" }),
    }),
  ]);
  journal.close();
});

test("retry chains expose only the current leaf while retaining every durable attempt", () => {
  const dir = sandbox("visible-retry-leaf");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-visible-retry"),
    kind: "session-status",
    payload: {
      conversationId: "conv-visible-retry",
      sessionKey: { engine: "codex", sessionId: "thread-visible-retry" },
      hostKind: "codex-app-server", host: "hosted", turn: "idle", provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const original = journal.executeOperation({ kind: "send", operationId: "op-visible-original", idempotencyKey: "visible-original", conversationId: "conv-visible-retry", text: "one", policy: "queue" });
  journal.transitionOperation(original.operationId, "failed", { reason: "dead-host" });
  const replacement = journal.retryOperation(original.operationId, "visible-replacement");
  journal.transitionOperation(replacement.operationId, "failed", { reason: "dead-host" });
  const leaf = journal.retryOperation(replacement.operationId, "visible-leaf");
  journal.transitionOperation(leaf.operationId, "delivered");

  expect(journal.snapshot().sessions[0]?.recentReceipts).toEqual([
    expect.objectContaining({ operationId: original.operationId, status: "delivered" }),
  ]);
  expect(journal.operationResult(original.operationId)?.receipt.status).toBe("failed");
  expect(journal.operationResult(replacement.operationId)?.receipt.status).toBe("failed");
  expect(journal.currentRetryResult(original.operationId)).toMatchObject({
    operationId: leaf.operationId,
    receipt: { status: "delivered", retryOfOperationId: replacement.operationId },
    replayed: true,
  });
  expect(journal.replay(0).events.filter((event) => event.kind === "receipt").length).toBeGreaterThanOrEqual(6);
  journal.close();
});

test("production reducers expose one current retry leaf across immediate, SSE, and snapshot projections", () => {
  const dir = sandbox("retry-projection-contract");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-retry-projection"),
    kind: "session-status",
    payload: {
      conversationId: "conv-retry-projection",
      sessionKey: { engine: "codex", sessionId: "thread-retry-projection" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const original = journal.executeOperation({
    kind: "send",
    operationId: "op-retry-projection-original",
    idempotencyKey: "key-retry-projection-original",
    conversationId: "conv-retry-projection",
    text: "show one retry leaf",
    policy: "queue",
  });
  journal.transitionOperation(original.operationId, "delivering");
  journal.transitionOperation(original.operationId, "failed", { reason: "dead-host" });
  const beforeRetry = journal.snapshot();
  const replacement = journal.retryOperation(original.operationId, "key-retry-projection-replacement");

  const immediate = mergeRuntimeReceipts(
    beforeRetry.sessions[0]?.recentReceipts ?? [],
    [runtimePresentationReceipt(replacement.receipt)],
  );
  expect(immediate).toEqual([
    expect.objectContaining({ status: "queued", retryOfOperationId: original.operationId }),
  ]);

  let streamed = installSnapshot(beforeRetry);
  for (const event of journal.replay(beforeRetry.snapshotSeq).events) {
    const applied = applyEvent(streamed, event);
    expect(applied.outcome).toBe("applied");
    if (applied.outcome === "applied") streamed = applied.store;
  }
  expect(streamed.sessions["conv-retry-projection"]?.recentReceipts).toEqual([
    expect.objectContaining({ status: "queued", retryOfOperationId: original.operationId }),
  ]);

  journal.transitionOperation(replacement.operationId, "delivering");
  journal.transitionOperation(replacement.operationId, "failed", { reason: "dead-host" });
  const beforeRequeue = journal.snapshot();
  journal.retryOperation(replacement.operationId);
  let requeued = installSnapshot(beforeRequeue);
  for (const event of journal.replay(beforeRequeue.snapshotSeq).events) {
    const applied = applyEvent(requeued, event);
    expect(applied.outcome).toBe("applied");
    if (applied.outcome === "applied") requeued = applied.store;
  }
  expect(requeued.sessions["conv-retry-projection"]?.recentReceipts).toEqual([
    expect.objectContaining({ status: "queued", retryOfOperationId: original.operationId }),
  ]);
  journal.transitionOperation(replacement.operationId, "delivering");
  journal.transitionOperation(replacement.operationId, "failed", { reason: "dead-host" });
  const leaf = journal.retryOperation(replacement.operationId, "key-retry-projection-leaf");
  expect(journal.currentRetryResult(original.operationId)?.operationId).toBe(leaf.operationId);
  journal.transitionOperation(leaf.operationId, "delivering");
  journal.transitionOperation(leaf.operationId, "delivered");
  const reloaded = installSnapshot(journal.snapshot());
  expect(reloaded.sessions["conv-retry-projection"]?.recentReceipts).toEqual([
    expect.objectContaining({ status: "delivered", retryOfOperationId: replacement.operationId }),
  ]);
  expect(reloaded.sessions["conv-retry-projection"]?.recentReceipts.filter((receipt) => receipt.status === "failed")).toEqual([]);
  expect(journal.operationResult(original.operationId)?.receipt.status).toBe("failed");
  expect(journal.operationResult(replacement.operationId)?.receipt.status).toBe("failed");
  journal.close();
});

test("filtered effect batches skip a full page of unrelated pending work", () => {
  const dir = sandbox("filtered-effect-batch");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  for (let index = 0; index < 100; index += 1) {
    journal.append({
      scope: runtimeScope("operation", `spawn-${index}`),
      kind: "receipt",
      payload: { operationId: `spawn-${index}` },
      effect: { id: `effect:spawn-${index}`, kind: "runtime.spawn", payload: { operationId: `spawn-${index}` } },
    });
  }
  journal.append({
    scope: runtimeScope("operation", "send-after-spawns"),
    kind: "receipt",
    payload: { operationId: "send-after-spawns" },
    effect: {
      id: "effect:send-after-spawns",
      kind: "runtime.send",
      payload: { operationId: "send-after-spawns", conversationId: "conv-one", text: "deliver me" },
    },
  });

  expect(journal.effectBatch()).toHaveLength(100);
  expect(journal.effectBatch(100, ["runtime.send", "runtime.steer"])).toEqual([
    expect.objectContaining({ id: "effect:send-after-spawns", kind: "runtime.send" }),
  ]);
  journal.close();
});

for (const policy of [undefined, "interrupt-active", "queue", "steer-if-active", "steer-or-queue"] as const) {
test(`a delivering transition preserves the turn-fence contract for ${policy ?? "plain send"}`, () => {
  const dir = sandbox("structured-delivery-fence");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conv-fence"),
    kind: "session-status",
    payload: {
      conversationId: "conv-fence",
      sessionKey: { engine: "codex", sessionId: "thread-fence" },
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-old",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "send",
    operationId: "op-fenced-send",
    idempotencyKey: "key-fenced-send",
    conversationId: "conv-fence",
    text: "amend",
    ...(policy ? { policy } : {}),
  });

  journal.transitionOperation("op-fenced-send", "delivering", { turnId: "turn-old" });

  const payload = journal.effectBatch()[0]!.payload;
  if (policy === "steer-or-queue") {
    expect(payload).not.toHaveProperty("turnId");
    expect(journal.operationResult("op-fenced-send")!.receipt.turnId).toBe("turn-old");
    journal.transitionOperation("op-fenced-send", "queued", { reason: "steer-refused" });
    journal.transitionOperation("op-fenced-send", "delivering", { turnId: "turn-next" });
    expect(journal.effectBatch()[0]!.payload).not.toHaveProperty("turnId");
    expect(journal.operationResult("op-fenced-send")!.receipt.turnId).toBe("turn-next");
  } else {
    expect(payload.turnId).toBe("turn-old");
    journal.transitionOperation("op-fenced-send", "failed", { reason: "engine write failed" });
    journal.retryOperation("op-fenced-send");
    expect(journal.effectBatch()[0]!.payload.turnId).toBe("turn-old");
  }
  journal.close();
});
}

test("an engine-host resolution keyed only by `id` still retires the attention (#765)", () => {
  /* Engine-host projections historically carried the attention id as `id`
     rather than `attentionId`; the reducer fell back to the session scope id,
     matched no entity, and the question stayed open in every snapshot. */
  const dir = sandbox("attention-id-fallback");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "attention",
    payload: {
      id: "attention-one",
      conversationId: "conv-one",
      kind: "question",
      state: "open",
      unowned: false,
      createdAt: "2026-07-10T00:00:00.000Z",
      request: { question: { prompt: "Proceed?" } },
      turnId: "turn-one",
    },
  });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "attention-resolved",
    payload: { id: "attention-one", conversationId: "conv-one", state: "cancelled", resolution: "turn-ended" },
  });
  expect(journal.snapshot().attentions[0]?.state).toBe("cancelled");
  expect(journal.snapshot().sessions[0]?.attentionIds).toEqual([]);
  journal.close();
});

test("answer and interrupt operations update projected attention and turn axes", () => {
  const dir = sandbox("answer-interrupt");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "session-status",
    payload: {
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-one",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "attention",
    payload: {
      id: "attention-one",
      conversationId: "conv-one",
      kind: "question",
      state: "open",
      unowned: false,
      createdAt: "2026-07-10T00:00:00.000Z",
      request: { question: { prompt: "Proceed?" } },
      turnId: "turn-one",
    },
  });
  journal.executeOperation({
    kind: "answer",
    conversationId: "conv-one",
    operationId: "op-answer-one",
    idempotencyKey: "answer-one",
    attentionId: "attention-one",
    resolution: { option: "yes" },
  });
  journal.executeOperation({
    kind: "interrupt",
    conversationId: "conv-one",
    operationId: "op-interrupt-one",
    idempotencyKey: "interrupt-one",
    turnId: "turn-one",
  });
  const snapshot = journal.snapshot();
  expect(snapshot.attentions[0]?.state).toBe("resolving");
  expect(snapshot.sessions[0]?.attentionIds).toEqual(["attention-one"]);
  expect(snapshot.sessions[0]?.turn).toBe("interrupt_requested");
  const database = new Database(filename);
  const persisted = database.query<{ request_json: string; payload_json: string }, []>("SELECT request_json, payload_json FROM operations JOIN outbox ON outbox.id = 'effect:' || operations.operation_id WHERE operations.operation_id = 'op-answer-one'").get();
  database.close();
  expect(persisted?.request_json).not.toContain('"option":"yes"');
  expect(persisted?.payload_json).not.toContain('"option":"yes"');
  expect(journal.effectBatch().find((effect) => effect.id === "effect:op-answer-one")?.payload.resolution).toEqual({ option: "yes" });
  const answered = journal.completeOperation("op-answer-one", "answered", { turnId: "turn-one" });
  const completedAgain = journal.completeOperation("op-answer-one", "answered", { turnId: "turn-one" });
  expect(completedAgain).toEqual({ ...answered, replayed: true });
  expect(journal.snapshot().attentions[0]?.state).toBe("resolved");
  expect(journal.snapshot().sessions[0]?.attentionIds).toEqual([]);
  const terminalAnswer = journal.executeOperation({
    kind: "answer",
    conversationId: "conv-one",
    operationId: "op-answer-two",
    idempotencyKey: "answer-two",
    attentionId: "attention-one",
    resolution: { option: "yes" },
  });
  expect(terminalAnswer.receipt.status).toBe("answered");
  expect(journal.effectBatch().some((effect) => effect.id === "effect:op-answer-two")).toBe(false);
  const completedDatabase = new Database(filename);
  const completedPayload = completedDatabase.query<{ payload_json: string }, [string]>("SELECT payload_json FROM outbox WHERE id = ?").get("effect:op-answer-one");
  completedDatabase.close();
  expect(completedPayload?.payload_json).toBe("{}");
  journal.close();
});

test("recovering sessions reject new actuation", () => {
  const dir = sandbox("recovering-actuation");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "conv-one"),
    kind: "session-status",
    payload: {
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-one",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.append({ scope: runtimeScope("session", "conv-one"), kind: "host.disconnected", payload: {} });
  const send = journal.executeOperation({
    kind: "send",
    conversationId: "conv-one",
    operationId: "op-send-recovering",
    idempotencyKey: "send-recovering",
    text: "continue",
  });
  const interrupt = journal.executeOperation({
    kind: "interrupt",
    conversationId: "conv-one",
    operationId: "op-interrupt-recovering",
    idempotencyKey: "interrupt-recovering",
    turnId: "turn-one",
  });
  expect(send.receipt).toMatchObject({ status: "rejected", reason: "no-claim" });
  expect(interrupt.receipt).toMatchObject({ status: "rejected", reason: "no-claim" });
  expect(journal.effectBatch()).toEqual([]);
  journal.close();
});

test("spawn acceptance creates the placeholder session and lineage edge atomically", () => {
  const dir = sandbox("spawn-lineage");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const command = {
    kind: "spawn" as const,
    conversationId: "child-one",
    operationId: "op-spawn-one",
    idempotencyKey: "spawn-one",
    engine: "codex" as const,
    cwd: "/repo",
    "prompt": "Implement the task",
    accountId: "account-one",
    parentConversationId: "parent-one",
    sessionId: "thread-child-one",
  };
  journal.executeOperation(command);
  journal.executeOperation(command);
  const snapshot = journal.snapshot();
  expect(snapshot.sessions).toHaveLength(1);
  expect(snapshot.sessions[0]).toMatchObject({
    conversationId: "child-one",
    sessionKey: { engine: "codex", sessionId: "thread-child-one" },
    hostKind: "codex-app-server",
    host: "registering",
    parentConversationId: "parent-one",
    accountId: "account-one",
  });
  expect(snapshot.edges).toEqual([{
    id: "edge-op-spawn-one",
    kind: "viewer_spawn",
    parentConversationId: "parent-one",
    childConversationId: "child-one",
    createdByOperationId: "op-spawn-one",
    revision: 1,
    createdAt: "1970-01-01T00:00:00.100Z",
  }]);
  expect(journal.effectBatch()).toHaveLength(1);
  journal.close();
});

test("successor spawn preserves one canonical lineage edge and rejects self lineage", () => {
  const dir = sandbox("successor-lineage");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const child = "child-one";
  const parent = "parent-one";
  for (const [operationId, parentConversationId] of [["op-spawn-one", parent], ["op-spawn-two", parent], ["op-spawn-self", child]] as const) {
    journal.executeOperation({
      kind: "spawn",
      conversationId: child,
      operationId,
      idempotencyKey: operationId,
      engine: "codex",
      cwd: "/repo",
      "prompt": "Resume the worker",
      accountId: "account-one",
      parentConversationId,
      sessionId: "thread-child-one",
    });
  }
  const snapshot = journal.snapshot();
  expect(snapshot.sessions).toEqual([expect.objectContaining({
    conversationId: child,
    parentConversationId: parent,
  })]);
  expect(snapshot.edges).toEqual([expect.objectContaining({
    parentConversationId: parent,
    childConversationId: child,
  })]);
  journal.close();
});

test("engine output acknowledges before a slow unrelated consumer and checkpoints once in order", async () => {
  const journal = new RuntimeJournal(path.join(sandbox("output-ack"), "events.sqlite"));
  const checkpoints: string[] = [];
  const markCompleted = journal.markConsumerCompleted.bind(journal);
  const checkpoint = spyOn(journal, "markConsumerCompleted").mockImplementation((id, consumer) => {
    checkpoints.push(id);
    markCompleted(id, consumer);
  });
  let started!: () => void;
  const consumerStarted = new Promise<void>((resolve) => { started = resolve; });
  let unrelatedFinished = false;
  let releaseConsumer!: () => void;
  const consumerRelease = new Promise<void>(resolve => { releaseConsumer = resolve; });
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: async () => {
      started();
      await consumerRelease;
      unrelatedFinished = true;
    },
  });
  const unrelated = host.handle({ id: "unrelated", method: "append", params: { event: {
    scope: runtimeScope("task", "other"), kind: "task.delivery.acked",
    payload: { taskId: "other", assignmentId: "assignment" },
  } } });
  await consumerStarted;
  const event = projectEngineHostEvent("worker", "codex:worker", {
    kind: "delta", seq: 1, turnId: "turn-one", text: "first",
  })!;
  const start = performance.now();
  const first = await host.handle({ id: "first", method: "append", params: { event } });
  const acknowledgementMs = performance.now() - start;
  const acknowledgedWhileBlocked = !unrelatedFinished;
  const retry = await host.handle({ id: "retry", method: "append", params: { event } });
  const second = await host.handle({ id: "second", method: "append", params: { event:
    projectEngineHostEvent("worker", "codex:worker", {
      kind: "delta", seq: 2, turnId: "turn-one", text: " second",
    })!,
  } });
  releaseConsumer();
  await unrelated;
  await host.recoverConsumers();
  const events = journal.replay(0).events;
  checkpoint.mockRestore();
  journal.close();

  console.info(`[output acknowledgement] held consumer acknowledgement=${acknowledgementMs.toFixed(2)}ms`);
  expect([first.ok, retry.ok, second.ok]).toEqual([true, true, true]);
  expect(retry.result).toEqual(first.result);
  expect(events.map((item) => item.kind)).toEqual(["task.delivery.acked", "delta", "delta"]);
  expect(checkpoints).toEqual(events.map((item) => item.eventId));
  expect(acknowledgedWhileBlocked).toBe(true);
  expect(unrelatedFinished).toBe(true);
});

test("engine publication allowlist preserves terminal, operation and unknown-event barriers", async () => {
  const journal = new RuntimeJournal(path.join(sandbox("engine-barriers"), "events.sqlite"));
  let started!: () => void;
  let release!: () => void;
  const consumerStarted = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: async () => { started(); await gate; },
  });
  const unrelated = host.handle({ id: "unrelated", method: "append", params: { event: {
    scope: runtimeScope("task", "other"), kind: "task.delivery.acked",
    payload: { taskId: "other", assignmentId: "assignment" },
  } } });
  await consumerStarted;
  const pending: Promise<unknown>[] = [unrelated];
  const settled: string[] = [];
  const expectedPrompt: string[] = [];
  let eventSeq = 0;
  const send = (kind: string, producerKind = "codex-app-server", method: "append" | "operation" = "append",
    extra: Partial<import("@/lib/runtime/contracts").RuntimeEventInput> = {}) => {
    const id = `${producerKind}:${kind}:${++eventSeq}`;
    pending.push(host.handle({ id, method, params: { event: {
      scope: runtimeScope("session", "worker"), kind, payload: {},
      producer: { kind: producerKind, eventKey: `engine-host:worker:${eventSeq}` }, ...extra,
    } } }).then((response) => { expect(response.ok).toBe(true); settled.push(id); }));
    return id;
  };
  try {
    for (const producer of ["codex-app-server", "claude-broker"]) {
      for (const kind of ["turn-started", "delta", "item", "attention", "attention-resolved", "limits",
        "voice-transcript", "voice-chunk", "native-queue-changed", "voice-delivery-progress", "voice-delivery-acknowledged"]) {
        expectedPrompt.push(send(kind, producer));
      }
    }
    for (const kind of ["turn-ended", "turn.completed", "task.delivery.acked", "task.delivery.acked", "future-engine-event", "session-status"]) send(kind);
    send("delta", "viewer-compat");
    send("delta", "codex-app-server", "operation");
    send("delta", "codex-app-server", "append", { operationId: "operation-one" });
    send("delta", "codex-app-server", "append", { effect: { id: "effect-one", kind: "test", payload: {} } });
    send("delta", "codex-app-server", "append", { scope: runtimeScope("system", "worker") });
    send("delta", "codex-app-server", "append", { producer: { kind: "codex-app-server", eventKey: "projection:one" } });
    await Bun.sleep(20);
    expect(settled).toEqual(expectedPrompt);
  } finally {
    release();
    await Promise.all(pending);
    await host.recoverConsumers();
    journal.close();
  }
});

test("a serial engine producer waits for its terminal projection before publishing the next turn", async () => {
  const journal = new RuntimeJournal(path.join(sandbox("engine-terminal-barrier"), "events.sqlite"));
  let started!: () => void;
  let release!: () => void;
  const consumerStarted = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const host = new RuntimeHost(journal, {
    spawnTurnEnded: async () => { started(); await gate; },
    taskDeliveryAcknowledged: () => undefined,
  });
  const events = [
    projectEngineHostEvent("worker", "claude:worker", { kind: "delta", seq: 1, turnId: "one", text: "first" })!,
    { ...projectEngineHostEvent("worker", "claude:worker", { kind: "turn-ended", seq: 2, turnId: "one", status: "completed" })!, payload: { conversationId: "worker", turnId: "one", outcome: "completed" } },
    projectEngineHostEvent("worker", "claude:worker", { kind: "turn-started", seq: 3, turnId: "two" })!,
  ];
  const acknowledged: string[] = [];
  const pump = (async () => {
    for (const event of events) {
      const response = await host.handle({ id: event.kind, method: "append", params: { event } });
      expect(response.ok).toBe(true);
      if (event.kind === "turn-ended") expect(journal.snapshot().flows).toEqual([]);
      acknowledged.push(event.kind);
    }
  })();
  await consumerStarted;
  try {
    expect(acknowledged).toEqual(["delta"]);
    expect(journal.replay(0).events.map((event) => event.kind)).toEqual(["delta", "turn-ended"]);
  } finally {
    release();
    await pump;
    await host.recoverConsumers();
  }
  expect(acknowledged).toEqual(["delta", "turn-ended", "turn-started"]);
  expect(journal.replay(0).events.map((event) => event.kind)).toEqual(["delta", "turn-ended", "turn-started"]);
  journal.close();
});

test.each([20_000, 2])("acknowledged engine events survive a crash with a %i-event retention window", async (maxEvents) => {
  const filename = path.join(sandbox("engine-ack-crash"), "events.sqlite");
  // The child holds unrelated work forever, acknowledges output, then is killed
  // through its own process handle. Only this private journal is opened.
  const child = Bun.spawn([process.execPath, "--eval", `
    import { RuntimeHost } from "./src/runtime-host/host.ts";
    import { RuntimeJournal } from "./src/runtime-host/journal.ts";
    const journal = new RuntimeJournal(process.env.TEST_JOURNAL, { maxEvents: Number(process.env.TEST_MAX_EVENTS) });
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const host = new RuntimeHost(journal, {
      taskDeliveryAcknowledged: async () => { started(); await new Promise(() => {}); },
    });
    void host.handle({ id: "unrelated", method: "append", params: { event: {
      scope: "task:other", kind: "task.delivery.acked", payload: { taskId: "other", assignmentId: "assignment" },
    } } });
    await ready;
    let response;
    for (let seq = 1; seq <= 3; seq += 1) {
      response = await host.handle({ id: "output", method: "append", params: { event: {
        scope: "session:worker", kind: "delta", payload: { turnId: "one", text: "first" },
        producer: { kind: "codex-app-server", eventKey: "engine-host:codex:worker:" + seq },
      } } });
    }
    void host.handle({ id: "terminal", method: "append", params: { event: {
      scope: "session:worker", kind: "turn-ended", payload: { turnId: "one" },
      producer: { kind: "codex-app-server", eventKey: "engine-host:codex:terminal:1" },
    } } });
    console.log(JSON.stringify({ response, completed: journal.consumerCompleted(response.result.eventId, "orchestration") }));
    setInterval(() => {}, 1000);
  `], { cwd: process.cwd(), env: { ...process.env, TEST_JOURNAL: filename, TEST_MAX_EVENTS: String(maxEvents) }, stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("child did not acknowledge output")), 2000); }),
    ]);
    const evidence = JSON.parse(new TextDecoder().decode(chunk.value));
    expect(evidence.response.ok).toBe(true);
    expect(evidence.completed).toBe(false);
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await child.exited;
    reader.releaseLock();
  }
  const journal = new RuntimeJournal(filename, { maxEvents });
  const events = journal.replay(0).events;
  const checkpoints: string[] = [];
  const markCompleted = journal.markConsumerCompleted.bind(journal);
  const checkpoint = spyOn(journal, "markConsumerCompleted").mockImplementation((id, consumer) => {
    checkpoints.push(id); markCompleted(id, consumer);
  });
  let workflowCalls = 0;
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: () => { workflowCalls += 1; },
  });
  try {
    expect(events.map((event) => event.kind)).toEqual(["task.delivery.acked", "delta", "delta", "delta", "turn-ended"]);
    expect(journal.unconsumedEvents("orchestration")).toHaveLength(5);
    expect(await host.recoverConsumers()).toBe(5);
    expect(await host.recoverConsumers()).toBe(0);
    const retry = await host.handle({ id: "retry", method: "append", params: { event: {
      scope: "session:worker", kind: "delta", payload: { turnId: "one", text: "first" },
      producer: { kind: "codex-app-server", eventKey: "engine-host:codex:worker:3" },
    } } });
    await host.recoverConsumers();
    expect(retry.result).toEqual(events[3]);
    expect(journal.publishedSeq()).toBe(events.at(-1)!.seq);
    expect(checkpoints).toEqual(events.map((event) => event.eventId));
    expect(workflowCalls).toBe(1);
  } finally {
    checkpoint.mockRestore();
    journal.close();
  }
});

test("first upgrade retains legacy pending events through epoch claim, crash and ordered recovery", async () => {
  const filename = path.join(sandbox("legacy-consumer-upgrade"), "events.sqlite");
  const legacy = new RuntimeJournal(filename, { maxEvents: 4, structuredHosts: true });
  legacy.append({ scope: "session:worker", kind: "session-status", payload: {
    conversationId: "worker", sessionKey: { engine: "codex", sessionId: "thread-one" },
    hostKind: "codex-app-server", host: "hosted", turn: "idle", provenance: "structured",
  } });
  legacy.executeOperation({ kind: "compact", operationId: "compact-one", idempotencyKey: "compact-one", conversationId: "worker",
    sessionKey: { engine: "codex", sessionId: "thread-one" } });
  legacy.transitionOperation("compact-one", "delivering");
  const retained = [0, 1, 2].map((stage) => legacy.append({
    scope: "workflow:upgrade", kind: "workflow.stage.completed", payload: { workflowId: "upgrade", stage },
  }));
  retained.push(legacy.append({ scope: "session:worker", kind: "delta", payload: { text: "retained output" } }));
  expect(legacy.replay(legacy.snapshot().retentionFloorSeq).events).toEqual(retained);
  legacy.close();
  // The previous version stored individual completion checkpoints and had no
  // consumer_cursors table. Keep a completed hole between two pending stages.
  const database = new Database(filename);
  database.query("INSERT INTO consumer_checkpoints(event_id, consumer, completed_at) VALUES (?, 'orchestration', 100)")
    .run(retained[1]!.eventId);
  database.exec("DROP TABLE consumer_cursors");
  database.close();

  // Match main: claim the epoch (which settles the in-flight compact operation)
  // before constructing the host. Crash that first upgraded process before any
  // consumer recovery, so its retention hold must survive independently.
  const child = Bun.spawn([process.execPath, "--eval", `
    import { RuntimeJournal } from "./src/runtime-host/journal.ts";
    import { RuntimeHost } from "./src/runtime-host/host.ts";
    const journal = new RuntimeJournal(process.env.TEST_JOURNAL, { maxEvents: 4, structuredHosts: true });
    journal.claimHostEpoch();
    const host = new RuntimeHost(journal, {
      taskDeliveryAcknowledged: () => undefined,
    });
    console.log(JSON.stringify({ status: journal.operationResult("compact-one").receipt.status }));
    setInterval(() => {}, 1000);
  `], { cwd: process.cwd(), env: { ...process.env, TEST_JOURNAL: filename }, stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("upgraded host did not start")), 2000); }),
    ]);
    expect(JSON.parse(new TextDecoder().decode(chunk.value))).toEqual({ status: "uncertain" });
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await child.exited;
    reader.releaseLock();
  }

  const journal = new RuntimeJournal(filename, { maxEvents: 4, structuredHosts: true });
  journal.claimHostEpoch();
  const calls: number[] = [];
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: () => undefined,
  });
  const checkpoints: string[] = [];
  const markCompleted = journal.markConsumerCompleted.bind(journal);
  const checkpoint = spyOn(journal, "markConsumerCompleted").mockImplementation((id, consumer) => {
    checkpoints.push(id); markCompleted(id, consumer);
  });
  try {
    const pending = journal.unconsumedEvents("orchestration");
    expect(pending.slice(0, 3)).toEqual([retained[0], retained[2], retained[3]]);
    expect(pending).toHaveLength(4); // The fourth event settles the compact operation.
    expect(journal.consumerCompleted(retained[1]!.eventId, "orchestration")).toBe(true);
    expect(await host.recoverConsumers()).toBe(pending.length);
    expect(await host.recoverConsumers()).toBe(0);
    expect(checkpoints).toEqual(pending.map((event) => event.eventId));
    expect(calls).toEqual([]);
    journal.compact();
  } finally { checkpoint.mockRestore(); journal.close(); }
  const reopened = new RuntimeJournal(filename, { maxEvents: 4 });
  try {
    reopened.claimHostEpoch();
    const host = new RuntimeHost(reopened, {
      taskDeliveryAcknowledged: () => undefined,
    });
    expect(await host.recoverConsumers()).toBe(0);
    expect(calls).toEqual([]);
  } finally { reopened.close(); }
});

test("a blocked consumer B retains every event while A advances, including across a process crash", async () => {
  const filename = path.join(sandbox("consumer-retention-crash"), "events.sqlite");
  const child = Bun.spawn([process.execPath, "--eval", `
    import { RuntimeJournal } from "./src/runtime-host/journal.ts";
    const journal = new RuntimeJournal(process.env.TEST_JOURNAL, { maxEvents: 2 });
    journal.registerConsumer("A");
    journal.registerConsumer("B");
    for (let n = 1; n <= 140; n++) {
      const event = journal.append({ scope: "session:worker", kind: "delta", payload: { text: String(n) } });
      journal.markConsumerCompleted(event.eventId, "A");
      if (n <= 2) journal.markConsumerCompleted(event.eventId, "B");
      journal.compact();
    }
    console.log("ready");
    setInterval(() => {}, 1000);
  `], { cwd: process.cwd(), env: { ...process.env, TEST_JOURNAL: filename }, stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("producer did not finish")), 5000); }),
    ]);
    expect(new TextDecoder().decode(chunk.value).trim()).toBe("ready");
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await child.exited;
    reader.releaseLock();
  }
  const journal = new RuntimeJournal(filename, { maxEvents: 2 });
  try {
    // Startup can append/compact before the host re-registers its consumers.
    const startup = journal.append({ scope: "session:worker", kind: "delta", payload: { text: "141" } });
    journal.compact();
    journal.registerConsumer("A");
    journal.registerConsumer("B");
    expect(journal.unconsumedEvents("A").map((event) => event.seq)).toEqual([startup.seq]);
    journal.markConsumerCompleted(startup.eventId, "A");
    const received: number[] = [];
    while (true) {
      const batch = journal.unconsumedEvents("B");
      if (batch.length === 0) break;
      for (const event of batch) {
        received.push(Number(event.payload.text));
        journal.markConsumerCompleted(event.eventId, "B");
        journal.compact();
      }
    }
    expect(received).toEqual(Array.from({ length: 139 }, (_, i) => i + 3));
    expect(journal.unconsumedEvents("A")).toEqual([]);
    expect(journal.unconsumedEvents("B")).toEqual([]);
    expect(journal.replay(139).events.map((event) => event.seq)).toEqual([140, 141]);
  } finally { journal.close(); }
  const restarted = new RuntimeJournal(filename, { maxEvents: 2 });
  expect(restarted.isWritable()).toBe(true);
  expect(restarted.unconsumedEvents("B")).toEqual([]);
  restarted.close();
});

test("consumer acknowledgement and contiguous cursor roll back together without skipping gaps", () => {
  const filename = path.join(sandbox("consumer-atomic-cursor"), "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 2 });
  journal.registerConsumer("B");
  const events = Array.from({ length: 4 }, (_, n) => journal.append({ scope: "session:worker", kind: "delta", payload: { text: String(n) } }));
  journal.markConsumerCompleted(events[2]!.eventId, "B");
  const db = new Database(filename);
  try {
    db.exec("CREATE TRIGGER fail_cursor BEFORE UPDATE ON consumer_cursors BEGIN SELECT RAISE(ABORT, 'injected cursor failure'); END");
    expect(() => journal.markConsumerCompleted(events[0]!.eventId, "B")).toThrow("injected cursor failure");
    expect(journal.consumerCompleted(events[0]!.eventId, "B")).toBe(false);
    journal.compact();
    expect(journal.unconsumedEvents("B").map((event) => event.seq)).toEqual([1, 2, 4]);
    db.exec("DROP TRIGGER fail_cursor");
    journal.markConsumerCompleted(events[0]!.eventId, "B");
    journal.compact();
    expect(journal.replay(1).events.map((event) => event.seq)).toEqual([2, 3, 4]);
    journal.markConsumerCompleted(events[1]!.eventId, "B");
    journal.compact();
    expect(journal.consumerCompleted(events[0]!.eventId, "B", events[0]!.seq)).toBe(true);
    expect(journal.unconsumedEvents("B").map((event) => event.seq)).toEqual([4]);
  } finally { db.close(); journal.close(); }
});

test("a compacted consumer checkpoint stays completed when its producer retries after restart", async () => {
  const filename = path.join(sandbox("consumer-compacted-retry"), "events.sqlite");
  let calls = 0;
  const ports = {
    taskDeliveryAcknowledged: () => { calls += 1; },
  };
  const terminal = {
    scope: runtimeScope("session", "worker"), kind: "task.delivery.acked", payload: { taskId: "flow-one", assignmentId: "assignment" },
    producer: { kind: "codex-app-server" as const, eventKey: "engine-host:codex:worker:1" },
  };
  const journal = new RuntimeJournal(filename, { maxEvents: 2 });
  const host = new RuntimeHost(journal, ports);
  const first = await host.handle({ id: "terminal", method: "append", params: { event: terminal } });
  for (let n = 0; n < 4; n++) {
    await host.handle({ id: "advance", method: "append", params: { event: {
      scope: "session:other", kind: "delta", payload: { text: String(n) },
    } } });
  }
  expect(journal.replay(0).reset).toBe(true);
  journal.close();
  const restarted = new RuntimeJournal(filename, { maxEvents: 2 });
  try {
    const recovered = new RuntimeHost(restarted, ports);
    expect(await recovered.recoverConsumers()).toBe(0);
    const retry = await recovered.handle({ id: "retry", method: "append", params: { event: terminal } });
    expect(retry.result).toEqual(first.result);
    expect(calls).toBe(1);
  } finally { restarted.close(); }
});

test("runtime host consumes a retired flow terminal event without advancing or publishing it", async () => {
  const dir = sandbox("flow-consumer");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const calls: string[] = [];
  let progressSignals = 0;
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: () => undefined,
  }, undefined, false, () => { progressSignals += 1; });
  await host.handle({
    id: "session-claim",
    method: "append",
    params: {
      event: {
        scope: runtimeScope("session", "implementer"),
        kind: "session-status",
        payload: {
          hostKind: "codex-app-server",
          host: "hosted",
          turn: "running",
          flowId: "flow-one",
          capabilities: { steer: true, structuredAttention: true },
        },
      },
    },
  });
  const response = await host.handle({
    id: "request-one",
    method: "append",
    params: {
      event: {
        scope: runtimeScope("session", "implementer"),
        kind: "turn.completed",
        producerKey: "terminal-flow-one",
        payload: { finalAssistantOutput: "REVIEW_READY: finished" },
      },
    },
  });
  await host.handle({
    id: "request-two",
    method: "append",
    params: {
      event: {
        scope: runtimeScope("session", "implementer"),
        kind: "turn.completed",
        producerKey: "terminal-flow-one",
        payload: { finalAssistantOutput: "REVIEW_READY: finished" },
      },
    },
  });
  expect(response.ok).toBe(true);
  expect(calls).toEqual([]);
  expect(progressSignals).toBe(1);
  expect(journal.snapshot().flows).toEqual([]);
  journal.close();
});

test("a newly committed terminal event wakes promptly once while a completion notice is pending", async () => {
  const journal = new RuntimeJournal(path.join(sandbox("terminal-wake-before-consumer"), "events.sqlite"), { maxEvents: 100, now: () => 100 });
  let releaseFlowReady = () => {};
  let markFlowReadyStarted = () => {};
  const flowReadyStarted = new Promise<void>((resolve) => { markFlowReadyStarted = resolve; });
  const flowReadyGate = new Promise<void>((resolve) => { releaseFlowReady = resolve; });
  let progressSignals = 0;
  const host = new RuntimeHost(journal, {
    spawnTurnEnded: async () => {
      markFlowReadyStarted();
      await flowReadyGate;
    },
    taskDeliveryAcknowledged: () => undefined,
  }, undefined, false, () => { progressSignals += 1; });
  const request = {
    method: "append" as const,
    params: {
      event: {
        scope: runtimeScope("session", "implementer"),
        kind: "turn.completed" as const,
        producerKey: "terminal-wake-before-consumer",
        payload: { conversationId: "implementer", turnId: "turn-one", outcome: "completed" },
      },
    },
  };

  const first = host.handle({ id: "request-one", ...request });
  await flowReadyStarted;
  const duplicate = host.handle({ id: "request-two", ...request });
  await Promise.resolve();
  const signalsWhilePending = progressSignals;
  releaseFlowReady();
  const responses = await Promise.all([first, duplicate]);

  expect(responses.every((response) => response.ok)).toBe(true);
  expect(signalsWhilePending).toBe(1);
  expect(progressSignals - signalsWhilePending).toBe(0);
  expect(progressSignals).toBe(1);
  journal.close();
});

test("a failed terminal wake keeps the committed runtime acknowledgement successful", async () => {
  const journal = new RuntimeJournal(path.join(sandbox("terminal-wake-failure"), "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const host = new RuntimeHost(journal, undefined, undefined, false, () => {
    throw new Error("wake transport failed");
  });

  const response = await host.handle({
    id: "terminal-wake-request",
    method: "append",
    params: {
      event: {
        scope: runtimeScope("session", "worker"),
        kind: "turn.completed",
        producerKey: "terminal-wake-failure",
        payload: {},
      },
    },
  });

  expect(response.ok).toBe(true);
  expect(journal.replay(0).events).toHaveLength(1);
  journal.close();
});

test("runtime host retries an uncheckpointed consumer after a committed event", async () => {
  const dir = sandbox("consumer-retry");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  let attempts = 0;
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: (flowId) => {
      attempts += 1;
      if (attempts === 1) throw new Error("consumer interrupted");
      return { id: flowId, state: "spawn_pending" } as never;
    },
  });
  const request = {
    method: "append" as const,
    params: {
      event: {
        scope: runtimeScope("session", "implementer"),
        kind: "task.delivery.acked",
        producerKey: "terminal-consumer-retry",
        payload: { taskId: "flow-one", assignmentId: "assignment", readyNote: "REVIEW_READY: finished" },
      },
    },
  };
  // The event commit remains successful even when its asynchronous consumer
  // needs another pass; callers must never retry an already-committed append.
  expect((await host.handle({ id: "request-one", ...request })).ok).toBe(true);
  expect((await host.handle({ id: "request-two", ...request })).ok).toBe(true);
  expect((await host.handle({ id: "request-three", ...request })).ok).toBe(true);
  expect(attempts).toBe(2);
  expect(journal.snapshot().tasks[0]).toMatchObject({ value: { id: "flow-one", state: "spawn_pending" } });
  journal.close();
});

test("runtime host quarantines a deterministic consumer failure without poisoning commands", async () => {
  const journal = new RuntimeJournal(path.join(sandbox("consumer-poison"), "events.sqlite"), { maxEvents: 100, now: () => 100 });
  let attempts = 0;
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: () => { attempts += 1; throw new Error("poison event"); },
  });
  const event = {
    scope: runtimeScope("session", "implementer"),
    kind: "task.delivery.acked",
    producerKey: "terminal-consumer-poison",
    payload: { taskId: "flow-one", assignmentId: "assignment", readyNote: "REVIEW_READY: poison" },
  };
  for (let index = 0; index < 4; index += 1) {
    expect((await host.handle({ id: `request-${index}`, method: "append", params: { event } })).ok).toBe(true);
  }
  expect(attempts).toBe(3);
  journal.close();
});

test("runtime host serializes concurrent duplicate consumer delivery", async () => {
  const dir = sandbox("consumer-concurrency");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  let calls = 0;
  let releaseConsumer!: () => void;
  let markStarted!: () => void;
  const consumerStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const consumerGate = new Promise<void>((resolve) => { releaseConsumer = resolve; });
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: async (flowId) => {
      calls += 1;
      markStarted();
      await consumerGate;
      return { id: flowId, state: "spawn_pending" } as never;
    },
  });
  const event = {
    scope: runtimeScope("session", "implementer"),
    kind: "task.delivery.acked",
    producerKey: "terminal-concurrent",
    payload: { taskId: "flow-one", assignmentId: "assignment", readyNote: "REVIEW_READY: finished" },
  };
  const first = host.handle({ id: "request-one", method: "append", params: { event } });
  await consumerStarted;
  const second = host.handle({ id: "request-two", method: "append", params: { event } });
  releaseConsumer();
  const responses = await Promise.all([first, second]);
  expect(responses.every((response) => response.ok)).toBe(true);
  expect(calls).toBe(1);
  expect(journal.snapshot().tasks).toHaveLength(1);
  journal.close();
});

test("runtime command acknowledgements do not wait for a slow committed-event consumer", async () => {
  const dir = sandbox("command-ack");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  let releaseConsumer!: () => void;
  let markStarted!: () => void;
  let consumerHasStarted = false;
  const consumerStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const consumerGate = new Promise<void>((resolve) => { releaseConsumer = resolve; });
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: async () => {
      consumerHasStarted = true;
      markStarted();
      await consumerGate;
      return { id: "flow-one", state: "spawn_pending" } as never;
    },
  }, undefined, true);
  journal.append({
    scope: runtimeScope("session", "slow-consumer"),
    kind: "task.delivery.acked",
    payload: { taskId: "flow-one", assignmentId: "assignment", readyNote: "REVIEW_READY: slow" },
  });

  const response = host.handle({
    id: "command-request",
    method: "command",
    params: {
      command: {
        kind: "send",
        operationId: "op-command-ack",
        idempotencyKey: "command-ack",
        conversationId: "conversation-one",
        text: "continue",
      },
    },
  });
  expect((await response).ok).toBe(true);
  expect(consumerHasStarted).toBeFalse();
  await consumerStarted;

  releaseConsumer();
  await host.recoverConsumers();
  journal.close();
});

test("runtime host acknowledges a durable command while consumer recovery is slow", async () => {
  const dir = sandbox("command-consumer-latency");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  let releaseConsumer!: () => void;
  let markStarted!: () => void;
  const consumerStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const consumerGate = new Promise<void>((resolve) => { releaseConsumer = resolve; });
  const host = new RuntimeHost(journal, {
    taskDeliveryAcknowledged: async (flowId) => {
      markStarted();
      await consumerGate;
      return { id: flowId, state: "spawn_pending" } as never;
    },
  });
  const pendingConsumerEvent = journal.append({
    scope: runtimeScope("session", "implementer"),
    kind: "task.delivery.acked",
    producerKey: "terminal-before-command",
    payload: { taskId: "flow-one", assignmentId: "assignment", readyNote: "REVIEW_READY: finished" },
  });

  const response = await Promise.race([
    host.handle({
      id: "spawn-command",
      method: "command",
      params: {
        command: {
          kind: "spawn",
          conversationId: "worker",
          operationId: "op-worker",
          idempotencyKey: "op-worker",
          engine: "claude",
          cwd: "/repo",
          "prompt": "work",
          accountId: "account-one",
          parentConversationId: null,
        },
      },
    }).then(() => "acknowledged"),
    Bun.sleep(50).then(() => "blocked"),
  ]);

  expect(response).toBe("acknowledged");
  await consumerStarted;
  releaseConsumer();
  await host.recoverConsumers();
  expect(journal.consumerCompleted(pendingConsumerEvent.eventId, "orchestration")).toBe(true);
  journal.close();
});

test("runtime host consumes legacy flow events after restart without actuation", async () => {
  const dir = sandbox("consumer-restart");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "implementer"),
    kind: "session-status",
    payload: {
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      flowId: "flow-one",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  journal.append({
    scope: runtimeScope("session", "implementer"),
    kind: "turn.completed",
    producerKey: "terminal-before-restart",
    payload: { finalAssistantOutput: "REVIEW_READY: recovered" },
  });
  journal.close();

  const reopened = new RuntimeJournal(filename, { maxEvents: 100, now: () => 200 });
  const calls: string[] = [];
  const host = new RuntimeHost(reopened, {
    taskDeliveryAcknowledged: () => undefined,
  });
  expect(await host.recoverConsumers()).toBe(2);
  expect(await host.recoverConsumers()).toBe(0);
  expect(calls).toEqual([]);
  expect(reopened.snapshot().flows).toEqual([]);
  reopened.close();
});

test("journal waiters wake on the next committed event", async () => {
  const dir = sandbox("waiter");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  const waiting = journal.waitForEvents(0, 1_000);
  journal.append({ scope: runtimeScope("system", "runtime"), kind: "files.revision", payload: { filesRevision: 1 } });
  const replay = await waiting;
  expect(replay.reset).toBe(false);
  expect(replay.events.map((event) => event.seq)).toEqual([1]);
  journal.close();
});

test("runtime host epochs advance durably across host claims", () => {
  const dir = sandbox("host-epoch");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  expect(journal.claimHostEpoch()).toBe(2);
  expect(journal.snapshot().runtime).toEqual({ hostEpoch: 2, health: "ready" });
  journal.close();
  const reopened = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  expect(reopened.claimHostEpoch()).toBe(3);
  reopened.close();
});

test("replay batches stay within the SSE backpressure byte ceiling", () => {
  const dir = sandbox("backpressure");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  for (let index = 0; index < 50; index += 1) {
    journal.append({
      scope: runtimeScope("system", "load"),
      kind: "limits",
      payload: { index, data: "x".repeat(8_000) },
      producerKey: `load:${index}`,
    });
  }
  const first = journal.replay(0, 128);
  expect(Buffer.byteLength(JSON.stringify(first.events))).toBeLessThanOrEqual(256 * 1024);
  expect(first.events.length).toBeLessThan(50);
  const second = journal.replay(first.events.at(-1)!.seq, 128);
  expect(second.events[0]?.seq).toBe(first.events.at(-1)!.seq + 1);
  journal.close();
});

test("journal compaction emits a deterministic retention reset and leaves an anchor-verified tail", () => {
  const dir = sandbox("compact");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 2, now: () => 100 });
  const first = journal.append({ scope: runtimeScope("session", "one"), kind: "item.completed", payload: { i: 0 }, producerKey: "compact-dedupe" });
  for (let i = 1; i < 4; i += 1) journal.append({ scope: runtimeScope("session", "one"), kind: "item.completed", payload: { i } });
  expect(journal.replay(0)).toEqual({ reset: true, floorSeq: 2, events: [] });
  expect(journal.replay(999)).toEqual({ reset: true, floorSeq: 2, events: [] });
  expect(journal.replay(2).events.map((event) => event.seq)).toEqual([3, 4]);
  expect(journal.append({ scope: runtimeScope("session", "one"), kind: "item.completed", payload: { i: 0 }, producerKey: "compact-dedupe" }).eventId).toBe(first.eventId);
  journal.close();
  const reopened = new RuntimeJournal(filename, { maxEvents: 2 });
  expect(reopened.replay(2).events).toHaveLength(2);
  reopened.close();
});

test("restart reconstructs identical sessions, receipts, flow state, and graph", () => {
  const dir = sandbox("restart-equivalence");
  const filename = path.join(dir, "events.sqlite");
  const command = {
    kind: "spawn" as const,
    conversationId: "child-one",
    operationId: "op-spawn-one",
    idempotencyKey: "spawn-one",
    engine: "codex" as const,
    cwd: "/repo",
    "prompt": "Implement",
    parentConversationId: "parent-one",
  };
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  journal.executeOperation(command);
  journal.append({
    scope: runtimeScope("flow", "flow-one"),
    kind: "flow.state",
    payload: { id: "flow-one", state: "approved" },
    producerKey: "flow-one-approved",
  });
  const before = journal.snapshot();
  journal.close();

  const reopened = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  expect(reopened.snapshot()).toEqual(before);
  expect(reopened.executeOperation(command).receipt).toEqual(before.recentOperations[0]);
  reopened.close();
});

test("rejected appends leave sequence, scope revisions, and projections unchanged", () => {
  const dir = sandbox("partial-write");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  journal.append({ scope: runtimeScope("system", "runtime"), kind: "files.revision", payload: { filesRevision: 1 } });
  const before = journal.snapshot();
  expect(() => journal.append({
    scope: runtimeScope("system", "runtime"),
    kind: "limits",
    payload: { oversized: "x".repeat(17 * 1024) },
  })).toThrow("runtime event payload exceeds 16 KiB");
  expect(() => journal.append({
    scope: runtimeScope("system", "runtime"),
    kind: "limits",
    payload: "invalid" as unknown as Record<string, unknown>,
  })).toThrow("runtime event payload is invalid");
  expect(() => journal.append({
    scope: { type: "invalid", id: "runtime" } as never,
    kind: "limits",
    payload: {},
  })).toThrow("runtime scope type is invalid");
  expect(journal.snapshot()).toEqual(before);
  journal.close();
});

test("journal detects a modified hash chain and serves read-only host diagnostics", async () => {
  const dir = sandbox("fault");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename);
  journal.append({ scope: runtimeScope("session", "one"), kind: "turn.started", payload: {} });
  journal.close();
  const database = new Database(filename);
  database.exec("UPDATE events SET producer_kind = 'tampered' WHERE seq = 1");
  database.close();
  const corrupted = new RuntimeJournal(filename);
  const startup = new RuntimeHostStartupStore(path.join(dir, "startup.json"), {
    generation: { image: "test-image", revision: "test-revision", container: "test-container" },
    pid: process.pid, startIdentity: "test-start",
  });
  startup.begin();
  startup.bindHostEpoch(corrupted.snapshot().runtime.hostEpoch);
  for (const phase of RUNTIME_HOST_STARTUP_PHASES) startup.record(phase);
  const host = new RuntimeHost(corrupted, {
    taskDeliveryAcknowledged: () => { throw new Error("faulted journal must not consume"); },
  }, undefined, true, undefined, undefined, () => startup.readyEvidence());
  const socketPath = path.join(dir, "runtime.sock");
  const server = serveRuntimeHost(socketPath, host);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const client = new UnixRuntimeHostClient(socketPath);
    expect((await client.snapshot()).runtime.health).toBe("read_only_fault");
    expect(await probeRuntimeHostSuccessor(socketPath, startup.readyEvidence().generation))
      .toMatchObject(startup.readyEvidence());
    const event = { scope: runtimeScope("session", "one"), kind: "turn.completed", payload: {} };
    expect(() => corrupted.append(event)).toThrow(RuntimeJournalFault);
    await expect(client.append(event)).rejects.toThrow("hash");
    expect(() => corrupted.registerConsumer("orchestration")).toThrow(RuntimeJournalFault);
    expect(() => corrupted.markConsumerCompleted("event-one", "orchestration")).toThrow(RuntimeJournalFault);
    expect(() => corrupted.claimHostEpoch()).toThrow(RuntimeJournalFault);
    expect(() => corrupted.compact(0)).toThrow(RuntimeJournalFault);
    await expect(host.recoverConsumers()).rejects.toThrow(RuntimeJournalFault);
    expect((await client.snapshot()).runtime.health).toBe("read_only_fault");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    corrupted.close();
  }
});

test("Unix socket host isolates a singleton writer and serves a fake Viewer client", async () => {
  const dir = sandbox("socket");
  const socketPath = path.join(dir, "runtime.sock");
  const fence = new RuntimeHostFence(`${socketPath}.lock`);
  fence.acquire();
  expect(() => new RuntimeHostFence(`${socketPath}.lock`).acquire()).toThrow("singleton fence");
  // Legacy receipt shape over the socket; the structured path has its own cases.
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: false });
  const server = serveRuntimeHost(socketPath, new RuntimeHost(journal));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(socketPath);
  await client.append({
    scope: runtimeScope("session", "one"),
    kind: "session-status",
    payload: {
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "running",
      capabilities: { steer: true, structuredAttention: true },
      activeTurnId: "turn-one",
    },
  });
  expect((await client.snapshot()).snapshotSeq).toBe(1);
  const operation = await client.command({
    kind: "send",
    conversationId: "one",
    operationId: "op-socket-one",
    idempotencyKey: "socket-send-one",
    text: "continue",
    policy: "steer-if-active",
  });
  expect(operation.receipt.status).toBe("pending");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  journal.close();
  fence.release();
});

test.each(["new send", "existing receipt"] as const)("staged first-prompt deadline is enforced after the socket frame arrives (%s)", async scenario => {
  const dir = sandbox("staged-admission-deadline");
  const filename = path.join(dir, "runtime.sqlite");
  let clock = 1_000;
  const journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => clock });
  const runtime = new RuntimeHost(journal, undefined, undefined, true);
  const socketPath = path.join(dir, "runtime.sock");
  let received!: () => void;
  let continueHandler!: () => void;
  const frameReceived = new Promise<void>(resolve => { received = resolve; });
  const handlerGate = new Promise<void>(resolve => { continueHandler = resolve; });
  const server = serveRuntimeHost(socketPath, { handle: async (request, options) => {
    if (request.method === "staged-launch-command") {
      received();
      await handlerGate;
    }
    return runtime.handle(request, options);
  } });
  const conversationId = "staged-admission-deadline";
  const command = () => ({ kind: "send" as const, operationId: "spawn_message_staged-launch-deadline",
    idempotencyKey: "spawn_message_staged-launch-deadline", conversationId, text: "first prompt", policy: "queue" as const });
  let admittedBefore = false;
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const outgoing = command();
    const client = new UnixRuntimeHostClient(socketPath, 2_000);
    let beforeCount = 0;
    if (scenario === "existing receipt") {
      journal.executeOperation(outgoing);
      beforeCount = journal.effectBatch(100, ["runtime.send"]).length;
    }
    const deadline = 1_010;
    const sent = client.command(outgoing, () => { admittedBefore = clock < deadline; }, deadline);
    await frameReceived;
    expect(admittedBefore).toBeTrue();
    clock = deadline;
    continueHandler();
    if (scenario === "new send") {
      await expect(sent).rejects.toMatchObject({ code: "STAGED_LAUNCH_DEADLINE" });
      expect(journal.operationResult("spawn_message_staged-launch-deadline")).toBeNull();
      expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
    } else {
      expect(await sent).toMatchObject({ operationId: "spawn_message_staged-launch-deadline", replayed: true });
      expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(beforeCount);
    }
  } finally {
    continueHandler();
    await new Promise<void>(resolve => server.close(() => resolve()));
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime socket keeps command capacity beyond 64 concurrent SSE waits", async () => {
  const dir = sandbox("socket-command-capacity");
  const socketPath = path.join(dir, "runtime.sock");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"));
  const server = serveRuntimeHost(socketPath, new RuntimeHost(journal));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const waiters = Array.from({ length: 64 }, () => net.createConnection(socketPath));

  try {
    await Promise.all(waiters.map((socket, index) => new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.write(`${JSON.stringify({
          id: `wait-${index}`,
          method: "wait",
          params: { after: 0, timeoutMs: 5_000 },
        })}\n`);
        resolve();
      });
    })));

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const connections = await new Promise<number>((resolve, reject) => {
        server.getConnections((error, count) => error ? reject(error) : resolve(count));
      });
      if (connections >= waiters.length) break;
      await Bun.sleep(2);
    }

    const client = new UnixRuntimeHostClient(socketPath, 250);
    expect((await client.snapshot()).snapshotSeq).toBe(0);
  } finally {
    journal.append({ scope: runtimeScope("system", "runtime"), kind: "files.revision", payload: { filesRevision: 1 } });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const connections = await new Promise<number>((resolve, reject) => {
        server.getConnections((error, count) => error ? reject(error) : resolve(count));
      });
      if (connections === 0) break;
      await Bun.sleep(2);
    }
    for (const waiter of waiters) waiter.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    journal.close();
  }
});

test("runtime socket bounds waiters and reserves command capacity", async () => {
  const dir = sandbox("socket-bounded-waits");
  const socketPath = path.join(dir, "runtime.sock");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"));
  const server = serveRuntimeHost(socketPath, new RuntimeHost(journal), {
    maxConnections: 4,
    maxWaitConnections: 2,
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const waiters: net.Socket[] = [];

  const openWait = async (id: string): Promise<net.Socket> => await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ id, method: "wait", params: { after: 0, timeoutMs: 5_000 } })}\n`);
      waiters.push(socket);
      resolve(socket);
    });
  });

  try {
    await openWait("wait-one");
    await openWait("wait-two");
    await Bun.sleep(10);
    const rejected = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      let response = "";
      socket.once("error", reject);
      socket.on("data", (chunk) => {
        response += String(chunk);
        const newline = response.indexOf("\n");
        if (newline >= 0) {
          socket.destroy();
          resolve(JSON.parse(response.slice(0, newline)) as Record<string, unknown>);
        }
      });
      socket.once("connect", () => {
        socket.write(`${JSON.stringify({ id: "wait-excess", method: "wait", params: { after: 0, timeoutMs: 5_000 } })}\n`);
      });
    });

    expect(rejected).toEqual({ id: "wait-excess", ok: false, error: "runtime wait capacity exceeded" });
    const client = new UnixRuntimeHostClient(socketPath, 250);
    expect((await client.snapshot()).snapshotSeq).toBe(0);

    for (const waiter of waiters) waiter.destroy();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const connections = await new Promise<number>((resolve, reject) => {
        server.getConnections((error, count) => error ? reject(error) : resolve(count));
      });
      if (connections === 0) break;
      await Bun.sleep(2);
    }
    const replacement = net.createConnection(socketPath);
    const replacementResponse = new Promise<Record<string, unknown>>((resolve, reject) => {
      let response = "";
      replacement.once("error", reject);
      replacement.on("data", (chunk) => {
        response += String(chunk);
        const newline = response.indexOf("\n");
        if (newline >= 0) resolve(JSON.parse(response.slice(0, newline)) as Record<string, unknown>);
      });
      replacement.once("connect", () => {
        replacement.write(`${JSON.stringify({ id: "wait-replacement", method: "wait", params: { after: 0, timeoutMs: 5_000 } })}\n`);
      });
    });
    await Bun.sleep(10);
    journal.append({ scope: runtimeScope("system", "runtime"), kind: "files.revision", payload: { filesRevision: 1 } });
    expect(await replacementResponse).toMatchObject({ id: "wait-replacement", ok: true });
    replacement.destroy();
    expect(server.maxConnections).toBe(4);
  } finally {
    journal.append({ scope: runtimeScope("system", "runtime"), kind: "files.revision", payload: { filesRevision: 1 } });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const connections = await new Promise<number>((resolve, reject) => {
        server.getConnections((error, count) => error ? reject(error) : resolve(count));
      });
      if (connections === 0) break;
      await Bun.sleep(2);
    }
    for (const waiter of waiters) waiter.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    journal.close();
  }
});

test("concurrent socket replays keep maximum-size command output byte-bounded and advancing", async () => {
  const dir = sandbox("socket-replay-burst");
  const socketPath = path.join(dir, "runtime.sock");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 256 });
  for (let index = 0; index < 128; index += 1) {
    journal.append({
      scope: runtimeScope("session", "burst"),
      kind: "item",
      payload: { phase: "completed", commandOutput: "x".repeat(15_500), index },
    });
  }
  const server = serveRuntimeHost(socketPath, new RuntimeHost(journal));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(socketPath);

  const concurrent = await Promise.all(Array.from({ length: 32 }, () => client.waitEvents(0, 1_000)));
  expect(concurrent.every((replay) => replay.reset === false && replay.events[0]?.seq === 1)).toBeTrue();
  expect(concurrent.every((replay) => Buffer.byteLength(JSON.stringify(replay.events)) <= 256 * 1024)).toBeTrue();

  let cursor = 0;
  let pages = 0;
  while (cursor < 128) {
    const replay = await client.waitEvents(cursor, 1_000);
    expect(replay.reset).toBeFalse();
    expect(replay.events.length).toBeGreaterThan(0);
    expect(replay.events[0]!.seq).toBe(cursor + 1);
    cursor = replay.events.at(-1)!.seq;
    pages += 1;
  }
  expect(cursor).toBe(128);
  expect(pages).toBeGreaterThan(1);

  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  journal.close();
});

test("a production-sized snapshot has a bounded read budget independent from controls", async () => {
  const dir = sandbox("socket-large-snapshot-budget");
  const socketPath = path.join(dir, "runtime.sock");
  const server = net.createServer((socket) => {
    let frame = "";
    socket.on("data", (chunk) => {
      frame += String(chunk);
      const newline = frame.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(frame.slice(0, newline)) as { id: string; method: string };
      setTimeout(() => {
        const result = request.method === "snapshot"
          ? { snapshotSeq: 1, transportPadding: "x".repeat(950 * 1024) }
          : { reset: false, floorSeq: 0, events: [] };
        socket.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      }, 60);
    });
  });
  server.listen(socketPath);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(socketPath, 20, 100, 250);

  try {
    const snapshot = await client.snapshot() as unknown as { transportPadding: string };
    expect(Buffer.byteLength(snapshot.transportPadding)).toBe(950 * 1024);
    await expect(client.events(0)).rejects.toThrow("runtime host request timed out");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("structured queue controls cross the local runtime socket", async () => {
  const dir = sandbox("structured-socket");
  const socketPath = path.join(dir, "runtime.sock");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "one"),
    kind: "session-status",
    payload: {
      hostKind: "codex-app-server",
      host: "hosted",
      turn: "idle",
      capabilities: { steer: true, structuredAttention: true },
    },
  });
  const server = serveRuntimeHost(socketPath, new RuntimeHost(journal, undefined, undefined, true));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(socketPath);
  await client.append({
    scope: runtimeScope("session", "one"),
    kind: "limits",
    payload: { conversationId: "one", snapshot: {} },
    producer: { kind: "codex-app-server", eventKey: "engine-host:codex:thread-one:7" },
  });
  expect(await client.producerCursor("codex-app-server", "engine-host:codex:thread-one:")).toBe(7);
  const operation = await client.command({
    kind: "send",
    conversationId: "one",
    operationId: "op-socket-queue",
    idempotencyKey: "socket-queue-key",
    text: "continue",
    policy: "queue",
  });

  expect(operation.receipt.status).toBe("queued");
  const initialEffects = await client.effectBatch();
  expect(initialEffects).toHaveLength(1);
  expect(await client.effectBatch(undefined, initialEffects[0]!.eventSeq)).toEqual([]);
  await expect(client.effectBatch(undefined, -1)).rejects.toThrow("runtime effect cursor is invalid");
  expect((await client.transitionOperation("op-socket-queue", "delivering")).receipt.status).toBe("delivering");
  await expect(client.transitionOperation(
    "op-socket-queue",
    "failed",
    { reason: "delivery-discarded" },
    { fromStatuses: ["pending", "queued"] },
  )).rejects.toThrow("runtime operation moved before its transition");
  expect((await client.operationStatus("op-socket-queue"))?.receipt.status).toBe("delivering");
  expect((await client.transitionOperation("op-socket-queue", "failed", { reason: "write failed" })).receipt.status).toBe("failed");
  expect(await client.effectBatch()).toEqual([]);
  expect(await client.claimDeliveryAction("op-socket-queue", "retry")).toMatchObject({
    winner: "retry",
    replayed: false,
  });
  expect(await client.claimDeliveryAction("op-socket-queue", "discard")).toMatchObject({
    winner: "retry",
    replayed: true,
  });
  expect((await client.retryOperation("op-socket-queue")).receipt.status).toBe("queued");
  expect(await client.effectBatch(["runtime.send", "runtime.steer"])).toHaveLength(1);
  expect((await client.transitionOperation("op-socket-queue", "delivering")).receipt.status).toBe("delivering");
  expect((await client.transitionOperation("op-socket-queue", "delivered", { turnId: "turn-one" })).receipt.status).toBe("delivered");
  expect(await client.effectBatch()).toEqual([]);

  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  journal.close();
});

test("runtime host fencing reclaims a stale process identity", () => {
  const dir = sandbox("stale-fence");
  const filename = path.join(dir, "runtime.lock");
  fs.writeFileSync(filename, JSON.stringify({ pid: 42, startIdentity: "42:old" }), { mode: 0o600 });
  const fence = new RuntimeHostFence(filename, () => false);
  fence.acquire();
  expect(JSON.parse(fs.readFileSync(filename, "utf8"))).toMatchObject({
    pid: process.pid,
    acquisitionId: expect.any(String),
  });
  fence.release();
  const successor = new RuntimeHostFence(filename);
  successor.acquire();
  successor.release();
});

test("issue 367: a failed structured spawn retires its registering placeholder with the terminal receipt", () => {
  const dir = sandbox("spawn-failed-placeholder");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100, structuredHosts: true });
  journal.executeOperation({
    kind: "spawn",
    conversationId: "conversation_fable_one",
    operationId: "launch-6799487f",
    idempotencyKey: "launch-6799487f",
    engine: "claude",
    cwd: "/repo",
    "prompt": "Implement the follow-up",
    accountId: "botfat\x68erdev-2",
  });
  expect(journal.snapshot().sessions[0]).toMatchObject({
    conversationId: "conversation_fable_one",
    hostKind: "claude-broker",
    host: "registering",
    turn: "unknown",
  });

  const failed = journal.transitionOperation("launch-6799487f", "failed", { reason: "runtime host request timed out" });
  expect(failed.receipt.status).toBe("failed");
  const snapshot = journal.snapshot();
  expect(snapshot.sessions).toHaveLength(1);
  expect(snapshot.sessions[0]).toMatchObject({
    conversationId: "conversation_fable_one",
    host: "dead",
    turn: "idle",
    activeTurnId: null,
    attentionIds: [],
  });
  expect(snapshot.runtime.health).toBe("ready");

  const replayed = journal.transitionOperation("launch-6799487f", "failed", { reason: "runtime host request timed out" });
  expect(replayed.replayed).toBe(true);
  journal.close();
});

test("issue 367: a delivered spawn keeps its placeholder for the launcher's hosted projection", () => {
  const dir = sandbox("spawn-delivered-placeholder");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100, structuredHosts: true });
  journal.executeOperation({
    kind: "spawn",
    conversationId: "conversation_fable_live",
    operationId: "launch-live",
    idempotencyKey: "launch-live",
    engine: "claude",
    cwd: "/repo",
    "prompt": "Implement",
  });
  journal.transitionOperation("launch-live", "delivered");
  expect(journal.snapshot().sessions[0]).toMatchObject({
    conversationId: "conversation_fable_live",
    host: "registering",
  });
  journal.close();
});

test("issue 367: a new host epoch retires registering placeholders abandoned by prior-epoch launches", () => {
  const dir = sandbox("epoch-registering-sweep");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100, structuredHosts: true });
  for (const conversation of ["conversation_stale_a", "conversation_stale_b"]) {
    journal.executeOperation({
      kind: "spawn",
      conversationId: conversation,
      operationId: `launch-${conversation}`,
      idempotencyKey: `launch-${conversation}`,
      engine: "claude",
      cwd: "/repo",
      "prompt": "Implement",
    });
  }
  journal.append({
    scope: runtimeScope("session", "conversation_hosted"),
    kind: "session-status",
    payload: {
      conversationId: "conversation_hosted",
      sessionKey: { engine: "claude", sessionId: "session-hosted" },
      hostKind: "claude-broker",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-live",
      provenance: "structured",
      capabilities: { steer: false, structuredAttention: true },
    },
  });
  journal.close();

  const restarted = new RuntimeJournal(filename, { maxEvents: 100, now: () => 200, structuredHosts: true });
  const epoch = restarted.claimHostEpoch();
  expect(epoch).toBe(2);
  const sessions = new Map(restarted.snapshot().sessions.map((session) => [session.conversationId, session]));
  expect(sessions.get("conversation_stale_a")).toMatchObject({ host: "dead", turn: "idle", activeTurnId: null });
  expect(sessions.get("conversation_stale_b")).toMatchObject({ host: "dead", turn: "idle", activeTurnId: null });
  expect(sessions.get("conversation_hosted")).toMatchObject({ host: "hosted", turn: "running", activeTurnId: "turn-live" });

  const again = restarted.claimHostEpoch();
  expect(again).toBe(3);
  expect(restarted.snapshot().sessions.filter((session) => session.host === "registering")).toEqual([]);
  restarted.close();
});

for (const order of ["reconfigure-then-kill", "kill-then-reconfigure"] as const) {
  test(`a delivered kill durably fences a same-generation reconfigure admitted ${order}`, () => {
    const dir = sandbox(`kill-reconfigure-${order}`);
    const filename = path.join(dir, "events.sqlite");
    const journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 100 });
    journal.append({
      scope: runtimeScope("session", "conv-kill-reconfigure"),
      kind: "session-status",
      payload: {
        conversationId: "conv-kill-reconfigure",
        sessionKey: { engine: "codex", sessionId: "thread-one" },
        hostKind: "codex-app-server",
        host: "hosted",
        turn: "idle",
        provenance: "structured",
        capabilities: { steer: true, structuredAttention: true },
      },
    });
    const reconfigure = {
      kind: "reconfigure" as const,
      operationId: "reconfigure-one",
      idempotencyKey: "reconfigure-one",
      conversationId: "conv-kill-reconfigure",
      sessionKey: { engine: "codex" as const, sessionId: "thread-one" },
      model: "gpt-5.6-sol",
      effort: "high",
      fast: false,
    };
    const kill = {
      kind: "kill" as const,
      operationId: "kill-one",
      idempotencyKey: "kill-one",
      conversationId: "conv-kill-reconfigure",
      sessionKey: { engine: "codex" as const, sessionId: "thread-one" },
    };
    for (const command of order === "reconfigure-then-kill" ? [reconfigure, kill] : [kill, reconfigure]) {
      journal.executeOperation(command);
    }

    journal.transitionOperation(kill.operationId, "delivering");
    journal.transitionOperation(kill.operationId, "delivered");
    journal.close();

    const reopened = new RuntimeJournal(filename, { structuredHosts: true, now: () => 200 });
    expect(reopened.operationResult(reconfigure.operationId)?.receipt).toMatchObject({
      status: "failed",
      reason: "conversation-killed",
    });
    expect(reopened.effectBatch(100, ["runtime.reconfigure"])).toEqual([]);
    expect(reopened.snapshot().sessions[0]).toMatchObject({ host: "dead", pendingReconfigure: null });
    reopened.close();
  });
}

test("issue 367: a delivered structured kill converges host and turn projection with its receipt", () => {
  const dir = sandbox("kill-terminal-projection");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100, structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conversation_limit"),
    kind: "session-status",
    payload: {
      conversationId: "conversation_limit",
      sessionKey: { engine: "claude", sessionId: "session-limit" },
      hostKind: "claude-broker",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-spend-limit",
      attentionIds: ["attention-open"],
      provenance: "structured",
      artifactPath: "/sessions/limit.jsonl",
      capabilities: { steer: false, structuredAttention: true },
    },
  });

  const queued = journal.executeOperation({
    kind: "kill",
    conversationId: "conversation_limit",
    operationId: "op-kill-limit",
    idempotencyKey: "op-kill-limit",
    sessionKey: { engine: "claude", sessionId: "session-limit" },
  });
  expect(queued.receipt.status).toBe("queued");
  expect(journal.snapshot().sessions[0]).toMatchObject({ host: "hosted", turn: "running" });

  journal.transitionOperation("op-kill-limit", "delivering");
  expect(journal.snapshot().sessions[0]).toMatchObject({ host: "hosted", turn: "running" });

  const delivered = journal.transitionOperation("op-kill-limit", "delivered");
  expect(delivered.receipt.status).toBe("delivered");
  const session = journal.snapshot().sessions[0];
  expect(session).toMatchObject({
    conversationId: "conversation_limit",
    host: "dead",
    turn: "idle",
    activeTurnId: null,
    attentionIds: [],
  });

  const replayed = journal.transitionOperation("op-kill-limit", "delivered");
  expect(replayed.replayed).toBe(true);
  expect(journal.snapshot().sessions[0]).toMatchObject({ host: "dead", turn: "idle" });
  journal.close();
});

test.each([
  ["legacy", undefined, false],
  ["released", null, true],
  ["admitted", "fixture:3", true],
  ["replacement", "fixture:4", false],
] as const)("an explicit kill settles with a %s session writer", (_case, writerClaim, projectsStop) => {
  const dir = sandbox("explicit-kill-writer");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true, now: () => 100 });
  const conversationId = "conversation_kill_writer";
  const sessionKey = { engine: "claude" as const, sessionId: "writer-session" };
  const operationId = "explicit-kill-writer";
  try {
    journal.append({ scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
      conversationId, sessionKey, hostKind: "claude-broker", host: "hosted", turn: "running", activeTurnId: "writer-turn",
      ...(writerClaim === undefined ? {} : { writerClaim }),
    } });
    journal.executeOperation({ kind: "kill", conversationId, operationId, idempotencyKey: operationId, sessionKey,
      targets: [{ sessionId: sessionKey.sessionId, claimEpoch: 3, process: null }],
    });
    journal.transitionOperation(operationId, "delivering");
    journal.transitionOperation(operationId, "delivered");

    expect(journal.operationResult(operationId)?.receipt.status).toBe("delivered");
    expect(journal.readSession({ conversationId })).toMatchObject(projectsStop
      ? { host: "dead", turn: "idle", activeTurnId: null }
      : { host: "hosted", turn: "running", activeTurnId: "writer-turn" });
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a delivered kill retains its original admission boundary through compaction", () => {
  const dir = sandbox("kill-boundary-compaction");
  const filename = path.join(dir, "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conversation_boundary"),
    kind: "session-status",
    payload: {
      conversationId: "conversation_boundary",
      sessionKey: { engine: "claude", sessionId: "session-boundary" },
      hostKind: "claude-broker",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-boundary",
      provenance: "structured",
      capabilities: { steer: false, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "kill",
    conversationId: "conversation_boundary",
    operationId: "op-kill-boundary",
    idempotencyKey: "op-kill-boundary",
    origin: { kind: "operator" },
    sessionKey: { engine: "claude", sessionId: "session-boundary" },
  });
  const admissionEventSeq = journal.effectBatch(100, ["runtime.kill"])[0]!.eventSeq;

  journal.transitionOperation("op-kill-boundary", "delivering");
  journal.transitionOperation("op-kill-boundary", "delivered");

  expect(journal.effectBatch()).toEqual([]);
  expect(journal.effectBatch(100, ["runtime.kill-boundary"])).toEqual([{
    id: "kill-boundary:conversation_boundary:operator",
    kind: "runtime.kill-boundary",
    eventSeq: admissionEventSeq,
    payload: {
      operationId: "op-kill-boundary",
      conversationId: "conversation_boundary",
      admissionEventSeq,
      origin: "operator",
      originAuthenticated: true,
      admittedAt: expect.any(String),
      sessionRevision: 3,
    },
  }]);
  journal.compact(1);
  journal.close();

  journal = new RuntimeJournal(filename, { structuredHosts: true });
  expect(journal.effectBatch(100, ["runtime.kill-boundary"])).toEqual([
    expect.objectContaining({ eventSeq: admissionEventSeq }),
  ]);
  journal.close();
});

test.each(["operator", "system"].flatMap(origin => [false, true].map(legacy => ({ origin, legacy }))))
("kill authorship survives receipt compaction and reopen ($origin, legacy=$legacy)", ({ origin, legacy }) => {
  const dir = sandbox("kill-authorship-compaction");
  const filename = path.join(dir, "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
  const conversationId = "conversation_retained_stop";
  const sessionKey = { engine: "codex" as const, sessionId: "retained-stop-session" };
  journal.append({ scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
    conversationId, sessionKey, host: "hosted", turn: "idle", activeTurnId: null, writerClaim: "fixture-writer", attentionIds: [],
  } });
  const admission = journal.executeOperation({ kind: "kill", operationId: "retained-stop", idempotencyKey: "retained-stop",
    conversationId, sessionKey, origin: { kind: origin === "system" ? "agent" : "operator" }, ...(origin === "system" ? { onlyIfIdle: {
      revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture-writer",
    } } : {}) });
  journal.transitionOperation("retained-stop", "delivering");
  journal.transitionOperation("retained-stop", "delivered");
  journal.close();
  if (legacy) {
    const database = new Database(filename);
    database.exec("UPDATE outbox SET payload_json = json_remove(payload_json, '$.origin', '$.admittedAt') WHERE kind = 'runtime.kill-boundary'");
    database.close();
  }
  journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 2000 });
  journal.append({ scope: runtimeScope("session", conversationId), kind: "delta", payload: { text: "later history" } });
  journal.compact(1);
  expect(journal.operationResult("retained-stop")).toBeNull();
  journal.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  expect(journal.effectBatch(100, ["runtime.kill-boundary"])[0]!.payload).toMatchObject({
    origin, admittedAt: admission.receipt.admittedAt,
  });
  journal.close();
});

test.each((["operator", "agent"] as const).flatMap(origin => (["running", "idle"] as const).map(turn => ({ origin, turn }))))
("interrupt custody survives replay, compaction and reopen ($origin, $turn)", ({ origin, turn }) => {
  const dir = sandbox("interrupt-custody");
  const filename = path.join(dir, "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
  const conversationId = "conversation_interrupt_custody";
  journal.append({ scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "codex", sessionId: "interrupt-custody" }, host: "hosted", turn,
    activeTurnId: turn === "running" ? "turn-interrupt" : null, attentionIds: [],
  } });
  const command = { kind: "interrupt" as const, operationId: "interrupt-custody", idempotencyKey: "interrupt-custody", conversationId,
    origin: { kind: origin as "operator" | "agent" } };
  const admitted = journal.executeOperation(command);
  expect(journal.effectBatch(100, ["runtime.interrupt-boundary"])[0]!.payload).toMatchObject({
    origin: origin === "operator" ? "operator" : "system", admittedAt: admitted.receipt.admittedAt,
  });
  if (turn === "running") {
    journal.transitionOperation(command.operationId, "delivering");
    journal.transitionOperation(command.operationId, "interrupted");
  }
  expect(journal.executeOperation({ ...command, origin: { kind: origin === "operator" ? "agent" : "operator" } }).receipt.origin)
    .toBe(origin === "operator" ? "operator" : "system");
  journal.append({ scope: runtimeScope("session", conversationId), kind: "delta", payload: { text: "later history" } });
  journal.compact(1);
  expect(journal.operationResult(command.operationId)).toBeNull();
  journal.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  expect(journal.effectBatch(100, ["runtime.interrupt-boundary"])[0]!.payload).toMatchObject({
    origin: origin === "operator" ? "operator" : "system", admittedAt: admitted.receipt.admittedAt,
  });
  journal.close();
});

test("stop lookup scopes every runtime RPC page and preserves legacy and current authorship", async () => {
  const { hasRuntimeSwitchKill } = await import("@/lib/pipelines/runtimeSwitch");
  const dir = sandbox("scoped-stop-lookup");
  const filename = path.join(dir, "events.sqlite");
  const options = { structuredHosts: true, now: () => 1000 };
  const conversationId = "conversation_scoped_stop";
  const since = new Date(1000).toISOString();
  new RuntimeJournal(filename, options).close();
  const legacyIds = Array.from({ length: 101 }, (_, index) => `legacy-interrupt-${index}`);
  // Old software wrote a separate receipt for each interrupt, even on one
  // conversation. Opening the current journal materializes those boundaries.
  const database = new Database(filename);
  const insert = database.query("INSERT INTO operations(operation_id, conversation_id, idempotency_key, request_hash, request_json, receipt_json, event_seq) VALUES (?, ?, ?, ?, ?, ?, ?)");
  database.transaction(() => {
    for (const [index, id] of legacyIds.entries()) {
      for (const scope of [conversationId, "unrelated"]) {
        const operationId = `${scope}-${id}`;
        const request = { conversationId: scope, kind: "interrupt", idempotencyKey: operationId };
        const receipt = { ...request, operationId, admittedAt: since, at: since, status: "interrupted" };
        insert.run(operationId, scope, operationId, operationId, JSON.stringify(request), JSON.stringify(receipt),
          2 * index + (scope === conversationId ? 2 : 1));
      }
    }
  })();
  database.close();

  const socketPath = path.join(dir, "runtime.sock");
  const journal = new RuntimeJournal(filename, options);
  const server = serveRuntimeHost(socketPath, new RuntimeHost(journal, undefined, undefined, true));
  const client = new UnixRuntimeHostClient(socketPath);
  const effects = client.effectBatch.bind(client);
  const batches: Array<{ scope?: string; after: number; sequences: number[] }> = [];
  const traced: Pick<UnixRuntimeHostClient, "effectBatch" | "operationStatus"> = {
    async effectBatch(kinds, after = 0, options) {
      const rows = await effects(kinds, after, options);
      batches.push({ scope: options?.conversationId, after, sequences: rows.map(row => row.eventSeq) });
      return rows;
    },
    operationStatus: client.operationStatus.bind(client),
  };
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const ignored = legacyIds.map(id => `${conversationId}-${id}`);
    await expect(hasRuntimeSwitchKill(traced, conversationId, since, ignored.slice(0, -1), true)).rejects.toThrow("legacy stop authorship");
    expect(batches.splice(0)).toEqual([
      { scope: conversationId, after: 0, sequences: Array.from({ length: 100 }, (_, index) => 2 * index + 2) },
      { scope: conversationId, after: 200, sequences: [202] },
    ]);
    expect(await hasRuntimeSwitchKill(traced, conversationId, since, ignored, true)).toBe(false);
    expect(await hasRuntimeSwitchKill(traced, conversationId, new Date(1001).toISOString(), [], true)).toBe(false);
    expect(await hasRuntimeSwitchKill(traced, "unrelated' OR 1=1 --", since, [], true)).toBe(false);
    expect(batches.at(-1)).toEqual({ scope: "unrelated' OR 1=1 --", after: 0, sequences: [] });

    const current = "conversation_current_stop";
    const sessionKey = { engine: "codex" as const, sessionId: "current-stop" };
    journal.append({ scope: runtimeScope("session", current), kind: "session-status", payload: {
      conversationId: current, sessionKey, host: "hosted", turn: "running", activeTurnId: "stop-turn",
    } });
    await client.command({ kind: "interrupt", conversationId: current, operationId: "system-interrupt",
      idempotencyKey: "system-interrupt", origin: { kind: "agent" } });
    expect(await hasRuntimeSwitchKill(traced, current, since, [], true)).toBe(false);
    await client.command({ kind: "kill", conversationId: current, sessionKey, operationId: "operator-kill",
      idempotencyKey: "operator-kill", origin: { kind: "operator" } });
    expect(await hasRuntimeSwitchKill(traced, current, since, [], true)).toBe(true);
    expect(await hasRuntimeSwitchKill(traced, current, since, ["operator-kill"], true)).toBe(false);
    expect(await hasRuntimeSwitchKill(traced, current, since)).toBe(false);
    await client.transitionOperation("operator-kill", "delivering");
    await client.transitionOperation("operator-kill", "delivered");
    expect(await hasRuntimeSwitchKill(traced, current, since)).toBe(true);
    expect(await hasRuntimeSwitchKill(traced, current, new Date(1001).toISOString())).toBe(false);
    expect(batches.slice(-2).map(batch => batch.scope)).toEqual([current, current]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a base-release interrupt keeps its cancellation fence after upgrade and compaction", async () => {
  const { hasRuntimeSwitchKill } = await import("@/lib/pipelines/runtimeSwitch");
  const filename = path.join(sandbox("legacy-stop-upgrade"), "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.close();
  // Operation and completed effect generated by the frozen base journal.
  const database = new Database(filename);
  const request = '{"conversationId":"conversation_legacy_stop","idempotencyKey":"legacy-interrupt","kind":"interrupt"}';
  const receipt = { admittedAt: "1970-01-01T00:00:01.000Z", at: "1970-01-01T00:00:01.000Z", conversationId: "conversation_legacy_stop",
    idempotencyKey: "legacy-interrupt", kind: "interrupt", operationId: "legacy-interrupt", queuePosition: null, reason: null,
    revision: 3, status: "interrupted", text: null, turnId: "legacy-turn" };
  database.query("INSERT INTO operations(operation_id, conversation_id, idempotency_key, request_hash, request_json, receipt_json, event_seq) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("legacy-interrupt", "conversation_legacy_stop", "legacy-interrupt", "48290c8f31095ea255c0f69e65582998b3602f619fe137ecf3a1a3ce683a1710", request, JSON.stringify(receipt), 5);
  database.query("INSERT INTO outbox(id, kind, payload_json, event_seq, state) VALUES (?, ?, ?, ?, ?)")
    .run("effect:legacy-interrupt", "runtime.interrupt", "{}", 2, "completed");
  database.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  const client = { effectBatch: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor),
    operationStatus: async id => journal.operationResult(id) } as import("@/lib/runtime/client").RuntimeHostClient;
  const since = "1970-01-01T00:00:01.000Z";
  try {
    expect(journal.effectBatch(100, ["runtime.stop-boundary"])[0]!.payload).toMatchObject({ origin: "unknown", admittedAt: since });
    await expect(hasRuntimeSwitchKill(client, "conversation_legacy_stop", since, [], true)).rejects.toThrow("legacy stop authorship");
    expect(await hasRuntimeSwitchKill(client, "conversation_legacy_stop", since, ["legacy-interrupt"], true)).toBe(false);
    expect(await hasRuntimeSwitchKill(client, "conversation_legacy_stop", "1970-01-01T00:00:01.001Z", [], true)).toBe(false);
    for (let n = 0; n < 7; n++) journal.append({ scope: runtimeScope("session", "conversation_legacy_stop"), kind: "delta", payload: { text: "later history" } });
    journal.compact(1);
    expect(journal.operationResult("legacy-interrupt")).toBeNull();
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    await expect(hasRuntimeSwitchKill(client, "conversation_legacy_stop", since, [], true)).rejects.toThrow("legacy stop authorship");
  } finally { journal.close(); }
});

test.each(["kill", "interrupt"] as const)("legacy %s custody survives a later excluded controller stop", async kind => {
  const { hasRuntimeSwitchKill } = await import("@/lib/pipelines/runtimeSwitch");
  const filename = path.join(sandbox("legacy-stop-ownership"), "events.sqlite");
  const conversationId = "conversation_legacy_stop_ownership";
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  for (let n = 0; n < 8; n++) journal.append({ scope: runtimeScope("session", conversationId), kind: "delta", payload: { text: "base history" } });
  journal.close();
  const database = new Database(filename);
  for (const [index, operationId] of ["operator-stop", "switch-owned-stop"].entries()) {
    const request = { conversationId, idempotencyKey: operationId, kind };
    const at = new Date(1000 + index).toISOString();
    const receipt = { admittedAt: at, at, conversationId, idempotencyKey: operationId, kind, operationId,
      origin: "operator", queuePosition: null, reason: null, revision: 3, status: kind === "kill" ? "delivered" : "interrupted", text: null, turnId: "legacy-turn" };
    database.query("INSERT INTO operations(operation_id, conversation_id, idempotency_key, request_hash, request_json, receipt_json, event_seq) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(operationId, conversationId, operationId, "legacy-stop-fixture", JSON.stringify(request), JSON.stringify(receipt), 5 + index);
  }
  database.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  const client = { effectBatch: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor),
    operationStatus: async id => journal.operationResult(id) } as import("@/lib/runtime/client").RuntimeHostClient;
  try {
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(journal.operationResult("operator-stop")).toBeNull();
    expect(journal.operationResult("switch-owned-stop")).toBeNull();
    await expect(hasRuntimeSwitchKill(client, conversationId, new Date(1000).toISOString(), ["switch-owned-stop"], true)).rejects.toThrow("legacy stop authorship");
    expect(await hasRuntimeSwitchKill(client, conversationId, new Date(1000).toISOString(), ["operator-stop", "switch-owned-stop"], true)).toBe(false);
    expect(await hasRuntimeSwitchKill(client, conversationId, new Date(1001).toISOString(), ["switch-owned-stop"], true)).toBe(false);
  } finally { journal.close(); }
});

test("legacy inferred operator custody never becomes authenticated cancellation", async () => {
  const { hasRuntimeSwitchKill } = await import("@/lib/pipelines/runtimeSwitch");
  const filename = path.join(sandbox("legacy-inferred-kill"), "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
  // Rows below match a fixture generated by the frozen base journal for its
  // automatic host-death kill: inferred operator custody without an actor.
  journal.executeOperation({ kind: "kill", operationId: "legacy-auto-kill", idempotencyKey: "legacy-auto-kill",
    conversationId: "conversation_legacy_kill", sessionKey: { engine: "codex", sessionId: "legacy-stage" } });
  journal.transitionOperation("legacy-auto-kill", "delivering");
  journal.transitionOperation("legacy-auto-kill", "delivered");
  expect(journal.operationResult("legacy-auto-kill")?.receipt).toMatchObject({ origin: "operator" });
  journal.close();
  const database = new Database(filename);
  database.exec("DELETE FROM outbox WHERE kind IN ('runtime.stop-boundary', 'runtime.interrupt-boundary')");
  database.exec("UPDATE outbox SET id = 'kill-boundary:conversation_legacy_kill', payload_json = json_remove(payload_json, '$.origin', '$.originAuthenticated', '$.admittedAt', '$.sessionRevision') WHERE kind = 'runtime.kill-boundary'");
  expect(database.query<{ request_hash: string }, []>("SELECT request_hash FROM operations").get()!.request_hash)
    .toBe("2e001c91aa9dbe51474198b8d316b3f148f9a7a57b65c3de1bf755b2c0967786");
  database.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  const client = { effectBatch: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor),
    operationStatus: async id => journal.operationResult(id) } as import("@/lib/runtime/client").RuntimeHostClient;
  const since = "1970-01-01T00:00:01.000Z";
  try {
    expect(journal.effectBatch(100, ["runtime.stop-boundary"])[0]!.payload).toMatchObject({ origin: "unknown", originAuthenticated: 0 });
    await expect(hasRuntimeSwitchKill(client, "conversation_legacy_kill", since, [], true)).rejects.toThrow("authorship");
    expect(await hasRuntimeSwitchKill(client, "conversation_legacy_kill", since, ["legacy-auto-kill"], true)).toBe(false);
    journal.append({ scope: runtimeScope("session", "conversation_legacy_kill"), kind: "delta", payload: { text: "later history" } });
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    await expect(hasRuntimeSwitchKill(client, "conversation_legacy_kill", since, [], true)).rejects.toThrow("authorship");
  } finally { journal.close(); }
});

test("issue 367: a failed structured kill leaves the live projection untouched", () => {
  const dir = sandbox("kill-failed-projection");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100, structuredHosts: true });
  journal.append({
    scope: runtimeScope("session", "conversation_alive"),
    kind: "session-status",
    payload: {
      conversationId: "conversation_alive",
      sessionKey: { engine: "claude", sessionId: "session-alive" },
      hostKind: "claude-broker",
      host: "hosted",
      turn: "running",
      activeTurnId: "turn-live",
      provenance: "structured",
      capabilities: { steer: false, structuredAttention: true },
    },
  });
  journal.executeOperation({
    kind: "kill",
    conversationId: "conversation_alive",
    operationId: "op-kill-alive",
    idempotencyKey: "op-kill-alive",
    sessionKey: { engine: "claude", sessionId: "session-alive" },
  });
  journal.transitionOperation("op-kill-alive", "failed", { reason: "structured host termination is unavailable" });
  expect(journal.effectBatch(100, ["runtime.kill-boundary"])).toEqual([]);
  expect(journal.snapshot().sessions[0]).toMatchObject({
    host: "hosted",
    turn: "running",
    activeTurnId: "turn-live",
  });
  journal.close();
});

test("snapshotJson rebuilds only when the database has changed", () => {
  const dir = sandbox("snapshot-cache");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  journal.append({ scope: runtimeScope("session", "one"), kind: "turn.started", payload: { turnId: "a" } });
  const first = journal.snapshotJson();
  expect(JSON.parse(first)).toEqual(JSON.parse(JSON.stringify(journal.snapshot())));
  // Identity equality proves the cached string was reused, not rebuilt.
  expect(journal.snapshotJson()).toBe(first);
  journal.append({ scope: runtimeScope("session", "one"), kind: "turn.completed", payload: { turnId: "a" } });
  const second = journal.snapshotJson();
  expect(second).not.toBe(first);
  expect(JSON.parse(second).snapshotSeq).toBe(2);
  journal.close();
});

test("snapshotJson expires terminal-session edges without a database change", () => {
  const dir = sandbox("snapshot-cache-edge-expiry");
  let now = 100;
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => now });
  journal.executeOperation({
    kind: "spawn",
    conversationId: "child-expiring-edge",
    operationId: "operation-expiring-edge",
    idempotencyKey: "spawn-expiring-edge",
    engine: "codex",
    cwd: "repo",
    "prompt": "Run the fixture",
    parentConversationId: "parent",
    sessionId: "session-expiring-edge",
  });
  journal.append({
    scope: runtimeScope("session", "child-expiring-edge"),
    kind: "session-status",
    payload: { host: "dead", turn: "idle" },
  });

  const before = journal.snapshotJson();
  const beforeSnapshot = JSON.parse(before) as ReturnType<RuntimeJournal["snapshot"]>;
  expect(beforeSnapshot.edges.map((edge) => edge.id)).toEqual(["edge-operation-expiring-edge"]);
  expect(journal.snapshotJson()).toBe(before);

  now += RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS;
  expect(journal.snapshotJson()).toBe(before);
  now += 1;
  const after = journal.snapshotJson();
  const afterSnapshot = JSON.parse(after) as ReturnType<RuntimeJournal["snapshot"]>;
  expect(afterSnapshot.snapshotSeq).toBe(beforeSnapshot.snapshotSeq);
  expect(afterSnapshot.edges).toEqual([]);
  expect(journal.snapshot().edges).toEqual([]);
  journal.close();
});

test("receipt maintenance keeps only the latest engine receipt per session prefix", () => {
  const dir = sandbox("receipt-sweep-engine");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  journal.append({
    scope: runtimeScope("session", "one"),
    kind: "turn.started",
    payload: { turnId: "a" },
    producer: { kind: "codex-app-server", eventKey: "engine-host:codex:legacy-session:50" },
  });
  journal.close();
  // Legacy accumulation predating the append-path dedupe: rows the sweep,
  // not a future append in the same prefix, must reclaim.
  const raw = new Database(filename, { strict: true });
  for (let sequence = 0; sequence < 40; sequence += 1) {
    raw.query("INSERT INTO producer_receipts(producer_kind, producer_key, event_json) VALUES (?, ?, ?)")
      .run("codex-app-server", `engine-host:codex:legacy-session:${sequence}`, JSON.stringify({ seq: 1 }));
  }
  raw.close();
  const reopened = new RuntimeJournal(filename, { maxEvents: 100, now: () => 200 });
  let deleted = 0;
  for (let pass = 0; pass < 10; pass += 1) {
    const result = reopened.maintainProducerReceipts(16);
    deleted += result.deleted;
    if (result.cycled && result.deleted === 0) break;
  }
  expect(deleted).toBe(40);
  const survivors = new Database(filename, { readonly: true })
    .query<{ producer_key: string }, []>("SELECT producer_key FROM producer_receipts WHERE producer_key LIKE 'engine-host:codex:legacy-session:%'")
    .all();
  expect(survivors.map((row) => row.producer_key)).toEqual(["engine-host:codex:legacy-session:50"]);
  reopened.close();
});

test("receipt maintenance expires non-engine receipts below the compaction anchor and keeps the rest", () => {
  const dir = sandbox("receipt-sweep-anchor");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 2, now: () => 100 });
  journal.append({ scope: runtimeScope("session", "one"), kind: "turn.started", payload: { turnId: "a" }, producerKey: "native:a" });
  journal.append({ scope: runtimeScope("session", "one"), kind: "turn.completed", payload: { turnId: "a" }, producerKey: "native:b" });
  // Third append compacts the first event beneath the anchor.
  journal.append({ scope: runtimeScope("session", "one"), kind: "turn.started", payload: { turnId: "b" }, producerKey: "native:c" });
  const anchor = JSON.parse(journal.snapshotJson()).retentionFloorSeq as number;
  expect(anchor).toBeGreaterThanOrEqual(1);
  const before = new Database(filename, { readonly: true })
    .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM producer_receipts").get()!.n;
  expect(before).toBe(3);
  const result = journal.maintainProducerReceipts();
  expect(result.cycled).toBe(true);
  expect(result.deleted).toBe(1);
  const survivors = new Database(filename, { readonly: true })
    .query<{ producer_key: string }, []>("SELECT producer_key FROM producer_receipts ORDER BY producer_key").all();
  expect(survivors.map((row) => row.producer_key)).toEqual(["native:b", "native:c"]);
  journal.close();
});

test("snapshot over the socket splices the cached frame and stays a valid response", async () => {
  const dir = sandbox("snapshot-socket-splice");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { maxEvents: 100, now: () => 100 });
  journal.append({ scope: runtimeScope("session", "one"), kind: "turn.started", payload: { turnId: "a" } });
  const host = new RuntimeHost(journal);
  const socketPath = path.join(dir, "host.sock");
  const server = serveRuntimeHost(socketPath, host);
  try {
    const client = new UnixRuntimeHostClient(socketPath);
    const snapshot = await client.snapshot();
    expect(snapshot.snapshotSeq).toBe(1);
    expect(snapshot.sessions).toHaveLength(1);
  } finally {
    server.close();
    journal.close();
  }
});

test("issue 1100: tool items project into the session's live turn on both lifecycle phases and survive reopen", () => {
  const dir = sandbox("live-turn-tools");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  const scope = runtimeScope("session", "conversation_tools");
  journal.append({ scope, kind: "host.connected", payload: { conversationId: "conversation_tools", sessionKey: { engine: "codex", sessionId: "thread-tools" } } });
  journal.append({ scope, kind: "turn-started", payload: { conversationId: "conversation_tools", turnId: "turn-tools" } });
  journal.append({
    scope,
    kind: "item",
    payload: {
      conversationId: "conversation_tools",
      turnId: "turn-tools",
      phase: "started",
      item: { type: "commandExecution", id: "call_build", command: "bun run build", cwd: "/repo", status: "inProgress" },
    },
  });
  journal.append({ scope, kind: "delta", payload: { conversationId: "conversation_tools", turnId: "turn-tools", text: "Building…" } });
  journal.append({
    scope,
    kind: "item",
    payload: {
      conversationId: "conversation_tools",
      turnId: "turn-tools",
      phase: "completed",
      item: { type: "assistant", uuid: "uuid-claude-tool", message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/repo/README.md" } },
      ] } },
    },
  });
  const running = journal.sessionState("conversation_tools")?.liveTurn?.items ?? [];
  expect(running.map((item) => item.tool ? `${item.itemId}:${item.tool.status}` : `text:${item.text}`))
    .toEqual(["call_build:run", "text:Building…", "toolu_read:run"]);
  journal.append({
    scope,
    kind: "item",
    payload: {
      conversationId: "conversation_tools",
      turnId: "turn-tools",
      phase: "completed",
      item: { type: "commandExecution", id: "call_build", command: "bun run build", cwd: "/repo", status: "completed", exitCode: 1 },
    },
  });
  journal.close();

  /* A reopened journal (host restart) rebuilds the same rows from the durable events. */
  const reopened = new RuntimeJournal(filename, { maxEvents: 100, now: () => 100 });
  const items = reopened.sessionState("conversation_tools")?.liveTurn?.items ?? [];
  expect(items.map((item) => item.tool ? `${item.itemId}:${item.tool.status}` : `text:${item.text}`))
    .toEqual(["call_build:err", "text:Building…", "toolu_read:run"]);
  expect(items[0]?.tool).toMatchObject({ name: "shell", engine: "codex", args: { cmd: "bun run build", workdir: "/repo" } });
  expect(reopened.snapshot().sessions.find((session) => session.conversationId === "conversation_tools")?.liveTurn?.items).toHaveLength(3);
  reopened.close();
});

test("a settled turn reaches the completion-notice port once, and a failed consumption replays after a restart (spawn-completion-notice §2)", async () => {
  const filename = path.join(sandbox("spawn-notice-consumer"), "events.sqlite");
  const seen: string[] = [];
  let failNext = true;
  const ports = {
    taskDeliveryAcknowledged: () => undefined,
    spawnTurnEnded: (turn: { conversationId: string; turnId: string; outcome: string }) => {
      if (failNext) { failNext = false; throw new Error("state store busy"); }
      seen.push(`${turn.conversationId}:${turn.turnId}:${turn.outcome}`);
    },
  };
  const journal = new RuntimeJournal(filename);
  const host = new RuntimeHost(journal, ports);
  await host.handle({ id: "terminal", method: "append", params: { event: {
    scope: "session:conversation_child", kind: "turn-ended", payload: { conversationId: "conversation_child", turnId: "turn-one", outcome: "error" },
    producer: { kind: "claude-stream-broker", eventKey: "engine-host:claude:terminal:1" },
  } } });
  /* The port threw: nothing recorded, and the event is still owed. */
  expect(seen).toEqual([]);
  expect(journal.unconsumedEvents("orchestration")).toHaveLength(1);
  journal.close();

  const reopened = new RuntimeJournal(filename);
  const restarted = new RuntimeHost(reopened, ports);
  try {
    expect(await restarted.recoverConsumers()).toBe(1);
    expect(await restarted.recoverConsumers()).toBe(0);
    expect(seen).toEqual(["conversation_child:turn-one:error"]);
  } finally {
    reopened.close();
  }
});


test.each(["queued", "delivering", "uncertain", "native-queue"])("automatic retirement reads durable %s work beyond displayed receipts", (work) => {
  const dir = sandbox("idle-work");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_idle_work";
  const key = { engine: "codex" as const, sessionId: "idle-generation" };
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
    activeTurnId: null, writerClaim: "fixture:1", attentionIds: [],
    capabilities: { steer: true, structuredAttention: true, nativeQueue: work === "native-queue" },
  } });
  const onlyIfIdle = { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" };
  if (work === "native-queue") {
    journal.executeOperation({ kind: "native-queue", conversationId, operationId: "pending-native", idempotencyKey: "pending-native",
      action: "add", binding: { threadId: key.sessionId, accountId: null }, text: "accepted native work" });
    journal.nativeQueueTransition("pending-native", { phase: "prepared", input: [{ type: "text", text: "accepted native work" }] });
    journal.nativeQueueTransition("pending-native", { phase: "observed-queued", submission: {
      id: "native-one", clientUserMessageId: "pending-native", input: [{ type: "text", text: "accepted native work" }],
    } });
  } else {
    journal.executeOperation({ kind: "send", conversationId, operationId: "pending-send", idempotencyKey: "pending-send", policy: "queue", text: "accepted work" });
    if (work !== "queued") journal.transitionOperation("pending-send", work as "delivering" | "uncertain");
  }
  // Display retention is bounded; the work obligation is not.
  for (let i = 0; i < 9; i++) journal.executeOperation({ kind: "kill", conversationId, sessionKey: key, operationId: `operator-${i}`, idempotencyKey: `operator-${i}` });
  expect(journal.readSession({ conversationId })!.recentReceipts.some(receipt => receipt.operationId.startsWith("pending-"))).toBe(false);
  expect(journal.readSession({ conversationId })!.retirementBlocked).toBe(true);
  const retired = journal.executeOperation({ kind: "kill", conversationId, sessionKey: key, operationId: "automatic-retire", idempotencyKey: "automatic-retire", onlyIfIdle });
  expect(retired.receipt).toMatchObject({ status: "rejected", reason: "idle-retirement-deferred" });
  expect(journal.effectBatch(100, ["runtime.kill"]).some(effect => effect.payload.operationId === "automatic-retire")).toBe(false);
  journal.close();
  fs.rmSync(dir, { recursive: true, force: true });
});


test("idle health with delayed text replay defers stale retirement fences and a fresh attempt retires", () => {
  const dir = sandbox("retirement-replay");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_replayed_final";
  const sessionKey = { engine: "codex" as const, sessionId: "finished-thread" };
  const scope = { type: "session" as const, id: conversationId };
  try {
    journal.append({ scope, kind: "session-status", payload: {
      conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true },
    } });
    for (let index = 0; index < 8; index++) {
      const onlyIfIdle = { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" };
      // The host's idle projection overtakes its sequential text event pump.
      journal.append({ scope, kind: "delta", payload: { conversationId, turnId: "finished-turn", text: "earlier text " } });
      expect(journal.readSession({ conversationId })).toMatchObject({ turn: "idle", activeTurnId: null, retirementBlocked: false });
      const deferred = journal.executeOperation({ kind: "kill", conversationId, sessionKey, onlyIfIdle,
        operationId: `replay-retire-${index}`, idempotencyKey: `replay-retire-${index}` });
      expect(deferred.receipt).toMatchObject({ kind: "kill", origin: "system", status: "rejected", reason: "idle-retirement-deferred" });
    }
    // A delta between admission and the executor's claim also preserves the fence.
    const fence = { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" };
    journal.executeOperation({ kind: "kill", conversationId, sessionKey, onlyIfIdle: fence,
      operationId: "claim-race", idempotencyKey: "claim-race" });
    journal.append({ scope, kind: "turn-ended", payload: { conversationId, turnId: "finished-turn", outcome: "completed" } });
    expect(journal.transitionOperation("claim-race", "delivering").receipt)
      .toMatchObject({ origin: "system", status: "failed", reason: "idle-retirement-deferred" });
    const retry = journal.executeOperation({ kind: "kill", conversationId, sessionKey,
      onlyIfIdle: { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" },
      operationId: "fresh-retire", idempotencyKey: "fresh-retire" });
    expect(retry.receipt).toMatchObject({ origin: "system", status: "queued" });
    expect(journal.transitionOperation(retry.operationId, "delivering").receipt.status).toBe("delivering");
    expect(journal.transitionOperation(retry.operationId, "delivered").receipt).toMatchObject({ origin: "system", status: "delivered" });
    expect(journal.readSession({ conversationId })!.host).toBe("dead");
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a folded engine delta records only the text after the producer cursor it overlaps", () => {
  const dir = sandbox("folded-delta-overlap");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_folded_overlap";
  const scope = { type: "session" as const, id: conversationId };
  const delta = (sequence: number, text: string, foldedTextLengths?: number[]) => journal.append({
    scope, kind: "delta", payload: { conversationId, turnId: "turn-folded", text },
    producer: { kind: "codex-app-server", eventKey: `engine-host:codex:thread-folded:${sequence}` },
    ...(foldedTextLengths ? { foldedTextLengths } : {}),
  });
  const recorded = () => journal.replay(0).events.filter((event) => event.kind === "delta").map((event) => event.payload.text);
  try {
    // A predecessor's late append of deltas 1..3 commits first.
    delta(3, "[1][2][3]", [3, 3, 3]);
    // The successor folded 1..5 from a cursor read before that commit.
    delta(5, "[1][2][3][4][5]", [3, 3, 3, 3, 3]);
    // A group wholly behind the cursor stays a duplicate.
    const duplicate = delta(4, "[2][3][4]", [3, 3, 3]);
    expect(duplicate.producer.eventKey).toBe("engine-host:codex:thread-folded:5");
    // A group with no overlap is recorded whole.
    delta(7, "[6][7]", [3, 3]);
    expect(recorded()).toEqual(["[1][2][3]", "[4][5]", "[6][7]"]);
    expect(journal.producerCursor("codex-app-server", "engine-host:codex:thread-folded:")).toBe(7);
    expect(() => delta(9, "[8][9]", [3, 2])).toThrow("runtime folded delta lengths are invalid");
    expect(() => journal.append({ scope, kind: "item", payload: { conversationId }, foldedTextLengths: [1] }))
      .toThrow("runtime folded delta lengths are invalid");
    expect(journal.producerCursor("codex-app-server", "engine-host:codex:thread-folded:")).toBe(7);
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy retirement origin is recovered from commands on readback, snapshot and replay", () => {
  const dir = sandbox("retirement-origin");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  const conversationId = "conversation_legacy_retirement";
  const sessionKey = { engine: "codex" as const, sessionId: "legacy-thread" };
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true },
    } });
    for (const automatic of [true, false]) {
      const operationId = automatic ? "legacy-automatic" : "legacy-operator";
      const result = journal.executeOperation({ kind: "kill", conversationId, sessionKey, operationId, idempotencyKey: operationId,
        ...(automatic ? { onlyIfIdle: { revision: 999, writerClaim: "fixture:1" } } : {}),
      });
      const legacy = { ...result.receipt };
      delete legacy.origin;
      const db = new Database(filename);
      try {
        db.query("UPDATE operations SET receipt_json = ? WHERE operation_id = ?").run(JSON.stringify(legacy), operationId);
      } finally { db.close(); }
      const event = journal.append({ scope: { type: "operation", id: operationId }, kind: "receipt",
        payload: legacy as unknown as Record<string, unknown> });
      const origin = automatic ? "system" : "operator";
      expect(journal.operationResult(operationId)!.receipt.origin).toBe(origin);
      expect(journal.readSession({ conversationId })!.recentReceipts.find(receipt => receipt.operationId === operationId)?.origin).toBe(origin);
      const snapshot = journal.snapshot();
      expect(snapshot.recentOperations.find(receipt => receipt.operationId === operationId)?.origin).toBe(origin);
      expect(snapshot.sessions[0].recentReceipts.find(receipt => receipt.operationId === operationId)?.origin).toBe(origin);
      expect(journal.replay(event.seq - 1).events[0].payload.origin).toBe(origin);
    }
    // Reopening verifies the durable event hash chain before admitting reads.
    const reopened = new RuntimeJournal(filename, { structuredHosts: true });
    try {
      expect(reopened.operationResult("legacy-automatic")!.receipt.origin).toBe("system");
      expect(reopened.operationResult("legacy-operator")!.receipt.origin).toBe("operator");
    } finally { reopened.close(); }
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic receipt origin survives pruning of its terminal command", () => {
  const dir = sandbox("retirement-origin-retention");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_retirement_retention";
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: "retention-thread" },
      hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true },
    } });
    journal.executeOperation({ kind: "kill", operationId: "retention-retire", idempotencyKey: "retention-retire",
      conversationId, sessionKey: { engine: "codex", sessionId: "retention-thread" },
      onlyIfIdle: { revision: 999, writerClaim: "fixture:1" } });
    for (let index = 0; index < 3; index++) journal.append({ scope: { type: "session", id: conversationId }, kind: "limits", payload: {} });
    journal.compact(1);
    expect(journal.operationResult("retention-retire")).toBeNull();
    expect(journal.readSession({ conversationId })!.recentReceipts[0]).toMatchObject({ kind: "kill", origin: "system", status: "rejected" });
    expect(journal.snapshot().sessions[0].recentReceipts[0].origin).toBe("system");
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["work-first", "retirement-first"])("automatic retirement claim serializes new work: %s", (ordering) => {
  const dir = sandbox("retirement-claim");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_retirement_claim";
  const key = { engine: "codex" as const, sessionId: "claimed-generation" };
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
    writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  const onlyIfIdle = { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" };
  journal.executeOperation({ kind: "kill", operationId: "retire-claim", idempotencyKey: "retire-claim", conversationId, sessionKey: key, onlyIfIdle });
  const send = (id: string) => journal.executeOperation({ kind: "send", operationId: id, idempotencyKey: id, conversationId, text: "new work", policy: "queue" });
  if (ordering === "work-first") {
    expect(send("work-first").receipt.status).toBe("queued");
    const claimed = journal.transitionOperation("retire-claim", "delivering");
    expect(claimed.receipt).toMatchObject({ status: "failed", reason: "idle-retirement-deferred" });
    expect(journal.operationResult("work-first")!.receipt.status).toBe("queued");
  } else {
    expect(journal.transitionOperation("retire-claim", "delivering").receipt.status).toBe("delivering");
    expect(send("racing-send").receipt).toMatchObject({ status: "rejected", reason: "idle-retirement-in-progress" });
    const native = journal.executeOperation({ kind: "native-queue", operationId: "racing-native", idempotencyKey: "racing-native",
      conversationId, action: "add", binding: { threadId: key.sessionId, accountId: null }, text: "new native work" });
    expect(native.receipt.status).toBe("rejected");
    expect(journal.nativeQueueRead(conversationId)).toEqual([]);
    expect(journal.effectBatch(100).every(effect => effect.payload.operationId === "retire-claim")).toBe(true);
    // A refused teardown releases its admission barrier, allowing a retry.
    journal.transitionOperation("retire-claim", "failed", { reason: "idle-retirement-deferred" });
    expect(send("work-after-release").receipt.status).toBe("queued");
  }
  journal.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("automatic retirement claim blocks in-place retry without consuming its action", () => {
  const dir = sandbox("retirement-retry");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_retirement_retry";
  const key = { engine: "codex" as const, sessionId: "retry-generation" };
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
      activeTurnId: null, writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true },
    } });
    journal.executeOperation({ kind: "send", operationId: "retry-send", idempotencyKey: "retry-send",
      conversationId, text: "retry work", policy: "queue" });
    journal.transitionOperation("retry-send", "failed", { reason: "fixture-failure" });
    const session = journal.readSession({ conversationId })!;
    journal.executeOperation({ kind: "kill", operationId: "retry-retire", idempotencyKey: "retry-retire", conversationId,
      sessionKey: key, onlyIfIdle: { revision: session.revision, writerClaim: "fixture:1" } });
    expect(journal.transitionOperation("retry-retire", "delivering").receipt.status).toBe("delivering");
    expect(() => journal.retryOperation("retry-send")).toThrow("idle-retirement-in-progress");
    expect(journal.operationResult("retry-send")!.receipt.status).toBe("failed");
    expect(journal.effectBatch(100).every(effect => effect.payload.operationId === "retry-retire")).toBe(true);
    journal.transitionOperation("retry-retire", "failed", { reason: "idle-retirement-deferred" });
    expect(journal.retryOperation("retry-send").receipt.status).toBe("queued");
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["before-admission", "before-claim"])("automatic retirement protects a rearmed retry parent %s", (timing) => {
  const dir = sandbox("retirement-retry-parent");
  const journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_retry_parent";
  const key = { engine: "codex" as const, sessionId: "retry-parent-generation" };
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle",
      activeTurnId: null, writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true },
    } });
    journal.executeOperation({ kind: "send", operationId: "retry-parent", idempotencyKey: "retry-parent",
      conversationId, text: "accepted parent work", policy: "queue" });
    journal.transitionOperation("retry-parent", "failed", { reason: "fixture-failure" });
    const successor = journal.retryOperation("retry-parent", "successor-key");
    journal.transitionOperation(successor.operationId, "failed", { reason: "fixture-failure" });
    const session = journal.readSession({ conversationId })!;
    const kill = { kind: "kill" as const, operationId: "parent-retire", idempotencyKey: "parent-retire", conversationId,
      sessionKey: key, onlyIfIdle: { revision: session.revision, writerClaim: "fixture:1" } };
    if (timing === "before-claim") expect(journal.executeOperation(kill).receipt.status).toBe("queued");
    expect(journal.retryOperation("retry-parent").receipt.status).toBe("queued");
    expect(journal.readSession({ conversationId })!.retirementBlocked).toBe(true);
    const retire = timing === "before-claim"
      ? journal.transitionOperation("parent-retire", "delivering") : journal.executeOperation(kill);
    expect(retire.receipt).toMatchObject({ status: timing === "before-claim" ? "failed" : "rejected", reason: "idle-retirement-deferred" });
    expect(journal.effectBatch(100, ["runtime.kill"])).toEqual([]);
    expect(journal.operationResult("retry-parent")!.receipt.status).toBe("queued");
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["live", "unverified", "dead"])("automatic retirement claim protects the executor lifetime: %s", async (scenario) => {
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const dir = sandbox("retirement-owner");
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  const recordedPid = child.pid;
  const identity = captureProcessIdentity(recordedPid);
  const owner = { executorId: "executor-a", process: scenario === "unverified" ? { ...identity, bootEpoch: null } : identity };
  const contender = { executorId: "executor-b", process: captureProcessIdentity(process.pid) };
  let journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  try {
    const conversationId = "conversation_retirement_owner";
    const key = { engine: "codex" as const, sessionId: "owner-generation" };
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true },
    } });
    const session = journal.readSession({ conversationId })!;
    const kill = (id: string) => journal.executeOperation({ kind: "kill", operationId: id, idempotencyKey: id,
      conversationId, sessionKey: key, onlyIfIdle: { revision: session.revision, writerClaim: session.writerClaim! } });
    kill("exclusive-retire");
    kill("second-retire");
    expect(journal.transitionOperation("exclusive-retire", "delivering", {}, { retirementClaim: owner,
      fromStatuses: ["queued", "pending"] }).receipt.retirementClaim).toEqual(owner);
    // Ownership survives journal reopen / runtime-host replacement.
    journal.close();
    journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
    expect(journal.transitionOperation("second-retire", "delivering", {}, { retirementClaim: contender,
      fromStatuses: ["queued", "pending"] }).receipt.status).toBe("failed");
    for (const status of ["failed", "uncertain", "delivered", "delivering", "queued"] as const) {
      expect(() => journal.transitionOperation("exclusive-retire", status, { reason: "foreign executor" })).toThrow("another executor");
      expect(() => journal.transitionOperation("exclusive-retire", status, {}, { retirementClaim: contender })).toThrow("another executor");
    }
    expect(journal.executeOperation({ kind: "send", operationId: "owner-racing-send", idempotencyKey: "owner-racing-send",
      conversationId, policy: "queue", text: "new work" }).receipt.status).toBe("rejected");
    if (scenario === "dead") {
      child.kill(9);
      await child.exited;
      expect(journal.transitionOperation("exclusive-retire", "queued", {}, { retirementClaim: contender }).receipt.retirementClaim).toBeNull();
      expect(journal.executeOperation({ kind: "send", operationId: "owner-held-send", idempotencyKey: "owner-held-send",
        conversationId, policy: "queue", text: "after actuation" }).receipt.status).toBe("queued");
      journal.transitionOperation("exclusive-retire", "failed", { reason: "fixture-released" }, { fromStatuses: ["queued"] });
    } else {
      // The executor releases only after its own actuation has returned.
      expect(journal.transitionOperation("exclusive-retire", "failed", {}, { retirementClaim: owner }).receipt.retirementClaim).toBeNull();
    }
    expect(journal.executeOperation({ kind: "send", operationId: "owner-next-send", idempotencyKey: "owner-next-send",
      conversationId, policy: "queue", text: "after actuation" }).receipt.status).toBe("queued");
  } finally {
    journal.close();
    if (child.exitCode === null) child.kill(9);
    await child.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* The status mark (docs/design/update-drain-liveness.md, R5): what a named
   writer published, kept through every write that names no writer. */
test("a session row records what its named writer published and keeps it through every other write", () => {
  const journal = new RuntimeJournal(path.join(sandbox("writer-status"), "events.sqlite"), { structuredHosts: true, now: () => 100 });
  const key = { engine: "codex" as const, sessionId: "session-b" };
  const publish = (payload: Record<string, unknown>) => journal.append({ scope: runtimeScope("session", "conv-mark"), kind: "session-status",
    producer: { kind: "codex-app-server", eventKey: `publish-${Math.random()}` },
    payload: { conversationId: "conv-mark", sessionKey: key, hostKind: "codex-app-server", provenance: "structured", ...payload } });
  const mark = () => journal.readSession({ conversationId: "conv-mark" })?.writerStatus;
  const fence = "structured-host:{\"pid\":1}:2";
  publish({ host: "hosted", turn: "running", activeTurnId: "b-turn", writerClaim: fence });
  const recorded: RuntimeWriterStatus = { sessionKey: key, writerClaim: fence, host: "hosted", turn: "running", activeTurnId: "b-turn" };
  expect(mark()).toEqual(recorded);
  // A publication that omits a status field leaves the previous record.
  publish({ host: "hosted", turn: "idle", writerClaim: fence });
  expect(mark()).toEqual(recorded);
  // A turn event, an interrupt request and a publication with no fence change the row and keep the record.
  const ended = projectEngineHostEvent("conv-mark", "codex:session-a", { kind: "turn-ended", turnId: "a-turn", seq: 1, status: "completed" } as never)!;
  journal.append(ended);
  journal.executeOperation({ kind: "interrupt", conversationId: "conv-mark", operationId: "op-interrupt", idempotencyKey: "interrupt", turnId: null });
  publish({ host: "unhosted", turn: "unknown", activeTurnId: null });
  expect(journal.readSession({ conversationId: "conv-mark" })).toMatchObject({ host: "unhosted", turn: "unknown", writerClaim: fence });
  expect(mark()).toEqual(recorded);
  // A mark sent in a payload is discarded.
  publish({ host: "hosted", turn: "idle", activeTurnId: null, writerStatus: { ...recorded, turn: "idle" } });
  expect(mark()).toEqual(recorded);
  // A `null` publication names no writer: the record stays, and the row no longer carries its fence.
  publish({ host: "hosted", turn: "idle", activeTurnId: null, writerClaim: null });
  expect(journal.readSession({ conversationId: "conv-mark" })).toMatchObject({ writerClaim: null, writerStatus: recorded });
  // The next named publication records its own statement, and the snapshot returns it too.
  publish({ host: "hosted", turn: "idle", activeTurnId: null, writerClaim: fence });
  expect(mark()).toEqual({ ...recorded, turn: "idle", activeTurnId: null });
  expect(journal.snapshot().sessions.find((session) => session.conversationId === "conv-mark")?.writerStatus).toEqual({ ...recorded, turn: "idle", activeTurnId: null });
  journal.close();
});

test.each(["unchanged", "active", "answered", "writer", "queued"] as const)("idle continuation fence checks admission and execution: %s", change => {
  const dir = sandbox("idle-continuation");
  let journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  const conversationId = "conversation_continuation";
  const key = { engine: "codex" as const, sessionId: "continuation-generation" };
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
    writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  const onlyIfIdle = { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" };
  const command = { kind: "send" as const, conversationId, operationId: "automatic", idempotencyKey: "automatic", text: "continue",
    policy: "queue" as const, turnId: null, onlyIfIdle };
  expect(journal.executeOperation(command).receipt.status).toBe("queued");
  journal.close();
  journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  expect(journal.nativeQueueRead(conversationId)).toHaveLength(0);
  if (change === "active" || change === "answered") {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "turn-started", payload: { conversationId, turnId: "operator-turn" } });
    if (change === "answered") journal.append({ scope: { type: "session", id: conversationId }, kind: "turn-completed", payload: { conversationId, turnId: "operator-turn" } });
  } else if (change === "writer") {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: { conversationId, writerClaim: "fixture:2" } });
  } else if (change === "queued") {
    journal.executeOperation({ kind: "send", conversationId, operationId: "operator", idempotencyKey: "operator", text: "my answer", policy: "queue" });
  }
  const claimed = journal.transitionOperation("automatic", "delivering");
  expect(claimed.receipt.status).toBe(change === "unchanged" ? "delivering" : "failed");
  if (change !== "unchanged") {
    expect(claimed.receipt.reason).toBe("idle-continuation-pre-execution-refused");
    expect(journal.executeOperation({ ...command, operationId: "later", idempotencyKey: "later" }).receipt.status).toBe("rejected");
    expect(journal.effectBatch(100, ["runtime.send"]).some(effect => effect.payload.operationId === "automatic")).toBe(false);
  }
  journal.close();
  fs.rmSync(dir, { recursive: true, force: true });
});


test.each(["admission", "execution"].flatMap(timing => ["operator", "agent"].flatMap(origin =>
  ["queued", "failed"].map(status => ({ timing, origin, status })))))
("idle continuation retains stop intent at $timing ($origin, $status)", ({ timing, origin, status }) => {
  const filename = path.join(sandbox("idle-stop-intent"), "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  const conversationId = "conversation_idle_stop_intent";
  const sessionKey = { engine: "codex" as const, sessionId: "idle-stop-generation" };
  journal.append({ scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
    conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null, writerClaim: "idle-stop-writer", attentionIds: [],
    capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  const revision = journal.readSession({ conversationId })!.revision;
  const command = { kind: "send" as const, conversationId, operationId: "idle-resume", idempotencyKey: "idle-resume",
    text: "continue", policy: "queue" as const, turnId: null, onlyIfIdle: { revision, writerClaim: "idle-stop-writer" } };
  if (timing === "execution") expect(journal.executeOperation(command).receipt.status).toBe("queued");
  journal.executeOperation({ kind: "kill", conversationId, sessionKey, operationId: "operator-stop-intent", idempotencyKey: "operator-stop-intent",
    origin: { kind: origin as "operator" | "agent" } });
  if (status === "failed") journal.transitionOperation("operator-stop-intent", "failed", { reason: "termination unavailable" });
  expect(journal.readSession({ conversationId })!.turn).toBe("idle");
  if (origin === "agent") expect(journal.readSession({ conversationId })!.revision).toBe(revision);
  if (timing === "admission") command.onlyIfIdle.revision = journal.readSession({ conversationId })!.revision;
  journal.append({ scope: runtimeScope("session", "conversation_unrelated"), kind: "delta", payload: { text: "later history" } });
  journal.compact(1);
  journal.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  try {
    const receipt = timing === "admission" ? journal.executeOperation(command).receipt
      : journal.transitionOperation("idle-resume", "delivering").receipt;
    expect(receipt.status).toBe(origin === "agent" ? timing === "admission" ? "queued" : "delivering"
      : timing === "admission" ? "rejected" : "failed");
    if (origin === "operator") {
      expect(receipt.reason).toBe(timing === "admission" ? "idle-continuation-cancelled" : "idle-continuation-pre-execution-refused");
      expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
    }
  } finally { journal.close(); }
});

test("older kill acknowledgements preserve the newer idle stop at the same timestamp", () => {
  const filename = path.join(sandbox("stop-admission-order"), "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
  const conversationId = "conversation_stop_order";
  const sessionKey = { engine: "codex" as const, sessionId: "stop-order-generation" };
  const publish = () => journal.append({ scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
    conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
    writerClaim: "stop-order-writer", attentionIds: [], capabilities: { steer: true, structuredAttention: true },
  } });
  publish();
  for (const operationId of ["older-stop", "newer-stop"]) {
    if (operationId === "newer-stop") publish();
    journal.executeOperation({ kind: "kill", conversationId, sessionKey, operationId, idempotencyKey: operationId, origin: { kind: "operator" } });
  }
  const revision = journal.readSession({ conversationId })!.revision;
  journal.transitionOperation("older-stop", "failed", { reason: "late termination failure" });
  journal.compact(1);
  journal.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  try {
    expect(journal.effectBatch(100, ["runtime.stop-boundary"])[0]!.payload).toMatchObject({ operationId: "newer-stop", sessionRevision: revision });
    expect(journal.executeOperation({ kind: "send", conversationId, operationId: "automatic-after-stop", idempotencyKey: "automatic-after-stop",
      text: "continue", policy: "queue", turnId: null, onlyIfIdle: { revision, writerClaim: "stop-order-writer" } }).receipt.status).toBe("rejected");
  } finally { journal.close(); }
});

test("older and newer stop ordering survives compaction and journal reopen", () => {
  const filename = path.join(sandbox("semantic-stop-order"), "events.sqlite");
  const conversationId = "conversation_semantic_stop_order";
  const key = { engine: "codex" as const, sessionId: "semantic-stop-generation" };
  const publish = (journal: RuntimeJournal, host: "hosted" | "unhosted" = "unhosted", writerClaim: string | null = null) => journal.append({
    scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
    conversationId, sessionKey: key, hostKind: "codex-app-server", host, turn: "idle", activeTurnId: null,
    writerClaim, idleSubject: "a".repeat(48), idleBoundary: "b".repeat(64), attentionIds: [],
    capabilities: { steer: true, structuredAttention: true },
  } });
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.executeOperation({ kind: "kill", conversationId, sessionKey: key, operationId: "old-stop", idempotencyKey: "old-stop",
    origin: { kind: "operator" } });
  journal.transitionOperation("old-stop", "failed", { reason: "termination unavailable" });
  try {
    publish(journal, "hosted", "fresh-writer:2");
    const fence = runtimeIdleFence(journal.readSession({ conversationId })!, "fresh-writer:2");
    expect(fence.witness).toBeDefined();
    const fresh = journal.executeOperation({ kind: "send", conversationId, operationId: "fresh-continuation",
      idempotencyKey: "fresh-continuation", text: "continue", policy: "queue", turnId: null, onlyIfIdle: fence });
    expect(fresh.receipt).toMatchObject({ status: "queued" });
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(journal.transitionOperation("fresh-continuation", "delivering").receipt.status).toBe("delivering");
    journal.transitionOperation("fresh-continuation", "failed", { reason: "test settled" });

    expect(journal.executeOperation({ kind: "send", conversationId, operationId: "after-old-stop",
      idempotencyKey: "after-old-stop", text: "continue after old stop", policy: "queue", turnId: null, onlyIfIdle: fence }).receipt.status).toBe("queued");
    journal.executeOperation({ kind: "kill", conversationId, sessionKey: key, operationId: "new-stop", idempotencyKey: "new-stop",
      origin: { kind: "operator" } });
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(journal.transitionOperation("after-old-stop", "delivering").receipt).toMatchObject({
      status: "failed", reason: "idle-continuation-pre-execution-refused",
    });
    expect(journal.executeOperation({ kind: "send", conversationId, operationId: "after-new-stop",
      idempotencyKey: "after-new-stop", text: "continue again", policy: "queue", turnId: null, onlyIfIdle: fence }).receipt.status).toBe("rejected");
    expect(journal.effectBatch(100, ["runtime.send"])).toEqual([]);
  } finally { journal.close(); fs.rmSync(path.dirname(filename), { recursive: true, force: true }); }
});

test.each([false, true])("a base-release failed stop fences its admitted continuation after upgrade (compact=%s)", compact => {
  const filename = path.join(sandbox("legacy-pending-continuation"), "events.sqlite");
  const conversationId = "conversation_legacy_pending";
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  journal.append({ scope: runtimeScope("session", conversationId), kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "codex", sessionId: "legacy-pending-generation" }, hostKind: "codex-app-server",
    host: "hosted", turn: "idle", activeTurnId: null, writerClaim: "legacy-pending-writer", attentionIds: [],
    capabilities: { steer: true, structuredAttention: true },
  } });
  journal.close();
  // Operation and outbox rows generated by the base journal. Its failed kill
  // kept the idle revision and still allowed the earlier send to be claimed.
  const database = new Database(filename);
  const send = { contentDigest: "951e6180e1d2ba01a89db907bbe4e03707e3c111f15005e6731c067cac598376", conversationId,
    idempotencyKey: "legacy-pending-send", kind: "send", onlyIfIdle: { revision: 1, writerClaim: "legacy-pending-writer" }, policy: "queue", text: "continue", turnId: null };
  const stamp = { admittedAt: "1970-01-01T00:00:01.000Z", at: "1970-01-01T00:00:01.000Z", conversationId, turnId: null };
  const rows = [
    { id: "legacy-pending-send", seq: 2, hash: "b0b000e96d1e5b39ab7f17ad8c0bb6586434acdd01f4d6b61eadab7eac04c103", request: send,
      receipt: { ...stamp, idempotencyKey: "legacy-pending-send", imageCount: 0, kind: "send", operationId: "legacy-pending-send",
        queuePosition: 1, reason: null, revision: 1, status: "queued", text: "continue" } },
    { id: "legacy-pending-stop", seq: 4, hash: "f8f3abacdfd4b775405e09dcdcb8f45c8674c0470aabab939cec046794a9b868",
      request: { conversationId, idempotencyKey: "legacy-pending-stop", kind: "kill", sessionKey: { engine: "codex", sessionId: "legacy-pending-generation" } },
      receipt: { ...stamp, idempotencyKey: "legacy-pending-stop", kind: "kill", operationId: "legacy-pending-stop", origin: "operator",
        queuePosition: null, reason: "termination unavailable", revision: 2, status: "failed", text: null } },
  ];
  for (const row of rows) database.query("INSERT INTO operations(operation_id, conversation_id, idempotency_key, request_hash, request_json, receipt_json, event_seq) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(row.id, conversationId, row.id, row.hash, JSON.stringify(row.request), JSON.stringify(row.receipt), row.seq);
  database.query("INSERT INTO outbox(id, kind, payload_json, event_seq, state) VALUES (?, ?, ?, ?, ?)")
    .run("effect:legacy-pending-send", "runtime.send", JSON.stringify({ ...send, operationId: "legacy-pending-send" }), 2, "pending");
  database.query("INSERT INTO outbox(id, kind, payload_json, event_seq, state) VALUES (?, ?, ?, ?, ?)")
    .run("effect:legacy-pending-stop", "runtime.kill", "{}", 3, "completed");
  database.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  try {
    if (compact) {
      for (let n = 0; n < 5; n++) journal.append({ scope: runtimeScope("session", "conversation_other"), kind: "delta", payload: { text: "later history" } });
      journal.compact(1);
      expect(journal.operationResult("legacy-pending-stop")).toBeNull();
    }
    expect(journal.readSession({ conversationId })!.revision).toBe(1);
    expect(journal.transitionOperation("legacy-pending-send", "delivering").receipt).toMatchObject({ status: "failed", reason: "idle-continuation-pre-execution-refused" });
    expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
  } finally { journal.close(); }
});

test("provider recovery authority survives normalized kill cold journal reopen", () => {
  const dir = sandbox("provider-retirement");
  let journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
  try {
    const conversationId = "conversation_provider_retirement";
    const sessionKey = { engine: "codex" as const, sessionId: "provider-generation" };
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
      writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true },
    } });
    const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: "fixture-control" };
    const command = { kind: "kill" as const, conversationId, sessionKey, operationId: "provider-retire", idempotencyKey: "provider-retire",
      onlyIfIdle: { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" }, providerRecovery };
    expect(journal.executeOperation(command).receipt.status).toBe("queued");
    journal.close();
    journal = new RuntimeJournal(path.join(dir, "events.sqlite"), { structuredHosts: true });
    expect(journal.effectBatch(100, ["runtime.kill"])[0]?.payload).toMatchObject({ providerRecovery });
    expect(journal.executeOperation(command).receipt.operationId).toBe("provider-retire");
    expect(() => journal.executeOperation({ ...command, providerRecovery: { ...providerRecovery, turnTs: 43 } })).toThrow();
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each([false, true])("idle continuation pre-execution proof survives journal reopen (claimed=%s)", claimed => {
  const dir = sandbox("idle-continuation-proof");
  const filename = path.join(dir, "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  const conversationId = "conversation_continuation_proof";
  const key = { engine: "codex" as const, sessionId: "continuation-generation" };
  const publish = () => journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null,
    writerClaim: "fixture:1", attentionIds: [], capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  publish();
  const onlyIfIdle = { revision: journal.readSession({ conversationId })!.revision, writerClaim: "fixture:1" };
  expect(journal.executeOperation({ kind: "send", conversationId, operationId: "automatic", idempotencyKey: "automatic", text: "continue", policy: "queue", turnId: null, onlyIfIdle }).receipt.status).toBe("queued");
  if (claimed) expect(journal.transitionOperation("automatic", "delivering").receipt.status).toBe("delivering");
  publish();
  const reason = claimed ? "idle-continuation-cancelled" : "idle-continuation-pre-execution-refused";
  const refused = claimed ? journal.transitionOperation("automatic", "failed", { reason }) : journal.transitionOperation("automatic", "delivering");
  expect(refused.receipt).toMatchObject({ status: "failed", reason });
  journal.close();
  journal = new RuntimeJournal(filename, { structuredHosts: true });
  expect(journal.operationResult("automatic")?.receipt).toMatchObject({ status: "failed", reason });
  expect(journal.effectBatch(100, ["runtime.send"])).toHaveLength(0);
  journal.close();
  fs.rmSync(dir, { recursive: true, force: true });
});


test("a kill receipt retains its first send cohort across transitions and a process restart", () => {
  const dir = sandbox("kill-cohort-restart");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  try {
    const command = { kind: "kill" as const, conversationId: "conversation_cohort", operationId: "cohort-stop", idempotencyKey: "cohort-stop",
      sessionKey: { engine: "codex" as const, sessionId: "cohort-generation" }, pendingSendIds: ["send-before"] };
    expect(journal.executeOperation(command).receipt.pendingSendIds).toEqual(["send-before"]);
    journal.transitionOperation(command.operationId, "failed", { reason: "target unavailable" });
    journal.close();
    const child = Bun.spawnSync({ cmd: [process.execPath, "-e", `
      import { RuntimeJournal } from "./src/runtime-host/journal.ts";
      const journal = new RuntimeJournal(process.env.LLV_TEST_JOURNAL, { structuredHosts: true });
      try {
        const command = ${JSON.stringify(command)};
        command.pendingSendIds = ["send-later"];
        const replay = journal.executeOperation(command);
        console.log(JSON.stringify({ replay, status: journal.operationResult(command.operationId) }));
      } finally { journal.close(); }
    `], cwd: process.cwd(), env: { ...process.env, LLV_TEST_JOURNAL: filename }, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    const result = JSON.parse(new TextDecoder().decode(child.stdout));
    expect(result.replay).toMatchObject({ replayed: true, receipt: { status: "failed", pendingSendIds: ["send-before"] } });
    expect(result.status.receipt.pendingSendIds).toEqual(["send-before"]);
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a replay after generation succession and a process restart keeps the kill targets first admitted", () => {
  const dir = sandbox("kill-targets");
  const filename = path.join(dir, "events.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  try {
    const command = { kind: "kill" as const, conversationId: "conversation_cohort", operationId: "cohort-stop", idempotencyKey: "cohort-stop",
      sessionKey: { engine: "claude" as const, sessionId: "second" }, targets: [
        { sessionId: "second", claimEpoch: 2, process: null },
        { sessionId: "first", claimEpoch: 1, process: { pid: 123, startIdentity: "fixture-start", bootEpoch: "fixture-boot" } },
      ] };
    expect(journal.executeOperation(command).receipt.status).toBe("queued");
    journal.close();
    const child = Bun.spawnSync({ cmd: [process.execPath, "-e", `
      import { RuntimeJournal } from "./src/runtime-host/journal.ts";
      const journal = new RuntimeJournal(process.env.LLV_TEST_JOURNAL, { structuredHosts: true });
      try {
        const command = ${JSON.stringify(command)};
        command.sessionKey.sessionId = "third";
        command.targets = [{ sessionId: "third", claimEpoch: 3, process: null }];
        const replay = journal.executeOperation(command);
        const effects = journal.effectBatch(10, ["runtime.kill"]);
        console.log(JSON.stringify({ replay, effects }));
      } finally { journal.close(); }
    `], cwd: process.cwd(), env: { ...process.env, LLV_TEST_JOURNAL: filename }, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    const { replay, effects } = JSON.parse(new TextDecoder().decode(child.stdout));
    expect(replay).toMatchObject({ replayed: true, operationId: command.operationId, receipt: { status: "queued" } });
    expect(effects).toContainEqual(expect.objectContaining({ kind: "runtime.kill",
      payload: expect.objectContaining({ sessionKey: command.sessionKey, targets: command.targets }) }));
  } finally {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const kind of ["kill", "send"] as const) {
  test.each(["status", "late-delta", "late-terminal", "new-turn", "writer", "process", "legacy"] as const)(
    `idle ${kind} claims its original bound host after %s`, change => {
      const dir = sandbox("idle-witness");
      const journal = new RuntimeJournal(path.join(dir, "journal.sqlite"), { structuredHosts: true });
      try {
        const conversationId = "conversation_idle_witness";
        const scope = { type: "session" as const, id: conversationId };
        const sessionKey = { engine: "codex" as const, sessionId: "idle-generation" };
        const status = { conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted", turn: "idle",
          writerClaim: "fixture:1", activeTurnId: null, attentionIds: [], idleSubject: "b".repeat(48) };
        journal.append({ scope, kind: "session-status", payload: status });
        const original = journal.readSession({ conversationId })!;
        const onlyIfIdle = change === "legacy" ? { revision: original.revision, writerClaim: status.writerClaim }
          : runtimeIdleFence(original, status.writerClaim);
        const base = { conversationId, operationId: "conditional-action", idempotencyKey: "conditional-action", onlyIfIdle };
        const accepted = journal.executeOperation(kind === "kill" ? { ...base, kind, sessionKey }
          : { ...base, kind, policy: "queue", turnId: null, text: "Continue" });
        expect(accepted.receipt.status).toBe("queued");
        if (change === "new-turn") journal.append({ scope, kind: "turn-started", payload: { turnId: "next" } });
        if (change === "new-turn" || change === "late-terminal") journal.append({ scope, kind: "turn-ended", payload: { turnId: "next" } });
        if (change === "late-delta") journal.append({ scope, kind: "delta", payload: { turnId: "closed", text: "last" } });
        journal.append({ scope, kind: "session-status", payload: { ...status,
          ...(change === "writer" ? { writerClaim: "fixture:2" } : {}),
          ...(change === "process" ? { idleSubject: "c".repeat(48) } : {}) } });
        expect(journal.readSession({ conversationId })!.revision).toBeGreaterThan(original.revision);
        const result = journal.transitionOperation(base.operationId, "delivering");
        expect(result.receipt.status).toBe(change === "status" ? "delivering" : "failed");
      } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
    });
}

test("an operator stop after claim survives identical idle publications and journal reopen", () => {
  const dir = sandbox("claimed-continuation");
  const filename = path.join(dir, "events.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  try {
    const conversationId = "conversation_claimed";
    const scope = runtimeScope("session", conversationId);
    const sessionKey = { engine: "claude" as const, sessionId: "generation" };
    const payload = { conversationId, sessionKey, idleSubject: "a".repeat(48), writerClaim: "writer:1",
      hostKind: "claude-broker", host: "hosted", turn: "idle", activeTurnId: null, attentionIds: [] };
    const publish = () => journal.append({ scope, kind: "session-status", payload });
    publish();
    const id = "claimed-continuation";
    journal.executeOperation({ kind: "send", conversationId, operationId: id, idempotencyKey: id, text: "continue", policy: "queue",
      turnId: null, onlyIfIdle: runtimeIdleFence(journal.readSession({ conversationId })!, payload.writerClaim) });
    expect(journal.transitionOperation(id, "delivering").receipt.status).toBe("delivering");
    const read = () => journal.readSession({ conversationId, idleContinuationId: id })!.idleContinuationCurrent;
    expect(read()).toBe(true);
    publish();
    journal.executeOperation({ kind: "kill", conversationId, sessionKey, operationId: "stop-intent", idempotencyKey: "stop-intent",
      origin: { kind: "operator" } });
    publish();
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(read()).toBe(false);
  } finally { journal.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
