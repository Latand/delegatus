/*
 * Legatus's answers as a log over the decisions table
 * (docs/design/operator-decisions-table.md §3.6 and §3.8, S3): which rows the
 * log shows, the operator's «It's mine» as an `adoption` revision, and the
 * carry-over of what only the previous release's `legatus_decision_log` and
 * `legatus_decision_marks` tables knew. Both tables stay current until S5: the
 * log by its trigger, a mark beside each adoption.
 */
import type { Database } from "bun:sqlite";
import { LEGATUS_LOG_LIMIT, LEGATUS_LOG_MAX_AGE_MS } from "@/lib/prototypeReview/legatusDecisionSchema";
import { operatorDecisionSchema } from "./schema";

/** The decision keys of one review: `form:<reviewId>/<questionId>`; '0' follows '/'. */
const ofReview = (review: string) => `d.decision_key >= 'form:' || ${review} || '/' AND d.decision_key < 'form:' || ${review} || '0'`;
/** Legatus's first answer to a waiting form; an amendment is somebody else's. */
const LEGATUS_ANSWER = "r.answered_by = 'legatus' AND r.form_revision = 1";
/** The log at a cutoff (?1): one row per form, newest first, within the bounds the log always had. */
const LOG = `WITH log(review_id, at) AS (
  SELECT d.review_id, r.answered_at FROM operator_decision_revisions r JOIN operator_decisions d ON d.id = r.decision_id
  WHERE r.answered_at >= ?1 AND ${LEGATUS_ANSWER}
  GROUP BY d.review_id, r.answered_at ORDER BY r.answered_at DESC, d.review_id DESC LIMIT ${LEGATUS_LOG_LIMIT})`;

/** The oldest answer the log shows at `now`: the read and «It's mine» share it. */
export const legatusLogCutoff = (now: number) => new Date(now - LEGATUS_LOG_MAX_AGE_MS).toISOString();

/** False until the Viewer of this release has migrated the database. */
export const legatusLogReadable = (db: Database) =>
  Boolean(db.query("SELECT 1 FROM pragma_table_info('operator_decisions') WHERE name = 'form_title'").get());

export interface LegatusLogEntry { review_id: string; at: string }
export function legatusLogPage(db: Database, cutoff: string, before: { at: string; reviewId: string } | undefined, limit: number): LegatusLogEntry[] {
  return db.query<LegatusLogEntry, [string, string, string, number]>(`${LOG} SELECT review_id, at FROM log
    WHERE (at, review_id) < (?2, ?3) ORDER BY at DESC, review_id DESC LIMIT ?4`)
    .all(cutoff, before?.at ?? "\uffff", before?.reviewId ?? "", limit);
}
export function legatusLogEntry(db: Database, cutoff: string, reviewId: string): LegatusLogEntry | null {
  return db.query<LegatusLogEntry, [string, string]>(`${LOG} SELECT review_id, at FROM log WHERE review_id = ?2`).get(cutoff, reviewId);
}

export interface LegatusAnswer {
  decision_id: string; project: string; task_id: string | null; form_title: string | null;
  question_id: string; question: string; options_json: string | null; choice_json: string;
  answered_via: string; answered_by_conversation_id: string | null; cited_rule_id: string | null; cited_rule_hash: string | null;
}
/** One row per question of a logged form, in the form's order. */
export function legatusAnswers(db: Database, entry: LegatusLogEntry): LegatusAnswer[] {
  return db.query<LegatusAnswer, [string, string]>(`SELECT d.id AS decision_id, d.project, d.task_id, d.form_title, d.question_id, d.question,
      d.options_json, r.choice_json, r.answered_via, r.answered_by_conversation_id, r.cited_rule_id, r.cited_rule_hash
    FROM operator_decisions d JOIN operator_decision_revisions r ON r.decision_id = d.id
    WHERE ${ofReview("?1")} AND r.answered_at = ?2 AND ${LEGATUS_ANSWER}
    ORDER BY d.question_index, d.rowid`).all(entry.review_id, entry.at);
}

export type Adopter = { kind: "operator" } | { kind: "member"; memberId?: string };
export interface Adoption { at: string; by: Adopter }
export function legatusAdoption(db: Database, reviewId: string): Adoption | null {
  const row = db.query<{ at: string; kind: Adopter["kind"]; memberId: string | null }, [string]>(`SELECT r.answered_at AS at, r.answered_by AS kind, r.adopted_by_member_id AS memberId
    FROM operator_decisions d JOIN operator_decision_revisions r ON r.decision_id = d.id
    WHERE ${ofReview("?1")} AND r.source = 'adoption' ORDER BY r.answered_at LIMIT 1`).get(reviewId);
  return row && { at: row.at, by: row.kind === "member" ? { kind: "member", ...(row.memberId ? { memberId: row.memberId } : {}) } : { kind: "operator" } };
}

/** Appends the adoption, one revision per question with Legatus's choice.
    Answers false when a later answer had already replaced that choice, which
    leaves nothing of Legatus's to adopt. A mark the previous release accepted
    after such an answer is a fact and is `carried` as it stands. */
export function adoptLegatusAnswer(db: Database, reviewId: string, adoption: Adoption, recordedAt: string, carried = false): boolean {
  return db.query<never, Array<string | number | null>>(`INSERT INTO operator_decision_revisions(revision_key, decision_id, source, form_revision, answered_by,
      answered_via, outcome, choice_json, chose_recommended, comment, form_comment, cited_rule_id, cited_rule_hash, answered_at, recorded_at, adopted_by_member_id)
    SELECT d.decision_key || '@adopted:' || ?2, d.id, 'adoption', NULL, ?3,
      'viewer', r.outcome, r.choice_json, r.chose_recommended, r.comment, r.form_comment, r.cited_rule_id, r.cited_rule_hash, ?2, ?4, ?5
    FROM operator_decisions d JOIN operator_decision_revisions r ON r.decision_id = d.id
    WHERE ${ofReview("?1")} AND ${LEGATUS_ANSWER} AND (?6 OR NOT EXISTS (SELECT 1 FROM operator_decision_revisions later
      WHERE later.decision_id = d.id AND later.answered_at > r.answered_at AND later.answered_at <= ?2))`)
    .run(reviewId, adoption.at, adoption.by.kind, recordedAt, adoption.by.kind === "member" ? adoption.by.memberId ?? null : null, carried ? 1 : 0).changes > 0;
}

const APPEND_ONLY = "operator_decision_revisions_append_only";

/**
 * Carries over what the previous release's tables alone knew: the form's title
 * and question order, which Legatus conversation answered and the wording it
 * cited, and the marks, also those set while it ran again after a rollback.
 * Runs inside one transaction of the startup import and adds nothing twice. The
 * append-only trigger is lifted for the fill of the new, still empty columns
 * and restored before the same commit; no recorded answer changes.
 */
export function carryLegatusLog(db: Database, recordedAt: string): void {
  db.query(`UPDATE operator_decisions SET
      form_title = (SELECT l.subject FROM legatus_decision_log l WHERE l.review_id = operator_decisions.review_id),
      question_index = (SELECT q.key FROM legatus_decision_log l, json_each(CASE WHEN json_valid(l.questions) THEN l.questions ELSE '[]' END) q
        WHERE l.review_id = operator_decisions.review_id
          AND CASE WHEN q.type = 'object' THEN json_extract(q.value, '$.id') END = operator_decisions.question_id)
    WHERE form_title IS NULL AND superseded_by IS NULL AND review_id IN (SELECT review_id FROM legatus_decision_log)`).run();
  const author = (field: string) => `(SELECT json_extract(l.author, '$.${field}') FROM operator_decisions d JOIN legatus_decision_log l ON l.review_id = d.review_id
    WHERE d.id = operator_decision_revisions.decision_id AND l.at = operator_decision_revisions.answered_at AND json_valid(l.author))`;
  const unattributed = `answered_by = 'legatus' AND answered_by_conversation_id IS NULL AND ${author("conversationId")} IS NOT NULL`;
  if (db.query(`SELECT 1 FROM operator_decision_revisions WHERE ${unattributed} LIMIT 1`).get()) {
    db.exec(`DROP TRIGGER ${APPEND_ONLY}`);
    db.exec(`UPDATE operator_decision_revisions SET answered_by_conversation_id = ${author("conversationId")}, cited_rule_hash = ${author("ruleHash")}
      WHERE ${unattributed}`);
    db.exec(operatorDecisionSchema.find(sql => sql.includes(APPEND_ONLY))!);
  }
  for (const mark of db.query<{ review_id: string; at: string; by: string | null; memberId: string | null }, []>(`SELECT review_id, mine_at AS at,
      CASE WHEN json_valid(mine_by) THEN json_extract(mine_by, '$.kind') END AS by,
      CASE WHEN json_valid(mine_by) THEN json_extract(mine_by, '$.memberId') END AS memberId FROM legatus_decision_marks`).all()) {
    if (legatusAdoption(db, mark.review_id)) continue;
    const by: Adopter = mark.by === "member" ? { kind: "member", ...(mark.memberId ? { memberId: mark.memberId } : {}) } : { kind: "operator" };
    adoptLegatusAnswer(db, mark.review_id, { at: mark.at, by }, recordedAt, true);
  }
}
