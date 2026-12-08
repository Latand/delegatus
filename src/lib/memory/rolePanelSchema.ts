import type { Database } from "bun:sqlite";

const memoryRows = (prefix: string) => `${prefix}collection='role_memory'`;
const scopeRows = (prefix = "") => `${memoryRows(prefix)} AND ${prefix}row_key >= 's:' AND ${prefix}row_key < 's;'`;
const ruleRows = (prefix = "") => `${memoryRows(prefix)} AND ${prefix}row_key >= 'r:' AND ${prefix}row_key < 'r;'`;
export const leftScope = "json_extract(value_json, '$.scope')";
export const ruleChangedAt = "coalesce(json_extract(value_json, '$.changedAt'), '')";
export const leftRules = `${ruleRows()} AND json_valid(value_json) AND json_extract(value_json, '$.kind')='rule'
  AND json_extract(value_json, '$.versionOf') IS NULL AND json_extract(value_json, '$.state') <> 'active'`;
export const passProject = "json_extract(value_json, '$.project')";
export const passClaimedAt = "coalesce(json_extract(value_json, '$.claimedAt'), '')";
export const passRows = `collection='role_memory_curation' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
  AND json_extract(value_json, '$.kind')='pass'`;

const validJson = (prefix: string) => `CASE WHEN json_valid(${prefix}value_json) THEN ${prefix}value_json END`;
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
  `CREATE INDEX IF NOT EXISTS role_memory_panel_pass
    ON state_rows(${passProject}, ${passClaimedAt} DESC, row_key DESC) WHERE ${passRows}`,
];

export function backfillRolePanel(db: Database, prior: ReadonlySet<string>) {
  if (Object.keys(projectionSchema).every(name => prior.has(name))) return;
  db.exec(`DELETE FROM role_memory_panel_scopes;
    DELETE FROM role_memory_panel_members;
    ${scopes("s.", "FROM state_rows AS s")};
    ${members("s.", "state_rows AS s CROSS JOIN")};`);
}
