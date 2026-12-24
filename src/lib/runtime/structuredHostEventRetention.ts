import fs from "node:fs";
import path from "node:path";
import type { ProcessScan } from "@/lib/tempSweep";

const DAY = 86_400_000;
/** A journal nobody has written for this long is removed whatever its owner. */
export const EVENT_JOURNAL_MAX_AGE_MS = 30 * DAY;
/** Above this total the oldest journals go first. */
export const EVENT_JOURNAL_BUDGET_BYTES = 12 * 1024 ** 3;
/** A journal written this recently is never evicted for size: its host may still append. */
export const EVENT_JOURNAL_PROTECTED_MS = 7 * DAY;

export type EventJournalRetentionReport = {
  files: number; bytes: number; removed: number; removedBytes: number; wouldRemove: number; held: number; errors: number;
};

/** Bounds the structured-host event journals by age and total size.
 *
 * The ownership-proven retention in temporaryDataProduction.ts removes a
 * journal only when its session and lanes are proven finished. A journal
 * whose session left the registry or whose transcript is gone is held there
 * forever, so that pass alone sets no bound on the directory. This pass does:
 * a journal unwritten for {@link EVENT_JOURNAL_MAX_AGE_MS} is removed, and
 * while the directory exceeds its budget the oldest journals unwritten for
 * {@link EVENT_JOURNAL_PROTECTED_MS} are removed. A journal a live process
 * has open is never removed. */
export function retainStructuredHostEvents(directory: string, options: {
  mode: "on" | "dry-run"; now: number; held: (file: string) => boolean; deadline?: number;
  maxAgeMs?: number; budgetBytes?: number; protectedMs?: number;
}): EventJournalRetentionReport {
  const { mode, now, held } = options;
  const maxAge = options.maxAgeMs ?? EVENT_JOURNAL_MAX_AGE_MS;
  const budget = options.budgetBytes ?? EVENT_JOURNAL_BUDGET_BYTES;
  const protectedMs = options.protectedMs ?? EVENT_JOURNAL_PROTECTED_MS;
  const report: EventJournalRetentionReport = { files: 0, bytes: 0, removed: 0, removedBytes: 0, wouldRemove: 0, held: 0, errors: 0 };
  let names: string[];
  try { names = fs.readdirSync(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return report; throw error; }
  const journals: { file: string; bytes: number; mtime: number; identity: string }[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    journals.push({ file, bytes: stat.size, mtime: stat.mtimeMs, identity: `${stat.dev}:${stat.ino}` });
    report.bytes += stat.size;
  }
  report.files = journals.length;
  journals.sort((a, b) => a.mtime - b.mtime || a.file.localeCompare(b.file));
  let total = report.bytes;
  for (const journal of journals) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) break;
    const age = now - journal.mtime;
    const expired = age > maxAge, over = total > budget && age > protectedMs;
    if (!expired && !over) continue;
    if (held(journal.file)) { report.held++; continue; }
    if (mode === "dry-run") { report.wouldRemove++; total -= journal.bytes; continue; }
    try {
      // The file must be the one measured, unwritten since: an append after
      // the listing makes it young again.
      const current = fs.lstatSync(journal.file, { throwIfNoEntry: false });
      if (!current?.isFile() || `${current.dev}:${current.ino}` !== journal.identity || current.mtimeMs !== journal.mtime) continue;
      fs.unlinkSync(journal.file);
      report.removed++;
      report.removedBytes += journal.bytes;
      total -= journal.bytes;
    } catch { report.errors++; }
  }
  return report;
}

/** The maintenance pass's entry: a journal any process has open, or every
 * journal when the process inventory is incomplete, is held. */
export function runStructuredHostEventRetention(directory: string, mode: "on" | "dry-run", deadline: number,
  scan: (directories: string[]) => ProcessScan, now = Date.now()): EventJournalRetentionReport {
  const observed = scan([directory]);
  const open = new Set(observed.processes.flatMap(process => process.paths));
  const report = retainStructuredHostEvents(directory, { mode, now, deadline,
    held: file => observed.unverified === true || open.has(file) });
  if (report.removed || report.wouldRemove || report.errors)
    console.error(`[event journal retention] ${mode}: removed ${report.removed} (${report.removedBytes} bytes), would remove ${report.wouldRemove}, held ${report.held}, errors ${report.errors}; ${report.files} journals, ${report.bytes} bytes`);
  return report;
}
