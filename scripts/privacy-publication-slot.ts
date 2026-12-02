import { closeSync, constants, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { reportCpuWait } from "../src/lib/runtime/cpuWaitReporter";
import { tryLockFenceExclusive } from "../src/runtime-host/fenceLock";

export const PRIVACY_SLOT_UNAVAILABLE = "privacy publication slot unavailable";

// POSIX flock works on a directory opened read-only. The shared mount itself
// exists even in the read-only Viewer image and has the same inode for every
// user. Windows locks a byte in a readable file in the common documents folder.
export async function acquirePrivacyPublicationSlot(env = process.env, signal?: AbortSignal) {
  const windows = process.platform === "win32";
  const directory = env.LLV_GATE_LOCK_DIR || (windows ? join(env.PUBLIC ?? process.env.PUBLIC ?? "C:\\Users\\Public", "Documents") : "/var/tmp");
  if (env.LLV_GATE_LOCK_DIR) mkdirSync(directory, { recursive: true, mode: 0o755 });
  const filename = windows ? join(directory, "delegatus-privacy-publication.lock") : directory;
  let fd: number;
  if (windows) {
    try { fd = openSync(filename, constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL, 0o644); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      fd = openSync(filename, constants.O_RDONLY);
    }
  } else fd = openSync(filename, constants.O_RDONLY | constants.O_DIRECTORY);
  let finishWait: (() => void) | undefined;
  try {
    const deadline = performance.now() + 10 * 60_000;
    for (;;) {
      signal?.throwIfAborted();
      const lock = tryLockFenceExclusive({ fd, filename, readOnly: true });
      if (lock) {
        const finish = finishWait;
        finishWait = undefined;
        try { finish?.(); } catch (error) { lock.release(); throw error; }
        return { fd, release() { try { lock.release(); } finally { closeSync(fd); } } };
      }
      finishWait ??= reportCpuWait(env);
      if (performance.now() >= deadline) throw new Error(PRIVACY_SLOT_UNAVAILABLE);
      await Bun.sleep(100);
    }
  } catch (error) {
    closeSync(fd);
    finishWait?.();
    throw error;
  }
}
