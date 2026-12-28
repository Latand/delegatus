import { join } from "node:path";
import { statePath } from "@/lib/configDir";
import { readStableTailRecords } from "@/lib/scanner/activity";
import { isAgentWorkRecord } from "@/lib/scanner/turnDuration";
import { turnRecordTimestamp } from "@/lib/turnRecords";
import { readRecipientPipelineEvidence } from "@/lib/state/sqliteStateStore";
import { isPipeline } from "@/lib/pipelines/storedRecord";
import { processIdentityStatus, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { codexSocketPath } from "@/lib/runtime/codexSocketTransport";
import { agentRegistry, type AgentRegistryEntry } from "@/lib/agent/registry";
import { loadFlow } from "@/lib/flows/store";
import { recoverableRuntimeSwitch } from "@/lib/pipelines/runtimeSwitch";
import { latestOperationalStageAttempt, sameActivation } from "@/lib/pipelines/attemptSelection";
import { findPipelineRecord, loadPipelinesForList } from "@/lib/pipelines/store";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import { restartCutEvidenceUnresolved, restartCutRecognized } from "@/lib/runtime/restartCutHold";
import { structuredStartupAxis } from "@/lib/runtime/startupStatus";
import { lookupOriginalSend } from "@/lib/runtime/sendSettlement";
import { readHostTurnRecord } from "@/lib/runtime/eventStore";
import { interruptionObligationDirectory, recipientInterruptionEvidence, REVIEWER_CUT_RESOLUTION, STAGE_CUT_RESOLUTION,
  type InterruptionObligation } from "@/lib/runtime/interruptionObligations";
import type { WorkEvidence, WorkObservation } from "./protectedWork";
import { deadUnboundHost, dischargeReason, type CutIdentity, type WorkRow } from "./protectedWorkInventory";

type EvidencePorts = {
  hosts(): CutIdentity[];
  archived?(sessions: string[]): Pipeline[];
  pipelines(): readonly Pipeline[];
  pipeline(id: string): Pipeline | null;
  flow?: typeof loadFlow;
  cuts(conversation: string): InterruptionObligation[];
  delivered(conversation: string, key: string, window: DeliveryWindow): boolean;
  progress?: WorkEvidence["progress"];
  /** Startup finished, adoption included, and nothing holds the row. */
  recognitionComplete(hostKey: string): boolean;
  /** Startup asked the row for a cut and decided it; adoption may still run. */
  recognized?(hostKey: string): boolean;
  cutsFinal?: WorkEvidence["cutsFinal"];
  completed?(row: Readonly<WorkRow>): boolean;
  hostEntry?(key: string): AgentRegistryEntry | null;
};

/** The host ledger closed the captured turn as completed. Claude and Codex
    hosts both keep one, named by the session in their host key. */
export function hostTurnCompleted(row: Readonly<Pick<WorkRow, "hostKey" | "turnRef">>, directory?: string): boolean {
  const engine = row.hostKey?.match(/^(claude|codex):/)?.[1];
  if (!engine || !row.turnRef) return false;
  const record = readHostTurnRecord(row.hostKey!.slice(engine.length + 1), { frames: false, directory });
  return record.state === "read" && record.turn?.turnId === row.turnRef
    && record.turn.closed?.by === "turn-ended" && record.turn.closed.status === "completed";
}

/** Only dated starts are authoritative. Replayed turn boundaries lack an
 * accounting clock. A file append or a resume notice alone proves nothing. */
export async function nativeWorkProgress(row: Readonly<WorkRow>, from: number, until: number,
  transcriptPath: string, ledgers = statePath("structured-host-events")) {
  const match = (row.hostKey ?? row.attemptKey)?.match(/^(claude|codex):(.+)$/);
  if (!match || !row.conversationId || !(from < until)) return;
  const [, engine, session] = match;
  const inside = (value: unknown) => {
    const at = turnRecordTimestamp(value);
    return at !== null && at >= from && at < until;
  };
  const ledger = await readStableTailRecords(join(ledgers, encodeURIComponent(session) + ".jsonl"));
  const codex = engine === "codex";
  const starts = new Set<string>();
  for (const event of ledger.records) {
    if (!Number.isSafeInteger(event.seq) || typeof event.turnId !== "string" || !event.turnId
      || event.turnId === row.turnRef || !inside(event.accountingAt)) continue;
    if (event.kind === "turn-started") {
      starts.add(event.turnId);
    } else if (event.kind === "turn-ended") {
      starts.delete(event.turnId);
    } else if (event.kind === "item" && starts.has(event.turnId)) {
      // Manual compaction also starts a native Codex turn. Wait for the
      // user input item even when a sample falls just after the start.
      if (codex) {
        if ((event.item as { type?: unknown } | null)?.type === "userMessage"
          && (event.phase === "started" || event.phase === "completed")) return recovered("A new turn started after restart");
        continue;
      }
      // Claude announces stdin writes before the child consumes them.
      if (event.phase !== "completed") continue;
      const echo = event.deliveryEcho as { operationId?: unknown; at?: unknown } | undefined;
      if (echo?.operationId === event.turnId && inside(echo.at)) return recovered("A new turn started after restart");
    }
  }
  const tail = await readStableTailRecords(transcriptPath, 262_144, { backfill: row.backfill ?? null });
  for (const record of tail.records) {
    if (!inside(record.timestamp) || record.isApiErrorMessage || record.isSidechain || record.isMeta
      || record.sessionId && record.sessionId !== session) continue;
    // Ignore replayed input, tool results and engine housekeeping, even if
    // they advance the scanner's general activity clock.
    if (codex) {
      const type = (record.payload as { type?: string } | null)?.type;
      if (typeof type !== "string" || type.endsWith("_output") || type.endsWith("_end")) continue;
    } else if (record.type !== "assistant") continue;
    if (isAgentWorkRecord(record, codex)) return recovered("The agent wrote new work after restart");
  }
  if (tail.integrity === "complete" && tail.backfill
    && (tail.backfill.before !== row.backfill?.before || tail.backfill.size !== row.backfill?.size)) {
    return { backfill: tail.backfill };
  }
}

type DeliveryWindow = { from: number; until: number; session?: string | null; launchId?: string | null };

/** A reservation can outlive the generation or be redirected. Only the
 * destination's dated receipt for the original key confirms dispatch. */
export function protectedDelivery(registry: ReturnType<typeof agentRegistry>, conversation: string, key: string,
  { from, until, session, launchId }: DeliveryWindow) {
  const snapshot = registry.deliverySnapshotForMessageKey(conversation, key);
  const found = lookupOriginalSend(snapshot, { conversationId: conversation, clientMessageId: key });
  if (found.kind !== "found" || found.receipt.redirectedTo || found.receipt.conversationId !== conversation
    || found.receipt.state !== "delivered" || !found.receipt.settledAt) return false;
  const at = Date.parse(found.receipt.settledAt);
  if (!(at >= from && at < until)) return false;
  if (launchId && found.operationId !== `spawn_message_${launchId}`) return false;
  const held = found.deliveryId ? snapshot.heldDeliveries[found.deliveryId] : undefined;
  const target = held?.generationId ?? snapshot.deliveryOperationOwners[found.operationId]?.targetGenerationId;
  return !!session && target === session;
}

const durable: EvidencePorts = {
  archived: sessionIds => readRecipientPipelineEvidence(statePath("state.sqlite"), { ids: [], conversationIds: [], sessionIds })
    .filter(row => row.collection === "pipelines_archive").map(row => {
      if (!isPipeline(row.value) || row.value.id !== row.key) throw Error("Invalid archived pipeline");
      return row.value;
    }),
  hosts: () => agentRegistry().deploymentHostTurns(),
  pipelines: loadPipelinesForList,
  pipeline: findPipelineRecord,
  flow: loadFlow,
  cuts: conversation => recipientInterruptionEvidence(interruptionObligationDirectory(agentRegistry().filename), [conversation]).records,
  delivered: (conversation, key, window) => protectedDelivery(agentRegistry(), conversation, key, window),
  progress: conversationProgress,
  completed: hostTurnCompleted,
  hostEntry: key => agentRegistry().hostEntry(key),
  recognitionComplete: key => structuredStartupAxis() === "ready" && !restartCutEvidenceUnresolved(key),
  recognized: restartCutRecognized,
  // A startup still running or failed can take another look at a decided row.
  cutsFinal: () => !["pending", "failed"].includes(structuredStartupAxis() ?? ""),
};

function successorHost(ports: EvidencePorts, row: Readonly<WorkRow>) {
  if (!row.hostKey || row.claimEpoch === null) return null;
  const entry = ports.hostEntry?.(row.hostKey);
  const host = entry?.structuredHost;
  if (!entry || !host || entry.claimEpoch <= row.claimEpoch || host.writerClaimEpoch !== entry.claimEpoch
    || (entry.status !== "live" && entry.status !== "idle")) return null;
  return host;
}

function retained(ports: EvidencePorts, row: Readonly<WorkRow>, requireAlive = false) {
  if (!row.process) return false;
  const host = successorHost(ports, row);
  return !!host?.process?.startIdentity && host.kind === "codex-app-server"
    && codexSocketPath(host.endpoint) !== null && sameRecordedProcessIdentity(host.process, row.process)
    && (!requireAlive || processIdentityStatus(host.process) === "alive");
}

/** An idle parked host had no turn to lose, and startup has recorded no cut.
    A Claude process normally ends with its Viewer. A Codex process outlives it,
    so one that is gone was lost. A later attempt means the work was retried. */
function idleHostKept(ports: EvidencePorts, row: Readonly<WorkRow>) {
  const { pipelineId, stageId, attempt } = row.stage!;
  const lane = ports.pipeline(pipelineId);
  const latest = lane && stageId ? latestOperationalStageAttempt(lane, stageId) : null;
  if (!row.watching || row.turnRef || latest && attempt !== null && latest.n > attempt) return false;
  if (!row.process || !row.hostKey?.startsWith("codex:")) return true;
  const current = ports.hostEntry?.(row.hostKey)?.structuredHost?.process;
  return !!current && sameRecordedProcessIdentity(current, row.process) && processIdentityStatus(current) === "alive";
}

/** An attempt that failed before the cut has no work left to lose, so only a
    turn someone started on its host since then counts. Startup has recorded no
    cut; a Codex host that is gone can still show the turn it died with. */
function endedHostLostNoTurn(ports: EvidencePorts, row: Readonly<WorkRow>) {
  if (row.completedAtHandoff || ports.completed?.(row)) return true;
  if (!row.watching || row.turnRef) return false;
  const entry = row.hostKey?.startsWith("codex:") ? ports.hostEntry?.(row.hostKey) : null;
  const host = entry?.structuredHost;
  return !host?.activeTurnRef || entry!.claimEpoch !== row.claimEpoch
    || !!host.process && processIdentityStatus(host.process) === "alive";
}

/** Whether the host was already gone when the census was taken. A turn still
    open on it was left by an earlier exit. */
function hostGone(ports: EvidencePorts, host: CutIdentity) {
  if (host.process) return processIdentityStatus(host.process) === "dead";
  if (!host.watching || !host.hostKey) return false;
  return !!host.turnRef || ["dead", "unhosted"].includes(ports.hostEntry?.(host.hostKey)?.status ?? "");
}

function staleStageHost(host: CutIdentity, lane: Pipeline | null): boolean {
  if (!lane || !host.stage) return false;
  if (lane.state === "completed" || lane.state === "closed") return true;
  const { stageId, attempt } = host.stage;
  if (!stageId) return false;
  const latest = latestOperationalStageAttempt(lane, stageId);
  if (latest && attempt !== null && attempt < latest.n) return true;
  // A membership can lack a round. Keep ambiguous hosts protected.
  const bound = lane.runs.find(run => run.stageId === stageId)?.attempts.findLast(candidate =>
    attempt !== null ? candidate.n === attempt : !!host.conversationId && candidate.conversationId === host.conversationId);
  return !!bound && (bound !== latest || bound.verdict != null);
}

/** Orphan registry entries have lost their conversation membership. Match
 * native sessions with the owning engine, retaining any ambiguous live use. */
function staleSessions(hosts: CutIdentity[], lanes: readonly Pipeline[], ports: EvidencePorts) {
  const keys = new Set(hosts.flatMap(host => !host.stage && !host.conversationId && host.hostKey ? [host.hostKey] : []));
  const stale = new Set<string>();
  if (!keys.size) return stale;
  const current = new Set<string>();
  const archived = ports.archived?.([...keys].map(key => key.slice(key.indexOf(":") + 1))) ?? [];
  for (const lane of [...lanes, ...archived]) {
    for (const run of lane.runs) {
      const latest = run.attempts.findLast(attempt => !attempt.historical);
      for (const attempt of run.attempts) {
        if (!attempt.sessionId) continue;
        const key = `${attempt.effectiveRole.engine}:${attempt.sessionId}`;
        if (!keys.has(key)) continue;
        if (lane.state === "completed" || lane.state === "closed" || attempt.verdict
          || latest && attempt.n < latest.n) stale.add(key);
        else current.add(key);
      }
    }
  }
  for (const key of current) stale.delete(key);
  return stale;
}

function capture(ports: EvidencePorts): ReturnType<WorkEvidence["capture"]> {
  let identities: CutIdentity[] = [];
  const errors = new Set<string>();
  try { identities = ports.hosts(); }
  catch { errors.add("Host cut inventory is unreadable"); }
  try {
    const pipelines = ports.pipelines();
    const lanes = new Map(pipelines.map(lane => [lane.id, lane]));
    let stale = new Set<string>();
    try { stale = staleSessions(identities, pipelines, ports); }
    catch { errors.add("Stage cut inventory is unreadable"); }
    // Archived lanes are absent from the active list. Resolve only referenced ones.
    identities = identities.filter(host => {
      if (!host.stage) return !!host.conversationId || !host.hostKey || !stale.has(host.hostKey);
      const id = host.stage.pipelineId;
      try {
        const lane = lanes.get(id) ?? ports.pipeline(id);
        if (staleStageHost(host, lane)) return false;
        const ended = lane && host.stage.stageId && latestOperationalStageAttempt(lane, host.stage.stageId)?.state;
        if (ended === "failed" || ended === "skipped") {
          if (hostGone(ports, host)) host.goneAtCut = true;
        } else if (lane?.state === "paused" || lane?.state === "needs_decision") host.parkedAtCut = true;
        return true;
      } catch {
        errors.add("Stage cut inventory is unreadable");
        return true;
      }
    });
    const hosts = new Map(identities.filter(item => item.conversationId).map(item => [item.conversationId, item]));
    for (const lane of pipelines) {
      if (lane.state !== "running" || !lane.cursor) continue;
      const stageId = lane.cursor.stageId;
      const attempt = latestOperationalStageAttempt(lane, stageId);
      if (!attempt || attempt.paneId || attempt.executionRuntime === "cloud"
        || !["running", "reviewing"].includes(attempt.state) || attempt.report || attempt.verdict != null) continue;
      const stage = { pipelineId: lane.id, stageId, attempt: attempt.n };
      const host = attempt.conversationId ? hosts.get(attempt.conversationId) : undefined;
      if (host && (!host.stage || host.stage.pipelineId === stage.pipelineId && host.stage.stageId === stage.stageId
        && (host.stage.attempt === null || host.stage.attempt === stage.attempt))) {
        host.stage = stage;
        host.owner = "pipeline controller";
        host.watching = false;
      } else {
        // Preserve the generation for native reads. A host key would also
        // require an epoch and break the handoff's stage-only match.
        const engine = attempt.effectiveRole?.engine;
        identities.push({ conversationId: attempt.conversationId, stage, hostKey: null, claimEpoch: null,
          ...(engine && attempt.sessionId ? { attemptKey: `${engine}:${attempt.sessionId}` } : {}),
          turnRef: null, watching: false, owner: "pipeline controller" });
      }
    }
  } catch { errors.add("Stage cut inventory is unreadable"); }
  identities.sort((a, b) => JSON.stringify([a.conversationId, a.hostKey, a.stage]).localeCompare(JSON.stringify([b.conversationId, b.hostKey, b.stage])));
  return { identities, ...(errors.size ? { inventoryError: [...errors].join(". ") } : {}) };
}

const recovered = (reason: string) => ({ state: "recovered" as const, reason, watching: false });
const notInterrupted = (reason: string) => ({ state: "not_interrupted" as const, reason, watching: false });
const givenUp = (reason: string) => ({ state: "given_up" as const, reason, watching: false });

function sessionOf(row: Readonly<WorkRow>) {
  return row.hostKey?.slice(row.hostKey.indexOf(":") + 1);
}

const decision = givenUp("The stage controller requires an operator decision");
// The attempt failed before the cut. This stands only if the cut took a turn
// its conversation was running since.
const endedEarlier = { failed: givenUp("The interrupted attempt was failed without a report"),
  skipped: givenUp("The interrupted attempt was skipped without a report") };

function stageOutcome(ports: EvidencePorts, row: Readonly<WorkRow>, cutAt: number, next: number): WorkObservation | null {
  const stage = row.stage!;
  const lane = ports.pipeline(stage.pipelineId);
  const attempts = lane?.runs.find(run => run.stageId === stage.stageId)?.attempts;
  const attempt = attempts?.find(candidate => candidate.n === stage.attempt);
  if (!attempts || !attempt || attempt.historical || row.conversationId && attempt.conversationId !== row.conversationId) return null;
  const inWindow = (at?: string | null) => !!at && Date.parse(at) >= cutAt && Date.parse(at) < next;
  const delivered = (candidate: PipelineStageAttempt, key?: string) =>
    !!key && !!candidate.conversationId && ports.delivered(candidate.conversationId, key, {
      from: cutAt, until: next, session: candidate.sessionId ?? (candidate === attempt ? sessionOf(row) : null),
      launchId: candidate === attempt ? null : candidate.launchId,
    });
  if (inWindow(attempt.report?.at)) return recovered("The interrupted attempt reported its outcome");
  const link = attempt.restartRecovery;
  const replacement = link && inWindow(link.requestedAt) ? link.replacementAttempt : undefined;
  let successor: PipelineStageAttempt | undefined;
  let later: PipelineStageAttempt | undefined;
  // Retry and restart both preserve the incoming edge. A new review round
  // can revisit this stage with different work. Stop at that boundary.
  for (const candidate of attempts) {
    if (candidate.historical || candidate.n <= attempt.n) continue;
    if (!sameActivation(candidate.activatedBy ?? null, attempt.activatedBy ?? null)) break;
    if (replacement != null && !successor) {
      if (candidate.n !== replacement || candidate.restartRecovery?.replacedAttempt !== attempt.n
        || candidate.restartRecovery.bootId !== link?.bootId) break;
      successor = candidate;
    } else later = candidate;
    const label = candidate === successor ? "Replacement" : "Fresh";
    if (inWindow(candidate.report?.at)) return recovered(`${label} attempt ${candidate.n} reported its outcome`);
    if (candidate.launchId && delivered(candidate, `spawn_${candidate.launchId}`)) {
      return recovered(`${label} attempt ${candidate.n} received its turn`);
    }
  }
  if (replacement != null) {
    if (successor && ["failed", "skipped", "needs_decision"].includes(successor.state)) {
      return givenUp(`Replacement attempt ${successor.n} ended ${successor.state} without confirmed delivery`);
    }
    if (lane?.state === "closed") return givenUp("The pipeline closed before the replacement received its turn");
    return { watching: false, reason: `Replacement attempt ${replacement} has no confirmed delivery` };
  }
  // A mechanical decision can still receive a lateStageReport.
  const placeholder = attempt.verdict?.status === "needs_decision" && !attempt.verdict.findings?.length
    && (attempt.pausedHostExit || recoverableRuntimeSwitch(attempt));
  if (attempt.verdict && !placeholder && inWindow(attempt.completedAt)) return recovered("The interrupted attempt settled its verdict");
  if (later && !row.parkedAtCut && lane?.state !== "closed" && !["failed", "skipped", "needs_decision"].includes(later.state)) {
    return { watching: false, reason: `Fresh attempt ${later.n} has no confirmed delivery` };
  }
  for (const resume of [attempt.restoreContinuation, attempt.severedTurn]) {
    const at = resume && ("cutAt" in resume ? resume.cutAt : resume.sightedAt);
    if (inWindow(at) && delivered(attempt, resume?.clientMessageId)) return recovered("The stage continuation was delivered");
  }
  const restore = attempt.restoreContinuation;
  if (attempt.state === "running" && restore && restore.conversationId === row.conversationId && inWindow(restore.cutAt)) {
    const host = successorHost(ports, row);
    const resumed = host?.agentStateTurnStartedAt;
    const waiting = attempt.backgroundWait;
    const freshWait = waiting && inWindow(waiting.since) && Date.parse(waiting.since) > Date.parse(restore.cutAt)
      && (waiting.silentSince ?? 0) > Date.parse(restore.cutAt) && waiting.tasks.length > 0;
    const freshTurn = host?.activeTurnRef && host.activeTurnRef !== row.turnRef
      && resumed != null && resumed > Date.parse(restore.cutAt) && resumed < next;
    if ((freshTurn || freshWait) && host?.kind === "claude-broker" && host.process && processIdentityStatus(host.process) === "alive") {
      return { workingFrom: restore.cutAt, watching: false, reason: "The restored stage is at work; its continuation is not delivered yet" };
    }
  }
  if (link && inWindow(link.requestedAt) && lane?.state !== "closed") return { watching: false, reason: "Awaiting the stage controller's replacement" };
  // A retry can fail a parked attempt later and keep its earlier completion time.
  if ((attempt.state === "failed" || attempt.state === "skipped") && !row.parkedAtCut
    && attempt.completedAt && Date.parse(attempt.completedAt) < cutAt) {
    return row.goneAtCut ? notInterrupted("The attempt had ended before the deployment") : endedEarlier[attempt.state];
  }
  if (attempt.state === "failed" || attempt.state === "skipped") return givenUp(`The interrupted attempt was ${attempt.state} without a report`);
  if (lane?.state === "closed" || attempt.state === "needs_decision") return decision;
  return null;
}

function read(ports: EvidencePorts, row: Readonly<WorkRow>, cutAt: number, next: number, successor: boolean): WorkObservation {
  const recognized = ports.recognized ?? ports.recognitionComplete;
  const stage = row.stage && stageOutcome(ports, row, cutAt, next);
  // The predecessor can sample before ownership transfers. A decision that
  // predates the cut must stay observable until the successor checks custody.
  const parked = row.parkedAtCut && row.stage && !row.obligationId;
  const ended = !row.obligationId && (stage === endedEarlier.failed || stage === endedEarlier.skipped);
  if (stage?.state && !ended && !(parked && stage === decision)) return stage;
  if (row.reviewer && row.reviewer.round !== null) {
    const round = ports.flow?.(row.reviewer.flowId)?.rounds.find(candidate => candidate.n === row.reviewer!.round);
    if (round?.verdict && round.reviewedAt && Date.parse(round.reviewedAt) >= cutAt && Date.parse(round.reviewedAt) < next) {
      return recovered("The review flow recorded the interrupted round's verdict");
    }
  }
  if (!row.conversationId) return stage ?? deadUnboundHost(row) ?? { reason: "No conversation binding for the captured work" };
  const sameTurn = ports.cuts(row.conversationId).filter(cut => cut.reason !== "account-guard"
    && cut.conversationId === row.conversationId
    && (row.hostKey ? cut.hostKey === row.hostKey && cut.claimEpoch === row.claimEpoch
      : !!row.stage && cut.stage?.pipelineId === row.stage.pipelineId
        && cut.stage.stageId === row.stage.stageId && cut.stage.attempt === row.stage.attempt)
    && (!row.process || !cut.owner || sameRecordedProcessIdentity(row.process, cut.owner))
    && (!row.stage || !cut.stage || row.stage.pipelineId === cut.stage.pipelineId
      && row.stage.stageId === cut.stage.stageId && row.stage.attempt === cut.stage.attempt)
    && (!row.turnRef || !cut.turnRef || cut.turnRef === row.turnRef));
  const atCut = sameTurn.filter(cut => Date.parse(cut.recordedAt) >= cutAt && Date.parse(cut.recordedAt) < next);
  let matching = row.obligationId ? sameTurn.filter(cut => cut.id === row.obligationId) : atCut;
  // Startup can explicitly hand a release obligation to the checkout merger
  // cut for that same process. Follow that recorded handoff only in this cut.
  if (matching.some(cut => cut.resolution === "the checkout cut accounts for this predecessor")) {
    const checkout = atCut.filter(cut => cut.boundary.startsWith("checkout-merger:") && !!cut.owner && !!row.process
      && sameRecordedProcessIdentity(row.process, cut.owner));
    if (checkout.length === 1) matching = checkout;
  }
  if (matching.length > 1) return { watching: false, reason: "Multiple interruption records match this predecessor" };
  const cut = matching[0];
  if (!cut && (parked || ended)) {
    // Recognition decides the cut. Adoption can still be running, so a host it
    // may yet take over is a loss only once the whole startup has finished.
    if (!successor || !row.hostKey || !recognized(row.hostKey)) return { reason: "Awaiting startup recognition of the parked stage" };
    if (retained(ports, row, true)) return notInterrupted("The successor adopted the same live engine");
    if (ended ? endedHostLostNoTurn(ports, row) : idleHostKept(ports, row)) return notInterrupted("Startup found no interruption for the parked stage");
    if (!ports.recognitionComplete(row.hostKey)) return { reason: "Awaiting startup adoption of the parked stage host" };
    return stage ?? { reason: "The parked stage host has not been retained" };
  }
  if (!cut && !row.obligationId && successor && retained(ports, row)) return { state: "not_interrupted", reason: "The successor adopted the same live engine" };
  if (stage?.state) return stage;
  if (!cut && !row.obligationId && !row.stage && (row.completedAtHandoff
    || successor && row.hostKey && recognized(row.hostKey) && ports.completed?.(row))) {
    return { state: "not_interrupted", reason: "The captured turn completed before release" };
  }
  // Startup withdraws a release proposal once it decides the turn had already
  // ended; a stage's withdrawn record leaves its outcome to the controller.
  if (!cut && row.obligationId && !row.stage && !atCut.length && successor && row.hostKey
    && recognized(row.hostKey)) {
    return { state: "not_interrupted", reason: "Startup found the captured turn ended before the cut" };
  }
  if (!cut && !row.obligationId && row.watching && successor && row.hostKey && recognized(row.hostKey)) {
    return { state: "not_interrupted", reason: "Startup found no interruption for the predecessor" };
  }
  if (!cut && row.obligationId) return { reason: "The bound interruption record is unavailable" };
  if (!cut) return stage ?? { reason: row.watching ? "Awaiting restart cut recognition" : "No recovery evidence for the captured turn" };
  const identity = { obligationId: cut.id, watching: false, stage: row.stage ?? cut.stage ?? null,
    owner: cut.stage ? "pipeline controller" as const : row.owner };
  if (cut.resolvedAt && Date.parse(cut.resolvedAt) >= next) {
    return { ...identity, reason: "The interruption was resolved outside this deployment" };
  }
  if (cut.state === "delivered" && !cut.resolution?.includes("compacted")) {
    return { ...identity, ...recovered("The interruption continuation was delivered") };
  }
  if (cut.state === "failed") return { ...identity, ...givenUp("The interruption continuation failed") };
  if (cut.state === "discharged") {
    if (cut.resolution === STAGE_CUT_RESOLUTION) {
      // The controller reserves the continuation with this exact cut time.
      if (stage?.workingFrom === cut.recordedAt) return { ...identity, ...stage };
      return { ...identity, owner: "pipeline controller", reason: stage?.reason ?? "Awaiting the stage controller's replacement" };
    }
    if (cut.resolution === REVIEWER_CUT_RESOLUTION) return { ...identity, owner: "review flow", reason: "Awaiting the review flow's replacement" };
    if (cut.resolution === "its pipeline stage is already settled") return { ...identity, reason: stage?.reason ?? "The stage has no confirmed report or delivery" };
    if (["a newer message already resumed the conversation", "the captured merger turn settled"].includes(cut.resolution ?? "")) {
      return { ...identity, ...recovered(cut.resolution!) };
    }
    if (cut.resolution === "a newer cut of this conversation owes its one continuation" || cut.resolution === "the checkout cut accounts for this predecessor") {
      return { ...identity, reason: cut.resolution };
    }
    // Discharge can mean expiration, an explicit stop or a superseded generation.
    return { ...identity, ...givenUp(dischargeReason(cut.resolution)) };
  }
  if (ports.delivered(row.conversationId, cut.id, { from: cutAt, until: next, session: sessionOf(row) })) {
    return { ...identity, ...recovered("The interruption continuation was delivered") };
  }
  if (cut.state === "delivered") return { ...identity, reason: "Delivery evidence was compacted before arrival could be confirmed" };
  return { ...identity, reason: stage?.reason ?? (cut.state === "submitted" ? "Continuation queued without confirmed delivery" : "Continuation still owed") };
}

export function checkoutWorkEvidence(ports = durable): WorkEvidence {
  return { capture: () => capture(ports), read: (row, cutAt, next, successor) => read(ports, row, cutAt, next, successor),
    cutsFinal: ports.cutsFinal, progress: ports.progress };
}

async function conversationProgress(row: Readonly<WorkRow>, from: number, until: number) {
  const key = row.hostKey ?? row.attemptKey;
  if (!row.conversationId || !key) return;
  const id = row.conversationId as `conversation_${string}`;
  const conversation = agentRegistry().conversation(id, { skipColdKeyInitialization: true });
  if (!conversation || conversation.id !== id || conversation.supersededBy) return;
  const generation = conversation.generations.find(item => `${conversation.engine}:${item.id}` === key);
  if (!generation) return;
  return nativeWorkProgress(row, from, until, generation.path);
}
