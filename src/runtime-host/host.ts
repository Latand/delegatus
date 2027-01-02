import { performanceSpans } from "@/lib/performanceSpans";
import { runtimeDataCorruptionCode } from "@/lib/runtime/dataCorruption";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { canonicalNativeQueueProof, type NativeQueueCompactedProof, type NativeQueueTransition } from "@/lib/runtime/nativeQueueContracts";
import { DeploymentRevisionRefused } from "@/lib/runtime/canonicalRevision";
import { isStructuredHostKind, parseRuntimeScope, RUNTIME_RECEIPT_STATUSES, STARTUP_SESSION_VERSION_BATCH, RuntimeIdempotencyConflictError, DeploymentAdmissionClosedError, type RuntimeEvent, type RuntimeEventInput, type RuntimeOperationCommand, type RuntimeOperationReceipt, type RuntimeReceiptStatus, type RuntimeStartupOperationCursor, type RuntimeSocketRequest, type RuntimeSocketResponse, type RuntimeTransitionDetails } from "@/lib/runtime/contracts";
import { structuredHostsEnabled } from "@/lib/runtime/flags";
import { runtimeConsumerAction, RuntimeConsumerDeferredError, type RuntimeConsumerPorts } from "@/lib/runtime/consumers";

import { RuntimeJournal, RuntimeJournalAdmissionDeadlineError } from "./journal";
import type { ViewerDeploymentCoordinator } from "./deployment";
import type { McpHealthProbeAdmissions } from "./mcpHealthProbeAdmission";
import { PreserializedJson } from "./preserializedJson";
import type { RuntimeHostReadyEvidence } from "./runtimeHostStartup";

export { RuntimeHostFence } from "./runtimeHostFence";

// These engine publications have no orchestration effect in consumeRuntimeEvent.
// Keep this allowlist explicit: new kinds and terminal events retain the barrier.
const DURABLE_ENGINE_PUBLICATIONS = new Set([
  "turn-started", "delta", "item", "attention", "attention-resolved", "limits",
  "voice-transcript", "voice-chunk", "native-queue-changed",
  "voice-delivery-progress", "voice-delivery-acknowledged",
]);

/** When the operation that ran this turn was admitted, for a completion
    notice's run time (spawn-completion-notice §2). Consumer-only: the stored
    event is unchanged. */
function turnStartedAt(receipts: readonly RuntimeOperationReceipt[] | undefined, turnId: unknown): string | null {
  if (typeof turnId !== "string" || !turnId) return null;
  const receipt = receipts?.find((candidate) => candidate.turnId === turnId);
  return receipt ? receipt.admittedAt ?? receipt.at : null;
}

export class RuntimeHost {
  private recoveryScheduled = false;
  private recoveryRequested = false;
  private consumerQueue: Promise<void> = Promise.resolve();
  private readonly consumerFailures = new Map<string, number>();
  /** Events a consumer deferred (a fenced or busy state write), and the one
      timer that retries them. */
  private readonly deferredEvents = new Set<string>();
  private deferredRetry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly journal: RuntimeJournal,
    private readonly consumers?: RuntimeConsumerPorts,
    private readonly deployments?: ViewerDeploymentCoordinator,
    private readonly structuredHosts = structuredHostsEnabled(),
    private readonly signalFlowPipelineProgress?: () => void,
    private readonly mcpHealthProbeAdmissions?: McpHealthProbeAdmissions,
    private readonly runtimeHostHealth?: () => RuntimeHostReadyEvidence,
    private readonly deferredRetryMs = 5_000,
  ) {
    if (consumers && journal.isWritable()) journal.registerConsumer("orchestration", () => this.scheduleRecovery());
  }

  private scheduleRecovery(): void {
    if (!this.consumers) return;
    this.recoveryRequested = true;
    if (this.recoveryScheduled) return;
    this.recoveryScheduled = true;
    setImmediate(async () => {
      this.recoveryRequested = false;
      await this.recoverConsumersBestEffort();
      this.recoveryScheduled = false;
      if (this.recoveryRequested) this.scheduleRecovery();
    });
  }

  async recoverConsumers(): Promise<number> {
    if (!this.consumers) return 0;
    return this.consumeThrough(this.journal.publishedSeq());
  }

  // Capture the upper bound before joining the FIFO. An append during a
  // yield gets its own ordered prefix and never waits on a later effect.
  private consumeThrough(through: number): Promise<number> {
    return this.runConsumerExclusive(async () => {
      let recovered = 0;
      while (true) {
        const events = this.journal.unconsumedEvents("orchestration", 64, through);
        if (events.length === 0) return recovered;
        const pending: string[] = [];
        const flush = () => {
          if (!pending.length) return;
          this.journal.markConsumerBatch(pending, "orchestration");
          pending.length = 0;
        };
        for (const event of events) {
          try {
            await this.consume(event, { pending, flush });
          } catch (error) {
            /* A deferred event stays owed and its retry is scheduled; the
               events after it wait behind it, as they would behind a failure. */
            if (error instanceof RuntimeConsumerDeferredError) return recovered;
            throw error;
          }
          recovered += 1;
          if (!pending.length) await new Promise<void>(resolve => setImmediate(resolve));
        }
        flush();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    });
  }

  private runConsumerExclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.consumerQueue.then(work);
    this.consumerQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async consume(event: RuntimeEvent, batch?: { pending: string[]; flush(): void }): Promise<void> {
    // Recovery already read only uncheckpointed rows under the consumer FIFO.
    if (!this.consumers || (!batch && this.journal.consumerCompleted(event.eventId, "orchestration", event.seq))) return;
    const session = event.kind === "turn-ended" && event.scope.type === "session" ? this.journal.sessionState(event.scope.id) : null;
    const startedAt = event.kind === "turn-ended" ? turnStartedAt(session?.recentReceipts, event.payload.turnId) : null;
    const consumerEvent = event.kind === "turn-ended" && session
      ? { ...event, payload: {
          ...event.payload,
          ...(session.flowId && typeof event.payload.flowId !== "string" ? { flowId: session.flowId } : {}),
          ...(startedAt ? { turnStartedAt: startedAt } : {}),
        } }
      : event;
    const action = runtimeConsumerAction(consumerEvent, this.consumers);
    if (batch && !action) {
      batch.pending.push(event.eventId);
      return;
    }
    // Never hold a transaction across a port call or count a batch write
    // failure against the next effect's quarantine budget.
    batch?.flush();
    try {
      for (const projection of action ? await action() : []) {
        await this.consume(this.journal.append(projection));
      }
      this.consumerFailures.delete(event.eventId);
      this.deferredEvents.delete(event.eventId);
      this.journal.markConsumerCompleted(event.eventId, "orchestration");
    } catch (error) {
      if (error instanceof RuntimeConsumerDeferredError) {
        if (!this.deferredEvents.has(event.eventId)) {
          this.deferredEvents.add(event.eventId);
          console.error(`[runtime consumer] deferred event ${event.eventId} until its write is admitted: ${error.message}`);
        }
        this.scheduleDeferredRetry();
        throw error;
      }
      const failures = (this.consumerFailures.get(event.eventId) ?? 0) + 1;
      this.consumerFailures.set(event.eventId, failures);
      if (failures >= 3) {
        console.error(`[runtime consumer] quarantined event ${event.eventId} after ${failures} failures`);
        this.journal.markConsumerCompleted(event.eventId, "orchestration");
        this.consumerFailures.delete(event.eventId);
        this.deferredEvents.delete(event.eventId);
      }
      throw error;
    }
  }

  /** One pending retry at a time; it replays every owed event in order, so
      a deferred event lands as soon as the fence that refused it lifts. */
  private scheduleDeferredRetry(): void {
    if (this.deferredRetry) return;
    this.deferredRetry = setTimeout(() => {
      this.deferredRetry = null;
      if (this.journal.isWritable()) void this.recoverConsumersBestEffort();
    }, this.deferredRetryMs);
    this.deferredRetry.unref?.();
  }

  private async recoverConsumersBestEffort(): Promise<void> {
    try { await this.recoverConsumers(); }
    catch { console.error("[runtime consumer] recovery deferred after a consumer failure"); }
  }

  async handle(request: RuntimeSocketRequest, options: { signal?: AbortSignal } = {}): Promise<RuntimeSocketResponse> {
    try {
      if (request.method === "snapshot" && request.params?.snapshotRead !== undefined) {
        return { id: request.id, ok: true, result: new PreserializedJson(this.journal.snapshotReadJson(request.params.snapshotRead)) };
      }
      let result: unknown;
      if (request.method === "runtime-host-health") {
        if (!this.runtimeHostHealth) throw new Error("runtime-host startup evidence is unavailable");
        result = this.runtimeHostHealth();
      } else if (request.method === "files-revision") result = this.journal.filesRevision();
      else if (request.method === "snapshot" && request.params?.workspaceHeads === true) {
        const ids = request.params.summaryIds;
        if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== "string"))) throw new Error("invalid workspace sessions");
        result = { workspaceHeads: this.journal.workspaceHeads(ids) };
      } else if (request.method === "snapshot" && request.params?.workspaceIds !== undefined) {
        const ids = request.params.workspaceIds;
        if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new Error("invalid workspace sessions");
        const voice = request.params.voiceBodiesFor;
        result = this.journal.workspaceSnapshot(ids, Array.isArray(voice) ? voice.slice(0, 1) : undefined);
      } else if (request.method === "snapshot") result = new PreserializedJson(this.journal.snapshotJson(Array.isArray(request.params?.voiceBodiesFor)
        ? request.params.voiceBodiesFor.filter((id): id is string => typeof id === "string").slice(0, 1)
        : undefined));
      else if (request.method === "session-read") result = this.journal.readSession({
        conversationId: request.params?.conversationId as string | undefined,
        artifactPath: request.params?.artifactPath as string | undefined,
      });
      else if (request.method === "launch-dispatch-evidence") result = this.journal.launchDispatchEvidence(
        String(request.params?.conversationId ?? ""), String(request.params?.launchOperationId ?? ""),
        String(request.params?.messageOperationId ?? ""),
      );
      else if (request.method === "startup-session-evidence") {
        if (!this.structuredHosts) throw new Error("structured hosts are disabled");
        const ids = request.params?.conversationIds;
        if (!Array.isArray(ids) || ids.length > STARTUP_SESSION_VERSION_BATCH
          || ids.some(id => typeof id !== "string" || !id.trim() || id.length > 512)) {
          throw new Error("runtime startup session identities are invalid");
        }
        const includeEvidence = request.params?.includeEvidence;
        if (includeEvidence !== undefined && (typeof includeEvidence !== "boolean" || (includeEvidence && ids.length !== 1))) {
          throw new Error("runtime startup session evidence requires one identity");
        }
        const after = request.params?.pendingOperationsAfter as RuntimeStartupOperationCursor | undefined;
        if (after !== undefined && (!after || ids.length !== 0 || !Number.isSafeInteger(after.eventSeq)
          || after.eventSeq < 0 || !Number.isSafeInteger(after.rowId) || after.rowId < 0)) {
          throw new Error("runtime startup operation cursor is invalid");
        }
        result = this.journal.startupSessionEvidence(ids, includeEvidence === true, after);
      }
      else if (request.method === "events") result = this.journal.replay(Number(request.params?.after ?? 0));
      else if (request.method === "wait") result = await this.journal.waitForEvents(
        Number(request.params?.after ?? 0),
        Number(request.params?.timeoutMs ?? 15_000),
        options.signal,
      );
      else if (request.method === "append" || request.method === "append-session-fenced" || request.method === "operation") {
        const event = request.params?.event as RuntimeEventInput;
        const producerKey = event?.producer?.eventKey ?? event?.producerKey;
        const ownedWithdrawal = event?.producer?.kind === "viewer-command"
          && typeof producerKey === "string" && producerKey.startsWith("pipeline-withdrawal:");
        if (ownedWithdrawal && request.method !== "append-session-fenced") {
          throw new Error("an owned provider withdrawal requires a fenced session append");
        }
        if (request.method === "append-session-fenced") {
          const scope = event?.scope && parseRuntimeScope(event.scope);
          const withdrawal = ownedWithdrawal && event.kind === "pipeline.provider-continuation-cancelled"
            && scope?.type === "session" && event.payload?.conversationId === scope.id
            && /^pipeline-withdrawal:[a-f0-9]{64}:1$/.test(producerKey)
            && event.effect === undefined && event.operationId === undefined;
          const validRevision = event.expectedSessionRevision === null
            || (Number.isSafeInteger(event.expectedSessionRevision) && event.expectedSessionRevision! >= 0);
          if (scope?.type !== "session" || ((event.kind !== "session-status" || ownedWithdrawal) && !withdrawal)
            || (withdrawal && event.expectedSessionRevision === null) || !validRevision) {
            throw new Error("a fenced session append requires an authorized session event and its observed revision");
          }
        }
        const publishedBefore = this.journal.publishedSeq();
        const appended = performanceSpans.sync("runtime.commit", () => this.journal.append(event));
        const newlyPublished = appended.seq > publishedBefore;
        if (newlyPublished && appended.kind === "turn-ended") {
          try { this.signalFlowPipelineProgress?.(); }
          catch { console.error("[flow pipeline controller] committed terminal wake failed"); }
        }
        const durableEnginePublication = request.method === "append"
          && event.effect === undefined && event.operationId === undefined
          && appended.scope.type === "session"
          && isStructuredHostKind(appended.producer.kind)
          && appended.producer.eventKey?.startsWith("engine-host:") === true
          && DURABLE_ENGINE_PUBLICATIONS.has(appended.kind);
        if (durableEnginePublication) this.scheduleRecovery();
        else if (this.consumers) await this.consumeThrough(appended.seq).catch(() => {
          console.error("[runtime consumer] committed event will retry asynchronously");
          this.scheduleDeferredRetry();
        });
        result = request.method === "operation" && event.operationId
          ? { operationId: event.operationId, state: "accepted", seq: appended.seq, revision: appended.revision }
          : appended;
      } else if (request.method === "command" || request.method === "guarded-command" || request.method === "staged-launch-command") {
        const command = request.params?.command as RuntimeOperationCommand;
        const guarded = (command?.kind === "send" && command.onlyIfIdle)
          || (command?.kind === "kill" && command.onlyIfIdle && command.providerRecovery);
        if (request.method === "guarded-command" && !guarded) {
          throw new Error("guarded runtime command requires a recovery fence");
        }
        if (request.method === "staged-launch-command") {
          const deadline = request.params?.admissionDeadline;
          if (command?.kind !== "send" || !command.operationId?.startsWith("spawn_message_")
            || typeof deadline !== "number" || !Number.isSafeInteger(deadline) || deadline < 0) {
            throw new Error("staged launch command requires a first-message send and a valid admission deadline");
          }
          result = this.journal.executeOperation(command, { admissionDeadline: deadline });
        } else result = this.journal.executeOperation(command);
        this.scheduleRecovery();
      } else if (request.method === "operation-status") {
        const currentRetryLeaf = request.params?.currentRetryLeaf;
        if (currentRetryLeaf !== undefined && typeof currentRetryLeaf !== "boolean") {
          throw new Error("operation retry leaf option is invalid");
        }
        result = currentRetryLeaf
          ? this.journal.currentRetryResult(String(request.params?.operationId ?? ""))
          : this.journal.operationResult(String(request.params?.operationId ?? ""));
      } else if (request.method === "operation-delivery-action") {
        const action = request.params?.action;
        if (action !== "discard" && action !== "retry") {
          throw new Error("runtime delivery action is invalid");
        }
        result = await withViewerOperation("runtime.rpc", () => this.journal.claimDeliveryActionAsync(
          String(request.params?.operationId ?? ""),
          action,
          options.signal,
        ));
      } else if (request.method === "operation-retry") {
        if (!this.structuredHosts) throw new Error("structured hosts are disabled");
        const nextIdempotencyKey = request.params?.nextIdempotencyKey;
        if (nextIdempotencyKey !== undefined && typeof nextIdempotencyKey !== "string") {
          throw new Error("retry idempotency key is invalid");
        }
        const requireHostedConversationId = request.params?.requireHostedConversationId;
        if (requireHostedConversationId !== undefined
          && (typeof requireHostedConversationId !== "string" || !requireHostedConversationId.trim())) {
          throw new Error("retry hosted conversation is invalid");
        }
        result = this.journal.retryOperation(
          String(request.params?.operationId ?? ""),
          nextIdempotencyKey,
          typeof requireHostedConversationId === "string" ? { requireHostedConversationId } : {},
        );
      } else if (request.method === "effect-batch") {
        if (!this.structuredHosts) throw new Error("structured hosts are disabled");
        const kinds = request.params?.kinds;
        if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some((kind) => typeof kind !== "string"))) {
          throw new Error("runtime effect kinds are invalid");
        }
        const afterEventSeq = request.params?.afterEventSeq ?? 0;
        if (typeof afterEventSeq !== "number" || !Number.isSafeInteger(afterEventSeq) || afterEventSeq < 0) {
          throw new Error("runtime effect cursor is invalid");
        }
        const conversationId = request.params?.conversationId;
        if (conversationId !== undefined && (typeof conversationId !== "string" || !conversationId || conversationId.length > 512)) {
          throw new Error("runtime effect conversation is invalid");
        }
        if (request.params?.conditional === true) {
          const version = this.journal.effectPageVersion();
          result = request.params.knownVersion === version ? { version, unchanged: true }
            : { version, effects: this.journal.effectBatch(100, kinds as string[] | undefined, afterEventSeq, conversationId) };
        } else result = this.journal.effectBatch(100, kinds as string[] | undefined, afterEventSeq, conversationId);
      } else if (request.method === "producer-cursor") {
        const producerKind = request.params?.producerKind;
        const eventKeyPrefix = request.params?.eventKeyPrefix;
        if (typeof producerKind !== "string" || !producerKind || producerKind.length > 128
          || typeof eventKeyPrefix !== "string" || !eventKeyPrefix || eventKeyPrefix.length > 512) {
          throw new Error("runtime producer cursor is invalid");
        }
        result = this.journal.producerCursor(producerKind, eventKeyPrefix);
      } else if (request.method === "native-queue-read") {
        if (typeof request.params?.conversationId !== "string") throw new Error("conversationId is invalid");
        result = this.journal.nativeQueueRead(request.params.conversationId);
      } else if (request.method === "native-queue-transition") {
        if (!this.structuredHosts) throw new Error("structured hosts are disabled");
        const transition = request.params?.transition as NativeQueueTransition | undefined;
        if (!transition || !["prepared", "seat-withdrawal", "acknowledged", "deferred", "observed-queued", "withdrawn", "removed", "refused", "uncertain", "proven"].includes(transition.phase)) throw new Error("native queue transition is invalid");
        result = this.journal.nativeQueueTransition(String(request.params?.operationId ?? ""), transition);
      } else if (request.method === "native-queue-settle-compacted") {
        if (!this.structuredHosts) throw new Error("structured hosts are disabled");
        const params = request.params as Partial<NativeQueueCompactedProof> | undefined;
        const binding = params?.binding;
        const proof = canonicalNativeQueueProof(params?.proof);
        if (typeof params?.conversationId !== "string" || typeof params.entryId !== "string"
          || !binding || typeof binding !== "object" || typeof binding.threadId !== "string" || (binding.accountId !== null && typeof binding.accountId !== "string")
          || !proof) throw new Error("native queue compacted proof is invalid");
        result = this.journal.nativeQueueSettleCompacted({ conversationId: params.conversationId, entryId: params.entryId,
          binding: { threadId: binding.threadId, accountId: binding.accountId }, proof });
      } else if (request.method === "operation-transition" || request.method === "operation-transition-pristine"
        || request.method === "operation-transition-pristine-recipient" || request.method === "operation-confirm-delivery") {
        if (!this.structuredHosts) throw new Error("structured hosts are disabled");
        const status = request.params?.status;
        if (status !== "queued"
          && status !== "delivering"
          && status !== "applying"
          && status !== "delivered"
          && status !== "applied"
          && status !== "interrupted"
          && status !== "answered"
          && status !== "failed"
          /* #862: a compaction whose evidence never arrived is terminal and
             unverified, which is a different fact from a failed control. */
          && status !== "uncertain") {
          throw new Error("runtime operation transition status is invalid");
        }
        const details = request.params?.details;
        const fromStatuses = request.params?.fromStatuses;
        const requirePristineAdmission = request.method === "operation-transition-pristine"
          || request.method === "operation-transition-pristine-recipient"
          ? true : request.params?.requirePristineAdmission;
        const preserveOnWriterReplacement = request.method === "operation-transition-pristine-recipient"
          ? true : request.params?.preserveOnWriterReplacement;
        if (preserveOnWriterReplacement !== undefined && typeof preserveOnWriterReplacement !== "boolean") {
          throw new Error("runtime writer replacement fence is invalid");
        }
        const retirementClaim = request.params?.retirementClaim as import("@/lib/runtime/contracts").RuntimeRetirementClaim | undefined;
        if (retirementClaim !== undefined && (!retirementClaim || typeof retirementClaim.executorId !== "string"
          || !retirementClaim.executorId || !retirementClaim.process
          || !Number.isSafeInteger(retirementClaim.process.pid) || retirementClaim.process.pid <= 0
          || typeof retirementClaim.process.startIdentity !== "string" || !retirementClaim.process.startIdentity
          || typeof retirementClaim.process.bootEpoch !== "string" || !retirementClaim.process.bootEpoch)) {
          throw new Error("runtime retirement claim is invalid");
        }
        const awaitProjection = request.params?.awaitProjection;
        const confirmedDelivery = request.method === "operation-confirm-delivery" ? true : request.params?.confirmedDelivery;
        if (confirmedDelivery !== undefined && (typeof confirmedDelivery !== "boolean" || (confirmedDelivery && status !== "delivered"))) {
          throw new Error("runtime confirmed delivery flag is invalid");
        }
        if (awaitProjection !== undefined && typeof awaitProjection !== "boolean") {
          throw new Error("runtime operation projection retention flag is invalid");
        }
        if (fromStatuses !== undefined && (!Array.isArray(fromStatuses)
          || fromStatuses.some((candidate) => typeof candidate !== "string"
            || !RUNTIME_RECEIPT_STATUSES.includes(candidate as RuntimeReceiptStatus)))) {
          throw new Error("runtime operation transition fence is invalid");
        }
        result = await withViewerOperation("runtime.rpc", () => this.journal.transitionOperationAsync(
          String(request.params?.operationId ?? ""),
          status as Exclude<RuntimeReceiptStatus, "pending">,
          details && typeof details === "object" ? details as RuntimeTransitionDetails : {},
          {
            ...(fromStatuses ? { fromStatuses: fromStatuses as RuntimeReceiptStatus[] } : {}),
            ...(requirePristineAdmission === true ? { requirePristineAdmission: true } : {}),
            ...(preserveOnWriterReplacement === true ? { preserveOnWriterReplacement: true } : {}),
            ...(retirementClaim ? { retirementClaim } : {}),
            ...(awaitProjection === true ? { awaitProjection: true } : {}),
            ...(confirmedDelivery === true ? { confirmedDelivery: true } : {}),
          },
          options.signal,
        ));
      } else if (request.method === "operation-projection-ack") {
        if (!this.structuredHosts) throw new Error("structured hosts are disabled");
        const operationIds = request.params?.operationIds;
        if (!Array.isArray(operationIds) || operationIds.some((operationId) => typeof operationId !== "string" || !operationId)) {
          throw new Error("runtime projection acknowledgement ids are invalid");
        }
        result = await withViewerOperation("runtime.rpc", () =>
          this.journal.acknowledgeTerminalProjectionAsync(operationIds as string[], options.signal));
      } else if (request.method === "viewer-deployment-request" || request.method === "viewer-deployment-tracked" || request.method === "viewer-deployment-reconcile") {
        if (!this.deployments) throw new Error("viewer deployments are disabled");
        if (request.params?.reconcileOnly !== undefined && typeof request.params.reconcileOnly !== "boolean") throw new Error("invalid reconciliation flag");
        if (request.params?.approvedRevision !== undefined && typeof request.params.approvedRevision !== "string") throw new Error("invalid approved revision");
        if (request.method === "viewer-deployment-tracked" && typeof request.params?.trackedRevision !== "string") throw new Error("tracked revision required");
        result = await this.deployments.requestViewerDeployment({
          trackedRevision: typeof request.params?.trackedRevision === "string" ? request.params.trackedRevision : undefined,
          approvedRevision: typeof request.params?.approvedRevision === "string" ? request.params.approvedRevision : undefined,
          reconcileOnly: request.method === "viewer-deployment-reconcile" || request.params?.reconcileOnly === true,
          revision: typeof request.params?.revision === "string" ? request.params.revision : undefined,
          ref: typeof request.params?.ref === "string" ? request.params.ref : undefined,
          idempotencyKey: String(request.params?.idempotencyKey ?? ""),
        });
      } else if (request.method === "viewer-deployment-cancel") {
        if (!this.deployments) throw new Error("viewer deployments are disabled");
        result = this.deployments.cancelViewerDeployment(String(request.params?.deploymentId ?? ""));
      } else if (request.method === "viewer-deployment-list") {
        const { limit, cursor, compact } = request.params ?? {};
        if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit))) throw new Error("deployment list limit is invalid");
        if (cursor !== undefined && typeof cursor !== "string") throw new Error("deployment list cursor is invalid");
        if (compact !== undefined && typeof compact !== "boolean") throw new Error("deployment list compact option is invalid");
        result = this.journal.listViewerDeployments({ limit, cursor, compact });
      } else if (request.method === "viewer-deployment-find") {
        if (!this.deployments) throw new Error("viewer deployments are disabled");
        const idempotencyKey = request.params?.idempotencyKey;
        if (typeof idempotencyKey !== "string" || !idempotencyKey || idempotencyKey.length > 200 || /[\r\n]/.test(idempotencyKey)) {
          throw new Error("deployment idempotencyKey is invalid");
        }
        result = await this.deployments.findViewerDeploymentByIdempotencyKey(idempotencyKey);
      } else if (request.method === "viewer-deployment-read") {
        if (!this.deployments) throw new Error("viewer deployments are disabled");
        result = this.deployments.readViewerDeployment(String(request.params?.deploymentId ?? ""));
      } else if (request.method === "mcp-health-probe-admission") {
        result = this.mcpHealthProbeAdmissions?.consume(request.params?.capability) ?? false;
      } else throw new Error("runtime request method is unsupported");
      return { id: request.id, ok: true, result };
    } catch (error) {
      const code = error instanceof RuntimeIdempotencyConflictError || error instanceof DeploymentAdmissionClosedError || error instanceof DeploymentRevisionRefused
        || error instanceof RuntimeJournalAdmissionDeadlineError ? error.code : runtimeDataCorruptionCode(error);
      return {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : "runtime request failed",
        ...(code ? { code } : {}),
      };
    }
  }
}
