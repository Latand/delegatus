import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { homeDirectory } from "@/lib/platformHome";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { assertRetentionTestPath } from "@/lib/retentionTestSafety";
import type { ProcessScan } from "@/lib/tempSweep";
import { attemptProcessScanComplete } from "@/lib/runtime/attemptTempFilesystem";
import { DeletionPlan } from "./deletionPlan";
import { skippedProtectedReason } from "./protectedPaths";

/* Storage that no other pass owned: copies agents left beside the managed
   backup rotation, evidence written before `LLV_EVIDENCE_DIR` existed, and the
   bun and npm package caches. Each class has one age or size bound. Nothing is
   removed while a process uses it or an open task or lane names it. */

const DAY_MS = 86_400_000;
export const STORAGE_RETENTION = {
  /** Newest copies of each backup kind that stay whatever their age. */
  backupsKeep: 2,
  /** Older copies beyond those go once they are this old. */
  backupsAgeMs: 7 * DAY_MS,
  /** A legacy evidence entry untouched this long has no reader left. */
  evidenceAgeMs: 14 * DAY_MS,
  /** A bun cache entry no install read or wrote this long. */
  bunCacheAgeMs: 14 * DAY_MS,
  /** The npm cache is cleared once it grows past this. */
  npmCacheBytes: 2 * 1024 ** 3,
  /** Entries one bounded walk reads before it stops counting. */
  walkEntryLimit: 200_000,
  /** Entries one pass removes; the rest wait for the next pass. */
  removalLimit: 64,
  /** How soon a pass that ran out of time or removals continues. */
  continueAfterMs: 3_600_000,
} as const;
export type StorageLimits = { [K in keyof typeof STORAGE_RETENTION]: number };

export type StorageClass = "backups" | "legacy-evidence" | "bun-cache" | "npm-cache";
export type StorageItem = { class: StorageClass; path: string; bytes: number; action: "remove" | "keep"; reason: string };
export type StorageRoots = { backups: string; legacyEvidence: readonly string[]; bunCache: string | null; npmCache: string | null };
export type StorageRetentionReport = {
  at: number; mode: "on" | "dry-run"; state: "complete" | "partial" | "dry-run" | "waiting" | "deferred";
  notBefore?: number;
  /** Bytes each class frees (dry-run: would free) in this pass, and entries it keeps. */
  classes: Record<StorageClass, { remove: number; bytes: number; kept: number }>;
  /** What each pass would free or freed, at most 200 rows. */
  items: StorageItem[];
  errors: number;
  /** The deletion plan this pass recorded before moving anything aside. */
  plan?: { pass: string; run: string };
};

const TRASH_PREFIX = ".delegatus-storage-trash-";
/** The longest one entry's walk may take. */
const WALK_MS = 3000;
/** Managed elsewhere: the SQLite backup rotation and the memory import backups. */
const MANAGED_BACKUPS = new Set(["sqlite", "engine-memory"]);

/** The production locations. Each tool's own setting names its cache. */
export function storageRoots(env: Readonly<Record<string, string | undefined>> = process.env): StorageRoots {
  const home = homeDirectory(env);
  const bunInstall = env.BUN_INSTALL?.trim() || path.join(home, ".bun");
  const npm = env.npm_config_cache?.trim() || env.NPM_CONFIG_CACHE?.trim() || path.join(home, ".npm");
  return {
    backups: statePath("backups"),
    legacyEvidence: [path.join(home, ".local/share/delegatus-private-evidence"), path.join(home, ".local/share/delegatus-evidence"),
      path.join(home, ".local/state/legatus-evidence")],
    bunCache: env.BUN_INSTALL_CACHE_DIR?.trim() || path.join(bunInstall, "install/cache"),
    npmCache: path.join(npm, "_cacache"),
  };
}

/** A backup's kind is its name up to the first part that carries a digit:
 * `agent-registry-before-9a284fa2-20261129T….sqlite` is `agent-registry-before`. */
export function backupKind(name: string): string {
  const parts = name.replace(/\.[A-Za-z0-9]+$/, "").split(/[-_.]/);
  const kind: string[] = [];
  for (const part of parts) { if (/\d/.test(part)) break; kind.push(part); }
  return kind.join("-") || "other";
}

type Walk = { bytes: number; newest: number; stopped: "limit" | "deadline" | "unreadable" | null };
/** Allocated bytes and the newest change under an entry, without following
 * links. Holds one directory stack and a bounded set of hard-link identities;
 * stops at the entry limit or its own short deadline, so one large entry
 * cannot take the whole pass. */
function walk(target: string, context: Context): Walk {
  const result: Walk = { bytes: 0, newest: 0, stopped: null };
  const seen = new Set<string>();
  const pending = [target];
  const deadline = Math.min(context.deadline, context.now() + WALK_MS);
  let entries = 0;
  while (pending.length) {
    if (++entries > context.limits.walkEntryLimit) { result.stopped = "limit"; break; }
    if (context.now() >= deadline) { result.stopped = "deadline"; break; }
    const current = pending.pop()!;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); } catch { continue; }
    result.newest = Math.max(result.newest, stat.mtimeMs, stat.ctimeMs);
    const key = `${stat.dev}:${stat.ino}`;
    if (stat.isDirectory() || stat.nlink <= 1) result.bytes += stat.blocks * 512;
    else if (!seen.has(key)) {
      if (seen.size < 65_536) seen.add(key);
      result.bytes += stat.blocks * 512;
    }
    if (!stat.isDirectory()) continue;
    try { for (const name of fs.readdirSync(current)) pending.push(path.join(current, name)); }
    catch { result.stopped ??= "unreadable"; }
  }
  return result;
}

type Observed = { pid: number; name: string; args: string; group: string; parent: number; session: number; start: number; uid: number };
/** One process's identity from procfs, read twice so a reused PID shows. */
function observeProcess(procRoot: string, pid: number): Observed | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const dir = path.join(procRoot, String(pid));
  const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
  const stat = () => {
    const line = read("stat");
    const fields = line.slice(line.lastIndexOf(")") + 1).trim().split(/\s+/);
    if (!line.startsWith(pid + " (") || !/^[RSDI]$/.test(fields[0]!) || !/^[1-9]\d*$/.test(fields[19]!)) return "";
    return [fields[1], fields[3], fields[19]].join(" ");
  };
  const before = stat();
  if (!before) return null;
  const group = read("cgroup").trim(), name = read("comm").trim(), args = read("cmdline");
  const uid = Number(/^Uid:\s+(\d+)/m.exec(read("status"))?.[1]);
  if (stat() !== before || read("cgroup").trim() !== group || !Number.isSafeInteger(uid)) return null;
  const [parent, session, start] = before.split(" ").map(Number);
  if (!parent || !session || !start) return null;
  return { pid, name, args, group, parent, session, start, uid };
}

/**
 * A login session's own SSH server process: it runs as this user, refuses
 * inspection, and works in no directory of ours, while the shell it starts is
 * an ordinary readable process. Recognised by its whole lineage: the process
 * `sshd: <user>` (or `sshd-session: <user>@<tty>`) of this user, in this
 * user's session scope, whose parent is the root-owned `sshd: <user> [priv]`
 * that leads the same session and started first.
 */
export function loginSessionSshd(proc: ProcessScan["processes"][number], procRoot = "/proc"): boolean {
  const uid = process.getuid?.();
  if (uid === undefined || proc.stamped || (proc.uninspectable !== "sshd" && proc.uninspectable !== "sshd-session")) return false;
  try {
    const user = os.userInfo().username;
    const row = observeProcess(procRoot, proc.pid);
    if (!row || row.name !== proc.uninspectable || row.uid !== uid || fs.statSync(path.join(procRoot, String(proc.pid))).uid !== uid) return false;
    const title = new RegExp(`^${row.name}: (\\S+?)(@\\S+)?[ \\0]*$`).exec(row.args);
    if (!title || title[1] !== user) return false;
    if (!new RegExp(`^0::/user\\.slice/user-${uid}\\.slice/session-[^/]+\\.scope$`).test(row.group)) return false;
    const leader = observeProcess(procRoot, row.parent);
    return !!leader && leader.uid === 0 && leader.name === row.name && leader.group === row.group
      && leader.session === leader.pid && row.session === leader.pid && leader.start <= row.start
      && leader.args.replace(/[ \0]+$/, "") === `${row.name}: ${user} [priv]`;
  } catch { return false; }
}

/** Whether a process inventory read everything that could hold a storage
 * entry: the attempt sweeps' rule, plus a login session's SSH server. */
export function storageScanComplete(scan: ProcessScan, procRoot = "/proc"): boolean {
  return attemptProcessScanComplete({ ...scan, processes: scan.processes.filter(proc => !proc.uninspectable || !loginSessionSshd(proc, procRoot)) }, procRoot);
}

/** Removes a tree one entry at a time, yielding between entries, until it is
 * gone (true) or the pass's time is up (false); what is left stays under its
 * trash name for the next pass. Links are removed, never followed. */
export async function removeStorageTree(target: string, expired: () => boolean): Promise<boolean> {
  const stat = await fs.promises.lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
  if (!stat) return true;
  if (!stat.isDirectory()) { await fs.promises.unlink(target); return true; }
  for await (const child of await fs.promises.opendir(target)) {
    if (expired()) return false;
    if (!await removeStorageTree(path.join(target, child.name), expired)) return false;
  }
  if (expired()) return false;
  await fs.promises.rmdir(target);
  return true;
}

/** A process whose working directory, open files, mappings, command line or
 * environment reach the path. */
export function heldByProcess(target: string, scan: ProcessScan): boolean {
  const under = (value: string) => value === target || value.startsWith(target + path.sep);
  return scan.processes.some(row => row.paths.some(under) || (row.references ?? []).some(value => value.includes(target)));
}

type Candidate = StorageItem & { identity: string };
type Context = { now: () => number; deadline: number; references: (target: string) => boolean; limits: StorageLimits };

function entries(root: string): string[] {
  try { return fs.readdirSync(root).sort(); } catch { return []; }
}

function entry(root: string, name: string) {
  const target = path.join(root, name);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) return null;
  if (process.getuid && stat.uid !== process.getuid()) return null;
  return { target, stat, identity: `${stat.dev}:${stat.ino}` };
}

function backupCandidates(root: string, context: Context): Candidate[] {
  const kinds = new Map<string, { target: string; identity: string; time: number }[]>();
  for (const name of entries(root)) {
    if (MANAGED_BACKUPS.has(name) || name.endsWith(".write-locks") || name.startsWith(TRASH_PREFIX)) continue;
    const found = entry(root, name);
    if (!found) continue;
    const kind = backupKind(name);
    kinds.set(kind, [...kinds.get(kind) ?? [], { target: found.target, identity: found.identity, time: found.stat.mtimeMs }]);
  }
  const rows: Candidate[] = [];
  for (const copies of kinds.values()) {
    copies.sort((a, b) => b.time - a.time || a.target.localeCompare(b.target));
    copies.forEach((copy, index) => {
      if (context.now() >= context.deadline) return;
      const measured = walk(copy.target, context);
      const age = context.now() - Math.max(copy.time, measured.newest);
      const reason = index < context.limits.backupsKeep ? "newest" : age < context.limits.backupsAgeMs ? "young"
        : measured.stopped ? `walk-${measured.stopped}` : context.references(copy.target) ? "open-task" : "expired";
      rows.push({ class: "backups", path: copy.target, identity: copy.identity, bytes: measured.bytes, action: reason === "expired" ? "remove" : "keep", reason });
    });
  }
  return rows;
}

function ageCandidates(kind: "legacy-evidence" | "bun-cache", root: string, maxAge: number, context: Context): Candidate[] {
  const rows: Candidate[] = [];
  const cache = kind === "bun-cache";
  for (const name of entries(root)) {
    if (context.now() >= context.deadline) break;
    if (name.startsWith(TRASH_PREFIX)) continue;
    const found = entry(root, name);
    if (!found) continue;
    // A bun install reads an entry's directory, which moves its access time;
    // that time and the write time are the cache's own record of use.
    const own = cache ? Math.max(found.stat.mtimeMs, found.stat.atimeMs) : Math.max(found.stat.mtimeMs, found.stat.ctimeMs);
    if (context.now() - own < maxAge) continue;
    const measured = walk(found.target, context);
    // This walk read the entry too. Put its access time back, so measuring
    // an entry (a dry run, a held pass) does not keep it another two weeks.
    if (cache && found.stat.isDirectory()) { try { fs.utimesSync(found.target, found.stat.atime, found.stat.mtime); } catch { /* Unchanged. */ } }
    const newest = cache ? own : Math.max(own, measured.newest);
    const reason = measured.stopped ? `walk-${measured.stopped}` : context.now() - newest < maxAge ? "young"
      : context.references(found.target) ? "open-task" : "expired";
    rows.push({ class: kind, path: found.target, identity: found.identity, bytes: measured.bytes, action: reason === "expired" ? "remove" : "keep", reason });
  }
  return rows;
}

function npmCandidates(root: string, context: Context): Candidate[] {
  const found = entry(path.dirname(root), path.basename(root));
  if (!found?.stat.isDirectory()) return [];
  const measured = walk(found.target, context);
  // A walk that reached its entry limit has already counted a large cache.
  const over = measured.bytes > context.limits.npmCacheBytes || measured.stopped === "limit";
  const reason = !over ? measured.stopped ? `walk-${measured.stopped}` : "within-bound"
    : context.references(found.target) ? "open-task" : "over-bound";
  return [{ class: "npm-cache", path: found.target, identity: found.identity, bytes: measured.bytes, action: reason === "over-bound" ? "remove" : "keep", reason }];
}

/** Earlier passes' quarantines that a crash left behind, by their class. */
function leftoverTrash(roots: StorageRoots): Candidate[] {
  const parents: [string | null, StorageClass][] = [[roots.backups, "backups"],
    ...roots.legacyEvidence.map(root => [root, "legacy-evidence"] as [string, StorageClass]),
    [roots.bunCache, "bun-cache"], [roots.npmCache && path.dirname(roots.npmCache), "npm-cache"]];
  return parents.flatMap(([root, kind]) => !root ? [] : entries(root).filter(name => name.startsWith(TRASH_PREFIX)).flatMap(name => {
    const found = entry(root, name);
    return found ? [{ class: kind, path: found.target, identity: found.identity, bytes: 0, action: "remove" as const, reason: "leftover-trash" }] : [];
  }));
}

/**
 * Once a day (sooner while a backlog remains), list each class's expired
 * entries, move them aside, take one fresh process inventory, restore any
 * entry a process still uses, and remove the rest. Dry-run lists the same
 * entries and changes nothing but its report.
 */
export async function retainStorage(options: {
  mode: "on" | "dry-run"; file?: string; now?: () => number; deadline?: number; roots?: StorageRoots;
  scan: (directories: string[]) => ProcessScan; references?: (target: string) => boolean;
  /** Removes one moved entry; false when the pass's time ran out first. */
  remove?: (target: string, expired: () => boolean) => Promise<boolean | void>; limits?: Partial<StorageLimits>;
  /** Whether the inventory read every process that could hold an entry. */
  scanComplete?: (scan: ProcessScan) => boolean;
  /** The procfs the default completeness rule reads. */
  procRoot?: string;
}): Promise<StorageRetentionReport> {
  const limits: StorageLimits = { ...STORAGE_RETENTION, ...options.limits };
  const file = options.file ?? statePath("storage-retention.json"), now = options.now ?? Date.now;
  const roots = options.roots ?? storageRoots();
  for (const root of [file, roots.backups, ...roots.legacyEvidence, roots.bunCache, roots.npmCache]) if (root) assertRetentionTestPath(root);
  const classes = () => ({ "backups": { remove: 0, bytes: 0, kept: 0 }, "legacy-evidence": { remove: 0, bytes: 0, kept: 0 },
    "bun-cache": { remove: 0, bytes: 0, kept: 0 }, "npm-cache": { remove: 0, bytes: 0, kept: 0 } });
  return withFileTransactionAsync(file, "storage retention", async () => {
    let prior: { notBefore?: number; mode?: string } | undefined;
    try {
      prior = JSON.parse(fs.readFileSync(file, "utf8"));
      if (prior?.notBefore !== undefined && !Number.isFinite(prior.notBefore)) throw new Error("invalid storage retention checkpoint");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const at = now();
    if (prior?.mode === options.mode && prior.notBefore !== undefined && at < prior.notBefore)
      return { at, mode: options.mode, state: "waiting", classes: classes(), items: [], errors: 0 };
    const deadline = options.deadline ?? at + 15_000;
    if (deadline - at < 1000) return { at, mode: options.mode, state: "deferred", classes: classes(), items: [], errors: 0 };
    const context: Context = { now, deadline: deadline - 500, references: options.references ?? (() => false), limits };
    const listed = [
      ...leftoverTrash(roots),
      ...backupCandidates(roots.backups, context),
      ...roots.legacyEvidence.flatMap(root => ageCandidates("legacy-evidence", root, limits.evidenceAgeMs, context)),
      ...roots.bunCache ? ageCandidates("bun-cache", roots.bunCache, limits.bunCacheAgeMs, context) : [],
      ...roots.npmCache ? npmCandidates(roots.npmCache, context) : [],
    ];
    // The plan: every expired entry, recorded before the first move. What the
    // protected-path list holds is recorded with its reason and kept.
    const plan = new DeletionPlan("storage-retention", { mode: options.mode, now });
    const expiredRows = listed.filter(row => row.action === "remove");
    const { held } = expiredRows.length ? plan.admit(expiredRows.map(row => row.path)) : { held: new Map() };
    for (const row of expiredRows) {
      const hold = held.get(path.resolve(row.path));
      if (hold) { row.action = "keep"; row.reason = skippedProtectedReason(hold); }
    }
    let partial = now() >= context.deadline;
    const selected = listed.filter(row => row.action === "remove");
    if (selected.length > limits.removalLimit) partial = true;
    const batch = selected.slice(0, limits.removalLimit);
    const report: StorageRetentionReport = { at, mode: options.mode, state: options.mode === "dry-run" ? "dry-run" : "complete", classes: classes(), items: [], errors: 0,
      plan: { pass: plan.pass, run: plan.run } };
    const removed = new Set<Candidate>();
    let unreadable = 0;
    const expired = () => now() >= context.deadline;
    if (options.mode === "on" && batch.length) {
      // Moving aside makes the entry unreachable by its name; the inventory
      // taken after the move sees every process that still holds it.
      const moved: { row: Candidate; trash: string }[] = [];
      for (const row of batch) {
        const current = entry(path.dirname(row.path), path.basename(row.path));
        if (!current || current.identity !== row.identity) { row.action = "keep"; row.reason = "changed"; continue; }
        if (!plan.allows(row.path)) {
          const hold = plan.hold(row.path);
          row.action = "keep"; row.reason = hold ? skippedProtectedReason(hold) : "absent from the recorded deletion plan"; continue;
        }
        if (row.reason === "leftover-trash") { moved.push({ row, trash: row.path }); continue; }
        const trash = path.join(path.dirname(row.path), `${TRASH_PREFIX}${path.basename(row.path)}-${randomUUID()}`);
        try { fs.renameSync(row.path, trash); moved.push({ row, trash }); }
        catch { row.action = "keep"; row.reason = "move-failed"; report.errors++; }
      }
      // An unreadable process other than the user manager, its key agents and
      // a login session's SSH server could be inside any of them: then every
      // entry goes back.
      let scan: ProcessScan, complete: boolean;
      try {
        scan = options.scan([...new Set(moved.map(({ trash }) => path.dirname(trash)))]);
        complete = (options.scanComplete ?? (value => storageScanComplete(value, options.procRoot)))(scan);
      } catch { scan = { ownNamespace: null, processes: [], unverified: true }; complete = false; }
      const restore = (row: Candidate, trash: string) => {
        if (trash === row.path) return;
        try { if (!fs.lstatSync(row.path, { throwIfNoEntry: false })) fs.renameSync(trash, row.path); }
        catch { report.errors++; }
      };
      for (const { row, trash } of moved) {
        if (!complete || heldByProcess(trash, scan) || heldByProcess(row.path, scan) || context.references(row.path)) {
          row.action = "keep"; row.reason = complete ? "in-use" : "owners-unreadable";
          if (!complete) unreadable++;
          restore(row, trash);
          continue;
        }
        // Out of time before this entry: it goes back and waits for the next pass.
        if (expired()) { partial = true; row.action = "keep"; row.reason = "deadline"; restore(row, trash); continue; }
        try {
          if (await (options.remove ?? removeStorageTree)(trash, expired) === false) {
            // Out of time inside it: the rest stays under its trash name.
            partial = true; row.action = "keep"; row.reason = "deadline";
          } else removed.add(row);
        } catch { row.action = "keep"; row.reason = "remove-failed"; report.errors++; }
      }
    }
    for (const row of listed) {
      const bucket = report.classes[row.class];
      if (row.action === "remove" && (options.mode === "dry-run" ? batch.includes(row) : removed.has(row))) { bucket.remove++; bucket.bytes += row.bytes; }
      else if (row.action === "keep") bucket.kept++;
    }
    report.items = listed.filter(row => row.action === "remove" || row.reason !== "young" && row.reason !== "newest" && row.reason !== "within-bound")
      .slice(0, 200).map(row => ({ class: row.class, path: row.path, bytes: row.bytes, action: row.action, reason: row.reason }));
    if (partial && report.state === "complete") report.state = "partial";
    // Entries put back because a process could not be read are a pass that
    // did not happen: it counts as an error and comes back within the hour.
    if (unreadable) { report.state = "deferred"; report.errors++; partial = true; }
    report.notBefore = now() + (partial ? limits.continueAfterMs : DAY_MS);
    writeJsonDurably(file, report);
    return report;
  });
}
