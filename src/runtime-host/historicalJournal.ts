import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { witnessSchemaMatches } from "@/lib/runtime/handoffReplayWitness";
import type { RuntimeSession } from "@/lib/runtime/contracts";
import { nativeReceipt, recoverHandoffWriterWork, type HandoffWriterWork } from "./handoffWriterWork";

// Unknown routing and operations with several possible recipients revoke the
// observed cut. The deployment journal itself continues recording the switch.
const table = "marker_journal_witness";
const inputs: Record<string, (r: string) => string> = {
  operations: () => "1", native_queue_entries: () => "1", delivery_operation_actions: () => "1",
  native_queue_operation_holds: () => "1", handoff_native_cursors: () => "1",
  entities: r => `${r}.kind<>'deployment' AND (${r}.id=recipient OR NOT json_valid(${r}.state_json) OR coalesce(json_extract(${r}.state_json,'$.conversationId'),recipient)=recipient OR (json_extract(${r}.state_json,'$.sessionKey.engine')||':'||json_extract(${r}.state_json,'$.sessionKey.sessionId'))=generation)`,
  events: r => `${r}.kind<>'deployment.state' AND NOT (${r}.kind='files.revision' AND ${r}.scope='system:files') AND (${r}.scope='session:'||recipient OR NOT json_valid(${r}.payload_json) OR coalesce(json_extract(${r}.payload_json,'$.conversationId'),recipient)=recipient OR (json_extract(${r}.payload_json,'$.sessionKey.engine')||':'||json_extract(${r}.payload_json,'$.sessionKey.sessionId'))=generation)`,
  scope_revisions: r => `${r}.scope='session:'||recipient`,
  projections: r => `${r}.scope='session:'||recipient`,
  producer_receipts: r => `coalesce(json_extract(${r}.event_json,'$.kind'),'')<>'deployment.state' AND
    (coalesce(json_extract(${r}.event_json,'$.scope.id'),recipient)=recipient OR ${r}.producer_key LIKE 'engine-host:'||generation||':%')`,
  outbox: () => "1",
  session_live_handoffs: r => `${r}.id=recipient`,
  journal_meta: r => `${r}.key IN ('anchor_seq','health','host_epoch','schema_version')`,
};
const schema = [
  `CREATE TABLE ${table}(recipient TEXT,generation TEXT,fence TEXT NOT NULL,token TEXT NOT NULL,PRIMARY KEY(recipient,generation))`,
  ...Object.entries(inputs).flatMap(([name, applies]) => ["INSERT", "DELETE", "UPDATE"].map(event => {
    const safeApplies = (r: string) => {
      const json = ({ events: "payload_json", entities: "state_json", producer_receipts: "event_json" } as Record<string, string>)[name];
      return json ? `CASE WHEN json_valid(${r}.${json}) THEN (${applies(r)}) ELSE 1 END` : applies(r);
    };
    const where = event === "UPDATE" ? `(${safeApplies("OLD")}) OR (${safeApplies("NEW")})` : safeApplies(event === "DELETE" ? "OLD" : "NEW");
    return `CREATE TRIGGER marker_${name}_${event.toLowerCase()} AFTER ${event} ON ${name} WHEN EXISTS(SELECT 1 FROM ${table})
      BEGIN DELETE FROM ${table} WHERE ${where}; END`;
  })),
];


export function markerJournalCurrent(filename: string, fence: string, generation: string, ids: readonly string[], tokens: readonly string[], writer?: Database) {
  const db = writer ?? new Database(filename, { readonly: true });
  try {
    const current = () => {
      if (!witnessSchemaMatches(db, schema) || !ids.length || ids.length !== tokens.length) return false;
      const read = db.query("SELECT 1 FROM marker_journal_witness WHERE fence=? AND generation=? AND recipient=? AND token=?");
      return ids.every((id, i) => !!read.get(fence, generation, id, tokens[i]!));
    };
    return writer ? current() : db.transaction(current)();
  } finally { if (!writer) db.close(); }
}

/** Keep the full operation and writer history in the cut. If the history
 * available for this generation is incomplete, live adoption remains owed. */
export function readMarkerJournal(filename: string, ids: readonly string[], key: string, artifact: string, fence: string, markerEpoch: number, delivered: readonly string[]) {
  const db = new Database(filename, { readwrite: true, create: false });
  try {
    const tokens = db.transaction(() => {
      const head = db.query<{ value: string }, [string]>("SELECT value FROM journal_meta WHERE key=?");
      if (head.get("health")?.value !== "ready" || head.get("anchor_seq")?.value !== "0") return null;
      if (!witnessSchemaMatches(db, schema)) {
        assertStateStartupMutation(path.dirname(filename), "install journal recipient witnesses");
        for (const sql of schema) db.exec(sql.replace(/^CREATE (TABLE|TRIGGER) /, "CREATE $1 IF NOT EXISTS "));
        if (!witnessSchemaMatches(db, schema)) throw new Error("unrecognized journal witness schema");
      }
      db.query("DELETE FROM marker_journal_witness WHERE fence<>?").run(fence);
      const put = db.query("INSERT OR IGNORE INTO marker_journal_witness VALUES (?,?,?,?)");
      const get = db.query<{ token: string }, [string, string, string]>("SELECT token FROM marker_journal_witness WHERE recipient=? AND generation=? AND fence=?");
      return ids.map(id => {
        put.run(id, key, fence, randomUUID());
        return get.get(id, key, fence)!.token;
      });
    }).immediate();
    if (!tokens) return null;
    return db.transaction(() => {
      const meta = db.query<{ value: string }, [string]>("SELECT value FROM journal_meta WHERE key=?");
      if (meta.get("health")?.value !== "ready" || meta.get("anchor_seq")?.value !== "0") return null;
      const scopeIds = JSON.stringify(ids);
      let cursor = 0;
      const terminalSeqs: Record<string, number> = Object.create(null);
      const native = key.slice(key.indexOf(":") + 1);
      const operation = db.query(`SELECT 1 FROM operations WHERE (conversation_id IN (SELECT value FROM json_each(?))
        OR json_extract(request_json,'$.sessionKey.sessionId')=? OR json_extract(request_json,'$.sessionId')=?
        OR EXISTS(SELECT 1 FROM json_each(request_json,'$.targets') t WHERE json_extract(t.value,'$.sessionId')=?)
        OR json_extract(receipt_json,'$.redirectedTo.conversationId') IN (SELECT value FROM json_each(?)))
        AND (projection_pending IS NOT NULL OR json_extract(receipt_json,'$.status') IS NULL OR json_extract(receipt_json,'$.status')
         NOT IN ('delivered','applied','interrupted','answered','turn-started','steered','rejected')
         OR json_extract(receipt_json,'$.redirectedTo') IS NOT NULL OR json_extract(receipt_json,'$.retryOfOperationId') IS NOT NULL
         OR json_extract(receipt_json,'$.deliveryUnverified')=1 OR json_extract(receipt_json,'$.retirementClaim') IS NOT NULL) LIMIT 1`).get(scopeIds, native, native, native, scopeIds);
      if (operation || db.query(`SELECT 1 FROM native_queue_entries WHERE
          (conversation_id IN (SELECT value FROM json_each(?)) OR json_extract(state_json,'$.binding.threadId')=?)
          AND coalesce(json_extract(state_json,'$.state'),'') NOT IN ('delivered','removed','refused') LIMIT 1`).get(scopeIds, native)
        || db.query(`SELECT 1 FROM entities WHERE kind='attention' AND json_extract(state_json,'$.conversationId') IN (SELECT value FROM json_each(?))
          AND coalesce(json_extract(state_json,'$.state'),'') NOT IN ('resolved','cancelled','expired-confirmed') LIMIT 1`).get(scopeIds)
        || db.query(`SELECT 1 FROM outbox WHERE state NOT IN ('completed','retained') AND
          (json_extract(payload_json,'$.conversationId') IN (SELECT value FROM json_each(?))
            OR json_extract(payload_json,'$.conversationId') IS NULL) LIMIT 1`).get(scopeIds)) return null;
      if (db.query(`SELECT 1 FROM entities WHERE kind='session' AND json_extract(state_json,'$.sessionKey.sessionId')=? AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`).get(native, scopeIds)) return null;
      const sends = db.query<{ operation_id: string; receipt_json: string }, [string]>(`
        SELECT operation_id, receipt_json FROM operations WHERE conversation_id IN (SELECT value FROM json_each(?))
          AND json_extract(request_json,'$.kind')='send'
      `).all(scopeIds);
      const landed = new Set<string>();
      for (const send of sends) {
        const receipt = JSON.parse(send.receipt_json);
        if (receipt.status === "rejected") continue;
        if (receipt.operationId !== send.operation_id || !ids.includes(receipt.conversationId) || receipt.status !== "delivered") return null;
        landed.add(send.operation_id);
      }
      if (!delivered.length || landed.size !== delivered.length || !delivered.every(id => landed.has(id))) return null;
      let matched = false;
      for (const id of ids) {
        const row = db.query<{ state_json: string; revision: number }, [string]>("SELECT state_json,revision FROM entities WHERE kind='session' AND id=?").get(id);
        const head = db.query<{ revision: number }, [string]>("SELECT revision FROM scope_revisions WHERE scope=?").get("session:" + id);
        if (!row && !head) continue;
        if (!row || !head || !Number.isSafeInteger(head.revision) || head.revision < 1 || head.revision > 4096) return null;
        const session = JSON.parse(row.state_json) as RuntimeSession & { handoffWriterWorkV2?: HandoffWriterWork };
        if (session.conversationId !== id || !session.sessionKey || `${session.sessionKey.engine}:${session.sessionKey.sessionId}` !== key
          || !session.writerStatus?.writerClaim.endsWith(":" + markerEpoch) || session.artifactPath !== artifact || session.writerClaim !== null || !["dead", "unhosted"].includes(session.host)
          || !["unknown", "idle"].includes(session.turn) || session.activeTurnId !== null || session.attentionIds?.length !== 0
          || session.nativeTurnClaims?.length !== 0 || session.pendingReconfigure || session.voiceDeliveries?.some(d => d.ready)) return null;
        const history = session.handoffWriterWorkV2;
        if (!history?.length || !history.every(g => `${g.engine}:${g.sessionId}` === key && Number.isSafeInteger(g.cursor) && g.cursor >= 0
          && g.turns.every(t => t.id && !t.needsProjection && t.cursor !== null && t.projectedEnd !== undefined && t.projectedEnd > t.cursor))) return null;
        const replayed = recoverHandoffWriterWork(db, "session:" + id, head.revision);
        if (!replayed || !isDeepStrictEqual(replayed, history)) return null;
        for (const g of history) {
          cursor = Math.max(cursor, g.cursor);
          for (const turn of g.turns) {
            terminalSeqs[turn.id!] = Math.max(terminalSeqs[turn.id!] ?? 0, turn.projectedEnd!);
            cursor = Math.max(cursor, turn.projectedEnd!);
          }
        }
        matched = true;
      }
      for (const row of db.query<{ engine: string; session_id: string; cursor: number }, [string]>(`SELECT engine,session_id,cursor FROM handoff_native_cursors
        WHERE conversation_id IN (SELECT value FROM json_each(?))`).iterate(scopeIds)) {
        if (`${row.engine}:${row.session_id}` !== key || !Number.isSafeInteger(row.cursor) || row.cursor < 0) return null;
        cursor = Math.max(cursor, row.cursor);
      }
      for (const row of db.query<{ producer_kind: string; producer_key: string }, [string]>(`SELECT producer_kind,producer_key FROM producer_receipts
        WHERE producer_key GLOB 'engine-host:*' AND json_extract(event_json,'$.scope.id') IN (SELECT value FROM json_each(?))`).iterate(scopeIds)) {
        const receipt = nativeReceipt(row);
        if (!receipt || `${receipt.engine}:${receipt.sessionId}` !== key) return null;
        cursor = Math.max(cursor, receipt.sequence);
      }
      if (!matched || cursor <= 0) return null;
      return { cursor, tokens, terminalSeqs };
    })();
  } finally { db.close(); }
}
