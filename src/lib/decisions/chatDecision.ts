/*
 * A decision the operator gave in chat (docs/design/operator-decisions-table.md
 * §3.6). The caller sends the operator's exact words; the message they stand
 * in, its author and its time come from the recipient's delivery records,
 * whose origin the server stamped at admission. Only words the operator typed
 * count. One message and question are one decision: the same decision again
 * changes nothing, another decision appends a revision. A question worded
 * anew meets the decisions the message already holds.
 */
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { canonicalProject } from "@/lib/projects/aliases";
import { isOperatorMessage } from "./operatorMessage";
import { copyCandidates, holdsCopy, messageParts, type MessagePart } from "./operatorWords";

export class ChatDecisionRefusal extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) { super(message); }
}

export interface ChatMessage { messageRef: string; clientMessageId: string; at: string; quote: string; voice: boolean; /** The whole message the quote stands in. */ text: string }
/** Something an agent wrote in the conversation; without a time it may precede any message. */
export interface AgentText { text: string; at: string | null }

const plain = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();

/** Finds the quote as whole words, whatever the whitespace between them: every
    place it stands, in the message's own characters. */
function quoteFinder(quote: string): (text: string) => Array<{ at: number; quote: string }> {
  const words = plain(quote).split(" ").map(word => word.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&")).join("\\s+");
  const edge = (side: "<!" | "!", char: string | undefined) => char && /[\p{L}\p{N}]/u.test(char) ? `(?${side}[\\p{L}\\p{N}])` : "";
  const characters = [...plain(quote)];
  const pattern = new RegExp(`${edge("<!", characters[0])}${words}${edge("!", characters.at(-1))}`, "gu");
  return text => [...text.normalize("NFC").matchAll(pattern)].map(match => ({ at: match.index, quote: match[0] }));
}

const SEND = "Send quote as an exact excerpt copied from a message the operator wrote";

/** The one operator message whose typed words hold the quote, among a
    conversation's deliveries. `agentMessages` reads what the conversation's own
    agent wrote; it is asked only when the quote is long enough to be a copy. */
export function findQuotedMessage(deliveries: readonly DeliveryOperationOwner[], quote: string, messageRef?: string,
  agentMessages: () => readonly AgentText[] = () => []): ChatMessage {
  const find = quoteFinder(quote);
  const considered = deliveries.filter(owner => !messageRef || owner.command.operationId === messageRef);
  let agentTexts: AgentText[] | null = null;
  const copied = (part: MessagePart, found: { at: number; quote: string }, writtenAt: string) => {
    const candidates = copyCandidates(part.text, found.at, found.quote);
    if (!candidates.length) return false;
    agentTexts ??= [...deliveries.filter(owner => owner.command.origin?.kind !== "operator").map(owner => ({ text: owner.evidenceText ?? "", at: owner.createdAt })), ...agentMessages()];
    // What an agent wrote later repeats the operator, not the other way round.
    return agentTexts.some(agent => (agent.at === null || Date.parse(agent.at) <= Date.parse(writtenAt)) && holdsCopy(agent.text, candidates));
  };
  // A retried send keeps its delivery: the first delivered attempt stands for it.
  const messages = new Map<string, ChatMessage>();
  const elsewhere = new Set<"copied" | "marked" | "composed">();
  for (const owner of considered.filter(isOperatorMessage).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.command.operationId.localeCompare(b.command.operationId))) {
    if (messages.has(owner.deliveryId)) continue;
    for (const part of messageParts(owner.evidenceText)) {
      const places = find(part.text);
      if (part.kind !== "typed") { if (places.length) elsewhere.add(part.kind); continue; }
      const own = places.find(place => !copied(part, place, owner.createdAt));
      if (!own) { if (places.length) elsewhere.add("copied"); continue; }
      messages.set(owner.deliveryId, { messageRef: owner.command.operationId, clientMessageId: owner.clientMessageId!,
        at: owner.settledAt, quote: own.quote, voice: owner.command.origin?.channel === "voice-delegatus", text: owner.evidenceText.normalize("NFC") });
      break;
    }
  }
  if (messages.size === 1) return [...messages.values()][0]!;
  if (messages.size > 1) {
    throw new ChatDecisionRefusal("quote_ambiguous", "several operator messages contain that quote; send a longer quote, or messageRef with the one you mean from candidates",
      { candidates: [...messages.values()].slice(-10).map(message => ({ messageRef: message.messageRef, at: message.at })) });
  }
  if (elsewhere.has("marked")) {
    throw new ChatDecisionRefusal("quote_in_quoted_block", "that text stands in a quote or code block of the operator's message, which they pasted; quote the words they wrote beside it");
  }
  if (elsewhere.has("copied")) {
    throw new ChatDecisionRefusal("quote_repeats_agent", "those are words an agent wrote earlier in this conversation, which the operator's message repeats; send a longer quote that holds the operator's own answer to them, or ask the operator to answer in their own words");
  }
  const holding = considered.filter(owner => find(owner.evidenceText ?? "").length);
  if (holding.some(owner => owner.clientMessageId?.startsWith(seatMessageKeys.decision))) {
    throw new ChatDecisionRefusal("form_answer_recorded", "that text is a form answer, which Delegatus already recorded; record only decisions the operator wrote in chat");
  }
  if (elsewhere.has("composed") || holding.some(owner => owner.command.origin?.kind !== "operator")) {
    throw new ChatDecisionRefusal("quote_agent_authored", `that quote stands in text an agent or Delegatus wrote. ${SEND}; when they wrote it in another conversation you may read, add its conversationId`);
  }
  throw new ChatDecisionRefusal("operator_message_not_found", `no recent operator message in this conversation contains that quote; a paraphrase or your own words do not count. ${SEND}, or its conversationId when they wrote it elsewhere`);
}

export interface ChatDecisionInput {
  project: string; conversationId: string; message: ChatMessage; answeredBy: "operator" | "member";
  question: string; decision: string; options?: readonly string[]; recommendation?: string; comment?: string;
  /** An earlier decision this one replaces, by its id. */
  replaces?: string;
  /** Decisions of the same message, by id, that the caller says are other decisions. */
  separateFrom?: readonly string[];
}
export interface ChatDecisionRecord { decisionId: string; question: string; revision: number; recorded: "new" | "revision" | "already-recorded" }

interface Head { id: string; project: string; question: string; superseded_by: string | null }
const head = (db: Database, id: string) => db.query<Head, [string]>("SELECT id, project, question, superseded_by FROM operator_decisions WHERE id = ?").get(id);

/** Whether two excerpts of one message share any of its characters. */
function overlap(text: string, left: string, right: string): boolean {
  const places = (quote: string) => { const found: number[] = []; for (let at = text.indexOf(quote); quote && at >= 0; at = text.indexOf(quote, at + 1)) found.push(at); return found; };
  const others = places(right);
  return places(left).some(at => others.some(other => at < other + right.length && other < at + left.length));
}

/** The decision this message already holds under another wording of the
    question. Anything else it holds is for the caller to tell apart: each
    agent words the question itself, so only the choice and the words prove
    that two calls mean one decision. */
function sameDecision(db: Database, input: ChatDecisionInput, decision: string): Head | null {
  const held = db.query<Head & { choice: string; quote: string }, [string]>(`SELECT d.id, d.project, d.question, d.superseded_by, r.choice_json AS choice, r.quote
    FROM operator_decisions d JOIN operator_decision_revisions r ON r.revision_key =
      (SELECT revision_key FROM operator_decision_revisions WHERE decision_id = d.id ORDER BY revision_key DESC LIMIT 1)
    WHERE d.id >= 'chat:' || ?1 || '#' AND d.id < 'chat:' || ?1 || '$' ORDER BY d.rowid`).all(input.message.messageRef)
    .filter(row => !input.separateFrom?.includes(row.id)).map(row => ({ ...row, choice: (JSON.parse(row.choice) as string[]).join(", ") }));
  const same = held.find(row => row.choice.toLowerCase() === decision.toLowerCase() && overlap(input.message.text, row.quote, input.message.quote));
  if (same || !held.length) return same ?? null;
  throw new ChatDecisionRefusal("message_holds_decisions", "this message already holds the decisions listed. For one of them, call again with its question word for word; for another decision the operator made in the same message, name the listed ids in separateFrom",
    { decisions: held.map(row => ({ decisionId: row.id, question: row.question, decision: row.choice })) });
}

/** One state transaction's work: the decision, its next revision and the replaced decision's pointer. */
export function recordChatDecision(db: Database, input: ChatDecisionInput, recordedAt: string): ChatDecisionRecord {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'operator_decision_revisions'").get()) {
    throw new ChatDecisionRefusal("decisions_table_unavailable", "Delegatus has not prepared the decisions table yet; retry shortly");
  }
  const { message } = input;
  const question = plain(input.question), decision = plain(input.decision), comment = input.comment?.trim() || null;
  const recommendation = input.recommendation ? plain(input.recommendation) : null;
  const options = input.options?.map(plain) ?? [];
  const asked = `chat:${message.messageRef}#${createHash("sha256").update(question.toLowerCase()).digest("hex").slice(0, 16)}`;

  const exact = head(db, asked);
  const reworded = exact ? null : sameDecision(db, input, decision);
  const held = exact ?? reworded, id = held?.id ?? asked;
  if (held && canonicalProject(held.project) !== canonicalProject(input.project)) {
    throw new ChatDecisionRefusal("decision_project_fixed", "this message and question are already recorded under another project; a recorded decision keeps its project");
  }
  if (input.replaces) {
    const replaced = input.replaces === id ? null : head(db, input.replaces);
    if (!replaced || canonicalProject(replaced.project) !== canonicalProject(input.project)) {
      throw new ChatDecisionRefusal("replaced_decision_not_found", "replaces must be the decisionId of another decision of the same project");
    }
    // A decision that is itself replaced cannot replace another: a cycle would hide both.
    if (held?.superseded_by || (replaced.superseded_by && replaced.superseded_by !== id)) {
      throw new ChatDecisionRefusal("decision_already_replaced", "a later decision already replaced one of these two; replaces takes the newest one");
    }
  }

  if (!held) {
    db.query(`INSERT INTO operator_decisions(id, decision_key, kind, project, question, options_json, recommendation, asked_in, asked_at)
      VALUES (?1, ?1, 'chat', ?2, ?3, ?4, ?5, ?6, ?7)`).run(id, input.project, question,
      options.length ? JSON.stringify(options.map(label => ({ label, recommended: label === recommendation }))) : null, recommendation, input.conversationId, message.at);
  }
  const latest = db.query<{ choice: string; comment: string | null; n: number }, [string]>(`SELECT choice_json AS choice, comment,
      (SELECT count(*) FROM operator_decision_revisions WHERE decision_id = ?1) AS n
    FROM operator_decision_revisions WHERE decision_id = ?1 ORDER BY revision_key DESC LIMIT 1`).get(id);
  const choice = JSON.stringify([decision]);
  // Another wording adds nothing to the decision it found; its own question, repeated, does.
  const same = reworded !== null || latest?.choice === choice && latest.comment === comment;
  const revision = (latest?.n ?? 0) + (same ? 0 : 1);
  if (!same) {
    // The revisions of one message share its time; the padded number orders them.
    db.query(`INSERT INTO operator_decision_revisions(revision_key, decision_id, source, answered_by, answered_via, outcome, choice_json,
        chose_recommended, comment, quote, message_ref, message_conversation_id, answered_at, recorded_at)
      VALUES (?1, ?2, 'chat', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`).run(
      `${id}@${message.at}#${String(revision).padStart(4, "0")}`, id, input.answeredBy, message.voice ? "voice" : "chat",
      options.length && !options.includes(decision) ? "other" : "chosen", choice,
      // Free words that match no named label say nothing about the recommendation.
      recommendation === null ? null : decision === recommendation ? 1 : options.includes(decision) ? 0 : null,
      comment, message.quote, message.messageRef, input.conversationId, message.at, recordedAt);
  }
  if (input.replaces) db.query("UPDATE operator_decisions SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL").run(id, input.replaces);
  return { decisionId: id, question: held?.question ?? question, revision, recorded: same ? "already-recorded" : held ? "revision" : "new" };
}
