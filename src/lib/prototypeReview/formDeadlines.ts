import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { initializeStateCollections, sharedStateReadonlyDatabase, SqliteStateCollection, stateCollectionsInitialized, type StateCollectionSeed } from "@/lib/state/sqliteStateStore";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { readExistingPrototypeDismissals } from "@/lib/attention/dismissals";
import { runsElsewhere } from "@/lib/links/linked";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { operatorOnlySeatQuestions } from "./legatusEligibility";
import type { BoardTask } from "@/lib/tasks/types";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { PrototypeError } from "./input";
import { prototypeReviewSummary, prototypeWaitsOnOperator } from "./model";
import { recommendedAnswers } from "./questions";
import { decisionLock, findPrototypeRound, withPrototypeState } from "./store";
import { findSeatRound } from "./seatRounds";
import { legatusReviewTask } from "./legatusDecisions";
import { legatusTimerSwitchOn, localLegatusSeat, withLegatusTimerSwitch } from "./legatusSwitch";
import { prototypeTextLength } from "./textLength";
import type { FormTimerView, PrototypeReviewRound } from "./types";
import { FORM_DEADLINES_COLLECTION } from "./legatusTimerSchema";

/*
 * The answer timer (docs/design/legatus/build-plan.md, slice 5). Each form
 * Legatus can settle with recommendations alone may carry one deadline, set by
 * the Legatus seat. The record is local to this installation: it lives in its
 * own collection keyed by review id and never rides on the round, so the task
 * replica (`replica.ts`) and older linked installations never see it.
 */

export { FORM_DEADLINES_COLLECTION };
export const FORM_DEADLINE_MIN_MS = 5 * 60_000;
export const FORM_DEADLINE_MAX_MS = 7 * 24 * 60 * 60_000;
export const FORM_DEADLINE_EXTEND_MS = 30 * 60_000;
export const FORM_DEADLINE_HISTORY_LIMIT = 20;
export const FORM_DEADLINE_BASIS_LIMIT = 300;
/** Closed records stay this long for the record, then a later write prunes them. */
export const FORM_DEADLINE_CLOSED_RETENTION_MS = 90 * 24 * 60 * 60_000;

export type FormDeadlineActor = { kind: "legatus"; conversationId: string } | { kind: "operator" } | { kind: "member"; memberId: string };
export type FormDeadlineAction = "set" | "extend" | "cancel" | "restore";
export type FormDeadlineOperatorAction = Exclude<FormDeadlineAction, "set">;
export interface FormDeadline {
  reviewId: string;
  taskId: string | null;
  project: string;
  /** closed: the form was decided (by Legatus at the deadline or by anyone before it) or stopped qualifying. */
  state: "running" | "cancelled" | "closed";
  /** The deadline Legatus set, moved by extensions and restores. */
  at: string;
  /** The indexed instant: `at` while running, the closing time once closed, null while cancelled. */
  due: string | null;
  basis: string;
  /** Time left when the operator cancelled; restore re-arms now plus this. */
  remainingMs?: number;
  extendedMs: number;
  history: Array<{ at: string; by: FormDeadlineActor; action: FormDeadlineAction }>;
  closed?: { at: string; reason: "decided" | "answered" | "ineligible" };
}

type DueRow = { reviewId: string; due: string; position: number };
/** The state/due index includes rowid as its final ordering key. */
const dueSql = (state: "running" | "closed", bounds: string, order = "due, rowid") => `SELECT row_key AS reviewId, rowid AS position, json_extract(value_json, '$.due') AS due FROM state_rows
  WHERE collection = '${FORM_DEADLINES_COLLECTION}' AND json_extract(value_json, '$.state') = '${state}' AND ${bounds}
  ORDER BY ${order} LIMIT ?`;
export const FORM_DEADLINE_DUE_SQL = dueSql("running", "due <= ?");
const SAME_DUE_SQL = dueSql("running", "due = ? AND rowid > ?", "rowid");
const LATER_DUE_SQL = dueSql("running", "due > ? AND due <= ?");

function decode(value: unknown): FormDeadline | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Partial<FormDeadline>;
  if (typeof row.reviewId !== "string" || !/^pr_[a-f0-9]{32}$/.test(row.reviewId) || (row.taskId !== null && typeof row.taskId !== "string")
    || typeof row.project !== "string" || !["running", "cancelled", "closed"].includes(row.state as string)
    || typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at)) || typeof row.basis !== "string"
    || typeof row.extendedMs !== "number" || !Array.isArray(row.history)) return null;
  return row as FormDeadline;
}

const SEED: StateCollectionSeed<unknown> = {
  collection: FORM_DEADLINES_COLLECTION, schemaVersion: 1, migrationId: "form-deadlines-v1",
  key: raw => (raw as FormDeadline).reviewId, loadRecords: () => [],
};
const handles = ((globalThis as typeof globalThis & { __llvFormDeadlineCollections?: Map<string, SqliteStateCollection<FormDeadline>> })
  .__llvFormDeadlineCollections ??= new Map());

function collection(purpose: "read" | "write"): SqliteStateCollection<FormDeadline> | null {
  const filename = statePath("state.sqlite");
  const held = handles.get(filename);
  if (held && fs.existsSync(filename)) return held;
  if (purpose === "read" && (!fs.existsSync(filename) || !stateCollectionsInitialized(filename, [SEED]))) return null;
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  initializeStateCollections(filename, [SEED]);
  const opened = new SqliteStateCollection<FormDeadline>(filename, { collection: FORM_DEADLINES_COLLECTION, schemaVersion: 1,
    busyMessage: "form deadlines are busy", key: row => row.reviewId, decode, clone: structuredClone, strictDecode: false, preserveRejectedRecords: true });
  handles.set(filename, opened);
  return opened;
}

/** Tests only: seed many records in bounded batches, as the store writes them. */
export function seedFormDeadlinesForTests(records: readonly FormDeadline[]): void {
  const store = collection("write")!;
  for (let i = 0; i < records.length; i += 4000) {
    const page = records.slice(i, i + 4000);
    store.boundedPatch(page.length, tx => { for (const record of page) tx.put(record); });
  }
}

/** Tests only: drop every record of the current state directory. */
export function clearFormDeadlinesForTests(): void {
  const store = collection("read");
  const keys = store?.snapshot().map(row => row.reviewId) ?? [];
  for (let i = 0; i < keys.length; i += 4000) store!.boundedPatch(Math.min(4000, keys.length - i), tx => { for (const key of keys.slice(i, i + 4000)) tx.delete(key); });
}

/** The Viewer creates the collection at start, so a Legatus write from the MCP server process never has to. */
export function ensureFormDeadlineStore(): void { collection("write"); }

export function readFormDeadline(reviewId: string): FormDeadline | null {
  return collection("read")?.get(reviewId) ?? null;
}

function dueRows(sql: string, ...args: Array<string | number>): DueRow[] {
  const filename = statePath("state.sqlite");
  if (!collection("read")) return [];
  return sharedStateReadonlyDatabase(filename).query<DueRow, typeof args>(sql).all(...args);
}
/** Running deadlines at or before `now`, soonest first: the only rows a fire reads. */
export function expiredFormDeadlines(now: number, limit = 16, after?: DueRow): DueRow[] {
  const cutoff = new Date(now).toISOString();
  if (!after) return dueRows(FORM_DEADLINE_DUE_SQL, cutoff, limit);
  if (after.due > cutoff) return [];
  // Separate seeks let SQLite skip earlier ties even on its expression index.
  const tied = dueRows(SAME_DUE_SQL, after.due, after.position, limit);
  return tied.length === limit ? tied : tied.concat(dueRows(LATER_DUE_SQL, after.due, cutoff, limit - tied.length));
}
/** The nearest running deadline, or null when nothing is armed. */
export function nearestFormDeadline(): string | null {
  return dueRows(FORM_DEADLINE_DUE_SQL, "￿", 1)[0]?.due ?? null;
}

/** Write one record; a write also drops a bounded page of closed records past retention. */
export function writeFormDeadline(record: FormDeadline, now: number): void {
  const stale = dueRows(dueSql("closed", "due < ?"), new Date(now - FORM_DEADLINE_CLOSED_RETENTION_MS).toISOString(), 32)
    .map(row => row.reviewId).filter(id => id !== record.reviewId);
  collection("write")!.boundedPatch(stale.length + 2, tx => {
    for (const id of stale) tx.delete(id);
    tx.put(record);
  });
}

function withHistory(record: FormDeadline, entry: FormDeadline["history"][number]): FormDeadline["history"] {
  return [...record.history, entry].slice(-FORM_DEADLINE_HISTORY_LIMIT);
}

export function closeFormDeadline(record: FormDeadline, reason: NonNullable<FormDeadline["closed"]>["reason"], now: number): FormDeadline {
  const at = new Date(now).toISOString();
  const closed: FormDeadline = { ...record, state: "closed", due: at, closed: { at, reason } };
  delete closed.remainingMs;
  writeFormDeadline(closed, now);
  return closed;
}

export type FormTimerRefusal = "decided" | "not-waiting" | "variants" | "no-questions" | "recommendation" | "native-association"
  | "operator-required" | "legatus-form" | "another-installation" | "switch-off" | "no-legatus";
/** Refusals that hold only while the installation lacks an enabled Legatus: the form itself qualifies. */
export const FORM_TIMER_ENVIRONMENT_REFUSALS: ReadonlySet<FormTimerRefusal> = new Set(["switch-off", "no-legatus"]);

/**
 * Whether Legatus may settle this form at a deadline. The form's own shape
 * first: questions only, exactly one recommended option on every question,
 * no native association, no question that needs the operator's own answer
 * (an unskippable one, a GitHub App connection, an issue-report approval), not
 * Legatus's own form, a round of this installation still waiting. Then the
 * installation: the switch on and a Legatus seat present. Secret requests are
 * a separate record (`secretRequests`), never a round, so none can carry a timer.
 */
export function formTimerEligibility(round: PrototypeReviewRound, task: BoardTask | null,
  environment: { switchOn: boolean; legatus: boolean } = { switchOn: legatusTimerSwitchOn(), legatus: !!localLegatusSeat() },
  hidden: (reviewId: string, taskId: string | null) => boolean = prototypeHidden): { ok: true } | { ok: false; reason: FormTimerRefusal } {
  const refuse = (reason: FormTimerRefusal) => ({ ok: false as const, reason });
  if (round.variants.length) return refuse("variants");
  if (!round.questions?.length) return refuse("no-questions");
  if (round.questions.some(question => question.options.filter(option => option.recommended).length !== 1)) return refuse("recommendation");
  if (round.nativeAssociation) return refuse("native-association");
  if (operatorOnlySeatQuestions(round)) return refuse("operator-required");
  if (isLegatusProject(task?.project ?? round.project)) return refuse("legatus-form");
  if (round.taskId !== null && (!task || runsElsewhere(task))) return refuse("another-installation");
  if (round.decision) return refuse("decided");
  if (hidden(round.id, round.taskId)) return refuse("not-waiting");
  if (task) {
    const summary = prototypeReviewSummary(task.prototypeReviews ?? []);
    if (summary?.waitingReviewId !== round.id || !prototypeWaitsOnOperator(summary, task)) return refuse("not-waiting");
  }
  if (!environment.switchOn) return refuse("switch-off");
  if (!environment.legatus) return refuse("no-legatus");
  return { ok: true };
}

function prototypeHidden(reviewId: string, taskId: string | null): boolean {
  try { return readExistingPrototypeDismissals().get(`prototype:${reviewId}`)?.taskId === taskId; }
  catch { return false; }
}

/** What a form tells the operator about its deadline. Undefined: the form
    qualifies and Legatus has not set a deadline yet. */
export function formTimerView(round: PrototypeReviewRound, task: BoardTask | null, record?: FormDeadline | null,
  environment?: { switchOn: boolean; legatus: boolean; hidden?: (reviewId: string, taskId: string | null) => boolean }): FormTimerView | undefined {
  if (round.decision || round.supersededBy) return undefined;
  if ((environment && (!environment.switchOn || !environment.legatus))
    || !formTimerEligibility(round, task, environment, environment?.hidden).ok) return { state: "operator-only" };
  if (record === undefined) record = readFormDeadline(round.id);
  if (!record || record.state === "closed") return undefined;
  const takes = recommendedAnswers(round.questions!).map(answer => {
    const question = round.questions!.find(q => q.id === answer.questionId)!;
    return { questionId: question.id, label: question.options[answer.options[0]!]!.label };
  });
  return { state: record.state, at: record.at, ...(record.state === "cancelled" && record.remainingMs !== undefined ? { remainingMs: record.remainingMs } : {}),
    extendedMs: record.extendedMs, basis: record.basis, takes };
}

/** The round and its task, local to this installation, for a review id. */
export function localTimerForm(reviewId: string): { round: PrototypeReviewRound; task: BoardTask | null; taskId: string | null } | null {
  const seat = findSeatRound(reviewId);
  if (seat) return { round: seat, task: null, taskId: null };
  const taskId = legatusReviewTask(reviewId);
  const task = taskId ? loadPrototypeTask(taskId) : null;
  const round = taskId ? findPrototypeRound(taskId, reviewId) : undefined;
  return round && task ? { round, task, taskId } : null;
}

type Rearm = () => void;
let rearmClock: Rearm = () => {};
/** The clock registers itself so every change re-arms it. */
export function onFormDeadlineChange(rearm: Rearm): void { rearmClock = rearm; }

async function underDecisionLock<T>(reviewId: string, work: () => T): Promise<T> {
  const result = await withFileTransaction(decisionLock(reviewId), "prototype decision is busy", () => withPrototypeState(work));
  rearmClock();
  return result;
}

/** A write that arms a deadline: its eligibility check (which reads the
    switch) and the write run under the settings lock (`withLegatusTimerSwitch`).
    While a switch write holds that lock the attempt is refused before anything
    is read or written, and the prototype state admission runs it again after. */
const underSwitch = withLegatusTimerSwitch;

/**
 * Legatus sets (or moves) a form's deadline. Refused for any form without a
 * timer, outside `now + 5 min … now + 7 days`, and on a timer the operator
 * cancelled: the operator's cancel stands until the operator restores it.
 */
export async function setFormDeadline(input: { reviewId: string; at: unknown; basis: unknown; conversationId: string; assertCaller: (project: string) => void; now?: () => number }): Promise<FormDeadline> {
  const now = input.now ?? Date.now;
  const basis = typeof input.basis === "string" ? input.basis.trim() : "";
  if (!basis || prototypeTextLength(basis) > FORM_DEADLINE_BASIS_LIMIT) {
    throw new PrototypeError(`basis: say in 1–${FORM_DEADLINE_BASIS_LIMIT} characters why this deadline`);
  }
  const atMs = typeof input.at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(input.at) ? Date.parse(input.at) : Number.NaN;
  if (!Number.isFinite(atMs)) throw new PrototypeError("at: an ISO 8601 instant with its offset");
  return underDecisionLock(input.reviewId, () => underSwitch(() => {
    const form = localTimerForm(input.reviewId);
    if (!form) throw new PrototypeError("no local waiting form with this review id", 404);
    input.assertCaller(form.task?.project ?? form.round.project);
    const eligibility = formTimerEligibility(form.round, form.task);
    if (!eligibility.ok) throw new PrototypeError(`this form has no answer timer (${eligibility.reason})`, 409);
    const current = now();
    if (atMs < current + FORM_DEADLINE_MIN_MS || atMs > current + FORM_DEADLINE_MAX_MS) {
      throw new PrototypeError("at: between 5 minutes and 7 days from now");
    }
    const held = readFormDeadline(input.reviewId);
    if (held?.state === "cancelled") throw new PrototypeError("the operator cancelled this form's timer; only the operator restores it", 409);
    const at = new Date(atMs).toISOString();
    const entry = { at: new Date(current).toISOString(), by: { kind: "legatus" as const, conversationId: input.conversationId }, action: "set" as const };
    const base: FormDeadline = held?.state === "running" ? held
      : { reviewId: input.reviewId, taskId: form.taskId, project: form.task?.project ?? form.round.project, state: "running", at, due: at, basis: "", extendedMs: 0, history: [] };
    const record: FormDeadline = { ...base, state: "running", at, due: at, basis, history: withHistory(base, entry) };
    delete record.closed;
    writeFormDeadline(record, current);
    return record;
  }));
}

/**
 * The operator's one-tap actions: «+30 min» moves a running deadline, «Cancel»
 * keeps the time left, «Restore the timer» re-arms now plus that time. Each is
 * recorded with the operator who took it. The form must still be waiting.
 *
 * `authorize` runs under the round's decision lock, after the wait for it,
 * with the project the form belongs to now (null when no local form is left):
 * it re-checks the caller's session and project reach and answers the actor
 * to record. A refusal there writes nothing.
 */
export async function operatorFormDeadline(input: { reviewId: string; action: FormDeadlineOperatorAction;
  authorize: (project: string | null) => Exclude<FormDeadlineActor, { kind: "legatus" }>; now?: () => number }): Promise<FormDeadline> {
  const now = input.now ?? Date.now;
  return underDecisionLock(input.reviewId, () => {
    const held = readFormDeadline(input.reviewId);
    const form = localTimerForm(input.reviewId);
    const by = input.authorize(form ? form.task?.project ?? form.round.project : held?.project ?? null);
    if (!held || held.state === "closed") throw new PrototypeError("this form has no answer timer", 409);
    if (!form || form.round.decision) throw new PrototypeError("this form is no longer waiting", 409);
    if (input.action === "restore") return underSwitch(() => restoreFormDeadline(held, form, by, now()));
    const current = now();
    const stamp = new Date(current).toISOString();
    const history = withHistory(held, { at: stamp, by, action: input.action });
    let record: FormDeadline;
    if (input.action === "extend") {
      if (held.state !== "running") throw new PrototypeError("restore the timer before extending it", 409);
      const at = new Date(Date.parse(held.at) + FORM_DEADLINE_EXTEND_MS).toISOString();
      record = { ...held, at, due: at, extendedMs: held.extendedMs + FORM_DEADLINE_EXTEND_MS, history };
    } else {
      if (held.state !== "running") throw new PrototypeError("this timer is already cancelled", 409);
      record = { ...held, state: "cancelled", due: null, remainingMs: Math.max(0, Date.parse(held.at) - current), history };
    }
    writeFormDeadline(record, current);
    return record;
  });
}

/** Restore re-arms a deadline, so it checks eligibility (the switch included) and writes under the settings lock. */
function restoreFormDeadline(held: FormDeadline, form: NonNullable<ReturnType<typeof localTimerForm>>, by: Exclude<FormDeadlineActor, { kind: "legatus" }>, current: number): FormDeadline {
  if (held.state !== "cancelled") throw new PrototypeError("this timer is running", 409);
  const eligibility = formTimerEligibility(form.round, form.task);
  if (!eligibility.ok) throw new PrototypeError(`this form has no answer timer (${eligibility.reason})`, 409);
  const at = new Date(current + (held.remainingMs ?? 0)).toISOString();
  const record: FormDeadline = { ...held, state: "running", at, due: at, history: withHistory(held, { at: new Date(current).toISOString(), by, action: "restore" }) };
  delete record.remainingMs;
  writeFormDeadline(record, current);
  return record;
}
