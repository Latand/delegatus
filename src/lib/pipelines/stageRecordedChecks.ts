import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { custodyClock, CUSTODY_CLEANUP_MS, digest, physical } from "@/lib/recordedChecks/wire";
import { resolveGateRun } from "@/lib/runtime/gateCheckRecord";
import { gateSnapshot, readGateExit } from "@/lib/runtime/gateWait";
import { cpuOwnerStatus, cpuOwnerExited } from "@/lib/runtime/signalSandboxContext";
import { BACKGROUND_TASK_WAIT_LIMIT_MS, type BackgroundWait } from "./backgroundTasks";
import type { PipelineStageAttempt } from "./types";

type ScratchOwner = { directory: string; identity: string };
const MAX_DISCOVERED_RUNS = 32;

/** Read the launch index without creating or migrating the retention ledger.
 * The second registered root is agent configuration, which has its own prefix. */
function attemptScratch(pipelineId: string, launchId: string): ScratchOwner | null {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  const filename = statePath("attempt-temp.sqlite");
  if (!sqlite || !fs.existsSync(filename)) return null;
  const db = new sqlite.Database(filename, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=0");
    const roots = db.query<ScratchOwner, [string, string]>(`SELECT directory, identity FROM roots
      WHERE launchId=? AND pipelineId=?`).all(launchId, pipelineId)
      .filter(root => /^llv-(?:read-only-stage|stage)-(?!config-)/.test(path.basename(root.directory)));
    return roots.length === 1 ? roots[0]! : null;
  } finally { db.close(); }
}

function recorderRoot(owner: ScratchOwner): string | null {
  if (fs.lstatSync(owner.directory).isSymbolicLink()) return null;
  const scratch = fs.realpathSync(owner.directory);
  return physical(scratch) === owner.identity ? path.join(scratch, "tmp") : null;
}

export type StageCheckOutcome = "resumed" | "reported" | "parked" | "interrupted" | "superseded";
export type StageCheckDeliveryAttempt = { at: string; scanCompletedAt: string | null; refusal?: string; admission?: "refused" };
export type StageCheckWait = {
  runId: string;
  openedAt: string;
  until: string;
  identity: string;
  bootId: string;
  restartAt?: string;
  interimReportSeq?: number;
  settledAt?: string;
  outcome?: StageCheckOutcome;
  delivery?: {
    key: string;
    text: string;
    exit: string;
    exitIdentity: string | null;
    turnAt: number;
    promptBoundary?: number;
    externalPromptAt?: number;
    requestedAt: string;
    refusals: number;
    nextAt: string;
    lastRefusal?: string;
    acceptedAt?: string;
    awaitingTurn?: true;
    attempts?: StageCheckDeliveryAttempt[];
  };
};

type GateState =
  | { kind: "pending" }
  | { kind: "expired" }
  | { kind: "finished"; code: number; exitIdentity: string }
  | { kind: "interrupted" };

export type StageCheckRun = GateState & {
  runId: string; log: string; relativeLog: string; identity: string; remainingMs: number; completedAt?: number;
};

function observeRun(root: string, runId: string): StageCheckRun {
  const record = resolveGateRun(root, runId);
  const run = { runId, log: record.log, relativeLog: path.relative(root, record.log), identity: digest(record),
    remainingMs: record.deadlineUptimeMs + CUSTODY_CLEANUP_MS - custodyClock() };
  const exit = readGateExit(record.log);
  if (exit) {
    let completedAt: number | undefined;
    try {
      const exitFile = path.join(`${record.log}.gate`, "exit");
      const stat = fs.lstatSync(exitFile);
      if (stat.isFile() && !stat.isSymbolicLink()) completedAt = stat.mtimeMs;
    } catch { /* The receipt remains authoritative. */ }
    return { ...run, kind: "finished", code: exit.code, exitIdentity: exit.identity, ...(completedAt ? { completedAt } : {}) };
  }
  if (run.remainingMs <= 0) return { ...run, kind: "expired" };
  if (cpuOwnerStatus(record.recorder) === "dead" || cpuOwnerExited(record.recorder)) {
    // A recorder can finish between the first exit read and the PID check.
    const lastExit = readGateExit(record.log);
    return lastExit === null ? { ...run, kind: "interrupted" }
      : { ...run, kind: "finished", code: lastExit.code, exitIdentity: lastExit.identity };
  }
  return { ...run, kind: "pending" };
}

export function readStageCheckRun(pipelineId: string, launchId: string, runId: string): StageCheckRun | null {
  try {
    const owner = attemptScratch(pipelineId, launchId);
    const root = owner && recorderRoot(owner);
    return root ? observeRun(root, runId) : null;
  } catch { return null; }
}

export function openStageCheckRows(attempt: PipelineStageAttempt): StageCheckWait[] {
  return attempt.stageCheckWaits?.filter(row => !row.settledAt) ?? [];
}

export function closeStageCheckRows(attempt: PipelineStageAttempt, now: string, outcome: StageCheckOutcome): void {
  for (const row of attempt.stageCheckWaits ?? []) {
    if (row.delivery) delete row.delivery.awaitingTurn;
    if (row.settledAt) continue;
    row.settledAt = now;
    row.outcome = outcome;
  }
  clearRecordedBackgroundWait(attempt);
}

export function clearRecordedBackgroundWait(attempt: PipelineStageAttempt): void {
  const wait = attempt.backgroundWait;
  if (!wait?.tasks.some(task => task.kind === "recorded")) return;
  if (wait.harnessWait) attempt.backgroundWait = wait.harnessWait;
  else delete attempt.backgroundWait;
}

/** Observe the newest records and retain visibility of already-held records
 * even if newer, short checks pushed them out of the discovery window. */
export async function readStageCheckRuns(pipelineId: string, attempt: PipelineStageAttempt): Promise<StageCheckRun[]> {
  if (!attempt.launchId) return [];
  try {
    const owner = attemptScratch(pipelineId, attempt.launchId);
    const root = owner && recorderRoot(owner);
    if (!root || !owner) return [];
    const index = path.join(root, ".gate-runs");
    physical(index);
    const files: { id: string; modified: number }[] = [];
    const newestFirst = (a: typeof files[number], b: typeof files[number]) => b.modified - a.modified || a.id.localeCompare(b.id);
    const directory = await fs.promises.opendir(index);
    for await (const entry of directory) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      const stat = await fs.promises.lstat(path.join(index, entry.name)).catch(() => null);
      if (!stat?.isFile()) continue;
      const file = { id: entry.name.slice(0, -5), modified: stat.mtimeMs };
      const last = files[MAX_DISCOVERED_RUNS - 1];
      if (last && newestFirst(file, last) >= 0) continue;
      files.push(file);
      files.sort(newestFirst);
      if (files.length > MAX_DISCOVERED_RUNS) files.pop();
    }
    // Keep the full newest-record window for admission even when many older
    // rows remain open; also retain every already-open run for reconciliation.
    const ids = new Set(files.map(file => file.id));
    for (const row of openStageCheckRows(attempt)) ids.add(row.runId);
    if (recorderRoot(owner) !== root) return [];
    const runs: StageCheckRun[] = [];
    for (const runId of ids) {
      try { runs.push(observeRun(root, runId)); }
      catch { /* An unverifiable record cannot open a wait. */ }
    }
    return runs;
  } catch { return []; }
}

export function openNewStageCheckRows(attempt: PipelineStageAttempt, runs: StageCheckRun[], now: string, bootId: string): void {
  for (const run of runs) {
    if (run.kind !== "pending" || attempt.stageCheckWaits?.some(row => row.runId === run.runId && row.outcome !== "superseded")) continue;
    const until = new Date(Date.parse(now) + Math.min(run.remainingMs, BACKGROUND_TASK_WAIT_LIMIT_MS)).toISOString();
    (attempt.stageCheckWaits ??= []).push({ runId: run.runId, identity: run.identity, openedAt: now, until, bootId,
      ...(attempt.report && attempt.report.verdict.status !== "needs_decision" ? { interimReportSeq: attempt.report.seq } : {}) });
  }
}

export function recordedBackgroundWait(rows: StageCheckWait[], previous?: BackgroundWait): BackgroundWait | undefined {
  if (!rows.length) return undefined;
  const openedAt = rows.reduce((first, row) => row.openedAt < first ? row.openedAt : first, rows[0]!.openedAt);
  const until = rows.reduce((first, row) => row.until < first ? row.until : first, rows[0]!.until);
  const harnessWait = previous?.tasks.some(task => task.kind === "recorded") ? previous.harnessWait : previous;
  return { openedAt, since: openedAt, silentSince: null, until, tasks: rows.map(row => ({ id: row.runId, kind: "recorded" })),
    ...(harnessWait ? { harnessWait } : {}) };
}

export function recordedCheckState(run: StageCheckRun | undefined): string {
  if (run?.kind === "pending") {
    try { return gateSnapshot(run.log).state.split(" reason=")[0]!; } catch { /* Evidence can change during the read. */ }
  }
  return "awaiting completion";
}
