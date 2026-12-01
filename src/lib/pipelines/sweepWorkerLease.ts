/*
 * One sweep worker process per install, held by two kernel locks that die with
 * their holders:
 *
 * - the Viewer takes the slot before it starts a helper and keeps it until that
 *   helper has closed, so a second Viewer generation or an operator script
 *   starts no second process;
 * - the helper takes the walk lease for its whole life, so an orphan whose
 *   Viewer died finishes before another helper walks.
 *
 * A claimant that finds a lock taken leaves a note; the holder's helper reads it
 * after each reply and exits, and the claimant's next try is admitted.
 */
import fs from "node:fs";

import { statePath } from "@/lib/configDir";

const lockFile = () => statePath("sweep-worker.lock");
const slotFile = () => statePath("sweep-worker.owner.lock");
const noteFile = () => statePath("sweep-worker.wanted");
/** A note older than this belongs to a claimant that stopped asking. */
export const SWEEP_WORKER_NOTE_FRESH_MS = 90_000;

async function claim(filename: string, waitMs: number, cancelled: () => boolean): Promise<(() => void) | null> {
  const { tryLockFenceExclusive } = await import("../../runtime-host/fenceLock");
  await fs.promises.mkdir(statePath(), { recursive: true, mode: 0o700 });
  const handle = await fs.promises.open(filename, "a", 0o600);
  const until = performance.now() + Math.max(0, waitMs);
  for (;;) {
    const lease = tryLockFenceExclusive({ fd: handle.fd, filename });
    if (lease) {
      // This holder now answers for every claimant before it.
      await fs.promises.rm(noteFile(), { force: true });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        lease.release();
        void handle.close();
      };
    }
    await fs.promises.writeFile(noteFile(), String(process.pid), { mode: 0o600 });
    if (cancelled() || performance.now() >= until) { await handle.close(); return null; }
    await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, until - performance.now()))));
  }
}

/** The helper's own lease, held until it exits. */
export function acquireSweepWorkerLease(waitMs: number): Promise<(() => void) | null> {
  return claim(lockFile(), waitMs, () => false);
}

/** The Viewer's claim on the one helper slot, taken before a helper starts. */
export function claimSweepWorkerSlot(waitMs: number, cancelled: () => boolean = () => false): Promise<(() => void) | null> {
  return claim(slotFile(), waitMs, cancelled);
}

/** Whether another process is waiting for the holder to leave. */
export function sweepWorkerLeaseWanted(now = Date.now()): boolean {
  try { return now - fs.statSync(noteFile()).mtimeMs < SWEEP_WORKER_NOTE_FRESH_MS; }
  catch { return false; }
}
