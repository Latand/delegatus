// Keep the original open prefix intervals and collection order, even for
// moved rules whose source and current scope differ.
const range = (prefix: string) => `row_key > '${prefix}:' AND row_key < '${prefix}:\uffff'`;
const rules = `collection='role_memory' AND ${range("r")} AND json_valid(value_json)`;
const current = "json_extract(value_json,'$.versionOf') IS NULL";
const scope = "json_extract(value_json,'$.scope')";
const target = "json_extract(value_json,'$.mergedInto')";
const parents = `${rules} AND ${current} AND ${target} IS NOT NULL`;
// Strip all non-colon characters from the right up to the final separator.
// Project keys themselves may contain colons.
const role = `substr(${scope}, length(rtrim(${scope}, replace(${scope}, ':', ''))) + 1)`;
const active = `${rules} AND ${current} AND json_extract(value_json,'$.state')='active' AND ${scope} GLOB 'role:*:*'`;
const problems = `collection='role_memory' AND row_key > 'q:' AND row_key < 'r;'
  AND json_valid(value_json) AND json_type(value_json,'$.problem') IS NOT NULL`;

export const roleViewIndexes = {
  role_view_scope: `(${scope}, json_extract(value_json,'$.versionOf'), row_key) WHERE ${rules}`,
  role_view_parent: `(${target}, row_key) WHERE ${parents}`,
  role_view_active: `(${role}, row_key) WHERE ${active}`,
  role_view_problem: `(row_key) WHERE ${problems}`,
};

// Sort the matches explicitly. Letting the collection-order index satisfy
// ORDER BY can turn a selective lookup into a walk of the entire collection.
const keys = (index: string, where: string) => `SELECT row_key FROM state_rows INDEXED BY ${index} WHERE ${where} ORDER BY row_order, row_key`;
// IN can become a skip-scan after ANALYZE. Drive one seek per distinct
// scope and sort the combined matches in collection order.
const byScope = (extra = "") => `SELECT row_key FROM (SELECT DISTINCT value FROM json_each(?)) wanted
  CROSS JOIN state_rows INDEXED BY role_view_scope
  WHERE ${rules} AND ${scope}=wanted.value${extra} ORDER BY row_order, row_key`;

export const roleViewQueries = {
  scopes: keys("sqlite_autoindex_state_rows_1", `collection='role_memory' AND ${range("s")}`),
  rules: byScope(),
  inventory: byScope(` AND ${current}`),
  parents: keys("role_view_parent", `${parents} AND ${target} IN (SELECT value FROM json_each(?))`),
  // The panel already indexes both ruleIds and rewrote in each writer's
  // transaction. A request can match several members of the same lineage.
  requests: `SELECT DISTINCT s.row_key, s.row_order FROM json_each(?) wanted
    CROSS JOIN role_memory_panel_requests p CROSS JOIN state_rows s
    WHERE p.rule_id=wanted.value AND s.collection='role_memory' AND s.row_key=p.row_key
      AND s.row_key > 'q:' AND s.row_key < 'q:\uffff'
    ORDER BY s.row_order, s.row_key`,
  active: keys("role_view_active", `${active} AND ${role}=?`),
  problems: `SELECT row_key FROM state_rows INDEXED BY role_view_problem WHERE ${problems} AND (${range("q")} OR ${range("r")})
    ORDER BY substr(row_key,1,1), row_order, row_key`,
};

// Non-owners may read between any two index commits. Retry only the
// missing hint on this statement so the next read picks up publication.
export function pendingRoleViewQuery(query: keyof typeof roleViewQueries, error: unknown): string {
  const sql = roleViewQueries[query];
  const index = sql.match(/INDEXED BY (role_view_\w+)/)?.[1];
  if (!index || !(error instanceof Error) || error.message !== `no such index: ${index}`) throw error;
  if (query === "rules" || query === "inventory") {
    // Keep a single range scan even for a long list of requested scopes.
    const scoped = `${rules} AND ${scope} IN (SELECT value FROM json_each(?))`;
    return keys("sqlite_autoindex_state_rows_1", query === "rules" ? scoped : `${scoped} AND ${current}`);
  }
  return sql.replace(`INDEXED BY ${index}`, "INDEXED BY sqlite_autoindex_state_rows_1");
}
