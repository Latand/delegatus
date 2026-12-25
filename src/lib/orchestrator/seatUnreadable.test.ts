import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* The seat record that cannot be read: a rollback from a newer release leaves
   one. The task store derives its file at load, so the state root comes first. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-unreadable-"));
const previous = { state: process.env.LLV_STATE_DIR, structured: process.env.LLV_STRUCTURED_HOSTS };
process.env.LLV_STATE_DIR = root;
process.env.LLV_STRUCTURED_HOSTS = "1";

const { NextRequest } = await import("next/server");
const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { runAsMcpHttpCaller } = await import("@/lib/mcp/callerContext");
const { productionDomainDependencies, viewerMcpBindings, viewerMcpRecoverableTools } = await import("@/lib/mcp/bindings");
const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
const { withTaskDue } = await import("@/lib/tasks/taskDue.fixture");
const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");
const { POST } = await import("@/app/api/conversation-host/route");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, readOrchestratorSeatFile } = await import("./seats");
const { seatExecutionRefusal, seatRetirement } = await import("./seatExecution");
const { damageStoredSeatRecord, writeStoredSeatRecord } = await import("./seatStoreFixture");

const now = "2026-12-11T23:11:35.156Z";
const project = `repo-${"0".repeat(32)}`;
let registry: InstanceType<typeof AgentRegistry>;
let run = 0;

interface Caller { conversationId: `conversation_${string}`; capability: string }
function agent(title: string): Caller {
  const receipt = registry.beginSpawn("codex", root, { cwd: root, title });
  return { conversationId: receipt.conversationId, capability: registry.rotateSpawnCapabilityForReceipt(receipt.launchId) };
}

function designate(conversationId: string, clientRequestId: string) {
  const request = { conversationId, project, clientRequestId, now };
  beginOrchestratorSeatIntent({ ...request, mode: "existing", mandate: "fixture" });
  expect(completeOrchestratorSeatIntent({ ...request, path: "fixture.jsonl" }).kind).toBe("activated");
}

let worker: Caller, retired: Caller, seat: Caller;
let standing: ReturnType<typeof readOrchestratorSeatFile>;
const damage = () => {
  damageStoredSeatRecord();
  expect(() => seatRetirement([worker.conversationId])).toThrow();
};
const recover = () => writeStoredSeatRecord(standing);

beforeEach(() => {
  run++;
  registry = new AgentRegistry(path.join(root, `registry-${run}.json`), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  [worker, retired, seat] = [agent("Worker"), agent("Retired"), agent("Seat")];
  designate(retired.conversationId, `first-${run}`);
  designate(seat.conversationId, `second-${run}`);
  standing = readOrchestratorSeatFile();
});

afterAll(() => {
  setAgentRegistryForTests(null);
  setConversationHostDependenciesForTests(null);
  for (const [key, value] of [["LLV_STATE_DIR", previous.state], ["LLV_STRUCTURED_HOSTS", previous.structured]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/** The real dispatcher over fresh receipts, as one caller. */
function mcp(caller: Caller) {
  const posts: string[] = [];
  const control = { get: async () => ({}), post: async (url: string) => {
    posts.push(url);
    return { ok: true, outcome: "queued", operationId: `operation-${posts.length}` };
  } };
  const domain = { ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: caller.conversationId, role: null }),
    callerAttribution: () => ({ kind: "agent" as const, conversationId: caller.conversationId, role: "builder" }),
  };
  const service = createMcpToolService(viewerMcpBindings(undefined, control as never, domain as never), new MemoryMcpReceiptStore(),
    undefined, { recovery: viewerMcpRecoverableTools(domain as never) });
  return { posts, call: (tool: Parameters<typeof service.callTool>[0], args: Record<string, unknown>) =>
    runAsMcpHttpCaller({ capability: caller.capability }, () => service.callTool(tool, args)) };
}

test("an agent that never held a seat writes its tasks while the seat record is unreadable", async () => {
  const { call } = mcp(worker);
  const create = withTaskDue({ clientRequestId: "create", project, text: "Written meanwhile" });
  // The board already holds the project, as any working agent's does.
  expect(await call("create_task", withTaskDue({ clientRequestId: "earlier", project, text: "Written before" }))).toMatchObject({ ok: true });
  damage();
  const created = await call("create_task", create);
  expect(created).toMatchObject({ ok: true, replayed: false });
  const taskId = (created as unknown as { taskId: string }).taskId;
  expect(await call("update_task", { clientRequestId: "progress", taskId, progress: 40 })).toMatchObject({ ok: true, replayed: false });
  mutateTasksFile(state => ({ result: undefined, state: { ...state, tasks: state.tasks.map(task => task.id !== taskId ? task : { ...task,
    origin: { kind: "conversation" as const, key: worker.conversationId, refinement: "pending" as const },
    assignments: [{ path: null, conversationId: worker.conversationId, panePid: null, state: "delivered" as const, error: null, at: now }],
  }) } }));
  expect(await call("update_task", { clientRequestId: "refine", refine: { text: "Named meanwhile" } })).toMatchObject({ ok: true, replayed: false });
  expect(loadTasks().find(task => task.id === taskId)).toMatchObject({ text: "Named meanwhile", progress: { value: 40 } });
  recover();
  expect(await call("create_task", create)).toMatchObject({ ok: true, replayed: true, taskId });
  expect(loadTasks().filter(task => task.project === project)).toHaveLength(2);
});

test("a send and a pipeline action refused over an unreadable seat record run under the same key once it is back", async () => {
  const { call, posts } = mcp(worker);
  const target = registry.ensureConversation("codex", path.join(root, `target-${run}.jsonl`), null);
  const send = { clientRequestId: "send", conversationId: target.id, text: "fixture message" };
  const action = { clientRequestId: "pause", pipelineId: "pipeline_absent", action: "pause" };
  damage();
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await call("send_message", send)).toMatchObject({ ok: false, replayed: false, retryable: true,
      code: "orchestrator_seat_authority_unavailable", details: { outcome: "not-executed", nextAction: "retry-same-key" } });
    expect(await call("pipeline_action", action)).toMatchObject({ ok: false, replayed: false, retryable: true,
      details: { code: "orchestrator_seat_authority_unavailable", nextAction: "retry-same-key" } });
  }
  expect(posts).toEqual([]);
  recover();
  expect(await call("send_message", send)).toMatchObject({ ok: true, replayed: false, operationId: "operation-1" });
  expect(await call("send_message", send)).toMatchObject({ replayed: true });
  expect(posts).toEqual(["/api/conversation-host"]);
  const answered = await call("pipeline_action", action);
  expect(answered).toMatchObject({ ok: false, replayed: false });
  expect(JSON.stringify(answered)).not.toContain("orchestrator_seat");
});

test("a replaced seat is refused before the record is lost and again once it is back", async () => {
  const { call, posts } = mcp(retired);
  const refused = async (round: string) => {
    for (const [tool, args] of [
      ["create_task", withTaskDue({ project, text: "Refused" })],
      ["update_task", { taskId: "task", progress: 10 }],
      ["update_task", { refine: { text: "Refused" } }],
      ["send_message", { conversationId: worker.conversationId, text: "Refused" }],
      ["pipeline_action", { pipelineId: "pipeline_absent", action: "pause" }],
    ] as const) {
      const answer = await call(tool, { ...args, clientRequestId: `${tool}-${Object.keys(args).join("-")}-${round}` });
      expect(answer).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", retryable: false });
      expect((answer as { error: string }).error).toContain(seat.conversationId);
    }
  };
  const before = loadTasks().length;
  await refused("before");
  damage();
  recover();
  await refused("after");
  expect(posts).toEqual([]);
  expect(loadTasks()).toHaveLength(before);
});

test("the send route names the unreadable seat authority to a worker and refuses only a replaced seat", async () => {
  const target = registry.ensureConversation("codex", path.join(root, `target-${run}.jsonl`), null);
  const send = async (caller: Caller, clientMessageId: string) => {
    const response = await POST(new NextRequest("http://127.0.0.1/api/conversation-host", {
      method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", "x-llv-spawn-capability": caller.capability },
      body: JSON.stringify({ conversationId: target.id, text: "fixture message", clientMessageId, policy: "steer-or-queue" }),
    }), { params: Promise.resolve({}) } as never);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  damage();
  const unreadable = await send(worker, "worker-send");
  expect(unreadable).toMatchObject({ status: 503, body: { error: "orchestrator seat authority is unavailable", admission: "refused" } });
  expect(unreadable.body.code).toBeUndefined();
  expect(registry.deliveryAdmissionForKey(target.id, "worker-send").outcome).not.toBe("admitted");

  recover();
  let admitted = 0;
  setConversationHostDependenciesForTests({ enqueueStructuredMessage: async request => {
    request.admissionGuard?.();
    admitted++;
    return { ok: true, structured: true, outcome: "queued", target: target.id, operationId: "operation" } as never;
  } });
  try {
    expect(await send(retired, "retired-send")).toMatchObject({ status: 403, body: { code: "orchestrator_seat_revoked", error: expect.stringContaining(seat.conversationId) } });
    expect(admitted).toBe(0);
    expect(await send(worker, "worker-send")).toMatchObject({ status: 200 });
    expect(admitted).toBe(1);
  } finally { setConversationHostDependenciesForTests(null); }
});

test("only the check that lifts a refusal needs a readable record", () => {
  expect(seatExecutionRefusal([retired.conversationId])).toContain(seat.conversationId);
  damage();
  expect(seatExecutionRefusal([retired.conversationId])).toBeNull();
  expect(() => seatRetirement([retired.conversationId])).toThrow("retry the same request");
  recover();
  expect(seatExecutionRefusal([retired.conversationId])).toContain(seat.conversationId);
});
