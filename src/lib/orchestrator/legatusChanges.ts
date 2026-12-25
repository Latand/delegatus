import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { redactBounded } from "@/lib/monitor/redact";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { initializeStateCollectionsAsync, sharedStateReadonlyDatabase, stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { LegatusRefusal, type LegatusChangeNote, type LegatusDesignation, type LegatusExecution } from "./legatusExecution";
import { changedState, changeReverted, changeStillStands, legatusChangeUndoable, legatusUndoSteps, readLegatusSubject, type LegatusState, type LegatusStep, type LegatusSubject } from "./legatusSubjects";

/*
 * The record of what Legatus did on its standing authority
 * (docs/design/legatus/authority.md). A call writes its row before the effect
 * and settles it once after, so an interrupted call is visible as unfinished
 * and never as done. The author of every row is Legatus.
 */

export type LegatusChangePhase = "admitted" | "accepted" | "refused" | "unknown";
export interface LegatusChange {
  id: string;
  at: string;
  phase: LegatusChangePhase;
  /** The one project it touched; null for the installation, and for several. */
  project: string | null;
  /** Every project it touched. */
  projects: string[];
  tool: string;
  action: string | null;
  subject: LegatusSubject;
  reason: string;
  designation: LegatusDesignation;
  requestDigest: string;
  before: LegatusState | null;
  after: LegatusState | null;
  outcome: string | null;
  settledAt: string | null;
  /** Set while an undo runs, final once `at` is there. */
  undone: { startedAt: string; at?: string; by: LegatusUndoAuthor } | null;
  undoes: string | null;
}
export type LegatusUndoAuthor = { kind: "operator" } | { kind: "legatus"; conversationId: string };

interface Row {
  id: string; at: string; phase: LegatusChangePhase; project: string | null; spans_json: string | null; tool: string; action: string | null; subject_json: string; reason: string;
  designation_json: string; request_digest: string; token_digest: string | null; before_json: string | null; after_json: string | null;
  outcome: string | null; settled_at: string | null; undone_json: string | null; undoes: string | null;
}

const filename = () => statePath("state.sqlite");
const LABEL = "legatus-changes";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const json = <T>(value: string | null): T | null => value === null ? null : JSON.parse(value) as T;
const change = (row: Row): LegatusChange => ({
  id: row.id, at: row.at, phase: row.phase, project: row.project, projects: json<string[]>(row.spans_json) ?? (row.project ? [row.project] : []), tool: row.tool, action: row.action, subject: JSON.parse(row.subject_json) as LegatusSubject,
  reason: row.reason, designation: JSON.parse(row.designation_json) as LegatusDesignation, requestDigest: row.request_digest,
  before: json(row.before_json), after: json(row.after_json), outcome: row.outcome, settledAt: row.settled_at, undone: json(row.undone_json), undoes: row.undoes,
});

function reader(): Database | null {
  if (!existsSync(filename())) return null;
  const db = sharedStateReadonlyDatabase(filename());
  return db.query("SELECT 1 FROM sqlite_master WHERE name = 'legatus_changes'").get() ? db : null;
}
const rowOf = (db: Database, id: string) => db.query<Row, [string]>("SELECT * FROM legatus_changes WHERE id = ?").get(id);
async function write<T>(operation: (db: Database) => T): Promise<T> {
  if (!reader()) await initializeStateCollectionsAsync(filename(), []);
  return stateTransactionAsync(filename(), LABEL, operation);
}

/** Object keys sorted, so the same request reads the same however it was written. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, stable(item)]));
}
export const legatusRequestDigest = (tool: string, args: unknown) => digest(JSON.stringify([tool, stable(args)]));
/** One logical call of one conversation, however often it is sent. */
export const legatusChangeId = (conversationId: string, tool: string, requestId: string) =>
  `chg_${digest(JSON.stringify([conversationId, tool, requestId])).slice(0, 40)}`;

export interface LegatusChangeInput {
  id: string; tool: string; action?: string | null; projects: readonly string[]; subject: LegatusSubject; requestDigest: string; undoes?: string; now?: number;
}
export type LegatusChangeStart = { state: "running"; id: string; token: string; before: LegatusState | null } | { state: "settled"; change: LegatusChange };

/**
 * Records the call before its effect. A repeat of a finished call answers the
 * record; a repeat of an unfinished one takes it over under a new token, so an
 * older attempt still holding the previous token can do nothing more. The
 * value from before the first attempt stays.
 */
export async function beginLegatusChange(grant: LegatusExecution, input: LegatusChangeInput): Promise<LegatusChangeStart> {
  const before = readLegatusSubject(input.subject);
  const token = randomBytes(24).toString("base64url");
  const at = new Date(input.now ?? Date.now()).toISOString();
  const designation = JSON.stringify(grant.designation);
  const projects = [...new Set(input.projects.map(canonicalProject))].sort();
  return write(db => {
    grant.assert();
    for (const project of projects) grant.assert(project);
    const held = rowOf(db, input.id);
    if (held) {
      if (held.request_digest !== input.requestDigest) throw new LegatusRefusal("This clientRequestId already belongs to a different request. Nothing was done; use a new id for a new action.", "legatus_request_conflict");
      if (held.designation_json !== designation) throw new LegatusRefusal("This request was admitted under authority that has since ended. Nothing was done; send it again with a new clientRequestId.");
      if (held.phase === "accepted") return { state: "settled" as const, change: change(held) };
      // A refused attempt changed nothing, so the value now is the value before; any other may have.
      const kept = held.phase === "refused" ? before && JSON.stringify(before) : held.before_json;
      db.query("UPDATE legatus_changes SET phase = 'admitted', at = ?, token_digest = ?, before_json = ?, after_json = NULL, outcome = NULL, settled_at = NULL WHERE id = ?")
        .run(at, digest(token), kept, input.id);
      return { state: "running" as const, id: input.id, token, before: json<LegatusState>(kept) };
    }
    db.query(`INSERT INTO legatus_changes(id, at, phase, project, spans_json, tool, action, subject_json, reason, designation_json, request_digest, token_digest, before_json, undoes)
      VALUES (?, ?, 'admitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.id, at, projects.length === 1 ? projects[0]! : null, projects.length > 1 ? JSON.stringify(projects) : null, input.tool, input.action ?? null,
      JSON.stringify(input.subject), redactBounded(grant.reason, 1_000), designation, input.requestDigest, digest(token), before && JSON.stringify(before), input.undoes ?? null);
    return { state: "running" as const, id: input.id, token, before };
  });
}

export interface LegatusChangeEnd { phase: Exclude<LegatusChangePhase, "admitted">; outcome?: string | null; note?: LegatusChangeNote; now?: number }

/**
 * Settles the call once: a second settlement, or one from an attempt that was
 * taken over, changes nothing. An accepted change of a project is put before
 * that project's seat, whoever holds it by its next wake.
 */
export async function finishLegatusChange(id: string, token: string | null, end: LegatusChangeEnd): Promise<LegatusChange | null> {
  const open = reader(), held = open && rowOf(open, id);
  if (!held) return null;
  const note = end.note ?? {};
  const subject = note.subject ?? JSON.parse(held.subject_json) as LegatusSubject;
  const from = "before" in note ? note.before ?? null : note.subject ? null : json<LegatusState>(held.before_json);
  const to = "after" in note ? note.after ?? null : end.phase === "refused" ? from : readLegatusSubject(subject);
  // A refused call keeps no values: nothing changed. An unconfirmed one keeps the whole value before it, for the repeat that settles it.
  const { before, after } = end.phase === "refused" ? { before: null, after: null } : end.phase === "unknown" ? { before: from, after: null } : changedState(from, to);
  // What the writer names is where the effect landed; it never narrows a change of several projects.
  const spans = json<string[]>(held.spans_json);
  const project = spans ? null : note.project !== undefined ? note.project && canonicalProject(note.project) : held.project;
  const at = new Date(end.now ?? Date.now()).toISOString();
  return write(db => {
    const settled = db.query(`UPDATE legatus_changes SET phase = ?1, project = ?2, subject_json = ?3, before_json = ?4, after_json = ?5, outcome = ?6, settled_at = ?7
      WHERE id = ?8 AND phase = 'admitted' AND (?9 IS NULL OR token_digest = ?9)`)
      .run(end.phase, project, JSON.stringify(subject), before && JSON.stringify(before), after && JSON.stringify(after),
        end.outcome ? redactBounded(end.outcome, 600) : null, at, id, token === null ? null : digest(token)).changes > 0;
    const row = rowOf(db, id);
    // A write that left everything as it was is no news to the seat.
    const unchanged = end.phase === "accepted" && before !== null && after !== null && !Object.keys(after).length;
    const told = (spans ?? (project ? [project] : [])).filter(key => !isLegatusProject(key));
    if (settled && end.phase !== "refused" && !unchanged && told.length && db.query("SELECT 1 FROM sqlite_master WHERE name = 'seat_agenda'").get()) {
      const notice = db.query(`INSERT INTO seat_agenda(id, kind, target, source_project, ref, text) VALUES (?, 'legatus-change', ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
      for (const key of told) notice.run(`legatus-change:${id}${spans ? `:${key}` : ""}`, key, key, id, redactBounded(`${held.tool}${held.action ? ` ${held.action}` : ""}${end.phase === "unknown" ? " (result unconfirmed)" : ""}. Reason: ${held.reason}`, 400));
    }
    return row && change(row);
  });
}

/** The open row a request from the MCP server speaks for, or null when the token is not its current one. */
export function admittedLegatusChange(id: string, token: string): LegatusChange | null {
  const db = reader();
  const row = db && rowOf(db, id);
  return row && row.phase === "admitted" && row.token_digest === digest(token) ? change(row) : null;
}

/** Whether no newer attempt took the change over; true also once this attempt settled it, for a launch it left running. */
export function legatusChangeHeldBy(id: string, token: string): boolean {
  const db = reader();
  return !!db && rowOf(db, id)?.token_digest === digest(token);
}

export function readLegatusChange(id: string): LegatusChange | null {
  const db = reader();
  const row = db && rowOf(db, id);
  return row ? change(row) : null;
}

/** Newest first. `after` is the id of the last row already shown; `workspace` keeps what was done under one member binding. */
export function listLegatusChanges(options: { limit?: number; after?: string; project?: string; workspace?: string } = {}): { changes: LegatusChange[]; next: string | null } {
  const db = reader();
  if (!db) return { changes: [], next: null };
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const cursor = options.after ? rowOf(db, options.after) : null;
  if (options.after && !cursor) return { changes: [], next: null };
  const rows = db.query<Row, [string | null, string | null, string | null, number, string | null]>(`SELECT * FROM legatus_changes
    WHERE (?1 IS NULL OR project = ?1 OR EXISTS (SELECT 1 FROM json_each(COALESCE(spans_json, '[]')) WHERE value = ?1)) AND (?2 IS NULL OR (at, id) < (?2, ?3))
      AND (?5 IS NULL OR json_extract(designation_json, '$.workspace') = ?5) ORDER BY at DESC, id DESC LIMIT ?4`)
    .all(options.project ? canonicalProject(options.project) : null, cursor?.at ?? null, cursor?.id ?? null, limit + 1, options.workspace ?? null);
  return { changes: rows.slice(0, limit).map(change), next: rows.length > limit ? rows[limit - 1]!.id : null };
}

/** Calls whose process never came back, oldest first. */
export function openLegatusChanges(before: number, limit = 32): LegatusChange[] {
  return (reader()?.query<Row, [string, number]>("SELECT * FROM legatus_changes WHERE phase = 'admitted' AND at < ? ORDER BY at LIMIT ?")
    .all(new Date(before).toISOString(), limit) ?? []).map(change);
}

export type LegatusUndoState = "ready" | "running" | "undone" | "none";
export const legatusUndoState = (row: LegatusChange): LegatusUndoState => row.undone?.at ? "undone" : row.undone ? "running"
  : row.phase === "accepted" && !row.undoes && legatusChangeUndoable(row) ? "ready" : "none";

/** An undo that cannot run, with the words for the person who asked. */
export class LegatusUndoRefusal extends Error {
  constructor(readonly code: "not_found" | "already_undone" | "not_undoable" | "changed_since" | "running" | "failed", message: string) { super(message); }
}
const CHANGED_SINCE = "The value changed after this, so the earlier one was not put back";
/** An undo whose process died is free to run again after this long. */
const UNDO_LEASE_MS = 120_000;

/**
 * Puts back the value from before one change. It refuses when the value moved
 * since, so a later choice is never overwritten; `run` sends each request to
 * the writer that owns the value and throws when the writer refuses.
 */
export async function undoLegatusChange(id: string, by: LegatusUndoAuthor, run: (step: LegatusStep) => Promise<void>, options: { now?: number; assert?: () => void } = {}): Promise<LegatusChange> {
  const now = options.now ?? Date.now();
  const startedAt = new Date(now).toISOString();
  const claim = JSON.stringify({ startedAt, by } satisfies LegatusChange["undone"]);
  const row = await write(db => {
    options.assert?.();
    const held = rowOf(db, id);
    if (!held) throw new LegatusUndoRefusal("not_found", "No such change");
    const current = change(held);
    if (current.undone?.at) throw new LegatusUndoRefusal("already_undone", "This change was already undone");
    if (current.undone && now - Date.parse(current.undone.startedAt) < UNDO_LEASE_MS) throw new LegatusUndoRefusal("running", "This change is being undone now");
    if (current.phase !== "accepted" || current.undoes || !legatusChangeUndoable(current)) throw new LegatusUndoRefusal("not_undoable", "This change cannot be undone");
    db.query("UPDATE legatus_changes SET undone_json = ? WHERE id = ?").run(claim, id);
    return current;
  });
  const release = () => write(db => { db.query("UPDATE legatus_changes SET undone_json = NULL WHERE id = ? AND undone_json = ?").run(id, claim); });
  try {
    // An undo that died after its write finds the earlier value already back.
    const steps = changeReverted(row) ? [] : changeStillStands(row) ? legatusUndoSteps(row, `undo-${id}`) : null;
    if (!steps) throw new LegatusUndoRefusal("changed_since", CHANGED_SINCE);
    for (const step of steps) { options.assert?.(); await run(step); }
  } catch (error) {
    await release();
    if ((error as { body?: { code?: unknown } } | null)?.body?.code === "changed_since") throw new LegatusUndoRefusal("changed_since", CHANGED_SINCE);
    throw error instanceof LegatusUndoRefusal || error instanceof LegatusRefusal ? error
      : new LegatusUndoRefusal("failed", error instanceof Error ? error.message : String(error));
  }
  return write(db => {
    db.query("UPDATE legatus_changes SET undone_json = ? WHERE id = ? AND undone_json = ?")
      .run(JSON.stringify({ startedAt, at: new Date(options.now ?? Date.now()).toISOString(), by } satisfies LegatusChange["undone"]), id, claim);
    return change(rowOf(db, id)!);
  });
}

/** One change as a screen or an agent reads it. */
export interface LegatusChangeView {
  id: string; at: string; author: "legatus"; phase: LegatusChangePhase; project: string | null; projects: string[]; tool: string; action: string | null; subject: LegatusSubject;
  reason: string; before: LegatusState | null; after: LegatusState | null; outcome: string | null;
  undo: LegatusUndoState; undoneAt: string | null; undoneBy: LegatusUndoAuthor["kind"] | null;
}
const VALUE_CHARS = 600;
function clipped(value: unknown): unknown {
  if (typeof value === "string") return value.length > VALUE_CHARS ? `${value.slice(0, VALUE_CHARS - 1)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 20).map(clipped);
  return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipped(item)])) : value;
}
export function legatusChangeView(row: LegatusChange): LegatusChangeView {
  return { id: row.id, at: row.at, author: "legatus", phase: row.phase, project: row.project, projects: row.projects, tool: row.tool, action: row.action, subject: row.subject, reason: row.reason,
    before: clipped(row.before) as LegatusState | null, after: clipped(row.after) as LegatusState | null, outcome: row.outcome,
    undo: legatusUndoState(row), undoneAt: row.undone?.at ?? null, undoneBy: row.undone?.at ? row.undone.by.kind : null };
}
