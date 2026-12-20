import type { Database } from "bun:sqlite";
import path from "node:path";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { randomUUID } from "node:crypto";

export interface ReplayWitness {
  scope: string;
  token: string;
}

/** A token observes only work admitted into the SQLite handoff queue. Each
 * writer, including a legacy writer, revokes it in its own transaction. */
const schema = [
  "CREATE TABLE handoff_replay_witness(scope TEXT PRIMARY KEY, token TEXT NOT NULL, fence TEXT NOT NULL, binding TEXT NOT NULL)",
  ...["handoff_rows", "handoff_history"].flatMap(table =>
    ["INSERT", "UPDATE", "DELETE"].map(verb => {
      const images = verb === "UPDATE" ? ["OLD", "NEW"] : [verb === "DELETE" ? "OLD" : "NEW"];
      const subjects = images.flatMap(r => [
        `'recipient:' || ${r}.conversation_id`, `'recipient:' || json_extract(${r}.value_json,'$.conversationId')`,
        `'generation:' || json_extract(${r}.value_json,'$.engine') || ':' || json_extract(${r}.value_json,'$.engineSessionId')`,
      ]);
      return `CREATE TRIGGER ${table}_witness_${verb.toLowerCase()} AFTER ${verb} ON ${table} WHEN EXISTS(SELECT 1 FROM handoff_replay_witness)
        BEGIN DELETE FROM handoff_replay_witness WHERE CASE WHEN ${images.map(r => "json_valid(" + r + ".value_json)").join(" AND ")}
          THEN scope IN (${subjects.join(",")}) ELSE 1 END; END`;
    })),
];

export function witnessSchemaMatches(db: Database, definitions: readonly string[]) {
  const names = definitions.map(sql => sql.split(/[ (]/)[2]!);
  const installed = new Set(db.query<{ sql: string }, [string]>(`
    SELECT sql FROM sqlite_schema WHERE name IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(names)).map(row => row.sql));
  return definitions.every(sql => installed.has(sql));
}

/** There is one census for the serialized deployment. A revoked ticket can never
 * be renewed under its old token. The next fence retires the prior tickets. */
export function acknowledgeReplayQueue(filename: string, fence: string, binding: string, ids: string[], keys: string[]): ReplayWitness[] | null {
  if (!ids.length || !keys.length) return null;
  const sqlite = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  const db = new sqlite.Database(filename, { readwrite: true, create: false });
  try {
    return db.transaction(() => {
      // The same SQLite write transaction reads the queue and arms its
      // revocations. Missing legacy columns or a busy writer defer the marker.
      if (!witnessSchemaMatches(db, schema)) {
        assertStateStartupMutation(path.dirname(filename), "install recipient replay witnesses");
        for (const sql of schema) db.exec(sql.replace(/^CREATE (TABLE|TRIGGER) /, "CREATE $1 IF NOT EXISTS "));
        if (!witnessSchemaMatches(db, schema)) throw new Error("unrecognized replay witness schema");
      }
      for (const table of ["handoff_rows", "handoff_history"]) {
        const selected = db.query<{ value_json: string; conversation_id: string }, [string, string, string]>(`
          SELECT value_json, conversation_id FROM ${table}
          WHERE conversation_id IN (SELECT value FROM json_each(?))
            OR json_extract(value_json,'$.conversationId') IN (SELECT value FROM json_each(?))
            OR (json_extract(value_json,'$.engine') || ':' || json_extract(value_json,'$.engineSessionId')) IN (SELECT value FROM json_each(?))
        `);
        for (const row of selected.iterate(JSON.stringify(ids), JSON.stringify(ids), JSON.stringify(keys))) {
          const value = JSON.parse(row.value_json);
          if (row.conversation_id !== value.conversationId || !ids.includes(value.conversationId)
            || !keys.includes(`${value.engine}:${value.engineSessionId}`) || value.status !== "terminal"
            || value.turnState !== "terminal" || !Array.isArray(value.pendingDeliveries) || !Array.isArray(value.replayedDeliveryIds)
            || value.pendingDeliveries.some((d: { deliveryId?: unknown }) =>
              typeof d?.deliveryId !== "string" || !value.replayedDeliveryIds.includes(d.deliveryId))) return null;
        }
      }
      db.query("DELETE FROM handoff_replay_witness WHERE fence<>?").run(fence);
      const put = db.query("INSERT INTO handoff_replay_witness(scope,token,fence,binding) VALUES (?,?,?,?) ON CONFLICT(scope) DO NOTHING");
      const read = db.query<ReplayWitness, [string, string, string]>("SELECT scope,token FROM handoff_replay_witness WHERE scope=? AND fence=? AND binding=?");
      return [...ids.map(id => "recipient:" + id), ...keys.map(key => "generation:" + key)].map(scope => {
        put.run(scope, randomUUID(), fence, binding);
        const ticket = read.get(scope, fence, binding);
        if (!ticket) throw new Error("the replay queue ticket already belongs to another marker");
        return ticket;
      });
    }).immediate();
  } finally { db.close(); }
}

/** Bind the checked source vector to the exact tickets the queue issued
 * before those reads. A write and cancellation cannot recreate a token. */
export function bindReplayWitness(filename: string, fence: string, before: string, after: string, tickets: ReplayWitness[]) {
  const sqlite = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  const db = new sqlite.Database(filename, { readwrite: true, create: false });
  try {
    return db.transaction(() => {
      const read = db.query("SELECT 1 FROM handoff_replay_witness WHERE scope=? AND token=? AND fence=? AND binding=?");
      if (!witnessSchemaMatches(db, schema) || !tickets.length || tickets.some(t => !t || !read.get(t.scope, t.token, fence, before))) return null;
      const bind = db.query("UPDATE handoff_replay_witness SET binding=? WHERE scope=? AND token=? AND fence=? AND binding=?");
      for (const t of tickets) bind.run(after, t.scope, t.token, fence, before);
      return tickets;
    }).immediate();
  } finally { db.close(); }
}

export function replayQueueStillAcknowledged(filename: string, fence: string, binding: string, tickets: readonly ReplayWitness[]) {
  const sqlite = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  const db = new sqlite.Database(filename, { readonly: true });
  try {
    return db.transaction(() => {
      if (!tickets.length || !witnessSchemaMatches(db, schema)) return false;
      const read = db.query("SELECT 1 FROM handoff_replay_witness WHERE scope=? AND token=? AND fence=? AND binding=?");
      return tickets.every(ticket => !!read.get(ticket.scope, ticket.token, fence, binding));
    })();
  } finally { db.close(); }
}
