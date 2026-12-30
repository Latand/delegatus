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
import { accountProjectBindings, allowedAccountIdsForProject, fallbackAccountIdsForProject, type BindingEngine } from "@/lib/accounts/projectBindings";
import { accountQuotaVerdict, seatQuotaFreshWindows, seatQuotaTriggerUsedPercent, seatQuotaUsedPercent, SEAT_QUOTA_ROTATION_PERCENT } from "@/lib/accounts/headlessSelection";
import { liveFreshObservation } from "@/lib/accounts/accountProjection";
import { listClaudeAccountsAsync } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";
import { automaticSeatAccountIds, selectProjectAccount } from "@/lib/accounts/projectSelection";
import type { executeOrchestratorRotation, SeatCommandResult, SeatLaunchAdmission } from "@/lib/orchestrator/seatCommand";
import { seatLaunchNeverDispatched, type OrchestratorSeat } from "@/lib/orchestrator/seatRecords";
import { SEND_SEAT_REVOKED_REASON } from "@/lib/orchestrator/seatChannel";
import { automaticReplacementHold } from "@/lib/orchestrator/seatTurnFence";
import { durableStageTurnEvidence, stageTurnEvidenceCurrent, type StageTurnEvidence } from "@/lib/pipelines/durableEvidence";
import { classifyProviderCondition } from "@/lib/pipelines/providerConditions";
import { runtimeHostClient } from "@/lib/runtime/client";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { enqueueStructuredMessage, idleContinuationDeliveryRetryEvidence, type StructuredMessageRequest } from "@/lib/runtime/structuredMessageDelivery";
import { StructuredDispatchDeferredError, StructuredSendRefusedError } from "@/lib/runtime/engineHost";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { SEAT_QUOTA_RECOVERY_ROLE } from "@/lib/runtime/recoveryNotices";
import { assertSeatTickWork, seatTickWorkRemainingMs, seatTickWorkSignal } from "./seatTickWork";
import { StateLockDeferredError, waitForStateLock } from "@/lib/state/lockWait";
import { effectiveSeatTickSettings, readSeatTickSettings } from "./seatTickSettings";
import type { SeatProviderRefusal, SeatQuotaWaitReason, SeatWakeEvidence } from "./types";
import { claudeAccountWaitReason, claudeSeatLimitEpisode, endClaudeSeatLimitEpisodes, requestClaudeAccountDecision } from "@/lib/accounts/claudeAccountDecisions";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";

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
  /** The usage in the last reading, however old it is now. */
  lastPercent?: number | null;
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
  /** The first refusal of a stretch in which no turn was answered; absent when
      this obligation opened it. */
  episode?: SeatRefusalEpisode;
  /** The account's usage when the continuation was sent. */
  askedAtPercent?: number | null;
  /** The provider refused a turn after this obligation was settled. `percent`
      is the highest usage known to be refused: only a lower reading, or a reset
      named for after the refusal, says the account may answer again. */
  refusedAgain?: { at: number; accountId: string; percent: number | null };
}
interface SeatRefusalEpisode { id: string; refusedAt: number }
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
  /** Called on each check that read the seat's turn, and again when a refusal
      holds its wakes. */
  reportWakes?(evidence: SeatWakeEvidence): void;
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
function waitFilename(project: string): string { return statePath("seat-quota-recovery", `${digest(project)}.wait.json`); }
interface ProactiveQuotaWait {
  version: 1;
  project: string;
  seat: Seat;
  accountId: string;
  observedAt: number;
  usedPercent: number;
  windows?: ReturnType<typeof seatQuotaFreshWindows>;
}
function quotaWaitRecovered(wait: ProactiveQuotaWait, observation: SeatQuotaObservation): boolean {
  if (observation.capacity !== "available"
    || (observation.usedPercent ?? 100) >= SEAT_QUOTA_ROTATION_PERCENT) return false;
  const fresh = observation.quotaWindows;
  if (observation.accountId === wait.accountId && wait.windows?.length) return wait.windows.every(window => fresh?.some(current => current.window === window.window
    && current.observedAt > window.observedAt && current.usedPercent < SEAT_QUOTA_ROTATION_PERCENT));
  // Older rows recorded only the maximum. Require both general windows
  // before clearing one, since either could have triggered the alarm.
  if (fresh && !["session", "weekly"].every(window => fresh.some(sample => sample.window === window && sample.observedAt > wait.observedAt))) return false;
  return observation.observedAt !== null && observation.observedAt > wait.observedAt;
}
function readProactiveQuotaWaitKey(project: string): ProactiveQuotaWait | null {
  try {
    const row = JSON.parse(fs.readFileSync(waitFilename(project), "utf8")) as ProactiveQuotaWait;
    if (row?.version !== 1 || row.project !== project || !row.seat || !Number.isSafeInteger(row.seat.seatEpoch)
      || typeof row.seat.conversationId !== "string" || !Number.isFinite(Date.parse(row.seat.designatedAt))
      || typeof row.accountId !== "string" || !Number.isFinite(row.observedAt) || !Number.isFinite(row.usedPercent)
      || row.windows !== undefined && (!Array.isArray(row.windows) || row.windows.some(window => !window
        || typeof window.window !== "string" || !Number.isFinite(window.observedAt) || !Number.isFinite(window.usedPercent)))) {
      throw new Error("invalid proactive seat quota wait");
    }
    return row;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
function readProactiveQuotaWait(project: string): ProactiveQuotaWait | null {
  const rows = projectAliasKeys(project).map(readProactiveQuotaWaitKey).filter((row): row is ProactiveQuotaWait => row !== null)
    .sort((a, b) => b.observedAt - a.observedAt);
  if (rows.length > 1 && rows[0]!.observedAt === rows[1]!.observedAt
    && (rows[0]!.accountId !== rows[1]!.accountId || !sameSeat(rows[0]!.seat, rows[1]!.seat))) {
    throw new Error("conflicting proactive seat quota waits; recovery withheld");
  }
  return rows[0] ?? null;
}
async function setProactiveQuotaWait(project: string, value: ProactiveQuotaWait | null): Promise<void> {
  await withFileTransaction(waitFilename(project), "seat quota wait busy", () => {
    for (const alias of projectAliasKeys(project)) if (alias !== project) fs.rmSync(waitFilename(alias), { force: true });
    if (value) writeJsonDurably(waitFilename(project), value);
    else fs.rmSync(waitFilename(project), { force: true });
  });
}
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
    || row.episode !== undefined && (typeof row.episode?.id !== "string" || !Number.isFinite(row.episode.refusedAt))
    || row.askedAtPercent !== undefined && row.askedAtPercent !== null && !Number.isFinite(row.askedAtPercent)
    || row.refusedAgain !== undefined && (!Number.isFinite(row.refusedAgain?.at) || typeof row.refusedAgain.accountId !== "string"
      || row.refusedAgain.percent !== null && !Number.isFinite(row.refusedAgain.percent))
    || row.id !== obligationId(row)) throw new Error("invalid seat quota obligation; recovery withheld");
  return row;
}
function obligationId(row: Pick<SeatQuotaObligation, "project" | "seat" | "cutAt" | "original"> & { receiptSeat?: Seat }): string {
  return `seat-quota-${digest([row.project, row.receiptSeat ?? row.seat, row.cutAt, row.original])}`;
}
const quotaRotationPrefix = (row: SeatQuotaObligation) => `quota-rotation-${digest(row.id)}-`;
/** Fresh keys an automatic quota rotation may spend on one account whose
 * earlier launches provably never reached a host. */
export const QUOTA_ROTATION_REDISPATCH_LIMIT = 3;

/** The longest one tick waits for a replacement it dispatched to settle. A
 * structured launch answers 202 and starts in the background; without this
 * wait the tick ends with the incumbent seated even when the successor is up
 * a moment later, and a free target seats only at the next tick. */
export const QUOTA_LAUNCH_SETTLE_WAIT_MS = 45_000;
const QUOTA_LAUNCH_SETTLE_POLL_MS = 250;

/** Poll the launch receipt under one deadline inside the tick's own budget:
 * until it names a transcript, ends, or is left with no dispatcher. */
export async function awaitQuotaLaunchSettlement(clientRequestId: string): Promise<void> {
  const remaining = seatTickWorkRemainingMs();
  const budget = Math.max(0, Math.min(QUOTA_LAUNCH_SETTLE_WAIT_MS, remaining === undefined ? QUOTA_LAUNCH_SETTLE_WAIT_MS : remaining - 2_000));
  const deadline = performance.now() + budget;
  const signal = seatTickWorkSignal();
  for (;;) {
    const registry = agentRegistry();
    const receipt = registry.spawnReceiptForClientAttempt(clientRequestId);
    if (!receipt || receipt.artifactPath || receipt.state === "failed" || receipt.state === "conflicted" || receipt.state === "completed"
      || registry.spawnReceiptDispatchStranded(receipt)) return;
    if (signal?.aborted || performance.now() >= deadline) return;
    await new Promise(resolve => setTimeout(resolve, Math.min(QUOTA_LAUNCH_SETTLE_POLL_MS, Math.max(0, deadline - performance.now()))));
  }
}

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
  const ranking = policy === "quota" ? "seat" : "seat-recovery";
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
    const bindings = accountProjectBindings();
    const continuing = target && fence && ranking === "seat-recovery" && intent.clientRequestId.startsWith("seat-autorotate-")
      && (engine === "claude" || engine === "codex") && fallbackAccountIdsForProject(project, engine, bindings).includes(target)
      && registry.conversation(fence.conversationId as ViewerConversationId)?.generations.at(-1)?.accountId === target
      ? { requestedId: target, incumbentId: target, requireCapacity: true } : {};
    const selection = !!target && (engine === "claude" || engine === "codex") && sameReceipt
      && (!receipt || !receipt.rejection && receipt.state !== "failed" && receipt.state !== "conflicted")
      && revision === accountsCollectionRevision()
      ? selectProjectAccount({ project, engine, model, now, ranking, unavailableIds,
        accounts, observations: registry.quotaObservations(engine), bindings, ...continuing }) : null;
    const eligible = selection?.kind === "available" && selection.accountId === target;
    // Only affirmative evidence ends a launch that already started: another
    // allowed account is the current pick, the target left the project's
    // pool, or its own fresh reading is spent. A pool-wide exhaustion is not
    // enough: it is reached when the target's own window is merely stale. A
    // stale window or a moved account revision is unverified and is read
    // again at the next settlement.
    const observations = engine === "claude" || engine === "codex" ? registry.quotaObservations(engine) : [];
    const allowed = !!target && (engine === "claude" || engine === "codex")
      ? automaticSeatAccountIds({ project, engine, accounts: [{ id: target }], bindings, ranking, ...continuing }) : null;
    const targetUsed = target ? seatQuotaUsedPercent(observations.find(item => item.accountId === target), now, model) : null;
    const affirmative = !eligible && !!target && (
      selection?.kind === "available" && selection.accountId !== null && selection.accountId !== target
      || allowed !== null && !allowed.includes(target)
      || accountQuotaVerdict(observations, target, now, model).capacity === "exhausted"
      || policy === "quota" && targetUsed !== null && targetUsed >= SEAT_QUOTA_ROTATION_PERCENT);
    return { eligible, launchId: receipt?.launchId, terminal, affirmative };
  };
}
function continuationKey(row: SeatQuotaObligation): string {
  const origin = row.receiptSeat ?? row.seat;
  return row.seat.conversationId === origin.conversationId
    ? row.id : `seat-quota-${digest([row.id, row.seat.conversationId])}`;
}
/** The pending intent is a quota rotation whose admitted reservation lost
 * its dispatcher before anything started. */
function ownUndispatchedRotation(project: string): boolean {
  const key = orchestratorSeatFor(project).pending?.intent.clientRequestId;
  if (!key || !/^quota-(?:rotation|reserve)-/.test(key)) return false;
  const registry = agentRegistry();
  const receipt = registry.spawnReceiptForClientAttempt(key);
  return !!receipt && registry.spawnReceiptDispatchStranded(receipt);
}
function replacementPending(project: string): boolean {
  const slots = orchestratorSeatForOrUnknown(project);
  if (!slots) throw new StructuredDispatchDeferredError("seat replacement authority unavailable");
  return slots.pending !== null;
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
const episodeOf = (row: SeatQuotaObligation): SeatRefusalEpisode => row.episode ?? { id: row.id, refusedAt: row.cutAt };
/** Closes a settled obligation's stretch of refusals. */
const EPISODE_ENDED = "a later turn was answered or the seat changed";
const REFUSED_AGAIN = "a later turn was refused too";
const evidenceCache = new MeasuredCache<string, StageTurnEvidence>("evidence", "monitor/seatQuotaRecovery");
const changingAccount = (conversation: RegistryConversation) => !!conversation.switchHold
  || conversation.reconfigure?.status === "applying"
  || !!conversation.migration && !["committed", "rolled-back"].includes(conversation.migration.phase);
async function stopped(row: SeatQuotaObligation, ports: SeatQuotaRecoveryPorts): Promise<boolean> {
  const answer = await ports.stopped((row.receiptSeat ?? row.seat).conversationId, row.original.createdAt, row.controlCursor, row.controlThrough);
  if (answer === true || typeof answer === "object" && answer.stopped) {
    await change(row.project, current => current?.id === row.id && open(current)
      ? { ...current, state: "cancelled", reason: "operator control" } : current);
    return true;
  }
  if (answer === false) return false;
  if (!Number.isSafeInteger(answer.cursor) || answer.cursor < row.controlCursor
    || answer.through !== undefined && (!Number.isSafeInteger(answer.through) || answer.through < answer.cursor)) throw new Error("seat quota control cursor invalid");
  const controlThrough = answer.complete ? undefined : answer.through;
  let accepted = false;
  await change(row.project, current => {
    // The cursor and watermark describe one scan. An older page cannot
    // overwrite a later scan, even after its effects have been compacted.
    if (current?.id !== row.id || !open(current) || current.controlCursor !== row.controlCursor
      || current.controlThrough !== row.controlThrough) return current;
    accepted = true;
    return { ...current, controlCursor: answer.cursor, controlThrough };
  });
  if (!accepted) throw new StructuredDispatchDeferredError("seat quota control scan advanced; retry with current revision");
  if (!answer.complete && !answer.stopped) throw new StructuredDispatchDeferredError("seat quota control history still being verified");
  return answer.stopped;
}
async function notePendingControlScan(row: SeatQuotaObligation): Promise<void> {
  await change(row.project, current => current?.id === row.id && open(current) && sameSeat(current.seat, row.seat)
    && current.controlThrough !== undefined ? { ...current, reason: "control history verification pending; original request retained" } : current);
}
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
function eligible(row: SeatQuotaObligation, observation: SeatQuotaObservation, now: number): boolean {
  // An elapsed label never overrides newer evidence that capacity is exhausted.
  if (observation.capacity === "exhausted" && (row.resetsAt === null || observation.observedAt === null
    || observation.observedAt >= row.resetsAt * 1000 || observation.resetsAt === null
    || observation.resetsAt * 1000 > now)) return false;
  return row.resetsAt !== null && now >= row.resetsAt * 1000
    || observation.capacity === "available" && observation.observedAt !== null && observation.observedAt > row.capacityObservedAt;
}
/** When the provider says the refused account answers again, if it says so. */
function namedReset(observation: SeatQuotaObservation): number | null {
  return observation.evidence.terminalProviderMessage?.usageLimit?.resetsAt ?? observation.resetsAt;
}
/** The last reading shows the account spent, and its reset has not passed. */
function spent(observation: SeatQuotaObservation, now: number): boolean {
  const reset = observation.resetsAt === null ? null : observation.resetsAt * 1000;
  return observation.capacity === "exhausted"
    && !(reset !== null && now >= reset && observation.observedAt !== null && observation.observedAt < reset);
}
/** Whether an account that refused a continuation may answer again. Another
 * reading like the one it was refused on proves nothing. */
function answersAgain(again: NonNullable<SeatQuotaObligation["refusedAgain"]>, observation: SeatQuotaObservation, now: number): boolean {
  if (again.accountId !== observation.accountId) return true;
  if (spent(observation, now)) return false;
  const reset = namedReset(observation);
  return reset !== null && reset * 1000 > again.at && now >= reset * 1000
    || observation.capacity === "available" && observation.observedAt !== null && observation.observedAt > again.at
      && observation.usedPercent != null && observation.usedPercent < (again.percent ?? SEAT_QUOTA_ROTATION_PERCENT);
}
/** The refusal that holds the seat's wakes when no request is owed: a turn
 * refused after its continuation, or one whose request is unknown while the
 * account reads as spent. */
function unansweredRefusal(row: SeatQuotaObligation | null, seat: Seat, observation: SeatQuotaObservation, now: number): SeatProviderRefusal | null {
  const refusedAt = cut(observation);
  if (refusedAt === null) return null;
  const reset = namedReset(observation);
  const refusal = { cause: "limit" as const, conversationId: seat.conversationId, engine: observation.engine, accountId: observation.accountId,
    resetsAt: reset !== null && reset * 1000 > refusedAt ? reset : null };
  if (row?.state === "settled" && row.seat.conversationId === seat.conversationId) {
    if (row.cutAt >= refusedAt) return null;
    const again = row.refusedAgain?.at === refusedAt ? row.refusedAgain : { at: refusedAt, accountId: observation.accountId, percent: null };
    if (answersAgain(again, observation, now)) return null;
    const { id, refusedAt: since } = episodeOf(row);
    return { ...refusal, episode: id, refusedAt: since };
  }
  // The account changed after this refusal, so it says nothing about the new one.
  if (row?.cutAt === refusedAt && row.accountId !== observation.accountId) return null;
  return spent(observation, now) ? { ...refusal, episode: `cut-${seat.conversationId}-${refusedAt}`, refusedAt } : null;
}
function quotaAccountAllowed(project: string, observation: SeatQuotaObservation): boolean {
  const allowed = allowedAccountIdsForProject(project, observation.engine, accountProjectBindings());
  return allowed === null || allowed.includes(observation.accountId);
}

function continuationCapacity(row: SeatQuotaObligation, observation: SeatQuotaObservation, now: number): boolean {
  if (observation.transcriptVerified === false) return false;
  if (row.seat.conversationId === (row.receiptSeat ?? row.seat).conversationId) return eligible(row, observation, now);
  return observation.evidence.turn !== "busy" && observation.structuredTurn?.() !== "busy"
    && (observation.accountId === row.accountId ? eligible(row, observation, now) : observation.capacity === "available");
}
function quotaRead<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    if (error instanceof StructuredSendRefusedError || error instanceof StructuredDispatchDeferredError) throw error;
    throw new StructuredDispatchDeferredError(error instanceof Error ? error.message : "seat quota authority unreadable");
  }
}

async function retainExhaustion(project: string, row: SeatQuotaObligation, observation: SeatQuotaObservation, ports: SeatQuotaRecoveryPorts) {
  if (observation.accountId !== row.accountId || observation.capacity !== "exhausted"
    || observation.observedAt === null || observation.observedAt <= row.capacityObservedAt) return row;
  const observedAt = observation.observedAt;
  return change(project, current => current?.id === row.id && open(current) && observedAt > current.capacityObservedAt
    && sameSeat(ports.seat(project), row.seat) && ports.current(observation)
    ? { ...current, capacityObservedAt: observedAt, resetsAt: observation.resetsAt !== null
      && observation.resetsAt * 1000 > observedAt ? observation.resetsAt : null } : current);
}

/** Reads are outside the store transaction. The final synchronous check is
 * carried into the host's own pre-write authorization callback. */
export async function seatQuotaDispatchGuard(project: string, ports = defaultSeatQuotaRecoveryPorts()): Promise<() => void> {
  const row = readSeatQuotaObligation(project);
  if (!row || !open(row) || !sameSeat(ports.seat(project), row.seat)) throw new StructuredSendRefusedError("seat quota recovery cancelled");
  if (replacementPending(project)) throw new StructuredDispatchDeferredError("seat replacement is pending");
  const transferred = row.receiptSeat !== undefined && row.receiptSeat.conversationId !== row.seat.conversationId;
  const observation = await ports.observe(project, row.seat, transferred ? undefined : row.cutAt);
  if (!observation) throw new StructuredDispatchDeferredError("seat quota evidence unavailable");
  if (!transferred) {
    await retainExhaustion(project, row, observation, ports);
    const state = quotaCutState(row, observation);
    if (state === "superseded") throw new StructuredSendRefusedError("seat quota request answered or superseded");
    if (state === "unknown") throw new StructuredDispatchDeferredError("seat quota turn evidence unverified");
  }
  if (await stopped(row, ports)) throw new StructuredSendRefusedError("seat quota recovery cancelled by control");
  const assertAccountAllowed = () => {
    if (!quotaAccountAllowed(project, observation)) {
      throw new StructuredSendRefusedError("seat quota continuation account is no longer allowed for this project");
    }
  };
  assertAccountAllowed();
  const assert = () => quotaRead(() => {
    const current = readSeatQuotaObligation(project);
    if (!current || current.id !== row.id || !open(current) || !sameSeat(ports.seat(project), row.seat)) {
      throw new StructuredSendRefusedError("seat quota authority changed");
    }
    if (requestControlled(current)) throw new StructuredSendRefusedError("seat quota recovery cancelled by operator");
    assertAccountAllowed();
    if (replacementPending(project)) throw new StructuredDispatchDeferredError("seat replacement is pending");
    if (ports.held(project) || !ports.current(observation) || !continuationCapacity(current, observation, ports.now())) {
      throw new StructuredDispatchDeferredError("seat quota recovery evidence changed or capacity exhausted");
    }
  });
  assert();
  return assert;
}

/** The durable delivery identity must name this obligation, including a retry
 * the delivery layer proved never executed. An origin tag alone grants none. */
export async function prepareSeatQuotaDispatch(operationId: string, conversationId: string, project: string): Promise<() => void> {
  const guard = await seatQuotaDispatchGuard(project);
  const assert = () => quotaRead(() => {
    guard();
    const row = readSeatQuotaObligation(project)!;
    const snapshot = agentRegistry().deliverySnapshotForOperation(operationId);
    const delivery = Object.values(snapshot.heldDeliveries).find(item => item.command.operationId === operationId);
    if (!delivery) throw new StructuredDispatchDeferredError("seat quota delivery identity unavailable");
    if (row.seat.conversationId !== conversationId || delivery.clientMessageId !== continuationKey(row)
      || delivery.conversationId !== conversationId || delivery.command.origin?.role !== SEAT_QUOTA_RECOVERY_ROLE) {
      throw new StructuredSendRefusedError("seat quota delivery identity changed");
    }
  });
  assert();
  return assert;
}

/** Every quota path shares the seat intent, predecessor fence and account
 * re-admission. A terminal launch falls back to waiting for the reset.
 * `without` names why the seat may move with no attributed request: usage at
 * the threshold, or a refusal nobody owes a request for. */
async function rotateQuotaSeat(project: string, seat: Seat, observation: SeatQuotaObservation,
  ports: SeatQuotaRecoveryPorts, row?: SeatQuotaObligation, without?: "threshold" | "refusal"): Promise<void> {
  const rotate = ports.rotate;
  if (!rotate) return;
  const report = ports.reportRotationWait;
  if (row && (observation.request?.operationId !== row.original.operationId || !observation.rotationOwner?.())) {
    report?.("The failed request could not be tied to the current account and host generation.", "custody");
    return;
  }
  const { engine, accountId } = observation;
  const slots = orchestratorSeatFor(project);
  if (!sameSeat(ports.seat(project), seat)) return;
  const model = observation.model ?? slots.active?.model;
  const prefix = row ? quotaRotationPrefix(row) : `quota-reserve-${digest([project, seat])}-`;
  /* One key per account and attempt. A launch that provably never reached a
     host (no admitted reservation, or a reservation nobody dispatched) leaves
     the account untried, so the next attempt uses a fresh key: the old key's
     failed receipt would answer every replay of it as failed. Any other
     terminal outcome under the current key marks the account failed for
     this obligation. */
  const attemptKey = (id: string, attempt: number) => `${prefix}${digest(attempt ? `${id}#${attempt}` : id).slice(0, 24)}`;
  const keyFor = (id: string) => {
    const history = orchestratorSeatFor(project).history;
    let attempt = 0;
    while (attempt < QUOTA_ROTATION_REDISPATCH_LIMIT && history.some(entry => entry.seat.intent.clientRequestId === attemptKey(id, attempt)
      && seatLaunchNeverDispatched(entry.seat.intent))) attempt += 1;
    return attemptKey(id, attempt);
  };
  const ownsKey = (id: string, key: string) => Array.from({ length: QUOTA_ROTATION_REDISPATCH_LIMIT + 1 }, (_, attempt) => attemptKey(id, attempt)).includes(key);
  // The account catalog can consult credentials. Resolve it before the
  // reservation lock, and refuse a replay of that snapshot after a mutation.
  const accountRevision = accountsCollectionRevision();
  const accounts = engine === "claude" ? await listClaudeAccountsAsync() : listCodexAccounts();
  const pick = (pendingKey?: string) => {
    if (accountRevision !== accountsCollectionRevision()) return null;
    const requestedId = pendingKey ? accounts.find(account => ownsKey(account.id, pendingKey))?.id : undefined;
    if (pendingKey && !requestedId) return null;
    const history = orchestratorSeatFor(project).history;
    const failed = accounts.filter(account => history.some(entry => entry.seat.intent.clientRequestId === keyFor(account.id)))
      .map(account => account.id);
    return selectProjectAccount({ project, engine, model, now: ports.now(), ranking: "seat",
      requestedId, requireCapacity: !!requestedId, accounts,
      observations: agentRegistry().quotaObservations(engine), bindings: accountProjectBindings(), unavailableIds: [accountId, ...failed] });
  };
  const current = () => {
    assertSeatTickWork();
    if (canonicalProject(project) !== project || ports.held(project) || !sameSeat(ports.seat(project), seat)
      || !ports.current(observation)) return false;
    if (without) return true;
    const latest = readSeatQuotaObligation(project);
    return !!row && observation.rotationOwner?.() === true && !requestControlled(row)
      && latest?.id === row.id && latest.state === "owed" && row.cutAt <= ports.now()
      && (!eligible(latest, observation, ports.now()) || !quotaAccountAllowed(project, observation));
  };
  if (!current()) return;
  const pendingKey = slots.pending?.intent.clientRequestId;
  if (pendingKey && !pendingKey.startsWith(prefix)) {
    report?.("Another seat replacement is pending.", "pending");
    return;
  }
  const selection = pick(pendingKey);
  const target = selection?.kind === "available" ? selection.accountId : null;
  if (without === "threshold") {
    const previous = readProactiveQuotaWait(project);
    const windows = new Map((previous && sameSeat(seat, previous.seat) && previous.accountId === accountId
      ? previous.windows ?? [] : []).map(value => [value.window, value]));
    for (const window of observation.quotaWindows ?? []) {
      if (window.usedPercent >= SEAT_QUOTA_ROTATION_PERCENT) windows.set(window.window, window);
    }
    if (!previous || !sameSeat(seat, previous.seat) || previous.accountId !== accountId
      || [...windows.values()].some(window => !previous.windows?.some(before => before.window === window.window && before.observedAt === window.observedAt))) {
      await setProactiveQuotaWait(project, { version: 1, project, seat, accountId,
        observedAt: observation.observedAt ?? ports.now(), usedPercent: observation.usedPercent ?? 0, windows: [...windows.values()] });
    }
  }
  if (!target) {
    const reset = selection?.kind === "exhausted" && selection.resetsAt !== null
      ? ` Earliest known reset: ${new Date(selection.resetsAt * 1000).toISOString()}.` : "";
    report?.(`No allowed account has verified capacity below ${SEAT_QUOTA_ROTATION_PERCENT}% usage. Waiting for fresh capacity or a provider reset.${reset}`, "no-candidate");
    return;
  }
  const clientRequestId = keyFor(target);
  const { conversationId, seatEpoch } = seat;
  const replacementHold = (phase?: "activation"): SeatCommandResult | null => {
    const authority = orchestratorSeatFor(project);
    const receipt = agentRegistry().spawnReceiptForClientAttempt(clientRequestId);
    /* A reservation that nothing ever dispatched is about to start from a
       replay: its target is chosen again, as for a fresh one, before it gains
       dispatch custody. One that is already dispatching keeps its account. */
    const undispatched = phase !== "activation" && !!receipt && agentRegistry().spawnReceiptDispatchStranded(receipt);
    const admitted = phase === "activation" || !!receipt && receipt.membershipAdmitted !== false && receipt.state === "starting" && !undispatched;
    const pending = authority.pending?.intent.clientRequestId;
    if (!sameSeat(ports.seat(project), seat)
      || !admitted && (!current() || pending && pending !== clientRequestId)) {
      return { status: 409, body: { code: "quota_rotation_held", error: "seat quota rotation evidence changed" } };
    }
    if (!admitted) {
      const currentSelection = pick(pending);
      if (currentSelection?.kind !== "available" || currentSelection.accountId !== target) {
        return { status: 409, body: { code: "quota_rotation_held", error: "seat quota rotation evidence changed" } };
      }
    }
    const structuredTurn = observation.structuredTurn?.();
    if (observation.transcriptVerified === false || !ports.current(observation) || observation.evidence.turn === "busy" || structuredTurn === "busy") {
      return { status: 409, body: { code: "rotation_turn_unsettled", error: "seat transcript still has an open turn" } };
    }
    // The host can close the attributed provider turn before inventory has
    // projected it. The current writer's idle acknowledgement and the
    // still-current native cut together give the same affirmative boundary.
    const registry = agentRegistry();
    const projection = registry.seatTickConversation(conversationId);
    if (row && structuredTurn === "idle" && projection?.turn.state === "unknown" && ports.current(observation)) return null;
    const hold = automaticReplacementHold(conversationId, { registry: () => ({ seatTickConversation: () => projection }) });
    if (hold instanceof Promise) throw new Error("quota rotation turn evidence must be synchronous");
    return hold;
  };
  const hold = replacementHold();
  if (hold) {
    if (hold.body.code === "rotation_turn_unsettled") {
      if (observation.transcriptVerified === false) report?.("Waiting to verify the incumbent turn before replacing the seat.", "evidence");
      else report?.("Waiting for the incumbent turn to finish before replacing the seat.", "turn");
    }
    return;
  }
  const result = await rotate({ project, engine, model: model ?? undefined, accountId: target, clientRequestId, expectedIncumbentSeatEpoch: seatEpoch,
    handoffNotes: without === "threshold"
      ? `Automatic replacement at the provider usage threshold of ${SEAT_QUOTA_ROTATION_PERCENT}%.`
      : "Automatic replacement after a provider quota refusal." },
  undefined, null, {
    autonomous: true, automaticReplacement: { conversationId, seatEpoch, quotaAccountId: target }, replacementHold,
    prepareAccount: actual => () => {
      if (actual !== target || replacementHold()) throw new StructuredDispatchDeferredError("seat quota rotation account or authority changed before reservation");
    },
  });
  /* An accepted launch that has not seated yet settles within this tick when
     it can: wait for its receipt, then reconcile the intent onto it. */
  if (result.status === 202 && sameSeat(ports.seat(project), seat)
    && orchestratorSeatFor(project).pending?.intent.clientRequestId === clientRequestId) {
    await (ports.awaitLaunch ?? awaitQuotaLaunchSettlement)(clientRequestId);
    if (sameSeat(ports.seat(project), seat)) await ports.reconcilePendingRotation?.(project, { replacementHold });
  }
  if (!sameSeat(ports.seat(project), seat)) return;
  if (result.body.code === "rotation_turn_unsettled" || result.body.code === "rotation_turn_changed_after_launch") {
    report?.("Waiting for the incumbent turn to finish before replacing the seat.", "turn");
  } else if (result.status >= 400) report?.("Seat replacement could not be admitted. The current seat retains its authority.", "admission");
  else report?.("Seat replacement is pending.", "pending");
}

/** Capture the cut independently of the replacement decision. The intent's
 * launch prompt and the continuation have separate durable delivery receipts. */
async function captureQuotaCut(project: string, seat: Seat, observation: SeatQuotaObservation, ports: SeatQuotaRecoveryPorts) {
  const cutAt = cut(observation);
  const original = observation.request;
  if (cutAt === null || cutAt < Date.parse(seat.designatedAt)) return readSeatQuotaObligation(project);
  if (!original || observation.evidence?.promptHistoryComplete !== true || observation.evidence.externalPromptAfterCut) {
    return noteRefusalAfterSettlement(project, seat, observation, cutAt, ports);
  }
  const proposed: SeatQuotaObligation = { version: 1, id: "", project: canonicalProject(project), seat, accountId: observation.accountId,
    cutAt, resetsAt: observation.evidence.terminalProviderMessage?.usageLimit?.resetsAt ?? observation.resetsAt,
    original, state: "owed", reason: "provider usage limit", controlCursor: 0, capacityObservedAt: cutAt };
  proposed.id = obligationId(proposed);
  const row = await change(project, current => {
    if (!(sameSeat(ports.seat(project), seat) && ports.current(observation)
      && !requestControlled(proposed) && (!current || current.cutAt < cutAt && current.original.operationId !== original.operationId
        && (!open(current) || current.state === "owed" && sameSeat(seat, current.seat)
          && quotaCutState(current, observation) === "superseded")))) return current;
    /* Another request refused before the account answered anything belongs to
       the stretch the operator already knows about. */
    const same = current?.seat.conversationId === seat.conversationId && observation.evidence.requestedCutOpen !== false
      && (current.state === "owed" ? current.accountId : current.state === "settled" ? current.refusedAgain?.accountId : null) === observation.accountId;
    return archiveUnresolved(current, same ? { ...proposed, episode: episodeOf(current) } : proposed);
  });
  return row?.state === "settled" && row.cutAt < cutAt ? noteRefusalAfterSettlement(project, seat, observation, cutAt, ports) : row;
}

/** The follow-up is never sent twice for its own failure. A refusal newer than
 * the settled obligation is kept on it, with the usage it was refused at. */
async function noteRefusalAfterSettlement(project: string, seat: Seat, observation: SeatQuotaObservation, cutAt: number, ports: SeatQuotaRecoveryPorts) {
  return change(project, current => {
    if (current?.state !== "settled" || current.seat.conversationId !== seat.conversationId || current.cutAt >= cutAt
      || !sameSeat(ports.seat(project), seat) || !ports.current(observation)) return current;
    const known = current.refusedAgain?.at === cutAt ? current.refusedAgain : null;
    // After an answered turn this is a new stretch, announced under its own id.
    const fresh = !known && current.reason === EPISODE_ENDED;
    const again = known ? { ...known } : { at: cutAt, accountId: observation.accountId, percent: fresh ? null : current.askedAtPercent ?? null };
    const used = observation.usedPercent ?? null;
    if (again.accountId === observation.accountId && used !== null && observation.observedAt !== null && observation.observedAt > cutAt
      && used > (again.percent ?? -1) && !answersAgain(again, observation, ports.now())) again.percent = used;
    return known && known.percent === again.percent ? current : { ...current, reason: REFUSED_AGAIN, refusedAgain: again,
      ...(fresh ? { episode: { id: `cut-${seat.conversationId}-${cutAt}`, refusedAt: cutAt } } : {}) };
  });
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

/** Driven by the authoritative-seat ticker. True holds the seat's wakes: the
 * provider refused its account and nothing since says it would answer, or a
 * replacement is on its way. Usage alone never holds them, whether or not
 * another account could take the seat. */
export async function recoverSeatQuota(project: string, ports = defaultSeatQuotaRecoveryPorts()): Promise<boolean> {
  let row = readSeatQuotaObligation(project);
  const seat = ports.seat(project);
  const proactiveWait = readProactiveQuotaWait(canonicalProject(project));
  let waiting = !!proactiveWait && sameSeat(seat, proactiveWait.seat);
  if (proactiveWait && seat && !waiting) await setProactiveQuotaWait(canonicalProject(project), null);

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
  if (observation && cut(observation) !== null) row = await captureQuotaCut(project, seat, observation, ports);
  if (replacementPending(project)) {
    await ports.reconcilePendingRotation?.(project);
    if (!sameSeat(ports.seat(project), seat)) return true;
    /* This recovery's own reservation that nothing dispatched is not another
       replacement: only a replay of its key can start it, and that replay is
       the rotation below, which re-admits its target first. */
    if (replacementPending(project) && !ownUndispatchedRotation(project)) {
      ports.reportRotationWait?.("Another seat replacement is pending.", "pending");
      return true;
    }
  }
  if (!observation) return !!row && open(row);
  const { evidence } = observation;
  const answeredAt = evidence.turn === "terminal" && !evidence.terminalProviderMessage ? evidence.message?.ts ?? null : null;
  ports.reportWakes?.({ kind: "turn", conversationId: seat.conversationId, accountId: observation.accountId, answeredAt });
  /* The form of a refused Claude seat ends on the same evidence as the stop,
     whatever became of the obligation: cancelled, failed or never recorded.
     Any output after the refusal counts: a later request may have started, or
     been refused, before a check could see the answered turn as the last one. */
  const outputAt = evidence.lastAgentOutputAt ?? 0;
  endClaudeSeatLimitEpisodes(projectAliasKeys(project), (work, accountId, refusedAt) => work.conversationId !== seat.conversationId
    || accountId !== observation.accountId || Math.max(answeredAt ?? 0, outputAt) > refusedAt, "the seat's account answered or the seat changed", ports.now());
  if (row?.state === "settled" && row.reason !== EPISODE_ENDED
    && (row.seat.conversationId !== seat.conversationId || (answeredAt ?? 0) > Math.max(row.cutAt, row.refusedAgain?.at ?? 0))) {
    const ended = row;
    row = await change(project, current => current?.id === ended.id && current.state === "settled"
      ? { ...current, reason: EPISODE_ENDED, refusedAgain: undefined } : current);
  }
  if (waiting && proactiveWait && quotaWaitRecovered(proactiveWait, observation)) {
    await setProactiveQuotaWait(canonicalProject(project), null);
    waiting = false;
  }
  const threshold = (observation.usedPercent ?? 0) >= SEAT_QUOTA_ROTATION_PERCENT;
  /* Operator decision, 2026-12-19: a Claude seat never rotates to another
     Claude account by itself. At the threshold it stays and keeps working; a
     quota refusal waits for the account's reset and asks the operator in a
     decision form, whose answer can rotate the seat by hand. */
  const claudeStays = observation.engine === "claude";
  const rotate = claudeStays ? undefined : ports.rotate;
  if (claudeStays && waiting) {
    await setProactiveQuotaWait(canonicalProject(project), null);
    waiting = false;
  }
  let owed = row && open(row) ? row : null;
  let ready = false;
  let controlVerified = false;
  let refusedAgain = false;
  /* Advance the finite control scan while capacity is held, and decide whether
     the retained request can continue on this account. */
  const verifyContinuation = async (verifying: SeatQuotaObligation) => {
    const delivery = verifying.state === "submitted" ? await ports.delivery?.(verifying) : "absent";
    let verified = false;
    if (delivery === "absent" || delivery === undefined) {
      try {
        if (await stopped(verifying, ports)) return { owed: null, controlVerified: false, ready: false };
        verified = true;
      } catch (error) {
        if (!(error instanceof StructuredDispatchDeferredError)) throw error;
        await notePendingControlScan(verifying);
      }
    }
    return { owed: verifying, controlVerified: verified, ready: verified && continuationCapacity(verifying, observation, ports.now())
      && quotaAccountAllowed(project, observation) };
  };
  /* A fresh threshold rotation can transfer custody without dispatching a
     replay, so it is tried before the control scan. */
  const rotateFirst = !!rotate && (threshold || waiting);
  if (owed && sameSeat(seat, owed.seat)) {
    const transferred = owed.receiptSeat !== undefined && owed.receiptSeat.conversationId !== seat.conversationId;
    const state = transferred ? "same" : quotaCutState(owed, observation);
    if (state === "superseded" || requestControlled(owed)) {
      const { id, cutAt, accountId } = owed;
      const refusedAt = cut(observation);
      const again = refusedAt !== null && refusedAt > cutAt && accountId === observation.accountId && !requestControlled(owed)
        ? { at: refusedAt, accountId } : null;
      refusedAgain = again !== null;
      const closed = await change(project, current => current?.id !== id || !open(current) ? current
        : again ? { ...current, state: "settled", reason: REFUSED_AGAIN, refusedAgain: { ...again, percent: current.askedAtPercent ?? null } }
          : { ...current, state: "cancelled", reason: "request answered, controlled, replaced or account changed" });
      if (refusedAgain) row = closed;
      owed = null;
    } else if (state === "same") {
      if (!transferred) owed = await retainExhaustion(project, owed, observation, ports);
      if (owed && open(owed) && (!threshold || !rotate)) ({ owed, controlVerified, ready } = await verifyContinuation(owed));
    }
  }

  // A known reset can make the retained request runnable even while the last
  // quota sample still holds the proactive alarm. Settle that delivery first
  // when there is no fresh threshold crossing.
  if (ready && owed && (!threshold || !rotate)) {
    // The form stays open until the account answers: it may refuse again.
    await submitContinuation(project, owed, observation, ports);
    return true;
  }
  const refusal = owed ? null : unansweredRefusal(row && open(row) ? readSeatQuotaObligation(project) : row, seat, observation, ports.now());
  if (rotate && (rotateFirst || refusal)) {
    const attributable = owed?.state === "owed" && sameSeat(seat, owed.seat)
      && observation.request?.operationId === owed.original.operationId && observation.rotationOwner?.() === true;
    try { await rotateQuotaSeat(canonicalProject(project), seat, observation, { ...ports, rotate }, attributable ? owed! : undefined, rotateFirst ? "threshold" : "refusal"); }
    catch (error) { if (!(error instanceof StructuredDispatchDeferredError)) throw error; }
    if (!sameSeat(ports.seat(project), seat) || replacementPending(project)) return true;
    // The seat stays where it is, so its own account decides.
    if (threshold && owed && sameSeat(seat, owed.seat)) {
      const transferred = owed.receiptSeat !== undefined && owed.receiptSeat.conversationId !== seat.conversationId;
      if (transferred || quotaCutState(owed, observation) === "same") ({ owed, controlVerified, ready } = await verifyContinuation(owed));
      if (ready && owed) {
        await submitContinuation(project, owed, observation, ports);
        return true;
      }
    }
  }
  /* Every refusal that holds the wakes is reported. A Claude seat also asks the
     operator from the first such check, and each later refusal belongs to that
     form until the account answers. A seat moved to another account still owes
     the old account's request, and that asks nothing about the new one. */
  const hold = async (held: SeatProviderRefusal) => {
    const asks = claudeStays && held.accountId === observation.accountId;
    const asked = asks ? claudeSeatLimitEpisode(seat.conversationId, held.accountId) : null;
    // The obligation may still name a stretch that output has ended.
    const cutAt = asks && !asked && outputAt > held.refusedAt ? cut(observation) : null;
    const refusal = asked ? { ...held, episode: asked.episode, refusedAt: asked.refusedAt ?? held.refusedAt }
      : cutAt !== null ? { ...held, episode: `cut-${seat.conversationId}-${cutAt}`, refusedAt: cutAt } : held;
    ports.reportWakes?.({ kind: "refused", refusal });
    if (!asks) return;
    const { episode, refusedAt, accountId, resetsAt } = refusal;
    requestClaudeAccountDecision({ work: { kind: "seat", project: canonicalProject(project), seatEpoch: seat.seatEpoch,
      conversationId: seat.conversationId, episode, refusedAt }, accountId, problem: "limit", resetsAt, now: ports.now() });
    const label = (await listClaudeAccountsAsync()).find(account => account.id === accountId)?.label ?? accountId;
    ports.reportRotationWait?.(claudeAccountWaitReason("limit", label, resetsAt, operatorLocale() === "en" ? "en" : "uk", operatorTimeZone()), "no-candidate");
  };
  if (refusal) {
    await hold(refusal);
    return true;
  }
  if (!owed || !open(owed)) return false;
  if (!sameSeat(seat, owed.seat)) return true;
  const episode = episodeOf(owed);
  if (owed.state === "owed") await hold({ cause: "limit", conversationId: seat.conversationId, episode: episode.id,
    engine: observation.engine, accountId: owed.accountId, refusedAt: episode.refusedAt, resetsAt: owed.resetsAt });
  if (rotate && !rotateFirst && controlVerified && owed.state === "owed" && quotaCutState(owed, observation) === "same") {
    try { await rotateQuotaSeat(canonicalProject(project), seat, observation, { ...ports, rotate }, owed); }
    catch (error) { if (!(error instanceof StructuredDispatchDeferredError)) throw error; }
  }
  return true;
}

async function submitContinuation(project: string, obligation: SeatQuotaObligation, observation: SeatQuotaObservation,
  ports: SeatQuotaRecoveryPorts): Promise<void> {
  const { seat } = obligation;
  const allowed = async () => {
    assertSeatTickWork();
    try { await seatQuotaDispatchGuard(project, ports); return true; }
    catch (error) {
      if (error instanceof StructuredSendRefusedError) return false;
      if (!(error instanceof StructuredDispatchDeferredError)) throw error;
      await notePendingControlScan(obligation);
      return false;
    }
  };
  if (!await allowed()) return;
  const submitted = await change(project, current => current?.id === obligation.id && open(current)
    && sameSeat(current.seat, seat) && sameSeat(ports.seat(project), seat) && !replacementPending(project)
    ? { ...current, receiptSeat: current.receiptSeat ?? current.seat, state: "submitted",
      askedAtPercent: observation.usedPercent ?? observation.lastPercent ?? null,
      reason: "continuation admitted or awaiting same-key reconciliation" } : current);
  if (submitted?.id !== obligation.id || submitted.state !== "submitted" || !sameSeat(submitted.seat, seat)
    || !sameSeat(ports.seat(project), seat)) return;
  assertSeatTickWork();
  const source = submitted.receiptSeat ?? seat;
  const key = continuationKey(submitted);
  const context = source.conversationId === seat.conversationId ? "this transcript"
    : `the predecessor transcript for conversation ${source.conversationId}. Read it through conversation_messages`;
  await ports.send({ path: observation.path, conversationId: seat.conversationId,
    clientMessageId: key, operationId: key, policy: "queue", turnId: null,
    cohortAt: obligation.original.createdAt,
    origin: { kind: "agent", role: SEAT_QUOTA_RECOVERY_ROLE, project: obligation.project },
    text: `Provider capacity interrupted an unanswered request in ${context} (operation ${obligation.original.operationId}, submission ${obligation.original.clientMessageId}). Continue that same request from its existing context.` }, allowed);
}

/** The seat tick's production entry. The tick supplies the rotation port:
 * the runtime delivery controller imports this module, and any reference to
 * the seat command module from here (even a dynamic import) pulls the Viewer's
 * route-only graph into that controller's production build. */
export function recoverSeatQuotaFromTick(project: string, rotate: typeof executeOrchestratorRotation,
  reportRotationWait?: SeatQuotaRecoveryPorts["reportRotationWait"],
  ports: SeatQuotaRecoveryPorts = defaultSeatQuotaRecoveryPorts(),
  reconcilePendingRotation?: SeatQuotaRecoveryPorts["reconcilePendingRotation"],
  reportWakes?: SeatQuotaRecoveryPorts["reportWakes"]): Promise<boolean> {
  return recoverSeatQuota(project, { ...ports, rotate, reportRotationWait, reconcilePendingRotation, reportWakes });
}

/** Without `rotate`, an exhausted seat waits for its provider reset. */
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
        lastPercent: liveSample ? seatQuotaTriggerUsedPercent(sample, sampleAt, model) : null,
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
    send: async (request, allowed) => {
      const project = request.origin!.project!;
      const guard = await seatQuotaDispatchGuard(project);
      const authority = () => {
        guard();
        const row = readSeatQuotaObligation(project)!;
        if (row.seat.conversationId !== request.conversationId || continuationKey(row) !== request.clientMessageId) {
          throw new StructuredSendRefusedError("seat quota delivery destination changed");
        }
      };
      const result = await enqueueStructuredMessage({ ...request, admissionGuard: authority, recoveryAuthorityGuard: authority },
        { idleContinuationAllowed: allowed, client: clientFor });
      if (!result?.ok) throw new Error(result?.error ?? "seat quota structured delivery unavailable");
    },
  };
}
