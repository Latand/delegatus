import { isLegatusProject } from "@/lib/projects/serviceProject";
import { agendaVersionFor, legatusAgendaItem, type SeatAgendaEntry } from "./seatAgenda";
import { seatWakeResponseBound } from "./seatWakeResponse";
import { seatTickFormPage } from "./seatTickForms";
import { reminderStamps, SEAT_TASK_REPEAT_KEY, seatTickTaskPage, taskKey } from "./seatTickReminders";
import { shortId } from "@/lib/shortIds";
import { autonomyActive, pendingAutonomyReports, autonomyEndInstructions } from "./autonomy";
import { createHash } from "node:crypto";
import { languageHintLine, renderedSeatTickBullet } from "./report";
import { redactMonitorText } from "./redact";
import { maintenanceItemLabel, stuckLaneItemLabel, triageCounts } from "@/lib/boardMaintenance/text";
import { maintenanceAnnouncements, maintenancePageToken } from "./seatMaintenanceDelivery";
import { isTerminalHighSignalEvent } from "@/lib/lifecycle/vocabulary";

import { seatTickRetryGuardRef, seatTickSourceGapRef, ORCHESTRATOR_ALERT_REF, SEAT_TICK_SETTINGS_REF } from "./cards";
import { evidenceStallReason } from "./classify";
import { seatTickReminders, seatTickStoppedLanes, taskIsOverdue, reminderDeliveredVersion, pauseReminderReady, recentReminderVersion, retainedWaitingSweepVersion } from "./seatTickReminders";
import { TASK_DUE_LIMIT_MOVE, TASK_DUE_STEP_MOVE } from "@/lib/tasks/dueStep";
import type { EffectiveSeatTickSettings } from "./seatTickSettings";
import {
  laneAnnouncementKey,
  SEAT_TICK_ANNOUNCED_DEPLOYS_LIMIT,
  SEAT_TICK_TELEGRAM_FAILURES_SHOWN_LIMIT,
  SEAT_TICK_REPORTED_STALLS_LIMIT,
  SEAT_TICK_CHILDREN_SHOWN_LIMIT,
  SEAT_TICK_REPORTS_OWED_LIMIT,
  SEAT_TICK_WAKE_REASON_KINDS,
  type SeatTickActivity,
  type SeatTickReportOwed,
  type SeatTickReportsInput,
  type SeatTickCard,
  type SeatTickCheckInput,
  type SeatTickChildInput,
  type SeatTickChildrenGap,
  type SeatTickDecision,
  type SeatTickDeployInput,
  type SeatTickEventInput,
  type SeatTickEvidenceGap,
  type SeatTickCatchUp,
  type SeatTickItem,
  type SeatTickOwnLaneInput,
  type SeatTickPipelineInput,
  type SeatTickPolicy,
  type SeatTickProjectState,
  type SeatTickPullRequestGap,
  type SeatTickSeatInput,
  type SeatTickSeatOwnedLane,
  type SeatTickSignalInput,
  type SeatTickSourceGap,
  type SeatTickTaskInput,
  type SeatTickTranscriptGap,
  type SeatTickUnreadableChild,
  type SeatTickVerdict,
  type SeatTickWakeCommit,
  type SeatTickWakeReason,
  type SeatTickWakeReasonKind,
} from "./types";

/**
 * The seat tick's pre-check (issue #1245) — a pure decision over durable state.
 *
 * The whole point of the tick is that the expensive half runs rarely. This is
 * the cheap half: no model call, no transcript scan, no network. It reads the
 * seat, the open lanes, the board, the lifecycle events past the seat's own
 * cursor and the Viewer's own signals, and answers one of five things.
 *
 * Five rules are load-bearing and easy to lose:
 *
 * - **A stale tick is dropped, never queued.** A seat whose turn is genuinely
 *   progressing is `skipped`, and a skipped check remembers nothing: the stall
 *   memory and the event cursor stay where they were so the next check decides
 *   on fresh evidence. The session-scheduled monitor this replaces queued its
 *   fires instead, and five of its seventy-six ticks were empty turns landing a
 *   fraction of a second behind the tick before them.
 * - **The skip terminates.** Only a verdict that says the turn is moving earns
 *   one. A turn the registry reports stalled or gone — and a turn the liveness
 *   plane cannot answer for at all — is not a turn the tick may wait behind
 *   forever, because the seat's own dead host is exactly the condition a wake
 *   exists to clear.
 * - **Ordinary wakes wait out the project's wake interval.** One hour by
 *   default, with the terminal lane event first among its reasons. An
 *   unannounced deploy the seat started has its own settlement deadline and
 *   can become due while the ordinary interval is still quiet. What sets the
 *   ordinary interval is the project's own recorded settings (#1275, and the
 *   ADR amendment it carries): a project nobody configured runs on the default
 *   hour exactly as before.
 * - **Nothing here creates or wakes anything.** The decision names what is
 *   owed; the controller sends it, re-reads the seat epoch before it does, and
 *   only a delivered send advances a stamp. The one thing a check may settle on
 *   its own is the history in front of the cursor: an event nothing is owed on
 *   is discharged by the look that established that, never by a wake (#1285).
 * - **A wake names what is owed NOW, and silence means nothing is.** Both
 *   directions of that are here. A recent merge remains owed after its lane
 *   finishes; other events of finished lanes are history. A lane that
 *   finished and left its pull request unmerged IS one, however quiet the board
 *   otherwise looks (#1289). Where the two pull against each other the rarer,
 *   truer wake wins over the earlier one.
 * - **A failed evidence source degrades ITSELF and nothing else** (#1298). The
 *   rule above bought its truthfulness by refusing to conclude anything from a
 *   read that failed — and then refused to conclude anything at all, so a
 *   `gh` that could not authenticate withdrew a parked lane's wake as surely as
 *   it withdrew the pull request's. Twenty-three consecutive checks reported
 *   `error` while two lanes stood parked, which from the seat's side and the
 *   operator's is the silence the refusal exists to prevent. So the reasons
 *   that rest on the failed source are withheld, every other reason still wakes
 *   the seat, and the wake names the evidence it could not see. Only when
 *   nothing else stands is the check an `error` — quiet remains a conclusion
 *   nobody may draw from a read that failed.
 */

const MINUTE_MS = 60_000;

/**
 * The default bound, and the only one that is not a policy field.
 *
 * A project is woken at most once an hour while work is open. That is the
 * commitment in `docs/adr/0001-seat-tick-wake-resumes-a-dead-seat-host.md`,
 * and the whole cost argument for reversing #741's delivery rule rests on it:
 * a wake may resume a host the retirement sweep reclaimed, so "how often can
 * the two trade a host" is answered by this number.
 *
 * There is still no environment override, no exempt reason kind and no reset
 * when the seat rotates — the three ways the answer would silently become "it
 * depends". What #1275 added is the one deliberate way: a project's own
 * settings row, written by an explicit act with a reason on it and shown on
 * the board while it stands. A project nobody has configured is woken on this
 * number, and every project was, before anyone chose otherwise.
 */
export const SEAT_TICK_WAKE_INTERVAL_MS = 60 * MINUTE_MS;

/**
 * The bound while the seat's own spawned children are moving (#1881).
 *
 * The hour is the bound for a board where nothing is moving. A seat that
 * spawned workers and ended its turn to wait for them is not that board: it is
 * waiting on exactly one thing, and an hour-long bound turned "your reviewers
 * finished" into an hour of silence — the seat's user wrote to it by hand, and
 * the seat set its own tick to two minutes to get the wake at all.
 *
 * A child that settled, or stalled, since the last wake is due at the next
 * check. While children are only running, the interval wake comes after a
 * quarter of an hour, so a settle the registry could not see still reaches the
 * seat in minutes. Neither costs anything the ADR's argument rests on: the
 * pre-check stays a read of durable state with no model call and no
 * transcript scan, a wake still needs a reason, and the retry guard still
 * stops a reason that changes nothing. A project whose own settings wake it
 * more often keeps its own interval, and one with ticking off stays off.
 */
export const SEAT_TICK_SETTLED_CHILD_WAKE_INTERVAL_MS = 5 * MINUTE_MS;
export const SEAT_TICK_RUNNING_CHILD_WAKE_INTERVAL_MS = 15 * MINUTE_MS;

export const DEFAULT_SEAT_TICK_POLICY: SeatTickPolicy = {
  checkIntervalMs: 5 * MINUTE_MS,
  stallAfterMs: 10 * MINUTE_MS,
  proposalIntervalMs: 24 * 60 * MINUTE_MS,
  itemsPerWake: 5,
  retryGuard: 2,
  backlogAfterMs: 3 * 24 * 60 * MINUTE_MS,
};

function positive(raw: string | undefined, fallback: number, scale: number): number {
  const value = Number(raw?.trim());
  return Number.isFinite(value) && value > 0 ? value * scale : fallback;
}

/**
 * The policy for this process: constants with env overrides, in the
 * `LLV_HOST_RETIREMENT_*` shape. There is deliberately no settings panel, no
 * cadence UI and no per-project opt-in — the requirement is that the tick works
 * from the start with no configuration by the operator.
 *
 * The wake interval is NOT among these. It is the bound the ADR commits to, so
 * it is {@link SEAT_TICK_WAKE_INTERVAL_MS} and nothing can set it.
 *
 * Null is the off switch, spelled the way retirement spells its own:
 * `LLV_SEAT_TICK_CHECK_MINUTES=0` means no checks at all.
 */
export function seatTickPolicy(env: Readonly<Record<string, string | undefined>> = process.env): SeatTickPolicy | null {
  const checkRaw = env.LLV_SEAT_TICK_CHECK_MINUTES?.trim();
  if (checkRaw && Number(checkRaw) === 0) return null;
  return {
    checkIntervalMs: positive(checkRaw, DEFAULT_SEAT_TICK_POLICY.checkIntervalMs, MINUTE_MS),
    stallAfterMs: positive(env.LLV_SEAT_TICK_STALL_MINUTES, DEFAULT_SEAT_TICK_POLICY.stallAfterMs, MINUTE_MS),
    proposalIntervalMs: positive(env.LLV_SEAT_TICK_PROPOSAL_HOURS, DEFAULT_SEAT_TICK_POLICY.proposalIntervalMs, 60 * MINUTE_MS),
    itemsPerWake: Math.floor(positive(env.LLV_SEAT_TICK_ITEMS, DEFAULT_SEAT_TICK_POLICY.itemsPerWake, 1)),
    retryGuard: Math.floor(positive(env.LLV_SEAT_TICK_RETRY_GUARD, DEFAULT_SEAT_TICK_POLICY.retryGuard, 1)),
    backlogAfterMs: positive(env.LLV_SEAT_TICK_BACKLOG_DAYS, DEFAULT_SEAT_TICK_POLICY.backlogAfterMs, 24 * 60 * MINUTE_MS),
  };
}

/**
 * A lane that is the seat's work. A lane the operator paused is not (#2063):
 * the operator stopped it and only the operator's resume starts it again, so
 * it raises no stall, holds no interval open and is not on the agenda.
 */
function isOpenLane(pipeline: SeatTickPipelineInput): boolean {
  return pipeline.state !== "terminal" && pipeline.pausedBy !== "operator";
}

/**
 * The lanes this seat paused and has not resumed (#2063). A seat pauses its
 * lanes before a deploy and has to resume them after it, from a new turn; the
 * lanes are that turn's work. A deploy settlement carries the resume
 * instruction; ordinary pause reminders use their recorded condition or bound.
 */
function seatPausedLanes(input: SeatTickCheckInput): SeatTickPipelineInput[] {
  const through = Math.max(Date.parse(input.state.deployResumeThrough ?? "") || 0,
    ...seatSettledDeploys(input).map(deploy => Date.parse(deploy.settledAt ?? "") || 0));
  return through <= 0 ? [] : input.pipelines.filter((pipeline) => isOpenLane(pipeline) && pipeline.pausedBy === "seat"
    && Date.parse(pipeline.pausedAt ?? pipeline.updatedAt ?? "") <= through
    && (!pipeline.pause?.resumeCondition || pauseReminderReady(pipeline, input.now)));
}

/**
 * The seat's settled deploys that are still news (#2063), under the backlog
 * bound own lanes live under: a deploy that settled days ago while ticking was
 * off is history, and the bound keeps it from waking anyone for ever.
 */
function seatSettledMaintenance(input: SeatTickCheckInput) {
  return (input.settledMaintenance ?? []).filter(run => run.project === input.project
    && (run.state === "succeeded" || run.state === "failed")
    && run.endedAt && input.now - Date.parse(run.endedAt) <= input.policy.backlogAfterMs
    && !(input.state.announcedMaintenance ?? []).includes(run.runId));
}

function seatSettledDeploys(input: SeatTickCheckInput): readonly SeatTickDeployInput[] {
  return (input.settledDeploys ?? []).filter((deploy) => {
    const settledAt = deploy.settledAt ? Date.parse(deploy.settledAt) : Number.NaN;
    return Number.isFinite(settledAt) && input.now - settledAt < input.policy.backlogAfterMs;
  });
}

function deployLabel(deploy: SeatTickDeployInput): string {
  const outcome = deploy.phase === "succeeded" ? "succeeded" : `ended ${deploy.phase}`;
  return `deploy settled: the deployment you started ${outcome}, sha ${shortId(deploy.sha)}${deploy.workNotice ? `. Protected work needs a decision. ${deploy.workNotice}` : ""}${deploy.error ? `, error: ${deploy.error}` : ""}`;
}

/** A standalone child with a live host behind it (#1465): open work, exactly
    as an open lane is. An unknown child is neither this nor terminal. */
function isRunningChild(child: SeatTickChildInput): boolean {
  return child.status === "running";
}

/** A child whose outcome is owed to the seat (#1465). The gather has already
    removed every child a delivered wake named, so each of these is unharvested. */
function isTerminalChild(child: SeatTickChildInput): boolean {
  return child.status === "terminal";
}

/** The stall memory's id for a child, kept apart from lane ids so a lane and
    a child can never share an entry. */
function childStallId(child: SeatTickChildInput): string {
  return `child:${child.conversationId}`;
}

/** A reported stall's memory: the stall and the record it was stalled at, so
    a lane or child that moved and stalled again is a stall nobody reported. */
function laneStallToken(pipeline: SeatTickPipelineInput): string {
  const activity = pipeline.stageActivity;
  if (verifiedIdle(activity)) return `${activity!.conversationId ?? pipeline.id}@${activity!.lastRecordAt ?? ""}`;
  return `${pipeline.id}@${pipeline.updatedAt ?? ""}`;
}

function childStallToken(child: SeatTickChildInput): string {
  if (verifiedIdle(child.activity)) return `${child.conversationId}@${child.activity!.lastRecordAt ?? child.lastRecordAt ?? ""}`;
  return `${childStallId(child)}@${child.lastRecordAt ?? ""}`;
}

/**
 * A legacy assigned card nobody started — only while that is a fact about NOW.
 * Explicitly chosen work uses the durable reminders in seatTickReminders.ts.
 *
 * "Assigned with no pipeline" accumulates. A board carrying historical status
 * notes parked in `assigned` months ago makes the condition permanently true,
 * so the reason fires on every interval for ever, carrying the same items, and
 * the first thing the tick teaches a seat is to ignore one of its own wake
 * reasons (#1262). The bound is the card's own movement: past
 * {@link SeatTickPolicy.backlogAfterMs} untouched it is backlog, not work
 * waiting to start.
 *
 * That is also what discharges it, without a second mechanism for silencing a
 * signal: the seat already moves, edits, blocks or closes a card, and any of
 * those makes it recent again — a card the seat judged not to be work drops
 * out on its own once nobody touches it.
 */
function isUnstarted(task: SeatTickTaskInput, now: number, backlogAfterMs: number): boolean {
  if (task.accepted || task.hold || task.status !== "assigned" || task.owned || task.runsOn) return false;
  const movedAt = task.updatedAt ? Date.parse(task.updatedAt) : Number.NaN;
  /* A card with no readable movement instant cannot be shown to be recent, and
     the whole failure being fixed here is a reason that can never stop being
     true, so the unprovable case is backlog. */
  return Number.isFinite(movedAt) && now - movedAt < backlogAfterMs;
}

/**
 * Work the seat could still carry: an open lane, a card available for work,
 * or a pull request a finished lane left open. Holds record a stop in any
 * column. The task agenda owns those stops.
 *
 * The third clause is #1289. Counting only lanes and cards made "the work
 * finished" and "the work finished and left three approved pull requests
 * unmerged" the same answer, and the tick said `quiet — nothing owed` to the
 * second one every five minutes for twelve hours. A finished lane's open pull
 * request is the obligation that finishing created, so it is open work.
 *
 * The fourth and fifth are #1465, the same blindness one layer down. A seat
 * that works through plain spawned children has no lane at all, so a running
 * worker was not open work and a finished one was not an obligation — the tick
 * answered `proactive` over a worker mid-task, and managers took to inventing
 * assigned heartbeat cards to be woken at all. A running child is open work
 * and an unharvested terminal child is the obligation finishing created.
 */
function hasOpenWork(input: SeatTickCheckInput): boolean {
  return input.pipelines.some(isOpenLane)
    || input.signals.some(signal => signal.actionable)
    || input.tasks.some(task => !task.hold && (task.status === "inbox" || task.status === "assigned"))
    || input.pullRequests.length > 0
    || ownSettledLanes(input).length > 0
    || seatSettledDeploys(input).length > 0
    || seatSettledMaintenance(input).length > 0
    /* Both child clauses ask the same question of the child as the item list
       does (#1749, #1783): a child no seat can read, or whose own clock is a
       predecessor's board, is not this seat's work whether it is still running
       or has already finished. Counting one kept a board with nothing left on
       it from ever being able to say so, and kept the interval agenda below
       naming children it had just refused to name. What being SHOWN a child
       costs is a repeated line, never the standing of the work, so that clause
       is the item list's alone. */
    || input.children.some((child) => isRunningChild(child) && isActionableChild(child, input.seat))
    || input.children.some((child) => isTerminalChild(child) && isActionableChild(child, input.seat));
}

/**
 * A pending event that is still a present obligation.
 *
 * Routine progress never wakes on its own. Recent merges are owed until a
 * delivered wake names them, whichever conversation launched the lane.
 * Other high-signal events retain #1285's terminal-lane filter.
 * A `stage_completed` for a pipeline that closed yesterday is a fact about the
 * past — nothing is owed on it, and a wake that carries it spends a resumed
 * host and a paid turn establishing exactly that.
 */
function eventVersion(event: SeatTickEventInput): string {
  const prefix = event.type === "pipeline_merged" ? "merge-event"
    : event.type === "publication_language_hint" ? "publication-language-hint" : "lane-event";
  return `${prefix}:${event.seq}`;
}

function isOwedEvent(event: SeatTickEventInput, input: SeatTickCheckInput, shown: ReadonlySet<string>): boolean {
  if (shown.has(eventVersion(event))) return false;
  if (event.type === "publication_language_hint" || event.type === "pipeline_merged") {
    const at = Date.parse(event.at);
    return event.pipelineId !== null && Number.isFinite(at) && input.now - at < input.policy.backlogAfterMs;
  }
  return isTerminalHighSignalEvent(event.type) && !event.pipelineTerminal;
}

/**
 * How far this check may move the cursor with no wake at all.
 *
 * The page is walked oldest-first and stops at the first event that is still
 * owed, so the seal covers exactly the history in front of it: routine progress
 * and finished-lane events other than unannounced recent merges. Null means
 * the very first pending event is owed and the cursor stays where it is.
 *
 * This is what stops a backlog from costing one resume per page. The bound that
 * makes a wake cheap — {@link SeatTickPolicy.itemsPerWake} items, once per
 * project per interval — turned into a ten-hour tail the moment the cursor fell
 * behind, because every page of history had to be carried to a seat before the
 * next one could be read. A page of history is discharged by one look instead,
 * and a check costs nothing.
 */
function dischargedThrough(input: SeatTickCheckInput, cursor: number | null, shownItems: ReadonlySet<string>): number | null {
  let sealed = cursor;
  for (const event of input.events) {
    if (isOwedEvent(event, input, shownItems)) break;
    /* A floor, never a subtraction: the cursor may only ever move forwards,
       whatever order a page reaches this. */
    sealed = Math.max(sealed ?? event.seq, event.seq);
  }
  return sealed;
}

/**
 * Whether the seat's turn is genuinely progressing, which is the only thing
 * that earns a dropped tick.
 *
 * The dead-host-over-an-open-turn case is why this is a positive test rather
 * than `turn === "busy"`. A seat whose host died mid-turn keeps a `busy` turn
 * on the registry forever, so a plain busy check skipped that seat at every
 * five-minute check for as long as the record stood — a permanent silence
 * produced by exactly the condition the wake exists to clear. Here the registry
 * decides: `running`, `waiting` under a turn the transcript still shows open (a
 * provider retry deadline) and `starting` (inside the launch grace, which
 * expires into `stalled` or `gone` on its own) are progress; everything else,
 * absent verdicts included, is not.
 */
export const AUTO_ROTATE_COOLDOWN_MS = 60 * 60_000;
export const AUTO_ROTATE_NUDGE_AFTER_MS = 15 * 60_000;
/** Below a compaction point Claude is known to use, the rotation trigger sits at
    this share of it, so a seat between ticks still rotates before Claude compacts. */
export const AUTO_ROTATE_COMPACTION_MARGIN = 0.9;

export function seatTurnProgressing(seat: SeatTickSeatInput): boolean {
  if (seat.turn !== "busy") return false;
  const activity = seat.activity;
  if (!activity) return false;
  /* `waiting` covers two different seats. One is a turn held open by a provider
     retry deadline, which is progress. The other is `host_alive_turn_idle`: the
     transcript says the turn SETTLED and only the registry's record still calls
     it open — a seat sitting available, which the tick then skipped at every
     check for as long as the stale record stood (#1262). The evidence the
     verdict came from decides between them. */
  if (activity.lifecycle === "waiting") return activity.turnState === "busy";
  return activity.lifecycle === "running" || activity.lifecycle === "starting";
}

/**
 * The lanes that are not moving, and the clause that says so.
 *
 * Two sources, neither of them arithmetic over attempt timestamps. Parked is
 * the durable pipeline state, read through the monitor's one stall rule
 * (`evidenceStallReason`). Silence under an open turn is the registry's own
 * activity verdict for the conversation running the stage — the same answer
 * `agent_activity` gives, already reconciled with host death. Subtracting the
 * newest attempt instant from the clock would instead call a long-running stage
 * stalled while its host was writing to the transcript.
 */
function verifiedIdle(activity: SeatTickActivity | null | undefined): boolean {
  return activity?.verified === true && activity.activity?.state === "idle";
}
function idleReason(activity: SeatTickActivity): string {
  const minutes = Math.floor((activity.activity?.idleForMs ?? 0) / MINUTE_MS);
  const at = activity.lastRecordAt ? new Intl.DateTimeFormat("uk", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" }).format(new Date(activity.lastRecordAt)) : "?";
  return `стоїть ${minutes} хв: no transcript record since ${at} UTC and no running process`;
}
function suppressStall(activity: SeatTickActivity): boolean {
  return activity.verified === false || activity.activity?.state === "checking";
}

function stalledLanes(input: SeatTickCheckInput): { pipeline: SeatTickPipelineInput; reason: string }[] {
  const options = { now: new Date(input.now), stallAfterMs: null };
  const found: { pipeline: SeatTickPipelineInput; reason: string }[] = [];
  for (const pipeline of input.pipelines) {
    if (!isOpenLane(pipeline) || pipeline.pausedBy) continue;
    /* Once the stage attempt is durably failed, its host-death alarm is over.
       The parked lane and its stored failure remain visible through the normal
       decision surface, without retaining the old running-host stall. */
    if (pipeline.stageAttemptState === "failed") continue;
    const parked = evidenceStallReason({ kind: "pipeline", id: pipeline.id, state: pipeline.state, updatedAt: pipeline.updatedAt }, options);
    if (parked) {
      found.push({ pipeline, reason: parked });
      continue;
    }
    const activity = pipeline.stageActivity;
    if (activity && (activity.lifecycle === "gone" && activity.reason === "host_gone_turn_unverified" || !suppressStall(activity))
      && (verifiedIdle(activity) || activity.lifecycle === "stalled" || activity.lifecycle === "gone")) {
      const stage = pipeline.stageId ? ` stage ${pipeline.stageId}` : "";
      found.push({
        pipeline,
        reason: verifiedIdle(activity) ? idleReason(activity) : `pipeline ${pipeline.id}${stage} runs a turn the registry reports ${activity.lifecycle} (${activity.reason})`,
      });
    }
  }
  return found;
}

/**
 * The children that are not moving (#1465), by the same two rules as the lanes
 * above and never by arithmetic over a launch instant.
 *
 * The liveness plane's verdict for the child's open turn is the first: a
 * `stalled` or `gone` verdict is the registry's own, already reconciled with
 * host death. The second is the registry's own evidence with no verdict to ask
 * for: a turn the registry records open with no host anywhere behind it. The
 * gather reports that as a `gone` verdict from the registry, so it reaches
 * here through the same clause. A long-running live turn the plane calls
 * `running` is never here, however long it has been open.
 */
function stalledChildren(input: SeatTickCheckInput): { child: SeatTickChildInput; reason: string }[] {
  const found: { child: SeatTickChildInput; reason: string }[] = [];
  for (const child of input.children) {
    if (!isRunningChild(child)) continue;
    const activity = child.activity;
    if (activity && !suppressStall(activity) && (verifiedIdle(activity) || isStalledActivity(activity))) {
      found.push({ child, reason: verifiedIdle(activity) ? idleReason(activity) : `child ${child.conversationId} runs a turn the registry reports ${activity.lifecycle} (${activity.reason})` });
    }
  }
  return found;
}

/** A measured idle episode is urgent even while the seat's turn progresses. */
function verifiedIdleWakeDue(input: SeatTickCheckInput): boolean {
  const reported = new Set(input.state.reportedStalls ?? []);
  return stalledLanes(input).some(entry => verifiedIdle(entry.pipeline.stageActivity) && !reported.has(laneStallToken(entry.pipeline)))
    || stalledChildren(input).some(entry => verifiedIdle(entry.child.activity) && !reported.has(childStallToken(entry.child)));
}

/**
 * The lanes and children whose turn waits on a tool permission request nobody
 * answered (#2215), each with the line that names it: the tool, what it would
 * run and why the engine asked. Read from the same activity verdict as a stall,
 * so a request the host already answered is never listed.
 */
function pendingPermissionItems(input: SeatTickCheckInput): SeatTickItem[] {
  const items: SeatTickItem[] = [];
  const describe = (activity: SeatTickActivity): string => {
    const request = activity.permission;
    if (!request) return "waits on a tool permission request";
    const command = request.command ? ` \`${request.command.replace(/\s+/g, " ").slice(0, 160)}\`` : "";
    const reason = request.reason ? ` (${request.reason.replace(/\s+/g, " ").slice(0, 200)})` : "";
    return `waits on a ${request.tool} permission request${command}${reason}; answer it with conversation_action permission`;
  };
  for (const pipeline of input.pipelines) {
    const activity = pipeline.stageActivity;
    if (!isOpenLane(pipeline) || activity?.reason !== "permission_request") continue;
    const stage = pipeline.stageId ? ` stage ${pipeline.stageId}` : "";
    items.push({ kind: "permission", id: pipeline.id, label: `${pipeline.title} —${stage} ${describe(activity)}` });
  }
  for (const child of input.children) {
    const activity = child.activity;
    if (!isRunningChild(child) || activity?.reason !== "permission_request") continue;
    items.push({ kind: "permission", id: child.conversationId, label: `${child.title} — spawned child ${describe(activity)}` });
  }
  return items;
}

/** The registry's verdict that no live host is behind this turn. */
function isStalledActivity(activity: SeatTickChildInput["activity"]): boolean {
  return activity !== null && (activity.lifecycle === "stalled" || activity.lifecycle === "gone");
}

/**
 * Whether the Viewer can read this child's transcript at all (#1783).
 *
 * A child whose transcript is outside every scanner root, or gone from disk,
 * cannot be read by the seat and can never be harvested by anyone: the wake
 * that lists it asks for work no seat can do, and it asks again every hour for
 * ever, because nothing the seat does can discharge it. One of these reached a
 * single wake five times. It is skipped with its own reason in the summary,
 * which is the one thing that IS actionable about it — the transcript is
 * somewhere this Viewer does not scan.
 */
function isHarvestable(child: SeatTickChildInput): boolean {
  return child.transcript !== "unresolvable";
}

/**
 * The child's own clock: the instant IT last did something, and the only kind
 * of instant the age test may read (#1783).
 *
 * Two fields, in order, and nothing else. `terminalAt` is the registry's
 * record of when the child's turn ended, which exists only for a turn that
 * ended; `lastRecordAt` is the last record of its transcript, which a child
 * writes and nothing else does. Neither is `observedAt` or the
 * conversation's `updatedAt` — a rescan or a host-retirement sweep stamps
 * hundreds of rows with one of those, and reading them is what made the #1749
 * age test a no-op.
 *
 * In that order, and never the later of the two. A recorded terminal instant
 * is the registry's note of when this child's work ended, written once; the
 * file's last record is a fallback for the child that has no such note and
 * never will, and it is a file timestamp, which a copy or a mirror can move
 * without the child having done anything. Reading the later of them would put
 * a refreshable clock back in front of a fixed one, which is the shape of the
 * defect this test has now been wrong about twice. A child re-instructed since
 * it settled loses nothing by it: its turn is open again, so it HAS no
 * recorded terminal instant and its transcript is what speaks for it.
 */
function childOwnInstant(child: SeatTickChildInput): number {
  const terminalAt = child.terminalAt ? Date.parse(child.terminalAt) : Number.NaN;
  if (Number.isFinite(terminalAt)) return terminalAt;
  const recordAt = child.lastRecordAt ? Date.parse(child.lastRecordAt) : Number.NaN;
  if (Number.isFinite(recordAt)) return recordAt;
  /* The spawn's own instant, last (#1881): written once when the seat spawned
     the child, and the only clock a child with no terminal instant and no
     readable transcript has. It is never later than anything the child did,
     so it can only call a child older than it is — the safe side of an age
     test whose failure is a predecessor's worker reaching this seat. */
  return child.spawnedAt ? Date.parse(child.spawnedAt) : Number.NaN;
}

/**
 * The state a landed wake records about a child line, so the next wake can
 * tell whether anything has moved since (#1783 round two).
 *
 * It is composed from what the line SHOWS. A harvest line shows the child's
 * latest owed outcome, and an outcome identity is one turn of one ledger
 * generation, so a child that ends another turn carries a different token and
 * is offered again — which is why the harvest's own acknowledgment is not
 * enough on its own here. A stall line shows a verdict about an open turn and
 * has nothing to acknowledge at all: a host that died over one leaves it open
 * for ever, so its token is the child's own last record, and the child is
 * offered again the moment it writes another one.
 *
 * The token carries no seat epoch, and does not need one: what a seat was shown
 * is that seat's, and `seatTickStateForEpoch` drops the whole record when a
 * check observes an epoch the row was not written under — alongside the stall
 * memory, so a successor re-observes a stall and reports it on its own second
 * check, as its predecessor did. Were the record instead read across a
 * rotation, this child would be the one it hurt: a dead host over an open turn
 * never writes another record, so its token never changes and a successor told
 * "unchanged" would never be told at all.
 */
function childStateToken(child: SeatTickChildInput, shows: string | null): string {
  const state = shows === null ? String(childOwnInstant(child)) : shows.slice(-32);
  return `${child.conversationId}@${state}`;
}

/** A day, the grace the designation clock is read with (#1749). */
const STALE_CHILD_GRACE_MS = 24 * 60 * MINUTE_MS;

/**
 * Whether a terminal child's outcome belongs to THIS seat's board (#1749).
 *
 * Two ways it does not, and each was in the evidence the issue was filed on.
 * The first is age: a wake to seat epoch 173 listed five children that finished
 * on the 4th and 5th of September, whose handoffs had been delivered to the
 * manager of that day and receipted. A terminal instant more than a day older
 * than the seat's own designation is a fact about a predecessor's board; this
 * seat cannot harvest it, and every wake that carried one spent five item slots
 * saying so.
 *
 * The second is the harvest itself. An outcome identity is a turn of a ledger
 * generation, so a child re-read from a fresh cursor mints a NEW owed outcome
 * for an outcome that was consumed weeks ago — which is how one child reached
 * the same wake twice, once as failed and once as finished. The stamp a landed
 * wake leaves on the child answers it: an earlier epoch harvested this
 * conversation, and nothing has happened to it since.
 *
 * What the age test READS is the third thing, and #1749 got it wrong (#1783):
 * `terminalAt` used to fall back to the instant the registry last observed the
 * turn, or last rewrote the conversation. Both are the registry's own clock,
 * and a rescan or a host-retirement sweep stamps hundreds of conversations
 * with one of them — 773 of them shared a single instant on the board this was
 * filed from — so the test compared the sweep's clock against the designation
 * and excluded nothing. The source now offers the child's own terminal instant
 * or the last record of its transcript, and nothing else.
 *
 * Both are narrow on purpose, and both are measured against the designation. A
 * child that went terminal after this seat was designated is owed however many
 * earlier outcomes a predecessor took — a worker re-instructed since the
 * rotation is exactly that case — and a seat with no readable designation
 * instant, or a child with no readable terminal instant, stales nothing at all.
 * The rule may cost a wake an item it should have carried in none of them.
 */
function isStaleChild(child: SeatTickChildInput, seat: SeatTickSeatInput): boolean {
  const instant = childOwnInstant(child);
  const designatedAt = seat.designatedAt ? Date.parse(seat.designatedAt) : Number.NaN;
  if (!Number.isFinite(instant) || !Number.isFinite(designatedAt)) return false;
  if (instant < designatedAt - STALE_CHILD_GRACE_MS) return true;
  /* The harvest narrows the same window rather than opening a second one. A
     child an earlier epoch already took needs no day of grace — the outcome was
     consumed before this seat existed — but an outcome recorded AFTER the
     designation is this seat's work whatever a predecessor took, which is what
     keeps a child re-instructed since the rotation owed. */
  return typeof child.harvestedEpoch === "number" && child.harvestedEpoch < seat.seatEpoch && instant < designatedAt;
}

/** Why a wake is not listing this child, or null when it is listing it. The
    order is the order the reasons are reported in, most fundamental first. */
type SeatTickChildSkip = "unreadable" | "stale" | "unchanged" | "notified";

const SEAT_TICK_CHILD_SKIPS: readonly SeatTickChildSkip[] = ["unreadable", "stale", "unchanged", "notified"];

/** No wake has shown anything: what the two clauses about the CHILD are asked
    with, before the line that would show it exists. */
const EMPTY_SHOWN: ReadonlySet<string> = new Set<string>();

/** Children skipped for one reason, counted once each (#1783): the summary
    says how many CHILDREN it left out, never how many owed rows. */
function countSkipped(skipped: ReadonlyMap<string, SeatTickChildSkip>, reason: SeatTickChildSkip): number {
  let count = 0;
  for (const held of skipped.values()) if (held === reason) count += 1;
  return count;
}

/**
 * The one test both child paths apply (#1783 round two).
 *
 * Before this there were two, and each was missing what the other had. The
 * harvest tested the transcript and the age, and read the age off a field that
 * is null for every child whose host died over an open turn — which is how
 * three workers last written to on the 24th of August reached a wake to a seat
 * designated on the 18th of September. The stall path tested neither: a child
 * the registry reports `gone` under an open turn was listed whatever its age
 * and whether or not any seat could read a word of it, and two of those filled
 * the same wake. They are one list of children and one question about each of
 * them, so they are one test:
 *
 * - the Viewer can resolve its transcript, so a seat can read what it did;
 * - its own clock — its terminal instant, or the last record of its transcript
 *   when it has none — is no more than a day older than this seat's
 *   designation, and it is not an outcome an earlier epoch already took;
 * - and the state it would be shown in is not the state a landed wake has
 *   already shown this seat.
 *
 * A child with a readable transcript always has an instant, because the same
 * read produces both. A child with neither is one nothing can say anything
 * about, and it is reported unreadable rather than listed: the whole failure
 * being fixed here is a wake reason that can never stop being true.
 */
function childSkipReason(
  child: SeatTickChildInput,
  seat: SeatTickSeatInput,
  shows: string | null,
  shown: ReadonlySet<string>,
): SeatTickChildSkip | null {
  const fact = childFactsSkipReason(child, seat);
  if (fact) return fact;
  return shown.has(childStateToken(child, shows)) ? "unchanged" : null;
}

/**
 * The two clauses of that test that are facts about the CHILD, apart from the
 * one that is a fact about what this seat has been told (#1783 round two).
 *
 * They are apart because {@link hasOpenWork} needs exactly these two and must
 * not have the third. Whether a seat may be woken over a child is a question
 * about the child — can anything read it, and is its own clock this seat's
 * board or a predecessor's — and having been shown it an hour ago is no answer
 * to it. What being shown it governs is whether a wake REPEATS a line, which
 * is the item list's business and stays there.
 *
 * Both places had to take these, and only the item list did. A child the same
 * check had just declined to name still counted as open work, and still put
 * the interval agenda's clause about running children to true, so the hour
 * elapsing over two dead August workers raised a wake whose whole agenda was
 * the parenthetical saying they had been left out. That is the empty hourly
 * tick the interval clause exists to refuse, arriving under the reason that
 * says work is open.
 */
export function childFactsSkipReason(child: SeatTickChildInput, seat: SeatTickSeatInput): SeatTickChildSkip | null {
  /* A child that SETTLED is owed to the seat whether or not its transcript can
     be read (#1881): the registry's turn state is what says it ended, and the
     line that lists it says the transcript is unreadable and why. Skipping it
     was a finished worker the seat was never told about. A running or stalled
     child the seat cannot read is still not listed as work — it is named once
     beside the agenda, with its reason — because nothing about it is owed. */
  if (isStaleChild(child, seat)) return "stale";
  /* The completion notice owns a settled turn of a child this seat launched
     with notices on (spawn-completion-notice §6). A launch that failed before
     it ran never ends a turn, so it stays the harvest's; so does a child whose
     host died over an open turn, which is a stall and not a settled turn. */
  if (child.launcherNotice && child.status === "terminal" && child.outcome === "finished") return "notified";
  if (!isHarvestable(child) && child.status !== "terminal") return "unreadable";
  if (!Number.isFinite(childOwnInstant(child))) return "unreadable";
  return null;
}

/** A child a seat can act on: the two child-fact clauses above, asked where
    there may be no seat to ask them of. With no seat designated there is no
    designation to measure an age against and nothing to be stale relative to,
    so only the readable half is left. */
function isActionableChild(child: SeatTickChildInput, seat: SeatTickSeatInput | null): boolean {
  return seat ? childFactsSkipReason(child, seat) === null : isHarvestable(child) || child.status === "terminal";
}

/**
 * The seat's own settled lanes that are still standing (#1749).
 *
 * The backlog bound is the one {@link isUnstarted} applies to an assigned card,
 * and for the same reason: "the seat launched a lane and it completed" is true
 * for ever, so without a bound it is a wake reason nothing can discharge. Past
 * the bound the lane is history; inside it, a delivered announcement for its
 * current state discharges that news. A later state has its own announcement.
 */
function ownSettledLanes(input: SeatTickCheckInput): readonly SeatTickOwnLaneInput[] {
  return input.ownLanes.filter((lane) => {
    const movedAt = lane.updatedAt ? Date.parse(lane.updatedAt) : Number.NaN;
    return Number.isFinite(movedAt) && input.now - movedAt < input.policy.backlogAfterMs;
  });
}

function ownLaneLabel(lane: SeatTickOwnLaneInput): string {
  if (lane.settled === "provisioned") return `${lane.title} — lane you launched: provisioned, first stage running`;
  if (lane.settled === "provisioning-failed") {
    return `${lane.title} — lane you launched: provisioning failed, it never ran a stage: ${lane.detail || "no reason recorded"}`;
  }
  if (lane.settled === "needs_review") {
    /* #1938: never "finished". The wake says the last review failed and the
       head is unreviewed, with both heads, so nobody merges on it. */
    const review = lane.review;
    const short = (sha: string | null | undefined) => shortId(sha ?? "unknown");
    const verdict = review ? `${review.stageId} said ${review.lastVerdict} with ${review.findings} finding${review.findings === 1 ? "" : "s"} on ${short(review.reviewedHead)}; ` : "";
    return `${lane.title} — lane you launched: last review failed, head unreviewed: ${verdict}current head ${short(review?.currentHead)} was never reviewed. The review budget is fixed: accept the head with pipeline_action accept-head when the findings are fixed, or ask the operator with publish_prototype_review and dismiss_attention escalate {reviewId}`;
  }
  const settled = lane.settled === "completed"
    ? "completed"
    : lane.settled === "failed"
      ? "a stage failed"
      : "parked on a decision";
  return `${lane.title} — lane you launched: ${settled}${taskWaitNote(lane.taskWaits)}`;
}

/** #2187 §5.3: a finished marked lane whose task's move to Done waits. */
function taskWaitNote(open: number | undefined): string {
  return open ? `; task waits for ${open} open pipeline${open === 1 ? "" : "s"}` : "";
}

/**
 * One entry per child, in harvest order, carrying its latest state and every
 * owed outcome behind it (#1783).
 *
 * An outcome identity is one turn of one ledger generation, so a worker the
 * seat spawned once holds as many owed rows as it has ended turns. On the
 * board this was filed from, 209 owed rows stood for 67 children and one of
 * them held 63 of the rows; the agenda took them one row at a time, so a
 * single wake said the same child had finished and failed five times over and
 * held thirty-five items back behind it.
 *
 * The child keeps the place of its OLDEST owed outcome — the order the bound
 * cuts on is unchanged — and is described by its latest one, which is what the
 * seat has to act on. The outcomes behind it travel with the line so a landing
 * acknowledges all of them: a child the seat was shown and answered once is
 * not shown again until it ends another turn.
 */
interface SeatTickHarvestEntry {
  child: SeatTickChildInput;
  /** Every owed outcome this one line stands for, oldest first. */
  outcomeIds: readonly string[];
}

function collapseHarvest(owed: readonly SeatTickChildInput[]): SeatTickHarvestEntry[] {
  const order: string[] = [];
  const held = new Map<string, { child: SeatTickChildInput; outcomeIds: string[] }>();
  for (const child of owed) {
    const entry = held.get(child.conversationId);
    if (!entry) {
      order.push(child.conversationId);
      held.set(child.conversationId, { child, outcomeIds: child.outcomeId ? [child.outcomeId] : [] });
      continue;
    }
    /* Harvest order is oldest first, so the last row seen is the latest state. */
    entry.child = child;
    if (child.outcomeId) entry.outcomeIds.push(child.outcomeId);
  }
  return order.map((id) => held.get(id)!);
}

/** The terminal children in harvest order: the one that finished first is
    named first, so a bound that holds some back holds back the newest. */
function terminalChildren(input: SeatTickCheckInput): SeatTickChildInput[] {
  return input.children.filter(isTerminalChild).sort((left, right) => {
    const at = (child: SeatTickChildInput): number => {
      const parsed = child.terminalAt ? Date.parse(child.terminalAt) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
    };
    return at(left) - at(right) || left.conversationId.localeCompare(right.conversationId);
  });
}

function elapsed(since: string | null, now: number, window: number): boolean {
  if (!since) return true;
  const at = Date.parse(since);
  return !Number.isFinite(at) || now - at >= window;
}

/**
 * The ordinary wake interval gate, exported so the gather can apply the same
 * clause rather than a second copy of it. Deploy settlement carries a
 * separate deadline flag into the decision.
 *
 * It reads `lastWakeAt`, which the project keeps across a rotation, so an
 * incoming seat inherits the bound rather than a clean slate the predecessor's
 * wake is missing from — and the interval is the project's own (#1275), which
 * is the default hour until someone records something else.
 */
export function seatTickWakeDue(lastWakeAt: string | null, now: number, wakeIntervalMs: number): boolean {
  return elapsed(lastWakeAt, now, wakeIntervalMs);
}

/**
 * Whether an evidence source is failing rather than blipping (#1298).
 *
 * "Cannot be read at all" is a claim about a RUN of failures. `gh` refusing
 * once is a rate limit or a flaky network, and putting a card on the board for
 * that would teach the operator to ignore the card. A run that has
 * outlived a whole wake interval is the other thing — the credential is missing,
 * the command is not installed, the host config points nowhere — and that is
 * worth saying once, out loud.
 *
 * The project's own interval is the threshold rather than a number of checks,
 * because the check cadence is not what "how long has this been broken" means,
 * and because the same predicate then bounds the retry: past this point the
 * source is asked at the rate its answer could possibly change a wake, and no
 * faster.
 */
export function seatTickSourceGapStanding(gap: SeatTickSourceGap | null, now: number, wakeIntervalMs: number): boolean {
  if (!gap) return false;
  const since = Date.parse(gap.since);
  /* A run whose start cannot be read is not a run anything may be concluded
     from, so it is treated as freshly failing: it keeps the fast retry and
     raises no card. */
  return Number.isFinite(since) && now - since >= wakeIntervalMs;
}

/**
 * Whether the source is asked again on this check.
 *
 * Inside the first interval of a run, every check asks — a transient failure
 * must recover at the check interval, not an hour later. Once the run stands
 * (above), the subprocess is paid for at most once per wake interval: the
 * answer cannot raise a wake more often than that anyway, and a source that
 * has been dead all day should not cost one process per project every five
 * minutes for ever.
 *
 * Slowing the read can never slow a decision, because a check that does not
 * ask replays the gap it already knows about — see
 * {@link SeatTickCheckInput.pullRequestsUnavailable}. Every verdict in between
 * is the verdict a fresh failed read would have produced.
 */
export function seatTickSourceRetryDue(gap: SeatTickSourceGap | null, now: number, wakeIntervalMs: number): boolean {
  if (!gap || !seatTickSourceGapStanding(gap, now, wakeIntervalMs)) return true;
  const attempted = Date.parse(gap.lastAttemptAt);
  return !Number.isFinite(attempted) || now - attempted >= wakeIntervalMs;
}

/** The run of failures after one attempt failed: a new one, or the standing one
    advanced. `since` and `reported` belong to the RUN, so neither is reset by a
    later failure inside it — only an answer clears the row. */
export function seatTickSourceGapAfterFailure(
  gap: SeatTickSourceGap | null,
  kind: SeatTickPullRequestGap | SeatTickChildrenGap,
  at: string,
): SeatTickSourceGap {
  if (!gap) return { gap: kind, since: at, lastAttemptAt: at, attempts: 1, reported: false };
  return { ...gap, gap: kind, lastAttemptAt: at, attempts: gap.attempts + 1 };
}

/** The token the pull-request half carries when the source could not be read
    (#1298). Shared with the composer, so the two halves cannot drift apart. */
export const FINGERPRINT_UNREAD = "unread";

/**
 * Whether the board moved between two checks — the question the retry guard is
 * an answer to, and the one place a fingerprint is interpreted rather than
 * compared.
 *
 * Plain inequality answered it until one of the sources behind the digest
 * could go missing (#1298). An unreadable pull-request source contributes no
 * rows, which is byte-for-byte what a merged pull request contributes, so a
 * source failing every other check made the digest alternate between two
 * values and every wake looked like it had landed on a changed board. The
 * guard would never have reached its count, and the gap that is supposed to
 * cost nothing would have bought an unbounded wake for every reason on it.
 *
 * So the unreadable half says nothing instead of saying "empty": it can
 * neither invent movement nor claim stillness, and the answer rests on the
 * evidence both checks actually read. A digest from before this shape is
 * compared whole, which reads as one movement on the first check after it
 * changes and settles from there.
 */
export function seatTickBoardMoved(previous: string | null, current: string): boolean {
  if (previous === null) return true;
  const before = splitFingerprint(previous);
  const now = splitFingerprint(current);
  if (!before || !now) return previous !== current;
  if (before.board !== now.board) return true;
  /* The board part matched, so whatever moved has to have moved in the part one
     of these two checks could not read. Neither of them knows that it did. */
  if (before.pullRequests === FINGERPRINT_UNREAD || now.pullRequests === FINGERPRINT_UNREAD) return false;
  return before.pullRequests !== now.pullRequests;
}

function splitFingerprint(fingerprint: string): { board: string; pullRequests: string } | null {
  const cut = fingerprint.indexOf(".");
  if (cut <= 0 || cut === fingerprint.length - 1) return null;
  return { board: fingerprint.slice(0, cut), pullRequests: fingerprint.slice(cut + 1) };
}

/** The retry-guard count that applies right now: a board that moved since the
    last wake means nothing is being re-sent. */
function guardCount(state: SeatTickProjectState, kind: SeatTickWakeReasonKind, fingerprint: string): number {
  if (seatTickBoardMoved(state.lastWakeFingerprint, fingerprint)) return 0;
  return state.wakesWithoutChange[kind] ?? 0;
}

/**
 * The board card that says a project's tick is deliberately off or slowed
 * (#1275), or that it is back on the default.
 *
 * A tick that has gone quiet with nothing anywhere saying why is
 * indistinguishable from a tick that broke, and that is the worse failure of
 * the two. So while the settings depart from the default the board carries the
 * setting, its reason and who set it; when they are back at the default the
 * same card is resolved rather than left standing over a tick that is ticking.
 *
 * A project nobody has ever configured emits nothing at all — no card to raise
 * and none to resolve — so it costs exactly what it cost before this existed.
 */
function settingsCards(input: SeatTickCheckInput): SeatTickCard[] {
  const settings = input.settings;
  if (!settings.configured) return [];
  const context = { enabled: settings.enabled, wakeIntervalMs: settings.wakeIntervalMs, reason: settings.reason, until: settings.until, setBy: settings.setBy, updatedAt: settings.updatedAt };
  return [{
    ref: SEAT_TICK_SETTINGS_REF,
    kind: "tick-settings",
    state: settings.isDefault ? "resolved" : "open",
    settings: context,
    detail: seatTickSettingsCardDetail(settings),
  }];
}

/**
 * What a settings card says the SETTING is, in one clause.
 *
 * Exported because the operator's settings route shows the card text a change
 * would raise before the next check raises it (#1681), and a second copy of
 * this sentence is how the board and the control start wording one setting two
 * ways.
 */
export function seatTickSettingsCardDetail(
  settings: Pick<EffectiveSeatTickSettings, "enabled" | "wakeIntervalMs" | "isDefault" | "lapsed">,
): string {
  if (settings.isDefault) {
    return settings.lapsed
      ? "the recorded tick setting reached its expiry, so this project is back on the default wake interval"
      : "this project is on the default tick settings";
  }
  return settings.enabled
    ? `wakes for this project are set to one every ${Math.round(settings.wakeIntervalMs / MINUTE_MS)} minute(s)`
    : "ticking is off for this project: no wake will be sent until it is turned back on";
}

/**
 * What this check could not read, in the form the wake carries it (#1298).
 *
 * One entry per source, and today the pull-request read is the only source that
 * can fail without failing the whole check. The clause is written for the seat:
 * it says which evidence is missing and which obligation therefore cannot be
 * named, so a seat acting on the rest of the wake knows what is NOT in it.
 */
function evidenceGaps(input: SeatTickCheckInput): SeatTickEvidenceGap[] {
  const gaps: SeatTickEvidenceGap[] = [];
  const gap = input.pullRequestsUnavailable;
  if (gap) {
    gaps.push({
      source: "pull-requests",
      gap,
      detail: `the open pull requests of this project's finished lanes could not be read (${gap}), `
        + "so a pull request a finished lane left unmerged cannot be named in this wake",
    });
  }
  /* The second source that can fail without failing the whole check (#1465).
     Children the check could not account for are unknown children: not open
     work, not harvested, not quiet. The token says which condition stands. */
  if (input.childrenUnavailable) {
    gaps.push({
      source: "children",
      gap: input.childrenUnavailable,
      detail: `the seat's spawned children could not be read (${input.childrenUnavailable}): `
        + `${seatTickChildrenGapClause(input.childrenUnavailable)}, so a running or finished worker cannot be named in this wake`,
    });
  }
  return gaps;
}

/**
 * What each children-source condition means, in one clause a seat or an
 * operator can act on (#1465). Shared by the wake's gap line, the error
 * verdict and the standing card, so the three cannot describe one token three
 * ways.
 */
export function seatTickChildrenGapClause(gap: SeatTickChildrenGap): string {
  switch (gap) {
    case "registry-unreadable": return "the registry read failed";
    case "children-unindexed": return "the registry backend has no indexed lineage projection, so children cannot be paged";
    case "migration-pending": return "the SQLite accounting has not finished importing the legacy tick state";
    case "migration-blocked": return "the legacy tick state at state/seat-tick.json cannot be imported and blocks every wake until it is fixed or removed";
    case "discovery-incomplete": return "an owner's lineage page or the seat file's revocations could not be read to the end";
    case "ledger-gap": return "a child's event ledger was replaced, torn, malformed or skipped a sequence";
    case "ledger-pending": return "a child left its running state and its ledger has not been read yet";
    case "child-departed": return "a tracked child no longer projects under this seat and project";
    case "child-unplaced": return "a child has no conversation record or an unobserved turn with no host behind it";
  }
}

/**
 * The board card for a source that cannot be read at all, raised once per
 * outage (#1298).
 *
 * The journal already carried every failure, and the whole failure was that
 * nobody reads a journal: a `gh` that could not authenticate failed on every
 * check from the day the feature shipped, and the first person to notice was
 * the operator asking why the seat had been quiet for four hours. So a run of
 * failures that outlives the wake interval — long enough that this is
 * configuration rather than weather — is put where an operator looks.
 *
 * Once, and only once: {@link SeatTickSourceGap.reported} is the tick's own
 * memory of having said it, so closing the card does not summon it again five
 * minutes later. The row clears when the source answers, which is what makes
 * the next outage a new card rather than a silent one.
 *
 * The row it returns is what to remember AFTER the report exists, and it is
 * deliberately not folded into {@link SeatTickDecision.state}: `reported` is a
 * claim about the board, the board write can fail, and a decision that records
 * the claim anyway suppresses the one report this whole mechanism owes the
 * operator, permanently. The controller writes it once the card is there.
 *
 * `since` is the outage's own identity, which is why it travels on the card as
 * {@link SeatTickCard.instance}: every outage of this source shares one `ref`,
 * so the create receipt of the first card would replay for the second one and
 * put nothing on a board the first card has since been completed off.
 */
function sourceGapReport(
  input: SeatTickCheckInput,
  source: "pull-requests" | "children",
): { card: SeatTickCard; gap: SeatTickSourceGap } | null {
  const gap = source === "pull-requests" ? input.state.pullRequestGap : input.state.childrenGap;
  const unavailable = source === "pull-requests" ? input.pullRequestsUnavailable : input.childrenUnavailable;
  if (!unavailable || !gap || gap.reported) return null;
  if (!seatTickSourceGapStanding(gap, input.now, input.settings.wakeIntervalMs)) return null;
  const since = `${gap.since.slice(0, 16).replace("T", " ")} UTC (${gap.gap}, ${gap.attempts} attempt(s))`;
  return {
    card: {
      ref: seatTickSourceGapRef(source),
      kind: "source-unreadable",
      instance: gap.since,
      detail: source === "pull-requests"
        ? `The open pull requests of this project's finished lanes have not been readable since ${since}`
        /* The children card names the condition AND what it means (#1465):
           these tokens call for different hands — a blocked migration wants
           the legacy file looked at, a torn ledger wants nothing, a departed
           child wants the seat's spawn records checked. */
        : `The seat's spawned children have not been fully accountable since ${since}: `
          + seatTickChildrenGapClause(gap.gap as SeatTickChildrenGap),
    },
    gap: { ...gap, reported: true },
  };
}

/**
 * One check's decision, plus the standing tick-settings card.
 *
 * The card is composed here rather than inside each branch because it is not a
 * conclusion about the board at all: it is what the settings say, and it is
 * owed identically whether the check woke the seat, skipped it or found
 * nothing.
 */
export function seatTickDecision(input: SeatTickCheckInput): SeatTickDecision {
  if (isLegatusProject(input.project)) return decideLegatus(input);
  const urgent = input.seatAgenda?.find(entry => entry.urgent === 1 && entry.sender);
  const at = new Date(input.now).toISOString();
  if (urgent?.sender && input.seat) {
    const wake = agendaWake([urgent], input.policy.itemsPerWake);
    return { verdict: { ...wake, urgentLegatus: { project: urgent.source_project, conversationId: urgent.sender } },
      state: { ...input.state, lastCheckAt: at, seatEpoch: input.seat.seatEpoch }, cards: [] };
  }
  const leads = new Map<SeatTickWakeReasonKind, SeatTickItem>();
  const decision = decide(input, leads);
  const cards = [...decision.cards, ...settingsCards(input)];
  const agenda = input.seatAgenda ?? [];
  if (!agenda.length || !input.seat || !input.settings.enabled) return { ...decision, cards };
  if (decision.verdict.kind === "wake" && !decision.verdict.catchUp) {
    // Keep priority signals at the head of both the item page and its rendered
    // text. The renderer can omit later lines without crediting those items.
    const ordinary = decision.verdict.items;
    const firstRoutine = ordinary.findIndex(item => !item.diskPressureEpisode
      && !(item.kind === "signal" && item.id.startsWith("prototype-answer:")));
    const priorityCount = firstRoutine === -1 ? ordinary.length : firstRoutine;
    const reserved = new Set([...heldAsks(ordinary, input.policy.itemsPerWake, decision.verdict.seatOwnedLanes), ...leads.values()]);
    const held = ordinary.slice(priorityCount).filter(item => reserved.has(item));
    const agendaVerdict = agendaWake(agenda, input.policy.itemsPerWake - priorityCount - held.length);
    const room = input.policy.itemsPerWake - priorityCount - held.length - agendaVerdict.items.length;
    const items = [...ordinary.slice(0, priorityCount), ...held, ...agendaVerdict.items,
      ...ordinary.slice(priorityCount).filter(item => !held.includes(item)).slice(0, room)];
    return { ...decision, cards, verdict: { ...decision.verdict, items,
      reasons: [...decision.verdict.reasons, ...agendaVerdict.reasons],
      deferred: decision.verdict.deferred + agendaVerdict.deferred + ordinary.length + agendaVerdict.items.length - items.length } };
  }
  if ((decision.verdict.kind === "quiet" || decision.verdict.kind === "proactive")
    && seatTickWakeDue(input.state.lastWakeAt ?? input.seat.designatedAt ?? null, input.now, input.settings.wakeIntervalMs)) {
    const shown = new Set(input.state.itemsShown);
    const owed = input.events.filter(event => isOwedEvent(event, input, shown));
    return { ...decision, cards, verdict: { ...agendaWake(agenda, input.policy.itemsPerWake), ...eventPage(owed) } };
  }
  return { ...decision, cards };
}

function eventPage(owed: readonly SeatTickEventInput[]) {
  const languageHints = owed.filter(event => event.type === "publication_language_hint").map(event => event.seq);
  return { ...(languageHints.length ? { languageHints } : {}), pendingEventSeqs: owed.map(event => event.seq) };
}

/** A task ask due its repeat: delivering its line earns the repeat stamp. */
function dueAskRepeat(item: SeatTickItem): boolean {
  return item.creditVersions?.some(version => version.startsWith(`${SEAT_TASK_REPEAT_KEY}@`)) ?? false;
}

/**
 * The `[ask]` lines a page keeps a place for (#5419). `worker-ask` wakes the seat
 * over them and only a printed line resets a repeat's clock, so neither the item
 * bound nor the forms may cut them: the due repeats, longest unshown first and at
 * most half the page, or else the first ask the lane roster does not name.
 */
function heldAsks(items: readonly SeatTickItem[], limit: number, rostered: readonly SeatTickSeatOwnedLane[] = []): SeatTickItem[] {
  const due = items.filter(dueAskRepeat).slice(0, Math.max(1, Math.floor(limit / 2)));
  return due.length ? due : items.filter(item => item.kind === "ask" && !rostered.some(lane => lane.id === item.id)).slice(0, 1);
}

/** The first `limit` offered items, the held asks among them. They stand where a
    new ask does: behind whatever {@link wakeItems} composes ahead of the asks. */
function itemPage(offered: readonly SeatTickItem[], composed: readonly SeatTickItem[], rostered: readonly SeatTickSeatOwnedLane[], limit: number, leads: Map<SeatTickWakeReasonKind, SeatTickItem>): SeatTickItem[] {
  const held = heldAsks(offered, limit, rostered);
  const ahead = held.length ? composed.slice(0, composed.findIndex(item => item.kind === "ask")) : [];
  const lead = offered.filter(item => ahead.includes(item)).slice(0, Math.max(0, limit - held.length));
  const ordered = [...new Set([...lead, ...held, ...offered])];
  // Reserve one representative per reason before filling spare slots. Keep
  // worker questions and their repeat quota in the established order.
  if (held[0] && leads.has("worker-ask")) leads.set("worker-ask", held[0]);
  const representatives = new Set(leads.values());
  const reserved = ordered.filter(item => held.includes(item) || representatives.has(item) || item.diskPressureEpisode);
  const page = new Set(reserved.slice(0, limit));
  for (const item of ordered) {
    if (page.size === limit) break;
    page.add(item);
  }
  return ordered.filter(item => page.has(item));
}

function agendaWake(entries: readonly SeatAgendaEntry[], limit: number): Extract<SeatTickVerdict, { kind: "wake" }> {
  const page = entries.slice(0, Math.max(0, limit));
  const items = page.map((entry): SeatTickItem => ({
    kind: "agenda",
    id: entry.kind === "legatus-message" ? entry.id : entry.ref,
    ...(entry.kind === "legatus-message" ? legatusAgendaItem(entry) : {
      label: entry.kind === "capacity-critical" ? `Critical machine pressure: ${entry.text}`
      : entry.kind === "seat-wakes" ? `Seat of ${entry.source_project}: ${entry.text}`
      : entry.reportDigest ? `Delegatus issue report ${entry.reportDigest} in ${entry.source_project}`
      : entry.kind === "legatus-question" ? `Form in ${entry.source_project}${entry.task_id ? `, task ${entry.task_id}` : ""}${entry.text ? ` — ${entry.text}` : ""}`
        : `Operator launched an agent in ${entry.source_project}`,
    }),
    itemVersion: agendaVersionFor(entry),
  }));
  const reasons = [...new Set(page.map(entry => entry.kind))]
    .map(kind => ({ kind, detail: kind === "legatus-message" ? "Legatus sent a message for the seat"
      : kind === "capacity-critical" ? "Critical machine pressure"
      : kind === "seat-wakes" ? "A project seat's wakes stopped or resumed"
      : kind === "legatus-question" ? "A form started waiting" : "The operator launched an agent" }));
  return { kind: "wake", items, reasons, deferred: entries.length - items.length, gaps: [],
    skippedChildren: { stale: 0, unreadable: 0, unchanged: 0 } };
}

function decideLegatus(input: SeatTickCheckInput): SeatTickDecision {
  const state = { ...input.state, lastCheckAt: new Date(input.now).toISOString(), seatEpoch: input.seat?.seatEpoch ?? null };
  if (!input.seat) return { verdict: { kind: "no-seat", detail: "Legatus has no designated seat" }, state, cards: [] };
  if (seatTurnProgressing(input.seat)) return { verdict: { kind: "skipped", reason: "seat-busy" }, state, cards: [] };
  if (!input.settings.enabled) return { verdict: { kind: "quiet", detail: "Legatus ticking is off" }, state, cards: [] };
  const events = input.seatAgenda ?? [];
  if (events.length) return { verdict: agendaWake(events, input.policy.itemsPerWake), state, cards: [] };
  if (!seatTickWakeDue(state.lastWakeAt ?? input.seat.designatedAt ?? null, input.now, input.settings.wakeIntervalMs)) {
    return { verdict: { kind: "quiet", detail: "Legatus tick is waiting for its next wake" }, state, cards: [] };
  }
  const verdict = agendaWake([], input.policy.itemsPerWake);
  verdict.reasons.push({ kind: "interval", detail: "The Legatus interval elapsed" });
  return { verdict, state, cards: [] };
}

function decide(input: SeatTickCheckInput, leads: Map<SeatTickWakeReasonKind, SeatTickItem>): SeatTickDecision {
  const at = new Date(input.now).toISOString();
  const unchanged = { ...input.state, lastCheckAt: at };

  if (!input.seat) {
    /* A project nobody ever designated an orchestrator for (#2170) is not
       missing one: the operator never asked for a seat, so an alert card about
       it in their Inbox reports an internal condition they cannot act on. */
    if (input.seatEverHeld === false) {
      return {
        verdict: { kind: "no-seat", detail: "the project has open work and has never had an orchestrator seat" },
        state: { ...unchanged, seatEpoch: null },
        cards: [],
      };
    }
    return {
      verdict: { kind: "no-seat", detail: "the project has open work and no active orchestrator seat" },
      state: { ...unchanged, seatEpoch: null },
      cards: [{
        /* The same ref the conversation monitor raises this condition under, so
           the two mechanisms cannot double-card one missing orchestrator. */
        ref: ORCHESTRATOR_ALERT_REF,
        kind: "no-seat",
        detail: "No active orchestrator seat holds this project, so the tick has nothing to wake",
      }],
    };
  }

  /* Routine evidence can be superseded by the seat's progressing turn. A
     newly verified idle agent still needs its first alert; after delivery its
     token restores the normal busy-seat gate. */
  if (seatTurnProgressing(input.seat) && !verifiedIdleWakeDue(input)) {
    return { verdict: { kind: "skipped", reason: "seat-busy" }, state: unchanged, cards: [] };
  }

  /* The seal (#1285) rides on every verdict from here down, a skipped check
     excepted — that one returns above and remembers nothing, deliberately. It
     is not a record of anything having been sent: it says this check looked at
     the history in front of the cursor and found nothing owed in it, which is
     a conclusion a quiet check is as entitled to as a wake. */
  /* The report ledger (docs/design/orchestrator-reports.md §5.1) is kept on
     every check that reaches here, the tick switched off included: owed
     outcomes discharge when their report lands, and the digest remembers the
     board it last saw reported. */
  const shownItems = new Set(input.state.itemsShown ?? []);
  const base: SeatTickProjectState = reportLedger(input, {
    ...unchanged,
    seatEpoch: input.seat.seatEpoch,
    eventsThrough: dischargedThrough(input, unchanged.eventsThrough, shownItems),
  });
  const stalled = stalledLanes(input);
  const stalledKids = stalledChildren(input);
  /* The stall MEMORY records every stall this check saw, eligible or not: it
     answers "was this stalled at the previous check too", which is a fact
     about the child rather than about what a wake may carry. */
  const stalledNow = [...stalled.map((entry) => entry.pipeline.id), ...stalledKids.map((entry) => childStallId(entry.child))];
  const ownLanes = ownSettledLanes(input);
  /* The children both paths may list, each put through the one eligibility
     test (#1783 round two), and what fails it counted by reason and never
     named. The harvest is per owed outcome and then collapsed to one entry per
     child (#1783), so the two clauses about the CHILD are applied to the rows
     and the clause about what a wake already showed is applied to the line
     that stands for them. */
  const skipped = new Map<string, SeatTickChildSkip>();
  const skip = (child: SeatTickChildInput, reason: SeatTickChildSkip): void => {
    const held = skipped.get(child.conversationId);
    /* One reason per child, the most fundamental of them: a child whose
       transcript cannot be read is that, whatever else is also true of it. */
    if (!held || SEAT_TICK_CHILD_SKIPS.indexOf(reason) < SEAT_TICK_CHILD_SKIPS.indexOf(held)) {
      skipped.set(child.conversationId, reason);
    }
  };
  const settledChildren = terminalChildren(input);
  const owedRows = settledChildren.filter((child) => {
    const reason = childSkipReason(child, input.seat!, child.outcomeId ?? null, EMPTY_SHOWN);
    if (reason) skip(child, reason);
    return reason === null;
  });
  const shown = new Set(input.state.childrenShown ?? []);
  const harvest = collapseHarvest(owedRows).filter((entry) => {
    const reason = childSkipReason(entry.child, input.seat!, entry.child.outcomeId ?? null, shown);
    if (reason) skip(entry.child, reason);
    return reason === null;
  });
  const offeredChildStalls = stalledKids.filter((entry) => {
    const reason = childSkipReason(entry.child, input.seat!, null, shown);
    if (reason) skip(entry.child, reason);
    return reason === null;
  });
  /* The interval agenda's own list of running children is the same list one
     more time, so it takes the two clauses that are facts about the CHILD
     (#1783 round two). Without them a child the stall path just declined to
     name — its transcript unreadable, its last record weeks before the
     designation — walked straight back onto the agenda one line lower, as
     "spawned child running". The third clause is deliberately not applied
     here: what a seat was shown an hour ago is not a reason to stop saying
     which of its workers are open, and the interval wake carries these only
     when nothing sharper displaced them. */
  const runningChildren = input.children.filter(isRunningChild).filter((child) => {
    const reason = childSkipReason(child, input.seat!, null, EMPTY_SHOWN);
    if (reason) skip(child, reason);
    return reason === null;
  });
  /* A child one path declined and another listed is LISTED, and the summary
     counts what the wake left out. A worker whose host died over an open turn
     reaches both paths under two different states, so without this the same
     wake would name it and say it had held it back. */
  for (const child of [...harvest.map((entry) => entry.child), ...offeredChildStalls.map((entry) => entry.child), ...runningChildren]) {
    skipped.delete(child.conversationId);
  }
  /* The unreadable children are named, each once, with the reason (#1881). A
     count of them said nothing anyone could act on: fourteen of them stood on
     every wake of the seat the issue was filed from, and which ones they were
     and why took a read of the registry to find out. A child already named
     under the same reason is counted as unchanged. */
  const unreadable = unreadableChildren(input.children, skipped, shown);
  const skippedChildren = {
    stale: countSkipped(skipped, "stale"),
    unreadable: countSkipped(skipped, "unreadable") - unreadable.named.length - unreadable.unchanged,
    unchanged: countSkipped(skipped, "unchanged") + unreadable.unchanged,
  };
  /* A measured ten-minute idle stretch is due immediately. Other stall
     sources retain their second sighting through attempt transitions. */
  const persistedStalls = stalled.filter((entry) => verifiedIdle(entry.pipeline.stageActivity) || input.state.stalledSeen.includes(entry.pipeline.id));
  const persistedChildStalls = offeredChildStalls.filter((entry) => verifiedIdle(entry.child.activity) || input.state.stalledSeen.includes(childStallId(entry.child)));
  const unknownChildren = input.children.filter((child) => child.status === "unknown").length;
  const autonomous = autonomyActive(input.settings.autonomy, input.now);
  const endReports = pendingAutonomyReports(input.settings, input.now);
  const reminders = seatTickReminders(input);
  const stoppedLanes = seatTickStoppedLanes(input, reminders);
  const asks = input.workerAsks ?? [];
  const seatOwnedTasks = asks.filter(ask => !ask.seatOwnedLane && ask.waitingTaskIds?.includes(ask.id));
  // Several task handoffs can share one lane. Its roster row is unique.
  const roster = new Map<string, SeatTickSeatOwnedLane>();
  for (const ask of asks) if (ask.seatOwnedLane) roster.set(ask.id, ask.seatOwnedLane);
  const seatOwnedLanes = [...roster.values()]
    .sort((a, b) => (a.sinceMs ?? Number.POSITIVE_INFINITY) - (b.sinceMs ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id));
  const overdueIds = new Set((input.overdueTasks ?? []).map(task => task.id));
  const unstarted = input.tasks.filter((task) => !overdueIds.has(task.id) && !taskIsOverdue(task, input.now) && (isUnstarted(task, input.now, input.policy.backlogAfterMs)
    || autonomous && !task.accepted && !task.hold && task.status === "inbox" && !task.owned && !task.runsOn));
  const backlog = input.tasks.filter(task => !task.accepted && !task.hold && task.status === "assigned" && !task.owned && !task.runsOn).length - unstarted.filter(task => task.status === "assigned").length;
  const intervalDue = seatTickWakeDue(input.state.lastWakeAt, input.now, input.settings.wakeIntervalMs);
  const taskPageDue = seatTickWakeDue(input.state.lastTaskWakeAt ?? input.state.lastWakeAt, input.now, input.settings.wakeIntervalMs);
  const taskPage = taskPageDue ? seatTickTaskPage(input, unstarted) : undefined;
  const openWork = hasOpenWork(input) || seatOwnedLanes.length > 0 || seatOwnedTasks.length > 0 || (taskPage?.due ?? 0) > 0;
  /* The bound shortens while the seat's own children are moving (#1881): a
     child that settled or stalled since the last wake is due at the next
     check, and running children bring the lane news interval to a quarter of
     an hour. Task pages and ordinary interval wakes use the project interval.

     A stall counts once it is confirmed, the same second sighting the stall
     reason waits for. And only a child with a live host behind it shortens the
     bound to the quarter hour: a worker whose host died over an open turn is
     named once by the stall path and then stays open for ever, so on a board
     that moves every check it would wake the seat four times an hour about a
     condition nothing but the seat's own cleanup ends. It keeps the project's
     own interval, as it did before. */
  /* A deployment the seat started settling is the same kind of news (#2063):
     the seat ended its turn for it, and an hour-long bound turned a five-minute
     deploy into thirty minutes of paused lanes. */
  const settledDeploys = seatSettledDeploys(input);
  const settledMaintenance = seatSettledMaintenance(input);
  // A delivered run must neither shorten the interval nor ride along as a
  // reason when another run settles. Blockers keep their per-seat delivery.
  const releaseAlerts = (input.releaseAlerts ?? []).filter(alert => alert.kind !== "release-settled" || !shownItems.has(alert.id));
  const childrenSettled = releaseAlerts.length > 0 || settledMaintenance.length > 0 || harvest.length > 0 || persistedChildStalls.length > 0 || settledDeploys.length > 0;
  const liveChildren = runningChildren.filter((child) => !isStalledActivity(child.activity));
  const childInterval = childrenSettled
    ? SEAT_TICK_SETTLED_CHILD_WAKE_INTERVAL_MS
    : liveChildren.length > 0 ? SEAT_TICK_RUNNING_CHILD_WAKE_INTERVAL_MS : Number.POSITIVE_INFINITY;
  const wakeDue = input.deploySettlementWakeDue === true
    || seatTickWakeDue(input.state.lastWakeAt, input.now, Math.min(input.settings.wakeIntervalMs, childInterval));

  const observed: SeatTickProjectState = { ...base, stalledSeen: stalledNow };

  /* Ticking is off for this project, so no wake and no proposal — and the
     check still runs, still reads the board and still writes its journal line.
     That is the difference the operator has to be able to see: a tick that is
     off keeps saying so every check, while a tick that broke says nothing at
     all. The stall memory above is kept fresh for the same reason: when the
     tick is turned back on it decides from what it has been watching rather
     than from a blank row. */
  if (!input.settings.enabled && endReports.length === 0) {
    return {
      verdict: {
        kind: "quiet",
        detail: input.settings.reason
          ? `ticking is off for this project: ${input.settings.reason}`
          : "ticking is off for this project",
      },
      state: quiet(observed, at),
      cards: [],
    };
  }

  // Ending the mode still owes its report after the operator disables wakes.
  // No work agenda is admitted through that reporting exception.
  if (!input.settings.enabled) {
    if (!wakeDue && input.state.autonomySummaryFor === endReports[0]!.startedAt) return { verdict: { kind: "quiet", detail: "autonomy end report already requested" }, state: quiet(observed, at), cards: [] };
    return { verdict: { kind: "wake", reasons: [{ kind: "autonomy-ended", detail: "the autonomy episode ended; its report is owed" }], items: [], deferred: 0, skippedChildren: { stale: 0, unreadable: 0, unchanged: 0 }, gaps: [], formPage: seatTickFormPage(input), reportLines: [autonomyEndInstructions(endReports[0]!)] }, state: observed, cards: [] };
  }

  const owedEvents = input.events.filter(event => isOwedEvent(event, input, shownItems));
  const journal = eventPage(owedEvents);
  const laneEvents = owedEvents.filter(event => event.type !== "publication_language_hint");
  const intervalAgenda = (taskPage?.due ?? 0) > 0 || seatOwnedLanes.length > 0 || input.pipelines.some(pipeline => isOpenLane(pipeline) && !pipeline.pausedBy) || runningChildren.length > 0 || input.signals.some(signal => signal.actionable !== false);
  const candidates: SeatTickWakeReason[] = [];
  if (endReports.length && (wakeDue || input.state.autonomySummaryFor !== endReports[0]!.startedAt)) candidates.push({ kind: "autonomy-ended", detail: "the autonomy episode ended; its report is owed" });
  if (autonomous && wakeDue && !input.pipelines.some(isOpenLane) && runningChildren.length === 0 && unstarted.length === 0) {
    candidates.push({ kind: "autonomy-idle", detail: "Find and start useful work: Inbox, then GitHub issues, board-maintenance suggestions, then your findings. Prioritize autonomous-marked tasks; respect worker slots and the forbidden list." });
  }
  const verifiedIdleDue = verifiedIdleWakeDue(input);
  const lastWake = instant(input.state.lastWakeAt);
  if (wakeDue || laneEvents.some(event => Date.parse(event.at) > lastWake)
    || ownLanes.some(lane => lane.settled === "needs_decision" || instant(lane.updatedAt) > lastWake)) {
    /* Fresh lane events are due on the next check. Routine progress never
       wakes on its own, and recent merges remain owed after their lane finishes.

       The count beside it is what the seat reads as "how much is there", so it
       counts what is owed and nothing else (#1285): "and 18 more" over a page
       that was almost entirely closed lanes described a queue that did not
       exist. A live event further down the journal than this check reads is
       NOT announced here; the pages of history in front of it are sealed away
       by the check itself at no cost, and the check that reaches it names it.
       A wake that says only "something is waiting further down" is the empty
       agenda this whole mechanism exists to stop sending. */
    /* The seat's own deploy leads (#2063): the seat ended its turn waiting on
       exactly this, and the lanes it paused for the deploy wait on its answer. */
    if (settledDeploys.length > 0) {
      const newest = settledDeploys.at(-1)!;
      const more = settledDeploys.length > 1 ? ` and ${settledDeploys.length - 1} more` : "";
      candidates.push({ kind: "deploy-settled", detail: `a deployment you started ${newest.phase === "succeeded" ? "succeeded" : `ended ${newest.phase}`}${more}` });
    }
    /* Then, and ahead of the lane events, because it is the seat's own work
       (#1749): a lane it launched that settled and is standing there is the
       obligation the tick was blind to for the whole of the evidence in that
       issue, while five slots went to children of seats two weeks retired. */
    for (const alert of releaseAlerts) candidates.push({ kind: alert.kind, detail: alert.label });
    if (settledMaintenance.length > 0) {
      const newest = settledMaintenance.at(-1)!;
      candidates.push({ kind: "maintenance-settled", detail: newest.state === "failed" ? `board maintenance failed: ${newest.failure?.kind}` : `board maintenance finished: ${newest.counts.tasks} task(s) changed, ${newest.log.attention.length} item(s) for the operator` });
    }
    if (ownLanes.length > 0) {
      candidates.push({ kind: "own-lane-settled", detail: "lanes you launched have settled" });
    }
    if (laneEvents.length > 0) {
      const first = laneEvents[0]!;
      const more = laneEvents.length > 1 ? ` and ${laneEvents.length - 1} more` : "";
      candidates.push({ kind: "lane-event", detail: `${first.type} since the last delivered wake${more}` });
    }
  }
  /* A worker or a stage waiting on the seat (docs/design/attention-auto-resolve.md)
     is off the operator's list because the seat answers it first, so it is
     due on the next check like a settled child. The delivered-item ledger
     suppresses duplicate first alerts; lanes still owned by the seat repeat
     at cadence until the board routes them elsewhere or clears them. */
  if (asks.length > 0) {
    const more = asks.length > 1 ? ` and ${asks.length - 1} more` : "";
    candidates.push({ kind: "worker-ask", detail: `a worker or stage waits on you first and is off the operator's list${more}: answer each where it asked, ${autonomous ? "decide yourself and record the decision with an undo path" : "or ask the operator in a decision form (publish_prototype_review) and dismiss_attention escalate {reviewId}"}` });
  }
  // A newly owed outcome is due on the next check, including after a recent
  // interval wake. Delivery accounting still discharges it exactly once.
  if (harvest.length > 0) {
    const first = harvest[0]!;
    const more = harvest.length > 1 ? ` and ${harvest.length - 1} more` : "";
    candidates.push({ kind: "child-terminal", detail: `a spawned child ${first.child.outcome ?? "finished"} and its outcome is not yet announced by a delivered seat-tick wake${more}. Reading the transcript alone does not acknowledge this announcement` });
  }
  if (intervalDue) {
    /* The mirror image (#1289), and it is a wake reason rather than a silence
       for one reason: a lane that finished with its pull request unmerged is
       the seat's next obligation, and the tick could not see one. It takes no
       shortcut around the bound — same interval above, same retry guard below —
       and it clears itself when the pull request merges or closes.

       This is the ONE reason a pull-request gap withholds, and it withholds it
       by having nothing to name: an unreadable source carries no rows, so the
       clause below is simply false (#1298). Every other candidate is composed
       from evidence this check did read. */
    if (input.pullRequests.length > 0) {
      const first = input.pullRequests[0]!;
      const more = input.pullRequests.length > 1 ? ` and ${input.pullRequests.length - 1} more` : "";
      /* #2187 §3.5: a lane can now complete on a spent review budget with a
         head no reviewer saw, and the seat that merges it reads that here. */
      candidates.push({
        kind: "unmerged-pr",
        detail: `pull request #${first.number}${more} left open by a lane that finished${first.lastFixUnreviewed ? "; last fix not re-reviewed" : ""}${first.mergeBlocked ? `; merge stopped: ${first.mergeBlocked}` : ""}`,
      });
    }
  }
  if (persistedChildStalls.length > 0 || verifiedIdleDue
    || (wakeDue && (persistedStalls.length > 0 || reminders.some(item => item.reminderKind === "pause")))) {
    candidates.push({ kind: "stalled", detail: (persistedStalls[0] ?? persistedChildStalls[0])?.reason ?? "paused lanes are due for review" });
  }
  const permissions = wakeDue ? pendingPermissionItems(input) : [];
  if (permissions.length > 0) {
    const more = permissions.length > 1 ? ` and ${permissions.length - 1} more` : "";
    candidates.push({ kind: "permission-request", detail: `a turn waits on an unanswered tool permission request${more}` });
  }
  /* A lane that has stood stopped for hours comes back on the project's own
     wake interval, however long ago its parking was shown (#1749 kept a parked
     lane quiet until its state changed, which is for ever). Another reason that
     wakes the seat earlier carries the same page with it. */
  if (intervalDue && (stoppedLanes.summary || stoppedLanes.page)) {
    const due = stoppedLanes.page?.due ?? 0;
    candidates.push({ kind: "stopped-lane", detail: due ? `${due} stopped lane(s) due for review; see Stopped lanes` : "stopped lanes have stood more than a day" });
  }
  if (taskPageDue) {
    if (reminders.some(item => item.reminderKind === "overdue")) candidates.push({ kind: "overdue-task", detail: "overdue board work" });
    if (unstarted.length > 0 || reminders.some(item => item.reminderKind === "task")) {
      /* The excluded count travels with the reason so a seat reading "2" beside
         a board showing twenty-nine assigned cards can see why, rather than
         concluding the tick cannot count. */
      const held = backlog > 0 ? `, and ${backlog} older than the backlog bound the wake no longer names` : "";
      candidates.push({ kind: "unstarted-task", detail: `${unstarted.length} ${autonomous ? "eligible" : "assigned"} board task(s) nothing has started${held}` });
    }
  }
  const cleaner = input.signals.filter(signal => signal.id.startsWith("disk-cleaner:") && signal.actionable !== false);
  const alarm = cleaner.some(signal => signal.id.startsWith("disk-cleaner:alarm:"));
  if (alarm || (intervalDue && cleaner.length)) {
    candidates.unshift({ kind: "disk-cleaner", detail: alarm
      ? "a cleanup pass does not free the disk and needs the project seat" : "a disk-cleaner completion is waiting for the project seat" });
  }

  if (intervalDue) {
    /* The interval is a floor on routine wakes, never a licence to speak with nothing
       to say. Reaching here with no candidate means no lane event, no persisted
       stall and no unstarted task, so an interval wake would carry exactly the
       open lanes and the signals. A board whose only open work is an inbox card
       — open work, but work the seat is told not to touch, because the
       operator's move to assigned is what starts it — leaves that agenda empty,
       and an hourly wake with an empty agenda is the burnt-quota tick this
       replaces. */
    /* The running children here are the ones the agenda could actually NAME —
       the filtered list composed above, not the raw one. An agenda whose only
       entry is a child the same check has already declined to name carries
       nothing, and a wake carrying nothing is what this clause refuses. */
    if (openWork && candidates.length === 0) {
      if (intervalAgenda) candidates.push({ kind: "interval", detail: "the wake interval elapsed while work is open" });
      else if (journal.languageHints?.length) candidates.push({ kind: "lane-event", detail: "publication language suggestions are available" });
    }
  }
  /* Low disk leads and does not wait for the interval: a volume that fills
     kills every agent writing to it. The episode is shown once. */
  if (input.signals.some(signal => signal.id === "disk-space" && signal.episode && signal.episode !== input.state.diskPressureShown)) {
    candidates.unshift({ kind: "disk-pressure", detail: "free space on a volume Delegatus writes to is below the warning threshold" });
  }
  const periodicLaneIds = new Set(input.pipelines.filter(lane => isOpenLane(lane) && !lane.pausedBy).map(lane => lane.id));
  const periodicChildIds = new Set(liveChildren.map(child => child.conversationId));
  // The board can route a wait directly to the seat without a parked lane.
  // A repeated ask of either shape keeps the project clock even when a child
  // has a shorter one.
  const periodicAskIds = new Set(intervalDue ? seatOwnedLanes.map(lane => lane.id) : []);
  const taskAskKeys = new Map(seatOwnedTasks.map(task => [task.id, taskKey(task.id, "seat-ask")]));
  const taskAskTimes = taskAskKeys.size ? reminderStamps(input.state.itemsShown ?? []) : undefined;
  const legacyTimes: string[] = [];
  const composed = wakeItems({ input, releaseAlerts, ownLanes, stalled: persistedStalls, stalledChildren: persistedChildStalls, harvest, runningChildren, laneEvents, unstarted: [], reminders: reminders.filter(item => item.kind !== "task"), stoppedSummary: stoppedLanes.summary })
    .map(item => {
      const itemVersion = agendaVersion(item, input);
      const askKey = item.kind === "ask" && taskAskKeys.get(item.id);
      if (askKey) {
        item.creditVersions = [...(item.creditVersions ?? []), `${askKey}@${input.now}`];
        if (itemVersion && shownItems.has(itemVersion)) {
          const last = taskAskTimes?.get(askKey);
          // Older receipts carry only the ask hash. Freeze the latest possible
          // delivery once, before an unrelated wake can move lastWakeAt.
          if (last === undefined && Number.isFinite(lastWake)) legacyTimes.push(`${askKey}@${lastWake}`);
          const due = last === undefined ? intervalDue : input.now - last >= input.settings.wakeIntervalMs;
          // Repeat on the same cadence as task pages. Alternating the two
          // would keep lastWakeAt too recent for the pull request scan.
          if (taskPageDue && due) {
            periodicAskIds.add(item.id);
            item.creditVersions.push(`${SEAT_TASK_REPEAT_KEY}@${input.now}`);
          }
        }
      }
      return itemVersion ? { ...item, itemVersion } : item;
    });
  if (legacyTimes.length) observed.itemsShown = [...(input.state.itemsShown ?? []), ...legacyTimes];
  const periodicItem = (item: SeatTickItem) => (item.kind === "pipeline" && periodicLaneIds.has(item.id) && !item.stallToken)
    || (item.kind === "child" && periodicChildIds.has(item.id) && !item.outcomeIds?.length && !item.stallToken)
    || (item.kind === "ask" && periodicAskIds.has(item.id));
  const hasPeriodicWork = (taskPage?.due ?? 0) > 0 || periodicLaneIds.size > 0 || periodicChildIds.size > 0 || periodicAskIds.size > 0;
  const pendingItems = composed.filter(item => !item.itemVersion || !shownItems.has(item.itemVersion)
    // A newly owed settlement remains deliverable even if its PR was shown.
    || (item.laneAnnouncement && !input.state.announcedLanes.includes(item.laneAnnouncement)));
  // Unseen obligations retain their place ahead of routine live-work repeats.
  // Delivery moves a version to the end of itemsShown. Reuse that durable
  // order to rotate repeated lane detail after every never-shown obligation.
  const detailOrder = new Map((input.state.itemsShown ?? []).map((version, index) => [version, index]));
  const repeats = composed.filter(item => periodicItem(item) && !pendingItems.includes(item));
  const repeatedAsks = repeats.filter(item => item.kind === "ask").sort((a, b) =>
    (detailOrder.get(a.itemVersion ?? "") ?? -1) - (detailOrder.get(b.itemVersion ?? "") ?? -1));
  // Only status lines lack child state tokens. A host may have disappeared
  // while its turn still looks running. Keep fresh stalls and outcomes first.
  const childStatus = (item: SeatTickItem) => item.kind === "child" && !item.stateTokens?.length;
  const all = [...pendingItems.filter(item => !childStatus(item)), ...repeatedAsks,
    ...pendingItems.filter(childStatus), ...repeats.filter(item => item.kind !== "ask")];
  const forReason = (kind: SeatTickWakeReasonKind): SeatTickItem[] => all.filter(item => {
    switch (kind) {
      case "unmerged-pr": return item.kind === "pull-request";
      case "unstarted-task": return item.kind === "task" && item.reminderKind !== "overdue";
      case "overdue-task": return item.reminderKind === "overdue";
      case "permission-request": return item.kind === "permission";
      case "release-settled": return item.kind === "signal" && item.id.startsWith("release-settled:");
      case "release-blocked": return item.kind === "signal" && item.id.startsWith("release-blocked:");
      case "maintenance-settled": return item.kind === "maintenance";
      case "worker-ask": return item.kind === "ask";
      case "stopped-lane": return item.reminderKind === "stopped";
      case "disk-pressure": return item.kind === "signal" && item.id === "disk-space";
      case "disk-cleaner": return item.kind === "signal" && item.id.startsWith("disk-cleaner:");
      case "lane-event": return item.kind === "event";
      case "deploy-settled": return item.kind === "deploy";
      case "child-terminal": return item.kind === "child" && item.outcomeIds !== undefined;
      case "own-lane-settled": return !!item.laneAnnouncement;
      case "stalled": return item.reminderKind === "pause" || !!item.stallToken || (item.kind === "pipeline" && persistedStalls.some(entry => entry.pipeline.id === item.id)) || (item.kind === "child" && persistedChildStalls.some(entry => entry.child.conversationId === item.id));
      case "interval": return true;
      default: return false;
    }
  });
  const versionedReasons = new Set<SeatTickWakeReasonKind>(["unmerged-pr", "unstarted-task", "overdue-task", "own-lane-settled", "stalled", "stopped-lane", "interval", "permission-request", "worker-ask", "disk-pressure", "disk-cleaner", "release-settled", "release-blocked", "maintenance-settled"]);
  const cards: SeatTickCard[] = [];
  const reasons: SeatTickWakeReason[] = [];
  let guardHeld = 0;
  for (const reason of candidates) {
    const pending = reason.kind === "overdue-task" || reason.kind === "unstarted-task"
      ? (taskPage?.rows ?? []).map(row => row.item).filter(item => reason.kind === "overdue-task" ? item.reminderKind === "overdue" : item.reminderKind === "task")
      : reason.kind === "stopped-lane" ? [...forReason(reason.kind), ...(stoppedLanes.page?.rows ?? []).map(row => row.item)]
      : reason.kind === "interval" ? [...forReason(reason.kind), ...(taskPage?.rows ?? []).map(row => row.item)] : forReason(reason.kind);
    if (versionedReasons.has(reason.kind) && pending.length === 0) continue;
    // Held-back items have never been delivered. A whole-board retry count
    // must not prevent later pages from reaching the seat.
    /* An absent history is a legacy row with unknown showings, so pending
       versioned work remains eligible to initialize it past an exhausted
       whole-reason retry guard. */
    const unseenPage = pending.some(item => item.itemVersion && !shownItems.has(item.itemVersion));
    if (!(reason.kind === "interval" && hasPeriodicWork) && !(reason.kind === "worker-ask" && periodicAskIds.size > 0) && reason.kind !== "autonomy-ended" && !(reason.kind === "autonomy-idle" && !input.state.autonomyShown?.startsWith(`${input.settings.autonomy?.startedAt}:`)) && !unseenPage && guardCount(input.state, reason.kind, input.changeFingerprint) >= input.policy.retryGuard) {
      guardHeld += 1;
      cards.push({
        ref: seatTickRetryGuardRef(reason.kind),
        kind: "retry-guard",
        detail: `Wakes for "${reason.kind}" stopped producing any board or pipeline change; the tick has stopped re-sending it until state moves`,
      });
      continue;
    }
    // Task and stopped-lane rows have their own reserved sections. Only
    // representatives competing for an item slot can be deferred by its cap.
    if (pending[0] && reason.kind !== "interval" && all.includes(pending[0])) leads.set(reason.kind, pending[0]);
    if (reason.kind === "unmerged-pr") {
      const first = input.pullRequests.find(pr => `#${pr.number}` === pending[0]?.id)!;
      reasons.push({ ...reason, detail: `pull request #${first.number}${pending.length > 1 ? ` and ${pending.length - 1} more` : ""} left open by a lane that finished${first.lastFixUnreviewed ? "; last fix not re-reviewed" : ""}${first.mergeBlocked ? `; merge stopped: ${first.mergeBlocked}` : ""}` });
    } else if (reason.kind === "unstarted-task" || reason.kind === "overdue-task") {
      reasons.push({ ...reason, detail: `${pending.length} due task rows; see Tasks.${reason.kind === "unstarted-task" && backlog > 0 ? ` ${backlog} older than the backlog bound.` : ""}${reason.kind === "overdue-task" ? ` Start or finish, hold with an until, close with a note, or move dueAt with dueReason. Move horizon: high next day, normal +3 days, low +7 days; open over 7 days: shorten horizon and raise priority. From move ${TASK_DUE_STEP_MOVE} a move needs dueStep (launch, merge or close); from move ${TASK_DUE_LIMIT_MOVE} the date cannot move: finish or close the task. Handle dates without reminding the operator.` : ""}` });
    } else if (reason.kind === "own-lane-settled" || reason.kind === "stalled") {
      const named = pending.slice(0, input.policy.itemsPerWake).map(item => `${item.kind === "pull-request" ? `${item.id}: ` : ""}${item.label.replace(/\s+/g, " ").slice(0, 200)}`).join("; ");
      const more = pending.length > input.policy.itemsPerWake ? `; ${pending.length - input.policy.itemsPerWake} more ${seatTickCatchUp(input) ? "included in this catch-up" : "await a later wake"}` : "";
      reasons.push({ ...reason, detail: `${named}${more}` });
    } else if (reason.kind === "worker-ask" && pending.some(item => taskAskKeys.has(item.id))) {
      reasons.push({ ...reason, detail: "A task or agent needs the seat’s next step. Follow the action on each [ask] line." });
    } else reasons.push(reason);
  }

  // Delivered or guarded obligations cannot cancel the live-work cadence.
  // This reminder carries current work only; it does not reannounce outcomes.
  let offered = all.filter(item => item.kind !== "task");
  if ((intervalDue || (taskPage?.due ?? 0) > 0) && openWork && reasons.length === 0 && hasPeriodicWork) {
    const current = all.filter(periodicItem);
    if (current.length > 0 || (taskPage?.due ?? 0) > 0) {
      reasons.push({ kind: "interval", detail: "the wake interval elapsed while work is open" });
      offered = current;
    }
  }

  // An unchanged reason can disappear while another open lane has moved.
  // That new interval agenda must still be considered after item dedupe.
  if (intervalDue && openWork && reasons.length === 0 && guardHeld === 0
    && all.some(item => item.itemVersion && !shownItems.has(item.itemVersion))) {
    reasons.push({ kind: "interval", detail: "open work changed since its last delivered wake" });
  }

  // Reporting is a separate obligation from the agenda already delivered.
  // Only matching report/answer evidence clears it; board movement and the
  // agenda retry guard cannot discharge it. Reminders keep the configured floor.
  if (intervalDue
    && reasons.length === 0 && input.reports?.bridgeReports
    && (observed.reportsOwed?.length ?? 0) > 0) {
    reasons.push({ kind: "interval", detail: "bridge outcome reports remain owed" });
  }

  /* What this check could not read, said once on the board and on every wake
     that goes out while it stands (#1298). The card is the "once": a source
     that has been failing since before the wake interval is not a blip, and
     twenty-three journal lines nobody was reading is what the operator got
     instead of being told. */
  const gaps = evidenceGaps(input);
  const gapReport = sourceGapReport(input, "pull-requests");
  if (gapReport) cards.push(gapReport.card);
  const childrenReport = sourceGapReport(input, "children");
  if (childrenReport) cards.push(childrenReport.card);
  /* The row this check writes says the outage is UNREPORTED, and it says so
     even while the card for it is being raised. Marking it reported here is a
     claim about a board write that has not happened yet and that the controller
     catches when it fails — after which the tick remembers having told the
     operator something nobody was ever told, and the report is suppressed for
     the rest of the outage. So the reported row leaves separately and the
     controller writes it once the card is confirmed on the board. */
  const state = observed;
  const reportedSourceGap = gapReport?.gap ?? null;
  const reportedChildrenGap = childrenReport?.gap ?? null;

  /* The wake goes FIRST, and it goes out while a source is unreadable (#1298).
     Every reason it carries was decided from evidence this check did read, and
     the gaps beside them say what it could not — so the hour a delivered wake
     buys is bought by a wake that named real work and named its own blind
     spot. The trade the previous shape refused was a different one: a wake
     with nothing but the failed read behind it. That one is still refused,
     because the reason resting on the failed source is never composed at all.

     The guard and the interval are untouched by any of it: the reasons here
     passed both, and a gap adds none. */
  // An unreadable remaining agenda cannot license an empty completion or a
  // proposal claiming there is no work. Known reasons can still wake below.
  if (input.state.catchUpProgress && input.workerAsksObserved === false && reasons.length === 0) {
    return { verdict: { kind: "quiet", detail: "the remaining catch-up worker asks are unreadable; its cursor and final report remain owed" },
      state, cards, reportedSourceGap, reportedChildrenGap };
  }
  // Partial pages promised a final report even if their remaining work has
  // since disappeared. Only a complete agenda observation can finish it.
  if (input.state.catchUpProgress && intervalDue && !input.deploySettlementWakeDue
    && reasons.length === 0 && gaps.length === 0 && input.workerAsksObserved !== false) {
    reasons.push({ kind: "interval", detail: "the remaining catch-up agenda is complete; its final report is owed" });
  }
  if (reasons.length > 0) {
    // A priority deployment omits backlog; an unreadable ask source cannot
    // complete it. Both can deliver known work while retaining catch-up debt.
    const catchUp = input.deploySettlementWakeDue || input.workerAsksObserved === false ? null : seatTickCatchUp(input);
    /* What this check did not reach never holds the wake back: it stays owed,
       the wake says so, and later wakes carry it. A child outcome a delivered
       page showed has left its queue, so the page cursor never excludes one. */
    if (catchUp && input.childrenCatchUpPending) gaps.push({ source: "children", gap: "ledger-pending",
      detail: "more finished-child outcomes remain queued than this check reached; none is acknowledged, and later wakes carry them" });
    if (catchUp) offered = offered.filter(item => !catchUp.after || item.outcomeIds?.length || seatTickCatchUpItemCursor(item) > catchUp.after)
      .sort((a, b) => seatTickCatchUpItemCursor(a) < seatTickCatchUpItemCursor(b) ? -1 : seatTickCatchUpItemCursor(a) > seatTickCatchUpItemCursor(b) ? 1 : 0);
    const items = catchUp ? offered.map(item => ({ ...item, finalMessageFrom: undefined,
      label: `${item.occurredAt ?? "time unavailable"}: ${item.label.replace(/\s+/g, " ")}` }))
      : itemPage(offered, composed, seatOwnedLanes, input.policy.itemsPerWake, leads);
    const pageReasons = catchUp ? reasons : reasons.filter(reason => {
      const lead = leads.get(reason.kind);
      return !lead || items.includes(lead);
    });
    const lines = catchUp && input.reports?.bridgeReports
      ? [`Report owed${input.reports.operatorLocale ? `, in ${LANGUAGE_NAME[input.reports.operatorLocale]}` : ""}: file one catch-up report with key ${catchUp.key} and coversOwed: true. Cover the entire outage window, its outcomes and unresolved actions.`]
      : seatTickReportLines(input, state, items, pageReasons);
    return {
      verdict: {
        kind: "wake",
        ...(catchUp ? { catchUp } : {}),
        reasons: pageReasons,
        items,
        ...(taskPage ? { taskPage } : {}),
        ...(stoppedLanes.page ? { lanePage: stoppedLanes.page } : {}),
        formPage: seatTickFormPage(input),
        ...(seatOwnedLanes.length ? { seatOwnedLanes } : {}),
        activeStallTokens: [...stalled.map(entry => laneStallToken(entry.pipeline)), ...stalledKids.map(entry => childStallToken(entry.child))],
        ...journal,
        deferred: catchUp ? 0 : Math.max(0, offered.length - input.policy.itemsPerWake),
        skippedChildren,
        unreadableChildren: unreadable.named,
        gaps,
        ...((lines.length > 0 || endReports.length) ? { reportLines: [...endReports.slice(0, 1).map(autonomyEndInstructions), ...lines] } : {}),
      },
      state,
      cards,
      reportedSourceGap,
      reportedChildrenGap,
    };
  }

  /* Nothing else was owed, so the unreadable source is the whole story — and
     quiet is a conclusion this check cannot draw. It ends as an error that
     costs nothing: no delivery, no wake stamp, no retry-guard count, no claim
     of quiet in the row. The hourly bound belongs to wakes that were actually
     sent, and a failed read still cannot spend it. It stays ahead of every
     verdict below, each of which says nothing is owed. */
  if (gaps.length > 0) {
    const first = gaps[0]!;
    const subject = first.source === "children"
      ? "the seat's spawned children"
      : "the open pull requests of this project's finished lanes";
    const clause = first.source === "children" ? `: ${seatTickChildrenGapClause(first.gap as SeatTickChildrenGap)}` : "";
    return {
      verdict: {
        kind: "error",
        detail: `${subject} could not be read (${first.gap})${clause}, so nothing owed is not established`,
      },
      state,
      cards,
      reportedSourceGap,
      reportedChildrenGap,
    };
  }

  /* Nothing left to wake on, and every outcome below this line is a statement
     that nothing is owed — each of them resting on evidence the check above
     has already shown it could read. */
  if (guardHeld > 0) {
    return { verdict: { kind: "quiet", detail: "every wake reason is held by the retry guard" }, state: quiet(state, at), cards };
  }

  /* A child the registry cannot place is named in the line and nowhere else
     (#1465): it is not owed, and it is not settled either. */
  const unplaced = unknownChildren > 0 ? `; ${unknownChildren} spawned child(ren) in an unknown state` : "";

  if (!openWork) {
    const idle = { ...quiet(state, at), idleSince: input.state.idleSince ?? at };
    /* The proposal is a wake too — it resumes a host and spends a turn — so it
       waits out the same hour on top of its own 24-hour slot. */
    if (!autonomous && intervalDue && elapsed(input.state.lastProposalAt, input.now, input.policy.proposalIntervalMs)) {
      return {
        verdict: { kind: "proactive", detail: `no open lane, no unblocked task, and the proposal slot is due${unplaced}`, formPage: seatTickFormPage(input) },
        state: idle,
        cards: [],
      };
    }
    return { verdict: { kind: "quiet", detail: `no eligible interval agenda: unparented workers and inbox cards alone do not qualify; the proposal slot is not due${unplaced}` }, state: idle, cards: [] };
  }

  return { verdict: { kind: "quiet", detail: `${intervalAgenda ? "nothing owed" : "no eligible interval agenda: unparented workers and inbox cards alone do not qualify"}${unplaced}` }, state: { ...quiet(state, at), idleSince: null }, cards: [] };
}

/* ── The report ledger (docs/design/orchestrator-reports.md §5.1) ─────────── */

/** The board half of a change fingerprint: what the digest compares. */
function boardFingerprint(fingerprint: string): string {
  return fingerprint.split(".")[0] ?? fingerprint;
}

function digestFingerprint(input: SeatTickCheckInput): string {
  return input.digestFingerprint ?? boardFingerprint(input.changeFingerprint);
}

function withPullRequestFingerprint(fingerprint: string, source: string): string {
  const targetParts = splitFingerprint(fingerprint);
  const sourceParts = splitFingerprint(source);
  return targetParts && sourceParts ? `${targetParts.board}.${sourceParts.pullRequests}` : fingerprint;
}

export function seatTickCatchUpItemCursor(item: SeatTickItem): string {
  return JSON.stringify([item.occurredAt ?? "", item.kind, item.id, item.itemVersion ?? ""]);
}

export function seatTickCatchUp(input: Pick<SeatTickCheckInput, "state" | "now" | "settings" | "seat">): SeatTickCatchUp | null {
  if (input.state.catchUpProgress) return input.state.catchUpProgress;
  const from = input.state.unreachableSince ? input.state.unreachableBacklogSince ?? input.state.unreachableSince : null;
  if (!from || input.now - Date.parse(from) <= input.settings.wakeIntervalMs) return null;
  const through = new Date(input.now).toISOString();
  return { key: `catch-up:${input.seat?.seatEpoch ?? 0}:${from}`, from, through,
    covers: (input.state.reportsOwed ?? []).map(entry => entry.key) };
}

function instant(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

type ReportCoverage = Pick<SeatTickReportsInput, "reportedIds" | "coveredIds" | "reportIdsFor"> & { reservedIds?: readonly string[]; occupiedIds?: readonly string[]; acknowledgedOutcomeKeys?: readonly string[] };

function reportKeyOccupied(reports: ReportCoverage | undefined, key: string): boolean {
  if (!reports) return false;
  return reports.reportIdsFor(key).some(id => reports.reportedIds.includes(id) || reports.reservedIds?.includes(id) || reports.occupiedIds?.includes(id));
}

function reportRequestKey(owed: readonly SeatTickReportOwed[], reports: ReportCoverage | undefined, seatEpoch: number | null): string {
  const outcomeKeys = [...new Set(owed.map(entry => entry.key))].sort();
  const identity = createHash("sha256").update(JSON.stringify(outcomeKeys)).digest("hex").slice(0, 16);
  // A multi-outcome request gets its own identity so a peer outcome report
  // cannot impersonate the delivered set and a later set cannot reuse it.
  // Keep the familiar outcome key for an unoccupied singleton.
  if (outcomeKeys.length === 1 && !reportKeyOccupied(reports, outcomeKeys[0]!)) return outcomeKeys[0]!;
  const base = `wake-report:${seatEpoch ?? 0}:${identity}`;
  let key = base;
  for (let suffix = 2; reportKeyOccupied(reports, key); suffix++) key = `${base}:${suffix}`;
  return key;
}

function outcomeReported(reports: ReportCoverage | undefined): (key: string) => boolean {
  if (!reports) return () => false;
  const ids = new Set([...reports.reportedIds, ...(reports.coveredIds ?? [])]);
  const acknowledged = new Set(reports.acknowledgedOutcomeKeys ?? []);
  return (key) => acknowledged.has(key) || reports.reportIdsFor(key).some((id) => ids.has(id));
}

/**
 * One check's bookkeeping of what the report log owes. Pure: it reads the
 * report log as the gather saw it.
 *
 * - An owed outcome is discharged by a report under its own key or naming it
 *   in `covers`, and by a `coversOwed` report filed at or after the moment
 *   its wake reached the seat. Nothing else clears it.
 * - The digest remembers the fingerprint of the check BEFORE the newest report
 *   was seen, so a board change between that check and the report still
 *   counts as unreported.
 */
function reportLedger(input: SeatTickCheckInput, state: SeatTickProjectState): SeatTickProjectState {
  const reports = input.reports;
  if (!reports) return state;
  const reported = outcomeReported(reports);
  const coveredThrough = instant(reports.latestCoversOwedAt);
  const prior = state.reportsOwed ?? [];
  const requestKeys = new Set(prior.flatMap(entry => entry.requestedBy ?? []));
  const acknowledgedRequests = new Set([...requestKeys].filter(key => reports.reportIdsFor(key).some(id => reports.reportedIds.includes(id))));
  const cleared = prior.filter(entry => reported(entry.key)
    || (entry.requestedBy ?? []).some(key => acknowledgedRequests.has(key))
    || (Number.isFinite(coveredThrough) && coveredThrough >= instant(entry.receivedAt)));
  const acknowledged = [...new Set([...(state.reportsAcknowledged ?? []), ...cleared.map(entry => entry.key)])].slice(-64);
  const owed = prior.filter(entry => !cleared.includes(entry));

  let reportSeenAt = state.reportSeenAt ?? null;
  // Without a prior board observation, establish a baseline. Signal-only
  // wakes cannot turn an unknown baseline into evidence of board movement.
  const observed = digestFingerprint(input);
  // Old ledger rows compared timestamp-sensitive board hashes. Establish a
  // material baseline on upgrade without inventing an unreported change.
  const upgrading = !!input.digestFingerprint && !state.checkFingerprint?.startsWith("digest-v1:");
  const priorParts = state.checkFingerprint ? splitFingerprint(state.checkFingerprint) : null;
  const observedParts = splitFingerprint(observed);
  // A gated or failed read is not an empty PR set. Carry forward the last
  // verified PR portion while still advancing the board portion each check.
  const current = observedParts?.pullRequests === FINGERPRINT_UNREAD && priorParts
    && priorParts.pullRequests !== FINGERPRINT_UNREAD
    ? withPullRequestFingerprint(observed, state.checkFingerprint!)
    : observed;
  const previous = upgrading ? current : state.checkFingerprint;
  let reportFingerprint = upgrading ? current : state.reportFingerprint ?? previous ?? current;
  if (reports.lastReportAt && (!reportSeenAt || instant(reports.lastReportAt) > instant(reportSeenAt))) {
    reportSeenAt = reports.lastReportAt;
    reportFingerprint = previous ?? current;
  }
  // The first verified PR read after an unread baseline makes that one half
  // comparable. Keep the report's board half so intervening task and lane
  // changes remain owed.
  const reportParts = splitFingerprint(reportFingerprint);
  const currentParts = splitFingerprint(current);
  if (reportParts?.pullRequests === FINGERPRINT_UNREAD && currentParts
    && currentParts.pullRequests !== FINGERPRINT_UNREAD) {
    reportFingerprint = withPullRequestFingerprint(reportFingerprint, current);
  }
  return {
    ...state,
    reportsOwed: owed,
    reportsAcknowledged: acknowledged,
    reportSeenAt,
    reportFingerprint,
    checkFingerprint: current,
  };
}

const OWED_LANE_STATES: Partial<Record<SeatTickOwnLaneInput["settled"], string>> = {
  completed: "completed",
  failed: "failed",
  needs_decision: "parked",
  needs_review: "parked",
  "provisioning-failed": "provisioning-failed",
};

/**
 * The settled outcomes a wake's items announce, each under the key its report
 * must carry (§3.3): a deploy by its commit (a failure by its attempt too), a
 * lane of the seat's by its id and settled state. Lane events — a stage's
 * completion, failure or verdict — are never owed: they wake the seat and feed
 * its digests.
 */
export function seatTickOwedOutcomes(items: readonly SeatTickItem[]): { key: string; label: string }[] {
  const outcomes: { key: string; label: string }[] = [];
  const seen = new Set<string>();
  const add = (key: string, label: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    outcomes.push({ key, label });
  };
  for (const item of items) {
    if (item.kind === "deploy" && item.deploy) {
      const sha8 = item.deploy.sha.slice(0, 8);
      if (item.deploy.phase === "succeeded") add(`deploy:${sha8}:succeeded`, `deploy ${sha8} succeeded`);
      else add(`deploy:${sha8}:failed:${item.deploy.deploymentId.replace(/[^0-9a-z]/gi, "").slice(0, 8)}`, `deploy ${sha8} ${item.deploy.phase}`);
      continue;
    }
    if (!item.laneAnnouncement) continue;
    const [laneId, settlement] = item.laneAnnouncement.split(":", 2);
    const state = OWED_LANE_STATES[settlement as SeatTickOwnLaneInput["settled"]];
    if (!laneId || !state) continue;
    add(`lane:${laneId}:${state}`, `lane ${laneId.slice(0, 8)} ${state}`);
  }
  return outcomes;
}

const LANGUAGE_NAME = { en: "English", uk: "Ukrainian" } as const;
/** Outcomes one owed line names before counting the rest. */
const OWED_NAMED_LIMIT = 8;

function clock(instant: string): string {
  return `${instant.slice(11, 16)} UTC`;
}

/**
 * The lines a wake carries about the report log (§5.1), in its reserved tail:
 * the reports owed (this wake's outcomes and every earlier one still owed),
 * "nothing is running" when the last lane settled, and the digest when an interval wake finds the board moved with no report for a
 * whole interval. None while bridge reports are off.
 */
export function seatTickReportLines(
  input: SeatTickCheckInput,
  state: SeatTickProjectState,
  items: readonly SeatTickItem[],
  reasons: readonly SeatTickWakeReason[],
): string[] {
  const reports = input.reports;
  if (!reports?.bridgeReports) return [];
  const language = reports.operatorLocale ? `, in ${LANGUAGE_NAME[reports.operatorLocale]}` : "";
  const lines: string[] = [];
  const request = seatTickReportRequest(input, state, items);
  if (request) {
    lines.push(request.line);
    if (!input.pipelines.some(isOpenLane) && request.outcomeKeys.some(key => key.startsWith("lane:"))) {
      lines.push("Nothing is running now: the report says so.");
    }
  }
  const lastReport = instant(reports.lastReportAt);
  const quietForInterval = !Number.isFinite(lastReport) || input.now - lastReport >= input.settings.wakeIntervalMs;
  // An outcome report already calls for this turn's status. Avoid a second
  // digest obligation and reserve the bounded tail for outstanding keys.
  if (!request && items.length > 0 && reasons.some((reason) => reason.kind === "interval") && quietForInterval
    && seatTickBoardMoved(state.reportFingerprint ?? null, digestFingerprint(input))) {
    const since = reports.lastReportAt ? `no report since ${clock(reports.lastReportAt)}` : "no report yet";
    lines.push(`Digest due${language}: ${since} and the board moved. File one status report (key digest:${new Date(input.now).toISOString().slice(0, 16)}) with the whole state: in progress, next, needs a decision.`);
  }
  return lines;
}

/** Append a landed wake's outcomes to the ledger, bounded (§5.1). */
function recordOwed(
  before: readonly SeatTickReportOwed[],
  dropped: number,
  outcomes: readonly { key: string; label: string }[],
  receivedAt: string,
  request?: { key: string; outcomeKeys: string[] },
): { reportsOwed: SeatTickReportOwed[]; reportsOwedDropped: number } {
  const merged = [...before];
  for (const outcome of outcomes) {
    if (!merged.some((entry) => entry.key === outcome.key)) merged.push({ ...outcome, receivedAt });
  }
  if (request) {
    const set = new Set(request.outcomeKeys);
    for (const entry of merged) if (set.has(entry.key)) {
      entry.requestedBy = [...new Set([...(entry.requestedBy ?? []), request.key])].slice(-16);
    }
  }
  const over = Math.max(0, merged.length - SEAT_TICK_REPORTS_OWED_LIMIT);
  return { reportsOwed: merged.slice(over), reportsOwedDropped: dropped + over };
}

export function seatTickReportRequest(
  input: SeatTickCheckInput,
  state: SeatTickProjectState,
  items: readonly SeatTickItem[],
): { key: string; outcomeKeys: string[]; line: string; named: { key: string; label: string }[] } | undefined {
  const reports = input.reports;
  if (!reports?.bridgeReports) return undefined;
  const owed = [...(state.reportsOwed ?? [])];
  const reported = outcomeReported({ ...reports, acknowledgedOutcomeKeys: state.reportsAcknowledged });
  for (const outcome of seatTickOwedOutcomes(items)) {
    if (!reported(outcome.key) && !owed.some(entry => entry.key === outcome.key)) {
      owed.push({ ...outcome, receivedAt: new Date(input.now).toISOString() });
    }
  }
  if (!owed.length) return undefined;
  const key = reportRequestKey(owed, reports, state.seatEpoch);
  const language = reports.operatorLocale ? `, in ${LANGUAGE_NAME[reports.operatorLocale]}` : "";
  const preview = owed.slice(0, OWED_NAMED_LIMIT);
  const labels = preview.map(entry => entry.label).join(", ");
  const compact = labels.length > 400;
  const description = compact ? `${owed.length} outcome(s)` : labels;
  const more = !compact && owed.length > preview.length ? `, and ${owed.length - preview.length} more` : "";
  const dropped = state.reportsOwedDropped ? ` (${state.reportsOwedDropped} older owed outcome(s) no longer listed)` : "";
  const line = `Report owed${language}, before this turn ends: ${description}${more}${dropped}. File one report with key ${key} and coversOwed: true.`;
  return { key, outcomeKeys: owed.map(entry => entry.key), line, named: compact ? [] : preview };
}

function quiet(state: SeatTickProjectState, at: string): SeatTickProjectState {
  return { ...state, quietSince: state.quietSince ?? at };
}

/** What a wake says about why a child's transcript cannot be read (#1881). */
export function seatTickTranscriptGapClause(reason: SeatTickTranscriptGap | undefined): string {
  switch (reason) {
    case "no-transcript": return "the registry holds no transcript for it";
    case "outside-roots": return "its transcript path is outside every folder Delegatus scans";
    case "missing": return "the transcript file is no longer on disk";
    default: return "Delegatus cannot resolve its transcript";
  }
}

/** The most unreadable children one wake names; the rest stay counted and are
    named by a later wake. */
const UNREADABLE_NAMED_LIMIT = 5;

function unreadableToken(child: SeatTickChildInput): string {
  return `${child.conversationId}@unreadable:${child.transcriptReason ?? "unknown"}`;
}

/**
 * The children skipped as unreadable, split into the ones this wake names and
 * the ones an earlier landed wake already named under the same reason (#1881).
 */
function unreadableChildren(
  children: readonly SeatTickChildInput[],
  skipped: ReadonlyMap<string, SeatTickChildSkip>,
  shown: ReadonlySet<string>,
): { named: SeatTickUnreadableChild[]; unchanged: number } {
  const named: SeatTickUnreadableChild[] = [];
  const seen = new Set<string>();
  let unchanged = 0;
  for (const child of children) {
    if (skipped.get(child.conversationId) !== "unreadable" || seen.has(child.conversationId)) continue;
    seen.add(child.conversationId);
    const token = unreadableToken(child);
    if (shown.has(token)) { unchanged += 1; continue; }
    if (named.length >= UNREADABLE_NAMED_LIMIT) continue;
    named.push({ conversationId: child.conversationId, title: child.title, reason: seatTickTranscriptGapClause(child.transcriptReason), stateToken: token });
  }
  return { named, unchanged };
}

/**
 * The agenda, in the order the per-wake bound cuts it (#1749).
 *
 * The bound is five, and the order is therefore the whole of what a seat is
 * told. It used to run lane events, then every unharvested child, then the
 * pull requests and the parked lanes — so a seat holding forty historical
 * children got five of those and nothing else, check after check, while its own
 * completed lane sat on an approved pull request nobody merged and a second
 * lane stood parked on a decision.
 *
 * So the seat's OWN settled work goes first: the lanes it launched that
 * settled, then the pull requests their finishing left open. Both are bounded
 * by what the seat itself started, both are things only this seat can close
 * out, and putting them at the head is what makes "always fits in the item
 * window" true without a second budget — the slice below takes the head.
 */
function wakeItems(context: {
  releaseAlerts: NonNullable<SeatTickCheckInput["releaseAlerts"]>;
  reminders: readonly SeatTickItem[];
  input: SeatTickCheckInput;
  ownLanes: readonly SeatTickOwnLaneInput[];
  stalled: { pipeline: SeatTickPipelineInput; reason: string }[];
  stalledChildren: { child: SeatTickChildInput; reason: string }[];
  /** One entry per terminal child, in harvest order, oldest outcome first. */
  harvest: readonly SeatTickHarvestEntry[];
  /** The running children the interval agenda may name (#1783 round two):
      every one of them readable and no older than this seat. */
  runningChildren: readonly SeatTickChildInput[];
  laneEvents: readonly SeatTickEventInput[];
  unstarted: SeatTickTaskInput[];
  stoppedSummary: SeatTickItem | null;
}): SeatTickItem[] {
  const { input } = context;
  const items: SeatTickItem[] = [];
  /* The seat's own deploy first, then the lanes it paused (#2063): the wake a
     deploy owes is "it settled, now resume what you paused for it", and the
     per-wake bound must never cut either half. Previously shown paused lanes
     are offered again when a deployment settles. */
  for (const deploy of seatSettledDeploys(input)) {
    items.push({
      kind: "deploy",
      id: deploy.deploymentId,
      occurredAt: deploy.settledAt,
      label: deployLabel(deploy),
      deploy: { deploymentId: deploy.deploymentId, phase: deploy.phase, sha: deploy.sha, error: deploy.error },
    });
  }
  for (const alert of context.releaseAlerts) items.push({ kind: "signal", id: alert.id, label: alert.label,
    ...(alert.kind === "release-settled" ? { itemVersion: alert.id } : {}) });
  for (const run of seatSettledMaintenance(input)) {
    const pageSize = 3;
    const entries = run.log.seat ?? [];
    const handoffPages = Math.max(1, Math.ceil(entries.length / pageSize));
    /* The stuck lanes the run triaged are one more page of its own. */
    const stuck = triageCounts(run.log.triage) ? run.log.triage! : null;
    const pages = handoffPages + (stuck ? 1 : 0);
    for (let page = 0; page < pages; page++) {
      if ((input.state.announcedMaintenance ?? []).includes(maintenancePageToken(run.runId, page))) continue;
      const pageEntries = entries.slice(page * pageSize, (page + 1) * pageSize);
      items.push({ kind: "maintenance", id: `${run.taskId ?? run.runId}:${page + 1}`, occurredAt: run.endedAt,
        label: page < handoffPages ? maintenanceItemLabel(run, pageEntries) : stuckLaneItemLabel(stuck!), maintenance: { runId: run.runId, page, pages } });
    }
  }
  for (const pipeline of seatPausedLanes(input)) {
    const waiting = input.pauseWaitingTasks?.[pipeline.id] ?? [];
    const taskLine = waiting.length ? `Waiting task(s) ${waiting.map(id => `\`${id}\``).join(", ")}: carry them back to work when you resume. ` : "";
    items.push({ kind: "pipeline", id: pipeline.id, label: `${taskLine}${pipeline.title} — paused by you; resume it with pipeline_action resume once what you paused it for is done` });
  }
  /* A wait routed to the seat holds a worker up and is on nobody else's list,
     so it comes before the seat's own news. */
  for (const ask of input.workerAsks ?? []) {
    // A landing replaces the previous version of this page only. The first
    // page keeps the existing key for seats with a single delivered wait.
    const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const slot = ask.handoffPage ? ["ask", ask.id, ask.handoffPage] : ["ask", ask.id];
    const itemVersion = `${digest(slot)}@${digest([ask.key, input.seat?.conversationId ?? null])}`;
    items.push({ kind: "ask", id: ask.id, askKey: ask.key, itemVersion, label: ask.label.replace(/\s+/g, " ") });
  }
  if (context.stoppedSummary) items.push(context.stoppedSummary);
  /* Named, not merely counted (#1289). The twelve hours were spent because the
     seat had no way to know a pull request was waiting; a wake that says one is
     and leaves the seat to rediscover which would have cost most of the same
     turn. The lane that produced it travels with it for the same reason. */
  for (const pullRequest of input.pullRequests) {
    const lane = context.ownLanes.find((entry) => entry.id === pullRequest.pipelineId);
    items.push({
      kind: "pull-request",
      occurredAt: lane?.updatedAt ?? pullRequest.updatedAt,
      id: `#${pullRequest.number}`,
      label: `${pullRequest.title} — open pull request from ${pullRequest.pipelineTitle}, unmerged since that lane finished${pullRequest.lastFixUnreviewed ? "; last fix not re-reviewed" : ""}${pullRequest.mergeBlocked ? `; merge stopped: ${pullRequest.mergeBlocked}` : ""}${taskWaitNote(pullRequest.taskWaits)}`,
      ...(lane ? { laneAnnouncement: laneAnnouncementKey(lane) } : {}),
    });
  }
  /* A lane whose open pull request is already on the agenda is that pull
     request: the item above names the lane it came from and says what to do
     with it, and spending a second of five slots to say the lane it names
     completed is how an agenda of five carries three facts. */
  const pulled = new Set(input.pullRequests.map((pullRequest) => pullRequest.pipelineId));
  for (const lane of context.ownLanes) {
    if (pulled.has(lane.id)) continue;
    /* The provisioned lane is the create call's own answer arriving late
       (#1799), so it says so in the line's kind. Nothing else about it is
       special: it rides the same reason, the same agenda order and the same
       per-wake bound as every other own-lane line, and the bound cutting it is
       what leaves it unannounced and offerable next time. */
    items.push({ kind: lane.settled === "provisioned" ? "provisioning" : "pipeline", id: lane.id, occurredAt: lane.updatedAt, label: ownLaneLabel(lane), laneAnnouncement: laneAnnouncementKey(lane) });
  }
  for (const event of context.laneEvents) {
    items.push({ kind: "event", id: event.pipelineId ?? event.type, occurredAt: event.at, label: `${event.type}: ${event.summary}`,
      eventSeq: event.seq, itemVersion: eventVersion(event) });
  }
  /* Oldest outcome first (#1465), so the per-wake bound holds back the newest
     and the child that has waited longest is harvested first. Only the items
     that fit are recorded as harvested when the wake lands; the rest stay owed. */
  for (const entry of context.harvest) {
    /* One line per child, with its latest state and every owed outcome behind
       it (#1783). A child whose transcript cannot be read is listed all the
       same, with why (#1881); one that can carries where its final message is,
       for the controller to attach. */
    const { child } = entry;
    const readable = isHarvestable(child);
    items.push({
      kind: "child",
      id: child.conversationId,
      occurredAt: child.terminalAt ?? child.lastRecordAt,
      outcomeId: child.outcomeId,
      outcomeIds: entry.outcomeIds,
      /* A line that said why the transcript is unreadable has named that too,
         so a dead host's open turn does not name the child again (#1881). */
      stateTokens: [childStateToken(child, child.outcomeId ?? null), childStateToken(child, null), ...(readable ? [] : [unreadableToken(child)])],
      label: readable
        ? `${child.title} — spawned child ${child.outcome ?? "finished"}, outcome announcement owed`
        : `${child.title} — spawned child ${child.outcome ?? "finished"}, transcript not readable: ${seatTickTranscriptGapClause(child.transcriptReason)}`,
      ...(readable && child.transcriptPath ? { finalMessageFrom: { path: child.transcriptPath, engine: child.engine ?? null } } : {}),
    });
  }
  /* A lane parked on a decision is open, so it can be BOTH the seat's own
     settled work and a persisted stall. It is one lane and one obligation, and
     the item at the head already says what stopped it. */
  /* A request only an answer ends (#2215), ahead of the stalls: it is not a
     stall, and the line says what is being asked. */
  items.push(...pendingPermissionItems(input));
  /* A stall a landed wake already named, on a lane or child that has not
     moved since, gives its place to every unstarted task. Ahead of them, the
     same stall filled the item window on every wake and a task was only ever
     counted as deferred. Legacy reported stalls stay after the tasks; the
     delivered-item ledger filters unchanged versions. A stall no wake named
     keeps its place ahead of them, or the tasks would starve it. */
  const reported = new Set(input.state.reportedStalls ?? []);
  const laneStall = (entry: { pipeline: SeatTickPipelineInput; reason: string }): void => {
    const existing = items.find((item) => item.id === entry.pipeline.id && (item.kind === "pipeline" || item.kind === "provisioning"));
    if (existing) {
      existing.stallToken = laneStallToken(entry.pipeline);
      existing.label += `; ${entry.reason}`;
      const decisionVersion = existing.laneAnnouncement && decisionAnnouncementScope(existing.laneAnnouncement)
        ? `decision:${existing.laneAnnouncement}` : null;
      if (decisionVersion) existing.creditVersions = [...new Set([...(existing.creditVersions ?? []), decisionVersion])];
      return;
    }
    items.push({ kind: "pipeline", id: entry.pipeline.id, label: `${entry.pipeline.title} — ${entry.reason}`, stallToken: laneStallToken(entry.pipeline) });
  };
  /* One line per child here too (#1783 round two). A child whose host died
     over an open turn can hold owed outcomes AND be reported stalled — the
     harvest reads its ledger, the liveness plane reads its turn — and the
     harvest line above already names it and says what to do with it. */
  const childStall = (entry: { child: SeatTickChildInput; reason: string }): void => {
    if (items.some((item) => item.kind === "child" && item.id === entry.child.conversationId)) return;
    items.push({
      kind: "child",
      id: entry.child.conversationId,
      stateTokens: [childStateToken(entry.child, null)],
      label: `${entry.child.title} — ${entry.reason}`,
      stallToken: childStallToken(entry.child),
    });
  };
  const task = (entry: SeatTickTaskInput): void => {
    items.push({ kind: "task", id: entry.id, label: `${entry.title} — assigned, nothing started it` });
  };
  const unmovedLanes = context.stalled.filter((entry) => reported.has(laneStallToken(entry.pipeline)));
  const unmovedChildren = context.stalledChildren.filter((entry) => reported.has(childStallToken(entry.child)));
  for (const entry of context.stalled) if (!unmovedLanes.includes(entry)) laneStall(entry);
  for (const entry of context.stalledChildren) if (!unmovedChildren.includes(entry)) childStall(entry);
  for (const reminder of context.reminders) {
    const existing = items.find(item => item.kind === reminder.kind && item.id === reminder.id);
    if (existing) {
      const decisionLabel = existing.laneAnnouncement && decisionAnnouncementScope(existing.laneAnnouncement)
        ? existing.label : null;
      const fulfilled = agendaVersion(existing, input);
      Object.assign(existing, reminder);
      /* A pause reminder may replace this item's label, while its decision
         token still earns delivery credit. Keep the decision visible in the
         merged line so the proof matches what the seat can read. */
      if (decisionLabel) existing.label = `${existing.label}; ${decisionLabel}`;
      if (fulfilled) existing.creditVersions = [...new Set([...(existing.creditVersions ?? []), fulfilled])];
    }
    else items.push(reminder);
  }
  for (const entry of context.unstarted) if (!items.some(item => item.kind === "task" && item.id === entry.id)) task(entry);
  for (const entry of unmovedLanes) laneStall(entry);
  for (const entry of unmovedChildren) childStall(entry);
  /* On an interval wake the open lanes are the agenda; they carry no reason of
     their own, so they come last and only when nothing sharper displaced them. */
  for (const pipeline of input.pipelines) {
    if (!isOpenLane(pipeline) || pipeline.pausedBy) continue;
    if (items.some((item) => item.id === pipeline.id)) continue;
    items.push({ kind: "pipeline", id: pipeline.id, label: `${pipeline.title} — open` });
  }
  for (const child of context.runningChildren) {
    if (items.some((item) => item.id === child.conversationId)) continue;
    items.push({ kind: "child", id: child.outcomeId ?? child.conversationId, label: `${child.title} — spawned child running` });
  }
  const savedAnswers: SeatTickItem[] = [];
  const cleaner: SeatTickItem[] = [];
  for (const signal of input.signals) {
    if (signal.actionable === false) continue;
    if (signal.id === "disk-space" && signal.episode === input.state.diskPressureShown) continue;
    const item: SeatTickItem = { kind: "signal", id: signal.id, label: signal.label, ...(signal.id === "disk-space" && signal.episode ? { diskPressureEpisode: signal.episode } : {}) };
    /* Low disk leads the agenda, so the per-wake bound never cuts it. */
    if (item.diskPressureEpisode) items.unshift(item);
    else if (item.id.startsWith("prototype-answer:")) savedAnswers.push(item);
    else if (item.id.startsWith("disk-cleaner:alarm:")) cleaner.unshift(item);
    else if (item.id.startsWith("disk-cleaner:")) {
      if (seatTickWakeDue(input.state.lastWakeAt, input.now, input.settings.wakeIntervalMs)) cleaner.push(item);
    } else items.push(item);
  }
  items.splice(items[0]?.diskPressureEpisode ? 1 : 0, 0, ...savedAnswers, ...cleaner);
  return items;
}

/**
 * Everything a wake will change if — and only if — it lands.
 *
 * Separated from the commit itself because the two can happen in different
 * checks. A send the delivery layer accepted but kept lands later, at the
 * holder's pace, and the check that observes the landing has its own decision
 * about its own board. Committing that check's fingerprint and cursor for a
 * message raised minutes earlier would credit the seat with the wrong wake, so
 * the raising check writes the plan down and the landing applies it verbatim.
 */
export function seatTickWakeCommitPlan(
  verdict: SeatTickVerdict,
  context: {
    wakeIntervalMs?: number;
    checkIntervalMs?: number;
    fingerprint: string;
    eventsThrough: number;
    /** The terminal children the check saw (#1465). Only those the wake
        actually names — inside the per-wake bound — are recorded as harvested
        by its landing; a child the bound held back stays owed. */
    terminalChildren?: readonly string[];
    /** The revision of the monitor note the wake carries (#2030). */
    noteShown?: string | null;
    ordersShown?: string;
    autonomySummaryFor?: string;
    autonomyShown?: string;
    turboShown?: string;
    /** The project's Bridge reports setting: off, the landing records no
        owed outcome (docs/design/orchestrator-reports.md §5.1). */
    bridgeReports?: boolean;
    /** Report coverage observed by the decision that composed this wake. */
    reportCoverage?: ReportCoverage;
    /** Exact report key and debt set rendered into this wake. */
    reportRequest?: ReturnType<typeof seatTickReportRequest>;
    /** Outcomes already owed before this wake's agenda was frozen. */
    priorReportKeys?: readonly string[];
    /** Exact rendered payload, before reserving any outcome acknowledgments. */
    frozenText?: string;
  },
): SeatTickWakeCommit | null {
  const { fingerprint, eventsThrough } = context;
  const note = { ...(context.ordersShown ? { ordersShown: context.ordersShown } : {}), ...(context.autonomyShown ? { autonomyShown: context.autonomyShown } : {}), ...(context.turboShown ? { turboShown: context.turboShown } : {}), ...(context.noteShown === undefined ? {} : { noteShown: context.noteShown }), ...(context.autonomySummaryFor ? { autonomySummaryFor: context.autonomySummaryFor } : {}) };
  const response = { responseBoundMs: seatWakeResponseBound(context.checkIntervalMs ?? DEFAULT_SEAT_TICK_POLICY.checkIntervalMs, context.wakeIntervalMs ?? SEAT_TICK_WAKE_INTERVAL_MS) };
  if (verdict.kind !== "wake" && verdict.kind !== "proactive") return null;
  const framed = context.frozenText === undefined ? null : `\n${context.frozenText}\n`;
  const carriedLines = context.frozenText === undefined ? null : new Set(context.frozenText.split("\n"));
  const carries = (line: string) => carriedLines === null || (!line.includes("\n") ? carriedLines.has(line) : framed!.includes(`\n${line}\n`));
  const formPage = verdict.formPage ? { lines: verdict.formPage.lines.map(redactMonitorText),
    rows: verdict.formPage.rows.filter(row => carries(redactMonitorText(row.line))).map(row => ({ ...row, line: redactMonitorText(row.line) })) } : undefined;
  /* Task and stopped-lane rows are credited the same way: only a row the sent
     text carries. */
  const pageRows = verdict.kind === "wake" ? [...(verdict.taskPage?.rows ?? []), ...(verdict.lanePage?.rows ?? [])]
    .filter(row => carries(redactMonitorText(row.line))) : [];
  if (verdict.kind === "proactive") return { ...response, proposal: true, reasons: [], fingerprint, eventsThrough, children: [], announcedLanes: [], announcedDeploys: [], announcedMaintenance: [], shownChildren: [], ...note, ...(formPage ? { formPage } : {}), ...(context.wakeIntervalMs ? { wakeIntervalMs: context.wakeIntervalMs } : {}) };
  // Events with different sequence numbers can render identically. Consume
  // complete bullets once, in the order the payload renders them.
  let eventOffset = 0;
  const items = verdict.items.flatMap(item => {
    const bullet = renderedSeatTickBullet(item);
    if (framed !== null && item.eventSeq !== undefined) {
      const at = framed.indexOf(`\n${bullet}\n`, eventOffset);
      if (at < 0) return [];
      eventOffset = at + bullet.length + 1;
      return [item];
    }
    if (carries(bullet)) return [item];
    // The text limit can cut the detail after the full run key and settlement
    // time. Bind credit to the actual redacted line, checked again on landing.
    if (item.kind === "signal" && item.itemVersion === item.id && item.id.startsWith("release-settled:")) {
      const prefix = `- [signal] ${item.id} — `;
      for (const line of carriedLines ?? []) {
        if (line.startsWith(prefix) && line.endsWith("…") && bullet.startsWith(line.slice(0, -1))) {
          return [{ ...item, manifestLine: line }];
        }
      }
    }
    return [];
  });
  const hints = verdict.languageHints ?? [];
  const hintLine = languageHintLine(hints.length);
  const shownHints = carries(hintLine) ? hints.map(seq => `publication-language-hint:${seq}`) : [];
  // Keep the journal cursor before the first event missing from the actual
  // message. Later receipts prevent repeats while that event is still owed.
  const deliveredEvents = new Set(items.flatMap(item => item.eventSeq === undefined ? [] : [item.eventSeq]));
  if (shownHints.length) for (const seq of hints) deliveredEvents.add(seq);
  const heldEvent = verdict.pendingEventSeqs?.find(seq => !deliveredEvents.has(seq));
  const deliveredThrough = heldEvent === undefined ? eventsThrough : Math.min(eventsThrough, heldEvent - 1);
  const terminal = new Set(context.terminalChildren ?? []);
  /* What each child line SHOWS, for the clause that asks whether anything has
     moved since (#1783 round two). It is recorded by the landing and by
     nothing else: a wake the layer never delivered showed the seat nothing. */
  const shownChildren = [...new Set([
    ...items.flatMap((item) => item.stateTokens ?? []),
    /* A child named as unreadable was shown its reason (#1881), and is not
       named again until the reason changes. */
    ...(verdict.unreadableChildren ?? []).filter(child => framed === null
      || framed.includes(`\n${redactMonitorText(`- ${child.conversationId} — ${child.title}: ${child.reason}`)}\n`)).map((child) => child.stateToken),
  ])];
  /* Every outcome the line stood for, not just the one that described it
     (#1783): a child the wake showed once with its latest state was shown all
     of what it was owed on, so a landing acknowledges all of it. Leaving the
     rest owed is what put the same child on the next wake unchanged. */
  const children = items
    .filter((item) => item.kind === "child")
    .flatMap((item) => (item.outcomeIds?.length ? item.outcomeIds : [item.outcomeId ?? item.id]))
    .filter((id) => terminal.has(id));
  /* Read off the items the wake actually CARRIES, never off the check's own
     list (#2081): a settled lane the per-wake bound held back was not
     announced. A pull request line can carry its lane's settlement too. */
  const announcedLanes = items.flatMap((item) => item.laneAnnouncement ? [item.laneAnnouncement] : []);
  /* The same rule for a settled deploy (#2063): the landing of the wake that
     carried it is what announces it, once. */
  const maintenanceReceipts = (item: SeatTickItem) => item.maintenance
    ? [maintenancePageToken(item.maintenance.runId, item.maintenance.page, item.maintenance.pages)] : [];
  const announcedMaintenance = items.flatMap(maintenanceReceipts);
  const announcedDeploys = items.filter((item) => item.kind === "deploy").map((item) => item.id);
  const deployResumeThrough = items.filter(item => item.kind === "deploy" && item.occurredAt && Number.isFinite(Date.parse(item.occurredAt)))
    .map(item => item.occurredAt!).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  /* The outcomes the report log is owed once this wake lands (§5.1). */
  const catchUp = verdict.catchUp && items.length === verdict.items.length ? verdict.catchUp : undefined;
  const reported = outcomeReported(context.reportCoverage);
  const reportsOwed = context.bridgeReports ? catchUp?.pending ? [] : catchUp
    ? [{ key: catchUp.key, label: `catch-up ${catchUp.from} through ${catchUp.through}` }]
    : seatTickOwedOutcomes(items).filter(outcome => !reported(outcome.key)) : [];
  // The reserved report line can survive cropping of the agenda. It proves
  // delivery of the outcomes it names, independently of the detailed bullets.
  const request = context.reportRequest;
  const reportLine = request && redactMonitorText(`- ${request.line}`);
  const owedKeys = new Set(reportsOwed.map(outcome => outcome.key));
  const reportProofs: { key: string; line: string }[] = [];
  if (context.bridgeReports && !catchUp && request && reportLine && carriedLines?.has(reportLine)) {
    for (const { key, label } of request.named) {
      if (context.priorReportKeys?.includes(key) || reported(key) || owedKeys.has(key)) continue;
      reportsOwed.push({ key, label });
      owedKeys.add(key);
      reportProofs.push({ key: `report:${key}`, line: reportLine });
    }
  }
  const reportRequest = request ? {
    key: request.key,
    outcomeKeys: request.outcomeKeys.filter(key => context.priorReportKeys?.includes(key) || owedKeys.has(key)),
  } : undefined;
  /* The stalls the wake actually names, never the check's whole stall list:
     one the per-wake bound cut was not reported. */
  const reportedStalls = items.flatMap((item) => item.stallToken ? [item.stallToken] : []);
  /* The pressure episode this wake names, credited once the item is seen. */
  const disk = items.find((item) => item.diskPressureEpisode && item.itemVersion);
  /* Telegram failure signals the wake carries: the landing records them, so
     a successor after rotation is not woken for them again. */
  const telegramFailuresShown = items.filter(item => item.kind === "signal" && item.id.startsWith("prototype-telegram:") && item.itemVersion)
    .map(item => ({ id: item.id, version: item.itemVersion! }));
  const acknowledgmentLines = items.flatMap(item => {
    const keys = [
      ...(item.kind === "child" ? (item.outcomeIds?.length ? item.outcomeIds : [item.outcomeId ?? item.id])
        .filter(id => terminal.has(id)).map(id => `child:${id}`) : []),
      ...(item.stateTokens ?? []).map(id => `shown:${id}`),
      ...(item.laneAnnouncement ? [`lane:${item.laneAnnouncement}`] : []),
      ...maintenanceReceipts(item).map(receipt => `maintenance:${receipt}`),
      ...(item.kind === "deploy" ? [`deploy:${item.id}`] : []),
      ...(item.stallToken ? [`stall:${item.stallToken}`] : []),
      ...seatTickOwedOutcomes([item]).filter(outcome => owedKeys.has(outcome.key)).map(outcome => `report:${outcome.key}`),
    ];
    return keys.map(key => ({ key, line: renderedSeatTickBullet(item) }));
  });
  acknowledgmentLines.push(...reportProofs);
  if (catchUp && context.bridgeReports) {
    const line = context.frozenText?.split("\n").find(line => line.includes(`key ${catchUp.key} and coversOwed: true`));
    if (line) acknowledgmentLines.push({ key: `report:${catchUp.key}`, line });
  }
  for (const child of verdict.unreadableChildren ?? []) {
    const line = redactMonitorText(`- ${child.conversationId} — ${child.title}: ${child.reason}`);
    if (framed === null || framed.includes(`\n${line}\n`)) acknowledgmentLines.push({ key: `shown:${child.stateToken}`, line });
  }
  return {
    ...(verdict.urgentLegatus ? { urgentLegatus: verdict.urgentLegatus } : {}),
    ...(catchUp ? { catchUp } : {}),
    ...(reportRequest?.outcomeKeys.length ? { reportRequest } : {}),
    ...(context.wakeIntervalMs ? { wakeIntervalMs: context.wakeIntervalMs } : {}),
    ...(deployResumeThrough ? { deployResumeThrough } : {}),
    formPage,
    ...response, proposal: false, reasons: verdict.reasons.map((reason) => reason.kind), fingerprint, eventsThrough: deliveredThrough, children, announcedLanes, announcedDeploys, announcedMaintenance, shownChildren, ...note,
    ...(verdict.activeStallTokens ? { activeStallTokens: verdict.activeStallTokens } : {}),
    ...(disk ? { diskPressure: { episode: disk.diskPressureEpisode!, version: disk.itemVersion! } } : {}),
    ...(telegramFailuresShown.length ? { telegramFailuresShown } : {}),
    itemsShown: [...shownHints, ...pageRows.flatMap(row => [row.item.itemVersion!, ...(row.item.creditVersions ?? [])]), ...items.flatMap(item => [item.itemVersion, ...(item.creditVersions ?? [])].filter((version): version is string => !!version))],
    itemLines: [...shownHints.map(version => ({ version, line: hintLine })), ...pageRows.flatMap(row => [row.item.itemVersion!, ...(row.item.creditVersions ?? [])].map(version => ({ version, line: redactMonitorText(row.line) }))), ...items.flatMap(item => [item.itemVersion, ...(item.creditVersions ?? [])].filter((version): version is string => !!version)
      .map(version => ({ version, line: renderedSeatTickBullet(item) })))],
    acknowledgmentLines,
    ...(reportsOwed.length > 0 ? { reportsOwed } : {}),
    ...(reportedStalls.length > 0 ? { reportedStalls } : {}),
  };
}

/**
 * The half of the state transition that only a LANDED wake earns.
 *
 * Kept apart from {@link seatTickDecision} on purpose, and it is the reason the
 * two halves exist at all. A wake whose seat epoch moved between the decision
 * and the send is refused at the send; a wake the delivery layer held or queued
 * is somewhere other than the seat, and stays that way until the layer holding
 * it says otherwise. Neither may leave a record saying the seat was woken, and
 * neither may advance the event cursor — an acknowledged event is never offered
 * again, so acking one before it landed is how a rotation loses the lane event
 * its successor needed.
 *
 * Landing is also what settles the outstanding wake: a message the seat has is
 * no longer a payload waiting somewhere for a seat that may be replaced before
 * it arrives.
 */
export function seatTickWakeCommit(
  state: SeatTickProjectState,
  commit: SeatTickWakeCommit,
  now: number,
  /** When the wake reached the seat, when the delivery record says so and it
      is earlier than this commit (§5.1). Absent: the commit's own instant,
      later than the truth, which can cost one extra ask and never a missed one. */
  reachedAt?: string | null,
): SeatTickProjectState {
  if (commit.rotationRefusalShown && state.autoRotation?.wakeRefusal === commit.rotationRefusalShown) {
    state = { ...state, autoRotation: { ...state.autoRotation, wakeRefusal: undefined } };
  }
  commit = visibleWakeAcknowledgments(state, commit);
  const formPageAfter = visibleFormCursor(state, commit);
  const at = new Date(now).toISOString();
  const received = reachedAt && Number.isFinite(Date.parse(reachedAt)) && Date.parse(reachedAt) <= now ? reachedAt : at;
  const owed = (commit.reportsOwed?.length || commit.reportRequest)
    ? recordOwed(commit.catchUp ? (state.reportsOwed ?? []).filter(entry => !commit.catchUp!.covers.includes(entry.key)) : state.reportsOwed ?? [],
      state.reportsOwedDropped ?? 0, commit.reportsOwed ?? [], received, commit.reportRequest)
    : null;
  const clearsOutage = (!!commit.catchUp && !commit.catchUp.pending) || !state.unreachableSince
    || (commit.wakeIntervalMs !== undefined && Date.parse(received) - Date.parse(state.unreachableBacklogSince ?? state.unreachableSince) <= commit.wakeIntervalMs);
  const eventsThrough = Math.max(state.eventsThrough ?? 0, commit.eventsThrough);
  /* What the seat now holds of its own note (#2030); a plan that predates the
     field leaves the record as it was. */
  const catchUpProgress = commit.catchUp?.pending ? { key: commit.catchUp.key, from: commit.catchUp.from,
    through: commit.catchUp.through, covers: commit.catchUp.covers, after: commit.catchUp.after } : commit.catchUp ? null : state.catchUpProgress;
  const wake = state.outstandingWake;
  const wakeResponse = state.wakeResponse ?? (wake ? { clientMessageId: wake.clientMessageId, operationId: wake.operationId ?? wake.clientMessageId,
    conversationId: wake.conversationId, seatEpoch: wake.seatEpoch, deliveredAt: received, progressAt: received,
    preparedAt: !wake.preparationTimeUnknown && wake.preparedAt && Date.parse(wake.preparedAt) <= Date.parse(received) ? wake.preparedAt : undefined,
    ...(wake.responseStart ? { scanFrom: wake.responseStart } : {}),
    boundMs: commit.responseBoundMs ?? seatWakeResponseBound(DEFAULT_SEAT_TICK_POLICY.checkIntervalMs, commit.wakeIntervalMs ?? SEAT_TICK_WAKE_INTERVAL_MS), action: "pending" as const } : undefined);
  const note = { wakeResponse, catchUpProgress, wakeDecidedSince: null, ...(commit.ordersShown ? { ordersShown: commit.ordersShown } : {}), ...(commit.autonomyShown ? { autonomyShown: commit.autonomyShown } : {}), ...(commit.turboShown ? { turboShown: commit.turboShown } : {}), ...(commit.noteShown === undefined ? {} : { noteShown: commit.noteShown }), ...(commit.autonomySummaryFor ? { autonomySummaryFor: commit.autonomySummaryFor } : {}) };
  if (commit.proposal) {
    return {
      ...state,
      ...note,
      unreachableSince: clearsOutage ? null : state.unreachableSince,
      unreachableBacklogSince: clearsOutage ? null : state.unreachableBacklogSince,
      lastWakeAt: received,
      lastTaskWakeAt: state.lastTaskWakeAt ?? state.lastWakeAt ?? received,
      lastProposalAt: at,
      ...(formPageAfter ? { formPageAfter } : {}),
      lastWakeReasons: [],
      lastWakeFingerprint: commit.fingerprint,
      quietSince: null,
      eventsThrough,
      outstandingWake: null,
      releasedWake: null,
    };
  }

  const carried = commit.reasons;
  const agendaVersions = visibleAgendaVersions(state, commit);
  // A mixed wake spends the task interval only when a task row reached the seat.
  const deliveredTaskReminder = agendaVersions.some(version =>
    /^reminder:(task|overdue|waiting):/.test(version) || version.startsWith(`${SEAT_TASK_REPEAT_KEY}@`));
  /* A wake that changed nothing, counted the same way the guard reads it — an
     hour whose pull-request half was unreadable is an hour that showed no
     movement, so it accrues rather than resetting (#1298). A blind source
     cannot postpone the guard any more than it can walk around it. */
  const fruitless = !seatTickBoardMoved(state.lastWakeFingerprint, commit.fingerprint);
  const wakesWithoutChange: Partial<Record<SeatTickWakeReasonKind, number>> = {};
  for (const kind of SEAT_TICK_WAKE_REASON_KINDS) {
    if (!carried.includes(kind)) continue;
    const sameAutonomyEpisode = commit.autonomyShown?.slice(0, 24) === state.autonomyShown?.slice(0, 24);
    wakesWithoutChange[kind] = kind === "autonomy-idle" && !sameAutonomyEpisode ? 1
      : fruitless ? (state.wakesWithoutChange[kind] ?? 0) + 1 : kind === "autonomy-idle" ? 1 : 0;
  }
  return {
    ...state,
    ...note,
    unreachableSince: clearsOutage ? null : state.unreachableSince,
    unreachableBacklogSince: clearsOutage ? null : state.unreachableBacklogSince,
    lastWakeAt: received,
    lastTaskWakeAt: deliveredTaskReminder ? received : state.lastTaskWakeAt ?? state.lastWakeAt ?? received,
    lastWakeReasons: carried,
    lastWakeFingerprint: commit.fingerprint,
    wakesWithoutChange,
    quietSince: null,
    idleSince: null,
    eventsThrough,
    outstandingWake: null,
    /* The landing moves the stamp, which is a new identity for every later
       wake on its own; the marker has done its work (#1672). */
    releasedWake: null,
    harvestedChildren: harvested(state.harvestedChildren, commit.children),
    childrenShown: childrenShown(state.childrenShown ?? [], commit.shownChildren ?? []),
    ...(commit.diskPressure && agendaVersions.includes(commit.diskPressure.version) ? { diskPressureShown: commit.diskPressure.episode } : {}),
    ...telegramFailuresLanded(state, commit, agendaVersions),
    ...(formPageAfter ? { formPageAfter } : {}),
    itemsShown: mergeAgendaVersions(state.itemsShown ?? [], agendaVersions.map(version => reminderDeliveredVersion(version, now)), commit.activeStallTokens, now),
    announcedLanes: laneAnnouncements(state.announcedLanes ?? [], commit.announcedLanes ?? []),
    announcedMaintenance: maintenanceAnnouncements(state.announcedMaintenance ?? [], commit.announcedMaintenance ?? []),
    announcedDeploys: announced(state.announcedDeploys ?? [], commit.announcedDeploys ?? [], SEAT_TICK_ANNOUNCED_DEPLOYS_LIMIT),
    ...(commit.deployResumeThrough && Number.isFinite(Date.parse(commit.deployResumeThrough)) ? { deployResumeThrough: new Date(Math.max(
      Date.parse(state.deployResumeThrough ?? "") || 0, Date.parse(commit.deployResumeThrough),
    )).toISOString() } : {}),
    ...(commit.activeStallTokens
      ? { reportedStalls: [...new Set([...(state.reportedStalls ?? []), ...(commit.reportedStalls ?? [])].filter(token => commit.activeStallTokens!.includes(token)))] }
      : commit.reportedStalls?.length || state.reportedStalls
      ? { reportedStalls: announced(state.reportedStalls ?? [], commit.reportedStalls ?? [], SEAT_TICK_REPORTED_STALLS_LIMIT) }
      : {}),
    ...(owed ?? {}),
  };
}

/** Credit the failure occurrence carried by the wake, even if the form has
    since retried under the same send key. Rotation keeps this bounded ledger. */
function telegramFailuresLanded(state: SeatTickProjectState, commit: SeatTickWakeCommit, agendaVersions: readonly string[]): Pick<SeatTickProjectState, "telegramFailuresShown"> {
  const landed = (commit.telegramFailuresShown ?? []).filter(entry => agendaVersions.includes(entry.version)).map(entry => entry.id);
  if (!landed.length) return {};
  const wake = state.outstandingWake;
  const recipient = { conversationId: wake?.conversationId ?? null, seatEpoch: wake?.seatEpoch ?? state.seatEpoch ?? null };
  const kept = (state.telegramFailuresShown ?? []).filter(entry => !landed.includes(entry.id));
  return { telegramFailuresShown: [...kept, ...landed.map(id => ({ id, ...recipient }))].slice(-SEAT_TICK_TELEGRAM_FAILURES_SHOWN_LIMIT) };
}

/** Keep the latest landed decision for each eligible lane, clearing any
 * unversioned credit for that decision when the new proof lands. */
function laneAnnouncements(before: readonly string[], landed: readonly string[]): string[] {
  const decided = new Set(landed.map(decisionAnnouncementScope).filter(scope => scope !== null));
  const retained = decided.size ? before.filter(token => !decided.has(token.split(":", 2).join(":"))) : before;
  return announced(retained, landed);
}

function decisionAnnouncementScope(token: string): string | null {
  const [laneId, settlement, stageId] = token.split(":", 3);
  return settlement === "needs_decision" && stageId ? `${laneId}:${settlement}` : null;
}

function announced(before: readonly string[], landed: readonly string[], limit?: number): string[] {
  const merged = [...new Set([...before.filter((id) => !landed.includes(id)), ...landed])];
  return limit === undefined ? merged : merged.slice(-limit);
}

/** The harvest cursor after a landing (#1465): the children this wake named,
    appended once each. Durable outcome rows retain acknowledgment history. */
function harvested(before: readonly string[], named: readonly string[]): string[] {
  const merged = [...before.filter((id) => !named.includes(id)), ...named];
  return [...new Set(merged)];
}

/**
 * What the seat has been shown, after a landing (#1783 round two).
 *
 * The tokens this wake carried for a child replace whatever an earlier wake
 * recorded about that child — it has one current state, whichever heading it
 * was shown under — newest last, bounded. The bound is what keeps a project's
 * row from growing with every worker it has ever spawned; past it the oldest
 * child may be offered once more, which is a repeated line rather than a lost
 * obligation.
 */
function childrenShown(before: readonly string[], shown: readonly string[]): string[] {
  const conversation = (token: string) => token.slice(0, token.lastIndexOf("@"));
  const replaced = new Set(shown.map(conversation));
  const merged = [...before.filter((token) => !replaced.has(conversation(token))), ...shown];
  return merged.slice(-SEAT_TICK_CHILDREN_SHOWN_LIMIT);
}

/** Stable per-item versions bind signals to the recipient that saw them and
 * keep unrelated board movement out of dedupe. Existing child/outcome/event
 * ledgers retain their own delivery semantics.
 * Permission requests keep their reminder behavior: equal labels do not prove
 * equal requests, and this projection has no durable request identity. */
export function seatTickSignalVersion(signal: SeatTickSignalInput, recipient: Pick<SeatTickSeatInput, "conversationId" | "seatEpoch"> | null): string {
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return `${hash(["signal", signal.id])}@${hash([signal.episode ?? signal.label, recipient?.conversationId ?? null, recipient?.seatEpoch ?? null])}`;
}

function agendaVersion(item: SeatTickItem, input: SeatTickCheckInput): string | undefined {
  if (item.itemVersion) return item.itemVersion;
  if (item.maintenance) return `maintenance:${item.maintenance.runId}:page:${item.maintenance.page}`;
  /* A delivered idle alert belongs to the measured transcript episode. Lane
     title and update metadata can move while that episode stays unchanged. */
  if (item.stallToken) return `stall:${createHash("sha256").update(item.stallToken).digest("hex")}`;
  if (!["pipeline", "provisioning", "task", "pull-request", "signal"].includes(item.kind)) return undefined;
  const kind = item.kind === "provisioning" ? "pipeline" : item.kind;
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const pipeline = kind === "pipeline" ? input.pipelines.find(row => row.id === item.id) : undefined;
  const ownLane = kind === "pipeline" ? input.ownLanes.find(row => row.id === item.id) : undefined;
  const signal = kind === "signal" ? input.signals.find(row => row.id === item.id) : undefined;
  if (signal) return seatTickSignalVersion(signal, input.seat);
  const source = (kind === "task" ? input.tasks.find(row => row.id === item.id)
    : kind === "pull-request" ? input.pullRequests.find(row => `#${row.number}` === item.id)
    : pipeline ? { title: pipeline.title, state: pipeline.state, stageId: pipeline.stageId, updatedAt: pipeline.updatedAt, pausedBy: pipeline.pausedBy, stall: pipeline.pausedBy !== "seat" && (verifiedIdle(pipeline.stageActivity) || input.state.stalledSeen.includes(pipeline.id)) && stalledLanes(input).some(entry => entry.pipeline.id === pipeline.id) ? laneStallToken(pipeline) : null, activity: pipeline.stageActivity?.lifecycle, reason: pipeline.stageActivity?.reason }
    : ownLane ?? item.label);
  // A settlement's resume instruction can outlive the deploy's own showing.
  // Keep its identity in each paused lane's version after the source drops it.
  const resumeAfter = pipeline?.pausedBy === "seat"
    ? seatSettledDeploys(input).at(-1)?.deploymentId ?? input.state.announcedDeploys?.at(-1) ?? null
    : null;
  const decision = item.laneAnnouncement && decisionAnnouncementScope(item.laneAnnouncement) ? [item.laneAnnouncement] : [];
  return `${hash([kind, item.id])}@${hash([source, resumeAfter, ...decision])}`;
}

/** Replace the prior version of an item; retain a bounded recent history.
 * Eviction can re-offer an old item, and can never lose an unseen obligation. */
function mergeAgendaVersions(before: readonly string[], delivered: readonly string[], activeStallTokens: readonly string[] | undefined, now: number): string[] {
  const key = (token: string) => token.split("@")[0];
  const replaced = new Set(delivered.map(key));
  const merged = [...before.filter(token => !replaced.has(key(token))), ...new Set(delivered)];
  const reminders = merged.filter(token => recentReminderVersion(token, now));
  const sweep = retainedWaitingSweepVersion(merged);
  const cursor = sweep && !recentReminderVersion(sweep, now) ? [sweep] : [];
  // Only the bounded release history retires these receipts.
  const releases = merged.filter(token => token.startsWith("release-settled:"));
  const ordinary = merged.filter(token => !token.startsWith("release-settled:") && !recentReminderVersion(token, now) && token !== sweep);
  if (!activeStallTokens) return [...ordinary.slice(-2000), ...cursor, ...reminders, ...releases];
  const active = new Set(activeStallTokens.map(token => `stall:${createHash("sha256").update(token).digest("hex")}`));
  const retained = ordinary.filter(token => active.has(token));
  const history = ordinary.filter(token => !active.has(token)).slice(-2000);
  return [...history, ...retained, ...cursor, ...reminders, ...releases];
}

/** Production landings use the exact frozen text. The renderer may have cut
 * an item; only a complete bullet is positive evidence that it was shown.
 * Pure callers without an outstanding payload commit their explicit plan. */
function visibleFormCursor(state: SeatTickProjectState, commit: SeatTickWakeCommit): string | undefined {
  if (!commit.formPage) return undefined;
  const lines = new Set((state.outstandingWake?.text ?? commit.formPage.lines.join("\n")).split("\n"));
  return commit.formPage.rows.filter(row => lines.has(row.line)).at(-1)?.id;
}

function visibleAgendaVersions(state: SeatTickProjectState, commit: SeatTickWakeCommit): string[] {
  const text = state.outstandingWake?.text;
  if (text === undefined || commit.itemLines === undefined) return commit.itemsShown ?? [];
  const framed = `\n${text}\n`;
  const lines = new Set(text.split("\n"));
  const visible = commit.itemLines.filter(item => !item.line.includes("\n") ? lines.has(item.line) : framed.includes(`\n${item.line}\n`));
  const wake = state.outstandingWake;
  if (!wake) return visible.map(item => item.version);
  /* Before recipient-bound signal versions shipped, saved prototype answers
     used the null-recipient hash. Rebind only a complete frozen answer bullet
     to the recipient the durable wake names while committing its landing. */
  const rebound = new Map<string, string>();
  for (const item of visible) {
    const match = item.line.match(/^- \[signal\] (prototype-answer:\S+) — ([\s\S]*)$/);
    if (!match) continue;
    const signal = { id: match[1]!, label: match[2]! };
    if (item.version === seatTickSignalVersion(signal, null)) {
      rebound.set(item.version, seatTickSignalVersion(signal, { conversationId: wake.conversationId, seatEpoch: wake.seatEpoch }));
    }
  }
  return [...new Set(visible.map(item => rebound.get(item.version) ?? item.version))];
}

/** Upgrade retained plans without rewriting their delivery identity or text.
 * A legacy plan lacks the source-to-bullet binding; credit only identities
 * its complete agenda bullets prove. Ambiguous opaque outcome/run identities
 * remain owed and get a fresh, provable wake. Pure planners have no payload. */
function visibleWakeAcknowledgments(state: SeatTickProjectState, commit: SeatTickWakeCommit): SeatTickWakeCommit {
  if (!state.outstandingWake || commit.proposal) return commit;
  const text = state.outstandingWake.text ?? "";
  const framed = `\n${text}\n`;
  const lines = new Set(text.split("\n"));
  const carries = (line: string) => !line.includes("\n") ? lines.has(line) : framed.includes(`\n${line}\n`);
  const proofs = commit.acknowledgmentLines;
  const visible = new Set(proofs?.filter(proof => carries(proof.line)).map(proof => proof.key));
  const agenda = text.split("\nItems:\n")[1]?.split(/\n\n(?:Why you were woken:|Signals:|Bridge reports:|Snapshot at |Operator instructions for every wake:|Seat notes for every wake:|Instructions — author unknown:|Standing monitor note|Contract:|Spawned children whose transcript)/)[0] ?? "";
  const bullets = [...agenda.matchAll(/^- \[([^\]]+)\] (\S+) — ([\s\S]*?)(?=\n- \[|$)/gm)]
    .filter(match => !match[0].trimEnd().endsWith("…")
      && framed.includes(`\n${match[0].trimEnd()}\n`));
  const named = (kind: string, id: string) => bullets.some(match => match[1] === kind && match[2] === id);
  const allows = (kind: string, id: string): boolean => {
    if (proofs !== undefined) return visible.has(`${kind}:${id}`);
    switch (kind) {
      case "child": return named("child", id);
      case "shown": return named("child", id.slice(0, id.lastIndexOf("@")));
      case "lane": {
        if (decisionAnnouncementScope(id)) return false;
        const lane = id.slice(0, id.lastIndexOf(":"));
        return named("pipeline", lane) || named("provisioning", lane);
      }
      case "deploy": return named("deploy", id);
      case "maintenance": return named("maintenance", id);
      case "stall": {
        const source = id.slice(0, id.lastIndexOf("@"));
        return source.startsWith("child:") ? named("child", source.slice(6)) : named("pipeline", source);
      }
      case "report": {
        if (id.startsWith("lane:")) {
          const lane = id.slice(5, id.lastIndexOf(":"));
          return named("pipeline", lane) || named("provisioning", lane);
        }
        if (id.startsWith("deploy:")) {
          const [, sha, phase] = id.split(":");
          return bullets.some(match => match[1] === "deploy"
            && (commit.announcedDeploys ?? []).includes(match[2]!)
            && match[3]!.includes(` ${phase}, sha ${sha}`));
        }
        return false;
      }
      default: return false;
    }
  };
  const filter = (kind: string, ids: readonly string[] | undefined) => (ids ?? []).filter(id => allows(kind, id));
  const completeCatchUp = commit.catchUp && (commit.itemLines ?? []).every(item => carries(item.line))
    && (commit.acknowledgmentLines ?? []).every(proof => carries(proof.line));
  return { ...commit,
    catchUp: completeCatchUp ? commit.catchUp : undefined,
    children: filter("child", commit.children),
    shownChildren: filter("shown", commit.shownChildren),
    announcedLanes: filter("lane", commit.announcedLanes),
    announcedDeploys: filter("deploy", commit.announcedDeploys),
    announcedMaintenance: filter("maintenance", commit.announcedMaintenance),
    reportedStalls: filter("stall", commit.reportedStalls),
    reportsOwed: commit.reportsOwed?.filter(outcome => allows("report", outcome.key)),
  };
}
