import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests, type RegistryConversation, type SpawnReceipt } from "@/lib/agent/registry";
import { installSpawnCapabilityResolver, spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import * as seats from "@/lib/orchestrator/seatChannel";
import * as legatusSeat from "@/lib/orchestrator/legatusSeat";
import * as pipelineStore from "@/lib/pipelines/store";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import { AttemptTempStore } from "@/lib/runtime/attemptTempRetention";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import type { Member } from "@/lib/team/contract";
import { workspaceRouteDecision } from "@/lib/team/workspaceRoutes";
import * as queue from "@/lib/workQueue/store";
import { GET, POST } from "./route";

const now = Date.UTC(2026, 11, 8, 12);
const at = new Date(now).toISOString();
const origin = "http://127.0.0.1:8898";
const operator = "operator-fixture";
const workspaceId = "w_" + "a".repeat(32);
const install = "install-fixture";
const plan = "Run the named tests using isolated state.\n";
const digest = createHash("sha256").update(plan).digest("hex");
const draftRole = { engine: "codex", model: "gpt-5.6-sol", effort: "medium", roleId: null,
  promptScaffold: null, access: "read-write" } as const;
const identities = ["builder", "sibling", "seat", "legatus", "foreign", "worker"] as const;
type Identity = typeof identities[number];
type Conversation = RegistryConversation["id"];
type Tool = "work_queue" | "work_queue_request" | "work_queue_decide";

let directory: string;
let state: string;
let previous: string | undefined;
let previousOperator: string | undefined;
let previousGateLockDir: string | undefined;
let registry: AgentRegistry;
let pipeline: Pipeline;
let persistedPipeline: boolean;
let grant: { memberId: string; workspaceId: string } | undefined;
let clock: number;
let sequence: number;
const conversations = new Map<string, RegistryConversation>();
const launches = new Map<string, SpawnReceipt>();
const source = new Map<Identity, string>();
const findPipelineRecord = pipelineStore.findPipelineRecord;
function capability(who: Identity) { return String(identities.indexOf(who) + 1).repeat(43); }
function conversation(who: Identity): Conversation { return `conversation_${who}`; }
function launchId(who: Identity) { return "launch_" + who; }
function makeAttempt(who: Identity): PipelineStageAttempt {
  return { n: 1, state: "running", conversationId: conversation(who), launchId: launchId(who),
    sessionId: who, startedAt: at } as PipelineStageAttempt;
}

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "work-queue-route-")));
  state = path.join(directory, "state");
  previous = process.env.LLV_STATE_DIR;
  previousOperator = process.env.DELEGATUS_OPERATOR_TOKEN;
  previousGateLockDir = process.env.LLV_GATE_LOCK_DIR;
  process.env.LLV_STATE_DIR = state;
  process.env.DELEGATUS_OPERATOR_TOKEN = operator;
  // The publication comparator supplies one lock directory per file.
  process.env.LLV_GATE_LOCK_DIR = path.join(state, "cpu-gate");
  fs.mkdirSync(path.join(state, "links"), { recursive: true });
  fs.writeFileSync(path.join(state, "links", "self.json"), JSON.stringify({ v: 1, installId: install, label: "Fixture", publicUrl: null }));
  resetTeamStoreForTests();
  registry = new AgentRegistry(path.join(state, "registry-fixture.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  clock = now;
  sequence = 0;
  grant = undefined;
  persistedPipeline = false;
  spyOn(Date, "now").mockImplementation(() => clock);
  spyOn(queue, "newWorkEntryId").mockImplementation(() => "wq_" + (++sequence).toString(16).padStart(12, "0"));
  spyOn(registry, "conversation").mockImplementation(id => conversations.get(id) ?? null);
  spyOn(registry, "spawnReceipt").mockImplementation(id => launches.get(id) ?? null);
  spyOn(registry, "spawnReceiptForHost").mockImplementation(key => launches.get("launch_" + key.sessionId) ?? null);
  spyOn(registry, "hostEntry").mockReturnValue(null);
  spyOn(registry, "conversationMemberships").mockImplementation(id => {
    const stage = id === conversation("builder") ? "build" : id === conversation("sibling") ? "review" : null;
    return stage ? [{ kind: "pipeline", containerId: "lane", stageId: stage, round: 1, slot: stage + ":1" }] as ReturnType<AgentRegistry["conversationMemberships"]> : [];
  });
  installSpawnCapabilityResolver(digest => [...launches.values()].find(launch => launch.spawnCapabilityDigest === digest)?.conversationId ?? null);
  spyOn(registry, "conversationIdForSpawnCapabilityDigest").mockImplementation(digest =>
    [...launches.values()].find(launch => launch.spawnCapabilityDigest === digest)?.conversationId ?? null);
  spyOn(seats, "currentSeat").mockImplementation(project => {
    const who = project === "alpha" ? "seat" : project === "beta" ? "foreign" : null;
    return who ? { project, conversationId: conversation(who), state: "active" } as NonNullable<ReturnType<typeof seats.currentSeat>> : null;
  });
  spyOn(legatusSeat, "currentLegatusSeat").mockImplementation(id => id === conversation("legatus")
    ? { project: "legatus:fixture", conversationId: id, seatEpoch: 1, state: "active", workspace: grant } as NonNullable<ReturnType<typeof legatusSeat.currentLegatusSeat>> : null);
  const initial = pipelineStore.buildPipeline({ id: "lane", project: "alpha", task: "Build and review", repoDir: directory,
    stages: [], srcPath: null, srcConversationId: null, now: at });
  pipeline = { ...initial, state: "running", cursor: { stageId: "build", state: "running" } as Pipeline["cursor"],
    stages: [{ id: "build", kind: "run" }, { id: "review", kind: "run" }] as Pipeline["stages"],
    runs: [{ stageId: "build", attempts: [makeAttempt("builder")] }, { stageId: "review", attempts: [makeAttempt("sibling")] }] as Pipeline["runs"] };
  spyOn(pipelineStore, "findPipelineRecord").mockImplementation(id => persistedPipeline ? findPipelineRecord(id) : id === pipeline.id ? pipeline : null);
  const temps = new AttemptTempStore();
  try {
    for (const who of identities) {
      const id = conversation(who);
      const project = who === "foreign" ? "beta" : who === "legatus" ? "legatus:fixture" : "alpha";
      const profile = emptyLaunchProfile({ cwd: directory, project });
      conversations.set(id, { id, engine: "codex", projectOwnership: { project },
        generations: [{ id: who, launchProfile: profile }] } as RegistryConversation);
      launches.set(launchId(who), { key: { engine: "codex", sessionId: who }, launchId: launchId(who), conversationId: id,
        state: "completed", spawnCapabilityDigest: spawnCapabilityDigest(capability(who)), launchProfile: profile } as SpawnReceipt);
      const scratch = path.join(state, "scratch", "llv-stage-" + who);
      fs.mkdirSync(scratch, { recursive: true });
      const file = path.join(scratch, "work.md");
      fs.writeFileSync(file, plan);
      source.set(who, file);
      temps.register({ directory: scratch, pipelineId: who === "builder" || who === "sibling" ? "lane" : null,
        launchId: launchId(who), retainUntilClose: true, createdAt: now });
    }
  } finally { temps.close(); }
});

afterEach(() => {
  mock.restore();
  closeAgentRegistryForTests();
  installSpawnCapabilityResolver(null);
  resetTeamStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  if (previousOperator === undefined) delete process.env.DELEGATUS_OPERATOR_TOKEN; else process.env.DELEGATUS_OPERATOR_TOKEN = previousOperator;
  if (previousGateLockDir === undefined) delete process.env.LLV_GATE_LOCK_DIR; else process.env.LLV_GATE_LOCK_DIR = previousGateLockDir;
  conversations.clear(); launches.clear(); source.clear();
  fs.rmSync(directory, { recursive: true, force: true });
});

function post(who: Identity | "operator" | null, tool: Tool, input: object, extra: Record<string, string> = {}) {
  const request = new NextRequest(origin + "/api/work-queue", {
    method: "POST", body: JSON.stringify({ tool, input }), headers: { host: "127.0.0.1:8898", "content-type": "application/json",
      ...(who === "operator" ? { "x-llv-operator-token": operator } : who ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability(who) } : {}), ...extra },
  });
  return POST(request);
}

function enqueue(who: Identity, options: object = {}) {
  return { action: "enqueue", clientRequestId: "enqueue-" + who, estimateMinutes: 2, limitMinutes: 5,
    manifest: { path: source.get(who), sha256: digest, summary: "Run the named tests" }, ...options };
}

function get(who: Identity | "operator" | null) {
  return GET(new NextRequest(origin + "/api/work-queue", { headers: {
    host: "127.0.0.1:8898", ...(who === "operator" ? { "x-llv-operator-token": operator }
      : who ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability(who) } : {}),
  } }));
}

async function expectStatus(response: Promise<Response>, status: number) {
  const result = await response;
  const body = await result.json();
  expect({ status: result.status, error: result.ok ? undefined : body.error }).toEqual({ status, error: status === 200 ? undefined : expect.any(String) });
  return body;
}

test("stage enqueue and mutations are fenced to the current pipeline stage and attempt", async () => {
  expect(workspaceRouteDecision("/api/work-queue")).toBe("capability");
  await expectStatus(post("builder", "work_queue_request", enqueue("builder", { pipelineId: "lane", stageId: "review" })), 403);
  const entry = await expectStatus(post("builder", "work_queue_request", enqueue("builder")), 200);
  expect(entry).toMatchObject({ status: "queued", revision: 1 });
  const mine = await expectStatus(post("builder", "work_queue", {}), 200);
  expect(mine).toMatchObject({ scope: "mine", queued: [{ id: entry.entryId, pipelineId: "lane", stageId: "build", position: 1 }] });
  await expectStatus(post("sibling", "work_queue_request", { action: "withdraw", entryId: entry.entryId, expectedRevision: 1, clientRequestId: "foreign-stage" }), 403);

  const admitted = await expectStatus(post("legatus", "work_queue_decide", { action: "admit", entryId: entry.entryId,
    expectedRevision: 1, clientRequestId: "admit" }), 200);
  expect(admitted).toMatchObject({ status: "admitted", revision: 2 });
  await expectStatus(post("seat", "work_queue_request", { action: "start", entryId: entry.entryId, expectedRevision: 2, clientRequestId: "unbound" }), 403);
  const running = await expectStatus(post("builder", "work_queue_request", { action: "start", entryId: entry.entryId,
    expectedRevision: 2, clientRequestId: "start" }), 200);
  expect(running).toMatchObject({ endsBy: now + 5 * 60_000, status: "running", revision: 3 });
  const receipt = { action: "receipt", entryId: entry.entryId, expectedRevision: 3, clientRequestId: "receipt", summary: "Finished", exit: 0 };
  const settled = await expectStatus(post("seat", "work_queue_request", receipt), 200);
  expect(settled.status).toBe("settled");
  const read = await expectStatus(post("builder", "work_queue", { entryId: entry.entryId, settled: 1 }), 200);
  expect(read.settled[0]).toMatchObject({ attempt: 1, receipt: { exit: 0, by: "stage", summary: "Finished" } });
  expect(read.settled[0]).not.toHaveProperty("capabilityDigest");
});

test("copies hashed bytes from caller scratch, rejects foreign files and bounds, and replays after source removal", async () => {
  const own = enqueue("seat");
  await expectStatus(post("seat", "work_queue_request", { ...own, manifest: { ...own.manifest, path: source.get("foreign") } }), 403);
  await expectStatus(post("seat", "work_queue_request", { ...own, manifest: { ...own.manifest, sha256: "f".repeat(64) } }), 400);
  const link = path.join(path.dirname(source.get("seat")!), "outside.md");
  fs.symlinkSync(source.get("foreign")!, link);
  await expectStatus(post("seat", "work_queue_request", { ...own, manifest: { ...own.manifest, path: link } }), 403);
  fs.writeFileSync(source.get("seat")!, Buffer.alloc(256 * 1024 + 1));
  await expectStatus(post("seat", "work_queue_request", own), 413);
  expect((await expectStatus(post("seat", "work_queue", {}), 200)).queued).toEqual([]);

  fs.writeFileSync(source.get("seat")!, plan);
  const saved = await expectStatus(post("seat", "work_queue_request", own), 200);
  const read = await expectStatus(post("seat", "work_queue", {}), 200);
  const [entry] = read.queued;
  expect(entry).toMatchObject({ id: saved.entryId, manifestSha256: digest });
  expect(fs.readFileSync(path.join(state, "evidence", entry.manifestRef), "utf8")).toBe(plan);
  fs.unlinkSync(source.get("seat")!);
  expect(await expectStatus(post("seat", "work_queue_request", own), 200)).toEqual(saved);
  expect((await expectStatus(post("seat", "work_queue_request", { ...own, limitMinutes: 6 }), 409)).code).toBe("request-conflict");
  expect((await expectStatus(post("seat", "work_queue", {}), 200)).queued).toHaveLength(1);
});

test("an interrupted amendment preserves the old bytes and the same request can retry", async () => {
  const saved = await expectStatus(post("seat", "work_queue_request", enqueue("seat")), 200);
  const old = (await expectStatus(get("operator"), 200)).queued[0];
  const original = path.join(state, "evidence", old.manifestRef);
  const updated = "Run a shorter check.\n";
  const sha256 = createHash("sha256").update(updated).digest("hex");
  fs.writeFileSync(source.get("seat")!, updated);
  const amendment = { action: "amend", entryId: saved.entryId, expectedRevision: 1, clientRequestId: "amend-manifest",
    manifest: { path: source.get("seat"), sha256, summary: "Shorter check" } };
  const write = fs.writeFileSync;
  const interrupt = spyOn(fs, "writeFileSync").mockImplementation((target, bytes, options) => {
    if (typeof target !== "number" || !Buffer.isBuffer(bytes) || bytes.toString("utf8") !== updated)
      return write(target, bytes, options);
    fs.writeSync(target, bytes.subarray(0, 3));
    throw new Error("Interrupted write");
  });
  try { await expectStatus(post("seat", "work_queue_request", amendment), 503); }
  finally { interrupt.mockRestore(); }
  expect(fs.readFileSync(original, "utf8")).toBe(plan);
  expect(fs.readdirSync(path.dirname(original))).toEqual([path.basename(original)]);
  expect((await expectStatus(get("operator"), 200)).queued[0]).toMatchObject({ revision: 1, manifestRef: old.manifestRef });
  // A process exit may leave an abandoned partial temp file in the directory.
  fs.writeFileSync(path.join(path.dirname(original), ".manifest-interrupted.tmp"), updated.slice(0, 3));
  const amended = await expectStatus(post("seat", "work_queue_request", amendment), 200);
  expect(amended.revision).toBe(2);
  const entry = (await expectStatus(get("operator"), 200)).queued[0];
  expect(fs.readFileSync(path.join(state, "evidence", entry.manifestRef), "utf8")).toBe(updated);
  expect(fs.readFileSync(original, "utf8")).toBe(plan);
  expect(await expectStatus(post("seat", "work_queue_request", amendment), 200)).toEqual(amended);
});

test("rollback removes its manifest before a peer can commit a reference to it", async () => {
  const saved = await expectStatus(post("seat", "work_queue_request", enqueue("seat")), 200);
  const updated = "Check the final revision.\n";
  const sha256 = createHash("sha256").update(updated).digest("hex");
  fs.writeFileSync(source.get("seat")!, updated);
  const amendment = { action: "amend", entryId: saved.entryId, expectedRevision: 1, clientRequestId: "rollback-amendment",
    manifest: { path: source.get("seat"), sha256, summary: "Final check" } };
  const peer = new queue.WorkQueueStore();
  const raw = new Database(queue.instanceWorkQueueFile());
  raw.exec("CREATE TRIGGER refuse_receipt BEFORE UPDATE ON work_events BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
  const unlink = fs.unlinkSync;
  let competingWrite: unknown;
  const cleanup = spyOn(fs, "unlinkSync").mockImplementation(file => {
    if (typeof file === "string" && file.endsWith(".2." + sha256 + ".md")) {
      try {
        competingWrite = peer.amend(saved.entryId, 1, { role: "seat", project: "alpha", conversationId: conversation("seat") },
          now, { manifestRef: path.relative(path.join(state, "evidence"), file), manifestSha256: sha256 });
      } catch (error) { competingWrite = error; }
    }
    return unlink(file);
  });
  try {
    const refused = await expectStatus(post("seat", "work_queue_request", amendment), 503);
    expect(refused.code).toBe("work-queue-unavailable");
    expect(competingWrite).toMatchObject({ code: "SQLITE_BUSY" });
    expect(peer.get(saved.entryId, now)).toMatchObject({ revision: 1, manifestSha256: digest });
  } finally {
    cleanup.mockRestore();
    peer.close();
    try { raw.exec("DROP TRIGGER refuse_receipt"); }
    finally { raw.close(); }
  }
  await expectStatus(post("seat", "work_queue_request", amendment), 200);
  const entry = (await expectStatus(get("operator"), 200)).queued[0];
  expect(fs.readFileSync(path.join(state, "evidence", entry.manifestRef), "utf8")).toBe(updated);
});

test("class attribution survives an order-only move and a full-size amendment replays", async () => {
  const priorityReason = "🎵".repeat(200);
  const entry = await expectStatus(post("seat", "work_queue_request", enqueue("seat", { priority: "incident", priorityReason })), 200);
  const peer = await expectStatus(post("seat", "work_queue_request",
    enqueue("seat", { pipelineId: "lane", stageId: "build", priority: "incident", priorityReason: "Related work",
      clientRequestId: "related-incident" })), 200);
  const read = async () => (await expectStatus(get("operator"), 200)).queued;
  const move = { action: "reorder", entryId: entry.entryId, expectedRevision: 1, after: peer.entryId, reason: "Check second",
    clientRequestId: "move-incident" };
  await expectStatus(post("legatus", "work_queue_decide", move), 200);
  expect((await read())[1]).toMatchObject({ id: entry.entryId, priorityReason, priorityBy: { role: "seat" } });
  const lower = { ...move, after: undefined, expectedRevision: 2, priority: "operator-request", reason: "Rescheduled",
    clientRequestId: "change-class" };
  await expectStatus(post("legatus", "work_queue_decide", lower), 200);
  expect((await read())[1]).toMatchObject({ id: entry.entryId, priorityReason: lower.reason, priorityBy: { role: "legatus" } });
  const amend = { action: "amend", entryId: entry.entryId, expectedRevision: 3, priority: "normal", priorityReason,
    clientRequestId: "full-size-priority-reason" };
  const receipt = await expectStatus(post("seat", "work_queue_request", amend), 200);
  expect(await expectStatus(post("seat", "work_queue_request", amend), 200)).toEqual(receipt);
  expect((await read())[1]).toMatchObject({ id: entry.entryId, priorityReason, priorityBy: { role: "seat" } });
});

test("a taskless draft can move after withdrawal and the destination seat can enqueue it", async () => {
  const { defaultPipelinePorts, patchPipeline } = await import("@/lib/pipelines/engine");
  const destination = path.join(directory, "second-project");
  const draft = pipelineStore.buildPipeline({ id: "moving-draft", state: "draft", task: "Run the check",
    project: "alpha", repoDir: directory, srcPath: null, srcConversationId: null, now: at, stages: [{
      id: "build", kind: "run", prompt: "Run the check", next: null,
      effectiveRole: draftRole,
    }] });
  pipelineStore.savePipelines([draft]);
  persistedPipeline = true;
  const ports = { ...defaultPipelinePorts(), now: () => at, projectForCwd: (cwd: string) => cwd === destination ? "beta" : "alpha",
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    preflightRepo: (repoDir: string) => ({ ok: true as const, repoDir, gitCommonDir: path.join(repoDir, ".git"), worktreeParent: directory }),
  };
  const target = { pipelineId: draft.id, stageId: "build" };
  const saved = await expectStatus(post("seat", "work_queue_request", enqueue("seat", target)), 200);
  const change = { action: "update-draft" as const, repoDir: destination, task: "Run in the destination" };
  expect(await patchPipeline(draft.id, change, ports)).toMatchObject({ status: 409 });
  expect(findPipelineRecord(draft.id)).toMatchObject({ project: "alpha", repoDir: directory, task: draft.task });
  expect((await expectStatus(get("operator"), 200)).queued[0]).toMatchObject({ id: saved.entryId, revision: 1, project: "alpha" });
  await expectStatus(post("seat", "work_queue_request", { action: "withdraw", entryId: saved.entryId, expectedRevision: 1, clientRequestId: "withdraw-draft" }), 200);
  expect((await patchPipeline(draft.id, change, ports)).pipeline).toMatchObject({ project: "beta", repoDir: destination, task: change.task });
  const moved = await expectStatus(post("foreign", "work_queue_request", enqueue("foreign", target)), 200);
  expect((await expectStatus(get("operator"), 200)).queued[0]).toMatchObject({
    id: moved.entryId, project: "beta", pipelineId: draft.id, supersedes: null,
  });
});

test.each(["close", "delete", "start"] as const)("draft %s preserves a live entry's stage and project", async action => {
  const { defaultPipelinePorts, patchPipeline } = await import("@/lib/pipelines/engine");
  const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
  const destination = path.join(directory, "second-project");
  const draft = pipelineStore.buildPipeline({ id: "draft-with-queue", state: "draft", task: "Run the check",
    project: "alpha", repoDir: directory, srcPath: null, srcConversationId: null, now: at, stages: [{
      id: "build", kind: "run", prompt: "Run the check", next: null,
      effectiveRole: draftRole,
    }] });
  pipelineStore.savePipelines([draft]);
  persistedPipeline = true;
  const ports = { ...defaultPipelinePorts(), now: () => at, projectForCwd: (cwd: string) => cwd === destination ? "beta" : "alpha",
    preflightRepo: () => ({ ok: true as const, repoDir: destination, gitCommonDir: path.join(destination, ".git"), worktreeParent: directory }),
    engineReadiness: () => "connected" as const,
  };
  const target = { pipelineId: draft.id, stageId: "build" };
  const entry = await expectStatus(post("seat", "work_queue_request", enqueue("seat", target)), 200);
  expect(await patchPipeline(draft.id, { action }, ports)).toMatchObject({ status: 409, error: expect.stringContaining("live WORK entry") });
  expect(findPipelineRecord(draft.id)).toMatchObject({ project: "alpha", repoDir: directory, state: "draft" });
  expect((await expectStatus(get("operator"), 200)).queued).toMatchObject([{ id: entry.entryId, project: "alpha", position: 1 }]);
  await expectStatus(post("seat", "work_queue_request", {
    action: "withdraw", entryId: entry.entryId, expectedRevision: 1, clientRequestId: "withdraw-before-" + action,
  }), 200);
  const restoreTick = registerPipelineTick(async () => {});
  const result = await patchPipeline(draft.id, { action }, ports).finally(restoreTick);
  expect(result.pipeline).toMatchObject(action === "start"
    ? { project: "beta", repoDir: destination, state: "provisioning" }
    : { project: "alpha", state: "closed" });
  const behind = await expectStatus(post("seat", "work_queue_request", enqueue("seat", { clientRequestId: "behind-draft" })), 200);
  expect((await expectStatus(get("operator"), 200)).queued).toMatchObject([{ id: behind.entryId, position: 1, etaStartAt: now }]);
});

test("maintenance retires queued work after a started lane closes", async () => {
  const { maintainExistingWorkQueue } = await import("@/lib/workQueue/maintenance");
  const closed = await expectStatus(post("seat", "work_queue_request", enqueue("seat", { pipelineId: "lane", stageId: "build" })), 200);
  const behind = await expectStatus(post("seat", "work_queue_request", enqueue("seat", { clientRequestId: "behind-closed-lane" })), 200);
  expect((await expectStatus(get("operator"), 200)).queued[1]).toMatchObject({ id: behind.entryId, position: 2 });
  pipeline.state = "closed";
  pipeline.closedAt = at;
  await maintainExistingWorkQueue(now, () => true);
  const projection = await expectStatus(post("operator", "work_queue", { settled: 1 }), 200);
  expect(projection.queued).toMatchObject([{ id: behind.entryId, position: 1, etaStartAt: now }]);
  expect(projection.settled).toMatchObject([{ id: closed.entryId, status: "refused", reason: { code: "lane-closed" } }]);
});

test("a draft stage with a live entry must be withdrawn before removal and reuse of its id", async () => {
  const { defaultPipelinePorts, patchPipeline } = await import("@/lib/pipelines/engine");
  const review = { id: "review", kind: "run" as const, engine: "codex" as const, prompt: "Check the change", next: null };
  const draft = pipelineStore.buildPipeline({ id: "editable-draft", state: "draft", task: "Run the check",
    project: "alpha", repoDir: directory, srcPath: null, srcConversationId: null, now: at, stages: [{
      ...review, id: "build", prompt: "Run the check", next: "review", effectiveRole: draftRole,
    }, { ...review, effectiveRole: draftRole }] });
  pipelineStore.savePipelines([draft]);
  persistedPipeline = true;
  const ports = { ...defaultPipelinePorts(), now: () => at, exec: async () => ({ code: 1, stdout: "", stderr: "" }) };
  const request = enqueue("seat", { pipelineId: draft.id, stageId: review.id });
  const entry = await expectStatus(post("seat", "work_queue_request", request), 200);
  const remove = { action: "remove-stage" as const, stageId: review.id };
  expect(await patchPipeline(draft.id, remove, ports)).toMatchObject({ status: 409, error: expect.stringContaining("live WORK entry") });
  expect(findPipelineRecord(draft.id)?.stages.map(stage => stage.id)).toEqual(["build", "review"]);
  expect((await expectStatus(get("operator"), 200)).queued).toMatchObject([{ id: entry.entryId, revision: 1 }]);

  await expectStatus(post("seat", "work_queue_request", {
    action: "withdraw", entryId: entry.entryId, expectedRevision: 1, clientRequestId: "withdraw-removed-stage",
  }), 200);
  expect((await patchPipeline(draft.id, remove, ports)).pipeline?.stages.map(stage => stage.id)).toEqual(["build"]);
  expect((await expectStatus(get("operator"), 200)).queued).toEqual([]);
  await expectStatus(post("operator", "work_queue_decide", {
    action: "admit", entryId: entry.entryId, expectedRevision: 2, clientRequestId: "old-stage-admit",
  }), 403);
  expect((await patchPipeline(draft.id, { action: "add-stage", after: "build", stage: review }, ports)).pipeline?.stages.map(stage => stage.id))
    .toEqual(["build", "review"]);
  const replacement = await expectStatus(post("seat", "work_queue_request", { ...request, clientRequestId: "replacement-stage" }), 200);
  expect(replacement).toMatchObject({ revision: 1, status: "queued" });
  await expectStatus(post("operator", "work_queue_decide", {
    action: "admit", entryId: entry.entryId, expectedRevision: 2, clientRequestId: "old-stage-admit-after-reuse",
  }), 409);
  expect((await expectStatus(get("operator"), 200)).queued).toMatchObject([{ id: replacement.entryId, revision: 1 }]);
  expect(replacement.entryId).not.toBe(entry.entryId);
});

function member(id: string, role: Member["role"]): Member {
  return { id, role, name: id, status: "active", color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null };
}

test("project seats and member-bound Legatus cannot mutate unreachable rows and see only machine summaries", async () => {
  const remote = await expectStatus(post("foreign", "work_queue_request", enqueue("foreign", {
    priority: "incident", priorityReason: "Urgent", taskIds: [],
  })), 200);
  const own = await expectStatus(post("seat", "work_queue_request", enqueue("seat")), 200);
  await expectStatus(post("seat", "work_queue_request", enqueue("seat", { clientRequestId: "foreign-project", project: "beta" })), 403);
  await expectStatus(post("seat", "work_queue_request", { action: "withdraw", entryId: remote.entryId, expectedRevision: 1, clientRequestId: "foreign-withdraw" }), 403);
  await expectStatus(post("seat", "work_queue_decide", { action: "admit", entryId: own.entryId, expectedRevision: 1, clientRequestId: "seat-admit" }), 403);

  const team = teamStore();
  const owner = member("m_owner", "owner");
  const delegate = member("m_legatus", "member");
  team.insertMember(owner); team.insertMember(delegate);
  createWorkspace(team, owner, { id: workspaceId, name: "Alpha", projects: ["alpha"] });
  team.putWorkspaceMember(workspaceId, delegate.id, "member", owner.id, at);
  grant = { memberId: delegate.id, workspaceId };
  const decide = { action: "admit", expectedRevision: 1, clientRequestId: "restricted-admit" };
  await expectStatus(post("legatus", "work_queue_decide", { ...decide, entryId: remote.entryId }), 403);
  await expectStatus(post("legatus", "work_queue_decide", { ...decide, action: "reorder", entryId: own.entryId, before: remote.entryId, reason: "Earlier" }), 409);
  const overview = await expectStatus(post("legatus", "work_queue", {}), 200);
  expect(overview.queued[0]).toEqual({ projectName: "beta", priority: "incident", status: "queued", estimateMs: 120_000, position: 1 });
  expect(overview.queued[1]).toMatchObject({ id: own.entryId, project: "alpha", position: 2, manifestSha256: digest, etaStartAt: now + 120_000 });
  await expectStatus(post("legatus", "work_queue_decide", { ...decide, entryId: own.entryId }), 200);
  team.removeWorkspaceMember(workspaceId, delegate.id);
  await expectStatus(post("legatus", "work_queue_decide", { ...decide, entryId: own.entryId }), 403);
});

test("operator settings compare revisions and an agent cannot borrow operator credentials", async () => {
  const settings = { action: "settings", expectedRevision: 0, clientRequestId: "configure", concurrency: 2, mode: "auto" };
  await expectStatus(post(null, "work_queue_decide", settings), 403);
  await expectStatus(post("worker", "work_queue_decide", settings, { "x-llv-operator-token": operator }), 403);
  await expectStatus(post("operator", "work_queue_decide", settings, { origin: "https://foreign.example" }), 403);
  await expectStatus(post("legatus", "work_queue_decide", settings), 403);
  const changed = await expectStatus(post("operator", "work_queue_decide", settings), 200);
  expect(changed).toMatchObject({ settings: { concurrency: 2, mode: "auto", enforcement: "off", unmanaged: "allow" } });
  await expectStatus(post("operator", "work_queue_decide", { ...settings, clientRequestId: "stale", concurrency: 1 }), 409);
  await expectStatus(post("legatus", "work_queue_decide", { action: "settings", clientRequestId: "observe", expectedRevision: changed.revision, enforcement: "observe" }), 200);
  expect((await expectStatus(post("operator", "work_queue", {}), 200)).machine).toMatchObject({ enforcement: "observe", concurrency: 2 });
});

test("cold refusals leave the installation identity, queue and evidence absent", async () => {
  const identity = path.join(state, "links", "self.json");
  fs.unlinkSync(identity);
  const filename = path.join(state, "cpu-gate", "work-queue.sqlite");
  expect(queue.instanceWorkQueueFile()).toBe(filename);
  const stamps = [identity, filename, path.join(state, "evidence")];
  const unchanged = () => expect(stamps.map(file => fs.existsSync(file))).toEqual([false, false, false]);
  const settings = { action: "settings", expectedRevision: 0, clientRequestId: "cold-settings", mode: "auto" };
  await expectStatus(post("legatus", "work_queue_decide", settings), 403);
  unchanged();
  await expectStatus(post("operator", "work_queue_decide", { ...settings, expectedRevision: 1 }), 409);
  unchanged();
  await expectStatus(post("worker", "work_queue_request", enqueue("worker")), 403);
  unchanged();
  await expectStatus(post("seat", "work_queue_request", enqueue("seat", { supersedes: "wq_" + "f".repeat(12) })), 409);
  unchanged();
  const enqueued = enqueue("seat");
  await expectStatus(post("seat", "work_queue_request", { ...enqueued, manifest: { ...enqueued.manifest, sha256: "f".repeat(64) } }), 400);
  unchanged();
  await expectStatus(post("operator", "work_queue_decide", settings), 200);
  expect((await expectStatus(get("operator"), 200)).machine.mode).toBe("auto");
});

const coldFailures = ["blocked destination", "interrupted rename", "blocked queue directory", "interrupted queue publication"];
test.each(coldFailures)("a cold enqueue failure leaves durable state untouched: %s", async failure => {
  const identity = path.join(state, "links", "self.json");
  fs.unlinkSync(identity);
  const filename = queue.instanceWorkQueueFile();
  const evidence = path.join(state, "evidence");
  const destination = path.join(evidence, "agents", createHash("sha256").update(launchId("seat")).digest("hex").slice(0, 32), "work-queue");
  const request = enqueue("seat");
  let recover: () => void;
  let publishedBeforeQueue = false;
  if (failure === "blocked destination") {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, "Keep the existing file");
    recover = () => fs.unlinkSync(destination);
  } else if (failure === "interrupted rename") {
    const rename = fs.renameSync;
    const interrupt = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (typeof to === "string" && path.dirname(to) === destination) throw new Error("Interrupted manifest publication");
      rename(from, to);
    });
    recover = () => interrupt.mockRestore();
  } else if (failure === "blocked queue directory") {
    fs.mkdirSync(path.dirname(path.dirname(filename)), { recursive: true });
    fs.writeFileSync(path.dirname(filename), "Keep the existing file");
    recover = () => fs.unlinkSync(path.dirname(filename));
  } else {
    const link = fs.linkSync;
    const interrupt = spyOn(fs, "linkSync").mockImplementation((from, to) => {
      if (to === filename) {
        publishedBeforeQueue = fs.readdirSync(destination).some(file => file.endsWith(".md"));
        throw new Error("Interrupted queue publication");
      }
      link(from, to);
    });
    recover = () => interrupt.mockRestore();
  }
  try {
    await expectStatus(post("seat", "work_queue_request", request), 503);
    expect([identity, filename, filename + "-wal", filename + "-shm"].some(file => fs.existsSync(file))).toBe(false);
    if (failure === "blocked destination") {
      expect(fs.readdirSync(path.dirname(destination))).toEqual(["work-queue"]);
      expect(fs.readFileSync(destination, "utf8")).toBe("Keep the existing file");
    } else {
      expect(fs.existsSync(evidence)).toBe(false);
    }
    if (failure === "blocked queue directory") expect(fs.readFileSync(path.dirname(filename), "utf8")).toBe("Keep the existing file");
    if (failure === "interrupted queue publication") {
      expect(publishedBeforeQueue).toBe(true);
      expect(fs.readdirSync(path.dirname(filename))).toEqual([]);
    }
  } finally { recover(); }
  const retried = await expectStatus(post("seat", "work_queue_request", request), 200);
  const result = await expectStatus(get("operator"), 200);
  expect(result.machine).toMatchObject({ revision: 0, mode: "manual" });
  expect(result.queued).toMatchObject([{ id: retried.entryId, revision: 1, manifestSha256: digest }]);
  expect(fs.readFileSync(path.join(evidence, result.queued[0].manifestRef), "utf8")).toBe(plan);
  const raw = new Database(filename, { readonly: true });
  try { expect(raw.query("SELECT transition FROM work_events ORDER BY seq").all()).toEqual([{ transition: "requested" }]); }
  finally { raw.close(); }
});

test("GET returns the operator projection and rejects callers without browser read authority", async () => {
  const entry = await expectStatus(post("seat", "work_queue_request", enqueue("seat")), 200);
  await expectStatus(get(null), 403);
  await expectStatus(get("seat"), 403);
  const response = await get("operator");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({ scope: "machine", queued: [{ id: entry.entryId, position: 1, manifestSha256: digest }] });
});
