import { yieldToRuntime } from "@/lib/cooperative";
import { startupDiagnostic } from "@/lib/startupDiagnostics";
import { statePath } from "@/lib/configDir";
import { performanceSpans } from "@/lib/performanceSpans";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { assertOperationLease, withoutOperationLease } from "@/lib/operationLease";
import { requestPipelineTick } from "./controllerSignal";
import { findControllerPipeline } from "./store";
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
  __llvPipelineControllerJobResumes?: Map<string, () => void>;
};
const jobs = host.__llvPipelineControllerJobs ??= new Map<string, Promise<void>>();
const changes = host.__llvPipelineControllerJobChanges ??= new Set<string>();
const active = host.__llvPipelineControllerActiveJobs ??= new Set(jobs.keys());
const resumes = host.__llvPipelineControllerJobResumes ??= new Map<string, () => void>();
export function takePipelineControllerJobChanges(): boolean { return changes.delete(statePath("pipelines")); }
type JobKind = "settlement" | "provisioning" | "publication";
const key = (id: string, kind: JobKind) => JSON.stringify([statePath("pipelines"), id, ...(kind === "settlement" ? [] : [kind])]);
export const PIPELINE_CONTROLLER_MAX_JOBS = 4;
const jobKind = (identity: string): JobKind => JSON.parse(identity)[2] ?? "settlement";
const freeSlots = (kind: JobKind) => PIPELINE_CONTROLLER_MAX_JOBS - [...active].filter(identity => jobKind(identity) === kind).length;
const hasCapacity = (kind: JobKind) => freeSlots(kind) > 0;
type HandoffPool = "settlement" | "publication";
const waiters = host.__llvPipelineCapacityWaitOrigins ??= new Map<string, Map<HandoffPool, Map<string, string>>>();
const grants = host.__llvPipelineCapacityGrants ??= new Map<string, symbol>();
const handoffCapacity = (kind: HandoffPool) => hasCapacity("settlement") && (kind === "settlement" || hasCapacity("publication"));
const localPools = () => waiters.get(statePath("pipelines"));

export const handoffWaitDetail = (pool: HandoffPool) => `passed-stage handoff waiting for the ${pool} pool since `;
export const controllerJobRunning = (id: string, kind: JobKind) => jobs.has(key(id, kind));

type WaitEntry = [id: string, since: string];
const waitOrder = ([id, since]: WaitEntry, [otherId, otherSince]: WaitEntry) =>
  since.localeCompare(otherSince) || id.localeCompare(otherId);

function canTakeHandoff(id: string, pool: HandoffPool): boolean {
  const available = (kind: HandoffPool) => !controllerJobRunning(id, kind) && !active.has(key(id, kind));
  return available("settlement") && (pool === "settlement" || available("publication"));
}

/** These are scheduling hints only. The committing cursor and pending receipt
 * own restart recovery. A delayed handoff always re-enters normal selection. */
export function controllerCapacityAvailable(id: string, kind: JobKind): boolean {
  if (grants.has(key(id, kind))) return true;
  const free = freeSlots(kind);
  if (free <= 0 || kind === "provisioning") return free > 0;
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
  const root = statePath("pipelines");
  const pools = waiters.get(root) ?? new Map<HandoffPool, Map<string, string>>();
  const queued = pools.get(kind) ?? new Map<string, string>();
  queued.set(id, since);
  pools.set(kind, queued);
  waiters.set(root, pools);
  if (handoffCapacity(kind)) withoutOperationLease(requestPipelineTick);
}

export function forgetControllerCapacityWait(id: string, kind: HandoffPool): void {
  const pools = localPools();
  const queued = pools?.get(kind);
  if (queued?.delete(id) && !queued.size) pools!.delete(kind);
  if (pools?.size === 0) waiters.delete(statePath("pipelines"));
}

/** Each pool gets one priority selection. The remaining scheduler budget
 * still serves the durable dirty, due and fair walks. */
export async function takeControllerCapacityGrants(excluded: readonly string[]) {
  const selected: Array<{ id: string; release: () => void }> = [];
  const pools = localPools();
  if (!pools) return selected;
  const candidates: Array<{ kind: HandoffPool; id: string; since: string }> = [];
  for (const [kind, queued] of [...pools]) {
    if (!handoffCapacity(kind)) continue;
    for (const [id, since] of [...queued].sort(waitOrder)) {
      if (excluded.includes(id) || !canTakeHandoff(id, kind)) continue;
      const lane = await findControllerPipeline(id).catch(error => {
        assertOperationLease();
        withoutOperationLease(requestPipelineTick);
        throw error;
      });
      assertOperationLease();
      if (localPools()?.get(kind)?.get(id) !== since) continue;
      if (lane?.state !== "running" || lane.closedAt || lane.hiddenAt || lane.cursor?.state !== "committing"
        || lane.stateDetail !== handoffWaitDetail(kind) + since || lane.delivery?.operation?.state === "running"
        || (kind === "publication" && (!lane.delivery?.active || lane.delivery.operation?.state !== "pending"))) {
        forgetControllerCapacityWait(id, kind);
        await yieldToRuntime();
        assertOperationLease();
        continue;
      }
      candidates.push({ kind, id, since });
      break;
    }
  }
  // Acquire together after all fallible reads. Keep the queue entry until
  // the named job actually starts, including across a failed work selection.
  for (const { kind, id, since } of candidates) {
    const queued = pools.get(kind);
    if (!queued || localPools() !== pools || queued.get(id) !== since || !handoffCapacity(kind) || !canTakeHandoff(id, kind)) continue;
    const identities = [key(id, "settlement")];
    if (kind === "publication") identities.push(key(id, kind));
    const token = Symbol();
    for (const identity of identities) {
      active.add(identity);
      grants.set(identity, token);
    }
    pools.delete(kind);
    pools.set(kind, queued);
    selected.push({ id, release() {
      const unused = identities.filter(identity => grants.get(identity) === token);
      if (!unused.length) return;
      for (const identity of unused) {
        grants.delete(identity);
        active.delete(identity);
      }
      resumeWaitingJobs();
    } });
  }
  return selected;
}

function resumeWaitingJobs(): void {
  for (const [identity, resume] of resumes) {
    if (!hasCapacity(jobKind(identity))) continue;
    resumes.delete(identity);
    active.add(identity);
    resume();
  }
  for (const kind of ["settlement", "publication"] as const) {
    if (localPools()?.has(kind) && handoffCapacity(kind)) { withoutOperationLease(requestPipelineTick); break; }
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
export function startPipelineControllerJob(id: string, run: (waitOutsideCapacity: (wait: Promise<void>) => Promise<void>) => Promise<unknown>, version: () => Promise<string>, kind: JobKind = "settlement"): boolean {
  assertOperationLease();
  const identity = key(id, kind);
  // Publishers can wait on CPU admission for minutes. Settlement and
  // provisioning each retain their own bounded capacity while they wait.
  if (jobs.has(identity) || !controllerCapacityAvailable(id, kind)) return false;
  grants.delete(identity);
  if (kind !== "provisioning") forgetControllerCapacityWait(id, kind);
  active.add(identity);
  const waitOutsideCapacity = async (wait: Promise<void>) => {
    // Keep scheduling custody while a repository predecessor owns the work.
    // Its completion must reacquire capacity before this job can execute again.
    active.delete(identity);
    resumeWaitingJobs();
    try { await wait; }
    finally {
      await new Promise<void>(resolve => {
        resumes.set(identity, resolve);
        resumeWaitingJobs();
      });
    }
  };
  let changed = false;
  const root = statePath("pipelines");
  const job = withoutOperationLease(() => yieldToRuntime().then(() => withViewerOperation(kind === "provisioning" ? "pipelines.provisioning" : "pipelines.controller-job", () =>
    performanceSpans.wait("controller.job-wait", async () => {
      const before = await version();
      try { await run(waitOutsideCapacity); }
      finally {
        try { changed = await version() !== before; }
        catch (error) { console.error("[pipelines] controller job result revision unavailable", error); }
      }
    })))
    .catch(error => console.error("[pipelines] controller job failed; durable intent retained", error))
    .finally(() => {
      jobs.delete(identity);
      active.delete(identity);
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
