import { requeueWaitingLegatusFormsSql, SEAT_AGENDA_VERSION_PREFIX } from "./seatAgendaSchema";
import { issueReportOptionDigest, ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { legatusFormTarget } from "@/lib/prototypeReview/legatusRead";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { redactMonitorText } from "./redact";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { AgentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { currentLegatusSeat, legatusTaskAuthority, legatusReachableProjects, legatusSeatProjectAccess, localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { assertSeatTickWork, seatTickMutation, seatTickWorkRemainingMs } from "./seatTickWork";
import { readOperatorSettings } from "@/lib/operator/settings";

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
  pending: 0 | 1;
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

/** Render submitted text as JSON strings on one physical line. Clip after
 * redaction and count escaped units so quotes cannot inflate the wake. */
function formPreview(entry: SeatAgendaEntry, recipient: string): string {
  let target;
  try { target = legatusFormTarget(recipient, entry.ref, entry.task_id); }
  catch (error) { if (error instanceof PrototypeError) return ""; throw error; }
  if (target.project !== canonicalProject(entry.source_project) || target.round.decision) return "";
  const submitted = target.round.questions!;
  let shortened = submitted.length > 7;
  const quote = (value: string, limit: number) => {
    const clean = redactMonitorText(value).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
    let result = "";
    for (const char of clean) {
      // Escape markup delimiters too: Delegatus also recognizes bracketed
      // references and HTML comments outside the form.
      const escaped = "<>[]`".includes(char) ? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}` : JSON.stringify(char).slice(1, -1);
      if (result.length + escaped.length > limit) { shortened = true; result += "…"; break; }
      result += escaped;
    }
    return `"${result}"`;
  };
  const questions = submitted.slice(0, 7).map(q =>
    `question ${quote(q.text, 80)}, recommended ${quote(q.options.find(option => option.recommended)?.label ?? "", 48)}`);
  return `Form content${shortened ? " (shortened; read_prototype_review has the full form)" : ""}: ${questions.join(" | ")}`;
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
  const select = db.query<SeatAgendaEntry, [string, string, string, number, string | null, number]>(
    `SELECT * FROM seat_agenda WHERE target = ?1 AND pending = 1 AND id NOT IN (SELECT value FROM json_each(?2))
      AND (kind != 'legatus-message' OR sender = ?3) AND urgent <= ?4
      AND (?5 IS NULL OR source_project IN (SELECT value FROM json_each(?5))) ORDER BY urgent DESC, seq LIMIT ?6`);
  const excludedIds = JSON.stringify(agendaIds(excluded));
  const scope = reachable ? JSON.stringify(reachable) : null;
  const entries = keys.flatMap(key => select.all(key, excludedIds, sender, holdUrgent ? 0 : 1, scope, limit))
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

const agendaRowsById = `SELECT id, target, source_project, kind, sender FROM seat_agenda WHERE pending = 1
  AND target IN (SELECT value FROM json_each(?)) AND id IN (SELECT value FROM json_each(?))`;
type AgendaAuthorityRow = Pick<SeatAgendaEntry, "id" | "target" | "source_project" | "kind" | "sender">;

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

function messageId(conversationId: string, clientMessageId: string): string {
  return "agenda_" + createHash("sha256").update(JSON.stringify([conversationId, clientMessageId])).digest("hex");
}

export function legatusMessageReceipt(operationId: string, sender?: string | null) {
  const row = readableAgenda()?.query<Pick<SeatAgendaEntry, "target" | "pending" | "sender">, [string]>(
    "SELECT target, pending, sender FROM seat_agenda WHERE id = ? AND kind = 'legatus-message'",
  ).get(operationId);
  if (!row || (sender !== undefined && row.sender !== sender)) return null;
  return { operationId, project: row.target, state: row.pending ? "queued" as const : "delivered" as const };
}

export class SeatAgendaRefusal extends Error {}

export async function queueLegatusMessage(input: {
  conversationId: string; project: string; recipient?: string; clientMessageId: string; text: string; urgent: boolean;
}) {
  if (isLegatusProject(input.project)) throw new SeatAgendaRefusal("choose a project seat to receive the message");
  if (!input.text.trim() || input.text.length > 1_200 || JSON.stringify(input.text).length > 1_400 || /<!--\s*llv:|\[bridge\b/i.test(input.text)) {
    throw new SeatAgendaRefusal("seat agenda messages require 1–1200 characters without Delegatus metadata");
  }
  const id = messageId(input.conversationId, input.clientMessageId);
  const digest = createHash("sha256").update(JSON.stringify([input.text, input.urgent])).digest("hex");
  const dbPath = filename();
  if (!readableAgenda()) await initializeStateCollectionsAsync(dbPath, []);
  const state = await stateTransactionAsync(dbPath, "seat-agenda", db => {
    const existing = db.query<Pick<SeatAgendaEntry, "target" | "pending" | "ref">, [string]>("SELECT target, pending, ref FROM seat_agenda WHERE id = ?").get(id);
    if (existing) {
      if (existing.ref !== digest || canonicalProject(existing.target) !== input.project) throw new SeatAgendaRefusal("seat agenda request already belongs to another message");
      return existing.pending ? "queued" as const : "delivered" as const;
    }
    const sender = currentLegatusSeat(input.conversationId);
    if (!sender) throw new SeatAgendaRefusal("the Legatus seat changed before message admission");
    if (!legatusSeatProjectAccess(sender)(input.project))
      throw new SeatAgendaRefusal("Legatus cannot reach the destination project");
    const recipient = orchestratorSeatFor(input.project).active?.conversationId;
    if (!recipient || (input.recipient && input.recipient !== recipient)) throw new SeatAgendaRefusal("the destination seat is unavailable or changed");
    db.query("INSERT INTO seat_agenda(id, kind, target, source_project, ref, text, sender, urgent) VALUES (?, 'legatus-message', ?, ?, ?, ?, ?, ?)")
      .run(id, input.project, sender.project, digest, input.text, input.conversationId, Number(input.urgent));
    return "queued" as const;
  });
  if (input.urgent && state === "queued") notifications.__delegatusSeatAgendaNotify?.(input.project);
  return { outcome: "accepted" as const, project: input.project, operationId: id, state };
}

export function recoverLegatusMessage(conversationId: string, clientMessageId: string) {
  return legatusMessageReceipt(messageId(conversationId, clientMessageId), conversationId);
}
