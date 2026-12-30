import { existsSync } from "node:fs";
import { statePath } from "@/lib/configDir";
import { adoptLegatusAnswer, legatusAdoption, legatusAnswers, legatusLogCutoff, legatusLogEntry, legatusLogReadable, type LegatusAnswer } from "@/lib/decisions/legatusLog";
import { keepRuleForOperator } from "@/lib/memory/roleStore";
import { stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import type { PrototypeDecision } from "./types";

/*
 * «It's mine» on a Legatus decision (build plan, slice 5). The operator adopts
 * one of Legatus's decisions: Legatus's answer keeps Legatus as its author, an
 * `adoption` revision after it records who adopted it and when, and the rule
 * the decision cited is kept for the operator (`keptByOperatorAt`), so
 * curation never drops it.
 */

export type LegatusMarkActor = { kind: "operator" } | { kind: "member"; memberId: string };
export type LegatusAuthor = Extract<NonNullable<PrototypeDecision["decidedBy"]>, { kind: "legatus" }>;

/** The author as the round recorded it. The conversation is empty only for an answer the startup import has not completed yet. */
export function legatusAuthor(answer: LegatusAnswer): LegatusAuthor {
  return { kind: "legatus", conversationId: answer.answered_by_conversation_id ?? "",
    ...(answer.cited_rule_id ? { ruleId: answer.cited_rule_id } : {}), ...(answer.cited_rule_hash ? { ruleHash: answer.cited_rule_hash } : {}),
    ...(answer.answered_via === "deadline" ? { via: "deadline" as const } : {}) };
}

export class LegatusDecisionNotFound extends Error {}
/** Someone answered the form again after Legatus, so its choice no longer stands. */
export class LegatusDecisionReplaced extends Error {}

/** Mark one logged decision as the operator's. A repeated mark answers the first one unchanged. */
export async function markLegatusDecisionMine(reviewId: string, authorize: () => LegatusMarkActor) {
  const file = statePath("state.sqlite");
  if (!existsSync(file)) throw new LegatusDecisionNotFound("no such Legatus decision");
  const marked = await stateTransactionAsync(file, "legatus-decision-marks", db => {
    const by = authorize();
    const now = new Date().toISOString();
    // The read's window: a decision the log no longer shows cannot be adopted.
    const entry = legatusLogReadable(db) ? legatusLogEntry(db, legatusLogCutoff(Date.parse(now)), reviewId) : null;
    if (!entry) return null;
    if (!legatusAdoption(db, reviewId) && !adoptLegatusAnswer(db, reviewId, { at: now, by }, now)) {
      throw new LegatusDecisionReplaced("this decision was answered again after Legatus");
    }
    const mine = legatusAdoption(db, reviewId)!;
    // Until S5 the previous release finds the mark where it looks after a rollback.
    db.query("INSERT INTO legatus_decision_marks(review_id, mine_at, mine_by) VALUES (?, ?, ?) ON CONFLICT(review_id) DO NOTHING").run(reviewId, mine.at, JSON.stringify(mine.by));
    return { author: legatusAuthor(legatusAnswers(db, entry)[0]!), mine };
  });
  if (!marked) throw new LegatusDecisionNotFound("no such Legatus decision");
  const kept = marked.author.ruleId ? keepRuleForOperator(marked.author.ruleId, marked.mine.at) : null;
  return { id: reviewId, decidedBy: marked.author, mine: marked.mine, ...(marked.author.ruleId ? { rule: { id: marked.author.ruleId, kept: !!kept } } : {}) };
}
