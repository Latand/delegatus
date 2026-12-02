import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { cpuAdmissionFile, CPU_QUEUE_MAX_WAIT_MS } from "../src/lib/runtime/cpuAdmission";
import { tryLockFenceExclusive } from "../src/runtime-host/fenceLock";

// The admission directory is shared across lane homes and mounted writable
// in the Viewer. A separate inode lets a hook already holding a heavy slot
// run this check. Leave the file in place across owners and process restarts.
export async function acquirePrivacyPublicationSlot() {
  const directory = dirname(cpuAdmissionFile());
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = join(directory, "privacy-publication.lock");
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(filename, flags, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("invalid privacy publication slot");
    const deadline = performance.now() + CPU_QUEUE_MAX_WAIT_MS;
    for (;;) {
      const lock = tryLockFenceExclusive({ fd, filename });
      if (lock) return () => {
        try { lock.release(); } finally { closeSync(fd); }
      };
      if (performance.now() >= deadline) throw new Error("privacy publication slot wait expired");
      await Bun.sleep(100);
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
