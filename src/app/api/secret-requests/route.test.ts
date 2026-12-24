import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { secretRequestsPOST, secretRequestsReadPOST } from "@/lib/secretRequests/agentHttp";
import type { SecretCallerWorld } from "@/lib/secretRequests/caller";
import { findSecretRequestRecord, secretRequestRecords } from "@/lib/secretRequests/store";
import { WORKSPACE_ROUTES } from "@/lib/team/workspaceRoutes";
import { POST as readRoute } from "./read/route";
import { POST as createRoute } from "./route";

/* docs/design/secure-secret-input.md §13 test 5: the agent routes. The caller
   comes from the capability; the world around it is fixed here. */

const NOW = Date.UTC(2026, 10, 26, 9);
const ORIGIN = "http://127.0.0.1:8898";
const envKeys = ["LLV_STATE_DIR", "LLV_SECRET_ROOTS", "LLV_STAGING"] as const;
let restore: (string | undefined)[];
let restoreClock: () => void;
let root: string;
let project: string;

const capabilities: Record<string, string> = {
  seat: "S".repeat(43), child: "C".repeat(43), sibling: "B".repeat(43), manual: "M".repeat(43), foreign: "F".repeat(43),
};
const digests = new Map<string, string>();
const world: SecretCallerWorld = {
  conversation(id) {
    const rows: Record<string, ReturnType<SecretCallerWorld["conversation"]>> = {
      seat: { project: "project", role: "orchestrator", title: "Seat", engine: "codex", model: null },
      child: { project: "project", launcher: "seat", role: "builder", title: "Child", engine: "claude", model: "opus" },
      sibling: { project: "project", launcher: "seat", role: "reviewer", title: "Sibling", engine: "codex", model: null },
      manual: { project: "project", role: null, title: "Manual", engine: "codex", model: null },
      foreign: { project: "other", role: "orchestrator", title: "Other seat", engine: "codex", model: null },
    };
    return rows[id] ?? null;
  },
  stages: () => [],
  seat: key => key === "project" ? "seat" : key === "other" ? "foreign" : null,
  canonical: key => key,
};

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "secret-agent-routes-")));
  project = path.join(root, "project");
  fs.mkdirSync(project);
  restore = envKeys.map(key => process.env[key]);
  process.env.LLV_STATE_DIR = path.join(root, "state");
  process.env.LLV_SECRET_ROOTS = project;
  delete process.env.LLV_STAGING;
  const clock = spyOn(Date, "now").mockReturnValue(NOW);
  restoreClock = () => clock.mockRestore();
  const { createHash } = await import("node:crypto");
  for (const [id, capability] of Object.entries(capabilities)) digests.set(createHash("sha256").update(capability).digest("hex"), id);
  setCallerConversationResolverForTests(digest => digests.get(digest) ?? null);
});

afterEach(() => {
  setCallerConversationResolverForTests(null);
  restoreClock();
  envKeys.forEach((key, index) => {
    if (restore[index] === undefined) delete process.env[key];
    else process.env[key] = restore[index];
  });
  fs.rmSync(root, { recursive: true, force: true });
});

function request(route: string, who: string | null, body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(`${ORIGIN}${route}`, {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { host: "127.0.0.1:8898", "content-type": "application/json",
      ...(who ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: capabilities[who]! } : {}), ...headers },
  });
}
const create = (who: string | null, body: Record<string, unknown>, headers?: Record<string, string>) =>
  secretRequestsPOST(request("/api/secret-requests", who, body, headers), () => world);
const read = (who: string | null, body: Record<string, unknown>) =>
  secretRequestsReadPOST(request("/api/secret-requests/read", who, body), () => world);
const fileAsk = (key: string, name = key, extra: Record<string, unknown> = {}) =>
  ({ clientRequestId: key, purpose: `Ask ${key}`, destination: { kind: "file", path: path.join(project, name) }, ...extra });
async function answer(response: Promise<Response>, status: number) {
  const result = await response;
  expect(result.status).toBe(status);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  return await result.json();
}

test("the routes are project-gated agent routes, and a call without a capability or from another origin changes nothing", async () => {
  expect(WORKSPACE_ROUTES["/api/secret-requests"]).toBe("project");
  expect(WORKSPACE_ROUTES["/api/secret-requests/read"]).toBe("project");
  expect(await answer(createRoute(request("/api/secret-requests", null, fileAsk("anonymous"))), 403)).toMatchObject({ code: "secret_caller_not_allowed" });
  expect(await answer(readRoute(request("/api/secret-requests/read", null, {})), 403)).toMatchObject({ code: "secret_caller_not_allowed" });
  expect((await create("seat", fileAsk("cross"), { origin: "https://foreign.example", "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect(await answer(create("manual", fileAsk("manual")), 403)).toMatchObject({ code: "secret_caller_not_allowed" });
  expect(await secretRequestRecords()).toEqual([]);
  /* Another project's seat is admitted for its own project; this project's seat never reads it. */
  const foreign = await answer(create("foreign", fileAsk("foreign")), 200);
  expect(findSecretRequestRecord(foreign.requestId)?.project).toBe("other");
  expect(await answer(read("seat", { requestId: foreign.requestId }), 404)).toMatchObject({ code: "secret_request_not_found" });
  expect((await answer(read("seat", {}), 200)).requests).toEqual([]);
});

test("a lost answer converges on one record; a changed argument under the same key is refused", async () => {
  const first = await answer(create("child", fileAsk("same")), 200);
  const again = await answer(create("child", fileAsk("same")), 200);
  expect(again.requestId).toBe(first.requestId);
  expect(await secretRequestRecords()).toHaveLength(1);
  expect(await answer(create("child", fileAsk("same", "other-name")), 409)).toMatchObject({ code: "idempotency_conflict" });
  /* The same key from another caller is another request. */
  const sibling = await answer(create("sibling", fileAsk("same", "sibling")), 200);
  expect(sibling.requestId).not.toBe(first.requestId);
  expect(findSecretRequestRecord(first.requestId)?.requester).toMatchObject({ conversationId: "child", role: "builder", seat: { conversationId: "seat", title: "Seat" } });
});

test("inputs are strict: unknown fields, a value-bearing field, a foreign task and a cancel with extra fields are refused", async () => {
  for (const body of [
    { ...fileAsk("unknown"), value: "inline" },
    { ...fileAsk("pattern"), pattern: ".*" },
    { ...fileAsk("task"), taskId: "task-that-does-not-exist" },
    { clientRequestId: "cancel-extra", cancelRequestId: `sr_${"0".repeat(32)}`, purpose: "extra" },
    { clientRequestId: "cancel-bad", cancelRequestId: "not-an-id" },
    { purpose: "no key", destination: { kind: "file", path: path.join(project, "nokey") } },
  ]) expect(await answer(create("seat", body), 400)).toMatchObject({ code: "secret_request_input" });
  expect(await answer(secretRequestsPOST(request("/api/secret-requests", "seat", "not json"), () => world), 400)).toMatchObject({ code: "secret_request_input" });
  expect(await answer(secretRequestsPOST(request("/api/secret-requests", "seat", JSON.stringify({ ...fileAsk("big"), purpose: "x".repeat(40_000) })), () => world), 400))
    .toMatchObject({ code: "secret_request_input" });
  expect(await secretRequestRecords()).toEqual([]);
});

test("three open requests per conversation and staging are refused before anything is stored", async () => {
  for (const key of ["one", "two", "three"]) await answer(create("child", fileAsk(key)), 200);
  expect(await answer(create("child", fileAsk("four")), 409)).toMatchObject({ code: "secret_too_many_open" });
  await answer(create("sibling", fileAsk("sibling-one")), 200);
  process.env.LLV_STAGING = "1";
  expect(await answer(create("seat", fileAsk("staging")), 409)).toMatchObject({ code: "staging" });
  expect(await secretRequestRecords()).toHaveLength(4);
});

test("only the requester withdraws, a repeat answers the same withdrawal, and the seat reads its project's requests", async () => {
  const asked = await answer(create("child", fileAsk("withdraw")), 200);
  expect(await answer(create("sibling", { clientRequestId: "steal", cancelRequestId: asked.requestId }), 404)).toMatchObject({ code: "secret_request_not_found" });
  expect(await answer(create("seat", { clientRequestId: "seat-cancel", cancelRequestId: asked.requestId }), 404)).toMatchObject({ code: "secret_request_not_found" });
  expect(await answer(read("sibling", { requestId: asked.requestId }), 404)).toMatchObject({ code: "secret_request_not_found" });
  expect(await answer(read("foreign", { requestId: asked.requestId }), 404)).toMatchObject({ code: "secret_request_not_found" });

  const seatView = await answer(read("seat", { requestId: asked.requestId }), 200);
  expect(seatView).toMatchObject({ state: "pending", requester: { conversationId: "child", role: "builder", title: "Child" } });
  const own = await answer(read("child", { requestId: asked.requestId }), 200);
  expect(own).not.toHaveProperty("requester");

  const withdrawn = await answer(create("child", { clientRequestId: "cancel", cancelRequestId: asked.requestId }), 200);
  expect(withdrawn).toMatchObject({ state: "cancelled", endedBy: "requester", endedAt: new Date(NOW).toISOString() });
  expect(await answer(create("child", { clientRequestId: "cancel-again", cancelRequestId: asked.requestId }), 200)).toMatchObject({ state: "cancelled" });

  await answer(create("sibling", fileAsk("sibling-ask")), 200);
  const seatList = await answer(read("seat", { limit: 20 }), 200);
  expect(seatList.requests.map((row: { requester: { conversationId: string } }) => row.requester.conversationId).sort()).toEqual(["child", "sibling"]);
  expect((await answer(read("child", {}), 200)).requests).toHaveLength(1);
  expect((await answer(read("seat", { state: "cancelled" }), 200)).requests).toHaveLength(1);
  expect(await answer(read("seat", { limit: 21 }), 400)).toMatchObject({ code: "secret_request_input" });
  expect(await answer(read("seat", { requestId: asked.requestId, limit: 1 }), 400)).toMatchObject({ code: "secret_request_input" });
});

test("no answer carries a value field, and an expired request is recorded by the list read", async () => {
  const asked = await answer(create("child", fileAsk("expiring", "expiring", { expiresInMinutes: 5 })), 200);
  expect(Object.keys(asked).sort()).toEqual(["createdAt", "destination", "expiresAt", "next", "purpose", "reference", "requestId", "state"]);
  restoreClock();
  const later = spyOn(Date, "now").mockReturnValue(NOW + 6 * 60_000);
  restoreClock = () => later.mockRestore();
  const listed = await answer(read("child", {}), 200);
  expect(listed.requests).toEqual([expect.objectContaining({ requestId: asked.requestId, state: "expired", endedBy: "expiry" })]);
  expect(findSecretRequestRecord(asked.requestId)?.state).toBe("expired");
  expect(await answer(create("child", { clientRequestId: "late-cancel", cancelRequestId: asked.requestId }), 409)).toMatchObject({ code: "secret_not_pending" });
});

test("a replaced seat reads back the request it made and may not make another", async () => {
  const first = await answer(create("seat", fileAsk("before")), 200);
  const replaced: SecretCallerWorld = { ...world, seat: key => key === "project" ? "successor" : world.seat(key),
    conversation: id => id === "seat" ? { ...world.conversation(id)!, role: null } : world.conversation(id) };
  const later = (body: Record<string, unknown>) => secretRequestsPOST(request("/api/secret-requests", "seat", body), () => replaced);
  expect((await answer(later(fileAsk("before")), 200)).requestId).toBe(first.requestId);
  expect(await answer(later(fileAsk("before", "other-name")), 409)).toMatchObject({ code: "idempotency_conflict" });
  expect(await answer(later(fileAsk("after")), 403)).toMatchObject({ code: "secret_caller_not_allowed" });
  expect(await secretRequestRecords()).toHaveLength(1);
});
