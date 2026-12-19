import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/*
 * The external OAuth endpoint with a management grant: the whole Delegatus
 * MCP registry, served through the real bindings, receipts, tool policy and
 * workspace fence, acting as the consenting member. State is a private
 * directory; the Viewer control URL is a closed port, so nothing reaches a
 * running Delegatus.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "external-mcp-manage-"));
const restoreEnv = { ...process.env };
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR"]) {
  const dir = path.join(sandbox, key);
  fs.mkdirSync(dir, { recursive: true });
  process.env[key] = dir;
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "absent.sock");
process.env.LLV_RUNTIME_HOST_CONTROL_SOCKET = path.join(sandbox, "absent-control.sock");
process.env.LLV_TOKEN = crypto.randomBytes(24).toString("base64url");
const HOST = "delegatus.example.com";
const ORIGIN = `https://${HOST}`;
process.env.DELEGATUS_PUBLIC_ORIGIN = ORIGIN;
delete process.env.LLV_PUBLIC_ORIGIN;
delete process.env.LLV_SPAWN_CAPABILITY;

const { NextRequest } = await import("next/server");
const { POST: observerPOST } = await import("@/app/api/observer/mcp/route");
const { viewerMcpBindings, viewerMcpToolPolicy, productionDomainDependencies } = await import("../bindings");
const { createMcpToolService, MemoryMcpReceiptStore, MCP_TOOL_NAMES } = await import("../server");
const { withWorkspaceMcpFence } = await import("../workspaceFence");
const { closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { buildPipeline } = await import("@/lib/pipelines/store");
const { loadTasks } = await import("@/lib/tasks/store");
const { connectThroughOAuth } = await import("@/lib/oauth/oauthFlow.fixture");
const { setOAuthClockForTests } = await import("@/lib/oauth/server");
const { MANAGE_CALLS_PER_MINUTE } = await import("@/lib/oauth/config");
const { proxy } = await import("@/proxy");
const { mintSession } = await import("@/lib/team/sessions");
const { resetTeamStoreForTests, teamStore, teamStoreFile } = await import("@/lib/team/store");
const { createWorkspace } = await import("@/lib/team/workspaces");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
const { setObserverHttpDependenciesForTests } = await import("./http");
const { OBSERVER_TOOL_NAMES } = await import("./tools");
type Member = import("@/lib/team/contract").Member;
type TeamStore = import("@/lib/team/store").TeamStore;
type McpToolService = import("../server").McpToolService;
type ViewerMcpDomainDependencies = import("../bindings").ViewerMcpDomainDependencies;
type Pipeline = import("@/lib/pipelines/types").Pipeline;
type ObserverSources = import("./tools").ObserverSources;

const START = Date.parse("2030-03-01T10:00:00.000Z");
const AT = new Date(START).toISOString();
const DUE = { dueAt: "2031-01-01T09:00:00.000Z", dueTz: "UTC" };
const W_ALPHA = `w_${"a".repeat(32)}`;
const W_BETA = `w_${"b".repeat(32)}`;
const ALPHA = "repo-alpha";
const BETA = "repo-beta";
const EMPTY_REGISTRY = { conversations: {}, conversationAliases: {}, memberships: {}, lineageEdges: {}, receipts: {}, entries: {} };
/* Board tools resolve a named project through its orchestrator seat. */
for (const project of [ALPHA, BETA]) {
  beginOrchestratorSeatIntent({ project, mandate: "Maintain the board", clientRequestId: `seat-${project}`, mode: "existing", conversationId: `conversation_seat_${project.slice(5)}` });
  completeOrchestratorSeatIntent({ project, clientRequestId: `seat-${project}`, conversationId: `conversation_seat_${project.slice(5)}`, path: null });
}

let store: TeamStore;
let now: number;
let owner: Member;
let member: Member;
let pipelines: Pipeline[];
let patched: Array<{ id: string; action: unknown; actor: unknown }>;
const cookies = new Map<string, string>();

afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in restoreEnv)) delete process.env[key];
  Object.assign(process.env, restoreEnv);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function person(id: string, role: Member["role"] = "member"): Member {
  const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
  store.insertMember(row);
  cookies.set(id, mintSession(store, id, "claim", { surface: "desktop", browser: "chrome" }, now).value);
  return row;
}

/* The production tool service, built from the real bindings, policy and fence.
   The caller's authority is the production resolver (no override): only the
   pipeline store is a fixture, so a pipeline action is observed, not run. */
function service(): McpToolService {
  const domain = {
    ...productionDomainDependencies,
    registrySnapshot: () => EMPTY_REGISTRY,
    getPipelines: () => ({ pipelines }),
    listPipelineRecords: () => pipelines,
    readPipelineRecord: (id: string) => pipelines.find((row) => row.id === id),
    pipelineSelectionSource: undefined,
    patchPipeline: async (id: string, request: { action?: unknown }, _ports: unknown, actor: unknown, assertAuthority?: (project?: string) => void) => {
      const pipeline = pipelines.find((row) => row.id === id);
      if (!pipeline) return { error: "pipeline not found", status: 404 };
      assertAuthority?.(pipeline.project);
      patched.push({ id, action: request.action, actor });
      return { pipeline: { ...pipeline, state: "paused" } };
    },
  } as unknown as ViewerMcpDomainDependencies;
  return withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, domain), new MemoryMcpReceiptStore(),
    viewerMcpToolPolicy(domain)), domain);
}

beforeEach(() => {
  resetTeamStoreForTests();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${teamStoreFile()}${suffix}`, { force: true });
  cookies.clear();
  now = START;
  patched = [];
  setOAuthClockForTests(() => now);
  const built = service();
  // No observer tool is called here; the ten reads are observer.test.ts's.
  setObserverHttpDependenciesForTests({ sources: () => ({}) as ObserverSources, service: async () => built });
  store = teamStore();
  owner = person("m_owner", "owner");
  member = person("m_member");
  createWorkspace(store, owner, { id: W_ALPHA, name: "Alpha", projects: [ALPHA] });
  createWorkspace(store, owner, { id: W_BETA, name: "Beta", projects: [BETA] });
  store.putWorkspaceMember(W_ALPHA, member.id, "member", owner.id, AT);
  pipelines = [ALPHA, BETA].map((project) => buildPipeline({ id: `pipe-${project}`, project, task: `${project} lane`, repoDir: path.join(sandbox, project),
    stages: [], srcPath: null, srcConversationId: null, now: AT }));
});

afterEach(() => {
  setObserverHttpDependenciesForTests(null);
  setOAuthClockForTests(null);
  closeAgentRegistryForTests();
  resetTeamStoreForTests();
});

const MANAGE = "delegatus.read delegatus.manage offline_access";
const connect = (actor: Member, scope = MANAGE) => connectThroughOAuth(ORIGIN, cookies.get(actor.id)!, "Claude", scope);

let rpcId = 0;
function rpc(token: string, method: string, params: Record<string, unknown> = {}): Request {
  rpcId += 1;
  return new Request(`${ORIGIN}/api/observer/mcp`, { method: "POST", headers: {
    host: HOST, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18",
    authorization: `Bearer ${token}`,
  }, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }) });
}

async function listed(token: string): Promise<string[]> {
  const response = await observerPOST(rpc(token, "tools/list"));
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((row) => row.name).sort();
}

let key = 0;
async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await observerPOST(rpc(token, "tools/call", { name, arguments: { clientRequestId: `external-${key += 1}`, ...args } }));
  expect(response.status, name).toBe(200);
  const body = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  const text = body.result.content[0]!.text;
  try { return JSON.parse(text) as Record<string, unknown>; }
  catch { return { ok: body.result.isError !== true, text }; }
}

const createTask = (token: string, project: string, text: string) => call(token, "create_task", { project, text, ...DUE });
const mutations = () => store.oauth().auditRows(500).filter((row) => row.event === "mutation");

describe("a management grant", () => {
  test("the consent page says the application will act for the owner everywhere; the token carries the scope", async () => {
    const connection = await connect(owner);
    expect(connection.scope).toBe(MANAGE);
    expect(connection.consentPage).toContain("asks to manage");
    expect(connection.consentPage).toContain("everything you can do, in every project");
    expect(connection.consentPage).toContain("Allow it to act for me");
    const memberPage = (await connect(member)).consentPage;
    expect(memberPage).toContain("only in the projects of your workspaces");
    expect((await connect(member, "delegatus.read offline_access")).consentPage).toContain("It cannot change anything");
  });

  test("tools/list names every Delegatus MCP tool beside the ten observer tools", async () => {
    const { access } = await connect(owner);
    expect(await listed(access)).toEqual([...MCP_TOOL_NAMES, ...OBSERVER_TOOL_NAMES].sort());
  });

  test("the owner creates a task and pauses a pipeline in any project; each mutation is audited without its arguments", async () => {
    const { access } = await connect(owner);
    const created = await createTask(access, BETA, "Owner task through the connector");
    expect(created).toMatchObject({ ok: true });
    const stored = loadTasks().find((row) => row.text.startsWith("Owner task through the connector"));
    expect(stored).toMatchObject({ project: BETA });
    expect(await call(access, "pipeline_action", { pipelineId: `pipe-${BETA}`, action: "pause" })).toMatchObject({ ok: true });
    expect(patched).toEqual([{ id: `pipe-${BETA}`, action: "pause", actor: expect.objectContaining({ kind: "agent", conversationId: null }) }]);
    expect(await call(access, "update_task", { taskId: stored!.id, note: "Checked through the connector" })).toMatchObject({ ok: true });
    const audit = mutations();
    // The fixture pipeline is not in the pipeline store, so its audit names no project.
    expect(audit.map((row) => [row.memberId, row.detail?.tool, row.detail?.project ?? null, row.detail?.outcome]).reverse()).toEqual([
      [owner.id, "create_task", BETA, "ok"],
      [owner.id, "pipeline_action", null, "ok"],
      [owner.id, "update_task", BETA, "ok"],
    ]);
    const recorded = JSON.stringify(store.oauth().auditRows(500));
    expect(recorded.includes("Owner task through the connector")).toBe(false);
    expect(recorded.includes("external-")).toBe(false);
    expect(recorded.includes("Checked through the connector")).toBe(false);
    expect(recorded.includes(access)).toBe(false);
  });

  test("a retry under the same clientRequestId answers the first call's receipt", async () => {
    const { access } = await connect(owner);
    const args = { project: ALPHA, text: "Replayed connector task", ...DUE, clientRequestId: "external-replay" };
    expect(await call(access, "create_task", args)).toMatchObject({ ok: true, replayed: false });
    expect(await call(access, "create_task", args)).toMatchObject({ ok: true, replayed: true });
    expect(loadTasks().filter((row) => row.text.startsWith("Replayed connector task"))).toHaveLength(1);
  });

  test("a member acts in their workspace's projects and is refused in another's", async () => {
    const { access } = await connect(member);
    expect(await createTask(access, ALPHA, "Member task in Alpha")).toMatchObject({ ok: true });
    expect(await createTask(access, BETA, "Member task in Beta")).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(loadTasks().some((row) => row.text.startsWith("Member task in Beta"))).toBe(false);
    expect(await call(access, "pipeline_action", { pipelineId: `pipe-${BETA}`, action: "pause" })).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(await call(access, "pipeline_action", { pipelineId: `pipe-${ALPHA}`, action: "pause" })).toMatchObject({ ok: true });
    expect(patched.map((row) => row.id)).toEqual([`pipe-${ALPHA}`]);
    const listing = await call(access, "list_tasks", { project: ALPHA, full: true });
    expect(listing).toMatchObject({ ok: true });
    expect(JSON.stringify(listing)).not.toContain(BETA);
    expect(await call(access, "list_tasks", { project: BETA })).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(await call(access, "list_tasks")).toMatchObject({ ok: false, code: "workspace_forbidden", details: { check: "project-required" } });
    expect(await call(access, "spawn_agent", { cwd: path.join(sandbox, ALPHA), prompt: "hello", engine: "claude" }))
      .toMatchObject({ ok: false, code: "workspace_forbidden", details: { check: "member-launch" } });
    expect(mutations().find((row) => row.detail?.project === BETA)).toMatchObject({ memberId: member.id, detail: { tool: "create_task", outcome: "refused", code: "workspace_forbidden" } });
  });

  test("a member removed from the workspace is refused on the next call", async () => {
    const { access } = await connect(member);
    expect(await createTask(access, ALPHA, "Before removal")).toMatchObject({ ok: true });
    store.removeWorkspaceMember(W_ALPHA, member.id);
    expect(await createTask(access, ALPHA, "After removal")).toMatchObject({ ok: false, code: "workspace_forbidden" });
  });

  test("seat and stage tools answer their own refusal to a person", async () => {
    const { access } = await connect(owner);
    expect(await call(access, "stage_report", { verdict: "pass", findings: [], summary: "done" })).toMatchObject({ ok: false });
    expect(await call(access, "recorded_check", { action: "read", receiptId: "e".repeat(64) })).toMatchObject({ ok: false });
    expect(await call(access, "issue_report", { action: "show" })).toMatchObject({ ok: false });
    expect(patched).toEqual([]);
  });

  test("a grant revoked after the request was admitted stops its tool call", async () => {
    const { access } = await connect(owner);
    expect(await createTask(access, ALPHA, "Before disconnect")).toMatchObject({ ok: true });
    /* The bearer was verified when the request arrived; the disconnect lands
       before its tool runs, so only the per-call re-read can catch it. */
    const built = service();
    setObserverHttpDependenciesForTests({ sources: () => ({}) as ObserverSources, service: async () => {
      for (const grant of store.oauth().grantsFor(null, now)) store.oauth().revokeGrant(grant.id, now, "member_revoked");
      return built;
    } });
    expect(await createTask(access, ALPHA, "After disconnect")).toMatchObject({ ok: false, code: "oauth_grant_inactive" });
    expect(loadTasks().some((row) => row.text.startsWith("After disconnect"))).toBe(false);
    expect(mutations()[0]).toMatchObject({ memberId: owner.id, detail: { tool: "create_task", outcome: "refused", code: "oauth_grant_inactive" } });
    expect((await observerPOST(rpc(access, "tools/list"))).status).toBe(401);
  });

  test("a member revoked after consenting gets 401", async () => {
    const { access } = await connect(member);
    expect((await observerPOST(rpc(access, "tools/list"))).status).toBe(200);
    store.updateMember({ ...member, status: "revoked", revokedAt: AT });
    const response = await observerPOST(rpc(access, "tools/call", { name: "create_task", arguments: { project: ALPHA, text: "after revocation", ...DUE } }));
    expect(response.status).toBe(401);
    expect(loadTasks().some((row) => row.text.startsWith("after revocation"))).toBe(false);
  });

  test(`${MANAGE_CALLS_PER_MINUTE} calls a minute per token, then 429`, async () => {
    const { access } = await connect(owner);
    const burst = new Request(`${ORIGIN}/api/observer/mcp`, { method: "POST", headers: {
      host: HOST, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-03-26", authorization: `Bearer ${access}`,
    }, body: JSON.stringify(Array.from({ length: MANAGE_CALLS_PER_MINUTE }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" }))) });
    // Counted before the transport reads the batch, whatever it answers.
    expect((await observerPOST(burst)).status).not.toBe(429);
    const limited = await observerPOST(rpc(access, "tools/list"));
    expect(limited.status).toBe(429);
    expect((await limited.json() as { error: { message: string } }).error.message).toContain(`${MANAGE_CALLS_PER_MINUTE} calls a minute`);
    now += 60_001;
    expect((await observerPOST(rpc(access, "tools/list"))).status).toBe(200);
  });
});

describe("a read grant", () => {
  test("lists only the ten observer tools and is refused on any Delegatus tool with insufficient_scope", async () => {
    const { access, scope } = await connect(owner, "delegatus.read offline_access");
    expect(scope).toBe("delegatus.read offline_access");
    expect(await listed(access)).toEqual([...OBSERVER_TOOL_NAMES].sort());
    const refused = await observerPOST(rpc(access, "tools/call", { name: "create_task", arguments: { project: ALPHA, text: "read grant task", ...DUE } }));
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(refused.headers.get("www-authenticate")).toContain('scope="delegatus.read delegatus.manage"');
    expect(loadTasks().some((row) => row.text.startsWith("read grant task"))).toBe(false);
    const reads = await observerPOST(rpc(access, "tools/call", { name: "list_tasks", arguments: {} }));
    expect(reads.status).toBe(403);
  });
});

describe("the perimeter", () => {
  test("a management token opens no other route: the Delegatus MCP, board and runtime APIs refuse it", async () => {
    const { access } = await connect(owner);
    for (const route of ["/api/mcp", "/api/tasks", "/api/board", "/api/pipelines", "/api/team/sessions", "/api/runtime/deployments", "/api/legatus"]) {
      for (const method of ["GET", "POST"]) {
        const response = proxy(new NextRequest(`${ORIGIN}${route}`, { method, headers: { host: HOST, authorization: `Bearer ${access}`, origin: ORIGIN } }));
        expect(response.headers.get("x-middleware-next"), `${method} ${route}`).not.toBe("1");
      }
    }
  });

  test("on another Host the endpoint answers 404 even with a valid management token", async () => {
    const { access } = await connect(owner);
    const response = await observerPOST(new Request("http://127.0.0.1:8898/api/observer/mcp", { method: "POST", headers: {
      host: "127.0.0.1:8898", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${access}`,
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
    expect(response.status).toBe(404);
  });
});
