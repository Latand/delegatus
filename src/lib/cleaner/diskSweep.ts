import { darwinAttemptScan } from "@/lib/runtime/attemptDarwinScan";
import fs from "node:fs";
import path from "node:path";
import { agentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { pipelineRecordReader } from "@/lib/pipelines/store";
import { projectAliasResolver } from "@/lib/projects/aliases";
import { openTaskReferencesScratch } from "./evidenceReferences";
import { scratchRootAdmitted, scratchRootUseCheck, scratchSelectionRefusal } from "@/lib/runtime/attemptScratchLanes";
import { retentionUnderTest } from "@/lib/retentionTestSafety";
import { AttemptTempStore, sweepAttemptTemps, type AttemptTempOwner, type AttemptTempSweepOptions } from "@/lib/runtime/attemptTempRetention";
import { attemptTempAuthority } from "@/lib/runtime/attemptTempProduction";
import { attemptProcessReferencesClear, type RetainedCheckoutReads } from "@/lib/runtime/attemptTempFilesystem";
import { attemptTempConfigParent } from "@/lib/runtime/attemptTempPaths";
import { attemptTempRemaining } from "@/lib/runtime/attemptTempDeadline";
import { runTemporaryDataSweep } from "@/lib/runtime/temporaryDataProduction";
import { retentionProcessScan } from "@/lib/selfUpdate/retentionInspection";
// eslint-disable-next-line no-restricted-imports -- Runs in the leased sweep helper, never on the Viewer loop.
import { scanProcesses } from "@/lib/tempSweep";
import { diskCleanerAllowed, readDiskCleanerPass } from "./diskState";
import { cleanerJournal, diskCleanerStateFile, type CleanerErrorDetail, type CleanerHold, type CleanerSlice } from "./diskJournal";

const checkoutReads: RetainedCheckoutReads = new Map();
const THREE_HOURS = 3 * 60 * 60_000;
export type CleanerSweepRequest =
  /** Reads the process inventory alone, before any phase walks. */
  | { id: string; class: "owners" }
  | { id: string; class: "attempt-temp"; after: string }
  | { id: string; class: "evidence" };
export type CleanerSweepResult = CleanerSlice & { next: string | null; more: boolean;
  /** Fingerprint of the bounded evidence frontier left for the next slice. */
  progress?: string;
  deferred?: number;
  /** Discovery or inspection advanced the evidence frontier. */
  advanced?: boolean;
  /** Roots this scratch page removed; in dry-run mode, would have removed. */
  removed?: number;
  /** Running processes could not be read, so no removal can be proven. */
  ownersUnreadable?: true;
  /** How long the sweep worker held this slice, set by its parent. */
  walkMs?: number };

/** The process inventory could not read every owner. */
export class ProcessOwnersUnreadable extends Error {}
export const OWNERS_UNREADABLE_HOLD = "process owners unreadable; items they may hold are kept";

function productionScan(directories: readonly string[]) {
  if (retentionUnderTest()) throw new Error("disk cleaner tests must supply a private process scan");
  if (process.platform === "darwin") return darwinAttemptScan(directories);
  const view = retentionProcessScan(path.dirname(directories[0]!));
  if (view.uncertain?.length) {
    // Keep only the operation and errno. The process id and paths stay private.
    const code = view.uncertain[0]?.reason ?? "";
    const diagnostic = /^[a-z]+(?:\/[a-z]+)?:[A-Z]+$/.test(code) ? code : "unknown";
    throw new ProcessOwnersUnreadable("process reference inventory contains unreadable owners (" + diagnostic + ")");
  }
  // Preserve the full cwd inventory for checkout links as well as the
  // stricter observer's cross-mount references.
  const full = scanProcesses("/proc", directories);
  if (!full.ownNamespace) throw new ProcessOwnersUnreadable("process reference inventory unavailable");
  return { ...full, processes: [...full.processes, ...view.processes] };
}

/** Pin the independently proven owner project and recheck it at dispatch. */
function scratchOwnerProject(owner: AttemptTempOwner): string | null {
  try {
    const canonical = projectAliasResolver();
    if (owner.pipelineId) {
      const lane = pipelineRecordReader(owner.pipelineId).read();
      const attempts = lane?.runs.flatMap(run => run.attempts).filter(attempt => attempt.launchId === owner.launchId
        || attempt.retiredLaunches?.some(retired => retired.launchId === owner.launchId));
      return lane?.project?.trim() && attempts?.length === 1 ? canonical(lane.project.trim()) || null : null;
    }
    const registry = agentRegistry(), facts = registry.temporaryDataFacts({ launchId: owner.launchId });
    if (!facts.receipt || facts.pipelines.length) return null;
    const conversation = registry.conversationAuthorityFacts(facts.receipt.conversationId);
    if (conversation?.superseded) return null;
    const projects = [conversation?.project?.trim(), facts.receipt.explicitProject?.trim()].filter(Boolean);
    const project = projects.length ? canonical(projects[0]!) : null;
    return project && projects.every(key => canonical(key!) === project) ? project : null;
  } catch { return null; }
}

/** Runs in the leased sweep helper. The ledger and its owner perform the
 * removal. The cleaner supplies a bounded selection and tighter guards. */
export async function runCleanerSweep(request: CleanerSweepRequest, ports: {
  scan?: AttemptTempSweepOptions["scan"];
  containerReferences?: (roots: readonly string[]) => Promise<boolean>;
  now?: () => number;
} = {}): Promise<CleanerSweepResult> {
  const empty = { kept: [], errors: 0, next: null, more: false };
  const pass = readDiskCleanerPass();
  let unreadable: string | undefined;
  const allowed = () => diskCleanerAllowed(request.id, pass ?? undefined);
  if (!pass?.project.trim() || !allowed()) return empty;
  const { mode } = pass;
  const read = ports.scan ?? productionScan;
  // An unreadable owner holds the item it was asked about, and every later
  // item is asked again with a fresh inventory: one process that cannot be
  // read no longer ends the pass, and nothing it may hold is removed.
  const scan: AttemptTempSweepOptions["scan"] = directories => {
    try {
      const result = read(directories);
      if (result.unverified && result.reason) unreadable ??= result.reason;
      return result;
    }
    catch (error) {
      if (!(error instanceof ProcessOwnersUnreadable)) throw error;
      if (!unreadable) console.error("[disk cleaner] owner unreadable; holding its items", error.message);
      unreadable ??= error.message;
      return { ownNamespace: null, processes: [], unverified: true };
    }
  };
  const errorDetails: CleanerErrorDetail[] = [];
  const onError = (path: string, reason: string) => { errorDetails.push({ path, reason }); };
  const unreadableHold = (): CleanerHold[] => unreadable ? [{ path: statePath("scratch"), bytes: 0, reason: `${OWNERS_UNREADABLE_HOLD} (${unreadable})` }] : [];
  if (request.class === "owners") {
    scan([statePath("scratch")]);
    return { ...empty, kept: unreadableHold() };
  }
  const journal = cleanerJournal(request.id, request.class);
  if (request.class === "evidence") {
    const report = await runTemporaryDataSweep({ scan, now: ports.now, containerReferences: ports.containerReferences,
      cleaner: { id: request.id, allowed, journal, onError, processClear: (original, target) => attemptProcessReferencesClear(original, target, scan([original, target])) } },
      { ...process.env, LLV_TEMP_SWEEP: mode }, Date.now() + attemptTempRemaining(8000));
    return report ? { ...empty, kept: [...unreadableHold(), ...report.keptRows], errors: report.errors, ...(errorDetails.length ? { errorDetails } : {}),
      more: report.more, progress: report.progress, deferred: report.deferred, advanced: report.advanced } : { ...empty, kept: unreadableHold() };
  }
  const store = new AttemptTempStore();
  try {
    // A reboot can renumber the device under an unchanged directory. Bind the
    // ledger to it before the selection pins this page's identities.
    const ordered = store.cleanerRoots(request.after);
    const page = ordered.map(row => {
      if (mode !== "on") return row;
      if (!row.pipelineId && row.launchId === "adopted" && path.dirname(row.directory) === statePath("scratch")
        && store.recoverLegacyScratch(statePath("scratch"), path.basename(row.directory), (ports.now ?? Date.now)()))
        return store.owner(row.directory)!;
      return store.rebindRenumberedRoot(row) ?? row;
    });
    const kept: CleanerHold[] = [];
    const projects = new Map<string, string>();
    const permitted = (project: string) => pass.scratchScope === "installation"
      || projectAliasResolver()(pass.project.trim()) === project;
    const selected = new Map(page.filter(row => {
      const project = scratchOwnerProject(row);
      if (!project || !permitted(project)) {
        kept.push({ path: row.directory, bytes: row.bytes, reason: "scratch owner project unproven or outside Cleaner pass" });
        return false;
      }
      projects.set(row.directory, project);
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
      return { ...attempt, missingCheckouts: scratch.missingCheckouts, ...(checkouts.length ? { checkouts } : {}),
        isCurrent: () => attempt.isCurrent() && scratch.isCurrent() };
    };
    const inUse = scratchRootUseCheck();
    const refusal: NonNullable<NonNullable<AttemptTempSweepOptions["selection"]>["refusal"]> = owner =>
      scratchSelectionRefusal(selected.get(owner.directory), owner, inUse)
      ?? (openTaskReferencesScratch(owner.directory) ? { reason: "referenced by an open task", reasonCode: "open_task" } : null)
      ?? (projects.get(owner.directory) === scratchOwnerProject(owner) && permitted(projects.get(owner.directory)!) ? null
        : { reason: "scratch owner project unproven or outside Cleaner pass", reasonCode: "owner_project" });
    const report = selected.size ? await sweepAttemptTemps(store, {
      now: ports.now, mode, scan, authority, state: async (owner, inventory) => (await authority(owner, inventory)).state,
      checkoutReads, containerReferences: ports.containerReferences,
      runBudgetMs: 40_000, checkoutProgress: mode === "on" ? store : undefined,
      selection: {
        directories: [...selected.keys()],
        current: owner => refusal(owner) === null,
        refusal,
        watches: [diskCleanerStateFile(), statePath("tasks.json"), statePath("viewer-release.json"), statePath("scratch"), attemptTempConfigParent()]
          .filter(file => file === statePath("tasks.json") || fs.existsSync(file)),
      },
      cleaner: { idleMs: THREE_HOURS, allowed, journal, onError },
    }) : null;
    for (const row of report?.outcomes ?? []) {
      if (row.disposition !== "removed") kept.push({ path: row.directory, bytes: row.bytes, reason: row.reason });
    }
    kept.unshift(...unreadableHold());
    // A slice can run out of budget before reaching its last item. Resume
    // after the last visited target; a single difficult root cannot starve
    // the page because its own owner already had a bounded inspection.
    const untouched = report?.outcomes.find(row => row.reason === "run budget exhausted; retry selected root");
    // If even the first row ran out of time, rotate that one row only.
    // Skipping to the end here would repeatedly starve its fifteen neighbours.
    const last = untouched ? ordered[Math.max(0, page.findIndex(row => row.directory === untouched.directory) - 1)] : ordered.at(-1);
    const more = !!untouched || page.length === 16;
    return { kept, errors: report?.errors ?? 0, ...(errorDetails.length ? { errorDetails } : {}), next: more && last ? "rank:" + String(last.seq).padStart(16, "0") : null, more,
      removed: report?.removed ?? 0 };
  } finally { store.close(); }
}
