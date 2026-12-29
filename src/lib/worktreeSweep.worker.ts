import { darwinAttemptScan } from "./runtime/attemptDarwinScan";
import { withAttemptTempDeadline, sweepMonotonicNow, sweepWallClock } from "./runtime/attemptTempDeadline";
import { runTempSweepInHelper, scanProcesses } from "./tempSweep";
import { runAttemptTempSweep } from "./runtime/attemptTempProduction";
import { runApprovedAttemptTempSweep } from "./runtime/attemptTempApproved";
import { runTemporaryDataSweep } from "./runtime/temporaryDataProduction";
import { runStructuredHostEventRetention } from "./runtime/structuredHostEventRetention";
import { runCloudTranscriptRetention } from "./pipelines/cloudTranscriptStore";
import { pruneDockerCache } from "./dockerCacheRetention";
import { pruneToolCaches } from "./toolCacheRetention";
import { retainStorage, type StorageRetentionReport } from "./maintenance/storageRetention";
import { storageReferences } from "./maintenance/storageReferences";
import { loadOpenTasksForRetention } from "./tasks/store";
import { laneRetentionFacts } from "./pipelines/store";
import { homeDirectory } from "./platformHome";
import { tempSweepMode } from "./tempSweep";
import { readDiskPressureInHelper, refreshDiskPressureInHelper, type DiskPressure } from "./state/diskPressure";
import { createInterface } from "node:readline";
import { statePath } from "./configDir";
import { waitForStateLock } from "./state/lockWait";
import { SweepWalkDeferred, sweepPressureCheckpoint, withSweepWalk } from "./pipelines/sweepWalkAdmission";
import { acquireSweepWorkerLease, sweepWorkerLeaseWanted } from "./pipelines/sweepWorkerLease";
import { SWEEP_RECYCLE_RSS_BYTES } from "./maintenance/limits";
import { StateSnapshotChangedError } from "./state/sqliteStateStore";
import { WorktreeSweepDiscovery } from "./pipelines/worktreeSweepDiscovery";
import { WorktreeSweepCache } from "./pipelines/worktreeSweepCache";
import { productionWorktreeSweepPorts, runWorktreeSweep, worktreeSweepInFlight } from "./pipelines/worktreeSweep";
import type { SweepRequest } from "./pipelines/worktreeSweepWorker";

// stdout is a bounded response protocol; application diagnostics keep their origin.
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.debug = (...args) => console.error(...args);
/** A walk's claim waits this long for another holder to hand over. */
const LEASE_WAIT_MS = 30_000;
/** One slice's share of a worktree pass. Preparing a slice (the lanes, the
 * conversations, the processes and the repository listings) costs seconds
 * whatever it checks, so a slice checks as many checkouts as fit in half a
 * minute; then the helper's minute jobs get their turn. */
const WORKTREE_SLICE_CANDIDATES = 128;
const WORKTREE_SLICE_CHECKS_MS = 30_000;
const WORKTREE_SLICE_ACCOUNTING_MS = 5_000;
/** One turn of a temp sweep; the readings and minute jobs wait no longer. */
const TEMP_SLICE_MS = 2 * 60_000;
/** A walk asks on this beat whether its volume reading has gone stale. */
const WALK_OBSERVATION_BEAT_MS = 5_000;
/** Its checkpoints run at every step, so they ask at most this often. */
const WALK_OBSERVATION_CHECK_MS = 1_000;
let cache: WorktreeSweepCache | undefined;
let discovery: WorktreeSweepDiscovery | undefined;
let lease: (() => void) | undefined;
const lines = createInterface({ input: process.stdin });
/** Replace this helper above its memory mark, or when another claims the lease. */
const recycle = () => process.memoryUsage.rss() >= SWEEP_RECYCLE_RSS_BYTES || sweepWorkerLeaseWanted() ? { recycle: true } : {};
const reply = (report: unknown) => {
  process.stdout.write(JSON.stringify({ report, ...recycle() }) + "\n");
};
const observation = (report: DiskPressure | null) => {
  if (report) process.stdout.write(JSON.stringify({ observation: report }) + "\n");
};
const warn = (error: unknown) => console.error("[disk pressure] reading during a walk failed", error instanceof Error ? error.message : String(error));
/** Re-reads the volumes while a walk holds this helper. The walk's checkpoints
 * call it across synchronous stretches and a timer across awaited ones. */
let checkedAt = 0;
function refresh(at = sweepMonotonicNow()) {
  if (at - checkedAt < WALK_OBSERVATION_CHECK_MS) return;
  checkedAt = at;
  try { observation(refreshDiskPressureInHelper()); }
  catch (error) { warn(error); }
}
for await (const line of lines) {
  try {
    if (line.length > 8192) throw new Error("worktree sweep request exceeded its bound");
    const request = JSON.parse(line) as SweepRequest & { deadlineAt: number; deadline: number };
    // Each process has its own monotonic origin: the parent's deadline arrives on
    // the shared wall clock and is converted to this process's clock on receipt.
    request.deadline = sweepMonotonicNow() + (request.deadlineAt - sweepWallClock.now());
    if (!lease) {
      // One sweep worker per install: this process holds the lease until it exits.
      const wait = request.kind === "disk-pressure" || request.kind === "memory" ? 2_000
        : Math.min(LEASE_WAIT_MS, (Number.isFinite(request.deadline) ? request.deadline - sweepMonotonicNow() : 0) - 5_000);
      lease = await acquireSweepWorkerLease(wait) ?? undefined;
      if (!lease) {
        process.stdout.write(JSON.stringify({ deferred: "busy", recycle: true }) + "\n");
        continue;
      }
    }
    if (request.kind === "disk-pressure") {
      reply(await readDiskPressureInHelper({ probeOnly: true }));
      continue;
    }
    if (request.kind === "memory") {
      const { readHostMemoryReading } = await import("./state/hostTmpUsage");
      reply(await readHostMemoryReading());
      continue;
    }
    if (!Number.isFinite(request.deadline)) throw new Error("invalid sweep request deadline");
    const report = await withSweepWalk(request.deadline, async () => {
      const pause = sweepPressureCheckpoint(true);
      if (pause(sweepMonotonicNow())) throw new SweepWalkDeferred("memory");
      // The walk starts from a reading it can refresh while it runs; a fresh
      // one reaches the shared report, and later ones are sent as taken.
      try { await readDiskPressureInHelper({ probeOnly: true }); }
      catch (error) { warn(error); }
      const checkpoint = (at: number) => { refresh(at); return pause(at); };
      const beat = setInterval(refresh, WALK_OBSERVATION_BEAT_MS);
      try { return await withAttemptTempDeadline(request.deadline, () => runSweep(request, () => checkpoint(sweepMonotonicNow())), checkpoint); }
      finally { clearInterval(beat); }
    });
    reply(report);
  } catch (error) {
    // A store that kept moving under every read says nothing about the job:
    // the request is asked again, as after any other busy store.
    const response = error instanceof SweepWalkDeferred || error instanceof StateSnapshotChangedError
      ? { deferred: error instanceof SweepWalkDeferred ? error.reason : "busy", ...recycle() }
      : { error: error instanceof Error ? error.message : String(error), ...recycle() };
    process.stdout.write(JSON.stringify(response) + "\n");
  }
}
cache?.close();

async function runSweep(request: Exclude<SweepRequest, { kind: "disk-pressure" | "memory" }> & { deadline: number }, pause: () => boolean) {
  if (request.kind === "disk-cleaner") {
    const { runCleanerSweep } = await import("./cleaner/diskSweep");
    return runCleanerSweep(request.sweep);
  }
  if (request.kind === "maintenance") {
    // Maintenance consumers use calendar deadlines; only this boundary converts.
    request.deadline = Date.now() + (request.deadline - sweepMonotonicNow());
    const mode = tempSweepMode();
    if (!mode || !Number.isFinite(request.deadline) || Date.now() >= request.deadline - 1000) {
      return null;
    }
    // The host Docker daemon is shared across isolated state directories.
    // Test workers always use Docker dry-run mode.
    await pruneDockerCache({ mode: process.env.NODE_ENV === "test" ? "dry-run" : mode,
      deadline: Math.min(request.deadline - 1000, Date.now() + 22000) });
    // Package-manager caches, once a day, with each tool's own prune. The
    // temporary-data sweep below keeps at least 24 s of the request.
    await pruneToolCaches({ mode: process.env.NODE_ENV === "test" ? "dry-run" : mode,
      deadline: Math.min(request.deadline - 25000, Date.now() + 20000) }).catch(error =>
      console.error("[tool cache retention] skipped", error instanceof Error ? error.message : String(error)));
    // Backup copies, legacy evidence and the bun and npm caches, once a day
    // while nothing is left over. Test workers never reach the real home.
    let storage: StorageRetentionReport | null = null;
    if (process.env.NODE_ENV !== "test") storage = await retainStorage({ mode,
      deadline: Math.min(request.deadline - 25000, Date.now() + 15000),
      scan: directories => scanProcesses("/proc", directories),
      references: storageReferences({ tasks: () => loadOpenTasksForRetention(statePath("tasks.json")), lanes: () => laneRetentionFacts({ texts: true }), home: homeDirectory() }) })
      .catch(error => { console.error("[storage retention] skipped", error instanceof Error ? error.message : String(error)); return null; });
    // The ownership-proven temporary-data pass below holds a journal whose
    // session or transcript is gone forever. This one bounds the event
    // journals by age and size, within a few seconds of the request.
    try { runStructuredHostEventRetention(statePath("structured-host-events"), mode,
      Math.min(request.deadline - 25000, Date.now() + 3000), directories => scanProcesses("/proc", directories)); }
    catch (error) { console.error("[event journal retention] skipped", error instanceof Error ? error.message : String(error)); }
    // The kept steps of cloud conversations have no other owner that deletes them.
    try { runCloudTranscriptRetention(statePath("cloud-conversations"), mode, Math.min(request.deadline - 25000, Date.now() + 3000)); }
    catch (error) { console.error("[cloud conversations] retention skipped", error instanceof Error ? error.message : String(error)); }
    const report = await runTemporaryDataSweep({ scan: directories => scanProcesses("/proc", directories) }, process.env, request.deadline - 1000);
    // Entries put back for an unreadable process show in this pass's
    // deferrals, which keep the next pass within its interval.
    if (storage?.state === "deferred" && report) {
      const restored = storage.items.filter(row => row.reason === "owners-unreadable").length;
      console.error(`[storage retention] deferred: ${restored} entries kept, process owners unreadable`);
      report.deferred += restored;
    }
    return report;
  }
  if (request.kind === "attempt-temp-approved") {
    return runApprovedAttemptTempSweep(request.approval, { scan: process.platform === "darwin" ? darwinAttemptScan : directories => scanProcesses("/proc", directories) });
  }
  if (request.kind === "attempt-temp") {
    const report = await runAttemptTempSweep({ scan: process.platform === "darwin" ? darwinAttemptScan : directories => scanProcesses("/proc", directories) });
    if (!report && tempSweepMode()) throw new SweepWalkDeferred(pause() ? "memory" : "busy");
    return report;
  }
  if (request.kind === "temp") {
    const report = await runTempSweepInHelper({ ...process.env, LLV_TEMP_SWEEP: request.env?.LLV_TEMP_SWEEP,
      LLV_TEMP_SWEEP_MAX_AGE_HOURS: request.env?.LLV_TEMP_SWEEP_MAX_AGE_HOURS,
      LLV_TEMP_STRAY_MAX_AGE_HOURS: request.env?.LLV_TEMP_STRAY_MAX_AGE_HOURS, LLV_TEMP_STRAY_KEEP: request.env?.LLV_TEMP_STRAY_KEEP },
      { checkpoint: pause, sliceMs: TEMP_SLICE_MS });
    // What was decided is recorded; a fresh helper goes on with the rest.
    if (report?.paused && !report.continues) throw new SweepWalkDeferred("memory");
    return report;
  }
  if (request.kind === "disk-consumers") {
    await readDiskPressureInHelper({ measureOnly: true, deadline: request.deadline });
    return null;
  }
  if (request.kind !== "worktrees") throw new Error("invalid sweep request kind");
  if (!cache) {
    cache = new WorktreeSweepCache(statePath("worktree-sweep-cache.json"));
    cache.discardAllocations();
  }
  const passCache = cache, passDiscovery = discovery ??= new WorktreeSweepDiscovery();
  const { mode } = request;
  if (mode !== "on" && mode !== "dry-run") throw new Error("invalid worktree sweep mode");
  process.stdout.write(JSON.stringify({ phase: "discovery" }) + "\n");
  const report = await runWorktreeSweep({ LLV_WORKTREE_SWEEP: mode }, async mode => {
    const ports = await waitForStateLock("worktrees.sweep.inputs", () => productionWorktreeSweepPorts(mode));
    let previousPhase = "";
    return { ...ports, cache: passCache, discovery: passDiscovery, pause, inFlight: worktreeSweepInFlight(),
      maxCandidates: WORKTREE_SLICE_CANDIDATES, timeBudgetMs: WORKTREE_SLICE_CHECKS_MS, accountingBudgetMs: WORKTREE_SLICE_ACCOUNTING_MS, phase: (phase: string) => {
      if (phase === previousPhase) return;
      previousPhase = phase;
      process.stdout.write(JSON.stringify({ phase }) + "\n");
    } };
  });
  passCache.persist();
  return report;
}
