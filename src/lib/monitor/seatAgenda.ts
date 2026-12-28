import type { RuntimeHostClient } from "@/lib/runtime/client";
import { agendaQuestionCandidateSql, requeueWaitingLegatusFormsSql, retireSupersededLegatusFormsSql, SEAT_AGENDA_VERSION_PREFIX } from "./seatAgendaSchema";
import { legatusFormTarget } from "@/lib/prototypeReview/legatusRead";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { legatusFormPreview } from "@/lib/prototypeReview/legatusFormPreview";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { currentLegatusSeat, legatusReachableProjects, legatusSeatProjectAccess, localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { saveSeatText, seatTextPath, seatTextLink } from "@/lib/orchestrator/seatText";
import { orchestratorSeatFor, orchestratorSeatSlotFor } from "@/lib/orchestrator/seats";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { assertSeatTickWork, seatTickMutation, seatTickWorkRemainingMs } from "./seatTickWork";
import { legatusDecisionsEnabled, readOperatorSettings } from "@/lib/operator/settings";
import { performanceSpans } from "@/lib/performanceSpans";
import { redactMonitorText } from "./redact";

export interface SeatAgendaEntry {
  seq: number;
  id: string;
  kind: "confirmed-stop" | "legatus-question" | "operator-launch" | "capacity-critical" | "legatus-message" | "seat-wakes";
  target: string;
  source_project: string;
  ref: string;
  task_id: string | null;
  reportDigest?: string;
  text: string;
  sender: string | null;
  urgent: 0 | 1;
  pending: 0 | 1 | 2 | 3 | 4;
}

const filename = () => statePath("state.sqlite");
export const agendaVersionFor = (entry: SeatAgendaEntry) => SEAT_AGENDA_VERSION_PREFIX + entry.id;
const agendaIds = (versions: readonly string[]) => [...new Set(versions
  .filter(version => version.startsWith(SEAT_AGENDA_VERSION_PREFIX))
  .map(version => version.slice(SEAT_AGENDA_VERSION_PREFIX.length)))];
const agendaTargetKeys = (project: string) => isLegatusProject(project) ? [""] : projectAliasKeys(project);

type AgendaNotification = (project: string) => void;
const notifications = globalThis as typeof globalThis & { __delegatusSeatAgendaNotify?: AgendaNotification };
export function bindSeatAgendaNotification(callback?: AgendaNotification): void {
  notifications.__delegatusSeatAgendaNotify = callback;
}

export function notifyLegatus(): void {
  const notify = notifications.__delegatusSeatAgendaNotify;
  if (!notify) return;
  const project = localLegatusProject();
  if (project && orchestratorSeatFor(project).active) notify(project);
}

function readableAgenda() {
  const dbPath = filename();
  if (!existsSync(dbPath)) return null;
  const db = sharedStateReadonlyDatabase(dbPath);
  return db.query("SELECT 1 FROM sqlite_master WHERE name = 'seat_agenda'").get() ? db : null;
}

type AgendaFormRef = Pick<SeatAgendaEntry, "ref" | "task_id" | "source_project">;

function waitingAgendaForm(entry: AgendaFormRef, recipient: string) {
  try {
    const target = legatusFormTarget(recipient, entry.ref, entry.task_id, "agenda");
    return target.project === canonicalProject(entry.source_project) ? target : null;
  } catch (error) {
    if (error instanceof PrototypeError) return null;
    throw error;
  }
}

const LEGATUS_AGENDA_SCAN_ROWS = 512;
const LEGATUS_AGENDA_VALIDATE_ROWS = 32;
let legatusAgendaScan: { scope: string; after: [number, number] } | undefined;

function pendingLegatusAgenda(
  db: NonNullable<ReturnType<typeof readableAgenda>>,
  recipient: string, seatEpoch: number, scope: string | null, excludedIds: string, limit: number, holdUrgent: boolean,
): SeatAgendaEntry[] {
  const includeForms = legatusDecisionsEnabled();
  const scanScope = JSON.stringify([filename(), recipient, seatEpoch, scope, includeForms]);
  if (legatusAgendaScan?.scope !== scanScope) legatusAgendaScan = { scope: scanScope, after: [0, 0] };
  const { after } = legatusAgendaScan;
  const boundary = db.query<{ seq: number | null }, [number, number, number]>(`SELECT max(seq) AS seq FROM (
    SELECT seq FROM seat_agenda WHERE target = '' AND pending = 1 AND urgent = ? AND seq > ? ORDER BY seq LIMIT ?
  )`);
  const select = db.query<SeatAgendaEntry, [number, number, number, string, string | null, number]>(
    `SELECT agenda.* FROM seat_agenda AS agenda
    WHERE target = '' AND pending = 1 AND urgent = ?1 AND seq > ?2 AND seq <= ?3
      AND id NOT IN (SELECT value FROM json_each(?4)) AND kind != 'legatus-message'
      AND (?5 IS NULL OR source_project IN (SELECT value FROM json_each(?5)))
      AND (kind != 'legatus-question' ${includeForms ? `OR ${agendaQuestionCandidateSql}` : ""})
    ORDER BY seq LIMIT ?6`);
  const entries: SeatAgendaEntry[] = [];
  for (const urgent of [1, 0] as const) {
    if (entries.length >= limit || (urgent && holdUrgent)) continue;
    let start = after[urgent];
    let end = boundary.get(urgent, start, LEGATUS_AGENDA_SCAN_ROWS)?.seq;
    if (end == null && start > 0) {
      start = 0;
      end = boundary.get(urgent, start, LEGATUS_AGENDA_SCAN_ROWS)?.seq;
    }
    if (end == null) {
      after[urgent] = 0;
      continue;
    }
    // Close the SQLite read before live validation uses the shared reader.
    const candidates = select.all(urgent, start, end, excludedIds, scope, LEGATUS_AGENDA_VALIDATE_ROWS);
    let next = candidates.length === LEGATUS_AGENDA_VALIDATE_ROWS ? candidates.at(-1)!.seq : end;
    let firstAccepted: number | undefined;
    for (const entry of candidates) {
      if (entry.kind === "legatus-question") {
        const form = waitingAgendaForm(entry, recipient);
        if (!form) continue;
        if (form.reportDigest) entry.reportDigest = form.reportDigest;
        else entry.text = legatusFormPreview(form.round.questions!);
      }
      firstAccepted ??= entry.seq;
      entries.push(entry);
      if (entries.length >= limit) break;
    }
    // Advance over refusals. Keep accepted rows available until a wake
    // actually credits them, including when a check refreshes the agenda.
    if (firstAccepted !== undefined) next = firstAccepted - 1;
    after[urgent] = next;
  }
  return entries;
}

export function pendingSeatAgenda(project: string, limit: number, excluded: readonly string[] = [], holdUrgent = false): SeatAgendaEntry[] {
  const db = readableAgenda();
  if (!db || limit <= 0) return [];
  const legatus = isLegatusProject(project);
  if (legatus && project !== localLegatusProject()) return [];
  const excludedIds = JSON.stringify(agendaIds(excluded));
  if (legatus) {
    const seat = orchestratorSeatFor(project).active;
    if (!seat?.conversationId) return [];
    const reachable = legatusReachableProjects(seat);
    if (reachable?.length === 0) return [];
    const { conversationId, seatEpoch } = seat;
    return performanceSpans.sync("seat-tick.agenda", () =>
      pendingLegatusAgenda(db, conversationId, seatEpoch, reachable ? JSON.stringify(reachable) : null, excludedIds, limit, holdUrgent));
  }
  const keys = agendaTargetKeys(project);
  const pending = db.query("SELECT 1 FROM seat_agenda WHERE target = ? AND pending = 1 LIMIT 1");
  if (!keys.some(key => pending.get(key))) return [];
  const service = localLegatusProject();
  const seat = service ? orchestratorSeatFor(service).active : null;
  const sender = seat?.conversationId && legatusSeatProjectAccess(seat)(project) ? seat.conversationId : "";
  // A tick can compose only the first urgent row on the route, including
  // when that row is already claimed or excluded by an outstanding wake.
  const urgentHead = sender
    ? db.query<{ id: string }, [string, string]>(`SELECT id FROM seat_agenda
      WHERE sender = ? AND target IN (SELECT value FROM json_each(?))
        AND kind = 'legatus-message' AND pending IN (1, 2) AND (urgent = 1 OR pending = 2)
      ORDER BY seq LIMIT 1`).get(sender, JSON.stringify(keys))?.id ?? null
    : null;
  const select = db.query<SeatAgendaEntry, [string, string, string, number, number, string | null]>(
    `SELECT * FROM seat_agenda WHERE target = ?1 AND pending = 1 AND id NOT IN (SELECT value FROM json_each(?2))
      AND (kind != 'legatus-message' OR (sender = ?3 AND (urgent = 0 OR id = ?6))) AND urgent <= ?4
      ORDER BY urgent DESC, seq LIMIT ?5`);
  return keys.flatMap(key => select.all(key, excludedIds, sender, holdUrgent ? 0 : 1, limit, urgentHead))
    .sort((a, b) => b.urgent - a.urgent || a.seq - b.seq).slice(0, limit);
}

const agendaRowsById = `SELECT id, target, source_project, kind, sender, seq, urgent, ref, task_id FROM seat_agenda WHERE pending = 1
  AND target IN (SELECT value FROM json_each(?)) AND id IN (SELECT value FROM json_each(?))`;
type AgendaAuthorityRow = AgendaFormRef & Pick<SeatAgendaEntry, "id" | "target" | "source_project" | "kind" | "sender" | "seq" | "urgent">;

/** Recheck the rows carried by the frozen payload at transport admission. */
export function seatAgendaAuthorized(project: string, recipient: string, versions: readonly string[]): boolean {
  const ids = agendaIds(versions);
  if (!ids.length) return true;
  const db = readableAgenda();
  if (!db) return false;
  const rows = db.query<AgendaAuthorityRow, [string, string]>(agendaRowsById)
    .all(JSON.stringify(agendaTargetKeys(project)), JSON.stringify(ids));
  if (rows.length !== ids.length) return false;
  if (isLegatusProject(project)) {
    const seat = currentLegatusSeat(recipient);
    if (!seat || seat.project !== project) return false;
    const reachable = legatusReachableProjects(seat);
    return rows.every(row => (reachable === null || reachable.includes(row.source_project))
      && (row.kind !== "legatus-question" || !!waitingAgendaForm(row, recipient)));
  }
  if (rows.some(row => row.kind === "confirmed-stop") && orchestratorSeatSlotFor(project).active?.conversationId !== recipient) return false;
  const messages = rows.filter(row => row.kind === "legatus-message");
  if (!messages.length) return true;
  const seat = currentLegatusSeat(messages[0]!.sender);
  const predecessor = db.query(`SELECT 1 FROM seat_agenda WHERE sender = ? AND target IN (SELECT value FROM json_each(?))
    AND kind = 'legatus-message' AND pending IN (1, 2) AND (urgent = 1 OR pending = 2) AND seq < ? LIMIT 1`);
  if (messages.some(row => row.urgent && predecessor.get(row.sender, JSON.stringify(agendaTargetKeys(project)), row.seq))) return false;
  return !!seat && messages.every(row => row.sender === seat.conversationId) && legatusSeatProjectAccess(seat)(project);
}

/** A crash between confirming a wake and clearing the inbox is safe. The
 * next check retries the exact credits from the durable wake state first. */
export async function acknowledgeSeatAgenda(project: string, versions: readonly string[]): Promise<void> {
  const ids = agendaIds(versions);
  if (!ids.length || (isLegatusProject(project) && project !== localLegatusProject())) return;
  const db = readableAgenda();
  if (!db) return;
  const serializedIds = JSON.stringify(ids);
  if (!db.query<AgendaAuthorityRow, [string, string]>(agendaRowsById)
    .get(JSON.stringify(agendaTargetKeys(project)), serializedIds)) return;
  await stateTransactionAsync(filename(), "seat-agenda", writer => {
    const current = writer.query<AgendaAuthorityRow, [string, string]>(agendaRowsById);
    const rows = current.all(JSON.stringify(agendaTargetKeys(project)), serializedIds);
    const ack = writer.query("UPDATE seat_agenda SET pending = 0, text = '' WHERE id = ? AND target = ? AND pending = 1");
    for (const row of rows) ack.run(row.id, row.target);
  });
}

/** The receipt is the outbox. If either writer fails or the Viewer exits
 * between writes, the stable agenda ID makes the next attempt idempotent. */
export async function reconcileOperatorLaunchAgenda(registry: AgentRegistry, limit: number): Promise<void> {
  const pending = registry.pendingOperatorLaunchWakes(limit);
  if (!pending.length) return;
  const dbPath = filename();
  if (!readableAgenda()) await seatTickMutation("initializeOperatorLaunchAgenda", () => initializeStateCollectionsAsync(dbPath, []));
  await seatTickMutation("recordOperatorLaunchAgenda", () => stateTransactionAsync(dbPath, "seat-agenda", db => {
    const insert = db.query(`INSERT INTO seat_agenda(id, kind, target, source_project, ref, text)
      VALUES (?, 'operator-launch', '', ?, ?, '') ON CONFLICT(id) DO NOTHING`);
    for (const { conversationId, project } of pending) insert.run(`operator-launch:${conversationId}`, project, conversationId);
  }));
  assertSeatTickWork();
  const remaining = seatTickWorkRemainingMs();
  await registry.recordOperatorLaunchWakes(pending.map(wake => wake.launchId),
    remaining === undefined ? undefined : Date.now() + remaining);
}

/** The runtime owns the notice until this commit succeeds. A lost
 * acknowledgement, even after the seat read the item, replays the same ID. */
export async function reconcileAgentStops(client: Pick<RuntimeHostClient, "effectBatch" | "acknowledgeTerminalProjection">,
  authorize: () => void) {
  const effects = await client.effectBatch(["runtime.stop-notice"], 0, { timeoutMs: 1500 });
  if (!effects.length) return;
  authorize();
  if (!readableAgenda()) await initializeStateCollectionsAsync(filename(), []);
  const ids = await stateTransactionAsync(filename(), "seat-agenda.stops", db => {
    authorize();
    const insert = db.query(`INSERT INTO seat_agenda(id, kind, target, source_project, ref, text)
      VALUES (?, 'confirmed-stop', ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
    return effects.flatMap(effect => {
      const { project, operationId, conversationId, reason, action } = effect.payload;
      if (effect.kind !== "runtime.stop-notice" || typeof operationId !== "string" || effect.id !== `stop-notice:${operationId}`
        || typeof conversationId !== "string" || typeof reason !== "string" || typeof project !== "string"
        || !project || isLegatusProject(project) || (action !== "kill" && action !== "interrupt")) {
        console.error("[seat agenda] invalid confirmed stop", effect.eventSeq);
        return [];
      }
      insert.run(`${action}:${operationId}`, project, project, conversationId, reason);
      return [operationId];
    });
  });
  authorize();
  if (ids.length) await client.acknowledgeTerminalProjection?.(ids, authorize, true);
}

export async function queueCapacityIncident(project: string, generation: string, since: number, reason: string, current: () => boolean) {
  const id = `capacity-critical:${generation}:${since}`;
  const db = readableAgenda();
  if (db?.query("SELECT 1 FROM seat_agenda WHERE id=?").get(id)) return;
  if (!db) await initializeStateCollectionsAsync(filename(), []);
  await stateTransactionAsync(filename(), "seat-agenda", writer => {
    if (!current()) return;
    writer.query(`INSERT INTO seat_agenda(id, kind, target, source_project, ref, text)
      VALUES (?, 'capacity-critical', '', ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(id, project, id, reason);
  });
}

/** Tells the Legatus seat that a project's wakes stopped or resumed, once per
 * id. False: no Legatus seat that may see the project is designated. */
export async function queueSeatWakeNotice(project: string, id: string, text: string): Promise<boolean> {
  const service = localLegatusProject();
  const seat = service ? orchestratorSeatFor(service).active : null;
  if (!seat?.conversationId || !legatusSeatProjectAccess(seat)(project)) return false;
  if (!readableAgenda()) await initializeStateCollectionsAsync(filename(), []);
  const added = await stateTransactionAsync(filename(), "seat-agenda", writer => writer.query(`INSERT INTO seat_agenda(id, kind, target, source_project, ref, text)
    VALUES (?, 'seat-wakes', '', ?, ?, ?) ON CONFLICT(id) DO NOTHING`).run(id, project, id, text).changes > 0);
  if (added) notifyLegatus();
  return true;
}

function legatusFormAgendaGeneration() {
  const setting = readOperatorSettings().legatus;
  const project = setting?.enabled ? localLegatusProject() : null;
  const seat = project ? orchestratorSeatFor(project).active : null;
  return setting?.enabled && project && seat?.conversationId && seat.state === "active"
    ? { project, enabledAt: setting.changedAt } : null;
}

// Legacy reconciliation retired the old row even when its wake never
// landed. Only a landed wake credit proves that a replacement was delivered.
const carryLegacyFormCredits = `UPDATE seat_agenda SET pending = 0, text = ''
  WHERE id IN (
    SELECT duplicate.id FROM json_each(?1) AS credit
    JOIN seat_agenda AS delivered ON delivered.id = credit.value
    JOIN seat_agenda AS duplicate ON duplicate.id = 'legatus-question:' || delivered.ref || ':' || ?2
    WHERE duplicate.pending = 1 AND delivered.target = '' AND delivered.kind = 'legatus-question'
      AND delivered.seq <= duplicate.seq
      AND (instr(delivered.id, 'legatus-question:' || delivered.ref || ':[') = 0
        OR instr(delivered.id, 'legatus-question:' || delivered.ref || ':' || substr(?3, 1, length(?3) - 1) || ',') = 1)
      AND NOT EXISTS (
        SELECT 1 FROM seat_agenda AS reopened
        WHERE reopened.id >= 'legatus-question:' || delivered.ref
          AND reopened.id < 'legatus-question:' || delivered.ref || ';'
          AND reopened.seq > delivered.seq AND reopened.seq < duplicate.seq
          AND instr(reopened.id, 'legatus-question:' || delivered.ref || ':[') = 0
      )
  )`;

/** Rebuild on opt-in. Pending episodes and their acknowledgements belong to
 * the installation and carry across seat succession. */
export async function reconcileLegatusFormAgenda(): Promise<void> {
  const generation = legatusFormAgendaGeneration();
  const db = generation ? readableAgenda() : null;
  if (!generation || !db || !db.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_agenda_reconciliation'").get()) return;
  const readGeneration = "SELECT generation, json_extract(generation, '$[0]') AS enabled_at FROM legatus_agenda_reconciliation WHERE singleton = 1";
  type AgendaGeneration = { generation: string; enabled_at: string };
  const observed = db.query<AgendaGeneration, []>(readGeneration).get();
  if (observed?.generation === JSON.stringify([generation.enabledAt])) return;
  let credits: string[] = [];
  if (observed?.enabled_at === generation.enabledAt) {
    const { peekSeatTickState } = await import("./seatTickState");
    credits = agendaIds(peekSeatTickState(generation.project).itemsShown ?? []);
  }
  await seatTickMutation("reconcileLegatusFormAgenda", () => stateTransactionAsync(filename(), "seat-agenda", writer => {
    const current = legatusFormAgendaGeneration();
    if (!current) return;
    const episode = JSON.stringify([current.enabledAt]);
    const saved = writer.query<AgendaGeneration, []>(readGeneration).get();
    if (saved?.generation !== observed?.generation || current.project !== generation.project || current.enabledAt !== generation.enabledAt) return;
    if (saved?.enabled_at === current.enabledAt) {
      if (credits.length) writer.query(carryLegacyFormCredits).run(JSON.stringify(credits), saved.generation, episode);
    } else {
      writer.query(requeueWaitingLegatusFormsSql).run(episode);
      writer.query(retireSupersededLegatusFormsSql).run(episode);
    }
    writer.query(`INSERT INTO legatus_agenda_reconciliation(singleton, generation) VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation`).run(episode);
  }));
}

function messageKey(conversationId: string, clientMessageId: string): string {
  return createHash("sha256").update(JSON.stringify([conversationId, clientMessageId])).digest("hex");
}

export function legatusSeatOperationId(conversationId: string, clientMessageId: string): string {
  return "legatus_" + messageKey(conversationId, clientMessageId);
}

export function legatusMessageReceipt(operationId: string, sender?: string | null) {
  const row = readableAgenda()?.query<Pick<SeatAgendaEntry, "target" | "pending" | "sender" | "urgent">, [string]>(
    "SELECT target, pending, sender, urgent FROM seat_agenda WHERE id = ? AND kind = 'legatus-message'",
  ).get(operationId);
  if (!row || (sender !== undefined && row.sender !== sender)) return null;
  if (row.pending === 4) return { operationId, project: row.target, state: "failed" as const, reason: "legatus_seat_access_changed",
    resend: "safe" as const, duplicateRisk: false };
  return { operationId, project: row.target, state: row.pending ? "queued" as const : "delivered" as const,
    ...(row.pending >= 2 ? { relayOperationId: operationId.replace(/^agenda_/, "legatus_"),
      reason: "Awaiting confirmation from the seat relay." } : row.pending ? { reason: row.urgent ? "Awaiting the seat tick and confirmation of its urgent wake." : "Awaiting the recipient seat’s next ordinary wake." } : {}) };
}

export class SeatAgendaRefusal extends Error {}

export interface LegatusSeatMessage {
  conversationId: string; project: string; recipient?: string; clientMessageId: string; text: string; urgent: boolean;
}

export function validateLegatusSeatMessage(input: LegatusSeatMessage) {
  if (isLegatusProject(input.project)) throw new SeatAgendaRefusal("choose a project seat to receive the message");
  if (!input.text.trim() || /<!--\s*llv:|\[bridge\b/i.test(input.text)) {
    throw new SeatAgendaRefusal("seat agenda messages require nonempty text without Delegatus metadata");
  }
}

export function legatusMessageDigest(input: Pick<LegatusSeatMessage, "text" | "urgent">) {
  return createHash("sha256").update(JSON.stringify([input.text, input.urgent])).digest("hex");
}

// Keep the original digest for replay and recovery, including after the
// bounded transport text has been cleared from the agenda or relay outbox.
export async function legatusDeliveryText(project: string, text: string, digest: string, agenda: boolean): Promise<string> {
  if (text.length <= 1_200) {
    const quoted = JSON.stringify(text);
    if (quoted.length <= 1_400 && (!agenda || redactMonitorText(quoted) === quoted)) return text;
  }
  // Redact before slicing so a preview cannot expose half a credential.
  const visible = agenda ? redactMonitorText(text) : text;
  const preview = Array.from(visible.slice(0, 512)).slice(0, 256).join("");
  return preview + "…" + seatTextLink(await saveSeatText(project, text, digest));
}

// Only a link computed from the original message digest can leave the wake
// redactor intact. Sender-supplied paths remain quoted message data.
export function legatusAgendaItem(entry: SeatAgendaEntry) {
  const file = /^[a-f0-9]{64}$/.test(entry.ref) ? seatTextPath(entry.target, entry.ref) : null;
  const suffix = file && seatTextLink(file);
  const linked = suffix && entry.text.endsWith(suffix);
  const preview = linked ? entry.text.slice(0, -suffix.length) : entry.text;
  return { label: `Legatus message: ${JSON.stringify(preview)}`, legatusMessage: { fullTextPath: linked ? file : null } };
}

export async function queueLegatusMessage(input: LegatusSeatMessage) {
  validateLegatusSeatMessage(input);
  const id = "agenda_" + messageKey(input.conversationId, input.clientMessageId);
  const digest = legatusMessageDigest(input);
  const dbPath = filename();
  if (!readableAgenda()?.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_relay'").get()) await initializeStateCollectionsAsync(dbPath, []);
  const authorize = () => {
    const sender = currentLegatusSeat(input.conversationId);
    if (!sender) throw new SeatAgendaRefusal("the Legatus seat changed before message admission");
    if (!legatusSeatProjectAccess(sender)(input.project))
      throw new SeatAgendaRefusal("Legatus cannot reach the destination project");
    const recipient = orchestratorSeatSlotFor(input.project).active;
    if (!recipient?.conversationId || (input.recipient && input.recipient !== recipient.conversationId))
      throw new SeatAgendaRefusal("the destination seat is unavailable or changed");
    return { sender, recipient };
  };
  const existing = readableAgenda()?.query("SELECT 1 FROM seat_agenda WHERE id = ?").get(id);
  const before = existing ? null : authorize();
  const text = existing ? input.text : await legatusDeliveryText(input.project, input.text, digest, true);
  const state = await stateTransactionAsync(dbPath, "seat-agenda", db => {
    const existing = db.query<Pick<SeatAgendaEntry, "target" | "pending" | "ref">, [string]>("SELECT target, pending, ref FROM seat_agenda WHERE id = ?").get(id);
    if (existing) {
      if (existing.ref !== digest || canonicalProject(existing.target) !== input.project) throw new SeatAgendaRefusal("seat agenda request already belongs to another message");
      return existing.pending ? "queued" as const : "delivered" as const;
    }
    const operation = legatusSeatOperationId(input.conversationId, input.clientMessageId);
    if (db.query("SELECT 1 FROM legatus_relay WHERE operation = ?").get(operation)
      || agentRegistry().hasDeliveryOperation(operation))
      throw new SeatAgendaRefusal("the key already belongs to an original send through the seat relay");
    const { sender, recipient } = authorize();
    if (!before || sender.seatEpoch !== before.sender.seatEpoch || recipient.seatEpoch !== before.recipient.seatEpoch)
      throw new SeatAgendaRefusal("seat changed before message admission");
    db.query("INSERT INTO seat_agenda(id, kind, target, source_project, ref, text, sender, urgent) VALUES (?, 'legatus-message', ?, ?, ?, ?, ?, ?)")
      .run(id, input.project, sender.project, digest, text, input.conversationId, Number(input.urgent));
    return "queued" as const;
  });
  if (input.urgent && state === "queued") notifications.__delegatusSeatAgendaNotify?.(input.project);
  return { outcome: "accepted" as const, project: input.project, operationId: id, state };
}

export function recoverLegatusMessage(conversationId: string, clientMessageId: string) {
  return legatusMessageReceipt("agenda_" + messageKey(conversationId, clientMessageId), conversationId);
}
