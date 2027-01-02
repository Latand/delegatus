import fs from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import type { RuntimeEvent } from "./engineHost";
import type { TimeSpan } from "@/lib/pipelines/accounting";

type OpenTurn = { owner: string; turn: string; start: number; lastAt: number; tools: Record<string, number>; spans: TimeSpan[]; valid: boolean };
type ClosedTurn = { seq: number; spans: TimeSpan[] };
/** What this process observed for one session since its last flush. */
type SessionState = {
  source: string;
  seq: number;
  /** First sequence observed since the last flush, or null once flushed. */
  first: number | null;
  turn: OpenTurn | null;
  closed: ClosedTurn[];
};
type TimingFile = {
  filename: string;
  sessions: Map<string, SessionState>;
  /** Kept between flushes; `identity` is the file it was opened on. */
  db: Database | null;
  identity: string;
  timer: ReturnType<typeof setTimeout> | null;
  failing: boolean;
};

/** Observations reach the disk together this often. A crash loses at most
 * this much timing, and the lost part stays unknown in the time split. */
export const NATIVE_TIMING_FLUSH_MS = 5_000;
const MAX_SESSIONS = 1_024;
/** The reader uses the newest 256 turns of a session. */
const MAX_CLOSED_TURNS = 256;
const MAX_FILES = 8;

/* One owner per process: the bundler can load this module more than once, and
   two copies must neither disown each other's turns nor race for the file. */
const STATE = Symbol.for("delegatus.attemptTiming");
type Shared = { owner: string; files: Map<string, TimingFile>; exitHook: boolean };
const shared = (globalThis as { [STATE]?: Shared })[STATE] ??= { owner: crypto.randomUUID(), files: new Map(), exitHook: false };
// A fresh process cannot close a previous process's unobserved interval.
const owner = shared.owner;
function openDatabase(filename: string, readonly = false): Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Native timing requires Bun SQLite");
  return new sqlite.Database(filename, readonly ? { readonly: true } : { create: true });
}
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" ? v as Record<string, unknown> : {};
const toolTypes = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "imageGeneration", "collabAgentToolCall"]);
function boundaries(event: Extract<RuntimeEvent, { kind: "item" }>): { id: string; start: boolean }[] {
  const item = object(event.item);
  if (toolTypes.has(String(item.type)) && typeof item.id === "string") return [{ id: item.id, start: event.phase === "started" }];
  const content = object(item.message).content;
  if (!Array.isArray(content)) return [];
  return content.flatMap<{ id: string; start: boolean }>(block => {
    const row = object(block);
    return row.type === "tool_use" && typeof row.id === "string" ? [{ id: row.id, start: true }]
      : row.type === "tool_result" && typeof row.tool_use_id === "string" ? [{ id: row.tool_use_id, start: false }] : [];
  });
}

function fileIdentity(filename: string): string | null {
  try { const stat = fs.statSync(filename); return `${stat.dev}:${stat.ino}`; }
  catch { return null; }
}

function closeDatabase(file: TimingFile): void {
  const db = file.db;
  file.db = null;
  try { db?.close(); } catch { /* the file itself may already be gone */ }
}

/** The kept writer connection. Write-ahead logging with `synchronous=NORMAL`
 * commits without a disk sync; only a checkpoint syncs. A power loss can drop
 * the newest commits and cannot damage the file. */
function writer(file: TimingFile): Database {
  if (file.db && fileIdentity(file.filename) !== file.identity) closeDatabase(file);
  if (file.db) return file.db;
  const db = openDatabase(file.filename);
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
    db.exec("CREATE TABLE IF NOT EXISTS timing_open(session TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT); CREATE TABLE IF NOT EXISTS timing_spans(session TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(session,seq))");
  } catch (error) { db.close(); throw error; }
  file.identity = fileIdentity(file.filename) ?? "";
  return file.db = db;
}

function writeSession(db: Database, directory: string, session: string, state: SessionState): void {
  const row = db.query<{ source: string; seq: number }, [string]>("SELECT source,seq FROM timing_open WHERE session=?").get(session);
  /* Another process can hold a newer ledger of this session by the time a
     buffered observation is written. The ledger on disk decides whose it is. */
  if (row && row.source !== state.source) {
    const current = fileIdentity(path.join(directory, `${encodeURIComponent(session)}.jsonl`));
    if (current !== null && current !== state.source) return;
  }
  const replaced = row && (row.source !== state.source || state.first === 1 && row.seq > 1);
  if (replaced) db.query("DELETE FROM timing_spans WHERE session=?").run(session);
  for (const turn of state.closed) db.query("INSERT OR IGNORE INTO timing_spans VALUES(?,?,?)").run(session, turn.seq, JSON.stringify(turn.spans));
  if (row && !replaced && row.seq >= state.seq) return;
  db.query("INSERT INTO timing_open VALUES(?,?,?,?) ON CONFLICT(session) DO UPDATE SET source=excluded.source,seq=excluded.seq,value=excluded.value")
    .run(session, state.source, state.seq, state.turn ? JSON.stringify(state.turn) : null);
}

/** Write the buffered observations of one file, all in one transaction. A
 * failure keeps them for the next flush. */
function flushFile(file: TimingFile): void {
  if (file.timer) { clearTimeout(file.timer); file.timer = null; }
  const dirty = [...file.sessions].filter(([, state]) => state.first !== null);
  if (dirty.length) {
    const directory = path.dirname(file.filename);
    if (!fs.existsSync(directory)) { // Nothing is left to describe.
      closeDatabase(file);
      shared.files.delete(file.filename);
      return;
    }
    try {
      withViewerOperation("accounting.timing-flush", () => {
        const db = writer(file);
        db.transaction(() => { for (const [session, state] of dirty) writeSession(db, directory, session, state); }).immediate();
      });
      file.failing = false;
    } catch {
      if (!file.failing) console.warn("[accounting] native timing flush refused; it is retried");
      file.failing = true;
      closeDatabase(file);
      schedule(file);
      return;
    }
    for (const [session, state] of dirty) {
      state.first = null;
      state.closed = [];
      if (!state.turn) file.sessions.delete(session);
    }
  }
}

function schedule(file: TimingFile): void {
  if (file.timer) return;
  file.timer = setTimeout(() => { file.timer = null; flushFile(file); }, NATIVE_TIMING_FLUSH_MS);
  file.timer.unref?.();
}

function timingFile(directory: string): TimingFile {
  const filename = path.join(directory, "timing.sqlite");
  let file = shared.files.get(filename);
  if (!file) {
    if (shared.files.size >= MAX_FILES) {
      const oldest = shared.files.values().next().value!;
      flushFile(oldest);
      if (oldest.timer) clearTimeout(oldest.timer);
      closeDatabase(oldest);
      shared.files.delete(oldest.filename);
    }
    file = { filename, sessions: new Map(), db: null, identity: "", timer: null, failing: false };
    shared.files.set(filename, file);
  }
  if (!shared.exitHook) {
    shared.exitHook = true;
    process.once("exit", () => { for (const each of [...shared.files.values()]) { flushFile(each); closeDatabase(each); } });
  }
  return file;
}

/** Compact native observations beside the event ledger. No transcript reads,
 * no delta writes, no retained payloads, and bounded open-turn state. The
 * caller only updates memory: {@link flushFile} writes from a timer. */
export function recordNativeTiming(directory: string, session: string, event: RuntimeEvent, gap = false, source = ""): void {
  if (event.kind !== "turn-started" && event.kind !== "turn-ended" && event.kind !== "item") return;
  const at = Date.parse(event.accountingAt ?? "");
  if (!Number.isFinite(at)) return; // Reconstructed history carries no clock.
  const file = timingFile(directory);
  let state = file.sessions.get(session);
  if (!state || state.source !== source || event.seq === 1 && state.seq > 1) {
    file.sessions.delete(session);
    // An evicted turn is never closed, so its remaining time stays unknown.
    if (file.sessions.size >= MAX_SESSIONS) file.sessions.delete(file.sessions.keys().next().value!);
    state = { source, seq: 0, first: null, turn: null, closed: [] };
    file.sessions.set(session, state);
  } else if (state.seq >= event.seq) return;
  let turn = state.turn;
  if (turn && gap) turn.valid = false;
  if (event.kind === "turn-started") turn = { owner, turn: event.turnId, start: at, lastAt: at, tools: {}, spans: [], valid: true };
  else if (event.kind === "item" && turn && event.turnId === turn.turn) {
    for (const boundary of boundaries(event)) {
      if (boundary.start) {
        if (Object.keys(turn.tools).length >= 128) turn.valid = false;
        else if (!Object.hasOwn(turn.tools, boundary.id)) turn.tools = Object.fromEntries([...Object.entries(turn.tools), [boundary.id, at]]);
      } else {
        const start = Object.hasOwn(turn.tools, boundary.id) ? turn.tools[boundary.id] : undefined;
        if (start === undefined || at < start) turn.valid = false;
        else if (turn.spans.length < 4096) turn.spans.push({ kind: "tools", start, end: at });
        else turn.valid = false;
        delete turn.tools[boundary.id];
      }
    }
    if (at < turn.lastAt) turn.valid = false; else turn.lastAt = at;
  } else if (event.kind === "turn-ended" && turn && event.turnId === turn.turn) {
    const spans: TimeSpan[] = turn.valid && !Object.keys(turn.tools).length && at >= turn.lastAt
      ? [{ kind: "model", start: turn.start, end: at }, ...turn.spans] : [];
    state.closed.push({ seq: event.seq, spans });
    if (state.closed.length > MAX_CLOSED_TURNS) state.closed.shift();
    turn = null;
  }
  state.turn = turn;
  state.seq = event.seq;
  state.first ??= event.seq;
  /* A ledger that starts over can reuse the previous inode. Only a prompt write
     tells that apart from a late flush behind a successor's newer row. */
  if (event.seq === 1) flushFile(file); else schedule(file);
}

/** Write what this process still buffers, so a reader that follows sees it. */
export function flushNativeTiming(directory = statePath("structured-host-events")): void {
  const file = shared.files.get(path.join(directory, "timing.sqlite"));
  if (file) flushFile(file);
}

/** One session, closed intervals and the last observed open-turn boundary.
 * The bounded tail cannot attribute
 * omitted time: it remains unknown in the attempt's reconciliation. */
export function readNativeTiming(session: string, directory = statePath("structured-host-events")): TimeSpan[] {
  const filename = path.join(directory, "timing.sqlite");
  flushNativeTiming(directory);
  if (!fs.existsSync(filename)) return [];
  const db = openDatabase(filename, true);
  try {
    db.exec("PRAGMA busy_timeout=0");
    // Reserve room in the attempt for bounded check observations too. Keep
    // whole turns: dropping a tool span while retaining its turn would label
    // that missing observation as model time.
    const limit = 4096 - 512;
    const result: TimeSpan[] = [];
    const current = db.query<{ value: string | null }, [string]>("SELECT value FROM timing_open WHERE session=?").get(session);
    const turn: OpenTurn | null = current?.value ? JSON.parse(current.value) : null;
    if (turn?.valid && turn.lastAt >= turn.start) {
      const active: TimeSpan[] = [{ kind: "model", start: turn.start, end: turn.lastAt }, ...turn.spans,
        ...Object.values(turn.tools).map(start => ({ kind: "tools" as const, start, end: turn.lastAt }))];
      if (active.length <= limit) result.push(...active);
    }
    const rows = db.query<{ value: string }, [string]>("SELECT value FROM timing_spans WHERE session=? ORDER BY seq DESC LIMIT 256").iterate(session);
    for (const row of rows) {
      const spans = JSON.parse(row.value) as TimeSpan[];
      if (result.length + spans.length > limit) break;
      result.push(...spans);
    }
    return result;
  } finally { db.close(); }
}
