import fs from "node:fs";
import type { DeliveryProgressRecord } from "./deliveryProgress";
import type { Database } from "bun:sqlite";
import type { HeldDelivery } from "@/lib/accounts/migration/contracts";
import { deliveryRequestDigest, type DeliveryOperationOwner } from "@/lib/agent/registry";
import { defaultRegistrySqliteFilename, resolveRegistryBackend } from "@/lib/agent/registryBackendIdentity";
import { pristineJournalAdmission, type RuntimeOperationReceipt, type RuntimeSendCommand } from "./contracts";
import { runtimeJournalPath } from "./deploymentLedger";
import { canonicalNativeQueueProof, handOffRequestText, type NativeQueueRecord } from "./nativeQueueContracts";
import { sameMessageOrigin } from "./messageOrigin";
import type { RefusalProof } from "./operatorMessageState";
import { SEND_LOST_REASON } from "./sendSettlement";
import { structuredContentDigest } from "./structuredContent";

interface JournalFacts {
  status?: "delivering";
  refusal?: RefusalProof;
  /** False means an entry exists, with no proof for this dispatch. */
  nativeArrival?: boolean;
  closed?: true;
  conflict?: true;
}

function readOnly(filename: string): Database {
  const sqlite = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  const db = new sqlite.Database(filename, { readonly: true, create: false });
  db.exec("PRAGMA busy_timeout = 0");
  return db;
}

function nativeArrival(db: Database, owner: DeliveryOperationOwner, digest: string): boolean | undefined {
  const id = owner.command.operationId;
  const row = db.query<{ state_json: string }, [string, string]>(
    "SELECT state_json FROM native_queue_entries WHERE entry_id = ? AND conversation_id = ?"
  ).get(id, owner.runtimeConversationId);
  if (!row) return undefined;
  const entry: NativeQueueRecord = JSON.parse(row.state_json);
  return exactNativeInput(entry, id, owner.runtimeConversationId, owner.targetGenerationId, digest)
    && sameMessageOrigin(entry.versions.find(v => v.operationId === id)?.origin, owner.command.origin);
}

function exactNativeInput(entry: NativeQueueRecord, id: string, conversation: string, thread: string | null | undefined, digest: string) {
  const proof = canonicalNativeQueueProof(entry.proof);
  const version = entry.versions.find(v => v.revision === proof?.revision);
  return !!proof && entry.state === "delivered" && entry.entryId === id && entry.conversationId === conversation
    && proof.threadId === thread && entry.binding.threadId === proof.threadId
    && entry.clientUserMessageId === id && proof.clientUserMessageId === id
    && entry.dispatchedRevision === proof.revision && entry.dispatchedTurnId === proof.turnId
    && version?.operationId === id && version.contentDigest === digest
    && structuredContentDigest(version) === digest && JSON.stringify(version.input) === JSON.stringify(proof.input);
}

/** Older watchdogs called a native add delivered at queue acceptance. The
 * entry survives operation compaction and identifies exactly which version
 * Codex consumed. A busy or malformed journal cannot clear this check. */
export function progressArrivalAllowed(record: DeliveryProgressRecord, db?: Database | null): boolean {
  if (db === null) return !fs.existsSync(runtimeJournalPath());
  if (!db) return withJournal(journal => progressArrivalAllowed(record, journal));
  try {
    const row = db.query<{ conversation_id: string; state_json: string }, [string]>(
      "SELECT conversation_id, state_json FROM native_queue_entries WHERE entry_id = ?"
    ).get(record.operationId);
    const operation = db.query<{ receipt_json: string }, [string]>(
      "SELECT receipt_json FROM operations WHERE operation_id = ?"
    ).get(record.operationId);
    if (operation) {
      const receipt: RuntimeOperationReceipt = JSON.parse(operation.receipt_json);
      if (receipt.operationId !== record.operationId || receipt.conversationId !== record.conversationId
        || (record.originalKey && receipt.idempotencyKey !== record.originalKey)
        || (receipt.kind !== record.kind && !(row && receipt.kind === "native-queue" && record.kind === "send"))
        || (!row && receipt.nativeQueue) || ["applied", "rejected", "failed"].includes(receipt.status)) return false;
    }
    if (!row) return true;
    if (row.conversation_id !== record.conversationId) return false;
    const entry: NativeQueueRecord = JSON.parse(row.state_json);
    const original = entry.versions.find(v => v.revision === 1 && v.operationId === record.operationId);
    return record.kind === "send" && !!original && entry.dispatchedRevision === original.revision
      && exactNativeInput(entry, record.operationId, record.conversationId, entry.binding.threadId, original.contentDigest);
  } catch { return false; }
}

// The compatibility reader supplies zero for a missing counter. Only an explicit
// counter on the primary record can witness the settlement writer winning the claim.
function unclaimed(filename: string, held: HeldDelivery): boolean {
  const backend = resolveRegistryBackend(filename);
  if (backend.mode !== "sqlite" || backend.pendingJsonImport) return false;
  const db = readOnly(backend.sqliteFilename ?? defaultRegistrySqliteFilename(filename));
  try {
    const row = db.query<{ value_json: string }, [string]>(
      "SELECT value_json FROM registry_records WHERE collection = 'heldDeliveries' AND row_key = ?"
    ).get(held.id);
    if (!row) return false;
    const raw: HeldDelivery = JSON.parse(row.value_json);
    return Number.isSafeInteger(raw.admissionSeq) && raw.admissionSeq === held.admissionSeq && raw.attempts === 0 && raw.state === "failed" && raw.error === SEND_LOST_REASON
      && raw.id === held.id && raw.command.operationId === held.command.operationId
      && raw.requestDigest === held.requestDigest && raw.createdAt === held.createdAt;
  } finally { db.close(); }
}

interface JournalRow {
  request_json: string;
  receipt_json: string;
  effect: string | null;
  initial: string | null;
}

function withJournal<T>(read: (db: Database | null) => T): T {
  let db: Database | undefined;
  try {
    try {
      db = readOnly(runtimeJournalPath());
      db.exec("BEGIN");
    } catch { return read(null); }
    return read(db);
  } finally { db?.close(); }
}

/** One read transaction per batch. Only the runtime's actual admission event
 * and closed effect can establish a pristine journal fence. */
export function withOperatorJournal<T>(filename: string, read: (facts: (owner: DeliveryOperationOwner, held?: HeldDelivery) => JournalFacts, db: Database | null) => T): T {
  return withJournal(journal => {
    if (!journal) return read(() => ({}), null);
    return read((owner, held) => {
      try {
        const id = owner.command.operationId;
        const row = journal.query<JournalRow, [string]>(`
          SELECT o.request_json, o.receipt_json, b.state AS effect, e.payload_json AS initial
          FROM operations o LEFT JOIN outbox b ON b.id = 'effect:' || o.operation_id
          LEFT JOIN events e ON e.seq = b.event_seq AND e.operation_id = o.operation_id
            AND e.kind = 'receipt' AND e.revision = 1 AND e.producer_kind = 'viewer-command'
          WHERE o.operation_id = ?
        `).get(id);
        const queue = owner.command.kind === "send" && owner.command.policy === "queue";
        if (!row) {
          if (queue && owner.contentDigest) {
            const arrival = nativeArrival(journal, owner, owner.contentDigest);
            if (arrival !== undefined) return { nativeArrival: arrival };
          }
          if (held?.attempts === 0 && held.state === "failed" && held.error === SEND_LOST_REASON
            && owner.terminalReason === SEND_LOST_REASON && owner.terminalDisposition === "lost"
            && unclaimed(filename, held)) return { refusal: "reservation-fence" };
          return {};
        }
        const receipt: RuntimeOperationReceipt = JSON.parse(row.receipt_json);
        const request: RuntimeSendCommand = JSON.parse(row.request_json);
        const digest = structuredContentDigest({ text: request.text, images: request.images ?? [] });
        // Direct adds bind the full parsed command in requestDigest. Their
        // owner has no contentDigest, so validate the journal's command first.
        const payloadMatches = owner.directAdmission
          ? deliveryRequestDigest(owner.conversationId, handOffRequestText(JSON.parse(row.request_json)), owner.command) === owner.requestDigest
          : digest === owner.contentDigest && request.turnId === owner.command.turnId
            && (request.kind === "inject" || request.policy === owner.command.policy);
        const kind = owner.directAdmission ? "native-queue" : owner.command.kind;
        if (receipt.operationId !== id || receipt.conversationId !== owner.runtimeConversationId
          || receipt.kind !== kind || request.kind !== kind || request.conversationId !== receipt.conversationId
          || receipt.idempotencyKey !== request.idempotencyKey
          || (!owner.retryOfOperationId && owner.clientMessageId && owner.clientMessageId !== receipt.idempotencyKey)
          || (receipt.retryOfOperationId ?? null) !== owner.retryOfOperationId
          || (request.contentDigest && request.contentDigest !== digest) || !payloadMatches) return { conflict: true };
        if (queue) {
          const arrival = nativeArrival(journal, owner, digest);
          if (arrival !== undefined || receipt.nativeQueue) {
            if (receipt.status === "rejected") return { conflict: true };
            if (arrival) return { nativeArrival: true };
            // Even a matching rollout marker cannot identify the dispatched
            // version of an editable native entry.
            return ["failed", "delivered", "uncertain"].includes(receipt.status)
              ? { nativeArrival: false, closed: true } : { nativeArrival: false };
          }
        }
        if (receipt.status === "delivering") return { status: receipt.status };
        if (!["failed", "rejected", "delivered", "uncertain"].includes(receipt.status)) return {};
        const send = kind === "send" || kind === "steer";
        if (!receipt.admittedAt || !(Date.parse(receipt.admittedAt) >= Date.parse(owner.createdAt))
          || receipt.deliveryUnverified) return { closed: true };
        // A second registry claim can replay the *first* rejection. Require
        // that immutable refusal to predate reassignment under this same key.
        if (held && held.attempts > 1 && !(held.attempts === 2 && held.state === "failed"
          && receipt.status === "rejected" && receipt.reason === "no-claim"
          && owner.terminalDisposition === "lost" && owner.primaryFailure?.status === "rejected"
          && owner.primaryFailure.reason === receipt.reason && held.assignedAt
          && Date.parse(receipt.admittedAt) < Date.parse(held.assignedAt))) return { closed: true };
        if (receipt.status === "rejected" && receipt.revision === 1 && row.effect === null
          && (!send || receipt.deliveryUnverified === false))
          return { refusal: "rejected" };
        if (receipt.status === "failed" && receipt.reason === SEND_LOST_REASON && row.effect === "completed" && row.initial) {
          if (receipt.revision === 3 && kind === "send") {
            // Verify the sole intervening event independently of the final reason.
            const wait = journal.query<{ payload_json: string }, [string, string]>(`
              SELECT payload_json FROM events WHERE scope = ? AND revision = 2 AND operation_id = ?
                AND kind = 'receipt' AND producer_kind = 'runtime-effect'
            `).get(`operation:${id}`, id);
            if (!wait) return { closed: true };
            const prior: RuntimeOperationReceipt = JSON.parse(wait.payload_json);
            if (prior.revision !== 2 || prior.operationId !== id || prior.conversationId !== receipt.conversationId
              || prior.admittedAt !== receipt.admittedAt || !pristineJournalAdmission(prior)) return { closed: true };
          } else if (receipt.revision !== 2) return { closed: true };
          const first: RuntimeOperationReceipt = JSON.parse(row.initial);
          if (first.revision === 1 && first.admittedAt === receipt.admittedAt && first.operationId === id && first.conversationId === receipt.conversationId && first.kind === kind
            && first.idempotencyKey === receipt.idempotencyKey && (first.status === "pending" || first.status === "queued")
            && (send ? first.deliveryUnverified === false : !first.deliveryUnverified) && first.reason !== "delivery-auto-retry") return { refusal: "journal-fence" };
        }
        return { closed: true };
      } catch { return {}; }
    }, journal);
  });
}
