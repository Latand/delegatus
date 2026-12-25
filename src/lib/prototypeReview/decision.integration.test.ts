import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { startComposerPayloadRuntime, type ComposerPayloadRuntime } from "@/lib/runtime/fixtures/composerPayloadRuntime";
import { resetLegacyDocumentStoresForTests } from "@/lib/state/legacyDocumentStore";
import { saveTasks, loadTasks, TASKS_FILE } from "@/lib/tasks/store";
import { conversationHostDependencies, setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { publishPOST as gatedPublishPOST, reviewGET, reviewPOST } from "./http";
import { decidePrototype, prototypeDecisionText, prototypeDelivery, prototypeDeliveryResponse, type PrototypeDelivery, type PrototypeDeliveryPorts } from "./decision";
import { matchPrototypeAnswer, prototypeCopyLine, parsePrototypeAnswer, prototypeReference } from "./telegramAnswer";
import { ownerTelegramReply } from "./telegram.fixture";
import { runPrototypeAnswer } from "@/lib/externalRelay/prototypeAnswer";
import type { ExternalRelayAnswer } from "@/lib/externalRelay/protocol";
import { prototypeReviewReplica } from "./model";
import { isPrototypeReplica } from "./replica";
import { deliverPrototypeDecision, resetPrototypeDeliveryWorkerForTests, settlePrototypeDeliveriesForTests, sweepPrototypeDeliveries } from "./deliveryWorker";
import { prototypeWorld, type PrototypeWorld } from "./world";
import { stateDir } from "@/lib/configDir";
import { questions } from "./questionnaire.fixture";
import type { PrototypeReviewRead } from "./types";
import { conversationHostPOST, sendRecordedLegatusDecision } from "@/app/api/conversation-host/handlers";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { updateOperatorSettings } from "@/lib/operator/settings";
import { publishPrototype } from "./store";
import { findSeatRound, loadSeatRounds } from "./seatRounds";
import { readSeatRounds } from "./read";
import { readLegatusDecisions } from "./legatusDecisions";

let runtime: ComposerPayloadRuntime;
let world: PrototypeWorld;
let delivery: PrototypeDelivery;
let reviewId: string;
let scans = 0;
import { criticLane } from "./criticGate.fixture";
const publishPOST: typeof gatedPublishPOST = (request, world) => gatedPublishPOST(request, {
  ...world,
  caller: () => ({ conversationId: "conversation_publisher", project: "project-a" }),
  stage: () => ({ taskIds: ["task-prototype"], project: "project-a", source: { conversationId: "conversation_publisher", pipelineId: "prototype-lane", stageId: "publish" } }),
  pipeline: () => criticLane(), orchestrator: () => null,
});

const root = path.join(process.env.TMPDIR!,"runtime");
const previousSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
const comment = "  Combine the navigation of 1 and spacing of 2.\nKeep these words exactly.  ";
function request(body?: unknown) {
  return new NextRequest("http://localhost/api/tasks/task-prototype/prototypes",{ headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin" },
    ...(body === undefined ? {} : { method: "POST",body: JSON.stringify(body) }) });
}
async function read() { return await (await reviewGET(request(),"task-prototype",world)).json() as PrototypeReviewRead; }
/** The Viewer's boot sweep, or the clock's next pass: every owed decision is attempted now. */
const sweep = () => sweepPrototypeDeliveries(ports(), { force: true });
const ports = (): PrototypeDeliveryPorts => ({ delivery, world, now: Date.now });
async function until(check: () => boolean) { for (let n=0;n<500;n++) { if (check()) return; await Bun.sleep(10); } throw new Error("runtime delivery did not settle"); }
beforeAll(async () => {
  runtime = await startComposerPayloadRuntime(root);
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root,"rt.sock");
  world = { ...prototypeWorld, orchestrator: () => runtime.conversationId };
  // The existing fixture owns the fake engine's recovery. Every store, HTTP
  // handler, reservation, journal and retry leaf remains the production code.
  delivery = { ...prototypeDelivery,retry: async decision => prototypeDeliveryResponse(await runtime.handle(new Request(`http://localhost/api/runtime/operations/${decision.delivery.operationId}`,{ method: "POST" }))) };
  setConversationHostDependenciesForTests({ completedFileScan: async () => { scans++; return {
    snapshot: { files: [],projectCatalog: [],complete: true },generation: 1,targetGeneration: 1,cacheStatus: "hit",requestCount: 1,cloneDurationMs: 0,
  }; } });
  saveTasks([{ id: "task-prototype",project: "project-a",text: "Navigation layout",status: "inbox",placement: "unplaced",assignments: [],createdAt: new Date().toISOString(),updatedAt: new Date().toISOString() }]);
  const dir = path.join(process.env.HOME!,"prototype-input"); fs.mkdirSync(dir,{ recursive: true });
  fs.writeFileSync(path.join(dir,"variant-1-390-en.png"),Buffer.from([137,80,78,71,13,10,26,10]));
  fs.writeFileSync(path.join(dir,"variant-2-390-en.png"),Buffer.from([137,80,78,71,13,10,26,10]));
  const response = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews",{ method: "POST",headers: { host: "localhost" },body: JSON.stringify({ taskId: "task-prototype",clientRequestId: "integration",title: "Navigation",dir,
    variants: [{ number: 1,name: "Compact",description: "A compact navigation." },{ number: 2,name: "Roomy",description: "Wider spacing." }] }) }),world);
  expect(response.status).toBe(200); reviewId = (await response.json()).reviewId;
});
afterAll(async () => {
  await resetPrototypeDeliveryWorkerForTests();
  setConversationHostDependenciesForTests(null);
  if (previousSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = previousSocket;
  await runtime?.close();
});
test("a decision saved while the seat is unreachable answers at once, keeps its record, and lands once the seat is back: one operator message", async () => {
  const result = await reviewPOST(request({ reviewId,chosen: [1,2],comment }),"task-prototype",world,delivery);
  expect(result.status).toBe(200);
  expect((await result.json() as PrototypeReviewRead).rounds[0]!.decision).toMatchObject({ chosen: [1,2],comment,delivery: { state: "pending",phase: "saved" } });
  expect(runtime.delivered).toHaveLength(0);
  // The background delivery hands it over; the seat's host is down, so the queue fails it.
  await settlePrototypeDeliveriesForTests();
  const operationId = loadTasks()[0]!.prototypeReviews![0]!.decision!.delivery.operationId!;
  expect(operationId).toBeString();
  await until(() => runtime.journal.operationResult(operationId)?.receipt.status === "failed");
  const waiting = (await read()).rounds[0]!.decision!;
  expect(waiting.comment).toBe(comment); expect(waiting.delivery.phase).toBe("delivering"); expect(runtime.delivered).toHaveLength(0);
  await runtime.hostUp();
  await sweep();
  await until(() => runtime.delivered.length === 1);
  await sweep();
  resetLegacyDocumentStoresForTests();
  expect((await read()).rounds[0]!.decision!.delivery).toMatchObject({ state: "sent",phase: "delivered" });
  const repeats = await Promise.all([...Array.from({ length: 3 },() => reviewPOST(request({ reviewId,chosen: [2,1],comment }),"task-prototype",{ ...world,orchestrator: () => "conversation_new_seat" },delivery)),
    ...Array.from({ length: 3 },() => reviewPOST(request({ reviewId,retry: true }),"task-prototype",{ ...world,orchestrator: () => "conversation_new_seat" },delivery))]);
  expect(repeats.every(response => response.status === 200)).toBe(true);
  await settlePrototypeDeliveriesForTests(); await sweep();
  expect(runtime.delivered).toHaveLength(1);
  expect(runtime.delivered[0]!.text).toContain("1 — Compact, 2 — Roomy"); expect(runtime.delivered[0]!.text).toContain(`Comment:\n${comment}\n\n`);
  const decision = loadTasks()[0]!.prototypeReviews![0]!.decision!;
  expect(decision.delivery.conversationId).toBe(runtime.conversationId);
  expect(decision.revision).toBe(1);
  expect(Object.values(runtime.registry.readOnlySnapshot().heldDeliveries).some(owner => owner.command.origin?.kind === "operator")).toBe(true);
  expect(scans).toBeGreaterThan(0);
});
test("a lost acknowledgement is recovered from the original receipt after reload, with no second send", async () => {
  // A fresh round uses the same production send path, then loses its response.
  const previous = loadTasks()[0]!.prototypeReviews![0]!;
  const input = { taskId: "task-prototype",clientRequestId: "lost-ack",title: "Navigation again",dir: path.join(process.env.HOME!,"prototype-input"),
    variants: previous.variants.map(v => ({ number: v.number,name: v.name,description: v.description })) };
  const published = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews",{ method: "POST",headers: { host: "localhost" },body: JSON.stringify(input) }),world);
  const id = (await published.json()).reviewId;
  let sends = 0;
  const losingAck = { ...delivery,send: async (...args: Parameters<typeof prototypeDelivery.send>) => { sends++; await prototypeDelivery.send(...args); throw new Error("acknowledgement lost"); } };
  expect((await reviewPOST(request({ reviewId: id,chosen: [1],comment }),"task-prototype",world,losingAck)).status).toBe(200);
  await until(() => runtime.delivered.length === 2);
  await settlePrototypeDeliveriesForTests();
  expect(loadTasks()[0]!.prototypeReviews![1]!.decision!.delivery.state).toBe("uncertain");
  resetLegacyDocumentStoresForTests();
  await resetPrototypeDeliveryWorkerForTests();
  await sweepPrototypeDeliveries({ delivery: losingAck,world,now: Date.now },{ force: true });
  expect((await reviewPOST(request({ reviewId: id,retry: true }),"task-prototype",world,losingAck)).status).toBe(200);
  await settlePrototypeDeliveriesForTests();
  expect(sends).toBe(1); expect(runtime.delivered).toHaveLength(2);
  expect((await read()).rounds[1]!.decision!.delivery.state).toBe("sent");
});
test("a Viewer stopped while its background delivery handed the message over: the decision stands, reads send nothing, and the next boot delivers it once", async () => {
  const previous = loadTasks()[0]!.prototypeReviews![0]!;
  const input = { taskId: "task-prototype",clientRequestId: "stopped",title: "Navigation, third",dir: path.join(process.env.HOME!,"prototype-input"),
    variants: previous.variants.map(v => ({ number: v.number,name: v.name,description: v.description })) };
  const published = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews",{ method: "POST",headers: { host: "localhost" },body: JSON.stringify(input) }),world);
  const id = (await published.json()).reviewId as string;
  const before = runtime.delivered.length;
  const child = Bun.spawn({ cmd: [process.execPath,path.join(import.meta.dir,"decisionStopChild.ts")],cwd: process.cwd(),stdout: "ignore",stderr: "inherit",
    env: { ...process.env,PROTOTYPE_STOP_TASKS_STATE: path.dirname(TASKS_FILE),PROTOTYPE_STOP_STATE: stateDir(),PROTOTYPE_STOP_TASK: "task-prototype",PROTOTYPE_STOP_REVIEW: id,PROTOTYPE_STOP_SEAT: runtime.conversationId,PROTOTYPE_STOP_COMMENT: comment } });
  expect(await child.exited).toBe(0);
  resetLegacyDocumentStoresForTests();
  const stored = () => loadTasks()[0]!.prototypeReviews!.find(round => round.id === id)!.decision!;
  expect(stored()).toMatchObject({ chosen: [1,2],comment,delivery: { state: "pending" } });
  expect(stored().delivery.dispatchedAt).toBeString();
  expect(stored().delivery.operationId).toBeUndefined();
  // Reloads read the truth and send nothing.
  for (let n = 0; n < 3; n += 1) {
    const shown = (await read()).rounds.find(round => round.id === id)!.decision!;
    expect(shown.comment).toBe(comment); expect(shown.delivery).toEqual({ state: "pending",retryable: true,phase: "delivering" });
  }
  expect(runtime.delivered).toHaveLength(before);
  // The next Viewer's boot sweep: the admission ledger proves nothing went, so it goes now, once.
  await resetPrototypeDeliveryWorkerForTests();
  await sweep();
  await until(() => runtime.delivered.length === before + 1);
  for (let n = 0; n < 3; n += 1) await sweep();
  resetLegacyDocumentStoresForTests();
  for (let n = 0; n < 2; n += 1) expect((await read()).rounds.find(round => round.id === id)!.decision!.delivery.state).toBe("sent");
  expect(runtime.delivered).toHaveLength(before + 1);
  expect(runtime.delivered.at(-1)!.text).toBe(stored().delivery.text);
  expect(runtime.delivered.at(-1)!.text).toContain(`Chosen: 1 — Compact, 2 — Roomy\n\nComment:\n${comment}\n\n`);
});


test("questionnaire answers use the production runtime delivery and persist across reload", async () => {
  const published = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({ clientRequestId: "runtime-questions", taskId: "task-prototype", title: "Before work", questions }) }), world);
  expect(published.status).toBe(200);
  const id = (await published.json()).reviewId;
  const before = runtime.delivered.length;
  const answer = { reviewId: id, chosen: [], answers: questions.map(q => ({ questionId: q.id, options: [0] })), comment };
  expect((await reviewPOST(request(answer), "task-prototype", world, delivery)).status).toBe(200);
  await until(() => runtime.delivered.length === before + 1);
  await settlePrototypeDeliveriesForTests();
  resetLegacyDocumentStoresForTests();
  const readBack = (await read()).rounds.find(r => r.id === id)!;
  expect(readBack.decision?.answers).toEqual(answer.answers);
  expect(runtime.delivered.at(-1)!.text).toContain("Existing review (recommended)");
  expect(runtime.delivered.at(-1)!.text).toContain(`Comment:\n${comment}\n\n`);
  expect((await reviewPOST(request(answer), "task-prototype", world, delivery)).status).toBe(200);
  await settlePrototypeDeliveriesForTests();
  expect(runtime.delivered).toHaveLength(before + 1);
});

test("in-process owner decisions use the web text and client key through the production runtime", async () => {
  const published = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({
    clientRequestId: "relay-questions", taskId: "task-prototype", title: "Owner review", questions }) }), world);
  expect(published.status).toBe(200);
  const id = (await published.json()).reviewId;
  const task = loadTasks()[0]!;
  const round = task.prototypeReviews!.find(r => r.id === id)!;
  const match = parsePrototypeAnswer(round, `${prototypeCopyLine(round)}\nKeep this layout.`);
  if (!match.input) throw new Error("fixture answer did not parse");
  const before = runtime.delivered.length;
  let authorizations = 0;
  const context = { kind: "operator-in-process" as const, authorize: () => { authorizations++; } };
  if (decidePrototype(context, task.id, match.input, world)) deliverPrototypeDecision(task.id, id, ports());
  await settlePrototypeDeliveriesForTests();
  await until(() => runtime.delivered.length === before + 1);
  const decision = loadTasks()[0]!.prototypeReviews!.find(r => r.id === id)!.decision!;
  await until(() => runtime.journal.operationResult(decision.delivery.operationId!)?.receipt.status === "delivered");
  expect(decision.delivery.clientMessageId).toBe(`prototype-decision:${id}`);
  expect(decision.delivery.text).toBe(prototypeDecisionText(task, round, decision));
  expect(runtime.delivered.at(-1)!.text).toBe(decision.delivery.text);
  expect(authorizations).toBeGreaterThan(1);
  const operation = runtime.journal.operationResult(decision.delivery.operationId!)!;
  expect(operation.receipt.status).toBe("delivered");
  if (decidePrototype(context, task.id, match.input, world)) deliverPrototypeDecision(task.id, id, ports());
  await settlePrototypeDeliveriesForTests();
  expect(runtime.delivered).toHaveLength(before + 1);
});

test("the real ingress delivers and recovers a recorded Legatus author, and a matched owner reply supersedes it", async () => {
  const project = "project-a";
  const author = { kind: "legatus" as const, conversationId: "conversation_legatus_decision_fixture" };
  const operator = { kind: "operator" as const };
  const designationTime = "2026-01-01T00:00:00.000Z";
  for (const [seatProject, conversationId] of [[project, runtime.conversationId], [ensureLegatusProject(), author.conversationId]] as const) {
    const intent = { project: seatProject, conversationId, clientRequestId: `designate-${seatProject}`, now: designationTime };
    beginOrchestratorSeatIntent({ ...intent, mandate: "Answer forms", mode: "existing" });
    expect(completeOrchestratorSeatIntent({ ...intent, path: null }).kind).toBe("activated");
  }
  expect(updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } }, designationTime)).toBeTruthy();
  await runtime.hostUp();
  try {
    const form = (clientRequestId: string) => publishPrototype({ clientRequestId, title: clientRequestId, questions }, null,
      { conversationId: runtime.conversationId }, project);
    const round = await form("Legatus delivery fixture");
    const ownerRound = await form("Identical owner choice");
    const parent = prototypeReference(round);
    const reply = "рекомендовані";
    const match = matchPrototypeAnswer(reply, [], undefined, loadSeatRounds(project), parent);
    if (!match?.input) throw new Error("owner reply did not match the waiting form");
    const takeRecommendations = { chosen: [], comment: "", skip: true as const };
    expect((await sendRecordedLegatusDecision(round, `prototype-decision:${round.id}`)).status).toBe(409);
    expect(decidePrototype({ kind: "operator-in-process", authorize() {} }, null, { reviewId: ownerRound.id, ...takeRecommendations }, world)).toBe(true);
    const ownerCount = runtime.delivered.length + 1;
    await deliverPrototypeDecision(null, ownerRound.id, ports());
    await until(() => runtime.delivered.length === ownerCount);
    const before = runtime.delivered.length;
    expect(decidePrototype({ ...author, authorize() {} }, null, { reviewId: round.id, ...takeRecommendations }, world)).toBe(true);
    const reading = readSeatRounds(project).rounds;
    const legatusRead = reading.find(item => item.id === round.id)!.decision!;
    const ownerRead = reading.find(item => item.id === ownerRound.id)!.decision!;
    expect(legatusRead.answers).toEqual(ownerRead.answers);
    expect(legatusRead.skipped).toBe(true);
    expect(ownerRead.skipped).toBe(true);
    expect(legatusRead.decidedBy).toEqual({ kind: "legatus" });
    expect(ownerRead.decidedBy).toEqual(operator);

    const forged = new NextRequest("http://localhost/api/conversation-host", { method: "POST", headers: { host: "localhost" },
      body: JSON.stringify({ conversationId: runtime.conversationId, clientMessageId: "forged-fixture", text: "Forged decision" }) });
    expect((await conversationHostPOST(forged, { actor: { ...author, kind: "agent" } })).status).toBe(401);
    let acknowledgedOperationId: string | undefined;
    const losingAck: PrototypeDelivery = { ...prototypeDelivery, async send(...args) {
      acknowledgedOperationId = (await prototypeDelivery.send(...args)).operationId;
      throw new Error("fixture lost the ingress reply");
    } };
    await deliverPrototypeDecision(null, round.id, { ...ports(), delivery: losingAck });
    await until(() => runtime.delivered.length === before + 1);
    const saved = () => findSeatRound(round.id)!.decision!;
    const original = saved();
    expect(original.delivery).toMatchObject({ state: "uncertain", clientMessageId: `prototype-decision:${round.id}` });
    expect(original.delivery.operationId).toBeUndefined();
    expect(acknowledgedOperationId).toBeString();
    await until(() => runtime.journal.operationResult(acknowledgedOperationId!)?.receipt.status === "delivered");
    await resetPrototypeDeliveryWorkerForTests();
    resetLegacyDocumentStoresForTests();
    await deliverPrototypeDecision(null, round.id, { ...ports(), delivery: prototypeDelivery });
    const operationId = saved().delivery.operationId!;
    expect(operationId).toBe(acknowledgedOperationId!);
    expect(saved().delivery.state).toBe("sent");
    expect(runtime.journal.operationResult(operationId)?.receipt.status).toBe("delivered");
    const admitted = runtime.registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId];
    expect(admitted).toMatchObject({ clientMessageId: original.delivery.clientMessageId,
      command: { origin: { kind: "agent", role: "legatus", conversationId: author.conversationId } } });
    expect(runtime.delivered).toHaveLength(before + 1);
    expect(runtime.delivered.at(-1)!.text).toBe(original.delivery.text);
    expect(original.delivery.text).toContain("Legatus decision");

    expect(matchPrototypeAnswer(reply, [], undefined, loadSeatRounds(project), parent)).toHaveProperty("input");
    const outcome = await runPrototypeAnswer(match, "matched-owner-reply", () => {}, { world, delivery, telegramUserId: "telegram-owner-fixture" }).done;
    expect((outcome.answer as ExternalRelayAnswer).text).toContain("✅ Записав рішення");
    await settlePrototypeDeliveriesForTests();
    await until(() => runtime.delivered.length === before + 2);
    expect(saved()).toMatchObject({ decidedBy: operator, revision: 2, originalReply: reply,
      delivery: { clientMessageId: `prototype-decision:${round.id}:2`, text: expect.stringContaining("Operator decision (amended)") } });
    expect(readLegatusDecisions(20).decisions.filter(row => row.reviewId === round.id)).toMatchObject([{ decidedBy: author }]);
    expect(matchPrototypeAnswer(reply, [], undefined, loadSeatRounds(project), parent)).toBeNull();
    expect((await sendRecordedLegatusDecision(round, original.delivery.clientMessageId)).status).toBe(409);

    const racing = await form("Owner reply before admission");
    const racingKey = `prototype-decision:${racing.id}`;
    const racingInput = { reviewId: racing.id, ...takeRecommendations };
    expect(decidePrototype({ ...author, authorize() {} }, null, racingInput, world)).toBe(true);
    const deps = conversationHostDependencies();
    let refused = false;
    setConversationHostDependenciesForTests({ ...deps, enqueueStructuredMessage: async message => {
      if (message.clientMessageId !== racingKey) return deps.enqueueStructuredMessage(message);
      decidePrototype({ kind: "operator-in-process", authorize() {} }, null, racingInput, world);
      const response = await deps.enqueueStructuredMessage(message);
      refused = response?.ok === false && response.admission === "refused";
      return response;
    } });
    try { await deliverPrototypeDecision(null, racing.id, { ...ports(), delivery: prototypeDelivery }); }
    finally { setConversationHostDependenciesForTests(deps); }
    expect(refused).toBe(true);
    expect(runtime.registry.deliveryAdmissionForKey(runtime.conversationId, racingKey).outcome).toBe("not-executed");
    expect(findSeatRound(racing.id)!.decision).toMatchObject({ decidedBy: operator, revision: 2 });
    // Settle the replacement operator answer before the next test
    // takes its baseline delivery count.
    await deliverPrototypeDecision(null, racing.id, ports());
    await until(() => runtime.delivered.length === before + 3);
  } finally {
    updateOperatorSettings({ legatus: { enabled: false, changedBy: operator } }, designationTime);
  }
});

test("the exact owner reservation is saved, acknowledged and delivered to the asking seat", async () => {
  const published = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({
    clientRequestId: "owner-reservation", taskId: "task-prototype", title: "Власний гайд: де живе, які відео першими", questions }) }), world);
  expect(published.status).toBe(200);
  const publishedId = (await published.json()).reviewId;
  const tasks = loadTasks();
  const round = tasks[0]!.prototypeReviews!.find(r => r.id === publishedId)!;
  round.id = "pr_20fbd832000000000000000000000000";
  saveTasks(tasks);
  const ownerReply = ownerTelegramReply.replace("#proto-20fbd832", prototypeReference(round));
  const before = runtime.delivered.length;
  const result = await runPrototypeAnswer(parsePrototypeAnswer(round, ownerReply), "owner-message", () => {}, { world, delivery }).done;
  expect(result.status).toBe("done");
  expect((result.answer as ExternalRelayAnswer).text).toContain("рекомендовані з застереженням");
  const reservation = ", але по тому що показувати в кадрі- є питання. нам ж треба реальний інтерфейс телеги";
  expect((result.answer as ExternalRelayAnswer).text).toContain(reservation);
  await settlePrototypeDeliveriesForTests();
  await until(() => runtime.delivered.length === before + 1);
  resetLegacyDocumentStoresForTests();
  const task = loadTasks()[0]!;
  const decision = task.prototypeReviews!.find(r => r.id === round.id)!.decision!;
  expect(decision.originalReply).toBe(ownerReply);
  expect(decision.comment).toBe(reservation);
  expect(decision.recommendedWithReservation).toBe(true);
  expect(decision.skipped).toBeUndefined();
  expect(decision.answers).toEqual(questions.map(q => ({ questionId: q.id, options: [0] })));
  expect(decision.delivery.conversationId).toBe(runtime.conversationId);
  expect(runtime.delivered.at(-1)!.text).toContain("recommended with reservation; resolve the owner's open point below.");
  expect(runtime.delivered.at(-1)!.text).toContain(reservation);
  const replica = prototypeReviewReplica(task)!;
  expect(isPrototypeReplica(replica, task.id, task.project)).toBe(true);
  expect(replica.rounds.at(-1)!.decision!.originalReply).toBe(ownerReply);
  expect((await read()).rounds.find(r => r.id === round.id)!.decision!.recommendedWithReservation).toBe(true);
});

test("an invalid multi-option answer for a single-choice question asks for clarification without saving", async () => {
  const published = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({
    clientRequestId: "single-choice-clarification", taskId: "task-prototype", title: "Single-choice clarification", questions }) }), world);
  expect(published.status).toBe(200);
  const id = (await published.json()).reviewId as string;
  const round = loadTasks()[0]!.prototypeReviews!.find(r => r.id === id)!;
  const reply = `${prototypeReference(round)} · Відповіді 1: ab, 2a, 3b`;
  const parsed = parsePrototypeAnswer(round, reply);
  expect(parsed).toHaveProperty("error");
  const before = runtime.delivered.length;
  const result = await runPrototypeAnswer(parsed, "owner-message", () => {}, { world, delivery }).done;
  expect((result.answer as ExternalRelayAnswer).text).toContain("Не записав:");
  resetLegacyDocumentStoresForTests();
  expect(loadTasks()[0]!.prototypeReviews!.find(r => r.id === id)!.decision).toBeUndefined();
  expect(runtime.delivered).toHaveLength(before);
});

test.each(["custom", "numbered-prose", "numeric-seconds", "numeric-ab-tests", "numeric-mm-padding", "numbered-reservation", "numbered-custom", "continuation-control", "other-before-recommendation", "other-line-before-recommendation", "long", "long-unicode"])("owner %s replies survive decision normalization, reload and production delivery", async kind => {
  const published = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({
    clientRequestId: `owner-${kind}`, taskId: "task-prototype", title: "Owner words", questions }) }), world);
  expect(published.status).toBe(200);
  const id = (await published.json()).reviewId;
  const round = loadTasks()[0]!.prototypeReviews!.find(r => r.id === id)!;
  const copy = prototypeCopyLine(round);
  const prose = "Show 2  GIF previews.\nKeep  the captions.";
  const words = kind === "custom" ? copy.replace("Відповіді рекомендовані", "1: Власне місце.\n2: Власні поверхні.\n3: Власний час.")
    : kind === "numbered-prose" ? `${prototypeReference(round)} · ${prose}`
    : kind === "numeric-seconds" ? "Hold 2 s between clips."
    : kind === "numeric-ab-tests" ? "Run 2 A/B tests on the landing page."
    : kind === "numeric-mm-padding" ? "Use 2 mm+ of padding."
    : kind === "numbered-reservation" ? `${copy}, але 2: Беремо реальний інтерфейс телеги.`
    : kind === "numbered-custom" ? `${prototypeReference(round)} · 1: Мій гайд;2: Реальна телега;3: Перший ролик`
    : kind === "continuation-control" ? `${copy}\nВаріант 2`
    : kind === "other-before-recommendation" ? `${prototypeReference(round)} · Відповіді 1a 2a 3+ · Відповіді рекомендовані`
    : kind === "other-line-before-recommendation" ? `${prototypeReference(round)} · Відповіді 1a 2a 3+\nВідповіді рекомендовані`
    : kind === "long-unicode" ? `${copy} · ${"🙂".repeat(20_000 - [...copy].length - 3)}`
    : `${copy}, ${"я".repeat(20_000 - copy.length - 2)}`;
  const match = parsePrototypeAnswer(round, words, kind.startsWith("numeric-"));
  expect(match).toHaveProperty("input");
  const before = runtime.delivered.length;
  const result = await runPrototypeAnswer(match, "owner-message", () => {}, { world, delivery }).done;
  expect((result.answer as ExternalRelayAnswer).text).toContain("✅ Записав рішення");
  expect((result.answer as ExternalRelayAnswer).text).toContain(
    kind === "custom" || kind === "numbered-custom" || kind === "numbered-prose" || kind.startsWith("numeric-") ? "власні відповіді" : "рекомендовані з застереженням");
  await settlePrototypeDeliveriesForTests();
  await until(() => runtime.delivered.length === before + 1);
  resetLegacyDocumentStoresForTests();
  const task = loadTasks()[0]!;
  const saved = task.prototypeReviews!.find(r => r.id === id)!.decision!;
  expect(saved.originalReply).toBe(words);
  expect(saved.answers).toEqual(match.input!.answers);
  expect(isPrototypeReplica(prototypeReviewReplica(task), task.id, task.project)).toBe(true);
  expect(runtime.delivered.at(-1)!.text).toBe(saved.delivery.text);
  if (kind === "numbered-prose" || kind.startsWith("numeric-")) {
    const customReply = kind === "numbered-prose" ? prose : words;
    expect((result.answer as ExternalRelayAnswer).text).toContain(customReply);
    expect(saved.comment).toBe(customReply);
    expect(saved.answers).toEqual(questions.map(q => ({ questionId: q.id, options: [], other: true })));
    expect(runtime.delivered.at(-1)!.text).toContain(customReply);
    await until(() => runtime.journal.operationResult(saved.delivery.operationId!)?.receipt.status === "delivered");
    await sweep();
    expect(runtime.delivered).toHaveLength(before + 1);
    expect((await read()).rounds.find(r => r.id === id)!.decision?.delivery.state).toBe("sent");
  }
  if (kind === "numbered-reservation") {
    expect(saved.answers![1]).toEqual({ questionId: "scope", options: [0], customText: "2: Беремо реальний інтерфейс телеги." });
    expect(runtime.delivered.at(-1)!.text).toContain("Owner's custom note:\n2: Беремо реальний інтерфейс телеги.");
  }
  if (kind === "numbered-custom") {
    expect(saved.answers!.map(answer => answer.customText)).toEqual(["1: Мій гайд", "2: Реальна телега", "3: Перший ролик"]);
    expect(runtime.delivered.at(-1)!.text).toContain("Owner's custom note:\n2: Реальна телега");
  }
  if (kind === "continuation-control") {
    expect(saved.comment).toBe("Варіант 2");
    expect(saved.skipped).toBeUndefined();
    expect(saved.recommendedWithReservation).toBe(true);
    expect((result.answer as ExternalRelayAnswer).text).toContain("Варіант 2");
    expect(runtime.delivered.at(-1)!.text).toContain("recommended with reservation; resolve the owner's open point below.");
    expect(runtime.delivered.at(-1)!.text).toContain("Варіант 2");
  }
  if (kind === "other-before-recommendation" || kind === "other-line-before-recommendation") {
    expect(saved.comment).toBe("3+");
    expect(saved.answers).toEqual([
      { questionId: "place", options: [0] },
      { questionId: "scope", options: [0] },
      { questionId: "timing", options: [0], other: true },
    ]);
    expect(saved.recommendedWithReservation).toBe(true);
    expect((result.answer as ExternalRelayAnswer).text).toContain("3+");
    expect(runtime.delivered.at(-1)!.text).toContain("recommended with reservation; resolve the owner's open point below.");
    expect(runtime.delivered.at(-1)!.text).toContain("3+");
  }
  if (kind === "long") {
    expect([...words]).toHaveLength(20_000);
    expect(isPrototypeReplica(prototypeReviewReplica(task), task.id, task.project)).toBe(true);
    expect(Buffer.byteLength(saved.delivery.text)).toBeLessThanOrEqual(32_000);
    expect(saved.delivery.text).not.toContain("\uFFFD");
  }
  if (kind === "long-unicode") {
    expect([...words]).toHaveLength(20_000);
    expect(Buffer.byteLength(saved.delivery.text)).toBeLessThanOrEqual(32_000);
    expect(saved.originalReply).toBe(words);
    expect(isPrototypeReplica(prototypeReviewReplica(task), task.id, task.project)).toBe(true);
  }
});
