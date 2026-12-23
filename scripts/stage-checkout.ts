#!/usr/bin/env bun
/**
 * Lends a checkout of a commit, so a stage needs no copy of its own.
 *
 *   bun scripts/stage-checkout.ts COMMIT          print a clean checkout of COMMIT, shared by
 *                                                 every stage on this machine; only read it
 *   bun scripts/stage-checkout.ts --edit COMMIT   print a private checkout to edit; it is scratch,
 *                                                 so nothing in it outlives the stage
 *   bun scripts/stage-checkout.ts --release [PATH]  give back PATH, or everything this stage holds
 *   bun scripts/stage-checkout.ts --job [COMMIT] -- dg-run [OPTIONS] -- COMMAND...
 *                                                 run a dg-run job on a frozen source: the working
 *                                                 tree as it is now, or COMMIT
 *
 * Run it inside any checkout of the repository. Checkouts are detached, locked
 * worktrees under the repository's Git directory. A SQLite file beside them
 * records who holds which one. Every operation runs inside one of its write
 * transactions: the kernel drops that lock with the process, so a killed
 * holder never blocks the next stage.
 *
 * A stage holds a checkout until it releases it or its host ends (the
 * controller calls `--release-holder`), and at the latest until its scratch
 * root is gone. Neither age nor a lost connection ends the lease of a stage
 * that still runs. Outside a stage a lease ends after a day. A checkout nobody
 * holds is removed by the operation that finds it so.
 *
 * Nothing stops a program from writing into a shared checkout, and a write in
 * place reaches the job sources linked to it. Such a checkout is never handed
 * out again, giving it back reports the change, and a job whose source changed
 * ends without a verdict.
 *
 * dg-run hashes the source before it queues and reads it again when a slot
 * opens, so the source must not change in between. A job's source holds hard
 * links to the shared checkout of the branch point and its own copy only of
 * the files that differ, a few megabytes in all. Jobs on the same content use
 * one source. It is removed when the last of them ends, whatever the outcome;
 * after a kill, the next operation removes it. Only dg-run may run in it,
 * since a write would reach every checkout that shares the file.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { CHECKOUTS_DIRECTORY, HELD_CHECKOUTS_FILE } from "../src/lib/checkouts/stageCheckouts";
import { cpuOwnerIdentity, cpuOwnerStatus } from "../src/lib/runtime/signalSandboxContext";

export const LEASE_MS = 24 * 60 * 60_000;
/** A directory without a record is a creation that was killed. Its Git child
 * can outlive it for a moment, so it is left alone for this long. */
export const UNRECORDED_MS = 10 * 60_000;
const LOCK_WAIT_MS = 5 * 60_000;
const NAME = /^(?:shared|edit|job)-[0-9a-f]{12}-[0-9a-f]{8}$/;
const STAGE_ROOT = /^(.*[\\/]llv-(?:read-only-)?stage-[A-Za-z0-9]{6})(?:[\\/]|$)/;
const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];

/** How long the controller's release waits for a stage's last processes. */
const ENDING_MS = 60_000;

type Row = { path: string; oid: string; mode: "shared" | "edit" | "job" };
/** A job's lease names its process instead of a directory. */
const JOB_HOLDER = "job:";
/** dg-run's own refusal when a file's ctime moved while it hashed it. Linking
 * or unlinking a file elsewhere moves it too, with the content unchanged. */
const SOURCE_TOUCHED = "source changed during snapshot";
/** dg-run's own exit code for a job that has no verdict. */
const NO_VERDICT = 125;
/** Many jobs starting together touch each other's files for about a minute. */
const SNAPSHOT_RETRY_MS = 5 * 60_000;

function run(cwd: string, args: string[], options: { env?: Record<string, string>; input?: string } = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  // A new hard link moves a file's ctime, which is no change to its content.
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.trustctime=false", "-C", cwd, ...args],
    { encoding: "utf8", env: { ...env, ...options.env }, input: options.input, maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() || result.error?.message || `exit ${result.status ?? result.signal}` };
}
const git = (cwd: string, ...args: string[]) => run(cwd, args);
function required(cwd: string, args: string[], options?: Parameters<typeof run>[2]): string {
  const result = run(cwd, args, options);
  if (!result.ok) throw new Error(`git ${args[0]} failed: ${result.err.split("\n").at(-1)}`);
  return result.out;
}
const must = (cwd: string, ...args: string[]) => required(cwd, args);
const commonDirectory = (cwd: string) => fs.realpathSync(must(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
const within = (file: string, directory: string) => file === directory || file.startsWith(directory + path.sep);

/** The stage's scratch root, or the caller's own checkout outside a stage. */
function holderOf(cwd: string, env: NodeJS.ProcessEnv): { id: string; stage: boolean } {
  for (const candidate of [env.LLV_ATTEMPT_TIMING_ROOT, env.TMPDIR]) {
    const root = candidate && STAGE_ROOT.exec(path.resolve(candidate))?.[1];
    if (root && fs.existsSync(root)) return { id: fs.realpathSync(root), stage: true };
  }
  return { id: fs.realpathSync(must(cwd, "rev-parse", "--show-toplevel")), stage: false };
}

/** Whether the holder's directory is provably gone. One that cannot be looked
 * at, or whose parent this process does not see either, proves nothing. */
function holderGone(holder: string): boolean {
  try { fs.lstatSync(holder); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" && fs.existsSync(path.dirname(holder)); }
}

/** Processes started with the stage's scratch root in their environment. */
function stageProcessRuns(holder: string): boolean {
  if (process.platform !== "linux") return false;
  return fs.readdirSync("/proc").some(name => {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) return false;
    try { return fs.readFileSync(`/proc/${name}/environ`, "utf8").split("\0").some(pair => within(pair.slice(pair.indexOf("=") + 1), holder)); }
    catch { return false; /* ended, or another user's */ }
  });
}

/** Tracked files that no longer hold the commit's content. */
function changedFiles(checkout: string): string[] {
  const status = git(checkout, "diff", "--name-only", "--no-ext-diff", "HEAD", "--");
  return status.ok ? status.out.split("\n").filter(Boolean) : ["(unreadable)"];
}

/** One checkout registry, held exclusively for one operation. */
class Registry {
  readonly root: string;
  private constructor(readonly common: string, private readonly db: Database, private readonly now: number) {
    this.root = path.join(common, CHECKOUTS_DIRECTORY);
  }

  static run<T>(common: string, now: number, operation: (registry: Registry) => T): T {
    const root = path.join(common, CHECKOUTS_DIRECTORY);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const db = new Database(path.join(root, "leases.sqlite"), { create: true });
    try {
      db.exec(`PRAGMA busy_timeout=${LOCK_WAIT_MS}`);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("CREATE TABLE IF NOT EXISTS checkouts (path TEXT PRIMARY KEY, oid TEXT NOT NULL, mode TEXT NOT NULL)");
        db.exec("CREATE TABLE IF NOT EXISTS leases (path TEXT NOT NULL, holder TEXT NOT NULL, takenAt INTEGER NOT NULL, PRIMARY KEY (path, holder))");
        const result = operation(new Registry(common, db, now));
        db.exec("COMMIT");
        return result;
      } catch (error) { if (db.inTransaction) db.exec("ROLLBACK"); throw error; }
    } finally { db.close(); }
  }

  private dropEndedLeases(): void {
    for (const lease of this.db.query("SELECT path, holder, takenAt FROM leases").all() as { path: string; holder: string; takenAt: number }[]) {
      const young = this.now - lease.takenAt < LEASE_MS;
      if (lease.holder.startsWith(JOB_HOLDER)) {
        const status = cpuOwnerStatus(JSON.parse(lease.holder.slice(JOB_HOLDER.length)));
        if (status === "alive" || status !== "dead" && young) continue;
      } else if (!holderGone(lease.holder) && (young || STAGE_ROOT.test(lease.holder))) continue;
      this.db.query("DELETE FROM leases WHERE path=? AND holder=?").run(lease.path, lease.holder);
    }
  }

  private remove(directory: string): void {
    // Only ever a checkout this command named, directly in its own directory.
    if (path.dirname(directory) !== this.root || !NAME.test(path.basename(directory))) throw new Error("refusing to remove a path this command did not create");
    if (!git(this.common, "worktree", "remove", "--force", "--force", directory).ok) {
      fs.rmSync(directory, { recursive: true, force: true });
      // A registration without its directory is still removable by path.
      git(this.common, "worktree", "remove", "--force", "--force", directory);
    }
    if (fs.existsSync(directory)) throw new Error(`could not remove ${path.basename(directory)}`);
  }

  /** Remove what nobody holds. One stubborn directory never fails a request. */
  removeUnheld(): void {
    this.dropEndedLeases();
    const drop = (directory: string) => {
      try { this.remove(directory); this.db.query("DELETE FROM checkouts WHERE path=?").run(directory); }
      catch (error) { console.error(`stage-checkout: ${error instanceof Error ? error.message : String(error)}`); }
    };
    for (const row of this.db.query("SELECT path FROM checkouts WHERE path NOT IN (SELECT path FROM leases)").all() as Row[]) drop(row.path);
    const recorded = new Set((this.db.query("SELECT path FROM checkouts").all() as Row[]).map(row => row.path));
    for (const name of fs.readdirSync(this.root)) {
      const directory = path.join(this.root, name);
      if (!NAME.test(name) || recorded.has(directory)) continue;
      const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (stat && this.now - stat.mtimeMs >= UNRECORDED_MS) drop(directory);
    }
  }

  private heldByOthers(directory: string, holder: string): boolean {
    return !!this.db.query("SELECT 1 FROM leases WHERE path=? AND holder<>?").get(directory, holder);
  }

  /** The checkout still holds exactly its commit. Installed dependencies are
   * linked in by this command and are no change. */
  private clean(row: Row): boolean {
    if (!fs.existsSync(path.join(row.path, ".git")) || git(row.path, "rev-parse", "HEAD").out !== row.oid) return false;
    const status = git(row.path, "status", "--porcelain=v1", "--untracked-files=normal", "--", ".", ":(exclude,top)node_modules");
    return status.ok && !status.out;
  }

  /** Someone wrote into a shared checkout. With no other holder it is put
   * back; ignored output, such as a compiler cache, stays. */
  private restore(row: Row): boolean {
    return git(row.path, "reset", "--quiet", "--hard", row.oid).ok
      && git(row.path, "clean", "-ffdq", "-e", "/node_modules").ok && this.clean(row);
  }

  /** Fill a job's source: links to the donor's files, own copies of the rest. */
  private fill(directory: string, oid: string, donor: Row): void {
    must(directory, "read-tree", oid);
    const entries = (commit: string) => new Map(must(this.common, "ls-tree", "-r", "-z", commit).split("\0").filter(Boolean).map(line => {
      const tab = line.indexOf("\t");
      return [line.slice(tab + 1), line.slice(0, tab)] as const;
    }));
    const shared = entries(donor.oid), own: string[] = [], made = new Set<string>();
    for (const [file, entry] of entries(oid)) {
      if (entry.startsWith("160000")) throw new Error(`${file} is a submodule, which a frozen source cannot hold; use --edit and run dg-run there`);
      if (!entry.startsWith("100") || shared.get(file) !== entry) { own.push(file); continue; }
      const parent = path.dirname(file);
      if (!made.has(parent)) { fs.mkdirSync(path.join(directory, parent), { recursive: true }); made.add(parent); }
      fs.linkSync(path.join(donor.path, file), path.join(directory, file));
    }
    if (own.length) required(directory, ["checkout-index", "-q", "-z", "--stdin"], { input: own.map(file => `${file}\0`).join("") });
    // Reads every file: the source holds exactly the tree it was asked for.
    git(directory, "update-index", "-q", "--refresh");
    if (must(directory, "diff-files", "--name-only")) throw new Error("the shared checkout changed while a job's source was made from it; run the command again");
  }

  private create(oid: string, mode: Row["mode"], donor?: Row): Row {
    const directory = path.join(this.root, `${mode}-${oid.slice(0, 12)}-${randomBytes(4).toString("hex")}`);
    // Locked from its first moment, so no sweep of worktrees can take it.
    const added = git(this.common, "worktree", "add", "--quiet", "--detach", "--lock", "--reason", "lent by stage-checkout; leases.sqlite names the holders", ...(donor ? ["--no-checkout"] : []), directory, oid);
    try {
      if (!added.ok) throw new Error(`git worktree add failed: ${added.err.split("\n").at(-1)}`);
      if (donor) this.fill(directory, oid, donor);
    } catch (error) {
      try { this.remove(directory); } catch { /* the next request removes it */ }
      throw error;
    }
    this.db.query("INSERT INTO checkouts (path, oid, mode) VALUES (?, ?, ?)").run(directory, oid, mode);
    return { path: directory, oid, mode };
  }

  /** A job's source, and the shared checkout it links to. The stage keeps
   * the shared one between its jobs, so the next source links again. */
  acquireJob(oid: string, base: string, job: string, stage: string): string {
    const donor = this.acquire(base, "shared", stage);
    return this.acquire(oid, "job", job, { path: donor, oid: base, mode: "shared" });
  }

  acquire(oid: string, mode: Row["mode"], holder: string, donor?: Row): string {
    this.dropEndedLeases();
    let row: Row | undefined;
    if (mode !== "edit") for (const candidate of this.db.query("SELECT path, oid, mode FROM checkouts WHERE oid=? AND mode=? ORDER BY path").all(oid, mode) as Row[]) {
      if (this.clean(candidate) || mode === "shared" && !this.heldByOthers(candidate.path, holder) && fs.existsSync(path.join(candidate.path, ".git")) && this.restore(candidate)) { row = candidate; break; }
    }
    row ??= this.create(oid, mode, donor);
    this.db.query("INSERT INTO leases (path, holder, takenAt) VALUES (?, ?, ?) ON CONFLICT (path, holder) DO UPDATE SET takenAt=excluded.takenAt").run(row.path, holder, this.now);
    this.removeUnheld();
    return row.path;
  }

  /** Files changed in a shared checkout this holder is about to give back. */
  changedWhileLent(holder: string, directory: string): string[] {
    const row = this.db.query("SELECT c.path FROM checkouts c JOIN leases l ON l.path=c.path WHERE c.path=? AND l.holder=? AND c.mode='shared'").get(directory, holder);
    return row && fs.existsSync(directory) ? changedFiles(directory) : [];
  }

  release(holder: string, directory?: string): void {
    if (directory) this.db.query("DELETE FROM leases WHERE holder=? AND path=?").run(holder, directory);
    else this.db.query("DELETE FROM leases WHERE holder=?").run(holder);
    this.removeUnheld();
  }
}

/** Link the caller's installed dependencies when both commits lock the same
 * ones. A shared checkout takes only an install that outlives the caller. */
function linkDependencies(checkout: string, caller: string, common: string, shared: boolean): string | undefined {
  const link = path.join(checkout, "node_modules"), installed = path.join(caller, "node_modules");
  if (fs.existsSync(link)) return;
  const locks = LOCKFILES.filter(name => fs.existsSync(path.join(checkout, name)));
  if (!locks.length) return;
  if (!fs.existsSync(installed)) return "no installed dependencies to link";
  if (!locks.every(name => fs.existsSync(path.join(caller, name)) && fs.readFileSync(path.join(checkout, name)).equals(fs.readFileSync(path.join(caller, name)))))
    return "its lockfile differs from this checkout's, so no dependencies are linked; install in an --edit checkout";
  const source = fs.realpathSync(installed);
  // Also through a link: an install inside a linked worktree or a stage's
  // scratch goes with its owner while others still read this checkout.
  const owner = path.dirname(source), marker = fs.lstatSync(path.join(owner, ".git"), { throwIfNoEntry: false });
  if (shared && (marker?.isFile() || STAGE_ROOT.test(owner) || within(source, caller) && caller !== path.dirname(common))) return "this checkout's own node_modules is not shared; link it in an --edit checkout";
  // A link left dangling by a removed install is replaced.
  fs.rmSync(link, { force: true });
  try { fs.symlinkSync(source, link, "dir"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

export function acquireCheckout(options: { cwd: string; commit: string; edit?: boolean; env?: NodeJS.ProcessEnv; now?: number }): { path: string; note?: string } {
  const { cwd, commit, edit = false, env = process.env, now = Date.now() } = options;
  const common = commonDirectory(cwd), caller = fs.realpathSync(must(cwd, "rev-parse", "--show-toplevel"));
  const oid = must(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{commit}`);
  const holder = holderOf(cwd, env);
  // Named before the lease exists: a stage killed in between is still released.
  if (holder.stage) fs.appendFileSync(path.join(holder.id, HELD_CHECKOUTS_FILE), `${common}\n`, { mode: 0o600 });
  return Registry.run(common, now, registry => {
    const checkout = registry.acquire(oid, edit ? "edit" : "shared", holder.id);
    const note = linkDependencies(checkout, caller, common, !edit);
    return { path: checkout, ...(note ? { note } : {}) };
  });
}

export function releaseCheckouts(options: { cwd: string; path?: string; env?: NodeJS.ProcessEnv; now?: number }): string[] {
  const { cwd, env = process.env, now = Date.now() } = options;
  // Released from inside the lent checkout, the caller's directory goes away.
  const common = commonDirectory(cwd), holder = holderOf(cwd, env).id;
  return Registry.run(common, now, registry => {
    const directory = options.path && path.join(registry.root, path.basename(options.path));
    const changed = directory ? registry.changedWhileLent(holder, directory) : [];
    registry.release(holder, directory);
    return changed;
  });
}

/** The content to freeze as a commit nothing refers to. Fixed metadata: the
 * same content always gives the same commit, and so the same source. */
function freeze(cwd: string, commit: string | undefined): string {
  let tree: string;
  if (commit) tree = must(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{tree}`);
  else {
    const top = must(cwd, "rev-parse", "--show-toplevel");
    const directory = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "stage-checkout-index-"));
    try {
      const index = path.join(directory, "index"), original = must(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
      if (fs.existsSync(original)) {
        fs.copyFileSync(original, index);
        // Git rechecks a file no older than its index, so a copy must not look newer.
        const written = Math.floor(fs.statSync(original).mtimeMs / 1000) - 1;
        fs.utimesSync(index, written, written);
      }
      const env = { GIT_INDEX_FILE: index };
      required(top, ["add", "--all"], { env });
      tree = required(top, ["write-tree"], { env });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
  const who = { NAME: "stage-checkout", EMAIL: "noreply@delegatus.invalid", DATE: "2000-01-01T00:00:00Z" };
  return required(cwd, ["commit-tree", tree, "-m", "Frozen source of a dg-run job"],
    { env: Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap(role => Object.entries(who).map(([key, value]) => [`GIT_${role}_${key}`, value]))) });
}

/** The branch point, so that stages on different branches link to one checkout. */
function branchPoint(cwd: string): string {
  for (const upstream of ["origin/HEAD", "origin/main", "origin/master"]) {
    const base = git(cwd, "merge-base", "HEAD", upstream);
    if (base.ok && base.out) return base.out;
  }
  return must(cwd, "rev-parse", "HEAD");
}

export function acquireJobSource(options: { cwd: string; commit?: string; env?: NodeJS.ProcessEnv; now?: number }): { path: string; changed: () => string[]; release: () => void } {
  const { cwd, commit, env = process.env, now = Date.now() } = options;
  const common = commonDirectory(cwd), holder = holderOf(cwd, env), prefix = must(cwd, "rev-parse", "--show-prefix");
  // One lease per call, also for two jobs of one process.
  const job = JOB_HOLDER + JSON.stringify({ ...cpuOwnerIdentity(process.pid), token: randomBytes(4).toString("hex") });
  const oid = freeze(cwd, commit), base = branchPoint(cwd);
  if (holder.stage) fs.appendFileSync(path.join(holder.id, HELD_CHECKOUTS_FILE), `${common}\n`, { mode: 0o600 });
  const source = Registry.run(common, now, registry => registry.acquireJob(oid, base, job, holder.stage ? holder.id : job));
  return { path: path.join(source, prefix), changed: () => changedFiles(source), release: () => Registry.run(common, Date.now(), registry => registry.release(job)) };
}

/** Run dg-run in a frozen source and give the source back when it ends. */
export async function runJob(command: readonly string[], options: { cwd: string; commit?: string; env?: NodeJS.ProcessEnv; pauseMs?: number }): Promise<number> {
  const separator = command.indexOf("--"), flags = separator < 0 ? command : command.slice(0, separator);
  if (path.basename(command[0] ?? "") !== "dg-run") throw new Error("--job runs only dg-run, which never writes into its source; for anything else use COMMIT or --edit COMMIT");
  if (flags.some(flag => /^(?:-C|--dir(?:=|$))/.test(flag))) throw new Error("--job names the source itself; leave out -C");
  let child: ChildProcess | undefined, stopped = false;
  const signals = ["SIGINT", "SIGTERM"] as const;
  // SIGINT is the signal on which dg-run cancels its remote job.
  const stop = () => { stopped = true; child?.kill("SIGINT"); };
  for (const signal of signals) process.on(signal, stop);
  let source: ReturnType<typeof acquireJobSource> | undefined;
  try {
    source = acquireJobSource(options);
    for (const deadline = Date.now() + SNAPSHOT_RETRY_MS; ;) {
      if (stopped) return 130;
      let tail = "";
      const code = await new Promise<number>((resolve, reject) => {
        child = spawn(command[0]!, command.slice(1), { cwd: source!.path, env: options.env ?? process.env, stdio: ["inherit", "inherit", "pipe"] });
        child.stderr!.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-4096); process.stderr.write(chunk); });
        child.once("error", reject);
        child.once("close", (status, signal) => resolve(status ?? (signal ? 128 + os.constants.signals[signal] : 1)));
      });
      // Refused before anything was sent, so nothing ran twice.
      if (code !== NO_VERDICT || !tail.includes(SOURCE_TOUCHED) || Date.now() >= deadline || stopped) {
        const changed = stopped ? [] : source.changed();
        if (!changed.length) return code;
        console.error(`stage-checkout: ${changed[0]} changed in the job's source while it ran, because something wrote into the shared checkout. The job may have tested other content, so it has no verdict; run it again.`);
        return NO_VERDICT;
      }
      console.error("stage-checkout: another job linked a file while dg-run was reading it; starting dg-run again");
      await Bun.sleep((options.pauseMs ?? 500) * (1 + Math.random()));
    }
  } finally {
    source?.release();
    for (const signal of signals) process.removeListener(signal, stop);
  }
}

/** The controller's release: the stage's scratch root and the Git directories
 * its marker named. A host can give up its connection while the agent goes on
 * under another one. That agent keeps its checkouts until its scratch root
 * goes, which waits for its processes too. */
export async function releaseHolder(holder: string, repositories: readonly string[], options: { now?: number; endingMs?: number } = {}): Promise<void> {
  const { now = Date.now(), endingMs = ENDING_MS } = options;
  for (const deadline = Date.now() + endingMs; stageProcessRuns(holder); await Bun.sleep(Math.min(500, endingMs))) if (Date.now() >= deadline) return;
  for (const common of repositories) if (fs.existsSync(path.join(common, CHECKOUTS_DIRECTORY))) Registry.run(common, now, registry => registry.release(holder));
}

const USAGE = "usage: stage-checkout.ts COMMIT | --edit COMMIT | --release [PATH] | --job [COMMIT] -- dg-run [OPTIONS] -- COMMAND...";
if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2);
  try {
    if (first === "--release-holder" && rest.length) await releaseHolder(rest[0]!, rest.slice(1));
    else if (first === "--job") {
      const at = rest.indexOf("--"), commit = at === 1 ? rest[0] : undefined;
      if (at < 0 || at > 1 || commit?.startsWith("-") || rest.length === at + 1) throw new Error(USAGE);
      process.exitCode = await runJob(rest.slice(at + 1), { cwd: process.cwd(), commit });
    }
    else if (first === "--release" && rest.length <= 1) {
      const changed = releaseCheckouts({ cwd: process.cwd(), path: rest[0] });
      if (changed.length) throw new Error(`released, but ${changed[0]} was changed in this shared checkout while it was lent. A result read from it may be wrong; repeat the check on a fresh checkout, and in an --edit one if the check itself writes tracked files`);
    }
    else {
      const edit = first === "--edit", commit = edit ? rest[0] : first;
      if (!commit || commit.startsWith("-") || rest.length !== (edit ? 1 : 0)) throw new Error(USAGE);
      const lent = acquireCheckout({ cwd: process.cwd(), commit, edit });
      if (lent.note) console.error(`stage-checkout: ${lent.note}`);
      console.log(lent.path);
    }
  } catch (error) {
    console.error(`stage-checkout: ${error instanceof Error ? error.message : String(error)}`);
    if (["EROFS", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      console.error("stage-checkout: this stage may not write the repository's Git directory. Read the commit with git show or git grep; if a check needs its files, keep one copy under TMPDIR and delete it after the check.");
    }
    process.exitCode = 1;
  }
}
