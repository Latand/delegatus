import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { agentRegistry } from "@/lib/agent/registry";

import type { AuthorizedManagerSeat } from "./authority";
import type { SeatWriteRefusal } from "./seatMutationGate";
import { canonicalOrchestratorProject, orchestratorSeatFor, orchestratorSeatSlotFor, orchestratorSeatWriteStanding, type OrchestratorSeat } from "./seats";

/** The revocation record could not be read before a write was admitted. */
export class SeatRevocationStoreUnavailableError extends Error {
  constructor(unreadable: readonly string[] = []) {
    super(unreadable.length
      ? `orchestrator seat revocations are unavailable: ${unreadable.length} stored seat ${unreadable.length === 1 ? "row" : "rows"} cannot be read; tell the operator, and retry the same request after the repair`
      : "orchestrator seat revocations are unavailable; retry the same request after the store recovers");
    this.name = "SeatRevocationStoreUnavailableError";
  }
}

/** A conversation whose seat revocation stands, and who holds that project now. */
export interface RevokedSeat {
  conversationId: string;
  project: string;
  successorConversationId: string | null;
}

/** Every id one conversation is known by, the given one included: an identity
    migration rewrites what a live host answers to, and a seat row keeps the id
    it was written with. */
export type ConversationIdentities = (id: string) => readonly string[];
export const registryIdentities: ConversationIdentities = id => agentRegistry().conversationIdentities(id as `conversation_${string}`);

/** The operator's own session, proven by the registry (#5490). It writes for
    the operator, so no seat record decides for it. */
function operatorSession(identities: readonly string[]): boolean {
  try {
    const { rootConversationId } = agentRegistry().mcpCallerSnapshot(identities[0] ?? null, [], process.env.LLV_ROOT_CONVERSATION_ID?.trim() || null);
    return !!rootConversationId && identities.includes(rootConversationId);
  } catch { return false; }
}

/** Only a conversation that still has a standing seat revocation is one. A
    pending designation of it lifts nothing until it commits. */
export function revokedSeat(conversationId: string | null, identitiesOf: ConversationIdentities = id => [id]): RevokedSeat | null {
  if (!conversationId) return null;
  const identities = identitiesOf(conversationId);
  const standing = orchestratorSeatWriteStanding(identities);
  if (standing.kind === "clear" || operatorSession(identities)) return null;
  if (standing.kind === "unknown") throw new SeatRevocationStoreUnavailableError(standing.unreadable);
  return { conversationId, project: standing.project, successorConversationId: standing.successorConversationId };
}

export function revokedSeatMessage(seat: RevokedSeat): string {
  return `orchestrator seat ${seat.conversationId} is revoked; current successor: ${seat.successorConversationId ?? "unavailable"}`;
}

export function revokedSeatPipelineRefusal(
  conversationId: string | null,
  identitiesOf?: ConversationIdentities,
): string | null {
  const seat = revokedSeat(conversationId, identitiesOf);
  return seat && revokedSeatMessage(seat);
}

function authorityUnavailable(cause: unknown): SeatWriteRefusal {
  const { message } = cause instanceof SeatRevocationStoreUnavailableError ? cause : new SeatRevocationStoreUnavailableError();
  return { code: "orchestrator_seat_authority_unavailable", status: 503, retryable: true, error: message };
}

/**
 * Whether this agent conversation may change anything, decided once for every
 * surface (#5490): the MCP tool policy and the HTTP mutation gate both ask
 * here. A record or an identity that cannot be read establishes no authority,
 * so the write is refused as retryable and nothing happens until it recovers.
 */
export function seatWriteRefusal(conversationId: string, identitiesOf?: ConversationIdentities): SeatWriteRefusal | null {
  let seat: RevokedSeat | null;
  try { seat = revokedSeat(conversationId, identitiesOf); }
  catch (error) { return authorityUnavailable(error); }
  return seat && { code: "orchestrator_seat_revoked", status: 403, retryable: false, error: revokedSeatMessage(seat), seat };
}

/** The same decision for an HTTP request, whose caller is the conversation its
    capability names. A request that names none is not an agent's. */
export function agentSeatWriteRefusal(request: Pick<Request, "headers">): SeatWriteRefusal | null {
  let conversationId: string | null;
  try { conversationId = callerConversationId(request); }
  catch (error) { return authorityUnavailable(error); }
  return conversationId === null ? null : seatWriteRefusal(conversationId, registryIdentities);
}

/** The designation that replaced this caller, or that it ordered itself, asked
    for again under its own key while the seat it made still stands. Nothing
    else a retired caller can name is its own: a launch under way belongs to
    whoever holds the project now. */
export function recordedReplacementOf(conversationId: string | null, project: string, clientRequestId: string, identitiesOf: ConversationIdentities): OrchestratorSeat | null {
  if (!conversationId || !clientRequestId) return null;
  const { active } = orchestratorSeatSlotFor(canonicalOrchestratorProject(project));
  if (active?.intent.clientRequestId !== clientRequestId) return null;
  const own = identitiesOf(conversationId);
  return [active.predecessorConversationId, active.triggeredBy?.conversationId].some(id => !!id && own.includes(id)) ? active : null;
}

/** A replaced seat speaking to the seat that holds its own project now, and to
    nobody else: the sender the relay records for that handoff. */
export function formerSeatHandoff(conversationId: string | null, project: string, identitiesOf?: ConversationIdentities): (AuthorizedManagerSeat & { successorConversationId: string }) | null {
  const seat = revokedSeat(conversationId, identitiesOf);
  if (!seat || canonicalOrchestratorProject(seat.project) !== canonicalOrchestratorProject(project)) return null;
  const successor = orchestratorSeatFor(seat.project).active?.conversationId;
  return successor ? { conversationId: seat.conversationId, path: null, project: seat.project, successorConversationId: successor } : null;
}
