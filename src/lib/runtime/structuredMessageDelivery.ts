import { LEGATUS_ACCESS_CHANGED, legatusDispatchAllowed, refuseTickLegatusAgenda } from "@/lib/monitor/legatusRelay";
import { withClaudeVideoDigests } from "./videoAttachmentIntake";
import { settlementDeadlineForRow } from "./sendSettlement";
import { assertProactiveTaskExecution, proactiveConversationTaskIds, proactiveConversationContext } from "@/lib/tasks/proactiveExecution";
import { seatRecipientVerdict, seatRecipientVerdictAsync, SEND_SEAT_REVOKED_REASON } from "@/lib/orchestrator/seatChannel";
import { spawnDiagnosticError, spawnDiagnosticErrorFor } from "@/lib/agent/spawnDiagnostics";
import { DeliveryAdmissionRefusedError, type DeliveryAdmissionGuard } from "@/lib/deliveryAdmission";
import { isLegatusHandoffKey, LEGATUS_HANDOFF_REVOKED, ownerRelayOperationAuthorized, ownerRelaySpawnAuthorized } from "@/lib/externalRelay/ownerAuthority";
import crypto from "node:crypto";
import path from "node:path";

import {
  agentRegistry,
  conversationIdsResolvingTo,
  readOnlyConversationLookupFromSnapshot,
  DeliveryReservationConflictError,
  REGISTRY_WRITER_BUSY,
  RegistryWriterBusyError,
  type AgentRegistry,
  type RegistryConversation,
} from "@/lib/agent/registry";
import { registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { canRecoverIdleCodexSend } from "@/lib/agentState/control";
import { structuredHostsEnabled } from "./flags";
import { readRetiredAccountIds } from "@/lib/accounts/accountsStore";
import type { AgentEngine } from "@/lib/agent/cli";
import { deliveryFence } from "@/lib/accounts/migration/coordinator";
import { withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { requestAccountMigrationTick } from "@/lib/accounts/migration/controllerSignal";
import { actingOperation, actuationBusy, withConversationActuation, type ActuationLease } from "@/lib/deliveryActuation";
import { orchestratorRecipientRefusal, orchestratorRecipientRefusalAsync } from "@/lib/orchestrator/seats";
import { deputyDeliveryRefusal, deputyMessageKey, deputyNamingIn, productionDeputyPrincipal, readDeputyFileOrNull } from "@/lib/orchestrator/deputies";
import type { HeldDelivery, HeldDeliveryCommand, ViewerConversationId } from "@/lib/accounts/migration/contracts";

import type { SelectedContextRef } from "@/lib/selection/selectedContext";
import {
  conversationDeliverabilityFromRecord,
  deliverabilityFailureMessage,
  deliverabilityRequiresRecovery,
  type ConversationDeliverabilityCondition,
} from "@/lib/conversation/deliverability";

import type { MessageOrigin } from "./messageOrigin";
import { isRuntimeHostTransportFailure, readRuntimeSession, runtimeHostClient, type RuntimeHostClient } from "./client";
import {
  isStructuredHostKind,
  LIVE_CONTEXT_NOT_ACKNOWLEDGED,
  RUNTIME_IDEMPOTENCY_KEY_LIMIT,
  runtimeIdempotencyKeyAdmissible,
  type RuntimeOperationReceipt,
  type RuntimeOperationResult,
  type RuntimeSendSettings,
  type RuntimeSession,
  runtimeIdleKillMatches,
} from "./contracts";
import { republishStructuredDeliveryHost } from "./structuredDeliveryController";
import { deadStageHostReason, recoverDeadStructuredConversation, StructuredOrphanGraceError, StructuredOrphanStopRefusedError, StructuredRecoveryHeldForUpdateError, StructuredResumeUnpublishedError } from "./structuredRecovery";
import { STAGE_ATTEMPT_SETTLED_CODE, StageAttemptSettledError } from "./stageGitEnvironment";
import { runtimeImageCapability, runtimeImageRefsForUploads, runtimeImageStore, type RuntimeImageUpload } from "./runtimeImageStore";
import { admitRuntimeImagePayload } from "./runtimeImageAdmission";
import {
  assertStructuredTextEnvelope,
  structuredContent,
  StructuredEnvelopeTooLargeError,
  type RuntimeImageCapability,
  type StructuredImageRef,
} from "./structuredContent";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { ownedDeliveryProgressStore, type DeliveryProgressRecord } from "./deliveryProgress";
import type { DeliveryWaitReason } from "./deliveryWaitReason";
import { switchWaitReason, admissionRecordStanding, recordAdmissionWait, recordWait, stillAtStep, stillOwnsRecord, type DeliveryProgressPort, type RecordedWait } from "./recordWait";
import { STRUCTURED_DELIVERY_TIMING } from "./structuredDeliveryQueue";
import { markStructuredRuntimeSessionRecovered } from "./startupStatus";
import { isInterruptionObligationId } from "./interruptionObligations";
import { isInterruptedCodexContinuationId, RECOVERY_NOTICE_ORIGIN } from "./recoveryNotices";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { RoleMemoryChanged } from "@/lib/memory/privacy";

function receiptAttemptForOperation(registry: AgentRegistry, operationId?: string | null, launchId?: string | null): string | null | undefined {
  const fromOperation = operationId?.startsWith("spawn_message_") ? operationId.slice("spawn_message_".length) : null;
  if (launchId && fromOperation && launchId !== fromOperation) {
    // Preserve collection order when the diagnostic identities disagree.
    return registryRowsMatching(registry.readOnlySnapshot(), "receipts", "launchId",
      [launchId, fromOperation])[0]?.clientAttemptId;
  }
  const id = launchId || fromOperation;
  return id ? registry.spawnReceipt(id)?.clientAttemptId : undefined;
}

export interface StructuredMessageRequest {
  /** Live authorization at fresh reservation, after runtime and lock waits. */
  admissionGuard?: DeliveryAdmissionGuard;
  /** Async authority hydration before the reservation writer wait. */
  admissionGuardAsync?: () => Promise<void>;
  /** The autonomous caller's authority fence during replacement host publication. */
  recoveryAuthorityGuard?: () => void;
  /** A persisted checkout cut carries a unique, one-time admission proof for
      its deterministic recovery key, including on legacy conversation rows. */
  freshCheckoutCutAdmission?: true;
  path: string;
  conversationId?: string | null;
  clientMessageId?: string | null;
  operationId?: string;
  kind?: "send" | "steer" | "inject";
  policy?: "queue" | "context-or-queue" | "steer-if-active" | "steer-or-queue" | "idle-only" | "replace-turn" | "interrupt-active";
  turnId?: string | null;
  onlyIfIdle?: import("./contracts").RuntimeIdleKillFence;
  text: string;
  images?: RuntimeImageUpload[];
  imageRefs?: StructuredImageRef[];
  hasImages?: boolean;
  /** Per-turn runtime settings snapshot (issue #390 §10): rides the durable
      send effect so a replayed key re-delivers with identical settings. A
      migration hold drops the override (absent = today's behavior) — the held
      command format predates it and stays untouched. */
  runtime?: RuntimeSendSettings;
  /** The Viewer card selected at submission (#844): rides the durable send
      effect so a replayed key re-delivers naming the SAME card, and the
      transcript record keeps the reference the operator actually submitted. */
  selectedContext?: SelectedContextRef;
  /** Message authorship stamped by the admitting surface (#1117): rides the
      durable send effect onto the delivery evidence (Claude ledger record,
      Codex structured-user marker). A migration hold persists it on the held
      command and replays it at drain time, so a held operator message never
      resurfaces as a system row nor a held relay as an operator bubble. */
  origin?: MessageOrigin;
  /** Set only by a spawn delivering its own first message: the launch whose
      account choice the lazy move onto the routed account leaves standing
      (#2051). The registry honours it only for the launch that created the
      conversation's current generation, on that generation's account. */
  launchId?: string;
  /** Current role-memory revision for a pipeline's first message. */
  roleMemoryRevision?: string;
  /** Admission time of the work this message continues (a stage attempt the
      controller follows up on). Kept on the reservation so an update drain
      treats the message as part of that cohort. */
  cohortAt?: string;
}

export type StructuredMessageResult =
  | { ok: true; structured: true; target: string | null; outcome: "queued" | "delivering" | "delivered"; operationId: string; receipt: RuntimeOperationReceipt; spawned?: boolean }
  /* #1131: `held` is an ACCEPTED send — it has a durable reservation and an
     operation id — so it answers with that id like every other accepted send.
     Without it a hold was the one acceptance a caller could never ask about
     afterwards, which put `queued` back at the end of the story. */
  | { ok: true; structured: true; target: string | null; outcome: "held"; operationId: string; spawned?: boolean; waitReason?: string; detail?: string; deadlineAt?: string }
  | { ok: false; structured: true; outcome: "failed"; error: string; status: number; operationId?: string; receipt?: RuntimeOperationReceipt; successorConversationId?: string; transportUncertain?: true; code?: string; seatConversationId?: string; admission?: "refused" };

export interface StructuredMessageDependencies {
  /** Trusted caller fence, repeated immediately before first-prompt dispatch. */
  authorizeDispatch?: () => void | Promise<void>;
  /** Synchronous authority check at the socket write, after connection admission. */
  authorizeBeforeWrite?: () => void;
  /** Runtime journal fence for a staged launch's first prompt admission. */
  admissionDeadline?: number;
  /** Controller-only eligibility, checked after runtime reads and before admission. */
  idleContinuationAllowed?: () => boolean | Promise<boolean>;
  /** The actuation section a caller already holds for this conversation (the migration drain), handed down
      explicitly; without it the send waits for the section like any other actuator. */
  actuationLease?: ActuationLease;
  enabled?: () => boolean;
  client?: () => RuntimeHostClient | null;
  registry?: () => AgentRegistry;
  kick?: (freshAdmission?: boolean, conversationId?: string, operationId?: string) => unknown;
  /** Resolves only after the operation-scoped queue receives the bound host's
      injection response. A generic wake callback cannot satisfy this contract. */
  injectionAck?: (conversationId: string, operationId: string) => Promise<void>;
  requestMigrationTick?: () => void;
  startupFailed?: () => boolean;
  startupRecovered?: () => void;
  recover?: typeof recoverDeadStructuredConversation;
  republish?: (key: RuntimeSession["sessionKey"]) => Promise<boolean>;
  storeImages?: (images: readonly RuntimeImageUpload[]) => StructuredImageRef[];
  /** The refs `storeImages` would publish, computed without writing — used by
      the same-key conflict preflight so a changed payload rejects blob-free. */
  previewImageRefs?: (images: readonly RuntimeImageUpload[]) => StructuredImageRef[];
  /** Cross-process fence spanning image publication and durable reservation. */
  withImageAdmissionLock?: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Set only by startup recovery when it delivers the continuation an
      interruption obligation is owed (#1835). A dependency on purpose: nothing
      a request body carries can set it. It admits that continuation to a
      seat's live deputy, whose one job the release cut. */
  interruptionContinuation?: boolean;
  /** Where the admitted operation's waits are recorded; the Viewer's own
      store by default, and nothing in a process that holds none. */
  progress?: DeliveryProgressPort | null;
}

function progressPort(progress: DeliveryProgressPort | null | undefined): DeliveryProgressPort | null {
  return progress === undefined ? ownedDeliveryProgressStore() : progress;
}

/**
 * A step after a command left the process (rule a, step 4): it may race the
 * delivery queue, which continues the same record once the journal lists the
 * operation, so it writes only while the record is still the one this request
 * wrote last.
 */
function recordWaitUnlessContinued(
  progress: DeliveryProgressPort | null,
  registry: AgentRegistry,
  reservation: HeldDelivery,
  written: DeliveryProgressRecord | null,
  wait: RecordedWait,
): DeliveryProgressRecord | null {
  if (!progress || !written) return null;
  try {
    if (!stillAtStep(progress.get(reservation.command.operationId), written)) return null;
  } catch {
    return null;
  }
  return recordWait(progress, registry, reservation, wait);
}

/** The ending a request decided for its own send, on its record. */
function settleRecord(progress: DeliveryProgressPort | null, operationId: string, state: "delivered" | "failed" | "uncertain", reason: string | null): void {
  if (!progress) return;
  try {
    progress.settle?.(operationId, state, reason);
  } catch (error) {
    spawnDiagnosticError("[structured delivery] progress record failed", { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Whether a payload can be handed to a host with this image capability
 * (Note 2). Admission and the account-migration drain both ask it, from the
 * stored refs, so a rejection admission decided but could not write is
 * enforced again before the drain's command.
 */
export function payloadRefusal(
  capability: RuntimeImageCapability,
  engine: "claude" | "codex" | "copilot" | "antigravity",
  refs: readonly StructuredImageRef[],
  wantsImages = refs.length > 0,
): { error: string; status: number } | null {
  if (!wantsImages) return null;
  if (!capability.supported && engine !== "codex") {
    return { error: capability.reason ?? "structured image delivery is unavailable", status: 409 };
  }
  const encodedBytes = refs.reduce((total, ref) => total + 4 * Math.ceil(ref.bytes / 3), 0);
  if (encodedBytes > capability.maxEncodedBytesPerRequest) {
    return { error: "runtime image request encoding is too large", status: 413 };
  }
  return null;
}

/**
 * Ends a reservation the request itself decided cannot be delivered: a resume
 * that cannot publish, a payload the recovered host cannot take. The write
 * waits for the lock off the loop (rule c). Refused, nothing was written and
 * the send stays accepted: the request answers it held, its record names the
 * ending still owed, and the drain reaches the same ending (Note 2).
 */
async function endReservationForRequest(
  registry: AgentRegistry,
  progress: DeliveryProgressPort | null,
  reservation: HeldDelivery,
  failure: string,
  refusedReason: DeliveryWaitReason = "awaiting-host",
): Promise<{ ended: true; error: string } | { ended: false }> {
  const operationId = reservation.command.operationId;
  const ended = await registry.deliveryWrite({ label: "delivery.terminalize", operationId },
    () => registry.terminalizeHeldDelivery(reservation.id, failure));
  if (!ended.acquired) {
    recordWait(progress, registry, reservation, { reason: refusedReason, detail: `its ending could not be written yet (${failure})` });
    return { ended: false };
  }
  const error = ended.value.error ?? failure;
  settleRecord(progress, operationId, "failed", error);
  return { ended: true, error };
}

function acceptedHeld(operationId: string, target: string | null = null, spawned = false): Extract<StructuredMessageResult, { outcome: "held" }> {
  return { ok: true, structured: true, target, outcome: "held", operationId, ...(spawned ? { spawned: true } : {}) };
}

function injectionAckUnavailable(operationId: string, error: string): StructuredMessageResult {
  return { ok: false, structured: true, outcome: "failed", error, status: 503, operationId, transportUncertain: true };
}

/** A send whose only route was restarting a settled stage attempt's host ends
    now, with the refusal that says what to do instead. The rehost refused
    before any host could take it, so the message never left. */
async function refuseSettledStageSend(
  registry: AgentRegistry,
  progress: DeliveryProgressPort | null,
  reservation: HeldDelivery,
  error: StageAttemptSettledError,
): Promise<StructuredMessageResult> {
  const settled = await endReservationForRequest(registry, progress, reservation, error.refusal);
  if (!settled.ended) return acceptedHeld(reservation.command.operationId);
  return {
    ok: false,
    structured: true,
    outcome: "failed",
    error: settled.error,
    status: 409,
    code: STAGE_ATTEMPT_SETTLED_CODE,
    operationId: reservation.command.operationId,
  };
}

/** The reservation behind one accepted operation, read by its key. */
function reservationFor(registry: AgentRegistry, operationId: string): HeldDelivery | null {
  return Object.values(registry.deliverySnapshotForOperation(operationId).heldDeliveries)
    .find((candidate) => candidate.command.operationId === operationId) ?? null;
}



/** Serializes preflight → publication → reservation per (conversation,
    client message id) within this process. Two racing changed payloads see a
    durable winner before the losing request publishes anything. */
const admissionSections = new Map<string, Promise<unknown>>();

async function withAdmissionSection<T>(key: string | null, run: () => T | Promise<T>): Promise<T> {
  if (!key) return run();
  const queued = (admissionSections.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  admissionSections.set(key, queued);
  try {
    return await queued;
  } finally {
    if (admissionSections.get(key) === queued) admissionSections.delete(key);
  }
}

export interface HeldStructuredMessageRequest {
  conversationId: string;
  runtimeConversationId?: string;
  path: string;
  deliveryId: string;
  clientMessageId: string;
  text: string;
  imageRefs?: StructuredImageRef[];
  command?: HeldDeliveryCommand;
  /** The coordinator is reconciling an attempt that may have reached the host. */
  reconcileUncertain?: boolean;
}

export interface HeldStructuredMessageDependencies {
  enabled?: () => boolean;
  client?: () => RuntimeHostClient | null;
  registry?: () => AgentRegistry;
  kick?: () => void | Promise<void>;
  startupFailed?: () => boolean;
  startupRecovered?: () => void;
  republish?: (key: RuntimeSession["sessionKey"]) => Promise<boolean>;
  recover?: typeof recoverDeadStructuredConversation;
  /** Where each drain attempt's wait is recorded; the Viewer's own store by default. */
  progress?: DeliveryProgressPort | null;
}

/** A held delivery that never reached dispatch, left queued with the reason
    (#1974). The drain retries it as unactuated and fails it, naming this
    cause, once it has waited out its bound. */
export interface HeldForRetry {
  outcome: "held";
  cause: string;
  /** What the send waits on meanwhile, for its progress record. */
  waitReason?: DeliveryWaitReason;
  /** The wait is an orphaned host's grace or held stop, which carries its own
      deadline: the drain gives the attempt back instead of spending it. */
  orphanStop?: true;
}

/** A payload the host the drain reached cannot take (Note 2): never
    dispatched, so it ends `failed` with the cause and may be sent again. */
export interface HeldRejection {
  outcome: "rejected";
  cause: string;
}

export type HeldStructuredMessageOutcome = "delivered" | "failed" | "delivery-uncertain" | "held" | HeldForRetry | HeldRejection | null;

function heldForRetry(cause: string, waitReason: DeliveryWaitReason = "awaiting-host"): HeldForRetry {
  return { outcome: "held", cause, waitReason };
}

function deputyDrainAuthorityCurrent(
  request: HeldStructuredMessageRequest,
  operationId: string,
  registry: AgentRegistry,
): boolean {
  const keyedAttempt = /^deputy_ask_[a-f0-9]{40}$/.test(request.clientMessageId);
  if (!keyedAttempt) return true;
  const file = readDeputyFileOrNull();
  if (!file) return false;
  const named = deputyNamingIn(file, { conversationId: request.conversationId, path: request.path });
  if (!named) return false;
  const deputy = named.deputy;
  if (!deputy || deputy.state !== "pending"
    || deputy.deputyConversationId !== request.conversationId
    || !deputy.artifactPath || path.resolve(deputy.artifactPath) !== path.resolve(request.path)
    || request.clientMessageId !== deputyMessageKey(deputy.askId, deputy.attempt ?? 0)) return false;
  const principal = productionDeputyPrincipal(request.conversationId);
  if (!principal || principal.askId !== deputy.askId || principal.seatConversationId !== deputy.seatConversationId
    || principal.seatEpoch !== deputy.seatEpoch) return false;
  const admission = registry.deliveryAdmissionForKey(request.conversationId, request.clientMessageId);
  return admission.outcome === "admitted" && admission.deliveryId === request.deliveryId
    && admission.operationId === operationId;
}

async function deputyDrainFence(
  request: HeldStructuredMessageRequest,
  operationId: string,
  registry: AgentRegistry,
): Promise<HeldStructuredMessageOutcome | undefined> {
  if (!/^deputy_ask_[a-f0-9]{40}$/.test(request.clientMessageId)) return undefined;
  let verdict: "allowed" | "rejected" | "busy";
  try {
    verdict = await withViewerOperation("runtime.delivery.deputy-authority", () => withAccountMutationLockAsync(() => {
      return deputyDrainAuthorityCurrent(request, operationId, registry) ? "allowed" : "rejected";
    }, { caller: "deputy held delivery authority" }));
  } catch {
    verdict = "busy";
  }
  if (verdict === "rejected") return { outcome: "rejected", cause: "the parallel question's seat, attempt, or delivery reservation is no longer current" };
  if (verdict === "busy") return heldForRetry("the parallel question's authority is being updated");
  return undefined;
}

type DeputyDrainDispatch = { dispatched: RuntimeOperationResult } | { blocked: HeldStructuredMessageOutcome };

async function deputyDrainDispatchFence(
  request: HeldStructuredMessageRequest,
  operationId: string,
  registry: AgentRegistry,
  dispatch: () => Promise<RuntimeOperationResult>,
): Promise<DeputyDrainDispatch> {
  if (!/^deputy_ask_[a-f0-9]{40}$/.test(request.clientMessageId)) {
    return { dispatched: await dispatch() };
  }
  let commandStarted = false;
  try {
    return await withViewerOperation("runtime.delivery.deputy-authority", () =>
      withAccountMutationLockAsync(async () => {
        if (!deputyDrainAuthorityCurrent(request, operationId, registry)) {
          return { blocked: {
            outcome: "rejected",
            cause: "the parallel question's seat, attempt, or delivery reservation is no longer current",
          } };
        }
        // Keep the same lock seat rotation uses until the runtime host has
        // durably admitted this command. A check whose lock is released before
        // this await leaves the question authorized by a stale snapshot.
        commandStarted = true;
        return { dispatched: await dispatch() };
      }, { caller: "deputy held delivery dispatch" }));
  } catch (error) {
    if (commandStarted) throw error;
    return { blocked: heldForRetry("the parallel question's authority is being updated") };
  }
}

/**
 * Marks a refusal given before anything was reserved or dispatched (#2020).
 *
 * Nothing under the send's key exists when one of these answers, so the
 * caller may record the send as not executed and say why. Without the mark a
 * 503 with no operation id reads as "may have run", and every later lookup of
 * the send answered `outcome_unknown` for ever.
 */
function refusedBeforeReservation<T extends Extract<StructuredMessageResult, { ok: false }>>(result: T): T {
  return { ...result, admission: "refused" };
}

function ownershipUnavailable(condition: ConversationDeliverabilityCondition = "synchronizing"): Extract<StructuredMessageResult, { ok: false }> {
  return refusedBeforeReservation({
    ok: false,
    structured: true,
    outcome: "failed",
    error: deliverabilityFailureMessage({ condition }),
    status: 503,
  });
}

/** A send addressed to a terminally superseded round (issue #383) never forks
    it through implicit recovery — it answers with the live chain end. */
function supersededRejection(
  registry: AgentRegistry,
  conversation: Pick<RegistryConversation, "id" | "supersededBy"> | null,
): StructuredMessageResult | null {
  if (!conversation?.supersededBy) return null;
  return refusedBeforeReservation({
    ok: false,
    structured: true,
    outcome: "failed",
    error: "superseded",
    status: 409,
    successorConversationId: registry.supersedenceChainTail(conversation.id),
  });
}

/** The reservation write never got the delivery record's lock, so nothing
    exists under the send's key (#3782). The message stays the shared one. */
class ReservationWriterBusyError extends Error {
  constructor() { super(REGISTRY_WRITER_BUSY); this.name = "ReservationWriterBusyError"; }
}

function deliveryFailure(error: unknown): Extract<StructuredMessageResult, { ok: false }> {
  if ((error as { code?: string } | null)?.code === "STAGED_LAUNCH_DEADLINE") return refusedBeforeReservation({
    ok: false, structured: true, outcome: "failed", error: error instanceof Error ? error.message : "staged launch publication deadline expired",
    status: 408,
  });
  if (error instanceof ReservationWriterBusyError) return refusedBeforeReservation({
    ok: false, structured: true, outcome: "failed", error: error.message, status: 503,
  });
  if (error instanceof DeliveryAdmissionRefusedError) return refusedBeforeReservation({
    ok: false, structured: true, outcome: "failed", error: error.message, code: error.code, status: "status" in error && error.status === 503 ? 503 : 409,
    ...("successorConversationId" in error && typeof error.successorConversationId === "string"
      ? { successorConversationId: error.successorConversationId } : {}),
  });
  return {
    ok: false,
    structured: true,
    outcome: "failed",
    error: error instanceof Error ? error.message : "structured host delivery failed",
    status: error instanceof DeliveryReservationConflictError
      ? 409
      : error instanceof StructuredEnvelopeTooLargeError
        ? 413
        : 503,
    ...(isRuntimeHostTransportFailure(error) ? { transportUncertain: true } : {}),
  };
}

/**
 * A key the runtime journal could never admit, refused here instead (#1771).
 *
 * The journal's bound is checked inside its own admission, before it opens a
 * transaction — so an over-bound key used to be discovered one step too late:
 * the reservation was already held and CLAIMED, the throw came back from
 * transport, and the claimed reservation was left at `delivery-uncertain` for
 * ever. That is the worst of both readings — nothing was delivered and nothing
 * could prove it, so the key stayed bound to an attempt no evidence could
 * settle and its sender was fenced behind it.
 *
 * Asked before anything is reserved, so the refusal is definitive: nothing is
 * written, nothing is claimed, and the caller is told what it has to change.
 * Every composer still owes its own bound — see the seat tick's
 * `boundedWakeIdentity` — because a refused send is still a send that did not
 * happen.
 */
function refusedIdempotencyKey(key: string): Extract<StructuredMessageResult, { ok: false }> | null {
  if (runtimeIdempotencyKeyAdmissible(key)) return null;
  return refusedBeforeReservation({
    ok: false,
    structured: true,
    outcome: "failed",
    error: `clientMessageId is longer than the ${RUNTIME_IDEMPOTENCY_KEY_LIMIT} characters the runtime journal admits, so no send was reserved`,
    status: 400,
  });
}

/** Automated senders targeting a busy Antigravity conversation default to
    `queue` so they never cancel an active turn unless they explicitly asked
    to interrupt or steer (docs/design/antigravity-engine.md §3.3).
    The operator's words that reach a Codex conversation without a named action
    (a launch's first message, a task sent to an agent, a message to a seat)
    queue as well: only an explicit action may end a running Codex turn, and
    the journal refuses an unnamed one. */
export function defaultStructuredSendPolicy(
  request: Pick<StructuredMessageRequest, "kind" | "policy" | "origin">,
  engine: AgentEngine | null | undefined,
): NonNullable<StructuredMessageRequest["policy"]> {
  if (request.policy) return request.policy;
  if (engine === "codex" && request.origin?.kind === "operator"
    && request.kind !== "steer" && request.kind !== "inject") return "queue";
  if (
    engine === "antigravity"
    && request.kind !== "steer"
    && request.kind !== "inject"
    && request.origin
    && request.origin.kind !== "operator"
  ) {
    return "queue";
  }
  return "interrupt-active";
}

function commandInput(request: StructuredMessageRequest, engine?: AgentEngine | null) {
  const resolvedPolicy = request.policy ?? (engine && request.kind !== "inject"
    ? (() => {
      const effective = defaultStructuredSendPolicy(request, engine);
      return effective === "interrupt-active" ? undefined : effective;
    })()
    : undefined);
  return {
    ...(request.operationId ? { operationId: request.operationId } : {}),
    ...(request.kind ? { kind: request.kind } : {}),
    ...(resolvedPolicy ? { policy: resolvedPolicy } : {}),
    ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
    ...(request.onlyIfIdle ? { onlyIfIdle: request.onlyIfIdle } : {}),
    ...(request.origin ? { origin: request.origin } : {}),
    ...(request.cohortAt ? { cohortAt: request.cohortAt } : {}),
    ...(request.roleMemoryRevision ? { roleMemoryRevision: request.roleMemoryRevision } : {}),
  };
}

type PersistedMessageOwner = {
  kind: "structured";
  conversation: RegistryConversation;
};

async function persistedCurrentOwner(
  request: Pick<StructuredMessageRequest, "conversationId" | "path">,
  registry: AgentRegistry,
  options: { exitedHost?: boolean } = {},
): Promise<PersistedMessageOwner | null> {
  const conversation = request.conversationId?.startsWith("conversation_")
    ? registry.conversation(request.conversationId as ViewerConversationId)
    : registry.conversationForPath(request.path);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation) return null;
  const snapshot = registry.conversationDeliverySnapshot(request);
  const entry = snapshot.entries[`${conversation.engine}:${generation.id}`];
  if (!entry || entry.artifactPath !== generation.path) return null;
  if (entry.structuredHost !== null && entry.structuredHost !== undefined) {
    return { kind: "structured", conversation };
  }
  /* Startup clears a dead host's claim and keeps the exit of its process on
     the row. That row still names the conversation's owner, and recovery
     itself refuses one whose old agent process may still run. */
  if (options.exitedHost && (entry.status === "dead" || entry.status === "unhosted") && entry.hostExitProcess) {
    return { kind: "structured", conversation };
  }
  return null;
}

async function heldOutcomeDuringRuntimeSynchronization(
  request: HeldStructuredMessageRequest,
  registry: AgentRegistry,
  cause: string,
): Promise<HeldStructuredMessageOutcome> {
  // A failed read while reconciling a command that may already have reached
  // the journal cannot authorize another attempt. Newly assigned rows have
  // not dispatched yet and must keep a reason-bearing bounded deferral.
  if (request.reconcileUncertain) return "delivery-uncertain";
  const owner = await persistedCurrentOwner(request, registry);
  // This path runs before command dispatch: every structured or unresolved
  // owner gets a bounded retry that retains the runtime-read cause.
  const ownerHint = owner?.kind === "structured" ? "structured runtime owner is synchronizing" : "runtime owner is unavailable";
  return heldForRetry(`${ownerHint}: ${cause}`, "evidence-unreadable");
}

/**
 * What a hold needs to make an IMAGE payload durable: the same blob
 * publication the live send takes, under the same cross-process lock. A hold
 * runs where no host can be asked anything, so the bytes have to be published
 * here or the operator's photo exists only in a browser tab (#1932).
 */
interface SynchronizationImageAdmission {
  rawImages?: readonly RuntimeImageUpload[];
  storeImages?: StructuredMessageDependencies["storeImages"];
  previewImageRefs?: StructuredMessageDependencies["previewImageRefs"];
  withImageAdmissionLock?: StructuredMessageDependencies["withImageAdmissionLock"];
}

/** What a send held at admission waits on, and where that is recorded. */
interface HeldAdmissionWait {
  progress: DeliveryProgressPort | null;
  reason: DeliveryWaitReason;
  detail?: string | null;
}

/** The engine's routed account a send may reseat onto. Routing left on an
    account the operator removed (a hidden Main, a retired one) names nothing:
    spawn admission refuses that account, so reseating onto it would fail the
    message. An unreadable accounts registry keeps the routing as it is. */
function deliveryRoutingAccountId(registry: AgentRegistry, engine: AgentEngine): string | null {
  // The delivery-only drain has no successor provider. A lazy switch
  // would hold this send indefinitely, even on an idle structured host.
  if (process.env.LLV_ACCOUNT_CONTROLLER_DISABLED === "1") return null;
  const routed = registry.engineRouting(engine).activeAccountId;
  if (!routed || (engine !== "claude" && engine !== "codex")) return routed;
  const retired = readRetiredAccountIds(engine);
  return retired.kind === "known" && retired.ids.has(routed) ? null : routed;
}

/** A host or turn refusal only applies to a new key. Check the original
 * payload without publishing images, rearming a reservation or dispatching. */
function admittedReplay(
  request: StructuredMessageRequest,
  registry: AgentRegistry,
  admission: SynchronizationImageAdmission,
): StructuredMessageResult | null {
  const key = request.clientMessageId?.trim();
  if (!key) return null;
  const conversation = request.conversationId?.startsWith("conversation_")
    ? registry.conversation(request.conversationId as ViewerConversationId)
    : registry.conversationForPath(request.path);
  if (!conversation) return null;
  const admitted = registry.deliveryAdmissionForKey(conversation.id, key);
  if (admitted.outcome !== "admitted") return null;
  const { operationId } = admitted;
  try {
    const raw = admission.rawImages ?? [];
    const refs = raw.length ? (admission.previewImageRefs ?? runtimeImageRefsForUploads)(raw) : request.imageRefs ?? [];
    if ((raw.length && request.imageRefs?.length) || (request.hasImages && !refs.length)) throw new DeliveryReservationConflictError();
    const { content, contentDigest } = structuredContent(request.text, refs);
    // Naming the operation also checks the retained owner after compaction.
    const replay = registry.preflightDeliveryReservation(conversation.id, content.text, key,
      refs.length ? "runtime-images" : "text", refs, contentDigest,
      { ...commandInput(request, conversation.engine), operationId });
    if (replay?.state === "delivered") return deliveredReservationReplay(replay, key, conversation.id, false);
    // A failed reservation can normally be rearmed. A lookup never rearms it.
    const failed = replay ?? (admitted.state === "failed" ? registry.heldDeliveryById(admitted.deliveryId) : null);
    if (failed?.state === "failed" && failed.command.operationId === operationId) {
      return { ok: false, structured: true, outcome: "failed", error: failed.error || "delivery target is unavailable",
        status: 409, operationId };
    }
  } catch (error) {
    return deliveryFailure(error);
  }
  return { ok: false, structured: true, outcome: "failed", error: "this message was already admitted and its delivery is not confirmed yet",
    status: 503, operationId, transportUncertain: true };
}

async function holdDuringRuntimeSynchronization(
  request: StructuredMessageRequest,
  registry: AgentRegistry,
  requestTick: () => void,
  allowReclaimed = false,
  admission: SynchronizationImageAdmission = {},
  wait: HeldAdmissionWait = { progress: null, reason: "awaiting-host" },
): Promise<StructuredMessageResult | null> {
  const owner = await persistedCurrentOwner(request, registry);
  const unresolvedConversation = request.conversationId?.startsWith("conversation_")
    ? registry.conversation(request.conversationId as ViewerConversationId)
    : registry.conversationForPath(request.path);
  const unresolvedGeneration = unresolvedConversation?.generations.at(-1);
  const activeAccountId = unresolvedConversation
    ? deliveryRoutingAccountId(registry, unresolvedConversation.engine)
    : null;
  const accountReseatWithoutOwner = !owner
    && unresolvedConversation !== null
    && unresolvedConversation !== undefined
    && unresolvedGeneration?.accountId !== null
    && unresolvedGeneration?.accountId !== undefined
    && activeAccountId !== null
    && unresolvedGeneration.accountId !== activeAccountId;
  if (!owner && !accountReseatWithoutOwner && !allowReclaimed) {
    const replayed = admittedReplay(request, registry, admission);
    if (replayed) return replayed;
    const deliverability = await conversationDeliverabilityFromRecord(registry.conversationDeliverySnapshot(request), {
      conversationId: request.conversationId,
      transcriptPath: request.path,
    });
    return ownershipUnavailable(deliverability.condition);
  }
  const persistedConversation = owner?.conversation ?? unresolvedConversation!;
  const rejectedHold = supersededRejection(registry, persistedConversation);
  if (rejectedHold) return rejectedHold;
  const conversation = persistedConversation;
  /**
   * #1560: the last way an injection could become a held reservation.
   *
   * Everything this function admits is drained by the migration coordinator
   * alone, which replays it against the SUCCESSOR generation — a different
   * thread. That is right for a message and wrong for an injection, whose whole
   * meaning is "put this into the history of the thread I am looking at". The
   * refusal further down covers a switch that is already pending; this covers
   * the other way in, where the runtime-host socket is unavailable at admission
   * and a switch commits before the drain. Refused before any reservation
   * exists, so nothing is written and the operator can inject again once the
   * runtime is reachable.
   */
  if (request.kind === "inject" || request.policy === "replace-turn"
    || (request.policy === "idle-only" && (!allowReclaimed || request.kind !== "send" || request.turnId !== null
      || conversation.engine !== "codex" || deliveryFence(conversation) === "held"))
    || (conversation.engine === "codex" && request.origin?.kind === "operator"
      && (request.policy === "interrupt-active" || request.policy === "steer-if-active" || request.kind === "steer"))) {
    const replayed = admittedReplay(request, registry, admission);
    if (replayed) return replayed;
    return refusedBeforeReservation({
      ok: false,
      structured: true,
      outcome: "failed",
      error: "This operation cannot be held for a later generation while its host is unavailable.",
      status: 503,
    });
  }
  /* The whole message is held, photo included. This used to be a flat 409 —
     "structured host image delivery is unavailable" — because publishing blobs
     wants the admission lock and this function was synchronous. That refusal
     landed on exactly the send the dead-host composer now offers: a reclaimed
     conversation has no session to inspect, so a text-plus-photo message came
     here and was rejected whole, with nothing reserved and nothing to retry.
     The admission below is the live path's own, lock and publication included,
     so text and bytes become durable under ONE key before any host is raised. */
  const rawImages = admission.rawImages ?? [];
  const suppliedRefs = request.imageRefs ?? [];
  if (rawImages.length > 0 && suppliedRefs.length > 0) {
    return refusedBeforeReservation(deliveryFailure(new Error("structured image payload is ambiguous")));
  }
  if (request.hasImages && rawImages.length === 0 && suppliedRefs.length === 0) {
    return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", error: "structured image payload is unavailable", status: 409 });
  }
  try {
    assertStructuredTextEnvelope(request.text);
  } catch (error) {
    return refusedBeforeReservation(deliveryFailure(error));
  }
  try {
    const idempotencyKey = request.clientMessageId?.trim() || `queue_${crypto.randomUUID()}`;
    const overlong = refusedIdempotencyKey(idempotencyKey);
    if (overlong) return overlong;
    const refs = rawImages.length > 0
      ? (admission.previewImageRefs ?? runtimeImageRefsForUploads)(rawImages)
      : suppliedRefs;
    if (!request.text && refs.length === 0) throw new Error("held delivery must contain at most 32000 characters");
    const content = refs.length ? structuredContent(request.text, refs) : null;
    const deliveryText = content?.content.text ?? request.text;
    const contentDigest = content?.contentDigest ?? null;
    const payloadKind = refs.length ? "runtime-images" : "text";
    /* Conflict and terminal replay outcomes remain side-effect free. The
       account fence and fresh reservation commit under the same guard. */
    const replay = registry.preflightDeliveryReservation(
      conversation.id,
      deliveryText,
      idempotencyKey,
      payloadKind,
      refs,
      contentDigest,
      commandInput(request, conversation.engine),
    );
    if (replay?.state === "delivered") {
      return deliveredReservationReplay(replay, idempotencyKey, conversation.id, false);
    }
    if (replay?.state === "failed") {
      return {
        ok: false,
        structured: true,
        outcome: "failed",
        error: replay.error || "delivery target is unavailable",
        status: 409,
      };
    }
    if (!replay && request.admissionGuard
      && registry.deliveryAdmissionForKey(conversation.id, idempotencyKey).outcome !== "admitted") request.admissionGuard();
    const generation = conversation.generations.at(-1);
    const activeAccountId = deliveryRoutingAccountId(registry, conversation.engine);
    const needsAccountReseat = activeAccountId && generation?.accountId && generation.accountId !== activeAccountId;
    if (needsAccountReseat && request.policy === "idle-only") {
      return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", error: "stale-turn", status: 409 });
    }
    /* The registry write lock is waited for off the event loop. */
    const place = async (): Promise<HeldDelivery> => {
      const held = await registry.holdDeliveryOffLoop(
        conversation.id,
        deliveryText,
        idempotencyKey,
        payloadKind,
        refs,
        contentDigest,
        commandInput(request, conversation.engine),
        { recoveryIntent: allowReclaimed ? "reclaimed-host" : null, admissionGuard: request.admissionGuard,
          ...(needsAccountReseat ? { reseatToActiveAccount: { launchId: request.launchId } } : {}) },
        request.admissionGuardAsync,
      );
      if (!held) throw new ReservationWriterBusyError();
      return held;
    };
    /* Publication and reservation are one section per key, as on the live
       path: two racing attempts under the same client message id see a durable
       winner, and the bytes are published once, before the row that names
       them. A replay found inside the lock is answered from the row that
       already exists rather than publishing over it. */
    const admissionKey = request.clientMessageId?.trim()
      ? `${conversation.id}\u0000${request.clientMessageId.trim()}`
      : null;
    const reservation = await withAdmissionSection(admissionKey, async () => {
      if (rawImages.length === 0) return place();
      const raced = registry.preflightDeliveryReservation(
        conversation.id,
        deliveryText,
        idempotencyKey,
        payloadKind,
        refs,
        contentDigest,
        commandInput(request, conversation.engine),
      );
      if (raced) return raced;
      (admission.storeImages ?? ((images) => runtimeImageStore().putMany(images)))(rawImages);
      return admission.withImageAdmissionLock ? admission.withImageAdmissionLock(place) : place();
    });
    if (reservation.state === "delivered") {
      return deliveredReservationReplay(reservation, idempotencyKey, conversation.id, false);
    }
    if (reservation.state === "failed") {
      return {
        ok: false,
        structured: true,
        outcome: "failed",
        error: reservation.error || "delivery target is unavailable",
        status: 409,
      };
    }
    /* A replay of a key the queue already leads leaves its record as it is;
       the wake still goes out. */
    recordAdmissionWait(wait.progress, registry, reservation, wait);
    requestTick();
    return {
      ok: true,
      structured: true,
      target: conversation.id,
      outcome: "held",
      operationId: reservation.command.operationId,
    };
  } catch (error) {
    return deliveryFailure(error);
  }
}

/** The image half of an admission, carried from the request's dependencies to
    whichever hold ends up making the payload durable. */
function synchronizationImageAdmission(
  dependencies: StructuredMessageDependencies,
  rawImages: readonly RuntimeImageUpload[],
): SynchronizationImageAdmission {
  return {
    rawImages,
    ...(dependencies.storeImages ? { storeImages: dependencies.storeImages } : {}),
    ...(dependencies.previewImageRefs ? { previewImageRefs: dependencies.previewImageRefs } : {}),
    ...(dependencies.withImageAdmissionLock ? { withImageAdmissionLock: dependencies.withImageAdmissionLock } : {}),
  };
}

function recordStructuredRuntimeRecovery(
  session: RuntimeSession | null,
  recovered: () => void,
): void {
  if (session && isStructuredHostKind(session.hostKind)) {
    recovered();
  }
}

async function refreshRepublishedSession(
  session: RuntimeSession,
  client: RuntimeHostClient,
  republish: (key: RuntimeSession["sessionKey"]) => Promise<boolean>,
): Promise<{ session: RuntimeSession; republished: boolean }> {
  if (session.host !== "dead" && session.host !== "unhosted") return { session, republished: false };
  if (!await republish(session.sessionKey)) return { session, republished: false };
  const refreshed = await readRuntimeSession(client, { conversationId: session.conversationId, artifactPath: session.artifactPath ?? undefined });
  return {
    session: refreshed ?? session,
    republished: true,
  };
}

function requiresDeadConversationRecovery(
  session: RuntimeSession,
  registry: AgentRegistry,
  conversation: RegistryConversation,
): boolean {
  if (session.host === "dead" || session.host === "unhosted") return true;
  if (session.host !== "registering" || session.artifactPath !== null) return false;
  const generation = conversation.generations.at(-1);
  if (!generation) return false;
  const entry = registry.conversationDeliverySnapshot({ conversationId: conversation.id }).entries[`${conversation.engine}:${generation.id}`];
  /* Production #389 retained a pre-artifact runtime placeholder after the
     durable current generation had already lost its host and process. */
  return entry?.status === "dead"
    && entry.host === null
    && entry.pendingAction === null
    && entry.structuredHost?.process === null;
}

function requestMigrationProgress(
  registry: AgentRegistry,
  conversationId: ViewerConversationId,
  requestTick: () => void,
): void {
  const phase = registry.conversation(conversationId)?.migration?.phase;
  if (phase && !["committed", "rolled-back"].includes(phase)) requestTick();
}

function deliveredReservationReplay(
  reservation: Pick<HeldDelivery, "command" | "runtimeConversationId" | "createdAt"> & { deliveredAt?: string | null },
  idempotencyKey: string,
  target: ViewerConversationId | null,
  spawned: boolean,
): StructuredMessageResult {
  const receipt: RuntimeOperationReceipt = {
    operationId: reservation.command.operationId,
    idempotencyKey,
    conversationId: reservation.runtimeConversationId,
    kind: reservation.command.kind,
    status: "delivered",
    ...(reservation.command.turnId !== undefined ? { turnId: reservation.command.turnId } : {}),
    reason: null,
    at: reservation.deliveredAt ?? reservation.createdAt,
    revision: 1,
  };
  return {
    ok: true,
    structured: true,
    target,
    outcome: "delivered",
    operationId: reservation.command.operationId,
    receipt,
    ...(spawned ? { spawned: true } : {}),
  };
}

function uncertainReservationFailure(reservation: HeldDelivery): StructuredMessageResult {
  return {
    ok: false,
    structured: true,
    outcome: "failed",
    error: reservation.error || "the previous delivery outcome is unknown; verify its receipt before sending again",
    status: 409,
    operationId: reservation.command.operationId,
    transportUncertain: true,
  };
}

function requestDeliveryDrain(kick: () => unknown): void {
  try {
    void Promise.resolve().then(kick).catch((error) => {
      spawnDiagnosticError("[structured delivery] drain request failed", error);
    });
  } catch (error) {
    spawnDiagnosticError("[structured delivery] drain request failed", error);
  }
}

/**
 * A reclaimed current generation has no deliverable runtime host to inspect.
 * Admission therefore starts from the durable conversation, reserves the
 * instruction, and only then asks the existing recovery path to publish a host.
 * The durable delivery queue remains the reserved operation's sole actuator
 * after recovery. A resume still waiting for a process leaves that same
 * operation held there.
 */
async function recoverReclaimedMessage(
  request: StructuredMessageRequest,
  registry: AgentRegistry,
  client: RuntimeHostClient,
  dependencies: StructuredMessageDependencies,
  rawImages: readonly RuntimeImageUpload[] = [],
): Promise<StructuredMessageResult> {
  const conversation = request.conversationId?.startsWith("conversation_")
    ? registry.conversation(request.conversationId as ViewerConversationId)
    : registry.conversationForPath(request.path);
  if (!conversation) return ownershipUnavailable("unknown");
  const progress = progressPort(dependencies.progress);
  const admitted = await holdDuringRuntimeSynchronization(
    request,
    registry,
    dependencies.requestMigrationTick ?? requestAccountMigrationTick,
    true,
    synchronizationImageAdmission(dependencies, rawImages),
    { progress, reason: "recovering-host", detail: "the conversation's host was reclaimed" },
  );
  if (!admitted) return ownershipUnavailable("unknown");
  if (!admitted.ok || admitted.outcome === "delivered") return admitted;
  const reservation = reservationFor(registry, admitted.operationId);
  if (reservation?.state === "delivery-uncertain") {
    return uncertainReservationFailure(reservation);
  }
  if (!reservation || reservation.state === "held") return admitted;

  let recovered: Awaited<ReturnType<typeof recoverDeadStructuredConversation>>;
  try {
    recovered = await (dependencies.recover ?? recoverDeadStructuredConversation)({
      path: request.path || conversation.generations.at(-1)?.path || "",
      conversationId: conversation.id,
      origin: reservation.command.origin,
      operationId: reservation.command.operationId,
      admittedAt: reservation.createdAt,
      admissionGuard: request.admissionGuard,
      authorityGuard: request.recoveryAuthorityGuard,
    }, {
      registry,
      client,
    });
  } catch (error) {
    if (error instanceof StageAttemptSettledError) return refuseSettledStageSend(registry, progress, reservation, error);
    const failure = `${deliverabilityFailureMessage({ condition: "reclaimed" })}: ${error instanceof Error ? error.message : String(error)}`;
    if (error instanceof StructuredResumeUnpublishedError) {
      const settled = await endReservationForRequest(registry, progress, reservation, failure);
      if (!settled.ended) return acceptedHeld(admitted.operationId);
      return {
        ok: false,
        structured: true,
        outcome: "failed",
        error: settled.error,
        status: 503,
        code: "structured_revival_impossible",
        operationId: admitted.operationId,
      };
    }
    /* An orphan held for its grace, or behind a refused stop, is still being
       recovered; its own message says what it waits for. */
    const orphanWait = error instanceof StructuredOrphanGraceError || error instanceof StructuredOrphanStopRefusedError;
    recordAdmissionWait(progress, registry, reservation, {
      reason: orphanWait ? "recovering-host" : "awaiting-host",
      detail: orphanWait ? error.message : `starting a host failed: ${error instanceof Error ? error.message : String(error)}`,
    });
    requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
    return {
      ok: true,
      structured: true,
      target: null,
      outcome: "held",
      operationId: admitted.operationId,
    };
  }
  if (!recovered) {
    const failure = deliverabilityFailureMessage({ condition: "reclaimed" });
    const settled = await endReservationForRequest(registry, progress, reservation, failure);
    if (!settled.ended) return acceptedHeld(admitted.operationId);
    return {
      ok: false,
      structured: true,
      outcome: "failed",
      error: settled.error,
      status: 503,
      operationId: admitted.operationId,
    };
  }

  requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
  return {
    ok: true,
    structured: true,
    target: null,
    outcome: "held",
    operationId: admitted.operationId,
    ...(recovered.spawned ? { spawned: true } : {}),
  };
}

/**
 * The progress record of one drain attempt on a reservation the journal does
 * not hold yet. The attempt is counted once, on its first note. A drain that
 * reconciles an earlier attempt counts none, and records the waits it performs
 * itself (a session read, a recovery, a republish) only on a record no queue
 * executor leads: one the queue wrote is that executor's, which may be acting
 * on the operation right now, so its phase, clocks and stall stay (A5).
 */
function heldDrainProgress(
  progress: DeliveryProgressPort | null,
  registry: AgentRegistry,
  request: HeldStructuredMessageRequest,
) {
  const operationId = request.command?.operationId ?? request.deliveryId;
  let delivery: HeldDelivery | null | undefined;
  let attempted = false;
  let written: DeliveryProgressRecord | null = null;
  /** Asked at each write, since a queue may list the operation meanwhile. */
  const queueLeads = (): boolean => {
    try {
      const current = progress?.get(operationId) ?? null;
      return Boolean(current && (current.terminal || current.executorId !== null));
    } catch {
      return true;
    }
  };
  const wait = (reason: DeliveryWaitReason, detail: string | null = null, sinceMs?: number) => {
    if (!progress) return;
    if (request.reconcileUncertain && queueLeads()) return;
    if (delivery === undefined) {
      try { delivery = reservationFor(registry, operationId); }
      catch { delivery = null; }
    }
    if (!delivery) return;
    const counts = !attempted && !request.reconcileUncertain;
    written = recordWait(progress, registry, delivery, { reason, detail, ...(counts ? { attempted: true } : {}), ...(sinceMs !== undefined ? { sinceMs } : {}) });
    attempted = true;
  };
  return {
    wait,
    /** A read the attempt waits on before its first recorded step. It stays
        off the record while it answers within the stall bound, as the queue's
        own reads do, so a pass does not restart the phase the send already
        shows; one that lasts is recorded as `checking` from when it began. */
    async step<T>(detail: string, read: () => Promise<T>): Promise<T> {
      if (!progress) return read();
      const began = Date.now();
      const bound = setTimeout(() => wait("checking", detail, began), STRUCTURED_DELIVERY_TIMING.stallMs);
      (bound as { unref?: () => void }).unref?.();
      try {
        return await read();
      } finally {
        clearTimeout(bound);
      }
    },
    /** A reconcile whose runtime read failed says so on a record no queue
        leads: one read that failed proves nothing about the journal, and a
        record a queue executor wrote (its phase, clocks and stall) is that
        executor's, which may be acting on the operation right now. */
    unreadable(cause: string) {
      if (!progress || !request.reconcileUncertain || queueLeads()) return;
      let reservation: HeldDelivery | null = null;
      try { reservation = reservationFor(registry, operationId); }
      catch { reservation = null; }
      if (reservation) recordWait(progress, registry, reservation, { reason: "evidence-unreadable", detail: `the runtime journal could not be read: ${cause}` });
    },
    /** The payload was refused before any command. */
    rejected(cause: string) {
      settleRecord(progress, operationId, "failed", cause);
    },
    /** The journal admitted the attempt: the record says so unless the queue,
        further along, already wrote it. */
    admitted() {
      if (!progress || !written) return;
      try {
        if (!stillAtStep(progress.get(operationId), written)) return;
        progress.note(operationId, written.conversationId, {
          waitReason: "queued",
          nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs,
        });
      } catch (error) {
        spawnDiagnosticError("[structured delivery] progress record failed", { error: error instanceof Error ? error.message : String(error) });
      }
    },
  };
}

function ownerFirstPromptAllowed(registry: AgentRegistry, operationId: string): boolean {
  if (operationId.startsWith("relay-owner-")) {
    const snapshot = registry.deliverySnapshotForOperation(operationId);
    const owner = snapshot.deliveryOperationOwners[operationId];
    const conversationId = owner ? snapshot.heldDeliveries[owner.deliveryId]?.conversationId : undefined;
    return !!conversationId && ownerRelayOperationAuthorized(operationId, conversationId);
  }
  if (!operationId.startsWith("spawn_message_")) return true;
  const receipt = registry.readOnlySnapshot().receipts[operationId.slice("spawn_message_".length)];
  return ownerRelaySpawnAuthorized(receipt?.clientAttemptId);
}

export async function deliverHeldStructuredMessage(
  request: HeldStructuredMessageRequest,
  dependencies: HeldStructuredMessageDependencies = {},
): Promise<HeldStructuredMessageOutcome> {
  if (!(dependencies.enabled ?? structuredHostsEnabled)()) return null;
  const registry = (dependencies.registry ?? agentRegistry)();
  const progress = heldDrainProgress(progressPort(dependencies.progress), registry, request);
  const outcome = await deliverHeldAttempt(request, dependencies, registry, progress);
  if (typeof outcome === "object" && outcome) {
    if (outcome.outcome === "rejected") progress.rejected(outcome.cause);
    else progress.wait(outcome.waitReason ?? "awaiting-host", outcome.cause);
  }
  return outcome;
}

async function deliverHeldAttempt(
  request: HeldStructuredMessageRequest,
  dependencies: HeldStructuredMessageDependencies,
  registry: AgentRegistry,
  progress: ReturnType<typeof heldDrainProgress>,
): Promise<HeldStructuredMessageOutcome> {
  const operationId = request.command?.operationId
    ?? registry.readOnlySnapshot().heldDeliveries[request.deliveryId]?.command.operationId ?? request.deliveryId;
  const legatusHandoff = isLegatusHandoffKey(request.clientMessageId) || isLegatusHandoffKey(operationId);
  const assertLegatusAuthority = () => {
    if (!ownerRelayOperationAuthorized(operationId, request.conversationId, request.clientMessageId))
      throw new DeliveryAdmissionRefusedError(LEGATUS_HANDOFF_REVOKED);
  };
  const seatAuthority = () => {
    const id = request.conversationId ?? reservationFor(registry, operationId)?.conversationId;
    if (!id) return { kind: "unknown" as const, reason: "orchestrator seat authority is unavailable" };
    const snapshot = registry.conversationDeliverySnapshot({ conversationId: id, path: request.path });
    const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
    return seatRecipientVerdict(conversationIdsResolvingTo(snapshot, lookup.canonicalConversationId(id as ViewerConversationId)),
      value => lookup.canonicalConversationId(value as ViewerConversationId));
  };
  const authorityFence = async () => {
    const deputy = await deputyDrainFence(request, operationId, registry);
    if (deputy !== undefined) return deputy;
    const delivery = reservationFor(registry, operationId);
    const id = request.conversationId ?? delivery?.conversationId;
    if (!id) return heldForRetry("orchestrator seat authority is unavailable");
    const snapshot = registry.conversationDeliverySnapshot({ conversationId: id, path: request.path });
    const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
    const canonical = lookup.canonicalConversationId(id as ViewerConversationId);
    const authority = await seatRecipientVerdictAsync(conversationIdsResolvingTo(snapshot, canonical),
      value => lookup.canonicalConversationId(value as ViewerConversationId));
    if (authority.kind === "unknown") return heldForRetry(authority.reason);
    const allowed = legatusDispatchAllowed(operationId, (request.command ?? delivery?.command)?.origin, id, registry);
    if (authority.kind === "open" && allowed) return undefined;
    const reason = authority.kind === "revoked" ? SEND_SEAT_REVOKED_REASON : LEGATUS_ACCESS_CHANGED;
    if (!delivery) return "failed" as const;
    const runtime = (dependencies.client ?? runtimeHostClient)();
    if (!runtime) return heldForRetry("seat withdrawal awaits the runtime journal");
    const journal = await runtime.operationStatus(operationId);
    if (journal) {
      const { withdrawRuntimeWake } = await import("@/lib/orchestrator/seatChannel");
      if (await withdrawRuntimeWake(operationId, reason, runtime) !== "withdrawn")
        return heldForRetry("seat withdrawal awaits journal settlement");
    }
    const ended = await registry.deliveryWrite({ label: "delivery.seat-cutoff", operationId },
      () => registry.recordDeliveryOutcome(delivery.id, "failed", reason, "lost"));
    if (ended.acquired && reason === LEGATUS_ACCESS_CHANGED)
      await refuseTickLegatusAgenda(id, delivery.clientMessageId ?? "", operationId);
    return ended.acquired ? "failed" as const : heldForRetry("seat withdrawal awaits the registry writer");
  };
  const initialAuthority = await authorityFence();
  if (initialAuthority !== undefined) return initialAuthority;
  const refuseOwnerPrompt = async (): Promise<HeldStructuredMessageOutcome | undefined> => {
    if (legatusHandoff ? ownerRelayOperationAuthorized(operationId, request.conversationId, request.clientMessageId)
      : ownerFirstPromptAllowed(registry, operationId)) return undefined;
    const delivery = reservationFor(registry, operationId);
    if (!delivery) return "failed";
    const ended = await registry.deliveryWrite({ label: "delivery.owner-cutoff", operationId },
      () => registry.terminalizeHeldDelivery(delivery.id, legatusHandoff ? LEGATUS_HANDOFF_REVOKED : "owner relay first prompt authorization revoked"));
    return ended.acquired ? "failed" : heldForRetry("owner first prompt cancellation awaits the registry writer");
  };
  const refused = await refuseOwnerPrompt();
  if (refused !== undefined) return refused;
  const client = (dependencies.client ?? runtimeHostClient)();
  if (!client) {
    progress.unreadable("runtime host client is unavailable");
    return heldOutcomeDuringRuntimeSynchronization(request, registry, "runtime host client is unavailable");
  }
  let session: RuntimeSession | null;
  try {
    session = await progress.step("reading the recipient's runtime session",
      () => readRuntimeSession(client, { conversationId: request.conversationId ?? undefined, artifactPath: request.path || undefined }));
  } catch (error) {
    const invalidAuthority = await authorityFence();
    if (invalidAuthority !== undefined) return invalidAuthority;
    spawnDiagnosticErrorFor(receiptAttemptForOperation(registry, request.command?.operationId),
      "[structured delivery] runtime session read failed", error);
    progress.unreadable(error instanceof Error ? error.message : String(error));
    return heldOutcomeDuringRuntimeSynchronization(request, registry, error instanceof Error ? error.message : String(error));
  }
  const afterRuntimeRead = await authorityFence();
  if (afterRuntimeRead !== undefined) return afterRuntimeRead;
  recordStructuredRuntimeRecovery(session, dependencies.startupRecovered ?? markStructuredRuntimeSessionRecovered);
  if (!session || (isStructuredHostKind(session.hostKind) && (session.host === "dead" || session.host === "unhosted"))) {
    const deliverability = await conversationDeliverabilityFromRecord(registry.conversationDeliverySnapshot(request), {
      conversationId: request.conversationId,
      transcriptPath: request.path,
    });
    /* A resume already publishing ownership keeps this reservation held. A
       second recovery would race the first host before either one could own
       the operation. Only the durable reclaimed condition starts recovery.

       Every return from here to `client.command` below is made before
       anything was dispatched, so the reservation goes back to the queue with
       its message, attachments and operation id, and the reason (#1974). It
       used to be recorded `delivery-uncertain`, which settlement must treat
       as possibly executed, for a message that provably never left. */
    if (!deliverabilityRequiresRecovery(deliverability.condition)) {
      return heldForRetry(deliverability.reason);
    }
    if (!request.reconcileUncertain && !operationId.startsWith("spawn_message_")) {
      const reservation = reservationFor(registry, operationId);
      const gone = () => reservation && deadStageHostReason(registry, reservation.conversationId,
        request.path, reservation.generationId);
      if (gone()) {
        // The registry claim alone cannot rule out an earlier journal admission.
        let journal: RuntimeOperationResult | null;
        try { journal = await client.operationStatus(operationId); }
        catch { return "delivery-uncertain"; }
        const authority = await authorityFence();
        if (authority !== undefined) return authority;
        if (journal) return "delivery-uncertain";
        const cause = gone();
        if (cause) return { outcome: "rejected", cause };
      }
    }
    /* Recorded before the recovery is awaited (A5): a recovery that hangs is
       named on the send's record and stalls within the bound. A refused one
       leaves the reservation for the next pass, recorded `awaiting-host`. */
    progress.wait("recovering-host", "the conversation's host was reclaimed");
    const beforeRecovery = await authorityFence();
    if (beforeRecovery !== undefined) return beforeRecovery;
    try {
      const recovered = await (dependencies.recover ?? recoverDeadStructuredConversation)({
        path: request.path,
        conversationId: request.conversationId,
        origin: request.command?.origin,
        operationId: request.command?.operationId ?? request.deliveryId,
        authorityGuard: () => {
          if (legatusHandoff) assertLegatusAuthority();
          if (seatAuthority().kind !== "open") throw new DeliveryAdmissionRefusedError("orchestrator-recipient-revoked");
          if (!deputyDrainAuthorityCurrent(request, operationId, registry)) {
            throw new DeliveryAdmissionRefusedError("deputy-delivery-authority-changed");
          }
        },
      }, {
        registry,
        client,
        requestDeliveryDrain: () => {
          void (dependencies.kick ?? kickStructuredDeliveryQueue)();
        },
      });
      const afterRecovery = await authorityFence();
      if (afterRecovery !== undefined) return afterRecovery;
      return recovered ? "held" : heldForRetry(deliverabilityFailureMessage({ condition: "reclaimed" }));
    } catch (error) {
      const invalidAuthority = await authorityFence();
      if (invalidAuthority !== undefined) return invalidAuthority;
      if (error instanceof StructuredRecoveryHeldForUpdateError) {
        progress.wait("update-handoff");
        return "held";
      }
      /* The host this send was waiting for can never come back. Only an
         operation the runtime journal never admitted is proven unsent; one it
         holds may have reached an earlier host. */
      if (error instanceof StageAttemptSettledError && !request.reconcileUncertain && !operationId.startsWith("spawn_message_")) {
        let journal: RuntimeOperationResult | null;
        try { journal = await client.operationStatus(operationId); }
        catch { return heldForRetry(error.refusal); }
        const authority = await authorityFence();
        if (authority !== undefined) return authority;
        return journal ? "delivery-uncertain" : { outcome: "rejected", cause: error.refusal };
      }
      const failure = `${deliverabilityFailureMessage({ condition: "reclaimed" })}: ${error instanceof Error ? error.message : String(error)}`;
      /* An orphan with work in flight is stopped when its grace ends, and a
         refused stop holds the send to its own bound. Nothing was dispatched;
         the send waits for that stop instead of spending its attempts. */
      if (error instanceof StructuredOrphanGraceError || error instanceof StructuredOrphanStopRefusedError && error.holding) {
        return { ...heldForRetry(failure, "recovering-host"), orphanStop: true };
      }
      return heldForRetry(failure);
    }
  }
  try {
    const current = session;
    const refreshed = await progress.step("making the recipient's host ready", () => refreshRepublishedSession(
      current,
      client,
      dependencies.republish ?? republishStructuredDeliveryHost,
    ));
    session = refreshed.session;
    const afterRefresh = await authorityFence();
    if (afterRefresh !== undefined) return afterRefresh;
    if (refreshed.republished && (session.host === "dead" || session.host === "unhosted")) {
      return heldForRetry("the recipient's host was republished without a live process");
    }
  } catch (error) {
    const invalidAuthority = await authorityFence();
    if (invalidAuthority !== undefined) return invalidAuthority;
    return heldForRetry(`the recipient's host could not be made ready: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isStructuredHostKind(session.hostKind)) return heldForRetry("the recipient's runtime session is not a structured host");
  try {
    const refs = request.imageRefs ?? [];
    const imageCapability = session.capabilities.imageInput
      ?? runtimeImageCapability(session.sessionKey.engine, false);
    /* The same predicate admission asks (Note 2): a rejection admission
       decided and could not write is reached again here, before any command. */
    const refusal = payloadRefusal(imageCapability, session.sessionKey.engine, refs);
    if (refusal) return { outcome: "rejected", cause: refusal.error };
    const content = structuredContent(request.text, refs);
    const command = request.command ?? {
      operationId: request.deliveryId,
      kind: "send" as const,
      policy: "interrupt-active" as const,
    };
    progress.wait("dispatching");
    if (legatusHandoff ? !ownerRelayOperationAuthorized(operationId, request.conversationId, request.clientMessageId)
      : !ownerFirstPromptAllowed(registry, operationId))
      return await refuseOwnerPrompt() ?? heldForRetry("owner first prompt authorization changed");
    const fenced = await deputyDrainDispatchFence(request, operationId, registry, () => {
      const authorize = () => {
        if (seatAuthority().kind !== "open") throw new DeliveryAdmissionRefusedError("orchestrator-recipient-revoked");
        if (!legatusDispatchAllowed(operationId, command.origin, request.conversationId, registry))
          throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED);
        if (legatusHandoff) assertLegatusAuthority();
      };
      authorize();
      return client.command({
        kind: command.kind,
        operationId: command.operationId,
        conversationId: request.runtimeConversationId ?? request.conversationId,
        idempotencyKey: continuationJournalKey(command, request.clientMessageId),
        text: content.content.text,
        ...(refs.length ? { images: refs } : {}),
        contentDigest: content.contentDigest,
        /* Same rule on the drain path (#1560). `canonicalHeldDeliveryCommand`
           always fills a policy in, so a persisted injection replayed from before
           holds were refused would die here too. */
        ...(command.kind === "inject" ? {} : { policy: command.policy }),
        ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
        ...(command.onlyIfIdle ? { onlyIfIdle: command.onlyIfIdle } : {}),
        /* #1117: the authorship persisted on the held record survives the
           migration hold — the drained message re-attributes exactly as admitted. */
        ...(command.origin ? { origin: command.origin } : {}),
        ...(command.roleMemoryRevision ? { roleMemoryRevision: command.roleMemoryRevision } : {}),
      }, authorize);
    });
    if ("blocked" in fenced) return fenced.blocked;
    const result = fenced.dispatched;
    if (result.receipt.status === "queued" || result.receipt.status === "pending") progress.admitted();
    try {
      await (dependencies.kick ?? kickStructuredDeliveryQueue)();
    } catch {
      // The journal receipt below remains authoritative after a drain failure.
    }
    const latest = await client.operationStatus(result.operationId) ?? result;
    if (["delivered", "turn-started", "steered"].includes(latest.receipt.status)) return "delivered";
    if (latest.receipt.status === "failed" || latest.receipt.status === "rejected") return "failed";
    return "delivery-uncertain";
  } catch {
    if (legatusHandoff) {
      const ownerRefusal = await refuseOwnerPrompt();
      if (ownerRefusal !== undefined) return ownerRefusal;
    }
    const refused = await authorityFence();
    if (refused !== undefined) return refused;
    return "delivery-uncertain";
  }
}

/* A confirmed admission refusal has no effect to replay. Its replacement
   reservation owns a fresh journal key, while the caller's key still resolves
   the durable reservation. Unknown-fate retries keep that reservation intact. */
const IDLE_CONTINUATION_RETRY_PREFIX = "idle-continuation-retry_";

function continuationJournalKey(command: HeldDeliveryCommand, clientMessageId: string): string {
  return command.onlyIfIdle && command.operationId.startsWith(IDLE_CONTINUATION_RETRY_PREFIX)
    ? command.operationId : clientMessageId;
}

function idleContinuationRefusedBeforeExecution(result: RuntimeOperationResult | null): boolean {
  if (result?.receipt.kind !== "send") return false;
  return result?.receipt.status === "rejected" && result.receipt.reason === "idle-continuation-cancelled"
    || result?.receipt.status === "failed" && result.receipt.reason === "idle-continuation-pre-execution-refused";
}

function idleContinuationFailureProvesPreExecution(delivery: HeldDelivery): boolean {
  if (["idle-continuation-cancelled", "idle-continuation-pre-execution-refused"].includes(delivery.error ?? "")) return true;
  const primary = delivery.primaryFailure;
  return !!primary && (primary.status === "failed" || primary.status === "rejected")
    && ["idle-continuation-cancelled", "idle-continuation-pre-execution-refused"].includes(primary.reason ?? "");
}

/** Positive journal proof for retrying one unchanged automatic continuation.
    Unknown outcomes and operations that began execution grant no authority. */
export async function idleContinuationDeliveryRetryable(conversationId: string, clientMessageId: string,
  dependencies: Pick<StructuredMessageDependencies, "registry" | "client"> = {}): Promise<boolean> {
  return await idleContinuationDeliveryRetryEvidence(conversationId, clientMessageId, dependencies) === true;
}

/** null retains the continuation while its receipt or idle recipient is
    unavailable. Only definitive evidence may end a durable recovery debt. */
export async function idleContinuationDeliveryRetryEvidence(conversationId: string, clientMessageId: string,
  dependencies: Pick<StructuredMessageDependencies, "registry" | "client"> = {}): Promise<boolean | null> {
  try {
    const registry = (dependencies.registry ?? agentRegistry)();
    const evidence = registry.deliveryAdmissionForKey(conversationId, clientMessageId);
    if (evidence.outcome !== "admitted" || evidence.state !== "failed") return null;
    const previous = registry.conversationDeliverySnapshot({ conversationId }).heldDeliveries[evidence.deliveryId];
    const captured = previous?.command.onlyIfIdle;
    if (!previous) return null;
    if (!captured || !idleContinuationFailureProvesPreExecution(previous)) return false;
    const client = (dependencies.client ?? runtimeHostClient)();
    if (!client) return null;
    const session = await readRuntimeSession(client, { conversationId });
    if (!session) return null;
    if (previous.generationId !== session.sessionKey.sessionId) return false;
    if (!session.writerClaim) return null;
    if (captured.writerClaim !== session.writerClaim) return false;
    if (captured.revision === session.revision || !runtimeIdleKillMatches(session, session.sessionKey,
      { revision: session.revision, writerClaim: captured.writerClaim })) return null;
    const result = await client.operationStatus(previous.command.operationId);
    if (!result || result.operationId !== previous.command.operationId) return null;
    if (idleContinuationRefusedBeforeExecution(result)) return true;
    return ["failed", "rejected", "delivered", "turn-started", "steered"].includes(result.receipt.status) ? false : null;
  } catch { return null; } // Unconfirmed receipt or owner remains pending.
}

export async function enqueueStructuredMessage(
  request: StructuredMessageRequest,
  dependencies: StructuredMessageDependencies = {},
): Promise<StructuredMessageResult | null> {
  const continuationRefused = (reason: string) => refusedBeforeReservation({ ok: false, structured: true, outcome: "failed",
    error: `automatic continuation unavailable: ${reason}`, status: 409 });
  if (dependencies.idleContinuationAllowed && !await dependencies.idleContinuationAllowed()) return continuationRefused("stage eligibility changed");
  /* A seat's deputy takes its one ask and nothing after it, whoever sends and
     whether it is live or ended (docs/design/ghost-seat.md §4). Refused before
     anything is reserved, so no host is resumed for it. The one exception is
     startup recovery's continuation of the turn a release cut, while the
     deputy is live: that turn is still its one job. */
  const deputyRefusal = deputyDeliveryRefusal({
    ...request,
    interruptionContinuation: dependencies.interruptionContinuation === true
      && request.origin?.role === RECOVERY_NOTICE_ORIGIN.role
      && (isInterruptionObligationId(request.clientMessageId) || isInterruptedCodexContinuationId(request.clientMessageId)),
  });
  if (deputyRefusal) return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", ...deputyRefusal });
  if (!(dependencies.enabled ?? structuredHostsEnabled)()) return null;
  /* A Claude recipient reads an attached video as key frames and a local
     transcript, folded in before the images are stored and the digest taken.
     A Codex host decides for itself at dispatch (videoInputItems). */
  if (!dependencies.idleContinuationAllowed && /\.(?:mp4|mov|webm)\b/i.test(request.text)) {
    try {
      const snapshot = (dependencies.registry ?? agentRegistry)().conversationDeliverySnapshot(request);
      const lookup = readOnlyConversationLookupFromSnapshot(snapshot);
      const target = request.conversationId ? lookup.conversation(request.conversationId as ViewerConversationId) : lookup.conversationForPath(request.path);
      if (target?.engine === "claude") request = await withClaudeVideoDigests(request);
    } catch { /* the message goes as it is; its paths still name the video */ }
  }
  const imageAdmission = admitRuntimeImagePayload({ images: request.images ?? [] });
  if (imageAdmission.error) {
    return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", error: imageAdmission.error.error, status: imageAdmission.error.status });
  }
  const rawImages = imageAdmission.images;
  const registry = (dependencies.registry ?? agentRegistry)();
  const recipientSnapshot = registry.conversationDeliverySnapshot(request);
  const recipientLookup = readOnlyConversationLookupFromSnapshot(recipientSnapshot);
  const recipient = request.conversationId
    ? recipientLookup.conversation(request.conversationId as ViewerConversationId)
    : recipientLookup.conversationForPath(request.path);
  const recipientIds = recipient
    ? conversationIdsResolvingTo(recipientSnapshot, recipient.id as ViewerConversationId)
    : [];
  // This guard also runs inside the reservation transaction. Its registry
  // identity is captured before admission; the seat store is re-read at use.
  const recipientRefusal = () => recipient
    ? orchestratorRecipientRefusal(recipientIds,
      id => recipientLookup.canonicalConversationId(id as ViewerConversationId))
    : null;
  const recipientRefusalAsync = async () => recipient
    ? orchestratorRecipientRefusalAsync(recipientIds,
      id => recipientLookup.canonicalConversationId(id as ViewerConversationId))
    : null;
  const refusedRecipient = await recipientRefusalAsync();
  if (refusedRecipient) {
    if (refusedRecipient.status === 409 && recipient && request.clientMessageId) {
      const { lookupOriginalSend, resolveSendReceipt, runtimeReceiptForSend } = await import("./sendSettlement");
      const original = lookupOriginalSend(registry.readOnlySnapshot(), { conversationId: recipient.id,
        clientMessageId: request.clientMessageId, text: request.text, origin: request.origin });
      if (original.kind === "found") {
        const receipt = await resolveSendReceipt(original.operationId, { registry, client: (dependencies.client ?? runtimeHostClient)(), progress: null });
        if (receipt && (receipt.state !== "in-flight" || receipt.redirectedTo)) {
          const common = { structured: true as const, operationId: original.operationId, receipt: runtimeReceiptForSend(receipt) };
          return receipt.state === "failed" ? { ...common, ok: false, outcome: "failed", status: 409, error: receipt.reason ?? refusedRecipient.error,
            successorConversationId: refusedRecipient.successorConversationId }
            : { ...common, ok: true, target: recipient.id, outcome: receipt.state === "delivered" ? "delivered" : "queued" };
        }
      }
    }
    return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", ...refusedRecipient });
  }
  const callerGuard = request.admissionGuard;
  request = { ...request, admissionGuard: reconciled => {
    callerGuard?.(reconciled);
    const refusal = recipientRefusal();
    if (refusal) throw Object.assign(new DeliveryAdmissionRefusedError("orchestrator-recipient-revoked"),
      { message: refusal.error, ...refusal });
  } };
  const callerGuardAsync = request.admissionGuardAsync;
  request = { ...request, admissionGuardAsync: async () => {
    await callerGuardAsync?.();
    const refusal = await recipientRefusalAsync();
    if (refusal) throw Object.assign(new DeliveryAdmissionRefusedError("orchestrator-recipient-revoked"), {
      message: refusal.error, ...refusal,
    });
  } };
  const progress = progressPort(dependencies.progress);
  const client = (dependencies.client ?? runtimeHostClient)();
  if (!client) {
    if (dependencies.idleContinuationAllowed) return continuationRefused("runtime host is unreachable");
    return holdDuringRuntimeSynchronization(
      request,
      registry,
      dependencies.requestMigrationTick ?? requestAccountMigrationTick,
      false,
      synchronizationImageAdmission(dependencies, rawImages),
      { progress, reason: "evidence-unreadable", detail: "the runtime host is unreachable" },
    );
  }
  let session: RuntimeSession | null;
  try {
    session = await readRuntimeSession(client, { conversationId: request.conversationId ?? undefined, artifactPath: request.path || undefined });
  } catch (error) {
    spawnDiagnosticErrorFor(receiptAttemptForOperation(registry, request.operationId, request.launchId),
      "[structured delivery] runtime session read failed", error);
    if (dependencies.idleContinuationAllowed) return continuationRefused(`runtime session read failed: ${error instanceof Error ? error.message : String(error)}`);
    return holdDuringRuntimeSynchronization(
      request,
      registry,
      dependencies.requestMigrationTick ?? requestAccountMigrationTick,
      false,
      synchronizationImageAdmission(dependencies, rawImages),
      { progress, reason: "evidence-unreadable", detail: `the runtime session could not be read: ${error instanceof Error ? error.message : String(error)}` },
    );
  }
  let continuationRecoveredHost = false;
  const refusedAfterRead = await recipientRefusalAsync();
  if (refusedAfterRead) return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", ...refusedAfterRead });
  if (dependencies.idleContinuationAllowed) {
    /* Startup leaves pipeline cuts to their controller. Requiring a hosted
       idle fence before recovering that host left restart-cut stages waiting
       forever on an unhosted session. Recover only the durable current owner,
       without reserving a send that the drain could deliver past this guard. */
    if (!session || session.host === "dead" || session.host === "unhosted") {
      const owner = await persistedCurrentOwner(request, registry, { exitedHost: true });
      if (owner?.kind !== "structured") return continuationRefused("no durable structured owner is available for recovery");
      const retired = supersededRejection(registry, owner.conversation);
      if (retired) return retired;
      if (deliveryFence(owner.conversation) === "held") return continuationRefused("an account migration owns the conversation");
      const generation = owner.conversation.generations.at(-1)!;
      if (session && (session.sessionKey.engine !== owner.conversation.engine || session.sessionKey.sessionId !== generation.id)) {
        return continuationRefused("runtime session is not the conversation's current generation");
      }
      const key = request.clientMessageId?.trim();
      if (key && registry.deliveryAdmissionForKey(owner.conversation.id, key).outcome !== "not-executed"
        && !(request.freshCheckoutCutAdmission && request.operationId?.startsWith("checkout_merger_"))) {
        return continuationRefused("an earlier continuation admission must be reconciled before host recovery");
      }
      const overlong = key ? refusedIdempotencyKey(key) : null;
      if (overlong) return overlong;
      try {
        assertStructuredTextEnvelope(request.text);
        const republish = dependencies.republish ?? republishStructuredDeliveryHost;
        if (session) session = (await refreshRepublishedSession(session, client, republish)).session;
        else if (await republish({ engine: owner.conversation.engine, sessionId: generation.id })) {
          // A live durable owner can survive the loss of its runtime projection;
          // recovery hands that owner back without publishing it.
          session = await readRuntimeSession(client, { conversationId: owner.conversation.id });
        }
        if (!await dependencies.idleContinuationAllowed()) return continuationRefused("stage eligibility changed during host republication");
        if (!session || session.host === "dead" || session.host === "unhosted") {
          request.admissionGuard?.();
          const recovered = await (dependencies.recover ?? recoverDeadStructuredConversation)({
            path: generation.path, conversationId: owner.conversation.id, origin: request.origin,
            authorityGuard: request.recoveryAuthorityGuard,
          }, { registry, client });
          if (!recovered) return continuationRefused("the conversation cannot be resumed");
          if (recovered.hold) return continuationRefused("the recovered host's account is parked");
          continuationRecoveredHost = recovered.spawned;
          session = await readRuntimeSession(client, { conversationId: owner.conversation.id });
        }
      } catch (error) {
        return continuationRefused(`host recovery failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!await dependencies.idleContinuationAllowed()) return continuationRefused("stage eligibility changed during host recovery");
    if (!session) return continuationRefused("no runtime session is registered after host recovery");
    if (!session.writerClaim) return continuationRefused(`recipient host is ${session.host} and has no writer claim`);
    if (!runtimeIdleKillMatches(session, session.sessionKey,
      { revision: session.revision, writerClaim: session.writerClaim })) {
      return continuationRefused(`recipient is not ready for an idle continuation (host=${session.host}, turn=${session.turn}, active turn=${session.activeTurnId !== null}, attention=${session.attentionIds.length}, retirement blocked=${session.retirementBlocked === true})`);
    }
    let fence = { revision: session.revision, writerClaim: session.writerClaim };
    const key = request.clientMessageId?.trim();
    if (key) {
      const evidence = registry.deliveryAdmissionForKey(session.conversationId, key);
      if (evidence.outcome === "unknown") return continuationRefused("earlier continuation admission is unknown");
      if (evidence.outcome === "admitted") {
        const previous = registry.conversationDeliverySnapshot({ conversationId: session.conversationId }).heldDeliveries[evidence.deliveryId];
        const captured = previous?.command.onlyIfIdle;
        if (!captured) return continuationRefused("earlier continuation has no idle fence");
        if (captured.writerClaim !== session.writerClaim) return continuationRefused("earlier continuation belongs to a different host writer");
        if (previous.generationId !== session.sessionKey.sessionId) return continuationRefused("earlier continuation belongs to a different generation");
        if (previous.state === "failed") {
          if (!idleContinuationFailureProvesPreExecution(previous)) return continuationRefused(`earlier continuation failed: ${previous.error || "no failure reason recorded"}`);
          if (captured.revision === session.revision) return continuationRefused("idle revision has not changed since the earlier refusal");
          /* The journal proves either admission rejection or refusal before
             claiming the effect. Other execution failures and missing replies
             retain their key. Stage evidence is rechecked at actuation. */
          let rejected: RuntimeOperationResult | null;
          try { rejected = await client.operationStatus(previous.command.operationId); }
          catch { return continuationRefused("earlier continuation journal receipt could not be read"); }
          if (rejected?.operationId !== previous.command.operationId || !idleContinuationRefusedBeforeExecution(rejected)) return continuationRefused("journal does not prove the earlier continuation was refused before execution");
          request = { ...request, operationId: `${IDLE_CONTINUATION_RETRY_PREFIX}${crypto.randomUUID()}` };
        } else {
          fence = captured;
          request = { ...request, operationId: previous.command.operationId };
        }
      }
    }
    request = { ...request, policy: "queue", turnId: null, onlyIfIdle: fence };
  }
  const boundPlacement = request.kind === "inject" || request.policy === "idle-only" || request.policy === "replace-turn"
    || ((request.kind === "steer" || request.policy === "steer-if-active")
      && (session?.hostKind === "codex-app-server" || (!session && request.turnId !== undefined)));
  const recoverIdle = request.kind === "send" && request.policy === "idle-only" && request.turnId === null
    && canRecoverIdleCodexSend(session);
  if (boundPlacement && !recoverIdle && (!session || session.hostKind !== "codex-app-server")) {
    const replayed = admittedReplay(request, registry, synchronizationImageAdmission(dependencies, rawImages));
    if (replayed) return replayed;
    return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", error: "stale-turn", status: 409 });
  }
  recordStructuredRuntimeRecovery(session, dependencies.startupRecovered ?? markStructuredRuntimeSessionRecovered);
  if (!session) {
    const deliverability = await conversationDeliverabilityFromRecord(registry.conversationDeliverySnapshot(request), {
      conversationId: request.conversationId,
      transcriptPath: request.path,
    });
    if (deliverabilityRequiresRecovery(deliverability.condition)) {
      return recoverReclaimedMessage(request, registry, client, dependencies, rawImages);
    }
    return holdDuringRuntimeSynchronization(
      request,
      registry,
      dependencies.requestMigrationTick ?? requestAccountMigrationTick,
      false,
      synchronizationImageAdmission(dependencies, rawImages),
      { progress, reason: "awaiting-host", detail: "no runtime session is registered for the conversation" },
    );
  }
  if (!isStructuredHostKind(session.hostKind)) {
    const deliverability = await conversationDeliverabilityFromRecord(registry.conversationDeliverySnapshot(request), {
      conversationId: request.conversationId,
      transcriptPath: request.path,
    });
    if (deliverabilityRequiresRecovery(deliverability.condition)) {
      return recoverReclaimedMessage(request, registry, client, dependencies, rawImages);
    }
    const replayed = admittedReplay(request, registry, synchronizationImageAdmission(dependencies, rawImages));
    if (replayed) return replayed;
    return ownershipUnavailable(deliverability.condition);
  }
  try {
    assertStructuredTextEnvelope(request.text);
  } catch (error) {
    return refusedBeforeReservation(deliveryFailure(error));
  }
  const suppliedRefs = request.imageRefs ?? [];
  const wantsImages = request.hasImages === true || rawImages.length > 0 || suppliedRefs.length > 0;
  if (request.hasImages && rawImages.length === 0 && suppliedRefs.length === 0) {
    return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", error: "structured image payload is unavailable", status: 409 });
  }
  if (rawImages.length > 0 && suppliedRefs.length > 0) {
    return refusedBeforeReservation(deliveryFailure(new Error("structured image payload is ambiguous")));
  }
  if (!session.conversationId.startsWith("conversation_")) return ownershipUnavailable();
  /* The superseded guard runs BEFORE dead-host recovery below: an implicit
     recovery of a retired round would silently fork it (issue #383). */
  const rejected = supersededRejection(registry, registry.conversation(session.conversationId as ViewerConversationId));
  if (rejected) return rejected;
  const currentConversation = registry.conversation(session.conversationId as ViewerConversationId);
  if (!currentConversation) return ownershipUnavailable();
  let conversation: RegistryConversation = currentConversation;
  const idempotencyKey = request.clientMessageId?.trim() || `queue_${crypto.randomUUID()}`;
  const overlong = refusedIdempotencyKey(idempotencyKey);
  if (overlong) return overlong;
  let refs: StructuredImageRef[];
  let content: ReturnType<typeof structuredContent>;
  let terminalReplay: HeldDelivery | null;
  try {
    refs = suppliedRefs.length > 0
      ? suppliedRefs
      : (dependencies.previewImageRefs ?? runtimeImageRefsForUploads)(rawImages);
    content = structuredContent(request.text, refs);
    terminalReplay = registry.preflightDeliveryReservation(
      conversation.id,
      content.content.text,
      idempotencyKey,
      refs.length ? "runtime-images" : "text",
      refs,
      content.contentDigest,
      commandInput(request, conversation.engine),
    );
    if (!terminalReplay && request.admissionGuard
      && registry.deliveryAdmissionForKey(conversation.id, idempotencyKey).outcome !== "admitted") request.admissionGuard();
  } catch (error) {
    return deliveryFailure(error);
  }
  if (terminalReplay?.state === "delivered") {
    return deliveredReservationReplay(terminalReplay, idempotencyKey, conversation.id, false);
  }
  if (terminalReplay?.state === "failed") {
    return {
      ok: false,
      structured: true,
      outcome: "failed",
      error: terminalReplay.error || "delivery target is unavailable",
      status: 409,
    };
  }
  /* A live journal attempt already owns this original key. A resend observes
     it before any recovery, rearm or admission note can move its clocks. */
  const queueLeads = (reservation: HeldDelivery) => admissionRecordStanding(progress, reservation.command.operationId,
    record => record.executorId === null && actingOperation(reservation.conversationId) !== reservation.command.operationId).standing === "leave";
  const requestInjectionAck = async (reservation: HeldDelivery): Promise<void> => {
    if (dependencies.injectionAck) {
      await dependencies.injectionAck(reservation.runtimeConversationId, reservation.command.operationId);
      return;
    }
    requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
    throw new Error("operation-scoped injection acknowledgement is unavailable");
  };
  // Check journal reads after every handoff, including a replay that already
  // has an operation. A contradictory receipt cannot release this reservation.
  type ReceiptOwner = Pick<HeldDelivery, "command" | "runtimeConversationId">;
  const mismatchedReceipt = (reservation: ReceiptOwner, result: RuntimeOperationResult | null) => {
    if (!boundPlacement || !result) return false;
    const { command } = reservation;
    const { receipt } = result;
    return result.operationId !== command.operationId || receipt.operationId !== command.operationId
      || receipt.conversationId !== reservation.runtimeConversationId || receipt.idempotencyKey !== idempotencyKey
      || receipt.kind !== command.kind
      || ((command.kind === "inject" || command.kind === "steer" || command.policy === "steer-if-active")
        && (receipt.status === "delivered" || receipt.status === "steered" || receipt.status === "turn-started")
        && (receipt.status === "turn-started" || (receipt.turnId ?? null) !== command.turnId));
  };
  const unverifiedReceipt = (reservation: ReceiptOwner): StructuredMessageResult => ({
    ok: false, structured: true, outcome: "failed", error: "delivery receipt identity is unverified",
    status: 503, operationId: reservation.command.operationId, transportUncertain: true,
  });
  const liveReplay = async (reservation: HeldDelivery | null): Promise<StructuredMessageResult | null> => {
    if (!reservation || (reservation.state !== "assigned" && reservation.state !== "delivery-uncertain")
      || typeof client.operationStatus !== "function") return null;
    let result: RuntimeOperationResult | null = null;
    try { result = await client.operationStatus(reservation.command.operationId); } catch { /* the queue's standing record still owns its attempt */ }
    if (mismatchedReceipt(reservation, result)) return unverifiedReceipt(reservation);
    if (reservation.command.kind === "inject" && result?.operationId === reservation.command.operationId
      && ["delivered", "turn-started", "steered"].includes(result.receipt.status)) {
      return { ok: true, structured: true, target: conversation.id, outcome: "delivered",
        operationId: result.operationId, receipt: result.receipt };
    }
    if (reservation.command.kind === "inject" && result?.operationId === reservation.command.operationId
      && (result.receipt.status === "failed" || result.receipt.status === "rejected")) {
      return { ok: false, structured: true, outcome: "failed", error: result.receipt.reason ?? "context injection refused",
        status: 409, operationId: result.operationId, receipt: result.receipt };
    }
    if (!result || result.operationId !== reservation.command.operationId
      || !["queued", "pending", "delivering"].includes(result.receipt.status)) {
      if (reservation.command.kind === "inject") {
        return { ok: false, structured: true, outcome: "failed",
          error: "context injection status is unavailable; writer acknowledgement was not established",
          status: 503, operationId: reservation.command.operationId, transportUncertain: true };
      }
      if (!queueLeads(reservation)) return null;
      requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
      return acceptedHeld(reservation.command.operationId, conversation.id);
    }
    if (reservation.command.kind === "inject") {
      /* Replays share the original operation. They must wait for its writer
         decision, and a still-pristine admission can be refused atomically. */
      let writerAcknowledged = false;
      try {
        await requestInjectionAck(reservation);
        writerAcknowledged = true;
      }
      catch { /* Resolve from the journal; a wake failure is not a verdict. */ }
      try { result = await client.operationStatus(reservation.command.operationId); }
      catch { result = null; }
      if (mismatchedReceipt(reservation, result)) return unverifiedReceipt(reservation);
      if (result && (result.receipt.status === "failed" || result.receipt.status === "rejected")) {
        return { ok: false, structured: true, outcome: "failed", error: result.receipt.reason ?? "context injection refused",
          status: 409, operationId: result.operationId, receipt: result.receipt };
      }
      if (result && (result.receipt.status === "pending" || result.receipt.status === "queued")) {
        try {
          result = await client.transitionOperation(reservation.command.operationId, "failed", {
            reason: LIVE_CONTEXT_NOT_ACKNOWLEDGED,
          }, { fromStatuses: ["pending", "queued"], requirePristineAdmission: true });
        } catch { try { result = await client.operationStatus(reservation.command.operationId); } catch { result = null; } }
        if (mismatchedReceipt(reservation, result)) return unverifiedReceipt(reservation);
        if (result && (result.receipt.status === "failed" || result.receipt.status === "rejected")) {
          return { ok: false, structured: true, outcome: "failed", error: result.receipt.reason ?? LIVE_CONTEXT_NOT_ACKNOWLEDGED,
            status: 409, operationId: result.operationId, receipt: result.receipt };
        }
      }
      if (!result || (result.receipt.status !== "delivered"
        && !(result.receipt.status === "delivering" && writerAcknowledged))) {
        return { ok: false, structured: true, outcome: "failed", error: "context injection awaits writer acknowledgement",
          status: 503, operationId: reservation.command.operationId, transportUncertain: true };
      }
    }
    requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
    return { ok: true, structured: true, target: conversation.id,
      outcome: result.receipt.status === "delivering" ? "delivering" : "queued",
      operationId: result.operationId, receipt: result.receipt };
  };
  const existingReservation = Object.values(registry.conversationDeliverySnapshot({ conversationId: conversation.id }).heldDeliveries)
    .find(item => item.clientMessageId === idempotencyKey) ?? null;
  const replay = await liveReplay(existingReservation);
  if (replay) return replay;
  const generation = conversation.generations.at(-1);
  const activeAccountId = deliveryRoutingAccountId(registry, conversation.engine);
  const needsAccountReseat = activeAccountId && generation?.accountId && generation.accountId !== activeAccountId;
  if (boundPlacement) {
    // Recheck the target after HTTP intake. Recovery preserves the idle
    // requirement through admission at the journal and dispatch to the host.
    const idle = request.turnId === null && (request.policy === "idle-only" || request.kind === "inject");
    const matchesTurn = idle ? session.turn === "idle" && session.activeTurnId === null
      : !!request.turnId && session.turn === "running" && request.turnId === session.activeTurnId;
    if (needsAccountReseat || deliveryFence(conversation) === "held"
      || (!recoverIdle && (session.host !== "hosted" || !matchesTurn))
      || (request.kind === "inject" && !session.capabilities.inject)
      || (!idle && request.policy !== "replace-turn" && !session.capabilities.steer)) {
      /* The check guards a new action. A resend of an admitted key asks about
         the original: "nothing was reserved" would restore the draft of words
         that may already be delivered. An injection answers its own ending
         below, also during an account switch. */
      const admitted = registry.deliveryAdmissionForKey(conversation.id, idempotencyKey);
      if (admitted.outcome !== "admitted") {
        return refusedBeforeReservation({ ok: false, structured: true, outcome: "failed", error: "stale-turn", status: 409 });
      }
      if (request.kind !== "inject" && admitted.state !== "delivered" && admitted.state !== "failed") {
        return { ok: false, structured: true, outcome: "failed", error: "this message was already admitted and its delivery is not confirmed yet",
          status: 503, operationId: admitted.operationId, transportUncertain: true };
      }
    }
  }
  /* Conflict preflight computes candidate refs and digest before writing.
     A changed payload under an existing client message id rejects with zero
     blob publication, GC, or registry effects. First admissions publish
     before the reservation references them. */
  const admissionKey = request.clientMessageId?.trim()
    ? `${conversation.id}\u0000${request.clientMessageId.trim()}`
    : null;
  /* The attachment bytes are published ONCE per request, however many times
     the admission is entered. A dead-host send enters it twice — before the
     resume to make the payload durable, and after it to read the reservation
     the drain may have assigned — and re-publishing on the second pass is
     duplicated work against the blob store for bytes that are already there
     under the same content address. */
  let publishedImages = false;
  const admitDurably = () => withAdmissionSection(admissionKey, async () => {
    const replay = registry.preflightDeliveryReservation(
      conversation.id,
      content.content.text,
      idempotencyKey,
      refs.length ? "runtime-images" : "text",
      refs,
      content.contentDigest,
      commandInput(request, conversation.engine),
    );
    if (replay) return replay;
    if (request.admissionGuard
      && registry.deliveryAdmissionForKey(conversation.id, idempotencyKey).outcome !== "admitted") request.admissionGuard();
    if (rawImages.length > 0 && !publishedImages) {
      (dependencies.storeImages ?? ((images) => runtimeImageStore().putMany(images)))(rawImages);
      publishedImages = true;
    }
    /* A reservation race can follow publication when another process runs
       older code or when a structured spawn published the same digest.
       The grace-period collector owns orphan cleanup. Synchronous removal
       cannot distinguish this admission's blob from a deduplicated blob
       whose durable reservation is still pending.

       The write lock is waited for off the event loop and kept for the
       write (incident 2026-10-06); one another writer keeps past its
       deadline reserves nothing and refuses the send. */
    const admit = async (): Promise<HeldDelivery> => {
      const held = await registry.holdDeliveryOffLoop(
        conversation.id,
        content.content.text,
        idempotencyKey,
        refs.length ? "runtime-images" : "text",
        refs,
        content.contentDigest,
        commandInput(request, conversation.engine),
        { admissionGuard: request.admissionGuard,
          ...(needsAccountReseat && request.kind !== "inject" ? { reseatToActiveAccount: { launchId: request.launchId } } : {}) },
        request.admissionGuardAsync,
      );
      if (!held) throw new ReservationWriterBusyError();
      return held;
    };
    return rawImages.length && dependencies.withImageAdmissionLock ? dependencies.withImageAdmissionLock(admit) : admit();
  });
  let reseatReservation: HeldDelivery | null = null;
  /* Reserve the send and request its active-account reseat in one mutation
     before any predecessor republish or recovery can run. */
  if (needsAccountReseat) {
    try {
      if (request.kind === "inject") {
        // Injection keeps its existing source-thread admission rules.
        const reseatFor = conversation.id;
        const reseat = await registry.deliveryWrite({ label: "migration.reseat-request" }, () => {
          if (!terminalReplay) request.admissionGuard?.();
          return registry.requestConversationMigrationToActiveAccount(reseatFor, { launchId: request.launchId });
        });
        if (!reseat.acquired) return refusedBeforeReservation(deliveryFailure(new Error(REGISTRY_WRITER_BUSY)));
        conversation = reseat.value;
      } else {
        reseatReservation = await admitDurably();
        if (reseatReservation.state === "delivered") {
          return deliveredReservationReplay(reseatReservation, idempotencyKey, conversation.id, false);
        }
        if (reseatReservation.state === "failed") {
          return { ok: false, structured: true, outcome: "failed",
            error: reseatReservation.error || "delivery target is unavailable", status: 409,
            operationId: reseatReservation.command.operationId };
        }
        conversation = registry.conversation(conversation.id)!;
      }
    } catch (error) {
      return deliveryFailure(error);
    }
  }
  /**
   * #1560: an injection is never parked behind an account switch.
   *
   * A held delivery is replayed against the SUCCESSOR generation, which is a
   * different thread. That is right for a message — the operator wants it said
   * to whoever is answering now — and wrong for an injection, whose whole
   * meaning is "put this into the history of the thread I am looking at".
   * Replaying it elsewhere would write the operator's context into a thread
   * they never aimed at, and dropping it would lose it silently. Refused here,
   * before any reservation exists, so nothing is written and the operator can
   * simply inject again once the switch has landed.
   */
  if (request.kind === "inject" && deliveryFence(conversation) === "held") {
    /* A resend of a key whose injection was already admitted. While that
       reservation is unsettled a rolled-back switch returns it to this thread,
       and a "nothing was reserved" answer would invite a second insertion
       under a new key, so the resend names the original operation. A settled
       one answers its recorded ending. Changed text under a settled key was
       never reserved and gets the refusal below. */
    const admitted = registry.deliveryAdmissionForKey(conversation.id, idempotencyKey);
    if (admitted.outcome === "admitted") {
      if (admitted.state !== "failed" && admitted.state !== "delivered") {
        return injectionAckUnavailable(admitted.operationId, "this context injection was already admitted and its account switch is still pending");
      }
      const rows = registry.conversationDeliverySnapshot({ conversationId: conversation.id });
      const reserved = rows.heldDeliveries[admitted.deliveryId];
      const owner = rows.deliveryOperationOwners[admitted.operationId];
      const settled = reserved ?? owner;
      if (settled?.command.kind === "inject" && settled.contentDigest === content.contentDigest) {
        if (admitted.state === "delivered") return deliveredReservationReplay(settled, idempotencyKey, conversation.id, false);
        return {
          ok: false,
          structured: true,
          outcome: "failed",
          error: reserved?.error || owner?.terminalReason || "context injection failed",
          status: 409,
          operationId: admitted.operationId,
        };
      }
    }
    return refusedBeforeReservation({
      ok: false,
      structured: true,
      outcome: "failed",
      error: "an account switch is pending for this conversation; injected context cannot be held across it",
      status: 409,
    });
  }
  /* A send that arrives while a switch is pending is admitted at once, held
     durably with its wait reason, and answered. It never runs or awaits the
     switch inside this request: on 2026-10-06 a send forced an idle seat's
     switch here and the operator's request stayed open for the whole fork,
     successor start and commit, about two minutes with no answer, until the
     composer gave up and reported a delivery it could not confirm. The
     controller tick and the drain requested on the held answer below advance
     the switch, whose owner (a reconfigure, or the coordinator) is unchanged,
     and the drain hands the held message to whichever host owns the
     conversation when it dispatches (#1028, #1709). */
  const migrationOwnsSend = deliveryFence(conversation) === "held";
  /* A session left over from the retired predecessor is not this send's target
     and must not be republished or recovered into one: the successor is the
     conversation's session now, and its own publication is already under way
     (#1028). */
  if (!migrationOwnsSend) {
    try {
      const refreshed = await refreshRepublishedSession(
        session,
        client,
        dependencies.republish ?? republishStructuredDeliveryHost,
      );
      session = refreshed.session;
    } catch (error) {
      /* A transport read can fail after the dead host was republished. Keep
         the known dead projection and continue into durable reservation plus
         bounded recovery, so an original-key lookup can find the operation.
         A deterministic refusal before admission closes the MCP receipt with
         its actual reason instead of leaving it unknown forever. */
      if (!isRuntimeHostTransportFailure(error)) {
        if (reseatReservation) {
          const failure = deliveryFailure(error);
          const settled = await endReservationForRequest(registry, progress, reseatReservation, failure.error);
          if (!settled.ended) return request.kind === "inject"
            ? injectionAckUnavailable(reseatReservation.command.operationId, "context injection refusal awaits the registry writer")
            : acceptedHeld(reseatReservation.command.operationId);
          return { ...failure, operationId: reseatReservation.command.operationId };
        }
        return refusedBeforeReservation(deliveryFailure(error));
      }
    }
  }
  const recoveryRequired = !migrationOwnsSend
    && requiresDeadConversationRecovery(session, registry, conversation);
  let recoveryReservation: HeldDelivery | null = reseatReservation;
  if (recoveryRequired) {
    /* The WHOLE message is reserved before the host is raised — the text and
       the attachment bytes, under one key, through the one admission every
       other send takes.

       It used to be text only, and the reason was the image STORE: publishing
       blobs wants the admission lock, and the pre-recovery hold ran outside
       it. The consequence was the operator's, not the code's: a message with a
       photo reached recovery with nothing durable behind it, so a resume that
       failed answered 503 with no operation id at all and the queue had
       nothing to retry with or to show. The admission below is the same
       closure, lock included, so the payload that survives a failed resume is
       the whole message rather than the half of it that needed no bytes. */
    try {
      recoveryReservation = await admitDurably();
    } catch (error) {
      return deliveryFailure(error);
    }
    if (recoveryReservation.state === "delivery-uncertain") {
      return uncertainReservationFailure(recoveryReservation);
    }
    /* Accepted from here: its record says the host is being resumed for it. */
    recordAdmissionWait(progress, registry, recoveryReservation, {
      reason: "recovering-host",
      detail: "the conversation's host is being resumed",
      nextWakeMs: null,
    });
  }
  let recoveredHost = continuationRecoveredHost;
  /* Ownership recovery comes BEFORE capability evaluation: a dead projection
     carries no image capability, and judging the payload against it would 409
     a session whose recovered host advertises image input. */
  let activeSession = session;
  if (recoveryRequired) {
    let recovered;
    try {
      recovered = await (dependencies.recover ?? recoverDeadStructuredConversation)({
        path: request.path || session.artifactPath || "",
        conversationId: session.conversationId as ViewerConversationId,
        origin: recoveryReservation?.command.origin,
        operationId: recoveryReservation?.command.operationId,
        admittedAt: recoveryReservation?.createdAt,
        admissionGuard: request.admissionGuard,
        authorityGuard: request.recoveryAuthorityGuard,
      }, { registry, client });
    } catch (error) {
      if (error instanceof StageAttemptSettledError) {
        if (recoveryReservation) return refuseSettledStageSend(registry, progress, recoveryReservation, error);
        return { ok: false, structured: true, outcome: "failed", error: error.refusal, status: 409, code: STAGE_ATTEMPT_SETTLED_CODE };
      }
      const failure = `${deliverabilityFailureMessage({ condition: "reclaimed" })}: ${error instanceof Error ? error.message : "structured host recovery failed"}`;
      if (recoveryReservation && error instanceof StructuredResumeUnpublishedError) {
        const settled = await endReservationForRequest(registry, progress, recoveryReservation, failure);
        if (!settled.ended) return request.kind === "inject"
          ? injectionAckUnavailable(recoveryReservation.command.operationId, "context injection refusal awaits the registry writer")
          : acceptedHeld(recoveryReservation.command.operationId);
        return {
          ok: false,
          structured: true,
          outcome: "failed",
          error: settled.error,
          status: 503,
          code: "structured_revival_impossible",
          operationId: recoveryReservation.command.operationId,
        };
      }
      if (!recoveryReservation) return ownershipUnavailable("reclaimed");
      /* Accepted, and its resume failed: the drain retries it. */
      recordAdmissionWait(progress, registry, recoveryReservation, {
        reason: "awaiting-host",
        detail: `starting a host failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
      if (request.kind === "inject") return injectionAckUnavailable(recoveryReservation.command.operationId,
        "context injection is waiting for host recovery; writer acknowledgement was not established");
      return {
        ok: true,
        structured: true,
        target: null,
        outcome: "held",
        operationId: recoveryReservation.command.operationId,
      };
    }
    if (!recovered) {
      /* Past the reservation: a recovery ran, so this is no pre-admission refusal. */
      const failure = deliverabilityFailureMessage({ condition: "reclaimed" });
      const settled = recoveryReservation
        ? await endReservationForRequest(registry, progress, recoveryReservation, failure)
        : null;
      if (recoveryReservation && settled && !settled.ended) return request.kind === "inject"
        ? injectionAckUnavailable(recoveryReservation.command.operationId, "context injection refusal awaits the registry writer")
        : acceptedHeld(recoveryReservation.command.operationId);
      return {
        ok: false,
        structured: true,
        outcome: "failed",
        error: settled?.ended ? settled.error : failure,
        status: 503,
        ...(recoveryReservation ? { operationId: recoveryReservation.command.operationId } : {}),
      };
    }
    recoveredHost = recovered.spawned;
    try {
      activeSession = await readRuntimeSession(client, { conversationId: session.conversationId, artifactPath: session.artifactPath ?? undefined }) ?? session;
    } catch {
      /* The pre-recovery projection remains the conservative capability source. */
    }
  }
  /* A send the switch owns is judged against what the SUCCESSOR can accept,
     which is not knowable from the session in hand — the predecessor's, or
     none at all while the successor's host is still publishing (#1028). Either
     way the payload is admitted durably and the drain judges it against the
     real host, so a capability this projection cannot see must not 409 an
     image the operator already handed over. */
  const imageCapability = migrationOwnsSend
    ? runtimeImageCapability(activeSession.sessionKey.engine, true)
    : activeSession.capabilities.imageInput
      ?? runtimeImageCapability(activeSession.sessionKey.engine, false);
  /* A payload the recovered host cannot accept is refused on the reservation
     that already holds it, not merely on this response: the record exists from
     before recovery now, so leaving it held would park an impossible message
     in the queue forever. Terminalizing it names the real reason on the
     operator's bubble and releases the key. */
  /* An ending the lock refused leaves the send accepted and answered held;
     the drain asks the same predicate before its command (Note 2). */
  const refuseReservedPayload = async (error: string, status: number): Promise<StructuredMessageResult> => {
    if (recoveryReservation) {
      const settled = await endReservationForRequest(registry, progress, recoveryReservation, error, "checking");
      if (!settled.ended) return request.kind === "inject"
        ? injectionAckUnavailable(recoveryReservation.command.operationId, "context injection refusal awaits the registry writer")
        : acceptedHeld(recoveryReservation.command.operationId, null, recoveredHost);
      return { ok: false, structured: true, outcome: "failed", error, status, operationId: recoveryReservation.command.operationId };
    }
    return { ok: false, structured: true, outcome: "failed", error, status };
  };
  const payloadRefused = payloadRefusal(imageCapability, activeSession.sessionKey.engine, refs, wantsImages);
  if (payloadRefused) return refuseReservedPayload(payloadRefused.error, payloadRefused.status);
  let commandResult: RuntimeOperationResult | null = null;
  /* The record this request wrote last, for the lost-acknowledgement note. */
  let lastWritten: DeliveryProgressRecord | null = null;
  /* The operation a claimed reservation was accepted under. The claim leaves
     the reservation `delivery-uncertain`, so from here a throw is an accepted
     send whose fate is unknown, and it answers with this handle. */
  let claimedOperationId: string | null = null;
  try {
    /* The same admission the recovery branch already ran. Re-entering it is
       how the reservation's CURRENT state is read: a hold the drain assigned
       to the host that just came back comes back `assigned`, and the command
       below delivers it in this request. */
    let reservation = await admitDurably();
    const replay = reservation.attempts > 0 ? await liveReplay(reservation) : null;
    if (replay) return replay;
    let claimedReservationId: string | null = null;
    if (reservation.state === "delivery-uncertain") {
      /* The same-key resend re-arms its reservation (P16), off the loop; one
         the lock refused stays uncertain and answers so. */
      const uncertain = reservation;
      const rearmed = await registry.deliveryWrite({ label: "delivery.rearm", operationId: uncertain.command.operationId },
        () => queueLeads(uncertain) ? null : registry.retryUncertainDelivery(uncertain.id));
      if (!rearmed.acquired) return uncertainReservationFailure(uncertain);
      if (!rearmed.value) return uncertain.command.kind === "inject"
        ? injectionAckUnavailable(uncertain.command.operationId, "context injection retry awaits the registry writer")
        : acceptedHeld(uncertain.command.operationId, conversation.id);
      reservation = rearmed.value;
    }
    if (reservation.state === "held") {
      /* The switch landed between the check above and the reservation. The
         reservation exists but nothing has been handed to any engine, so
         releasing it leaves the thread untouched (#1560). */
      if (request.kind === "inject") {
        const injected = reservation;
        /* Rule (a): the record exists from the reservation on, before the
           ending is awaited. */
        recordWait(progress, registry, injected, { reason: "switching-accounts" });
        const released = await registry.deliveryWrite({ label: "delivery.terminalize", operationId: injected.command.operationId },
          () => registry.terminalizeHeldDelivery(injected.id, "injected context cannot be held across an account switch"));
        /* Refused for the lock: it stays held, and the switch's commit fails a
           held injection with its own reason, or a rollback returns it to
           this thread. Never replayed into the successor's. */
        if (!released.acquired) {
          return injectionAckUnavailable(injected.command.operationId,
            "context injection refusal awaits the registry writer");
        }
        settleRecord(progress, injected.command.operationId, "failed", "injected context cannot be held across an account switch");
        return {
          ok: false,
          structured: true,
          outcome: "failed",
          error: "an account switch is pending for this conversation; injected context cannot be held across it",
          status: 409,
          operationId: reservation.command.operationId,
        };
      }
      recordWait(progress, registry, reservation, { reason: "switching-accounts" });
      (dependencies.requestMigrationTick ?? requestAccountMigrationTick)();
      requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
      const waitReason = switchWaitReason(registry, reservation.conversationId);
      const deadline = settlementDeadlineForRow(registry, { delivery: reservation });
      return { ...acceptedHeld(reservation.command.operationId, recoveredHost ? null : conversation.id, recoveredHost),
        waitReason, detail: waitReason === "switch-after-turn" || Boolean(activeSession.activeTurnId)
          ? "Delivery waits until the current turn ends and the account switch completes; the wait is renewed while the target is working."
          : "Delivery waits for the account switch; it fails when its settlement deadline expires.",
        ...(deadline ? { deadlineAt: deadline.deadlineAt } : {}) };
    }
    if (reservation.state === "delivered") {
      return deliveredReservationReplay(
        reservation,
        idempotencyKey,
        recoveredHost ? null : conversation.id,
        recoveredHost,
      );
    }
    if (reservation.state !== "assigned" || !reservation.generationId) {
      return {
        ok: false,
        structured: true,
        outcome: "failed",
        error: reservation.error || "delivery target is unavailable",
        status: 409,
      };
    }
    const assigned = { id: reservation.id, generationId: reservation.generationId, command: reservation.command, runtimeConversationId: reservation.runtimeConversationId };
    const accepted = reservation;
    /* Rule (a): the record exists from the reservation on, and each step of
       this request writes its wait on it. None of these waits has a next
       wake: the request itself is in them, and every one is bounded (the
       lock 5 s, the socket call 3 s, the section by its holder's bounds). */
    let written = recordWait(progress, registry, accepted, {
      reason: "checking",
      detail: "claiming the delivery record",
      nextWakeMs: null,
    });
    if (!dependencies.actuationLease && actuationBusy(conversation.id)) {
      written = recordWait(progress, registry, accepted, {
        reason: "conversation-busy",
        detail: "an earlier send on this conversation is being admitted",
        nextWakeMs: null,
      }) ?? written;
    }
    /* #1709: the claim and the command's admission to the journal run in the conversation's actuation section,
       so a send claimed after another reaches the journal after it. */
    /* A claim whose write lock another writer kept past its deadline changed
       nothing: the reservation stays assigned for the drain. */
    let claimDeferred = false;
    const admitted = await withConversationActuation(conversation.id, async (lease) => {
      if (dependencies.idleContinuationAllowed && !await dependencies.idleContinuationAllowed()) {
        const ended = await registry.recordDeliveryOutcomeOffLoop(assigned.command.operationId, assigned.id, "failed", "automatic continuation cancelled after newer stage activity");
        if (!ended) { claimDeferred = true; return null; }
        return "continuation-cancelled" as const;
      }
      lease.act(assigned.command.operationId);
      const claim = await registry.beginDeliveryAttemptOffLoop(assigned.command.operationId, assigned.id, assigned.generationId);
      if (!claim.acquired) claimDeferred = true;
      const claimed = claim.acquired ? claim.value : null;
      if (!claimed) return null;
      claimedReservationId = claimed.id;
      claimedOperationId = claimed.command.operationId;
      written = recordWait(progress, registry, claimed, {
        reason: "checking",
        detail: "admitting to the runtime journal",
        nextWakeMs: null,
      }) ?? written;
      lastWritten = written;
      try {
        if (!ownerFirstPromptAllowed(registry, assigned.command.operationId)) throw new Error("owner relay first prompt authorization revoked");
        assertProactiveTaskExecution(proactiveConversationTaskIds([conversation.id], registry), undefined, () => proactiveConversationContext(conversation.id, registry, { id: conversation.generations.at(-1)?.accountId ?? null, engine: conversation.engine as "claude" | "codex", model: conversation.generations.at(-1)?.launchProfile.model }));
        await dependencies.authorizeDispatch?.();
        assertProactiveTaskExecution(proactiveConversationTaskIds([conversation.id], registry), undefined, () => proactiveConversationContext(conversation.id, registry, { id: conversation.generations.at(-1)?.accountId ?? null, engine: conversation.engine as "claude" | "codex", model: conversation.generations.at(-1)?.launchProfile.model }));
        if (!ownerFirstPromptAllowed(registry, assigned.command.operationId)) throw new Error("owner relay first prompt authorization revoked");
      }
      catch (error) {
        if (error instanceof RegistryWriterBusyError) {
          // Admission failed before client.command: this attempt never wrote
          // to the journal. Another process may have re-armed this reservation
          // during authorization or writer admission. Decide loss from the
          // live row under the settlement lock, preserving any other attempt's
          // unknown fate and the registry's absorbing delivered outcome.
          let reason = error.message;
          // Admission already reached its cutoff. Ask for the writer without
          // waiting, retaining its claim across the live read and mutation on
          // both backends. A refusal leaves the uncertain reservation intact.
          const ended = registry.deliveryWriteNow({ label: "delivery.admission-cutoff", operationId: assigned.command.operationId },
            () => {
              const current = registry.deliverySnapshotForOperation(assigned.command.operationId).heldDeliveries[assigned.id];
              const firstAttempt = current?.attempts === 1 && current.generationId === claimed.generationId
                && current.state === "delivery-uncertain";
              reason = firstAttempt ? error.message
                : `${error.message}; a prior delivery attempt may have been delivered because its journal outcome is unknown`;
              return registry.recordDeliveryOutcome(assigned.id, "failed", reason, firstAttempt ? "lost" : "unverified");
            });
          return { admissionFailure: {
            ...deliveryFailure(error),
            operationId: assigned.command.operationId,
            error: ended.acquired ? reason : `${reason}; failure settlement awaits the registry writer`,
          } };
        }
        // Nothing reached the journal: terminalize the reservation so recovery
        // cannot dispatch this first prompt later as an uncertain send.
        const privacyChanged = error instanceof RoleMemoryChanged;
        const launchDeadlineExpired = (error as { code?: string } | null)?.code === "STAGED_LAUNCH_DEADLINE";
        const refusal = privacyChanged || launchDeadlineExpired
          ? error instanceof Error ? error.message : "first prompt admission refused"
          : "autonomous first prompt authorization revoked";
        // Authorization ran before this call's journal admission. Only an
        // absent operation and the unchanged first claim prove that no earlier
        // attempt could have delivered it. Unknown journal outcomes stay fenced.
        let journalAbsent = false;
        if (privacyChanged || launchDeadlineExpired) {
          try { journalAbsent = await client.operationStatus(assigned.command.operationId) === null; }
          catch { /* Unavailable evidence retains the uncertain outcome. */ }
        }
        const ended = await registry.deliveryWrite({ label: "delivery.owner-cutoff", operationId: assigned.command.operationId },
          () => {
            const current = registry.deliverySnapshotForOperation(assigned.command.operationId).heldDeliveries[assigned.id];
            if ((privacyChanged || launchDeadlineExpired) && journalAbsent && current?.attempts === 1
              && current.generationId === claimed.generationId && current.state === "delivery-uncertain") {
              return registry.recordDeliveryOutcome(assigned.id, "failed", refusal, "lost");
            }
            return registry.terminalizeHeldDelivery(assigned.id, refusal);
          });
        if (!ended.acquired) return "caller-revocation-pending" as const;
        return privacyChanged ? "role-memory-changed" as const
          : launchDeadlineExpired ? "staged-launch-deadline-expired" as const : "caller-revoked" as const;
      }
      const legatusHandoff = isLegatusHandoffKey(idempotencyKey) || isLegatusHandoffKey(assigned.command.operationId);
      const assertLegatusAuthority = () => {
        if (!ownerRelayOperationAuthorized(assigned.command.operationId, assigned.runtimeConversationId, idempotencyKey))
          throw new DeliveryAdmissionRefusedError(LEGATUS_HANDOFF_REVOKED);
      };
      if (legatusHandoff) assertLegatusAuthority();
      const beforeWrite = legatusHandoff ? () => {
        dependencies.authorizeBeforeWrite?.();
        assertLegatusAuthority();
      } : dependencies.authorizeBeforeWrite;
      commandResult = await client.command({
        kind: assigned.command.kind,
        operationId: assigned.command.operationId,
        conversationId: assigned.runtimeConversationId,
        idempotencyKey: continuationJournalKey(assigned.command, idempotencyKey),
        text: content.content.text,
        ...(refs.length ? { images: refs } : {}),
        contentDigest: content.contentDigest,
        /* #1560: an injection carries NO policy. There is no interrupt to choose
           and no queue to fall back to, and the parser refuses one — so stamping
           the send default here refused every injection at the journal, with
           `thread/inject_items` never called. The default stays exactly what it
           was for every other kind. */
        ...(assigned.command.kind === "inject" ? {} : { policy: assigned.command.policy ?? defaultStructuredSendPolicy(request, conversation.engine) }),
        ...(assigned.command.turnId !== undefined ? { turnId: assigned.command.turnId } : {}),
        ...(request.onlyIfIdle ? { onlyIfIdle: request.onlyIfIdle } : {}),
        ...(request.runtime ? { runtime: request.runtime } : {}),
        ...(request.selectedContext ? { selectedContext: request.selectedContext } : {}),
        ...(request.origin ? { origin: request.origin } : {}),
        ...(request.roleMemoryRevision ? { roleMemoryRevision: request.roleMemoryRevision } : {}),
      }, beforeWrite, dependencies.admissionDeadline);
      return commandResult;
    }, dependencies.actuationLease ?? null);
    if (admitted === "caller-revoked") return { ok: false, structured: true, outcome: "failed", error: "autonomous first prompt authorization revoked", status: 403 };
    if (admitted === "role-memory-changed") return { ok: false, structured: true, outcome: "failed", error: "Role-memory privacy changed; retrying before dispatch", status: 409 };
    if (admitted === "staged-launch-deadline-expired") return { ok: false, structured: true, outcome: "failed", error: "staged launch publication deadline expired before the first prompt", status: 408 };
    if (admitted === "caller-revocation-pending") return { ok: false, structured: true, outcome: "failed", error: "autonomous first prompt cancellation awaits the registry writer", status: 503, operationId: assigned.command.operationId, transportUncertain: true };
    if (admitted === "continuation-cancelled") return continuationRefused("stage eligibility changed before runtime admission");
    if (admitted && "admissionFailure" in admitted) return admitted.admissionFailure;
    if (!admitted) {
      /* A migration took the conversation, or an earlier admission still waits: the drain delivers this one in order.
         The requeue waits for the lock off the loop; refused, the reservation stays assigned and unclaimed. */
      let requeueRefused = false;
      let requeued = accepted;
      if (!claimDeferred) {
        const requeue = await registry.deliveryWrite({ label: "delivery.requeue", operationId: accepted.command.operationId },
          () => registry.requeueHeldDelivery(accepted.id));
        if (requeue.acquired) requeued = requeue.value;
        else requeueRefused = true;
      }
      recordWait(progress, registry, requeued, claimDeferred
        ? { reason: "checking", detail: "the writer claim waited past its lock deadline" }
        : requeueRefused
          ? { reason: "checking", detail: "the requeue waited past its lock deadline" }
          : { reason: "conversation-busy", detail: "an earlier delivery on this conversation is still being claimed" });
      (dependencies.requestMigrationTick ?? requestAccountMigrationTick)();
      requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
      if (assigned.command.kind === "inject") {
        return { ok: false, structured: true, outcome: "failed",
          error: "context injection is waiting for the registry writer; writer acknowledgement was not established",
          status: 503, operationId: reservation.command.operationId, transportUncertain: true };
      }
      return acceptedHeld(reservation.command.operationId, recoveredHost ? null : conversation.id, recoveredHost);
    }
    if (mismatchedReceipt(assigned, admitted)) return unverifiedReceipt(assigned);
    let result = admitted;
    let receipt = result.receipt;
    const kick = dependencies.kick ?? kickStructuredDeliveryQueue;
    /* A context bound to a live turn cannot be reported as accepted from the
       journal projection alone. The writer may already have observed the turn
       end while that projection still says running. Wait for this fresh queue
       pass to reach the writer's pre-write decision and native acknowledgement;
       if it cannot, remove the still-pristine journal effect and return a
       refusal so the composer restores its draft and attachments. */
    let writerAcknowledged = false;
    if (assigned.command.kind === "inject"
      && (receipt.status === "pending" || receipt.status === "queued" || receipt.status === "delivering")) {
      try {
        if (dependencies.injectionAck) await dependencies.injectionAck(assigned.runtimeConversationId, result.operationId);
        else {
          requestDeliveryDrain(kick);
          throw new Error("operation-scoped injection acknowledgement is unavailable");
        }
        writerAcknowledged = true;
      } catch {
        // Resolve from the journal below; a failed wake alone proves nothing.
      }
      let current: RuntimeOperationResult | null = null;
      try { current = await client.operationStatus(result.operationId); } catch { /* Keep the original answer unknown. */ }
      if (mismatchedReceipt(assigned, current)) return unverifiedReceipt(assigned);
      if (current && (current.receipt.status === "failed" || current.receipt.status === "rejected")) {
        result = current;
        receipt = current.receipt;
      } else if (current && (current.receipt.status === "delivered"
        || (current.receipt.status === "delivering" && writerAcknowledged))) {
        // `delivering` is returned only after executeInjection has received the
        // writer's acknowledgement; canonical read-back settles separately.
        result = current;
        receipt = current.receipt;
      } else if (current && (current.receipt.status === "pending" || current.receipt.status === "queued")) {
        try {
          current = await client.transitionOperation(result.operationId, "failed", {
            reason: LIVE_CONTEXT_NOT_ACKNOWLEDGED,
          }, { fromStatuses: ["pending", "queued"], requirePristineAdmission: true });
          result = current;
          receipt = current.receipt;
        } catch {
          try { current = await client.operationStatus(result.operationId); } catch { current = null; }
          if (current && (current.receipt.status === "failed" || current.receipt.status === "rejected")) {
            result = current;
            receipt = current.receipt;
          } else if (current && (current.receipt.status === "delivered"
            || (current.receipt.status === "delivering" && writerAcknowledged))) {
            result = current;
            receipt = current.receipt;
          } else {
            return { ok: false, structured: true, outcome: "failed",
              error: "current-turn context delivery is awaiting a writer decision", status: 503,
              operationId: result.operationId, transportUncertain: true };
          }
        }
      } else {
        return { ok: false, structured: true, outcome: "failed",
          error: "current-turn context delivery could not be confirmed", status: 503,
          operationId: result.operationId, transportUncertain: true };
      }
    }
    if (mismatchedReceipt(assigned, result)) return unverifiedReceipt(assigned);
    if (receipt.status === "rejected" || receipt.status === "failed" || receipt.status === "uncertain") {
      if (claimedReservationId && receipt.status !== "uncertain") {
        /* Off the loop; refused, the reservation stays `delivery-uncertain`
           and the drain or the sweep projects the journal's receipt. */
        const settledId = claimedReservationId;
        const { journalVerdict } = await import("./sendSettlement");
        const verdict = journalVerdict(receipt.status, receipt.reason, receipt.primaryFailure);
        await registry.deliveryWrite({ label: "delivery.settle", operationId: result.operationId },
          () => registry.recordDeliveryOutcome(settledId, "failed", receipt.reason ?? "structured host delivery failed",
            verdict?.disposition, null, verdict?.primaryFailure));
        requestMigrationProgress(registry, conversation.id, dependencies.requestMigrationTick ?? requestAccountMigrationTick);
      }
      settleRecord(progress, result.operationId, receipt.status === "uncertain" ? "uncertain" : "failed", receipt.reason || "structured host delivery failed");
      return {
        ok: false,
        structured: true,
        outcome: "failed",
        error: receipt.reason || "structured host delivery failed",
        status: 409,
        operationId: result.operationId,
        receipt,
      };
    }
    if (claimedReservationId && ["delivered", "turn-started", "steered"].includes(receipt.status)) {
      const settledId = claimedReservationId;
      await registry.deliveryWrite({ label: "delivery.settle", operationId: result.operationId },
        () => registry.recordDeliveryOutcome(settledId, "delivered"));
      requestMigrationProgress(registry, conversation.id, dependencies.requestMigrationTick ?? requestAccountMigrationTick);
      settleRecord(progress, result.operationId, "delivered", null);
    }
    /* The journal holds it now. The queue may already continue the record,
       so this answer is written only over the record this request wrote. */
    if (receipt.status === "queued" || receipt.status === "pending") {
      recordWaitUnlessContinued(progress, registry, accepted, written, {
        reason: "queued",
        nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs,
      });
    }
    // Only a newly committed pending operation owns an immediate admission
    // wake. Replays and observer kicks retain the listing failure backoff.
    if (result.replayed === false && (receipt.status === "queued" || receipt.status === "pending")) {
      const wake = kick(true, assigned.runtimeConversationId);
      if (assigned.command.kind !== "inject") void Promise.resolve(wake);
    } else void Promise.resolve(kick());
    const outcome = receipt.status === "delivering" || receipt.status === "delivered" ? receipt.status : "queued";
    return {
      ok: true,
      structured: true,
      target: recoveredHost ? null : conversation.id,
      outcome,
      operationId: result.operationId,
      receipt,
      ...(recoveredHost ? { spawned: true } : {}),
    };
  } catch (error) {
    const failure = deliveryFailure(error);
    /* Assigned inside the actuation section's callback, which control-flow narrowing does not follow. */
    const handedOver = commandResult as RuntimeOperationResult | null;
    const claimedOperation = claimedOperationId as string | null;
    if (!handedOver) {
      const code = (error as { code?: string } | null)?.code;
      if ((code === "STAGED_LAUNCH_DEADLINE" || code === LEGATUS_HANDOFF_REVOKED) && claimedOperation) {
        let journalAbsent = false;
        try { journalAbsent = await client.operationStatus(claimedOperation) === null; }
        catch { /* Keep the claim uncertain when the journal cannot prove absence. */ }
        const reservation = reservationFor(registry, claimedOperation);
        const label = code === LEGATUS_HANDOFF_REVOKED ? "delivery.owner-cutoff" : "delivery.staged-launch-cutoff";
        const ended = await registry.deliveryWrite({ label, operationId: claimedOperation }, () => {
          const current = registry.deliverySnapshotForOperation(claimedOperation).heldDeliveries[reservation?.id ?? ""];
          if (!journalAbsent || !reservation || current?.attempts !== 1
            || current.generationId !== reservation.generationId || current.state !== "delivery-uncertain") return false;
          return registry.recordDeliveryOutcome(reservation.id, "failed", failure.error, "lost");
        });
        if (ended.acquired && ended.value) {
          settleRecord(progress, claimedOperation, "failed", failure.error);
          return { ok: false, structured: true, outcome: "failed", error: failure.error,
            status: code === LEGATUS_HANDOFF_REVOKED ? 403 : 408, operationId: claimedOperation };
        }
      }
      /* Thrown before the runtime answered, after the claim: the command may
         have reached the journal, so the send stays uncertain and keeps the
         operation it was accepted with (P7). Its record says so, counts the
         attempt, and the queue is woken: nobody else would before its safety
         pass, and if the journal did admit it the queue continues the same
         record within one pass. */
      if (claimedOperation) {
        const claimedReservation = reservationFor(registry, claimedOperation);
        /* Only over the record this request wrote: a journal that admitted
           the command before its reply was lost may have been listed by the
           queue, which owns the record from then on. */
        if (claimedReservation && stillOwnsRecord(progress, claimedOperation, lastWritten)) {
          recordWait(progress, registry, claimedReservation, {
            reason: "evidence-unreadable",
            detail: `the runtime journal did not acknowledge the admission: ${failure.error}`,
            attempted: true,
            nextWakeMs: STRUCTURED_DELIVERY_TIMING.retryMs,
          });
        }
        requestDeliveryDrain(dependencies.kick ?? kickStructuredDeliveryQueue);
      }
      return claimedOperation
        ? { ...failure, operationId: claimedOperation, transportUncertain: true }
        : failure;
    }
    const receipt = handedOver.receipt;
    const definitiveFailure = receipt.status === "failed" || receipt.status === "rejected";
    return {
      ok: false,
      structured: true,
      outcome: "failed",
      error: failure.error,
      status: failure.status,
      operationId: handedOver.operationId,
      receipt,
      ...(!definitiveFailure ? { transportUncertain: true } : {}),
    };
  }
}
