import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";

import { authorizedManagerSeats, type ManagerAuthoritySources } from "./authority";
import { productionManagerAuthoritySources } from "./managerAuthoritySources";
import type { OrchestratorSeat } from "./seatRecords";
import { readOrchestratorSeatClaims } from "./seatStore";
import { canonicalOrchestratorProject } from "./seats";

/**
 * Which conversation a project's seat stands for right now.
 *
 * A stored slot is a record of a designation. Whether it still grants anything
 * is the manager rule's decision (`authorizedManagerSeats`): a revocation at or
 * above its epoch, a successor conversation, or a claim in another project each
 * end it. The answer reads that slot, that conversation's claims and
 * revocations, and one registry record.
 */
export interface SeatDiscovery {
  project: string;
  active: OrchestratorSeat | null;
  pending: OrchestratorSeat | null;
  /** `current`: the seat stands. `launching`: designated, no transcript yet.
      `revoked`: ended by a revocation or a successor. `conflicting`: two
      records contradict each other, so nothing is granted. `unrecorded`: the
      registry holds no such conversation. `vacant`: no slot. */
  grant: "vacant" | "current" | "launching" | "revoked" | "conflicting" | "unrecorded";
}

export class SeatAuthorityUnavailableError extends Error {}

export function discoverSeat(project: string, registry: AgentRegistry = agentRegistry()): SeatDiscovery {
  const canonical = canonicalOrchestratorProject(project);
  const { file } = readOrchestratorSeatClaims({ project: canonical,
    conversations: winner => winner?.conversationId ? registry.conversationIdsOf(winner.conversationId) : [] });
  if (!file) throw new SeatAuthorityUnavailableError("orchestrator seat authority is unavailable");
  const active = file.seats[canonical] ?? null;
  const pending = file.pending[canonical] ?? null;
  const answer = (grant: SeatDiscovery["grant"]): SeatDiscovery => ({ project: canonical, active, pending, grant });
  if (!active?.conversationId) return answer("vacant");

  const id = registry.canonicalConversationId(active.conversationId as `conversation_${string}`);
  const claims = Object.values(file.seats);
  const sources: ManagerAuthoritySources = { ...productionManagerAuthoritySources(registry),
    activeSeats: () => claims, revocations: () => file.revocations };
  const facts = sources.conversationFacts(id);
  if (authorizedManagerSeats({ ...sources, conversationFacts: () => facts }, id).length) return answer("current");
  // The same rule without the registry facts says which half refused it.
  const claimed = authorizedManagerSeats({ ...sources, conversationFacts: () => ({ superseded: false, hasGeneration: true, project: null }) }, id);
  if (!claimed.length) {
    return answer(claims.some(seat => seat.project !== canonical && seat.conversationId
      && registry.canonicalConversationId(seat.conversationId as `conversation_${string}`) === id) ? "conflicting" : "revoked");
  }
  if (!facts) return answer("unrecorded");
  if (facts.superseded) return answer("revoked");
  return answer(facts.hasGeneration ? "conflicting" : "launching");
}

/** Whether two reads found the same designation, for the check before release. */
export function sameSeatDiscovery(left: SeatDiscovery, right: SeatDiscovery): boolean {
  const mark = (found: SeatDiscovery) => JSON.stringify([found.project, found.grant,
    ...[found.active, found.pending].map(seat => seat && [seat.conversationId, seat.path, seat.seatEpoch, seat.state, seat.intent.clientRequestId])]);
  return mark(left) === mark(right);
}
