import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { accountManager } from "@/lib/accounts/manager";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { deliveryDedupToken } from "@/lib/runtime/deliveryDedup";
import { readAnswerRecord } from "./answers";
import { codexOwnerQuotaFailure } from "./ownerQuota";
import { observeOwnerContinuation, type OwnerRunPorts } from "./ownerRun";
import { contextRequest, relayReply } from "./request.fixture";
import { runClaimedRequest } from "./runner";
import { readRunLedger, updateRelayStore, type PairedRelay } from "./store";
import { setRelaySwitch } from "./switches";
import { startTestRelay } from "./testRelay";

const now = Date.parse("2026-11-16T12:00:00Z");
const at = new Date(now).toISOString();
const conversationId = "conversation_owner_quota_fixture";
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
const nativeCurrent = [
  stepStart("current"),
  { type: "turn_context", timestamp: at, payload: { turn_id: "current" } },
  { type: "response_item", timestamp: at, payload: { type: "message", role: "user", content: [{ type: "input_text", text: userText(operationId) }] } },
  event("item_completed", { turn_id: "current", item: { type: "UserMessage", content: [{ type: "text", text: userText(operationId) }] } }),
  event("token_count"),
  event("task_complete", { turn_id: "current", last_agent_message: null, error: { codex_error_info: "usage_limit_exceeded" } }),
];

test("the latest empty native turn identifies the exact quota-refused operation even after earlier effects", () => {
  const prior = [stepStart("earlier"), requestEcho("earlier-operation"), event("mcp_tool_call_end"), taskComplete("earlier", "Already sent")];
  expect(codexOwnerQuotaFailure([...prior, ...current], operationId, at)).toEqual({ message: exhaustion, safe: true });
  expect(codexOwnerQuotaFailure([...prior, ...nativeCurrent], operationId, at)).toMatchObject({ safe: true });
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
  fs.writeFileSync(transcript, nativeCurrent.map(row => JSON.stringify(row)).join("\n") + "\n");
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

for (const mode of ["continue", "chain", "exhausted", "switch-refused", "expired-during-switch", "second-quota", "unknown-retry", "group", "group-late"] as const) {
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
    const group = mode === "group" || mode === "group-late";
    const successful = mode === "continue" || mode === "chain" || group;
    const previousOperation = mode === "chain" ? `relay-owner-${id}` : "spawn_message_quota-fixture";
    const cut = { operationId: previousOperation, generationId: "source", accountId: "account-a", transcriptVersion: "fixture" };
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
        if (mode === "chain" && !turn.continuation?.quota) {
          expect(turn.continuation?.operationId).toBe(previousOperation);
          prompt = text;
          eventLog.push("original-continuation");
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
      setRelaySwitch("chain_conversations", mode === "chain");
      const request = { ...contextRequest, request_id: id, claimed_at: at,
        deadline_at: new Date(now + 60_000).toISOString(),
        chat: { key: "owner_fixture_scope", type: group ? "group" : "private" },
        ...(group ? { owner_delivery: { chat_id: -101, reply_to_message_id: 51, message_thread_id: null } } : {}),
        answer: { max_chars: 4000, progress: "none" },
        input: { ...contextRequest.input, tools: [], requester: { ...contextRequest.input.requester, is_owner: true } },
      };
      let rawRequest: unknown = request;
      if (mode === "chain") {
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
      expect(eventLog.filter(entry => entry === "original-continuation")).toHaveLength(mode === "chain" ? 1 : 0);
      expect(eventLog.filter(entry => entry === "continue")).toHaveLength(successful || ["second-quota", "unknown-retry"].includes(mode) ? 1 : 0);
      expect(eventLog.filter(entry => entry === "stop")).toHaveLength(mode === "unknown-retry" ? 1 : 0);
      expect(eventLog).not.toContain("send");
      expect(eventLog).not.toContain("tool");
      if (successful) {
        expect(result).toMatchObject({ outcome: "answered", answer: group
          ? { action: "ignore", text: "", reply_to: null }
          : { action: "reply", text: "Continued once" } });
        expect(completions).toHaveLength(mode === "group-late" ? 0 : mode === "chain" ? 2 : 1);
        if (mode !== "group-late") expect(completions.at(-1)).toEqual(result);
        expect(readAnswerRecord(relay.id, "target_1", id)?.answer).toMatchObject({ text: "Continued once" });
      }
    } finally {
      setRelaySwitch("chain_conversations", false);
      clock.mockRestore();
      selection.mockRestore();
      await service.close();
    }
  });
}
