import { readOrchestratorSeatStore } from "./seatStore";
import type { OrchestratorRevocation, OrchestratorSeat, OrchestratorSeatFile } from "./seatRecords";

// The store returns an immutable view per revision. Index once, including
// retired ids: the first tool call can arrive long after a second designation.
let indexed: { file: OrchestratorSeatFile; active: Map<string, OrchestratorSeat>; retired: Map<string, OrchestratorRevocation[]> } | undefined;

function executionIndex() {
  const { file } = readOrchestratorSeatStore(["slots", "revocations"]);
  if (!file) throw new Error("orchestrator execution authority is unavailable");
  if (indexed?.file === file) return indexed;
  const active = new Map<string, OrchestratorSeat>();
  const retired = new Map<string, OrchestratorRevocation[]>();
  for (const seat of Object.values(file.seats)) {
    if (seat.conversationId && seat.state === "active") active.set(seat.conversationId, seat);
  }
  for (const row of file.revocations) {
    const rows = retired.get(row.conversationId) ?? [];
    rows.push(row);
    retired.set(row.conversationId, rows);
  }
  return indexed = { file, active, retired };
}

// A generation may first become a seat after launch. Its first retirement
// ends that authority forever, even across a pending or completed ABA.
export function generationRetirementCursor(ids: readonly string[]): number {
  const { retired } = executionIndex();
  let epoch = 0;
  for (const id of ids) for (const row of retired.get(id) ?? []) epoch = Math.max(epoch, row.seatEpoch);
  return epoch;
}

export function seatExecutionRefusal(ids: readonly string[], cursor = 0): string | null {
  const { file, active, retired } = executionIndex();
  let current: OrchestratorSeat | undefined;
  let latest: OrchestratorRevocation | undefined;
  let first: OrchestratorRevocation | undefined;
  for (const id of ids) {
    const seat = active.get(id);
    if (seat && (!current || seat.seatEpoch > current.seatEpoch)) current = seat;
    for (const row of retired.get(id) ?? []) {
      if (!latest || latest.seatEpoch < row.seatEpoch) latest = row;
      if (row.seatEpoch > cursor && (!first || first.seatEpoch > row.seatEpoch)) first = row;
    }
  }
  if (!latest) return null;
  if (current && current.seatEpoch > latest.seatEpoch
    && (!first || current.restoredFromEpoch === first.seatEpoch)) return null;
  const successor = current ?? file.seats[latest.project];
  return `orchestrator seat ${latest.conversationId} is revoked; current successor: ${successor?.conversationId ?? "unavailable"}${successor ? ` (epoch ${successor.seatEpoch})` : ""}`;
}
