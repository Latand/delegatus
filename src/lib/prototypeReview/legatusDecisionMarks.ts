import { existsSync } from "node:fs";
import { statePath } from "@/lib/configDir";
import { citedRuleForOperator, keepRuleForOperator } from "@/lib/memory/roleStore";
import { sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import type { PrototypeDecision } from "./types";

/*
 * «It's mine» on a Legatus decision (build plan, slice 5). The operator adopts
 * one of Legatus's decisions: the log row keeps Legatus as its author, a mark
 * beside it records who adopted it and when, and the rule the decision cited
 * is kept for the operator (`keptByOperatorAt`), so curation never drops it.
 */

export type LegatusMarkActor = { kind: "operator" } | { kind: "member"; memberId: string };
type LegatusAuthor = Extract<NonNullable<PrototypeDecision["decidedBy"]>, { kind: "legatus" }>;

function readable() {
  const file = statePath("state.sqlite");
  if (!existsSync(file)) return null;
  const db = sharedStateReadonlyDatabase(file);
  return db.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_decision_marks'").get() ? db : null;
}

/** What a log row adds to Legatus's own record: the deadline marker, the operator's adoption and the cited rule's words. */
export function legatusDecisionExtras(reviewId: string, author: LegatusAuthor) {
  const mark = readable()?.query<{ mine_at: string; mine_by: string }, [string]>("SELECT mine_at, mine_by FROM legatus_decision_marks WHERE review_id = ?").get(reviewId);
  const rule = author.ruleId ? citedRuleForOperator(author.ruleId) : null;
  return {
    ...(author.via === "deadline" ? { afterDeadline: true as const } : {}),
    ...(mark ? { mine: { at: mark.mine_at, by: JSON.parse(mark.mine_by) as LegatusMarkActor } } : {}),
    ...(rule ? { rule } : {}),
  };
}

export class LegatusDecisionNotFound extends Error {}

/** Mark one logged decision as the operator's. A repeated mark answers the first one unchanged. */
export async function markLegatusDecisionMine(reviewId: string, by: LegatusMarkActor, now = new Date().toISOString()) {
  const file = statePath("state.sqlite");
  if (!existsSync(file)) throw new LegatusDecisionNotFound("no such Legatus decision");
  const marked = await stateTransactionAsync(file, "legatus-decision-marks", db => {
    const row = db.query<{ author: string }, [string]>("SELECT author FROM legatus_decision_log WHERE review_id = ?").get(reviewId);
    if (!row) return null;
    db.query("INSERT INTO legatus_decision_marks(review_id, mine_at, mine_by) VALUES (?, ?, ?) ON CONFLICT(review_id) DO NOTHING").run(reviewId, now, JSON.stringify(by));
    // The log trims itself; its marks follow it.
    db.exec("DELETE FROM legatus_decision_marks WHERE review_id NOT IN (SELECT review_id FROM legatus_decision_log)");
    const mark = db.query<{ mine_at: string; mine_by: string }, [string]>("SELECT mine_at, mine_by FROM legatus_decision_marks WHERE review_id = ?").get(reviewId)!;
    return { author: JSON.parse(row.author) as LegatusAuthor, mine: { at: mark.mine_at, by: JSON.parse(mark.mine_by) as LegatusMarkActor } };
  });
  if (!marked) throw new LegatusDecisionNotFound("no such Legatus decision");
  const kept = marked.author.ruleId ? keepRuleForOperator(marked.author.ruleId, marked.mine.at) : null;
  return { id: reviewId, decidedBy: marked.author, mine: marked.mine, ...(marked.author.ruleId ? { rule: { id: marked.author.ruleId, kept: !!kept } } : {}) };
}
