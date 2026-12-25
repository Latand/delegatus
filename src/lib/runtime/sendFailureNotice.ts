import { readEvidenceWithin } from "./evidence";
import { readDeliveryProgress } from "./deliveryProgress";
import { createHash } from "node:crypto";
import type { AgentRegistry } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { statePath } from "@/lib/configDir";
import { initializeStateCollections, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import type { SendReceipt } from "./sendSettlement";

/** One obligation per failed operation. The sender comes only from admitted
 * authorship; neither message text nor a receipt caller chooses it. */
export interface SendFailureNotice {
  operationId: string;
  senderConversationId: string;
  targetConversationId: string;
  reason: string;
  resend: "safe" | "verify-first";
  createdAt: string;
  state: "pending" | "sent" | "failed" | "cancelled";
  recipientConversationId: string | null;
  clientMessageId: string;
  text: string;
  settledAt: string | null;
  attemptedAt?: string;
  attempts?: number;
  fallbackConversationId?: string | null;
  suppressSenderWake?: boolean;
  /** Written with the alarm. The writer records only deliberate sends, so the
   * sender owns this warning even after retention removes the original owner.
   * Rows from earlier releases lack it and keep the owner-based reading. */
  provenance?: "deliberate";
}
const COLLECTION = "send_failure_notices";
const HARVEST_COLLECTION = "send_failure_notice_harvest_cursors";
const key = (row: SendFailureNotice) => row.operationId;
const controllerActive = (row: SendFailureNotice) => row.state === "pending" || row.state === "failed";
const seed = { collection: COLLECTION, schemaVersion: 1, migrationId: "send-failure-notices-v1", key, controllerActive,
  loadRecords: (): SendFailureNotice[] => [] };
interface HarvestCursor { key: string; field: "senderConversationId" | "fallbackConversationId" | "dispatch"; recipient: string; after: string }
const cursorKey = (row: HarvestCursor) => `${row.field}:${row.recipient}`;
const cursorSeed = { collection: HARVEST_COLLECTION, schemaVersion: 1, migrationId: "send-failure-notice-harvest-v1",
  key: cursorKey, controllerActive: (_row: HarvestCursor) => false, loadRecords: (): HarvestCursor[] => [] };
let cached: { file: string; cursorFile: string; store: SqliteStateCollection<SendFailureNotice>; cursors: SqliteStateCollection<HarvestCursor> } | null = null;
let pruneAfter = "";

export function decodeSendFailureNotice(value: unknown): SendFailureNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Partial<SendFailureNotice>;
  return typeof row.operationId === "string" && !!row.operationId
    && typeof row.senderConversationId === "string" && row.senderConversationId.startsWith("conversation_")
    && typeof row.targetConversationId === "string" && row.targetConversationId.startsWith("conversation_")
    && typeof row.reason === "string" && typeof row.text === "string"
    && typeof row.clientMessageId === "string" && typeof row.createdAt === "string" && Number.isFinite(Date.parse(row.createdAt))
    && ["safe", "verify-first"].includes(row.resend ?? "")
    && ["pending", "sent", "failed", "cancelled"].includes(row.state ?? "")
    && (row.recipientConversationId === null || typeof row.recipientConversationId === "string")
    && (row.attemptedAt === undefined || (typeof row.attemptedAt === "string" && Number.isFinite(Date.parse(row.attemptedAt))))
    && (row.attempts === undefined || (Number.isSafeInteger(row.attempts) && row.attempts >= 0))
    && (row.suppressSenderWake === undefined || typeof row.suppressSenderWake === "boolean")
    && (row.provenance === undefined || row.provenance === "deliberate")
    && (row.fallbackConversationId === undefined || row.fallbackConversationId === null || row.fallbackConversationId.startsWith("conversation_"))
    && (row.settledAt === null || (typeof row.settledAt === "string" && Number.isFinite(Date.parse(row.settledAt))))
    ? row as SendFailureNotice : null;
}

function collection(create: boolean): SqliteStateCollection<SendFailureNotice> | null {
  const file = statePath("state.sqlite");
  const cursorFile = statePath("send-failure-notice-harvest.sqlite");
  if (cached?.file === file && cached.cursorFile === cursorFile) return cached.store;
  if (!create && (!stateCollectionsInitialized(file, [seed]) || !stateCollectionsInitialized(cursorFile, [cursorSeed]))) return null;
  if (create) { initializeStateCollections(file, [seed]); initializeStateCollections(cursorFile, [cursorSeed]); }
  const store = new SqliteStateCollection<SendFailureNotice>(file, {
    collection: COLLECTION, schemaVersion: 1, busyMessage: "send failure notices busy", key,
    decode: decodeSendFailureNotice, clone: structuredClone, strictDecode: true, controllerActive,
  });
  // One state root per serving process. Test roots evict the previous wrapper.
  cached?.store.close(); cached?.cursors.close();
  const cursors = new SqliteStateCollection<HarvestCursor>(cursorFile, {
    collection: HARVEST_COLLECTION, schemaVersion: 1, busyMessage: "send failure notice cursors busy", key: cursorKey,
    decode: value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const row = value as Partial<HarvestCursor>;
      return typeof row.recipient === "string"
        && (row.field === "dispatch" ? row.recipient === "all" : row.recipient.startsWith("conversation_")
          && (row.field === "senderConversationId" || row.field === "fallbackConversationId"))
        && typeof row.after === "string" ? row as HarvestCursor : null;
    }, clone: structuredClone, strictDecode: true,
  });
  cached = { file, cursorFile, store, cursors }; pruneAfter = "";
  return store;
}

function noticeText(row: Pick<SendFailureNotice, "operationId" | "targetConversationId" | "resend">, state: "failed" | "uncertain", detail: string): string {
  return [`Message delivery ${state === "uncertain" ? "unconfirmed" : "failed"}: ${row.operationId} → ${row.targetConversationId}.`, detail,
    row.resend === "safe" ? "The original operation is fenced and will not be resent automatically. A new send is safe."
      : "Arrival is unconfirmed. Verify the recipient before sending again; a second send could duplicate it."].join("\n");
}

export function recordSendFailureNotice(registry: AgentRegistry, operationId: string,
  state: "failed" | "uncertain", reason: string | null): void {
  const file = registry.deliverySnapshotForOperation(operationId);
  const owner = file.deliveryOperationOwners[operationId];
  const delivery = owner ? file.heldDeliveries[owner.deliveryId] : undefined;
  const origin = owner?.command?.origin ?? delivery?.command.origin;
  if (!owner || (owner.command.kind !== "send" && owner.command.kind !== "steer") || origin?.kind !== "agent" || !origin.conversationId?.startsWith("conversation_")
    || origin.conversationId === owner.conversationId
    // Automatic completion notices keep their own delivery obligation. A
    // sender warning would start another child turn and another notice.
    || owner.clientMessageId?.startsWith(seatMessageKeys.spawn)) return;
  const resend = state === "failed" && owner.terminalDisposition === "lost" ? "safe" : "verify-first";
  // Settlement clears the hold fence. Its recorded cause survives on the
  // operation owner, alongside the proof that dispatch never began.
  const preDispatchFailure = resend === "safe" && delivery?.attempts === 0 ? owner.primaryFailure?.reason : null;
  const detail = (preDispatchFailure ?? reason ?? "delivery could not be confirmed").slice(0, 500);
  const text = noticeText({ operationId, targetConversationId: owner.conversationId, resend }, state, detail);
  collection(true)!.boundedPatch(2, tx => {
    if (tx.get(operationId)) return;
    tx.put({ operationId, senderConversationId: origin.conversationId!, targetConversationId: owner.conversationId,
      reason: detail, resend, createdAt: new Date().toISOString(), state: "pending", recipientConversationId: null,
      clientMessageId: `send_failure_${createHash("sha256").update(operationId).digest("hex")}`, text, settledAt: null,
      provenance: "deliberate" });
  });
}

/** The Viewer's release owner initializes this before receipt readers arrive. */
export function initializeSendFailureNotices(): void { collection(true); }

export function readSendFailureNotice(operationId: string): SendFailureNotice | null {
  return collection(false)?.get(operationId) ?? null;
}

/** Whether the sender still has this operation's warning open. */
export function sendFailureNoticeOpen(operationId: string): boolean {
  const row = readSendFailureNotice(operationId);
  return !!row && controllerActive(row);
}

/** Startup dispatch can precede the bounded alarm sweep. Resolve only this
 * admitted warning's key; message text never grants the suppression. */
export function sendFailureWarningSuppressed(registry: AgentRegistry, operationId: string): boolean {
  const owner = registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId];
  if (!owner?.clientMessageId?.startsWith("send_failure_")
    || owner.command.origin?.kind !== "agent" || owner.command.origin.role !== "delivery") return false;
  const store = collection(false);
  const key = store?.sendFailureKeyForMessage(owner.clientMessageId);
  const alarm = key ? store!.get(key) : null;
  if (!alarm?.recipientConversationId
    || registry.canonicalConversationId(alarm.recipientConversationId as ViewerConversationId)
      !== registry.canonicalConversationId(owner.conversationId)) return false;
  // Confirmation can cancel a legacy alarm before the upgrade sees it. Its
  // admitted warning is obsolete even after the original owner is compacted.
  if (alarm.state === "cancelled" || alarm.suppressSenderWake) return true;
  const original = registry.deliverySnapshotForOperation(alarm.operationId).deliveryOperationOwners[alarm.operationId];
  if (original) return !!original.clientMessageId?.startsWith(seatMessageKeys.spawn);
  // The alarm's own provenance outlives owner retention: a deliberate send's
  // warning still reaches its sender. Legacy alarms carry none, so their
  // admitted warning is held rather than allowed to start a finished child.
  return alarm.provenance !== "deliberate";
}

/** A canonical arrival retires only this operation's alarm. No input is written. */
export function cancelSendFailureNotice(operationId: string): void {
  const store = collection(false);
  const row = store?.get(operationId);
  if (!row || (row.state !== "pending" && row.state !== "failed")) return;
  update(row, { state: "cancelled", settledAt: new Date().toISOString() });
}

/** Whether this warning no longer stands: already decided elsewhere, or
    contradicted by the engine's own echo of the message. The echo is read from
    the delivery's progress record, so one that arrived before a restart, or
    before the warning was written, still counts. */
function noticeWithdrawn(operationId: string): boolean {
  if (readSendFailureNotice(operationId)?.state !== "pending") return true;
  if (!readDeliveryProgress([operationId]).get(operationId)?.engineEchoAt) return false;
  cancelSendFailureNotice(operationId);
  return true;
}

export function pendingSendFailureNotices(): SendFailureNotice[] {
  return (collection(false)?.snapshotForController() ?? []).filter(row => row.state === "pending");
}

/** Stable actionable items are harvested by the seat's existing wake ledger. */
export function sendFailureSignals(sender: string | null | undefined): Array<{ id: string; label: string; actionable: true }> {
  if (!sender) return [];
  const store = collection(false);
  if (!store) return [];
  const byId = new Map<string, SendFailureNotice>();
  for (const field of ["senderConversationId", "fallbackConversationId"] as const) {
    const id = `${field}:${sender}`;
    const after = cached!.cursors.get(id)?.after ?? "";
    const keys = store.jsonTextKeysByRecipient(field, sender, after, 32);
    for (const key of keys) { const row = store.get(key); if (row) byId.set(key, row); }
    if (keys.length === 32) cached!.cursors.boundedPatch(2, tx => tx.put({ key: id, field, recipient: sender, after: keys.at(-1)! }));
    else if (after) cached!.cursors.boundedPatch(2, tx => tx.delete(id));
  }
  return [...byId.values()].map(row => ({ id: `send-failed:${row.operationId}`, label: `Message ${row.operationId} to ${row.targetConversationId} failed: ${row.reason}`, actionable: true }));
}

export interface SendFailureNoticePorts {
  registry: AgentRegistry;
  receipt(operationId: string): Promise<SendReceipt | null>;
  recipient(sender: string): { kind: "deliver"; conversationId: string; path: string } | { kind: "skip"; reason: string };
  deliver(request: { pid: null; path: string; conversationId: string; clientMessageId: string; text: string;
    images: []; policy: "steer-or-queue"; origin: { kind: "agent"; role: string } }): Promise<{ ok: boolean; status?: number; error?: string }>;
  fallback?(sender: string, target: string): { kind: "deliver"; conversationId: string } | { kind: "skip" };
  assertActive(): void;
  readMs?: number;
}

function update(row: SendFailureNotice, patch: Partial<SendFailureNotice>): void {
  collection(true)!.boundedPatch(2, tx => {
    const current = tx.get(row.operationId);
    if (!current || (current.state !== "pending" && !(current.state === "failed"
      && (patch.state === "cancelled" || patch.attemptedAt !== undefined || patch.fallbackConversationId !== undefined || patch.reason !== undefined)))) return;
    tx.put({ ...current, ...patch });
  });
}

/** Bounded work over open obligations. Same key and exact text survive crashes
 * and lost acknowledgements. A fenced notice is terminal and is never resent. */
export async function sweepSendFailureNotices(ports: SendFailureNoticePorts): Promise<void> {
  ports.assertActive();
  const { lookupOriginalSend, sendReceiptFor } = await import("./sendSettlement");
  ports.assertActive();
  const store = collection(false);
  const fallback = (sender: string, target: string) => ports.fallback?.(sender, target) ?? { kind: "skip" as const };
  if (store) {
    const page = store.keyRange(pruneAfter, "\uffff", 64);
    const cutoff = Date.now() - 14 * 24 * 60 * 60_000;
    const stale = page.filter(row => {
      if (row.state === "pending" || row.state === "failed" || Date.parse(row.settledAt ?? row.createdAt) >= cutoff) return false;
      // Keep the dispatch fence until its admitted warning has a durable
      // terminal projection. A queue may remain offline past alarm retention.
      if (row.recipientConversationId) {
        const snapshot = ports.registry.deliverySnapshotForMessageKey(row.recipientConversationId, row.clientMessageId);
        const warning = lookupOriginalSend(snapshot, { conversationId: row.recipientConversationId, clientMessageId: row.clientMessageId });
        if (warning.kind !== "absent" && (warning.kind !== "found"
          || !["failed", "delivered"].includes(sendReceiptFor(snapshot, warning.operationId)?.state ?? ""))) return false;
      }
      return true;
    });
    if (stale.length) store.boundedPatch(stale.length * 2, tx => {
      for (const row of stale) {
        const current = tx.get(row.operationId);
        if (current && (current.state === "sent" || current.state === "cancelled")
          && Date.parse(current.settledAt ?? current.createdAt) < cutoff) tx.delete(row.operationId);
      }
    });
    pruneAfter = page.length === 64 ? page.at(-1)!.operationId : "";
  }
  const step = async <T>(work: () => Promise<T>): Promise<T> => {
    const answer = await readEvidenceWithin(work, ports.readMs ?? 10_000, "delivery notice transport is unavailable");
    ports.assertActive();
    if (!answer.readable) throw new Error(answer.reason);
    return answer.value;
  };
  const dispatchStore = collection(false);
  const dispatchCursorId = "dispatch:all";
  const dispatchAfter = cached?.cursors.get(dispatchCursorId)?.after ?? "";
  const page = dispatchStore?.keyRangeForController(dispatchAfter, "\uffff", 32) ?? [];
  const pending = page.filter(row => row.state === "pending" || row.state === "failed");
  const priorDispatchCursor = cached?.cursors.get(dispatchCursorId)?.after;
  if (dispatchStore && cached && page.length === 32) {
    cached.cursors.boundedPatch(2, tx => tx.put({ key: dispatchCursorId, field: "dispatch", recipient: "all", after: page.at(-1)!.operationId }));
  } else if (dispatchStore && cached && priorDispatchCursor) {
    cached.cursors.boundedPatch(2, tx => tx.delete(dispatchCursorId));
  }
  let preparationFailure: { error: unknown } | undefined;
  if (pending.some(row => row.state === "pending")) {
    try { await step(() => ports.registry.prepareRecoveryIndexes(AbortSignal.timeout(ports.readMs ?? 10_000))); }
    catch (error) { ports.assertActive(); preparationFailure = { error }; }
  }
  const receiptFailure = (row: SendFailureNotice, error: unknown, phase = "receipt") => {
    ports.assertActive();
    const attempts = (row.attempts ?? 0) + 1;
    const detail = error instanceof Error ? error.message : String(error);
    const terminal = attempts >= 3;
    const originalFailure = row.reason.match(/; original failure: ([\s\S]*)$/)?.[1] ?? row.reason;
    const prefix = `Failure notice ${phase} unavailable: ${detail.slice(0, 150)}; original failure: `;
    update(row, { attempts, attemptedAt: new Date().toISOString(),
      reason: `${prefix}${originalFailure.slice(0, 450 - prefix.length)}`,
      ...(terminal ? { state: "failed" as const, settledAt: new Date().toISOString(), fallbackConversationId: null } : {}) });
    if (terminal) resolveFallback(row);
  };
  const resolveFallback = (row: SendFailureNotice) => {
    ports.assertActive();
    const current = readSendFailureNotice(row.operationId) ?? row;
    try {
      const seat = fallback(current.senderConversationId, current.targetConversationId);
      ports.assertActive();
      if (seat.kind === "deliver") update(row, { fallbackConversationId: seat.conversationId });
    } catch (error) {
      ports.assertActive();
      const detail = error instanceof Error ? error.message : String(error);
      const note = `project seat lookup unavailable: ${detail.slice(0, 160)}`;
      update(row, { reason: `${current.reason.slice(0, 500 - note.length - 2)}; ${note}` });
    }
  };
  const terminalFailure = (row: SendFailureNotice, reason: string, attempts = row.attempts ?? 0) => {
    update(row, { state: "failed", attempts, reason: reason.slice(0, 500), settledAt: new Date().toISOString(), fallbackConversationId: null });
    resolveFallback(row);
  };
  const surfaceMissingOwner = (row: SendFailureNotice, snapshot: ReturnType<AgentRegistry["deliverySnapshotForOperation"]>) => {
    // A deliberate alarm was written from a durable failed receipt; losing the
    // owner to retention changes nothing its sender must hear.
    if (snapshot.deliveryOperationOwners[row.operationId] || row.provenance === "deliberate") return false;
    if (!row.suppressSenderWake) {
      update(row, { state: "failed", suppressSenderWake: true, settledAt: new Date().toISOString(),
        reason: `Original delivery record unavailable; warning held for review; original failure: ${row.reason}`.slice(0, 500) });
    }
    if (!row.fallbackConversationId) resolveFallback(row);
    return true;
  };
  const outcomes = await Promise.allSettled(pending.slice(0, 32).map(async row => {
    ports.assertActive();
    // Preserve preparation as the first failure for pending obligations; no
    // keyed recovery or dispatch is safe before it succeeds.
    if (row.state === "pending" && preparationFailure) { receiptFailure(row, preparationFailure.error, "index preparation"); return; }
    // Retire alarms persisted before automatic completion notices were
    // excluded by the writer. Use admitted identity, never the warning text.
    let snapshot: ReturnType<AgentRegistry["deliverySnapshotForOperation"]> | null = null;
    try {
      snapshot = ports.registry.deliverySnapshotForOperation(row.operationId);
      if (surfaceMissingOwner(row, snapshot)) return;
      const owner = snapshot.deliveryOperationOwners[row.operationId];
      if (owner?.clientMessageId?.startsWith(seatMessageKeys.spawn)) {
        update(row, { state: "cancelled", suppressSenderWake: true, settledAt: new Date().toISOString() });
        return;
      }
    } catch (error) {
      if (row.state === "pending") { receiptFailure(row, error, "registry projection"); return; }
      // A failed alarm retains its exhausted budget and fallback lookup even
      // while its original operation cannot be read.
    }
    // Failed alarms are already visible to their sender. Retry only the
    // recoverable project-seat lookup; a canonical delivered projection can
    // still retire the alarm without reopening the fenced operation.
    if (row.state === "failed") {
      try {
        const projected = snapshot ? sendReceiptFor(snapshot, row.operationId) : null;
        if (projected?.state === "delivered") {
          update(row, { state: "cancelled", settledAt: new Date().toISOString() });
          return;
        }
      } catch { /* Preserve the terminal alarm while projection is unavailable. */ }
      if (!row.fallbackConversationId) {
        resolveFallback(row);
      }
      return;
    }
    if (noticeWithdrawn(row.operationId)) return;
    update(row, { attemptedAt: new Date().toISOString() });
    // A deliberate alarm whose original owner retention removed has no
    // receipt left to read; the failed receipt that wrote it stands.
    if (snapshot!.deliveryOperationOwners[row.operationId]) {
      // Pending notices use only the keyed durable projection here.
      let projected: SendReceipt | null;
      try { projected = sendReceiptFor(snapshot!, row.operationId); }
      catch (error) { receiptFailure(row, error, "registry projection"); return; }
      if (projected?.state === "delivered") { update(row, { state: "cancelled", settledAt: new Date().toISOString() }); return; }
      // Preparation is shared by this page, but every pending obligation owns
      // its durable retry budget. No keyed recovery or dispatch is safe until
      // preparation succeeds; a timeout must still leave an actionable alarm.
      let receipt: SendReceipt | null;
      try { receipt = await step(() => ports.receipt(row.operationId)); }
      catch (error) { ports.assertActive(); receiptFailure(row, error); return; }
      ports.assertActive();
      if (receipt?.state === "delivered") { update(row, { state: "cancelled", settledAt: new Date().toISOString() }); return; }
      if (!receipt || receipt.state !== "failed") return;
      let latest: SendReceipt | null;
      try {
        const current = ports.registry.deliverySnapshotForOperation(row.operationId);
        if (surfaceMissingOwner(row, current)) return;
        latest = sendReceiptFor(current, row.operationId);
      }
      catch (error) { receiptFailure(row, error, "registry projection"); return; }
      if (latest?.state === "delivered") { update(row, { state: "cancelled", settledAt: new Date().toISOString() }); return; }
      // Back in flight under its own key. No projection at all is retention
      // during the read, which leaves a deliberate alarm standing.
      if (latest && latest.state !== "failed") return;
      /* The sender may have repeated the send under its own key since this row
         was written, and that attempt can have ended without proof. Once handed
         over the wording is fixed: a replay carries the same key and text. */
      if (row.resend === "safe" && latest?.duplicateRisk && !row.recipientConversationId) {
        const detail = (latest.reason ?? "delivery could not be confirmed").slice(0, 500);
        const corrected = { ...row, reason: detail, resend: "verify-first" as const };
        row = { ...corrected, text: noticeText(corrected, "uncertain", detail) };
        update(row, { reason: row.reason, resend: row.resend, text: row.text });
      }
    }
    let recipient: ReturnType<SendFailureNoticePorts["recipient"]>;
    try { recipient = ports.recipient(row.recipientConversationId ?? row.senderConversationId); }
    catch (error) { receiptFailure(row, error, "recipient lookup"); return; }
    ports.assertActive();
    if (recipient.kind !== "deliver") {
      terminalFailure(row, `Notice recipient unavailable: ${recipient.reason}; original failure: ${row.reason}`); return;
    }
    if (row.recipientConversationId && row.recipientConversationId !== recipient.conversationId) {
      // A new seat cannot receive a second copy of an already admitted notice.
      terminalFailure(row, `Notice recipient changed; original failure: ${row.reason}`); return;
    }
    let original: ReturnType<typeof lookupOriginalSend>;
    try {
      original = lookupOriginalSend(ports.registry.deliverySnapshotForMessageKey(recipient.conversationId, row.clientMessageId),
        { conversationId: recipient.conversationId, clientMessageId: row.clientMessageId });
    } catch (error) { receiptFailure(row, error, "registry projection"); return; }
    if (original.kind === "found") {
      let answer: SendReceipt | null;
      try { answer = await step(() => ports.receipt(original.operationId)); }
      catch (error) { ports.assertActive(); receiptFailure(row, error); return; }
      ports.assertActive();
      if (answer?.state !== "in-flight" && answer) {
        if (answer.state === "delivered") update(row, { state: "sent", settledAt: new Date().toISOString() });
        else terminalFailure(row, `Original notice operation ${answer.state}; original failure: ${row.reason}`);
      }
      return;
    }
    if (original.kind !== "absent") return;
    // An echo or a late receipt can have settled the row during the reads above.
    if (noticeWithdrawn(row.operationId)) return;
    update(row, { recipientConversationId: recipient.conversationId });
    let result: { ok: boolean; status?: number; error?: string };
    try {
      result = await step(() => ports.deliver({ pid: null, path: recipient.path, conversationId: recipient.conversationId,
        clientMessageId: row.clientMessageId, text: row.text, images: [], policy: "steer-or-queue", origin: { kind: "agent", role: "delivery" } }));
      ports.assertActive();
    } catch (error) {
      ports.assertActive();
      const attempts = (row.attempts ?? 0) + 1;
      const detail = error instanceof Error ? error.message : String(error);
      const terminal = attempts >= 3;
      update(row, { attempts, reason: `Failure notice delivery outcome uncertain: ${detail.slice(0, 300)}; original failure: ${row.reason}`.slice(0, 500),
        ...(terminal ? { state: "failed" as const, settledAt: new Date().toISOString(), fallbackConversationId: null } : {}) });
      if (terminal) resolveFallback(row);
      return;
    }
    if (!result.ok) {
      const attempts = (row.attempts ?? 0) + 1;
      const permanent = result.status !== undefined && result.status >= 400 && result.status < 500;
      const terminal = permanent || attempts >= 3;
      update(row, { attempts, reason: `Failure notice ${permanent ? "refused" : "delivery failed"}${result.status ? ` (${result.status})` : ""}: ${(result.error ?? "transport returned ok=false").slice(0, 350)}; original failure: ${row.reason}`.slice(0, 500),
        ...(terminal ? { state: "failed" as const, settledAt: new Date().toISOString(), fallbackConversationId: null } : {}) });
      if (terminal) resolveFallback(row);
      return;
    }
    // Admission is not arrival. The next bounded pass reconciles the stable
    // notice key against its receipt before making the obligation terminal.
  }));
  const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  if (failures.length) throw new Error(failures.map(outcome => outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)).join("; "));
}
