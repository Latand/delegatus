const latestTaskRound = "json_extract(value_json, '$.prototypeReviews[#-1]')";
const latestTaskId = `json_extract(${latestTaskRound}, '$.id')`;
const localTask = "collection = 'tasks' AND substr(row_key, 1, 2) = 't:' AND json_valid(value_json)";

export const legatusTaskForReviewSql = `SELECT substr(row_key, 3) AS taskId
  FROM state_rows WHERE ${localTask} AND ${latestTaskId} = ? LIMIT 2`;

const updatedRound = `CASE NEW.collection WHEN 'seat-decisions' THEN NEW.value_json
  ELSE json_extract(NEW.value_json, '$.prototypeReviews[#-1]') END`;
const extract = (field: string) => `json_extract((${updatedRound}), '$.${field}')`;

export const LEGATUS_LOG_LIMIT = 2_000;
const LEGATUS_LOG_MAX_AGE_DAYS = 90;
export const LEGATUS_LOG_MAX_AGE_MS = LEGATUS_LOG_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

/** Project Legatus's first decision into its install-local log in the round's
 * own SQLite write. Delivery updates and operator amendments leave it intact.
 * This release reads the decisions table instead. The copy goes on until S5
 * (docs/design/operator-decisions-table.md), so that the previous release still
 * shows every Legatus answer after a rollback. */
export const legatusDecisionSchema = [
  `CREATE INDEX IF NOT EXISTS legatus_task_review ON state_rows(${latestTaskId}) WHERE ${localTask}`,
  `CREATE TABLE IF NOT EXISTS legatus_decision_log (
    review_id TEXT PRIMARY KEY, at TEXT NOT NULL, project TEXT NOT NULL,
    task_id TEXT, subject TEXT NOT NULL, author TEXT NOT NULL, answers TEXT NOT NULL, questions TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS legatus_decision_log_order ON legatus_decision_log(at DESC, review_id DESC)`,
  `CREATE TRIGGER IF NOT EXISTS legatus_decision_log_update AFTER UPDATE OF value_json ON state_rows
    WHEN (NEW.collection = 'seat-decisions' OR (NEW.collection = 'tasks' AND substr(NEW.row_key, 1, 2) = 't:'))
      AND ${extract("decision.decidedBy.kind")} = 'legatus'
      AND ${extract("decision.revision")} = 1
      AND ${extract("id")} = CASE OLD.collection WHEN 'seat-decisions' THEN OLD.row_key
        ELSE json_extract(OLD.value_json, '$.prototypeReviews[#-1].id') END
      AND (CASE OLD.collection WHEN 'seat-decisions' THEN json_extract(OLD.value_json, '$.decision')
        ELSE json_extract(OLD.value_json, '$.prototypeReviews[#-1].decision') END) IS NULL
    BEGIN
      INSERT INTO legatus_decision_log(review_id, at, project, task_id, subject, author, answers, questions)
        VALUES (${extract("id")}, ${extract("decision.at")}, ${extract("project")}, ${extract("taskId")},
          ${extract("title")}, ${extract("decision.decidedBy")}, ${extract("decision.answers")}, ${extract("questions")})
        ON CONFLICT(review_id) DO NOTHING;
      DELETE FROM legatus_decision_log WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', ${extract("decision.at")}, '-${LEGATUS_LOG_MAX_AGE_DAYS} days');
      DELETE FROM legatus_decision_log WHERE (at, review_id) < (
        SELECT at, review_id FROM legatus_decision_log ORDER BY at DESC, review_id DESC LIMIT 1 OFFSET ${LEGATUS_LOG_LIMIT - 1}
      );
    END`,
];
