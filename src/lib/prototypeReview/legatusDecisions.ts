import { existsSync } from "node:fs";
import { statePath } from "@/lib/configDir";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import { legatusTaskForReviewSql } from "./legatusDecisionSchema";
import type { PrototypeDecision, PrototypeReviewRound } from "./types";
import { legatusDecisionExtras, legatusLogCutoff } from "./legatusDecisionMarks";
import { firstLineTitle } from "@/lib/tasks/helpers";
import { loadPrototypeTask } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { findSeatRound } from "./seatRounds";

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

/** The round's current decision when someone other than Legatus made it, as the list draws it. */
export type LegatusDecisionCurrent = { author: "operator" | "member"; at: string; chosen: Array<{ questionId: string; labels: string[] }> };

function currentDecision(round: PrototypeReviewRound | undefined, questions: NonNullable<PrototypeReviewRound["questions"]>): LegatusDecisionCurrent | undefined {
  const decision = round?.decision;
  const kind = decision?.decidedBy?.kind;
  if (!decision || (kind !== "operator" && kind !== "member")) return undefined;
  return { author: kind, at: decision.at, chosen: questions.map(question => ({ questionId: question.id,
    labels: (decision.answers?.find(answer => answer.questionId === question.id)?.options ?? []).flatMap(index => question.options[index]?.label ?? []) })) };
}

export function readLegatusDecisions(limit: number, before?: { at: string; reviewId: string }, now = Date.now()) {
  const db = database();
  if (!db?.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_decision_log'").get()) return { decisions: [], nextBefore: null };
  const rows = db.query<LogRow, [string, string, string, number]>(`SELECT * FROM legatus_decision_log
    WHERE at >= ? AND (at, review_id) < (?, ?) ORDER BY at DESC, review_id DESC LIMIT ?`)
    .all(legatusLogCutoff(now), before?.at ?? "\uffff", before?.reviewId ?? "", limit + 1);
  const last = rows.length > limit ? rows[limit - 1] : null;
  // One keyed read per distinct task on the page (at most 100): the card's title and the round's current decision.
  const tasks = new Map<string, BoardTask | null>();
  const task = (id: string) => {
    if (!tasks.has(id)) { try { tasks.set(id, loadPrototypeTask(id)); } catch { tasks.set(id, null); } }
    return tasks.get(id) ?? null;
  };
  const decisions = rows.slice(0, limit).map(row => {
    const author = JSON.parse(row.author) as Extract<PrototypeDecision["decidedBy"], { kind: "legatus" }>;
    const answers = JSON.parse(row.answers) as NonNullable<PrototypeDecision["answers"]>;
    const questions = JSON.parse(row.questions) as NonNullable<PrototypeReviewRound["questions"]>;
    const chosen = questions.map(question => {
      const answer = answers.find(answer => answer.questionId === question.id)!;
      const options = answer.options.map(index => question.options[index]!);
      return { questionId: question.id, question: question.text, labels: options.map(option => option.label),
        // Whether every option Legatus took is the one the form recommended: «Why» may say so only then.
        recommended: options.length > 0 && options.every(option => option.recommended === true) };
    });
    const owner = row.task_id ? task(row.task_id) : null;
    const round = row.task_id ? owner?.prototypeReviews?.find(entry => entry.id === row.review_id) : findSeatRound(row.review_id);
    const current = currentDecision(round, questions);
    return { id: row.review_id, reviewId: row.review_id, at: row.at, project: row.project, taskId: row.task_id,
      ...(owner ? { taskTitle: firstLineTitle(owner.text) } : {}), subject: row.subject,
      decidedBy: author, chosen, ...(current ? { current } : {}), ...legatusDecisionExtras(row.review_id, author) };
  });
  return { decisions, nextBefore: last ? `${last.at}/${last.review_id}` : null };
}

/** One row of the read, as the browser receives it. */
export type LegatusDecisionRow = ReturnType<typeof readLegatusDecisions>["decisions"][number];
