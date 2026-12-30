import type { Database } from "bun:sqlite";
import { projectAliasKeys } from "@/lib/projects/aliases";
import type { LessonRequestRow } from "./roleTypes";

const MAX_REQUESTS = 512;
const LOOKBACK = 7 * 86_400_000;
interface Observed {
  pipelineId: string;
  state: string;
  taskId: string | null;
  answered: number;
  reviewChecks: string | null;
}
export type ReviewReference = { pipelineId: string; stageId: string; attempt: number; finding: number };

/** Use the recorded request and the controller's independent end state.
 * No guesses about an agent's intent. Never read transcripts, whole
 * pipelines or the text of the rule or its answer for this measurement. */
export function lessonObservations(db: Database, project: string, now: number) {
  const keys = JSON.stringify(projectAliasKeys(project));
  const rows = db.query<Observed, [number, number, string, number]>(`
    SELECT a.row_key AS pipelineId,
      CASE WHEN EXISTS (SELECT 1 FROM history_pending n WHERE n.collection=a.collection AND n.row_key=a.row_key)
        THEN 'unresolved' ELSE a.state END AS state,
      json_extract(q.value_json,'$.taskId') AS taskId,
      (json_type(q.value_json,'$.none') IS 'text'
       OR coalesce(json_array_length(q.value_json,'$.ruleIds'),0)>0
       OR json_type(q.value_json,'$.rewrote') IS 'text'
       OR json_type(q.value_json,'$.problem') IS 'object') AS answered,
      json_extract(q.value_json,'$.reviewChecks') AS reviewChecks
    FROM history_attempts a INDEXED BY history_started
    CROSS JOIN history_inputs p ON p.collection=a.collection AND p.row_key=a.row_key
    CROSS JOIN state_rows q ON q.collection='role_memory' AND q.row_key='q:'||a.row_key||':'||a.stageId||':'||a.n
    WHERE a.startedMs BETWEEN ?1 AND ?2 AND a.collection IN ('pipelines','pipelines_archive')
      AND a.historical IS NOT 1 AND p.project IN (SELECT value FROM json_each(?3))
      AND json_extract(q.value_json,'$.project') IN (SELECT value FROM json_each(?3))
      AND json_extract(q.value_json,'$.conversationId')=a.conversationId
      AND json_extract(q.value_json,'$.pipelineId')=a.row_key
      AND json_extract(q.value_json,'$.stageId')=a.stageId
      AND json_extract(q.value_json,'$.attempt')=a.n
      AND json_extract(q.value_json,'$.kind')='request'
    ORDER BY a.startedMs DESC,a.collection DESC,a.row_key DESC,a.n DESC LIMIT ?4`)
    .all(now - LOOKBACK, now, keys, MAX_REQUESTS + 1);
  const tasks = new Set<string>(), misses = new Set<string>();
  const matches = new Map<string, Map<string, ReviewReference>>();
  let unresolved = 0, unassigned = 0, answered = 0, unanswered = 0;
  for (const row of rows.slice(0, MAX_REQUESTS)) {
    if (!row.taskId) { unassigned++; continue; }
    if (row.state !== "passed" && row.state !== "failed") { unresolved++; continue; }
    tasks.add(row.taskId);
    if (row.answered) answered++;
    else { unanswered++; misses.add(row.taskId); }
    // Review references are independent of a closing answer. Only the
    // current owner project's curator can see them, never the aggregate API.
    if (!row.reviewChecks) continue;
    let checks: LessonRequestRow["reviewChecks"];
    try { checks = JSON.parse(row.reviewChecks); } catch { continue; }
    if (!checks || !Array.isArray(checks.matches) || typeof checks.stageId !== "string" || !Number.isSafeInteger(checks.attempt)) continue;
    for (const hit of checks.matches.slice(0, 10)) {
      if (!hit || !Number.isSafeInteger(hit.finding) || hit.finding < 1) continue;
      const { id, hash, finding } = hit;
      const key = id + ":" + hash;
      const evidence = matches.get(key) ?? new Map<string, ReviewReference>();
      if (evidence.size < 2 && !evidence.has(row.taskId)) evidence.set(row.taskId,
        { pipelineId: row.pipelineId, stageId: checks.stageId, attempt: checks.attempt, finding });
      matches.set(key, evidence);
    }
  }
  const summary = { from: new Date(now - LOOKBACK).toISOString(), through: new Date(now).toISOString(),
    clipped: rows.length > MAX_REQUESTS, limit: MAX_REQUESTS, answered, unanswered, unresolved, unassigned,
    measuredTasks: tasks.size, missedTasks: misses.size, missedTaskRate: tasks.size ? misses.size / tasks.size : null };
  return { summary, matches };
}
