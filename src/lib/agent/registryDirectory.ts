import type { Database } from "bun:sqlite";
import path from "node:path";

export type ProtectionCollection = "entries" | "conversations";

/** A covering range for the common case. A null shape calls for the full
 * normalizer (notably legacy hosts, survivors, claims, migrations and profiles
 * with validation). Preserve absent fields separately from explicit nulls. */
function directoryColumns(collection: ProtectionCollection) {
  const entry = collection === "entries";
  const profile = entry ? "$.launchProfile" : "$.generations[#-1].launchProfile";
  const cwd = `json_extract(value_json,'${entry ? "$.cwd" : profile + ".cwd"}')`;
  const validProfile = `json_type(value_json,'${entry ? "$.cwd" : profile + ".cwd"}')='text'
    AND json_type(value_json,'${profile}.agentMemoryMaxBytes') IS NULL
    AND json_type(value_json,'${profile}.startContext') IS NULL`;
  const shape = entry ? `CASE WHEN ${validProfile}
    AND json_extract(value_json,'$.host') IS NULL AND json_extract(value_json,'$.structuredHost') IS NULL
    AND json_type(value_json,'$.structuredTerminationSurvivors') IS NULL
    AND json_extract(value_json,'$.pendingAction') IS NULL AND json_extract(value_json,'$.claimOwner') IS NULL
    AND json_type(value_json,'$.status')='text'
    AND coalesce(json_type(value_json,'$.updatedAt'),'text')='text'
    THEN (json_type(value_json,'$.pendingAction') IS NOT NULL) + 2*(json_type(value_json,'$.claimOwner') IS NOT NULL) END`
    : `CASE WHEN ${validProfile}
    AND json_array_length(value_json,'$.generations')=1 AND json_extract(value_json,'$.migration') IS NULL
    AND json_type(value_json,'$.engine')='text' AND json_type(value_json,'$.turn.state')='text'
    AND json_type(value_json,'$.generations[#-1].id')='text' THEN 1 END`;
  const paths = entry ? ["status", "updatedAt"] : ["engine", "turn.state", "generations[#-1].id"];
  const fields = paths.map(field => `json_extract(value_json,'$.${field}')`).join(",");
  return { cwd, shape, fields };
}

const batchSize = 256;
const collections = ["entries", "conversations"] as const;
const sources = ["registry_rows", "registry_cold"] as const;
type Source = typeof sources[number];

// Only current versions belong in the range index. The compatibility copy
// can become current again when a mapping goes away. Keep SQLite's original
// storage classes. NULL becomes numeric zero, which can never match a text
// range. The primary key covers each cwd seek, including exact matches.
const facts = `CREATE TABLE registry_directory_facts (
  collection TEXT NOT NULL, row_key TEXT NOT NULL, cold INTEGER NOT NULL,
  source_id INTEGER NOT NULL, row_order INTEGER NOT NULL, cwd, shape, status, updatedAt, engine, turn, generation,
  PRIMARY KEY(collection,cwd,row_key), UNIQUE(row_key,collection)
) WITHOUT ROWID`;
const progress = `CREATE TABLE registry_directory_progress (
  source TEXT NOT NULL, collection TEXT NOT NULL, last_key TEXT, PRIMARY KEY(source,collection)
) WITHOUT ROWID`;

function project(source: Source, collection: ProtectionCollection, predicate = "1") {
  const { cwd, shape, fields } = directoryColumns(collection);
  const hot = source === "registry_rows";
  return `SELECT s.collection,s.row_key,${hot ? "0,s.rowid" : "1,a.id"},row_order,coalesce(${cwd},0),${shape},
    ${collection === "entries" ? fields + ",NULL,NULL,NULL" : "NULL,NULL," + fields}
    FROM ${source} s ${hot ? "" : `CROSS JOIN registry_archive a ON a.id=s.archive_id
      AND a.collection=s.collection AND a.row_key=s.row_key`}
    WHERE s.collection='${collection}' AND ${predicate}
    ${hot ? "AND NOT EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection=s.collection AND c.row_key=s.row_key)" : ""}`;
}

const projection = `CREATE VIEW registry_directory_source
  (collection,row_key,cold,source_id,row_order,cwd,shape,status,updatedAt,engine,turn,generation) AS
  ${collections.flatMap(collection => sources.map(source => project(source, collection))).join(" UNION ALL ")}`.trimEnd();

// An older writer can promote a cold row, replace a mapping or delete a
// compatibility copy. Re-read the affected key after either change, so the
// order of the promotion and directory triggers does not matter.
function refresh(row: "NEW" | "OLD", condition = "1") {
  const key = `collection=${row}.collection AND row_key=${row}.row_key AND ${condition}`;
  return `DELETE FROM registry_directory_facts WHERE ${key};
    INSERT INTO registry_directory_facts SELECT * FROM registry_directory_source WHERE ${key};`;
}
const triggers = sources.flatMap(source => ["INSERT", "DELETE", "UPDATE"].map(event => {
  const name = `registry_directory_${source}_${event.toLowerCase()}`;
  const affected = (row: string) => `${row}.collection IN ('entries','conversations')`;
  const changed = "(OLD.collection<>NEW.collection OR OLD.row_key<>NEW.row_key)";
  const when = event === "INSERT" ? affected("NEW") : event === "DELETE" ? affected("OLD")
    : `${affected("OLD")} OR ${affected("NEW")}`;
  const body = event === "INSERT" ? refresh("NEW") : event === "DELETE" ? refresh("OLD")
    : `${refresh("OLD", changed)}
      ${refresh("NEW")}`;
  return { name, sql: `CREATE TRIGGER ${name} AFTER ${event} ON ${source} WHEN ${when} BEGIN ${body} END` };
}));
const schema = new Map([
  ["registry_directory_source", projection],
  ["registry_directory_facts", facts], ["registry_directory_progress", progress],
  ...triggers.map(({ name, sql }) => [name, sql] as const),
]);

export function directoryState(db: Database): "missing" | "pending" | "ready" {
  const objects = db.query<{ name: string; sql: string }, []>(
    "SELECT name,sql FROM sqlite_master WHERE name GLOB 'registry_directory_*'").all();
  const installed = new Map(objects.map(row => [row.name, row.sql]));
  for (const [name, sql] of schema) if (installed.get(name) !== sql) return "missing";
  return db.query("SELECT 1 FROM registry_directory_progress LIMIT 1").get() ? "pending" : "ready";
}

/** Called under writer admission. Publish the triggers and the four cursors
 * together. An incomplete schema cannot vouch for writes it may have missed. */
export function installDirectory(db: Database): void {
  for (const { name } of triggers) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec("DROP VIEW IF EXISTS registry_directory_source; DROP TABLE IF EXISTS registry_directory_facts; DROP TABLE IF EXISTS registry_directory_progress");
  for (const sql of schema.values()) db.exec(sql);
  if (directoryState(db) !== "ready") throw new Error("registry directory schema did not round-trip");
  for (const source of sources) for (const collection of collections) {
    db.run(`INSERT INTO registry_directory_progress SELECT ?,?,NULL
      WHERE EXISTS (SELECT 1 FROM ${source} WHERE collection=? LIMIT 1)`, [source, collection, collection]);
  }
}

/** Advance one primary-key range in the same transaction as its facts.
 * Read the cursor again after admission so concurrent installers cooperate.
 * Inserts behind the cursor are already covered by the triggers. */
export function prepareDirectoryBatch(db: Database): boolean {
  const cursor = db.query<{ source: Source; collection: ProtectionCollection; last_key: string | null }, []>(
    "SELECT * FROM registry_directory_progress ORDER BY source,collection LIMIT 1").get();
  if (!cursor) return true;
  const { source, collection, last_key } = cursor;
  if (!sources.includes(source) || !collections.includes(collection)) throw new Error("invalid registry directory cursor");
  const after = last_key === null ? "" : "AND row_key>?";
  const params = last_key === null ? [] : [last_key];
  const keys = db.query<{ row_key: string }, string[]>(
    `SELECT row_key FROM ${source} WHERE collection=? ${after} ORDER BY row_key LIMIT ${batchSize}`).all(collection, ...params);
  const end = keys.at(-1)?.row_key;
  if (end !== undefined) {
    const range = "s.row_key<=?" + (last_key === null ? "" : " AND s.row_key>?");
    db.run(`INSERT OR REPLACE INTO registry_directory_facts ${project(source, collection, range)}`, [end, ...params]);
  }
  if (keys.length === batchSize) {
    db.run("UPDATE registry_directory_progress SET last_key=? WHERE source=? AND collection=?", [end!, source, collection]);
  } else {
    db.run("DELETE FROM registry_directory_progress WHERE source=? AND collection=?", [source, collection]);
  }
  return !db.query("SELECT 1 FROM registry_directory_progress LIMIT 1").get();
}

export function directoryQuery(collection: ProtectionCollection, within: readonly string[]) {
  const bindings: string[] = [];
  const branches: string[] = [];
  for (const root of within) {
    for (const exact of [true, false]) {
      branches.push(`SELECT row_key,row_order,${branches.length * 2}+cold branch,source_id,cwd,
        status,updatedAt,engine,turn,generation,shape FROM registry_directory_facts
        WHERE collection='${collection}' AND ${exact ? "cwd=?" : "cwd>=? AND cwd<?"}`);
      bindings.push(exact ? root : root + path.sep);
      if (!exact) bindings.push(root + String.fromCharCode(path.sep.charCodeAt(0) + 1));
    }
  }
  return { sql: branches.join(" UNION ALL "), bindings };
}
