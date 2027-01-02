import { dirname, join } from "node:path";
import type { AgentRegistry, AgentRegistryEntry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import type { ProcessIdentity } from "@/lib/processIdentity";
import { FileRuntimeEventStore, hostTurnRecordIdentity } from "@/lib/runtime/eventStore";
import { projectEngineHostEvent } from "@/lib/runtime/engineHostEvents";
import type { RuntimeEvent } from "@/lib/runtime/engineHost";
import type { RuntimeHostClient } from "@/lib/runtime/client";

export type TurnJournalClient = Pick<RuntimeHostClient, "readSession" | "producerCursor" | "appendSessionFenced">;

/** Project a matched native completion after the Viewer that owned its stdio
 * died. The session ledger is written first so a transport error can replay
 * the same producer sequence. Delivery consumption still requires its own
 * native receipt.
 */
export async function recoverClaudeTurnEnd(
  registry: AgentRegistry,
  entry: AgentRegistryEntry,
  conversationId: string,
  turnId: string,
  terminalAt: number,
  owner: ProcessIdentity,
  client: TurnJournalClient | null,
  current: (checkSourceLedger?: boolean) => boolean,
): Promise<(() => boolean) | null> {
  const { sessionId } = entry.key;
  const directory = join(dirname(registry.filename), "structured-host-events");
  const identity = hostTurnRecordIdentity(sessionId, directory);
  if (identity === "absent") return current;
  if (identity === "unreadable") return null;
  const eventStore = new FileRuntimeEventStore(directory);
  const turn: { id: string | null; end: Extract<RuntimeEvent, { kind: "turn-ended" }> | null } = { id: null, end: null };
  // Stream the ledger outside the operation lock. The short append verifies
  // the file identity again and preserves the existing producer sequence.
  const lastSeq = await eventStore.scan(sessionId, event => {
    if (event.kind === "turn-started") {
      turn.id = event.turnId;
      turn.end = null;
    } else if (event.kind === "turn-ended" && event.turnId === turn.id) {
      turn.end = event;
    }
  });
  const ledger = await registry.withOperationLock(entry.key, owner, async () => {
    if (!current() || hostTurnRecordIdentity(sessionId, directory) !== identity) return false;
    if (!turn.id) return null;
    if (turn.id !== turnId || lastSeq < entry.structuredHost!.eventCursor) return false;
    if (turn.end && turn.end.status !== "completed") return null;
    const ended = turn.end ?? { kind: "turn-ended" as const, turnId, seq: lastSeq + 1,
      status: "completed" as const, accountingAt: new Date(terminalAt).toISOString() };
    if (!turn.end) eventStore.append(sessionId, ended, { identity, lastSeq });
    const written = hostTurnRecordIdentity(sessionId, directory);
    return written !== "absent" && written !== "unreadable" && { ended, identity: written };
  }, { waitMs: 0 });
  if (ledger === null) return current;
  if (!ledger || !client?.readSession || !client.appendSessionFenced) return null;
  const stillCurrent = () => current(false) && hostTurnRecordIdentity(sessionId, directory) === ledger.identity;
  // Only the append needs exclusive admission. An fsync can outlive the
  // subject deadline. Prove durability even on replay, and reject a changed
  // ledger or expired observation on either side of the wait.
  if (!stillCurrent()) return null;
  await eventStore.syncExisting(sessionId);
  if (!stillCurrent()) return null;
  const key = sessionKeyId(entry.key);
  const event = projectEngineHostEvent(conversationId, key, ledger.ended);
  if (!event?.producer) return null;
  try {
    const session = await client.readSession({ conversationId });
    if (!stillCurrent() || !session || sessionKeyId(session.sessionKey) !== key
      || (session.activeTurnId !== null && session.activeTurnId !== turnId)) return null;
    const writerClaim = entry.claimOwner ? `${entry.claimOwner}:${entry.structuredHost!.writerClaimEpoch}` : null;
    if (session.writerClaim && session.writerClaim !== writerClaim) return null;
    const cursor = await client.producerCursor(event.producer.kind, `engine-host:${key}:`);
    if (!stillCurrent()) return null;
    if (cursor < ledger.ended.seq) {
      await client.appendSessionFenced({ ...event, occurredAt: ledger.ended.accountingAt ?? new Date(terminalAt).toISOString(),
        expectedSessionRevision: session.revision });
    }
    return stillCurrent;
  } catch {
    return null;
  }
}
