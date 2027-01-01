import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import asyncFs from "node:fs/promises";
import { spyOn } from "bun:test";
import { NextRequest } from "next/server";

import { expect, test, patchPipeline, pipelineRevision, savePipelines, tickPipelines, fs, path } from "./engine.fixture";
import { HostedCloudError } from "./cloudHostedErrors";
import { startPipelineControllerJob, waitForPipelineControllerJob, settlePipelineControllerJobs } from "./controllerJobs";
import { pendingCloudDiff } from "./cloudStagePatch";
import { acquirePublicationFileLock, releasePublicationFileLock } from "./git";
import { pipelineArtifactsDir } from "./store";
import { CONTAINER_TASK } from "./fixtures/cloudContainer";
import { failEdgeMaxRounds, failEdgeRoundsUsed } from "./failEdgeBudget";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { lane, attempt, step, fixture, submitted } from "./engine.cloud.fixture";
import { builder, builderLane, type Lane, stepAfter, untilParked, parkStillRunning } from "./engine.cloud.collect.fixture";

// #5666: a finished Codex Cloud task whose diff can no longer be collected is
// given up only by an explicit, reasoned decision; everything else stays held.

type Harness = Parameters<typeof step>[0];
type Request = Parameters<typeof patchPipeline>[1];

const NEXT_TASK = "cloud-task-redo";
const EDITED = "Implement {{task}} with the corrected plan";

const decision = (over: Partial<Request> = {}): Request => ({ action: "resolve-decision", clientRequestId: "give-up-1",
  answer: "The hosted container is gone; redo the work", expectedStageId: lane().cursor!.stageId, expectedAttempt: attempt().n,
  expectedRevision: pipelineRevision(lane()), ...over });
const send = (h: Harness, request: Request, actor?: Parameters<typeof patchPipeline>[3]) =>
  patchPipeline(lane().id, request, h.ports, actor);
const retry = (h: Harness) => send(h, { action: "retry-stage" });
const editPrompt = (h: Harness) => send(h, { action: "override-stage", stageId: "build", prompt: EDITED });

/** Every submission after the first answers a new task that stays running. */
function nextSubmission(f: Lane) {
  const polled: string[] = [];
  Object.assign(f.h.ports.cloudClient!, {
    submit: async (input: (typeof f.submits)[number]) => {
      f.submits.push(input);
      return { taskId: NEXT_TASK, taskUrl: `https://example.com/cloud/${NEXT_TASK}` };
    },
    poll: async (input: { taskId: string }) => { polled.push(input.taskId); return { state: "pending" as const, model: "gpt-6.1-sol" }; },
  });
  return polled;
}

/** The release reserves the next attempt; the following passes submit it. */
const redone = (h: Harness) => submitted(h, NEXT_TASK);

const laneArtifacts = () => pipelineArtifactsDir(lane().id);
const collectLock = () => path.join(laneArtifacts(), "cloud-collect.lock");

/** Writes the receipt a verified export leaves before its checkpoint. */
async function keepVerifiedDiff() {
  const cloud = attempt().cloud!;
  const directory = path.join(laneArtifacts(), "cloud", createHash("sha256").update(JSON.stringify(["build", 1])).digest("hex"));
  const bytes = "diff --git a/kept b/kept\n", digest = createHash("sha256").update(bytes).digest("hex");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${digest}.patch`), bytes);
  await pendingCloudDiff(directory, JSON.stringify([lane().id, "build", 1, cloud.taskId, cloud.thread?.threadId,
    cloud.thread?.turnId, cloud.accountId ?? attempt().accountId, cloud.environmentId, cloud.branch, cloud.headSha]))
    .save({ patch: { digest, tree: "a".repeat(40) }, observed: cloud.observed! }, () => {});
}

/** Refused means nothing moved: record, custody, decision keys and worktree. */
async function refusedUnchanged(f: Lane, request: Request, expected: { status: number }, actor?: Parameters<typeof patchPipeline>[3]) {
  const before = structuredClone(lane());
  const result = await send(f.h, request, actor);
  expect(result).toMatchObject(expected);
  expect(lane()).toEqual(before);
  expect(f.submits).toHaveLength(1);
  expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
  return result;
}

function patchRecord(edit: (record: ReturnType<typeof lane>) => void) {
  const record = lane();
  edit(record);
  savePipelines([record]);
}

function designate(project: string, conversationId: string) {
  const clientRequestId = `seat-${project}-${conversationId}`, now = "2026-10-23T00:00:00.000Z";
  expect(beginOrchestratorSeatIntent({ project, clientRequestId, mode: "spawn", mandate: "Run the project", now }).kind).toBe("begun");
  expect(completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: null, now }).kind).toBe("activated");
}
const agent = (conversationId: string) => ({ kind: "agent" as const, role: null, conversationId });

/** The #5666 state: the turn finished, its container went away, the lane parked. */
async function uncollectableLane() {
  const f = await builderLane({ offline: true });
  await untilParked(f);
  expect(attempt().cloud).toMatchObject({ taskId: CONTAINER_TASK, observed: { state: "completed" },
    save: { offline: 5, ended: expect.any(String) } });
  return f;
}

async function expectHeld() {
  expect(lane().runs[0]!.attempts).toHaveLength(1);
  expect(attempt().cloud!.submissionAbandoned).toBeUndefined();
  expect(lane().decisionAnswers ?? []).toHaveLength(0);
}

test("an unchanged retry reattaches the finished task and an edit says it will not reach that attempt", async () => {
  const f = await uncollectableLane();
  try {
    const edited = await editPrompt(f.h);
    expect(edited.error).toBeUndefined();
    expect(edited.graphEdit).toMatchObject({ effect: "applied", appliesFromAttempt: 2 });
    expect(edited.graphEdit!.summary).toContain(`attempt 1 keeps its own definition`);
    expect(edited.graphEdit!.summary).toContain(CONTAINER_TASK);
    expect(edited.graphEdit!.summary).toContain("resolve-decision");
    for (let i = 0; i < 3; i++) {
      expect((await retry(f.h)).error).toBeUndefined();
      await untilParked(f);
    }
    // Collection stays the default: one attempt, one paid submission.
    await expectHeld();
    expect(attempt().definition!.prompt).not.toBe(EDITED);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("one explicit decision gives the task up and runs the edited stage once", async () => {
  const f = await uncollectableLane();
  try {
    expect((await editPrompt(f.h)).error).toBeUndefined();
    const before = structuredClone(attempt()), grants = structuredClone(lane().reviewGrants);
    const stages = structuredClone(lane().stages), head = lane().lastPassedCommit;
    const polled = nextSubmission(f);
    // Requests prepared while the task was still held, delivered late.
    const staleRetry: Request = { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 };
    const released = await send(f.h, decision({ repeatReason: "host-lost" }));
    expect(released.error).toBeUndefined();
    expect(released).toMatchObject({ replayed: false, decisionAnswer: { stageId: "build", attempt: 1, nextAttempt: 2 } });
    expect(lane().state).toBe("running");
    expect(lane().runs[0]!.attempts.map(item => item.n)).toEqual([1, 2]);
    expect(await send(f.h, staleRetry)).toMatchObject({ status: 409 });
    await redone(f.h);
    expect(await send(f.h, staleRetry)).toMatchObject({ status: 409 });
    f.container.state.offline = false;
    const commands = f.container.calls.commands;
    await stepAfter(f, 60_000);
    const [old, next] = lane().runs[0]!.attempts;
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(f.submits).toHaveLength(2);
    // The submitted input is the first one with only the edited stage text changed.
    const original = `Implement ${lane().task}`;
    expect(f.submits[0]!.prompt).toContain(original);
    expect(f.submits[1]!.prompt).toBe(f.submits[0]!.prompt.replace(original, `${original} with the corrected plan`));
    expect(next!.definition!.prompt).toBe(EDITED);
    expect(next!.input).toBe(before.input);
    expect(next!.accounting!.repeatReason).toBe("host-lost");
    expect(next!.cloud).toMatchObject({ taskId: NEXT_TASK, headSha: head! });
    expect(lane().reviewGrants).toEqual(grants);
    expect(lane().stages).toEqual(stages);
    // The given-up attempt keeps its history and is never read or applied again.
    expect(old!.accounting).toEqual(before.accounting);
    expect(old!.effectiveRole).toEqual(before.effectiveRole);
    expect(old!.cloud).toMatchObject({ taskId: CONTAINER_TASK, save: before.cloud!.save, result: before.cloud!.result });
    expect(old!.cloud!.patch).toBeUndefined();
    expect(old!.error).toBe(before.error!);
    expect(old!.verdict).toBeNull();
    expect(polled.filter(task => task === CONTAINER_TASK)).toHaveLength(0);
    expect(f.container.calls.commands).toBe(commands);
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(head!);
  } finally { await f.cleanup(); }
}, 180_000);

test("a collection retry that arrives first keeps the task and refuses the release", async () => {
  const f = await uncollectableLane();
  try {
    const prepared = decision();
    expect((await retry(f.h)).error).toBeUndefined();
    expect(await send(f.h, prepared)).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
    await expectHeld();
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("a stage edit between the read and the release refuses it", async () => {
  const f = await uncollectableLane();
  try {
    const prepared = decision();
    expect((await editPrompt(f.h)).error).toBeUndefined();
    await refusedUnchanged(f, prepared, { status: 409 });
  } finally { await f.cleanup(); }
}, 180_000);

test("stale, unauthorized and empty decisions change nothing", async () => {
  const f = await uncollectableLane();
  try {
    const revision = pipelineRevision(lane());
    expect(await send(f.h, decision({ expectedRevision: "0".repeat(64) }))).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
    expect(await send(f.h, decision({ expectedAttempt: 2 }))).toMatchObject({ status: 409, field: "expectedAttempt" });
    expect(await send(f.h, decision({ expectedStageId: "other" }))).toMatchObject({ status: 409, field: "expectedStageId" });
    expect(await send(f.h, decision({ answer: "  " }))).toMatchObject({ status: 400 });
    expect(await send(f.h, decision(), { kind: "agent", role: null, conversationId: "conversation-unrelated" })).toMatchObject({ status: 403 });
    expect(pipelineRevision(lane())).toBe(revision);
    await expectHeld();
  } finally { await f.cleanup(); }
}, 180_000);

test("concurrent decisions, retries and a restart release once and submit once", async () => {
  const f = await uncollectableLane();
  try {
    nextSubmission(f);
    const first = decision(), second = decision({ clientRequestId: "give-up-2" });
    const guardedRetry: Request = { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 };
    const [one, two, late] = await Promise.all([send(f.h, first), send(f.h, second), send(f.h, guardedRetry)]);
    const accepted = [one, two].filter(result => !result.error);
    if (!late.error) {
      // The retry won the lease: it re-collects and nothing is released.
      expect(accepted).toHaveLength(0);
      await expectHeld();
      expect(f.submits).toHaveLength(1);
      return;
    }
    expect(late.status).toBe(409);
    expect(accepted).toHaveLength(1);
    expect(lane().decisionAnswers).toHaveLength(1);
    const winner = one.error ? second : first;
    expect(await send(f.h, winner)).toMatchObject({ replayed: true });
    expect(await send(f.h, { ...winner, answer: "Another reason" })).toMatchObject({ status: 409 });
    // Another process replays the durable receipt and reserves nothing more.
    const probe = path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts");
    const child = spawnSync(process.execPath, [probe, lane().id, "release", f.h.ports.now(), JSON.stringify(winner)],
      { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
    expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(child.stdout)).toEqual({ error: null, replayed: true });
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    await redone(f.h);
    await stepAfter(f, 60_000);
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(f.submits).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 180_000);

test("a pending action, publication or lost delivery keeps the task", async () => {
  const f = await uncollectableLane();
  try {
    f.h.ports.remoteActionSupported = () => true;
    // The engine's own door: the fixture's wrapper settles remote actions at once.
    const { patchPipeline: admit } = await import("./engine");
    const skipped = await admit(lane().id, { action: "skip-stage" }, f.h.ports);
    expect(skipped.error).toBeUndefined();
    expect(lane().remoteAction).toMatchObject({ action: "skip-stage", state: "pending" });
    await refusedUnchanged(f, decision(), { status: 409 });
    patchRecord(record => { delete record.remoteAction; });
    const owned = structuredClone(lane().delivery!);
    patchRecord(record => { record.delivery!.operation = { id: "operation-fixture", state: "running", epoch: owned.epoch, sha: lane().lastPassedCommit!, startedAt: f.h.ports.now() } as never; });
    await refusedUnchanged(f, decision(), { status: 409 });
    // What a takeover leaves on the former owner; the request reads a fresh revision.
    patchRecord(record => { record.delivery = { ...structuredClone(owned), active: false, publish: "disabled" }; });
    await refusedUnchanged(f, decision(), { status: 409 });
    patchRecord(record => { record.delivery = owned; });
    expect((await send(f.h, decision())).error).toBeUndefined();
  } finally { await f.cleanup(); }
}, 180_000);

test("an export that is still being retried keeps the task", async () => {
  const f = await builderLane({ dropCommands: true });
  try {
    await stepAfter(f, 5_000); await stepAfter(f, 5_000);
    expect(lane().state).toBe("running");
    const running = await send(f.h, decision());
    expect(running.status).toBe(409);
    await expectHeld();
    // The window passes on outages alone: nothing proved the diff is gone.
    await stepAfter(f, 48 * 60 * 60_000);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud!.save!.ended).toBeUndefined();
    const parked = await send(f.h, decision());
    expect(parked.status).toBe(409);
    expect(parked.error).toContain("retry-stage collects the result of Codex Cloud task");
    expect(parked.error).toContain("run retry-stage to renew its collection");
    expect(parked.error).not.toContain("leave the lane parked and");
    await expectHeld();
    // The watcher no longer reads it, so a recovered container needs the retry.
    f.container.state.dropCommands = false;
    const commands = f.container.calls.commands;
    await stepAfter(f, 10 * 60_000);
    expect(f.container.calls.commands).toBe(commands);
    expect((await retry(f.h)).error).toBeUndefined();
    for (let i = 0; i < 10 && lane().state === "running"; i++) await stepAfter(f, 5_000);
    expect(lane().state).toBe("completed");
    expect(lane().runs[0]!.attempts).toHaveLength(1);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("a turn still running past the limit keeps the task", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    const refused = await send(f.h, decision());
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("retry-stage collects the result of Codex Cloud task");
    await expectHeld();
  } finally { await f.cleanup(); }
}, 180_000);

test("a verified diff kept on this machine is collected or reconciled, never given up", async () => {
  const f = await uncollectableLane();
  try {
    await keepVerifiedDiff();
    const refused = await refusedUnchanged(f, decision(), { status: 409 });
    expect(refused.error).toContain("a verified diff of the turn is already kept");
    // A receipt beside a moved reviewed head still holds a result.
    patchRecord(record => {
      record.runs[0]!.attempts[0]!.cloud!.save = { failures: 1, nextAt: f.h.ports.now(), completed: true, headChanged: true, ended: "Codex Cloud reviewed head changed during export" };
    });
    const moved = await refusedUnchanged(f, decision(), { status: 409 });
    expect(moved.error).toContain("reconcile it by hand");
  } finally { await f.cleanup(); }
}, 180_000);

test("evidence that does not prove a finished, unapplied turn keeps the task", async () => {
  const f = await uncollectableLane();
  try {
    const held = structuredClone(attempt().cloud!);
    const provider = { digest: "a".repeat(64), tree: "a".repeat(40), source: "provider-record" as const };
    const cases = [
      { patch: { ...provider, applying: true }, observed: { state: "pending" as const, at: f.h.ports.now() } },
      { patch: { ...provider, applied: true }, observed: undefined },
      { patch: { ...provider, applied: true }, observed: held.observed },
      { patch: undefined, observed: { state: "pending" as const, at: f.h.ports.now() } },
      { patch: undefined, observed: undefined },
    ];
    for (const evidence of cases) {
      patchRecord(record => { record.runs[0]!.attempts[0]!.cloud = { ...structuredClone(held), ...evidence }; });
      await refusedUnchanged(f, decision(), { status: 409 });
    }
  } finally { await f.cleanup(); }
}, 180_000);

test("an unproven caller, another project's seat and a rotated seat are refused", async () => {
  const f = await uncollectableLane();
  const originalRead = asyncFs.readFile;
  try {
    const before = structuredClone(lane());
    const { patchPipeline: admit } = await import("./engine");
    expect(await admit(lane().id, decision(), f.h.ports, { kind: "operator" }, undefined, undefined, false)).toMatchObject({ status: 403 });
    expect(lane()).toEqual(before);
    designate("project-elsewhere", "conversation-elsewhere");
    await refusedUnchanged(f, decision(), { status: 403 }, agent("conversation-elsewhere"));
    designate(lane().project, "conversation-seat-one");
    let rotated = false;
    const spy = spyOn(asyncFs, "readFile").mockImplementation((async (...args: Parameters<typeof originalRead>) => {
      if (!rotated && String(args[0]).endsWith("pending.json")) { rotated = true; designate(lane().project, "conversation-seat-two"); }
      return originalRead(...args);
    }) as typeof originalRead);
    try { await refusedUnchanged(f, decision(), { status: 403 }, agent("conversation-seat-one")); }
    finally { spy.mockRestore(); }
    expect(rotated).toBe(true);
    const request = decision();
    const accepted = await send(f.h, request, agent("conversation-seat-two"));
    expect(accepted.error).toBeUndefined();
    expect(await send(f.h, request, agent("conversation-seat-two"))).toMatchObject({ replayed: true });
    await refusedUnchanged(f, request, { status: 409 }, { kind: "operator" });
    expect(lane().runs[0]!.attempts).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 180_000);

test("the HTTP route refuses an unproven release and accepts an authenticated one once", async () => {
  const f = await uncollectableLane();
  const token = process.env.LLV_TOKEN;
  try {
    const { PATCH } = await import("@/app/api/pipelines/[id]/route");
    const request = decision({ repeatReason: "host-lost" });
    const replayAfterRestart = (body: Request) => {
      const probe = path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts");
      const child = spawnSync(process.execPath, [probe, lane().id, "release-route", JSON.stringify(body)],
        { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
      expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
      return JSON.parse(child.stdout) as { status: number; replayed: boolean | null };
    };
    const call = async (headers: Record<string, string> = {}) => {
      const response = await PATCH(new NextRequest(`http://127.0.0.1/api/pipelines/${lane().id}`,
        { method: "PATCH", headers: { "content-type": "application/json", host: "127.0.0.1", ...headers }, body: JSON.stringify(request) }),
        { params: Promise.resolve({ id: lane().id }) });
      return { status: response.status, body: await response.json() as { replayed?: boolean; error?: string } };
    };
    process.env.LLV_TOKEN = "fixture";
    const before = structuredClone(lane());
    expect((await call()).status).toBe(403);
    expect(lane()).toEqual(before);
    const proven = { cookie: `llv_auth=${process.env.LLV_TOKEN}` };
    expect(await call(proven)).toMatchObject({ status: 200, body: { replayed: false } });
    expect(await call(proven)).toMatchObject({ status: 200, body: { replayed: true } });
    const released = structuredClone(lane());
    expect(replayAfterRestart(request)).toEqual({ status: 200, replayed: true });
    for (const repeatReason of ["operator-revision", undefined] as const) {
      expect(replayAfterRestart({ ...request, repeatReason })).toEqual({ status: 409, replayed: null });
    }
    expect(lane()).toEqual(released);
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(attempt().accounting!.repeatReason).toBe("host-lost");
    // A receipt written without the field keeps replaying.
    patchRecord(record => { delete record.decisionAnswers![0]!.releasedCloudTask; });
    expect(await call(proven)).toMatchObject({ status: 200, body: { replayed: true } });
  } finally {
    if (token === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = token;
    await f.cleanup();
  }
}, 180_000);

test("the MCP action refuses another project's seat and serves the project's seat once", async () => {
  const f = await uncollectableLane();
  try {
    const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
    const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
    designate("project-elsewhere", "conversation-mcp-elsewhere");
    designate(lane().project, "conversation-mcp-seat");
    const serviceFor = (conversationId: string) => createMcpToolService(viewerMcpBindings(undefined, undefined, {
      readPipelineRecord: () => lane(),
      patchPipeline: (...args: Parameters<typeof patchPipeline>) => { args[2] = f.h.ports; return patchPipeline(...args); },
      callerAttribution: () => ({ kind: "manager", conversationId, role: "orchestrator" }),
    } as never), new MemoryMcpReceiptStore());
    const request = { pipelineId: lane().id, ...decision() };
    const before = structuredClone(lane());
    expect(await serviceFor("conversation-mcp-elsewhere").callTool("pipeline_action", request)).toMatchObject({ ok: false });
    expect(lane()).toEqual(before);
    const seat = serviceFor("conversation-mcp-seat");
    expect(await seat.callTool("pipeline_action", request)).toMatchObject({ ok: true, replayed: false });
    expect(await seat.callTool("pipeline_action", request)).toMatchObject({ ok: true });
    expect(lane().runs[0]!.attempts).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 180_000);

test("another process cannot release a task while a collector holds the lane", async () => {
  const f = await uncollectableLane();
  try {
    const probe = path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts");
    const release = () => {
      const child = spawnSync(process.execPath, [probe, lane().id, "release", f.h.ports.now(), JSON.stringify(decision())],
        { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
      expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
      return JSON.parse(child.stdout) as { error: string | null; replayed: boolean | null };
    };
    const held = await acquirePublicationFileLock(collectLock());
    expect(held).not.toBeNull();
    const before = structuredClone(lane());
    try { expect(release().error).toContain("its collection is still settling"); }
    finally { releasePublicationFileLock(held!); }
    expect(lane()).toEqual(before);
    expect(release()).toEqual({ error: null, replayed: false });
    expect(lane().runs[0]!.attempts).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 180_000);

test("the controller's export holds the lock the release takes", async () => {
  const f = await builderLane({ status: "inProgress" });
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  try {
    await parkStillRunning(f);
    f.container.state.status = "completed";
    f.container.state.duringExport = async () => { entered.resolve(); await finish.promise; };
    f.h.advanceWallClock(60 * 60_000);
    await tickPipelines([], f.h.ports);
    await entered.promise;
    expect(await acquirePublicationFileLock(collectLock())).toBeNull();
    finish.resolve();
    await settlePipelineControllerJobs();
    const free = await acquirePublicationFileLock(collectLock());
    expect(free).not.toBeNull();
    releasePublicationFileLock(free!);
  } finally {
    finish.resolve();
    await f.cleanup();
  }
}, 180_000);

test("one refused export and a refused head check keep the task until the export ends", async () => {
  const f = await builderLane({ refuseCommands: true });
  try {
    await untilParked(f);
    expect(attempt().cloud!.save).toMatchObject({ refusals: 1, completed: true });
    expect(attempt().cloud!.save!.ended).toBeUndefined();
    expect(attempt().error).toContain("head check");
    const refused = await refusedUnchanged(f, decision(), { status: 409 });
    expect(refused.error).toContain("background watcher");
    // A retry keeps the export's progress.
    expect((await retry(f.h)).error).toBeUndefined();
    expect(attempt().cloud!.save).toMatchObject({ refusals: 1 });
    await untilParked(f);
    for (let i = 0; i < 20 && !attempt().cloud!.save?.ended; i++) await stepAfter(f, 60 * 60_000);
    expect(attempt().cloud!.save).toMatchObject({ refusals: 5, ended: expect.any(String) });
    expect((await send(f.h, decision())).error).toBeUndefined();
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("an export that recovers after that refusal is saved and collected", async () => {
  const f = await builderLane({ refuseCommands: true });
  try {
    await untilParked(f);
    f.container.state.refuseCommands = false;
    for (let i = 0; i < 10 && !attempt().cloud!.patch; i++) await stepAfter(f, 60 * 60_000);
    await refusedUnchanged(f, decision(), { status: 409 });
    expect((await retry(f.h)).error).toBeUndefined();
    for (let i = 0; i < 10 && lane().state === "running"; i++) await stepAfter(f, 5_000);
    expect(lane().state).toBe("completed");
    expect(lane().runs[0]!.attempts).toHaveLength(1);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("a collection job still in flight keeps the task", async () => {
  const f = await uncollectableLane();
  try {
    const held = Promise.withResolvers<void>();
    expect(startPipelineControllerJob(lane().id, () => held.promise, async () => "held", "cloud-export")).toBe(true);
    let refused;
    try { refused = await send(f.h, decision()); }
    finally { held.resolve(); await waitForPipelineControllerJob(lane().id, "cloud-export"); }
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("its collection is still settling");
    await expectHeld();
    expect((await send(f.h, decision())).error).toBeUndefined();
  } finally { await f.cleanup(); }
}, 180_000);

test("a finished export the lane refuses to collect can be given up", async () => {
  const f = await uncollectableLane();
  try {
    const ended = "Codex Cloud reviewed head changed during export";
    const record = lane();
    record.runs[0]!.attempts.at(-1)!.cloud!.save = { failures: 1, nextAt: f.h.ports.now(), completed: true, headChanged: true, ended };
    savePipelines([record]);
    const refused = await retry(f.h);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain(ended);
    expect(refused.error).toContain("resolve-decision");
    await expectHeld();
    nextSubmission(f);
    expect((await send(f.h, decision())).error).toBeUndefined();
    await redone(f.h);
    expect(f.submits).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 180_000);

test("a stage moved to another runtime keeps its existing way out", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    expect((await send(f.h, { action: "override-stage", stageId: "build", runtime: "local" })).error).toBeUndefined();
    const refused = await send(f.h, decision());
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("retry-stage on the local runtime gives Codex Cloud task");
    // The next edit reaches the attempt a retry starts there, so it needs no note.
    const edited = await editPrompt(f.h);
    expect(edited.graphEdit!.summary).not.toContain(CONTAINER_TASK);
    await expectHeld();
    expect((await retry(f.h)).error).toBeUndefined();
    await step(f.h);
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(lane().runs[0]!.attempts[0]!.cloud!.submissionAbandoned).toBeDefined();
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("a submission whose outcome is unknown is never given up", async () => {
  const { h, client, submits } = await fixture({ stages: [builder] as never });
  client.submit = async input => { submits.push(input); throw new HostedCloudError("Cloud connection lost after submission", "unavailable"); };
  for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await step(h);
  expect(attempt().cloud).toMatchObject({ taskId: null, submissionUnresolved: true });
  const refused = await send(h, decision());
  expect(refused.status).toBe(409);
  expect(refused.error).toContain("retry-stage refuses this attempt on every runtime");
  const edited = await editPrompt(h);
  expect(edited.graphEdit!.summary).toContain("retry-stage refuses this attempt on every runtime");
  expect((await retry(h)).status).toBe(409);
  await expectHeld();
  expect(submits).toHaveLength(1);
  await settlePipelineControllerJobs();
}, 90_000);

test("a finished read-only task is read again, not given up", async () => {
  const { h, client, submits } = await fixture();
  client.readFinalMessage = async () => ({ message: "Reply without a confirmed model", model: "another-model" });
  for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await step(h);
  expect(attempt().cloud).toMatchObject({ observed: { state: "completed" } });
  const refused = await send(h, decision());
  expect(refused.status).toBe(409);
  expect(refused.error).toContain("retry-stage collects the result of Codex Cloud task");
  await expectHeld();
  expect((await retry(h)).error).toBeUndefined();
  expect(lane().runs[0]!.attempts).toHaveLength(1);
  expect(submits).toHaveLength(1);
  await settlePipelineControllerJobs();
}, 90_000);

/** The finished turn, parked with its export refused four times. */
async function fourRefusals() {
  const f = await uncollectableLane();
  patchRecord(record => {
    record.runs[0]!.attempts[0]!.cloud!.save = { failures: 4, refusals: 4, completed: true, nextAt: f.h.ports.now() };
  });
  Object.assign(f.container.state, { offline: false, refuseCommands: true });
  return f;
}

async function expectContradicted(f: Lane) {
  const cloud = attempt().cloud!;
  expect(cloud.observed!.state).toBe("pending");
  expect(cloud.save!.refusals).toBe(4);
  expect(cloud.save!.ended).toBeUndefined();
  expect(cloud.save!.completed).toBeUndefined();
  expect((await send(f.h, decision())).status).toBe(409);
  await expectHeld();
  expect(f.submits).toHaveLength(1);
}

test("an export read that finds the turn running again is no refusal and takes back the finished answer", async () => {
  const f = await fourRefusals();
  try {
    // The watcher's poll still says finished; the export's own status read does not.
    f.container.state.statuses = ["completed", "inProgress"];
    await stepAfter(f, 10 * 60_000);
    await expectContradicted(f);
    // Fresh terminal and export evidence that agree end it, and only then.
    await stepAfter(f, 10 * 60_000);
    expect(attempt().cloud).toMatchObject({ observed: { state: "completed" }, save: { refusals: 5, ended: expect.any(String) } });
    nextSubmission(f);
    expect((await send(f.h, decision())).error).toBeUndefined();
  } finally { await f.cleanup(); }
}, 180_000);

test("a final-message read that contradicts the poll takes back the refusal counted before it", async () => {
  const f = await fourRefusals();
  try {
    // The message was not stored yet, so this pass reads it after the export.
    patchRecord(record => { delete record.runs[0]!.attempts[0]!.cloud!.result; });
    f.container.state.statuses = ["completed", "completed", "inProgress"];
    f.container.state.status = "inProgress";
    expect((await retry(f.h)).error).toBeUndefined();
    await step(f.h);
    expect(f.container.state.statuses).toEqual([]);
    await expectContradicted(f);
    expect(attempt().cloud!.result).toBeUndefined();
    await parkStillRunning(f);
    expect(attempt().cloud!.save?.ended).toBeUndefined();
    expect((await send(f.h, decision())).status).toBe(409);
    await expectHeld();
  } finally { await f.cleanup(); }
}, 180_000);

test("a moved head without proof that the turn ended keeps the plain retry error", async () => {
  const f = await uncollectableLane();
  try {
    const ended = "Codex Cloud reviewed head changed during export";
    const moved = (state: "pending" | "completed") => patchRecord(record => {
      const cloud = record.runs[0]!.attempts[0]!.cloud!;
      cloud.observed = { state, at: f.h.ports.now() };
      cloud.save = { failures: 1, nextAt: f.h.ports.now(), headChanged: true, ended };
    });
    moved("pending");
    expect(await retry(f.h)).toMatchObject({ status: 409, error: ended });
    const edit = await editPrompt(f.h);
    const refused = await send(f.h, decision());
    for (const text of [refused.error!, edit.graphEdit!.summary]) {
      expect(text).toContain("retry-stage refuses to collect");
      expect(text).toContain("override-stage to another runtime");
      expect(text).not.toContain("send resolve-decision");
    }
    await expectHeld();
    moved("completed");
    expect((await retry(f.h)).error).toContain(`${ended}. To give the task up, send resolve-decision`);
  } finally { await f.cleanup(); }
}, 180_000);

test("after a release only a retry naming the replacement attempt starts more work", async () => {
  const f = await uncollectableLane();
  const bare: Request = { action: "retry-stage" };
  try {
    Object.assign(f.h.ports.cloudClient!, { submit: async (input: (typeof f.submits)[number]) => {
      f.submits.push(input);
      return f.container.receipt;
    } });
    expect((await send(f.h, decision())).error).toBeUndefined();
    Object.assign(f.container.state, { offline: false, message: "No verdict" });
    await untilParked(f);
    expect(attempt()).toMatchObject({ n: 2, cloud: { phase: "completed", result: { failureReason: expect.any(String) } } });
    const before = structuredClone(lane());
    const late: Request[] = [bare, { action: "retry-stage", expectedStageId: "build" },
      { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }];
    const { PATCH } = await import("@/app/api/pipelines/[id]/route");
    const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
    const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
    designate(lane().project, "conversation-late-seat");
    const mcp = createMcpToolService(viewerMcpBindings(undefined, undefined, {
      readPipelineRecord: () => lane(),
      patchPipeline: (...args: Parameters<typeof patchPipeline>) => { args[2] = f.h.ports; return patchPipeline(...args); },
      callerAttribution: () => ({ kind: "manager", conversationId: "conversation-late-seat", role: "orchestrator" }),
    } as never), new MemoryMcpReceiptStore());
    for (const [index, request] of late.entries()) {
      const response = await PATCH(new NextRequest(`http://127.0.0.1/api/pipelines/${lane().id}`,
        { method: "PATCH", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(request) }),
        { params: Promise.resolve({ id: lane().id }) });
      expect(response.status).toBe(409);
      expect(await mcp.callTool("pipeline_action", { pipelineId: lane().id, clientRequestId: `late-${index}`, ...request })).toMatchObject({ ok: false });
    }
    expect(await mcp.callTool("pipeline_action", { pipelineId: lane().id, clientRequestId: "late-shorthand", action: "retry-stage", stageId: "build" })).toMatchObject({ ok: false });
    expect(lane()).toEqual(before);
    expect(f.submits).toHaveLength(2);
    expect((await send(f.h, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 2 })).error).toBeUndefined();
    for (let i = 0; i < 6 && f.submits.length < 3; i++) await stepAfter(f, 5_000);
    expect(attempt().n).toBe(3);
    expect(f.submits).toHaveLength(3);
  } finally { await f.cleanup(); }
}, 180_000);

test("releasing a fix attempt keeps its review activation and spends no round", async () => {
  const fix = { ...builder, id: "fix" };
  const review = { ...builder, id: "build", access: "read-only", role: { roleId: "reviewer" }, prompt: "Review {{task}}", onFail: { to: "fix", maxRounds: 1 } };
  const f = await builderLane({ offline: true }, undefined, [review, fix]);
  try {
    await untilParked(f);
    const stage = () => lane().stages.find(item => item.id === "build")!;
    const fixes = () => lane().runs.find(run => run.stageId === "fix")!.attempts;
    const budget = () => [failEdgeRoundsUsed(lane(), stage()), failEdgeMaxRounds(lane(), stage())];
    const before = structuredClone(fixes()[0]!);
    expect(before.activatedBy).toMatchObject({ edge: "fail", stageId: "build", attempt: 1 });
    expect(before.input).toContain("Repair the finding");
    expect(budget()).toEqual([1, 1]);
    nextSubmission(f);
    expect((await send(f.h, decision())).error).toBeUndefined();
    await step(f.h);
    // Read back by a new process, then check the durable record.
    const probe = path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts");
    const child = spawnSync(process.execPath, [probe, lane().id], { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
    expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
    expect(fixes()).toHaveLength(2);
    expect(fixes()[1]!.activatedBy).toEqual(before.activatedBy);
    expect(fixes()[1]!.input).toBe(before.input);
    expect(budget()).toEqual([1, 1]);
  } finally { await f.cleanup(); }
}, 180_000);
