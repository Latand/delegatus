import { attemptTempRemaining, sweepMonotonicNow } from "./attemptTempDeadline";
import { reclaimOverCapScratch, type OverCapReport } from "./attemptTempOverCap";
import { FileTransactionBusyError, sweepAdmissionDecisions, sweepClaimRefusal, sweepLegacyRefusal } from "@/lib/state/fileTransaction";
import { statePath } from "@/lib/configDir";
import { CheckoutChangeFeed } from "./checkoutChangeFeed";
import { attemptScratchSpace, attemptTempEffectiveCapBytes, AttemptTempStore, skippedExpiryPage, sweepAttemptTemps,
  type AttemptTempAuthority, type AttemptTempOwner, type AttemptTempState, type AttemptTempSweepOptions } from "./attemptTempRetention";
import { laneRetentionFacts, pipelineChangeSource, pipelineRecordReader, type LaneRetentionFacts } from "@/lib/pipelines/store";
import { laneFinish, FINISHED_LANE_RETENTION_MS } from "@/lib/pipelines/laneFinish";
import type { PipelineStageAttempt } from "@/lib/pipelines/types";
import type { ProvisionStep } from "@/lib/pipelines/provisioningRecord";
import { attemptTempJournalPath, tempSweepMode } from "@/lib/tempSweep";
import { attemptTempFailureDetail } from "./attemptTempDiagnostics";
import { runUnregisteredScratchPass, unregisteredScratchSummary, type UnregisteredScratchReport } from "./unregisteredScratch";
import { writeJsonDurably } from "@/lib/state/durableJson";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { RepositoryLinkInventory, type RetainedCheckoutReads } from "./attemptTempFilesystem";
import * as attemptTempFilesystem from "./attemptTempFilesystem";
import { attributeCopyBeforeRootRetirement, sweepEvidenceCopies } from "./attemptEvidenceCopies";
import { scratchRootUseCheck } from "./attemptScratchLanes";
import { agentRegistry } from "@/lib/agent/registry";
import { finishedAgent } from "./temporaryDataProduction";
import { stateDatabaseBusy } from "@/lib/state/lockWait";
import { ATTEMPT_SCRATCH_AUDIT_INTERVAL_MS, ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS, ATTEMPT_SCRATCH_RETENTION_MS,
  attemptScratchAuditDue, attemptScratchExpiry } from "./attemptScratchPolicy";

/** The sweep helper serves every minute tick from one process. */
const checkoutReads: RetainedCheckoutReads = new Map();
const ALLOCATION_WINDOW_MS = 5_000;
/** Root work of one tick, shared by the expiry page and over-cap reclaim. */
const ROOT_BUDGET_MS = 40_000;
/** Preparation and at least one small root still get time when reclaim leads. */
const EXPIRY_RESERVE_MS = 10_000;
let openLaneCheckoutSnapshot: { stateFile: string; revision: number; candidates: Map<string, boolean>; paths: readonly string[] } | undefined;

// These steps follow checkout verification. A lane can reach one before it
// has a launch receipt, including when dependency preparation is paused.
const verifiedCheckoutSteps = new Set<ProvisionStep>(["checkingDependencies", "validatingSealedGraph",
  "preparingToolchain", "waitingForCache", "installingPrivateDependencies", "waitingForLegacyInstaller", "applyingCheckout"]);
export function establishedCheckout(lane: LaneRetentionFacts): boolean {
  const state = lane.state === "paused" ? lane.pausedState : lane.state;
  return lane.checkoutVerified === true
    || lane.runs.some(run => run.attempts.some(attempt => !attempt.historical && (!!attempt.launchId || !!attempt.retiredLaunches?.length)))
    || !!lane.provisioningJob?.step && verifiedCheckoutSteps.has(lane.provisioningJob.step)
    || !!lane.lastPassedCommit && (state === "running" || state === "needs_review");
}

function openLaneCheckouts(stateFile: string, revision: number): readonly string[] {
  const sameRevision = !!openLaneCheckoutSnapshot && openLaneCheckoutSnapshot.stateFile === stateFile
    && openLaneCheckoutSnapshot.revision === revision;
  const candidates = sameRevision ? openLaneCheckoutSnapshot!.candidates : new Map<string, boolean>();
  // The helper's memory cap rules out loading every lane whole for this.
  if (!sameRevision) for (const lane of laneRetentionFacts()) {
    if (lane.state === "draft" || lane.state === "closed" || lane.state === "completed") continue;
    const established = establishedCheckout(lane);
    for (const root of [lane.worktreeDir, lane.repoDir]) if (root) candidates.set(root, established || candidates.get(root) === true);
  }
  const previouslyEstablished = new Set(openLaneCheckoutSnapshot?.stateFile === stateFile ? openLaneCheckoutSnapshot.paths : []);
  const paths = [...candidates].filter(([root, established]) => {
    if (established || checkoutReads.has(root) || previouslyEstablished.has(root)) return true;
    try { return !!fs.lstatSync(path.join(root, ".git"), { throwIfNoEntry: false }); }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  }).map(([root]) => root).sort();
  openLaneCheckoutSnapshot = { stateFile, revision, candidates, paths };
  return openLaneCheckoutSnapshot.paths;
}

function checkoutAbsent(directory: string) {
  try { return path.isAbsolute(directory) && !fs.lstatSync(directory, { throwIfNoEntry: false }); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

export async function attemptTempAuthority(owner: AttemptTempOwner, _inventory = new RepositoryLinkInventory(), now = Date.now,
  retentionMs = FINISHED_LANE_RETENTION_MS, policy: "lane" | "attempt" | "scratch" = "lane"): Promise<AttemptTempAuthority> {
  if (!owner.pipelineId) {
    // A missing process snapshot cannot end a standalone host: reconnect and
    // resume keep its durable launch alive. Pin the keyed facts through dispatch.
    const registry = agentRegistry(), input = { launchId: owner.launchId };
    const read = () => {
      const receipt = registry.spawnReceipt(input.launchId);
      return { receipt, entry: receipt?.key ? registry.hostEntry(receipt.key) : null, pipelines: [] };
    };
    const fingerprint = (facts: ReturnType<typeof read>) => createHash("sha256").update(JSON.stringify(facts)).digest("hex");
    const facts = read(), revision = fingerprint(facts);
    const ended = facts.receipt ? finishedAgent(facts) : null;
    const expiresAt = ended === null ? null : ended + retentionMs;
    const state = !facts.receipt ? "orphan" : ended === null ? "live"
      : now() >= expiresAt! ? "expired" : "closed";
    return { state, expiresAt, revision,
      isCurrent: () => fingerprint(read()) === revision
        && (state !== "expired" || now() >= expiresAt!) };
  }
  const reader = pipelineRecordReader(owner.pipelineId), version = reader.version();
  const dependencies = policy === "scratch" ? pipelineChangeSource() : null;
  const dependencyRevision = dependencies?.revision();
  const checkouts = dependencies ? openLaneCheckouts(statePath("state.sqlite"), dependencyRevision!) : [];
  const observed = (state: AttemptTempState, expiresAt: number | null = null): AttemptTempAuthority => ({ state, expiresAt, revision: version,
    isCurrent: () => reader.version() === version && (!dependencies || dependencies.revision() === dependencyRevision)
      && (state !== "expired" || expiresAt !== null && now() >= expiresAt) });
  const pipeline = reader.read();
  if (!pipeline) return observed("orphan");
  const matches = (attempt: PipelineStageAttempt) => attempt.launchId === owner.launchId
    || attempt.retiredLaunches?.some(retired => retired.launchId === owner.launchId);
  const run = pipeline.runs.find(run => run.attempts.some(matches));
  const attempt = run?.attempts.find(matches);
  if (policy === "attempt" && !attempt) return observed("unknown");
  if (attempt?.launchId === owner.launchId && attempt.state === "running") return observed("live");
  if (policy === "scratch") {
    const expiry = attemptScratchExpiry(pipeline, owner);
    if (expiry !== null) {
      const authority = observed(now() >= expiry ? "expired" : "closed", expiry);
      // An absent consumer checkout cannot link into a settled producer.
      // Keep open producers conservative and revoke on return or read error.
      if (attempt && (pipeline.state === "completed" || pipeline.state === "closed")) {
        const missingCheckouts: string[] = [], present: string[] = [];
        for (const root of checkouts) (checkoutAbsent(root) ? missingCheckouts : present).push(root);
        if (missingCheckouts.length) return { ...authority, checkouts: present, missingCheckouts,
          isCurrent: () => authority.isCurrent() && missingCheckouts.every(checkoutAbsent) };
      }
      return { ...authority, ...(checkouts.length ? { checkouts } : {}) };
    }
    return observed(attempt || pipeline.state === "closed" || pipeline.state === "completed" ? "live" : "unknown");
  }
  if (pipeline.state === "closed" || pipeline.state === "completed") {
    const finish = laneFinish(pipeline, retentionMs);
    if (!finish.finished) return observed("live");
    return observed(now() >= finish.expiresAt ? "expired" : "closed", finish.expiresAt);
  }
  if (!attempt) return observed("unknown");
  return observed("live");
}
export async function attemptTempState(owner: AttemptTempOwner, inventory = new RepositoryLinkInventory()): Promise<AttemptTempState> {
  return (await attemptScratchAuthority(owner, inventory)).state;
}
/** The common authority above retains the evidence clock. Ordinary scratch
 * and approved scratch lists use this separate, strict completion-age clock. */
export function attemptScratchAuthority(owner: AttemptTempOwner, inventory = new RepositoryLinkInventory(), now = Date.now) {
  return attemptTempAuthority(owner, inventory, now, ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS, "scratch");
}
/** The sweep's state port. Every read that finds the lane finished also
 * records when its retention ends, including for a root that a later
 * observation holds, so the ledger can order expired roots across pages. */
export function recordingAttemptTempState(store: AttemptTempStore,
  authority: (owner: AttemptTempOwner, inventory: RepositoryLinkInventory) => Promise<AttemptTempAuthority> = attemptScratchAuthority) {
  return async (owner: AttemptTempOwner, inventory = new RepositoryLinkInventory()): Promise<AttemptTempState> => {
    const before = store.owner(owner.directory);
    const observed = await authority(owner, inventory);
    const current = store.owner(owner.directory);
    if (observed.isCurrent() && before && current?.identity === before.identity && current.released === before.released
      && current.pipelineId === owner.pipelineId && current.launchId === owner.launchId
      && current.createdAt === owner.createdAt && !!current.retainUntilClose === !!owner.retainUntilClose) {
      if (observed.state === "closed" || observed.state === "expired") store.noteRetentionEnd(owner.directory, observed);
      else { store.retainRoot(owner.directory, null); store.rootEligible(owner.directory, false); }
    }
    return observed.state;
  };
}

/** Metadata repair must not depend on a root's size, permissions or continued
 * existence. A bounded page advances independently, including open lanes
 * whose eventual finish will need a deadline. It grants no removal authority. */
export async function backfillAttemptTempRetention(store: AttemptTempStore, options: {
  authority?: (owner: AttemptTempOwner) => Promise<AttemptTempAuthority>;
  remaining?: () => number;
  limit?: number;
  audit?: true;
} = {}) {
  store.upgradeScratchRetention();
  let checked = 0, updated = 0, errors = 0, deferred = 0;
  const page = store.retentionPage(options.limit);
  for (const owner of page) {
    if ((options.remaining?.() ?? 1) <= 0) break;
    try {
      if (options.audit || owner.released && owner.pipelineId) {
        const observed = await (options.authority ?? attemptScratchAuthority)(owner);
        // The owner or its ledger binding may have changed while awaiting a read.
        const current = store.owner(owner.directory);
        if (observed.isCurrent() && current?.identity === owner.identity && current.released === owner.released && (options.audit || current.released)
          && current.pipelineId === owner.pipelineId && current.launchId === owner.launchId
          && current.createdAt === owner.createdAt && current.retainUntilClose === owner.retainUntilClose) {
          if (observed.state === "closed" || observed.state === "expired") {
            const before = store.retentionExpiry(owner.directory);
            store.noteRetentionEnd(owner.directory, observed);
            if (before !== store.retentionExpiry(owner.directory)) updated++;
          } else { const before = store.retentionExpiry(owner.directory); store.retainRoot(owner.directory, null);
            store.rootEligible(owner.directory, false); if (before !== null) updated++; }
        }
      }
    } catch (error) {
      if (stateDatabaseBusy(error) || error instanceof FileTransactionBusyError) deferred++;
      else {
        errors++;
        try { store.rootFailure(owner.directory, `retention backfill: ${error instanceof Error ? error.message : String(error)}`.slice(0, 512)); }
        catch (noteError) { if (!stateDatabaseBusy(noteError)) throw noteError; deferred++; }
      }
    }
    try { store.checkpointRetention(owner.directory); }
    catch (error) { if (!stateDatabaseBusy(error)) throw error; deferred++; break; }
    checked++;
  }
  if (options.audit && !page.length) store.completeRetentionAudit(Date.now() + ATTEMPT_SCRATCH_AUDIT_INTERVAL_MS);
  return { checked, updated, ...(errors ? { errors } : {}), ...(deferred ? { deferred } : {}) };
}

/** A committed terminal transition has the creation records it needs by lane
 * id. The feed is durable, so a helper that dies can replay the same deadlines.
 * The independent legacy audit covers missing or truncated change history. */
export function scheduleAttemptTempChanges(store: AttemptTempStore, remaining: () => number) {
  const source = pipelineChangeSource();
  let cursor = store.schedulePosition();
  const limit = 8;
  let page = source.changesAfter(cursor.revision, cursor.rowKey, limit);
  const historyGap = () => cursor.revision > page.revision || cursor.revision < page.changeFloor
    || cursor.revision === page.changeFloor && cursor.rowKey !== "";
  if (historyGap()) {
    store.scheduleCheckpoint(page.changeFloor, "", true);
    if (remaining() <= 0) return;
    cursor = store.schedulePosition();
    // Bounded pruning can leave physical rows below the advertised floor.
    // Read again from that floor so their keys cannot rewind the checkpoint.
    page = source.changesAfter(cursor.revision, cursor.rowKey, limit);
    if (historyGap()) return;
  }
  const seen = new Set<string>();
  for (const entry of page.entries) {
    if (remaining() <= 0) return;
    if (!seen.has(entry.key) && entry.valueJson) {
      let pipeline: ReturnType<typeof source.parse> | undefined;
      try { pipeline = source.parse(entry.valueJson); }
      catch (error) { console.error("[attempt temp] terminal event left for audit", error instanceof Error ? error.message : String(error)); }
      if (pipeline) store.schedulePipeline(pipeline);
    }
    seen.add(entry.key);
    store.scheduleCheckpoint(entry.revision, entry.key);
  }
  if (page.entries.length < limit && (page.entries.length || cursor.revision !== page.revision || cursor.rowKey))
    store.scheduleCheckpoint(page.revision, "");
}
function setting(raw: string | undefined, fallback: number) {
  const value = raw?.trim() ? Number(raw) : fallback;
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
type TickCondition = { mode: "on" | "dry-run"; overCap: boolean; failing: boolean; lowSpace?: boolean };
const quiet = (mode: TickCondition["mode"]): TickCondition => ({ mode, overCap: false, failing: false });
const LEGACY_LOCK_RECOVERY = "A sweep-journal claim written by the previous lock protocol has no proof that its writer ended."
  + " It is removed automatically once a scan from the initial PID namespace finds no process started at its recorded tick."
  + " Where no such scan is possible, stop every process of the previous release that could hold the journal, then remove the named claim.";
type LegacyLockAlarm = { claim: string; gap: string; at: string };
/** A sweep-journal claim the last admission could not open or verify. A
 * non-transient one stops every later admission the same way until it can
 * be read, so it is an alarm; a transient one is contention. */
type SweepClaimNote = { claim: string; reason: string; transient: boolean; at: string };
function recordedReport(file: string, mode: TickCondition["mode"]): { condition: TickCondition; retention?: unknown;
  /** The cap of a tick whose over-cap reclaim had no time to visit anything. */
  starvedCap?: number;
  /** The previous-protocol claim the last report named. It stands until a
   * tick whose admission reaches the journal decides it again. */
  legacyLock?: LegacyLockAlarm;
  /** The unverifiable claim the last report named, carried the same way. */
  sweepClaim?: SweepClaimNote;
  /** The ledger's last measured allocation and when it was measured. An
   * interrupted tick carries these forward: the ledger keeps its size. */
  ledger?: { bytes: number; capBytes?: number; measuredAt: string } } {
  try {
    const report = JSON.parse(fs.readFileSync(file, "utf8")), condition = report?.condition;
    const measuredAt = typeof report?.bytesMeasuredAt === "string" ? report.bytesMeasuredAt : report?.at;
    const legacy = report?.legacyLock, claim = report?.sweepClaim;
    const claimAt = typeof claim?.at === "string" ? claim.at : report?.at;
    return { condition: condition && typeof condition.overCap === "boolean" && typeof condition.failing === "boolean"
      ? condition : quiet(mode), retention: report?.retention,
      ...(legacy && typeof legacy === "object" && typeof legacy.claim === "string" && typeof legacy.gap === "string" && typeof legacy.at === "string"
        ? { legacyLock: { claim: legacy.claim, gap: legacy.gap, at: legacy.at } } : {}),
      ...(claim && typeof claim === "object" && typeof claim.claim === "string" && typeof claim.reason === "string"
        && typeof claim.transient === "boolean" && typeof claimAt === "string"
        ? { sweepClaim: { claim: claim.claim, reason: claim.reason, transient: claim.transient, at: claimAt } } : {}),
      ...(Number.isSafeInteger(report?.bytes) && report.bytes >= 0 && typeof measuredAt === "string" && Number.isFinite(Date.parse(measuredAt))
        ? { ledger: { bytes: report.bytes, measuredAt, ...(Number.isSafeInteger(report.capBytes) && report.capBytes >= 0 ? { capBytes: report.capBytes } : {}) } }
        : {}),
      ...(Number.isFinite(report?.retryCap) ? { starvedCap: report.retryCap }
        : !report?.ledReclaim && report?.overCap?.checked === 0 && report.overCap.ended === "budget" && Number.isFinite(report.overCap.capBytes)
          ? { starvedCap: report.overCap.capBytes } : {}) };
  } catch { /* A missing or unreadable report counts as the quiet condition. */ }
  return { condition: quiet(mode) };
}

/** Every minute tick writes fresh cleanup counters; console output remains
 * limited to removals, holds, failures and changed forecasts. */
export async function runAttemptTempSweep(ports: Pick<AttemptTempSweepOptions, "scan" | "references" | "availableBytes" | "totalBytes">, env: NodeJS.ProcessEnv = process.env) {
  const mode = tempSweepMode(env);
  if (!mode) return null;
  const started = sweepMonotonicNow(), file = statePath("attempt-temp-report.json");
  const duration = () => Math.max(0, Math.round(sweepMonotonicNow() - started));
  const previous = recordedReport(file, mode);
  const progress = { checked: 0, removed: 0, reclaimedBytes: 0 };
  // A sweep admission this tick refused behind a claim of the previous lock
  // protocol that nothing proves ended. Contention passes; this does not.
  // A tick that never reached the journal (a budget stop, a busy ledger
  // database) learned nothing new about that claim: the last report's alarm
  // stands.
  const tickStartedAt = Date.now(), journal = statePath("attempt-temp.sqlite") + ".sweep";
  const decisionsAtStart = sweepAdmissionDecisions(journal);
  const legacyLock = () => {
    if (sweepAdmissionDecisions(journal) === decisionsAtStart)
      return previous.legacyLock ? { ...previous.legacyLock, recovery: LEGACY_LOCK_RECOVERY, carried: true as const } : null;
    const refusal = sweepLegacyRefusal(journal);
    return refusal && Date.parse(refusal.at) >= tickStartedAt ? { ...refusal, recovery: LEGACY_LOCK_RECOVERY } : null;
  };
  // A claim this tick's admission could not open or verify: named with its
  // step and errno, kept, and never given the legacy claim's recovery. A
  // tick that never reached the journal carries the last report's note.
  const claimUnverifiable = (): (SweepClaimNote & { carried?: true }) | null => {
    if (sweepAdmissionDecisions(journal) === decisionsAtStart)
      return previous.sweepClaim ? { ...previous.sweepClaim, carried: true } : null;
    const refusal = sweepClaimRefusal(journal);
    return refusal && Date.parse(refusal.at) >= tickStartedAt
      ? { claim: refusal.claim, reason: refusal.reason, transient: refusal.transient, at: refusal.at } : null;
  };
  // Load passes; a claim that is unreadable for any other reason stays
  // unreadable and every sweep admission waits behind it.
  const claimText = (claim: SweepClaimNote) => claim.transient
    ? `Sweep-journal claim ${claim.claim} could not be verified (${claim.reason}); it is kept and admission retries.`
    : `Alarm sweep_claim_unverifiable: sweep-journal claim ${claim.claim} could not be verified (${claim.reason}). `
      + "It is kept, and every sweep admission waits behind it while it stays unverifiable.";
  const claimField = (claim: SweepClaimNote) => ({ claim: claim.claim, reason: claim.reason, transient: claim.transient, at: claim.at });
  const legacyField = (legacy: NonNullable<ReturnType<typeof legacyLock>>) =>
    ({ claim: legacy.claim, gap: legacy.gap, at: legacy.at, recovery: legacy.recovery });
  const interrupt = (cause: "budget" | "busy" | "failed") => {
    const legacy = legacyLock(), unverified = legacy ? null : claimUnverifiable();
    // Only a refusal this tick makes the claim the tick's reason.
    const reason = cause === "failed" ? cause : legacy && !("carried" in legacy) ? "legacy_lock_unproven"
      : unverified && !unverified.transient && !unverified.carried ? "sweep_claim_unverifiable" : cause;
    if (legacy) console.error(`[attempt temp] legacy_lock_unproven: ${legacy.claim} (${legacy.gap}); ${legacy.recovery}`);
    if (unverified) console.error(`[attempt temp] sweep_claim_unverifiable: ${unverified.claim} (${unverified.reason})`);
    // Only this tick's removal counters are unknown. The ledger's size and
    // forecast stay those of their last measurement, marked by its time.
    const ledger = previous.ledger;
    writeJsonDurably(file, { at: new Date(Date.now()).toISOString(), durationMs: duration(),
      status: reason === "failed" ? "failed" : "blocked", reason, confirmed: progress,
      condition: { mode, overCap: null, failing: true }, summary: `Attempt scratch sweep interrupted (${reason}).`
        + (legacy ? ` Alarm legacy_lock_unproven: claim ${legacy.claim} (${legacy.gap}). ${legacy.recovery}` : "")
        + (unverified ? ` ${claimText(unverified)}` : ""),
      retryCap: previous.starvedCap, ...(legacy ? { legacyLock: legacyField(legacy) } : {}),
      ...(unverified ? { sweepClaim: claimField(unverified) } : {}),
      ...(ledger ? { bytes: ledger.bytes, bytesMeasuredAt: ledger.measuredAt, ...(ledger.capBytes !== undefined ? { capBytes: ledger.capBytes } : {}) } : {}),
      ...(previous.retention !== undefined ? { retention: previous.retention } : {}) });
    return null;
  };
  if (attemptTempRemaining() <= 0) return interrupt("budget");
  const cpuStarted = process.cpuUsage();
  let store: AttemptTempStore;
  try { store = new AttemptTempStore(); }
  catch (error) {
    if (!stateDatabaseBusy(error)) { interrupt("failed"); throw error; }
    return interrupt("busy");
  }
  const checkoutFeed = CheckoutChangeFeed.open();
  try {
    let backfill: Awaited<ReturnType<typeof backfillAttemptTempRetention>> = { checked: 0, updated: 0 };
    let cleanupChildCpuSeconds = 0;
    let sourceAttributedBeforeRetirement = 0;
    const accountCpuSeconds = (seconds: number) => { if (Number.isFinite(seconds) && seconds > 0) cleanupChildCpuSeconds += seconds; };
    // Unattributed scratch goes before legacy discovery, which can add an
    // ownership marker to a root. Reserve time for registered expiry/reclaim.
    let unregistered: UnregisteredScratchReport | null = null;
    const incomplete = new Set<string>();
    let phaseErrors = 0;
    try {
      const budgetMs = attemptTempRemaining() - ROOT_BUDGET_MS;
      if (budgetMs > 0) unregistered = await runUnregisteredScratchPass(store, { mode, scan: ports.scan, references: ports.references,
        availableBytes: ports.availableBytes, budgetMs, checkoutReads, checkoutProgress: store, accountCpuSeconds });
      if (!unregistered) incomplete.add(budgetMs > 0 ? "unregistered_busy" : "unregistered_budget");
      else {
        progress.removed += unregistered.removed + unregistered.finishedInterrupted;
        if (unregistered.deferred || unregistered.deferredRoots) incomplete.add("unregistered_deferred");
      }
    } catch (error) {
      phaseErrors++;
      console.error("[attempt temp] unregistered scratch pass failed", attemptTempFailureDetail(error));
    }
    const configuredCapBytes = setting(env.LLV_ATTEMPT_TEMP_CAP_BYTES, 100 * 1024 ** 3);
    const rootsStarted = sweepMonotonicNow();
    const options: AttemptTempSweepOptions = {
      runBudgetMs: attemptTempRemaining(ROOT_BUDGET_MS),
      state: recordingAttemptTempState(store), authority: attemptScratchAuthority, evidenceAuthority: attemptTempAuthority,
      requireExpired: true, scheduledOnly: true, mode, ...ports, checkoutReads, checkoutProgress: store, checkoutFeed,
      rootInUse: scratchRootUseCheck(),
      accountCpuSeconds,
      prepare: async rootRemaining => {
        store.upgradeScratchRetention();
        // Even a shortened tick must reach a registered root. Keep the
        // normal allocation window for a full tick.
        const end = sweepMonotonicNow() + Math.min(ALLOCATION_WINDOW_MS, rootRemaining() / 2);
        const feedEnd = Math.min(end, sweepMonotonicNow() + 250);
        scheduleAttemptTempChanges(store, () => feedEnd - sweepMonotonicNow());
        if (attemptScratchAuditDue(store.schedulePosition().auditAfter, Date.now())) {
          const auditEnd = Math.min(end, sweepMonotonicNow() + 350);
          backfill = await backfillAttemptTempRetention(store, { audit: true, remaining: () => auditEnd - sweepMonotonicNow() });
        }
        const remaining = () => Math.min(rootRemaining(), end - sweepMonotonicNow());
        if (remaining() <= 0) { incomplete.add("allocation_budget"); return; }
        const due = store.allocationPage(Date.now(), 64), measurable: typeof due = [];
        for (const [index, owner] of due.entries()) {
          if (remaining() <= 0) { incomplete.add("allocation_budget"); break; }
          if (mode === "on" && store.rebindRenumberedRoot(owner)) continue;
          try {
            const before = fs.lstatSync(owner.directory, { throwIfNoEntry: false });
            if (!before && !store.recoveredTrash(owner.directory)
              && !fs.lstatSync(attemptTempJournalPath(owner.directory), { throwIfNoEntry: false })) {
              store.recordAllocation(owner, 0, Date.now() + index);
            } else if (before?.isDirectory() && `${before.dev}:${before.ino}` === owner.identity) measurable.push(owner);
            else store.recordAllocation(owner, null, Date.now() + index, false);
          } catch { store.recordAllocation(owner, null, Date.now() + index, false); }
        }
        if (measurable.length && remaining() <= 0) {
          // A slow preflight must not pin the same unmeasured prefix.
          store.recordAllocation(measurable[0]!, null, Date.now(), false);
          incomplete.add("allocation_budget");
        } else if (measurable.length) {
          // The worker reports one complete inode sample per operand. Keep
          // samples across timeouts, including links into roots it cannot read.
          const ordered = measurable.sort((a, b) =>
            (a.allocationAttemptAt ?? 0) - (b.allocationAttemptAt ?? 0) || a.directory.localeCompare(b.directory));
          const attemptedAt = Date.now();
          try {
            const observations = await attemptTempFilesystem.measureAttemptAllocations(ordered.map(owner => owner.directory), { budgetMs: Math.max(1, remaining()) });
            if (observations.size < ordered.length) incomplete.add("allocation_budget");
            if (!observations.size || [...observations.values()].includes(null)) incomplete.add("allocation_partial");
            if (!observations.size) {
              // No start marker (e.g. spawn or output failure). Rotate one
              // operand without certifying a sample or skipping its suffix.
              store.recordAllocation(ordered[0]!, null, attemptedAt, false);
            } else store.recordAllocationPage(ordered, observations, attemptedAt);
          } catch {
            incomplete.add("allocation_partial");
            // The attempt time is separate from the last successful sample.
            // Stagger equal-time failures so one oversized root cannot pin the
            // head of the next page indefinitely.
            for (const [index, owner] of ordered.entries()) store.recordAllocation(owner, null, attemptedAt + index, false);
          }
        }
      },
      beforeRootRetirement: (directory, identity) => {
        sourceAttributedBeforeRetirement += attributeCopyBeforeRootRetirement(store, directory, identity);
      },
      onRetired: (count, bytes) => console.log(`[attempt temp] retired ${count} directories, ${bytes} attributed bytes`),
      capBytes: configuredCapBytes,
      maxAgeMs: setting(env.LLV_ATTEMPT_TEMP_MAX_AGE_DAYS, 1) * 86400000,
      retentionMs: FINISHED_LANE_RETENTION_MS,
    };
    // Over its cap, the ledger reclaims finished scratch whatever the free
    // space is. This worker owns that: it already holds the measure, runs every
    // minute under a bounded budget and covers every project, while the Cleaner
    // starts on low free space and retires one project's roots.
    const rootTimeLeft = () => attemptTempRemaining(Math.max(0, ROOT_BUDGET_MS - (sweepMonotonicNow() - rootsStarted)));
    const reclaim = async (capBytes: number, leads: boolean): Promise<OverCapReport | null> => {
      try {
        return await reclaimOverCapScratch(store, { mode, scan: ports.scan, references: ports.references, checkoutReads, checkoutProgress: store, checkoutFeed,
          availableBytes: ports.availableBytes, totalBytes: ports.totalBytes, capBytes, configuredCapBytes,
          runBudgetMs: Math.min(rootTimeLeft(), leads ? ROOT_BUDGET_MS - EXPIRY_RESERVE_MS : ROOT_BUDGET_MS), leads,
          scratchAuthority: attemptScratchAuthority,
          laneAuthority: (owner, inventory) => attemptTempAuthority(owner, inventory, Date.now, 0, "attempt"),
          beforeRootRetirement: options.beforeRootRetirement, accountCpuSeconds: options.accountCpuSeconds,
          onRetired: (count, bytes) => console.log(`[attempt temp] over-cap reclaim retired ${count} directories, ${bytes} attributed bytes`) });
      } catch (error) {
        if (!(error instanceof FileTransactionBusyError) && !stateDatabaseBusy(error)) throw error;
        incomplete.add("over_cap_busy");
        return null;
      }
    };
    // The expiry page goes first. After a tick in which it left reclaim no time
    // at all, reclaim goes first once, so neither can starve the other.
    const leading = previous.starvedCap !== undefined && store.bytes() > previous.starvedCap;
    // The previous report controls scheduling only. Deletion authority uses
    // the current disk-adjusted cap, as does the ordinary expiry page.
    const led = leading ? await reclaim((() => {
      try {
        const { freeBytes, totalBytes } = attemptScratchSpace(store, ports.availableBytes, ports.totalBytes);
        return attemptTempEffectiveCapBytes(configuredCapBytes, store.bytes(), freeBytes, totalBytes);
      } catch { return configuredCapBytes; } // Unavailable space uses the configured cap, as the expiry page does.
    })(), true) : null;
    const count = (phase: typeof progress) => {
      progress.checked += phase.checked;
      if (mode === "on") progress.removed += phase.removed;
      progress.reclaimedBytes += phase.reclaimedBytes;
    };
    if (led) count(led);
    const expiryBudget = rootTimeLeft();
    if (expiryBudget <= 0) incomplete.add("expiry_budget");
    const roots = expiryBudget <= 0 ? skippedExpiryPage(store, options)
      : await sweepAttemptTemps(store, { ...options, runBudgetMs: expiryBudget }).catch(error => {
        if (!(error instanceof FileTransactionBusyError) || !led) throw error;
        incomplete.add("expiry_busy");
        return skippedExpiryPage(store, options);
      });
    count(roots);
    if (rootTimeLeft() <= 0 || roots.checked >= (roots.rootPageLimit ?? Infinity)) incomplete.add("expiry_budget");
    // A tick that ran the ledger's own pressure pass has already served the cap.
    const followed = !leading && !roots.pressure && roots.bytes > roots.capBytes ? await reclaim(roots.capBytes, false) : null;
    if (expiryBudget > 0 && !incomplete.has("expiry_busy") && roots.bytes <= roots.capBytes) store.resetOverCap();
    const overCap = led ?? followed;
    if (followed) count(followed);
    if (overCap?.blocked) incomplete.add("over_cap_busy");
    else if (overCap?.ended === "budget") incomplete.add("over_cap_budget");
    if (attemptTempRemaining() <= 0) incomplete.add("copies_budget");
    const copies = await sweepEvidenceCopies(store, { ...options, authority: attemptTempAuthority }, { agentCopiesManagedSeparately: true })
      .catch(error => {
        if (error instanceof FileTransactionBusyError || stateDatabaseBusy(error)) incomplete.add("copies_busy");
        else { incomplete.add("copies_failed"); phaseErrors++; }
        return { adopted: 0, sourceAttributed: 0, checked: 0, inspected: 0, removed: 0, removedBytes: 0,
          errors: 0, unattributed: store.unattributedCopies() };
      });
    if (mode === "on") progress.removed += copies.removed;
    copies.sourceAttributed += sourceAttributedBeforeRetirement;
    const cpu = process.cpuUsage(cpuStarted);
    const cleanup = store.cleanupMetrics(Date.now(), roots.reclaimedBytes + (overCap?.reclaimedBytes ?? 0),
      (cpu.user + cpu.system) / 1e6 + cleanupChildCpuSeconds);
    // The tick's totals cover both paths; `overCap` keeps its own share.
    const bytes = store.bytes();
    // Keep the outcome from the last phase that actually ran for each path:
    // leading reclaim precedes expiry, while follow-up reclaim comes after it.
    const classifiedRows = leading
      ? [...overCap?.outcomes ?? [], ...roots.outcomes]
      : [...roots.outcomes, ...overCap?.outcomes ?? []];
    const classified = new Map(classifiedRows.map(row => [row.directory, row]));
    const accounted = [...classified.values()].filter(row => mode === "dry-run" || row.disposition !== "removed").reduce((sum, row) => sum + row.bytes, 0);
    const registered = [...classified.values()];
    const stageScratch = {
      removed: mode === "on" ? registered.filter(row => row.disposition === "removed").length
        + (unregistered?.removed ?? 0) + (unregistered?.finishedInterrupted ?? 0) : 0,
      held: registered.filter(row => row.disposition !== "removed" && row.disposition !== "deferred" && row.reasonCode !== "root_missing").length
        + (unregistered?.held ?? 0),
      deferred: registered.filter(row => row.disposition === "deferred").length + (unregistered?.deferredRoots ?? 0),
    };
    const totals = (kind: typeof registered[number]["disposition"]) => {
      const rows = registered.filter(row => row.disposition === kind);
      return { count: rows.length, bytes: rows.reduce((sum, row) => sum + row.bytes, 0) };
    };
    const live = totals("live"), evidence = totals("evidence"), operator = totals("operator"), other = totals("held");
    const deferred = totals("deferred"), failed = totals("failed");
    // Every root this tick kept, on either path, by outcome and named reason.
    const keptReasons: Record<string, Record<string, { count: number; bytes: number }>> = {};
    for (const row of registered) {
      if (row.disposition === "removed" || row.reasonCode === "root_missing") continue;
      const kept = (keptReasons[row.disposition] ??= {})[row.reasonCode] ??= { count: 0, bytes: 0 };
      kept.count++; kept.bytes += row.bytes;
    }
    const uncertain = new Set(["allocation_incomplete", "process_scan_unverified", "checkout_unreadable", "operator_permissions",
      "proof_unavailable", "recovery_owner_unknown"]);
    const observationErrors = registered.filter(row => uncertain.has(row.reasonCode)).length
      + (unregistered?.kept.process_scan_unverified ?? 0) + Number(roots.spaceError !== null)
      + Number(incomplete.has("allocation_partial"));
    const legacy = legacyLock(), unverified = legacy ? null : claimUnverifiable();
    if (legacy) incomplete.add("legacy_lock_unproven");
    const claimAlarm = unverified !== null && !unverified.transient;
    if (claimAlarm) incomplete.add("sweep_claim_unverifiable");
    if (deferred.count || backfill.deferred) incomplete.add("deferred");
    if (observationErrors) incomplete.add("unverified");
    const errors = phaseErrors + roots.errors + (overCap?.errors ?? 0) + (backfill.errors ?? 0) + (unregistered?.errors ?? 0);
    const status = errors || copies.errors ? "failed" : incomplete.size ? "partial" : "completed";
    const report = { ...roots, stageScratch, errors, observationErrors, copies, backfill, status, mode, ledReclaim: leading,
      ...(legacy ? { legacyLock: legacyField(legacy) } : {}), ...(unverified ? { sweepClaim: claimField(unverified) } : {}),
      incomplete: [...incomplete], durationMs: duration(), outcomes: registered, blocked: store.blockedRoots(),
      held: live.count + evidence.count + operator.count + other.count, otherHeldBytes: other.bytes,
      liveHeld: live.count, liveHeldBytes: live.bytes, operatorHeld: operator.count, operatorHeldBytes: operator.bytes,
      evidenceHeld: evidence.count, evidenceHeldBytes: evidence.bytes, failedBytes: failed.bytes,
      deferred: deferred.count, deferredBytes: deferred.bytes,
      checked: roots.checked + (overCap?.checked ?? 0),
      removed: roots.removed + (overCap?.removed ?? 0), removedBytes: roots.removedBytes + (overCap?.removedBytes ?? 0),
      reclaimedBytes: roots.reclaimedBytes + (overCap?.reclaimedBytes ?? 0), rebound: roots.rebound + (overCap?.rebound ?? 0),
      bytes, overCapBytes: Math.max(0, bytes - roots.capBytes), unexaminedBytes: Math.max(0, bytes - accounted),
      expiryPage: { checked: roots.checked, removed: roots.removed, removedBytes: roots.removedBytes },
      expiredRemaining: store.expiredRemaining(Date.now()), keptReasons, overCap, cleanup, unregistered,
      retention: { ...store.retention(Date.now(), options.retentionMs), scratchPeriodDays: ATTEMPT_SCRATCH_RETENTION_MS / 86400000,
        evidencePeriodDays: FINISHED_LANE_RETENTION_MS / 86400000 } };
    const condition: TickCondition = { mode, overCap: report.overCapBytes > 0, ...(report.lowSpace ? { lowSpace: true } : {}),
      failing: status === "failed" || observationErrors > 0 || legacy !== null || claimAlarm };
    const changed = JSON.stringify(previous.condition) !== JSON.stringify(condition);
    const forecastChanged = previous.retention !== undefined && JSON.stringify(previous.retention) !== JSON.stringify(report.retention);
    const noteworthy = overCap || report.rebound || unregistered?.removed || unregistered?.finishedInterrupted || unregistered?.errors || unregistered?.trigger || unregistered?.deferred
      || report.pass || report.adopted || report.operatorHeld || report.removed || copies.removed || copies.sourceAttributed || report.errors || copies.errors
      || report.spaceError || report.lowSpace || report.deferred || report.overCapBytes || changed || forecastChanged
      || report.retention.dueBytes || report.retention.upcomingBytes || legacy || claimAlarm;
    {
      const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;
      const minutes = (ms: number) => `${(ms / 60000).toFixed(1)} min`;
      const pass = report.pass, last = report.lastPass, full = report.lastFullPass;
      // A recorded pass that ended when pressure cleared is history. While the
      // ledger is over its cap, the report says what is happening to it now.
      const history = last && !(report.overCapBytes && last.ended === "pressure-cleared") ? last : null;
      const passText = (pass ? `Pressure pass at ${pass.position} of ${pass.total} roots${pass.ended === "complete" ? " (complete)" : pass.ended ? " (ended: pressure cleared)" : ""} `
        + `after ${pass.ticks} ticks and ${minutes(pass.elapsedMs)}; ${mode === "dry-run" ? "would remove" : "removed"} ${pass.removed} roots (${gb(pass.removedBytes)}) in this pass. ` : "")
        + (history ? `Last pass ${history.ended === "complete" ? "completed" : "ended when pressure cleared"} in ${minutes(history.durationMs)} over ${history.ticks} ticks, `
          + `${history.visited} visits, ${history.removed} roots removed (${gb(history.removedBytes)}), on ${new Date(history.endedAt).toISOString()}. ` : "")
        + (full && last?.ended !== "complete" ? `Last full pass completed in ${minutes(full.durationMs)} over ${full.ticks} ticks. ` : "");
      const reasons = (rows: Record<string, { count: number; bytes: number }>) => Object.entries(rows)
        .sort((a, b) => b[1].bytes - a[1].bytes || b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .map(([code, row]) => `${row.count} ${code} (${gb(row.bytes)})`).join(", ");
      const kept = reasons(overCap?.held ?? {});
      const label: Record<string, string> = { live: "held live", evidence: "held by evidence", operator: "held for the operator", held: "other holds" };
      const keptText = Object.entries(keptReasons).map(([kind, rows]) => `${label[kind] ?? kind}: ${reasons(rows)}`).join("; ");
      const overCapState = !overCap ? "" : overCap.ended === "cleared" ? (mode === "dry-run" ? "the preview reached the cap" : "reclaim reached its target")
        : overCap.ended === "budget" ? "the next tick continues from here" : "the scheduled round ended";
      const overCapText = !overCap ? "" : `Over-cap reclaim started ${gb(overCap.startBytes)} against a cap of ${gb(overCap.capBytes)}, visited ${overCap.checked} roots oldest finish first and `
        + `${mode === "dry-run" ? "would remove" : "removed"} ${overCap.removed} (${gb(overCap.removedBytes)}); ${overCapState}`
        + `${report.overCapBytes ? `; still over by ${gb(report.overCapBytes)}` : ""}`
        + `${overCap.absent ? `; ${overCap.absent} directories already gone no longer count` : ""}`
        + `${kept ? `. Kept: ${kept}` : ""}. `;
      const pathText = `expiry page ${roots.removed} roots (${gb(roots.removedBytes)}), over-cap reclaim ${overCap?.removed ?? 0} roots (${gb(overCap?.removedBytes ?? 0)})`;
      const u = report.unregistered, expired = report.expiredRemaining;
      const unregisteredText = u ? unregisteredScratchSummary(u, mode, gb) : "";
      const summary = `Attempt scratch tick ${status} in ${report.durationMs} ms. ${observationErrors} incomplete observations. `
        + (legacy ? `Alarm legacy_lock_unproven: claim ${legacy.claim} (${legacy.gap}). ${legacy.recovery} ` : "")
        + (unverified ? `${claimText(unverified)} ` : "")
        + passText + overCapText + unregisteredText + `${report.lowSpace ? "Scratch free space is below the working reserve. " : ""}`
        + `${report.spaceError ? `Scratch free-space observation failed: ${report.spaceError}. ` : ""}`
        + `This tick checked ${report.checked} registered roots. Recorded allocation ${gb(report.bytes)}; cap ${gb(report.capBytes)}; ${mode === "dry-run" ? "would reclaim" : "reclaimed"} ${gb(report.removedBytes)} attributed (${pathText}); `
        + `budget deferred ${gb(report.deferredBytes)}; held live ${gb(report.liveHeldBytes)}; held by evidence ${gb(report.evidenceHeldBytes)}; `
        + `held for the operator ${gb(report.operatorHeldBytes)}; other holds ${gb(report.otherHeldBytes)}; failed ${gb(report.failedBytes)}; outside this page ${gb(report.unexaminedBytes)}. `
        + `${report.blocked.roots} roots in the ledger (${gb(report.blocked.bytes)}) hold directories this user cannot remove; they are listed under "blocked". `
        + `${expired.roots} expired roots remain (${gb(expired.bytes)}), ${expired.waiting} of them waiting for a retry. `
        + `automatic copies reclaimed ${gb(copies.removedBytes)}; unattributed copies retained ${gb(copies.unattributed.bytes)}; `
        + `${copies.sourceAttributed} legacy copies matched registered scratch this tick. `
        + `${keptText ? `Reasons this tick: ${keptText}. ` : ""}`
        + "Hold categories describe this page; unexamined allocation still needs classification.";
      const at = new Date(Date.now()).toISOString();
      writeJsonDurably(file, { at, bytesMeasuredAt: at, condition, summary, ...report });
      if (noteworthy) console.log(`[attempt temp] ${status}, ${observationErrors} incomplete observations, ${mode === "dry-run" ? "would remove" : "removed"} ${report.removed} directories, ${report.removedBytes} bytes `
        + `(expiry page ${roots.removed} directories, ${roots.removedBytes} bytes; over-cap reclaim ${overCap?.removed ?? 0} directories, ${overCap?.removedBytes ?? 0} bytes${overCap ? `, ${overCap.checked} visited, ${overCap.ended}${kept ? `, kept ${kept}` : ""}` : ""}); `
        + `${expired.roots} expired roots remain (${expired.bytes} bytes), ${expired.waiting} waiting for a retry; `
        + (report.rebound ? `${report.rebound} roots bound again after a device renumber; ` : "")
        + `${report.deferred} budget deferred (${report.deferredBytes} bytes); ${report.liveHeld} held live (${report.liveHeldBytes} bytes); `
        + `${report.evidenceHeld} held by evidence (${report.evidenceHeldBytes} bytes); ${report.operatorHeld} held for the operator (${report.operatorHeldBytes} bytes); `
        + `${report.held - report.liveHeld - report.evidenceHeld - report.operatorHeld} other holds (${report.otherHeldBytes} bytes); `
        + `${report.errors + copies.errors} errors (${report.failedBytes} root bytes); ${report.unexaminedBytes} bytes outside this page; ${report.overCapBytes} measured bytes over cap; `
        + `${copies.removed} automatic copies removed, ${copies.unattributed.count} unattributed copies retained`
        + (keptText ? `; reasons: ${keptText}` : "")
        + (pass ? `; pass ${pass.position}/${pass.total} roots, ${pass.ticks} ticks, ${pass.removed} roots (${pass.removedBytes} bytes) removed this pass${pass.ended ? `, ${pass.ended}` : ""}` : "")
        + (history ? `; last pass ${history.ended} in ${history.durationMs} ms over ${history.ticks} ticks, ${history.removed} roots (${history.removedBytes} bytes) removed` : "")
        + (full ? `; last full pass ${full.durationMs} ms` : "")
        + (u ? `; unregistered scratch ${u.found} roots, ${u.examined} examined, ${u.removed + u.finishedInterrupted} removed (${u.removedBytes} bytes), ${u.errors} errors${u.trigger ? `, trigger ${u.trigger}` : ""}${u.deferred ? `, ${u.deferred}` : ""}` : ""));
    }
    return report;
  } catch (error) {
    if (error instanceof FileTransactionBusyError || stateDatabaseBusy(error))
      return interrupt(attemptTempRemaining() <= 0 ? "budget" : "busy");
    interrupt("failed");
    throw error;
  } finally { checkoutFeed?.close(); store.close(); }
}
