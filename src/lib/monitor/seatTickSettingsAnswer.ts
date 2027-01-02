import { projectNamesIn } from "@/lib/projects/projectName";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { turboActive } from "./turbo";
import { SEAT_TICK_DELIVERY_ALARM_MS, seatTickCheckErrorAlarm, seatTickDeliveryAlarm, type SeatTickCheckErrorAlarm, type SeatTickDeliveryAlarm } from "./seatTickWatchdog";
import { curationAnswer, readCurationPanel, type CurationAnswer } from "@/lib/memory/curation/answer";
import { autonomyActive, proactiveActive, type AutonomySetting } from "./autonomy";
import { viewerOwnProjectKeys } from "./seatTickSources";
import { releaseStatus, type ReleaseStatus } from "@/lib/release/answer";
import { RELEASE_DEFAULTS, type ReleaseSetting } from "@/lib/release/settings";
import { agentRegistry } from "@/lib/agent/registry";
import { orchestratorSeatForCurrentProject } from "@/lib/orchestrator/seatProjectIdentity";
import { contextWindowPolicyFor } from "@/lib/orchestrator/contextPolicy";
import { AUTO_ROTATE_DEFAULT_AGE_HOURS, AUTO_ROTATE_DEFAULT_PERCENT, AUTO_ROTATE_MAX_AGE_HOURS, autoRotateMaxAgeHours } from "./seatTickSettings";
import { autoRotationCompactionClamp, autoRotationRetryAt, type AutoRotationAttempt, type SeatAutoRotationState } from "./seatAutoRotation";
import { boardMaintenanceAnswer, type BoardMaintenanceAnswer } from "@/lib/boardMaintenance/answer";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { SEAT_TICK_INTERVAL_ELIGIBILITY, seatTickSettingsCardText } from "./cards";
import { readSeatTickAlarmRecords, readSeatTickRecords, SEAT_TICK_RUN_HISTORY } from "./journalStore";
import { SEAT_TICK_WAKE_INTERVAL_MS, seatTickPolicy, seatTickSettingsCardDetail } from "./seatTick";
import {
  defaultSeatTickSettings,
  effectiveSeatTickSettings,
  seatTickDefaultInterval,
  readSeatTickSettings,
  type SeatTickSettings,
  type SeatTickSettingsActor,
} from "./seatTickSettings";
import { peekSeatTickState } from "./seatTickState";
import type { SeatTickProjectState, SeatTickRunRecord, SeatTickWakeReasonKind } from "./types";

/**
 * One project's seat tick as a browser control needs to read it (#1681): the
 * CONFIGURED settings, which are editable, beside the ACTUAL state, which is
 * not.
 *
 * Three properties this module exists to keep, all of them the issue's:
 *
 * - **One settings model.** The configured half is
 *   {@link readSeatTickSettings} and {@link effectiveSeatTickSettings} — the
 *   same record and the same reading the `seat_tick_settings` tool and every
 *   check use. Nothing here holds a second copy of what a tick setting is.
 * - **Enabled is never healthy.** The actual half comes from the persisted row
 *   ({@link peekSeatTickState}) and the tick's own journal, and it is reported
 *   as separate facts rather than folded into the settings. A tick that is on
 *   and has not checked in fifteen minutes has to be readable as both.
 * - **A value the Viewer does not have reads as unknown.** `state` is null for
 *   a project the tick has never recorded, and every instant on it may be
 *   null. Nothing here computes an age, a next wake or a health verdict from
 *   an absent fact; the client renders the nulls as the word.
 *
 * Inert by construction: the row is PEEKED, so asking about a name nobody has
 * ticked mints no accounting row, and nothing in here writes, ends a send or
 * asks the runtime host. The heavier per-attempt reading stays where it
 * already lives — `GET /api/monitor/seat-tick` — and this answer only links to
 * it.
 */

/** Three missed checks: past this, the tick itself may be down rather than
    merely quiet. At the default five-minute cadence it is the issue's fifteen
    minutes, and it is derived from the policy rather than restated, so a
    Viewer running a different cadence reports its own number. */
const STALE_CHECKS = 3;

export interface SeatTickActualState {
  deliveryAlarm?: SeatTickDeliveryAlarm | null;
  /** When a check last decided anything for this project. */
  lastCheckAt: string | null;
  lastWakeAt: string | null;
  lastWakeReasons: SeatTickWakeReasonKind[];
  /**
   * A prepared wake the tick has yet to settle. `dispatch` is
   * the admission state only — never the token, which is a durable credential
   * for the one controller allowed inside transport.
   */
  outstandingWake: {
    preparedAt: string | null;
    dispatch: "active" | "refused" | "returned" | null;
    /** The host queued this attempt. Expect reconciliation by the next check. */
    confirmingUntil?: string;
  } | null;
  /** Reason kinds whose wakes have changed nothing often enough for the retry
      guard to hold them back, with the run each has reached. */
  retryGuard: Array<{ kind: SeatTickWakeReasonKind; wakes: number }>;
  /** An evidence source failing since `since`; the reasons resting on it are
      withdrawn while it stands. */
  sourceGap: { source: "pull-requests" | "children"; gap: string; since: string } | null;
  /** The accounting import's own gap. A blocked import refuses every prepare,
      so nothing is woken until the legacy file is fixed. */
  accountingGap: string | null;
}

/** The newest check this project recorded. Bounded fields only: the verdict,
    why it woke, what became of the send and the one publication-safe clause
    the journal keeps. */
export interface SeatTickLastRun {
  at: string;
  verdict: SeatTickRunRecord["verdict"];
  reasons: SeatTickWakeReasonKind[];
  delivery: { outcome: string } | null;
  detail: string | null;
}

export interface SeatTickSettingsAnswer {
  checkErrorAlarm?: SeatTickCheckErrorAlarm;
  autonomy?: { active: boolean; until: string | null; startedAt: string | null; episode: AutonomySetting | null; proactive?: { enabled: boolean } };
  /** Added by the settings route (docs/design/turbo-mode.md §2.1). */
  turbo?: import("./turboRuntime").TurboAnswer;
  /** Added by the settings route for the panel: the operator's orders in force
      (docs/design/operator-decisions-table.md §3.9). Null items could not be read. */
  orders?: { items: import("@/lib/decisions/orderTypes").OrderView[] | null };
  release?: Partial<ReleaseSetting> & typeof RELEASE_DEFAULTS & { available: boolean; status: ReleaseStatus };
  autoRotate?: { enabled: boolean; thresholdPercent: number; defaultPercent: number; minPercent: number; maxPercent: number;
    /** Hours after which the seat conversation rotates at an idle moment; 0 is off.
        Optional because an answer from an older server lacks these fields. */
    maxAgeHours?: number; defaultAgeHours?: number; maxAgeLimit?: number;
    /** Claude compacts this seat below the threshold, so the trigger sits under its compaction point. */
    compaction?: { compactAtTokens: number; rotateAtTokens: number } | null;
    windowKnown: boolean | null; lastAttempt: (AutoRotationAttempt & { nextAttemptAt: string }) | null;
    setBy: SeatTickSettingsActor | null; updatedAt: string | null; why: string | null };
  /** Panel-only; omitted from the closed switch reading. */
  maintenance?: BoardMaintenanceAnswer;
  view?: "summary";
  switchState?: { autonomy: { active: boolean; until: string | null }; turbo: { active: boolean; until: string | null; paid: boolean } };
  curation?: CurationAnswer;
  project: string;
  /** Whether this request wrote the record. A read, and a change with no
      fields, answer false — as the tool's does. */
  changed: boolean;
  at: string;
  /** Who a change from this request is recorded as. Server-derived; a body
      cannot name it. */
  actor: SeatTickSettingsActor;
  /** The stored record, read back after any write. */
  settings: SeatTickSettings;
  /** The record as a check reads it, with its expiry already applied. */
  effective: {
    enabled: boolean;
    wakeIntervalMinutes: number;
    reason: string | null;
    monitorPrompt: string | null;
    until: string | null;
    isDefault: boolean;
    /** Whether anyone has ever written this project's row. */
    configured: boolean;
    /** Whether the reading above is the default again because an expiry
        passed. */
    lapsed: boolean;
    updatedAt: string | null;
  };
  /** What a project nobody configured runs on, so the control can show what
      Restore default restores before it is pressed. */
  defaults: SeatTickSettings;
  defaultWakeIntervalMinutes: number;
  monitorPromptLength: number;
  /** The board card these settings stand under, in the card's own words, or
      null while the project is on the default. */
  cardText: string | null;
  policy: {
    /** How often a check runs at all; null when checks are off in this Viewer. */
    checkIntervalMinutes: number | null;
    /** How old a last check may be before the tick reads as stale rather than
        quiet; null when checks are off. */
    staleAfterMinutes: number | null;
    /** Fruitless wakes of one reason before the guard holds it back. */
    retryGuardWakes: number;
    /** Absent in older Viewer responses; current answers always explain eligibility. */
    intervalEligibility?: string;
  };
  /** The tick's own record for this project, or null when it has never
      recorded one — which is an unknown, not a quiet tick. */
  state: SeatTickActualState | null;
  /** Why the row could not be read, when it could not. The settings still
      answer: one unreadable store must not take the controls away. */
  stateError: string | null;
  lastRun: SeatTickLastRun | null;
  /**
   * The newest check that actually SENT something, and what became of it.
   *
   * Separate from {@link lastRun} because the newest check is usually quiet:
   * reading the last delivery off it would report "no delivery" for a project
   * whose wake landed ten minutes ago.
   */
  lastDelivery: { at: string; outcome: string } | null;
  journalError: string | null;
}

/** The alarm reads the last three completed
    checks; the rest of the window absorbs reconciliation rows between them. */
const SKIP_JOURNAL_ALARM_RECORDS = 30;

export interface SeatTickSettingsAnswerPorts {
  summary?: boolean;
  /** Read only the compact tail the check-error alarm needs (timing rows
      unread, {@link SKIP_JOURNAL_ALARM_RECORDS} rows at most) and leave the
      run and delivery summaries unread: `lastRun` stays null and `journalError`
      says so, which the client words as unknown rather than as a quiet tick.
      The alarm is still computed, so a tick whose last checks failed never
      reads as healthy. An unreadable tail throws: the caller then sends no
      answer, because an answer without the alarm would claim health. For an
      answer carried on a poll that must stay cheap. */
  skipJournal?: boolean;
  curation?: typeof curationAnswer;
  now?: () => number;
  settings?: typeof readSeatTickSettings;
  readState?: (project: string) => SeatTickProjectState;
  records?: (limit: number) => SeatTickRunRecord[];
  policy?: typeof seatTickPolicy;
}

/**
 * Whether the tick has recorded anything at all for this project.
 *
 * A peeked row for a name nobody has ticked is the EMPTY row, and reporting
 * its nulls as facts would read as "checked never, woken never" — which is a
 * claim about a tick that may simply never have looked. Unknown is the honest
 * answer, so the empty row has to stay distinguishable from a real one.
 */
function recorded(row: SeatTickProjectState): boolean {
  return row.seatEpoch !== null
    || row.lastCheckAt !== null
    || row.lastWakeAt !== null
    || row.eventsThrough !== null
    || row.outstandingWake !== null
    || row.accounting !== undefined;
}

/** The host can queue a wake even for an idle seat. Allow one check for its
    receipt, up to the existing alarm. Match the initial attempt here so the
    compact seat poll can omit the journal and both identifiers. */
function confirmationDeadline(
  row: SeatTickProjectState, records: readonly SeatTickRunRecord[], checkIntervalMs: number | undefined, now: number,
): string | undefined {
  const wake = row.outstandingWake;
  if (!checkIntervalMs || !wake?.preparedAt || wake.preparationTimeUnknown || !wake.operationId || wake.recovery) return;
  const dispatch = wake.dispatch;
  if (dispatch?.state !== "returned" || dispatch.uncertain || dispatch.reason || dispatch.legacy) return;
  const latest = records.at(-1);
  if (wake.seatEpoch !== row.seatEpoch || latest?.seatEpoch !== wake.seatEpoch || latest.at !== wake.preparedAt
    || (latest.verdict !== "wake" && latest.verdict !== "proactive") || latest.delivery?.clientMessageId !== wake.clientMessageId
    || (latest.delivery.outcome !== "queued" && latest.delivery.outcome !== "delivering")) return;
  // Reconciliation can record an uncertain result before the same check
  // appends its initial "queued" outcome.
  if (records.some(entry => entry.at === wake.preparedAt && entry.delivery?.clientMessageId === wake.clientMessageId
    && entry.verdict === "uncertain")) return;
  const start = Date.parse(wake.preparedAt);
  const alarmAt = Date.parse(row.wakeDecidedSince ?? wake.preparedAt) + SEAT_TICK_DELIVERY_ALARM_MS;
  const until = Math.min(start + checkIntervalMs, alarmAt);
  return start <= now && now < until ? new Date(until).toISOString() : undefined;
}

function actualState(row: SeatTickProjectState, retryGuardWakes: number, now: number, confirmingUntil?: string): SeatTickActualState {
  const guarded = Object.entries(row.wakesWithoutChange ?? {})
    .flatMap(([kind, wakes]) => (kind !== "interval" && typeof wakes === "number" && wakes >= retryGuardWakes
      ? [{ kind: kind as SeatTickWakeReasonKind, wakes }]
      : []));
  /* One gap, the one an operator would look at first: the pull-request source
     withdraws a named obligation, the children source withdraws a harvest. */
  const gap = row.pullRequestGap
    ? { source: "pull-requests" as const, gap: row.pullRequestGap.gap, since: row.pullRequestGap.since }
    : row.childrenGap
      ? { source: "children" as const, gap: row.childrenGap.gap, since: row.childrenGap.since }
      : null;
  return {
    deliveryAlarm: seatTickDeliveryAlarm(row, now),
    lastCheckAt: row.lastCheckAt,
    lastWakeAt: row.lastWakeAt,
    lastWakeReasons: [...(row.lastWakeReasons ?? [])],
    outstandingWake: row.outstandingWake
      ? { preparedAt: row.outstandingWake.preparedAt ?? null, dispatch: row.outstandingWake.dispatch?.state ?? null, confirmingUntil }
      : null,
    retryGuard: guarded,
    sourceGap: gap,
    accountingGap: row.accounting?.gap ?? null,
  };
}

/**
 * The whole answer, for a project named canonically by the caller.
 *
 * Each store is read in its own try: an unreadable row or journal reports as
 * null beside its error, and the settings still answer. The settings read is
 * the one failure the caller has to handle, because without it there is
 * nothing to show and nothing to edit.
 */
export function seatTickSettingsAnswer(
  project: string,
  changed: boolean,
  actor: SeatTickSettingsActor,
  ports: SeatTickSettingsAnswerPorts = {},
): SeatTickSettingsAnswer {
  const now = (ports.now ?? Date.now)();
  /* Read back from the record: what a later check will read, never the echo of
     what a caller sent. */
  const { fieldEdits: _fieldEdits, ...settings } = (ports.settings ?? readSeatTickSettings)(project);
  const effective = effectiveSeatTickSettings(settings, now, SEAT_TICK_WAKE_INTERVAL_MS);
  const policy = (ports.policy ?? seatTickPolicy)();
  const checkIntervalMinutes = policy ? Math.max(1, Math.round(policy.checkIntervalMs / 60_000)) : null;
  const retryGuardWakes = policy?.retryGuard ?? 2;

  let own: SeatTickRunRecord[] = [];
  let lastRun: SeatTickLastRun | null = null;
  let lastDelivery: { at: string; outcome: string } | null = null;
  let journalError: string | null = null;
  let checkErrorAlarm: SeatTickCheckErrorAlarm | null = null;
  if (ports.skipJournal) {
    journalError = "the tick's journal was not read for this answer";
    const tail = ports.records ? ports.records(SKIP_JOURNAL_ALARM_RECORDS) : readSeatTickAlarmRecords(SKIP_JOURNAL_ALARM_RECORDS, undefined, project);
    own = tail.filter((entry) => entry.project === project);
    checkErrorAlarm = seatTickCheckErrorAlarm(own);
  } else try {
    own = (ports.records ? ports.records(SEAT_TICK_RUN_HISTORY) : readSeatTickRecords(SEAT_TICK_RUN_HISTORY, undefined, project)).filter((entry) => entry.project === project);
    checkErrorAlarm = seatTickCheckErrorAlarm(own);
    const record = own.at(-1) ?? null;
    lastRun = record
      ? {
        at: record.at,
        verdict: record.verdict,
        reasons: [...record.reasons],
        delivery: record.delivery ? { outcome: record.delivery.outcome } : null,
        detail: record.detail,
      }
      : null;
    const sent = [...own].reverse().find((entry) => entry.delivery !== null) ?? null;
    lastDelivery = sent?.delivery ? { at: sent.at, outcome: sent.delivery.outcome } : null;
  } catch (error) {
    journalError = error instanceof Error ? error.message : "the tick's journal could not be read";
  }

  let autoAttempt: AutoRotationAttempt | undefined;
  let autoState: SeatAutoRotationState | undefined;
  let state: SeatTickActualState | null = null;
  let stateError: string | null = null;
  try {
    const row = (ports.readState ?? peekSeatTickState)(project);
    autoAttempt = row.autoRotation?.lastAttempt;
    autoState = row.autoRotation;
    state = recorded(row) ? actualState(row, retryGuardWakes, now, confirmationDeadline(row, own, policy?.checkIntervalMs, now)) : null;
  } catch (error) {
    stateError = error instanceof Error ? error.message : "the tick's record could not be read";
  }

  if (ports.summary) {
    // Read only the persisted schedule and health above. No curation, account
    // catalogs, maintenance runs, release status or monitor/episode histories.
    const { enabled, wakeIntervalMinutes, reason, until, updatedAt, setBy } = settings;
    return {
      view: "summary", project, changed, at: new Date(now).toISOString(), actor,
      settings: { project, enabled, wakeIntervalMinutes, reason, until, updatedAt, setBy, monitorPrompt: null },
      effective: { enabled: effective.enabled, wakeIntervalMinutes: Math.round(effective.wakeIntervalMs / 60_000),
        reason: effective.reason, until: effective.until, updatedAt: effective.updatedAt,
        isDefault: effective.isDefault, configured: effective.configured, lapsed: effective.lapsed, monitorPrompt: null },
      defaults: defaultSeatTickSettings(project),
      defaultWakeIntervalMinutes: Math.round(seatTickDefaultInterval(project, SEAT_TICK_WAKE_INTERVAL_MS) / 60_000),
      monitorPromptLength: settings.monitorPrompt?.length ?? 0, cardText: null,
      policy: { checkIntervalMinutes, staleAfterMinutes: checkIntervalMinutes === null ? null : checkIntervalMinutes * STALE_CHECKS,
        retryGuardWakes, intervalEligibility: SEAT_TICK_INTERVAL_ELIGIBILITY },
      switchState: {
        autonomy: { active: autonomyActive(settings.autonomy, now), until: settings.autonomy?.until ?? null },
        turbo: { active: turboActive(effective.turbo, now), until: effective.turbo?.until ?? null, paid: effective.turbo?.credits.approved ?? false },
      },
      state, stateError, lastRun, lastDelivery, journalError,
      ...(checkErrorAlarm ? { checkErrorAlarm } : {}),
    };
  }
  const active = orchestratorSeatForCurrentProject(project).active;
  const conversation = active?.conversationId ? agentRegistry().conversation(active.conversationId as never) : null;
  const seatEngine = conversation?.engine ?? active?.engine ?? null;
  const seatModel = conversation?.generations.at(-1)?.launchProfile?.model ?? active?.model ?? null;
  const thresholdPercent = settings.autoRotate?.thresholdPercent ?? AUTO_ROTATE_DEFAULT_PERCENT;
  return {
    ...(checkErrorAlarm ? { checkErrorAlarm } : {}),
    autonomy: { active: autonomyActive(settings.autonomy, now), until: settings.autonomy?.until ?? null, startedAt: settings.autonomy?.startedAt ?? null, episode: effective.autonomy ?? null, proactive: { enabled: effective.enabled && proactiveActive(effective.autonomy, now) } },
    release: { ...RELEASE_DEFAULTS, ...settings.release, available: viewerOwnProjectKeys().includes(project), status: releaseStatus(project) },
    autoRotate: { enabled: settings.autoRotate?.enabled ?? false, thresholdPercent,
      defaultPercent: AUTO_ROTATE_DEFAULT_PERCENT, minPercent: 50, maxPercent: 90,
      maxAgeHours: autoRotateMaxAgeHours(settings.autoRotate), defaultAgeHours: AUTO_ROTATE_DEFAULT_AGE_HOURS, maxAgeLimit: AUTO_ROTATE_MAX_AGE_HOURS,
      compaction: active ? autoRotationCompactionClamp(autoState, seatEngine, seatModel, thresholdPercent) : null,
      windowKnown: active ? contextWindowPolicyFor(seatEngine, seatModel) !== null : null,
      lastAttempt: autoAttempt?.state === "failed" ? { ...autoAttempt, nextAttemptAt: autoRotationRetryAt(autoAttempt) } : null,
      setBy: settings.autoRotate?.setBy ?? null, updatedAt: settings.autoRotate?.updatedAt ?? null, why: settings.autoRotate?.why ?? null },
    curation: (ports.curation ?? curationAnswer)(project, effective, now),
    maintenance: boardMaintenanceAnswer(project, effective, { now, lastCheckAt: state?.lastCheckAt ?? null, checkIntervalMs: policy?.checkIntervalMs ?? null }),
    project,
    changed,
    at: new Date(now).toISOString(),
    actor,
    settings,
    effective: {
      enabled: effective.enabled,
      wakeIntervalMinutes: Math.round(effective.wakeIntervalMs / 60_000),
      reason: effective.reason,
      monitorPrompt: effective.monitorPrompt,
      until: effective.until,
      isDefault: effective.isDefault,
      configured: effective.configured,
      lapsed: effective.lapsed,
      updatedAt: effective.updatedAt,
    },
    defaults: defaultSeatTickSettings(project),
    defaultWakeIntervalMinutes: Math.round(seatTickDefaultInterval(project, SEAT_TICK_WAKE_INTERVAL_MS) / 60_000),
    monitorPromptLength: settings.monitorPrompt?.length ?? 0,
    /* The card the board carries while this stands, composed from the same
       helper the check composes it with. Null on the default, where there is
       no card to raise. */
    cardText: !isLegatusProject(project) && effective.configured && !effective.isDefault
      ? seatTickSettingsCardText({
        project,
        nameOf: projectNamesIn([project, effective.setBy?.project], operatorLocale() ?? "uk"),
        detail: seatTickSettingsCardDetail(effective),
        reason: effective.reason,
        until: effective.until,
        setBy: effective.setBy,
        updatedAt: effective.updatedAt,
        schedule: { enabled: effective.enabled, wakeIntervalMinutes: Math.round(effective.wakeIntervalMs / 60_000) },
        locale: operatorLocale() ?? "uk",
        timeZone: operatorTimeZone() ?? undefined,
      })
      : null,
    policy: {
      checkIntervalMinutes,
      staleAfterMinutes: checkIntervalMinutes === null ? null : checkIntervalMinutes * STALE_CHECKS,
      retryGuardWakes,
      intervalEligibility: SEAT_TICK_INTERVAL_ELIGIBILITY,
    },
    state,
    stateError,
    lastRun,
    lastDelivery,
    journalError,
  };
}

/** The HTTP reader awaits curation while synchronous callers retain their
 * contract. Re-read settings after yielding so a concurrent edit cannot make
 * the controls disagree with the curation answer. */
export async function seatTickSettingsAnswerCooperatively(
  project: string, changed: boolean, actor: SeatTickSettingsActor,
  signal?: AbortSignal, ports: SeatTickSettingsAnswerPorts = {},
): Promise<SeatTickSettingsAnswer> {
  signal?.throwIfAborted();
  const readSettings = ports.settings ?? readSeatTickSettings;
  const { now, settings, curation } = await readCurationPanel(project, readSettings(project), readSettings,
    { budget: 5000, wakeIntervalMs: SEAT_TICK_WAKE_INTERVAL_MS, signal, now: ports.now });
  return seatTickSettingsAnswer(project, changed, actor, { ...ports, now: () => now, settings: () => settings, curation: () => curation });
}

/** Where Claude compacts the project's current seat, when that moves the rotation trigger under the threshold. */
export function autoRotationCompactionAnswer(project: string, thresholdPercent: number): { compaction?: { compactAtTokens: number; rotateAtTokens: number } } {
  const active = orchestratorSeatForCurrentProject(project).active;
  if (!active) return {};
  const conversation = active.conversationId ? agentRegistry().conversation(active.conversationId as never) : null;
  const clamp = autoRotationCompactionClamp(peekSeatTickState(project).autoRotation, conversation?.engine ?? active.engine ?? null,
    conversation?.generations.at(-1)?.launchProfile?.model ?? active.model ?? null, thresholdPercent);
  return clamp ? { compaction: clamp } : {};
}

/** Compact tool reads include a failure only; successful attempts stay in the journal. */
export function autoRotationFailureAnswer(project: string): { lastAttempt?: { startedAt: string; error: string | null; nextAttemptAt: string } } {
  const attempt = peekSeatTickState(project).autoRotation?.lastAttempt;
  return attempt?.state === "failed" ? { lastAttempt: { startedAt: attempt.startedAt, error: attempt.error ?? null,
    nextAttemptAt: autoRotationRetryAt(attempt) } } : {};
}
