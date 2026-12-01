import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { conversationIdsResolvingTo, normalizeRegistry, resolveConversationAlias, type RegistryFile } from "@/lib/agent/registry";
import { registryConversationsForEntryKey, registryKeysMatchingBounded, registryRowsMatching, SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { hostWorkCheckpoint } from "@/lib/runtime/hostWorkCheckpoint";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import { runtimeHostKindForEngine, type RuntimeEngine } from "@/lib/runtime/contracts";
import { codexRequestDigest } from "@/lib/runtime/codexRequestReceipt";
import { readHostTurnRecord } from "@/lib/runtime/eventStore";
import type { HandoffRow } from "@/lib/runtime/handoffQueue";
import { interruptionObligationDirectory, visitUnresolvedRecipientInterruptions } from "@/lib/runtime/interruptionObligations";
import { OPEN_RETIREMENT_DELIVERIES, OPEN_SPAWN_RECEIPTS } from "@/lib/runtime/retirementOperation";
import { journalHasPendingWork } from "./journalPendingWork";
import { fencedWork, type CandidateSettlementRow, type FencedWork } from "./candidateLiveHandoff";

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
  const clear = new Map<string, { ids: string[] }>();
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
    clear.set(key, { ids });
  }
  return clear;
}

/** A released writer may have stopped before its last turn or delivery reached
 * the registry. Read the host's journal directly while it awaits this probe. */
function journalClearedKeys(filename: string, candidates: ReturnType<typeof clearRegistryWork>) {
  const clear = new Map<string, Map<string, { sessionId: string; cursor: number }>>();
  if (!fs.statSync(filename, { throwIfNoEntry: false })) return clear;
  const db = new Database(filename, { readonly: true });
  try {
    db.transaction(() => {
      const session = db.query<{ sessionId: string | null; engine: RuntimeEngine | null; current: number | null; retired: number | null; quiet: number | null }, [string, string]>(`
        SELECT json_extract(state_json, '$.sessionKey.sessionId') AS sessionId,
          json_extract(state_json, '$.sessionKey.engine') AS engine,
          (json_extract(state_json, '$.sessionKey.engine') || ':' || json_extract(state_json, '$.sessionKey.sessionId')) = ? AS current,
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
      const receipts = db.query<{ producer_key: string }, [string, string, string]>(`
        SELECT producer_key FROM producer_receipts WHERE producer_kind=? AND producer_key>=? AND producer_key<?
      `);
      for (const [key, candidate] of candidates) {
        const sessions = new Map<string, { sessionId: string; cursor: number }>();
        let matched = false;
        const quiet = candidate.ids.every(id => {
          if (openAttention.has(id) || journalHasPendingWork(db, id)) return false;
          const row = session.get(key, id);
          if (!row) return true; // An alias need never have published a session.
          if (row.current === 1) matched = true;
          else if (row.current !== 0 || row.retired !== 1) return false;
          if (typeof row.sessionId !== "string" || !row.sessionId || !row.engine
            || !["claude", "codex", "copilot", "antigravity"].includes(row.engine)) return false;
          const hostKey = `${row.engine}:${row.sessionId}`;
          if (!sessions.has(hostKey)) {
            const prefix = `engine-host:${hostKey}:`;
            let cursor = 0;
            for (const receipt of receipts.iterate(runtimeHostKindForEngine(row.engine), prefix, `${prefix}\uffff`)) {
              const sequence = /^(\d+)(?::tail:\d+)?$/.exec(receipt.producer_key.slice(prefix.length));
              if (sequence) cursor = Math.max(cursor, Number(sequence[1]));
            }
            sessions.set(hostKey, { sessionId: row.sessionId, cursor });
          }
          return row.quiet === 1;
        });
        if (quiet && matched) clear.set(key, sessions);
      }
    })();
    return clear;
  } finally { db.close(); }
}

/** The restart cut may close at transport loss. Settlement needs the subsequent native
 * disposition for each captured identity and each request still ahead of its projection. */
function ledgerSettled(directory: string, sessionId: string, requiredCursor: number, fence?: FencedWork): boolean {
  if (fence && (fence.unidentifiedWork || fence.eventCursor === undefined)) return false;
  const turns = new Map(fence?.turns?.map(ref => [ref.id, ref.cursor] as const));
  const attention = new Map(fence?.attention?.map(ref => [ref.id, ref.cursor] as const));
  // During reverse replay this is the first end after the event being visited.
  // Restated starts share that end; a later correction to a closed turn cannot settle a new wait.
  const nextEnd = new Map<string, number>();
  const fencedEnds = new Map<string, number>();
  const seenRequests = new Set<string>();
  let outstanding = false;
  let busySeq = 0;
  let idleSeq = 0;
  const activityCursor = fence?.activityCursor;
  let busyEnded = false;
  let activityEnded = false;
  const observeTurn = (start: number, end: number) => {
    if (start <= busySeq && busySeq < end) busyEnded = true;
    if (activityCursor !== undefined && start <= activityCursor && activityCursor < end) activityEnded = true;
  };
  const acknowledged = new Set<string>();
  const pendingVoice = new Map<string, number>();
  const cancelledAt = new Map<string, number>();
  const ledger = readHostTurnRecord(sessionId, { directory, frames: false, visitNewestFirst(event) {
    if (event.kind === "turn-ended") {
      if (!cancelledAt.has(event.turnId)) cancelledAt.set(event.turnId, event.status === "completed" ? 0 : event.seq);
      nextEnd.set(event.turnId, event.seq);
      if (event.seq > (turns.get(event.turnId) ?? Infinity)) fencedEnds.set(event.turnId, event.seq);
    } else if (event.kind === "turn-started") {
      if (!cancelledAt.has(event.turnId)) cancelledAt.set(event.turnId, 0);
      const end = nextEnd.get(event.turnId);
      if (end === undefined) outstanding = true;
      else observeTurn(event.seq, end);
    } else if (event.kind === "realtime-delivery-acknowledged") {
      acknowledged.add(JSON.stringify([event.deliveryId, event.digest]));
    } else if (event.kind === "realtime-delivery-progress") {
      const key = JSON.stringify([event.deliveryId, event.digest]);
      if (!acknowledged.has(key) && !pendingVoice.has(key)) pendingVoice.set(key, event.seq);
    } else if (event.kind === "voice-chunk") {
      const digest = createHash("sha256").update(JSON.stringify(event.delivery.responses)).digest("hex");
      const key = JSON.stringify([event.delivery.deliveryId, digest]);
      const cancellation = cancelledAt.get(event.turnId) ?? 0;
      if (cancellation > (pendingVoice.get(key) ?? event.seq)) pendingVoice.delete(key);
      else if (!acknowledged.has(key)) outstanding = true;
    } else if (event.kind === "attention" || event.kind === "attention-resolved") {
      const receipt = event.codexReceipt;
      if (receipt?.gateWait) return;
      const key = JSON.stringify([event.id, receipt && codexRequestDigest(receipt.identity)]);
      if (seenRequests.has(key)) return;
      seenRequests.add(key);
      if (event.kind === "attention" || (receipt?.recovery && !receipt.serverResolution)) outstanding = true;
      else if (event.seq > (attention.get(event.id) ?? Infinity)) attention.delete(event.id);
    } else if (event.kind === "session-status" && !idleSeq) {
      const busy = event.status === "active" || blockingHostActivityFlags(event.activeFlags ?? []).length > 0;
      if (busy) busySeq ||= event.seq;
      else if (event.status === "idle") idleSeq = event.seq;
    }
  } });
  for (const [id, end] of fencedEnds) observeTurn(turns.get(id)!, end);
  if (outstanding || pendingVoice.size || turns.size !== fencedEnds.size || attention.size || (busySeq && !busyEnded)) return false;
  if (activityCursor !== undefined && idleSeq <= activityCursor && !activityEnded) return false;
  if (ledger.state === "absent") return requiredCursor === 0;
  return ledger.state === "read" && ledger.complete === true && (ledger.lastSeq ?? 0) >= requiredCursor;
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
    for (const [key, { ids }] of candidates) {
      const sessions = journalClear.get(key);
      if (!sessions || ids.some(id => owedIds.has(id))) continue;
      const settled = [...sessions].every(([hostKey, session]) => {
        if (owedKeys.has(hostKey)) return false;
        let work: FencedWork | undefined;
        if (hostKey === key) {
          work = rows.get(key)!.work;
        } else {
          const entry = file.entries[hostKey];
          if (entry?.hostExitCheckpoint) work = fencedWork(entry.hostExitCheckpoint);
          const host = entry?.structuredHost;
          if (!work && (host?.signalDomain?.retired || (!host && entry?.hostExitProcess))) return false;
          if (host) work = fencedWork(hostWorkCheckpoint(host), work);
        }
        return ledgerSettled(events, session.sessionId, Math.max(session.cursor, work?.eventCursor ?? 0), work);
      });
      if (!settled) continue;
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
