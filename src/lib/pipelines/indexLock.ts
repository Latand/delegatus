import fs from "node:fs";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { tryLockFenceExclusive } from "@/runtime-host/fenceLock";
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
const { gitDir, worktree, parent, skip, writers, pids, mount, hostPids } = JSON.parse(fs.readFileSync(0, "utf8"));
const lock = fs.fstatSync(3, { bigint: true });
const within = (file, root) => file === root || file.startsWith(root + "/");
const read = file => {
  try { return fs.readFileSync(file, "utf8").split("\0").filter(Boolean); }
  catch { return null; }
};
// Git can close index.lock before running hooks or an editor. The kernel
// lease below cannot detect that interval. Only rule a writer out using
// paths we can interpret in this mount namespace.
function writer(argv, cwd, proc) {
  const name = path.basename(argv[0] || "");
  if (!/^git(?:-|$)/.test(name)) return;
  let i = 1, dir, tree;
  while (argv[i]?.startsWith("-")) {
    const option = argv[i++].split("=")[0];
    const value = argv[i-1].includes("=") ? argv[i-1].slice(option.length + 1)
      : ["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source"].includes(option)
        ? argv[i++] : undefined;
    if (option === "--git-dir") dir = value;
    if (option === "--work-tree") tree = value;
  }
  if (!writers.includes(name === "git" ? argv[i] : name.slice(4))) return;
  const env = read(proc + "/environ");
  if (!cwd || !env) return "cannot exclude a Git writer with unreadable cwd or environment";
  try {
    if (fs.readlinkSync(proc + "/ns/mnt") !== mount) return "cannot exclude a Git writer in another mount namespace";
  } catch { return "cannot verify the Git writer's mount namespace"; }
  const variable = key => env.find(arg => arg.startsWith(key + "="))?.slice(key.length + 1);
  dir ??= variable("GIT_DIR");
  tree ??= variable("GIT_WORK_TREE");
  const index = variable("GIT_INDEX_FILE");
  const busy = "is running an index-writing Git command in the linked worktree";
  try {
    if (index && fs.realpathSync(path.dirname(path.resolve(cwd, index))) === gitDir) return busy;
    if (dir && fs.realpathSync(path.resolve(cwd, dir)) === gitDir) return busy;
    if (tree && fs.realpathSync(path.resolve(cwd, tree)) === worktree) return busy;
    if (argv.includes(worktree) || argv.includes(gitDir) || within(cwd, gitDir)) return busy;
    if (!within(cwd, worktree)) {
      const here = fs.statSync(cwd, { bigint: true });
      const root = fs.statSync(worktree, { bigint: true });
      if (here.dev === root.dev && here.ino === root.ino) return busy;
      return;
    }
  } catch { return "cannot resolve the Git writer's repository"; }
  for (let at = cwd; at !== worktree; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return;
  }
  return busy;
}
function scan() {
  // Re-enumerate in the probe. An omitted writer can still own the name
  // with no descriptor. A private PID namespace or hidepid view cannot
  // provide negative evidence about writers outside it.
  const snapshot = new Set(pids);
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const proc = "/proc/" + pid;
    const argv = read(proc + "/cmdline");
    if (!argv) {
      if (fs.existsSync(proc)) return "PID " + pid + " has an unreadable command line";
      continue;
    }
    let cwd;
    try { cwd = fs.readlinkSync(proc + "/cwd"); } catch {}
    const reason = writer(argv, cwd, proc);
    if (reason) return "PID " + pid + " " + reason;
    if (!snapshot.has(pid)) continue;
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
  if (!hostPids || fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")
      .some(line => line.includes(" /proc ") && /\bhidepid=(?!0\b|off\b)/.test(line)))
    return "incomplete PID view; cannot exclude a Git writer in another scope or container";
  return "clear";
}
process.stdout.write(scan());
`;

async function indexLockHolder(gitDir: string, worktree: string, pin: number, deadline: number,
  signal?: AbortSignal, directoryFd?: number): Promise<string | null> {
  const pids = (await fs.promises.readdir("/proc")).filter(name => /^\d+$/.test(name));
  const timeout = Math.ceil(deadline - performance.now());
  if (!pids.includes(String(process.pid)) || timeout <= 0 || signal?.aborted) throw new Error("holder scan interrupted");
  const mount = fs.readlinkSync("/proc/self/ns/mnt");
  // Linux reserves this inode for the initial PID namespace (PROC_PID_INIT_INO).
  const hostPids = fs.readlinkSync("/proc/self/ns/pid") === "pid:[4026531836]";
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
      skip: [pin, directoryFd], writers: [...INDEX_WRITERS], pids, mount, hostPids }));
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
function claimName(file: string, kind: "fence" | "discard", matches: (actual: fs.BigIntStats) => boolean,
  aside = path.join(path.dirname(file), `.delegatus-index-lock-${kind}-${process.pid}-${crypto.randomUUID()}`)): Claim {
  if (fs.existsSync(aside)) return { claimed: false, preserved: aside };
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

// One recovery at a time holds the journal flock. Its last line is either
// the only pending intent or a completed outcome. All private names derive
// from that intent, even across a kill between a rename and its unlink.
function pendingRecovery(journal: number, directory: string) {
  const size = fs.fstatSync(journal).size;
  if (!size) return;
  const tail = Buffer.alloc(Math.min(size, 4096));
  if (fs.readSync(journal, tail, 0, tail.length, size - tail.length) !== tail.length)
    throw new Error("short recovery journal read");
  const row = JSON.parse(tail.toString().trimEnd().split("\n").at(-1)!);
  if (row.detail !== "index.lock removal intent") return;
  if (typeof row.quarantine !== "string" || !/^\.delegatus-index-lock-recovery-\d+-[0-9a-f-]{36}$/.test(row.quarantine))
    throw new Error("invalid recovery name");
  const names = privateNames(directory, row.quarantine);
  const files = Object.values(names).flatMap(file => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isFile() || String(stat.dev) !== row.dev || String(stat.ino) !== row.ino ||
      String(stat.mtimeNs) !== row.mtimeNs || String(stat.size) !== row.size) throw new Error("changed quarantine");
    return [{ file, stat }];
  });
  if (files.length > 1) throw new Error("ambiguous quarantine");
  return { row, names, remaining: files[0] };
}

function privateNames(directory: string, quarantine: string) {
  return {
    quarantine: path.join(directory, quarantine),
    discard: path.join(directory, quarantine.replace("-recovery-", "-discard-")),
    fence: path.join(directory, quarantine.replace("-recovery-", "-fence-")),
  };
}

function journalFile(lane: Lane) {
  return path.join(pipelineArtifactsDir(lane.id), "git-recovery.ndjson");
}

/** The linked registration, its creation record and Git's effective index
    path must agree. Recheck the original inode after the asynchronous probe. */
export async function recoverLaneIndexLock(lane: Lane, lock: string, exec: ExecPort, operation: string,
  env?: Partial<NodeJS.ProcessEnv>, options?: ExecOptions, remove = true, authorize?: () => boolean, restoreOnly = false): Promise<string | null> {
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
    let index = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    const uid = process.geteuid?.();
    if (uid !== undefined && directory.uid !== BigInt(uid)) return refused;
    if (process.platform !== "linux") return "index.lock recovery blocked: open-file evidence is unavailable on this platform";
    if (index) {
      if (restoreOnly) return null;
      if (!index.isFile() || index.nlink > BigInt(2) || (uid !== undefined && index.uid !== BigInt(uid))) return refused;
      // Pin the original inode across every await, including the Git probes.
      pin = fs.openSync(lock, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      if (!sameInode(index, fs.fstatSync(pin, { bigint: true }))) return "index.lock changed during recovery";
    } else if (!restoreOnly) return "index.lock changed before recovery; retry with fresh evidence";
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
    const location = await exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index"], lane.worktreeDir, env, probe);
    const [topLevel, effectiveIndex] = location.stdout.trimEnd().split("\n");
    if (location.code !== 0 || !topLevel || `${effectiveIndex}.lock` !== lock || fs.realpathSync(topLevel) !== worktree) return refused;
    const deadline = performance.now() + 5_000;
    const fd = pin;
    const scan = (directoryFd?: number) => performanceSpans.wait("proc.scan",
      () => indexLockHolder(gitDir, worktree, fd!, deadline, authority, directoryFd));
    if (index) {
      if (!unchangedLock(lock, index)) return "index.lock changed during recovery; retry with fresh evidence";
      const holder = await scan().catch(() => "the holder scan could not complete");
      if (holder) return `index.lock recovery blocked: ${holder}`;
      if (!remove) return "index.lock blocked the Git retry; inspect the worktree before retrying the stage";
      await fs.promises.mkdir(pipelineArtifactsDir(lane.id), { recursive: true, mode: 0o700 });
    }
    if (authority?.aborted || !ownsRegistration()) return refused;
    const dirFd = fs.openSync(gitDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (!sameInode(directory, fs.fstatSync(dirFd, { bigint: true }))) return refused;
      const anchored = `/proc/self/fd/${dirFd}/index.lock`;
      const journalPath = journalFile(lane);
      const journal = fs.openSync(journalPath,
        fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
      try {
        // Closing the descriptor releases the nonblocking flock, even on SIGKILL.
        if (!tryLockFenceExclusive({ filename: journalPath, fd: journal })) return "index.lock recovery blocked: another recovery is active";
        const directoryPath = path.dirname(anchored);
        const pending = pendingRecovery(journal, directoryPath);
        const previous = pending?.remaining;
        if (!index) {
          // A kill in a rename gap left Git's name vacant. Restore exclusion
          // without replacing anything. Only a subsequent EEXIST can trigger
          // a holder scan or authorize removal.
          if (!previous) return null;
          if (previous.stat.nlink !== BigInt(1) || previous.stat.uid !== directory.uid
            || authority?.aborted || !ownsRegistration() || !unchangedLock(previous.file, previous.stat)) return refused;
          fs.linkSync(previous.file, anchored);
          return null;
        }
        if (!unchangedLock(anchored, index)) return "index.lock changed during recovery; retry with fresh evidence";
        if (previous) {
          if (!sameInode(previous.stat, index) || index.nlink !== BigInt(2))
            return "index.lock recovery blocked: interrupted recovery found a competing lock; preserve both paths";
          // Both names pinned the same inode through the holder proof. Drop
          // just the extra name. A kill here leaves a normal single lock.
          const aside = previous.file === pending.names.discard ? pending.names.fence : pending.names.discard;
          const extra = claimName(previous.file, "discard", movedFrom(index), aside);
          if (!extra.claimed) return refused;
          fs.unlinkSync(extra.aside);
          index = fs.fstatSync(fd!, { bigint: true });
        }
        if (index.nlink !== BigInt(1)) return refused;
        if (pending) {
          fs.writeFileSync(journal, JSON.stringify({ ...pending.row, at: new Date().toISOString(), operation,
            detail: previous ? "restored interrupted index.lock recovery" : "reconciled interrupted recovery; original lock removal completed" }) + "\n");
          await syncFile(journal);
        }
        if (authority?.aborted || !ownsRegistration()) return refused;
        if (!unchangedLock(anchored, index)) return "index.lock changed during recovery; retry with fresh evidence";
        const quarantineName = `.delegatus-index-lock-recovery-${process.pid}-${crypto.randomUUID()}`;
        const intent = { at: new Date().toISOString(), operation, detail: "index.lock removal intent", quarantine: quarantineName,
          dev: String(index.dev), ino: String(index.ino), mtimeNs: String(index.mtimeNs), size: String(index.size) };
        fs.writeFileSync(journal, JSON.stringify(intent) + "\n");
        await syncFile(journal);
        if (authority?.aborted || !ownsRegistration()) return refused;
        if (!unchangedLock(anchored, index)) return "index.lock changed during recovery; retry with fresh evidence";
        const { quarantine: quarantined, discard, fence } = privateNames(directoryPath, quarantineName);
        const unresolved = `index.lock recovery left an unresolved quarantine ${quarantineName}; inspect both paths`;
        fs.renameSync(anchored, quarantined);
        const moved = fs.lstatSync(quarantined, { bigint: true, throwIfNoEntry: false });
        if (!moved || !movedFrom(index)(moved)) {
          if (moved?.isFile() && restoreQuarantine(quarantined, anchored, moved))
            return "index.lock changed during quarantine; the competing claim was restored";
          return unresolved;
        }
        // A hard link is an exclusive create. The fence and the quarantine
        // now have the same journaled identity, including after a crash.
        try { fs.linkSync(quarantined, anchored); }
        catch { return unresolved; }
        const linked = fs.fstatSync(fd!, { bigint: true });
        if (linked.nlink !== BigInt(2) || linked.mtimeNs !== moved.mtimeNs || linked.size !== moved.size
          || !unchangedLock(anchored, linked) || !unchangedLock(quarantined, linked)) return unresolved;
        let refusal: string | null = null;
        try {
          const movedHolder = await scan(dirFd);
          if (movedHolder) refusal = `index.lock recovery blocked: ${movedHolder}`;
          else if (authority?.aborted || !ownsRegistration()) refusal = refused;
        } catch {
          refusal = "index.lock recovery blocked: the second holder scan could not complete";
        }
        // A refusal leaves the original inode at Git's name. Any change
        // to either path leaves the journal open for reconciliation.
        if (!unchangedLock(anchored, linked) || !unchangedLock(quarantined, linked))
          return refusal ? `${refusal}; ${unresolved}` : unresolved;
        const stale = claimName(quarantined, "discard", movedFrom(linked), discard);
        if (!stale.claimed) return unresolved;
        fs.unlinkSync(stale.aside);
        if (refusal) return refusal;
        const single = fs.fstatSync(fd!, { bigint: true });
        if (single.nlink !== BigInt(1) || single.mtimeNs !== linked.mtimeNs || single.size !== linked.size
          || !unchangedLock(anchored, single)) return unresolved;
        const released = claimName(anchored, "fence", movedFrom(single), fence);
        if (!released.claimed) return unresolved;
        fs.unlinkSync(released.aside);
        if (fs.existsSync(anchored)) return "index.lock changed at fence release; preserve the competing claim";
        fs.writeFileSync(journal, JSON.stringify({ ...intent, at: new Date().toISOString(), detail: "removed stale index.lock" }) + "\n");
        await syncFile(journal);
      } finally { fs.closeSync(journal); }
    } finally { fs.closeSync(dirFd); }
    return null;
  } catch {
    return "index.lock recovery could not verify or record the worktree lock state";
  } finally { if (pin !== undefined) fs.closeSync(pin); }
}

function lockFailure(result: ExecResult, stderr: string): ExecResult {
  // A hook can print arbitrary text. Only the recovery itself can grant
  // an automatic retry of a commit that otherwise spends a repair attempt.
  const wait = /^index\.lock (?:recovery blocked:|changed |blocked the Git retry)/.test(stderr);
  return { ...result, stderr, ...(wait ? { indexLockWait: true } : {}) };
}

/** Retry the exact failed command once. Use the same executor so the lane's
    existing authority checks, cancellation and inherited fence still apply. */
export function withLaneIndexLockRecovery(lane: Lane, exec: ExecPort, authorize?: () => boolean): ExecPort {
  const recover: ExecPort = async (command, args, cwd, env, options) => {
    if (command !== "git" || !INDEX_WRITERS.has(args[0]!) || env?.GIT_INDEX_FILE
      || path.resolve(cwd) !== path.resolve(lane.worktreeDir)) return exec(command, args, cwd, env, options);
    env = { ...env, LC_ALL: "C" };
    if (process.platform === "linux" && fs.existsSync(journalFile(lane))) {
      const registration = worktreeRegistration(cwd);
      const pathToLock = registration && path.join(registration.admin, "index.lock");
      if (pathToLock && !fs.existsSync(pathToLock)) {
        let journal: number | undefined;
        try {
          journal = fs.openSync(journalFile(lane), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          if (pendingRecovery(journal, path.dirname(pathToLock))?.remaining) {
            const error = await recoverLaneIndexLock(lane, pathToLock, exec, args[0]!, env, options, true, authorize, true);
            if (error) return lockFailure({ code: 128, stdout: "", stderr: "" }, error);
          }
        } catch { return { code: 128, stdout: "", stderr: "index.lock recovery journal could not be verified" }; }
        finally { if (journal !== undefined) fs.closeSync(journal); }
      }
    }
    const result = await exec(command, args, cwd, env, options);
    const lock = refusedIndexLock(result);
    if (!lock) return result;
    const refusal = await recoverLaneIndexLock(lane, lock, exec, args[0]!, env, options, true, authorize);
    if (refusal) return lockFailure(result, refusal);
    const retry = await exec(command, args, cwd, env, options);
    const next = refusedIndexLock(retry);
    if (!next) return retry;
    const detail = await recoverLaneIndexLock(lane, next, exec, args[0]!, env, options, false, authorize);
    return detail ? lockFailure(retry, detail) : retry;
  };
  recover.authoritySignal = exec.authoritySignal;
  return recover;
}
