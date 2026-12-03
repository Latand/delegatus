import fs from "node:fs";
import path from "node:path";
import { tryLockFenceExclusive } from "./fenceLock";

// A parked Docker generation keeps its retirement decision in its writable
// layer. It survives a process restart and disappears with this container.
export function parkedActivationFile(container: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) throw new Error("invalid parked runtime-host container name");
  return `/tmp/.delegatus-activation-${container}`;
}

function lockActivation(filename: string, create: boolean) {
  const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | (create ? fs.constants.O_CREAT : 0);
  const fd = fs.openSync(filename, flags, 0o600);
  try {
    const lock = tryLockFenceExclusive({ fd, filename });
    if (!lock) throw new Error("runtime-host activation is in progress or serving");
    return { fd, close: () => { lock.release(); fs.closeSync(fd); } };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// On success the descriptor belongs to the serving process until exit.
// The kernel releases both this lock and the singleton fence on process death.
export function activateParkedHost(filename: string, acquire: () => void): () => void {
  const guard = lockActivation(filename, true);
  try {
    if (fs.fstatSync(guard.fd).size) throw new Error("parked runtime host has been retired");
    acquire();
    return guard.close;
  } catch (error) {
    guard.close();
    throw error;
  }
}

export function retireParkedHost(filename: string): void {
  const guard = lockActivation(filename, false);
  try {
    fs.writeSync(guard.fd, "1", 0, "utf8");
    fs.fsyncSync(guard.fd);
    const directory = fs.openSync(path.dirname(filename), "r");
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  } finally {
    guard.close();
  }
}

if (import.meta.main) {
  // A bind or tmpfs at the marker path could share or lose the decision
  // across container restarts. Only the container root mount is admissible.
  const mountId = (file: string) => {
    const fd = fs.openSync(file, "r");
    try {
      return /^mnt_id:\s+(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
    } finally {
      fs.closeSync(fd);
    }
  };
  const filename = parkedActivationFile(process.argv[2] ?? "");
  const rootMount = mountId("/");
  if (!rootMount || mountId(filename) !== rootMount) throw new Error("runtime-host activation file requires the container writable layer");
  retireParkedHost(filename);
}
