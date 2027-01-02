import { runtimeControlFacts } from "@/lib/agentState/control";
import { basename, dirname, join } from "node:path";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { IncompatibleSchemaError, schemaCompileFailure } from "@/lib/state/schemaCompatibility";
import { RuntimeDataCorruptionError } from "@/lib/runtime/dataCorruption";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "@/lib/accounts/migration/intentLiveness";
import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { performanceSpans } from "@/lib/performanceSpans";
import { runtimeIdleKillMatches, VIEWER_DEPLOYMENT_CURSOR_RESTART } from "@/lib/runtime/contracts";
import { parseSnapshotReadRequest, SNAPSHOT_ACTIVITY_FIELDS, SNAPSHOT_OWNER_FIELDS, type RuntimeSnapshotMetadata } from "@/lib/runtime/snapshotReads";
import { measureBlocking } from "@/lib/blockingWaits";
import { stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import { processIdentityProvenDead, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { SessionHostMetadata, SESSION_HOST_ACTIVE_FROM, SESSION_HOST_INACTIVE_FROM, SESSION_HOST_TERMINAL, SESSION_HOST_EXPIRY, SESSION_HOST_EXPIRY_BY_EDGE } from "./journalSessionMetadata";
import { IdleLiveTurnCompaction, installEntityWriteSchema, liveTurnStillOpen, markOwnSessionEvents } from "./journalEntityWrites";
import { nativeReceipt, otherAntigravityProducer, observeHandoffTurnEnd, observeHandoffWriter, recoverHandoffWriterWork, type HandoffWriterWork } from "./handoffWriterWork";
import { NativeQueueJournal } from "./nativeQueueJournal";
import type { NativeQueueCommand, NativeQueueCompactedProof, NativeQueueCompactedSettlement, NativeQueueRecord, NativeQueueTransition } from "@/lib/runtime/nativeQueueContracts";
import { parseRuntimeCommand } from "@/lib/runtime/commands";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { Worker } from "node:worker_threads";

import { structuredHostsEnabled } from "@/lib/runtime/flags";
import { Database } from "bun:sqlite";

import { codexAnswerMatchesDispatch, sameCodexRequest } from "@/lib/runtime/codexRequestReceipt";
import {
  RUNTIME_SCHEMA_VERSION, RUNTIME_SNAPSHOT_INACTIVE_SESSION_LIMIT, type SessionHead, DeploymentAdmissionClosedError,
  compactViewerDeploymentError, parseViewerDeploymentListCursor, viewerDeploymentListCursor, viewerDeploymentListLimit,
  type ViewerDeploymentList, type ViewerDeploymentListOptions,
  RUNTIME_DELIVERY_DISCARDED_REASON,
  MODEL_CHANGE_AWAITS_CONTEXT,
  MODEL_CHANGE_CONTEXT_UNAVAILABLE,
  assertRuntimeEvent,
  normalizeRuntimeEventInput,
  parseRuntimeScope,
  runtimeIdempotencyKeyAdmissible,
  runtimePresentationReceipt,
  INPUT_WINDOW_RECHECK_MS,
  pristineJournalAdmission,
  runtimeScopeKey,
  type RuntimeAttention,
  type RuntimeDeliveryAction,
  type RuntimeDeliveryActionClaim,
  type RuntimeEdge,
  type RuntimeEffect,
  type RuntimeEvent,
  type RuntimeEventInput,
  RuntimeIdempotencyConflictError,
  RuntimeSessionFenceError,
  newOperationId,
  runtimeCompactCapability,
  isStructuredHostKind,
  runtimeHostKindForEngine,
  runtimeSteerCapability,
  type NormalizedRuntimeEventInput,
  type RuntimeOperationCommand,
  type RuntimeOperationReceipt,
  type RuntimeOperationResult,
  type RuntimeReceiptStatus,
  type RuntimeReplay,
  type RuntimeRetryOptions,
  type RuntimeSession,
  type RuntimeSessionRead,
  type RuntimeSnapshot,
  type RuntimeTransitionOptions,
  type RuntimeTransitionDetails,
  type ViewerDeploymentOwner,
  type ViewerDeploymentReceipt,
  type ViewerDeploymentStatus,
} from "@/lib/runtime/contracts";
import {
  acknowledgeVoiceDelivery,
  appendReadyVoiceDelivery,
  appendVoiceResponse,
  completeVoiceTurn,
  normalizeAcknowledgedVoiceDeliveryIds,
  normalizeVoiceDeliveries,
  rememberAcknowledgedVoiceDelivery,
} from "@/lib/runtime/voiceDelivery";
import {
  appendRuntimeLiveTurnDelta,
  normalizeRuntimeLiveTurn,
  projectRuntimeLiveTurnItem,
} from "@/lib/runtime/liveTurn";
import { parseStructuredImageRefs, structuredContent } from "@/lib/runtime/structuredContent";
import { runtimeImageCapability } from "@/lib/runtime/runtimeImageStore";
import { normalizeCodexProtocolReceipt } from "@/lib/runtime/codexProtocolReceipt";

import type { RuntimeStartupOperationCursor } from "@/lib/runtime/contracts";
import { activeStartupOperation, startupPendingOperationPage } from "@/lib/runtime/startupOperationLedger";

function nativeQueueReceipt(entry: NativeQueueRecord): NonNullable<RuntimeOperationReceipt["nativeQueue"]> {
  return { entryId: entry.entryId, nativeSubmissionId: entry.nativeSubmissionId, revision: entry.revision,
    dispatchedRevision: entry.dispatchedRevision, profilePolicy: entry.profilePolicy };
}

const STARTUP_EFFECT_REVISION = "startup_effect_revision";
const startupEffectWriteTriggers = [
  ["active_operation_insert", `AFTER INSERT ON operations WHEN ${activeStartupOperation("NEW.")}`],
  ["active_operation_update", `AFTER UPDATE OF receipt_json, operation_id, conversation_id ON operations WHEN ${activeStartupOperation("OLD.")} OR ${activeStartupOperation("NEW.")}`],
  ["active_operation_delete", `AFTER DELETE ON operations WHEN ${activeStartupOperation("OLD.")}`],
  ["outbox_insert", "AFTER INSERT ON outbox WHEN NEW.state = 'pending'"],
  ["outbox_update", "AFTER UPDATE ON outbox WHEN OLD.state = 'pending' OR NEW.state = 'pending'"],
  ["outbox_delete", "AFTER DELETE ON outbox WHEN OLD.state = 'pending'"],
  ["operation_insert", `AFTER INSERT ON operations WHEN EXISTS (
    SELECT 1 FROM outbox WHERE id = 'effect:' || NEW.operation_id AND state = 'pending')`],
  ["operation_update", `AFTER UPDATE OF receipt_json, operation_id ON operations WHEN EXISTS (
    SELECT 1 FROM outbox WHERE id IN ('effect:' || OLD.operation_id, 'effect:' || NEW.operation_id) AND state = 'pending')`],
  ["operation_delete", `AFTER DELETE ON operations WHEN EXISTS (
    SELECT 1 FROM outbox WHERE id = 'effect:' || OLD.operation_id AND state = 'pending')`],
] as const;

export class RuntimeJournalFault extends RuntimeDataCorruptionError {}

export class RuntimeJournalAdmissionDeadlineError extends Error {
  readonly code = "STAGED_LAUNCH_DEADLINE";
  constructor() {
    super("staged launch publication deadline expired before the first prompt");
    this.name = "RuntimeJournalAdmissionDeadlineError";
  }
}

export { RUNTIME_SNAPSHOT_INACTIVE_SESSION_LIMIT };
export const RUNTIME_SNAPSHOT_TERMINAL_DEPLOYMENT_LIMIT = 50;
export const RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/** The parsed-entity cache has to hold one whole snapshot population in both
    session representations. A cap below that population makes every rebuild
    evict the rows it is about to read, in the same order, so each rebuild
    parses every stored row again. One entity above the admission size is
    never retained. */
export const RUNTIME_ENTITY_READ_CACHE_ENTRIES = 65_536;
export const RUNTIME_ENTITY_READ_CACHE_BYTES = 64 * 1024 * 1024;
export const RUNTIME_ENTITY_READ_ADMISSION_BYTES = 16 * 1024 * 1024;
// The eviction loop ends only when one admitted entity fits an empty cache.
if (RUNTIME_ENTITY_READ_ADMISSION_BYTES > RUNTIME_ENTITY_READ_CACHE_BYTES) throw new Error("runtime entity read admission limit exceeds the cache size");
/** A spawn or kill may wait through a short host succession. After one
    continuous hour with no runtime host and no current live registry
    conversation, the maintenance sweep terminalizes the orphaned work so
    every effect drain remains proportional to work that can still run. */
export const RUNTIME_PENDING_EFFECT_STALE_MS = 60 * 60 * 1_000;

/** How many terminal receipts may be held past the compaction anchor while
    their projection is unacknowledged (#1612).
 *
 * A terminal receipt whose acknowledgement was lost is the ONLY remaining proof
 * that its message was delivered, so compaction must not take it while the
 * durable delivery record still needs it. That obligation cannot be unbounded:
 * a Viewer that never acknowledges — one that crashed, one released before this
 * protocol existed — would otherwise pin the operations table for ever. The
 * cap is the bound, applied to the OLDEST retained receipts first, because the
 * newest are the ones a live repair can still consume. Sized far above any
 * realistic outstanding set: production carries single digits of unprojected
 * terminal receipts at a time, and each row is a receipt, not a transcript. */
export const RUNTIME_UNPROJECTED_RECEIPT_RETENTION_LIMIT = 512;

function deploymentTimestampMs(field: "createdAt" | "updatedAt"): string {
  const timestamp = `json_extract(state_json, '$.${field}')`;
  const dot = `instr(${timestamp}, '.')`;
  const fractionAndZone = `substr(${timestamp}, ${dot} + 1)`;
  const zone = `ltrim(${fractionAndZone}, '0123456789')`;
  const digits = `substr(${fractionAndZone}, 1, length(${fractionAndZone}) - length(${zone}))`;
  // SQLite 3.39 can lose a millisecond while parsing the fraction. Pass only
  // whole seconds and the original zone to SQLite's date parser.
  return `CASE WHEN ${dot} >= 20 AND ${fractionAndZone} GLOB '[0-9]*'
    THEN unixepoch(substr(${timestamp}, 1, ${dot} - 1) || ${zone}) * 1000 + CAST(substr(${digits} || '00', 1, 3) AS INTEGER)
    ELSE unixepoch(${timestamp}) * 1000 END`;
}

// SQLite maintains the same integer keys for every writer, including older
// hosts. The query uses the indexed expression for both order and cursors.
export const DEPLOYMENT_LIST_STARTED_AT = `COALESCE(${deploymentTimestampMs("createdAt")}, ${deploymentTimestampMs("updatedAt")}, -8640000000000000)`;
const deploymentListIndex = `CREATE INDEX deployment_list_started ON entities(${DEPLOYMENT_LIST_STARTED_AT} DESC, id DESC) WHERE kind = 'deployment'`;

type DeploymentListMigrationTools = {
  fs: typeof fs;
  join: (...parts: string[]) => string;
  dirname: (filename: string) => string;
  Database: typeof Database;
  platform: NodeJS.Platform;
  busyTimeoutMs: number;
};

/* Backs up the journal and replaces the deployment list index in one write
   transaction. Self-contained on purpose: the off-thread migration evaluates
   this function's own source in a worker, because packaged installs run the
   host as one bundled file with no sibling worker module beside it. It may
   reference only its parameters. */
function migrateDeploymentListIndex(db: Database, indexSql: string, tools: DeploymentListMigrationTools): void {
  const { fs, join, dirname, Database, platform, busyTimeoutMs } = tools;
  const current = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'deployment_list_started'");
  if (current.get()?.sql === indexSql) return;
  // Windows cannot open a directory for fsync, and NTFS journals the rename.
  const sync = (filename: string) => {
    if (platform === "win32" && fs.statSync(filename).isDirectory()) return;
    const descriptor = fs.openSync(filename, platform === "win32" ? "r+" : "r");
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  };
  const backup = (filename: string, hasOldIndex: boolean) => {
    const target = `${filename}.before-deployment-list-millis.sqlite`;
    // Only the writer holding this journal's lock can stage its backup.
    const staging = `${target}.partial`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { mode: 0o700 });
    const partial = join(staging, "journal.sqlite");
    try {
      // The migration holds the writer lock on the WAL database. A second
      // connection can copy that exact committed state, including its WAL.
      const source = new Database(filename, { readonly: true });
      try {
        source.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
        source.query("VACUUM INTO ?").run(partial);
      } finally { source.close(); }
      const copy = new Database(partial, { readwrite: true });
      try {
        copy.exec("PRAGMA journal_mode = DELETE");
        // VACUUM INTO can copy the old keys as-is. Recompute them in the
        // backup so its old schema is readable on the SQLite taking the copy.
        if (hasOldIndex) copy.exec("REINDEX deployment_list_started");
        const result = copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
        if (result.length !== 1 || result[0]?.integrity_check !== "ok") {
          throw new Error(`deployment list migration backup failed its integrity check: ${result[0]?.integrity_check ?? "no result"}`);
        }
      } finally { copy.close(); }
      fs.chmodSync(partial, 0o600);
      sync(partial);
      fs.renameSync(partial, target);
      sync(dirname(filename));
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  };
  db.transaction(() => {
    const index = current.get();
    if (index?.sql === indexSql) return;
    if (db.filename !== ":memory:" && (index || db.query("SELECT 1 FROM entities WHERE kind = 'deployment' LIMIT 1").get())) {
      backup(db.filename, Boolean(index));
    }
    // Older readers hint this name. In WAL mode the old index remains
    // visible to readers until both schema changes commit together.
    db.exec("DROP INDEX IF EXISTS deployment_list_started");
    db.exec(indexSql);
  }).immediate();
}

function installDeploymentListIndex(db: Database): void {
  const current = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'deployment_list_started'");
  if (current.get()?.sql === deploymentListIndex) return;
  assertStateStartupMutation(dirname(db.filename), "runtime journal deployment list index");
  measureBlocking("state-write-lock", "runtime-journal/deployment-list-index", () => {
    migrateDeploymentListIndex(db, deploymentListIndex, {
      fs, join, dirname, Database, platform: process.platform, busyTimeoutMs: RUNTIME_JOURNAL_BUSY_TIMEOUT_MS,
    });
  });
}

const deploymentListMigrationWorkerSource = `
  const fs = require("node:fs"), path = require("node:path");
  const { parentPort, workerData } = require("node:worker_threads");
  const { Database } = require("bun:sqlite");
  const migrate = (${migrateDeploymentListIndex.toString()});
  try {
    const db = new Database(workerData.filename, { create: false, strict: true });
    try {
      db.exec("PRAGMA busy_timeout = " + workerData.busyTimeoutMs);
      migrate(db, workerData.indexSql, { fs, join: path.join, dirname: path.dirname, Database,
        platform: process.platform, busyTimeoutMs: workerData.busyTimeoutMs });
    } finally { db.close(); }
    parentPort.postMessage({ ok: true });
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : String(error),
      code: typeof error?.code === "string" ? error.code : undefined });
  }`;

async function migrateDeploymentListIndexOffThread(filename: string): Promise<void> {
  assertStateStartupMutation(dirname(filename), "runtime journal deployment list index");
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(deploymentListMigrationWorkerSource, {
      eval: true,
      workerData: { filename, indexSql: deploymentListIndex, busyTimeoutMs: RUNTIME_JOURNAL_BUSY_TIMEOUT_MS },
    });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      if (error) reject(error); else resolve();
    };
    worker.once("message", (message: { error?: string; code?: string }) => finish(message.error === undefined ? undefined
      : Object.assign(new Error(`deployment list migration failed: ${message.error}`), message.code ? { code: message.code } : {})));
    worker.once("error", finish);
    worker.once("exit", (code) => { if (!settled) finish(new Error(`deployment list migration worker exited with code ${code}`)); });
  });
}

export type RuntimeRegistryConversationRetentionState = "current" | "dead" | "superseded";

type EventRow = {
  seq: number;
  event_id: string;
  scope: string;
  revision: number;
  kind: string;
  payload_json: string;
  created_at: number;
  occurred_at: string;
  recorded_at: string;
  producer_kind: string;
  producer_account_id: string | null;
  producer_key: string | null;
  producer_host_epoch: number | null;
  operation_id: string | null;
  causation_id: string | null;
  correlation_id: string | null;
  prev_hash: string;
  hash: string;
};
type HashableEventRow = Omit<EventRow, "prev_hash" | "hash">;

type EncryptedSecret = {
  __runtimeEncrypted: 1;
  iv: string;
  tag: string;
  ciphertext: string;
};

// V2 attests ordered writer observations and ACP receipt coverage from the
// start of this scope. A predecessor array cannot establish either fact.
type JournalSession = RuntimeSession & { handoffWriterWorkV2?: HandoffWriterWork };

type EngineProducerCursor = { prefix: string; sequence: number };

function engineProducerCursor(producerKind: string, producerKey: string): EngineProducerCursor | null {
  if (producerKind !== "codex-app-server" && producerKind !== "claude-broker") return null;
  const expected = producerKind === "codex-app-server" ? "engine-host:codex:" : "engine-host:claude:";
  if (!producerKey.startsWith(expected)) return null;
  const separator = producerKey.lastIndexOf(":");
  if (separator < expected.length) return null;
  const sequence = Number(producerKey.slice(separator + 1));
  if (!Number.isSafeInteger(sequence) || sequence < 0) return null;
  return { prefix: producerKey.slice(0, separator + 1), sequence };
}

/** A folded delta stands under its last sequence, so the cursor check alone
    would admit a group whose earlier deltas another writer already recorded:
    a predecessor's append can commit after its successor read the cursor. Only
    the text of the deltas after the recorded sequence is kept. */
function unrecordedFoldedText(
  input: NormalizedRuntimeEventInput,
  sequence: number,
  recorded: number,
): NormalizedRuntimeEventInput {
  const lengths = input.foldedTextLengths;
  const text = input.payload.text;
  if (input.kind !== "delta" || !lengths || typeof text !== "string") return input;
  const recordedParts = lengths.length - (sequence - recorded);
  if (recordedParts <= 0) return input;
  const offset = lengths.slice(0, recordedParts).reduce((total, length) => total + length, 0);
  return { ...input, payload: { ...input.payload, text: text.slice(offset) } };
}

function loadSecretKey(filename: string): Buffer {
  if (filename === ":memory:") return randomBytes(32);
  const keyFile = `${filename}.key`;
  try {
    const stat = fs.statSync(keyFile);
    if ((stat.mode & 0o077) !== 0) throw new RuntimeJournalFault("runtime journal key permissions are unsafe");
    const key = fs.readFileSync(keyFile);
    if (key.length !== 32) throw new RuntimeJournalFault("runtime journal key is invalid");
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const key = randomBytes(32);
    const fd = fs.openSync(keyFile, "wx", 0o600);
    try {
      fs.writeFileSync(fd, key);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return key;
  }
}

export function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function terminalRetryOperationId(operationId: string): string {
  return `retry_${createHash("sha256").update(operationId).digest("hex")}`;
}

function retryRequestHash(command: RuntimeOperationCommand): string {
  const value = { ...command } as Record<string, unknown>;
  delete value.idempotencyKey;
  delete value.operationId;
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function recordHash(previous: string, row: HashableEventRow | EventRow): string {
  const envelope = { ...row } as Record<string, unknown>;
  delete envelope.prev_hash;
  delete envelope.hash;
  return createHash("sha256").update(`${previous}\n${stableJson(envelope)}`).digest("hex");
}

function toEvent(row: EventRow): RuntimeEvent {
  return {
    schemaVersion: RUNTIME_SCHEMA_VERSION,
    seq: row.seq,
    eventId: row.event_id,
    scope: parseRuntimeScope(row.scope as `${RuntimeEvent["scope"]["type"]}:${string}`),
    revision: row.revision,
    kind: row.kind,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    producer: {
      kind: row.producer_kind,
      ...(row.producer_account_id !== null ? { accountId: row.producer_account_id } : {}),
      ...(row.producer_key !== null ? { eventKey: row.producer_key } : {}),
      ...(row.producer_host_epoch !== null ? { hostEpoch: row.producer_host_epoch } : {}),
    },
    causationId: row.causation_id,
    correlationId: row.correlation_id,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function receipts(value: unknown): RuntimeOperationReceipt[] {
  return Array.isArray(value) ? value.filter((item): item is RuntimeOperationReceipt => Boolean(item) && typeof item === "object") : [];
}

/**
 * Receipts are append-only audit records.  The session projection is a
 * presentation index, so a replacement hides every ancestor in its retry
 * chain.  Keep this derivation here so snapshots and live projection use the
 * same rule. Durable operation rows and events remain unchanged.
 */
function visibleReceipts(value: RuntimeOperationReceipt[]): RuntimeOperationReceipt[] {
  const byOperationId = new Map(value.map((receipt) => [receipt.operationId, receipt]));
  const superseded = new Set<string>();
  for (const receipt of value) {
    const seen = new Set<string>();
    let ancestor = receipt.retryOfOperationId ?? null;
    while (ancestor && !seen.has(ancestor)) {
      seen.add(ancestor);
      superseded.add(ancestor);
      ancestor = byOperationId.get(ancestor)?.retryOfOperationId ?? null;
    }
  }
  return value.filter((receipt) => !superseded.has(receipt.operationId));
}

function baseSession(id: string, payload: Record<string, unknown>, revision: number): RuntimeSession {
  const key = record(payload.sessionKey);
  const capabilities = record(payload.capabilities);
  const liveTurn = normalizeRuntimeLiveTurn(payload.liveTurn);
  const protocol = normalizeCodexProtocolReceipt(record(payload.diagnostics).protocol);
  /* A row journalled for a terminal-pane host names a kind that no longer
     exists. Nothing hosts that session and nothing can end its turn, so it
     reads as unhosted (or dead, if that was recorded) with no open turn. */
  const storedKind = typeof payload.hostKind === "string" ? payload.hostKind : null;
  const retiredKind = storedKind !== null && storedKind !== "unhosted" && !isStructuredHostKind(storedKind);
  return {
    conversationId: typeof payload.conversationId === "string" ? payload.conversationId : id,
    sessionKey: {
      engine: key.engine === "claude" || key.engine === "copilot" || key.engine === "antigravity" ? key.engine : "codex",
      sessionId: typeof key.sessionId === "string" ? key.sessionId : id,
    },
    hostKind: isStructuredHostKind(storedKind) ? storedKind as RuntimeSession["hostKind"] : "unhosted",
    host: retiredKind ? (payload.host === "dead" ? "dead" : "unhosted")
      : payload.host === "registering" || payload.host === "hosted" || payload.host === "recovering" || payload.host === "conflict" || payload.host === "dead" ? payload.host : "unhosted",
    turn: retiredKind ? "unknown"
      : payload.turn === "idle" || payload.turn === "running" || payload.turn === "interrupt_requested" ? payload.turn : "unknown",
    provenance: payload.provenance === "derived" || payload.provenance === "replayed" ? payload.provenance : "structured",
    revision,
    attentionIds: strings(payload.attentionIds),
    recentReceipts: receipts(payload.recentReceipts),
    nativeTurnClaims: [],
    accountId: typeof payload.accountId === "string" ? payload.accountId : null,
    ...(typeof payload.writerClaim === "string" || payload.writerClaim === null ? { writerClaim: payload.writerClaim } : {}),
    parentConversationId: typeof payload.parentConversationId === "string" ? payload.parentConversationId : null,
    flowId: typeof payload.flowId === "string" ? payload.flowId : null,
    workflowId: typeof payload.workflowId === "string" ? payload.workflowId : null,
    cwd: typeof payload.cwd === "string" ? payload.cwd : null,
    artifactPath: typeof payload.artifactPath === "string" ? payload.artifactPath : null,
    capabilities: {
      steer: capabilities.steer === true,
      /* Copilot: no steer; a message for the running turn interrupts and resends. */
      ...(capabilities.steerMode === "interrupt" ? { steerMode: "interrupt" as const } : {}),
      structuredAttention: capabilities.structuredAttention === true,
      nativeQueue: capabilities.nativeQueue === true,
      /* #1560. Fail-closed like every other observed capability: a projection
         that predates the field, or one whose publisher said nothing, reads as
         no injection rather than as an unverified yes. */
      inject: capabilities.inject === true,
      ...(capabilities.runtimeSettings && typeof capabilities.runtimeSettings === "object" ? { runtimeSettings: {
        perTurnModel: record(capabilities.runtimeSettings).perTurnModel === true,
        perTurnEffort: record(capabilities.runtimeSettings).perTurnEffort === true,
      } } : {}),
      imageInput: capabilities.imageInput && typeof capabilities.imageInput === "object"
        ? capabilities.imageInput as RuntimeSession["capabilities"]["imageInput"]
        : runtimeImageCapability(key.engine === "claude" || key.engine === "copilot" || key.engine === "antigravity" ? key.engine : "codex", false),
    },
    ...(payload.diagnostics && typeof payload.diagnostics === "object" ? { diagnostics: {
      executable: typeof record(payload.diagnostics).executable === "string" ? String(record(payload.diagnostics).executable).split(/[\\/]/).at(-1)!.slice(0, 80) : "unknown",
      queueCapability: record(payload.diagnostics).queueCapability === "supported" ? "supported" as const
        : record(payload.diagnostics).queueCapability === "unsupported" ? "unsupported" as const : "unknown" as const,
      injectCapability: record(payload.diagnostics).injectCapability === "supported" ? "supported" as const
        : record(payload.diagnostics).injectCapability === "unsupported" ? "unsupported" as const : "unknown" as const,
      version: typeof record(payload.diagnostics).version === "string" ? String(record(payload.diagnostics).version).slice(0, 80) : null,
      nativeQueue: record(payload.diagnostics).nativeQueue === true,
      authRecovery: record(payload.diagnostics).authRecovery === "started" ? "started" as const
        : record(payload.diagnostics).authRecovery === "completed-unverified" ? "completed-unverified" as const : "unknown" as const,
      ...(protocol ? { protocol } : {}),
    } } : {}),
    activeTurnId: !retiredKind && typeof payload.activeTurnId === "string" ? payload.activeTurnId : null,
    pendingReconfigure: payload.pendingReconfigure && typeof payload.pendingReconfigure === "object"
      ? payload.pendingReconfigure as RuntimeSession["pendingReconfigure"]
      : null,
    drift: payload.drift && typeof payload.drift === "object" ? payload.drift as RuntimeSession["drift"] : null,
    ...(liveTurn ? { liveTurn } : {}),
    ...(Array.isArray(payload.voiceDeliveries)
      ? { voiceDeliveries: normalizeVoiceDeliveries(payload.voiceDeliveries) }
      : {}),
    ...(Array.isArray(payload.acknowledgedVoiceDeliveryIds)
      ? {
        acknowledgedVoiceDeliveryIds: normalizeAcknowledgedVoiceDeliveryIds(
          payload.acknowledgedVoiceDeliveryIds,
        ),
      }
      : {}),
  };
}

const cooperativeOpen = Symbol("cooperative journal open");

export interface RuntimeJournalStartupProgress {
  subphase: "schema" | "checkpoint-reconciliation" | "receipt-backfill" | "integrity-check" | "hash-chain";
  done: number;
  total: number;
  committedBatches: number;
}

export interface RuntimeJournalOptions {
  startupBatchRows?: number;
  onStartupProgress?: (progress: RuntimeJournalStartupProgress) => void;
  maxEvents?: number;
  now?: () => number;
  structuredHosts?: boolean;
}

/** How long an open or a write waits for another connection's lock. */
export const RUNTIME_JOURNAL_BUSY_TIMEOUT_MS = 5000;

/* Lock and schema refusals name their cause; other errors pass through. */
function runtimeJournalOpenRefusal(error: unknown, filename: string): unknown {
  if (error instanceof IncompatibleSchemaError) return error;
  const failure = schemaCompileFailure(error);
  if (failure) return new IncompatibleSchemaError(basename(filename), failure, { cause: error });
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY")) return error;
  return Object.assign(
    new Error(`runtime journal is still locked by another process after waiting ${RUNTIME_JOURNAL_BUSY_TIMEOUT_MS} ms (${code})`, { cause: error }),
    { code },
  );
}

const journalDeploymentIndexes = declaredIndexes([
  `CREATE UNIQUE INDEX IF NOT EXISTS viewer_deployments_one_active
          ON viewer_deployments(active) WHERE active = 1`,
]);

const journalEventIndexes = declaredIndexes([
  `CREATE UNIQUE INDEX IF NOT EXISTS events_event_id ON events(event_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS events_scope_revision ON events(scope, revision)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS events_producer_key ON events(producer_kind, producer_key) WHERE producer_key IS NOT NULL`,
]);

const sessionArtifactIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS session_artifact_path ON entities(json_extract(state_json, '$.artifactPath'), id) WHERE kind = 'session'`,
]);

/* A snapshot rebuild lists every entity's stamp and asks whether a stale
   edge still names an inactive child. checkpoint_seq is stored after
   state_json, so the stamp list followed every row's overflow chain (110 MB
   per rebuild), and the child lookup fetched every edge row. The covering
   stamp index and the child index answer both from index pages. */
const snapshotIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS entities_kind_stamp ON entities(kind, id, checkpoint_seq)`,
  // kind leads so the planner prefers it to entities_kind_stamp for an edge lookup.
  `CREATE INDEX IF NOT EXISTS entities_edge_child ON entities(kind, json_extract(state_json, '$.childConversationId')) WHERE kind = 'edge'`,
]);

const operationRetryIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS startup_active_operations_by_event ON operations(event_seq) WHERE ${activeStartupOperation()}`,
  `CREATE INDEX IF NOT EXISTS operations_retry_parent
        ON operations(json_extract(receipt_json, '$.retryOfOperationId'), event_seq DESC)`,
  `CREATE INDEX IF NOT EXISTS outbox_conversation_sequence
        ON outbox(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.conversationId') END, event_seq)
        WHERE state IN ('pending', 'retained')`,
]);

/* Compaction runs after every append once the event window is full, which on
   a long-lived installation is every append. Without these its deletes and
   its receipt count walked the whole outbox and every operation row; an
   operation's event_seq is stored after its request and receipt JSON, so the
   walk also followed each row's overflow chain. That was 46 MB of page-cache
   reads per appended event. The search for stops admitted without an intent
   boundary parsed every operation's request as well. */
const compactionIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS outbox_state_sequence ON outbox(state, event_seq)`,
  `CREATE INDEX IF NOT EXISTS operations_event_sequence ON operations(event_seq)`,
  `CREATE INDEX IF NOT EXISTS operations_projection_pending
        ON operations(event_seq) WHERE projection_pending IS NOT NULL`,
  // The predicate is spelled as retainLegacyStopAdmissions spells it.
  `CREATE INDEX IF NOT EXISTS operations_stop_requests
        ON operations(event_seq) WHERE json_extract(request_json, '$.kind') IN ('kill', 'interrupt')`,
]);

/** Positive native-turn evidence for a session entity: a recorded sighting, an
    open turn, or an unsettled native admission claim. */
function sessionHasPositiveTurnEvidence(session: Partial<RuntimeSession> | null | undefined): boolean {
  return session?.nativeTurnSeen === true || session?.turn === "running" || session?.turn === "interrupt_requested"
    || (Array.isArray(session?.nativeTurnClaims) && session.nativeTurnClaims.length > 0);
}

export class RuntimeJournal {
  private readonly db: Database;
  private readonly nativeQueue: NativeQueueJournal;
  private readonly sessionHostMetadata: SessionHostMetadata;
  private readonly liveTurnCompaction: IdleLiveTurnCompaction;
  private readonly maxEvents: number;
  private readonly now: () => number;
  private readonly structuredHosts: boolean;
  private readonly secretKey: Buffer;
  private effectPublished = false;
  private effectWake: (() => void) | null = null;
  private readonly waiters = new Set<() => void>();
  private fault: string | null = null;
  // Only the full and summary representations are retained. Targeted voice
  // reads must not evict either hot representation or accumulate per-card JSON.
  private snapshotCaches = new Map<string, { changes: string; expiresAt: number | null; json: string }>();
  // This journal owns one LRU of parsed entities, capped by both payload bytes
  // and row count. Connection-local triggers evict even direct SQL writes and
  // retention deletes; rollback can only cause an extra read. A write from any
  // other connection (an older release during succession, raw SQL) takes a new
  // tick in entity_write_ticks, and the next snapshot evicts exactly the rows
  // whose tick moved, so an unrelated peer commit re-reads nothing (#3803).
  // Each entry also keeps the row's checkpoint_seq and is reused only while
  // the row still carries it.
  private entityReads = new Map<string, { value: unknown; bytes: number; stamp: number }>();
  private entityReadBytes = 0;
  /** The newest entity_write_ticks tick this cache has accounted for. */
  private entityWriteTick: number | null = null;
  private entityReadTriggers = false;
  private entityReadMaintenanceChanges = 0;
  private readingSnapshot = false;
  // False only while snapshotJson collects a frame that is serialized and then
  // dropped: cached values are handed out without a copy because nothing
  // mutates them before JSON.stringify. snapshot() callers get detached copies.
  private detachedSnapshot = true;
  snapshotProjectionReads = 0;
  /** Entities the cache dropped to make room. A count that grows on every
      rebuild means one snapshot population no longer fits the cache. */
  snapshotEntityEvictions = 0;
  /** How often a snapshot request was answered from the cache, and how often it rebuilt. */
  snapshotCacheHits = 0;
  snapshotRebuilds = 0;
  private receiptSweepCursor = 0;
  /** Whether SESSION_HOST_EXPIRY may drive from sessions into the edge index. */
  private edgeChildIndexed = false;

  private readonly startupOptions: RuntimeJournalOptions;
  private readonly initialization: Generator<void>;

  static async open(filename: string, options: RuntimeJournalOptions = {}): Promise<RuntimeJournal> {
    // The stable entry listener is already live while the release-fenced host
    // opens its journal. Run the full-journal backup and index rebuild away
    // from that serving event loop before opening the main connection.
    if (filename !== ":memory:") {
      try {
        const probe = new Database(filename, { create: true, strict: true });
        let needsMigration = false;
        try {
          probe.exec(`PRAGMA busy_timeout = ${RUNTIME_JOURNAL_BUSY_TIMEOUT_MS}`);
          const index = probe.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='index' AND name='deployment_list_started'").get();
          const hasEntities = Boolean(probe.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entities'").get());
          const hasDeployments = hasEntities && Boolean(probe.query("SELECT 1 FROM entities WHERE kind='deployment' LIMIT 1").get());
          needsMigration = index?.sql !== deploymentListIndex && (Boolean(index) || hasDeployments);
        } finally { probe.close(); }
        if (needsMigration) await migrateDeploymentListIndexOffThread(filename);
      } catch (error) { throw runtimeJournalOpenRefusal(error, filename); }
    }
    const journal = new RuntimeJournal(filename, { ...options, [cooperativeOpen]: true });
    try {
      while (!journal.initialization.next().done) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return journal;
    } catch (error) {
      journal.close();
      throw runtimeJournalOpenRefusal(error, filename);
    }
  }

  constructor(readonly filename: string, options: RuntimeJournalOptions & { [cooperativeOpen]?: boolean } = {}) {
    if (options.startupBatchRows !== undefined && (!Number.isSafeInteger(options.startupBatchRows) || options.startupBatchRows < 1)) {
      throw new Error("runtime journal startup batch size is invalid");
    }
    this.startupOptions = options;
    this.startupProgress("schema", 0, 1);
    this.db = new Database(filename, { create: true, strict: true });
    this.maxEvents = options.maxEvents ?? 20_000;
    this.now = options.now ?? (() => Date.now());
    this.structuredHosts = options.structuredHosts ?? structuredHostsEnabled();
    this.secretKey = loadSecretKey(filename);
    /* The busy wait is set before anything that reads the file. Switching to
       WAL reads the wal-index, and a peer that is the file's only connection
       (a read-only reader included) rebuilds that index under the recovery
       lock as it opens. Without a wait, a generation that opens in that
       window dies with SQLITE_BUSY_RECOVERY. Each pragma runs alone because
       Bun reports only the last failure of a batch, and a lock that outlasts
       the wait anywhere in the open ends it by name. */
    try {
      for (const pragma of [`busy_timeout = ${RUNTIME_JOURNAL_BUSY_TIMEOUT_MS}`, "journal_mode = WAL", "synchronous = FULL", "foreign_keys = ON", "auto_vacuum = INCREMENTAL"]) {
        this.db.exec(`PRAGMA ${pragma}`);
      }
      this.nativeQueue = new NativeQueueJournal(this.db);
      if (filename !== ":memory:") {
        for (const candidate of [filename, `${filename}-wal`, `${filename}-shm`]) {
          if (fs.existsSync(candidate)) fs.chmodSync(candidate, 0o600);
        }
      }
      /* One statement per exec, as above: a table creation refused for a
         peer's lock must not be replaced by a later statement's outcome. */
      journalDeploymentIndexes.assertRepairAuthority(this.db, dirname(filename));
      journalEventIndexes.assertRepairAuthority(this.db, dirname(filename));
      operationRetryIndexes.assertRepairAuthority(this.db, dirname(filename));
      compactionIndexes.assertRepairAuthority(this.db, dirname(filename));
      if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='deployment_list_recent'").get()) {
        const version = this.db.query<{ version: string }, []>("SELECT sqlite_version() AS version").get()!.version.split(".").map(Number);
        if (version[0] === 3 && version[1]! < 42) {
          assertStateStartupMutation(dirname(filename), "runtime journal date-index compatibility");
          this.db.exec("DROP INDEX IF EXISTS deployment_list_recent");
        }
      }
      for (const statement of [
        `CREATE TABLE IF NOT EXISTS journal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL, scope TEXT NOT NULL, revision INTEGER NOT NULL,
          kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL,
          occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, producer_kind TEXT NOT NULL,
          producer_account_id TEXT, producer_key TEXT, producer_host_epoch INTEGER,
          operation_id TEXT, causation_id TEXT, correlation_id TEXT,
          prev_hash TEXT NOT NULL, hash TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS scope_revisions (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS projections (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json TEXT NOT NULL, checkpoint_seq INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS entities (
          kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
          state_json TEXT NOT NULL, checkpoint_seq INTEGER NOT NULL, updated_at INTEGER,
          PRIMARY KEY(kind, id)
        )`,
        `CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, event_seq INTEGER NOT NULL, state TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS producer_receipts (producer_kind TEXT NOT NULL, producer_key TEXT NOT NULL, event_json TEXT NOT NULL, PRIMARY KEY(producer_kind, producer_key))`,
        `CREATE TABLE IF NOT EXISTS handoff_native_cursors (
          conversation_id TEXT NOT NULL, engine TEXT NOT NULL, session_id TEXT NOT NULL, cursor INTEGER NOT NULL,
          PRIMARY KEY(conversation_id, engine, session_id)
        )`,
        `CREATE TABLE IF NOT EXISTS operations (
          operation_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
          request_hash TEXT NOT NULL, request_json TEXT NOT NULL,
          receipt_json TEXT NOT NULL, event_seq INTEGER NOT NULL, orphaned_since INTEGER,
          UNIQUE(conversation_id, idempotency_key)
        )`,
        `CREATE TABLE IF NOT EXISTS delivery_operation_actions (
          operation_id TEXT PRIMARY KEY,
          winner TEXT NOT NULL CHECK(winner IN ('discard', 'retry')),
          claimed_at INTEGER NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS consumer_cursors (
          consumer TEXT PRIMARY KEY, completed_seq INTEGER NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS consumer_checkpoints (
          event_id TEXT NOT NULL, consumer TEXT NOT NULL, completed_at INTEGER NOT NULL,
          PRIMARY KEY(event_id, consumer)
        )`,
        `CREATE TABLE IF NOT EXISTS viewer_deployments (
          deployment_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
          request_hash TEXT NOT NULL, status_json TEXT NOT NULL,
          active INTEGER NOT NULL, updated_at INTEGER NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS viewer_deployment_refusals (
          idempotency_key TEXT PRIMARY KEY, requested_revision TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS viewer_deployment_requests (
          idempotency_key TEXT PRIMARY KEY, deployment_id TEXT NOT NULL,
          requested_revision TEXT NOT NULL, request_hash TEXT NOT NULL
        )`,
      ]) this.db.exec(statement);
      installDeploymentListIndex(this.db);
      this.db.exec(`INSERT OR IGNORE INTO viewer_deployment_requests(idempotency_key, deployment_id, requested_revision, request_hash)
        SELECT idempotency_key, deployment_id, json_extract(status_json, '$.requestedRevision'), request_hash FROM viewer_deployments`);
      journalDeploymentIndexes.install(this.db, dirname(filename));
      this.migrateOperationIdempotencyScope();
      this.migrateOperationOrphanedSince();
      this.migrateOperationProjectionPending();
      operationRetryIndexes.install(this.db, dirname(filename));
      compactionIndexes.install(this.db, dirname(filename));
      this.migrateLegacyEvents();
      this.migrateEntityUpdatedAt();
      installEntityWriteSchema(this.db, dirname(filename));
      markOwnSessionEvents(this.db);
      this.retainLegacyStopAdmissions();
      journalEventIndexes.install(this.db, dirname(filename));
      this.metaSetDefault("schema_version", String(RUNTIME_SCHEMA_VERSION));
      this.metaSetDefault("seq", "0");
      this.metaSetDefault("published_seq", this.metaOr("seq", "0"));
      this.metaSetDefault("hash", "0".repeat(64));
      this.metaSetDefault("anchor_seq", "0");
      this.metaSetDefault("anchor_hash", "0".repeat(64));
      this.metaSetDefault("host_epoch", "1");
      this.metaSetDefault("health", "ready");
      this.metaSetDefault("files_revision", "0");
      this.sessionHostMetadata = new SessionHostMetadata(this.db);
      this.liveTurnCompaction = new IdleLiveTurnCompaction(this.db);
      this.prepareEntityReads();
      this.initialization = this.initialize();
    } catch (error) {
      this.db.close();
      throw runtimeJournalOpenRefusal(error, filename);
    }
    if (!options[cooperativeOpen]) {
      try { while (!this.initialization.next().done) { /* synchronous compatibility */ } }
      catch (error) { this.close(); throw runtimeJournalOpenRefusal(error, filename); }
    }
  }

  private *initialize(): Generator<void> {
    this.startupProgress("schema", 1, 1);
    yield;
    yield* this.reconcileCheckpointOrphans();
    yield* this.backfillProducerReceipts();
    yield* this.verify();
    if (!this.fault) {
      sessionArtifactIndexes.install(this.db, dirname(this.db.filename));
      snapshotIndexes.install(this.db, dirname(this.db.filename));
      this.edgeChildIndexed = snapshotIndexes.ready(new Set(this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name)));
      if (this.structuredHosts) this.installStartupEffectRevision();
      this.sessionHostMetadata.start();
      this.liveTurnCompaction.start();
    }
  }

  private startupProgress(subphase: RuntimeJournalStartupProgress["subphase"], done: number, total: number, committedBatches = 0): void {
    this.startupOptions.onStartupProgress?.({ subphase, done, total, committedBatches });
  }

  private *reconcileCheckpointOrphans(): Generator<void> {
    // Older releases could checkpoint a completion after its event retired.
    // Walk the checkpoint primary key in bounded slices so a large clean
    // journal never pays for a synchronous whole-table anti-join during open.
    const batchSize = this.startupOptions.startupBatchRows ?? 512;
    const firstRows = this.db.query<{ event_id: string; consumer: string }, [string, string, number]>(
      `SELECT event_id, consumer FROM consumer_checkpoints
       WHERE (event_id, consumer) >= (?, ?) ORDER BY event_id, consumer LIMIT ?`,
    );
    const laterRows = this.db.query<{ event_id: string; consumer: string }, [string, string, number]>(
      `SELECT event_id, consumer FROM consumer_checkpoints
       WHERE (event_id, consumer) > (?, ?) ORDER BY event_id, consumer LIMIT ?`,
    );
    const eventExists = this.db.query<{ present: number }, [string]>(
      "SELECT 1 AS present FROM events WHERE event_id = ?",
    );
    const remove = this.db.query("DELETE FROM consumer_checkpoints WHERE event_id = ? AND consumer = ?");
    let cursor: [string, string] = ["", ""];
    let firstBatch = true;
    let done = 0;
    let batches = 0;
    this.startupProgress("checkpoint-reconciliation", 0, 0);
    for (;;) {
      this.db.exec("BEGIN IMMEDIATE");
      let batch: Array<{ event_id: string; consumer: string }>;
      try {
        batch = (firstBatch ? firstRows : laterRows).all(...cursor, batchSize);
        for (const checkpoint of batch) {
          if (!eventExists.get(checkpoint.event_id)) remove.run(checkpoint.event_id, checkpoint.consumer);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
        throw error;
      }
      if (!batch.length) break;
      const last = batch[batch.length - 1]!;
      cursor = [last.event_id, last.consumer];
      firstBatch = false;
      done += batch.length;
      batches++;
      this.startupProgress("checkpoint-reconciliation", done, 0, batches);
      yield;
    }
  }

  private *backfillProducerReceipts(): Generator<void> {
    const versionKey = "producer_receipts_backfill_version";
    const cursorKey = "producer_receipts_backfill_cursor";
    if (this.metaOr(versionKey, "") === "1") {
      this.startupProgress("receipt-backfill", 0, 0);
      return;
    }
    const batchSize = this.startupOptions.startupBatchRows ?? 512;
    type Key = { producer_kind: string; producer_key: string };
    const keys = this.db.query<Key, [string, string, number]>(
      "SELECT producer_kind, producer_key FROM events INDEXED BY events_producer_key WHERE producer_key IS NOT NULL AND (producer_kind, producer_key) > (?, ?) ORDER BY producer_kind, producer_key LIMIT ?",
    );
    const total = this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE producer_key IS NOT NULL").get()!.n;
    this.startupProgress("receipt-backfill", 0, total * 2);
    // An older journal can have no receipts at all. Find the numeric newest
    // engine key before inserting, so lexical order never resurrects stale keys.
    const newest = new Map<string, number>();
    let cursor: [string, string] = ["", ""];
    let done = 0;
    let batches = 0;
    for (;;) {
      const rows = keys.all(...cursor, batchSize);
      if (!rows.length) break;
      for (const row of rows) {
        const engine = engineProducerCursor(row.producer_kind, row.producer_key);
        if (engine) {
          const group = `${row.producer_kind}\0${engine.prefix}`;
          if (!newest.has(group)) {
            const receipt = this.db.query<{ producer_key: string }, [string, string, string, string]>(
              "SELECT producer_key FROM producer_receipts WHERE producer_kind = ? AND producer_key >= ? AND producer_key < ? ORDER BY CAST(substr(producer_key, length(?) + 1) AS INTEGER) DESC LIMIT 1",
            ).get(row.producer_kind, engine.prefix, `${engine.prefix}\uffff`, engine.prefix);
            newest.set(group, receipt ? engineProducerCursor(row.producer_kind, receipt.producer_key)?.sequence ?? -1 : -1);
          }
          newest.set(group, Math.max(newest.get(group)!, engine.sequence));
        }
      }
      const last = rows.at(-1)!;
      cursor = [last.producer_kind, last.producer_key];
      done += rows.length;
      if (++batches % 32 === 0) this.startupProgress("receipt-backfill", done, total * 2);
      yield;
    }
    cursor = JSON.parse(this.metaOr(cursorKey, '["",""]')) as [string, string];
    let committedBatches = 0;
    const exists = this.db.query<{ n: number }, [string, string]>("SELECT 1 AS n FROM producer_receipts WHERE producer_kind = ? AND producer_key = ?");
    const event = this.db.query<EventRow, [string, string]>("SELECT * FROM events WHERE producer_kind = ? AND producer_key = ?");
    const insert = this.db.query("INSERT INTO producer_receipts(producer_kind, producer_key, event_json) VALUES (?, ?, ?) ON CONFLICT(producer_kind, producer_key) DO NOTHING");
    for (;;) {
      const rows = keys.all(...cursor, batchSize);
      if (!rows.length) break;
      const missing = rows.filter((row) => {
        if (exists.get(row.producer_kind, row.producer_key)) return false;
        const engine = engineProducerCursor(row.producer_kind, row.producer_key);
        return !engine || engine.sequence === newest.get(`${row.producer_kind}\0${engine.prefix}`);
      });
      const last = rows.at(-1)!;
      cursor = [last.producer_kind, last.producer_key];
      if (missing.length) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          for (const row of missing) insert.run(row.producer_kind, row.producer_key, stableJson(toEvent(event.get(row.producer_kind, row.producer_key)!)));
          this.metaSet(cursorKey, JSON.stringify(cursor));
          this.db.exec("COMMIT");
          committedBatches++;
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
      done += rows.length;
      // Expose the first three durable boundaries for interrupted-upgrade
      // diagnostics, then keep evidence proportional to 32 scan batches.
      if (++batches % 32 === 0 || (missing.length && committedBatches <= 3)) this.startupProgress("receipt-backfill", done, total * 2, committedBatches);
      yield;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.metaSet(versionKey, "1");
      this.db.query("DELETE FROM journal_meta WHERE key = ?").run(cursorKey);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    this.startupProgress("receipt-backfill", total * 2, total * 2, committedBatches + 1);
    yield;
  }

  append(rawInput: RuntimeEventInput): RuntimeEvent {
    assertRuntimeEvent(rawInput);
    const input = normalizeRuntimeEventInput(rawInput);
    this.assertHealthy();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previousPublished = Number(this.meta("published_seq"));
      /* Read inside the write transaction, so no other writer can land
         between this comparison and the event it admits. */
      if (input.expectedSessionRevision !== undefined && (input.scope.type !== "session"
        || (input.expectedSessionRevision === null
          ? this.entity<RuntimeSession>("session", input.scope.id) !== null
          : this.entity<RuntimeSession>("session", input.scope.id)?.revision !== input.expectedSessionRevision))) {
        throw new RuntimeSessionFenceError("the session row changed after this event's writer read it");
      }
      const event = this.appendInTransaction(input);
      this.db.exec("COMMIT");
      this.compactIfNeeded();
      if (event.seq > previousPublished) this.notifyWaiters();
      return event;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  executeOperation(command: RuntimeOperationCommand, options: { admissionDeadline?: number } = {}): RuntimeOperationResult {
    return this.executeOperationWithLineage(command, undefined, options.admissionDeadline === undefined ? undefined : () => {
      if (this.now() >= options.admissionDeadline!) throw new RuntimeJournalAdmissionDeadlineError();
    });
  }

  private executeOperationWithLineage(
    command: RuntimeOperationCommand,
    retryOfOperationId?: string,
    beforeAdmission?: () => void,
  ): RuntimeOperationResult {
    this.assertHealthy();
    command = this.normalizeOperation(command);
    this.assertOperation(command);
    const operationId = command.operationId?.trim() || newOperationId();
    const requestValue = { ...command } as Record<string, unknown>;
    delete requestValue.operationId;
    /* #1117: authorship is server-derived metadata (caller attribution can
       lawfully differ between a call and its replay), so it must never turn a
       legitimate idempotent replay into a request-hash conflict. */
    delete requestValue.origin;
    // The first admission owns this Viewer snapshot, including on replay.
    if (command.kind === "kill") {
      delete requestValue.pendingSendIds;
      delete requestValue.targets;
    }
    if (command.kind === "answer") requestValue.resolution = { sha256: createHash("sha256").update(stableJson(command.resolution)).digest("hex") };
    const requestJson = stableJson(requestValue);
    const requestHash = createHash("sha256").update(requestJson).digest("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.query<{ operation_id: string; request_hash: string; request_json: string; receipt_json: string }, [string, string]>("SELECT operation_id, request_hash, request_json, receipt_json FROM operations WHERE conversation_id = ? AND idempotency_key = ?").get(command.conversationId, command.idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          const admitted = JSON.parse(existing.request_json) as RuntimeOperationCommand;
          const sameExplicitKill = command.kind === "kill" && command.targets && admitted.kind === "kill" && admitted.targets
            && admitted.sessionKey.engine === command.sessionKey.engine
            && createHash("sha256").update(stableJson({ ...requestValue, sessionKey: admitted.sessionKey })).digest("hex") === existing.request_hash;
          if (!sameExplicitKill) throw new RuntimeIdempotencyConflictError("idempotency key already belongs to another request");
        }
        const result = { operationId: existing.operation_id, receipt: this.presentReceipt(JSON.parse(existing.receipt_json) as RuntimeOperationReceipt), replayed: true };
        this.db.exec("COMMIT");
        return result;
      }
      const operationOwner = this.db.query<{ idempotency_key: string }, [string]>("SELECT idempotency_key FROM operations WHERE operation_id = ?").get(operationId);
      if (operationOwner) throw new RuntimeIdempotencyConflictError("operationId already belongs to another request");
      /* #1664: a native entry outlives its add operation once that operation is
         settled and compacted. The entry still owns the id, so a late replay of
         the original request must not admit it again: that would reset the
         entry and hand the executor a second native write of the same input. */
      if (this.nativeQueue.retains(operationId)) {
        throw new RuntimeIdempotencyConflictError("operationId belongs to a retained native queue entry whose operation was compacted");
      }
      beforeAdmission?.();
      const retryParent = retryOfOperationId
        ? this.db.query<{ receipt_json: string }, [string]>(
            "SELECT receipt_json FROM operations WHERE operation_id = ?",
          ).get(retryOfOperationId)
        : null;
      const parentReceipt = retryParent
        ? JSON.parse(retryParent.receipt_json) as RuntimeOperationReceipt
        : null;
      const retirement = command.kind === "kill" ? null : this.retirementInProgress(command.conversationId);
      const receipt = this.operationReceipt(command, operationId, retirement, retryOfOperationId, parentReceipt);
      if (command.kind === "send" || command.kind === "steer") receipt.deliveryUnverified = false;
      const nativeCommand = retirement ? null : this.nativeCommandAtAdmission(command, operationId);
      if (nativeCommand && receipt.status !== "rejected") {
        const entry = this.nativeQueue.admit(nativeCommand, operationId);
        if (entry) receipt.nativeQueue = nativeQueueReceipt(entry);
      }
      const controlSession = command.kind === "answer" || command.kind === "interrupt"
        ? this.entity<RuntimeSession>("session", command.conversationId) : null;
      const controlBinding = controlSession?.writerClaim
        ? { ...controlSession.sessionKey, writerClaim: controlSession.writerClaim } : null;
      const effectPayload = command.kind === "answer"
        ? { ...command, operationId, controlBinding, resolution: this.encryptSecret(command.resolution) }
        : {
            ...command,
            operationId,
            ...(command.kind === "interrupt" ? { controlBinding, turnId: receipt.turnId } : {}),
            ...(command.kind === "inject" || command.kind === "send" || command.kind === "steer" ? {
              binding: this.injectionBindingAtAdmission(command.conversationId),
              ...(command.kind === "inject" && typeof receipt.turnId === "string" ? { turnId: receipt.turnId } : {}),
            } : {}),
            ...(this.structuredHosts
              && (command.kind === "send" || command.kind === "steer")
              && typeof receipt.turnId === "string"
              && command.turnId === undefined
              ? { turnId: receipt.turnId }
              : {}),
          };
      const effect = receipt.status === "pending" || receipt.status === "queued"
        ? { id: `effect:${operationId}`, kind: nativeCommand ? "runtime.native-queue" : `runtime.${command.kind}`, payload: nativeCommand ? { ...nativeCommand } : effectPayload }
        : undefined;
      const event = this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "operation", id: operationId },
        kind: "receipt",
        operationId,
        producer: { kind: "viewer-command", eventKey: `operation:${command.conversationId}:${command.idempotencyKey}`, hostEpoch: Number(this.meta("host_epoch")) },
        payload: receipt as unknown as Record<string, unknown>,
        ...(effect ? { effect } : {}),
      }));
      if (retirement && effect) {
        // The kill already owns the host. Keep the reply and its key durable,
        // but publish its effect only once the signal ladder has released it.
        this.db.query("UPDATE outbox SET state = ? WHERE id = ?").run(`retiring:${retirement}`, effect.id);
      }
      const committedReceipt: RuntimeOperationReceipt = { ...receipt, revision: event.revision };
      this.upsertEntity("operation", operationId, event.revision, committedReceipt, event.seq);
      // Operator intent invalidates a captured idle revision before a host
      // call begins, including a stop that later fails without native work.
      if (command.kind === "kill" && receipt.status !== "rejected" && receipt.origin === "operator"
        && receipt.originAuthenticated && this.entity<RuntimeSession>("session", command.conversationId)) {
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "session", id: command.conversationId }, kind: "session-status", operationId,
          producer: { kind: "runtime-host", hostEpoch: Number(this.meta("host_epoch")), eventKey: `operation:${operationId}:operator-stop-intent` },
          payload: { conversationId: command.conversationId },
        }));
      }
      if ((command.kind === "interrupt" || command.kind === "kill") && receipt.status !== "rejected")
        this.retainStopBoundary(command, committedReceipt, event.seq, true);
      this.appendOperationConsequences(command, committedReceipt, operationId);
      const durableRequest = command.kind === "kill" && command.targets
        ? stableJson({ ...requestValue, targets: command.targets }) : requestJson;
      this.db.query("INSERT INTO operations(operation_id, conversation_id, idempotency_key, request_hash, request_json, receipt_json, event_seq) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(operationId, command.conversationId, command.idempotencyKey, requestHash, durableRequest, stableJson(committedReceipt), event.seq);
      this.db.exec("COMMIT");
      this.compactIfNeeded();
      this.notifyWaiters();
      return { operationId, receipt: committedReceipt, replayed: false };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private nativeCommandAtAdmission(command: RuntimeOperationCommand, operationId: string): NativeQueueCommand | null {
    if (command.kind === "native-queue") return { ...command, operationId };
    if (command.kind !== "send" || command.policy !== "queue" || command.onlyIfIdle) return null;
    const session = this.entity<RuntimeSession>("session", command.conversationId);
    if (session?.host !== "hosted" || !session.capabilities.nativeQueue || session.hostKind !== "codex-app-server") return null;
    return { kind: "native-queue", action: "add", conversationId: command.conversationId, operationId,
      idempotencyKey: command.idempotencyKey, binding: { threadId: session.sessionKey.sessionId, accountId: session.accountId },
      text: command.text, images: command.images ?? [], contentDigest: command.contentDigest,
      ...(command.runtime ? { runtime: command.runtime } : {}), ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
      ...(command.selectedContext ? { selectedContext: command.selectedContext } : {}), ...(command.origin ? { origin: command.origin } : {}) };
  }

  nativeQueueRead(conversationId: string): NativeQueueRecord[] {
    this.assertHealthy();
    return this.nativeQueue.read(conversationId);
  }

  nativeQueueTransition(operationId: string, transition: NativeQueueTransition): RuntimeOperationResult {
    const original = this.operationResult(operationId);
    const status = transition.phase === "prepared" || transition.phase === "withdrawn" ? "delivering"
      : transition.phase === "deferred" ? "queued"
      : transition.phase === "seat-withdrawal" ? "failed"
      : (transition.phase === "acknowledged" || transition.phase === "observed-queued") ? original?.receipt.kind === "send" ? "queued" : "applied"
      : transition.phase === "proven" ? "delivered"
      : transition.phase === "refused" || transition.phase === "removed" ? "failed" : "uncertain";
    return this.transitionOperation(operationId, status,
      transition.phase === "removed" ? { reason: RUNTIME_DELIVERY_DISCARDED_REASON }
        : "reason" in transition ? { reason: transition.reason } : {},
      transition.phase === "prepared" || transition.phase === "seat-withdrawal" ? { fromStatuses: ["pending", "queued"] } : {}, transition);
  }

  /** Evidence-only settlement of an entry whose add operation compaction
      already removed (#1664). It writes the entry and one native-queue-changed
      event, and never an operation, receipt, effect or delivery action. An
      entry whose operation still exists is refused here: that operation's
      transition is the path that keeps its receipt truthful. */
  nativeQueueSettleCompacted(request: NativeQueueCompactedProof): NativeQueueCompactedSettlement {
    this.assertHealthy();
    if (!this.structuredHosts) throw new Error("structured hosts are disabled");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const operation = this.db.query<{ one: number }, [string]>("SELECT 1 AS one FROM operations WHERE operation_id = ?").get(request.entryId);
      if (operation) throw new Error("native queue operation is retained; settle it through its operation");
      const { entry, replayed } = this.nativeQueue.proveCompacted(request);
      if (!replayed) {
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "session", id: entry.conversationId },
          kind: "native-queue-changed",
          producer: { kind: "runtime-effect", eventKey: `native-queue:${entry.entryId}:compacted-proof`, hostEpoch: Number(this.meta("host_epoch")) },
          payload: { conversationId: entry.conversationId, threadId: entry.binding.threadId, entryId: entry.entryId, settledBy: "canonical-proof" },
        }));
      }
      this.db.exec("COMMIT");
      if (!replayed) {
        this.compactIfNeeded();
        this.notifyWaiters();
      }
      return { operation: "compacted", entry, replayed };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  operationResult(operationId: string): RuntimeOperationResult | null {
    this.assertHealthy();
    const row = this.db.query<{ operation_id: string; receipt_json: string }, [string]>("SELECT operation_id, receipt_json FROM operations WHERE operation_id = ?").get(operationId);
    return row ? { operationId: row.operation_id, receipt: this.presentReceipt(JSON.parse(row.receipt_json) as RuntimeOperationReceipt), replayed: false } : null;
  }

  /** The journal owns operation identity, so this is the single durable
      arbitration point shared by HTTP actions and low-level journal retries.
      A repeated winner is an idempotent replay; the opposite action reads the
      recorded winner and must stop before touching the registry or outbox. */
  claimDeliveryAction(operationId: string, action: RuntimeDeliveryAction): RuntimeDeliveryActionClaim {
    this.assertHealthy();
    if (!this.structuredHosts) throw new Error("structured hosts are disabled");
    this.db.exec("BEGIN IMMEDIATE");
    return this.claimDeliveryActionInTransaction(operationId, action);
  }

  async claimDeliveryActionAsync(operationId: string, action: RuntimeDeliveryAction, signal?: AbortSignal): Promise<RuntimeDeliveryActionClaim> {
    this.assertHealthy();
    if (!this.structuredHosts) throw new Error("structured hosts are disabled");
    return this.deliveryTransaction("runtime.delivery-action", () => this.claimDeliveryActionInTransaction(operationId, action), signal);
  }

  /** Only admission retries. Once BEGIN succeeds, the callback commits or
      rolls back synchronously, before another request can use this connection. */
  private async deliveryTransaction<T>(label: string, write: () => T, signal?: AbortSignal): Promise<T> {
    return waitForStateLock(label, () => {
      this.db.exec("PRAGMA busy_timeout = 0");
      try {
        stateLockAttempt(label, () => this.db.exec("BEGIN IMMEDIATE"), "runtime delivery journal");
        return write();
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${RUNTIME_JOURNAL_BUSY_TIMEOUT_MS}`);
      }
    }, { waitMs: RUNTIME_JOURNAL_BUSY_TIMEOUT_MS, subject: "runtime delivery journal", signal });
  }

  private claimDeliveryActionInTransaction(operationId: string, action: RuntimeDeliveryAction): RuntimeDeliveryActionClaim {
    try {
      const row = this.db.query<{ request_json: string; receipt_json: string }, [string]>(
        "SELECT request_json, receipt_json FROM operations WHERE operation_id = ?",
      ).get(operationId);
      if (!row) throw new Error("runtime operation is unknown");
      const command = JSON.parse(row.request_json) as RuntimeOperationCommand;
      const receipt = JSON.parse(row.receipt_json) as RuntimeOperationReceipt;
      if (this.nativeQueue.command(command, operationId)) throw new Error("native queue operation requires explicit native controls; retry is unavailable");
      if (command.kind !== "send" && command.kind !== "steer") {
        throw new Error(`runtime operation does not support ${action}`);
      }
      const recorded = this.recordedDeliveryActionInTransaction(operationId, receipt);
      // A host refusal can leave an unverified failure in the Viewer. Either
      // operator action still needs this same durable retry/discard fence.
      const actionStatuses: readonly RuntimeReceiptStatus[] = ["pending", "queued", "failed", "uncertain", "rejected"];
      if (!recorded && !actionStatuses.includes(receipt.status)) {
        throw new Error(`runtime delivery cannot ${action} after its outcome is resolved`);
      }
      const claimed = recorded ?? this.acquireDeliveryActionInTransaction(operationId, action, receipt);
      /* The action and its terminal receipt are one durable decision. A claim
         alone left a queued effect executable and an uncertain receipt unable
         to recover the discard after the Viewer died before projection. Repair
         older claim-only winners through this same transaction on replay. */
      if (claimed.winner === "discard"
        && !(receipt.status === "failed" && receipt.reason === RUNTIME_DELIVERY_DISCARDED_REASON)) {
        const next: RuntimeOperationReceipt = { ...receipt, status: "failed", reason: RUNTIME_DELIVERY_DISCARDED_REASON,
          at: new Date(this.now()).toISOString(), revision: receipt.revision + 1,
          ...(receipt.presentationRevision !== undefined ? { presentationRevision: receipt.presentationRevision + 1 } : {}) };
        const event = this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "operation", id: operationId }, kind: "receipt", operationId,
          producer: { kind: "runtime-effect", eventKey: `operation:${operationId}:receipt:${receipt.revision + 1}:failed`, hostEpoch: Number(this.meta("host_epoch")) },
          payload: next as unknown as Record<string, unknown>,
        }));
        const committed = { ...next, revision: event.revision };
        this.upsertEntity("operation", operationId, event.revision, committed, event.seq);
        this.appendCompletionConsequences(command, committed, operationId);
        this.db.query("UPDATE operations SET receipt_json = ?, event_seq = ?, projection_pending = COALESCE(projection_pending, ?) WHERE operation_id = ?")
          .run(stableJson(committed), event.seq, this.now(), operationId);
        this.db.query("UPDATE outbox SET state = 'completed', payload_json = '{}' WHERE id = ?").run(`effect:${operationId}`);
      }
      this.db.exec("COMMIT");
      if (claimed.winner === "discard") this.notifyWaiters();
      return claimed;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private recordedDeliveryActionInTransaction(
    operationId: string,
    receipt: RuntimeOperationReceipt,
  ): RuntimeDeliveryActionClaim | null {
    const row = this.db.query<{ winner: RuntimeDeliveryAction }, [string]>(
      "SELECT winner FROM delivery_operation_actions WHERE operation_id = ?",
    ).get(operationId);
    if (row) return { operationId, winner: row.winner, replayed: true };
    /* Existing databases can already contain the absorbing discarded receipt
       from the earlier fix. Materialize its winner lazily so the new fence is
       durable before any low-level retry is answered. */
    if (receipt.status === "failed" && receipt.reason === RUNTIME_DELIVERY_DISCARDED_REASON) {
      this.db.query(
        "INSERT INTO delivery_operation_actions(operation_id, winner, claimed_at) VALUES (?, 'discard', ?)",
      ).run(operationId, this.now());
      return { operationId, winner: "discard", replayed: true };
    }
    return null;
  }

  private acquireDeliveryActionInTransaction(
    operationId: string,
    action: RuntimeDeliveryAction,
    receipt: RuntimeOperationReceipt,
  ): RuntimeDeliveryActionClaim {
    const recorded = this.recordedDeliveryActionInTransaction(operationId, receipt);
    if (recorded) return recorded;
    this.db.query(
      "INSERT INTO delivery_operation_actions(operation_id, winner, claimed_at) VALUES (?, ?, ?)",
    ).run(operationId, action, this.now());
    return { operationId, winner: action, replayed: false };
  }

  private deliveryActionConflict(
    winner: RuntimeDeliveryAction,
    attempted: RuntimeDeliveryAction,
  ): Error {
    const legacyDetail = winner === "discard" && attempted === "retry"
      ? "; discarded runtime operations cannot retry"
      : "";
    return new Error(`runtime delivery ${winner} already won; ${attempted} refused${legacyDetail}`);
  }

  currentRetryResult(operationId: string): RuntimeOperationResult | null {
    this.assertHealthy();
    let currentOperationId = operationId;
    const original = this.db.query<{ operation_id: string; receipt_json: string }, [string]>(
      "SELECT operation_id, receipt_json FROM operations WHERE operation_id = ?",
    ).get(currentOperationId);
    if (!original) return null;
    let receipt = JSON.parse(original.receipt_json) as RuntimeOperationReceipt;
    const seen = new Set<string>();
    while (!seen.has(currentOperationId)) {
      seen.add(currentOperationId);
      const child = this.db.query<{ operation_id: string; receipt_json: string }, [string]>(
        `SELECT operation_id, receipt_json FROM operations
          WHERE json_extract(receipt_json, '$.retryOfOperationId') = ?
          ORDER BY event_seq DESC LIMIT 1`,
      ).get(currentOperationId);
      if (!child) break;
      currentOperationId = child.operation_id;
      receipt = JSON.parse(child.receipt_json) as RuntimeOperationReceipt;
    }
    return { operationId: currentOperationId, receipt, replayed: currentOperationId !== operationId };
  }

  completeOperation(
    operationId: string,
    status: Exclude<RuntimeReceiptStatus, "pending" | "delivering">,
    details: Partial<Pick<RuntimeOperationReceipt, "turnId" | "queuePosition" | "reason">> = {},
  ): RuntimeOperationResult {
    return this.transitionOperation(operationId, status, details);
  }

  transitionOperation(
    operationId: string,
    status: Exclude<RuntimeReceiptStatus, "pending">,
    details: RuntimeTransitionDetails = {},
    options: RuntimeTransitionOptions = {},
    nativeTransition?: NativeQueueTransition,
  ): RuntimeOperationResult {
    this.assertHealthy();
    this.db.exec("BEGIN IMMEDIATE");
    return this.transitionOperationInTransaction(operationId, status, details, options, nativeTransition);
  }

  async transitionOperationAsync(
    operationId: string,
    status: Exclude<RuntimeReceiptStatus, "pending">,
    details: RuntimeTransitionDetails = {},
    options: RuntimeTransitionOptions = {},
    signal?: AbortSignal,
  ): Promise<RuntimeOperationResult> {
    this.assertHealthy();
    return this.deliveryTransaction("runtime.delivery-transition",
      () => this.transitionOperationInTransaction(operationId, status, details, options), signal);
  }

  private transitionOperationInTransaction(
    operationId: string,
    status: Exclude<RuntimeReceiptStatus, "pending">,
    details: RuntimeTransitionDetails = {},
    options: RuntimeTransitionOptions = {},
    nativeTransition?: NativeQueueTransition,
  ): RuntimeOperationResult {
    try {
      // Admission owns the initial false value. Callers can add uncertainty.
      if (details.deliveryUnverified !== undefined && details.deliveryUnverified !== true) {
        throw new Error("runtime delivery evidence cannot be cleared");
      }
      const row = this.db.query<{ request_json: string; receipt_json: string }, [string]>("SELECT request_json, receipt_json FROM operations WHERE operation_id = ?").get(operationId);
      if (!row) throw new Error("runtime operation is unknown");
      const previous = JSON.parse(row.receipt_json) as RuntimeOperationReceipt;
      if (options.requirePristineAdmission && !pristineJournalAdmission(previous)) {
        throw new Error("runtime operation is no longer a pristine admission");
      }
      const command = JSON.parse(row.request_json) as RuntimeOperationCommand;
      if (options.preserveOnWriterReplacement
        && (command.kind === "inject" || command.kind === "send" || command.kind === "steer")) {
        const effect = this.db.query<{ payload_json: string }, [string]>(
          "SELECT payload_json FROM outbox WHERE id = ?",
        ).get(`effect:${operationId}`);
        const binding = effect ? record(JSON.parse(effect.payload_json).binding) : {};
        const session = this.entity<RuntimeSession>("session", command.conversationId);
        const pendingReconfigureId = session?.pendingReconfigure?.operationId;
        const pendingReconfigureReceipt = typeof pendingReconfigureId === "string"
          ? this.db.query<{ receipt_json: string }, [string]>("SELECT receipt_json FROM operations WHERE operation_id = ?")
            .get(pendingReconfigureId)
          : null;
        const pendingReconfigureStatus = pendingReconfigureReceipt
          ? (JSON.parse(pendingReconfigureReceipt.receipt_json) as RuntimeOperationReceipt).status : null;
        if (["pending", "queued", "applying"].includes(pendingReconfigureStatus ?? "")
          || session?.writerStatus?.host === "registering" || session?.writerStatus?.host === "recovering") {
          throw new Error("recipient writer custody is pending replacement");
        }
        /* Older send/steer rows predate persisted bindings; they retain the
           bounded legacy settlement path. A present binding still fences a
           replacement atomically with this transition. */
        if (typeof binding.writerClaim === "string" && session?.writerClaim
          && binding.writerClaim !== session.writerClaim) {
          throw new Error("recipient writer custody changed before the dead-recipient fence");
        }
      }
      const confirming = options.confirmedDelivery === true;
      if (confirming) {
        if (status !== "delivered" || (command.kind !== "send" && command.kind !== "steer" && command.kind !== "inject")) {
          throw new Error("confirmed delivery requires a delivered message");
        }
        if (this.recordedDeliveryActionInTransaction(operationId, previous)?.winner === "discard") {
          throw new Error("runtime delivery discard already won; acknowledgement refused");
        }
        if (previous.status === "failed" && previous.reason?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX)) {
          throw new Error("runtime delivery cancellation already won; acknowledgement refused");
        }
      }
      // Dead executors can be recovered; deadlines and health failures cannot
      // release a barrier underneath a live signal ladder.
      const automaticKill = command.kind === "kill" && !!command.onlyIfIdle;
      const owner = previous.retirementClaim;
      const claimant = options.retirementClaim;
      if (automaticKill && previous.status === "delivering" && owner) {
        const owns = claimant?.executorId === owner.executorId
          && sameRecordedProcessIdentity(claimant.process, owner.process);
        if (!owns && !(status === "queued" && processIdentityProvenDead(owner.process))) {
          throw new Error("automatic retirement is owned by another executor");
        }
      }
      const nativeCommand = this.nativeQueue.command(command, operationId);
      let nativeEntry: NativeQueueRecord | null = null;
      if (nativeTransition) {
        if (!nativeCommand) throw new Error("operation is not a native queue mutation");
        nativeEntry = this.nativeQueue.transition(nativeCommand, operationId, nativeTransition);
      } else if (nativeCommand) {
        throw new Error("native queue operations require their native transition and recovery path");
      }
      // Annotate a queued send once, under the same CAS as its claim.
      // Never allow another patch or an old retry to rewrite its evidence.
      const windowWait = this.structuredHosts && command.kind === "send" && status === "queued"
        && previous.status === "queued" && previous.reason !== "input-window-full"
        && details.reason === "input-window-full" && Object.keys(details).length === 1
        && options.fromStatuses?.includes("queued");
      const discarding = (command.kind === "send" || command.kind === "steer")
        && status === "failed"
        && details.reason === RUNTIME_DELIVERY_DISCARDED_REASON;
      if (discarding) {
        const recorded = this.recordedDeliveryActionInTransaction(operationId, previous);
        if (recorded?.winner === "retry") throw this.deliveryActionConflict("retry", "discard");
        if (options.fromStatuses && !options.fromStatuses.includes(previous.status)) {
          throw new Error("runtime operation moved before its transition");
        }
        const discardable = previous.status === "pending"
          || previous.status === "queued"
          || previous.status === "failed"
          || previous.status === "uncertain";
        if (!discardable) throw new Error("runtime delivery cannot discard after its outcome is resolved");
        this.acquireDeliveryActionInTransaction(operationId, "discard", previous);
        if (previous.status === "failed" && previous.reason === RUNTIME_DELIVERY_DISCARDED_REASON) {
          this.db.exec("COMMIT");
          return { operationId, receipt: previous, replayed: true };
        }
      } else {
        if (options.fromStatuses && !options.fromStatuses.includes(previous.status)) {
          throw new Error("runtime operation moved before its transition");
        }
        if (previous.status === status && !nativeTransition && !windowWait) {
          this.db.exec("COMMIT");
          return { operationId, receipt: previous, replayed: true };
        }
      }
      // Acquire automatic retirement inside the same transaction as admission.
      // A queued kill carries no reservation; delivering excludes new work.
      if (status === "delivering" && command.kind === "kill" && command.onlyIfIdle) {
        const session = this.entity<RuntimeSession>("session", command.conversationId);
        if (!runtimeIdleKillMatches(session, command.sessionKey, command.onlyIfIdle)
          || this.retirementBlocked(command.conversationId)
          || (previous.status !== "delivering" && this.retirementInProgress(command.conversationId))) {
          status = "failed";
          details = { ...details, reason: "idle-retirement-deferred" };
        }
      }
      if (status === "delivering" && command.kind === "send" && command.onlyIfIdle && command.origin?.role !== "owner-relay") {
        const session = this.entity<RuntimeSession>("session", command.conversationId);
        if (!session || !runtimeIdleKillMatches(session, session.sessionKey, command.onlyIfIdle)
          || this.retirementBlocked(command.conversationId, operationId)
          || this.idleContinuationStopped(command.conversationId, command.onlyIfIdle.revision, operationId)
          || this.retirementInProgress(command.conversationId)) {
          status = "failed";
          // Only an unclaimed effect proves that host execution never began.
          const unclaimed = previous.status === "pending" || previous.status === "queued";
          details = { ...details, reason: unclaimed ? "idle-continuation-pre-execution-refused" : "idle-continuation-cancelled" };
        }
      }
      // A queue listing can miss an inject admitted while it was checking
      // host health. Claim the switch in the same transaction as admission
      // and leave the old writer in place until that delivery has settled.
      if (status === "applying" && command.kind === "reconfigure" && !command.accountId
        && this.entity<RuntimeSession>("session", command.conversationId)?.sessionKey.engine === "codex"
        && this.currentTurnInjectionPending(command.conversationId)) {
        throw new Error(MODEL_CHANGE_AWAITS_CONTEXT);
      }
      const queueing = status === "queued"
        && (windowWait || previous.status === "delivering" || previous.status === "applying"
          || (this.structuredHosts && previous.status === "pending"));
      const beginning = (previous.status === "pending" || previous.status === "queued")
        && (status === "delivering" || (command.kind === "reconfigure" && status === "applying"));
      const completing = discarding || (confirming && (previous.status === "uncertain" || previous.status === "failed")) || ((previous.status === "pending" || previous.status === "queued"
        || previous.status === "delivering" || previous.status === "applying")
        && status !== "delivering" && status !== "applying" && status !== "queued");
      const nativeProgress = !!nativeCommand && nativeTransition
        && (nativeTransition.phase === "proven" || nativeTransition.phase === "removed" || nativeTransition.phase === "observed-queued" || (previous.status === "delivering" && nativeTransition.phase === "withdrawn"));
      if (!queueing && !beginning && !completing && !nativeProgress) throw new Error("runtime operation transition is invalid");
      if ((status === "applying" || status === "applied") && command.kind !== "reconfigure" && command.kind !== "native-queue") {
        throw new Error("runtime operation transition is invalid");
      }
      const stopCompleted = completing && (command.kind === "kill" && status === "delivered" || command.kind === "interrupt" && status === "interrupted");
      const killBoundary = stopCompleted
        ? this.db.query<{ event_seq: number }, [string]>("SELECT event_seq FROM outbox WHERE id = ?")
          .get(`effect:${operationId}`)
        : null;
      if (stopCompleted && !killBoundary) {
        throw new Error("runtime kill effect is missing");
      }
      // Policies that select a running turn at dispatch retain its identity on
      // the receipt. A proven pre-write refusal can then retry when idle.
      if (beginning && (command.kind === "send" || command.kind === "steer")
        && command.policy !== "steer-or-queue" && command.policy !== "context-or-queue" && details.turnId !== undefined) {
        const effect = this.db.query<{ payload_json: string }, [string]>("SELECT payload_json FROM outbox WHERE id = ?")
          .get(`effect:${operationId}`);
        if (!effect) throw new Error("runtime operation effect is missing");
        const payload = JSON.parse(effect.payload_json) as Record<string, unknown>;
        if (payload.turnId !== undefined && payload.turnId !== details.turnId) {
          throw new Error("runtime operation turn fence conflicts with its durable effect");
        }
        if (payload.turnId === undefined) {
          this.db.query("UPDATE outbox SET payload_json = ? WHERE id = ?")
            .run(stableJson({ ...payload, turnId: details.turnId }), `effect:${operationId}`);
        }
      }
      const deliveredVersion = nativeTransition?.phase === "proven" && nativeEntry
        ? nativeEntry.versions.find(version => version.revision === nativeEntry.dispatchedRevision) : null;
      const next: RuntimeOperationReceipt = {
        ...previous,
        ...details,
        ...(previous.deliveryUnverified === true || previous.reason === "delivery-auto-retry" || details.deliveryUnverified === true
          ? { deliveryUnverified: true as const } : {}),
        ...(command.kind === "kill" ? { origin: previous.origin ?? (command.onlyIfIdle || command.origin?.kind === "agent" ? "system" as const : "operator" as const) } : {}),
        ...(command.kind === "interrupt" ? { origin: previous.origin ?? "operator" as const } : {}),
        ...(automaticKill ? { retirementClaim: status === "delivering" ? claimant ?? owner ?? null : null } : {}),
        ...(nativeEntry ? { nativeQueue: nativeQueueReceipt(nativeEntry) } : {}),
        ...(deliveredVersion ? { text: deliveredVersion.text.slice(0, 240), imageCount: deliveredVersion.images.length,
          turnId: nativeEntry!.proof!.turnId } : {}),
        status,
        reason: details.reason !== undefined ? details.reason : status === "queued" ? previous.reason : null,
        at: new Date(this.now()).toISOString(),
        revision: previous.revision + 1,
        ...(previous.presentationRevision !== undefined
          ? { presentationRevision: previous.presentationRevision + 1 }
          : {}),
      };
      const event = this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "operation", id: operationId },
        kind: "receipt",
        operationId,
        producer: { kind: "runtime-effect", eventKey: `operation:${operationId}:receipt:${previous.revision + 1}:${status}`, hostEpoch: Number(this.meta("host_epoch")) },
        payload: next as unknown as Record<string, unknown>,
      }));
      /* The panel refetches its queue only on a session-scoped event, and the
         operation-scoped receipt above never reaches it. A proof that settles
         an entry through its operation tells the session once, keyed by the
         entry and its revision, so a replayed proof appends nothing. */
      if (nativeEntry && nativeTransition?.phase === "proven") {
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "session", id: nativeEntry.conversationId },
          kind: "native-queue-changed",
          producer: { kind: "runtime-effect", eventKey: `native-queue:${nativeEntry.entryId}:proven:${nativeEntry.revision}`, hostEpoch: Number(this.meta("host_epoch")) },
          payload: { conversationId: nativeEntry.conversationId, threadId: nativeEntry.binding.threadId, entryId: nativeEntry.entryId, settledBy: "canonical-proof" },
        }));
      }
      const committed = { ...next, revision: event.revision };
      this.upsertEntity("operation", operationId, event.revision, committed, event.seq);
      if (completing) this.appendCompletionConsequences(command, committed, operationId);
      /* The retention obligation is taken in the same transaction that commits
         the outcome (#1612), because the failure it exists for is the answer to
         THIS call never reaching its caller: a marker written afterwards, from
         the caller, is lost by exactly the event it is meant to survive.
         COALESCE, so a later transition can never silently release an
         obligation an earlier one took. */
      this.db.query("UPDATE operations SET receipt_json = ?, event_seq = ?, projection_pending = COALESCE(?, projection_pending) WHERE operation_id = ?")
        .run(stableJson(committed), event.seq, completing && (options.awaitProjection === true || discarding) ? this.now() : null, operationId);
      if (completing || nativeTransition?.phase === "acknowledged" || nativeTransition?.phase === "observed-queued" || nativeTransition?.phase === "proven") this.db.query("UPDATE outbox SET state = 'completed', payload_json = '{}' WHERE id = ?").run(`effect:${operationId}`);
      if (automaticKill && previous.status === "delivering" && status !== "delivering") {
        this.db.query("UPDATE outbox SET state = 'pending' WHERE state = ?").run(`retiring:${operationId}`);
      }
      if (killBoundary) {
        this.retainStopBoundary(command, committed, killBoundary.event_seq);
      }
      this.db.exec("COMMIT");
      this.compactIfNeeded();
      this.notifyWaiters();
      return { operationId, receipt: committed, replayed: false };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private retainStopBoundary(command: RuntimeOperationCommand, receipt: RuntimeOperationReceipt, admissionEventSeq: number, admission = false): void {
    if (command.kind !== "kill" && command.kind !== "interrupt") return;
    const boundary = admission && command.kind === "kill" ? "stop-boundary" : `${command.kind}-boundary`;
    const origin = receipt.origin === "operator" && !receipt.originAuthenticated ? "unknown" : receipt.origin;
    this.db.query(`
          INSERT INTO outbox(id, kind, payload_json, event_seq, state)
          VALUES (?, ?, ?, ?, 'retained')
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            payload_json = excluded.payload_json,
            event_seq = excluded.event_seq,
            state = excluded.state
          WHERE excluded.event_seq > outbox.event_seq
        `).run(
          `${boundary}:${command.conversationId}:${origin}`,
          `runtime.${boundary}`,
          stableJson({
            operationId: receipt.operationId,
            conversationId: command.conversationId,
            admissionEventSeq,
            origin,
            originAuthenticated: receipt.originAuthenticated === true,
            admittedAt: receipt.admittedAt ?? receipt.at,
            sessionRevision: this.entity<RuntimeSession>("session", command.conversationId)?.revision ?? null,
          }),
          admissionEventSeq,
        );
  }

  /** Older releases kept stop receipts without an intent boundary. Retain each
      unknown operation so excluding an owned key cannot erase another stop. */
  private retainLegacyStopAdmissions(): void {
    this.db.exec(`
      INSERT INTO outbox(id, kind, payload_json, event_seq, state)
      SELECT 'stop-boundary:' || conversation_id || ':' ||
          CASE WHEN json_extract(receipt_json, '$.originAuthenticated') = 1 THEN json_extract(receipt_json, '$.origin')
            WHEN json_extract(receipt_json, '$.origin') = 'system' OR json_type(request_json, '$.onlyIfIdle') = 'object' THEN 'system' ELSE 'unknown:' || operation_id END,
        'runtime.stop-boundary',
        json_object('operationId', operation_id, 'conversationId', conversation_id,
          'admissionEventSeq', event_seq,
          'origin', CASE WHEN json_extract(receipt_json, '$.originAuthenticated') = 1 THEN json_extract(receipt_json, '$.origin')
            WHEN json_extract(receipt_json, '$.origin') = 'system' OR json_type(request_json, '$.onlyIfIdle') = 'object' THEN 'system' ELSE 'unknown' END,
          'originAuthenticated', COALESCE(json_extract(receipt_json, '$.originAuthenticated'), 0),
          'admittedAt', COALESCE(json_extract(receipt_json, '$.admittedAt'), json_extract(receipt_json, '$.at'))),
        event_seq, 'retained'
      FROM operations
      WHERE json_extract(request_json, '$.kind') IN ('kill', 'interrupt')
        AND json_extract(receipt_json, '$.status') != 'rejected'
        AND COALESCE(json_extract(receipt_json, '$.originAuthenticated'), 0) != 1
      ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, event_seq = excluded.event_seq
      WHERE json_extract(excluded.payload_json, '$.admittedAt') > json_extract(outbox.payload_json, '$.admittedAt')
        OR (json_extract(excluded.payload_json, '$.admittedAt') = json_extract(outbox.payload_json, '$.admittedAt')
          AND excluded.event_seq > outbox.event_seq)
    `);
  }

  retryOperation(
    operationId: string,
    nextIdempotencyKey?: string,
    options: RuntimeRetryOptions = {},
  ): RuntimeOperationResult {
    this.assertHealthy();
    if (!this.structuredHosts) throw new Error("structured hosts are disabled");
    if (nextIdempotencyKey !== undefined) {
      const row = this.db.query<{ request_json: string; receipt_json: string }, [string]>(
        "SELECT request_json, receipt_json FROM operations WHERE operation_id = ?",
      ).get(operationId);
      if (!row) throw new Error("runtime operation is unknown");
      const previous = JSON.parse(row.receipt_json) as RuntimeOperationReceipt;
      if (previous.status === "failed" && previous.reason === RUNTIME_DELIVERY_DISCARDED_REASON) {
        const recorded = this.claimDeliveryAction(operationId, "retry");
        throw this.deliveryActionConflict(recorded.winner, "retry");
      }
      const command = JSON.parse(row.request_json) as RuntimeOperationCommand;
      if (previous.status !== "failed" && previous.status !== "rejected") {
        throw new Error("only terminal failed runtime operations can start a new attempt");
      }
      if (this.nativeQueue.command(command, operationId)) throw new Error("native queue operation requires explicit native controls; retry is unavailable");
      if (command.kind !== "send" && command.kind !== "steer") {
        throw new Error("runtime operation does not support retry");
      }
      if (!nextIdempotencyKey || nextIdempotencyKey === command.idempotencyKey) {
        throw new Error("a fresh idempotency key is required for a new attempt");
      }
      const replacementOperationId = terminalRetryOperationId(operationId);
      const replacement = this.db.query<{ request_json: string; receipt_json: string }, [string]>(
        "SELECT request_json, receipt_json FROM operations WHERE operation_id = ?",
      ).get(replacementOperationId);
      if (replacement) {
        const replacementCommand = JSON.parse(replacement.request_json) as RuntimeOperationCommand;
        if (retryRequestHash(replacementCommand) !== retryRequestHash(command)) {
          throw new RuntimeIdempotencyConflictError("terminal retry operation already belongs to another request");
        }
        const recorded = this.claimDeliveryAction(operationId, "retry");
        if (recorded.winner !== "retry") throw this.deliveryActionConflict(recorded.winner, "retry");
        return {
          operationId: replacementOperationId,
          receipt: JSON.parse(replacement.receipt_json) as RuntimeOperationReceipt,
          replayed: true,
        };
      }
      return this.executeOperationWithLineage({
        ...command,
        operationId: replacementOperationId,
        idempotencyKey: nextIdempotencyKey,
      }, operationId, () => {
        const current = this.db.query<{ request_json: string; receipt_json: string }, [string]>(
          "SELECT request_json, receipt_json FROM operations WHERE operation_id = ?",
        ).get(operationId);
        if (!current) throw new Error("runtime operation is unknown");
        const currentReceipt = JSON.parse(current.receipt_json) as RuntimeOperationReceipt;
        const currentCommand = JSON.parse(current.request_json) as RuntimeOperationCommand;
        if (currentReceipt.status !== "failed" && currentReceipt.status !== "rejected") {
          throw new Error("only terminal failed runtime operations can start a new attempt");
        }
        if (currentCommand.kind !== "send" && currentCommand.kind !== "steer") {
          throw new Error("runtime operation does not support retry");
        }
        if (options.requireHostedConversationId !== undefined) {
          if (currentCommand.conversationId !== options.requireHostedConversationId) {
            throw new Error("structured recovery ownership changed before retry admission");
          }
          const session = this.entity<RuntimeSession>("session", options.requireHostedConversationId);
          if (!session
            || session.host !== "hosted"
            || !isStructuredHostKind(session.hostKind)) {
            throw new Error("structured recovery ownership changed before retry admission");
          }
        }
        const claimed = this.acquireDeliveryActionInTransaction(operationId, "retry", currentReceipt);
        if (claimed.winner !== "retry") throw this.deliveryActionConflict(claimed.winner, "retry");
      });
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.query<{ request_json: string; receipt_json: string }, [string]>(
        "SELECT request_json, receipt_json FROM operations WHERE operation_id = ?",
      ).get(operationId);
      if (!row) throw new Error("runtime operation is unknown");
      const previous = JSON.parse(row.receipt_json) as RuntimeOperationReceipt;
      const command = JSON.parse(row.request_json) as RuntimeOperationCommand;
      if (this.nativeQueue.command(command, operationId)) throw new Error("native queue operation does not support retry");
      if (command.kind !== "send" && command.kind !== "steer") throw new Error("runtime operation does not support retry");
      const recorded = this.recordedDeliveryActionInTransaction(operationId, previous);
      if (recorded?.winner === "discard") throw this.deliveryActionConflict("discard", "retry");
      /* An explicit unknown-fate retry keeps the SAME operation and effect id
         (#1226). Replaying the HTTP action after its response was lost finds
         the already re-armed row and returns it without another transition. */
      if (previous.status !== "pending"
        && previous.status !== "queued"
        && previous.status !== "failed"
        && previous.status !== "uncertain") {
        throw new Error("only failed or uncertain runtime operations can retry in place");
      }
      // Re-arming an existing row admits work just like a fresh send. Hold the
      // same transaction as the retirement claim and leave retry ownership
      // untouched when teardown has already acquired it.
      if (this.retirementInProgress(command.conversationId)) {
        throw new Error("idle-retirement-in-progress");
      }
      const claimed = recorded ?? this.acquireDeliveryActionInTransaction(operationId, "retry", previous);
      if (claimed.winner !== "retry") throw this.deliveryActionConflict(claimed.winner, "retry");
      if (previous.status === "pending" || previous.status === "queued") {
        this.db.exec("COMMIT");
        return { operationId, receipt: previous, replayed: true };
      }
      const next: RuntimeOperationReceipt = {
        ...previous,
        status: "queued",
        turnId: previous.turnId ?? null,
        queuePosition: this.queuedSendCount(command.conversationId) + 1,
        reason: null,
        at: new Date(this.now()).toISOString(),
        revision: previous.revision + 1,
        ...(previous.presentationRevision !== undefined
          ? { presentationRevision: previous.presentationRevision + 1 }
          : {}),
      };
      const event = this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "operation", id: operationId },
        kind: "receipt",
        operationId,
        producer: { kind: "viewer-command", eventKey: `operation:${operationId}:receipt:${next.revision}:queued`, hostEpoch: Number(this.meta("host_epoch")) },
        payload: next as unknown as Record<string, unknown>,
      }));
      const committed = { ...next, revision: event.revision };
      this.upsertEntity("operation", operationId, event.revision, committed, event.seq);
      this.db.query("UPDATE operations SET receipt_json = ?, event_seq = ? WHERE operation_id = ?")
        .run(stableJson(committed), event.seq, operationId);
      this.db.query(`
        INSERT INTO outbox(id, kind, payload_json, event_seq, state)
        VALUES (?, ?, ?, ?, 'pending')
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          payload_json = excluded.payload_json,
          event_seq = excluded.event_seq,
          state = 'pending'
      `).run(
        `effect:${operationId}`,
        `runtime.${command.kind}`,
        stableJson({
          ...command,
          operationId,
          ...(typeof previous.turnId === "string" || previous.turnId === null
            ? { turnId: previous.turnId }
            : {}),
        }),
        event.seq,
      );
      this.db.exec("COMMIT");
      this.compactIfNeeded();
      this.notifyWaiters();
      return { operationId, receipt: committed, replayed: false };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /** One transaction binds the population, sequence, floor and epoch. Narrow
      fields leave SQLite without materializing retained text in either process. */
  snapshotReadJson(input: unknown): string {
    const request = parseSnapshotReadRequest(input);
    // Activity and ownership each have one population scope. Cache their encoded bodies using the
    // journal's write witness plus peer commits observed by this connection;
    // keyed activity reads never grow a cache by ID.
    const key = `snapshot-read:${request.kind}`;
    const cacheable = request.kind === "owners" || request.kind === "activity" && request.conversationIds === undefined;
    const changes = this.snapshotReadStamp();
    const cached = cacheable ? this.snapshotCaches.get(key) : undefined;
    if (cached?.changes === changes) return cached.json;
    const json = JSON.stringify(this.snapshotRead(request));
    if (cacheable) this.snapshotCaches.set(key, { changes, expiresAt: null, json });
    return json;
  }

  /** Selection and metadata are read in one SQLite transaction. */
  snapshotRead(input: unknown): RuntimeSnapshotMetadata & { snapshotRead: ReturnType<typeof parseSnapshotReadRequest>; sessions?: unknown[] } {
    const request = parseSnapshotReadRequest(input);
    this.db.exec("BEGIN");
    try {
      const metadata: RuntimeSnapshotMetadata = {
        schemaVersion: RUNTIME_SCHEMA_VERSION,
        snapshotSeq: Number(this.meta("published_seq")),
        retentionFloorSeq: Number(this.meta("anchor_seq")),
        runtime: { hostEpoch: Number(this.meta("host_epoch")), health: this.meta("health") },
        filesRevision: Number(this.meta("files_revision")),
      };
      const result = { ...metadata, snapshotRead: { version: request.version, kind: request.kind } };
      if (request.kind === "metadata") {
        this.db.exec("COMMIT");
        return result;
      }
      const fields = request.kind === "activity" ? SNAPSHOT_ACTIVITY_FIELDS : SNAPSHOT_OWNER_FIELDS;
      // json_each preserves absence versus explicit null, including the legacy
      // native-custody marker. The allowlist is code-owned, never request SQL.
      const projection = `(SELECT json_group_object(key, CASE WHEN type IN ('object', 'array') THEN json(value) ELSE value END)
        FROM json_each(state_json) WHERE key IN (${fields.map(field => "'" + field + "'").join(",")})) AS state_json`;
      const sessions = this.snapshotSessionRows(projection, [], request.conversationIds)
        .map(row => JSON.parse(row.state_json) as { conversationId: string })
        .sort((left, right) => left.conversationId.localeCompare(right.conversationId));
      this.db.exec("COMMIT");
      return { ...result, sessions };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /** Primary-key lookup, with an indexed artifact fallback for path-only sends.
      Reads inactive sessions too: global snapshot retention is a display bound. */
  readSession(identity: RuntimeSessionRead): RuntimeSession | null {
    const { conversationId, artifactPath } = identity;
    if ((!conversationId && !artifactPath)
      || (conversationId !== undefined && (typeof conversationId !== "string" || !conversationId.trim()))
      || (artifactPath !== undefined && (typeof artifactPath !== "string" || !artifactPath.trim()))) {
      throw new Error("runtime session identity is invalid");
    }
    // Presentation drops an ended turn's body, so its handoff is not read.
    const session = conversationId ? this.entity<RuntimeSession>("session", conversationId, false) : null;
    if (session) return { ...this.presentSession(session), retirementBlocked: this.retirementBlocked(session.conversationId) };
    if (!artifactPath) return null;
    const row = this.db.query<{ state_json: string }, [string]>(
      "SELECT state_json FROM entities WHERE kind = 'session' AND json_extract(state_json, '$.artifactPath') = ? ORDER BY id LIMIT 1",
    ).get(artifactPath);
    if (!row) return null;
    const matched = JSON.parse(row.state_json) as RuntimeSession;
    return { ...this.presentSession(matched), retirementBlocked: this.retirementBlocked(matched.conversationId) };
  }

  /** Indexed, snapshot-fenced proof for a launch's dispatch boundary. The
      retention floor and matching rows are read in one SQLite snapshot. */
  launchDispatchEvidence(conversationId: string, launchOperationId: string, messageOperationId: string) {
    if (![conversationId, launchOperationId, messageOperationId].every(value => typeof value === "string" && value.length > 0)) {
      throw new Error("runtime launch evidence identity is invalid");
    }
    this.db.exec("BEGIN");
    try {
      const floorSeq = Number(this.meta("anchor_seq"));
      const snapshotSeq = Number(this.meta("published_seq"));
      const launchEvent = this.db.query<{ seq: number; producer_kind: string; producer_key: string | null }, [string]>(
        "SELECT seq, producer_kind, producer_key FROM events WHERE scope = ? AND kind = 'receipt' ORDER BY seq LIMIT 1",
      ).get(`operation:${launchOperationId}`);
      const launchOperation = this.db.query<{ event_seq: number; conversation_id: string; idempotency_key: string }, [string]>(
        "SELECT event_seq, conversation_id, idempotency_key FROM operations WHERE operation_id = ?",
      ).get(launchOperationId);
      const launch = launchEvent ?? (launchOperation && launchOperation.conversation_id === conversationId ? {
        seq: launchOperation.event_seq, producer_kind: "viewer-command",
        producer_key: `operation:${conversationId}:${launchOperation.idempotency_key}`,
      } : null);
      const message = this.db.query<{ present: number }, [string]>(
        "SELECT 1 AS present FROM events WHERE scope = ? LIMIT 1",
      ).get(`operation:${messageOperationId}`);
      // The conversation is launch-specific. Keep positive turn evidence
      // decisive even after compaction removes the launch admission row.
      const turn = this.db.query<{ present: number }, [string]>(
        "SELECT 1 AS present FROM events WHERE scope = ? AND kind IN ('turn-started','turn-ended') LIMIT 1",
      ).get(`session:${conversationId}`);
      const sessionRow = this.db.query<{ state_json: string }, [string]>(
        "SELECT state_json FROM entities WHERE kind = 'session' AND id = ?",
      ).get(conversationId);
      const sessionState = sessionRow ? JSON.parse(sessionRow.state_json) as RuntimeSession : null;
      const sessionTurnEvidence = sessionHasPositiveTurnEvidence(sessionState);
      const result = {
        snapshotSeq, retentionFloorSeq: floorSeq,
        admissionSeq: launch?.seq ?? null,
        admissionProducerKind: launch?.producer_kind ?? null,
        admissionProducerKey: launch?.producer_key ?? null,
        messageSeen: !!message, nativeTurnSeen: !!turn || sessionTurnEvidence, sessionPresent: !!sessionState,
        sessionHost: sessionState?.host ?? null,
        // Once compaction crosses the admission, absence of a turn in the
        // retained interval cannot prove that dispatch never began. Positive
        // turn evidence remains decisive even when its admission was pruned.
        complete: snapshotSeq >= (launch?.seq ?? 0)
          && (launch ? floorSeq <= launch.seq || !!turn || sessionTurnEvidence
            : floorSeq > 0 && sessionTurnEvidence),
      };
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already ended */ }
      throw error;
    }
  }

  /** Older receipts recover kill authorship from their durable command. Audit
      events and their hashes remain intact; reasons never classify an origin. */
  private presentReceipt(receipt: RuntimeOperationReceipt, recoverOrigin = true): RuntimeOperationReceipt {
    if (receipt.status === "queued" && receipt.reason === "input-window-full"
      && this.now() - Date.parse(receipt.at) >= INPUT_WINDOW_RECHECK_MS) return { ...receipt, inputWindowOverdue: true };
    if (!recoverOrigin || receipt.kind !== "kill" || receipt.origin !== undefined) return receipt;
    const row = this.db.query<{ automatic: number | null }, [string]>(`
      SELECT json_type(request_json, '$.onlyIfIdle') = 'object' AS automatic
      FROM operations WHERE operation_id = ? AND json_extract(request_json, '$.kind') = 'kill'
    `).get(receipt.operationId);
    return row ? { ...receipt, origin: row.automatic ? "system" : "operator" } : receipt;
  }

  private presentSession(session: RuntimeSession, recoverOrigin = true): RuntimeSession {
    const presented = presentSession(session);
    return { ...presented, recentReceipts: presented.recentReceipts.map((receipt) => this.presentReceipt(receipt, recoverOrigin)) };
  }

  snapshot(): RuntimeSnapshot {
    return this.snapshotAt(this.now()).snapshot;
  }

  // Session identities and revisions share one read fence, independent of
  // the installation's inactive display window.
  workspaceHeads(summaryIds?: string[]) {
    if (summaryIds) {
      // A stream needs the private position, every revision (even outside
      // the display window) and the selected bodies from one SQLite read.
      const { snapshot, heads } = this.snapshotAt(this.now(), [], true, { ids: summaryIds, includeHeads: true });
      return { snapshotSeq: snapshot.snapshotSeq, sessions: heads!, snapshot };
    }
    this.db.exec("BEGIN");
    try {
      return { snapshotSeq: this.publishedSeq(), sessions: this.readSessionHeads() };
    } finally { this.db.exec("ROLLBACK"); }
  }

  private readSessionHeads() {
    // Preserve the display order through workspace filtering, before applying the limit.
    return this.db.query<SessionHead, []>(this.sessionHostMetadata.ready
      ? `SELECT entities.id AS conversationId, revision, inactive
         FROM session_host_metadata AS metadata JOIN entities ON entities.kind = 'session' AND entities.id = metadata.id
         ORDER BY metadata.checkpoint_seq DESC, metadata.id DESC`
      : `SELECT id AS conversationId, revision, COALESCE(json_extract(state_json, '$.host') IN ('dead','unhosted'), 0) AS inactive
         FROM entities WHERE kind = 'session' ORDER BY checkpoint_seq DESC, id DESC`).all();
  }

  workspaceSnapshot(ids: string[], voiceBodiesFor?: string[]) {
    return this.snapshotAt(this.now(), voiceBodiesFor, true, { ids }).snapshot;
  }

  private snapshotAt(now: number, voiceBodiesFor?: readonly string[], detached = true,
    workspace?: { ids: string[]; includeHeads?: boolean }) {
    const workspaceIds = workspace && JSON.stringify(workspace.ids);
    this.db.exec("BEGIN");
    try {
      // Pin the main database: every stamp and body below comes from this read.
      const snapshotSeq = Number(this.meta("published_seq"));
      this.prepareEntityReads();
      this.readingSnapshot = true;
      this.detachedSnapshot = detached;
      // A member cannot depend on the globally retained command for a legacy kill origin.
      const sessions = this.snapshotSessionValues(voiceBodiesFor, workspaceIds).map(session => this.presentSession(session, workspaceIds === undefined));
      const snapshot: RuntimeSnapshot = {
        schemaVersion: RUNTIME_SCHEMA_VERSION,
        snapshotSeq,
        retentionFloorSeq: Number(this.meta("anchor_seq")),
        serverTime: new Date(now).toISOString(),
        runtime: { hostEpoch: Number(this.meta("host_epoch")), health: this.meta("health") },
        filesRevision: Number(this.meta("files_revision")),
        sessions,
        attentions: this.entityValues<RuntimeAttention>("attention"),
        // Each session already retains its eight latest receipts across journal compaction.
        recentOperations: workspaceIds === undefined
          ? visibleReceipts(this.recentEntityValues<RuntimeOperationReceipt>("operation", 100))
            .map(receipt => this.presentReceipt(runtimePresentationReceipt(receipt)))
          : sessions.flatMap(session => session.recentReceipts),
        edges: workspaceIds === undefined ? this.snapshotEdgeValues(now) : [],
        flows: this.scopedValues<RuntimeSnapshot["flows"][number]["value"]>("flow"),
        workflows: this.scopedValues<RuntimeSnapshot["workflows"][number]["value"]>("workflow"),
        tasks: this.scopedValues<RuntimeSnapshot["tasks"][number]["value"]>("task"),
        deployments: workspaceIds === undefined ? this.snapshotDeploymentValues() : [],
      };
      const heads = workspace?.includeHeads ? this.readSessionHeads() : undefined;
      this.db.exec("COMMIT");
      return { snapshot, heads };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      this.clearEntityReads();
      throw error;
    } finally {
      this.readingSnapshot = false;
      this.detachedSnapshot = true;
    }
  }

  /** The materialization counter needs no session population projection. */
  filesRevision(): number { return Number(this.meta("files_revision")); }

  /** Serialized snapshot, rebuilt when the database changes or the next
      retained terminal edge reaches its age boundary. Concurrent snapshot
      consumers otherwise stack full O(state) rebuilds on the event loop until
      every socket request exceeds the client's timeout and the retry storm
      keeps the host saturated (the 2026-08-04 spawn freeze). total_changes()
      counts every row this connection has written, so no mutation path needs
      to remember to invalidate. Metadata backfill writes are excluded while
      completion invalidates once to enable indexed selection. The time expiry
      covers the only projection whose visibility changes without a write. serverTime inside the cached
      frame dates from the last rebuild; no consumer reads it. */
  snapshotJson(voiceBodiesFor?: readonly string[]): string {
    const scope = JSON.stringify(voiceBodiesFor ?? null);
    const changes = this.snapshotReadStamp();
    const now = this.now();
    const cached = this.snapshotCaches.get(scope);
    if (cached?.changes === changes && (cached.expiresAt === null || now < cached.expiresAt)) {
      this.snapshotCacheHits += 1;
      return cached.json;
    }
    /* Collection and serialization are measured apart: the two have different
       fixes, and a cache hit above costs neither. */
    this.snapshotRebuilds += 1;
    const snapshot = measureBlocking("snapshot-collect", "runtime-journal", () => performanceSpans.sync("runtime.collect", () => this.snapshotAt(now, voiceBodiesFor, false).snapshot));
    const json = measureBlocking("snapshot-serialize", "runtime-journal", () => performanceSpans.sync("runtime.stringify", () => JSON.stringify(snapshot)));
    if (voiceBodiesFor === undefined || voiceBodiesFor.length === 0)
      this.snapshotCaches.set(scope, { changes, expiresAt: this.snapshotEdgeExpiry(now), json });
    return json;
  }

  private totalChanges(): number {
    return Number(this.db.query<{ changes: number }, []>("SELECT total_changes() AS changes").get()?.changes ?? 0)
      - this.sessionHostMetadata.excludedChanges - this.liveTurnCompaction.excludedChanges
      - this.entityReadMaintenanceChanges + Number(this.sessionHostMetadata.ready);
  }

  private snapshotReadStamp(): string {
    return `${this.totalChanges()}:${this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version}`;
  }

  replay(after: number, limit = 128): RuntimeReplay {
    this.assertHealthy();
    const floorSeq = Number(this.meta("anchor_seq"));
    const publishedSeq = Number(this.meta("published_seq"));
    if (!Number.isInteger(after) || after < 0 || after < floorSeq || after > publishedSeq) return { reset: true, floorSeq, events: [] };
    const rows = this.db.query<EventRow, [number, number, number]>("SELECT * FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?")
      .all(after, publishedSeq, Math.min(Math.max(limit, 1), 128));
    const events: RuntimeEvent[] = [];
    let bytes = 2;
    for (const row of rows) {
      const durableEvent = toEvent(row);
      const receipt = durableEvent.kind === "receipt"
        ? runtimePresentationReceipt(this.presentReceipt(durableEvent.payload as unknown as RuntimeOperationReceipt))
        : null;
      const event = receipt ? {
        ...durableEvent,
        scope: { type: "operation" as const, id: receipt.operationId },
        revision: receipt.revision,
        payload: receipt as unknown as Record<string, unknown>,
      } : durableEvent;
      const size = Buffer.byteLength(JSON.stringify(event)) + (events.length ? 1 : 0);
      if (events.length && bytes + size > 240 * 1024) break;
      events.push(event);
      bytes += size;
    }
    return { reset: false, floorSeq, events };
  }

  publishedSeq(): number {
    this.assertHealthy();
    return Number(this.meta("published_seq"));
  }

  sessionState(conversationId: string): RuntimeSession | null {
    return this.entity<RuntimeSession>("session", conversationId);
  }

  admitViewerDeployment(
    input: { idempotencyKey: string; requestedRevision: string; revision: string },
    owner: ViewerDeploymentOwner,
  ): ViewerDeploymentReceipt {
    this.assertHealthy();
    const requestHash = createHash("sha256").update(stableJson({ requestedRevision: input.requestedRevision, revision: input.revision })).digest("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertViewerDeploymentOpen(input.idempotencyKey, input.requestedRevision);
      const existing = this.db.query<{ deployment_id: string; request_hash: string; status_json: string }, [string]>(
        `SELECT requests.deployment_id, requests.request_hash, deployments.status_json
          FROM viewer_deployment_requests requests
          JOIN viewer_deployments deployments USING (deployment_id)
          WHERE requests.idempotency_key = ?`,
      ).get(input.idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash) throw new RuntimeIdempotencyConflictError("idempotency key already belongs to another deployment");
        const status = JSON.parse(existing.status_json) as ViewerDeploymentStatus;
        this.db.exec("COMMIT");
        return { state: "accepted", deploymentId: status.deploymentId, revision: status.revision, replayed: true };
      }
      const active = this.db.query<{ status_json: string }, []>("SELECT status_json FROM viewer_deployments WHERE active = 1").get();
      if (active) {
        const status = JSON.parse(active.status_json) as ViewerDeploymentStatus;
        this.db.exec("COMMIT");
        return { state: "busy", deploymentId: status.deploymentId, revision: status.revision };
      }
      const now = this.now();
      const deploymentId = `deploy_${randomUUID()}`;
      const status: ViewerDeploymentStatus = {
        deploymentId,
        idempotencyKey: input.idempotencyKey,
        requestedRevision: input.requestedRevision,
        revision: input.revision,
        phase: "admitted",
        terminal: false,
        candidate: null,
        previous: null,
        mcpRuntime: { candidate: null, previous: null, publications: [], health: [] },
        health: [],
        error: null,
        owner,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        revisionNumber: 1,
      };
      this.db.query("INSERT INTO viewer_deployments(deployment_id, idempotency_key, request_hash, status_json, active, updated_at) VALUES (?, ?, ?, ?, 1, ?)")
        .run(deploymentId, input.idempotencyKey, requestHash, stableJson(status), now);
      this.db.query("INSERT INTO viewer_deployment_requests(idempotency_key, deployment_id, requested_revision, request_hash) VALUES (?, ?, ?, ?)")
        .run(input.idempotencyKey, deploymentId, input.requestedRevision, requestHash);
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "deployment", id: deploymentId },
        kind: "deployment.state",
        producer: { kind: "runtime-host", eventKey: `deployment:${deploymentId}:1` },
        payload: status as unknown as Record<string, unknown>,
      }));
      this.db.exec("COMMIT");
      this.notifyWaiters();
      return { state: "accepted", deploymentId, revision: input.revision, replayed: false };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /** Read only the requested deployment page; never materialize a runtime snapshot. */
  listViewerDeployments(options: ViewerDeploymentListOptions = {}): ViewerDeploymentList {
    const limit = viewerDeploymentListLimit(options.limit);
    const cursor = parseViewerDeploymentListCursor(options.cursor);
    if (cursor?.[3]) throw new Error(VIEWER_DEPLOYMENT_CURSOR_RESTART);
    const projection = options.compact ? `json_object(
      'deploymentId', json_extract(state_json, '$.deploymentId'),
      'phase', json_extract(state_json, '$.phase'),
      'sha', json_extract(state_json, '$.revision'),
      'terminal', json(CASE WHEN json_extract(state_json, '$.terminal') THEN 'true' ELSE 'false' END),
      'startedAt', json_extract(state_json, '$.createdAt'),
      'finishedAt', CASE WHEN json_extract(state_json, '$.terminal') THEN json_extract(state_json, '$.updatedAt') ELSE NULL END,
      'error', substr(json_extract(state_json, '$.error'), 1, 301)
    )` : "state_json";
    const rows = this.db.query<{ id: string; started_at: number; value: string }, [number, number, string, number] | [number]>(`
      SELECT id, ${DEPLOYMENT_LIST_STARTED_AT} AS started_at, ${projection} AS value
      FROM entities INDEXED BY deployment_list_started WHERE kind = 'deployment'
      ${cursor ? `AND ${DEPLOYMENT_LIST_STARTED_AT} <= ? AND (${DEPLOYMENT_LIST_STARTED_AT}, id) < (?, ?)` : ""}
      ORDER BY ${DEPLOYMENT_LIST_STARTED_AT} DESC, id DESC LIMIT ?
    `).all(...(cursor ? [cursor[0], cursor[0], cursor[1], limit + 1] as [number, number, string, number] : [limit + 1] as [number]));
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { deployments: page.map(row => {
      const value = JSON.parse(row.value);
      // SQL bounds code points; presentation bounds UTF-16 units, including emoji.
      if (options.compact) value.error = compactViewerDeploymentError(value.error);
      return value;
    }), hasMore,
      nextCursor: hasMore && last ? viewerDeploymentListCursor(last.started_at, last.id) : null };
  }

  viewerDeployment(deploymentId: string): ViewerDeploymentStatus | null {
    const row = this.db.query<{ status_json: string }, [string]>("SELECT status_json FROM viewer_deployments WHERE deployment_id = ?").get(deploymentId);
    return row ? JSON.parse(row.status_json) as ViewerDeploymentStatus : null;
  }

  assertViewerDeploymentOpen(key: string, requestedRevision: string): void {
    const row = this.db.query<{ requested_revision: string }, [string]>(
      "SELECT requested_revision FROM viewer_deployment_refusals WHERE idempotency_key = ?").get(key);
    if (!row) return;
    if (row.requested_revision !== requestedRevision) throw new RuntimeIdempotencyConflictError("idempotency key already belongs to another deployment");
    throw new DeploymentAdmissionClosedError();
  }

  /** This bypasses slow resolution, but shares the admission/join transaction. */
  async reconcileViewerDeployment(key: string, requestedRevision: string, refusal: Error = new DeploymentAdmissionClosedError()): Promise<ViewerDeploymentReceipt> {
    this.assertHealthy();
    await waitForStateLock("runtime.viewer-deployment-reconcile", () => {
      this.db.exec("PRAGMA busy_timeout = 0");
      try { stateLockAttempt("runtime.viewer-deployment-reconcile", () => this.db.exec("BEGIN IMMEDIATE"), "viewer deployments"); }
      finally { this.db.exec(`PRAGMA busy_timeout = ${RUNTIME_JOURNAL_BUSY_TIMEOUT_MS}`); }
    }, { waitMs: RUNTIME_JOURNAL_BUSY_TIMEOUT_MS, subject: "viewer deployments" });
    let receipt: ViewerDeploymentReceipt | null = null;
    try {
      this.assertViewerDeploymentOpen(key, requestedRevision);
      const existing = this.viewerDeploymentByIdempotencyKey(key);
      if (existing) {
        if (existing.requestedRevision !== requestedRevision) throw new RuntimeIdempotencyConflictError("idempotency key already belongs to another deployment");
        receipt = { state: "accepted", deploymentId: existing.deploymentId, revision: existing.revision, replayed: true };
      } else this.db.query("INSERT INTO viewer_deployment_refusals(idempotency_key, requested_revision) VALUES (?, ?)").run(key, requestedRevision);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw error;
    }
    if (!receipt) throw refusal;
    return receipt;
  }

  viewerDeploymentByIdempotencyKey(idempotencyKey: string): ViewerDeploymentStatus | null {
    const row = this.db.query<{ status_json: string; requested_revision: string }, [string]>(`SELECT deployments.status_json, requests.requested_revision
      FROM viewer_deployment_requests requests JOIN viewer_deployments deployments USING (deployment_id)
      WHERE requests.idempotency_key = ?`).get(idempotencyKey);
    return row ? { ...JSON.parse(row.status_json) as ViewerDeploymentStatus,
      idempotencyKey, requestedRevision: row.requested_revision } : null;
  }

  /** Atomically bind a matching busy join key to the active deployment. */
  async joinActiveViewerDeployment(input: { idempotencyKey: string; requestedRevision: string; expectedDeploymentId: string }): Promise<ViewerDeploymentReceipt | null> {
    this.assertHealthy();
    await waitForStateLock("runtime.viewer-deployment-join", () => {
      this.db.exec("PRAGMA busy_timeout = 0");
      try {
        stateLockAttempt("runtime.viewer-deployment-join", () => this.db.exec("BEGIN IMMEDIATE"), "viewer deployments");
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${RUNTIME_JOURNAL_BUSY_TIMEOUT_MS}`);
      }
    }, { waitMs: RUNTIME_JOURNAL_BUSY_TIMEOUT_MS, subject: "viewer deployments" });
    try {
      this.assertViewerDeploymentOpen(input.idempotencyKey, input.requestedRevision);
      const existing = this.db.query<{ deployment_id: string; requested_revision: string; request_hash: string; status_json: string }, [string]>(
        `SELECT requests.deployment_id, requests.requested_revision, requests.request_hash, deployments.status_json
          FROM viewer_deployment_requests requests
          JOIN viewer_deployments deployments USING (deployment_id)
          WHERE requests.idempotency_key = ?`,
      ).get(input.idempotencyKey);
      if (existing) {
        if (existing.requested_revision !== input.requestedRevision) throw new RuntimeIdempotencyConflictError("idempotency key already belongs to another deployment");
        const status = JSON.parse(existing.status_json) as ViewerDeploymentStatus;
        this.db.exec("COMMIT");
        return { state: "accepted", deploymentId: status.deploymentId, revision: status.revision, replayed: true };
      }
      const active = this.db.query<{ deployment_id: string; status_json: string }, []>(
        "SELECT deployment_id, status_json FROM viewer_deployments WHERE active = 1",
      ).get();
      const target = active?.deployment_id === input.expectedDeploymentId
        ? active
        : this.db.query<{ deployment_id: string; status_json: string }, [string]>(
          "SELECT deployment_id, status_json FROM viewer_deployments WHERE deployment_id = ?",
        ).get(input.expectedDeploymentId);
      if (!target || active && active.deployment_id !== target.deployment_id) {
        this.db.exec("COMMIT");
        return null;
      }
      const status = JSON.parse(target.status_json) as ViewerDeploymentStatus;
      const requested = input.requestedRevision.toLowerCase();
      if (!/^[0-9a-f]{7,40}$/.test(requested) || !status.revision.toLowerCase().startsWith(requested)) {
        this.db.exec("COMMIT");
        return null;
      }
      const resolvedRequestHash = createHash("sha256").update(stableJson({
        requestedRevision: input.requestedRevision,
        revision: status.revision,
      })).digest("hex");
      this.db.query("INSERT INTO viewer_deployment_requests(idempotency_key, deployment_id, requested_revision, request_hash) VALUES (?, ?, ?, ?)")
        .run(input.idempotencyKey, target.deployment_id, input.requestedRevision, resolvedRequestHash);
      this.db.exec("COMMIT");
      return { state: "accepted", deploymentId: status.deploymentId, revision: status.revision, replayed: false };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  latestViewerDeploymentForRevision(revision: string): ViewerDeploymentStatus | null {
    const rows = this.db.query<{ status_json: string }, []>(
      "SELECT status_json FROM viewer_deployments ORDER BY updated_at DESC",
    ).all();
    for (const row of rows) {
      const status = JSON.parse(row.status_json) as ViewerDeploymentStatus;
      if (status.revision === revision) return status;
    }
    return null;
  }

  activeViewerDeployment(): ViewerDeploymentStatus | null {
    const row = this.db.query<{ status_json: string }, []>("SELECT status_json FROM viewer_deployments WHERE active = 1").get();
    return row ? JSON.parse(row.status_json) as ViewerDeploymentStatus : null;
  }

  updateViewerDeployment(
    deploymentId: string,
    update: Partial<Omit<ViewerDeploymentStatus, "deploymentId" | "idempotencyKey" | "requestedRevision" | "revision" | "createdAt" | "revisionNumber">>,
    guardCommit?: (commit: () => void, journal: Database) => void,
    expectedRevision?: number,
  ): ViewerDeploymentStatus {
    this.assertHealthy();
    if (guardCommit) {
      this.db.exec("PRAGMA busy_timeout=0");
      try { stateLockAttempt("runtime.handoff.journal", () => this.db.exec("BEGIN IMMEDIATE")); }
      finally { this.db.exec(`PRAGMA busy_timeout=${RUNTIME_JOURNAL_BUSY_TIMEOUT_MS}`); }
    } else this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.viewerDeployment(deploymentId);
      if (!current) throw new Error("viewer deployment is missing");
      if (expectedRevision !== undefined && current.revisionNumber !== expectedRevision) {
        this.db.exec("ROLLBACK");
        return current;
      }
      const now = this.now();
      const next: ViewerDeploymentStatus = {
        ...current,
        ...update,
        deploymentId: current.deploymentId,
        idempotencyKey: current.idempotencyKey,
        requestedRevision: current.requestedRevision,
        revision: current.revision,
        createdAt: current.createdAt,
        updatedAt: new Date(now).toISOString(),
        revisionNumber: current.revisionNumber + 1,
      };
      this.db.query("UPDATE viewer_deployments SET status_json = ?, active = ?, updated_at = ? WHERE deployment_id = ?")
        .run(stableJson(next), next.terminal ? 0 : 1, now, deploymentId);
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "deployment", id: deploymentId },
        kind: "deployment.state",
        producer: { kind: "runtime-host", eventKey: `deployment:${deploymentId}:${next.revisionNumber}` },
        payload: next as unknown as Record<string, unknown>,
      }));
      const commit = () => { this.db.exec("COMMIT"); };
      if (guardCommit) guardCommit(commit, this.db);
      else commit();
      this.notifyWaiters();
      return next;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  isWritable(): boolean {
    return this.fault === null;
  }

  /** Register before accepting publications. This durable prefix hold also
   * protects appends made during restart before the consumer is reconstructed.
   * A new consumer starts at the retained anchor; registration never resets it. */
  registerConsumer(consumer: string, onEffect?: () => void): void {
    this.assertHealthy();
    if (!consumer.trim()) throw new Error("runtime consumer name is required");
    this.db.query(`INSERT INTO consumer_cursors(consumer, completed_seq)
      VALUES (?, CAST((SELECT value FROM journal_meta WHERE key = 'anchor_seq') AS INTEGER))
      ON CONFLICT(consumer) DO NOTHING`).run(consumer);
    // Runtime effects can be nested in any publication. Wake only after its
    // transaction commits, through the same notification as replay readers.
    if (onEffect) {
      if (this.effectWake) this.waiters.delete(this.effectWake);
      this.effectWake = () => {
        if (!this.effectPublished) return;
        this.effectPublished = false;
        onEffect();
      };
      this.waiters.add(this.effectWake);
    }
  }

  consumerCompleted(eventId: string, consumer: string, eventSeq?: number): boolean {
    this.assertHealthy();
    // A retried producer receipt can outlive its event and individual checkpoint.
    if (eventSeq !== undefined && eventSeq <= this.consumerCursor(consumer)) return true;
    return Boolean(this.db.query<{ present: number }, [string, string]>("SELECT 1 AS present FROM consumer_checkpoints WHERE event_id = ? AND consumer = ?").get(eventId, consumer));
  }

  private consumerCursor(consumer: string): number {
    return this.db.query<{ completed_seq: number }, [string]>(
      "SELECT completed_seq FROM consumer_cursors WHERE consumer = ?",
    ).get(consumer)?.completed_seq ?? 0;
  }

  markConsumerCompleted(eventId: string, consumer: string): void {
    this.markConsumerBatch([eventId], consumer);
  }

  markConsumerBatch(eventIds: readonly string[], consumer: string): void {
    this.assertHealthy();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.registerConsumer(consumer);
      const insert = this.db.query(`INSERT INTO consumer_checkpoints(event_id, consumer, completed_at)
        SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE event_id = ?)
        ON CONFLICT(event_id, consumer) DO NOTHING`);
      const at = this.now();
      for (const id of eventIds) insert.run(id, consumer, at, id);
      // Recursive projections may finish before their parent. Only advance over
      // a contiguous completed prefix, preserving every hole for ordered replay.
      const pending = this.db.query<{ seq: number }, [number, string]>(`
        SELECT seq FROM events WHERE seq > ? AND NOT EXISTS (
          SELECT 1 FROM consumer_checkpoints WHERE event_id = events.event_id AND consumer = ?
        ) ORDER BY seq LIMIT 1
      `).get(this.consumerCursor(consumer), consumer);
      this.db.query("UPDATE consumer_cursors SET completed_seq = ? WHERE consumer = ?")
        .run(pending ? pending.seq - 1 : Number(this.meta("published_seq")), consumer);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  unconsumedEvents(consumer: string, limit = 128, through = Number.MAX_SAFE_INTEGER): RuntimeEvent[] {
    this.assertHealthy();
    return this.db.query<EventRow, [number, number, string, number]>(`
      SELECT events.* FROM events
      WHERE events.seq > ? AND events.seq <= ? AND NOT EXISTS (
        SELECT 1 FROM consumer_checkpoints
        WHERE consumer_checkpoints.event_id = events.event_id
          AND consumer_checkpoints.consumer = ?
      )
      ORDER BY events.seq
      LIMIT ?
    `).all(this.consumerCursor(consumer), through, consumer, Math.min(Math.max(limit, 1), 128)).map(toEvent);
  }

  claimHostEpoch(): number {
    // Main claims the epoch before constructing RuntimeHost. A legacy journal
    // has no orchestration cursor yet: establish its durable hold before epoch
    // reconciliation can append and compact. Existing checkpoints stay intact.
    this.registerConsumer("orchestration");
    const epoch = this.claimHostEpochInTransaction();
    /* Outside the epoch transaction on purpose: the sweep opens transactions of
       its own, and a claimed epoch must never be undone by a failure to settle
       an old receipt. */
    this.terminalizeUnverifiedCompactions();
    return epoch;
  }

  private claimHostEpochInTransaction(): number {
    this.assertHealthy();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const epoch = Number(this.meta("host_epoch")) + 1;
      this.metaSet("host_epoch", String(epoch));
      this.metaSet("health", "ready");
      /* A fresh spawn placeholder (identity still the conversation id, no
         transcript ever published) cannot outlive the host epoch that admitted
         it: materialization always re-projects hosted state from the launcher.
         Rows still registering at a new epoch are orphans of interrupted or
         failed launches — production #367 kept them registering/unknown across
         restarts while health claimed ready. Resume admissions keep their
         prior identity and settle through Viewer startup recovery. */
      for (const session of this.entityValues<RuntimeSession>("session")) {
        if (session.host !== "registering") continue;
        if (session.artifactPath !== null || session.sessionKey.sessionId !== session.conversationId) continue;
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "session", id: session.conversationId },
          kind: "session-status",
          producer: {
            kind: "runtime-host",
            hostEpoch: epoch,
            eventKey: `host-epoch:${epoch}:registering-reconciled:${session.conversationId}`,
          },
          payload: {
            conversationId: session.conversationId,
            host: "dead",
            turn: "idle",
            activeTurnId: null,
            attentionIds: [],
          },
        }));
      }
      this.db.exec("COMMIT");
      this.notifyWaiters();
      return epoch;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /**
   * #862: the executor writes `delivering` before it writes
   * `thread/compact/start`, so a compact operation still in that state at a new
   * host epoch is one whose engine outcome this process cannot verify. Replaying
   * it could compact the thread twice, so it terminalizes visibly instead. A
   * compact still `pending` was never issued and replays normally; a terminal
   * one already has a completed outbox row and is never reissued.
   */
  private terminalizeUnverifiedCompactions(): void {
    /* Prefiltered in SQL: an epoch claim is on the startup path, and every row
       this sweep can act on names both tokens in its stored receipt. The JSON
       parse below still decides — LIKE only keeps the scan off rows that cannot
       possibly match. */
    const rows = this.db.query<{ operation_id: string; receipt_json: string }, []>(
      `SELECT operation_id, receipt_json FROM operations
       WHERE receipt_json LIKE '%"kind":"compact"%' AND receipt_json LIKE '%"status":"delivering"%'
       ORDER BY event_seq`,
    ).all();
    for (const row of rows) {
      /* Per row: the epoch is already claimed, so one unreadable receipt or one
         refused transition must not fail runtime-host startup and leave the
         claim behind. A row that cannot be settled here stays `delivering` and
         is swept again at the next epoch. */
      try {
        const receipt = JSON.parse(row.receipt_json) as RuntimeOperationReceipt;
        if (receipt.kind !== "compact" || receipt.status !== "delivering") continue;
        this.transitionOperation(row.operation_id, "uncertain", {
          reason: "compaction was in flight during a runtime-host restart; its outcome is unverified",
        });
      } catch {
        console.error(`[runtime journal] compaction ${row.operation_id} could not be settled at this epoch`);
      }
    }
  }

  waitForEvents(after: number, timeoutMs = 15_000, signal?: AbortSignal): Promise<RuntimeReplay> {
    const immediate = this.replay(after);
    if (immediate.reset || immediate.events.length > 0) return Promise.resolve(immediate);
    const timeout = Math.min(Math.max(timeoutMs, 10), 30_000);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        this.waiters.delete(finish);
        signal?.removeEventListener("abort", abort);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.replay(after));
      };
      const abort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("runtime wait aborted"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      this.waiters.add(finish);
      timer = setTimeout(finish, timeout);
    });
  }

  producerCursor(producerKind: string, eventKeyPrefix: string): number {
    if (!producerKind || !eventKeyPrefix) throw new Error("runtime producer cursor is invalid");
    const rows = this.db.query<{ producer_key: string }, [string, string, string]>(
      "SELECT producer_key FROM producer_receipts WHERE producer_kind = ? AND producer_key >= ? AND producer_key < ?",
    );
    const alias = otherAntigravityProducer(producerKind, eventKeyPrefix);
    const kinds = alias ? [producerKind, alias] : [producerKind];
    let cursor = 0;
    for (const kind of kinds) {
      for (const row of rows.iterate(kind, eventKeyPrefix, `${eventKeyPrefix}\uffff`)) {
        const sequence = Number(row.producer_key.slice(eventKeyPrefix.length));
        if (Number.isSafeInteger(sequence) && sequence > cursor) cursor = sequence;
      }
    }
    return cursor;
  }

  /** Settle pending spawn/kill work after a continuous absence horizon. A
      current registry record always fences settlement. A dead or superseded
      registry record allows settlement even with a hosted or recovering journal
      session. With no registry record, either of those journal states fences
      settlement. Sends and interrupts retain their unknown-fate rules. */
  settleStalePendingEffects(
    registryConversations: Pick<ReadonlyMap<string, RuntimeRegistryConversationRetentionState>, "get">,
    horizonMs = RUNTIME_PENDING_EFFECT_STALE_MS,
  ): { scanned: number; settled: number } {
    this.assertHealthy();
    const horizon = Math.max(1, horizonMs);
    const rows = this.db.query<{
      operation_id: string;
      conversation_id: string;
      receipt_json: string;
      orphaned_since: number | null;
    }, []>(`
      SELECT operations.operation_id, operations.conversation_id, operations.receipt_json,
        operations.orphaned_since
      FROM operations
      JOIN outbox ON outbox.id = 'effect:' || operations.operation_id
      WHERE outbox.state = 'pending'
        AND outbox.kind IN ('runtime.spawn', 'runtime.kill')
        AND json_extract(operations.receipt_json, '$.status') IN ('pending', 'queued')
      ORDER BY operations.event_seq
    `).all();
    let settled = 0;
    const sampledAt = this.now();
    for (const row of rows) {
      try {
        const receipt = JSON.parse(row.receipt_json) as RuntimeOperationReceipt;
        const session = this.entity<RuntimeSession>("session", row.conversation_id);
        const registryState = registryConversations.get(row.conversation_id);
        if (registryState === "current" || (registryState !== "dead" && registryState !== "superseded"
          && (session?.host === "hosted" || session?.host === "recovering"))) {
          if (row.orphaned_since !== null) {
            this.db.query("UPDATE operations SET orphaned_since = NULL WHERE operation_id = ?")
              .run(row.operation_id);
          }
          continue;
        }
        if (row.orphaned_since === null) {
          this.db.query("UPDATE operations SET orphaned_since = ? WHERE operation_id = ?")
            .run(sampledAt, row.operation_id);
          continue;
        }
        if (sampledAt - row.orphaned_since < horizon) continue;
        const ageMinutes = Math.ceil(horizon / 60_000);
        let reason = `stale: ${receipt.kind} target has no runtime host and no agent registry record after ${ageMinutes} minutes`;
        if (registryState === "superseded") {
          reason = `stale: ${receipt.kind} target's registry conversation is superseded after ${ageMinutes} minutes`;
        } else if (registryState === "dead") {
          reason = `stale: ${receipt.kind} target's registry host is dead after ${ageMinutes} minutes`;
        }
        this.transitionOperation(row.operation_id, "failed", { reason });
        settled += 1;
      } catch (error) {
        console.error(`[runtime journal] stale effect ${row.operation_id} could not be settled: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { scanned: rows.length, settled };
  }

  private readonly effectReaderGeneration = randomUUID();

  /** Process generation plus both SQLite write witnesses: a peer commit and
      a replacement journal invalidate a conditional page too. */
  effectPageVersion(): string {
    const peer = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
    return `${this.effectReaderGeneration}:${this.totalChanges()}:${peer}`;
  }

  /** Every writer of a pending effect participates, including a predecessor
      connection and operation receipts that change effect visibility. Live
      session writes leave this witness alone, so they do not rewind paging. */
  private installStartupEffectRevision(): void {
    const exists = this.db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type='trigger' AND name=?");
    const missing = startupEffectWriteTriggers.filter(([name]) => !exists.get(`startup_effect_${name}`));
    if (!missing.length && this.metaOr(STARTUP_EFFECT_REVISION, "")) return;
    assertStateStartupMutation(dirname(this.db.filename), "runtime journal startup effect tracking");
    this.db.transaction(() => {
      this.metaSetDefault(STARTUP_EFFECT_REVISION, "0");
      for (const [name, definition] of missing) {
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS startup_effect_${name} ${definition}
          BEGIN UPDATE journal_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = '${STARTUP_EFFECT_REVISION}'; END`);
      }
    }).immediate();
  }

  startupSessionEvidence(conversationIds: readonly string[], includeEvidence = false, pendingOperationsAfter?: RuntimeStartupOperationCursor) {
    this.assertHealthy();
    // Existing rows with no write tick predate the tracking schema.
    const read = this.db.query<{ stamp: number }, [string]>(`
      SELECT COALESCE(t.tick, 0) AS stamp FROM entities AS e
      LEFT JOIN entity_write_ticks AS t ON t.kind=e.kind AND t.id=e.id
      WHERE e.kind='session' AND e.id=?`);
    return this.db.transaction(() => {
      const effectsVersion = `${this.effectReaderGeneration}:${this.meta(STARTUP_EFFECT_REVISION)}`;
      const version = this.effectPageVersion();
      const sessions = conversationIds.map(id => read.get(id)?.stamp ?? null);
      const result = { generation: this.effectReaderGeneration, version, effectsVersion, sessions };
      if (pendingOperationsAfter !== undefined) {
        // Native queue receipts can still be queued after their effect is
        // completed. Only the active receipt index can attest to these.
        return { ...result, ...startupPendingOperationPage(this.db, pendingOperationsAfter) };
      }
      if (!includeEvidence) return result;
      const session = this.entity<RuntimeSession>("session", conversationIds[0]!, false);
      const evidence = session && {
        conversationId: session.conversationId, host: session.host, turn: session.turn,
        recentReceipts: visibleReceipts(session.recentReceipts).map(runtimePresentationReceipt).map(receipt => this.presentReceipt(receipt)),
      };
      return { ...result, evidence };
    })();
  }

  effectBatch(limit = 100, kinds?: readonly string[], afterEventSeq = 0, conversationId?: string): Array<RuntimeEffect & { eventSeq: number }> {
    this.assertHealthy();
    if (kinds?.length === 0) return [];
    if (!Number.isSafeInteger(afterEventSeq) || afterEventSeq < 0) throw new Error("runtime effect cursor is invalid");
    const stateFilter = kinds?.some(kind => kind === "runtime.kill-boundary" || kind === "runtime.interrupt-boundary" || kind === "runtime.stop-boundary")
      ? "(state = 'pending' OR (state = 'retained' AND kind IN ('runtime.kill-boundary', 'runtime.interrupt-boundary', 'runtime.stop-boundary')))"
      : "state = 'pending'";
    const kindFilter = kinds ? ` AND kind IN (${kinds.map(() => "?").join(", ")})` : "";
    const conversationFilter = conversationId === undefined ? "" : " AND state IN ('pending', 'retained') AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.conversationId') END = ?";
    const rows = this.db.query<{ id: string; kind: string; payload_json: string; event_seq: number }, Array<string | number>>(
      `SELECT id, kind, payload_json, event_seq
       FROM outbox
       WHERE ${stateFilter}${kindFilter}${conversationFilter}
         AND event_seq > ?
         AND (
           id NOT LIKE 'effect:%'
           OR NOT EXISTS (
             SELECT 1
             FROM operations
             WHERE operations.operation_id = substr(outbox.id, 8)
               AND json_extract(operations.receipt_json, '$.status') NOT IN ('pending', 'queued', 'delivering', 'applying')
           )
         )
       ORDER BY event_seq
       LIMIT ?`,
    ).all(...(kinds ?? []), ...(conversationId === undefined ? [] : [conversationId]), afterEventSeq, limit);
    return rows.map((row) => {
      let payload: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid object");
        payload = parsed as Record<string, unknown>;
      } catch {
        // Keep the original row for repair, and never copy its private bytes
        // into a socket reply or a startup diagnostic.
        throw new RuntimeDataCorruptionError("runtime delivery queue record is corrupt; repair or restore the runtime journal");
      }
      if (row.kind === "runtime.answer") payload.resolution = this.decryptSecret(payload.resolution);
      return { id: row.id, kind: row.kind, payload, eventSeq: row.event_seq };
    });
  }

  /** Releases the retention taken by {@link transitionOperation} under
      `awaitProjection`, for receipts whose outcome now lives in the durable
      delivery record (#1612).
   *
   * Idempotent and self-limiting: an id with no obligation, an id compacted
   * away, and an id acknowledged twice are all the same no-op, so a caller that
   * cannot tell whether its previous acknowledgement arrived may simply send it
   * again. It moves nothing else — not the receipt, not its status, not its
   * time — so nothing about the delivery evidence depends on who called it. */
  acknowledgeTerminalProjection(operationIds: readonly string[]): number {
    this.assertHealthy();
    if (operationIds.length === 0) return 0;
    if (operationIds.length > RUNTIME_UNPROJECTED_RECEIPT_RETENTION_LIMIT) {
      throw new Error("runtime projection acknowledgement batch is too large");
    }
    if (operationIds.some((operationId) => typeof operationId !== "string" || !operationId)) {
      throw new Error("runtime projection acknowledgement id is invalid");
    }
    return this.db.query(
      `UPDATE operations SET projection_pending = NULL
       WHERE projection_pending IS NOT NULL AND operation_id IN (${operationIds.map(() => "?").join(", ")})`,
    ).run(...operationIds).changes;
  }

  async acknowledgeTerminalProjectionAsync(operationIds: readonly string[], signal?: AbortSignal): Promise<number> {
    this.assertHealthy();
    const ids = [...operationIds];
    if (ids.length === 0) return 0;
    return this.deliveryTransaction("runtime.delivery-projection", () => {
      try {
        const acknowledged = this.acknowledgeTerminalProjection(ids);
        this.db.exec("COMMIT");
        return acknowledged;
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
        throw error;
      }
    }, signal);
  }

  /** The receipts compaction is holding for an unacknowledged projection, newest
      first — the exact set the cap below is applied to. */
  unprojectedTerminalOperationIds(limit = RUNTIME_UNPROJECTED_RECEIPT_RETENTION_LIMIT): string[] {
    this.assertHealthy();
    return this.db.query<{ operation_id: string }, [number]>(
      "SELECT operation_id FROM operations WHERE projection_pending IS NOT NULL ORDER BY event_seq DESC LIMIT ?",
    ).all(Math.max(0, limit)).map((row) => row.operation_id);
  }

  compact(maxEvents = this.maxEvents, unprojectedReceiptLimit = RUNTIME_UNPROJECTED_RECEIPT_RETENTION_LIMIT): void {
    this.assertHealthy();
    // A deferred consumer can hold a long tail across many appends. Until it
    // moves past the anchor, no retained event is eligible for compaction.
    // Avoid counting and walking that history on every publication. The cursor
    // is checked again inside the transaction before any rows are removed.
    const held = this.db.query<{ seq: number | null }, []>("SELECT MIN(completed_seq) AS seq FROM consumer_cursors").get()?.seq;
    if (held !== null && held !== undefined && held <= Number(this.meta("anchor_seq"))) return;
    const count = Number(this.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM events").get()?.count ?? 0);
    if (count <= maxEvents) return;
    const remove = count - maxEvents;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const target = this.db.query<{ seq: number }, [number]>("SELECT seq FROM events ORDER BY seq LIMIT 1 OFFSET ?").get(remove - 1);
      if (!target) throw new RuntimeJournalFault("journal compaction anchor is missing");
      // Keep a contiguous hash-verified tail through the slowest registered
      // consumer. No retention cap may discard an outstanding replay obligation.
      const consumed = this.db.query<{ seq: number | null }, []>("SELECT MIN(completed_seq) AS seq FROM consumer_cursors").get()?.seq;
      const anchor = this.db.query<{ seq: number; hash: string }, [number]>(
        "SELECT seq, hash FROM events WHERE seq <= ? ORDER BY seq DESC LIMIT 1",
      ).get(Math.min(target.seq, consumed ?? target.seq));
      if (!anchor) { this.db.exec("COMMIT"); return; }
      this.retainLegacyStopAdmissions();
      // Select the retiring prefix while its event ids still exist. The
      // checkpoint primary key starts with event_id, so a small append retires
      // only its checkpoints instead of scanning the entire retained tail.
      this.db.query(`DELETE FROM consumer_checkpoints
        WHERE event_id IN (SELECT event_id FROM events WHERE seq <= ?)`)
        .run(anchor.seq);
      this.db.query("DELETE FROM events WHERE seq <= ?").run(anchor.seq);
      this.db.query("DELETE FROM outbox WHERE state = 'completed' AND event_seq <= ?").run(anchor.seq);
      // Upgrade retained legacy boundaries before their receipts disappear.
      // Kill authorship comes from the admitted fence, never from prose or ids.
      this.db.exec(`
        UPDATE outbox
        SET payload_json = json_set(outbox.payload_json,
          '$.origin', CASE WHEN json_extract(operations.receipt_json, '$.originAuthenticated') = 1 THEN json_extract(operations.receipt_json, '$.origin') WHEN json_type(operations.request_json, '$.onlyIfIdle') = 'object' THEN 'system' ELSE 'unknown' END,
          '$.originAuthenticated', COALESCE(json_extract(operations.receipt_json, '$.originAuthenticated'), 0),
          '$.admittedAt', COALESCE(json_extract(operations.receipt_json, '$.admittedAt'), json_extract(operations.receipt_json, '$.at')))
        FROM operations
        WHERE outbox.kind = 'runtime.kill-boundary' AND outbox.state = 'retained'
          AND json_type(outbox.payload_json, '$.origin') IS NULL
          AND operations.operation_id = json_extract(outbox.payload_json, '$.operationId')
      `);
      /* Three reasons an operation outlives the anchor: an effect still owed
         execution, a native queue entry that is still answered through the
         operation (#1664), and a terminal receipt still owed a projection
         (#1612). Only the last is capped, and the cap keeps the NEWEST
         obligations, so a Viewer that stopped acknowledging cannot pin the
         table indefinitely while a live repair keeps the receipts it can
         still consume. */
      const released = Number(this.db.query<{ count: number }, [number, number]>(
        `SELECT COUNT(*) AS count FROM operations
         WHERE event_seq <= ? AND projection_pending IS NOT NULL
           AND operation_id NOT IN (SELECT operation_id FROM native_queue_operation_holds)
           AND operation_id NOT IN (
             SELECT operation_id FROM operations WHERE projection_pending IS NOT NULL ORDER BY event_seq DESC LIMIT ?
           )`,
      ).get(anchor.seq, Math.max(0, unprojectedReceiptLimit))?.count ?? 0);
      this.db.query(
        `DELETE FROM operations
         WHERE event_seq <= ?
           AND operation_id NOT IN (SELECT substr(id, 8) FROM outbox WHERE (state = 'pending' OR state GLOB 'retiring:*') AND id LIKE 'effect:%')
           AND operation_id NOT IN (SELECT operation_id FROM native_queue_operation_holds)
           AND operation_id NOT IN (
             SELECT operation_id FROM operations WHERE projection_pending IS NOT NULL ORDER BY event_seq DESC LIMIT ?
           )`,
      ).run(anchor.seq, Math.max(0, unprojectedReceiptLimit));
      if (released > 0) {
        console.error(`[runtime journal] compaction released ${released} unacknowledged terminal receipt(s) over the ${unprojectedReceiptLimit} retention cap`);
      }
      this.db.exec("DELETE FROM delivery_operation_actions WHERE operation_id NOT IN (SELECT operation_id FROM operations)");
      this.db.query("DELETE FROM entities WHERE kind = 'operation' AND checkpoint_seq <= ?").run(anchor.seq);
      this.metaSet("anchor_seq", String(anchor.seq));
      this.metaSet("anchor_hash", anchor.hash);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /** Bounded producer-receipt retention pass; the timer in main.ts owns the
      cadence. compact() bounds every other table but never touched
      producer_receipts, which grew to 1.5M rows / 1.66 GB in production —
      85% of the journal file. Two rules, applied to at most `budget` rows per
      call so a pass never stalls the socket loop:
      - engine-cursor receipts (`engine-host:…:<seq>`) keep only the highest
        sequence per session prefix — the same invariant the append path
        enforces, extended to prefixes that stopped appending before that
        dedupe shipped;
      - other receipts expire once their event falls below the compaction
        anchor, matching the retention of the operations table. A duplicate
        eventKey older than the events window re-appends instead of deduping,
        the trade compact() already made for operations.
      The cursor is in-memory: a restart rescans from rowid 0, and the pass is
      idempotent. */
  maintainProducerReceipts(budget = 4_096): { scanned: number; deleted: number; cycled: boolean } {
    this.assertHealthy();
    const limit = Math.max(1, budget);
    const anchorSeq = Number(this.meta("anchor_seq"));
    const rows = this.db.query<{ rowid: number; producer_kind: string; producer_key: string; event_seq: number | null; conversation_id: string | null }, [number, number]>(
      `SELECT rowid, producer_kind, producer_key, CAST(json_extract(event_json, '$.seq') AS INTEGER) AS event_seq,
        CASE WHEN (producer_key GLOB 'engine-host:copilot:*' OR producer_key GLOB 'engine-host:antigravity:*') AND json_extract(event_json, '$.scope.type')='session'
          THEN json_extract(event_json, '$.scope.id') END AS conversation_id
        FROM producer_receipts WHERE rowid > ? ORDER BY rowid LIMIT ?`,
    ).all(this.receiptSweepCursor, limit);
    const cycled = rows.length < limit;
    this.receiptSweepCursor = cycled ? 0 : rows[rows.length - 1]!.rowid;
    const latestByPrefix = new Map<string, string>();
    const stale: number[] = [];
    const checkpoints: [string, string, string, number][] = [];
    for (const row of rows) {
      const cursor = engineProducerCursor(row.producer_kind, row.producer_key);
      if (cursor) {
        const group = `${row.producer_kind}\x00${cursor.prefix}`;
        let latestKey = latestByPrefix.get(group);
        if (latestKey === undefined) {
          latestKey = this.db.query<{ producer_key: string }, [string, string, string, string]>(
            "SELECT producer_key FROM producer_receipts WHERE producer_kind = ? AND producer_key >= ? AND producer_key < ? ORDER BY CAST(substr(producer_key, length(?) + 1) AS INTEGER) DESC LIMIT 1",
          ).get(row.producer_kind, cursor.prefix, `${cursor.prefix}\uffff`, cursor.prefix)?.producer_key ?? row.producer_key;
          latestByPrefix.set(group, latestKey);
        }
        if (row.producer_key !== latestKey) stale.push(row.rowid);
      } else if (row.event_seq !== null && row.event_seq <= anchorSeq) {
        // ACP receipts expire by age. Keep their native coverage and scope
        // in the same transaction that retires the idempotency evidence.
        if (row.conversation_id) {
          const native = nativeReceipt(row);
          if (native) checkpoints.push([row.conversation_id, native.engine, native.sessionId, native.sequence]);
        }
        stale.push(row.rowid);
      }
    }
    if (stale.length > 0) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const checkpoint = this.db.query(`INSERT INTO handoff_native_cursors(conversation_id, engine, session_id, cursor)
          VALUES (?, ?, ?, ?) ON CONFLICT(conversation_id, engine, session_id)
          DO UPDATE SET cursor=max(cursor, excluded.cursor)`);
        for (const row of checkpoints) checkpoint.run(...row);
        for (let start = 0; start < stale.length; start += 500) {
          const batch = stale.slice(start, start + 500);
          this.db.query(`DELETE FROM producer_receipts WHERE rowid IN (${batch.map(() => "?").join(", ")})`).run(...batch);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
        throw error;
      }
      // Reclaims pages only where the file was born with auto_vacuum set
      // (fresh databases); on older files the freed pages are still reused.
      this.db.exec("PRAGMA incremental_vacuum(2048)");
    }
    return { scanned: rows.length, deleted: stale.length, cycled };
  }

  close(): void { this.entityReads.clear(); this.entityReadBytes = 0; this.sessionHostMetadata.close(); this.liveTurnCompaction.close(); this.db.close(); }

  private appendInTransaction(admitted: NormalizedRuntimeEventInput): RuntimeEvent {
    let input = admitted;
    const producerKey = input.producer.eventKey ?? null;
    const engineCursor = producerKey ? engineProducerCursor(input.producer.kind, producerKey) : null;
    if (producerKey) {
      if (engineCursor) {
        const latest = this.db.query<{ producer_key: string; event_json: string }, [string, string, string, string]>(
          "SELECT producer_key, event_json FROM producer_receipts WHERE producer_kind = ? AND producer_key >= ? AND producer_key < ? ORDER BY CAST(substr(producer_key, length(?) + 1) AS INTEGER) DESC LIMIT 1",
        ).get(input.producer.kind, engineCursor.prefix, `${engineCursor.prefix}\uffff`, engineCursor.prefix);
        if (latest) {
          const latestCursor = engineProducerCursor(input.producer.kind, latest.producer_key);
          if (latestCursor && latestCursor.sequence >= engineCursor.sequence) {
            this.db.query(
              "DELETE FROM producer_receipts WHERE producer_kind = ? AND producer_key >= ? AND producer_key < ? AND producer_key <> ?",
            ).run(input.producer.kind, engineCursor.prefix, `${engineCursor.prefix}\uffff`, latest.producer_key);
            return JSON.parse(latest.event_json) as RuntimeEvent;
          }
          if (latestCursor) input = unrecordedFoldedText(input, engineCursor.sequence, latestCursor.sequence);
        }
      } else {
        const receipt = this.db.query<{ event_json: string }, [string, string]>("SELECT event_json FROM producer_receipts WHERE producer_kind = ? AND producer_key = ?");
        const alias = otherAntigravityProducer(input.producer.kind, producerKey);
        const duplicate = receipt.get(input.producer.kind, producerKey) ?? (alias && receipt.get(alias, producerKey));
        if (duplicate) return JSON.parse(duplicate.event_json) as RuntimeEvent;
      }
    }
    const now = this.now();
    const seq = Number(this.meta("seq")) + 1;
    const scope = runtimeScopeKey(input.scope);
    const revision = Number(this.db.query<{ revision: number }, [string]>("SELECT revision FROM scope_revisions WHERE scope = ?").get(scope)?.revision ?? 0) + 1;
    const payloadJson = stableJson(input.payload);
    const previous = this.meta("hash");
    const eventId = `evt_${randomUUID()}`;
    const occurredAt = input.occurredAt ?? new Date(now).toISOString();
    const recordedAt = new Date(now).toISOString();
    const unsigned: HashableEventRow = {
      seq,
      event_id: eventId,
      scope,
      revision,
      kind: input.kind,
      payload_json: payloadJson,
      created_at: now,
      occurred_at: occurredAt,
      recorded_at: recordedAt,
      producer_kind: input.producer.kind,
      producer_account_id: input.producer.accountId ?? null,
      producer_key: producerKey,
      producer_host_epoch: input.producer.hostEpoch ?? null,
      operation_id: input.operationId ?? null,
      causation_id: input.causationId ?? input.operationId ?? null,
      correlation_id: input.correlationId ?? null,
    };
    const hash = recordHash(previous, unsigned);
    const event: EventRow = {
      ...unsigned,
      prev_hash: previous,
      hash,
    };
    this.db.query(`
      INSERT INTO events(
        seq, event_id, scope, revision, kind, payload_json, created_at,
        occurred_at, recorded_at, producer_kind, producer_account_id, producer_key,
        producer_host_epoch, operation_id, causation_id, correlation_id, prev_hash, hash
      ) VALUES (
        $seq, $event_id, $scope, $revision, $kind, $payload_json, $created_at,
        $occurred_at, $recorded_at, $producer_kind, $producer_account_id, $producer_key,
        $producer_host_epoch, $operation_id, $causation_id, $correlation_id, $prev_hash, $hash
      )
    `).run(event);
    this.db.query("INSERT INTO scope_revisions(scope, revision) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision").run(scope, revision);
    if (producerKey) {
      this.db.query("INSERT INTO producer_receipts(producer_kind, producer_key, event_json) VALUES (?, ?, ?)").run(input.producer.kind, producerKey, stableJson(toEvent(event)));
      if (engineCursor) {
        this.db.query(
          "DELETE FROM producer_receipts WHERE producer_kind = ? AND producer_key >= ? AND producer_key < ? AND producer_key <> ?",
        ).run(input.producer.kind, engineCursor.prefix, `${engineCursor.prefix}\uffff`, producerKey);
      }
    }
    const projection = stableJson({ revision, lastKind: input.kind, payload: input.payload });
    this.db.query("INSERT INTO projections(scope, revision, state_json, checkpoint_seq) VALUES (?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision, state_json=excluded.state_json, checkpoint_seq=excluded.checkpoint_seq").run(scope, revision, projection, seq);
    this.project(event, input.payload);
    if (input.effect) this.insertEffect(input.effect, seq);
    this.metaSet("seq", String(seq));
    this.metaSet("published_seq", String(seq));
    this.metaSet("hash", hash);
    if (input.producer.kind === "runtime-effect") this.effectPublished = true;
    return toEvent(event);
  }

  private assertOperation(command: RuntimeOperationCommand): void {
    if (!command.conversationId || command.conversationId.includes(":") || /\s/.test(command.conversationId)) throw new Error("conversationId is invalid");
    if (!runtimeIdempotencyKeyAdmissible(command.idempotencyKey)) throw new Error("idempotencyKey is invalid");
    if (command.operationId !== undefined && (!command.operationId.trim() || command.operationId.includes(":") || /\s/.test(command.operationId))) throw new Error("operationId is invalid");
    if (Buffer.byteLength(JSON.stringify(command)) > 256 * 1024) throw new Error("runtime operation exceeds 256 KiB");
    if (command.kind === "send" || command.kind === "steer") {
      if (command.onlyIfIdle !== undefined) parseRuntimeCommand(command.kind, command);
      if (!command.text.trim() && !command.images?.length) throw new Error("message content is required");
      if (!command.contentDigest) throw new Error("message content digest is required");
    }
    /* Injection carries text and only text, and the refusal is repeated here
       because the journal is reachable from more than one admitting surface —
       an image that slipped past a route must not become a durable operation
       nobody can execute. */
    if (command.kind === "inject") {
      if (!command.text.trim()) throw new Error("injected context text is required");
      if (!command.contentDigest) throw new Error("message content digest is required");
      if (command.images?.length) throw new Error("injected context cannot carry images");
    }
    if (command.kind === "answer" && !command.attentionId.trim()) throw new Error("attentionId is required");
    if ((command.kind === "kill" || command.kind === "compact" || (command.kind === "reconfigure" && command.sessionKey))
      && ((!command.sessionKey
        || (command.kind === "compact"
          ? command.sessionKey.engine !== "codex" && command.sessionKey.engine !== "claude"
          : command.sessionKey.engine !== "codex" && command.sessionKey.engine !== "claude"
            && command.sessionKey.engine !== "copilot" && command.sessionKey.engine !== "antigravity"))
        || !command.sessionKey.sessionId?.trim())) {
      throw new Error(`${command.kind} sessionKey is invalid`);
    }
    if (command.kind === "spawn"
      && (typeof command.cwd !== "string" || !command.cwd.trim() || typeof command.prompt !== "string")) {
      throw new Error("spawn cwd and prompt are required");
    }
  }

  private normalizeOperation(command: RuntimeOperationCommand): RuntimeOperationCommand {
    if (command.kind === "native-queue") return parseRuntimeCommand("native-queue", command);
    if (command.kind === "kill") return parseRuntimeCommand("kill", command);
    if (command.kind === "inject") {
      const normalized = parseRuntimeCommand("inject", command);
      /* The parser recomputes the digest from the text it accepted. Comparing
         it to what the caller claimed is what binds one durable key to one
         payload: without this, a replay under the same operation id could
         arrive with different text and be admitted as if nothing changed. */
      if (command.contentDigest
        && normalized.kind === "inject"
        && command.contentDigest !== normalized.contentDigest) {
        throw new Error("message content digest mismatch");
      }
      return normalized;
    }
    if (command.kind !== "send" && command.kind !== "steer" && command.kind !== "spawn") return command;
    const rawImages = command.images ?? [];
    const images = parseStructuredImageRefs(rawImages, 16);
    if (!images) throw new Error("message images are invalid");
    const text = command.kind === "spawn" ? command.prompt : command.text;
    if (!text.trim() && images.length === 0) {
      if (command.kind === "spawn") {
        const rest = { ...command };
        delete rest.images;
        delete rest.contentDigest;
        return { ...rest, prompt: "" };
      }
      throw new Error("message content is required");
    }
    const normalized = structuredContent(text, images);
    if (command.contentDigest && command.contentDigest !== normalized.contentDigest) {
      throw new Error("message content digest mismatch");
    }
    if (command.kind === "spawn") {
      const rest = { ...command };
      delete rest.images;
      delete rest.contentDigest;
      return {
        ...rest,
        "prompt": normalized.content.text,
        ...(images.length ? { images } : {}),
        contentDigest: normalized.contentDigest,
      };
    }
    const rest = { ...command };
    delete rest.images;
    delete rest.contentDigest;
    return {
      ...rest,
      text: normalized.content.text,
      ...(images.length ? { images } : {}),
      contentDigest: normalized.contentDigest,
    };
  }

  private operationReceipt(
    command: RuntimeOperationCommand,
    operationId: string,
    retirement: string | null,
    retryOfOperationId?: string,
    retryParent: RuntimeOperationReceipt | null = null,
  ): RuntimeOperationReceipt {
    const session = this.entity<RuntimeSession>("session", command.conversationId);
    const control = session && runtimeControlFacts(session);
    let status: RuntimeReceiptStatus;
    let reason: string | null = null;
    let turnId = "turnId" in command && typeof command.turnId === "string" ? command.turnId : control?.turnId ?? null;
    let queuePosition: number | null = null;
    const relayReply = command.kind === "send" && command.policy === "queue" && command.origin?.role === "owner-relay";
    if (relayReply && (retirement || session?.host === "dead" || session?.host === "unhosted")) {
      status = "queued";
      queuePosition = this.queuedSendCount(command.conversationId) + 1;
      turnId = null;
    } else if (retirement) {
      status = "rejected";
      reason = "idle-retirement-in-progress";
    } else if (command.kind === "send" && command.onlyIfIdle && !relayReply
      && (!session || !runtimeIdleKillMatches(session, session.sessionKey, command.onlyIfIdle)
        || this.retirementBlocked(command.conversationId)
        || this.idleContinuationStopped(command.conversationId, command.onlyIfIdle.revision, operationId))) {
      status = "rejected";
      reason = "idle-continuation-cancelled";
    } else if (command.kind === "native-queue") {
      turnId = command.turnId ?? null;
      if (!this.structuredHosts || !session || session.host !== "hosted") {
        status = "rejected"; reason = "no-claim";
      } else if (session.hostKind !== "codex-app-server" || !session.capabilities.nativeQueue) {
        status = "rejected"; reason = "unsupported-capability";
      } else if (session.sessionKey.sessionId !== command.binding.threadId || session.accountId !== command.binding.accountId) {
        status = "rejected"; reason = "stale-generation";
      } else if (command.turnId !== undefined && command.turnId !== control?.turnId) {
        status = "rejected"; reason = "stale-turn";
      } else {
        status = "queued";
      }
    } else if (this.structuredHosts
      && command.kind === "send"
      && isStructuredHostKind(session?.hostKind)) {
      // A held drain can arrive between the resume and publication of its
      // writer. A rejection here would own the key even after publication.
      // Only ordinary operator messages can wait for that writer. A named
      // turn or an idle condition still requires its original target.
      const awaitingWriter = command.origin?.kind === "operator" && !command.turnId && !command.onlyIfIdle
        && (session?.host === "registering" || session?.host === "recovering");
      if (command.policy === "queue" && session?.hostKind === "codex-app-server"
        && session.diagnostics?.queueCapability === "unknown") {
        status = "rejected";
        reason = "native-queue-capability-unknown";
      } else if (!awaitingWriter && session?.host !== "hosted") {
        status = "rejected";
        reason = session?.host === "dead" || session?.host === "unhosted" ? "dead-host" : "no-claim";
      /* A NAMED turn is the fence. An explicit `null` on an ordinary send has
         always meant "no turn to fence against" — the native queue's own
         commands are where it means "only while idle", and they are fenced in
         their own branch above. Reading it as a fence here rejected sends the
         Viewer has always delivered against a busy host. */
      } else if (command.turnId && command.turnId !== control?.turnId) {
        status = "rejected";
        reason = "stale-turn";
      } else {
        status = "queued";
        queuePosition = this.queuedSendCount(command.conversationId) + 1;
        turnId = null;
      }
    /* #1560: native injection is admitted on its own terms and never on a
       send's. It has no policy to interpret, it never becomes a native-queue
       add, and its whole reason to exist is that it does not start or interrupt
       a turn — so `running` is a perfectly good state to be admitted against,
       which is the opposite of what the send branch below concludes. The
       capability is required AT ADMISSION so the operator is refused now rather
       than holding an operation that fails later, and there is deliberately no
       degradation to steering: an engine that cannot inject says so. */
    } else if (command.kind === "inject") {
      if (!session || session.host !== "hosted") {
        status = "rejected";
        reason = session?.host === "dead" || session?.host === "unhosted" ? "dead-host" : "no-claim";
      } else if (!session.writerClaim) {
        status = "rejected";
        reason = "stale-generation";
      } else if (!session.capabilities.inject) {
        status = "rejected";
        reason = "unsupported-injection";
      /* Unlike an ordinary send, an explicit `null` here IS a fence: it is the
         caller saying "only into an idle thread", which is the one way to ask
         for the history placement and be sure of getting it. */
      } else if (command.turnId !== undefined && command.turnId !== control?.turnId) {
        status = "rejected";
        reason = "stale-turn";
      } else if (session.sessionKey.engine === "codex"
        && (this.modelChangeApplying(command.conversationId)
          || (this.modelChangeQueued(command.conversationId)
            && (control?.turn !== "running" || !control.turnId || control.attentionPending)))) {
        status = "rejected";
        reason = MODEL_CHANGE_CONTEXT_UNAVAILABLE;
      } else {
        status = "queued";
        turnId = control?.turnId ?? null;
      }
    } else if (command.kind === "send" || command.kind === "steer") {
      if (!session || session.host !== "hosted") {
        status = "rejected";
        reason = session?.host === "dead" || session?.host === "unhosted" ? "dead-host" : "no-claim";
      } else if (command.turnId && command.turnId !== control?.turnId) {
        status = "rejected";
        reason = "stale-turn";
      } else if ((command.kind === "steer" || command.policy !== "queue") && control?.turn === "running" && session.capabilities.steer) {
        status = "pending";
        turnId = control?.turnId ?? null;
      } else if (command.kind === "steer" && session.capabilities.steerMode === "interrupt" && (control?.turn === "running" || control?.idle)) {
        /* No steer on this engine (Copilot): the delivery queue interrupts the
           running turn and sends the message as the next one, and a turn that
           already ended leaves it a plain new turn (docs/design/copilot-engine.md 3.4). */
        status = "pending";
        turnId = control?.turn === "running" ? control.turnId : null;
      } else if (command.kind === "steer") {
        status = "rejected";
        reason = "stale-turn";
      } else if (control?.turn === "running") {
        status = "queued";
        queuePosition = 1;
      } else if (control?.idle) {
        status = "pending";
        turnId = null;
      } else {
        status = "rejected";
        reason = "stale-turn";
      }
    } else if (command.kind === "interrupt") {
      if (!session || session.host !== "hosted") {
        status = "rejected";
        reason = session?.host === "dead" || session?.host === "unhosted" ? "dead-host" : "no-claim";
      } else if (command.turnId && command.turnId !== control?.turnId) {
        status = "rejected";
        reason = "stale-turn";
      } else if (!control?.open) {
        status = "interrupted";
        turnId = command.turnId ?? null;
      } else {
        status = "pending";
        turnId = control?.turnId ?? null;
      }
    } else if (command.kind === "compact") {
      /* #862: admission is the race-safe fence. It is evaluated inside the
         BEGIN IMMEDIATE that admits the operation, so the durable turn axis it
         reads cannot move underneath it — a compaction is only ever admitted
         against a hosted, idle generation on an engine that has the control. */
      turnId = null;
      const capability = runtimeCompactCapability(command.sessionKey.engine);
      if (!session || session.host !== "hosted") {
        status = "rejected";
        reason = session?.host === "dead" || session?.host === "unhosted" ? "dead-host" : "no-claim";
      } else if (!capability.supported
        || (session.hostKind !== "codex-app-server" && session.hostKind !== "claude-broker")) {
        /* #1214: claude-broker admits compaction too — its host types
           `/compact` into the conversation, the only mechanism the stream-json
           transport offers. A host kind with neither path is still refused
           here rather than left to the delivery queue. */
        status = "rejected";
        reason = "unsupported-capability";
      } else if (session.sessionKey.engine !== command.sessionKey.engine
        || session.sessionKey.sessionId !== command.sessionKey.sessionId) {
        status = "rejected";
        reason = "stale-generation";
      } else if (control?.open || control?.turnId) {
        status = "rejected";
        reason = "busy-turn";
      } else {
        status = "pending";
      }
    } else if (command.kind === "answer") {
      const attention = this.entity<RuntimeAttention>("attention", command.attentionId);
      if (!attention || attention.conversationId !== command.conversationId) {
        status = "rejected";
        reason = "attention-missing";
      } else if (attention.state !== "open") {
        const confirmed = attention.codexReceipt
          ? attention.codexReceipt.serverResolution?.outcome === "answered"
            && codexAnswerMatchesDispatch(attention.codexReceipt, command.resolution)
          : attention.state === "resolved";
        status = confirmed ? "answered" : "rejected";
        reason = confirmed ? null : attention.state === "resolving" ? "attention-resolving" : "attention-no-longer-answerable";
        turnId = attention.turnId ?? turnId;
      } else if (attention.unowned || attention.codexReceipt?.recovery || attention.codexReceipt?.protocolError) {
        status = "rejected";
        reason = attention.codexReceipt?.recovery?.outcome ?? "attention-ownership-unavailable";
      } else if (!session || session.host !== "hosted") {
        status = "rejected";
        reason = session?.host === "dead" || session?.host === "unhosted" ? "dead-host" : "no-claim";
      } else {
        status = "pending";
        turnId = attention.turnId ?? turnId;
      }
    } else if (command.kind === "kill") {
      status = command.onlyIfIdle && (!runtimeIdleKillMatches(session, command.sessionKey, command.onlyIfIdle)
        || this.retirementBlocked(command.conversationId)) ? "rejected" : "queued";
      if (status === "rejected") reason = "idle-retirement-deferred";
      turnId = null;
    } else {
      status = "queued";
    }
    const revision = Number(this.db.query<{ revision: number }, [string]>("SELECT revision FROM scope_revisions WHERE scope = ?").get(`operation:${operationId}`)?.revision ?? 0) + 1;
    const admittedAt = new Date(this.now()).toISOString();
    return {
      operationId,
      ...(retryOfOperationId ? { retryOfOperationId } : {}),
      ...(retryParent ? {
        presentationOperationId: retryParent.presentationOperationId ?? retryParent.operationId,
        presentationRevision: (retryParent.presentationRevision ?? retryParent.revision) + 1,
      } : {}),
      idempotencyKey: command.idempotencyKey,
      conversationId: command.conversationId,
      kind: command.kind,
      ...(command.kind === "kill" && command.pendingSendIds !== undefined ? { pendingSendIds: command.pendingSendIds } : {}),
      ...(command.kind === "kill" ? { origin: command.onlyIfIdle || command.origin?.kind === "agent" ? "system" as const : "operator" as const } : {}),
      ...(command.kind === "interrupt" ? { origin: command.origin?.kind === "agent" ? "system" as const : "operator" as const } : {}),
      ...((command.kind === "kill" || command.kind === "interrupt") && (command.origin || command.kind === "kill" && command.onlyIfIdle)
        ? { originAuthenticated: true as const } : {}),
      status,
      turnId,
      queuePosition,
      reason,
      /* #1560: an injection carries the operator's own words, so its receipt
         carries them too. Without this every inject receipt has `text: null`,
         and the composer surfaces that render a receipt all require text — so a
         failed, refused or unverified injection would be invisible, which is
         exactly the outcome this operation exists to report honestly. */
      text: command.kind === "send" || command.kind === "steer" || command.kind === "inject"
        ? command.text.slice(0, 240)
        : null,
      ...(command.kind === "send" || command.kind === "steer" ? { imageCount: command.images?.length ?? 0 } : {}),
      ...((command.kind === "send" || command.kind === "steer") && command.runtime ? { runtime: command.runtime } : {}),
      at: admittedAt,
      /* Immutable admission stamp (issue #1213). Every transition rewrites
         `at`, so only this can say how long the operator has been waiting on a
         message the queue keeps parking. A retry mints a NEW operation and
         therefore a new stamp: the operator restarted the wait deliberately. */
      admittedAt,
      revision,
    };
  }

  private injectionBindingAtAdmission(conversationId: string) {
    const session = this.entity<RuntimeSession>("session", conversationId);
    if (!session?.writerClaim) return null;
    return { threadId: session.sessionKey.sessionId, accountId: session.accountId, writerClaim: session.writerClaim };
  }

  private currentTurnInjectionPending(conversationId: string): boolean {
    return !!this.db.query<{ present: number }, [string]>(`
      SELECT 1 AS present FROM operations
      JOIN outbox ON outbox.id = 'effect:' || operations.operation_id
      WHERE operations.conversation_id = ? AND outbox.kind = 'runtime.inject' AND outbox.state = 'pending'
        AND json_type(operations.receipt_json, '$.turnId') = 'text'
        AND json_extract(operations.receipt_json, '$.status') IN ('pending', 'queued', 'delivering')
      LIMIT 1
    `).get(conversationId);
  }

  // The session projects the newest choice. A superseded claim can still be
  // applying while that newer choice is queued.
  private modelChangeApplying(conversationId: string): boolean {
    return !!this.db.query<{ present: number }, [string]>(`
      SELECT 1 AS present FROM operations WHERE conversation_id = ?
        AND json_extract(request_json, '$.kind') = 'reconfigure'
        AND json_extract(request_json, '$.accountId') IS NULL
        AND (json_extract(receipt_json, '$.status') = 'applying'
          OR (json_extract(receipt_json, '$.status') = 'queued'
            AND json_extract(receipt_json, '$.reason') = 'switch-writer-busy'))
      LIMIT 1
    `).get(conversationId);
  }

  /** Live queued operations own reconfigure custody. The session's
      pendingReconfigure field is a display projection and can outlive an
      uncertain terminal receipt. */
  private modelChangeQueued(conversationId: string): boolean {
    return !!this.db.query<{ present: number }, [string]>(`
      SELECT 1 AS present FROM operations WHERE conversation_id = ?
        AND json_extract(request_json, '$.kind') = 'reconfigure'
        AND json_extract(request_json, '$.accountId') IS NULL
        AND json_extract(receipt_json, '$.status') = 'queued'
      LIMIT 1
    `).get(conversationId);
  }

  private retirementInProgress(conversationId: string): string | null {
    return this.db.query<{ operation_id: string }, [string]>(`
      SELECT operation_id FROM operations WHERE conversation_id = ?
        AND json_extract(request_json, '$.kind') = 'kill'
        AND json_type(request_json, '$.onlyIfIdle') = 'object'
        AND json_extract(receipt_json, '$.status') = 'delivering' LIMIT 1
    `).get(conversationId)?.operation_id ?? null;
  }

  /** A stop admitted after the observed idle session fences automatic work
      even when teardown fails without changing that session's revision. */
  private idleContinuationStopped(conversationId: string, revision: number, operationId: string): boolean {
    const ids = ["stop", "interrupt", "kill"].flatMap(kind => ["operator", "unknown"].map(origin =>
      `${kind}-boundary:${conversationId}:${origin}`));
    ids.push(`kill-boundary:${conversationId}`);
    const admission = this.db.query<{ event_seq: number }, [string]>("SELECT event_seq FROM outbox WHERE id = ?")
      .get(`effect:${operationId}`)?.event_seq ?? Number(this.meta("seq"));
    return !!this.db.query<{ present: number }, (string | number)[]>(`
      SELECT 1 AS present FROM outbox AS boundary
      WHERE (boundary.id IN (?, ?, ?, ?, ?, ?, ?)
          OR boundary.kind = 'runtime.stop-boundary'
            AND json_extract(boundary.payload_json, '$.conversationId') = ?
            AND json_extract(boundary.payload_json, '$.origin') = 'unknown')
        AND boundary.state = 'retained'
        AND COALESCE(json_extract(boundary.payload_json, '$.origin'), 'unknown') != 'system'
        AND (json_extract(boundary.payload_json, '$.sessionRevision') = ?
          OR json_extract(boundary.payload_json, '$.sessionRevision') IS NULL
            AND COALESCE(json_extract(boundary.payload_json, '$.admissionEventSeq'), boundary.event_seq) > ?)
      LIMIT 1
    `).get(...ids, conversationId, revision, admission);
  }

  /** Keyed, durable work evidence; the eight displayed receipts cannot prove
      an empty queue. Unknown outcomes also retain their work obligation. */
  private retirementBlocked(conversationId: string, excludeOperationId: string | null = null): boolean {
    const operation = this.db.query<{ present: number }, [string, string | null, string | null]>(`
      SELECT 1 AS present FROM operations WHERE conversation_id = ?
        AND (? IS NULL OR operation_id <> ?)
        AND json_extract(request_json, '$.kind') <> 'kill'
        AND json_extract(receipt_json, '$.status') IN ('pending', 'queued', 'delivering', 'applying', 'uncertain')
      LIMIT 1
    `).get(conversationId, excludeOperationId, excludeOperationId);
    if (operation) return true;
    return !!this.db.query<{ present: number }, [string]>(`
      SELECT 1 AS present FROM native_queue_entries WHERE conversation_id = ?
        AND json_extract(state_json, '$.state') NOT IN ('delivered', 'removed', 'refused') LIMIT 1
    `).get(conversationId);
  }

  private queuedSendCount(conversationId: string): number {
    return this.db.query<{ receipt_json: string }, []>("SELECT receipt_json FROM operations ORDER BY event_seq").all()
      .map((row) => JSON.parse(row.receipt_json) as RuntimeOperationReceipt)
      .filter((receipt) => receipt.conversationId === conversationId
        && receipt.kind === "send"
        && (receipt.status === "pending" || receipt.status === "queued" || receipt.status === "delivering"))
      .length;
  }

  private appendOperationConsequences(command: RuntimeOperationCommand, receipt: RuntimeOperationReceipt, operationId: string): void {
    if (receipt.status === "rejected" || receipt.status === "failed" || receipt.status === "uncertain") return;
    const producer = { kind: "runtime-host", hostEpoch: Number(this.meta("host_epoch")) };
    if (command.kind === "answer" && receipt.status === "pending") {
      const attention = this.entity<RuntimeAttention>("attention", command.attentionId);
      if (!attention) return;
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "session", id: command.conversationId },
        kind: "attention",
        operationId,
        producer: { ...producer, eventKey: `operation:${operationId}:attention-resolving` },
        payload: { ...attention, state: "resolving" },
      }));
      return;
    }
    if (command.kind === "interrupt") {
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "session", id: command.conversationId },
        kind: "session-status",
        operationId,
        producer: { ...producer, eventKey: `operation:${operationId}:interrupt-requested` },
        payload: { conversationId: command.conversationId, turn: "interrupt_requested", activeTurnId: receipt.turnId ?? null },
      }));
      return;
    }
    if (command.kind === "reconfigure") {
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "session", id: command.conversationId },
        kind: "session-status",
        operationId,
        producer: { ...producer, eventKey: `operation:${operationId}:reconfigure-queued` },
        payload: {
          conversationId: command.conversationId,
          pendingReconfigure: {
            operationId,
            model: command.model,
            effort: command.effort,
            fast: command.fast,
            ...(command.accountId ? { accountId: command.accountId } : {}),
          },
        },
      }));
      return;
    }
    if (command.kind === "spawn") {
      const requestedParentConversationId = command.parentConversationId && command.parentConversationId !== command.conversationId
        ? command.parentConversationId
        : null;
      const parentConversationId = requestedParentConversationId
        ?? this.entity<RuntimeSession>("session", command.conversationId)?.parentConversationId
        ?? null;
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "session", id: command.conversationId },
        kind: "session-status",
        operationId,
        producer: { ...producer, eventKey: `operation:${operationId}:session-placeholder` },
        payload: {
          conversationId: command.conversationId,
          sessionKey: { engine: command.engine, sessionId: command.sessionId ?? command.conversationId },
          hostKind: runtimeHostKindForEngine(command.engine),
          host: "registering",
          turn: "unknown",
          provenance: "structured",
          accountId: command.accountId ?? null,
          parentConversationId,
          cwd: command.cwd,
          artifactPath: null,
          capabilities: {
            ...runtimeSteerCapability(command.engine),
            structuredAttention: true,
            imageInput: runtimeImageCapability(command.engine, false),
          },
          activeTurnId: null,
        },
      }));
      const duplicateLineage = parentConversationId && this.entityValues<RuntimeEdge>("edge").some((edge) =>
        edge.parentConversationId === parentConversationId && edge.childConversationId === command.conversationId);
      if (parentConversationId && !duplicateLineage) {
        const edgeId = `edge-${operationId}`;
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "edge", id: edgeId },
          kind: "edge.created",
          operationId,
          producer: { ...producer, eventKey: `operation:${operationId}:edge` },
          payload: {
            id: edgeId,
            kind: "viewer_spawn",
            parentConversationId,
            childConversationId: command.conversationId,
            createdByOperationId: operationId,
            createdAt: new Date(this.now()).toISOString(),
          },
        }));
      }
    }
  }

  private failKilledGenerationReconfigures(
    kill: Extract<RuntimeOperationCommand, { kind: "kill" }>,
  ): void {
    const pending = this.db.query<{
      operation_id: string;
      request_json: string;
      receipt_json: string;
    }, [string]>(`
      SELECT operations.operation_id, operations.request_json, operations.receipt_json
      FROM operations
      JOIN outbox ON outbox.id = 'effect:' || operations.operation_id
      WHERE outbox.state = 'pending' AND outbox.kind = 'runtime.reconfigure'
        AND operations.conversation_id = ?
      ORDER BY operations.event_seq
    `).all(kill.conversationId);
    const targets = new Set(kill.targets?.map(target => target.sessionId) ?? [kill.sessionKey.sessionId]);
    for (const row of pending) {
      const command = JSON.parse(row.request_json) as RuntimeOperationCommand;
      if (command.kind !== "reconfigure" || command.conversationId !== kill.conversationId) continue;
      if (command.sessionKey
        && (command.sessionKey.engine !== kill.sessionKey.engine
          || !targets.has(command.sessionKey.sessionId))) continue;
      const previous = JSON.parse(row.receipt_json) as RuntimeOperationReceipt;
      const next: RuntimeOperationReceipt = {
        ...previous,
        status: "failed",
        reason: "conversation-killed",
        at: new Date(this.now()).toISOString(),
        revision: previous.revision + 1,
        ...(previous.presentationRevision !== undefined
          ? { presentationRevision: previous.presentationRevision + 1 }
          : {}),
      };
      const event = this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "operation", id: row.operation_id },
        kind: "receipt",
        operationId: row.operation_id,
        producer: {
          kind: "runtime-effect",
          eventKey: `operation:${row.operation_id}:receipt:${previous.revision + 1}:failed`,
          hostEpoch: Number(this.meta("host_epoch")),
        },
        payload: next as unknown as Record<string, unknown>,
      }));
      const committed = { ...next, revision: event.revision };
      this.upsertEntity("operation", row.operation_id, event.revision, committed, event.seq);
      this.appendCompletionConsequences(command, committed, row.operation_id);
      this.db.query("UPDATE operations SET receipt_json = ?, event_seq = ? WHERE operation_id = ?")
        .run(stableJson(committed), event.seq, row.operation_id);
      this.db.query("UPDATE outbox SET state = 'completed', payload_json = '{}' WHERE id = ?")
        .run(`effect:${row.operation_id}`);
    }
  }

  private appendCompletionConsequences(command: RuntimeOperationCommand, receipt: RuntimeOperationReceipt, operationId: string): void {
    const producer = { kind: "runtime-effect", hostEpoch: Number(this.meta("host_epoch")) };
    if (command.kind === "reconfigure" && (receipt.status === "applied" || receipt.status === "failed"
      || receipt.status === "uncertain" || receipt.status === "rejected")) {
      const session = this.entity<RuntimeSession>("session", command.conversationId);
      if (session?.pendingReconfigure?.operationId === operationId) {
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "session", id: command.conversationId },
          kind: "session-status",
          operationId,
          producer: { ...producer, eventKey: `operation:${operationId}:reconfigure-${receipt.status}` },
          payload: { conversationId: command.conversationId, pendingReconfigure: null },
        }));
      }
      return;
    }
    if (command.kind === "spawn"
      && !command.sessionId
      && (receipt.status === "failed" || receipt.status === "rejected")) {
      /* A fresh spawn placeholder session only ever leaves "registering"
         through the launcher's own hosted projection. When the launch fails
         first, the terminal receipt is the durable truth and must retire the
         placeholder in the same transaction — production #367 left failed
         launches parked as registering/unknown across runtime-host restarts.
         Resume admissions (sessionId present) keep their prior writer's
         projection and settle through the Viewer recovery ladder instead. */
      const session = this.entity<RuntimeSession>("session", command.conversationId);
      if (session && session.host === "registering") {
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "session", id: command.conversationId },
          kind: "session-status",
          operationId,
          producer: { ...producer, eventKey: `operation:${operationId}:spawn-${receipt.status}-session-dead` },
          payload: {
            conversationId: command.conversationId,
            host: "dead",
            turn: "idle",
            activeTurnId: null,
            attentionIds: [],
          },
        }));
      }
      return;
    }
    if (command.kind === "kill" && receipt.status === "delivered") {
      this.failKilledGenerationReconfigures(command);
      /* The delivered kill receipt asserts the OS processes are gone. Viewer
         projections ride best-effort publish chains, so the journal converges
         host/turn itself — production #367 kept killed conversations at
         hosted/running after their child PIDs disappeared. A kill aimed at a
         predecessor generation must not touch a live successor's projection,
         so the session must still belong to the killed generation. */
      const session = this.entity<RuntimeSession>("session", command.conversationId);
      const killedGeneration = session
        && session.sessionKey.engine === command.sessionKey.engine
        && (command.targets?.some(target => target.sessionId === session.sessionKey.sessionId
          && (session.writerClaim === null || session.writerClaim?.endsWith(`:${target.claimEpoch}`) === true))
          ?? session.sessionKey.sessionId === command.sessionKey.sessionId);
      if (session && killedGeneration
        && (session.host !== "dead" || session.turn !== "idle" || session.activeTurnId !== null)) {
        this.appendInTransaction(normalizeRuntimeEventInput({
          scope: { type: "session", id: command.conversationId },
          kind: "session-status",
          operationId,
          producer: { ...producer, eventKey: `operation:${operationId}:kill-delivered-session-dead` },
          payload: {
            conversationId: command.conversationId,
            host: "dead",
            turn: "idle",
            activeTurnId: null,
            attentionIds: [],
          },
        }));
      }
      return;
    }
    if (command.kind === "answer" && receipt.status === "answered") {
      // Codex's server-resolution receipt is the sole terminal transition.
      // Its event pump can arrive before or after the operation completion.
      if (this.entity<RuntimeAttention>("attention", command.attentionId)?.codexReceipt) return;
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "session", id: command.conversationId },
        kind: "attention-resolved",
        operationId,
        producer: { ...producer, eventKey: `operation:${operationId}:attention-resolved` },
        payload: { attentionId: command.attentionId, conversationId: command.conversationId, state: "resolved" },
      }));
      return;
    }
    if ((command.kind === "send" || command.kind === "steer") && receipt.status === "turn-started") {
      this.appendInTransaction(normalizeRuntimeEventInput({
        scope: { type: "session", id: command.conversationId },
        kind: "turn-started",
        operationId,
        producer: { ...producer, eventKey: `operation:${operationId}:native-turn-started` },
        payload: { conversationId: command.conversationId, turnId: receipt.turnId ?? null },
      }));
    }
  }

  private project(event: EventRow, payload: Record<string, unknown>): void {
    const scope = parseRuntimeScope(event.scope as `${RuntimeEvent["scope"]["type"]}:${string}`);
    if (event.kind === "session-status") {
      const previous = this.entity<JournalSession>("session", scope.id);
      const merged = baseSession(scope.id, { ...(previous ?? {}), ...payload }, event.revision);
      merged.attentionIds = strings(payload.attentionIds ?? previous?.attentionIds);
      merged.recentReceipts = receipts(previous?.recentReceipts);
      // Publishers cannot replace durable native custody. Preserve an absent
      // legacy checkpoint too: an idle sample cannot reconstruct lost starts.
      merged.nativeTurnClaims = previous ? previous.nativeTurnClaims : [];
      /* The status mark: what a named writer published. Any other write,
         including a payload that carries a mark of its own, keeps the record. */
      const publication = typeof payload.writerClaim === "string" && "host" in payload && "turn" in payload && "activeTurnId" in payload
        ? { sessionKey: merged.sessionKey, writerClaim: payload.writerClaim, host: merged.host, turn: merged.turn, activeTurnId: merged.activeTurnId }
        : null;
      const mark = publication ?? previous?.writerStatus;
      const handoffWriterWork = previous?.handoffWriterWorkV2 === undefined
        ? recoverHandoffWriterWork(this.db, event.scope, event.revision - 1) : previous.handoffWriterWorkV2;
      if (publication) observeHandoffWriter(handoffWriterWork, publication, event, payload.nativeCursor);
      if (mark) merged.writerStatus = mark;
      if (mark?.activeTurnId && merged.nativeTurnClaims) {
        merged.nativeTurnClaims = merged.nativeTurnClaims.map((claim) => claim.writerClaim === null && claim.turnId === mark.activeTurnId
          && claim.sessionKey.engine === mark.sessionKey.engine && claim.sessionKey.sessionId === mark.sessionKey.sessionId
          ? { ...claim, writerClaim: mark.writerClaim } : claim);
      }
      this.upsertEntity("session", scope.id, event.revision, { ...merged, handoffWriterWorkV2: handoffWriterWork }, event.seq);
      return;
    }
    if (event.kind === "turn-started" || event.kind === "turn-ended") {
      const previous = this.entity<RuntimeSession>("session", scope.id) ?? baseSession(scope.id, {}, 0);
      const turnId = typeof payload.turnId === "string" ? payload.turnId : null;
      const next: JournalSession = {
        ...previous,
        nativeTurnSeen: true,
        revision: event.revision,
        turn: event.kind === "turn-started" ? "running" : "idle",
        activeTurnId: event.kind === "turn-started" && turnId ? turnId : null,
        liveTurn: previous.liveTurn,
        ...(previous.voiceDeliveries
          ? {
            voiceDeliveries: event.kind === "turn-ended" && turnId
              ? completeVoiceTurn(
                previous.voiceDeliveries,
                turnId,
                typeof payload.outcome === "string" ? payload.outcome : "",
                previous.acknowledgedVoiceDeliveryIds,
              )
              : previous.voiceDeliveries,
          }
          : {}),
      };
      const producerKey = event.producer_key ?? "";
      if (event.kind === "turn-started" && producerKey.startsWith("operation:") && producerKey.endsWith(":native-turn-started")
        && Array.isArray(previous.nativeTurnClaims)) {
        // A delayed native receipt can name a predecessor's known turn after
        // a successor published idle. Retain that turn's attribution while
        // the bounded journal still proves it, before pruning can remove it.
        const publication = turnId ? this.db.query<{ payload_json: string }, [string, string]>(
          `SELECT payload_json FROM events WHERE scope = ? AND kind = 'session-status'
            AND json_extract(payload_json, '$.activeTurnId') = ?
            AND json_type(payload_json, '$.writerClaim') = 'text'
            AND json_type(payload_json, '$.sessionKey') = 'object'
            AND json_type(payload_json, '$.host') = 'text' AND json_type(payload_json, '$.turn') = 'text'
            ORDER BY revision DESC LIMIT 1`,
        ).get(event.scope, turnId) : null;
        const mark = publication ? JSON.parse(publication.payload_json) as NonNullable<RuntimeSession["writerStatus"]> : previous.writerStatus;
        next.nativeTurnClaims = [...previous.nativeTurnClaims, {
          sessionKey: mark?.sessionKey ?? previous.sessionKey,
          writerClaim: mark?.writerClaim ?? previous.writerClaim ?? null,
          turnId, revision: event.revision,
        }];
      } else if (event.kind === "turn-ended" && turnId && previous.nativeTurnClaims) {
        const mark = previous.writerStatus;
        next.nativeTurnClaims = previous.nativeTurnClaims.filter((claim) => {
          const prefix = `engine-host:${claim.sessionKey.engine}:${claim.sessionKey.sessionId}:`;
          return !(claim.turnId === turnId && event.revision > claim.revision
            && claim.writerClaim !== null && mark?.writerClaim === claim.writerClaim
            && mark.sessionKey.engine === claim.sessionKey.engine && mark.sessionKey.sessionId === claim.sessionKey.sessionId
            && engineProducerCursor(event.producer_kind, producerKey)?.prefix === prefix);
        });
      }
      if (event.kind === "turn-ended") {
        if (next.handoffWriterWorkV2 === undefined) {
          next.handoffWriterWorkV2 = recoverHandoffWriterWork(this.db, event.scope, event.revision - 1);
        }
        observeHandoffTurnEnd(next.handoffWriterWorkV2, turnId, event);
      }
      this.upsertEntity("session", scope.id, event.revision, next, event.seq);
      return;
    }
    if (event.kind === "delta") {
      const previous = this.entity<RuntimeSession>("session", scope.id) ?? baseSession(scope.id, {}, 0);
      const turnId = typeof payload.turnId === "string"
        ? payload.turnId
        : previous.activeTurnId ?? "unknown";
      const fragment = typeof payload.text === "string" ? payload.text : "";
      this.upsertEntity("session", scope.id, event.revision, {
        ...previous,
        revision: event.revision,
        liveTurn: appendRuntimeLiveTurnDelta(previous.liveTurn, turnId, fragment, event.recorded_at),
      }, event.seq);
      return;
    }
    if (event.kind === "item") {
      const previous = this.entity<RuntimeSession>("session", scope.id) ?? baseSession(scope.id, {}, 0);
      const turnId = typeof payload.turnId === "string"
        ? payload.turnId
        : previous.activeTurnId ?? "unknown";
      /* Both lifecycle phases reach the live turn (issue #1100): a `started`
         tool item is a running tool row, `completed` settles prose and tools. */
      const liveTurn = payload.phase === "completed" || payload.phase === "started"
        ? projectRuntimeLiveTurnItem(previous.liveTurn, turnId, payload.item, payload.phase, event.recorded_at)
        : previous.liveTurn;
      const response = record(payload.voiceResponse);
      const voiceDeliveries = payload.phase === "completed"
        && typeof response.responseId === "string"
        && typeof response.text === "string"
        ? appendVoiceResponse(previous.voiceDeliveries, turnId, {
          responseId: response.responseId,
          text: response.text,
        })
        : previous.voiceDeliveries;
      this.upsertEntity("session", scope.id, event.revision, {
        ...previous,
        revision: event.revision,
        liveTurn,
        ...(voiceDeliveries ? { voiceDeliveries } : {}),
      }, event.seq);
      return;
    }
    if (event.kind === "voice-chunk") {
      const previous = this.entity<RuntimeSession>("session", scope.id) ?? baseSession(scope.id, {}, 0);
      const delivery = normalizeVoiceDeliveries([payload.voiceDelivery])[0];
      this.upsertEntity("session", scope.id, event.revision, {
        ...previous,
        revision: event.revision,
        voiceDeliveries: delivery
          ? appendReadyVoiceDelivery(previous.voiceDeliveries, delivery)
          : previous.voiceDeliveries,
      }, event.seq);
      return;
    }
    if (event.kind === "voice-delivery-acknowledged") {
      const previous = this.entity<RuntimeSession>("session", scope.id) ?? baseSession(scope.id, {}, 0);
      const deliveryId = typeof payload.deliveryId === "string" ? payload.deliveryId : "";
      this.upsertEntity("session", scope.id, event.revision, {
        ...previous,
        revision: event.revision,
        voiceDeliveries: acknowledgeVoiceDelivery(
          previous.voiceDeliveries,
          deliveryId,
        ),
        acknowledgedVoiceDeliveryIds: rememberAcknowledgedVoiceDelivery(
          previous.acknowledgedVoiceDeliveryIds,
          deliveryId,
        ),
      }, event.seq);
      return;
    }
    if (event.kind === "voice-delivery-progress") {
      const previous = this.entity<RuntimeSession>("session", scope.id) ?? baseSession(scope.id, {}, 0);
      this.upsertEntity("session", scope.id, event.revision, {
        ...previous,
        revision: event.revision,
      }, event.seq);
      return;
    }
    if (event.kind === "attention") {
      const id = typeof payload.id === "string" ? payload.id : typeof payload.requestId === "string" ? payload.requestId : `attention-${event.seq}`;
      const retained = this.entity<RuntimeAttention>("attention", id);
      const incoming = payload.codexReceipt as RuntimeAttention["codexReceipt"];
      if (retained?.codexReceipt?.serverResolution && incoming
        && sameCodexRequest(retained.codexReceipt.identity, incoming.identity)) return;
      const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : scope.id;
      const kind = payload.kind === "approval" || payload.kind === "permission" || payload.kind === "waiting_heuristic" ? payload.kind : "question";
      const attention: RuntimeAttention = {
        ...(payload.codexReceipt ? { codexReceipt: payload.codexReceipt as RuntimeAttention["codexReceipt"] } : {}),
        id,
        conversationId,
        kind,
        state: payload.state === "resolving" || payload.state === "resolved" || payload.state === "expired-confirmed" || payload.state === "cancelled" || payload.state === "resolution-unknown" ? payload.state : "open",
        unowned: payload.unowned === true,
        createdAt: typeof payload.createdAt === "string" ? payload.createdAt : event.recorded_at,
        request: record(payload.request),
        isBlocking: !(record(record(payload.request).protocol).method === "item/tool/requestUserInput" && payload.isBlocking === false),
        ...(typeof payload.autoResolutionMs === "number" || payload.autoResolutionMs === null ? { autoResolutionMs: payload.autoResolutionMs } : {}),
        ...(typeof payload.turnId === "string" || payload.turnId === null ? { turnId: payload.turnId } : {}),
      };
      this.upsertEntity("attention", id, event.revision, attention, event.seq);
      const previous = this.entity<RuntimeSession>("session", conversationId) ?? baseSession(conversationId, {}, 0);
      const attentionIds = previous.attentionIds.includes(id) ? previous.attentionIds : [...previous.attentionIds, id];
      this.upsertEntity("session", conversationId, event.revision, { ...previous, revision: event.revision, attentionIds }, event.seq);
      return;
    }
    if (event.kind === "attention-resolved") {
      /* Engine-host projections historically carried the attention id only as
         `id` (#765); without this fallback those resolutions matched no
         entity and the attention stayed open in every later snapshot. */
      const id = typeof payload.attentionId === "string" ? payload.attentionId
        : typeof payload.id === "string" ? payload.id
        : scope.id;
      const attention = this.entity<RuntimeAttention>("attention", id);
      if (attention) {
        const state = payload.state === "expired-confirmed" || payload.state === "cancelled" || payload.state === "resolution-unknown" ? payload.state : "resolved";
        this.upsertEntity("attention", id, event.revision, { ...attention, state, unowned: false, ...(payload.codexReceipt ? { codexReceipt: payload.codexReceipt } : {}) }, event.seq);
        const session = this.entity<RuntimeSession>("session", attention.conversationId);
        if (session) this.upsertEntity("session", attention.conversationId, event.revision, { ...session, revision: event.revision, attentionIds: session.attentionIds.filter((item) => item !== id) }, event.seq);
      }
      return;
    }
    if (event.kind === "receipt") {
      const operationId = typeof payload.operationId === "string" ? payload.operationId : scope.id;
      const receipt = { ...payload, operationId, revision: event.revision } as unknown as RuntimeOperationReceipt;
      this.upsertEntity("operation", operationId, event.revision, receipt, event.seq);
      if (typeof receipt.conversationId === "string") {
        const session = this.entity<RuntimeSession>("session", receipt.conversationId);
        if (session) {
          const recentReceipts = visibleReceipts([
            receipt,
            ...session.recentReceipts.filter((item) => item.operationId !== operationId),
          ]).slice(0, 8);
          this.upsertEntity("session", receipt.conversationId, session.revision, { ...session, recentReceipts }, event.seq);
        }
      }
      return;
    }
    if (event.kind === "edge.created") {
      const id = typeof payload.id === "string" ? payload.id : scope.id;
      const edge: RuntimeEdge = {
        id,
        kind: typeof payload.kind === "string" ? payload.kind : typeof payload.edge === "string" ? payload.edge : "viewer_spawn",
        parentConversationId: typeof payload.parentConversationId === "string" ? payload.parentConversationId : "",
        childConversationId: typeof payload.childConversationId === "string" ? payload.childConversationId : "",
        createdByOperationId: typeof payload.createdByOperationId === "string" ? payload.createdByOperationId : typeof payload.operationId === "string" ? payload.operationId : null,
        revision: event.revision,
        createdAt: typeof payload.createdAt === "string" ? payload.createdAt : event.recorded_at,
      };
      this.upsertEntity("edge", id, event.revision, edge, event.seq);
      return;
    }
    if (event.kind === "flow.state" || event.kind === "workflow.state" || event.kind === "task.state") {
      const kind = event.kind.split(".")[0]!;
      const value = record(payload.value ?? payload);
      const id = typeof value.id === "string" ? value.id : scope.id;
      this.upsertEntity(kind, id, event.revision, { ...value, id }, event.seq);
      return;
    }
    if (event.kind === "files.revision") {
      const revision = payload.filesRevision;
      const current = Number(this.meta("files_revision"));
      if (typeof revision === "number" && Number.isInteger(revision) && revision > current) this.metaSet("files_revision", String(revision));
      return;
    }
    if (event.kind === "reconcile.drift") {
      const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : scope.id;
      const session = this.entity<RuntimeSession>("session", conversationId);
      if (session) this.upsertEntity("session", conversationId, event.revision, { ...session, revision: event.revision, drift: payload as unknown as RuntimeSession["drift"] }, event.seq);
      return;
    }
    if (event.kind === "deployment.state") {
      const status = payload as unknown as ViewerDeploymentStatus;
      this.upsertEntity("deployment", scope.id, event.revision, status, event.seq);
      return;
    }
    if (scope.type === "session") {
      // Informational events (including limits) still consume a session revision.
      // Keep snapshot heads aligned with snapshotSeq so the next event is contiguous.
      const previous = this.entity<RuntimeSession>("session", scope.id) ?? baseSession(scope.id, {}, 0);
      this.upsertEntity("session", scope.id, event.revision, { ...previous, revision: event.revision }, event.seq);
    }
  }

  private entity<T>(kind: string, id: string, handoff = true): T | null {
    if (kind === "session" && handoff) return this.sessionWithHandoff(id) as T | null;
    const row = this.db.query<{ state_json: string }, [string, string]>("SELECT state_json FROM entities WHERE kind = ? AND id = ?").get(kind, id);
    return row ? JSON.parse(row.state_json) as T : null;
  }

  /** The journal's own session reads see the whole session: an ended turn's
      body, kept apart from the row, comes back as its liveTurn. The row and
      its handoff come from one statement, so they share one read snapshot even
      outside a transaction: a peer that starts the next turn moves the body
      back into the row and drops the handoff in one commit, and a reader sees
      either side of it, never the row before and the handoff after. */
  private sessionWithHandoff(id: string): RuntimeSession | null {
    const row = this.db.query<{ state_json: string; live_turn_json: string | null }, [string]>(
      `SELECT entities.state_json, session_live_handoffs.live_turn_json FROM entities
        LEFT JOIN session_live_handoffs ON session_live_handoffs.id = entities.id
        WHERE entities.kind = 'session' AND entities.id = ?`,
    ).get(id);
    if (!row) return null;
    const session = JSON.parse(row.state_json) as RuntimeSession;
    if (session.liveTurn || row.live_turn_json === null) return session;
    return { ...session, liveTurn: JSON.parse(row.live_turn_json) as RuntimeSession["liveTurn"] };
  }

  /** A session row stores a live-turn body only while its turn is open (#3803).
      Every session writer reads through entity(), so the value written is the
      whole session and the handoff row always matches it. */
  private storedSession(id: string, session: RuntimeSession): RuntimeSession {
    if (!liveTurnStillOpen(session.turn) && session.liveTurn) {
      this.db.query("INSERT INTO session_live_handoffs(id, live_turn_json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET live_turn_json = excluded.live_turn_json WHERE live_turn_json <> excluded.live_turn_json")
        .run(id, stableJson(session.liveTurn));
      // A null keeps the key where a body was, so presentation keeps its order.
      return { ...session, liveTurn: null };
    }
    this.db.query("DELETE FROM session_live_handoffs WHERE id = ?").run(id);
    return session;
  }

  private entityValues<T>(kind: string): T[] {
    if (!this.readingSnapshot) return this.db.query<{ state_json: string }, [string]>("SELECT state_json FROM entities WHERE kind = ? ORDER BY id").all(kind)
      .map(row => JSON.parse(row.state_json) as T);
    return this.db.query<{ id: string; stamp: number }, [string]>("SELECT id, checkpoint_seq AS stamp FROM entities WHERE kind = ? ORDER BY id").all(kind)
      .map(row => this.snapshotEntity<T>(kind, row.id, row.stamp));
  }

  private prepareEntityReads(): void {
    if (!this.entityReadTriggers) {
      this.db.exec("CREATE TEMP TABLE snapshot_entity_keys (key TEXT PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL)");
      this.db.exec("CREATE INDEX temp.snapshot_entity_identity ON snapshot_entity_keys(kind,id)");
      this.db.exec("CREATE TEMP TABLE snapshot_entity_invalidations (key TEXT PRIMARY KEY)");
      for (const action of ["INSERT", "UPDATE", "DELETE"]) {
        const row = action === "DELETE" ? "old" : "new";
        // An outer upsert's conflict policy also governs trigger statements.
        // Avoid a duplicate before inserting instead of relying on OR IGNORE.
        const invalidate = (source: string) => `INSERT INTO snapshot_entity_invalidations SELECT key FROM snapshot_entity_keys AS cached
          WHERE kind=${source}.kind AND id=${source}.id AND NOT EXISTS (SELECT 1 FROM snapshot_entity_invalidations AS dirty WHERE dirty.key=cached.key);`;
        this.db.exec(`CREATE TEMP TRIGGER snapshot_entity_${action.toLowerCase()} AFTER ${action} ON main.entities
          BEGIN ${invalidate(row)} ${action === "UPDATE" ? invalidate("old") : ""} END`);
      }
      this.entityReadTriggers = true;
    }
    /* A peer commit no longer clears the cache (#3803). The ticks read here
       come from the same read transaction as the rows, and every write from
       any connection moves its row's tick, so an unrelated commit (the vacuum
       child's last_vacuum_at write) re-reads nothing and a peer's write
       re-reads only the rows it touched, whatever it did to revision or
       checkpoint_seq. */
    const ticks = this.db.query<{ kind: string; id: string; tick: number }, [number]>(
      "SELECT kind, id, tick FROM entity_write_ticks WHERE tick > ? ORDER BY tick",
    );
    if (this.entityWriteTick === null) {
      // Nothing is cached yet: start from the newest tick.
      this.entityWriteTick = this.db.query<{ tick: number | null }, []>("SELECT MAX(tick) AS tick FROM entity_write_ticks").get()!.tick ?? 0;
    } else {
      const cachedKeys = this.db.query<{ key: string }, [string, string]>("SELECT key FROM snapshot_entity_keys WHERE kind = ? AND id = ?");
      for (const { kind, id, tick } of ticks.all(this.entityWriteTick)) {
        for (const { key } of cachedKeys.all(kind, id)) this.evictEntityRead(key);
        this.entityWriteTick = tick;
      }
    }
    for (const { key } of this.db.query<{ key: string }, []>("SELECT key FROM snapshot_entity_invalidations").all()) this.evictEntityRead(key);
    this.entityReadMaintenanceChanges += this.db.run("DELETE FROM snapshot_entity_invalidations").changes;
  }

  private clearEntityReads(): void {
    this.entityReads.clear(); this.entityReadBytes = 0;
    this.entityReadMaintenanceChanges += this.db.run("DELETE FROM snapshot_entity_keys").changes;
    this.entityReadMaintenanceChanges += this.db.run("DELETE FROM snapshot_entity_invalidations").changes;
  }

  private evictEntityRead(key: string): void {
    const cached = this.entityReads.get(key);
    if (cached) { this.entityReadBytes -= cached.bytes; this.entityReads.delete(key); }
    this.entityReadMaintenanceChanges += this.db.query("DELETE FROM snapshot_entity_keys WHERE key=?").run(key).changes;
    this.entityReadMaintenanceChanges += this.db.query("DELETE FROM snapshot_entity_invalidations WHERE key=?").run(key).changes;
  }

  /** `stamp` is the row's checkpoint_seq read under the same snapshot. */
  private snapshotEntity<T>(kind: string, id: string, stamp: number, summary = false, sessionPresentation = false): T {
    const key = JSON.stringify([kind, id, sessionPresentation ? summary ? "session-summary" : "session-full" : "full"]);
    const cached = this.entityReads.get(key);
    if (cached?.stamp === stamp) {
      this.entityReads.delete(key); this.entityReads.set(key, cached);
      return (this.detachedSnapshot ? structuredClone(cached.value) : cached.value) as T;
    }
    if (cached) this.evictEntityRead(key);
    const projection = summary ? `json_set(state_json,
      '$.voiceDeliveries', json(COALESCE((SELECT json_group_array(json_set(delivery.value,
        '$.responses', json(COALESCE((SELECT json_group_array(json_set(response.value, '$.text', ''))
          FROM json_each(delivery.value, '$.responses') AS response), '[]'))))
        FROM json_each(state_json, '$.voiceDeliveries') AS delivery), '[]')),
      '$.voiceDeliverySnapshotRevision', json_extract(state_json, '$.revision'))` : "state_json";
    const row = this.db.query<{ state_json: string }, [string, string]>(`SELECT ${projection} AS state_json FROM entities WHERE kind = ? AND id = ?`).get(kind, id)!;
    this.snapshotProjectionReads++;
    const parsed = JSON.parse(row.state_json) as T;
    // Keep the public session projection, so stale live text that presentation
    // removes never takes space in the retained cache. Durable readers keep
    // the separate full entity variant.
    const value = sessionPresentation && (parsed as RuntimeSession).turn !== "running"
      ? { ...(parsed as RuntimeSession), liveTurn: null } as T : parsed;
    const bytes = sessionPresentation ? Buffer.byteLength(JSON.stringify(value)) : Buffer.byteLength(row.state_json);
    if (bytes <= RUNTIME_ENTITY_READ_ADMISSION_BYTES) {
      while (this.entityReads.size >= RUNTIME_ENTITY_READ_CACHE_ENTRIES || this.entityReadBytes + bytes > RUNTIME_ENTITY_READ_CACHE_BYTES) {
        const oldest = this.entityReads.keys().next().value!;
        this.evictEntityRead(oldest);
        this.snapshotEntityEvictions++;
      }
      this.entityReads.set(key, { value, bytes, stamp }); this.entityReadBytes += bytes;
      this.entityReadMaintenanceChanges += this.db.query("INSERT OR REPLACE INTO snapshot_entity_keys(key,kind,id) VALUES (?,?,?)").run(key,kind,id).changes;
      return this.detachedSnapshot ? structuredClone(value) : value;
    }
    return value;
  }

  private snapshotSessionValues(voiceBodiesFor?: readonly string[], workspaceIds?: string): RuntimeSession[] {
    // SQLite removes the heavy bodies before they cross into JS. The original
    // entity, receipts, tombstones and full snapshot API remain unchanged.
    // The stamp comes from the compact metadata row once it is ready, so
    // checking it never walks a large body's overflow pages.
    const stamp = this.sessionHostMetadata.ready ? "metadata.checkpoint_seq" : "entities.checkpoint_seq";
    const rows = workspaceIds === undefined
      ? this.snapshotSessionRows<{ id: string; stamp: number }>(`entities.id AS id, ${stamp} AS stamp`, [])
      : this.db.query<{ id: string; stamp: number }, [string]>(
        "SELECT id, checkpoint_seq AS stamp FROM entities WHERE kind = 'session' AND id IN (SELECT value FROM json_each(?))",
      ).all(workspaceIds);
    return rows
      .map(row => this.snapshotEntity<RuntimeSession>("session", row.id, row.stamp,
        voiceBodiesFor !== undefined && row.id !== (voiceBodiesFor[0] ?? ""), true))
      .sort((left, right) => left.conversationId.localeCompare(right.conversationId));
  }

  /** Every snapshot scope uses the same selected identities. Apply a requested
      subset after the inactive LIMIT so old inactive rows remain absent. */
  private snapshotSessionRows<Row extends object = { state_json: string }>(projection: string, parameters: (string | number)[], conversationIds?: readonly string[]): Row[] {
    if (conversationIds?.length === 0) return [];
    const active = this.sessionHostMetadata.ready
      ? SESSION_HOST_ACTIVE_FROM
      : `FROM entities WHERE kind = 'session' AND
          (json_extract(state_json, '$.host') IS NULL OR json_extract(state_json, '$.host') NOT IN ('dead', 'unhosted')) ORDER BY id`;
    const inactive = this.sessionHostMetadata.ready
      ? SESSION_HOST_INACTIVE_FROM
      : `FROM entities WHERE kind = 'session' AND json_extract(state_json, '$.host') IN ('dead', 'unhosted')
          ORDER BY checkpoint_seq DESC, id DESC LIMIT ?`;
    // Population reads keep the direct query shape: an extra selected-ID join
    // adds work without narrowing their output.
    if (conversationIds === undefined) {
      return [
        ...this.db.query<Row, (string | number)[]>(`SELECT ${projection} ${active}`).all(...parameters),
        ...this.db.query<Row, (string | number)[]>(`SELECT ${projection} ${inactive}`)
          .all(...parameters, RUNTIME_SNAPSHOT_INACTIVE_SESSION_LIMIT),
      ];
    }
    return this.db.query<Row, (string | number)[]>(`
      WITH selected AS (SELECT id FROM (SELECT entities.id ${active}) UNION ALL SELECT id FROM (SELECT entities.id ${inactive}))
      SELECT ${projection} FROM selected
      CROSS JOIN entities ON entities.kind = 'session' AND entities.id = selected.id
      WHERE json_extract(entities.state_json, '$.conversationId') IN (${conversationIds.map(() => "?").join(",")})
    `).all(RUNTIME_SNAPSHOT_INACTIVE_SESSION_LIMIT, ...parameters, ...conversationIds);
  }

  private snapshotEdgeValues(now: number): RuntimeEdge[] {
    const rows = this.sessionHostMetadata.ready
      ? this.db.query<{ id: string; last_changed_at: number | null }, []>(SESSION_HOST_TERMINAL).all()
      : this.db.query<{
      id: string;
      last_changed_at: number | null;
    }, [string, string, string]>(`
      SELECT session.id, session.updated_at AS last_changed_at
      FROM entities AS session
      WHERE session.kind = ?
        AND json_extract(session.state_json, '$.host') IN (?, ?)
    `).all("session", "dead", "unhosted");
    const terminalSessions = new Map(rows.map(row => [row.id, row.last_changed_at]));

    return this.entityValues<RuntimeEdge>("edge").filter((edge) => {
      if (!terminalSessions.has(edge.childConversationId)) return true;
      const lastChangedAt = terminalSessions.get(edge.childConversationId);
      return lastChangedAt === null
        || lastChangedAt === undefined
        || now <= lastChangedAt + RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS;
    });
  }

  private snapshotEdgeExpiry(now: number): number | null {
    if (this.sessionHostMetadata.ready) {
      return this.db.query<{ expires_at: number | null }, [number, number, number]>(this.edgeChildIndexed ? SESSION_HOST_EXPIRY : SESSION_HOST_EXPIRY_BY_EDGE).get(
        RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS, RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS, now,
      )?.expires_at ?? null;
    }
    return this.db.query<{ expires_at: number | null }, [number, string, string, number, number]>(`
      SELECT MIN(session.updated_at + ? + 1) AS expires_at
      FROM entities AS edge
      JOIN entities AS session
        ON session.kind = 'session'
        AND session.id = json_extract(edge.state_json, '$.childConversationId')
      WHERE edge.kind = 'edge'
        AND json_extract(session.state_json, '$.host') IN (?, ?)
        AND session.updated_at + ? >= ?
    `).get(
      RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS,
      "dead",
      "unhosted",
      RUNTIME_SNAPSHOT_STALE_EDGE_RETENTION_MS,
      now,
    )?.expires_at ?? null;
  }

  private snapshotDeploymentValues(): ViewerDeploymentStatus[] {
    const nonTerminal = this.db.query<{ state_json: string }, [string]>(`
      SELECT state_json
      FROM entities
      WHERE kind = ?
        AND COALESCE(json_extract(state_json, '$.terminal'), 0) != 1
    `).all("deployment");
    const terminal = this.db.query<{ state_json: string }, [string, number]>(`
      SELECT state_json
      FROM entities
      WHERE kind = ?
        AND json_extract(state_json, '$.terminal') = 1
      ORDER BY checkpoint_seq DESC, id DESC
      LIMIT ?
    `).all("deployment", RUNTIME_SNAPSHOT_TERMINAL_DEPLOYMENT_LIMIT);
    return [...nonTerminal, ...terminal]
      .map((row) => JSON.parse(row.state_json) as ViewerDeploymentStatus)
      .sort((left, right) => left.deploymentId.localeCompare(right.deploymentId));
  }

  private recentEntityValues<T>(kind: string, limit: number): T[] {
    return this.db.query<{ state_json: string }, [string, number]>("SELECT state_json FROM entities WHERE kind = ? ORDER BY checkpoint_seq DESC LIMIT ?")
      .all(kind, limit)
      .map((row) => JSON.parse(row.state_json) as T);
  }

  private scopedValues<T>(kind: string): Array<{ revision: number; value: T }> {
    return this.db.query<{ id: string; revision: number; stamp: number }, [string]>("SELECT id, revision, checkpoint_seq AS stamp FROM entities WHERE kind = ? ORDER BY id").all(kind)
      .map(row => ({ revision: row.revision, value: this.snapshotEntity<T>(kind, row.id, row.stamp) }));
  }

  private upsertEntity(kind: string, id: string, revision: number, value: unknown, seq: number): void {
    if (kind === "session") {
      const incoming = value as RuntimeSession;
      // Every session writer reaches this row through here. Positive turn
      // evidence, from the stored row or from this write, is persisted as
      // nativeTurnSeen so that no later projection (failure, host dead, turn
      // idle) and no compaction can turn it back into absence.
      const sticky = sessionHasPositiveTurnEvidence(incoming)
        || sessionHasPositiveTurnEvidence(this.entity<RuntimeSession>("session", id, false));
      value = this.storedSession(id, sticky ? { ...incoming, nativeTurnSeen: true } : incoming);
    }
    this.db.query(`
      INSERT INTO entities(kind, id, revision, state_json, checkpoint_seq, updated_at)
      VALUES (?, ?, ?, ?, ?, (SELECT created_at FROM events WHERE seq = ?))
      ON CONFLICT(kind, id) DO UPDATE SET
        revision = excluded.revision,
        state_json = excluded.state_json,
        checkpoint_seq = excluded.checkpoint_seq,
        updated_at = excluded.updated_at
    `).run(kind, id, revision, stableJson(value), seq, seq);
  }

  private insertEffect(effect: RuntimeEffect, seq: number): void {
    if (!effect.id || !effect.kind) throw new Error("runtime effect is invalid");
    this.db.query("INSERT INTO outbox(id, kind, payload_json, event_seq, state) VALUES (?, ?, ?, ?, 'pending') ON CONFLICT(id) DO NOTHING").run(effect.id, effect.kind, stableJson(effect.payload), seq);
  }

  private encryptSecret(value: unknown): EncryptedSecret {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.secretKey, iv);
    const ciphertext = Buffer.concat([cipher.update(stableJson(value), "utf8"), cipher.final()]);
    return {
      __runtimeEncrypted: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  }

  private decryptSecret(value: unknown): unknown {
    const encrypted = record(value) as Partial<EncryptedSecret>;
    if (encrypted.__runtimeEncrypted !== 1 || typeof encrypted.iv !== "string" || typeof encrypted.tag !== "string" || typeof encrypted.ciphertext !== "string") {
      throw new RuntimeJournalFault("runtime operation secret is invalid");
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.secretKey, Buffer.from(encrypted.iv, "base64"));
      decipher.setAuthTag(Buffer.from(encrypted.tag, "base64"));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, "base64")), decipher.final()]).toString("utf8");
      return JSON.parse(plaintext) as unknown;
    } catch {
      throw new RuntimeJournalFault("runtime operation secret cannot be decrypted");
    }
  }

  private compactIfNeeded(): void { this.compact(this.maxEvents); }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private *verify(): Generator<void> {
    try {
      const tables = ["journal_meta", "events", "scope_revisions", "projections", "entities", "outbox", "operations", "delivery_operation_actions", "native_queue_entries", "native_queue_operation_holds", "consumer_checkpoints", "consumer_cursors", "viewer_deployments"];
      this.startupProgress("integrity-check", 0, tables.length);
      for (const [index, table] of tables.entries()) {
        const check = this.db.query<{ quick_check: string }, []>(`PRAGMA quick_check(${table})`).get();
        if (check?.quick_check !== "ok") throw new RuntimeJournalFault(`runtime journal SQLite check failed: ${table}`);
        if (index === tables.length - 1) this.startupProgress("integrity-check", tables.length, tables.length);
        yield;
      }
      let previous = this.meta("anchor_hash");
      let expected = Number(this.meta("anchor_seq")) + 1;
      const first = expected;
      const total = Number(this.meta("seq")) - first + 1;
      this.startupProgress("hash-chain", 0, total);
      const query = this.db.query<EventRow, [number]>("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT 4096");
      let batches = 0;
      // Read the actual first row, including any wrongly retained rows at or
      // below the anchor. Starting at the anchor would hide that corruption.
      let rows = this.db.query<EventRow, []>("SELECT * FROM events ORDER BY seq LIMIT 4096").all();
      for (;;) {
        if (!rows.length) break;
        for (const row of rows) {
          if (row.seq !== expected || row.prev_hash !== previous || row.hash !== recordHash(previous, row)) throw new RuntimeJournalFault("runtime journal hash chain is corrupt");
          previous = row.hash;
          expected += 1;
        }
        if (++batches % 32 === 0) this.startupProgress("hash-chain", expected - first, total);
        yield;
        rows = query.all(expected - 1);
      }
      if (previous !== this.meta("hash") || Number(this.meta("seq")) !== expected - 1) throw new RuntimeJournalFault("runtime journal tail is corrupt");
      this.startupProgress("hash-chain", total, total);
    } catch (error) {
      this.fault = error instanceof Error ? error.message : "runtime journal verification failed";
      this.metaSet("health", "read_only_fault");
    }
  }

  private assertHealthy(): void {
    if (this.fault) throw new RuntimeJournalFault(`runtime journal is read-only: ${this.fault}`);
  }

  private migrateOperationIdempotencyScope(): void {
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(operations)").all().map((row) => row.name));
    const legacyTableExists = () => Boolean(this.db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations_global_idempotency'",
    ).get());
    if (columns.has("conversation_id") && !legacyTableExists()) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!columns.has("conversation_id")) {
        this.db.exec("ALTER TABLE operations RENAME TO operations_global_idempotency");
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS operations (
          operation_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
          request_hash TEXT NOT NULL, request_json TEXT NOT NULL,
          receipt_json TEXT NOT NULL, event_seq INTEGER NOT NULL, orphaned_since INTEGER,
          UNIQUE(conversation_id, idempotency_key)
        );
      `);
      if (legacyTableExists()) {
        this.db.exec(`
          INSERT OR IGNORE INTO operations(operation_id, conversation_id, idempotency_key, request_hash, request_json, receipt_json, event_seq)
          SELECT operation_id,
            COALESCE(json_extract(request_json, '$.conversationId'), json_extract(receipt_json, '$.conversationId'), ''),
            idempotency_key, request_hash, request_json, receipt_json, event_seq
          FROM operations_global_idempotency;
        `);
        const conflict = this.db.query<{ operation_id: string }, []>(`
          SELECT legacy.operation_id
          FROM operations_global_idempotency AS legacy
          LEFT JOIN operations AS scoped
            ON scoped.operation_id = legacy.operation_id
            AND scoped.conversation_id = COALESCE(
              json_extract(legacy.request_json, '$.conversationId'),
              json_extract(legacy.receipt_json, '$.conversationId'),
              ''
            )
            AND scoped.idempotency_key = legacy.idempotency_key
            AND scoped.request_hash = legacy.request_hash
            AND scoped.request_json = legacy.request_json
            AND scoped.receipt_json = legacy.receipt_json
            AND scoped.event_seq = legacy.event_seq
          WHERE scoped.operation_id IS NULL
          LIMIT 1
        `).get();
        if (conflict) throw new Error(`legacy runtime operation conflicts with scoped migration: ${conflict.operation_id}`);
        this.db.exec("DROP TABLE operations_global_idempotency");
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private migrateOperationOrphanedSince(): void {
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(operations)").all().map((row) => row.name));
    if (!columns.has("orphaned_since")) this.db.exec("ALTER TABLE operations ADD COLUMN orphaned_since INTEGER");
  }

  /** #1612. Null on every existing row, which reads as "owed nothing": a
      journal written before this column keeps exactly its previous retention,
      and only transitions that ask for projection retention set it. */
  private migrateOperationProjectionPending(): void {
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(operations)").all().map((row) => row.name));
    if (!columns.has("projection_pending")) this.db.exec("ALTER TABLE operations ADD COLUMN projection_pending INTEGER");
  }

  private migrateLegacyEvents(): void {
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(events)").all().map((row) => row.name));
    const additions: Array<[string, string]> = [
      ["event_id", "TEXT"], ["occurred_at", "TEXT"], ["recorded_at", "TEXT"], ["producer_kind", "TEXT"],
      ["producer_account_id", "TEXT"], ["producer_host_epoch", "INTEGER"], ["causation_id", "TEXT"], ["correlation_id", "TEXT"],
    ];
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
    }
    for (const backfill of [
      "event_id = 'evt_legacy_' || seq WHERE event_id IS NULL",
      "occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at / 1000.0, 'unixepoch') WHERE occurred_at IS NULL",
      "recorded_at = occurred_at WHERE recorded_at IS NULL",
      "producer_kind = 'viewer-compat' WHERE producer_kind IS NULL",
      "causation_id = operation_id WHERE causation_id IS NULL AND operation_id IS NOT NULL",
    ]) this.db.exec(`UPDATE events SET ${backfill}`);
  }

  private migrateEntityUpdatedAt(): void {
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(entities)").all().map((row) => row.name));
    if (!columns.has("updated_at")) this.db.exec("ALTER TABLE entities ADD COLUMN updated_at INTEGER");
    this.db.query(`
      UPDATE entities
      SET updated_at = COALESCE(
        (SELECT created_at FROM events WHERE events.seq = entities.checkpoint_seq),
        ?
      )
      WHERE updated_at IS NULL
    `).run(this.now());
  }

  private meta(key: string): string {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM journal_meta WHERE key = ?").get(key);
    if (!row) throw new RuntimeJournalFault(`runtime journal metadata is missing: ${key}`);
    return row.value;
  }

  private metaOr(key: string, fallback: string): string {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM journal_meta WHERE key = ?").get(key)?.value ?? fallback;
  }

  private metaSetDefault(key: string, value: string): void { this.db.query("INSERT INTO journal_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(key, value); }
  private metaSet(key: string, value: string): void { this.db.query("INSERT INTO journal_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value); }
}

function presentSession(stored: JournalSession): RuntimeSession {
  // Custody and ordered writer observations are private to the journal.
  const { nativeTurnSeen: _custody, handoffWriterWorkV2: _handoff, ...session } = stored;
  void _custody;
  void _handoff;
  return {
    ...session,
    liveTurn: session.turn === "running" ? normalizeRuntimeLiveTurn(session.liveTurn) : null,
    recentReceipts: visibleReceipts(session.recentReceipts).map(runtimePresentationReceipt),
  };
}
