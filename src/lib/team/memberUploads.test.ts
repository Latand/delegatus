import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createHash } from "node:crypto";

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import sharp from "sharp";

import type { Member } from "./contract";

/*
 * A teammate attaches an image and sends it (operator report 2026-11-30): the
 * upload routes were owner-only while every send route was open to the project,
 * so the words arrived and the picture never left the browser. The access
 * boundary is the project: whatever was sent or put on a task there is every
 * project member's, and what nobody has sent stays with its uploader. Every
 * request below goes through the identity gate and the route's own workspace
 * gate, as production runs them. The suite owns its state, config and inbox
 * roots; the people, projects and bytes are invented.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-member-uploads-"));
const previous = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_TOKEN", "LLV_STAGING", "LLV_STRUCTURED_HOSTS"]
  .map(key => [key, process.env[key]]));
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, "config");
process.env.LLV_STATE_DIR = path.join(home, "state");
for (const key of ["LLV_TOKEN", "LLV_STAGING", "LLV_STRUCTURED_HOSTS"]) delete process.env[key];

const { MEMBER_COOKIE, mintSession } = await import("./sessions");
const { resetTeamStoreForTests, teamStore } = await import("./store");
const { createWorkspace } = await import("./workspaces");
const { teamGate } = await import("./gate");
const { workspaceRoute } = await import("./workspaceRoute");
const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { POST: composerPOST } = await import("@/app/api/composer-upload/route");
const { GET: attachmentGET, POST: attachmentPOST } = await import("@/app/api/task-attachments/route");
const { POST: tasksPOST } = await import("@/app/api/tasks/route");
const { POST: taskSendPOST } = await import("@/app/api/tasks/[id]/send/route");
const { POST: conversationHostPOST } = await import("@/app/api/conversation-host/route");
const { POST: tmuxPOST } = await import("@/app/api/tmux/route");
const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");
const { handleRuntimeCommand } = await import("@/lib/runtime/http");
const { handleNativeQueue } = await import("@/lib/runtime/nativeQueueHttp");
const { admitRuntimeImagePayload } = await import("@/lib/runtime/runtimeImageAdmission");
const { RuntimeJournal } = await import("@/runtime-host/journal");
const { loadTasksForList, mutateTasks } = await import("@/lib/tasks/store");
const { attachmentPath } = await import("@/lib/tasks/attachments");
const { runtimeImageRefsForUploads } = await import("@/lib/runtime/runtimeImageStore");
const { POST: ghostPOST } = await import("@/app/api/orchestrator/ghost/route");
const { beginDeputy } = await import("@/lib/orchestrator/deputies");
const { POST: runtimeSendPOST } = await import("@/app/api/runtime/send/route");
const { proxy } = await import("@/proxy");
const { RuntimeHost } = await import("@/runtime-host/host");
const { serveRuntimeHost } = await import("@/runtime-host/socket");
const { runtimeHostEndpoint } = await import("@/lib/runtime/localEndpoint");
const { StructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryQueue");
const { CodexAppServerHost } = await import("@/lib/runtime/codexAppServerHost");
const { FakeAppServer, fakeSpawn, MemoryEventStore } = await import("@/lib/runtime/codexAppServerHost.fixture");
const { structuredHostFixture } = await import("@/lib/agent/registryTestFixtures");

const W1 = `w_${"a".repeat(32)}`;
const W2 = `w_${"b".repeat(32)}`;
const device = { surface: "desktop" as const, browser: "chrome" as const };
/** An invented picture: the store checks the declared type and size only. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let root: string;
let owner: Member;
let author: Member;
let teammate: Member;
let outsider: Member;
let conversationId: string;
/** The conversation of the other workspace's project. */
let betaConversationId: string;
let transcript: string;
const cookies = new Map<string, string>();
let sequence = 0;

/** Where a stored runtime picture's projects are noted. */
const imageNotes = () => path.join(process.env.LLV_STATE_DIR!, "attachments", "image-projects");

function person(id: string, role: Member["role"] = "member"): Member {
  const now = Date.now();
  const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: new Date(now).toISOString(), createdBy: "claim", revokedAt: null };
  const store = teamStore();
  store.insertMember(row);
  cookies.set(id, mintSession(store, id, "claim", device, now).value);
  return row;
}

function headers(actor: Member | null, extra: Record<string, string> = {}): Record<string, string> {
  return { host: "localhost", ...(actor ? { cookie: `${MEMBER_COOKIE}=${cookies.get(actor.id)}` } : {}), ...extra };
}

function json(url: string, actor: Member | null, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, { method: "POST", headers: headers(actor, { "content-type": "application/json" }), body: JSON.stringify(body) });
}

/** The identity gate `src/proxy.ts` runs, then the handler. */
async function gated(request: NextRequest, handler: (request: NextRequest) => Response | Promise<Response>): Promise<Response> {
  return teamGate(request, { bearerAuthenticated: false }) ?? handler(request);
}

/* The composer-upload route runs the proxy itself, so it is called bare. */
function uploadFile(actor: Member | null, query = "?project=repo-alpha"): Promise<Response> {
  return composerPOST(new NextRequest(`http://localhost/api/composer-upload${query}`, {
    method: "POST", headers: headers(actor, { "content-type": "application/octet-stream" }), body: PNG,
  }));
}

async function uploadedRef(actor: Member | null, query?: string) {
  const answer = await uploadFile(actor, query);
  const body = await answer.json();
  expect(answer.status, JSON.stringify(body)).toBe(200);
  return body.upload as { id: string; bytes: number; sha256: string };
}

function uploadImage(actor: Member | null, query = "?project=repo-alpha", seed = 0): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([new Uint8Array([...PNG, seed])], "screenshot.png", { type: "image/png" }));
  return gated(new NextRequest(`http://localhost/api/task-attachments${query}`, { method: "POST", headers: headers(actor), body: form }), attachmentPOST);
}

async function uploadedImage(actor: Member | null, query?: string, seed?: number) {
  const answer = await uploadImage(actor, query, seed);
  const body = await answer.json();
  expect(answer.status, JSON.stringify(body)).toBe(200);
  return body.attachment as { id: string; sha256: string; ext: string; mime: string; bytes: number; createdAt: string };
}

function readImage(actor: Member | null, ref: { sha256: string; ext: string }, project: string | null = "repo-alpha") {
  const query = new URLSearchParams({ sha: ref.sha256, ext: ref.ext, ...(project ? { project } : {}) });
  return gated(new NextRequest(`http://localhost/api/task-attachments?${query}`, { headers: headers(actor) }), attachmentGET);
}

/* Each send route that takes attachments, driven through its production gate.
   The host behind it is a recorder: what it receives is what an agent would. */
type Files = { name: string; base64: string; upload: unknown }[];
type Send = (actor: Member | null, files: Files, key: string) => Promise<{ status: number; error: string; delivered: string | null }>;

function runtimeRoute(kind: "send" | "steer" | "inject"): Send {
  return async (actor, files, key) => {
    let delivered: string | null = null;
    const route = workspaceRoute(`/api/runtime/${kind}`, (request: NextRequest) => handleRuntimeCommand(request, kind, {
      enabled: () => true, structuredEnabled: () => true, client: () => null, registry: agentRegistry,
      recordOperatorRequest: () => null, recordOperatorAdmission: () => false,
      enqueue: async input => {
        delivered = String(input.text);
        return { ok: true, structured: true, target: conversationId, outcome: "queued", operationId: `op_${key}`, receipt: { operationId: `op_${key}`, status: "queued" } } as never;
      },
    }));
    const answer = await gated(json(`/api/runtime/${kind}`, actor, { conversationId, idempotencyKey: key, text: "look at this", files }), route);
    return { status: answer.status, error: String((await answer.json()).error ?? ""), delivered };
  };
}

const queueRoute: Send = async (actor, files, key) => {
  const journal = new RuntimeJournal(":memory:", { structuredHosts: true });
  const binding = { threadId: "thread-fixture", accountId: "account-a" };
  journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "codex", sessionId: binding.threadId }, hostKind: "codex-app-server",
    host: "hosted", turn: "running", activeTurnId: "turn-fixture", accountId: binding.accountId,
    capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  let delivered: string | null = null;
  const route = workspaceRoute("/api/runtime/queue", (request: NextRequest) => handleNativeQueue(request, {
    client: () => ({
      command: async (command: Parameters<typeof journal.executeOperation>[0] & { text?: string }) => { delivered = command.text ?? null; return journal.executeOperation(command); },
      nativeQueueRead: async (id: string) => journal.nativeQueueRead(id),
    }) as never,
    enabled: () => true, kick: () => {}, admitImages: () => ({ images: [], error: null }), storeImages: () => [], progress: null,
  }));
  const answer = await gated(json("/api/runtime/queue", actor, { conversationId, idempotencyKey: key, action: "add", text: "look at this", binding, files }), route);
  return { status: answer.status, error: String((await answer.json()).error ?? ""), delivered };
};

function hostRoute(url: string, post: (request: NextRequest) => Response | Promise<Response>): Send {
  return async (actor, files, key) => {
    let delivered: string | null = null;
    setConversationHostDependenciesForTests({
      completedFileScan: (async () => ({ snapshot: { files: [] } })) as never,
      recordOperatorRequest: () => null, priorSubmission: () => "not-executed",
      enqueueStructuredMessage: (async (message: { text: string }) => {
        delivered = message.text;
        return { ok: true, structured: true, target: conversationId, outcome: "queued", operationId: `op_${key}`, receipt: { operationId: `op_${key}`, status: "queued" } };
      }) as never,
    });
    try {
      const answer = await gated(json(url, actor, { conversationId, path: transcript, clientMessageId: key, text: "look at this", files }), post);
      return { status: answer.status, error: String((await answer.json()).error ?? ""), delivered };
    } finally {
      setConversationHostDependenciesForTests(null);
    }
  };
}

/* Each with the status it answers an accepted message with. */
const SEND_ROUTES: [string, Send, number][] = [
  ["/api/runtime/send", runtimeRoute("send"), 202],
  ["/api/runtime/steer", runtimeRoute("steer"), 202],
  ["/api/runtime/inject", runtimeRoute("inject"), 202],
  ["/api/runtime/queue", queueRoute, 202],
  ["/api/conversation-host", hostRoute("/api/conversation-host", conversationHostPOST), 200],
  ["/api/tmux", hostRoute("/api/tmux", tmuxPOST), 200],
];

const createTask = (actor: Member | null, attachments: unknown[], project = "repo-alpha") => gated(json("/api/tasks", actor, {
  project, text: "Fix the layout in the screenshot", placement: "unplaced", attachments, clientRequestId: `task-fixture-${++sequence}`,
}), tasksPOST);

async function sendTask(actor: Member | null, taskId: string): Promise<{ status: number; code: string | undefined; delivered: string[] }> {
  const delivered: string[] = [];
  const handler = (taskSendPOST as unknown as { withDependencies: (request: NextRequest, ctx: { params: Promise<{ id: string }> }, dependencies: unknown) => Promise<Response> }).withDependencies;
  const route = workspaceRoute("/api/tasks/[id]/send", (request: NextRequest, ctx: { params: Promise<{ id: string }> }) => handler(request, ctx, {
    loadTasks: loadTasksForList, mutateTasks, recordOperatorRequest: () => null,
    listFiles: async () => [{ path: transcript, root: "codex-sessions", name: "session.jsonl", project: "repo-alpha", title: "Fixture", engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1, activity: "recent", derivationComplete: true, proc: "done", pid: null, model: null, pendingQuestion: null, waitingInput: null }],
    deliverConversationMessage: async (message: { text: string }) => { delivered.push(message.text); return { ok: true, outcome: "delivered-to-live", target: "fixture" }; },
  }));
  const answer = await gated(json(`/api/tasks/${taskId}/send`, actor, { paths: [transcript] }), request => route(request, { params: Promise.resolve({ id: taskId }) }));
  return { status: answer.status, code: (await answer.json()).code as string | undefined, delivered };
}

function foundTeam(): void {
  owner = person("m_owner", "owner");
  author = person("m_author");
  teammate = person("m_teammate");
  outsider = person("m_outsider");
  const store = teamStore();
  createWorkspace(store, owner, { id: W1, name: "Alpha", projects: ["repo-alpha"] });
  createWorkspace(store, owner, { id: W2, name: "Beta", projects: ["repo-beta"] });
  const at = new Date().toISOString();
  for (const member of [author, teammate]) store.putWorkspaceMember(W1, member.id, "member", owner.id, at);
  store.putWorkspaceMember(W2, outsider.id, "member", owner.id, at);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(home, "case-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  resetTeamStoreForTests();
  cookies.clear();
  /* The task store's path is fixed when it loads, so each case empties it: a
     picture an earlier case put on a task would count as the project's here. */
  mutateTasks(() => ({ tasks: [], result: null }));
  const registry = new AgentRegistry(path.join(root, "registry.json"));
  setAgentRegistryForTests(registry);
  const spawned = (project: string, session: string, artifactPath: string) => {
    const receipt = registry.beginSpawn("codex", root, { project, title: "Workspace conversation" });
    registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: ["00000000", "0000", "4000", "8000", session].join("-") }, artifactPath, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
    return receipt.conversationId;
  };
  transcript = path.join(root, "session.jsonl");
  conversationId = spawned("repo-alpha", "000000000001", transcript);
  betaConversationId = spawned("repo-beta", "000000000002", path.join(root, "beta-session.jsonl"));
});

afterEach(() => {
  setConversationHostDependenciesForTests(null);
  setAgentRegistryForTests(null);
  resetTeamStoreForTests();
});

afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test.each([
  { label: "phone photo", width: 2048, height: 1536, min: 2 * 1024 ** 2, max: 5 * 1024 ** 2 },
  { label: "small image", width: 256, height: 192, min: 16 * 1024, max: 1024 ** 2 },
])("a team member sends a $label over HTTP to the shared conversation", async ({ width, height, min, max }) => {
  foundTeam();
  const pixels = createHash("shake256", { outputLength: width * height * 3 }).update("shared image fixture").digest();
  const photo = await sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  expect(photo.length).toBeGreaterThan(min);
  expect(photo.length).toBeLessThan(max);
  const image = { mime: "image/jpeg", base64: photo.toString("base64") };
  const registry = agentRegistry();
  const entry = Object.values(registry.readOnlySnapshot().entries).find(row => row.artifactPath === transcript)!;
  const sessionKey = entry.key;
  registry.upsert({ ...entry, structuredHost: structuredHostFixture(null, "codex-app-server") });
  const journal = new RuntimeJournal(":memory:", { structuredHosts: true });
  journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
    conversationId, sessionKey, hostKind: "codex-app-server", host: "hosted", turn: "idle",
    capabilities: { steer: true, structuredAttention: true },
  } });
  const { socketPath } = runtimeHostEndpoint(root, "member-image");
  const previousSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = socketPath;
  const runtime = serveRuntimeHost(socketPath, new RuntimeHost(journal));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const next = new NextRequest(request);
    const admitted = proxy(next);
    return admitted.headers.get("x-middleware-next") === "1" ? runtimeSendPOST(next) : admitted;
  } });
  try {
    await once(runtime, "listening");
    const send = (actor: Member, target: string, idempotencyKey: string, project?: string) => fetch(new URL("/api/runtime/send", server.url), {
      method: "POST",
      headers: headers(actor, { host: server.url.host, origin: server.url.origin, "content-type": "application/json" }),
      body: JSON.stringify({ conversationId: target, text: "Look at this photo", idempotencyKey,
        policy: "interrupt-active", images: [image], project }),
    });
    const denied = await send(author, betaConversationId, "foreign-project-photo", "repo-alpha");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "workspace_forbidden" });
    expect(registry.deliveryAdmissionForKey(betaConversationId, "foreign-project-photo").outcome).toBe("not-executed");
    const response = await send(author, conversationId, "member-photo");
    const body = await response.json();
    expect(response.status, `${photo.length} image bytes: ${JSON.stringify(body)}`).toBe(202);
    expect(body.receipt).toMatchObject({ imageCount: 1 });
    const agent = new FakeAppServer(sessionKey.sessionId);
    agent.modelList = [{ id: "fixture-image-model", isDefault: true, inputModalities: ["text", "image"] }];
    const host = await CodexAppServerHost.start({
      cwd: root, model: "fixture-image-model", readProtocolVersion: () => "0.162.1",
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(agent),
    });
    const queue = new StructuredDeliveryQueue({
      effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      transition: async (id, status, details, guard) => { journal.transitionOperation(id, status, details, guard); },
    }, id => id === conversationId ? host : null);
    try {
      await queue.drain();
      const turns = agent.requests.filter(request => request.method === "turn/start");
      expect(turns, JSON.stringify(journal.operationResult(body.operationId))).toHaveLength(1);
      const input = (turns[0]!.params as { input: { type: string; path?: string; text?: string }[] }).input;
      expect(input).toMatchObject([{ type: "localImage" }, { type: "text", text: expect.stringContaining("Look at this photo") }]);
      expect(fs.readFileSync(input[0]!.path!)).toEqual(photo);
    } finally {
      queue.retire();
      await host.release();
    }
  } finally {
    await server.stop(true);
    await new Promise<void>((resolve, reject) => runtime.close(error => error ? reject(error) : resolve()));
    journal.close();
    if (previousSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = previousSocket;
  }
});

test("an oversized attachment envelope is refused before runtime admission", async () => {
  foundTeam();
  const request = json("/api/runtime/send", author, { conversationId, text: "Look at this photo", idempotencyKey: "oversized-envelope" });
  request.headers.set("content-length", String(80 * 1024 ** 2 + 1));
  const response = await gated(request, runtimeSendPOST);
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE", delivery: "refused" });
  expect(agentRegistry().deliveryAdmissionForKey(conversationId, "oversized-envelope").outcome).toBe("not-executed");
});

test.each(SEND_ROUTES)("a teammate uploads an image and sends it with a message on %s", async (url, send, accepted) => {
  foundTeam();
  const upload = await uploadedRef(author);
  const answer = await send(author, [{ name: "screenshot.png", base64: "", upload }], `own-${++sequence}`);
  expect(answer.status, `${url} ${answer.error}`).toBe(accepted);
  const lines = answer.delivered!.split("\n");
  expect(lines[0]).toBe("look at this");
  expect(path.basename(lines.at(-1)!)).toBe("screenshot.png");
  expect(new Uint8Array(fs.readFileSync(lines.at(-1)!))).toEqual(PNG);
});

test.each(SEND_ROUTES)("another person's unsent composer upload is refused on %s", async (url, send) => {
  foundTeam();
  for (const [holder, thief] of [[author, teammate], [owner, author]] as const) {
    const upload = await uploadedRef(holder);
    const answer = await send(thief, [{ name: "screenshot.png", base64: "", upload }], `foreign-${++sequence}`);
    expect(answer.status, url).toBe(400);
    expect(answer.error).toContain("upload is unavailable");
    expect(answer.delivered).toBeNull();
  }
});

test.each(SEND_ROUTES)("the owner's own upload is sent on %s as before", async (url, send, accepted) => {
  foundTeam();
  const upload = await uploadedRef(owner, "");
  const answer = await send(owner, [{ name: "screenshot.png", base64: "", upload }], `owner-${++sequence}`);
  expect(answer.status, `${url} ${answer.error}`).toBe(accepted);
  expect(path.basename(answer.delivered!.split("\n").at(-1)!)).toBe("screenshot.png");
});

test("a teammate uploads an image, sees it, creates a task with it and sends the task", async () => {
  foundTeam();
  const image = await uploadedImage(author);
  const shown = await readImage(author, image);
  expect(shown.status).toBe(200);
  expect(shown.headers.get("content-type")).toBe("image/png");
  const created = await createTask(author, [image]);
  const body = await created.json();
  expect(created.status, JSON.stringify(body)).toBe(200);
  const sent = await sendTask(author, body.task.id);
  expect(sent.status).toBe(200);
  expect(sent.delivered).toHaveLength(1);
  expect(sent.delivered[0]).toContain(attachmentPath(image as never));
});

async function taskWith(actor: Member | null, images: unknown[], project?: string): Promise<string> {
  const created = await createTask(actor, images, project);
  const body = await created.json();
  expect(created.status, JSON.stringify(body)).toBe(200);
  return body.task.id as string;
}

test("a teammate reads, attaches and sends the images of their project's tasks, whoever uploaded them", async () => {
  foundTeam();
  let seed = 0;
  for (const [holder, other] of [[author, teammate], [owner, author]] as const) {
    const image = await uploadedImage(holder, undefined, ++seed);
    const taskId = await taskWith(holder, [image]);
    expect((await readImage(other, image)).status).toBe(200);
    const attached = await createTask(other, [image]);
    expect(attached.status).toBe(200);
    const sent = await sendTask(other, taskId);
    expect(sent.status).toBe(200);
    expect(sent.delivered).toHaveLength(1);
    expect(sent.delivered[0]).toContain(attachmentPath(image as never));
  }
  /* One task holding several people's pictures is any project member's. */
  const images = [await uploadedImage(author, undefined, 20), await uploadedImage(owner, "", 21)];
  const sent = await sendTask(teammate, await taskWith(owner, images));
  expect(sent.status).toBe(200);
  for (const image of images) expect(sent.delivered[0]).toContain(attachmentPath(image as never));
});

test("an image still in another person's composer cannot be read or attached", async () => {
  foundTeam();
  const shared = await uploadedImage(author, undefined, 1);
  await taskWith(author, [shared]);
  const before = loadTasksForList().length;
  let seed = 1;
  for (const [holder, other] of [[author, teammate], [owner, author]] as const) {
    const staged = await uploadedImage(holder, undefined, ++seed);
    const shown = await readImage(other, staged);
    expect(shown.status).toBe(404);
    /* The same words a missing file gets: guessing an address learns nothing. */
    expect(await shown.json()).toEqual({ error: "attachment not found" });
    /* One unsent picture beside a project's own refuses the whole task. */
    for (const images of [[staged], [shared, staged]]) {
      const created = await createTask(other, images);
      expect(created.status).toBe(400);
      expect(await created.json()).toEqual({ error: "attachment not found in store" });
    }
  }
  expect(loadTasksForList()).toHaveLength(before);
});

test("images of a project the member has no access to cannot be read, attached or sent", async () => {
  foundTeam();
  const alpha = await uploadedImage(author, undefined, 1);
  const beta = await uploadedImage(outsider, "?project=repo-beta", 2);
  const alphaTask = await taskWith(author, [alpha]);
  const betaTask = await taskWith(outsider, [beta], "repo-beta");
  const before = loadTasksForList().length;
  for (const [actor, own, foreign, foreignProject, foreignTask] of [
    [teammate, "repo-alpha", beta, "repo-beta", betaTask],
    [outsider, "repo-beta", alpha, "repo-alpha", alphaTask],
  ] as const) {
    expect((await readImage(actor, foreign, own)).status).toBe(404);
    expect((await readImage(actor, foreign, foreignProject)).status).toBe(403);
    const attached = await createTask(actor, [foreign], own);
    expect(attached.status).toBe(400);
    expect(await attached.json()).toEqual({ error: "attachment not found in store" });
    expect(await sendTask(actor, foreignTask)).toEqual({ status: 403, code: "workspace_forbidden", delivered: [] });
  }
  expect(loadTasksForList()).toHaveLength(before);
});

test("a member reaches a project's images for as long as they reach the project", async () => {
  foundTeam();
  const image = await uploadedImage(author);
  await taskWith(author, [image]);
  /* A member of both workspaces forwards it, which puts it in the second one. */
  expect((await createTask(outsider, [image], "repo-beta")).status).toBe(400);
  teamStore().putWorkspaceMember(W2, teammate.id, "member", owner.id, new Date().toISOString());
  expect((await createTask(teammate, [image], "repo-beta")).status).toBe(200);
  expect((await readImage(outsider, image, "repo-beta")).status).toBe(200);
  /* Moved out of the first workspace, a member keeps nothing of it. */
  const other = await uploadedImage(author, undefined, 2);
  await taskWith(author, [other]);
  teamStore().removeWorkspaceMember(W1, teammate.id);
  expect((await readImage(teammate, other, "repo-beta")).status).toBe(404);
  expect((await createTask(teammate, [other], "repo-beta")).status).toBe(400);
});

test("members who upload the same bytes may each use their own upload", async () => {
  foundTeam();
  const first = await uploadedImage(author);
  const second = await uploadedImage(teammate);
  expect(second.sha256).toBe(first.sha256);
  for (const [actor, image] of [[author, first], [teammate, second]] as const) {
    expect((await readImage(actor, image)).status).toBe(200);
    expect((await createTask(actor, [image])).status).toBe(200);
  }
});

test("the owner path is unchanged: no project is named and any stored image may be used", async () => {
  foundTeam();
  const own = await uploadedImage(owner, "");
  expect((await readImage(owner, own, null)).status).toBe(200);
  const theirs = await uploadedImage(author, undefined, 7);
  expect((await readImage(owner, theirs, null)).status).toBe(200);
  expect((await createTask(owner, [own, theirs])).status).toBe(200);
});

test("without a team the operator uploads, reads and attaches with no project named", async () => {
  const upload = await uploadedRef(null, "");
  const answer = await SEND_ROUTES[0]![1](null, [{ name: "screenshot.png", base64: "", upload }], "solo-send");
  expect(answer.status, answer.error).toBe(202);
  const image = await uploadedImage(null, "");
  expect((await readImage(null, image, null)).status).toBe(200);
  const created = await createTask(null, [image]);
  expect(created.status).toBe(200);
  const sent = await sendTask(null, (await created.json()).task.id);
  expect(sent.status).toBe(200);
  expect(sent.delivered[0]).toContain(attachmentPath(image as never));
  expect(fs.existsSync(imageNotes())).toBe(false);
});

test("upload routes ask for a project the member has access to", async () => {
  foundTeam();
  for (const query of ["", "?project=repo-beta", "?project=repo-unplaced", "?project=repo-alpha&project=repo-beta"]) {
    const file = await uploadFile(author, query);
    expect(file.status, `composer ${query}`).toBe(403);
    expect((await file.json()).code).toBe("workspace_forbidden");
    const image = await uploadImage(author, query);
    expect(image.status, `task ${query}`).toBe(403);
  }
  const image = await uploadedImage(author);
  expect((await readImage(author, image, null)).status).toBe(403);
  expect((await readImage(author, image, "repo-beta")).status).toBe(403);
  /* A member of another workspace is refused for this project. */
  expect((await uploadFile(outsider)).status).toBe(403);
  expect((await uploadImage(outsider)).status).toBe(403);
  /* No session at all: asked to sign in, and nothing is stored. */
  expect((await uploadFile(null)).status).toBe(401);
  expect((await uploadImage(null)).status).toBe(401);
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "composer-uploads"))).toBe(false);
});

test("a member removed from the workspace can no longer upload to it", async () => {
  foundTeam();
  expect((await uploadFile(author)).status).toBe(200);
  teamStore().removeWorkspaceMember(W1, author.id);
  expect((await uploadFile(author)).status).toBe(403);
  expect((await uploadImage(author)).status).toBe(403);
});

/* The runtime store reads the header, so these two carry an IHDR chunk name. */
const picture = (seed: number) => ({ base64: Buffer.concat([Buffer.from(PNG.subarray(0, 8)), Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(8, seed)]).toString("base64"), mime: "image/png" });
const INLINE = picture(1);
const OTHER_INLINE = picture(2);
const addressOf = (upload: ReturnType<typeof picture>) => runtimeImageRefsForUploads([upload])[0]!;
/** The content address of `INLINE`, which anyone who saw the picture can name. */
const STORED = addressOf(INLINE);
/** An address no message has brought anywhere. */
const UNSENT = addressOf(picture(9));

async function sendImages(kind: "send" | "steer", actor: Member | null, images: unknown[], key: string, target = conversationId) {
  const admitted: { images?: unknown; imageRefs?: unknown }[] = [];
  const route = workspaceRoute(`/api/runtime/${kind}`, (request: NextRequest) => handleRuntimeCommand(request, kind, {
    enabled: () => true, structuredEnabled: () => true, client: () => null, registry: agentRegistry,
    recordOperatorRequest: () => null, recordOperatorAdmission: () => false,
    enqueue: async input => {
      admitted.push(input);
      return { ok: true, structured: true, target, outcome: "queued", operationId: `op_${key}`, receipt: { operationId: `op_${key}`, status: "queued" } } as never;
    },
  }));
  const answer = await gated(json(`/api/runtime/${kind}`, actor, { conversationId: target, idempotencyKey: key, text: "look at this", images }), route);
  return { status: answer.status, body: await answer.json(), admitted };
}

const REFUSED_ADDRESS = { code: "attachment_outside_project", delivery: "refused" };

test.each(["send", "steer"] as const)("a teammate names any picture sent in their project on /api/runtime/%s", async (kind) => {
  foundTeam();
  for (const [sender, upload] of [[author, INLINE], [owner, OTHER_INLINE]] as const) {
    const inline = await sendImages(kind, sender, [upload], `${kind}-inline-${sender.id}`);
    expect(inline.status, JSON.stringify(inline.body)).toBe(202);
    expect(inline.admitted.map(input => input.images)).toEqual([[upload]]);
  }
  const named = await sendImages(kind, teammate, [STORED, addressOf(OTHER_INLINE)], `${kind}-by-address`);
  expect(named.status, JSON.stringify(named.body)).toBe(202);
  expect(named.admitted.map(input => input.imageRefs)).toEqual([[STORED, addressOf(OTHER_INLINE)]]);
  /* One inline picture does not carry a stored address in beside it. */
  const mixed = await sendImages(kind, teammate, [OTHER_INLINE, STORED], `${kind}-mixed`);
  expect(mixed.status).toBe(400);
  expect(mixed.admitted).toEqual([]);
});

test.each(["send", "steer"] as const)("a picture of a project the member has no access to is refused by address on /api/runtime/%s", async (kind) => {
  foundTeam();
  expect((await sendImages(kind, outsider, [INLINE], `${kind}-beta-inline`, betaConversationId)).status).toBe(202);
  expect((await sendImages(kind, author, [OTHER_INLINE], `${kind}-alpha-inline`)).status).toBe(202);
  const refusals = [
    [author, [STORED], conversationId],
    [author, [UNSENT], conversationId],
    /* One foreign picture refuses the whole message. */
    [author, [addressOf(OTHER_INLINE), STORED], conversationId],
    [outsider, [addressOf(OTHER_INLINE)], betaConversationId],
  ] as const;
  /* Asked twice: a refusal notes nothing that would admit the next try. */
  for (const attempt of [1, 2]) for (const [index, [actor, images, target]] of refusals.entries()) {
    const refused = await sendImages(kind, actor, [...images], `${kind}-refused-${attempt}-${index}`, target);
    expect(refused.status, `${attempt}/${index}`).toBe(403);
    expect(refused.body).toMatchObject(REFUSED_ADDRESS);
    expect(refused.admitted).toEqual([]);
  }
  /* The owner is under no limit, and what the owner sends into a project is that
     project's from then on. */
  const unchanged = await sendImages(kind, owner, [STORED], `${kind}-owner`);
  expect(unchanged.status, JSON.stringify(unchanged.body)).toBe(202);
  expect(unchanged.admitted.map(input => input.imageRefs)).toEqual([[STORED]]);
  expect((await sendImages(kind, author, [STORED], `${kind}-after-owner`)).status).toBe(202);
});

test("a member forwards a picture between their projects, and loses it with the project", async () => {
  foundTeam();
  expect((await sendImages("send", author, [INLINE], "forward-source")).status).toBe(202);
  expect((await sendImages("send", outsider, [STORED], "forward-early", betaConversationId)).status).toBe(403);
  teamStore().putWorkspaceMember(W2, teammate.id, "member", owner.id, new Date().toISOString());
  expect((await sendImages("send", teammate, [STORED], "forward", betaConversationId)).status).toBe(202);
  expect((await sendImages("send", outsider, [STORED], "forward-received", betaConversationId)).status).toBe(202);
  expect((await sendImages("send", author, [OTHER_INLINE], "kept-source")).status).toBe(202);
  teamStore().removeWorkspaceMember(W1, teammate.id);
  const refused = await sendImages("send", teammate, [addressOf(OTHER_INLINE)], "after-removal", betaConversationId);
  expect(refused.status).toBe(403);
  expect(refused.body).toMatchObject(REFUSED_ADDRESS);
});

test.each([
  ["/api/conversation-host", conversationHostPOST],
  ["/api/tmux", tmuxPOST],
] as const)("a picture sent on %s is its project's", async (url, post) => {
  foundTeam();
  setConversationHostDependenciesForTests({
    completedFileScan: (async () => ({ snapshot: { files: [] } })) as never,
    recordOperatorRequest: () => null, priorSubmission: () => "not-executed",
    enqueueStructuredMessage: (async () => ({ ok: true, structured: true, target: conversationId, outcome: "queued", operationId: "op_host_picture", receipt: { operationId: "op_host_picture", status: "queued" } })) as never,
  });
  const answer = await gated(json(url, author, { conversationId, path: transcript, clientMessageId: "host-picture", text: "look at this", images: [INLINE] }), post);
  expect(answer.status, await answer.clone().text()).toBe(200);
  expect((await sendImages("send", teammate, [STORED], "named-after-host")).status).toBe(202);
  expect((await sendImages("send", outsider, [STORED], "foreign-after-host", betaConversationId)).status).toBe(403);
});

test("a picture asked about in parallel is its project's", async () => {
  foundTeam();
  /* No seat answers here; the question's picture was brought into the project all the same. */
  await gated(json("/api/orchestrator/ghost", author, { project: "repo-alpha", seatConversationId: conversationId, text: "what is this", images: [INLINE], clientRequestId: "ask-brings-picture" }), ghostPOST);
  expect((await sendImages("send", teammate, [STORED], "named-after-ask")).status).toBe(202);
  expect((await sendImages("send", outsider, [STORED], "foreign-after-ask", betaConversationId)).status).toBe(403);
});

test("without a team a stored address is sent as before", async () => {
  const sent = await sendImages("send", null, [STORED], "solo-by-address");
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  expect(sent.admitted.map(input => input.imageRefs)).toEqual([[STORED]]);
  expect(fs.existsSync(imageNotes())).toBe(false);
});

/** The queue route over one real journal, so an edit meets the entry its add made. */
function queueFixture() {
  const journal = new RuntimeJournal(":memory:", { structuredHosts: true });
  const binding = { threadId: "thread-fixture", accountId: "account-a" };
  journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "codex", sessionId: binding.threadId }, hostKind: "codex-app-server",
    host: "hosted", turn: "running", activeTurnId: "turn-fixture", accountId: binding.accountId,
    capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
  } });
  const route = workspaceRoute("/api/runtime/queue", (request: NextRequest) => handleNativeQueue(request, {
    client: () => ({
      command: async (command: Parameters<typeof journal.executeOperation>[0]) => journal.executeOperation(command),
      nativeQueueRead: async (id: string) => journal.nativeQueueRead(id),
    }) as never,
    enabled: () => true, kick: () => {}, progress: null,
    admitImages: images => admitRuntimeImagePayload({ images }),
    storeImages: uploads => runtimeImageRefsForUploads(uploads),
  }));
  const write = async (actor: Member | null, body: Record<string, unknown>) => {
    const answer = await gated(json("/api/runtime/queue", actor, { conversationId, binding, ...body }), route);
    return { status: answer.status, body: await answer.json() };
  };
  return {
    journal,
    entries: () => journal.nativeQueueRead(conversationId),
    async add(actor: Member | null, images: unknown[], key: string) {
      const answer = await write(actor, { action: "add", idempotencyKey: key, text: "after this turn", images });
      if (answer.status !== 202) return { ...answer, entryId: "", operationId: "" };
      const { operationId, receipt } = answer.body as { operationId: string; receipt: { nativeQueue: { entryId: string } } };
      return { ...answer, operationId, entryId: receipt.nativeQueue.entryId };
    },
    update(actor: Member | null, entryId: string, expectedRevision: number, images: unknown[], key: string) {
      return write(actor, { action: "update", idempotencyKey: key, entryId, expectedRevision, text: "new words", images });
    },
    /** Codex took the entry or its edit, so the next edit may start. */
    acknowledge(operationId: string) {
      journal.nativeQueueTransition(operationId, { phase: "acknowledged", nativeSubmissionId: `submission-${journal.nativeQueueRead(conversationId)[0]!.entryId}` });
    },
  };
}

test("a teammate queues and edits with any picture of the project, whoever queued it", async () => {
  foundTeam();
  const queue = queueFixture();
  const mine = await queue.add(author, [INLINE], "queue-author");
  expect(mine.status, JSON.stringify(mine.body)).toBe(202);
  queue.acknowledge(mine.operationId);
  const held = queue.entries()[0]!.versions[0]!.images;
  expect(held).toEqual([STORED]);

  const added = await queue.add(teammate, [STORED], "queue-by-address");
  expect(added.status, JSON.stringify(added.body)).toBe(202);
  /* Another member edits the author's entry and keeps its picture. */
  const kept = await queue.update(teammate, mine.entryId, 1, held, "edit-teammate");
  expect(kept.status, JSON.stringify(kept.body)).toBe(202);
  expect(queue.entries().find(entry => entry.entryId === mine.entryId)!.versions.at(-1)!.images).toEqual([STORED]);
  const replay = await queue.update(teammate, mine.entryId, 1, held, "edit-teammate");
  expect(replay.status, JSON.stringify(replay.body)).toBe(202);
  expect(queue.entries().find(entry => entry.entryId === mine.entryId)!.versions).toHaveLength(2);
  /* What was queued is the project's on a send too. */
  expect((await sendImages("send", teammate, [STORED], "send-queued")).status).toBe(202);
});

test("a queued entry vouches for its pictures even when nothing noted them", async () => {
  foundTeam();
  const queue = queueFixture();
  const mine = await queue.add(author, [INLINE], "queue-unnoted");
  expect(mine.status, JSON.stringify(mine.body)).toBe(202);
  queue.acknowledge(mine.operationId);
  fs.rmSync(imageNotes(), { recursive: true, force: true });
  const kept = await queue.update(teammate, mine.entryId, 1, [STORED], "edit-unnoted");
  expect(kept.status, JSON.stringify(kept.body)).toBe(202);
  expect(queue.entries()[0]!.versions.at(-1)!.images).toEqual([STORED]);
});

test("a picture of a project the member has no access to is neither queued nor edited in", async () => {
  foundTeam();
  expect((await sendImages("send", outsider, [OTHER_INLINE], "beta-picture", betaConversationId)).status).toBe(202);
  const queue = queueFixture();
  const mine = await queue.add(author, [INLINE], "queue-own");
  expect(mine.status, JSON.stringify(mine.body)).toBe(202);
  queue.acknowledge(mine.operationId);
  for (const [index, foreign] of [addressOf(OTHER_INLINE), UNSENT].entries()) {
    const added = await queue.add(teammate, [foreign], `queue-foreign-${index}`);
    expect(added.status).toBe(403);
    expect(added.body.code).toBe("attachment_outside_project");
    /* One held picture does not carry a foreign address in beside it. */
    const edited = await queue.update(teammate, mine.entryId, 1, [STORED, foreign], `edit-foreign-${index}`);
    expect(edited.status).toBe(403);
    expect(edited.body.code).toBe("attachment_outside_project");
  }
  expect(queue.entries()).toHaveLength(1);
  expect(queue.entries()[0]!.versions).toHaveLength(1);
});

test("the owner and an install without a team edit a queued entry as before", async () => {
  foundTeam();
  const queue = queueFixture();
  const mine = await queue.add(author, [INLINE], "queue-for-owner");
  queue.acknowledge(mine.operationId);
  const edited = await queue.update(owner, mine.entryId, 1, [STORED], "edit-by-owner");
  expect(edited.status, JSON.stringify(edited.body)).toBe(202);
  resetTeamStoreForTests();
  fs.rmSync(path.join(process.env.LLV_STATE_DIR!), { recursive: true, force: true });
  const solo = queueFixture();
  const added = await solo.add(null, [STORED], "queue-solo-by-address");
  expect(added.status, JSON.stringify(added.body)).toBe(202);
});

test("a teammate retries a project's parallel question with pictures, and no one outside the project does", async () => {
  foundTeam();
  const begun = beginDeputy({
    project: "repo-alpha", seatConversationId: conversationId, seatEpoch: 1, seatPath: null, clientRequestId: "ask-with-picture",
    imageRefs: [STORED], ask: { text: "what is wrong here", images: 1, sender: null, memberId: author.id },
  });
  expect(begun.kind).toBe("begun");
  const retry = async (actor: Member) => {
    const answer = await gated(json("/api/orchestrator/ghost", actor, { retryAskId: begun.deputy.askId, clientRequestId: `retry-by-${actor.id}` }), ghostPOST);
    return { status: answer.status, body: await answer.json() };
  };
  const refused = await retry(outsider);
  expect(refused.status).toBe(403);
  expect(refused.body.code).toBe("workspace_forbidden");
  /* Another member, the asker and the owner reach the command, which answers
     about the seat. */
  for (const actor of [teammate, author, owner]) {
    const answered = await retry(actor);
    expect(answered.status, JSON.stringify(answered.body)).toBe(409);
    expect(answered.body.code).toBe("launch_failed");
  }
});

const uploadStore = () => path.join(process.env.LLV_STATE_DIR!, "composer-uploads");
const storedEntries = (directory: string) => fs.existsSync(directory) ? fs.readdirSync(directory) : [];
const taskStores = () => ["tasks", "task-uploaders"].flatMap(name => storedEntries(path.join(process.env.LLV_STATE_DIR!, "attachments", name)));

/** A body whose second part arrives only after `meanwhile` has run. */
function slowBody(parts: [Uint8Array, Uint8Array], meanwhile: () => void) {
  let step = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (step === 1) meanwhile();
      controller.enqueue(parts[step]!);
      if (++step === parts.length) controller.close();
    },
  }, { highWaterMark: 0 });
}

function slowComposerUpload(actor: Member | null, meanwhile: () => void) {
  return composerPOST(new NextRequest("http://localhost/api/composer-upload?project=repo-alpha", {
    method: "POST", headers: headers(actor, { "content-type": "application/octet-stream" }),
    body: slowBody([PNG, PNG], meanwhile), duplex: "half",
  } as never));
}

function slowImageUpload(actor: Member | null, meanwhile: () => void) {
  const encoder = new TextEncoder();
  const head = encoder.encode('--fixture\r\nContent-Disposition: form-data; name="file"; filename="screenshot.png"\r\nContent-Type: image/png\r\n\r\n');
  return gated(new NextRequest("http://localhost/api/task-attachments?project=repo-alpha", {
    method: "POST", headers: headers(actor, { "content-type": "multipart/form-data; boundary=fixture" }),
    body: slowBody([new Uint8Array([...head, ...PNG]), encoder.encode("\r\n--fixture--\r\n")], meanwhile), duplex: "half",
  } as never), attachmentPOST);
}

/* Access to the named project goes while the membership of another stays, so
   the identity gate still passes. */
const loses = {
  "the project": () => teamStore().removeWorkspaceMember(W1, author.id),
  "the session": () => teamStore().updateMember({ ...author, status: "revoked", revokedAt: new Date().toISOString() }),
};

for (const [what, lose] of Object.entries(loses)) test(`a member who loses ${what} while a body is on its way publishes nothing`, async () => {
  foundTeam();
  teamStore().putWorkspaceMember(W2, author.id, "member", owner.id, new Date().toISOString());
  for (const upload of [slowComposerUpload, slowImageUpload]) {
    let ran = false;
    const answer = await upload(author, () => { ran = true; lose(); });
    expect(ran, upload.name).toBe(true);
    expect(answer.status, upload.name).toBe(403);
    expect(storedEntries(uploadStore())).toEqual([]);
    expect(taskStores()).toEqual([]);
    teamStore().updateMember(author);
    teamStore().putWorkspaceMember(W1, author.id, "member", owner.id, new Date().toISOString());
    cookies.set(author.id, mintSession(teamStore(), author.id, "claim", device, Date.now()).value);
  }
});

test("a slow body from a member who keeps access is stored by both upload routes", async () => {
  foundTeam();
  expect((await slowComposerUpload(author, () => {})).status).toBe(200);
  expect((await slowImageUpload(author, () => {})).status).toBe(200);
  expect(storedEntries(uploadStore())).toHaveLength(1);
  expect(taskStores()).toHaveLength(2);
});

test("access removed while the composer upload's manifest is being written leaves no upload", async () => {
  foundTeam();
  teamStore().putWorkspaceMember(W2, author.id, "member", owner.id, new Date().toISOString());
  const files = (await import("node:fs/promises")).default;
  const write = files.writeFile.bind(files);
  let manifests = 0;
  const spy = spyOn(files, "writeFile").mockImplementation((async (target: Parameters<typeof write>[0], ...rest: unknown[]) => {
    await (write as (...args: unknown[]) => Promise<void>)(target, ...rest);
    if (String(target).endsWith("manifest.json")) { manifests++; teamStore().removeWorkspaceMember(W1, author.id); }
  }) as never);
  try {
    expect((await uploadFile(author)).status).toBe(403);
  } finally { spy.mockRestore(); }
  expect(manifests).toBe(1);
  expect(storedEntries(uploadStore())).toEqual([]);
});

test("a team install never lets a browser store a task image, so the next session is asked again", async () => {
  foundTeam();
  const image = await uploadedImage(author);
  for (const reader of [author, owner]) {
    const shown = await readImage(reader, image);
    expect(shown.status).toBe(200);
    expect(shown.headers.get("cache-control")).toBe("private, no-store");
  }
  /* The same address, asked by the next session in that browser: the server
     answers about that person. */
  expect((await readImage(teammate, image)).status).toBe(404);
  await taskWith(author, [image]);
  expect((await readImage(teammate, image)).headers.get("cache-control")).toBe("private, no-store");
});

test("an install without a team keeps caching task images", async () => {
  const image = await uploadedImage(null, "");
  expect((await readImage(null, image, null)).headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
});
