import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { afterAll, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { AgentRegistry } from "@/lib/agent/registry";
import { accountProjectOverrides } from "@/lib/accounts/accountOverrides";
import { createManagedCopilotAccount } from "@/lib/accounts/copilot";
import { bindAccountToProject } from "@/lib/accounts/projectBindings";
import { procBackend } from "@/lib/proc";
import { projectForCwd } from "@/lib/scanner/describe";
import { DEFAULT_STALL_AFTER_MS } from "@/lib/lifecycle/limits";
import { agentLivenessSnapshot } from "@/lib/lifecycle/liveness";
import { readLivenessTranscriptEvidence } from "@/lib/lifecycle/transcript";
import { TurnSilence } from "./turnSilence";
import { normalizeQueueEntry, type HostState } from "./engineHost";
import { FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import type { ClaudeNativeInput } from "./claudeNativeDelivery";

import { RuntimeJournal } from "@/runtime-host/journal";

import { RuntimeHostUnavailableError, type RuntimeHostClient } from "./client";
import type { RuntimeOperationCommand } from "./contracts";
import type { PendingPermissionRequest } from "./permissionRequests";
import { dispatchStructuredControl } from "./structuredControls";
import { applyConversationAction } from "@/lib/conversation/actions";
import { StructuredDeliveryQueue } from "./structuredDeliveryQueue";
import { applyConversationMigration } from "@/lib/accounts/migration/conversationCommand";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { BINDINGS_SOURCE, OVERRIDES_SOURCE, resetAccountCollectionsForTests } from "@/lib/accounts/accountsStore";
import { clearAccountFixture, seedAccountSource } from "@/lib/accounts/accountsStoreFixture";
import { accountProjectBindings } from "@/lib/accounts/projectBindings";
import { writeCopilotModelCatalog } from "@/lib/agent/copilotModels";

import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";

const sourceAccounts = new Map<string, AccountContext>();
const sourceOwner = spyOn(accountManager, "resolveTranscriptOwner").mockImplementation((_engine, pathname) => sourceAccounts.get(pathname) ?? null);

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-controls-"));

/* Every account switch below asks the account↔project binding record, which
   lives in the state dir. Pointed at a scratch dir for this whole file, and
   re-pointed before each test, so nothing here reads — or is decided by — the
   operator's live state. */
const STATE = path.join(sandbox, "state");
const ORIGINAL_STATE_DIR = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = STATE;

beforeEach(() => {
  sourceAccounts.clear();
  process.env.LLV_STATE_DIR = STATE;
  resetAccountCollectionsForTests();
  clearAccountFixture(BINDINGS_SOURCE);
  clearAccountFixture(OVERRIDES_SOURCE);
});

afterAll(() => {
  sourceOwner.mockRestore();
  if (ORIGINAL_STATE_DIR === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = ORIGINAL_STATE_DIR;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function structuredConversation(
  options: {
    engine?: "claude" | "codex" | "copilot";
    sessionId?: string;
    accountId?: string;
    parentConversationId?: `conversation_${string}`;
    registry?: AgentRegistry;
    pendingPermissions?: PendingPermissionRequest[];
    /** Open native questions or plans: the host's request id and the
        transcript tool use it answers. */
    pendingQuestions?: Array<{ id: string; toolUseId: string }>;
    /** Open requests the host recorded no tool use for. */
    unboundAttention?: string[];
    pipeline?: boolean;
    recordLaunch?: boolean;
  } = {},
): { registry: AgentRegistry; path: string; conversationId: string } {
  const engine = options.engine ?? "codex";
  const id = options.sessionId ?? crypto.randomUUID();
  const pathname = path.join(sandbox, `${id}.jsonl`);
  if (engine === "codex") {
    fs.writeFileSync(pathname, JSON.stringify({ type: "session_meta", payload: { id } }) + "\n", { mode: 0o600 });
    sourceAccounts.set(pathname, { engine, accountId: options.accountId ?? `${engine}-subscription`, kind: "managed",
      home: sandbox, transcriptRoot: sandbox, env: { NODE_ENV: "test" } });
  }
  const registry = options.registry
    ?? new AgentRegistry(path.join(sandbox, `${id}.registry.json`), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, {
    engine,
    cwd: sandbox,
    transport: "structured",
    ...(options.pipeline ? { memberships: [{ kind: "pipeline" as const, containerId: "pipeline-fixture", role: "builder", slot: "build",
      stageId: "build", stageOrder: null, round: null, parentConversationId: null }] } : {}),
    accountId: options.accountId ?? `${engine}-subscription`,
    ...(options.parentConversationId ? { parentConversationId: options.parentConversationId } : {}),
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const settled = registry.settleSpawn(begun.receipt.launchId, {
    key: { engine, sessionId: id },
    artifactPath: pathname,
    cwd: sandbox,
    accountId: options.accountId ?? `${engine}-subscription`,
    status: "live",
    host: null,
    structuredHost: {
      kind: engine === "codex" ? "codex-app-server" : engine === "copilot" ? "copilot-acp" : "claude-broker",
      endpoint: "fake:stdio",
      process: { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) },
      eventCursor: 1,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: "turn-live",
      pendingAttention: [...(options.pendingPermissions ?? []).map((request) => request.id), ...(options.pendingQuestions ?? []).map((question) => question.id), ...(options.unboundAttention ?? [])],
      ...(options.pendingPermissions ? { pendingPermissions: options.pendingPermissions } : {}),
      ...(options.pendingQuestions ? { pendingToolUses: options.pendingQuestions } : {}),
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:test",
    pendingAction: null,
    ...(options.recordLaunch ? { structuredHostOperationId: begun.receipt.launchId } : {}),
  });
  if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
  return { registry, path: pathname, conversationId: begun.receipt.conversationId };
}

test("structured ownership fences the dialog-key control before legacy routing", async () => {
  const fixture = structuredConversation();
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "dialog-key" }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
  });

  expect(result).toEqual({ status: 409, body: { error: "structured host does not support the dialog-key control" } });
});

const SAFETY_REQUEST: PendingPermissionRequest = {
  id: "request-safety",
  tool: "Bash",
  command: "rm -rf $R/*.json",
  reason: "Dangerous rm operation on possibly-empty variable path: $R/*.json",
  reasonType: "safetyCheck",
  since: "2026-09-25T12:00:00.000Z",
};

test("conversation_action permission answers a structured host's pending permission request through the durable answer channel (#2215)", async () => {
  const fixture = structuredConversation({ engine: "claude", pendingPermissions: [SAFETY_REQUEST, { ...SAFETY_REQUEST, id: "request-later" }] });
  const commands: RuntimeOperationCommand[] = [];
  const client = {
    command: async (command: RuntimeOperationCommand) => {
      commands.push(command);
      return { operationId: command.operationId!, receipt: { operationId: command.operationId!, status: "queued", conversationId: fixture.conversationId }, replayed: false };
    },
  } as unknown as RuntimeHostClient;
  const dispatch = (extra: { decision?: string; requestId?: string }, operationId: string) => dispatchStructuredControl(
    { path: fixture.path, conversationId: "", action: "permission", operationId, ...extra },
    { registry: fixture.registry, client, enabled: () => true, kick: () => {} },
  );

  /* Allow once, with no request named: the oldest pending one. */
  expect(await dispatch({ decision: "allow" }, "op-allow")).toMatchObject({
    status: 202,
    body: { ok: true, structured: true, target: fixture.conversationId, operationId: "op-allow" },
  });
  expect(commands.at(-1)).toEqual({
    kind: "answer",
    operationId: "op-allow",
    idempotencyKey: "op-allow",
    conversationId: fixture.conversationId,
    attentionId: "request-safety",
    resolution: { behavior: "allow" },
  });

  /* Deny, naming the request. */
  await dispatch({ decision: "deny", requestId: "request-later" }, "op-deny");
  expect(commands.at(-1)).toMatchObject({
    kind: "answer",
    attentionId: "request-later",
    resolution: { behavior: "deny", message: "The operator denied this request." },
  });

  /* A decision is required, and a request that is not pending is refused. */
  expect(await dispatch({}, "op-none")).toEqual({ status: 400, body: { error: "permission needs decision allow or deny" } });
  expect(await dispatch({ decision: "allow", requestId: "request-gone" }, "op-gone")).toMatchObject({ status: 409 });
  expect(commands).toHaveLength(2);
});

test("conversation_action permission on a structured host with nothing pending says so", async () => {
  const fixture = structuredConversation({ engine: "claude" });
  const result = await dispatchStructuredControl(
    { path: fixture.path, conversationId: "", action: "permission", decision: "allow" },
    { registry: fixture.registry, client: null, enabled: () => true },
  );
  expect(result).toEqual({ status: 409, body: { error: "no tool permission request is pending on this conversation" } });
});

/* docs/design/attention-auto-resolve.md, acceptance 3: a worker's native
   question waits on its project's seat first, and the seat's answer reaches
   that exact request through the same durable answer the question card sends. */
test("conversation_action answer resolves only the host request bound to the tool use the caller read, never a permission or a successor", async () => {
  const fixture = structuredConversation({ engine: "claude", pendingPermissions: [SAFETY_REQUEST], pendingQuestions: [
    { id: "question-a", toolUseId: "toolu_a" }, { id: "question-b", toolUseId: "toolu_b" },
  ] });
  const commands: RuntimeOperationCommand[] = [];
  const client = {
    command: async (command: RuntimeOperationCommand) => {
      commands.push(command);
      return { operationId: command.operationId!, receipt: { operationId: command.operationId!, status: "answered", conversationId: fixture.conversationId }, replayed: false };
    },
  } as unknown as RuntimeHostClient;
  const resolution = { behavior: "allow", updatedInput: { answers: { "Roll out now?": "Tomorrow" } } };
  const answered = await dispatchStructuredControl(
    { path: fixture.path, conversationId: "", action: "answer", operationId: "op-answer", requestId: "toolu_b", resolution },
    { registry: fixture.registry, client, enabled: () => true, kick: () => {} },
  );
  expect(answered).toMatchObject({ status: 200, body: { ok: true, structured: true, target: fixture.conversationId, operationId: "op-answer" } });
  expect(commands).toEqual([{ kind: "answer", operationId: "op-answer", idempotencyKey: "op-answer", conversationId: fixture.conversationId, attentionId: "question-b", resolution }]);

  const dispatch = (target: ReturnType<typeof structuredConversation>, requestId?: string) => dispatchStructuredControl(
    { path: target.path, conversationId: "", action: "answer", resolution, ...(requestId ? { requestId } : {}) },
    { registry: target.registry, client, enabled: () => true, kick: () => {} },
  );
  /* The caller read toolu_old; the host has since replaced it with a new plan
     that names another tool use, or holds a request that names none. */
  expect(await dispatch(structuredConversation({ engine: "claude", pendingQuestions: [{ id: "host-new-plan", toolUseId: "toolu_new" }] }), "toolu_old"))
    .toMatchObject({ status: 409 });
  const unbound = structuredConversation({ engine: "claude", unboundAttention: ["host-new-plan"] });
  expect(await dispatch(unbound, "toolu_old")).toMatchObject({ status: 409 });
  /* Only a permission is open, and no tool use named at all. */
  expect(await dispatch(structuredConversation({ engine: "claude", pendingPermissions: [SAFETY_REQUEST] }), SAFETY_REQUEST.id))
    .toMatchObject({ status: 409 });
  expect(await dispatch(fixture)).toMatchObject({ status: 400 });
  expect(commands).toHaveLength(1);
});

/* The seat read plan toolu_old_plan from the transcript; before its answer
   arrived the host cancelled that plan and raised another. The approval must
   not reach the successor, and a still-pending match receives its answer. */
test("conversation_action answer through the real control boundary never approves a plan the caller did not read", async () => {
  const commands: RuntimeOperationCommand[] = [];
  const client = {
    command: async (command: RuntimeOperationCommand) => {
      commands.push(command);
      return { operationId: command.operationId!, receipt: { operationId: command.operationId!, status: "answered", conversationId: command.conversationId }, replayed: false };
    },
  } as unknown as RuntimeHostClient;
  const answer = (fixture: ReturnType<typeof structuredConversation>) => applyConversationAction(
    { action: "answer", conversationId: "", transcriptPath: fixture.path, requestId: "toolu_old_plan", operationId: "op-plan", answer: { approve: true } },
    {
      registry: () => fixture.registry,
      structuredEnabled: () => true,
      dispatchStructuredControl: (request) => dispatchStructuredControl(request, { registry: fixture.registry, client, enabled: () => true, kick: () => {} }),
      resumeConversation: async () => { throw new Error("unexpected"); },
      pendingQuestion: async () => ({ kind: "plan", toolUseId: "toolu_old_plan", transcriptPath: fixture.path, pid: 1, askedAt: "2026-10-12T09:00:00.000Z" }),
    },
  );

  const replaced = structuredConversation({ engine: "claude", pendingQuestions: [{ id: "host-new-plan", toolUseId: "toolu_new_plan" }] });
  expect(await answer(replaced)).toMatchObject({ status: 409 });
  expect(await answer(structuredConversation({ engine: "claude", unboundAttention: ["host-new-plan"] }))).toMatchObject({ status: 409 });
  expect(commands).toEqual([]);

  const matching = structuredConversation({ engine: "claude", pendingQuestions: [{ id: "host-old-plan", toolUseId: "toolu_old_plan" }] });
  expect(await answer(matching)).toMatchObject({ status: 200, body: { ok: true, structured: true, operationId: "op-plan" } });
  expect(commands).toEqual([{ kind: "answer", operationId: "op-plan", idempotencyKey: "op-plan", conversationId: matching.conversationId, attentionId: "host-old-plan", resolution: { behavior: "allow" } }]);
});

test("structured compact enters the durable command channel for the owned codex thread", async () => {
  const fixture = structuredConversation();
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "compact-one", receipt: { operationId: "compact-one", status: "pending" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "compact" }, {
    registry: fixture.registry,
    client,
    operationId: () => "compact-one",
    enabled: () => true,
  });

  expect(result).toMatchObject({ status: 202, body: { operationId: "compact-one", receipt: { status: "pending" } } });
  expect(commands).toEqual([{
    kind: "compact",
    operationId: "compact-one",
    idempotencyKey: "compact-one",
    conversationId: fixture.conversationId,
    sessionKey: {
      engine: "codex",
      sessionId: fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!.generations.at(-1)!.id,
    },
  }]);
});

test("a caller-supplied compact operation id keeps a retry on one durable operation", async () => {
  const fixture = structuredConversation();
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "compact-caller", receipt: { operationId: "compact-caller", status: "pending" }, replayed: true };
    },
  } as unknown as RuntimeHostClient;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await dispatchStructuredControl({
      path: fixture.path,
      conversationId: "",
      action: "compact",
      operationId: "compact-caller",
    }, { registry: fixture.registry, client, enabled: () => true });
  }

  expect(commands).toEqual([
    { kind: "compact", operationId: "compact-caller", idempotencyKey: "compact-caller", conversationId: fixture.conversationId, sessionKey: { engine: "codex", sessionId: fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!.generations.at(-1)!.id } },
    { kind: "compact", operationId: "compact-caller", idempotencyKey: "compact-caller", conversationId: fixture.conversationId, sessionKey: { engine: "codex", sessionId: fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!.generations.at(-1)!.id } },
  ]);
});

test("a compact transport failure answers from the durable receipt instead of reissuing", async () => {
  const fixture = structuredConversation();
  let commands = 0;
  const client = {
    command: async () => {
      commands += 1;
      throw new RuntimeHostUnavailableError("runtime host request timed out");
    },
    operationStatus: async (operationId: string) => ({
      operationId,
      receipt: { operationId, status: "delivered" },
      replayed: true,
    }),
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: "",
    action: "compact",
    operationId: "compact-durable",
  }, { registry: fixture.registry, client, enabled: () => true });

  expect(commands).toBe(1);
  expect(result).toMatchObject({
    status: 200,
    body: { operationId: "compact-durable", receipt: { status: "delivered" } },
  });
});

test("a structured claude conversation enters the same durable command channel (#1214)", async () => {
  const fixture = structuredConversation({ engine: "claude" });
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "compact-claude", receipt: { operationId: "compact-claude", status: "pending" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "compact" }, {
    registry: fixture.registry,
    client,
    operationId: () => "compact-claude",
    enabled: () => true,
  });

  /* The dispatcher no longer refuses the Claude path. The command it sends is
     the same control every engine gets — a generation fence and nothing else;
     the `/compact` text is the host's own, and never travels from here. */
  expect(result).toMatchObject({ status: 202, body: { operationId: "compact-claude", receipt: { status: "pending" } } });
  expect(commands).toEqual([{
    kind: "compact",
    operationId: "compact-claude",
    idempotencyKey: "compact-claude",
    conversationId: fixture.conversationId,
    sessionKey: {
      engine: "claude",
      sessionId: fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!.generations.at(-1)!.id,
    },
  }]);
  expect(commands[0]).not.toHaveProperty("text");
});

test("structured reconfigure validates and enters the runtime command channel", async () => {
  const fixture = structuredConversation();
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "reconfigure-one", receipt: { operationId: "reconfigure-one", status: "queued" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: "",
    action: "reconfigure",
    reconfiguration: { model: "gpt-5.6-sol", effort: "high", fast: true, accountId: "codex-work" },
  }, {
    registry: fixture.registry,
    client,
    operationId: () => "reconfigure-one",
    accountExists: () => true,
    enabled: () => true,
  });

  expect(result).toMatchObject({ status: 202, body: { operationId: "reconfigure-one", receipt: { status: "queued" } } });
  expect(commands).toEqual([{
    kind: "reconfigure",
    operationId: "reconfigure-one",
    idempotencyKey: "reconfigure-one",
    conversationId: fixture.conversationId,
    sessionKey: {
      engine: "codex",
      sessionId: fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!.generations.at(-1)!.id,
    },
    model: "gpt-5.6-sol",
    effort: "high",
    fast: true,
    accountId: "codex-work",
    previousProfile: { model: null, effort: null, fast: null, serviceTier: null },
  }]);

  const invalid = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: "",
    action: "reconfigure",
    reconfiguration: { model: "claude-opus-4-6", effort: "unknown", fast: true },
  }, { registry: fixture.registry, client, enabled: () => true });
  expect(invalid).toEqual({ status: 400, body: { error: "model is not supported by codex" } });
  expect(commands).toHaveLength(1);
});

test("Copilot structured reconfigure validates effort tiers from the server-side account catalogue", async () => {
  const account = createManagedCopilotAccount("Dynamic Effort");
  const fixture = structuredConversation({ engine: "copilot", accountId: account.id });
  writeCopilotModelCatalog(account.id, [
    { id: "copilot-dynamic-model", name: "Dynamic fixture", efforts: ["ultra"], pickerEnabled: true },
  ]);
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "reconfigure-copilot-dynamic", receipt: { operationId: "reconfigure-copilot-dynamic", status: "queued" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: fixture.conversationId,
    action: "reconfigure",
    reconfiguration: { model: "copilot-dynamic-model", effort: "ultra", fast: null },
  }, {
    registry: fixture.registry,
    client,
    operationId: () => "reconfigure-copilot-dynamic",
    enabled: () => true,
  });

  expect(result).toMatchObject({ status: 202, body: { structured: true, receipt: { status: "queued" } } });
  expect(commands).toEqual([expect.objectContaining({
    kind: "reconfigure",
    model: "copilot-dynamic-model",
    effort: "ultra",
    sessionKey: expect.objectContaining({ engine: "copilot" }),
  })]);
});

test("an applying structured restart keeps a newer reconfigure on the durable command channel", async () => {
  const fixture = structuredConversation();
  fixture.registry.claimConversationReconfigure(fixture.conversationId as `conversation_${string}`, {
    operationId: "reconfigure-restarting",
    revision: 10,
    profile: { model: "gpt-5.6-sol", effort: "max", fast: false },
  });
  terminateStructuredFixture(fixture);
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "reconfigure-newer", receipt: { operationId: "reconfigure-newer", status: "queued" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: fixture.conversationId,
    action: "reconfigure",
    reconfiguration: { model: "gpt-5.6-terra", effort: "ultra", fast: true },
  }, {
    registry: fixture.registry,
    client,
    operationId: () => "reconfigure-newer",
    kick: () => {},
    enabled: () => true,
  });

  expect(result).toMatchObject({
    status: 202,
    body: { structured: true, operationId: "reconfigure-newer", receipt: { status: "queued" } },
  });
  expect(commands).toEqual([expect.objectContaining({
    kind: "reconfigure",
    operationId: "reconfigure-newer",
    conversationId: fixture.conversationId,
  })]);
});

test("a failed structured restart keeps reconfigure routing during host recovery", async () => {
  const fixture = structuredConversation();
  fixture.registry.claimConversationReconfigure(fixture.conversationId as `conversation_${string}`, {
    operationId: "reconfigure-failed",
    revision: 11,
    profile: { model: "gpt-5.6-sol", effort: "max", fast: false },
  });
  terminateStructuredFixture(fixture);
  fixture.registry.settleConversationReconfigure(
    fixture.conversationId as `conversation_${string}`,
    "reconfigure-failed",
    11,
    "failed",
    "replacement failed",
  );
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "reconfigure-after-failure", receipt: { operationId: "reconfigure-after-failure", status: "queued" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: fixture.conversationId,
    action: "reconfigure",
    reconfiguration: { model: "gpt-5.6-terra", effort: "max", fast: true },
  }, {
    registry: fixture.registry,
    client,
    operationId: () => "reconfigure-after-failure",
    kick: () => {},
    enabled: () => true,
  });

  expect(result).toMatchObject({
    status: 202,
    body: { structured: true, operationId: "reconfigure-after-failure", receipt: { status: "queued" } },
  });
  expect(commands).toHaveLength(1);
});

test("resume converges on and republishes an already live structured successor", async () => {
  const fixture = structuredConversation();
  const republished: unknown[] = [];
  const result = await dispatchStructuredControl({ path: "", conversationId: fixture.conversationId, action: "resume" }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
    republish: async (key) => {
      republished.push(key);
      return true;
    },
  });

  expect(republished).toEqual([{ engine: "codex", sessionId: expect.any(String) }]);
  expect(result).toEqual({
    status: 200,
    body: {
      ok: true,
      structured: true,
      target: fixture.conversationId,
      outcome: "resumed",
      spawned: false,
    },
  });
});

test("resume reconnects a surviving Codex process missing its Viewer adapter", async () => {
  const fixture = structuredConversation();
  const recoveries: unknown[] = [];
  const wakes: string[] = [];
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId, action: "resume" }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
    onResumed: id => { wakes.push(id); },
    hostProcessAlive: () => true,
    republish: async () => false,
    recover: async (request) => {
      recoveries.push(request);
      return { target: null, path: fixture.path, conversationId: fixture.conversationId as `conversation_${string}`, spawned: false, reconnected: true };
    },
  });
  expect(wakes).toEqual([fixture.conversationId]);
  expect(recoveries).toEqual([{ path: fixture.path, conversationId: fixture.conversationId, reconnectLiveHost: true }]);
  expect(result).toEqual({ status: 200, body: { ok: true, structured: true, target: fixture.conversationId, outcome: "resumed", spawned: false } });
});

for (const reconnected of [false, undefined]) {
  test(`resume refuses an unconfirmed native reconnect (${reconnected})`, async () => {
    const fixture = structuredConversation();
    const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId, action: "resume" }, {
      registry: fixture.registry, client: null, enabled: () => true,
      hostProcessAlive: () => true, republish: async () => false,
      recover: async () => ({ target: null, path: fixture.path,
        conversationId: fixture.conversationId as `conversation_${string}`, spawned: false, reconnected }),
    });
    expect(result).toMatchObject({ status: 503, body: { error: "structured recovery ownership is unavailable" } });
  });
}

test("a missing live Claude adapter does not enter native Codex reconnect", async () => {
  const fixture = structuredConversation({ engine: "claude" });
  let recovered = false;
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId, action: "resume" }, {
    registry: fixture.registry, client: null, enabled: () => true,
    hostProcessAlive: () => true, republish: async () => false,
    recover: async () => { recovered = true; return null; },
  });
  expect(recovered).toBeFalse();
  expect(result).toMatchObject({ status: 503 });
});

test("stale-live Codex resume recovers the production conversation identity", async () => {
  const fixture = structuredConversation();
  const conversation = fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!;
  const generation = conversation.generations.at(-1)!;
  const key = { engine: conversation.engine, sessionId: generation.id } as const;
  const entry = fixture.registry.snapshot().entries[`${key.engine}:${key.sessionId}`]!;
  const staleProcess = { pid: 1_275_500, startIdentity: "production-start-identity" };
  fixture.registry.setStructuredHostClaimed(key, {
    ...entry.structuredHost!,
    process: staleProcess,
    activeTurnRef: "019f7ac9-2509-\x37f53-a3af-e9400967a43f",
  }, "live", entry.claimOwner!, entry.claimEpoch, true);
  const recoveries: unknown[] = [];

  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: fixture.conversationId,
    action: "resume",
  }, {
    registry: fixture.registry,
    enabled: () => true,
    hostProcessAlive: (identity) => {
      expect(identity).toEqual(staleProcess);
      return false;
    },
    recover: async (request) => {
      recoveries.push(request);
      return {
        target: null,
        path: fixture.path,
        conversationId: fixture.conversationId as `conversation_${string}`,
        spawned: true,
      };
    },
  });

  expect(recoveries).toEqual([{
    path: fixture.path,
    conversationId: fixture.conversationId,
  }]);
  expect(result).toEqual({
    status: 200,
    body: {
      ok: true,
      structured: true,
      target: fixture.conversationId,
      outcome: "resumed",
      spawned: true,
    },
  });
});

test.each([["expired", 1], ["young", 2], ["answered", 3], ["streaming", 4], ["successor", 5]] as const)(
  "structured resume uses recovery only for the current expired Claude request (%s)", async (control, ordinal) => {
    const fixture = structuredConversation({ engine: "claude", sessionId: `00000000-0000-4000-8000-00000000000${ordinal}` });
    const id = fixture.conversationId as `conversation_${string}`;
    const generation = fixture.registry.conversation(id)!.generations.at(-1)!;
    const key = { engine: "claude" as const, sessionId: generation.id };
    const entry = fixture.registry.snapshot().entries[`claude:${generation.id}`]!;
    const at = Date.parse("2026-11-25T07:00:00.000Z");
    const now = at + DEFAULT_STALL_AFTER_MS - (control === "young" ? 1 : 0);
    const born = at + (control === "successor" ? 1_000 : -1_000);
    fixture.registry.setStructuredHostClaimed(key, { ...entry.structuredHost!,
      process: { pid: process.pid, startIdentity: `fixture:${born / 1000}:0` },
    }, "live", entry.claimOwner!, entry.claimEpoch, true);
    const records: object[] = [{ type: "api-request", id: "fixture-api-request", timestamp: new Date(at).toISOString() }];
    records.push(
      { type: "tools-used", tools: ["Read"] },
      { type: "last-prompt", lastPrompt: "Fixture prompt." },
      { type: "session-owner" },
      { type: "atis-latch" },
      { type: "api-request-route", route: "messages" },
      { type: "data-flow-records", records: [] },
      { type: "queue-operation", operation: "enqueue" },
    );
    if (control === "answered") records.push({ type: "assistant", timestamp: new Date(at + 1).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "Fixture response." }] } });
    fs.writeFileSync(fixture.path, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    if (control === "streaming") {
      const turnId = entry.structuredHost!.activeTurnRef!;
      let activityAt = at - 1_000;
      const watchdog = new TurnSilence({ engine: "claude", artifactPath: () => fixture.path,
        state: () => ({ sessionKey: generation.id } as HostState), current: () => true, expire: () => {}, hold: () => {},
      }, { now: () => activityAt, schedule: () => () => {} });
      watchdog.observe({ kind: "turn-started", turnId });
      activityAt = now - 1_000;
      watchdog.observe({ kind: "delta", turnId, text: "Fixture streaming output." });
      watchdog.stop();
    }
    const recoveries: unknown[] = [];
    let publications = 0;
    let kicks = 0;
    const result = await dispatchStructuredControl({
      path: fixture.path, conversationId: id, operationId: "fixture-resume-command", action: "resume",
    }, {
      registry: fixture.registry, enabled: () => true, hostProcessAlive: () => true,
      now: () => now, onResumed: () => {}, kick: () => { kicks++; },
      republish: async () => { publications++; return true; },
      recover: async request => {
        recoveries.push(request);
        return { target: null, path: fixture.path, conversationId: id, spawned: true };
      },
    });
    const expired = control === "expired";
    expect(result).toMatchObject({ status: 200, body: { target: id, outcome: "resumed", spawned: expired } });
    expect(kicks).toBe(expired ? 1 : 0);
    expect(publications).toBe(expired ? 0 : 1);
    expect(recoveries).toEqual(expired ? [{
      path: fixture.path, conversationId: id, operationId: "fixture-resume-command",
      stalledClaudeRequest: { id: "fixture-api-request", at, claimEpoch: entry.claimEpoch, transcriptIdentity: expect.any(String) },
    }] : []);
  },
);

test.each([["completed", 1], ["previous writer", 2], ["arrival only", 3], ["different prompt", 4]] as const)(
  "conversation-host resume reconciles the exact Claude terminal receipt (%s)", async (control, ordinal) => {
    const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const sessionId = uuid(20 + ordinal);
    const inputUuid = uuid(24);
    const fixture = structuredConversation({ engine: "claude", sessionId });
    const key = { engine: "claude" as const, sessionId };
    const entry = fixture.registry.hostEntry(key)!;
    const at = Date.parse("2026-11-25T07:00:00.000Z");
    const now = at + DEFAULT_STALL_AFTER_MS;
    const owner = { pid: process.pid, startIdentity: `fixture:${(at - 5_000) / 1000}:0` };
    const native: ClaudeNativeInput = { sessionId, process: control === "previous writer" ? { ...owner, pid: owner.pid + 1 } : owner,
      writerId: uuid(25), inputUuid, version: 1, intent: "may-have-written" };
    fixture.registry.setStructuredHostClaimed(key, { ...entry.structuredHost!, process: owner, activeTurnRef: null },
      "idle", entry.claimOwner!, entry.claimEpoch);
    const input = normalizeQueueEntry({ id: "fixture-claude-input", text: "Fixture prompt." });
    const ledger = new FileClaudeDeliveryLedger();
    const promptUuid = control === "different prompt" ? uuid(27) : inputUuid;
    try {
      setSystemTime(new Date(at - 2_000));
      await ledger.recordNativeIntent(sessionId, input, "turn-started", native);
      fs.writeFileSync(fixture.path, [
        { type: "user", sessionId, uuid: promptUuid, timestamp: new Date(at - 1_000).toISOString(),
          message: { role: "user", content: input.content.text } },
        { type: "api-request", id: "fixture-api-request", timestamp: new Date(at).toISOString() },
        { type: "tools-used", tools: ["Read"] },
        { type: "last-prompt", lastPrompt: input.content.text },
        { type: "session-owner", sessionId },
        { type: "atis-latch" },
        { type: "api-request-route", route: "messages" },
        { type: "data-flow-records", records: [] },
        { type: "queue-operation", operation: "enqueue" },
      ].map(record => JSON.stringify(record)).join("\n") + "\n");
      setSystemTime(new Date(at + 1));
      if (control === "arrival only") {
        expect(await ledger.recordNativeConsumed(sessionId, { ...native, canonicalUuid: inputUuid,
          entryId: input.id, contentDigest: input.contentDigest, turnId: input.id })).toBe("accepted");
      } else {
        expect(await ledger.confirmNativeResult(sessionId, { ...native, resultUuid: uuid(26),
          inputUuids: [inputUuid], turnId: input.id, status: "completed" })).toBe("accepted");
      }
    } finally { setSystemTime(); }
    const completed = control === "completed";
    const activity = await agentLivenessSnapshot({ transcriptPath: fixture.path }, {
      now: () => now,
      probe: { now: () => now, pidAlive: pid => pid === owner.pid, processIdentity: pid => pid === owner.pid ? owner.startIdentity : null },
      describeTranscript: async () => ({ path: fixture.path, engine: "claude", title: "Fixture", project: "fixture",
        mtimeMs: at, conversationId: fixture.conversationId, activity: null, activityReason: null }),
      registrySnapshot: () => fixture.registry.readOnlySnapshot(), pipelines: () => [], workProcesses: () => [],
      transcriptEvidence: readLivenessTranscriptEvidence,
    });
    expect(activity).toMatchObject({ stalledCount: completed ? 0 : 1,
      conversations: [completed ? { turnState: "idle" } : {
        reason: "claude_api_request_stalled", apiRequestAt: new Date(at).toISOString(), stalledForMs: DEFAULT_STALL_AFTER_MS,
      }] });
    let replacements = 0;
    let publications = 0;
    setConversationHostDependenciesForTests({
      applyConversationAction: request => applyConversationAction(request, {
        registry: () => fixture.registry, structuredEnabled: () => true,
        resumeConversation: async () => { throw new Error("unexpected canonical resume"); },
        dispatchStructuredControl: request => dispatchStructuredControl(request, {
          registry: fixture.registry, enabled: () => true, hostProcessAlive: () => true, now: () => now,
          onResumed: () => {}, republish: async () => { publications++; return true; },
          recover: async () => { replacements++; return null; },
        }),
      }),
    });
    try {
      const response = await conversationHostPOST(new NextRequest("http://localhost/api/conversation-host", {
        method: "POST", headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ conversationId: fixture.conversationId, action: "resume", operationId: "fixture-resume-command" }),
      }));
      expect(response.status).toBe(completed ? 200 : 503);
      if (completed) expect(await response.json()).toMatchObject({ outcome: "resumed", spawned: false });
      expect(replacements).toBe(completed ? 0 : 1);
      expect(publications).toBe(completed ? 1 : 0);
    } finally { setConversationHostDependenciesForTests(null); }
  },
);

test("stale-live Claude resume recovers after a PID start-identity mismatch", async () => {
  const fixture = structuredConversation({ engine: "claude" });
  const conversation = fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!;
  const generation = conversation.generations.at(-1)!;
  const key = { engine: conversation.engine, sessionId: generation.id } as const;
  const entry = fixture.registry.snapshot().entries[`${key.engine}:${key.sessionId}`]!;
  fixture.registry.setStructuredHostClaimed(key, {
    ...entry.structuredHost!,
    process: { pid: process.pid, startIdentity: "reused-pid-start-identity" },
    activeTurnRef: "stale-claude-turn",
  }, "live", entry.claimOwner!, entry.claimEpoch, true);
  const recoveries: unknown[] = [];

  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: fixture.conversationId,
    action: "resume",
  }, {
    registry: fixture.registry,
    enabled: () => true,
    recover: async (request) => {
      recoveries.push(request);
      return {
        target: null,
        path: fixture.path,
        conversationId: fixture.conversationId as `conversation_${string}`,
        spawned: true,
      };
    },
  });

  expect(recoveries).toEqual([{
    path: fixture.path,
    conversationId: fixture.conversationId,
  }]);
  expect(result).toMatchObject({
    status: 200,
    body: {
      ok: true,
      target: fixture.conversationId,
      outcome: "resumed",
      spawned: true,
    },
  });
});

test("dead structured resume falls through to canonical recovery", async () => {
  const fixture = structuredConversation();
  const conversation = fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!;
  const generation = conversation.generations.at(-1)!;
  const key = { engine: conversation.engine, sessionId: generation.id } as const;
  const entry = fixture.registry.snapshot().entries[`${key.engine}:${key.sessionId}`]!;
  fixture.registry.setStructuredHostClaimed(key, {
    ...entry.structuredHost!,
    endpoint: "stdio:released",
    process: null,
    activeTurnRef: null,
  }, "dead", entry.claimOwner!, entry.claimEpoch, true);

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "resume" }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
  });

  expect(result).toBeNull();

  // controls the structured host does not implement stay fenced (only resume recovers)
  const dialogKey = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "dialog-key" }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
  });
  expect(dialogKey).toEqual({ status: 409, body: { error: "structured host does not support the dialog-key control" } });
});

test("structured interrupt uses the runtime command channel", async () => {
  const fixture = structuredConversation();
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "interrupt-one", receipt: { operationId: "interrupt-one", status: "pending" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;
  let kicks = 0;

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "interrupt" }, {
    registry: fixture.registry,
    client,
    operationId: () => "interrupt-one",
    kick: () => { kicks += 1; },
    enabled: () => true,
  });

  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true, target: fixture.conversationId } });
  expect(commands).toEqual([{
    kind: "interrupt",
    operationId: "interrupt-one",
    origin: { kind: "operator" },
    idempotencyKey: "interrupt-one",
    conversationId: fixture.conversationId,
    turnId: "turn-live",
  }]);
  expect(kicks).toBe(1);
});

test("an interrupt bound to the turn its caller saw carries that turn, and is refused with nothing sent once another turn runs", async () => {
  const fixture = structuredConversation();
  const commands: Array<{ turnId?: string }> = [];
  const client = {
    command: async (command: { turnId?: string }) => {
      commands.push(command);
      return { operationId: "interrupt-bound", receipt: { operationId: "interrupt-bound", status: "pending" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;
  let kicks = 0;
  const dispatch = (turnId: string) => dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "interrupt", turnId }, {
    registry: fixture.registry, client, operationId: () => "interrupt-bound", kick: () => { kicks += 1; }, enabled: () => true,
  });

  expect(await dispatch("turn-live")).toMatchObject({ status: 202, body: { ok: true, operationId: "interrupt-bound" } });
  expect(commands.map(command => command.turnId)).toEqual(["turn-live"]);

  /* The operator saw turn-before; the conversation has moved on to turn-live. */
  expect(await dispatch("turn-before")).toEqual({ status: 409, body: { ok: false, outcome: "failed", code: "stale-turn",
    error: "the turn this interrupt was meant for is no longer running" } });
  expect(commands).toHaveLength(1);
  expect(kicks).toBe(1);
});

test("structured kill enters the durable runtime command channel", async () => {
  const fixture = structuredConversation();
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "kill-one", receipt: { operationId: "kill-one", status: "pending" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;
  let kicks = 0;

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "kill" }, {
    registry: fixture.registry,
    client,
    operationId: () => "kill-one",
    kick: () => { kicks += 1; },
    enabled: () => true,
  });

  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true, target: fixture.conversationId } });
  expect(commands).toEqual([{
    kind: "kill",
    pendingSendIds: [],
    targets: [{ sessionId: expect.any(String), claimEpoch: 1, process: expect.objectContaining({ pid: process.pid }) }],
    origin: { kind: "operator" },
    operationId: "kill-one",
    idempotencyKey: "kill-one",
    conversationId: fixture.conversationId,
    sessionKey: { engine: "codex", sessionId: expect.any(String) },
  }]);
  expect(kicks).toBe(1);
});

test("a caller with no control channel gets the typed unavailable answer, and no command is sent (#1501)", async () => {
  const fixture = structuredConversation();

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "kill" }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
  });

  expect(result).toEqual({
    status: 503,
    body: { error: "structured runtime host is unavailable", code: "runtime-host-unavailable" },
  });
});

function terminateStructuredFixture(fixture: { registry: AgentRegistry; conversationId: string }): void {
  const conversation = fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!;
  const generation = conversation.generations.at(-1)!;
  fixture.registry.terminateStructuredHost({ engine: conversation.engine, sessionId: generation.id });
}

test("structured kill addressed by conversationId enters the durable command channel", async () => {
  const fixture = structuredConversation();
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "kill-by-id", receipt: { operationId: "kill-by-id", status: "queued" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({ path: "", conversationId: fixture.conversationId, action: "kill" }, {
    registry: fixture.registry,
    client,
    operationId: () => "kill-by-id",
    kick: () => {},
    enabled: () => true,
  });

  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true, target: fixture.conversationId } });
  expect(commands).toEqual([{
    kind: "kill",
    pendingSendIds: [],
    targets: [{ sessionId: expect.any(String), claimEpoch: 1, process: expect.objectContaining({ pid: process.pid }) }],
    origin: { kind: "operator" },
    operationId: "kill-by-id",
    idempotencyKey: "kill-by-id",
    conversationId: fixture.conversationId,
    sessionKey: { engine: "codex", sessionId: expect.any(String) },
  }]);
});

test("a delivered kill receipt resolves as a terminal success, not a failure", async () => {
  const fixture = structuredConversation();
  const client = {
    command: async () => ({
      operationId: "kill-delivered",
      receipt: { operationId: "kill-delivered", status: "delivered" },
      replayed: true,
    }),
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "kill" }, {
    registry: fixture.registry,
    client,
    operationId: () => "kill-delivered",
    kick: () => {},
    enabled: () => true,
  });

  expect(result).toMatchObject({
    status: 200,
    body: { ok: true, structured: true, target: fixture.conversationId, receipt: { status: "delivered" } },
  });
});

test("a kill transport timeout after journal admission reports the durable receipt", async () => {
  const fixture = structuredConversation();
  const probes: string[] = [];
  let kicks = 0;
  const client = {
    command: async () => {
      throw new RuntimeHostUnavailableError("runtime host request timed out");
    },
    operationStatus: async (operationId: string) => {
      probes.push(operationId);
      return {
        operationId,
        receipt: { operationId, status: "delivered", conversationId: fixture.conversationId },
        replayed: true,
      };
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({ path: "", conversationId: fixture.conversationId, action: "kill" }, {
    registry: fixture.registry,
    client,
    operationId: () => "kill-timeout",
    kick: () => { kicks += 1; },
    enabled: () => true,
  });

  expect(probes).toEqual(["kill-timeout"]);
  expect(kicks).toBe(1);
  expect(result).toMatchObject({
    status: 200,
    body: { ok: true, structured: true, target: fixture.conversationId, operationId: "kill-timeout", receipt: { status: "delivered" } },
  });
});

test("an owned kill leaves an uncertain acknowledgement for its caller to reconcile", async () => {
  const fixture = structuredConversation();
  let commands = 0, reads = 0;
  const client = {
    command: async () => {
      commands++;
      throw new RuntimeHostUnavailableError("runtime host request timed out");
    },
    operationStatus: async () => { reads++; return null; },
  } as unknown as RuntimeHostClient;
  const result = await dispatchStructuredControl({
    path: fixture.path, conversationId: fixture.conversationId, action: "kill", operationId: "owned-fixture-stop",
    onlyIfIdle: { revision: 1, writerClaim: "fixture-writer" },
  }, { registry: fixture.registry, client, enabled: () => true, recoverTransportReceipt: false });
  expect(result).toEqual({ status: 503, body: { error: "runtime host request timed out" } });
  expect({ commands, reads }).toEqual({ commands: 1, reads: 0 });
});

test("a kill transport timeout with no durable record stays a retryable failure", async () => {
  const fixture = structuredConversation();
  const client = {
    command: async () => {
      throw new RuntimeHostUnavailableError("runtime host request timed out");
    },
    operationStatus: async () => null,
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "kill" }, {
    registry: fixture.registry,
    client,
    operationId: () => "kill-lost",
    kick: () => {},
    enabled: () => true,
  });

  expect(result).toEqual({ status: 503, body: { error: "runtime host request timed out" } });
});

test.each(["operator", "agent"] as const)("a dead structured session replays its terminal kill outcome for path callers (%s)", async actor => {
  const fixture = structuredConversation();
  terminateStructuredFixture(fixture);

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "kill", actor: actor === "agent" ? { kind: "agent", conversationId: fixture.conversationId } : { kind: "operator" } }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
  });

  expect(result).toEqual({
    status: 200,
    body: { ok: true, structured: true, target: fixture.conversationId, outcome: "delivered" },
  });
});

test.each(["operator", "agent"] as const)("a dead structured session replays its terminal kill outcome for conversation-id callers (%s)", async actor => {
  const fixture = structuredConversation();
  terminateStructuredFixture(fixture);

  const result = await dispatchStructuredControl({ path: "", conversationId: fixture.conversationId, action: "kill", actor: actor === "agent" ? { kind: "agent", conversationId: fixture.conversationId } : { kind: "operator" } }, {
    registry: fixture.registry,
    client: null,
    enabled: () => true,
  });

  expect(result).toEqual({
    status: 200,
    body: { ok: true, structured: true, target: fixture.conversationId, outcome: "delivered" },
  });
});

test.each(["operator", "agent"] as const)("a dead structured branch replays terminal kill without branch/root pane failures (%s)", async actor => {
  const root = structuredConversation();
  const branch = structuredConversation({
    registry: root.registry,
    parentConversationId: root.conversationId as `conversation_${string}`,
  });
  terminateStructuredFixture(branch);
  terminateStructuredFixture(root);

  const branchResult = await dispatchStructuredControl({ path: branch.path, conversationId: "", action: "kill", actor: actor === "agent" ? { kind: "agent", conversationId: branch.conversationId } : { kind: "operator" } }, {
    registry: root.registry,
    client: null,
    enabled: () => true,
  });
  const rootResult = await dispatchStructuredControl({ path: "", conversationId: root.conversationId, action: "kill", actor: actor === "agent" ? { kind: "agent", conversationId: root.conversationId } : { kind: "operator" } }, {
    registry: root.registry,
    client: null,
    enabled: () => true,
  });

  expect(branchResult).toEqual({
    status: 200,
    body: { ok: true, structured: true, target: branch.conversationId, outcome: "delivered" },
  });
  expect(rootResult).toEqual({
    status: 200,
    body: { ok: true, structured: true, target: root.conversationId, outcome: "delivered" },
  });
});

test.each(["dead", "failed"] as const)("an operator kill retains cancellation intent on a %s host", async outcome => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { hasRuntimeSwitchKill } = await import("@/lib/pipelines/runtimeSwitch");
  const fixture = structuredConversation({ pipeline: true });
  if (outcome === "dead") terminateStructuredFixture(fixture);
  const filename = path.join(process.env.LLV_STATE_DIR!, `stop-intent-${crypto.randomUUID()}.sqlite`);
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
  const client = { command: async command => journal.executeOperation(command),
    operationStatus: async id => journal.operationResult(id), effectBatch: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor) } as RuntimeHostClient;
  try {
    const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "kill", operationId: "operator-stop-intent" }, {
      registry: fixture.registry, client, enabled: () => true, kick: () => {},
    });
    expect(result).toMatchObject({ status: 202, body: { operationId: "operator-stop-intent", receipt: { origin: "operator" } } });
    journal.transitionOperation("operator-stop-intent", "failed");
    journal.append({ scope: { type: "session", id: fixture.conversationId }, kind: "delta", payload: { text: "later history" } });
    journal.compact(1);
    expect(journal.operationResult("operator-stop-intent")).toBeNull();
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(await hasRuntimeSwitchKill(client, fixture.conversationId, new Date(1000).toISOString(), [], true)).toBe(true);
    expect(journal.effectBatch(100, ["runtime.kill-boundary"])).toHaveLength(0);
  } finally { journal.close(); }
});

test.each((["interrupt", "kill"] as const).flatMap(action => ["monitor", "api-client", "operator"].map(caller => ({ action, caller }))))
("verified $caller custody reaches the durable $action boundary", async ({ action, caller }) => {
  const { hasRuntimeSwitchKill } = await import("@/lib/pipelines/runtimeSwitch");
  const fixture = structuredConversation({ pipeline: true });
  const filename = path.join(process.env.LLV_STATE_DIR!, `control-author-${crypto.randomUUID()}.sqlite`);
  const journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
  journal.append({ scope: { type: "session", id: fixture.conversationId }, kind: "session-status", payload: {
    conversationId: fixture.conversationId, sessionKey: { engine: "codex", sessionId: fixture.registry.conversation(fixture.conversationId as `conversation_${string}`)!.generations.at(-1)!.id },
    host: "hosted", turn: "running", activeTurnId: "turn-live", writerClaim: "verified-control-writer", attentionIds: [],
  } });
  const client = { command: async command => journal.executeOperation(command), operationStatus: async id => journal.operationResult(id),
    effectBatch: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor) } as RuntimeHostClient;
  try {
    const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action, operationId: "verified-control-origin",
      actor: { kind: "operator" }, controlOrigin: caller === "operator" ? { kind: "operator" } : { kind: "agent", role: caller } },
    { registry: fixture.registry, client, enabled: () => true, kick: () => {} });
    expect(result).toMatchObject({ status: 202, body: { receipt: { status: action === "interrupt" ? "pending" : "queued",
      origin: caller === "operator" ? "operator" : "system" } } });
    journal.transitionOperation("verified-control-origin", "failed");
    expect(journal.effectBatch(100, ["runtime.stop-notice"])).toEqual([]);
    journal.append({ scope: { type: "session", id: fixture.conversationId }, kind: "delta", payload: { text: "later history" } });
    journal.compact(1);
    expect(await hasRuntimeSwitchKill(client, fixture.conversationId, new Date(1000).toISOString(), [], true)).toBe(caller === "operator");
  } finally { journal.close(); }
});

test("disabled structured hosting leaves persisted ownership on the legacy control path", async () => {
  const fixture = structuredConversation();
  const commands: unknown[] = [];
  const client = {
    command: async (command: unknown) => {
      commands.push(command);
      throw new Error("disabled structured control reached the runtime host");
    },
  } as unknown as RuntimeHostClient;

  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "interrupt" }, {
    registry: fixture.registry,
    client,
    enabled: () => false,
  });

  expect(result).toBeNull();
  expect(commands).toEqual([]);
});

test("ordinary message routing remains outside the explicit-control module", async () => {
  const fixture = structuredConversation();
  expect(await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "" }, { registry: fixture.registry, enabled: () => true }))
    .toBeNull();
});


/* #1279 at the structured reconfigure seam. The account switch a structured
   conversation takes is the path that PLACES its work on an account, and it
   returned before the legacy path without consulting the binding at all.

   What it owes the binding is ATTRIBUTION, not a veto: the pool is the default
   the Viewer selects from on its own, and a deliberate switch — by the operator
   or by an agent acting for them — is a control that reaches outside it and is
   recorded when it does. Account ids here are invented; nothing names a real
   account. */

const ALLOWED_ACCOUNT = "codex-reserved";
const OUTSIDE_ACCOUNT = "codex-outside";

function recordingClient(commands: unknown[]): RuntimeHostClient {
  return {
    command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "reconfigure-choice", receipt: { operationId: "reconfigure-choice", status: "queued" }, replayed: false };
    },
  } as unknown as RuntimeHostClient;
}

async function switchAccount(
  fixture: { registry: AgentRegistry; path: string },
  accountId: string,
  commands: unknown[],
  request: Partial<Parameters<typeof dispatchStructuredControl>[0]> = {},
  dependencies: Parameters<typeof dispatchStructuredControl>[1] = {},
) {
  return dispatchStructuredControl({
    path: fixture.path,
    conversationId: "",
    action: "reconfigure",
    reconfiguration: { model: "gpt-5.6-sol", effort: "high", fast: true, accountId },
    ...request,
  }, {
    registry: fixture.registry,
    client: recordingClient(commands),
    operationId: () => "reconfigure-choice",
    accountExists: () => true,
    enabled: () => true,
    ...dependencies,
  });
}

test("a deliberate switch outside the project's pool is carried out and attributed", async () => {
  const fixture = structuredConversation();
  const project = projectForCwd(sandbox);
  expect(project).toBeTruthy();
  expect(bindAccountToProject("codex", ALLOWED_ACCOUNT, project!).ok).toBe(true);

  const commands: unknown[] = [];
  const result = await switchAccount(fixture, OUTSIDE_ACCOUNT, commands);

  /* The choice stands: the operator asked for this account by name. */
  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true } });
  expect(commands).toMatchObject([{ kind: "reconfigure", accountId: OUTSIDE_ACCOUNT }]);
  /* And the answer says plainly that it went outside the pool. */
  expect(result).toMatchObject({
    body: {
      accountOverride: {
        outsidePool: true,
        accountId: OUTSIDE_ACCOUNT,
        project,
        allowedAccountIds: [ALLOWED_ACCOUNT],
        reason: "outside-pool",
        actor: "operator",
        recorded: true,
      },
    },
  });
  /* The durable record the project view renders: who, when, and what the pool
     was at that moment. */
  expect(accountProjectOverrides({ project, engine: "codex" })).toMatchObject([{
    accountId: OUTSIDE_ACCOUNT,
    actor: "operator",
    actorConversationId: null,
    conversationId: fixture.conversationId,
    reason: "outside-pool",
    via: "structured-reconfigure",
    allowedAccountIds: [ALLOWED_ACCOUNT],
  }]);
});

test("an agent's out-of-pool switch is recorded under the agent that made it", async () => {
  const fixture = structuredConversation();
  const project = projectForCwd(sandbox);
  expect(bindAccountToProject("codex", ALLOWED_ACCOUNT, project!).ok).toBe(true);

  const commands: unknown[] = [];
  const result = await switchAccount(fixture, OUTSIDE_ACCOUNT, commands, {
    actor: { kind: "agent", conversationId: "conversation_caller" },
  });

  expect(result).toMatchObject({ status: 202, body: { accountOverride: { actor: "agent" } } });
  expect(commands).toHaveLength(1);
  expect(accountProjectOverrides({ project })).toMatchObject([{
    actor: "agent",
    actorConversationId: "conversation_caller",
  }]);
});

test("a switch inside the allowed set is unchanged, and attributes nothing", async () => {
  const fixture = structuredConversation();
  const project = projectForCwd(sandbox);
  expect(bindAccountToProject("codex", ALLOWED_ACCOUNT, project!).ok).toBe(true);

  const commands: unknown[] = [];
  const result = await switchAccount(fixture, ALLOWED_ACCOUNT, commands);

  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true, operationId: "reconfigure-choice" } });
  expect((result as { body: Record<string, unknown> }).body).not.toHaveProperty("accountOverride");
  expect(commands).toMatchObject([{ kind: "reconfigure", accountId: ALLOWED_ACCOUNT }]);
  expect(accountProjectOverrides()).toEqual([]);
});

test("an unbound project switches exactly as it always did", async () => {
  const fixture = structuredConversation();
  expect(accountProjectBindings()).toEqual([]);

  const commands: unknown[] = [];
  const result = await switchAccount(fixture, OUTSIDE_ACCOUNT, commands);

  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true } });
  expect((result as { body: Record<string, unknown> }).body).not.toHaveProperty("accountOverride");
  expect(commands).toMatchObject([{ kind: "reconfigure", accountId: OUTSIDE_ACCOUNT }]);
  expect(accountProjectOverrides()).toEqual([]);
});

test("a binding record this process cannot read does not veto a named choice, and is recorded as unreadable", async () => {
  const fixture = structuredConversation();
  fs.mkdirSync(STATE, { recursive: true });
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "codex" }] });

  const commands: unknown[] = [];
  const result = await switchAccount(fixture, OUTSIDE_ACCOUNT, commands);

  /* A damaged file is not a decision anybody made: it fails closed for what the
     Viewer picks on its own, and must not stand in for the operator's choice. */
  expect(result).toMatchObject({
    status: 202,
    body: { accountOverride: { reason: "binding-unreadable", allowedAccountIds: null, recorded: true } },
  });
  expect(commands).toMatchObject([{ kind: "reconfigure", accountId: OUTSIDE_ACCOUNT }]);
  expect(accountProjectOverrides()).toMatchObject([{ reason: "binding-unreadable", accountId: OUTSIDE_ACCOUNT }]);
});

test("the choice is classified against the conversation's durable project, not the caller's word for it", async () => {
  const fixture = structuredConversation();
  const asked: unknown[] = [];
  const commands: unknown[] = [];

  await switchAccount(fixture, OUTSIDE_ACCOUNT, commands, {}, {
    attributeAccountChoice: (choice) => {
      asked.push(choice);
      return null;
    },
  });

  expect(asked).toMatchObject([{
    engine: "codex",
    project: projectForCwd(sandbox),
    accountId: OUTSIDE_ACCOUNT,
    conversationId: fixture.conversationId,
    via: "structured-reconfigure",
  }]);
});

test("re-stating the account a conversation already runs on moves nothing, and records nothing", async () => {
  const fixture = structuredConversation();
  const project = projectForCwd(sandbox);
  /* The account this fixture is already on, and one the project does not
     allow: a reconfigure that repeats it is a model change, not a switch. */
  expect(bindAccountToProject("codex", ALLOWED_ACCOUNT, project!).ok).toBe(true);

  const commands: unknown[] = [];
  const result = await switchAccount(fixture, "codex-subscription", commands);

  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true } });
  expect((result as { body: Record<string, unknown> }).body).not.toHaveProperty("accountOverride");
  expect(accountProjectOverrides()).toEqual([]);
});

test("a reconfigure that names no account never consults the binding record", async () => {
  const fixture = structuredConversation();
  fs.mkdirSync(STATE, { recursive: true });
  /* A record damaged badly enough that any read of it refuses: a model change
     still behaves exactly as it does today, because it places this
     conversation's work on no new account. */
  seedAccountSource(BINDINGS_SOURCE, "{ not json");

  const commands: unknown[] = [];
  const result = await dispatchStructuredControl({
    path: fixture.path,
    conversationId: "",
    action: "reconfigure",
    reconfiguration: { model: "gpt-5.6-sol", effort: "high", fast: true },
  }, {
    registry: fixture.registry,
    client: recordingClient(commands),
    operationId: () => "reconfigure-choice",
    enabled: () => true,
  });

  expect(result).toMatchObject({ status: 202, body: { ok: true, structured: true } });
  expect((result as { body: Record<string, unknown> }).body).not.toHaveProperty("accountOverride");
  expect(commands).toMatchObject([{ kind: "reconfigure", model: "gpt-5.6-sol" }]);
  expect(accountProjectOverrides()).toEqual([]);
});

test("a reconfigure the structured host refuses records nothing", async () => {
  /* The record used to be appended before the command was ever sent, so a
     reconfigure the host refused still left an out-of-pool switch on the
     project view — one that never happened, in a journal that only appends. */
  const fixture = structuredConversation();
  const project = projectForCwd(sandbox);
  expect(bindAccountToProject("codex", ALLOWED_ACCOUNT, project!).ok).toBe(true);

  const result = await switchAccount(fixture, OUTSIDE_ACCOUNT, [], {}, {
    client: {
      command: async () => { throw new Error("the structured host refused the reconfigure"); },
    } as unknown as RuntimeHostClient,
  });

  expect(result).toMatchObject({ status: 503 });
  expect((result as { body: Record<string, unknown> }).body).not.toHaveProperty("accountOverride");
  expect(accountProjectOverrides()).toEqual([]);
});

test("a socket that fails after the host took the reconfigure attributes the switch it accepted", async () => {
  /* The other side of the same rule: the durable receipt says the command was
     accepted, so this is a switch that happened and the record describes it. */
  const fixture = structuredConversation();
  const project = projectForCwd(sandbox);
  expect(bindAccountToProject("codex", ALLOWED_ACCOUNT, project!).ok).toBe(true);

  const result = await switchAccount(fixture, OUTSIDE_ACCOUNT, [], {}, {
    client: {
      command: async () => { throw new RuntimeHostUnavailableError("runtime host request timed out"); },
      operationStatus: async (operationId: string) => ({
        operationId,
        receipt: { operationId, status: "queued", conversationId: fixture.conversationId },
        replayed: true,
      }),
    } as unknown as RuntimeHostClient,
  });

  expect(result).toMatchObject({
    status: 202,
    body: { accountOverride: { outsidePool: true, accountId: OUTSIDE_ACCOUNT, recorded: true } },
  });
  expect(accountProjectOverrides({ project })).toMatchObject([{
    accountId: OUTSIDE_ACCOUNT,
    via: "structured-reconfigure",
  }]);
});

/* ── #1846: a pick is the conversation's intended account ─────────────────── */

/** A client over a real runtime journal in a private SQLite file: what the dispatch writes is what the queue reads. */
function journalClient(name: string): { journal: RuntimeJournal; client: RuntimeHostClient; commands: RuntimeOperationCommand[] } {
  const journal = new RuntimeJournal(path.join(sandbox, `${name}.sqlite`), { structuredHosts: true });
  const commands: RuntimeOperationCommand[] = [];
  const client = {
    command: async (command: RuntimeOperationCommand) => {
      commands.push(command);
      return journal.executeOperation(command);
    },
    effectBatch: async (kinds?: readonly string[], afterEventSeq = 0) => journal.effectBatch(100, kinds, afterEventSeq),
    operationStatus: async (operationId: string) => journal.operationResult(operationId),
  } as unknown as RuntimeHostClient;
  return { journal, client, commands };
}

async function pickAccount(
  fixture: { registry: AgentRegistry; path: string },
  client: RuntimeHostClient,
  operationId: string,
  reconfiguration: { model: string; effort: string; fast: boolean; accountId?: string },
) {
  return dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "reconfigure", reconfiguration }, {
    registry: fixture.registry,
    client,
    operationId: () => operationId,
    accountExists: () => true,
    enabled: () => true,
    kick: () => {},
  });
}

function profiledConversation() {
  const fixture = structuredConversation();
  const id = fixture.conversationId as `conversation_${string}`;
  fixture.registry.updateConversationLaunchProfile(id, { model: "gpt-5.6-sol", effort: "high", fast: true });
  return { ...fixture, id };
}

for (const caller of ["control", "migration"] as const) {
  for (const refuse of [false, true]) test(`waiting-pick withdrawal through ${caller} waits off-loop and preserves a refused pick (${refuse})`, async () => {
    const { sqliteRegistryFixture, registryLockHolder, whileRegistryWriterHeld } = await import("@/lib/agent/registryLockHolderFixture");
    const { blockingWaitDiagnostics, resetBlockingWaitsForTests } = await import("@/lib/blockingWaits");
    const { drainHeldDeliveries } = await import("@/lib/accounts/migration/coordinator");
    const made = sqliteRegistryFixture("llv-waiting-pick", refuse ? { sqliteWriterDeadlineMs: 80 } : {});
    const holder = registryLockHolder(made.sqliteFilename);
    const fixture = structuredConversation({ registry: made.registry });
    const id = fixture.conversationId as `conversation_${string}`;
    const profile = { model: "gpt-5.6-sol", effort: "high", fast: true };
    made.registry.updateConversationLaunchProfile(id, profile);
    const { journal, client } = journalClient(`waiting-pick-${caller}-${refuse}`);
    const withdraw = () => caller === "control"
      ? pickAccount(fixture, client, "pick-current", { ...profile, accountId: "codex-subscription" })
      : applyConversationMigration({ conversationId: id, action: "withdraw", operationId: "pick-b" },
          { registry: () => made.registry, operationStatus: operationId => client.operationStatus(operationId), kick: () => {} });
    try {
      expect((await pickAccount(fixture, client, "pick-b", { ...profile, accountId: "codex-b" }))?.status).toBe(202);
      const held = made.registry.holdDelivery(id, "accepted before withdrawal", "waiting-pick-original-key");
      resetBlockingWaitsForTests(() => {});
      await holder.hold();
      const { value } = await whileRegistryWriterHeld(holder, withdraw, { release: !refuse });

      expect(value?.status).toBe(refuse ? 503 : 200);
      expect(blockingWaitDiagnostics().longest.find(wait => wait.label === "migration.withdraw-pick")?.operationId).toBe("pick-b");
      if (refuse) {
        expect(value?.body).toMatchObject({ retryable: true });
        expect(made.registry.reconfigureCancelled(id, "pick-b")).toBe(false);
        expect(made.registry.snapshot().heldDeliveries[held.id]?.text).toBe(held.text);
        await holder.release();
        expect((await withdraw())?.status).toBe(200);
      }
      expect(made.registry.reconfigureCancelled(id, "pick-b")).toBe(true);
      let inputs = 0;
      const port = { async deliver() { inputs += 1; return "delivered" as const; } };
      await drainHeldDeliveries(id, port, made.registry);
      await drainHeldDeliveries(id, port, made.registry);
      expect(inputs).toBe(1);
    } finally {
      await holder.close();
      journal.close();
      made.registry.close();
      made.cleanup();
    }
  });
}

test("picking B and then the account it runs on withdraws B, and no migration is ever attempted", async () => {
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient("b-then-a");
  const profile = { model: "gpt-5.6-sol", effort: "high", fast: true };

  expect(await pickAccount(fixture, client, "pick-b", { ...profile, accountId: "codex-b" }))
    .toMatchObject({ status: 202, body: { operationId: "pick-b" } });
  const back = await pickAccount(fixture, client, "pick-a", { ...profile, accountId: "codex-subscription" });
  expect(back).toEqual({
    status: 200,
    body: { ok: true, structured: true, target: fixture.conversationId, outcome: "withdrawn", withdrawn: "pick-b" },
  });
  /* Taking a pick back sends nothing new to the host. */
  expect(commands.map((command) => command.operationId)).toEqual(["pick-b"]);
  expect(fixture.registry.reconfigureCancelled(fixture.id, "pick-b")).toBe(true);

  /* And when the conversation is next engaged, the queue settles the withdrawn pick and moves nothing. */
  journal.executeOperation({
    kind: "send", operationId: "next-message", idempotencyKey: "next-message",
    conversationId: fixture.conversationId, text: "carry on", policy: "queue",
  });
  const moves: string[] = [];
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transition: async (operationId, status, details) => { journal.transitionOperation(operationId, status, details); },
    status: async (operationId) => journal.operationResult(operationId)?.receipt ?? null,
    reconfigureCancelled: (effect) => fixture.registry.reconfigureCancelled(effect.conversationId as `conversation_${string}`, effect.operationId),
  }, () => null, undefined, undefined, undefined, async (effect) => {
    moves.push(effect.operationId);
    return "applied";
  });
  await queue.drain();
  expect(moves).toEqual([]);
  expect(journal.operationResult("pick-b")?.receipt).toMatchObject({ status: "failed", reason: "cancelled" });
  expect(fixture.registry.conversation(fixture.id)?.migration ?? null).toBeNull();
  journal.close();
});

for (const pick of ["none", "waiting", "applying"] as const) test(`a full pipeline profile change preserves its current account selection (${pick})`, async () => {
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient(`full-profile-${pick}`);
  const profile = { model: "gpt-5.6-sol", effort: "high", fast: true };
  try {
    if (pick !== "none") await pickAccount(fixture, client, "pick-b", { ...profile, accountId: "codex-b" });
    if (pick === "applying") journal.transitionOperation("pick-b", "applying");
    const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId,
      action: "reconfigure", operationId: "full-profile-change", profileChanged: true,
      reconfiguration: { ...profile, accountId: "codex-subscription" } }, {
      registry: fixture.registry, client, enabled: () => true, accountExists: () => true, kick: () => {},
    });
    if (pick === "applying") {
      expect(result).toMatchObject({ status: 409, body: { code: "switch-applying" } });
      expect(commands).toHaveLength(1);
      expect(fixture.registry.reconfigureCancelled(fixture.id, "pick-b")).toBe(false);
    } else {
      expect(result).toMatchObject({ status: 202, body: { operationId: "full-profile-change" } });
      expect(commands.at(-1)).toMatchObject({ kind: "reconfigure", operationId: "full-profile-change", ...profile });
      expect(commands.at(-1)).not.toHaveProperty("accountId");
      if (pick === "waiting") expect(fixture.registry.reconfigureCancelled(fixture.id, "pick-b")).toBe(true);
    }
  } finally { journal.close(); }
});

test("naming the account it runs on once the pick is applying is refused, and the move is left alone", async () => {
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient("b-applying");
  const profile = { model: "gpt-5.6-sol", effort: "high", fast: true };
  await pickAccount(fixture, client, "pick-b", { ...profile, accountId: "codex-b" });
  /* A message engaged the pick: the queue claimed it and the move is under way. */
  journal.transitionOperation("pick-b", "applying");

  const back = await pickAccount(fixture, client, "pick-a", { ...profile, accountId: "codex-subscription" });
  expect(back).toMatchObject({ status: 409, body: { code: "switch-applying", applying: "pick-b" } });
  expect(commands.map((command) => command.operationId)).toEqual(["pick-b"]);
  expect(fixture.registry.reconfigureCancelled(fixture.id, "pick-b")).toBe(false);
  journal.close();
});

test("naming the account it runs on is refused while the claim holds a move whose receipt went back to queued", async () => {
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient("b-claimed-queued");
  const profile = { model: "gpt-5.6-sol", effort: "high", fast: true };
  await pickAccount(fixture, client, "pick-b", { ...profile, accountId: "codex-b" });
  /* A message engaged the pick and the registry claimed it; the move answered `pending` because its migration
     has not committed, so the queue put the receipt back to `queued` while the claim still holds it applying. */
  fixture.registry.claimConversationReconfigure(fixture.id, { operationId: "pick-b", revision: 1, accountId: "codex-b", profile });
  journal.transitionOperation("pick-b", "applying");
  journal.transitionOperation("pick-b", "queued", { reason: "turn-boundary" });

  const back = await pickAccount(fixture, client, "pick-a", { ...profile, accountId: "codex-subscription" });
  expect(back).toMatchObject({ status: 409, body: { code: "switch-applying", applying: "pick-b" } });
  expect(commands.map((command) => command.operationId)).toEqual(["pick-b"]);
  expect(fixture.registry.conversation(fixture.id)?.reconfigure).toMatchObject({ operationId: "pick-b", status: "applying" });
  expect(fixture.registry.reconfigureCancelled(fixture.id, "pick-b")).toBe(false);
  journal.close();
});

test("a claim that lands between the status read and the withdrawal is refused, never superseded", async () => {
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient("b-claim-race");
  const profile = { model: "gpt-5.6-sol", effort: "high", fast: true };
  await pickAccount(fixture, client, "pick-b", { ...profile, accountId: "codex-b" });
  const readStatus = client.operationStatus.bind(client);
  /* The queue claims the pick right after the route has read it as waiting. */
  client.operationStatus = async (operationId: string) => {
    const status = await readStatus(operationId);
    fixture.registry.claimConversationReconfigure(fixture.id, { operationId: "pick-b", revision: 1, accountId: "codex-b", profile });
    return status;
  };

  const back = await pickAccount(fixture, client, "pick-a", { ...profile, accountId: "codex-subscription" });
  expect(back).toMatchObject({ status: 409, body: { code: "switch-applying", applying: "pick-b" } });
  expect(commands.map((command) => command.operationId)).toEqual(["pick-b"]);
  expect(fixture.registry.conversation(fixture.id)?.reconfigure).toMatchObject({ operationId: "pick-b", status: "applying" });
  journal.close();
});

test("a settings change made while a pick waits keeps the picked account", async () => {
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient("carry-forward");
  await pickAccount(fixture, client, "pick-b", { model: "gpt-5.6-sol", effort: "high", fast: true, accountId: "codex-b" });
  await pickAccount(fixture, client, "effort-change", { model: "gpt-5.6-sol", effort: "xhigh", fast: true });
  expect(commands.at(-1)).toMatchObject({ operationId: "effort-change", effort: "xhigh", accountId: "codex-b" });
  journal.close();
});

test("naming the account it runs on with nothing else changed sends nothing, and releases a failed switch's hold", async () => {
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient("keep-current");
  fixture.registry.holdForFailedSwitch(fixture.id, { operationId: "pick-b", accountId: "codex-b", reason: "codex account requires authentication" });
  const result = await pickAccount(fixture, client, "pick-a", { model: "gpt-5.6-sol", effort: "high", fast: true, accountId: "codex-subscription" });
  expect(result).toMatchObject({ status: 200, body: { outcome: "withdrawn", withdrawn: null } });
  expect(commands).toEqual([]);
  expect(fixture.registry.switchHold(fixture.id)).toBeNull();
  journal.close();
});

test("a new pick ends a failed switch's hold when the queue claims it", () => {
  const fixture = profiledConversation();
  fixture.registry.holdForFailedSwitch(fixture.id, { operationId: "pick-b", accountId: "codex-b", reason: "the migration was refused" });
  expect(fixture.registry.switchHold(fixture.id)).toMatchObject({ accountId: "codex-b", reason: "the migration was refused" });
  fixture.registry.claimConversationReconfigure(fixture.id, {
    operationId: "pick-c", revision: 7, profile: { model: "gpt-5.6-sol", effort: "high", fast: true }, accountId: "codex-c",
  });
  expect(fixture.registry.switchHold(fixture.id)).toBeNull();
});

test("«send on the current account» releases the hold and wakes the queue, once", async () => {
  const fixture = profiledConversation();
  fixture.registry.holdForFailedSwitch(fixture.id, { operationId: "pick-b", accountId: "codex-b", reason: "the migration was refused" });
  let kicks = 0;
  const dependencies = { registry: () => fixture.registry, kick: () => { kicks += 1; } };
  expect(await applyConversationMigration({ conversationId: fixture.conversationId, action: "keep-current" }, dependencies))
    .toMatchObject({ status: 200, body: { keepCurrent: "released" } });
  expect(fixture.registry.switchHold(fixture.id)).toBeNull();
  expect(await applyConversationMigration({ conversationId: fixture.conversationId, action: "keep-current" }, dependencies))
    .toMatchObject({ status: 200, body: { keepCurrent: "nothing-held" } });
  expect(kicks).toBe(2);
});

for (const entry of ["keep-current", "current-account"] as const) {
  test(`${entry} releases a held send off the loop and a refused writer keeps it eligible`, async () => {
    const { sqliteRegistryFixture, registryLockHolder, whileRegistryWriterHeld } = await import("@/lib/agent/registryLockHolderFixture");
    const { blockingWaitDiagnostics, resetBlockingWaitsForTests } = await import("@/lib/blockingWaits");
    const made = sqliteRegistryFixture("llv-current-account-write", { sqliteWriterDeadlineMs: 80 });
    const holder = registryLockHolder(made.sqliteFilename);
    const fixture = structuredConversation({ registry: made.registry });
    const id = fixture.conversationId as `conversation_${string}`;
    made.registry.updateConversationLaunchProfile(id, { model: "gpt-5.6-sol", effort: "high", fast: true });
    const { journal, client } = journalClient(`writer-${entry}`);
    let kicks = 0;
    const command = () => entry === "keep-current"
      ? applyConversationMigration({ conversationId: id, action: entry, requestOperationId: "release-request" },
          { registry: () => made.registry, kick: () => { kicks += 1; } })
      : dispatchStructuredControl({ path: fixture.path, conversationId: id, action: "reconfigure", operationId: "release-request",
          reconfiguration: { accountId: "codex-subscription", model: "gpt-5.6-sol", effort: "high", fast: true } },
          { registry: made.registry, client, enabled: () => true, accountExists: () => true, kick: () => { kicks += 1; } });
    try {
      made.registry.holdForFailedSwitch(id, { operationId: "failed-switch", accountId: "target", reason: "switch refused" });
      const held = made.registry.holdDelivery(id, "accepted behind switch", "switch-held-key");
      resetBlockingWaitsForTests(() => {});
      await holder.hold();
      const { value: refused } = await whileRegistryWriterHeld(holder, command, { release: false });

      expect(refused).toMatchObject({ status: 503, body: { retryable: true } });
      expect(made.registry.switchHold(id)?.operationId).toBe("failed-switch");
      expect(made.registry.snapshot().heldDeliveries[held.id]?.state).toBe(held.state);
      expect(kicks).toBe(0);
      expect(blockingWaitDiagnostics().longest).toContainEqual(expect.objectContaining({
        site: "registry-lock-async", synchronous: false, label: "delivery.release-switch-hold", operationId: "release-request",
      }));
      await holder.release();
      expect(await command()).toMatchObject({ status: 200 });
      expect(made.registry.switchHold(id)).toBeNull();
      expect(await command()).toMatchObject({ status: 200 });
      expect(made.registry.snapshot().heldDeliveries[held.id]?.command.operationId).toBe(held.command.operationId);
    } finally {
      await holder.close();
      journal.close();
      made.registry.close();
      made.cleanup();
    }
  });
}

test("structured reconfigure captures an exact ultrafast rollback profile before choosing Standard", async () => {
  const fixture = structuredConversation();
  fixture.registry.updateConversationLaunchProfile(fixture.conversationId as `conversation_${string}`, {
    model: "gpt-6-astra", effort: "high", fast: true, serviceTier: "ultrafast",
  });
  const commands: unknown[] = [];
  const client = { command: async (command: unknown) => {
    commands.push(command);
    return { operationId: "tier-standard", receipt: { operationId: "tier-standard", status: "pending" }, replayed: false };
  } } as unknown as RuntimeHostClient;
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: "", action: "reconfigure", reconfiguration: { model: "gpt-6-astra", effort: "high", fast: false } }, {
    registry: fixture.registry, client, operationId: () => "tier-standard", enabled: () => true,
  });
  expect(result?.status).toBe(202);
  expect(commands).toEqual([expect.objectContaining({
    fast: false, previousProfile: { model: "gpt-6-astra", effort: "high", fast: true, serviceTier: "ultrafast" },
  })]);
});

test("provider recovery authority reaches the structured kill command", async () => {
  const fixture = structuredConversation({ recordLaunch: true });
  const original = fixture.registry.readOnlySnapshot();
  const conversation = original.conversations[fixture.conversationId]!;
  const generation = conversation.generations.at(-1)!;
  const entry = original.entries[`codex:${generation.id}`]!;
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: null,
    launchId: entry.structuredHostOperationId!, sessionId: generation.id, transcriptPath: generation.path };
  const onlyIfIdle = { revision: 1, writerClaim: "structured-host:test:1" };
  const commands: unknown[] = [];
  const client = { command: async (command: unknown) => {
    commands.push(command);
    return { operationId: "provider-retire", receipt: { operationId: "provider-retire", status: "queued" }, replayed: false };
  } } as unknown as RuntimeHostClient;
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId,
    action: "kill", onlyIfIdle, providerRecovery, admissionGuard: async () => true }, {
    registry: fixture.registry, client, operationId: () => "provider-retire", enabled: () => true, kick: () => {},
  });
  expect(result?.status).toBe(202);
  expect(commands).toEqual([expect.objectContaining({ kind: "kill", onlyIfIdle, providerRecovery })]);
});

test.each(["launch", "writer"] as const)("provider recovery refuses a changed %s during the final caller proof", async changedAuthority => {
  const fixture = structuredConversation({ recordLaunch: true });
  const snapshot = fixture.registry.readOnlySnapshot();
  const conversation = snapshot.conversations[fixture.conversationId]!;
  const original = conversation.generations.at(-1)!;
  const entry = snapshot.entries[`codex:${original.id}`]!;
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: null,
    launchId: entry.structuredHostOperationId!, sessionId: original.id, transcriptPath: original.path };
  const commands: unknown[] = [];
  const client = { command: async (command: unknown) => {
    commands.push(command);
    return { operationId: "provider-retire", receipt: { operationId: "provider-retire", status: "queued" }, replayed: false };
  } } as unknown as RuntimeHostClient;
  let admissionReads = 0;
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId,
    action: "kill", onlyIfIdle: { revision: 1, writerClaim: "structured-host:test:1" }, providerRecovery,
    admissionGuard: async () => {
      admissionReads++;
      await Promise.resolve();
      if (changedAuthority === "writer") {
        fixture.registry.upsert({ ...entry, claimOwner: "structured-host:successor", claimEpoch: 2,
          structuredHost: { ...entry.structuredHost!, writerClaimEpoch: 2 } });
      } else {
        const changed = structuredClone(fixture.registry.readOnlySnapshot());
        const latest = changed.conversations[fixture.conversationId]!;
        const replacement = { ...original, id: "replacement-session", path: `${fixture.path}.replacement` };
        latest.generations.push(replacement);
        changed.entries[`codex:${replacement.id}`] = { ...entry,
          key: { engine: "codex", sessionId: replacement.id }, artifactPath: replacement.path,
          structuredHostOperationId: "replacement-launch" };
        fs.writeFileSync(fixture.registry.filename, JSON.stringify(changed));
      }
      return true;
    } }, {
    registry: fixture.registry, client, operationId: () => "provider-retire", enabled: () => true, kick: () => {},
  });
  expect(result).toMatchObject({ status: 409, body: { ok: false, outcome: "failed",
    code: "provider_recovery_admission_refused", error: `provider recovery ${changedAuthority} changed before command dispatch` } });
  expect(admissionReads).toBe(1);
  expect(commands).toEqual([]);
});

test("provider recovery refuses a failed caller proof before command dispatch", async () => {
  const fixture = structuredConversation({ recordLaunch: true });
  const snapshot = fixture.registry.readOnlySnapshot();
  const conversation = snapshot.conversations[fixture.conversationId]!;
  const generation = conversation.generations.at(-1)!;
  const entry = snapshot.entries[`codex:${generation.id}`]!;
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: null,
    launchId: entry.structuredHostOperationId!, sessionId: generation.id, transcriptPath: generation.path };
  const commands: unknown[] = [];
  let admissionReads = 0;
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId,
    action: "kill", onlyIfIdle: { revision: 1, writerClaim: "structured-host:test:1" }, providerRecovery,
    admissionGuard: async () => {
      admissionReads++;
      return false;
    } }, {
    registry: fixture.registry,
    client: { command: async (command: unknown) => {
      commands.push(command);
      return { operationId: "provider-retire", receipt: { operationId: "provider-retire", status: "queued" }, replayed: false };
    } } as unknown as RuntimeHostClient,
    operationId: () => "provider-retire", enabled: () => true, kick: () => {},
  });
  expect(result).toMatchObject({ status: 409, body: { ok: false, outcome: "failed", code: "provider_recovery_admission_refused",
    error: "provider recovery turn or delivery proof changed before command dispatch" } });
  expect(admissionReads).toBe(1);
  expect(commands).toEqual([]);
});


test("provider recovery authority requires the structured idle-only kill", async () => {
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: null };
  expect(await dispatchStructuredControl({ path: "", conversationId: "conversation_fixture", action: "kill", providerRecovery },
    { enabled: () => false })).toMatchObject({ status: 400 });
});

test("the pipeline switch adapter recognizes receipt-free native reconfigure success", async () => {
  const { runtimeSwitchControlAcknowledgement } = await import("@/lib/pipelines/runtimeSwitch");
  const fixture = profiledConversation();
  const { journal, client, commands } = journalClient("pipeline-current");
  try {
    const result = await pickAccount(fixture, client, "pipeline-current", { model: "gpt-5.6-sol", effort: "high", fast: true, accountId: "codex-subscription" });
    expect(runtimeSwitchControlAcknowledgement(result)).toBe("already-current");
    expect(commands).toHaveLength(0);
  } finally { journal.close(); }
});


test("an accepted kill fences held sends even when its termination receipt is still queued", async () => {
  const fixture = structuredConversation();
  const conversation = fixture.registry.conversationForPath(fixture.path)!;
  fixture.registry.commitMigrationIntent({ engine: "codex", targetId: "target", origin: "manual", requestId: "kill-held-switch",
    expectedRevision: fixture.registry.engineRouting("codex").revision });
  const held = fixture.registry.holdDelivery(conversation.id, "pending instruction", "kill-held-message");
  expect(held.state).toBe("held");
  const client = { command: async () => ({ operationId: "kill-held", receipt: { operationId: "kill-held", status: "queued" }, replayed: false }) } as unknown as RuntimeHostClient;
  const result = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId, action: "kill" }, {
    registry: fixture.registry, client, operationId: () => "kill-held", kick: () => {}, enabled: () => true,
  });
  expect(result?.status).toBe(202);
  const { sendReceiptFor } = await import("./sendSettlement");
  expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(held.command.operationId), held.command.operationId))
    .toMatchObject({ state: "failed", resend: "safe" });
  expect(fixture.registry.beginDeliveryAttempt(held.id, conversation.generations.at(-1)!.id)).toBeNull();
});


test("a refused kill leaves pending sends intact and an accepted kill excludes later admissions", async () => {
  for (const accepted of [false, true]) {
    const fixture = structuredConversation();
    const conversation = fixture.registry.conversationForPath(fixture.path)!;
    const before = fixture.registry.holdDelivery(conversation.id, "before kill", `kill-before-${accepted}`);
    let after: typeof before | undefined;
    const client = { command: async () => {
      after = fixture.registry.holdDelivery(conversation.id, "after kill", `kill-after-${accepted}`);
      return { operationId: "kill-cohort", receipt: { operationId: "kill-cohort", status: accepted ? "queued" : "rejected" }, replayed: false };
    } } as unknown as RuntimeHostClient;
    await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId, action: "kill" }, {
      registry: fixture.registry, client, operationId: () => "kill-cohort", kick: () => {}, enabled: () => true,
    });
    const { sendReceiptFor } = await import("./sendSettlement");
    expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(before.command.operationId), before.command.operationId)?.state)
      .toBe(accepted ? "failed" : "in-flight");
    expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(after!.command.operationId), after!.command.operationId)?.state).toBe("in-flight");
  }
});


test.each(["replay", "restart", "lost-reply", "delivering-lost-reply", "restart-before-fence", "dead-projection"] as const)(
  "original-key kill %s fences only its durable admission cohort", async mode => {
    const fixture = structuredConversation();
    const conversation = fixture.registry.conversationForPath(fixture.path)!;
    fixture.registry.commitMigrationIntent({ engine: "codex", targetId: "target", origin: "manual", requestId: `cohort-switch-${mode}`,
      expectedRevision: fixture.registry.engineRouting("codex").revision });
    const before = fixture.registry.holdDelivery(conversation.id, "before the kill", `cohort-before-${mode}`);
    const filename = path.join(sandbox, `kill-cohort-${mode}.sqlite`);
    let journal = new RuntimeJournal(filename, { structuredHosts: true });
    let loseReply = mode === "lost-reply" || mode === "delivering-lost-reply" || mode === "restart-before-fence";
    let later: typeof before | undefined;
    const client = {
      command: async (command: RuntimeOperationCommand) => {
        const result = journal.executeOperation(command);
        if (!later) later = fixture.registry.holdDelivery(conversation.id, "after admission", `cohort-after-${mode}`);
        if (loseReply) {
          loseReply = false;
          if (mode === "restart-before-fence") throw new Error("response interrupted before fencing");
          if (mode === "delivering-lost-reply") journal.transitionOperation(command.operationId!, "delivering");
          throw new RuntimeHostUnavailableError("runtime host request timed out");
        }
        return result;
      },
      operationStatus: async (id: string) => journal.operationResult(id),
      transitionOperation: async () => { throw new Error("held sends have no journal operation"); },
    } as unknown as RuntimeHostClient;
    const request = { path: fixture.path, conversationId: fixture.conversationId, action: "kill", operationId: `cohort-kill-${mode}` } as const;
    const deps = { registry: fixture.registry, client, kick: () => {}, enabled: () => true };
    try {
      expect((await dispatchStructuredControl(request, deps))?.status).toBe(mode === "restart-before-fence" ? 503 : 202);
      expect(journal.operationResult(request.operationId)?.receipt.pendingSendIds).toEqual([before.command.operationId]);
      if (mode !== "replay") { journal.close(); journal = new RuntimeJournal(filename, { structuredHosts: true }); }
      if (mode === "dead-projection") {
        const entry = Object.values(fixture.registry.snapshot().entries)[0]!;
        fixture.registry.upsert({ ...entry, status: "dead", structuredHost: null });
      }
      expect((await dispatchStructuredControl(request, deps))?.status).toBe(202);
      const { sendReceiptFor } = await import("./sendSettlement");
      expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(before.command.operationId), before.command.operationId))
        .toMatchObject({ state: "failed", resend: "safe" });
      expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(later!.command.operationId), later!.command.operationId)?.state)
        .toBe("in-flight");
    } finally { journal.close(); }
  },
);

test.each(["acknowledged", "lost", "fence-refused"] as const)("kill acknowledgement loss keeps its pending cohort fenced through actual redelivery (%s)", async mode => {
  const lost = mode !== "acknowledged";
  const fixture = structuredConversation();
  const conversation = fixture.registry.conversationForPath(fixture.path)!;
  const generation = conversation.generations.at(-1)!;
  const key = { engine: "codex" as const, sessionId: generation.id };
  const originalEntry = fixture.registry.readOnlySnapshot().entries[`codex:${generation.id}`]!;
  const held = fixture.registry.holdDelivery(conversation.id, "instruction admitted before kill", `kill-redelivery-message-${mode}`);
  const filename = path.join(sandbox, `kill-redelivery-${mode}.sqlite`);
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  const client = {
    command: async (command: RuntimeOperationCommand) => {
      const admitted = journal.executeOperation(command);
      if (lost) throw new RuntimeHostUnavailableError("runtime host request timed out");
      return admitted;
    },
    operationStatus: async () => { throw new RuntimeHostUnavailableError("runtime host is unavailable"); },
  } as unknown as RuntimeHostClient;
  const { fencePendingSends, sendIsSettled, sendReceiptFor } = await import("./sendSettlement");
  const port = (): import("./structuredDeliveryQueue").StructuredDeliveryQueuePort => ({
    fencePendingSends: ids => fencePendingSends(ids, { registry: fixture.registry, client: null }),
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    settled: id => sendIsSettled(fixture.registry.deliverySnapshotForOperation(id), id),
    transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
  });
  try {
    const answer = await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId, action: "kill", operationId: `kill-redelivery-${mode}` },
      { registry: fixture.registry, client, enabled: () => true, kick: () => {} });
    expect(answer?.status).toBe(lost ? 503 : 202);
    journal.close(); journal = new RuntimeJournal(filename, { structuredHosts: true });
    const later = fixture.registry.holdDelivery(conversation.id, "instruction admitted after kill", `later-kill-message-${mode}`);
    if (mode === "fence-refused") {
      let terminated = false;
      const refused = new StructuredDeliveryQueue({ ...port(), fencePendingSends: async () => { throw new Error("registry writer unavailable"); } },
        () => null, async () => { terminated = true; return true; });
      try {
        await refused.drain();
        expect(terminated).toBe(false);
        expect(journal.operationResult(`kill-redelivery-${mode}`)?.receipt.status).toBe("queued");
        expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(held.command.operationId), held.command.operationId)?.state).toBe("in-flight");
      } finally { refused.retire(); }
      journal.close(); journal = new RuntimeJournal(filename, { structuredHosts: true });
    }
    const controlQueue = new StructuredDeliveryQueue(port(), () => null, async () => fixture.registry.terminateStructuredHost(key));
    try { await controlQueue.drain(); } finally { controlQueue.retire(); }
    expect(journal.operationResult(`kill-redelivery-${mode}`)?.receipt.status).toBe("delivered");
    expect(fixture.registry.readOnlySnapshot().entries[`codex:${generation.id}`]?.status).toBe("dead");
    expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(later.command.operationId), later.command.operationId)?.state).toBe("in-flight");
    fixture.registry.recordDeliveryOutcome(later.id, "failed", "fixture cleanup", "lost");
    fixture.registry.close();
    fixture.registry = new AgentRegistry(path.join(sandbox, `${generation.id}.registry.json`), undefined, undefined, { sqliteMode: "off" });
    expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(held.command.operationId), held.command.operationId))
      .toMatchObject({ state: "failed", resend: "safe" });
    // A replacement host is published before a settlement sweep. The earlier
    // kill must still fence its original instruction after this replacement.
    fixture.registry.upsert({ ...originalEntry, claimEpoch: originalEntry.claimEpoch + 1, status: "live", pendingAction: null, structuredHost: { ...originalEntry.structuredHost!, writerClaimEpoch: originalEntry.claimEpoch + 1 } });
    journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
      conversationId: conversation.id, sessionKey: key, hostKind: "codex-app-server", host: "hosted", turn: "idle", provenance: "structured",
      artifactPath: generation.path, capabilities: { steer: true, structuredAttention: true },
    } });
    const { drainHeldDeliveries } = await import("@/lib/accounts/migration/coordinator");
    await drainHeldDeliveries(conversation.id, { deliver: async ({ delivery }) => {
      const result = journal.executeOperation({ kind: "send", operationId: delivery.command.operationId, idempotencyKey: delivery.command.operationId,
        conversationId: conversation.id, text: delivery.text, policy: "queue" });
      expect(result.receipt.status).toBe("queued");
      return "delivery-uncertain";
    } }, fixture.registry);
    const { FakeEngineHost, createFakeDeliveryLedger } = await import("./fixtures/fakeEngineHost");
    const ledger = createFakeDeliveryLedger();
    const host = new FakeEngineHost(ledger, { status: "idle", sessionKey: generation.id, endpoint: "fixture:replacement", pid: 1,
      processStartIdentity: "fixture", eventCursor: 0, protocolVersion: "fixture", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null });
    const messageQueue = new StructuredDeliveryQueue(port(), () => host);
    try { await messageQueue.drain(); } finally { messageQueue.retire(); }
    expect(ledger.writes).toEqual([]);
    expect(sendReceiptFor(fixture.registry.deliverySnapshotForOperation(held.command.operationId), held.command.operationId)).toMatchObject({ state: "failed", resend: "safe" });
  } finally { journal.close(); fixture.registry.close(); }
});


for (const mode of ["dispatch", "lost-reply", "recovery"] as const) {
  test.each(["claim-lost", "signal-refused", "terminated"] as const)(
    `idle-only retirement preserves its cohort until termination is confirmed (${mode}, %s)`, async outcome => {
      const fixture = structuredConversation();
      const conversation = fixture.registry.conversationForPath(fixture.path)!;
      const generation = conversation.generations.at(-1)!;
      const held = fixture.registry.holdDelivery(conversation.id, "queued instruction", `idle-cohort-message-${mode}-${outcome}`);
      const entry = fixture.registry.readOnlySnapshot().entries[`codex:${generation.id}`]!;
      fixture.registry.upsert({ ...entry, status: "idle", structuredHost: { ...entry.structuredHost!, activeTurnRef: null } });
      const filename = path.join(sandbox, `idle-cohort-${mode}-${outcome}.sqlite`);
      let journal = new RuntimeJournal(filename, { structuredHosts: true });
      const publish = (turn: "idle" | "running") => journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
        conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: generation.id }, hostKind: "codex-app-server", host: "hosted", turn,
        activeTurnId: turn === "running" ? "new-work" : null, writerClaim: "fixture:1", provenance: "structured", artifactPath: generation.path,
        capabilities: { steer: true, structuredAttention: true },
      } });
      publish("idle");
      const idle = journal.readSession({ conversationId: conversation.id })!;
      const operationId = `idle-cohort-kill-${mode}-${outcome}`;
      const command: RuntimeOperationCommand = { kind: "kill", operationId, idempotencyKey: operationId,
        conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: generation.id },
        pendingSendIds: [held.command.operationId], onlyIfIdle: { revision: idle.revision, writerClaim: idle.writerClaim! } };
      const client = {
        command: async (request: RuntimeOperationCommand) => {
          const result = journal.executeOperation(request);
          expect(result.receipt.status).toBe("queued");
          if (outcome === "claim-lost") publish("running");
          if (mode === "lost-reply") throw new RuntimeHostUnavailableError("runtime host request timed out");
          return result;
        },
        operationStatus: async (id: string) => journal.operationResult(id),
      } as unknown as RuntimeHostClient;
      const { fencePendingSends, sendReceiptFor } = await import("./sendSettlement");
      const receipt = () => sendReceiptFor(fixture.registry.deliverySnapshotForOperation(held.command.operationId), held.command.operationId);
      let terminations = 0;
      let fences = 0;
      const queue = new StructuredDeliveryQueue({
        effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
        status: async id => journal.operationResult(id)?.receipt ?? null,
        fencePendingSends: async ids => {
          expect(terminations).toBe(1);
          fences++;
          await fencePendingSends(ids, { registry: fixture.registry, client: null });
        },
        transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
      }, () => null, async () => {
        expect(receipt()).toMatchObject({ state: "in-flight" });
        terminations++;
        return outcome === "terminated";
      });
      try {
        if (mode === "recovery") {
          journal.executeOperation(command);
          if (outcome === "claim-lost") publish("running");
          journal.close();
          journal = new RuntimeJournal(filename, { structuredHosts: true });
        } else {
          expect((await dispatchStructuredControl({ path: fixture.path, conversationId: fixture.conversationId, action: "kill",
            operationId, onlyIfIdle: command.onlyIfIdle },
            { registry: fixture.registry, client, enabled: () => true, kick: () => {} }))?.status).toBe(202);
        }
        expect(receipt()).toMatchObject({ state: "in-flight" });
        await queue.drain();
        expect(journal.operationResult(operationId)?.receipt).toMatchObject(outcome === "terminated"
          ? { status: "delivered" } : { status: "failed", reason: "idle-retirement-deferred" });
        expect(terminations).toBe(outcome === "claim-lost" ? 0 : 1);
        expect(fences).toBe(outcome === "terminated" ? 1 : 0);
        expect(receipt()).toMatchObject(outcome === "terminated" ? { state: "failed", resend: "safe" } : { state: "in-flight" });
        if (outcome === "claim-lost") expect(journal.readSession({ conversationId: conversation.id }))
          .toMatchObject({ turn: "running", activeTurnId: "new-work" });
      } finally { queue.retire(); journal.close(); fixture.registry.close(); }
    },
  );
}

test("a lost conversation stop reply and a lost projection acknowledgement leave one kill and one project wake", async () => {
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const { TOOL_INPUT_SCHEMAS } = await import("@/lib/mcp/server");
  const { pendingSeatAgenda, reconcileAgentStops, acknowledgeSeatAgenda, agendaVersionFor } = await import("@/lib/monitor/seatAgenda");
  const sessionId = ["00000000", "0000", "4000", "8000", "000000000046"].join("-");
  const fixture = structuredConversation({ sessionId });
  const filename = path.join(sandbox, "stop-notice.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
  journal.append({ scope: { type: "session", id: fixture.conversationId }, kind: "session-status", payload: {
    conversationId: fixture.conversationId, sessionKey: { engine: "codex", sessionId },
    host: "hosted", turn: "running", activeTurnId: "turn-live", writerClaim: "stop-writer", attentionIds: [],
  } });
  let kills = 0;
  let lose = true;
  const client = {
    command: async (command: RuntimeOperationCommand) => journal.executeOperation(command),
    effectBatch: async (kinds, after) => journal.effectBatch(100, kinds, after),
    acknowledgeTerminalProjection: async (ids, authorize, stops) => {
      authorize?.();
      if (lose) throw new Error("reply lost");
      return journal.acknowledgeTerminalProjection(ids, stops);
    },
  } as RuntimeHostClient;
  setConversationHostDependenciesForTests({
    applyConversationAction: request => applyConversationAction(request, {
      registry: () => fixture.registry, structuredEnabled: () => true,
      resumeConversation: async () => { throw new Error("unexpected resume"); },
      dispatchStructuredControl: input => dispatchStructuredControl(input, { registry: fixture.registry, client, enabled: () => true, kick: () => {} }),
    }),
  });
  const args = TOOL_INPUT_SCHEMAS.conversation_action.parse({ conversationId: fixture.conversationId,
    action: "kill", clientRequestId: "stop-gesture", reason: "Stop duplicate work" });
  const binding = viewerMcpBindings(undefined, { post: async (route, body) => {
    const reply = await conversationHostPOST(new NextRequest(new URL(route, "http://localhost"), {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    const result = await reply.json();
    expect(reply.ok, JSON.stringify(result)).toBe(true);
    return result;
  } });
  const drain = async () => {
    const queue = new StructuredDeliveryQueue({
      effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
    }, () => null, async () => { kills++; return true; }, undefined, null, undefined, undefined, undefined, { now: () => 1000 });
    try { await queue.drain(); } finally { queue.retire(); }
  };
  try {
    const admitted = await binding.conversation_action(args);
    expect(journal.effectBatch(100, ["runtime.stop-notice"])).toEqual([]);
    await drain();
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => 1000 });
    const retry = await binding.conversation_action(args);
    expect(retry).toMatchObject({ operationId: admitted.operationId, receipt: { status: "delivered" } });
    await drain();
    expect(kills).toBe(1);
    const project = projectForCwd(sandbox)!;
    const notices = () => pendingSeatAgenda(project, 20).filter(row => row.ref === fixture.conversationId);
    await expect(reconcileAgentStops(client, () => {})).rejects.toThrow("reply lost");
    expect(notices()).toMatchObject([{ id: "kill:" + retry.operationId, target: project, text: args.reason }]);
    expect(pendingSeatAgenda("other-project", 20)).toEqual([]);
    await acknowledgeSeatAgenda(project, notices().map(agendaVersionFor));
    lose = false;
    await reconcileAgentStops(client, () => {});
    expect(notices()).toEqual([]);
    expect(journal.effectBatch(100, ["runtime.stop-notice"])).toEqual([]);
  } finally { setConversationHostDependenciesForTests(null); journal.close(); fixture.registry.close(); }
});

test("the runtime interrupt route ignores a supplied destination and keeps confirmation through compaction", async () => {
  const { handleRuntimeCommand } = await import("./http");
  const fixture = structuredConversation({ sessionId: "interrupt-projection" });
  const conversationId = fixture.conversationId;
  const journal = new RuntimeJournal(path.join(sandbox, "interrupt-projection.sqlite"), { structuredHosts: true, now: () => 1000 });
  const client = { command: async (command: RuntimeOperationCommand) => journal.executeOperation(command) } as unknown as RuntimeHostClient;
  const submit = (reason: string) => handleRuntimeCommand(new NextRequest("http://localhost/api/runtime/interrupt", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ conversationId, idempotencyKey: "interrupt-request", reason,
      stopNotice: { project: "other-project", reason: "untrusted" } }),
  }), "interrupt", { enabled: () => true, structuredEnabled: () => true, registry: () => fixture.registry, client: () => client, kick: () => {} });
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: "interrupt-projection" },
      host: "hosted", turn: "running", activeTurnId: "turn-live", writerClaim: "interrupt-writer", attentionIds: [],
    } });
    expect((await submit(" ")).status).toBe(400);
    const reason = "Wait for import";
    const response = await submit(reason);
    expect(response.status).toBe(202);
    const { operationId } = await response.json();
    journal.transitionOperation(operationId, "interrupted");
    journal.acknowledgeTerminalProjection([operationId]);
    journal.append({ scope: { type: "session", id: conversationId }, kind: "delta", payload: { text: "later" } });
    journal.compact(1);
    expect(journal.effectBatch(100, ["runtime.stop-notice"], 0, conversationId)).toMatchObject([
      { id: "stop-notice:" + operationId, payload: { project: projectForCwd(sandbox), reason, operationId, conversationId, action: "interrupt" } },
    ]);
    expect(journal.acknowledgeTerminalProjection([operationId], true)).toBe(1);
    expect(await (await submit(reason)).json()).toMatchObject({ error: "stop operation was already confirmed and compacted" });
    expect(journal.effectBatch(100, ["runtime.interrupt"])).toEqual([]);
    expect(journal.effectBatch(100, ["runtime.stop-notice"])).toEqual([]);
  } finally { journal.close(); fixture.registry.close(); }
});
