import { yieldToRuntime } from "@/lib/cooperative";
import { startupDiagnostic } from "@/lib/startupDiagnostics";
import { statePath } from "@/lib/configDir";
import { performanceSpans } from "@/lib/performanceSpans";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { assertOperationLease, awaitLeasedOperation, withoutOperationLease } from "@/lib/operationLease";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { requestPipelineTick } from "./controllerSignal";
import { findControllerPipeline, PipelineStoreError, selectPipelineControllerHandoffWaits } from "./store";
import type { ProvisioningStepView } from "./provisioningRecord";

type ProvisioningGitStep = "common-directory" | "fetch" | "worktree-add";
type ProvisioningPhase =
  | { phase: "accepted"; admission: "direct" | "queued" }
  | { phase: "scheduler-selected" | "state-validated" | "first-attempt" }
  | { phase: "toolchain-ready" }
  | { phase: "step"; view: ProvisioningStepView }
  | { phase: "git-started"; step: ProvisioningGitStep }
  | { phase: "git-finished"; step: ProvisioningGitStep; status: "ok" | "failed" | "cancelled" };

export function reportProvisioningPhase(pipelineId: string, phase: ProvisioningPhase, at = new Date().toISOString()): void {
  startupDiagnostic("info", `[flow pipeline provisioning] ${JSON.stringify({ pipelineId, at, ...phase })}`);
}

const host = globalThis as typeof globalThis & {
  __llvPipelineControllerJobs?: Map<string, Promise<void>>;
  __llvPipelineControllerJobChanges?: Set<string>;
  __llvPipelineControllerActiveJobs?: Set<string>;
  __llvPipelineCapacityWaitOrigins?: Map<string, Map<HandoffPool, Map<string, string>>>;
  __llvPipelineCapacityGrants?: Map<string, symbol>;
  __llvPipelineCapacityReadWaits?: Map<string, Map<string | undefined, CapacityReadWait>>;
  __llvPipelineControllerJobResumes?: Map<string, () => void>;
};
const jobs = host.__llvPipelineControllerJobs ??= new Map<string, Promise<void>>();
const changes = host.__llvPipelineControllerJobChanges ??= new Set<string>();
const active = host.__llvPipelineControllerActiveJobs ??= new Set(jobs.keys());
const resumes = host.__llvPipelineControllerJobResumes ??= new Map<string, () => void>();
export function takePipelineControllerJobChanges(): boolean { return changes.delete(statePath("pipelines")); }
type JobKind = "settlement" | "provisioning" | "publication" | "cloud-export";
const key = (id: string, kind: JobKind) => JSON.stringify([statePath("pipelines"), id, ...(kind === "settlement" ? [] : [kind])]);
export const PIPELINE_CONTROLLER_MAX_JOBS = 4;
const jobKind = (identity: string): JobKind => JSON.parse(identity)[2] ?? "settlement";
const freeSlots = (kind: JobKind) => PIPELINE_CONTROLLER_MAX_JOBS - [...active].filter(identity => jobKind(identity) === kind).length;
const hasCapacity = (kind: JobKind) => freeSlots(kind) > 0;
type HandoffPool = "settlement" | "publication";
type CapacityReadWait = { retry?: ReturnType<typeof setTimeout>; peerTurn?: HandoffPool };
const waiters = host.__llvPipelineCapacityWaitOrigins ??= new Map<string, Map<HandoffPool, Map<string, string>>>();
const grants = host.__llvPipelineCapacityGrants ??= new Map<string, symbol>();
const readWaits = host.__llvPipelineCapacityReadWaits ??= new Map<string, Map<string | undefined, CapacityReadWait>>();
const handoffCapacity = (kind: HandoffPool) => hasCapacity("settlement") && (kind === "settlement" || hasCapacity("publication"));
const localPools = () => waiters.get(statePath("pipelines"));

export const handoffWaitDetail = (pool: HandoffPool) => `passed-stage handoff waiting for the ${pool} pool since `;
export const controllerJobRunning = (id: string, kind: JobKind) => jobs.has(key(id, kind));

type WaitEntry = readonly [id: string, since: string];
const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const waitOrder = ([id, since]: WaitEntry, [otherId, otherSince]: WaitEntry) =>
  compare(since, otherSince) || compare(id, otherId);

export function deferredControllerCapacityLanes(): readonly string[] {
  return [...(readWaits.get(statePath("pipelines"))?.keys() ?? [])].filter(id => id !== undefined);
}

export function retryControllerCapacityRead(id?: string, peerTurn?: HandoffPool): void {
  const root = statePath("pipelines");
  const waits = readWaits.get(root) ?? new Map<string | undefined, CapacityReadWait>();
  const wait = waits.get(id) ?? {};
  wait.peerTurn ??= peerTurn;
  if (wait.retry) return;
  waits.set(id, wait);
  readWaits.set(root, waits);
  withoutOperationLease(() => {
    wait.retry = setTimeout(() => {
      delete wait.retry;
      if (!wait.peerTurn) clearCapacityReadWait(root, waits, id);
      if (statePath("pipelines") === root) requestPipelineTick();
    }, 1_000);
    wait.retry.unref?.();
  });
}

function clearCapacityReadWait(root: string, waits: Map<string | undefined, CapacityReadWait>, id: string | undefined): void {
  waits.delete(id);
  if (!waits.size) readWaits.delete(root);
}

/** A peer admission or a complete empty search spends the opportunity.
 * The retry timer remains independent of that event. */
function completeCapacityPeerTurns(pool: HandoffPool, entries: Iterable<[string | undefined, CapacityReadWait]>, peer?: string): string[] {
  const root = statePath("pipelines");
  const waits = readWaits.get(root);
  const completed: string[] = [];
  let wake = false;
  if (!waits) return completed;
  for (const [id, wait] of entries) {
    if (id === undefined || id === peer || waits.get(id) !== wait || wait.peerTurn !== pool) continue;
    delete wait.peerTurn;
    completed.push(id);
    if (!wait.retry) {
      clearCapacityReadWait(root, waits, id);
      wake = true;
    }
  }
  if (wake) withoutOperationLease(requestPipelineTick);
  return completed;
}

function canTakeHandoff(id: string, pool: HandoffPool, forWake = false): boolean {
  const wait = readWaits.get(statePath("pipelines"))?.get(id);
  if (wait?.retry || !forWake && wait?.peerTurn) return false;
  const available = (kind: HandoffPool) => !controllerJobRunning(id, kind) && !active.has(key(id, kind));
  return available("settlement") && (pool === "settlement" || available("publication"));
}

/** These are scheduling hints only. The committing cursor and pending receipt
 * own restart recovery. A delayed handoff always re-enters normal selection. */
export function controllerCapacityAvailable(id: string, kind: JobKind): boolean {
  // Long exports have their own four slots. Pause/resume still leaves a
  // single owner of the lane while an observation or export is in flight.
  if (kind === "cloud-export") return hasCapacity(kind) && !controllerJobRunning(id, "settlement");
  if (kind === "settlement" && controllerJobRunning(id, "cloud-export")) return false;
  if (grants.has(key(id, kind))) return true;
  const free = freeSlots(kind);
  if (free <= 0 || kind === "provisioning") return free > 0;
  if (readWaits.get(statePath("pipelines"))?.has(id)) return false;
  const queued = localPools()?.get(kind);
  if (!queued?.size) return true;
  // A publication handoff first needs a settlement job. Only contenders
  // that could occupy both slots can displace an independent publisher.
  if (kind === "publication" && freeSlots("settlement") < free) return true;
  const since = queued.get(id);
  let reserved = 0;
  for (const contender of queued) {
    if (since !== undefined && waitOrder(contender, [id, since]) >= 0) continue;
    if (canTakeHandoff(contender[0], kind) && ++reserved >= free) return false;
  }
  return true;
}

export function waitForControllerCapacity(id: string, kind: HandoffPool, since: string): void {
  if (controllerJobRunning(id, kind)) return;
  forgetControllerCapacityWait(id, kind === "settlement" ? "publication" : "settlement");
  rememberCapacityWait(id, kind, since);
  if (handoffCapacity(kind) && canTakeHandoff(id, kind)) withoutOperationLease(requestPipelineTick);
}

function rememberCapacityWait(id: string, kind: HandoffPool, since: string): void {
  const root = statePath("pipelines");
  const pools = waiters.get(root) ?? new Map<HandoffPool, Map<string, string>>();
  const queued = pools.get(kind) ?? new Map<string, string>();
  queued.set(id, since);
  pools.set(kind, queued);
  waiters.set(root, pools);
}

export function forgetControllerCapacityWait(id: string, kind: HandoffPool): void {
  const root = statePath("pipelines");
  const pools = localPools();
  const queued = pools?.get(kind);
  if (!queued?.delete(id)) return;
  if (!queued.size) pools!.delete(kind);
  if (pools?.size === 0) waiters.delete(root);
  const reads = readWaits.get(root);
  const wait = reads?.get(id);
  if (reads && wait?.peerTurn === kind) {
    delete wait.peerTurn;
    if (!wait.retry) clearCapacityReadWait(root, reads, id);
  }
}

/** Each pool gets one priority selection. The remaining scheduler budget
 * still serves the durable dirty, due and fair walks. */
export async function takeControllerCapacityGrants(excluded: readonly string[], skipped: string[] = []) {
  const root = statePath("pipelines");
  const yielding = [...(readWaits.get(root) ?? [])].filter(([, wait]) => wait.peerTurn);
  const selected: Array<{ id: string; deferRead: () => void; release: (wake?: boolean) => void }> = [];
  const restore = async (kind: HandoffPool, skip: readonly string[]) => {
    const waits = await awaitLeasedOperation("selectPipelineControllerHandoffWaits", () =>
      selectPipelineControllerHandoffWaits(handoffWaitDetail(kind), [...skip, ...deferredControllerCapacityLanes()], PIPELINE_CONTROLLER_MAX_JOBS));
    for (const [id, since] of waits) rememberCapacityWait(id, kind, since);
    return waits;
  };
  // Restore durable priority before ordinary selection. Even a full pool
  // needs a header so an unchanged release knows that it has waiters.
  const restored = new Map<HandoffPool, readonly WaitEntry[]>();
  for (const kind of ["settlement", "publication"] as const) {
    restored.set(kind, await restore(kind, excluded));
  }
  const pools = localPools();
  if (!pools) return selected;
  const candidates: Array<{ kind: HandoffPool; id: string; since: string }> = [];
  for (const kind of [...pools.keys()]) {
    if (!handoffCapacity(kind)) continue;
    const skip = new Set(excluded);
    let restoredPage = restored.get(kind)!;
    for (;;) {
      let candidate: WaitEntry | undefined;
      const last = restoredPage.length === PIPELINE_CONTROLLER_MAX_JOBS ? restoredPage.at(-1) : undefined;
      for (const entry of [...(localPools()?.get(kind) ?? [])].sort(waitOrder)) {
        if (last && waitOrder(entry, last) > 0) break;
        const [id, since] = entry;
        if (skip.has(id)) continue;
        skip.add(id);
        if (!canTakeHandoff(id, kind)) continue;
        const lane = await awaitLeasedOperation("findControllerCapacityWaiter", () => findControllerPipeline(id, 0)).catch(error => {
          assertOperationLease();
          if (!(error instanceof PipelineStoreError || error instanceof FileTransactionBusyError || error instanceof StateSnapshotChangedError)) throw error;
          if (localPools()?.get(kind)?.get(id) === since) {
            console.warn("[pipelines] deferring capacity waiter; candidate unreadable", error);
            retryControllerCapacityRead(id);
          }
          return undefined;
        });
        if (lane !== undefined && localPools()?.get(kind)?.get(id) === since) {
          if (lane?.state === "running" && !lane.closedAt && !lane.hiddenAt && lane.cursor?.state === "committing"
            && lane.stateDetail === handoffWaitDetail(kind) + since && lane.delivery?.operation?.state !== "running"
            && (kind === "settlement" || (lane.delivery?.active && lane.delivery.operation?.state === "pending"))) {
            candidate = [id, since];
            break;
          }
          forgetControllerCapacityWait(id, kind);
        }
        await yieldToRuntime();
        assertOperationLease();
      }
      if (candidate) {
        const [id, since] = candidate;
        candidates.push({ kind, id, since });
        break;
      }
      if (!last) {
        // An empty search completes the turn here, even if unrelated work
        // later expires the pass. The ordinary walk still skips these lanes.
        if (handoffCapacity(kind)) skipped.push(...completeCapacityPeerTurns(kind, yielding));
        break;
      }
      for (const [id] of restoredPage) skip.add(id);
      restoredPage = await restore(kind, [...skip]);
    }
  }
  // Acquire together after all fallible reads. Keep the queue entry until
  // the named job actually starts, including across a failed work selection.
  for (const { kind, id, since } of candidates) {
    const currentPools = localPools();
    if (!currentPools) continue;
    const queued = currentPools.get(kind);
    if (!queued || queued.get(id) !== since || !handoffCapacity(kind) || !canTakeHandoff(id, kind)) continue;
    const identities = [key(id, "settlement")];
    if (kind === "publication") identities.push(key(id, kind));
    const token = Symbol();
    for (const identity of identities) {
      active.add(identity);
      grants.set(identity, token);
    }
    currentPools.delete(kind);
    currentPools.set(kind, queued);
    selected.push({ id, deferRead() {
      retryControllerCapacityRead(id, kind);
    }, release(wake = true) {
      const unused = identities.filter(identity => grants.get(identity) === token);
      if (!unused.length) return;
      for (const identity of unused) {
        grants.delete(identity);
        active.delete(identity);
      }
      resumeWaitingJobs(wake);
    } });
  }
  return selected;
}

function resumeWaitingJobs(wake = true): void {
  for (const [identity, resume] of resumes) {
    if (!hasCapacity(jobKind(identity))) continue;
    resumes.delete(identity);
    active.add(identity);
    resume();
  }
  if (!wake) return;
  for (const kind of ["settlement", "publication"] as const) {
    const queued = localPools()?.get(kind);
    if (queued && handoffCapacity(kind) && [...queued.keys()].some(id => canTakeHandoff(id, kind, true))) {
      withoutOperationLease(requestPipelineTick);
      break;
    }
  }
}
export function pipelineControllerJobLanes(): string[] {
  const root = statePath("pipelines");
  return [...new Set([...jobs.keys()].flatMap(value => { const [directory, id] = JSON.parse(value); return directory === root ? [id] : []; }))];
}

/** The persisted provisioning row or committing cursor owns restart recovery.
 * This owner holds only scheduling custody. The existing executors retain
 * their kernel locks, inherited child descriptors and durable receipts until
 * every child and checkpoint settles, including after a phase deadline. */
export function startPipelineControllerJob(id: string, run: (waitOutsideCapacity: (wait: Promise<void>, signal?: AbortSignal) => Promise<void>, takeExportSlot: () => boolean) => Promise<unknown>, version: () => Promise<string>, kind: JobKind = "settlement"): boolean {
  assertOperationLease();
  const identity = key(id, kind);
  // Publishers can wait on CPU admission for minutes. Settlement and
  // provisioning each retain their own bounded capacity while they wait.
  if (jobs.has(identity) || !controllerCapacityAvailable(id, kind)) return false;
  const root = statePath("pipelines");
  const queued = localPools();
  const pendingReads = readWaits.get(root);
  const handoff = kind === "settlement" || kind === "publication";
  if (pendingReads && handoff) {
    if (kind === "settlement" && queued?.get("settlement")?.has(id))
      completeCapacityPeerTurns("settlement", pendingReads, id);
    if (grants.has(key(id, "publication")) || kind === "publication" && queued?.get("publication")?.has(id))
      completeCapacityPeerTurns("publication", pendingReads, id);
  }
  grants.delete(identity);
  active.add(identity);
  // A running poll discovers it needs a transfer only after admission.
  // Keep the original job (and its lane exclusion and waiters) until it
  // settles, but charge the rest of that job to the shared export pool.
  let slot = identity;
  const takeExportSlot = () => {
    if (kind !== "settlement" || slot !== identity || !hasCapacity("cloud-export")) return false;
    active.delete(identity);
    slot = key(id, "cloud-export");
    active.add(slot);
    resumeWaitingJobs();
    return true;
  };
  let finished = false;
  const waitOutsideCapacity = async (wait: Promise<void>, signal?: AbortSignal) => {
    // Keep scheduling custody while a repository predecessor owns the work.
    // Its completion must reacquire capacity before this job can execute again.
    active.delete(identity);
    resumeWaitingJobs();
    try { await wait; }
    finally {
      // A caller that gave up stops queueing: it only has its outcome to
      // record. A job that already ended must not take a slot again.
      if (!finished) await new Promise<void>(resolve => {
        const resume = () => { signal?.removeEventListener("abort", abandon); resolve(); };
        const abandon = () => { if (resumes.delete(identity)) { active.add(identity); resume(); } };
        resumes.set(identity, resume);
        signal?.addEventListener("abort", abandon, { once: true });
        resumeWaitingJobs();
        if (signal?.aborted) abandon();
      });
    }
  };
  let changed = false;
  const job = withoutOperationLease(() => yieldToRuntime().then(() => withViewerOperation(kind === "provisioning" ? "pipelines.provisioning" : "pipelines.controller-job", () =>
    performanceSpans.wait("controller.job-wait", async () => {
      let before: string;
      try { before = await version(); }
      catch (error) {
        const pools = localPools();
        // A publication waiter can also be entering its settlement job.
        if ((kind === "settlement" && pools?.get("settlement")?.has(id))
          || (handoff && pools?.get("publication")?.has(id))) retryControllerCapacityRead(id);
        throw error;
      }
      if (handoff) forgetControllerCapacityWait(id, kind);
      try { await run(waitOutsideCapacity, takeExportSlot); }
      finally {
        try { changed = await version() !== before; }
        catch (error) { console.error("[pipelines] controller job result revision unavailable", error); }
      }
    })))
    .catch(error => console.error("[pipelines] controller job failed; durable intent retained", error))
    .finally(() => {
      finished = true;
      resumes.delete(identity);
      jobs.delete(identity);
      active.delete(slot);
      resumeWaitingJobs();
      if (changed) {
        changes.add(root);
        while (changes.size > 8) changes.delete(changes.values().next().value!);
        requestPipelineTick();
      }
    }));
  jobs.set(identity, job);
  return true;
}

/** Includes failure before the admitted callback starts. */
export function waitForPipelineControllerJob(id: string, kind: JobKind): Promise<void> {
  return jobs.get(key(id, kind)) ?? Promise.resolve();
}

/** Used for shutdown diagnostics and replay settlement, never phase completion. */
export async function settlePipelineControllerJobs(): Promise<void> {
  const root = statePath("pipelines");
  await Promise.all([...jobs].filter(([identity]) => JSON.parse(identity)[0] === root).map(([, job]) => job));
}
