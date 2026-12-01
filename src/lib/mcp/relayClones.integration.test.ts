import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { NextRequest } from "next/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { POST as cloneControl } from "@/app/api/external-relay/clone-requests/route";
import { POST as createRoute } from "@/app/api/external-relay/relays/[id]/clone-requests/route";
import { DELETE, GET, PATCH } from "@/app/api/external-relay/relays/[id]/clone-requests/[requestId]/route";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { matchesOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { startTestRelay } from "@/lib/externalRelay/testRelay";
import { runExternalRelayClonePass } from "@/lib/externalRelay/poller";
import { readRelayStore, updateRelayStore } from "@/lib/externalRelay/store";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { projectForCwd } from "@/lib/scanner/describe";

import { handleMcpHttpRequest, setMcpHttpDependenciesForTests } from "./http";
import { createProductionViewerMcpService, type McpToolResult } from "./server";

const AT = "2026-10-11T11:00:00.000Z";
const EXPIRES = "2099-01-01T00:10:00.000Z";
const REQUEST = ["11111111", "2222", "4333", "8444", "555555555555"].join("-");
const CREATE_URL = "https://t.me/newbot/manager_bot/night_owl_bot";
const REQUEST_WIRE = { request_id: REQUEST, create_url: CREATE_URL, expires_at: EXPIRES, status: "pending" as const };
const COLLECTION = "/api/external-relay/relays/celestia/clone-requests";
const TARGET = { target_id: "new", name: "Confirmed Name", answered_by: "service", fallback: "service" };
const startedReply = z.strictObject({ request_id: z.string(), create_url: z.string(), expires_at: z.string(), status: z.literal("pending") });
const pendingReply = z.strictObject({ request_id: z.string(), create_url: z.string(), expires_at: z.string(), status: z.literal("pending") });
const createdReply = z.strictObject({ request_id: z.string(), create_url: z.string(), expires_at: z.string(), status: z.literal("created"), target_id: z.string(), username: z.string() });
const rateLimitedReply = z.strictObject({ error: z.strictObject({ code: z.literal("rate_limited"), message: z.string(), retry_after_s: z.number().int().positive() }) });
const photoUpload = z.strictObject({ photo: z.strictObject({ kind: z.literal("jpeg"), data: z.string().min(1) }) });
const targetReply = z.strictObject({ target_id: z.string(), name: z.string(), answered_by: z.string(), fallback: z.string() });
const targetsReply = z.strictObject({ targets: z.array(targetReply) });

type Transport = "http" | "stdio";

afterEach(() => {
  setMcpHttpDependenciesForTests(null);
  closeAgentRegistryForTests();
});

async function fixture(transport: Transport) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "clone-mcp-"));
  const home = process.env.HOME!;
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(temp, "state");
  const handoff = path.join(home, "handoff");
  await mkdir(handoff, { recursive: true });
  const root = await mkdtemp(path.join(handoff, "clone-"));
  await mkdir(root, { recursive: true });
  const image = await sharp({ create: { width: 7, height: 5, channels: 3, background: "green" } }).png().toBuffer();
  const inside = path.join(root, "owl.png");
  const outside = path.join(temp, "outside.png");
  const unreadable = path.join(root, "broken.png");
  const escaped = path.join(root, "escaped.png");
  await writeFile(inside, image);
  await writeFile(outside, image);
  await writeFile(unreadable, "broken");
  await symlink(outside, escaped);
  const registry = agentRegistry();
  const project = projectForCwd(temp)!;
  const launch = async (label: string, suffix: string, workspace?: { workspaceId: string; memberId: string }) => {
    const receipt = registry.beginSpawn("codex", temp, { title: label, cwd: temp, ...(workspace ? { workspace } : {}) });
    const capability = registry.rotateSpawnCapabilityForReceipt(receipt.launchId);
    const sessionId = ["66666666", "7777", "4888", "8999", suffix].join("-");
    const artifactPath = path.join(temp, `${label}.jsonl`);
    await writeFile(artifactPath, "{}\n");
    const result = registry.settleSpawn(receipt.launchId, {
      key: { engine: "codex", sessionId }, artifactPath, cwd: temp, accountId: null,
      host: null, status: "unhosted", claimEpoch: 0, claimOwner: null, pendingAction: null,
    });
    if (result.kind !== "settled") throw new Error(`fixture settlement: ${result.kind}`);
    const conversationId = registry.conversationIdForSpawnCapabilityDigest(spawnCapabilityDigest(capability))!;
    return { conversationId, capability, artifactPath };
  };
  const seat = await launch("seat", "000000000001");
  const worker = await launch("worker", "000000000002");
  const workspaceSeat = await launch("workspace-seat", "000000000003", { workspaceId: "workspace-fixture", memberId: "member-fixture" });
  const designate = (actor: typeof seat, clientRequestId: string) => {
    beginOrchestratorSeatIntent({ project, clientRequestId, mandate: "Coordinate the project", mode: "spawn", now: AT });
    const result = completeOrchestratorSeatIntent({
      project, clientRequestId, conversationId: actor.conversationId, path: actor.artifactPath,
      now: AT, preparedAuthCredentialBaseline: null,
    });
    expect(result.kind).toBe("activated");
  };
  designate(seat, "designate-fixture-seat");

  const wire: { method: string; url: string; body: unknown }[] = [];
  let status = "pending";
  let limited = false;
  let createdOnDelete = false;
  const relay = await startTestRelay((req, body) => {
    wire.push({ method: req.method!, url: req.url!, body });
    if (req.url === "/v1/clone-requests" && req.method === "POST") {
      expect(body).toEqual({ name: "Night Owl", username: "night_owl_bot", photo: null });
      if (limited) {
        const reply = rateLimitedReply.parse({ error: { code: "rate_limited", message: "Daily clone limit reached", retry_after_s: 120 } });
        return { status: 429, body: reply, headers: { "Retry-After": "120" } };
      }
      return { status: 201, body: startedReply.parse(REQUEST_WIRE) };
    }
    if (req.url === `/v1/clone-requests/${REQUEST}`) {
      if (req.method === "DELETE") {
        status = createdOnDelete ? "created" : "expired";
        return { status: 204 };
      }
      if (req.method === "PATCH") {
        photoUpload.parse(body);
        return { body: pendingReply.parse({ ...REQUEST_WIRE, status: "pending" }) };
      }
      return { body: status === "created"
        ? createdReply.parse({ ...REQUEST_WIRE, status: "created", target_id: "new", username: "confirmed_name_bot" })
        : pendingReply.parse({ ...REQUEST_WIRE, status: "pending" }) };
    }
    if (req.method === "GET" && req.url === "/v1/targets") return { body: targetsReply.parse({ targets: [TARGET] }) };
    if (req.method === "PATCH" && req.url === "/v1/targets/new") return { body: targetReply.parse({ ...TARGET, answered_by: "install" }) };
    return { status: 404, body: { error: { code: "unexpected_call" } } };
  });
  updateRelayStore(store => ({
    ...store,
    relays: [{
      id: "celestia", name: "Celestia", origin: relay.origin, api_base: `${relay.origin}/v1`, description: "",
      credential: ["relay", "fixture", "value"].join("-"), pairedAt: AT, paused: false, features: ["clone_create"],
      owner: { namespace: "telegram", id: "private-pairing-owner", display_name: "Private Display", handle: "@private_handle" },
      limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
      targets: [{
        id: "existing", name: "Existing clone", username: "existing_bot", active: true, answered_by: "service", fallback: "service",
        enabled: false, engine: "codex-cloud", model: "gpt-6.1-sol", effort: null, project: null, concurrency: 1, hardCapMinutes: 30,
      }],
    }],
  }));
  const clients: Client[] = [];
  const previous = process.env.LLV_VIEWER_CONTROL_URL;
  const viewer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: input => {
      const request = new NextRequest(input);
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/mcp") return handleMcpHttpRequest(request);
      if (pathname === "/api/external-relay/clone-requests") return cloneControl(request);
      if (pathname === COLLECTION) return createRoute(request, { params: Promise.resolve({ id: "celestia" }) });
      if (pathname === `${COLLECTION}/${REQUEST}`) {
        const handle = { GET, PATCH, DELETE }[request.method as "GET" | "PATCH" | "DELETE"];
        return handle(request, { params: Promise.resolve({ id: "celestia", requestId: REQUEST }) });
      }
      return new Response(null, { status: 404 });
    },
  });
  process.env.LLV_VIEWER_CONTROL_URL = viewer.url.origin;
  const service = createProductionViewerMcpService(false, false, true);
  setMcpHttpDependenciesForTests({
    service: () => service,
    conversationForCapability: value => matchesOperatorSpawnCapability(value) ? "operator"
      : registry.conversationIdForSpawnCapabilityDigest(spawnCapabilityDigest(value)),
  });
  return {
    viewer, wire, inside, outside, unreadable, escaped, seat, worker, workspaceSeat,
    created: () => { status = "created"; },
    createdOnDelete: () => { createdOnDelete = true; },
    limit: () => { limited = true; },
    replaceSeat: () => designate(worker, "designate-fixture-successor"),
    designateWorkspaceSeat: () => designate(workspaceSeat, "designate-workspace-fixture-seat"),
    async client(capability: string) {
      const client = new Client({ name: "clone-sdk-fixture", version: "1.0.0" });
      clients.push(client);
      if (transport === "stdio") {
        await client.connect(new StdioClientTransport({
          command: process.execPath, args: ["src/lib/mcp/entry.ts"], stderr: "pipe",
          env: { ...process.env as Record<string, string>, LLV_SPAWN_CAPABILITY: capability },
        }));
      } else {
        await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", viewer.url), {
          requestInit: { headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability } },
        }));
      }
      return async (args: Record<string, unknown>) => {
        const result = await client.callTool({ name: "relay_clones", arguments: args });
        return JSON.parse((result.content as { text: string }[])[0]!.text) as McpToolResult;
      };
    },
    close: async () => {
      await Promise.all(clients.map(client => client.close()));
      viewer.stop(true);
      await relay.close();
      if (previous === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
      else process.env.LLV_VIEWER_CONTROL_URL = previous;
      closeAgentRegistryForTests();
      if (previousState === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previousState;
      await Promise.all([temp, root].map(directory => rm(directory, { recursive: true, force: true })));
    },
  };
}

test.each(["http", "stdio"] as const)("SDK %s creates and attaches a PNG; one poll pass completes setup without status", async transport => {
  const f = await fixture(transport);
  try {
    const call = await f.client(f.seat.capability);
    const create = { action: "create", name: "Night Owl", clientRequestId: "create-owl" };
    expect(await call(create)).toMatchObject({ ok: true, requestId: REQUEST, createUrl: CREATE_URL, expiresAt: EXPIRES });
    expect(await call(create)).toMatchObject({ ok: true, replayed: true, requestId: REQUEST });
    expect(await call({ action: "set_photo", requestId: REQUEST, file: f.inside, clientRequestId: "owl-portrait" }))
      .toMatchObject({ ok: true, requestId: REQUEST, status: "pending" });
    expect(readRelayStore().relays[0]?.cloneRequest?.photo?.preview).toStartWith("data:image/jpeg;base64,");
    f.created();
    await runExternalRelayClonePass();
    expect(readRelayStore().relays[0]).toMatchObject({
      targets: [expect.objectContaining({ id: "new", engine: "codex-cloud", model: "gpt-6.1-sol", answered_by: "install" })],
      cloneResult: { status: "created", request_id: REQUEST },
    });
    expect(readRelayStore().relays[0]?.cloneCreated).toBeUndefined();
    expect(readRelayStore().relays[0]?.cloneRequest).toBeUndefined();
    expect(f.wire.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "POST /v1/clone-requests", `PATCH /v1/clone-requests/${REQUEST}`, `GET /v1/clone-requests/${REQUEST}`,
      "GET /v1/targets", "PATCH /v1/targets/new",
    ]);
    expect(f.wire[0]?.body).toEqual({ name: "Night Owl", username: "night_owl_bot", photo: null });
    const { photo } = photoUpload.parse(f.wire[1]!.body);
    expect(photo.kind).toBe("jpeg");
    expect(await sharp(Buffer.from(photo.data, "base64")).metadata()).toMatchObject({ format: "jpeg", width: 640, height: 640 });
    expect(f.wire[4]?.body).toEqual({ answered_by: "install" });
  } finally { await f.close(); }
}, 30_000);

test.each(["http", "stdio"] as const)("SDK %s cancel reconciles a confirmation and completes setup without a status action", async transport => {
  const f = await fixture(transport);
  try {
    const seat = await f.client(f.seat.capability);
    expect(await seat({ action: "create", name: "Night Owl", clientRequestId: "cancel-race-create" }))
      .toMatchObject({ ok: true, requestId: REQUEST });
    f.createdOnDelete();
    expect(await seat({ action: "cancel", requestId: REQUEST, clientRequestId: "cancel-race" })).toMatchObject({
      ok: true, cancelled: false, status: { status: "created", target_id: "new" },
    });
    expect(readRelayStore().relays[0]).toMatchObject({
      targets: [expect.objectContaining({ id: "new", engine: "codex-cloud", model: "gpt-6.1-sol", answered_by: "install" })],
      cloneResult: { status: "created", request_id: REQUEST },
    });
    expect(f.wire.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "POST /v1/clone-requests", `DELETE /v1/clone-requests/${REQUEST}`, `GET /v1/clone-requests/${REQUEST}`,
      "GET /v1/targets", "PATCH /v1/targets/new",
    ]);
  } finally { await f.close(); }
}, 30_000);

test.each(["http", "stdio"] as const)("SDK %s enforces live seats, open request ownership, rate limits and document roots", async transport => {
  const f = await fixture(transport);
  try {
    const worker = await f.client(f.worker.capability);
    expect(await worker({ action: "create", clientRequestId: "worker-create" }))
      .toMatchObject({ ok: false, code: "relay_clones_refused" });
    const headers = { origin: f.viewer.url.origin, [VIEWER_SPAWN_CAPABILITY_HEADER]: f.worker.capability, "content-type": "application/json" };
    for (const [url, method, body] of [
      [COLLECTION, "POST", {}], [`${COLLECTION}/${REQUEST}`, "PATCH", { file: f.inside }],
      [`${COLLECTION}/${REQUEST}`, "GET", undefined], [`${COLLECTION}/${REQUEST}`, "DELETE", undefined],
    ] as const) {
      const response = await fetch(new URL(url, f.viewer.url), { method, headers, body: body && JSON.stringify(body) });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "relay_clones_refused" });
    }
    expect(f.wire).toEqual([]);

    const seat = await f.client(f.seat.capability);
    const list = await seat({ action: "list" });
    expect(list).toMatchObject({ ok: true, relays: [{
      relayId: "celestia", name: "Celestia", create: { available: true },
      clones: [{ clone: "existing", name: "Existing clone", username: "existing_bot", active: true, switchedOn: false, answeredBy: "service", reportsFor: [] }],
    }] });
    expect(JSON.stringify(list)).not.toMatch(/private|owner|chat_?id|credential/i);
    const create = { action: "create", name: "Night Owl", clientRequestId: "seat-create" };
    expect(await seat({ ...create, name: "Night\u0085Owl", clientRequestId: "c1-control-name" }))
      .toMatchObject({ ok: false, code: "refused_here" });
    expect(f.wire).toEqual([]);
    expect(await seat(create)).toMatchObject({ ok: true, requestId: REQUEST });
    const open = readRelayStore().relays[0]?.cloneRequest;
    expect(await seat({ ...create, clientRequestId: "duplicate-create" })).toMatchObject({
      ok: false, code: "clone_request_open", details: { open: { requestId: REQUEST, name: "Night Owl" } },
    });
    expect(readRelayStore().relays[0]?.cloneRequest).toEqual(open);
    for (const [file, code, clientRequestId] of [
      [f.outside, "photo_outside_roots", "outside"], [f.escaped, "photo_outside_roots", "symlink"],
      [f.unreadable, "photo_unreadable", "broken-png"],
    ] as const) {
      expect(await seat({ action: "set_photo", requestId: REQUEST, file, clientRequestId })).toMatchObject({ ok: false, code });
    }
    expect(f.wire).toHaveLength(1);
    expect(await seat({ action: "cancel", requestId: REQUEST, clientRequestId: "cancel-owl" })).toMatchObject({ ok: true, cancelled: true });
    expect(readRelayStore().relays[0]?.cloneRequest).toBeUndefined();
    expect(readRelayStore().relays[0]?.cloneResult).toBeUndefined();
    f.limit();
    expect(await seat({ ...create, clientRequestId: "rate-limited" })).toMatchObject({
      ok: false, code: "clone_daily_limit", details: { retryAfterSeconds: 120 },
    });
    f.replaceSeat();
    expect(await seat(create)).toMatchObject({ ok: false, code: "relay_clones_refused" });
    f.designateWorkspaceSeat();
    const scoped = await fetch(new URL(COLLECTION, f.viewer.url), {
      method: "POST", headers: { ...headers, [VIEWER_SPAWN_CAPABILITY_HEADER]: f.workspaceSeat.capability }, body: "{}",
    });
    expect(scoped.status).toBe(403);
    expect(await scoped.json()).toMatchObject({ error: "relay_clones_refused" });
    expect(f.wire.map(({ method }) => method)).toEqual(["POST", "DELETE", "GET", "POST"]);
  } finally { await f.close(); }
}, 30_000);
