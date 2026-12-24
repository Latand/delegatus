import type { Database } from "bun:sqlite";
import { requestRows, ruleRows, scopeRows, validJson } from "./rolePanelSchema";

/* What the learned rules window counts, orders and marks rules by, as narrow
   rows beside the canonical ones (docs/design/role-memory-panel-reads.md).
   Triggers write them in the writer's own transaction, so older writers,
   imports and deletes are covered too. Nothing here is a source: a rule, a
   lesson request or a scope's history can rebuild every row. */

/** Whether a rule is in use (0), left (1), or repeated a rule in use when it
 * arrived and so never was in use (2). */
export const IN_USE = 0, REMOVED = 1;

const facts = (prefix: string, from = "") => {
  const json = validJson(prefix), field = (path: string) => `json_extract(${json}, '$.${path}')`;
  const changedAt = `coalesce(${field("changedAt")}, '')`, createdAt = `coalesce(${field("createdAt")}, '')`;
  const mergedAt = `coalesce(${field("mergedAt")}, ${changedAt})`;
  return `INSERT INTO role_memory_rule_facts
  SELECT substr(${prefix}row_key, 3), ${field("scope")},
    CASE WHEN ${field("state")}='active' THEN 0 WHEN ${field("state")}='merged' AND ${mergedAt}=${createdAt} THEN 2 ELSE 1 END,
    ${createdAt},
    /* The wording in force began when the last displaced one was saved. */
    CASE WHEN json_array_length(${json}, '$.versions') > 0 THEN coalesce((SELECT json_extract(displaced.value_json, '$.changedAt')
      FROM state_rows displaced WHERE displaced.collection='role_memory' AND json_valid(displaced.value_json)
        AND displaced.row_key='r:' || ${field("versions[#-1]")}), ${changedAt}) ELSE ${createdAt} END,
    CASE ${field("state")} WHEN 'active' THEN '' WHEN 'merged' THEN ${mergedAt} ELSE coalesce(${field("departures[#-1].at")}, ${changedAt}) END,
    coalesce(json_array_length(${json}, '$.hints'), 0) > 0, ${field("check.at")}, ${field("check.through")}
  ${from} WHERE ${ruleRows(prefix)} AND ${field("kind")}='rule' AND ${field("versionOf")} IS NULL AND ${field("scope")} IS NOT NULL`;
};

/* A copied store can bring a rule before the wording it displaced. */
const displaced = (prefix: string) => {
  const json = validJson(prefix);
  return `UPDATE role_memory_rule_facts SET worded_at=coalesce(json_extract(${json}, '$.changedAt'), worded_at)
    WHERE rule_id=json_extract(${json}, '$.versionOf') AND EXISTS (SELECT 1 FROM state_rows owner WHERE owner.collection='role_memory'
      AND owner.row_key='r:' || rule_id AND json_extract(${validJson("owner.")}, '$.versions[#-1]')=substr(${prefix}row_key, 3))`;
};

/* A report counts from when it was given: the request itself is older. */
const usage = (prefix: string, from = "") => {
  const json = validJson(prefix);
  const marks = (path: string, misled: number) => `SELECT mark.value, ${misled}, coalesce(json_extract(${json}, '$.usageAt'), json_extract(${json}, '$.at'), ''), ${prefix}row_key
    FROM ${from ? `${from} CROSS JOIN` : ""} json_each(${json}, '$.${path}') AS mark WHERE ${requestRows(prefix)} AND mark.type='text'`;
  return `INSERT INTO role_memory_rule_usage ${marks("applied", 0)} UNION ${marks("misled", 1)}`;
};

/** The entry's id lists, in the order `changeLists` names them. */
export const changeLists = ["added", "rewritten", "archived", "restored", "created", "merged", "moved", "split"] as const;
/* One history entry that changed a rule. `entry` is a json_each row whose
   value is the entry. An agent's `merged` names lessons that repeated a rule
   in use, which changed nothing a reader sees. A history joined from two copies
   can hold two entries of one revision and time, so the key also names the
   first rule. Entries already kept are skipped by hand: the writer's own upsert
   would override an OR IGNORE here. */
const change = (scope: string, source: string) => {
  const field = (path: string) => `json_extract(entry.value, '$.${path}')`;
  const size = (path: string) => `coalesce(json_array_length(entry.value, '$.${path}'), 0)`;
  const lists = `json_extract(entry.value, ${changeLists.map(list => `'$.${list}'`).join(", ")})`;
  return `INSERT INTO role_memory_rule_changes SELECT * FROM (
  SELECT coalesce(${field("revisionScope")}, ${scope}) || ' ' || printf('%010d', ${field("revision")}) || ' ' || ${field("at")}
      || ' ' || substr(${lists}, instr(${lists}, '"r_') + 1, 18) AS entry_key,
    ${scope} AS scope, ${field("at")} AS at, ${field("by")} AS by, ${field("pass")} AS pass, ${lists} AS lists_json
  FROM ${source} AS entry WHERE entry.type='object' AND ${field("by")} IN ('agent', 'operator', 'curator')
    AND json_type(entry.value, '$.at')='text' AND json_type(entry.value, '$.revision')='integer'
    AND ${changeLists.filter(list => list !== "merged").map(size).join(" + ")} + CASE ${field("by")} WHEN 'curator' THEN ${size("merged")} ELSE 0 END > 0
  GROUP BY 1) AS found WHERE NOT EXISTS (SELECT 1 FROM role_memory_rule_changes kept WHERE kept.entry_key=found.entry_key)`;
};
/* When a curator last read a level. The level's own row says it too, beside a history that can hold megabytes. */
const level = (prefix: string, from = "") => `INSERT INTO role_memory_rule_levels
  SELECT substr(${prefix}row_key, 3), coalesce(json_extract(${validJson(prefix)}, '$.curatedAt'), '') ${from} WHERE ${scopeRows(prefix)}`;
const historyRows = (prefix = "") => `${prefix}collection='role_memory_history' AND ${prefix}row_key >= 'h:' AND ${prefix}row_key < 'h;'`;
const one = (value: string) => `json_each(json_array(${value}))`;

const projection = {
  role_memory_rule_facts: `CREATE TABLE IF NOT EXISTS role_memory_rule_facts (
    rule_id TEXT PRIMARY KEY, scope TEXT NOT NULL, gone INTEGER NOT NULL, created_at TEXT NOT NULL, worded_at TEXT NOT NULL,
    left_at TEXT NOT NULL, hinted INTEGER NOT NULL, checked_at TEXT, covered_at TEXT
  ) WITHOUT ROWID`,
  role_memory_rule_facts_scope: `CREATE INDEX IF NOT EXISTS role_memory_rule_facts_scope
    ON role_memory_rule_facts(scope, gone, created_at, rule_id)`,
  role_memory_rule_facts_left: `CREATE INDEX IF NOT EXISTS role_memory_rule_facts_left
    ON role_memory_rule_facts(scope, gone, left_at, rule_id)`,
  role_memory_rule_facts_insert: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_facts_insert AFTER INSERT ON state_rows
    WHEN ${ruleRows("NEW.")} BEGIN
      DELETE FROM role_memory_rule_facts WHERE rule_id=substr(NEW.row_key, 3);
      ${facts("NEW.")};
      ${displaced("NEW.")};
    END`,
  role_memory_rule_facts_update: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_facts_update AFTER UPDATE ON state_rows
    WHEN (${ruleRows("OLD.")}) OR (${ruleRows("NEW.")}) BEGIN
      DELETE FROM role_memory_rule_facts WHERE rule_id=substr(OLD.row_key, 3) AND ${ruleRows("OLD.")};
      ${facts("NEW.")};
    END`,
  role_memory_rule_facts_delete: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_facts_delete AFTER DELETE ON state_rows
    WHEN ${ruleRows("OLD.")} BEGIN
      DELETE FROM role_memory_rule_facts WHERE rule_id=substr(OLD.row_key, 3);
    END`,
  /* A level can hold thousands of rules that left, so their number is kept and not counted. */
  role_memory_rule_counts: `CREATE TABLE IF NOT EXISTS role_memory_rule_counts (scope TEXT, gone INTEGER, count INTEGER NOT NULL, PRIMARY KEY(scope, gone)) WITHOUT ROWID`,
  role_memory_rule_counts_add: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_counts_add AFTER INSERT ON role_memory_rule_facts BEGIN
      INSERT INTO role_memory_rule_counts SELECT NEW.scope, NEW.gone, 0 WHERE NOT EXISTS (SELECT 1 FROM role_memory_rule_counts WHERE scope=NEW.scope AND gone=NEW.gone);
      UPDATE role_memory_rule_counts SET count=count+1 WHERE scope=NEW.scope AND gone=NEW.gone;
    END`,
  role_memory_rule_counts_take: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_counts_take AFTER DELETE ON role_memory_rule_facts BEGIN
      UPDATE role_memory_rule_counts SET count=count-1 WHERE scope=OLD.scope AND gone=OLD.gone;
    END`,
  role_memory_rule_usage: `CREATE TABLE IF NOT EXISTS role_memory_rule_usage (
    rule_id TEXT, misled INTEGER, at TEXT, row_key TEXT, PRIMARY KEY(rule_id, misled, at, row_key)
  ) WITHOUT ROWID`,
  role_memory_rule_usage_request: `CREATE INDEX IF NOT EXISTS role_memory_rule_usage_request ON role_memory_rule_usage(row_key)`,
  role_memory_rule_usage_insert: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_usage_insert AFTER INSERT ON state_rows
    WHEN ${requestRows("NEW.")} BEGIN
      DELETE FROM role_memory_rule_usage WHERE row_key=NEW.row_key;
      ${usage("NEW.")};
    END`,
  role_memory_rule_usage_update: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_usage_update AFTER UPDATE ON state_rows
    WHEN (${requestRows("OLD.")}) OR (${requestRows("NEW.")}) BEGIN
      DELETE FROM role_memory_rule_usage WHERE row_key=OLD.row_key;
      ${usage("NEW.")};
    END`,
  role_memory_rule_usage_delete: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_usage_delete AFTER DELETE ON state_rows
    WHEN ${requestRows("OLD.")} BEGIN
      DELETE FROM role_memory_rule_usage WHERE row_key=OLD.row_key;
    END`,
  role_memory_rule_levels: `CREATE TABLE IF NOT EXISTS role_memory_rule_levels (scope TEXT PRIMARY KEY, curated_at TEXT NOT NULL) WITHOUT ROWID`,
  role_memory_rule_levels_delete: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_levels_delete AFTER DELETE ON state_rows
    WHEN ${scopeRows("OLD.")} BEGIN
      DELETE FROM role_memory_rule_levels WHERE scope=substr(OLD.row_key, 3);
    END`,
  /* The changes people can read back, one row per history entry. A later mark
     on an entry (an undone run) is read from the run itself, so a row never
     changes. Writers append one entry per write, so an update reads only the
     last one and a long history in the scope row is not walked again. */
  role_memory_rule_changes: `CREATE TABLE IF NOT EXISTS role_memory_rule_changes (
    entry_key TEXT PRIMARY KEY, scope TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL, pass TEXT, lists_json TEXT NOT NULL
  ) WITHOUT ROWID`,
  role_memory_rule_changes_scope: `CREATE INDEX IF NOT EXISTS role_memory_rule_changes_scope
    ON role_memory_rule_changes(scope, at, entry_key)`,
  role_memory_rule_changes_pass: `CREATE INDEX IF NOT EXISTS role_memory_rule_changes_pass
    ON role_memory_rule_changes(pass, at, entry_key) WHERE pass IS NOT NULL`,
  role_memory_rule_changes_insert: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_changes_insert AFTER INSERT ON state_rows
    WHEN ${scopeRows("NEW.")} BEGIN
      DELETE FROM role_memory_rule_levels WHERE scope=substr(NEW.row_key, 3);
      ${level("NEW.")};
      ${change("substr(NEW.row_key, 3)", `json_each(${validJson("NEW.")}, '$.history')`)};
    END`,
  role_memory_rule_changes_update: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_changes_update AFTER UPDATE ON state_rows
    WHEN ${scopeRows("NEW.")} BEGIN
      DELETE FROM role_memory_rule_levels WHERE scope=substr(NEW.row_key, 3);
      ${level("NEW.")};
      ${change("substr(NEW.row_key, 3)", one(`json_extract(${validJson("NEW.")}, '$.history[#-1]')`))};
    END`,
  role_memory_rule_changes_moved: `CREATE TRIGGER IF NOT EXISTS role_memory_rule_changes_moved AFTER INSERT ON state_rows
    WHEN ${historyRows("NEW.")} BEGIN
      ${change(`json_extract(${validJson("NEW.")}, '$.scope')`, one(`json_extract(${validJson("NEW.")}, '$.entry')`))};
    END`,
};
export const ruleFactsSchema = Object.values(projection);

export function backfillRuleFacts(db: Database, prior: ReadonlySet<string>) {
  if (Object.keys(projection).every(name => prior.has(name))) return;
  db.exec(`DELETE FROM role_memory_rule_facts;
    DELETE FROM role_memory_rule_counts;
    DELETE FROM role_memory_rule_usage;
    DELETE FROM role_memory_rule_levels;
    DELETE FROM role_memory_rule_changes;
    ${level("s.", "FROM state_rows AS s")};
    ${facts("s.", "FROM state_rows AS s")};
    ${usage("s.", "state_rows AS s")};
    ${change("substr(s.row_key, 3)", `(SELECT row_key, value_json FROM state_rows WHERE ${scopeRows()}) AS s CROSS JOIN json_each(${validJson("s.")}, '$.history')`)};
    ${change(`json_extract(${validJson("s.")}, '$.scope')`, `(SELECT row_key, value_json FROM state_rows WHERE ${historyRows()}) AS s CROSS JOIN ${one(`json_extract(${validJson("s.")}, '$.entry')`)}`)};`);
}
