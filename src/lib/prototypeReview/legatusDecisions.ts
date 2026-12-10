import { existsSync } from "node:fs";
import { statePath } from "@/lib/configDir";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import { legatusTaskForReviewSql } from "./legatusDecisionSchema";
import type { PrototypeDecision, PrototypeReviewRound } from "./types";
import { legatusDecisionExtras, legatusLogCutoff } from "./legatusDecisionMarks";

function database() {
  const file = statePath("state.sqlite");
  return existsSync(file) ? sharedStateReadonlyDatabase(file) : null;
}

/** Only installation-local task rounds live at this path, distinct from replicas. */
export function legatusReviewTask(reviewId: string): string | null {
  const rows = database()?.query<{ taskId: string }, [string]>(legatusTaskForReviewSql).all(reviewId);
  return rows?.length === 1 ? rows[0]!.taskId : null;
}

/** Older decided rounds predate the latest-round index. Prefer the keyed
 * waiting episode when retained, then consult the stored local history. */
export function historicalReviewTask(reviewId: string): string | null {
  const db = database();
  if (!db) return null;
  const episode = db.query<{ task_id: string | null }, [string]>("SELECT task_id FROM seat_agenda WHERE id = ?")
    .get(`legatus-question:${reviewId}`);
  if (episode?.task_id) return episode.task_id;
  const rows = db.query<{ taskId: string }, [string]>(`SELECT substr(row_key, 3) AS taskId
    FROM state_rows WHERE collection = 'tasks' AND substr(row_key, 1, 2) = 't:'
    AND EXISTS (SELECT 1 FROM json_each(value_json, '$.prototypeReviews') AS r WHERE json_extract(r.value, '$.id') = ?)
    LIMIT 2`).all(reviewId);
  return rows.length === 1 ? rows[0]!.taskId : null;
}

interface LogRow {
  at: string;
  review_id: string;
  task_id: string | null;
  project: string;
  subject: string;
  author: string;
  answers: string;
  questions: string;
}

export function readLegatusDecisions(limit: number, before?: { at: string; reviewId: string }, now = Date.now()) {
  const db = database();
  if (!db?.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_decision_log'").get()) return { decisions: [], nextBefore: null };
  const rows = db.query<LogRow, [string, string, string, number]>(`SELECT * FROM legatus_decision_log
    WHERE at >= ? AND (at, review_id) < (?, ?) ORDER BY at DESC, review_id DESC LIMIT ?`)
    .all(legatusLogCutoff(now), before?.at ?? "\uffff", before?.reviewId ?? "", limit + 1);
  const last = rows.length > limit ? rows[limit - 1] : null;
  const decisions = rows.slice(0, limit).map(row => {
    const author = JSON.parse(row.author) as Extract<PrototypeDecision["decidedBy"], { kind: "legatus" }>;
    const answers = JSON.parse(row.answers) as NonNullable<PrototypeDecision["answers"]>;
    const questions = JSON.parse(row.questions) as NonNullable<PrototypeReviewRound["questions"]>;
    const chosen = questions.map(question => {
      const answer = answers.find(answer => answer.questionId === question.id)!;
      return { questionId: question.id, question: question.text, labels: answer.options.map(index => question.options[index]!.label) };
    });
    return { id: row.review_id, reviewId: row.review_id, at: row.at, project: row.project, taskId: row.task_id, subject: row.subject,
      decidedBy: author, chosen, ...legatusDecisionExtras(row.review_id, author) };
  });
  return { decisions, nextBefore: last ? `${last.at}/${last.review_id}` : null };
}
