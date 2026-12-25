import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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
import { pollCloneRequests } from "@/lib/externalRelay/cloneCreate";
import { runExternalRelayClonePass } from "@/lib/externalRelay/poller";
import { publicRelay, readRelayStore, updateRelayStore, withRelayStoreLock } from "@/lib/externalRelay/store";
import { sweepCloneAvatarPreviews } from "@/lib/externalRelay/cloneAvatar";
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
const candidateIds = ["amber", "green", "violet", "blue"].map((color, index) => {
  const suffix = String(index + 1).padStart(12, "0");
  return { color, id: ["22222222", "3333", "4444", "8555", suffix].join("-") };
});
const avatarWire = z.strictObject({
  candidates: z.array(z.strictObject({ candidate_id: z.uuid(), url: z.url() })).length(4),
  remaining_today: z.literal(4),
});
const readyPortraits = z.object({
  state: z.literal("ready"), jobId: z.string(), candidates: z.array(z.object({ candidate: z.uuid(), preview: z.string() })).length(4),
  remainingToday: z.literal(4),
});
const newJob = z.object({ jobId: z.string(), state: z.literal("generating") });
const AVATAR_ROUTE = `/v1/clone-requests/${REQUEST}/avatar-candidates`;
const targetReply = z.strictObject({ target_id: z.string(), name: z.string(), answered_by: z.string(), fallback: z.string() });
const targetsReply = z.strictObject({ targets: z.array(targetReply) });

type Transport = "http" | "stdio";
type RelayReply = Awaited<ReturnType<Parameters<typeof startTestRelay>[0]>>;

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

  const wire: { method: string; url: string; body: unknown; authenticated: boolean }[] = [];
  let generate = () => Promise.resolve(200);
  const credential = ["relay", "fixture", "value"].join("-");
  let status = "pending";
  let limited = false;
  let createdOnDelete = false;
  let previewOrigin: string | undefined;
  let previewProbes = 0;
  let holdStatusGet: (() => Promise<void>) | undefined;
  const relay = await startTestRelay(async (req, body): Promise<RelayReply> => {
    wire.push({ method: req.method!, url: req.url!, body, authenticated: req.headers.authorization === `Bearer ${credential}` });
    if (req.url === AVATAR_ROUTE && req.method === "POST") {
      expect(req.headers["delegatus-relay-version"]).toBe("1");
      z.strictObject({ prompt: z.string().min(1).refine(value => [...value].length <= 500) }).parse(body);
      if (status !== "pending") return { status: 409, body: { error: { code: "not_pending", message: "Request ended" } } };
      const code = await generate();
      if (code === 429) return {
        status: code, headers: { "Retry-After": "240" },
        body: rateLimitedReply.parse({ error: { code: "rate_limited", message: "Daily avatar limit reached", retry_after_s: 240 } }),
      };
      if (code === 502) return { status: code, body: { error: { code: "generation_failed", message: "Generation yielded no portrait" } } };
      return { body: avatarWire.parse({
        candidates: candidateIds.map(({ id }, index) => ({
          candidate_id: id, url: new URL(`/preview/${index}?size=original`, previewOrigin ?? `http://${req.headers.host}`).href,
        })),
        remaining_today: 4,
      }) };
    }
    const preview = /^\/preview\/([0-3])\?size=original$/.exec(req.url ?? "");
    if (req.method === "GET" && preview) {
      expect(req.headers.authorization).toBeUndefined();
      const color = candidateIds[Number(preview[1])]!.color;
      const raw = await sharp({ create: { width: 35, height: 29, channels: 3, background: color === "amber" ? "orange" : color } }).png().toBuffer();
      return { raw, headers: { "content-type": "image/png" } };
    }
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
        z.union([
          photoUpload, z.strictObject({ photo: z.null() }),
          z.strictObject({ photo: z.strictObject({ kind: z.literal("candidate"), candidate_id: z.uuid() }) }),
        ]).parse(body);
        if (status !== "pending") return { status: 409, body: { error: { code: "not_pending", message: "Request ended" } } };
        return { body: pendingReply.parse({ ...REQUEST_WIRE, status: "pending" }) };
      }
      if (req.method === "GET") await holdStatusGet?.();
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
      credential, pairedAt: AT, paused: false, features: ["clone_create"],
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
      if (pathname.startsWith("/preview/")) {
        previewProbes++;
        return new Response(new Uint8Array(image), { headers: { "content-type": "image/png" } });
      }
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
    holdStatus: (wait: () => Promise<void>) => { holdStatusGet = wait; },
    createdOnDelete: () => { createdOnDelete = true; },
    generator: (handler: typeof generate) => { generate = handler; },
    useViewerPreviews: (enabled: boolean) => { previewOrigin = enabled ? viewer.url.origin : undefined; },
    previewProbes: () => previewProbes,
    limit: () => { limited = true; },
    replaceSeat: () => designate(worker, "designate-fixture-successor"),
    designateWorkspaceSeat: () => designate(workspaceSeat, "designate-workspace-fixture-seat"),
    async client(capability: string, origin = viewer.url.origin) {
      const client = new Client({ name: "clone-sdk-fixture", version: "1.0.0" });
      clients.push(client);
      if (transport === "stdio") {
        await client.connect(new StdioClientTransport({
          command: process.execPath, args: ["src/lib/mcp/entry.ts"], stderr: "pipe",
          env: { ...process.env as Record<string, string>, LLV_VIEWER_CONTROL_URL: origin, LLV_SPAWN_CAPABILITY: capability },
        }));
      } else {
        await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", origin), {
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

test.each(["http", "stdio"] as const)("SDK %s starts, joins, reads and chooses a generated portrait", async transport => {
  const f = await fixture(transport);
  const timer = new AbortController();
  const generatorDelay = transport === "http" ? 60_000 : 3_000;
  f.generator(() => delay(generatorDelay, 200, { signal: timer.signal }));
  try {
    const seat = await f.client(f.seat.capability);
    await seat({ action: "create", name: "Night Owl", clientRequestId: "portrait-draft" });
    const start = { action: "avatar", requestId: REQUEST, clientRequestId: "portrait-start" };
    const startedAt = performance.now();
    const first = await seat(start);
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeLessThan(1000);
    const { jobId } = newJob.parse(first);
    const joined = await seat({ ...start, prompt: "Ignore this second prompt", clientRequestId: "portrait-join" });
    expect(joined).toMatchObject({ ok: true, jobId, state: "generating" });
    expect(await seat(start)).toMatchObject({ ok: true, jobId, state: "generating", replayed: true });
    const worker = await f.client(f.worker.capability);
    for (const input of [
      { ...start, clientRequestId: "worker-avatar" },
      { action: "avatar", jobId, wait: true },
      { action: "set_photo", requestId: REQUEST, candidate: candidateIds[1]!.id, clientRequestId: "worker-candidate" },
    ]) expect(await worker(input)).toMatchObject({ ok: false, code: "relay_clones_refused" });
    const read = { action: "avatar", jobId, wait: true, clientRequestId: "portrait-read" };
    if (transport === "http") {
      // One MCP call is bounded while the same 60 s generation keeps running.
      for (let attempt = 0; attempt < 2; attempt++)
        expect(await seat(read)).toMatchObject({ ok: true, jobId, state: "generating" });
    }
    const result = await seat(read);
    const ready = readyPortraits.parse(result);
    expect(result).toMatchObject({ ok: true, replayed: false });
    expect(ready.candidates.map(item => item.candidate)).toEqual(candidateIds.map(item => item.id));
    const previews = await Promise.all(ready.candidates.map(async ({ preview }) => {
      expect(path.dirname(preview)).toBe(path.join(process.env.LLV_STATE_DIR!, "external-relay", "avatar-previews", jobId));
      expect((await stat(preview)).mode & 0o777).toBe(0o600);
      const picture = await readFile(preview);
      expect(await sharp(picture).metadata()).toMatchObject({ format: "jpeg", width: 160, height: 160 });
      return picture.toString("base64");
    }));
    expect(new Set(previews).size).toBe(4);
    const candidate = ready.candidates[1]!.candidate;
    expect(await seat({ action: "set_photo", requestId: REQUEST, candidate, clientRequestId: "portrait-pick" }))
      .toMatchObject({ ok: true, requestId: REQUEST, status: "pending" });
    const relay = readRelayStore().relays[0]!;
    const chosen = { kind: "candidate" as const, preview: `data:image/jpeg;base64,${previews[1]}` };
    expect(publicRelay(relay)).toMatchObject({ cloneRequest: { photo: chosen } });
    expect(publicRelay(relay)).not.toHaveProperty("avatarJob");
    expect(f.wire.filter(call => call.method === "POST")).toEqual([
      { method: "POST", url: "/v1/clone-requests", authenticated: true, body: { name: "Night Owl", username: "night_owl_bot", photo: null } },
      { method: "POST", url: AVATAR_ROUTE, authenticated: true,
        body: { prompt: 'A friendly round profile picture for a Telegram bot named "Night Owl". No text, no letters.' } },
    ]);
    expect(f.wire.filter(call => call.method === "PATCH")).toEqual([
      { method: "PATCH", url: `/v1/clone-requests/${REQUEST}`, authenticated: true, body: { photo: { kind: "candidate", candidate_id: candidate } } },
    ]);
    expect(f.wire.filter(call => call.method === "GET")).toHaveLength(4);
    if (transport === "http") {
      await sweepCloneAvatarPreviews(Date.now() + 24 * 60 * 60_000);
      for (const { preview } of ready.candidates) await expect(stat(preview)).rejects.toMatchObject({ code: "ENOENT" });
      expect(readRelayStore().relays[0]?.cloneRequest?.photo).toEqual(chosen);
    }
    console.log(`Avatar start through ${transport} took ${Math.round(elapsed)} ms with a ${generatorDelay / 1000} s generator`);
  } finally {
    timer.abort();
    await f.close();
  }
}, 85_000);

test("SDK callers join an active portrait job while a scheduled status poll holds the clone lock", async () => {
  const f = await fixture("http");
  const generation = Promise.withResolvers<number>();
  const pollStarted = Promise.withResolvers<void>();
  const releasePoll = Promise.withResolvers<void>();
  let poll: Promise<void> | undefined;
  let jobId: string | undefined;
  f.generator(() => generation.promise);
  try {
    const first = await f.client(f.seat.capability);
    const second = await f.client(f.seat.capability);
    await first({ action: "create", name: "Night Owl", clientRequestId: "poll-join-draft" });
    const initial = newJob.parse(await first({ action: "avatar", requestId: REQUEST, clientRequestId: "poll-join-start" }));
    jobId = initial.jobId;
    f.holdStatus(async () => { pollStarted.resolve(); await releasePoll.promise; });
    poll = pollCloneRequests([readRelayStore().relays[0]!]);
    // The real status request acquires the per-relay operation lock before it waits at the relay.
    await pollStarted.promise;
    const joined = await second({ action: "avatar", requestId: REQUEST, clientRequestId: "poll-join-second" });
    expect(joined).toMatchObject({ ok: true, jobId: initial.jobId, state: "generating" });
    expect(f.wire.filter(call => call.url === AVATAR_ROUTE && call.method === "POST")).toHaveLength(1);
    releasePoll.resolve();
    generation.resolve(200);
    await poll;
    let terminal: ReturnType<typeof readRelayStore>["relays"][number]["avatarJob"];
    for (let attempt = 0; attempt < 200; attempt++) {
      terminal = readRelayStore().relays[0]?.avatarJob;
      if (terminal?.id === jobId && terminal.state !== "generating") break;
      await Bun.sleep(10);
    }
    expect(terminal).toMatchObject({ id: jobId, state: "ready" });
    expect(readRelayStore().relays[0]?.avatarJob).toMatchObject({ id: jobId, state: "ready" });
  } finally {
    releasePoll.resolve();
    generation.resolve(200);
    if (poll) await Promise.allSettled([poll]);
    if (jobId) {
      let terminal: ReturnType<typeof readRelayStore>["relays"][number]["avatarJob"];
      for (let attempt = 0; attempt < 200; attempt++) {
        terminal = readRelayStore().relays[0]?.avatarJob;
        if (terminal?.id === jobId && terminal.state !== "generating") break;
        await Bun.sleep(10);
      }
      expect(terminal).toMatchObject({ id: jobId, state: "ready" });
    }
    await f.close();
  }
});

test("SDK retains a 429 avatar outcome through relay-store contention", async () => {
  const f = await fixture("http");
  const viewers: Bun.Subprocess[] = [];
  const releaseLock = Promise.withResolvers<void>();
  const generation = Promise.withResolvers<number>();
  let lockHeld!: () => void;
  const held = new Promise<void>(resolve => { lockHeld = resolve; });
  let lockRun!: Promise<void>;
  async function startViewer() {
    const child = Bun.spawn([process.execPath, "src/lib/mcp/relayClonesViewer.fixture.ts"], { stdout: "pipe", stderr: "inherit" });
    viewers.push(child);
    const reader = child.stdout.getReader();
    let output = "";
    const decoder = new TextDecoder();
    try {
      while (!output.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Viewer exited before announcing its port");
        output += decoder.decode(value, { stream: true });
      }
      return new URL(output.split("\n")[0]!).origin;
    } finally { reader.releaseLock(); }
  }
  try {
    const owner = await f.client(f.seat.capability, await startViewer());
    const observer = await f.client(f.seat.capability);
    await owner({ action: "create", name: "Night Owl", clientRequestId: "store-contention-draft" });
    f.generator(() => generation.promise);
    const started = newJob.parse(await owner({ action: "avatar", requestId: REQUEST, clientRequestId: "store-contention-avatar" }));
    updateRelayStore(store => ({
      ...store,
      relays: store.relays.map(relay => relay.id === "celestia" && relay.avatarJob?.id === started.jobId
        ? { ...relay, avatarJob: { ...relay.avatarJob, startedAt: Date.now() - 131_000 } }
        : relay),
    }));
    lockRun = withRelayStoreLock(async () => { lockHeld(); await releaseLock.promise; }, Date.now() + 20_000);
    await held;
    generation.resolve(429);
    await Bun.sleep(250);
    expect(await observer({ action: "avatar", jobId: started.jobId, clientRequestId: "store-contention-read-live" }))
      .toMatchObject({ ok: true, state: "generating", jobId: started.jobId });
    expect(await observer({ action: "avatar", requestId: REQUEST, clientRequestId: "store-contention-join-live" }))
      .toMatchObject({ ok: true, state: "generating", jobId: started.jobId });
    releaseLock.resolve();
    await lockRun;
    let result: unknown;
    for (let attempt = 0; attempt < 100; attempt++) {
      result = await observer({ action: "avatar", jobId: started.jobId, wait: true, clientRequestId: `store-contention-read-${attempt}` });
      if ((result as { state?: string }).state === "failed") break;
      await Bun.sleep(25);
    }
    expect(result).toMatchObject({ ok: true, state: "failed", code: "avatar_daily_limit", retryAfterSeconds: 240, remainingToday: 0 });
    expect(f.wire.filter(call => call.url === AVATAR_ROUTE && call.method === "POST")).toHaveLength(1);
    expect(readRelayStore().relays[0]?.avatarJob).toMatchObject({ id: started.jobId, state: "failed", retryAfterSeconds: 240 });
  } finally {
    releaseLock.resolve();
    await lockRun;
    for (const child of viewers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
    }
    await f.close();
  }
});

test.each(["http", "stdio"] as const)("SDK %s reports portrait limits and generator failure and can retry", async transport => {
  const f = await fixture(transport);
  try {
    const seat = await f.client(f.seat.capability);
    await seat({ action: "create", name: "Night Owl", clientRequestId: "errors-draft" });
    f.generator(() => Promise.resolve(429));
    const prompt = "x".repeat(25_000);
    const start = { action: "avatar", requestId: REQUEST, prompt, clientRequestId: "limited-avatar" };
    const limited = await seat(start);
    expect(limited).toMatchObject({ ok: true, state: "generating", promptTruncated: true });
    expect(await seat({ action: "avatar", jobId: newJob.parse(limited).jobId, wait: true })).toMatchObject({
      ok: true, state: "failed", code: "avatar_daily_limit", remainingToday: 0, retryAfterSeconds: 240,
    });
    expect(f.wire[1]?.body).toEqual({ prompt: "x".repeat(500) });
    f.generator(() => Promise.resolve(502));
    const failed = newJob.parse(await seat({ ...start, clientRequestId: "failed-avatar" }));
    expect(await seat({ action: "avatar", jobId: failed.jobId, wait: true })).toMatchObject({
      ok: true, state: "failed", code: "generation_failed",
    });
    expect(await seat({ action: "avatar", jobId: newJob.parse(limited).jobId })).toMatchObject({
      ok: false, code: "avatar_job_not_found",
    });
    for (const operation of [
      { action: "avatar", clone: "existing", clientRequestId: "existing-avatar" },
      { action: "set_photo", clone: "existing", candidate: candidateIds[0]!.id, clientRequestId: "existing-set" },
    ]) expect(await seat(operation)).toMatchObject({ ok: false, code: "photo_change_unsupported" });
    const pick = { action: "set_photo", requestId: REQUEST, candidate: candidateIds[0]!.id, clientRequestId: "missing-candidate" };
    expect(await seat(pick)).toMatchObject({ ok: false, code: "candidate_not_found" });
    expect(f.wire.map(call => call.url)).toEqual(["/v1/clone-requests", AVATAR_ROUTE, AVATAR_ROUTE]);
    f.generator(() => Promise.resolve(200));
    f.useViewerPreviews(true);
    const privatePreview = newJob.parse(await seat({ ...start, clientRequestId: "private-preview-origin" }));
    expect(await seat({ action: "avatar", jobId: privatePreview.jobId, wait: true })).toMatchObject({
      ok: true, state: "failed", code: "generation_failed",
    });
    expect(f.previewProbes()).toBe(0);
    f.useViewerPreviews(false);
    const retry = newJob.parse(await seat({ ...start, clientRequestId: "retry-avatar" }));
    const ready = readyPortraits.parse(await seat({ action: "avatar", jobId: retry.jobId, wait: true }));
    const next = newJob.parse(await seat({ ...start, clientRequestId: "next-avatar" }));
    readyPortraits.parse(await seat({ action: "avatar", jobId: next.jobId, wait: true }));
    for (const { preview } of ready.candidates) await expect(stat(preview)).rejects.toMatchObject({ code: "ENOENT" });
    f.created();
    expect(await seat({ ...pick, clientRequestId: "confirmed-before-choice" })).toMatchObject({ ok: false, code: "not_pending" });
    expect(readRelayStore().relays[0]?.cloneRequest?.photo).toBeUndefined();
  } finally { await f.close(); }
}, 30_000);

test("SDK sees interrupted after killing and restarting the Viewer mid-generation", async () => {
  const f = await fixture("http");
  const reachedGenerator = Promise.withResolvers<void>();
  const generator = Promise.withResolvers<number>();
  f.generator(() => { reachedGenerator.resolve(); return generator.promise; });
  const viewers: Bun.Subprocess[] = [];
  async function startViewer() {
    const child = Bun.spawn([process.execPath, "src/lib/mcp/relayClonesViewer.fixture.ts"], { stdout: "pipe", stderr: "inherit" });
    viewers.push(child);
    const reader = child.stdout.getReader();
    const timeout = new AbortController();
    const read = (async () => {
      let output = "";
      const decoder = new TextDecoder();
      while (!output.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Viewer exited before announcing its port");
        output += decoder.decode(value, { stream: true });
      }
      return new URL(output.split("\n")[0]!).origin;
    })();
    try {
      const origin = await Promise.race([read, delay(8_000, undefined, { signal: timeout.signal }).then(() => { throw new Error("Viewer startup timed out"); })]);
      return { child, origin };
    } finally {
      timeout.abort();
      reader.releaseLock();
    }
  }
  try {
    const first = await startViewer();
    const call = await f.client(f.seat.capability, first.origin);
    expect(await call({ action: "create", name: "Night Owl", clientRequestId: "restart-draft" })).toMatchObject({ ok: true });
    const { jobId } = newJob.parse(await call({ action: "avatar", requestId: REQUEST, clientRequestId: "restart-start" }));
    await Promise.race([reachedGenerator.promise,
      delay(5_000, undefined, { ref: false }).then(() => { throw new Error("Viewer did not reach the generator"); })]);
    expect(readRelayStore().relays[0]?.avatarJob).toMatchObject({ id: jobId, state: "generating", pid: first.child.pid });
    first.child.kill("SIGKILL");
    await first.child.exited;
    const second = await startViewer();
    const resumed = await f.client(f.seat.capability, second.origin);
    expect(await resumed({ action: "avatar", jobId, wait: true })).toMatchObject({ ok: true, jobId, state: "interrupted" });
    expect(f.wire.map(call => call.url)).toEqual(["/v1/clone-requests", AVATAR_ROUTE]);
    generator.resolve(200);
    const retry = newJob.parse(await resumed({ action: "avatar", requestId: REQUEST, clientRequestId: "restart-retry" }));
    expect(retry.jobId).not.toBe(jobId);
    expect(await resumed({ action: "avatar", jobId: retry.jobId, wait: true })).toMatchObject({ ok: true, state: "ready" });
  } finally {
    generator.resolve(200);
    for (const child of viewers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
    }
    await f.close();
  }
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
    expect(await seat(create)).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
    f.designateWorkspaceSeat();
    const scoped = await fetch(new URL(COLLECTION, f.viewer.url), {
      method: "POST", headers: { ...headers, [VIEWER_SPAWN_CAPABILITY_HEADER]: f.workspaceSeat.capability }, body: "{}",
    });
    expect(scoped.status).toBe(403);
    expect(await scoped.json()).toMatchObject({ error: "relay_clones_refused" });
    expect(f.wire.map(({ method }) => method)).toEqual(["POST", "DELETE", "GET", "POST"]);
  } finally { await f.close(); }
}, 30_000);
