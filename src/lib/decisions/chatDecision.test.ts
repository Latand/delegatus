/* Finding the operator's message behind a quote, and the rows a chat decision
   writes: docs/design/operator-decisions-table.md §3.6. All text is synthetic. */
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import { closeStateWriterConnections } from "@/lib/state/sqliteStateStore";
import { ChatDecisionRefusal, findQuotedMessage, recordChatDecision, type AgentText, type ChatDecisionInput } from "./chatDecision";
import { at, count, decisionRows, scratchState } from "./decisions.fixture";

const roots: string[] = [];
afterEach(() => {
  closeStateWriterConnections();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type Origin = DeliveryOperationOwner["command"]["origin"];
function delivered(key: string, text: string, extra: { origin?: Origin; minute?: number; delivery?: string; state?: DeliveryOperationOwner["terminalState"]; clientMessageId?: string } = {}): DeliveryOperationOwner {
  const minute = extra.minute ?? 1;
  return { command: { operationId: `op-${key}`, origin: extra.origin ?? { kind: "operator" } }, deliveryId: extra.delivery ?? `delivery-${key}`,
    clientMessageId: extra.clientMessageId ?? `message-${key}`, evidenceText: text, terminalState: extra.state ?? "delivered",
    createdAt: at(minute), settledAt: at(minute) } as unknown as DeliveryOperationOwner;
}
function refusal(run: () => unknown): ChatDecisionRefusal {
  try { run(); } catch (error) { if (error instanceof ChatDecisionRefusal) return error; throw error; }
  throw new Error("expected a refusal");
}

test("a quote is found whatever its line breaks and spacing, and stored in the message's own characters", () => {
  const message = delivered("a", "Looks fine.\n\nTake the  second\n layout (v2.0), please.");
  const found = findQuotedMessage([message], "  Take the second layout\n(v2.0),  please. ");
  expect(found).toEqual({ messageRef: "op-a", clientMessageId: "message-a", at: at(1), quote: "Take the  second\n layout (v2.0), please.", voice: false });
  // One text in composed and decomposed letters, with a non-breaking space.
  expect(findQuotedMessage([delivered("b", "Кафе\u0301 й\u00a0меню".normalize("NFD"))], "й меню").messageRef).toBe("op-b");
  // Punctuation at an edge needs no word boundary.
  expect(findQuotedMessage([delivered("c", "ok — «so be it»!")], "«so be it»").quote).toBe("«so be it»");
});

test("a paraphrase, a changed word and a part of a word are not the operator's quote", () => {
  const messages = [delivered("a", "Take the second layout, please.")];
  for (const quote of ["The operator prefers layout two", "take the second layout", "Take the second", "Take the second lay", "ake the second layout"]) {
    if (quote === "Take the second") { expect(findQuotedMessage(messages, quote).messageRef).toBe("op-a"); continue; }
    expect(refusal(() => findQuotedMessage(messages, quote)).code).toBe("operator_message_not_found");
  }
});

test("a message of an agent, a generated form answer and an undelivered message never carry a decision", () => {
  const text = "Take the second layout.";
  const code = (owner: DeliveryOperationOwner) => refusal(() => findQuotedMessage([owner], text)).code;
  expect(code(delivered("agent", text, { origin: { kind: "agent", role: "builder" } as Origin }))).toBe("quote_agent_authored");
  expect(code(delivered("form", text, { clientMessageId: "prototype-decision:fixture" }))).toBe("form_answer_recorded");
  expect(code(delivered("lost", text, { state: "failed" }))).toBe("operator_message_not_found");
  // The operator's own message stands even when an agent repeated it.
  expect(findQuotedMessage([delivered("agent", text, { origin: { kind: "agent", role: "builder" } as Origin }), delivered("own", text, { minute: 2 })], text).messageRef).toBe("op-own");
});

test("a quote standing in several messages asks for a longer one or a candidate, and a retried send counts once", () => {
  const messages = [delivered("a", "Yes, today.", { minute: 1 }), delivered("b", "Yes, tomorrow.", { minute: 2 })];
  const refused = refusal(() => findQuotedMessage(messages, "Yes"));
  expect(refused.code).toBe("quote_ambiguous");
  expect(refused.details).toEqual({ candidates: [{ messageRef: "op-a", at: at(1) }, { messageRef: "op-b", at: at(2) }] });
  expect(findQuotedMessage(messages, "Yes", "op-b")).toMatchObject({ messageRef: "op-b", quote: "Yes" });
  expect(findQuotedMessage(messages, "Yes, today.").messageRef).toBe("op-a");
  expect(findQuotedMessage([delivered("a", "Yes.", { delivery: "one" }), delivered("b", "Yes.", { delivery: "one", minute: 2 })], "Yes.").messageRef).toBe("op-a");
});

const AGENT = { kind: "agent", role: "builder" } as Origin;
test("the operator's quote and code blocks are not their words; the words beside a block are", () => {
  const code = (text: string, quote: string) => refusal(() => findQuotedMessage([delivered("a", text)], quote)).code;
  const quoted = "> We should ship on Monday.\n\nNo. Why do you think so?";
  expect(code(quoted, "We should ship on Monday")).toBe("quote_in_quoted_block");
  expect(findQuotedMessage([delivered("a", quoted)], "No. Why do you think so?").quote).toBe("No. Why do you think so?");
  // A quote never joins the words on both sides of a block.
  expect(code("Ship\n> later\ntoday", "Ship today")).toBe("operator_message_not_found");
  for (const block of ["```\nSwitch the database.\n```", "~~~~text\nSwitch the database.\n~~~\n~~~~", "```Switch the database.```"]) {
    expect(code(`It said:\n${block}\nExplain it.`, "Switch the database")).toBe("quote_in_quoted_block");
    expect(findQuotedMessage([delivered("a", `It said:\n${block}\nExplain it.`)], "Explain it").messageRef).toBe("op-a");
  }
  expect(code("```\nSwitch the database.", "Switch the database")).toBe("quote_in_quoted_block");
  // The same words typed beside their quote are the operator's.
  expect(findQuotedMessage([delivered("a", "> Drop the old layout.\nDrop the old layout.")], "Drop the old layout").messageRef).toBe("op-a");
});

test("words an agent wrote earlier are refused unless the quote holds the operator's own answer", () => {
  const agent = delivered("agent", "I think: **we should ship** on Monday. Agreed?", { origin: AGENT });
  const find = (text: string, quote: string, others = [agent], own: AgentText[] = []) => findQuotedMessage([...others, delivered("own", text, { minute: 5 })], quote, undefined, () => own);
  const code = (...args: Parameters<typeof find>) => refusal(() => find(...args)).code;
  expect(code("We should ship on Monday.\nWhy?", "We should ship on Monday")).toBe("quote_repeats_agent");
  // A fragment of the copied sentence, and a sentence wrapped over two lines, are the same copy.
  expect(code("We should ship on Monday. Why?", "on Monday")).toBe("quote_repeats_agent");
  expect(code("We should\nship on Monday. Why?", "ship on Monday")).toBe("quote_repeats_agent");
  expect(find("Yes, we should ship on Monday.", "Yes, we should ship on Monday").quote).toBe("Yes, we should ship on Monday");
  expect(find("Yes, Monday.", "Yes, Monday").messageRef).toBe("op-own");
  // The conversation's own agent counts by its transcript, and only what it wrote before the message.
  const reply = (at: string | null): AgentText[] => [{ text: "We should ship on Monday.", at }];
  expect(code("We should ship on Monday.", "We should ship on Monday", [], reply(at(4)))).toBe("quote_repeats_agent");
  expect(code("We should ship on Monday.", "We should ship on Monday", [], reply(null))).toBe("quote_repeats_agent");
  expect(find("We should ship on Monday.", "We should ship on Monday", [], reply(at(6))).messageRef).toBe("op-own");
  expect(find("We should ship on Monday.", "We should ship on Monday", [delivered("agent", "We should ship on Monday.", { origin: AGENT, minute: 6 })]).messageRef).toBe("op-own");
});

const input = (extra: Partial<ChatDecisionInput> = {}): ChatDecisionInput => ({
  project: "project-a", conversationId: "conversation_seat", answeredBy: "operator", question: "Which layout ships?", decision: "Second layout",
  message: { messageRef: "op-a", clientMessageId: "message-a", at: at(1), quote: "Take the second layout", voice: false }, ...extra,
});

test("one message and question hold one decision: a repeat is a replay, a changed answer is a revision after the first", () => {
  const { db } = scratchState(roots);
  try {
    const first = recordChatDecision(db, input({ options: ["First layout", "Second layout"], recommendation: "First layout" }), at(2));
    expect(first).toMatchObject({ revision: 1, recorded: "new" });
    const before = decisionRows(db);
    expect(before).toMatchObject([{ decision_key: first.decisionId, project: "project-a", question: "Which layout ships?", asked_in: "conversation_seat",
      recommendation: "First layout", options_json: '[{"label":"First layout","recommended":true},{"label":"Second layout","recommended":false}]',
      source: "chat", answered_by: "operator", answered_via: "chat", outcome: "chosen", choice_json: '["Second layout"]', chose_recommended: 0,
      quote: "Take the second layout", message_ref: "op-a", answered_at: at(1) }]);

    // The same question in other letter case and spacing is the same question.
    expect(recordChatDecision(db, input({ question: " which  layout SHIPS? " }), at(3))).toEqual({ ...first, recorded: "already-recorded" });
    expect(decisionRows(db)).toEqual(before);

    expect(recordChatDecision(db, input({ decision: "Third layout" }), at(4))).toEqual({ ...first, revision: 2, recorded: "revision" });
    expect(recordChatDecision(db, input({ decision: "Third layout", comment: "Only on desktop." }), at(5))).toMatchObject({ revision: 3, recorded: "revision" });
    const rows = decisionRows(db);
    expect(rows[0]).toEqual(before[0]!);
    expect(rows.map(row => [row.choice_json, row.comment])).toEqual([['["Second layout"]', null], ['["Third layout"]', null], ['["Third layout"]', "Only on desktop."]]);
    expect(count(db, "operator_decisions")).toBe(1);

    // Another question of the same message is another decision.
    expect(recordChatDecision(db, input({ question: "When does it ship?", decision: "Today", separateFrom: [first.decisionId] }), at(6))).toMatchObject({ revision: 1, recorded: "new" });
    expect(count(db, "operator_decisions")).toBe(2);
  } finally { db.close(); }
});

const holds = (error: ChatDecisionRefusal) => [error.code, error.details];

test("one short answer to two questions is two decisions: the second is refused with the first, then stored by separateFrom", () => {
  const { db } = scratchState(roots);
  try {
    const both = { ...input().message, quote: "Yes to both" };
    const first = recordChatDecision(db, input({ message: both, question: "Merge the export change?", decision: "Yes" }), at(2));
    const before = decisionRows(db);
    const second = input({ message: both, question: "Delete the old archive?", decision: "Yes" });
    expect(holds(refusal(() => recordChatDecision(db, second, at(3))))).toEqual(["message_holds_decisions",
      { decisions: [{ decisionId: first.decisionId, question: "Merge the export change?", decision: "Yes", comment: null }] }]);
    expect(decisionRows(db)).toEqual(before);
    const named = { ...second, separateFrom: [first.decisionId] };
    const stored = recordChatDecision(db, named, at(4));
    expect(stored).toMatchObject({ question: "Delete the old archive?", recorded: "new", revision: 1 });
    expect(recordChatDecision(db, named, at(5))).toEqual({ ...stored, recorded: "already-recorded" });
    // Another wording of that call names only the first decision, so it learns of the second.
    expect(holds(refusal(() => recordChatDecision(db, { ...named, question: "Remove the archive?" }, at(6))))).toEqual(["message_holds_decisions",
      { decisions: [{ decisionId: stored.decisionId, question: "Delete the old archive?", decision: "Yes", comment: null }] }]);
    expect(count(db, "operator_decisions")).toBe(2);
  } finally { db.close(); }
});

test("a condition sent under another wording is refused, and the held question takes it as a revision", () => {
  const { db } = scratchState(roots);
  try {
    const message = { ...input().message, quote: "Yes, deploy" };
    const first = recordChatDecision(db, input({ message, question: "Deploy?", decision: "Yes" }), at(2));
    const reworded = input({ message: { ...message, quote: "Yes, deploy, only after the backup." }, question: "Do we deploy the release?", decision: "Yes", comment: "Only after the backup" });
    expect(refusal(() => recordChatDecision(db, reworded, at(3))).code).toBe("message_holds_decisions");
    expect(decisionRows(db)).toHaveLength(1);
    expect(recordChatDecision(db, { ...reworded, question: "Deploy?" }, at(4))).toEqual({ ...first, revision: 2, recorded: "revision" });
    expect(decisionRows(db).map(row => row.comment)).toEqual([null, "Only after the backup"]);
    // The refusal shows the condition the decision holds now.
    expect(refusal(() => recordChatDecision(db, reworded, at(5))).details).toEqual({ decisions: [{ decisionId: first.decisionId, question: "Deploy?", decision: "Yes", comment: "Only after the backup" }] });
    expect(count(db, "operator_decisions")).toBe(1);
  } finally { db.close(); }
});

test("a later message replaces an earlier decision without touching what was recorded", () => {
  const { db } = scratchState(roots);
  try {
    const first = recordChatDecision(db, input(), at(2));
    const before = decisionRows(db);
    const laterMessage = { messageRef: "op-b", clientMessageId: "message-b", at: at(10), quote: "Go back to the first", voice: true };
    const later = input({ decision: "First layout", message: laterMessage, replaces: first.decisionId });
    const second = recordChatDecision(db, later, at(11));
    expect(second.recorded).toBe("new");
    expect(recordChatDecision(db, later, at(12)).recorded).toBe("already-recorded");
    expect(db.query("SELECT id, superseded_by FROM operator_decisions ORDER BY asked_at").all()).toEqual([
      { id: first.decisionId, superseded_by: second.decisionId }, { id: second.decisionId, superseded_by: null }]);
    expect(decisionRows(db).filter(row => row.decision_key === first.decisionId)).toEqual(before);
    expect(decisionRows(db).find(row => row.decision_key === second.decisionId)).toMatchObject({ answered_via: "voice" });

    const code = (extra: Partial<ChatDecisionInput>) => refusal(() => recordChatDecision(db, input({ message: { ...laterMessage, messageRef: "op-c", at: at(20) }, ...extra }), at(21))).code;
    expect(code({ replaces: "chat:unknown" })).toBe("replaced_decision_not_found");
    expect(code({ replaces: second.decisionId, project: "project-b" })).toBe("replaced_decision_not_found");
    expect(code({ replaces: first.decisionId })).toBe("decision_already_replaced");
    // No cycle: a replaced decision cannot replace its successor.
    expect(refusal(() => recordChatDecision(db, input({ replaces: second.decisionId }), at(22))).code).toBe("decision_already_replaced");
    expect(refusal(() => recordChatDecision(db, input({ project: "project-b" }), at(23))).code).toBe("decision_project_fixed");
    expect(count(db, "operator_decisions")).toBe(2);
  } finally { db.close(); }
});

test("a database the Viewer has not migrated yet refuses with a code of its own", () => {
  const { db } = scratchState(roots);
  try {
    db.exec("DROP TABLE operator_decision_revisions");
    expect(refusal(() => recordChatDecision(db, input(), at(2))).code).toBe("decisions_table_unavailable");
  } finally { db.close(); }
});
