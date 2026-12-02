import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { existsSync } from "node:fs";
import { statePath } from "@/lib/configDir";
import { hasRequesterRelayCustody } from "@/lib/externalRelay/ownerAuthority";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { orchestratorSeatSlotFor } from "@/lib/orchestrator/seats";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import type { SeatAgendaEntry } from "./seatAgenda";
import { peekSeatTickState } from "./seatTickState";

export interface LegatusRelayBinding {
  operation: string;
  sender: string;
  sender_epoch: number;
  project: string;
  recipient: string;
  recipient_epoch: number;
  digest: string;
  urgent: number;
}

const filename = () => statePath("state.sqlite");
function reader() {
  if (!existsSync(filename())) return null;
  const db = sharedStateReadonlyDatabase(filename());
  return db.query("SELECT 1 FROM sqlite_master WHERE name='legatus_relay'").get() ? db : null;
}

export function relayBinding(operation: string) {
  return reader()?.query<LegatusRelayBinding, [string]>("SELECT * FROM legatus_relay WHERE operation = ?").get(operation) ?? null;
}

export const LEGATUS_ACCESS_CHANGED = "legatus_seat_access_changed";

export function legatusDispatchAllowed(operation: string, origin: MessageOrigin | undefined, recipient: string, registry?: AgentRegistry): boolean {
  // A journal retry has its own id but inherits the original sender's grant.
  for (let depth = 0; operation.startsWith("retry_"); depth++) {
    if (depth >= 32) return false;
    const source = (registry ?? agentRegistry()).deliveryRetrySource(operation);
    if (!source) return origin?.role !== "legatus";
    operation = source;
  }
  if (!operation.startsWith("legatus_") && !operation.startsWith("seat_redirect_")) return true;
  const binding = relayBinding(operation);
  if (!binding) return operation.startsWith("seat_redirect_") && origin?.role !== "legatus";
  if (origin?.role !== "legatus" || origin.conversationId !== binding.sender || recipient !== binding.recipient) return false;
  const destination = orchestratorSeatSlotFor(binding.project).active;
  return destination?.conversationId === recipient && destination.seatEpoch === binding.recipient_epoch && legatusSenderAllowed(binding);
}

export function legatusSenderAllowed(binding: LegatusRelayBinding): boolean {
  const seat = currentLegatusSeat(binding.sender);
  return !!seat && seat.seatEpoch === binding.sender_epoch && legatusSeatProjectAccess(seat)(canonicalProject(binding.project))
    && (!binding.urgent || !hasRequesterRelayCustody(binding.sender));
}

export async function bindLegatusRelay(binding: LegatusRelayBinding, legacyAgendaId?: string): Promise<boolean> {
  if (!reader()) await initializeStateCollectionsAsync(filename(), []);
  return stateTransactionAsync(filename(), "legatus-relay.bind", db => {
    const agendaId = binding.operation.replace(/^legatus_/, "agenda_");
    if (agendaId !== legacyAgendaId && db.query("SELECT 1 FROM seat_agenda WHERE id = ?").get(agendaId)) return false;
    db.query(`INSERT INTO legatus_relay(operation,sender,sender_epoch,project,recipient,recipient_epoch,digest,urgent)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(operation) DO NOTHING`).run(binding.operation, binding.sender, binding.sender_epoch,
      binding.project, binding.recipient, binding.recipient_epoch, binding.digest, binding.urgent);
    // A previous Viewer may have stopped between the binding and the transport
    // reservation. Only a new recipient epoch can take that unreserved binding.
    const previous = db.query<LegatusRelayBinding, [string]>("SELECT * FROM legatus_relay WHERE operation = ?").get(binding.operation)!;
    if (previous.sender !== binding.sender || previous.sender_epoch !== binding.sender_epoch || previous.digest !== binding.digest
      || canonicalProject(previous.project) !== canonicalProject(binding.project) || previous.urgent !== binding.urgent) return false;
    if (previous.recipient_epoch < binding.recipient_epoch
      && !agentRegistry().hasDeliveryOperation(binding.operation)) {
      db.query("UPDATE legatus_relay SET recipient = ?, recipient_epoch = ?, outstanding = 1 WHERE operation = ?")
        .run(binding.recipient, binding.recipient_epoch, binding.operation);
      return true;
    }
    return previous.recipient_epoch === binding.recipient_epoch && previous.recipient === binding.recipient;
  });
}

export function earlierRelayBindings(sender: string, project: string, epoch: number) {
  return reader()?.query<LegatusRelayBinding, [string, string, number]>(`SELECT * FROM legatus_relay
    WHERE outstanding = 1 AND sender = ? AND project IN (SELECT value FROM json_each(?)) AND recipient_epoch < ?
    ORDER BY recipient_epoch, seq LIMIT 32`).all(sender, JSON.stringify(projectAliasKeys(project)), epoch) ?? [];
}

export async function finishRelayPredecessor(operation: string) {
  await stateTransactionAsync(filename(), "legatus-relay.settle", db => {
    db.query("UPDATE legatus_relay SET outstanding = 0 WHERE operation = ?").run(operation);
  });
}

const legacyHead = `SELECT * FROM seat_agenda WHERE sender = ? AND target IN (SELECT value FROM json_each(?))
  AND kind = 'legatus-message' AND urgent = 1 AND pending IN (1, 2) ORDER BY seq LIMIT 1`;

/** The tick publishes its outstanding wake before its final pending-row guard.
 * Moving a free row to 2 fences a tick still composing that wake. */
export async function claimLegacyUrgent(sender: string, project: string) {
  if (!existsSync(filename())) return null;
  const db = sharedStateReadonlyDatabase(filename());
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='seat_agenda'").get()) return null;
  const keys = JSON.stringify(projectAliasKeys(project));
  if (!db.query(legacyHead).get(sender, keys)) return null;
  // Open the accounting reader before acquiring the writer on the same database.
  peekSeatTickState(project);
  return stateTransactionAsync(filename(), "legatus-relay.handoff", writer => {
    const row = writer.query<SeatAgendaEntry, [string, string]>(legacyHead).get(sender, keys);
    if (!row || row.pending === 2) return row;
    const state = peekSeatTickState(project);
    const wakes = [state.outstandingWake, ...(state.retiredWakes ?? []).map(entry => entry.wake)];
    if (state.itemsShown?.includes("seat-agenda:" + row.id) || wakes.some(wake => wake?.commit.itemsShown?.includes("seat-agenda:" + row.id))) return "tick" as const;
    writer.query("UPDATE seat_agenda SET pending = 2 WHERE id = ? AND pending = 1").run(row.id);
    return row;
  });
}

export async function finishLegacyHandoff(id: string) {
  await stateTransactionAsync(filename(), "legatus-relay.handoff-complete", db => {
    db.query("UPDATE seat_agenda SET pending = 3, text = '' WHERE id = ? AND pending = 2").run(id);
  });
}

export function pendingLegacyRoutes() {
  if (!existsSync(filename())) return [];
  const db = sharedStateReadonlyDatabase(filename());
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='seat_agenda'").get()) return [];
  return db.query<{ sender: string; target: string; text: string }, []>(`SELECT sender, target, text FROM seat_agenda
    WHERE kind = 'legatus-message' AND urgent = 1 AND pending IN (1, 2) GROUP BY sender, target`).all();
}
