import type { AgentRegistry } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";

import type { DeliveryProgressPort } from "./recordWait";
import type { NativeQueueRecord } from "./nativeQueueContracts";

/**
 * Settles the send behind a native queue entry once Codex proved it delivered
 * or the entry was removed or refused before a write (docs/design/delivery-progress-and-drain.md, C3,
 * A8): the reservation of an ordinary queue send the journal converted, or
 * the direct-admission row of a Queue-for-Codex hand-off. The write waits for
 * the registry lock off the loop; one the lock refused leaves the send open,
 * and the settlement sweep ends it from the journal, which already holds the
 * entry's ending.
 */
export async function settleNativeQueueEntry(
  registry: AgentRegistry,
  entry: Pick<NativeQueueRecord, "conversationId" | "entryId" | "state"> & { reason?: string | null },
  progress: Pick<DeliveryProgressPort, "settle"> | null = null,
): Promise<boolean> {
  const removed = entry.state === "removed" || entry.state === "refused";
  const state = removed ? "failed" : "delivered";
  const reason = entry.state === "refused" ? entry.reason ?? null : removed ? "delivery-discarded" : null;
  const disposition = entry.state === "refused" ? "lost" : removed ? undefined : "delivered";
  const owner = registry.deliverySnapshotForOperation(entry.entryId).deliveryOperationOwners[entry.entryId];
  // Replayed committed proofs need no further registry write once its sender
  // agrees. A lost progress update can still be repaired below.
  if (owner?.terminalState === state && (removed ? owner.terminalReason === reason : owner.terminalDisposition === "delivered")) {
    try { progress?.settle?.(entry.entryId, state, reason); } catch { /* Progress never fails settlement. */ }
    return true;
  }
  const correlation = { label: "delivery.native-settle", operationId: entry.entryId };
  const written = owner?.directAdmission
    ? await registry.deliveryWrite(correlation, () => registry.settleDirectAdmission(entry.entryId, state, reason, disposition))
    : await registry.deliveryWrite(correlation, () => registry.recordDeliveryOutcomeForOperation(
      entry.conversationId as ViewerConversationId, entry.entryId, state, reason, disposition));
  if (!written.acquired) return false;
  try { progress?.settle?.(entry.entryId, state, reason); }
  catch { /* A progress record never fails a settlement. */ }
  return true;
}
