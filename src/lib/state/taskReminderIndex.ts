import type { Database } from "bun:sqlite";

const project = "json_extract(value_json,'$.project')";
const machine = "coalesce(json_extract(value_json,'$.machine'),'')";
const priority = "CASE json_extract(value_json,'$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END";
const open = `collection='tasks' AND json_valid(value_json) AND json_extract(value_json,'$.status') <> 'done'`;
const dated = `${open} AND json_type(value_json,'$.dueAt')='text' AND json_type(value_json,'$.status')='text'`;
// A hold ending by the due date needs no additional eligibility check.
const direct = `${dated} AND (task_hold_ms IS NULL OR task_hold_ms <= task_due_ms)`;
const since = "CAST(round((julianday(json_extract(value_json,'$.hold.since')) - 2440587.5) * 86400000) AS INTEGER)";
const waiting = "CAST(round((julianday(coalesce(json_extract(value_json,'$.statusBy.at'), json_extract(value_json,'$.createdAt'))) - 2440587.5) * 86400000) AS INTEGER)";
const idle = `${open} AND ${project} GLOB 'legatus:*'
  AND NOT EXISTS (SELECT 1 FROM json_each(value_json,'$.assignments') a
    WHERE a.type='object' AND json_extract(a.value,'$.state') IN ('delivered','spawning','handoff','linked'))`;

// Index the interval during which each reminder belongs in its queue. A
// binary tree with 2^54 leaves covers every JS Date millisecond, including
// negative dates. SQLite keeps all arithmetic here in 64-bit integers.
// Peel off the two unpaired endpoints, then move the remaining pairs up
// one level. The disjoint nodes cover [lo, hi) exactly. A point lookup
// visits 55 ancestors and finds each eligible row in exactly one of them.
const first = "(1 << 54)";
const end = "(1 << 55)";
const epoch = "(3 << 53)";
const ancestors = `nodes(node) AS (
  SELECT ${epoch} + CAST(?3 AS INTEGER)
  UNION ALL SELECT node >> 1 FROM nodes WHERE node > 1
)`;

function populate(filter: string) {
  return `INSERT INTO task_reminder_spans(queue,node,project,machine,priority,at,row_key,deadline)
    WITH RECURSIVE ranges(queue,project,machine,priority,at,row_key,deadline,lo,hi) AS (
      SELECT 'due',${project},${machine},${priority},task_due_ms,row_key,NULL,
        ${epoch}+task_hold_ms,${end}
      FROM state_rows WHERE ${filter} AND ${dated} AND task_hold_ms > task_due_ms
      UNION ALL
      SELECT 'hold',${project},${machine},0,${since},row_key,task_hold_ms,
        ${epoch}+task_hold_ms,coalesce(${epoch}+task_due_ms,${end})
      FROM state_rows WHERE ${filter} AND ${idle} AND task_hold_ms IS NOT NULL
        AND json_extract(value_json,'$.hold.kind') IN ('limit','postponed')
        AND json_extract(value_json,'$.hold.by') IN ('operator','agent','migration')
        AND ${since} IS NOT NULL
      UNION ALL
      SELECT 'waiting',${project},${machine},0,${waiting},row_key,NULL,
        ${first},coalesce(${epoch}+task_due_ms,${end})
      FROM state_rows WHERE ${filter} AND ${idle}
        AND json_extract(value_json,'$.status') IN ('inbox','assigned')
        AND json_type(value_json,'$.chosen')='true' AND json_extract(value_json,'$.hold') IS NULL
        AND ${waiting} IS NOT NULL
    ), levels AS (
      SELECT * FROM ranges WHERE lo < hi
      UNION ALL
      SELECT queue,project,machine,priority,at,row_key,deadline,(lo+1)>>1,hi>>1
      FROM levels WHERE ((lo+1)>>1) < (hi>>1)
    )
    SELECT queue,CASE side WHEN 0 THEN lo ELSE hi-1 END,project,machine,priority,at,row_key,deadline
    FROM levels CROSS JOIN (SELECT 0 AS side UNION ALL SELECT 1)
    WHERE (CASE side WHEN 0 THEN lo ELSE hi END) & 1`;
}

const refresh = `DELETE FROM task_reminder_spans WHERE row_key=NEW.row_key;
  ${populate("row_key=NEW.row_key")};`;
export const reminderSchema = [
  `CREATE INDEX IF NOT EXISTS state_rows_task_due ON state_rows(
    ${project}, ${machine}, ${priority}, task_due_ms, row_key) WHERE ${direct}`,
  `CREATE TABLE IF NOT EXISTS task_reminder_spans (
    queue TEXT, node INTEGER, project TEXT, machine TEXT, priority INTEGER,
    at INTEGER, row_key TEXT, deadline INTEGER, PRIMARY KEY(row_key,queue,node)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS task_reminder_seek ON task_reminder_spans(
    queue,node,project,machine,priority,at,row_key,deadline)`,
  `CREATE TRIGGER IF NOT EXISTS task_reminder_insert AFTER INSERT ON state_rows
    WHEN NEW.collection='tasks' BEGIN ${refresh} END`,
  `CREATE TRIGGER IF NOT EXISTS task_reminder_update AFTER UPDATE OF task_due_ms,task_hold_ms,value_json,collection,row_key ON state_rows
    WHEN NEW.collection='tasks' BEGIN ${refresh} END`,
  `CREATE TRIGGER IF NOT EXISTS task_reminder_move AFTER UPDATE OF collection,row_key ON state_rows
    WHEN OLD.collection='tasks' AND (NEW.collection!='tasks' OR OLD.row_key!=NEW.row_key)
    BEGIN DELETE FROM task_reminder_spans WHERE row_key=OLD.row_key; END`,
  `CREATE TRIGGER IF NOT EXISTS task_reminder_delete AFTER DELETE ON state_rows
    WHEN OLD.collection='tasks' BEGIN DELETE FROM task_reminder_spans WHERE row_key=OLD.row_key; END`,
];

export function backfillReminders(db: Database, names: Set<string>) {
  if (["spans", "insert", "update", "move", "delete"].every(part => names.has("task_reminder_" + part))) return;
  db.exec("DELETE FROM task_reminder_spans");
  db.exec(populate("1"));
}

// Seek each eligible partition in delivery order before merging. Split the
// sweep at the cursor date so a long tie also seeks directly to its row key.
function duePages(delayed: boolean) {
  const due = delayed ? "at" : "task_due_ms";
  const source = delayed
    ? `task_reminder_spans INDEXED BY task_reminder_seek
        WHERE queue='due' AND node=s.bucket AND project=s.project AND machine=s.machine AND priority=s.priority`
    : `state_rows INDEXED BY state_rows_task_due
        WHERE ${direct} AND ${project}=s.project AND ${machine}=s.machine AND ${priority}=s.priority`;
  const page = (condition: string, exclude?: number, tied = false) => `(
    SELECT json_group_array(json_object('key', row_key, 'due', due)) FROM (
      SELECT row_key, ${due} AS due FROM ${source}
        AND ${due} <= ?3 ${condition}
        ${exclude ? `AND row_key || ':' || CAST(${due} AS INTEGER) NOT IN (SELECT value FROM json_each(?${exclude}))` : ""}
      ORDER BY ${tied ? "" : due + ","} row_key LIMIT ${exclude ? 51 : 25}
    )
  )`;
  const rank = "json_extract(?6,'$[0]')";
  const date = "json_extract(?6,'$[1]')";
  return `SELECT s.priority,
    ${page("")} AS repeat_rows,
    ${page("", 7)} AS head_rows,
    ${page(`AND s.priority=${rank} AND ${due}=${date} AND row_key>json_extract(?6,'$[2]')`, 4, true)} AS same_rows,
    ${page(`AND s.priority >= coalesce(${rank}, -1) AND ${due}>CASE WHEN s.priority=${rank} THEN ${date} ELSE -9007199254740991 END`, 4)} AS later_rows
    FROM ${delayed ? "delayed" : "owners"} s`;
}

export const OVERDUE_TASK_KEYS_SQL = `
  WITH RECURSIVE ${ancestors}, owners AS MATERIALIZED (
    SELECT DISTINCT p.value AS project, m.value AS machine, q.value AS priority
    FROM json_each(?1) p, json_each(?2) m, json_each('[0,1,2]') q
  ), delayed AS MATERIALIZED (
    SELECT owners.*, nodes.node AS bucket FROM nodes CROSS JOIN owners
    WHERE EXISTS (SELECT 1 FROM task_reminder_spans INDEXED BY task_reminder_seek
      WHERE queue='due' AND node=nodes.node)
  ), pages AS MATERIALIZED (
    ${duePages(false)} UNION ALL ${duePages(true)}
  ), expanded AS MATERIALIZED (
    SELECT priority, CASE WHEN batch.key < 2 THEN batch.key ELSE 2 END AS pass,
      json_extract(item.value,'$.key') AS row_key, json_extract(item.value,'$.due') AS due
    FROM pages, json_each(json_array(repeat_rows, head_rows, same_rows, later_rows)) batch, json_each(batch.value) item
  ), head AS MATERIALIZED (
    SELECT row_key, priority, due FROM expanded WHERE pass=0 ORDER BY priority, due, row_key LIMIT 25
  ), discovery AS MATERIALIZED (
    SELECT row_key, priority, due FROM expanded WHERE pass=1 ORDER BY priority, due, row_key LIMIT 25
  ), sweep AS MATERIALIZED (
    SELECT row_key, priority, due FROM expanded WHERE pass=2 ORDER BY priority, due, row_key LIMIT 51
  ), combined AS (
    SELECT * FROM head UNION SELECT * FROM discovery UNION SELECT * FROM sweep
  )
  SELECT row_key, priority, due AS eligible_at,
    row_key=(SELECT row_key FROM sweep ORDER BY priority, due, row_key LIMIT 1) AS advance
  FROM combined ORDER BY priority, due, row_key LIMIT ?5
`;

function waitingPageSql(kind: "waiting" | "hold" | "wrap") {
  const waiting = kind === "waiting";
  return `WITH RECURSIVE ${ancestors}, pages AS MATERIALIZED (
    SELECT (
      SELECT json_group_array(json_array(at,row_key)) FROM (
        SELECT at,row_key FROM task_reminder_spans INDEXED BY task_reminder_seek
        WHERE queue='${waiting ? "waiting" : "hold"}' AND node=nodes.node AND project=?1
          AND machine=m.value AND priority=0
          AND ${waiting ? "at <= round((julianday(?5) - 2440587.5) * 86400000)" : `(at,row_key) ${kind === "hold" ? ">" : "<="} (?5,?6)`}
          AND row_key${waiting ? "" : " || ':' || deadline"} NOT IN (SELECT value FROM json_each(?4))
        ORDER BY at,row_key LIMIT ${waiting ? "51" : "?7"}
      )
    ) AS batch FROM nodes CROSS JOIN json_each(?2) m
  )
  SELECT json_extract(item.value,'$[1]') AS row_key FROM pages, json_each(batch) item
  ORDER BY json_extract(item.value,'$[0]'),row_key LIMIT ${waiting ? "51" : "?7"}`;
}

export const waitingPages = {
  waiting: waitingPageSql("waiting"),
  hold: waitingPageSql("hold"),
  wrap: waitingPageSql("wrap"),
};
