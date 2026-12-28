import type { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { loadPipelinesForTask } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import type { BoardTask } from "@/lib/tasks/types";
import { existingTeamStore } from "@/lib/team/store";
import { decisionRowsSql, revisionRowsSql } from "./schema";

type Author = "operator" | "legatus" | "member" | "seat" | "agent";
interface Place { pipelineId?: string; stageId?: string; attempt?: number }
interface Answer extends Place {
  question: string;
  choice: string;
  author: Author;
  at: string;
}
export type TaskDecision = Answer & (
  | { kind: "stage"; answer: string }
  | { kind: "form"; reviewId: string; questionId: string; revision: number | null;
      options: string[]; outcome: string; comment: string | null; memberName?: string }
);

type FormRow = {
  review_id: string; question_id: string; question: string; options_json: string;
  form_revision: number | null; answered_by: Author; answered_at: string; outcome: string;
  member_id: string | null; choice_json: string; comment: string | null; form_comment: string | null;
};

// Replay the same projection for rounds whose import has not reached the ledger.
// UNION by revision key preserves changed answers and emits the current one once.
const rounds = "SELECT value AS round, ?2 AS task_id, ?3 AS task_project FROM json_each(?1)";
const fields = `d.review_id, d.question_id, d.question, d.options_json, d.question_index,
  r.form_revision, r.answered_by, r.answered_at, r.outcome, r.choice_json, r.comment, r.form_comment, r.revision_key`;
const forms = `WITH current AS (
  SELECT ${fields}, NULL AS member_id FROM (${decisionRowsSql(rounds)}) d
  JOIN (${revisionRowsSql(rounds, "'task'", "NULL")}) r ON r.decision_id = d.id
), history AS (
  SELECT ${fields}, r.adopted_by_member_id AS member_id FROM operator_decisions d JOIN operator_decision_revisions r ON r.decision_id = d.id
  WHERE d.kind = 'form' AND d.task_id = ?2 AND d.project IN (SELECT value FROM json_each(?4))
)
SELECT * FROM history UNION ALL SELECT * FROM current WHERE revision_key NOT IN (SELECT revision_key FROM history)
ORDER BY answered_at, review_id, question_index, question_id`;

export function taskDecisions(db: Database, task: BoardTask, projects: string[], lanes: readonly Pipeline[],
  seats: ReadonlySet<string>, memberName: (id: string) => string | undefined): TaskDecision[] {
  const result: TaskDecision[] = [];
  const reviews = (task.prototypeReviews ?? []).filter(round => round.taskId === task.id && projects.includes(round.project));
  const sources = new Map(reviews.map(round => [round.id, round]));
  const rows = db.query<FormRow, [string, string, string, string]>(forms)
    .all(JSON.stringify(reviews), task.id, task.project, JSON.stringify(projects));
  for (const row of rows) {
    const round = sources.get(row.review_id);
    const { pipelineId, stageId, attempt } = round?.source ?? {};
    const decision = round?.decision;
    const by = decision?.at === row.answered_at && (decision.revision ?? null) === row.form_revision ? decision.decidedBy : undefined;
    const member = row.member_id ?? (by?.kind === "member" ? by.memberId : undefined);
    const name = row.answered_by === "member" && member ? memberName(member) : undefined;
    const labels: string[] = JSON.parse(row.choice_json);
    result.push({
      kind: "form", reviewId: row.review_id, questionId: row.question_id, revision: row.form_revision,
      pipelineId, stageId, attempt, author: row.answered_by, ...(name ? { memberName: name } : {}),
      at: row.answered_at, outcome: row.outcome, question: row.question,
      options: JSON.parse(row.options_json ?? "[]").map((option: { label: string }) => option.label),
      choice: [...labels, ...(row.comment ? [row.comment] : [])].join(", "), comment: row.form_comment,
    });
  }
  for (const lane of lanes) {
    if (!projects.includes(lane.project) || !lane.taskIds.includes(task.id)) continue;
    for (const { question, answer, actor, at, stageId, attempt } of lane.decisionAnswers ?? []) {
      const author = actor.kind === "operator" ? "operator"
        : actor.designatedSeat || (actor.conversationId && seats.has(actor.conversationId)) ? "seat" : "agent";
      result.push({ kind: "stage", pipelineId: lane.id, stageId, attempt, question, answer, author, at,
        choice: answer.trim().split(/(?<=[.!?…])\s+|[\r\n]/, 1)[0]! });
    }
  }
  return result.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)
    || (a.pipelineId ?? "").localeCompare(b.pipelineId ?? ""));
}

export function readTaskDecisions(task: BoardTask): TaskDecision[] {
  const lanes = loadPipelinesForTask(task.id);
  const seats = new Set<string>();
  if (lanes.some(lane => lane.decisionAnswers?.length)) {
    const { active, history } = orchestratorSeatFor(task.project);
    for (const seat of [active, ...history.map(entry => entry.seat)]) {
      if (seat?.conversationId) seats.add(seat.conversationId);
    }
  }
  return taskDecisions(sharedStateReadonlyDatabase(statePath("state.sqlite")), task,
    projectAliasKeys(task.project), lanes, seats, id => existingTeamStore()?.member(id)?.name);
}
