import { orchestratorRevocations, orchestratorSeatFor, revokedOrchestratorSeatConversationsOrUnknown } from "./seats";

/** The revocation record could not be read before pipeline admission. */
export class SeatRevocationStoreUnavailableError extends Error {
  constructor() {
    super("orchestrator seat revocations are unavailable; retry the same request after the store recovers");
    this.name = "SeatRevocationStoreUnavailableError";
  }
}

/** A conversation whose seat revocation stands, and who holds that project now. */
export interface RevokedSeat {
  conversationId: string;
  project: string | null;
  successorConversationId: string | null;
}

/** Only a conversation that still has a standing seat revocation is one. */
export function revokedSeat(
  conversationId: string | null,
  resolveAlias: (id: string) => string = (id) => id,
): RevokedSeat | null {
  if (!conversationId) return null;
  const canonicalId = resolveAlias(conversationId);
  const revoked = revokedOrchestratorSeatConversationsOrUnknown(resolveAlias);
  if (revoked === null) throw new SeatRevocationStoreUnavailableError();
  if (!revoked.has(canonicalId)) return null;
  const revocation = orchestratorRevocations()
    .filter((entry) => resolveAlias(entry.conversationId) === canonicalId)
    .sort((left, right) => right.seatEpoch - left.seatEpoch)[0];
  const successor = revocation && (orchestratorSeatFor(revocation.project).active?.conversationId ?? revocation.successorConversationId);
  return { conversationId, project: revocation?.project ?? null, successorConversationId: successor ?? null };
}

export function revokedSeatMessage(seat: RevokedSeat): string {
  return `orchestrator seat ${seat.conversationId} is revoked; current successor: ${seat.successorConversationId ?? "unavailable"}`;
}

export function revokedSeatPipelineRefusal(
  conversationId: string | null,
  resolveAlias: (id: string) => string = (id) => id,
): string | null {
  const seat = revokedSeat(conversationId, resolveAlias);
  return seat && revokedSeatMessage(seat);
}
