import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { runAsMcpHttpCaller } from "@/lib/mcp/callerContext";
import { viewerMcpBindings, viewerMcpRecoverableTools, type ViewerMcpDomainDependencies } from "@/lib/mcp/bindings";
import { createMcpToolService, McpDispatchVerdictError, McpToolRefusal, MemoryMcpReceiptStore, type McpToolName, type McpToolResult } from "@/lib/mcp/server";
import { seatExecutionRefusal } from "./seatExecution";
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

const refusal = () => seatExecutionRefusal(registry.conversationIds(caller));

test("a replaced seat stays retired through a pending designation until it is designated again", () => {
  const alias = "conversation_reused";
  const file = structuredClone(registry.readOnlySnapshot());
  file.conversationAliases[alias] = caller as `conversation_${string}`;
  fs.writeFileSync(path.join(root, "fixture.json"), JSON.stringify(file));
  open();
  expect(refusal()).toBeNull();
  designate(next, "second");
  beginOrchestratorSeatIntent({ project, clientRequestId: "third", mode: "existing", conversationId: alias, mandate: "fixture", now });
  expect(refusal()).toContain(next);
  // A restarted agent is the same retired seat.
  capability = registry.rotateSpawnCapabilityForReceipt(launch);
  open();
  expect(refusal()).toContain(next);
  completeOrchestratorSeatIntent({ project, clientRequestId: "third", conversationId: alias, path: "fixture.jsonl", now });
  expect(refusal()).toBeNull();
  expect(seatExecutionRefusal([next])).toContain(alias);
  expect(seatExecutionRefusal(["conversation_worker"])).toBeNull();
});

test("a failed provisional activation gives the predecessor its rights back", () => {
  designate(next, "failed", true);
  expect(refusal()).toContain(next);
  expect(abandonStillbornOrchestratorSeat({ project, clientRequestId: "failed", now, error: "fixture" })).toBeTruthy();
  open();
  expect(refusal()).toBeNull();
  expect(seatExecutionRefusal([next])).toContain(caller);
  designate(next, "replacement");
  expect(refusal()).toContain(next);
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
    ["seat_tick_settings", { project, enabled: false }],
    ["deploy_exact_sha", { revision: "a".repeat(40) }],
  ] as const) {
    await expect(Promise.resolve().then(() => runAsMcpHttpCaller({ capability }, () => bindings[tool]({ ...args, clientRequestId: "fresh" })))).rejects.toThrow(next);
  }
});

test("a retired seat keeps its reads and an agent that never held a seat keeps its writes", async () => {
  const activity = async () => ({ conversations: [] });
  const bindings = viewerMcpBindings(undefined, { get: activity, post: async () => ({ ok: true }) } as never, domain());
  designate(next, "second");
  const answer = (tool: "auto_updates" | "agent_activity", args: Record<string, unknown>) => Promise.resolve()
    .then(() => runAsMcpHttpCaller({ capability }, () => bindings[tool]({ ...args, clientRequestId: `read-${tool}` })))
    .then(() => "", error => String(error));
  expect(await answer("auto_updates", {})).not.toContain(next);
  expect(await answer("auto_updates", { enabled: false })).toContain(next);
  expect(await answer("agent_activity", { compact: true })).not.toContain(next);

  const worker = registry.beginSpawn("codex", root, { cwd: root, title: "Worker" }).conversationId;
  const own = viewerMcpBindings(undefined, undefined, domain({
    attentionAuthority: () => ({ kind: "worker", conversationId: worker, role: null }),
    callerAttribution: () => ({ kind: "agent", conversationId: worker }),
  }));
  await expect(Promise.resolve().then(() => own.update_task({ taskId: "absent", progress: 10, clientRequestId: "worker" }))).rejects.not.toThrow(next);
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

/* A repeat under the same clientRequestId, through the real dispatcher. The
   first call belongs to the seat; the repeat comes from the replaced one, in a
   new MCP process over the same receipts. */
type Call = (args?: Record<string, unknown>) => Promise<McpToolResult>;
function repeats(tool: McpToolName, control: Record<string, unknown>, args: Record<string, unknown>, extra: () => Record<string, unknown> = () => ({})) {
  const receipts = new MemoryMcpReceiptStore();
  const start = (): Call => {
    const service = createMcpToolService(viewerMcpBindings(undefined, control as never, domain(extra())), receipts);
    return (more = {}) => runAsMcpHttpCaller({ capability }, () => service.callTool(tool, { ...args, ...more }));
  };
  return start;
}
/** Starts a call whose answer never comes, and waits until it reached `at`. */
async function lose(call: Call, at: Promise<void>) { void call(); await at; }

test.each(["send_uncertain", "lost"])("a file sent before the replacement answers its result to the same key (%s)", async kind => {
  const reached = Promise.withResolvers<void>();
  let posts = 0;
  const start = repeats("telegram_bot_send_document", { get: async () => ({}), post: async () => ({}), dispatch: async () => {
    if (posts) return { chat: "team-reports", messageIds: [71], replayed: true };
    posts++;
    reached.resolve();
    if (kind === "lost") await new Promise(() => {});
    throw new McpDispatchVerdictError("Telegram did not confirm", { status: 502, code: "send_uncertain" });
  } }, { clientRequestId: "document", chat: "team-reports", document: { path: "/sandbox/weekly.md" } });
  if (kind === "lost") await lose(start(), reached.promise);
  else expect(await start()()).toMatchObject({ ok: false, code: "send_uncertain" });
  designate(next, "second");
  const again = start();
  expect(await again()).toMatchObject({ ok: true, messageIds: [71] });
  expect(await again()).toMatchObject({ ok: true, messageIds: [71] });
  expect(await again({ clientRequestId: "fresh" })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", details: { outcome: "not-executed" } });
  expect(posts).toBe(1);
});

test("a repeat the seat's own check refuses says nothing about the earlier call and keeps its claim", async () => {
  const reached = Promise.withResolvers<void>();
  let known = false;
  const start = repeats("request_secret", { get: async () => ({}), post: async () => {
    if (seatExecutionRefusal([caller]) === null) { reached.resolve(); await new Promise(() => {}); }
    if (!known) throw new McpToolRefusal("not allowed", { code: "secret_caller_not_allowed", status: 403, retryable: false });
    return { requestId: "sr_recovered" };
  } }, { clientRequestId: "secret", purpose: "Fixture", destination: { kind: "file", path: "/sandbox/value" } });
  await lose(start(), reached.promise);
  designate(next, "second");
  const again = start();
  for (let pass = 0; pass < 2; pass++) {
    const answer = await again();
    expect(answer).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown" } });
    expect((answer as { error: string }).error).toContain(next);
  }
  known = true;
  expect(await again()).toMatchObject({ ok: true, requestId: "sr_recovered" });
  expect(await again({ clientRequestId: "fresh" })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", details: { outcome: "not-executed" } });
});

test("a claim made after the replacement, and a repeated rotation, are refused like fresh work", async () => {
  let posts = 0;
  const bindings = viewerMcpBindings(undefined, { get: async () => ({}), post: async () => { posts++; return { requestId: "sr_known" }; } }, domain());
  designate(next, "second");
  const call = (tool: "request_secret" | "rotate_orchestrator", claimedAt: number) => Promise.resolve().then(() => runAsMcpHttpCaller({ capability },
    () => bindings[tool]({ clientRequestId: "claim", project, purpose: "Fixture" }, { continuesClaim: { claimedAt } })));
  const replacedAt = Date.parse(now);
  await expect(call("request_secret", replacedAt)).rejects.toThrow(next);
  await expect(call("rotate_orchestrator", replacedAt - 1)).rejects.toThrow(next);
  expect(posts).toBe(0);
  expect(await call("request_secret", replacedAt - 1)).toMatchObject({ requestId: "sr_known" });
});

test.each(["admitted", "unanswered", "not admitted"])("a deployment asked for before the replacement settles from the ledger (%s)", async state => {
  const revision = "b".repeat(40);
  const reached = Promise.withResolvers<void>();
  const paths: string[] = [];
  let ledger: "down" | "up" = "down";
  const start = repeats("deploy_exact_sha", {
    get: async () => ({ capability: "viewer-deployments", version: 1, admissionFence: true }),
    post: async (url: string) => {
      paths.push(url);
      if (url === "/api/runtime/deployments") {
        if (state === "admitted") await recordSeatDeploymentAdmission("deploy", { state: "accepted", deploymentId: "deployment", revision });
        reached.resolve();
        await new Promise(() => {});
      }
      if (ledger === "down") throw new Error("ledger unavailable");
      if (state === "not admitted") throw new McpToolRefusal("Deployment was not admitted", { code: "deploy_not_admitted", outcome: "not-executed", retryable: false });
      return { state: "accepted", deploymentId: "deployment", revision };
    },
  }, { clientRequestId: "deploy", revision }, () => ({
    callerProject: () => project,
    viewerProjects: () => [project],
    ...(seatExecutionRefusal([caller]) ? {} : {
      callerAttribution: () => ({ kind: "manager", conversationId: caller }),
      authorizedSeats: () => [{ conversationId: caller, project }],
    }),
  }));
  await lose(start(), reached.promise);
  designate(next, "second");
  const again = start();
  const accepted = { ok: true, state: "accepted", deploymentId: "deployment", wakeOnSettle: false };
  if (state === "admitted") expect(await again()).toMatchObject(accepted);
  else {
    expect(await again()).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown" } });
    ledger = "up";
    expect(await again()).toMatchObject(state === "unanswered" ? accepted : { ok: false, code: "deploy_not_admitted" });
  }
  if (state !== "not admitted") {
    expect(await again()).toMatchObject(accepted);
    expect(seatDeploymentForRequestKey("deploy")).toMatchObject({ conversationId: caller, deploymentId: "deployment" });
  }
  expect((await again({ clientRequestId: "fresh" })).ok).toBe(false);
  expect((await again({ clientRequestId: "deploy", revision: "c".repeat(40) })).ok).toBe(false);
  expect(paths.filter(url => url === "/api/runtime/deployments")).toHaveLength(1);
});

test("a notice raised before the replacement answers its key, and one never raised stays unknown", async () => {
  const notices: { id: string; operationKey: string; returnPoints: never[]; raisedBy: { conversationId: string } }[] = [];
  let reached = Promise.withResolvers<void>();
  let record = true;
  const start = repeats("request_attention", { get: async () => ({}), post: async () => ({}) }, {
    clientRequestId: "notice", target: { kind: "point", project, x: 0, y: 0 }, reason: "Look here",
  }, () => ({
    callerProject: () => project,
    authorizedSeats: () => seatExecutionRefusal([caller]) ? [] : [{ conversationId: caller, project }],
    noticeCapableViewOpen: () => true,
    adoptRootSession: () => {},
    findAttentionByOperation: (key: string) => notices.find(row => row.operationKey === key) ?? null,
    // The process ends inside the raise, after or before the record is written.
    raiseAttentionRequest: ({ operationKey, raisedBy }: { operationKey: string; raisedBy: { conversationId: string } }) => {
      if (record) notices.push({ id: `notice-${notices.length}`, operationKey, returnPoints: [], raisedBy });
      reached.resolve();
      throw new Error("process ended");
    },
  }));
  // Its receipt is never completed: the store refuses the first process's write.
  const complete = spyOn(MemoryMcpReceiptStore.prototype, "complete").mockImplementation(() => { throw new Error("process ended"); });
  await start()().catch(() => {}); await reached.promise;
  record = false; reached = Promise.withResolvers<void>();
  await start()({ clientRequestId: "unrecorded" }).catch(() => {}); await reached.promise;
  complete.mockRestore();
  designate(next, "second");
  const again = start();
  expect(await again()).toMatchObject({ ok: true, attentionId: "notice-0", recovered: true });
  for (let pass = 0; pass < 2; pass++) expect(await again({ clientRequestId: "unrecorded" })).toMatchObject({ ok: false, code: "outcome_unknown" });
  expect(await again({ clientRequestId: "fresh" })).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", details: { outcome: "not-executed" } });
  expect(notices).toHaveLength(1);
});
