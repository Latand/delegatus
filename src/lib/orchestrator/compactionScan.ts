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
/** In every row either engine writes at a compaction (nativeCompaction), and in few others. */
const MARKER = Buffer.from("ompact");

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

interface ScanState {
  ino: number;
  scannedBytes: number;
  /** The row at scannedBytes started before this scan and has no newline yet. */
  skipping: boolean;
  count: number;
  lastPreTokens: number | null;
  lastAt: string | null;
  /** Compactions of either engine, asked for or automatic. */
  every: number;
}

const scans = new MeasuredCache<string, ScanState>("auto-compaction-scans", "orchestrator/compactionScan");

function boundary(line: Buffer): { automatic: boolean; preTokens: number | null; at: string | null } | null {
  if (line.indexOf(MARKER) < 0) return null;
  try {
    const row = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
    if (!nativeCompaction(row)) return null;
    const metadata = row.compactMetadata && typeof row.compactMetadata === "object" ? row.compactMetadata as Record<string, unknown> : {};
    const pre = metadata.preTokens;
    return {
      automatic: row.type === "system" && row.subtype === "compact_boundary" && metadata.trigger === "auto",
      preTokens: typeof pre === "number" && Number.isFinite(pre) && pre > 0 ? pre : null,
      at: typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp)) ? row.timestamp : null,
    };
  } catch {
    return null;
  }
}

/** Automatic compactions recorded in a transcript; null when the file cannot be read. */
export function scanAutoCompactions(path: string, budgetBytes = SCAN_BUDGET_BYTES): AutoCompactionScan | null {
  const scan = scanCompactions(path, budgetBytes);
  return scan && { count: scan.count, lastPreTokens: scan.lastPreTokens, lastAt: scan.lastAt, complete: scan.complete };
}

/** Another value after every compaction of the conversation, asked for or
    automatic; null while the transcript cannot be read or is not read through yet. */
export function compactionMark(path: string): string | null {
  const scan = scanCompactions(path, SCAN_BUDGET_BYTES);
  return scan?.complete ? String(scan.every) : null;
}

function scanCompactions(path: string, budgetBytes: number): (AutoCompactionScan & { every: number }) | null {
  try {
    const stat = fs.statSync(path);
    let state = scans.get(path);
    if (!state || state.ino !== stat.ino || state.scannedBytes > stat.size) {
      state = { ino: stat.ino, scannedBytes: 0, skipping: false, count: 0, lastPreTokens: null, lastAt: null, every: 0 };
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
          for (let newline = combined.indexOf(0x0a); newline >= 0; newline = combined.indexOf(0x0a, start)) {
            const found = boundary(combined.subarray(start, newline));
            if (found) state.every += 1;
            if (found?.automatic) {
              state.count += 1;
              state.lastPreTokens = found.preTokens;
              state.lastAt = found.at;
            }
            start = newline + 1;
          }
          state.scannedBytes += start;
          carried = Buffer.from(combined.subarray(start));
          // A row of a chunk or more is a pasted attachment, never a boundary;
          // stepping over it keeps every call moving forward.
          if (carried.length >= CHUNK_BYTES) {
            state.scannedBytes += carried.length;
            carried = Buffer.alloc(0);
            state.skipping = true;
          }
        }
      } finally {
        fs.closeSync(descriptor);
      }
    }
    scans.delete(path);
    scans.set(path, state);
    if (scans.size > CACHE_LIMIT) scans.delete(scans.keys().next().value!);
    return { count: state.count, lastPreTokens: state.lastPreTokens, lastAt: state.lastAt, every: state.every, complete: state.scannedBytes >= stat.size };
  } catch {
    return null;
  }
}
