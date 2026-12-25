import { afterEach, beforeEach, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { dismissAttention, readAttentionDismissals } from "@/lib/attention/dismissals";
import type { DismissedBy } from "@/lib/attention/dismissalTypes";
import { runPrototypeAnswer } from "@/lib/externalRelay/prototypeAnswer";
import { patchTask } from "@/lib/tasks/commands";
import { operatorDecisionPending, pendingOperatorRound } from "@/lib/tasks/pendingDecision";
import { loadTasks, mutateTasks, saveTasks } from "@/lib/tasks/store";
import { decidePrototype, type PrototypeDeliveryContext } from "./decision";
import { resetPrototypeDeliveryWorkerForTests, settlePrototypeDeliveriesForTests } from "./deliveryWorker";
import { decisionsPOST, publishPOST } from "./http";
import { prototypeReviewReplica } from "./model";
import { withPrototypeReviewSummaries } from "./read";
import { isPrototypeReplica } from "./replica";
import { matchPrototypeAnswer, prototypeCopyLine } from "./telegramAnswer";
import type { PrototypeDecision, PublishPrototypeInput } from "./types";
import { prototypeWorld, type PrototypeWorld } from "./world";

/* The form a person answers before non-urgent work
   (docs/design/urgent-and-nonurgent-tasks.md §2.2), through the real store,
   publication route, decision and dismissal service. */

const ID = "task-prototype";
const NOW = "2026-12-20T10:00:00.000Z";
const SEAT: DismissedBy = { kind: "manager", conversationId: "conversation_seat", role: "orchestrator" };
const ROOT: DismissedBy = { kind: "gateway", conversationId: "conversation_root", role: null };
const OPERATOR: DismissedBy = { kind: "operator", surface: "desktop" };
const questions = [{ id: "scope", text: "Did I understand this right?", options: [{ label: "Yes", recommended: true }, { label: "No" }] }];
const world: PrototypeWorld = { ...prototypeWorld, caller: () => ({ conversationId: "conversation_seat", project: "project-a" }), stage: () => null, orchestrator: () => "conversation_seat" };
/** The person's browser: the same project, and no agent conversation behind the request. */
const operatorWorld: PrototypeWorld = { ...world, caller: () => ({ conversationId: null, project: null }) };
const delivery = { recover: async () => null, send: async (_decision: PrototypeDecision) => ({ state: "sent" as const }), retry: async () => ({ state: "sent" as const }) };

beforeEach(async () => {
  await resetPrototypeDeliveryWorkerForTests();
  saveTasks([{ id: ID, project: "project-a", status: "inbox", placement: "unplaced", text: "Calmer export screen",
    assignments: [{ path: "/fixture/worker.jsonl", conversationId: "conversation_worker", panePid: null, state: "linked", error: null, at: NOW }],
    createdAt: NOW, updatedAt: NOW } as never]);
});
afterEach(resetPrototypeDeliveryWorkerForTests);

function request(url: string, body: unknown) {
  return new NextRequest(`http://localhost${url}`, { method: "POST", body: JSON.stringify(body),
    headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin" } });
}
const publish = (clientRequestId: string, input: Partial<PublishPrototypeInput> = {}) =>
  publishPOST(request("/api/prototype-reviews", { clientRequestId, taskId: ID, title: "Before work", questions, operatorOnly: true, ...input }), world);
const task = () => loadTasks().find(row => row.id === ID)!;
const patch = (input: Record<string, unknown>) => mutateTasks(tasks => {
  const outcome = patchTask(tasks, ID, input, NOW, { actor: "agent", conversationId: "conversation_seat" });
  return { tasks: outcome.ok ? outcome.tasks : undefined, result: outcome };
});
/** The seat's opening move: ask, then hold the task on the form. */
async function ask(key: string, input?: Partial<PublishPrototypeInput>): Promise<string> {
  const response = await publish(key, input);
  const body = await response.json();
  if (response.status !== 200) throw new Error(body.error);
  expect(patch({ hold: { kind: "operator", ref: body.reviewId, note: "answer the question" } }).ok).toBe(true);
  return body.reviewId;
}
const answer = (reviewId: string) => decisionsPOST(request("/api/projects/decisions",
  { project: "project-a", reviewId, chosen: [], comment: "", answers: [{ questionId: "scope", options: [0] }] }), operatorWorld, delivery);

test("a seat asks one question; the form waits, reads as the operator's, and crosses to a linked machine without its local marks", async () => {
  const response = await publish("one-question");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ taskId: ID, questions: 1, operatorOnly: true });
  expect(operatorDecisionPending(task())).toBe(true);
  expect(withPrototypeReviewSummaries([task()])[0]!.prototypeReview).toMatchObject({ operatorOnly: true });
  const replica = JSON.parse(JSON.stringify(prototypeReviewReplica(task())));
  expect(isPrototypeReplica(replica, ID, "project-a")).toBe(true);
  expect(replica.rounds[0]).not.toHaveProperty("operatorOnly");
  /* The same request replays the round it made. */
  expect((await (await publish("one-question")).json()).reviewId).toBe(task().prototypeReviews![0]!.id);
  expect((await answer(task().prototypeReviews![0]!.id)).status).toBe(200);
  const decided = JSON.parse(JSON.stringify(prototypeReviewReplica(task())));
  expect(isPrototypeReplica(decided, ID, "project-a")).toBe(true);
  expect(decided.rounds[0]).not.toHaveProperty("release");
});

test("the mark needs a task and a question", async () => {
  const taskless = await publish("taskless", { taskId: undefined });
  expect(taskless.status).toBe(400);
  const pictures = await publish("no-questions", { questions: undefined, variants: [{ number: 1, name: "Compact", description: "Tight.", frames: [] }] });
  expect(pictures.status).toBe(400);
  expect(task().prototypeReviews).toBeUndefined();
});

test("autonomy, Legatus and a connector cannot answer it", async () => {
  const reviewId = await ask("refused-answers");
  const input = { reviewId, chosen: [], comment: "", answers: [{ questionId: "scope", options: [0] }] };
  const authorize = () => {};
  const callers: PrototypeDeliveryContext[] = [
    { kind: "autonomous-seat", conversationId: "conversation_seat", project: "project-a", authorize },
    { kind: "legatus", conversationId: "conversation_legatus", authorize },
    { kind: "legatus", conversationId: "conversation_legatus", via: "deadline", authorize },
    { kind: "oauth-member", memberId: "m_owner", authorize },
  ];
  const before = JSON.stringify(task());
  for (const caller of callers) {
    let thrown: unknown;
    try { decidePrototype(caller, ID, input, world); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ status: 403, code: "OPERATOR_ONLY_FORM" });
  }
  expect(JSON.stringify(task())).toBe(before);
});

test("only another form for the person may take its place, and the wait moves to it", async () => {
  const first = await ask("replace-first");
  const refused = await publish("replace-plain", { operatorOnly: undefined });
  expect(refused.status).toBe(409);
  expect((await refused.json()).code).toBe("OPERATOR_DECISION_PENDING");
  expect(task().prototypeReviews).toHaveLength(1);
  expect(pendingOperatorRound(task())?.id).toBe(first);
  const second = (await (await publish("replace-operator")).json()).reviewId;
  expect(second).not.toBe(first);
  expect(pendingOperatorRound(task())?.id).toBe(second);
});

test("no agent withdraws it, alone or with the rest of its task, and a refusal writes no record at all", async () => {
  const reviewId = await ask("withdraw-refused");
  await dismissAttention({ kind: "conversation", path: "/fixture/other.jsonl" } as never, SEAT);
  const before = JSON.stringify(readAttentionDismissals());
  for (const by of [SEAT, ROOT]) for (const target of [{ kind: "prototype" as const, taskId: ID, reviewId }, { kind: "task" as const, taskId: ID }]) {
    await expect(dismissAttention(target, by)).rejects.toMatchObject({ code: "OPERATOR_DECISION_PENDING", status: 409 });
  }
  expect(JSON.stringify(readAttentionDismissals())).toBe(before);
  expect(pendingOperatorRound(task())?.id).toBe(reviewId);
});

test("the person's answer ends the wait and the seat may start", async () => {
  const reviewId = await ask("answered");
  expect(patch({ status: "assigned" })).toMatchObject({ ok: false, code: "OPERATOR_DECISION_PENDING" });
  expect((await answer(reviewId)).status).toBe(200);
  await settlePrototypeDeliveriesForTests();
  const round = task().prototypeReviews![0]!;
  expect(round.release).toEqual({ at: round.decision!.at, cause: "decision" });
  expect(patch({ status: "assigned" })).toMatchObject({ ok: true, task: { status: "assigned" } });
  expect(patch({ status: "done" })).toMatchObject({ ok: true });
});

test("a Telegram reply from the owner answers it too", async () => {
  await ask("telegram");
  const match = matchPrototypeAnswer(`${prototypeCopyLine(task().prototypeReviews![0]!)}, але 1: Спочатку покажіть.`)!;
  const result = await runPrototypeAnswer(match, "owner-message", () => {}, { world, delivery }).done;
  expect(result.status).toBe("done");
  expect(task().prototypeReviews![0]).toMatchObject({ release: { cause: "decision" } });
  expect(operatorDecisionPending(task())).toBe(false);
});

test("the operator's withdrawal ends the wait first and hides the form second; restoring it does not re-arm it", async () => {
  const reviewId = await ask("withdrawn");
  await dismissAttention({ kind: "prototype", taskId: ID, reviewId }, OPERATOR);
  expect(task().prototypeReviews![0]).toMatchObject({ release: { cause: "operator-withdrawal" } });
  const hidden = withPrototypeReviewSummaries([task()])[0]!.prototypeReview!;
  expect(hidden.waitingDismissal ?? hidden.waitingReviewId).not.toBe(reviewId);
  expect(patch({ hold: null, status: "assigned" }).ok).toBe(true);
  await dismissAttention({ kind: "prototype", taskId: ID, reviewId }, OPERATOR, { undo: true });
  expect(operatorDecisionPending(task())).toBe(false);
  expect(withPrototypeReviewSummaries([task()])[0]!.prototypeReview!.waitingReviewId).toBe(reviewId);
});

test("a stop between the two writes leaves a released form the operator still sees", async () => {
  const reviewId = await ask("interrupted");
  const { loadTasksByIds, mutateTaskPrototypeRound } = await import("@/lib/tasks/store");
  const { releaseRound } = await import("@/lib/tasks/pendingDecision");
  const ports = { now: () => new Date(NOW), task: (id: string) => loadTasksByIds(new Set([id]))[0] ?? null, resolveConversation: () => null,
    pipelines: () => [], pipeline: () => null, setPipelineDismissal: async () => ({ error: "none" }), resolveReports: () => ({ resolved: [], alreadyClear: [], unknown: [] }),
    releaseRound: (taskId: string, review: string, at: string) => {
      mutateTaskPrototypeRound(taskId, review, round => { if (round) releaseRound(round, "operator-withdrawal", at); });
      throw new Error("stopped");
    } } as never;
  await expect(dismissAttention({ kind: "prototype", taskId: ID, reviewId }, OPERATOR, { ports })).rejects.toThrow("stopped");
  expect(operatorDecisionPending(task())).toBe(false);
  expect(withPrototypeReviewSummaries([task()])[0]!.prototypeReview).toMatchObject({ waitingReviewId: reviewId });
  expect(withPrototypeReviewSummaries([task()])[0]!.prototypeReview!.waitingDismissal).toBeUndefined();
});

test("after the operator's High the seat may withdraw the form, and its next one waits again", async () => {
  const reviewId = await ask("urgent");
  mutateTasks(tasks => {
    const outcome = patchTask(tasks, ID, { priority: "high" }, NOW, { actor: "operator", decisionAuthority: "operator" });
    return { tasks: outcome.ok ? outcome.tasks : undefined, result: null };
  });
  expect(task().hold).toBeUndefined();
  await dismissAttention({ kind: "prototype", taskId: ID, reviewId }, SEAT);
  expect(operatorDecisionPending(task())).toBe(false);
  const next = await ask("urgent-again");
  expect(pendingOperatorRound(task())?.id).toBe(next);
  expect(withPrototypeReviewSummaries([task()])[0]!.prototypeReview).toMatchObject({ waitingReviewId: next, operatorOnly: true });
});

test("a form without the mark is answered by autonomy and withdrawn by the seat as before", async () => {
  const own = await ask("ordinary-answer", { operatorOnly: undefined });
  expect(decidePrototype({ kind: "autonomous-seat", conversationId: "conversation_seat", project: "project-a", authorize: () => {} }, ID,
    { reviewId: own, chosen: [], comment: "", answers: [{ questionId: "scope", options: [0] }] }, world)).toBe(true);
  expect(task().prototypeReviews![0]!.release).toBeUndefined();
  const other = await ask("ordinary-withdraw", { operatorOnly: undefined });
  const outcome = await dismissAttention({ kind: "prototype", taskId: ID, reviewId: other }, SEAT);
  expect(outcome.dismissed).toEqual([{ kind: "prototype", taskId: ID, reviewId: other }]);
});

test("the wait holds in a new process that knows only the state directory", async () => {
  await ask("restart");
  const script = `import { loadTasks } from ${JSON.stringify(`${import.meta.dir}/../tasks/store.ts`)};
    import { patchTask } from ${JSON.stringify(`${import.meta.dir}/../tasks/commands.ts`)};
    import { pendingDecisionExecutionError } from ${JSON.stringify(`${import.meta.dir}/../tasks/pendingDecisionExecution.ts`)};
    const closed = patchTask(loadTasks(), ${JSON.stringify(ID)}, { status: "done" }, undefined, { actor: "agent", conversationId: "conversation_next_seat" });
    console.log("RESULT " + JSON.stringify({ code: closed.code, work: pendingDecisionExecutionError([${JSON.stringify(ID)}], true) !== null }));`;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: process.cwd(), env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (!out.includes("RESULT ")) throw new Error(err);
  expect(JSON.parse(out.split("RESULT ")[1]!)).toEqual({ code: "OPERATOR_DECISION_PENDING", work: true });
});
