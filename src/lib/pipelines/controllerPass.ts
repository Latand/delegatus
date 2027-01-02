import { InterruptionJournalBusyError } from "@/lib/runtime/interruptionObligations";
import { CPU_STAGE_POLL_MS } from "@/lib/runtime/cpuAdmission";
import { isCpuPressureDetail } from "@/lib/runtime/cpuPressure";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { yieldToRuntime } from "@/lib/cooperative";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { assertOperationLease, awaitLeasedOperation, currentOperationLease, observedPortMethod, OperationLeaseExpiredError } from "@/lib/operationLease";
import type { FileEntry } from "@/lib/types";
import { admitQueuedPipelineCreations } from "./creationQueue";
import { tickPipelines, defaultPipelinePorts, type PipelinePorts } from "./engine";
import { deferredControllerCapacityLanes, pipelineControllerJobLanes, reportProvisioningPhase, retryControllerCapacityRead, takeControllerCapacityGrants, waitForPipelineControllerJob, takePipelineControllerJobChanges } from "./controllerJobs";
import { withControllerPipelineScope } from "./controllerScope";
import { requestPipelineTick } from "./controllerSignal";
import { continuationPublicationUnsettled } from "./headContinuation";
import { advanceProvisioningJob, hasSupersededProvisioningJob, provisioningDueAt, startExcludedProvisioningPass } from "./provisioningJob";
import type { Pipeline, PipelineStageAttempt } from "./types";
import { pipelineStopReadLanes, runControllerStopReadLane } from "./controllerStopRead";
import { controllerAttemptWindow, controllerOtherTerminalHosts, controllerPipelineVersion, deferPipelineControllerWork, acknowledgePipelineControllerWork, findControllerPipeline, recordPipelineControllerSelection, selectPipelineControllerWork, pipelineControllerReady, PipelineStoreError } from "./store";

/** Re-observation interval of a parked lane that has no explicit deadline. */
export const PARKED_BACKSTOP_MS = 15 * 60_000;

export const PIPELINE_CONTROLLER_ATTEMPTS_PER_LANE = 16;
const owner = globalThis as typeof globalThis & { __llvPipelineControllerPass?: Promise<{ changed: boolean; pendingWork: number; readyWork: boolean }>;
  /** Parked lanes part-way through their attempts: how many this lane version
   * has shown, the earliest explicit deadline among them and whether one asked
   * for a retry. A lost entry (a restart, the bound below) only makes the lane
   * go through its set again. */
  __llvParkedLaneSweeps?: Map<string, { version: string; seen: number; deadline: number; retry: boolean }> };
const parkedLaneSweeps = owner.__llvParkedLaneSweeps ??= new Map();
const PARKED_LANE_SWEEPS_MAX = 4096;

/** Whether evidence that writes no row can still move a parked lane: the lock an
 * answered decision waits for, a late verdict after its recovery gave up, an
 * allowed account that is added, logs in or regains capacity, or the end of a
 * push a stopped Viewer left running, which the parked stage's retry waits for. */
function awaitsUnwrittenEvidence(lane: Pipeline, attempt: PipelineStageAttempt | undefined): boolean {
  if (lane.remoteAction?.state === "pending" || continuationPublicationUnsettled(lane)) return true;
  if (lane.state !== "needs_decision" || !attempt || attempt.verdict) return false;
  return attempt.verdictRecovery?.state === "exhausted"
    || ["usage_limit", "auth_required"].includes(attempt.providerWait?.condition.kind ?? "");
}

const pendingLanes = () => [...new Set([...pipelineControllerJobLanes(), ...pipelineStopReadLanes()])];

/** One bounded phase. Durable row changes and deadlines lead; the persisted
 * fair cursor also observes host/account events without a pipeline write. */
export function tickPipelinesController(entries: FileEntry[], suppliedPorts?: PipelinePorts): Promise<{ changed: boolean; pendingWork: number; readyWork: boolean }> {
  if (owner.__llvPipelineControllerPass) return owner.__llvPipelineControllerPass;
  let grants: Awaited<ReturnType<typeof takeControllerCapacityGrants>> = [];
  let preflightGrant: typeof grants[number] | undefined;
  let selectedWork = false;
  let delayedRetry = false;
  const pass = awaitLeasedOperation("pipelines.controller-schedule", () => withViewerOperation("pipelines.controller-schedule", async () => {
    // Let the caller's reader work finish its turn before scheduler admission.
    // Capture changes, deadlines and ownership only after this checkpoint.
    await yieldToRuntime();
    const jobChanged = takePipelineControllerJobChanges();
    const now = suppliedPorts?.provisionClock?.wallMs() ?? (suppliedPorts ? Date.parse(suppliedPorts.now()) : Date.now());
    const admitted = await awaitLeasedOperation("admitQueuedPipelineCreations", () => admitQueuedPipelineCreations());
    const excluded = pendingLanes();
    const ports = suppliedPorts ?? defaultPipelinePorts();
    startExcludedProvisioningPass(now, ports, pendingLanes);
    const skipped: string[] = [];
    grants = await takeControllerCapacityGrants(excluded, skipped);
    // The existing selector puts the bounded set of grants ahead of the
    // ordinary walk. Both paths use the same lane and publication fences.
    const work = await awaitLeasedOperation("selectPipelineControllerWork", () => selectPipelineControllerWork(now,
      [...excluded, ...skipped, ...deferredControllerCapacityLanes()], 4, grants.map(grant => grant.id)));
    selectedWork = true;
    if (!work.length) {
      return { changed: jobChanged || admitted.length > 0, pendingWork: pendingLanes().length, readyWork: false };
    }
    let changed = jobChanged || admitted.length > 0;
    for (const item of work) {
      assertOperationLease();
      if (pendingLanes().includes(item.row_key)) continue;
      const laneChanged = await runControllerStopReadLane(item.row_key, ports, async lanePorts => {
        let changed = false;
        preflightGrant = grants.find(grant => grant.id === item.row_key);
        try {
          // A pass that loses its deadline during lane I/O still moves the
          // scheduler cursor. Only acknowledgment clears its dirty generation.
          await awaitLeasedOperation("recordPipelineControllerSelection", () => recordPipelineControllerSelection(item, now));
          const selectedAt = Date.now();
          const version = await awaitLeasedOperation("controllerPipelineVersion", () => controllerPipelineVersion(item.row_key));
          const lane = await awaitLeasedOperation("findControllerPipeline", () => findControllerPipeline(item.row_key));
          if (lane && hasSupersededProvisioningJob(lane)) {
            advanceProvisioningJob(lane, lanePorts, { parked: () => {} });
          }
          if (lane?.state === "provisioning") reportProvisioningPhase(item.row_key, { phase: "scheduler-selected" }, new Date(selectedAt).toISOString());
          const { window, current, total } = await awaitLeasedOperation("controllerAttemptWindow", () => controllerAttemptWindow(item.row_key, item.attempt_cursor, lane?.cursor?.stageId ?? ""));
          if (await awaitLeasedOperation("controllerPipelineVersion", () => controllerPipelineVersion(item.row_key)) !== version) throw new StateSnapshotChangedError();
          preflightGrant = undefined;
          const refs = [...window];
          for (const ref of current) if (!refs.some(item => item.position === ref.position)) refs.push(ref);
          refs.sort((left,right) => left.position-right.position);
          const selected = new Set(refs.map(ref => JSON.stringify([item.row_key, ref.stageId, ref.n])));
          const references = new Map([[item.row_key, refs]]);
          let retryAsked = false;
          const observedPorts = lanePorts.scheduleTick
            ? { ...lanePorts, scheduleTick: observedPortMethod(lanePorts.scheduleTick, () => { retryAsked = true; }) } : lanePorts;
          const result = await awaitLeasedOperation("tickPipelines", () => withControllerPipelineScope([item.row_key], () => tickPipelines(entries, observedPorts), selected, references));
          assertOperationLease();
          changed ||= result.changed;
          if (result.retry) { await awaitLeasedOperation("deferPipelineControllerWork", () => deferPipelineControllerWork(item)); return changed; }
          const fresh = await awaitLeasedOperation("findControllerPipeline", () => findControllerPipeline(item.row_key));
          const stageId = fresh?.cursor?.stageId;
          const attempt = fresh?.runs.find(run => run.stageId === stageId)?.attempts.at(-1);
          // A reservation added during this pass has no entry in its selected
          // attempt window. Give the normal activation executor a fresh pass.
          if (attempt?.activation?.phase === "reserved"
            && !selected.has(JSON.stringify([item.row_key, stageId, attempt.n]))) requestPipelineTick();
          const firstStart = fresh?.runs[0]?.attempts[0]?.startedAt;
          if (firstStart && !lane?.runs[0]?.attempts[0]?.startedAt) {
            reportProvisioningPhase(item.row_key, { phase: "first-attempt" }, firstStart);
          }
          // A CPU-held start needs another durable selection when its sample is ready.
          // A settled paused or needs_decision lane has nothing to observe until a
          // write, a capacity grant or one of its explicit deadlines below wakes
          // it, so only a long backstop re-arms it.
          const parked = fresh?.state === "paused" || fresh?.state === "needs_decision";
          let due = now + (parked ? PARKED_BACKSTOP_MS : fresh?.state === "running" && fresh.cursor?.state === "pending"
            && isCpuPressureDetail(fresh.stateDetail, "stage start") ? CPU_STAGE_POLL_MS : 30_000);
          const workerRetry = Date.parse(fresh?.workerRetry?.hold.retryAfter ?? "");
          if (workerRetry > now) due = Math.min(due, workerRetry);
          // A launch created in this pass was outside the selected window.
          // Its first timer still belongs to this acknowledgment.
          const launchDue = Date.parse(attempt?.controllerWait?.retryAfter ?? "");
          if (attempt?.state === "spawning" && launchDue > now) due = Math.min(due, launchDue);
          const provisionRetry = Date.parse(fresh?.provisioningWait?.retryAfter ?? "");
          if (provisionRetry > now) due = Math.min(due, provisionRetry);
          const jobDue = fresh ? provisioningDueAt(fresh) : undefined;
          if (jobDue !== undefined) due = Math.min(due, jobDue);
          for (const ref of refs) {
            const run = fresh?.runs[ref.run], attempt = run?.attempts[ref.attempt];
            if (run?.stageId !== ref.stageId || !attempt || attempt.n !== ref.n) continue;
            for (const time of [attempt.workerHold?.retryAfter, attempt.controllerWait?.retryAfter, attempt.providerWait?.resumeAt, attempt.memoryWait?.retryAfter,
              attempt.remoteHeadWait?.retryAfter, attempt.settlementPreparationWait?.retryAfter, attempt.cloud?.nextPollAt, attempt.cloud?.deadlineAt]) {
              const at = Date.parse(time ?? "");
              if (at > now) due = Math.min(due, at);
            }
          }
          // A parked lane rests only once every attempt has been in a window
          // since its last change. Until then it stays in the ordinary walk, and
          // the deadlines of the windows already seen are kept for its rest.
          // Four kinds of work have no write to wake a resting lane, so they
          // keep it in the walk: evidence the engine can still recover the lane
          // from (awaitsUnwrittenEvidence), a retry one of its windows asked for (a
          // withdrawal or a stop that failed), a suspended attempt, whose host
          // each pass stops again if a queued continuation or message revived
          // it, and a finished attempt's host that is not proven gone: a reap
          // waits for it to go idle, or its stop for a receipt or its exit.
          const held = parkedLaneSweeps.get(item.row_key);
          const sweep = held?.version === version ? held : { version, seen: 0, deadline: Infinity, retry: false };
          const seen = sweep.seen + window.length;
          const deadline = Math.min(sweep.deadline, due < now + PARKED_BACKSTOP_MS ? due : Infinity);
          const retry = sweep.retry || retryAsked;
          const suspended = !fresh?.hiddenAt && Boolean(attempt?.suspension) && !attempt?.report && !attempt?.verdict
            && ["running", "needs_decision"].includes(attempt?.state ?? "");
          const settled = parked && seen >= total && !retry && !suspended && !awaitsUnwrittenEvidence(fresh, attempt);
          const hostsPending = settled && (Boolean(fresh?.unconfirmedHosts?.length)
            || Boolean(fresh?.terminalReap) && !fresh?.terminalReap?.settledAt
              && await awaitLeasedOperation("controllerOtherTerminalHosts", () => controllerOtherTerminalHosts(item.row_key, [])));
          const resting = settled && !hostsPending;
          if (parked) due = Math.min(deadline, now + (resting ? PARKED_BACKSTOP_MS : 30_000));
          await awaitLeasedOperation("acknowledgePipelineControllerWork", () => acknowledgePipelineControllerWork(
            item, window.at(-1)?.position ?? -1, due, resting));
          // Counted after the cursor moved, so a failed write repeats its window.
          parkedLaneSweeps.delete(item.row_key);
          if (parked && seen < total) {
            parkedLaneSweeps.set(item.row_key, { version, seen, deadline, retry });
            if (parkedLaneSweeps.size > PARKED_LANE_SWEEPS_MAX) parkedLaneSweeps.delete(parkedLaneSweeps.keys().next().value!);
          }
        } catch (error) {
          const failedGrant = error instanceof PipelineStoreError || error instanceof StateSnapshotChangedError
            || error instanceof FileTransactionBusyError ? preflightGrant : undefined;
          if (failedGrant) {
            // Keep the queued origin and let the next eligible lane use the grant's slots.
            preflightGrant = undefined;
            failedGrant.deferRead();
            failedGrant.release();
          }
          if (error instanceof InterruptionJournalBusyError) {
            console.warn("[pipelines] deferring lane; interruption journal is busy");
          } else if (!(error instanceof StateSnapshotChangedError)) {
            if (!(error instanceof PipelineStoreError) && !failedGrant) throw error;
            console.error("[pipelines] deferring lane; registry unreadable", error);
          }
          // A peer still gets its turn; this lane keeps its generation and cursor.
          await awaitLeasedOperation("deferPipelineControllerWork", () => deferPipelineControllerWork(item));
        }
        return changed;
      });
      changed ||= laneChanged ?? false;
      await yieldToRuntime();
    }
    const pending = pendingLanes();
    const readyWork = await awaitLeasedOperation("pipelineControllerReady", () =>
      pipelineControllerReady(now, [...pending, ...deferredControllerCapacityLanes()]));
    return { changed, pendingWork: pending.length, readyWork };
  })).catch(error => {
    const snapshotChanged = error instanceof StateSnapshotChangedError;
    // The pass lease can expire before the lane reports its read error.
    if (preflightGrant && error instanceof OperationLeaseExpiredError) retryControllerCapacityRead(preflightGrant.id);
    if (!selectedWork && (snapshotChanged || error instanceof PipelineStoreError
      || error instanceof FileTransactionBusyError || error instanceof OperationLeaseExpiredError)) {
      delayedRetry = true;
      retryControllerCapacityRead();
    }
    if (!(snapshotChanged || error instanceof PipelineStoreError || (!selectedWork && error instanceof FileTransactionBusyError))) throw error;
    if (!snapshotChanged) console.error("[pipelines] skipping tick; registry unreadable", error);
    return { changed: false, pendingWork: pendingLanes().length, readyWork: snapshotChanged && selectedWork };
  }).finally(() => {
    // A selected settlement may still be preparing its publication handoff.
    // Return unused grants even if selection failed or the row disappeared.
    for (const grant of grants) void waitForPipelineControllerJob(grant.id, "settlement").finally(() => grant.release(!delayedRetry));
  });
  owner.__llvPipelineControllerPass = pass;
  const signal = currentOperationLease()?.abort.signal;
  const release = () => { if (owner.__llvPipelineControllerPass === pass) owner.__llvPipelineControllerPass = undefined; };
  if (signal?.aborted) release(); else signal?.addEventListener("abort", release, { once: true });
  void pass.finally(() => { signal?.removeEventListener("abort", release); release(); }).catch(() => {});
  return pass;
}
