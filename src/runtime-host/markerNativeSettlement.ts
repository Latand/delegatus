import { deliverySnapshot } from "@/lib/runtime/claudeDeliveryStore";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { observeMarkerProgress } from "./markerDeliveryProgress";
import { OWNER_ENDINGS_CURSOR } from "@/lib/agent/registryEndings";
import { registryRecoveryIndexCount, STARTUP_FALLBACK_WATERMARK } from "@/lib/agent/sqliteRegistryStore";
import { registryHandoffViewComplete } from "@/lib/agent/registryArchive";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import { turnStateFromRecords } from "@/lib/agentState/nativeTurnState";
import { validAgentFacts, validHandoffObservation, type AgentProjection } from "@/lib/agentState/model";
import { subjectId } from "@/lib/agentState/store";
import { fileSignature, transcriptArtifactId } from "@/lib/agentState/transcript";
import { nativeConsumed, parseDeliveryRecords, replayClaudeDeliveries } from "@/lib/runtime/claudeNativeDelivery";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import { readHostTurnRecord } from "@/lib/runtime/eventStore";
import { interruptionObligationDirectory, interruptionObligationUnresolved, withInterruptionHandoffAdmission } from "@/lib/runtime/interruptionObligations";
import { sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { type MarkerWitness, watchMarkerSources, markerWitnessCurrent } from "./markerWitness";
import type { HistoricalMarkerIdentity } from "./candidateLiveHandoff";

export function markerRegistryPosition(filename: string) {
  const db = new Database(filename, { readonly: true });
  try {
    return db.transaction(() => {
      const tables = ["registry_rows", "registry_cold", "registry_meta"];
      const read = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_schema WHERE name=?");
      for (const t of tables) for (const v of ["insert", "update", "delete"]) {
        const r = v === "delete" ? "OLD" : "NEW";
        const name = t + "_changes_" + v;
        const pair = t === "registry_meta" ? "'meta'," + r + ".key" : r + ".collection," + r + ".row_key";
        const wanted = `CREATE TRIGGER ${name} AFTER ${v.toUpperCase()} ON ${t} BEGIN INSERT INTO registry_changes(collection,row_key) VALUES (${pair}); END`;
        if (read.get(name)?.sql.replace(/\s+/g, " ").trim() !== wanted) return null;
      }
      if (!registryHandoffViewComplete(db) || !read.get("registry_archive_immutable_update")
        || !read.get("registry_archive_immutable_delete") || !read.get("registry_hot_rows")) return null;
      const seq = db.query<{ seq: number }, []>("SELECT MAX(seq) AS seq FROM registry_changes").get()?.seq;
      const version = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
      return Number.isSafeInteger(seq) && seq! > 0 ? { seq: seq!, version, recoveryIndexes: registryRecoveryIndexCount(db) } : null;
    })();
  } finally { db.close(); }
}

export function markerGenerationRecipientsMatch(filename: string, key: string, ids: readonly string[]) {
  const db = new Database(filename, { readonly: true });
  try {
    // A legacy delivery can still name the native generation after its
    // runtime recipient has diverged. Ambiguous routing keeps custody.
    const generation = key.slice(key.indexOf(":") + 1);
    return !db.query(`SELECT 1 FROM registry_records WHERE collection IN ('heldDeliveries','deliveryOperationOwners')
        AND (json_extract(value_json,'$.generationId')=? OR json_extract(value_json,'$.targetGenerationId')=?)
        AND (coalesce(json_extract(value_json,'$.conversationId'),'') NOT IN (SELECT value FROM json_each(?))
          OR coalesce(json_extract(value_json,'$.runtimeConversationId'),'') NOT IN (SELECT value FROM json_each(?))) LIMIT 1`)
      .get(generation, generation, JSON.stringify(ids), JSON.stringify(ids));
  } finally { db.close(); }
}

/** The schema's row log survives ABA writes and archive movement. Permit the
 * other incumbent hosts to acquire claims. Unknown mutations revoke credit. */
export function markerRegistryCurrent(filename: string, from: NonNullable<ReturnType<typeof markerRegistryPosition>>, others: string[]) {
  const db = new Database(filename, { readonly: true });
  try {
    return db.transaction(() => {
      const version = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
      // Each CREATE INDEX advances the SQLite schema cookie once. Only new
      // startup lookup indexes may account for that entire advance. Dropping
      // and restoring a writer trigger spends two additional schema changes.
      if (version !== from.version && (version < from.version
        || version - from.version !== registryRecoveryIndexCount(db) - from.recoveryIndexes)) return false;
      const bounds = db.query<{ first: number; last: number; n: number }, [number]>(
        "SELECT min(seq) AS first,max(seq) AS last,count(*) AS n FROM (SELECT seq FROM registry_changes WHERE seq>=? ORDER BY seq LIMIT 4097)").get(from.seq);
      if (!bounds || bounds.n > 4096 || bounds.first !== from.seq || bounds.n !== bounds.last - from.seq + 1) return false;
      // The ending-index cursor and fallback publication watermark only track scans.
      // Admissions themselves still change the underlying owner or delivery rows.
      return !db.query(`SELECT 1 FROM registry_changes WHERE seq>? AND NOT (
        collection='entries' AND row_key IN (SELECT value FROM json_each(?)) OR collection='meta' AND row_key IN ('revision',?,?)
      ) LIMIT 1`).get(from.seq, JSON.stringify(others), OWNER_ENDINGS_CURSOR, STARTUP_FALLBACK_WATERMARK);
    })();
  } finally { db.close(); }
}

/** Only a broker with a positive native result for every recorded input can
 * use this source. Older ledgers and providers with different protocols defer. */
export function nativeMarkerCut(directory: string, entry: AgentRegistryEntry, obs: AgentProjection,
  death: HistoricalMarkerIdentity, ids: string[], delivered: readonly string[], journalCut: { cursor: number; terminalSeqs: Record<string, number> }, witness: MarkerWitness, fence: string) {
  const host = entry.structuredHost;
  if (entry.key.engine !== "claude" || !host || host.activeTurnRef !== null || host.pendingAttention.length
    || host.pendingQuestions?.length || host.pendingPermissions?.length || host.pendingToolUses?.length
    || host.agentStateAttention?.unverified || host.agentStateAttention?.pending.length || host.attentionVerified === false
    || host.providerRetry || blockingHostActivityFlags(host.activeFlags).length || entry.structuredTerminationCaptureId) return null;
  if (!obs || !validAgentFacts(obs.facts) || !validHandoffObservation(obs) || obs.entryKey !== "claude:" + entry.key.sessionId
    || !obs.conversationId || !ids.includes(obs.conversationId) || obs.facts.subject !== subjectId(entry) || obs.pendingPublication
    || obs.pendingFilesRevision || obs.handoffCoverageUnknown || obs.handoffTurns === null || obs.handoffTurns?.length || obs.nativeConflicts === null || obs.nativeConflicts?.length
    || obs.retainedBackground === null || obs.retainedBackground?.length || obs.divergence) return null;
  const facts = obs.facts;
  if (!facts.process.determined || !sameRecordedProcessIdentity(facts.process.value.identity, death.process)
    || obs.facts.engine !== "claude" || facts.turn.evidence.source !== "native-transcript"
    || !facts.owner.determined || facts.owner.value === "other" || !facts.turn.determined || facts.turn.value.state !== "closed"
    || !facts.transcript.determined || facts.transcript.value.artifact !== transcriptArtifactId(entry.artifactPath)
    || !facts.obligations.determined || facts.obligations.evidence.ref !== "background-ledger:" + facts.transcript.value.signature
    || facts.obligations.value.some(v => v !== "pending-handoff") || !facts.attention.determined || facts.attention.value.length
    || !facts.activity.determined || facts.activity.value.providerRetry || facts.activity.value.tools || facts.activity.value.flags.length) return null;
  const session = entry.key.sessionId;
  const ledgerDir = path.join(directory, "structured-host-events");
  const ledger = path.join(ledgerDir, encodeURIComponent(session) + ".jsonl");
  const broker = path.join(directory, "claude-delivery-ledger", encodeURIComponent(session) + ".jsonl");
  const exitName = createHash("sha256").update(JSON.stringify([death.process.pid, death.process.startIdentity, death.process.bootEpoch])).digest("hex");
  const slot = path.join(directory, "host-exits", exitName);
  const progress = path.join(directory, "delivery-progress.sqlite");
  const state = path.join(directory, "state.sqlite");
  const cuts = interruptionObligationDirectory(path.join(directory, "agent-registry.json"));
  const journal = process.env.LLV_RUNTIME_JOURNAL || path.join(directory, "runtime-events.sqlite");
  if (!watchMarkerSources(witness, [entry.artifactPath, ledger, slot + ".exit.json", slot + ".stop.json", slot + ".writer.json"],
    [progress, state, journal, path.join(directory, "agent-registry.sqlite"), path.join(directory, "handoff-queue.sqlite")])) return null;
  const exit = JSON.parse(fs.readFileSync(slot + ".exit.json", "utf8"));
  if (!Number.isInteger(exit.code) || exit.code !== 0 || exit.signal !== null || fs.existsSync(slot + ".writer.json")
    || fs.existsSync(slot + ".stop.json") || fileSignature(fs.statSync(entry.artifactPath, { bigint: true })) !== facts.transcript.value.signature) return null;
  const cut = withInterruptionHandoffAdmission(cuts, read => read(ids));
  if (cut.records.some(interruptionObligationUnresolved)) return null;
  const stateDb = new Database(state, { readonly: true });
  try {
    if (stateDb.query(`SELECT 1 FROM state_rows WHERE collection='interruption_obligations:interruption-obligations'
      AND json_extract(value_json,'$.hostKey')=? AND coalesce(json_extract(value_json,'$.conversationId'),'') NOT IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get("claude:" + session, JSON.stringify(ids))) return null;
  } finally { stateDb.close(); }
  const progressCut = observeMarkerProgress(progress, fence, "claude:" + session, ids, delivered);
  if (!progressCut) return null;
  // Larger histories need a resumable proof reader. Never accept a prefix.
  const delivery = deliverySnapshot({ filename: journal, session, action: "read", maxBytes: 4 * 1024 * 1024 });
  if (!delivery && !watchMarkerSources(witness, [broker], [])) return null;
  if ((delivery ? [entry.artifactPath, ledger] : [entry.artifactPath, ledger, broker]).some(name => fs.statSync(name).size > 4 * 1024 * 1024)) return null;
  const data = delivery?.contents ?? fs.readFileSync(broker, "utf8");
  if (Buffer.byteLength(data) > 4 * 1024 * 1024) return null;
  if (!data.endsWith("\n")) return null;
  const records = parseDeliveryRecords(data);
  const deliveries = replayClaudeDeliveries(records, session);
  if (!deliveries.length || records.filter(r => r.kind === "queued").length !== deliveries.length
    || records.filter(r => r.kind === "native-result").length !== deliveries.length
    || deliveries.some(d => !d.delivered || d.nativeUnverified || !d.nativeResult || d.nativeResult.sessionId !== session
      || d.nativeResult.process.pid !== death.process.pid || d.nativeResult.process.startIdentity !== death.process.startIdentity)) return null;
  const results = new Set<string>();
  const retired = new Set<string>();
  for (const row of records) {
    if (row.kind === "queued") continue;
    if (row.kind === "native-result") {
      if (results.has(row.proof.turnId)) return null;
      results.add(row.proof.turnId);
    } else if (row.kind === "native-consumed") {
      const proof = nativeConsumed(row.evidence);
      if (!proof || !deliveries.some(d => d.entry.id === proof.entryId && isDeepStrictEqual(d.nativeConsumed, proof))) return null;
    } else if (row.kind === "delivered") {
      // After fsyncing the result the broker can retire its image references.
      // The marker is meaningful only behind that input's own native result.
      const input = deliveries.find(d => d.entry.id === row.entryId)?.native;
      if (!input || !results.has(row.entryId) || retired.has(row.entryId) || row.confirmation !== "operation-bound"
        || (row.engineMessageId !== null && row.engineMessageId !== input.inputUuid)) return null;
      retired.add(row.entryId);
    } else return null;
  }
  const admitted = new Set(delivered);
  if (admitted.size !== deliveries.length || deliveries.some(d => !admitted.has(d.entry.id))) return null;
  const nativeInputs = deliveries.map(d => d.native?.inputUuid);
  if (!facts.turn.value.nativeId || !nativeInputs.includes(facts.turn.value.nativeId) || facts.turn.value.outcome !== "completed") return null;
  const raw = fs.readFileSync(entry.artifactPath, "utf8");
  if (!raw.endsWith("\n")) return null;
  const transcript = raw.trimEnd().split("\n").map(line => JSON.parse(line));
  if (transcript.length !== deliveries.length * 2) return null;
  for (const [i, input] of nativeInputs.entries()) {
    const [user, reply] = transcript.slice(2 * i, 2 * i + 2);
    if (user.type !== "user" || user.uuid !== input || reply.type !== "assistant" || reply.parentUuid !== input
      || (user.sessionId && user.sessionId !== session) || (reply.sessionId && reply.sessionId !== session)
      || user.isSidechain || reply.isSidechain || user.isMeta || reply.isApiErrorMessage || reply.message?.model === "<synthetic>"
      || typeof user.message?.content !== "string" || !Array.isArray(reply.message?.content)
      || reply.message.content.some((part: { type?: string }) => part?.type !== "text")
      || turnStateFromRecords([user, reply], "claude", true).state !== "terminal") return null;
  }
  const ends = new Map<string, string>();
  const starts = new Set<string>();
  const endSeqs = new Map<string, number>();
  let ambiguous = false;
  const history = readHostTurnRecord(session, {
    directory: ledgerDir, frames: false, visitNewestFirst(event) {
      if (event.kind === "turn-ended") {
        if (ends.has(event.turnId) || !event.claudeResultUuid || event.status !== "completed") ambiguous = true;
        else { ends.set(event.turnId, event.claudeResultUuid); endSeqs.set(event.turnId, event.seq); }
      } else if (event.kind === "turn-started") {
        if (starts.has(event.turnId) || !ends.has(event.turnId)) ambiguous = true;
        starts.add(event.turnId);
      } else if (event.kind === "item" || event.kind === "delta") {
        if (!event.turnId || !ends.has(event.turnId) || starts.has(event.turnId)) ambiguous = true;
      } else if (event.kind !== "session-status" && event.kind !== "limits") ambiguous = true;
    }
  });
  if (ambiguous || history.state !== "read" || !history.complete || typeof history.lastSeq !== "number"
    || !Number.isSafeInteger(host.eventCursor) || history.lastSeq < Math.max(journalCut.cursor, host.eventCursor, obs.observedEventCursor ?? 0)
    || !history.latestStatus || !["idle", "unhosted", "dead"].includes(history.latestStatus.status)
    || Object.entries(journalCut.terminalSeqs).some(([turnId, seq]) => endSeqs.get(turnId) !== seq)
    || !starts.size || ends.size !== starts.size || deliveries.some(d => ends.get(d.nativeResult!.turnId) !== d.nativeResult!.resultUuid)
    || [...ends].some(([id, result]) => !deliveries.some(d => d.nativeResult!.turnId === id && d.nativeResult!.resultUuid === result))
    || !markerWitnessCurrent(witness)) return null;
  return { deliveryRevision: delivery?.revision ?? null, token: witness.token, eventCursor: history.lastSeq, interruptionRevision: cut.revision, progressCut };
}
