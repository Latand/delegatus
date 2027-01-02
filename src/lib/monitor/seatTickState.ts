import { SEAT_AGENDA_VERSION_PREFIX } from "./seatAgendaSchema";
import { normalizeSeatWakeResponse, normalizeWakeResponseStart } from "./seatWakeResponse";
import { validFormPage } from "./seatTickForms";
import { normalizeSeatAutoRotation } from "./seatAutoRotationState";
import { normalizeSeatHostRecovery, normalizeSeatHostRecoveryAlarm } from "./seatHostRecovery";
import { normalizeSeatAuthCredentialBaseline } from "@/lib/accounts/seatAuthCredentials";
import { normalizeSeatAuthIncident, normalizeSeatAuthTelegramNotice, normalizeSeatAuthCardNotice } from "./seatAuthIncident";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SeatTickAccounting } from "./seatTickAccounting";

import { statePath } from "@/lib/configDir";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { isReminderVersion } from "./seatTickReminders";
import { maintenanceAnnouncements } from "./seatMaintenanceDelivery";

import {
  emptySeatTickState,
  SEAT_QUOTA_WAIT_REASONS,
  SEAT_TICK_ANNOUNCED_DEPLOYS_LIMIT,
  SEAT_TICK_CHILDREN_SHOWN_LIMIT,
  SEAT_TICK_RETIRED_WAKE_LIMIT,
  SEAT_TICK_TELEGRAM_FAILURES_SHOWN_LIMIT,
  SEAT_TICK_WAKE_REASON_KINDS,
  type SeatTickOutstandingWake,
  type SeatTickProjectState,
  type SeatTickPullRequestGap,
  type SeatTickRetiredWake,
  type SeatTickRetirementReason,
  type SeatTickSourceGap,
  type SeatTickTelegramFailureShown,
  type SeatWakeStop,
  type SeatTickWakeCommit,
  type SeatTickWakeReasonKind,
} from "./types";

/** The legacy decoder and the public tick-state API. The original JSON is
 * retained; bounded, versioned migration makes SQLite accounting authoritative. */

/**
 * Version 2 changes one field's meaning: `eventsThrough` may be null, and null
 * means "the tick has never established where the journal stood", which version
 * 1 could not say. It wrote a literal zero for that, and a zero cursor reads the
 * journal from the beginning — the replay in #1262. A version 1 row that has
 * never had a delivered wake is therefore migrated to null on read, so its next
 * check seals it at the head; a row that HAS been woken keeps its cursor exactly
 * where it is, because that number is a fact about what the seat was told.
 */
const SEAT_TICK_STATE_VERSION = 2;

interface SeatTickStateFile {
  version: number;
  projects: Record<string, SeatTickProjectState>;
}

export function seatTickStatePath(): string {
  return process.env.LLV_SEAT_TICK_STATE_FILE?.trim() || statePath("seat-tick.json");
}

/** Accepts every episode `seatWakeStop.ts` stores; anything else is dropped. */
function normalizeSeatWakeStop(value: unknown): SeatWakeStop | undefined {
  const row = value as SeatWakeStop | null;
  return row && typeof row === "object" && typeof row.episode === "string" && row.episode
    && (row.cause === "limit" || row.cause === "sign-in") && typeof row.conversationId === "string"
    && (row.engine === "claude" || row.engine === "codex") && typeof row.accountId === "string"
    && Number.isFinite(row.refusedAt) && (row.resetsAt === null || Number.isFinite(row.resetsAt))
    && (row.phase === "stopped" || row.phase === "resumed") && Number.isFinite(Date.parse(row.phaseAt))
    && typeof row.operatorTold === "boolean" && typeof row.legatusTold === "boolean" ? row : undefined;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function normalizeTelegramFailuresShown(value: unknown[]): SeatTickTelegramFailureShown[] {
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const raw = entry as Record<string, unknown>;
    if (typeof raw.id !== "string" || !raw.id) return [];
    return [{ id: raw.id, conversationId: typeof raw.conversationId === "string" ? raw.conversationId : null,
      seatEpoch: typeof raw.seatEpoch === "number" && Number.isInteger(raw.seatEpoch) ? raw.seatEpoch : null }];
  }).slice(-SEAT_TICK_TELEGRAM_FAILURES_SHOWN_LIMIT);
}

/** Decode the frozen landing plan. Migration retains a gap when an
    outstanding record has no usable plan, preventing a replacement send. */
function normalizeWakeCommit(value: unknown): SeatTickWakeCommit | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.fingerprint !== "string" || !raw.fingerprint) return null;
  if (typeof raw.eventsThrough !== "number" || !Number.isInteger(raw.eventsThrough) || raw.eventsThrough < 0) return null;
  return {
    ...(raw.urgentLegatus && typeof raw.urgentLegatus === "object"
      && "project" in raw.urgentLegatus && typeof raw.urgentLegatus.project === "string"
      && "conversationId" in raw.urgentLegatus && typeof raw.urgentLegatus.conversationId === "string"
      ? { urgentLegatus: { project: raw.urgentLegatus.project, conversationId: raw.urgentLegatus.conversationId,
        ...("senderEpoch" in raw.urgentLegatus && typeof raw.urgentLegatus.senderEpoch === "number"
          && Number.isSafeInteger(raw.urgentLegatus.senderEpoch) ? { senderEpoch: raw.urgentLegatus.senderEpoch } : {}) } } : {}),
    ...(raw.diskPressure && typeof raw.diskPressure === "object" && "episode" in raw.diskPressure && "version" in raw.diskPressure && typeof raw.diskPressure.episode === "string" && typeof raw.diskPressure.version === "string" ? { diskPressure: { episode: raw.diskPressure.episode, version: raw.diskPressure.version } } : {}),
    ...(isoOrNull(raw.deployResumeThrough) ? { deployResumeThrough: isoOrNull(raw.deployResumeThrough)! } : {}),
    ...(raw.catchUp && typeof raw.catchUp === "object" && typeof (raw.catchUp as Record<string, unknown>).key === "string"
      && isoOrNull((raw.catchUp as Record<string, unknown>).from) && isoOrNull((raw.catchUp as Record<string, unknown>).through)
      ? { catchUp: { key: String((raw.catchUp as Record<string, unknown>).key), from: String((raw.catchUp as Record<string, unknown>).from),
        through: String((raw.catchUp as Record<string, unknown>).through),
        ...((raw.catchUp as Record<string, unknown>).pending === true ? { pending: true } : {}),
        ...(typeof (raw.catchUp as Record<string, unknown>).after === "string" ? { after: String((raw.catchUp as Record<string, unknown>).after) } : {}), covers: conversationIds((raw.catchUp as Record<string, unknown>).covers) } } : {}),
    ...(typeof raw.wakeIntervalMs === "number" && Number.isFinite(raw.wakeIntervalMs) && raw.wakeIntervalMs > 0 ? { wakeIntervalMs: raw.wakeIntervalMs } : {}),
    ...(typeof raw.responseBoundMs === "number" && Number.isFinite(raw.responseBoundMs) && raw.responseBoundMs > 0 ? { responseBoundMs: raw.responseBoundMs } : {}),
    proposal: raw.proposal === true,
    reasons: (Array.isArray(raw.reasons) ? raw.reasons : [])
      .filter((entry): entry is SeatTickWakeReasonKind => SEAT_TICK_WAKE_REASON_KINDS.includes(entry as SeatTickWakeReasonKind)),
    fingerprint: raw.fingerprint.slice(0, 200),
    eventsThrough: raw.eventsThrough,
    ...(Array.isArray(raw.acknowledgmentLines) ? { acknowledgmentLines: raw.acknowledgmentLines.filter(
      (entry): entry is { key: string; line: string } => !!entry && typeof entry === "object"
        && typeof entry.key === "string" && typeof entry.line === "string",
    ) } : {}),
    ...(Array.isArray(raw.itemLines) ? { itemLines: raw.itemLines.filter(
      (entry): entry is { version: string; line: string } => !!entry && typeof entry === "object"
        && typeof entry.version === "string" && typeof entry.line === "string",
    ) } : {}),
    ...(Array.isArray(raw.itemsShown) ? { itemsShown: conversationIds(raw.itemsShown) } : {}),
    ...(Array.isArray(raw.telegramFailuresShown) ? { telegramFailuresShown: raw.telegramFailuresShown.filter(
      (entry): entry is { id: string; version: string } => !!entry && typeof entry === "object"
        && typeof entry.id === "string" && typeof entry.version === "string",
    ) } : {}),
    /* A plan written before the harvest existed names no child, and a landing
       credited from it harvests nothing — the safe direction. */
    children: conversationIds(raw.children),
    /* Same direction for the showings (#1783 round two): a plan from before
       they existed records none, so the next wake is free to offer its
       children again rather than silently holding one back. */
    shownChildren: conversationIds(raw.shownChildren),
    /* Same direction for the announcements (#1799): a plan from before they
       existed announces none, so nothing a landing could not have shown is
       recorded as having been shown. */
    announcedLanes: conversationIds(raw.announcedLanes),
    /* Same direction for a settled deploy (#2063): a plan from before it
       existed announces none. */
    announcedMaintenance: conversationIds(raw.announcedMaintenance),
    announcedDeploys: conversationIds(raw.announcedDeploys),
    /* A plan from before #2030 records no note, so the next wake shows it. */
    ...(typeof raw.autonomyShown === "string" ? { autonomyShown: raw.autonomyShown } : {}),
    ...(typeof raw.rotationRefusalShown === "string" ? { rotationRefusalShown: raw.rotationRefusalShown } : {}),
    ...(typeof raw.ordersShown === "string" ? { ordersShown: raw.ordersShown } : {}),
    ...(typeof raw.turboShown === "string" ? { turboShown: raw.turboShown } : {}),
    ...(typeof raw.autonomySummaryFor === "string" ? { autonomySummaryFor: raw.autonomySummaryFor } : {}),
    ...(validFormPage(raw.formPage) ? { formPage: raw.formPage } : {}),
    ...(noteRevision(raw.noteShown) === undefined ? {} : { noteShown: noteRevision(raw.noteShown) }),
    /* A plan from before reported stalls records none, so no stall yields. */
    ...(conversationIds(raw.reportedStalls).length > 0 ? { reportedStalls: conversationIds(raw.reportedStalls) } : {}),
    ...(Array.isArray(raw.reportsOwed) ? { reportsOwed: raw.reportsOwed.filter(
      (entry): entry is { key: string; label: string } => !!entry && typeof entry === "object"
        && typeof entry.key === "string" && typeof entry.label === "string",
    ).slice(-64) } : {}),
    ...(raw.reportRequest && typeof raw.reportRequest === "object"
      && typeof (raw.reportRequest as Record<string, unknown>).key === "string"
      && Array.isArray((raw.reportRequest as Record<string, unknown>).outcomeKeys)
      ? { reportRequest: { key: String((raw.reportRequest as Record<string, unknown>).key).slice(0, 300),
        outcomeKeys: conversationIds((raw.reportRequest as Record<string, unknown>).outcomeKeys).slice(-64) } } : {}),
  };
}

/** A recorded note revision: a bounded string, null for "no note", and
    undefined for anything else, which records nothing (#2030). */
function noteRevision(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined;
}

/** Legacy identities have a bounded length; positive evidence is never
    truncated by list size. Migration stores acknowledgments as separate rows. */
function conversationIds(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 200);
}


/**
 * The cursor a row starts the next check from.
 *
 * Absent is null — nothing has been established yet. The one migration is the
 * version 1 zero on a row with no delivered wake: that row was never told
 * anything, so its zero is the uninitialised cursor written the only way the old
 * shape could write it, and reading it as a real cursor is what replayed the
 * whole journal. A zero beside a wake stamp is left alone: the seat WAS woken,
 * the wake read no events past zero, and moving that cursor forward would skip
 * events nobody has been told about.
 */
function eventsThrough(raw: Record<string, unknown>, legacy: boolean): number | null {
  const value = raw.eventsThrough;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  if (legacy && value === 0 && !isoOrNull(raw.lastWakeAt)) return null;
  return value;
}

function normalizeOutstandingWake(value: unknown): SeatTickOutstandingWake | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const clientMessageId = typeof raw.clientMessageId === "string" ? raw.clientMessageId : "";
  const conversationId = typeof raw.conversationId === "string" ? raw.conversationId : "";
  const seatEpoch = raw.seatEpoch;
  const commit = normalizeWakeCommit(raw.commit);
  if (!clientMessageId || !conversationId || !commit || typeof seatEpoch !== "number" || !Number.isSafeInteger(seatEpoch)) return null;
  const recovery = raw.recovery as SeatTickOutstandingWake["recovery"];
  const responseStart = normalizeWakeResponseStart(raw.responseStart);
  return {
    clientMessageId,
    conversationId,
    seatEpoch,
    operationId: typeof raw.operationId === "string" && raw.operationId ? raw.operationId : null,
    commit,
    ...(raw.dispatch && typeof raw.dispatch === "object" && typeof (raw.dispatch as Record<string, unknown>).token === "string"
      && ["active", "refused", "returned"].includes(String((raw.dispatch as Record<string, unknown>).state))
      ? { dispatch: { token: String((raw.dispatch as Record<string, unknown>).token),
        state: (raw.dispatch as SeatTickOutstandingWake["dispatch"])!.state,
        ...((raw.dispatch as Record<string, unknown>).legacy === true ? { legacy: true } : {}),
        ...(typeof (raw.dispatch as Record<string, unknown>).uncertain === "boolean" ? { uncertain: (raw.dispatch as Record<string, unknown>).uncertain as boolean } : {}),
        ...(isoOrNull((raw.dispatch as Record<string, unknown>).deadlineAt) ? { deadlineAt: String((raw.dispatch as Record<string, unknown>).deadlineAt) } : {}),
        ...(typeof (raw.dispatch as Record<string, unknown>).reason === "string" ? { reason: String((raw.dispatch as Record<string, unknown>).reason) } : {}) } } : {}),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    ...(isoOrNull(raw.preparedAt) ? { preparedAt: raw.preparedAt as string } : {}),
    ...(responseStart ? { responseStart } : {}),
    ...(raw.preparationTimeUnknown === true ? { preparationTimeUnknown: true as const } : {}),
    ...(recovery && isoOrNull(recovery.checkedAt) && isoOrNull(recovery.nextRetryAt)
      && isoOrNull(recovery.deadlineAt) && typeof recovery.reason === "string" ? { recovery: {
        checkedAt: recovery.checkedAt, lastAttemptAt: isoOrNull(recovery.lastAttemptAt),
        nextRetryAt: recovery.nextRetryAt, deadlineAt: recovery.deadlineAt, reason: recovery.reason.slice(0, 500),
      } } : {}),
  };
}

/**
 * Attempts a superseded seat left behind (#1594).
 *
 * Absent on every legacy row, and absent reads as none — a row written before
 * the slot existed had nowhere to put one. An entry missing its proof is
 * dropped rather than half-trusted: the superseding seat is the whole warrant
 * for the fence having been released, and an entry that cannot say which seat
 * that was is not evidence of anything. Dropping it costs nothing the journal
 * has not already recorded, and the bound is applied here so a row that grew
 * past it elsewhere is read back inside it.
 *
 * Note what is deliberately absent: {@link SeatTickAccounting.migrateLegacy}
 * refuses to complete when normalization drops a legacy row's outstanding
 * attempt, so an obligation is never lost to a silent decode. There is no
 * counterpart here because no legacy file can carry this field — it postdates
 * the JSON writer, and every write now goes through accounting. A legacy writer
 * that ever reappears has to bring that guard with it, or the drop above stops
 * being free.
 */
function normalizeRetiredWakes(value: unknown): SeatTickRetiredWake[] {
  return (Array.isArray(value) ? value : []).flatMap((entry): SeatTickRetiredWake[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const raw = entry as Record<string, unknown>;
    const wake = normalizeOutstandingWake(raw.wake);
    const retiredAt = isoOrNull(raw.retiredAt);
    if (!wake || !retiredAt) return [];
    /* An entry with no reason predates #1746, when a supersession was the only
       retirement there was; one that says `unresolved-age` is this issue's and
       names no seat, because the seat never moved. */
    const reason: SeatTickRetirementReason = raw.reason === undefined ? "seat-superseded" : raw.reason as SeatTickRetirementReason;
    if (reason !== "seat-superseded" && reason !== "unresolved-age") return [];
    /* The two halves have to agree: an age retirement names no seat because the
       seat never moved, and one that names a seat is a row nobody wrote. */
    if (reason === "unresolved-age") return raw.supersededBy ? [] : [{ wake, retiredAt, supersededBy: null, reason }];
    const by = raw.supersededBy as Record<string, unknown> | undefined;
    if (!by || typeof by !== "object") return [];
    const conversationId = typeof by.conversationId === "string" ? by.conversationId : "";
    const seatEpoch = by.seatEpoch;
    if (!conversationId || typeof seatEpoch !== "number" || !Number.isSafeInteger(seatEpoch)) return [];
    return [{ wake, retiredAt, supersededBy: { conversationId, seatEpoch }, reason }];
  }).slice(0, SEAT_TICK_RETIRED_WAKE_LIMIT);
}

const PULL_REQUEST_GAPS: SeatTickPullRequestGap[] = ["timed-out", "command-failed", "malformed-output", "lanes-unreadable"];

/**
 * An evidence source's run of failures (#1298).
 *
 * A row that cannot be read back whole is dropped rather than half-trusted: the
 * two instants are what the report threshold and the retry window are measured
 * from, so a run missing either would report at the wrong time or ask at the
 * wrong rate. Dropping it costs one fast retry and one re-reported outage,
 * which is the harmless direction — the check still refuses to call an
 * unreadable source quiet, whatever this row says.
 */
function normalizeSourceGap(value: unknown): SeatTickSourceGap | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const gap = PULL_REQUEST_GAPS.find((candidate) => candidate === raw.gap);
  const since = isoOrNull(raw.since);
  const lastAttemptAt = isoOrNull(raw.lastAttemptAt);
  const attempts = raw.attempts;
  if (!gap || !since || !lastAttemptAt) return null;
  if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1) return null;
  return { gap, since, lastAttemptAt, attempts, reported: raw.reported === true };
}

/** The released-attempt marker (#1672), or null for a row from before it. */
function normalizeReleasedWake(value: unknown): SeatTickProjectState["releasedWake"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const clientMessageId = typeof raw.clientMessageId === "string" && raw.clientMessageId.length > 0 && raw.clientMessageId.length <= 1_000 ? raw.clientMessageId : null;
  const releasedAt = isoOrNull(raw.releasedAt);
  return clientMessageId && releasedAt ? { clientMessageId, releasedAt } : null;
}

function normalizeRow(value: unknown, legacy: boolean): SeatTickProjectState {
  const empty = emptySeatTickState();
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  const raw = value as Record<string, unknown>;
  const lastTaskWakeAt = isoOrNull(raw.lastTaskWakeAt);
  const wakesWithoutChange: Partial<Record<SeatTickWakeReasonKind, number>> = {};
  const counters = (raw.wakesWithoutChange ?? {}) as Record<string, unknown>;
  for (const kind of SEAT_TICK_WAKE_REASON_KINDS) {
    const count = counters[kind];
    if (typeof count === "number" && Number.isInteger(count) && count >= 0) wakesWithoutChange[kind] = count;
  }
  return {
    ...(normalizeSeatAutoRotation(raw.autoRotation) ? { autoRotation: normalizeSeatAutoRotation(raw.autoRotation) } : {}),
    hostRecovery: normalizeSeatHostRecovery(raw.hostRecovery),
    hostRecoveryAlarm: normalizeSeatHostRecoveryAlarm(raw.hostRecoveryAlarm),
    wakeResponse: normalizeSeatWakeResponse(raw.wakeResponse),
    authIncident: normalizeSeatAuthIncident(raw.authIncident),
    ...(Array.isArray(raw.authNoticesOwed) ? { authNoticesOwed: raw.authNoticesOwed.flatMap((value) => {
      const incident = normalizeSeatAuthIncident(value);
      return incident?.recoveredThrough !== undefined ? [incident] : [];
    }) } : {}),
    ...(Array.isArray(raw.authCardsOwed) ? { authCardsOwed: raw.authCardsOwed.flatMap((value) => {
      const notice = normalizeSeatAuthCardNotice(value); return notice ? [notice] : [];
    }) } : {}),
    authCredentialObserved: normalizeSeatAuthCredentialBaseline(raw.authCredentialObserved),
    ...(Array.isArray(raw.authTelegramOwed) ? { authTelegramOwed: raw.authTelegramOwed.flatMap((value) => {
      const notice = normalizeSeatAuthTelegramNotice(value);
      return notice ? [notice] : [];
    }) } : {}),
    ...(typeof raw.authRecoveredThrough === "number" && Number.isFinite(raw.authRecoveredThrough) ? { authRecoveredThrough: raw.authRecoveredThrough } : {}),
    ...(typeof raw.diskPressureShown === "string" ? { diskPressureShown: raw.diskPressureShown } : {}),
    ...(Array.isArray(raw.telegramFailuresShown) ? { telegramFailuresShown: normalizeTelegramFailuresShown(raw.telegramFailuresShown) } : {}),
    ...(raw.memoryProblemCreditOwed && typeof raw.memoryProblemCreditOwed === "object"
      && Array.isArray((raw.memoryProblemCreditOwed as Record<string, unknown>).shown)
      ? { memoryProblemCreditOwed: {
        shown: conversationIds((raw.memoryProblemCreditOwed as Record<string, unknown>).shown).slice(-2_000),
        recipient: (() => {
          const recipient = (raw.memoryProblemCreditOwed as Record<string, unknown>).recipient;
          if (!recipient || typeof recipient !== "object") return null;
          const value = recipient as Record<string, unknown>;
          return typeof value.conversationId === "string" && Number.isSafeInteger(value.seatEpoch)
            ? { conversationId: value.conversationId, seatEpoch: value.seatEpoch as number } : null;
        })(),
      } } : {}),
    seatEpoch: typeof raw.seatEpoch === "number" && Number.isSafeInteger(raw.seatEpoch) ? raw.seatEpoch : null,
    unreachableSince: isoOrNull(raw.unreachableSince),
    unreachableBacklogSince: isoOrNull(raw.unreachableBacklogSince),
    lastCheckAt: isoOrNull(raw.lastCheckAt),
    localFinishedLaneCursor: typeof raw.localFinishedLaneCursor === "string" && raw.localFinishedLaneCursor.length <= 200
      ? raw.localFinishedLaneCursor : null,
    ...(isoOrNull(raw.wakeDecidedSince) ? { wakeDecidedSince: isoOrNull(raw.wakeDecidedSince) } : {}),
    ...(typeof raw.quotaAlarmPending === "boolean" ? { quotaAlarmPending: raw.quotaAlarmPending } : {}),
    ...(typeof raw.lateLaunchAlarm === "boolean" ? { lateLaunchAlarm: raw.lateLaunchAlarm } : {}),
    ...(raw.quotaAlarm && typeof raw.quotaAlarm === "object" && "seatEpoch" in raw.quotaAlarm && "reason" in raw.quotaAlarm
      && typeof raw.quotaAlarm.seatEpoch === "number" && Number.isSafeInteger(raw.quotaAlarm.seatEpoch)
      && SEAT_QUOTA_WAIT_REASONS.some(reason => reason === (raw.quotaAlarm as { reason: unknown }).reason)
      ? { quotaAlarm: raw.quotaAlarm as SeatTickProjectState["quotaAlarm"] } : {}),
    ...(normalizeSeatWakeStop(raw.wakeStop) ? { wakeStop: normalizeSeatWakeStop(raw.wakeStop) } : {}),
    ...(normalizeSeatWakeStop(raw.authWakeStop) ? { authWakeStop: normalizeSeatWakeStop(raw.authWakeStop) } : {}),
    ...(typeof raw.checkErrorAlarmPending === "boolean" ? { checkErrorAlarmPending: raw.checkErrorAlarmPending } : {}),
    ...(typeof raw.checkErrorAlarmEpisodeActive === "boolean" ? { checkErrorAlarmEpisodeActive: raw.checkErrorAlarmEpisodeActive } : {}),
    ...(Number.isSafeInteger(raw.checkErrorAlarmVersion) && Number(raw.checkErrorAlarmVersion) >= 0 ? { checkErrorAlarmVersion: Number(raw.checkErrorAlarmVersion) } : {}),
    ...(raw.catchUpProgress && typeof raw.catchUpProgress === "object"
      && typeof (raw.catchUpProgress as Record<string, unknown>).key === "string"
      && isoOrNull((raw.catchUpProgress as Record<string, unknown>).from)
      && isoOrNull((raw.catchUpProgress as Record<string, unknown>).through)
      ? { catchUpProgress: { key: String((raw.catchUpProgress as Record<string, unknown>).key),
        from: String((raw.catchUpProgress as Record<string, unknown>).from), through: String((raw.catchUpProgress as Record<string, unknown>).through),
        covers: conversationIds((raw.catchUpProgress as Record<string, unknown>).covers),
        ...(typeof (raw.catchUpProgress as Record<string, unknown>).after === "string" ? { after: String((raw.catchUpProgress as Record<string, unknown>).after) } : {}) } } : {}),
    ...(Array.isArray(raw.itemsShown) ? { itemsShown: conversationIds(raw.itemsShown) } : {}),
    lastWakeAt: isoOrNull(raw.lastWakeAt),
    ...(lastTaskWakeAt ? { lastTaskWakeAt } : {}),
    lastWakeReasons: (Array.isArray(raw.lastWakeReasons) ? raw.lastWakeReasons : [])
      .filter((entry): entry is SeatTickWakeReasonKind => SEAT_TICK_WAKE_REASON_KINDS.includes(entry as SeatTickWakeReasonKind)),
    wakesWithoutChange,
    quietSince: isoOrNull(raw.quietSince),
    idleSince: isoOrNull(raw.idleSince),
    lastProposalAt: isoOrNull(raw.lastProposalAt),
    stalledSeen: (Array.isArray(raw.stalledSeen) ? raw.stalledSeen : [])
      .filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 100)
      .slice(0, 200),
    lastWakeFingerprint: typeof raw.lastWakeFingerprint === "string" ? raw.lastWakeFingerprint.slice(0, 200) : null,
    eventsThrough: eventsThrough(raw, legacy),
    outstandingWake: normalizeOutstandingWake(raw.outstandingWake),
    retiredWakes: normalizeRetiredWakes(raw.retiredWakes),
    releasedWake: normalizeReleasedWake(raw.releasedWake),
    pullRequestGap: normalizeSourceGap(raw.pullRequestGap),
    /* No legacy row ever carried a children run: the source and its row are
       both #1465, and the SQLite store is the only place they have lived. */
    childrenGap: null,
    /* Absent on every row from before #1465, and absent reads as empty: a
       project's children are all owed until a delivered wake names them. */
    harvestedChildren: conversationIds(raw.harvestedChildren),
    /* Absent on every row from before #1783 round two, and absent reads as
       empty: a seat that has been shown nothing is offered everything. */
    childrenShown: conversationIds(raw.childrenShown).slice(-SEAT_TICK_CHILDREN_SHOWN_LIMIT),
    /* Absent on every row from before #1799, and absent reads as empty: a seat
       that has been told nothing about its lanes is told about all of them. */
    announcedLanes: conversationIds(raw.announcedLanes),
    /* Absent on every row from before #2063, and absent reads as empty: a
       settled deploy nobody announced is announced. */
    announcedMaintenance: maintenanceAnnouncements(conversationIds(raw.announcedMaintenance)),
    announcedDeploys: conversationIds(raw.announcedDeploys).slice(-SEAT_TICK_ANNOUNCED_DEPLOYS_LIMIT),
    ...(typeof raw.formPageAfter === "string" && raw.formPageAfter.length > 0 && raw.formPageAfter.length <= 500 ? { formPageAfter: raw.formPageAfter } : {}),
    ...(isoOrNull(raw.deployResumeThrough) ? { deployResumeThrough: isoOrNull(raw.deployResumeThrough)! } : {}),
    /* Absent on every row from before #2030: a seat remembered as having been
       shown no note is shown it. */
    ...(typeof raw.autonomyShown === "string" ? { autonomyShown: raw.autonomyShown } : {}),
    ...(typeof raw.ordersShown === "string" ? { ordersShown: raw.ordersShown } : {}),
    ...(typeof raw.turboShown === "string" ? { turboShown: raw.turboShown } : {}),
    ...(typeof raw.autonomySummaryFor === "string" ? { autonomySummaryFor: raw.autonomySummaryFor } : {}),
    ...(noteRevision(raw.noteShown) === undefined ? {} : { noteShown: noteRevision(raw.noteShown) }),
    /* Absent reads as empty: a stall no wake is remembered naming keeps its
       place ahead of the unstarted tasks. */
    ...(conversationIds(raw.reportedStalls).length > 0
      ? { reportedStalls: conversationIds(raw.reportedStalls) }
      : {}),
  };
}

function readFile(filePath: string): SeatTickStateFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { version: SEAT_TICK_STATE_VERSION, projects: {} };
    const file = parsed as Partial<SeatTickStateFile>;
    const legacy = !(typeof file.version === "number" && file.version >= SEAT_TICK_STATE_VERSION);
    const projects = (file.projects ?? {}) as Record<string, unknown>;
    return {
      version: SEAT_TICK_STATE_VERSION,
      projects: Object.fromEntries(Object.entries(projects).map(([project, row]) => [project, normalizeRow(row, legacy)])),
    };
  } catch {
    return { version: SEAT_TICK_STATE_VERSION, projects: {} };
  }
}

/**
 * The row a check should start from.
 *
 * A seat epoch that moved means a rotation happened: the successor inherits the
 * clock but none of the predecessor's JUDGEMENT, so its stall memory, the record
 * of which children a landed wake showed it (#1783 round two), its retry-guard
 * counters and the reasons it was last woken for start empty. That is the whole
 * handover — the incoming seat is ticking without anyone configuring it, and it
 * is not carrying a record of wakes it never received. The showings matter most
 * for the child that can never change again, a host dead over an open turn:
 * carried across the rotation, its token would answer "unchanged" to every
 * successor for ever and the stall would be told to nobody.
 *
 * Three things are not the seat's, and survive:
 *
 * - The event cursor, which is a fact about the journal: re-relaying a
 *   predecessor's whole history to a fresh successor would bury the events that
 *   arrived after it sat down.
 * - The wake and proposal stamps, which are the project's bounds. A rotation
 *   that cleared them would let a successor be woken minutes after its
 *   predecessor was — a bypass of the hourly bound, and one an operator
 *   rotating a seat by hand could trip repeatedly.
 * - The outstanding wake, which is a payload the runtime is still holding for
 *   the PREDECESSOR. It survives so the successor's first check is what takes
 *   it back; dropping it here would leave it addressed to a seat nothing is
 *   watching any more. Its retired siblings (#1594) survive for exactly that
 *   reason and no other: they no longer fence anything, and the only thing
 *   still asking their holders what became of them is this project's check.
 * - The run of failures of an evidence source (#1298), which is a fact about
 *   `gh` and the machine it runs on. A rotation does not fix a missing
 *   credential, so clearing it here would re-report the same outage to the
 *   board and put the read back on the five-minute retry it had outgrown. The
 *   children source's run (#1465) is the same kind of fact about the registry
 *   and the ledgers, and survives for the same reason.
 * - The harvest cursor (#1465), for the same reason as the event cursor: it
 *   records which finished children the PROJECT was already told about, and
 *   re-announcing every one of them to a successor would bury the child that
 *   finished after it sat down.
 * - The report ledger (docs/design/orchestrator-reports.md §5.1): the outcomes
 *   and asks the report log is still owed, and the digest's memory of the last
 *   report. What a predecessor left unreported is the successor's to report;
 *   a rotation that cleared it would lose exactly the outcomes the operator
 *   reads the log for.
 */
// The watchdog clock belongs to one recipient epoch. A successor starts its
// own clock when work is decided, while the uncredited backlog stays owed.
export function seatTickStateForEpoch(row: SeatTickProjectState, seatEpoch: number | null): SeatTickProjectState {
  if (row.seatEpoch === seatEpoch) return row;
  const itemsShown = row.itemsShown?.filter(version => isReminderVersion(version)
    || version.startsWith(SEAT_AGENDA_VERSION_PREFIX) || version.startsWith("child-ledger:missing:")
    || version.startsWith("release-settled:"));
  return {
    ...emptySeatTickState(),
    seatEpoch,
    ...(row.quotaAlarmPending !== undefined ? { quotaAlarmPending: row.quotaAlarmPending } : {}),
    ...(row.lateLaunchAlarm !== undefined ? { lateLaunchAlarm: row.lateLaunchAlarm } : {}),
    ...(row.wakeStop ? { wakeStop: row.wakeStop } : {}),
    ...(row.authWakeStop ? { authWakeStop: row.authWakeStop } : {}),
    ...(row.checkErrorAlarmPending !== undefined ? { checkErrorAlarmPending: row.checkErrorAlarmPending } : {}),
    ...(row.checkErrorAlarmEpisodeActive !== undefined ? { checkErrorAlarmEpisodeActive: row.checkErrorAlarmEpisodeActive } : {}),
    ...(row.checkErrorAlarmVersion !== undefined ? { checkErrorAlarmVersion: row.checkErrorAlarmVersion } : {}),
    ...(row.catchUpProgress ? { catchUpProgress: row.catchUpProgress } : {}),
    autoRotation: row.autoRotation,
    hostRecovery: row.hostRecovery,
    hostRecoveryAlarm: row.hostRecoveryAlarm,
    wakeResponse: row.wakeResponse?.seatEpoch === seatEpoch ? row.wakeResponse : undefined,
    authIncident: row.authIncident,
    authNoticesOwed: row.authNoticesOwed,
    authTelegramOwed: row.authTelegramOwed,
    authCardsOwed: row.authCardsOwed,
    authCredentialObserved: row.authCredentialObserved,
    diskPressureShown: row.diskPressureShown,
    ...(row.telegramFailuresShown?.length ? { telegramFailuresShown: row.telegramFailuresShown } : {}),
    ...(row.memoryProblemCreditOwed ? { memoryProblemCreditOwed: row.memoryProblemCreditOwed } : {}),
    eventsThrough: row.eventsThrough,
    localFinishedLaneCursor: row.localFinishedLaneCursor ?? null,
    lastWakeAt: row.lastWakeAt,
    ...(row.lastTaskWakeAt ? { lastTaskWakeAt: row.lastTaskWakeAt } : {}),
    ...(row.formPageAfter ? { formPageAfter: row.formPageAfter } : {}),
    ...(row.deployResumeThrough ? { deployResumeThrough: row.deployResumeThrough } : {}),
    ...(itemsShown?.length ? { itemsShown } : {}),
    lastProposalAt: row.lastProposalAt,
    outstandingWake: row.outstandingWake,
    retiredWakes: row.retiredWakes ?? [],
    releasedWake: row.releasedWake ?? null,
    pullRequestGap: row.pullRequestGap,
    childrenGap: row.childrenGap,
    announcedMaintenance: row.announcedMaintenance,
    harvestedChildren: row.harvestedChildren,
    ...(row.reportsOwed ? { reportsOwed: row.reportsOwed } : {}),
    ...(row.reportsAcknowledged ? { reportsAcknowledged: row.reportsAcknowledged } : {}),
    ...(row.reportsOwedDropped ? { reportsOwedDropped: row.reportsOwedDropped } : {}),
    ...(row.reportSeenAt !== undefined ? { reportSeenAt: row.reportSeenAt } : {}),
    ...(row.reportFingerprint !== undefined ? { reportFingerprint: row.reportFingerprint } : {}),
    ...(row.checkFingerprint !== undefined ? { checkFingerprint: row.checkFingerprint } : {}),
    accounting: row.accounting,
  };
}

/** The stored event cursor behind a row that may carry an unpublished seal. */
export function seatTickDurableCursor(row: SeatTickProjectState): number | null {
  return row.accounting?.durableEventsThrough === undefined ? row.eventsThrough : row.accounting.durableEventsThrough;
}

/**
 * Move a check's row onto the stored revision it will be written over.
 *
 * Child accounting, upkeep and the check's own notices all advance the
 * project's revision. `opening` is the row as it was stored at the revision
 * `state` carries; without it, `state` itself stands for that row. A field
 * another writer moved since comes from storage and every other field keeps
 * what this check decided. Moved wake custody means the settlement this check
 * made is out of date, so the check has to start again.
 */
export function seatTickStateAtRevision(state: SeatTickProjectState, stored: SeatTickProjectState,
  opening: SeatTickProjectState = state): SeatTickProjectState {
  if (!state.accounting || stored.accounting?.revision === state.accounting.revision) return state;
  if (!isDeepStrictEqual(stored.outstandingWake, opening.outstandingWake)
    || !isDeepStrictEqual(stored.retiredWakes, opening.retiredWakes)
    || stored.lastWakeAt !== opening.lastWakeAt || stored.eventsThrough !== seatTickDurableCursor(opening)) {
    throw new StateSnapshotChangedError();
  }
  const before = seatTickStateForEpoch(opening, state.seatEpoch) as unknown as Record<string, unknown>;
  const after = seatTickStateForEpoch(stored, state.seatEpoch) as unknown as Record<string, unknown>;
  const moved = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(field => !isDeepStrictEqual(before[field], after[field]));
  return { ...state, ...Object.fromEntries(moved.map(field => [field, after[field]])) };
}

function accountingFilename(filePath: string): string {
  return filePath === seatTickStatePath() ? path.join(path.dirname(filePath), "state.sqlite") : `${filePath}.sqlite`;
}

function accountingFor(project: string, filePath: string): SeatTickAccounting {
  const accounting = new SeatTickAccounting(accountingFilename(filePath), project);
  accounting.migrateLegacy(filePath, (raw, version) => normalizeRow(raw, version !== 2));
  return accounting;
}

export function readSeatTickState(project: string, filePath = seatTickStatePath()): SeatTickProjectState {
  return accountingFor(project, filePath).readState();
}

/**
 * The row as it stands, for a reader that must leave the store as it found it
 * (#1672). {@link readSeatTickState} is a check's read: it imports a legacy
 * row and mints the project's accounting row when there is none, which is
 * right for the tick and wrong for a diagnostic surface that can be asked
 * about any name. This answers from the accounting row when one exists, from
 * the legacy file when only that has the project, and empty otherwise — and
 * writes no row in any of the three cases.
 */
export function peekSeatTickState(project: string, filePath = seatTickStatePath()): SeatTickProjectState {
  const accounting = new SeatTickAccounting(accountingFilename(filePath), project);
  if (accounting.row()) return accounting.readState();
  return readFile(filePath).projects[project] ?? emptySeatTickState();
}

export function readSeatTickStateFile(filePath = seatTickStatePath()): Record<string, SeatTickProjectState> {
  for (const project of Object.keys(readFile(filePath).projects)) accountingFor(project, filePath);
  const filename = accountingFilename(filePath);
  const accounting = new SeatTickAccounting(filename, "");
  return Object.fromEntries(accounting.collection.snapshot().flatMap((row) => row.kind === "project"
    ? [[row.project, { ...row.state, accounting: { filename, revision: row.revision, gap: row.gap } }]] : []));
}

/** Conditional project write. The legacy JSON is retained byte-for-byte. */
export function writeSeatTickState(project: string, row: SeatTickProjectState, filePath = seatTickStatePath()): void {
  const accounting = accountingFor(project, filePath);
  accounting.writeState(row.accounting ? row : { ...row, accounting: accounting.readState().accounting });
}
