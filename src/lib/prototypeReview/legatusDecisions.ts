import { existsSync } from "node:fs";
import { statePath } from "@/lib/configDir";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import { legatusTaskForReviewSql } from "./legatusDecisionSchema";
import { legatusAdoption, legatusAnswers, legatusLogCutoff, legatusLogPage, legatusLogReadable } from "@/lib/decisions/legatusLog";
import { citedRuleForOperator } from "@/lib/memory/roleStore";
import type { PrototypeQuestion, PrototypeReviewRound } from "./types";
import { adoptedBy, legatusAuthor } from "./legatusDecisionMarks";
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

/** The round's current decision when someone other than Legatus made it, as the list draws it. */
export type LegatusDecisionCurrent = { author: "operator" | "member"; at: string; chosen: Array<{ questionId: string; labels: string[] }> };

function currentDecision(round: PrototypeReviewRound | undefined, questions: ReadonlyArray<Pick<PrototypeQuestion, "id" | "options">>): LegatusDecisionCurrent | undefined {
  const decision = round?.decision;
  const kind = decision?.decidedBy?.kind;
  if (!decision || (kind !== "operator" && kind !== "member")) return undefined;
  return { author: kind, at: decision.at, chosen: questions.map(question => ({ questionId: question.id,
    labels: (decision.answers?.find(answer => answer.questionId === question.id)?.options ?? []).flatMap(index => question.options[index]?.label ?? []) })) };
}

export function readLegatusDecisions(limit: number, before?: { at: string; reviewId: string }, now = Date.now()) {
  const db = database();
  if (!db || !legatusLogReadable(db)) return { decisions: [], nextBefore: null };
  const entries = legatusLogPage(db, legatusLogCutoff(now), before, limit + 1);
  const last = entries.length > limit ? entries[limit - 1] : null;
  // One keyed read per distinct task on the page (at most 100): the card's title and the round's current decision.
  const tasks = new Map<string, BoardTask | null>();
  const task = (id: string) => {
    if (!tasks.has(id)) { try { tasks.set(id, loadPrototypeTask(id)); } catch { tasks.set(id, null); } }
    return tasks.get(id) ?? null;
  };
  const decisions = entries.slice(0, limit).map(entry => {
    const answers = legatusAnswers(db, entry);
    const [first] = answers;
    const author = legatusAuthor(first!);
    const questions = answers.map(answer => ({ id: answer.question_id, options: JSON.parse(answer.options_json ?? "[]") as PrototypeQuestion["options"] }));
    const chosen = answers.map((answer, index) => {
      const labels = JSON.parse(answer.choice_json) as string[];
      return { questionId: answer.question_id, question: answer.question, labels,
        // Whether every option Legatus took is the one the form recommended: «Why» may say so only then.
        recommended: labels.length > 0 && labels.every(label => questions[index]!.options.some(option => option.label === label && option.recommended === true)) };
    });
    const taskId = first!.task_id;
    const owner = taskId ? task(taskId) : null;
    const round = taskId ? owner?.prototypeReviews?.find(row => row.id === entry.review_id) : findSeatRound(entry.review_id);
    const current = currentDecision(round, questions);
    const adoption = legatusAdoption(db, entry.review_id);
    const rule = author.ruleId ? citedRuleForOperator(author.ruleId, author.ruleHash) : null;
    return { id: entry.review_id, reviewId: entry.review_id, at: entry.at, project: first!.project, taskId,
      ...(owner ? { taskTitle: firstLineTitle(owner.text) } : {}), subject: first!.form_title ?? first!.question,
      decidedBy: author, chosen, ...(current ? { current } : {}),
      ...(author.via === "deadline" ? { afterDeadline: true as const } : {}),
      ...(adoption ? { mine: adoptedBy(adoption) } : {}), ...(rule ? { rule } : {}) };
  });
  return { decisions, nextBefore: last ? `${last.at}/${last.review_id}` : null };
}

/** One row of the read, as the browser receives it. */
export type LegatusDecisionRow = ReturnType<typeof readLegatusDecisions>["decisions"][number];
