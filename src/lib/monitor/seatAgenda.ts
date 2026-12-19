import { requeueWaitingLegatusFormsSql, SEAT_AGENDA_VERSION_PREFIX } from "./seatAgendaSchema";
import { issueReportOptionDigest, ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { legatusFormTarget } from "@/lib/prototypeReview/legatusRead";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { legatusFormPreview } from "@/lib/prototypeReview/legatusFormPreview";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { currentLegatusSeat, legatusTaskAuthority, legatusReachableProjects, legatusSeatProjectAccess, localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { saveSeatText, seatTextPath, seatTextLink } from "@/lib/orchestrator/seatText";
import { orchestratorSeatFor, orchestratorSeatSlotFor } from "@/lib/orchestrator/seats";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { assertSeatTickWork, seatTickMutation, seatTickWorkRemainingMs } from "./seatTickWork";
import { readOperatorSettings } from "@/lib/operator/settings";
import { redactMonitorText } from "./redact";

export interface SeatAgendaEntry {
  seq: number;
  id: string;
  kind: "legatus-question" | "operator-launch" | "capacity-critical" | "legatus-message";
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

function formPreview(entry: SeatAgendaEntry, recipient: string): string {
  let target;
  try { target = legatusFormTarget(recipient, entry.ref, entry.task_id); }
  catch (error) { if (error instanceof PrototypeError) return ""; throw error; }
  if (target.project !== canonicalProject(entry.source_project) || target.round.decision) return "";
  return legatusFormPreview(target.round.questions!);
}

export function pendingSeatAgenda(project: string, limit: number, excluded: readonly string[] = [], holdUrgent = false): SeatAgendaEntry[] {
  const db = readableAgenda();
  if (!db) return [];
  const legatus = isLegatusProject(project);
  if (legatus && project !== localLegatusProject()) return [];
  const keys = agendaTargetKeys(project);
  if (!legatus) {
    const pending = db.query("SELECT 1 FROM seat_agenda WHERE target = ? AND pending = 1 LIMIT 1");
    if (!keys.some(key => pending.get(key))) return [];
  }
  const service = legatus ? project : localLegatusProject();
  const seat = service ? orchestratorSeatFor(service).active : null;
  if (legatus && !seat?.conversationId) return [];
  const reachable = legatus && seat ? legatusReachableProjects(seat) : null;
  if (reachable?.length === 0) return [];
  const sender = !legatus && seat?.conversationId && legatusSeatProjectAccess(seat)(project) ? seat.conversationId : "";
  // A tick can compose only the first urgent row on the route, including
  // when that row is already claimed or excluded by an outstanding wake.
  const urgentHead = !legatus && sender
    ? db.query<{ id: string }, [string, string]>(`SELECT id FROM seat_agenda
      WHERE sender = ? AND target IN (SELECT value FROM json_each(?))
        AND kind = 'legatus-message' AND pending IN (1, 2) AND (urgent = 1 OR pending = 2)
      ORDER BY seq LIMIT 1`).get(sender, JSON.stringify(keys))?.id ?? null
    : null;
  const select = db.query<SeatAgendaEntry, [string, string, string, number, string | null, number, string | null]>(
    `SELECT * FROM seat_agenda WHERE target = ?1 AND pending = 1 AND id NOT IN (SELECT value FROM json_each(?2))
      AND (kind != 'legatus-message' OR (sender = ?3 AND (urgent = 0 OR id = ?7))) AND urgent <= ?4
      AND (?5 IS NULL OR source_project IN (SELECT value FROM json_each(?5))) ORDER BY urgent DESC, seq LIMIT ?6`);
  const excludedIds = JSON.stringify(agendaIds(excluded));
  const scope = reachable ? JSON.stringify(reachable) : null;
  const entries = keys.flatMap(key => select.all(key, excludedIds, sender, holdUrgent ? 0 : 1, scope, limit, urgentHead))
    .sort((a, b) => b.urgent - a.urgent || a.seq - b.seq).slice(0, limit);
  if (!legatus || !seat?.conversationId) return entries;
  for (const entry of entries) {
    if (entry.kind !== "legatus-question" || entry.task_id !== null) continue;
    // The wake needs the issue_report show reference. Read only the option
    // of this admitted project's round, never arbitrary form text into a wake.
    const option = db.query<{ label: string }, [string, string, string]>(`
      SELECT json_extract(value_json, '$.questions[0].options[0].label') AS label
      FROM state_rows WHERE collection='seat-decisions' AND row_key=?
        AND json_extract(value_json, '$.project')=? AND json_extract(value_json, '$.questions[0].id')=?
    `).get(entry.ref, entry.source_project, ISSUE_REPORT_QUESTION_ID);
    const digest = issueReportOptionDigest(option?.label);
    if (digest) entry.reportDigest = digest;
  }
  const recipient = seat.conversationId;
  return entries.map(entry => entry.kind === "legatus-question" && !entry.reportDigest ? { ...entry, text: formPreview(entry, recipient) } : entry);
}

const agendaRowsById = `SELECT id, target, source_project, kind, sender, seq, urgent FROM seat_agenda WHERE pending = 1
  AND target IN (SELECT value FROM json_each(?)) AND id IN (SELECT value FROM json_each(?))`;
type AgendaAuthorityRow = Pick<SeatAgendaEntry, "id" | "target" | "source_project" | "kind" | "sender" | "seq" | "urgent">;

/** Recheck the rows carried by the frozen payload at transport admission. */
export function seatTaskRemindersAuthorized(project: string, recipient: string, versions: readonly string[], taskAuthority?: string): boolean {
  return !isLegatusProject(project) || !versions.some(version => version.startsWith("reminder:"))
    || Boolean(taskAuthority && legatusTaskAuthority(currentLegatusSeat(recipient), project) === taskAuthority);
}

export function seatAgendaAuthorized(project: string, recipient: string, versions: readonly string[], taskAuthority?: string): boolean {
  if (!seatTaskRemindersAuthorized(project, recipient, versions, taskAuthority)) return false;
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
    return reachable === null || rows.every(row => reachable.includes(row.source_project));
  }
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

function legatusFormAgendaGeneration(): string | null {
  const setting = readOperatorSettings().legatus;
  const project = setting?.enabled ? localLegatusProject() : null;
  const seat = project ? orchestratorSeatFor(project).active : null;
  return setting?.enabled && seat?.conversationId && seat.state === "active"
    ? JSON.stringify([setting.changedAt, seat.conversationId, seat.seatEpoch]) : null;
}

/** Rebuild the waiting-form events on enable and on seat succession. An
 * acknowledgement belongs to the generation whose wake carried the form. */
export async function reconcileLegatusFormAgenda(): Promise<void> {
  const generation = legatusFormAgendaGeneration();
  const db = generation ? readableAgenda() : null;
  if (!db || !db.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_agenda_reconciliation'").get()) return;
  const readGeneration = "SELECT generation FROM legatus_agenda_reconciliation WHERE singleton = 1";
  if (db.query<{ generation: string }, []>(readGeneration).get()?.generation === generation) return;
  await seatTickMutation("reconcileLegatusFormAgenda", () => stateTransactionAsync(filename(), "seat-agenda", writer => {
    const current = legatusFormAgendaGeneration();
    if (!current || writer.query<{ generation: string }, []>(readGeneration).get()?.generation === current) return;
    writer.query(requeueWaitingLegatusFormsSql).run(current);
    writer.query(`UPDATE seat_agenda SET pending = 0
      WHERE target = '' AND kind = 'legatus-question' AND pending = 1
        AND id != 'legatus-question:' || ref || ':' || ?1
        AND EXISTS (SELECT 1 FROM seat_agenda AS current WHERE current.id = 'legatus-question:' || seat_agenda.ref || ':' || ?1)`)
      .run(current);
    writer.query(`INSERT INTO legatus_agenda_reconciliation(singleton, generation) VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation`).run(current);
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
