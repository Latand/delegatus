import type { ChildProcess, SpawnOptions } from "node:child_process";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { recordPass, type PassOutcome } from "@/lib/maintenance/passLedger";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { spawnViewerResidentWorker, viewerWorkerOwnsRelease } from "@/lib/viewerWorkerLifecycle";
import { ACCOUNT_MIGRATION_PASS_INTERVAL_MS } from "./controllerSignal";

/** Linux can reap a blocked worker on parent death even before its event loop
    can receive EOF. Other hosts use the resident worker's stdin lease. */
export function spawnQuotaWorker(executable: string, args: string[], options: SpawnOptions): ChildProcess {
  if (process.platform === "linux" && fs.existsSync("/usr/bin/setpriv")) {
    return spawnViewerResidentWorker("/usr/bin/setpriv", ["--pdeathsig", "KILL", "--", executable, ...args], options);
  }
  return spawnViewerResidentWorker(executable, args, options);
}

/** A separate process bounds the entire read, including a blocked event loop.
    The next pass is scheduled only after its predecessor closes. */
export function scheduleQuotaRefresh(spawn: () => ChildProcess, {
  interval = ACCOUNT_MIGRATION_PASS_INTERVAL_MS, deadline = 45_000,
  ownsRelease = () => viewerWorkerOwnsRelease(),
  record = (outcome: PassOutcome, durationMs: number) => recordPass("account-quota", {
    at: new Date().toISOString(), outcome, durationMs, removed: 0, errors: outcome === "done" ? 0 : 1,
  }, { backoff: false }),
} = {}): () => void {
  let stopped = false;
  let child: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(run, delay);
    timer.unref?.();
  };
  const run = () => {
    if (stopped) return;
    if (!ownsRelease()) { schedule(interval); return; }
    const start = Date.now();
    let outcome: PassOutcome = "failed";
    const finish = () => {
      clearTimeout(timer);
      child = undefined;
      try { if (!stopped && ownsRelease()) record(outcome, Date.now() - start); }
      finally { schedule(interval); }
    };
    try {
      child = spawn();
      // Node emits close after a launch error too.
      child.once("error", () => {});
      child.once("close", code => {
        if (code === 0 && outcome !== "time-cap") outcome = "done";
        finish();
      });
      timer = setTimeout(() => { outcome = "time-cap"; child?.kill("SIGKILL"); }, deadline);
      timer.unref?.();
    } catch { finish(); }
  };
  schedule(0);
  return () => { stopped = true; clearTimeout(timer); child?.kill("SIGKILL"); };
}

/** A successor cannot start probes while a previous generation still owns a
    pass. File transaction admission recovers the ticket of a dead worker. */
export function withQuotaRefreshOwnership<T>(run: () => Promise<T>) {
  return withFileTransactionAsync(statePath("account-quota-refresh"), "quota refresh is already running", () => {
    if (!viewerWorkerOwnsRelease()) throw new Error("quota refresh owner changed");
    return run();
  }, { waitMs: 2000, label: "quota.refresh" });
}
