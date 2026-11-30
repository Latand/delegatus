/*
 * One sweep worker process per install. The helper holds this lock for its
 * whole life and the kernel releases it when the process ends, so a second
 * Viewer generation or an operator script cannot run a second walker beside it.
 * A claimant that finds it taken leaves a note; the holder reads it after each
 * reply and exits, so the claimant's next request is admitted.
 */
import fs from "node:fs";

import { statePath } from "@/lib/configDir";

const lockFile = () => statePath("sweep-worker.lock");
const noteFile = () => statePath("sweep-worker.wanted");
/** A note older than this belongs to a claimant that stopped asking. */
export const SWEEP_WORKER_NOTE_FRESH_MS = 90_000;

export async function acquireSweepWorkerLease(waitMs: number): Promise<(() => void) | null> {
  const { tryLockFenceExclusive } = await import("../../runtime-host/fenceLock");
  fs.mkdirSync(statePath(), { recursive: true, mode: 0o700 });
  const filename = lockFile();
  const fd = fs.openSync(filename, "a", 0o600);
  const until = performance.now() + Math.max(0, waitMs);
  for (;;) {
    const lease = tryLockFenceExclusive({ fd, filename });
    if (lease) {
      // This process now answers for every claimant before it.
      fs.rmSync(noteFile(), { force: true });
      return () => { lease.release(); fs.closeSync(fd); };
    }
    fs.writeFileSync(noteFile(), String(process.pid), { mode: 0o600 });
    if (performance.now() >= until) { fs.closeSync(fd); return null; }
    await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, until - performance.now()))));
  }
}

/** Whether another process is waiting for the holder to leave. */
export function sweepWorkerLeaseWanted(now = Date.now()): boolean {
  try { return now - fs.statSync(noteFile()).mtimeMs < SWEEP_WORKER_NOTE_FRESH_MS; }
  catch { return false; }
}
