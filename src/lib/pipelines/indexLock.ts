import fs from "node:fs";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { performanceSpans } from "@/lib/performanceSpans";
import type { ExecOptions, ExecPort, ExecResult } from "@/lib/workflows/provision";
import { pipelineArtifactsDir } from "./store";
import type { Pipeline } from "./types";
import { readWorktreeProvenance, worktreeRegistration } from "./worktreeProvenance";

type Lane = Pick<Pipeline, "id" | "repoDir" | "worktreeDir">;
const sameInode = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const missing = (error: unknown) => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
const syncFile = promisify(fs.fsync);
const INDEX_WRITERS = new Set(["add", "am", "apply", "checkout", "checkout-index", "cherry-pick", "commit", "merge", "mv",
  "read-tree", "rebase", "reset", "restore", "revert", "rm", "stash", "switch", "update-index", "write-tree", "worktree"]);

// The Viewer only enumerates PID names asynchronously. All per-process
// reads and the lease live in one bounded child. A lease-break SIGIO thus
// cannot reach the Viewer. FD 3 pins the inode the parent verified.
const HOLDER_PROBE = String.raw`
const fs = require("node:fs"), path = require("node:path");
const { gitDir, worktree, parent, skip, writers, pids } = JSON.parse(fs.readFileSync(0, "utf8"));
const lock = fs.fstatSync(3, { bigint: true });
const within = (file, root) => file === root || file.startsWith(root + "/");
const read = file => {
  try { return fs.readFileSync(file, "utf8").split("\0").filter(Boolean); }
  catch { return []; }
};
const writer = (argv, cwd, proc) => {
  if (!/^git(?:-|$)/.test(path.basename(argv[0] || ""))) return false;
  let i = 1;
  while (argv[i]?.startsWith("-")) i += ["-C", "-c", "--config-env"].includes(argv[i]) ? 2 : 1;
  if (!writers.includes(argv[i])) return false;
  // Git can close its descriptor before it installs the index.
  const dir = read(proc + "/environ").find(arg => arg.startsWith("GIT_DIR="))?.slice(8);
  if (dir && cwd) {
    try { return fs.realpathSync(path.resolve(cwd, dir)) === gitDir; } catch {}
  }
  if (argv.includes(worktree) || argv.includes(gitDir)) return true;
  if (!cwd || !within(cwd, worktree)) return false;
  for (let at = cwd; at !== worktree; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return false;
  }
  return true;
};
function scan() {
  for (const pid of pids) {
    const proc = "/proc/" + pid;
    const argv = read(proc + "/cmdline");
    let cwd;
    try { cwd = fs.readlinkSync(proc + "/cwd"); } catch {}
    if (writer(argv, cwd, proc)) return "PID " + pid + " is running an index-writing Git command in the linked worktree";
    const unavailable = () => {
      if ((cwd && (within(cwd, worktree) || within(cwd, gitDir))) ||
          argv.some(arg => within(arg, worktree) || within(arg, gitDir))) {
        return "open-file evidence for PID " + pid + " is unavailable";
      }
    };
    let fds;
    try { fds = fs.readdirSync(proc + "/fd"); }
    catch {
      const refusal = unavailable();
      if (refusal) return refusal;
      continue;
    }
    for (const fd of fds) {
      if (Number(pid) === parent && skip.includes(Number(fd))) continue;
      const link = proc + "/fd/" + fd;
      try {
        if (!within(fs.readlinkSync(link), gitDir)) continue;
        const held = fs.statSync(link, { bigint: true });
        return "PID " + pid + " holds " + (held.dev === lock.dev && held.ino === lock.ino
          ? "index.lock" : "the worktree Git directory");
      } catch (error) {
        if (error.code === "EACCES" || error.code === "EPERM") {
          const refusal = unavailable();
          if (refusal) return refusal;
        } else if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
      }
    }
  }
  // Procfs can hide a process entirely. Linux grants a write lease only
  // with exclusive access across PID namespaces. F_SETLEASE, F_WRLCK, F_UNLCK.
  const { fcntl } = require("bun:ffi").dlopen("libc.so.6", {
    fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
  }).symbols;
  if (fcntl(3, 1024, 1) !== 0 || fcntl(3, 1024, 2) !== 0)
    return "the kernel could not exclude an open index.lock in another scope or container";
  return "clear";
}
process.stdout.write(scan());
`;

async function indexLockHolder(gitDir: string, worktree: string, pin: number, deadline: number,
  signal?: AbortSignal, directoryFd?: number): Promise<string | null> {
  const pids = (await fs.promises.readdir("/proc")).filter(name => /^\d+$/.test(name));
  const timeout = Math.ceil(deadline - performance.now());
  if (!pids.includes(String(process.pid)) || timeout <= 0 || signal?.aborted) throw new Error("holder scan interrupted");
  const child = spawn(process.execPath, ["-e", HOLDER_PROBE], {
    cwd: "/", env: { NODE_ENV: "production" }, stdio: ["pipe", "pipe", "ignore", pin], signal, timeout, killSignal: "SIGKILL",
  });
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout!.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.once("error", reject);
    child.stdin!.once("error", reject);
    child.once("close", code => {
      if (code !== 0 || !output || signal?.aborted) reject(new Error("holder scan interrupted"));
      else resolve(output === "clear" ? null : output);
    });
    child.stdin!.end(JSON.stringify({ gitDir, worktree, parent: process.pid,
      skip: [pin, directoryFd], writers: [...INDEX_WRITERS], pids }));
  });
}

/** Accept the command's EEXIST diagnostic for an absolute index.lock path. */
function refusedIndexLock(result: ExecResult): string | undefined {
  if (result.code === 0 || result.code === null) return;
  const lock = /^(?:fatal|error): [Uu]nable to create '([^\n]+)': File exists\./.exec(result.stderr)?.[1];
  if (lock && path.isAbsolute(lock) && path.basename(lock) === "index.lock") return lock;
}

function unchangedLock(file: string, expected: fs.BigIntStats): boolean {
  const actual = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return !!actual && sameInode(actual, expected) && actual.ctimeNs === expected.ctimeNs
    && actual.mtimeNs === expected.mtimeNs && actual.size === expected.size && actual.nlink === expected.nlink;
}

/** Linux has no unlink-if-inode. Move the name to a fresh private one, which
    is atomic, and check what moved. A file that is not the expected one goes
    back under its name with link, which refuses an occupied destination; if
    that fails it stays under the private name. Nothing unexpected is removed. */
type Claim = { claimed: true; aside: string } | { claimed: false; preserved: string | null };
function claimName(file: string, kind: "fence" | "discard", matches: (actual: fs.BigIntStats) => boolean): Claim {
  const aside = path.join(path.dirname(file), `.delegatus-index-lock-${kind}-${process.pid}-${crypto.randomUUID()}`);
  try { fs.renameSync(file, aside); }
  catch (error) {
    if (missing(error)) return { claimed: false, preserved: null };
    throw error;
  }
  const taken = fs.lstatSync(aside, { bigint: true, throwIfNoEntry: false });
  if (taken && matches(taken)) return { claimed: true, aside };
  try { fs.linkSync(aside, file); }
  catch { return { claimed: false, preserved: aside }; }
  const back = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const returned = !!back && !!taken && sameInode(back, taken);
  if (returned) fs.unlinkSync(aside);
  return { claimed: false, preserved: returned ? file : aside };
}

// rename and link change ctime, so a moved name keeps only these fields.
const movedFrom = (expected: fs.BigIntStats) => (actual: fs.BigIntStats) => actual.isFile() && sameInode(actual, expected)
  && actual.mtimeNs === expected.mtimeNs && actual.size === expected.size && actual.nlink === expected.nlink;

// A Git writer can claim the name as soon as our fence is gone. link fails
// atomically on an occupied destination, leaving the quarantine for inspection.
function restoreQuarantine(quarantine: string, lock: string, expected: fs.BigIntStats): boolean {
  if (!unchangedLock(quarantine, expected)) return false;
  try { fs.linkSync(quarantine, lock); }
  catch { return false; }
  // Creating the link changes ctime and the link count on the original inode.
  const restored = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
  if (!restored || !sameInode(restored, expected) || !unchangedLock(quarantine, restored)) return false;
  const extra = claimName(quarantine, "discard", movedFrom(restored));
  if (!extra.claimed) return false;
  fs.unlinkSync(extra.aside);
  return true;
}

function reconcileRecoveryJournal(gitDir: string, journalPath: string, operation: string, authorized: () => boolean): string | null {
  if (!fs.existsSync(journalPath)) return null;
  let entries: Array<Record<string, unknown>>;
  try {
    entries = fs.readFileSync(journalPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  } catch { return "index.lock recovery journal could not be read; preserve the lock"; }
  const completed = new Set(entries.filter(row => row.detail !== "index.lock removal intent")
    .map(row => `${row.quarantine}:${row.dev}:${row.ino}`));
  const unresolved = entries.filter(row => row.detail === "index.lock removal intent" && typeof row.quarantine === "string"
    && typeof row.dev === "string" && typeof row.ino === "string"
    && !completed.has(`${row.quarantine}:${row.dev}:${row.ino}`));
  if (!unresolved.length) return null;
  const journal = fs.openSync(journalPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  try {
    for (const intent of unresolved) {
      if (!authorized()) return "index.lock recovery was superseded; preserve the lock";
      if (!/^\.delegatus-index-lock-recovery-[0-9]+-[0-9a-f-]{36}$/.test(intent.quarantine as string)) {
        return "index.lock recovery journal contains an invalid quarantine name; preserve the lock";
      }
      const quarantine = path.join(gitDir, intent.quarantine as string);
      const lock = path.join(gitDir, "index.lock");
      let detail: string;
      const held = fs.lstatSync(quarantine, { bigint: true, throwIfNoEntry: false });
      if (held) {
        if (!held.isFile() || String(held.dev) !== intent.dev || String(held.ino) !== intent.ino) {
          return "an interrupted index.lock recovery quarantine no longer matches its journal; preserve it for inspection";
        }
        if (!restoreQuarantine(quarantine, lock, held)) {
          return "index.lock recovery could not restore the interrupted quarantine; preserve both paths and inspect the worktree";
        }
        detail = "restored interrupted index.lock recovery";
      } else {
        const current = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
        detail = current && String(current.dev) === intent.dev && String(current.ino) === intent.ino
          ? "reconciled interrupted recovery; original lock remains"
          : "reconciled interrupted recovery; original lock removal completed";
      }
      fs.writeFileSync(journal, JSON.stringify({ at: new Date().toISOString(), operation, detail,
        quarantine: intent.quarantine, dev: intent.dev, ino: intent.ino }) + "\n");
      fs.fsyncSync(journal);
    }
    return null;
  } catch { return "interrupted index.lock recovery could not be reconciled; preserve the lock"; }
  finally { fs.closeSync(journal); }
}

/** The linked registration, its creation record and Git's effective index
    path must agree. Recheck the original inode after the asynchronous probe. */
export async function recoverLaneIndexLock(lane: Lane, lock: string, exec: ExecPort, operation: string,
  env?: Partial<NodeJS.ProcessEnv>, options?: ExecOptions, remove = true, authorize?: () => boolean): Promise<string | null> {
  const refused = "index.lock recovery refused because this lane's worktree ownership could not be verified";
  const fenced = exec.authoritySignal?.();
  const authority = fenced && options?.signal ? AbortSignal.any([fenced, options.signal]) : fenced ?? options?.signal;
  let pin: number | undefined;
  try {
    const worktree = fs.realpathSync(lane.worktreeDir);
    const registration = worktreeRegistration(worktree);
    if (!registration) return refused;
    const gitDir = fs.realpathSync(registration.admin);
    if (path.join(gitDir, "index.lock") !== path.join(fs.realpathSync(path.dirname(lock)), path.basename(lock))) return refused;
    const directory = fs.lstatSync(gitDir, { bigint: true });
    if (!directory.isDirectory()) return refused;
    const index = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (!index?.isFile() || index.nlink !== BigInt(1)) return "index.lock changed before recovery; retry with fresh evidence";
    const uid = process.geteuid?.();
    if (uid !== undefined && (index.uid !== BigInt(uid) || directory.uid !== BigInt(uid))) return refused;
    if (process.platform !== "linux") return "index.lock recovery blocked: open-file evidence is unavailable on this platform";
    // Pin the original inode across every await, including the Git probes.
    pin = fs.openSync(lock, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!sameInode(index, fs.fstatSync(pin, { bigint: true }))) return "index.lock changed during recovery";
    const probe = { ...options, signal: authority, stdoutEncoding: "utf8" as const, timeoutMs: Math.min(options?.timeoutMs ?? 5_000, 5_000) };
    const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], lane.repoDir, undefined, probe);
    if (common.code !== 0 || !path.isAbsolute(common.stdout.trim())) return refused;
    const commonDir = fs.realpathSync(common.stdout.trim());
    const ownsRegistration = () => {
      const current = worktreeRegistration(worktree);
      if (!current || fs.realpathSync(current.admin) !== gitDir || fs.realpathSync(lane.worktreeDir) !== worktree
        || !sameInode(directory, fs.lstatSync(gitDir, { bigint: true }))) return false;
      if (fs.realpathSync(path.dirname(gitDir)) !== path.join(commonDir, "worktrees")) return false;
      if (authorize) return authorize();
      const owner = readWorktreeProvenance(worktree, { commonDir });
      return owner?.creator === "pipeline" && owner.id === lane.id;
    };
    if (!ownsRegistration()) return refused;
    const artifacts = pipelineArtifactsDir(lane.id);
    if (remove) await fs.promises.mkdir(artifacts, { recursive: true, mode: 0o700 });
    if (remove) {
      const reconciliation = reconcileRecoveryJournal(gitDir, path.join(artifacts, "git-recovery.ndjson"), operation,
        () => !authority?.aborted && ownsRegistration());
      if (reconciliation) return reconciliation;
    }
    const location = await exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index"], lane.worktreeDir, env, probe);
    const [topLevel, effectiveIndex] = location.stdout.trimEnd().split("\n");
    if (location.code !== 0 || !topLevel || `${effectiveIndex}.lock` !== lock || fs.realpathSync(topLevel) !== worktree) return refused;
    // Leave the lock in place when a holder is already visible.
    if (!unchangedLock(lock, index)) return "index.lock changed during recovery; retry with fresh evidence";
    const deadline = performance.now() + 5_000;
    const fd = pin;
    const scan = (directoryFd?: number) => performanceSpans.wait("proc.scan",
      () => indexLockHolder(gitDir, worktree, fd, deadline, authority, directoryFd));
    const holder = await scan();
    if (holder) return `index.lock recovery blocked: ${holder}`;
    if (!remove) return "index.lock blocked the Git retry; inspect the worktree before retrying the stage";
    if (authority?.aborted || !ownsRegistration()) return refused;
    const dirFd = fs.openSync(gitDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (!sameInode(directory, fs.fstatSync(dirFd, { bigint: true }))) return refused;
      const anchored = `/proc/self/fd/${dirFd}/index.lock`;
      const journalPath = path.join(artifacts, "git-recovery.ndjson");
      const journal = fs.openSync(journalPath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
      try {
        // Durably record intent before changing the Git lock name. The rename
        // closes the pathname to new openers; scan the quarantined inode after
        // the move so a writer arriving at the former scan boundary is seen.
        if (!unchangedLock(anchored, index)) {
          return "index.lock changed during recovery; retry with fresh evidence";
        }
        if (authority?.aborted || !ownsRegistration()) return refused;
        const quarantineName = `.delegatus-index-lock-recovery-${process.pid}-${crypto.randomUUID()}`;
        const intent = { at: new Date().toISOString(), operation, detail: "index.lock removal intent", quarantine: quarantineName,
          dev: String(index.dev), ino: String(index.ino) };
        fs.writeFileSync(journal, JSON.stringify(intent) + "\n");
        await syncFile(journal);
        if (authority?.aborted || !ownsRegistration()) return refused;
        if (!unchangedLock(anchored, index)) return "index.lock changed during recovery; retry with fresh evidence";
        const quarantined = `/proc/self/fd/${dirFd}/${quarantineName}`;
        const unresolved = `index.lock recovery left an unresolved quarantine ${quarantineName}; inspect both paths`;
        const movedLock = () => {
          const moved = fs.lstatSync(quarantined, { bigint: true, throwIfNoEntry: false });
          // rename changes ctime. Keep the new value for the second scan.
          return moved && sameInode(index, moved) && moved.mtimeNs === index.mtimeNs
            && moved.size === index.size && moved.nlink === index.nlink ? moved : null;
        };
        // The last lstat and rename are separate syscalls. Restore a writer
        // that won between them before installing any fence of our own.
        fs.renameSync(anchored, quarantined);
        const moved = movedLock();
        if (!moved) {
          const unexpected = fs.lstatSync(quarantined, { bigint: true, throwIfNoEntry: false });
          if (unexpected?.isFile() && restoreQuarantine(quarantined, anchored, unexpected)) {
            return "index.lock changed during quarantine; the competing claim was restored";
          }
          return unresolved;
        }
        // Reclaim Git's conventional exclusion name before rescanning the
        // quarantined inode. A concurrent writer either won the tiny rename
        // window (and makes O_EXCL fail) or sees this fence and cannot write.
        let fenceFd: number;
        try { fenceFd = fs.openSync(anchored, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
        catch (error) {
          if (!restoreQuarantine(quarantined, anchored, moved)) return unresolved;
          return `index.lock recovery could not establish the Git writer fence: ${(error as NodeJS.ErrnoException).code ?? "error"}`;
        }
        let fenceIdentity: fs.BigIntStats;
        try { fenceIdentity = fs.fstatSync(fenceFd, { bigint: true }); }
        finally { fs.closeSync(fenceFd); }
        // Only the fence this recovery created may leave index.lock. A file
        // renamed over it, even between a check and the removal, stays.
        const releaseFence = () => {
          if (!unchangedLock(anchored, fenceIdentity)) return false;
          const fence = claimName(anchored, "fence", movedFrom(fenceIdentity));
          if (!fence.claimed) return false;
          fs.unlinkSync(fence.aside);
          return true;
        };
        let refusal: string | null = null;
        try {
          const movedHolder = await scan(dirFd);
          if (movedHolder) refusal = `index.lock recovery blocked: ${movedHolder}`;
          else if (authority?.aborted || !ownsRegistration()) refusal = refused;
        } catch {
          refusal = "index.lock recovery could not verify or record the worktree lock state";
        }
        // Both names can change during the scan, including on cancellation.
        // Keep the unresolved intent and both paths intact on a conflict.
        if (refusal) {
          if (!unchangedLock(quarantined, moved) || !releaseFence() || !restoreQuarantine(quarantined, anchored, moved)) {
            return `${refusal}; ${unresolved}`;
          }
          return refusal;
        }
        // The scan was asynchronous: remove only the inode it inspected, with
        // the metadata it had after the rename. A substituted file stays.
        if (!unchangedLock(anchored, fenceIdentity) || !unchangedLock(quarantined, moved)) return unresolved;
        const stale = claimName(quarantined, "discard", movedFrom(moved));
        if (!stale.claimed) {
          return stale.preserved
            ? `${unresolved}; an unexpected file replaced the quarantine and is preserved as ${path.basename(stale.preserved)}`
            : `${unresolved}; the quarantine disappeared before removal`;
        }
        let released: boolean;
        try {
          fs.unlinkSync(stale.aside);
          fs.writeFileSync(journal, JSON.stringify({ at: new Date().toISOString(), operation, detail: "removed stale index.lock",
            quarantine: quarantineName, dev: String(index.dev), ino: String(index.ino) }) + "\n");
          await syncFile(journal);
        } finally { released = releaseFence(); }
        if (!released) return "index.lock changed while recording removal; inspect the worktree before retrying";
      } finally { fs.closeSync(journal); }
    } finally { fs.closeSync(dirFd); }
    return null;
  } catch {
    return "index.lock recovery could not verify or record the worktree lock state";
  } finally { if (pin !== undefined) fs.closeSync(pin); }
}

/** Retry the exact failed command once. Use the same executor so the lane's
    existing authority checks, cancellation and inherited fence still apply. */
export function withLaneIndexLockRecovery(lane: Lane, exec: ExecPort, authorize?: () => boolean): ExecPort {
  const recover: ExecPort = async (command, args, cwd, env, options) => {
    if (command !== "git" || !INDEX_WRITERS.has(args[0]!) || env?.GIT_INDEX_FILE
      || path.resolve(cwd) !== path.resolve(lane.worktreeDir)) return exec(command, args, cwd, env, options);
    const result = await exec(command, args, cwd, env, options);
    const lock = refusedIndexLock(result);
    if (!lock) return result;
    const refusal = await recoverLaneIndexLock(lane, lock, exec, args[0]!, env, options, true, authorize);
    if (refusal) return { ...result, stderr: refusal };
    const retry = await exec(command, args, cwd, env, options);
    const next = refusedIndexLock(retry);
    if (!next) return retry;
    const detail = await recoverLaneIndexLock(lane, next, exec, args[0]!, env, options, false, authorize);
    return { ...retry, stderr: detail ?? retry.stderr };
  };
  recover.authoritySignal = exec.authoritySignal;
  return recover;
}
