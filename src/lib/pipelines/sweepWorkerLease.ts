/*
 * One sweep worker process per install, held by two kernel locks that die with
 * their holders:
 *
 * - the Viewer takes the slot before starting a helper. On POSIX the guardian
 *   and helper inherit the locked file description. Even if the Viewer dies,
 *   the kernel holds the slot until the helper exits;
 * - the helper keeps the previous lifetime lock. Admission checks it before
 *   launch as well, so an already-admitted orphan fences a successor on every
 *   platform, including across an upgrade.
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

type Lease = { fd?: number; release: () => void };

async function claim(filename: string, waitMs: number, cancelled: () => boolean, inherit = false): Promise<Lease | null> {
  const { tryLockFenceExclusive } = await import("../../runtime-host/fenceLock");
  await fs.promises.mkdir(statePath(), { recursive: true, mode: 0o700 });
  const handle = await fs.promises.open(filename, "a", 0o600);
  const until = performance.now() + Math.max(0, waitMs);
  let held = false;
  try {
    while (!cancelled()) {
      const lease = tryLockFenceExclusive({ fd: handle.fd, filename });
      if (lease) {
        try { await fs.promises.rm(noteFile(), { force: true }); }
        catch (error) { lease.release(); throw error; }
        held = true;
        let released = false;
        return {
          fd: inherit ? handle.fd : undefined,
          release: () => {
            if (released) return;
            released = true;
            // Closing a duplicate must leave the lock held by the other
            // processes sharing the same open file description.
            if (!inherit) lease.release();
            void handle.close();
          },
        };
      }
      await fs.promises.writeFile(noteFile(), String(process.pid), { mode: 0o600 });
      if (performance.now() >= until) return null;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, until - performance.now()))));
    }
    return null;
  } finally { if (!held) await handle.close(); }
}

/** The helper's own lease, held until it exits. */
export async function acquireSweepWorkerLease(waitMs: number): Promise<(() => void) | null> {
  return (await claim(lockFile(), waitMs, () => false))?.release ?? null;
}

/** The Viewer's claim on the one helper slot, taken before a helper starts. */
export async function claimSweepWorkerSlot(waitMs: number, cancelled: () => boolean = () => false): Promise<Lease | null> {
  const until = performance.now() + waitMs;
  const slot = await claim(slotFile(), waitMs, cancelled, process.platform !== "win32");
  if (!slot) return null;
  let ready = false;
  try {
    const previous = await claim(lockFile(), until - performance.now(), cancelled);
    if (!previous) return null;
    previous.release();
    ready = true;
    return slot;
  } finally { if (!ready) slot.release(); }
}

/** Whether another process is waiting for the holder to leave. */
export function sweepWorkerLeaseWanted(now = Date.now()): boolean {
  try { return now - fs.statSync(noteFile()).mtimeMs < SWEEP_WORKER_NOTE_FRESH_MS; }
  catch { return false; }
}
