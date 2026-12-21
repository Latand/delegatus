import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/orchestrator/admission/route";
import { spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { installProcessCleanupHook } from "@/lib/agent/processCleanupPolicy";
import { runAsMcpHttpCaller } from "@/lib/mcp/callerContext";
import { viewerMcpBindings, viewerMcpRecoverableTools, type ViewerMcpDomainDependencies } from "@/lib/mcp/bindings";
import { recordSeatDeploymentAdmission, seatDeploymentForRequestKey } from "./seatDeployments";
import { abandonStillbornOrchestratorSeat, beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "./seats";

const now = "2026-12-11T23:11:35.156Z";
const project = "fixture-execution";
const next = "conversation_successor";
const previous = process.env.LLV_STATE_DIR;
let root: string;
let registry: AgentRegistry;
let caller: string;
let capability: string;
let launch: string;

function open() {
  registry = new AgentRegistry(path.join(root, "fixture.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
}

function designate(conversationId: string, clientRequestId: string, provisional = false) {
  const request = { conversationId, project, clientRequestId, now };
  beginOrchestratorSeatIntent({ ...request, mode: provisional ? "spawn" : "existing", mandate: "fixture" });
  expect(completeOrchestratorSeatIntent({ ...request, path: provisional ? null : "fixture.jsonl" }).kind).toBe("activated");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-execution-"));
  process.env.LLV_STATE_DIR = root;
  open();
  const receipt = registry.beginSpawn("codex", root, { cwd: root, title: "Seat" });
  caller = receipt.conversationId;
  launch = receipt.launchId;
  capability = registry.rotateSpawnCapabilityForReceipt(launch);
  designate(caller, "first");
});

afterEach(() => {
  setAgentRegistryForTests(null);
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { force: true, recursive: true });
});

const refusal = () => registry.executionRefusal(caller, spawnCapabilityDigest(capability));

test("an unused launch stays retired through pending designation, alias reuse and reopen", () => {
  const alias = "conversation_reused";
  const file = structuredClone(registry.readOnlySnapshot());
  file.conversationAliases[alias] = caller as `conversation_${string}`;
  fs.writeFileSync(path.join(root, "fixture.json"), JSON.stringify(file));
  open();
  designate(next, "second");
  beginOrchestratorSeatIntent({ project, clientRequestId: "third", mode: "existing", conversationId: alias, mandate: "fixture", now });
  expect(refusal()).toContain(next);
  designate(alias, "third");
  open();
  expect(refusal()).toContain(alias);
  const old = capability;
  capability = registry.rotateSpawnCapabilityForReceipt(launch);
  open();
  expect(refusal()).toBeNull();
  expect(registry.executionRefusal(caller, spawnCapabilityDigest(old))).toBeTruthy();
});

test("rollback restores only the displaced execution", () => {
  designate(next, "failed", true);
  expect(refusal()).toContain(next);
  expect(abandonStillbornOrchestratorSeat({ project, clientRequestId: "failed", now, error: "fixture" })).toBeTruthy();
  open();
  expect(refusal()).toBeNull();
  expect(registry.executionRefusal(next)).toContain(caller);
  designate(next, "replacement");
  expect(refusal()).toContain(next);
});

test("native completion preserves an independent check and cannot start another shell", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => POST(new NextRequest(request)) });
  try {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, LLV_SPAWN_CAPABILITY: capability, LLV_VIEWER_PORT: String(server.port), LLV_STATE_DIR: root };
    const command = installProcessCleanupHook(root, env);
    const invoke = async () => {
      const child = Bun.spawn(["sh", "-c", command], { env, stdin: new Blob([JSON.stringify({ tool_name: "Bash", tool_input: { command: "true" } })]), stderr: "pipe" });
      return { status: await child.exited, message: await new Response(child.stderr).text() };
    };
    expect(await invoke()).toEqual({ status: 0, message: "" });
    const check = Bun.spawn(["cat"], { stdin: "pipe", stdout: "pipe" });
    try { designate(next, "second"); }
    finally { check.stdin.write("finished"); check.stdin.end(); }
    expect(await new Response(check.stdout).text()).toBe("finished");
    expect(await check.exited).toBe(0);
    expect(await invoke()).toMatchObject({ status: 2, message: expect.stringContaining(next) });
  } finally { await server.stop(true); }
});

function domain(extra = {}) {
  return {
    registrySnapshot: () => registry.readOnlySnapshot(),
    attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: null }),
    callerAttribution: () => ({ kind: "agent", conversationId: caller }),
    sendSettlementPorts: () => ({ registry, client: null }),
    ...extra,
  } as unknown as ViewerMcpDomainDependencies;
}

test("retirement refuses fresh direct sends, ordinary edits, merge actions and deployment", async () => {
  const bindings = viewerMcpBindings(undefined, { post: async () => { throw new Error("unexpected post"); } }, domain());
  designate(next, "second");
  for (const [tool, args] of [
    ["send_message", { transcriptPath: "fixture.jsonl", text: "send" }],
    ["send_message", { conversationId: next, text: "send" }],
    ["update_task", { taskId: "task", progress: 10 }],
    ["update_task", { refine: { text: "fixture" } }],
    ["pipeline_action", { action: "retry-merge" }],
    ["pipeline_action", { action: "publish" }],
    ["pipeline_action", { action: "accept-head" }],
    ["deploy_exact_sha", { revision: "a".repeat(40) }],
  ] as const) {
    await expect(Promise.resolve().then(() => runAsMcpHttpCaller({ capability }, () => bindings[tool]({ ...args, clientRequestId: "fresh" })))).rejects.toThrow(next);
  }
});

test.each(["publish", "retry-merge"])("rotation during %s preparation prevents reservation", async action => {
  let writes = 0;
  const bindings = viewerMcpBindings(undefined, undefined, domain({
    readPipelineRecord: () => null,
    patchPipeline: async (_id: string, _args: unknown, _ports: unknown, _actor: unknown, guard: () => void) => {
      guard();
      await Promise.resolve();
      designate(next, "second");
      guard();
      writes++;
    },
  }));
  await expect(runAsMcpHttpCaller({ capability }, () => bindings.pipeline_action({ action, pipelineId: "fixture", clientRequestId: "race" }))).rejects.toThrow(next);
  expect(writes).toBe(0);
});

test("deferred send retains its reservation and lost reply after retirement", async () => {
  const target = registry.ensureConversation("codex", path.join(root, "target.jsonl"), null);
  const text = "fixture message";
  const key = "delivery-fixture";
  const operationId = "fixture-operation";
  const guard = () => { const reason = refusal(); if (reason) throw new Error(reason); };
  registry.holdDelivery(target.id, text, key, "text", [], null, { operationId, kind: "send", policy: "queue" }, { admissionGuard: guard });
  designate(next, "second");
  open();
  const recover = () => viewerMcpRecoverableTools(domain()).send_message!.recover({
    version: 1, toolName: "send_message", clientRequestId: key, caller: { kind: "worker", conversationId: caller, project: null },
    target: { project: null, identity: target.id }, downstreamKey: key, owner: { pid: process.pid, startIdentity: null }, claimedAt: now,
  }, { legacy: false, args: { text } });
  expect(await recover()).toMatchObject({ outcome: "accepted", ids: { operationId } });
  const held = Object.values(registry.readOnlySnapshot().heldDeliveries);
  expect(held).toHaveLength(1);
  registry.beginDeliveryAttempt(held[0]!.id, target.generations.at(-1)!.id);
  registry.recordDeliveryOutcome(held[0]!.id, "delivered", null, "delivered");
  expect(await recover()).toMatchObject({ outcome: "settled", ids: { operationId } });
  expect(() => registry.holdDelivery(target.id, text, "fresh", "text", [], null, { operationId: "fresh", kind: "send", policy: "queue" }, { admissionGuard: guard })).toThrow(next);
  expect(Object.keys(registry.readOnlySnapshot().heldDeliveries)).toHaveLength(1);
});

test.each(["before", "after"])("rotation %s deploy dispatch preserves the admission boundary", async order => {
  const revision = "a".repeat(40);
  const clientRequestId = "deployment-fixture";
  let posts = 0;
  const bindings = viewerMcpBindings(undefined, {
    get: async () => {
      if (order === "before") designate(next, "second");
      return { capability: "viewer-deployments", version: 1, admissionFence: true };
    },
    post: async (_url, _body, _headers, context) => {
      context?.assertCaller?.();
      posts++;
      await recordSeatDeploymentAdmission(clientRequestId, { state: "accepted", deploymentId: "deployment", revision });
      designate(next, "second");
      throw new Error("reply lost");
    },
  }, domain({
    callerAttribution: () => ({ kind: "manager", conversationId: caller }),
    authorizedSeats: () => [{ conversationId: caller, project }],
    callerProject: () => project,
    viewerProjects: () => [project],
  }));
  const call = () => runAsMcpHttpCaller({ capability }, () => bindings.deploy_exact_sha({ revision, clientRequestId }));
  if (order === "before") {
    await expect(call()).rejects.toThrow(next);
    expect(posts).toBe(0);
    expect(seatDeploymentForRequestKey(clientRequestId)).toBeNull();
  } else {
    expect(await call()).toMatchObject({ state: "accepted", deploymentId: "deployment", wakeOnSettle: false });
    expect(seatDeploymentForRequestKey(clientRequestId)?.conversationId).toBe(caller);
    expect(posts).toBe(1);
  }
});
