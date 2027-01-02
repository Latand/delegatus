// Expression indexes are installed under the state schema's writer fence.
// SQLite maintains them on import and for every writer of state_rows.
export const taskListFields = {
  project: "json_extract(value_json,'$.project')",
  status: "json_extract(value_json,'$.status')",
  time: "json_extract(value_json,'$.updatedAt')",
  id: "json_extract(value_json,'$.id')",
};
export const taskListPredicate = `collection='tasks' AND row_key GLOB 't:*' AND json_valid(value_json)
  AND json_type(value_json,'$.updatedAt')='text' AND json_type(value_json,'$.id')='text'`;
const { project, status, time, id } = taskListFields;
export const taskListIndex = { installation: "state_rows_task_list_v1", project: "state_rows_task_list_project_v1", facts: "state_rows_task_facts_v1" };

/** What a seat check asks of a task it does not load (`./taskFacts.ts`). The
 * marker is the text after the first line-leading `monitor-ref:`, cut to one
 * short read; with the count of mentions it tells the reader whether that text
 * settles the card's ref or the parser has to see the whole card. `assigned`
 * matches keys of the flat assignment rows: a quote inside a stored string is
 * escaped, so no text can spell one. A round counts while its stored text
 * names a delivery that is neither sent nor acknowledged, which is a superset
 * for the reader to judge. */
export const MARKER_WINDOW = 80;
const markerAfter = (field: string) => {
  const text = `(char(10)||coalesce(json_extract(value_json,'$.${field}'),''))`;
  return `CASE WHEN instr(${text},char(10)||'monitor-ref:')>0 THEN substr(${text},instr(${text},char(10)||'monitor-ref:')+13,${MARKER_WINDOW}) END`;
};
const names = (field: string, states: readonly string[]) =>
  `(${states.map(state => `instr(coalesce(json_extract(value_json,'$.${field}'),''),'"state":"${state}"')>0`).join(" OR ")})`;
// The provenance a stored task keeps (`isTaskStatusBy`), then its creation.
const statusAt = `CASE WHEN json_type(value_json,'$.statusBy.at')='text'
  AND (json_type(value_json,'$.statusBy.from')='null' OR json_extract(value_json,'$.statusBy.from') IN ('inbox','assigned','blocked','done'))
  AND (json_extract(value_json,'$.statusBy.actor.kind')='operator'
    OR (json_extract(value_json,'$.statusBy.actor.kind')='agent' AND json_type(value_json,'$.statusBy.actor.conversationId') IN ('null','text')))
  THEN json_extract(value_json,'$.statusBy.at') END`;
const taskFactFields = {
  project,
  status,
  updated_at: time,
  waiting_since: `coalesce(${statusAt},json_extract(value_json,'$.createdAt'),${time})`,
  shown: "(coalesce(json_extract(value_json,'$.board'),'')<>'hidden' AND coalesce(json_type(value_json,'$.groupHidden'),'null')='null')",
  chosen: "coalesce(json_type(value_json,'$.chosen')='true',0)",
  assigned: names("assignments", ["delivered", "spawning", "handoff", "linked"]),
  hold: "CASE WHEN json_type(value_json,'$.hold')='object' THEN json_extract(value_json,'$.hold') END",
  marker: `coalesce(${markerAfter("text")},${markerAfter("details")})`,
  mentions: "((length(value_json)-length(replace(value_json,'monitor-ref:','')))/12)",
  unsettled: names("prototypeReviews", ["failed", "uncertain", "no-orchestrator", "pending"]),
};
/** SQLite answers from the index alone only when it holds every term of the
 * query, the filter included: hence the collection and the validity columns,
 * and no stored text in the index's own WHERE. */
const taskFactColumns = Object.entries(taskFactFields).map(([name, sql]) => [name, `CASE WHEN json_valid(value_json) THEN ${sql} END`] as const);
export const taskFactsSql = `SELECT row_key,row_order,${taskFactColumns.map(([name, sql]) => `${sql} AS ${name}`).join(",")}
  FROM state_rows INDEXED BY ${taskListIndex.facts} WHERE collection='tasks' AND row_key GLOB 't:*' AND json_valid(value_json)`;

const definitions = {
  [taskListIndex.installation]: `ON state_rows(${status},${time} DESC,${id} DESC,${project}) WHERE ${taskListPredicate}`,
  [taskListIndex.project]: `ON state_rows(${project},${status},${time} DESC,${id} DESC) WHERE ${taskListPredicate}`,
  [taskListIndex.facts]: `ON state_rows(collection,row_key,row_order,json_valid(value_json),${taskFactColumns.map(([, sql]) => sql).join(",")}) WHERE collection='tasks'`,
};
export const taskListIndexes = Object.entries(definitions).map(([name, definition]) => `CREATE INDEX IF NOT EXISTS ${name} ${definition}`);
export function taskListIndexCurrent(name: string, sql: string | undefined) {
  return sql === `CREATE INDEX ${name} ${definitions[name]}`;
}

export function taskListSeekSql(scoped: boolean, phase: "head" | "tied" | "older") {
  const index = scoped ? taskListIndex.project : taskListIndex.installation;
  const range = phase === "tied" ? `${time}=? AND ${id}<?`
    : phase === "older" ? `${time}<? AND ${time}>=?` : `${time}>=?`;
  // When time is fixed, ordering by both expressions creates a temp sort on
  // SQLite 3.45. Order by id alone to stop the seek at LIMIT within the tie.
  const order = phase === "tied" ? `${id} DESC` : `${time} DESC,${id} DESC`;
  return `SELECT ${id} AS id,${time} AS time,${project} AS project,${status} AS status
    FROM state_rows INDEXED BY ${index}
    WHERE ${taskListPredicate} ${scoped ? `AND ${project}=?` : ""} AND ${status}=? AND ${range}
    ORDER BY ${order} LIMIT ?`;
}
