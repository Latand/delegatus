import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hardenedRedact } from "@/lib/view/compactText";
import { readMessagesPage } from "@/lib/session/messagesPage";
import { stagedLaunchRecovery } from "@/lib/runtime/structuredSpawn";
import { prepareControllerArtifactDirectory } from "./controllerArtifacts";
import { settleAttemptAccounting } from "./attemptAccounting";
import { openRuntimeSwitch, switchOperationKey } from "./runtimeSwitchFence";
import type { PipelinePorts } from "./engine";
import type { AgentRegistry } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import type { StructuredControlResult } from "@/lib/runtime/structuredControls";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import type { Pipeline, PipelineStage, PipelineStageAttempt, PipelineRuntimeSeat, PipelineRuntimeSwitch, EffectivePipelineRole } from "./types";

export class RuntimeSwitchSuperseded extends Error {
  constructor() { super("runtime switch changed before dispatch or settlement"); }
}

class RuntimeSwitchAdmissionRefused extends Error {}

export interface RuntimeSwitchDelivery {
  state: "pending" | "delivered" | "failed";
  at?: string;
  error?: string;
  /** True owns the key; false proves no reservation; absent leaves history unknown. */
  admitted?: boolean;
  /** A terminal unknown cannot authorize a replacement continuation. */
  duplicateRisk?: boolean;
}

/** A native no-op has no journal receipt to reconcile. */
export function runtimeSwitchControlAcknowledgement(result: StructuredControlResult | null): "already-current" | void {
  if (!result || !("ok" in result.body) || result.body.ok !== true) throw new Error(result && "error" in result.body ? result.body.error : "structured control unavailable");
  if ("outcome" in result.body && result.body.outcome === "withdrawn") return "already-current";
}

export { openRuntimeSwitch };
/** One budget bounds a switch and, separately, the cleanup its retry owes. */
export const RUNTIME_SWITCH_BUDGET_MS = 10 * 60_000;
const BUDGET = RUNTIME_SWITCH_BUDGET_MS;
export const pendingRuntimeSwitchRetry = (attempt: PipelineStageAttempt) => attempt.runtimeSwitches?.find(item => item.retry && !item.retry.completedAt);

/** Legacy parks have no verdict; current mechanical parks retain the switch's reason. */
export function recoverableRuntimeSwitch(attempt: PipelineStageAttempt) {
  const last = attempt.runtimeSwitches?.at(-1);
  return pendingRuntimeSwitchRetry(attempt) ?? openRuntimeSwitch(attempt)
    ?? (attempt.state === "needs_decision" && !attempt.report
      && (!attempt.verdict || !!attempt.error && attempt.error === last?.outcome) ? last : undefined);
}

/** Mechanical settlement does not impersonate an agent report or follow a failure edge. */
export function parkRuntimeSwitch(pipeline: Pipeline, attempt: PipelineStageAttempt, record: PipelineRuntimeSwitch, reason: string, now: string): void {
  reason = hardenedRedact(reason).slice(0, 2000);
  pipeline.state = "needs_decision"; pipeline.stateDetail = reason;
  attempt.state = "needs_decision"; attempt.error = reason; attempt.completedAt ??= now;
  attempt.verdict ??= { status: "needs_decision", findings: [] };
  record.outcome = reason;
  // Retain the same completion snapshot the store writes, so a caller's
  // checkpoint fence survives its own save during retry or recovery.
  settleAttemptAccounting(attempt, pipeline.id);
}

export function requestRuntimeSwitchRetry(pipeline: Pipeline, attempt: PipelineStageAttempt, record: PipelineRuntimeSwitch, reason: string, now: string): void {
  record.retry ??= { requestedAt: now, reason: hardenedRedact(reason).slice(0, 2000) };
  record.phase = "failed"; record.settledAt ??= now;
  clearOldWaits(attempt);
  parkRuntimeSwitch(pipeline, attempt, record, record.retry.reason, now);
  pipeline.stateDetail = `runtime switch retry accepted; cleanup pending: ${record.retry.pendingReason ?? record.retry.reason}`;
}
/** Receipt-free native controls already proved the selected profile current. */
export async function runtimeSwitchReconfigureOutcome(record: PipelineRuntimeSwitch, ports: PipelinePorts) {
  /* An in-place tier switch has no reconfigure operation: the live thread took the tier. */
  return record.reconfigureNoop || record.inPlace ? { state: "applied" as const }
    : await ports.runtimeSwitchOutcome?.(record.from.conversationId, switchOperationKey(record, "reconfigure"));
}
export interface TurnEndChangeState { state: "pending" | "absent" | "applied" | "failed" | "superseded"; error?: string }
/** What a turn-end change came to, by the conversation's own claim and then the journal's
    receipt. `receipt` is null where the journal holds none and undefined where it could not be
    read, which settles nothing. */
export function turnEndChangeState(operationId: string, claim: { operationId: string; status: string; error?: string | null } | null | undefined,
  receipt: { status: string; reason?: string | null } | null | undefined): TurnEndChangeState {
  const own = claim?.operationId === operationId ? claim : null;
  if (own?.status === "applied") return { state: "applied" };
  if (own?.status === "failed") return { state: "failed", ...(own.error ? { error: own.error } : {}) };
  if (receipt === undefined || own && !receipt) return { state: "pending" };
  if (!receipt) return { state: "absent" };
  const error = receipt.reason ? { error: receipt.reason } : {};
  if (receipt.status === "applied") return { state: "applied" };
  if (receipt.status === "uncertain") return { state: "failed", ...error };
  if (receipt.status !== "failed" && receipt.status !== "rejected") return { state: "pending" };
  return { state: receipt.reason === "superseded" || receipt.reason === "cancelled" ? "superseded" : "failed", ...error };
}
export function currentRuntimeSeat(attempt: PipelineStageAttempt): PipelineRuntimeSeat {
  return { engine: attempt.effectiveRole.engine, model: attempt.effectiveRole.model, effort: attempt.effectiveRole.effort,
    serviceTier: attempt.effectiveRole.serviceTier ?? null, accountId: attempt.accountId ?? null };
}
export function runtimeTargetsEqual(a: PipelineRuntimeSeat, b: PipelineRuntimeSeat): boolean {
  const tier = (value: string | null) => value === null || value === "default" || value === "standard" ? "standard" : value;
  return a.engine === b.engine && a.model === b.model && a.effort === b.effort && a.accountId === b.accountId
    && tier(a.serviceTier) === tier(b.serviceTier);
}
function legacyUncutEvidenceMarker(item: PipelineRuntimeSwitch): string | undefined {
  if (item.inPlace && item.phase === "committed" && !item.cutAt && !item.continuationDispatch
    && !item.continuationKey && item.continuedAt === item.settledAt
    && (item.tierCut === "turn-ended" || item.tierCut === "cancelled" || item.tierCut === "none")) return item.continuedAt;
}
export function attemptEvidenceFloor(attempt: PipelineStageAttempt): string | null {
  const switches = attempt.runtimeSwitches ?? [];
  let floor = attempt.startedAt;
  const raiseFloor = (at?: string) => {
    if (at && (!floor || Date.parse(at) > Date.parse(floor))) floor = at;
  };
  // Older releases recorded the tier settlement as a continuation even when
  // the original turn kept running. The matching cached floor came from it.
  const cachedFloor = attempt.runtimeEvidenceSince;
  if (cachedFloor && switches.some(item => legacyUncutEvidenceMarker(item) === cachedFloor)) {
    const first = switches[0];
    // An evicted continuation must have settled before the first retained switch.
    if (first && first.seq > 1) raiseFloor(first.requestedAt);
  } else {
    raiseFloor(cachedFloor);
  }
  for (const item of switches) {
    if (!legacyUncutEvidenceMarker(item)) raiseFloor(item.continuedAt);
  }
  return floor;
}
export function attemptAccountPin(stage: PipelineStage, attempt: PipelineStageAttempt): string | null {
  if (attempt.runtimeAccountPin !== undefined) return attempt.runtimeAccountPin;
  const switched = attempt.runtimeSwitches?.findLast(item => item.phase === "committed");
  return switched ? switched.to.accountPinned ? switched.to.accountId : null : attempt.definition ? attempt.definition.account : stage.account ?? null;
}
export { switchOperationKey };

export async function hasRuntimeSwitchKill(client: Pick<RuntimeHostClient, "effectBatch" | "operationStatus">, conversationId: string, since: string, ignoredOperationIds: readonly string[] = [], operatorOnly = false, includePendingEarlierOperatorStop = false): Promise<boolean> {
  const kinds = operatorOnly ? ["runtime.kill-boundary", "runtime.interrupt-boundary", "runtime.stop-boundary"] : ["runtime.kill-boundary"];
  let cursor = 0;
  while (true) {
    const page = await client.effectBatch(kinds, cursor, { conversationId });
    for (const effect of page) {
      if (effect.payload.conversationId !== conversationId || typeof effect.payload.operationId !== "string" || ignoredOperationIds.includes(effect.payload.operationId)) continue;
      // Admission time survives receipt compaction in both modes. Ordinary
      // switch checks read completed physical kills; recovery reads stop intent.
      const admittedAt = typeof effect.payload.admittedAt === "string" ? Date.parse(effect.payload.admittedAt) : NaN;
      if (Number.isFinite(admittedAt) && admittedAt < Date.parse(since)) {
        if (operatorOnly && includePendingEarlierOperatorStop && effect.payload.origin === "operator"
          && (effect.payload.originAuthenticated === true || effect.payload.originAuthenticated === 1)) {
          const result = await client.operationStatus(effect.payload.operationId);
          if (!result?.receipt) throw new Error("earlier authenticated stop has no retained receipt; continuation is fenced");
          if (["pending", "queued", "delivering", "applying"].includes(result.receipt.status)) return true;
        }
        continue;
      }
      if (!operatorOnly && Number.isFinite(admittedAt)) return true;
      if (operatorOnly && effect.payload.origin === "system") continue;
      if (operatorOnly && effect.payload.origin === "unknown") throw new Error("legacy stop authorship is unavailable; continuation is fenced");
      if (operatorOnly && effect.payload.origin === "operator" && (effect.payload.originAuthenticated === true || effect.payload.originAuthenticated === 1) && typeof effect.payload.admittedAt === "string"
        && Number.isFinite(Date.parse(effect.payload.admittedAt))) {
        if (Date.parse(effect.payload.admittedAt) >= Date.parse(since)) return true;
        continue;
      }
      const receipt = (await client.operationStatus(effect.payload.operationId))?.receipt;
      if (!receipt) throw new Error("runtime kill boundary has no retained receipt; continuation is fenced");
      // Millisecond timestamps cannot order a tie; terminal kill wins it.
      if (Date.parse(receipt.admittedAt ?? receipt.at) >= Date.parse(since)) {
        if (operatorOnly && receipt.origin === "system") continue;
        if (operatorOnly && (receipt.origin !== "operator" || receipt.originAuthenticated !== true)) throw new Error("runtime kill authorship is unavailable; continuation is fenced");
        return true;
      }
    }
    if (page.length < 100) return false;
    const next = Math.max(...page.map(effect => effect.eventSeq));
    if (!Number.isSafeInteger(next) || next <= cursor) throw new Error("runtime kill boundary page did not advance");
    cursor = next;
  }
}

export async function cancelPendingRuntimeSwitch(registry: Pick<AgentRegistry, "deliveryWriteOrBusy" | "conversation" | "withdrawConversationReconfigure" | "cancelConversationSwitch" | "reconfigureOwnedCancellableSwitch" | "releaseSwitchHold">, conversationId: string, operationId: string): Promise<void> {
  const id = conversationId as ViewerConversationId;
  const withdrawal = await registry.deliveryWriteOrBusy({ label: "pipeline.switch-withdraw", operationId },
    () => registry.withdrawConversationReconfigure(id, operationId));
  if (withdrawal.kind === "claimed") {
    const conversation = withdrawal.conversation;
    if (!conversation.migration || !registry.reconfigureOwnedCancellableSwitch(id)) throw new Error("runtime switch is already applying");
    await registry.deliveryWriteOrBusy({ label: "pipeline.switch-cancel", operationId }, () => {
      if (!registry.reconfigureOwnedCancellableSwitch(id)) throw new Error("runtime switch is already applying");
      return registry.cancelConversationSwitch(id, conversation.migration!.revision);
    });
  } else if (withdrawal.kind === "settled" && withdrawal.conversation.reconfigure?.status !== "failed") {
    throw new Error("runtime switch already settled; reconcile its outcome");
  }
  await registry.deliveryWriteOrBusy({ label: "pipeline.switch-release", operationId }, () => {
    const current = registry.conversation(id);
    if (current?.reconfigure?.operationId !== withdrawal.conversation.reconfigure?.operationId
      || JSON.stringify(current?.switchHold) !== JSON.stringify(withdrawal.conversation.switchHold)) {
      throw new RuntimeSwitchSuperseded();
    }
    return registry.releaseSwitchHold(id);
  });
}
function clearOldWaits(attempt: PipelineStageAttempt) {
  delete attempt.providerWait; delete attempt.providerRecoveryBudget; delete attempt.severedTurn;
  delete attempt.verdictRequest; delete attempt.backgroundWait; delete attempt.controllerWait;
  delete attempt.restoreContinuation;
}

function writeArtifact(file: string, content: string): void {
  const temporary = path.join(path.dirname(file), `.${crypto.randomUUID()}.tmp`);
  try { fs.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" }); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

/** The tick owns this attempt until every accepted operation has a terminal
 * witness. All dispatches replay their persisted key after a process restart. */
export async function driveRuntimeSwitch(
  pipeline: Pipeline, stage: PipelineStage, attempt: PipelineStageAttempt, ports: PipelinePorts, persist: () => void | Promise<void>,
  spawnInput: (role: EffectivePipelineRole) => Promise<Parameters<PipelinePorts["spawnAgent"]>[0]>,
): Promise<void> {
  const record = openRuntimeSwitch(attempt);
  if (!record) return;
  const now = ports.now();
  const expired = Date.parse(now) - Date.parse(record.requestedAt) >= BUDGET;
  const settle = async (phase: PipelineRuntimeSwitch["phase"], reason: string) => {
    record.phase = phase; record.settledAt = now; record.outcome = reason;
    if (record.continuedAt) attempt.runtimeEvidenceSince = attemptEvidenceFloor(attempt) ?? record.continuedAt;
    pipeline.stateDetail = reason; await persist();
  };
  const park = async (reason: string) => { parkRuntimeSwitch(pipeline, attempt, record, reason, now); await persist(); };
  const rollbackAccountAllowed = async (): Promise<boolean> => {
    let pool: string[] | null | undefined;
    try { pool = ports.allowedAccountIds?.(pipeline.project, record.from.engine); }
    catch (error) { await park(`runtime switch rollback waiting: account authorization unavailable: ${String(error)}`); return false; }
    if (pool && (!record.from.accountId || !pool.includes(record.from.accountId))) {
      await park("runtime switch rollback refused: source account is no longer allowed");
      return false;
    }
    return true;
  };
  const reconfigureKey = switchOperationKey(record, "reconfigure");
  const continueKey = record.continuationKey ?? switchOperationKey(record, "continue");
  const resume = async (key: string) => {
    if (!ports.resumeSeveredTurn || !attempt.agentPath || !attempt.conversationId) throw new Error("stage continuation unavailable");
    const existing = await ports.runtimeSwitchDelivery?.(attempt.conversationId, key);
    if (record.continuationDispatch?.key !== key) {
      record.continuationDispatch = { key, at: existing?.at ?? ports.now() }; await persist();
    }
    // Admission already owns this key, including while its journal is offline.
    // Replaying it rearms the held delivery and moves its settlement deadline.
    if (existing?.admitted || existing?.at) return;
    let refusal = "stage continuation was not accepted";
    let refusedBeforeAdmission = false;
    let uncertain = false;
    const admitted = await ports.resumeSeveredTurn({ conversationId: attempt.conversationId, transcriptPath: attempt.agentPath,
      // Native add stays paused after turn/interrupt. The managed send waits
      // for idle, then starts a new turn under the current profile with this key.
      clientMessageId: key, policy: attempt.effectiveRole.engine === "codex" ? "steer-or-queue" : "queue", project: pipeline.project, cwd: pipeline.worktreeDir, cohortAt: attempt.startedAt ?? undefined,
      ...(attempt.effectiveRole.engine === "codex" ? { turnId: null } : {}),
      text: "Delegatus stopped your turn for a runtime switch. Continue the same stage on the available runtime in the current worktree, preserving every committed and uncommitted change, branch, attempt number and receipts. Report when complete.",
      onRefused: (reason, admission) => { refusal = reason; refusedBeforeAdmission = admission === "refused"; },
      onUncertain: () => { uncertain = true; } });
    if (!admitted) {
      const delivery = await ports.runtimeSwitchDelivery?.(attempt.conversationId, key);
      if (refusedBeforeAdmission && !uncertain && delivery?.admitted === false) throw new RuntimeSwitchAdmissionRefused(refusal);
      throw new Error(uncertain || delivery?.duplicateRisk ? `stage continuation admission is unverified: ${refusal}` : refusal);
    }
  };
  const continuationFloor = async (engine: EffectivePipelineRole["engine"], pathname: string | null, deliveredAt?: string): Promise<string | null> => {
    const admittedAt = record.continuationDispatch?.at ?? deliveredAt ?? record.requestedAt;
    if (!pathname) { if (expired) await park("continuation transcript is unavailable"); return null; }
    // Equal report/start fences make the durable reader widen its verified
    // window to this admission, even when a fast turn filled the first tail.
    const evidence = await ports.durableTurnEvidence(engine, pathname, admittedAt, admittedAt);
    const nativeStart = evidence?.turnStartedAt;
    if (nativeStart == null || nativeStart < Date.parse(admittedAt)) {
      if (expired) await park("continuation delivered; its native turn start is not yet visible");
      else { pipeline.stateDetail = "continuation delivered; waiting for its native turn start"; await persist(); ports.scheduleTick?.(1000); }
      return null;
    }
    return new Date(nativeStart).toISOString();
  };
  const rollback = async (reason: string) => {
    // Recheck here as well as before cancellation: policy may change while the
    // held reconfigure is being withdrawn, and neither a new key nor a reused
    // continuation may run on a revoked source account.
    if (!await rollbackAccountAllowed()) return;
    const previous = await ports.runtimeSwitchDelivery?.(record.from.conversationId, continueKey);
    if (previous?.state === "failed" && previous.duplicateRisk) {
      await park(`runtime switch rollback fenced: continuation arrival is unverified: ${previous.error ?? "delivery outcome unknown"}`); return;
    }
    Object.assign(attempt, { conversationId: record.from.conversationId, launchId: record.from.launchId,
      sessionId: record.from.sessionId, agentPath: record.from.agentPath, accountId: record.from.accountId });
    Object.assign(attempt.effectiveRole, { engine: record.from.engine, model: record.from.model, effort: record.from.effort, serviceTier: record.from.serviceTier ?? undefined });
    record.rollback = true; record.outcome = reason; record.phase = "continuing";
    // Cancelling a migration rearms its held message on the source. Reuse
    // that admission; a new key is safe only after a terminal send failure.
    record.continuationKey = previous?.state === "failed" ? switchOperationKey(record, "rollback") : continueKey; await persist();
    await resume(record.continuationKey);
  };
  try {
    if (await ports.runtimeSwitchKilled?.(attempt.conversationId ?? record.from.conversationId, record.requestedAt,
      record.mode === "handoff" ? [switchOperationKey(record, "stop"), switchOperationKey(record, "stop-launch")] : [])) {
      await settle("failed", "stage stopped by kill during runtime switch");
      await park("stage stopped by kill during runtime switch"); return;
    }
    const pool = ports.allowedAccountIds?.(pipeline.project, record.to.engine);
    if (record.phase === "requested" && pool && !pool.includes(record.to.accountId!)) { await settle("failed", "target account is no longer allowed; stage stays on its runtime"); return; }
    if (record.phase === "requested") {
      if (ports.conversationDeliveryOutstanding?.(record.from.conversationId)) {
        if (expired) await settle("failed", "runtime switch was not started: another delivery is pending");
        else ports.scheduleTick?.(1000);
        return;
      }
      if ((ports.engineReadiness?.(record.to.engine, pipeline.project) ?? "connected") !== "connected") { await settle("failed", "target engine is unavailable; stage stays on its runtime"); return; }
      record.phase = "cutting"; await persist();
    }
    if (record.inPlace && (record.phase === "cutting" || record.phase === "switching")) {
      /* Turbo's tier-only switch (docs/design/turbo-mode.md §2.6): the live
         thread takes the tier for its next turn and nothing restarts. A
         running turn is cut only at a tool boundary, then continued once. */
      const conversationId = record.from.conversationId;
      const tierKey = switchOperationKey(record, "tier");
      const commitInPlace = async (how: NonNullable<PipelineRuntimeSwitch["tierCut"]>) => {
        // No new native turn started. Preserve the running turn's evidence floor
        // so its completion and any report it submitted remain visible.
        record.tierCut = how;
        if (!record.turbo) {
          delete attempt.effectiveRole.preferredServiceTier; delete attempt.effectiveRole.serviceTierSource;
          attempt.effectiveRole.serviceTier = (record.appliedServiceTier === undefined ? record.to.serviceTier : record.appliedServiceTier) ?? undefined;
        }
        if (!record.turbo) attempt.runtimeAccountPin = record.to.accountPinned ? record.to.accountId : null;
        await settle("committed", `service tier ${record.to.serviceTier ?? "default"} applies from the next turn; the running turn was not cut`);
      };
      if (record.phase === "cutting" && record.cutTurnId) {
        const recovered = await ports.runtimeSwitchTierCut?.(conversationId, tierKey, record.cutTurnId) ?? "unknown";
        if (recovered === "cut") { record.tierCut = "cut"; record.cutAt = now; record.phase = "continuing"; await persist(); await resume(continueKey); return; }
        if (recovered === "turn-ended" || recovered === "cancelled") { await commitInPlace(recovered); return; }
        if (!expired) { record.phase = "switching"; await persist(); ports.scheduleTick?.(1000); return; }
        await settle("failed", "the native cut outcome could not be recovered before its deadline"); return;
      }
      if (record.phase === "cutting") {
        if (!ports.runtimeSwitchTier) throw new Error("in-place tier switch unavailable");
        let result: Awaited<ReturnType<NonNullable<PipelinePorts["runtimeSwitchTier"]>>>;
        try { result = await ports.runtimeSwitchTier(conversationId, tierKey, record.to.serviceTier, record.cut ?? "boundary", {
          project: pipeline.project, episode: record.turbo ?? "", expected: { accountId: record.from.accountId, model: record.from.model },
          beforeCut: async turnId => { record.cutTurnId = turnId; record.appliedServiceTier = record.to.serviceTier; await persist(); },
        }); }
        catch (error) { await settle("failed", `in-place tier switch refused; the stage keeps its speed: ${String(error)}`); return; }
        record.appliedServiceTier = result.appliedTier;
        if (result.cut === "none") { await commitInPlace("none"); return; }
        record.tierCut = result.cut;
        if (result.cut === "armed") {
          record.phase = "switching"; pipeline.stateDetail = "speed set; the running tool call finishes first"; await persist(); ports.scheduleTick?.(1000); return;
        }
        record.cutAt = now; record.phase = "continuing"; await persist(); await resume(continueKey); return;
      }
      const state = await ports.runtimeSwitchTierCut?.(conversationId, tierKey, record.cutTurnId) ?? "unknown";
      if (state === "armed") {
        if (expired) {
          await ports.cancelRuntimeSwitchTierCut?.(conversationId, tierKey);
          const afterCancel = await ports.runtimeSwitchTierCut?.(conversationId, tierKey, record.cutTurnId) ?? "unknown";
          if (afterCancel === "cut") { record.tierCut = "cut"; record.cutAt = now; record.phase = "continuing"; await persist(); await resume(continueKey); }
          else if (afterCancel === "cancelled" || afterCancel === "turn-ended") await commitInPlace(afterCancel);
          else await park("the native cut outcome could not be confirmed after cancellation");
        }
        else { await persist(); ports.scheduleTick?.(1000); }
        return;
      }
      if (state === "cut") { record.tierCut = "cut"; record.cutAt = now; record.phase = "continuing"; await persist(); await resume(continueKey); return; }
      if (state === "unknown" || state === "host-gone") {
        if (expired) await park("the native cut outcome could not be confirmed; stage completion needs recovery");
        else { await persist(); ports.scheduleTick?.(1000); }
        return;
      }
      /* The turn ended on its own or the cut was withdrawn. */
      await commitInPlace(state);
      return;
    }
    if (record.phase === "cutting") {
      if (record.mode === "fork") {
        if (!ports.runtimeSwitchControl) throw new Error("runtime switch control unavailable");
        await ports.runtimeSwitchControl(record.from.conversationId, record.from.agentPath!, "interrupt", switchOperationKey(record, "interrupt"), record.to);
        record.phase = "switching"; await persist();
      } else {
        /* The stop can land while its answer is lost (#3797). Without this
           record the next pass read the stopped source as a host that died
           on its own and failed the switch before any target started. The
           same stop key replays below and the switch continues to its target. */
        if (!record.stopDispatchedAt) { record.stopDispatchedAt = ports.now(); await persist(); }
        const stopped = await ports.stopStageAgent({ stageId: stage.id, attempt: attempt.n, conversationId: record.from.conversationId,
          launchId: record.from.launchId, agentPath: record.from.agentPath, paneId: null }, { operationId: switchOperationKey(record, "stop"), automatic: true });
        if (stopped.outcome !== "stopped" && stopped.outcome !== "not-running") {
          if (stopped.outcome === "unconfirmed" || stopped.outcome === "unresolved") {
            const detail = "detail" in stopped ? stopped.detail : stopped.error;
            if (expired) await park(`runtime switch stop remains unconfirmed: ${detail}`);
            else { pipeline.stateDetail = `runtime switch waiting for confirmed stop: ${detail}`; await persist(); ports.scheduleTick?.(1000); }
            return;
          }
          await settle("failed", `could not stop the running agent: ${"error" in stopped ? stopped.error : stopped.outcome}`); return;
        }
        record.cutAt = ports.now(); record.phase = "switching"; await persist();
      }
    }
    if (record.phase === "switching" && record.mode === "fork") {
      if (!record.reconfigureNoop) {
        const acknowledgement = await ports.runtimeSwitchControl!(record.from.conversationId, record.from.agentPath!, "reconfigure", reconfigureKey, record.to);
        if (acknowledgement === "already-current") { record.reconfigureNoop = true; await persist(); }
      }
      // Queue ordering puts reconfigure before the engagement that performs an account move.
      await resume(continueKey);
      const outcome = await runtimeSwitchReconfigureOutcome(record, ports);
      if (!outcome || outcome.state === "pending") {
        if (expired) {
          if (!await rollbackAccountAllowed()) return;
          try { await ports.cancelRuntimeSwitch?.(record.from.conversationId, reconfigureKey); }
          catch (error) { await park(`runtime switch did not settle; cancellation refused: ${String(error)}`); return; }
          if (!ports.cancelRuntimeSwitch) { await park("runtime switch did not settle; cancellation unavailable"); return; }
          await rollback("runtime switch exceeded its budget");
        } else { pipeline.stateDetail = `switching to ${record.to.engine}/${record.to.model}`; await persist(); ports.scheduleTick?.(1000); }
        return;
      }
      if (outcome.state === "failed") {
        const delivery = await ports.runtimeSwitchDelivery?.(record.from.conversationId, continueKey);
        if (delivery?.state === "failed" && delivery.duplicateRisk) {
          await park(`runtime switch rollback fenced: continuation arrival is unverified: ${delivery.error ?? "delivery outcome unknown"}`); return;
        }
        if (delivery?.state === "delivered") {
          if (!await rollbackAccountAllowed()) return;
          const generation = ports.conversationGeneration?.(attempt.conversationId!);
          if (!generation || !runtimeTargetsEqual(generation, record.from)) {
            await park("runtime switch rollback waiting: the source runtime generation is not confirmed"); return;
          }
          const floor = await continuationFloor(record.from.engine, record.from.agentPath, delivery.at);
          if (!floor) return;
          record.continuedAt = floor; clearOldWaits(attempt); await settle("rolled-back", outcome.error ?? "runtime switch failed; continued on previous runtime"); return;
        }
        if (!await rollbackAccountAllowed()) return;
        await ports.cancelRuntimeSwitch?.(record.from.conversationId, reconfigureKey);
        await rollback(outcome.error ?? "runtime switch failed"); return;
      }
      record.cutAt ??= now;
      record.phase = "continuing";
      if (outcome.state === "superseded") record.outcome = "superseded by another runtime selection";
      await persist();
    }
    if (record.phase === "switching" && record.mode === "handoff") {
      const role = { ...attempt.effectiveRole, engine: record.to.engine, model: record.to.model, effort: record.to.effort, serviceTier: record.to.serviceTier ?? undefined };
      delete role.preferredServiceTier; delete role.serviceTierSource;
      const input = await spawnInput(role);
      if (!record.handoff) {
        const tail: string[] = [];
        if (record.from.agentPath && fs.existsSync(record.from.agentPath)) {
          const descriptor = fs.openSync(record.from.agentPath, "r");
          try {
            const page = readMessagesPage({ descriptor, size: fs.fstatSync(descriptor).size, engine: record.from.engine },
              { kinds: new Set(["message", "tool_call", "tool_result"]), roles: new Set(["user", "assistant", "tool", "system"]), limit: 40, maxChars: 2000 });
            tail.push(...page.records.reverse().map(item => `${item.role}: ${item.text}`));
          } finally { fs.closeSync(descriptor); }
        }
        for (const args of [["status", "--porcelain"], ["log", `${pipeline.baseRef}..HEAD`, "--oneline", "-20"]]) {
          const result = await ports.exec("git", args, pipeline.worktreeDir);
          tail.push(result.code === 0 ? result.stdout.split("\n").slice(0,40).join("\n") : "Git observation unavailable");
        }
        const content = hardenedRedact(`Continue attempt ${attempt.n} from ${record.from.engine}/${record.from.model} on ${record.to.engine}/${record.to.model}. Keep the same worktree and branch. Do not reset, stash or discard work.\n${tail.join("\n")}`);
        const directory = await prepareControllerArtifactDirectory(pipeline.worktreeDir, ports.exec);
        const digest = crypto.createHash("sha256").update(content).digest("hex");
        const file = path.join(directory, `runtime-handoff-${digest}.md`);
        writeArtifact(file, content);
        const suffix = `\nContinuing on a new runtime. Read the complete handoff: ${file}\n${content.slice(0,4000)}`;
        // Externalize the bound brief if its framing and the handoff exceed the transport limit.
        let brief = input.prompt;
        if (Buffer.byteLength(brief + suffix) > 32000) {
          const briefFile = path.join(directory, `runtime-brief-${crypto.createHash("sha256").update(brief).digest("hex")}.md`);
          writeArtifact(briefFile, brief); brief = `Read the complete stage brief: ${briefFile}`;
        }
        const prompt = brief + suffix;
        record.handoff = { prompt, digest: crypto.createHash("sha256").update(prompt).digest("hex"), bytes: Buffer.byteLength(prompt) };
        record.launch = { clientAttemptId: input.clientAttemptId, launchId: null, conversationId: null }; await persist();
      }
      const receipt = record.launch?.launchId ? ports.spawnReceipt(record.launch.launchId) : null;
      if (!receipt && record.launch?.launchId && expired) {
        const stopped = await ports.stopStageAgent({ stageId: stage.id, attempt: attempt.n, conversationId: record.launch.conversationId, launchId: record.launch.launchId, agentPath: null, paneId: null }, { operationId: switchOperationKey(record, "stop-launch"), automatic: true });
        if (stopped.outcome !== "stopped" && stopped.outcome !== "not-running") { await park("runtime switch launch could not be proven stopped"); return; }
        await rollback("runtime switch launch receipt unavailable after budget"); return;
      }
      if (receipt && receipt.state !== "completed") {
        if (["failed", "conflicted"].includes(receipt.state) || stagedLaunchRecovery(receipt)?.stopped || expired) {
          if (receipt.staged || receipt.state === "path-pending") {
            ports.failStageLaunch?.(receipt.launchId, receipt.conversationId!, "runtime switch launch exceeded its budget");
            const stopped = await ports.stopStageAgent({ stageId: stage.id, attempt: attempt.n, conversationId: receipt.conversationId, launchId: receipt.launchId, agentPath: receipt.transcript, paneId: receipt.paneId }, { operationId: switchOperationKey(record, "stop-launch"), automatic: true });
            if (stopped.outcome !== "stopped" && stopped.outcome !== "not-running") { await park("runtime switch launch could not be proven stopped"); return; }
          }
          await rollback(receipt.error ?? "runtime switch launch failed"); return;
        } else { await ports.recoverStagedLaunch?.(receipt.launchId, () => pipeline.state === "running"); ports.scheduleTick?.(1000); }
        return;
      }
      let spawned;
      try {
        spawned = receipt?.state === "completed" ? receipt : await ports.spawnAgent({ ...input, prompt: record.handoff.prompt, clientAttemptId: record.launch!.clientAttemptId }, async reservation => {
          record.launch!.launchId = reservation.launchId; record.launch!.conversationId = reservation.conversationId;
          attempt.launchId = reservation.launchId; attempt.conversationId = reservation.conversationId; attempt.accountId = reservation.accountId ?? record.to.accountId;
          attempt.sessionId = null; attempt.agentPath = null;
          await persist();
        });
      } catch (error) {
        // A reserved launch may already be running. Reconcile it before rollback.
        if (record.launch?.launchId) { ports.scheduleTick?.(1000); return; }
        await rollback(String(error)); return;
      }
      Object.assign(attempt, { launchId: spawned.launchId, conversationId: spawned.conversationId,
        sessionId: spawned.sessionId, agentPath: spawned.transcript, accountId: spawned.accountId ?? record.to.accountId });
      if (!attempt.agentPath || !attempt.sessionId) {
        if (expired) await park("runtime switch launch completed without its transcript or session identity");
        else { ports.scheduleTick?.(1000); await persist(); }
        return;
      }
      // The new transcript belongs entirely to the successor, including a
      // turn that finished before its path or launch receipt was published.
      delete attempt.effectiveRole.preferredServiceTier; delete attempt.effectiveRole.serviceTierSource;
      Object.assign(attempt.effectiveRole, role); record.continuedAt = record.cutAt;
      attempt.hostEpoch = await ports.runtimeHostEpoch?.() ?? attempt.hostEpoch;
      attempt.runtimeAccountPin = record.to.accountPinned ? record.to.accountId : null;
      clearOldWaits(attempt); await settle("committed", `continued on ${record.to.engine}/${record.to.model}`); return;
    }
    if (record.phase === "continuing") {
      const key = record.continuationKey ?? continueKey;
      const delivered = await ports.runtimeSwitchDelivery?.(attempt.conversationId!, key);
      if (delivered?.state === "delivered") {
        const generation = ports.conversationGeneration?.(attempt.conversationId!);
        if (!generation) { if (expired) await park("continued runtime generation is unavailable"); else ports.scheduleTick?.(1000); return; }
        let allowed: string[] | null | undefined;
        try { allowed = ports.allowedAccountIds?.(pipeline.project, generation.engine); }
        catch (error) { await park(`runtime switch continuation fenced: account authorization unavailable: ${String(error)}`); return; }
        if (allowed && (!generation.accountId || !allowed.includes(generation.accountId))) {
          await park("runtime switch continuation fenced: actual account is no longer allowed"); return;
        }
        const floor = await continuationFloor(generation.engine, generation.agentPath, delivered.at);
        if (!floor) return;
        record.continuedAt = floor;
        // Only the runtime the conversation actually continues on is committed as the selection.
        if (!record.rollback && !record.outcome && !runtimeTargetsEqual(generation, record.to)) {
          record.outcome = record.reconfigureNoop ? "superseded by another runtime selection" : "continued on a runtime that differs from the selection";
        }
        if (!record.rollback) { delete attempt.effectiveRole.preferredServiceTier; delete attempt.effectiveRole.serviceTierSource; }
        Object.assign(attempt.effectiveRole, { engine: generation.engine, model: generation.model, effort: generation.effort, serviceTier: generation.serviceTier ?? undefined });
        Object.assign(attempt, { accountId: generation.accountId, agentPath: generation.agentPath, sessionId: generation.sessionId });
        clearOldWaits(attempt);
        attempt.hostEpoch = await ports.runtimeHostEpoch?.() ?? attempt.hostEpoch;
        if (!record.rollback && !record.outcome) attempt.runtimeAccountPin = record.to.accountPinned ? record.to.accountId : null;
        await settle(record.rollback ? "rolled-back" : record.outcome ? "superseded" : "committed", record.outcome ?? `continued on ${generation.engine}/${generation.model}`);
      } else if (delivered?.state === "failed") {
        const outcome = record.mode === "fork"
          ? await runtimeSwitchReconfigureOutcome(record, ports)
          : null;
        const operationSettled = record.mode !== "fork" || (outcome && ["applied", "superseded", "failed"].includes(outcome.state));
        const alreadyRetried = record.continuationKey === switchOperationKey(record, "continue-2");
        if (delivered.duplicateRisk) {
          await park(`runtime switch continuation is unverified: ${delivered.error ?? "arrival is unknown; replacement is fenced"}`); return;
        }
        if (!operationSettled) {
          await park(`runtime switch continuation failed; waiting for its runtime outcome: ${delivered.error ?? "delivery failed"}`); return;
        }
        if (alreadyRetried) {
          await settle("failed", `runtime switch continuation failed: ${delivered.error ?? "delivery failed"}`);
          await park(`runtime switch continuation failed: ${delivered.error ?? "delivery failed"}`); return;
        }
        record.continuationKey = switchOperationKey(record, "continue-2"); await persist(); await resume(record.continuationKey);
      } else if (expired) await park("stage stopped mid-turn; runtime switch continuation delivery is still pending");
      else { await resume(key); ports.scheduleTick?.(1000); }
    }
  } catch (error) {
    if (error instanceof RuntimeSwitchSuperseded) throw error;
    if (error instanceof RuntimeSwitchAdmissionRefused && record.mode === "fork") {
      const outcome = await runtimeSwitchReconfigureOutcome(record, ports);
      if (outcome && ["applied", "superseded", "failed"].includes(outcome.state)) {
        const reason = `runtime switch continuation was refused: ${error.message}`;
        await settle("failed", reason); await park(reason); return;
      }
    }
    pipeline.stateDetail = `runtime switch waiting: ${String(error)}`;
    if (expired) await park(`stage stopped mid-turn; runtime switch could not complete: ${String(error)}`);
    else { await persist(); ports.scheduleTick?.(1000); }
  }
}
