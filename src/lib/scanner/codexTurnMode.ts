import fs from "node:fs";
import { PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { globalCache } from "./caches";
import { codexTurnEffort, recordValue, stringValue } from "./json";

/** What the open turn runs in, or `closed` when the last one ended. */
export type CodexTurnMode = "persistent" | "ordinary" | "closed";
type Row = Record<string, unknown>;

/** The turn a run of records ends in. `resolved` says its effort needs no older record. */
export interface CodexTurn {
  id: string | null;
  open: boolean;
  effort: string | null;
  resolved: boolean;
}

const STARTS = new Set(["task_started", "turn_started"]);
const ENDS = new Set(["task_complete", "turn_complete", "turn_completed", "turn_aborted"]);
const BOUNDARIES = new Set(["turn_context", ...STARTS, ...ENDS, "user_message"]);
const NEEDLES = [...BOUNDARIES].map((type) => Buffer.from(type));
const rowType = (record: Row) => record.type === "turn_context" ? "turn_context" : String(recordValue(record.payload)?.type ?? "");

interface Boundary { type: string; id: string | null; effort: string | null }
function boundary(record: Row): Boundary | null {
  const type = rowType(record);
  return BOUNDARIES.has(type) ? { type, id: stringValue(recordValue(record.payload)?.turn_id), effort: type === "turn_context" ? codexTurnEffort(record) : null } : null;
}

function foldBoundaries(rows: readonly Boundary[], before: CodexTurn | null): CodexTurn | null {
  let turn = before;
  for (const { type, id, effort } of rows) {
    if (type === "turn_context") {
      // A context belongs to the turn whose id it carries, whichever of the two was written first.
      turn = turn && !turn.open && id && id === turn.id ? { ...turn, effort, resolved: true }
        : { id: id ?? (turn?.open ? turn.id : null), open: true, effort, resolved: true };
    } else if (STARTS.has(type)) {
      if (!(turn?.open && id && turn.id === id)) turn = { id, open: true, effort: null, resolved: false };
    } else if (ENDS.has(type)) {
      // The end of an earlier turn may arrive late; it says nothing about the one that runs.
      if (turn?.open && id && turn.id && turn.id !== id) continue;
      turn = turn?.open && (turn.id || turn.effort) ? { ...turn, id: id ?? turn.id, open: false } : { id, open: false, effort: null, resolved: false };
    } else if (turn && !turn.open) {
      // A steer is one more message inside the turn; after an end it opens the next one.
      turn = { id: null, open: true, effort: null, resolved: turn.resolved };
    }
  }
  return turn;
}

/** The turn a transcript window ends in; null when it holds no boundary of it. */
export function windowCodexTurn(records: readonly Row[], prefixTruncated: boolean): CodexTurn | null {
  const turn = foldBoundaries(records.flatMap((record) => boundary(record) ?? []), null);
  // With nothing before the window there is nothing older to ask.
  return turn && !prefixTruncated ? { ...turn, resolved: true } : turn;
}

export function codexModeOf(turn: CodexTurn | null): CodexTurnMode | null {
  return !turn ? null : !turn.open ? "closed" : turn.effort === PERSISTENT_EFFORT ? "persistent" : "ordinary";
}

/** Reads the mode of the turn the records end in; null when they hold neither its
    start nor its context, which a bounded window of a long turn does not. */
export function codexTurnMode(records: readonly Row[]): CodexTurnMode | null {
  return codexModeOf(windowCodexTurn(records, true));
}

const CHUNK_BYTES = 1024 * 1024;
/** A turn context carries the instructions of its turn; no boundary record comes near this. */
const LINE_BYTES = 2 * CHUNK_BYTES;
/** How far back an idle transcript is read for display. A running turn is followed to its start. */
const IDLE_LOOK_BACK_BYTES = 64 * CHUNK_BYTES;
const KEPT = 4096;
interface Known { inode: number; size: number; /** The end of the last whole line read. */ offset: number; turn: CodexTurn | null; limited: boolean }
const known = globalCache<Known>("codexTurn-v2");
const reading = new Map<string, Promise<CodexTurn | null>>();

function boundaryRows(bytes: Buffer): Boundary[] {
  if (!NEEDLES.some((needle) => bytes.includes(needle))) return [];
  return bytes.toString("utf8").split("\n").flatMap((line) => {
    if (![...BOUNDARIES].some((type) => line.includes(type))) return [];
    try {
      const row = recordValue(JSON.parse(line));
      return row ? boundary(row) ?? [] : [];
    } catch { return []; }
  });
}

/** Reads backwards from `to` until a turn is settled or `from` is reached. A line longer than
    any boundary record is dropped as it is read, so it is neither held nor copied. */
async function readBack(file: fs.promises.FileHandle, from: number, to: number, before: CodexTurn | null): Promise<{ turn: CodexTurn | null; offset: number }> {
  let later: Boundary[] = [];
  let rest: Buffer[] = [], held = 0, dropped = false, offset: number | null = null;
  for (let end = to; end > from;) {
    const start = Math.max(from, end - CHUNK_BYTES);
    const chunk = Buffer.allocUnsafe(end - start);
    const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
    if (bytesRead !== chunk.length) throw new Error("the transcript changed while it was read");
    const last = chunk.lastIndexOf(0x0a);
    if (last < 0 && start > from) {
      dropped ||= (held += chunk.length) > LINE_BYTES;
      rest = dropped ? [] : [chunk, ...rest];
      end = start;
      continue;
    }
    const first = start > from ? chunk.indexOf(0x0a) : -1;
    const rows = boundaryRows(chunk.subarray(first + 1, last + 1));
    // What follows the file's last newline is a record still being written. The next read takes it.
    if (offset === null) offset = start + last + 1;
    else if (!dropped && held + chunk.length - last <= LINE_BYTES) rows.push(...boundaryRows(Buffer.concat([chunk.subarray(last + 1), ...rest])));
    later = [...rows, ...later];
    const turn = foldBoundaries(later, null);
    if (turn?.resolved) return { turn, offset };
    rest = first >= 0 ? [chunk.subarray(0, first)] : [];
    held = Math.max(first, 0);
    dropped = held > LINE_BYTES;
    end = start;
  }
  return { turn: foldBoundaries(later, before), offset: offset ?? from };
}

async function lookUp(pathname: string, limit: number): Promise<CodexTurn | null> {
  const file = await fs.promises.open(pathname, "r");
  try {
    const { size, ino } = await file.stat();
    const held = known.get(pathname);
    const last = held && held.inode === ino && held.offset <= size && (!held.limited || held.turn?.resolved || limit < Infinity) ? held : null;
    if (last?.size === size) return last.turn;
    const from = Math.max(last?.offset ?? 0, size - limit);
    const reached = last !== null && from === last.offset;
    const { turn, offset } = await readBack(file, from, size, reached ? last.turn : null);
    known.delete(pathname);
    known.set(pathname, { inode: ino, size, offset, turn: from === 0 && turn ? { ...turn, resolved: true } : turn, limited: reached ? last.limited : from > 0 });
    while (known.size > KEPT) known.delete(known.keys().next().value!);
    return turn;
  } finally { await file.close(); }
}

function findOnce(pathname: string, limit: number): Promise<CodexTurn | null> {
  const key = `${limit}:${pathname}`;
  let read = reading.get(key);
  if (!read) {
    read = lookUp(pathname, limit).catch(() => null).finally(() => reading.delete(key));
    reading.set(key, read);
  }
  return read;
}

/**
 * The turn a transcript ends in, when its bounded window (`records`) may no longer reach
 * back to it. A turn in persistent mode writes for hours, so its context leaves the window
 * long before the turn ends. The file is read off the event loop, once to the turn's start
 * and then only where it grew; callers asking together share one read.
 */
export async function findCodexTurn(pathname: string, records: readonly Row[], prefixTruncated: boolean): Promise<CodexTurn | null> {
  const turn = windowCodexTurn(records, prefixTruncated);
  return turn?.resolved || !prefixTruncated ? turn : await findOnce(pathname, Infinity) ?? turn;
}

/** What an earlier read at this size or past it found, without reading. */
export function knownCodexTurn(pathname: string, size: number): CodexTurn | null {
  const held = known.get(pathname);
  return held && held.size >= size ? held.turn : null;
}

const idle = new Set<string>();
let idleRead: Promise<void> | null = null;
/** Asks for an idle transcript's last turn, for display. One file at a time and never waited
    for: a later scan shows what was found. */
export function requestCodexTurn(pathname: string, size: number): void {
  if (known.get(pathname)?.size === size) return;
  idle.add(pathname);
  idleRead ??= (async () => {
    for (let next = idle.values().next(); !next.done; next = idle.values().next()) {
      await findOnce(next.value, IDLE_LOOK_BACK_BYTES);
      idle.delete(next.value);
    }
  })().finally(() => { idleRead = null; });
}

/** Resolves once no requested read is left. */
export async function codexTurnReadsSettled(): Promise<void> {
  while (idleRead) await idleRead;
}
