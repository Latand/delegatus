import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { statePath } from "@/lib/configDir";
import { assertRetentionTestPath } from "@/lib/retentionTestSafety";
import { fsyncPath } from "@/lib/state/durableJson";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { STATE_LOCK_WAIT_MS } from "@/lib/state/lockWait";

export const DISK_CLEANER_CLASSES = ["attempt-temp", "release", "evidence"] as const;
export type DiskCleanerClass = typeof DISK_CLEANER_CLASSES[number];
export type CleanerHold = { path: string; bytes: number; reason: string; code?: string };
export type CleanerErrorDetail = { path?: string; reason: string };
export type CleanerSlice = { kept: CleanerHold[]; errors: number; errorDetails?: CleanerErrorDetail[] };
type CleanerErrorRecord = CleanerErrorDetail & { number: number; operation: string };
export type CleanerErrorFallback = CleanerErrorRecord & { writeError: string };
export type CleanerJournal = (phase: "intent" | "removed" | "refused", directory: string, bytes: number, proof: string,
  /** What the volume gained, apart from the attributed `bytes`; null when unread. */
  freedBytes?: number | null) => void;
export type CleanerAuditBinding = { passId: string; proof: string; bytes?: number };

export function isCleanerAuditBinding(value: unknown): value is CleanerAuditBinding {
  const row = value as Partial<CleanerAuditBinding> | null;
  return !!row && typeof row.passId === "string" && /^[a-f0-9-]{36}$/.test(row.passId)
    && typeof row.proof === "string" && (row.bytes === undefined || Number.isSafeInteger(row.bytes) && row.bytes >= 0);
}

export const diskCleanerStateFile = () => statePath("disk-cleaner", "latest.json");
export const diskCleanerReportsFile = () => statePath("disk-cleaner", "reports.json");

export function cleanerJournalFile(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("invalid disk cleaner pass id");
  const file = statePath("disk-cleaner", `${id}.ndjson`);
  assertRetentionTestPath(file);
  return file;
}

// A leading newline keeps each append independent of a torn preceding row.
// The tab identifies diagnostic rows even if the write stops before the JSON.
const ERROR_LINE_PREFIX = "\t";

/** A failed intent write blocks its mutation. A surviving intent without a
 * completion stays visible as uncertain, including after a process exit. */
export function cleanerJournal(id: string, kind: DiskCleanerClass): CleanerJournal {
  const file = cleanerJournalFile(id);
  return (phase, directory, bytes, proof, freedBytes) => {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
    try {
      const row = Buffer.from(`\n${JSON.stringify({ phase, path: directory, bytes, class: kind, proof, ...(freedBytes !== undefined ? { freedBytes } : {}), at: new Date().toISOString() })}\n`);
      if (fs.writeSync(fd, row) !== row.length) throw new Error("short Cleaner audit write");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  };
}

export function createCleanerJournal(id: string) {
  const file = cleanerJournalFile(id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, "wx", 0o600));
  fsyncPath(path.dirname(file));
}

export function cleanerErrorReason(error: unknown): string {
  return ((error instanceof Error ? error.message : String(error)).trim() || "unknown error").slice(0, 1024);
}

export async function appendCleanerErrors(id: string, errors: CleanerErrorRecord[], at: number) {
  const file = await fs.promises.open(cleanerJournalFile(id), fs.constants.O_WRONLY | fs.constants.O_APPEND
    | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("invalid Cleaner journal");
    const timestamp = new Date(at).toISOString();
    const rows = errors.map(error => ERROR_LINE_PREFIX + JSON.stringify({ phase: "error", ...error, at: timestamp }));
    const batch = Buffer.from(`\n${rows.join("\n")}\n`);
    // A retry of the unwritten suffix could interleave with audit recovery.
    if ((await file.write(batch)).bytesWritten !== batch.length) throw new Error("short Cleaner diagnostic write");
    await file.sync();
  } finally { await file.close(); }
}

async function* journalChunks(file: FileHandle) {
  // Pass bytes to readline while keeping descriptor ownership with the caller.
  for (;;) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await file.read(buffer);
    if (!bytesRead) return;
    yield buffer.subarray(0, bytesRead);
  }
}

export async function readCleanerJournal(id: string, created = true) {
  const removed: Record<DiskCleanerClass, number> = { "attempt-temp": 0, release: 0, evidence: 0 };
  // Null once a removal of the class has no reading: a sum would read as zero.
  const freed: Record<DiskCleanerClass, number | null> = { "attempt-temp": 0, release: 0, evidence: 0 };
  const pending = new Set<string>(), errorNumbers = new Set<number>();
  const journalIssues: string[] = [];
  let removedCount = 0, lastErrorNumber = 0, lineNumber = 0;
  let journalReadFailed = !created;
  if (created) try {
    const file = await fs.promises.open(cleanerJournalFile(id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("invalid Cleaner journal");
      const input = Readable.from(journalChunks(file));
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          lineNumber++;
          if (!line) continue;
          try {
            const row = JSON.parse(line);
            if (row.phase === "error") {
              if (!Number.isSafeInteger(row.number) || row.number < 1 || errorNumbers.has(row.number)
                || typeof row.operation !== "string" || !row.operation || typeof row.reason !== "string" || !row.reason
                || row.path !== undefined && typeof row.path !== "string") throw new Error("invalid or repeated error record");
              errorNumbers.add(row.number);
              lastErrorNumber = Math.max(lastErrorNumber, row.number);
              continue;
            }
            const kind = row.class as DiskCleanerClass;
            if (!DISK_CLEANER_CLASSES.includes(kind) || typeof row.path !== "string"
              || !Number.isFinite(row.bytes) || row.bytes < 0 || typeof row.proof !== "string") throw new Error("invalid removal record");
            const key = JSON.stringify([kind, row.path]);
            if (row.phase === "intent") pending.add(key);
            else if (row.phase === "removed" && pending.delete(key)) {
              removed[kind] += row.bytes; removedCount++;
              const gained = row.freedBytes;
              freed[kind] = freed[kind] === null || !Number.isFinite(gained) || gained < 0 ? null : freed[kind]! + gained;
            }
            else if (row.phase === "refused" && pending.delete(key)) continue;
            else throw new Error("unbound removal record");
          } catch (error) { journalIssues.push(`Read journal line ${lineNumber}: ${cleanerErrorReason(error)}`); }
        }
      } finally { lines.close(); }
    } finally { await file.close(); }
  } catch (error) {
    journalReadFailed = true;
    journalIssues.push(`Read pass journal: ${cleanerErrorReason(error)}`);
  }
  return { removed, freed, removedCount, uncertain: pending.size, errorNumbers, lastErrorNumber, journalIssues, journalReadFailed };
}

export function cleanerJournalDiagnostics(journal: Awaited<ReturnType<typeof readCleanerJournal>>,
  counted: number, fallback: readonly CleanerErrorFallback[] = []) {
  // An append can reach disk before the pass checkpoint, or succeed before
  // sync reports a failure. Recover its ordinal and count the fallback once.
  const passErrors = Math.max(counted, journal.lastErrorNumber);
  const archivedErrors = fallback.filter(row => !journal.errorNumbers.has(row.number)).length;
  return {
    errors: passErrors + journal.journalIssues.length,
    missingErrorDetails: passErrors - journal.errorNumbers.size - archivedErrors,
    journalIssues: journal.journalIssues.length ? journal.journalIssues : undefined,
    journalReadFailed: journal.journalReadFailed || undefined,
    journalHasErrorDetails: journal.errorNumbers.size > 0 || undefined,
  };
}

async function readCleanerAudit(binding: CleanerAuditBinding, kind: DiskCleanerClass, directory: string) {
  const file = cleanerJournalFile(binding.passId);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes: number | undefined, terminal: string | undefined;
  let input: fs.ReadStream | undefined;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("invalid Cleaner audit");
    input = fs.createReadStream(file, { fd });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line || line.startsWith(ERROR_LINE_PREFIX)) continue;
        const entry = JSON.parse(line);
        if (entry.phase === "error") continue;
        if (entry.path !== directory || entry.class !== kind) continue;
        if (entry.phase === "intent") {
          bytes = entry.proof === binding.proof && (binding.bytes === undefined || entry.bytes === binding.bytes)
            ? entry.bytes : undefined;
          terminal = undefined;
        } else if (bytes !== undefined) terminal = entry.phase;
      }
    } finally { lines.close(); }
  } finally {
    if (input) input.destroy();
    else fs.closeSync(fd);
  }
  if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Cleaner quarantine has no matching audit intent");
  return { bytes, terminal };
}

export async function cleanerAuditPending(binding: CleanerAuditBinding, kind: DiskCleanerClass, directory: string) {
  return (await readCleanerAudit(binding, kind, directory)).terminal === undefined;
}

/** The native quarantine stays in custody until its audit and report settle.
 * A restart after appending the outcome can reuse that same terminal entry. */
export async function settleCleanerAudit(binding: CleanerAuditBinding, kind: DiskCleanerClass, directory: string, phase: "removed" | "refused") {
  await withFileTransactionAsync(cleanerJournalFile(binding.passId), "cleaner audit recovery", async () => {
    const { bytes, terminal } = await readCleanerAudit(binding, kind, directory);
    if (terminal === phase) return;
    if (terminal !== undefined) throw new Error("Cleaner quarantine audit outcome conflicts");
    cleanerJournal(binding.passId, kind)(phase, directory, bytes, binding.proof);
  }, { waitMs: STATE_LOCK_WAIT_MS });
}
