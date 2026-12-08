import type { Database } from "bun:sqlite";
import { idleFenceRevision, runtimeIdleKillMatches, type RuntimeIdleKillFence, type RuntimeOperationCommand, type RuntimeSession } from "./contracts";

/** Present the effective idle witness for a row read directly from the journal. */
export function journalIdleWitness(session: RuntimeSession): Pick<RuntimeSession, "semanticIdleFence" | "idleWitness" | "idleWitnessHead"> {
  return session.idleSubject ? { semanticIdleFence: true, idleWitnessHead: session.revision,
    idleWitness: session.idleWitnessHead === session.revision ? session.idleWitness : session.revision } : {};
}

export function journalSession(db: Database, conversationId: string): RuntimeSession | null {
  const row = db.query<{ state_json: string }, [string]>("SELECT state_json FROM entities WHERE kind = 'session' AND id = ?").get(conversationId);
  return row ? JSON.parse(row.state_json) as RuntimeSession : null;
}

export function retirementInProgress(db: Database, conversationId: string): string | null {
  return db.query<{ operation_id: string }, [string]>(`
    SELECT operation_id FROM operations WHERE conversation_id = ?
      AND json_extract(request_json, '$.kind') = 'kill'
      AND json_type(request_json, '$.onlyIfIdle') = 'object'
      AND json_extract(receipt_json, '$.status') = 'delivering' LIMIT 1
  `).get(conversationId)?.operation_id ?? null;
}

/** A stop admitted after the observed idle session fences automatic work
    even when teardown fails without changing that session's revision. */
export function idleContinuationStopped(db: Database, conversationId: string, fence: RuntimeIdleKillFence, _operationId: string): boolean {
  const ids = ["stop", "interrupt", "kill"].flatMap(kind => ["operator", "unknown"].map(origin =>
    `${kind}-boundary:${conversationId}:${origin}`));
  ids.push(`kill-boundary:${conversationId}`);
  return !!db.query<{ present: number }, (string | number)[]>(`
    SELECT 1 AS present FROM outbox AS boundary
    WHERE (boundary.id IN (?, ?, ?, ?, ?, ?, ?)
        OR boundary.kind = 'runtime.stop-boundary'
          AND json_extract(boundary.payload_json, '$.conversationId') = ?
          AND json_extract(boundary.payload_json, '$.origin') = 'unknown')
      AND boundary.state = 'retained'
      AND COALESCE(json_extract(boundary.payload_json, '$.origin'), 'unknown') != 'system'
      AND (json_extract(boundary.payload_json, '$.sessionRevision') BETWEEN ? AND ?
        OR json_extract(boundary.payload_json, '$.sessionRevision') IS NULL
          AND COALESCE(json_extract(boundary.payload_json, '$.admissionEventSeq'), boundary.event_seq) >
            COALESCE((SELECT json_extract(state_json, '$.sessionStatusEventSeq') FROM entities
              WHERE kind = 'session' AND id = ?), (SELECT MAX(seq) FROM events
              WHERE scope = 'session:' || ? AND kind = 'session-status'
                AND revision <= COALESCE((SELECT revision FROM entities WHERE kind = 'session' AND id = ?), 0)), 0))
    LIMIT 1
  `).get(...ids, conversationId, idleFenceRevision(fence), fence.revision ??
    journalSession(db, conversationId)?.revision ?? idleFenceRevision(fence), conversationId, conversationId, conversationId);
}

/** Keyed, durable work evidence; the eight displayed receipts cannot prove
    an empty queue. Unknown outcomes also retain their work obligation. */
export function retirementBlocked(db: Database, conversationId: string, excludeOperationId: string | null = null): boolean {
  const operation = db.query<{ present: number }, [string, string | null, string | null]>(`
    SELECT 1 AS present FROM operations WHERE conversation_id = ?
      AND (? IS NULL OR operation_id <> ?)
      AND json_extract(request_json, '$.kind') <> 'kill'
      AND json_extract(receipt_json, '$.status') IN ('pending', 'queued', 'delivering', 'applying', 'uncertain')
    LIMIT 1
  `).get(conversationId, excludeOperationId, excludeOperationId);
  if (operation) return true;
  return !!db.query<{ present: number }, [string]>(`
    SELECT 1 AS present FROM native_queue_entries WHERE conversation_id = ?
      AND json_extract(state_json, '$.state') NOT IN ('delivered', 'removed', 'refused') LIMIT 1
  `).get(conversationId);
}

export function idleContinuationCurrent(db: Database, session: RuntimeSession, operationId: string): boolean {
  const held = typeof operationId === "string" && operationId.length <= 1024
    ? db.query<{ request_json: string }, [string, string]>(`
      SELECT request_json FROM operations WHERE operation_id = ? AND conversation_id = ?
        AND json_extract(receipt_json, '$.status') = 'delivering'
    `).get(operationId, session.conversationId) : null;
  const command = held ? JSON.parse(held.request_json) as RuntimeOperationCommand : null;
  return !!(command?.kind === "send" && command.onlyIfIdle
    && runtimeIdleKillMatches(session, session.sessionKey, command.onlyIfIdle)
    && !retirementBlocked(db, session.conversationId, operationId)
    && !retirementInProgress(db, session.conversationId)
    && !idleContinuationStopped(db, session.conversationId, command.onlyIfIdle, operationId));
}
