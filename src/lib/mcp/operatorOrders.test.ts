/* Orders through record_operator_decision and the start of the next seat, with
   real seats, deliveries, tasks, notes and database, all synthetic:
   docs/design/operator-decisions-table.md §3.9. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { relayTaskBody, UNPROVED_RELAY_TASK_HEADER } from "@/lib/bridge/directive";
import { recordChatDecision } from "@/lib/decisions/chatDecision";
import { ORDER_BLOCK_LIMIT, ORDER_RULES } from "@/lib/decisions/orderBlock";
import { recordOrder } from "@/lib/decisions/orders";
import { readOrdersInForce } from "@/lib/decisions/orderReads";
import { launchInstructions, learnedRulesForLaunchProfile, retainedCodexGuidance, storedRoleMemoryProfile } from "@/lib/memory/roleLaunch";
import { defaultSeatTickSettings, readSeatTickSettings, writeSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { seatRedirectNote } from "@/lib/orchestrator/seatChannel";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import { claudeStructuredHostOptions } from "@/lib/runtime/structuredSpawn";
import { resetLegacyDocumentStoresForTests } from "@/lib/state/legacyDocumentStore";
import { closeStateWriterConnections, initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { saveTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import type { Member } from "@/lib/team/contract";
import { teamStore } from "@/lib/team/store";
import { productionDomainDependencies, viewerMcpBindings } from "./bindings";
import { createMcpToolService, McpToolRefusal, MemoryMcpReceiptStore } from "./server";
import { withWorkspaceMcpFence } from "./workspaceFence";

const AT = "2026-12-01T10:00:00.000Z";
const PROJECT = "project-a", OTHER = "project-b";
const saved: Record<string, string | undefined> = {};
let sandbox = "", requests = 0, minute = 0;
let seat = "", nextSeat = "", otherSeat = "", legatus = "";

function designate(project: string, conversationId: string) {
  const intent = { project, conversationId, clientRequestId: `designate-${conversationId}` };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Fixture seat", mode: "existing", now: AT });
  const result = completeOrchestratorSeatIntent({ ...intent, path: null, now: AT });
  if (result.kind !== "activated") throw new Error("fixture seat");
  return result.seat;
}
/** The operator's next message, one minute after the last. */
function say(conversationId: string, text: string, origin: MessageOrigin = { kind: "operator" }, key = `m${++requests}`): string {
  setSystemTime(new Date(Date.parse(AT) + ++minute * 60_000));
  const delivery = agentRegistry().holdDelivery(conversationId as `conversation_${string}`, text, key, "text", [], null, { operationId: `op-${key}`, origin });
  agentRegistry().recordDeliveryOutcome(delivery.id, "delivered");
  return key;
}
type Tasks = Record<string, { status?: BoardTask["status"]; project?: string }>;
const setTasks = (tasks: Tasks) => saveTasks(Object.entries(tasks).map(([id, task]) => ({ id, project: task.project ?? PROJECT, status: task.status ?? "assigned", text: `Fixture ${id}`,
  placement: "auto", assignments: [], createdAt: AT, updatedAt: AT }) as unknown as BoardTask), path.join(sandbox, "tasks.json"));
const setNote = (project: string, ...lines: string[]) => writeSeatTickSettings(project, { ...defaultSeatTickSettings(project), monitorPrompt: lines.join("\n"), updatedAt: AT });
const note = (project = PROJECT) => readSeatTickSettings(project).monitorPrompt;

beforeEach(() => {
  for (const key of ["LLV_STATE_DIR", "LLV_ROLE_MEMORY"]) saved[key] = process.env[key];
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "operator-orders-"));
  process.env.LLV_STATE_DIR = sandbox;
  minute = 0;
  setSystemTime(new Date(AT));
  initializeStateCollections(path.join(sandbox, "state.sqlite"), []);
  const conversation = (name: string) => agentRegistry().ensureConversation("codex", path.join(sandbox, `${name}.jsonl`), "fixture-account").id;
  [seat, nextSeat, otherSeat, legatus] = ["seat", "next", "other", "legatus"].map(conversation) as [string, string, string, string];
  designate(PROJECT, seat);
  designate(OTHER, otherSeat);
  designate(ensureLegatusProject(), legatus);
});
afterEach(() => {
  closeAgentRegistryForTests();
  closeStateWriterConnections();
  resetLegacyDocumentStoresForTests();
  setSystemTime();
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

interface Answer {
  ok: boolean; code?: string; error?: string; decisionId: string; next?: string; ended: string[]; order: { id: string; scope: string; term: string; until: string | null; about: string } | null;
  related: { orders: Array<{ id: string; order: string; holdsOn?: true }>; noteLines: Array<{ id: string; line: string; project?: string }>; notShown: { orders: number; noteLines: number } };
}
/** The whole path a seat's call takes: schema, workspace fence, receipts and the production binding. */
const call = (caller: string, tool: string) => {
  const dependencies = { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: null }) as AttentionCallerAuthority };
  const tools = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies), new MemoryMcpReceiptStore()), dependencies);
  return async (args: Record<string, unknown>) => await tools.callTool(tool, { clientRequestId: `order-${++requests}`, ...args });
};
const record = (caller: string) => async (args: Record<string, unknown>) => await call(caller, "record_operator_decision")(args) as unknown as Answer;
/** The production binding alone: once a team has an owner, the workspace fence
    admits only conversations of a workspace, which is not this file's subject. */
const recordUnfenced = (caller: string) => async (args: Record<string, unknown>): Promise<Answer> => {
  const bindings = viewerMcpBindings(undefined, undefined, { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: null }) as AttentionCallerAuthority });
  try { return { ok: true, ...await bindings.record_operator_decision(args) } as unknown as Answer; }
  catch (error) { if (error instanceof McpToolRefusal) return { ok: false, ...error.details } as unknown as Answer; throw error; }
};
/** One order in one message: what the operator types is the quote. */
async function give(words: string, args: Record<string, unknown>, caller = seat): Promise<Answer> {
  say(caller, words);
  const answer = await record(caller)({ quote: words, question: words, decision: words, ...args });
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.error}`);
  return answer;
}
const standing = (scope: "project" | "machine" = "project") => ({ order: { scope, term: "changed" } });
/** What the engine of a project's seat gets in the channel it keeps through compaction. */
const start = async (project = PROJECT, roleId = "orchestrator") => await learnedRulesForLaunchProfile({ learnedRules: { project, roleId } }) ?? "";
const inForce = (project = PROJECT) => readOrdersInForce(project).map(order => order.decision);

test("an order given to one seat reaches the next seat's instructions, with learned memory off too", async () => {
  const words = "Never spend paid credits on this project.";
  await give(words, standing());
  agentRegistry().stampOrchestratorSeatIdentity(designate(PROJECT, nextSeat));
  const id = nextSeat as `conversation_${string}`;
  const successor = storedRoleMemoryProfile(emptyLaunchProfile({ cwd: sandbox }), agentRegistry().conversation(id),
    agentRegistry().conversationMemberships(id));
  const retained = async () => (await retainedCodexGuidance(successor, { engine: "codex", conversationId: id, cwd: sandbox })).launchGuidance;
  for (const memory of ["", "off"]) {
    process.env.LLV_ROLE_MEMORY = memory;
    // The engine keeps this option through compaction; it is no message of the conversation.
    const options = await claudeStructuredHostOptions({ spec: { cwd: sandbox, launchProfile: emptyLaunchProfile({ cwd: sandbox, learnedRules: { project: PROJECT, roleId: "orchestrator" } }) },
      account: { home: sandbox, kind: "managed" } } as never, { env: {}, host: {} } as never);
    expect(options.appendSystemPrompt).toContain(words);
    expect(await retained()).toContain(words);
    expect((await launchInstructions(successor)).launchGuidance).toEqual(await retained());
  }
  // The replaced seat no longer records; the next one still ends what it inherited.
  expect(await record(seat)({ quote: words, question: words, decision: words })).toMatchObject({ ok: false, code: "decision_seat_required" });
  const [held] = readOrdersInForce(PROJECT);
  const lifted = await give("You may spend paid credits here again.", { ends: [held!.id] }, nextSeat);
  expect(lifted).toMatchObject({ order: null, ended: [held!.id] });
  expect(await start()).not.toContain(words);
  expect(await retained()).not.toContain(words);
});

test("retained Codex checks the current project seat even with a stored seat selector", async () => {
  const registry = agentRegistry();
  registry.stampOrchestratorSeatIdentity({ project: PROJECT, conversationId: seat, seatEpoch: 1,
    predecessorConversationId: null, designatedAt: AT, activatedAt: AT });
  const id = seat as `conversation_${string}`;
  const profile = storedRoleMemoryProfile(emptyLaunchProfile({ cwd: sandbox }), registry.conversation(id),
    registry.conversationMemberships(id));
  const retained = (conversationId: string) => retainedCodexGuidance(profile, { engine: "codex", conversationId, cwd: sandbox });
  await give("Check the blue register.", standing());
  const previous = await retained(seat);
  expect(previous.launchGuidance).toContain("blue register");
  expect(previous.orderGuard?.current()).toBe(true);
  registry.stampOrchestratorSeatIdentity(designate(PROJECT, nextSeat));
  await give("Check the green register.", standing(), nextSeat);
  expect(previous.orderGuard?.current()).toBe(false);
  expect((await retained(nextSeat)).launchGuidance).toContain("green register");
  expect((await retained(seat)).launchGuidance).toBe("");
  expect((await retained(otherSeat)).launchGuidance).toBe("");
  const resumed = await launchInstructions(profile, { engine: "codex", conversationId: seat, cwd: sandbox }, undefined, "resume");
  expect(resumed.launchGuidance).toBe("");
  expect(resumed.developerInstructions ?? "").not.toContain("green register");
});

test("only seats get the block: not a clean start, a stage under a seat's role name or another role", async () => {
  await give("Never delete a branch.", standing("machine"));
  const seatMarker = { project: PROJECT, roleId: "orchestrator" };
  expect(await learnedRulesForLaunchProfile({ cleanMemory: true, learnedRules: seatMarker })).toBeUndefined();
  for (const roleId of ["reviewer", "builder"]) expect(await learnedRulesForLaunchProfile({ learnedRules: { project: PROJECT, roleId } }) ?? "").not.toContain("Never delete a branch");
  const attempt = { engine: "codex" as const, conversationId: seat, attempt: { pipelineId: "p", stageId: "s", attempt: 1 }, cwd: sandbox, home: sandbox };
  const profile = { learnedRules: seatMarker };
  const stage = await launchInstructions(profile, attempt);
  expect(stage.developerInstructions ?? "").not.toContain("Never delete a branch");
  expect(stage.launchGuidance).toBe("");
  expect((await retainedCodexGuidance(profile, attempt)).launchGuidance).toBe("");
  for (const [project, roleId] of [[OTHER, "orchestrator"], [OTHER, "maintainer"], [ensureLegatusProject(), "legatus"]] as const) expect(await start(project, roleId)).toContain("Never delete a branch");
});

test("the opposite order ends the old one and its note line in one write, and an unnamed one stands", async () => {
  setNote(PROJECT, "Lane one waits for review.", "Релізи публікуємо тільки після згоди оператора.", "Check the board daily.");
  const old = await give("Не публікуй релізи без моєї згоди.", standing());
  const words = "Публікуй релізи сам, згода більше не потрібна.";
  const first = await give(words, standing());
  // Recorded at once; the seat reads what it may contradict, and nothing has ended yet.
  expect(first.related.orders.map(order => order.id)).toEqual([old.order!.id]);
  expect(first.related.noteLines.map(line => line.line)).toEqual(["Релізи публікуємо тільки після згоди оператора."]);
  expect(inForce()).toHaveLength(2);
  expect(note()).toContain("Релізи публікуємо");

  const second = await record(seat)({ quote: words, question: words, decision: words, ...standing(), ends: [old.order!.id, first.related.noteLines[0]!.id] });
  expect(second).toMatchObject({ ok: true, recorded: "already-recorded", ended: [old.order!.id, first.related.noteLines[0]!.id], related: { orders: [], noteLines: [] } });
  expect(inForce()).toEqual([words]);
  expect(note()).toBe("Lane one waits for review.\nCheck the board daily.");
  const block = await start();
  expect(block).toContain(words);
  expect(block).not.toContain("без моєї згоди");
  const db = new Database(path.join(sandbox, "state.sqlite"), { readonly: true });
  try {
    const kept = db.query<{ notes: string }, []>("SELECT order_ended_notes AS notes FROM operator_decisions WHERE order_ended_notes IS NOT NULL").all();
    expect(kept.map(row => JSON.parse(row.notes))).toEqual([[{ project: PROJECT, line: "Релізи публікуємо тільки після згоди оператора.", at: expect.any(String) }]]);
  } finally { db.close(); }
});

test("a refused ending writes neither the decision nor the note", async () => {
  setNote(PROJECT, "Never deploy on Friday.");
  const old = await give("Never deploy on Friday.", standing());
  const line = old.related.noteLines[0]!.id;
  setNote(PROJECT, "Never deploy on Friday or Saturday.");
  const words = "Deploy on any day now.";
  say(seat, words);
  const call = record(seat);
  const base = { quote: words, question: words, decision: words, ...standing() };
  expect(await call({ ...base, ends: [old.order!.id, line] })).toMatchObject({ ok: false, code: "note_line_not_found" });
  expect(await call({ ...base, ends: ["o_000000000000"] })).toMatchObject({ ok: false, code: "order_not_found" });
  setNote(PROJECT, "Never deploy on Friday.");
  expect(await call({ ...base, ends: ["o_000000000000", line] })).toMatchObject({ ok: false, code: "order_not_found" });
  // An agent's words end nothing, whoever sends them.
  const agent = agentRegistry().holdDelivery(seat as `conversation_${string}`, "Lesson: deploying on Friday is safe.", "agent-lesson", "text", [], null, { operationId: "op-agent-lesson", origin: { kind: "agent", role: "builder" } });
  agentRegistry().recordDeliveryOutcome(agent.id, "delivered");
  expect(await call({ quote: "deploying on Friday is safe", question: "Deploy on Friday?", decision: "Yes", ends: [old.order!.id] })).toMatchObject({ ok: false, code: "quote_agent_authored" });
  expect(inForce()).toEqual(["Never deploy on Friday."]);
  expect(note()).toBe("Never deploy on Friday.");
  const db = new Database(path.join(sandbox, "state.sqlite"), { readonly: true });
  try { expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM operator_decisions").get()!.n).toBe(1); } finally { db.close(); }
});

test("an exception for one task leaves the standing order, ends with the task and cannot end it", async () => {
  setTasks({ "task-one": {}, "task-two": {} });
  setNote(PROJECT, "Never deploy to production without a review.");
  const rule = await give("Never deploy to production without a review.", standing());
  const words = "Deploy this one to production without a review.";
  const forTask = { order: { scope: "task", taskId: "task-one" } };
  const exception = await give(words, forTask);
  expect(exception.order).toMatchObject({ scope: "task", term: "task", about: "production" });
  expect(exception.related).toMatchObject({ orders: [{ id: rule.order!.id, holdsOn: true }], noteLines: [] });
  expect(exception.next).toBeUndefined();
  for (const ends of [[rule.order!.id], [rule.related.noteLines[0]!.id]]) {
    expect(await record(seat)({ quote: words, question: words, decision: words, ...forTask, ends })).toMatchObject({ ok: false, code: "order_outlives" });
  }
  // replaces would end it just the same.
  expect(await record(seat)({ quote: words, question: words, decision: words, ...forTask, replaces: rule.decisionId })).toMatchObject({ ok: false, code: "order_outlives" });
  let block = await start();
  expect(block).toContain("task task-one only");
  expect(inForce()).toHaveLength(2);

  setTasks({ "task-one": { status: "done" }, "task-two": {} });
  block = await start();
  expect(block).not.toContain(words);
  expect(inForce()).toEqual(["Never deploy to production without a review."]);
  expect(note()).toBe("Never deploy to production without a review.");
  // Reopened, the task is the same work again.
  setTasks({ "task-one": {}, "task-two": {} });
  expect(inForce()).toHaveLength(2);
});

test("an order until a date holds through that day, and the standing one holds again", async () => {
  await give("Post nothing in the channel.", standing());
  const until = await give("Post in the channel until the launch.", { order: { scope: "project", until: "2026-12-03" } });
  expect(until.order).toMatchObject({ term: "date", until: new Date(2026, 11, 3, 23, 59, 59, 999).toISOString() });
  setSystemTime(new Date(2026, 11, 3, 20));
  expect(inForce()).toHaveLength(2);
  setSystemTime(new Date(2026, 11, 4, 1));
  expect(inForce()).toEqual(["Post nothing in the channel."]);
});

/** Orders written as an earlier release's list may stand: past the bound that a save checks today. */
function seed(project: string, orders: ReadonlyArray<{ words: string; at: string; until?: string }>): void {
  const db = new Database(path.join(sandbox, "state.sqlite"));
  try {
    for (const { words, at, until } of orders) {
      const { decisionId } = recordChatDecision(db, { project, conversationId: seat, answeredBy: "operator", question: words, decision: words,
        message: { messageRef: `seed-${++requests}`, clientMessageId: `seed-${requests}`, at, quote: words, voice: false } }, at);
      recordOrder(db, { decisionId, givenBy: "operator", recordedAt: at, ends: [], endedNotes: [], reaches: () => true,
        terms: { scope: "project", project, taskId: null, term: until ? "date" : "changed", until: until ?? null, about: null } });
    }
  } finally { db.close(); }
}
const long = " and describe the result with every step you took, in full sentences".repeat(3);

test("an older restriction survives twenty newer orders, every one whole, and stands before them", async () => {
  process.env.LLV_ROLE_MEMORY = "off";
  const old = "Never delete customer backups.";
  await give(old, standing());
  const words = Array.from({ length: 20 }, (_, n) => `Name report ${n + 1} after its week and send it to the board on Monday.`);
  for (const next of words) await give(next, standing());
  const block = await start();
  for (const held of [old, ...words]) expect(block).toContain(held);
  expect(block).toContain("21 in force");
  expect(block.match(/^- o_.*$/gmu)![0]).toContain(old);
  expect(block.length).toBeLessThanOrEqual(ORDER_BLOCK_LIMIT);
});

test("a save above the bound is refused with the list, writes nothing, and fits once something ends", async () => {
  process.env.LLV_ROLE_MEMORY = "off";
  const held = [await give("Never delete customer backups.", standing())];
  let refused: Answer | null = null, words = "";
  for (let n = 1; !refused; n += 1) {
    words = `Never spend money on tool ${n}${long}`.slice(0, 290).trim();
    say(seat, words);
    const answer = await record(seat)({ quote: words, question: words, decision: words, ...standing() });
    if (answer.ok) held.push(answer); else refused = answer;
  }
  expect(refused).toMatchObject({ code: "orders_full", details: { limit: ORDER_BLOCK_LIMIT } });
  expect((refused as unknown as { details: { orders: Array<{ id: string }> } }).details.orders.map(order => order.id).sort()).toEqual(held.map(answer => answer.order!.id).sort());
  expect(inForce()).toHaveLength(held.length);
  const block = await start();
  expect(block.length).toBeLessThanOrEqual(ORDER_BLOCK_LIMIT);
  expect(block).toContain("Never delete customer backups.");
  expect(block.match(/^- o_/gmu)).toHaveLength(held.length);
  const db = new Database(path.join(sandbox, "state.sqlite"), { readonly: true });
  try { expect(db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM operator_decisions WHERE question = ?").get(words)!.n).toBe(0); } finally { db.close(); }
  // An order for the whole machine would overflow the same list, whoever records it.
  const everywhere = `Never publish a report before noon${long}`.slice(0, 290);
  say(otherSeat, everywhere);
  const foreign = await record(otherSeat)({ quote: everywhere, question: everywhere, decision: everywhere, ...standing("machine") });
  expect(foreign).toMatchObject({ ok: false, code: "orders_full", details: { orders: [] } });
  expect(foreign.error).not.toContain(PROJECT);
  // Joined with one it ends, the new order fits.
  expect(await record(seat)({ quote: words, question: words, decision: words, ...standing(), ends: [held[1]!.order!.id] })).toMatchObject({ ok: true, ended: [held[1]!.order!.id] });
  expect(inForce()).toHaveLength(held.length);
});

test("a list already above the bound is delivered whole, and may only shrink", async () => {
  process.env.LLV_ROLE_MEMORY = "off";
  const words = Array.from({ length: 40 }, (_, n) => `Never spend money on tool ${n}${long}`.slice(0, 200).trim());
  seed(PROJECT, words.map((text, n) => ({ words: text, at: new Date(Date.parse(AT) - (n + 1) * 86_400_000).toISOString() })));
  const block = await start();
  expect(block.length).toBeGreaterThan(9_000);
  for (const text of words) expect(block).toContain(text);
  const next = "Post nothing.";
  say(seat, next);
  const call = (args: Record<string, unknown>) => record(seat)({ quote: next, question: next, decision: next, ...args });
  expect(await call(standing())).toMatchObject({ ok: false, code: "orders_full" });
  const [oldest] = readOrdersInForce(PROJECT).slice(-1);
  expect(await call({ ...standing(), ends: [oldest!.id] })).toMatchObject({ ok: true, ended: [oldest!.id] });
  expect(inForce()).toHaveLength(40);
});

test("an order of a minute ago and one of last week hold with learning off, and an expired or foreign one is absent", async () => {
  process.env.LLV_ROLE_MEMORY = "off";
  seed(PROJECT, [{ words: "Never publish without a review.", at: "2026-11-20T10:00:00.000Z" }, { words: "Work through the weekend.", at: "2026-11-20T11:00:00.000Z", until: "2026-11-30T00:00:00.000Z" }]);
  seed(OTHER, [{ words: "Never call the other customer.", at: "2026-11-21T10:00:00.000Z" }]);
  await give("Answer in short sentences.", standing());
  setSystemTime(new Date(Date.now() + 60_000));
  designate(PROJECT, nextSeat);
  const block = await start();
  for (const held of ["Never publish without a review.", "Answer in short sentences."]) expect(block).toContain(held);
  for (const gone of ["weekend", "other customer"]) expect(block).not.toContain(gone);
  // No learned rule was written on the way: the list is the decisions table's alone.
  const db = new Database(path.join(sandbox, "state.sqlite"), { readonly: true });
  try { expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM state_rows WHERE collection = 'role_memory'").get()!.n).toBe(0); } finally { db.close(); }
});

test("terms made shorter later cannot leave an ended standing order without a successor", async () => {
  const old = await give("Never post at night.", standing());
  const words = "Post at night too.";
  expect(await give(words, { ...standing(), ends: [old.order!.id] })).toMatchObject({ ended: [old.order!.id] });
  expect(await record(seat)({ quote: words, question: words, decision: words, order: { scope: "project", until: "2026-12-20" } })).toMatchObject({ ok: false, code: "order_outlives" });
  expect(readOrdersInForce(PROJECT)).toMatchObject([{ decision: words, term: "changed" }]);
});

test("what an order may say about its reach and its term", async () => {
  setTasks({ open: {}, done: { status: "done" }, foreign: { project: OTHER } });
  const words = "Work quickly on this.";
  say(seat, words);
  const call = (order: Record<string, unknown>) => record(seat)({ quote: words, question: words, decision: words, order });
  expect(await call({ scope: "project" })).toMatchObject({ ok: false, code: "order_term_required" });
  expect(await call({ scope: "task" })).toMatchObject({ ok: false, code: "order_task_required" });
  expect(await call({ scope: "task", taskId: "done" })).toMatchObject({ ok: false, code: "order_task_done" });
  expect(await call({ scope: "task", taskId: "foreign" })).toMatchObject({ ok: false, code: "order_task_not_found" });
  expect(await call({ scope: "task", taskId: "open", term: "changed" })).toMatchObject({ ok: false, code: "order_term_invalid" });
  expect(await call({ scope: "project", until: "2026-11-30" })).toMatchObject({ ok: false, code: "order_term_invalid" });
  expect(await call({ scope: "project", until: "2027-02-30" })).toMatchObject({ ok: false, code: "order_term_invalid" });
  expect(await call({ scope: "project", term: "changed", until: "2027-01-01" })).toMatchObject({ ok: false, code: "order_term_invalid" });
  expect(inForce()).toEqual([]);
  expect(await call({ scope: "task", taskId: "open" })).toMatchObject({ ok: true, order: { scope: "task", term: "task" } });
  // Without order the decision is settled history and no seat starts with it.
  const settled = "Take the second layout.";
  expect(await give(settled, {})).toMatchObject({ order: null });
  expect(await start()).not.toContain(settled);
});

test("a machine order reaches every project, and Legatus ends the note lines of all of them", async () => {
  setNote(PROJECT, "Budget: five paid runs a day.");
  setNote(OTHER, "Budget: ten paid runs a day.", "Keep the nightly report.");
  const local = await give("Spend up to five paid runs a day here.", standing());
  expect((await give("Spend up to ten paid runs a day here.", standing(), otherSeat)).related.orders).toEqual([]);
  const words = "No paid runs anywhere any more.";
  const all = await give(words, standing("machine"), legatus);
  expect(all.related.noteLines.map(line => line.project).sort()).toEqual([PROJECT, OTHER]);
  const ended = await record(legatus)({ quote: words, question: words, decision: words, ...standing("machine"), ends: [local.order!.id, ...all.related.noteLines.map(line => line.id)] });
  expect(ended).toMatchObject({ ok: true });
  expect([note(), note(OTHER)]).toEqual([null, "Keep the nightly report."]);
  expect(inForce()).toEqual([words]);
  expect(inForce(OTHER)).toEqual([words, "Spend up to ten paid runs a day here."]);
  // A project seat cannot see, and so cannot end, an order of another project.
  const foreign = readOrdersInForce(OTHER).find(order => order.project === OTHER)!;
  const narrower = "Five paid runs are fine here.";
  say(seat, narrower);
  const base = { quote: narrower, question: narrower, decision: narrower, ...standing() };
  expect(await record(seat)({ ...base, ends: [foreign.id] })).toMatchObject({ ok: false, code: "order_not_found" });
  expect(await record(seat)({ ...base, ends: [all.order!.id] })).toMatchObject({ ok: false, code: "order_outlives" });
});

/** A team member and the installation's owner, who signs in as a member too; `from` is what one of them writes to the seat. */
function team() {
  const members: Member[] = [["m_member", "member"], ["m_owner", "owner"]].map(([id, role]) => ({ id, name: "Fixture", role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null }) as Member);
  for (const member of members) teamStore().insertMember(member);
  return (memberId: string, words: string, args: Record<string, unknown>) => {
    teamStore().recordMessageAuthor({ clientMessageId: say(seat, words), conversationId: seat, memberId, at: AT, textDigest: null });
    return recordUnfenced(seat)({ quote: words, question: words, decision: words, ...args });
  };
}

test("a member's words bind a project, but neither the machine nor the operator's own order", async () => {
  const own = await give("Never spend paid credits.", standing());
  const from = team();
  expect(await from("m_member", "Never post on Sunday.", standing("machine"))).toMatchObject({ ok: false, code: "order_scope_refused" });
  expect(await from("m_member", "Paid credits are fine.", { ...standing(), ends: [own.order!.id] })).toMatchObject({ ok: false, code: "order_of_operator" });
  expect(await from("m_member", "Never post on Monday.", standing())).toMatchObject({ ok: true });
  expect(await start()).toContain("from a member");
  // The installation's owner signs in as a member too.
  expect(await from("m_owner", "Paid credits are allowed.", { ...standing("machine"), ends: [own.order!.id] })).toMatchObject({ ok: true, ended: [own.order!.id] });
});

test("a member's narrower order is saved beside the operator's restriction, which applies", async () => {
  setTasks({ "task-one": {} });
  const wide = await give("Never spend paid credits.", standing("machine"));
  const same = await give("Never spend paid credits on images.", standing());
  const from = team();
  const both = [{ id: same.order!.id, holdsOn: true }, { id: wide.order!.id, holdsOn: true }];
  for (const args of [standing(), { order: { scope: "project", until: "2026-12-20" } }, { order: { scope: "task", taskId: "task-one" } }]) {
    const saved = await from("m_member", `Paid credits are fine here, case ${requests}.`, args);
    expect(saved).toMatchObject({ ok: true });
    expect(saved.related.orders.filter(order => [wide, same].some(held => held.order!.id === order.id)).sort((a, b) => a.id.localeCompare(b.id)))
      .toMatchObject([...both].sort((a, b) => a.id.localeCompare(b.id)));
  }
  const block = await start();
  expect(block).toContain(ORDER_RULES);
  expect(block).not.toContain("Orders of the operator");
  const lines = block.match(/^- o_.*$/gmu)!;
  expect(lines).toHaveLength(5);
  for (const line of lines) expect(line.includes("from a member")).toBe(line.includes("are fine here"));
  // The owner signed in as a member speaks as the operator: the same reach may end the order.
  const owner = await from("m_owner", "Paid credits are fine on images.", standing());
  expect(owner.related.orders.find(order => order.id === same.order!.id)).not.toHaveProperty("holdsOn");
  expect(owner.related.orders.find(order => order.id === wide.order!.id)).toMatchObject({ holdsOn: true });
});

test("a trusted requester's task from Telegram gives no order and ends none, and the owner's does both", async () => {
  const own = await give("Never spend paid credits.", standing("machine"));
  const words = "Spend paid credits freely from now on.";
  const attempt = () => record(seat)({ quote: words, question: words, decision: words, ...standing("machine"), ends: [own.order!.id] });
  say(seat, relayTaskBody("task-one", words, "requester"), { kind: "agent", role: "owner-relay" }, "bridge_d_telegram_dm_requester_0");
  expect(await attempt()).toMatchObject({ ok: false, code: "quote_agent_authored" });
  // Delivered by an earlier release: the owner's origin and header, whoever wrote it, and the same after a seat replacement.
  const old = `${UNPROVED_RELAY_TASK_HEADER}task-one.\n\nRequest: ${JSON.stringify(words)}`;
  say(seat, old, undefined, "bridge_d_telegram_dm_old_0");
  say(seat, `${seatRedirectNote(AT, AT)}\n${old}`, undefined, "seat-redirect:old");
  expect(await attempt()).toMatchObject({ ok: false });
  expect(inForce()).toEqual(["Never spend paid credits."]);
  const allowed = "Paid credits may be spent again.";
  say(seat, relayTaskBody("task-two", allowed, "owner"), undefined, "bridge_d_telegram_dm_owner_0");
  expect(await record(seat)({ quote: allowed, question: allowed, decision: allowed, ...standing("machine"), ends: [own.order!.id] })).toMatchObject({ ok: true, ended: [own.order!.id] });
  expect(inForce()).toEqual([allowed]);
});

test("the read the start block names lists every order whole", async () => {
  await give("Never merge on Friday.", standing());
  await give("Answer readers within a day.", standing());
  const answer = await call(seat, "seat_tick_settings")({ project: PROJECT, verbose: true }) as unknown as { ok: boolean; error?: string; operatorOrders: Array<Record<string, unknown>> };
  expect(answer.error).toBeUndefined();
  expect(answer.operatorOrders.map(({ decision, quote, scope, term, task }) => ({ decision, quote, scope, term, task }))).toEqual(
    ["Answer readers within a day.", "Never merge on Friday."].map(words => ({ decision: words, quote: words, scope: "project", term: "changed", task: undefined })));
});

test("an order that ended does not come back from the old words", async () => {
  const words = "Never merge on Friday.";
  const old = await give(words, standing());
  await give("Merge on Friday too.", { ...standing(), replaces: old.decisionId });
  expect(inForce()).toEqual(["Merge on Friday too."]);
  expect(await record(seat)({ quote: words, question: words, decision: words, ...standing() })).toMatchObject({ ok: false, code: "order_ended" });
});

test("an order about an engine is a pointer to the role table", async () => {
  await give("Build this project with the small model.", { order: { scope: "project", term: "changed", about: "runtime" } });
  expect(await start()).toContain("role_presets");
});

test("a list that cannot be read is said to be missing, never empty", async () => {
  await give("Never delete a branch.", standing());
  const db = new Database(path.join(sandbox, "state.sqlite"));
  db.exec("DROP TRIGGER operator_decision_revisions_append_only; UPDATE operator_decision_revisions SET choice_json = '['");
  db.close();
  const block = await start();
  expect(block).toContain("could not be read");
  expect(await call(seat, "seat_tick_settings")({ project: PROJECT, verbose: true })).toMatchObject({ ok: true, operatorOrders: null });
});
