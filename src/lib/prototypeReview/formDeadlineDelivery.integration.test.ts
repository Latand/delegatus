import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { setFormDeadlineBinding } from "@/lib/mcp/formDeadlineTool";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { startComposerPayloadRuntime, type ComposerPayloadRuntime } from "@/lib/runtime/fixtures/composerPayloadRuntime";
import { setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { initializeStateCollectionsAsync } from "@/lib/state/sqliteStateStore";
import { saveTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { attemptPrototypeDelivery, prototypeDelivery } from "./decision";
import { deliverPrototypeDecision, resetPrototypeDeliveryWorkerForTests, settlePrototypeDeliveriesForTests } from "./deliveryWorker";
import { fireFormDeadline } from "./formDeadlineClock";
import { ensureFormDeadlineStore } from "./formDeadlines";
import { questions } from "./questionnaire.fixture";
import { findPrototypeRound, publishPrototype } from "./store";
import { prototypeWorld } from "./world";

/* A decision Legatus takes at an answer deadline is sent in Legatus's name.
   Here it travels the production path end to end: the delivery worker, the
   conversation host's admission and a real runtime host fixture that records
   what the seat's engine accepted. One state directory for the whole file. */

const PROJECT = "legatus-delivery-project";
const LEGATUS = "conversation_legatus_delivery";
let runtime: ComposerPayloadRuntime;
const socket = process.env.LLV_RUNTIME_HOST_SOCKET;
const previousEnvironment = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };

function designate(project: string, conversationId: string, artifactPath: string | null, clientRequestId: string) {
  beginOrchestratorSeatIntent({ project, conversationId, mandate: "coordinate", mode: "existing", clientRequestId });
  completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: artifactPath });
}

beforeAll(async () => {
  const root = path.join(process.env.TMPDIR!, "legatus-deadline-delivery");
  /* The fixture moves LLV_STATE_DIR to <root>/state, but the task store fixed
     its file at import from this file's own state directory. Make both one
     directory, so a task round lives where the timer's indexed lookup reads it. */
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(process.env.LLV_STATE_DIR!, path.join(root, "state"));
  await initializeStateCollectionsAsync(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), []);
  runtime = await startComposerPayloadRuntime(root);
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "rt.sock");
  setConversationHostDependenciesForTests({ completedFileScan: async () => ({ snapshot: { files: [], projectCatalog: [], complete: true }, generation: 1, targetGeneration: 1, cacheStatus: "hit", requestCount: 1, cloneDurationMs: 0 }) });
  // A team install: a trusted agent send must not ride on the solo operator's authority.
  teamStore().insertMember({ id: "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Owner", role: "owner", status: "active", color: "sky", telegram: null, createdAt: "2026-10-16T08:00:00Z", createdBy: "claim", revokedAt: null });
  await runtime.hostUp();
  ensureFormDeadlineStore();
  designate(PROJECT, runtime.conversationId, runtime.artifactPath, "legatus-delivery-seat");
  designate(ensureLegatusProject(), LEGATUS, null, "legatus-delivery-legatus");
  fs.writeFileSync(statePath("operator-settings.json"), JSON.stringify({ schemaVersion: 1, legatus: { enabled: true, changedAt: new Date().toISOString(), changedBy: { kind: "operator" } } }));
});
afterAll(async () => {
  await resetPrototypeDeliveryWorkerForTests();
  resetTeamStoreForTests(); setConversationHostDependenciesForTests(null);
  if (socket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = socket;
  await runtime?.close();
  for (const [key, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("Legatus deadline decisions on a seat form and on a task form reach the project seat through conversation-host admission", async () => {
  const now = new Date().toISOString();
  saveTasks([{ id: "legatus-task", project: PROJECT, text: "Legatus task", status: "inbox", placement: "unplaced", assignments: [], createdAt: now, updatedAt: now } as BoardTask]);
  const seatForm = await publishPrototype({ clientRequestId: "legatus-seat-form", title: "Seat question", questions }, null, { conversationId: runtime.conversationId }, PROJECT);
  const taskForm = await publishPrototype({ clientRequestId: "legatus-task-form", title: "Task question", questions }, "legatus-task", { conversationId: runtime.conversationId });
  const heldForm = await publishPrototype({ clientRequestId: "legatus-held-form", title: "Held question", questions }, null, { conversationId: runtime.conversationId }, PROJECT);
  const legatus = setFormDeadlineBinding(() => ({ kind: "worker", conversationId: LEGATUS, role: "legatus" }));
  for (const form of [seatForm, taskForm, heldForm]) {
    await legatus({ clientRequestId: `deadline-${form.id}`, reviewId: form.id, at: new Date(Date.now() + 10 * 60_000).toISOString(), basis: "Before the seat's next wake." });
  }
  const ports = { world: prototypeWorld, delivery: prototypeDelivery, now: Date.now };
  const later = () => Date.now() + 11 * 60_000;

  for (const [taskId, form] of [[null, seatForm], ["legatus-task", taskForm]] as const) {
    expect(await fireFormDeadline(form.id, { now: later, world: prototypeWorld, deliver: (owner, reviewId) => deliverPrototypeDecision(owner, reviewId, ports) })).toBe("decided");
    let decision = findPrototypeRound(taskId, form.id)!.decision!;
    for (let i = 0; i < 300 && !runtime.delivered.some(row => row.text === decision.delivery.text); i++) await Bun.sleep(10);
    await settlePrototypeDeliveriesForTests();
    decision = findPrototypeRound(taskId, form.id)!.decision!;
    expect(decision.decidedBy).toEqual({ kind: "legatus", conversationId: LEGATUS, via: "deadline" });
    expect(decision.delivery).toMatchObject({ conversationId: runtime.conversationId, clientMessageId: `prototype-decision:${form.id}`, operationId: expect.any(String) });
    expect(runtime.delivered.filter(row => row.text === decision.delivery.text)).toHaveLength(1);
    // Recovery without the saved operation finds the one send under the same key and the origin the host stamped.
    expect(await prototypeDelivery.recover({ ...decision, delivery: { ...decision.delivery, operationId: undefined } }))
      .toMatchObject({ state: "sent", operationId: decision.delivery.operationId });
  }
  expect(runtime.delivered).toHaveLength(2);

  // Legatus's seat is replaced before the saved decision is sent: admission refuses it and nothing reaches the seat.
  expect(await fireFormDeadline(heldForm.id, { now: later, world: prototypeWorld, deliver: async () => {} })).toBe("decided");
  designate(ensureLegatusProject(), "conversation_legatus_successor", null, "legatus-delivery-successor");
  const held = findPrototypeRound(null, heldForm.id)!.decision!;
  expect(await prototypeDelivery.send(held)).toEqual({ state: "failed" });
  expect((await attemptPrototypeDelivery(null, heldForm.id, ports))?.delivery.state).toBe("failed");
  expect(runtime.delivered).toHaveLength(2);
});
