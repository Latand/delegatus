import { existsSync } from "node:fs";
import { statePath } from "@/lib/configDir";
import { citedRuleForOperator, keepRuleForOperator } from "@/lib/memory/roleStore";
import { sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { LEGATUS_LOG_MAX_AGE_MS } from "./legatusDecisionSchema";
import type { Database } from "bun:sqlite";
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
  const rule = author.ruleId ? citedRuleForOperator(author.ruleId, author.ruleHash) : null;
  return {
    ...(author.via === "deadline" ? { afterDeadline: true as const } : {}),
    ...(mark ? { mine: { at: mark.mine_at, by: JSON.parse(mark.mine_by) as LegatusMarkActor } } : {}),
    ...(rule ? { rule } : {}),
  };
}

export class LegatusDecisionNotFound extends Error {}

/** The oldest instant a log row may carry at `now`: the read and «It's mine» share it. */
export const legatusLogCutoff = (now: number) => new Date(now - LEGATUS_LOG_MAX_AGE_MS).toISOString();

const EXPIRED_SQL = "SELECT 1 FROM legatus_decision_log WHERE at < ? LIMIT 1";
const ORPHAN_SQL = "SELECT 1 FROM legatus_decision_marks WHERE review_id NOT IN (SELECT review_id FROM legatus_decision_log) LIMIT 1";
function pruneWithin(db: Database, cutoff: string): void {
  db.query("DELETE FROM legatus_decision_log WHERE at < ?").run(cutoff);
  db.exec("DELETE FROM legatus_decision_marks WHERE review_id NOT IN (SELECT review_id FROM legatus_decision_log)");
}

/**
 * Drop log rows past 90 days and the marks they leave behind. A new decision
 * trims the log in its own trigger; this covers a quiet installation, where no
 * decision comes. It reads first (one indexed seek) and writes only when
 * something expired. Answers whether it wrote.
 */
export async function pruneLegatusDecisionLog(now = Date.now()): Promise<boolean> {
  const db = readable();
  const cutoff = legatusLogCutoff(now);
  if (!db?.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_decision_log'").get()) return false;
  if (!db.query(EXPIRED_SQL).get(cutoff) && !db.query(ORPHAN_SQL).get()) return false;
  await stateTransactionAsync(statePath("state.sqlite"), "legatus-decision-marks", write => pruneWithin(write, cutoff));
  return true;
}

/** Mark one logged decision as the operator's. A repeated mark answers the first one unchanged. */
export async function markLegatusDecisionMine(reviewId: string, authorize: () => LegatusMarkActor) {
  const file = statePath("state.sqlite");
  if (!existsSync(file)) throw new LegatusDecisionNotFound("no such Legatus decision");
  const marked = await stateTransactionAsync(file, "legatus-decision-marks", db => {
    const by = authorize();
    const now = new Date().toISOString();
    // The read's window: a row the log no longer shows cannot be adopted, and leaves now with its mark.
    pruneWithin(db, legatusLogCutoff(Date.parse(now)));
    const row = db.query<{ author: string }, [string]>("SELECT author FROM legatus_decision_log WHERE review_id = ?").get(reviewId);
    if (!row) return null;
    db.query("INSERT INTO legatus_decision_marks(review_id, mine_at, mine_by) VALUES (?, ?, ?) ON CONFLICT(review_id) DO NOTHING").run(reviewId, now, JSON.stringify(by));
    const mark = db.query<{ mine_at: string; mine_by: string }, [string]>("SELECT mine_at, mine_by FROM legatus_decision_marks WHERE review_id = ?").get(reviewId)!;
    return { author: JSON.parse(row.author) as LegatusAuthor, mine: { at: mark.mine_at, by: JSON.parse(mark.mine_by) as LegatusMarkActor } };
  });
  if (!marked) throw new LegatusDecisionNotFound("no such Legatus decision");
  const kept = marked.author.ruleId ? keepRuleForOperator(marked.author.ruleId, marked.mine.at) : null;
  return { id: reviewId, decidedBy: marked.author, mine: marked.mine, ...(marked.author.ruleId ? { rule: { id: marked.author.ruleId, kept: !!kept } } : {}) };
}
