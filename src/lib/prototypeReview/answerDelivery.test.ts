import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import fs from "node:fs";
import path from "node:path";
import * as settlement from "@/lib/runtime/sendSettlement";
import * as runtime from "@/lib/runtime/client";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { runPrototypeAnswer } from "@/lib/externalRelay/prototypeAnswer";
import { teamStore, resetTeamStoreForTests } from "@/lib/team/store";
import { loadTasks, mutateTasks, saveTasks, TASKS_FILE } from "@/lib/tasks/store";
import { patchTask } from "@/lib/tasks/commands";
import type { BoardTask } from "@/lib/tasks/types";
import { attemptPrototypeDelivery, decidePrototype, prototypeDelivery, type PrototypeDeliveryPorts } from "./decision";
import { stateLockWaitsInFlight } from "@/lib/state/lockWait";
import { mintSession, MEMBER_COOKIE } from "@/lib/team/sessions";
import { LEGACY_FIXTURE_TITLE, planGhostSettlement, applyGhostSettlement } from "@/lib/tasks/ghostSettlement";
import { operatorDecisions, seatDecisionNotices, withPrototypeReviewSummaries } from "./read";
import { prototypeReviewNotices, prototypeReviewReplica } from "./model";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { resetPrototypeDeliveryWorkerForTests, settlePrototypeDeliveriesForTests, sweepPrototypeDeliveries } from "./deliveryWorker";
import { clearSeatRoundsForTests, insertSeatRound, findSeatRound, loadSeatRounds, mutateSeatRound, SEAT_ROUNDS_LIMIT } from "./seatRounds";
import { telegramPostSignals } from "./telegramPostSignals";
import { prototypeWorld } from "./world";
import type { PrototypeDecision, PrototypeReviewRound } from "./types";
import { isPrototypeReplica } from "./replica";
import { criticLane } from "./criticGate.fixture";
import { archiveSettledPipelines, buildPipeline, savePipelines } from "@/lib/pipelines/store";

const NOW = Date.parse("2026-10-16T08:00:00Z");
const ID = "pr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MEMBER = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OWNER = "123456";
const request = () => new NextRequest("http://localhost", { headers: { host: "localhost", cookie: `llv_operator=${soloBrowserSession()}` } });
const world = { ...prototypeWorld, orchestrator: () => "conversation_old" };
function round(taskId: string | null = null): PrototypeReviewRound {
  return { id: ID, taskId, project: "project-a", title: "Choose delivery", createdAt: new Date(NOW).toISOString(),
    source: { conversationId: "conversation_old" }, publicationKey: "answer-delivery", inputDigest: "fixture", variants: [],
    questions: [{ id: "where", text: "Where?", options: [{ label: "Here", recommended: true }, { label: "Later" }] }] };
}
function task(rounds = [round("task-a")]): BoardTask {
  return { id: "task-a", project: "project-a", status: "assigned", placement: "unplaced", text: "Deliver answer", assignments: [],
    createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), prototypeReviews: rounds };
}
function decision(): PrototypeDecision {
  return { chosen: [], comment: "Keep this answer.", at: new Date(NOW).toISOString(), revision: 1, decidedBy: { kind: "operator" },
    delivery: { state: "failed", conversationId: "conversation_old", clientMessageId: `prototype-decision:${ID}`, text: "Saved complete answer", dispatchedAt: new Date(NOW).toISOString(), operationId: "operation-old" } };
}
function ports(): PrototypeDeliveryPorts {
  return { world, now: () => NOW, delivery: { recover: async () => null, send: async () => ({ state: "failed" }), retry: async () => ({ state: "failed" }) } };
}
let root: string;
const previousState = process.env.LLV_STATE_DIR;
beforeEach(async () => {
  setSystemTime(NOW);
  await resetPrototypeDeliveryWorkerForTests(); resetTeamStoreForTests();
  root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "answer-state-")); process.env.LLV_STATE_DIR = root;
  resetProjectAliasesForTests();
  saveTasks([]); clearSeatRoundsForTests();
});
afterEach(async () => {
  await resetPrototypeDeliveryWorkerForTests(); resetTeamStoreForTests();
  resetProjectAliasesForTests();
  setSystemTime();
  process.env.LLV_STATE_DIR = previousState; fs.rmSync(root, { recursive: true, force: true });
});

test.each(["seat", "task"])("a legacy answered %s round settles its closed pipeline signal durably on the boot sweep", async kind => {
  const saved = decision();
  saved.delivery.failures = 12;
  saved.delivery.exhaustedAt = new Date(NOW).toISOString();
  const published = { ...round(kind === "seat" ? null : "task-a"),
    source: { conversationId: "conversation_publisher", pipelineId: "prototype-lane", stageId: "publish", attempt: 1 }, decision: saved };
  if (kind === "seat") insertSeatRound(published); else saveTasks([task([published])]);
  expect(telegramPostSignals("project-a", kind === "task" ? loadTasks() : [], kind === "seat" ? loadSeatRounds() : [])).toHaveLength(1);
  const p = ports();
  p.world = { ...world, pipeline: () => ({ ...criticLane(), project: "project-a", state: "closed" }) };
  let calls = 0;
  p.delivery.recover = p.delivery.send = p.delivery.retry = async () => { calls++; return { state: "failed" }; };
  await sweepPrototypeDeliveries(p, { force: true });
  const held = kind === "seat" ? findSeatRound(ID)! : loadTasks()[0]!.prototypeReviews![0]!;
  expect(held.decision!.delivery).toMatchObject({ state: "failed", operationId: "operation-old",
    settlement: { reason: "target-pipeline-closed", at: new Date(NOW).toISOString() } });
  expect(calls).toBe(0);
  expect(telegramPostSignals("project-a", kind === "task" ? loadTasks() : [], kind === "seat" ? loadSeatRounds() : [])).toHaveLength(0);
  const { prototypeRoundMetadata } = await import("./model");
  expect(prototypeRoundMetadata(held).decision!.delivery.retryable).toBe(false);
  expect(decidePrototype(request(), published.taskId, { reviewId: ID, retry: true }, p.world)).toBe(false);
  if (kind === "task") expect(patchTask(loadTasks(), "task-a", { status: "done" }, new Date(NOW).toISOString()).ok).toBe(true);
  // A fresh process reads the production writer's bytes and runs the boot sweep.
  const child = Bun.spawn([process.execPath, "-e", `
    import { sweepPrototypeDeliveries, resetPrototypeDeliveryWorkerForTests } from ${JSON.stringify(new URL("./deliveryWorker.ts", import.meta.url).pathname)};
    import { loadTasks } from ${JSON.stringify(new URL("../tasks/store.ts", import.meta.url).pathname)};
    import { loadSeatRounds } from ${JSON.stringify(new URL("./seatRounds.ts", import.meta.url).pathname)};
    import { telegramPostSignals } from ${JSON.stringify(new URL("./telegramPostSignals.ts", import.meta.url).pathname)};
    let calls = 0;
    const delivery = { recover: async () => { calls++; return { state: "failed" }; }, send: async () => { calls++; return { state: "failed" }; }, retry: async () => { calls++; return { state: "failed" }; } };
    await sweepPrototypeDeliveries({ delivery, world: { pipeline: () => { throw new Error("settled rounds need no lookup"); }, orchestrator: () => "conversation_old" }, now: () => ${NOW} }, { force: true });
    console.log(JSON.stringify({ calls, signals: telegramPostSignals("project-a", loadTasks(), loadSeatRounds()) }));
    await resetPrototypeDeliveryWorkerForTests();
  `], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit).toBe(0);
  // Slow filesystem diagnostics are observations, and also appear on the base.
  expect(stderr.split("\n").filter(line => line && !line.startsWith("[blocking-wait] "))).toEqual([]);
  expect(JSON.parse(stdout)).toEqual({ calls: 0, signals: [] });
});

test("the boot sweep settles a closed source pipeline already moved into the archive", async () => {
  const pipeline = buildPipeline({ id: "closed-source", task: "Publish a form", project: "project-a", repoDir: "/repo", stages: [],
    srcPath: null, srcConversationId: null, now: "2026-10-01T00:00:00.000Z", state: "draft" });
  pipeline.state = "closed"; pipeline.cursor = null;
  pipeline.closedAt = "2026-10-01T00:00:00.000Z"; pipeline.hiddenAt = pipeline.closedAt;
  savePipelines([pipeline]);
  expect(await archiveSettledPipelines(NOW)).toBe(1);
  insertSeatRound({ ...round(), source: { conversationId: "conversation_publisher", pipelineId: pipeline.id, stageId: "publish" }, decision: decision() });
  const p = ports(); let calls = 0;
  p.delivery.recover = p.delivery.send = p.delivery.retry = async () => { calls++; return { state: "failed" }; };
  await sweepPrototypeDeliveries(p, { force: true });
  expect(findSeatRound(ID)!.decision!.delivery.settlement?.reason).toBe("target-pipeline-closed");
  expect(telegramPostSignals("project-a", [], loadSeatRounds())).toHaveLength(0);
  expect(calls).toBe(0);
});

test.each(["running", "paused", "completed", "missing", "foreign"])("a failed answer to a %s pipeline remains actionable and retries", async kind => {
  const saved = decision();
  insertSeatRound({ ...round(), source: { conversationId: "conversation_publisher", pipelineId: "prototype-lane", stageId: "publish" }, decision: saved });
  const p = ports();
  p.world = { ...world, pipeline: () => kind === "missing" ? null : { ...criticLane(), project: kind === "foreign" ? "project-b" : "project-a", state: kind === "paused" ? "paused" : kind === "completed" ? "completed" : kind === "foreign" ? "closed" : "running" } };
  let retries = 0;
  p.delivery.recover = async () => ({ state: "failed", operationId: "operation-old" });
  p.delivery.retry = async () => { retries++; return { state: "failed", operationId: "operation-old" }; };
  await attemptPrototypeDelivery(null, ID, p);
  expect(retries).toBe(1);
  expect(telegramPostSignals("project-a", [], loadSeatRounds())).toHaveLength(1);
});

test.each(["passed", "skipped", "different-attempt"])("source stage %s settles only a closed exact attempt", async kind => {
  insertSeatRound({ ...round(), source: { conversationId: "conversation_publisher", pipelineId: "prototype-lane", stageId: "publish", attempt: 1 }, decision: decision() });
  const pipeline = { ...criticLane(), project: "project-a", state: "running" as const };
  pipeline.runs.push({ stageId: "publish", attempts: [{ ...pipeline.runs[0]!.attempts[0]!, n: kind === "different-attempt" ? 2 : 1, state: kind === "passed" ? "passed" : "skipped", conversationId: "conversation_publisher" }] });
  const p = ports(); p.world = { ...world, pipeline: () => pipeline };
  await attemptPrototypeDelivery(null, ID, p);
  expect(findSeatRound(ID)!.decision!.delivery.settlement?.reason).toBe(kind === "skipped" ? "target-stage-closed" : undefined);
  expect(telegramPostSignals("project-a", [], loadSeatRounds())).toHaveLength(kind === "skipped" ? 0 : 1);
});

test("a pipeline closed while receipt recovery waits settles before retry dispatch", async () => {
  insertSeatRound({ ...round(), source: { conversationId: "conversation_publisher", pipelineId: "prototype-lane", stageId: "publish" }, decision: decision() });
  const pipeline = { ...criticLane(), project: "project-a", state: "running" as "running" | "closed" };
  const p = ports(); p.world = { ...world, pipeline: () => pipeline };
  let ready!: () => void, release!: () => void;
  const recovering = new Promise<void>(resolve => { ready = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  p.delivery.recover = async () => { ready(); await hold; return { state: "failed", operationId: "operation-old" }; };
  let retries = 0; p.delivery.retry = async () => { retries++; return { state: "failed" }; };
  const pending = attemptPrototypeDelivery(null, ID, p);
  await recovering;
  pipeline.state = "closed";
  release();
  await pending;
  expect(retries).toBe(0);
  expect(findSeatRound(ID)!.decision!.delivery.settlement?.reason).toBe("target-pipeline-closed");
  expect(telegramPostSignals("project-a", [], loadSeatRounds())).toHaveLength(0);
});

test.each(["recommended", "explicit"])("B: verified Telegram member is persisted for %s replies", async kind => {
  const skip = kind === "recommended";
  if (!skip) teamStore().insertMember({ id: "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "Owner", role: "owner", status: "active", color: "sky", telegram: null, createdAt: new Date(NOW).toISOString(), createdBy: "claim", revokedAt: null });
  teamStore().insertMember({ id: MEMBER, name: "Replying member", role: skip ? "owner" : "member", status: "active", color: "sky", telegram: { userId: OWNER, username: null, firstName: null, linkedAt: new Date(NOW).toISOString() }, createdAt: new Date(NOW).toISOString(), createdBy: "claim", revokedAt: null });
  insertSeatRound(round());
  let actor: PrototypeDecision["decidedBy"];
  const p = ports();
  p.delivery.send = async saved => { actor = saved.decidedBy; return { state: "sent" }; };
  const input = { reviewId: ID, chosen: [], comment: "", ...(skip ? { skip: true as const } : { answers: [{ questionId: "where", options: [1] }] }) };
  const result = await runPrototypeAnswer({ round: round(), input }, "message-a", () => {}, { world, delivery: p.delivery, telegramUserId: OWNER }).done;
  expect(result.status).toBe("done");
  await settlePrototypeDeliveriesForTests();
  expect(actor).toEqual({ kind: "member", memberId: MEMBER });
  expect(findSeatRound(ID)!.decision!.decidedBy).toEqual(actor);
});

test("B: the real conversation ingress keeps its member gate for legacy and revoked actors", async () => {
  teamStore().insertMember({ id: MEMBER, name: "Owner", role: "owner", status: "active", color: "sky", telegram: null, createdAt: new Date(NOW).toISOString(), createdBy: "claim", revokedAt: null });
  for (const actor of [{ kind: "operator" as const }, { kind: "member" as const, memberId: "m_missing" }]) {
    const response = await conversationHostPOST(new NextRequest("http://localhost/api/conversation-host", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({ conversationId: "conversation_old", text: "answer" }) }), { actor });
    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe("member_required");
  }
});

test.each(["safe", "unknown"])("B: terminal reservation is authoritative over a queued journal, disposition=%s", async kind => {
  const duplicateRisk = kind === "unknown";
  const receipt = spyOn(settlement, "resolveSendReceipt").mockResolvedValue({ operationId: "operation-old", kind: "send", state: "failed", duplicateRisk, resend: duplicateRisk ? "verify-first" : "safe", reason: "failed", conversationId: "conversation_old", clientMessageId: "key", acceptedAt: null, settledAt: null, evidence: "delivery-record" });
  const client = spyOn(runtime, "runtimeHostClient").mockReturnValue({ operationStatus: async () => ({ operationId: "operation-old", receipt: { status: "queued" } }) } as never);
  try { expect((await prototypeDelivery.recover(decision()))?.state).toBe(duplicateRisk ? "uncertain" : "failed"); }
  finally { client.mockRestore(); receipt.mockRestore(); }
});

test.each([settlement.SEND_UNVERIFIED_REASON, settlement.SEND_UNRECORDED_REASON, settlement.SEND_UNSETTLEABLE_REASON])("B: an unknown-outcome terminal journal remains uncertain: %s", async reason => {
  const receipt = spyOn(settlement, "resolveSendReceipt").mockResolvedValue({ operationId: "operation-old", kind: "send", state: "failed", duplicateRisk: true, resend: "verify-first", reason, conversationId: "conversation_old", clientMessageId: "key", acceptedAt: null, settledAt: null, evidence: "delivery-record" });
  const client = spyOn(runtime, "runtimeHostClient").mockReturnValue({ operationStatus: async () => ({ operationId: "operation-old", receipt: { status: "failed", reason } }) } as never);
  try {
    expect((await prototypeDelivery.recover(decision()))?.state).toBe("uncertain");
    expect((await prototypeDelivery.retire?.(decision()))?.state).toBe("uncertain");
  } finally { client.mockRestore(); receipt.mockRestore(); }
});

test("B: proven non-execution follows the current seat after recovery, retaining the saved bytes", async () => {
  insertSeatRound({ ...round(), decision: decision() });
  const p = ports();
  let currentSeat = "conversation_old";
  p.world = { ...world, orchestrator: () => currentSeat };
  p.delivery.recover = async () => { currentSeat = "conversation_new"; return { state: "failed", operationId: "operation-old" }; };
  const recipients: string[] = [];
  p.delivery.send = async saved => { recipients.push(saved.delivery.conversationId!); expect(saved.delivery.text).toBe("Saved complete answer"); return { state: "sent" }; };
  p.delivery.retry = async () => { recipients.push("retried-old"); return { state: "sent" }; };
  await attemptPrototypeDelivery(null, ID, p);
  expect(recipients).toEqual(["conversation_new"]);
});

test.each(["pending", "uncertain"] as const)("B: %s execution on a replaced seat is never blindly resent", async state => {
  insertSeatRound({ ...round(), decision: decision() });
  const p = ports(); p.world = { ...world, orchestrator: () => "conversation_new" };
  p.delivery.recover = async () => ({ state, operationId: "operation-old" });
  let sends = 0; p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };
  await attemptPrototypeDelivery(null, ID, p);
  expect(sends).toBe(0);
  expect(findSeatRound(ID)!.decision!.delivery.conversationId).toBe("conversation_old");
});

test("B: automatic attempts and pending age are durably bounded, and the next seat wake carries the answer", async () => {
  insertSeatRound(round());
  decidePrototype(request(), null, { reviewId: ID, chosen: [], skip: true, comment: "Preserve my note." }, world);
  const p = ports(); let sends = 0;
  p.delivery.send = async () => { sends++; return { state: "failed" }; };
  for (let i = 0; i < 25; i++) await sweepPrototypeDeliveries(p, { force: true });
  expect(sends).toBeLessThanOrEqual(10);
  const saved = findSeatRound(ID)!;
  const signals = telegramPostSignals("project-a", [], [saved]);
  expect(signals.some(s => s.label.includes(saved.decision!.delivery.text) && s.actionable)).toBe(true);
  await resetPrototypeDeliveryWorkerForTests();
  await sweepPrototypeDeliveries(p, { force: true });
  expect(sends).toBeLessThanOrEqual(10);
});

test("B: queued replies retire with a visible reason after their durable age limit", async () => {
  const saved = decision(); saved.delivery.state = "pending";
  insertSeatRound({ ...round(), decision: saved });
  const p = ports(); p.now = () => NOW + 31 * 60_000;
  p.delivery.recover = async () => ({ state: "pending", operationId: "operation-old" });
  await sweepPrototypeDeliveries(p, { force: true });
  expect(telegramPostSignals("project-a", [], [findSeatRound(ID)!])).toEqual([]);
  expect(findSeatRound(ID)!.decision!.delivery.settlement?.reason).toBe("delivery-expired");
  expect(operatorDecisions("project-a", []).decisions).toEqual([]);
});

test("B: the receipt still settles after the final admitted attempt", async () => {
  const saved = decision(); saved.delivery.state = "pending"; saved.delivery.attempts = 10;
  insertSeatRound({ ...round(), decision: saved });
  const p = ports(); let recoveries = 0, sends = 0;
  p.delivery.recover = async () => { recoveries++; return { state: "sent", operationId: "operation-old" }; };
  p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };

  await sweepPrototypeDeliveries(p, { force: true });

  expect(recoveries).toBe(1);
  expect(sends).toBe(0);
  expect(findSeatRound(ID)!.decision!.delivery.state).toBe("sent");
});

test("D: task completion accepts a late delivered receipt after the age bound", async () => {
  const saved = decision(); saved.delivery.state = "pending"; saved.delivery.attempts = 1;
  saved.delivery.startedAt = new Date(NOW - 31 * 60_000).toISOString();
  saveTasks([task([{ ...round("task-a"), decision: saved }])]);
  const p = ports(); let sends = 0;
  p.now = () => NOW;
  p.delivery.recover = async () => ({ state: "sent", operationId: "operation-old" });
  p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };

  await sweepPrototypeDeliveries(p, { force: true });

  const delivered = loadTasks()[0]!.prototypeReviews![0]!.decision!;
  expect(delivered.delivery.state).toBe("sent");
  expect(delivered.delivery.exhaustedAt).toBeUndefined();
  expect(sends).toBe(0);
  expect(patchTask(loadTasks(), "task-a", { status: "done" }, new Date(NOW).toISOString()).ok).toBe(true);
});

test("B: a new process cannot reset an exhausted decision's retry budget", async () => {
  const saved = decision(); delete saved.delivery.operationId; delete saved.delivery.dispatchedAt;
  insertSeatRound({ ...round(), decision: saved });
  const run = async () => {
    const child = Bun.spawn([process.execPath, new URL("./answerDeliveryChild.fixture.ts", import.meta.url).pathname], {
      env: { ...process.env, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(stderr).not.toContain("error:"); expect(code).toBe(0);
    return JSON.parse(stdout).attempts as number;
  };
  expect(await run()).toBe(10);
  expect(await run()).toBe(0);
});

test("C: badge notices and the panel include the same undelivered task and seat rounds", () => {
  const saved = decision(); saved.delivery.failingSince = "2026-10-16T07:00:00Z";
  const t = task([{ ...round("task-a"), decision: saved }]); saveTasks([t]);
  const seat = { ...round(), id: "pr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", decision: structuredClone(saved) };
  insertSeatRound(seat);
  const notices = prototypeReviewNotices([t], seatDecisionNotices("project-a"));
  const panel = operatorDecisions("project-a", [t]).decisions;
  expect(notices.map(n => n.reviewId).sort()).toEqual([ID, seat.id]);
  expect(panel.map(r => r.id).sort()).toEqual(notices.map(n => n.reviewId).sort());
  expect(panel.every(r => r.decision?.delivery.phase === "attention")).toBe(true);
});

test("C: seat answer notices use the canonical project after project succession", () => {
  expect(persistProjectAliases([{ source: "project-previous", target: "project-a", displayName: "Project A" }])).toBe(true);
  const saved = decision(); saved.delivery.failingSince = "2026-10-16T07:00:00Z";
  const historical = { ...round(), project: "project-previous", decision: saved };
  insertSeatRound(historical);

  const panel = operatorDecisions("project-a", []).decisions;
  const notices = seatDecisionNotices().filter(notice => notice.project === "project-a");

  expect(panel.map(item => item.id)).toEqual([ID]);
  expect(notices.map(item => item.reviewId)).toEqual(panel.map(item => item.id));
  expect(notices[0]).toMatchObject({ project: "project-a", target: { project: "project-a" }, undelivered: true });
});

test.each(["pending", "failed", "uncertain", "no-orchestrator"] as const)("D: %s decided rounds block both task commands and direct store completion", state => {
  const saved = decision(); saved.delivery.state = state;
  const t = task([{ ...round("task-a"), decision: saved }, { ...round("task-a"), id: "pr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }]);
  expect(patchTask([t], t.id, { status: "done" }, new Date(NOW).toISOString())).toMatchObject({ ok: false, status: 409, code: "TASK_DECISION_UNDELIVERED" });
  saveTasks([t]);
  expect(() => mutateTasks(tasks => { tasks[0]!.status = "done"; return { tasks, result: null }; })).toThrow("undelivered");
  expect(loadTasks()[0]!.status).toBe("assigned");
  const delivered = task([{ ...round("task-a"), decision: { ...saved, delivery: { ...saved.delivery, state: "sent" } } }]);
  expect(patchTask([delivered], delivered.id, { status: "done" }, new Date(NOW).toISOString()).ok).toBe(true);
});


test.each(["pending", "failed", "uncertain", "no-orchestrator"] as const)("D: direct store completion refuses a %s decided round atomically", state => {
  const saved = decision(); saved.delivery.state = state;
  saveTasks([task([{ ...round("task-a"), decision: saved }])]);
  expect(() => mutateTasks(tasks => { tasks[0]!.status = "done"; return { tasks, result: null }; })).toThrow("undelivered");
  expect(loadTasks()[0]!.status).toBe("assigned");
});

test("C: historical undelivered rounds survive beside a newer unanswered form in the summary and panel", () => {
  const saved = decision(); saved.delivery.failingSince = "2026-10-16T07:00:00Z";
  const next = { ...round("task-a"), id: "pr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
  const t = task([{ ...round("task-a"), decision: saved }, next]);
  const summarized = withPrototypeReviewSummaries([t], new Map(), NOW);
  const notices = prototypeReviewNotices(summarized as BoardTask[], [], NOW);
  expect(notices.map(n => n.reviewId).sort()).toEqual([ID, next.id]);
  expect(operatorDecisions("project-a", [t]).decisions.map(r => r.id).sort()).toEqual([ID, next.id]);
});

test("B: an authenticated member can recover a legacy saved reply without changing its answer or key", () => {
  teamStore().insertMember({ id: MEMBER, name: "Owner", role: "owner", status: "active", color: "sky", telegram: null, createdAt: new Date(NOW).toISOString(), createdBy: "claim", revokedAt: null });
  const cookie = mintSession(teamStore(), MEMBER, "claim", { surface: "desktop", browser: "chrome" }, NOW).value;
  const saved = decision(); saved.delivery.failures = 460;
  insertSeatRound({ ...round(), decision: saved });
  const req = new NextRequest("http://localhost", { headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${cookie}` } });
  decidePrototype(req, null, { reviewId: ID, retry: true }, world);
  const adopted = findSeatRound(ID)!.decision!;
  expect(adopted.decidedBy).toEqual({ kind: "member", memberId: MEMBER });
  expect(adopted.delivery.clientMessageId).toBe(saved.delivery.clientMessageId);
  expect(adopted.delivery.text).toBe(saved.delivery.text);
  expect(adopted.comment).toBe(saved.comment);
});

test.each(["fenced", "accepted", "unavailable"])("B: replacement seat admission waits for old execution to be %s", async outcome => {
  insertSeatRound({ ...round(), decision: decision() });
  let transitioned = false;
  const client = spyOn(runtime, "runtimeHostClient").mockReturnValue({
    operationStatus: async () => transitioned ? outcome === "accepted" ? { operationId: "operation-old", receipt: { status: "delivering" } } : null : { operationId: "operation-old", receipt: { status: "queued" } },
    transitionOperation: async (_id: string, _state: string, detail: { reason: string }, guard: { fromStatuses: string[] }) => {
      expect(guard.fromStatuses).toEqual(["pending", "queued"]); transitioned = true;
      if (outcome !== "fenced") throw new Error("fence refused");
      return { operationId: "operation-old", receipt: { status: "failed", reason: detail.reason } };
    },
  } as never);
  const recipients: string[] = [];
  const p = ports(); p.world = { ...world, orchestrator: () => "conversation_new" };
  p.delivery = { ...prototypeDelivery, recover: async () => ({ state: "failed", operationId: "operation-old" }),
    send: async saved => { recipients.push(saved.delivery.conversationId!); return { state: "sent" }; },
    retry: async () => { recipients.push("retried-old"); return { state: "sent" }; } };
  try {
    await attemptPrototypeDelivery(null, ID, p);
    expect(recipients).toEqual(outcome === "fenced" ? ["conversation_new"] : []);
  } finally { client.mockRestore(); }
});

test("D: automatic ghost settlement keeps a task with a saved undelivered answer", () => {
  const saved = decision();
  const t = task([{ ...round("task-a"), decision: saved }]);
  t.text = LEGACY_FIXTURE_TITLE; t.origin = { kind: "launch", key: "launch-fixture", refinement: "pending" };
  const input = { tasks: [t], pipelineTaskIds: new Set<string>(), seatIdentities: new Set<string>(), transcriptOf: () => ({ mtimeMs: null }), nowMs: NOW, idleMs: 0 };
  const plan = planGhostSettlement(input);
  expect(applyGhostSettlement([t], plan, input, new Date(NOW).toISOString()).settled).toEqual([]);
});

test.each(["seat", "task"])("B: %s delivery storage waits off the loop for a peer SQLite lock", async kind => {
  if (kind === "seat") insertSeatRound(round()); else saveTasks([task()]);
  const taskId = kind === "seat" ? null : "task-a";
  decidePrototype(request(), taskId, { reviewId: ID, chosen: [], skip: true, comment: "" }, world);
  const database = kind === "seat" ? path.join(root, "state.sqlite") : path.join(path.dirname(TASKS_FILE), "state.sqlite");
  const ready = path.join(root, "holder-ready");
  const release = path.join(root, "go");
  const child = Bun.spawn([process.execPath, new URL("../state/lockWait.fixture.ts", import.meta.url).pathname, "hold-until-release", database, ready, release, "10000"], { env: { ...process.env, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe" });
  let ticks = 0;
  const timer = setInterval(() => { if (stateLockWaitsInFlight().length) ticks++; }, 5);
  try {
    const deadline = performance.now() + 5000;
    while (!fs.existsSync(ready)) { if (child.exitCode !== null || performance.now() > deadline) throw new Error("peer lock did not become ready"); await Bun.sleep(5); }
    await Bun.sleep(650);
    const attempt = attemptPrototypeDelivery(taskId, ID, ports());
    const waitDeadline = performance.now() + 5000;
    while (ticks <= 5) {
      if (child.exitCode !== null || performance.now() > waitDeadline) throw new Error("delivery did not wait for the peer lock");
      await Bun.sleep(5);
    }
    fs.writeFileSync(release, "release");
    await attempt;
    expect(ticks).toBeGreaterThan(5);
    expect(await child.exited).toBe(0);
  } finally { clearInterval(timer); fs.writeFileSync(release, "release"); if (child.exitCode === null) child.kill(); await child.exited; }
}, 10000);


test.each(["delivered", "closed-target"])("B: retention keeps active undelivered answers and can retire a %s answer", async kind => {
  for (let i = 0; i < SEAT_ROUNDS_LIMIT; i++) {
    const id = `pr_${i.toString(16).padStart(32, "0")}`;
    insertSeatRound({ ...round(), id, createdAt: new Date(NOW + i * 1000).toISOString(), decision: decision() });
  }
  expect(() => insertSeatRound(round())).toThrow();
  expect(loadSeatRounds()).toHaveLength(SEAT_ROUNDS_LIMIT);
  const first = `pr_${"0".repeat(32)}`;
  if (kind === "delivered") mutateSeatRound(first, round => { round.decision!.delivery.state = "sent"; });
  else {
    mutateSeatRound(first, round => { round.source.pipelineId = "prototype-lane"; });
    const p = ports(); p.world = { ...world, pipeline: () => ({ ...criticLane(), project: "project-a", state: "closed" }) };
    await attemptPrototypeDelivery(null, first, p);
  }
  expect(insertSeatRound(round())).toEqual([first]);
  expect(findSeatRound(ID)).toBeDefined();
}, 15000);


test("a late delivered journal settles an uncertain reservation without retry", async () => {
  const receipt = spyOn(settlement, "resolveSendReceipt").mockResolvedValue({ operationId: "operation-old", kind: "send", state: "failed", duplicateRisk: true, resend: "verify-first", reason: settlement.SEND_UNVERIFIED_REASON, conversationId: "conversation_old", clientMessageId: "key", acceptedAt: null, settledAt: null, evidence: "delivery-record" });
  const client = spyOn(runtime, "runtimeHostClient").mockReturnValue({ operationStatus: async () => ({ operationId: "operation-old", receipt: { status: "delivered" } }) } as never);
  try { expect(await prototypeDelivery.recover(decision())).toEqual({ state: "sent", operationId: "operation-old" }); }
  finally { client.mockRestore(); receipt.mockRestore(); }
});

test("review: a quiet successor tick cannot credit a predecessor-only answer wake", async () => {
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  const { currentSeat } = await import("@/lib/orchestrator/seatChannel");
  const { DEFAULT_SEAT_TICK_POLICY, seatTickDecision, seatTickWakeCommit } = await import("@/lib/monitor/seatTick");
  const { defaultSeatTickSettings, effectiveSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const { emptySeatTickState } = await import("@/lib/monitor/types");
  const { writeSeatTickState, peekSeatTickState } = await import("@/lib/monitor/seatTickState");
  beginOrchestratorSeatIntent({ project: "project-a", mandate: "coordinate", mode: "existing", clientRequestId: "predecessor-seat" });
  completeOrchestratorSeatIntent({ project: "project-a", clientRequestId: "predecessor-seat", conversationId: "conversation_predecessor", path: "predecessor-transcript" });
  const predecessor = currentSeat("project-a")!;
  const saved = decision(); saved.delivery.state = "uncertain"; saved.delivery.exhaustedAt = saved.at;
  const r = { ...round(), decision: saved }; insertSeatRound(r);
  const signal = telegramPostSignals("project-a", [], [r])[0]!;
  const predecessorVersion = (await import("@/lib/monitor/seatTick")).seatTickSignalVersion(signal, { conversationId: predecessor.conversationId!, seatEpoch: predecessor.seatEpoch });
  const state = seatTickWakeCommit({ ...emptySeatTickState(), seatEpoch: predecessor.seatEpoch }, {
    proposal: false, reasons: [], fingerprint: "predecessor", eventsThrough: 0, children: [],
    itemsShown: [predecessorVersion], itemLines: [{ version: predecessorVersion, line: signal.label }],
  }, NOW);
  beginOrchestratorSeatIntent({ project: "project-a", mandate: "coordinate", mode: "existing", clientRequestId: "successor-seat" });
  completeOrchestratorSeatIntent({ project: "project-a", clientRequestId: "successor-seat", conversationId: "conversation_successor", path: "successor-transcript" });
  const successor = currentSeat("project-a")!;
  const settings = defaultSeatTickSettings("project-a");
  settings.enabled = false; settings.updatedAt = new Date(NOW).toISOString();
  const quiet = seatTickDecision({
    project: "project-a", now: NOW + 1, seat: { conversationId: successor.conversationId!, seatEpoch: successor.seatEpoch, path: null,
      designatedAt: new Date(NOW).toISOString(), turn: "idle", activity: null },
    pipelines: [], tasks: [], events: [], pullRequests: [], pullRequestsUnavailable: null, signals: [], ownLanes: [],
    children: [], childrenUnavailable: null, changeFingerprint: "quiet", state,
    policy: DEFAULT_SEAT_TICK_POLICY, settings: effectiveSeatTickSettings(settings, NOW + 1, 60 * 60 * 1000),
  });
  expect(quiet.verdict.kind).toBe("quiet");
  expect(quiet.state.seatEpoch).toBe(successor.seatEpoch);
  expect(quiet.state.itemsShown).toContain(predecessorVersion);
  writeSeatTickState("project-a", quiet.state);

  const p = ports(); p.world = { ...world, orchestrator: () => successor.conversationId! };
  p.delivery.recover = async () => ({ state: "uncertain", operationId: "operation-old" });
  let sends = 0; p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };
  await attemptPrototypeDelivery(null, ID, p);
  expect(findSeatRound(ID)!.decision!.delivery.state).toBe("uncertain");
  expect(findSeatRound(ID)!.decision!.delivery.wakeReceipt).toBeUndefined();
  expect(peekSeatTickState("project-a").lastWakeAt).toBe(new Date(NOW).toISOString());
  expect(sends).toBe(0);
});

test.each(["same-seat", "rotated-seat", "cut-bullet"])("review: upgrade rebinds only a complete legacy answer wake two hours later (%s)", async recipientCase => {
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  const { currentSeat } = await import("@/lib/orchestrator/seatChannel");
  const { emptySeatTickState } = await import("@/lib/monitor/types");
  const { seatTickSignalVersion, seatTickWakeCommit } = await import("@/lib/monitor/seatTick");
  const { writeSeatTickState, peekSeatTickState } = await import("@/lib/monitor/seatTickState");
  beginOrchestratorSeatIntent({ project: "project-a", mandate: "coordinate", mode: "existing", clientRequestId: "legacy-wake-seat" });
  completeOrchestratorSeatIntent({ project: "project-a", clientRequestId: "legacy-wake-seat", conversationId: "conversation_legacy", path: "legacy-transcript" });
  const originalSeat = currentSeat("project-a")!;
  const saved = decision(); saved.delivery.state = "uncertain"; saved.delivery.exhaustedAt = saved.at;
  const r = { ...round(), decision: saved }; insertSeatRound(r);
  const signal = telegramPostSignals("project-a", [], [r])[0]!;
  const legacyVersion = seatTickSignalVersion(signal, null);
  const line = `- [signal] ${signal.id} — ${signal.label}`;
  const commit = {
    proposal: false, reasons: [], fingerprint: "legacy-wake", eventsThrough: 0, children: [],
    itemsShown: [legacyVersion], itemLines: [{ version: legacyVersion, line }],
  };
  const state = {
    ...emptySeatTickState(), seatEpoch: originalSeat.seatEpoch,
    outstandingWake: { clientMessageId: "seat-tick:legacy", conversationId: originalSeat.conversationId!, seatEpoch: originalSeat.seatEpoch,
      operationId: "legacy-wake-operation", text: `Wake\nItems:\n${recipientCase === "cut-bullet" ? line.slice(0, 50) : line}`, commit },
  };
  const landed = seatTickWakeCommit(state, commit, NOW);
  const currentVersion = seatTickSignalVersion(signal, { conversationId: originalSeat.conversationId!, seatEpoch: originalSeat.seatEpoch });
  expect(landed.itemsShown?.includes(currentVersion)).toBe(recipientCase !== "cut-bullet");
  expect(landed.itemsShown?.includes(legacyVersion)).toBe(false);
  writeSeatTickState("project-a", landed);

  let current = originalSeat;
  if (recipientCase === "rotated-seat") {
    beginOrchestratorSeatIntent({ project: "project-a", mandate: "coordinate", mode: "existing", clientRequestId: "legacy-wake-successor" });
    completeOrchestratorSeatIntent({ project: "project-a", clientRequestId: "legacy-wake-successor", conversationId: "conversation_successor", path: "successor-transcript" });
    current = currentSeat("project-a")!;
    writeSeatTickState("project-a", { ...peekSeatTickState("project-a"), seatEpoch: current.seatEpoch });
  }
  setSystemTime(NOW + 2 * 60 * 60 * 1000);
  const p = ports(); p.now = () => NOW + 2 * 60 * 60 * 1000; p.world = { ...world, orchestrator: () => current.conversationId! };
  p.delivery.recover = async () => ({ state: "uncertain", operationId: "operation-old" });
  let sends = 0; p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };
  await attemptPrototypeDelivery(null, ID, p);
  expect(findSeatRound(ID)!.decision!.delivery.state).toBe(recipientCase === "same-seat" ? "sent" : "uncertain");
  expect(findSeatRound(ID)!.decision!.delivery.wakeReceipt?.conversationId ?? undefined).toBe(recipientCase === "same-seat" ? originalSeat.conversationId ?? undefined : undefined);
  expect(sends).toBe(0);
});

test("uncertain predecessor is verified before the answer follows the replacement seat", async () => {
  insertSeatRound({ ...round(), decision: decision() });
  const p = ports(); p.world = { ...world, orchestrator: () => "conversation_new" };
  p.delivery.recover = async () => ({ state: "uncertain", operationId: "operation-old" });
  let retired = 0, sends = 0;
  p.delivery.retire = async () => { retired++; return { state: "failed", operationId: "operation-old" }; };
  p.delivery.send = async saved => { sends++; expect(saved.delivery.conversationId).toBe("conversation_new"); return { state: "sent", operationId: "operation-new" }; };
  await attemptPrototypeDelivery(null, ID, p);
  await attemptPrototypeDelivery(null, ID, p);
  expect(retired).toBe(1); expect(sends).toBe(1);
});

test.each(["current", "older-seat", "different-answer", "not-landed", "cut-bullet", "accounting-gap", "redacted-answer", "rotation"])("a complete delivered wake settles an exhausted answer only with current exact evidence: %s", async kind => {
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  const { currentSeat } = await import("@/lib/orchestrator/seatChannel");
  const { emptySeatTickState } = await import("@/lib/monitor/types");
  const { seatTickSignalVersion, seatTickWakeCommit } = await import("@/lib/monitor/seatTick");
  const { writeSeatTickState } = await import("@/lib/monitor/seatTickState");
  beginOrchestratorSeatIntent({ project: "project-a", mandate: "coordinate", mode: "existing", clientRequestId: "wake-evidence-seat" });
  completeOrchestratorSeatIntent({ project: "project-a", clientRequestId: "wake-evidence-seat", conversationId: "conversation_current", path: "fixture-transcript" });
  const seat = currentSeat("project-a")!;
  const saved = decision(); saved.delivery.state = "uncertain"; saved.delivery.exhaustedAt = saved.at;
  if (kind === "redacted-answer") saved.delivery.text = ["See", "", "home", "fixture", "notes"].join("/");
  const r = { ...round(), decision: saved }; insertSeatRound(r);
  const proofRound = structuredClone(r);
  if (kind === "different-answer") proofRound.decision.delivery.text = "Different answer";
  const signal = telegramPostSignals("project-a", [], [proofRound])[0]!;
  const version = seatTickSignalVersion(signal, { conversationId: seat.conversationId!, seatEpoch: seat.seatEpoch });
  const line = `- [signal] ${signal.id} — ${signal.label}`;
  const state = { ...emptySeatTickState(), seatEpoch: seat.seatEpoch - Number(kind === "older-seat"),
    outstandingWake: { clientMessageId: "seat-tick:fixture", conversationId: seat.conversationId!, seatEpoch: seat.seatEpoch, operationId: "wake-operation", text: kind === "cut-bullet" ? line.slice(0, 50) : line,
      commit: { proposal: false, reasons: [], fingerprint: "fixture", eventsThrough: 0, children: [], itemsShown: [version], itemLines: [{ version, line }] } } };
  writeSeatTickState("project-a", kind === "not-landed" ? state : seatTickWakeCommit(state, state.outstandingWake.commit, NOW));
  if (kind === "accounting-gap") {
    const { peekSeatTickState } = await import("@/lib/monitor/seatTickState");
    const peek = spyOn(await import("@/lib/monitor/seatTickState"), "peekSeatTickState").mockReturnValue({ ...peekSeatTickState("project-a"), accounting: { filename: "fixture", revision: 1, gap: "unreadable" } });
    try {
      const p = ports(); p.delivery.recover = async () => ({ state: "uncertain", operationId: "operation-old" });
      await attemptPrototypeDelivery(null, ID, p);
      expect(findSeatRound(ID)!.decision!.delivery.state).toBe("uncertain");
    } finally { peek.mockRestore(); }
    return;
  }
  const p = ports(); p.world = { ...world, orchestrator: () => seat.conversationId! };
  p.delivery.recover = async () => ({ state: "uncertain", operationId: "operation-old" });
  let sends = 0; p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };
  const tickState = await import("@/lib/monitor/seatTickState");
  const peek = tickState.peekSeatTickState;
  const rotation = kind === "rotation" ? spyOn(tickState, "peekSeatTickState").mockImplementation(project => {
    const state = peek(project);
    beginOrchestratorSeatIntent({ project, mandate: "coordinate", mode: "existing", clientRequestId: "wake-evidence-next" });
    completeOrchestratorSeatIntent({ project, clientRequestId: "wake-evidence-next", conversationId: "conversation_replacement", path: "replacement-transcript" });
    return state;
  }) : null;
  try { await attemptPrototypeDelivery(null, ID, p); } finally { rotation?.mockRestore(); }
  expect(findSeatRound(ID)!.decision!.delivery.state).toBe(kind === "current" ? "sent" : "uncertain");
  if (kind === "current") {
    const { prototypeRoundMetadata } = await import("./model");
    expect(prototypeRoundMetadata(findSeatRound(ID)!).decision!.delivery).toEqual({ state: "sent", retryable: false });
  }
  expect(findSeatRound(ID)!.decision!.delivery.operationId).toBe("operation-old");
  expect(sends).toBe(0);
});


test.each(["seat", "task"])("explicit %s resend returns an uncertainty explanation and never replays input", async kind => {
  const { decisionsPOST, reviewPOST } = await import("./http");
  const saved = decision(); saved.delivery.state = "uncertain";
  if (kind === "seat") insertSeatRound({ ...round(), decision: saved });
  else saveTasks([task([{ ...round("task-a"), decision: saved }])]);
  const p = ports();
  p.delivery.recover = async () => ({ state: "uncertain", operationId: "operation-old" });
  let sends = 0; p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };
  const req = new NextRequest("http://localhost/api/projects/decisions", { method: "POST", headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ project: "project-a", reviewId: ID, retry: true }) });
  const response = kind === "seat" ? await decisionsPOST(req, p.world, p.delivery) : await reviewPOST(req, "task-a", p.world, p.delivery, p.now);
  expect(response.status).toBe(409);
  expect((await response.json()).error).toContain("ризик дублювання");
  expect(sends).toBe(0);
});

test.each(["seat", "task"])("Telegram resend of a decided %s form explains the saved-answer delivery action", async kind => {
  const { resendTelegramPOST } = await import("./http");
  if (kind === "seat") insertSeatRound({ ...round(), decision: decision() });
  else saveTasks([task([{ ...round("task-a"), decision: decision() }])]);
  const response = await resendTelegramPOST(new NextRequest("http://localhost/api/prototype-reviews/telegram", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({ reviewId: ID, clientRequestId: "resend-decided" }) }), world);
  expect(response.status).toBe(409);
  expect((await response.json()).error).toContain("поточному координатору");
});

test.each(["sent", "pending", "failed", "no-orchestrator"] as const)("explicit resend reports %s from the actual delivery attempt", async outcome => {
  const { decisionsPOST } = await import("./http");
  insertSeatRound({ ...round(), decision: { ...decision(), delivery: { ...decision().delivery, state: "uncertain", attempts: 10, exhaustedAt: new Date(NOW).toISOString() } } });
  const p = ports();
  p.world = { ...world, orchestrator: () => outcome === "no-orchestrator" ? null : "conversation_current" };
  if (outcome === "no-orchestrator") mutateSeatRound(ID, r => { r.decision!.delivery.conversationId = null; });
  p.delivery.recover = async () => null;
  let sends = 0; p.delivery.send = async saved => { sends++; expect(saved.delivery.conversationId).toBe("conversation_current"); return { state: outcome === "no-orchestrator" ? "failed" : outcome, operationId: "operation-current" }; };
  const req = () => new NextRequest("http://localhost/api/projects/decisions", { method: "POST", headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost" }, body: JSON.stringify({ project: "project-a", reviewId: ID, retry: true }) });
  const response = await decisionsPOST(req(), p.world, p.delivery);
  expect(response.status).toBe(outcome === "failed" ? 503 : outcome === "no-orchestrator" ? 409 : 200);
  expect(sends).toBe(outcome === "no-orchestrator" ? 0 : 1);
  if (outcome === "sent") { expect((await decisionsPOST(req(), p.world, p.delivery)).status).toBe(200); expect(sends).toBe(1); }
});


test("a saved failed operation waits when the project has no current seat", async () => {
  insertSeatRound({ ...round(), decision: decision() });
  const p = ports(); p.world = { ...world, orchestrator: () => null };
  p.delivery.recover = async () => ({ state: "failed", operationId: "operation-old" });
  let sends = 0; p.delivery.send = p.delivery.retry = async () => { sends++; return { state: "sent" }; };
  await attemptPrototypeDelivery(null, ID, p);
  expect(sends).toBe(0);
  expect(findSeatRound(ID)!.decision!.delivery).toMatchObject({ state: "no-orchestrator", operationId: "operation-old", conversationId: "conversation_old" });
});


test.each(["task", "seat", "no-seat"])("the absolute delivery cutoff survives a real process restart: %s", async kind => {
  const saved = decision();
  saved.delivery.startedAt = new Date(NOW - 30 * 60_000).toISOString();
  if (kind === "no-seat") { saved.delivery.conversationId = null; saved.delivery.state = "no-orchestrator"; }
  const published = { ...round(kind === "task" ? "task-a" : null), decision: saved };
  if (kind === "task") saveTasks([task([published])]); else insertSeatRound(published);
  const child = Bun.spawn([process.execPath, "-e", `
    import { attemptPrototypeDelivery } from ${JSON.stringify(new URL("./decision.ts", import.meta.url).pathname)};
    import { loadTasks } from ${JSON.stringify(new URL("../tasks/store.ts", import.meta.url).pathname)};
    loadTasks();
    let sends = 0;
    const d = await attemptPrototypeDelivery(${JSON.stringify(published.taskId)}, ${JSON.stringify(ID)}, {
      now: () => ${NOW}, world: { pipeline: () => null, orchestrator: () => ${kind === "no-seat" ? "null" : '"conversation_old"'} },
      delivery: { recover: async () => ({state:"uncertain"}), send: async () => { sends++; return {state:"sent"}; }, retry: async () => { sends++; return {state:"sent"}; } }
    });
    console.log(JSON.stringify({sends, delivery:d.delivery}));
  `], { env: { ...process.env, LLV_STATE_DIR: kind === "task" ? path.dirname(TASKS_FILE) : process.env.LLV_STATE_DIR, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit).toBe(0);
  expect(stderr).not.toContain("error:");
  expect(JSON.parse(stdout)).toMatchObject({ sends: 0, delivery: { settlement: { reason: "delivery-expired" } } });
  const held = kind === "task" ? loadTasks()[0]!.prototypeReviews![0]! : findSeatRound(ID)!;
  expect(held.decision!.comment).toBe(saved.comment);
  expect(held.decision!.delivery.operationId).toBe(saved.delivery.operationId);
  expect(held.decision!.delivery.settlement?.reason).toBe("delivery-expired");
});


test.each(["sent", "pending", "failed"] as const)("receipt recovery crossing the cutoff preserves %s evidence without a resend", async state => {
  insertSeatRound({ ...round(), decision: decision() });
  let clock = NOW + 30 * 60_000 - 1;
  let sends = 0;
  const p = ports(); p.now = () => clock;
  p.delivery.recover = async () => { clock++; return { state, operationId: "operation-old" }; };
  p.delivery.send = p.delivery.retry = async () => { sends++; throw new Error("cutoff must prevent a resend"); };
  await attemptPrototypeDelivery(null, ID, p);
  expect(sends).toBe(0);
  const saved = findSeatRound(ID)!.decision!;
  expect(saved.delivery.state).toBe(state === "sent" ? "sent" : "failed");
  expect(saved.delivery.settlement?.reason).toBe(state === "sent" ? undefined : "delivery-expired");
});

test("a cutoff reached while checking the current seat prevents dispatch", async () => {
  insertSeatRound({ ...round(), decision: decision() });
  let clock = NOW + 30 * 60_000 - 1;
  let arm = false;
  let sends = 0;
  const p = ports(); p.now = () => clock;
  p.delivery.recover = async () => { arm = true; return { state: "failed", operationId: "operation-old" }; };
  p.world = { ...world, orchestrator: () => { if (arm) queueMicrotask(() => { clock = NOW + 30 * 60_000; }); return "conversation_old"; } };
  p.delivery.send = p.delivery.retry = async () => { sends++; throw new Error("cutoff must prevent dispatch"); };
  await attemptPrototypeDelivery(null, ID, p);
  expect(sends).toBe(0);
  expect(findSeatRound(ID)!.decision!.delivery.settlement?.reason).toBe("delivery-expired");
});


test.each(["delivery-expired", "target-pipeline-closed", "target-stage-closed"] as const)("a retired answer still round-trips through the strict replica reader: %s", async reason => {
  const saved = decision();
  saved.answers = [{ questionId: "where", options: [0] }];
  saved.delivery.settlement = { reason, at: new Date(NOW).toISOString() };
  const held = task([{ ...round("task-a"), decision: saved }]);
  const wire = prototypeReviewReplica(held)!;
  expect(isPrototypeReplica(JSON.parse(JSON.stringify(wire)), held.id, held.project)).toBe(true);
  const { readPrototypeReviews } = await import("./read");
  expect(readPrototypeReviews(held).rounds[0]!.decision!.delivery.settlement?.reason).toBe(reason);
});

test("capacity keeps a waiting operator form, refuses an ambiguous prefix and reopens its legacy picture without a checkout claim", async () => {
  const { createHash } = await import("node:crypto");
  const { roundDirectory } = await import("./store");
  const { prototypeMediaGET } = await import("./media");
  const { localRoundViews } = await import("./read");
  const first = round();
  const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
  const id = createHash("sha256").update(bytes).digest("hex");
  const legacy = { kind: "checkout", lane: "ab12cd34", revision: "a".repeat(40), tree: "clean", branch: "pipeline/layout-ab12cd34" };
  first.variants = [{ number: 1, name: "One", description: "", videos: [], frames: [{ caption: "Panel",
    image: { id, mime: "image/png", bytes: bytes.length } }] }];
  Object.assign(first.variants[0]!.frames[0]!.image, { source: legacy });
  fs.mkdirSync(roundDirectory(ID), { recursive: true });
  fs.writeFileSync(path.join(roundDirectory(ID), id + ".png"), bytes);
  insertSeatRound(first);
  const held: BoardTask = { ...task([]), status: "blocked", hold: { kind: "operator", note: "Choose", by: "operator", since: first.createdAt, ref: ID } };
  saveTasks([held]);
  const collision = ID.slice(0, -1) + "b";
  insertSeatRound({ ...round(), id: collision, createdAt: new Date(NOW + 1000).toISOString() });
  for (let n = 2; n < SEAT_ROUNDS_LIMIT; n++) {
    const answer = decision();
    if (n === 2) answer.delivery.state = "sent";
    insertSeatRound({ ...round(), id: "pr_" + n.toString(16).padStart(32, "0"), decision: answer,
      createdAt: new Date(NOW + n * 1000).toISOString() });
  }
  expect(insertSeatRound({ ...round(), id: "pr_" + "f".repeat(32) })).toEqual(["pr_" + "2".padStart(32, "0")]);
  expect(loadTasks()[0]?.hold?.ref).toBe(ID);
  const read = (ref: string, project: string) => prototypeMediaGET(request(), "", ref, id, "image",
    { ...world, caller: () => ({ conversationId: "conversation_reader", project }) });
  expect((await read(ID.slice(0, 11), first.project)).status).toBe(409);
  expect((await read(ID, "project-b")).status).toBe(403);
  for (const ref of [ID, ID]) {
    const retained = findSeatRound(ref)!;
    expect(localRoundViews([retained], null)[0]!.variants[0]!.frames[0]!.image.source).toBeUndefined();
    const response = await read(ref, first.project);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  }
}, 15000);

/* Capacity eviction takes the oldest settled seat round and reads no task
   hold, so the spare sent answer is the older one here: the first
   publication at capacity removes it and the held answer stays readable. */
test("a sent seat answer keeps its legacy media through a capacity eviction and a cold reopen, then leaves with its round", async () => {
  const { createHash } = await import("node:crypto");
  const { publishPrototype, roundDirectory } = await import("./store");
  const { prototypeMediaGET } = await import("./media");
  const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
  const id = createHash("sha256").update(bytes).digest("hex");
  const first = round();
  first.decision = decision();
  first.decision.delivery.state = "sent";
  first.variants = [{ number: 1, name: "One", description: "Panel", videos: [], frames: [{ caption: "Panel",
    image: { id, mime: "image/png", bytes: bytes.length } }] }];
  Object.assign(first.variants[0]!.frames[0]!.image, { source: { kind: "checkout", lane: "ab12cd34",
    revision: "a".repeat(40), tree: "clean", branch: "pipeline/layout-ab12cd34" } });
  fs.mkdirSync(roundDirectory(ID), { recursive: true });
  fs.writeFileSync(path.join(roundDirectory(ID), id + ".png"), bytes);
  insertSeatRound(first);
  saveTasks([{ ...task([]), status: "blocked", hold: { kind: "operator", note: "Choose", by: "operator", since: first.createdAt, ref: ID } }]);
  const read = (ref: string, project = first.project) => prototypeMediaGET(request(), "", ref, id, "image",
    { ...world, caller: () => ({ conversationId: "conversation_reader", project }) });
  expect(Buffer.from(await (await read(ID.slice(0, 11))).arrayBuffer())).toEqual(bytes);
  const spare = "pr_" + "1".padStart(32, "0");
  for (let n = 1; n < SEAT_ROUNDS_LIMIT; n++) {
    const row = round();
    row.id = n === 2 ? ID.slice(0, -1) + "b" : "pr_" + n.toString(16).padStart(32, "0");
    row.publicationKey = "other-" + n;
    row.createdAt = new Date(NOW + (n === 1 ? -1000 : n * 1000)).toISOString();
    if (n === 1) { row.decision = decision(); row.decision.delivery.state = "sent"; }
    insertSeatRound(row);
  }
  expect(loadSeatRounds()).toHaveLength(200);
  expect((await read(ID.slice(0, 11))).status).toBe(409);
  expect((await read(ID, "project-b")).status).toBe(403);
  const publish = (clientRequestId: string) => publishPrototype({ clientRequestId, title: "Next", questions: first.questions },
    null, first.source, first.project);
  setSystemTime(NOW + 201000);
  await publish("at-capacity");
  expect(findSeatRound(spare)).toBeUndefined();
  expect(Buffer.from(await (await read(ID)).arrayBuffer())).toEqual(bytes);
  // A cold reader opens the seat store; tasks live under TASKS_FILE, fixed at import.
  const child = Bun.spawn([process.execPath, "-e", `
    import assert from "node:assert/strict";
    import { findSeatRound } from ${JSON.stringify(new URL("./seatRounds.ts", import.meta.url).pathname)};
    import { localRoundViews } from ${JSON.stringify(new URL("./read.ts", import.meta.url).pathname)};
    const row = findSeatRound(${JSON.stringify(ID)});
    assert.equal(row.decision.delivery.state, "sent");
    const image = localRoundViews([row], null)[0].variants[0].frames[0].image;
    assert.equal(image.available, true);
    assert.equal(image.source, undefined);
  `], { env: process.env, stdout: "ignore", stderr: "pipe" });
  const [err, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(exit, err).toBe(0);
  const released = patchTask(loadTasks(), "task-a", { hold: null }, new Date(NOW + 202000).toISOString());
  if (!released.ok) throw new Error(released.error);
  saveTasks(released.tasks);
  expect(loadTasks().find(t => t.id === "task-a")?.hold).toBeUndefined();
  setSystemTime(NOW + 203000);
  await publish("after-release");
  expect(findSeatRound(ID)).toBeUndefined();
  expect(fs.existsSync(roundDirectory(ID))).toBe(false);
  expect((await read(ID)).status).toBe(404);
}, 30000);
