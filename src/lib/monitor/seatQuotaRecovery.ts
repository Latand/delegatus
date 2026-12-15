import { usageLimitDetail } from "./usageLimit";
import { MeasuredCache } from "@/lib/cacheTelemetry";
import { RegistryTransactionError } from "@/lib/agent/registryTransaction";
import crypto from "node:crypto";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { orchestratorRevocations, orchestratorSeatFor, orchestratorSeatForOrUnknown, orchestratorSeatIdentityForConversation } from "@/lib/orchestrator/seats";
import { agentRegistry, type RegistryConversation } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { accountProjectBindings, allowedAccountIdsForProject, type BindingEngine } from "@/lib/accounts/projectBindings";
import { accountQuotaVerdict, seatQuotaFreshWindows } from "@/lib/accounts/headlessSelection";
import { liveFreshObservation } from "@/lib/accounts/accountProjection";
import { listClaudeAccountsAsync } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import type { executeOrchestratorRotation, SeatLaunchAdmission } from "@/lib/orchestrator/seatCommand";
import { seatLaunchNeverDispatched, type OrchestratorSeat } from "@/lib/orchestrator/seatRecords";
import { SEND_SEAT_REVOKED_REASON } from "@/lib/orchestrator/seatChannel";
import { durableStageTurnEvidence, stageTurnEvidenceCurrent, type StageTurnEvidence } from "@/lib/pipelines/durableEvidence";
import { classifyProviderCondition } from "@/lib/pipelines/providerConditions";
import { runtimeHostClient } from "@/lib/runtime/client";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { idleContinuationDeliveryRetryEvidence, type StructuredMessageRequest } from "@/lib/runtime/structuredMessageDelivery";
import { StructuredDispatchDeferredError, StructuredSendRefusedError } from "@/lib/runtime/engineHost";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { SEAT_QUOTA_RECOVERY_ROLE } from "@/lib/runtime/recoveryNotices";
import { assertSeatTickWork, seatTickWorkRemainingMs, seatTickWorkSignal } from "./seatTickWork";
import { StateLockDeferredError, waitForStateLock } from "@/lib/state/lockWait";
import { effectiveSeatTickSettings, readSeatTickSettings } from "./seatTickSettings";
import type { SeatQuotaWaitReason } from "./types";

type Seat = { conversationId: string; seatEpoch: number; designatedAt: string };
export interface SeatQuotaObservation {
  engine: BindingEngine;
  model?: string | null;
  accountId: string;
  path: string;
  evidence: StageTurnEvidence;
  transcriptVerified?: false;
  request: { operationId: string; clientMessageId: string; createdAt: string } | null;
  capacity: "available" | "exhausted" | "unknown";
  observedAt: number | null;
  resetsAt: number | null;
  usedPercent?: number | null;
  quotaWindows?: ReturnType<typeof seatQuotaFreshWindows>;
  stillCurrent?: () => boolean;
  rotationOwner?: () => boolean;
  structuredTurn?: () => "idle" | "busy" | null;
}
export interface SeatQuotaObligation {
  version: 1;
  id: string;
  project: string;
  /** Current delivery destination. The originating cut stays bound to receiptSeat. */
  seat: Seat;
  receiptSeat?: Seat;
  accountId: string;
  cutAt: number;
  resetsAt: number | null;
  original: NonNullable<SeatQuotaObservation["request"]>;
  state: "owed" | "submitted" | "settled" | "cancelled" | "unresolved";
  reason: string;
  controlCursor: number;
  controlThrough?: number;
  capacityObservedAt: number;
}
export interface SeatQuotaRecoveryPorts {
  now(): number;
  seat(project: string): Seat | null;
  observe(project: string, seat: Seat, cutAt?: number): Promise<SeatQuotaObservation | null>;
  stopped(conversationId: string, since: string, cursor: number, through?: number): Promise<boolean | { stopped: boolean; cursor: number; complete: boolean; through?: number }>;
  current(observation: SeatQuotaObservation): boolean;
  send(request: StructuredMessageRequest, eligible: () => Promise<boolean>): Promise<void>;
  held(project: string): boolean;
  delivery?(row: SeatQuotaObligation): "absent" | "pending" | "delivered" | "failed" | "unknown"
    | Promise<"absent" | "pending" | "delivered" | "failed" | "unknown">;
  rotate?: typeof executeOrchestratorRotation;
  reconcilePendingRotation?(project: string, admission?: Pick<SeatLaunchAdmission, "replacementHold">): Promise<void>;
  /** Wait, bounded by the tick, for the launch a rotation dispatched under
      this key to settle; {@link awaitQuotaLaunchSettlement} by default. */
  awaitLaunch?(clientRequestId: string): Promise<void>;
  reportRotationWait?(detail: string, reason: SeatQuotaWaitReason): void;
}

/** Retained stop intents are read incrementally, at most one native page. */
export async function readSeatQuotaControlPage(client: Pick<RuntimeHostClient, "effectBatch">, conversationId: string, since: string, cursor: number, through?: number) {
  const page = await client.effectBatch(["runtime.kill-boundary", "runtime.interrupt-boundary", "runtime.stop-boundary"], cursor, { conversationId });
  let next = cursor;
  for (const effect of page) {
    if (through !== undefined && effect.eventSeq > through) break;
    if (!Number.isSafeInteger(effect.eventSeq) || effect.eventSeq <= cursor) throw new Error("seat quota control page did not advance");
    next = Math.max(next, effect.eventSeq);
    if (effect.payload.conversationId !== conversationId || effect.payload.origin === "system") continue;
    const at = typeof effect.payload.admittedAt === "string" ? Date.parse(effect.payload.admittedAt) : NaN;
    if (Number.isFinite(at) && at < Date.parse(since)) continue;
    if (effect.payload.origin !== "operator" || (effect.payload.originAuthenticated !== true && effect.payload.originAuthenticated !== 1)
      || !Number.isFinite(at)) throw new Error("seat quota control authorship unavailable; recovery withheld");
    return { stopped: true, cursor: next, complete: true };
  }
  const complete = page.length < 100 || through !== undefined && (page.at(-1)?.eventSeq ?? 0) >= through;
  return { stopped: false, cursor: complete && through !== undefined ? Math.max(next, through) : next, complete, through };
}

const digest = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
function filename(project: string): string { return statePath("seat-quota-recovery", `${digest(project)}.json`); }
function controlFilename(project: string): string { return statePath("seat-quota-recovery", `${digest(project)}.control.json`); }
export function seatRequestControlled(project: string, seat: Pick<Seat, "conversationId" | "seatEpoch">, since: string): boolean {
  return projectAliasKeys(project).some(key => controlledKey(key, seat, since));
}
function controlledKey(project: string, seat: Pick<Seat, "conversationId" | "seatEpoch">, since: string): boolean {
  let value: { seatEpoch: number; conversationId: string; at: string };
  try { value = JSON.parse(fs.readFileSync(controlFilename(project), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (!value || !Number.isSafeInteger(value.seatEpoch) || typeof value.conversationId !== "string" || !Number.isFinite(Date.parse(value.at))) {
    throw new Error("seat quota control evidence unreadable");
  }
  return value.seatEpoch === seat.seatEpoch && value.conversationId === seat.conversationId && Date.parse(value.at) >= Date.parse(since);
}

/** Persist operator intent before awaiting a native control, including one
 * that fails. The tombstone also fences a cut the ticker has not seen yet. */
export async function cancelSeatQuotaOnControl(conversationId: string): Promise<void> {
  const identity = orchestratorSeatIdentityForConversation(conversationId);
  if (!identity) return;
  const seat = orchestratorSeatFor(identity.project).active;
  if (seat?.conversationId !== conversationId || seat.seatEpoch !== identity.seatEpoch) return;
  const project = canonicalProject(identity.project);
  await withFileTransaction(filename(project), "seat quota control busy", () => {
    if (canonicalProject(project) !== project) throw new StructuredDispatchDeferredError("seat quota project changed");
    writeJsonDurably(controlFilename(project), { conversationId, seatEpoch: identity.seatEpoch, at: new Date().toISOString() });
    const row = readSeatQuotaObligation(identity.project);
    if (row && open(row) && row.seat.seatEpoch === identity.seatEpoch) {
      writeJsonDurably(filename(row.project), { ...row, state: "cancelled", reason: "explicit operator control" });
    }
  });
}

/** One latest obligation/tombstone per project, independent of bounded receipts
 * and engine sessions. Replacing it requires a different, later logical ask. */
export function readSeatQuotaObligation(project: string): SeatQuotaObligation | null {
  const rows = projectAliasKeys(project).map(readObligationKey).filter((row): row is SeatQuotaObligation => row !== null)
    .sort((a, b) => b.cutAt - a.cutAt);
  if (rows.length > 1 && rows[0]!.cutAt === rows[1]!.cutAt) throw new Error("conflicting seat quota obligations; recovery withheld");
  return rows[0] ?? null;
}
function readObligationKey(project: string): SeatQuotaObligation | null {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(filename(project), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  const row = raw as SeatQuotaObligation;
  if (!row || row.version !== 1 || row.project !== project || !row.seat
    || !Number.isSafeInteger(row.seat.seatEpoch) || typeof row.seat.conversationId !== "string"
    || !Number.isFinite(Date.parse(row.seat.designatedAt)) || typeof row.accountId !== "string"
    || !Number.isFinite(row.cutAt) || row.cutAt <= 0
    || row.resetsAt !== null && (!Number.isFinite(row.resetsAt) || row.resetsAt <= 0)
    || !row.original || typeof row.original.operationId !== "string" || !row.original.operationId
    || typeof row.original.clientMessageId !== "string" || !row.original.clientMessageId
    || !Number.isFinite(Date.parse(row.original.createdAt))
    || !["owed", "submitted", "settled", "cancelled", "unresolved"].includes(row.state) || typeof row.reason !== "string"
    || !Number.isSafeInteger(row.controlCursor) || row.controlCursor < 0
    || row.controlThrough !== undefined && (!Number.isSafeInteger(row.controlThrough) || row.controlThrough < row.controlCursor)
    || !Number.isFinite(row.capacityObservedAt) || row.capacityObservedAt < row.cutAt
    || row.receiptSeat !== undefined && (!Number.isSafeInteger(row.receiptSeat.seatEpoch)
      || typeof row.receiptSeat.conversationId !== "string" || !Number.isFinite(Date.parse(row.receiptSeat.designatedAt)))
    || row.id !== obligationId(row)) throw new Error("invalid seat quota obligation; recovery withheld");
  return row;
}
function obligationId(row: Pick<SeatQuotaObligation, "project" | "seat" | "cutAt" | "original"> & { receiptSeat?: Seat }): string {
  return `seat-quota-${digest([row.project, row.receiptSeat ?? row.seat, row.cutAt, row.original])}`;
}
const quotaRotationPrefix = (row: SeatQuotaObligation) => `quota-rotation-${digest(row.id)}-`;
/** Prepare credential reads outside the seat writer. The returned check joins
 * an automatic replacement's receipt to its current account, binding and quota evidence. */
export async function prepareSeatReplacementCapacityCheck(pending: OrchestratorSeat,
  launch: { conversationId: string; launchId?: string | null }) {
  const { intent, project, engine, model } = pending;
  const legacyQuota = /^quota-(reserve|rotation)-/.test(intent.clientRequestId);
  const legacySeatRotation = /^(?:seat-auth-|seat-autorotate-|seat-host-recovery-)/.test(intent.clientRequestId);
  const reservedAccount = intent.automaticReplacement?.quotaAccountId;
  const recheckCapacity = intent.automaticReplacement?.recheckCapacity === true;
  if (!reservedAccount && !legacyQuota && !legacySeatRotation && !recheckCapacity) return null;
  const policy = intent.automaticReplacement?.capacityPolicy ?? (reservedAccount || legacyQuota ? "quota" : "headroom");
  const ranking = "seat-recovery";
  const registry = agentRegistry();
  const initialReceipt = registry.spawnReceiptForClientAttempt(intent.clientRequestId);
  const target = reservedAccount ?? initialReceipt?.accountId;
  /* A provisional replacement whose launch names no account yet has nothing
     to recheck here; its launch's settlement confirms or rolls it back. */
  if (!target && intent.automaticReplacement?.provisional === true) return null;
  const revision = accountsCollectionRevision();
  // Re-run the same project selection across its full current pool. Restricting
  // this to the receipt account would let stale/unknown target evidence pass
  // while an allowed fallback now has verified headroom.
  const accounts = !target ? [] : engine === "claude" ? await listClaudeAccountsAsync()
    : engine === "codex" ? listCodexAccounts() : [];
  /* An automatic replacement chose its target with the incumbent's account
     (spent, or failing authentication) and every account an earlier launch of
     this replacement already tried set aside; the check at activation sets the
     same accounts aside, or one of them that still shows capacity would
     outrank the target it fell back to forever. */
  const fence = intent.automaticReplacement;
  const quotaKeyPrefix = /^quota-(?:rotation|reserve)-.+-[0-9a-f]{24}$/.test(intent.clientRequestId) ? intent.clientRequestId.slice(0, -24) : null;
  const unavailableIds = !fence ? [] : [
    registry.conversation(fence.conversationId as Parameters<typeof registry.conversation>[0])?.generations.at(-1)?.accountId ?? null,
    ...orchestratorSeatFor(project).history.flatMap(entry => {
      const earlier = entry.seat.intent;
      // Keys of one obligation share their prefix; a rolled-back activation
      // can carry its intent without the replacement fence.
      const sameObligation = quotaKeyPrefix !== null && earlier.clientRequestId !== intent.clientRequestId
        && earlier.clientRequestId.startsWith(quotaKeyPrefix);
      const sameFence = earlier.automaticReplacement?.conversationId === fence.conversationId
        && earlier.automaticReplacement.seatEpoch === fence.seatEpoch;
      if (!(sameObligation || sameFence) || seatLaunchNeverDispatched(earlier)) return [];
      const account = earlier.automaticReplacement?.quotaAccountId ?? registry.spawnReceiptForClientAttempt(earlier.clientRequestId)?.accountId;
      return account ? [account] : [];
    }),
  ].filter((id): id is string => !!id && id !== target);
  return (now: number) => {
    const receipt = registry.spawnReceiptForClientAttempt(intent.clientRequestId);
    const sameReceipt = receipt?.launchId === initialReceipt?.launchId && (!receipt || receipt.conversationId === launch.conversationId
      && receipt.engine === engine && receipt.accountId === target && receipt.membershipAdmitted !== false
      && (!launch.launchId || receipt.launchId === launch.launchId));
    const terminal = !!receipt && sameReceipt && receipt.state === "completed";
    if (legacyQuota || reservedAccount || policy === "quota") return { eligible: false, launchId: receipt?.launchId, terminal, affirmative: true };
    const selection = !!target && (engine === "claude" || engine === "codex") && sameReceipt
      && (!receipt || !receipt.rejection && receipt.state !== "failed" && receipt.state !== "conflicted")
      && revision === accountsCollectionRevision()
      ? selectProjectAccount({ project, engine, model, now, ranking, unavailableIds, preferredId: target,
        accounts, observations: registry.quotaObservations(engine), bindings: accountProjectBindings() }) : null;
    const eligible = selection?.kind === "available" && selection.accountId === target;
    // Only affirmative evidence ends a launch that already started: another
    // allowed account is the current pick, the target left the project's
    // pool, or its own fresh reading is spent. A pool-wide exhaustion is not
    // enough: it is reached when the target's own window is merely stale. A
    // stale window or a moved account revision is unverified and is read
    // again at the next settlement.
    const observations = engine === "claude" || engine === "codex" ? registry.quotaObservations(engine) : [];
    const allowed = !!target && (engine === "claude" || engine === "codex")
      ? allowedAccountIdsForProject(project, engine, accountProjectBindings()) : null;
    const affirmative = !eligible && !!target && (
      selection?.kind === "available" && selection.accountId !== null && selection.accountId !== target
      || allowed !== null && !allowed.includes(target)
      || accountQuotaVerdict(observations, target, now, model).capacity === "exhausted");
    return { eligible, launchId: receipt?.launchId, terminal, affirmative };
  };
}
function continuationKey(row: SeatQuotaObligation): string {
  const origin = row.receiptSeat ?? row.seat;
  return row.seat.conversationId === origin.conversationId
    ? row.id : `seat-quota-${digest([row.id, row.seat.conversationId])}`;
}
function requestControlled(row: SeatQuotaObligation): boolean {
  return seatRequestControlled(row.project, row.seat, row.original.createdAt)
    || !!row.receiptSeat && seatRequestControlled(row.project, row.receiptSeat, row.original.createdAt);
}
async function change(project: string, update: (row: SeatQuotaObligation | null) => SeatQuotaObligation | null) {
  const canonical = canonicalProject(project);
  return withFileTransaction(filename(canonical), "seat quota recovery busy", () => {
    assertSeatTickWork();
    if (canonicalProject(project) !== canonical) throw new StructuredDispatchDeferredError("seat quota project changed");
    const previous = readSeatQuotaObligation(project);
    const row = update(previous);
    if (row && row !== previous) writeJsonDurably(filename(row.project), row);
    return row;
  });
}
const sameSeat = (a: Seat | null, b: Seat) => !!a && a.conversationId === b.conversationId
  && a.seatEpoch === b.seatEpoch && a.designatedAt === b.designatedAt;
const open = (row: SeatQuotaObligation) => row.state === "owed" || row.state === "submitted";
const evidenceCache = new MeasuredCache<string, StageTurnEvidence>("evidence", "monitor/seatQuotaRecovery");
const changingAccount = (conversation: RegistryConversation) => !!conversation.switchHold
  || conversation.reconfigure?.status === "applying"
  || !!conversation.migration && !["committed", "rolled-back"].includes(conversation.migration.phase);
function cut(observation: SeatQuotaObservation): number | null {
  const { evidence } = observation;
  const message = evidence?.turn === "terminal" ? evidence.terminalProviderMessage : null;
  return message && classifyProviderCondition(observation.engine, message.errorClass, message.text).kind === "usage_limit"
    ? message.ts : null;
}
function quotaCutState(row: SeatQuotaObligation, observation: SeatQuotaObservation): "same" | "superseded" | "unknown" {
  const evidence = observation.evidence;
  if (observation.accountId !== row.accountId || evidence.externalPromptAfterCut || evidence.requestedCutOpen === false
    || evidence.turn === "terminal" && !evidence.terminalProviderMessage && (evidence.message?.ts ?? 0) > row.cutAt
    || (evidence.terminalProviderMessage?.ts ?? 0) > row.cutAt
    || evidence.turn === "busy" && (evidence.turnStartedAt ?? 0) > row.cutAt) return "superseded";
  return cut(observation) === row.cutAt && evidence.promptHistoryComplete === true ? "same" : "unknown";
}
/** Reject queued continuations from an older release, even after a reset. */
export async function seatQuotaDispatchGuard(_project: string, _ports?: SeatQuotaRecoveryPorts): Promise<() => void> {
  throw new StructuredSendRefusedError("Usage limit reached. Explicit continuation required.");
}

export async function prepareSeatQuotaDispatch(_operationId: string, _conversationId: string, project: string) {
  return seatQuotaDispatchGuard(project);
}

/** Capture the cut independently of the replacement decision. The intent's
 * launch prompt and the continuation have separate durable delivery receipts. */
async function captureQuotaCut(project: string, seat: Seat, observation: SeatQuotaObservation, ports: SeatQuotaRecoveryPorts) {
  const cutAt = cut(observation);
  const original = observation.request;
  if (cutAt === null || cutAt < Date.parse(seat.designatedAt) || !original
    || observation.evidence?.promptHistoryComplete !== true || observation.evidence.externalPromptAfterCut) {
    return readSeatQuotaObligation(project);
  }
  const proposed: SeatQuotaObligation = { version: 1, id: "", project: canonicalProject(project), seat, accountId: observation.accountId,
    cutAt, resetsAt: observation.evidence.terminalProviderMessage?.usageLimit?.resetsAt ?? observation.resetsAt,
    original, state: "owed", reason: "provider usage limit", controlCursor: 0, capacityObservedAt: cutAt };
  proposed.id = obligationId(proposed);
  return change(project, current => sameSeat(ports.seat(project), seat) && ports.current(observation)
    && !requestControlled(proposed) && (!current || current.cutAt < cutAt && current.original.operationId !== original.operationId
      && (!open(current) || current.state === "owed" && sameSeat(seat, current.seat)
        && quotaCutState(current, observation) === "superseded")) ? archiveUnresolved(current, proposed) : current);
}

function archiveUnresolved(current: SeatQuotaObligation | null, proposed: SeatQuotaObligation) {
  if (current?.state === "unresolved") {
    writeJsonDurably(statePath("seat-quota-recovery", `${current.id}.unresolved.json`), current);
  }
  return proposed;
}

/** Manual rotations can reach admission between ticker observations. */
export async function captureSeatQuotaBeforeReplacement(project: string, seat: Seat): Promise<void> {
  const ports = defaultSeatQuotaRecoveryPorts();
  if (!sameSeat(ports.seat(project), seat)) return;
  const observation = await ports.observe(project, seat);
  if (observation) await captureQuotaCut(project, seat, observation, ports);
}

function seatLineage(project: string, from: Seat, to: Seat): "successor" | "terminal" | "unknown" {
  if (to.conversationId === from.conversationId && to.designatedAt === from.designatedAt && to.seatEpoch > from.seatEpoch) return "successor";
  // Follow durable revocations, including a successor that was replaced again
  // before its first tick. Epoch ordering excludes unrelated re-designations.
  let previous = from.conversationId;
  const aliases = projectAliasKeys(project);
  for (const revocation of orchestratorRevocations()) {
    if (!aliases.includes(revocation.project) || revocation.seatEpoch < from.seatEpoch
      || revocation.seatEpoch >= to.seatEpoch || revocation.conversationId !== previous) continue;
    if (!revocation.successorConversationId) return "terminal";
    previous = revocation.successorConversationId;
  }
  return previous === to.conversationId ? "successor" : "unknown";
}

/** Driven by the authoritative-seat ticker. True reserves this check for
 * quota pressure or an unanswered request, including uncertain sends. */
export async function recoverSeatQuota(project: string, ports = defaultSeatQuotaRecoveryPorts()): Promise<boolean> {
  let row = readSeatQuotaObligation(project);
  const seat = ports.seat(project);
  if (row && open(row)) {
    const delivery = row.state === "submitted" ? await ports.delivery?.(row) : "absent";
    const prior = row;
    const lineage = seat && !sameSeat(seat, row.seat) ? seatLineage(project, row.seat, seat) : null;
    const transferred = lineage === "successor";
    // Previous releases could put this exact request in a quota launch
    // prompt. Keep its custody with that receipt through a rolling upgrade.
    const active = transferred && seat?.conversationId !== row.seat.conversationId ? orchestratorSeatFor(project).active : null;
    const legacy = active?.intent.clientRequestId.startsWith(quotaRotationPrefix(row))
      && active.mandate.includes(`Provider capacity interrupted the predecessor's unanswered request (operation ${row.original.operationId}, submission ${row.original.clientMessageId}).`)
      ? agentRegistry().spawnReceiptForClientAttempt(active.intent.clientRequestId) : null;
    const legacyDelivered = legacy && ["prompt-delivered", "path-pending", "completed"].includes(legacy.state);
    if (delivery === "delivered" || delivery === "failed" || requestControlled(row) || lineage === "terminal" || transferred) {
      row = await change(project, current => {
        if (!current || current.id !== prior.id || current.state !== prior.state || !sameSeat(current.seat, prior.seat)) return current;
        if (delivery === "delivered" || legacyDelivered) return { ...current, state: "settled", reason: "continuation delivered" };
        if (requestControlled(current) || delivery === "failed") {
          return { ...current, state: "cancelled", reason: delivery === "failed" ? "continuation failed" : "explicit operator control" };
        }
        if (!seat || !sameSeat(ports.seat(project), seat)) return current;
        if (lineage === "terminal") return { ...current, state: "unresolved", reason: "The original seat lineage ended with delivery unconfirmed." };
        if (seat.conversationId !== current.seat.conversationId && (delivery !== "absent" || legacy)) return current;
        return { ...current, seat, receiptSeat: current.receiptSeat ?? current.seat,
          state: seat.conversationId === current.seat.conversationId ? current.state : "owed" };
      });
    }
  }

  if (!seat || ports.held(project)) return !!row && open(row);
  let observation: SeatQuotaObservation | null;
  try {
    observation = await waitForStateLock("SqliteAgentRegistryStore.seat-quota.observe", async () => {
      assertSeatTickWork();
      if (!sameSeat(ports.seat(project), seat)) throw new StructuredSendRefusedError("seat rotated during observation retry");
      try { return await ports.observe(project, seat, row && (row.receiptSeat ?? row.seat).conversationId === seat.conversationId ? row.cutAt : undefined); }
      catch (error) {
        if (!(error instanceof RegistryTransactionError)) throw error;
        const deferred = new StateLockDeferredError("SqliteAgentRegistryStore.seat-quota.observe");
        deferred.cause = error;
        throw deferred;
      }
    }, { waitMs: Math.min(1_000, seatTickWorkRemainingMs() ?? 1_000), signal: seatTickWorkSignal() });
  } catch (error) {
    if (!(error instanceof StructuredSendRefusedError)) throw error;
    return !!row && open(row);
  }
  if (!sameSeat(ports.seat(project), seat)) return true;

  // Persist the cut before reconciling a launch that can replace this seat.
  if (observation && cut(observation) !== null && cut(observation) !== row?.cutAt) row = await captureQuotaCut(project, seat, observation, ports);
  if (row && open(row) && sameSeat(seat, row.seat)) {
    if (observation && quotaCutState(row, observation) === "superseded") {
      const prior = row;
      await change(project, current => current?.id === prior.id && sameSeat(ports.seat(project), seat)
        && ports.current(observation) ? { ...current, state: "settled", reason: "explicit continuation" } : current);
      return false;
    }
    const accounts = observation?.engine === "claude" ? await listClaudeAccountsAsync() : listCodexAccounts();
    const label = accounts.find(account => account.id === row?.accountId)?.label ?? "selected account";
    ports.reportRotationWait?.(usageLimitDetail("Orchestrator", label, row.resetsAt), "capacity");
    return true;
  }
  return !!observation && cut(observation) !== null && cut(observation) !== row?.cutAt;
}

export function recoverSeatQuotaFromTick(project: string, rotate: typeof executeOrchestratorRotation,
  reportRotationWait?: SeatQuotaRecoveryPorts["reportRotationWait"],
  ports: SeatQuotaRecoveryPorts = defaultSeatQuotaRecoveryPorts(),
  reconcilePendingRotation?: SeatQuotaRecoveryPorts["reconcilePendingRotation"]): Promise<boolean> {
  return recoverSeatQuota(project, { ...ports, rotate, reportRotationWait, reconcilePendingRotation });
}


export function defaultSeatQuotaRecoveryPorts(clientFor = runtimeHostClient,
  rotate?: typeof executeOrchestratorRotation): SeatQuotaRecoveryPorts {
  const registry = agentRegistry();
  const seatFor = (project: string): Seat | null => {
    const authority = orchestratorSeatForOrUnknown(project);
    if (!authority) throw new StructuredDispatchDeferredError("seat quota designation unreadable");
    const seat = authority.active;
    return seat?.conversationId && seat.path && seat.state === "active"
      ? { conversationId: seat.conversationId, seatEpoch: seat.seatEpoch, designatedAt: seat.designatedAt } : null;
  };
  return {
    rotate,
    now: Date.now, seat: seatFor, held: project => !!activeDrain()
      || !effectiveSeatTickSettings(readSeatTickSettings(project), Date.now(), 3_600_000).enabled,
    observe: async (project, seat, cutAt) => {
      const conversation = registry.conversation(seat.conversationId as ViewerConversationId);
      const generation = conversation?.generations.at(-1);
      if (!conversation || (conversation.engine !== "claude" && conversation.engine !== "codex") || !generation?.accountId) return null;
      if (changingAccount(conversation)) return null;
      const { engine } = conversation;
      const model = generation.launchProfile.model;
      // Named operator launches may remain the incumbent after an automatic
      // account-pool edit. The replacement selector still enforces bindings.
      const snapshot = registry.conversationDeliverySnapshot({ conversationId: seat.conversationId });
      if (registry.conversationMemberships(conversation.id).some(row => row.kind === "pipeline")) return null;
      const readEvidence = async (startedAt: string) => {
        const key = JSON.stringify([statePath("state.sqlite"), engine, generation.path, cutAt, startedAt]);
        let evidence = evidenceCache.get(key) ?? null;
        if (stageTurnEvidenceCurrent(evidence) !== true) {
          evidence = await durableStageTurnEvidence(engine, generation.path, undefined, startedAt, undefined, cutAt);
          if (evidence) {
            evidenceCache.set(key, evidence);
            while (evidenceCache.size > 64) evidenceCache.delete(evidenceCache.keys().next().value!);
          }
        }
        return evidence;
      };
      let evidence = await readEvidence(seat.designatedAt);
      const joinedEvidence = evidence;
      const failureAt = evidence?.terminalProviderMessage?.ts ?? 0;
      const requests = Object.values(snapshot.heldDeliveries).filter(row => row.conversationId === seat.conversationId
        && row.state === "delivered" && row.command.kind === "send" && row.command.origin?.role !== SEAT_QUOTA_RECOVERY_ROLE
        && (row.generationId === null || row.generationId === generation.id)
        && joinedEvidence?.turnStartedAt != null && Date.parse(row.createdAt) <= joinedEvidence.turnStartedAt
        && Date.parse(row.deliveredAt ?? "") >= joinedEvidence.turnStartedAt
        && Date.parse(row.createdAt) <= failureAt).sort((a, b) => (b.admissionSeq ?? 0) - (a.admissionSeq ?? 0) || b.createdAt.localeCompare(a.createdAt));
      const request = requests[0];
      // A separately admitted request owns its native turn, even if an older
      // quota cut still has no assistant output closing its chain. Our own
      // follow-up is excluded from the join above and cannot acquire a boundary.
      if (request && evidence?.turnStartedAt != null) {
        evidence = await readEvidence(new Date(evidence.turnStartedAt).toISOString());
      }
      if (stageTurnEvidenceCurrent(joinedEvidence) !== true || stageTurnEvidenceCurrent(evidence) !== true) evidence = null;
      const observations = registry.quotaObservations(engine);
      const sample = observations.find(row => row.accountId === generation.accountId);
      const now = Date.now();
      // Retain exhaustion confirmed when the durable live sample was taken,
      // even if no recovery check ran before it aged. Positive capacity still
      // requires freshness now; neither future nor unverified samples qualify.
      const sampleAt = Math.max(Date.parse(sample?.observedAt ?? ""), Date.parse(sample?.authCheckedAt ?? ""));
      const liveSample = sampleAt <= now && liveFreshObservation(sample, sampleAt);
      const quota = accountQuotaVerdict(observations, generation.accountId, liveSample ? sampleAt : now, model);
      const fresh = liveFreshObservation(sample, now);
      const quotaStamp = JSON.stringify(sample);
      const quotaWindows = seatQuotaFreshWindows(sample, now, model);
      return { engine, model, accountId: generation.accountId, path: generation.path,
        evidence: evidence ?? { turn: "unknown", message: null }, ...(evidence ? {} : { transcriptVerified: false as const }), quotaWindows,
        usedPercent: quotaWindows.length ? Math.max(...quotaWindows.map(window => window.usedPercent)) : null,
        request: evidence && request?.clientMessageId ? { operationId: request.command.operationId, clientMessageId: request.clientMessageId, createdAt: request.createdAt } : null,
        capacity: fresh && quota.capacity === "available" ? "available" : liveSample && quota.capacity === "exhausted" ? "exhausted" : "unknown",
        observedAt: quota.observedAt ? Date.parse(quota.observedAt) : null, resetsAt: quota.resetsAt,
        structuredTurn: () => {
          const entry = registry.hostEntry({ engine, sessionId: generation.id });
          if (!entry || entry.artifactPath !== generation.path || entry.accountId !== generation.accountId) return null;
          const host = entry.structuredHost;
          if (entry.pendingAction || entry.status === "starting" || entry.status === "handoff"
            || host?.activeTurnRef || host?.pendingPermissions?.length) return "busy";
          return failureAt > 0 && Date.parse(entry.updatedAt) >= failureAt && entry.status === "idle"
            && host?.process && entry.claimOwner && entry.claimEpoch === host.writerClaimEpoch ? "idle" : null;
        },
        rotationOwner: () => {
          // A reused transcript can contain a former account's cut. Only a
          // delivery attached to this generation can authorize replacement.
          if (!evidence || !request || request.generationId !== generation.id || joinedEvidence?.turnStartedAt == null
            || !(Date.parse(generation.createdAt) <= joinedEvidence.turnStartedAt)) return false;
          const retained = registry.heldDeliveryById(request.id);
          if (retained?.state !== "delivered" || retained.generationId !== generation.id
            || retained.command.operationId !== request.command.operationId) return false;
          const receipt = registry.spawnReceiptForHost({ engine, sessionId: generation.id });
          return !receipt?.accountId || receipt.accountId === generation.accountId;
        },
        stillCurrent: () => {
          const current = registry.conversation(seat.conversationId as ViewerConversationId);
          const latest = current?.generations.at(-1);
          return !!current && current.engine === engine && latest?.id === generation.id && latest.accountId === generation.accountId
            && latest.path === generation.path && latest.createdAt === generation.createdAt && latest.launchProfile.model === model
            && (!latest.quotaCustody || !latest.quotaCustody.endedAt && latest.quotaCustody.accountId === generation.accountId)
            && !changingAccount(current)
            && !registry.conversationMemberships(current.id).some(row => row.kind === "pipeline")
            && JSON.stringify(registry.quotaObservations(engine).find(row => row.accountId === generation.accountId)) === quotaStamp
            && (!fresh || liveFreshObservation(sample, Date.now()));
        } };
    },
    stopped: async (conversationId, since, cursor, through) => {
      const client = clientFor();
      if (!client) throw new Error("runtime control evidence unavailable");
      // The existing retained stop intents survive receipt compaction. Advance
      // one durable page per check instead of re-reading global stop history.
      const watermark = through ?? (await client.readSnapshot!("metadata")).snapshotSeq;
      if (!Number.isSafeInteger(watermark) || watermark < cursor) throw new Error("seat quota control watermark unavailable");
      return readSeatQuotaControlPage(client, conversationId, since, cursor, watermark);
    },
    current: observation => observation.stillCurrent?.() === true
      && (observation.transcriptVerified === false || stageTurnEvidenceCurrent(observation.evidence) === true),
    delivery: async row => {
      const key = continuationKey(row);
      const admission = registry.deliveryAdmissionForKey(row.seat.conversationId, key);
      if (admission.outcome === "not-executed") return "absent";
      if (admission.outcome !== "admitted") return "unknown";
      if (admission.state === "failed") {
        // The channel withdraws old epoch sends before marking them failed
        // with this reason. Their logical request remains owned by this row.
        if (registry.heldDeliveryById(admission.deliveryId)?.error === SEND_SEAT_REVOKED_REASON) return "absent";
        const retry = await idleContinuationDeliveryRetryEvidence(row.seat.conversationId, key, { client: clientFor });
        return retry === null ? "unknown" : retry ? "absent" : "failed";
      }
      return admission.state === "delivered" ? "delivered" : "pending";
    },
    send: async () => { throw new StructuredSendRefusedError("Explicit continuation required"); },
  };
}
