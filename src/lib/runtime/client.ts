import { MeasuredCache } from "@/lib/cacheTelemetry";
import { performanceSpans } from "@/lib/performanceSpans";
import type { NativeQueueCompactedProof, NativeQueueCompactedSettlement, NativeQueueRecord, NativeQueueTransition } from "./nativeQueueContracts";
import { StringDecoder } from "node:string_decoder";
import { acquireRuntimeConnection, type RuntimeConnectionLease } from "./connectionPool";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import fs from "node:fs";
import { isNamedPipePath } from "./localEndpoint";
import { parseViewerDeploymentListCursor, viewerDeploymentListLimit, viewerDeploymentPage,
  type ViewerDeploymentList, type ViewerDeploymentListOptions, type RuntimeStartupSessionEvidence, type RuntimeStartupOperationCursor } from "./contracts";


import type { SessionHead, RuntimeDeliveryAction, RuntimeDeliveryActionClaim, RuntimeEventInput, RuntimeOperationCommand, RuntimeOperationResult, RuntimePendingEffect, RuntimeReceiptStatus, RuntimeReplay, RuntimeRetryOptions, RuntimeSession, RuntimeSessionRead, RuntimeSnapshot, RuntimeSocketRequest, RuntimeSocketResponse, RuntimeTransitionDetails, RuntimeTransitionOptions, ViewerDeploymentReceipt, ViewerDeploymentRequest, ViewerDeploymentStatus } from "./contracts";
import { RUNTIME_RPC_DEADLINE_MS, RUNTIME_SNAPSHOT_DEADLINE_MS, VIEWER_DEPLOYMENT_DEADLINE_MS } from "./deadlines";
import { runtimeHostSocket } from "./flags";
import { recordBlockingWait } from "@/lib/blockingWaits";
import { parseSnapshotReadRequest, projectSnapshotRead, type RuntimeSnapshotReadKind, type RuntimeSnapshotReads } from "./snapshotReads";

// The snapshot frame carries every hosted session, and a hosted session keeps
// its liveTurn text until its host dies — idle hosts never retire (#747), so
// the frame grows with every finished turn. On 2026-08-24 it crossed 16 MiB
// (551 sessions, 357 with liveTurn) and every viewer→runtime call failed as
// "unavailable": no spawn, kill, or archive could run and the deploy probe
// failed (#1145). The bound stays a last-resort guard against a runaway host;
// the durable fix is a bounded snapshot on the journal side.
const MAX_RESPONSE_FRAME_BYTES = 64 * 1024 * 1024;
const RUNTIME_HOST_REQUEST_SAMPLE_LIMIT = 256;

export interface RuntimeHostRequestHealth {
  samples: number;
  p95Ms: number;
  maxMs: number;
  timeouts: number;
  windowSize: number;
}

type RuntimeHostRequestSample = { elapsedMs: number; timeout: boolean };
const runtimeHostRequestSamples: RuntimeHostRequestSample[] = [];

function recordRuntimeHostRequest(
  method: RuntimeSocketRequest["method"],
  elapsedMs: number,
  timeout: boolean,
): void {
  /* `wait` deliberately holds a long poll for up to 30 seconds. Including its
     normal residence time would make this pressure signal permanently slow. */
  if (method === "wait") return;
  runtimeHostRequestSamples.push({ elapsedMs: Math.max(0, Math.round(elapsedMs)), timeout });
  if (runtimeHostRequestSamples.length > RUNTIME_HOST_REQUEST_SAMPLE_LIMIT) {
    runtimeHostRequestSamples.splice(0, runtimeHostRequestSamples.length - RUNTIME_HOST_REQUEST_SAMPLE_LIMIT);
  }
}

/** Numeric-only, process-local latency evidence for the most recent Viewer to
    runtime-host socket calls. Request parameters and response data never enter
    this window. */
export function runtimeHostRequestHealth(): RuntimeHostRequestHealth {
  const elapsed = runtimeHostRequestSamples.map((sample) => sample.elapsedMs).toSorted((left, right) => left - right);
  return {
    samples: elapsed.length,
    p95Ms: elapsed.length ? elapsed[Math.max(0, Math.ceil(elapsed.length * 0.95) - 1)]! : 0,
    maxMs: elapsed.at(-1) ?? 0,
    timeouts: runtimeHostRequestSamples.filter((sample) => sample.timeout).length,
    windowSize: RUNTIME_HOST_REQUEST_SAMPLE_LIMIT,
  };
}

/** Every runtime-host call this process made since it started, `wait`
    included: the latency window above keeps only the newest calls, and a
    timeout it let go is still a timeout. */
export interface RuntimeHostRequestTotals {
  requests: number;
  /** Calls that reached their deadline without an answer. */
  timeouts: number;
  /** Calls the socket failed otherwise: unavailable, garbled or oversized. */
  failures: number;
  /** The slowest answered or timed-out call outside `wait`'s long poll. */
  maxMs: number;
}

const runtimeHostRequestTotalsSoFar: RuntimeHostRequestTotals = { requests: 0, timeouts: 0, failures: 0, maxMs: 0 };

export function runtimeHostRequestTotals(): RuntimeHostRequestTotals {
  return { ...runtimeHostRequestTotalsSoFar };
}

/** Tests only: isolates route and percentile assertions from earlier calls in
    the same Bun process. */
export function resetRuntimeHostRequestHealthForTests(): void {
  runtimeHostRequestSamples.length = 0;
  Object.assign(runtimeHostRequestTotalsSoFar, { requests: 0, timeouts: 0, failures: 0, maxMs: 0 });
}

// A Next route and the controller can load distinct copies of this class.
// Weak membership proves client-originated errors across those module copies
// without retaining failed calls or accepting an ordinary lookalike Error.
const errorOwner = process as typeof process & { __delegatusRuntimeHostErrors?: WeakSet<Error> };
const runtimeHostErrors = errorOwner.__delegatusRuntimeHostErrors ??= new WeakSet<Error>();

export class RuntimeHostUnavailableError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    runtimeHostErrors.add(this);
  }
}

const TRANSPORT_FAILURE_MESSAGES = new Set([
  "runtime host request timed out",
  "runtime host is unavailable",
  "runtime host response exceeds limit",
  "runtime host returned invalid JSON",
  "runtime host response id mismatch",
]);

/** True only for socket-level failures the client itself produced, where the
    request may or may not have reached the journal. Idempotent commands are
    safe to replay against these; deterministic server rejections are not. */
export function isRuntimeHostTransportFailure(error: unknown): boolean {
  if (!(error instanceof RuntimeHostUnavailableError)
    && !(typeof error === "object" && error !== null && runtimeHostErrors.has(error as Error))) return false;
  const failure = error as RuntimeHostUnavailableError;
  return failure.code === undefined && TRANSPORT_FAILURE_MESSAGES.has(failure.message);
}

export type RuntimeEffectPage = { version: string; unchanged: true } | { version?: string; effects: RuntimePendingEffect[] };

export interface RuntimeReadOptions { timeoutMs?: number; signal?: AbortSignal }
export interface RuntimeWriteOptions extends RuntimeReadOptions { authorizeBeforeWrite?: () => void }

/** Read cancellation never changes mutation transport semantics. All issued
    reads close their socket before the release's startup barrier can settle. */
export function withRuntimeRecoveryReads(client: RuntimeHostClient, signal: AbortSignal): RuntimeHostClient {
  return new Proxy(client, {
    get(target, property) {
      if (property === "snapshot") return (_signal?: AbortSignal, options?: { timeoutMs?: number; voiceBodiesFor?: string[] }) =>
        target.snapshot(signal, options);
      if (property === "readSession" && target.readSession) return (identity: RuntimeSessionRead, options?: RuntimeReadOptions) =>
        target.readSession!(identity, { ...options, signal });
      if (property === "startupSessionEvidence" && target.startupSessionEvidence) {
        return (ids: readonly string[], options?: RuntimeReadOptions & { includeEvidence?: boolean; pendingOperationsAfter?: RuntimeStartupOperationCursor }) =>
          target.startupSessionEvidence!(ids, { ...options, signal });
      }
      if (property === "operationStatus") return (id: string, options?: { currentRetryLeaf?: boolean }) =>
        target.operationStatus(id, { ...options, signal });
      if (property === "effectPage" && target.effectPage) return (kinds: readonly string[] | undefined, after: number, knownVersion?: string) => target.effectPage!(kinds, after, knownVersion, { signal });
      if (property === "effectBatch") return (kinds?: readonly string[], after?: number, options?: RuntimeReadOptions & { conversationId?: string }) => target.effectBatch(kinds, after, { ...options, signal });
      if (property === "readSnapshot" && target.readSnapshot) return (kind: RuntimeSnapshotReadKind, ids?: readonly string[]) => target.readSnapshot!(kind, ids, signal);
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export interface RuntimeHostClient {
  readSnapshot?<K extends RuntimeSnapshotReadKind>(kind: K, conversationIds?: readonly string[], signal?: AbortSignal): Promise<RuntimeSnapshotReads[K]>;
  /** Stable listener identity; reconnecting to the same socket preserves it. */
  startupGeneration?(): Promise<string | null>;
  /** Recheck the listener at a synchronous registry writer boundary. */
  startupListenerIdentity?(): string | null;
  nativeQueueRead?(conversationId: string): Promise<NativeQueueRecord[]>;
  nativeQueueTransition?(operationId: string, transition: NativeQueueTransition): Promise<RuntimeOperationResult>;
  /** Canonical proof for an entry whose add operation was compacted (#1664).
      Answers the settled entry; there is no operation receipt to answer. */
  nativeQueueSettleCompacted?(request: NativeQueueCompactedProof): Promise<NativeQueueCompactedSettlement>;
  readSession?(identity: RuntimeSessionRead, options?: RuntimeReadOptions): Promise<RuntimeSession | null>;
  launchDispatchEvidence?(conversationId: string, launchOperationId: string, messageOperationId: string, options?: RuntimeReadOptions): Promise<{
    snapshotSeq: number; retentionFloorSeq: number; admissionSeq: number | null; admissionProducerKind: string | null;
    admissionProducerKey: string | null; messageSeen: boolean; nativeTurnSeen: boolean; sessionPresent: boolean;
    sessionHost: string | null; complete: boolean;
  }>;
  startupSessionEvidence?(ids: readonly string[], options?: RuntimeReadOptions & { includeEvidence?: boolean; pendingOperationsAfter?: RuntimeStartupOperationCursor }): Promise<RuntimeStartupSessionEvidence | null>;
  filesRevision?(): Promise<number>;
  snapshot(signal?: AbortSignal, options?: { workspaceIds?: string[]; voiceBodiesFor?: string[]; timeoutMs?: number }): Promise<RuntimeSnapshot>;
  /** The same snapshot as the UTF-8 JSON the host encoded, for a caller that
      only forwards it. Optional: a client without it answers `snapshot`. */
  snapshotBytes?(signal?: AbortSignal, options?: { voiceBodiesFor?: string[]; timeoutMs?: number }): Promise<Uint8Array>;
  workspaceHeads?(signal: AbortSignal): Promise<{ snapshotSeq: number; sessions: SessionHead[] }>;
  sessionEventPositions?(heads: SessionHead[], count: number, signal: AbortSignal): Promise<number[]>;
  events(after: number, signal?: AbortSignal): Promise<RuntimeReplay>;
  waitEvents(after: number, timeoutMs?: number, signal?: AbortSignal): Promise<RuntimeReplay>;
  append(event: RuntimeEventInput, authorize: () => void): Promise<unknown>;
  append(event: RuntimeEventInput): Promise<unknown>;
  /** The RPC itself requires the host's transactional session revision fence.
      An incumbent without that method refuses it; callers never retry append. */
  appendSessionFenced?(event: RuntimeEventInput & { expectedSessionRevision: number | null }, options?: RuntimeReadOptions): Promise<unknown>;
  operation(event: RuntimeEventInput): Promise<unknown>;
  command(command: RuntimeOperationCommand, authorizeBeforeWrite?: () => void, admissionDeadline?: number): Promise<RuntimeOperationResult>;
  operationStatus(operationId: string, options?: RuntimeReadOptions & { currentRetryLeaf?: boolean }): Promise<RuntimeOperationResult | null>;
  claimDeliveryAction(operationId: string, action: RuntimeDeliveryAction): Promise<RuntimeDeliveryActionClaim>;
  retryOperation(operationId: string, nextIdempotencyKey?: string, options?: RuntimeRetryOptions): Promise<RuntimeOperationResult>;
  producerCursor(producerKind: string, eventKeyPrefix: string, options?: RuntimeReadOptions): Promise<number>;
  effectPage?(kinds: readonly string[] | undefined, afterEventSeq: number, knownVersion?: string, options?: RuntimeReadOptions): Promise<RuntimeEffectPage>;
  effectBatch(kinds?: readonly string[], afterEventSeq?: number, options?: RuntimeReadOptions & { conversationId?: string }): Promise<RuntimePendingEffect[]>;
  transitionOperation(
    operationId: string,
    status: Exclude<RuntimeReceiptStatus, "pending">,
    details?: RuntimeTransitionDetails,
    options?: RuntimeTransitionOptions & RuntimeWriteOptions,
  ): Promise<RuntimeOperationResult>;
  /** Releases the retention a terminal transition took out under
      `awaitProjection` (#1612), once its outcome is in the durable delivery
      record. Optional because a runtime host from before it answers
      "unsupported": the receipt then expires on the ordinary compaction
      cadence, which is exactly the behaviour that predates this method. */
  acknowledgeTerminalProjection?(operationIds: readonly string[], authorize?: () => void): Promise<number>;
  requestViewerDeployment(request: ViewerDeploymentRequest, authorize?: () => void): Promise<ViewerDeploymentReceipt>;
  cancelViewerDeployment?(deploymentId: string): Promise<ViewerDeploymentStatus | null>;
  readViewerDeployment(deploymentId: string): Promise<ViewerDeploymentStatus | null>;
  listViewerDeployments?(options?: ViewerDeploymentListOptions): Promise<ViewerDeploymentList>;
  findViewerDeploymentByIdempotencyKey?(idempotencyKey: string): Promise<ViewerDeploymentStatus | null>;
  admitMcpHealthProbe?(capability: string): Promise<boolean>;
  /** The host's own startup evidence: its PID and the generation (image and
      revision) it booted from. Read by the Update surface (#2007). */
  runtimeHostHealth?(): Promise<RuntimeHostHealth>;
}

export interface RuntimeHostHealth {
  pid: number;
  startIdentity: string;
  hostEpoch: number;
  generation?: { image?: string; revision?: string; container?: string };
}

type DeploymentListCapability = { generation: string; supported?: boolean; probe?: Promise<void> };
// Route handlers create fresh clients. Share only capability evidence, never data.
const deploymentListCapabilities = new MeasuredCache<string, DeploymentListCapability>("deployment-capabilities", "runtime/client");

export class UnixRuntimeHostClient implements RuntimeHostClient {
  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = RUNTIME_RPC_DEADLINE_MS,
    private readonly deploymentTimeoutMs = VIEWER_DEPLOYMENT_DEADLINE_MS,
    private readonly snapshotTimeoutMs = RUNTIME_SNAPSHOT_DEADLINE_MS,
  ) {}

  nativeQueueRead(conversationId: string): Promise<NativeQueueRecord[]> {
    return this.call("native-queue-read", { conversationId }) as Promise<NativeQueueRecord[]>;
  }
  nativeQueueTransition(operationId: string, transition: NativeQueueTransition): Promise<RuntimeOperationResult> {
    return this.call("native-queue-transition", { operationId, transition }) as Promise<RuntimeOperationResult>;
  }
  nativeQueueSettleCompacted(request: NativeQueueCompactedProof): Promise<NativeQueueCompactedSettlement> {
    return this.call("native-queue-settle-compacted", { ...request }) as Promise<NativeQueueCompactedSettlement>;
  }
  readSession(identity: RuntimeSessionRead, options?: RuntimeReadOptions): Promise<RuntimeSession | null> {
    // Startup can wait for a slow host without changing interactive deadlines
    // or sending the caller's transport policy over the wire.
    return this.call("session-read", { ...identity }, options?.timeoutMs ?? this.timeoutMs, options?.signal) as Promise<RuntimeSession | null>;
  }
  launchDispatchEvidence(conversationId: string, launchOperationId: string, messageOperationId: string, options?: RuntimeReadOptions) {
    return this.call("launch-dispatch-evidence", { conversationId, launchOperationId, messageOperationId },
      options?.timeoutMs ?? this.timeoutMs, options?.signal) as ReturnType<NonNullable<RuntimeHostClient["launchDispatchEvidence"]>>;
  }
  async startupSessionEvidence(conversationIds: readonly string[], options: RuntimeReadOptions & { includeEvidence?: boolean; pendingOperationsAfter?: RuntimeStartupOperationCursor } = {}): Promise<RuntimeStartupSessionEvidence | null> {
    let result: Partial<RuntimeStartupSessionEvidence> | null;
    try {
      result = await this.call("startup-session-evidence", { conversationIds, includeEvidence: options.includeEvidence, pendingOperationsAfter: options.pendingOperationsAfter }, options.timeoutMs ?? this.timeoutMs,
        options.signal) as Partial<RuntimeStartupSessionEvidence> | null;
    } catch (error) {
      if (!(error instanceof RuntimeHostUnavailableError) || error.message !== "runtime request method is unsupported") throw error;
      return null;
    }
    if (!result || typeof result.generation !== "string" || !result.generation || typeof result.version !== "string"
      || !result.version || typeof result.effectsVersion !== "string" || !result.effectsVersion || !Array.isArray(result.sessions) || result.sessions.length !== conversationIds.length
      || result.sessions.some(seq => seq !== null && (!Number.isSafeInteger(seq) || seq < 0))
      || (result.pendingOperations !== undefined && (!Array.isArray(result.pendingOperations)
        || result.pendingOperations.length > 100
        || result.pendingOperations.some(receipt => !receipt || typeof receipt.operationId !== "string"
          || typeof receipt.conversationId !== "string")))
      || (result.pendingOperationsNext !== undefined && (!result.pendingOperationsNext
        || !Number.isSafeInteger(result.pendingOperationsNext.eventSeq) || result.pendingOperationsNext.eventSeq < 0
        || !Number.isSafeInteger(result.pendingOperationsNext.rowId) || result.pendingOperationsNext.rowId < 1))
      || (options.includeEvidence && (result.sessions[0] === null ? result.evidence !== null
        : !result.evidence || result.evidence.conversationId !== conversationIds[0] || !Array.isArray(result.evidence.recentReceipts)))) {
      throw new RuntimeHostUnavailableError("runtime host returned invalid startup session evidence");
    }
    return { generation: result.generation, version: result.version, effectsVersion: result.effectsVersion,
      sessions: result.sessions, evidence: result.evidence,
      pendingOperations: result.pendingOperations, pendingOperationsNext: result.pendingOperationsNext };
  }

  async filesRevision(): Promise<number> {
    try {
      const revision = await this.call("files-revision");
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
        throw new RuntimeHostUnavailableError("runtime host returned invalid files revision");
      }
      return revision;
    }
    catch (error) {
      // A previous host has no scalar method. A timeout or any other refusal
      // remains a refusal; it never starts another population request.
      if (!(error instanceof RuntimeHostUnavailableError) || error.message !== "runtime request method is unsupported") throw error;
      return (await this.snapshot(undefined, { voiceBodiesFor: [] })).filesRevision;
    }
  }
  snapshot(signal?: AbortSignal, options?: { workspaceIds?: string[]; voiceBodiesFor?: string[]; timeoutMs?: number }): Promise<RuntimeSnapshot> {
    // The deadline belongs to this caller, never to the wire protocol.
    const params = options?.workspaceIds || options?.voiceBodiesFor
      ? { workspaceIds: options.workspaceIds, voiceBodiesFor: options.voiceBodiesFor } : undefined;
    return this.call("snapshot", params, options?.timeoutMs ?? this.snapshotTimeoutMs, signal) as Promise<RuntimeSnapshot>;
  }
  snapshotBytes(signal?: AbortSignal, options?: { voiceBodiesFor?: string[]; timeoutMs?: number }): Promise<Uint8Array> {
    const params = options?.voiceBodiesFor ? { voiceBodiesFor: options.voiceBodiesFor } : undefined;
    return this.call("snapshot", params, options?.timeoutMs ?? this.snapshotTimeoutMs, signal, true) as Promise<Uint8Array>;
  }
  async workspaceHeads(signal: AbortSignal) {
    const result = await this.call("snapshot", { workspaceHeads: true }, this.snapshotTimeoutMs, signal);
    if (!result || typeof result !== "object" || !("workspaceHeads" in result)) throw new Error("workspace snapshot unavailable");
    return result.workspaceHeads as { snapshotSeq: number; sessions: SessionHead[] };
  }
  async sessionEventPositions(heads: SessionHead[], count: number, signal: AbortSignal): Promise<number[]> {
    let result: unknown;
    try {
      result = await this.call("session-event-positions", { heads, count }, this.timeoutMs, signal);
    } catch (error) {
      // During succession an older host can only rejoin through a snapshot.
      if (error instanceof RuntimeHostUnavailableError && error.message === "runtime request method is unsupported") return [];
      throw error;
    }
    if (!Array.isArray(result) || result.length > count || result.some(seq => !Number.isSafeInteger(seq) || seq < 1)) {
      throw new RuntimeHostUnavailableError("runtime session positions are invalid");
    }
    return result;
  }
  events(after: number, signal?: AbortSignal): Promise<RuntimeReplay> { return this.call("events", { after }, this.timeoutMs, signal) as Promise<RuntimeReplay>; }
  waitEvents(after: number, timeoutMs = 15_000, signal?: AbortSignal): Promise<RuntimeReplay> { return this.call("wait", { after, timeoutMs }, timeoutMs + 1_000, signal) as Promise<RuntimeReplay>; }
  append(event: RuntimeEventInput, authorize?: () => void): Promise<unknown> {
    return this.call("append", { event }, this.timeoutMs, undefined, false, authorize);
  }
  appendSessionFenced(event: RuntimeEventInput & { expectedSessionRevision: number | null }, options: RuntimeReadOptions = {}): Promise<unknown> {
    return this.call("append-session-fenced", { event }, options.timeoutMs ?? this.timeoutMs, options.signal);
  }
  operation(event: RuntimeEventInput): Promise<unknown> { return this.call("operation", { event }); }
  command(command: RuntimeOperationCommand, authorizeBeforeWrite?: () => void, admissionDeadline?: number): Promise<RuntimeOperationResult> {
    // Older hosts silently discard new command fields. A separate wire method
    // makes them refuse staged publication if they cannot enforce its cutoff.
    const guarded = command.kind === "send" && command.onlyIfIdle
      || command.kind === "kill" && command.providerRecovery;
    if (admissionDeadline !== undefined) {
      if (command.kind !== "send" || !command.operationId?.startsWith("spawn_message_")
        || !Number.isSafeInteger(admissionDeadline) || admissionDeadline < 0) {
        throw new Error("staged launch command requires a first-message send and a valid admission deadline");
      }
      return this.call("staged-launch-command", { command, admissionDeadline }, this.timeoutMs, undefined, false, authorizeBeforeWrite) as Promise<RuntimeOperationResult>;
    }
    return this.call(guarded ? "guarded-command" : "command", { command }, this.timeoutMs, undefined, false, authorizeBeforeWrite) as Promise<RuntimeOperationResult>;
  }
  operationStatus(operationId: string, options: RuntimeReadOptions & { currentRetryLeaf?: boolean } = {}): Promise<RuntimeOperationResult | null> {
    return this.call("operation-status", {
      operationId,
      ...(options.currentRetryLeaf ? { currentRetryLeaf: true } : {}),
    }, options.timeoutMs ?? this.timeoutMs, options.signal) as Promise<RuntimeOperationResult | null>;
  }
  claimDeliveryAction(operationId: string, action: RuntimeDeliveryAction): Promise<RuntimeDeliveryActionClaim> {
    return this.call("operation-delivery-action", { operationId, action }) as Promise<RuntimeDeliveryActionClaim>;
  }
  retryOperation(operationId: string, nextIdempotencyKey?: string, options: RuntimeRetryOptions = {}): Promise<RuntimeOperationResult> {
    return this.call("operation-retry", {
      operationId,
      ...(nextIdempotencyKey !== undefined ? { nextIdempotencyKey } : {}),
      ...(options.requireHostedConversationId !== undefined
        ? { requireHostedConversationId: options.requireHostedConversationId }
        : {}),
    }) as Promise<RuntimeOperationResult>;
  }
  producerCursor(producerKind: string, eventKeyPrefix: string, options: RuntimeReadOptions = {}): Promise<number> {
    return this.call("producer-cursor", { producerKind, eventKeyPrefix }, options.timeoutMs ?? this.timeoutMs, options.signal) as Promise<number>;
  }
  async effectPage(kinds: readonly string[] | undefined, afterEventSeq: number, knownVersion?: string, options: RuntimeReadOptions = {}): Promise<RuntimeEffectPage> {
    const result = await this.call("effect-batch", { kinds, afterEventSeq, conditional: true, knownVersion }, options.timeoutMs ?? this.timeoutMs, options.signal);
    // An incumbent listener ignores the optional fields and returns its array.
    if (Array.isArray(result)) return { effects: result };
    const page = result as RuntimeEffectPage | null;
    if (!page || typeof page !== "object" || typeof page.version !== "string"
      || (!("unchanged" in page && page.unchanged === true) && !("effects" in page && Array.isArray(page.effects)))) {
      throw new RuntimeHostUnavailableError("runtime host returned invalid effect page");
    }
    return page;
  }
  effectBatch(kinds?: readonly string[], afterEventSeq = 0, options: RuntimeReadOptions & { conversationId?: string } = {}): Promise<RuntimePendingEffect[]> {
    const params = {
      ...(kinds ? { kinds: [...kinds] } : {}),
      ...(afterEventSeq !== 0 ? { afterEventSeq } : {}),
      ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
    };
    return this.call("effect-batch", Object.keys(params).length > 0 ? params : undefined, options.timeoutMs ?? this.timeoutMs, options.signal) as Promise<RuntimePendingEffect[]>;
  }
  transitionOperation(
    operationId: string,
    status: Exclude<RuntimeReceiptStatus, "pending">,
    details?: RuntimeTransitionDetails,
    options: RuntimeTransitionOptions & RuntimeWriteOptions = {},
  ): Promise<RuntimeOperationResult> {
    return this.call(options.confirmedDelivery ? "operation-confirm-delivery"
      : options.preserveOnWriterReplacement ? "operation-transition-pristine-recipient"
        : options.requirePristineAdmission ? "operation-transition-pristine" : "operation-transition", {
      operationId,
      status,
      ...(details ? { details } : {}),
      ...(options.fromStatuses ? { fromStatuses: [...options.fromStatuses] } : {}),
      ...(options.requirePristineAdmission ? { requirePristineAdmission: true } : {}),
      ...(options.preserveOnWriterReplacement ? { preserveOnWriterReplacement: true } : {}),
      ...(options.retirementClaim ? { retirementClaim: options.retirementClaim } : {}),
      ...(options.awaitProjection ? { awaitProjection: true } : {}),
      ...(options.confirmedDelivery ? { confirmedDelivery: true } : {}),
    }, options.timeoutMs ?? this.timeoutMs, options.signal, false, options.authorizeBeforeWrite) as Promise<RuntimeOperationResult>;
  }
  acknowledgeTerminalProjection(operationIds: readonly string[], authorize?: () => void): Promise<number> {
    return this.call("operation-projection-ack", { operationIds: [...operationIds] }, this.timeoutMs, undefined, false, authorize) as Promise<number>;
  }
  requestViewerDeployment(request: ViewerDeploymentRequest, authorize?: () => void): Promise<ViewerDeploymentReceipt> {
    const method = request.reconcileOnly ? "viewer-deployment-reconcile"
      : request.trackedRevision !== undefined ? "viewer-deployment-tracked" : "viewer-deployment-request";
    return this.call(method, request as unknown as Record<string, unknown>, this.deploymentTimeoutMs, undefined, false, authorize) as Promise<ViewerDeploymentReceipt>;
  }
  cancelViewerDeployment(deploymentId: string): Promise<ViewerDeploymentStatus | null> { return this.call("viewer-deployment-cancel", { deploymentId }) as Promise<ViewerDeploymentStatus | null>; }
  readViewerDeployment(deploymentId: string): Promise<ViewerDeploymentStatus | null> { return this.call("viewer-deployment-read", { deploymentId }) as Promise<ViewerDeploymentStatus | null>; }
  findViewerDeploymentByIdempotencyKey(idempotencyKey: string): Promise<ViewerDeploymentStatus | null> {
    return this.call("viewer-deployment-find", { idempotencyKey }, this.deploymentTimeoutMs) as Promise<ViewerDeploymentStatus | null>;
  }
  runtimeHostHealth(): Promise<RuntimeHostHealth> { return this.call("runtime-host-health") as Promise<RuntimeHostHealth>; }
  async readSnapshot<K extends RuntimeSnapshotReadKind>(kind: K, conversationIds?: readonly string[], signal?: AbortSignal): Promise<RuntimeSnapshotReads[K]> {
    const snapshotRead = parseSnapshotReadRequest({ version: 1, kind, ...(conversationIds ? { conversationIds } : {}) });
    const result = await this.call("snapshot", { snapshotRead, voiceBodiesFor: [] }, this.snapshotTimeoutMs, signal);
    return projectSnapshotRead(result, kind, conversationIds);
  }
  startupGeneration(): Promise<string | null> { return this.deploymentListGeneration(); }
  startupListenerIdentity(): string | null {
    try {
      const stat = fs.statSync(this.socketPath, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
    } catch { return null; }
  }
  private async deploymentListGeneration(): Promise<string | null> {
    const listener = this.startupListenerIdentity();
    if (listener || !isNamedPipePath(this.socketPath)) return listener;
    // Named pipes have no filesystem inode. Use the existing host identity RPC.
    const health = await this.call("runtime-host-health") as { pid: number; startIdentity: string; hostEpoch: number };
    return JSON.stringify([health.pid, health.startIdentity, health.hostEpoch]);
  }

  async listViewerDeployments(options: ViewerDeploymentListOptions = {}): Promise<ViewerDeploymentList> {
    const limit = viewerDeploymentListLimit(options.limit);
    const cursor = parseViewerDeploymentListCursor(options.cursor);
    const generation = await this.deploymentListGeneration();
    let capability = deploymentListCapabilities.get(this.socketPath);
    if (!generation || capability?.generation !== generation) {
      capability = { generation: generation ?? "unknown" };
      if (generation) {
        if (deploymentListCapabilities.size >= 32) deploymentListCapabilities.delete(deploymentListCapabilities.keys().next().value!);
        deploymentListCapabilities.set(this.socketPath, capability);
      }
    }
    if (capability.probe) await capability.probe;
    if (capability.supported !== false) {
      let finishProbe: (() => void) | undefined;
      if (capability.supported === undefined) capability.probe = new Promise<void>(resolve => { finishProbe = resolve; });
      try {
        const result = await this.call("viewer-deployment-list", { ...options, limit }) as ViewerDeploymentList;
        capability.supported = true;
        return result;
      } catch (error) {
        // Timeouts, malformed replies and domain refusals retain their meaning.
        if (!(error instanceof RuntimeHostUnavailableError) || error.message !== "runtime request method is unsupported") throw error;
        capability.supported = false;
      } finally {
        finishProbe?.();
        capability.probe = undefined;
      }
    }
    // A new-host cursor can name history the old snapshot never retained.
    // Refuse that continuation instead of falsely reporting complete history.
    if (cursor && !cursor[2]) throw new RuntimeHostUnavailableError("deployment list cursor requires the current host; restart the list after hand-over");
    return { ...viewerDeploymentPage((await this.snapshot()).deployments, limit, cursor, options.compact === true, true), legacySnapshot: true };
  }

  admitMcpHealthProbe(capability: string): Promise<boolean> { return this.call("mcp-health-probe-admission", { capability }) as Promise<boolean>; }

  /** `encoded` resolves the result as the bytes of its JSON inside the frame,
      never decoded. The host splices its cached snapshot into the frame
      verbatim, megabytes of it. Decoding that to a string, parsing it, and
      having a route stringify and encode it again was five passes over the
      frame on the request thread, per request. */
  private call(method: RuntimeSocketRequest["method"], params?: Record<string, unknown>, timeoutMs = this.timeoutMs, signal?: AbortSignal, encoded = false, authorize?: () => void): Promise<unknown> {
    return withViewerOperation("runtime.rpc", () => new Promise((resolve, reject) => {
      const request: RuntimeSocketRequest = { id: crypto.randomUUID(), method, keepAlive: true, ...(params ? { params } : {}) };
      performanceSpans.request(request.id, method, timeoutMs);
      performanceSpans.event("rpc.dispatch", request.id);
      const admission = new AbortController();
      let lease: RuntimeConnectionLease | undefined;
      let reusable = false;
      const decoder = new StringDecoder("utf8");
      const chunks: Buffer[] = [];
      const startedAt = performance.now();
      let frame = "";
      let frameBytes = 0;
      let firstByteAt: number | null = null;
      let settled = false;
      const timer = setTimeout(() => {
        const elapsedMs = performance.now() - startedAt;
        performanceSpans.event("rpc.deadline", request.id, 0, true);
        console.error(`[runtime host] request timed out method=${method} elapsedMs=${Math.max(0, Math.round(elapsedMs))}`);
        finish(new RuntimeHostUnavailableError("runtime host request timed out"), undefined, true, elapsedMs);
      }, timeoutMs);
      const finish = (error?: Error, result?: unknown, timeout = false, elapsedMs = performance.now() - startedAt, cancelled = false) => {
        if (settled) return;
        settled = true;
        performanceSpans.event("rpc.finish", request.id, frameBytes, Boolean(error));
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        admission.abort();
        if (lease) {
          lease.socket.removeListener("data", onData);
          lease.socket.removeListener("error", onError);
          lease.socket.removeListener("end", onError);
          lease.socket.removeListener("close", onError);
          lease.socket.removeListener("connect", send);
          lease.release(reusable);
        }
        recordRuntimeHostRequest(method, elapsedMs, timeout);
        if (!cancelled) {
          runtimeHostRequestTotalsSoFar.requests += 1;
          if (timeout) runtimeHostRequestTotalsSoFar.timeouts += 1;
          else if (isRuntimeHostTransportFailure(error)) runtimeHostRequestTotalsSoFar.failures += 1;
          if (method !== "wait") runtimeHostRequestTotalsSoFar.maxMs = Math.max(runtimeHostRequestTotalsSoFar.maxMs, Math.round(elapsedMs));
        }
        if (error) reject(error);
        else resolve(result);
      };
      const onAbort = () => finish(new RuntimeHostUnavailableError("runtime host request cancelled"), undefined, false, performance.now() - startedAt, true);
      const onError = () => finish(new RuntimeHostUnavailableError("runtime host is unavailable"));
      const onData = (chunk: Buffer) => {
        if (firstByteAt === null) {
          firstByteAt = method === "snapshot" ? performance.now() : 0;
          performanceSpans.event("rpc.first-byte", request.id);
        }
        if (encoded) {
          const bytes = chunk as Buffer;
          chunks.push(bytes);
          frameBytes += bytes.length;
          if (frameBytes > MAX_RESPONSE_FRAME_BYTES) return finish(new RuntimeHostUnavailableError("runtime host response exceeds limit"));
          // 0x0A never occurs inside a JSON frame or inside a UTF-8 sequence.
          const newlineInBytes = bytes.indexOf(10);
          if (newlineInBytes < 0) return;
          const whole = chunks.length === 1 ? bytes : Buffer.concat(chunks, frameBytes);
          const end = frameBytes - bytes.length + newlineInBytes;
          /* A success frame is exactly this envelope around the result
             (`serveRuntimeHost`). Anything else, a refusal included, is
             parsed like every other answer. */
          const persistent = Buffer.from(`{"id":${JSON.stringify(request.id)},"ok":true,"keepAlive":true,"result":`);
          const envelope = whole.subarray(0, persistent.length).equals(persistent) ? persistent
            : Buffer.from(`{"id":${JSON.stringify(request.id)},"ok":true,"result":`);
          if (end >= envelope.length + 3 && whole.subarray(0, envelope.length).equals(envelope)
            && whole[envelope.length] === 123 && whole[end - 2] === 125 && whole[end - 1] === 125) {
            reusable = envelope === persistent;
            return finish(undefined, whole.subarray(envelope.length, end - 1));
          }
          try {
            const response = JSON.parse(whole.toString("utf8", 0, end)) as RuntimeSocketResponse;
            if (response.id !== request.id) return finish(new RuntimeHostUnavailableError("runtime host response id mismatch"));
            reusable = response.keepAlive === true;
            return finish(response.ok ? undefined : new RuntimeHostUnavailableError(response.error ?? "runtime host rejected request", response.code),
              Buffer.from(JSON.stringify(response.result) ?? "null"));
          } catch {
            return finish(new RuntimeHostUnavailableError("runtime host returned invalid JSON"));
          }
        }
        /* Measure and search only the chunk that arrived. Re-measuring and
           re-scanning the whole frame on every chunk made a snapshot-sized
           answer quadratic, hundreds of milliseconds on the event loop (#1987). */
        const text = decoder.write(chunk);
        if (method === "snapshot") firstByteAt ??= performance.now();
        frame += text;
        frameBytes += Buffer.byteLength(text);
        if (frameBytes > MAX_RESPONSE_FRAME_BYTES) return finish(new RuntimeHostUnavailableError("runtime host response exceeds limit"));
        const newlineInChunk = text.indexOf("\n");
        if (newlineInChunk < 0) return;
        const newline = frame.length - text.length + newlineInChunk;
        try {
          const parseStartedAt = method === "snapshot" ? performance.now() : 0;
          performanceSpans.event("rpc.frame", request.id, frameBytes);
          const response = performanceSpans.correlate(request.id, () => performanceSpans.sync("runtime.parse", () => JSON.parse(frame.slice(0, newline)), 0, frameBytes)) as RuntimeSocketResponse;
          if (method === "snapshot") {
            /* Transfer is first byte to the frame's end; the host's own
               collection and serialization are recorded where they run. */
            recordBlockingWait({ site: "snapshot-transfer", durationMs: parseStartedAt - (firstByteAt ?? parseStartedAt), synchronous: false, subject: `${frameBytes} bytes` });
            recordBlockingWait({ site: "snapshot-parse", durationMs: performance.now() - parseStartedAt, synchronous: true, subject: `${frameBytes} bytes` });
          }
          if (response.id !== request.id) return finish(new RuntimeHostUnavailableError("runtime host response id mismatch"));
          reusable = response.keepAlive === true;
          finish(response.ok ? undefined : new RuntimeHostUnavailableError(response.error ?? "runtime host rejected request", response.code), response.result);
        } catch {
          finish(new RuntimeHostUnavailableError("runtime host returned invalid JSON"));
        }
      };
      const send = () => {
        if (settled || !lease) return;
        if (!lease.reused) performanceSpans.event("rpc.connect", request.id);
        // Connection admission and connect can wait; attributable effects need
        // their live authority immediately before the first request byte.
        try { authorize?.(); }
        catch (error) { finish(error instanceof Error ? error : new Error(String(error))); return; }
        try {
          lease.socket.write(JSON.stringify(request) + "\n");
          performanceSpans.event("rpc.send", request.id);
        } catch { onError(); }
      };
      // Abort is checked after handlers exist: an already-aborted call never
      // acquires a lease, and cancellation while queued removes its waiter.
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      // Snapshot frames can take seconds to transfer. Keep their leases apart
      // from message admission, receipts and other keyed command traffic.
      const connectionKind = method === "wait" ? "wait" : method === "snapshot" ? "snapshot" : "command";
      void acquireRuntimeConnection(this.socketPath, connectionKind, admission.signal).then(connection => {
        if (settled) { connection.release(false); return; }
        lease = connection;
        const socket = connection.socket;
        socket.on("error", onError);
        socket.on("end", onError);
        socket.on("close", onError);
        socket.on("data", onData);
        if (socket.connecting) socket.once("connect", send);
        else send();
      }, () => { if (!settled) onError(); });
    }));
  }
}

export function runtimeHostClient(env: NodeJS.ProcessEnv = process.env): RuntimeHostClient | null {
  const socket = runtimeHostSocket(env);
  return socket ? new UnixRuntimeHostClient(socket) : null;
}

/** A missing keyed capability is unavailable evidence; admission must keep its
    reservation recoverable instead of falling back to a population read. */
export function readRuntimeSession(client: RuntimeHostClient, identity: RuntimeSessionRead): Promise<RuntimeSession | null> {
  if (!client.readSession) throw new RuntimeHostUnavailableError("runtime session read is unavailable");
  return client.readSession(identity);
}
