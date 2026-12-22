#!/usr/bin/env bun
/**
 * Lends a checkout of a commit, so a stage needs no copy of its own.
 *
 *   bun scripts/stage-checkout.ts COMMIT          print a clean checkout of COMMIT, shared by
 *                                                 every stage on this machine; only read it
 *   bun scripts/stage-checkout.ts --edit COMMIT   print a private checkout to edit; it is scratch,
 *                                                 so nothing in it outlives the stage
 *   bun scripts/stage-checkout.ts --release [PATH]  give back PATH, or everything this stage holds
 *
 * Run it inside any checkout of the repository. Checkouts are detached, locked
 * worktrees under the repository's Git directory. A SQLite file beside them
 * records who holds which one. Every operation runs inside one of its write
 * transactions: the kernel drops that lock with the process, so a killed
 * holder never blocks the next stage.
 *
 * A stage holds a checkout until it releases it or its host ends (the
 * controller calls `--release-holder`). A lease also ends when the holder's
 * directory is gone or after a day. A checkout nobody holds is removed by the
 * operation that finds it so.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { CHECKOUTS_DIRECTORY, HELD_CHECKOUTS_FILE } from "../src/lib/checkouts/stageCheckouts";

export const LEASE_MS = 24 * 60 * 60_000;
/** A directory without a record is a creation that was killed. Its Git child
 * can outlive it for a moment, so it is left alone for this long. */
export const UNRECORDED_MS = 10 * 60_000;
const LOCK_WAIT_MS = 5 * 60_000;
const NAME = /^(?:shared|edit)-[0-9a-f]{12}-[0-9a-f]{8}$/;
const STAGE_ROOT = /^(.*[\\/]llv-(?:read-only-)?stage-[A-Za-z0-9]{6})(?:[\\/]|$)/;
const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];

type Row = { path: string; oid: string; mode: "shared" | "edit" };

function git(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() || result.error?.message || `exit ${result.status ?? result.signal}` };
}
function must(cwd: string, ...args: string[]): string {
  const result = git(cwd, ...args);
  if (!result.ok) throw new Error(`git ${args[0]} failed: ${result.err.split("\n").at(-1)}`);
  return result.out;
}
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
      if (this.now - lease.takenAt < LEASE_MS && fs.existsSync(lease.holder)) continue;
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

  private create(oid: string, mode: Row["mode"]): Row {
    const directory = path.join(this.root, `${mode}-${oid.slice(0, 12)}-${randomBytes(4).toString("hex")}`);
    // Locked from its first moment, so no sweep of worktrees can take it.
    const added = git(this.common, "worktree", "add", "--quiet", "--detach", "--lock", "--reason", "lent by stage-checkout; leases.sqlite names the holders", directory, oid);
    if (!added.ok) {
      try { this.remove(directory); } catch { /* the next request removes it */ }
      throw new Error(`git worktree add failed: ${added.err.split("\n").at(-1)}`);
    }
    this.db.query("INSERT INTO checkouts (path, oid, mode) VALUES (?, ?, ?)").run(directory, oid, mode);
    return { path: directory, oid, mode };
  }

  acquire(oid: string, mode: Row["mode"], holder: string): string {
    this.dropEndedLeases();
    let row: Row | undefined;
    if (mode === "shared") for (const candidate of this.db.query("SELECT path, oid, mode FROM checkouts WHERE oid=? AND mode='shared' ORDER BY path").all(oid) as Row[]) {
      if (this.clean(candidate) || !this.heldByOthers(candidate.path, holder) && fs.existsSync(path.join(candidate.path, ".git")) && this.restore(candidate)) { row = candidate; break; }
    }
    row ??= this.create(oid, mode);
    this.db.query("INSERT INTO leases (path, holder, takenAt) VALUES (?, ?, ?) ON CONFLICT (path, holder) DO UPDATE SET takenAt=excluded.takenAt").run(row.path, holder, this.now);
    this.removeUnheld();
    return row.path;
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
  if (shared && within(source, caller) && caller !== path.dirname(common)) return "this checkout's own node_modules is not shared; link it in an --edit checkout";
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

export function releaseCheckouts(options: { cwd: string; path?: string; env?: NodeJS.ProcessEnv; now?: number }): void {
  const { cwd, env = process.env, now = Date.now() } = options;
  // Released from inside the lent checkout, the caller's directory goes away.
  const common = commonDirectory(cwd), holder = holderOf(cwd, env).id;
  Registry.run(common, now, registry => registry.release(holder, options.path && path.join(registry.root, path.basename(options.path))));
}

/** The controller's release: the stage's scratch root and the Git directories
 * its marker named. */
export function releaseHolder(holder: string, repositories: readonly string[], now = Date.now()): void {
  for (const common of repositories) if (fs.existsSync(path.join(common, CHECKOUTS_DIRECTORY))) Registry.run(common, now, registry => registry.release(holder));
}

const USAGE = "usage: stage-checkout.ts COMMIT | --edit COMMIT | --release [PATH]";
if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2);
  try {
    if (first === "--release-holder" && rest.length) releaseHolder(rest[0]!, rest.slice(1));
    else if (first === "--release" && rest.length <= 1) releaseCheckouts({ cwd: process.cwd(), path: rest[0] });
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
