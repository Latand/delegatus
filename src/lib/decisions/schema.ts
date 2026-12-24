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
 * Duplicates are skipped with `NOT EXISTS`, never with a conflict clause. The
 * state store writes rows with `INSERT ... ON CONFLICT DO UPDATE`, and SQLite
 * applies that outer statement's ABORT policy to every statement of a trigger
 * it fires, so an `INSERT OR IGNORE` inside the trigger would still abort the
 * round write on the first existing key. SQLite computes an `INSERT ... SELECT`
 * that reads its own target before inserting, so each insert also groups its
 * candidates by key: two copies in one write never meet the unique index.
 *
 * Every statement here compiles and runs on SQLite 3.39: no jsonb, no
 * aggregate ORDER BY, no `->`. Every JSON value taken from `json_each` is
 * guarded by its `type` inside a CASE, so a malformed round projects nothing
 * and never refuses the round write it rides on.
 */

import type { Database } from "bun:sqlite";

/** Rollback (§3.5): the previous release does not know these and never
    recreates them; `DROP TRIGGER IF EXISTS` on each restores the old writes. */
export const OPERATOR_DECISION_PROJECTION_TRIGGERS = [
  "operator_decision_seat_insert", "operator_decision_seat_update", "operator_decision_seat_replaced", "operator_decision_seat_delete",
  "operator_decision_task_insert", "operator_decision_task_update", "operator_decision_task_replaced", "operator_decision_task_delete",
] as const;

export const OPERATOR_DECISION_TABLES = ["operator_decisions", "operator_decision_revisions", "operator_decision_imports", "operator_decision_import_archive",
  "operator_orders", "operator_order_ended_notes"] as const;

/** Source tags of revisions written by the import; the only rows a later
    import version may delete, after copying them to the archive table. */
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
/** A JSON path into the options of a question, from a json_each row holding
    an index. Only a well-formed round reaches it, so the index is valid. */
const optionPath = (alias: string, field: string) => `'$.options[' || ${alias}.value || '].${field}'`;

/**
 * A decided round whose answers can be read as the writer stored them
 * (§3.4: a malformed round projects nothing). Every question is an object
 * with a text id; every answer is an object whose `options`, when present, is
 * an array of indexes naming a labelled option of its question; every chosen
 * variant number names a variant with a text name. `decidePrototype` refuses
 * anything else, so only a damaged row fails here.
 */
function wellFormed(round: string): string {
  return `(NOT EXISTS (SELECT 1 FROM json_each(${arrayAt(round, "$.questions")}) q
      WHERE json_type(${element("q")}, '$.id') IS NOT 'text')
    AND NOT EXISTS (SELECT 1 FROM json_each(${arrayAt(round, "$.decision.answers")}) a
      WHERE a.type <> 'object' OR coalesce(json_type(${element("a")}, '$.options'), 'array') <> 'array'
        OR EXISTS (SELECT 1 FROM json_each(${arrayAt(round, "$.questions")}) q, json_each(${arrayAt(element("a"), "$.options")}) o
          WHERE json_extract(${element("q")}, '$.id') = json_extract(${element("a")}, '$.questionId')
            AND coalesce(CASE WHEN o.type = 'integer' AND o.value >= 0
              THEN json_type(${element("q")}, '$.options[' || o.value || '].label') END, '') <> 'text'))
    AND NOT EXISTS (SELECT 1 FROM json_each(${arrayAt(round, "$.decision.chosen")}) c
      WHERE NOT EXISTS (SELECT 1 FROM json_each(${arrayAt(round, "$.variants")}) v
        WHERE json_extract(${element("v")}, '$.number') = c.value AND json_type(${element("v")}, '$.name') = 'text')))`;
}

const hasId = (round: string) => `json_type(${round}, '$.id') = 'text'`;
const isDecided = (round: string) => `json_type(${round}, '$.decision') = 'object' AND json_type(${round}, '$.decision.at') = 'text'`;
/** A questionnaire round decided without answers: a server closure. */
const isClosure = (round: string) => `coalesce(json_array_length(${round}, '$.questions'), 0) > 0
  AND coalesce(json_type(${round}, '$.decision.answers'), '') <> 'array'`;

/**
 * The decided rounds of a rounds source. A source is a subquery with the
 * columns `round` (a JSON object text or NULL), `task_id` and `task_project`.
 * Excluded: rounds without an id or a decision time, questionnaire rounds
 * whose decision carries no answers, which are server closures (GitHub App
 * connect, link proposals), never an answer (§3.4, exclusions), and rounds
 * that are not well formed.
 */
function decidedRounds(rounds: string): string {
  return `SELECT round, task_id, coalesce(task_project, json_extract(round, '$.project'), '') AS project
    FROM (${rounds})
    WHERE ${hasId("round")} AND ${isDecided("round")} AND NOT (${isClosure("round")}) AND ${wellFormed("round")}`;
}

/** One item per question; a round without questions has one item for its
    variants (§3.2: `form:<reviewId>/variants` is the key of a variant round
    without questions only, so a question may itself be named `variants`). */
function decisionItems(rounds: string): string {
  const decided = decidedRounds(rounds);
  return `SELECT round, task_id, project, json_extract(question, '$.id') AS question_id, question, question_index,
      (SELECT ${element("a")} FROM json_each(${arrayAt("round", "$.decision.answers")}) a
        WHERE json_extract(${element("a")}, '$.questionId') = json_extract(question, '$.id') LIMIT 1) AS answer
    FROM (SELECT d.round, d.task_id, d.project, ${element("q")} AS question, q.key AS question_index
      FROM (${decided}) d, json_each(${arrayAt("d.round", "$.questions")}) q)
    UNION ALL
    SELECT round, task_id, project, 'variants', NULL, NULL, NULL
    FROM (${decided})
    WHERE coalesce(json_array_length(round, '$.variants'), 0) > 0
      AND coalesce(json_array_length(round, '$.questions'), 0) = 0`;
}

/** The mapping table of §3.4, one row per item that holds an answer. */
function decisionFields(rounds: string): string {
  const kind = "json_extract(round, '$.decision.decidedBy.kind')";
  return `SELECT round, task_id, project, question_id, question, question_index, answer,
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

const DECISION_COLUMNS = "id, decision_key, kind, project, review_id, task_id, question_id, question, options_json, recommendation, asked_in, asked_at, form_title, question_index";
const REVISION_COLUMNS = "revision_key, decision_id, source, form_revision, answered_by, answered_via, outcome, choice_json, chose_recommended, comment, form_comment, quote, message_ref, message_conversation_id, cited_rule_id, answered_at, recorded_at, answered_by_conversation_id, cited_rule_hash";

/** The decision heads a rounds source yields, in `operator_decisions` column order.
    The id is the decision key: SQLite has no hash function a trigger could use. */
export function decisionRowsSql(rounds: string): string {
  return `SELECT decision_key AS id, decision_key AS decision_key, 'form' AS kind, project AS project, review_id AS review_id,
      task_id AS task_id, question_id AS question_id, question_text AS question, options_json AS options_json,
      recommendation AS recommendation, json_extract(round, '$.source.conversationId') AS asked_in,
      coalesce(json_extract(round, '$.createdAt'), json_extract(round, '$.decision.at')) AS asked_at,
      json_extract(round, '$.title') AS form_title, question_index AS question_index
    FROM (${decisionFields(rounds)})`;
}

/** The answers a rounds source yields, in `operator_decision_revisions` column order.
    `source` and `recordedAt` are SQL expressions. */
export function revisionRowsSql(rounds: string, source: string, recordedAt: string): string {
  const selected = optionPath("s", "label");
  return `SELECT decision_key || '@' || json_extract(round, '$.decision.at') AS revision_key, decision_key AS decision_id, ${source} AS source,
      CASE json_type(round, '$.decision.revision') WHEN 'integer' THEN json_extract(round, '$.decision.revision') END AS form_revision,
      answered_by AS answered_by, answered_via AS answered_via, outcome AS outcome,
      coalesce(CASE WHEN question IS NULL
        THEN (SELECT json_group_array(json_extract(${element("v")}, '$.name'))
          FROM json_each(${arrayAt("round", "$.decision.chosen")}) c, json_each(${arrayAt("round", "$.variants")}) v
          WHERE json_extract(${element("v")}, '$.number') = c.value)
        ELSE (SELECT json_group_array(json_extract(question, ${selected})) FROM json_each(${arrayAt("answer", "$.options")}) s) END, '[]') AS choice_json,
      CASE WHEN recommendation IS NULL OR outcome IN ('skipped', 'rejected') THEN NULL
        WHEN outcome = 'other' THEN 0
        WHEN coalesce(json_array_length(answer, '$.options'), 0) = 0 THEN NULL
        WHEN EXISTS (SELECT 1 FROM json_each(${arrayAt("answer", "$.options")}) s
          WHERE coalesce(json_extract(question, ${optionPath("s", "recommended")}), 0) <> 1) THEN 0
        ELSE 1 END AS chose_recommended,
      CASE WHEN question IS NOT NULL THEN nullif(json_extract(answer, '$.customText'), '') END AS comment,
      nullif(json_extract(round, '$.decision.comment'), '') AS form_comment,
      json_extract(round, '$.decision.originalReply') AS quote,
      NULL AS message_ref, NULL AS message_conversation_id,
      json_extract(round, '$.decision.decidedBy.ruleId') AS cited_rule_id,
      json_extract(round, '$.decision.at') AS answered_at,
      ${recordedAt} AS recorded_at,
      json_extract(round, '$.decision.decidedBy.conversationId') AS answered_by_conversation_id,
      json_extract(round, '$.decision.decidedBy.ruleHash') AS cited_rule_hash
    FROM (${decisionFields(rounds)})`;
}

/** Both inserts of a projection. Neither can fail on a key or a NOT NULL
    column: existing keys are skipped with NOT EXISTS, copies inside one write
    are grouped, and every NOT NULL column has a non-null expression. */
export function projectionStatements(rounds: string, source: string, recordedAt: string): [string, string] {
  return [
    `INSERT INTO operator_decisions(${DECISION_COLUMNS}) SELECT ${DECISION_COLUMNS} FROM (${decisionRowsSql(rounds)}) candidate
      WHERE NOT EXISTS (SELECT 1 FROM operator_decisions held WHERE held.id = candidate.id OR held.decision_key = candidate.decision_key)
      GROUP BY candidate.decision_key`,
    `INSERT INTO operator_decision_revisions(${REVISION_COLUMNS}) SELECT ${REVISION_COLUMNS} FROM (${revisionRowsSql(rounds, source, recordedAt)}) candidate
      WHERE NOT EXISTS (SELECT 1 FROM operator_decision_revisions held WHERE held.revision_key = candidate.revision_key)
      GROUP BY candidate.revision_key`,
  ];
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
type RowRef = "NEW" | "OLD";
const seatRound = (row: RowRef) => `SELECT ${objectOrNull(`${row}.value_json`)} AS round, NULL AS task_id, NULL AS task_project`;
/** A row's value text when it is valid JSON, else NULL. */
const validValue = (row: RowRef) => `CASE WHEN json_valid(${row}.value_json) THEN ${row}.value_json END`;
/** The task's local rounds in `row`. `prototypeReviewReplica` belongs to
    another installation and is never read. With `other`, a round whose id
    and decision time are equal at the same position in the other version of
    the row is skipped: it is the same answer, projected when it was written. */
const taskRounds = (row: RowRef, other?: RowRef) => `SELECT round, task_id, task_project FROM (
    SELECT ${element("r")} AS round, r.key AS position, substr(${row}.row_key, 3) AS task_id,
      json_extract(${validValue(row)}, '$.project') AS task_project
    FROM json_each(CASE WHEN json_valid(${row}.value_json) THEN ${arrayAt(`${row}.value_json`, "$.prototypeReviews")} ELSE '[]' END) r)
  ${other ? `WHERE NOT CASE WHEN json_valid(${other}.value_json) THEN
      json_extract(${other}.value_json, '$.prototypeReviews[' || position || '].id') IS json_extract(round, '$.id')
      AND json_extract(${other}.value_json, '$.prototypeReviews[' || position || '].decision.at') IS json_extract(round, '$.decision.at')
    ELSE 0 END` : ""}`;

/** A trigger projecting each rounds source in order. The NEW rounds are the
    answer being written. The OLD rounds are the answer an amendment or a
    deletion replaces: one written before this release that the import has
    not reached yet would otherwise be lost with the row (§3.5 cutover). An
    OLD answer already in the table is skipped by NOT EXISTS. */
function trigger(name: string, event: "INSERT" | "UPDATE OF value_json" | "DELETE", when: string, sources: readonly string[]): string {
  const statements = sources.flatMap(rounds => projectionStatements(rounds, "'form'", NOW));
  return `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON state_rows
    WHEN ${when}
    BEGIN
      ${statements.join(";\n      ")};
    END`;
}

/** True until the import of `source` has completed for its current version. */
const importPending = (source: "task" | "seat") =>
  `NOT EXISTS (SELECT 1 FROM operator_decision_imports WHERE source = '${source}' AND completed_at IS NOT NULL)`;
const isTask = (row: RowRef) => `${row}.collection = 'tasks' AND substr(${row}.row_key, 1, 2) = 't:'`;
const reviewsOf = (row: RowRef) => `CASE WHEN json_valid(${row}.value_json) THEN json_extract(${row}.value_json, '$.prototypeReviews') END`;
const decisionAtOf = (row: RowRef) => `CASE WHEN json_valid(${row}.value_json) THEN json_extract(${row}.value_json, '$.decision.at') END`;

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
    superseded_by TEXT,
    form_title TEXT,
    question_index INTEGER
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
    recorded_at TEXT NOT NULL,
    answered_by_conversation_id TEXT,
    cited_rule_hash TEXT,
    adopted_by_member_id TEXT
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
  // §3.5 rollback keeps a recoverable copy: a newer import version copies
  // every imported row here, in the same transaction, before deleting it. An
  // answer whose source is gone by then stays readable with SQL.
  `CREATE TABLE IF NOT EXISTS operator_decision_import_archive (
    archived_version INTEGER NOT NULL, kind TEXT NOT NULL, row_key TEXT NOT NULL,
    row_json TEXT NOT NULL, archived_at TEXT NOT NULL,
    PRIMARY KEY (archived_version, kind, row_key)
  )`,
  // §3.9: a chat decision that stands as an order, how far it reaches and how
  // long it holds. Its words stay in the decision's revisions. An older
  // release never reads these two tables and keeps their rows.
  `CREATE TABLE IF NOT EXISTS operator_orders (
    id TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT,
    term TEXT NOT NULL, until TEXT,
    about TEXT NOT NULL,
    given_by TEXT NOT NULL, given_at TEXT NOT NULL, recorded_at TEXT NOT NULL,
    ended_at TEXT, ended_by TEXT, ended_by_decision TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS operator_orders_in_force ON operator_orders(scope, project) WHERE ended_at IS NULL`,
  // The standing-note lines an order ended, so that a wrong ending can be undone by hand.
  `CREATE TABLE IF NOT EXISTS operator_order_ended_notes (
    decision_id TEXT NOT NULL, project TEXT NOT NULL, line TEXT NOT NULL, ended_at TEXT NOT NULL
  )`,
  // §3.4: a seat round projects when its decision time changes; a retry that
  // only re-attributes the saved answer keeps that time and adds nothing.
  trigger("operator_decision_seat_insert", "INSERT", `NEW.collection = 'seat-decisions' AND json_valid(NEW.value_json)
      AND json_type(NEW.value_json, '$.decision.at') = 'text'`, [seatRound("NEW")]),
  trigger("operator_decision_seat_update", "UPDATE OF value_json", `NEW.collection = 'seat-decisions'
      AND ${decisionAtOf("NEW")} IS NOT ${decisionAtOf("OLD")}`, [seatRound("NEW")]),
  // The answer an amendment replaces, until the import has read every seat
  // row: after that every earlier answer is already in the table, so the hot
  // path pays one key lookup here.
  trigger("operator_decision_seat_replaced", "UPDATE OF value_json", `${importPending("seat")} AND NEW.collection = 'seat-decisions'
      AND ${decisionAtOf("NEW")} IS NOT ${decisionAtOf("OLD")}`, [seatRound("OLD")]),
  // Eviction and any other removal of a decided round; rare, so never gated.
  trigger("operator_decision_seat_delete", "DELETE", `OLD.collection = 'seat-decisions' AND json_valid(OLD.value_json)
      AND json_type(OLD.value_json, '$.decision.at') = 'text'`, [seatRound("OLD")]),
  // A task row projects only when its round array changed; notes, status and
  // steps leave it equal and stop at this comparison.
  trigger("operator_decision_task_insert", "INSERT", `${isTask("NEW")} AND json_valid(NEW.value_json)
      AND json_type(NEW.value_json, '$.prototypeReviews') = 'array'`, [taskRounds("NEW")]),
  trigger("operator_decision_task_update", "UPDATE OF value_json", `${isTask("NEW")}
      AND ${reviewsOf("NEW")} IS NOT ${reviewsOf("OLD")}`, [taskRounds("NEW", "OLD")]),
  trigger("operator_decision_task_replaced", "UPDATE OF value_json", `${importPending("task")} AND ${isTask("NEW")}
      AND ${reviewsOf("NEW")} IS NOT ${reviewsOf("OLD")}`, [taskRounds("OLD", "NEW")]),
  trigger("operator_decision_task_delete", "DELETE", `${isTask("OLD")} AND json_valid(OLD.value_json)
      AND json_type(OLD.value_json, '$.prototypeReviews') = 'array'`, [taskRounds("OLD")]),
];

/** Columns the Legatus log reads (S3), absent from tables S2 created. */
const LOG_COLUMNS = {
  operator_decisions: { form_title: "TEXT", question_index: "INTEGER" },
  operator_decision_revisions: { answered_by_conversation_id: "TEXT", cited_rule_hash: "TEXT", adopted_by_member_id: "TEXT" },
} as const;

function missingLogColumns(db: Database): Array<{ table: string; column: string; type: string }> {
  return Object.entries(LOG_COLUMNS).flatMap(([table, columns]) => {
    const held = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name);
    return Object.entries(columns).filter(([column]) => !held.includes(column)).map(([column, type]) => ({ table, column, type }));
  });
}

/** Whether both tables exist and hold every column the projection writes. */
export const operatorDecisionColumnsCurrent = (db: Database): boolean => !missingLogColumns(db).length;

/** Runs before the schema statements, in their transaction: tables S2 created
    gain the columns, and the projection triggers leave so that the statements
    install the ones that fill them. An older release keeps working on the
    result, because it names its columns and finds every trigger name. */
export function upgradeOperatorDecisionTables(db: Database): void {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'operator_decisions'").get()) return;
  const missing = missingLogColumns(db);
  if (!missing.length) return;
  for (const { table, column, type } of missing) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  for (const name of OPERATOR_DECISION_PROJECTION_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
}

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
    answer, revision 1, with the questions as they stood then. The deadline
    path always answers with `skip: true` (formDeadlineClock.ts), so a row
    whose author came through the deadline is a whole-form skip, as the live
    projection records it. A row whose questions, answers or author do not
    parse yields NULL and is counted. */
export const legatusImportRounds = `SELECT CASE WHEN json_valid(l.questions) AND json_valid(l.answers) AND json_valid(l.author) THEN
      CASE WHEN json_type(l.questions) = 'array' AND json_type(l.answers) = 'array' AND json_type(l.author) = 'object'
      THEN json_object('id', l.review_id, 'project', l.project, 'taskId', l.task_id, 'title', l.subject, 'createdAt', l.at,
        'questions', json(l.questions), 'variants', json('[]'), 'source', json('{}'),
        'decision', json_object('at', l.at, 'revision', 1, 'comment', '', 'answers', json(l.answers), 'decidedBy', json(l.author),
          'skipped', CASE WHEN json_extract(l.author, '$.via') = 'deadline' THEN json('true') ELSE json('false') END)) END END AS round,
    l.task_id AS task_id, NULL AS task_project
  FROM legatus_decision_log l WHERE l.review_id > ?1 AND l.review_id <= ?2`;

/** Per-page counts behind the import's exclusion report. */
export function roundCensusSql(rounds: string): string {
  return `SELECT
      coalesce(sum(CASE WHEN round IS NULL OR json_type(round, '$.id') IS NOT 'text'
        OR coalesce(json_type(round, '$.decision'), 'null') NOT IN ('object', 'null')
        OR (json_type(round, '$.decision') = 'object' AND json_type(round, '$.decision.at') IS NOT 'text')
        OR (${isDecided("round")} AND NOT (${isClosure("round")}) AND NOT ${wellFormed("round")}) THEN 1 ELSE 0 END), 0) AS malformed,
      coalesce(sum(CASE WHEN ${hasId("round")} AND ${isDecided("round")} AND ${isClosure("round")} THEN 1 ELSE 0 END), 0) AS closures
    FROM (${rounds})`;
}
