import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { accountManager } from "@/lib/accounts/manager";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { UnixRuntimeHostClient } from "@/lib/runtime/client";
import { encodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText.server";
import { deliveryDedupToken, nativeQueueDeliveryKey } from "@/lib/runtime/deliveryDedup";
import { settleNativeQueueEntry } from "@/lib/runtime/nativeQueueSettlement";
import { structuredContentDigest } from "@/lib/runtime/structuredContent";
import { RuntimeJournal } from "@/runtime-host/journal";
import { readAnswerRecord } from "./answers";
import { codexOwnerQuotaFailure, readOwnerQuotaFailure, type OwnerQuotaCut } from "./ownerQuota";
import { observeOwnerContinuation, runOwnerAgent, type OwnerRunPorts } from "./ownerRun";
import { requestSchema } from "./protocol";
import { contextRequest, relayReply } from "./request.fixture";
import { runClaimedRequest } from "./runner";
import { newTargetSettings, readRunLedger, updateRelayStore, type PairedRelay } from "./store";
import { setRelaySwitch } from "./switches";
import { startTestRelay } from "./testRelay";

const now = Date.parse("2026-11-16T12:00:00Z");
const at = new Date(now).toISOString();
const fixtureConversationId = "conversation_owner_quota_fixture";
const requestId = "owner_quota_fixture";
const operationId = `relay-owner-${requestId}`;
const exhaustion = "You've hit your usage limit.";
const event = (type: string, fields: Record<string, unknown> = {}) => ({ type: "event_msg", timestamp: at, payload: { type, ...fields } });
const stepStart = (turnId: string) => event("task_started", { turn_id: turnId });
const taskComplete = (turnId: string, last_agent_message: string | null) => event("task_complete", { turn_id: turnId, last_agent_message });
const userText = (id: string) => `<!-- llv:structured-user dedup=${deliveryDedupToken(id)} -->\nCurrent instruction`;
const requestEcho = (id: string) => event("user_message", { message: userText(id) });
const usageError = (code = "usage_limit_exceeded") => event("error", { message: exhaustion, codex_error_info: code });
const current = [stepStart("current"), requestEcho(operationId), usageError(), taskComplete("current", null)];
const nativeTurn = (text: string) => [
  stepStart("current"),
  { type: "turn_context", timestamp: at, payload: { turn_id: "current" } },
  { type: "response_item", timestamp: at, payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
  event("item_completed", { turn_id: "current", item: { type: "UserMessage", content: [{ type: "text", text }] } }),
  event("token_count"),
  event("task_complete", { turn_id: "current", last_agent_message: null, error: { codex_error_info: "usage_limit_exceeded" } }),
];
const legacyDirectTurn = nativeTurn(userText(operationId));

function nativeQuotaFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-native-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true, now: () => now });
  const transcript = path.join(root, "quota.jsonl");
  fs.writeFileSync(transcript, "");
  const accountId = "account-a";
  registry.reconcileConversations([{ engine: "codex", path: transcript, accountId,
    launchProfile: emptyLaunchProfile({ model: "fixture-model", effort: "low", cwd: root, project: "dir-quota-fixture" }),
    turn: { state: "terminal", source: "lifecycle", terminalAt: at }, observedAt: at }]);
  const conversation = registry.conversationForPath(transcript)!;
  const generation = conversation.generations.at(-1)!;
  journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
    conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: generation.id },
    hostKind: "codex-app-server", host: "hosted", turn: "idle", accountId,
    capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  const previousSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "unused-runtime.sock");
  const status = spyOn(UnixRuntimeHostClient.prototype, "operationStatus").mockImplementation(async id => journal.operationResult(id));
  const origin = { kind: "agent", role: "owner-relay" } as const;
  const marker = (text: string, entryId: string, revision: number) =>
    encodeCodexStructuredUserText(text, undefined, null, origin, deliveryDedupToken(nativeQueueDeliveryKey(entryId, revision)));
  const writeTurn = (rows: readonly Record<string, unknown>[]) => fs.writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  return {
    conversation, generation, status, marker, writeTurn,
    receipt: (id: string) => journal.operationResult(id),
    async deliver(id: string, text: string) {
      const contentDigest = structuredContentDigest({ text, images: [] });
      const held = registry.holdDelivery(conversation.id, text, id, "text", [], contentDigest, { operationId: id, policy: "queue", origin });
      expect(registry.beginDeliveryAttempt(held.id, generation.id)?.state).toBe("delivery-uncertain");
      journal.executeOperation({ conversationId: conversation.id, operationId: id, idempotencyKey: id, kind: "send", text, contentDigest, policy: "queue", origin });
      const [entry] = journal.nativeQueueRead(conversation.id);
      expect(entry).toMatchObject({ entryId: id, revision: 1 });
      const encoded = await marker(text, entry!.entryId, entry!.revision);
      const input = [{ type: "text" as const, text: encoded }];
      journal.nativeQueueTransition(id, { phase: "prepared", input });
      journal.nativeQueueTransition(id, { phase: "acknowledged", nativeSubmissionId: "fixture-submission" });
      journal.nativeQueueTransition(id, { phase: "proven", proof: { threadId: generation.id, clientUserMessageId: id,
        revision: entry!.revision, turnId: "current", itemId: "fixture-item", input } });
      expect(await settleNativeQueueEntry(registry, { conversationId: conversation.id, entryId: id, state: "delivered" })).toBe(true);
      writeTurn(nativeTurn(encoded));
      return encoded;
    },
    read: (id: string) => readOwnerQuotaFailure(registry, conversation.id, id, at),
    observe: (turn: Parameters<typeof observeOwnerContinuation>[0]) => observeOwnerContinuation(turn,
      { registry: () => registry, now: () => now, liveness: async () => [{
        conversationId: conversation.id, transcriptPath: transcript, project: "dir-quota-fixture", engine: "codex", title: "Quota fixture",
        lastRecordAt: at, turnState: "idle", host: { state: "alive", kind: "structured", pid: null }, lifecycle: "waiting",
        reason: "host_alive_turn_idle", silentForMs: 0, stalledForMs: null, pipeline: null, evidenceSource: "transcript",
      }] },
      async id => journal.operationResult(id)?.receipt.status === "delivered"
        ? { state: "delivered", acceptedAt: at, settledAt: at, conversationId: conversation.id } : null),
    close() {
      status.mockRestore();
      if (previousSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
      else process.env.LLV_RUNTIME_HOST_SOCKET = previousSocket;
      journal.close();
      registry.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("the latest empty turn identifies the exact quota-refused operation even after earlier effects", async () => {
  const prior = [stepStart("earlier"), requestEcho("earlier-operation"), event("mcp_tool_call_end"), taskComplete("earlier", "Already sent")];
  const direct = await encodeCodexStructuredUserText("Current instruction", undefined, null,
    { kind: "agent", role: "owner-relay" }, deliveryDedupToken(operationId));
  expect(codexOwnerQuotaFailure([...prior, ...current], operationId, at)).toEqual({ message: exhaustion, safe: true });
  expect(codexOwnerQuotaFailure([...prior, ...nativeTurn(direct)], operationId, at)).toMatchObject({ safe: true });
  expect(codexOwnerQuotaFailure([...prior, ...current], "earlier-operation", at)).toBeNull();
  expect(codexOwnerQuotaFailure([...prior, ...current, stepStart("newer")], operationId, at)).toBeNull();
});

test("Codex launch context can precede a refused first prompt, while a second user prompt blocks replay", () => {
  const launch = "spawn_message_fixture";
  const launchContext = { type: "response_item", timestamp: at, payload: { type: "message", role: "user", content: [
    { type: "input_text", text: "# AGENTS.md instructions for fixture" },
    { type: "input_text", text: "<environment_context>fixture</environment_context>" },
  ] } };
  const launchRows = [stepStart("current"), launchContext, requestEcho(launch), usageError(), taskComplete("current", null)];
  expect(codexOwnerQuotaFailure(launchRows, launch, at)).toMatchObject({ safe: true });
  expect(codexOwnerQuotaFailure([stepStart("current"), requestEcho("foreign"), ...launchRows.slice(1)], launch, at)).toBeNull();
});

test("quota needs a native error code and a complete turn, and work inside that turn blocks continuation", () => {
  const [start, user, error, done] = current;
  expect(codexOwnerQuotaFailure([start!, user!, event("error", { message: exhaustion }), done!], operationId, at)).toBeNull();
  expect(codexOwnerQuotaFailure([start!, user!, usageError("server_overloaded"), done!], operationId, at)).toBeNull();
  expect(codexOwnerQuotaFailure([start!, user!, error!], operationId, at)).toBeNull();
  expect(codexOwnerQuotaFailure([start!, user!, error!, taskComplete("foreign", null)], operationId, at)).toBeNull();
  for (const effect of [event("mcp_tool_call_begin"), event("exec_command_begin"), { ...event("function_call"), type: "response_item" }]) {
    expect(codexOwnerQuotaFailure([start!, user!, effect, error!, done!], operationId, at)).toEqual({ message: exhaustion, safe: false });
  }
});

test("a delivered continuation reports its native quota error and refuses the retry proof without a delivery binding", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-observation-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const transcript = path.join(root, "quota.jsonl");
  fs.writeFileSync(transcript, legacyDirectTurn.map(row => JSON.stringify(row)).join("\n") + "\n");
  try {
    registry.reconcileConversations([{ engine: "codex", path: transcript, accountId: "account-a",
      launchProfile: emptyLaunchProfile({ model: "fixture-model", effort: "low", cwd: root, project: "dir-quota-fixture" }),
      turn: { state: "terminal", source: "lifecycle", terminalAt: at }, observedAt: at }]);
    const conversation = registry.conversationForPath(transcript)!;
    const observe = () => observeOwnerContinuation({ conversationId: conversation.id, clientAttemptId: operationId, claimedAt: at,
      continuation: { operationId } }, { registry: () => registry, now: () => now,
      liveness: async () => [{ reason: "host_alive_turn_idle", lastRecordAt: at }] as never },
    async () => ({ state: "delivered", acceptedAt: at, settledAt: at, conversationId: conversation.id }));
    expect(await observe()).toMatchObject({ state: "failed", turnError: expect.stringContaining("usage limit"), quotaCut: undefined });
    const held = registry.holdDelivery(conversation.id, "Current instruction", operationId, "text", [], null, { operationId });
    registry.recordDeliveryOutcome(held.id, "delivered", null, "delivered");
    expect(await observe()).toMatchObject({ state: "failed", turnError: expect.stringContaining("usage limit"),
      quotaCut: { accountId: "account-a", operationId, generationId: conversation.generations.at(-1)!.id } });
  } finally {
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the native quota cut needs the exact settled version and a stable single prompt", async () => {
  const fixture = nativeQuotaFixture();
  const text = "Current instruction";
  try {
    const encoded = await fixture.deliver(operationId, text);
    expect(encoded).toStartWith("<!-- llv:structured-user ctx=");
    expect(fixture.receipt(operationId)?.receipt.nativeQueue).toMatchObject({ entryId: operationId, dispatchedRevision: 1 });
    expect(await fixture.read(operationId)).toMatchObject({
      cut: { accountId: "account-a", operationId, generationId: fixture.generation.id },
    });
    for (const [id, revision] of [[operationId, 2], ["foreign-operation", 1]] as const) {
      fixture.writeTurn(nativeTurn(await fixture.marker(text, id, revision)));
      expect(await fixture.read(operationId)).toBeNull();
    }
    const rows = nativeTurn(encoded);
    const projected = nativeTurn(await fixture.marker("Different instruction", operationId, 1));
    fixture.writeTurn(projected);
    expect(await fixture.read(operationId)).toEqual({ message: expect.stringContaining("usage limit") });
    fixture.writeTurn([...rows.slice(0, 2), projected[2]!, ...rows.slice(3)]);
    expect(await fixture.read(operationId)).toEqual({ message: expect.stringContaining("usage limit") });
    fixture.writeTurn([...rows.slice(0, 3), requestEcho(operationId), ...rows.slice(3)]);
    expect(await fixture.read(operationId)).toBeNull();
    fixture.writeTurn(rows);
    fixture.status.mockImplementationOnce(async id => {
      fixture.writeTurn([...rows, stepStart("newer")]);
      return fixture.receipt(id);
    });
    expect(await fixture.read(operationId)).toBeNull();
  } finally { fixture.close(); }
});

test("a guest seat handoff with a quota cut keeps the handoff reply", async () => {
  const request = requestSchema.parse({ ...contextRequest, request_id: "guest-quota-fixture", delivery: "guest",
    claimed_at: at, answer: { max_chars: 4000, progress: "none" },
    input: { ...contextRequest.input, tools: [], requester: { ...contextRequest.input.requester, is_owner: true } } });
  const project = "dir-quota-fixture";
  const owner = { messageId: request.input.respond_to!, text: "Hello", requestText: null,
    entry: { id: "fixture-owner", kind: "paired-owner", tier: "owner", label: "Paired owner", project } } as const;
  const target = { ...newTargetSettings({ target_id: "target_1", name: "Fixture", answered_by: "install", fallback: "none" }), project };
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const guestOperationId = "spawn_message_guest-quota";
  const effects: string[] = [];
  try {
    const ports: OwnerRunPorts = {
      launch: async () => ({ status: 202, body: { conversationId: fixtureConversationId, initialMessage: "delivered" } }),
      observe: async () => ({ state: "failed", turnError: exhaustion, firstMessagePending: false,
        initialMessageOperationId: guestOperationId,
        quotaCut: { operationId: guestOperationId, generationId: "source", accountId: "account-a", transcriptVersion: "fixture" } }),
      selectQuotaAccount: async () => { effects.push("select"); return "account-b"; },
      switchQuotaAccount: async () => { effects.push("switch"); return true; },
      stop: async () => { effects.push("stop"); },
      pollMs: 1,
    };
    const result = await runOwnerAgent({ request, owner, target, accountId: "account-a", handoffOnly: true,
      hardCapMs: 5000, ports, onConversation: () => {} }).done;
    expect(result).toMatchObject({ status: "done", answer: { action: "reply",
      text: "The handoff attempt ended without a receipt from Delegatus.", reply_to: null } });
    expect(effects).toEqual([]);
  } finally { clock.mockRestore(); }
});

for (const mode of ["continue", "chain", "group-chain", "exhausted", "switch-refused", "expired-during-switch", "second-quota", "unknown-retry", "group", "group-late"] as const) {
  test(`owner lease quota result — ${mode}`, async () => {
    let time = now;
    const eventLog: string[] = [];
    const completions: unknown[] = [];
    const service = await startTestRelay((req, body) => {
      const endpoint = req.url!.split("/").at(-1)!;
      if (endpoint === "complete") completions.push(body);
      if (endpoint === "send" || endpoint === "tool") eventLog.push(endpoint);
      return { status: 200, body: { status: "ok" } };
    });
    const relay: PairedRelay = { id: "relay_quota", origin: service.origin, api_base: `${service.origin}/v1`,
      name: "Fixture", description: "", credential: "fixture", owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
      pairedAt: at, paused: false, limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
      targets: [{ id: "target_1", name: "Target", answered_by: "install", fallback: "none", enabled: true,
        engine: "codex", model: "auto", effort: "low", project: "dir-quota-fixture", concurrency: 1, hardCapMinutes: 30, ownerTier: true }] };
    const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
      engine: "codex", accountId: "account-a", kind: "managed", home: process.env.HOME!, transcriptRoot: process.env.HOME!, env: { ...process.env },
    } });
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    const id = `${requestId}-${mode}`;
    const chain = mode === "chain" || mode === "group-chain";
    const group = mode === "group" || mode === "group-chain" || mode === "group-late";
    const successful = mode === "continue" || chain || group;
    const native = chain ? nativeQuotaFixture() : null;
    const conversationId = native?.conversation.id ?? fixtureConversationId;
    const previousOperation = chain ? `relay-owner-${id}` : "spawn_message_quota-fixture";
    let cut: OwnerQuotaCut = { operationId: previousOperation, generationId: "source", accountId: "account-a", transcriptVersion: "fixture" };
    let prompt: string | undefined;
    const ports: OwnerRunPorts = {
      launch: async body => {
        eventLog.push(`launch:${body.accountId}`);
        if (typeof body.prompt !== "string") throw new Error("owner launch did not receive a prompt");
        prompt = body.prompt;
        return { status: 202, body: { conversationId, launchId: "quota-fixture", initialMessage: "delivered" } };
      },
      selectQuotaAccount: async (targetId, target, observed) => {
        expect([targetId, target.project, observed]).toEqual([conversationId, "dir-quota-fixture", cut]);
        eventLog.push("select");
        return mode === "exhausted" ? null : "account-b";
      },
      switchQuotaAccount: async (targetId, retry, authorize) => {
        authorize();
        expect(targetId).toBe(conversationId);
        expect(retry).toMatchObject({ ...cut, targetAccountId: "account-b" });
        expect(readRunLedger().runs.find(row => row.requestId === id)?.ownerTurn)
          .toMatchObject({ restartRetries: 1, continuation: { operationId: `relay-owner-${id}-quota`, quota: retry } });
        eventLog.push("switch:account-b");
        if (mode === "expired-during-switch") time += 60_001;
        return mode !== "switch-refused";
      },
      continue: async (turn, text, _target, authorize) => {
        authorize();
        if (native && !turn.continuation?.quota) {
          expect(turn.continuation?.operationId).toBe(previousOperation);
          prompt = text;
          eventLog.push("original-continuation");
          await native.deliver(previousOperation, text);
          return { ok: true, structured: true, operationId: previousOperation, outcome: "held", target: conversationId };
        }
        expect([turn.conversationId, turn.clientAttemptId, text]).toEqual([conversationId, `relay-owner-${id}`, prompt]);
        eventLog.push("continue");
        if (mode === "unknown-retry") throw new Error("unconfirmed delivery");
        return { ok: true, structured: true, operationId: turn.continuation!.operationId, outcome: "held", target: conversationId };
      },
      observe: async turn => {
        if (turn.clientAttemptId.endsWith("-earlier")) return { state: "ended", finalText: relayReply("Earlier result") };
        if (turn.continuation?.quota && successful) {
          if (mode === "group-late") time += 60_001;
          return { state: "ended", finalText: relayReply("Continued once") };
        }
        if (native) {
          const observed = await native.observe(turn);
          expect(observed.quotaCut).toMatchObject({ operationId: previousOperation, generationId: native.generation.id, accountId: "account-a" });
          cut = observed.quotaCut!;
          return observed;
        }
        const quotaCut = turn.continuation?.quota ? { ...cut, operationId: turn.continuation.operationId, accountId: "account-b" } : cut;
        return { state: "failed", turnError: exhaustion, firstMessagePending: false, quotaCut,
          initialMessageOperationId: previousOperation };
      },
      stop: async (_id, _action, _attempt, cutoff) => {
        expect(cutoff?.ownerTurn?.continuation?.operationId).toBe(`relay-owner-${id}-quota`);
        eventLog.push("stop");
      },
      pollMs: 1,
    };
    try {
      updateRelayStore(store => ({ ...store, relays: [relay] }));
      setRelaySwitch("chain_conversations", chain);
      const request = { ...contextRequest, request_id: id, claimed_at: at,
        deadline_at: new Date(now + 60_000).toISOString(),
        chat: { key: `owner_fixture_scope_${mode}`, type: group ? "group" : "private" },
        ...(group ? { owner_delivery: { chat_id: -101, reply_to_message_id: 51, message_thread_id: null } } : {}),
        answer: { max_chars: 4000, progress: "none" },
        input: { ...contextRequest.input, tools: [], requester: { ...contextRequest.input.requester, is_owner: true } },
      };
      let rawRequest: unknown = request;
      if (chain) {
        const earlier = contextRequest.input.conversation[0]!;
        const bot = { ...earlier, id: "earlier-answer", reply_to: earlier.id, text: "Earlier result",
          author: { key: "fixture-bot", name: "Assistant", self: true } };
        expect(await runClaimedRequest(relay, { ...request, request_id: `${id}-earlier` },
          undefined, { leaseWorker: false, ownerPorts: ports })).toMatchObject({ outcome: "answered", answer: { text: "Earlier result" } });
        const next = { ...earlier, id: "now-ask", reply_to: bot.id, text: "Current instruction" };
        rawRequest = { ...request, input: { ...request.input, respond_to: next.id, conversation: [earlier, bot, next] } };
      }
      const result = await runClaimedRequest(relay, rawRequest, undefined, { leaseWorker: false, ownerPorts: ports });
      expect(eventLog.filter(entry => entry.startsWith("launch:"))).toEqual(["launch:account-a"]);
      expect(eventLog.filter(entry => entry === "select")).toHaveLength(1);
      expect(eventLog.filter(entry => entry.startsWith("switch:"))).toHaveLength(mode === "exhausted" ? 0 : 1);
      expect(eventLog.filter(entry => entry === "original-continuation")).toHaveLength(chain ? 1 : 0);
      expect(eventLog.filter(entry => entry === "continue")).toHaveLength(successful || ["second-quota", "unknown-retry"].includes(mode) ? 1 : 0);
      expect(eventLog.filter(entry => entry === "stop")).toHaveLength(mode === "unknown-retry" ? 1 : 0);
      expect(eventLog).not.toContain("send");
      expect(eventLog).not.toContain("tool");
      if (successful) {
        expect(result).toMatchObject({ outcome: "answered", answer: group
          ? { action: "ignore", text: "", reply_to: null }
          : { action: "reply", text: "Continued once" } });
        expect(completions).toHaveLength(mode === "group-late" ? 0 : chain ? 2 : 1);
        if (mode !== "group-late") expect(completions.at(-1)).toEqual(result);
        expect(readAnswerRecord(relay.id, "target_1", id)?.answer).toMatchObject({ text: "Continued once" });
      }
    } finally {
      native?.close();
      setRelaySwitch("chain_conversations", false);
      clock.mockRestore();
      selection.mockRestore();
      await service.close();
    }
  });
}
