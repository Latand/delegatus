import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { conversationIdsResolvingTo, normalizeRegistry, resolveConversationAlias, type RegistryFile } from "@/lib/agent/registry";
import { registryConversationsForEntryKey, registryKeysMatchingBounded, registryRowsMatching, SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { readHostTurnRecord } from "@/lib/runtime/eventStore";
import type { HandoffRow } from "@/lib/runtime/handoffQueue";
import { interruptionObligationDirectory, interruptionObligationUnresolved, recipientInterruptionEvidence } from "@/lib/runtime/interruptionObligations";
import { OPEN_RETIREMENT_DELIVERIES, OPEN_SPAWN_RECEIPTS } from "@/lib/runtime/retirementOperation";
import type { CandidateHandoffRow } from "./candidateLiveHandoff";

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

function clearRegistryWork(file: RegistryFile, rows: ReadonlyMap<string, CandidateHandoffRow>) {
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

/** The registry's turn, reservations and operation custody come from one read
 * transaction. The queue and interruption readers also have to establish that
 * they have no owed work for the exact host or any of its conversation aliases. */
export function readCandidateHandoffWork(
  directory: string, sqlite: boolean, rows: ReadonlyMap<string, CandidateHandoffRow>,
): ReadonlySet<string> {
  const filename = path.join(directory, sqlite ? "agent-registry.sqlite" : "agent-registry.json");
  const read = (file: RegistryFile) => {
    const candidates = clearRegistryWork(file, rows);
    if (candidates.size === 0) return new Set<string>();
    const queued = queuedHandoffs(directory);
    const owedKeys = new Set(queued.map(row => `${row.engine}:${row.engineSessionId}`));
    const owedIds = new Set(queued.map(row => row.conversationId));
    const cutDirectory = interruptionObligationDirectory(filename);
    const { records } = recipientInterruptionEvidence(cutDirectory, [...candidates.values()].flatMap(row => row.ids));
    for (const record of records.filter(interruptionObligationUnresolved)) {
      owedKeys.add(record.hostKey);
      owedIds.add(record.conversationId);
    }
    const events = path.join(directory, "structured-host-events");
    const clear = new Set<string>();
    for (const [key, { ids, sessionId }] of candidates) {
      if (owedKeys.has(key) || ids.some(id => owedIds.has(id))) continue;
      const ledger = readHostTurnRecord(sessionId, { directory: events, frames: false });
      if (ledger.state === "unreadable" || (ledger.state === "read"
        && (ledger.complete === false || (ledger.turn && ledger.turn.closed?.by !== "turn-ended")))) continue;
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
