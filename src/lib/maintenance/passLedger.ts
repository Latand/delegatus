/*
 * The last pass of every background maintenance job, and the back-off a pass
 * that removed nothing and failed earns (docs/design/background-maintenance.md).
 * One small file per job, written by the one process that runs the job, so a
 * restarted Viewer keeps the back-off and the System panel can read the result.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { diskWorsened, validDiskBaseline, type DiskBaseline } from "./diskWorsening";

export const MAINTENANCE_PASS_KINDS = ["disk-cleaner", "attempt-temp", "worktrees", "temp", "temporary-data",
  "release-retention", "file-scan", "account-migrations"] as const;
export type MaintenancePassKind = typeof MAINTENANCE_PASS_KINDS[number];
export const PASS_OUTCOMES = ["done", "failed", "memory-cap", "time-cap", "owners-unreadable"] as const;
export type PassOutcome = typeof PASS_OUTCOMES[number];
export type PassResult = {
  at: string;
  outcome: PassOutcome;
  removed: number;
  errors: number;
  durationMs?: number;
  peakRssBytes?: number;
  generation?: number;
  trigger?: string;
  reason?: string;
  deferred?: number;
  termination?: "rss" | "SIGKILL" | "exit-137";
};
export type PassState = {
  last: PassResult | null;
  /** Consecutive passes that removed nothing and failed. */
  failures: number;
  notBefore: number | null;
  /** What the back-off belongs to, such as a project and mode. */
  scope?: string;
  /** The volumes as the pass that started this wait left them. */
  disk?: DiskBaseline;
  /** Why the job's latest attempt did not run, kept by the running process. */
  waiting?: { reason: PassWaiting; at: string };
  /** The machine that wrote the record (`passLedgerHost`). */
  host?: string;
  /** When the pass now under way began. It stands through every slice, pause
   * and failed attempt until that pass finishes. */
  openedAt?: string;
  /** The last pass that ran to its end, and the last one that removed something. */
  doneAt?: string;
  removedAt?: string;
};
export type PassWaiting = "memory" | "busy";

/** The scheduled passes that free disk space. Their wait is counted in minutes:
 * on 2026-12-22 the worktree sweep's eight failures had switched it off for a
 * day on a disk that was filling. The disk cleaner runs only while space is
 * short and bounds its own wait at an hour (`maxWaitMs`). */
const CLEANUP_KINDS: ReadonlySet<MaintenancePassKind> = new Set(["attempt-temp", "worktrees", "temp", "temporary-data", "release-retention"]);
/** 5, 10, 20, then every 30 minutes. */
export const CLEANUP_BACKOFF_STEPS_MS = [5 * 60_000, 10 * 60_000, 20 * 60_000, 30 * 60_000] as const;
/** The other jobs: 1 h, then 4 h, then 16 h, then once a day. */
export const BACKOFF_STEPS_MS = [3_600_000, 4 * 3_600_000, 16 * 3_600_000, 24 * 3_600_000] as const;
/** A cleanup pass ended at its memory or time cap bounds its own working set
 * and resumes from its cursor; its wait never grows. */
export const CAPPED_RETRY_MS = 10 * 60_000;

const SCAN_STEPS_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 600_000] as const;

function backoffSteps(kind: MaintenancePassKind): readonly number[] {
  return kind === "file-scan" ? SCAN_STEPS_MS : CLEANUP_KINDS.has(kind) ? CLEANUP_BACKOFF_STEPS_MS : BACKOFF_STEPS_MS;
}

export function passBacksOff(result: Pick<PassResult, "outcome" | "removed" | "errors">): boolean {
  return result.removed === 0 && (result.errors > 0 || result.outcome !== "done");
}

const empty = (): PassState => ({ last: null, failures: 0, notBefore: null });
const shared = globalThis as typeof globalThis & { __delegatusPassLedger?: Map<string, PassState>;
  __delegatusDiskObservation?: DiskBaseline; __delegatusPassLedgerHost?: string };

/** The machine a ledger record belongs to: a digest of `/etc/machine-id` and
 * the host name, so the record names no machine. A state directory copied to
 * another machine carries its ledgers with it; on 2026-12-18 the worktree
 * sweep's 20 failures and 24-hour wait from the old machine kept it from ever
 * running on the new one. A record from another machine, or one written
 * before records named their machine, keeps its last result for display but
 * imposes no failures and no wait. */
export function passLedgerHost(): string {
  if (shared.__delegatusPassLedgerHost) return shared.__delegatusPassLedgerHost;
  let machine = "";
  try { machine = fs.readFileSync("/etc/machine-id", "utf8").trim(); }
  catch { /* No machine id (macOS, a minimal container): the host name names it. */ }
  return shared.__delegatusPassLedgerHost = createHash("sha256").update(`${machine}\0${os.hostname()}`).digest("hex").slice(0, 32);
}
const cache = () => shared.__delegatusPassLedger ??= new Map();
const ledgerFile = (kind: MaintenancePassKind) => statePath("maintenance", `${kind}.json`);

/** One short pause after a capped file scan, the same for every caller. It
 * never grows: the last completed catalog keeps serving while it runs, and the
 * first generation after it is the one retry. A success clears it. */
export const SCAN_CAP_RETRY_MS = 30_000;

function scanCap(kind: MaintenancePassKind, outcome: PassOutcome | undefined): boolean {
  return kind === "file-scan" && (outcome === "memory-cap" || outcome === "time-cap");
}

// A wait saved by an older Viewer grew up to ten minutes; shorten it to this pause.
const capRetryAt = (last: Pick<PassResult, "at">): number => Date.parse(last.at) + SCAN_CAP_RETRY_MS;

function decode(kind: MaintenancePassKind, raw: string): PassState {
  try {
    const value = JSON.parse(raw) as Partial<PassState>;
    const last = value.last as Partial<PassResult> | null | undefined;
    const valid = !!last && typeof last.at === "string" && Number.isFinite(Date.parse(last.at))
      && (PASS_OUTCOMES as readonly string[]).includes(last.outcome as string)
      && Number.isFinite(last.removed) && Number.isFinite(last.errors);
    if (valid && scanCap(kind, last.outcome)) {
      return { ...empty(), last: last as PassResult, notBefore: capRetryAt(last as PassResult) };
    }
    // Failures and their wait belong to the machine whose passes failed.
    if (value.host !== passLedgerHost()) return { ...empty(), last: valid ? last as PassResult : null };
    // A wait saved by an older Viewer grew up to a day; it ends within the longest wait of today.
    const longest = valid ? Date.parse(last.at!) + backoffSteps(kind).at(-1)! : Number.POSITIVE_INFINITY;
    const time = (at: unknown): at is string => typeof at === "string" && Number.isFinite(Date.parse(at));
    return {
      last: valid ? last as PassResult : null,
      failures: Number.isSafeInteger(value.failures) && value.failures! >= 0 ? value.failures! : 0,
      notBefore: Number.isFinite(value.notBefore) ? Math.min(value.notBefore!, longest) : null,
      ...(time(value.openedAt) ? { openedAt: value.openedAt } : {}),
      ...(time(value.doneAt) ? { doneAt: value.doneAt } : {}),
      ...(time(value.removedAt) ? { removedAt: value.removedAt } : {}),
      ...(typeof value.scope === "string" ? { scope: value.scope } : {}),
      ...(validDiskBaseline(value.disk) ? { disk: value.disk } : {}),
      host: value.host,
    };
  } catch { return empty(); }
}

/** This process's view of a job it runs itself. */
export function passState(kind: MaintenancePassKind): PassState {
  const file = ledgerFile(kind);
  let state = cache().get(file);
  if (!state) {
    try { state = decode(kind, fs.readFileSync(file, "utf8")); }
    catch { state = empty(); }
    cache().set(file, state);
  }
  return state;
}

/** A job another process may run (the account-migration inventory), read off
 * the loop; this process's own record wins while it is newer. */
export async function readPassState(kind: MaintenancePassKind): Promise<PassState> {
  const file = ledgerFile(kind);
  const own = cache().get(file);
  try {
    const stored = decode(kind, await fs.promises.readFile(file, "utf8"));
    if (own?.last && !(stored.last && Date.parse(stored.last.at) > Date.parse(own.last.at))) return own;
    return { ...stored, ...(own?.waiting ? { waiting: own.waiting } : {}) };
  } catch { return own ?? empty(); }
}

function store(kind: MaintenancePassKind, input: PassState): void {
  const file = ledgerFile(kind);
  const state = { ...input, host: passLedgerHost() };
  cache().set(file, state);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    // No fsync: a lost record only shortens a back-off, and this runs on the Viewer loop.
    fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    console.error("[maintenance] pass record not written", error instanceof Error ? error.message : String(error));
  }
}

/** The newest disk reading this process has: what a failing pass is judged
 * against, and what a held wait is compared with. */
export function noteDiskObservation(disk: DiskBaseline): void {
  shared.__delegatusDiskObservation = disk;
}

/** `backoff: false` records a job that has nothing to remove, such as a scan.
 * `persist: false` keeps a frequent record in memory only. `maxWaitMs` bounds
 * a failed pass's wait for a job that runs only while it is needed. A record
 * is advisory: failing to write one never fails the job it describes. */
export function recordPass(kind: MaintenancePassKind, result: PassResult, options: {
  scope?: string; backoff?: boolean; persist?: boolean; disk?: DiskBaseline; maxWaitMs?: number;
} = {}): void {
  try {
    const previous = passState(kind);
    const capped = scanCap(kind, result.outcome);
    const failed = options.backoff !== false && !capped && passBacksOff(result);
    const sameScope = previous.scope === options.scope;
    const failures = failed ? (sameScope ? previous.failures : 0) + 1 : 0;
    const steps = backoffSteps(kind);
    const disk = failed && kind !== "file-scan" ? options.disk ?? shared.__delegatusDiskObservation : undefined;
    const atCap = result.outcome === "memory-cap" || result.outcome === "time-cap" || result.termination !== undefined;
    const state: PassState = {
      last: result, failures,
      notBefore: failed ? Date.parse(result.at) + Math.min(options.maxWaitMs ?? Number.POSITIVE_INFINITY,
        atCap ? CAPPED_RETRY_MS : steps[Math.min(failures, steps.length) - 1]!)
        : capped && options.backoff !== false ? capRetryAt(result) : null,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(disk ? { disk } : {}),
      ...(result.outcome === "done" ? { doneAt: result.at } : {
        ...(previous.openedAt ? { openedAt: previous.openedAt } : {}), ...(previous.doneAt ? { doneAt: previous.doneAt } : {}) }),
      ...(result.removed > 0 ? { removedAt: result.at } : previous.removedAt ? { removedAt: previous.removedAt } : {}),
    };
    if (options.persist === false) cache().set(ledgerFile(kind), state);
    else store(kind, state);
  } catch (error) {
    console.error("[maintenance] pass record refused", error instanceof Error ? error.message : String(error));
  }
}

/** A pass began. One already under way keeps its start, so its age says how
 * long the job has gone without finishing. */
export function recordPassOpened(kind: MaintenancePassKind, at: string): void {
  try {
    const state = passState(kind);
    if (!state.openedAt) store(kind, { ...state, openedAt: at });
  } catch (error) { console.error("[maintenance] pass start not recorded", error instanceof Error ? error.message : String(error)); }
}

/** The job was deferred before it could run; its last result stands. */
export function recordWaiting(kind: MaintenancePassKind, reason: PassWaiting, at: string): void {
  try { cache().set(ledgerFile(kind), { ...passState(kind), waiting: { reason, at } }); }
  catch (error) { console.error("[maintenance] deferral note refused", error instanceof Error ? error.message : String(error)); }
}

/** Whether a failed pass of this job is still waiting, whatever the disk reads. */
export function passWaitHeld(kind: MaintenancePassKind, now = Date.now(), scope?: string): boolean {
  const state = passState(kind);
  return state.notBefore !== null && state.notBefore > now && (scope === undefined || state.scope === scope);
}

/** Epoch ms until which this job waits, or null when it may run. A disk that
 * got worse since the failed pass ends the wait early (diskWorsening.ts). */
export function backoffUntil(kind: MaintenancePassKind, now = Date.now(), scope?: string,
  disk: DiskBaseline | undefined = shared.__delegatusDiskObservation): number | null {
  if (!passWaitHeld(kind, now, scope)) return null;
  const state = passState(kind);
  if (disk && state.disk && state.last && diskWorsened(state.disk, disk, now - Date.parse(state.last.at))) return null;
  return state.notBefore;
}

/** An explicit operator action runs the job on its next beat. */
export function clearBackoff(kind: MaintenancePassKind): void {
  const state = passState(kind);
  if (!state.failures && state.notBefore === null) return;
  const { openedAt, doneAt, removedAt } = state;
  store(kind, { last: state.last, failures: 0, notBefore: null, ...(openedAt ? { openedAt } : {}), ...(doneAt ? { doneAt } : {}), ...(removedAt ? { removedAt } : {}) });
}

export function resetPassLedgerForTests(): void {
  cache().clear();
  delete shared.__delegatusDiskObservation;
}
