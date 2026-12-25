import { startupDiagnosticsQuiet } from "@/lib/startupDiagnostics";
import { withSelfObservation, type RetentionScan } from "./retentionInspection";
import { RetentionWorker, RetentionInspectionError, type RetentionInspection } from "./retentionWorker";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import fs from "node:fs";
import { cleanerAuditPending, settleCleanerAudit, type CleanerJournal } from "@/lib/cleaner/diskJournal";
import { reconcileDiskCleanerReport } from "@/lib/cleaner/diskReport";
import { assertRetentionTestPath } from "@/lib/retentionTestSafety";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { inspectTree, matchesSnapshot, mountPointsUnder, resolvePhysicalPath, type ProcessScan } from "@/lib/tempSweep";
import { bytecodeInput, classifyStatus, disposableGeneratedTree, disposableIgnoredPath, keptIgnored, lockCheckoutHead, parseWorktreeList, releaseBuildOutput } from "@/lib/pipelines/worktreeSweep";
import { runGit } from "./git";
import { builtRevision, releaseBuilt, releaseRegisteredBy } from "./steps";
import { adoptLegacyTrash, isGatedTrashRow, quarantineTree, reopenGate, restoreGatedTrash, settleGatedTrash } from "./gatedTrash";
import type { LauncherRecord } from "./launcher";
import { retentionErrorDetails } from "./retentionLog";
import { SweepWalkDeferred } from "@/lib/pipelines/sweepWalkAdmission";
import { DeletionPlan } from "@/lib/maintenance/deletionPlan";
import { protectedPathHold, SKIPPED_PROTECTED, skippedProtectedReason } from "@/lib/maintenance/protectedPaths";

const DAY = 86_400_000;
const TRASH_JOURNAL = /^(cache|package|release-output|release)-trash-.*\.json$/;
const DARWIN_PROCESS_HOLD = "process-inventory-unavailable:darwin";
export type RetentionInputs = {
  rollbackPointers?: (string | null)[];
  rollbackPackage?: string | null;
  inFlight?: string[];
};
export type RetentionReport = {
  at: string; runId?: string; removed: { dir: string; sha: string; bytes: number }[];
  cursor?: { age: number; dir: string };
  recoveryCursor?: string;
  reclaimedCacheBytes: number; kept: { dir: string; reason: string; bytes: number }[]; errors: string[];
  /** The deletion plan this pass recorded before deleting: its ledger and run. */
  plan?: { pass: string; run: string };
};
/** The owner's state. `fenced` answers a claim: the owner refuses every new
 * serving, rollback or in-flight hold on the claimed release from before this
 * read until the pass ends, so the read is the last word on its holds. */
export type RetentionCurrent = { record: LauncherRecord; inputs: RetentionInputs; fenced?: boolean; pipelineClaims?: Array<{ repoDir: string | null; worktreeDir: string | null }> };
export type RetentionPorts = {
  inspection?: RetentionInspection;
  /** Selects the inventory policy for fixtures with synthetic process evidence. */
  platform?: NodeJS.Platform;
  git?: typeof runGit; scan?: () => ProcessScan & Partial<Pick<RetentionScan, "uncertain">>; mountPoints?: (directory: string) => string[];
  now?: () => number; env?: Readonly<Record<string, string | undefined>>; reportFile?: string;
  /** Called with `claim`, the release about to be removed, for the final read. */
  current?: (claim?: string) => RetentionCurrent | Promise<RetentionCurrent>;
  maxCandidates?: number;
  pressured?: () => boolean;
  removeTree?: (directory: string) => Promise<void>;
  lockHead?: (directory: string) => (() => void) | null;
  cleaner?: { id: string; allowed: () => boolean; journal: CleanerJournal; dryRun: boolean };
};
const under = (entry: string, root: string) => entry === root || entry.startsWith(root + path.sep);

/** Resolve every symlink hop even when its final target has just been moved
 * into quarantine. realpath stops at that dangling link and loses its owner. */
function resolveClaimPath(input: string): string {
  const absolute = path.resolve(input), root = path.parse(absolute).root;
  const pending = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root, links = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") { current = path.dirname(current); continue; }
    const next = path.join(current, part);
    const stat = fs.lstatSync(next, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      if (++links > 40) throw new Error("pipeline claim symlink depth exceeded");
      const target = fs.readlinkSync(next);
      if (path.isAbsolute(target)) current = path.parse(target).root;
      pending.unshift(...target.split(path.sep).filter(Boolean));
      continue;
    }
    current = next;
  }
  return current;
}

/** Live and parked lanes keep any overlapping release checkout or worktree. */
export async function readReleasePipelineClaims() {
  const [{ loadPipelinesForList }, { pipelineActivitySettled }] = await Promise.all([
    import("@/lib/pipelines/store"), import("@/lib/pipelines/types"),
  ]);
  return loadPipelinesForList()
    .filter(lane => lane.state !== "closed" && lane.state !== "completed" || !pipelineActivitySettled(lane))
    .map(lane => ({ repoDir: lane.repoDir ?? null, worktreeDir: lane.worktreeDir ?? null }));
}

function pointerDir(raw: string | null): string | null {
  if (raw === null) return null;
  const value = JSON.parse(raw);
  if (!value || typeof value.dir !== "string" || !path.isAbsolute(value.dir)) throw new Error("invalid release pointer");
  return path.resolve(value.dir);
}

function releaseAge(directory: string, checkout: boolean): number {
  const times = [fs.lstatSync(directory).mtimeMs];
  for (const file of checkout ? [".next/DELEGATUS_RELEASE_READY", ".next/BUILD_ID"] : ["package.json"]) {
    try { times.push(fs.lstatSync(path.join(directory, file)).mtimeMs); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return Math.max(...times);
}

/** Successful applies call this after persisting their outcome, while update admission is held. */
export async function retainReleases(record: LauncherRecord, inputs: RetentionInputs = {}, ports: RetentionPorts = {}): Promise<RetentionReport> {
  return withViewerOperation("self-update.retention", async () => {
  const inspection = ports.inspection ?? new RetentionWorker();
  const bytesOf = async (directory: string) => {
    try { return await inspection.bytes(directory); }
    catch (error) { throw new RetentionInspectionError(String(error)); }
  };
  try {
  const now = ports.now ?? Date.now;
  const run = ports.git ?? runGit;
  const cleaner = ports.cleaner;
  const checkPressure = () => { if (ports.pressured?.()) throw new SweepWalkDeferred("memory"); };
  const report: RetentionReport = { at: new Date(now()).toISOString(),
    ...(typeof ports.env?.LLV_RETENTION_RUN_ID === "string" && { runId: ports.env.LLV_RETENTION_RUN_ID }),
    removed: [], reclaimedCacheBytes: 0, kept: [], errors: [] };
  const reportFile = ports.reportFile ?? statePath("self-update", "retention.json");
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  const previousTrash = fs.readdirSync(path.dirname(reportFile)).sort();
  let cursor: RetentionReport["cursor"];
  let recoveryCursor: string | undefined;
  try {
    const previousReport = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    const previous = previousReport.cursor;
    if (Number.isFinite(previous?.age) && typeof previous?.dir === "string" && path.dirname(previous.dir) === path.resolve(record.releasesDir)) cursor = previous;
    if (typeof previousReport.recoveryCursor === "string" && TRASH_JOURNAL.test(previousReport.recoveryCursor))
      recoveryCursor = previousReport.recoveryCursor;
  } catch { /* A first pass, or an older report with no cursor. */ }
  const mounts = ports.mountPoints ?? mountPointsUnder;
  // Without an owner port the inputs are the caller's own and cannot change.
  const read = async (claim?: string): Promise<RetentionCurrent> => ports.current ? ports.current(claim) : { record, inputs, fenced: true };
  const budget = ports.maxCandidates ?? 4;
  const maxCandidates = Number.isFinite(budget) ? Math.max(1, Math.min(128, Math.floor(budget))) : 4;
  let worked = 0;
  const deadline = now() + 120_000;
  const scan = async () => {
    try {
      const value = ports.scan ? ports.scan() : await inspection.scan(path.resolve(record.releasesDir));
      if (!value.ownNamespace || ("complete" in value && !value.complete)) throw new Error("scan-unavailable: incomplete /proc inventory");
      return value;
    } catch (error) { throw new RetentionInspectionError(String(error)); }
  };
  /** Early refusals before a tree is quarantined. Only gatedObservation, read
   * with the tree off its path and behind a closed gate, authorizes the removal
   * of a tree. A loose file is unlinked in place, so its last read claims the
   * release: without the claim no owner ever answered `fenced`, and every
   * release holding `next-env.d.ts` stayed as "uncommitted". */
  const freshObservation = async (claim?: string) => {
    await read();
    await scan();
    const current = await read(claim);
    const processes = await scan();
    return { current, processes };
  };
  const union = (first: ProcessScan, second: ProcessScan): ProcessScan => ({ ...second,
    processes: [...first.processes, ...second.processes],
    uncertain: [...(first as Partial<RetentionScan>).uncertain ?? [], ...(second as Partial<RetentionScan>).uncertain ?? []] } as ProcessScan);
  /** With a gate closed and this process's links sealed, a process can no
   * longer reach the tree by any path, so a holder found now held it before.
   * Two scans catch a descriptor handed to a child between them. The owner
   * read follows the last scan and claims `claim`: the owner fences new holds
   * on it first, so no hold can land after this read. An owner that cannot
   * fence keeps the tree. This process's own cwd is the trash. */
  const gatedObservation = async (trash: string, claim: string) => {
    const root = path.resolve(record.releasesDir);
    const scanned = union(withSelfObservation(await scan(), root), withSelfObservation(await scan(), root));
    const processes = { ...scanned, processes: scanned.processes.map(proc => proc.pid === process.pid
      ? { ...proc, paths: proc.paths.filter(entry => entry !== trash) } : proc) };
    const current = await read(claim);
    return { current, processes, unfenced: current.fenced !== true };
  };
  type Candidate = { dir: string; sha: string; age: number; locked: boolean; identity: string };
  const byAge = (a: Candidate, b: Candidate) => a.age - b.age || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0);
  const identity = (dir: string) => { const stat = fs.lstatSync(dir); return `${stat.dev}:${stat.ino}`; };
  const candidates: Candidate[] = [];
  const physicalPaths = new WeakMap<ProcessScan, Map<string, string>>();
  const uncertainReason = (dir: string, processes: ProcessScan) => {
    const uncertain = (processes as Partial<RetentionScan>).uncertain?.find(row => row.roots.some(root => under(dir, root) || under(root, dir)));
    return uncertain ? `process-unreadable:${uncertain.pid}:${uncertain.reason}` : null;
  };
  const heldByProcess = (dir: string, processes: ProcessScan) => {
    if (uncertainReason(dir, processes)) return true;
    const resolved = physicalPaths.get(processes) ?? new Map<string, string>();
    physicalPaths.set(processes, resolved);
    const physical = (entry: string) => {
      const known = resolved.get(entry);
      if (known !== undefined) return known;
      let target: string;
      try { target = fs.realpathSync(entry); } catch { target = resolvePhysicalPath(entry); }
      resolved.set(entry, target); return target;
    };
    return processes.processes.some(proc => proc.paths.some(entry => {
      const target = entry.replace(/ \(deleted\)$/, "");
      return under(target, dir) || under(physical(target), dir);
    }) || proc.references?.some(entry => entry.includes(dir)));
  };
  const plan = new DeletionPlan("release-retention", { mode: cleaner?.dryRun ? "dry-run" : "on", now, ...(cleaner ? { via: "disk-cleaner" } : {}) });
  report.plan = { pass: plan.pass, run: plan.run };
  const protect = (candidate: Candidate, current: Awaited<ReturnType<typeof read>>, processes: ProcessScan | null, recovering = false): string | null => {
    if (cleaner && !cleaner.allowed()) return "cleaner ownership changed";
    // The protected-path list, read again at every owner fence.
    const protectedHold = protectedPathHold(candidate.dir);
    if (protectedHold) return skippedProtectedReason(protectedHold);
    if (!recovering && !plan.allows(candidate.dir)) return "absent from the recorded deletion plan";
    const { record: owner, inputs: state } = current;
    if (owner.releasesDir !== record.releasesDir || owner.checkout !== record.checkout || owner.releasePointer !== record.releasePointer)
      throw new Error("installation changed during retention");
    let active: string | null = null;
    try { active = pointerDir(fs.readFileSync(owner.releasePointer, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const names = (directory: string | null) => directory !== null && under(directory, candidate.dir);
    const overlaps = (directory: string | null) => directory !== null
      && (under(directory, candidate.dir) || under(candidate.dir, directory));
    const physicalClaim = (directory: string | null) => {
      if (!directory) return null;
      // Resolve again at every owner fence: parked aliases can be retargeted
      // while the candidate is quarantined. Resolve dangling hops after the
      // quarantine rename so their former physical target still matches.
      try { return fs.realpathSync(directory); }
      catch { return resolveClaimPath(directory); }
    };
    if ((current.pipelineClaims ?? []).some(claim => {
      const repo = physicalClaim(claim.repoDir), worktree = physicalClaim(claim.worktreeDir);
      return overlaps(repo) || overlaps(worktree);
    })) return "pipeline-checkout";
    if (names(active)) return "active";
    if ((state.rollbackPointers ?? []).some(raw => names(pointerDir(raw))) || names(state.rollbackPackage ?? null)) return "rollback";
    if ((state.inFlight ?? []).some(names)) return "in-flight";
    if ([owner.web.revision, owner.runtimeHost.revision, owner.launcher.revision].some(sha => sha && candidate.sha.startsWith(sha))) return "serving";
    if (!processes) return DARWIN_PROCESS_HOLD;
    const uncertainty = uncertainReason(candidate.dir, processes);
    if (uncertainty) return uncertainty;
    if (heldByProcess(candidate.dir, processes)) return "process";
    if (candidate.locked) return "locked";
    if (!recovering && now() - releaseAge(candidate.dir, !!record.checkout) < DAY) return "recent";
    return null;
  };
  const freshProtection = async (candidate: Candidate, recovering = false) => {
    const { current, processes } = await freshObservation();
    return protect(candidate, current, processes, recovering);
  };
  /** The last word on a quarantined release, read with its gate closed. */
  const gatedReleaseHold = async (candidate: Candidate, trash: string, gate: string) => {
    const { current, processes, unfenced } = await gatedObservation(trash, candidate.dir);
    return protect(candidate, current, processes, true) ?? (heldByProcess(gate, processes) ? "process" : unfenced ? "owner-unfenced" : null);
  };
  const worktreeStatus = async (directory: string) => {
    const status = await run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], directory);
    if (status.code !== 0) return { ok: false, changed: ["status unavailable"], ignored: [] as string[], allIgnored: [] as string[] };
    const classified = classifyStatus(status.stdout, true);
    // Bytecode Python wrote beside a script of the release is generated even
    // where no ignore rule covers it.
    const bytecode = new Set(status.stdout.split("\0").filter(row => row.startsWith("?? ") && row.endsWith(".pyc"))
      .map(row => row.slice(3)).filter(file => bytecodeInput(path.join(directory, file))));
    classified.changed = classified.changed.filter(file => !bytecode.has(file));
    classified.ignored.push(...bytecode);
    // A release checkout's own build output leaves with the release itself.
    const own = record.checkout ? classified.ignored.filter(entry => !releaseBuildOutput(directory, entry)) : classified.ignored;
    return { ok: true, changed: classified.changed, ignored: keptIgnored(directory, own), allIgnored: own };
  };
  const safeTrackedFlags = async (directory: string) => {
    const tagged = await run(["ls-files", "--cached", "-v", "-z"], directory);
    return tagged.code === 0 && tagged.stdout.split("\0").filter(Boolean).every(row => row.startsWith("H "));
  };
  /** Git's view of a quarantined checkout, before its gate closes: an edit
   * made before the rename restores the release. */
  const releaseContentHold = async (trash: string, sha: string) => {
    const content = await worktreeStatus(trash);
    if (!content.ok || content.changed.length || content.ignored.length || !await safeTrackedFlags(trash)) return "uncommitted";
    const head = await run(["rev-parse", "--verify", "HEAD"], trash);
    return head.code === 0 && head.stdout.trim() === sha ? null : "changed";
  };
  /** The tree is gone; drop only its own registration, never other prunable ones. */
  const dropWorktreeMetadata = async (directory: string) => {
    if (fs.existsSync(directory)) { report.errors.push(`${directory}: path reacquired after removal; worktree registration kept`); return; }
    const listing = await run(["worktree", "list", "--porcelain", "-z"], record.checkout!);
    if (listing.code === 0 && !parseWorktreeList(listing.stdout).some(entry => path.resolve(entry.path) === directory)) return;
    const result = await run(["worktree", "remove", directory], record.checkout!);
    if (result.code !== 0) report.errors.push(`${directory}: cannot drop removed release registration: ${result.stderr || result.stdout}`);
  };
  const prune = async () => {
    checkPressure();
    const root = path.resolve(record.releasesDir);
    if (cleaner) {
      assertRetentionTestPath(root);
      assertRetentionTestPath(reportFile);
      if (!record.checkout) return;
      assertRetentionTestPath(record.checkout);
    }
    // No update cache or interrupted work exists on a clean first start.
    // In particular, it needs no Linux procfs inventory on other platforms.
    if (!previousTrash.some(file => TRASH_JOURNAL.test(file))
      && fs.lstatSync(root, { throwIfNoEntry: false }) === undefined) return;
    // The portable process backend cannot prove a complete holder inventory.
    // Darwin keeps releases and quarantined data until that proof is available.
    const processes = (ports.platform ?? process.platform) === "darwin" ? null : await scan();
    checkPressure();
    const initial = await read();
    checkPressure();
    // The cache is created by the first update, not by the initial install.
    // Only absence is empty; aliases and unreadable/invalid roots still fail.
    const rootExists = fs.lstatSync(root, { throwIfNoEntry: false }) !== undefined;
    if (rootExists && fs.realpathSync(root) !== root) throw new Error("release root is an alias; skipped");
    const rootIdentity = rootExists ? identity(root) : null;
    let listed: ReturnType<typeof parseWorktreeList> = [];
    if (rootExists && record.checkout) {
      const result = await run(["worktree", "list", "--porcelain", "-z"], record.checkout);
      if (result.code !== 0) throw new Error(`cannot list release worktrees: ${result.stderr}`);
      listed = parseWorktreeList(result.stdout);
    }
    for (const name of rootExists ? fs.readdirSync(root).sort() : []) {
      checkPressure();
      const dir = path.join(root, name);
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (record.checkout ? !/^[a-f0-9]{12}$/.test(name) : !/^npm-\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(name)) continue;
      const registered = listed.find(entry => path.resolve(entry.path) === dir && !entry.bare && !entry.prunable);
      if (cleaner && (dir === path.resolve(record.checkout!) || registered && listed[0] === registered)) continue;
      if (record.checkout && !registered) { report.kept.push({ dir, reason: "unregistered", bytes: 0 }); continue; }
      let sha = registered?.head ?? "";
      // A deploy records its release as a detached worktree of this checkout,
      // named by the commit. The checkout deploy builds in place and writes no
      // ready marker, so the marker proves a release but its absence refutes none.
      if (cleaner && (!registered || registered.branch || !sha.startsWith(name)
        || !releaseBuilt(dir, sha) && !await releaseRegisteredBy(dir, sha, record.checkout!, run))) {
        report.kept.push({ dir, reason: "release ownership unproven", bytes: 0 }); continue;
      }
      if (!record.checkout) {
        try { sha = JSON.parse(fs.readFileSync(path.join(dir, "node_modules/delegatus-cli/package.json"), "utf8")).gitHead ?? ""; }
        catch { /* Unknown package revision cannot match serving revisions. */ }
      }
      candidates.push({ dir, sha, age: releaseAge(dir, !!record.checkout), locked: registered?.locked ?? false, identity: identity(dir) });
    }
    const rawKeep = Number((ports.env ?? process.env).LLV_SELF_UPDATE_KEEP_RELEASES?.trim() || 3);
    const keepCount = Number.isFinite(rawKeep) ? Math.max(1, Math.floor(rawKeep)) : 3;
    // The plan: every release this pass may remove, or trim caches and build
    // output inside, recorded before the first mutation. Interrupted removals
    // replayed below are planned as their journals name them.
    plan.admit(candidates.map(candidate => candidate.dir));
    // Validate every safety input before the first mutation.
    const protectedSet = new Map(candidates.map(candidate => {
      checkPressure();
      return [candidate.dir, protect(candidate, initial, processes)];
    }));
    // A whole release an interrupted pass quarantined, still intact, is still
    // a release: it counts toward the newest kept at the age it left its path
    // with, and recovery restores it when it is one of them.
    const quarantined: Candidate[] = [];
    const recentQuarantine = new Set<string>();
    for (const file of processes ? previousTrash : []) {
      checkPressure();
      const releaseJournal = file.startsWith("release-trash-");
      if (!TRASH_JOURNAL.test(file) || !releaseJournal && !file.startsWith("package-trash-") || releaseJournal !== !!record.checkout) continue;
      try {
        const row = JSON.parse(fs.readFileSync(path.join(path.dirname(reportFile), file), "utf8"));
        if (row.cleaner) continue; // Cleaner quarantines are owned by their audit and recovery path.
        if (typeof row?.directory !== "string" || path.dirname(row.directory) !== root || row.deleting
          || !(record.checkout ? /^[a-f0-9]{12}$/ : /^npm-\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/).test(path.basename(row.directory))
          || candidates.some(candidate => candidate.dir === row.directory)) continue;
        const gated = isGatedTrashRow(row);
        if (releaseJournal && !gated) continue;
        // A gate left closed by a crash still holds its intact tree.
        const location = gated ? (fs.existsSync(row.gate) ? row.trash : row.legacyTrash) : row.trash;
        if (typeof location !== "string" || !gated && !fs.lstatSync(location, { throwIfNoEntry: false })?.isDirectory()) continue;
        let age = Number(row.context?.age);
        if (!Number.isFinite(age)) { try { age = releaseAge(location, !!record.checkout); } catch { age = now(); } }
        if (now() - age < DAY) recentQuarantine.add(row.directory);
        else quarantined.push({ dir: row.directory, sha: row.context?.sha ?? "", age, locked: false, identity: String(row.identity ?? "") });
      } catch { /* An unreadable journal is replayed, and reported, below. */ }
    }
    // The newest K beside the running release, its rollback target and whatever
    // is in use. A release of the last day is kept for its age and is one of them.
    const newest = new Set([...candidates.filter(candidate => [null, "recent"].includes(protectedSet.get(candidate.dir)!)),
      ...quarantined.filter(candidate => !protect(candidate, initial, processes, true))]
      .sort((a, b) => byAge(b, a)).slice(0, keepCount).map(candidate => candidate.dir));
    const safeRef = async (sha: string) => {
      const refs = await run(["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads", "refs/remotes", "refs/self-update/tip"], record.checkout!);
      return refs.code === 0 && refs.stdout.split("\n").some(ref => ref.trim().length > 0);
    };
    const ordered = candidates.sort(byAge);
    const afterCursor = (candidate: Candidate) => cursor && (candidate.age > cursor.age || candidate.age === cursor.age && candidate.dir > cursor.dir);
    const rotated = (list: Candidate[]) => cursor ? [...list.filter(afterCursor), ...list.filter(candidate => !afterCursor(candidate))] : list;
    // What may leave goes first: measuring the kept releases used up a pass's
    // whole allowance, and nine removable ones waited behind them.
    const removable = new Set(ordered.filter(candidate => !protectedSet.get(candidate.dir) && !newest.has(candidate.dir)));
    const window = [...rotated(ordered.filter(candidate => removable.has(candidate))), ...rotated(ordered.filter(candidate => !removable.has(candidate)))];
    for (const candidate of window) {
      checkPressure();
      const previousCursor = report.cursor;
      try {
        const current = await read();
        checkPressure();
        let reason = protect(candidate, current, processes) ?? (now() - candidate.age < DAY ? "recent" : newest.has(candidate.dir) ? "newest" : null);
        if (!processes) {
          report.kept.push({ dir: candidate.dir, reason: reason ?? DARWIN_PROCESS_HOLD, bytes: 0 });
          continue;
        }
        if (mounts(candidate.dir).length) reason = "mount-boundary";
        if (identity(candidate.dir) !== candidate.identity || fs.realpathSync(candidate.dir) !== candidate.dir) reason = "changed";
        if (worked >= maxCandidates || now() >= deadline) {
          report.kept.push({ dir: candidate.dir, reason: reason ?? "pass-budget", bytes: 0 }); continue;
        }
        // Unknown ownership also protects generated contents of the release.
        if (uncertainReason(candidate.dir, processes)) {
          report.kept.push({ dir: candidate.dir, reason: reason!, bytes: 0 }); continue;
        }
        worked++;
        if (removable.has(candidate) || !removable.size) report.cursor = { age: candidate.age, dir: candidate.dir };
        if (reason) {
          const bytes = reason === "mount-boundary" ? 0 : await bytesOf(candidate.dir);
          report.kept.push({ dir: candidate.dir, reason, bytes });
          // Runtime caches and unfinished builds are kept. Only webpack is disposable.
          if (cleaner || ["mount-boundary", "in-flight", "changed"].includes(reason) || reason.startsWith(SKIPPED_PROTECTED) || !record.checkout
            || ((await read()).inputs.inFlight ?? []).some(dir => under(dir, candidate.dir))) continue;
          const head = await run(["rev-parse", "HEAD"], candidate.dir);
          if (head.code !== 0 || builtRevision(candidate.dir) !== head.stdout.trim()) continue;
          const cache = path.join(candidate.dir, ".next/cache/webpack");
          if (!fs.existsSync(cache)) continue;
          if (fs.realpathSync(cache) !== cache || !fs.lstatSync(cache).isDirectory() || mounts(cache).length) continue;
          if (inspectTree(cache, { git: true, mounts: mounts(cache) }).hold) continue;
          const bytesBefore = await bytesOf(cache);
          const journal = path.join(path.dirname(reportFile), `cache-trash-${randomUUID()}.json`);
          const inUse = async (trash: string) => {
            const { current, processes: fresh } = await freshObservation();
            return heldByProcess(trash, fresh) || heldByProcess(cache, fresh)
              || (current.inputs.inFlight ?? []).some(dir => under(dir, candidate.dir));
          };
          if (await inUse(cache) || mounts(candidate.dir).length || fs.realpathSync(cache) !== cache || identity(candidate.dir) !== candidate.identity
            || inspectTree(cache, { git: true, mounts: mounts(cache) }).hold) continue;
          checkPressure();
          const row = quarantineTree(cache, journal);
          if (!row) continue;
          const outcome = await settleGatedTrash(journal, row, { remove: ports.removeTree,
            observe: async (trash, gate) => {
              const { current, processes: fresh, unfenced } = await gatedObservation(trash, candidate.dir);
              return heldByProcess(gate, fresh) || heldByProcess(cache, fresh)
                || (current.inputs.inFlight ?? []).some(dir => under(dir, candidate.dir)) ? "process" : unfenced ? "owner-unfenced" : null;
            },
            validate: root => !inspectTree(root, { git: true, mounts: mounts(row.trash) }).hold });
          if (outcome.removed) report.reclaimedCacheBytes += bytesBefore;
          continue;
        }
        // Awaited listing and measurements cannot carry stale authority into removal.
        const { current: latest, processes: fresh } = await freshObservation();
        checkPressure();
        if (protect(candidate, latest, fresh) || mounts(candidate.dir).length || identity(candidate.dir) !== candidate.identity) {
          report.kept.push({ dir: candidate.dir, reason: "changed", bytes: 0 }); continue;
        }
        let releaseHead: (() => void) | null = null;
        if (record.checkout) {
          releaseHead = (ports.lockHead ?? (directory => lockCheckoutHead(directory, entry => entry, report.errors)))(candidate.dir);
          if (!releaseHead) { report.kept.push({ dir: candidate.dir, reason: "locked", bytes: 0 }); continue; }
        }
        try {
        if (record.checkout) {
          const actualHead = await run(["rev-parse", "--verify", "HEAD"], candidate.dir);
          if (actualHead.code !== 0 || actualHead.stdout.trim() !== candidate.sha) {
            report.kept.push({ dir: candidate.dir, reason: "uncommitted", bytes: await bytesOf(candidate.dir) }); continue;
          }
          const listing = await run(["worktree", "list", "--porcelain", "-z"], record.checkout);
          if (listing.code !== 0) throw new Error("cannot refresh release worktree listing");
          const entry = parseWorktreeList(listing.stdout).find(entry => path.resolve(entry.path) === candidate.dir);
          if (!entry || entry.locked || cleaner && entry.branch || entry.head !== actualHead.stdout.trim()
            || await freshProtection(candidate) || mounts(candidate.dir).length) {
            report.kept.push({ dir: candidate.dir, reason: "changed", bytes: 0 }); continue;
          }
          let content = await worktreeStatus(candidate.dir);
          if (!content.ok || content.changed.length || content.ignored.length || !await safeTrackedFlags(candidate.dir)
            || !await safeRef(actualHead.stdout.trim())) {
            report.kept.push({ dir: candidate.dir, reason: "uncommitted", bytes: await bytesOf(candidate.dir) }); continue;
          }
          for (const ignored of content.allIgnored) {
            checkPressure();
            if (!disposableIgnoredPath(candidate.dir, ignored)) { content = { ...content, ignored: [ignored] }; break; }
            const target = path.join(candidate.dir, ignored);
            let stat: fs.Stats;
            try { stat = fs.lstatSync(target); } catch { content = { ...content, ignored: [ignored] }; break; }
            if (cleaner) {
              const generated = stat.isDirectory() && disposableGeneratedTree(target, true);
              if (!generated && !stat.isFile() && !stat.isSymbolicLink()) { content = { ...content, ignored: [ignored] }; break; }
              continue;
            }
            if (stat.isFile() || stat.isSymbolicLink()) {
              const parent = path.dirname(target), parentIdentity = identity(parent);
              const { current, processes: fresh } = await freshObservation(candidate.dir);
              const final = fs.lstatSync(target, { throwIfNoEntry: false });
              if (protect(candidate, current, fresh, true) || heldByProcess(target, fresh) || current.fenced !== true
                || identity(root) !== rootIdentity || fs.realpathSync(root) !== root
                || identity(candidate.dir) !== candidate.identity || fs.realpathSync(candidate.dir) !== candidate.dir
                || identity(parent) !== parentIdentity || fs.realpathSync(parent) !== parent
                || !final || final.dev !== stat.dev || final.ino !== stat.ino
                || !disposableIgnoredPath(candidate.dir, ignored)) {
                content = { ...content, ignored: [ignored] }; break;
              }
              checkPressure();
              fs.unlinkSync(target);
              report.reclaimedCacheBytes += stat.blocks * 512;
              content = await worktreeStatus(candidate.dir);
              if (!content.ok || content.changed.length || content.ignored.length || !await safeTrackedFlags(candidate.dir)) break;
              continue;
            }
            if (!stat.isDirectory()) { content = { ...content, ignored: [ignored] }; break; }
            const generated = ignored.split("/").some(name => ["node_modules", ".next", ".turbo", ".cache", ".parcel-cache", ".svelte-kit", "out", "dist", "build", "coverage", "test-results", "playwright-report", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis", ".venv", "venv", ".tox", ".nox"].includes(name) || name.endsWith(".egg-info"));
            const journal = path.join(path.dirname(reportFile), `release-output-trash-${randomUUID()}.json`);
            checkPressure();
            const row = quarantineTree(target, journal);
            if (!row || !(await settleGatedTrash(journal, row, { remove: ports.removeTree,
              observe: async (trash, gate) => {
                const { current, processes: fresh, unfenced } = await gatedObservation(trash, candidate.dir);
                return protect(candidate, current, fresh, true) ?? (heldByProcess(gate, fresh) ? "process" : unfenced ? "owner-unfenced" : null);
              },
              validate: root => disposableGeneratedTree(root, generated),
            })).removed) { content = { ...content, ignored: [ignored] }; break; }
            content = await worktreeStatus(candidate.dir);
            if (!content.ok || content.changed.length || content.ignored.length || !await safeTrackedFlags(candidate.dir)) break;
          }
          if (!content.ok || content.changed.length || content.ignored.length) {
            report.kept.push({ dir: candidate.dir, reason: "uncommitted", bytes: await bytesOf(candidate.dir) }); continue;
          }
        }
        const bytes = await bytesOf(candidate.dir);
        if (await freshProtection(candidate) || mounts(candidate.dir).length || identity(candidate.dir) !== candidate.identity || fs.realpathSync(candidate.dir) !== candidate.dir) {
          report.kept.push({ dir: candidate.dir, reason: "changed", bytes }); continue;
        }
        if (record.checkout) {
          const marker = path.join(candidate.dir, ".next/DELEGATUS_RELEASE_READY");
          if (fs.existsSync(path.dirname(marker)) && fs.realpathSync(path.dirname(marker)) !== path.dirname(marker)) {
            report.kept.push({ dir: candidate.dir, reason: "changed", bytes }); continue;
          }
          const finalContent = await worktreeStatus(candidate.dir);
          if (!finalContent.ok || finalContent.changed.length || finalContent.ignored.length
            || !await safeTrackedFlags(candidate.dir) || !await safeRef(candidate.sha)) {
            report.kept.push({ dir: candidate.dir, reason: "uncommitted", bytes }); continue;
          }
          const finalHead = await run(["rev-parse", "--verify", "HEAD"], candidate.dir);
          if (finalHead.code !== 0 || finalHead.stdout.trim() !== candidate.sha
            || await freshProtection(candidate) || mounts(candidate.dir).length
            || identity(candidate.dir) !== candidate.identity || fs.realpathSync(candidate.dir) !== candidate.dir) {
            report.kept.push({ dir: candidate.dir, reason: "changed", bytes }); continue;
          }
          // Git checks above await subprocesses. Revalidate the marker's parent
          // at the unlink edge so a late .next symlink cannot redirect deletion.
          const nextDir = path.dirname(marker);
          let markerParentExists = false;
          try {
            const parent = fs.lstatSync(nextDir);
            markerParentExists = true;
            if (!parent.isDirectory() || parent.isSymbolicLink() || fs.realpathSync(nextDir) !== nextDir
              || !under(nextDir, candidate.dir)) {
              report.kept.push({ dir: candidate.dir, reason: "changed", bytes }); continue;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") markerParentExists = false;
            else {
              report.kept.push({ dir: candidate.dir, reason: "changed", bytes }); continue;
            }
          }
          if (markerParentExists && fs.existsSync(marker) && fs.lstatSync(marker).isDirectory()) {
            report.kept.push({ dir: candidate.dir, reason: "changed", bytes }); continue;
          }
          // Rename out of the release path, recheck Git content there, then
          // remove from behind the closed gate. The ready marker goes first.
          const preserve = (directory: string) => fs.existsSync(path.join(root, ".delegatus-keep"))
            || !!inspectTree(directory, { registeredWorktree: true, preserveKeep: true, mounts: mounts(path.resolve(directory)) }).hold;
          if (cleaner && (preserve(candidate.dir) || cleaner.dryRun)) {
            report.kept.push({ dir: candidate.dir, reason: cleaner.dryRun ? "dry-run" : "keep marker, Git, or filesystem boundary", bytes }); continue;
          }
          const journal = path.join(path.dirname(reportFile), `release-trash-${randomUUID()}.json`);
          const built = releaseBuilt(candidate.dir, candidate.sha);
          const proof = `registered release ${candidate.sha} beyond newest ${keepCount}, ref preserved, fenced owner and process checks clear`;
          checkPressure();
          if (cleaner) cleaner.journal("intent", candidate.dir, bytes, proof);
          const row = quarantineTree(candidate.dir, journal, { sha: candidate.sha, age: candidate.age },
            cleaner ? { passId: cleaner.id, proof, bytes } : undefined);
          if (cleaner && !row) cleaner.journal("refused", candidate.dir, bytes, proof);
          if (!row) { report.kept.push({ dir: candidate.dir, reason: "changed", bytes }); continue; }
          const outcome = await settleGatedTrash(journal, row, { remove: ports.removeTree, first: [".next/DELEGATUS_RELEASE_READY"],
            retainJournal: !!cleaner,
            beforeGate: async trash => cleaner && (preserve(trash) || built && !releaseBuilt(trash, candidate.sha))
              ? "keep marker, Git, or filesystem boundary" : releaseContentHold(trash, candidate.sha),
            observe: (trash, gate) => gatedReleaseHold(candidate, trash, gate),
            validate: cleaner && (directory => !preserve(directory)),
            beforeRemove: cleaner && (async () => {
              if (!cleaner.allowed()) return "cleaner lost traffic ownership";
              return gatedReleaseHold(candidate, row.trash, row.gate);
            }),
            dispatchHold: cleaner && (() => !cleaner.allowed() ? "cleaner ownership changed" : mounts(row.gate).length ? "mount-boundary" : null) });
          if (!outcome.removed) {
            if (cleaner && !row.deleting && restoreGatedTrash(journal, row, true)) {
              cleaner.journal("refused", candidate.dir, bytes, proof);
              fs.unlinkSync(journal);
            }
            report.kept.push({ dir: candidate.dir, reason: outcome.reason, bytes }); continue;
          }
          cleaner?.journal("removed", candidate.dir, bytes, proof);
          report.removed.push({ dir: candidate.dir, sha: candidate.sha, bytes });
          await dropWorktreeMetadata(candidate.dir);
          if (cleaner) fs.unlinkSync(journal);
          continue;
        } else {
          const packageTree = inspectTree(candidate.dir, { git: true, mounts: mounts(candidate.dir) });
          if (packageTree.hold) {
            report.kept.push({ dir: candidate.dir, reason: packageTree.hold, bytes: await bytesOf(candidate.dir) }); continue;
          }
          const journal = path.join(path.dirname(reportFile), `package-trash-${randomUUID()}.json`);
          checkPressure();
          const row = quarantineTree(candidate.dir, journal, { sha: candidate.sha, age: candidate.age });
          if (!row) { report.kept.push({ dir: candidate.dir, reason: "changed", bytes: 0 }); continue; }
          const outcome = await settleGatedTrash(journal, row, { remove: ports.removeTree,
            observe: (trash, gate) => gatedReleaseHold(candidate, trash, gate),
            validate: root => !inspectTree(root, { git: true, mounts: mounts(row.trash) }).hold });
          if (!outcome.removed) { report.kept.push({ dir: candidate.dir, reason: outcome.reason, bytes: 0 }); continue; }
        }
        report.removed.push({ dir: candidate.dir, sha: candidate.sha, bytes });
        } finally { releaseHead?.(); }
      } catch (error) {
        if (error instanceof SweepWalkDeferred) { report.cursor = previousCursor; throw error; }
        if (error instanceof RetentionInspectionError) throw error;
        report.errors.push(`${candidate.dir}: ${String(error)}`);
      }
    }
    // Recover only intents whose original path belongs to this releases root.
    let recovered = 0;
    const recoveryFiles = previousTrash.filter(file => TRASH_JOURNAL.test(file));
    const afterRecoveryCursor = (file: string) => recoveryCursor !== undefined && file > recoveryCursor;
    const recoveryWindow = recoveryCursor
      ? [...recoveryFiles.filter(afterRecoveryCursor), ...recoveryFiles.filter(file => !afterRecoveryCursor(file))]
      : recoveryFiles;
    for (const file of recoveryWindow) {
      if (recovered >= maxCandidates || now() >= deadline) {
        if (!processes) {
          // The hold covers the rest of the window without opening its journals.
          const pending = recoveryWindow.length - recovered;
          report.kept.push({ dir: root, reason: `${DARWIN_PROCESS_HOLD}:recovery-backlog (${pending} unvisited journal${pending === 1 ? "" : "s"})`, bytes: 0 });
        }
        break;
      }
      checkPressure();
      const journal = path.join(path.dirname(reportFile), file);
      recovered++;
      report.recoveryCursor = file;
      try {
        const row = JSON.parse(fs.readFileSync(journal, "utf8"));
        // A missing Git registration rules out replay, but the quarantine
        // still needs a reason. Keep even Cleaner gates closed on Darwin.
        if (!processes) {
          const directory = row?.directory;
          if (typeof directory === "string" && path.isAbsolute(directory)
            && directory === path.resolve(directory) && directory !== root && under(directory, root)) {
            report.kept.push({ dir: directory, reason: DARWIN_PROCESS_HOLD, bytes: 0 });
          }
          continue;
        }
        // A replayed removal enters the plan, or the protected record, first.
        if (typeof row?.directory === "string" && path.isAbsolute(row.directory)) plan.admit([row.directory]);
        const gated = isGatedTrashRow(row);
        const packageTrash = file.startsWith("package-");
        const outputTrash = file.startsWith("release-output-");
        const releaseTrash = file.startsWith("release-trash-");
        if (row.cleaner) {
          if (!cleaner || !releaseTrash || !gated || !cleaner.allowed()
            || path.dirname(row.directory) !== root || !/^[a-f0-9]{12}$/.test(path.basename(row.directory))) continue;
          if (mounts(row.gate).length) {
            report.kept.push({ dir: row.directory, reason: "mount-boundary", bytes: row.cleaner.bytes ?? 0 });
            continue;
          }
          // A killed worker may leave mode 000 before the first unlink. Open
          // the validated gate before reading the bound inode's contents.
          reopenGate(row);
          const mountHold = () => mounts(row.gate).length || mounts(row.trash).length ? "mount-boundary" : null;
          if (mountHold()) {
            report.kept.push({ dir: row.directory, reason: "mount-boundary", bytes: row.cleaner.bytes ?? 0 });
            continue;
          }
          const trash = fs.lstatSync(row.trash, { throwIfNoEntry: false });
          const bytes = trash ? await bytesOf(row.trash) : 0;
          if (row.deleting) {
            if (cleaner.dryRun && trash) {
              report.kept.push({ dir: row.directory, reason: "dry-run", bytes: row.cleaner.bytes ?? 0 });
              continue;
            }
            if (trash && !await cleanerAuditPending(row.cleaner, "release", row.directory)) {
              report.kept.push({ dir: row.directory, reason: "Cleaner audit is already terminal", bytes });
              continue;
            }
            const candidate: Candidate = { dir: row.directory, sha: row.context?.sha ?? "", age: row.context?.age ?? 0,
              locked: false, identity: row.identity };
            const outcome = await settleGatedTrash(journal, row, { remove: ports.removeTree,
              retainJournal: true,
              observe: async (tree, gate) => {
                const { current, processes, unfenced } = await gatedObservation(tree, candidate.dir);
                return protect(candidate, current, processes, true)
                  ?? (heldByProcess(gate, processes) ? "process" : unfenced ? "owner-unfenced" : null);
              },
              dispatchHold: () => cleaner.allowed() ? mountHold() : "cleaner ownership changed" });
            if (outcome.removed) {
              await settleCleanerAudit(row.cleaner, "release", row.directory, "removed");
              await reconcileDiskCleanerReport(row.cleaner.passId);
              if (!fs.lstatSync(row.directory, { throwIfNoEntry: false })) await dropWorktreeMetadata(row.directory);
              fs.unlinkSync(journal);
              report.removed.push({ dir: row.directory, sha: candidate.sha, bytes });
            } else report.kept.push({ dir: row.directory, reason: outcome.reason, bytes });
            continue;
          }
          const restored = restoreGatedTrash(journal, row, true);
          if (restored) {
            await settleCleanerAudit(row.cleaner, "release", row.directory, "refused");
            await reconcileDiskCleanerReport(row.cleaner.passId);
            fs.unlinkSync(journal);
            report.kept.push({ dir: row.directory, reason: "restored after Cleaner restart", bytes });
          } else {
            report.kept.push({ dir: row.directory, reason: "Cleaner quarantine requires guarded recovery", bytes });
          }
          continue;
        }
        // Historical release trash has no Cleaner pass binding. Leave replay
        // to its original retention owner instead of deleting it unaudited.
        if (cleaner && (!releaseTrash || !gated || !row.cleaner)) continue;
        let outputCandidate: Candidate | undefined;
        let generatedOutput = false;
        if (packageTrash) {
          if (record.checkout || path.dirname(row.directory) !== root || !/^npm-\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(path.basename(row.directory))) continue;
        } else if (releaseTrash) {
          if (!record.checkout || !gated || path.dirname(row.directory) !== root || !/^[a-f0-9]{12}$/.test(path.basename(row.directory))) continue;
        } else if (outputTrash) {
          outputCandidate = candidates.find(candidate => under(row.directory, candidate.dir) && row.directory !== candidate.dir);
          if (!record.checkout || !outputCandidate || mounts(outputCandidate.dir).length || identity(outputCandidate.dir) !== outputCandidate.identity) continue;
          const relative = path.relative(outputCandidate.dir, row.directory);
          generatedOutput = relative.split(path.sep).some(name => ["node_modules", ".next", ".turbo", ".cache", ".parcel-cache", ".svelte-kit", "out", "dist", "build", "coverage", "test-results", "playwright-report", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis", ".venv", "venv", ".tox", ".nox"].includes(name) || name.endsWith(".egg-info"));
          if (!generatedOutput) continue;
        } else {
          const candidate = candidates.find(candidate => row.directory === path.join(candidate.dir, ".next/cache/webpack"));
          if (!candidate || mounts(candidate.dir).length || identity(candidate.dir) !== candidate.identity) continue;
        }
        const wholeRelease = packageTrash || releaseTrash;
        if (mounts(row.trash).length) { report.kept.push({ dir: row.directory, reason: "mount-boundary", bytes: 0 }); continue; }
        // A journal from before gates existed: its trash moves behind a gate
        // too, after the checks its own replay made; held, it returns there.
        const quarantine = gated ? row : adoptLegacyTrash(journal, row,
          trash => !!row.snapshot && matchesSnapshot(trash, row.snapshot) && !mountPointsUnder(trash).length);
        if (!quarantine) continue;
        /** `gate` names the closed gate around the quarantined tree. */
        const hold = (gate: string, current: Awaited<ReturnType<typeof read>>, processes: ProcessScan): string | null => {
          if ([gate, row.directory, quarantine.legacyTrash].some(entry => entry && heldByProcess(entry, processes))) return "process";
          if (outputCandidate) return protect(outputCandidate, current, processes, true);
          if (!wholeRelease) return (current.inputs.inFlight ?? []).some(dir => under(row.directory, dir)) ? "in-flight" : null;
          return protect({ dir: row.directory, sha: row.context?.sha ?? "", age: 0, locked: false, identity: row.identity }, current, processes, true)
            ?? (!quarantine.deleting && newest.has(row.directory) ? "newest" : null)
            ?? (!quarantine.deleting && recentQuarantine.has(row.directory) ? "recent" : null);
        };
        const reportHold = (reason: string) => {
          if (wholeRelease) report.kept.push({ dir: row.directory, reason, bytes: 0 });
          else if (outputCandidate && reason !== "process") report.kept.push({ dir: outputCandidate.dir, reason, bytes: 0 });
        };
        reopenGate(quarantine);
        if (mounts(quarantine.trash).length) { report.kept.push({ dir: row.directory, reason: "mount-boundary", bytes: 0 }); continue; }
        const bytes = fs.existsSync(quarantine.trash) ? await bytesOf(quarantine.trash) : 0;
        const outcome = await settleGatedTrash(journal, quarantine, { remove: ports.removeTree,
          first: releaseTrash ? [".next/DELEGATUS_RELEASE_READY"] : undefined,
          beforeGate: releaseTrash ? trash => releaseContentHold(trash, quarantine.context?.sha ?? "") : undefined,
          observe: async (trash, gate) => {
            const { current, processes, unfenced } = await gatedObservation(trash, outputCandidate?.dir ?? row.directory);
            return hold(gate, current, processes) ?? (unfenced ? "owner-unfenced" : null);
          },
          // A checkout release is itself a Git worktree; Git checked its content before the gate.
          validate: releaseTrash ? undefined : tree => (!outputCandidate || disposableGeneratedTree(tree, generatedOutput))
            && (outputTrash || !inspectTree(tree, { git: true, mounts: mounts(quarantine.trash) }).hold) });
        if (!outcome.removed) reportHold(outcome.reason);
        else {
          if (wholeRelease) report.removed.push({ dir: row.directory, sha: row.context?.sha ?? "", bytes });
          else if (!outputTrash) report.reclaimedCacheBytes += bytes;
          if (releaseTrash) await dropWorktreeMetadata(row.directory);
        }
      } catch (error) { if (error instanceof RetentionInspectionError) throw error; report.errors.push(String(error)); }
    }
  };
  let deferred: SweepWalkDeferred | undefined;
  try { await prune(); }
  catch (error) {
    if (error instanceof SweepWalkDeferred) {
      deferred = error;
      report.cursor ??= cursor;
      report.recoveryCursor ??= recoveryCursor;
    } else report.errors.push(String(error));
  }
  try { fs.mkdirSync(path.dirname(reportFile), { recursive: true }); writeJsonDurably(reportFile, report); }
  catch (error) {
    report.errors.push(`cannot write retention report: ${String(error)}`);
    console.error(`[self-update] cannot write retention report${retentionErrorDetails([String(error)])}`);
  }
  const summary = `[self-update] retention removed ${report.removed.length}; reclaimed ${report.reclaimedCacheBytes} cache bytes; ${report.errors.length} error(s)${retentionErrorDetails(report.errors)}`;
  if (report.errors.length || !startupDiagnosticsQuiet()) console.log(summary);
  if (deferred) throw deferred;
  return report;
  } finally { await inspection.close(); }
  });
}

export function releaseRetentionStatus() {
  try {
    const report = JSON.parse(fs.readFileSync(statePath("self-update", "retention.json"), "utf8")) as RetentionReport;
    return { at: report.at, removed: report.removed.length, removedBytes: report.removed.reduce((sum, row) => sum + row.bytes, 0),
      reclaimedCacheBytes: report.reclaimedCacheBytes, kept: report.kept.length, errors: report.errors.length };
  } catch { return null; }
}
