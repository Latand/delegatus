import fs from "node:fs";

import { MeasuredCache } from "@/lib/cacheTelemetry";
import { nativeCompaction } from "@/lib/session/compaction";

/* Claude's own automatic compactions in one transcript.
 *
 * Claude Code compacts a conversation when its context nears the CLI's own
 * auto-compact window, which can sit far below the model's registered window
 * (an Opus seat with a 1,000,000-token window compacted at about 367,000
 * tokens every time). After a compaction the newest provider usage is small
 * again, so a reading of the current context alone never shows that the
 * conversation reached the engine's limit. Each `compact_boundary` row with
 * trigger `auto` records that limit as `preTokens`.
 *
 * Transcripts only grow, so each one is scanned once and then from where the
 * previous scan stopped, at most SCAN_BUDGET_BYTES per call: a long transcript
 * is caught up over several calls and no call reads more than the budget.
 * The cache is bounded and owned here.
 */

const CHUNK_BYTES = 1024 * 1024;
const SCAN_BUDGET_BYTES = 32 * 1024 * 1024;
const CACHE_LIMIT = 64;
const MARKER = Buffer.from("\"compact_boundary\"");
// Every supported native record includes this sequence, including both
// spellings of contextCompaction. Only inspect rows in matching chunks.
const COMPACTION_FRAGMENT = Buffer.from("ompact");

export interface AutoCompactionScan {
  /** Automatic compaction boundaries found so far. */
  count: number;
  /** Context size Claude reported just before the newest automatic compaction. */
  lastPreTokens: number | null;
  /** The newest automatic compaction's own timestamp, when the row has one. */
  lastAt: string | null;
  /** True when the scan reached the end of the file as it was measured. */
  complete: boolean;
}

interface ScanCursor {
  ino: number;
  scannedBytes: number;
  /** The row at scannedBytes started before this scan and has no newline yet. */
  skipping: boolean;
}

interface ScanState extends ScanCursor {
  count: number;
  lastPreTokens: number | null;
  lastAt: string | null;
}

const scans = new MeasuredCache<string, ScanState>("auto-compaction-scans", "orchestrator/compactionScan");

function boundary(line: Buffer): { preTokens: number | null; at: string | null } | null {
  if (line.indexOf(MARKER) < 0) return null;
  try {
    const row = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
    if (row.type !== "system" || row.subtype !== "compact_boundary") return null;
    const metadata = row.compactMetadata && typeof row.compactMetadata === "object" ? row.compactMetadata as Record<string, unknown> : {};
    if (metadata.trigger !== "auto") return null;
    const pre = metadata.preTokens;
    return {
      preTokens: typeof pre === "number" && Number.isFinite(pre) && pre > 0 ? pre : null,
      at: typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp)) ? row.timestamp : null,
    };
  } catch {
    return null;
  }
}

/** Read a transcript's rows from where the previous scan of it stopped.
    `oversized` gets the head of a row too long to be read whole. */
function scanRows<S extends ScanCursor>(path: string, budgetBytes: number, cache: MeasuredCache<string, S>, fresh: (ino: number) => S,
  row: (state: S, line: Buffer) => void, oversized?: (state: S, head: Buffer) => void, tail = false): { state: S; complete: boolean; reachedEnd: boolean } | null {
  try {
    const stat = fs.statSync(path);
    const key = tail ? path + "\0recent" : path;
    let state = cache.get(key);
    if (!state || state.ino !== stat.ino || state.scannedBytes > stat.size) state = fresh(stat.ino);
    if (tail && stat.size - state.scannedBytes > budgetBytes) {
      state = fresh(stat.ino);
      state.scannedBytes = stat.size - budgetBytes;
      state.skipping = true;
    }
    const end = Math.min(stat.size, state.scannedBytes + budgetBytes);
    if (state.scannedBytes < end) {
      const descriptor = fs.openSync(path, "r");
      try {
        const buffer = Buffer.alloc(CHUNK_BYTES);
        let carried = Buffer.alloc(0);
        let cursor = state.scannedBytes;
        while (cursor < end) {
          const bytesRead = fs.readSync(descriptor, buffer, 0, Math.min(CHUNK_BYTES, end - cursor), cursor);
          if (bytesRead <= 0) break;
          cursor += bytesRead;
          let chunk: Buffer = buffer.subarray(0, bytesRead);
          if (state.skipping) {
            const newline = chunk.indexOf(0x0a);
            if (newline < 0) { state.scannedBytes = cursor; continue; }
            chunk = chunk.subarray(newline + 1);
            state.skipping = false;
            state.scannedBytes = cursor - chunk.length;
          }
          const combined = carried.length ? Buffer.concat([carried, chunk]) : chunk;
          let start = 0;
          if (combined.indexOf(COMPACTION_FRAGMENT) < 0) {
            // Retain the incomplete suffix. A marker can straddle two reads.
            start = combined.lastIndexOf(0x0a) + 1;
          } else {
            for (let newline = combined.indexOf(0x0a); newline >= 0; newline = combined.indexOf(0x0a, start)) {
              row(state, combined.subarray(start, newline));
              start = newline + 1;
            }
          }
          state.scannedBytes += start;
          carried = Buffer.from(combined.subarray(start));
          // Stepping over a row of a chunk or more keeps every call moving
          // forward; only its head is looked at.
          if (carried.length >= CHUNK_BYTES) {
            oversized?.(state, carried.subarray(0, 512));
            state.scannedBytes += carried.length;
            carried = Buffer.alloc(0);
            state.skipping = true;
          }
        }
      } finally {
        fs.closeSync(descriptor);
      }
    }
    cache.delete(key);
    cache.set(key, state);
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return { state, complete: state.scannedBytes >= stat.size, reachedEnd: end >= stat.size };
  } catch {
    return null;
  }
}

/** Automatic compactions recorded in a transcript; null when the file cannot be read. */
export function scanAutoCompactions(path: string, budgetBytes = SCAN_BUDGET_BYTES): AutoCompactionScan | null {
  const scan = scanRows(path, budgetBytes, scans, ino => ({ ino, scannedBytes: 0, skipping: false, count: 0, lastPreTokens: null, lastAt: null }), (state, line) => {
    const found = boundary(line);
    if (!found) return;
    state.count += 1;
    state.lastPreTokens = found.preTokens;
    state.lastAt = found.at;
  });
  return scan && { count: scan.state.count, lastPreTokens: scan.state.lastPreTokens, lastAt: scan.state.lastAt, complete: scan.complete };
}

/* Every completed compaction, of either engine and however it was started
 * (#5055). What it is for is the seat tick: after one, the seat no longer
 * holds what earlier wakes showed it. */

/** Only complementary Codex representations may describe the same event.
 * A second boundary of the same kind always starts a new group. */
const SAME_COMPACTION_MS = 10_000;
const NATIVE_MARKERS = ["compact_boundary", "compact", "compacted", "context_compacted", "context_compaction", "contextCompaction", "ContextCompaction"]
  .map(name => Buffer.from(`"${name}"`));

type Representation = "history" | "event" | "item" | "claude";
interface NativeScanState extends ScanCursor {
  count: number; at: string | null; lastRowMs: number | null;
  representations: Representation[];
}

const nativeScans = new MeasuredCache<string, NativeScanState>("native-compaction-scans", "orchestrator/compactionScan");

function noteCompaction(state: NativeScanState, timestamp: unknown, kind: Representation): void {
  const at = typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp)) ? timestamp : null;
  const ms = at === null ? null : Date.parse(at);
  const same = kind !== "claude" && !state.representations.includes("claude") && !state.representations.includes(kind)
    && ms !== null && state.lastRowMs !== null && Math.abs(ms - state.lastRowMs) <= SAME_COMPACTION_MS;
  if (same) { state.representations.push(kind); return; }
  state.lastRowMs = ms;
  state.representations = [kind];
  state.count += 1;
  state.at = at && at === state.at ? at + "#" + state.count : at;
}

/** What stands for the mark of a transcript read through without one. */
export const NO_COMPACTION = "none";

/** The newest completed compaction in a transcript: `mark` names it and is the
    same at every later read until another one happens; null when there is none.
    `complete` is false while a long transcript is still being caught up; a row
    still being written at its end does not hold the answer back. */
export function newestCompaction(path: string, budgetBytes = SCAN_BUDGET_BYTES, tail = false): { mark: string | null; complete: boolean } | null {
  const scan = scanRows(path, budgetBytes, nativeScans, ino => ({ ino, scannedBytes: 0, skipping: false, count: 0, at: null, lastRowMs: null, representations: [] }), (state, line) => {
    if (line.indexOf(COMPACTION_FRAGMENT) < 0) return;
    if (!NATIVE_MARKERS.some(marker => line.indexOf(marker) >= 0)) return;
    try {
      const row = JSON.parse(line.toString("utf8")) as Record<string, unknown> | null;
      if (row && nativeCompaction(row)) {
        const kind = row.type === "event_msg" ? "event" : row.type === "response_item" ? "item"
          : row.type === "compacted" && row.payload ? "history" : "claude";
        noteCompaction(state, row.timestamp, kind);
      }
    } catch { /* not a transcript row */ }
  }, (state, head) => {
    // Codex keeps the replacement history inside the row, which can pass a megabyte.
    const text = head.toString("utf8");
    if (/^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"compacted"/.test(text)) noteCompaction(state, /^\{"timestamp":"([^"]*)"/.exec(text)?.[1], "history");
  }, tail);
  return scan && { mark: scan.state.count ? scan.state.at ?? `#${scan.state.count}` : null, complete: scan.reachedEnd };
}

/** Bound a cold wake to two small slices. A recent boundary can restore the
 * mandate immediately while the older prefix catches up across later calls.
 * Only the complete forward scan can prove that no boundary exists. */
export function wakeCompactionMark(path: string): string | null {
  const slice = 4 * CHUNK_BYTES;
  // Keep the first wake short. Subsequent calls catch up within the
  // original per-wake budget, including the recent end of the file.
  const scan = newestCompaction(path, nativeScans.has(path) ? SCAN_BUDGET_BYTES - slice : slice);
  if (!scan) return null;
  if (scan.complete) return scan.mark ?? NO_COMPACTION;
  const tail = newestCompaction(path, slice, true);
  return tail?.complete ? tail.mark : null;
}
