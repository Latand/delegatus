import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { conversationIdsResolvingTo, normalizeRegistry, resolveConversationAlias, type RegistryFile } from "@/lib/agent/registry";
import { registryConversationsForEntryKey, registryKeysMatchingBounded, registryRowsMatching, SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import { readHostTurnRecord } from "@/lib/runtime/eventStore";
import type { HandoffRow } from "@/lib/runtime/handoffQueue";
import { interruptionObligationDirectory, visitUnresolvedRecipientInterruptions } from "@/lib/runtime/interruptionObligations";
import { OPEN_RETIREMENT_DELIVERIES, OPEN_SPAWN_RECEIPTS } from "@/lib/runtime/retirementOperation";
import { journalHasPendingWork } from "./journalPendingWork";
import type { CandidateSettlementRow } from "./candidateLiveHandoff";

function queuedHandoffs(directory: string): HandoffRow[] {
  const filename = path.join(directory, "handoff-queue.sqlite");
  try { fs.statSync(filename); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const db = new Database(filename, { readonly: true });
  try {
    return db.query<{ value_json: string }, []>("SELECT value_json FROM handoff_rows").all()
      .map(row => JSON.parse(row.value_json) as HandoffRow)
      .filter(row => {
        const replayed = new Set(row.replayedDeliveryIds);
        return row.pendingDeliveries.some(delivery => !replayed.has(delivery.deliveryId));
      });
  } finally { db.close(); }
}

function clearRegistryWork(file: RegistryFile, rows: ReadonlyMap<string, CandidateSettlementRow>) {
  const clear = new Map<string, { ids: string[]; sessionId: string }>();
  for (const [key, observed] of rows) {
    const entry = file.entries[key];
    if (!entry || entry.claimEpoch !== observed.claimEpoch || entry.claimOwner !== observed.claimOwner
      || entry.updatedAt !== observed.updatedAt || entry.pendingAction !== null) continue;
    const conversations = registryConversationsForEntryKey(file, key);
    const canonicals = new Set(conversations.map(row => resolveConversationAlias(file, row.id)));
    if (canonicals.size !== 1) continue;
    const conversation = file.conversations[[...canonicals][0]!];
    if (!conversation || conversation.engine !== entry.key.engine || conversation.generations.at(-1)?.id !== entry.key.sessionId
      || (conversation.turn.state !== "terminal" && conversation.turn.state !== "idle")
      || conversation.reconfigure?.status === "applying" || conversation.switchHold
      || (conversation.migration && !["committed", "rolled-back"].includes(conversation.migration.phase))) continue;
    const ids = conversationIdsResolvingTo(file, conversation.id);
    const launches = [
      ...registryRowsMatching(file, "receipts", "key.sessionId", entry.key.sessionId).filter(row => row.key?.engine === entry.key.engine),
      ...registryRowsMatching(file, "receipts", "conversationId", ids),
    ];
    if (launches.some(row => OPEN_SPAWN_RECEIPTS.includes(row.state)
      || (row.hostSetup?.adoptionClaimEpoch !== undefined && !row.hostSetup.cleanupConfirmed))) continue;
    if (registryKeysMatchingBounded(file, "pendingSuccessorCleanups", [{ field: "conversationId", value: ids }], 1).length
      || ids.some(id => file.pendingSupersedence[id])) continue;
    const pendingDelivery = (["conversationId", "runtimeConversationId"] as const).some(field =>
      registryKeysMatchingBounded(file, "heldDeliveries", [
        { field, value: ids }, { field: "state", value: OPEN_RETIREMENT_DELIVERIES },
      ], 1).length || registryKeysMatchingBounded(file, "deliveryOperationOwners", [
        { field, value: ids }, { field: "custodyState", value: "pending" },
      ], 1).length);
    if (pendingDelivery) continue;
    clear.set(key, { ids, sessionId: entry.key.sessionId });
  }
  return clear;
}

/** A released writer may have stopped before its last turn or delivery reached
 * the registry. Read the host's journal directly while it awaits this probe. */
function journalClearedKeys(filename: string, candidates: ReturnType<typeof clearRegistryWork>): Set<string> {
  const clear = new Set<string>();
  if (!fs.statSync(filename, { throwIfNoEntry: false })) return clear;
  const db = new Database(filename, { readonly: true });
  try {
    db.transaction(() => {
      const session = db.query<{ current: number | null; retired: number | null; quiet: number | null }, [string, string]>(`
        SELECT (json_extract(state_json, '$.sessionKey.engine') || ':' || json_extract(state_json, '$.sessionKey.sessionId')) = ? AS current,
          json_extract(state_json, '$.host') IN ('dead','unhosted') AND json_type(state_json, '$.writerClaim') = 'null' AS retired,
          json_extract(state_json, '$.conversationId') = id
          AND (json_extract(state_json, '$.turn') = 'idle' OR
            (json_extract(state_json, '$.host') IN ('dead','unhosted') AND json_extract(state_json, '$.turn') = 'unknown'
             AND json_type(state_json, '$.writerClaim') = 'null'))
          AND json_type(state_json, '$.activeTurnId') = 'null'
          AND json_type(state_json, '$.attentionIds') = 'array' AND json_array_length(state_json, '$.attentionIds') = 0
          AND json_type(state_json, '$.nativeTurnClaims') = 'array' AND json_array_length(state_json, '$.nativeTurnClaims') = 0
          AND json_extract(state_json, '$.pendingReconfigure') IS NULL AS quiet
        FROM entities WHERE kind='session' AND id=?
      `);
      const ids = [...candidates.values()].flatMap(candidate => candidate.ids);
      const openAttention = new Set(db.query<{ id: string }, [string]>(`
        SELECT DISTINCT json_extract(state_json,'$.conversationId') AS id FROM entities
        WHERE kind='attention' AND json_extract(state_json,'$.conversationId') IN (SELECT value FROM json_each(?))
          AND COALESCE(json_extract(state_json,'$.state'), '') NOT IN ('resolved','expired-confirmed','cancelled')
      `).all(JSON.stringify(ids)).map(row => row.id));
      for (const [key, candidate] of candidates) {
        let matched = false;
        const quiet = candidate.ids.every(id => {
          if (openAttention.has(id) || journalHasPendingWork(db, id)) return false;
          const row = session.get(key, id);
          if (!row) return true; // An alias need never have published a session.
          if (row.current === 1) matched = true;
          return row.quiet === 1 && (row.current === 1 || (row.current === 0 && row.retired === 1));
        });
        if (quiet && matched) clear.add(key);
      }
    })();
    return clear;
  } finally { db.close(); }
}

/** The registry's turn, reservations and operation custody come from one read
 * transaction. The queue and interruption readers also have to establish that
 * they have no owed work for the exact host or any of its conversation aliases. */
export function readCandidateHandoffWork(
  directory: string, sqlite: boolean, rows: ReadonlyMap<string, CandidateSettlementRow>,
  journalFile = path.join(directory, "runtime-events.sqlite"),
): ReadonlySet<string> {
  const filename = path.join(directory, sqlite ? "agent-registry.sqlite" : "agent-registry.json");
  const read = (file: RegistryFile) => {
    const candidates = clearRegistryWork(file, rows);
    if (candidates.size === 0) return new Set<string>();
    const queued = queuedHandoffs(directory);
    const owedKeys = new Set(queued.map(row => `${row.engine}:${row.engineSessionId}`));
    const owedIds = new Set(queued.map(row => row.conversationId));
    const cutDirectory = interruptionObligationDirectory(filename);
    visitUnresolvedRecipientInterruptions(cutDirectory, [...candidates.values()].flatMap(row => row.ids), record => {
      owedKeys.add(record.hostKey);
      owedIds.add(record.conversationId);
    });
    const journalClear = journalClearedKeys(journalFile, candidates);
    const events = path.join(directory, "structured-host-events");
    const clear = new Set<string>();
    for (const [key, { ids, sessionId }] of candidates) {
      if (!journalClear.has(key) || owedKeys.has(key) || ids.some(id => owedIds.has(id))) continue;
      const { requiredCursor: cursor, fencedTurn } = rows.get(key)!;
      const ledger = readHostTurnRecord(sessionId, { directory: events, frames: false, attention: true, fencedTurnId: fencedTurn?.id });
      if (ledger.state === "unreadable" || (ledger.state === "absent" && cursor > 0)) continue;
      if (ledger.state === "read" && ((ledger.lastSeq ?? 0) < cursor || ledger.blockingAttention
        || ledger.complete === false || (ledger.turn && ledger.turn.closed?.by !== "turn-ended"))) continue;
      if (fencedTurn && (ledger.state !== "read" || (ledger.fencedTurnEndSeq ?? 0) <= fencedTurn.cursor)) continue;
      if (ledger.state === "read" && ledger.latestStatus && ledger.latestStatus.seq > (ledger.turn?.closed?.seq ?? 0)
        && (ledger.latestStatus.status === "active" || blockingHostActivityFlags(ledger.latestStatus.activeFlags ?? []).length)) continue;
      clear.add(key);
    }
    return clear;
  };
  if (!sqlite) return read(normalizeRegistry(JSON.parse(fs.readFileSync(filename, "utf8"))));
  const store = new SqliteAgentRegistryStore(filename, {
    readOnly: true, normalize: normalizeRegistry, initialSnapshot: () => { throw new Error("the SQLite registry is missing"); },
  });
  try { return store.read(read, { skipColdKeyInitialization: true }); }
  finally { store.close(); }
}
