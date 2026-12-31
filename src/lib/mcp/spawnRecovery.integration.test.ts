import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NextRequest } from "next/server";

import { isAgentInitiatedSpawn, spawnLineageSelectorForCaller } from "@/app/api/spawn/admission";
import { POST as spawnAdmissionPost } from "@/app/api/spawn/validate/route";
import { executeSpawnAdmissionValidation } from "@/lib/agent/spawnAdmissionValidation";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { defaultRegistrySqliteFilename } from "@/lib/agent/registryBackendIdentity";
import { AgentRegistry } from "@/lib/agent/registry";
import { readSpawnAdmissionFence } from "@/lib/agent/spawnAdmission";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { executeSpawnRequest, fenceSpawnAdmissionRejection, type SpawnCommandDependencies } from "@/lib/agent/spawnCommand";
import { AccountAdmissionChangedError } from "@/lib/accounts/accountMutation";
import { resolveSpawnLineage } from "@/lib/agent/spawnParent";
import { classifySpawnResponse } from "@/components/draftSpawn";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { executeOrchestratorSeatRequest } from "@/lib/orchestrator/seatCommand";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { projectForCwd } from "@/lib/scanner/describe";
import type { BoardTask } from "@/lib/tasks/types";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import { directoryProjectId } from "@/lib/projects/identity";
import { canonicalProject } from "@/lib/projects/aliases";
import { projectSuccessionFor, recordProjectSuccessions } from "@/lib/projects/succession";

import {
  productionDomainDependencies,
  productionViewerControlDependencies,
  viewerMcpBindings,
  viewerMcpRecoverableTools,
  type ViewerControlDependencies,
  type ViewerMcpDomainDependencies,
} from "./bindings";
import { CONTROL_REQUEST_HEADER, controlRequestId } from "./controlRequest";
import {
  createMcpToolService,
  McpDispatchVerdictError,
  McpDispatchUncertainError,
  MemoryMcpReceiptStore,
  SqliteMcpReceiptStore,
  type McpRecoveryReceiptStore,
  type McpRequestBinding,
  type McpToolCallContext,
} from "./server";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-spawn-recovery-integration-"));
const previousStateDir = process.env.LLV_STATE_DIR;
const previousHome = process.env.HOME;
const previousConfigHome = process.env.XDG_CONFIG_HOME;
const previousTransport = process.env.LLV_SPAWN_TRANSPORT;
const previousStructuredHosts = process.env.LLV_STRUCTURED_HOSTS;
const previousRuntimeEvents = process.env.LLV_RUNTIME_EVENTS;
const previousRuntimeSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
const previousRuntimeUi = process.env.NEXT_PUBLIC_RUNTIME_UI;
const previousCodexBinary = process.env.LLV_CODEX_BINARY;
const codexBinary = path.join(sandbox, "codex-list");
fs.writeFileSync(codexBinary, "#!/bin/sh\nprintf '[]'\n", { mode: 0o700 });
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
process.env.HOME = path.join(sandbox, "home");
process.env.XDG_CONFIG_HOME = path.join(sandbox, "config");
process.env.LLV_SPAWN_TRANSPORT = "structured";
process.env.LLV_STRUCTURED_HOSTS = "1";
process.env.LLV_RUNTIME_EVENTS = "1";
process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "runtime.sock");
process.env.NEXT_PUBLIC_RUNTIME_UI = "1";
process.env.LLV_CODEX_BINARY = codexBinary;

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousConfigHome;
  if (previousTransport === undefined) delete process.env.LLV_SPAWN_TRANSPORT;
  else process.env.LLV_SPAWN_TRANSPORT = previousTransport;
  if (previousStructuredHosts === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
  else process.env.LLV_STRUCTURED_HOSTS = previousStructuredHosts;
  if (previousRuntimeEvents === undefined) delete process.env.LLV_RUNTIME_EVENTS;
  else process.env.LLV_RUNTIME_EVENTS = previousRuntimeEvents;
  if (previousRuntimeSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
  else process.env.LLV_RUNTIME_HOST_SOCKET = previousRuntimeSocket;
  if (previousRuntimeUi === undefined) delete process.env.NEXT_PUBLIC_RUNTIME_UI;
  else process.env.NEXT_PUBLIC_RUNTIME_UI = previousRuntimeUi;
  if (previousCodexBinary === undefined) delete process.env.LLV_CODEX_BINARY;
  else process.env.LLV_CODEX_BINARY = previousCodexBinary;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function routeRequest(pathname: string, body: Record<string, unknown>, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://127.0.0.1:8898${pathname}`, {
    method: "POST",
    headers: {
      origin: "http://127.0.0.1:8898",
      host: "127.0.0.1:8898",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function spawnDependencies(registry: AgentRegistry, cwd: string): SpawnCommandDependencies {
  const account = {
    engine: "codex" as const,
    accountId: "codex-test",
    kind: "managed" as const,
    home: path.join(cwd, "account"),
    transcriptRoot: path.join(cwd, "projects"),
    env: { NODE_ENV: "test" as const },
  };
  return {
    registry: () => registry,
    resolveHealthySpawnAccount: async () => account,
    resolveSpawnAccount: () => account,
    assertStructuredRuntime: () => {},
    runtimeHostClient: () => ({} as RuntimeHostClient),
    defer: () => {},
    storeImages: () => [],
    spawnStructuredConversation: async () => {
      throw new Error("the fenced spawn must not reach structured launch");
    },
  };
}

function domainDependencies(registry: AgentRegistry, validate = true): ViewerMcpDomainDependencies {
  return {
    spawnAdmissionRegistry: () => registry,
    registrySnapshot: () => registry.readOnlySnapshot(),
    readSpawnAdmissionFence,
    attentionAuthority: () => ({ kind: "root", conversationId: "conversation_operator", role: null }),
    ...(validate ? {
      validateSpawnAdmission: async (body: Record<string, unknown>, _context?: McpToolCallContext) => {
        const response = await executeSpawnAdmissionValidation(
          routeRequest("/api/spawn/validate", body),
          { registry: () => registry },
        );
        return await response.json() as Record<string, unknown>;
      },
    } : {}),
  } as unknown as ViewerMcpDomainDependencies;
}

function routeControl(dependencies: SpawnCommandDependencies, dispatches: { count: number }): ViewerControlDependencies {
  return {
    post: async () => { throw new Error("unexpected non-dispatch control call"); },
    dispatch: async (pathname, body, headers, context) => {
      if (pathname !== "/api/spawn") throw new Error(`unexpected control path: ${pathname}`);
      dispatches.count += 1;
      if (context?.dispatch) context.dispatch.attempted = true;
      const response = await executeSpawnRequest(routeRequest(pathname, body, { ...headers, [CONTROL_REQUEST_HEADER]: controlRequestId(context?.binding, pathname) }), dependencies);
      const payload = await response.json() as Record<string, unknown>;
      if (!response.ok) {
        throw new McpDispatchVerdictError(String(payload.error ?? "spawn refused"), {
          status: response.status,
          ...(typeof payload.code === "string" ? { code: payload.code } : {}),
        });
      }
      return payload;
    },
  };
}

function service(
  registry: AgentRegistry,
  store: McpRecoveryReceiptStore,
  control: ViewerControlDependencies,
  domain: ViewerMcpDomainDependencies,
) {
  return createMcpToolService(
    viewerMcpBindings(undefined, control, domain),
    store,
    undefined,
    { recovery: viewerMcpRecoverableTools(domain) },
  );
}

function spawnArgs(clientRequestId: string, cwd: string): Record<string, unknown> {
  return {
    clientRequestId,
    role: "deployer",
    roleParams: { sha: "a".repeat(40), pr: "26" },
    cwd,
    ["prompt"]: "launch the dev deployer",
    title: "Rejected deployer integration",
  };
}

test.each(["off", "dual-write", "read", "sqlite"] as const)("a missing launch fence refuses before claim or dispatch (%s)", async sqliteMode => {
  const cwd = path.join(sandbox, "unprepared-" + sqliteMode);
  fs.mkdirSync(cwd, { recursive: true });
  const filename = path.join(cwd, "registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode });
  try {
    if (sqliteMode === "sqlite") {
      const db = new Database(defaultRegistrySqliteFilename(filename));
      try { db.exec("DROP TRIGGER registry_spawn_admission"); } finally { db.close(); }
    }
    const dispatches = { count: 0 };
    const store = new MemoryMcpReceiptStore();
    const live = service(registry, store, routeControl(spawnDependencies(registry, cwd), dispatches), domainDependencies(registry));
    const args = { clientRequestId: "unprepared-launch", engine: "codex", cwd, prompt: "Check admission" };
    expect(await live.callTool("spawn_agent", args)).toMatchObject({
      ok: false, code: "spawn_admission_unavailable", details: { nextAction: "retry-same-key" },
    });
    expect(store.lookup("spawn_agent:unprepared-launch")).toBeNull();
    expect(dispatches.count).toBe(0);
  } finally { registry.close(); }
});

test("losing the admission trigger after claim prevents the first POST", async () => {
  const cwd = path.join(sandbox, "lost-trigger");
  fs.mkdirSync(cwd, { recursive: true });
  const filename = path.join(cwd, "registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const store = new MemoryMcpReceiptStore();
    const claim = store.claim.bind(store);
    store.claim = (...args) => {
      const result = claim(...args);
      const db = new Database(defaultRegistrySqliteFilename(filename));
      try { db.exec("DROP TRIGGER registry_spawn_admission"); } finally { db.close(); }
      return result;
    };
    const dispatches = { count: 0 };
    const live = service(registry, store, routeControl(spawnDependencies(registry, cwd), dispatches), domainDependencies(registry));
    const args = { clientRequestId: "lost-trigger", engine: "codex", cwd, prompt: "Check admission" };
    expect(await live.callTool("spawn_agent", args)).toMatchObject({ ok: false, details: { nextAction: "retry-same-key" } });
    expect(store.lookup("spawn_agent:lost-trigger")).toBeNull();
    expect(dispatches.count).toBe(0);
  } finally { registry.close(); }
});

test("the registry fences a late reservation and retains the winning launch after receipt removal", async () => {
  const cwd = path.join(sandbox, "expiry");
  fs.mkdirSync(cwd, { recursive: true });
  const filename = path.join(cwd, "registry.json");
  const open = () => new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  let registry = open();
  const attempt = (label: string) => "mcp_spawn_" + crypto.createHash("sha256").update(label).digest("hex");
  const request = (label: string) => ({ engine: "codex" as const, cwd, clientAttemptId: attempt(label),
    launchProfile: { title: "Test admission" }, mcpDispatchId: "dispatch-" + label, requestDigest: "a".repeat(64) });
  const identity = registry.spawnAdmissionIdentity()!;
  const close = (label: string, assert = () => {}, expected = identity) =>
    registry.closeSpawnAdmission(attempt(label), "dispatch-" + label, expected, Date.now() + 4000, assert);
  try {
    expect(identity).toBeString();
    await expect(close("positive", () => { throw new Error("caller changed"); })).rejects.toThrow("caller changed");
    await expect(close("positive", undefined, "different")).rejects.toThrow("continuity");
    const result = await registry.beginSpawnRequestAsync(request("positive"));
    if (result.kind !== "created") throw new Error("reservation failed");
    const { launchId, conversationId } = result.receipt;
    expect(await close("positive")).toMatchObject({ receipt: { launchId, conversationId } });
    expect(await close("negative")).toMatchObject({ decision: { launch: null, conversation: null } });
    registry.close();
    const db = new Database(defaultRegistrySqliteFilename(filename));
    try {
      db.query("DELETE FROM registry_rows WHERE collection='receipts' AND row_key=?").run(launchId);
    } finally { db.close(); }
    registry = open();
    expect(registry.spawnReceiptForClientAttempt(attempt("positive"))).toBeNull();
    expect(await close("positive")).toMatchObject({ decision: { launch: launchId, conversation: conversationId } });
    for (const label of ["positive", "negative"]) {
      await expect(registry.beginSpawnRequestAsync(request(label))).rejects.toThrow("spawn admission already closed");
      expect(registry.spawnReceiptForClientAttempt(attempt(label))).toBeNull();
      await expect(registry.closeSpawnAdmission(attempt(label), "foreign", identity, Date.now() + 4000, () => {}))
        .rejects.toThrow("identity changed");
    }
    expect((await registry.beginSpawnRequestAsync(request("retry"))).kind).toBe("created");
  } finally { registry.close(); }
});

test("an authenticated dispatch past the admission deadline cannot reserve before recovery reads it", async () => {
  const cwd = path.join(sandbox, "late-dispatch");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const body = { engine: "codex", cwd, prompt: "Check expiry", title: "Check expiry", clientAttemptId: "mcp_spawn_" + "b".repeat(64) };
    const headers = { ...internalServiceHeaders("mcp"), [CONTROL_REQUEST_HEADER]: `1735689600000-${"b".repeat(64)}` };
    const response = await executeSpawnRequest(routeRequest("/api/spawn", body, headers), spawnDependencies(registry, cwd));
    expect(response.status).toBe(409);
    expect(registry.spawnReceiptForClientAttempt(body.clientAttemptId)).toBeNull();
  } finally { registry.close(); }
});

test("a prompt-only MCP launch skips leading Markdown and reserves one named, described task", async () => {
  saveTasks([]);
  const cwd = path.join(sandbox, "formatted-prompt");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const dispatches = { count: 0 };
  const live = service(registry, new MemoryMcpReceiptStore(), routeControl(spawnDependencies(registry, cwd), dispatches), domainDependencies(registry));
  const args = { clientRequestId: "formatted-prompt-mcp", engine: "codex", cwd,
    ["prompt"]: "---\nInspect export retry ownership.\nReport the unsafe transitions." };
  const answer = await live.callTool("spawn_agent", args);
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(answer.error);
  expect(loadTasks()).toHaveLength(1);
  expect(loadTasks()[0]!.text).toBe("codex · Inspect export retry ownership.\nInspect export retry ownership.");
  expect(loadTasks()[0]!.origin?.refinement).toBe("titled");
  expect(loadTasks()[0]!.assignments).toHaveLength(1);
  expect(await live.callTool("spawn_agent", args)).toMatchObject({ ok: true, replayed: true, launchId: answer.launchId });
  expect(dispatches.count).toBe(1);
  expect(loadTasks()).toHaveLength(1);
  expect(loadTasks()[0]!.assignments).toHaveLength(1);
  registry.close();
});

test("a foreign task refuses before the MCP claim and dispatch, and a corrected task can reuse the request id", async () => {
  const cwd = path.join(sandbox, "task-project-target");
  fs.mkdirSync(cwd, { recursive: true });
  const project = projectForCwd(cwd)!;
  const foreignProject = "dir-" + "f".repeat(32);
  const tasks = [
    { id: "foreign-task", project: foreignProject, assignments: [] },
    { id: "target-task", project, assignments: [] },
  ] as unknown as BoardTask[];
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const store = new MemoryMcpReceiptStore();
  let dispatches = 0;
  const control: ViewerControlDependencies = {
    post: async () => {
      dispatches += 1;
      return { launchId: "launch_target_task", conversationId: "conversation_target_task", state: "starting", initialMessage: "pending" };
    },
  };
  const domain = { ...domainDependencies(registry), loadTasks: () => tasks };
  const live = service(registry, store, control, domain);
  const args = { clientRequestId: "task-project-retry", cwd, title: "Build target task", prompt: "Build target task", taskId: "foreign-task" };
  const refused = await live.callTool("spawn_agent", args);
  expect(refused).toMatchObject({ ok: false, code: "invalid_request", replayed: false });
  expect(refused.error).toContain(foreignProject);
  expect(refused.error).toContain(project);
  expect(refused.error).toContain("target project's board");
  expect(refused.error).toContain("omit taskId");
  expect(await store.lookup(`spawn_agent:${args.clientRequestId}`)).toBeNull();
  expect(dispatches).toBe(0);
  expect(registry.readOnlySnapshot().receipts).toEqual({});
  expect(readSpawnAdmissionFence("mcp_spawn_" + crypto.createHash("sha256").update(args.clientRequestId).digest("hex"))).toBeNull();
  expect(tasks.map(task => task.assignments)).toEqual([[], []]);

  expect(await live.callTool("spawn_agent", { ...args, taskId: "target-task" })).toMatchObject({ ok: true, replayed: false });
  expect(dispatches).toBe(1);
});

test("HTTP spawn and validation refuse a foreign task without a receipt or fence", async () => {
  const cwd = path.join(sandbox, "http-task-project-target");
  fs.mkdirSync(cwd, { recursive: true });
  const project = "dir-" + "e".repeat(32);
  const now = new Date().toISOString();
  saveTasks([...loadTasks(), { id: "http-foreign-task", project, text: "Foreign task", status: "inbox", placement: "unplaced", assignments: [], createdAt: now, updatedAt: now }]);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const body = { cwd, taskId: "http-foreign-task", engine: "codex", title: "Build target project", prompt: "Build target project", clientAttemptId: "http_task_project_retry" };
  const validation = await executeSpawnAdmissionValidation(routeRequest("/api/spawn/validate", body), { registry: () => registry });
  expect(await validation.json()).toMatchObject({ admissible: false, fenced: false, status: 400 });
  const response = await executeSpawnRequest(routeRequest("/api/spawn", body), spawnDependencies(registry, cwd));
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain(project);
  expect(registry.readOnlySnapshot().receipts).toEqual({});
  expect(readSpawnAdmissionFence(body.clientAttemptId)).toBeNull();
  expect(loadTasks().find(task => task.id === body.taskId)?.assignments).toEqual([]);

  saveTasks([...loadTasks(), { id: "http-target-task", project: projectForCwd(cwd)!, text: "Target task", status: "inbox", placement: "unplaced", assignments: [], createdAt: now, updatedAt: now }]);
  const corrected = { ...body, taskId: "http-target-task" };
  expect(await (await executeSpawnAdmissionValidation(routeRequest("/api/spawn/validate", corrected), { registry: () => registry })).json()).toMatchObject({ admissible: true, fenced: false });
  const admitted = await executeSpawnRequest(routeRequest("/api/spawn", corrected), spawnDependencies(registry, cwd));
  expect(admitted.status).toBe(202);
  expect(registry.spawnReceiptForClientAttempt(body.clientAttemptId)?.conversationId).toBeTruthy();
  expect(loadTasks().find(task => task.id === corrected.taskId)?.assignments).toHaveLength(1);
});

test("spawn admits a task under the folder's old directory key after repository succession, and omitting taskId reads no tasks", async () => {
  const cwd = path.join(sandbox, "task-project-succession");
  fs.mkdirSync(cwd, { recursive: true });
  const oldProject = directoryProjectId(cwd);
  expect(Bun.spawnSync(["git", "init", "--quiet", cwd]).exitCode).toBe(0);
  recordProjectSuccessions([projectSuccessionFor(oldProject, cwd)]);
  const project = projectForCwd(cwd)!;
  expect(project).toStartWith("repo-");
  expect(canonicalProject(oldProject)).toBe(project);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const store = new MemoryMcpReceiptStore();
  let taskReads = 0;
  let dispatches = 0;
  const domain = { ...domainDependencies(registry), loadTasks: () => {
    taskReads += 1;
    return [{ id: "old-folder-task", project: oldProject, assignments: [] }] as unknown as BoardTask[];
  } };
  const live = service(registry, store, { post: async () => {
    dispatches += 1;
    return { launchId: `launch_${dispatches}`, conversationId: `conversation_${dispatches}`, state: "starting", initialMessage: "pending" };
  } }, domain);
  const args = { clientRequestId: "old-folder-task-request", cwd, title: "Build folder task", prompt: "Build folder task", taskId: "old-folder-task" };
  expect(await live.callTool("spawn_agent", args)).toMatchObject({ ok: true, replayed: false });
  expect(taskReads).toBe(1);
  expect(await live.callTool("spawn_agent", { ...args, clientRequestId: "no-task-project-request", taskId: undefined })).toMatchObject({ ok: true, replayed: false });
  expect(taskReads).toBe(1);
  expect(dispatches).toBe(2);
});

test("task validation resolves a home-relative cwd the same way as spawn admission", async () => {
  const cwd = os.homedir();
  fs.mkdirSync(cwd, { recursive: true });
  const now = new Date().toISOString();
  saveTasks([...loadTasks(), { id: "home-task", project: projectForCwd(cwd)!, text: "Home task", status: "inbox", placement: "unplaced", assignments: [], createdAt: now, updatedAt: now }]);
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const response = await executeSpawnAdmissionValidation(routeRequest("/api/spawn/validate", { cwd: "~", taskId: "home-task" }), { registry: () => registry });
  expect(await response.json()).toMatchObject({ admissible: true, fenced: false });
});

test("a real post-wire HTTP 400 is fenced once and an existing stranded claim recovers without redispatch", async () => {
  const cwd = path.join(sandbox, "launch-dir");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(sandbox, `registry-${crypto.randomUUID()}.json`), undefined, undefined, { sqliteMode: "sqlite" });

  const liveDispatches = { count: 0 };
  const liveStore = new MemoryMcpReceiptStore();
  const live = service(registry, liveStore, routeControl(spawnDependencies(registry, cwd), liveDispatches), domainDependencies(registry));
  // Missing deploy confirmation is now refused before dispatch. A reviewer
  // without reviews still exercises the route's post-wire admission fence.
  const liveArgs = reviewerArgsWithoutReviews("spawn_post_wire_live_1", cwd);
  const liveAnswer = await live.callTool("spawn_agent", liveArgs);
  expect(liveAnswer).toMatchObject({
    ok: false,
    code: "not_executed",
    details: {
      outcome: "not-executed",
      evidence: "spawn-admission-fence",
      nextAction: "new-request-permitted",
    },
  });
  expect(liveDispatches.count).toBe(1);
  expect(registry.readOnlySnapshot().receipts).toEqual({});
  const liveDownstreamKey = "mcp_spawn_" + crypto.createHash("sha256").update(String(liveArgs.clientRequestId)).digest("hex");
  expect(readSpawnAdmissionFence(liveDownstreamKey)).toMatchObject({ status: 400 });
  expect(await live.callTool("spawn_agent", liveArgs)).toMatchObject({ ok: false, code: "not_executed", replayed: true });
  expect(liveDispatches.count).toBe(1);

  const historicalDispatches = { count: 0 };
  const historicalStore = new SqliteMcpReceiptStore(path.join(sandbox, "historical-receipts.sqlite"));
  const oldControl: ViewerControlDependencies = {
    post: async () => { throw new Error("unexpected old control call"); },
    dispatch: async (_pathname, _body, _headers, context) => {
      historicalDispatches.count += 1;
      if (context?.dispatch) context.dispatch.attempted = true;
      throw new McpDispatchVerdictError("deployer requires confirm: deploy", { status: 400 });
    },
  };
  const historicalArgs = spawnArgs("spawn_post_wire_stranded_1", cwd);
  // Reproduce the pre-validation service which admitted this historical call.
  // The current service must recover its receipt without revalidating a claim.
  const historicalDomain = domainDependencies(registry, false);
  const oldBindings = viewerMcpBindings(undefined, oldControl, historicalDomain);
  oldBindings.spawn_agent = async (_args, context) => oldControl.dispatch!("/api/spawn", {}, {}, context);
  const oldTools = viewerMcpRecoverableTools(historicalDomain);
  const oldService = createMcpToolService(oldBindings, historicalStore, undefined, {
    recovery: { ...oldTools, spawn_agent: { ...oldTools.spawn_agent!, authorizeClaim: undefined } },
  });
  const oldAnswer = await oldService.callTool("spawn_agent", historicalArgs);
  expect(oldAnswer).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown" } });
  expect(historicalDispatches.count).toBe(1);
  const downstreamKey = "mcp_spawn_" + crypto.createHash("sha256").update(String(historicalArgs.clientRequestId)).digest("hex");
  const stranded = await historicalStore.lookup(`spawn_agent:${historicalArgs.clientRequestId}`);
  expect(stranded).toMatchObject({ stage: "dispatching", result: null });

  const recoveryDispatches = { count: 0 };
  const recovered = service(
    registry,
    historicalStore,
    {
      post: async () => { throw new Error("historical recovery must not dispatch"); },
      dispatch: async () => {
        recoveryDispatches.count += 1;
        throw new Error("historical recovery must not dispatch");
      },
    },
    domainDependencies(registry),
  );
  const recoveredAnswer = await recovered.callTool("spawn_agent", { ...historicalArgs, recoveryOnly: true });
  expect(recoveredAnswer).toMatchObject({
    ok: false,
    code: "not_executed",
    replayed: true,
    details: { outcome: "not-executed", evidence: "spawn-admission-fence" },
  });
  expect(recoveryDispatches.count).toBe(0);
  const closed = await historicalStore.lookup(`spawn_agent:${historicalArgs.clientRequestId}`);
  expect(closed).toMatchObject({ stage: "not-executed" });
  expect(closed?.digest).toBe(stranded?.digest);
  expect(closed?.binding).toEqual(stranded?.binding);
  expect(registry.readOnlySnapshot().receipts).toEqual({});
  expect(readSpawnAdmissionFence(downstreamKey)).toMatchObject({ status: 400 });
  historicalStore.close();
});

test("production recovery probes the exported validate route over HTTP with the dispatch capability", async () => {
  const cwd = path.join(sandbox, "http-probe-dir");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(sandbox, `registry-${crypto.randomUUID()}.json`), undefined, undefined, { sqliteMode: "off" });
  const requests: { pathname: string; capability: string | null }[] = [];
  const viewer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      requests.push({
        pathname: new URL(request.url).pathname,
        capability: request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER),
      });
      return spawnAdmissionPost.withDependencies(
        new NextRequest(request),
        { registry: () => registry },
      );
    },
  });
  const previousControlUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = viewer.url.origin;
  try {
    const args = spawnArgs("spawn_post_wire_http_1", cwd);
    const tools = viewerMcpRecoverableTools({
      ...productionDomainDependencies,
      callerAttribution: undefined,
      registrySnapshot: () => registry.readOnlySnapshot(),
      attentionAuthority: () => ({ kind: "root", conversationId: "conversation_operator", role: null }),
      recoveryPredecessors: () => [],
    });
    const bindingInput = await tools.spawn_agent!.bind(args);
    const binding: McpRequestBinding = {
      ...bindingInput,
      version: 1,
      toolName: "spawn_agent",
      clientRequestId: String(args.clientRequestId),
      owner: { pid: process.pid, startIdentity: null },
      claimedAt: new Date().toISOString(),
    };
    const recovered = await tools.spawn_agent!.recover(binding, { legacy: false, args });
    expect(recovered).toMatchObject({ outcome: "not-executed", evidence: "spawn-admission-fence" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ pathname: "/api/spawn/validate", capability: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(readSpawnAdmissionFence(binding.downstreamKey)).toMatchObject({ status: 400 });
  } finally {
    viewer.stop(true);
    if (previousControlUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousControlUrl;
  }
});

/* #1720 — who the parent of an MCP spawn is. The mandate and the spawn_agent
   schema tell a manager what a spawn with no taskId joins, and that depends on
   whether the route infers the caller as lineage parent. It does for an
   agent-capability POST to /api/spawn; it does NOT for this tool, whose control
   dispatch arrives same-origin with the operator spawn capability. This drives
   the tool's spawn VALIDATE probe (`recover` POSTs to /api/spawn/validate) over
   real HTTP. The probe shares the dispatch's headers (`spawnControlHeaders()`
   plus the same-origin control post) and body (`spawnDispatchBody()`), so it
   stands in for the /api/spawn call without being that call. The request
   classifies as no agent caller, and applying the route's selector rule to the
   received body with no src/parent/parentConversationId resolves no parent. */
test("the spawn_agent validate probe arrives as no agent caller, so without a body selector it resolves no lineage parent", async () => {
  const cwd = path.join(sandbox, "parentless-probe-dir");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(sandbox, `registry-${crypto.randomUUID()}.json`), undefined, undefined, { sqliteMode: "off" });
  const received: { agentInitiated: boolean; body: Record<string, unknown> }[] = [];
  const viewer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const routed = new NextRequest(request);
      received.push({ agentInitiated: isAgentInitiatedSpawn(routed), body: await routed.clone().json() as Record<string, unknown> });
      return spawnAdmissionPost.withDependencies(routed, { registry: () => registry });
    },
  });
  const previousControlUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = viewer.url.origin;
  try {
    const args = spawnArgs("spawn_parentless_http_1", cwd);
    const tools = viewerMcpRecoverableTools({
      ...productionDomainDependencies,
      callerAttribution: undefined,
      registrySnapshot: () => registry.readOnlySnapshot(),
      attentionAuthority: () => ({ kind: "root", conversationId: "conversation_operator", role: null }),
      recoveryPredecessors: () => [],
    });
    const bindingInput = await tools.spawn_agent!.bind(args);
    await tools.spawn_agent!.recover({
      ...bindingInput,
      version: 1,
      toolName: "spawn_agent",
      clientRequestId: String(args.clientRequestId),
      owner: { pid: process.pid, startIdentity: null },
      claimedAt: new Date().toISOString(),
    }, { legacy: false, args });

    expect(received).toHaveLength(1);
    expect(received[0]!.agentInitiated).toBe(false);
    const selector = spawnLineageSelectorForCaller(null, received[0]!.body);
    expect(selector).toBe(received[0]!.body);
    expect(resolveSpawnLineage(selector, registry).parent).toBeNull();
  } finally {
    viewer.stop(true);
    if (previousControlUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousControlUrl;
  }
});

/** The exact shape the original stranded claim carried (#1641): a reviewer
    launch that names no `reviews`. Its arguments are otherwise complete, so
    every refusal it meets belongs to the mandatory reviewer contract alone. */
function reviewerArgsWithoutReviews(clientRequestId: string, cwd: string): Record<string, unknown> {
  return {
    clientRequestId,
    role: "reviewer",
    roleParams: { diffSource: "origin/main...HEAD" },
    engine: "codex",
    cwd,
    ["prompt"]: "independent read-only review of the runtime packet",
    title: "Independent runtime packet review",
  };
}

test("a reviewer stranded for missing reviews recovers to NOT_EXECUTED on its exact original key", async () => {
  const cwd = path.join(sandbox, "reviewer-http-probe-dir");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(sandbox, `registry-${crypto.randomUUID()}.json`), undefined, undefined, { sqliteMode: "off" });
  const requests: { pathname: string; capability: string | null; secFetchSite: string | null }[] = [];
  const viewer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      requests.push({
        pathname: new URL(request.url).pathname,
        capability: request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER),
        secFetchSite: request.headers.get("sec-fetch-site"),
      });
      return spawnAdmissionPost.withDependencies(
        new NextRequest(request),
        { registry: () => registry },
      );
    },
  });
  const previousControlUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = viewer.url.origin;
  try {
    const args = reviewerArgsWithoutReviews("spawn_reviewer_stranded_http_1", cwd);
    const tools = viewerMcpRecoverableTools({
      ...productionDomainDependencies,
      registrySnapshot: () => registry.readOnlySnapshot(),
      attentionAuthority: () => ({ kind: "root", conversationId: null, role: null }),
      recoveryPredecessors: () => [],
    });
    const bindingInput = await tools.spawn_agent!.bind(args);
    const binding: McpRequestBinding = {
      ...bindingInput,
      version: 1,
      toolName: "spawn_agent",
      clientRequestId: String(args.clientRequestId),
      owner: { pid: process.pid, startIdentity: null },
      claimedAt: new Date().toISOString(),
    };

    /* Viewer control calls carry the same-origin marker, so this probe lands
       on the validator's role-resolution branch — the same branch the original
       dispatch reached through `/api/spawn`. That branch used to answer
       admissible:true, which is why the caller's key could only stay unknown. */
    const recovered = await tools.spawn_agent!.recover(binding, { legacy: false, args });
    expect(recovered).toMatchObject({
      outcome: "not-executed",
      evidence: "spawn-admission-fence",
      reason: "reviewer requires reviews",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      pathname: "/api/spawn/validate",
      capability: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      secFetchSite: "same-origin",
    });
    expect(readSpawnAdmissionFence(binding.downstreamKey)).toMatchObject({ status: 400 });
    /* Nothing was launched for the recovered key. */
    expect(registry.readOnlySnapshot().receipts).toEqual({});

    /* A recovery bound to different arguments under the same key reads the
       fence as contradicting its request and must stay unknown. */
    const contradicted = await tools.spawn_agent!.recover(binding, {
      legacy: false,
      args: { ...args, ["prompt"]: "review a different packet" },
    });
    expect(contradicted).toMatchObject({ outcome: "unknown" });
    expect(requests).toHaveLength(1);
  } finally {
    viewer.stop(true);
    if (previousControlUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousControlUrl;
  }
});


test.each(["hello", "hello\n", "  hello\r\n  "])("original-key spawn recovery replays the normalized prompt %j", async prompt => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "normalized-recovery-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  let dispatches = 0;
  let authorityReadable = true;
  const domain: ViewerMcpDomainDependencies = {
    ...domainDependencies(registry),
    attentionAuthority: () => {
      if (!authorityReadable) throw new Error("caller authority unavailable");
      return { kind: "root", conversationId: null, role: null };
    },
  };
  const control: ViewerControlDependencies = {
    post: async () => { throw new Error("unexpected control call"); },
    dispatch: async (_pathname, body, headers, context) => {
      dispatches += 1;
      if (context?.dispatch) context.dispatch.attempted = true;
      const response = await executeSpawnRequest(routeRequest("/api/spawn", body, { ...headers, [CONTROL_REQUEST_HEADER]: controlRequestId(context?.binding, "/api/spawn") }), spawnDependencies(registry, cwd));
      expect(response.status).toBe(202);
      throw new McpDispatchUncertainError("launch accepted but its response was lost");
    },
  };
  try {
    const live = service(registry, new MemoryMcpReceiptStore(), control, domain);
    const args = { clientRequestId: "normalized-spawn-recovery", engine: "codex", cwd, prompt, title: "Normalize launch recovery" };
    await live.callTool("spawn_agent", args);
    const receipt = Object.values(registry.readOnlySnapshot().receipts)[0]!;
    expect(receipt.launchDisplay?.prompt).toBe("hello");
    registry.failSpawn(receipt.launchId, "fixture launch ended");
    authorityReadable = false;
    const unavailable = await live.callTool("spawn_agent", { ...args, recoveryOnly: true });
    expect(unavailable).toMatchObject({ ok: false, code: "caller_unidentified", retryable: false });
    expect(unavailable).not.toHaveProperty("launchId");
    expect(unavailable).not.toHaveProperty("details.nextAction");
    authorityReadable = true;
    expect(await live.callTool("spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({
      ok: true, replayed: true, outcome: "settled", launchId: receipt.launchId, conversationId: receipt.conversationId,
    });
    expect(dispatches).toBe(1);
  } finally {
    registry.close();
  }
});

test.each([
  ["worker", "ordinary", false],
  ["worker", "explicit-parent", false],
  ["worker", "reviewer", false],
  ["native", "explicit-parent", false],
  ["native", "reviewer", true],
  ["root", "explicit-parent", true],
  ["root", "reviewer", false],
] as const)("the %s requester recovers a completed %s launch (lost response: %s)", async (authority, shape, loseResponse) => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "requester-replay-"));
  const registryPath = path.join(cwd, "registry.json");
  const storage = { sqliteMode: "sqlite" } as const;
  let registry = new AgentRegistry(registryPath, undefined, undefined, storage);
  const storePath = path.join(cwd, "receipts.sqlite");
  let store = new SqliteMcpReceiptStore(storePath);
  let dispatches = 0;
  const viewer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    if (new URL(request.url).pathname !== "/api/spawn") return new Response(null, { status: 404 });
    dispatches += 1;
    return executeSpawnRequest(new NextRequest(request), spawnDependencies(registry, cwd));
  } });
  const previousControlUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = viewer.url.origin;
  try {
    const requester = registry.ensureConversation("codex", path.join(cwd, "requester.jsonl"), null);
    const other = registry.ensureConversation("codex", path.join(cwd, "other.jsonl"), null);
    const caller = (conversationId: typeof requester.id): ViewerMcpDomainDependencies => ({
      ...domainDependencies(registry),
      attentionAuthority: () => authority === "root"
        ? { kind: "root", conversationId }
        : { kind: "worker", conversationId, role: null,
          ...(authority === "native" ? { evidence: "native-session", nativeProof: `proof-${conversationId}` } as const : {}) },
      recoveryPredecessors: () => [],
    });
    const control = productionViewerControlDependencies();
    const clientRequestId = `requester-replay-${authority}-${shape}`;
    const args = {
      clientRequestId, engine: "codex", cwd, prompt: "Inspect the export result", title: "Export result review",
      notifyLauncher: false,
      ...(shape === "reviewer"
        ? { role: "reviewer", reviews: other.id, roleParams: { diffSource: "origin/main...HEAD" } }
        : { parentConversationId: shape === "ordinary" ? requester.id : other.id }),
    };
    const initial = service(registry, store, loseResponse ? {
      ...control,
      dispatch: async (...parameters) => {
        await control.dispatch!(...parameters);
        throw new McpDispatchUncertainError("launch accepted but its response was lost");
      },
    } : control, caller(requester.id));
    const initialAnswer = await initial.callTool("spawn_agent", args);
    expect(initialAnswer).toMatchObject(loseResponse ? { ok: true, outcome: "accepted" } : { ok: true, state: "starting" });
    const claimKey = `spawn_agent:${clientRequestId}`;
    const claim = await store.lookup(claimKey);
    expect(claim?.binding?.caller.conversationId).toBe(requester.id);
    if (!claim?.binding) throw new Error("missing durable spawn claim");
    const receipt = registry.spawnReceiptForClientAttempt(claim.binding.downstreamKey);
    if (!receipt) throw new Error("missing durable spawn receipt");
    const { launchId, conversationId } = receipt;
    if (loseResponse) expect(claim).toMatchObject({ stage: "dispatching", result: null });
    else expect(claim.result).toMatchObject({ ok: true, launchId, conversationId });
    const parentId = shape === "ordinary" ? requester.id : other.id;
    expect(receipt).toMatchObject({
      parentConversationId: parentId,
      mcpDispatchId: controlRequestId(claim.binding, "/api/spawn"),
      launcher: authority === "worker" ? { conversationId: requester.id, notify: false } : null,
    });
    expect(registry.readOnlySnapshot().lineageEdges[conversationId]).toMatchObject({
      parentConversationId: parentId, reviewsConversationId: shape === "reviewer" ? other.id : null,
    });

    const sessionId = conversationId.slice("conversation_".length);
    registry.completeSpawn(launchId, {
      key: { engine: "codex", sessionId }, artifactPath: path.join(cwd, `rollout-${sessionId}.jsonl`), cwd,
      accountId: receipt.accountId, status: "starting", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn",
    });
    expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "completed", conversationId });

    store.close();
    store = new SqliteMcpReceiptStore(storePath);
    registry.close();
    registry = new AgentRegistry(registryPath, undefined, undefined, storage);
    const owner = service(registry, store, control, caller(requester.id));
    const foreign = service(registry, store, control, caller(other.id));
    for (const recoveryOnly of [true, false]) {
      const denied = await foreign.callTool("spawn_agent", { ...args, recoveryOnly });
      expect(denied).toMatchObject({ ok: false, code: "recovery_not_permitted" });
      expect(JSON.stringify(denied)).not.toContain(launchId);
      expect(JSON.stringify(denied)).not.toContain(conversationId);
    }
    expect(await owner.callTool("spawn_agent", { ...args, recoveryOnly: true, prompt: "Inspect another result" }))
      .toMatchObject({ ok: false, code: "idempotency_conflict" });

    const completed = { ok: true, replayed: true, outcome: "settled", state: "completed", launched: true, launchId, conversationId };
    const replayModes = loseResponse ? [false, true] : [true, false];
    for (const recoveryOnly of replayModes) {
      expect(await owner.callTool("spawn_agent", { ...args, recoveryOnly })).toMatchObject(completed);
    }
    expect(await store.lookup(claimKey)).toMatchObject({ stage: "settled", binding: claim.binding,
      ...(loseResponse ? { result: completed } : { recoveryResult: completed }) });
    expect(dispatches).toBe(1);
    expect(Object.keys(registry.readOnlySnapshot().receipts)).toEqual([launchId]);
  } finally {
    viewer.stop(true);
    if (previousControlUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousControlUrl;
    store.close();
    registry.close();
  }
});

test.each(["owner", "requester proof", "historical parent", "cwd", "prompt", "authority"])("spawn recovery refuses contradictory %s evidence", async field => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "mismatch-recovery-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  try {
    const args = { clientRequestId: "field-mismatch-recovery", engine: "codex", cwd, prompt: "hello", title: "Inspect recovery mismatch" };
    const domain = { ...domainDependencies(registry), attentionAuthority: () => ({ kind: "root" as const, conversationId: null, role: null }) };
    const tools = viewerMcpRecoverableTools(domain);
    const input = await tools.spawn_agent!.bindForRecovery!(args);
    const parent = registry.ensureConversation("codex", path.join(cwd, "parent.jsonl"), null);
    const requesterHeader = { [CONTROL_REQUEST_HEADER]: `${Date.now()}-${"a".repeat(64)}` };
    const response = await executeSpawnRequest(routeRequest("/api/spawn", {
      ...args, clientAttemptId: input.downstreamKey,
      ...(field === "owner" ? { parentConversationId: parent.id, launcherConversationId: "conversation_original" } : {}),
      ...(field === "historical parent" ? { parentConversationId: parent.id } : {}),
    }, field === "historical parent" ? requesterHeader : {
      ...internalServiceHeaders("mcp"), ...(field === "requester proof" ? requesterHeader : {}),
    }), spawnDependencies(registry, cwd));
    expect(response.status).toBe(202);
    const receipt = registry.spawnReceiptForClientAttempt(input.downstreamKey);
    expect(receipt?.mcpDispatchId).toBe(field === "requester proof" ? requesterHeader[CONTROL_REQUEST_HEADER] : undefined);
    const binding: McpRequestBinding = { ...input, version: 1, toolName: "spawn_agent", clientRequestId: args.clientRequestId,
      owner: { pid: process.pid, startIdentity: null }, claimedAt: new Date().toISOString() };
    if (field === "owner") binding.caller = { kind: "worker", conversationId: parent.id, project: null };
    if (field === "authority") binding.caller = { kind: "unidentified", conversationId: null, project: null };
    if (field === "cwd") binding.target.identity = path.join(cwd, "other");
    const recovered = await tools.spawn_agent!.recover(binding, { legacy: false, args: field === "prompt" ? { ...args, prompt: "different" } : args });
    const reason = field === "requester proof" || field === "historical parent" ? "owner" : field;
    expect(recovered).toMatchObject({ outcome: "unknown", ids: {}, reason: expect.stringContaining(reason), facts: { nextAction: "correct-request" } });
  } finally {
    registry.close();
  }
});

/* An MCP launch the route refuses for a changed account before it reserves
   anything has no receipt. The refusal writes the request-bound fence, so
   recovery proves non-execution instead of answering unknown for ever; a live
   admission still reads unknown, and the original request arriving late after
   the fence reserves nothing. */
function accountChangeHarness(name: string) {
  const cwd = fs.mkdtempSync(path.join(sandbox, `${name}-`));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const state = { accountChanged: true, dispatches: 0, launches: 0 };
  // Holds the next admission just before it reserves, while the claim is live.
  let gate: { reached: () => void; released: Promise<void> } | null = null;
  const dependencies: SpawnCommandDependencies = {
    ...spawnDependencies(registry, cwd),
    spawnStructuredConversation: async () => {
      state.launches += 1;
      throw new Error("the refused launch must not reach structured launch");
    },
    prepareAccountAdmission: async () => {
      const current = gate;
      gate = null;
      if (current) {
        current.reached();
        await current.released;
      }
      return () => {};
    },
    assertAccountAdmission: () => {
      if (state.accountChanged) throw new AccountAdmissionChangedError();
    },
  };
  const dispatched: { body: string; headers: Headers }[] = [];
  const viewer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (new URL(request.url).pathname !== "/api/spawn") return new Response(null, { status: 404 });
    state.dispatches += 1;
    dispatched.push({ body: await request.clone().text(), headers: new Headers(request.headers) });
    return executeSpawnRequest(new NextRequest(request), dependencies);
  } });
  const previousControlUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = viewer.url.origin;
  const requester = registry.ensureConversation("codex", path.join(cwd, "requester.jsonl"), null);
  const parent = registry.ensureConversation("codex", path.join(cwd, "parent.jsonl"), null);
  const domain: ViewerMcpDomainDependencies = {
    ...domainDependencies(registry),
    attentionAuthority: () => ({ kind: "root", conversationId: requester.id }),
    recoveryPredecessors: () => [],
  };
  const live = service(registry, new MemoryMcpReceiptStore(), productionViewerControlDependencies(), domain);
  const args = {
    clientRequestId: `${name}-request`, engine: "codex", cwd, prompt: "Inspect the export result",
    title: "Export result review", notifyLauncher: false, parentConversationId: parent.id,
  };
  const downstreamKey = "mcp_spawn_" + crypto.createHash("sha256").update(args.clientRequestId).digest("hex");
  return {
    registry, dependencies, state, dispatched, live, args, downstreamKey,
    hold: () => {
      let reached!: () => void;
      let release!: () => void;
      const entered = new Promise<void>(resolve => { reached = resolve; });
      gate = { reached, released: new Promise<void>(resolve => { release = resolve; }) };
      return { entered, release };
    },
    close: () => {
      viewer.stop(true);
      if (previousControlUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
      else process.env.LLV_VIEWER_CONTROL_URL = previousControlUrl;
      registry.close();
    },
  };
}

test("an MCP launch refused for a changed account before its receipt recovers as not executed, resend safe", async () => {
  const harness = accountChangeHarness("account-changed");
  try {
    const notExecuted = {
      ok: false, code: "not_executed", retryable: true,
      details: { outcome: "not-executed", evidence: "spawn-admission-fence", nextAction: "new-request-permitted" },
    };
    expect(await harness.live.callTool("spawn_agent", harness.args)).toMatchObject({ ...notExecuted, replayed: false });
    expect(harness.registry.spawnReceiptForClientAttempt(harness.downstreamKey)).toBeNull();
    expect(readSpawnAdmissionFence(harness.downstreamKey)).toMatchObject({
      status: 409, error: expect.stringContaining("The account changed while preparing the launch"),
    });
    for (const recoveryOnly of [true, false]) {
      expect(await harness.live.callTool("spawn_agent", { ...harness.args, recoveryOnly })).toMatchObject({ ...notExecuted, replayed: true });
    }
    expect(harness.state).toEqual({ accountChanged: true, dispatches: 1, launches: 0 });

    // The account settles; a new request is admitted under its own key.
    harness.state.accountChanged = false;
    const resent = await harness.live.callTool("spawn_agent", { ...harness.args, clientRequestId: "account-changed-resend" });
    expect(resent).toMatchObject({ ok: true, replayed: false });
    expect(harness.state.dispatches).toBe(2);
    expect(harness.registry.spawnReceiptForClientAttempt(harness.downstreamKey)).toBeNull();
  } finally {
    harness.close();
  }
});

test("a live in-flight MCP launch admission still recovers as unknown and writes no fence", async () => {
  const harness = accountChangeHarness("account-in-flight");
  try {
    const admission = harness.hold();
    const original = harness.live.callTool("spawn_agent", harness.args);
    await admission.entered;
    const lookup = await harness.live.callTool("spawn_agent", { ...harness.args, recoveryOnly: true });
    expect(lookup).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    expect(readSpawnAdmissionFence(harness.downstreamKey)).toBeNull();
    expect(harness.registry.spawnReceiptForClientAttempt(harness.downstreamKey)).toBeNull();

    // The admission was still live: it may reserve and launch after the lookup.
    harness.state.accountChanged = false;
    admission.release();
    expect(await original).toMatchObject({ ok: true, replayed: false });
    expect(harness.registry.spawnReceiptForClientAttempt(harness.downstreamKey)).not.toBeNull();
    expect(readSpawnAdmissionFence(harness.downstreamKey)).toBeNull();
    expect(harness.state.dispatches).toBe(1);
  } finally {
    harness.close();
  }
});

test("the account-change fence refuses a late reservation, and a reservation that won first keeps the key", async () => {
  const harness = accountChangeHarness("account-late-receipt");
  try {
    expect(await harness.live.callTool("spawn_agent", harness.args)).toMatchObject({ ok: false, code: "not_executed" });
    const original = harness.dispatched[0]!;
    // The original request delivered again after the fence, with the account settled.
    harness.state.accountChanged = false;
    const late = await executeSpawnRequest(new NextRequest("http://127.0.0.1:8898/api/spawn", {
      method: "POST", headers: original.headers, body: original.body,
    }), harness.dependencies);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: "spawn_admission_refused" });
    expect(harness.registry.spawnReceiptForClientAttempt(harness.downstreamKey)).toBeNull();
    expect(harness.state.launches).toBe(0);

    // The other order: a receipt that holds the key first is never fenced.
    harness.state.accountChanged = false;
    const admitted = { ...harness.args, clientRequestId: "account-late-receipt-admitted" };
    expect(await harness.live.callTool("spawn_agent", admitted)).toMatchObject({ ok: true });
    const admittedKey = "mcp_spawn_" + crypto.createHash("sha256").update(admitted.clientRequestId).digest("hex");
    const admittedBody = JSON.parse(harness.dispatched[1]!.body) as Record<string, unknown>;
    expect(admittedBody.clientAttemptId).toBe(admittedKey);
    expect(await fenceSpawnAdmissionRejection(admittedBody, 409, "late account refusal", { registry: () => harness.registry }))
      .toMatchObject({ kind: "existing-receipt" });
    expect(readSpawnAdmissionFence(admittedKey)).toBeNull();
  } finally {
    harness.close();
  }
});

test.each([undefined, "builder"])("a launch refused for a broken .git answers not executed with the repair, and a retry after it launches (role=%p)", async (role) => {
  const harness = accountChangeHarness(`broken-git-${role ?? "plain"}`);
  try {
    harness.state.accountChanged = false;
    const args = { ...harness.args, ...(role ? { role } : {}) };
    const gitDir = path.join(args.cwd, ".git");
    fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
    fs.writeFileSync(path.join(gitDir, "refs", "heads", "main"), "a".repeat(40));
    const refused = await harness.live.callTool("spawn_agent", args);
    expect(refused).toMatchObject({
      ok: false, code: "not_executed", retryable: true, replayed: false,
      details: { outcome: "not-executed", evidence: "spawn-admission-fence", nextAction: "new-request-permitted" },
    });
    expect(JSON.stringify(refused)).toContain(`mv '${gitDir}' '${args.cwd}.git-backup'`);
    expect(JSON.stringify(refused)).not.toContain("execution remains possible");
    expect(harness.registry.readOnlySnapshot().receipts).toEqual({});
    expect(await harness.live.callTool("spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ code: "not_executed", replayed: true });
    expect(harness.state).toMatchObject({ dispatches: 1, launches: 0 });

    // The refused request arriving late reserves nothing, even once repaired.
    fs.rmSync(path.join(gitDir, "refs", "heads", "main"));
    const late = await executeSpawnRequest(new NextRequest("http://127.0.0.1:8898/api/spawn", {
      method: "POST", headers: harness.dispatched[0]!.headers, body: harness.dispatched[0]!.body,
    }), harness.dependencies);
    expect(late.status).toBe(422);
    expect(harness.registry.readOnlySnapshot().receipts).toEqual({});

    // The folder now holds an unfinished .git, which a new request launches in.
    expect(await harness.live.callTool("spawn_agent", { ...args, clientRequestId: `broken-git-retry-${role ?? "plain"}` }))
      .toMatchObject({ ok: true, replayed: false });
    expect(Object.keys(harness.registry.readOnlySnapshot().receipts)).toHaveLength(1);
  } finally {
    harness.close();
  }
});

test("a caller that replays its own attempt key keeps the key after a broken .git refusal", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "broken-git-replay-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  try {
    fs.writeFileSync(path.join(cwd, ".git"), "gitdir: /nonexistent/worktrees/gone\n");
    const body = { engine: "codex", cwd, prompt: "Inspect the export result", title: "Export result review", clientAttemptId: "broken_git_direct_replay" };
    const refused = await executeSpawnRequest(routeRequest("/api/spawn", body), spawnDependencies(registry, cwd));
    expect(refused.status).toBe(422);
    const answer = await refused.json();
    expect(answer.error).toContain(cwd);
    // The new-agent card keeps its draft and offers the launch again.
    expect(classifySpawnResponse(refused.status, refused.ok, answer)).toEqual({ kind: "failed-preflight", message: answer.error });
    expect(readSpawnAdmissionFence(body.clientAttemptId)).toBeNull();
    fs.rmSync(path.join(cwd, ".git"));
    expect((await executeSpawnRequest(routeRequest("/api/spawn", body), spawnDependencies(registry, cwd))).status).toBe(202);
  } finally {
    registry.close();
  }
});

test("a seat launches in a folder with an unfinished .git, and a broken one is refused as not started", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "seat-git-"));
  const registry = new AgentRegistry(path.join(sandbox, "seat-git-registry.json"), undefined, undefined, { sqliteMode: "off" });
  const designate = (project: string, clientRequestId: string) => executeOrchestratorSeatRequest(
    { project, mandate: "Run the board.", clientRequestId, engine: "claude", model: "opus", cwd },
    {
      resolveProject: name => ({ project: name, displayName: name }),
      spawn: async body => {
        const response = await executeSpawnRequest(new NextRequest("http://127.0.0.1/api/spawn", {
          method: "POST", headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "sec-fetch-site": "same-origin",
            cookie: `llv_operator=${soloBrowserSession()}`, "content-type": "application/json" }, body: JSON.stringify(body),
        }), spawnDependencies(registry, cwd));
        return { status: response.status, body: await response.json() };
      },
      deliver: async () => ({ ok: true, outcome: "delivered" }), conversationTarget: () => null,
      summarizeHandoffs: async () => ({ kind: "fallback", reason: "unavailable" }),
      launchSettlement: () => ({ kind: "unknown" }), stampRegistryIdentity: () => {},
      runtimeIdentity: () => ({ engine: "claude", model: "opus" }), resolvedConversation: () => null,
      now: () => "2026-12-24T09:00:00.000Z",
    });
  try {
    const ref = path.join(cwd, ".git", "refs", "heads", "main");
    fs.mkdirSync(path.dirname(ref), { recursive: true });
    fs.writeFileSync(ref, "a".repeat(40));
    expect(await designate("broken-git", "seat_broken_git"))
      .toMatchObject({ status: 422, body: { admission: "refused", error: expect.stringContaining(`mv '${path.join(cwd, ".git")}'`) } });
    expect(registry.readOnlySnapshot().receipts).toEqual({});

    fs.rmSync(ref);
    expect((await designate("unfinished-git", "seat_unfinished_git")).status).toBe(202);
    expect(orchestratorSeatFor("unfinished-git").active?.conversationId)
      .toBe(registry.spawnReceiptForClientAttempt("seat_unfinished_git")!.conversationId);
  } finally {
    registry.close();
  }
});
