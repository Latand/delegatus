import type { ChildProcess, SpawnOptions } from "node:child_process";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { backgroundCommand, endedByKernel, lowerSpawnedPriority, MAINTENANCE_SCOPE_ALLOWANCE_BYTES } from "@/lib/maintenance/backgroundPriority";
import { QUOTA_RSS_CAP_BYTES } from "@/lib/maintenance/limits";
import { recordPass, type PassOutcome, type PassState } from "@/lib/maintenance/passLedger";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { spawnViewerResidentWorker, viewerWorkerOwnsRelease } from "@/lib/viewerWorkerLifecycle";
import { ACCOUNT_MIGRATION_PASS_INTERVAL_MS } from "./controllerSignal";
import type { QuotaRefreshResult } from "./quotaController";

/** The worker runs at background priority in its own maintenance scope with a
    kernel memory limit. Linux can also reap a blocked worker on parent death
    before its event loop receives EOF. Other hosts use the stdin lease. */
export function spawnQuotaWorker(executable: string, args: string[], options: SpawnOptions,
  ports: { exists?: (file: string) => boolean; platform?: NodeJS.Platform } = {}): ChildProcess {
  const exists = ports.exists ?? fs.existsSync;
  const platform = ports.platform ?? process.platform;
  const inner = platform === "linux" && exists("/usr/bin/setpriv")
    ? ["/usr/bin/setpriv", "--pdeathsig", "KILL", "--", executable, ...args]
    : [executable, ...args];
  const command = backgroundCommand(inner[0]!, inner.slice(1),
    { memoryMaxBytes: QUOTA_RSS_CAP_BYTES + MAINTENANCE_SCOPE_ALLOWANCE_BYTES, exists, platform });
  const child = spawnViewerResidentWorker(command.command, command.args, options);
  lowerSpawnedPriority(child, platform);
  return child;
}

/* The worker's exit status carries its result: 0 every engine committed
   and every account read; COMMITTED_WITH_FAILURES + n every engine committed
   and n accounts kept their previous evidence; anything else, no commit. */
const COMMITTED_WITH_FAILURES = 64;
const MAX_REPORTED_FAILURES = 63;

export function quotaWorkerExitCode(results: readonly PromiseSettledResult<QuotaRefreshResult>[]): number {
  if (!results.every(result => result.status === "fulfilled" && result.value.committed)) return 1;
  const failed = results.reduce((sum, result) => sum + (result.status === "fulfilled" ? result.value.failedAccounts : 0), 0);
  return failed === 0 ? 0 : COMMITTED_WITH_FAILURES + Math.min(failed, MAX_REPORTED_FAILURES);
}

export function quotaPassFromExit(code: number | null, signal: NodeJS.Signals | null, timedOut: boolean): { outcome: PassOutcome; failedAccounts: number } {
  if (timedOut) return { outcome: "time-cap", failedAccounts: 0 };
  if (code === 0) return { outcome: "done", failedAccounts: 0 };
  if (code !== null && code > COMMITTED_WITH_FAILURES && code <= COMMITTED_WITH_FAILURES + MAX_REPORTED_FAILURES) {
    return { outcome: "done", failedAccounts: code - COMMITTED_WITH_FAILURES };
  }
  return { outcome: endedByKernel(code, signal) ? "memory-cap" : "failed", failedAccounts: 0 };
}

const scheduler = globalThis as typeof globalThis & { __llvQuotaRefreshStartedAt?: number };

/** When this process's scheduler started, or undefined when it never did. */
export function quotaRefreshStartedAt(): number | undefined {
  return scheduler.__llvQuotaRefreshStartedAt;
}

/** A refresh is stalled after three passes in a row that committed nothing,
    or after three intervals without any recorded pass, counted from the last
    record or, when none exists, from the scheduler's start. One account that
    keeps failing is reported in `last.errors` and leaves the refresh healthy. */
export function quotaRefreshHealth(state: PassState, now: number, startedAt = quotaRefreshStartedAt(),
  interval = ACCOUNT_MIGRATION_PASS_INTERVAL_MS) {
  const since = state.last ? Date.parse(state.last.at) : startedAt;
  return {
    last: state.last,
    consecutiveFailures: state.failures,
    stalled: state.failures >= 3 || (since !== undefined && now - since > 3 * interval),
  };
}

/** Passes in a row without a commit count toward `stalled`; accounts that
    kept their previous evidence in a committed pass are its `errors`. */
export function recordQuotaPass(outcome: PassOutcome, durationMs: number, failedAccounts: number): void {
  recordPass("account-quota-refresh", {
    at: new Date().toISOString(), outcome, durationMs, removed: 0, errors: outcome === "done" ? failedAccounts : 1,
  }, { backoff: false, countFailures: true });
}

/** A separate process bounds the entire read, including a blocked event loop.
    The deadline asks the worker to exit, so it can end the provider processes
    it started, and kills it after a grace. The next pass is scheduled only
    after its predecessor closes. */
export function scheduleQuotaRefresh(spawn: () => ChildProcess, {
  interval = ACCOUNT_MIGRATION_PASS_INTERVAL_MS, deadline = 45_000, grace = 5_000,
  ownsRelease = () => viewerWorkerOwnsRelease(),
  record = recordQuotaPass,
} = {}): () => void {
  let stopped = false;
  let child: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  scheduler.__llvQuotaRefreshStartedAt ??= Date.now();
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(run, delay);
    timer.unref?.();
  };
  const run = () => {
    if (stopped) return;
    if (!ownsRelease()) { schedule(interval); return; }
    const start = Date.now();
    let timedOut = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      child = undefined;
      try {
        const pass = quotaPassFromExit(code, signal, timedOut);
        if (!stopped && ownsRelease()) record(pass.outcome, Date.now() - start, pass.failedAccounts);
      } finally { schedule(interval); }
    };
    try {
      const current = child = spawn();
      // Node emits close after a launch error too.
      current.once("error", () => {});
      current.once("close", finish);
      timer = setTimeout(() => {
        timedOut = true;
        current.kill("SIGTERM");
        killTimer = setTimeout(() => current.kill("SIGKILL"), grace);
        killTimer.unref?.();
      }, deadline);
      timer.unref?.();
    } catch { finish(null, null); }
  };
  schedule(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(killTimer);
    child?.kill("SIGTERM");
  };
}

/** The worker's own end: a deadline's SIGTERM and every exit, including the
    one that follows a probe the controller stopped waiting for, end the Codex
    app-server groups the pass started. Call before the pass starts. */
export async function prepareQuotaWorkerProcess(): Promise<void> {
  const { reapCodexAppServersOnExit } = await import("@/lib/accounts/codexAppServer");
  reapCodexAppServersOnExit();
  process.once("SIGTERM", () => process.exit(143));
}

/** A successor cannot start probes while a previous generation still owns a
    pass. File transaction admission recovers the ticket of a dead worker. */
export function withQuotaRefreshOwnership<T>(run: () => Promise<T>) {
  return withFileTransactionAsync(statePath("account-quota-refresh"), "quota refresh is already running", () => {
    if (!viewerWorkerOwnsRelease()) throw new Error("quota refresh owner changed");
    return run();
  }, { waitMs: 2000, label: "quota.refresh" });
}
