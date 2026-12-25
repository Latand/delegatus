import { declaredIndexes } from "./declaredIndexes";
import type { Database } from "bun:sqlite";
import { mayRunStateStartupMutation } from "@/lib/stateOwnership";

export type PipelineAttemptReference = { stageId: string; n: number; run: number; attempt: number; position: number; firstHost: number };

const pipelineControllerReferenceIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS pipeline_attempt_terminal ON pipeline_attempt_refs(row_key,terminal,firstHost,position)",
  "CREATE INDEX IF NOT EXISTS pipeline_attempt_current ON pipeline_attempt_refs(row_key,stageId,historical,position DESC)",
  "CREATE INDEX IF NOT EXISTS pipeline_owner_lookup ON pipeline_owner_refs(kind,identity,live)",
]);

export function pipelineControllerReferencesReady(db: Database, objects?: ReadonlySet<string>): boolean {
  const names = objects ?? new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master").all().map(row => row.name));
  return ["pipeline_ref_archive_complete", "pipeline_ref_inputs", "pipeline_attempt_refs", "pipeline_owner_refs", "pipeline_refs_insert", "pipeline_refs_update", "pipeline_refs_delete",
    "pipeline_ref_inputs_insert", "pipeline_ref_inputs_update"].every(name => names.has(name)) && pipelineControllerReferenceIndexes.ready(names)
    && Boolean(db.query("SELECT 1 FROM pipeline_ref_archive_complete WHERE revision=1").get());
}

// Virtual attempts follow real run positions. Append fields to preserve
// existing cursors across projection upgrades.
export const FIRST_HOST_REFERENCE = 281474976710656;
const hostLists = ["unconfirmedHosts","closeReport.unconfirmed","closeReport.pending","closeReport.stillRunning"];

const populate = (source: string, key: string, collection: string) => {
  const value = "controller_source.payload";
  const attemptValue = "a.payload";
  const runValue = "r.metadata";
  const hostValue = "(CASE WHEN h.type='object' THEN h.value ELSE '{}' END)";
  // Every reference reads root custody fields. Keep the retained runs out of
  // that text so each attempt decodes only the small header, even on 3.39.
  const cte = `WITH controller_source AS MATERIALIZED (SELECT json_remove(${source},'$.runs') AS payload,
      json_extract(${source},'$.runs') AS runs),
    controller_runs AS MATERIALIZED (SELECT r.key,
      json_object('stageId',json_extract(r.value,'$.stageId'),
        'lastOperational',(SELECT MAX(CAST(candidate.key AS INTEGER)) FROM json_each(r.value,'$.attempts') candidate
          WHERE COALESCE(json_extract(candidate.value,'$.historical'),0)=0)) AS metadata,
      json_extract(r.value,'$.attempts') AS attempts FROM controller_source,json_each(runs) r),
    controller_attempts AS MATERIALIZED (SELECT r.key AS run,a.key,a.value AS payload
      FROM controller_runs r,json_each(r.attempts) a),
    settled AS MATERIALIZED (SELECT value AS identity FROM controller_source,json_each(payload,'$.terminalReap.settledAttempts')),
    unconfirmed AS MATERIALIZED (SELECT json_extract(h.value,'$.stageId') AS stageId,json_extract(h.value,'$.attempt') AS n
      FROM controller_source,json_each(payload,'$.unconfirmedHosts') h)`;
  const field = (name: string) => `json_extract(${value},'$.${name}')`;
  const released = `(COALESCE(json_extract(${attemptValue},'$.historical'),0)=0
    AND (${field("state")} IN ('completed','closed')
      OR CAST(a.key AS INTEGER)<json_extract(${runValue},'$.lastOperational')))`;
  const op = field("delivery.operation");
  // Same fail-closed publication custody as pipelineHostHasLiveWork.
  const publishing = `((${op} IS NOT NULL AND (
    ${field("delivery.operation.state")} IS NOT 'settled'
    OR json_type(${value},'$.delivery.operation.result.ok') IS NULL
    OR json_type(${value},'$.delivery.operation.result.ok') NOT IN ('true','false')
    OR (json_type(${value},'$.delivery.operation.result.ok')='false' AND json_type(${value},'$.delivery.operation.result.error') IS NOT 'text')
    OR (json_type(${value},'$.delivery.operation.result.ok')='true' AND (
      json_type(${value},'$.delivery.operation.result.sha') IS NOT 'text'
      OR COALESCE(${field("delivery.operation.result.remote")},'') NOT IN ('published','unavailable')
      OR (json_type(${value},'$.delivery.operation.result.uncertain') IS NOT NULL AND json_type(${value},'$.delivery.operation.result.uncertain')!='false')))
    OR (json_type(${value},'$.delivery.operation.executor') IS NOT NULL AND json_type(${value},'$.delivery.operation.executor.finished') IS NOT 'true')))
    OR ${field("publicationAdmission.state")}='pending' OR ${field("remoteAction.state")}='pending' OR ${field("cursor.state")}='committing')`;
  // Text JSON only: macOS runs the system SQLite, as old as 3.39 (minimumSqlite.fixture.ts).
  const attempts = `FROM controller_source, controller_attempts a JOIN controller_runs r ON r.key=a.run`;
  const identities = (source: string, fields: string[]) => `json_each(json_object(${fields.map(name => `'${name}',json_extract(${source},'$.${name}')`).join(",")})) ids`;
  return `
    INSERT INTO pipeline_attempt_refs ${cte}, refs AS MATERIALIZED (
      SELECT CAST(r.key AS INTEGER)*4294967296+CAST(a.key AS INTEGER)+1 AS position,
        json_extract(${runValue},'$.stageId') AS stageId,json_extract(${attemptValue},'$.n') AS n,r.key AS run,a.key AS attempt,
        COALESCE(json_extract(${attemptValue},'$.historical'),0) AS historical,
        CASE WHEN (${field("state")} IN ('completed','closed') OR ${released}
          OR json_extract(${attemptValue},'$.verdict') IS NOT NULL OR COALESCE(json_extract(${attemptValue},'$.completedAt'),'')!='')
          AND (COALESCE(json_extract(${attemptValue},'$.conversationId'),'')='' OR json_extract(${attemptValue},'$.conversationId') IS NOT ${field("srcConversationId")})
          AND (COALESCE(json_extract(${attemptValue},'$.agentPath'),'')='' OR json_extract(${attemptValue},'$.agentPath') IS NOT ${field("srcPath")})
          AND NOT (COALESCE(${field("terminalReap.settledAt")},'')!='' AND ${field("terminalReap.settledAttempts")} IS NULL
            AND (json_extract(${attemptValue},'$.verdict') IS NOT NULL OR COALESCE(json_extract(${attemptValue},'$.completedAt'),'')!=''))
          AND NOT EXISTS (SELECT 1 FROM settled WHERE settled.identity=json_extract(${runValue},'$.stageId')||':'||CAST(json_extract(${attemptValue},'$.n') AS INTEGER))
          AND NOT EXISTS (SELECT 1 FROM unconfirmed h WHERE h.stageId=json_extract(${runValue},'$.stageId') AND h.n=json_extract(${attemptValue},'$.n'))
          THEN 1 ELSE 0 END AS terminal,
        COALESCE(json_extract(${attemptValue},'$.conversationId'),'')||'|'||COALESCE(json_extract(${attemptValue},'$.agentPath'),'')||'|'||COALESCE(json_extract(${attemptValue},'$.paneId'),'') AS hostIdentity
      ${attempts} WHERE json_type(${runValue},'$.stageId')='text' AND json_type(${attemptValue},'$.n') IN ('integer','real'))
      SELECT ${key},position,stageId,n,run,attempt,historical,terminal,
        CASE WHEN ROW_NUMBER() OVER (PARTITION BY hostIdentity ORDER BY terminal DESC,position)=1 AND hostIdentity!='||' THEN 1 ELSE 0 END FROM refs WHERE ${collection}='pipelines'
    ${hostLists.map((field,index) => `UNION ALL
      SELECT ${key},${FIRST_HOST_REFERENCE}+${index}*4294967296+CAST(h.key AS INTEGER),json_extract(${hostValue},'$.stageId'),json_extract(${hostValue},'$.attempt'),-1,-1,1,0,0
      FROM controller_source, json_each(CASE WHEN json_type(${value},'$.${field}')='array' THEN json_extract(${value},'$.${field}') ELSE '[]' END) h WHERE ${collection}='pipelines' AND json_type(${hostValue},'$.stageId')='text' AND json_type(${hostValue},'$.attempt') IN ('integer','real')`).join("\n")};
    INSERT INTO pipeline_owner_refs ${cte}
      SELECT ${collection},${key},CASE WHEN ${collection}='pipelines' THEN ids.key ELSE 'archive:'||ids.key END,ids.value,CASE WHEN (${publishing}) THEN 2
        WHEN ${field("state")} NOT IN ('completed','closed') THEN 1 ELSE 0 END
      FROM controller_source, ${identities(value,["srcConversationId","srcPath"])} WHERE ids.value IS NOT NULL AND ids.value!=''
    UNION ALL
      SELECT ${collection},${key},CASE WHEN ${collection}='pipelines' THEN ids.key ELSE 'archive:'||ids.key END,ids.value,1
      FROM controller_source, ${identities(value,["srcConversationId","srcPath"])}
      WHERE (${publishing}) AND ids.value IS NOT NULL AND ids.value!=''
    UNION ALL
      SELECT ${collection},${key},CASE WHEN ${collection}='pipelines' THEN ids.key ELSE 'archive:'||ids.key END,ids.value,CASE WHEN (${publishing})
        OR (json_extract(${attemptValue},'$.activation') IS NOT NULL AND json_extract(${attemptValue},'$.activation.phase') IS NOT 'settled') THEN 1
        WHEN ${released} THEN -1
        WHEN json_extract(${attemptValue},'$.state') IN ('pending','spawning','running','reviewing','committing')
          OR (json_extract(${attemptValue},'$.verdict') IS NULL AND COALESCE(json_extract(${attemptValue},'$.completedAt'),'')='') THEN 1 ELSE 0 END
      ${attempts}, ${identities(attemptValue,["conversationId","agentPath","paneId","launchId","sessionId"])} WHERE ids.value IS NOT NULL AND ids.value!=''
    UNION ALL
      SELECT ${collection},${key},CASE WHEN ${collection}='pipelines' THEN 'flow' ELSE 'archive:flow' END,json_extract(${attemptValue},'$.flowId'),0 ${attempts} WHERE json_extract(${attemptValue},'$.flowId') IS NOT NULL
    UNION ALL SELECT ${collection},${key},CASE WHEN ${collection}='pipelines' THEN 'unknown' ELSE 'archive:unknown' END,'',0 FROM controller_source WHERE json_extract(payload,'$.ownershipUnknown')=1
    ON CONFLICT DO NOTHING;`;
};
const clear = (key: string, collection: string, guard = "1") => `DELETE FROM pipeline_attempt_refs WHERE row_key=${key} AND ${collection}='pipelines' AND (${guard}); DELETE FROM pipeline_owner_refs WHERE collection=${collection} AND row_key=${key} AND (${guard});`;
// Strip payload-only fields once per run/attempt. A compact equality guard
// prevents any reference writes when an older peer edits output or reports.
const compact = (source: string) => {
  const fields = ["n","historical","state","completedAt","conversationId","agentPath","paneId","launchId","sessionId","flowId"];
  const at = (field: string) => `json_extract(payload,'$.${field}')`;
  const headers = ["state","srcConversationId","srcPath","unconfirmedHosts"].map(field => `'${field}',${at(field)}`);
  for (const [root,fields] of [["delivery",["operation"]],["publicationAdmission",["state"]],["remoteAction",["state"]],
    ["cursor",["state"]],["terminalReap",["settledAt","settledAttempts"]],["closeReport",["unconfirmed","pending","stillRunning"]]] as const) {
    headers.push(`'${root}',json_object(${fields.map(field => `'${field}',${at(`${root}.${field}`)}`).join(",")})`);
  }
  return `WITH raw AS MATERIALIZED (SELECT ${source} AS value),
    source AS MATERIALIZED (SELECT CASE WHEN json_valid(value) THEN value ELSE '{}' END AS payload FROM raw),
    runs AS MATERIALIZED (SELECT r.key,json_extract(r.value,'$.stageId') AS stageId,
      json_extract(r.value,'$.attempts') AS attempts FROM source,json_each(payload,'$.runs') r WHERE r.type='object'),
    attempts AS MATERIALIZED (SELECT r.key AS run,a.key,a.value AS payload
      FROM runs r,json_each(CASE WHEN json_type(r.attempts)='array' THEN r.attempts ELSE '[]' END) a WHERE a.type='object'),
    compact_attempts AS MATERIALIZED (SELECT run,key,json_object(${fields.map(field => `'${field}',json_extract(payload,'$.${field}')`).join(",")},
      'verdict',CASE WHEN json_extract(payload,'$.verdict') IS NOT NULL THEN 1 END,
      'activation',CASE WHEN json_type(payload,'$.activation') IS NOT NULL AND json_type(payload,'$.activation')!='null'
        THEN json_object('phase',json_extract(payload,'$.activation.phase')) END) AS payload FROM attempts),
    compact_runs AS MATERIALIZED (SELECT r.key,json_object('stageId',r.stageId,'attempts',
        json((SELECT json_group_array(json(a.payload)) FROM (SELECT payload FROM compact_attempts WHERE run=r.key ORDER BY key) a))) AS payload
      FROM runs r ORDER BY r.key)
    SELECT json_object(${headers.join(",")},
      'ownershipUnknown',CASE WHEN json_type(payload) IS NOT 'object' OR json_type(payload,'$.runs') IS NOT 'array'
        OR EXISTS (SELECT 1 FROM json_tree(payload) GROUP BY fullkey HAVING count(*)>1 OR instr(fullkey,char(92))>0)
        OR EXISTS (SELECT 1 FROM json_each(payload,'$.runs') r WHERE r.type IS NOT 'object'
          OR json_type(CASE WHEN r.type='object' THEN r.value ELSE '{}' END,'$.attempts') IS NOT 'array')
        OR EXISTS (SELECT 1 FROM runs r,json_each(CASE WHEN json_type(r.attempts)='array' THEN r.attempts ELSE '[]' END) a
          WHERE a.type IS NOT 'object' OR json_type(CASE WHEN a.type='object' THEN a.value ELSE '{}' END,'$.conversationId') NOT IN ('text','null'))
        THEN 1 ELSE 0 END,
      'runs',json((SELECT json_group_array(json(payload)) FROM compact_runs))) FROM source`;
};
// Only semantic changes reach the reference-maintenance triggers.
const writeInput = (source: string, key: string, collection: string, guard = "1") => `INSERT INTO pipeline_ref_inputs(collection,row_key,value_json)
  SELECT ${collection},${key},* FROM (${compact(source)}) WHERE ${guard}
  ON CONFLICT(collection,row_key) DO UPDATE SET value_json=excluded.value_json WHERE value_json IS NOT excluded.value_json;`;
const paths = ["runs","state","srcConversationId","srcPath","delivery.operation","publicationAdmission.state","remoteAction.state",
  "cursor.state","terminalReap.settledAttempts","terminalReap.settledAt",...hostLists]
  .map(field => `'$.${field}'`).join(",");
// Clearing ambiguity can preserve every extracted first value. Recompute an
// unknown compact input on replacement so its obsolete witness is withdrawn.
const changed = `OLD.collection IS NOT NEW.collection OR OLD.row_key IS NOT NEW.row_key
  OR EXISTS (SELECT 1 FROM pipeline_ref_inputs WHERE collection=OLD.collection AND row_key=OLD.row_key
    AND json_extract(value_json,'$.ownershipUnknown')=1) OR CASE
  WHEN json_valid(OLD.value_json) AND json_valid(NEW.value_json)
  THEN EXISTS (SELECT 1 FROM json_tree(NEW.value_json) GROUP BY fullkey HAVING count(*)>1 OR instr(fullkey,char(92))>0) OR json_extract(OLD.value_json,${paths}) IS NOT json_extract(NEW.value_json,${paths}) ELSE 1 END`;
/** The trigger statements exactly as installed; readiness compares them with sqlite_master. */
const tracked = (row: string) => `${row}.collection IN ('pipelines','pipelines_archive')`;
const referenceTriggers: Record<string, string> = Object.fromEntries([
  `CREATE TRIGGER pipeline_ref_inputs_insert AFTER INSERT ON pipeline_ref_inputs BEGIN ${populate("NEW.value_json","NEW.row_key","NEW.collection")} END`,
  `CREATE TRIGGER pipeline_ref_inputs_update AFTER UPDATE ON pipeline_ref_inputs BEGIN
    ${clear("OLD.row_key","OLD.collection")} ${populate("NEW.value_json","NEW.row_key","NEW.collection")} END`,
  `CREATE TRIGGER pipeline_refs_insert AFTER INSERT ON state_rows WHEN ${tracked("NEW")}
    BEGIN ${writeInput("NEW.value_json","NEW.row_key","NEW.collection")} END`,
  `CREATE TRIGGER pipeline_refs_update AFTER UPDATE ON state_rows WHEN (${tracked("OLD")} OR ${tracked("NEW")}) AND (${changed}) BEGIN
    ${clear("OLD.row_key", "OLD.collection", "NEW.collection IS NOT OLD.collection OR OLD.row_key IS NOT NEW.row_key")}
    DELETE FROM pipeline_ref_inputs WHERE collection=OLD.collection AND row_key=OLD.row_key AND (NEW.collection IS NOT OLD.collection OR OLD.row_key IS NOT NEW.row_key);
    ${writeInput("NEW.value_json","NEW.row_key","NEW.collection",tracked("NEW"))}
    END`,
  `CREATE TRIGGER pipeline_refs_delete AFTER DELETE ON state_rows WHEN ${tracked("OLD")} BEGIN
    ${clear("OLD.row_key","OLD.collection")} DELETE FROM pipeline_ref_inputs WHERE collection=OLD.collection AND row_key=OLD.row_key; END`,
].map(sql => [/^CREATE TRIGGER (\w+)/.exec(sql)![1]!, sql]));

/** The triggers this module installs again whenever one is missing or differs. */
export const PIPELINE_REFERENCE_TRIGGERS: readonly string[] = Object.keys(referenceTriggers);

/** The installed triggers are this release's. Releases 1.13.0 to 1.15.0 wrote
 * them with jsonb and aggregate ORDER BY, which the SQLite macOS ships cannot
 * compile; the release that may migrate state replaces them. */
export function pipelineControllerReferencesCurrent(db: Database): boolean {
  const installed = new Map(db.query<{ name: string; sql: string | null }, []>(
    "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'pipeline_ref%'").all().map(row => [row.name, row.sql]));
  return Object.entries(referenceTriggers).every(([name, sql]) => installed.get(name) === sql);
}

/** A same-named index with another key cannot certify a narrow read. */
export function pipelineControllerReferenceIndexesCurrent(db: Database): boolean {
  const indexes = new Set(db.query<{ sql: string | null }, []>(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name IN ('pipeline_attempt_terminal','pipeline_attempt_current','pipeline_owner_lookup')")
    .all().map(row => row.sql));
  return pipelineControllerReferenceIndexes.statements.every(sql => indexes.has(sql.replace(" IF NOT EXISTS","")));
}

/** Write-time projections. Old writers participate through the same row
 * triggers; controller reads never enumerate retained payloads for ownership. */
export function installPipelineControllerReferences(db: Database, directory: string): void {
  const objects = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master").all().map(row => row.name));
  if (["pipeline_attempt_refs", "pipeline_owner_refs"].every(name => objects.has(name))
    && !pipelineControllerReferenceIndexes.ready(objects) && mayRunStateStartupMutation(directory)) {
    pipelineControllerReferenceIndexes.install(db, directory);
  }
  if (pipelineControllerReferencesReady(db) && pipelineControllerReferencesCurrent(db) && pipelineControllerReferenceIndexesCurrent(db)) return;
  if (!mayRunStateStartupMutation(directory)) return;
  for (const name of PIPELINE_REFERENCE_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  for (const name of ["pipeline_attempt_refs", "pipeline_owner_refs", "pipeline_ref_inputs", "pipeline_ref_archive_complete"]) db.exec(`DROP TABLE IF EXISTS ${name}`);
  db.exec("CREATE TABLE pipeline_ref_inputs(collection TEXT NOT NULL, row_key TEXT NOT NULL, value_json BLOB NOT NULL, PRIMARY KEY(collection,row_key))");
  db.exec(`CREATE TABLE pipeline_attempt_refs (
    row_key TEXT NOT NULL, position INTEGER NOT NULL, stageId TEXT NOT NULL, n INTEGER NOT NULL,
    run INTEGER NOT NULL, attempt INTEGER NOT NULL, historical INTEGER NOT NULL, terminal INTEGER NOT NULL, firstHost INTEGER NOT NULL,
    PRIMARY KEY(row_key,position))`);

  db.exec(`CREATE TABLE pipeline_owner_refs (
    collection TEXT NOT NULL, row_key TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL, live INTEGER NOT NULL,
    PRIMARY KEY(collection,row_key,kind,identity,live))`);
  // Archive kinds are namespaced as well as collection-qualified, so older
  // readers of active custody keep their existing semantics.
  // Custody tags: 0 inactive, 1 live, 2 source publication, -1 released
  // operational attempt. Publication also keeps a live=1 companion so the
  // preceding release retains it during handover. Only positive tags retain.
  pipelineControllerReferenceIndexes.install(db, directory);
  db.exec("UPDATE pipeline_tick_work SET attempt_cursor=0");
  for (const sql of Object.values(referenceTriggers)) db.exec(sql);
  for (const row of db.query<{ collection: string; row_key: string }, []>("SELECT collection,row_key FROM state_rows WHERE collection IN ('pipelines','pipelines_archive')").all()) {
    // Initialization is fenced and transactional. Quote captured JSON as SQL data.
    const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
    const key = literal(row.row_key);
    db.exec(writeInput(`(SELECT value_json FROM state_rows WHERE collection=${literal(row.collection)} AND row_key=${key})`,key,literal(row.collection)));
  }
  db.exec("CREATE TABLE pipeline_ref_archive_complete(revision INTEGER PRIMARY KEY CHECK(revision=1))");
  db.exec("INSERT INTO pipeline_ref_archive_complete VALUES (1)");
  // Existing terminal lanes may have settled before an unstamped attempt was
  // considered. Re-enrol only indexed, outstanding hosts during this fenced
  // upgrade; preserve the recorded receipts and never scan payloads per tick.
  db.exec(`UPDATE state_rows SET controller_active=1 WHERE collection='pipelines'
    AND json_extract(value_json,'$.closeTeardown') IS NULL
    AND json_extract(value_json,'$.state') IN ('completed','closed')
    AND row_key IN (SELECT row_key FROM pipeline_attempt_refs WHERE terminal=1 AND firstHost=1)`);
  db.exec(`INSERT INTO pipeline_tick_work(row_key,row_order,generation)
    SELECT row_key,row_order,row_revision FROM state_rows WHERE collection='pipelines' AND controller_active=1
    ON CONFLICT(row_key) DO UPDATE SET dirty=1,due_at=0,attempt_cursor=0`);
}
