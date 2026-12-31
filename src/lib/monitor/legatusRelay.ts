import { notifyLegatusRelay } from "@/lib/orchestrator/seatChannelSignal";
import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { yieldToRuntime } from "@/lib/cooperative";
import { statePath } from "@/lib/configDir";
import { linkedContext, seatMessageConnection } from "@/lib/links/linked";
import { sha } from "@/lib/links/state";
import { hasRequesterRelayCustody, relayRunPrincipal } from "@/lib/externalRelay/ownerAuthority";
import { currentLegatusSeat, legatusConversationPrincipal, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { orchestratorSeatIdentityForConversation, orchestratorSeatSlotFor } from "@/lib/orchestrator/seats";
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
  outstanding?: number;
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

/** A link spans the whole installation. Both the designation and an
 * adopted conversation must be unrestricted, including at final admission. */
export function mainLegatusSeat(conversationId: string | null) {
  const seat = currentLegatusSeat(conversationId);
  return conversationId && seat?.state === "active" && !seat.workspace
    && !legatusConversationPrincipal(seat) && relayRunPrincipal(conversationId) === null ? seat : null;
}

export const LEGATUS_ACCESS_CHANGED = "legatus_seat_access_changed";

export function legatusDispatchAllowed(operation: string, origin: MessageOrigin | undefined, recipient: string, registry?: AgentRegistry): boolean {
  // The receiving install stamped this connection. The same check applies
  // to held messages, journal retries and redirects after a rotation.
  const linked = origin?.linkedSeat;
  if (linked?.project === "legatus") {
    return origin?.kind === "agent" && origin.role === "legatus" && !!mainLegatusSeat(recipient)
      && linkedContext().links.some(link => link.install === linked.source?.installationId
        && sha(seatMessageConnection(link)) === linked.connectionId);
  }
  // A journal retry has its own id but inherits the original sender's grant.
  for (let depth = 0; operation.startsWith("retry_"); depth++) {
    if (depth >= 32) return false;
    const source = (registry ?? agentRegistry()).deliveryRetrySource(operation);
    if (!source) return origin?.role !== "legatus";
    operation = source;
  }
  if (!operation.startsWith("legatus_") && !operation.startsWith("seat_redirect_")) {
    if (origin?.role !== "legatus" || !origin.project) return true;
    const delivery = (registry ?? agentRegistry()).deliverySnapshotForOperation(operation).deliveryOperationOwners[operation];
    if (!delivery?.clientMessageId?.startsWith(seatMessageKeys.tick)) return false;
    const destination = orchestratorSeatIdentityForConversation(recipient);
    if (!destination) return false;
    const wake = legatusTickWakes(destination.project).find(row => row.clientMessageId === delivery.clientMessageId);
    const sender = currentLegatusSeat(origin.conversationId ?? null);
    const urgent = wake?.commit.urgentLegatus;
    return !!wake && !!sender?.conversationId && urgent?.conversationId === sender.conversationId
      && wake.conversationId === recipient && wake.seatEpoch === destination.seatEpoch
      && orchestratorSeatSlotFor(destination.project).active?.seatEpoch === wake.seatEpoch
      && (urgent.senderEpoch !== undefined ? sender.seatEpoch === urgent.senderEpoch
        : !sender.activatedAt || Date.parse(sender.activatedAt) <= Date.parse(wake.preparedAt ?? ""))
      && legatusSeatProjectAccess(sender)(destination.project) && !hasRequesterRelayCustody(sender.conversationId);
  }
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

export function relayPayload(operation: string) {
  const db = reader();
  if (!db?.query("SELECT 1 FROM sqlite_master WHERE name='legatus_outbox'").get()) return null;
  return db.query<{ client_key: string; text: string | null; failure: string | null }, [string]>(
    "SELECT client_key, text, failure FROM legatus_outbox WHERE operation = ?",
  ).get(operation);
}

export async function bindLegatusRelay(binding: LegatusRelayBinding, legacyAgendaId?: string,
  payload?: { key: string; text: string }, authorize?: () => void): Promise<boolean> {
  if (!reader()?.query("SELECT 1 FROM sqlite_master WHERE name='legatus_direct_agenda'").get())
    await initializeStateCollectionsAsync(filename(), []);
  return stateTransactionAsync(filename(), "legatus-relay.bind", db => {
    authorize?.();
    const agendaId = binding.operation.replace(/^legatus_/, "agenda_");
    if (agendaId !== legacyAgendaId && db.query("SELECT 1 FROM seat_agenda WHERE id = ?").get(agendaId)) return false;
    const inserted = db.query(`INSERT INTO legatus_relay(operation,sender,sender_epoch,project,recipient,recipient_epoch,digest,urgent)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(operation) DO NOTHING`).run(binding.operation, binding.sender, binding.sender_epoch,
      binding.project, binding.recipient, binding.recipient_epoch, binding.digest, binding.urgent);
    const previous = db.query<LegatusRelayBinding, [string]>("SELECT * FROM legatus_relay WHERE operation = ?").get(binding.operation)!;
    if (previous.sender !== binding.sender || previous.sender_epoch !== binding.sender_epoch || previous.digest !== binding.digest
      || canonicalProject(previous.project) !== canonicalProject(binding.project) || previous.urgent !== binding.urgent) return false;
    if (inserted.changes && payload) {
      db.query("INSERT INTO legatus_outbox (operation, client_key, text) VALUES (?, ?, ?)")
        .run(binding.operation, payload.key, payload.text);
    }
    if (previous.recipient_epoch < binding.recipient_epoch
      && !agentRegistry().hasLegatusReservation(binding.operation)
      && db.query("SELECT 1 FROM legatus_outbox WHERE operation = ? AND text IS NOT NULL").get(binding.operation)) {
      db.query("UPDATE legatus_relay SET recipient = ?, recipient_epoch = ? WHERE operation = ?")
        .run(binding.recipient, binding.recipient_epoch, binding.operation);
      return true;
    }
    return previous.recipient_epoch === binding.recipient_epoch && previous.recipient === binding.recipient;
  });
}

export function earlierRelayBindings(sender: string, project: string, epoch: number) {
  return reader()?.query<LegatusRelayBinding & { payload_pending: number }, [string, string, number]>(`SELECT relay.*,
      EXISTS (SELECT 1 FROM legatus_outbox WHERE operation = relay.operation AND text IS NOT NULL) AS payload_pending
    FROM legatus_relay AS relay WHERE outstanding = 1 AND sender = ? AND project IN (SELECT value FROM json_each(?))
      AND recipient_epoch < ? ORDER BY recipient_epoch, seq LIMIT 32`)
    .all(sender, JSON.stringify(projectAliasKeys(project)), epoch) ?? [];
}

export async function finishRelayPredecessor(operation: string) {
  await stateTransactionAsync(filename(), "legatus-relay.settle", db => {
    db.query("UPDATE legatus_relay SET outstanding = 0 WHERE operation = ?").run(operation);
  });
}

export function pendingRelayHead(sender: string, project: string) {
  return reader()?.query<LegatusRelayBinding & { text: string }, [string, string]>(`SELECT relay.*, outbox.text
    FROM legatus_relay AS relay JOIN legatus_outbox AS outbox USING(operation)
    WHERE relay.outstanding = 1 AND relay.sender = ? AND relay.project IN (SELECT value FROM json_each(?))
      AND outbox.text IS NOT NULL ORDER BY relay.seq LIMIT 1`).get(sender, JSON.stringify(projectAliasKeys(project))) ?? null;
}

export async function finishRelayReservation(operation: string) {
  await stateTransactionAsync(filename(), "legatus-relay.reserved", db => {
    db.query("UPDATE legatus_outbox SET text = NULL WHERE operation = ? AND text IS NOT NULL").run(operation);
  });
}

export async function refusePendingRelay(operation: string, reason: string) {
  await stateTransactionAsync(filename(), "legatus-relay.refuse", db => {
    const changed = db.query("UPDATE legatus_outbox SET text = NULL, failure = ? WHERE operation = ? AND text IS NOT NULL")
      .run(reason, operation);
    if (changed.changes) db.query("UPDATE legatus_relay SET outstanding = 0 WHERE operation = ?").run(operation);
  });
}

function legatusTickWakes(project: string) {
  const state = peekSeatTickState(project);
  return [state.outstandingWake, ...(state.retiredWakes ?? []).map(entry => entry.wake)].filter(wake => wake !== null);
}

const heldWake = (project: string, id: string) => {
  const marker = "seat-agenda:" + id;
  const state = peekSeatTickState(project);
  return state.itemsShown?.includes(marker) || state.outstandingWake?.commit.itemsShown?.includes(marker)
    || state.retiredWakes.some(entry => entry.wake.commit.itemsShown?.includes(marker));
};
const watcherState = process as typeof process & { __llvLegatusTickWaiters?: Map<string, string> };
const waitingOnTick = watcherState.__llvLegatusTickWaiters ??= new Map<string, string>();

export function resumeAfterLegatusTick(project: string): void {
  const id = waitingOnTick.get(project);
  if (!id) return;
  const row = reader()?.query<{ pending: number }, [string]>("SELECT pending FROM seat_agenda WHERE id = ?").get(id);
  if (row?.pending === 1 && heldWake(project, id)) return;
  waitingOnTick.delete(project);
  notifyLegatusRelay(project);
}

export async function refuseTickLegatusAgenda(conversation: string, key: string, operation?: string): Promise<void> {
  if (!key.startsWith(seatMessageKeys.tick)) return;
  const seat = orchestratorSeatIdentityForConversation(conversation);
  if (!seat) return;
  const wake = legatusTickWakes(seat.project).find(row => row.clientMessageId === key && row.conversationId === conversation
    && (!operation || !row.operationId || row.operationId === operation));
  if (!wake?.commit.urgentLegatus) return;
  const ids = (wake.commit.itemsShown ?? []).filter(version => version.startsWith("seat-agenda:"))
    .map(version => version.slice("seat-agenda:".length));
  if (!ids.length) return;
  await stateTransactionAsync(filename(), "legatus-relay.tick-refused", db => {
    db.query(`UPDATE seat_agenda SET pending = 4, text = '' WHERE pending = 1 AND urgent = 1 AND kind = 'legatus-message'
      AND id IN (SELECT value FROM json_each(?)) AND sender = ? AND target IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(ids), wake.commit.urgentLegatus!.conversationId, JSON.stringify(projectAliasKeys(seat.project)));
  });
  notifyLegatusRelay(seat.project);
}

export const legacyRelayEligible = `(urgent = 1 OR pending = 2 OR id IN (SELECT id FROM legatus_direct_agenda))`;
const legacyHead = `SELECT * FROM seat_agenda WHERE sender = ? AND target IN (SELECT value FROM json_each(?))
  AND kind = 'legatus-message' AND ${legacyRelayEligible} AND pending IN (1, 2) ORDER BY seq LIMIT 1`;

/** The tick publishes its outstanding wake before its final pending-row guard.
 * Moving a free row to 2 fences a tick still composing that wake. */
export async function claimLegacyUrgent(sender: string, project: string) {
  if (!existsSync(filename())) return null;
  const db = sharedStateReadonlyDatabase(filename());
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='legatus_direct_agenda'").get()) return null;
  const keys = JSON.stringify(projectAliasKeys(project));
  if (!db.query(legacyHead).get(sender, keys)) return null;
  // Open the accounting reader before acquiring the writer on the same database.
  peekSeatTickState(project);
  return stateTransactionAsync(filename(), "legatus-relay.handoff", writer => {
    const row = writer.query<SeatAgendaEntry, [string, string]>(legacyHead).get(sender, keys);
    if (!row || row.pending === 2) return row;
    if (heldWake(project, row.id)) {
      waitingOnTick.set(project, row.id);
      return "tick" as const;
    }
    writer.query("UPDATE seat_agenda SET pending = 2 WHERE id = ? AND pending = 1").run(row.id);
    return row;
  });
}

export async function finishLegacyHandoff(id: string) {
  await stateTransactionAsync(filename(), "legatus-relay.handoff-complete", db => {
    db.query("UPDATE seat_agenda SET pending = 3, text = '' WHERE id = ? AND pending = 2").run(id);
  });
}

export async function markLegacyDirectMessages(ids: readonly string[]) {
  if (!ids.length) return;
  const pending = reader()?.query("SELECT 1 FROM seat_agenda WHERE id = ? AND pending = 1 AND urgent = 0 AND kind = 'legatus-message'");
  const candidates = ids.filter(id => pending?.get(id));
  if (!candidates.length) return;
  await stateTransactionAsync(filename(), "legatus-relay.direct-upgrade", db => {
    db.query(`INSERT INTO legatus_direct_agenda (id)
      SELECT id FROM seat_agenda WHERE id IN (SELECT value FROM json_each(?))
        AND kind = 'legatus-message' AND urgent = 0 AND pending IN (1, 2)
      ON CONFLICT DO NOTHING`).run(JSON.stringify(candidates));
  });
}

export function pendingLegatusRoutes(projects?: ReadonlySet<string>) {
  const db = reader();
  if (!db?.query("SELECT 1 FROM sqlite_master WHERE name='legatus_direct_agenda'").get()) return [];
  const scope = projects ? JSON.stringify([...projects].flatMap(projectAliasKeys)) : null;
  return db.query<{ sender: string; project: string }, [string | null]>(`SELECT sender, target AS project FROM seat_agenda
    WHERE kind = 'legatus-message' AND ${legacyRelayEligible} AND pending IN (1, 2)
      AND (?1 IS NULL OR target IN (SELECT value FROM json_each(?1)))
    UNION SELECT sender, project FROM legatus_outbox JOIN legatus_relay USING(operation) WHERE text IS NOT NULL
      AND (?1 IS NULL OR project IN (SELECT value FROM json_each(?1)))`).all(scope);
}

// The incident writer used the same agenda format for direct and scheduled
// messages. Only the saved direct MCP binding can classify an unmatched row.
let migration: { file: string; done: Promise<void> } | undefined;
export function migrateLegacyDirectMessages(): Promise<void> {
  const file = filename();
  if (migration?.file === file) return migration.done;
  const done = migrateDirect().catch(error => {
    if (migration?.done === done) migration = undefined;
    throw error;
  });
  migration = { file, done };
  return done;
}

async function migrateDirect(): Promise<void> {
  const agenda = reader();
  const receiptsFile = statePath("mcp-receipts.sqlite");
  if (!agenda?.query("SELECT 1 FROM sqlite_master WHERE name='legatus_direct_agenda'").get() || !existsSync(receiptsFile)
    || !agenda.query("SELECT 1 FROM seat_agenda WHERE pending = 1 AND urgent = 0 AND kind = 'legatus-message' LIMIT 1").get()) return;
  const receipts = sharedStateReadonlyDatabase(receiptsFile);
  if (!receipts.query("SELECT 1 FROM sqlite_master WHERE name='mcp_receipts'").get()) return;
  let cursor = "send_message:";
  for (;;) {
    // markLegacyDirectMessages switches the shared read connection to the
    // agenda database. Reacquire the receipt reader for every bounded page.
    const rows = sharedStateReadonlyDatabase(receiptsFile).query<{ receipt_key: string; binding_json: string }, [string]>(`SELECT receipt_key, binding_json FROM mcp_receipts
      WHERE receipt_key > ? AND receipt_key < 'send_messageA' AND json_valid(binding_json)
      ORDER BY receipt_key LIMIT 128`).all(cursor);
    if (!rows.length) return;
    const ids: string[] = [];
    for (const row of rows) {
      cursor = row.receipt_key;
      if (!/^send_message(?::|@[0-9a-f]{32}:)/.test(cursor)) continue;
      const binding = JSON.parse(row.binding_json) as { toolName?: string; caller?: { conversationId?: string }; downstreamKey?: string };
      const sender = binding?.caller?.conversationId;
      if (binding?.toolName !== "send_message" || !sender || !/^mcp_send_[0-9a-f]{64}$/.test(binding.downstreamKey ?? "")) continue;
      ids.push("agenda_" + createHash("sha256").update(JSON.stringify([sender, binding.downstreamKey])).digest("hex"));
    }
    await markLegacyDirectMessages(ids);
    await yieldToRuntime();
  }
}
