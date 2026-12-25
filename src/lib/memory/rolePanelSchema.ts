import type { Database } from "bun:sqlite";

const memoryRows = (prefix: string) => `${prefix}collection='role_memory'`;
export const scopeRows = (prefix = "") => `${memoryRows(prefix)} AND ${prefix}row_key >= 's:' AND ${prefix}row_key < 's;'`;
export const ruleRows = (prefix = "") => `${memoryRows(prefix)} AND ${prefix}row_key >= 'r:' AND ${prefix}row_key < 'r;'`;
export const requestRows = (prefix = "") => `${memoryRows(prefix)} AND ${prefix}row_key >= 'q:' AND ${prefix}row_key < 'q;'`;
export const leftScope = "json_extract(value_json, '$.scope')";
export const ruleChangedAt = "coalesce(json_extract(value_json, '$.changedAt'), '')";
export const leftRules = `${ruleRows()} AND json_valid(value_json) AND json_extract(value_json, '$.kind')='rule'
  AND json_extract(value_json, '$.versionOf') IS NULL AND json_extract(value_json, '$.state') <> 'active'`;
export const passProject = "json_extract(value_json, '$.project')";
export const passClaimedAt = "coalesce(json_extract(value_json, '$.claimedAt'), '')";
export const passRows = `collection='role_memory_curation' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
  AND json_extract(value_json, '$.kind')='pass'`;
/** Runs that broke off, by when they ended. */
export const passEndedAt = "coalesce(json_extract(value_json, '$.endedAt'), json_extract(value_json, '$.claimedAt'), '')";
export const unfinishedPassRows = `${passRows} AND json_extract(value_json, '$.state') IN ('failed', 'partial')`;

export const validJson = (prefix: string) => `CASE WHEN json_valid(${prefix}value_json) THEN ${prefix}value_json END`;
const scopes = (prefix: string, from = "") => `INSERT INTO role_memory_panel_scopes
  SELECT ${prefix}row_key, ${prefix}row_revision,
    json_extract(${validJson(prefix)}, '$.revision'), json_array_length(${validJson(prefix)}, '$.active'),
    CASE WHEN ${prefix}row_key GLOB 's:role:*'
      THEN rtrim(${prefix}row_key, replace(${prefix}row_key, ':', '')) END
  ${from} WHERE ${scopeRows(prefix)}`;
const members = (prefix: string, from = "") => `INSERT INTO role_memory_panel_members
  SELECT ${prefix}row_key, member.key, member.value
  FROM ${from} json_each(${validJson(prefix)}, CASE WHEN ${scopeRows(prefix)} THEN '$.active' ELSE '$.versions' END) AS member
  WHERE ${memoryRows(prefix)} AND ${prefix}row_key >= 'r:' AND ${prefix}row_key < 's;'
    AND (${scopeRows(prefix)} OR ${ruleRows(prefix)}) AND typeof(member.key)='integer' AND member.type='text'`;
/* Each rule a lesson request left or rewrote, with the task it counts for.
   The requests carry the ids in arrays, which no index over them can reach. */
const requests = (prefix: string, from = "") => {
  const json = validJson(prefix);
  const task = `${prefix}row_key, coalesce(json_extract(${json}, '$.taskId'), 'pipeline:' || json_extract(${json}, '$.pipelineId')),
    coalesce(json_extract(${json}, '$.at'), '')`;
  return `INSERT INTO role_memory_panel_requests
  SELECT answer.value, ${task} FROM ${from ? `${from} CROSS JOIN` : ""} json_each(${json}, '$.ruleIds') AS answer
  WHERE ${requestRows(prefix)} AND answer.type='text'
  UNION SELECT json_extract(${json}, '$.rewrote'), ${task} ${from ? `FROM ${from}` : ""}
  WHERE ${requestRows(prefix)} AND json_type(${json}, '$.rewrote')='text'`;
};
const clear = (prefix: string) => `DELETE FROM role_memory_panel_scopes WHERE row_key=${prefix}row_key;
  DELETE FROM role_memory_panel_members WHERE owner_key=${prefix}row_key;`;

// The state rows remain authoritative. The same triggers cover ordinary
// edits, older writers, succession, imports and physical deletes.
const projectionSchema = {
  role_memory_panel_scopes: `CREATE TABLE IF NOT EXISTS role_memory_panel_scopes (
    row_key TEXT PRIMARY KEY, row_revision INTEGER NOT NULL, revision INTEGER, active_count INTEGER, role_prefix TEXT
  ) WITHOUT ROWID`,
  role_memory_panel_members: `CREATE TABLE IF NOT EXISTS role_memory_panel_members (
    owner_key TEXT, position INTEGER, member_id TEXT NOT NULL, PRIMARY KEY(owner_key, position)
  ) WITHOUT ROWID`,
  role_memory_panel_role_prefix: `CREATE INDEX IF NOT EXISTS role_memory_panel_role_prefix
    ON role_memory_panel_scopes(role_prefix, row_key)`,
  role_memory_panel_requests: `CREATE TABLE IF NOT EXISTS role_memory_panel_requests (
    rule_id TEXT, row_key TEXT, task_key TEXT, at TEXT NOT NULL, PRIMARY KEY(rule_id, row_key)
  ) WITHOUT ROWID`,
  role_memory_panel_request_key: `CREATE INDEX IF NOT EXISTS role_memory_panel_request_key
    ON role_memory_panel_requests(row_key)`,
  role_memory_panel_request_insert: `CREATE TRIGGER IF NOT EXISTS role_memory_panel_request_insert AFTER INSERT ON state_rows
    WHEN ${requestRows("NEW.")} BEGIN
      DELETE FROM role_memory_panel_requests WHERE row_key=NEW.row_key;
      ${requests("NEW.")};
    END`,
  role_memory_panel_request_update: `CREATE TRIGGER IF NOT EXISTS role_memory_panel_request_update AFTER UPDATE ON state_rows
    WHEN (${requestRows("OLD.")}) OR (${requestRows("NEW.")}) BEGIN
      DELETE FROM role_memory_panel_requests WHERE row_key=OLD.row_key;
      ${requests("NEW.")};
    END`,
  role_memory_panel_request_delete: `CREATE TRIGGER IF NOT EXISTS role_memory_panel_request_delete AFTER DELETE ON state_rows
    WHEN ${requestRows("OLD.")} BEGIN
      DELETE FROM role_memory_panel_requests WHERE row_key=OLD.row_key;
    END`,
  role_memory_panel_insert: `CREATE TRIGGER IF NOT EXISTS role_memory_panel_insert AFTER INSERT ON state_rows
    WHEN ${scopeRows("NEW.")} OR ${ruleRows("NEW.")} BEGIN
      ${clear("NEW.")}
      ${scopes("NEW.")};
      ${members("NEW.")};
    END`,
  role_memory_panel_update: `CREATE TRIGGER IF NOT EXISTS role_memory_panel_update AFTER UPDATE ON state_rows
    WHEN (${scopeRows("OLD.")}) OR (${ruleRows("OLD.")}) OR (${scopeRows("NEW.")}) OR (${ruleRows("NEW.")}) BEGIN
      DELETE FROM role_memory_panel_scopes WHERE row_key=OLD.row_key AND ${scopeRows("OLD.")};
      DELETE FROM role_memory_panel_members WHERE owner_key=OLD.row_key AND ((${scopeRows("OLD.")}) OR (${ruleRows("OLD.")}));
      ${scopes("NEW.")};
      ${members("NEW.")};
    END`,
  role_memory_panel_delete: `CREATE TRIGGER IF NOT EXISTS role_memory_panel_delete AFTER DELETE ON state_rows
    WHEN ${scopeRows("OLD.")} OR ${ruleRows("OLD.")} BEGIN
      ${clear("OLD.")}
    END`,
};

export const rolePanelSchema = [
  ...Object.values(projectionSchema),
  `CREATE INDEX IF NOT EXISTS role_memory_panel_left
    ON state_rows(${leftScope}, ${ruleChangedAt} DESC, row_key DESC) WHERE ${leftRules}`,
  /* Where an earlier text of a rule stands among the others. The feed asks it for each rewording. */
  `CREATE INDEX IF NOT EXISTS role_memory_panel_wording
    ON role_memory_panel_members(owner_key, member_id) WHERE owner_key >= 'r:' AND owner_key < 'r;'`,
  `CREATE INDEX IF NOT EXISTS role_memory_panel_pass
    ON state_rows(${passProject}, ${passClaimedAt} DESC, row_key DESC) WHERE ${passRows}`,
  `CREATE INDEX IF NOT EXISTS role_memory_panel_unfinished
    ON state_rows(${passProject}, ${passEndedAt} DESC, row_key DESC) WHERE ${unfinishedPassRows}`,
];

export function backfillRolePanel(db: Database, prior: ReadonlySet<string>) {
  if (Object.keys(projectionSchema).every(name => prior.has(name))) return;
  db.exec(`DELETE FROM role_memory_panel_scopes;
    DELETE FROM role_memory_panel_members;
    DELETE FROM role_memory_panel_requests;
    ${scopes("s.", "FROM state_rows AS s")};
    ${members("s.", "state_rows AS s CROSS JOIN")};
    ${requests("s.", "state_rows AS s")};`);
}
