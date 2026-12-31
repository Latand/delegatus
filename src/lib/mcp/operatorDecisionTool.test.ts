/* record_operator_decision through the MCP service with real seats, deliveries
   and database, all synthetic: docs/design/operator-decisions-table.md §3.6. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { operatorMessageDelivery } from "@/lib/runtime/operatorMessageDelivery";
import { deliveryProgressPath, DeliveryProgressStore } from "@/lib/runtime/deliveryProgress";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { relayTaskBody, telegramReplyBody } from "@/lib/bridge/directive";
import { bridgeTurnStartPrelude, recordManagerReport } from "@/lib/bridge/service";
import { composeViewerContextPrelude } from "@/components/voice/viewerContextPrelude";
import { decisionRows } from "@/lib/decisions/decisions.fixture";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { seatRedirectNote } from "@/lib/orchestrator/seatChannel";
import { taskReferencePrelude } from "@/lib/selection/selectedContext";
import { taskDeliveryText } from "@/lib/tasks/helpers";
import { closeStateWriterConnections, initializeStateCollections } from "@/lib/state/sqliteStateStore";
import type { Member } from "@/lib/team/contract";
import { teamStore } from "@/lib/team/store";
import { productionDomainDependencies, viewerMcpBindings } from "./bindings";
import { recordOperatorDecisionBinding } from "./operatorDecisionTool";
import { createMcpToolService, McpToolRefusal, MemoryMcpReceiptStore } from "./server";
import { withWorkspaceMcpFence } from "./workspaceFence";

const AT = "2026-12-01T10:00:00.000Z";
let sandbox = "", previous: string | undefined, requests = 0;
let seat = "", otherSeat = "", legatus = "", worker = "";
const PROJECT = "project-a", OTHER = "project-b";

function designate(project: string, conversationId: string) {
  const intent = { project, conversationId, clientRequestId: `designate-${conversationId}` };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Fixture seat", mode: "existing", now: AT });
  if (completeOrchestratorSeatIntent({ ...intent, path: null, now: AT }).kind !== "activated") throw new Error("fixture seat");
}
function say(conversationId: string, key: string, text: string, origin: NonNullable<Parameters<ReturnType<typeof agentRegistry>["holdDelivery"]>[6]>["origin"] = { kind: "operator" }) {
  const delivery = agentRegistry().holdDelivery(conversationId as `conversation_${string}`, text, key, "text", [], null, { operationId: `op-${key}`, origin });
  agentRegistry().recordDeliveryOutcome(delivery.id, "delivered");
}

beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decision-tool-"));
  process.env.LLV_STATE_DIR = sandbox;
  setSystemTime(new Date(AT));
  initializeStateCollections(path.join(sandbox, "state.sqlite"), []);
  const conversation = (name: string) => agentRegistry().ensureConversation("codex", path.join(sandbox, `${name}.jsonl`), "fixture-account").id;
  [seat, otherSeat, legatus, worker] = ["seat", "other", "legatus", "worker"].map(conversation) as [string, string, string, string];
  designate(PROJECT, seat);
  designate(OTHER, otherSeat);
  designate(ensureLegatusProject(), legatus);
});
afterEach(() => {
  closeAgentRegistryForTests();
  closeStateWriterConnections();
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const rows = () => { const db = new Database(path.join(sandbox, "state.sqlite")); try { return decisionRows(db); } finally { db.close(); } };
const decision = { quote: "Take the second layout", question: "Which layout ships?", decision: "Second layout" };

/** The whole path an agent's call takes: schema, workspace fence, receipts and the production binding. */
function service(caller: string | null, extra: Partial<typeof productionDomainDependencies> = {}) {
  const dependencies = { ...productionDomainDependencies, ...extra, attentionAuthority: (): AttentionCallerAuthority =>
    caller ? { kind: "worker", conversationId: caller, role: null } as AttentionCallerAuthority : { kind: "unidentified" } as AttentionCallerAuthority };
  const tools = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies), new MemoryMcpReceiptStore()), dependencies);
  return (args: Record<string, unknown> = {}) => tools.callTool("record_operator_decision", { clientRequestId: `decision-${++requests}`, ...decision, ...args });
}

test("a week of agent traffic preserves the operator receipt, window and decision", async () => {
  const operationId = "op-typed";
  const progress = new DeliveryProgressStore(deliveryProgressPath());
  const copied = "We should remove the navigation bar.";
  say(seat, "suggestion", copied, { kind: "agent" });
  say(seat, "paste", copied + "\n> Drop the footer.\nKeep the toolbar.");
  say(seat, "alternative", "Keep the toolbar.");
  say(seat, "typed", decision.quote);
  progress.note(operationId, seat, { waitReason: "queued", originalKey: "typed", admittedAt: AT });
  setSystemTime(Date.parse(AT) + 22_000);
  progress.settle(operationId, "delivered", null);
  progress.close();
  for (let i = 1; i <= 205; i++) {
    setSystemTime(Date.parse(AT) + i * 60_000);
    say(seat, "agent-" + i, "Report ready " + i, { kind: "agent" });
  }
  setSystemTime(Date.parse(AT) + 7 * 86400_000);
  closeAgentRegistryForTests();
  const registry = agentRegistry();
  registry.compactDeliveryReservations();
  const owners = registry.recentTerminalDeliveryOwners(seat as `conversation_${string}`);
  const answer = await viewerMcpBindings().message_receipt({ operationId }).catch(() => null);
  const window = await operatorMessageDelivery(registry, [{ conversationId: seat, submissionId: "typed", operationId }]);
  const recorded = await service(seat)();
  expect({
    receipt: answer?.state, window: window[0]?.state, recorded: recorded.ok,
    owner: owners.some(row => row.command.operationId === operationId),
    agents: owners.filter(row => row.command.origin?.kind === "agent").length,
    reservation: !!Object.values(registry.deliverySnapshotForOperation(operationId).heldDeliveries).length,
  }).toEqual({ receipt: "delivered", window: "confirmed", recorded: true, owner: true, agents: 200, reservation: true });
  expect(await service(seat)({ quote: copied })).toMatchObject({ ok: false, code: "quote_repeats_agent" });
  expect(await service(seat)({ quote: "Drop the footer" })).toMatchObject({ ok: false, code: "quote_in_quoted_block" });
  expect(await service(seat)({ quote: "Keep the toolbar" })).toMatchObject({ ok: false, code: "quote_ambiguous" });
  expect(rows()).toMatchObject([{ quote: decision.quote, message_ref: operationId }]);
  expect(await service(seat)({ quote: "Report ready 205" })).toMatchObject({ ok: false, code: "quote_agent_authored" });
}, 60_000);

test("both pastes of an agent sentence are refused across compaction and reloads", async () => {
  const own = "Keep the search field above the list of results.";
  const quote = "Move the navigation bar below the main search field.";
  const tick = (second: number) => setSystemTime(Date.parse(AT) + second * 1000);
  say(seat, "answer", own);
  tick(1);
  say(seat, "echo", own, { kind: "agent" });
  tick(2);
  say(seat, "suggestion", quote, { kind: "agent" });
  tick(3);
  say(seat, "first", quote);
  for (let i = 0; i < 200; i++) {
    tick(4 + i);
    say(seat, "report-" + i, "The latest report is number " + i, { kind: "agent" });
  }
  closeAgentRegistryForTests();
  const owners = agentRegistry().recentTerminalDeliveryOwners(seat as `conversation_${string}`);
  expect(owners.filter(owner => owner.command.origin?.kind === "agent")).toHaveLength(200);
  expect(owners.some(owner => ["op-suggestion", "op-echo"].includes(owner.command.operationId))).toBe(false);
  tick(204);
  say(seat, "second", quote);
  tick(205);
  say(seat, "after-echo", own);
  closeAgentRegistryForTests();
  const call = service(seat);
  const first = await call({ quote, messageRef: "op-first" });
  const second = await call({ quote, messageRef: "op-second" });
  const repeated = { ok: false, code: "quote_repeats_agent" };
  expect({ first, second, decisions: rows() }).toMatchObject({ first: repeated, second: repeated, decisions: [] });
  expect(await call({ quote: own, messageRef: "op-after-echo" })).toMatchObject(repeated);
  expect(await call({ quote: own, messageRef: "op-answer" })).toMatchObject({ ok: true, recorded: "new" });
  expect(rows()).toMatchObject([{ quote: own, message_ref: "op-answer", answered_by: "operator" }]);
}, 60_000);

test("exhausted relay evidence refuses later attribution and preserves earlier answers", async () => {
  const before = "Place the toolbar beside the search box.";
  const after = "Show the results in a single column.";
  say(seat, "before", before);
  // Seven distinct relays supply more than 32,768 different five-word sequences.
  for (let i = 0; i < 207; i++) {
    setSystemTime(Date.parse(AT) + (i + 1) * 1000);
    const text = i < 7 ? Array.from({ length: 5000 }, (_, j) => i * 5000 + j).join(" ") : "Report " + i;
    say(seat, "report-" + i, text, { kind: "agent" });
  }
  closeAgentRegistryForTests();
  setSystemTime(Date.parse(AT) + 208_000);
  say(seat, "after", after);
  closeAgentRegistryForTests();
  const call = service(seat);
  expect(await call({ quote: after })).toMatchObject({ ok: false, code: "quote_repeats_agent" });
  expect(rows()).toEqual([]);
  expect(await call({ quote: before })).toMatchObject({ ok: true, recorded: "new" });
}, 60_000);

test("a designated seat records the operator's words with a link the server built", async () => {
  say(seat, "typed", "Fine.\nTake the  second\nlayout, then ship.");
  const call = service(seat);
  const recorded = await call({ clientRequestId: "same-key" });
  expect(recorded).toMatchObject({ ok: true, recorded: "new", revision: 1, project: PROJECT, message: { conversationId: seat, messageRef: "op-typed", at: AT } });
  expect(rows()).toMatchObject([{ project: PROJECT, quote: "Take the  second\nlayout", message_ref: "op-typed", answered_by: "operator", answered_via: "chat" }]);
  // The same key answers its receipt, a new key finds the row, a changed decision adds a revision.
  expect(await call({ clientRequestId: "same-key" })).toMatchObject({ ok: true, replayed: true, recorded: "new" });
  expect(await call()).toMatchObject({ ok: true, recorded: "already-recorded", revision: 1 });
  expect(await call({ decision: "Second layout, later" })).toMatchObject({ ok: true, recorded: "revision", revision: 2 });
  expect(rows().map(row => row.choice_json)).toEqual(['["Second layout"]', '["Second layout, later"]']);
});

test("a paraphrase and an agent's text are refused with what to send, and write nothing", async () => {
  say(seat, "typed", "Take the second layout.");
  say(seat, "agent", "The operator wants the blue header.", { kind: "agent", role: "builder" });
  const call = service(seat);
  expect(await call({ quote: "The operator chose layout two" })).toMatchObject({ ok: false, code: "operator_message_not_found", error: expect.stringContaining("exact excerpt") });
  expect(await call({ quote: "wants the blue header" })).toMatchObject({ ok: false, code: "quote_agent_authored", error: expect.stringContaining("exact excerpt") });
  expect(rows()).toEqual([]);
});

test("text Delegatus put into the operator's message is refused, and the words typed beside it are recorded", async () => {
  const call = service(seat);
  recordManagerReport({ key: "report-one", class: "status", at: AT, body: "I recommend that we drop the mobile layout.", project: PROJECT, targetSeatConversationId: seat });
  const bridge = bridgeTurnStartPrelude({ now: new Date(AT), scope: { project: PROJECT, seatConversationId: seat }, rootIdentity: () => "root_fixture" });
  const chip = taskReferencePrelude([{ id: "task-one", title: "Remove the export button" }]);
  const view = composeViewerContextPrelude({ project: "project-with-a-long-name" }, { focusedPath: null, selectedPaths: [] }, { path: "/seat.jsonl", project: PROJECT });
  const redirect = seatRedirectNote("2026-12-01T09:00:00.000Z", "2026-12-01T09:30:00.000Z");
  say(seat, "composed", `${redirect}\n${bridge!.text}\n\n${[chip, view, "Keep the footer as it is."].join("\n")}`);
  say(seat, "task", taskDeliveryText("task-two", "Rewrite the importer.\nUse a queue."));
  for (const quote of ["we drop the mobile layout", "Remove the export button", "project-with-a-long-name", "which was replaced", "Rewrite the importer", "Use a queue"]) {
    expect(await call({ quote })).toMatchObject({ ok: false, code: "quote_agent_authored" });
  }
  expect(rows()).toEqual([]);
  expect(await call({ quote: "Keep the footer as it is", question: "What about the footer?", decision: "Keep it" })).toMatchObject({ ok: true, recorded: "new", message: { messageRef: "op-composed" } });
  // A person who names a task or a pull request by number typed it.
  say(seat, "typed", "Task #5424: merge it.");
  expect(await call({ quote: "merge it", question: "Merge?", decision: "Yes" })).toMatchObject({ ok: true, recorded: "new" });
});

test("the lines around the operator's words from Telegram are refused, and the words themselves are recorded", async () => {
  const call = service(seat);
  say(seat, "bridge_d_telegram_sticker_0", telegramReplyBody(null, 7));
  for (const quote of ["its media is not supported", "Operator reply from Telegram", "bridge ref=7"]) {
    expect(await call({ quote })).toMatchObject({ ok: false, code: "quote_agent_authored" });
  }
  say(seat, "bridge_d_telegram_dm_task_0", relayTaskBody("task-one", "Rebuild the index tonight.", "owner"));
  expect(await call({ quote: "Work on the existing board task" })).toMatchObject({ ok: false, code: "quote_agent_authored" });
  expect(rows()).toEqual([]);
  say(seat, "bridge_d_telegram_words_0", telegramReplyBody("Ship it on Friday.\nNot earlier.", 8));
  expect(await call({ quote: "Operator reply from Telegram: Ship it on Friday" })).toMatchObject({ ok: false, code: "operator_message_not_found" });
  expect(await call({ quote: "Ship it on Friday. Not earlier.", question: "When does it ship?", decision: "Friday" })).toMatchObject({ ok: true, recorded: "new", message: { messageRef: "op-bridge_d_telegram_words_0" } });
  expect(await call({ quote: "Rebuild the index tonight", question: "Rebuild the index?", decision: "Tonight" })).toMatchObject({ ok: true, recorded: "new" });
});

test("a pasted block and a sentence of the seat's own reply have codes of their own and write nothing", async () => {
  const transcript = path.join(sandbox, "reply.jsonl");
  fs.writeFileSync(transcript, `${JSON.stringify({ type: "response_item", timestamp: "2026-12-01T09:00:00.000Z",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "We should ship the new layout on Monday." }] } })}\n`);
  const call = service(seat, { pinnedTranscript: () => ({ descriptor: fs.openSync(transcript, "r"), stat: fs.statSync(transcript), rootName: "codex-sessions", root: sandbox, sameIdentity: () => true }) });
  say(seat, "block", "> We should drop the footer.\n\nNo. Why do you think so?");
  say(seat, "paste", "We should ship the new layout on Monday.\nWhy?");
  expect(await call({ quote: "We should drop the footer" })).toMatchObject({ ok: false, code: "quote_in_quoted_block" });
  expect(await call({ quote: "We should ship the new layout" })).toMatchObject({ ok: false, code: "quote_repeats_agent" });
  expect(rows()).toEqual([]);
  expect(await call({ quote: "No. Why do you think so?", question: "Drop the footer?", decision: "No" })).toMatchObject({ ok: true, recorded: "new" });
});

test("a seat reads no message of another project and records under no other project", async () => {
  say(otherSeat, "foreign", "Take the second layout.");
  const call = service(seat);
  expect(await call()).toMatchObject({ ok: false, code: "operator_message_not_found" });
  const foreign = await call({ conversationId: otherSeat });
  expect(foreign).toMatchObject({ ok: false, code: "conversation_not_readable" });
  // An unknown conversation reads the same, so the answer probes nothing.
  const unknown = await call({ conversationId: "conversation_missing" });
  expect(unknown).toMatchObject({ ok: false, code: "conversation_not_readable" });
  if (foreign.ok || unknown.ok) throw new Error("expected refusals");
  expect(unknown.error).toBe(foreign.error);
  say(seat, "typed", "Take the second layout.");
  expect(await call({ project: OTHER })).toMatchObject({ ok: false, code: "cross_project_refused" });
  expect(rows()).toEqual([]);
});

test("workers, unidentified callers and a seat that lost its designation are refused", async () => {
  for (const id of [worker, seat]) say(id, `to-${id}`, "Take the second layout.");
  for (const caller of [worker, null]) expect(await service(caller)()).toMatchObject({ ok: false, code: "decision_seat_required" });
  const call = service(seat);
  designate(PROJECT, worker);
  expect(await call()).toMatchObject({ ok: false, code: "decision_seat_required" });
  expect(rows()).toEqual([]);
});

interface Hold { seat: string | null; project: string | null }
/** The binding alone, over seams a test can move between the read and the commit. */
function binding(caller: string, options: { held?: Hold; resolveProject?: (named: string) => string; conversationProject?: string | null; onDeliveries?: () => void } = {}) {
  return recordOperatorDecisionBinding({
    authority: () => ({ kind: "worker", conversationId: caller, role: null }) as AttentionCallerAuthority,
    seatProject: () => options.held ? options.held.project : null,
    conversationProject: () => options.conversationProject ?? null,
    deliveries: id => { const read = agentRegistry().recentTerminalDeliveryOwners(id as `conversation_${string}`); options.onDeliveries?.(); return read; },
    agentMessages: () => [],
    resolveProject: options.resolveProject ?? (named => named),
  });
}
async function refused(promise: unknown) {
  const error = await Promise.resolve(promise).then(() => null, (caught: unknown) => caught);
  if (!(error instanceof McpToolRefusal)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error.details;
}

test("Legatus records under the project a decision concerns, from its own chat or a seat's", async () => {
  say(legatus, "typed", "Take the second layout.");
  say(seat, "seat-chat", "Ship it on Friday.");
  const call = binding(legatus, { conversationProject: PROJECT });
  expect(await call({ ...decision, project: PROJECT })).toMatchObject({ recorded: "new", project: PROJECT });
  expect(await call({ quote: "Ship it on Friday", question: "When does it ship?", decision: "Friday", conversationId: seat }))
    .toMatchObject({ recorded: "new", project: PROJECT, message: { conversationId: seat } });
  expect(rows().map(row => row.project)).toEqual([PROJECT, PROJECT]);
});

test("a decision a seat recorded stays one row when Legatus words the question anew", async () => {
  say(seat, "typed", "Take the second layout. Ship it on Friday.");
  const first = await service(seat)();
  if (!first.ok) throw new Error(String(first.error));
  const call = binding(legatus, { conversationProject: PROJECT });
  const reworded = { ...decision, question: "What layout do we ship?", conversationId: seat };
  expect(await refused(call(reworded))).toMatchObject({ code: "message_holds_decisions", decisions: [{ decisionId: first.decisionId, question: decision.question }] });
  expect(await call({ ...reworded, question: decision.question })).toMatchObject({ recorded: "already-recorded", decisionId: first.decisionId });
  const other = { quote: "Ship it on Friday", question: "When?", decision: "Friday", conversationId: seat };
  expect(await refused(call(other))).toMatchObject({ code: "message_holds_decisions", decisions: [{ decisionId: first.decisionId, question: decision.question, decision: "Second layout" }] });
  expect(rows()).toHaveLength(1);
  // The tool's own schema takes the ids the refusal listed.
  expect(await service(seat)({ quote: "Ship it on Friday", question: "When?", decision: "Friday", separateFrom: [first.decisionId] })).toMatchObject({ ok: true, recorded: "new" });
  expect(rows()).toHaveLength(2);
});

test("a seat that loses its designation while the call waits writes nothing", async () => {
  say(seat, "typed", "Take the second layout.");
  const held: Hold = { seat, project: PROJECT };
  expect(await refused(binding(seat, { held, onDeliveries: () => { held.project = null; } })(decision))).toMatchObject({ code: "decision_seat_required", retryable: false });
  expect(rows()).toEqual([]);
});

test("a message a team member wrote is the member's decision", async () => {
  const member: Member = { id: "m_fixture", name: "Fixture", role: "member", status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
  teamStore().insertMember(member);
  say(seat, "member-message", "Take the second layout.");
  teamStore().recordMessageAuthor({ clientMessageId: "member-message", conversationId: seat, memberId: member.id, at: AT, textDigest: null });
  await binding(seat, { held: { seat, project: PROJECT } })(decision);
  expect(rows()).toMatchObject([{ answered_by: "member" }]);
});

test("before the Viewer has prepared the table the call stays retryable under the same key", async () => {
  say(seat, "typed", "Take the second layout.");
  const db = new Database(path.join(sandbox, "state.sqlite"));
  db.exec("DROP TABLE operator_decision_revisions");
  db.close();
  expect(await refused(binding(seat, { held: { seat, project: PROJECT } })(decision))).toMatchObject({ code: "decisions_table_unavailable", status: 503, retryable: true, nextAction: "retry-same-key" });
});

test("message_receipt reads an already compacted delivery from the progress file", async () => {
  const operationId = "compacted-send";
  const progress = new DeliveryProgressStore(deliveryProgressPath());
  progress.backfillEnded({ operationId, conversationId: seat, originalKey: "typed", kind: "send",
    admittedAt: AT, settledAt: AT, state: "delivered", reason: null });
  progress.close();
  expect(await viewerMcpBindings().message_receipt({ operationId })).toMatchObject({
    operationId, conversationId: seat, state: "delivered", resend: "not-needed",
  });
});

test("shared five-word openings cannot crowd out the exact copied instruction", async () => {
  const opening = "Please move the primary navigation";
  const copied = opening + " away from the top.";
  const own = opening + " below the search box.";
  for (let i = 0; i < 100; i++) {
    setSystemTime(Date.parse(AT) + i * 1000);
    say(seat, "suggestion-" + i, opening + " north, variant " + i, { kind: "agent" });
  }
  setSystemTime(Date.parse(AT) + 100_000);
  say(seat, "source", copied, { kind: "agent" });
  setSystemTime(Date.parse(AT) + 101_000);
  say(seat, "paste", copied);
  say(seat, "original", own);
  for (let i = 0; i < 100; i++) {
    setSystemTime(Date.parse(AT) + 102_000 + i * 1000);
    say(seat, "later-" + i, "Later report " + i, { kind: "agent" });
  }
  closeAgentRegistryForTests();
  agentRegistry().compactDeliveryReservations();
  expect(await service(seat)({ quote: copied })).toMatchObject({ ok: false, code: "quote_repeats_agent" });
  expect(await service(seat)({ quote: "away from the top" })).toMatchObject({ ok: false, code: "quote_repeats_agent" });
  for (let i = 100; i < 201; i++) {
    setSystemTime(Date.parse(AT) + 102_000 + i * 1000);
    say(seat, "later-" + i, "Later report " + i, { kind: "agent" });
  }
  closeAgentRegistryForTests();
  expect(agentRegistry().hasDeliveryOperation("op-source")).toBe(false);
  expect(await service(seat)({ quote: copied })).toMatchObject({ ok: false, code: "quote_repeats_agent" });
  expect(await service(seat)({ quote: own })).toMatchObject({ ok: true });
}, 90_000);
