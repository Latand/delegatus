import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import type { RegistryFile } from "@/lib/agent/registry";
import { seatRole } from "@/lib/roleFrames";

import type { DeliveredMessageProvenance } from "./messageOrigin";

/*
 * A seat's message in another conversation's feed names the seat that sent it.
 * Every seat stamps its sends with the role word `orchestrator`, and that word
 * is also the relay's ownership token (`boundRelay` in the registry, the relay's
 * idempotency check), so it stays as stored. This read-time projection tells
 * Legatus's seat apart by the sending conversation's own project
 * (`seatRole`), the same rule the conversation frames use; a sender the
 * registry cannot place keeps the stored word.
 */

function senderProject(snapshot: RegistryFile, conversationId: string): string | null {
  const conversation = snapshot.conversations[conversationId as ViewerConversationId];
  if (!conversation) return null;
  return conversation.projectOwnership?.project ?? conversation.generations.at(-1)?.launchProfile?.project ?? null;
}

/** The provenance as the feed draws it: `orchestrator` becomes `legatus` when the sender is Legatus's seat. */
export function withSeatSenderRole<T extends Pick<DeliveredMessageProvenance, "senderRole" | "senderConversationId">>(provenance: T, snapshot: RegistryFile): T {
  if (provenance.senderRole !== "orchestrator" || !provenance.senderConversationId) return provenance;
  const role = seatRole(senderProject(snapshot, provenance.senderConversationId));
  return role === "orchestrator" ? provenance : { ...provenance, senderRole: role };
}

/** Each entry of a provenance answer through `withSeatSenderRole`, reading the registry once and only when a seat sent something. */
export function seatSenderRoles<T extends Pick<DeliveredMessageProvenance, "senderRole" | "senderConversationId">>(
  entries: readonly T[],
  snapshot: () => RegistryFile,
): T[] {
  if (!entries.some((entry) => entry.senderRole === "orchestrator" && entry.senderConversationId)) return [...entries];
  let registry: RegistryFile;
  try { registry = snapshot(); } catch { return [...entries]; }
  return entries.map((entry) => withSeatSenderRole(entry, registry));
}
