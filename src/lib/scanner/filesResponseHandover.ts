import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { FILES_RESPONSE_WORKER_TIMEOUT_MS, sweepFilesResponseResults } from "./filesResponseResults";

/**
 * Where the Viewer and its files-response worker hand each other bodies.
 *
 * A body is written, read once and removed within a second or two, and a full
 * board is about 90 MB, so on the state disk it was several MB/s for bytes
 * nobody keeps. The two are separate processes, so a buffer cannot be
 * transferred between them; a directory on tmpfs is memory both can name.
 *
 * Everything here is best effort: no tmpfs (macOS, Windows, a container without
 * one), a directory someone else owns, too little memory, or a write that fails
 * half way all fall back to the state directory, which is how it always worked.
 */

/** Set to another tmpfs root, or to nothing to hand over through the state disk. */
export const HANDOVER_ROOT_ENV = "LLV_FILES_RESPONSE_MEMORY_DIR";
const DEFAULT_ROOT = "/dev/shm";
const TMPFS_MAGIC = 0x01021994;

export const HANDOVER_LIMITS = {
  /** All files in the directory together: a body, a base and seat agendas waiting their turn. */
  totalBytes: 512 * 1024 * 1024,
  /** Left free in the tmpfs, which other programs share. */
  filesystemReserveBytes: 64 * 1024 * 1024,
  /** Left available on the machine: tmpfs pages cannot be dropped like page cache. */
  memoryReserveBytes: 1024 * 1024 * 1024,
} as const;
/** No reader waits longer than this for a file whose writer is gone. */
export const HANDOVER_LEFTOVER_AGE_MS = FILES_RESPONSE_WORKER_TIMEOUT_MS;

/** The memory directory paired with one result directory. Both processes derive
    the same name; it says nothing about whether the directory can be used. */
export function handoverDirectory(resultDirectory: string, env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const root = env[HANDOVER_ROOT_ENV] ?? DEFAULT_ROOT;
  const uid = process.getuid?.();
  if (!root || uid === undefined || process.platform !== "linux") return null;
  const installation = crypto.createHash("sha1").update(path.resolve(resultDirectory)).digest("hex").slice(0, 16);
  return path.join(path.resolve(root), `delegatus-files-${uid}-${installation}`);
}

/** Whether `file` sits directly in one of the two directories bodies travel through. */
export function isHandoverFile(resultDirectory: string, file: string, env?: Readonly<Record<string, string | undefined>>): boolean {
  const parent = path.dirname(path.resolve(file));
  return parent === path.resolve(resultDirectory) || parent === handoverDirectory(resultDirectory, env);
}

function availableMemory(): number {
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(fs.readFileSync("/proc/meminfo", "utf8"));
  return match ? Number(match[1]) * 1024 : 0;
}

/** The memory directory when `bytes` more fit in it, else null. Files a killed
    process left there are removed first, so they never count for long. */
function admit(resultDirectory: string, bytes: number, env?: Readonly<Record<string, string | undefined>>): string | null {
  const directory = handoverDirectory(resultDirectory, env);
  if (!directory) return null;
  try {
    const filesystem = fs.statfsSync(path.dirname(directory));
    if (filesystem.type !== TMPFS_MAGIC) return null;
    fs.mkdirSync(directory, { mode: 0o700, recursive: true });
    // The root is world-writable: another user may hold the name.
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) return null;
    const { keptBytes } = sweepFilesResponseResults({ mode: "on", directory, minAgeMs: HANDOVER_LEFTOVER_AGE_MS });
    const held = Object.values(keptBytes).reduce((sum, size) => sum + size, 0);
    return held + bytes <= HANDOVER_LIMITS.totalBytes
      && filesystem.bavail * filesystem.bsize >= bytes + HANDOVER_LIMITS.filesystemReserveBytes
      && availableMemory() >= bytes + HANDOVER_LIMITS.memoryReserveBytes ? directory : null;
  } catch { return null; }
}

const WRITE = { encoding: "utf8", mode: 0o600, flag: "wx" } as const;

/** Write one body for the other process and return the path it was given. */
export function writeHandoverSync(resultDirectory: string, name: string, body: string | Uint8Array, env?: Readonly<Record<string, string | undefined>>): string {
  const memory = admit(resultDirectory, Buffer.byteLength(body), env);
  if (memory) {
    const file = path.join(memory, name);
    try { fs.writeFileSync(file, body, WRITE); return file; }
    catch { fs.rmSync(file, { force: true }); }
  }
  fs.mkdirSync(resultDirectory, { recursive: true, mode: 0o700 });
  const file = path.join(resultDirectory, name);
  fs.writeFileSync(file, body, WRITE);
  return file;
}

/** The same without holding the event loop for the write. */
export async function writeHandover(resultDirectory: string, name: string, text: string, env?: Readonly<Record<string, string | undefined>>): Promise<string> {
  const memory = admit(resultDirectory, Buffer.byteLength(text), env);
  if (memory) {
    const file = path.join(memory, name);
    try { await fs.promises.writeFile(file, text, WRITE); return file; }
    catch { await fs.promises.rm(file, { force: true }); }
  }
  await fs.promises.mkdir(resultDirectory, { recursive: true, mode: 0o700 });
  const file = path.join(resultDirectory, name);
  await fs.promises.writeFile(file, text, WRITE);
  return file;
}

/** Drop what `pid` wrote into memory and nobody will read, and the directory
    itself once it is empty. `except` names files a reader still holds. */
export function dropHandover(resultDirectory: string, pid: number, env?: Readonly<Record<string, string | undefined>>, except: ReadonlySet<string> = new Set()): void {
  const directory = handoverDirectory(resultDirectory, env);
  if (!directory) return;
  try {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      if (name.startsWith(`${pid}-`) && !except.has(file)) fs.rmSync(file, { force: true });
    }
    fs.rmdirSync(directory);
  } catch { /* absent, or another process still uses it */ }
}
