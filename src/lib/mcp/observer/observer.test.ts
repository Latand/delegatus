import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { DELETE as observerDELETE, GET as observerGET, POST as observerPOST } from "@/app/api/observer/mcp/route";
import { MUTATING_MCP_TOOL_NAMES, type McpToolName } from "@/lib/mcp/server";
import { connectThroughOAuth } from "@/lib/oauth/oauthFlow.fixture";
import { setOAuthClockForTests } from "@/lib/oauth/server";
import { proxy } from "@/proxy";
import type { LifecycleEvent } from "@/lib/lifecycle/journal";
import type { CachedPullRequest } from "@/lib/forge/workLinks";
import { type Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore, type TeamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { WORKSPACE_ROUTES } from "@/lib/team/workspaceRoutes";
import type { BoardTask } from "@/lib/tasks/types";

import { setObserverHttpDependenciesForTests } from "./http";
import { OBSERVER_TOOL_NAMES, OBSERVER_WRAPPED_MCP_TOOLS, type ObserverSources } from "./tools";

const HOST = "observer.example.com";
const ORIGIN = `https://${HOST}`;
const START = Date.parse("2030-03-01T10:00:00.000Z");
const W_ALPHA = `w_${"a".repeat(32)}`;
const W_BETA = `w_${"b".repeat(32)}`;

let root: string;
let store: TeamStore;
let now: number;
let owner: Member;
let member: Member;
let outsider: Member;
const cookies = new Map<string, string>();
const saved = { state: process.env.LLV_STATE_DIR, token: process.env.LLV_TOKEN, origin: process.env.LLV_PUBLIC_ORIGIN };
const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };

const at = (offsetMinutes: number) => new Date(START + offsetMinutes * 60_000).toISOString();
function task(id: string, project: string, extra: Partial<BoardTask> = {}): BoardTask {
  return { id, project, text: `${id} title\nmore text`, status: "inbox", placement: "unplaced", assignments: [], createdAt: at(0), updatedAt: at(1), ...extra } as BoardTask;
}
const STATUS_BY = { actor: { kind: "operator" as const }, from: "inbox" as const, at: at(3) };
const TASKS = [
  task("task-alpha", "repo-alpha", { dueAt: at(600), statusBy: STATUS_BY, hold: { kind: "operator", note: "needs the owner", since: at(2) } } as Partial<BoardTask>),
  task("task-alpha-hidden", "repo-alpha", { board: "hidden" } as Partial<BoardTask>),
  task("task-beta", "repo-beta", { hold: { kind: "operator", note: "beta hold", since: at(2) } } as Partial<BoardTask>),
];
const event = (seq: number, project: string, minute: number): LifecycleEvent => ({ id: `event-${seq}`, seq, at: at(minute), type: "stage_started", state: "running",
  project, pipelineId: `pipe-${project}`, stageId: null, attempt: null, conversationId: null, role: null } as unknown as LifecycleEvent);
const pull = (number: number, state: CachedPullRequest["state"], minute: number): CachedPullRequest => ({ number, state, title: `PR ${number}`,
  url: `https://github.com/example/alpha/pull/${number}`, headRefName: `branch-${number}`, createdAt: at(minute), checkedAt: at(minute + 1) } as CachedPullRequest);
const calls: Array<{ name: string; args: unknown }> = [];

const sources: ObserverSources = {
  projects: async () => [
    { project: "repo-alpha", displayName: "Alpha", liveSeat: true, openTaskCount: 2 },
    { project: "repo-beta", displayName: "Beta", liveSeat: false, openTaskCount: 1 },
  ],
  listTasks: async (args) => { calls.push({ name: "list_tasks", args }); return { tasks: TASKS.filter((row) => !args.project || row.project === args.project), nextCursor: null }; },
  getTask: async (args) => {
    const found = TASKS.find((row) => row.id === args.taskId);
    if (!found) throw new Error("task not found");
    return { taskId: found.id, task: found, workLinks: { pullRequests: [{ number: 7 }] } };
  },
  workLinks: async () => ({ pullRequests: [{ number: 7 }] }),
  needsYou: async (project) => ({ project, entries: [{ kind: "form", id: `form-${project}` }] }),
  tasks: async () => TASKS,
  legatusDecisions: async () => ({ decisions: [
    { reviewId: "review-3", at: at(30), project: "repo-beta", subject: "beta" },
    { reviewId: "review-2", at: at(20), project: "repo-alpha", subject: "alpha new" },
    { reviewId: "review-1", at: at(10), project: "repo-alpha", subject: "alpha old" },
  ], nextBefore: null }),
  legatusScreen: async (allows, isOwner) => ({ owner: isOwner, seats: ["repo-alpha", "repo-beta"].filter(allows) }),
  seatConversation: async (project) => `conversation-${project}`,
  conversationMessages: async (args) => { calls.push({ name: "conversation_messages", args }); return { records: [{ role: "assistant", text: "seat reply" }] }; },
  journal: async () => ({ events: [event(1, "repo-alpha", 5), event(2, "repo-beta", 6), event(3, "repo-alpha", 40)], lastSeq: 3 }),
  deployments: async () => ({ deployments: [{ deploymentId: "deployment-1", state: "succeeded" }] }),
  pullRequests: async (project) => project === "repo-alpha"
    ? { repository: "example/alpha", pulls: [pull(7, "open", 3), pull(6, "merged", 2)] }
    : { repository: "example/beta", pulls: [pull(9, "open", 4)] },
};

function person(id: string, role: Member["role"] = "member"): Member {
  const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: new Date(now).toISOString(), createdBy: "claim", revokedAt: null };
  store.insertMember(row);
  cookies.set(id, mintSession(store, id, "claim", { surface: "desktop", browser: "chrome" }, now).value);
  return row;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "observer-mcp-"));
  process.env.LLV_STATE_DIR = root;
  process.env.LLV_TOKEN = crypto.randomBytes(24).toString("base64url");
  process.env.LLV_PUBLIC_ORIGIN = `${ORIGIN}/`;
  resetTeamStoreForTests();
  cookies.clear();
  calls.length = 0;
  now = START;
  setOAuthClockForTests(() => now);
  setObserverHttpDependenciesForTests({ sources: () => sources });
  store = teamStore();
  owner = person("m_owner", "owner");
  member = person("m_member");
  outsider = person("m_outsider");
  createWorkspace(store, owner, { id: W_ALPHA, name: "Alpha", projects: ["repo-alpha"] });
  createWorkspace(store, owner, { id: W_BETA, name: "Beta", projects: ["repo-beta"] });
  store.putWorkspaceMember(W_ALPHA, member.id, "member", owner.id, new Date(now).toISOString());
});

afterEach(() => {
  setObserverHttpDependenciesForTests(null);
  setOAuthClockForTests(null);
  resetTeamStoreForTests();
  restore("LLV_STATE_DIR", saved.state);
  restore("LLV_TOKEN", saved.token);
  restore("LLV_PUBLIC_ORIGIN", saved.origin);
  fs.rmSync(root, { recursive: true, force: true });
});

let rpcId = 0;
function rpc(token: string | null, method: string, params: Record<string, unknown> = {}, host = HOST): Request {
  rpcId += 1;
  return new Request(`https://${host}/api/observer/mcp`, { method: "POST", headers: {
    host, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }) });
}

async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; json: Record<string, unknown> | null }> {
  const response = await observerPOST(rpc(token, "tools/call", { name, arguments: args }));
  expect(response.status, name).toBe(200);
  const body = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  const text = body.result.content[0]!.text;
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = null; }
  return { isError: body.result.isError === true, text, json };
}

const tokenFor = async (actor: Member) => (await connectThroughOAuth(ORIGIN, cookies.get(actor.id)!)).access;

describe("read-only surface", () => {
  test("no observer tool, and no Viewer tool it wraps, is a mutating MCP tool", () => {
    for (const name of [...OBSERVER_TOOL_NAMES, ...OBSERVER_WRAPPED_MCP_TOOLS]) {
      expect(MUTATING_MCP_TOOL_NAMES.has(name as McpToolName), name).toBe(false);
    }
    expect(OBSERVER_TOOL_NAMES).toHaveLength(10);
  });

  test("tools/list names the ten tools, each marked read-only", async () => {
    const token = await tokenFor(owner);
    const response = await observerPOST(rpc(token, "tools/list"));
    const body = await response.json() as { result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }> } };
    expect(body.result.tools.map((row) => row.name).sort()).toEqual([...OBSERVER_TOOL_NAMES].sort());
    for (const row of body.result.tools) expect(row.annotations, row.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  test("stateless transport: initialize answers in JSON; GET and DELETE answer 405", async () => {
    const token = await tokenFor(owner);
    const response = await observerPOST(rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(((await response.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("delegatus-observer");
    expect(observerGET().status).toBe(405);
    expect(observerDELETE().status).toBe(405);
  });
});

describe("authorization", () => {
  test("no token, a malformed token or an unknown token: 401 with the challenge; another Host: 404", async () => {
    for (const token of [null, "short", crypto.randomBytes(32).toString("base64url")]) {
      const response = await observerPOST(rpc(token, "tools/list"));
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/observer/mcp"`);
    }
    const token = await tokenFor(owner);
    for (const host of ["127.0.0.1:8898", "localhost:8898"]) expect((await observerPOST(rpc(token, "tools/list", {}, host))).status).toBe(404);
  });

  test("a member removed after consenting is refused on the next call", async () => {
    const token = await tokenFor(member);
    expect((await observerPOST(rpc(token, "tools/list"))).status).toBe(200);
    store.updateMember({ ...member, status: "revoked", revokedAt: new Date(now).toISOString() });
    expect((await observerPOST(rpc(token, "tools/list"))).status).toBe(401);
  });

  test("sixty calls a minute per token, then 429 until the minute passes; calls are audited without the token", async () => {
    const token = await tokenFor(member);
    for (let call = 0; call < 60; call++) expect((await observerPOST(rpc(token, "tools/list"))).status, `call ${call}`).toBe(200);
    const limited = await observerPOST(rpc(token, "tools/list"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    now += 60_001;
    expect((await tool(token, "list_projects")).isError).toBe(false);
    const audit = store.oauth().auditRows(200);
    expect(audit.filter((row) => row.event === "rate_limited")).toHaveLength(1);
    expect(audit.find((row) => row.event === "call")).toMatchObject({ memberId: member.id, detail: { tool: "list_projects", outcome: "ok" } });
    expect(JSON.stringify(audit).includes(token)).toBe(false);
  });
});

describe("the ten tools", () => {
  test("the owner gets data from every tool", async () => {
    const token = await tokenFor(owner);
    const answers = {
      list_projects: await tool(token, "list_projects"),
      list_cards: await tool(token, "list_cards"),
      get_card: await tool(token, "get_card", { taskId: "task-beta" }),
      list_waiting_on_owner: await tool(token, "list_waiting_on_owner", { project: "repo-beta" }),
      legatus_decisions: await tool(token, "legatus_decisions"),
      legatus_status: await tool(token, "legatus_status"),
      orchestrator_messages: await tool(token, "orchestrator_messages", { project: "repo-beta" }),
      events_since: await tool(token, "events_since"),
      deployments: await tool(token, "deployments"),
      list_pull_requests: await tool(token, "list_pull_requests", { state: "all" }),
    };
    for (const [name, answer] of Object.entries(answers)) expect(answer.isError, `${name}: ${answer.text}`).toBe(false);
    expect(answers.list_projects.json).toMatchObject({ count: 2 });
    expect(answers.list_cards.json).toMatchObject({ count: 3 });
    expect(answers.get_card.json).toMatchObject({ taskId: "task-beta", workLinks: { pullRequests: [{ number: 7 }] } });
    expect(answers.list_waiting_on_owner.json).toMatchObject({ project: "repo-beta", heldByOwnerCount: 1 });
    expect(answers.legatus_decisions.json).toMatchObject({ count: 3 });
    expect(answers.legatus_status.json).toEqual({ owner: true, seats: ["repo-alpha", "repo-beta"] });
    expect(answers.events_since.json).toMatchObject({ count: 3, journalSeq: 3 });
    expect(answers.deployments.json).toMatchObject({ deployments: [{ deploymentId: "deployment-1" }] });
    expect((answers.list_pull_requests.json!.pullRequests as Array<{ number: number }>).map((row) => row.number)).toEqual([9, 7, 6]);
  });

  test("a compact card row carries hold, dueAt, statusBy and board, hidden cards included", async () => {
    const token = await tokenFor(owner);
    const cards = (await tool(token, "list_cards", { project: "repo-alpha" })).json!.cards as Array<Record<string, unknown>>;
    expect(cards).toEqual([
      expect.objectContaining({ id: "task-alpha", title: "task-alpha title", board: "shown", dueAt: at(600), statusBy: STATUS_BY,
        hold: { kind: "operator", note: "needs the owner", since: at(2) } }),
      expect.objectContaining({ id: "task-alpha-hidden", board: "hidden", hidden: true }),
    ]);
    expect(calls.find((call) => call.name === "list_tasks")?.args).toMatchObject({ project: "repo-alpha", full: true });
  });

  test("a member sees only the projects of their workspaces, in every tool", async () => {
    const token = await tokenFor(member);
    expect((await tool(token, "list_projects")).json).toEqual({ projects: [{ project: "repo-alpha", displayName: "Alpha", openTaskCount: 2, liveSeat: true }], count: 1 });
    expect(((await tool(token, "list_cards")).json!.cards as Array<{ project: string }>).every((card) => card.project === "repo-alpha")).toBe(true);
    for (const [name, args] of [
      ["list_cards", { project: "repo-beta" }], ["get_card", { taskId: "task-beta" }], ["list_waiting_on_owner", { project: "repo-beta" }],
      ["orchestrator_messages", { project: "repo-beta" }], ["events_since", { project: "repo-beta" }], ["list_pull_requests", { project: "repo-beta" }],
      ["deployments", {}],
    ] as const) {
      const answer = await tool(token, name, args);
      expect(answer.isError, name).toBe(true);
      expect(answer.text, name).not.toContain("beta title");
    }
    expect(((await tool(token, "legatus_decisions")).json!.decisions as Array<{ project: string }>).map((row) => row.project)).toEqual(["repo-alpha", "repo-alpha"]);
    expect((await tool(token, "legatus_status")).json).toEqual({ owner: false, seats: ["repo-alpha"] });
    expect(((await tool(token, "events_since")).json!.events as Array<{ seq: number }>).map((row) => row.seq)).toEqual([1, 3]);
    expect(((await tool(token, "list_pull_requests", { state: "all" })).json!.pullRequests as Array<{ repository: string }>).map((row) => row.repository)).toEqual(["example/alpha", "example/alpha"]);
    expect((await tool(token, "list_waiting_on_owner", { project: "repo-alpha" })).json).toMatchObject({ heldByOwnerCount: 1 });
  });

  test("a member in no workspace reads nothing", async () => {
    const token = await tokenFor(outsider);
    expect((await tool(token, "list_projects")).json).toEqual({ projects: [], count: 0 });
    expect((await tool(token, "list_cards")).json).toMatchObject({ cards: [], count: 0 });
    expect((await tool(token, "legatus_decisions")).json).toMatchObject({ decisions: [] });
  });

  test("filters: legatus_decisions since, events_since since and afterSeq, orchestrator text cut unless full", async () => {
    const token = await tokenFor(owner);
    expect(((await tool(token, "legatus_decisions", { since: at(15) })).json!.decisions as Array<{ reviewId: string }>).map((row) => row.reviewId)).toEqual(["review-3", "review-2"]);
    expect(((await tool(token, "events_since", { since: at(6) })).json!.events as Array<{ seq: number }>).map((row) => row.seq)).toEqual([2, 3]);
    expect((await tool(token, "events_since", { afterSeq: 1, limit: 1 })).json).toMatchObject({ count: 1, remaining: 1, nextAfterSeq: 2 });
    expect((await tool(token, "events_since", { since: "not a time" })).isError).toBe(true);
    await tool(token, "orchestrator_messages", { project: "repo-alpha" });
    await tool(token, "orchestrator_messages", { project: "repo-alpha", full: true });
    expect(calls.filter((call) => call.name === "conversation_messages").map((call) => (call.args as { maxChars: number }).maxChars)).toEqual([600, 16_000]);
  });
});

describe("the perimeter", () => {
  function proxied(pathname: string, init: { method?: string; host?: string; bearer?: string; headers?: Record<string, string> } = {}) {
    const host = init.host ?? HOST;
    return proxy(new NextRequest(`https://${host}${pathname}`, { method: init.method ?? "GET",
      headers: { host, ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}), ...init.headers } }));
  }
  const passes = (response: Response) => response.headers.get("x-middleware-next") === "1";

  test("the observer endpoint and the public OAuth paths pass without the key or a session, on the public origin only", async () => {
    const token = await tokenFor(owner);
    expect(passes(proxied("/api/observer/mcp", { method: "POST", bearer: token, headers: { origin: "http://localhost:6274" } }))).toBe(true);
    for (const pathname of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/api/observer/mcp"]) expect(passes(proxied(pathname)), pathname).toBe(true);
    for (const pathname of ["/oauth/register", "/oauth/token", "/oauth/revoke"]) expect(passes(proxied(pathname, { method: "POST" })), pathname).toBe(true);
    expect(passes(proxied("/api/observer/mcp", { method: "POST", host: "localhost", bearer: token }))).toBe(false);
    expect(passes(proxied("/oauth/token", { method: "POST", host: "localhost" }))).toBe(false);
    expect(passes(proxied("/api/observer/mcp/extra", { method: "POST", bearer: token }))).toBe(false);
  });

  test("the consent page: a signed-out browser is sent to sign in; a member's session reaches the handler", async () => {
    const signedOut = proxied("/oauth/authorize?client_id=x", { headers: { "sec-fetch-mode": "navigate", accept: "text/html" } });
    expect(signedOut.status).toBe(307);
    expect(new URL(signedOut.headers.get("location")!).pathname).toBe("/sign-in");
    const cookie = `${MEMBER_COOKIE}=${cookies.get(member.id)}`;
    expect(passes(proxied("/oauth/authorize?client_id=x", { headers: { cookie } }))).toBe(true);
    expect(passes(proxied("/oauth/authorize", { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } }))).toBe(true);
  });

  test("an OAuth access token opens no other route: every API route answers exactly as it does without it", async () => {
    const token = await tokenFor(owner);
    const routes = Object.keys(WORKSPACE_ROUTES).filter((route) => route !== "/api/observer/mcp")
      .map((route) => route.replace(/\[\.\.\.[^\]]+\]/g, "a/b").replace(/\[[^\]]+\]/g, "fixture"));
    expect(routes.length).toBeGreaterThan(100);
    for (const route of routes) {
      for (const method of ["GET", "POST"]) {
        const without = proxied(route, { method, headers: { origin: ORIGIN } });
        const withToken = proxied(route, { method, bearer: token, headers: { origin: ORIGIN } });
        expect({ route, method, status: withToken.status, passes: passes(withToken) }).toEqual({ route, method, status: without.status, passes: passes(without) });
      }
    }
    for (const route of ["/api/tasks", "/api/board", "/api/mcp", "/api/team/sessions", "/api/runtime/deployments", "/api/legatus"]) {
      expect(passes(proxied(route, { bearer: token })), route).toBe(false);
    }
  });
});
