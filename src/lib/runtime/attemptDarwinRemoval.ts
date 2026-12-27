import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { checkAttemptTempDeadline } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";

// XNU sys/fsctl.h, sys/fcntl.h and sys/stdio.h.
const ONLY_OPEN_ONCE = 0xc0044115; // _IOWR('A', 21, uint32_t)
const AT_FDCWD = -2, AT_NODELETEBUSY = 0x4000, AT_REMOVEDIR = 0x80, RENAME_EXCL = 4;
const O_SYMLINK = 0x200000, O_NOFOLLOW_ANY = 0x20000000;
const name = (file: string) => Buffer.from(file + "\0");
function native() {
  const ffi = createRequire(import.meta.url)(`bun:${"ffi"}`) as typeof import("bun:ffi");
  return ffi.dlopen("/usr/lib/libSystem.B.dylib", {
    ffsctl: { args: ["i32", "u64", "ptr", "i32"], returns: "i32" },
    mkdirat: { args: ["i32", "cstring", "u32"], returns: "i32" },
    openat: { args: ["i32", "cstring", "i32"], returns: "i32" },
    renameatx_np: { args: ["i32", "cstring", "i32", "cstring", "u32"], returns: "i32" },
    unlinkat: { args: ["i32", "cstring", "i32"], returns: "i32" },
  });
}
type Calls = ReturnType<typeof native>["symbols"];
function requireProof(ok: boolean, detail: string): asserts ok {
  if (!ok) throw new AttemptTempBudgetDeferred("macOS scratch " + detail);
}
function exclusive(calls: Calls, fd: number) {
  requireProof(calls.ffsctl(fd, ONLY_OPEN_ONCE, Buffer.alloc(4), 0) === 0,
    "vnode in use or all-user open count unavailable");
}
// Older kernels reject AT_NODELETEBUSY. Verify both sides on this volume
// before moving a single entry, including when the first entry is a directory.
export function checkBusyUnlink(guard: string, unlink: (file: string) => number) {
  const probe = path.join(guard, "busy-probe");
  const fd = fs.openSync(probe, "wx", 0o600);
  try {
    try {
      requireProof(unlink(probe) !== 0,
        "filesystem permits unlink of an open file");
    } finally { fs.closeSync(fd); }
    requireProof(unlink(probe) === 0,
      "guarded unlink unavailable on this volume");
  } finally { fs.rmSync(probe, { force: true }); }
}
function move(calls: Calls, from: string, to: string, target = AT_FDCWD) {
  requireProof(calls.renameatx_np(AT_FDCWD, name(from), target, name(to), RENAME_EXCL) === 0,
    "exclusive rename unavailable");
}

const identity = (st: fs.Stats) => st.dev + ":" + st.ino;
const guardPath = (claim: string) => claim + ".guard";

/** A claim is still the original root inode. Each bucket holds the entries
 * of exactly one directory, by its inode on that same volume. Empty buckets
 * and partially moved directories are valid at every interruption point.
 * Rejoin parents first. Never overwrite an acquired name or follow a link. */
export function restoreDarwinScratch(claim: string) {
  const match = /^\.delegatus-trash-claim-(\d+)-(\d+)-mac-(\d+)-(\d+)-[a-f0-9-]+$/.exec(path.basename(claim));
  if (!match) return;
  const guard = guardPath(claim), work = path.join(guard, "work");
  const st = fs.lstatSync(guard, { throwIfNoEntry: false });
  if (!st) return;
  const root = fs.lstatSync(claim);
  requireProof(root.isDirectory() && identity(root) === match[1] + ":" + match[2] && root.uid === process.getuid?.()
    && st.isDirectory() && st.dev === root.dev && st.uid === root.uid && String(st.ino) === match[3],
    "recovery binding changed");
  fs.chmodSync(guard, 0o700);
  if (!(root.mode & 0o777)) fs.chmodSync(claim, Number(match[4]) & 0o777);
  const inner = fs.lstatSync(work, { throwIfNoEntry: false });
  if (inner) {
    requireProof(inner.isDirectory() && inner.dev === root.dev && inner.uid === root.uid, "recovery directory changed");
    const lib = native();
    try {
      const pending = [claim];
      while (pending.length) {
        const directory = pending.pop()!, current = fs.lstatSync(directory);
        requireProof(current.isDirectory() && current.dev === root.dev, "recovery mount or directory changed");
        const bucket = path.join(work, String(current.ino)), parked = fs.lstatSync(bucket, { throwIfNoEntry: false });
        if (parked) {
          requireProof(parked.isDirectory() && parked.dev === root.dev && parked.uid === root.uid, "recovery bucket changed");
          for (const child of fs.readdirSync(bucket)) move(lib.symbols, path.join(bucket, child), path.join(directory, child));
          fs.rmdirSync(bucket);
        }
        for (const entry of fs.readdirSync(directory, { withFileTypes: true }))
          if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
      }
      // After an interrupted unlink some directories may already be gone.
      // Only their empty buckets may be discarded.
      for (const leftover of fs.readdirSync(work)) fs.rmdirSync(path.join(work, leftover));
      fs.rmdirSync(work);
    } finally { lib.close(); }
  }
  fs.rmdirSync(guard);
}

/** Run synchronously in the leased sweep helper. The login user's lsof
 * snapshot supplies paths and checkout consumers. Kernel vnode counts cover
 * every uid, including a reader arriving after that snapshot. Cached children
 * themselves reference their parent vnode, so check directories only once
 * empty. No payload is unlinked until the entire tree passes.
 *
 * The open work descriptor stays usable behind a non-searchable ancestor.
 * Unlink relative to it with the kernel's busy-file veto for privileged
 * readers and aliases. An unsupported primitive never falls back to rm. */
export function removeDarwinScratch(directory: string, expected: string, started: () => void) {
  const root = fs.lstatSync(directory);
  requireProof(root.isDirectory() && identity(root) === expected && root.uid === process.getuid?.()
    && root.dev === fs.statSync(path.dirname(directory)).dev, "claim binding changed");
  const lib = native(), calls = lib.symbols;
  const nonce = randomUUID();
  const scratch = path.dirname(directory);
  const temporary = path.join(scratch, ".delegatus-guard-" + nonce);
  let guard = temporary, created = false, claimed = false, deleting = false;
  let fd: number | undefined, claim = "";
  try {
    fs.mkdirSync(temporary, { mode: 0o700 });
    created = true;
    checkBusyUnlink(temporary, file => calls.unlinkat(AT_FDCWD, name(file), AT_NODELETEBUSY));
    const guardIno = fs.lstatSync(temporary).ino;
    claim = path.join(scratch, `.delegatus-trash-claim-${root.dev}-${root.ino}-mac-${guardIno}-${root.mode & 0o777}-${nonce}`);
    move(calls, temporary, guardPath(claim));
    guard = guardPath(claim);
    const work = path.join(guard, "work");
    fs.mkdirSync(work, { mode: 0o700 });
    fd = fs.openSync(work, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    fs.chmodSync(guard, 0);
    let sealed = false;
    try { fs.accessSync(guard, fs.constants.X_OK); }
    catch (error) { sealed = (error as NodeJS.ErrnoException).code === "EACCES"; }
    requireProof(sealed, "reader exclusion unavailable");
    exclusive(calls, fd);
    move(calls, directory, claim);
    claimed = true;
    const pending = [claim], directories: { current: string; inode: number }[] = [];
    while (pending.length) {
      checkAttemptTempDeadline();
      const current = pending.pop()!, st = fs.lstatSync(current);
      requireProof(st.dev === root.dev && st.isDirectory() && (current !== claim || identity(st) === expected),
        "mount or directory changed");
      directories.push({ current, inode: st.ino });
      for (const entry of fs.readdirSync(current, { withFileTypes: true }))
        if (entry.isDirectory()) pending.push(path.join(current, entry.name));
    }
    const entries: { key: string; inode: number; directory: boolean; link: boolean }[] = [];
    for (const { current, inode } of directories.reverse()) {
      checkAttemptTempDeadline();
      const st = fs.lstatSync(current), bucket = String(st.ino);
      requireProof(st.dev === root.dev && st.ino === inode && st.isDirectory() && calls.mkdirat(fd, name(bucket), 0o700) === 0, "staging unavailable");
      for (const child of fs.readdirSync(current)) {
        checkAttemptTempDeadline();
        const file = path.join(current, child), item = fs.lstatSync(file), key = bucket + "/" + child;
        requireProof(child !== ".delegatus-keep" && item.dev === root.dev
          && (item.isDirectory() || item.isFile() || item.isSymbolicLink() || item.isFIFO()), "marker, special file or mount changed");
        move(calls, file, key, fd);
        entries.push({ key, inode: item.ino, directory: item.isDirectory(), link: item.isSymbolicLink() });
      }
    }
    const rootFd = fs.openSync(claim, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      requireProof(identity(fs.fstatSync(rootFd)) === expected, "claim changed");
      fs.fchmodSync(rootFd, 0);
      exclusive(calls, rootFd);
      for (const item of entries) {
        checkAttemptTempDeadline();
        const opened = calls.openat(fd, name(item.key), fs.constants.O_NONBLOCK | (item.link ? O_SYMLINK : O_NOFOLLOW_ANY));
        requireProof(opened >= 0, "vnode coverage unavailable");
        try {
          const st = fs.fstatSync(opened);
          requireProof(st.dev === root.dev && st.ino === item.inode && st.isDirectory() === item.directory, "staged identity changed");
          exclusive(calls, opened);
        } finally { fs.closeSync(opened); }
      }
      checkAttemptTempDeadline();
      for (const item of entries) {
        checkAttemptTempDeadline();
        requireProof(calls.unlinkat(fd, name(item.key), item.directory ? AT_REMOVEDIR : AT_NODELETEBUSY) === 0,
          "entry busy or guarded unlink unavailable");
        if (!deleting) { deleting = true; started(); }
      }
      exclusive(calls, rootFd);
    } finally { fs.closeSync(rootFd); }
    if (!deleting) { deleting = true; started(); }
    fs.closeSync(fd); fd = undefined;
    fs.chmodSync(guard, 0o700);
    for (const bucket of fs.readdirSync(work)) fs.rmdirSync(path.join(work, bucket));
    fs.rmdirSync(work);
    fs.rmdirSync(claim);
    fs.rmdirSync(guard);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (claimed) {
      restoreDarwinScratch(claim);
      if (!deleting) move(calls, claim, directory);
    } else if (created && fs.existsSync(guard)) {
      fs.chmodSync(guard, 0o700);
      const work = path.join(guard, "work");
      if (fs.existsSync(work)) fs.rmdirSync(work);
      fs.rmdirSync(guard);
    }
    throw error;
  } finally { lib.close(); }
}
