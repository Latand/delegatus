import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runInNewContext } from "node:vm";
import { NextRequest } from "next/server";
import { GET as deploymentList, POST as deploymentPost } from "@/app/api/runtime/deployments/route";
import { GET as deploymentCapabilities } from "@/app/api/runtime/deployments/capabilities/v1/route";
import { markStructuredHostStartupFailed, markStructuredHostStartupProgress, markStructuredHostStartupReady } from "@/lib/runtime/startupStatus";
import { resolveTrackedCommitPrefix } from "@/lib/runtime/canonicalRevision";
import { UnixRuntimeHostClient } from "@/lib/runtime/client";
import { testEndpoint } from "../../runtime-host/fixtures/testEndpoint";
import { setDeploymentRuntimeForTests } from "@/lib/runtime/deploymentRuntime";
import { productionDeps, setSelfUpdateServiceForTests } from "@/lib/selfUpdate/instance";
import { SelfUpdateService } from "@/lib/selfUpdate/service";
import { ViewerDeploymentCoordinator } from "../../runtime-host/deployment";
import { FakeDeploymentAdapter } from "../../runtime-host/fixtures/fakeDeploymentAdapter";
import { RuntimeJournal } from "../../runtime-host/journal";
import { RuntimeHost } from "../../runtime-host/host";
import { serveRuntimeHost } from "../../runtime-host/socket";
import { productionViewerControlDependencies, viewerMcpBindings, viewerMcpToolPolicy, type ViewerControlDependencies } from "./bindings";
import { createMcpToolService, createViewerMcpServer, McpDeploymentPendingError, SqliteMcpReceiptStore, type McpToolBinding, type McpToolBindings } from "./server";
import { handleMcpHttpRequest, setMcpHttpDependenciesForTests } from "./http";
import { recordSeatDeploymentAdmission, seatDeploymentsFile, seatDeploymentsFor } from "@/lib/orchestrator/seatDeployments";

// The owner test must outlast every bounded restart and its awaited teardown.
// Cold imports under the publication gate can exceed Bun's default five seconds.
const REPLAY_CHILD_TIMEOUT_MS = 15_000;
const SHA = "a".repeat(40);
const SEAT = "conversation_deploy_seat";
const PROJECT = "deploy-project";
function capabilityResponse(request: Request): Response | null {
  if (request.method !== "GET") return null;
  return Response.json({ capability: "viewer-deployments", version: 1, admissionFence: true });
}
const domain = {
  callerAttribution: () => ({ kind: "manager", conversationId: SEAT, role: null }),
  callerProject: () => PROJECT,
  viewerProjects: () => [PROJECT],
  authorizedSeats: () => [{ conversationId: SEAT, project: PROJECT, path: null }],
  findDeploymentByIdempotencyKey: async () => { throw new Error("ledger read unavailable during reconnect"); },
};

// Replace the deployment outcome while keeping the real receipt authority.
function serviceWithDeployOutcome(bindings: McpToolBindings, store: SqliteMcpReceiptStore, deploy: McpToolBinding) {
  return createMcpToolService({ ...bindings, deploy_exact_sha: Object.assign(deploy, bindings.deploy_exact_sha) }, store);
}

describe.serial("deployment bindings", () => {
test("startup timeouts leave durable deploy admission open and unsafe handoff fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-startup-timeout-"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  const healthy = adapter.promotedHealth;
  adapter.promotedHealth = { ...healthy, ok: false, detail: "Viewer writer and live-host proof is incomplete" };
  const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 27, startIdentity: "27:1" });
  const incumbent = adapter.current;
  const runtimeSocket = path.join(root, "runtime.sock");
  const runtime = serveRuntimeHost(runtimeSocket, new RuntimeHost(journal, undefined, coordinator));
  const previousSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = runtimeSocket;
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  setSelfUpdateServiceForTests(new SelfUpdateService({ ...productionDeps(), mode: async () => ({ mode: "managed", record: null, reason: null }) }));
  setDeploymentRuntimeForTests((request, authorize) => {
    authorize?.();
    return coordinator.requestViewerDeployment(request);
  });
  let posts = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/mcp") return handleMcpHttpRequest(new NextRequest(request));
    if (pathname.endsWith("/capabilities/v1")) return deploymentCapabilities();
    if (request.method === "GET") return deploymentList(new NextRequest(request));
    posts++;
    return deploymentPost(new NextRequest(request));
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const args = { revision: SHA, clientRequestId: "admission-during-adoption-timeout", full: true };
  const handoffArgs = { ...args, clientRequestId: "handoff-during-adoption-timeout" };
  let designated = true;
  const caller = { ...domain, authorizedSeats: () => designated ? domain.authorizedSeats() : [] } as never;
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), caller), store);
  setMcpHttpDependenciesForTests({ service: async () => service, conversationForCapability: () => SEAT });
  const client = new Client({ name: "startup-admission-test", version: "1.0.0" });
  const stdioClient = new Client({ name: "startup-admission-stdio-test", version: "1.0.0" });
  const stdioRoot = path.join(root, "stdio");
  const directories = { HOME: path.join(stdioRoot, "home"), XDG_CONFIG_HOME: path.join(stdioRoot, "config"),
    TMPDIR: path.join(stdioRoot, "tmp"), LLV_STATE_DIR: path.join(stdioRoot, "state") };
  for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
  const stdio = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(process.cwd(), "bin/mcp-server.mjs")],
    env: { ...directories, PATH: process.env.PATH ?? "", LLV_VIEWER_CONTROL_URL: server.url.origin, LLV_SPAWN_CAPABILITY: "a".repeat(43) },
    stderr: "pipe",
  });
  try {
    await once(runtime, "listening");
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", server.url), {
      requestInit: { headers: { "x-llv-spawn-capability": "a".repeat(43) } },
    }));
    const call = async (request = args) => (await client.callTool({ name: "deploy_exact_sha", arguments: request })).structuredContent;
    const failure = {
      deadline: "structured startup pass deadline exceeded", hostKey: null,
      nextRetryAt: "2026-10-16T00:00:05.000Z",
    };
    const failBeforeCensus = () => {
      markStructuredHostStartupProgress({ phase: "waiting for structured startup", completedHosts: 0, totalHosts: null });
      markStructuredHostStartupFailed("timeout", failure);
    };
    failBeforeCensus();
    expect(await call()).toMatchObject({ ok: true, state: "accepted" });
    const admitted = journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)!;
    expect(admitted.revision).toBe(SHA);
    await coordinator.waitForDeployment(admitted.deploymentId);
    expect(adapter.current).toEqual(incumbent);
    expect(journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)).toMatchObject({
      phase: "rolled-back", terminal: true, error: "Viewer writer and live-host proof is incomplete",
    });
    failBeforeCensus();
    expect(await call()).toMatchObject({ ok: true, deploymentId: admitted.deploymentId, replayed: true });
    adapter.promotedHealth = healthy;
    adapter.verifyHostFailure = new Error("runtime-host handoff evidence is unavailable");
    expect(await call(handoffArgs)).toMatchObject({ ok: true, state: "accepted" });
    const handoff = journal.viewerDeploymentByIdempotencyKey(handoffArgs.clientRequestId)!;
    await coordinator.waitForDeployment(handoff.deploymentId);
    expect(journal.viewerDeploymentByIdempotencyKey(handoffArgs.clientRequestId)).toMatchObject({
      phase: "failed", terminal: true, error: "runtime-host handoff evidence is unavailable",
    });
    await stdioClient.connect(stdio);
    for (const reader of [client, stdioClient]) {
      for (const [name, args] of [["get_orchestrator", { project: PROJECT }], ["deployment_status", {}]] as const) {
        expect((await reader.callTool({ name, arguments: args })).structuredContent)
          .toMatchObject({ ok: true, structuredHostStartup: {
            state: "failed", phase: "waiting for structured startup", failureCategory: "timeout", ...failure,
          } });
      }
    }
    designated = false;
    expect(await call()).toMatchObject({ ok: false, code: "deploy_caller_not_designated" });
    expect(posts).toBe(2);
  } finally {
    await stdioClient.close(); await stdio.close();
    await client.close();
    setMcpHttpDependenciesForTests(null);
    setDeploymentRuntimeForTests(null);
    setSelfUpdateServiceForTests(null);
    for (const request of [args, handoffArgs]) {
      const admitted = journal.viewerDeploymentByIdempotencyKey(request.clientRequestId);
      if (admitted) await coordinator.waitForDeployment(admitted.deploymentId);
    }
    markStructuredHostStartupReady();
    store.close(); server.stop(true);
    await new Promise<void>(resolve => { runtime.close(() => resolve()); });
    journal.close();
    if (previousSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = previousSocket;
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("managed prefix admission resolves once per key and refuses collisions before joining a deployment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-prefix-"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { now: () => 1_000 });
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const adapter = new FakeDeploymentAdapter();
  let history = SHA;
  adapter.resolveRevision = async prefix => resolveTrackedCommitPrefix(history, prefix);
  const build = Promise.withResolvers<void>();
  adapter.buildGate = build.promise;
  const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 27, startIdentity: "27:1" });
  const socket = testEndpoint(root, "host");
  const runtime = serveRuntimeHost(socket, new RuntimeHost(journal, undefined, coordinator));
  const host = new UnixRuntimeHostClient(socket);
  setDeploymentRuntimeForTests((request, authorize) => host.requestViewerDeployment(request, authorize));
  setSelfUpdateServiceForTests(new SelfUpdateService({ ...productionDeps(), mode: async () => ({ mode: "managed", record: null, reason: null }) }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    return capabilityResponse(request) ?? deploymentPost(new NextRequest(request));
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain as never), store);
  const prefix = SHA.slice(0, 9);
  const request = { revision: prefix, clientRequestId: "unique-prefix", full: true };
  try {
    await once(runtime, "listening");
    const accepted = await service.callTool("deploy_exact_sha", request);
    expect(accepted).toMatchObject({ ok: true, state: "accepted", revision: SHA });
    const row = journal.viewerDeploymentByIdempotencyKey(request.clientRequestId)!;
    expect(row).toMatchObject({ requestedRevision: prefix, revision: SHA });
    const join = { revision: SHA.slice(0, 7), clientRequestId: "join-prefix" };
    expect(await service.callTool("deploy_exact_sha", join)).toMatchObject({ ok: true, state: "accepted", deploymentId: row.deploymentId });
    history += `\n${prefix}${"b".repeat(31)}`;
    expect(await host.requestViewerDeployment({ revision: prefix, idempotencyKey: request.clientRequestId, reconcileOnly: true }))
      .toMatchObject({ state: "accepted", revision: SHA, replayed: true });
    for (const [revision, reason] of [[prefix, "pass more characters"], ["fffffff", "not found"]]) {
      const key = `refuse-${revision}`;
      const refusal = await service.callTool("deploy_exact_sha", { revision, clientRequestId: key });
      expect(refusal).toMatchObject({ ok: false, code: "deploy_revision_refused", retryable: false,
        error: expect.stringContaining(reason), details: { outcome: "not-executed", nextAction: "new-request-permitted" } });
      expect(journal.viewerDeploymentByIdempotencyKey(key)).toBeNull();
    }
  } finally {
    build.resolve();
    const row = journal.viewerDeploymentByIdempotencyKey(request.clientRequestId);
    if (row) await coordinator.waitForDeployment(row.deploymentId);
    server.stop(true);
    await new Promise<void>(resolve => runtime.close(() => resolve()));
    setDeploymentRuntimeForTests(null);
    setSelfUpdateServiceForTests(null);
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = previous;
    store.close(); journal.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test.each(["pending", "red", "ambiguous", "timeout"])("a lost control reply preserves the fenced %s refusal", async state => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-not-green-"));
  let requests = 0, reconciliations = 0, green = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const capability = capabilityResponse(request);
    if (capability) return capability;
    if ((await request.json()).reconcileOnly) {
      reconciliations++;
      return Response.json({ code: "deploy_not_admitted" }, { status: 409 });
    }
    requests++;
    if (requests === 1) return Response.json({ error: "lost control reply" }, { status: 502 });
    if (state === "ambiguous") return Response.json({ code: "deploy_revision_refused", outcome: "not-executed",
      error: "The short revision names several commits on the tracked branch" }, { status: 422 });
    if (!green && state === "timeout") return Response.json({ code: "deploy_admission_timeout", outcome: "not-executed",
      retryable: true, nextAction: "retry-same-key", error: "Admission exceeded 10000 ms of work after a server pause." }, { status: 409 });
    if (!green) return Response.json({ state: "refused", code: "deploy_not_green", outcome: "not-executed", evidence: "not-admitted",
      nextAction: "retry-same-key", retryable: true, green: { state, checks: ["runtime-gate"] }, error: `The requested revision is not green (${state}): runtime-gate` }, { status: 409 });
    return Response.json({ state: "accepted", deploymentId: "checkout-green", revision: SHA, replayed: false }, { status: 202 });
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain as never), store, viewerMcpToolPolicy(domain as never));
  const mcp = createViewerMcpServer(service, ["deploy_exact_sha"]);
  const client = new Client({ name: "deploy-admission-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (args: Record<string, unknown>) => (await client.callTool({ name: "deploy_exact_sha", arguments: args })).structuredContent;
  const args = { revision: state === "ambiguous" ? SHA.slice(0, 7) : SHA, clientRequestId: `lost-reply-${state}` };
  try {
    expect((await client.listTools()).tools[0]!.inputSchema.required).toContain("revision");
    const invalid = await client.callTool({ name: "deploy_exact_sha", arguments: { ...args, revision: "main" } });
    expect(invalid.isError).toBe(true);
    expect(requests).toBe(0);
    if (state === "ambiguous") {
      expect(await call(args)).toMatchObject({ ok: false, code: "deploy_revision_refused", retryable: false,
        error: expect.stringContaining("several commits"), details: { outcome: "not-executed", nextAction: "new-request-permitted" } });
      expect({ requests, reconciliations }).toEqual({ requests: 2, reconciliations: 0 });
      return;
    }
    expect(await call(args)).toMatchObject({
      ok: false, code: state === "timeout" ? "deploy_admission_timeout" : "deploy_not_green", retryable: true,
      error: expect.stringContaining(state === "timeout" ? "10000 ms" : "runtime-gate"),
      details: { outcome: "not-executed", nextAction: "retry-same-key",
        ...(state === "timeout" ? {} : { green: { state, checks: ["runtime-gate"] } }) },
    });
    green = true;
    expect(await call(args)).toMatchObject({ ok: true, state: "accepted", deploymentId: "checkout-green", wakeOnSettle: true });
    expect(requests).toBe(3);
  } finally {
    await client.close(); await mcp.close(); store.close(); server.stop(true); fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = previous;
  }
});

test.each([false, true])("control timeout settles in the first reply (admitted: %s)", async admitted => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-timeout-settle-"));
  let admissions = 0, reconciliations = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const capability = capabilityResponse(request);
    if (capability) return capability;
    const body = await request.json();
    if (!body.reconcileOnly) { admissions++; return Response.json({ error: "admission reply lost" }, { status: 502 }); }
    reconciliations++;
    return admitted ? Response.json({ state: "accepted", deploymentId: "checkout-settled", revision: SHA, replayed: true })
      : Response.json({ error: "Deployment was not admitted; this request key is permanently closed.", code: "deploy_not_admitted", outcome: "not-executed", retryable: false }, { status: 409 });
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain as never), store);
  const args = { revision: SHA, clientRequestId: `timeout-settle-${admitted}` };
  try {
    const answer = await service.callTool("deploy_exact_sha", args);
    expect(answer).toMatchObject(admitted ? { ok: true, state: "accepted", deploymentId: "checkout-settled", wakeOnSettle: true }
      : { ok: false, code: "deploy_not_admitted", details: { outcome: "not-executed", nextAction: "new-request-permitted" } });
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ...answer, replayed: true });
    expect({ admissions, reconciliations }).toEqual({ admissions: 1, reconciliations: 1 });
  } finally {
    store.close(); server.stop(true); fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = previous;
  }
});

test("a saved accepted receipt survives unavailable wake recovery on replay", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-accepted-wake-replay-"));
  let admissions = 0, reconciliations = 0, wakeWrites = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const capability = capabilityResponse(request);
    if (capability) return capability;
    const body = await request.json();
    if (body.reconcileOnly) {
      reconciliations++;
      return Response.json({ error: "the request key is permanently closed", code: "deploy_not_admitted", outcome: "not-executed" }, { status: 409 });
    }
    admissions++;
    return Response.json({ state: "accepted", deploymentId: "checkout-known-accepted", revision: SHA });
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const deps = { ...domain, recordSeatDeployment: async () => { if (++wakeWrites === 1) throw new Error("wake storage unavailable"); } };
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), deps as never), store);
  const args = { revision: SHA, clientRequestId: "accepted-wake-replay" };
  try {
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ok: true, state: "accepted", deploymentId: "checkout-known-accepted", wakeOnSettle: false });
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ok: true, state: "accepted", deploymentId: "checkout-known-accepted", wakeOnSettle: true, replayed: false });
    expect({ admissions, reconciliations, wakeWrites }).toEqual({ admissions: 1, reconciliations: 0, wakeWrites: 2 });
  } finally {
    store.close(); server.stop(true); fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = previous;
  }
});

test("an unknown receipt replays a closed module-realm admission as not-executed and permits a new key", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-closed-replay-"));
  const previous = process.env.LLV_VIEWER_CONTROL_URL, previousSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "absent.sock");
  const closed = runInNewContext('new (class extends Error { code = "deploy_not_admitted"; constructor() { super("Deployment was not admitted; this request key is permanently closed."); } })()', { Error });
  const selfUpdate = new SelfUpdateService({ ...productionDeps(), mode: async () => ({ mode: "checkout", record: null, reason: null }) });
  let admissions = 0, reconciliations = 0;
  spyOn(selfUpdate, "deployRevision").mockImplementation(async request => {
    if (request.reconcileOnly) { reconciliations++; throw closed; }
    admissions++; return { state: "accepted", deploymentId: "checkout-new-key", revision: SHA, replayed: false };
  });
  setSelfUpdateServiceForTests(selfUpdate);
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const capability = capabilityResponse(request);
    return capability ?? deploymentPost(new NextRequest(request));
  } });
  process.env.LLV_VIEWER_CONTROL_URL = control.url.origin;
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const bindings = viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain as never);
  const lostReply = serviceWithDeployOutcome(bindings, store, async () => { throw new McpDeploymentPendingError("control timeout"); });
  try {
    const service = createMcpToolService(bindings, store);
    for (let index = 0; index < 50; index++) {
      const args = { revision: SHA, clientRequestId: `unknown-closed-key-${index}` };
      expect(await lostReply.callTool("deploy_exact_sha", args)).toMatchObject({ code: "outcome_unknown" });
      const answer = await service.callTool("deploy_exact_sha", args);
      expect(answer).toMatchObject({ code: "deploy_not_admitted", details: { outcome: "not-executed", nextAction: "new-request-permitted" } });
      expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ...answer, replayed: true });
    }
    const pending = JSON.parse(fs.readFileSync(seatDeploymentsFile(), "utf8")).pending as { idempotencyKey: string }[];
    expect(pending.filter(row => row.idempotencyKey.startsWith("unknown-closed-key-")).length).toBe(0);
    expect(await service.callTool("deploy_exact_sha", { revision: SHA, clientRequestId: "after-closed-new-key" }))
      .toMatchObject({ state: "accepted", wakeOnSettle: true });
    expect({ admissions, reconciliations }).toEqual({ admissions: 1, reconciliations: 50 });
  } finally {
    setSelfUpdateServiceForTests(null); store.close(); control.stop(true); fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = previous;
    if (previousSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = previousSocket;
  }
});

test("admission survives a control timeout with its id in the first reply and replays after restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-receipt-"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  const build = Promise.withResolvers<void>();
  adapter.buildGate = build.promise;
  const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 10, startIdentity: "10:1" });
  const connection = new AbortController();
  let first = true;
  let deploymentId = "";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const capability = capabilityResponse(request);
    if (capability) return capability;
    const receipt = await coordinator.requestViewerDeployment(await request.json());
    deploymentId = receipt.deploymentId;
    await recordSeatDeploymentAdmission("lost-admission-reply", receipt);
    if (first) {
      first = false;
      // Abort only after the real admission committed. The response is lost.
      connection.abort(new Error("Viewer control reconnect attempt timed out"));
    }
    return Response.json(receipt);
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const receiptFile = path.join(root, "mcp.sqlite");
  const store = new SqliteMcpReceiptStore(receiptFile);
  let storeClosed = false;
  const control = productionViewerControlDependencies(true);
  const timed: ViewerControlDependencies = {
    post: (url, body, headers) => control.post(url, body, headers, { signal: connection.signal }),
  };
  const args = { revision: SHA, clientRequestId: "lost-admission-reply" };
  try {
    const original = await createMcpToolService(viewerMcpBindings(undefined, timed, domain as never), store)
      .callTool("deploy_exact_sha", args);
    expect(journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)?.deploymentId).toBe(deploymentId);
    expect(original).toMatchObject({ ok: true, state: "accepted", deploymentId, wakeOnSettle: true });
    store.close();
    storeClosed = true;
    // A fresh process must reconcile the durable pending receipt; no in-memory
    // result or attribution from the first MCP service survives here.
    const script = `
      import { productionViewerControlDependencies, viewerMcpBindings } from "./src/lib/mcp/bindings";
      import { createMcpToolService, SqliteMcpReceiptStore } from "./src/lib/mcp/server";
      const store = new SqliteMcpReceiptStore(process.argv[1]);
      const domain = {
        callerAttribution: () => ({ kind: "manager", conversationId: "conversation_deploy_seat", role: null }),
        callerProject: () => "deploy-project", viewerProjects: () => ["deploy-project"],
        authorizedSeats: () => [{ conversationId: "conversation_deploy_seat", project: "deploy-project", path: null }],
      };
      try {
        const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain), store);
        console.log(JSON.stringify(await service.callTool("deploy_exact_sha", JSON.parse(process.argv[2]))));
      } finally { store.close(); }
    `;
    const child = await promisify(execFile)(process.execPath, ["--eval", script, receiptFile, JSON.stringify(args)], {
      cwd: process.cwd(), env: { ...process.env }, timeout: REPLAY_CHILD_TIMEOUT_MS,
    });
    const replay = JSON.parse(child.stdout);
    expect(replay).toMatchObject({ ok: true, state: "accepted", deploymentId, wakeOnSettle: true });
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
    expect(seatDeploymentsFor(SEAT).some(record => record.deploymentId === deploymentId)).toBe(true);
  } finally {
    build.resolve();
    if (deploymentId) await coordinator.waitForDeployment(deploymentId);
    server.stop(true);
    if (!storeClosed) store.close();
    journal.close();
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, REPLAY_CHILD_TIMEOUT_MS + 15_000);

test("a reconnect refusal after admission returns the recovered id on the first reply", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-reconnect-refusal-"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { now: () => 2_000 });
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 20, startIdentity: "20:1" });
  let attempts = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const capability = capabilityResponse(request);
    if (capability) return capability;
    attempts++;
    if (attempts === 1) {
      const body = await request.json() as { revision: string; idempotencyKey: string };
      const admitted = await coordinator.requestViewerDeployment(body);
      await recordSeatDeploymentAdmission(body.idempotencyKey, admitted);
      return Response.json({ error: "upstream response was lost" }, { status: 502 });
    }
    return Response.json({ error: "reconnect refusal" }, { status: 403 });
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain as never), store);
  const args = { revision: SHA, clientRequestId: "admitted-then-refused" };
  const context = { deadlineAt: Date.now() + 5_000 };
  try {
    const first = await service.callTool("deploy_exact_sha", args, context);
    expect(first).toMatchObject({ ok: true, state: "accepted",
      deploymentId: journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)?.deploymentId, wakeOnSettle: true });
    expect(journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)?.revision).toBe(SHA);

    const replay = await service.callTool("deploy_exact_sha", args, { deadlineAt: Date.now() + 5_000 });
    expect(replay).toMatchObject({ ok: true, state: "accepted", deploymentId: journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)?.deploymentId,
      wakeOnSettle: true });
    expect(attempts).toBe(2);
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
  } finally {
    store.close();
    await coordinator.waitForDeployment(journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)!.deploymentId);
    server.stop(true);
    journal.close();
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a truncated accepted body returns the recovered id and retains its receipt after reopen", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-truncated-body-"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { now: () => 2_500 });
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 25, startIdentity: "25:1" });
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const capability = capabilityResponse(request);
    if (capability) return capability;
    requests++;
    if (requests === 1) {
      const body = await request.json() as { revision: string; idempotencyKey: string };
      const admitted = await coordinator.requestViewerDeployment(body);
      await recordSeatDeploymentAdmission(body.idempotencyKey, admitted);
      return new Response("{", { status: 202, headers: { "content-type": "application/json" } });
    }
    return Response.json({ error: "reconnect refused" }, { status: 403 });
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const receiptPath = path.join(root, "mcp.sqlite");
  let store = new SqliteMcpReceiptStore(receiptPath);
  const domainWithLookup = {
    ...domain,
    findDeploymentByIdempotencyKey: (key: string) => coordinator.findViewerDeploymentByIdempotencyKey(key),
  };
  const args = { revision: SHA, clientRequestId: "truncated-admission-body" };
  try {
    const first = await createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domainWithLookup as never), store)
      .callTool("deploy_exact_sha", args, { deadlineAt: Date.now() + 5_000 });
    expect(first).toMatchObject({ ok: true, state: "accepted",
      deploymentId: journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)?.deploymentId, wakeOnSettle: true });
    expect(journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)?.deploymentId).toBeTruthy();
    store.close();
    store = new SqliteMcpReceiptStore(receiptPath);
    const replay = await createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domainWithLookup as never), store)
      .callTool("deploy_exact_sha", args, { deadlineAt: Date.now() + 5_000 });
    expect(replay).toMatchObject({
      ok: true,
      state: "accepted",
      deploymentId: journal.viewerDeploymentByIdempotencyKey(args.clientRequestId)?.deploymentId,
      wakeOnSettle: true,
    });
    expect(requests).toBe(2);
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
  } finally {
    store.close();
    const admitted = journal.viewerDeploymentByIdempotencyKey(args.clientRequestId);
    if (admitted) await coordinator.waitForDeployment(admitted.deploymentId);
    server.stop(true);
    journal.close();
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a pending deploy replay never turns a reconnect refusal into a failed receipt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-pending-refusal-"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { now: () => 2_750 });
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 27, startIdentity: "27:1" });
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const capability = capabilityResponse(request);
    if (capability) return capability;
    requests++;
    const body = await request.json();
    if (body.reconcileOnly === true && admissionVisible) return Response.json(await coordinator.requestViewerDeployment(body));
    if (requests === 1) {
      await coordinator.requestViewerDeployment(body);
      return Response.json({ error: "upstream lost the admission response" }, { status: 502 });
    }
    return Response.json({ error: "reconnect refused" }, { status: 403 });
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const receiptPath = path.join(root, "mcp.sqlite");
  let store = new SqliteMcpReceiptStore(receiptPath);
  let admissionVisible = false;
  const domainWithDelayedLookup = {
    ...domain,
    findDeploymentByIdempotencyKey: (key: string) => admissionVisible
      ? coordinator.findViewerDeploymentByIdempotencyKey(key)
      : Promise.resolve(null),
  };
  const args = { revision: SHA, clientRequestId: "pending-refusal-key" };
  try {
    const first = await createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domainWithDelayedLookup as never), store)
      .callTool("deploy_exact_sha", args, { deadlineAt: Date.now() + 5_000 });
    expect(first).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false });
    store.close();
    store = new SqliteMcpReceiptStore(receiptPath);

    const pendingReplay = await createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domainWithDelayedLookup as never), store)
      .callTool("deploy_exact_sha", args, { deadlineAt: Date.now() + 5_000 });
    expect(pendingReplay).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false });
    expect(JSON.stringify(pendingReplay)).toContain("deployment_status");
    expect(requests).toBe(4);

    admissionVisible = true;
    const recovered = await createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domainWithDelayedLookup as never), store)
      .callTool("deploy_exact_sha", args, { deadlineAt: Date.now() + 5_000 });
    expect(recovered).toMatchObject({ ok: true, state: "accepted", wakeOnSettle: true });
    expect(requests).toBe(4);
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
  } finally {
    store.close();
    const admitted = journal.viewerDeploymentByIdempotencyKey(args.clientRequestId);
    if (admitted) await coordinator.waitForDeployment(admitted.deploymentId);
    server.stop(true);
    journal.close();
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an older Viewer without the admission fence refuses before deployment POST", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-older-viewer-"));
  let admissions = 0, reconciliations = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.method === "GET") return Response.json({ capability: "viewer-deployments", version: 1 });
    if (new URL(request.url).pathname === "/api/runtime/deployments/reconcile") {
      reconciliations++;
      return Response.json({ error: "unknown route" }, { status: 404 });
    }
    admissions++;
    return Response.json({ error: "unexpected admission" }, { status: 503 });
  } });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain as never), store);
  const args = { revision: SHA, clientRequestId: "older-viewer-unknown" };
  try {
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ code: "deploy_admission_fence_unsupported",
      details: { outcome: "not-executed", evidence: "not-admitted" } });
    expect({ admissions, reconciliations }).toEqual({ admissions: 0, reconciliations: 0 });
  } finally {
    server.stop(true); store.close(); fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = previous;
  }
});

test("a bound stored reconnect failure resolves through the same admission key", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-deploy-receipt-"));
  const file = path.join(root, "mcp.sqlite");
  let store = new SqliteMcpReceiptStore(file);
  const args = { revision: SHA, clientRequestId: "legacy-lost-reply" };
  try {
    const lostReply = serviceWithDeployOutcome(viewerMcpBindings(undefined, undefined, domain as never), store, async () => {
      throw new Error("Viewer control did not reconnect after 2 attempts (attempt timed out)");
    });
    expect(await lostReply.callTool("deploy_exact_sha", args)).toMatchObject({ code: "tool_failed", retryable: true });
    store.close();
    store = new SqliteMcpReceiptStore(file);
    const keys: unknown[] = [];
    const bindings = viewerMcpBindings(undefined, { post: async (_url, body) => {
      keys.push({ key: body.idempotencyKey, reconcileOnly: body.reconcileOnly });
      return { state: "accepted", deploymentId: "legacy-admitted", revision: SHA, replayed: true };
    } }, {
      ...domain,
      findDeploymentByIdempotencyKey: async (idempotencyKey: string) => ({
        deploymentId: "legacy-admitted", idempotencyKey, requestedRevision: SHA, revision: SHA,
      } as never),
    } as never);
    const service = createMcpToolService(bindings, store);
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ok: true, deploymentId: "legacy-admitted", wakeOnSettle: true });
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ok: true, replayed: true, deploymentId: "legacy-admitted" });
    expect(keys).toEqual([]);
    expect(await service.callTool("deploy_exact_sha", { ...args, revision: "b".repeat(40) })).toMatchObject({ code: "idempotency_conflict" });
    expect(keys).toHaveLength(0);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a matching busy SHA subscribes the seat while a different SHA stays busy", async () => {
  const recorded: unknown[] = [];
  const bindings = viewerMcpBindings(undefined, { post: async () => ({
    state: "busy", deploymentId: "already-building", revision: SHA,
  }) }, { ...domain, recordSeatDeployment: (record: unknown) => { recorded.push(record); } } as never);
  const matching = await bindings.deploy_exact_sha({ revision: SHA, clientRequestId: "join-building" });
  expect(matching).toMatchObject({ state: "accepted", deploymentId: "already-building", wakeOnSettle: true });
  expect(recorded).toMatchObject([{ deploymentId: "already-building", conversationId: SEAT, revision: SHA }]);
  const different = await bindings.deploy_exact_sha({ revision: "b".repeat(40), clientRequestId: "different-building" });
  expect(different).toMatchObject({ state: "busy", deploymentId: "already-building", wakeOnSettle: false });
  expect(recorded).toHaveLength(1);
  expect(seatDeploymentsFor(SEAT).some(record => record.idempotencyKey === "different-building")).toBe(false);
});

test("a stored transient busy receipt is refreshed under the same key after its holder settles", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-busy-holder-"));
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  let busy = true, posts = 0;
  const bindings = viewerMcpBindings(undefined, { post: async () => {
    posts++;
    return busy ? { state: "busy", holder: { kind: "retention" }, waitBudgetMs: 1000 }
      : { state: "accepted", deploymentId: "checkout-after-retention", revision: SHA, replayed: false };
  } }, domain as never);
  const service = createMcpToolService(bindings, store);
  const args = { revision: SHA, clientRequestId: "busy-holder-retry" };
  try {
    const busyReply = serviceWithDeployOutcome(bindings, store, async () => ({
      state: "busy", deploymentId: "checkout-finished", revision: "b".repeat(40), wakeOnSettle: false,
    }));
    expect(await busyReply.callTool("deploy_exact_sha", args)).toMatchObject({ state: "busy", deploymentId: "checkout-finished" });
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ok: true, state: "busy", holder: { kind: "retention" },
      outcome: "not-executed", nextAction: "retry-same-key", wakeOnSettle: false });
    busy = false;
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ok: true, state: "accepted", wakeOnSettle: true });
    expect(posts).toBe(2);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["pending", "reconnect", "busy"] as const)("an unbound %s deployment receipt cannot authorize recovery", async kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-unbound-receipt-"));
  const file = path.join(root, "mcp.sqlite");
  let store = new SqliteMcpReceiptStore(file);
  const tool = "deploy_exact_sha";
  const args = { revision: SHA, clientRequestId: `unbound-deploy-${kind}` };
  const key = `${tool}:${args.clientRequestId}`;
  const calls: string[] = [];
  try {
    const legacy = createMcpToolService({ [tool]: async () => {
      if (kind === "pending") throw new McpDeploymentPendingError("control timeout");
      if (kind === "reconnect") throw new Error("Viewer control did not reconnect after 2 attempts (attempt timed out)");
      return { state: "busy", deploymentId: "previous-holder", revision: "b".repeat(40), wakeOnSettle: false };
    } } as never, store);
    await legacy.callTool(tool, args);
    const saved = store.lookup(key);
    expect(saved).toMatchObject({ binding: null, result: kind === "pending" ? null : expect.any(Object) });
    store.close();
    store = new SqliteMcpReceiptStore(file);
    for (const seat of [SEAT, "conversation_replacement_seat"]) {
      const bindings = viewerMcpBindings(undefined, { post: async url => {
        calls.push(url);
        throw new Error("unexpected deployment control call");
      } }, {
        ...domain,
        callerAttribution: () => ({ kind: "manager", conversationId: seat, role: null }),
        authorizedSeats: () => [{ conversationId: seat, project: PROJECT, path: null }],
        beginSeatDeployment: async () => { calls.push("attribution"); },
        findDeploymentByIdempotencyKey: async () => { calls.push("lookup"); return null; },
      } as never);
      const result = await createMcpToolService(bindings, store).callTool(tool, args);
      expect(result).toMatchObject({ ok: false, retryable: false, code: kind === "pending" ? "outcome_unknown" : "idempotency_conflict" });
      expect(result).not.toHaveProperty("deploymentId");
      expect(result).not.toHaveProperty("state");
      expect(store.lookup(key)).toEqual(saved);
    }
    expect(calls).toEqual([]);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each([[SHA.slice(0, 12), "busy"], [SHA.toUpperCase(), "accepted"]])("a busy receipt can confirm only an exact SHA: %s", async (revision, state) => {
  const key = `join-${revision}`;
  const receipt = { state: "busy", deploymentId: "prefix-building", revision: SHA };
  const bindings = viewerMcpBindings(undefined, { post: async () => {
    await recordSeatDeploymentAdmission(key, receipt);
    return receipt;
  } }, { ...domain, recordSeatDeployment: () => {} } as never);
  expect(await bindings.deploy_exact_sha({ revision, clientRequestId: key }))
    .toMatchObject({ state, deploymentId: receipt.deploymentId, wakeOnSettle: state === "accepted" });
  expect(seatDeploymentsFor(SEAT).some(row => row.idempotencyKeys?.includes(key))).toBe(state === "accepted");
});

test.each(["accepted", "unknown"])("authority is checked before replay of an %s receipt", async outcome => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-authority-"));
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  let designated = true;
  let calls = 0;
  const bindings = viewerMcpBindings(undefined, { post: async () => {
    calls++;
    if (outcome === "unknown") throw new Error("Viewer control did not reconnect");
    return { state: "accepted", deploymentId: `authority-${outcome}`, revision: SHA };
  } }, { ...domain, authorizedSeats: () => designated ? domain.authorizedSeats() : [] } as never);
  const service = createMcpToolService(bindings, store);
  const args = { revision: SHA, clientRequestId: `authority-${outcome}` };
  try {
    expect((await service.callTool("deploy_exact_sha", args)).ok).toBe(outcome === "accepted");
    designated = false;
    expect(await service.callTool("deploy_exact_sha", args)).toMatchObject({ ok: false, code: "deploy_caller_not_designated", retryable: false });
    expect(calls).toBe(outcome === "accepted" ? 1 : 2);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each([403, 503])("a definite HTTP refusal and an uncertain server failure keep distinct outcomes (%i)", async status => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request =>
    capabilityResponse(request) ?? Response.json({ error: "admission unavailable" }, { status }) });
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-refusal-"));
  const store = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  try {
    const bindings = viewerMcpBindings(undefined, productionViewerControlDependencies(true), domain as never);
    expect(await createMcpToolService(bindings, store).callTool("deploy_exact_sha", {
      revision: SHA, clientRequestId: `http-${status}`,
    })).toMatchObject({ ok: false, code: status === 403 ? "deploy_refused" : "outcome_unknown", retryable: false });
  } finally {
    store.close(); server.stop(true);
    if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each(["write-refused", "seat-revoked"])("an admitted deployment remains accepted after attribution fails: %s", async cause => {
  let designated = true;
  const bindings = viewerMcpBindings(undefined, { post: async () => {
    if (cause === "seat-revoked") designated = false;
    return { state: "accepted", deploymentId: `admitted-${cause}`, revision: SHA };
  } }, {
    ...domain,
    authorizedSeats: () => designated ? domain.authorizedSeats() : [],
    recordSeatDeployment: async () => { throw new Error("fixture attribution write refused"); },
  } as never);
  expect(await bindings.deploy_exact_sha({ revision: SHA, clientRequestId: `admitted-${cause}` }))
    .toMatchObject({ state: "accepted", deploymentId: `admitted-${cause}`, wakeOnSettle: false });
});
});
