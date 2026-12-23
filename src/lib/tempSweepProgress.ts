import fs from "node:fs";
import path from "node:path";

import type { TempSweepReport } from "./tempSweep";

/** What one candidate added to the report. */
export type TempSweepShare = Pick<TempSweepReport, "removed" | "removedBytes" | "kept" | "errors">
  & { keptBytes: TempSweepReport["kept"]; held: NonNullable<TempSweepReport["held"]>;
    stray?: { removed: number; removedBytes: number; agentLedger: number; deferred: number } };
type Header = { version: 1; startedAt: string; policy: string };
type Line = { start: string } | { done: string; share: TempSweepShare } | { recorded: true };

/** The position of one temp sweep between helpers. */
export type TempSweepProgress = {
  startedAt: string;
  /** Candidates this pass has decided, by directory identity. */
  done: ReadonlyMap<string, TempSweepShare>;
  /** Removals of a helper that ended before it could write them down. */
  unrecorded: readonly TempSweepReport["removed"][number][];
  /** How often an inspection of this candidate began without ending. */
  interrupted: (identity: string) => number;
  start: (identity: string) => void;
  finish: (identity: string, share: TempSweepShare) => void;
  /** The report and the removal journal hold everything so far. */
  recorded: () => void;
  /** The pass is over; the next one starts afresh. */
  clear: () => void;
};

/** A pass that has not ended after this long starts over: what it decided at
 * its beginning no longer describes the directories. */
export const TEMP_SWEEP_PASS_MAX_MS = 6 * 3_600_000;

/**
 * One temp sweep walks hundreds of trees, and its helper may be ended at the
 * memory cap, paused for the machine's memory or replaced between any two of
 * them. Every decided candidate is one appended line, so the next helper goes
 * on with the rest. A torn last line is the candidate in hand, which is
 * inspected again.
 */
export function openTempSweepProgress(file: string, policy: string, now: number): TempSweepProgress {
  const done = new Map<string, TempSweepShare>();
  const starts = new Map<string, number>();
  let unrecorded: TempSweepReport["removed"] = [];
  let header: Header | null = null;
  try {
    const [first, ...lines] = fs.readFileSync(file, "utf8").split("\n");
    const saved = JSON.parse(first!) as Header;
    const age = now - Date.parse(saved.startedAt);
    if (saved.version === 1 && saved.policy === policy && age >= 0 && age < TEMP_SWEEP_PASS_MAX_MS) {
      header = saved;
      for (const text of lines) {
        let line: Line;
        try { line = JSON.parse(text) as Line; } catch { continue; }
        if ("start" in line) starts.set(line.start, (starts.get(line.start) ?? 0) + 1);
        else if ("done" in line) { done.set(line.done, line.share); starts.delete(line.done); unrecorded.push(...line.share.removed); }
        else unrecorded = [];
      }
    }
  } catch { /* No pass under way, or one that cannot be read: start afresh. */ }
  const append = (line: Line) => fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  if (!header) {
    header = { version: 1, startedAt: new Date(now).toISOString(), policy };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(header)}\n`, { mode: 0o600 });
  } else fs.appendFileSync(file, "\n"); // Ends a line the last helper left torn.
  return {
    startedAt: header.startedAt, done, unrecorded,
    interrupted: identity => starts.get(identity) ?? 0,
    start: identity => append({ start: identity }),
    finish: (identity, share) => append({ done: identity, share }),
    recorded: () => append({ recorded: true }),
    clear: () => fs.rmSync(file, { force: true }),
  };
}
