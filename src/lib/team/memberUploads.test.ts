import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import type { Member } from "./contract";

/*
 * A teammate attaches an image and sends it (operator report 2026-11-30): the
 * upload routes were owner-only while every send route was open to the project,
 * so the words arrived and the picture never left the browser. Every request
 * below goes through the identity gate and the route's own workspace gate, as
 * production runs them. The suite owns its state, config and inbox roots; the
 * people, projects and bytes are invented.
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
const { RuntimeJournal } = await import("@/runtime-host/journal");
const { loadTasksForList, mutateTasks } = await import("@/lib/tasks/store");
const { attachmentPath } = await import("@/lib/tasks/attachments");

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
let transcript: string;
const cookies = new Map<string, string>();
let sequence = 0;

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

const createTask = (actor: Member | null, attachments: unknown[]) => gated(json("/api/tasks", actor, {
  project: "repo-alpha", text: "Fix the layout in the screenshot", placement: "unplaced", attachments, clientRequestId: `task-fixture-${++sequence}`,
}), tasksPOST);

async function sendTask(actor: Member | null, taskId: string): Promise<{ status: number; delivered: string[] }> {
  const delivered: string[] = [];
  const handler = (taskSendPOST as unknown as { withDependencies: (request: NextRequest, ctx: { params: Promise<{ id: string }> }, dependencies: unknown) => Promise<Response> }).withDependencies;
  const route = workspaceRoute("/api/tasks/[id]/send", (request: NextRequest, ctx: { params: Promise<{ id: string }> }) => handler(request, ctx, {
    loadTasks: loadTasksForList, mutateTasks, recordOperatorRequest: () => null,
    listFiles: async () => [{ path: transcript, root: "codex-sessions", name: "session.jsonl", project: "repo-alpha", title: "Fixture", engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1, activity: "recent", derivationComplete: true, proc: "done", pid: null, model: null, pendingQuestion: null, waitingInput: null }],
    deliverConversationMessage: async (message: { text: string }) => { delivered.push(message.text); return { ok: true, outcome: "delivered-to-live", target: "fixture" }; },
  }));
  const answer = await gated(json(`/api/tasks/${taskId}/send`, actor, { paths: [transcript] }), request => route(request, { params: Promise.resolve({ id: taskId }) }));
  return { status: answer.status, delivered };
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
  const registry = new AgentRegistry(path.join(root, "registry.json"));
  setAgentRegistryForTests(registry);
  transcript = path.join(root, "session.jsonl");
  const receipt = registry.beginSpawn("codex", root, { project: "repo-alpha", title: "Workspace conversation" });
  registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: ["00000000", "0000", "4000", "8000", "000000000001"].join("-") }, artifactPath: transcript, cwd: root, accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  conversationId = receipt.conversationId;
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

test.each(SEND_ROUTES)("another member's and the owner's uploads are refused on %s", async (url, send) => {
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

test("a member cannot read or attach an image another member or the owner uploaded", async () => {
  foundTeam();
  const before = loadTasksForList().length;
  let seed = 0;
  for (const [holder, thief] of [[author, teammate], [owner, author]] as const) {
    const image = await uploadedImage(holder, undefined, ++seed);
    const shown = await readImage(thief, image);
    expect(shown.status).toBe(404);
    /* The same words a missing file gets: guessing an address learns nothing. */
    expect(await shown.json()).toEqual({ error: "attachment not found" });
    const created = await createTask(thief, [image]);
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual({ error: "attachment not found in store" });
    /* One foreign picture beside an own one refuses the whole task. */
    const mixed = await createTask(thief, [await uploadedImage(thief, undefined, 100 + seed), image]);
    expect(mixed.status).toBe(400);
  }
  expect(loadTasksForList()).toHaveLength(before);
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
  expect((await createTask(null, [image])).status).toBe(200);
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
