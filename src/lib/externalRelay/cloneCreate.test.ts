import { afterAll, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ExternalRelayError } from "./client";
import {
  cancelCloneRequest,
  checkCloneRequest,
  createCloneRequest,
  setClonePhoto,
} from "./cloneCreate";
import { relayActivity } from "./activity";
import { refreshRelayTargets, refreshTargetsForRead } from "./poller";
import { readRelayStore, updateRelayStore, type PairedRelay } from "./store";
import { startTestRelay } from "./testRelay";

const state = fs.mkdtempSync(path.join(os.tmpdir(), "relay-clone-state-"));
process.env.LLV_STATE_DIR = state;
afterEach(() => fs.rmSync(path.join(state, "external-relay"), { recursive: true, force: true }));
afterAll(() => fs.rmSync(state, { recursive: true, force: true }));

const CREATE_URL = "https://t.me/newbot/manager_bot/nichna_sova_bot?name=%D0%9D%D1%96%D1%87%D0%BD%D0%B0";
const limits = { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 };

function pair(origin: string, features: string[] = ["clone_create"]): PairedRelay {
  const relay: PairedRelay = {
    id: "celestia", origin, api_base: `${origin}/v1`, name: "Fake relay", description: "",
    credential: "c".repeat(43), features,
    owner: { namespace: "test", id: "owner", display_name: "Owner", handle: "@owner" },
    pairedAt: "2026-10-11T12:00:00Z", paused: true, limits,
    targets: [{ id: "old", name: "Old", answered_by: "install", fallback: "service", enabled: true, engine: "claude",
      model: null, effort: null, project: null, concurrency: 1, hardCapMinutes: 30 }],
  };
  updateRelayStore((store) => ({ ...store, relays: [relay] }));
  return relay;
}
const stored = () => readRelayStore().relays.find((relay) => relay.id === "celestia")!;
async function refused(promise: Promise<unknown>): Promise<ExternalRelayError> {
  try { await promise; } catch (error) { if (error instanceof ExternalRelayError) return error; throw error; }
  throw new Error("expected a refusal");
}


test("a settings read picks up clone_create from the descriptor without a new pairing, and a failed descriptor read is no request outcome", async () => {
  let features: string[] | null = ["requester_context", "clone_create"];
  let descriptorReads = 0;
  const server = await startTestRelay((req) => {
    if (req.url === "/.well-known/delegatus-relay.json") {
      descriptorReads++;
      if (!features) return { status: 503 };
      return { body: { protocol: "delegatus-relay", versions: [1], name: "Fake relay", description: "", api_base: `${server.origin}/v1`, kinds: ["answer"],
        liveness: { poll_freshness_s: 60, claim_window_s: 5, ack_window_s: 10, heartbeat_interval_s: 10, stall_window_s: 45 }, limits, features } };
    }
    if (req.url === "/v1/targets") return { body: { targets: [{ target_id: "old", name: "Old", answered_by: "install", fallback: "service" }] } };
    return { status: 404 };
  });
  try {
    pair(server.origin, ["requester_context"]);
    await refreshTargetsForRead(5_000);
    expect(stored().features).toEqual(["requester_context", "clone_create"]);
    expect(descriptorReads).toBe(1);
    // At most every five minutes from the settings page.
    await refreshTargetsForRead(5_000);
    expect(descriptorReads).toBe(1);

    const other = { ...pair(server.origin, ["requester_context"]), id: "other" };
    updateRelayStore((store) => ({ ...store, relays: [other] }));
    features = null;
    await refreshTargetsForRead(5_000);
    expect(descriptorReads).toBe(2);
    expect(readRelayStore().relays[0]!.features).toEqual(["requester_context"]);
    expect(relayActivity("other").lastOutcome).toBeNull();
  } finally { await server.close(); }
});

test("validates the feature, requested name, username and Telegram confirmation link", async () => {
  let calls = 0;
  const server = await startTestRelay(() => {
    calls++;
    return { status: 201, body: { request_id: "draft", expires_at: "2099-01-01T00:10:00Z", create_url: "https://relay.example/newbot/test" } };
  });
  const create = (name = "Night Owl", username = "night_owl_bot") => createCloneRequest("celestia", { name, username });
  try {
    pair(server.origin, []);
    expect(await refused(create())).toMatchObject({ code: "clone_create_unsupported" });
    pair(server.origin);
    expect(await refused(create(""))).toMatchObject({ code: "refused_here" });
    expect(await refused(create("Night Owl", "night_owl"))).toMatchObject({ code: "refused_here" });
    expect(calls).toBe(0);
    expect(await refused(create())).toMatchObject({ code: "malformed" });
    expect(calls).toBe(1);
    expect(stored().cloneRequest).toBeUndefined();
  } finally { await server.close(); }
});

test("serializes concurrent creates and handles a missing relay cancellation id", async () => {
  const calls: string[] = [];
  const server = await startTestRelay((req, input) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method === "POST") {
      expect(input).toEqual({ name: "Night Owl", username: "night_owl_bot", photo: null });
      return { status: 201, body: { status: "pending", request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z" } };
    }
    if (req.method === "PATCH") {
      expect(input).toEqual({ photo: null });
      return { body: { status: "pending", request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z" } };
    }
    return { status: 404, body: { error: { code: "not_found" } } };
  });
  try {
    pair(server.origin);
    const first = createCloneRequest("celestia", { name: "Night Owl" });
    const second = refused(createCloneRequest("celestia", { name: "Quiet Fox" }));
    expect((await first).request_id).toBe("draft");
    expect(await second).toMatchObject({ code: "clone_request_open", payload: { requestId: "draft" } });
    expect((await refused(setClonePhoto("celestia", "stale", { none: true }))).code).toBe("not_pending");
    await setClonePhoto("celestia", "draft", { none: true });
    await cancelCloneRequest("celestia", "draft");
    expect(stored().cloneRequest).toBeUndefined();
    expect(calls).toEqual(["POST /v1/clone-requests", "PATCH /v1/clone-requests/draft", "DELETE /v1/clone-requests/draft", "GET /v1/clone-requests/draft"]);
  } finally { await server.close(); }
});

test.each(["expired", "failed"] as const)("records the %s request for a reopened card", async status => {
  const calls: string[] = [];
  const server = await startTestRelay(req => {
    calls.push(req.method!);
    if (req.method === "POST") return { status: 201, body: { status: "pending", request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z" } };
    return { body: { status, request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z", reason: status === "failed" ? "clone_limit" : null } };
  });
  try {
    pair(server.origin);
    await createCloneRequest("celestia", { name: "Night Owl" });
    expect(await checkCloneRequest("celestia", "draft")).toMatchObject({ status });
    expect(stored().cloneRequest).toBeUndefined();
    expect(stored().cloneResult).toMatchObject({ status, request_id: "draft" });
    expect(await checkCloneRequest("celestia", "draft")).toMatchObject({ status });
    expect(calls).toEqual(["POST", "GET"]);
  } finally { await server.close(); }
});

test("keeps a failed setup through a reread and resumes its unfinished route step", async () => {
  let fail = true;
  const calls: string[] = [];
  const target = { target_id: "new", name: "Confirmed Name", answered_by: "service", fallback: "service" };
  const server = await startTestRelay(req => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method === "POST") return { status: 201, body: { status: "pending", request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z" } };
    if (req.url === "/v1/targets") return { body: { targets: [target] } };
    if (req.method === "PATCH") return fail ? { status: 409, body: { error: { code: "route_refused" } } }
      : { body: { ...target, answered_by: "install" } };
    return { body: { status: "created", request_id: "draft", target_id: "new", username: "confirmed_name_bot", reason: "photo_failed" } };
  });
  try {
    pair(server.origin);
    await createCloneRequest("celestia", { name: "Night Owl" });
    const failed = { status: "created", reason: "photo_failed", setup: { failed: "route", code: "route_refused" } } as const;
    expect(await checkCloneRequest("celestia", "draft")).toMatchObject(failed);
    expect(stored().cloneCreated?.setup).toEqual(failed.setup);
    expect(await refused(createCloneRequest("celestia", {}))).toMatchObject({ code: "clone_setup_pending" });
    expect(await refused(cancelCloneRequest("celestia", "draft"))).toMatchObject({ code: "not_pending" });
    fail = false;
    expect(await checkCloneRequest("celestia", "draft")).toEqual({ status: "created", target_id: "new", username: "confirmed_name_bot", reason: "photo_failed" });
    expect(stored().cloneCreated).toBeUndefined();
    expect(stored().cloneResult).toMatchObject({ status: "created", photo_failed: true });
    expect(stored().targets[0]).toMatchObject({ name: "Confirmed Name", engine: "codex-cloud", model: "gpt-6.1-sol", answered_by: "install" });
    expect(calls).toEqual(["POST /v1/clone-requests", "GET /v1/clone-requests/draft", "GET /v1/targets", "PATCH /v1/targets/new", "PATCH /v1/targets/new"]);
  } finally { await server.close(); }
});

test("retries a target refresh when an in-flight pre-confirmation snapshot misses the clone", async () => {
  let releaseStale!: () => void;
  let staleStarted!: () => void;
  const stale = new Promise<void>(resolve => { releaseStale = resolve; });
  const started = new Promise<void>(resolve => { staleStarted = resolve; });
  const calls: string[] = [];
  const target = { target_id: "new", name: "Night Owl", answered_by: "service", fallback: "service" };
  let targetReads = 0;
  const server = await startTestRelay(async req => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method === "POST") return { status: 201, body: { status: "pending", request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z" } };
    if (req.url === "/v1/targets") {
      targetReads++;
      if (targetReads === 1) { staleStarted(); await stale; return { body: { targets: [] } }; }
      return { body: { targets: [target] } };
    }
    if (req.method === "PATCH") return { body: { ...target, answered_by: "install" } };
    return { body: { status: "created", request_id: "draft", target_id: "new", username: "night_owl_bot" } };
  });
  try {
    pair(server.origin);
    await createCloneRequest("celestia", { name: "Night Owl" });
    const oldSnapshot = refreshRelayTargets("celestia");
    await started;
    const pass = checkCloneRequest("celestia", "draft");
    for (let attempt = 0; attempt < 100 && stored().cloneCreated?.target_id !== "new"; attempt++) await Bun.sleep(1);
    expect(stored().cloneCreated?.target_id).toBe("new");
    releaseStale();
    await Promise.all([oldSnapshot, pass]);
    expect(stored()).toMatchObject({
      targets: [expect.objectContaining({ id: "new", engine: "codex-cloud", model: "gpt-6.1-sol", answered_by: "install" })],
      cloneResult: { status: "created", request_id: "draft" },
    });
    expect(calls).toEqual([
      "POST /v1/clone-requests", "GET /v1/targets", "GET /v1/clone-requests/draft",
      "GET /v1/targets", "PATCH /v1/targets/new",
    ]);
  } finally { releaseStale(); await server.close(); }
});

test("cancel reconciles a Telegram confirmation and finishes setup without a status action", async () => {
  const calls: string[] = [];
  let status: "pending" | "created" = "pending";
  const target = { target_id: "new", name: "Night Owl", answered_by: "service", fallback: "service" };
  const server = await startTestRelay(req => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method === "POST") return { status: 201, body: { status: "pending", request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z" } };
    if (req.method === "DELETE") { status = "created"; return { status: 204 }; }
    if (req.url === "/v1/targets") return { body: { targets: [target] } };
    if (req.method === "PATCH") return { body: { ...target, answered_by: "install" } };
    return { body: { status, request_id: "draft", ...(status === "created" ? { target_id: "new", username: "night_owl_bot" } : {}) } };
  });
  try {
    pair(server.origin);
    await createCloneRequest("celestia", { name: "Night Owl" });
    expect(await cancelCloneRequest("celestia", "draft")).toMatchObject({
      cancelled: false, status: { status: "created", target_id: "new" },
    });
    expect(stored()).toMatchObject({
      targets: [expect.objectContaining({ id: "new", engine: "codex-cloud", model: "gpt-6.1-sol", answered_by: "install" })],
      cloneResult: { status: "created", request_id: "draft" },
    });
    expect(calls).toEqual([
      "POST /v1/clone-requests", "DELETE /v1/clone-requests/draft", "GET /v1/clone-requests/draft",
      "GET /v1/targets", "PATCH /v1/targets/new",
    ]);
  } finally { await server.close(); }
});

test("refreshes the relay after a lost routing reply and does not send the applied write twice", async () => {
  let routed = false;
  const calls: string[] = [];
  const target = () => ({ target_id: "new", name: "Night Owl", answered_by: routed ? "install" : "service", fallback: "service" });
  const server = await startTestRelay(req => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method === "POST") return { status: 201, body: { status: "pending", request_id: "draft", create_url: CREATE_URL, expires_at: "2099-01-01T00:10:00Z" } };
    if (req.url === "/v1/targets") return { body: { targets: [target()] } };
    if (req.method === "PATCH") { routed = true; return { drop: true }; }
    return { body: { status: "created", request_id: "draft", target_id: "new", username: "night_owl_bot" } };
  });
  try {
    pair(server.origin);
    await createCloneRequest("celestia", { name: "Night Owl" });
    expect(await checkCloneRequest("celestia", "draft")).toMatchObject({ status: "created", setup: { failed: "route" } });
    expect(stored().cloneCreated?.routeUnconfirmed).toBe(true);
    expect(await checkCloneRequest("celestia", "draft")).toEqual({ status: "created", target_id: "new", username: "night_owl_bot" });
    expect(stored().cloneCreated).toBeUndefined();
    expect(stored().targets[0]?.answered_by).toBe("install");
    expect(calls).toEqual(["POST /v1/clone-requests", "GET /v1/clone-requests/draft", "GET /v1/targets", "PATCH /v1/targets/new", "GET /v1/targets"]);
  } finally { await server.close(); }
});

test("keeps a clone answered by another installation without taking over", async () => {
  const calls: string[] = [];
  const server = await startTestRelay(req => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === "/v1/targets") return { body: { targets: [{
      target_id: "new", name: "Night Owl", answered_by: "service", fallback: "service", answered_elsewhere: true,
    }] } };
    return { body: { status: "created", request_id: "draft", target_id: "new", username: "night_owl_bot" } };
  });
  try {
    const relay = pair(server.origin);
    updateRelayStore(store => ({ ...store, relays: [{ ...relay, cloneCreated: {
      request_id: "draft", target_id: null, name: "Night Owl", username: "night_owl_bot", photo_failed: false,
      createdAt: "2026-10-11T12:00:00Z",
    } }] }));
    expect(await checkCloneRequest("celestia", "draft")).toMatchObject({ status: "created", target_id: "new" });
    expect(stored().cloneCreated).toBeUndefined();
    expect(stored().targets[0]).toMatchObject({ answered_by: "service", answered_elsewhere: true });
    expect(calls).toEqual(["GET /v1/clone-requests/draft", "GET /v1/targets"]);
  } finally { await server.close(); }
});
