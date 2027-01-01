import fs from "node:fs";
import path from "node:path";
import { redactBounded } from "@/lib/monitor/redact";
import type { SeatTickCard, SeatTickSignalInput } from "@/lib/monitor/types";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { formatDiskBytes } from "@/lib/state/diskPressure";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { STATE_LOCK_WAIT_MS } from "@/lib/state/lockWait";
import { cleanerJournalDiagnostics, diskCleanerReportsFile, readCleanerJournal } from "./diskJournal";
import type { DiskCleanerPass } from "./diskState";
import { seatTickSignalVersion } from "@/lib/monitor/seatTick";
import type { SeatTickSeatInput } from "@/lib/monitor/types";

function readReports(): DiskCleanerPass[] {
  try { return JSON.parse(fs.readFileSync(diskCleanerReportsFile(), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

function pendingFile() { return `${diskCleanerReportsFile()}.pending`; }
function journalRetriesFile() { return `${diskCleanerReportsFile()}.journal-retries`; }
type PendingReportWrite = { pending: DiskCleanerPass[]; archive: DiskCleanerPass };
type JournalRetries = Record<string, number>;
const JOURNAL_RETRY_MS = 60_000;

async function readJournalRetries(): Promise<JournalRetries | null> {
  try { return JSON.parse(await fs.promises.readFile(journalRetriesFile(), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

function needsJournalRetry(pass: DiskCleanerPass) {
  return pass.finished?.journalReadFailed && !pass.journalUnavailable;
}

function archivedJournalRetries(reports: DiskCleanerPass[]): JournalRetries {
  return Object.fromEntries(reports.filter(needsJournalRetry).map(pass => [pass.id, 0]));
}

function dueJournalRetry(retries: JournalRetries, now: number) {
  let due: string | undefined;
  for (const [id, at] of Object.entries(retries)) {
    if (at <= now && (due === undefined || at < retries[due]!)) due = id;
  }
  return due;
}

function writeArchive(pass: DiskCleanerPass, reports: DiskCleanerPass[]) {
  const index = reports.findIndex(row => row.id === pass.id);
  if (index < 0) reports.push(pass);
  else if (JSON.stringify(reports[index]) === JSON.stringify(pass)) return;
  else reports[index] = pass;
  writeJsonDurably(diskCleanerReportsFile(), reports);
}

function readPending(): DiskCleanerPass[] {
  let stored: DiskCleanerPass[] | PendingReportWrite;
  try { stored = JSON.parse(fs.readFileSync(pendingFile(), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // One-time upgrade from the former archive-plus-receipts representation.
    const acknowledged = new Set(readReceipts().acknowledged);
    const pending = readReports().filter(pass => pass.finished && !acknowledged.has(pass.id));
    writeJsonDurably(pendingFile(), pending);
    return pending;
  }
  if (Array.isArray(stored)) return stored;
  // Finish an interrupted archive write before the seat can acknowledge the
  // changed total. Once acknowledged, the archive already has that version.
  writeArchive(stored.archive, readReports());
  writeJsonDurably(pendingFile(), stored.pending);
  return stored.pending;
}

// A retained retry may have a new journal, free-space readings and retry
// time. Only the held set and pressure context distinguish its outcome.
function cleanerWake(pass: DiskCleanerPass): "idle" | "routine" | "individual" | { retained: string } {
  const result = pass.finished;
  if (!result || result.errors || result.uncertain || result.ownersUnreadable || result.journalReadFailed) return "individual";
  const removed = result.removedCount || Object.values(result.removed).some(bytes => bytes > 0);
  const levels = Object.entries(result.pressureLevels ?? pass.pressureLevels ?? {});
  // Older reports without readings cannot prove that the disk was healthy.
  const healthy = levels.length && levels.every(([, level]) => level === "ok");
  if (removed) return healthy && Object.values(pass.pressureLevels ?? {}).every(level => level === "ok") ? "routine" : "individual";
  if (healthy) return "idle";
  if (!result.retained?.fingerprint) return "individual";
  return { retained: JSON.stringify([pass.mode, pass.episode, levels.sort(), result.retained.fingerprint]) };
}

function publishReport(pass: DiskCleanerPass, pending: DiskCleanerPass[], reports: DiskCleanerPass[]) {
  const index = pending.findIndex(row => row.id === pass.id);
  const wake = cleanerWake(pass);
  // Keep the first pass pending until its own receipt arrives. Its archive
  // entry survives delivery and the seat's bounded receipt history.
  let repeat = false;
  if (typeof wake === "object") {
    const previous = reports.findLast(row => row.project === pass.project && row.id !== pass.id);
    const priorWake = previous && cleanerWake(previous);
    repeat = typeof priorWake === "object" && wake.retained === priorWake.retained;
  }
  if (wake === "idle" || repeat) {
    if (index >= 0) pending.splice(index, 1);
  } else if (index < 0) pending.push(pass);
  else pending[index] = pass;
  writeJsonDurably(pendingFile(), { pending, archive: pass } satisfies PendingReportWrite);
  writeArchive(pass, reports);
  writeJsonDurably(pendingFile(), pending);
}

/** Called under the pass lease. Keep completed wake items available while
 * the next pass runs, including for seats that are still mid-turn. */
export async function recordDiskCleanerReport(pass: DiskCleanerPass): Promise<DiskCleanerPass> {
  return withFileTransactionAsync(pendingFile(), "disk cleaner pending reports", async () => {
    const pending = readPending();
    const prior = readReports(), recorded = prior.find(row => row.id === pass.id);
    if (recorded) return recorded;
    publishReport(pass, pending, prior);
    if (needsJournalRetry(pass)) {
      try {
        const retries = await readJournalRetries() ?? archivedJournalRetries(prior);
        retries[pass.id] = 0;
        writeJsonDurably(journalRetriesFile(), retries);
      } catch {
        // The archived report is the source for rebuilding retry metadata.
        // Keep completion delivery independent from this auxiliary file.
      }
    }
    return pass;
  }, { waitMs: STATE_LOCK_WAIT_MS });
}

type CleanerReceipts = { acknowledged: string[] };
function readReceipts(): CleanerReceipts {
  try { return JSON.parse(fs.readFileSync(`${diskCleanerReportsFile()}.receipts`, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { acknowledged: [] }; throw error; }
}

export async function diskCleanerSignals(project: string, shown: readonly string[] = [], seat: Pick<SeatTickSeatInput, "conversationId" | "seatEpoch"> | null = null): Promise<SeatTickSignalInput[]> {
  try {
    const pendingPath = pendingFile();
    // An installation without Cleaner reports only needs an observation.
    // Existing archives still go through the pending queue's recovery path.
    if (!fs.existsSync(pendingPath) && !fs.existsSync(diskCleanerReportsFile())) return [];
    return await withFileTransactionAsync(pendingPath, "disk cleaner pending reports", () => {
      const pending = readPending();
      const signals: SeatTickSignalInput[] = [];
      const seen = new Set(shown);
      // Also drain idle passes and duplicate retries queued before upgrade.
      let lastRetained: string | undefined;
      const remaining = pending.filter(pass => {
        if (canonicalOrchestratorProject(pass.project) !== project) return true;
        const wake = cleanerWake(pass);
        if (typeof wake === "object" && lastRetained === wake.retained) return false;
        lastRetained = typeof wake === "object" ? wake.retained : undefined;
        if (wake === "idle") return false;
        const signal = { id: `disk-cleaner:${pass.id}`, actionable: wake !== "routine", label: diskCleanerReport(pass) };
        if (seat && seen.has(seatTickSignalVersion(signal, seat))) return false;
        signals.push(signal);
        return true;
      });
      if (remaining.length !== pending.length) writeJsonDurably(pendingFile(), remaining);
      return signals;
    }, { waitMs: STATE_LOCK_WAIT_MS });
  } catch { return []; }
}

/** Rebuild a completed pass after interrupted work later settles. Requeue the
 * updated report so the seat receives the corrected totals and uncertainty. */
export async function reconcileDiskCleanerReport(passId: string): Promise<boolean> {
  if (!readReports().some(pass => pass.id === passId && pass.finished)) return false;
  return withFileTransactionAsync(pendingFile(), "disk cleaner pending reports", async () => {
    const pending = readPending();
    const reports = readReports(), index = reports.findIndex(pass => pass.id === passId && pass.finished);
    if (index < 0) return false;
    return refreshReport(reports[index]!, pending, reports);
  }, { waitMs: STATE_LOCK_WAIT_MS });
}

async function refreshReport(original: DiskCleanerPass, pending: DiskCleanerPass[], reports: DiskCleanerPass[], active = () => true) {
  const finished = original.finished!;
  const journal = await readCleanerJournal(original.id, !original.journalUnavailable);
  if (!active()) return false;
  // Keep the published diagnostics and the caller's retry record on failure.
  if (journal.journalReadFailed)
    throw new Error(`Reconcile Cleaner report: ${journal.journalIssues.at(-1) ?? "pass journal unavailable"}`);
  const counted = finished.missingErrorDetails === undefined
    ? Math.max(original.errors ?? 0, finished.errors - journal.journalIssues.length, 0)
    : finished.errors - (finished.journalIssues?.length ?? 0);
  const diagnostics = cleanerJournalDiagnostics(journal, counted, original.errorFallback);
  const { removed, removedCount, uncertain } = journal;
  const updated: DiskCleanerPass = { ...original, finished: { ...finished, removed, removedCount, uncertain, ...diagnostics,
    incomplete: !!original.incomplete || !!finished.ownersUnreadable || diagnostics.errors > 0 || uncertain > 0 } };
  if (JSON.stringify(finished) !== JSON.stringify(updated.finished)) publishReport(updated, pending, reports);
  return true;
}

/** Retry one archived journal per pressure beat, including during pass backoff. */
export async function retryDiskCleanerReport(now: number, active: () => boolean) {
  const observed = await readJournalRetries();
  if (observed ? !dueJournalRetry(observed, now) : !fs.existsSync(diskCleanerReportsFile())) return;
  await withFileTransactionAsync(pendingFile(), "disk cleaner pending reports", async () => {
    const stored = await readJournalRetries();
    if (!active() || stored && !dueJournalRetry(stored, now)) return;
    const pending = readPending(), reports = readReports();
    // Seed retries once for archives created before the retry file existed.
    const retries = stored ?? archivedJournalRetries(reports);
    const id = dueJournalRetry(retries, now);
    if (id) {
      const original = reports.find(pass => pass.id === id && needsJournalRetry(pass));
      try {
        if (original && !await refreshReport(original, pending, reports, active)) return;
      } catch (error) {
        retries[id] = now + JOURNAL_RETRY_MS;
        writeJsonDurably(journalRetriesFile(), retries);
        throw error;
      }
      delete retries[id];
    }
    writeJsonDurably(journalRetriesFile(), retries);
  }, { waitMs: STATE_LOCK_WAIT_MS });
}

export function diskCleanerCard(pass: DiskCleanerPass, activeEpisode: string | null | undefined): SeatTickCard {
  const result = pass.finished;
  const clean = result && !result.incomplete && !result.errors && !result.uncertain && !result.ownersUnreadable && !result.journalReadFailed;
  // An incomplete pass owns its diagnostic even if another pass clears
  // the warning. Only a clean result can share the episode's standing card.
  const episode = clean ? pass.episode : null;
  return { ref: "seat-disk-pressure", kind: "disk-pressure", instance: episode ?? (pass.episode ? pass.episode + ":" + pass.id : pass.id),
    cleanupReport: clean ? "success" : "incomplete", detail: diskCleanerReport(pass),
    state: episode && episode === activeEpisode ? "open" : "resolved" };
}

export function diskCleanerReport(pass: DiskCleanerPass): string {
  const result = pass.finished;
  if (!result) return "Автоматичне прибирання диска триває.";
  const space = (bytes: number | null) => bytes === null ? "невідомо" : formatDiskBytes(bytes);
  const readings = new Set(pass.before.map(row => `${row.roles.join("/")} ${space(row.freeBytes)} → ${space(result.after.find(after => after.volume === row.volume)?.freeBytes ?? null)}`));
  const kept = result.kept.map(row => `${redactBounded(path.basename(row.path), 120)} (${space(row.bytes)}, ${redactBounded(row.reason, 140)})`);
  const rate = pass.activeMs && pass.activeMs > 0
    ? Math.round(Object.values(result.removed).reduce((total, bytes) => total + bytes, 0) * 60_000 / pass.activeMs) : null;
  const missing = result.missingErrorDetails ?? result.errors;
  return [
    `Прибирання диска завершено${pass.mode === "dry-run" ? " (пробний прохід)" : ""}. Вільно до → після: ${[...readings].join(", ")}.`,
    `Видалено: спроби ${space(result.removed["attempt-temp"])}, релізи ${space(result.removed.release)}, докази ${space(result.removed.evidence)}.`,
    rate !== null && pass.mode === "on" ? `За журналом звільнено ${rate} байт/хв активної роботи.` : "",
    pass.budgetStops ? `Вичерпано ліміт часу. Проходів поспіль із цією зупинкою — ${pass.budgetStops}.` : "",
    kept.length ? `Найбільші збережені: ${kept.join("; ")}.` : "",
    result.incomplete || result.errors || result.uncertain
      ? `Неповний прохід: помилок ${result.errors}, незавершених записів ${result.uncertain}.` : "",
    !result.journalReadFailed || result.journalHasErrorDetails || !pass.journalUnavailable
      ? `Журнал disk-cleaner/${pass.id}.ndjson` : "",
    result.journalReadFailed && !pass.journalUnavailable
      ? `Діагностика помилки читання журналу для проходу ${pass.id} збережена в disk-cleaner/reports.json.`
      : pass.errorFallback?.length || result.journalIssues?.length
        ? `Діагностика збоїв журналу для проходу ${pass.id} збережена в disk-cleaner/reports.json.` : "",
    missing ? `Для ${missing} з підрахованих помилок причини недоступні.` : "",
  ].filter(Boolean).join("\n");
}
