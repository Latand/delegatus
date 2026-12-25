import { SeatRevocationStoreUnavailableError } from "./seatAuthority";
import { readOrchestratorSeatStore } from "./seatStore";
import type { OrchestratorRevocation, OrchestratorSeatFile } from "./seatRecords";

/* Whether a conversation may start new work. The rule is the one recipients
   already follow (`./seats`): an identity is retired while its newest
   revocation stands at or above every active seat naming it, and only a new
   designation lifts that. Read straight from the store, so an MCP process that
   never built the recipient index answers the same as the serving Viewer. */

export interface SeatRetirement {
  project: string;
  conversationId: string;
  seatEpoch: number;
  revokedAt: string;
  /** The seat holding the project now; null while nobody does. */
  successorConversationId: string | null;
}

// The store hands out one immutable view per revision, so one index per view.
let indexed: { file: OrchestratorSeatFile; active: Map<string, number>; retired: Map<string, OrchestratorRevocation> } | undefined;

function executionIndex() {
  const { file } = readOrchestratorSeatStore(["slots", "revocations"]);
  if (!file) throw new SeatRevocationStoreUnavailableError();
  if (indexed?.file === file) return indexed;
  const active = new Map<string, number>();
  const retired = new Map<string, OrchestratorRevocation>();
  for (const seat of Object.values(file.seats)) {
    if (seat.conversationId && seat.state === "active") {
      active.set(seat.conversationId, Math.max(seat.seatEpoch, active.get(seat.conversationId) ?? 0));
    }
  }
  for (const row of file.revocations) {
    if ((retired.get(row.conversationId)?.seatEpoch ?? 0) < row.seatEpoch) retired.set(row.conversationId, row);
  }
  return indexed = { file, active, retired };
}

/** Whether any seat was ever replaced here. */
export function anySeatRetired(): boolean {
  return executionIndex().retired.size > 0;
}

/** `ids` is every recorded id of one conversation, aliases included. Throws
    while the record cannot be read, for callers that act on "not retired". */
export function seatRetirement(ids: readonly string[]): SeatRetirement | null {
  const { file, active, retired } = executionIndex();
  let latest: OrchestratorRevocation | undefined;
  let held = 0;
  for (const id of ids) {
    held = Math.max(held, active.get(id) ?? 0);
    const row = retired.get(id);
    if (row && (!latest || latest.seatEpoch < row.seatEpoch)) latest = row;
  }
  if (!latest || held > latest.seatEpoch) return null;
  return { project: latest.project, conversationId: latest.conversationId, seatEpoch: latest.seatEpoch, revokedAt: latest.revokedAt,
    successorConversationId: file.seats[latest.project]?.conversationId ?? null };
}

export function seatRetirementMessage(retirement: SeatRetirement): string {
  return `This orchestrator was replaced and may start nothing new. ${retirement.successorConversationId
    ? `The current orchestrator is ${retirement.successorConversationId}`
    : "The project has no current orchestrator"}; reads still work and work accepted before the change finishes.`;
}

/** The retirement the record proves. A record that cannot be read proves none:
    most callers never held a seat, so it stops nobody's work. */
export function provenSeatRetirement(ids: readonly string[]): SeatRetirement | null {
  try { return seatRetirement(ids); }
  catch { return null; }
}

export function seatExecutionRefusal(ids: readonly string[]): string | null {
  const retirement = provenSeatRetirement(ids);
  return retirement && seatRetirementMessage(retirement);
}
