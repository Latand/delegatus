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
import { ORDER_BLOCK_LIMIT } from "@/lib/decisions/orderBlock";
import { readOrdersInForce } from "@/lib/decisions/orderReads";
import { learnedRulesForLaunchProfile } from "@/lib/memory/roleLaunch";
import { defaultSeatTickSettings, readSeatTickSettings, writeSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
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
  if (completeOrchestratorSeatIntent({ ...intent, path: null, now: AT }).kind !== "activated") throw new Error("fixture seat");
}
/** The operator's next message, one minute after the last. */
function say(conversationId: string, text: string): string {
  const key = `m${++requests}`;
  setSystemTime(new Date(Date.parse(AT) + ++minute * 60_000));
  const delivery = agentRegistry().holdDelivery(conversationId as `conversation_${string}`, text, key, "text", [], null, { operationId: `op-${key}`, origin: { kind: "operator" } });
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
const inForce = (project = PROJECT) => readOrdersInForce(project)!.map(order => order.decision);

test("an order given to one seat reaches the next seat's instructions, with learned memory off too", async () => {
  const words = "Never spend paid credits on this project.";
  await give(words, standing());
  designate(PROJECT, nextSeat);
  for (const memory of ["", "off"]) {
    process.env.LLV_ROLE_MEMORY = memory;
    // The engine keeps this option through compaction; it is no message of the conversation.
    const options = await claudeStructuredHostOptions({ spec: { cwd: sandbox, launchProfile: emptyLaunchProfile({ cwd: sandbox, learnedRules: { project: PROJECT, roleId: "orchestrator" } }) },
      account: { home: sandbox, kind: "managed" } } as never, { env: {}, host: {} } as never);
    expect(options.appendSystemPrompt).toContain(words);
  }
  // The replaced seat no longer records; the next one still ends what it inherited.
  expect(await record(seat)({ quote: words, question: words, decision: words })).toMatchObject({ ok: false, code: "decision_seat_required" });
  const [held] = readOrdersInForce(PROJECT)!;
  const lifted = await give("You may spend paid credits here again.", { ends: [held!.id] }, nextSeat);
  expect(lifted).toMatchObject({ order: null, ended: [held!.id] });
  expect(await start()).not.toContain(words);
});

test("only seats get the block: not a clean start, a stage under a seat's role name or another role", async () => {
  await give("Never delete a branch.", standing("machine"));
  const seatMarker = { project: PROJECT, roleId: "orchestrator" };
  expect(await learnedRulesForLaunchProfile({ cleanMemory: true, learnedRules: seatMarker })).toBeUndefined();
  for (const roleId of ["reviewer", "builder"]) expect(await learnedRulesForLaunchProfile({ learnedRules: { project: PROJECT, roleId } }) ?? "").not.toContain("Never delete a branch");
  const stage = await learnedRulesForLaunchProfile({ learnedRules: seatMarker }, { engine: "codex", conversationId: seat, attempt: { pipelineId: "p", stageId: "s", attempt: 1 }, cwd: sandbox, home: sandbox });
  expect(stage ?? "").not.toContain("Never delete a branch");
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
  try { expect(db.query("SELECT project, line FROM operator_order_ended_notes").all()).toEqual([{ project: PROJECT, line: "Релізи публікуємо тільки після згоди оператора." }]); } finally { db.close(); }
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

test("an older restriction survives twenty newer orders, and what does not fit is counted", async () => {
  // Learned rules have a bound of their own; this one is the orders' alone.
  process.env.LLV_ROLE_MEMORY = "off";
  const old = "Never delete customer backups.";
  await give(old, standing());
  const long = " and describe the result with every step you took, in full sentences".repeat(3);
  for (let n = 1; n <= 20; n += 1) await give(`Name report ${n} after its week${long}`.slice(0, 290), standing());
  let block = await start();
  expect(block.length).toBeLessThanOrEqual(ORDER_BLOCK_LIMIT);
  expect(block).toContain(old);
  expect(block.match(/^- o_/gmu)).toHaveLength(21);
  // Twenty newer restrictions of the same rank do not push it out either.
  for (let n = 1; n <= 20; n += 1) await give(`Never spend money on tool ${n}${long}`.slice(0, 290), standing());
  block = await start();
  expect(block.length).toBeLessThanOrEqual(ORDER_BLOCK_LIMIT);
  expect(block).toContain(old);
  const shown = block.match(/^- o_[0-9a-f]{12} /gmu)!.length;
  expect(inForce()).toHaveLength(41);
  expect(shown).toBeGreaterThanOrEqual(21);
  expect(block).toContain(`${41 - shown} more orders`);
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
  const foreign = readOrdersInForce(OTHER)!.find(order => order.project === OTHER)!;
  const narrower = "Five paid runs are fine here.";
  say(seat, narrower);
  const base = { quote: narrower, question: narrower, decision: narrower, ...standing() };
  expect(await record(seat)({ ...base, ends: [foreign.id] })).toMatchObject({ ok: false, code: "order_not_found" });
  expect(await record(seat)({ ...base, ends: [all.order!.id] })).toMatchObject({ ok: false, code: "order_outlives" });
});

test("a member's words bind a project, but neither the machine nor the operator's own order", async () => {
  const own = await give("Never spend paid credits.", standing());
  const members: Member[] = [["m_member", "member"], ["m_owner", "owner"]].map(([id, role]) => ({ id, name: "Fixture", role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null }) as Member);
  for (const member of members) teamStore().insertMember(member);
  const from = (memberId: string, words: string, args: Record<string, unknown>) => {
    teamStore().recordMessageAuthor({ clientMessageId: say(seat, words), conversationId: seat, memberId, at: AT, textDigest: null });
    return recordUnfenced(seat)({ quote: words, question: words, decision: words, ...args });
  };
  expect(await from("m_member", "Never post on Sunday.", standing("machine"))).toMatchObject({ ok: false, code: "order_scope_refused" });
  expect(await from("m_member", "Paid credits are fine.", { ...standing(), ends: [own.order!.id] })).toMatchObject({ ok: false, code: "order_of_operator" });
  expect(await from("m_member", "Never post on Monday.", standing())).toMatchObject({ ok: true });
  expect(await start()).toContain("from a member");
  // The installation's owner signs in as a member too.
  expect(await from("m_owner", "Paid credits are allowed.", { ...standing("machine"), ends: [own.order!.id] })).toMatchObject({ ok: true, ended: [own.order!.id] });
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
  db.exec("ALTER TABLE operator_orders RENAME COLUMN given_at TO broken_at");
  db.close();
  const block = await start();
  expect(block).toContain("could not be read");
  expect(block).toContain("verbose:true");
});
