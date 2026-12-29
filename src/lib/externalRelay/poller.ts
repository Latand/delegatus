import { RelayPollDiagnostics, relayPollFailure } from "./pollDiagnostics";
import { ownerTierFor } from "./profile";
import { removeOwnerRunDirectory } from "./runDirectory";
import { ownerTurnDiagnostic } from "./diagnostic";
import { deliverOwnerLateAnswer, expireOwnerLateAnswer, ownerLateAnswerTerminal, ownerLateAnswerUndeliverable, ownerRecoveryRequest } from "./ownerLateDelivery";
import { ownerFailureAnswer, ownerFailureHandoffStatus, confirmOwnerStop, revokeOwnerRuns, type OwnerRunPorts } from "./ownerRun";
import { effectiveOwnerRunTier, ownerRelayFailureReplyAuthorized, ownerRunIsRequester } from "./ownerAuthority";
import { changeRun, changeRunAsync, OWNER_RELEASED_CUSTODY_RETENTION_MS, ownerStopPending } from "./store";
import { sweepConversationsAsync } from "./conversations";
import fs from "node:fs";
import path from "node:path";
import {
  processMatches,
  terminateHeadlessReviewerGroup,
} from "@/lib/agent/headless";
import { assertStateStartupMutation, mayRunStateStartupMutation } from "@/lib/stateOwnership";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { isStagingMode } from "@/lib/staging";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { noteRelayOutcome, relayActivity, relayOutcomeLabel } from "./activity";
import { pruneAnswerRecords, recordAnswerCompletionRefusal, relayAnswersRoot, settleInterruptedAnswer, settleInterruptedLeaseLoss, type RelayAnswerDelivery } from "./answers";
import { recordCompletionRefusal } from "./completionRefusal";
import { DmTaskDeliveryRecovery } from "./dmTask";
import { discoverRelay, ExternalRelayError, fetchRelayTargets, isUnknownFeatureRefusal, relayCall } from "./client";
import { CLONE_POLL_MS, pollCloneRequests } from "./cloneCreate";
import { cloneDirectory } from "./cloneDirectory";
import { sweepCloneAvatarPreviews } from "./cloneAvatar";
import { offersCloneCreate } from "./cloneNames";
import { requestSchema, type ExternalRelayCompletion } from "./protocol";
import { relayClaimCapabilities } from "./claimCapabilities";
import { beginRelayHoldRelease, declineHeldRelayRequests, endRelayHoldRelease, releasingRelayHolds } from "./hold";
import { releaseBusyDetail } from "./busyDetail";
import { markViewerClaiming, markViewerStopped } from "./claimers";
import { declineClaimBusy } from "./standby";
import {
  advertisedSlots,
  externalRelayTempRoot,
  runClaimedRequest,
  runningCount,
  relayRequestInFlight,
} from "./runner";
import {
  dropRun,
  externalRelayFile,
  mergeRelayTargets,
  readRelayStore,
  readRunLedger,
  settleRelayRequestClaimAsync,
  updateRelayStoreAsync,
  type PairedRelay,
  type RunRecord,
} from "./store";

export type PollerState =
  | "polling"
  | "unreachable"
  | "rate_limited"
  | "credential_rejected"
  | "unsupported_version"
  | "paused";
type PollLoop = {
  wake?: () => void;
  /** Ends the claim on the wire; only a release that reached its bound uses it. */
  abort?: AbortController;
  done?: Promise<void>;
  finished?: boolean;
  retiring?: boolean;
  stopped: boolean;
  state: PollerState;
};
type TargetRefresh = {
  at: number;
  running: Promise<TargetRefreshOutcome> | null;
};
type PollerController = {
  loops: Map<string, PollLoop>;
  sweepTimer: ReturnType<typeof setInterval> | null;
  cloneTimer?: ReturnType<typeof setInterval>;
  cloneSignal?: AbortController;
  clonePass?: Promise<void>;
  cloneIdleRevision?: string;
  clonePreviewsSweptAt?: number;
  dmTaskRecovery?: DmTaskDeliveryRecovery;
  armed: boolean;
  targetRefreshes?: Map<string, TargetRefresh>;
  descriptorRefreshes?: Map<string, TargetRefresh>;
  forcedDescriptorRefreshes?: Map<string, TargetRefresh>;
  prunedAt?: number;
  pollDiagnostics?: Map<string, RelayPollDiagnostics>;
  exitReleaseInstalled?: boolean;
  /** Set by the exit release; nothing arms the pollers again in this process. */
  exiting?: boolean;
  releaseDeclines?: Set<Promise<unknown>>;
};
const globalRelay = globalThis as typeof globalThis & {
  __llvExternalRelayPoller?: PollerController;
};
const controller: PollerController = (globalRelay.__llvExternalRelayPoller ??= {
  loops: new Map(),
  sweepTimer: null,
  armed: false,
});
const loops = controller.loops;
const releaseDeclines = controller.releaseDeclines ??= new Set<Promise<unknown>>();
const pollDiagnostics = controller.pollDiagnostics ??= new Map<string, RelayPollDiagnostics>();
const targetRefreshes = (controller.targetRefreshes ??= new Map<
  string,
  TargetRefresh
>());
const descriptorRefreshes = (controller.descriptorRefreshes ??= new Map<string, TargetRefresh>());
const forcedDescriptorRefreshes = (controller.forcedDescriptorRefreshes ??= new Map<string, TargetRefresh>());
function waitForPollRetry(loop: PollLoop, ms: number): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); delete loop.wake; resolve(); };
    const timer = setTimeout(done, ms);
    loop.wake = done;
    if (loop.stopped) done();
  });
}
export function relayPollerStatus(id: string) {
  const loop = loops.get(id);
  const status = { state: loop ? loop.state : ("paused" as const), ...relayActivity(id), poll: pollDiagnostics.get(id)?.snapshot() ?? null };
  try {
    const runs = readRunLedger().runs;
    // Retained custody that needs the operator is reported beside the last
    // request's own result, which stays readable while the alarm stands.
    const held = runs.find(run => run.relayId === id && (run.ownerTurn?.quarantinedAt || run.ownerTurn?.lateAnswer?.status === "pending-delivery-context"));
    const alarm = held ? { alarm: held.ownerTurn?.quarantinedAt ? "owner_stop_quarantined" as const : "pending-delivery-context" as const,
      alarmAt: held.ownerTurn?.quarantinedAt ?? held.startedAt } : { alarm: null, alarmAt: null };
    const pending = runs.find(run => run.relayId === id && ownerStopPending(run));
    return { ...status, ...alarm, ...(pending ? { lastOutcome: "owner_stop_pending", lastOutcomeAt: pending.startedAt } : {}) };
  } catch {
    console.error("External relay cancellation custody unreadable; run ledger preserved");
    return { ...status, alarm: null, alarmAt: null, lastOutcome: "local_error" };
  }
}
export function wakeExternalRelayPoller(id: string) {
  // A claim POST can acquire a lease at any time, including after a socket
  // abort. Only a local retry wait may be interrupted; consume every response.
  const loop = loops.get(id);
  if (loop?.state !== "rate_limited") loop?.wake?.();
}
const ownerRecoveries = new Set<string>();
function ownerFailureReplyPending(run: RunRecord): boolean {
  return !!run.ownerTurn?.failureReply && !run.ownerTurn.leaseLoss && !run.completionAccepted
    && !run.ownerTurn.completionAttempt && !run.ownerTurn.lateAnswer;
}
async function settleLostOwnerLease(run: RunRecord): Promise<void> {
  settleInterruptedLeaseLoss(run);
  if (run.ownerIdentity) await settleRelayRequestClaimAsync(run.requestId, run.leaseId,
    run.ownerPid, run.ownerIdentity, "terminal", null, Date.now() + 5000);
}
export async function sweepExternalRelayOrphans(ownerPorts?: OwnerRunPorts): Promise<void> {
  assertStateStartupMutation(externalRelayFile("runs"), "external-relay-sweep");
  for (const run of readRunLedger().runs) {
    if (run.ownerTurn?.leaseLoss) {
      if (relayRequestInFlight(run.requestId) || run.ownerPid !== process.pid && processMatches(run.ownerPid, run.ownerIdentity)) continue;
      await settleLostOwnerLease(run);
    }
    // Process death and local host receipts say nothing about remote execution.
    if (run.cloudExecution && (run.cloudExecution === "uncertain" || !run.completionAccepted && !run.ownerTurn?.leaseLoss)) continue;
    if (ownerRecoveries.has(run.requestId)) continue;
    // /complete may already have posted the answer. Neither restarting execution
    // nor /send can reconcile that request-scoped delivery without duplicating it.
    if (run.ownerTurn?.completionAttempt && !run.completionAccepted && !ownerStopPending(run)
      && (run.capacityReleased || run.ownerTurn.confirmed)) continue;
    if (run.ownerTurn?.lateAnswer && !run.ownerTurn.leaseLoss && !run.completionAccepted && !ownerStopPending(run)) {
      if (relayRequestInFlight(run.requestId) || processMatches(run.ownerPid, run.ownerIdentity) && run.ownerPid !== process.pid) continue;
      const pending = run.ownerTurn.lateAnswer;
      if (ownerLateAnswerTerminal(pending)) {
        // A terminal late answer is never retried. Its row, answer and files
        // stay for the operator's reconciliation; the sweep only records, once,
        // that the settled row holds no target slot.
        if (!run.capacityReleased) changeRun(run.requestId, row => ownerStopPending(row) || relayRequestInFlight(row.requestId) ? row
          : { ...row, capacityReleased: true });
        continue;
      }
      {
        // An answer that can never be delivered is written off after its
        // window, whatever the relay's settings say. A deliverable answer has
        // no such limit, however long the install was off.
        if (ownerLateAnswerUndeliverable(run)) { await expireOwnerLateAnswer(run.requestId); continue; }
        const store = readRelayStore();
        if (ownerRunIsRequester(run, store)) {
          await changeRunAsync(run.requestId, row => {
            const lateAnswer = row.ownerTurn?.lateAnswer;
            if (!lateAnswer || ownerLateAnswerTerminal(lateAnswer) || row.completionAccepted
              || ownerStopPending(row) || relayRequestInFlight(row.requestId)) return row;
            const latest = readRelayStore();
            if (!ownerRunIsRequester(row, latest)) return row;
            const attempted = lateAnswer.firstAttemptAt !== undefined || lateAnswer.parts?.some(part => part.firstAttemptAt !== undefined || part.receipt);
            return { ...row, capacityReleased: true, ownerTurn: { ...row.ownerTurn!,
              lateAnswer: { ...lateAnswer, status: attempted ? "uncertain" : "refused" } } };
          }, Date.now() + 5000);
          continue;
        }
        const relay = store.relays.find(item => item.id === run.relayId);
        if (!relay || !ownerRelayFailureReplyAuthorized(run.relayId, run.targetId, run.requestId)) continue;
        ownerRecoveries.add(run.requestId);
        try {
          const sent = await deliverOwnerLateAnswer(relay, run.requestId, pending.body, pending.files,
            () => ownerRelayFailureReplyAuthorized(run.relayId, run.targetId, run.requestId));
          if (sent.delivery === "accepted") {
            // Failure custody replaces the saved text with the scrubbed notice.
            settleInterruptedAnswer(run.relayId, run.targetId, run.requestId, "accepted", run.conversationId,
              sent.body.outcome === "answered" ? sent.body.answer : null, true,
              !!(pending.failureNotice || run.ownerTurn.failureReply || run.ownerTurn.diagnostic), pending.failureNotice);
            removeRunDirectory(run.runDir);
            dropRun(run.requestId);
          }
        } finally { ownerRecoveries.delete(run.requestId); }
        continue;
      }
    }
    // Accepted completion already ended execution. Finish abandoned cleanup
    // without controlling a host or sending a second service completion.
    // An unconfirmed owner stop still needs control below first.
    if (run.capacityReleased && !ownerStopPending(run) && !ownerFailureReplyPending(run)) {
      if (relayRequestInFlight(run.requestId) || run.ownerPid !== process.pid && processMatches(run.ownerPid, run.ownerIdentity)) continue;
      // Released owner custody keeps its cutoff and diagnostic readable for a bounded time.
      const released = run.ownerTurn?.released ? Date.parse(run.ownerTurn.released.at) : NaN;
      if (Number.isFinite(released) && Date.now() - released < OWNER_RELEASED_CUSTODY_RETENTION_MS) continue;
      removeRunDirectory(run.runDir);
      dropRun(run.requestId);
      continue;
    }
    const ownerAlive = processMatches(run.ownerPid, run.ownerIdentity);
    // The live callback owns stop retries and completion. Recovery must not
    // send an install_restarted completion while that callback is pending.
    // The in-flight set is process-local, so a live owner in another process
    // (the previous Viewer during a handover) keeps custody until it exits.
    const ownerHolds = () => ownerAlive && (run.ownerPid !== process.pid || relayRequestInFlight(run.requestId));
    if (ownerHolds()) continue;
    const interruptedOwner = !!run.ownerTurn && !run.ownerTurn.leaseLoss
      && (!run.ownerTurn.cancel || run.ownerTurn.restartPending === true) && !run.ownerTurn.diagnostic;
    if (run.ownerTurn) {
      if (ownerAlive && !run.ownerTurn.cancel && !run.ownerTurn.leaseLoss) continue;
      if (!ownerAlive) {
        run.ownerTurn.admissionComplete = true;
        if (interruptedOwner) run.ownerTurn.restartPending = true;
        changeRun(run.requestId, r => ({ ...r, ownerTurn: { ...r.ownerTurn!, admissionComplete: true,
          ...(interruptedOwner ? { restartPending: true } : {}) } }));
      }
      if (!run.ownerTurn.cancel) {
        run.ownerTurn.cancel = "kill";
        run.ownerTurn.cancelledAt ??= new Date().toISOString();
        const cancelledAt = run.ownerTurn.cancelledAt;
        changeRun(run.requestId, r => ({ ...r, ownerTurn: { ...r.ownerTurn!, cancel: "kill", cancelledAt: r.ownerTurn?.cancelledAt ?? cancelledAt } }));
      }
      if (!run.ownerTurn.confirmed && !await confirmOwnerStop(run, ownerPorts)) continue;
    } else if (ownerAlive) continue;
    // Stop recovery awaited host control; reread delivery custody after it.
    const held = readRunLedger().runs.find(r => r.requestId === run.requestId);
    if (!held || ownerHolds()) continue;
    if (run.childPid && processMatches(run.childPid, run.childIdentity))
      terminateHeadlessReviewerGroup(run.childPid, run.childIdentity);
    // A released owner stop keeps its custody record until retention ends;
    // the capacity marker tells later sweeps that its completion is done.
    const settle = () => {
      if (held.ownerTurn?.released) changeRun(run.requestId, r => ({ ...r, capacityReleased: true }));
      else dropRun(run.requestId);
    };
    // The accepted completion already reached the requester. Stop custody
    // only held capacity and files until the host confirmed the stop.
    if (held.ownerTurn?.completionAttempt && !held.completionAccepted) continue;
    if (held.ownerTurn?.leaseLoss || held.completionAccepted || held.capacityReleased && !ownerFailureReplyPending(held)) {
      removeRunDirectory(run.runDir);
      settle();
      continue;
    }
    if (held.ownerTurn?.lateAnswer) continue;
    const currentStore = readRelayStore();
    const canRecoverAsOwner = effectiveOwnerRunTier(held, currentStore) === "owner";
    const recoveryRelay = currentStore.relays.find(item => item.id === run.relayId);
    const recoveryRequest = recoveryRelay && ownerRecoveryRequest(held, recoveryRelay);
    if (recoveryRelay && recoveryRequest && held.ownerTurn && !held.ownerTurn.restartRetries
      && interruptedOwner && !held.ownerTurn.quarantinedAt
      && canRecoverAsOwner) {
      changeRun(run.requestId, row => ({ ...row, ownerTurn: { ...row.ownerTurn!, restartRetries: 1 } }));
      ownerRecoveries.add(run.requestId);
      void runClaimedRequest(recoveryRelay, recoveryRequest, undefined, { ownerPorts, ownerRecovery: held })
        .catch(error => console.error("Owner relay restart retry failed", error instanceof Error ? error.name : "unknown"))
        .finally(() => ownerRecoveries.delete(run.requestId));
      continue;
    }
    if (recoveryRelay && recoveryRequest && interruptedOwner && held.ownerTurn?.restartRetries && !held.ownerTurn.quarantinedAt && canRecoverAsOwner) {
      const request = requestSchema.parse(recoveryRequest);
      const owner = held.ownerTurn.context ?? ownerTierFor({ ownerTier: true }, request);
      const diagnostic = { ...ownerTurnDiagnostic("exception", held.ownerTurn.continuation?.failureReason ?? "The owner retry was interrupted by another install restart. Resend the request.", [recoveryRelay.credential], held.ownerTurn.continuation?.primaryFailure),
        ...(held.ownerTurn.continuation?.failureReason ? { deliveryFailure: true as const,
          // Only a stop released on the durable no-execution proof shows the
          // current send never ran; otherwise it may have reached the agent.
          ...(held.ownerTurn.released?.reason === "no_execution" && !held.ownerTurn.diagnostic?.deliveryUnverified ? {} : { deliveryUnverified: true as const }) } : {}) };
      const answer = owner && ownerFailureAnswer(request, owner, diagnostic, [recoveryRelay.credential], ownerFailureHandoffStatus(held.ownerTurn));
      if (answer) {
        changeRun(run.requestId, row => ({ ...row, ownerTurn: { ...row.ownerTurn!, diagnostic,
          lateAnswer: { body: { lease_id: run.leaseId, outcome: "answered", answer, duration_ms: Math.max(0, Date.now() - Date.parse(run.startedAt)) }, files: [] } } }));
        console.error("Owner relay restart retry exhausted", JSON.stringify({ requestId: run.requestId, diagnostic }));
        continue;
      }
    }
    if (run.ownerTurn) noteRelayOutcome(run.relayId, "failed:cancelled");
    const relay = readRelayStore().relays.find(
      (item) => item.id === run.relayId,
    );
    let delivery: RelayAnswerDelivery = "unconfirmed";
    // A diagnosed owner failure whose stop is confirmed still answers with its
    // saved scrubbed reason while the request is open and the owner target
    // still authorizes the reply; otherwise the generic restart failure.
    const saved = held.ownerTurn?.failureReply;
    const request = relay && saved && recoveryRequest ? requestSchema.parse(recoveryRequest) : null;
    const failureOwner = request && (held.ownerTurn?.context ?? ownerTierFor({ ownerTier: true }, request));
    const failureAnswer = request && failureOwner && saved
      ? ownerFailureAnswer(request, failureOwner, held.ownerTurn?.diagnostic ?? ownerTurnDiagnostic("exception", "Owner request could not be completed"),
        [relay!.credential], ownerFailureHandoffStatus(held.ownerTurn))
      : null;
    if (relay && saved && failureAnswer && canRecoverAsOwner && Date.now() >= Date.parse(saved.until)
      && ownerRelayFailureReplyAuthorized(run.relayId, run.targetId, run.requestId)) {
      const body = { lease_id: run.leaseId, outcome: "answered" as const, answer: failureAnswer,
        duration_ms: Math.max(0, Date.now() - Date.parse(run.startedAt)) };
      changeRun(run.requestId, row => ({ ...row, ownerTurn: { ...row.ownerTurn!, lateAnswer: { body, files: [] } } }));
      const sent = await deliverOwnerLateAnswer(relay, run.requestId, body, [],
        () => ownerRelayFailureReplyAuthorized(run.relayId, run.targetId, run.requestId));
      if (sent.delivery === "accepted") {
        settleInterruptedAnswer(run.relayId, run.targetId, run.requestId, "accepted", held.conversationId, failureAnswer, true, true);
        removeRunDirectory(run.runDir);
        dropRun(run.requestId);
      }
      continue;
    }
    const answer = saved && failureAnswer && Date.now() < Date.parse(saved.until)
      && ownerRelayFailureReplyAuthorized(run.relayId, run.targetId, run.requestId) ? failureAnswer : null;
    if (relay) {
      const body: ExternalRelayCompletion = answer
        ? { lease_id: run.leaseId, outcome: "answered", answer, duration_ms: Math.max(0, Date.now() - Date.parse(run.startedAt)) }
        : { lease_id: run.leaseId, outcome: "failed", reason: "install_restarted", detail: null };
      if (answer) {
        // Claim delivery custody under the ledger lock before the service can
        // post. A crash or missing ACK must never authorize a later /send.
        let claimed = false;
        await changeRunAsync(run.requestId, row => {
          if (row.leaseId !== held.leaseId || !row.ownerTurn || row.ownerTurn.leaseLoss || row.completionAccepted
            || row.ownerTurn.completionAttempt || row.ownerTurn.lateAnswer) return row;
          claimed = true;
          return { ...row, ownerTurn: { ...row.ownerTurn, completionAttempt: { body, files: [] } } };
        }, Date.now() + 5000);
        if (!claimed) continue;
      }
      let responseStatus = 0;
      try {
        await relayCall(
          relay.api_base,
          `/requests/${encodeURIComponent(run.requestId)}/complete`,
          "POST",
          body,
          relay.credential,
          { onResponseStatus: status => { responseStatus = status; }, prepareBody: () => {
            const current = readRunLedger().runs.find(row => row.requestId === held.requestId);
            if (!current || current.leaseId !== held.leaseId || current.ownerPid !== held.ownerPid || current.ownerIdentity !== held.ownerIdentity
              || current.ownerTurn?.leaseLoss || current.completionAccepted) throw new ExternalRelayError("cancelled", 401);
            if (answer && !ownerRelayFailureReplyAuthorized(run.relayId, run.targetId, run.requestId))
              throw new ExternalRelayError("cancelled", 401);
            return body;
          } },
        );
        delivery = "accepted";
      } catch (error) {
        if (responseStatus >= 300) recordCompletionRefusal(
          error instanceof ExternalRelayError ? error : new ExternalRelayError("unreachable"), responseStatus, run.requestId,
          refusal => recordAnswerCompletionRefusal(run.relayId, run.targetId, run.requestId, refusal));
        // A terminal refusal proves this completion was not accepted; a
        // transient error leaves its delivery uncertain.
        if (error instanceof ExternalRelayError && [400, 401, 404, 409, 413, 415, 422, 426].includes(error.status)
          && !(answer && error.status === 409 && error.code === "already_completed"))
          delivery = "refused";
        if (held.ownerTurn && error instanceof ExternalRelayError && error.status === 409 && error.code === "lease_lost") {
          const leaseLoss = { at: new Date().toISOString(), delivery: null };
          let lost: RunRecord | undefined;
          await changeRunAsync(run.requestId, row => {
            if (row.leaseId !== held.leaseId || row.ownerPid !== held.ownerPid || row.ownerIdentity !== held.ownerIdentity
              || !row.ownerTurn || row.completionAccepted) return row;
            lost = { ...row, ownerTurn: { ...row.ownerTurn, leaseLoss, completionAttempt: undefined } };
            return lost;
          }, Date.now() + 5000);
          if (lost) {
            await settleLostOwnerLease(lost);
            const current = readRunLedger().runs.find(row => row.requestId === held.requestId);
            if (current?.leaseId === held.leaseId && current.ownerTurn?.leaseLoss) {
              removeRunDirectory(held.runDir);
              settle();
            }
          }
          continue;
        }
      }
      if (answer) {
        await changeRunAsync(run.requestId, row => ({ ...row,
          ...(delivery === "accepted" ? { completionAccepted: true as const } : {}),
          ...(delivery === "unconfirmed" ? { capacityReleased: true as const } : {}),
          ownerTurn: { ...row.ownerTurn!, ...(delivery !== "unconfirmed" ? { completionAttempt: undefined } : {}) },
        }), Date.now() + 5000);
        if (delivery !== "accepted") {
          // Keep uncertain attempts fenced. Other definite refusals leave
          // the saved reply eligible for late delivery after its deadline.
          settleInterruptedAnswer(run.relayId, run.targetId, run.requestId, delivery, held.conversationId, answer, false, true);
          continue;
        }
      }
    }
    removeRunDirectory(run.runDir);
    const current = run.ownerTurn ? readRunLedger().runs.find(r => r.requestId === run.requestId) : undefined;
    settleInterruptedAnswer(run.relayId, run.targetId, run.requestId, delivery, current?.conversationId, answer, false, true);
    settle();
  }
  await sweepConversationsAsync(readRelayStore().relays, Date.now(), Date.now() + 5_000);
}
function removeRunDirectory(directory: string): void {
  if (path.dirname(path.resolve(directory)) === externalRelayTempRoot() && path.basename(directory).startsWith("llv-external-relay-"))
    fs.rmSync(directory, { recursive: true, force: true });
  else removeOwnerRunDirectory(directory);
}
/* A paired relay's targets come from endpoint 6 whenever the settings page
   reads them (at most every 30 s), every 5 min from the claim loop, and once
   after a confirm that listed none. The attempt time is kept per relay on
   the controller, so every module copy shares one rate limit, and a refresh
   already on the wire is joined rather than repeated. */
export const TARGETS_REFRESH_ON_READ_MS = 30_000;
export const TARGETS_REFRESH_IN_LOOP_MS = 300_000;
export const DESCRIPTOR_REFRESH_ON_READ_MS = 300_000;
export const DESCRIPTOR_REFRESH_ON_UNKNOWN_FEATURE_MS = 30_000;
export type TargetRefreshOutcome =
  | "changed"
  | "unchanged"
  | "skipped"
  | "failed"
  | "credential_rejected"
  | "gone";
export function refreshRelayTargets(
  id: string,
  minIntervalMs = 0,
): Promise<TargetRefreshOutcome> {
  const prior = targetRefreshes.get(id);
  if (prior?.running) return prior.running;
  if (prior && Date.now() - prior.at < minIntervalMs)
    return Promise.resolve("skipped");
  const entry: TargetRefresh = { at: Date.now(), running: null };
  targetRefreshes.set(id, entry);
  entry.running = refreshTargetsNow(id).finally(() => {
    entry.running = null;
  });
  return entry.running;
}
/** Refreshes every paired relay for a read of the settings page, waiting at
 * most `waitMs`; a slower service shows its list on the page's next read. */
export async function refreshTargetsForRead(waitMs = 2_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(
      readRelayStore().relays.flatMap((relay) => [
        refreshRelayTargets(relay.id, TARGETS_REFRESH_ON_READ_MS),
        // A feature the service ships after pairing («clone_create») shows
        // without a new pairing; a failed read here is not a request outcome.
        refreshRelayDescriptorFeatures(relay.id, DESCRIPTOR_REFRESH_ON_READ_MS, { quiet: true }),
      ]),
    ),
    new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
}
async function refreshTargetsNow(id: string): Promise<TargetRefreshOutcome> {
  try {
    const relay = readRelayStore().relays.find((item) => item.id === id);
    if (!relay) {
      targetRefreshes.delete(id);
      return "gone";
    }
    let remote;
    try {
      remote = await fetchRelayTargets(relay);
    } catch (error) {
      if (error instanceof ExternalRelayError && error.status === 401) {
        // The claim loop would learn the same on its next call; park it now.
        const loop = loops.get(id);
        if (loop) {
          loop.state = "credential_rejected";
          loop.stopped = true;
          loop.wake?.();
        }
        return "credential_rejected";
      }
      // Network, 5xx, 429 or a body that fails the schema: the stored list
      // stays, and the activity line says why it was not refreshed.
      const code =
        error instanceof ExternalRelayError && /^[a-z0-9_]{1,40}$/.test(error.code)
          ? error.code
          : "unreachable";
      noteRelayOutcome(id, `targets:${code}`);
      return "failed";
    }
    let changed = false;
    await updateRelayStoreAsync((store) => ({
      ...store,
      relays: store.relays.map((item) => {
        if (item.id !== id) return item;
        if (item.origin !== relay.origin || item.api_base !== relay.api_base
          || item.pairedAt !== relay.pairedAt || item.credential !== relay.credential) return item;
        const targets = mergeRelayTargets(item.targets, remote);
        if (JSON.stringify(targets) === JSON.stringify(item.targets))
          return item;
        changed = true;
        return { ...item, targets };
      }),
    }));
    // A new loop advertises slots from the new list, so a dropped target
    // stops being offered and an added one waits for its settings.
    if (changed) {
      await revokeOwnerRuns(id);
      refreshExternalRelayPollers(id);
    }
    return changed ? "changed" : "unchanged";
  } catch (error) {
    console.error(
      "External relay target refresh failed",
      error instanceof Error ? error.name : "unknown",
    );
    noteRelayOutcome(id, "targets:local_error");
    return "failed";
  }
}
export { CLAIM_FEATURES, ISOLATED_GUEST_REQUESTERS_ENABLED, relayClaimCapabilities } from "./claimCapabilities";
/** The same request builder is used by polling and install wire captures. */
export function relayClaimBody(relay: PairedRelay) {
  return { wait_s: Math.min(25, relay.limits.max_wait_s),
    ...relayClaimCapabilities(readRelayStore().relays.find(item => item.id === relay.id)),
    slots: advertisedSlots(relay) };
}
/** Every paired install refreshes before its first claim and every five minutes,
 * independently of the switches that gate individual optional features. */
export function refreshRelayDescriptorFeatures(id: string, minIntervalMs = 0, options: { quiet?: boolean; force?: boolean } = {}): Promise<TargetRefreshOutcome> {
  const now = Date.now();
  if (options.force) {
    const forced = forcedDescriptorRefreshes.get(id);
    if (forced?.running) return forced.running;
    if (forced && now - forced.at < DESCRIPTOR_REFRESH_ON_UNKNOWN_FEATURE_MS)
      return Promise.resolve("skipped");
    const prior = descriptorRefreshes.get(id);
    const entry: TargetRefresh = { at: now, running: null };
    forcedDescriptorRefreshes.set(id, entry);
    entry.running = (async () => {
      // The ordinary response may be stale by the time this forced refresh is
      // requested. Let it commit first, then read the descriptor again so it
      // cannot overwrite the feature list learned by this refresh.
      if (prior?.running) await prior.running;
      entry.at = Date.now();
      return refreshRelayDescriptorFeaturesNow(id, options);
    })().finally(() => { entry.running = null; });
    return entry.running;
  }
  const forced = forcedDescriptorRefreshes.get(id);
  if (forced?.running) return forced.running;
  const prior = descriptorRefreshes.get(id);
  if (prior?.running) return prior.running;
  if (prior && now - prior.at < minIntervalMs) return Promise.resolve("skipped");
  const entry: TargetRefresh = { at: now, running: null };
  descriptorRefreshes.set(id, entry);
  entry.running = refreshRelayDescriptorFeaturesNow(id, options).finally(() => { entry.running = null; });
  return entry.running;
}
async function refreshRelayDescriptorFeaturesNow(id: string, options: { quiet?: boolean }): Promise<TargetRefreshOutcome> {
  const relay = readRelayStore().relays.find((item) => item.id === id);
  if (!relay) { descriptorRefreshes.delete(id); forcedDescriptorRefreshes.delete(id); return "gone"; }
  const startedAt = Date.now();
  let observed: Awaited<ReturnType<typeof discoverRelay>>["descriptor"] | undefined;
  try {
    const { descriptor } = await discoverRelay(relay.origin);
    observed = descriptor;
    const features = descriptor.features ?? [];
    let changed = false;
    await updateRelayStoreAsync((store) => ({ ...store, relays: store.relays.map((item) => {
      if (item.id !== id || JSON.stringify(item.features ?? []) === JSON.stringify(features)) return item;
      changed = true;
      return { ...item, features };
    }) }));
    return changed ? "changed" : "unchanged";
  } catch {
    if (!options.quiet) noteRelayOutcome(id, "descriptor:unreachable");
    return "failed";
  } finally {
    try { await cloneDirectory().recordPublicationDescriptor(relay, startedAt, observed); }
    catch { console.info('[relay clone-capabilities] {"outcome":"publication_cache_unavailable"}'); }
  }
}
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** A long poll answered empty this soon did not wait for work. */
const FAST_EMPTY_CLAIM_MS = 1000;
/** Fast empty answers in a row the loop tolerates before it paces its claims. */
const FAST_EMPTY_CLAIMS_ALLOWED = 3;
const FAST_EMPTY_MAX_WAIT_MS = 30_000;
const activeRelayRequests = new Set<Promise<void>>();
async function poll(
  relay: PairedRelay,
  loop: PollLoop,
) {
  const diagnostics = pollDiagnostics.get(relay.id) ?? new RelayPollDiagnostics();
  pollDiagnostics.set(relay.id, diagnostics);
  let backoff = 5000;
  // A service that answers each claim at once with nothing would otherwise be
  // claimed from again immediately; after a few such answers the loop waits.
  let fastEmpty = 0;
  while (!loop.stopped) {
    await refreshRelayTargets(relay.id, TARGETS_REFRESH_IN_LOOP_MS);
    // A changed list restarted this relay's loop; a 401 parked it.
    if (loop.stopped) break;
    await refreshRelayDescriptorFeatures(relay.id, DESCRIPTOR_REFRESH_ON_READ_MS);
    if (loop.stopped) break;
    let responseStatus: number | undefined;
    let observed = false;
    const timeoutMs = (Math.min(25, relay.limits.max_wait_s) + 15) * 1000;
    // Recovery and target discovery can outlast the service window. Hand
    // over from the standby only when this Viewer is about to claim.
    markViewerClaiming();
    const claimedAt = Date.now();
    try {
      const result = await withViewerOperation("telegram.review-polls", () => relayCall<{ request?: unknown }>(
        relay.api_base,
        "/requests/claim",
        "POST",
        relayClaimBody(relay),
        relay.credential,
        {
          timeoutMs,
          signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), (loop.abort ??= new AbortController()).signal]),
          detailedErrors: true,
          onResponseStatus: status => { responseStatus = status; },
          maxBytes: relay.limits.max_response_bytes,
        },
      ));
      diagnostics.record({ outcome: result.status === 204 || result.status === 200 && !result.body?.request
        ? "ok-empty" : result.status === 200 ? "claimed" : `http:${result.status}`, status: result.status });
      observed = true;
      if (!loop.stopped) loop.state = "polling";
      backoff = 5000;
      if (result.status === 200 && result.body?.request && releasingRelayHolds()) {
        // This Viewer is stopping (a launcher stop or demotion) and a claim it
        // opened before still received a request: decline it busy with the
        // reason now, once, instead of running it in a process about to end.
        const decline = declineClaimBusy(relay, result.body.request, releaseBusyDetail(!!activeDrain()))
          .then(outcome => noteRelayOutcome(relay.id, outcome === "invalid" || outcome === "failed" ? "local_error" : "declined:busy"))
          .catch(() => console.warn("[external relay] busy outcome unavailable"))
          .finally(() => releaseDeclines.delete(decline));
        releaseDeclines.add(decline);
        break;
      }
      const current = readRelayStore().relays.find((item) => item.id === relay.id);
      if (result.status === 200 && result.body?.request) {
        let leaseReady!: () => void;
        const firstHeartbeat = new Promise<void>(resolve => { leaseReady = resolve; });
        const run = runClaimedRequest(current && controller.armed ? current : { ...relay, paused: true }, result.body.request, () =>
          wakeExternalRelayPoller(relay.id),
          { onUnknownFeature: () => refreshRelayDescriptorFeatures(relay.id, 0, { force: true }), onLeaseReady: leaseReady },
        );
        void run.then(leaseReady, leaseReady);
        const trackedRun = run
          .then((outcome) => {
            noteRelayOutcome(relay.id, relayOutcomeLabel(outcome));
          })
          .catch(() => {
            noteRelayOutcome(relay.id, "local_error");
          })
          .finally(() => activeRelayRequests.delete(trackedRun));
        activeRelayRequests.add(trackedRun);
        // Do not issue the next claim before the accepted request's first
        // heartbeat (and any required feature refresh) has settled.
        await firstHeartbeat;
      }
      if (loop.stopped || !current) break;
      const empty = result.status === 204 || result.status === 200 && !result.body?.request;
      fastEmpty = empty && Date.now() - claimedAt < FAST_EMPTY_CLAIM_MS ? fastEmpty + 1 : 0;
      if (fastEmpty >= FAST_EMPTY_CLAIMS_ALLOWED)
        await waitForPollRetry(loop, Math.min(FAST_EMPTY_CLAIM_MS * 2 ** (fastEmpty - FAST_EMPTY_CLAIMS_ALLOWED), FAST_EMPTY_MAX_WAIT_MS));
    } catch (error) {
      if (!observed) diagnostics.record(relayPollFailure(error, responseStatus));
      if (loop.stopped) break;
      if (error instanceof ExternalRelayError && error.status === 401) {
        loop.state = "credential_rejected";
        break;
      }
      if (error instanceof ExternalRelayError && error.status === 426) {
        loop.state = "unsupported_version";
        break;
      }
      if (error instanceof ExternalRelayError && error.status === 429) {
        loop.state = "rate_limited";
        await waitForPollRetry(loop, (error.retryAfterSeconds ?? 5) * 1000);
        continue;
      }
      if (isUnknownFeatureRefusal(error)) {
        const refreshed = await refreshRelayDescriptorFeatures(relay.id, 0, { force: true });
        if (loop.stopped) break;
        // Retry with a changed descriptor now; unchanged refusals keep the
        // ordinary backoff so a persistent 4xx cannot spin the claim loop.
        if (refreshed === "changed") continue;
      }
      loop.state = "unreachable";
      await waitForPollRetry(loop, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}
export function ensureExternalRelayPollers(): void {
  if (isStagingMode() || controller.exiting) return;
  if (!controller.armed) {
    controller.armed = true;
    endRelayHoldRelease();
    if (mayRunStateStartupMutation(externalRelayFile("runs")))
      controller.dmTaskRecovery = new DmTaskDeliveryRecovery(() => !activeDrain());
    const tick = () => {
      void sweepAndRefresh();
      const recovery = controller.dmTaskRecovery;
      if (recovery) void withViewerOperation("telegram.dm-task-recovery", () => recovery.run())
        .catch(error => console.warn("Relay DM task delivery recovery deferred", error instanceof Error ? error.name : "unknown"));
    };
    tick();
    controller.sweepTimer = setInterval(tick, 60_000);
    controller.sweepTimer.unref();
    const cloneSignal = controller.cloneSignal = new AbortController();
    const checkClones = () => void runExternalRelayClonePass(cloneSignal.signal).catch(() => console.warn("Relay clone poll pass deferred"));
    checkClones();
    controller.cloneTimer = setInterval(checkClones, CLONE_POLL_MS);
    controller.cloneTimer.unref();
    return;
  }
  refreshExternalRelayPollers();
}

export function runExternalRelayClonePass(signal?: AbortSignal): Promise<void> {
  return controller.clonePass ??= withViewerOperation("external-relay.clone-poll", async () => {
    const now = Date.now();
    if (now - (controller.clonePreviewsSweptAt ?? 0) >= 60_000) {
      controller.clonePreviewsSweptAt = now;
      await sweepCloneAvatarPreviews(now).catch(() => console.warn("Relay clone preview sweep deferred"));
    }
    // The store is replaced atomically. Idle passes can skip decoding it until its revision changes.
    const filename = externalRelayFile("relays");
    const file = fs.statSync(filename, { throwIfNoEntry: false });
    const revision = file ? `${filename}:${file.ino}:${file.mtimeMs}` : "absent";
    if (revision === controller.cloneIdleRevision) return;
    const relays = readRelayStore().relays.filter(relay =>
      offersCloneCreate(relay) && (relay.cloneRequest || relay.cloneCreated));
    if (relays.length) await pollCloneRequests(relays, signal);
    else controller.cloneIdleRevision = revision;
  }).finally(() => { delete controller.clonePass; });
}
export async function waitForExternalRelayRuns(): Promise<void> {
  while (activeRelayRequests.size) await Promise.allSettled([...activeRelayRequests]);
}
async function sweepAndRefresh(): Promise<void> {
  for (const diagnostics of pollDiagnostics.values()) diagnostics.summarize();
  try {
    await sweepExternalRelayOrphans();
  } catch (error) {
    console.error("External relay orphan sweep failed", error instanceof Error ? error.name : "unknown");
  }
  try {
    refreshExternalRelayPollers();
  } catch (error) {
    console.error("External relay poller refresh failed", error instanceof Error ? error.name : "unknown");
  }
  // Answer records leave once their retention has run out; only the
  // process that owns the state directory removes them.
  if (
    Date.now() - (controller.prunedAt ?? 0) >= PRUNE_INTERVAL_MS &&
    mayRunStateStartupMutation(relayAnswersRoot())
  ) {
    controller.prunedAt = Date.now();
    pruneAnswerRecords(Date.now(), () => readRunLedger().runs);
    await sweepConversationsAsync(readRelayStore().relays, Date.now(), Date.now() + 5_000);
  }
}
export function refreshExternalRelayPollers(changedId?: string): void {
  if (!controller.armed || isStagingMode()) return;
  const relays = readRelayStore().relays;
  for (const id of pollDiagnostics.keys()) if (!relays.some(relay => relay.id === id)) pollDiagnostics.delete(id);
  for (const [id, loop] of loops)
    if (
      id === changedId ||
      !relays.some((relay) => relay.id === id && !relay.paused)
    ) {
      loop.stopped = true;
      loop.retiring = true;
      loop.state = "paused";
      loop.wake?.();
      if (loop.finished) loops.delete(id);
    }
  for (const relay of relays)
    if (!relay.paused && !loops.has(relay.id)) {
      const loop: PollLoop = {
        stopped: false,
        state: "polling" as PollerState,
      };
      loops.set(relay.id, loop);
      // Settings changes and stop drain the pending HTTP claim before another
      // loop can replace it. A received lease is still admitted or declined
      // against the current settings by the runner.
      loop.done = poll(relay, loop).finally(() => {
        loop.finished = true;
        if (loop.retiring && loops.get(relay.id) === loop) {
          loops.delete(relay.id);
          refreshExternalRelayPollers();
        }
      });
    }
}
export function stopExternalRelayPollers(): void {
  if (controller.armed) markViewerStopped();
  controller.armed = false;
  if (controller.sweepTimer) clearInterval(controller.sweepTimer);
  controller.sweepTimer = null;
  if (controller.cloneTimer) clearInterval(controller.cloneTimer);
  controller.cloneSignal?.abort();
  delete controller.cloneTimer;
  delete controller.cloneSignal;
  delete controller.cloneIdleRevision;
  const recovery = controller.dmTaskRecovery;
  delete controller.dmTaskRecovery;
  if (recovery) void recovery.close()
    .catch(error => console.warn("Relay DM task recovery shutdown failed", error instanceof Error ? error.name : "unknown"));
  for (const [id, loop] of loops) {
    loop.stopped = true;
    loop.retiring = true;
    loop.state = "paused";
    loop.wake?.();
    if (loop.finished) loops.delete(id);
  }
}
/** How long before its bound a release ends the claims still on the wire. */
const RELEASE_CLAIM_ABORT_MARGIN_MS = 300;
/** Ends this process's claiming for a demotion or a launcher stop, within
    `timeoutMs`: it marks the release first, so a hold or a claim that
    returns from here on is declined `busy` with the reason
    (`releaseBusyDetail`); stops the pollers; and waits for the held
    requests' completions. A demoted process lives on, so a claim still on
    the wire declines whatever it returns whenever it returns. A process about
    to exit (`claims: "end"`) waits for those claims until shortly before the
    bound, aborts the rest, and waits for their completions too. Never throws. */
export async function releaseExternalRelay(timeoutMs: number, options: { claims: "leave" | "end" } = { claims: "leave" }): Promise<void> {
  beginRelayHoldRelease();
  stopExternalRelayPollers();
  const open = options.claims === "end" ? [...loops.values()].filter(loop => !loop.finished) : [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number, run: () => void) => new Promise<void>(resolve => {
    const timer = setTimeout(() => { run(); resolve(); }, Math.max(0, ms));
    timer.unref?.();
    timers.push(timer);
  });
  const abortAt = after(timeoutMs - RELEASE_CLAIM_ABORT_MARGIN_MS, () => { for (const loop of open) loop.abort?.abort(); });
  const settled = (async () => {
    await Promise.allSettled([
      declineHeldRelayRequests(timeoutMs),
      Promise.race([Promise.allSettled(open.map(loop => loop.done)), abortAt]),
    ]);
    // A claim that returned a request before it ended is being declined now,
    // and a request claimed just before the release may still be on its way
    // into the hold, where the release declines it.
    await Promise.allSettled([...open.map(loop => loop.done), ...releaseDeclines,
      ...(options.claims === "end" ? activeRelayRequests : [])]);
  })();
  try {
    await Promise.race([settled, after(timeoutMs, () => {})]);
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}
/** The launcher stops a Viewer with SIGTERM and kills it two seconds later
    (`stopChild` in `bin/cli.mjs`); an in-place relaunch for a deploy does the
    same. Such a Viewer never reaches demotion, and what it holds lives only
    in its memory. This release fits inside the two seconds. */
export const EXTERNAL_RELAY_EXIT_RELEASE_MS = 1_500;
type ExitReleaseOptions = { timeoutMs?: number };
export function releaseExternalRelayForExit(timeoutMs = EXTERNAL_RELAY_EXIT_RELEASE_MS): Promise<void> {
  controller.exiting = true;
  return releaseExternalRelay(timeoutMs, { claims: "end" });
}
type ExitSignalTarget = Pick<NodeJS.Process, "on" | "once" | "listeners" | "removeListener" | "listenerCount" | "exit">;
/** Installed once per Viewer process when its controllers start. `next start`
    has already installed its own SIGTERM handler by then, which closes the
    server and calls `process.exit(143)`; run beside the release, it could end
    the process before the busy completions are sent. So this takes over the
    SIGTERM listeners present at install: on SIGTERM it runs the release first
    and then hands the signal to them in their order. With none, it exits 143
    itself. A listener added later runs at once, as before. Returns the undo. */
export function installExternalRelayExitRelease(target: ExitSignalTarget = process, options: ExitReleaseOptions = {}): () => void {
  if (controller.exitReleaseInstalled) return () => {};
  controller.exitReleaseInstalled = true;
  const prior = target.listeners("SIGTERM") as ((signal: NodeJS.Signals) => void)[];
  for (const listener of prior) target.removeListener("SIGTERM", listener);
  let fired = false;
  const onSignal = () => {
    fired = true;
    void releaseExternalRelayForExit(options.timeoutMs)
      .catch(error => console.error("[external relay] exit release failed", error instanceof Error ? error.name : "unknown"))
      .finally(() => {
        for (const listener of prior) {
          try { listener.call(target, "SIGTERM"); }
          catch (error) { console.error("[external relay] SIGTERM listener failed", error instanceof Error ? error.name : "unknown"); }
        }
        if (!prior.length && target.listenerCount("SIGTERM") === 0) target.exit(143);
      });
  };
  target.once("SIGTERM", onSignal);
  // The undo (tests; production never calls it) restores the listeners and
  // ends this process's exit state, so a later install or arm starts clean.
  return () => {
    if (!controller.exitReleaseInstalled) return;
    controller.exitReleaseInstalled = false;
    controller.exiting = false;
    endRelayHoldRelease();
    if (!fired) {
      target.removeListener("SIGTERM", onSignal);
      for (const listener of prior) target.on("SIGTERM", listener);
    }
  };
}
export function externalRelayRows() {
  return readRelayStore().relays.map((relay) => ({
    id: relay.id,
    state: relayPollerStatus(relay.id),
    running: Object.fromEntries(
      relay.targets.map((target) => [
        target.id,
        runningCount(relay.id, target.id),
      ]),
    ),
  }));
}
