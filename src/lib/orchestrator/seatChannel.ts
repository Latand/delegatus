import { isSeatRetirementNoticeId, seatMessageKeys as keys, seatRetirementNoticeId } from "./seatDeliveryKeys";
import { orchestratorSeatSlotFor, orchestratorSeatFor, orchestratorRecipientRefusal, orchestratorRecipientRefusalAsync } from "./seats";

import crypto from "node:crypto";
import { statePath } from "@/lib/configDir";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { canonicalOrchestratorProject, orchestratorRevocations, type OrchestratorRevocation } from "./seats";
import { compareDeliveryAdmission, deliveryMayHaveArrived, type AgentRegistry } from "@/lib/agent/registry";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { isInterruptionObligationId } from "@/lib/runtime/interruptionObligations";
import { isInterruptedCodexContinuationId } from "@/lib/runtime/recoveryNotices";
import type { StructuredMessageRequest, StructuredMessageResult } from "@/lib/runtime/structuredMessageDelivery";
import { existingTeamStore } from "@/lib/team/store";
import { admitConversationMember, settleMessageAuthor } from "@/lib/team/authorship";
import { bindLegatusRelay, earlierRelayBindings, finishRelayPredecessor, finishRelayReservation, legatusSenderAllowed, relayBinding } from "@/lib/monitor/legatusRelay";
import { relaySeatRevocation } from "./seatStore";
import { noticeRetiredSeat, refreshRetiredSeatRecords } from "./seatRetirement";
import { onLegatusRelayChange, onSeatChannelChange } from "./seatChannelSignal";


export const SEND_SEAT_REVOKED_REASON = "the orchestrator seat was replaced before this reached it; it was not delivered there";
export type SeatRecipientVerdict = { kind: "open" } | { kind: "unknown"; reason: string }
  | { kind: "revoked"; reason: string; successorConversationId?: string; project?: string; revokedAt?: string; revokedSeatEpoch?: number };
export function currentSeat(project: string, evidence?: ReturnType<typeof orchestratorSeatFor>) {
  const seat = (evidence ?? orchestratorSeatSlotFor(project)).active;
  return seat?.state === "active" && seat.conversationId ? seat : null;
}
/** What stops one send. The retirement notice of the epoch that ended is the
    one send a replaced seat still takes, and only while that replacement
    stands: a seat designated again must not be told to stop. */
export function seatSendRefusal(refusal: ReturnType<typeof orchestratorRecipientRefusal>, operationId?: string): ReturnType<typeof orchestratorRecipientRefusal> {
  if (!isSeatRetirementNoticeId(operationId) || refusal?.status === 503) return refusal;
  if (refusal?.revokedSeatEpoch && operationId === seatRetirementNoticeId(refusal.revokedSeatEpoch)) return null;
  return refusal ?? { status: 409, error: "This orchestrator holds its seat again; the replacement notice no longer applies." };
}
function verdict(recipient: ReturnType<typeof orchestratorRecipientRefusal>, operationId?: string): SeatRecipientVerdict {
  const refusal = seatSendRefusal(recipient, operationId);
  return !refusal ? { kind: "open" } : refusal.status === 503 ? { kind: "unknown", reason: refusal.error }
    : { kind: "revoked", reason: SEND_SEAT_REVOKED_REASON, successorConversationId: refusal.successorConversationId, project: refusal.project, revokedAt: refusal.revokedAt, revokedSeatEpoch: refusal.revokedSeatEpoch };
}
export function seatRecipientVerdict(ids: readonly string[], resolveAlias?: (id: string) => string, operationId?: string): SeatRecipientVerdict {
  return verdict(orchestratorRecipientRefusal(ids, resolveAlias), operationId);
}
export async function seatRecipientVerdictAsync(ids: readonly string[], resolveAlias?: (id: string) => string, operationId?: string): Promise<SeatRecipientVerdict> {
  return verdict(await orchestratorRecipientRefusalAsync(ids, resolveAlias), operationId);
}


export type SeatDeliveryClass = "owner" | "epoch" | "channel";
/** Producers own these namespaces. Unknown producers preserve the operator's words. */
export function seatDeliveryDisposition(operation: { clientMessageId: string | null; command?: { operationId: string; origin?: StructuredMessageRequest["origin"] } }): SeatDeliveryClass {
  if (operation.command?.operationId.startsWith("legatus_") && operation.command.origin?.role === "legatus") return "channel";
  const key = operation.clientMessageId ?? "";
  if (key.startsWith(keys.recordedCheck)) return "channel";
  if (key.startsWith(keys.decision) || key.startsWith(keys.telegram)
    || key.startsWith(keys.voice) || key.startsWith(keys.spawn)) return "owner";
  if (key.startsWith(keys.tick) || key.startsWith(keys.boardReport) || key.startsWith(keys.nudge)
    || key.startsWith(keys.deputy) || key.startsWith(keys.mandate)
    || key.startsWith("seat-quota-") || isInterruptionObligationId(key) || isInterruptedCodexContinuationId(key)) return "epoch";
  return "channel";
}
export const seatRedirectKey = (id: string) => `seat-redirect:${crypto.createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
export function seatRedirectNote(sentAt: string, revokedAt: string): string {
  const time = (value: string) => new Date(value).toISOString().slice(11, 16);
  return `[Delegatus] Redirected to you, the current orchestrator: sent to the previous orchestrator at ${time(sentAt)} UTC, which was replaced at ${time(revokedAt)} UTC before this reached it. Check it is still needed before acting.`;
}
export interface SeatChannelRecord {
  fromOperationId: string;
  fromConversationId: string;
  project: string;
  revokedSeatEpoch: number;
  class: SeatDeliveryClass;
  outcome: "redirected" | "dropped" | "owner" | "too-late" | "awaiting-seat" | "unknown";
  toOperationId?: string;
  toConversationId?: string;
  at: string;
  revokedAt: string;
  sentAt?: string;
  /** Kept until admission settles; recovery must never reconstruct scrubbed text. */
  payload?: Pick<StructuredMessageRequest, "text" | "imageRefs" | "origin" | "selectedContext" | "runtime">;
  clientMessageId: string | null;
  revision?: number;
  reason?: string;
}
const active = (row: SeatChannelRecord) => row.outcome === "unknown" || row.outcome === "too-late" || row.outcome === "awaiting-seat";
const seed = { collection: "seat-channel", schemaVersion: 1, migrationId: "seat-channel-v1",
  key: (row: SeatChannelRecord) => row.fromOperationId, controllerActive: active, loadRecords: (): SeatChannelRecord[] => [] };
const SHARED = Symbol.for("delegatus.seat-channel");
interface ChannelState {
  stores: Map<string, SqliteStateCollection<SeatChannelRecord>>;
  pending: Map<string, OrchestratorRevocation>;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  started: boolean;
  resumeAgenda?: boolean;
  /** Revocations whose outgoing seat has been told, or needs no telling. */
  noticed?: Set<string>;
  /** Replaced conversations whose shell records wait for a readable store. */
  records?: { retired: Set<string>; failures: number; timer?: ReturnType<typeof setTimeout> };
  relayProjects?: Set<string>;
  withdrawNative?: (conversationId: string, operationId: string) => Promise<boolean>;
}
function state(): ChannelState {
  const host = globalThis as typeof globalThis & { [SHARED]?: ChannelState };
  return host[SHARED] ??= { stores: new Map(), pending: new Map(), started: false };
}
function collection(): SqliteStateCollection<SeatChannelRecord> | null {
  const filename = statePath("state.sqlite");
  const held = state().stores.get(filename);
  if (held) return held;
  if (!stateCollectionsInitialized(filename, [seed])) return null;
  const opened = new SqliteStateCollection<SeatChannelRecord>(filename, { ...seed, busyMessage: "seat channel busy",
    decode: value => value && typeof value === "object" && typeof (value as SeatChannelRecord).fromOperationId === "string" ? value as SeatChannelRecord : null,
    clone: structuredClone, strictDecode: true, readCacheKey: "seat-channel-v1" });
  // Only the serving state directory is retained across Next bundle copies.
  state().stores.clear();
  state().stores.set(filename, opened);
  return opened;
}
async function store(): Promise<SqliteStateCollection<SeatChannelRecord>> {
  await initializeStateCollectionsAsync(statePath("state.sqlite"), [seed]);
  return collection()!;
}
export function seatChannelRecord(operationId: string): SeatChannelRecord | null {
  return collection()?.get(operationId) ?? null;
}
async function save(row: SeatChannelRecord, registry: AgentRegistry): Promise<SeatChannelRecord> {
  const records = await store();
  const existing = records.get(row.fromOperationId);
  const full = !existing && sharedStateReadonlyDatabase(statePath("state.sqlite")).query(
    "SELECT 1 FROM state_rows WHERE collection = 'seat-channel' LIMIT 1 OFFSET 1999").get();
  const rows = full ? await records.snapshotAsync() : [];
  const overflow = rows.length + (existing ? 0 : 1) - 2000;
  const victims = overflow > 0 ? rows.filter(item => {
    if (active(item)) return false;
    if (item.outcome !== "redirected") return true;
    // A redirect remains the receipt's authority while its source is queryable.
    const source = registry.deliverySnapshotForOperation(item.fromOperationId);
    return !source.deliveryOperationOwners[item.fromOperationId]
      && !Object.values(source.heldDeliveries).some(delivery => delivery.command.operationId === item.fromOperationId);
  }).sort((a, b) => a.at.localeCompare(b.at)).slice(0, overflow) : [];
  if (overflow > victims.length) throw new Error("seat channel record capacity reached");
  return records.boundedPatchAsync(victims.length + 2, tx => {
    const current = tx.get(row.fromOperationId);
    if (current && ((current.revision ?? 0) !== (row.revision ?? 0) || !active(current))) return current;
    for (const victim of victims) tx.delete(victim.fromOperationId);
    const written = { ...row, revision: (row.revision ?? 0) + 1 };
    tx.put(written);
    return written;
  });
}
function stampRedirectAuthor(row: SeatChannelRecord): void {
  if (!row.toConversationId || !row.payload) return;
  const author = row.clientMessageId ? existingTeamStore()?.messageAuthors([row.clientMessageId]).get(row.clientMessageId) : null;
  if (!author) return;
  settleMessageAuthor({ actor: { kind: "member", memberId: author.memberId }, clientMessageId: seatRedirectKey(row.fromOperationId),
    conversationId: row.toConversationId, path: null,
    text: `${seatRedirectNote(row.sentAt ?? row.at, row.revokedAt)}\n${row.payload.text}` });
  const recorded = existingTeamStore()?.messageAuthors([seatRedirectKey(row.fromOperationId)]).get(seatRedirectKey(row.fromOperationId));
  if (!recorded || recorded.memberId !== author.memberId || recorded.conversationId !== row.toConversationId)
    throw new Error("redirect authorship awaits durable confirmation");
}
function admitRedirectMember(row: SeatChannelRecord): boolean {
  const store = existingTeamStore();
  const memberId = store?.latestConversationMember(row.fromConversationId);
  if (memberId && store?.member(memberId)?.status !== "active") return false;
  if (memberId && row.toConversationId) admitConversationMember({ kind: "member", memberId }, row.toConversationId);
  return true;
}
export type SeatWithdrawal = "withdrawn" | "too-late" | "unknown";
/** Journal withdrawal is atomic with removal of the effect, never a mirror-only write. */
export async function withdrawRuntimeWake(operationId: string, reason: string, client: RuntimeHostClient): Promise<SeatWithdrawal> {
  const current = await client.operationStatus(operationId, { currentRetryLeaf: true });
  if (!current) return "unknown";
  if (["delivering", "applying", "delivered", "applied", "answered", "turn-started", "steered", "uncertain"].includes(current.receipt.status)) return "too-late";
  if (["failed", "rejected"].includes(current.receipt.status)) return "withdrawn";
  if (!["queued", "pending"].includes(current.receipt.status)) return "unknown";
  try {
    const settled = await client.transitionOperation(current.operationId, "failed", { reason }, { fromStatuses: ["pending", "queued"] });
    return settled.receipt.status === "failed" ? "withdrawn" : "too-late";
  } catch {
    const after = await client.operationStatus(current.operationId, { currentRetryLeaf: true });
    if (after && ["failed", "rejected"].includes(after.receipt.status) && after.receipt.reason === reason) return "withdrawn";
    return after && ["delivering", "applying", "delivered", "applied", "answered"].includes(after.receipt.status) ? "too-late" : "unknown";
  }
}
export interface SeatChannelPorts {
  registry: AgentRegistry;
  client: RuntimeHostClient;
  enqueue(request: StructuredMessageRequest): Promise<StructuredMessageResult | null>;
  ownsTraffic(): boolean;
  now(): number;
  withdrawNative?(conversationId: string, operationId: string): Promise<boolean>;
}
/** One rotation's narrow registry projection, also used at boot after a missed write. */
export function reconcileSeatChannel(revocation: OrchestratorRevocation, ports: SeatChannelPorts): Promise<boolean> {
  return reconcileRevocation(revocation, ports);
}

async function reconcileRevocation(revocation: OrchestratorRevocation, ports: Omit<SeatChannelPorts, "client"> & { client: RuntimeHostClient | null },
  operation?: string): Promise<boolean> {
  return withViewerOperation("orchestrator.seat-channel", async () => {
    if (!ports.ownsTraffic()) return false;
    const { registry, client } = ports;
    const snapshot = operation ? registry.deliverySnapshotForOperation(operation) : null;
    const source = snapshot && operation ? snapshot.deliveryOperationOwners[operation] : undefined;
    const deliveries = snapshot ? Object.values(snapshot.heldDeliveries).filter(row => row.command.operationId === operation) : [];
    const { owners, held, byId } = snapshot
      ? { owners: source ? [source] : [], held: deliveries, byId: new Map(deliveries.map(row => [row.id, row])) }
      : registry.revokedSeatDeliveries(revocation.conversationId as ViewerConversationId);
    const records = await store();
    const candidates = new Map<string, SeatChannelRecord>();
    for (const owner of owners) {
      if (isSeatRetirementNoticeId(owner.command.operationId)) continue;
      const previous = records.get(owner.command.operationId);
      if (previous && !active(previous)) continue;
      if (owner.terminalState && owner.terminalReason !== SEND_SEAT_REVOKED_REASON) continue;
      const delivery = byId.get(owner.deliveryId);
      candidates.set(owner.command.operationId, previous ?? {
        fromOperationId: owner.command.operationId, fromConversationId: owner.conversationId,
        project: revocation.project, revokedSeatEpoch: revocation.seatEpoch,
        class: seatDeliveryDisposition(owner), outcome: "unknown", at: new Date(ports.now()).toISOString(),
        revokedAt: revocation.revokedAt, sentAt: owner.createdAt, clientMessageId: owner.clientMessageId,
        payload: delivery ? { text: delivery.text, imageRefs: delivery.runtimeImages, origin: owner.command.origin } : undefined,
      });
    }
    for (const delivery of held) {
      if (isSeatRetirementNoticeId(delivery.command.operationId)) continue;
      if (delivery.state === "delivered" || delivery.state === "failed" && delivery.error !== SEND_SEAT_REVOKED_REASON) continue;
      if (candidates.has(delivery.command.operationId)) continue;
      const previous = records.get(delivery.command.operationId);
      if (previous && !active(previous)) continue;
      candidates.set(delivery.command.operationId, previous ?? {
        fromOperationId: delivery.command.operationId, fromConversationId: delivery.conversationId,
        project: revocation.project, revokedSeatEpoch: revocation.seatEpoch,
        class: seatDeliveryDisposition(delivery), outcome: "unknown", at: new Date(ports.now()).toISOString(),
        revokedAt: revocation.revokedAt, sentAt: delivery.createdAt, clientMessageId: delivery.clientMessageId,
        payload: { text: delivery.text, imageRefs: delivery.runtimeImages, origin: delivery.command.origin },
      });
    }
    const retained = new Map<string, SeatChannelRecord>();
    const saved = operation ? records.get(operation) : null;
    for (const row of operation ? (saved && active(saved) ? [saved] : []) : records.snapshotForController()) {
      if (row.fromConversationId !== revocation.conversationId || canonicalOrchestratorProject(row.project) !== canonicalOrchestratorProject(revocation.project)) continue;
      retained.set(row.fromOperationId, row);
      candidates.set(row.fromOperationId, row);
    }
    const activeSeat = currentSeat(revocation.project);
    if (activeSeat?.conversationId === revocation.conversationId && activeSeat.seatEpoch > revocation.seatEpoch) {
      const reactivatedAt = activeSeat.activatedAt ? Date.parse(activeSeat.activatedAt) : Number.NaN;
      if (Number.isFinite(reactivatedAt)) for (const [operationId] of candidates) {
        // A persisted row belongs to the revocation that first captured it.
        // For uncaptured work, the owner timestamp distinguishes new traffic
        // for this re-designation from work left by the historical epoch.
        if (records.get(operationId)) continue;
        const owner = owners.find(item => item.command.operationId === operationId);
        const delivery = held.find(item => item.command.operationId === operationId);
        const createdAt = Date.parse(owner?.createdAt ?? delivery?.createdAt ?? "");
        if (Number.isFinite(createdAt) && createdAt >= reactivatedAt) candidates.delete(operationId);
      }
    }
    const ownerByOperation = new Map(owners.map(owner => [owner.command.operationId, owner]));
    const deliveryByOperation = new Map(held.map(delivery => [delivery.command.operationId, delivery]));
    const originOf = (row: SeatChannelRecord) => row.payload?.origin ?? ownerByOperation.get(row.fromOperationId)?.command.origin;
    const legatusRows = [...candidates.values()].filter(row => row.class === "channel" && originOf(row)?.role === "legatus");
    const sequence = (row: SeatChannelRecord) => {
      const source = ownerByOperation.get(row.fromOperationId) ?? deliveryByOperation.get(row.fromOperationId);
      return { id: row.fromOperationId, admissionSeq: source?.admissionSeq, createdAt: source?.createdAt ?? row.sentAt ?? row.at };
    };
    legatusRows.sort((left, right) => compareDeliveryAdmission(sequence(left), sequence(right)));
    for (const row of legatusRows) candidates.delete(row.fromOperationId);
    const ordered = [...candidates.values(), ...legatusRows];
    const previousBySender = new Map<string, string>();
    let complete = true;
    for (let row of ordered) {
      if (!client || !ports.ownsTraffic()) return false;
      const origin = originOf(row);
      const sourceBinding = row.class === "channel" && (row.fromOperationId.startsWith("legatus_") || row.fromOperationId.startsWith("seat_redirect_"))
        ? relayBinding(row.fromOperationId) : null;
      const sender = sourceBinding?.sender ?? (row.class === "channel" && origin?.role === "legatus" ? origin.conversationId : undefined);
      if (sender) {
        const previous = previousBySender.get(sender);
        if (previous) {
          const record = records.get(previous);
          if (!record || active(record)) { complete = false; continue; }
        }
        previousBySender.set(sender, row.fromOperationId);
      }
      const sourceOwner = ownerByOperation.get(row.fromOperationId);
      const sourceDelivery = deliveryByOperation.get(row.fromOperationId);
      if ((sourceOwner?.conversationId === row.fromConversationId && sourceOwner.terminalState === "delivered")
        || (sourceDelivery?.conversationId === row.fromConversationId && sourceDelivery.state === "delivered")) {
        await save({ ...row, outcome: "dropped", payload: undefined }, registry);
        continue;
      }
      const mayOwnNativeEntry = sourceOwner?.directAdmission === "native-queue-add"
        || sourceOwner?.command.kind === "send" && sourceOwner.command.policy === "queue";
      const nativeEntry = mayOwnNativeEntry && client.nativeQueueRead
        ? (await client.nativeQueueRead(row.fromConversationId)).find(item => item.entryId === row.fromOperationId)
        : undefined;
      if (sourceOwner?.directAdmission === "native-queue-add" || nativeEntry) {
        if (nativeEntry?.state !== "delivered" && nativeEntry?.mutationOperationId && nativeEntry.mutationOperationId !== row.fromOperationId) { complete = false; continue; }
        const version = nativeEntry?.versions.find(item => item.revision === nativeEntry.revision);
        if (version) row = { ...row, payload: { text: version.text, imageRefs: version.images, origin: version.origin,
          selectedContext: version.selectedContext, runtime: version.requestedRuntime } };
      } else if (!row.payload && sourceOwner?.evidenceText && !sourceOwner.evidenceImageCount) {
        row = { ...row, payload: { text: sourceOwner.evidenceText, origin: sourceOwner.command.origin } };
      }
      const deliveryId = sourceOwner?.deliveryId ?? held.find(item => item.command.operationId === row.fromOperationId)?.id;
      const readDelivery = () => deliveryId === undefined ? undefined : registry.heldDeliveryById(deliveryId);
      const native = sourceOwner?.directAdmission === "native-queue-add" || Boolean(nativeEntry);
      // An unchanged, already captured row with no withdrawal evidence stays
      // pending. Publishing the same payload again only advances its revision.
      // An actionable or changed row still crosses the normal capture fence.
      if (!native && row.outcome === "unknown" && retained.get(row.fromOperationId) === row
        && !await client.operationStatus(row.fromOperationId)) {
        const evidence = readDelivery();
        const current = records.get(row.fromOperationId);
        if (current && evidence?.state !== "held" && !(sender && evidence?.state === "assigned" && evidence.attempts === 0) && !(evidence?.state === "failed" && evidence.error === SEND_SEAT_REVOKED_REASON)
          && current.revision === row.revision) {
          complete = false;
          continue;
        }
      }
      row = await save(row, registry); // Capture the complete payload before withdrawal can scrub it.
      if (!active(row)) continue; // Another serving generation already settled this source.
      const original = await client.operationStatus(row.fromOperationId);
      const delivery = readDelivery();
      // Terminal proof can arrive while a native add is settling. A delivered
      // entry cannot be withdrawn and no longer fences later admissions.
      if (native && ((original?.operationId === row.fromOperationId && original.receipt.conversationId === row.fromConversationId
        && ["delivered", "turn-started", "steered"].includes(original.receipt.status))
        || (nativeEntry?.state === "delivered" && nativeEntry.proof))) {
        const { settleNativeQueueEntry } = await import("@/lib/runtime/nativeQueueSettlement");
        if (!await settleNativeQueueEntry(registry, { conversationId: row.fromConversationId, entryId: row.fromOperationId, state: "delivered" })) {
          complete = false;
          continue;
        }
        await save({ ...row, outcome: "dropped", payload: undefined }, registry);
        continue;
      }
      let withdrawal: SeatWithdrawal;
      if (native && !await ports.withdrawNative?.(row.fromConversationId, row.fromOperationId)) { complete = false; continue; }
      if (row.outcome === "awaiting-seat") withdrawal = "withdrawn";
      else if (original) {
        if (original.receipt.status === "failed" && original.receipt.reason !== SEND_SEAT_REVOKED_REASON && !native) {
          row = await save({ ...row, outcome: "dropped", payload: undefined }, registry); continue;
        }
        withdrawal = await withdrawRuntimeWake(row.fromOperationId, SEND_SEAT_REVOKED_REASON, client);
      } else if (delivery?.state === "held" || (sender && delivery?.state === "assigned" && delivery.attempts === 0)) withdrawal = "withdrawn";
      else if (delivery?.state === "failed" && delivery.error === SEND_SEAT_REVOKED_REASON) withdrawal = "withdrawn";
      else { complete = false; continue; }
      if (withdrawal !== "withdrawn") {
        const after = await client.operationStatus(row.fromOperationId);
        const landed = after && ["delivered", "turn-started", "steered"].includes(after.receipt.status);
        row = await save({ ...row, outcome: landed ? "dropped" : withdrawal === "too-late" ? "too-late" : "unknown", ...(landed ? { payload: undefined } : {}) }, registry);
        if (!landed) complete = false;
        continue;
      }
      if (delivery && delivery.state !== "failed" && delivery.state !== "delivered") {
        const ended = original
          ? await registry.deliveryWrite({ label: "delivery.seat-channel", operationId: row.fromOperationId },
            () => registry.recordDeliveryOutcome(delivery.id, "failed", SEND_SEAT_REVOKED_REASON, "lost"))
          : await registry.deliveryWrite({ label: "delivery.seat-channel", operationId: row.fromOperationId },
            () => registry.withdrawHeldDelivery(delivery.id, row.fromOperationId, SEND_SEAT_REVOKED_REASON, !!sender));
        if (!ended.acquired) { complete = false; continue; }
        if (original) {
          const settled = ended.value;
          if (typeof settled === "string") {
            row = await save({ ...row, outcome: "unknown" }, registry);
            complete = false;
            continue;
          }
          if (settled.state === "delivered" || deliveryMayHaveArrived(registry.deliverySnapshotForOperation(settled.command.operationId), settled)) {
            row = await save({ ...row, outcome: "dropped", payload: undefined }, registry);
            continue;
          }
          if (settled.state !== "failed" || settled.error !== SEND_SEAT_REVOKED_REASON) {
            row = await save({ ...row, outcome: settled.state === "delivery-uncertain" ? "too-late" : "unknown" }, registry);
            complete = false;
            continue;
          }
        } else if (typeof ended.value !== "string" || ended.value !== "withdrawn") {
          row = await save({ ...row, outcome: ended.value === "too-late" ? "too-late" : "unknown" }, registry);
          complete = false;
          continue;
        }
      }
      const operationOwner = registry.deliverySnapshotForOperation(row.fromOperationId).deliveryOperationOwners[row.fromOperationId];
      if (operationOwner?.directAdmission || operationOwner?.retryOfOperationId) {
        const settled = await registry.deliveryWrite({ label: "delivery.seat-channel", operationId: row.fromOperationId },
          () => registry.settleDirectAdmission(row.fromOperationId, "failed", SEND_SEAT_REVOKED_REASON, "lost"));
        if (!settled.acquired) { complete = false; continue; }
      }
      if (row.class !== "channel") {
        if (row.clientMessageId?.startsWith(keys.spawn) && row.payload?.origin?.kind === "agent" && row.payload.origin.conversationId) {
          const { reopenRevokedSpawnNotice } = await import("@/lib/spawnNotice/store");
          await reopenRevokedSpawnNotice(row.payload.origin.conversationId, row.fromOperationId);
        }
        row = await save({ ...row, outcome: row.class === "owner" ? "owner" : "dropped", payload: undefined }, registry); continue;
      }
      if (!row.payload) { complete = false; continue; }
      const clientMessageId = seatRedirectKey(row.fromOperationId);
      if (row.toConversationId && row.toOperationId) {
        const admission = registry.deliveryAdmissionForKey(row.toConversationId, clientMessageId);
        const journal = await client.operationStatus(row.toOperationId);
        if (admission.outcome === "admitted" || journal?.receipt.conversationId === row.toConversationId) {
          stampRedirectAuthor(row);
          row = await save({ ...row, outcome: "redirected", payload: undefined }, registry);
          continue;
        }
        if (admission.outcome !== "not-executed") { complete = false; continue; }
      }
      const seat = currentSeat(row.project);
      if (!seat) {
        const expired = ports.now() - Date.parse(row.at) >= 24 * 60 * 60_000;
        row = await save({ ...row, outcome: expired ? "dropped" : "awaiting-seat", ...(expired ? { payload: undefined } : {}) }, registry);
        complete &&= expired;
        continue;
      }
      if (!ports.ownsTraffic()) return false;
      row = { ...row, toConversationId: seat.conversationId!, toOperationId: clientMessageId.replace("seat-redirect:", "seat_redirect_") };
      row = await save(row, registry);
      if (!active(row) || row.toConversationId !== seat.conversationId) { complete = false; continue; }
      const text = `${seatRedirectNote(row.sentAt ?? row.at, row.revokedAt)}\n${row.payload!.text}`;
      const binding = sourceBinding;
      const senderCanReach = () => !sender || !!binding && row.payload?.origin?.role === "legatus" && row.payload.origin.conversationId === sender
        && canonicalOrchestratorProject(binding.project) === canonicalOrchestratorProject(row.project) && legatusSenderAllowed(binding);
      if (!senderCanReach() || !admitRedirectMember(row)) {
        await save({ ...row, outcome: "dropped", reason: "The sender no longer has access to this project.", payload: undefined }, registry);
        continue;
      }
      const guard = () => {
        if (!ports.ownsTraffic()) throw new Error("seat channel release no longer owns traffic");
        if (sender && (!senderCanReach() || currentSeat(row.project)?.seatEpoch !== seat.seatEpoch))
          throw new Error("Legatus access or the recipient changed before redirection");
        if (!admitRedirectMember(row)) throw new Error("redirecting member is no longer active");
      };
      if (binding && !await bindLegatusRelay({ ...binding, operation: row.toOperationId!, recipient: seat.conversationId!,
        recipient_epoch: seat.seatEpoch })) { complete = false; continue; }
      guard();
      const result = await ports.enqueue({ ...row.payload!, text, path: seat.path ?? "", conversationId: seat.conversationId!,
        clientMessageId, operationId: row.toOperationId, policy: "steer-or-queue",
        admissionGuard: guard, ...(sender ? { recoveryAuthorityGuard: guard, turnId: null } : {}) });
      if (result?.ok && result.operationId) {
        stampRedirectAuthor(row);
        row = { ...row, outcome: "redirected", toOperationId: result.operationId, toConversationId: seat.conversationId!, payload: undefined };
        row = await save(row, registry);
      } else complete = false;
    }
    return complete;
  });
}
/** Admit this sender’s earlier redirects to the successor before a fresh send.
 * On the serving Viewer the channel already tracks the outstanding rotations. */
export async function settleEarlierLegatusRedirects(project: string, sender: string, ports: Pick<SeatChannelPorts, "enqueue">): Promise<boolean> {
  const seat = currentSeat(project);
  if (!seat) return false;
  const earlier = earlierRelayBindings(sender, project, seat.seatEpoch);
  if (!earlier.length) return true;
  const [{ agentRegistry }, { runtimeHostClient }] = await Promise.all([import("@/lib/agent/registry"), import("@/lib/runtime/client")]);
  const registry = agentRegistry();
  const client = runtimeHostClient();
  for (const binding of earlier) {
    if (binding.payload_pending) {
      // The registry can commit just before a Viewer exit or a rotation.
      // Recapture that reservation before working on any later predecessor.
      if (!registry.hasLegatusReservation(binding.operation)) continue;
      await finishRelayReservation(binding.operation);
    }
    const revocation = relaySeatRevocation(binding.recipient, binding.recipient_epoch);
    if (!revocation || canonicalOrchestratorProject(revocation.project) !== project || !await reconcileRevocation(revocation, { registry, client, ...ports,
      ownsTraffic: viewerReleaseOwnsTraffic, now: Date.now, withdrawNative: state().withdrawNative }, binding.operation)) return false;
    await finishRelayPredecessor(binding.operation);
  }
  if (earlier.length === 32) return !earlierRelayBindings(sender, project, seat.seatEpoch)
    .some(binding => !binding.payload_pending || registry.hasLegatusReservation(binding.operation));
  return true;
}

export function setSeatChannelNativeWithdrawal(next: ChannelState["withdrawNative"]): void { state().withdrawNative = next; }
function schedule(): void {
  const shared = state();
  if (shared.timer || shared.running || !shared.started) return;
  shared.timer = setTimeout(() => {
    shared.timer = undefined;
    shared.running = run().catch(error => console.error("[seat channel] reconcile failed", error instanceof Error ? error.message : String(error)))
      .finally(() => { shared.running = undefined; if (shared.pending.size || shared.resumeAgenda || shared.relayProjects?.size) schedule(); });
  }, 1000);
  shared.timer.unref?.();
}
async function run(): Promise<void> {
  if (!viewerReleaseOwnsTraffic()) return;
  const shared = state();
  const boot = shared.resumeAgenda;
  const projects = shared.relayProjects;
  if (boot || projects?.size) {
    shared.resumeAgenda = false;
    shared.relayProjects = new Set();
    try {
      const { resumeLegatusMessages } = await import("@/app/api/conversation-host/legatusSeatMessage");
      const retry = await resumeLegatusMessages(viewerReleaseOwnsTraffic, boot ? undefined : projects);
      for (const project of retry) shared.relayProjects.add(project);
    } catch (error) {
      shared.resumeAgenda ||= boot;
      for (const project of projects ?? []) shared.relayProjects.add(project);
      console.error("[seat channel] Legatus relay recovery failed", error instanceof Error ? error.message : String(error));
    }
  }
  const [{ agentRegistry }, { runtimeHostClient }, { enqueueStructuredMessage }] = await Promise.all([
    import("@/lib/agent/registry"), import("@/lib/runtime/client"), import("@/lib/runtime/structuredMessageDelivery"),
  ]);
  const client = runtimeHostClient();
  if (!client) return;
  const noticed = shared.noticed ??= new Set();
  for (const [key, revocation] of [...state().pending].slice(0, 8)) {
    try {
      if (!noticed.has(key)) try {
        if (await noticeRetiredSeat(revocation, { registry: agentRegistry(), client, enqueue: enqueueStructuredMessage,
          settleSuccessor: async project => {
            const { reconcileActiveOrchestratorSeat } = await import("./seatCommand");
            await reconcileActiveOrchestratorSeat(project);
          } })) noticed.add(key);
      } catch (error) { // The redirects below go on; the notice is tried again.
        console.error("[seat channel] retirement notice failed", error instanceof Error ? error.message : String(error));
      }
      if (await reconcileSeatChannel(revocation, { registry: agentRegistry(), client, enqueue: enqueueStructuredMessage,
        ownsTraffic: viewerReleaseOwnsTraffic, now: Date.now, withdrawNative: state().withdrawNative }) && noticed.has(key)) {
        state().pending.delete(key);
        noticed.delete(key);
        queueRelayProject(revocation.project);
      }
    } finally {
      if (state().pending.get(key) === revocation) { state().pending.delete(key); state().pending.set(key, revocation); }
    }
  }
}
function queueRelayProject(project: string): void {
  (state().relayProjects ??= new Set()).add(project);
  schedule();
}
function queueRevocations(revocations: readonly OrchestratorRevocation[]): void {
  for (const row of revocations) state().pending.set(`${row.project}:${row.seatEpoch}`, row);
  schedule();
}
/** The shell fence follows the store at once; the notice and the redirects
    keep their one-second schedule. A failed refresh is repeated until it
    succeeds: a record left behind refuses the shell of a working seat. */
function publishRetirements(revocations: readonly OrchestratorRevocation[]): void {
  const records = state().records ??= { retired: new Set(), failures: 0 };
  clearTimeout(records.timer);
  records.timer = undefined;
  const retired = [...new Set([...records.retired, ...revocations.map(row => row.conversationId)])];
  records.retired.clear();
  void import("@/lib/agent/registry")
    .then(({ agentRegistry }) => refreshRetiredSeatRecords(agentRegistry(), retired))
    .then(() => { records.failures = 0; }, error => {
      console.error("[seat channel] retired seat records failed", error instanceof Error ? error.message : String(error));
      for (const id of retired) records.retired.add(id);
      records.timer ??= setTimeout(() => publishRetirements([]), Math.min(10_000, 1000 * 2 ** records.failures++));
      records.timer.unref?.();
    });
}
export function startSeatChannel(): void {
  withViewerOperation("orchestrator.seat-channel", () => {
    if (state().started) return;
    state().started = true;
    state().resumeAgenda = true;
    onSeatChannelChange(revocations => { publishRetirements(revocations); queueRevocations(revocations); });
    onLegatusRelayChange(queueRelayProject);
    const recent = orchestratorRevocations().filter(row => Date.now() - Date.parse(row.revokedAt) < 24 * 60 * 60_000);
    publishRetirements(recent);
    queueRevocations(recent);
    // Persisted open rows are also resumed after their revocation ages out of the boot window.
    for (const row of collection()?.snapshotForController() ?? []) queueRevocations([{
      project: row.project, conversationId: row.fromConversationId, seatEpoch: row.revokedSeatEpoch, revokedAt: row.revokedAt,
    }]);
  });
}
