import { ANSWER_REQUEST_CHANGED, ANSWER_REQUEST_UNNAMED, ANSWER_REQUEST_UNPROVEN } from "./answerBinding";
import { checkpointControlFacts } from "@/lib/agentState/control";
import { hotRegistryRows } from "@/lib/agent/sqliteRegistryStore";
import { fencePendingSends } from "./sendSettlement";
import { ownsItsSettlement, registryReceiptsForConversation } from "@/lib/agent/registry";
import { cancelSeatQuotaOnControl } from "@/lib/monitor/seatQuotaRecovery";
import { structuredHostsEnabled } from "./flags";
import { agentRegistry, type AgentRegistry, type AgentRegistryEntry, type ProcessIdentity, type StructuredHostColumns } from "@/lib/agent/registry";
import { reconfigurationFromBody, type AgentReconfiguration } from "@/lib/agent/reconfigure";
import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { listCopilotAccounts } from "@/lib/accounts/copilot";
import { copilotModelCatalog } from "@/lib/agent/copilotModels";
import { antigravityModelCatalog, resolveAntigravityModelAndEffort } from "@/lib/agent/antigravityModels";
import {
  attributeNamedAccountChoice,
  type AccountChoiceActor,
  type AccountOverrideNotice,
} from "@/lib/accounts/accountOverrides";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { HistorySecurityError, MissingSourceAncestorError, sanitizeProviderError } from "@/lib/accounts/migration/safeHistoryCopy";
import { headCwd } from "@/lib/agent/transcript";
import { DEFAULT_STALL_AFTER_MS } from "@/lib/lifecycle/limits";
import { readLivenessTranscriptEvidence } from "@/lib/lifecycle/transcript";
import { hostProviderRetryAt } from "@/lib/limitsThrottle";

import { isRuntimeHostTransportFailure, runtimeHostClient, type RuntimeHostClient } from "./client";
import { claudeApiRequestHasTerminalReceipt } from "./claudeStreamBrokerHost";
import { newOperationId, runtimeCompactCapability, type RuntimeControlCapability, type RuntimeKillTarget, type RuntimeOperationCommand } from "./contracts";
import { recordedAgentScope, recordedScopeProcess } from "./agentScope";
import { republishStructuredDeliveryHost, structuredDeliveryRegistration } from "./structuredDeliveryController";
import { processLaunchedAt } from "./liveness";
import { turnSilenceProgress } from "./turnSilence";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { structuredHostOrphaned } from "./orphanedHost";
import { recoverDeadStructuredConversation, StructuredOrphanGraceError, StructuredOrphanStopRefusedError, structuredHostProcessAlive } from "./structuredRecovery";

export type StructuredControlResult =
  | { status: 200; body: { ok: true; structured: true; target: string; outcome: "delivered" } }
  | { status: 200; body: { ok: true; structured: true; target: string; outcome: "resumed" | "held"; spawned: boolean; reason?: "claude-delivery-unresolved" } }
  /** Picking the account the conversation runs on while another pick waits (#1846): the waiting pick is
      withdrawn, nothing was ever moved, and no new operation was needed. */
  | { status: 200; body: { ok: true; structured: true; target: string; outcome: "withdrawn"; withdrawn: string | null } }
  | {
      status: 200 | 202;
      body: {
        ok: true;
        structured: true;
        target: string;
        operationId: string;
        receipt: { operationId: string; status: string };
        /** Present only when the named account is outside the project's pool:
            the choice was carried out AND attributed, and the answer says so. */
        accountOverride?: AccountOverrideNotice;
      };
    }
  /** A control this engine genuinely does not expose (#862). It is typed, so a
      caller can tell "this engine cannot" from "this attempt failed", and no
      prompt-based fallback is ever offered in its place. */
  | { status: 409; body: { error: string; code: "unsupported-capability"; capability: RuntimeControlCapability } }
  /** Provider recovery proved that admission changed before the command reached
      the runtime journal. The caller may refresh custody and retry safely. */
  | { status: 409; body: { ok: false; outcome: "failed"; code: "provider_recovery_admission_refused"; error: string } }
  /** An interrupt bound to the turn its caller saw, when another turn runs now: nothing was sent. */
  | { status: 409; body: { ok: false; outcome: "failed"; code: "stale-turn"; error: string } }
  /** Picking the account it runs on once a message engaged the pick (#1846): too late to take back here. */
  | { status: 409; body: { error: string; code: "switch-applying"; applying: string } }
  /** The calling process has no structured control channel at all (no
      `LLV_RUNTIME_HOST_SOCKET`): the command was never sent. Typed so a caller
      can tell "this process cannot ask any host generation" from a host that
      answered and refused (#1501). */
  | { status: 503; body: { error: string; code: typeof RUNTIME_HOST_UNAVAILABLE_CODE } }
  | { status: 503; body: { error: string; retryable: true } }
  /** The conversation's engine outlived the process that owned it and cannot be
      replaced yet: `error` says what it waits for, `retryAt` when it is asked again. */
  | { status: 503; body: { error: string; code: "orphaned-host-waiting"; retryable: true; retryAt: string } }
  | { status: 409; body: { error: string; code: import("@/lib/accounts/migration/safeHistoryCopy").HistorySecurityCode | "source-ancestor-missing" } }
  | { status: 400 | 409 | 503; body: { error: string } };

export const RUNTIME_HOST_UNAVAILABLE_CODE = "runtime-host-unavailable";

const STRUCTURED_CONTROL_ACTIONS = new Set(["interrupt", "kill", "reconfigure", "compact"]);

function entryForProviderLaunch(entries: Record<string, AgentRegistryEntry>, engine: AgentRegistryEntry["key"]["engine"],
  generationId: string, launchId?: string, sessionId?: string, transcriptPath?: string): boolean {
  if (!launchId && !sessionId && !transcriptPath) return true;
  const entry = entries[sessionKeyId({ engine, sessionId: generationId })];
  return Boolean(entry && (!launchId || entry.structuredHostOperationId === launchId)
    && (!sessionId || generationId === sessionId) && (!transcriptPath || entry.artifactPath === transcriptPath));
}

export interface StructuredControlRequest {
  path: string;
  conversationId: string;
  action: string;
  operationId?: string;
  onlyIfIdle?: import("./contracts").RuntimeIdleKillFence;
  providerRecovery?: import("./contracts").RuntimeProviderRecoveryRef;
  /** Rechecks caller-owned native turn and delivery proof at command admission. */
  admissionGuard?: () => Promise<boolean>;
  reconfiguration?: Partial<AgentReconfiguration>;
  /** The caller compared a full fenced profile, including fields outside the legacy shape. */
  profileChanged?: boolean;
  /** `permission` only (#2215): allow once or deny. */
  decision?: string;
  /** `permission`: the request to answer; the oldest pending one when absent.
      `answer`: the transcript tool use of the question or plan answered. */
  requestId?: string;
  requestBinding?: string | null;
  /** `answer` only: the resolution of the conversation's one pending native
      question or plan, built from the exact request the caller read
      (`nativeAnswerResolution`). */
  resolution?: unknown;
  /** Who is making this request, for attributing an out-of-pool account choice.
      Absent means the operator: an agent is the only caller that can name
      itself here, exactly as `requireOperatorAuthority` reads a request. */
  actor?: AccountChoiceActor;
  /** Verified control authorship, separately from account-choice attribution. */
  controlOrigin?: import("./messageOrigin").MessageOrigin;
  /** `interrupt` only: the turn the caller saw running. The interrupt is
      refused when the conversation now runs another one, and the queue's own
      stale-turn fence refuses it if the turn moves after admission. */
  turnId?: string;
}

/** An account pick for this conversation that has not settled (#1846). */
interface WaitingSwitch {
  operationId: string;
  accountId: string;
  /** `waiting`: admitted and not engaged, so it can still be taken back. `applying`: a message engaged it and the move is under way. */
  phase: "waiting" | "applying";
}

/**
 * The latest account pick for this conversation that has not settled:
 * admitted or applying, and not withdrawn. An unreadable journal answers
 * null, which leaves every reconfigure exactly as it was before this read.
 */
async function waitingSwitch(
  client: RuntimeHostClient,
  registry: AgentRegistry,
  conversationId: `conversation_${string}`,
): Promise<WaitingSwitch | null> {
  if (typeof client.effectBatch !== "function" || typeof client.operationStatus !== "function") return null;
  try {
    let latest: { operationId: string; accountId: string; eventSeq: number } | null = null;
    let afterEventSeq = 0;
    while (true) {
      const page = await client.effectBatch(["runtime.reconfigure"], afterEventSeq);
      for (const effect of page) {
        const payload = effect.payload;
        if (typeof payload.operationId !== "string" || typeof payload.accountId !== "string") continue;
        if (typeof payload.conversationId !== "string"
          || !payload.conversationId.startsWith("conversation_")
          || registry.canonicalConversationId(payload.conversationId as `conversation_${string}`) !== conversationId) continue;
        if (!latest || effect.eventSeq > latest.eventSeq) {
          latest = { operationId: payload.operationId, accountId: payload.accountId, eventSeq: effect.eventSeq };
        }
      }
      if (page.length < 100) break;
      const next = Math.max(...page.map((effect) => effect.eventSeq));
      if (!Number.isSafeInteger(next) || next <= afterEventSeq) break;
      afterEventSeq = next;
    }
    if (!latest || registry.reconfigureCancelled(conversationId, latest.operationId)) return null;
    /* The registry's claim outlives the receipt's phase: a move that returned `pending` puts its receipt back
       to `queued` while the claim still holds it applying, so the claim decides first. */
    const claim = registry.conversation(conversationId)?.reconfigure;
    if (claim?.operationId === latest.operationId && claim.status === "applying") {
      return { operationId: latest.operationId, accountId: latest.accountId, phase: "applying" };
    }
    const status = (await client.operationStatus(latest.operationId))?.receipt.status;
    if (status === "queued" || status === "pending") return { operationId: latest.operationId, accountId: latest.accountId, phase: "waiting" };
    return status === "applying" ? { operationId: latest.operationId, accountId: latest.accountId, phase: "applying" } : null;
  } catch {
    return null;
  }
}

function sameProfile(
  left: Pick<AgentReconfiguration, "model" | "effort" | "fast">,
  right: { model: string | null; effort: string | null; fast: boolean | null },
): boolean {
  return left.model === right.model && left.effort === right.effort && (left.fast ?? null) === (right.fast ?? null);
}

/** What an operator's deny tells the agent. */
const OPERATOR_DENY_MESSAGE = "The operator denied this request.";

/**
 * Answers a structured host's pending tool permission request (#2215): the
 * structured counterpart of pressing a key in a terminal dialog, which a host
 * with no terminal cannot offer. The answer travels as the same durable
 * `answer` operation the conversation's own Allow and Deny buttons submit, so
 * a retry under one operation id replays the first receipt.
 */
async function answerPermissionRequest(
  request: StructuredControlRequest,
  conversationId: `conversation_${string}`,
  host: StructuredHostColumns,
  dependencies: { client?: RuntimeHostClient | null; operationId?: () => string; kick?: () => void },
): Promise<StructuredControlResult> {
  const decision = request.decision;
  if (decision !== "allow" && decision !== "deny") {
    return { status: 400, body: { error: "permission needs decision allow or deny" } };
  }
  const attention = checkpointControlFacts(host);
  const pending = attention.attentionVerified ? host.pendingPermissions ?? [] : [];
  const selected = request.requestId ? pending.find(candidate => candidate.id === request.requestId) : pending[0];
  if (selected && request.requestBinding && request.requestBinding !== selected.requestBinding) {
    return { status: 409, body: { error: selected.requestBinding ? ANSWER_REQUEST_CHANGED : ANSWER_REQUEST_UNPROVEN } };
  }
  if (!selected) {
    return {
      status: 409,
      body: {
        error: request.requestId
          ? "that permission request is not pending on this conversation; it was answered or its turn ended"
          : "no tool permission request is pending on this conversation",
      },
    };
  }
  const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
  if (!client) {
    return { status: 503, body: { error: "structured runtime host is unavailable", code: RUNTIME_HOST_UNAVAILABLE_CODE } };
  }
  const operationId = request.operationId ?? (dependencies.operationId ?? newOperationId)();
  try {
    if (!await namesItsRequest(client, request, conversationId)) return { status: 409, body: { error: ANSWER_REQUEST_UNNAMED } };
    const result = await client.command({
      kind: "answer",
      operationId,
      idempotencyKey: operationId,
      conversationId,
      attentionId: selected.id,
      ...(request.requestBinding ? { requestBinding: request.requestBinding } : {}),
      resolution: decision === "allow" ? { behavior: "allow" } : { behavior: "deny", message: OPERATOR_DENY_MESSAGE },
    });
    if (["rejected", "failed", "uncertain"].includes(result.receipt.status)) {
      return { status: 409, body: { error: result.receipt.reason ?? "Answer delivery could not be confirmed." } };
    }
    (dependencies.kick ?? kickStructuredDeliveryQueue)();
    return {
      status: result.receipt.status === "delivered" || result.receipt.status === "answered" ? 200 : 202,
      body: { ok: true, structured: true, target: conversationId, operationId, receipt: result.receipt },
    };
  } catch (error) {
    return { status: 503, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/** Whether an answer says which request it was made on. One that names none
    passes only as a replay of an operation the journal already admitted. */
async function namesItsRequest(client: RuntimeHostClient, request: StructuredControlRequest, conversationId: string): Promise<boolean> {
  if (request.requestBinding) return true;
  if (!request.operationId) return false;
  const previous = await client.operationStatus?.(request.operationId);
  // Replay the old command unchanged. The journal compares its original hash
  // atomically and refuses a new unbound answer even if the receipt disappears.
  return previous?.receipt.kind === "answer" && previous.receipt.conversationId === conversationId
    && previous.receipt.idempotencyKey === request.operationId;
}

/**
 * Answers a structured host's pending native question or plan
 * (docs/design/attention-auto-resolve.md, acceptance 3), as the same durable
 * `answer` operation the conversation's own question card submits. The caller
 * names the transcript tool use it read; the answer goes only to the host
 * request bound to that tool use, so a question or plan the host raised after
 * it, or in place of one it cancelled, is never answered with what the caller
 * built for the earlier one.
 */
async function answerNativeRequest(
  request: StructuredControlRequest,
  conversationId: `conversation_${string}`,
  host: StructuredHostColumns,
  dependencies: { client?: RuntimeHostClient | null; operationId?: () => string; kick?: () => void },
): Promise<StructuredControlResult> {
  if (request.resolution === undefined) return { status: 400, body: { error: "answer needs a resolution" } };
  if (!request.requestId) return { status: 400, body: { error: "answer names the tool use it answers" } };
  const attention = checkpointControlFacts(host);
  const open = new Set(attention.attentionVerified ? attention.attentionIds : []);
  const bound = (host.pendingToolUses ?? [])
    .find((candidate) => candidate.toolUseId === request.requestId && open.has(candidate.id));
  if (bound && (!bound.requestBinding || (request.requestBinding && request.requestBinding !== bound.requestBinding))) {
    return { status: 409, body: { error: request.requestBinding && bound.requestBinding ? ANSWER_REQUEST_CHANGED : ANSWER_REQUEST_UNPROVEN } };
  }
  if (!bound) {
    return {
      status: 409,
      body: { error: "that question or plan is not pending on this conversation's host; it was answered, withdrawn or replaced" },
    };
  }
  const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
  if (!client) {
    return { status: 503, body: { error: "structured runtime host is unavailable", code: RUNTIME_HOST_UNAVAILABLE_CODE } };
  }
  const operationId = request.operationId ?? (dependencies.operationId ?? newOperationId)();
  try {
    if (!await namesItsRequest(client, request, conversationId)) return { status: 409, body: { error: ANSWER_REQUEST_UNNAMED } };
    const result = await client.command({
      kind: "answer",
      operationId,
      idempotencyKey: operationId,
      conversationId,
      attentionId: bound.id,
      ...(request.requestBinding ? { requestBinding: request.requestBinding } : {}),
      resolution: request.resolution,
    });
    if (["rejected", "failed", "uncertain"].includes(result.receipt.status)) {
      return { status: 409, body: { error: result.receipt.reason ?? "Answer delivery could not be confirmed." } };
    }
    (dependencies.kick ?? kickStructuredDeliveryQueue)();
    return {
      status: result.receipt.status === "delivered" || result.receipt.status === "answered" ? 200 : 202,
      body: { ok: true, structured: true, target: conversationId, operationId, receipt: result.receipt },
    };
  } catch (error) {
    return { status: 503, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

export async function dispatchStructuredControl(
  request: StructuredControlRequest,
  dependencies: {
    registry?: AgentRegistry;
    client?: RuntimeHostClient | null;
    operationId?: () => string;
    kick?: () => void;
    enabled?: () => boolean;
    accountExists?: (engine: "claude" | "codex", accountId: string) => boolean;
    attributeAccountChoice?: typeof attributeNamedAccountChoice;
    recover?: typeof recoverDeadStructuredConversation;
    republish?: typeof republishStructuredDeliveryHost;
    onResumed?: (conversationId: string) => void | Promise<void>;
    hostProcessAlive?: (identity: ProcessIdentity | null) => boolean;
    now?: () => number;
    preflightSource?: typeof import("@/lib/accounts/migration/provider").preflightCodexSource;
    /** Automatic switches recheck their durable authority before admission. */
    authorizeReconfigure?: () => void;
    /** A caller with durable custody can reconcile under its own deadline. */
    recoverTransportReceipt?: false;
  } = {},
): Promise<StructuredControlResult | null> {
  if (request.providerRecovery && (request.action !== "kill" || !request.onlyIfIdle)) {
    return { status: 400, body: { error: "provider recovery requires an idle-only kill" } };
  }
  if (!request.action) return null;
  if (!(dependencies.enabled ?? (() => structuredHostsEnabled()))()) return null;
  const registry = dependencies.registry ?? agentRegistry();
  const selectedConversation = request.path
    ? registry.conversationForPath(request.path)
    : request.conversationId.startsWith("conversation_")
      ? registry.conversation(request.conversationId as `conversation_${string}`)
      : null;
  if (!selectedConversation?.generations.length) return null;
  if (!request.onlyIfIdle && request.controlOrigin?.kind !== "agent" && request.actor?.kind !== "agent"
    && (STRUCTURED_CONTROL_ACTIONS.has(request.action) || request.action === "resume")) {
    await cancelSeatQuotaOnControl(selectedConversation.id);
  }
  /* Host teardown clears the structuredHost column before terminal kill
     projection or reconfigure recovery finishes. Durable conversation state
     keeps those controls on the structured channel throughout that gap. */
  const structuredKill = request.action === "kill";
  const explicitKill = structuredKill && !request.onlyIfIdle;
  const snapshot = explicitKill ? registry.livenessConversationSnapshot(selectedConversation.id)
    : dependencies.authorizeReconfigure ? registry.conversationDeliverySnapshot({ conversationId: selectedConversation.id })
    : registry.readOnlySnapshot();
  // Use one snapshot for the generation, custody and send cohort.
  const conversation = snapshot.conversations[selectedConversation.id];
  const generation = conversation?.generations.at(-1);
  const providerLaunchCurrent = () => !request.providerRecovery
    || Boolean(generation && entryForProviderLaunch(snapshot.entries, conversation?.engine, generation.id,
      request.providerRecovery.launchId, request.providerRecovery.sessionId, request.providerRecovery.transcriptPath));
  if (!explicitKill && generation?.id !== selectedConversation.generations.at(-1)?.id) {
    return { status: 409, body: { error: "conversation generation changed before control admission" } };
  }
  if (!conversation || !generation) return null;
  if (!providerLaunchCurrent()) return request.providerRecovery
    ? { status: 409, body: { ok: false, outcome: "failed", code: "provider_recovery_admission_refused",
      error: "provider recovery launch changed before command admission" } }
    : { status: 409, body: { error: "provider recovery launch changed before command admission" } };
  let targets: RuntimeKillTarget[] | undefined;
  if (explicitKill) {
    targets = [];
    const seen = new Set<string>();
    for (const native of [...conversation.generations].reverse()) {
      if (seen.has(native.id)) continue;
      seen.add(native.id);
      const row = snapshot.entries[sessionKeyId({ engine: conversation.engine, sessionId: native.id })];
      const process = recordedScopeProcess(row?.structuredHost);
      if (native === generation || process || row?.claimOwner || recordedAgentScope(row?.structuredHost)
        || (row?.structuredTerminationSurvivors?.length ?? 0) > 0
        || (row?.structuredHost?.signalDomain && !row.structuredHost.signalDomain.retired)) {
        targets.push({ sessionId: native.id, claimEpoch: row?.claimEpoch ?? null, process });
      }
    }
  }
  const entry = snapshot.entries[sessionKeyId({ engine: conversation.engine, sessionId: generation.id })];
  if (!entry && (!targets || targets.length === 1)) return null;
  // Capture before command admission: a later send is outside this kill's cohort.
  const pendingSendIds = structuredKill ? [...new Set([
    ...hotRegistryRows(snapshot, "heldDeliveries").filter(([, row]) => row.conversationId === conversation.id
      && row.state !== "failed" && row.state !== "delivered").map(([, row]) => row.command.operationId),
    ...hotRegistryRows(snapshot, "deliveryOperationOwners").filter(([, row]) => row.conversationId === conversation.id
      && ownsItsSettlement(row) && row.terminalState === null).map(([id]) => id),
  ])] : [];
  const pendingSendSet = new Set(pendingSendIds);
  const fenceSends = (ids = pendingSendIds) => fencePendingSends(ids.filter(id => pendingSendSet.has(id)), { registry,
    client: dependencies.client === undefined ? runtimeHostClient() : dependencies.client });
  const completedStructuredOwnership = request.action === "reconfigure"
    && registryReceiptsForConversation(snapshot, conversation.id).some((receipt) =>
      receipt.transport === "structured"
        && receipt.state === "completed"
        && registry.canonicalConversationId(receipt.conversationId) === conversation.id);
  const structuredReconfigureRestart = request.action === "reconfigure"
    && (conversation.reconfigure?.status === "applying" || completedStructuredOwnership);
  if (!entry?.structuredHost && !structuredKill && !structuredReconfigureRestart) return null;

  if (request.action === "permission") {
    return await answerPermissionRequest(request, conversation.id, entry!.structuredHost!, dependencies);
  }
  if (request.action === "answer") {
    return await answerNativeRequest(request, conversation.id, entry!.structuredHost!, dependencies);
  }

  if (!STRUCTURED_CONTROL_ACTIONS.has(request.action)) {
    if (request.action === "resume") {
      if (!entry || entry.status === "dead" || entry.status === "unhosted") return null;
      const key = { engine: conversation.engine, sessionId: generation.id };
      const resumed = (spawned: boolean, held = false): StructuredControlResult => {
        const host = conversation.engine === "claude" ? structuredDeliveryRegistration(registry, key)?.host : null;
        const unresolved = host?.resumeDeliveryUnresolved === true;
        held ||= unresolved;
        if (!held) void Promise.resolve().then(async () => {
          const notify = dependencies.onResumed ?? (await import("@/lib/monitor/resumedSeatTick")).requestResumedSeatTick;
          await notify(conversation.id);
        }).catch(error => console.warn("[structured resume] seat recheck deferred", error instanceof Error ? error.message : String(error)));
        return { status: 200, body: { ok: true, structured: true, target: conversation.id, outcome: held ? "held" : "resumed", spawned,
          ...(unresolved ? { reason: "claude-delivery-unresolved" as const } : {}) } };
      };
      try {
        if ((dependencies.hostProcessAlive ?? structuredHostProcessAlive)(entry.structuredHost?.process ?? null)) {
          if (conversation.engine === "claude" && entry.structuredHost?.kind === "claude-broker") {
            const evidence = await readLivenessTranscriptEvidence("claude", generation.path);
            const open = evidence?.claudeApiRequest;
            const now = dependencies.now ?? Date.now;
            const launchedAt = processLaunchedAt(entry.structuredHost.process?.startIdentity ?? null);
            const turnRef = entry.structuredHost.activeTurnRef;
            if (open && evidence?.identity && evidence.nativeTail && (launchedAt === null || open.at >= launchedAt)
              && !entry.structuredHost.pendingAttention.length && !hostProviderRetryAt(entry.structuredHost.providerRetry, now())
              && now() - open.at >= DEFAULT_STALL_AFTER_MS
              && (!turnRef || (turnSilenceProgress("claude", generation.id, turnRef) ?? open.at) <= open.at)
              && !await claudeApiRequestHasTerminalReceipt(generation.id, entry.structuredHost.process, turnRef, evidence.nativeTail, open)) {
              const recovered = await (dependencies.recover ?? recoverDeadStructuredConversation)({
                path: generation.path, conversationId: conversation.id, operationId: request.operationId,
                ...(request.actor?.kind === "agent" ? { origin: { kind: "agent", conversationId: request.actor.conversationId } } : {}),
                stalledClaudeRequest: { id: open.id, at: open.at, transcriptIdentity: evidence.identity, claimEpoch: entry.claimEpoch },
              }, { registry, now });
              if (!recovered || recovered.conversationId !== conversation.id) {
                return { status: 503, body: { error: "structured recovery ownership is unavailable" } };
              }
              (dependencies.kick ?? kickStructuredDeliveryQueue)();
              return resumed(recovered.spawned, Boolean(recovered.hold));
            }
          }
          const republished = await (dependencies.republish ?? republishStructuredDeliveryHost)(key);
          if (!republished && structuredHostOrphaned(entry)) {
            /* Its owner is gone, so nothing here can reach the engine. The same
               recovery a waiting message uses stops and resumes it, or says why not. */
            const recovered = await (dependencies.recover ?? recoverDeadStructuredConversation)({
              path: generation.path, conversationId: conversation.id,
              ...(conversation.engine === "codex" ? { reconnectLiveHost: true } : {}),
            }, { registry, ...(dependencies.now ? { now: dependencies.now } : {}) });
            if (recovered?.conversationId === conversation.id && (recovered.spawned || recovered.reconnected)) {
              (dependencies.kick ?? kickStructuredDeliveryQueue)();
              return resumed(recovered.spawned, Boolean(recovered.hold));
            }
          }
          if (!republished) {
            // A native Codex process can survive its Viewer connection. Reclaim
            // that verified socket before reporting the conversation resumed.
            const recovered = conversation.engine === "codex"
              ? await (dependencies.recover ?? recoverDeadStructuredConversation)({
                path: request.path || generation.path,
                conversationId: conversation.id,
                reconnectLiveHost: true,
              }, { registry })
              : null;
            if (!recovered || recovered.conversationId !== conversation.id || recovered.reconnected !== true) {
              return { status: 503, body: { error: "structured recovery ownership is unavailable" } };
            }
            return resumed(recovered.spawned, Boolean(recovered.hold));
          }
          return resumed(false);
        }
        const recovered = await (dependencies.recover ?? recoverDeadStructuredConversation)({
          path: request.path || generation.path,
          conversationId: conversation.id,
        }, { registry });
        if (!recovered) {
          return { status: 503, body: { error: "structured recovery ownership is unavailable" } };
        }
        return resumed(recovered.spawned, Boolean(recovered.hold));
      } catch (error) {
        if (error instanceof StructuredOrphanGraceError || error instanceof StructuredOrphanStopRefusedError) {
          const now = (dependencies.now ?? Date.now)();
          const retryAt = new Date(Math.max(now, error.until ?? now)).toISOString();
          return { status: 503, body: { code: "orphaned-host-waiting", retryable: true, retryAt,
            error: `the conversation cannot be resumed yet: ${error.message}. Messages waiting for it are retried on their own; repeat this resume at ${retryAt}` } };
        }
        return { status: 503, body: { error: error instanceof Error ? error.message : String(error) } };
      }
    }
    const label = ["dialog-key", "kill", "reconfigure"].includes(request.action)
      ? request.action
      : "requested";
    return { status: 409, body: { error: `structured host does not support the ${label} control` } };
  }

  if (request.action === "compact") {
    /* #1214: both structured host kinds can compact — codex-app-server through
       `thread/compact/start`, claude-broker by typing `/compact` into the
       conversation. The 409 is left for a host kind that has neither. */
    const capability = runtimeCompactCapability(conversation.engine);
    const hostKind = entry?.structuredHost?.kind;
    if (!capability.supported || (hostKind !== "codex-app-server" && hostKind !== "claude-broker")) {
      return {
        status: 409,
        body: {
          error: capability.reason
            ?? `the ${conversation.engine} structured host does not expose a compact control`,
          code: "unsupported-capability",
          capability,
        },
      };
    }
  }

  /* Copilot model and effort changes restart its child at the next idle
     boundary. Its session remains inside one COPILOT_HOME, so account changes
     are refused before a durable reconfigure can be claimed. */
  const reconfigurableEngine = conversation.engine;

  const pipelineStage = snapshot.memberships[conversation.id]?.some(membership => membership.kind === "pipeline");
  if (structuredKill && !request.operationId && ((request.controlOrigin?.kind ?? request.actor?.kind) === "agent" || !pipelineStage)
    && (!targets || targets.length === 1 && !targets[0]?.process)
    && entry && !entry.structuredHost?.process && !entry.claimOwner
    && !entry.structuredTerminationSurvivors?.length
    && (!entry.structuredHost?.signalDomain || entry.structuredHost.signalDomain.retired)
    && (entry.status === "dead" || entry.status === "unhosted")) {
    /* The durable projection already records this session as torn down, so a
       retirement replays the terminal outcome. Pipeline operator stops still
       need durable admission to fence recovery of the dead stage. */
    await fenceSends();
    return { status: 200, body: { ok: true, structured: true, target: conversation.id, outcome: "delivered" } };
  }

  const client = dependencies.client === undefined ? runtimeHostClient() : dependencies.client;
  if (!client) {
    return { status: 503, body: { error: "structured runtime host is unavailable", code: RUNTIME_HOST_UNAVAILABLE_CODE } };
  }
  const operationId = request.operationId ?? (dependencies.operationId ?? newOperationId)();
  /* Set when the named account is outside the project's pool, and CALLED only
     once the command has been accepted: what it produces rides both the
     immediate answer and the durable journal the project view renders, and a
     journal that only appends cannot take back a record written for a
     reconfigure the host then refused. */
  let attributeSwitch: (() => AccountOverrideNotice | undefined) | null = null;
  let assertSwitchCurrent: (() => void) | null = null;
  try {
    const requestedModel = typeof request.reconfiguration?.model === "string" ? request.reconfiguration.model.trim() : "";
    const copilotAccount = conversation.engine === "copilot"
      ? listCopilotAccounts().find((account) => account.id === generation.accountId)
      : undefined;
    const catalogModelEfforts = copilotAccount && requestedModel
      ? copilotModelCatalog(copilotAccount.id, copilotAccount.sessionStateDir).models.find((model) => model.id === requestedModel)?.efforts
      : conversation.engine === "antigravity" && requestedModel
        ? (() => {
            const resolved = resolveAntigravityModelAndEffort(requestedModel, null);
            return antigravityModelCatalog(generation.accountId ?? "default").models
              .find((model) => model.id === (resolved.baseModel ?? requestedModel))?.efforts;
          })()
        : undefined;
    const reconfiguration = request.action === "reconfigure"
      ? reconfigurationFromBody(reconfigurableEngine!, request.reconfiguration ?? {}, catalogModelEfforts)
      : null;
    if (reconfiguration && !reconfiguration.value) {
      return { status: 400, body: { error: reconfiguration.error ?? "invalid configuration" } };
    }
    /* #1846: an account pick is the conversation's intended account, and the queue moves the conversation at
       its next engagement. Three consequences are settled here, where every caller's pick arrives. */
    if (reconfiguration?.value) {
      const named = reconfiguration.value.accountId;
      if (conversation.engine === "copilot" && named && named !== generation.accountId) {
        return { status: 409, body: { error: "a Copilot session stays in its account's COPILOT_HOME; account changes require a new conversation", code: "unsupported-capability" } };
      }
      if (conversation.engine === "antigravity" && named && named !== (generation.accountId ?? "default")) {
        return { status: 409, body: { error: "an Antigravity session uses the host's signed-in account; account changes are not supported", code: "unsupported-capability" } };
      }
      const unsettled = await waitingSwitch(client, registry, conversation.id);
      dependencies.authorizeReconfigure?.();
      if (dependencies.authorizeReconfigure && unsettled && unsettled.operationId !== operationId) {
        return { status: 409, body: { error: "an earlier account switch still owns the conversation" } };
      }
      const waiting = unsettled?.phase === "waiting" ? unsettled : null;
      /* A message already engaged the pick and the conversation is moving: taking it back here would answer
         success while the move carries on. Too late for this route; a claimed switch is cancelled through
         the conversation migration (#1705). */
      const switchApplying = (pick: { operationId: string; accountId: string }): StructuredControlResult => ({
        status: 409,
        body: {
          error: `the switch to ${pick.accountId} is already applying and can no longer be taken back here`,
          code: "switch-applying",
          applying: pick.operationId,
        },
      });
      if (named !== undefined && named === generation.accountId && unsettled?.phase === "applying") {
        return switchApplying(unsettled);
      }
      if (named !== undefined && named === generation.accountId) {
        /* Naming the account it runs on moves nothing (#1279), so it is no switch at all: it withdraws the
           pick still waiting, and it is how a message held by a failed switch goes out on this account. */
        const { accountId: _restated, ...profileOnly } = reconfiguration.value;
        reconfiguration.value = profileOnly;
        if (conversation.switchHold) {
          const released = await registry.deliveryWrite({ label: "delivery.release-switch-hold",
            operationId: request.operationId ?? conversation.switchHold.operationId },
            () => registry.releaseSwitchHold(conversation.id));
          if (!released.acquired) return { status: 503, body: {
            error: "the delivery record's write lock is busy; the switch hold and its messages remain held", retryable: true,
          } };
          /* The hold committed: wake its accepted sends even if a later
             profile update fails. The next queue pass remains the fallback. */
          try { await (dependencies.kick ?? kickStructuredDeliveryQueue)(); } catch { /* committed hold stands */ }
        }
        if (waiting) {
          const written = await registry.deliveryWrite({ label: "migration.withdraw-pick", operationId: waiting.operationId },
            () => registry.withdrawConversationReconfigure(conversation.id, waiting.operationId));
          if (!written.acquired) return { status: 503, body: {
            error: "the delivery record's write lock is busy; the waiting pick and its messages remain held", retryable: true,
          } };
          const withdrawal = written.value;
          /* The claim won the race with this withdrawal: the move is under way, and a profile-only reconfigure
             in its place would supersede it while answering success. */
          if (withdrawal.kind === "claimed") return switchApplying(waiting);
          if ((withdrawal.kind === "withdrawn" || withdrawal.kind === "replayed")
            && sameProfile(profileOnly, generation.launchProfile) && request.profileChanged !== true) {
            (dependencies.kick ?? kickStructuredDeliveryQueue)();
            return {
              status: 200,
              body: { ok: true, structured: true, target: conversation.id, outcome: "withdrawn", withdrawn: waiting.operationId },
            };
          }
        } else if (sameProfile(profileOnly, generation.launchProfile) && request.profileChanged !== true) {
          (dependencies.kick ?? kickStructuredDeliveryQueue)();
          return { status: 200, body: { ok: true, structured: true, target: conversation.id, outcome: "withdrawn", withdrawn: null } };
        }
      } else if (named === undefined && waiting) {
        /* A settings change made while a pick waits keeps the pick: the newer reconfigure supersedes the older
           one, so it carries the intended account forward instead of dropping it. */
        reconfiguration.value = { ...reconfiguration.value, accountId: waiting.accountId };
      }
    }
    if (reconfiguration?.value?.accountId) {
      const accountExists = dependencies.accountExists ?? ((engine: "claude" | "codex", accountId: string) =>
        (engine === "claude" ? listClaudeAccounts() : listCodexAccounts()).some((account) => account.id === accountId));
      if (conversation.engine !== "copilot" && conversation.engine !== "antigravity" && !accountExists(reconfigurableEngine as "claude" | "codex", reconfiguration.value.accountId)) {
        return { status: 400, body: { error: `account is not available for ${conversation.engine}` } };
      }
      if (conversation.engine === "codex" && reconfiguration.value.accountId !== generation.accountId) {
        const { preflightCodexSource, captureCodexSourceAuthority } = await import("@/lib/accounts/migration/provider");
        const assertSource = captureCodexSourceAuthority(registry, conversation.id, generation);
        const intent = JSON.stringify([conversation.reconfigure, conversation.migration]);
        assertSwitchCurrent = () => {
          dependencies.authorizeReconfigure?.();
          assertSource();
          const current = registry.conversation(conversation.id);
          const owner = registry.conversationDeliverySnapshot({ conversationId: conversation.id }).entries[sessionKeyId({ engine: "codex", sessionId: generation.id })];
          if (JSON.stringify([current?.reconfigure, current?.migration]) !== intent
            || owner?.claimOwner !== entry.claimOwner || owner?.claimEpoch !== entry.claimEpoch
            || owner?.structuredHost?.writerClaimEpoch !== entry.structuredHost?.writerClaimEpoch
            || JSON.stringify(owner?.structuredHost?.process) !== JSON.stringify(entry.structuredHost?.process)
            || owner?.structuredHost?.endpoint !== entry.structuredHost?.endpoint
            || !accountExists("codex", reconfiguration.value!.accountId!)) throw new Error("account switch ownership changed");
        };
        assertSwitchCurrent();
        await (dependencies.preflightSource ?? preflightCodexSource)(generation, undefined, assertSwitchCurrent);
        assertSwitchCurrent();
      }
      /* #1279: a reconfigure that MOVES this conversation onto another account
         places its work there, so this path — which returned before ever
         consulting the binding — now asks it. It asks in order to ATTRIBUTE,
         not to refuse: the pool is the default the Viewer selects from on its
         own, and a deliberate switch is a control the operator (or an agent
         acting for them) is entitled to use, including onto an account outside
         the pool. Inside the pool, and on an unbound project, nothing is
         recorded and every line below is what it always was.

         The same condition the legacy switch path uses — a reconfigure that
         re-states the account it is already on moves nothing, and the two
         paths answering the same gesture differently is the shape of the
         defect this seam is fixing. */
      if (reconfiguration.value.accountId !== generation.accountId && !dependencies.authorizeReconfigure) {
        const accountId = reconfiguration.value.accountId;
        attributeSwitch = () => (dependencies.attributeAccountChoice ?? attributeNamedAccountChoice)({
          engine: reconfigurableEngine as "claude" | "codex",
          project: conversationProjectKey(conversation.projectOwnership, generation.launchProfile, {
            /* A getter, so the transcript is read only for a conversation that
               names no project of its own — an ADOPTED one, whose launch
               profile is empty and whose cwd is only in its transcript head. */
            get cwd() { return headCwd(generation.path); },
          }),
          accountId,
          conversationId: conversation.id,
          actor: request.actor ?? { kind: "operator" },
          via: "structured-reconfigure",
        }) ?? undefined;
      }
    }
    const sessionKey = { engine: conversation.engine, sessionId: generation.id };
    const runningTurn = checkpointControlFacts(entry?.structuredHost).turnId;
    if (request.action === "interrupt" && request.turnId !== undefined && request.turnId !== runningTurn) {
      return { status: 409, body: { ok: false, outcome: "failed", code: "stale-turn",
        error: "the turn this interrupt was meant for is no longer running" } };
    }
    const command: RuntimeOperationCommand = request.action === "kill"
      ? { kind: "kill", operationId, idempotencyKey: operationId, conversationId: conversation.id, sessionKey, pendingSendIds,
          ...(targets ? { targets } : {}),
          origin: request.controlOrigin ?? (request.actor?.kind === "agent" ? { kind: "agent", conversationId: request.actor.conversationId } : { kind: "operator" }),
          ...(request.onlyIfIdle ? { onlyIfIdle: request.onlyIfIdle } : {}),
          ...(request.providerRecovery ? { providerRecovery: request.providerRecovery } : {}) }
      /* #862: a compact command carries a generation fence and nothing else.
         There is no text field to fill, so no caller's text can ride this
         control into the conversation — the Claude host's `/compact` is the
         host's own fixed command, not anything that travelled from here. */
      : request.action === "compact"
        ? { kind: "compact", operationId, idempotencyKey: operationId, conversationId: conversation.id, sessionKey }
        : request.action === "reconfigure"
          ? {
              kind: "reconfigure",
              operationId,
              idempotencyKey: operationId,
              conversationId: conversation.id,
              sessionKey,
              ...reconfiguration!.value!,
              previousProfile: {
                model: generation.launchProfile.model,
                effort: generation.launchProfile.effort,
                fast: generation.launchProfile.fast,
                serviceTier: generation.launchProfile.serviceTier ?? null,
              },
            }
          : {
              kind: "interrupt",
              origin: request.controlOrigin ?? (request.actor?.kind === "agent" ? { kind: "agent", conversationId: request.actor.conversationId }
                : { kind: "operator" }),
              operationId,
              idempotencyKey: operationId,
              conversationId: conversation.id,
              turnId: request.turnId ?? runningTurn,
            };
    dependencies.authorizeReconfigure?.();
    assertSwitchCurrent?.();
    if (request.providerRecovery) {
      if (request.admissionGuard && !(await request.admissionGuard())) {
        return { status: 409, body: { ok: false, outcome: "failed", code: "provider_recovery_admission_refused",
          error: "provider recovery turn or delivery proof changed before command dispatch" } };
      }
      // The caller's proof can yield while registry ownership changes.
      const latest = registry.readOnlySnapshot();
      const latestConversation = latest.conversations[conversation.id];
      const latestGeneration = latestConversation?.generations.at(-1);
      if (latestGeneration?.id !== generation.id || !entryForProviderLaunch(latest.entries, conversation.engine, generation.id,
        request.providerRecovery.launchId, request.providerRecovery.sessionId, request.providerRecovery.transcriptPath)) {
        return { status: 409, body: { ok: false, outcome: "failed", code: "provider_recovery_admission_refused",
          error: "provider recovery launch changed before command dispatch" } };
      }
      if (request.admissionGuard) {
        const latestEntry = latest.entries[sessionKeyId(sessionKey)];
        if (!latestEntry || latestEntry.claimOwner !== entry?.claimOwner || latestEntry.claimEpoch !== entry?.claimEpoch
          || latestEntry.structuredHost?.writerClaimEpoch !== entry?.structuredHost?.writerClaimEpoch) {
          return { status: 409, body: { ok: false, outcome: "failed", code: "provider_recovery_admission_refused",
            error: "provider recovery writer changed before command dispatch" } };
        }
      }
    }
    const result = await client.command(command);
    if (structuredKill && (!request.onlyIfIdle || result.receipt.status === "delivered")
      && ["pending", "queued", "delivering", "applying", "delivered"].includes(result.receipt.status)) {
      await fenceSends(result.receipt.pendingSendIds ?? (result.replayed ? [] : pendingSendIds));
    }
    /* The host holds a durable receipt for this reconfigure, so the switch is a
       thing that happened and the record describes it. */
    assertSwitchCurrent?.();
    const accountOverride = attributeSwitch?.();
    (dependencies.kick ?? kickStructuredDeliveryQueue)();
    return {
      status: result.receipt.status === "delivered" ? 200 : 202,
      body: {
        ok: true,
        structured: true,
        target: conversation.id,
        operationId,
        receipt: result.receipt,
        ...(accountOverride ? { accountOverride } : {}),
      },
    };
  } catch (error) {
    if (error instanceof HistorySecurityError || error instanceof MissingSourceAncestorError) {
      const safe = sanitizeProviderError(error);
      return { status: 409, body: { error: safe.message, code: error instanceof HistorySecurityError ? error.code : "source-ancestor-missing" } };
    }
    if (dependencies.recoverTransportReceipt !== false
      && (request.action === "kill" || request.action === "reconfigure" || request.action === "compact")
      && isRuntimeHostTransportFailure(error)) {
      /* The socket failed after the command may have reached the journal. The
         durable receipt decides whether structured control owns the response. */
      const durable = await client.operationStatus(operationId).catch(() => null);
      if (durable) {
        if (structuredKill && (!request.onlyIfIdle || durable.receipt.status === "delivered")
          && ["pending", "queued", "delivering", "applying", "delivered"].includes(durable.receipt.status)) {
          await fenceSends(durable.receipt.pendingSendIds ?? []);
        }
        /* The socket failed, the receipt did not: the command was accepted, so
           this is the same acceptance the success path attributes. */
        try { assertSwitchCurrent?.(); } catch { return { status: 409, body: { error: "account switch ownership changed" } }; }
        const accountOverride = attributeSwitch?.();
        (dependencies.kick ?? kickStructuredDeliveryQueue)();
        return {
          status: durable.receipt.status === "delivered" ? 200 : 202,
          body: {
            ok: true,
            structured: true,
            target: conversation.id,
            operationId: durable.operationId,
            receipt: durable.receipt,
            ...(accountOverride ? { accountOverride } : {}),
          },
        };
      }
    }
    return { status: 503, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}
