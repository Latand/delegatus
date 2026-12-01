import type { Database } from "bun:sqlite";

export const pendingOperation = (receipt: string) =>
  `json_extract(${receipt}, '$.status') IN ('pending', 'queued', 'delivering', 'applying', 'uncertain')`;

/** Keyed durable receipts include work beyond the displayed operation history. */
export function journalHasPendingWork(
  db: Database, conversationId: string, options: { excludeKills?: boolean; excludeOperationId?: string | null } = {},
): boolean {
  const excludeOperationId = options.excludeOperationId ?? null;
  const operation = db.query<{ present: number }, [string, string | null, string | null]>(`
    SELECT 1 AS present FROM operations WHERE conversation_id = ?
      AND (? IS NULL OR operation_id <> ?)
      ${options.excludeKills ? "AND json_extract(request_json, '$.kind') <> 'kill'" : ""}
      AND ${pendingOperation("receipt_json")}
    LIMIT 1
  `).get(conversationId, excludeOperationId, excludeOperationId);
  if (operation) return true;
  return !!db.query<{ present: number }, [string]>(`
    SELECT 1 AS present FROM native_queue_entries WHERE conversation_id = ?
      AND json_extract(state_json, '$.state') NOT IN ('delivered', 'removed', 'refused') LIMIT 1
  `).get(conversationId);
}
