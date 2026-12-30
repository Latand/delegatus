import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { NextRequest } from "next/server";

import { GET as GET_DEPLOYMENT } from "@/app/api/runtime/deployments/[deploymentId]/route";
import { GET as GET_LIST } from "@/app/api/runtime/deployments/route";
import { POST as MCP_POST } from "@/app/api/mcp/route";
import { RUNTIME_PLANE_ABSENT } from "@/lib/runtime/flags";
import { viewerDeploymentListCursor, type ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import { productionDeps, setSelfUpdateServiceForTests } from "@/lib/selfUpdate/instance";
import { SelfUpdateService } from "@/lib/selfUpdate/service";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { readInventory, PROTECTED_WORK_BUDGET_MS } from "@/lib/selfUpdate/protectedWorkInventory";
import { saveObservation, compactFile } from "@/lib/selfUpdate/protectedWorkStore";
import { saveCheckoutDeployment } from "@/lib/selfUpdate/deployments";
import type { InstallMode } from "@/lib/selfUpdate/types";

import { viewerMcpBindings, type CallerAttribution, type ViewerMcpDomainDependencies, type ViewerControlDependencies } from "./bindings";
import { createMcpToolService, MemoryMcpReceiptStore } from "./server";
import { mcpHttpMethodNotAllowed, setMcpHttpDependenciesForTests } from "./http";

/* deployment_status end to end: the MCP binding through the production Viewer
   control adapter, into the real list and lookup routes, and from there into a
   checkout install's ledger or a runtime host on a private socket. Everything
   lives under a temp sandbox; the control URL is the fixture's own port. */

const ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_VIEWER_DEPLOY_TARGET", "LLV_VIEWER_CONTROL_URL",
  "LLV_VIEWER_PORT", "LLV_TOKEN", "LLV_RUNTIME_EVENTS", "LLV_RUNTIME_HOST_SOCKET", "LLV_RUNTIME_JOURNAL"] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
const sandboxes: string[] = [];
const stops: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  setMcpHttpDependenciesForTests(null);
  setSelfUpdateServiceForTests(null);
  // Keyed MCP reads resolve the caller through the process-wide registry.
  closeAgentRegistryForTests();
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

/** A Viewer whose control port serves the real deployment routes. */
async function installViewer(mode: InstallMode): Promise<string> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deployment-pages-"));
  sandboxes.push(sandbox);
  const stateDirectory = path.join(sandbox, "state");
  fs.mkdirSync(path.join(stateDirectory, "self-update"), { recursive: true });
  fs.mkdirSync(path.join(sandbox, "config"), { recursive: true });
  process.env.HOME = sandbox;
  process.env.XDG_CONFIG_HOME = path.join(sandbox, "config");
  process.env.LLV_STATE_DIR = stateDirectory;
  delete process.env.LLV_TOKEN;
  delete process.env.LLV_RUNTIME_EVENTS;
  delete process.env.LLV_RUNTIME_JOURNAL;
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "absent.sock");
  setSelfUpdateServiceForTests(new SelfUpdateService({ ...productionDeps(), mode: async () => ({ mode, record: null, reason: null }) }));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const next = new NextRequest(url.href, { headers: { host: url.host } });
      if (url.pathname === "/api/runtime/deployments") return GET_LIST(next);
      const named = /^\/api\/runtime\/deployments\/([^/]+)$/.exec(url.pathname);
      if (named) return GET_DEPLOYMENT(next, { params: Promise.resolve({ deploymentId: decodeURIComponent(named[1]!) }) });
      return Response.json({ error: "not served" }, { status: 405 });
    },
  });
  stops.push(() => { server.stop(true); });
  if (server.port === 8898) throw new Error("the fixture Viewer selected the production port");
  const target = path.join(stateDirectory, "viewer-release.json");
  fs.writeFileSync(target, JSON.stringify({ revision: "f".repeat(40), image: "viewer:fixture", container: "viewer-fixture", endpoint: server.url.origin }));
  process.env.LLV_VIEWER_DEPLOY_TARGET = target;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  process.env.LLV_VIEWER_PORT = String(server.port);
  return stateDirectory;
}

function checkoutRow(index: number): ViewerDeploymentStatus {
  const at = `2026-10-0${index}T09:00:00.000Z`;
  return {
    deploymentId: `checkout-${index}`, idempotencyKey: `key-${index}`, requestedRevision: String(index).repeat(40), revision: String(index).repeat(40),
    phase: "succeeded", terminal: true, candidate: null, previous: null,
    mcpRuntime: { candidate: null, previous: null, publications: [], health: [] }, health: [], error: null,
    owner: { pid: 4242, startIdentity: "fixture" }, createdAt: at, updatedAt: at, revisionNumber: 2,
  };
}

function writeCheckoutLedger(stateDirectory: string, rows: ViewerDeploymentStatus[]): void {
  fs.writeFileSync(path.join(stateDirectory, "self-update", "deployments.json"), JSON.stringify(rows));
}

function summary(row: ViewerDeploymentStatus) {
  return { deploymentId: row.deploymentId, phase: row.phase, sha: row.revision, terminal: row.terminal,
    startedAt: row.createdAt, finishedAt: row.updatedAt, error: null };
}

/** A runtime host on a private socket that answers each request with `answer`. */
async function serveRuntimeHost(answer: (method: string, params: Record<string, unknown>) => { ok: true; result: unknown } | { ok: false; error: string }): Promise<Array<Record<string, unknown>>> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deployment-pages-host-"));
  sandboxes.push(sandbox);
  const socketPath = path.join(sandbox, "runtime.sock");
  const lists: Array<Record<string, unknown>> = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let frame = "";
    socket.on("data", (chunk) => {
      frame += String(chunk);
      const newline = frame.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(frame.slice(0, newline)) as { id: string; method: string; params?: Record<string, unknown> };
      if (request.method === "viewer-deployment-list") lists.push(request.params ?? {});
      socket.end(`${JSON.stringify({ id: request.id, ...answer(request.method, request.params ?? {}) })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  stops.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  process.env.LLV_RUNTIME_HOST_SOCKET = socketPath;
  return lists;
}

function service() {
  return createMcpToolService(viewerMcpBindings(), new MemoryMcpReceiptStore());
}

test("SDK compact deployment reads and lists preserve the adapter's explicit no-restart notice", async () => {
  const state = await installViewer("checkout");
  const notice = "Already serving the requested revision; nothing was restarted.";
  const noOp = checkoutRow(1);
  noOp.servingProgress = notice;
  saveCheckoutDeployment(path.join(state, "self-update"), noOp);
  saveCheckoutDeployment(path.join(state, "self-update"), checkoutRow(2));
  const tools = service();
  setMcpHttpDependenciesForTests({ service: async () => tools, conversationForCapability: () => "conversation_fixture" });
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method !== "POST") return mcpHttpMethodNotAllowed();
    return MCP_POST(new NextRequest(request.url, { method: "POST", headers: request.headers,
      body: await request.text(), signal: request.signal }));
  } });
  stops.push(() => { listener.stop(true); setMcpHttpDependenciesForTests(null); });
  const client = new Client({ name: "deployment-notice-fixture", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", listener.url), {
      requestInit: { headers: { "x-llv-spawn-capability": crypto.randomBytes(32).toString("base64url") } },
    }));
    const named = await client.callTool({ name: "deployment_status", arguments: {
      clientRequestId: "notice-named", deploymentId: noOp.deploymentId, compact: true,
    } });
    expect(named.isError).not.toBe(true);
    expect(named.structuredContent).toMatchObject({ ok: true, deployment: { servingProgress: notice } });
    const listed = await client.callTool({ name: "deployment_status", arguments: { clientRequestId: "notice-list", compact: true, limit: 3 } });
    expect(listed.isError).not.toBe(true);
    expect(listed.structuredContent).toMatchObject({ ok: true, deployments: [
      { deploymentId: "checkout-2" }, { deploymentId: noOp.deploymentId, servingProgress: notice },
    ] });
    const ordinary = await client.callTool({ name: "deployment_status", arguments: {
      clientRequestId: "notice-absent", deploymentId: "checkout-2", compact: true,
    } });
    expect(ordinary.isError).not.toBe(true);
    expect(ordinary.structuredContent).not.toHaveProperty("deployment.servingProgress");
  } finally { await client.close(); }
});

test("a checkout install with an empty ledger answers an empty terminal page", async () => {
  const state = await installViewer("checkout");
  writeCheckoutLedger(state, []);

  expect(await viewerMcpBindings().deployment_status({ clientRequestId: "checkout-empty", compact: true, limit: 3 }))
    .toEqual({ count: 0, deployments: [], nextCursor: null, hasMore: false });
});

test("a checkout install pages its ledger newest first, continues from the cursor and ends on a terminal page", async () => {
  const state = await installViewer("checkout");
  const rows = [1, 2, 3, 4, 5].map(checkoutRow);
  writeCheckoutLedger(state, rows);
  const bindings = viewerMcpBindings();

  const first = await bindings.deployment_status({ clientRequestId: "checkout-page-1", compact: true, limit: 2 }) as Record<string, unknown>;
  expect(first).toMatchObject({ count: 2, deployments: [summary(rows[4]!), summary(rows[3]!)], hasMore: true });
  expect(typeof first.nextCursor).toBe("string");

  const second = await bindings.deployment_status({ clientRequestId: "checkout-page-2", compact: true, limit: 2, cursor: first.nextCursor }) as Record<string, unknown>;
  expect(second).toMatchObject({ count: 2, deployments: [summary(rows[2]!), summary(rows[1]!)], hasMore: true });
  expect(typeof second.nextCursor).toBe("string");

  expect(await bindings.deployment_status({ clientRequestId: "checkout-page-3", compact: true, limit: 2, cursor: second.nextCursor }))
    .toEqual({ count: 1, deployments: [summary(rows[0]!)], nextCursor: null, hasMore: false });
});

test("a packaged install's full list is the same bounded page with full records", async () => {
  const state = await installViewer("package");
  const rows = [1, 2, 3].map(checkoutRow);
  writeCheckoutLedger(state, rows);

  const page = await viewerMcpBindings().deployment_status({ clientRequestId: "package-full", limit: 3 });
  expect(page).toEqual({ count: 3, deployments: [rows[2], rows[1], rows[0]], nextCursor: null, hasMore: false });
});

test("the checkout rejects an invalid cursor and MCP marks a restarted page", async () => {
  const state = await installViewer("checkout");
  writeCheckoutLedger(state, [checkoutRow(1)]);

  const args = { clientRequestId: "checkout-bad-cursor", cursor: "not-a-cursor" };
  await expect(viewerMcpBindings().deployment_status(args)).rejects.toMatchObject({
    message: "deployment list cursor is invalid", details: { status: 400 },
  });
  expect(await service().callTool("deployment_status", args)).toMatchObject({
    ok: true, cursorReset: true, deployments: [{ deploymentId: "checkout-1" }],
  });
});

test("a checkout install's named lookup keeps answering from its ledger", async () => {
  const state = await installViewer("checkout");
  const rows = [1, 2].map(checkoutRow);
  writeCheckoutLedger(state, rows);

  expect(await viewerMcpBindings().deployment_status({ clientRequestId: "checkout-named", deploymentId: "checkout-2", compact: true }))
    .toEqual({ deploymentId: "checkout-2", deployment: expect.objectContaining({ deploymentId: "checkout-2", phase: "succeeded" }) });
});

test("named and listed compact native receipts preserve serving success and the separate work verdict", async () => {
  const state = await installViewer("checkout");
  const row = checkoutRow(1);
  row.protectedWork = { state: "needs_decision", owed: 0, givenUp: 1, recovered: 2, cutAt: row.createdAt,
    deadlineAt: row.updatedAt, settledAt: row.updatedAt, inventory: "self-update/protected-work/checkout-1.json",
    items: [{ conversationId: "conversation_owed", hostKey: "codex:owed", stage: null, state: "given_up",
      owner: "structured startup", reason: "Provider at worker.example.invalid refused the private project notes" }] };
  writeCheckoutLedger(state, [row]);
  const bindings = viewerMcpBindings();
  const expected = { deploymentId: row.deploymentId, phase: "succeeded", terminal: true, protectedWork: {
    ...row.protectedWork, items: [{ ...row.protectedWork.items[0], reason: "The interruption continuation failed" }] } };
  expect(await bindings.deployment_status({ deploymentId: row.deploymentId, compact: true, clientRequestId: "work-named" }))
    .toMatchObject({ deployment: expected });
  expect(await bindings.deployment_status({ compact: true, clientRequestId: "work-list" }))
    .toMatchObject({ deployments: [expected] });
});

test("an unreadable checkout ledger is named as unavailable, never as malformed pagination", async () => {
  const state = await installViewer("checkout");
  fs.writeFileSync(path.join(state, "self-update", "deployments.json"), "{ torn");

  const answer = await service().callTool("deployment_status", { clientRequestId: "checkout-unreadable", compact: true, limit: 3 }) as Record<string, unknown>;
  expect(answer).toMatchObject({ ok: false, details: { status: 503 } });
  expect(String(answer.error)).not.toContain("malformed");
});

/* The managed install reads its runtime host. The host's own pages already
   carried both fields; these hold that shape through the whole chain. */
test("a managed install passes the host's empty, continued and terminal pages through unchanged", async () => {
  await installViewer("managed");
  const rows = [3, 2, 1].map(index => summary(checkoutRow(index)));
  const next = viewerDeploymentListCursor(Date.parse(rows[1]!.startedAt), rows[1]!.deploymentId);
  const pages: Record<string, { deployments: unknown[]; nextCursor: string | null; hasMore: boolean }> = {
    "": { deployments: rows.slice(0, 2), nextCursor: next, hasMore: true },
    [next]: { deployments: rows.slice(2), nextCursor: null, hasMore: false },
    "empty": { deployments: [], nextCursor: null, hasMore: false },
  };
  const lists = await serveRuntimeHost((method, params) => method === "viewer-deployment-list"
    ? { ok: true, result: params.limit === 9 ? pages.empty : pages[String(params.cursor ?? "")] }
    : { ok: false, error: "runtime request method is unsupported" });
  const bindings = viewerMcpBindings();

  expect(await bindings.deployment_status({ clientRequestId: "managed-1", compact: true, limit: 2 }))
    .toMatchObject({ count: 2, deployments: rows.slice(0, 2), nextCursor: next, hasMore: true });
  expect(await bindings.deployment_status({ clientRequestId: "managed-2", compact: true, limit: 2, cursor: next }))
    .toMatchObject({ count: 1, deployments: rows.slice(2), nextCursor: null, hasMore: false });
  expect(await bindings.deployment_status({ clientRequestId: "managed-empty", compact: true, limit: 9 }))
    .toMatchObject({ count: 0, deployments: [], nextCursor: null, hasMore: false });
  expect(lists).toEqual([{ limit: 2, compact: true }, { limit: 2, cursor: next, compact: true }, { limit: 9, compact: true }]);
});

test("a runtime host without deployments says so in plain words on a named lookup", async () => {
  await installViewer("unsupported");
  await serveRuntimeHost(() => ({ ok: false, error: "viewer deployments are disabled" }));

  const answer = await service().callTool("deployment_status", { clientRequestId: "named-disabled", deploymentId: "deployment_1" });
  expect(answer).toMatchObject({ ok: false, error: "viewer deployments are disabled", details: { status: 503 } });
});

test("an absent runtime plane and an unreachable host are named, never read as malformed pagination", async () => {
  await installViewer("managed");
  process.env.LLV_RUNTIME_EVENTS = "0";
  expect(await service().callTool("deployment_status", { clientRequestId: "plane-absent", compact: true, limit: 3 }))
    .toMatchObject({ ok: false, error: "runtime events are disabled", details: { code: RUNTIME_PLANE_ABSENT, status: 503 } });

  delete process.env.LLV_RUNTIME_EVENTS;
  await serveRuntimeHost(() => ({ ok: false, error: "runtime host is unavailable" }));
  expect(await service().callTool("deployment_status", { clientRequestId: "host-unavailable", compact: true, limit: 3 }))
    .toMatchObject({ ok: false, error: "runtime host is unavailable", details: { status: 503 } });
});

/* The answer a checkout Viewer at 2fda8a4e still gives while a newer MCP
   server reads it: a terminal page that names no cursor and omits hasMore. */
test("a Viewer page with a null cursor and no hasMore reads as a terminal page", async () => {
  const row = { deploymentId: "checkout-legacy", phase: "succeeded", revision: "a".repeat(40) };
  const control: ViewerControlDependencies = {
    async get() { return { count: 1, deployments: [row], nextCursor: null }; },
    async post() { throw new Error("unexpected write"); },
  };
  expect(await viewerMcpBindings(undefined, control).deployment_status({ clientRequestId: "legacy-terminal", limit: 3 }))
    .toEqual({ count: 1, deployments: [row], nextCursor: null, hasMore: false });
});

test("a Viewer page whose hasMore contradicts its cursor is still refused", async () => {
  const control: ViewerControlDependencies = {
    async get() { return { count: 0, deployments: [], nextCursor: "next", hasMore: false }; },
    async post() { throw new Error("unexpected write"); },
  };
  await expect(viewerMcpBindings(undefined, control).deployment_status({ clientRequestId: "contradiction" }))
    .rejects.toThrow("malformed deployment pagination");
});

/* That same Viewer ignores a cursor and answers page one again in the same
   shape, so a continuation read from it is refused instead of repeating rows. */
test("a continuation answered with a null cursor and no hasMore is refused as unavailable pagination", async () => {
  const rows = [3, 2].map(index => checkoutRow(index));
  const requested: string[] = [];
  const control: ViewerControlDependencies = {
    async get(route) { requested.push(route); return { count: 2, deployments: rows, nextCursor: null }; },
    async post() { throw new Error("unexpected write"); },
  };
  const cursor = viewerDeploymentListCursor(Date.parse(rows[1]!.createdAt), rows[1]!.deploymentId);

  await expect(viewerMcpBindings(undefined, control).deployment_status({ clientRequestId: "legacy-continuation", limit: 2, cursor }))
    .rejects.toThrow("pagination is unavailable");
  expect(requested).toEqual([`/api/runtime/deployments?limit=2&cursor=${encodeURIComponent(cursor)}`]);
});

test("a continuation answered with an explicit terminal page still reads as the last page", async () => {
  const row = checkoutRow(1);
  const control: ViewerControlDependencies = {
    async get() { return { count: 1, deployments: [row], nextCursor: null, hasMore: false }; },
    async post() { throw new Error("unexpected write"); },
  };
  const cursor = viewerDeploymentListCursor(Date.parse(checkoutRow(2).createdAt), "checkout-2");

  expect(await viewerMcpBindings(undefined, control).deployment_status({ clientRequestId: "modern-terminal", limit: 2, cursor }))
    .toEqual({ count: 1, deployments: [row], nextCursor: null, hasMore: false });
});

test("only the serving project seat and operator can close deployment rows from a named receipt", async () => {
  const dir = path.join(await installViewer("checkout"), "self-update");
  const row = checkoutRow(1);
  const { deploymentId } = row;
  const deadlineAt = new Date(Date.parse(row.createdAt) + PROTECTED_WORK_BUDGET_MS).toISOString();
  const dead = { ...captureProcessIdentity(process.pid), pid: 0x7fffffff, startIdentity: null };
  const verdict = saveObservation(dir, deploymentId, {
    deploymentId, cutAt: row.createdAt, deadlineAt, settledAt: deadlineAt, generation: "first",
    rows: (["owed", "given_up"] as const).map((state, index) => ({
      state, reason: "Continuation still owed", owner: "structured startup", obligationId: null, stage: null,
      hostKey: `codex:worker-${index}`, conversationId: `conversation_worker_${index}`, process: dead,
      turnRef: null, claimEpoch: 1, watching: false,
    })),
  });
  // Receipts written before this action have no row ids.
  for (const item of verdict.items) delete item.rowId;
  fs.writeFileSync(compactFile(dir, deploymentId), JSON.stringify(verdict));
  saveCheckoutDeployment(dir, { ...row, protectedWork: verdict });
  const seat: CallerAttribution = { kind: "manager", conversationId: "conversation_seat", role: "orchestrator" };
  let caller = seat;
  let project = "repo-viewer";
  const dependencies = {
    callerAttribution: () => caller, authorizedSeats: () => [
      { conversationId: seat.conversationId, path: null, project: "repo-viewer" },
      { conversationId: "conversation_other", path: null, project: "repo-other" },
    ],
    viewerProjects: () => ["repo-viewer"], callerProject: () => project,
  } as unknown as ViewerMcpDomainDependencies;
  const bindings = viewerMcpBindings(undefined, undefined, dependencies);
  const receipts = new MemoryMcpReceiptStore();
  const claim = receipts.claim.bind(receipts);
  let withdraw = false;
  receipts.claim = (...args) => {
    const receipt = claim(...args);
    if (withdraw) caller = { ...caller, kind: "agent" };
    return receipt;
  };
  const tools = createMcpToolService(bindings, receipts);
  const status = await tools.callTool("deployment_status", { deploymentId, compact: true });
  expect(status).toMatchObject({ ok: true, deployment: { protectedWork: { state: "needs_decision" } } });
  const items = (status as unknown as { deployment: ViewerDeploymentStatus }).deployment.protectedWork!.items;
  const request = { deploymentId, rowId: items[0].rowId, reason: "Retried by hand", clientRequestId: "decision-one" };
  const close = (args: Record<string, unknown>) => tools.callTool("close_deployment_work", args);
  for (const denied of [
    { ...seat, kind: "agent" as const }, { ...seat, kind: "unidentified" as const },
    { ...seat, via: { deputy: "conversation_deputy" } }, { ...seat, conversationId: "conversation_other" },
  ]) {
    caller = denied;
    project = caller.conversationId === "conversation_other" ? "repo-other" : "repo-viewer";
    expect(await close({ ...request, writer: { kind: "operator" } })).toMatchObject({ ok: false });
  }
  caller = seat;
  expect(await close(request)).toMatchObject({ ok: false });
  project = "repo-viewer";
  expect(await close({ ...request, reason: "   ", clientRequestId: "missing" })).toMatchObject({ ok: false });
  expect(readInventory(dir, deploymentId).rows.map(item => item.state)).toEqual(["owed", "given_up"]);
  const operator: CallerAttribution = { kind: "gateway", conversationId: "conversation_root", role: null };
  for (const authorized of [operator, seat]) {
    caller = authorized;
    withdraw = true;
    const refusal = await close({ ...request, clientRequestId: `withdraw-${caller.kind}` });
    expect(refusal).toMatchObject({ ok: false, code: "deployment_work_refused" });
    expect(readInventory(dir, deploymentId).rows[0].state).toBe("owed");
  }
  withdraw = false;
  caller = seat;
  expect(await close(request)).toMatchObject({ ok: true, state: "closed", reason: request.reason });
  expect(await close(request)).toMatchObject({ ok: true, replayed: true });
  caller = { ...seat, kind: "agent" };
  expect(await close(request)).toMatchObject({ ok: false });
  caller = operator;
  const second = { ...request, rowId: items[1].rowId, clientRequestId: "decision-two" };
  expect(await close(second)).toMatchObject({ ok: true });
  withdraw = true;
  const replay = await close(second);
  expect(replay).toMatchObject({ ok: false, code: "deployment_work_refused" });
  expect(replay).not.toHaveProperty("closedAt");
  expect(readInventory(dir, deploymentId).rows.map(item => item.closure?.writer.kind)).toEqual(["seat", "operator"]);
  const expected = { phase: "succeeded", protectedWork: { state: "closed", closed: 2, recovered: 0, owed: 0, givenUp: 0 } };
  expect(await bindings.deployment_status({ deploymentId })).toMatchObject({ deployment: expected });
  expect(await bindings.deployment_status({ compact: true })).toMatchObject({ deployments: [expected] });
});
