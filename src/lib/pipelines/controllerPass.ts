import { InterruptionJournalBusyError } from "@/lib/runtime/interruptionObligations";
import { CPU_STAGE_POLL_MS } from "@/lib/runtime/cpuAdmission";
import { isCpuPressureDetail } from "@/lib/runtime/cpuPressure";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { yieldToRuntime } from "@/lib/cooperative";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { assertOperationLease, awaitLeasedOperation, currentOperationLease, OperationLeaseExpiredError } from "@/lib/operationLease";
import type { FileEntry } from "@/lib/types";
import { admitQueuedPipelineCreations } from "./creationQueue";
import { tickPipelines, defaultPipelinePorts, type PipelinePorts } from "./engine";
import { deferredControllerCapacityLanes, pipelineControllerJobLanes, reportProvisioningPhase, retryControllerCapacityRead, takeControllerCapacityGrants, waitForPipelineControllerJob, takePipelineControllerJobChanges } from "./controllerJobs";
import { withControllerPipelineScope } from "./controllerScope";
import { requestPipelineTick } from "./controllerSignal";
import { advanceProvisioningJob, hasSupersededProvisioningJob, provisioningDueAt, reconcileExcludedProvisioning } from "./provisioningJob";
import { pipelineStopReadLanes, runControllerStopReadLane } from "./controllerStopRead";
import { acknowledgeExcludedProvisioning, controllerAttemptWindow, controllerPipelineVersion, deferPipelineControllerWork, acknowledgePipelineControllerWork, findControllerPipeline, recordPipelineControllerSelection, selectExcludedProvisioning, selectPipelineControllerWork, pipelineControllerReady, PipelineStoreError } from "./store";

export const PIPELINE_CONTROLLER_ATTEMPTS_PER_LANE = 16;
const owner = globalThis as typeof globalThis & { __llvPipelineControllerPass?: Promise<{ changed: boolean; pendingWork: number; readyWork: boolean }> };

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
    const slot = await awaitLeasedOperation("selectExcludedProvisioning", () => selectExcludedProvisioning(now, excluded));
    const capacityReadTurn: { skipped: string[]; finish?: () => void } = { skipped: [] };
    grants = await takeControllerCapacityGrants(excluded, capacityReadTurn);
    const work = await awaitLeasedOperation("selectPipelineControllerWork", () => selectPipelineControllerWork(now,
      [...excluded, ...capacityReadTurn.skipped, ...deferredControllerCapacityLanes()], slot ? 3 : 4, grants.map(grant => grant.id)));
    selectedWork = true;
    if (!slot && !work.length) {
      capacityReadTurn.finish?.();
      return { changed: jobChanged || admitted.length > 0, pendingWork: pendingLanes().length, readyWork: false };
    }
    let changed = jobChanged || admitted.length > 0;
    const ports = suppliedPorts ?? defaultPipelinePorts();
    if (slot) {
      const row = await awaitLeasedOperation("findControllerPipeline", () => findControllerPipeline(slot.row_key));
      if (row) {
        changed = await awaitLeasedOperation("reconcileExcludedProvisioning", () => reconcileExcludedProvisioning(row, ports)) || changed;
      }
      await awaitLeasedOperation("acknowledgeExcludedProvisioning", () => acknowledgeExcludedProvisioning(slot, now + 5_000));
      ports.scheduleTick?.(5_000);
    }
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
          const { window, current } = await awaitLeasedOperation("controllerAttemptWindow", () => controllerAttemptWindow(item.row_key, item.attempt_cursor, lane?.cursor?.stageId ?? ""));
          if (await awaitLeasedOperation("controllerPipelineVersion", () => controllerPipelineVersion(item.row_key)) !== version) throw new StateSnapshotChangedError();
          preflightGrant = undefined;
          const refs = [...window];
          for (const ref of current) if (!refs.some(item => item.position === ref.position)) refs.push(ref);
          refs.sort((left,right) => left.position-right.position);
          const selected = new Set(refs.map(ref => JSON.stringify([item.row_key, ref.stageId, ref.n])));
          const references = new Map([[item.row_key, refs]]);
          const result = await awaitLeasedOperation("tickPipelines", () => withControllerPipelineScope([item.row_key], () => tickPipelines(entries, lanePorts), selected, references));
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
          let due = now + (fresh?.state === "running" && fresh.cursor?.state === "pending"
            && isCpuPressureDetail(fresh.stateDetail, "stage start") ? CPU_STAGE_POLL_MS : 30_000);
          const provisionRetry = Date.parse(fresh?.provisioningWait?.retryAfter ?? "");
          if (provisionRetry > now) due = Math.min(due, provisionRetry);
          const jobDue = fresh ? provisioningDueAt(fresh) : undefined;
          if (jobDue !== undefined) due = Math.min(due, jobDue);
          for (const ref of refs) {
            const run = fresh?.runs[ref.run], attempt = run?.attempts[ref.attempt];
            if (run?.stageId !== ref.stageId || !attempt || attempt.n !== ref.n) continue;
            for (const time of [attempt.controllerWait?.retryAfter, attempt.providerWait?.resumeAt, attempt.memoryWait?.retryAfter,
              attempt.remoteHeadWait?.retryAfter, attempt.settlementPreparationWait?.retryAfter, attempt.cloud?.nextPollAt, attempt.cloud?.deadlineAt]) {
              const at = Date.parse(time ?? "");
              if (at > now) due = Math.min(due, at);
            }
          }
          await awaitLeasedOperation("acknowledgePipelineControllerWork", () => acknowledgePipelineControllerWork(item, window.at(-1)?.position ?? -1, due));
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
    const readyWork = await awaitLeasedOperation("pipelineControllerReady", async () =>
      await pipelineControllerReady(now, [...pending, ...deferredControllerCapacityLanes()]) || Boolean(await selectExcludedProvisioning(now, pending)));
    capacityReadTurn.finish?.();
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
