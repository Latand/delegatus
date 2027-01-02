import { viewerReleaseOwnsTraffic as releaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { LEGATUS_ACCESS_CHANGED, refuseTickLegatusAgenda, resumeAfterLegatusTick } from "./legatusRelay";
import { currentLegatusSeat } from "@/lib/orchestrator/legatusSeat";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { legatusDecisionsEnabled } from "@/lib/operator/settings";
import { bindSeatAgendaNotification, seatAgendaAuthorized } from "./seatAgenda";
import { SEAT_AGENDA_VERSION_PREFIX } from "./seatAgendaSchema";
import { automaticReplacementHold } from "@/lib/orchestrator/seatTurnFence";
import { wakeResponseRecoveryKey } from "./seatWakeResponse";
import { readSeatQuotaObligation, seatRequestControlled } from "./seatQuotaRecovery";
import { structuredDeliveryMcpObservation } from "@/lib/runtime/structuredDeliveryController";
import { AsyncLocalStorage } from "node:async_hooks";
import { bindResumedSeatTick } from "./resumedSeatTick";
import { seatTickCheckErrorAlarm, seatTickDeliveryAlarm } from "./seatTickWatchdog";
import { SeatTickWork, outsideSeatTickWork, seatTickMutation, seatTickWorkRemainingMs, seatTickWorkDetail, seatTickSkippedSources, seatTickIntervalNote, noteSeatTickInterval, seatTickOwedSources, settleSeatTickOwedSources, clearSeatTickOwedSources, assertSeatTickWork, guardedSeatTickPort, seatTickBoundedSource, seatTickYield as yieldToRuntime } from "./seatTickWork";
import { forEachCooperatively } from "@/lib/cooperative";
import { waitForStateLock } from "@/lib/state/lockWait";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { DeadlineExceededError, type DeadlineScheduler } from "@/lib/deadline";
import { seatTickInstructionSections, type SeatTickInstructionLine } from "./seatTickInstructions";
import { seatTickOrders, type SeatTickOrders } from "./seatTickOrders";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { pendingAutonomyReports, autonomyActive } from "./autonomy";
import { turboShownRevision } from "./turbo";
import { expireSeatAutonomy, expireSeatSchedule } from "./seatTickSettings";
import { releaseControllerForSources } from "@/lib/release/production";
import type { ReleaseController } from "@/lib/release/run";
import { runSeatAutoRotation, type SeatAutoRotationPorts } from "./seatAutoRotation";
import { DeliveryAdmissionRefusedError, type DeliveryAdmissionGuard } from "@/lib/deliveryAdmission";
import type { executeOrchestratorRotation, SeatCommandResult } from "@/lib/orchestrator/seatCommand";
import {
  recoverFailedSeatDeliveries, seatHostRecoveryKey, seatHostRecoveryCard, seatHostRecoveryLossReason, seatHostRevivalBackoffMs,
  hostLossNoticeOpen, SEAT_HOST_REVIVAL_LOST_BOUND, SEAT_HOST_REVIVAL_SETTLE_MS, SEVERING_HOST_STOPS,
  type SeatHostRecovery, type SeatHostRecoveryAlarm, type SeatHostRecoveryPorts,
} from "./seatHostRecovery";
import { closeRotatedPredecessorDeliveries, reconcileSeatUnconfirmedDeliveries } from "./seatDeliveryReconciliation";
import { rotationPredecessorsOf } from "@/lib/orchestrator/authority";
import { seatAlarmProjectName, seatRecoveryAlarmBoardText } from "./seatRecoveryAlarmRead";
import { ORPHANED_HOST_REAP } from "@/lib/runtime/hostExit";
import { sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { recoverSeatAuthentication, type SeatAuthRecoveryPorts } from "./seatAuthRecovery";
import { openSeatAuthIncident } from "./seatAuthIncident";
import { reconcileSeatWakeStop, seatAuthRefusal, seatWakesAnswered, seatWakeStopDue } from "./seatWakeStop";
import { curationForSweep, productionCurationController, type CurationController } from "@/lib/memory/curation/run";
import { machinePass } from "@/lib/memory/curation/store";
import { productionBoardMaintenanceController, type BoardMaintenanceController } from "@/lib/boardMaintenance/run";
import crypto from "node:crypto";
import path from "node:path";

import { SeatTickAccounting } from "./seatTickAccounting";

import { statePath } from "@/lib/configDir";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { activeRestartGate } from "@/lib/selfUpdate/restartGate";
import { deliverConversationMessage, type DeliveryOutcome } from "@/lib/delivery";
import { canonicalOrchestratorProject, designationDeadline, orchestratorSeatFor, seatRowAlerts, type StillbornSeatRollback } from "@/lib/orchestrator/seats";
import { recordSeatProjectSuccessions, resolveSeatProject } from "@/lib/orchestrator/seatProjectIdentity";
import { RUNTIME_IDEMPOTENCY_KEY_LIMIT, runtimeIdempotencyKeyAdmissible } from "@/lib/runtime/contracts";
import { delegatusMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import { createTask, patchTask } from "@/lib/tasks/commands";
import { loadTasksForList, mutateTasksFile } from "@/lib/tasks/store";
import { linkedContext, runsHere } from "@/lib/links/linked";
import type { BoardTask } from "@/lib/tasks/types";

import {
  MONITOR_REF_PREFIX,
  monitorClientRequestId,
  monitorRefIn,
  monitorResolutionTime,
  taskMonitorRef,
  orchestratorAlertCardText,
  seatTickRetryGuardCardText,
  seatTickSettingsCardText,
  seatTickSourceGapCardText,
  seatTickSourceGapRef,
} from "./cards";
import type { ProposalIssue } from "./githubEvidence";
import { forgeCacheView } from "@/lib/forge/cache";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { recordedProjectRemote, projectAliasSnapshot, withProjectAliasSnapshot } from "@/lib/projects/aliases";
import { projectNamesIn } from "@/lib/projects/projectName";
import { appendSeatTickRecord, readSeatTickAlarmRecords, readSeatTickRecords, SEAT_TICK_RUN_HISTORY } from "./journalStore";
import { SeatTickPendingJournal } from "./seatTickPendingJournal";
import { redactBounded, redactMonitorText } from "./redact";
import { seatMcpHealth, type SeatMcpHealth } from "./seatMcpHealth";
import { withChildFinalMessages } from "./childFinalMessage";
import { renderedSeatTickBullet, seatTickNoteRevision, seatTickProposalMessage, seatTickWakePayload } from "./report";
import { SEAT_TICK_WAKE_INTERVAL_MS, seatTickCatchUpItemCursor, seatTickDecision, seatTickPolicy, seatTickReportRequest, seatTickWakeCommit, seatTickWakeCommitPlan, seatTurnProgressing } from "./seatTick";
import { seatTickFenceBoundMs, seatTickFenceLapsesAt, seatTickFenceRetirableOnAge, seatTickFenceSentence, seatTickReportedFence, seatTickWakeFence } from "./seatTickFence";
import { effectiveSeatTickSettings, seatTickDefaultInterval, readSeatTickSettingsFile, readTurboSettings, seatTickSettingsAfterLapse, writeSeatTickSettings } from "./seatTickSettings";
import { peekSeatTickState, readSeatTickState, readSeatTickStateFile, seatTickStateAtRevision, seatTickStateForEpoch, writeSeatTickState } from "./seatTickState";
import {
  defaultSeatTickSources,
  gatherSeatTickInput,
  inactiveSeatTickInput,
  assertSeatTickInputCurrent,
  gatherSeatTickDeployInput,
  seatTickDeployPending,
  refreshSeatTickEvidence,
  seatInput,
  seatTickProjects,
  SeatTickEvidenceRefreshCanceledError,
  type SeatTickSources,
  type SeatTickWakeEvidence,
  type SeatTickWakeState,
} from "./seatTickSources";
import {
  seatTickActiveRefusalRun,
  seatTickNextRefusalRun,
  seatTickPermanentRefusal,
  seatTickRefusalCardDetail,
  seatTickRefusalCircuitOpen,
  seatTickRefusalCircuitSentence,
  seatTickRefusalReleaseDetail,
  type SeatTickRefusalBasis,
} from "./seatTickRefusal";
import { SEAT_TICK_RETIRED_WAKE_LIMIT, type SeatTickRefusalRun } from "./types";
import type {
  SeatProviderRefusal,
  SeatWakeEvidence,
  SeatQuotaWaitReason,
  SeatTickCard,
  SeatTickCheckInput,
  SeatTrafficGuard,
  SeatTickOutstandingWake,
  SeatTickPolicy,
  SeatTickProjectState,
  SeatTickRetiredWake,
  SeatTickRetirementReason,
  SeatTickRunRecord,
  SeatTickVerdict,
  SeatTickVerdictKind,
} from "./types";

/* Predecessor deliveries close a day after admission, so an hourly look is
   enough; a restart looks again at its first check. One entry per project. */
const ROTATED_CLOSE_INTERVAL_MS = 60 * 60_000;
const rotatedCloseRanAt = new Map<string, number>();
function rotatedCloseDue(project: string, now: number): boolean {
  const last = rotatedCloseRanAt.get(project);
  if (last !== undefined && now - last < ROTATED_CLOSE_INTERVAL_MS && now >= last) return false;
  if (rotatedCloseRanAt.size >= 512 && last === undefined) rotatedCloseRanAt.delete(rotatedCloseRanAt.keys().next().value!);
  return true;
}

/**
 * The seat tick controller (issue #1245).
 *
 * One in-process clock, started by the release that owns traffic beside the
 * flow pipeline controller, the Telegram scheduler and the host retirement
 * sweep. There is no scheduler service, no cron entry, no timer unit, no
 * external process and no cross-process lock. "Exactly one active ticker per
 * seat" rests on two refusals instead, because one process is not one process
 * for ever — a deploy promotes a successor beside the incumbent:
 *
 * - A second start inside THIS process is refused out loud rather than
 *   silently ignored.
 * - Every sweep re-asks whether this release still owns traffic, and a release
 *   that has been replaced refuses the sweep, says so in the journal and stops
 *   its own clock. Authority is durable and re-readable, so it answers across
 *   processes what a process-local flag cannot answer at all.
 *
 * What the thing this replaces got wrong, and what this does instead:
 *
 * - It lived in a session, so every rotation dropped it and the successor could
 *   not tell. Here the clock is the Viewer's and the state is on disk, so a
 *   rotation is a new epoch on a row that already exists.
 * - It could act under a seat that had been revoked minutes earlier. Here the
 *   seat epoch is re-read immediately before the send, and a seat that moved in
 *   between is refused — the wake is journaled as refused, and nothing about it
 *   is recorded as a wake the successor received. A send the layer accepted but
 *   kept (held behind a migration, queued with a runtime host) is remembered as
 *   outstanding, because a retained payload outlives the check that made it,
 *   and every later check asks the layer HOLDING it what became of it: still
 *   waiting, delivered after all, or settled unsent. That one question answers
 *   both halves of the tick's accounting — when a stamp may move, and what a
 *   revocation has to reach — so the two cannot drift apart.
 * - It queued its fires and then double-fired into a finished turn. Here a seat
 *   whose turn is genuinely progressing is skipped and the tick is dropped;
 *   nothing is ever held.
 * - Its empty log was equally consistent with perfect operation and with total
 *   failure. Here every check leaves a line, including a check that threw.
 */

export interface SeatTickControllerDependencies {
  /** One budget for all phases and the one immediate evidence retry. */
  workBudgetMs?: number;
  workClock?: () => number;
  workScheduler?: DeadlineScheduler;
  workStarted?: (work: SeatTickWork) => void;
  /** Turbo's sweep for a project whose episode needs work; the MCP tool writes from another process. */
  turbo?: (project: string) => void;
  seatRecovery?: SeatHostRecoveryPorts;
  seatAuth?: SeatAuthRecoveryPorts;
  seatAutoRotation?: SeatAutoRotationPorts;
  maintenance?: BoardMaintenanceController | null;
  release?: ReleaseController | null;
  curation?: CurationController | null;
  sources?: SeatTickSources;
  /** Records the identity successions seated projects owe (#1874); the sweep
      runs it before it lists the projects to check. */
  recordSuccessions?: () => unknown[];
  policy?: SeatTickPolicy | null;
  readState?: typeof readSeatTickState;
  writeState?: typeof writeSeatTickState;
  /** Persists a tick setting that reached its expiry (#1275). The reading is
      already correct without it — the expiry is applied wherever the record is
      read — so this only makes the record on disk say what the tick is
      already doing. */
  writeSettings?: typeof writeSeatTickSettings;
  appendRecord?: typeof appendSeatTickRecord;
  /** The same project's journal, paired with an overridden appendRecord. */
  readRecords?: (project: string, limit: number) => SeatTickRunRecord[];
  deliver?: typeof deliverConversationMessage;
  /** Whether the board now carries the card. See {@link ensureSeatTickCard}. */
  ensureCard?: (project: string, card: SeatTickCard, at: string) => boolean;
  proposalIssues?: (project: string, sources: SeatTickSources) => Promise<ProposalIssue[]>;
  /** Whether this release still owns viewer traffic, re-asked at admission and before upkeep. */
  ownsTraffic?: () => boolean | Promise<boolean>;
  /** Reconcile this project's ACTIVE seat against the launch it was activated
      on, before the check reads a seat (#1757). See
      {@link reconcileProvisionalSeat}. */
  reconcileSeat?: (project: string) => Promise<StillbornSeatRollback | null> | StillbornSeatRollback | null;
  /** Override the stdio MCP heartbeat read in a focused controller test. */
  mcpHealth?: (conversationId: string, designatedAt: string | null, now: number) => SeatMcpHealth;
}

/**
 * The ref of the ONE card a project carries for its unresolved wakes.
 *
 * #1594 made this ref per attempt, because a board card is re-found by its ref
 * alone and one project-wide slot let the first attempt carded shadow every
 * later one — a retired attempt's card saying the project's wakes flowed,
 * standing in front of the outstanding attempt that was holding all of them.
 * The price was one card per attempt: a seat the delivery layer refused for a
 * fortnight minted a card every two hours, 35 of them on one board.
 *
 * The shadowing is answered here instead by what the card says. The controller
 * decides once per check which attempt the card describes — the refusal run if
 * one stands, else the attempt that fences the project, else the newest — and
 * the card is kept in step with it, counting the attempts it has absorbed.
 * Per-attempt cards left on a board by the earlier scheme carry the
 * `-<hash>` suffix, and the standing card closes them when it is written.
 */
export const SEAT_TICK_WAKE_UNRESOLVED_REF = "seat-tick-wake-unresolved";
const CARD_TEXT_LIMIT = 5_000;

/**
 * The card for the children source when it cannot be fully accounted for
 * (#1465). The pull-request card's shape, with the consequence this source has:
 * what cannot be named while it stands is a finished worker whose outcome is
 * owed, or a stalled one. The detail already names the condition and what it
 * means, so an operator reading the board knows which hand it calls for.
 */
function seatTickChildrenGapCardText(projectName: string, detail: string, ref: string, at: string): string {
  return redactBounded(
    [
      "Seat tick cannot fully account for the seat's spawned children",
      "",
      `${detail}.`,
      "Wakes continue on every reason that does not depend on it, and each one names the missing evidence;"
        + " a finished worker whose outcome is owed, or a stalled one, is what cannot be named while this stands.",
      "The tick keeps asking on every check and reports nothing further until every child is accounted for"
        + " — this card is raised once per outage.",
      `Project ${projectName}. Observed ${at.slice(0, 16).replace("T", " ")} UTC.`,
      "",
      `${MONITOR_REF_PREFIX} ${ref}`,
    ].join("\n"),
    CARD_TEXT_LIMIT,
  );
}

/**
 * The card for a project's prepared wakes nobody can account for (#1465).
 *
 * The issue this closes is a wake the layer failed to deliver going silent for
 * ever. The attempt keeps its identity — see {@link reconcileOutstandingWake} —
 * and this is where the wait is made visible: the operator sees which attempt,
 * since when, what its holder last said, and whether the tick is holding the
 * project's wakes behind it. It carries no check instant, so a check that
 * changes nothing rewrites nothing.
 */
function seatTickWakeUnresolvedCardText(projectName: string, detail: string, ref: string, attempts: number, key: string): string {
  return redactBounded(
    [
      "Seat tick wake unresolved under its original key",
      "",
      /* Above the detail, so the bound on the body can never cut the line the
         next write reads its count back from. */
      `${ATTEMPTS_LINE} ${attempts}; newest key: ${key}`,
      `Project ${projectName}.`,
      "",
      `${detail}.`,
      "Nothing the wake carried is acknowledged: every outcome and lane event it named stays owed until a wake that lands names it.",
      "",
      `${MONITOR_REF_PREFIX} ${ref}`,
    ].join("\n"),
    CARD_TEXT_LIMIT,
  );
}

const ATTEMPTS_LINE = "Attempts on this card:";

/** How many attempts the standing card has absorbed once it names `key`: one
    more than it says when the key is new to it, as many as it says otherwise. */
function absorbedAttempts(existing: BoardTask | undefined, key: string): number {
  if (!existing) return 1;
  const line = existing.text.split("\n").find((entry) => entry.startsWith(ATTEMPTS_LINE));
  const match = line?.match(/^Attempts on this card: (\d+); newest key: (.*)$/);
  if (!match) return 1;
  const count = Number(match[1]);
  if (!Number.isSafeInteger(count) || count < 1) return 1;
  return match[2] === redactBounded(key, CARD_TEXT_LIMIT) ? count : count + 1;
}

/** The names a card prints: the shared rule's. `keyed` answers the key, as
    cards written before a card carried its fact did, to recognise one. */
type CardNames = (projects: readonly (string | null | undefined)[], locale: "en" | "uk") => (project: string) => string;
const keyed: CardNames = () => project => project;

function cardText(project: string, card: SeatTickCard, at: string, existing?: BoardTask, names: CardNames = projectNamesIn): string {
  if (card.kind === "check-errors") {
    const marker = redactMonitorText(`${MONITOR_REF_PREFIX} ${card.ref}`);
    return `${redactBounded([
      "Seat tick checks keep failing", "", `Alarm opening snapshot at ${at}:`,
      card.detail.replace("latest failure:", "failure at opening:"),
      "This snapshot stays unchanged during this episode. Current failures are in the seat tick journal and diagnostics. The next check retries; recovery closes this card.",
    ].join("\n"), CARD_TEXT_LIMIT - marker.length - 2)}\n\n${marker}`;
  }
  const named = () => names([project], "en")(project);
  if (card.kind === "auto-rotation" || card.kind === "host-recovery") return redactBounded(card.detail, CARD_TEXT_LIMIT);
  if (card.kind === "auth-failed" || card.kind === "disk-pressure" || card.kind === "memory-pressure") return redactBounded(`${card.detail}\n\n${MONITOR_REF_PREFIX} ${card.ref}`, CARD_TEXT_LIMIT);
  if (card.kind === "no-seat") return orchestratorAlertCardText(card.detail, at);
  if (card.kind === "mcp-unavailable") return redactBounded([
    "Orchestrator seat cannot use its Viewer MCP",
    "",
    `${card.detail}. A proven dead host is recovered through ordinary delivery. Wakes to a live host with broken MCP remain withheld.`,
    `Project ${named()}.`,
    "",
    `${MONITOR_REF_PREFIX} ${card.ref}`,
  ].join("\n"), CARD_TEXT_LIMIT);
  if (card.kind === "source-unreadable") {
    return card.ref === seatTickSourceGapRef("children")
      ? seatTickChildrenGapCardText(named(), card.detail, card.ref, at)
      : seatTickSourceGapCardText(named(), card.detail, card.ref, at);
  }
  if (card.kind === "wake-unresolved") {
    const key = card.attempt ?? card.instance ?? "";
    return seatTickWakeUnresolvedCardText(named(), card.detail, card.ref, absorbedAttempts(existing, key), key);
  }
  if (card.kind === "tick-settings") {
    const locale = operatorLocale() ?? "uk";
    return seatTickSettingsCardText({
      project,
      nameOf: names([project, card.settings?.setBy?.project], locale),
      detail: card.detail,
      reason: card.settings?.reason ?? null,
      until: card.settings?.until ?? null,
      setBy: card.settings?.setBy ?? null,
      updatedAt: card.settings?.updatedAt ?? null,
      schedule: { enabled: card.settings?.enabled ?? true, wakeIntervalMinutes: Math.round((card.settings?.wakeIntervalMs ?? SEAT_TICK_WAKE_INTERVAL_MS) / 60_000) },
      locale,
      timeZone: operatorTimeZone() ?? undefined,
    });
  }
  return seatTickRetryGuardCardText(named(), card.detail, card.ref, at);
}

/** Durable fact identity alongside any agent-facing record. Rotation and
    host-recovery keep their monitor ref here as well. */
function cardDetails(card: SeatTickCard): string {
  const fact = `${CARD_FACT_PREFIX} ${cardFact(card)}`;
  if (card.kind === "disk-pressure" && card.cleanupReport) return [fact, DISK_CLEANER_CARD_MARKER, ...(card.cleanupReport === "success" ? [CLEAN_REPORT] : [])].join("\n");
  if (card.kind !== "auto-rotation" && card.kind !== "host-recovery") return fact;
  const marker = `${MONITOR_REF_PREFIX} ${card.ref}`;
  return [fact, card.record ? redactBounded(card.record, CARD_TEXT_LIMIT) : "", marker].filter(Boolean).join("\n\n");
}

const CARD_FACT_PREFIX = "monitor-fact:";
const CLEAN_REPORT = "monitor-cleaner-success";
const DISK_CLEANER_CARD_MARKER = "monitor-cleaner-report";

/** Stable across checks and restarts, including after the create receipt expires.
    Recovery notices also distinguish an intermediate outcome from its terminal one. */
function cardFact(card: SeatTickCard): string {
  const identity = card.kind === "tick-settings" ? card.settings
    : card.kind === "host-recovery"
      ? [card.instance, card.record?.split("; ", 1)[0] ?? card.detail]
      : card.attempt ?? card.instance ?? card.ref;
  return crypto.createHash("sha256").update(JSON.stringify([card.ref, identity])).digest("hex");
}

/** A schedule belongs to the installation that runs it. A linked board also
    carries the peer's schedule card, and that one is the peer's to keep. */
function seatTickCardRunsHere(task: BoardTask, card: SeatTickCard): boolean {
  return card.kind !== "tick-settings" || runsHere(task);
}

/** Closed by a monitor whose condition cleared, with no later board move. A
    move replaces the timestamp or names its actor; hiding a card does neither,
    so a hide of a closed schedule card is read from its own instant. */
function monitorResolved(task: BoardTask, card: SeatTickCard): boolean {
  if (task.statusBy) return false;
  const close = card.kind === "tick-settings" && task.linkedScheduleClose;
  const resolvedAt = close && close.statusStamp === task.sync?.s.status && close.updatedAt === task.updatedAt
    ? close.resolvedAt : monitorResolutionTime(task);
  if (!resolvedAt) return false;
  return card.kind !== "tick-settings" || !task.groupHidden || Date.parse(task.groupHidden.at) <= Date.parse(resolvedAt);
}

/** Whether a closed schedule card carries the schedule again under its own id.
    One taken off the board, by Hide or by its board choice, does so only when a
    linked installation closed it: the schedule it was hidden under is still
    running. Once this installation ended that schedule, the next one needs a
    notice the operator can see. */
function scheduleCardReturns(task: BoardTask, card: SeatTickCard): boolean {
  if (!monitorResolved(task, card) || !seatTickCardRunsHere(task, card)) return false;
  if (!task.groupHidden && task.board !== "hidden") return true;
  const closed = task.sync?.s.status;
  const self = linkedContext().self;
  return Boolean(closed && self && !closed.endsWith(`.${self.prefix}`));
}

function completedSeatTickCard(tasks: readonly BoardTask[], project: string, card: SeatTickCard, at: string, recentCreates: readonly { taskId: string; clientRequestId: string }[] = []): boolean {
  const expected = cardFact(card);
  return tasks.some(task => {
    if (task.status !== "done" || canonicalOrchestratorProject(task.project) !== project || taskMonitorRef(task) !== card.ref || !seatTickCardRunsHere(task, card)) return false;
    // A monitor-resolved condition can recur; a seat/operator dismissal holds.
    if (card.kind !== "auto-rotation" && monitorResolved(task, card)) return false;
    const fact = task.details?.match(/^monitor-fact: ([a-f0-9]{64})$/m)?.[1];
    if (fact) return fact === expected;
    // Legacy creates stored their occurrence identity in the receipt. Use it
    // where available so an old closed card cannot mask a later occurrence.
    const receipt = recentCreates.find(row => row.taskId === task.id);
    if (receipt) {
      const legacyIdentity = card.instance ?? card.attempt;
      const requestId = monitorClientRequestId(legacyIdentity
        ? `${card.ref}:${project}:${legacyIdentity}` : `${card.ref}:${project}`);
      if (receipt.clientRequestId !== requestId) return false;
      // The original settings receipt names only the project, so it cannot
      // distinguish revisions. Its rendered card is the only surviving
      // evidence of which settings were dismissed.
      if (card.kind === "tick-settings" && !legacyIdentity) {
        return task.text === cardText(project, card, at, undefined, keyed);
      }
      return true;
    }
    // Some older card kinds kept their identity in the rendered body.
    if (card.kind === "tick-settings") return task.text === cardText(project, card, at, undefined, keyed);
    if (card.kind === "wake-unresolved") return task.text.split("\n").some(line =>
      line.match(/^Attempts on this card: \d+; newest key: (.*)$/)?.[1] === redactBounded(card.attempt ?? card.instance ?? "", CARD_TEXT_LIMIT));
    if (card.kind === "source-unreadable" && card.instance) return task.text.includes(`since ${card.instance.slice(0, 16).replace("T", " ")} UTC`);
    if (card.kind === "host-recovery" || card.kind === "auto-rotation") return task.text === cardText(project, card, at);
    // MCP and check-error cards carried no occurrence in their legacy body.
    // Without a receipt there is no proof that the current fact was dismissed.
    return false;
  });
}

function instanceRef(ref: string, instance: string): string {
  return `${ref}-${crypto.createHash("sha256").update(instance).digest("hex").slice(0, 32)}`;
}

/**
 * One board card per condition, found by its `monitor-ref:` line rather than by
 * a receipt — so the idempotency survives a restart, and an operator who edits
 * the text above the marker keeps it.
 *
 * Two kinds of card meet here. A condition that HAPPENED (no seat, a wake
 * reason the guard stopped) is written once and left for the operator to
 * close. A STANDING state — a project's tick settings (#1275) — is instead
 * kept in step with the state it describes: its text is rewritten when the
 * setting changes, and the card is closed by the first check that reads the
 * project back on its defaults, so the board never claims a quiet tick that is
 * ticking again. The card body is stamped with when the SETTING was recorded,
 * so a settled state rewrites nothing check after check.
 *
 * It answers whether the board now carries what the card asked for, because one
 * caller has to know: the source-gap row records that the operator was told
 * (#1298), and that may only be written when the telling happened. A create the
 * board refused is a false, and so is a close that did not take; an open card
 * already standing for this condition is a true, as is a replayed create — with
 * a per-outage receipt (see {@link SeatTickCard.instance}) a replay means this
 * very outage was carded by an earlier check.
 */
export function ensureSeatTickCard(project: string, card: SeatTickCard, at: string): boolean {
  return prepareSeatTickCard(project, card, at)?.() ?? true;
}

// The write repeats the decision under the task store's own transaction.
function prepareSeatTickCard(project: string, card: SeatTickCard, at: string): (() => boolean) | null {
  // Authentication and automatic rotation notices are separate occurrences. An older owed card can
  // finish beside a newer incident without rewriting or closing its notice.
  if ((card.kind === "auth-failed" || card.kind === "auto-rotation" || card.kind === "host-recovery" || card.kind === "disk-pressure" || card.kind === "memory-pressure") && card.instance) card = { ...card, ref: instanceRef(card.ref, card.instance) };
  /* The board file is resolved HERE, per call, rather than taken from the
     module-load default `mutateTasksFile` would otherwise use. That default is
     frozen the first time `@/lib/tasks/store` is imported anywhere in the
     process, so which file this writes to would depend on which module got
     imported first — the same reason `root/store.ts`, `flows/store.ts` and
     `session/titleStore.ts` each resolve their own path at call time. The tick
     is the one writer here that runs on a timer against whatever state dir the
     process is pointed at, so a stale path would put a real board card in
     someone else's board. In the Viewer both readings are identical. */
  const file = statePath("tasks.json");
  /* Most checks decide nothing new: the condition is still clear, or its card
     already says what it should. Such a check is answered from a read, and
     only a real create, close or rewrite takes the write below, which rebuilds
     and fingerprints every task under the lease (#1987). A card that changes
     between this read and a later check is simply seen by that check. */
  const tasks = loadTasksForList(file);
  // Only the read preflight shares aliases; the writer takes fresh authority.
  if (withProjectAliasSnapshot(projectAliasSnapshot(), (): boolean => seatTickCardIsCurrent(project, card, at, tasks))) return null;
  return () => mutateTasksFile<boolean>((loaded) => {
    const absorbed = closeAttemptCards(loaded.tasks, project, card);
    const state = { ...loaded, tasks: absorbed ?? loaded.tasks };
    /* The per-attempt cards this write closed are a change of their own, kept
       whatever the card itself turns out to need. */
    const unchanged = absorbed ? { state, result: true } : { state: undefined, result: true };
    const existing = standingSeatTickCard(state.tasks, project, card);
    if (card.kind === "disk-pressure" && card.cleanupReport) {
      const previous = existing ?? state.tasks.findLast(task => canonicalOrchestratorProject(task.project) === project && taskMonitorRef(task) === card.ref);
      const text = cardText(project, card, at, previous);
      const details = cardDetails(card);
      const board = card.state === "resolved" && card.cleanupReport === "success" ? "hidden" : "shown";
      if (previous?.text === text && previous.details === details && previous.board === board && (card.state !== "resolved" || previous.status === "done")) return unchanged;
      const created = previous ? null : createTask(state.tasks, { project, text, details, placement: "unplaced",
        clientRequestId: monitorClientRequestId(`${card.ref}:${project}`) }, state.recentCreates, { allowBoardOverflow: true });
      if (created && !created.ok) return { state: undefined, result: false };
      const id = previous?.id ?? (created?.ok ? created.task.id : null);
      if (!id) return { state: undefined, result: false };
      const patched = patchTask(created?.ok ? created.tasks : state.tasks, id,
        { text, details, board, ...(card.state === "resolved" ? { status: "done" } : {}) }, at, { allowBoardOverflow: true });
      return patched.ok ? { state: { ...state, tasks: patched.tasks, recentCreates: created?.ok ? created.recentCreates : state.recentCreates }, result: true }
        : { state: undefined, result: false };
    }
    if (card.state === "resolved") {
      if (!existing) return unchanged;
      const resolvedAt = new Date().toISOString();
      const closed = patchTask(state.tasks, existing.id, { status: "done",
        ...(card.kind === "disk-pressure" && existing.details?.split("\n").includes(CLEAN_REPORT) ? { board: "hidden" } : {}),
        details: `monitor-resolved-at: ${resolvedAt}\n\n${existing.details ?? ""}`.trim(),
      }, resolvedAt);
      if (!closed.ok && card.kind === "auto-rotation") throw new Error(closed.error);
      return closed.ok
        ? { state: { tasks: closed.tasks, recentCreates: state.recentCreates }, result: true }
        : { state: absorbed ? state : undefined, result: false };
    }
    if (completedSeatTickCard(state.tasks, project, card, at, state.recentCreates)) return unchanged;
    const text = cardText(project, card, at, existing);
    const details = cardDetails(card);
    if (existing) {
      /* A card for something that HAPPENED is left exactly as it stands: its
         body carries the instant it was observed, so rewriting it would churn
         the board once per check for as long as the condition holds. Only a
         card that tracks a standing state — the one kind that declares its
         `state` — is kept in step with what it describes. */
      if (card.state !== "open") return unchanged;
      if (card.kind === "disk-pressure" && existing.details?.split("\n").includes(DISK_CLEANER_CARD_MARKER)) return unchanged;
      if (card.kind === "check-errors" && existing.details?.split("\n").includes(details)) return unchanged;
      if (existing.text === text && existing.details === details) return unchanged;
      const updated = patchTask(state.tasks, existing.id, { text, details });
      if (!updated.ok && card.kind === "auto-rotation") throw new Error(updated.error);
      return updated.ok
        ? { state: { tasks: updated.tasks, recentCreates: state.recentCreates }, result: true }
        /* The condition is on the board either way; only its wording is stale. */
        : unchanged;
    }
    if ((card.kind === "mcp-unavailable" || card.kind === "auto-rotation" || card.kind === "host-recovery" || card.kind === "check-errors" || card.kind === "tick-settings") && card.state === "open") {
      /* Reopen the same card after a later outage or when a recovery's terminal
         outcome follows a closed intermediate notice. Creating with its durable
         receipt would replay the completed task without updating the notice.
         A schedule card returns only from a monitor's close, which is also how
         a linked installation on an older release closes this one's card. */
      const completed = state.tasks.findLast((task) =>
        canonicalOrchestratorProject(task.project) === project
        && task.status === "done"
        && taskMonitorRef(task) === card.ref
        && (card.kind !== "tick-settings" || scheduleCardReturns(task, card)));
      if (completed) {
        const reopened = patchTask(state.tasks, completed.id, { status: "inbox", text, details });
        if (!reopened.ok && card.kind === "auto-rotation") throw new Error(reopened.error);
        return reopened.ok
          ? { state: { tasks: reopened.tasks, recentCreates: state.recentCreates }, result: true }
          : { state: absorbed ? state : undefined, result: false };
      }
    }
    const created = createTask(state.tasks, {
      project,
      text,
      details,
      placement: "unplaced",
      // New facts have independent receipts even while a completed fact's receipt remains.
      clientRequestId: monitorClientRequestId(`${card.ref}:${project}:${cardFact(card)}`),
    }, state.recentCreates, { allowBoardOverflow: true });
    if (!created.ok && card.kind === "auto-rotation") throw new Error(created.error);
    if (!created.ok) return { state: absorbed ? state : undefined, result: false };
    if (created.replay) return unchanged;
    return { state: { tasks: created.tasks, recentCreates: created.recentCreates }, result: true };
  }, file);
}

function standingSeatTickCard(tasks: readonly BoardTask[], project: string, card: SeatTickCard): BoardTask | undefined {
  const fact = card.kind === "check-errors" && card.instance !== undefined ? cardDetails(card) : null;
  return tasks.find((task) => {
    if (canonicalOrchestratorProject(task.project) !== project || task.status === "done") return false;
    const ref = taskMonitorRef(task);
    // Older long snapshots could lose the trailing ref to truncation. Their
    // durable episode fact still proves which alarm they describe.
    return (ref === card.ref && seatTickCardRunsHere(task, card)) || (fact !== null && task.details?.split("\n").includes(fact) === true);
  });
}

/** Whether the board already holds exactly what {@link ensureSeatTickCard}
    would leave there, so the check has nothing to write. */
function seatTickCardIsCurrent(project: string, card: SeatTickCard, at: string, tasks: readonly BoardTask[]): boolean {
  if (card.kind === "disk-pressure" && card.cleanupReport) return false;
  if (card.kind === "wake-unresolved" && tasks.some((task) => isAttemptCard(task, project))) return false;
  const existing = standingSeatTickCard(tasks, project, card);
  if (card.state === "resolved") return !existing;
  if (completedSeatTickCard(tasks, project, card, at)) return true;
  if (!existing) return false;
  if (card.state !== "open") return true;
  if (card.kind === "disk-pressure" && existing.details?.split("\n").includes(DISK_CLEANER_CARD_MARKER)) return true;
  const details = cardDetails(card);
  // Check-error cards retain the opening snapshot of their durable episode.
  if (card.kind === "check-errors") return existing.details?.split("\n").includes(details) ?? false;
  return existing.text === cardText(project, card, at, existing) && existing.details === details;
}

/** An open card the per-attempt scheme left for this project (#1594), whose
    ref is the standing one with the attempt's hash after it. */
function isAttemptCard(task: BoardTask, project: string): boolean {
  if (task.status === "done" || canonicalOrchestratorProject(task.project) !== project) return false;
  return monitorRefIn(task.text)?.startsWith(`${SEAT_TICK_WAKE_UNRESOLVED_REF}-`) === true;
}

/** Close the per-attempt cards the standing card replaces, or null when there
    are none. Only a `wake-unresolved` write absorbs them. */
function closeAttemptCards(tasks: BoardTask[], project: string, card: SeatTickCard): BoardTask[] | null {
  if (card.kind !== "wake-unresolved") return null;
  let next: BoardTask[] | null = null;
  for (const task of tasks) {
    if (!isAttemptCard(task, project)) continue;
    const closed = patchTask(next ?? tasks, task.id, { status: "done" });
    if (closed.ok) next = closed.tasks;
  }
  return next;
}

/**
 * Whether the seat actually has the message, judged at the moment of the send.
 *
 * A send the delivery layer accepted is not the same as a wake the seat
 * received. `held` parks it behind an account migration, `queued` and
 * `delivering` leave it with the runtime host and not the audience, and
 * `pending` has not reached a host at all. Recording any of those as a wake
 * starts the hourly clock on a message nobody read, and — worse — acknowledges
 * the lifecycle events that produced it, which are then never offered again.
 *
 * `queued` is the one worth spelling out, because a structured host admits
 * EVERY send as queued whether it is idle or mid-turn: the answer here is not
 * "the host is busy", it is "the runtime host has this and the seat does not
 * yet". Which is exactly why a false is not the end of the story. The wake is
 * recorded against the operation the runtime host queued it under, and
 * {@link reconcileOutstandingWake} asks that host what became of it — so the
 * message the host does deliver is credited at the next check instead of being
 * disbelieved for ever, and the message it has not delivered yet can still be
 * taken back out of its queue.
 */
export function wakeReached(outcome: DeliveryOutcome): boolean {
  if (!outcome.ok) return false;
  switch (outcome.outcome) {
    case "held":
    case "queued":
    case "delivering":
    case "pending":
      return false;
    default:
      return true;
  }
}

function deliveryOutcomeLabel(outcome: DeliveryOutcome): string {
  return outcome.ok ? outcome.outcome ?? "delivered" : "failed";
}

/**
 * What the delivery layer said when it would not take the wake (#1771), or
 * null when it took it.
 *
 * The layer's own words, redacted and bounded like every other reason the
 * monitor writes down. It goes on the check's journal line, which is what the
 * seat surface reads back as the last run's detail — so a refusal is legible
 * where the mute tick is noticed, without asking the seat.
 */
function sendRefusalDetail(outcome: DeliveryOutcome): string | null {
  if (outcome.ok) return null;
  return `the delivery layer would not take the wake: ${redactBounded(outcome.error || "no reason was returned", REASON_LIMIT)}`;
}

function verdictDetail(verdict: SeatTickVerdict): string | null {
  if (verdict.kind === "skipped") return "the seat's turn is progressing; the tick is dropped, never queued";
  if (verdict.kind === "wake") {
    /* The gap is journaled beside the reasons, not in place of them (#1298):
       a wake that went out over an unreadable source has to be readable back
       as exactly that, or the journal shows a healthy hour where one reason
       was blind. */
    return [...verdict.reasons.map((reason) => reason.detail), ...verdict.gaps.map((gap) => gap.detail)].join("; ");
  }
  return verdict.detail;
}

/**
 * The wake's identity, and with it its idempotency.
 *
 * `clientMessageId` is the delivery layer's idempotency key, so this decides
 * which two sends are the same message. Both halves matter:
 *
 * - What the wake SAYS — the seat epoch, the reasons, the state fingerprint
 *   they were raised against — so a wake that never landed is re-raised at the
 *   next check under the same key and replays instead of stacking a second
 *   copy of a message the seat may still receive. A wake RELEASED as proven
 *   never executed is the one exception, and the reverse: its key is spent in
 *   the layers that refused it, so its replacement folds it in and is a new
 *   message to them (see {@link releasedWakeIdentity}).
 * - WHICH wake it is — the stamp of the last delivered one, which only a
 *   landed send advances. Without it the hourly wake on an unchanged board
 *   would carry the previous hour's key and be swallowed as a replay: silence
 *   the seat could not tell from a healthy board.
 *
 * The project's monitor prompt is part of what the wake says, so it belongs in
 * the first half — see {@link wakePromptIdentity} for why it is folded in as a
 * digest and why a promptless wake keeps the key it always had.
 */
function wakeClientMessageId(
  project: string,
  seatEpoch: number,
  verdict: SeatTickVerdict,
  context: { fingerprint: string; lastWakeAt: string | null; monitorPrompt: string | null; operatorInstructions: string | null; instructionLines?: SeatTickInstructionLine[]; instructionReview?: string; orders?: readonly string[]; releasedWake?: SeatTickProjectState["releasedWake"] },
): string {
  const shape = verdict.kind === "wake"
    ? verdict.reasons.map((reason) => reason.kind).sort().join(",")
    : "proposal";
  // Fold instructions into the fixed-size board digest so edits change the
  // payload identity without lengthening a key already near the runtime bound.
  const instructed = context.operatorInstructions
    ? crypto.createHash("sha512").update(JSON.stringify([context.fingerprint, context.operatorInstructions, context.instructionLines, ...(context.instructionReview ? [context.instructionReview] : [])])).digest("hex").slice(0, context.fingerprint.length)
    : context.fingerprint;
  const fingerprint = context.orders?.length
    ? crypto.createHash("sha512").update(JSON.stringify([instructed, context.orders])).digest("hex").slice(0, context.fingerprint.length) : instructed;
  const agenda = verdict.kind === "wake" ? verdict.items.filter(item => item.kind === "agenda").map(item => item.itemVersion) : [];
  const agendaSignature = agenda.length ? ":" + crypto.createHash("sha256").update(JSON.stringify(agenda)).digest("hex").slice(0, 16) : "";
  return boundedWakeIdentity(`${seatMessageKeys.tick}${project}:${seatEpoch}:${context.lastWakeAt ?? "first"}:${shape}:${fingerprint}`
    + agendaSignature + wakePromptIdentity(context.monitorPrompt)
    + releasedWakeIdentity(context.releasedWake ?? null), project, seatEpoch);
}

/**
 * THE SAME IDENTITY, INSIDE THE BOUND THE DELIVERY LAYERS ENFORCE (#1771).
 *
 * The composition above is readable on purpose — every part of it is a fact an
 * operator reads straight off the key — and it grew one clause at a time
 * (#1280's prompt digest, #1672's released-wake digest) while nothing measured
 * it. The runtime journal refuses a key over
 * {@link RUNTIME_IDEMPOTENCY_KEY_LIMIT} characters inside its own admission,
 * before it writes an operation, an outbox effect or a ledger entry. So a
 * project whose name, stamp, reason list and two digests together crossed that
 * bound had every wake refused at the journal: nothing reached the seat,
 * nothing landed, `lastWakeAt` never moved, and the age-bound retirement then
 * appended the released-wake digest — making the replacement key LONGER than
 * the key it replaced. That loop cost a live seat a day of wakes.
 *
 * So the readable form is kept wherever it fits, byte for byte, and an
 * outstanding wake prepared under it still replays under it. A composition
 * that does not fit collapses into a digest of ITSELF behind the two parts an
 * operator needs to find the row at all — the project and the seat epoch. It
 * is derived from the whole composition, so two wakes are the same message
 * here exactly when they were the same message before, and the project name is
 * truncated rather than the digest when even that does not fit.
 */
function boundedWakeIdentity(identity: string, project: string, seatEpoch: number): string {
  if (runtimeIdempotencyKeyAdmissible(identity)) return identity;
  const tail = `:${seatEpoch}:digest-${crypto.createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
  const head = `${seatMessageKeys.tick}${project}`;
  return `${head.slice(0, Math.max(0, RUNTIME_IDEMPOTENCY_KEY_LIMIT - tail.length))}${tail}`;
}

/**
 * The released attempt's share of the next wake's identity (#1672).
 *
 * A wake released as proven never executed leaves its key bound in the
 * runtime journal to the operation the journal refused, and the delivery
 * record re-arms that same operation for the same key. The wake raised in its
 * place carries the same obligations and, with nothing landed, the same stamp
 * and fingerprint — so without this it would be the same key, and the journal
 * would answer it by replaying the refusal, check after check, delivering
 * nothing. Folding the released key in makes the replacement a new message to
 * both layers, and keeps it one: the marker stands until a landing moves the
 * stamp, so an unlanded replacement still replays under its own key.
 */
function releasedWakeIdentity(released: SeatTickProjectState["releasedWake"]): string {
  if (!released) return "";
  return `:after-${crypto.createHash("sha256").update(released.clientMessageId).digest("hex").slice(0, 16)}`;
}

/**
 * The prompt's share of the wake's identity (#1280).
 *
 * The prompt is text the wake carries, and the delivery layer refuses a CHANGED
 * payload sent under a key it is already holding. So without this, a wake
 * carrying one prompt that the layer held or queued, followed by the record
 * being changed to another, produced the same key with different text at the
 * very next check: the replacement was refused, over and over, until the
 * outstanding wake settled on its own. Replacing and clearing a standing
 * instruction is the ordinary use of the field, so that is the ordinary case.
 *
 * A digest, because the key is a durable identifier written into the row, the
 * journal and the delivery layer's reservation, and a thousand characters of a
 * project's own prose has no business in any of them. Bounded, and derived from
 * the prompt alone, so the same prompt is the same identity at every later
 * check — which is what keeps an unlanded wake a replay the layer recognizes.
 *
 * A project with no prompt contributes NOTHING here, not the digest of an empty
 * string: the promptless key is byte for byte the key it was before the field
 * existed, so a promptless wake already outstanding still replays under it.
 * Nothing here decides WHEN a seat is woken; this decides which two sends the
 * delivery layer is entitled to treat as one message.
 */
function wakePromptIdentity(monitorPrompt: string | null): string {
  if (!monitorPrompt) return "";
  return `:prompt-${crypto.createHash("sha256").update(monitorPrompt).digest("hex").slice(0, 16)}`;
}

const REVOKED_WAKE_REASON = "the seat tick revoked a wake raised for a seat that has since been replaced";
/** The same revocation for the other retirement (#1746): the attempt was
    retired unresolved on its age, a later wake carries everything it named, and
    the payload is worth taking back out of the queue precisely because the seat
    it is addressed to is still the seat — the one duplicate this issue accepts
    is a duplicate it need not accept where the holder will still give it up. */
const RETIRED_ON_AGE_WAKE_REASON = "the seat tick revoked a wake it retired unresolved after its age bound, whose obligations a later wake carries";

/** What the holder answered about an attempt, with the evidence it showed. A
    holder that could not answer at all is `unreadable`, with why. */
interface WakeObservation {
  observed: SeatTickWakeState | "unreadable";
  evidence: SeatTickWakeEvidence | null;
  reason: string;
}

/** Ask the holder, and never let its failure take the check down: a holder
    that cannot answer is not evidence either way, so the attempt stays
    outstanding and the next check asks again. */
async function observeWake(sources: SeatTickSources, wake: SeatTickOutstandingWake): Promise<WakeObservation> {
  try {
    const answer = await sources.wakeState(wake);
    return typeof answer === "string"
      ? { observed: answer, evidence: null, reason: "" }
      : { observed: answer.state, evidence: answer.evidence, reason: "" };
  } catch (error) {
    return { observed: "unreadable", evidence: null, reason: redactMonitorText(error instanceof Error ? error.message : "unknown error") };
  }
}

/** Bounded prose for a reason the delivery layer wrote. */
const REASON_LIMIT = 200;

/**
 * The evidence behind a holder's answer, in one clause an operator can check:
 * the operation the record holds under the key, what the record says of it,
 * and what the runtime journal answered. Null when the answer showed none.
 */
function evidenceSummary(evidence: SeatTickWakeEvidence | null): string | null {
  if (!evidence) return null;
  const parts: string[] = [];
  if (evidence.record) {
    const record = evidence.record;
    const ending = record.state === "delivered" ? "delivered"
      : record.state === "in-flight" ? "in flight"
        : record.resend === "safe" ? "failed, proven lost" : "failed, unverified";
    parts.push(`delivery record: ${ending}${record.reason ? ` — ${redactBounded(record.reason, REASON_LIMIT)}` : ""}`);
  } else {
    parts.push("delivery record: nothing under the key");
  }
  parts.push(evidence.operationId ? `operation ${evidence.operationId}` : "no operation named");
  const journal = evidence.journal;
  parts.push(journal === "no-record" ? "runtime journal holds no record of it"
    : journal === "unreachable" ? "runtime journal unreachable"
      : journal === "unasked" ? "runtime journal not asked"
        : `runtime journal: ${journal.status}${journal.reason ? ` — ${redactBounded(journal.reason, REASON_LIMIT)}` : ""}`);
  if (evidence.recorded === "lost") parts.push("the delivery record was settled lost on the journal's own verdict");
  if (evidence.confirmation === "destination-transcript") parts.push("the destination transcript contains the frozen wake");
  if (evidence.confirmation === "claude-ledger") parts.push("the Claude delivery ledger confirms the original operation's arrival");
  if (evidence.recorded === "delivered") parts.push(evidence.confirmation === "claude-ledger"
    ? "the delivery record was settled delivered on that confirmation"
    : "the delivery record was settled delivered on the journal's own verdict");
  if (evidence.recorded === "refused") parts.push("the delivery record could not take the journal's verdict and keeps its own answer; the release rests on the journal alone");
  return parts.join("; ");
}

/** The holder's last word for a card or a journal line. */
function holderAnswer(observation: WakeObservation): string {
  if (observation.observed === "unreadable") return `could not be read${observation.reason ? ` (${observation.reason})` : ""}`;
  const summary = evidenceSummary(observation.evidence);
  return `answered "${observation.observed}"${summary ? ` (${summary})` : ""}`;
}

/** A settlement's own detail, with the evidence it rests on beside it. */
function withEvidence(detail: string, observation: WakeObservation): string {
  const summary = evidenceSummary(observation.evidence);
  return summary ? `${detail}; ${summary}` : detail;
}

/**
 * What ends a kept attempt, one exit per line. An attempt fenced for days is
 * a fence an operator has to be able to reason about, so every exit the tick
 * will take on its own is named — and, when the journal holds no record of
 * the operation, it says plainly that an operator discard cannot reach it
 * either. Read by the card that carries the attempt and by the diagnostic
 * surface, so the two never disagree about what would end it.
 */
export function seatTickAttemptExits(evidence: SeatTickWakeEvidence | null, lapsesAt?: string | null): string[] {
  const exits = [
    "the delivery record or the runtime journal reporting the operation delivered, which credits the plan the wake was raised on",
    "the journal reporting it rejected or failed before actuation, or the record proving it lost, which releases the key and lets the next check raise the wake again",
    "the seat being superseded by a different conversation at a higher epoch, which retires the attempt and lets the successor's own wake go out",
    /* #1746 replaced the line that stood here — "age alone ends nothing" — and
       the replacement has to say what the age does end. Not the obligation: an
       attempt retired on age keeps its key and its payload, is never re-sent
       and credits nothing whatever becomes of it. What ends is the fence. */
    `its age bound${lapsesAt ? ` at ${lapsesAt.slice(0, 16).replace("T", " ")} UTC` : " — two of this project's wake intervals, and never less than an hour, from when it was prepared"}, which retires it unresolved: it is never re-sent and credits nothing, and the obligations it named are re-derived by the next check, which may wake the seat`,
  ];
  if (evidence?.journal === "no-record" && evidence.operationId) {
    exits.push(`the runtime journal holds no record under operation ${evidence.operationId}, so an operator discard of that operation cannot reach it; supersession and the age bound are the exits left that need no new evidence`);
  }
  return exits;
}

function keptAttemptExits(evidence: SeatTickWakeEvidence | null, lapsesAt: string | null): string {
  return ` What ends it: ${seatTickAttemptExits(evidence, lapsesAt).join("; ")}.`;
}

/**
 * Positive proof that the seat an attempt was addressed to has been replaced
 * (#1594), or null.
 *
 * This is deliberately stricter than the `replaced` test that decides whether
 * to REVOKE an attempt, because it licenses something else: releasing the fence
 * that keeps a second wake out of flight. Revocation is safe on weak evidence —
 * taking a payload back from a seat that turns out to still be there costs one
 * wake. Releasing the fence on weak evidence puts two wakes in flight to one
 * seat, which is the failure the fence exists for. So it takes all three:
 *
 * - a seat that is actually there, because a seat file that reads empty or
 *   could not be read is an absence of evidence, not a successor;
 * - a strictly higher epoch, which is the project's own monotonic proof that
 *   the seat moved on rather than a row that disagrees about which seat it is;
 * - a different conversation, because a re-designation of the SAME conversation
 *   at a higher epoch is one seat: a payload still in the queue for it would
 *   reach the live seat, and a second wake beside it is exactly a duplicate.
 */
function supersededSeat(
  seat: { conversationId: string | null; seatEpoch: number } | null,
  wake: SeatTickOutstandingWake,
): SeatTickRetiredWake["supersededBy"] | null {
  if (!seat?.conversationId) return null;
  if (seat.seatEpoch <= wake.seatEpoch || seat.conversationId === wake.conversationId) return null;
  return { conversationId: seat.conversationId, seatEpoch: seat.seatEpoch };
}

/** What retirement this check owes the attempt, or null to keep it where it
    is. The two reasons and what each rests on are in
    {@link SeatTickRetirementReason}. */
type Retirement = { reason: SeatTickRetirementReason; supersededBy: SeatTickRetiredWake["supersededBy"] };

/**
 * Whether this check moves the attempt out of the fence, and on what evidence
 * (#1594, #1746).
 *
 * The supersession half is #1594's and unchanged: positive proof that the
 * conversation the payload was addressed to no longer holds the seat.
 *
 * The age half is #1746's, and it is three conditions rather than one, because
 * each of them is the fence doing a job worth keeping:
 *
 * - The holder has proved nothing either way. `retained` is deliberately not
 *   here: a holder that affirms it still HAS the payload is going to deliver
 *   it, and retiring that would turn a wake still on its way into a guaranteed
 *   duplicate. What the bound ends is an attempt no evidence can settle — the
 *   #1672 shape, where the record is `unverified` for ever and the runtime
 *   journal has been compacted past the operation.
 * - No transport call is out. A send whose call has not returned may still be
 *   reserving or actuating, and retiring it would let a second wake go to ONE
 *   seat while the first is mid-flight. That is the rule the fence is actually
 *   for, and it is the rule that stays.
 * - The attempt has been fenced for its whole bound, measured from an instant
 *   the row records. An attempt with no such instant is stamped by this same
 *   check, one bound before it can be retired on age.
 */
function retirementFor(context: {
  seat: { conversationId: string | null; seatEpoch: number } | null;
  wake: SeatTickOutstandingWake;
  observed: SeatTickWakeState | "unreadable";
  now: number;
  wakeIntervalMs: number;
}): Retirement | null {
  const superseded = supersededSeat(context.seat, context.wake);
  if (superseded) return { reason: "seat-superseded", supersededBy: superseded };
  if (!seatTickFenceRetirableOnAge(context.wake, context.observed, context.now, context.wakeIntervalMs)) return null;
  return { reason: "unresolved-age", supersededBy: null };
}

/**
 * What a check has to say about a retired attempt, and whether it ended.
 *
 * The verdicts are the outstanding reconcile's own, read the same way off the
 * journal — with one thing removed. A retired attempt never commits: it was
 * addressed to a seat this project has replaced, so even `landed` acknowledges
 * nothing, moves no stamp and harvests no child. Everything it named is still
 * owed, and the successor's own wake is what carries it.
 */
interface RetiredSettlement {
  verdict: SeatTickVerdictKind;
  outcome: string;
  detail: string;
}

/** What took this attempt out of the fence, in one clause an operator reads.
    Both retirements are the same row under the same rule — never re-sent,
    crediting nothing — and differ only in the evidence that moved them. */
function retiredAs(entry: SeatTickRetiredWake): string {
  return entry.supersededBy ? "retired to a superseded seat" : "retired unresolved on its age bound";
}

/** An attempt a reconcile found still unresolved past its interval, or ended
    unverified. `fencing` is the attempt that holds this project's wakes back. */
interface UnresolvedAttempt {
  key: string;
  preparedAt: string;
  detail: string;
  fencing: boolean;
}

/** Retired attempts one check asks about, and the time they may take. Each
    answer can be a full read of the destination transcript, and nothing in the
    check waits on it. */
const RETIRED_WAKES_PER_CHECK = 3;
const RETIRED_WAKES_MS = 15_000;
/** How long an attempt whose holder proves nothing is kept after it retired. */
const RETIRED_WAKE_RETENTION_MS = 7 * 24 * 60 * 60_000;

/**
 * Ask what became of the attempts a superseded seat left behind (#1594), a few
 * per check in rotation and after the check has decided and sent its own wake.
 *
 * This is the whole of what retirement keeps: the holder is still asked, a
 * holder that still HAS the payload is still asked to give it back, and a wait
 * that has outlived the interval is still on the board. What it deliberately
 * does not do is re-dispatch. The payload was prepared for a conversation that
 * no longer holds the project, and there is no answer — not `absent`, not a
 * refusal, not age — that makes sending it again the right thing: the only
 * caller that could admit it reads {@link SeatTickProjectState.outstandingWake},
 * which a retired attempt is no longer in.
 */
async function reconcileRetiredWakes(context: {
  project: string;
  /** The attempts this check opened with. One it retired itself was just asked. */
  keys: ReadonlySet<string>;
  state: SeatTickProjectState;
  sources: SeatTickSources;
  appendRecord: typeof appendSeatTickRecord;
  writeState: typeof writeSeatTickState;
  /** Where an attempt still unresolved past its interval is reported, for the
      project's one standing card. */
  unresolved: UnresolvedAttempt[];
  at: string;
  now: number;
  wakeIntervalMs: number;
}): Promise<SeatTickProjectState> {
  let state = context.state;
  const entries = state.retiredWakes.filter(entry => context.keys.has(entry.wake.clientMessageId));
  const next = entries.findIndex(entry => entry.wake.clientMessageId === state.retiredWakeCursor) + 1;
  const preparedAt = (entry: SeatTickRetiredWake) => Date.parse(entry.wake.preparedAt ?? entry.retiredAt);
  const overdue = (entry: SeatTickRetiredWake) => context.now - preparedAt(entry) >= context.wakeIntervalMs;
  for (const entry of [...entries.slice(next), ...entries.slice(0, next)].slice(0, RETIRED_WAKES_PER_CHECK)) {
    const wake = entry.wake;
    // Moved before the read, so an answer that outlasts the check still gives way.
    if (entries.length > 1) {
      const moved = { ...state, retiredWakeCursor: wake.clientMessageId };
      if (state.accounting) {
        const accounting = tickAccounting(state.accounting.filename, context.project);
        await seatTickMutation("writeState", () => accounting.writeState(moved));
        state = accounting.readState();
      } else {
        await seatTickMutation("writeState", () => context.writeState(context.project, moved));
        state = moved;
      }
    }
    const observation = await observeWake(context.sources, wake);
    const observed = observation.observed;
    let settlement: RetiredSettlement | null = null;
    /* The divergence named at the outstanding path's own `landed` branch: there
       a landing commits even when the seat has been replaced, here it credits
       nothing. This is the safe half of the disagreement and the reason it is
       tolerable while #1604 is open — an obligation kept owed costs the
       successor a repeat, an obligation discharged on a seat that never held it
       costs the successor the instruction entirely. */
    if (observed === "landed") {
      // The urgent item stayed excluded while this attempt was unresolved.
      // Settle its receipt before releasing the durable exclusion.
      if (wake.commit.urgentLegatus) await context.sources.acknowledgeAgenda?.(context.project, wake.commit.itemsShown ?? []);
      settlement = { verdict: "landed", outcome: "landed",
        detail: wake.commit.urgentLegatus
          ? "the original urgent wake was confirmed and its agenda receipt settled"
          : entry.supersededBy
          ? "a wake retired to a superseded seat was delivered to it after all; nothing it carried is credited, because the seat that received it no longer holds this project, so every obligation it named is still owed and the successor's own wake carries it"
          /* An age retirement's landing reached the seat that still holds the
             project, and it still credits nothing: the check that retired it
             re-derived everything it named into a wake of its own, and
             crediting both would acknowledge the same obligations twice. */
          : "a wake retired unresolved on its age bound was delivered after all; nothing it carried is credited, because the check that retired it re-derived every obligation it named into a later wake" };
    } else if (observed === "dropped") {
      settlement = { verdict: "dropped", outcome: "dropped",
        detail: `the layer holding a wake ${retiredAs(entry)} settled it without delivering it; the obligations it named were never credited and remain owed` };
    } else if (observed === "retained" && (!wake.commit.urgentLegatus || entry.supersededBy)) {
      let withdrawal: Awaited<ReturnType<SeatTickSources["withdrawWake"]>>;
      try { withdrawal = await context.sources.withdrawWake(wake, entry.supersededBy ? REVOKED_WAKE_REASON : RETIRED_ON_AGE_WAKE_REASON); }
      catch { withdrawal = "unknown"; }
      if (withdrawal === "withdrawn") {
        settlement = { verdict: "revoked", outcome: "withdrawn",
          detail: entry.supersededBy
            ? "a wake retired to a superseded seat was taken out of the queue holding it before it could reach that seat"
            : "a wake retired unresolved on its age bound was taken out of the queue holding it, so the wake that replaced it is the only one this seat receives" };
      }
    } else if (observed === "absent" && !wake.operationId && wake.dispatch?.state !== "active") {
      /* The holder affirms it is holding nothing under this key, and no
         transport call is out. Where an outstanding attempt would be
         re-dispatched on that answer, this one is released and never sent:
         the seat it names is gone, or a later wake already carries what it
         named. */
      settlement = { verdict: "revoked", outcome: "unsent",
        detail: `the layer holding a wake ${retiredAs(entry)} affirms it holds nothing under its key and no transport call is outstanding: the attempt is released unsent, and it is never re-dispatched because `
          + (entry.supersededBy ? "the seat it was prepared for has been replaced" : "the check that retired it already re-derived every obligation it named") };
    }
    if (!settlement && observed !== "retained" && !wake.commit.urgentLegatus && wake.dispatch?.state !== "active"
      && context.now - Date.parse(entry.retiredAt) >= Math.max(RETIRED_WAKE_RETENTION_MS, seatTickFenceBoundMs(context.wakeIntervalMs))) {
      settlement = { verdict: "retired", outcome: "retention-expired",
        detail: `a wake ${retiredAs(entry)} is released on the seven-day retention rule, on its age and not on proof: the layer holding it last ${holderAnswer(observation)}, so whether it arrived stays unknown; it is never re-sent, nothing it named was credited, and every obligation it named was already re-derived` };
    }
    /* An answer that settles nothing leaves the board and no journal line —
       which is where this path parts company with the outstanding one, and on
       purpose. There a keep-verdict (`too-late`, `unknown`, `uncertain`) writes
       a line every check, and it can afford to: a project has at most ONE
       outstanding attempt, so that is one extra line per check. Here a project
       may hold {@link SEAT_TICK_RETIRED_WAKE_LIMIT} of them, and twenty lines
       per five-minute check would evict the journal's whole
       `SEAT_TICK_RUN_HISTORY` of history in two checks — the audit trail
       spent on repeating what has not changed. The standing condition is the
       card's to carry, and the retirement line already recorded what the holder
       last answered at the moment the attempt was retired. */
    if (!settlement) {
      // The card describes the newest overdue attempt, whichever was asked now.
      if ((overdue(entry) || observed === "uncertain")
        && !state.retiredWakes.some(other => overdue(other) && preparedAt(other) > preparedAt(entry))) {
        const detail = `A wake prepared ${(wake.preparedAt ?? entry.retiredAt).slice(0, 16).replace("T", " ")} UTC for seat epoch ${wake.seatEpoch},`
          + `${entry.supersededBy ? ` which epoch ${entry.supersededBy.seatEpoch} has since replaced,` : " retired unresolved on its age bound,"}`
          + ` is still unresolved under its original key; the layer holding it last ${holderAnswer(observation)}.`
          + (wake.commit.urgentLegatus
            ? " The agenda item retains its original delivery key until the holder proves arrival or non-delivery."
            : " The attempt is never re-sent and nothing it named is credited, and it no longer holds back this project's wakes.")
          + ` Check the delivery record under its client message id ${wake.clientMessageId}`;
        context.unresolved.push({ key: wake.clientMessageId, preparedAt: wake.preparedAt ?? entry.retiredAt, detail, fencing: false });
      }
      continue;
    }
    if (state.accounting) {
      const accounting = tickAccounting(state.accounting.filename, context.project);
      if (!(await seatTickMutation("settleRetired", () => accounting.settleRetired(wake.clientMessageId)))) {
        state = accounting.readState();
        continue;
      }
      state = accounting.readState();
    } else {
      state = { ...state, retiredWakes: state.retiredWakes.filter((held) => held.wake.clientMessageId !== wake.clientMessageId) };
      await seatTickMutation("writeState", () => context.writeState(context.project, state));
    }
    context.appendRecord({
      schemaVersion: 1,
      at: context.at,
      project: context.project,
      seatEpoch: wake.seatEpoch,
      verdict: settlement.verdict,
      reasons: [],
      items: 0,
      deferred: 0,
      eventsThrough: state.eventsThrough ?? 0,
      delivery: { clientMessageId: wake.clientMessageId, outcome: settlement.outcome },
      detail: withEvidence(settlement.detail, observation),
    });
  }
  return state;
}

/** What the reconcile concluded: the journal line it owes, and what the row
    does with the wake — credit it, forget it, or keep it for the next check.
    Null is the answer that settles nothing and is worth no line of its own. */
interface WakeSettlement {
  verdict: SeatTickVerdictKind;
  outcome: string;
  detail: string;
  /** Only landed evidence commits; only proven non-delivery clears. Everything
      else keeps the attempt under its original identity. */
  row: "commit" | "clear" | "keep";
}

/** Reconcile the frozen attempt against its delivery record. Arrival commits
 * its plan; fenced loss releases it. Everything else retains identity and
 * receives attention after the wake interval.
 *
 * An absent key alone proves no ending. Rotation may release a no-handle
 * attempt only after its admitted transport returned a refusal, and only if
 * the dispatch token still matches in the accounting transaction. All sends,
 * including same-key retries, claim that token before entering transport.
 * A paused old caller therefore either blocks replacement or fails admission
 * after replacement. Ended callers are reconciled after a finite deadline;
 * retained destination payloads keep their fence.
 */
async function reconcileOutstandingWake(context: {
  project: string;
  state: SeatTickProjectState;
  /** The seat as it stands NOW. A seat row with no conversation id is nobody
      the wake could have been addressed to, so it reads as a replacement. */
  seat: { conversationId: string | null; seatEpoch: number; path?: string | null } | null;
  sources: SeatTickSources;
  appendRecord: typeof appendSeatTickRecord;
  writeState: typeof writeSeatTickState;
  /** See {@link reconcileRetiredWakes}. */
  unresolved: UnresolvedAttempt[];
  /** The transport, for the same-key re-dispatch. Absent means this reconcile
      never re-dispatches — the one that follows a send in the same check. */
  deliver?: (message: Parameters<typeof deliverConversationMessage>[0], wake: SeatTickOutstandingWake) => Promise<DeliveryOutcome>;
  /** Rebuild only after a returned refusal and proven absence. */
  refreshWake?: (state: SeatTickProjectState, wake: SeatTickOutstandingWake) => Promise<Pick<SeatTickOutstandingWake, "text" | "commit"> | null>;
  /** Recheck authentication and MCP immediately before a same-key dispatch. */
  mayDispatch?: (wake: SeatTickOutstandingWake) => boolean | Promise<boolean>;
  admissionReason?: () => string | null;
  attemptReason?: string | null;
  retryIntervalMs: number;
  /** When the project's tick settings were last written, which a refusal run
      is counted against. Only the re-dispatching reconcile needs it. */
  settingsUpdatedAt?: string | null;
  at: string;
  now: number;
  wakeIntervalMs: number;
}): Promise<SeatTickProjectState> {
  const outstanding = context.state.outstandingWake;
  if (!outstanding) return context.state;
  let state = context.state;
  const persist = async (next: SeatTickProjectState): Promise<SeatTickProjectState> => {
    if (next.accounting) {
      const accounting = tickAccounting(next.accounting.filename, context.project);
      await seatTickMutation("writeState", () => accounting.writeState(next));
      return accounting.readState();
    }
    await seatTickMutation("writeState", () => context.writeState(context.project, next));
    return next;
  };
  /* An attempt written before the instant existed is stamped when first seen,
     so the attention bound below is measured from a fact. */
  if (!outstanding.preparedAt) state = await persist({ ...state, outstandingWake: { ...outstanding, preparedAt: context.at, preparationTimeUnknown: true } });
  if (!state.wakeDecidedSince && state.outstandingWake!.seatEpoch === context.seat?.seatEpoch
    && state.outstandingWake!.conversationId === context.seat?.conversationId) {
    state = await persist({ ...state, wakeDecidedSince: state.outstandingWake!.preparedAt ?? context.at });
  }
  let wake = state.outstandingWake!;
  const preparedAt = Date.parse(wake.preparedAt!);
  const overdue = Number.isFinite(preparedAt) && context.now - preparedAt >= context.wakeIntervalMs;
  const replaced = !context.seat
    || context.seat.conversationId !== wake.conversationId
    || context.seat.seatEpoch !== wake.seatEpoch;

  /* A holder that cannot answer must not take the check down with it, and it
     is not evidence either way: the wake stays outstanding, so the next check
     asks again rather than crediting or discarding it on a failed read. */
  // A short arrival interval must not inherit three whole check intervals of
  // delay. The recorded caller deadline still fences a caller allowed longer.
  const recoveryBound = Math.min(3 * context.retryIntervalMs, context.wakeIntervalMs);
  let fencedAbsent = false;
  if (state.accounting && (wake.dispatch?.state === "active" || (wake.dispatch?.state === "returned" && !wake.dispatch.deadlineAt))
    && context.now - preparedAt >= recoveryBound) {
    const accounting = tickAccounting(state.accounting.filename, context.project);
    await seatTickMutation("dispatch.fence", () => accounting.fenceExpiredDispatch(wake, context.at, preparedAt + recoveryBound));
    state = accounting.readState();
    if (state.outstandingWake?.clientMessageId !== wake.clientMessageId) return state;
    wake = state.outstandingWake;
  }
  const observation = await observeWake(context.sources, wake);
  if (state.accounting) {
    const fresh = tickAccounting(state.accounting.filename, context.project).readState();
    const current = fresh.outstandingWake;
    if (!current || current.clientMessageId !== wake.clientMessageId || current.dispatch?.token !== wake.dispatch?.token
      || current.dispatch?.state !== wake.dispatch?.state || current.operationId !== wake.operationId) return fresh;
    state = fresh;
    wake = current;
  }
  let observed = observation.observed;
  if (observed === "absent" && !wake.operationId && wake.dispatch?.state === "returned" && state.accounting
    && context.now - preparedAt >= recoveryBound && context.now >= Date.parse(wake.dispatch.deadlineAt ?? "")) {
    const accounting = tickAccounting(state.accounting.filename, context.project);
    fencedAbsent = await seatTickMutation("dispatch.absent", () => accounting.confirmFencedAbsent(wake));
    state = accounting.readState();
    if (state.outstandingWake?.clientMessageId !== wake.clientMessageId || state.outstandingWake.dispatch?.token !== wake.dispatch?.token) return state;
    wake = state.outstandingWake;
  }
  if (fencedAbsent && wake.dispatch?.legacy) context.appendRecord({ schemaVersion: 1, at: context.at, project: context.project,
    seatEpoch: wake.seatEpoch, verdict: "dropped", reasons: [], items: 0, deferred: 0, eventsThrough: state.eventsThrough ?? 0,
    delivery: { clientMessageId: wake.clientMessageId, outcome: "dispatch-expired" },
    detail: "legacy dispatch expired without destination evidence of delivery; recovery keeps the original key and frozen payload so the reservation fences both callers" });
  if (observation.evidence?.operationId && !wake.operationId) {
    state = await persist({ ...state, outstandingWake: { ...wake, operationId: observation.evidence.operationId } });
    wake = state.outstandingWake!;
  }
  let reason = observation.reason;
  let settlement: WakeSettlement | null = null;
  let redispatched: string | null = null;
  /* And why, when the re-dispatch was refused (#1771): the same-key recovery
     answering "failed" check after check with nothing saying what refused it
     is the silence this issue was filed for. */
  let redispatchReason: string | null = null;
  /* A landing is asked about before a replacement, so a wake that reaches a
     conversation the project has since replaced still commits here — the stamp,
     the cursor and every child it named. That is not what the retired path
     does with the same physical event (see `reconcileRetiredWakes`), and the
     two are reachable for one attempt depending only on whether an earlier
     check retired it first. Both readings are defensible: this one discharges
     the obligation because SOMEONE was told, the retired one keeps it owed
     because the successor was not, and the retired one is the safe direction —
     at worst the successor is told again. What decides between them is a
     question about what "told" means across a rotation, not a question about
     this branch, so it is not settled here: #1604. */
  if (fencedAbsent && !wake.dispatch?.legacy) {
    settlement = { verdict: "dropped", outcome: "dispatch-expired", row: "clear",
      detail: `the dispatch ended without a delivery: ${wake.dispatch?.reason ?? "caller ended"}; the caller is fenced and the destination has no reservation; the current wake is re-derived once` };
  } else if (observed === "landed") {
    settlement = { verdict: "landed", outcome: "landed", row: "commit",
      detail: "a wake the delivery layer had kept reached the seat; the wake stamp and the event cursor move now, on the plan the check that raised it wrote down" };
  } else if (observed === "dropped") {
    settlement = { verdict: "dropped", outcome: "dropped", row: "clear",
      detail: "the layer holding the wake settled it without delivering it, so no stamp moves and the next check may raise it again" };
  } else if (replaced) {
    if (observed === "retained") {
      let withdrawal: Awaited<ReturnType<SeatTickSources["withdrawWake"]>>;
      try { withdrawal = await context.sources.withdrawWake(wake, REVOKED_WAKE_REASON); }
      catch (error) { withdrawal = "unknown"; reason = redactMonitorText(error instanceof Error ? error.message : "unknown error"); }
      settlement = withdrawal === "withdrawn"
        ? { verdict: "revoked", outcome: "withdrawn", row: "clear",
          detail: "a wake the delivery layer had accepted but not landed was taken out of its queue before it could reach the replaced seat" }
        : withdrawal === "too-late"
          ? { verdict: "revoked", outcome: "too-late", row: "keep",
            detail: "the wake raised for the replaced seat could not be taken back: the layer holding it had already let it go, so the replaced seat may have received it; the attempt is kept under its original key until the holder settles it" }
          : { verdict: "revoked", outcome: "unknown", row: "keep",
            detail: `the wake raised for the replaced seat could not be revoked: the layer holding it did not answer${reason ? ` (${reason})` : ""}; it is asked again at the next check` };
    } else if (observed === "uncertain") {
      settlement = { verdict: "uncertain", outcome: "uncertain", row: "keep",
        detail: "the layer holding the wake raised for the replaced seat ended it without proving arrival; the original key and all obligations remain outstanding, and no wake replaces it" };
    } else if (observed === "absent" && !wake.operationId && wake.text && wake.dispatch?.state === "refused" && state.accounting) {
      const accounting = tickAccounting(state.accounting.filename, context.project);
      if (!(await seatTickMutation("settleAbsent", () => accounting.settleAbsent(wake)))) return accounting.readState();
      state = accounting.readState();
      settlement = { verdict: "revoked", outcome: "unsent", row: "clear",
        detail: "the wake raised for the replaced seat was refused by the delivery layer before it reserved anything, and the record holds nothing under its key and the returned dispatch token was fenced atomically: the attempt is released unsent with nothing it named acknowledged, and the successor's next check raises its own wake" };
    } else {
      settlement = { verdict: "revoked", outcome: "unknown", row: "keep",
        detail: `the wake raised for the replaced seat could not be revoked: no holder could account for it${reason ? ` (${reason})` : ""}; it is asked again at the next check` };
    }
  } else if (observed === "uncertain" && !wake.commit.urgentLegatus && wake.dispatch?.state !== "active"
    && (wake.dispatch?.state === "returned" || overdue)
    && context.now >= (wake.dispatch?.deadlineAt ? Date.parse(wake.dispatch.deadlineAt) : preparedAt + recoveryBound)
    && !!wake.operationId && observation.evidence?.operationId === wake.operationId
    && ((typeof observation.evidence?.journal === "object" && observation.evidence.journal !== null
      && ["uncertain", "interrupted", "failed"].includes(observation.evidence.journal.status))
      || (observation.evidence?.journal === "no-record" && observation.evidence.record?.state === "failed"))) {
    // The caller ended and either the journal or the matching destination
    // reservation is terminal. A pruned receipt is distinct from a live or
    // unreachable operation. Release the slot without crediting any work.
    const terminalReason = typeof observation.evidence.journal === "object" && observation.evidence.journal
      ? observation.evidence.journal.reason : observation.evidence.record?.reason;
    settlement = { verdict: "dropped", outcome: "terminal-unverified", row: "clear",
      detail: `the dispatch passed its arrival deadline and its operation ended without proof of arrival: ${redactBounded(terminalReason ?? wake.dispatch?.reason ?? "arrival unverified", REASON_LIMIT)}; nothing is credited and the current wake carries the uncredited obligations` };
  } else if (observed === "uncertain") {
    settlement = { verdict: "uncertain", outcome: "uncertain", row: "keep",
      detail: "the layer holding the wake ended it without proving arrival; the original key and all obligations remain outstanding, and no wake replaces it" };
  } else if (observed === "absent" && !wake.operationId && wake.text && (!wake.dispatch || wake.dispatch.state === "refused") && context.deliver) {
    /* The same-identity recovery described above: the layer affirms it holds
       nothing under this key and the send never received an operation, so the
       alarm goes out again under the key it was prepared with — if,
       at this instant, the row still carries this attempt and the seat is
       still the one it was prepared for. A row that moved on belongs to the
       controller that moved it; a seat that moved is the next check's to
       release. */
    if (context.refreshWake && state.accounting) {
      const payload = await context.refreshWake(state, wake);
      const accounting = tickAccounting(state.accounting.filename, context.project);
      const fresh = accounting.readState();
      const current = fresh.outstandingWake;
      if (!current || current.clientMessageId !== wake.clientMessageId || current.conversationId !== wake.conversationId
        || current.seatEpoch !== wake.seatEpoch || current.operationId !== wake.operationId
        || current.dispatch?.state !== wake.dispatch?.state || current.dispatch?.token !== wake.dispatch?.token) return fresh;
      if (!payload) {
        if (wake.dispatch?.state === "refused") await seatTickMutation("settleAbsent", () => accounting.settleAbsent(wake));
        else await seatTickMutation("cancelUndispatched", () => accounting.cancelUndispatched(wake));
        return accounting.readState();
      }
      // The state revision and dispatch identity fence concurrent refreshes and admissions.
      await seatTickMutation("writeState", () => accounting.writeState({ ...fresh, outstandingWake: { ...current, ...payload } }));
      state = accounting.readState();
      wake = state.outstandingWake!;
    } else if (!wake.dispatch) {
      /* A durable wake with no admission record may be the exact restart
         boundary between preparation and dispatch. Without a fresh source
         reader it cannot safely replay its frozen agenda. */
      return state;
    }
    const held = state.accounting ? tickAccounting(state.accounting.filename, context.project).readState() : state;
    if (held.outstandingWake?.clientMessageId !== wake.clientMessageId) return held;
    const mayDispatch = !context.mayDispatch || await context.mayDispatch(wake);
    if (!mayDispatch) {
      redispatched = "admission-closed";
      redispatchReason = context.admissionReason?.() ?? "recovery admission is closed";
    } else {
      // The admission read can await transcript evidence. Re-read authority
      // afterward so a designation during that wait fences the old retry.
      const authority = context.sources.seatFor(context.project).active;
      if (!authority || authority.conversationId !== wake.conversationId || authority.seatEpoch !== wake.seatEpoch) return state;
      const accounting = state.accounting ? tickAccounting(state.accounting.filename, context.project) : null;
      if (!accounting) return state;
      const token = await seatTickMutation("dispatch.begin", () => accounting.beginDispatch(wake, new Date(context.sources.now() + (seatTickWorkRemainingMs() ?? context.retryIntervalMs / 4)).toISOString()));
      state = accounting.readState();
      if (!token) return state;
      wake = state.outstandingWake!;
      let outcome: DeliveryOutcome | null = null;
      try {
        outcome = await dispatchCall.run({ clientMessageId: wake.clientMessageId, token }, () => context.deliver!({
          pid: null, path: authority.path ?? context.seat?.path ?? "", conversationId: wake.conversationId,
          clientMessageId: wake.clientMessageId, text: wake.text!, images: [], ...wakeDeliveryPolicy(context.project, wake.commit) }, wake));
        redispatched = deliveryOutcomeLabel(outcome);
        redispatchReason = sendRefusalDetail(outcome);
      } catch (error) {
        redispatched = "unreturned";
        redispatchReason = `the transport call did not return: ${redactBounded(error instanceof Error ? error.message : "unknown error", REASON_LIMIT)}`;
      }
      // The return observer also records exceptions and may have advanced the
      // revision even when transport produced no outcome.
      state = accounting.readState();
      if (state.outstandingWake?.clientMessageId !== wake.clientMessageId || state.outstandingWake.dispatch?.token !== token) return state;
      wake = state.outstandingWake!;
      if (outcome && wakeReached(outcome)) {
        settlement = { verdict: "landed", outcome: "landed", row: "commit",
          detail: "a wake the delivery layer had refused without keeping a record was re-dispatched under its original key and reached the seat; the wake stamp and the event cursor move now, on the plan the check that raised it wrote down" };
      } else if (outcome?.operationId) {
        /* The layer now holds it: the next check asks that holder. */
        state = await persist({ ...state, outstandingWake: { ...wake, operationId: outcome.operationId } });
        wake = state.outstandingWake!;
        // The absence read preceded admission. This operation now owns the wake.
        observed = "retained";
      } else {
        /* A refusal waiting cannot change, on a dispatch the accounting recorded
           as refused with nothing actuated: the record holds nothing under this
           key and the transport reserved nothing, which is the proof of
           non-actuation that releases a key. Kept instead, the attempt would be
           re-dispatched into the same refusal every check for its whole age
           bound and then replaced by a fresh one that meets it again. */
        const refusal = outcome && wake.dispatch?.state === "refused" ? seatTickPermanentRefusal(outcome) : null;
        if (refusal) {
          const run = seatTickNextRefusalRun(state,
            { seatEpoch: wake.seatEpoch, lastWakeAt: state.lastWakeAt, settingsUpdatedAt: context.settingsUpdatedAt ?? null },
            refusal, { clientMessageId: wake.clientMessageId, preparedAt: wake.preparedAt! }, context.at);
          state = { ...state, refusals: run };
          settlement = { verdict: "dropped", outcome: "refused", row: "clear", detail: seatTickRefusalReleaseDetail(refusal, run) };
        }
      }
    }
  }
  /* `retained` is the steady state between two checks; `unknown`, `absent` and
     an unreadable holder proved nothing. None settles anything, and none is
     worth a line of its own beside the check's — the check's line carries the
     deferral, and the board carries the wait once it has outlived the interval. */

  /* Durable attention (#1465): an attempt kept past the project's wake interval,
     and a receipt the host ended unverified the moment it is seen, are reported
     for the project's one standing card, which the check writes once it knows
     every attempt it found. The card says what the holder last answered and
     what the operator can check; the tick itself dispatches nothing new for
     this project until the attempt settles. */
  if (settlement?.row === "clear" && wake.dispatch?.state === "active") {
    settlement = { ...settlement, row: "keep", outcome: "unknown",
      detail: "the delivery record was fenced, but its admitted transport call has not returned; the original attempt remains outstanding until that call is accounted for" };
  }
  const kept = !settlement || settlement.row === "keep";
  // Recovery diagnostics advance only while retrying this seat's unsent wake.
  // Retained, uncertain and superseded attempts keep their recorded evidence.
  const recoveryChecked = kept && !replaced && (redispatched !== null
    || (wake.dispatch?.state === "refused" && !wake.operationId
      && (observed === "absent" || observed === "unknown" || observed === "unreadable")));
  if (recoveryChecked) {
    state = await persist({ ...state, outstandingWake: { ...wake, recovery: {
      checkedAt: context.at,
      lastAttemptAt: (redispatched && redispatched !== "admission-closed") || context.attemptReason !== undefined
        ? context.at : wake.recovery?.lastAttemptAt ?? null,
      nextRetryAt: new Date(context.now + context.retryIntervalMs).toISOString(),
      deadlineAt: new Date(preparedAt + context.wakeIntervalMs).toISOString(),
      reason: redactBounded(redispatchReason || (redispatched ? `dispatch ${redispatched}` : null)
        || context.attemptReason || reason || observed || "unknown", 500),
    } } });
    if (state.outstandingWake?.clientMessageId !== wake.clientMessageId
      || state.outstandingWake.operationId !== wake.operationId
      || state.outstandingWake.dispatch?.token !== wake.dispatch?.token
      || state.outstandingWake.dispatch?.state !== wake.dispatch?.state) return state;
    wake = state.outstandingWake;
  }
  /* #1594, #1746. A kept attempt is an obligation, and it is also a fence on
     the next wake — two jobs one field was doing at once. The obligation is
     right and survives; the fence is only sound while the attempt can still
     reach the seat the tick is about to wake AND could still be settled by
     evidence. Given either proof — the seat superseded, or the age bound spent
     with nothing proved — the attempt moves to the retired slot: same key,
     same payload, same landing plan, still asked after every check, crediting
     nothing whatever becomes of it — and out of the way of a wake that would
     otherwise wait behind an answer that is never coming. */
  const retirement = kept ? retirementFor({ seat: context.seat, wake, observed, now: context.now, wakeIntervalMs: context.wakeIntervalMs }) : null;
  let retired = false;
  let evicted: string | null = null;
  if (retirement) {
    if (state.accounting) {
      const accounting = tickAccounting(state.accounting.filename, context.project);
      const moved = await seatTickMutation("retire", () => accounting.retire(wake, context.at, retirement, context.now - seatTickFenceBoundMs(context.wakeIntervalMs)));
      retired = moved.retired;
      evicted = moved.evicted;
      state = accounting.readState();
    } else if (state.retiredWakes.length < SEAT_TICK_RETIRED_WAKE_LIMIT) {
      state = await persist({ ...state, outstandingWake: null,
        retiredWakes: [...state.retiredWakes, { wake, retiredAt: context.at, ...retirement }],
        releasedWake: { clientMessageId: wake.clientMessageId, releasedAt: context.at } });
      retired = true;
    }
  }
  const lapsesAt = seatTickFenceLapsesAt(wake.preparedAt ?? null, context.wakeIntervalMs);
  if (kept && (overdue || observed === "uncertain")) {
    const detail = `A wake prepared ${wake.preparedAt!.slice(0, 16).replace("T", " ")} UTC for ${replaced ? "a seat that has since been replaced" : "this seat"}`
      + ` is still unresolved under its original key; the layer holding it last ${holderAnswer(observation)}${redispatched ? `, and a re-dispatch under the same key answered "${redispatched}"${redispatchReason ? ` — ${redispatchReason}` : ""}` : ""}.`
      + (retired
        ? (retirement!.reason === "seat-superseded"
          ? " The attempt is kept under that seat, never re-sent and crediting nothing, and it no longer holds back this project's wakes."
          : " The attempt is retired unresolved on its age bound, never re-sent and crediting nothing: it no longer holds back this project's wakes, and the next check re-derives everything it named.")
        : " The tick keeps the attempt and dispatches no replacement wake for this project until it lands or the delivery record proves it never actuated."
          + keptAttemptExits(observation.evidence, lapsesAt))
      + ` Arrival deadline: ${new Date(preparedAt + context.wakeIntervalMs).toISOString()}.`
      + (recoveryChecked ? ` Next check: ${wake.recovery!.nextRetryAt}.` : "")
      + ` Check the seat's conversation for the wake and the delivery record under its client message id ${wake.clientMessageId}`;
    context.unresolved.push({ key: wake.clientMessageId, preparedAt: wake.preparedAt!, detail, fencing: !retired });
  }
  /* A retirement is worth a line even when the holder's answer was not: it is
     the instant this project's wakes started flowing again, and an operator
     reading the journal for the silence has to find its end there. */
  if (!settlement && !retired) return state;

  const next: SeatTickProjectState = settlement?.row === "commit"
    /* The wake reached the seat when its delivery record settled, which can
       be well before this check credits it (§5.1). */
    ? seatTickWakeCommit(state, wake.commit, context.now, observation.evidence?.record?.settledAt ?? null)
    : settlement?.row === "clear"
      /* Released, and remembered as such: the key stays bound in the layers
         that refused it, so the wake raised in its place must not be it. */
      ? { ...state, outstandingWake: null, releasedWake: { clientMessageId: wake.clientMessageId, releasedAt: context.at } }
      : state;

  context.appendRecord({
    schemaVersion: 1,
    at: context.at,
    project: context.project,
    seatEpoch: wake.seatEpoch,
    /* One line, both facts: what the holder answered is the outcome, and the
       verdict says the attempt stopped fencing this project's wakes. */
    verdict: retired ? "retired" : settlement!.verdict,
    reasons: [],
    items: 0,
    deferred: 0,
    eventsThrough: next.eventsThrough ?? 0,
    delivery: { clientMessageId: wake.clientMessageId, outcome: settlement?.outcome ?? observed },
    detail: withEvidence(retired ? retirementDetail(settlement?.detail ?? null, retirement!, wake, evicted) : settlement!.detail, observation),
  });
  if (retired) return state;
  if (settlement!.row === "keep") return next;
  if (state.accounting) {
    const accounting = tickAccounting(state.accounting.filename, context.project);
    await seatTickMutation("settle", () => accounting.settle(wake.clientMessageId, next, settlement!.row === "commit" ? "landed" : "unsent", observation.evidence?.record?.settledAt ?? null, wake));
    return accounting.readState();
  }
  await seatTickMutation("writeState", () => context.writeState(context.project, next));
  return next;
}

/** The retirement's own clause, after whatever the holder's answer said. */
function retirementDetail(settled: string | null, retirement: Retirement, wake: SeatTickOutstandingWake, evicted: string | null): string {
  const moved = retirement.reason === "seat-superseded"
    ? `the attempt is retired to seat epoch ${wake.seatEpoch}, which epoch ${retirement.supersededBy!.seatEpoch} has replaced`
    : `the attempt is retired unresolved on its age bound: it has been fenced since ${(wake.preparedAt ?? "").slice(0, 16).replace("T", " ")} UTC with nothing proving its delivery either way`;
  const kept = "it keeps its original key, is never re-sent, credits nothing whatever becomes of it, and no longer withholds this project's wakes";
  const rederived = retirement.reason === "unresolved-age"
    ? "; every obligation it named is still owed and the next check derives its own wake from them"
    : "";
  const room = evicted
    ? `; the retained-attempt bound was full, so the entry fenced longest ago, under key ${evicted}, was dropped from the row — it credited nothing and fenced nothing, and its own retirement stands in this journal`
    : "";
  return `${settled ? `${settled}; ` : ""}${moved}: ${kept}${rederived}${room}`;
}

function tickAccounting(filename: string, project: string): SeatTickAccounting {
  assertSeatTickWork();
  return guardedSeatTickPort(new SeatTickAccounting(filename, project), "accounting");
}

/** The quota path's rotation port. This controller already loads the seat
 * command module lazily; the quota module, which the runtime delivery
 * controller imports, must not reference it at all. */
const quotaSeatRotation: typeof executeOrchestratorRotation = async (...args) =>
  (await import("@/lib/orchestrator/seatCommand")).executeOrchestratorRotation(...args);
const reconcileQuotaPendingRotation = async (project: string, admission?: Pick<import("@/lib/orchestrator/seatCommand").SeatLaunchAdmission, "replacementHold">) =>
  (await import("@/lib/orchestrator/seatCommand")).reconcileOrchestratorSeatLaunch(project, undefined, admission);
const SEAT_QUOTA_CARD = "seat-quota-recovery";
const SEAT_QUOTA_WAIT = "Seat quota recovery is waiting.";
const SUCCESSOR_LAUNCH_HOLD = "a successor launch is pending; the wake waits until it settles";

/** Each check owns its deadline. A late source can finish, but its old
 * continuation cannot mutate accounting or enter delivery after this scope. */
// Bind the admitted token across awaits before transport as well as inside it.
// A later dispatch of the same key must never lend its token to an old caller.
const dispatchCall = new AsyncLocalStorage<{ clientMessageId: string; token: string }>();

export async function runSeatTickCheck(project: string, dependencies: SeatTickControllerDependencies = {}): Promise<SeatTickRunRecord | null> {
  const policy = dependencies.policy === undefined ? seatTickPolicy() : dependencies.policy;
  if (!policy) return null;
  const journal = dependencies.appendRecord ? null : new SeatTickPendingJournal();
  if (journal) await journal.ready();
  return runSeatTickCheckWithJournal(project, { ...dependencies, policy }, journal);
}

// A synchronous caller cannot wait for an authority read. Only an explicit
// refresh at this admission can supply a delayed answer. The release target
// is still checked synchronously when the caller takes the reservation.
function trafficGuard(work: SeatTickWork, read: NonNullable<SeatTickControllerDependencies["ownsTraffic"]>) {
  let approval: Promise<boolean> | undefined;
  const guard = work.ports({
    async refresh() {
      const answer = read();
      // Keep the actual promise so a pending refresh supersedes any earlier
      // answer immediately. Synchronous readers run again at reservation.
      approval = typeof answer === "boolean" ? undefined : answer;
      return Promise.resolve(answer).catch(() => false);
    },
    current() {
      if (read !== releaseOwnsTraffic && !releaseOwnsTraffic()) return false;
      const answer = approval ?? read();
      if (typeof answer === "boolean") return answer;
      if (Bun.peek.status(answer) === "fulfilled") return Bun.peek(answer) === true;
      void answer.catch(() => {});
      return false;
    },
  }, "check.traffic");
  return Object.assign(guard.current, {
    refresh: guard.refresh,
    forReservation: (): SeatTrafficGuard => trafficGuard(work, read),
  });
}

type SeatTickCheckDependencies = SeatTickControllerDependencies & { trafficGuard: () => ReturnType<typeof trafficGuard> };

type SweepPreparation = { recovered?: SeatTickSources["prepareRead"] };
type SweepAttempt = {
  preparation: SweepPreparation;
  retry: boolean;
  inactive: () => boolean;
  cut: () => void;
  assertCurrent: () => Promise<void>;
};

async function runSeatTickCheckWithJournal(
  project: string,
  dependencies: SeatTickControllerDependencies,
  journal: SeatTickPendingJournal | null,
  sweep?: SweepAttempt,
): Promise<SeatTickRunRecord | null> {
  const policy = dependencies.policy === undefined ? seatTickPolicy() : dependencies.policy;
  if (!policy) return null;
  project = canonicalOrchestratorProject(project);
  const work = new SeatTickWork(project, Math.min(dependencies.workBudgetMs ?? policy.checkIntervalMs / 4, policy.checkIntervalMs / 4),
    dependencies.workClock, dependencies.workScheduler);
  work.owedSources = seatTickOwedSources(project);
  dependencies.workStarted?.(work);
  let journaled = true;
  const writeRecord = dependencies.appendRecord ?? (async (row: SeatTickRunRecord) => {
    if (!await journal!.append(row)) journaled = false;
  });
  let journalWrites = Promise.resolve();
  let pendingRecord: SeatTickRunRecord | undefined;
  const flushRecord = () => {
    if (!pendingRecord) return;
    const row = pendingRecord;
    row.timing = work.timings.snapshot();
    journalWrites = journalWrites.then(() => writeRecord(row));
    void journalWrites.catch(() => {});
    pendingRecord = undefined;
  };
  const append = (record: SeatTickRunRecord) => {
    // Keep only the last line until the check ends, so its phase ends include
    // success, rejection and cancellation. Settlement lines keep their order.
    flushRecord();
    pendingRecord = record;
  };
  const sourcePorts = dependencies.sources ?? defaultSeatTickSources();
  let snapshotRetried = false;
  const sources = new Proxy(sourcePorts, { get: (target, key, receiver) => {
    if (key === "liveness") return (...args: Parameters<SeatTickSources["liveness"]>) =>
      work.source("liveness", () => target.liveness(...args), []);
    if (key === "workerAsks" && target.workerAsks) return (...args: Parameters<NonNullable<SeatTickSources["workerAsks"]>>) =>
      work.source("workerAsks", () => target.workerAsks!(...args), null);
    if (key === "capacityGovernor" && target.capacityGovernor) return (...args: Parameters<NonNullable<SeatTickSources["capacityGovernor"]>>) =>
      work.source("capacityGovernor", () => target.capacityGovernor!(...args), undefined);
    if (key === "recordRuleReports" && target.recordRuleReports) return (project: string, at: string) =>
      work.source("recordRuleReports", () => target.recordRuleReports!(project, at), undefined);
    if (key === "prepareRead" && target.prepareRead) return async () => {
      for (;;) {
        try {
          // A successful retry warmed the sweep's global lists. Followers
          // still read every source and rewarm if either revision moved.
          const prepare = target.prepareRead!;
          if (sweep && !sweep.retry && sweep.preparation.recovered === prepare && !target.needsPreparation?.()) return;
          await prepare.call(target);
          work.assert();
          if (sweep?.retry) sweep.preparation.recovered = prepare;
          return;
        }
        catch (error) {
          if (sweep || snapshotRetried || !(error instanceof StateSnapshotChangedError)) throw error;
          snapshotRetried = true;
          console.error(`[seat tick] preparation snapshot changed; retrying: ${work.detail()}`);
          await yieldToRuntime();
        }
      }
    };
    return Reflect.get(target, key, receiver);
  } });
  const scoped = work.ports({ ...dependencies, policy,
    sources,
    trafficGuard: () => trafficGuard(work, dependencies.ownsTraffic ?? releaseOwnsTraffic),
    readState: dependencies.readState ?? readSeatTickState,
    writeState: dependencies.writeState ?? writeSeatTickState,
    ensureCard: dependencies.ensureCard ?? ensureSeatTickCard,
    deliver: (message: Parameters<typeof deliverConversationMessage>[0]) => {
      const state = (dependencies.readState ?? readSeatTickState)(project);
      const caller = dispatchCall.getStore();
      const token = caller && caller.clientMessageId === message.clientMessageId ? caller.token : null;
      const accounting = state.accounting && token ? new SeatTickAccounting(state.accounting.filename, project) : null;
      const returned = async (outcome: DeliveryOutcome | null, error?: unknown) => {
        if (!accounting || !token || !message.clientMessageId) return;
        await outsideSeatTickWork(() => waitForStateLock("seat-tick.dispatch.return", () => accounting.returnedDispatch(
          message.clientMessageId!, token, !!outcome && !outcome.ok && !outcome.operationId
            && outcome.actuation !== "started" && outcome.resend !== "verify-first",
          outcome?.operationId, outcome ? sendRefusalDetail(outcome) ?? undefined
            : redactBounded(error instanceof Error ? error.message : "transport threw", REASON_LIMIT),
          !!outcome && !outcome.ok && (outcome.actuation === "started" || outcome.resend === "verify-first")), { waitMs: 5_000 }));
      };
      return Promise.resolve().then(() => (dependencies.deliver ?? deliverConversationMessage)(message)).then(
        async outcome => { await returned(outcome); return outcome; },
        async error => { await returned(null, error); throw error; });
    },
    appendRecord: append,
  }, "check");
  let record: SeatTickRunRecord | null;
  try {
    record = await work.run(() => work.wait("check", (async () => {
      for (let attempt = 0; ; attempt++) {
        const record = await runSeatTickAttempt(project, scoped, sweep);
        if (sweep || attempt || !record?.detail?.includes("Seat alarm sources changed")) return record;
        console.error(`[seat tick] evidence retry: ${work.detail()}`);
        await yieldToRuntime();
      }
    })()));
  } catch (error) {
    if (!work.remainingMs || work.signal.reason instanceof DeadlineExceededError) sweep?.cut();
    record = { schemaVersion: 1, at: new Date().toISOString(), project,
      seatEpoch: null, verdict: "error", reasons: [], items: 0, deferred: 0, eventsThrough: 0, delivery: null,
      detail: `the check overflowed or was canceled: ${work.detail()}; ${redactMonitorText(error instanceof Error ? error.message : "unknown error")}; retry within one interval${work.intervalNote ? `; ${work.intervalNote}` : ""}` };
    console.error(`[seat tick] ${record.detail}`);
    append(record);
  } finally { work.close(); settleSeatTickOwedSources(work); flushRecord(); await journalWrites; }
  // An alarm needs the check's complete journal history, which may still be
  // queued. The check result itself is already in the pending journal.
  if (record && journaled) {
    // This notice must survive the deadline that ended the failed check. It
    // gets one separate, bounded admission and carries no delivery authority.
    try {
      const recent = dependencies.readRecords
        ? dependencies.readRecords(project, SEAT_TICK_RUN_HISTORY)
        : readSeatTickAlarmRecords(SEAT_TICK_RUN_HISTORY, undefined, project);
      const alarm = seatTickCheckErrorAlarm(recent);
      const read = dependencies.readState ?? readSeatTickState;
      const pending = read(project).checkErrorAlarmPending;
      // Older writers have no marker. Their recent errors can still owe a
      // close; once reconciled the explicit false ends this compatibility read.
      if (alarm || (record.verdict !== "error" && (pending === true || (pending === undefined && recent.some(row => row.verdict === "error"))))) {
        // Alarms survive the expired check. The shared cooperative queue gives
        // timers and requests a turn between projects' synchronous board writes.
        await outsideSeatTickWork(() => yieldToRuntime());
        if (sweep) await sweep.assertCurrent();
        const mark = (pending: boolean) => {
          const state = read(project);
          const episodeActive = alarm !== null;
          const version = (state.checkErrorAlarmVersion ?? 0) + (alarm && state.checkErrorAlarmEpisodeActive !== true ? 1 : 0);
          if (state.checkErrorAlarmPending === pending && state.checkErrorAlarmEpisodeActive === episodeActive && state.checkErrorAlarmVersion === version) return;
          (dependencies.writeState ?? writeSeatTickState)(project, { ...state, checkErrorAlarmPending: pending,
            checkErrorAlarmEpisodeActive: episodeActive, checkErrorAlarmVersion: version });
        };
        // Persist debt before touching the board. An interrupted/refused close
        // is retried by the successor even after errors leave journal retention.
        await waitForStateLock("seat-tick.check-alarm.pending", () => mark(true), { waitMs: 1_000 });
        const written = await waitForStateLock("seat-tick.check-alarm", async () => {
          const card: SeatTickCard = {
            ref: "seat-tick-check-errors", kind: "check-errors", state: alarm ? "open" : "resolved", detail: alarm?.detail ?? "",
            instance: String(read(project).checkErrorAlarmVersion ?? 0),
          };
          if (dependencies.ensureCard) return dependencies.ensureCard(project, card, record.at);
          const write = prepareSeatTickCard(project, card, record.at);
          if (!write) return true;
          // Opening a cold board and publishing the alarm can each take a
          // full turn. Yield between them, before taking the write lock.
          await outsideSeatTickWork(() => yieldToRuntime());
          if (sweep) await sweep.assertCurrent();
          const fresh = read(project);
          if (String(fresh.checkErrorAlarmVersion ?? 0) !== card.instance || fresh.checkErrorAlarmEpisodeActive !== !!alarm) return false;
          return write();
        }, { waitMs: 1_000 });
        if (written && !alarm) await waitForStateLock("seat-tick.check-alarm.closed", () => mark(false), { waitMs: 1_000 });
      }
    } catch (error) {
      console.error("[seat tick] check alarm write deferred", error instanceof Error ? error.name : "unknown");
    }
  }
  return record;
}

/**
 * One check of one project: read, decide, maybe wake, journal.
 *
 * Returns the journal line it produced, including an `error` line for a
 * failed check. The caller owns writing that line and any earlier settlement
 * lines.
 */
async function runSeatTickAttempt(
  project: string,
  dependencies: SeatTickCheckDependencies,
  sweep?: SweepAttempt,
): Promise<SeatTickRunRecord | null> {
  const policy = dependencies.policy === undefined ? seatTickPolicy() : dependencies.policy;
  if (!policy) return null;
  const appendRecord = dependencies.appendRecord ?? appendSeatTickRecord;
  /* Canonical before the read, because the write below is keyed by the
     canonical name: an alias read against a canonical write would find an empty
     row every check, and an empty row has never been woken, so the tick would
     wake on every check instead of hourly. */
  const canonical = canonicalOrchestratorProject(project);

  try {
    const opened = await seatTickMutation("state.open", () => (dependencies.readState ?? readSeatTickState)(canonical));
    /* The roster runs one project at a time; when it outgrows the interval a
       project's checks drift apart. Say so on the check's own line. */
    noteSeatTickInterval(opened?.lastCheckAt, policy.checkIntervalMs, dependencies.sources?.now() ?? Date.now());
    try { return await withViewerOperation("seat-tick.check", () => check(canonical, policy, dependencies, appendRecord, sweep)); }
    finally { resumeAfterLegatusTick(canonical); }
  } catch (error) {
    if (error instanceof StateSnapshotChangedError || error instanceof SeatTickEvidenceRefreshCanceledError
      || (error instanceof Error && error.message === "stale seat tick state")) sweep?.cut();
    let detail = `the check failed: ${redactMonitorText(error instanceof Error ? error.message : "unknown error")}`;
    const progress = seatTickWorkDetail();
    if (progress) detail += `; ${progress}`;
    if (error instanceof SeatTickEvidenceRefreshCanceledError) {
      const readState = dependencies.readState ?? readSeatTickState;
      const writeState = dependencies.writeState ?? writeSeatTickState;
      try {
        /* Merge only the refreshed source gap into the latest row. Another
           check may have advanced the rest of this project's state while this
           alarm was being canceled. Accounting-backed rows use their revision
           fence and retry a stale read once against the new row. */
        for (let attempt = 0; ; attempt += 1) {
          const fresh = readState(canonical);
          const updated = { ...fresh, pullRequestGap: error.pullRequestGap };
          if (!fresh.accounting) {
            await seatTickMutation("writeState", () => writeState(canonical, updated));
            break;
          }
          try {
            await seatTickMutation("writeState", () => tickAccounting(fresh.accounting!.filename, canonical).writeState(updated));
            break;
          } catch (writeError) {
            if (attempt < 2 && writeError instanceof Error && writeError.message === "stale seat tick state") continue;
            throw writeError;
          }
        }
      } catch (writeError) {
        detail += `; refreshed pull-request outage accounting could not be saved: ${redactMonitorText(writeError instanceof Error ? writeError.message : "unknown error")}`;
      }
    }
    const record: SeatTickRunRecord = {
      schemaVersion: 1,
      at: new Date().toISOString(),
      project: canonical,
      seatEpoch: null,
      verdict: "error",
      reasons: [],
      items: 0,
      deferred: 0,
      eventsThrough: 0,
      delivery: null,
      detail,
    };
    appendRecord(record);
    return record;
  }
}

function needsWorkSources(verdict: SeatTickVerdict): boolean {
  return verdict.kind === "proactive" || verdict.kind === "wake" && verdict.reasons.some(reason => reason.kind === "autonomy-idle");
}

function wakeDeliveryPolicy(project: string, commit: import("./types").SeatTickWakeCommit) {
  return commit.urgentLegatus
    ? { origin: { kind: "agent" as const, role: "legatus", project: commit.urgentLegatus.project,
      conversationId: commit.urgentLegatus.conversationId }, policy: "queue" as const }
    : { origin: delegatusMessageOrigin("seat-tick", project), policy: "context-or-queue" as const };
}

function alarmPayload(input: SeatTickCheckInput, verdict: Extract<SeatTickVerdict, { kind: "wake" | "proactive" }>, issues: readonly ProposalIssue[] = [], snapshotAt = new Date(input.now).toISOString(), orders?: SeatTickOrders) {
  const autonomyShown = autonomyActive(input.settings.autonomy, input.now) ? `${input.settings.autonomy!.startedAt}:${input.settings.autonomy!.updatedAt}` : undefined;
  const turboShown = turboShownRevision(input.settings.turbo, input.now);
  const noteShown = seatTickNoteRevision(input.settings.monitorPrompt);
  const monitorPromptUnchanged = noteShown !== null && input.state.noteShown === noteShown;
  const terminalChildren = input.children.filter((child) => child.status === "terminal").map((child) => child.outcomeId ?? child.conversationId);
  const renderedVerdict = verdict.kind === "wake" ? { ...verdict, items: withChildFinalMessages(verdict.items) } : verdict;
  const urgent = renderedVerdict.kind === "wake" ? renderedVerdict.urgentLegatus : undefined;
  const payload = urgent && renderedVerdict.kind === "wake"
    ? { items: renderedVerdict.items, text: [`A queued message from Legatus.\n\nItems:\n${renderedVerdict.items.map(renderedSeatTickBullet).join("\n")}`,
      // What stands for every wake stands for this one: the seat acts on the message under the same orders.
      ...seatTickInstructionSections({ reason: input.settings.reason, instructionLines: input.settings.instructionLines, orders: orders?.lines }).map(line => redactMonitorText(line))].join("\n") }
    : verdict.kind === "wake" ? seatTickWakePayload({
      autonomy: input.settings.autonomy,
      autonomyUnchanged: !!autonomyShown && input.state.autonomyShown === autonomyShown,
      turbo: input.settings.turbo,
      turboUnchanged: !!turboShown && input.state.turboShown === turboShown,
      now: input.now,
      project: input.project,
      legatusDecisionsEnabled: isLegatusProject(input.project) && legatusDecisionsEnabled(),
      workers: input.workers,
      ...(input.machine ? { machine: input.machine } : {}),
      snapshotAt,
      reasons: verdict.reasons,
      ...(verdict.catchUp ? { catchUp: verdict.catchUp } : {}),
      /* A settled child's final message rides on its line (#1881), read from
         its transcript's tail now that the wake is going out. */
      items: renderedVerdict.kind === "wake" ? renderedVerdict.items : [],
      seatOwnedLanes: verdict.seatOwnedLanes,
      taskPage: verdict.taskPage,
      lanePage: verdict.lanePage,
      formPage: verdict.formPage,
      deferred: verdict.deferred,
      /* Said once, as counts (#1749, #1783): the children this check declined
         to list because their outcomes are a retired seat's, not this one's,
         and the ones whose transcript no seat can read. */
      skippedChildren: verdict.skippedChildren,
      unreadableChildren: verdict.unreadableChildren,
      signals: input.signals,
      issues,
      /* What the check could not read travels with the wake it could still
         raise (#1298), so the seat acts on the rest knowing what is missing
         from it. */
      gaps: verdict.gaps,
      sourceBudgetNote: seatTickSkippedSources(),
      operatorInstructions: input.settings.reason,
      instructionLines: input.settings.instructionLines,
      instructionReview: input.instructionReview,
      orders: orders?.lines,
      monitorPrompt: input.settings.monitorPrompt,
      monitorPromptUnchanged,
      mandateCarriesContract: input.seat?.mandateCarriesTickContract === true,
      reportLines: verdict.reportLines,
    })
    : { items: [], text: seatTickProposalMessage({
      project: input.project,
      sourceBudgetNote: seatTickSkippedSources(),
      workers: input.workers,
      snapshotAt,
      issues,
      signals: input.signals,
      items: input.policy.itemsPerWake,
      slot: String(Math.floor(input.now / input.policy.proposalIntervalMs)),
      formPage: verdict.formPage,
      operatorInstructions: input.settings.reason,
      instructionLines: input.settings.instructionLines,
      instructionReview: input.instructionReview,
      orders: orders?.lines,
      monitorPrompt: input.settings.monitorPrompt,
      monitorPromptUnchanged,
      mandateCarriesContract: input.seat?.mandateCarriesTickContract === true,
    }) };
  const refusal = input.state.autoRotation?.wakeRefusal;
  const text = refusal ? `Automatic rotation notice refused: ${refusal}\n\n${payload.text}` : payload.text;
  if (renderedVerdict.kind === "wake") {
    renderedVerdict.deferred += renderedVerdict.items.length - payload.items.length;
    if (renderedVerdict.catchUp && payload.items.length < renderedVerdict.items.length) {
      const reached = seatTickCatchUpItemCursor(payload.items.at(-1)!);
      const before = renderedVerdict.catchUp.after;
      renderedVerdict.catchUp = { ...renderedVerdict.catchUp, pending: true, after: before && before > reached ? before : reached };
    }
    renderedVerdict.items = [...payload.items];
  }
  const commit = seatTickWakeCommitPlan(renderedVerdict, {
    wakeIntervalMs: input.settings.wakeIntervalMs,
    checkIntervalMs: input.policy.checkIntervalMs,
    fingerprint: input.changeFingerprint,
    eventsThrough: urgent ? input.state.eventsThrough ?? 0 : input.events.at(-1)?.seq ?? input.state.eventsThrough ?? 0,
    terminalChildren,
    ...(urgent ? {} : { noteShown }),
    ...(orders?.shown ? { ordersShown: orders.shown } : {}),
    ...(!urgent && autonomyShown ? { autonomyShown } : {}),
    ...(!urgent && turboShown ? { turboShown } : {}),
    ...(verdict.kind === "wake" && verdict.reasons.some(reason => reason.kind === "autonomy-ended") ? { autonomySummaryFor: pendingAutonomyReports(input.settings, input.now)[0]?.startedAt } : {}),
    bridgeReports: input.reports?.bridgeReports === true,
    reportCoverage: input.reports ? { ...input.reports, acknowledgedOutcomeKeys: input.state.reportsAcknowledged } : undefined,
    reportRequest: !urgent && verdict.kind === "wake" && !verdict.catchUp
      ? seatTickReportRequest(input, input.state, verdict.items) : undefined,
    priorReportKeys: input.state.reportsOwed?.map(entry => entry.key),
    frozenText: text,
  });
  if (refusal) commit!.rotationRefusalShown = refusal;
  return { text, commit: commit!, renderedVerdict };
}

function enabledSeat(project: string, sources: SeatTickSources): boolean {
  return effectiveSeatTickSettings(sources.settings(project), sources.now(), SEAT_TICK_WAKE_INTERVAL_MS).enabled
    && !!sources.seatFor(project).active?.conversationId;
}

async function check(
  canonical: string,
  policy: SeatTickPolicy,
  dependencies: SeatTickCheckDependencies,
  appendRecord: typeof appendSeatTickRecord,
  sweep?: SweepAttempt,
): Promise<SeatTickRunRecord | null> {
  const sourcePorts = dependencies.sources ?? defaultSeatTickSources();
  let memoryProblemsReady = !sourcePorts.prepareRead && !sourcePorts.prepareMemoryProblems;
  const memoryProblems: NonNullable<SeatTickSources["memoryProblems"]> = (...args) =>
    memoryProblemsReady ? sourcePorts.memoryProblems?.(...args) ?? [] : [];
  // Reconciliation can turn wakes on after the opening preparation was skipped.
  // The full gather (including a refreshed outstanding wake) prepares it too.
  const prepareRead = async () => {
    if (sourcePorts.prepareRead) await sourcePorts.prepareRead();
    else await sourcePorts.prepareMemoryProblems?.();
    memoryProblemsReady = true;
  };
  // Keep every other port live across awaits: refreshed settings and a seat
  // replacement must be visible to the same check's final dispatch guards.
  const sources = new Proxy(sourcePorts, {
    get: (target, key, receiver) => key === "memoryProblems" ? memoryProblems
      : key === "prepareRead" ? prepareRead : Reflect.get(target, key, receiver),
  });
  const readState = dependencies.readState ?? readSeatTickState;
  const writeState = dependencies.writeState ?? writeSeatTickState;
  const deliver = dependencies.deliver ?? deliverConversationMessage;
  const legatus = isLegatusProject(canonical);
  const ensureCard = legatus ? () => false : dependencies.ensureCard ?? ensureSeatTickCard;
  const withAgenda = (input: SeatTickCheckInput): SeatTickCheckInput => {
    if (!input.seat || !sources.seatAgenda) return input;
    const retiredUrgent = input.state.retiredWakes.filter(entry => entry.wake.commit.urgentLegatus);
    const excluded = [...(input.state.itemsShown ?? []).filter(version => version.startsWith(SEAT_AGENDA_VERSION_PREFIX)),
      ...retiredUrgent.flatMap(entry => entry.wake.commit.itemsShown ?? [])];
    // Reserve room to retire regular wakes even if old urgent operations have
    // yet to prove their outcome. Retiring one never releases its agenda item.
    const holdUrgent = retiredUrgent.length >= SEAT_TICK_RETIRED_WAKE_LIMIT - 1;
    const entries = sources.seatAgenda(canonical, Math.min(input.policy.itemsPerWake + 1, 32), excluded, holdUrgent);
    return { ...input, seatAgenda: entries };
  };
  const mcpHealthFor = (seat: { conversationId: string | null; designatedAt?: string | null }, now: number): SeatMcpHealth & { transport?: "stdio" | "http" } => {
    if (!seat.conversationId) return { status: "untracked", detail: "no seat conversation" };
    try {
      const receipt = sources.registry().seatMcpReceipt?.(seat.conversationId) ?? null;
      const health = dependencies.mcpHealth?.(seat.conversationId, seat.designatedAt ?? null, now)
        ?? seatMcpHealth(receipt, seat.designatedAt ?? null,
          path.dirname(statePath("mcp-runtime")), now, receipt?.viewerMcpTransport ?? "stdio",
          structuredDeliveryMcpObservation(seat.conversationId, sources.registry()));
      return { ...health, ...(receipt?.viewerMcpTransport ? { transport: receipt.viewerMcpTransport } : {}) };
    } catch { return { status: "dead", detail: "MCP liveness could not be read" }; }
  };
  // A missing MCP heartbeat cannot distinguish a finished dead host from a
  // live host with a broken pipe. Only the liveness plane can admit recovery.
  const recoveryIdentity = (conversationId: string) => {
    try {
      const registry = sources.registry();
      const snapshot = registry.conversationDeliverySnapshot?.({ conversationId });
      const entries = snapshot ? Object.values(snapshot.entries) : null;
      const rows = entries?.map(entry => [entry.key, entry.status,
        entry.claimEpoch, entry.claimOwner, entry.host, entry.structuredHost, entry.pendingAction]) ?? null;
      const receipt = registry.seatMcpReceipt?.(conversationId) ?? null;
      const identity = JSON.stringify([rows, receipt]);
      const cleanups = new Map<string, string>();
      for (const [index, entry] of entries?.entries() ?? []) {
        if (entry.host || !entry.structuredHost?.process) continue;
        cleanups.set(`${entry.key.engine}:${entry.key.sessionId}`, JSON.stringify([rows!.map((row, i) => i === index
          ? [entry.key, "dead", entry.claimEpoch, null, null, null, null] : row), receipt]));
      }
      return { identity, cleanups };
    } catch { return null; } // Unreadable ownership cannot license recovery.
  };
  // Host loss, MCP health and delivery progress are separate observations.
  // Bind the bounded host probe to the seat and registry identity across I/O.
  /** The registry's reason this session's resume is refused until the
      machine restarts, or null when a later attempt may still succeed. */
  const resumeFenceFor = (conversationId: string): string | null => {
    try {
      const registry = sources.registry();
      const conversation = registry.conversation(conversationId as never);
      const generation = conversation?.generations.at(-1);
      return conversation && generation
        ? registry.resumeFencedUntilReboot({ engine: conversation.engine, sessionId: generation.id }) : null;
    } catch { return null; } // An unreadable registry proves no fence.
  };
  const hostReachabilityFor = async (seat: { conversationId: string; seatEpoch: number }, observed = recoveryIdentity(seat.conversationId)) => {
    let deadHost = false;
    let live = false;
    let detail = "host evidence absent";
    /* Who stopped the lost host, when anyone did: the current exit receipt, or
       the one the registry retained after reclaiming it. */
    let stop: string | null = null;
    /* When the host's own receipts say it went away: its exit, else the stop that preceded it. */
    let lostAt: string | null = null;
    try {
      await yieldToRuntime();
      const rows = await sources.liveness({ conversationId: seat.conversationId, stallAfterMs: policy.stallAfterMs, limit: 1 });
      await yieldToRuntime();
      const row = rows.find(row => row.conversationId === seat.conversationId);
      deadHost = row?.host?.state === "gone"
        && (row.reason === "host_gone_turn_settled" || row.reason === "host_gone_turn_open");
      live = row?.host?.state === "alive";
      if (row) detail = `${row.host?.state ?? "unknown"}/${row.reason}`;
      if (deadHost) {
        const exit = row?.hostExit ?? row?.previousHostExit;
        stop = exit?.stop?.path ?? null;
        const receipts = [exit?.exit?.at, exit?.stop?.at].filter((at): at is string => typeof at === "string" && Number.isFinite(Date.parse(at)));
        lostAt = receipts.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
        if (stop === ORPHANED_HOST_REAP) {
          // A stop receipt by itself only proves the native root exited. The
          // reaper records domain retirement after checking the namespace init.
          deadHost = false;
          const registry = sources.registry();
          const conversation = registry.conversation(seat.conversationId as never);
          const generation = conversation?.generations.at(-1);
          const domain = generation && conversation ? registry.hostEntry({ engine: conversation.engine, sessionId: generation.id })
            ?.structuredHost?.signalDomain : undefined;
          const settled = row?.verified === true && row.reason === "host_gone_turn_settled";
          deadHost = settled && domain?.retired === true
            && !!exit?.process.bootEpoch && sameRecordedProcessIdentity(domain.native, exit.process);
          /* A resume claimed this writer after the reap, so the reaped host no
             longer describes the seat; that resume failed with every process
             it recorded gone, and its fence lasts until the machine restarts. */
          if (!deadHost && settled && resumeFenceFor(seat.conversationId)) deadHost = true;
          if (!deadHost) detail = "orphan reap lacks verified retirement evidence for this host";
        }
      }
    } catch { detail = "host evidence unreadable"; }
    const current = () => {
      const active = sources.seatFor(canonical).active;
      return !!active && active.conversationId === seat.conversationId && active.seatEpoch === seat.seatEpoch
        && observed !== null && recoveryIdentity(seat.conversationId)?.identity === observed.identity;
    };
    return { deadHost, live, detail, stop, lostAt, current, retirementUnverified: stop === ORPHANED_HOST_REAP && !deadHost };
  };
  let openingReachability: { conversationId: string; seatEpoch: number; observation: Awaited<ReturnType<typeof hostReachabilityFor>> } | null = null;
  let admissionDetail: string | null = null;
  const admissionFor = async (seat: { conversationId: string; seatEpoch: number; designatedAt?: string | null }, requireDeadHost = false) => {
    const observed = recoveryIdentity(seat.conversationId);
    let identity = observed?.identity ?? null;
    let deadHost = false;
    let hostVerdict = "MCP available";
    const openingObservation = openingReachability?.conversationId === seat.conversationId
      && openingReachability.seatEpoch === seat.seatEpoch ? openingReachability.observation : null;
    if (openingObservation?.retirementUnverified) {
      admissionDetail = openingObservation.detail;
      return null;
    }
    if (requireDeadHost || mcpHealthFor(seat, sources.now()).status === "dead") {
      // A failed revival needs new evidence about the host it just attempted.
      const reachability = (!requireDeadHost && openingObservation) || await hostReachabilityFor(seat, observed);
      deadHost = reachability.deadHost && reachability.current();
      hostVerdict = reachability.detail;
    }
    const currentSeat = () => {
      assertSeatTickWork();
      const current = sources.seatFor(canonical).active;
      if (activeDrain()) throw new DeliveryAdmissionRefusedError("AUTO_UPDATE_DRAIN");
      if (!current || current.seatEpoch !== seat.seatEpoch || current.conversationId !== seat.conversationId)
        throw new DeliveryAdmissionRefusedError("seat-rotated");
      return current;
    };
    const guard: DeliveryAdmissionGuard = reconciledDeadHost => {
      const current = currentSeat();
      if (reconciledDeadHost) {
        // Accept only this recovery's verified cleanup. A new epoch, receipt
        // or composer claim cannot become the evidence for this admission.
        const cleaned = observed?.cleanups.get(`${reconciledDeadHost.engine}:${reconciledDeadHost.sessionId}`);
        if (!cleaned || identity !== observed?.identity
          || recoveryIdentity(seat.conversationId)?.identity !== cleaned)
          throw new DeliveryAdmissionRefusedError("seat-mcp-unavailable");
        identity = cleaned;
        deadHost = true;
      }
      if ((deadHost || requireDeadHost || mcpHealthFor(current, sources.now()).status === "dead")
        && (!deadHost || identity === null || recoveryIdentity(seat.conversationId)?.identity !== identity))
        throw new DeliveryAdmissionRefusedError("seat-mcp-unavailable");
    };
    try {
      guard();
      admissionDetail = `recovery admitted: ${hostVerdict}`;
      return { guard, authorityGuard: () => { currentSeat(); } };
    } catch (error) {
      admissionDetail = `recovery refused: ${error instanceof DeliveryAdmissionRefusedError ? error.code : "authority unreadable"}; ${hostVerdict}; next check ${new Date(sources.now() + policy.checkIntervalMs).toISOString()}`;
      return null;
    }
  };
  let retryAdmission: Awaited<ReturnType<typeof admissionFor>> = null;
  let recoveryDetail: string | null = null;
  let orphanRevivalOwnsTick = false;
  let projectNameForAlarm: string | undefined;
  const alarmProjectName = () => projectNameForAlarm ??= seatAlarmProjectName(canonical, () => resolveSeatProject(canonical, undefined, undefined,
    { reconcileExistingSeats: false, includeActiveSeats: false }).displayName);
  /** The words a failed-revival card uses for this seat: its role, project and first-loss time. */
  const revivalCardContext = (record: SeatHostRecovery) => {
    const alarm = readState(canonical).hostRecoveryAlarm;
    const same = alarm?.conversationId === record.conversationId && alarm.seatEpoch === record.seatEpoch;
    return { project: canonical, projectName: alarmProjectName(), lostAt: same ? alarm?.lostAt ?? alarm?.since : undefined };
  };
  /** Closes the open card of a host-loss revival that failed or whose hosts
      keep getting lost. True when the board took the resolution. */
  const closeHostLossNotice = (record: SeatHostRecovery, at: string): boolean => {
    try { return ensureCard(canonical, { ...seatHostRecoveryCard(record, operatorLocale() === "en" ? "en" : "uk", revivalCardContext(record)), state: "resolved" }, at); }
    catch { return false; /* A stale open notice is closed by hand or by the next settlement. */ }
  };
  const persistRecovery = async (record: SeatHostRecovery) => {
    const fresh = readState(canonical);
    /* A host-loss card (a failed or an unstable revival) says the next attempt
       is automatic. Any record that replaces it ends that episode: its own
       confirmed success, a wake that re-hosted the seat, or a rotation that
       carries its own card. Only another open state of the same episode keeps
       it open. */
    const replaced = fresh.hostRecovery;
    if (replaced && hostLossNoticeOpen(replaced.state) && !(record.id === replaced.id && hostLossNoticeOpen(record.state)))
      closeHostLossNotice(replaced, record.at);
    await seatTickMutation("writeState", () => writeState(canonical, { ...fresh, hostRecovery: record }));
  };
  const tellRecovery = async (record: SeatHostRecovery) => {
    // An accepted launch still settling has no outcome to tell yet; its
    // reconciliation tells the settled record once.
    if (record.told || record.launchPending) return;
    try {
      if (ensureCard(canonical, seatHostRecoveryCard(record, operatorLocale() === "en" ? "en" : "uk", revivalCardContext(record)), record.at))
        await persistRecovery({ ...record, told: true });
    } catch { /* The durable notice is retried by the next ordinary check. */ }
  };
  const reconcilePendingHostRotation = async (): Promise<void> => {
    const stored = readState(canonical).hostRecovery;
    if (!stored || stored.state !== "pending" || stored.launchPending !== true) return;
    const slots = sources.seatFor(canonical);
    const key = stored.id;
    if (slots.pending?.intent?.clientRequestId === key) return;
    const terminal = slots.history?.find(row => row.seat.intent?.clientRequestId === key && row.reason === "terminal_error");
    const active = slots.active;
    let settled: SeatHostRecovery | null = null;
    if (active?.intent?.clientRequestId === key && active.seatEpoch > stored.seatEpoch) {
      settled = { ...stored, state: "rotated", at: new Date(sources.now()).toISOString(), told: false,
        detail: "host-loss replacement settled and the successor took the seat" };
    } else if (terminal) {
      settled = { ...stored, state: "failed", at: new Date(sources.now()).toISOString(), told: false,
        detail: terminal.seat.intent.error ?? "host-loss replacement ended without activating a successor" };
    } else if (!active || active.seatEpoch !== stored.seatEpoch || active.conversationId !== stored.conversationId) {
      settled = { ...stored, state: "superseded", at: new Date(sources.now()).toISOString(), told: false,
        detail: "the incumbent changed before host-loss replacement settled" };
    }
    if (!settled) return;
    delete settled.launchPending;
    await persistRecovery(settled);
    await tellRecovery(settled);
    recoveryDetail = `seat host recovery: ${settled.state}; ${settled.detail}`;
  };
  const owedNotice = readState(canonical).hostRecovery;
  if (owedNotice) await tellRecovery(owedNotice);
  const rotateLostSeat = async (seat: Parameters<typeof admissionFor>[0], clientMessageId: string | null | undefined,
    detail: string, recoveryAuthorityGuard?: () => void,
    settledHold?: () => Promise<SeatCommandResult | null>) => {
    // Bind replacement to conclusive host loss or existing terminal-turn
    // admission. A concurrent composer keeps its ownership in either case.
    if (settledHold && await settledHold()) return;
    const admission = await admissionFor(seat, !settledHold);
    if (!admission) return;
    const response = readState(canonical).wakeResponse;
    const at = new Date(sources.now()).toISOString();
    const id = seatHostRecoveryKey(canonical, seat.seatEpoch, seat.conversationId);
    const previous = readState(canonical).hostRecovery;
    if (previous?.id === id && previous.state !== "pending") return;
    const record: SeatHostRecovery = { id, conversationId: seat.conversationId, seatEpoch: seat.seatEpoch,
      at, state: "pending", detail: redactMonitorText(detail).slice(0, 500), told: false,
      ...(previous?.conversationId === seat.conversationId && previous.seatEpoch === seat.seatEpoch && previous.incoming ? { incoming: previous.incoming } : {}) };
    await persistRecovery(record);
    try {
      const rotate = dependencies.seatRecovery?.rotate ?? (await import("@/lib/orchestrator/seatCommand")).executeOrchestratorRotation;
      const currentHold = (): SeatCommandResult | null => {
        try { recoveryAuthorityGuard?.(); admission.guard(); return null; }
        catch { return { status: 409, body: { code: "incumbent_changed", error: "seat recovery evidence changed" } }; }
      };
      // The delivery return has settled its dispatch token. Replacement
      // needs the caller's continuing authority and fresh dead-host proof;
      // reusing the dispatch wrapper would refuse every terminal failure.
      const replacementHold = () => settledHold
        ? settledHold().then(hold => hold ?? currentHold()) : currentHold();
      const hold = await replacementHold();
      const result = hold ?? await rotate({ project: canonical, clientRequestId: id, expectedIncumbentSeatEpoch: seat.seatEpoch,
        handoffNotes: response && wakeResponseRecoveryKey(response) === clientMessageId
          ? `A delivered wake in the previous seat remains unanswered (operation ${response.operationId}). Read that seat's transcript and continue the original request from its existing results. Undelivered work remains owed.`
          : "The designated session could not publish a replacement host. Undelivered wakes remain owed." }, undefined, null,
      { autonomous: true, seatRecovery: true,
        automaticReplacement: { conversationId: seat.conversationId, seatEpoch: seat.seatEpoch,
          recheckCapacity: true, capacityPolicy: "headroom" }, replacementHold });
      if (result.body.code === "rotation_launch_pending") {
        record.state = "pending";
        record.launchPending = true;
        record.detail = "successor launch accepted; waiting for its receipt to settle";
        await persistRecovery(record);
        return;
      }
      record.state = result.body.code === "incumbent_changed" ? "superseded"
        : settledHold && result.body.code === "rotation_turn_unsettled" ? "pending"
        : result.status >= 200 && result.status < 300 && result.body.ok !== false ? "rotated" : "failed";
      record.detail = redactMonitorText(String(result.body.error ?? record.detail)).slice(0, 500);
    } catch (error) { record.state = "failed"; record.detail = redactMonitorText(error instanceof Error ? error.message : "rotation failed").slice(0, 500); }
    await persistRecovery(record); await tellRecovery(record);
    recoveryDetail = `seat host recovery: ${record.state}; ${record.detail}`;
  };
  /* The opening observation settles a host-loss record no revival of this
     tick will settle. A revived host still alive a settle window after its
     revival confirms it, which ends the episode. A failed revival's card says
     the host is gone: when the seat came back by another path (a message to
     it, a manual resume), that card closes at once, though the episode stays
     unconfirmed. An unstable revival's card closes only once its host is
     confirmed. A seat the operator rotated or dedesignated closes either card. */
  const settleHostLoss = async (active: { conversationId?: string | null; seatEpoch: number } | null,
    reachability: Awaited<ReturnType<typeof hostReachabilityFor>> | null): Promise<boolean> => {
    const stored = readState(canonical).hostRecovery;
    if (!stored || !(hostLossNoticeOpen(stored.state) || (stored.state === "revived" && stored.attempts && !stored.confirmedAt))) return false;
    const sameSeat = !!active && active.conversationId === stored.conversationId && active.seatEpoch === stored.seatEpoch;
    const hostBack = sameSeat && reachability?.live === true && reachability.current();
    const now = sources.now();
    const held = now - Date.parse(stored.at) >= SEAT_HOST_REVIVAL_SETTLE_MS;
    // No retryAt on a settled record: a host lost again later is revived at
    // the next check, not after the backoff an earlier attempt had set.
    const { retryAt: _retryAt, ...settled } = stored;
    const at = new Date(now).toISOString();
    if (stored.state === "revived") {
      if (!hostBack || !held) return false;
      await persistRecovery({ ...settled, confirmedAt: at });
      return true;
    }
    if (sameSeat && (!hostBack || (stored.state === "unstable" && !held))) return false;
    if (!closeHostLossNotice(stored, at)) return false;
    const latest = readState(canonical).hostRecovery;
    if (latest?.id !== stored.id || latest.state !== stored.state || latest.at !== stored.at) return false;
    const confirmed = hostBack && stored.state === "unstable";
    await persistRecovery({ ...settled, state: hostBack ? "revived" : "superseded", at, told: true,
      ...(confirmed ? { confirmedAt: at } : {}),
      detail: !hostBack ? "the seat changed before its host could be revived"
        : confirmed ? "the revived host stayed alive through the settle window" : "a live host serves the seat again; it came back by another path" });
    recoveryDetail = `seat host revival settled: ${!hostBack ? "the seat changed" : confirmed ? "the revived host stayed alive" : "the host came back by another path"}; failure card closed`;
    return true;
  };
  /* A designated seat whose host was severed (#4029 covered only a delivered
     wake): start a fresh host through the shared structured recovery, with no
     prompt and so no model turn. A deliberate stop is never undone, and every
     attempt and its next allowed time are durable seat state, so a failing
     revival is carded and backs off across restarts instead of looping. */
  const reviveSeveredSeat = async (seat: { conversationId: string; seatEpoch: number; path?: string | null },
    reachability: Awaited<ReturnType<typeof hostReachabilityFor>>) => {
    const revive = sources.reviveSeatHost;
    if (!revive) return;
    if (reachability.stop && !SEVERING_HOST_STOPS.has(reachability.stop)) {
      recoveryDetail = `seat host stopped deliberately (${redactMonitorText(reachability.stop).slice(0, 80)}); not revived`;
      return;
    }
    /* A check can outlast its release (#3231). A host started by a demoted
       release would hang off pipes that close when that process exits, and the
       promoted release's adoption would contend with it, so a release that no
       longer owns traffic revives nothing, as deliverWake refuses to send. */
    let trafficLost = false;
    const assertTraffic = () => {
      if (trafficLost) throw new DeliveryAdmissionRefusedError("viewer-release-replaced");
      const answer = dependencies.ownsTraffic?.();
      if (answer === false) trafficLost = true;
      // An asynchronous answer fences every later guard call once it lands.
      else if (typeof answer === "object") answer.then(owns => { if (!owns) trafficLost = true; }, () => undefined);
      if (trafficLost) throw new DeliveryAdmissionRefusedError("viewer-release-replaced");
    };
    if (dependencies.ownsTraffic && !await dependencies.ownsTraffic()) {
      recoveryDetail = "seat host revival deferred: viewer-release-replaced";
      return;
    }
    const previous = readState(canonical).hostRecovery;
    const orphanReaped = reachability.stop === ORPHANED_HOST_REAP;
    // Host-only recovery can displace an undispatched nudge after the orphan
    // reaper verified host loss. An attempted send retains its original owner.
    const undispatchedNudge = orphanReaped && previous?.incoming?.phase === "nudge" && !previous.incoming.dispatchPhase;
    if (previous?.state === "pending" && previous.seatEpoch === seat.seatEpoch && !undispatchedNudge) return;
    const stillDesignated = () => {
      const { active, pending } = sources.seatFor(canonical);
      return !pending && active?.seatEpoch === seat.seatEpoch && active.conversationId === seat.conversationId;
    };
    if (!stillDesignated() || !reachability.current()) return;
    orphanRevivalOwnsTick = orphanReaped;
    const id = seatHostRecoveryKey(canonical, seat.seatEpoch, `host-loss:${seat.conversationId}`);
    const now = sources.now();
    const same = previous?.id === id ? previous : null;
    /* A refusal that lasts until the machine restarts is no failure to back
       off from: no later attempt of this boot can take the writer claim. The
       seat is replaced now, and the rotation carries its undelivered work to
       the successor. A rotation that did not start leaves the ordinary
       unrevived record and its backoff. */
    const rotateFencedSeat = async (): Promise<boolean> => {
      const fence = resumeFenceFor(seat.conversationId);
      if (!fence) return false;
      const rotationId = seatHostRecoveryKey(canonical, seat.seatEpoch, seat.conversationId);
      const before = JSON.stringify(readState(canonical).hostRecovery ?? null);
      await rotateLostSeat(seat, null, `seat host revival impossible: ${fence}`);
      const after = readState(canonical).hostRecovery;
      return after?.id === rotationId && JSON.stringify(after) !== before;
    };
    if (same?.retryAt && Date.parse(same.retryAt) > now) {
      // A fence that appeared after the backed-off attempt is not waited out.
      if (same.state === "unrevived" && await rotateFencedSeat()) return;
      recoveryDetail = `seat host revival: ${same.state}; next attempt ${same.retryAt}`;
      return;
    }
    /* Only a confirmed revival ends the episode (settleHostLoss). A revived
       host lost before a check confirmed it counts as a lost revival, so a host
       that dies soon after every start keeps doubling its backoff to the cap
       and is carded `unstable` instead of starting over. */
    const continuing = !!same && !(same.state === "revived" && same.confirmedAt);
    const attempts = (continuing ? same.attempts ?? 1 : 0) + 1;
    const lost = continuing ? (same.lost ?? 0) + (same.state === "revived" || same.state === "unstable" ? 1 : 0) : 0;
    const guard = () => {
      assertSeatTickWork();
      assertTraffic();
      if (activeDrain()) throw new DeliveryAdmissionRefusedError("AUTO_UPDATE_DRAIN");
      if (!stillDesignated()) throw new DeliveryAdmissionRefusedError("seat-rotated");
      if (seatRequestControlled(canonical, seat, new Date(now).toISOString())) throw new DeliveryAdmissionRefusedError("seat-controlled");
    };
    let state: "revived" | "unrevived" | "unstable";
    let detail: string;
    try {
      guard();
      const result = await revive({ path: seat.path ?? "", conversationId: seat.conversationId,
        origin: delegatusMessageOrigin("seat-tick", canonical), admissionGuard: () => guard(), authorityGuard: guard });
      if (result?.conversationId === seat.conversationId) {
        state = lost >= SEAT_HOST_REVIVAL_LOST_BOUND ? "unstable" : "revived";
        detail = result.spawned ? "the severed host was replaced by a fresh one without a model turn" : "a live host already serves the seat";
        if (state === "unstable") detail = `the host was lost again after each of ${lost} revivals in this episode; ${detail}`;
      } else {
        state = "unrevived";
        detail = "structured recovery could not take ownership of the seat";
      }
    } catch (error) {
      // Another owner, an update hold or a seat change: nothing failed, and the
      // next check observes the host again.
      const name = error instanceof Error ? error.name : "";
      if (error instanceof DeliveryAdmissionRefusedError || ["StructuredRecoveryHeldForUpdateError", "StructuredRecoverySynchronizingError",
        "StructuredRecoveryContendedError", "StructuredRecoverySupersededError"].includes(name)) {
        recoveryDetail = `seat host revival deferred: ${error instanceof DeliveryAdmissionRefusedError ? error.code : name}`;
        return;
      }
      state = "unrevived";
      detail = error instanceof Error ? error.message : "host revival failed";
    }
    if (!stillDesignated()) return;
    if (state === "unrevived" && await rotateFencedSeat()) return;
    const at = new Date(sources.now()).toISOString();
    const record: SeatHostRecovery = { id, conversationId: seat.conversationId, seatEpoch: seat.seatEpoch, at, state,
      detail: redactMonitorText(detail).slice(0, 500), told: false, attempts, ...(lost ? { lost } : {}),
      retryAt: new Date(Date.parse(at) + seatHostRevivalBackoffMs(attempts, policy.checkIntervalMs)).toISOString() };
    await persistRecovery(record);
    await tellRecovery(record);
    // Later admission in this check must observe the host it just started.
    if (state !== "unrevived") openingReachability = null;
    recoveryDetail = `seat host revival: ${state} (attempt ${attempts}); ${record.detail}`;
  };
  // Alert at the first check with a recovery fence. Incoming recovery's
  // failure-streak timer governs dispatch, so a series of unconfirmed
  // deliveries can never be required to satisfy it before alerting.
  const reconcileHostRecoveryAlarm = async (
    seat: { conversationId?: string | null; seatEpoch: number } | null,
    reachability: Awaited<ReturnType<typeof hostReachabilityFor>> | null,
  ) => {
    await seatTickMutation("hostRecoveryAlarm", () => {
      const active = sources.seatFor(canonical).active;
      if (active?.conversationId !== seat?.conversationId || active?.seatEpoch !== seat?.seatEpoch) return;
      const fresh = readState(canonical);
      const prior = fresh.hostRecoveryAlarm;
      const sameSeat = prior && active && prior.conversationId === active.conversationId && prior.seatEpoch === active.seatEpoch;
      const recovery = fresh.hostRecovery;
      const sameRecovery = !!active && recovery?.conversationId === active.conversationId && recovery.seatEpoch === active.seatEpoch;
      /* The registry identity behind `current()` is read only when this check
         has something to decide from it: an unverified retirement, an alarm
         already standing, or a failed revival. A healthy check reads nothing more. */
      const needsProbe = !!reachability && (reachability.retirementUnverified || !!prior || (sameRecovery && recovery?.state === "unrevived"));
      const currentProbe = needsProbe && reachability?.current() ? reachability : null;
      let reason: SeatHostRecoveryAlarm["reason"] | undefined;
      if (active?.conversationId) {
        if (currentProbe?.retirementUnverified) reason = "orphan-retirement";
        else if (!currentProbe?.live && sameRecovery && recovery?.state === "unrevived") reason = "host-claim";
        else if ((sources.registry().incomingDeliveryHealth?.(active.conversationId)?.uncertain ?? 0) > 0)
          reason = "unverified-delivery";
        else if (sameSeat && prior?.reason === "orphan-retirement" && !currentProbe?.live && !currentProbe?.deadHost)
          reason = prior.reason;
      }
      const at = new Date(sources.now()).toISOString();
      /* A loss that already ended in a confirmed recovery is over: a new one
         starts its own first-loss time instead of inheriting the old one. */
      const episode = sameSeat && !prior?.recoveredAt ? prior : undefined;
      const lossTimes = reason && seatHostRecoveryLossReason(reason) ? (() => {
        const receipt = currentProbe?.lostAt && Date.parse(currentProbe.lostAt) < Date.parse(at) ? currentProbe.lostAt : at;
        return { lostAt: episode?.lostAt ?? receipt, lastLostAt: at };
      })() : null;
      /* Recovered only on this check's own evidence: an identity-matched live
         host after a recorded loss, with no revival record still open or
         awaiting its settle window. */
      const settled = !sameRecovery || (!!recovery && !hostLossNoticeOpen(recovery.state)
        && (recovery.state !== "revived" || !recovery.attempts || !!recovery.confirmedAt));
      const recoveredAt = reason === "unverified-delivery" && sameSeat && prior?.lostAt
        ? prior.recoveredAt ?? (currentProbe?.live === true && !currentProbe.retirementUnverified && settled ? at : undefined) : undefined;
      const alarm: SeatHostRecoveryAlarm | undefined = reason && active?.conversationId ? { conversationId: active.conversationId,
        seatEpoch: active.seatEpoch, reason, since: (sameSeat ? prior?.since : undefined) ?? at,
        ...(lossTimes ?? (sameSeat && prior?.lostAt ? { lostAt: prior.lostAt, ...(prior.lastLostAt ? { lastLostAt: prior.lastLostAt } : {}) } : {})),
        ...(recoveredAt ? { recoveredAt } : {}) } : undefined;
      const publishCard = (notice: SeatHostRecoveryAlarm, state: "open" | "resolved") => ensureCard(canonical, {
        ref: "seat-recovery-blocked", kind: "host-recovery", state,
        detail: seatRecoveryAlarmBoardText(notice, canonical, alarmProjectName(), sources.now()),
        record: `${notice.since} ${notice.reason} (seat epoch ${notice.seatEpoch})`,
      }, at);
      // A claim failure normally has its own host-loss card. Use the alarm
      // card when that write was refused, including on a full project board.
      const sameAlarm = sameSeat && prior?.reason === alarm?.reason;
      if (!legatus && alarm && (alarm.reason !== "host-claim" || !recovery?.told))
        alarm.card = sameAlarm && prior?.card === "open" ? "open" : "owed";
      if (prior?.card && !alarm?.card && !publishCard(prior, "resolved")) return;
      const identity = (row?: SeatHostRecoveryAlarm) => JSON.stringify(row ? [row.conversationId, row.seatEpoch, row.reason, row.since,
        row.card ?? null, row.lostAt ?? null, row.lastLostAt ?? null, row.recoveredAt ?? null] : null);
      if ((alarm || prior) && identity(alarm) !== identity(prior))
        writeState(canonical, { ...fresh, hostRecoveryAlarm: alarm });
      if (alarm?.card === "owed" && publishCard(alarm, "open")) {
        const latest = readState(canonical);
        const held = latest.hostRecoveryAlarm;
        if (held?.card === "owed" && held.since === alarm.since && held.reason === alarm.reason
          && held.conversationId === alarm.conversationId && held.seatEpoch === alarm.seatEpoch)
          writeState(canonical, { ...latest, hostRecoveryAlarm: { ...held, card: "open" } });
      }
    }).catch(error => {
      assertSeatTickWork();
      console.error("[seat tick] host recovery alarm write deferred", error instanceof Error ? error.name : "unknown");
    });
  };
  // Every admission guard reads the current intent again. A new launch has
  // its own wait even if a previous one ran past the deadline in this tick.
  const successorLaunch = () => {
    const { active, pending } = sources.seatFor(canonical);
    if (!pending || pending.intent.error !== null || (active && pending.seatEpoch <= active.seatEpoch)) return null;
    const deadline = designationDeadline(pending);
    return { epoch: pending.seatEpoch, late: !Number.isFinite(deadline) || sources.now() >= deadline };
  };
  const successorLaunching = () => successorLaunch()?.late === false;
  const deliverWake: typeof deliverConversationMessage = async message => {
    const dispatchState = readState(canonical);
    const caller = dispatchCall.getStore();
    const dispatchStore = dispatchState.accounting && caller
      ? new SeatTickAccounting(dispatchState.accounting.filename, canonical) : null;
    const assertDispatch = () => {
      assertSeatTickWork();
      if (caller && (!dispatchStore || !dispatchStore.dispatchAdmitted(caller.clientMessageId, caller.token)))
        throw new DeliveryAdmissionRefusedError("wake-dispatch-fenced");
      // After the token fence: a guard replayed once its dispatch returned must
      // answer for the token, and this check's sources are closed by then.
      if (successorLaunching()) throw new DeliveryAdmissionRefusedError("successor-launch-pending");
    };
    const admissionGuard = message.admissionGuard;
    const recoveryAuthorityGuard = message.recoveryAuthorityGuard;
    const activeSeat = sources.seatFor(canonical).active;
    const seat = activeSeat?.conversationId ? { ...activeSeat, conversationId: activeSeat.conversationId } : null;
    try {
      assertDispatch();
      admissionGuard?.();
      if (!await dependencies.trafficGuard().refresh()) throw new DeliveryAdmissionRefusedError("viewer-release-replaced");
      assertDispatch();
      admissionGuard?.();
    }
    catch (error) {
      if (!(error instanceof DeliveryAdmissionRefusedError)) throw error;
      // The transport observer has not been called yet. Settle the dispatch
      // token here so the next check can recover this proven no-effect refusal.
      if (dispatchStore && caller) await seatTickMutation("dispatch.return", () =>
        dispatchStore.returnedDispatch(caller.clientMessageId, caller.token, true, undefined, error.code));
      return { ok: false, outcome: "failed", status: 409, error: error.message, code: error.code, admission: "refused" };
    }
    const trafficCurrent = dependencies.trafficGuard();
    const assertCurrentDispatch = () => {
      assertDispatch();
      if (!trafficCurrent()) throw new DeliveryAdmissionRefusedError("viewer-release-replaced");
    };
    const outcome = await deliver({ ...message,
      admissionGuardAsync: async () => {
        assertDispatch();
        if (!await trafficCurrent.refresh()) throw new DeliveryAdmissionRefusedError("viewer-release-replaced");
        assertDispatch();
      },
      admissionGuard: reconciled => { assertCurrentDispatch(); admissionGuard?.(reconciled); },
      recoveryAuthorityGuard: () => { assertCurrentDispatch(); recoveryAuthorityGuard?.(); } });
    if (!seat || seat.conversationId !== message.conversationId) return outcome;
    const at = new Date(sources.now()).toISOString();
    if (outcome.ok && outcome.spawned) {
      const record: SeatHostRecovery = { id: seatHostRecoveryKey(canonical, seat.seatEpoch, message.clientMessageId ?? seat.conversationId), conversationId: seat.conversationId,
        seatEpoch: seat.seatEpoch, at, state: "revived", detail: "shared composer recovery started a fresh host", told: false };
      await persistRecovery(record); await tellRecovery(record);
      // Recovery changed the launch capability. Never close the old outage
      // from its old receipt or infer that a successful send proves MCP health.
      const fresh = sources.seatFor(canonical).active;
      if (fresh?.conversationId === seat.conversationId && fresh.seatEpoch === seat.seatEpoch) {
        const health = mcpHealthFor(fresh, sources.now());
        if (health.status === "healthy" || health.transport === "http") {
          try { ensureCard(canonical, {
            ref: "seat-viewer-mcp-unavailable", kind: "mcp-unavailable", instance: String(seat.seatEpoch),
            detail: health.detail, state: "resolved",
          }, at); } catch { /* The next health check retries this card. */ }
        }
      }
      recoveryDetail = `seat host recovery: revived; MCP ${mcpHealthFor(seat, sources.now()).status}`;
      return outcome;
    }
    if (outcome.ok || outcome.code !== "structured_revival_impossible" || outcome.actuation === "started" || outcome.resend === "verify-first") return outcome;
    const row = readState(canonical);
    const response = row.wakeResponse;
    const wake = row.outstandingWake?.clientMessageId === message.clientMessageId ? row.outstandingWake
      : response && wakeResponseRecoveryKey(response) === message.clientMessageId ? {
        clientMessageId: message.clientMessageId!, conversationId: response.conversationId, seatEpoch: response.seatEpoch,
        operationId: outcome.operationId ?? null, text: message.text,
        commit: { proposal: false, reasons: [], fingerprint: "wake-response-recovery", eventsThrough: row.eventsThrough ?? 0, children: [] },
      } as SeatTickOutstandingWake : null;
    if (!wake) return outcome;
    // An operation may still be held or uncertain after a failed resume. Only
    // its holder's proven non-delivery allows rotation to take over the work.
    if (outcome.operationId) {
      try {
        const evidence = await sources.wakeState?.({ ...wake, operationId: outcome.operationId });
        if (evidence !== "dropped" && !(typeof evidence === "object" && evidence?.state === "dropped")) return outcome;
      } catch { return outcome; } // Keep the operation when its holder is unreachable.
    }
    await rotateLostSeat(seat, message.clientMessageId, outcome.error, recoveryAuthorityGuard);
    return outcome;
  };

  /* BEFORE A SEAT IS READ AT ALL (#1757): converge the active seat with the
     launch it was activated on, so this check opens on the seat the operator
     can actually reach rather than on a provisional one whose launch died. */
  const rollbackDetail = await reconcileProvisionalSeat(canonical, dependencies);
  if (sweep) await sweep.assertCurrent();
  const launch = successorLaunch();
  // Persist the obligation before touching the board. A refused write or
  // close retries on the next tick, including after a change of seat.
  const launchState = readState(canonical);
  if (launch?.late || launchState.lateLaunchAlarm) {
    try {
      if (!launchState.lateLaunchAlarm) writeState(canonical, { ...launchState, lateLaunchAlarm: true });
      // Service projects have no board of their own.
      const updated = (dependencies.ensureCard ?? ensureSeatTickCard)(legatus ? "Delegatus" : canonical, {
        kind: "host-recovery", ref: "seat-successor-late", instance: legatus ? canonical : undefined,
        state: launch?.late ? "open" : "resolved",
        detail: launch?.late ? `The ${legatus ? "Legatus " : ""}successor for seat epoch ${launch.epoch} is still pending after the designation wait. Wakes have resumed for the current orchestrator. If the incumbent cannot finish, the operator can close a settled manual replacement from the seat panel before retrying.` : "",
      }, new Date(sources.now()).toISOString());
      if (updated && !launch?.late) writeState(canonical, { ...readState(canonical), lateLaunchAlarm: undefined });
    } catch (error) {
      console.error("[seat tick] successor notice deferred", error instanceof Error ? error.name : "unknown");
    }
  }
  const enabled = enabledSeat(canonical, sources);
  // A selected seat may have switched off during asynchronous admission.
  // Charge the slot where the check actually chooses its evidence path.
  let inactiveAdmitted = !enabled;
  if (inactiveAdmitted && sweep && !sweep.inactive()) return null;
  const deployPending = enabled && await seatTickDeployPending(canonical, launch?.late || launchState.lateLaunchAlarm ? readState(canonical) : launchState, policy, sources);
  // Deploy settlement cannot wait for the global memory collection. Keep its
  // preparation alive and carry opening credit durably until it is ready.
  if (deployPending && sources.prepareMemoryProblems) {
    const deferred = (error: unknown) => {
      if (!(error instanceof Error) || error.message !== "seat project check ended")
        console.error(`[seat tick] memory problem preparation deferred: ${redactMonitorText(error instanceof Error ? error.message : "unknown error")}`);
    };
    try { void Promise.resolve(sources.prepareMemoryProblems()).then(() => { memoryProblemsReady = true; }, deferred); }
    catch (error) { deferred(error); }
  } else if (enabled && !deployPending) {
    await prepareRead();
  }
  /* Each phase rebuilds the whole task state at least once; the event loop
     runs between them so one check is never one long block (#1987). The
     phases already read fresh state, as they do after any real I/O. */
  await yieldToRuntime();
  if (sweep) await sweep.assertCurrent();

  // A delivered input still owes a response. Evaluate before quota recovery
  // and before ordinary busy-seat suppression; receipt accounting is separate.
  let responseRecovery: (() => Promise<void>) | undefined;
  let responseHeld = false;
  let responseDetail: string | undefined;
  const responseGuard = (wake: SeatTickOutstandingWake) => {
    if (!wake.commit.urgentLegatus) {
      const now = sources.now();
      const settings = effectiveSeatTickSettings(sources.settings(canonical), now, SEAT_TICK_WAKE_INTERVAL_MS);
      if (!settings.enabled) {
        const { reasons, autonomySummaryFor } = wake.commit;
        const owedReport = reasons.length === 1 && reasons[0] === "autonomy-ended" && autonomySummaryFor
          && pendingAutonomyReports(settings, now)[0]?.startedAt === autonomySummaryFor;
        if (!owedReport) throw new DeliveryAdmissionRefusedError("seat-tick-paused");
      }
    }
    const state = readState(canonical);
    if (sources.wakeResponse && state.wakeResponse && !wake.commit.urgentLegatus)
      throw new DeliveryAdmissionRefusedError("wake-response-pending");
    const sender = wake.commit.urgentLegatus;
    if (sender?.senderEpoch !== undefined && currentLegatusSeat(sender.conversationId)?.seatEpoch !== sender.senderEpoch)
      throw new DeliveryAdmissionRefusedError(LEGATUS_ACCESS_CHANGED);
    if (!seatAgendaAuthorized(canonical, wake.conversationId, wake.commit.itemsShown ?? []))
      throw new DeliveryAdmissionRefusedError(sender ? LEGATUS_ACCESS_CHANGED : "legatus-project-scope-changed");
  };
  const reconcileResponse = async (phase: "opening" | "landed") => {
    const row = readState(canonical).wakeResponse;
    if (!row || !sources.wakeResponse) return;
    const active = sources.seatFor(canonical).active;
    // Arrival cannot renew authority cancelled after preparation. Legacy rows
    // without preparation proof conservatively honor every control in this seat.
    const controlled = () => seatRequestControlled(canonical, row, row.preparedAt ?? new Date(0).toISOString());
    const same = () => {
      assertSeatTickWork();
      // Carry operator intent through every awaited observation, reservation
      // and re-host boundary, including a control whose native stop failed.
      if (controlled()) { responseHeld = true; return false; }
      const seat = sources.seatFor(canonical).active;
      const fresh = readState(canonical).wakeResponse;
      return !activeDrain() && !activeRestartGate(statePath("self-update", "auto-admission.json"))
        && effectiveSeatTickSettings(sources.settings(canonical), sources.now(), SEAT_TICK_WAKE_INTERVAL_MS).enabled
        && seat?.conversationId === row.conversationId && seat.seatEpoch === row.seatEpoch
        && fresh?.clientMessageId === row.clientMessageId && fresh.seatEpoch === row.seatEpoch;
    };
    if (!active || active.conversationId !== row.conversationId || active.seatEpoch !== row.seatEpoch) {
      const fresh = readState(canonical);
      await seatTickMutation("writeState", () => writeState(canonical, { ...fresh, wakeResponse: undefined })); return;
    }
    if (controlled()) {
      responseHeld = true;
      ensureCard(canonical, { ref: "seat-wake-response", kind: "host-recovery", instance: row.clientMessageId,
        state: "resolved", detail: "Delivered wake recovery cancelled by explicit operator control." }, new Date(sources.now()).toISOString());
      const fresh = readState(canonical);
      await seatTickMutation("writeState", () => writeState(canonical, { ...fresh, wakeResponse: undefined }));
      return;
    }
    if (!same()) return;
    const observe = async () => {
      const evidence = await sources.wakeResponse!(readState(canonical).wakeResponse ?? row, canonical);
      if (!same()) return evidence;
      if (evidence.providerFailure) {
        const outcome = await sources.seatTurnOutcome?.(row.conversationId);
        if (!same()) return evidence;
        if (!outcome?.auth || (readState(canonical).authRecoveredThrough ?? 0) >= outcome.auth.ts)
          return { ...evidence, wait: undefined };
      }
      return evidence;
    };
    const evidence = await observe();
    if (!same()) return;
    const persist = async (response: typeof row | undefined) => {
      if (!same()) return;
      const fresh = readState(canonical);
      await seatTickMutation("writeState", () => writeState(canonical, { ...fresh, wakeResponse: response }));
    };
    const card = (detail: string, resolved = false) => {
      responseDetail = resolved ? undefined : detail;
      return ensureCard(canonical, { ref: "seat-wake-response", kind: "host-recovery",
        instance: row.clientMessageId, state: resolved ? "resolved" : "open", detail }, new Date(sources.now()).toISOString());
    };
    if (evidence.answered) { card("The delivered wake received a model response.", true); await persist(undefined); return; }
    // Serialize agenda delivery until this obligation is reconciled. Its recent
    // progress cannot authorize a second input whose response would be lost.
    responseHeld = true;
    const progress = evidence.progressAt && Date.parse(evidence.progressAt) <= sources.now()
      && Date.parse(evidence.progressAt) > Date.parse(row.progressAt) ? evidence.progressAt : row.progressAt;
    if (progress !== row.progressAt || evidence.turnId && evidence.turnId !== row.turnId || evidence.generationId && evidence.generationId !== row.generationId
      || evidence.scan && JSON.stringify(evidence.scan) !== JSON.stringify(row.scan))
      await persist({ ...row, progressAt: progress, ...(evidence.turnId ? { turnId: evidence.turnId } : {}), ...(evidence.generationId ? { generationId: evidence.generationId } : {}),
        ...(evidence.scan ? { scan: evidence.scan } : {}) });
    if (phase === "landed" || !same() || sources.now() - Date.parse(progress) < row.boundMs) return;
    let detail = evidence.wait;
    const quota = readSeatQuotaObligation(canonical);
    if (quota && ["owed", "submitted"].includes(quota.state) && quota.seat.conversationId === row.conversationId
      && quota.seat.seatEpoch === row.seatEpoch) detail = `Provider capacity recovery holds the original request: ${quota.reason}; reset ${quota.resetsAt === null ? "unknown" : new Date(quota.resetsAt * 1000).toISOString()}.`;
    if (detail) { card(`Delivered wake response deadline expired. ${detail}`); return; }
    const activity = await sources.liveness({ conversationId: row.conversationId, stallAfterMs: row.boundMs, limit: 1 });
    if (!same()) return;
    const live = activity.find(item => item.conversationId === row.conversationId);
    if (live?.host?.state !== "gone" && (live?.activity?.state === "checking" || live?.permission || live?.question || Date.parse(live?.retryAt ?? "") > sources.now())) {
      card("Delivered wake response deadline is held for a foreground tool, recorded background task, permission, question or provider retry."); return;
    }
    if (!live || live.turnState === "busy" && live.host?.state !== "gone" || live.turnState === "unknown") {
      card("Delivered wake response deadline expired. The active host owns silence recovery; a tool, background or ownership wait keeps its fence."); return;
    }
    if (!active.path) { card("Delivered wake response deadline expired. Seat transcript path is unavailable; recovery ownership retained."); return; }
    if (row.action === "nudged") {
      card("Delivered wake remains unanswered after its recovery nudge. Recovery requires confirmed host cleanup or a terminal idle turn; the original request remains owed.");
      responseRecovery = async () => {
        const refreshed = await observe();
        if (!same()) return;
        if (refreshed.answered) { responseHeld = false; card("The delivered wake received a model response.", true); await persist(undefined); return; }
        if (refreshed.wait || refreshed.progressAt && Date.parse(refreshed.progressAt) > Date.parse(progress)) return;
        // Bound: one frozen response interval after the landed nudge, then
        // the next tick (at most 20 minutes at the default cadence). A terminal
        // idle owner uses existing rotation admission;
        // active turns and exclusive work owners keep their original fences.
        const observed = recoveryIdentity(row.conversationId);
        const settledHold = refreshed.terminal && live.turnState === "idle" && live.host?.state === "alive" ? async (): Promise<SeatCommandResult | null> => {
          const held = { status: 409, body: { code: "rotation_turn_unsettled", error: "unanswered nudge ownership changed" } };
          const evidence = await observe();
          if (!same() || !evidence.terminal || evidence.answered || evidence.wait
            || evidence.progressAt && Date.parse(evidence.progressAt) > Date.parse(progress)) return held;
          const hold = await automaticReplacementHold(row.conversationId, sources, row.boundMs);
          if (hold) return hold;
          const activity = (await sources.liveness({ conversationId: row.conversationId, stallAfterMs: row.boundMs, limit: 1 }))
            .find(item => item.conversationId === row.conversationId);
          return same() && observed !== null && recoveryIdentity(row.conversationId)?.identity === observed.identity
            && activity?.host?.state === "alive" && activity.turnState === "idle" && activity.activity?.state !== "checking"
            && !activity.permission && !activity.question && !(Date.parse(activity.retryAt ?? "") > sources.now()) ? null : held;
        } : undefined;
        await rotateLostSeat({ ...active, conversationId: row.conversationId }, wakeResponseRecoveryKey(row),
          "Delivered recovery nudge remained unanswered after its response deadline; its owner is terminal or lost.", () => {
            if (!same()) throw new DeliveryAdmissionRefusedError("seat-rotated");
          }, settledHold);
      };
      return;
    }
    responseRecovery = async () => {
      const refreshed = await observe();
      if (!same()) return;
      if (refreshed.answered) { responseHeld = false; card("The delivered wake received a model response.", true); await persist(undefined); return; }
      if (refreshed.wait || refreshed.progressAt && Date.parse(refreshed.progressAt) > Date.parse(progress)) {
        card(`Wake recovery held for fresh response evidence: ${refreshed.wait ?? "model or tool progress"}.`); return;
      }
      const admission = await admissionFor({ ...active, conversationId: row.conversationId });
      if (!same()) return;
      if (!admission) { card(`Delivered wake response deadline expired. ${admissionDetail ?? "Recovery ownership unavailable."}`); return; }
      // Write the frozen payload before I/O; an uncertain send reuses the
      // exact key and authorship after restart or a project display rename.
      const recovery = row.recovery ?? {
        text: "Continue the unanswered seat wake already delivered in this conversation. Use its existing results and retained request; report any capacity or ownership hold.",
        origin: delegatusMessageOrigin("seat-tick", canonical),
      };
      await persist({ ...readState(canonical).wakeResponse!, progressAt: progress, action: "nudging", recovery });
      if (!same()) return;
      card("Delivered wake response deadline expired. Recovering the existing seat with one durable nudge.");
      const guard: DeliveryAdmissionGuard = reconciled => {
        if (!same()) throw new DeliveryAdmissionRefusedError("seat-rotated");
        admission.guard(reconciled);
      };
      const outcome = await deliverWake({ conversationId: row.conversationId, path: active.path!, pid: null, images: [],
        clientMessageId: wakeResponseRecoveryKey(row), text: recovery.text,
        origin: recovery.origin, policy: "queue", admissionGuard: guard, recoveryAuthorityGuard: () => guard() });
      if (!same()) return;
      if (wakeReached(outcome)) await persist({ ...readState(canonical).wakeResponse!, progressAt: new Date(sources.now()).toISOString(), action: "nudged" });
      card(`Delivered wake recovery nudge: ${outcome.ok ? "delivered or retained under its original key" : "not confirmed; same key retained for reconciliation"}.`);
    };
  };
  await reconcileResponse("opening");
  if (sweep) await sweep.assertCurrent();
  // Quota retains the original send, while accounting for earlier deliveries
  // still proceeds below. An incremental verification is a visible hold.
  let quotaHeld = false;
  let quotaDiagnostic: string | null = null;
  let quotaReason: SeatQuotaWaitReason = "capacity";
  let quotaRefusal: SeatProviderRefusal | null = null;
  let quotaTurn: Extract<SeatWakeEvidence, { kind: "turn" }> | null = null;
  const quotaIncumbent = sources.recoverQuota ? sources.seatFor(canonical).active : null;
  try { quotaHeld = !!sources.recoverQuota && await sources.recoverQuota(canonical, quotaSeatRotation,
    (detail, reason) => { quotaDiagnostic = detail; quotaReason = reason; }, undefined, reconcileQuotaPendingRotation,
    evidence => { if (evidence.kind === "refused") quotaRefusal = evidence.refusal; else quotaTurn = evidence; }); }
  catch { quotaHeld = true; quotaReason = "evidence"; quotaDiagnostic = "control or capacity evidence unavailable; sends remain fenced"; }
  if (sweep) await sweep.assertCurrent();
  if (!quotaHeld && responseRecovery) {
    await responseRecovery();
    if (sweep) await sweep.assertCurrent();
  }

  /* Then, before anything else is READ, let alone decided: settle the wake
     this project left outstanding. It comes before the rest because both of
     its answers change what this check may conclude — a landing moves the event cursor
     the gather pages from and starts the hourly bound, and a rotation means
     taking the payload back out of the queue the row carried it across the
     rotation for. */
  const governorSeat = legatus ? sources.seatFor(canonical).active : null;
  if (governorSeat?.conversationId) {
    try { await sources.capacityGovernor?.(canonical, governorSeat.conversationId, governorSeat.seatEpoch); }
    catch (error) {
      assertSeatTickWork();
      console.error("[seat tick] capacity governor deferred", redactMonitorText(error instanceof Error ? error.message : "unknown error"));
    }
    if (sweep) await sweep.assertCurrent();
    await sources.reconcileOperatorLaunchAgenda?.(Math.min(policy.itemsPerWake, 32));
    if (sweep) await sweep.assertCurrent();
  }
  const opening = sources.now();
  const openingSeat = sources.seatFor(canonical).active ?? null;
  const openingInterval = wakeIntervalFor(canonical, opening, sources);
  /* Every attempt this check finds unresolved, for the one card the project
     carries for them; written once, after the send, from the final row. */
  const unresolved: UnresolvedAttempt[] = [];
  let openingRow = readState(canonical);
  const openingRecipient = openingSeat?.conversationId ? { conversationId: openingSeat.conversationId, seatEpoch: openingSeat.seatEpoch } : null;
  const creditOwed = openingRow.memoryProblemCreditOwed;
  if (memoryProblemsReady) {
    if (creditOwed) sources.memoryProblems?.(canonical, creditOwed.shown, creditOwed.recipient);
    sources.memoryProblems?.(canonical, openingRow.itemsShown ?? [], openingRecipient);
  } else if (enabled) {
    const shown = [...new Set([...(creditOwed?.shown ?? []), ...(openingRow.itemsShown ?? [])])].slice(-2_000);
    if (shown.length) {
      const owed = { shown, recipient: creditOwed?.recipient ?? openingRecipient };
      await seatTickMutation("writeState", () => writeState(canonical, { ...openingRow, memoryProblemCreditOwed: owed }));
      openingRow = readState(canonical);
    }
  }
  let opened = seatTickStateForEpoch(openingRow, openingSeat?.seatEpoch ?? null);
  if (memoryProblemsReady && sources.memoryProblems && opened.memoryProblemCreditOwed) {
    opened = { ...opened, memoryProblemCreditOwed: undefined };
    await seatTickMutation("writeState", () => writeState(canonical, opened));
  }
  const checkHost = enabled || !!opened.hostRecovery || !!opened.hostRecoveryAlarm || !!opened.outstandingWake;
  if (openingSeat?.conversationId && checkHost) {
    await reconcilePendingHostRotation();
    if (sweep) await sweep.assertCurrent();
    const reachability = await hostReachabilityFor({ ...openingSeat, conversationId: openingSeat.conversationId });
    if (sweep) await sweep.assertCurrent();
    openingReachability = { conversationId: openingSeat.conversationId, seatEpoch: openingSeat.seatEpoch, observation: reachability };
    if (!opened.unreachableSince && reachability.deadHost && reachability.current()) {
      const observedAt = new Date(sources.now()).toISOString();
      const fresh = seatTickStateForEpoch(readState(canonical), openingSeat.seatEpoch);
      opened = fresh.unreachableSince ? fresh : { ...fresh,
        unreachableSince: observedAt, unreachableBacklogSince: fresh.lastWakeAt ?? observedAt };
      await seatTickMutation("writeState", () => writeState(canonical, opened));
      opened = seatTickStateForEpoch(readState(canonical), openingSeat.seatEpoch);
    }
    if (reachability.deadHost && reachability.current() && !quotaHeld && !activeDrain()) {
      await reconcileHostRecoveryAlarm(openingSeat, reachability);
      await reviveSeveredSeat({ ...openingSeat, conversationId: openingSeat.conversationId }, reachability);
      opened = seatTickStateForEpoch(readState(canonical), openingSeat.seatEpoch);
    }
    // Later writes start from this row, so it carries what settlement stored.
    if (await settleHostLoss(openingSeat, reachability)) opened = seatTickStateForEpoch(readState(canonical), openingSeat.seatEpoch);
  } else if (!openingSeat?.conversationId && await settleHostLoss(null, null)) opened = seatTickStateForEpoch(readState(canonical), null);
  // Receipt settlement belongs to the original send even when host work is paused.
  if (openingSeat?.conversationId) {
    const current = () => {
      assertSeatTickWork();
      const active = sources.seatFor(canonical).active;
      return active?.conversationId === openingSeat.conversationId && active?.seatEpoch === openingSeat.seatEpoch;
    };
    try {
      await seatTickMutation("delivery.reconcile-unconfirmed", () =>
        reconcileSeatUnconfirmedDeliveries(sources.registry(), openingSeat.conversationId as `conversation_${string}`, current));
    } catch { /* An unreadable transcript or busy writer leaves the alarm standing for the next check. */ }
    if (sources.rotationRecord && rotatedCloseDue(canonical, sources.now())) {
      const rotationRecord = sources.rotationRecord;
      try {
        await seatTickMutation("delivery.close-rotated", () => {
          const registry = sources.registry();
          const seat = { project: openingSeat.project, conversationId: openingSeat.conversationId! };
          // Aliases resolve inside the one registry read that supplied them.
          const predecessors = registry.withConversationAliases(resolve => {
            const record = rotationRecord(resolve);
            return record ? rotationPredecessorsOf(seat, record) : null;
          });
          return closeRotatedPredecessorDeliveries(registry, seat.conversationId, predecessors, sources.now(), current);
        });
        rotatedCloseRanAt.set(canonical, sources.now());
      } catch { /* A busy writer or unreadable seat store retries at the next check. */ }
    }
  }
  if (checkHost) await reconcileHostRecoveryAlarm(openingSeat, openingReachability?.observation ?? null);
  opened = seatTickStateForEpoch(readState(canonical), openingSeat?.seatEpoch ?? null);
  /* Whether the project came into this check with anything its card could be
     describing — so a check that finds it all gone closes the card, and a
     project that never had one asks nothing of the board. The refusal run is
     read off the row BEFORE the epoch scoping, which drops it: a rotation is
     one of the things that ends the run, and the check that sees the rotation
     is the one that has to close the card the run left open. */
  const openedRun = !!openingRow.refusals;
  const openedStanding = !!(opened.outstandingWake || opened.retiredWakes?.length || openedRun);
  const openedRetired = new Set(opened.retiredWakes.map(entry => entry.wake.clientMessageId));
  /* Asked last on every path that ends the check, a hold included: the seat may
     stay busy or limited for days, and no wake is waiting behind the reads. */
  const askRetired = async () => {
    if (!openedRetired.size) return null;
    const asked = readState(canonical);
    return await seatTickBoundedSource("retired-wakes", () => reconcileRetiredWakes({ project: canonical, keys: openedRetired, state: asked,
      sources, appendRecord, writeState, unresolved, at: new Date(opening).toISOString(), now: opening,
      wakeIntervalMs: openingInterval }), null, RETIRED_WAKES_MS) ?? readState(canonical);
  };
  let settled = await reconcileOutstandingWake({
    project: canonical,
    state: opened,
    seat: openingSeat,
    sources,
    appendRecord,
    writeState,
    unresolved,
    deliver: (message, wake) => deliverWake({ ...message,
      admissionGuard: reconciled => { responseGuard(wake); retryAdmission?.guard(reconciled); },
      recoveryAuthorityGuard: () => { responseGuard(wake); retryAdmission?.authorityGuard(); } }),
    refreshWake: async (state, wake) => {
      if (wake.commit.urgentLegatus) {
        return seatAgendaAuthorized(canonical, wake.conversationId, wake.commit.itemsShown ?? [])
          ? { text: wake.text, commit: wake.commit } : null;
      }
      const limited = await inactiveSeatTickInput(canonical, state, policy, sources)
        ?? await gatherSeatTickDeployInput(canonical, state, policy, sources);
      let input = limited ?? await refreshSeatTickEvidence(await gatherSeatTickInput(canonical, state, policy, sources), sources);
      let issues: readonly ProposalIssue[] = [];
      input = withAgenda(input);
      if (needsWorkSources(seatTickDecision(input).verdict)) {
        issues = await (dependencies.proposalIssues ?? defaultProposalIssues)(canonical, sources);
        input = withAgenda(await refreshSeatTickEvidence(input, sources));
      }
      const verdict = seatTickDecision(input).verdict;
      if (!input.seat || input.seat.seatEpoch !== wake.seatEpoch || input.seat.conversationId !== wake.conversationId
        || (verdict.kind !== "wake" && verdict.kind !== "proactive")) return null;
      const { text, commit } = alarmPayload(input, verdict, issues, undefined, seatTickOrders(sources, input.project, input.seat.conversationId, input.state.ordersShown));
      return { text, commit };
    },
    mayDispatch: async wake => {
      if (quotaHeld) { admissionDetail = "seat quota recovery retains the original request"; return false; }
      if (successorLaunching()) { admissionDetail = SUCCESSOR_LAUNCH_HOLD; return false; }
      if (sources.wakeResponse && readState(canonical).wakeResponse && !wake.commit.urgentLegatus) {
        admissionDetail = "delivered wake response remains owed"; return false;
      }
      if ((opened.authIncident && opened.authIncident.recoveredThrough === undefined) || activeDrain()) {
        admissionDetail = activeDrain() ? "AUTO_UPDATE_DRAIN" : "seat-auth-failed";
        return false;
      }
      const seat = await seatInput(canonical, policy, sources);
      if (seat && !seatTurnProgressing(seat)) {
        const outcome = await sources.seatTurnOutcome?.(seat.conversationId) ?? null;
        if (outcome && openSeatAuthIncident(canonical, seat, outcome, opened.authRecoveredThrough)) {
          admissionDetail = "seat-auth-failed";
          return false;
        }
      }
      retryAdmission = seat?.conversationId ? await admissionFor({ ...seat, conversationId: seat.conversationId }) : null;
      return retryAdmission !== null;
    },
    admissionReason: () => admissionDetail,
    retryIntervalMs: policy.checkIntervalMs,
    settingsUpdatedAt: settingsUpdatedAtFor(canonical, sources),
    at: new Date(opening).toISOString(),
    now: opening,
    wakeIntervalMs: openingInterval,
  });

  await sources.acknowledgeAgenda?.(canonical, settled.itemsShown ?? []);
  if (sweep) await sweep.assertCurrent();

  const quotaCard = (open: boolean, detail: string, at: string) => {
    if (legatus) return;
    const state = readState(canonical);
    if (!open && state.quotaAlarmPending === false) return;
    // Record the obligation before the board write so an interruption or a
    // refused close can be reconciled on the next tick.
    const card = { ref: SEAT_QUOTA_CARD, kind: "host-recovery", state: open ? "open" : "resolved", detail } as const;
    if (!open && state.quotaAlarmPending === undefined
      && !standingSeatTickCard(loadTasksForList(statePath("tasks.json")), canonical, card)) {
      writeState(canonical, { ...state, quotaAlarmPending: false });
      return true;
    }
    if (!state.quotaAlarmPending) writeState(canonical, { ...state, quotaAlarmPending: true });
    const updated = ensureCard(canonical, card, at);
    if (open || !updated) return false;
    writeState(canonical, { ...readState(canonical), quotaAlarmPending: false });
    return true;
  };
  /* Legatus and the operator learn once that a refusal stopped the wakes, and
     once that the account answered or changed. A seat replaced in this check
     has not stopped. */
  const tellWakeStop = async () => {
    const active = sources.seatFor(canonical).active;
    if (!active?.conversationId || activeDrain()) return;
    try {
      const { wakeStop: stop } = readState(canonical);
      const now = sources.now();
      const refusal = quotaHeld && active.seatEpoch === quotaIncumbent?.seatEpoch ? quotaRefusal : null;
      await reconcileSeatWakeStop({ project: canonical, now, stop,
        refusal: refusal && seatWakeStopDue(refusal, quotaReason, now) ? refusal : null,
        resumed: !quotaHeld && !!stop && !!quotaTurn && seatWakesAnswered(stop, quotaTurn),
        save: stop => seatTickMutation("seat wake stop", () => writeState(canonical, { ...readState(canonical), wakeStop: stop })),
        telegram: dependencies.seatAuth?.telegram });
    } catch (error) {
      assertSeatTickWork();
      console.error("[seat wakes] notice deferred", error instanceof Error ? error.name : "unknown");
    }
  };
  if (quotaHeld) {
    const quota = readSeatQuotaObligation(canonical);
    const active = sources.seatFor(canonical).active;
    const replaced = quotaIncumbent && active?.path && active.seatEpoch !== quotaIncumbent.seatEpoch;
    const owed = (quota?.state === "owed" || quota?.state === "submitted") && quota.seat.seatEpoch === active?.seatEpoch;
    const detail = replaced ? "Seat changed during quota recovery. Pending input follows the normal seat handoff."
      : [SEAT_QUOTA_WAIT, quotaDiagnostic ?? (owed ? quota.reason : "Capacity or control evidence pending."),
        owed ? `The unanswered request is retained. Provider reset ${quota.resetsAt ? new Date(quota.resetsAt * 1000).toISOString() : "unknown"}.` : null].filter(Boolean).join(" ");
    const at = new Date(sources.now()).toISOString();
    await seatTickMutation("quota card", () => quotaCard(!replaced, detail, at));
    if (legatus) await seatTickMutation("quota alarm", () => {
      const state = readState(canonical);
      const current = sources.seatFor(canonical).active;
      if (current?.seatEpoch !== active?.seatEpoch) return;
      const quotaAlarm = !replaced && active?.conversationId ? { seatEpoch: active.seatEpoch, reason: quotaReason } : undefined;
      if (state.quotaAlarm?.seatEpoch !== quotaAlarm?.seatEpoch || state.quotaAlarm?.reason !== quotaAlarm?.reason) {
        writeState(canonical, { ...state, quotaAlarm, lastCheckAt: at });
      }
    });
    const record: SeatTickRunRecord = { schemaVersion: 1, at, project: canonical,
      seatEpoch: active?.seatEpoch ?? null, verdict: "refused", reasons: [], items: 0,
      deferred: 0, eventsThrough: settled.eventsThrough ?? 0, delivery: null, detail };
    await tellWakeStop();
    await askRetired();
    appendRecord(record); return record;
  }
  if (settled.wakeStop) {
    await tellWakeStop();
    settled = { ...settled, wakeStop: readState(canonical).wakeStop };
  }
  if (sources.recoverQuota && !legatus && readState(canonical).quotaAlarmPending !== false) {
    await seatTickMutation("quota card", () => quotaCard(false, "", new Date(sources.now()).toISOString()));
    settled = { ...settled, quotaAlarmPending: readState(canonical).quotaAlarmPending };
  }
  if (sources.recoverQuota && legatus && readState(canonical).quotaAlarm) {
    await seatTickMutation("quota alarm", () => writeState(canonical, { ...readState(canonical), quotaAlarm: undefined }));
    settled = { ...settled, quotaAlarm: undefined };
  }

  // A queued delivery can land after the opening response check. Observe its
  // answer before preparing another ordinary wake, or admission will refuse
  // that wake and leave a second outstanding dispatch. Recovery still goes
  // through the opening quota and control checks on the next pass.
  if (sources.wakeResponse && !opened.wakeResponse && settled.wakeResponse) {
    await reconcileResponse("landed");
    settled = readState(canonical);
  }
  let incomingRecoveryRecord: SeatHostRecovery | undefined;
  // Keep the host-only attempt and its backoff when a reaped host cannot yet
  // be resumed. Original delivery receipts keep their own settlement fences.
  const activeForRecovery = sources.seatFor(canonical).active;
  const missingRetirement = openingReachability?.observation.retirementUnverified
    && openingReachability.conversationId === activeForRecovery?.conversationId
    && openingReachability.seatEpoch === activeForRecovery?.seatEpoch ? openingReachability.observation.detail : null;
  const failedDeliveryRecovery = !checkHost ? null : missingRetirement ?? (orphanRevivalOwnsTick && openingReachability && recoveryDetail
    ? recoveryDetail : await recoverFailedSeatDeliveries({ project: canonical, sources,
    read: () => readState(canonical), persist: async record => {
      await persistRecovery(record); incomingRecoveryRecord = record;
    }, tell: tellRecovery,
    deliver: deliverWake, ports: dependencies.seatRecovery ?? {},
    rotate: (target, detail, guard) => rotateLostSeat(target, null, detail, guard) }));
  if (failedDeliveryRecovery) {
    const record: SeatTickRunRecord = { schemaVersion: 1, at: new Date(sources.now()).toISOString(), project: canonical,
      seatEpoch: sources.seatFor(canonical).active?.seatEpoch ?? null, verdict: "refused", reasons: [], items: 0,
      deferred: 0, eventsThrough: 0, delivery: null, detail: failedDeliveryRecovery };
    await askRetired();
    appendRecord(record); return record;
  }

  // Recovery owns this field. Preserve the reconciled wake and avoid another
  // legacy-state import after accounting has retired a predecessor's attempt.
  if (incomingRecoveryRecord) settled = { ...settled, hostRecovery: incomingRecoveryRecord };

  await yieldToRuntime();
  const priorityInput = enabledSeat(canonical, sources) ? await gatherSeatTickDeployInput(canonical, settled, policy, sources) : null;
  const maintenanceDetails: string[] = [];
  const upkeep = ["curation", "release", "maintenance"] as const;
  if (!priorityInput) for (const name of upkeep) {
    const controller = dependencies[name];
    if (!controller) continue;
    if (sweep) {
      await sweep.assertCurrent();
      // Preparation or an earlier controller may have outlived the switch.
      // Take the inactive slot before doing any more upkeep.
      if (!inactiveAdmitted && !enabledSeat(canonical, sources)) {
        if (!sweep.inactive()) return null;
        inactiveAdmitted = true;
      }
    }
    try {
      const detail = await controller.reconcile(canonical, name === "maintenance" ? dependencies.trafficGuard() : undefined);
      if (detail) maintenanceDetails.push(detail);
    } catch (error) { maintenanceDetails.push(`${name} reconcile: ${redactMonitorText(error instanceof Error ? error.message : "failed")}`); }
  }
  if (sweep) await sweep.assertCurrent();
  // Notices and upkeep above write this row too. The inactive path gathers
  // nothing that would carry their revision, and its own write needs it.
  if (!priorityInput && !enabledSeat(canonical, sources)) settled = seatTickStateAtRevision(settled, readState(canonical));
  const inactive = priorityInput ? null : await inactiveSeatTickInput(canonical, settled, policy, sources);
  if (inactive && !inactiveAdmitted && sweep && !sweep.inactive()) return null;
  const gathered = priorityInput ?? inactive ?? await gatherSeatTickInput(canonical, settled, policy, sources);
  await yieldToRuntime();
  if (sweep) await sweep.assertCurrent();
  if (inactive) assertSeatTickInputCurrent(inactive, sources);
  /* The gather's own row, not the one it was handed: a first check seals the
     event cursor at the journal head while reading it, and re-deriving the row
     from `settled` here would drop the seal and read the whole journal as
     unread again at the next check. */
  let input = priorityInput ?? inactive ?? await refreshSeatTickEvidence(gathered, sources);
  input = { ...input, state: seatTickStateForEpoch(input.state, input.seat?.seatEpoch ?? null) };
  if (sweep && !inactive && !priorityInput) await sweep.assertCurrent();
  // Outcomes are visible even when the seat needs no wake or operator answer.
  if (!legatus && !priorityInput && !inactive) await sources.recordRuleReports?.(input.project, new Date(input.now).toISOString());
  if (sweep) {
    await sweep.assertCurrent();
    assertSeatTickInputCurrent(input, sources);
  }
  const authDetail = inactive && !input.state.authIncident && !input.state.authNoticesOwed?.length
    && !input.state.authTelegramOwed?.length && !input.state.authCardsOwed?.length ? null : await recoverSeatAuthentication(input, sources, readState, writeState, ensureCard, dependencies.seatAuth ?? {});
  /* The operator has the sign-in notice; Legatus learns here that the incident
     stopped the wakes, and that it ended. */
  const authRefusal = seatAuthRefusal(input.state.authIncident);
  if ((authRefusal || input.state.authWakeStop) && !activeDrain()) {
    try {
      await reconcileSeatWakeStop({ project: canonical, now: sources.now(), stop: input.state.authWakeStop, refusal: authRefusal, resumed: !authRefusal,
        save: async stop => {
          input = { ...input, state: { ...input.state, authWakeStop: stop } };
          await seatTickMutation("seat sign-in stop", () => writeState(canonical, input.state));
          // The write advanced the row's revision; later writes start from it.
          input = { ...input, state: readState(canonical) };
        } });
    } catch (error) {
      assertSeatTickWork();
      console.error("[seat wakes] sign-in notice deferred", error instanceof Error ? error.name : "unknown");
    }
  }
  const autoRotateDetail = priorityInput ? null : await runSeatAutoRotation(input, sources, readState, writeState, ensureCard, deliverWake, dependencies.seatAutoRotation ?? {});
  input = withAgenda(input);
  const agendaDecision = seatTickDecision(input);
  if (responseHeld && !(agendaDecision.verdict.kind === "wake" && agendaDecision.verdict.urgentLegatus)) {
    const fresh = readState(canonical);
    const record: SeatTickRunRecord = { schemaVersion: 1, at: new Date(sources.now()).toISOString(), project: canonical,
      seatEpoch: sources.seatFor(canonical).active?.seatEpoch ?? null, verdict: "refused", reasons: [], items: 0,
      deferred: 0, eventsThrough: fresh.eventsThrough ?? 0, delivery: null,
      detail: [responseDetail ?? "Delivered wake remains unanswered. Ordinary agenda sends remain fenced.", authDetail, autoRotateDetail].filter(Boolean).join("; ") };
    await askRetired();
    appendRecord(record); return record;
  }
  let proposalIssues: readonly ProposalIssue[] = [];
  if (needsWorkSources(seatTickDecision(input).verdict)) {
    proposalIssues = await (dependencies.proposalIssues ?? defaultProposalIssues)(input.project, sources);
    input = withAgenda(await refreshSeatTickEvidence(input, sources));
  }
  if (priorityInput) {
    const refreshed = await gatherSeatTickDeployInput(canonical, input.state, policy, sources, input.reports ?? null);
    if (!refreshed) throw new SeatTickEvidenceRefreshCanceledError(input.state.pullRequestGap);
    input = withAgenda(refreshed);
  }
  if (sweep) await sweep.assertCurrent();
  if (sweep || inactive) assertSeatTickInputCurrent(input, sources);
  const at = new Date(input.now).toISOString();
  const mcpHealth = input.seat && (!inactive || agendaDecision.verdict.kind === "wake") ? mcpHealthFor(input.seat, input.now) : null;
  if (input.seat && mcpHealth && (mcpHealth.status !== "untracked" || mcpHealth.transport === "http")) {
    try {
      ensureCard(input.project, {
        ref: "seat-viewer-mcp-unavailable", kind: "mcp-unavailable",
        detail: mcpHealth.status === "dead"
          ? `${mcpHealth.detail}; ${admissionDetail ?? "host recovery will be checked"}; next check ${new Date(input.now + policy.checkIntervalMs).toISOString()}. Check the seat conversation; rotate the seat if recovery remains unavailable.`
          : mcpHealth.detail,
        state: mcpHealth.status === "dead" ? "open" : "resolved",
        instance: String(input.seat.seatEpoch),
      }, new Date(input.now).toISOString());
    } catch (error) {
      console.error("[seat tick] MCP health card write failed", error instanceof Error ? error.name : "unknown");
    }
  }
  /* Every settled deploy gets its board snapshot before anything is decided
     or sent (docs/design/orchestrator-reports.md §3.8), so a deploy first seen
     by the check that announces it already has one when the seat reports. It
     reads the runtime's ledger, not the seat's record, so the operator's
     deploys and one started before a rotation get one too. A failure costs
     the task list of one report, never the check. */
  try {
    if (!legatus && !inactive) sources.recordDeploySnapshots?.(input.project);
  } catch (error) {
    console.error("[seat tick] deploy snapshot failed", error instanceof Error ? error.name : "unknown");
  }
  assertSeatTickWork();
  const decision = seatTickDecision(input);

  /* An expiry that passed is already reflected in everything above — the
     reading applies it wherever the record is read — so this write changes no
     behaviour. What it changes is the RECORD: a row that still says "off"
     beside a tick that is ticking is the kind of disagreement someone reads
     off the board at the worst possible moment. */
  if (input.settings.autonomy?.endReason === "expired") {
    try { assertSeatTickWork(); expireSeatAutonomy(input.project, input.now); }
    catch (error) { console.error("[seat tick] autonomy expiry could not be persisted", error instanceof Error ? error.name : "unknown"); }
  }
  if (input.settings.lapsed) {
    try {
      if (dependencies.writeSettings) dependencies.writeSettings(input.project, seatTickSettingsAfterLapse(input.project, input.settings));
      else { assertSeatTickWork(); expireSeatSchedule(input.project, input.now, SEAT_TICK_WAKE_INTERVAL_MS); }
    } catch (error) {
      console.error("[seat tick] lapsed settings could not be persisted", error instanceof Error ? error.name : "unknown");
    }
  }

  // An unobserved board cannot clear an earlier stall observation.
  let state = inactive ? { ...decision.state, stalledSeen: input.state.stalledSeen } : decision.state;
  if (priorityInput && decision.verdict.kind === "wake") {
    // A deploy-only observation has not established that older stalls cleared.
    delete decision.verdict.activeStallTokens;
  }
  for (const card of decision.cards) {
    let carded = false;
    try {
      carded = ensureCard(input.project, card, at);
    } catch (error) {
      console.error("[seat tick] card write failed", error instanceof Error ? error.name : "unknown");
    }
    /* The outage is remembered as reported only once the report EXISTS (#1298).
       The decision names the row to write and the board write is what earns it:
       a write that threw, or that the board refused, leaves the row unreported,
       so the next check raises the same card again instead of the tick sitting
       on a memory of having told an operator who was never told. A write that
       succeeded — or replayed this outage's own receipt — is the telling. */
    if (carded && card.kind === "source-unreadable") {
      if (card.ref === seatTickSourceGapRef("pull-requests") && decision.reportedSourceGap) state = { ...state, pullRequestGap: decision.reportedSourceGap };
      if (card.ref === seatTickSourceGapRef("children") && decision.reportedChildrenGap) state = { ...state, childrenGap: decision.reportedChildrenGap };
    }
  }

  let delivery: SeatTickRunRecord["delivery"] = null;
  /* Why this check sent nothing, when what stopped it was a fence rather than
     a quiet board (#1746). A mute tick and a quiet one wrote the same line
     before this. */
  let fenceDetail: string | null = null;
  /* Why a wake this check DID dispatch reached nobody (#1771). A layer that
     refuses a send answers with its reason, and the controller used to throw
     that reason away: the journal line said "failed", the card said the
     attempt was unresolved, and nothing anywhere said what had refused it or
     why. A refusal an operator cannot read is a refusal nobody acts on. */
  let sendDetail: string | null = null;
  let verdict = decision.verdict;

  if ((verdict.kind === "wake" || verdict.kind === "proactive") && input.seat) {
    /* The note is shown in full only when this seat's last landed wake did not
       already carry this exact text (#2030). The row is the epoch-scoped one,
       so a successor's first wake still carries it. */
    const orders = seatTickOrders(sources, input.project, input.seat.conversationId, state.ordersShown);
    const clientMessageId = wakeClientMessageId(input.project, input.seat.seatEpoch, verdict, {
      fingerprint: state.autoRotation?.wakeRefusal
        ? crypto.createHash("sha256").update(JSON.stringify([input.changeFingerprint, state.autoRotation.wakeRefusal])).digest("hex")
        : input.changeFingerprint,
      lastWakeAt: input.state.lastWakeAt,
      releasedWake: input.state.releasedWake ?? null,
      /* The same row the message below reads its prompt from, read once: the
         identity and the text have to move together or they are exactly the
         disagreement this key exists to prevent. */
      operatorInstructions: input.settings.reason,
      instructionLines: input.settings.instructionLines,
      instructionReview: input.instructionReview,
      orders: orders?.lines,
      monitorPrompt: input.settings.monitorPrompt,
    });
    state = { ...state, wakeDecidedSince: state.wakeDecidedSince ?? state.outstandingWake?.preparedAt ?? at };
    const payloadVerdict = verdict;
    const { text, commit, renderedVerdict } = withViewerOperation("seat-tick.payload", () => alarmPayload({ ...input, state }, payloadVerdict, proposalIssues, new Date(gathered.now).toISOString(), orders));
    verdict = renderedVerdict;

    /* The prompt above came off the settings row this check read, not out of
       anything the controller carries between checks or between seats: the row
       is the project's, so an instruction a seat left for its own monitor is
       still on the next check's wake, and still on the wake the successor gets
       after a rotation retires the seat that wrote it. (#1280)

       The seat epoch is re-read here, one step before the send, for the same
       reason the retirement sweep re-checks: a rotation that landed while this
       check was gathering must not have its predecessor woken. */
    const current = sources.seatFor(input.project).active;
    const rotated = !current
      || current.seatEpoch !== input.seat.seatEpoch
      || current.conversationId !== input.seat.conversationId;
    /* A prepared wake retains its original key until settlement. Once admitted
       to transport its payload is frozen; only a returned refusal with proven
       absence permits rebuilding that alarm from current sources.

       What may withhold this project's next wake is one bounded fence, read
       here and by every surface that reports it (#1746): the outstanding
       attempt, or a retired one addressed to the conversation about to be
       woken — a seat re-designated BACK onto it makes the duplicate real again
       (#1594) — and in both cases only while the attempt is inside its age
       bound. Past the bound the opening reconcile has already retired it, and
       a fence nothing can ever settle is not a reason to leave a seat unwoken
       for a second day. */
    const fence = seatTickWakeFence(state, { conversationId: input.seat.conversationId }, input.now, input.settings.wakeIntervalMs);
    const withheld = fence !== null;
    /* The cursor then moves past everything this check READ, not only what
       the message listed: the terminal events are the ones carried, and the
       routine progress between them is what the seat is deliberately not
       told about one line at a time. Anything the page bound left behind
       keeps its place and is offered again. Terminal children are recorded
       only as far as the wake names them (#1465). */

    /* The refusal circuit: attempts released one after another on the same
       permanent refusal. A seat that cannot take a wake is not sent another
       until something that could change that has happened. */
    const refusals = seatTickActiveRefusalRun(state, refusalBasis(input.seat.seatEpoch, state, input.settings.updatedAt));
    // A gone seat starts its replacement host and MCP through delivery.
    // The prepared wake keeps its key until the holder proves its outcome.
    if (rotated) {
      if (sweep) throw new StateSnapshotChangedError();
      delivery = { clientMessageId, outcome: "seat-rotated" };
    } else if (successorLaunching()) {
      // The same check may have launched it: auto-rotation runs above.
      delivery = { clientMessageId, outcome: "successor-pending" };
      fenceDetail = SUCCESSOR_LAUNCH_HOLD;
    } else if (activeDrain()) {
      // Proposal preparation may have awaited the forge while admission closed.
      // No attempt has entered transport; leave its work for the release tick.
      delivery = { clientMessageId, outcome: "update-held" };
      fenceDetail = "new seat work is held for the automatic update";
    } else if (state.authIncident && state.authIncident.recoveredThrough === undefined && (state.authIncident.rotation.state !== "rotated"
      || state.authIncident.seatEpoch !== input.seat?.seatEpoch)) {
      delivery = { clientMessageId, outcome: "seat-auth-failed" };
      fenceDetail = authDetail;
    } else if (mcpHealth?.status === "dead" && !await admissionFor(input.seat)) {
      delivery = { clientMessageId, outcome: "seat-mcp-unavailable" };
      fenceDetail = `${mcpHealth.detail}; rotate the seat`;
    } else if (withheld) {
      delivery = { clientMessageId, outcome: "deferred-outstanding" };
      fenceDetail = seatTickFenceSentence(fence!);
    } else if (seatTickRefusalCircuitOpen(refusals)) {
      delivery = { clientMessageId, outcome: "refusal-circuit" };
      fenceDetail = seatTickRefusalCircuitSentence(refusals!);
    } else if (commit) {
      const urgent = commit.urgentLegatus;
      const sender = urgent && currentLegatusSeat(urgent.conversationId);
      if (urgent && sender) urgent.senderEpoch = sender.seatEpoch;
      const responseStart = await sources.wakeResponseStart?.(input.seat.conversationId);
      if (sweep) assertSeatTickInputCurrent(input, sources);
      const wake = {
        clientMessageId, conversationId: input.seat.conversationId, seatEpoch: input.seat.seatEpoch,
        operationId: null, commit, text, preparedAt: at, ...(responseStart ? { responseStart } : {}),
      };
      const accounting = state.accounting ? tickAccounting(state.accounting.filename, input.project) : null;
      /* One prepared attempt per project, whichever store holds the row. The
         accounting's own admission is the fence in production; a row with no
         accounting beside it answers the same question here, because an age
         bound that overwrote an attempt still in a holder's queue would put
         the second wake in flight that the bound was never meant to license
         (#1746). */
      const prepared = accounting ? await seatTickMutation("prepare", () => accounting.prepare(state, wake)) : !state.outstandingWake;
      if (!prepared) {
        /* A refusal moves no revision, so this check's own state — its gap run,
           its stall memory, its sealed cursor — is still the row's to write.
           Only a row another controller moved underneath is taken as it now
           stands. A prepare the accounting refused for want of a finished
           migration is named as such (#1465): the children gap beside it
           carries the same condition to the board, and the journal must not
           read as a wake merely waiting behind another. */
        const fresh = accounting ? accounting.readState() : state;
        if (fresh.accounting?.revision !== state.accounting?.revision) {
          state = fresh;
          sweep?.cut();
        }
        delivery = { clientMessageId, outcome: fresh.accounting?.gap ? "accounting-blocked" : "deferred-outstanding" };
        /* A prepare refused for want of an attempt slot is the fence too, and
           it is named the same way rather than left as a bare deferral: either
           another controller's attempt, arrived between this check's read and
           its write, or this row's own attempt, which the opening reconcile
           reached the age bound of and still declined to retire. */
        const raced = fresh.accounting?.gap
          ? null
          : seatTickReportedFence(fresh, { conversationId: input.seat.conversationId }, input.now, input.settings.wakeIntervalMs);
        if (raced) fenceDetail = seatTickFenceSentence(raced);
      } else {
        state = accounting ? accounting.readState() : { ...state, outstandingWake: wake };
        if (!accounting) await seatTickMutation("writeState", () => writeState(input.project, state));
        // Preparation is durable before transport, and seat authority is re-read afterward.
        const authority = sources.seatFor(input.project).active;
        const launching = successorLaunching();
        if (launching || !authority || authority.seatEpoch !== wake.seatEpoch || authority.conversationId !== wake.conversationId) {
          delivery = { clientMessageId, outcome: launching ? "successor-pending" : "seat-rotated" };
          if (launching) fenceDetail = SUCCESSOR_LAUNCH_HOLD;
          // This invocation has not entered transport, so non-delivery is proven.
          if (accounting) {
            await seatTickMutation("cancelUndispatched", () => accounting.cancelUndispatched(wake));
            state = accounting.readState();
          } else state = { ...state, outstandingWake: null };
          if (!launching) sweep?.cut();
        } else {
          const token = accounting ? await seatTickMutation("dispatch.begin", () => accounting.beginDispatch(wake, new Date(sources.now() + (seatTickWorkRemainingMs() ?? policy.checkIntervalMs / 4)).toISOString())) : null;
          if (accounting) state = accounting.readState();
          let outcome: DeliveryOutcome | null = null;
          try {
            if (accounting && !token) throw new Error("wake dispatch already claimed");
            const admission = await admissionFor(input.seat);
            if (!admission) throw new DeliveryAdmissionRefusedError("seat-mcp-unavailable");
            /* The executor chooses native context on a supported running host,
               or a normal wake when idle, under this one durable key. */
            const message = { pid: null, path: authority.path ?? input.seat.path ?? "", conversationId: authority.conversationId,
              clientMessageId, text, images: [], ...wakeDeliveryPolicy(input.project, commit),
              admissionGuard: (reconciled: Parameters<DeliveryAdmissionGuard>[0]) => { responseGuard(wake); admission.guard(reconciled); },
              recoveryAuthorityGuard: () => { responseGuard(wake); admission.authorityGuard(); } };
            outcome = token ? await dispatchCall.run({ clientMessageId, token }, () => deliverWake(message)) : await deliverWake(message);
            delivery = { clientMessageId, outcome: deliveryOutcomeLabel(outcome) };
            sendDetail = sendRefusalDetail(outcome);
            if (outcome && !outcome.ok && (outcome.code === LEGATUS_ACCESS_CHANGED || outcome.error === LEGATUS_ACCESS_CHANGED)
              && wake.commit.urgentLegatus) await refuseTickLegatusAgenda(wake.conversationId, clientMessageId);
          } catch (error) {
            if (error instanceof DeliveryAdmissionRefusedError) {
              outcome = { ok: false, outcome: "failed", status: 409, code: error.code, error: error.message, admission: "refused" };
              delivery = { clientMessageId, outcome: error.code };
              if (error.code === LEGATUS_ACCESS_CHANGED && wake.commit.urgentLegatus)
                await refuseTickLegatusAgenda(wake.conversationId, clientMessageId);
            } else delivery = { clientMessageId, outcome: "unreturned" };
            // Missing receipts do not authorize forgetting a prepared attempt.
            sendDetail = `the transport call for the wake did not return: ${redactBounded(error instanceof Error ? error.message : "unknown error", REASON_LIMIT)}`;
          }
          if (accounting && token) {
            state = accounting.readState();
            if (outcome && state.outstandingWake?.dispatch?.token === token && state.outstandingWake.dispatch.state === "active") {
              const returnedOutcome = outcome;
              await seatTickMutation("dispatch.return", () => accounting.returnedDispatch(clientMessageId, token,
                !returnedOutcome.ok && !returnedOutcome.operationId && returnedOutcome.actuation !== "started" && returnedOutcome.resend !== "verify-first", returnedOutcome.operationId));
            }
            state = accounting.readState();
          }
          const ownsDispatch = !accounting || (state.outstandingWake?.clientMessageId === clientMessageId && state.outstandingWake.dispatch?.token === token);
          if (ownsDispatch && outcome && wakeReached(outcome)) {
            // Task-page cadence starts when delivery is confirmed, not when
            // this check assembled its snapshot. The transport has no arrival
            // timestamp here, so sample the clock only after its success.
            const reachedAt = sources.now();
            const landed = seatTickWakeCommit(state, commit, reachedAt, new Date(reachedAt).toISOString());
            if (accounting) {
              await seatTickMutation("settle", () => accounting.settle(clientMessageId, landed, "landed", null, state.outstandingWake ?? undefined));
              state = accounting.readState();
            } else state = landed;
          } else if (ownsDispatch) {
            if (outcome?.operationId && state.outstandingWake) {
              state = { ...state, outstandingWake: { ...state.outstandingWake, operationId: outcome.operationId } };
              if (accounting) { await seatTickMutation("writeState", () => accounting.writeState(state)); state = accounting.readState(); }
              else await seatTickMutation("writeState", () => writeState(input.project, state));
            }
            /* The record is asked for what became of the send, whatever the
               transport answered: a refusal's shape proves nothing about which
               transport refused or what it had reserved first. No re-dispatch
               follows a send inside the same check; the next check's opening
               reconcile is where a same-key recovery may happen (#1465). */
            state = await reconcileOutstandingWake({ project: input.project, state,
              seat: sources.seatFor(input.project).active ?? null, sources, appendRecord, writeState, unresolved, at, now: input.now,
              wakeIntervalMs: input.settings.wakeIntervalMs, retryIntervalMs: policy.checkIntervalMs, attemptReason: sendDetail });
          }
        }
      }
    }
  }

  await seatTickMutation("writeState", () => writeState(input.project, state));
  state = await askRetired() ?? state;
  const alarm = seatTickDeliveryAlarm(state, input.now);
  const blockerCard = standingWakeCard(state,
    seatTickActiveRefusalRun(state, input.seat ? refusalBasis(input.seat.seatEpoch, state, input.settings.updatedAt) : null),
    unresolved, openedStanding, openedRun);
  const standing = alarm ? { ref: SEAT_TICK_WAKE_UNRESOLVED_REF, kind: "wake-unresolved" as const, state: "open" as const,
    attempt: alarm.clientMessageId ?? undefined, instance: alarm.clientMessageId ?? alarm.since,
    detail: [alarm.detail, blockerCard?.detail].filter(Boolean).join("; ") } : blockerCard;
  if (standing) {
    try {
      ensureCard(input.project, standing, at);
    } catch (error) {
      console.error("[seat tick] card write failed", error instanceof Error ? error.name : "unknown");
    }
  }
  for (const name of upkeep) {
    const controller = dependencies[name];
    if (!controller) continue;
    if (sweep) await sweep.assertCurrent();
    try {
      const detail = (name === "release" || !activeDrain())
        && await controller.launchIfDue(name === "maintenance" ? { ...input, sweepIsCurrent: dependencies.trafficGuard() } : input);
      if (detail) maintenanceDetails.push(detail);
    } catch (error) { maintenanceDetails.push(`${name} launch: ${redactMonitorText(error instanceof Error ? error.message : "failed")}`); }
  }
  const record: SeatTickRunRecord = {
    schemaVersion: 1,
    at,
    project: input.project,
    seatEpoch: input.seat?.seatEpoch ?? null,
    verdict: verdict.kind,
    reasons: verdict.kind === "wake" ? verdict.reasons.map((reason) => reason.kind) : [],
    items: verdict.kind === "wake" ? verdict.items.length : 0,
    deferred: verdict.kind === "wake" ? verdict.deferred : 0,
    eventsThrough: state.eventsThrough ?? 0,
    delivery,
    detail: [alarm?.detail, rollbackDetail, authDetail, autoRotateDetail, recoveryDetail, admissionDetail, verdictDetail(verdict), fenceDetail, sendDetail, ...maintenanceDetails, seatTickSkippedSources(), seatTickIntervalNote()].filter((part): part is string => !!part).join("; ") || null,
  };
  appendRecord(record);
  return record;
}

/**
 * BOUND THE PROVISIONAL WINDOW WITH THE DRIVER THAT ALREADY EXISTS (#1757).
 *
 * A seat activated on a durably accepted spawn is provisional until the Viewer
 * can resolve its conversation. The routes reconcile that window whenever one
 * is called, and if nobody calls one the project keeps a seat nothing can read
 * — the board still showing its composer — for as long as that lasts. The
 * incident's operator waited a morning.
 *
 * This tick is the in-process clock the release that owns traffic already runs,
 * its project set is built from the active seats, and it comes round on its own
 * every few minutes. So the same reconciliation runs here, unchanged in
 * substance: readable outranks the receipt, only a terminally failed launch
 * rolls a seat back, and an unsettled launch is left exactly where it is.
 *
 * It RECONCILES ONLY. It starts nothing, sends nothing, and waits on no launch.
 * A reconciliation that throws is logged and the check goes on — a repair that
 * could not run must not cost the project its check.
 *
 * Import the seat command lazily to keep the spawn route out of the tick's static imports.
 */
async function reconcileProvisionalSeat(
  project: string,
  dependencies: SeatTickControllerDependencies,
): Promise<string | null> {
  try {
    const reconcile = dependencies.reconcileSeat ?? (async (target: string) => {
      const { reconcileSeatLaunches } = await import("@/lib/orchestrator/seatCommand");
      return reconcileSeatLaunches(target);
    });
    const rolledBack = await reconcile(project);
    if (!rolledBack) return null;
    const restored = rolledBack.restored;
    return `the seat this check opened on was stillborn and has been rolled back: ${redactMonitorText(rolledBack.terminalized.seat.intent.error ?? "no reason was recorded")}; ${restored?.conversationId
      ? `the project is designated on ${restored.conversationId} again at epoch ${restored.seatEpoch}`
      : "the project is left undesignated, which is what create_orchestrator answers"}`;
  } catch (error) {
    console.error("[seat tick] the seat launches could not be reconciled", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

/** The project's wake interval as it stands, for the bound on an attempt
    (#1465): the settings row, expiry applied, and the default when the row
    cannot be read — the same interval the decision applies to every wake. */
/** When the project's tick settings were last written, or null when they
    never were or cannot be read. */
function settingsUpdatedAtFor(project: string, sources: SeatTickSources): string | null {
  try {
    return sources.settings(project).updatedAt ?? null;
  } catch {
    return null;
  }
}

function refusalBasis(seatEpoch: number, state: SeatTickProjectState, settingsUpdatedAt: string | null): SeatTickRefusalBasis {
  return { seatEpoch, lastWakeAt: state.lastWakeAt, settingsUpdatedAt };
}

/**
 * The one card this check leaves for the project's unresolved wakes, or null
 * when it has nothing to say.
 *
 * The attempt that holds the project's wakes back comes first, so nothing —
 * a retired attempt, a released one — ever stands in front of it (#1594); a
 * standing refusal run rides along, because it is the one thing only an
 * operator can end. Then the run on its own, then the newest attempt. With
 * nothing unresolved and no run, a project that came into the check with
 * something standing has its card closed: a wake landed, or every attempt was
 * released.
 */
function standingWakeCard(state: SeatTickProjectState, run: SeatTickRefusalRun | null, unresolved: readonly UnresolvedAttempt[], openedStanding: boolean, openedRun: boolean): SeatTickCard | null {
  const ref = SEAT_TICK_WAKE_UNRESOLVED_REF;
  const newest = [...unresolved].sort((left, right) => Number(right.fencing) - Number(left.fencing)
    || Date.parse(right.preparedAt) - Date.parse(left.preparedAt))[0];
  if (newest?.fencing) {
    const detail = run ? `${newest.detail}. ${seatTickRefusalCardDetail(run)}` : newest.detail;
    return { ref, kind: "wake-unresolved", state: "open", attempt: newest.key, instance: newest.key, detail };
  }
  if (run) return { ref, kind: "wake-unresolved", state: "open", attempt: run.clientMessageId, instance: run.clientMessageId, detail: seatTickRefusalCardDetail(run) };
  if (newest) return { ref, kind: "wake-unresolved", state: "open", attempt: newest.key, instance: newest.key, detail: newest.detail };
  if (openedStanding && !state.outstandingWake && !state.retiredWakes?.length) return { ref, kind: "wake-unresolved", state: "resolved", detail: "" };
  /* A run that ended this check — a landing, a rotation, a settings write —
     leaves a card telling the operator to act on a seat that no longer needs
     it. It is closed even while a fresh attempt is in flight; that attempt
     opens a card of its own if it is still unresolved past its interval. */
  if (openedRun) return { ref, kind: "wake-unresolved", state: "resolved", detail: "" };
  return null;
}

function wakeIntervalFor(project: string, now: number, sources: SeatTickSources): number {
  try {
    return effectiveSeatTickSettings(sources.settings(project), now, SEAT_TICK_WAKE_INTERVAL_MS).wakeIntervalMs;
  } catch {
    return seatTickDefaultInterval(project, SEAT_TICK_WAKE_INTERVAL_MS);
  }
}

async function defaultProposalIssues(project: string): Promise<ProposalIssue[]> {
  try {
    const repository = githubRepositoryOfRemote(recordedProjectRemote(project));
    return repository ? [...(forgeCacheView().repository(repository)?.proposalIssues ?? [])] : [];
  } catch {
    return [];
  }
}

/**
 * Every project the tick has an opinion about, checked once.
 *
 * The sweep opens by re-asking whether this release still owns traffic, and
 * that question is the duplicate refusal that survives process replacement. The
 * process-local flag behind {@link startSeatTick} cannot see a promoted
 * successor at all: a deploy leaves the predecessor running with its timer
 * armed, and both would sweep the same seats. The durable authority target is
 * the one fact both processes can read, so the replaced release refuses, says
 * so where the refusal outlives it, and stops its own clock — no lock, and no
 * second answer to "who owns this seat".
 *
 * After that, one project's failure never stops the others: this is a sweep,
 * not a transaction — and each project's own failure is a journal line of its
 * own, written by {@link runSeatTickCheck}.
 */
/**
 * Identity successions, at the tick's own boundary (#1874). A seat keyed by its
 * folder's old identity moves to the new key, and the tick's own rows under the
 * old key — its settings, and the accounting that holds its event cursor and
 * outstanding wake — are carried to the new key when it has none, so the seat's
 * next check continues rather than starting over. Idempotent, and a failure
 * costs this pass only.
 */
function followProjectSuccessions(
  record: (() => unknown[]) | undefined = recordSeatProjectSuccessions,
  log: (line: string) => void = (line) => console.error(line),
): void {
  try {
    const recorded = record();
    if (recorded.length > 0) log(`[seat tick] recorded ${recorded.length} project identity succession(s) for seated projects`);
    const settings = readSeatTickSettingsFile();
    for (const [project, row] of Object.entries(settings)) {
      const current = canonicalOrchestratorProject(project);
      if (current !== project && !settings[current]) writeSeatTickSettings(current, { ...row, project: current });
    }
    const states = readSeatTickStateFile();
    for (const [project, row] of Object.entries(states)) {
      const current = canonicalOrchestratorProject(project);
      if (current !== project && !states[current]) writeSeatTickState(current, { ...row, accounting: undefined });
    }
  } catch (error) {
    log(`[seat tick] project identity succession failed: ${error instanceof Error ? error.name : "unknown"}`);
  }
}

/** A Turbo change the seat made through the tool lands in the store from
    another process; the Viewer's sweep notices it here, once per pass. */
function kickTurboWork(project: string, kick: ((project: string) => void) | undefined): void {
  try {
    const row = readTurboSettings(project);
    if (![row.turbo, ...(row.turboHistory ?? [])].some(episode => episode && !episode.revertedAt)) return;
    if (kick) kick(project);
    else void import("./turboRuntime").then(({ kickTurbo }) => kickTurbo(project)).catch(error => {
      console.error(`[seat tick] turbo sweep failed: ${error instanceof Error ? error.name : "unknown"}`);
    });
  } catch (error) {
    console.error(`[seat tick] turbo discovery failed: ${error instanceof Error ? error.name : "unknown"}`);
  }
}

/** A resumed conversation may request only its current designated project. */
export async function reconcileResumedSeatTick(conversationId: string, dependencies: SeatTickControllerDependencies = {}): Promise<void> {
  const sources = dependencies.sources ?? defaultSeatTickSources();
  const project = sources.activeSeats().find(project => sources.seatFor(project).active?.conversationId === conversationId);
  if (project) await reconcileSeatTick({ ...dependencies, sources }, [project]);
}

async function admitSeatSweep(dependencies: SeatTickControllerDependencies, generation: number | undefined): Promise<boolean> {
  if (generation !== tickHost.__llvSeatTickGeneration) return false;
  return acceptTraffic(dependencies, generation, await (dependencies.ownsTraffic ?? releaseOwnsTraffic)());
}

function acceptTraffic(dependencies: SeatTickControllerDependencies, generation: number | undefined, ownsTraffic: boolean) {
  const appendRecord = dependencies.appendRecord ?? appendSeatTickRecord;
  // Admission may outlive this clock. Its continuation may neither start work
  // after stop nor withdraw a replacement clock on a stale refusal.
  if (generation !== tickHost.__llvSeatTickGeneration) return false;
  if (!ownsTraffic) {
    const refusal = "this release no longer owns viewer traffic, so the seats belong to the promoted one";
    console.error(`[seat tick] refused: ${refusal}`);
    try {
      appendRecord({
        schemaVersion: 1,
        at: new Date().toISOString(),
        project: "",
        seatEpoch: null,
        verdict: "refused",
        reasons: [],
        items: 0,
        deferred: 0,
        eventsThrough: 0,
        delivery: null,
        detail: `the seat tick sweep was refused and this process's clock stopped: ${refusal}`,
      });
    } catch {
      /* The log line above already carries the refusal; an unwritable journal
         must not turn a refusal into a crash. */
    }
    stopSeatTick();
    return false;
  }
  return true;
}

export async function reconcileSeatTick(dependencies: SeatTickControllerDependencies = {}, requestedProjects?: readonly string[]): Promise<SeatTickRunRecord[]> {
  const sources = dependencies.sources ?? defaultSeatTickSources();
  const generation = tickHost.__llvSeatTickGeneration;
  if (!await admitSeatSweep(dependencies, generation) || generation !== tickHost.__llvSeatTickGeneration) return [];
  // A foreground resume uses the same handoff/drain fence as the clock.
  if (requestedProjects && (activeRestartGate(statePath("self-update", "auto-admission.json")) || activeDrain())) return [];
  // The audit backlog can outlive the last seat in the roster. Give it the
  // first attempt before the sweep opens other stores or starts new checks.
  const journal = dependencies.appendRecord ? null : new SeatTickPendingJournal();
  if (journal) {
    await journal.ready();
    if (!await admitSeatSweep(dependencies, generation)) return [];
  }
  if (generation !== tickHost.__llvSeatTickGeneration) return [];
  followProjectSuccessions(dependencies.recordSuccessions);
  const records: SeatTickRunRecord[] = [];
  const repairCards: BoardTask[] = [];
  const projects = new Set(requestedProjects?.map(canonicalOrchestratorProject) ?? seatTickProjects(sources, task => {
    if (task.status !== "done" && task.details?.includes("monitor-ref: seat-row-repair-")) repairCards.push(task);
  }));
  // Reuse the roster's board snapshot so a repair can close its card after
  // a restart, even if the damaged project has no active seat. An unavailable
  // seat store proves no repair.
  const alerts = requestedProjects ? null : seatRowAlerts();
  if (alerts) {
    const open = new Set<string>();
    const ensure = dependencies.ensureCard ?? ensureSeatTickCard;
    const at = new Date(sources.now()).toISOString();
    for (const { key, project } of alerts) {
      const owner = project && !isLegatusProject(project) ? project : "Delegatus";
      const ref = instanceRef("seat-row-repair", key);
      open.add(`${owner}:${ref}`);
      try {
        ensure(owner, { kind: "host-recovery", ref, state: "open",
          detail: `Orchestrator record ${key} cannot be read. Repair this row to restore verified write access for affected agents.`,
        }, at);
      } catch (error) {
        console.error("[seat tick] seat repair notice deferred", error instanceof Error ? error.name : "unknown");
      }
    }
    for (const task of repairCards) {
      const ref = taskMonitorRef(task);
      if (!ref || !/^seat-row-repair-[a-f0-9]{32}$/.test(ref)) continue;
      const owner = canonicalOrchestratorProject(task.project);
      if (open.has(`${owner}:${ref}`)) continue;
      try {
        ensure(owner, { kind: "host-recovery", ref, state: "resolved", detail: "" }, at);
      } catch (error) {
        console.error("[seat tick] seat repair close deferred", error instanceof Error ? error.name : "unknown");
      }
    }
  }
  // Recovery must settle a curator whose project no longer has a seat or open work.
  const incumbent = machinePass();
  if (incumbent && !requestedProjects) projects.add(canonicalOrchestratorProject(incumbent.project));
  const curator = dependencies.curation === undefined ? productionCurationController(sources) : dependencies.curation;
  let curationAllowed = true;
  // Curation asks synchronously. A reader that answers late is judged by its
  // last settled answer: this sweep was admitted on one, and every refusal
  // stops the generation. A launch also waits for a fresh answer.
  const ownsTraffic = dependencies.ownsTraffic ?? releaseOwnsTraffic;
  let owned = true;
  const curationIsCurrent = Object.assign(() => {
    if (!curationAllowed || generation !== tickHost.__llvSeatTickGeneration) return false;
    if (ownsTraffic !== releaseOwnsTraffic && !releaseOwnsTraffic()) return false;
    const answer = ownsTraffic();
    if (typeof answer === "boolean") return acceptTraffic(dependencies, generation, answer);
    void answer.then(owns => { owned = acceptTraffic(dependencies, generation, owns); }, () => { owned = false; });
    return owned;
  }, { refresh: async () => owned = await admitSeatSweep(dependencies, generation).catch(() => false) });
  const curation = curator ? curationForSweep(curator, [...projects].sort(), curationIsCurrent, true) : null;
  // Enqueue the whole roster before any owed callbacks. A waiting project has
  // no SeatTickWork and spends no budget; every project gets a turn this pass.
  const preparation: SweepPreparation = {};
  const checked = await Promise.all([...projects].sort().map(project => checkSeatTickProject(project, {
    ...dependencies, sources, ownsTraffic: dependencies.ownsTraffic ?? releaseOwnsTraffic,
    release: isLegatusProject(project) ? null : dependencies.release === undefined ? releaseControllerForSources(sources) : dependencies.release,
    curation,
    maintenance: isLegatusProject(project) ? null : dependencies.maintenance === undefined ? productionBoardMaintenanceController(sources) : dependencies.maintenance,
  }, journal, preparation)));
  records.push(...checked.filter((record): record is SeatTickRunRecord => record !== null));
  // Curation chooses from refreshed wake stamps after the roster. Waiting for
  // that barrier inside a queued check would expire every earlier project.
  const policy = dependencies.policy === undefined ? seatTickPolicy() : dependencies.policy;
  if (curation && policy && await admitSeatSweep(dependencies, generation) && generation === tickHost.__llvSeatTickGeneration) {
    const work = new SeatTickWork("sweep.curation", Math.min(dependencies.workBudgetMs ?? policy.checkIntervalMs / 4, policy.checkIntervalMs / 4),
      dependencies.workClock, dependencies.workScheduler);
    const sweeps = tickHost.__llvSeatTickSweepWork ??= new Set();
    sweeps.add(work);
    try {
      const detail = await work.run(() => work.wait("sweep.curation.launchIfDue", curation.finishSweep!()));
      if (detail) console.error(`[seat tick] ${detail}`);
    }
    catch (error) {
      curationAllowed = false;
      console.error(`[seat tick] curation deferred: ${work.detail()}; ${error instanceof Error ? error.name : "unknown"}`);
    }
    finally { work.close(); sweeps.delete(work); }
  }
  return records;
}

/** One CPU-bound check at a time leaves the saturated main thread room to
 * serve requests. Foreground resumes and coalesced retries share these slots. */
export const SEAT_TICK_CHECK_CONCURRENCY = 1;

const MAX_SEAT_CHECK_RETRIES = 2;
type ActiveProjectCheck = { promise: Promise<SeatTickRunRecord | null>; work?: SeatTickWork; owed: boolean };
type WaitingCheck = {
  enabled: (rosters: Map<SeatTickSources, Set<string>>) => boolean;
  round?: { turns: number };
  waitedBehindInactive?: boolean;
  lastCheck?: number;
  readLastCheck: () => number;
  retries: number;
  run: (admit: (phase: "start" | "inactive") => boolean) => Promise<void>;
};

/** Pick at admission, including callbacks arriving mid-sweep. A newly
 * enabled seat can wait for the current inactive check only. Give other
 * seats time for a first attempt, then admit first retries by age after
 * four turns (one interval of check budgets), even for a single cut. */
function enqueueSeatCheck(check: WaitingCheck) {
  const waiting = tickHost.__llvSeatTickWaiting ??= [];
  check.round = undefined;
  waiting.push(check);
  const queue = tickHost.__llvSeatTickQueue ??= Array.from({ length: SEAT_TICK_CHECK_CONCURRENCY }, () => Promise.resolve());
  const slot = (tickHost.__llvSeatTickQueueNext ?? 0) % SEAT_TICK_CHECK_CONCURRENCY;
  tickHost.__llvSeatTickQueueNext = slot + 1;
  queue[slot] = outsideSeatTickWork(() => queue[slot]!.then(async () => {
    await yieldToRuntime();
    await forEachCooperatively(waiting, candidate => {
      candidate.lastCheck ??= candidate.readLastCheck();
    }, { timeBudgetMs: 4 });
    // Check the enabled members of a fixed group, then its oldest inactive
    // member. Callbacks join the next group, so an enabled seat
    // waits behind at most one inactive check even under continuous callbacks.
    const round = waiting.filter(candidate => candidate.round);
    const group = round[0]?.round ?? { turns: 0 };
    if (!round.length) {
      for (const candidate of waiting) {
        candidate.round = group;
        round.push(candidate);
      }
    }
    const oldest = round[0]!;
    // Give a first retry a turn to refresh the sweep's shared lists. A
    // second cut still waits for the next group, as do new callbacks.
    const catchUp = group.turns++ >= 4;
    if (catchUp) for (const candidate of waiting) {
      if (candidate.round || candidate.retries !== 1 || !candidate.lastCheck) continue;
      candidate.round = group;
      round.push(candidate);
    }
    const priority = (candidate: WaitingCheck) => catchUp && candidate.retries === 1 && candidate.lastCheck ? 0 : candidate.retries;
    round.sort((a, b) => priority(a) - priority(b) || a.lastCheck! - b.lastCheck!);
    // Resolve moved seats once per admission. A seatFor miss would otherwise
    // walk every seat's launch directory for each unseated project.
    const rosters = new Map<SeatTickSources, Set<string>>();
    let next: WaitingCheck | undefined, slice = performance.now();
    for (const candidate of round) {
      if (waiting.length === 1 || candidate.enabled(rosters)) { next = candidate; break; }
      if (performance.now() - slice >= 4) {
        await yieldToRuntime();
        slice = performance.now();
      }
    }
    const selected = next ?? oldest;
    waiting.splice(waiting.indexOf(selected), 1);
    let ranInactive = false;
    await selected.run(phase => {
      // Recheck a selection that may have switched off during admission.
      // Charge only the actual inactive path, after provisional seat recovery.
      const current = new Map<SeatTickSources, Set<string>>();
      if (phase === "start" && (!next || !selected.waitedBehindInactive || selected.enabled(current))) return true;
      const blocked = waiting.some(candidate => candidate.waitedBehindInactive && candidate.enabled(current));
      if (blocked || phase === "inactive") for (const candidate of round) candidate.round = undefined;
      if (blocked) return false;
      if (phase === "inactive") ranInactive = true;
      return true;
    }).finally(() => {
      // The slot is serial. Count arrivals during the check too, before
      // the next selection, but exclude the check's own retry.
      if (ranInactive) for (const candidate of waiting) {
        if (candidate !== selected) candidate.waitedBehindInactive = true;
      }
    });
  })).catch(error => console.error("[seat tick] queue failed", error instanceof Error ? error.name : "unknown"));
}

function checkSeatTickProject(
  project: string,
  dependencies: SeatTickControllerDependencies,
  journal: SeatTickPendingJournal | null,
  preparation: SweepPreparation = {},
): Promise<SeatTickRunRecord | null> {
  const checks = tickHost.__llvSeatTickProjects ??= new Map();
  const active = checks.get(project);
  if (active) {
    // This sweep borrows an existing check. Release this sweep's coordination
    // slot only when the borrowed check has refreshed its state and finished.
    void active.promise.then(
      () => dependencies.curation?.finishProject?.(project),
      () => dependencies.curation?.finishProject?.(project),
    );
    // A queued check already owes a fresh read. Only an actually started check
    // can need one additional pass after a callback changes its evidence.
    active.owed ||= !!active.work;
    console.error(`[seat tick] project held: ${active.work?.detail() ?? `project=${project}; queued`}; retryOwed=${active.owed}`);
    return active.promise;
  }
  const { promise, resolve } = Promise.withResolvers<SeatTickRunRecord | null>();
  const entry: ActiveProjectCheck = { promise, owed: false };
  checks.set(project, entry);
  const generation = tickHost.__llvSeatTickGeneration;
  const waiting: WaitingCheck = {
    retries: 0,
    readLastCheck: () => {
      if (generation !== tickHost.__llvSeatTickGeneration) return 0;
      try { return Date.parse((dependencies.readState ?? peekSeatTickState)(project).lastCheckAt ?? "") || 0; }
      catch { return 0; } // The check owns reporting a failed read.
    },
    enabled: rosters => {
      if (generation !== tickHost.__llvSeatTickGeneration) return false;
      const sources = dependencies.sources!;
      try {
        let roster = rosters.get(sources);
        if (!roster) {
          roster = new Set(sources.activeSeats().map(canonicalOrchestratorProject));
          rosters.set(sources, roster);
        }
        return roster.has(project) && enabledSeat(project, sources);
      } catch { return false; }
    },
    run: async admit => {
      let record: SeatTickRunRecord | null = null;
      let retry = false, reselect = false;
      try {
        if (!await admitSeatSweep(dependencies, generation) || generation !== tickHost.__llvSeatTickGeneration
          || activeRestartGate(statePath("self-update", "auto-admission.json")) || activeDrain()) return;
        if (!admit("start")) { reselect = true; return; }
        if (!waiting.retries) kickTurboWork(project, dependencies.turbo);
        let cut = false;
        record = await runSeatTickCheckWithJournal(project, { ...dependencies, workStarted: work => {
          entry.work = work;
          dependencies.workStarted?.(work);
        } }, journal, {
          preparation, retry: waiting.retries > 0,
          inactive: () => {
            reselect = !admit("inactive");
            return !reselect;
          },
          cut: () => { cut = true; },
          assertCurrent: async () => {
            assertSeatTickWork();
            if (!await admitSeatSweep(dependencies, generation)
              || generation !== tickHost.__llvSeatTickGeneration) throw new DeliveryAdmissionRefusedError("viewer-release-replaced");
            assertSeatTickWork();
          },
        });
        retry = cut && waiting.retries < MAX_SEAT_CHECK_RETRIES && generation === tickHost.__llvSeatTickGeneration;
      } catch (error) {
        console.error("[seat tick] check could not be journaled", error instanceof Error ? error.name : "unknown");
      } finally {
        if (retry || reselect) {
          // Re-selection keeps this attempt and its original retry allowance.
          entry.work = undefined;
          entry.owed = false;
          if (retry) waiting.retries++;
          enqueueSeatCheck(waiting);
        } else {
          if (checks.get(project) === entry) checks.delete(project);
          resolve(record);
          dependencies.curation?.finishProject?.(project);
          if (entry.owed && generation === tickHost.__llvSeatTickGeneration) {
            const fresh = dependencies.curation?.fresh?.(project);
            void checkSeatTickProject(project, fresh ? { ...dependencies, curation: fresh } : dependencies, journal);
          }
        }
      }
    },
  };
  enqueueSeatCheck(waiting);
  return entry.promise;
}

const tickHost = globalThis as typeof globalThis & {
  __llvSeatTickTimer?: ReturnType<typeof setInterval>;
  __llvSeatTickRunning?: boolean;
  __llvSeatTickGeneration?: number;
  __llvSeatTickProjects?: Map<string, ActiveProjectCheck>;
  __llvSeatTickPasses?: Map<symbol, number>;
  __llvSeatTickWaiting?: WaitingCheck[];
  __llvSeatTickQueue?: Promise<void>[];
  __llvSeatTickQueueNext?: number;
  __llvSeatTickSweepWork?: Set<SeatTickWork>;
};

/**
 * Start the clock, or refuse out loud.
 *
 * The refusal is the requirement, not a nicety: two orchestrators ticking one
 * project is a defect to make visible, and a silent early return is how a
 * predecessor's schedule went on firing for hours next to its successor with
 * nothing anywhere saying so. So a second start is logged AND journaled — the
 * journal being the artifact that outlives both processes, which is the whole
 * reason it exists.
 *
 * This refusal only covers a second start inside one process. The one that
 * covers a second PROCESS is in {@link reconcileSeatTick}, which re-reads the
 * durable traffic authority every sweep — a deployment candidate never starts
 * controllers, and a release that has been promoted past stops sweeping the
 * moment it notices. There is deliberately no cross-process lock behind either:
 * a lock would be a second, weaker answer beside the authority both processes
 * already read.
 */
export function startSeatTick(ports: {
  clock?: () => number;
  handoffHeld?: () => boolean;
  drainHeld?: () => boolean;
  recordSuccessions?: () => unknown[];
  scheduleInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  sweep?: () => Promise<unknown>;
  policy?: SeatTickPolicy | null;
  log?: (line: string) => void;
  appendRecord?: typeof appendSeatTickRecord;
} = {}): boolean {
  const log = ports.log ?? ((line: string) => console.error(line));
  if (tickHost.__llvSeatTickTimer) {
    const refusal = "this process already holds the seat tick — exactly one ticker per seat";
    log(`[seat tick] refused: ${refusal}`);
    try {
      (ports.appendRecord ?? appendSeatTickRecord)({
        schemaVersion: 1,
        at: new Date().toISOString(),
        project: "",
        seatEpoch: null,
        verdict: "refused",
        reasons: [],
        items: 0,
        deferred: 0,
        eventsThrough: 0,
        delivery: null,
        detail: `a second seat tick start was refused: ${refusal}`,
      });
    } catch {
      /* The log line above already carries the refusal; an unwritable journal
         must not turn a refusal into a crash. */
    }
    return false;
  }
  /* Boot: a seat keyed by its folder's old identity moves before anything
     reads it (#1874), whether or not the tick itself is switched on. */
  followProjectSuccessions(ports.recordSuccessions, log);
  const policy = ports.policy === undefined ? seatTickPolicy() : ports.policy;
  if (!policy) {
    log("[seat tick] not started: LLV_SEAT_TICK_CHECK_MINUTES=0 turns the tick off");
    return false;
  }
  const schedule = ports.scheduleInterval ?? ((callback, delayMs) => setInterval(callback, delayMs));
  const sweep = ports.sweep ?? (() => reconcileSeatTick({ policy }));
  const passes = tickHost.__llvSeatTickPasses ??= new Map();
  const clock = ports.clock ?? (() => performance.now());
  const generation = tickHost.__llvSeatTickGeneration;
  const handoffHeld = ports.handoffHeld ?? (() => !!activeRestartGate(statePath("self-update", "auto-admission.json")));
  const drainHeld = ports.drainHeld ?? (() => !!activeDrain());
  const run = () => {
    if (generation !== tickHost.__llvSeatTickGeneration) return;
    const gate = handoffHeld() ? "restart-handoff" : drainHeld() ? "update-drain" : null;
    if (gate) {
      const at = new Date().toISOString();
      const detail = `seat tick held: ${gate}; next check ${new Date(Date.parse(at) + policy.checkIntervalMs).toISOString()}`;
      log(`[seat tick] ${detail}`);
      try {
        (ports.appendRecord ?? appendSeatTickRecord)({ schemaVersion: 1, at, project: "", seatEpoch: null,
          verdict: "refused", reasons: [], items: 0, deferred: 0, eventsThrough: 0, delivery: null, detail });
      } catch { /* The service log retains the hold if the journal is unavailable. */ }
      return;
    }
    if (passes.size) {
      const age = Math.round(clock() - Math.min(...passes.values()));
      const entries = [...(tickHost.__llvSeatTickProjects?.values() ?? [])];
      const projects = [...entries.map(entry => entry.work?.detail()),
        ...[...(tickHost.__llvSeatTickSweepWork ?? [])].map(work => work.detail())].filter(Boolean).join(" | ");
      log(`[seat tick] sweep-running; ageMs=${age}; state=${age >= policy.checkIntervalMs ? "long-running" : "running"}; queued=${entries.filter(entry => !entry.work).length}; ${projects || "project=discovery"}; next poll retries after this pass`);
      return;
    }
    const pass = Symbol();
    const started = clock();
    passes.set(pass, started);
    tickHost.__llvSeatTickRunning = true;
    void (async () => { await sweep(); })()
      .catch((error) => console.error("[seat tick] sweep failed", error instanceof Error ? error.name : "unknown"))
      .finally(() => {
        passes.delete(pass);
        tickHost.__llvSeatTickRunning = passes.size > 0;
        // A sweep that missed a poll gets a short rest before catching up.
        // Leave the normal half-interval poll in place for light rosters.
        if (generation === tickHost.__llvSeatTickGeneration && clock() - started >= pollMs) {
          arm(Math.min(10_000, pollMs));
        }
      });
  };
  const pollMs = policy.checkIntervalMs / 2;
  const arm = (delay: number) => {
    clearInterval(tickHost.__llvSeatTickTimer);
    const timer = schedule(delay === pollMs ? run : () => {
      if (generation !== tickHost.__llvSeatTickGeneration) return;
      arm(pollMs);
      run();
    }, delay);
    timer.unref?.();
    tickHost.__llvSeatTickTimer = timer;
  };
  arm(pollMs);
  bindResumedSeatTick(async conversationId => {
    if (generation !== tickHost.__llvSeatTickGeneration || handoffHeld() || drainHeld()) return;
    await reconcileResumedSeatTick(conversationId, { policy });
  });
  const agendaChecks = new Set<string>();
  bindSeatAgendaNotification(project => {
    if (agendaChecks.has(project) || generation !== tickHost.__llvSeatTickGeneration || handoffHeld() || drainHeld() || ports.sweep) return;
    // Share release authority, work admission and the per-project fence with scheduled checks.
    agendaChecks.add(project);
    void reconcileSeatTick({ policy, curation: null }, [project]).catch(() => console.error("[seat tick] agenda check deferred"))
      .finally(() => agendaChecks.delete(project));
  });
  // Read durable stall observations immediately; a restart owes no new interval.
  run();
  return true;
}

export function seatTickIdle(): boolean {
  return !tickHost.__llvSeatTickRunning && !tickHost.__llvSeatTickProjects?.size;
}

/** Test seam: the timer is process-global, so a suite must be able to start
    from an unstarted one without reaching into module internals. */
export function stopSeatTick(): void {
  bindSeatAgendaNotification();
  bindResumedSeatTick(null);
  tickHost.__llvSeatTickGeneration = (tickHost.__llvSeatTickGeneration ?? 0) + 1;
  for (const entry of tickHost.__llvSeatTickProjects?.values() ?? []) entry.work?.close();
  for (const work of tickHost.__llvSeatTickSweepWork ?? []) work.close();
  tickHost.__llvSeatTickSweepWork?.clear();
  tickHost.__llvSeatTickWaiting = undefined;
  tickHost.__llvSeatTickQueue = undefined;
  tickHost.__llvSeatTickQueueNext = 0;
  tickHost.__llvSeatTickProjects?.clear();
  tickHost.__llvSeatTickPasses?.clear();
  clearSeatTickOwedSources();
  const timer = tickHost.__llvSeatTickTimer;
  if (timer) clearInterval(timer);
  tickHost.__llvSeatTickTimer = undefined;
  tickHost.__llvSeatTickRunning = false;
}
