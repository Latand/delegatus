import { antigravityHomeFromArtifactPath } from "@/lib/accounts/antigravity";
import { hostExitHandoffVersion } from "@/lib/runtime/hostExit";
import { claudeDeliveryFile } from "@/lib/runtime/claudeNativeDelivery";
import { openDeliveryProgressDatabase } from "@/lib/runtime/deliveryProgress";
import { registryEntryScopes, registryHandoffClock } from "@/lib/agent/registryHandoffClock";
import { handoffVersion, readHandoffClock } from "@/lib/runtime/handoffWriteClock";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { conversationIdsResolvingTo, normalizeRegistry, resolveConversationAlias, type AgentRegistry, type AgentRegistryEntry, type RegistryFile } from "@/lib/agent/registry";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { agentTurnNativeCursor, observationAllowsSettlement, validAgentFacts, validHandoffObservation } from "@/lib/agentState/model";
import { sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { fileSignature, transcriptArtifactId } from "@/lib/agentState/transcript";
import { entryRevision, subjectId } from "@/lib/agentState/store";
import { registryAgentProjection, registryConversationsForEntryKey, registryKeysMatchingBounded, registryRowsMatching, SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { hostWorkCheckpoint } from "@/lib/runtime/hostWorkCheckpoint";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import type { RuntimeEngine, RuntimeWriterStatus } from "@/lib/runtime/contracts";
import { codexRequestDigest } from "@/lib/runtime/codexRequestReceipt";
import type { HostState, RuntimeEvent as HostEvent } from "@/lib/runtime/engineHost";
import { engineItemVoiceResponse } from "@/lib/runtime/engineHostEvents";
import { appendVoiceResponse, type RuntimeVoiceDelivery, type RuntimeVoiceResponse } from "@/lib/runtime/voiceDelivery";
import { hostTurnRecordIdentity, readHostTurnRecord } from "@/lib/runtime/eventStore";
import { handoffSessionKeySql, SqliteHandoffQueueStore } from "@/lib/runtime/handoffQueueStore";
import type { HandoffRow } from "@/lib/runtime/handoffQueue";
import { interruptionObligationDirectory, visitUnresolvedRecipientInterruptions } from "@/lib/runtime/interruptionObligations";
import { OPEN_RETIREMENT_DELIVERIES, OPEN_SPAWN_RECEIPTS } from "@/lib/runtime/retirementOperation";
import { nativeReceiptKinds, type HandoffWriterWork } from "./handoffWriterWork";
import { journalHasPendingWork } from "./journalPendingWork";
import { fencedWork, openHandoffDatabase, type CandidateSettlementRow, type FencedWork } from "./candidateLiveHandoff";

function queuedHandoffs(directory: string, scopes: string[]) {
  const filename = path.join(directory, "handoff-queue.sqlite");
  const db = openHandoffDatabase(filename);
  try {
    return db.transaction(() => {
      const clock = readHandoffClock(db, scopes);
      const ids = scopes.filter(scope => scope.startsWith("conversation:")).map(scope => scope.slice("conversation:".length));
      const keys = scopes.filter(scope => scope.startsWith("session:")).map(scope => scope.slice("session:".length));
      const rows = db.query<{ value_json: string }, [string, string]>(`
        SELECT value_json FROM handoff_rows WHERE conversation_id IN (SELECT value FROM json_each(?))
          OR (${handoffSessionKeySql}) IN (SELECT value FROM json_each(?))
      `).all(JSON.stringify(ids), JSON.stringify(keys))
        .map(row => JSON.parse(row.value_json) as HandoffRow)
        .filter(row => {
          const replayed = new Set(row.replayedDeliveryIds);
          return row.pendingDeliveries.some(delivery => !replayed.has(delivery.deliveryId));
        });
      return { clock, rows };
    })();
  } finally { db.close(); }
}

type NativeSession = RuntimeWriterStatus["sessionKey"];

interface CandidateGenerations {
  ids: string[];
  deliveryAdmissionSeq: number;
  generations: (NativeSession & { path: string })[];
}

function clearRegistryWork(file: RegistryFile, rows: ReadonlyMap<string, CandidateSettlementRow>) {
  const clear = new Map<string, CandidateGenerations>();
  for (const [key, observed] of rows) {
    const entry = file.entries[key];
    if (!entry || entry.structuredHost?.releasedWriter?.settlement !== observed.structuredHost?.releasedWriter?.settlement
      || entry.claimEpoch !== observed.claimEpoch || entry.claimOwner !== observed.claimOwner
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
    if (pendingDelivery || conversation.incomingDeliveryHealth?.uncertain) continue;
    const generations = ids.flatMap(id => {
      const row = file.conversations[id];
      return row?.generations.map(generation => ({ engine: row.engine, sessionId: generation.id, path: generation.path })) ?? [];
    });
    clear.set(key, { ids, generations, deliveryAdmissionSeq: conversation.deliveryAdmissionSeq ?? 0 });
  }
  return clear;
}

interface JournalSessionWork {
  hostKey: string;
  sessionId: string;
  cursor: number;
  writerTurns: Map<string, number>;
  artifactPath?: string | null;
}

function nativeReceiptOwners(db: Database, ids: string[]) {
  // A successor may have replaced the sole session entity for this ID.
  // The native producer's retained receipt still owns its original scope.
  const idsJson = JSON.stringify(ids);
  const receiptSessions = new Map<string, Map<string, NativeSession>>();
  const ownedReceipts = db.query<{ id: string; producer_key: string }, [string, string, string, string]>(`
    SELECT json_extract(event_json, '$.scope.id') AS id, producer_key FROM producer_receipts
    WHERE producer_kind IN (SELECT value FROM json_each(?)) AND producer_key>=? AND producer_key<?
      AND json_extract(event_json, '$.scope.type')='session'
      AND json_extract(event_json, '$.scope.id') IN (SELECT value FROM json_each(?))
  `);
  for (const engine of ["codex", "claude", "copilot", "antigravity"] as const) {
    const prefix = `engine-host:${engine}:`;
    for (const receipt of ownedReceipts.iterate(JSON.stringify(nativeReceiptKinds(engine)), prefix, `${prefix}\uffff`, idsJson)) {
      const match = /^(.+?):\d+(?::tail:\d+)?$/.exec(receipt.producer_key.slice(prefix.length));
      if (!match) throw new Error("a native handoff receipt has no verifiable session key");
      const owned = receiptSessions.get(receipt.id) ?? new Map<string, NativeSession>();
      const sessionId = match[1]!;
      owned.set(`${engine}:${sessionId}`, { engine, sessionId });
      receiptSessions.set(receipt.id, owned);
    }
  }
  return receiptSessions;
}

/** A released writer may have stopped before its last turn or delivery reached
 * the registry. Read the host's journal directly while it awaits this probe. */
function journalClearedKeys(filename: string, candidates: ReturnType<typeof clearRegistryWork>) {
  const clear = new Map<string, { sessions: Map<string, JournalSessionWork>; admissionSeq: number; version: ReturnType<typeof handoffVersion> }>();
  if (!fs.statSync(filename, { throwIfNoEntry: false })) return clear;
  const db = openHandoffDatabase(filename);
  try {
    db.transaction(() => {
      const metadataSources = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_host_metadata'").get()
        ? ["session_host_metadata"] : [];
      // An incumbent journal may predate recipient admission tracking.
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_operation_admissions'").get()) return;
      const admission = db.query<{ event_seq: number }, [string]>(
        "SELECT event_seq FROM handoff_operation_admissions WHERE conversation_id=?",
      );
      const session = db.query<{ sessionId: string | null; engine: RuntimeEngine | null; current: number | null; retired: number | null; writerWork: string | null; quiet: number | null }, [string, string]>(`
        SELECT json_extract(state_json, '$.sessionKey.sessionId') AS sessionId,
          json_extract(state_json, '$.sessionKey.engine') AS engine,
          (json_extract(state_json, '$.sessionKey.engine') || ':' || json_extract(state_json, '$.sessionKey.sessionId')) = ? AS current,
          json_extract(state_json, '$.host') IN ('dead','unhosted') AND json_type(state_json, '$.writerClaim') = 'null' AS retired,
          state_json -> '$.handoffWriterWorkV2' AS writerWork,
          json_extract(state_json, '$.conversationId') = id
          AND (json_extract(state_json, '$.turn') = 'idle' OR
            (json_extract(state_json, '$.host') IN ('dead','unhosted') AND json_extract(state_json, '$.turn') = 'unknown'
             AND json_type(state_json, '$.writerClaim') = 'null'))
          AND json_type(state_json, '$.activeTurnId') = 'null'
          AND json_type(state_json, '$.attentionIds') = 'array' AND json_array_length(state_json, '$.attentionIds') = 0
          AND json_type(state_json, '$.nativeTurnClaims') = 'array' AND json_array_length(state_json, '$.nativeTurnClaims') = 0
          AND NOT EXISTS (SELECT 1 FROM json_each(state_json, '$.voiceDeliveries') delivery
            WHERE json_extract(delivery.value, '$.ready') = 1)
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
        SELECT producer_key FROM producer_receipts WHERE producer_kind IN (SELECT value FROM json_each(?)) AND producer_key>=? AND producer_key<?
      `);
      const receiptSessions = nativeReceiptOwners(db, ids);
      // The incumbent journal can predate the compacted ACP cursor table.
      const checkpointed = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_native_cursors'").get() !== null;
      const generationCursor = checkpointed ? db.query<{ cursor: number | null }, [string, string]>(
        "SELECT MAX(cursor) AS cursor FROM handoff_native_cursors WHERE engine=? AND session_id=?",
      ) : null;
      if (checkpointed) {
        for (const row of db.query<NativeSession & { id: string }, [string]>(`
          SELECT conversation_id AS id, engine, session_id AS sessionId FROM handoff_native_cursors
          WHERE conversation_id IN (SELECT value FROM json_each(?))
        `).iterate(JSON.stringify(ids))) {
          const owned = receiptSessions.get(row.id) ?? new Map<string, NativeSession>();
          owned.set(`${row.engine}:${row.sessionId}`, row);
          receiptSessions.set(row.id, owned);
        }
      }
      for (const [key, candidate] of candidates) {
        const sessions = new Map<string, JournalSessionWork>();
        const addSession = (engine: RuntimeEngine, sessionId: string) => {
          const hostKey = `${engine}:${sessionId}`;
          let work = sessions.get(hostKey);
          if (!work) {
            const prefix = `engine-host:${hostKey}:`;
            let cursor = generationCursor?.get(engine, sessionId)?.cursor ?? 0;
            for (const receipt of receipts.iterate(JSON.stringify(nativeReceiptKinds(engine)), prefix, `${prefix}\uffff`)) {
              const sequence = /^(\d+)(?::tail:\d+)?$/.exec(receipt.producer_key.slice(prefix.length));
              if (sequence) cursor = Math.max(cursor, Number(sequence[1]));
            }
            work = { hostKey, sessionId, cursor, writerTurns: new Map() };
            sessions.set(hostKey, work);
          }
          return work;
        };
        for (const generation of candidate.generations) {
          const session = addSession(generation.engine, generation.sessionId);
          if (session.artifactPath === undefined) session.artifactPath = generation.path;
          else if (session.artifactPath !== generation.path) session.artifactPath = null;
        }
        let matched = false;
        let admissionSeq = 0;
        const quiet = candidate.ids.every(id => {
          if (openAttention.has(id) || journalHasPendingWork(db, id)) return false;
          admissionSeq = Math.max(admissionSeq, admission.get(id)?.event_seq ?? 0);
          for (const owner of receiptSessions.get(id)?.values() ?? []) addSession(owner.engine, owner.sessionId);
          const row = session.get(key, id);
          if (!row) return true; // An alias need never have published a session.
          if (row.current === 1) matched = true;
          else if (row.current !== 0 || row.retired !== 1) return false;
          if (typeof row.sessionId !== "string" || !row.sessionId || !row.engine
            || !["claude", "codex", "copilot", "antigravity"].includes(row.engine)) return false;
          addSession(row.engine, row.sessionId);
          const work: HandoffWriterWork = row.writerWork === null ? null : JSON.parse(row.writerWork);
          if (!work) return false;
          for (const generation of work) {
            const session = addSession(generation.engine, generation.sessionId);
            session.cursor = Math.max(session.cursor, generation.cursor);
            for (const turn of generation.turns) {
              if (!turn.id || turn.needsProjection || turn.cursor === null) return false;
              const cursor = turn.projectedEnd === undefined ? turn.cursor : turn.projectedEnd - 1;
              session.writerTurns.set(turn.id, Math.max(cursor, session.writerTurns.get(turn.id) ?? 0));
            }
          }
          return row.quiet === 1;
        });
        if (quiet && matched) {
          const scopes = workScopes(candidate.ids, sessions.keys());
          clear.set(key, { sessions, admissionSeq, version: handoffVersion(readHandoffClock(db, scopes, metadataSources), scopes) });
        }
      }
    })();
    return clear;
  } finally { db.close(); }
}

function voiceDigest(delivery: RuntimeVoiceDelivery) {
  return createHash("sha256").update(JSON.stringify(delivery.responses)).digest("hex");
}

type VoiceEvent = { response: RuntimeVoiceResponse } | { completed: boolean } | { deliveryId: string; digest: string };

/** Native records arrive newest first. Replay the voice events in source order
 * so edits keep their response position and an ack consumes only its own body. */
function terminalVoiceReplay(hostKey: string, replayTurns?: ReadonlySet<string>) {
  const released = new Set<string>();
  const split = new Set<string>();
  const pending = new Set<string>();
  const byTurn = new Map<string, VoiceEvent[]>();
  const record = (turnId: string, event: VoiceEvent) => {
    if (replayTurns && !replayTurns.has(turnId)) return;
    if (released.has(turnId)) split.add(turnId);
    const events = byTurn.get(turnId);
    if (events) events.push(event);
    else byTurn.set(turnId, [event]);
  };
  function settled(turnId: string): boolean {
    const events = byTurn.get(turnId);
    if (!events) return true;
    byTurn.delete(turnId);
    let deliveries: RuntimeVoiceDelivery[] = [];
    for (const event of events.reverse()) {
      if ("response" in event) deliveries = appendVoiceResponse(deliveries, turnId, event.response);
      else if ("completed" in event) {
        if (!event.completed) deliveries = [];
        else if (deliveries[0]) deliveries[0].ready = true;
      } else if (deliveries[0]?.ready && deliveries[0].deliveryId === event.deliveryId
        && voiceDigest(deliveries[0]) === event.digest) deliveries = [];
    }
    return deliveries.length === 0;
  }
  return {
    observe(event: HostEvent): boolean {
      if (event.kind === "turn-ended") record(event.turnId, { completed: event.status === "completed" });
      else if (event.kind === "turn-started" && !replayTurns && byTurn.has(event.turnId)) {
        // Most turns have a single start. Release their bodies immediately.
        // An older fragment of this turn may reveal a restated start below.
        released.add(event.turnId);
        if (!settled(event.turnId)) pending.add(event.turnId);
      }
      else if (event.kind === "item" && event.phase === "completed") {
        const response = engineItemVoiceResponse(hostKey, event);
        if (response) {
          if (!event.turnId) return false;
          record(event.turnId, { response });
        }
      } else if (event.kind === "realtime-delivery-acknowledged" && event.deliveryId.startsWith("voice:[")) {
        // Terminal delivery ids encode the turn and the ordered response ids.
        // The full id and digest are checked again against the rebuilt delivery.
        let parts: unknown;
        try { parts = JSON.parse(event.deliveryId.slice("voice:".length)); } catch { return true; }
        if (Array.isArray(parts) && typeof parts[0] === "string") record(parts[0], event);
      }
      return true;
    },
    unresolved() {
      for (const id of byTurn.keys()) if (!settled(id)) pending.add(id);
      return pending;
    },
    split,
  };
}

/** The restart cut may close at transport loss. Settlement needs the subsequent native
 * disposition for each captured identity and each request still ahead of its projection. */
function ledgerSettled(directory: string, session: JournalSessionWork, fence?: FencedWork): boolean {
  if (fence && (fence.unidentifiedWork || fence.eventCursor === undefined)) return false;
  const turns = new Map(fence?.turns?.map(ref => [ref.id, ref.cursor] as const));
  for (const [id, cursor] of session.writerTurns) turns.set(id, Math.max(cursor, turns.get(id) ?? 0));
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
  const completedReviews = new Set<string>();
  const interruptedReviewTurns = new Set<string>();
  const terminalVoice = terminalVoiceReplay(session.hostKey);
  const ledger = readHostTurnRecord(session.sessionId, { directory, frames: false, visitNewestFirst(event) {
    if (!outstanding && !terminalVoice.observe(event)) outstanding = true;
    if (event.kind === "turn-ended") {
      if (!cancelledAt.has(event.turnId)) cancelledAt.set(event.turnId, event.status === "completed" ? 0 : event.seq);
      if (event.status === "interrupted" && event.interruptionSource !== "history") interruptedReviewTurns.add(event.turnId);
      else interruptedReviewTurns.delete(event.turnId);
      nextEnd.set(event.turnId, event.seq);
      if (event.seq > (turns.get(event.turnId) ?? Infinity)) fencedEnds.set(event.turnId, event.seq);
    } else if (event.kind === "turn-started") {
      if (!cancelledAt.has(event.turnId)) cancelledAt.set(event.turnId, 0);
      interruptedReviewTurns.delete(event.turnId);
      const end = nextEnd.get(event.turnId);
      if (end === undefined) outstanding = true;
      else observeTurn(event.seq, end);
    } else if (event.kind === "item") {
      const item = event.item as { type?: unknown; id?: unknown } | null;
      if (item?.type !== "autoApprovalReview") return;
      if (typeof item.id !== "string" || !item.id) { outstanding = true; return; }
      const review = JSON.stringify([event.turnId, item.id]);
      if (event.phase === "completed") completedReviews.add(review);
      else if (!completedReviews.has(review) && !(event.turnId && interruptedReviewTurns.has(event.turnId))) outstanding = true;
    } else if (event.kind === "realtime-delivery-acknowledged") {
      acknowledged.add(JSON.stringify([event.deliveryId, event.digest]));
    } else if (event.kind === "realtime-delivery-progress") {
      const key = JSON.stringify([event.deliveryId, event.digest]);
      if (!acknowledged.has(key) && !pendingVoice.has(key)) pendingVoice.set(key, event.seq);
    } else if (event.kind === "voice-chunk") {
      const digest = voiceDigest(event.delivery);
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
  const requiredCursor = Math.max(session.cursor, fence?.eventCursor ?? 0);
  if (!Number.isSafeInteger(requiredCursor) || requiredCursor < 0) return false;
  if (ledger.state === "absent") return requiredCursor === 0;
  if (ledger.state !== "read" || !ledger.complete || (ledger.lastSeq ?? 0) < requiredCursor) return false;
  const unresolved = terminalVoice.unresolved();
  if (!unresolved.size) return true;
  for (const id of unresolved) if (!terminalVoice.split.has(id)) return false;
  // A repeated start can split the list of response ids covered by one ack.
  // Rejoin only those turns, from the same immutable ledger observation.
  const replay = terminalVoiceReplay(session.hostKey, unresolved);
  const reread = readHostTurnRecord(session.sessionId, { directory, frames: false, visitNewestFirst(event) {
    replay.observe(event);
  } });
  return reread.state === "read" && reread.complete === true && reread.identity === ledger.identity && !replay.unresolved().size;
}

function databaseClock(db: Database, scopes: string[], sources: string[]) {
  try { return db.transaction(() => readHandoffClock(db, scopes, sources))(); }
  finally { db.close(); }
}

function nativeDeliveryVersion(directory: string, engine: AgentRegistryEntry["key"]["engine"], sessionId: string,
  artifactPath: string, prepare: boolean) {
  if (engine === "claude") {
    const ledger = path.join(directory, "claude-delivery-ledger");
    const filename = claudeDeliveryFile(ledger, sessionId);
    // Seed the append-only file so its first append advances the very same
    // inode/length witness as all subsequent delivery records and tail repairs.
    if (prepare && !fs.existsSync(filename)) {
      fs.mkdirSync(ledger, { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(filename, "a", 0o600));
    }
    const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    return fileSignature(stat);
  }
  if (engine === "antigravity") {
    const home = antigravityHomeFromArtifactPath(artifactPath);
    if (!home || path.basename(path.dirname(artifactPath)) !== sessionId) return null;
    const filename = path.join(home, "delivery-acceptance.sqlite");
    if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return null;
    const scopes = ["session:" + sessionId];
    return handoffVersion(databaseClock(openHandoffDatabase(filename), scopes, ["antigravity_delivery_acceptance",
      "antigravity_delivery_ledger_sync", "antigravity_delivery_ledger_fingerprint"]), scopes);
  }
  return [];
}

/** Bind every checked native generation to the artifact and ledger the releasing
 * writer verified. Later reads may veto that immutable evidence. */
function generationEvidence(directory: string, file: RegistryFile, entry: AgentRegistryEntry, session: JournalSessionWork,
  candidate: CandidateGenerations, checkLedger: boolean, work?: FencedWork): string | null {
  const subject = subjectId(entry);
  const observation = registryAgentProjection(file, subject);
  if (!observation || observation.subject !== subject || observation.entryKey !== session.hostKey
    || !validAgentFacts(observation.facts) || observation.facts.subject !== subject || observation.facts.engine !== entry.key.engine
    || !validHandoffObservation(observation)) return null;
  if (!observationAllowsSettlement(observation) || observation.pendingPublication) return null;
  const { process, owner, turn, transcript, obligations } = observation.facts;
  const identity = entry.structuredHost?.process ?? entry.structuredHost?.exitProcess ?? entry.hostExitProcess;
  if (!identity || !process.determined || !sameRecordedProcessIdentity(process.value.identity, identity)
    || !owner.determined || owner.value === "other" || !turn.determined || !transcript.determined) return null;

  // An append can introduce a new turn or background task before the next
  // reconciliation. Check the version without reading the transcript body.
  if (!entry.artifactPath || !observation.conversationId || !candidate.ids.includes(observation.conversationId)
    || session.artifactPath !== entry.artifactPath
    || transcript.value.artifact !== transcriptArtifactId(entry.artifactPath)) return null;
  try {
    if (fileSignature(fs.statSync(entry.artifactPath, { bigint: true })) !== transcript.value.signature) return null;
  } catch { return null; }
  if (entry.key.engine === "claude" && obligations.evidence.ref !== `background-ledger:${transcript.value.signature}`) return null;

  if (observation.handoffCoverageUnknown || observation.handoffTurns === null
    || observation.nativeConflicts === null || observation.nativeConflicts?.length
    || observation.retainedBackground === null || observation.retainedBackground?.length) return null;
  for (const boundary of observation.handoffTurns ?? []) {
    session.writerTurns.set(boundary.id, Math.max(boundary.cursor, session.writerTurns.get(boundary.id) ?? 0));
  }
  const cursor = agentTurnNativeCursor(turn);
  if (cursor === undefined && (turn.evidence.source === "host-memory"
    || (owner.value === "held" && observation.observedEventCursor === undefined))) return null;
  session.cursor = Math.max(session.cursor, observation.observedEventCursor ?? 0, cursor ?? 0);
  const receipts = [];
  const processes = [identity, entry.structuredHost?.exitProcess, entry.hostExitProcess];
  for (const [index, process] of processes.entries()) {
    if (!process) continue;
    if (!process.startIdentity || !process.bootEpoch) return null;
    if (processes.slice(0, index).some(prior => prior && sameRecordedProcessIdentity(prior, process))) continue;
    const version = hostExitHandoffVersion(path.join(directory, "host-exits"), process, checkLedger);
    if (!version) return null;
    receipts.push(version);
  }
  const deliveryVersion = nativeDeliveryVersion(directory, entry.key.engine, session.sessionId, entry.artifactPath, checkLedger);
  if (deliveryVersion === null) return null;
  const events = path.join(directory, "structured-host-events");
  const identityBefore = hostTurnRecordIdentity(session.sessionId, events);
  if (identityBefore === "unreadable") return null;
  if (checkLedger && (!ledgerSettled(events, session, work)
    || hostTurnRecordIdentity(session.sessionId, events) !== identityBefore)) return null;
  // If the ledger was absent, creating and then retiring it must still
  // invalidate the release. Both name changes update the directory inode.
  const ledgerVersion = identityBefore === "absent" ? fileSignature(fs.statSync(events, { bigint: true })) : identityBefore;
  return JSON.stringify([session.hostKey, transcript.value.artifact, transcript.value.signature, ledgerVersion, deliveryVersion, receipts,
    entry.claimEpoch, identity.pid, identity.startIdentity, identity.bootEpoch, work, session.cursor, [...session.writerTurns].sort()]);
}

function workScopes(ids: string[], sessions: Iterable<string>) {
  return ["*", ...ids.map(id => "conversation:" + id), ...Array.from(sessions, key => "session:" + key)];
}

function checkedWork(directory: string, file: RegistryFile, rows: ReadonlyMap<string, CandidateSettlementRow>,
  journalFile: string, checkLedger: boolean) {
  const filename = path.join(directory, "agent-registry.json");
  const candidates = clearRegistryWork(file, rows);
  if (candidates.size === 0) return new Map<string, string>();
  const journalClear = journalClearedKeys(journalFile, candidates);
  if (!journalClear.size) return new Map<string, string>();
  const queueScopes = [...journalClear].flatMap(([key, journal]) => workScopes(candidates.get(key)!.ids, journal.sessions.keys()));
  const { rows: queued, clock: queueClock } = queuedHandoffs(directory, queueScopes);
  const owedKeys = new Set(queued.map(row => `${row.engine}:${row.engineSessionId}`));
  const owedIds = new Set(queued.map(row => row.conversationId));
  const cutDirectory = interruptionObligationDirectory(filename);
  const cutVersion = visitUnresolvedRecipientInterruptions(cutDirectory, [...candidates.values()].flatMap(row => row.ids), record => {
    owedKeys.add(record.hostKey);
    owedIds.add(record.conversationId);
  });
  const progressPath = path.join(directory, "delivery-progress.sqlite");
  const progress = databaseClock(checkLedger ? openDeliveryProgressDatabase(progressPath) : openHandoffDatabase(progressPath), queueScopes,
    ["delivery_progress", "delivery_progress_meta"]);
  const clear = new Map<string, string>();
  for (const [key, candidate] of candidates) {
    const journal = journalClear.get(key);
    if (!journal || candidate.ids.some(id => owedIds.has(id))) continue;
    const versions: string[] = [];
    const settled = [...journal.sessions].every(([hostKey, session]) => {
      const entry = file.entries[hostKey];
      if (!entry || owedKeys.has(hostKey)) return false;
      let work: FencedWork | undefined;
      if (hostKey === key) {
        work = rows.get(key)!.work;
      } else {
        if (entry.hostExitCheckpoint) work = fencedWork(entry.hostExitCheckpoint);
        const host = entry.structuredHost;
        if (!work && (host?.signalDomain?.retired || (!host && entry.hostExitProcess))) return false;
        if (host) work = fencedWork(hostWorkCheckpoint(host), work);
      }
      const version = generationEvidence(directory, file, entry, session, candidate, checkLedger, work);
      if (!version) return false;
      versions.push(version);
      return true;
    });
    if (!settled) continue;
    const scopes = workScopes(candidate.ids, journal.sessions.keys());
    const registryScopes = [...scopes];
    for (const hostKey of journal.sessions.keys()) {
      registryScopes.push(...registryEntryScopes(hostKey, file.entries[hostKey]!));
    }
    // The release commits one entry update. All other writes advance past
    // this predicted version, including a later write of the same payload.
    const writer = file.entries[key]!;
    const advancing = new Set(writer.claimOwner ? registryEntryScopes(key, writer) : []);
    const registryVersion = handoffVersion(registryHandoffClock(file, registryScopes), registryScopes, advancing);
    const signature = createHash("sha256").update(JSON.stringify([
      candidate.ids.slice().sort(), candidate.deliveryAdmissionSeq, journal.admissionSeq, versions.sort(),
      registryVersion, journal.version, cutVersion, handoffVersion(queueClock, scopes), handoffVersion(progress, scopes),
    ])).digest("hex");
    clear.set(key, signature);
  }
  return clear;
}

/** Read native history before acquiring the release write lock. The callback
 * runs inside that write, resamples the transport, and rechecks all inputs
 * against the versions whose history we verified while the writer was held. */
export function prepareReleaseAttestation(registry: AgentRegistry, key: SessionKey, sample: () => HostState | null,
  journalFile = process.env.LLV_RUNTIME_JOURNAL || path.join(path.dirname(registry.filename), "runtime-events.sqlite")) {
  const directory = path.dirname(registry.filename);
  const id = sessionKeyId(key);
  const inspect = (file: RegistryFile, entry: AgentRegistryEntry, checkLedger: boolean): string | null => {
    const state = sample();
    const host = entry.structuredHost;
    if (!host?.process || entry.status !== "idle" || state?.status !== "idle" || state.sessionKey !== entry.key.sessionId
      || state.pid !== host.process.pid || state.processStartIdentity !== host.process.startIdentity
      || state.endpoint !== host.endpoint || state.eventCursor !== host.eventCursor
      || state.activeTurnRef !== null || state.pendingAttention.length || state.agentStateAttention?.unverified !== false
      || state.agentStateAttention.pending.length || state.pendingQuestions?.length || state.pendingPermissions?.length
      || state.pendingToolUses?.length || state.providerRetry || blockingHostActivityFlags(state.activeFlags).length
      || entry.pendingAction || entry.pendingHostExits?.length || entry.structuredWriterRetired
      || entry.structuredTerminationSurvivors?.length) return null;
    const observation = registryAgentProjection(file, subjectId(entry));
    if (!observation || observation.facts.revision !== entryRevision(entry)
      || !observation.facts.owner.determined || observation.facts.owner.value !== "held") return null;
    const work = fencedWork(hostWorkCheckpoint(host));
    if (!work.quiet) return null;
    if (checkLedger) {
      fs.mkdirSync(path.join(directory, "structured-host-events"), { recursive: true, mode: 0o700 });
      const queue = path.join(directory, "handoff-queue.sqlite");
      if (!fs.statSync(queue, { throwIfNoEntry: false })) new SqliteHandoffQueueStore(queue).close();
    }
    return checkedWork(directory, file, new Map([[id, { ...entry, work }]]), journalFile, checkLedger).get(id) ?? null;
  };
  let prepared: string | null;
  try {
    prepared = registry.agentStateRead(file => {
      const entry = file.entries[id];
      return entry?.claimOwner ? inspect(file, entry, true) : null;
    });
  } catch { prepared = null; }
  return (file: RegistryFile, entry: AgentRegistryEntry) =>
    prepared && inspect(file, entry, false) === prepared ? prepared : null;
}

export function readCandidateHandoffWork(
  directory: string, sqlite: boolean, rows: ReadonlyMap<string, CandidateSettlementRow>,
  journalFile = path.join(directory, "runtime-events.sqlite"),
): ReadonlySet<string> {
  const filename = path.join(directory, sqlite ? "agent-registry.sqlite" : "agent-registry.json");
  const read = (file: RegistryFile) => {
    const clear = new Set<string>();
    for (const [key, signature] of checkedWork(directory, file, rows, journalFile, false)) {
      if (rows.get(key)?.structuredHost?.releasedWriter?.settlement === signature) clear.add(key);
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
