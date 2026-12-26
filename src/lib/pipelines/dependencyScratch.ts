import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { constants } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { tryLockFenceExclusive, type HeldFenceLock } from "../../runtime-host/fenceLock";

export const dependencyScratchPrefix = ".delegatus-dependencies-";
const excludeRule = `/${dependencyScratchPrefix}*/`;
const requireRuntime = createRequire(import.meta.url);
const git = promisify(execFile);
const stat = (name: string) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
const identity = (entry: fs.BigIntStats) => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
class ScratchExcludeError extends Error {}

function excludeFailureCause(error: unknown): string {
  if (error instanceof ScratchExcludeError) return error.message;
  const { code, killed } = (error ?? {}) as { code?: string | number; killed?: boolean };
  if (typeof code === "number") return `Git repository lookup failed (exit ${code})`;
  if (killed) return "Git repository lookup timed out";
  if (code && ["EACCES", "EBUSY", "EEXIST", "EIO", "EISDIR", "ELOOP", "EMFILE", "ENOENT",
    "ENOSPC", "ENOTDIR", "EPERM", "EROFS"].includes(code)) return code;
  return "repository exclude update failed";
}

async function writeScratchExclude(checkout: string) {
  if (!stat(path.join(checkout, ".git"))) return;
  // --git-path can resolve a symlink at info/exclude before lstat sees it.
  const { stdout } = await git("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: checkout, timeout: 5_000, env: { ...process.env, GIT_DIR: path.resolve(checkout, ".git"), GIT_COMMON_DIR: undefined },
  });
  const common = stdout.replace(/\r?\n$/, "");
  if (!path.isAbsolute(common)) throw new ScratchExcludeError("invalid repository exclude path");
  const info = path.join(common, "info"), file = path.join(info, "exclude");
  fs.mkdirSync(info, { recursive: true });
  if (!stat(info)?.isDirectory()) throw new ScratchExcludeError("invalid repository info directory");
  const existing = stat(file);
  if (existing && (!existing.isFile() || Number(existing.nlink) !== 1)) throw new ScratchExcludeError("invalid repository exclude file");
  const fd = fs.openSync(file, constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
  try {
    const entry = fs.fstatSync(fd);
    if (!entry.isFile() || entry.nlink !== 1) throw new ScratchExcludeError("invalid repository exclude file");
    const until = performance.now() + 5_000;
    let lock;
    while (!(lock = tryLockFenceExclusive({ filename: file, fd }))) {
      if (performance.now() >= until) throw new ScratchExcludeError("repository exclude file busy");
      await delay(10);
    }
    try {
      const linked = stat(file);
      if (!linked?.isFile() || Number(linked.nlink) !== 1 || linked.ino !== fs.fstatSync(fd, { bigint: true }).ino
        || !stat(info)?.isDirectory()) throw new ScratchExcludeError("repository exclude file changed");
      const current = fs.readFileSync(fd, "utf8");
      if (!current.split(/\r?\n/).includes(excludeRule)) {
        fs.writeSync(fd, (current && !current.endsWith("\n") ? "\n" : "") + excludeRule + "\n");
      }
    } finally { lock.release(); }
  } finally { fs.closeSync(fd); }
}

async function excludeScratch(checkout: string): Promise<boolean> {
  try {
    await writeScratchExclude(checkout);
    return true;
  } catch (error) {
    console.warn(`[dependency scratch] Could not update Git exclude for ${JSON.stringify(checkout)} (${excludeFailureCause(error)})`);
    return false;
  }
}

export function dependencyScratchPath(checkout: string, claim: string) {
  if (!/^[\w-]+$/.test(claim)) throw new Error("invalid dependency scratch claim");
  return path.join(checkout, dependencyScratchPrefix + claim);
}

export function publishNoReplace(source: string, target: string): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  try {
    const ffi = requireRuntime(`bun:${"ffi"}`) as typeof import("bun:ffi");
    const { ptr, i32, u32 } = ffi.FFIType;
    const from = Buffer.from(source + "\0"), to = Buffer.from(target + "\0");
    if (process.platform === "linux") {
      const library = ffi.dlopen("libc.so.6", { renameat2: { args: [i32, ptr, i32, ptr, u32], returns: i32 } });
      try { return library.symbols.renameat2(-100, ffi.ptr(from), -100, ffi.ptr(to), 1) === 0; }
      finally { library.close(); }
    }
    const library = ffi.dlopen("/usr/lib/libSystem.B.dylib", { renamex_np: { args: [ptr, ptr, u32], returns: i32 } });
    try { return library.symbols.renamex_np(ffi.ptr(from), ffi.ptr(to), 4) === 0; }
    finally { library.close(); }
  } catch { return false; }
}

// A seed on the checkout filesystem lets us register the inode before making
// its name visible in the checkout. The registry belongs to this worktree.
async function registry(checkout: string) {
  const dot = path.join(checkout, ".git"), gitEntry = stat(dot);
  if (gitEntry) {
    const pointer = gitEntry.isFile() ? await fs.promises.readFile(dot, "utf8") : undefined;
    const admin = pointer?.startsWith("gitdir: ") ? path.resolve(checkout, pointer.slice(8).trimEnd()) : dot;
    const entry = stat(admin);
    if (entry?.isDirectory() && entry.dev === stat(checkout)?.dev) return path.join(admin, "delegatus-dependency-scratch");
  }
  const key = createHash("sha256").update(path.resolve(checkout)).digest("hex").slice(0, 24);
  return path.join(path.dirname(checkout), ".delegatus-scratch-" + key);
}

// The hard link to this receipt doubles as the scratch directory's ignore
// file. Even a repository rule re-including the scratch cannot stage its contents.
const ownerRule = (entry: fs.BigIntStats) => `*\n# ${identity(entry)}\n`;

function claimLease(root: string, checkout: string, claim: string, create: boolean) {
  const scratch = dependencyScratchPath(checkout, claim);
  const filename = path.join(root, claim + ".lease"), seed = path.join(root, claim + ".seed");
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd;
  try { fd = fs.openSync(filename, create ? flags | constants.O_CREAT | constants.O_EXCL : flags, 0o600); }
  catch (error) {
    if (!create && ["ENOENT", "ELOOP", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  const record = fs.fstatSync(fd, { bigint: true });
  const sameLease = () => {
    const current = stat(filename);
    return current?.dev === record.dev && current.ino === record.ino;
  };
  let lock: HeldFenceLock | null = null;
  let claimed = false;
  try {
    if (!record.isFile()) return;
    // Only the creator may lock a lease before its owner record is written.
    if (!create) {
      if (!record.size || record.size > 200) return;
      if (!/^\*\n# \d+:\d+:\d+\n$/.test(fs.readFileSync(fd, "utf8"))) return;
    }
    lock = tryLockFenceExclusive({ filename, fd });
    if (!lock || !sameLease()) return;
    claimed = true;
  } finally {
    if (!claimed) {
      try {
        if (create && sameLease()) fs.unlinkSync(filename);
      } finally {
        lock?.release();
        fs.closeSync(fd);
      }
    }
  }
  const held = lock;
  const close = () => {
    // POSIX releases on the last close, including an installer that inherited
    // this descriptor. An explicit unlock would also unlock its copy.
    if (process.platform === "win32") held.release();
    fs.closeSync(fd);
  };
  const owns = (directory: string) => {
    const dir = stat(directory);
    if (!dir?.isDirectory() || fs.readFileSync(filename, "utf8") !== ownerRule(dir)) return false;
    if (directory === seed) return true;
    const link = stat(path.join(directory, ".gitignore"));
    return link?.ino === record.ino && link.dev === record.dev;
  };
  const remove = async () => {
    if (owns(scratch)) {
      if (stat(seed)) throw new Error("dependency scratch cleanup destination occupied");
      if (!publishNoReplace(scratch, seed)) throw new Error("could not detach dependency scratch");
      if (!owns(seed)) {
        publishNoReplace(seed, scratch);
        throw new Error("dependency scratch directory changed during cleanup");
      }
    }
    if (owns(seed)) await fs.promises.rm(seed, { recursive: true, force: true });
    if (!stat(seed) && sameLease()) fs.unlinkSync(filename);
  };
  return { scratch, seed, filename, fd, close, owns, remove };
}

// A missing lease is a pre-lease private install and still uses its durable
// install intent. A busy lease keeps that install with the current worker.
export async function resumeDependencyScratch(checkout: string, claim: string) {
  const root = await registry(checkout);
  dependencyScratchPath(checkout, claim);
  if (!stat(root)?.isDirectory() || !stat(path.join(root, claim + ".lease"))) return undefined;
  return claimLease(root, checkout, claim, false) ?? null;
}

export async function recoverDependencyScratch(checkout: string, permit: () => void | Promise<void>, preserveClaim?: string) {
  if (!stat(checkout)?.isDirectory()) return;
  let excluded = true;
  if (stat(path.join(checkout, ".git")) && (await fs.promises.readdir(checkout)).some(name => name.startsWith(dependencyScratchPrefix))) {
    await permit();
    excluded = await excludeScratch(checkout);
  }
  try {
    const root = await registry(checkout);
    if (!stat(root)?.isDirectory()) return;
    for (const name of await fs.promises.readdir(root)) {
      const claim = /^([\w-]+)\.lease$/.exec(name)?.[1];
      if (!claim || claim === preserveClaim) continue;
      const lease = claimLease(root, checkout, claim, false);
      if (!lease) continue;
      try {
        await permit();
        await lease.remove();
      } finally { lease.close(); }
    }
  } finally {
    if (!excluded) {
      const entries = await fs.promises.readdir(checkout, { withFileTypes: true }).catch(() => undefined);
      const remaining = entries?.find(entry => entry.name.startsWith(dependencyScratchPrefix) && entry.isDirectory());
      if (remaining) {
        console.warn(`[dependency scratch] Recovery left ${JSON.stringify(remaining.name)} in ${JSON.stringify(checkout)} without a verified Git exclude rule. The directory may be visible to Git.`);
      }
    }
  }
}

export async function createDependencyScratch(checkout: string, claim: string = randomUUID()) {
  const canPublish = await excludeScratch(checkout);
  const root = await registry(checkout);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!stat(root)?.isDirectory()) throw new Error("invalid dependency scratch registry");
  const lease = claimLease(root, checkout, claim, true);
  if (!lease) throw new Error("dependency scratch claim busy");
  let created: fs.BigIntStats | undefined;
  try {
    fs.mkdirSync(lease.seed, { mode: 0o700 });
    const owns = created = stat(lease.seed)!;
    fs.writeFileSync(lease.fd, ownerRule(owns));
    fs.linkSync(lease.filename, path.join(lease.seed, ".gitignore"));
    if (canPublish && stat(lease.scratch)) throw new Error("dependency scratch path already occupied");
    const scratch = canPublish && publishNoReplace(lease.seed, lease.scratch) ? lease.scratch : lease.seed;
    return { scratch, owns, fd: lease.fd, async dispose(permit?: () => Promise<void>) {
      try { await permit?.(); await lease.remove(); } finally { lease.close(); }
    } };
  } catch (error) {
    try {
      const seed = stat(lease.seed);
      if (seed && created && identity(seed) === identity(created)) await fs.promises.rm(lease.seed, { recursive: true });
      await lease.remove();
    } finally { lease.close(); }
    throw error;
  }
}
