import type { BoardMaintenanceAnswer } from "@/lib/boardMaintenance/answer";
import type { MaintenanceFailureKind } from "@/lib/boardMaintenance/types";
import type { MessageKey, TFunction } from "@/lib/i18n";
import type { SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";
import type { SeatTickWakeReasonKind } from "@/lib/monitor/types";

/*
 * What the seat tick control SAYS, as a pure function of the settings answer
 * (#1681). Shared unchanged by the desktop chip and popover and by the phone's
 * row and sheet, so the two surfaces cannot word one tick two ways.
 *
 * The whole point of this module is the separation the issue asks for:
 *
 *   - the CHIP FACE is the configured schedule and nothing else — «hourly»,
 *     «off», «5 min». It never moves because the tick is unhealthy.
 *   - the DOT is the actual state and nothing else. It never moves because the
 *     schedule changed.
 *
 * So an enabled tick that has not checked in three cadences reads as enabled
 * AND stale, in one line, with neither fact borrowing the other's words. And a
 * fact the Viewer does not have is the word «unknown», never an age computed
 * from a missing instant.
 */

export type SeatTickStateKind = "healthy" | "confirming" | "stale" | "blocked" | "paused" | "unknown";
/** The dot distinguishes a normal wait for a receipt from success and warnings. */
export type SeatTickTone = "ok" | "pending" | "warn" | "muted" | "unknown";

export interface SeatTickReading {
  state: SeatTickStateKind;
  tone: SeatTickTone;
  /** The chip face's one word: the configured schedule. */
  chip: string;
  /** The configured clause of the closed summary («every 60 min», «off since 2h»). */
  configured: string;
  /** The closed summary without the «Tick:» prefix, for a surface that has
      already said what it is about — the phone's row inside the seat sheet. */
  summary: string;
  /** The closed summary: one line, no id, no path, no journal text. */
  line: string;
  /** The sentence at the top of the Actual section. */
  sentence: string;
  /** The status block's wake line: the headline with its dot, and the one
      detail line under it (last and next wake, or the blocker once, or the
      clause that explains a stale reading). */
  status: { headline: string; detail: string | null };
  /** The wake as one line for a surface that gives it only one: the next wake
      and the schedule while the tick is healthy, what holds the next wake back,
      the schedule alone while a sent wake awaits its confirmation, else the headline, which says why nothing is due. */
  wakeLine: string;
  /** The last delivery the journal holds, for Details. */
  lastDelivery: string;
  /** What holds the next wake back, in one clause, or null. A sent wake whose
      delivery nobody confirmed is not one: the tick settles it by itself, so
      it stays in the tick's journal and is named on no surface. */
  blocker: string | null;
  /** The next wake as the status row's value («in 4 min»), while the tick is
      healthy; null in every other state, whose row names the state instead,
      and while a sent wake stands unconfirmed, when no next wake is promised. */
  next: string | null;
  /** The next wake is due at the next check, so the row says that alone. */
  nextDue: boolean;
  /** The record departs from the default, so Restore default has something to
      restore and a reason is owed for the next change. */
  offDefault: boolean;
}

const REASONS: Record<SeatTickWakeReasonKind, MessageKey> = {
  "lane-event": "seatTick.reason.laneEvent",
  "unmerged-pr": "seatTick.reason.unmergedPr",
  stalled: "seatTick.reason.stalled",
  "stopped-lane": "seatTick.reason.stoppedLane",
  "autonomy-idle": "seatTick.reason.autonomyIdle",
  "autonomy-ended": "seatTick.reason.autonomyEnded",
  "unstarted-task": "seatTick.reason.unstartedTask",
  "overdue-task": "seatTick.reason.overdueTask",
  interval: "seatTick.reason.interval",
  "child-terminal": "seatTick.reason.childTerminal",
  "own-lane-settled": "seatTick.reason.ownLaneSettled",
  "deploy-settled": "seatTick.reason.deploySettled",
  "release-settled": "seatTick.reason.releaseSettled",
  "release-blocked": "seatTick.reason.releaseBlocked",
  "maintenance-settled": "seatTick.reason.maintenanceSettled",
  "permission-request": "seatTick.reason.permissionRequest",
  "worker-ask": "seatTick.reason.workerAsk",
  "disk-pressure": "seatTick.reason.diskPressure",
  "disk-cleaner": "seatTick.reason.diskCleaner",
  "legatus-question": "seatTick.reason.legatusQuestion",
  "capacity-critical": "seatTick.reason.capacityCritical",
  "operator-launch": "seatTick.reason.operatorLaunch",
  "legatus-message": "seatTick.reason.legatusMessage",
  "seat-wakes": "seatTick.reason.seatWakes",
};

/** Every reason key, so the parity test can hold all of them in both locales. */
export const SEAT_TICK_REASON_KEYS: readonly MessageKey[] = Object.values(REASONS);

const DISPATCH: Record<"active" | "refused", MessageKey> = {
  active: "seatTick.dispatch.active",
  refused: "seatTick.dispatch.refused",
};

/** The delivery outcomes the tick's journal actually writes. Anything else is
    shown verbatim: a machine token the operator can search for beats a word
    this module invented for it. */
const OUTCOMES: Record<string, MessageKey> = {
  landed: "seatTick.outcome.landed",
  delivered: "seatTick.outcome.landed",
  "deferred-outstanding": "seatTick.outcome.deferred",
  queued: "seatTick.outcome.queued",
  held: "seatTick.outcome.held",
  uncertain: "seatTick.outcome.uncertain",
  failed: "seatTick.outcome.failed",
  dropped: "seatTick.outcome.dropped",
  revoked: "seatTick.outcome.revoked",
};

/** `fmtAge`'s own forms, from an instant rather than from an mtime, so an age
    in the popover reads exactly as an age on a card does. */
export function seatTickAge(iso: string | null, now: number, t: TFunction): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const seconds = Math.max(0, (now - at) / 1000);
  if (seconds < 90) return t("time.agoSec", { n: Math.round(seconds) });
  if (seconds < 5400) return t("time.agoMin", { n: Math.round(seconds / 60) });
  if (seconds < 129_600) return t("time.agoHour", { n: Math.round(seconds / 3600) });
  return t("time.agoDay", { n: Math.round(seconds / 86_400) });
}

/** An instant as local wall-clock time, with the date when it is not today.
    The only absolute time the control shows, and it shows it where an expiry
    or a `setBy` stamp is the thing being read. */
export function seatTickLocalTime(iso: string | null, now: number, locale: string): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const sameDay = at.toDateString() === new Date(now).toDateString();
  return at.toLocaleString(locale === "uk" ? "uk-UA" : "en-GB", sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * An interval as a schedule, collapsed only where it collapses EXACTLY and
 * into more than one unit: 120 minutes is «2 h», 90 minutes stays «90 min»,
 * and the default hour stays «60 min» rather than becoming «1 h». A rounded
 * number would be the control telling the operator a cadence they did not set.
 */
export function seatTickIntervalWord(minutes: number, t: TFunction): string {
  if (minutes >= 2880 && minutes % 1440 === 0) return t("seatTick.everyDay", { n: minutes / 1440 });
  if (minutes >= 120 && minutes % 60 === 0) return t("seatTick.everyHour", { n: minutes / 60 });
  return t("seatTick.everyMin", { n: minutes });
}

function reasonWords(reasons: readonly SeatTickWakeReasonKind[], t: TFunction): string {
  return reasons.map((reason) => (REASONS[reason] ? t(REASONS[reason]) : reason)).join(", ");
}

function outcomeWord(outcome: string, t: TFunction): string {
  const key = OUTCOMES[outcome];
  return key ? t(key) : outcome;
}

/** The last wake was sent and its delivery has no confirmation yet. Nothing
    names it, and nothing promises when the next wake is due while it stands. */
function wakeUnconfirmed(answer: SeatTickSettingsAnswer): boolean {
  return answer.state?.outstandingWake?.dispatch === "returned";
}

/** Repeated check failures take precedence over retained source diagnostics.
 * Otherwise show the outstanding send, retry guard, source or accounting gap. */
function blockerOf(answer: SeatTickSettingsAnswer, confirming: boolean, now: number, t: TFunction): string | null {
  if (answer.checkErrorAlarm) {
    const since = seatTickAge(answer.checkErrorAlarm.since, now, t) ?? t("seatTick.unknown");
    return t("seatTick.blocker.checkErrors", { since });
  }
  const state = answer.state;
  if (!state) return null;
  const outstanding = state.outstandingWake;
  if (outstanding && !confirming && outstanding.dispatch !== "returned") {
    const age = seatTickAge(outstanding.preparedAt, now, t) ?? t("seatTick.unknown");
    const dispatch = outstanding.dispatch;
    return dispatch
      ? t("seatTick.blocker.unresolvedDispatch", { age, dispatch: t(DISPATCH[dispatch]) })
      : t("seatTick.blocker.unresolved", { age });
  }
  const guarded = state.retryGuard[0];
  if (guarded) {
    return t("seatTick.blocker.retryGuard", { reason: reasonWords([guarded.kind], t), wakes: guarded.wakes });
  }
  if (state.sourceGap) {
    const since = seatTickAge(state.sourceGap.since, now, t) ?? t("seatTick.unknown");
    const source = t(state.sourceGap.source === "pull-requests" ? "seatTick.source.pullRequests" : "seatTick.source.children");
    return t("seatTick.blocker.sourceGap", { source, since, gap: state.sourceGap.gap });
  }
  if (state.accountingGap) {
    return t(state.accountingGap === "legacy-migration-pending" ? "seatTick.blocker.migrationPending" : "seatTick.blocker.migrationBlocked");
  }
  return null;
}

/**
 * Whether the tick's own checks have stopped for this project.
 *
 * A fact about the ROW, and deliberately independent of whether wakes are
 * enabled: a check keeps running and keeps stamping `lastCheckAt` for a
 * disabled project (`seatTickDecision`), so «off» and «the tick itself is
 * down» are two different things and a paused project has to be able to say
 * both. Null when there is no row to measure.
 */
function checksStopped(answer: SeatTickSettingsAnswer, now: number): boolean | null {
  const state = answer.state;
  if (!state) return null;
  const stale = answer.policy.staleAfterMinutes;
  const at = state.lastCheckAt ? Date.parse(state.lastCheckAt) : Number.NaN;
  /* No check on a row that exists is stale, not unknown: the row proves the
     tick has looked at this project before and has not since. */
  if (!Number.isFinite(at)) return true;
  /* Checks off in this Viewer: nothing will refresh that stamp, so however
     recent it is, the tick is not running. */
  return stale === null || now - at > stale * 60_000;
}

function stateKind(answer: SeatTickSettingsAnswer, blocker: string | null, stopped: boolean | null, confirming: boolean): SeatTickStateKind {
  if (!answer.effective.enabled) return "paused";
  if (blocker) return "blocked";
  if (stopped === null) return "unknown";
  if (stopped) return "stale";
  return confirming ? "confirming" : "healthy";
}

const TONE: Record<SeatTickStateKind, SeatTickTone> = {
  healthy: "ok",
  confirming: "pending",
  stale: "warn",
  blocked: "warn",
  paused: "muted",
  unknown: "unknown",
};

/** The dot: the state's own tone, except that a paused tick nothing is
    checking any more is a warning rather than the muted grey of a tick that is
    quiet on purpose and working. The dot reports the ACTUAL state, so it
    cannot keep reporting the configured intent once the checks have gone. */
function toneOf(kind: SeatTickStateKind, stopped: boolean | null): SeatTickTone {
  return kind === "paused" && stopped === true ? "warn" : TONE[kind];
}

/**
 * When the next wake is due, in one clause (#1771).
 *
 * Read beside the last DELIVERED wake above it, and that pairing is the whole
 * point: a tick can look enabled, checking and recently delivering while every
 * wake it prepares is refused, and the two rows together are what makes that
 * visible without asking the seat. The seat's own mute day was read off the
 * board as «healthy» for hours.
 *
 * Derived from the same interval the check applies and the same stamp only a
 * LANDED wake moves, so it says nothing the row cannot prove: with no row it
 * is unknown, with the tick off there is nothing to be due, with the next wake
 * fenced it is held, and with the interval already spent it is the next check —
 * never an invented instant.
 */
function nextWakeValue(answer: SeatTickSettingsAnswer, blocker: string | null, now: number, t: TFunction): string {
  const state = answer.state;
  if (!state) return t("seatTick.unknown");
  if (!answer.effective.enabled) return t("seatTick.nextWake.off");
  if (blocker) return t("seatTick.nextWake.blocked");
  const last = state.lastWakeAt ? Date.parse(state.lastWakeAt) : Number.NaN;
  if (!Number.isFinite(last)) return t("seatTick.nextWake.due");
  const due = last + answer.effective.wakeIntervalMinutes * 60_000;
  if (due <= now) return t("seatTick.nextWake.due");
  const minutes = Math.max(1, Math.round((due - now) / 60_000));
  return minutes >= 90
    ? t("seatTick.nextWake.inHour", { n: Math.round(minutes / 60) })
    : t("seatTick.nextWake.inMin", { n: minutes });
}

/** The next wake falls on the next check: no wake landed yet, or its interval is spent. */
function nextWakeDue(answer: SeatTickSettingsAnswer, now: number): boolean {
  const last = answer.state?.lastWakeAt ? Date.parse(answer.state.lastWakeAt) : Number.NaN;
  return !Number.isFinite(last) || last + answer.effective.wakeIntervalMinutes * 60_000 <= now;
}

function lastWakeValue(answer: SeatTickSettingsAnswer, now: number, t: TFunction): string {
  const state = answer.state;
  const wakeAge = seatTickAge(state?.lastWakeAt ?? null, now, t);
  const reasons = state ? reasonWords(state.lastWakeReasons, t) : "";
  return wakeAge === null
    ? (state ? t("seatTick.never") : t("seatTick.unknown"))
    : reasons ? t("seatTick.row.wakeWithReasons", { age: wakeAge, reasons }) : wakeAge;
}

function lastDeliveryOf(answer: SeatTickSettingsAnswer, now: number, t: TFunction): string {
  const deliveryAge = seatTickAge(answer.lastDelivery?.at ?? null, now, t);
  return answer.lastDelivery && deliveryAge
    ? t("seatTick.row.delivery", { outcome: outcomeWord(answer.lastDelivery.outcome, t), age: deliveryAge })
    /* No delivery in the journal's window is not proof that none ever
       happened: the journal is bounded, so it is reported as what it is. */
    : answer.journalError ? t("seatTick.unknown") : answer.state ? t("seatTick.row.noDelivery") : t("seatTick.unknown");
}

/** The second line of the wake status. It states each fact once: a blocker
    or a stale tick is explained here and nowhere else in the panel. */
function statusDetail(
  answer: SeatTickSettingsAnswer,
  kind: SeatTickStateKind,
  blocker: string | null,
  stopped: boolean | null,
  sentence: string,
  now: number,
  t: TFunction,
): string | null {
  if (kind === "blocked") return t("seatTick.status.held", { blocker: blocker ?? t("seatTick.unknown") });
  if (kind === "unknown") return sentence;
  if (kind === "stale" || (kind === "paused" && stopped === true)) {
    const every = answer.policy.checkIntervalMinutes;
    return every === null ? t("seatTick.status.checksOff") : t("seatTick.status.staleHint", { every });
  }
  if (kind === "paused" || kind === "confirming") return null;
  const last = t("seatTick.status.lastWake", { value: lastWakeValue(answer, now, t) });
  if (wakeUnconfirmed(answer)) return last;
  return `${last} · ${t("seatTick.status.nextWake", { value: nextWakeValue(answer, blocker, now, t) })}`;
}

function sentenceOf(
  answer: SeatTickSettingsAnswer,
  kind: SeatTickStateKind,
  blocker: string | null,
  stopped: boolean | null,
  now: number,
  t: TFunction,
): string {
  const checkAge = seatTickAge(answer.state?.lastCheckAt ?? null, now, t);
  switch (kind) {
    case "paused": {
      /* TWO clauses, because they rest on two different things. The pause is
         the SETTING, which the record proves. Whether checks are still running
         is the ACTUAL state, which only the row can say — and «checks still
         run» asserted over a row that stopped being stamped hours ago, or over
         no row at all, is exactly the conflation this module exists to refuse.
         So the pause is stated, and then what is actually known about the
         checks is stated beside it. */
      const age = seatTickAge(answer.effective.updatedAt, now, t);
      const pause = age ? t("seatTick.sentence.pausedSince", { age }) : t("seatTick.sentence.paused");
      const checks = stopped === null
        ? (answer.stateError ? t("seatTick.sentence.unknownUnreadable") : t("seatTick.sentence.unknownNoRow"))
        : stopped
          ? (checkAge ? t("seatTick.sentence.pausedStopped", { check: checkAge }) : t("seatTick.sentence.pausedNoCheck"))
          : t("seatTick.sentence.pausedChecking");
      return `${pause} ${checks}`;
    }
    case "blocked":
      return t("seatTick.sentence.blocked", { blocker: blocker ?? t("seatTick.unknown") });
    case "confirming":
      return t("seatTick.sentence.confirming");
    case "stale": {
      const every = answer.policy.checkIntervalMinutes;
      if (every === null) return t("seatTick.sentence.staleChecksOff");
      return checkAge
        ? t("seatTick.sentence.stale", { age: checkAge, every })
        : t("seatTick.sentence.staleNoCheck", { every });
    }
    case "unknown":
      return answer.stateError ? t("seatTick.sentence.unknownUnreadable") : t("seatTick.sentence.unknownNoRow");
    default:
      return checkAge ? t("seatTick.sentence.healthy", { age: checkAge }) : t("seatTick.sentence.healthyNoAge");
  }
}

/**
 * The whole reading. `failed` is a settings read that did not answer at all —
 * distinct from an answer whose STATE is unknown, because the first says
 * nothing about the tick and the second is a fact about it.
 */
export function seatTickReading(
  read: { answer: SeatTickSettingsAnswer | null; failed: boolean },
  now: number,
  t: TFunction,
): SeatTickReading {
  if (!read.answer) {
    const summary = t(read.failed ? "seatTick.summary.unreadable" : "seatTick.summary.loading");
    return {
      state: "unknown",
      tone: "unknown",
      chip: t(read.failed ? "seatTick.chip.unreadable" : "seatTick.chip.loading"),
      configured: t("seatTick.unknown"),
      summary,
      line: t("seatTick.line", { summary }),
      sentence: summary,
      status: { headline: t("seatTick.status.wakes", { summary }), detail: null },
      wakeLine: t("seatTick.status.wakes", { summary }),
      lastDelivery: t("seatTick.unknown"),
      blocker: null,
      offDefault: false,
      next: null,
      nextDue: false,
    };
  }
  const answer = read.answer;
  const { effective } = answer;
  // A cached answer can outlive its confirmation window while the panel is open.
  const wake = answer.state?.outstandingWake;
  const confirming = wake?.dispatch === "returned" && !answer.state?.deliveryAlarm
    && Date.parse(wake.preparedAt ?? "") <= now && now < Date.parse(wake.confirmingUntil ?? "");
  const blocker = blockerOf(answer, confirming, now, t);
  const stopped = checksStopped(answer, now);
  const kind = stateKind(answer, blocker, stopped, confirming);
  const interval = seatTickIntervalWord(effective.wakeIntervalMinutes, t);

  /* The face: the SCHEDULE, in as few characters as the incumbent row can
     spare. «hourly» only where the default really is the hour. */
  const chip = !effective.enabled
    ? t("seatTick.chip.off")
    : effective.isDefault && answer.defaultWakeIntervalMinutes === 60
      ? t("seatTick.chip.hourly")
      : interval;

  const offAge = seatTickAge(effective.updatedAt, now, t);
  const configured = effective.enabled
    ? interval
    : offAge ? t("seatTick.offSince", { age: offAge }) : t("seatTick.chip.off");

  const checkAge = seatTickAge(answer.state?.lastCheckAt ?? null, now, t);
  /* A paused tick whose checks have stopped says so on the closed line too:
     the summary is the only thing most readings are ever read from. */
  const staleClause = checkAge ? t("seatTick.line.stale", { age: checkAge }) : t("seatTick.line.staleNoCheck");
  const quiet = checkAge ? t("seatTick.line.lastCheck", { age: checkAge }) : t("seatTick.line.unknown");
  let actual = quiet;
  if (kind === "blocked") actual = t("seatTick.line.blocked", { blocker: blocker ?? t("seatTick.unknown") });
  else if (kind === "confirming") actual = t("seatTick.line.confirming", { age: seatTickAge(wake?.preparedAt ?? null, now, t) ?? t("seatTick.unknown") });
  else if (kind === "stale" || (kind === "paused" && stopped === true)) actual = staleClause;
  else if (kind === "unknown") actual = t("seatTick.line.unknown");

  const summary = t("seatTick.summary", { configured, actual });
  const sentence = sentenceOf(answer, kind, blocker, stopped, now, t);
  /* A blocked tick names its blocker once, in the detail line; the headline
     keeps the plain last-check clause. */
  const headlineSummary = kind === "blocked" ? t("seatTick.summary", { configured, actual: quiet }) : summary;
  const headline = t("seatTick.status.wakes", { summary: headlineSummary });
  const detail = statusDetail(answer, kind, blocker, stopped, sentence, now, t);
  return {
    state: kind,
    tone: toneOf(kind, stopped),
    chip,
    configured,
    summary,
    line: t("seatTick.line", { summary }),
    sentence,
    status: { headline, detail },
    wakeLine: kind === "healthy" && !wakeUnconfirmed(answer)
      ? t("seatTick.status.wakeLine", { value: nextWakeValue(answer, blocker, now, t), every: interval })
      : kind === "blocked" && detail ? detail
        : kind === "confirming" ? t("seatTick.status.wakes", { summary: t("seatTick.summary", { configured, actual: quiet }) }) : headline,
    lastDelivery: lastDeliveryOf(answer, now, t),
    blocker,
    offDefault: !effective.isDefault,
    next: kind === "healthy" && !wakeUnconfirmed(answer) ? nextWakeValue(answer, blocker, now, t) : null,
    nextDue: kind === "healthy" && !wakeUnconfirmed(answer) && nextWakeDue(answer, now),
  };
}

/*
 * The board maintenance timer's reading (#2162), as a pure function of the
 * `maintenance` block the settings answer carries. Like the tick's reading it
 * holds the words and the tone and nothing else: every rule about when a run
 * is due lives on the server, which sends `nextRunAt` and `waitingOn` already
 * decided, so no arithmetic about intervals is repeated here.
 */

export type MaintenanceStateKind = "off" | "on" | "running";

/** One piece of a status line. A link segment is the "3 need you ↗" and
    "Accounts ↗" the operator can act on; the line joins its segments with
    a middle dot. */
export type StatusSegment =
  | { kind: "text"; text: string }
  | { kind: "card"; text: string; taskId: string }
  | { kind: "accounts"; text: string; engine: "claude" | "codex" };

export interface MaintenanceReading {
  state: MaintenanceStateKind;
  /** The dot: a failed last run or an unreadable run store is a warning, a
      switched-off timer is muted, anything else is quiet green. */
  tone: SeatTickTone;
  /** The status block's maintenance line: the headline with its dot and the
      second line's segments (result, links, next run). */
  status: { headline: string; segments: StatusSegment[] };
  /** The group's "Last run" row, and the links that belong under it. */
  last: { text: string; links: StatusSegment[] };
  /** The group's "Next run" row. */
  next: string;
  /** The card the live run, or else the last ended run, is on. Null when there
      is none or the run never got a card. */
  cardTaskId: string | null;
  /** The run store could not be read; the setting still answers. */
  warning: string | null;
}

/** Every failure kind has a row: the record type makes a new kind a compile
    error here rather than a blank result line. */
export const MAINTENANCE_FAILURES: Record<MaintenanceFailureKind, MessageKey> = {
  "no-account": "seatTick.maintenance.failure.noAccount",
  "no-repository": "seatTick.maintenance.failure.noRepository",
  "launch-refused": "seatTick.maintenance.failure.launchRefused",
  "launch-failed": "seatTick.maintenance.failure.launchFailed",
  "host-died": "seatTick.maintenance.failure.hostDied",
  "turn-error": "seatTick.maintenance.failure.turnError",
  "agent-fail": "seatTick.maintenance.failure.agentFail",
  "needs-decision": "seatTick.maintenance.failure.needsDecision",
  "timed-out": "seatTick.maintenance.failure.timedOut",
};

/** Why nothing is scheduled, or null while a time can be named. Shared by the
    group's "Next run" row and the status line so the two cannot word one wait
    two ways. */
function maintenanceWait(m: BoardMaintenanceAnswer, t: TFunction): string | null {
  if (!m.enabled) return t("seatTick.maintenance.next.off");
  if (m.live) return t("seatTick.maintenance.next.afterRun");
  if (m.waitingOn === "wakes-off") return t("seatTick.maintenance.pausedWakesOff");
  if (m.waitingOn === "deployment") return t("seatTick.maintenance.next.waitingDeployment");
  if (m.waitingOn === "no-seat") return t("seatTick.maintenance.next.waitingNoSeat");
  return null;
}

function maintenanceNext(m: BoardMaintenanceAnswer, now: number, locale: string, t: TFunction): string {
  const wait = maintenanceWait(m, t);
  if (wait) return wait;
  const at = seatTickLocalTime(m.nextRunAt, now, locale);
  /* No instant means the tick's checks are off in this Viewer: nothing will
     start a run, and an invented time would say otherwise. */
  if (!at) return t("seatTick.maintenance.next.checksOff");
  return m.lastRun ? t("seatTick.maintenance.next.at", { time: at }) : t("seatTick.maintenance.next.firstRun", { time: at });
}

/** The next run as the status line's last segment: "next ≈ 08:34", or the
    one wait that holds it back. Null when there is nothing to say (off, or a
    run that is live). */
function maintenanceNextShort(m: BoardMaintenanceAnswer, now: number, locale: string, t: TFunction): string | null {
  if (!m.enabled || m.live) return null;
  const wait = maintenanceWait(m, t);
  if (wait) return wait;
  const at = seatTickLocalTime(m.nextRunAt, now, locale);
  if (!at) return t("seatTick.maintenance.next.checksOff");
  if (m.lastRun?.state === "failed") return t("seatTick.maintenance.status.retry", { time: at });
  return t(m.lastRun ? "seatTick.maintenance.status.next" : "seatTick.maintenance.status.firstRun", { time: at });
}

export function maintenanceReading(
  m: BoardMaintenanceAnswer | null | undefined,
  now: number,
  locale: string,
  t: TFunction,
  fallbackEngine: "claude" | "codex" = "codex",
): MaintenanceReading | null {
  if (!m) return null;
  const last = m.lastRun;
  const failed = last?.state === "failed";
  const warning = m.runsError ? t("seatTick.maintenance.runsUnreadable") : null;
  const state: MaintenanceStateKind = m.live ? "running" : m.enabled ? "on" : "off";
  const paused = m.waitingOn === "wakes-off";
  const since = seatTickLocalTime(m.live?.launchedAt ?? m.live?.claimedAt ?? null, now, locale);
  const endedAt = last ? seatTickLocalTime(last.endedAt ?? last.claimedAt, now, locale) ?? t("seatTick.unknown") : null;
  /* The runtime the refused launch ran on, as the run recorded it; a record
     from before it was kept reads as the maintainer row's current engine. */
  const failedEngine = last?.failure?.engine ?? fallbackEngine;
  const reason = last?.failure
    ? t(MAINTENANCE_FAILURES[last.failure.kind] ?? "seatTick.maintenance.failure.unknown", { engine: failedEngine === "claude" ? "Claude" : "Codex" })
    : t("seatTick.maintenance.failure.unknown");
  const noAccount = failed && last?.failure?.kind === "no-account";
  const attention = !failed && last && last.attentionCount > 0 && last.taskId
    ? ({ kind: "card", text: t("seatTick.maintenance.needYou", { count: last.attentionCount }), taskId: last.taskId } satisfies StatusSegment)
    : null;
  const accounts = noAccount ? ({ kind: "accounts", text: t("seatTick.maintenance.accounts"), engine: failedEngine } satisfies StatusSegment) : null;

  /* The status line. */
  const segments: StatusSegment[] = [];
  let headline: string;
  if (state === "off") {
    headline = t("seatTick.maintenance.status.off");
  } else if (state === "running") {
    headline = since ? t("seatTick.maintenance.status.running", { time: since }) : t("seatTick.maintenance.status.runningNoTime");
    if (m.pauseReason) segments.push({ kind: "text", text: t("seatTick.maintenance.pausedWakesOff") });
  } else {
    const result = last && endedAt
      ? t(failed ? "seatTick.maintenance.status.failed" : "seatTick.maintenance.status.done", { time: endedAt })
      : t("seatTick.maintenance.status.never");
    headline = t("seatTick.maintenance.status.every", { n: m.intervalHours, result });
    if (last && failed) segments.push({ kind: "text", text: reason });
    else if (last) segments.push({ kind: "text", text: t("seatTick.maintenance.status.changed", { n: last.counts.tasks }) });
    if (attention) segments.push(attention);
    else if (last && !failed && !paused) segments.push({ kind: "text", text: t("seatTick.maintenance.status.nobody") });
    if (accounts) segments.push(accounts);
  }
  const nextShort = maintenanceNextShort(m, now, locale, t);
  if (nextShort && state !== "running") segments.push({ kind: "text", text: nextShort });

  /* The group's last-run row. */
  const lastText = last && endedAt
    ? failed
      ? t("seatTick.maintenance.lastFailedWhy", { time: endedAt, reason })
      : t("seatTick.maintenance.lastDone", { time: endedAt, n: last.counts.tasks })
    : t("seatTick.never");
  const links: StatusSegment[] = [];
  if (attention) links.push(attention);
  if (accounts) links.push(accounts);

  return {
    state,
    tone: failed || warning ? "warn" : state === "off" || paused ? "muted" : "ok",
    status: { headline, segments },
    last: { text: lastText, links },
    next: maintenanceNext(m, now, locale, t),
    cardTaskId: m.live?.taskId ?? last?.taskId ?? null,
    warning,
  };
}

/*
 * The panel's root list (docs/design/seat-ticker-menu/build-brief.md §1.1):
 * one row per section, each with its value in one short line. The values are
 * what Save would store — the drafts — so an edit on a sub-page shows on its
 * row the moment the operator steps back. The component maps these rows to
 * buttons and keeps no wording rule of its own.
 */

export type SeatTickPageKey = "status" | "autonomy" | "turbo" | "wakes" | "orders" | "maintenance" | "curation" | "autoRotate" | "release" | "details";
export type SeatTickPage = "root" | SeatTickPageKey;

export interface SeatTickRootRow {
  key: SeatTickPageKey;
  title: string;
  /** Empty when the row has nothing to say beyond its title (Details at rest). */
  value: string;
  tone: SeatTickTone;
  /** A dot in a mode's own colour in place of the tone's. */
  dot?: "autonomy" | "turbo";
  /** No dot at all; the slot stays so the titles line up. */
  noDot?: boolean;
  /** The second line, on the auto-rotation row only. */
  hint?: { text: string; warn: boolean };
}

export interface SeatTickRootInput {
  record: SeatTickSettingsAnswer;
  reading: SeatTickReading;
  wakes: { enabled: boolean; interval: string };
  /** Seat notes Save would keep. */
  notes: number;
  /** Orders the draft strikes out, by id. */
  struckOrders: readonly string[];
  autonomy: { enabled: boolean; hours: string };
  storedAutonomy: { state: "off" | "timed" | "unlimited"; until: string | null };
  turbo: { state: string; on: boolean; answer: SeatTickSettingsAnswer["turbo"] | null };
  maintenance: { enabled: boolean; hours: string };
  maintenanceView: MaintenanceReading | null;
  curation: { enabled: boolean; hours: string };
  autoRotate: { enabled: boolean; percent: string; hours: string };
  release: { enabled: boolean; ask: boolean; changes: string; clearHold: boolean };
}

/** A typed field as the number Save would send, or the stored one while the
    field holds something Save would be refused for. */
function typed(value: string, fallback: number): number {
  const parsed = Number(value.trim());
  return value.trim() !== "" && Number.isFinite(parsed) ? parsed : fallback;
}

/** The operator's orders have something to show: some stand, or the list could not be read. */
export function hasOrders(record: SeatTickSettingsAnswer | null): boolean {
  return !!record?.orders && (record.orders.items === null || record.orders.items.length > 0);
}

export function seatTickRootRows(input: SeatTickRootInput, now: number, locale: string, t: TFunction): SeatTickRootRow[] {
  const { record, reading } = input;
  const off = t("seatTick.state.off");
  const time = (iso: string | null) => seatTickLocalTime(iso, now, locale) ?? t("seatTick.unknown");
  const rows: SeatTickRootRow[] = [];

  /* 1. Status: the state, or the next wake while healthy, or the schedule
     alone while a sent wake stands unconfirmed. */
  const status = reading.state === "unknown" ? t("seatTick.unknown")
    : reading.state === "paused" ? off
      : reading.state === "blocked" ? t("seatTick.status.rootBlocked")
        : reading.state === "stale" ? t("seatTick.status.rootStale")
          : reading.state === "confirming" ? t("seatTick.status.rootConfirming")
            : !reading.next ? seatTickIntervalWord(record.effective.wakeIntervalMinutes, t)
              : reading.nextDue ? t("seatTick.nextWake.due")
                : t("seatTick.status.rootNext", { value: reading.next });
  rows.push({ key: "status", title: t("seatTick.nav.status"), value: status, tone: reading.tone });

  /* 2. Full autonomy: the end Save would store. */
  const autonomy = input.autonomy;
  let autonomyValue = off;
  if (autonomy.enabled) {
    if (autonomy.hours === "keep") {
      autonomyValue = input.storedAutonomy.state === "timed" ? t("seatTick.autonomy.rootUntil", { time: time(input.storedAutonomy.until) }) : t("seatTick.autonomy.rootUnlimited");
    } else if (autonomy.hours === "unlimited") {
      autonomyValue = t("seatTick.autonomy.rootUnlimited");
    } else {
      autonomyValue = t("seatTick.autonomy.rootUntil", { time: time(new Date(now + Number(autonomy.hours) * 3_600_000).toISOString()) });
    }
  }
  rows.push({ key: "autonomy", title: t("seatTick.autonomy.head"), value: autonomyValue, tone: "muted", ...(autonomy.enabled ? { dot: "autonomy" as const } : {}) });

  /* 3. Turbo: saved at once, so its value is the record's. */
  const turbo = input.turbo;
  const episode = turbo.answer?.episode ?? null;
  const progress = turbo.answer?.progress;
  let turboValue = off;
  if (turbo.state === "disabled") turboValue = t("seatTick.state.unavailable");
  else if (turbo.state === "switching" && progress) {
    const done = progress.switched + progress.armed + progress.skipped + progress.failed;
    turboValue = t("seatTick.turbo.rootSwitching", { done, total: done + progress.pending });
  } else if (turbo.on) {
    turboValue = episode?.until
      ? t(episode.credits.approved ? "seatTick.turbo.rootUntilPaid" : "seatTick.turbo.rootUntil", { time: time(episode.until) })
      : t("seatTick.turbo.rootUnlimited");
  }
  rows.push({ key: "turbo", title: t("seatTick.turbo.head"), value: turboValue, tone: "muted", ...(turbo.on ? { dot: "turbo" as const } : {}) });

  /* 4. Wakes: the cadence Save would store, and the notes it would keep. */
  const interval = seatTickIntervalWord(typed(input.wakes.interval, record.defaultWakeIntervalMinutes), t);
  rows.push({
    key: "wakes",
    title: t("seatTick.wakesHead"),
    value: !input.wakes.enabled ? off : input.notes > 0 ? t("seatTick.wakes.rootWithNotes", { interval, count: input.notes }) : interval,
    tone: input.wakes.enabled ? "ok" : "muted",
  });

  /* 5. The operator's orders in force: how many Save would leave standing. */
  if (hasOrders(record)) {
    const items = record.orders?.items ?? null;
    rows.push({
      key: "orders",
      title: t("seatTick.orders.head"),
      value: items ? String(items.filter(order => !input.struckOrders.includes(order.id)).length) : t("seatTick.details.rootError"),
      tone: items ? "ok" : "warn",
    });
  }

  /* 6. Board maintenance. */
  const maintenance = record.maintenance;
  if (maintenance) {
    const last = maintenance.lastRun;
    const needYou = last && last.state !== "failed" && last.attentionCount > 0 ? last.attentionCount : 0;
    const value = !input.maintenance.enabled ? off
      : maintenance.live ? t("seatTick.state.running")
        : last?.state === "failed" ? t("seatTick.state.failed")
          : needYou > 0 ? t("seatTick.maintenance.rootNeedYou", { count: needYou })
            : maintenance.waitingOn === "wakes-off" ? t("seatTick.state.paused")
              : t("seatTick.everyHour", { n: typed(input.maintenance.hours, maintenance.intervalHours) });
    const tone: SeatTickTone = !input.maintenance.enabled ? "muted" : needYou > 0 ? "warn" : input.maintenanceView?.tone ?? "ok";
    rows.push({ key: "maintenance", title: t("seatTick.nav.maintenance"), value, tone });
  }

  /* 7. Role-memory curator. */
  const curation = record.curation;
  if (curation) {
    const failed = curation.lastRun?.state === "failed" || !!curation.runsError;
    const paused = curation.waitingOn === "wakes-off" || curation.waitingOn === "memory-off";
    const value = !input.curation.enabled ? off
      : curation.live ? t("seatTick.state.running")
        : failed ? t("seatTick.state.failed")
          : paused ? t("seatTick.state.paused")
            : curation.waitingOn === "no-rules" ? t("seatTick.curation.rootNoRules")
              : t("seatTick.everyHour", { n: typed(input.curation.hours, curation.intervalHours) });
    const tone: SeatTickTone = !input.curation.enabled ? "muted" : failed ? "warn" : paused || curation.waitingOn === "no-rules" ? "muted" : "ok";
    rows.push({ key: "curation", title: t("seatTick.nav.curation"), value, tone });
  }

  /* 8. Auto-rotation: «every 24 h» from the hours Save would store, and one
     hint that says where the context trigger sits. */
  const rotate = record.autoRotate;
  if (rotate) {
    const draft = input.autoRotate;
    const hours = typed(draft.hours, rotate.maxAgeHours ?? rotate.defaultAgeHours ?? 6);
    const percent = typed(draft.percent, rotate.thresholdPercent);
    const value = !draft.enabled ? off
      : hours > 0 ? t("seatTick.autoRotate.rootEveryHours", { n: hours })
        : t("seatTick.autoRotate.rootAtPercent", { percent });
    let hint: SeatTickRootRow["hint"];
    if (draft.enabled) {
      if (rotate.lastAttempt) hint = { text: t("seatTick.autoRotate.rootHintFailed", { time: time(rotate.lastAttempt.startedAt), next: time(rotate.lastAttempt.nextAttemptAt) }), warn: true };
      else if (rotate.windowKnown === false) hint = { text: t("seatTick.autoRotate.rootHintWindowUnknown"), warn: true };
      else if (rotate.compaction) hint = { text: t("seatTick.autoRotate.rootHintCompaction", { percent, compact: Math.round(rotate.compaction.compactAtTokens / 1000), rotate: Math.round(rotate.compaction.rotateAtTokens / 1000) }), warn: false };
      else if (hours === 0) hint = { text: t("seatTick.autoRotate.rootHintPercentOnly"), warn: false };
      else hint = { text: t("seatTick.autoRotate.rootHint", { percent }), warn: false };
    }
    const tone: SeatTickTone = rotate.lastAttempt || rotate.windowKnown === false ? "warn" : draft.enabled ? "ok" : "muted";
    rows.push({ key: "autoRotate", title: t("seatTick.nav.autoRotate"), value, tone, ...(hint ? { hint } : {}) });
  }

  /* 9. Releases. */
  const release = record.release;
  if (release?.available) {
    const draft = input.release;
    const mismatch = release.status.observation?.reason === "release-version-mismatch";
    const observation = release.status.observation;
    const target = typed(draft.changes, release.minChanges);
    const value = !draft.enabled ? off
      : mismatch ? t("seatTick.release.rootMismatch")
        : release.status.live ? t("seatTick.state.running")
          : release.status.hold && !draft.clearHold ? t("seatTick.state.paused")
            : observation ? t(draft.ask ? "seatTick.release.rootSummaryAsk" : "seatTick.release.rootSummaryAuto", { count: observation.count, target })
              : t(draft.ask ? "seatTick.release.rootAsk" : "seatTick.release.rootAuto");
    rows.push({ key: "release", title: t("seatTick.release.head"), value, tone: mismatch ? "warn" : !draft.enabled ? "muted" : "ok" });
  }

  /* 10. Details: says something only when a store could not be read. */
  const readError = !!record.stateError || !!record.journalError;
  rows.push({ key: "details", title: t("seatTick.details"), value: readError ? t("seatTick.details.rootError") : "", tone: readError ? "warn" : "muted", ...(readError ? {} : { noDot: true }) });
  return rows;
}
