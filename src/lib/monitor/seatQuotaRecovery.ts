import { MeasuredCache } from "@/lib/cacheTelemetry";
import { RegistryTransactionError } from "@/lib/agent/registryTransaction";
import crypto from "node:crypto";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { orchestratorSeatFor, orchestratorSeatForOrUnknown, orchestratorSeatIdentityForConversation } from "@/lib/orchestrator/seats";
import { agentRegistry, type RegistryConversation } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { accountProjectBindings, allowedAccountIdsForProject, type BindingEngine } from "@/lib/accounts/projectBindings";
import { accountQuotaVerdict, seatQuotaTriggerUsedPercent, SEAT_QUOTA_ROTATION_PERCENT } from "@/lib/accounts/headlessSelection";
import { liveFreshObservation } from "@/lib/accounts/accountProjection";
import { listClaudeAccountsAsync } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import type { executeOrchestratorRotation, SeatCommandResult } from "@/lib/orchestrator/seatCommand";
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

type Seat = { conversationId: string; seatEpoch: number; designatedAt: string };
export interface SeatQuotaObservation {
  engine: BindingEngine;
  model?: string | null;
  accountId: string;
  path: string;
  evidence: StageTurnEvidence;
  request: { operationId: string; clientMessageId: string; createdAt: string } | null;
  capacity: "available" | "exhausted" | "unknown";
  observedAt: number | null;
  resetsAt: number | null;
  usedPercent?: number | null;
  stillCurrent?: () => boolean;
  rotationOwner?: () => boolean;
  structuredTurn?: () => "idle" | "busy" | null;
}
export interface SeatQuotaObligation {
  version: 1;
  id: string;
  project: string;
  /** Current seat fence; submitted receipt identity remains immutable. */
  seat: Seat;
  receiptSeat?: Seat;
  accountId: string;
  cutAt: number;
  resetsAt: number | null;
  original: NonNullable<SeatQuotaObservation["request"]>;
  state: "owed" | "submitted" | "settled" | "cancelled";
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
  reconcilePendingRotation?(project: string): Promise<void>;
  reportRotationWait?(detail: string): void;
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
interface ProactiveQuotaWait { version: 1; project: string; seat: Seat; accountId: string; observedAt: number; usedPercent: number }
function readProactiveQuotaWaitKey(project: string): ProactiveQuotaWait | null {
  try {
    const row = JSON.parse(fs.readFileSync(waitFilename(project), "utf8")) as ProactiveQuotaWait;
    if (row?.version !== 1 || row.project !== project || !row.seat || !Number.isSafeInteger(row.seat.seatEpoch)
      || typeof row.seat.conversationId !== "string" || !Number.isFinite(Date.parse(row.seat.designatedAt))
      || typeof row.accountId !== "string" || !Number.isFinite(row.observedAt) || !Number.isFinite(row.usedPercent)) {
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
    || !["owed", "submitted", "settled", "cancelled"].includes(row.state) || typeof row.reason !== "string"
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
function quotaRotationPending(project: string, row: SeatQuotaObligation): boolean {
  return orchestratorSeatForOrUnknown(project)?.pending?.intent.clientRequestId.startsWith(quotaRotationPrefix(row)) === true;
}
async function change(project: string, update: (row: SeatQuotaObligation | null) => SeatQuotaObligation | null) {
  const canonical = canonicalProject(project);
  return withFileTransaction(filename(canonical), "seat quota recovery busy", () => {
    assertSeatTickWork();
    if (canonicalProject(project) !== canonical) throw new StructuredDispatchDeferredError("seat quota project changed");
    const previous = readSeatQuotaObligation(project);
    const row = update(previous);
    if (row) writeJsonDurably(filename(row.project), row);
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
async function stopped(row: SeatQuotaObligation, ports: SeatQuotaRecoveryPorts): Promise<boolean> {
  const answer = await ports.stopped(row.seat.conversationId, row.original.createdAt, row.controlCursor, row.controlThrough);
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
function cut(observation: SeatQuotaObservation): number | null {
  const { evidence } = observation;
  const message = evidence.turn === "terminal" ? evidence.terminalProviderMessage : null;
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
function quotaRead<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    if (error instanceof StructuredSendRefusedError || error instanceof StructuredDispatchDeferredError) throw error;
    throw new StructuredDispatchDeferredError(error instanceof Error ? error.message : "seat quota authority unreadable");
  }
}

/** Settle durable continuation custody before composing a successor prompt. */
export async function reconcileSeatQuotaDelivery(project: string,
  ports: SeatQuotaRecoveryPorts = defaultSeatQuotaRecoveryPorts()): Promise<void> {
  const row = readSeatQuotaObligation(project);
  if (!row || row.state !== "submitted") return;
  const delivery = await ports.delivery?.(row);
  if (delivery !== "delivered" && delivery !== "failed") return;
  await change(project, current => current?.id === row.id && current.state === "submitted"
    ? { ...current, state: delivery === "delivered" ? "settled" : "cancelled", reason: `continuation ${delivery}` }
    : current);
}

/** Synchronous final-prompt check: a delivered receipt needs no handoff text. */
export function seatQuotaContinuationDelivered(row: SeatQuotaObligation): boolean {
  const admission = agentRegistry().deliveryAdmissionForKey(row.seat.conversationId, row.id);
  return admission.outcome === "admitted" && admission.state === "delivered";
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
  if (quotaRotationPending(project, row)) throw new StructuredDispatchDeferredError("seat quota rotation owns the handoff");
  const observation = await ports.observe(project, row.seat, row.cutAt);
  if (!observation) throw new StructuredDispatchDeferredError("seat quota evidence unavailable");
  await retainExhaustion(project, row, observation, ports);
  const state = quotaCutState(row, observation);
  if (state === "superseded") {
    throw new StructuredSendRefusedError("seat quota request answered or superseded");
  }
  if (state === "unknown") throw new StructuredDispatchDeferredError("seat quota turn evidence unverified");
  if (await stopped(row, ports)) throw new StructuredSendRefusedError("seat quota recovery cancelled by control");
  const assertAccountAllowed = () => {
    const allowed = allowedAccountIdsForProject(project, observation.engine, accountProjectBindings());
    if (allowed !== null && !allowed.includes(row.accountId)) {
      throw new StructuredSendRefusedError("seat quota continuation account is no longer allowed for this project");
    }
  };
  assertAccountAllowed();
  const assert = () => quotaRead(() => {
    const current = readSeatQuotaObligation(project);
    if (!current || current.id !== row.id || !open(current) || !sameSeat(ports.seat(project), row.seat)) {
      throw new StructuredSendRefusedError("seat quota authority changed");
    }
    if (seatRequestControlled(project, row.seat, row.original.createdAt)) throw new StructuredSendRefusedError("seat quota recovery cancelled by operator");
    assertAccountAllowed();
    if (quotaRotationPending(project, row)) throw new StructuredDispatchDeferredError("seat quota rotation owns the handoff");
    if (ports.held(project) || !ports.current(observation) || !eligible(current, observation, ports.now())) {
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
    if (row.seat.conversationId !== conversationId || delivery.clientMessageId !== row.id
      || delivery.conversationId !== conversationId || delivery.command.origin?.role !== SEAT_QUOTA_RECOVERY_ROLE) {
      throw new StructuredSendRefusedError("seat quota delivery identity changed");
    }
  });
  assert();
  return assert;
}

/** Both quota paths share the seat intent, predecessor fence and account
 * re-admission. A terminal launch falls back to waiting for the reset. */
async function rotateQuotaSeat(project: string, seat: Seat, observation: SeatQuotaObservation,
  ports: SeatQuotaRecoveryPorts, row?: SeatQuotaObligation, forceThreshold = false): Promise<void> {
  const rotate = ports.rotate;
  if (!rotate) return;
  const report = ports.reportRotationWait;
  if (row && (observation.request?.operationId !== row.original.operationId || !observation.rotationOwner?.())) {
    report?.("The failed request could not be tied to the current account and host generation.");
    return;
  }
  const { engine, accountId } = observation;
  const slots = orchestratorSeatFor(project);
  if (!sameSeat(ports.seat(project), seat)) return;
  const model = observation.model ?? slots.active?.model;
  const prefix = row ? quotaRotationPrefix(row) : `quota-reserve-${digest([project, seat])}-`;
  const finished = (authority: ReturnType<typeof orchestratorSeatFor>) =>
    authority.history.some(entry => entry.seat.intent.clientRequestId.startsWith(prefix)
      && (entry.reason === "superseded_epoch" || entry.seat.conversationId !== null));
  if (finished(slots)) {
    report?.("The replacement launch failed. The seat is waiting for capacity to return.");
    return;
  }
  const keyFor = (id: string) => `${prefix}${digest(id).slice(0, 24)}`;
  // The account catalog can consult credentials. Resolve it before the
  // reservation lock, and refuse a replay of that snapshot after a mutation.
  const accountRevision = accountsCollectionRevision();
  const accounts = engine === "claude" ? await listClaudeAccountsAsync() : listCodexAccounts();
  const bindings = accountProjectBindings();
  const pick = (pendingKey?: string) => {
    if (accountRevision !== accountsCollectionRevision()) return null;
    const requestedId = pendingKey ? accounts.find(account => keyFor(account.id) === pendingKey)?.id : undefined;
    if (pendingKey && !requestedId) return null;
    const selection = selectProjectAccount({ project, engine, model, now: ports.now(), ranking: "seat",
      requestedId, requireCapacity: !!requestedId, accounts,
      observations: agentRegistry().quotaObservations(engine), bindings, unavailableIds: [accountId] });
    return selection.kind === "available" ? selection.accountId : null;
  };
  const current = () => {
    assertSeatTickWork();
    if (canonicalProject(project) !== project || ports.held(project) || !sameSeat(ports.seat(project), seat)
      || !ports.current(observation)) return false;
    const latest = readSeatQuotaObligation(project);
    if (!row) return forceThreshold || !latest || !open(latest);
    const now = ports.now();
    return observation.rotationOwner?.() === true && !seatRequestControlled(project, seat, row.original.createdAt)
      && latest?.id === row.id && latest.state === "owed" && row.cutAt <= now
      && (forceThreshold || !eligible(latest, observation, now));
  };
  if (!current()) return;
  const pendingKey = slots.pending?.intent.clientRequestId;
  if (pendingKey && !pendingKey.startsWith(prefix)) {
    report?.("Another seat replacement is pending.");
    return;
  }
  const target = pick(pendingKey);
  if (!target) {
    await setProactiveQuotaWait(project, { version: 1, project, seat, accountId,
      observedAt: observation.observedAt ?? ports.now(), usedPercent: observation.usedPercent ?? 0 });
    report?.(`No allowed account has verified capacity below ${SEAT_QUOTA_ROTATION_PERCENT}% usage. Waiting for fresh capacity or a provider reset.`);
    return;
  }
  await setProactiveQuotaWait(project, null);
  const clientRequestId = keyFor(target);
  const { conversationId, seatEpoch } = seat;
  let launchReserved = false;
  const replacementHold = (): SeatCommandResult | null => {
    const authority = orchestratorSeatFor(project);
    if (launchReserved) {
      if (!authority.active || authority.active.conversationId !== conversationId || authority.active.seatEpoch !== seatEpoch) {
        return { status: 409, body: { code: "quota_rotation_held", error: "seat quota rotation incumbent changed after reservation" } };
      }
      return null;
    }
    const pending = authority.pending?.intent.clientRequestId;
    if (!current() || finished(authority) || pending && pending !== clientRequestId || pick(pending) !== target) {
      return { status: 409, body: { code: "quota_rotation_held", error: "seat quota rotation evidence changed" } };
    }
    const structuredTurn = observation.structuredTurn?.();
    if (observation.evidence.turn === "busy" || structuredTurn === "busy") {
      return { status: 409, body: { code: "rotation_turn_unsettled", error: "seat transcript still has an open turn" } };
    }
    // The host can close the attributed provider turn before inventory has
    // projected it. The current writer's idle acknowledgement and the
    // still-current native cut together give the same affirmative boundary.
    const registry = agentRegistry();
    const projection = registry.seatTickConversation(conversationId);
    if (row && structuredTurn === "idle" && projection?.turn.state === "unknown") return null;
    const hold = automaticReplacementHold(conversationId, { registry: () => ({ seatTickConversation: () => projection }) });
    if (hold instanceof Promise) throw new Error("quota rotation turn evidence must be synchronous");
    return hold;
  };
  const hold = replacementHold();
  if (hold) {
    if (hold.body.code === "rotation_turn_unsettled") report?.("Waiting for the incumbent turn to finish before replacing the seat.");
    return;
  }
  const result = await rotate({ project, engine, model: model ?? undefined, accountId: target, clientRequestId, expectedIncumbentSeatEpoch: seatEpoch,
    handoffNotes: row
      ? `Provider capacity interrupted the predecessor's unanswered request (operation ${row.original.operationId}, submission ${row.original.clientMessageId}). Read the predecessor's transcript and continue that request from its existing context. Undelivered inputs retain their normal seat handoff.`
      : `Automatic replacement at the provider usage threshold of ${SEAT_QUOTA_ROTATION_PERCENT}%. Continue from the predecessor's handoff. Undelivered inputs retain their normal seat handoff.` },
  undefined, null, {
    autonomous: true, automaticReplacement: { conversationId, seatEpoch }, replacementHold,
    prepareAccount: actual => () => {
      if (actual !== target || replacementHold()) throw new StructuredDispatchDeferredError("seat quota rotation account or authority changed before reservation");
      launchReserved = true;
    },
  });
  if (!sameSeat(ports.seat(project), seat)) return;
  if (result.body.code === "rotation_turn_unsettled") report?.("Waiting for the incumbent turn to finish before replacing the seat.");
  else if (result.status >= 400) report?.("Seat replacement could not be admitted. The current seat retains its authority.");
  else report?.("Seat replacement is pending.");
}

/** Driven by the authoritative-seat ticker. True reserves the check for
 * quota pressure or an unanswered request, including uncertain sends. */
export async function recoverSeatQuota(project: string, ports = defaultSeatQuotaRecoveryPorts()): Promise<boolean> {
  let row = readSeatQuotaObligation(project);
  const seat = ports.seat(project);
  const proactiveWait = readProactiveQuotaWait(canonicalProject(project));
  let proactiveWaitActive = !!proactiveWait && sameSeat(seat, proactiveWait.seat);
  if (proactiveWait && !sameSeat(seat, proactiveWait.seat)) {
    await setProactiveQuotaWait(canonicalProject(project), null);
  }
  if (row && open(row) && !sameSeat(seat, row.seat)) {
    if (seat && seat.conversationId === row.seat.conversationId && seat.designatedAt === row.seat.designatedAt
      && seat.seatEpoch > row.seat.seatEpoch) {
      row = await change(project, current => {
        if (current?.id !== row!.id || !open(current)) return current;
        const transferred = { ...current, seat,
          ...(current.state === "submitted" ? { receiptSeat: current.receiptSeat ?? current.seat } : {}) };
        // An owed identity has not been submitted to the delivery journal, so
        // its seat fence can advance with the rollback. Submitted identities
        // remain immutable and are reconciled by their original receipt.
        if (transferred.state === "owed") transferred.id = obligationId(transferred);
        return transferred;
      });
      if (!row || !open(row)) return false;
    } else if (seat && seat.conversationId !== row.seat.conversationId
      && orchestratorSeatFor(project).active?.predecessorConversationId === row.seat.conversationId
      && orchestratorSeatFor(project).active?.mandate.includes(row.original.operationId)) {
      // The durable successor mandate names the original request, proving its
      // transfer without replaying the input as a second message.
      await change(project, current => current?.id === row!.id && open(current)
        ? { ...current, state: "cancelled", reason: "successor handoff durably carries the original request" } : current);
      return false;
    } else {
      // A seat change alone does not prove that the successor received the
      // original continuation. Preserve custody until delivery is reconciled.
      return true;
    }
  }
  if (!seat || ports.held(project)) return !!row && open(row);
  let observation: SeatQuotaObservation | null;
  try {
    observation = await waitForStateLock("SqliteAgentRegistryStore.seat-quota.observe", async () => {
      assertSeatTickWork();
      if (!sameSeat(ports.seat(project), seat)) throw new StructuredSendRefusedError("seat rotated during observation retry");
      try { return await ports.observe(project, seat, row?.cutAt); }
      catch (error) {
        // Only this read is repeated. Recovery sends and durable transitions
        // stay outside the acquisition retry boundary.
        if (!(error instanceof RegistryTransactionError)) throw error;
        const deferred = new StateLockDeferredError("SqliteAgentRegistryStore.seat-quota.observe");
        deferred.cause = error;
        throw deferred;
      }
    }, { waitMs: Math.min(1_000, seatTickWorkRemainingMs() ?? 1_000), signal: seatTickWorkSignal() });
  }
  catch (error) {
    if (!(error instanceof StructuredSendRefusedError)) throw error;
    if (row && open(row)) await change(project, current => current?.id === row!.id
      ? { ...current, state: "cancelled", reason: error.message } : current);
    return false;
  }
  if (!sameSeat(ports.seat(project), seat)) return true;
  if (!observation) return !!row && open(row) || !!proactiveWait && sameSeat(seat, proactiveWait.seat);
  if (proactiveWait && sameSeat(seat, proactiveWait.seat)) {
    // A held incumbent sample is only one part of recovery. Continue checking
    // spare capacity, pending launch settlement and the provider reset on every
    // tick. Clear the alarm only when the incumbent itself has fresh positive
    // capacity; a partial refresh of the other window is not recovery proof.
    if (observation.accountId === proactiveWait.accountId && observation.capacity === "available"
      && observation.observedAt !== null && observation.observedAt > proactiveWait.observedAt
      && ((observation.usedPercent ?? 0) < SEAT_QUOTA_ROTATION_PERCENT
        || observation.resetsAt !== null && observation.resetsAt * 1000 <= ports.now())) {
      await setProactiveQuotaWait(canonicalProject(project), null);
      proactiveWaitActive = false;
    }
  }
  const cutAt = cut(observation);
  if (ports.reconcilePendingRotation) {
    const pending = orchestratorSeatFor(project).pending?.intent.clientRequestId;
    if (pending) {
      await ports.reconcilePendingRotation(project);
      if (!sameSeat(ports.seat(project), seat)) return true;
    }
  }
  const thresholdUsed = observation.usedPercent ?? 0;
  if (observation.request && seatRequestControlled(project, seat, observation.request.createdAt)) {
    if (row && open(row)) await change(project, current => current?.id === row!.id
      ? { ...current, state: "cancelled", reason: "explicit operator control" } : current);
    if (thresholdUsed >= SEAT_QUOTA_ROTATION_PERCENT && ports.rotate) {
      await rotateQuotaSeat(canonicalProject(project), seat, observation, ports, undefined, true);
      return true;
    }
    return false;
  }
  // Resolve a previously submitted request before quota rotation. The durable
  // row can remain `submitted` after its receipt has already reached its
  // destination; sending its continuation instructions again would duplicate
  // custody into the successor.
  if (row && open(row) && row.state === "submitted") {
    const delivery = await ports.delivery?.(row);
    if (delivery === "pending" || delivery === "unknown") return true;
    if (delivery === "delivered" || delivery === "failed") {
      row = await change(project, current => current?.id === row!.id && open(current) ? { ...current,
        state: delivery === "delivered" ? "settled" : "cancelled", reason: `continuation ${delivery}` } : current);
    }
  }
  if (proactiveWaitActive && ports.rotate) {
    await rotateQuotaSeat(canonicalProject(project), seat, observation, ports, undefined, true);
    return true;
  }
  if (row && open(row)) {
    const state = quotaCutState(row, observation);
    if (state === "unknown") return true;
    if (state === "superseded") {
      await change(project, current => current?.id === row!.id ? { ...current, state: "cancelled", reason: "request answered, replaced or account changed" } : current);
      return false;
    }
  }
  if (!cutAt || cutAt < Date.parse(seat.designatedAt)) {
    if (ports.rotate && thresholdUsed >= SEAT_QUOTA_ROTATION_PERCENT) {
      await rotateQuotaSeat(canonicalProject(project), seat, observation, ports, undefined, true);
      return true;
    }
    return false;
  }
  if (!row || row.cutAt !== cutAt) {
    // Never turn our own unsuccessful continuation into a new user request.
    if (!observation.request || row && observation.request.operationId === row.original.operationId
      || observation.evidence.promptHistoryComplete !== true || observation.evidence.externalPromptAfterCut) return !!row && open(row);
    const proposed: SeatQuotaObligation = { version: 1, id: "", project: canonicalProject(project), seat, accountId: observation.accountId,
      cutAt, resetsAt: observation.evidence.terminalProviderMessage?.usageLimit?.resetsAt ?? observation.resetsAt,
      original: observation.request, state: "owed", reason: "provider usage limit", controlCursor: 0, capacityObservedAt: cutAt };
    proposed.id = obligationId(proposed);
    row = await change(project, current => sameSeat(ports.seat(project), seat) && ports.current(observation)
      && !seatRequestControlled(project, seat, proposed.original.createdAt)
      && (!current || current.cutAt < cutAt && current.original.operationId !== proposed.original.operationId) ? proposed : current);
  }
  if (thresholdUsed >= SEAT_QUOTA_ROTATION_PERCENT && ports.rotate) {
    // Persist the matched request before entering the rotation's asynchronous
    // handoff path so manual and automatic winners observe the same custody.
    const attached = row && open(row) && row.state === "owed"
      && observation.request?.operationId === row.original.operationId
      && observation.rotationOwner?.() === true ? row : undefined;
    await rotateQuotaSeat(canonicalProject(project), seat, observation, ports, attached, true);
    return true;
  }
  if (!row || !open(row)) return false;
  row = await retainExhaustion(project, row, observation, ports);
  if (!row || !open(row)) return false;
  if (row.state === "submitted") {
    const delivery = await ports.delivery?.(row);
    if (delivery === "pending" || delivery === "unknown") return true;
    if (delivery === "delivered" || delivery === "failed") {
      await change(project, current => current?.id === row!.id && open(current) ? { ...current,
        state: delivery === "delivered" ? "settled" : "cancelled", reason: `continuation ${delivery}` } : current);
      return true;
    }
  }
  try { if (await stopped(row, ports)) return false; }
  catch (error) {
    if (!(error instanceof StructuredDispatchDeferredError)) throw error;
    await change(project, current => current?.id === row!.id && open(current)
      && !(current.controlThrough === undefined && current.controlCursor > row!.controlCursor)
      ? { ...current, reason: "control history verification pending; original request retained" } : current);
    return true;
  }
  if (!eligible(row, observation, ports.now())) {
    if (row.state === "owed") await rotateQuotaSeat(canonicalProject(project), seat, observation, ports, row);
    return true;
  }
  const obligation = row;
  const allowed = async () => {
    assertSeatTickWork();
    try { await seatQuotaDispatchGuard(project, ports); return true; }
    catch (error) { if (error instanceof StructuredSendRefusedError || error instanceof StructuredDispatchDeferredError) return false; throw error; }
  };
  if (!await allowed()) return true;
  // Persist intent BEFORE calling delivery. A lost acknowledgement replays the
  // exact key; a submitted record is never replaced by a fresh operation.
  const submitted = await change(project, current => current?.id === obligation.id && open(current)
    && !quotaRotationPending(project, current)
    ? { ...current, receiptSeat: current.receiptSeat ?? current.seat, state: "submitted",
      reason: "continuation admitted or awaiting same-key reconciliation" } : current);
  if (submitted?.id !== obligation.id || submitted.state !== "submitted" || !sameSeat(ports.seat(project), seat)) return true;
  assertSeatTickWork();
  await ports.send({ path: observation.path, conversationId: seat.conversationId,
    clientMessageId: obligation.id, operationId: obligation.id, policy: "queue", turnId: null,
    cohortAt: obligation.original.createdAt,
    origin: { kind: "agent", role: SEAT_QUOTA_RECOVERY_ROLE, project: obligation.project },
    text: `Provider capacity interrupted the unanswered request already in this transcript (operation ${obligation.original.operationId}, submission ${obligation.original.clientMessageId}). Continue that same request from its existing context.` }, allowed);
  return true;
}

/** The seat tick's production entry. The tick supplies the rotation port:
 * the runtime delivery controller imports this module, and any reference to
 * the seat command module from here (even a dynamic import) pulls the Viewer's
 * route-only graph into that controller's production build. */
export function recoverSeatQuotaFromTick(project: string, rotate: typeof executeOrchestratorRotation,
  reportRotationWait?: SeatQuotaRecoveryPorts["reportRotationWait"],
  ports: SeatQuotaRecoveryPorts = defaultSeatQuotaRecoveryPorts(),
  reconcilePendingRotation?: SeatQuotaRecoveryPorts["reconcilePendingRotation"]): Promise<boolean> {
  return recoverSeatQuota(project, { ...ports, rotate, reportRotationWait, reconcilePendingRotation });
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
      if (!evidence) return null;
      const joinedEvidence = evidence;
      const failureAt = evidence.terminalProviderMessage?.ts ?? 0;
      const requests = Object.values(snapshot.heldDeliveries).filter(row => row.conversationId === seat.conversationId
        && row.state === "delivered" && row.command.kind === "send" && row.command.origin?.role !== SEAT_QUOTA_RECOVERY_ROLE
        && (row.generationId === null || row.generationId === generation.id)
        && joinedEvidence.turnStartedAt != null && Date.parse(row.createdAt) <= joinedEvidence.turnStartedAt
        && Date.parse(row.deliveredAt ?? "") >= joinedEvidence.turnStartedAt
        && Date.parse(row.createdAt) <= failureAt).sort((a, b) => (b.admissionSeq ?? 0) - (a.admissionSeq ?? 0) || b.createdAt.localeCompare(a.createdAt));
      const request = requests[0];
      // A separately admitted request owns its native turn, even if an older
      // quota cut still has no assistant output closing its chain. Our own
      // follow-up is excluded from the join above and cannot acquire a boundary.
      if (request && evidence.turnStartedAt != null) {
        evidence = await readEvidence(new Date(evidence.turnStartedAt).toISOString());
        if (!evidence || stageTurnEvidenceCurrent(joinedEvidence) !== true) return null;
      }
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
      return { engine, model, accountId: generation.accountId, path: generation.path, evidence,
        usedPercent: seatQuotaTriggerUsedPercent(sample, now, model),
        request: request?.clientMessageId ? { operationId: request.command.operationId, clientMessageId: request.clientMessageId, createdAt: request.createdAt } : null,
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
          if (!request || request.generationId !== generation.id || joinedEvidence.turnStartedAt == null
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
    current: observation => observation.stillCurrent?.() === true && stageTurnEvidenceCurrent(observation.evidence) === true,
    delivery: async row => {
      const admission = registry.deliveryAdmissionForKey(row.seat.conversationId, row.id);
      if (admission.outcome === "not-executed") return "absent";
      if (admission.outcome !== "admitted") return "unknown";
      if (admission.state === "failed") {
        const retry = await idleContinuationDeliveryRetryEvidence(row.seat.conversationId, row.id, { client: clientFor });
        return retry === null ? "unknown" : retry ? "absent" : "failed";
      }
      return admission.state === "delivered" ? "delivered" : "pending";
    },
    send: async (request, allowed) => {
      const authority = await seatQuotaDispatchGuard(request.origin!.project!);
      const result = await enqueueStructuredMessage({ ...request, admissionGuard: authority, recoveryAuthorityGuard: authority },
        { idleContinuationAllowed: allowed, client: clientFor });
      if (!result?.ok) throw new Error(result?.error ?? "seat quota structured delivery unavailable");
    },
  };
}
