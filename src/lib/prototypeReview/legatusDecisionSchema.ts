import type { Database } from "bun:sqlite";

const latestTaskRound = "json_extract(value_json, '$.prototypeReviews[#-1]')";
const latestTaskId = `json_extract(${latestTaskRound}, '$.id')`;
const localTask = "collection = 'tasks' AND substr(row_key, 1, 2) = 't:' AND json_valid(value_json)";

export const legatusTaskForReviewSql = `SELECT substr(row_key, 3) AS taskId
  FROM state_rows WHERE ${localTask} AND ${latestTaskId} = ? LIMIT 2`;

export const LEGATUS_LOG_LIMIT = 2_000;
const LEGATUS_LOG_MAX_AGE_DAYS = 90;
export const LEGATUS_LOG_MAX_AGE_MS = LEGATUS_LOG_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

/** The log Legatus's decisions were copied to before they had one table
 * (docs/design/operator-decisions-table.md). Nothing writes it any more: the
 * startup import carries its rows over, and S5 drops it. The trigger keeps its
 * name with an empty body because an agent's MCP process started by an earlier
 * release refuses to open a database where that name is missing. */
const LEGATUS_LOG_TRIGGER = "legatus_decision_log_update";
export const legatusDecisionSchema = [
  `CREATE INDEX IF NOT EXISTS legatus_task_review ON state_rows(${latestTaskId}) WHERE ${localTask}`,
  `CREATE TABLE IF NOT EXISTS legatus_decision_log (
    review_id TEXT PRIMARY KEY, at TEXT NOT NULL, project TEXT NOT NULL,
    task_id TEXT, subject TEXT NOT NULL, author TEXT NOT NULL, answers TEXT NOT NULL, questions TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS legatus_decision_log_order ON legatus_decision_log(at DESC, review_id DESC)`,
  `CREATE TRIGGER IF NOT EXISTS ${LEGATUS_LOG_TRIGGER} AFTER UPDATE OF value_json ON state_rows WHEN 0 BEGIN SELECT 1; END`,
];

/** False while the trigger of an earlier release still writes the log. */
export function legatusLogRetired(db: Database): boolean {
  const sql = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(LEGATUS_LOG_TRIGGER)?.sql;
  return !sql?.includes("INSERT INTO legatus_decision_log");
}

/** Runs before the schema statements, which install the empty trigger. */
export function retireLegatusLog(db: Database): void {
  if (!legatusLogRetired(db)) db.exec(`DROP TRIGGER ${LEGATUS_LOG_TRIGGER}`);
}
