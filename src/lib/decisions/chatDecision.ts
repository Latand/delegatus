/*
 * A decision the operator gave in chat (docs/design/operator-decisions-table.md
 * §3.6). The caller sends the operator's exact words; the message they stand
 * in, its author and its time come from the recipient's delivery records,
 * whose origin the server stamped at admission. One message and question are
 * one decision: the same decision again changes nothing, another decision
 * appends a revision.
 */
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { canonicalProject } from "@/lib/projects/aliases";
import { isOperatorMessage } from "./operatorMessage";

export class ChatDecisionRefusal extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) { super(message); }
}

export interface ChatMessage { messageRef: string; clientMessageId: string; at: string; quote: string; voice: boolean }

const plain = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();

/** Finds the quote as whole words, whatever the whitespace between them, and
    answers with the message's own characters. */
function quoteFinder(quote: string): (text: string) => string | null {
  const words = plain(quote).split(" ").map(word => word.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&")).join("\\s+");
  const edge = (side: "<!" | "!", char: string | undefined) => char && /[\p{L}\p{N}]/u.test(char) ? `(?${side}[\\p{L}\\p{N}])` : "";
  const characters = [...plain(quote)];
  const pattern = new RegExp(`${edge("<!", characters[0])}${words}${edge("!", characters.at(-1))}`, "u");
  return text => pattern.exec(text.normalize("NFC"))?.[0] ?? null;
}

const SEND = "Send quote as an exact excerpt copied from a message the operator wrote";

/** The one operator message the quote stands in, among a conversation's deliveries. */
export function findQuotedMessage(deliveries: readonly DeliveryOperationOwner[], quote: string, messageRef?: string): ChatMessage {
  const find = quoteFinder(quote);
  const holding = deliveries.filter(owner => (!messageRef || owner.command.operationId === messageRef) && find(owner.evidenceText ?? "") !== null);
  // A retried send keeps its delivery: the first delivered attempt stands for it.
  const messages = new Map<string, ChatMessage>();
  for (const owner of holding.filter(isOperatorMessage).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.command.operationId.localeCompare(b.command.operationId))) {
    if (!messages.has(owner.deliveryId)) messages.set(owner.deliveryId, { messageRef: owner.command.operationId, clientMessageId: owner.clientMessageId!,
      at: owner.settledAt, quote: find(owner.evidenceText)!, voice: owner.command.origin?.channel === "voice-delegatus" });
  }
  if (messages.size === 1) return [...messages.values()][0]!;
  if (messages.size > 1) {
    throw new ChatDecisionRefusal("quote_ambiguous", "several operator messages contain that quote; send a longer quote, or messageRef with the one you mean from candidates",
      { candidates: [...messages.values()].slice(-10).map(message => ({ messageRef: message.messageRef, at: message.at })) });
  }
  if (holding.some(owner => owner.clientMessageId?.startsWith(seatMessageKeys.decision))) {
    throw new ChatDecisionRefusal("form_answer_recorded", "that text is a form answer, which Delegatus already recorded; record only decisions the operator wrote in chat");
  }
  if (holding.some(owner => owner.command.origin?.kind !== "operator")) {
    throw new ChatDecisionRefusal("quote_agent_authored", `that quote stands in a message an agent or Delegatus wrote. ${SEND}; when they wrote it in another conversation you may read, add its conversationId`);
  }
  throw new ChatDecisionRefusal("operator_message_not_found", `no recent operator message in this conversation contains that quote; a paraphrase or your own words do not count. ${SEND}, or its conversationId when they wrote it elsewhere`);
}

export interface ChatDecisionInput {
  project: string; conversationId: string; message: ChatMessage; answeredBy: "operator" | "member";
  question: string; decision: string; options?: readonly string[]; recommendation?: string; comment?: string;
  /** An earlier decision this one replaces, by its id. */
  replaces?: string;
}
export interface ChatDecisionRecord { decisionId: string; revision: number; recorded: "new" | "revision" | "already-recorded" }

interface Head { id: string; project: string; superseded_by: string | null }
const head = (db: Database, id: string) => db.query<Head, [string]>("SELECT id, project, superseded_by FROM operator_decisions WHERE id = ?").get(id);

/** One state transaction's work: the decision, its next revision and the replaced decision's pointer. */
export function recordChatDecision(db: Database, input: ChatDecisionInput, recordedAt: string): ChatDecisionRecord {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'operator_decision_revisions'").get()) {
    throw new ChatDecisionRefusal("decisions_table_unavailable", "Delegatus has not prepared the decisions table yet; retry shortly");
  }
  const { message } = input;
  const question = plain(input.question), decision = plain(input.decision), comment = input.comment?.trim() || null;
  const recommendation = input.recommendation ? plain(input.recommendation) : null;
  const options = input.options?.map(plain) ?? [];
  const id = `chat:${message.messageRef}#${createHash("sha256").update(question.toLowerCase()).digest("hex").slice(0, 16)}`;

  const held = head(db, id);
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
  const same = latest?.choice === choice && latest.comment === comment;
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
  return { decisionId: id, revision, recorded: same ? "already-recorded" : held ? "revision" : "new" };
}
