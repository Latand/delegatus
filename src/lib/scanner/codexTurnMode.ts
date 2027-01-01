import fs from "node:fs";
import { PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { globalCache } from "./caches";
import { codexTurnEffort, recordValue, stringValue } from "./json";

/** What the open turn runs in, or `closed` when the last one ended. */
export type CodexTurnMode = "persistent" | "ordinary" | "closed";
type Row = Record<string, unknown>;

const STARTS = new Set(["task_started", "turn_started"]);
const ENDS = new Set(["task_complete", "turn_complete", "turn_completed", "turn_aborted"]);
const rowType = (record: Row) => record.type === "turn_context" ? "turn_context" : String(recordValue(record.payload)?.type ?? "");
const turnId = (record: Row) => stringValue(recordValue(record.payload)?.turn_id);

/** Reads the mode of the turn the records end in; null when they hold neither its
    start nor its context, which a bounded window of a long turn does not. */
export function codexTurnMode(records: readonly Row[], before: CodexTurnMode | null = null): CodexTurnMode | null {
  let mode = before;
  let context: { id: string | null; mode: CodexTurnMode } | null = null;
  for (const record of records) {
    const type = rowType(record);
    if (type === "turn_context") {
      mode = codexTurnEffort(record) === PERSISTENT_EFFORT ? "persistent" : "ordinary";
      context = { id: turnId(record), mode };
    } else if (STARTS.has(type)) {
      // A context belongs to the turn whose id it carries, whichever of the two was written first.
      mode = context?.id && context.id === turnId(record) ? context.mode : "ordinary";
    } else if (ENDS.has(type)) mode = "closed";
    // A steer is one more message inside the turn; after an end it opens the next one.
    else if (type === "user_message" && mode === "closed") mode = "ordinary";
  }
  return mode;
}

const CHUNK_BYTES = 1024 * 1024;
/** One cold look back into a transcript. Later scans read only what was appended. */
const LOOK_BACK_BYTES = 64 * CHUNK_BYTES;
const KEPT = 512;
const turnModes = globalCache<{ size: number; inode: number; mode: CodexTurnMode | null }>("codexTurnMode");
const BOUNDARIES = new Set(["turn_context", ...STARTS, ...ENDS, "user_message"]);

function boundaryRows(text: string): Row[] {
  return text.split("\n").flatMap((line) => {
    if (![...BOUNDARIES].some((type) => line.includes(type))) return [];
    try {
      const row = recordValue(JSON.parse(line));
      return row && BOUNDARIES.has(rowType(row)) ? [row] : [];
    } catch { return []; }
  });
}

/** The newest boundaries between `from` and `to`, read backwards until one settles the mode. */
function lookBack(pathname: string, from: number, to: number, before: CodexTurnMode | null): CodexTurnMode | null {
  const fd = fs.openSync(pathname, "r");
  try {
    const later: Row[] = [];
    let end = to;
    // The bytes of a line whose start lies in an earlier chunk.
    let rest = Buffer.alloc(0);
    while (end > from) {
      const start = Math.max(from, end - CHUNK_BYTES);
      const chunk = Buffer.alloc(end - start);
      fs.readSync(fd, chunk, 0, chunk.length, start);
      const joined = Buffer.concat([chunk, rest]);
      const cut = start > from ? joined.indexOf(0x0a) : -1;
      if (start > from && cut < 0) { rest = joined; end = start; continue; }
      rest = joined.subarray(0, cut + 1);
      const rows = boundaryRows(joined.subarray(cut + 1).toString("utf8"));
      later.unshift(...rows);
      // A context or a boundary settles it; a message alone does not.
      if (rows.some((row) => rowType(row) !== "user_message")) return codexTurnMode(later);
      end = start;
    }
    return codexTurnMode(later, before);
  } finally { fs.closeSync(fd); }
}

/**
 * The mode of the open turn of a transcript whose bounded window (`records`) may
 * no longer reach back to it. A turn in persistent mode writes for hours, so its
 * context leaves the window long before the turn ends. The answer is kept per
 * file and carried over what was appended since.
 */
export function openCodexTurnMode(pathname: string, records: readonly Row[], prefixTruncated: boolean): CodexTurnMode | null {
  let mode = codexTurnMode(records);
  let stat: fs.Stats;
  try { stat = fs.statSync(pathname); } catch { return mode; }
  if (mode === null && prefixTruncated) {
    const known = turnModes.get(pathname);
    const last = known && known.inode === stat.ino && known.size <= stat.size ? known : null;
    if (last?.size === stat.size) mode = last.mode;
    else {
      const from = Math.max(last?.size ?? 0, stat.size - LOOK_BACK_BYTES);
      try { mode = lookBack(pathname, from, stat.size, last && from === last.size ? last.mode : null); }
      catch { return null; }
    }
  }
  turnModes.delete(pathname);
  turnModes.set(pathname, { size: stat.size, inode: stat.ino, mode });
  while (turnModes.size > KEPT) turnModes.delete(turnModes.keys().next().value!);
  return mode;
}
