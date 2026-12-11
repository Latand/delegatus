/*
 * Operator decisions in one table: docs/design/operator-decisions-table.md
 * §3.2 (schema), §3.4 (live projection) and §3.5 (import).
 *
 * One answered question is one row of `operator_decisions`; every answer to
 * it is one append-only row of `operator_decision_revisions`. Form answers
 * reach the table through triggers on `state_rows`, in the same SQLite
 * transaction as the round write, whichever process or release wrote the
 * round. The startup import runs the very same projection over the rows that
 * existed before the triggers, so a re-run or an overlap inserts nothing twice.
 *
 * Every statement here compiles and runs on SQLite 3.39: no jsonb, no
 * aggregate ORDER BY, no `->`. Every JSON value taken from `json_each` is
 * guarded by its `type` inside a CASE, so a malformed round projects nothing
 * and never refuses the round write it rides on.
 */

/** Rollback (§3.5): the previous release does not know these and never
    recreates them; `DROP TRIGGER IF EXISTS` on each restores the old writes. */
export const OPERATOR_DECISION_PROJECTION_TRIGGERS = [
  "operator_decision_seat_insert", "operator_decision_seat_update",
  "operator_decision_task_insert", "operator_decision_task_update",
] as const;

export const OPERATOR_DECISION_TABLES = ["operator_decisions", "operator_decision_revisions", "operator_decision_imports"] as const;

/** Source tags of revisions written by the import; the only rows a later
    import version may delete. */
export const MIGRATED_SOURCES = {
  task: "migrated-task", seat: "migrated-seat", snapshot: "migrated-snapshot",
  "legatus-log": "migrated-legatus-log", transcript: "migrated-transcript",
} as const;

/** A JSON object text or NULL; never throws on malformed text. */
const objectOrNull = (json: string) => `CASE WHEN json_valid(${json}) THEN CASE json_type(${json}) WHEN 'object' THEN ${json} END END`;
/** The array at `path` of a JSON text known to be valid (or NULL), else an empty array. */
const arrayAt = (json: string, path: string) => `CASE json_type(${json}, '${path}') WHEN 'array' THEN json_extract(${json}, '${path}') ELSE '[]' END`;
/** One element of a `json_each` row, only when it is an object. */
const element = (alias: string) => `CASE WHEN ${alias}.type = 'object' THEN ${alias}.value END`;
/** A JSON path into the options of a question, from a json_each row holding an index. */
const optionPath = (alias: string, field: string) =>
  `'$.options[' || CASE WHEN ${alias}.type = 'integer' AND ${alias}.value >= 0 THEN ${alias}.value ELSE 999999 END || '].${field}'`;

/**
 * The decided rounds of a rounds source. A source is a subquery with the
 * columns `round` (a JSON object text or NULL), `task_id` and `task_project`.
 * Excluded: rounds without an id or a decision time, and questionnaire rounds
 * whose decision carries no answers, which are server closures (GitHub App
 * connect, link proposals), never an answer (§3.4, exclusions).
 */
function decidedRounds(rounds: string): string {
  return `SELECT round, task_id, coalesce(task_project, json_extract(round, '$.project'), '') AS project
    FROM (${rounds})
    WHERE json_type(round, '$.id') = 'text' AND json_type(round, '$.decision') = 'object'
      AND json_type(round, '$.decision.at') = 'text'
      AND NOT (coalesce(json_array_length(round, '$.questions'), 0) > 0
        AND coalesce(json_type(round, '$.decision.answers'), '') <> 'array')`;
}

/** One item per question, plus one for a variant round's choice. */
function decisionItems(rounds: string): string {
  const decided = decidedRounds(rounds);
  return `SELECT round, task_id, project, json_extract(question, '$.id') AS question_id, question,
      (SELECT ${element("a")} FROM json_each(${arrayAt("round", "$.decision.answers")}) a
        WHERE json_extract(${element("a")}, '$.questionId') = json_extract(question, '$.id') LIMIT 1) AS answer
    FROM (SELECT d.round, d.task_id, d.project, ${element("q")} AS question
      FROM (${decided}) d, json_each(${arrayAt("d.round", "$.questions")}) q)
    WHERE json_type(question, '$.id') = 'text'
    UNION ALL
    SELECT round, task_id, project, 'variants', NULL, NULL
    FROM (${decided})
    WHERE coalesce(json_array_length(round, '$.variants'), 0) > 0
      AND (coalesce(json_array_length(round, '$.questions'), 0) = 0
        OR coalesce(json_array_length(round, '$.decision.chosen'), 0) > 0
        OR json_extract(round, '$.decision.rejected') = 1)`;
}

/** The mapping table of §3.4, one row per item that holds an answer. */
function decisionFields(rounds: string): string {
  const kind = "json_extract(round, '$.decision.decidedBy.kind')";
  return `SELECT round, task_id, project, question_id, question, answer,
      'form:' || json_extract(round, '$.id') || '/' || question_id AS decision_key,
      json_extract(round, '$.id') AS review_id,
      CASE WHEN question IS NULL THEN coalesce(json_extract(round, '$.title'), '')
        ELSE coalesce(json_extract(question, '$.text'), '') END AS question_text,
      CASE WHEN question IS NULL
        THEN (SELECT json_group_array(json_object('label', json_extract(${element("v")}, '$.name'), 'recommended', json('false')))
          FROM json_each(${arrayAt("round", "$.variants")}) v)
        ELSE (SELECT json_group_array(json_object('label', json_extract(${element("o")}, '$.label'),
            'recommended', CASE WHEN json_extract(${element("o")}, '$.recommended') = 1 THEN json('true') ELSE json('false') END))
          FROM json_each(${arrayAt("question", "$.options")}) o) END AS options_json,
      CASE WHEN question IS NOT NULL
        THEN (SELECT json_extract(${element("o")}, '$.label') FROM json_each(${arrayAt("question", "$.options")}) o
          WHERE json_extract(${element("o")}, '$.recommended') = 1 LIMIT 1) END AS recommendation,
      CASE WHEN json_extract(round, '$.decision.rejected') = 1 THEN 'rejected'
        WHEN json_extract(round, '$.decision.recommendedWithReservation') = 1 THEN 'reservation'
        WHEN json_extract(round, '$.decision.skipped') = 1 THEN 'form-skipped'
        WHEN json_extract(answer, '$.skipped') = 1 THEN 'skipped'
        WHEN json_extract(answer, '$.other') = 1 THEN 'other'
        ELSE 'chosen' END AS outcome,
      CASE ${kind} WHEN 'member' THEN 'member' WHEN 'legatus' THEN 'legatus' WHEN 'agent' THEN 'seat' ELSE 'operator' END AS answered_by,
      CASE WHEN json_extract(round, '$.decision.decidedBy.via') = 'deadline' THEN 'deadline'
        WHEN ${kind} = 'legatus' THEN 'legatus'
        WHEN ${kind} = 'agent' THEN 'autonomy'
        WHEN json_type(round, '$.decision.telegramUserId') = 'text' OR json_type(round, '$.decision.originalReply') = 'text' THEN 'telegram'
        WHEN coalesce(json_type(round, '$.decision.decidedBy'), 'null') = 'null' THEN 'unknown'
        ELSE 'viewer' END AS answered_via
    FROM (${decisionItems(rounds)})
    WHERE question IS NULL OR answer IS NOT NULL`;
}

const DECISION_COLUMNS = "id, decision_key, kind, project, review_id, task_id, question_id, question, options_json, recommendation, asked_in, asked_at";
const REVISION_COLUMNS = "revision_key, decision_id, source, form_revision, answered_by, answered_via, outcome, choice_json, chose_recommended, comment, form_comment, quote, message_ref, message_conversation_id, cited_rule_id, answered_at, recorded_at";

/** The decision heads a rounds source yields, in `operator_decisions` column order.
    The id is the decision key: SQLite has no hash function a trigger could use. */
export function decisionRowsSql(rounds: string): string {
  return `SELECT decision_key AS id, decision_key AS decision_key, 'form' AS kind, project AS project, review_id AS review_id,
      task_id AS task_id, question_id AS question_id, question_text AS question, options_json AS options_json,
      recommendation AS recommendation, json_extract(round, '$.source.conversationId') AS asked_in,
      coalesce(json_extract(round, '$.createdAt'), json_extract(round, '$.decision.at')) AS asked_at
    FROM (${decisionFields(rounds)})`;
}

/** The answers a rounds source yields, in `operator_decision_revisions` column order.
    `source` and `recordedAt` are SQL expressions. */
export function revisionRowsSql(rounds: string, source: string, recordedAt: string): string {
  const selected = optionPath("s", "label");
  return `SELECT decision_key || '@' || json_extract(round, '$.decision.at') AS revision_key, decision_key AS decision_id, ${source} AS source,
      CASE json_type(round, '$.decision.revision') WHEN 'integer' THEN json_extract(round, '$.decision.revision') END,
      answered_by, answered_via, outcome,
      coalesce(CASE WHEN question IS NULL
        THEN (SELECT json_group_array(json_extract(${element("v")}, '$.name'))
          FROM json_each(${arrayAt("round", "$.decision.chosen")}) c, json_each(${arrayAt("round", "$.variants")}) v
          WHERE json_extract(${element("v")}, '$.number') = c.value)
        ELSE (SELECT json_group_array(json_extract(question, ${selected})) FROM json_each(${arrayAt("answer", "$.options")}) s) END, '[]'),
      CASE WHEN recommendation IS NULL OR outcome IN ('skipped', 'rejected') THEN NULL
        WHEN outcome = 'other' THEN 0
        WHEN coalesce(json_array_length(answer, '$.options'), 0) = 0 THEN NULL
        WHEN EXISTS (SELECT 1 FROM json_each(${arrayAt("answer", "$.options")}) s
          WHERE coalesce(json_extract(question, ${optionPath("s", "recommended")}), 0) <> 1) THEN 0
        ELSE 1 END,
      CASE WHEN question IS NOT NULL THEN nullif(json_extract(answer, '$.customText'), '') END,
      nullif(json_extract(round, '$.decision.comment'), ''),
      json_extract(round, '$.decision.originalReply'),
      NULL, NULL,
      json_extract(round, '$.decision.decidedBy.ruleId'),
      json_extract(round, '$.decision.at'),
      ${recordedAt}
    FROM (${decisionFields(rounds)})`;
}

/** Both inserts of a projection. A trigger never fails on a duplicate:
    `OR IGNORE` covers the primary and unique keys and NOT NULL. */
export function projectionStatements(rounds: string, source: string, recordedAt: string): [string, string] {
  return [
    `INSERT OR IGNORE INTO operator_decisions(${DECISION_COLUMNS}) ${decisionRowsSql(rounds)}`,
    `INSERT OR IGNORE INTO operator_decision_revisions(${REVISION_COLUMNS}) ${revisionRowsSql(rounds, source, recordedAt)}`,
  ];
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const seatRound = `SELECT ${objectOrNull("NEW.value_json")} AS round, NULL AS task_id, NULL AS task_project`;
/** The task's local rounds. `prototypeReviewReplica` belongs to another
    installation and is never read. On an update, a round whose id and
    decision time are unchanged at the same position is skipped: its answer
    was projected when it was written. */
const taskRounds = (update: boolean) => `SELECT round, task_id, task_project FROM (
    SELECT ${element("r")} AS round, r.key AS position, substr(NEW.row_key, 3) AS task_id,
      json_extract(NEW.value_json, '$.project') AS task_project
    FROM json_each(${arrayAt("NEW.value_json", "$.prototypeReviews")}) r)
  ${update ? `WHERE NOT CASE WHEN json_valid(OLD.value_json) THEN
      json_extract(OLD.value_json, '$.prototypeReviews[' || position || '].id') IS json_extract(round, '$.id')
      AND json_extract(OLD.value_json, '$.prototypeReviews[' || position || '].decision.at') IS json_extract(round, '$.decision.at')
    ELSE 0 END` : ""}`;

function trigger(name: string, event: "INSERT" | "UPDATE OF value_json", when: string, rounds: string): string {
  const [decisions, revisions] = projectionStatements(rounds, "'form'", NOW);
  return `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON state_rows
    WHEN ${when}
    BEGIN
      ${decisions};
      ${revisions};
    END`;
}

const localTask = "NEW.collection = 'tasks' AND substr(NEW.row_key, 1, 2) = 't:' AND json_valid(NEW.value_json)";
const seatDecisions = "NEW.collection = 'seat-decisions' AND json_valid(NEW.value_json)";

/** Appended to `stateSchema` (src/lib/state/sqliteStateStore.ts). */
export const operatorDecisionSchema = [
  `CREATE TABLE IF NOT EXISTS operator_decisions (
    id TEXT PRIMARY KEY,
    decision_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    project TEXT NOT NULL,
    review_id TEXT, task_id TEXT, question_id TEXT,
    question TEXT NOT NULL,
    options_json TEXT,
    recommendation TEXT,
    asked_in TEXT,
    asked_at TEXT NOT NULL,
    superseded_by TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS operator_decision_revisions (
    revision_key TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL,
    source TEXT NOT NULL,
    form_revision INTEGER,
    answered_by TEXT NOT NULL,
    answered_via TEXT NOT NULL,
    outcome TEXT NOT NULL,
    choice_json TEXT NOT NULL,
    chose_recommended INTEGER,
    comment TEXT,
    form_comment TEXT,
    quote TEXT,
    message_ref TEXT,
    message_conversation_id TEXT,
    cited_rule_id TEXT,
    answered_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS operator_decision_revisions_by_decision
    ON operator_decision_revisions(decision_id, answered_at)`,
  `CREATE INDEX IF NOT EXISTS operator_decision_revisions_by_time
    ON operator_decision_revisions(answered_at)`,
  `CREATE INDEX IF NOT EXISTS operator_decisions_by_project ON operator_decisions(project, asked_at)`,
  `CREATE TRIGGER IF NOT EXISTS operator_decision_revisions_append_only
    BEFORE UPDATE ON operator_decision_revisions
    BEGIN SELECT RAISE(ABORT, 'operator decision revisions are append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS operator_decision_revisions_kept
    BEFORE DELETE ON operator_decision_revisions WHEN OLD.source NOT GLOB 'migrated-*'
    BEGIN SELECT RAISE(ABORT, 'operator decision revisions are append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS operator_decisions_identity
    BEFORE UPDATE ON operator_decisions
    WHEN NEW.id IS NOT OLD.id OR NEW.decision_key IS NOT OLD.decision_key OR NEW.kind IS NOT OLD.kind
      OR NEW.project IS NOT OLD.project OR NEW.question IS NOT OLD.question
      OR NEW.options_json IS NOT OLD.options_json OR OLD.superseded_by IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'operator decision identity is fixed'); END`,
  `CREATE TABLE IF NOT EXISTS operator_decision_imports (
    source TEXT PRIMARY KEY, version INTEGER NOT NULL, cursor TEXT,
    scanned INTEGER NOT NULL, heads INTEGER NOT NULL, revisions INTEGER NOT NULL,
    excluded_json TEXT NOT NULL, completed_at TEXT
  )`,
  // §3.4: a seat round projects when its decision time changes; a retry that
  // only re-attributes the saved answer keeps that time and adds nothing.
  trigger("operator_decision_seat_insert", "INSERT", `${seatDecisions} AND json_type(NEW.value_json, '$.decision.at') = 'text'`, seatRound),
  trigger("operator_decision_seat_update", "UPDATE OF value_json", `${seatDecisions}
      AND json_extract(NEW.value_json, '$.decision.at') IS NOT CASE WHEN json_valid(OLD.value_json)
        THEN json_extract(OLD.value_json, '$.decision.at') END`, seatRound),
  // A task row projects only when its round array changed; notes, status and
  // steps leave it equal and stop at this comparison.
  trigger("operator_decision_task_insert", "INSERT", `${localTask} AND json_type(NEW.value_json, '$.prototypeReviews') = 'array'`, taskRounds(false)),
  trigger("operator_decision_task_update", "UPDATE OF value_json", `${localTask}
      AND json_extract(NEW.value_json, '$.prototypeReviews') IS NOT CASE WHEN json_valid(OLD.value_json)
        THEN json_extract(OLD.value_json, '$.prototypeReviews') END`, taskRounds(true)),
];

/** Every name the schema creates, for the readiness check. */
export const operatorDecisionSchemaNames = operatorDecisionSchema.map(sql => /^CREATE (?:UNIQUE )?(?:TABLE|INDEX|TRIGGER) IF NOT EXISTS (\w+)/.exec(sql)![1]!);

/* Import sources (§3.5). Each is a rounds source over one page of source
   rows: keys after ?1 through ?2, inclusive. */

export const taskImportRounds = `SELECT ${element("r")} AS round, substr(s.row_key, 3) AS task_id,
    json_extract(s.value_json, '$.project') AS task_project
  FROM state_rows s, json_each(CASE WHEN json_valid(s.value_json) THEN ${arrayAt("s.value_json", "$.prototypeReviews")} ELSE '[]' END) r
  WHERE s.collection = 'tasks' AND s.row_key >= 't:' AND s.row_key < 't;' AND s.row_key > ?1 AND s.row_key <= ?2`;

export const seatImportRounds = `SELECT ${objectOrNull("s.value_json")} AS round, NULL AS task_id, NULL AS task_project
  FROM state_rows s WHERE s.collection = 'seat-decisions' AND s.row_key > ?1 AND s.row_key <= ?2`;

/** Seat rounds kept in a snapshot file (§3.5 addition): ?1 is a JSON array
    of the round objects the file recorded. */
export const snapshotImportRounds = `SELECT ${element("r")} AS round, NULL AS task_id, NULL AS task_project FROM json_each(?1) r`;

/** A Legatus log row rebuilt as the round it recorded: Legatus's first
    answer, revision 1, with the questions as they stood then. A row whose
    questions, answers or author do not parse yields NULL and is counted. */
export const legatusImportRounds = `SELECT CASE WHEN json_valid(l.questions) AND json_valid(l.answers) AND json_valid(l.author) THEN
      CASE WHEN json_type(l.questions) = 'array' AND json_type(l.answers) = 'array' AND json_type(l.author) = 'object'
      THEN json_object('id', l.review_id, 'project', l.project, 'taskId', l.task_id, 'title', l.subject, 'createdAt', l.at,
        'questions', json(l.questions), 'variants', json('[]'), 'source', json('{}'),
        'decision', json_object('at', l.at, 'revision', 1, 'comment', '', 'answers', json(l.answers), 'decidedBy', json(l.author))) END END AS round,
    l.task_id AS task_id, NULL AS task_project
  FROM legatus_decision_log l WHERE l.review_id > ?1 AND l.review_id <= ?2`;

/** Per-page counts behind the import's exclusion report. */
export function roundCensusSql(rounds: string): string {
  return `SELECT
      coalesce(sum(CASE WHEN round IS NULL OR json_type(round, '$.id') IS NOT 'text'
        OR coalesce(json_type(round, '$.decision'), 'null') NOT IN ('object', 'null')
        OR (json_type(round, '$.decision') = 'object' AND json_type(round, '$.decision.at') IS NOT 'text') THEN 1 ELSE 0 END), 0) AS malformed,
      coalesce(sum(CASE WHEN json_type(round, '$.id') = 'text' AND json_type(round, '$.decision') = 'object'
        AND json_type(round, '$.decision.at') = 'text' AND coalesce(json_array_length(round, '$.questions'), 0) > 0
        AND coalesce(json_type(round, '$.decision.answers'), '') <> 'array' THEN 1 ELSE 0 END), 0) AS closures
    FROM (${rounds})`;
}
