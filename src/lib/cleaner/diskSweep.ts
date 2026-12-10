import fs from "node:fs";
import path from "node:path";
import { agentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { pipelineRecordReader } from "@/lib/pipelines/store";
import { projectAliasResolver } from "@/lib/projects/aliases";
import { scratchRootAdmitted, scratchRootUseCheck, scratchSelectionRefusal } from "@/lib/runtime/attemptScratchLanes";
import { assertRetentionTestPath, retentionUnderTest } from "@/lib/retentionTestSafety";
import { AttemptTempStore, sweepAttemptTemps, type AttemptTempOwner, type AttemptTempSweepOptions } from "@/lib/runtime/attemptTempRetention";
import { attemptTempAuthority } from "@/lib/runtime/attemptTempProduction";
import { attemptProcessReferencesClear, attemptReferencesClear } from "@/lib/runtime/attemptTempFilesystem";
import { attemptTempConfigParent } from "@/lib/runtime/attemptTempPaths";
import { attemptTempRemaining } from "@/lib/runtime/attemptTempDeadline";
import { runTemporaryDataSweep } from "@/lib/runtime/temporaryDataProduction";
import { retentionProcessScan } from "@/lib/selfUpdate/retentionInspection";
// eslint-disable-next-line no-restricted-imports -- Runs in the leased sweep helper, never on the Viewer loop.
import { discoverSweepRoots, ownTempRoots, scanProcesses, sweepStaleTempDirs, tempSweepMaxAgeMs, writableRoots,
  type TempSweepOptions } from "@/lib/tempSweep";
import { openHostTempRoots } from "@/lib/state/hostTempViews";
import { SweepWalkDeferred } from "@/lib/pipelines/sweepWalkAdmission";
import { diskCleanerAllowed, readDiskCleanerPass } from "./diskState";
import { cleanerJournal, diskCleanerStateFile, type CleanerErrorDetail, type CleanerHold, type CleanerSlice } from "./diskJournal";

const THREE_HOURS = 3 * 60 * 60_000;
export type CleanerSweepRequest =
  /** Reads the process inventory alone, before any phase walks. */
  | { id: string; class: "owners" }
  | { id: string; class: "attempt-temp"; after: string }
  | { id: string; class: "local-gate" }
  | { id: string; class: "evidence" };
export type CleanerSweepResult = CleanerSlice & { next: string | null; more: boolean;
  /** Fingerprint of the bounded evidence frontier left for the next slice. */
  progress?: string;
  /** Running processes could not be read, so no removal can be proven. */
  ownersUnreadable?: true;
  /** How long the sweep worker held this slice, set by its parent. */
  walkMs?: number };

/** Without a complete inventory of who holds what, the pass removes nothing. */
export class ProcessOwnersUnreadable extends Error {}

/** Combine wide and root-filtered observations without discarding the
 * descriptor identity evidence from either view. */
export function mergeProcessInventories<T extends { pid: number; paths: string[]; references?: string[]; mapped?: string[];
  procDirectory?: string; cwd?: string; namespace: string | null; uninspectable?: string; stamped: boolean }>(
  inventories: readonly (readonly T[])[],
): T[] {
  const processes = new Map<number, T>();
  for (const rows of inventories) for (const proc of rows) {
    const prior = processes.get(proc.pid);
    if (!prior) processes.set(proc.pid, { ...proc, paths: [...proc.paths], references: proc.references && [...proc.references], mapped: proc.mapped && [...proc.mapped] });
    else {
      prior.paths = [...new Set([...prior.paths, ...proc.paths])];
      prior.references = [...new Set([...(prior.references ?? []), ...(proc.references ?? [])])];
      prior.mapped = [...new Set([...(prior.mapped ?? []), ...(proc.mapped ?? [])])];
      prior.procDirectory ??= proc.procDirectory;
      prior.cwd ??= proc.cwd;
      prior.namespace ??= proc.namespace;
      prior.uninspectable ??= proc.uninspectable;
      prior.stamped ||= proc.stamped;
    }
  }
  return [...processes.values()];
}

function productionScan(directories: readonly string[]) {
  if (retentionUnderTest()) throw new Error("disk cleaner tests must supply a private process scan");
  const roots = [...new Set(directories.map(directory => directory === "/tmp" || directory === "/var/tmp"
    ? directory : path.dirname(directory)))];
  const views = roots.map(root => retentionProcessScan(root));
  if (views.some(view => view.uncertain?.length)) throw new ProcessOwnersUnreadable("process reference inventory contains unreadable owners");
  // Preserve the full cwd inventory for checkout links as well as the
  // stricter observer's cross-mount references.
  const full = scanProcesses("/proc", directories);
  if (!full.ownNamespace || full.unverified) throw new ProcessOwnersUnreadable("process reference inventory unavailable");
  const processes = mergeProcessInventories([full.processes, ...views.map(view => view.processes)]);
  return { ...full, processes };
}

function scratchOwnerMatches(owner: AttemptTempOwner, project: string): boolean {
  try {
    const canonical = projectAliasResolver();
    if (owner.pipelineId) {
      const lane = pipelineRecordReader(owner.pipelineId).read();
      const attempts = lane?.runs.flatMap(run => run.attempts).filter(attempt => attempt.launchId === owner.launchId
        || attempt.retiredLaunches?.some(retired => retired.launchId === owner.launchId));
      return !!lane?.project?.trim() && attempts?.length === 1 && canonical(lane.project.trim()) === canonical(project);
    }
    const registry = agentRegistry(), facts = registry.temporaryDataFacts({ launchId: owner.launchId });
    if (!facts.receipt || facts.pipelines.length) return false;
    const conversation = registry.conversationAuthorityFacts(facts.receipt.conversationId);
    if (conversation?.superseded) return false;
    const projects = [conversation?.project?.trim(), facts.receipt.explicitProject?.trim()].filter(Boolean);
    return projects.length > 0 && projects.every(key => canonical(key!) === canonical(project));
  } catch { return false; }
}

/** Runs in the leased sweep helper. The ledger and its owner perform the
 * removal. The cleaner supplies a bounded selection and tighter guards. */
export async function runCleanerSweep(request: CleanerSweepRequest, ports: {
  scan?: AttemptTempSweepOptions["scan"];
  containerReferences?: (roots: readonly string[]) => Promise<boolean>;
  now?: () => number;
  checkpoint?: () => boolean;
  gateRoots?: TempSweepOptions["roots"];
  gateContainerMounts?: TempSweepOptions["containerMounts"];
} = {}): Promise<CleanerSweepResult> {
  const empty = { kept: [], errors: 0, next: null, more: false };
  const pass = readDiskCleanerPass();
  let unreadable: ProcessOwnersUnreadable | undefined;
  const allowed = () => !unreadable && diskCleanerAllowed(request.id, pass ?? undefined);
  if (!pass?.project.trim() || !allowed()) return empty;
  // This zone needs the Linux cross-namespace process and socket proof.
  // Portable hosts leave gate workspaces in place for later retention.
  if (request.class === "local-gate" && process.platform !== "linux") return empty;
  const { mode } = pass;
  const read = ports.scan ?? productionScan;
  // The first unreadable owner ends the slice: every later candidate would be
  // walked in full only to fail the same proof.
  const scan: AttemptTempSweepOptions["scan"] = directories => {
    try { return read(directories); }
    catch (error) {
      if (error instanceof ProcessOwnersUnreadable) {
        if (!unreadable) console.error("[disk cleaner] pass stopped", error.message);
        unreadable = error;
      }
      throw error;
    }
  };
  const errorDetails: CleanerErrorDetail[] = [];
  const onError = (path: string, reason: string) => { errorDetails.push({ path, reason }); };
  const stopped = (reason: string, kept: CleanerHold[], errors: number): CleanerSweepResult =>
    ({ ...empty, kept, errors: Math.max(1, errors), errorDetails: errors ? errorDetails : [{ reason }], ownersUnreadable: true });
  try { scan([statePath("scratch")]); }
  catch (error) {
    if (error instanceof ProcessOwnersUnreadable) return stopped(error.message, [], 0);
    throw error;
  }
  if (request.class === "owners") return empty;
  const journal = cleanerJournal(request.id, request.class);
  if (request.class === "local-gate") {
    const maxAgeMs = tempSweepMaxAgeMs(process.env, "local-gate");
    if (maxAgeMs === null) return empty;
    if (retentionUnderTest() && (!ports.gateRoots || !ports.scan || !ports.gateContainerMounts))
      throw new Error("disk cleaner gate tests must supply private roots and inventories");
    for (const root of ports.gateRoots ?? []) assertRetentionTestPath(root.via + root.path);
    const view = ports.gateRoots
      ? { roots: ports.gateRoots, close: async () => {} }
      : await openHostTempRoots(discoverSweepRoots(ownTempRoots()));
    try {
      const writable = new Set(writableRoots(view.roots.map(root => root.via + root.path)));
      const roots = view.roots.filter(root => writable.has(root.via + root.path));
      const paths = roots.map(root => root.path);
      const report = await sweepStaleTempDirs({
        roots, mode, maxAgeMs, now: ports.now, checkpoint: ports.checkpoint,
        // Use the stricter fail-closed inventory at the removal edge too.
        // The lightweight scan alone omits unreadable holders after a UID change.
        currentScan: () => scan(paths),
        containerMounts: ports.gateContainerMounts, dispatchGuard: allowed,
        gateSandboxes: { journal, passId: request.id },
      });
      const kept = (report.held ?? []).map(row => ({ path: row.path, bytes: row.bytes, reason: row.reason }));
      if (unreadable) return stopped(kept, report.errors.length);
      if (report.paused) throw new SweepWalkDeferred("memory");
      return { ...empty, kept, errors: report.errors.length, more: report.kept.deferred > 0 };
    } finally { await view.close(); }
  }
  if (request.class === "evidence") {
    const report = await runTemporaryDataSweep({ scan, now: ports.now, containerReferences: ports.containerReferences,
      cleaner: { id: request.id, allowed, journal, onError, processClear: (original, target) => attemptProcessReferencesClear(original, target, scan([original, target])) } },
      { ...process.env, LLV_TEMP_SWEEP: mode }, Date.now() + attemptTempRemaining(8000));
    if (unreadable) return stopped(unreadable.message, report?.keptRows ?? [], report?.errors ?? 0);
    return report ? { ...empty, kept: report.keptRows, errors: report.errors, ...(errorDetails.length ? { errorDetails } : {}),
      more: report.more, progress: report.progress } : empty;
  }
  const store = new AttemptTempStore();
  try {
    // A reboot can renumber the device under an unchanged directory. Bind the
    // ledger to it before the selection pins this page's identities.
    const page = store.cleanerRoots(request.after).map(row => mode === "on" ? store.rebindRenumberedRoot(row) ?? row : row);
    const kept: CleanerHold[] = [];
    const selected = new Map(page.filter(row => {
      if (!scratchOwnerMatches(row, pass.project.trim())) {
        kept.push({ path: row.directory, bytes: row.bytes, reason: "scratch owner project unproven or outside Cleaner pass" });
        return false;
      }
      try { if (scratchRootAdmitted(row.directory)) return true; } catch { /* Preserve unreadable ancestry. */ }
      kept.push({ path: row.directory, bytes: row.bytes, reason: "scratch ancestry or keep marker" });
      return false;
    }).map(row => [row.directory, row]));
    const authority: NonNullable<AttemptTempSweepOptions["authority"]> = async (owner, inventory) => {
      const [attempt, scratch] = await Promise.all([
        attemptTempAuthority(owner, inventory, ports.now ?? Date.now, 0, "attempt"),
        attemptTempAuthority(owner, inventory, ports.now ?? Date.now, 0, "scratch"),
      ]);
      const checkouts = [...new Set([...(attempt.checkouts ?? []), ...(scratch.checkouts ?? [])])];
      return { ...attempt, ...(checkouts.length ? { checkouts } : {}),
        isCurrent: () => attempt.isCurrent() && scratch.isCurrent() };
    };
    const inUse = scratchRootUseCheck();
    const refusal: NonNullable<NonNullable<AttemptTempSweepOptions["selection"]>["refusal"]> = owner =>
      scratchSelectionRefusal(selected.get(owner.directory), owner, inUse)
      ?? (scratchOwnerMatches(owner, pass.project.trim()) ? null
        : { reason: "scratch owner project unproven or outside Cleaner pass", reasonCode: "owner_project" });
    const report = selected.size ? await sweepAttemptTemps(store, {
      now: ports.now, mode, scan, authority, state: async (owner, inventory) => (await authority(owner, inventory)).state,
      references: ports.containerReferences && ((original, target, observation) =>
        attemptReferencesClear(original, target, observation, ports.containerReferences)),
      runBudgetMs: 40_000,
      selection: {
        directories: [...selected.keys()],
        current: owner => refusal(owner) === null,
        refusal,
        next: () => !unreadable,
        watches: [diskCleanerStateFile(), statePath("viewer-release.json"), statePath("scratch"), attemptTempConfigParent()]
          .filter(file => fs.existsSync(file)),
      },
      cleaner: { idleMs: THREE_HOURS, allowed, journal, onError },
    }) : null;
    for (const row of report?.outcomes ?? []) {
      if (row.disposition !== "removed") kept.push({ path: row.directory, bytes: row.bytes, reason: row.reason });
    }
    if (unreadable) return stopped(unreadable.message, kept, report?.errors ?? 0);
    // A slice can run out of budget before reaching its last item. Resume
    // after the last visited target; a single difficult root cannot starve
    // the page because its own owner already had a bounded inspection.
    const untouched = report?.outcomes.find(row => row.reason === "run budget exhausted; retry selected root");
    const last = untouched && page[0]?.directory !== untouched.directory
      ? page[page.findIndex(row => row.directory === untouched.directory) - 1] : page.at(-1);
    const more = !!untouched || page.length === 16;
    return { kept, errors: report?.errors ?? 0, ...(errorDetails.length ? { errorDetails } : {}), next: more ? last?.directory ?? null : null, more };
  } finally { store.close(); }
}
