import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests } from "@/lib/agent/registry";
import * as delivery from "@/lib/delivery";
import { productionDomainDependencies, viewerMcpBindings, type ViewerMcpDomainDependencies } from "@/lib/mcp/bindings";
import { createMcpToolService, MemoryMcpReceiptStore } from "@/lib/mcp/server";
import { withWorkspaceMcpFence } from "@/lib/mcp/workspaceFence";
import { registerPipelineTick } from "@/lib/pipelines/controllerSignal";
import { buildPipeline, findPipelineRecord, savePipelines } from "@/lib/pipelines/store";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import { agentMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import { resetTeamStoreForTests, teamStore, UNREADABLE_SENDER } from "@/lib/team/store";
import { scheduleSpawnNoticeSweep } from "./production";
import { pendingSpawnNotices, recordSpawnNoticeObligation } from "./store";

const at = "2026-10-20T09:00:00.000Z";
const project = "stage-work";
const lane = "notice-lane";
const previous = process.env.LLV_STATE_DIR;
let root: string;
let registry: AgentRegistry;
let parent: `conversation_${string}`;
let restore: () => void;

function stage(id: string, next: string | null): PipelineStage {
  return { id, next, kind: "run", prompt: "Check work", role: { roleId: "builder" },
    effectiveRole: { engine: "codex", roleId: "builder", model: null, effort: null, access: "read-write", promptScaffold: "Check work" } };
}

function startStage(pipeline: Pipeline, index: number, conversationId: string) {
  const { id, effectiveRole } = pipeline.stages[index]!;
  pipeline.state = "running";
  pipeline.cursor = { stageId: id, state: "running", input: null, activatedBy: null };
  pipeline.runs[index]!.attempts.push({ n: 1, state: "running", effectiveRole, conversationId, launchId: null,
    sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: at, completedAt: null, input: null,
    activatedBy: null, output: null, verdict: null, error: null });
  savePipelines([pipeline]);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "notice-authority-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  setSystemTime(new Date(at));
  let sequence = 0;
  const ids = spyOn(crypto, "randomUUID").mockImplementation(() =>
    `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`);
  const unregister = registerPipelineTick(async () => {});
  restore = () => { unregister(); ids.mockRestore(); };
  resetTeamStoreForTests();
  registry = new AgentRegistry(path.join(root, "registry.json"));
  setAgentRegistryForTests(registry);
  parent = registry.ensureForkedConversation("codex", path.join(root, "parent.jsonl"), null, { project }).id;
  teamStore().insertMember({ id: "m_member", name: "Member", role: "member", status: "active",
    color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null });
  startStage(buildPipeline({ id: lane, project, repoDir: root, task: "Check work", now: at,
    stages: [stage("first", "later"), stage("later", null)], srcPath: null, srcConversationId: null }), 0, parent);
});

afterEach(() => {
  restore();
  setSystemTime();
  closeAgentRegistryForTests();
  resetTeamStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function report(conversationId: string) {
  const dependencies: ViewerMcpDomainDependencies = {
    ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker", conversationId, role: "builder" }),
    callerAttribution: () => ({ kind: "agent", conversationId, role: "builder" }),
  };
  const bindings = viewerMcpBindings(undefined, undefined, dependencies);
  const service = withWorkspaceMcpFence(createMcpToolService(bindings, new MemoryMcpReceiptStore()), dependencies);
  return service.callTool("stage_report", { clientRequestId: "finish", verdict: "pass", summary: "Checked" });
}

const send = delivery.deliverConversationMessage;
const host: delivery.DeliveryOverrides = {
  recover: async request => ({ target: null, path: request.path, conversationId: parent, spawned: false }),
  enqueueStructured: async () => ({ ok: true, structured: true, target: parent, outcome: "held", operationId: "held" }),
};

function failLaunch(registered: boolean) {
  const child = registered ? registry.ensureForkedConversation("codex", path.join(root, "helper.jsonl"), null,
    { project, workspace: { memberId: "m_member", workspaceId: null } }).id : undefined;
  const start = registry.beginSpawnRequest({
    engine: "codex", cwd: root, transport: "structured", launcher: { conversationId: parent, notify: true },
    launchProfile: { title: "Check work", project },
    conversationId: child,
  });
  if (start.kind !== "created") throw new Error("Expected a fresh launch");
  registry.failStructuredSpawn(start.receipt.launchId, "No host");
  const id = start.receipt.conversationId;
  expect(Boolean(registry.conversation(id))).toBe(registered);
  expect(pendingSpawnNotices()).toMatchObject([{ outcome: "lost", childConversationId: id }]);
  return id;
}

// Use the scheduled sweep's production ports. Substitute the host and its
// receipt only after the real delivery admission has run.
async function deliverNotice(uncertain = false) {
  const messages: delivery.ConversationMessage[] = [];
  const intercept = spyOn(delivery, "deliverConversationMessage").mockImplementation(async message => {
    const outcome = await send(message, host);
    if (!outcome.ok) return outcome;
    messages.push(message);
    return uncertain ? { ok: false, outcome: "failed", error: "Receipt pending", status: 503 } : { ok: true, target: parent };
  });
  try {
    scheduleSpawnNoticeSweep();
    await (globalThis as { __llvSpawnNoticeRunning?: Promise<void> }).__llvSpawnNoticeRunning;
  } finally { intercept.mockRestore(); }
  expect(messages).toHaveLength(1);
  return messages[0]!;
}

const denied = { ok: false, code: "workspace_forbidden", details: { check: "caller-project" } };

test("a missing helper leaves the launcher and its next stage able to report", async () => {
  const id = failLaunch(false);
  const message = await deliverNotice();
  expect(message.text).toContain(`Agent lost before its first turn: Check work (${id})`);
  const first = await report(parent);
  const pipeline = findPipelineRecord(lane)!;
  Object.assign(pipeline.runs[0]!.attempts[0]!, { state: "passed", completedAt: at });
  const later = registry.ensureForkedConversation("codex", path.join(root, "later.jsonl"), null,
    { project, parentConversationId: parent });
  startStage(pipeline, 1, later.id);
  expect([first, await report(later.id)]).toMatchObject([{ ok: true }, { ok: true }]);
  expect(findPipelineRecord(lane)!.runs.map(run => run.attempts[0]?.report?.summary)).toEqual(["Checked", "Checked"]);
  expect(teamStore().latestConversationMember(parent)).toBeNull();
  expect(teamStore().turnTeammate(parent)).toBeNull();
  expect(message.origin).toEqual({ kind: "agent", role: "spawn-notice" });
});

test("a registered helper still carries its teammate's restrictions", async () => {
  const id = failLaunch(true);
  expect((await deliverNotice()).origin?.conversationId).toBe(id);
  expect(teamStore().latestConversationMember(parent)).toBe("m_member");
  expect(await report(parent)).toMatchObject(denied);
});

test("a retried loss retains the original author and the launcher's existing restriction", async () => {
  teamStore().admitConversationMember(parent, "m_member");
  const child = failLaunch(false);
  const first = await deliverNotice(true);
  recordSpawnNoticeObligation({ childConversationId: child, launcherConversationId: parent,
    turnId: "later", startedAt: at, endedAt: new Date(Date.parse(at) + 1).toISOString(), outcome: "completed" });
  const retry = await deliverNotice();
  expect(retry).toEqual(first);
  expect(teamStore().latestConversationMember(parent)).toBe("m_member");
  expect(teamStore().turnTeammate(parent)).toBe("m_member");
  expect(await report(parent)).toMatchObject(denied);
});

test("a completion from an unregistered child still fails closed", async () => {
  recordSpawnNoticeObligation({ childConversationId: "conversation_missing", launcherConversationId: parent,
    turnId: "finished", startedAt: at, endedAt: at, outcome: "completed" });
  expect((await deliverNotice()).origin?.conversationId).toBe("conversation_missing");
  expect(teamStore().latestConversationMember(parent)).toBe(UNREADABLE_SENDER);
  expect(await report(parent)).toMatchObject(denied);
});

test("a real unreadable sender cannot claim controller authority by copying a loss notice", async () => {
  const child = "conversation_unknown";
  const origin = agentMessageOrigin(registry.conversationDeliverySnapshot({ conversationId: child }), child, "spawn-notice");
  expect(await send({ pid: null, path: path.join(root, "parent.jsonl"), conversationId: parent,
    text: `Agent lost before its first turn: Check work (${child})`, images: [], origin }, host)).toMatchObject({ ok: true });
  expect(teamStore().latestConversationMember(parent)).toBe(UNREADABLE_SENDER);
  expect(await report(parent)).toMatchObject(denied);
  // An unrelated genuine notice cannot prove which send wrote the restriction.
  failLaunch(false);
  await deliverNotice();
  resetTeamStoreForTests();
  expect(teamStore().latestConversationMember(parent)).toBe(UNREADABLE_SENDER);
  expect(await report(parent)).toMatchObject(denied);
});
