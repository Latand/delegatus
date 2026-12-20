import { randomUUID } from "node:crypto";
import path from "node:path";
import { Database } from "bun:sqlite";
import { witnessSchemaMatches } from "@/lib/runtime/handoffReplayWitness";
import { assertStateStartupMutation } from "@/lib/stateOwnership";

// A progress writer routes by conversation and upserts by operation id. Cover
// both keys, including the old recipient of a moved record. A checkpoint only
// updates the separate metadata table. Triggers also observe older Viewers.
const schema = [
  "CREATE TABLE marker_progress_scope(token TEXT, subject TEXT, fence TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(token,subject))",
  "CREATE INDEX marker_progress_subject ON marker_progress_scope(subject)",
  ...["INSERT", "UPDATE", "DELETE"].map(verb => {
    const images = verb === "UPDATE" ? ["OLD", "NEW"] : [verb === "DELETE" ? "OLD" : "NEW"];
    const keys = images.flatMap(row => ["'recipient:' || " + row + ".conversation_id", "'operation:' || " + row + ".operation_id"]);
    // A record with conflicting routing columns and JSON has no trustworthy
    // scope. Invalidate every active cut without preventing the legacy write.
    const ambiguous = images.map(row => ambiguousRoute(row + ".")).join(" OR ");
    return `CREATE TRIGGER marker_progress_${verb.toLowerCase()} AFTER ${verb} ON delivery_progress
      WHEN EXISTS(SELECT 1 FROM marker_progress_scope)
      BEGIN DELETE FROM marker_progress_scope WHERE subject IN (${keys.join(",")});
        DELETE FROM marker_progress_scope WHERE ${ambiguous}; END`;
  }),
];

function ambiguousRoute(prefix: string) {
  const json = prefix + "record_json";
  return `CASE WHEN json_valid(${json}) THEN
    json_extract(${json},'$.conversationId') IS NOT ${prefix}conversation_id OR
    json_extract(${json},'$.operationId') IS NOT ${prefix}operation_id ELSE 1 END`;
}

function version(db: Database) {
  return db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
}

export function observeMarkerProgress(filename: string, fence: string, generation: string, ids: string[], operations: readonly string[]) {
  if (!ids.length || !operations.length || ids.length + operations.length > 4096) return null;
  using db = new Database(filename, { readwrite: true, create: false });
  db.exec("PRAGMA busy_timeout=0");
  return db.transaction(() => {
    if (!witnessSchemaMatches(db, schema)) {
      assertStateStartupMutation(path.dirname(filename), "install delivery progress witnesses");
      for (const sql of schema) db.exec(sql.replace(/^CREATE (TABLE|TRIGGER|INDEX) /, "CREATE $1 IF NOT EXISTS "));
      if (!witnessSchemaMatches(db, schema)) throw new Error("unrecognized delivery progress witnesses");
    }
    const recipients = JSON.stringify(ids), delivered = JSON.stringify(operations);
    if (db.query(`SELECT 1 FROM delivery_progress WHERE ${ambiguousRoute("")} LIMIT 1`).get()) return null;
    if (db.query(`SELECT 1 FROM delivery_progress
      WHERE (conversation_id IN (SELECT value FROM json_each(?1)) OR operation_id IN (SELECT value FROM json_each(?2)))
      AND (terminal<>1 OR coalesce(json_extract(record_json,'$.terminal.state'),'')<>'delivered'
        OR conversation_id NOT IN (SELECT value FROM json_each(?1)) OR operation_id NOT IN (SELECT value FROM json_each(?2))) LIMIT 1`)
      .get(recipients, delivered)) return null;
    const token = randomUUID();
    const subjects = [...ids.map(id => "recipient:" + id), ...operations.map(id => "operation:" + id)];
    db.query("DELETE FROM marker_progress_scope WHERE fence<>? OR generation=?").run(fence, generation);
    const insert = db.query("INSERT INTO marker_progress_scope VALUES (?,?,?,?)");
    for (const subject of subjects) insert.run(token, subject, fence, generation);
    return { token, count: subjects.length, version: version(db) };
  }).immediate();
}

export function markerProgressCurrent(filename: string, fence: string, generation: string,
  cut: NonNullable<ReturnType<typeof observeMarkerProgress>>) {
  using db = new Database(filename, { readonly: true });
  return db.transaction(() => Boolean(cut && cut.count > 0 && cut.version === version(db) && witnessSchemaMatches(db, schema)
    && db.query<{ n: number }, [string, string, string]>(
      "SELECT count(*) AS n FROM marker_progress_scope WHERE token=? AND fence=? AND generation=?"
    ).get(cut.token, fence, generation)?.n === cut.count))();
}
