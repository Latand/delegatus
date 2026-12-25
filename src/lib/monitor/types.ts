import type { SeatAuthCredentialBaseline } from "@/lib/accounts/seatAuthCredentials";
import type { SeatAuthIncident, SeatAuthTelegramNotice, SeatAuthCardNotice } from "./seatAuthIncident";
import type { MaintenanceRun } from "@/lib/boardMaintenance/types";
import type { LifecycleEventType, LifecycleState, LifecycleTurnState } from "@/lib/lifecycle/vocabulary";

import type { EffectiveSeatTickSettings } from "./seatTickSettings";

/**
 * Domain vocabulary of the recurring conversation monitor (issue #741).
 *
 * The monitor reads operator-authored messages over a bounded window,
 * correlates each concrete request against the work the machine already
 * tracks, and materializes the gaps as board cards. Everything here is plain
 * data so the decision logic stays pure and testable without a viewer, a
 * registry, or a transcript on disk.
 */

/**
 * How a concrete operator request stands relative to the tracked work.
 *
 * - `completed` — correlated evidence reached a terminal state (a done card, a
 *   closed pipeline, a merged PR).
 * - `in-flight` — correlated evidence is live. `owner` names it; a board card
 *   nobody picked up yet is still in flight with a null owner, and only
 *   crosses into `stalled` once it has sat untouched past the stall threshold.
 * - `stalled` — correlated evidence exists but stopped moving (parked
 *   pipeline, blocked card, or an active item older than the stall threshold).
 * - `untracked` — nothing correlates. This is the gap the monitor materializes.
 * - `awaiting-confirmation` — the monitor will not decide this one: the
 *   correlation is ambiguous, or the request asks for a GitHub issue, which is
 *   never created from inferred intent.
 */
export type RequestState =
  | "completed"
  | "in-flight"
  | "stalled"
  | "untracked"
  | "awaiting-confirmation";

/** A concrete request the operator made, lifted out of a transcript. */
export interface OperatorRequest {
  /** Stable content address of the request; the board idempotency key. */
  fingerprint: string;
  /** Short redacted label used as the card title. */
  title: string;
  /** Redacted, bounded body of what the operator asked for. */
  text: string;
  /** The board this request belongs to; the same scope its card is created on. */
  project: string;
  /** ISO instant the request was made. */
  at: string;
  /** Issue/PR numbers the operator named explicitly (`#741`). */
  references: number[];
  /** The operator asked for a GitHub issue — never actuated, only surfaced. */
  asksForGithubIssue: boolean;
}

/** Lifecycle position of one piece of correlated evidence. */
export type EvidenceState = "terminal" | "active" | "inert";

export type EvidenceKind = "task" | "pipeline" | "flow" | "pull-request" | "issue";

/** One tracked work item the monitor can correlate a request against. */
export interface EvidenceItem {
  kind: EvidenceKind;
  /** Stable id within its kind (task id, pipeline id, `#741`…). */
  id: string;
  title: string;
  /** The board this item belongs to. `null` means the source is not
      project-scoped (a repository-wide pull request or issue); such an item may
      only correlate through an explicit reference, never through wording. */
  project: string | null;
  state: EvidenceState;
  /** Who is carrying it, when the source names one. */
  owner: string | null;
  /** ISO instant of the item's last movement; null when the source has none. */
  updatedAt: string | null;
  /** Issue/PR numbers this item names. */
  references: number[];
  /** Set when the monitor itself created this item, carrying the fingerprint
      of the request it materialized. This is what makes a re-run idempotent. */
  monitorRef: string | null;
}

/** How a request found its evidence — which decides how much the match is
    allowed to conclude. */
export type MatchBasis =
  /** The monitor's own card for this exact fingerprint; authoritative. */
  | "monitor-ref"
  /** Wording overlap strong enough to stand on its own. */
  | "wording"
  /** An explicit `#N` the request named, corroborated by wording. */
  | "reference"
  /** An explicit `#N` named in passing, with nothing else agreeing. */
  | "contextual-reference";

export interface EvidenceMatch {
  item: EvidenceItem;
  /** 0..1 wording-overlap strength; 1 for the monitor's own card. */
  score: number;
  basis: MatchBasis;
}

export interface ClassifiedRequest {
  request: OperatorRequest;
  state: RequestState;
  match: EvidenceMatch | null;
  /** Why the monitor landed on this state, in one publication-safe clause. */
  reason: string;
}

/** How the current orchestrator was resolved, or why it could not be. */
export type OrchestratorResolution =
  | { kind: "resolved"; conversationId: string; source: "project-seat" }
  | { kind: "missing-record" }
  | { kind: "stale-record"; conversationId: string }
  | { kind: "unavailable"; detail: string };

/** Terminal disposition of one monitor run. */
export type MonitorOutcome = "clean" | "failed" | "skipped";

export interface MonitorCreation {
  /** The request this card materialized, or the fixed ref of a condition card
      (see `ORCHESTRATOR_ALERT_REF`). */
  fingerprint: string;
  taskId: string;
  state: RequestState | "orchestrator-alert";
}

export interface MonitorSkip {
  fingerprint: string;
  reason: "already-tracked" | "card-budget" | "dry-run";
}

/**
 * One audited run. Deliberately carries no transcript text, no filesystem
 * path and no account identity: fingerprints, counts and machine ids only, so
 * the journal can be read, pasted and published without laundering.
 */
export interface MonitorRunRecord {
  schemaVersion: 1;
  runId: string;
  startedAt: string;
  finishedAt: string;
  outcome: MonitorOutcome;
  /** Why a run failed or was skipped, and on a clean run any note worth
      keeping (unreadable transcripts, an unscoped sweep). */
  detail: string | null;
  window: { from: string; to: string; hours: number };
  scope: { project: string | null };
  orchestrator: { resolution: OrchestratorResolution["kind"]; conversationId: string | null; delivered: boolean };
  scanned: { conversations: number; operatorMessages: number };
  found: { total: number; byState: Record<RequestState, number>; fingerprints: string[] };
  created: MonitorCreation[];
  skipped: MonitorSkip[];
}

export interface MonitorRunReport {
  record: MonitorRunRecord;
  /** Whether the audit line actually landed. A run nobody could record reads
      exactly like a run that never happened, so the caller is told and exits
      non-zero rather than reporting a success it cannot evidence. */
  audited: boolean;
  /** Classified requests, richest form, for the delivered report. Never
      persisted to the journal — it carries operator wording. */
  classified: ClassifiedRequest[];
  /** The message delivered to the orchestrator, or null when none was sent. */
  message: string | null;
}

/* ------------------------------------------------------------------------- *
 * The seat tick (issue #1245).
 *
 * The monitor above answers "did an operator request fall through the
 * cracks?". The tick answers the neighbouring question — "is work moving, and
 * is the seat awake to move it?" — over the same evidence vocabulary, the same
 * cards, the same stall rule and the same journal primitives. It lives here
 * rather than in a subsystem of its own precisely because those parts already
 * exist: the Viewer owns the clock and the decision to wake, the seat owns the
 * judgement, and every fact either of them reads is already durable.
 * ------------------------------------------------------------------------- */

/** Why a wake is owed. Kinds are stable strings: they are journaled, counted
    against the retry guard, and named in the message the seat receives. */
export type SeatTickWakeReasonKind =
  /** A terminal, high-signal lane event since the last delivered wake (#1105),
      belonging to a lane that has NOT itself reached a terminal state. */
  | "lane-event"
  /** A lane that finished and left a pull request open behind it (#1289). */
  | "unmerged-pr"
  /** A parked or non-progressing lane that persisted across two checks. */
  | "stalled"
  /** A lane has stood stopped (parked, needing a decision, or paused) past the
      stuck bound: raised again once, then daily, with its age and reason. */
  | "stopped-lane"
  /** An active episode has free capacity to find work. */
  | "autonomy-idle"
  /** An ended episode owes its report. */
  | "autonomy-ended"
  /** A board task eligible to start. */
  | "unstarted-task"
  | "overdue-task"
  /** A request of the operator's has not moved for over 48 hours and the seat
      has recorded no choice (docs/design/operator-requests-not-forgotten.md). */
  | "operator-request"
  /** The wake interval elapsed while work is open — "roughly hourly". */
  | "interval"
  /** A standalone child the seat spawned reached a terminal outcome nobody has
      harvested (#1465): its result is the seat's next obligation, once. */
  | "child-terminal"
  /** A lane the seat itself launched whose stage completed, failed or parked
      on a decision (#1749), and which nobody has closed out. */
  | "own-lane-settled"
  /** A deployment the seat itself started with deploy_exact_sha reached a
      terminal phase (#2063). The seat ended its turn so the promotion could
      replace its host, and this is the wake that brings it back, once. */
  | "release-settled"
  | "release-blocked"
  | "maintenance-settled"
  | "deploy-settled"
  /** A lane's stage or a spawned child holds a tool permission request nobody
      has answered (#2215). Unattended ones are denied at once, so one standing
      here is a request the automatic answer could not settle. */
  | "permission-request"
  /** A worker's or a stage's wait «Waiting for you» routes to this seat first
      (docs/design/attention-auto-resolve.md): a prose ask, a memory kill, a
      permission request, a parked lane or a stopped merge. Due on the next
      check, once per wait and seat; the operator sees it only once the seat
      escalates it. */
  | "worker-ask"
  /** A Cleaner completion awaits a delivered wake receipt. */
  | "disk-cleaner"
  /** Free space on a volume Delegatus writes to fell below the warning
      threshold: once per pressure episode, without waiting for the interval. */
  | "disk-pressure"
  | "legatus-question"
  | "capacity-critical"
  | "operator-launch"
  | "legatus-message"
  /** A project's seat wakes stopped behind a provider refusal, or resumed. */
  | "seat-wakes";

export const SEAT_TICK_WAKE_REASON_KINDS: readonly SeatTickWakeReasonKind[] = [
  "lane-event",
  "unmerged-pr",
  "stalled",
  "stopped-lane",
  "autonomy-idle",
  "autonomy-ended",
  "unstarted-task",
  "overdue-task",
  "operator-request",
  "interval",
  "child-terminal",
  "own-lane-settled",
  "release-settled",
  "release-blocked",
  "maintenance-settled",
  "deploy-settled",
  "permission-request",
  "worker-ask",
  "disk-cleaner",
  "disk-pressure",
  "legatus-question",
  "capacity-critical",
  "operator-launch",
  "legatus-message",
  "seat-wakes",
];

export interface SeatTickWakeReason {
  kind: SeatTickWakeReasonKind;
  /** One bounded, publication-safe clause naming what produced the reason. */
  detail: string;
}

/** One line of the wake's body. Bounded and structural — never transcript text. */
export interface SeatTickItem {
  /** An indivisible agenda bullet, including its Viewer-owned link when present. */
  legatusMessage?: { fullTextPath: string | null };
  reminderKind?: "task" | "pause" | "overdue" | "waiting" | "stopped" | "operator-request";
  occurredAt?: string | null;
  /** Journal identity of a merge this visible line announces on delivery. */
  mergeEventSeq?: number;
  diskPressureEpisode?: string;
  /** Version credited only by delivery of this visible item. */
  itemVersion?: string;
  /** Other agenda versions this same visible line also fulfills. */
  creditVersions?: string[];
  outcomeId?: string;
  /** Every owed outcome this ONE line stands for (#1783). A child's outcome
      identity is a turn of a ledger generation, so a worker the seat spawned
      once holds as many owed rows as it has ended turns — sixty-three, on the
      board this was filed from — and one line per row is how the same child
      reached a single wake five times. The line names the child once with its
      latest state, and a landing acknowledges every row behind it: what the
      seat was shown, it was shown all of. */
  outcomeIds?: readonly string[];
  /** What a landing records about a child line, so the next wake can tell
      whether anything has changed since (#1783 round two).

      A harvest line settles two of them: the state it shows — its latest owed
      outcome, so a child that ends another turn carries a different one and is
      offered again — and the child's own last record, which is what a STALL
      line shows. A child whose host died over an open turn is both at once,
      and a seat shown it as a finished worker has been shown it; offering the
      same child again an hour later under the other heading is the repeat this
      exists to stop. Only child items have any. */
  stateTokens?: readonly string[];
  /** The lane settlement key this visible line announces on delivery. */
  laneAnnouncement?: string;
  /** Only on a stall line: the stalled lane or child and the record it was
      stalled at. A landing records it, and the next wake lists that stall
      after the unstarted tasks while the record has not moved. */
  stallToken?: string;
  /** `provisioning` is the outcome of the seat's own create call (#1799). */
  kind: "agenda" | "pipeline" | "task" | "event" | "signal" | "pull-request" | "child" | "provisioning" | "deploy" | "permission" | "maintenance" | "ask";
  /** Only on an `ask` line: the exact wait it names, so a newer ask on the
      same conversation or a lane that parked again is offered afresh. */
  askKey?: string;
  id: string;
  label: string;
  /** A settled child's readable transcript (#1881): the controller attaches
      the child's final message from its tail to a wake that is going out. The
      pre-check itself never opens it. */
  finalMessageFrom?: { path: string; engine: string | null };
  /** That final message, bounded and redacted, once the controller read it. */
  finalMessage?: string;
  /** Compact catch-up row used by its payload renderer and delivery receipt. */
  manifestLine?: string;
  /** Only on a `deploy` line (#2063): the settled deployment as the ledger
      records it. `id` is its deployment id. */
  maintenance?: { runId: string; page: number; pages: number };
  deploy?: { deploymentId: string; phase: string; sha: string; error: string | null };
}

/** A spawned child a wake names as unreadable, and why (#1881). */
export interface SeatTickUnreadableChild {
  conversationId: string;
  title: string;
  reason: string;
  /** What a landing records, so the same child under the same reason is not
      named again. */
  stateToken: string;
}

/**
 * The terminal children a wake deliberately did NOT list, by reason (#1783).
 *
 * Counted rather than named, and each count says why: a wake that names them
 * is the wake both #1749 and #1783 were filed on. The reasons are separate
 * because the seat can act on one of them — a stale outcome is a predecessor's
 * board and needs nothing — while an unresolvable transcript is a child the
 * Viewer can never read, which is a fact about this machine's scanner roots
 * and not about the seat's work.
 */
export interface SeatTickSkippedChildren {
  /** Outcomes recorded before this seat's designation, or taken by an earlier
      seat epoch. */
  stale: number;
  /** Running or stalled children whose transcript the Viewer cannot resolve
      and that this wake could not also name (#1881): past the per-wake bound
      on named ones. A settled child is never here — it is listed with its
      reason — and a child already named under its reason is `unchanged`. */
  unreadable: number;
  /** Children in exactly the state a landed wake already showed this seat
      (#1783 round two). Nothing about them has moved since — no later record
      in the transcript, no newly owed outcome — so listing them again asks
      for the answer the seat has already given. */
  unchanged: number;
}

export type SeatTickVerdict =
  /** The project has open work and nobody seated. Never a spawn. */
  | { kind: "no-seat"; detail: string }
  /** The seat's turn is genuinely progressing. A tick that landed after it
      would be acting on evidence the turn has already superseded, so it is
      dropped rather than queued or held. */
  | { kind: "skipped"; reason: "seat-busy" }
  /** Nothing owed. One journal line, nothing else — the default. */
  | { kind: "quiet"; detail: string }
  | {
    kind: "wake";
    urgentLegatus?: { project: string; conversationId: string; senderEpoch?: number };
    catchUp?: SeatTickCatchUp;
    reasons: SeatTickWakeReason[];
    items: SeatTickItem[];
    /** Every lane the board routes to the seat, independent of detail credit. */
    seatOwnedLanes?: SeatTickSeatOwnedLane[];
    taskPage?: SeatTickTaskPage;
    /** The operator's aged requests, ahead of the task page. */
    requestPage?: SeatTickRequestPage;
    /** Stopped lanes due for their daily re-raise, with age and reason. */
    lanePage?: SeatTickLanePage;
    formPage?: SeatTickFormPage;
    /** Current stall episodes let a landed wake retire stale episode history
        without evicting an unchanged conversation behind unrelated wakes. */
    activeStallTokens?: string[];
    /** All owed merges in this page, including those the item bound cut. */
    pendingMergeSeqs?: number[];
    deferred: number;
    /** Terminal children this wake deliberately did NOT list (#1749, #1783),
        by reason and as counts of CHILDREN rather than of owed outcomes.
        Counted rather than named — the wake says how many it skipped, why,
        and nothing else about them. */
    skippedChildren: SeatTickSkippedChildren;
    /** Children skipped because their transcript cannot be read, named with
        the reason (#1881) — each once, up to a bound; the rest stay in the
        count above until a later wake names them. */
    unreadableChildren?: SeatTickUnreadableChild[];
    /** Evidence this check could not read (#1298). The reasons above stand
        without it; this is what the wake says it could not see. */
    gaps: SeatTickEvidenceGap[];
    /** The report lines the wake carries in its reserved tail
        (docs/design/orchestrator-reports.md §5.1): reports owed, asks owed,
        a digest due. Absent or empty when nothing is owed. */
    reportLines?: string[];
  }
  /** No work, and the proposal slot is due. */
  | { kind: "proactive"; detail: string; formPage?: SeatTickFormPage }
  /**
   * The check could not establish that nothing is owed, and nothing else was
   * owed either.
   *
   * Quiet is a conclusion, and a conclusion drawn from evidence that could not
   * be read is the failure this whole mechanism exists to prevent, so the
   * check says so instead. It moves no stamp: the wake interval and the retry
   * guard are exactly where the previous check left them, and the next check
   * asks again. A failure cannot spend the hourly budget.
   *
   * What it no longer does is hold back the reasons that did NOT depend on the
   * unreadable source (#1298). Those are carried by a wake that names the gap,
   * because a check whose whole decision is aborted by one failed read is the
   * same silence to the operator as the quiet this verdict exists to refuse —
   * and for four hours, with two lanes parked, that is exactly what it was.
   */
  | { kind: "error"; detail: string };

/**
 * One evidence source a check could not read (#1298).
 *
 * It travels ON the wake rather than instead of it. A failed source withdraws
 * the reasons that rest on it and nothing else, so the seat is woken by
 * whatever still stands and told, in the same message, which evidence was
 * missing from the picture it is being asked to act on.
 */
export interface SeatTickEvidenceGap {
  /** Which evidence is missing. A stable token: it names the card the standing
      failure is reported under, so two outages of one source are one card. */
  source: "pull-requests" | "children";
  /** The class of the failure, as the source itself reported it. Machine
      token, because the journal line carrying it is published. */
  gap: SeatTickPullRequestGap | SeatTickChildrenGap;
  /** What the seat loses while it stands, in one publication-safe clause. */
  detail: string;
}

/**
 * An unbroken run of failures of one evidence source, remembered across checks
 * (#1298).
 *
 * The source it describes had been failing on every check for four hours with
 * nothing anywhere saying so out loud, and before that it had failed on every
 * check since the feature shipped. Two things follow from remembering the run,
 * and the row exists for both:
 *
 * - A source that cannot be read AT ALL is reported once, on the board, rather
 *   than only as another journal line every few minutes for ever.
 * - Past that same point the read itself slows to the project's wake interval.
 *   It cannot buy silence by slowing down: the gap this row holds is replayed
 *   on every check in between, so the decision is exactly the decision a fresh
 *   failed read would have produced.
 */
export interface SeatTickSourceGap {
  /** The class of the newest failure in the run. */
  gap: SeatTickPullRequestGap | SeatTickChildrenGap;
  /** The first failure in it — what "how long has this been broken" reads. */
  since: string;
  /** The newest attempt, which is what the retry window is measured from. */
  lastAttemptAt: string;
  /** Attempts in this run, the newest included. */
  attempts: number;
  /** The standing failure is already on the board. Raised once per run, so an
      operator who closes the card is not handed it again five minutes later. */
  reported: boolean;
}

/**
 * The registry's own answer about a turn: the durable activity verdict
 * `agent_activity` reports, never a subtraction over attempt timestamps.
 *
 * `lifecycle` is the shared vocabulary (`running`, `waiting`, `starting`,
 * `stalled`, `gone`, …) and `reason` is the machine-readable clause behind it
 * (`host_gone_turn_open`, `host_alive_transcript_silent`, …). Null means the
 * liveness plane had no answer, which is never read as "dead" and never read as
 * "progressing" either.
 */
export interface SeatTickActivity {
  verified?: boolean;
  conversationId?: string | null;
  lastRecordAt?: string | null;
  activity?: import("@/lib/lifecycle/agentActivity").AgentActivity;
  lifecycle: LifecycleState;
  reason: string;
  /**
   * The turn state the verdict above was computed FROM — the transcript's own
   * evidence, which is a different fact from {@link SeatTickSeatInput.turn}.
   *
   * The two were read as one and disagreed (#1262). The registry's record says
   * a turn is open; the transcript says whether one actually is. A seat that
   * ended its turn and went quiet crosses the silence threshold and is reported
   * `stalled` all the same, because the threshold measures silence rather than
   * an open turn — so a stall that rests on silence is only the seat's stall
   * when this says the turn is open. Absent when the caller carried no row,
   * which is never read as an open turn.
   */
  turnState?: LifecycleTurnState;
  /** The tool permission request the turn waits on, when `reason` is
      `permission_request` (#2215). */
  permission?: { tool: string; command: string | null; reason: string | null };
}

/** The active seat as the check sees it: durable identity, the registry's turn
    state for its conversation, and that turn's activity verdict. */
export interface SeatTickSeatInput {
  conversationId: string;
  seatEpoch: number;
  path: string | null;
  /** When THIS epoch was designated (#1749). The clock a child's terminal
      instant is measured against: an outcome recorded more than a day before
      the seat existed belongs to a predecessor's board, not to this one's.
      Null when the seat row carries no readable instant, which dates nothing
      and therefore stales nothing. */
  designatedAt: string | null;
  turn: "busy" | "idle" | "terminal" | "unknown";
  activity: SeatTickActivity | null;
  /** Whether the mandate this seat was delivered states the tick contract
      (#2030). Absent or false, its wakes carry the clauses themselves. */
  mandateCarriesTickContract?: boolean;
}

/**
 * One open pipeline, projected through the monitor's evidence vocabulary
 * (`evidence.ts`) plus the one thing evidence cannot see: whether the turn its
 * running stage holds is still progressing.
 */
export interface SeatTickPipelineInput {
  pausedAt?: string | null;
  pauseGeneration?: string;
  pause?: import("@/lib/pipelines/pauseMetadata").PipelinePause;
  /** True only from a fresh cached observation; unknown remains unproven. */
  pauseConditionMet?: boolean;
  id: string;
  title: string;
  /** `terminal` closed or completed, `inert` parked, `active` otherwise. */
  state: EvidenceState;
  /** Newest movement instant. Carried for the change fingerprint only — the
      stall rule never subtracts it from the clock. */
  updatedAt: string | null;
  /** The activity verdict for the conversation holding this lane's running
      stage, or null when no stage is running or the plane had no answer. */
  stageActivity: SeatTickActivity | null;
  stageId: string | null;
  /** Durable stage progress, independent of its movement timestamp. */
  stageState?: string | null;
  stageAttemptState?: string | null;
  /** Attempt identity observed with stage liveness; refreshed sources must match it. */
  stageAttempt?: string | null;
  /**
   * Who paused the lane, read off its pause record (#2063); absent when it is
   * not paused. `seat` is the seat this check is about: a lane it paused, for a
   * deploy or anything else, is owed work until it is resumed. A met condition,
   * an unconditioned pause's bound, or a deploy settlement lists it.
   * `operator` is excluded from the seat's work altogether: the
   * operator stopped it, and only the operator's resume starts it again.
   * `other` includes predecessor seats; their pauses use the same reminder bound.
   */
  pausedBy?: "seat" | "operator" | "other";
  /** Present while the lane stands parked, awaiting a decision or paused.
      An operator's pause is included: it is reported to the seat, and only the
      operator's resume starts it again. */
  stopped?: SeatTickStoppedLane;
}

/**
 * A deployment the seat started that reached a terminal phase and that no
 * landed wake has announced yet (#2063).
 *
 * The ledger does not know who asked for a deployment, so `deploy_exact_sha`
 * records the seat's conversation beside the deployment id when the runtime
 * host accepts it, and the gather joins the two.
 */
export interface SeatTickDeployInput {
  workNotice?: string;
  deploymentId: string;
  /** The terminal phase: succeeded, rolled-back or failed. */
  phase: string;
  /** The exact revision the ledger resolved. */
  sha: string;
  error: string | null;
  /** When the ledger last moved the deployment, which for a terminal one is
      when it settled. */
  settledAt: string | null;
}

/**
 * A lane the seat itself launched, whose stage has settled and whose outcome
 * nobody has taken (#1749).
 *
 * It is a separate list from {@link SeatTickCheckInput.pipelines} because that
 * one holds OPEN lanes, and the lane this exists for is the one that closed the
 * gap: a pipeline the seat created ran its only stage, passed, went
 * `completed`, and left the board — so the tick, which reads open lanes, saw
 * nothing at all. Meanwhile the seat had a finished lane with an approved pull
 * request sitting unmerged and no wake that named it.
 *
 * `src` is what makes it the seat's: a lane some other hand launched settles
 * onto that hand's board, and a wake carrying it would be the tick telling a
 * seat about work it never had.
 */
export interface SeatTickOwnLaneInput {
  id: string;
  title: string;
  /**
   * What settled: the lane completed, a stage failed (a failed spawn among
   * them), or it parked waiting for a decision.
   *
   * The two provisioning values are the outcome of the seat's own
   * `create_pipeline` call (#1799), which is answered before the base is
   * resolved and therefore before anything is known about whether the lane
   * can run at all. `provisioned` says the base was fetched, the worktree was
   * made and the first stage launched; `provisioning-failed` says the fetch or
   * the worktree failed and the lane parked without ever running a stage,
   * carrying the reason in {@link detail}.
   */
  settled: "completed" | "failed" | "needs_decision" | "needs_review" | "provisioned" | "provisioning-failed";
  /** Identity of the attempt behind a decision park, independent of lane edits. */
  decisionAttempt?: { stageId: string; attempt: number };
  /** Newest movement instant, or null. The backlog bound is measured from it,
      so a lane the seat settled and left alone for days stops being a reason
      it can never discharge — the same rule an unstarted card lives under. */
  updatedAt: string | null;
  /** Why a lane that never ran a stage parked (#1799), bounded and redacted by
      the source. Only `provisioning-failed` carries one. */
  detail?: string | null;
  /** Only on `needs_review` (#1938): the last review's verdict, the head it
      judged and the head nobody has reviewed. */
  review?: import("@/lib/pipelines/failEdgeBudget").PipelineReviewSummary;
  /** The lane finishes its task and the move to Done waits on this many other
      open pipelines on the task (#2187 §5.3), so a seat that marked the wrong
      lane sees it. */
  taskWaits?: number;
}

export function laneAnnouncementKey(lane: Pick<SeatTickOwnLaneInput, "id" | "settled" | "decisionAttempt">): string {
  const key = `${lane.id}:${lane.settled}`;
  return lane.settled === "needs_decision" && lane.decisionAttempt
    ? `${key}:${lane.decisionAttempt.stageId}:${lane.decisionAttempt.attempt}` : key;
}

export interface SeatTickAgendaInput {
  asks: readonly SeatTickWorkerAskInput[];
  pauseWaitingTasks?: Readonly<Record<string, readonly string[]>>;
  forms: { rows: import("@/lib/attention/needsYouRead").NeedsYouRow[]; count: number; routedToSeat?: number;
    /** The board body these rows came from was kept from an earlier build. */
    stale?: true };
}
export interface SeatTickFormPage {
  lines: string[];
  rows: { id: string; line: string }[];
}

export interface SeatTickTaskPage {
  lines: string[];
  rows: { item: SeatTickItem; line: string }[];
  due: number;
}

/** The same bounded page for the operator's aged requests; `aged` counts all of
    them, the ones on this page and the ones it leaves for later. */
export type SeatTickRequestPage = SeatTickTaskPage & { aged: number };

/** Where one open operator request stands
    (docs/design/operator-requests-not-forgotten.md §3.4). */
export interface SeatTickRequestAgeing {
  state: "moving" | "aged" | "queued" | "asked";
  /** The last movement; never before the ask. */
  movedAt: string;
  /** What stops the alarm while it holds. */
  choice: { kind: "queued"; until: string } | { kind: "asked"; since: string | null } | null;
  /** A week since the ask with no lane: a dated hold no longer counts. */
  escalated?: true;
}

/** The same bounded page, for stopped lanes. */
export type SeatTickLanePage = SeatTickTaskPage;

/** A lane that stands stopped, as the gather read it. */
export interface SeatTickStoppedLane {
  state: "needs_decision" | "needs_review" | "paused";
  /** When it stopped (`laneStoppedSinceMs`). */
  since: string;
  /** Why, in one bounded and redacted clause. */
  reason: string;
}

export interface SeatTickTaskInput {
  /** The operator's mark in force, without their words. */
  operatorRequest?: Pick<import("@/lib/tasks/types").TaskOperatorRequest, "askedAt" | "via">;
  /** Present on a marked task that is not done. */
  ageing?: SeatTickRequestAgeing;
  /** Read-only selection credit; a landing alone advances the overdue sweep. */
  overdueSweep?: string;
  dueAt?: string;
  dueHistory?: import("@/lib/tasks/types").BoardTask["dueHistory"];
  priority?: import("@/lib/tasks/types").BoardTask["priority"];
  createdAt?: string;
  /** Explicitly chosen work, including a submitted continuation. */
  accepted?: boolean;
  waitingSince?: string;
  hold?: import("@/lib/tasks/types").TaskHold;
  id: string;
  title: string;
  status: "inbox" | "assigned" | "blocked" | "done";
  /** An open lane owns accepted work; legacy tasks also count assignments. */
  owned: boolean;
  /** When the card last moved. A legacy assigned card nobody started is only an
      unstarted TASK while this is recent; past the backlog bound it is
      backlog, and a wake reason nothing can discharge (#1262). Because it
      decides that, it is also part of the change fingerprint: moving the card
      is the discharge, and a retry guard that could not see the movement would
      suppress the reason past the condition that raised it. */
  updatedAt: string | null;
  /** Set when another linked machine runs the task (docs/design/linked-installs.md
      M.4): its own orchestrator starts it there, so it is no wake reason here. */
  runsOn?: string;
}

export interface SeatTickEventInput {
  /** Journal seq — the cursor the tick advances only on a delivered wake, or
      seals past when this check established that nothing here is owed. */
  seq: number;
  at: string;
  type: LifecycleEventType;
  /** Bounded summary the journal already stored; never raw transcript text. */
  summary: string;
  pipelineId: string | null;
  /**
   * Whether the lane this event names has since reached a terminal state
   * (#1285), which is the difference between work waiting to start and history.
   *
   * A wake exists to name what is owed NOW. An event about a pipeline that
   * closed yesterday cannot be that: the lane is over, and establishing so was
   * the entire cost of three consecutive wakes — two of them naming lanes the
   * seat had closed itself earlier in the same session. Events that name no
   * pipeline at all (a deploy outcome, a held delivery) are never terminal by
   * this field: nothing about them has finished.
   * A recent pipeline_merged event remains owed after its lane is terminal.
   */
  pipelineTerminal: boolean;
}

/**
 * A pull request a finished lane left open (#1289).
 *
 * The mirror of the field above, and the same property read from the other
 * side. `hasOpenWork` counts open lanes and board cards, so a lane that
 * COMPLETED with its pull request still unmerged was indistinguishable from
 * finished work: the tick answered `quiet — nothing owed` every five minutes
 * for twelve hours while three approved pull requests sat there. Finishing is
 * exactly what creates the seat's next obligation, so the finished lane's open
 * pull request is carried here and named in its own wake reason.
 *
 * It discharges itself: the source reads OPEN pull requests, so a merge or a
 * close removes the row and the reason goes quiet with no second mechanism.
 */
export interface SeatTickPullRequestInput {
  number: number;
  /** Bounded, already redacted by the source. */
  title: string;
  /** The finished lane whose branch is this pull request's head. */
  pipelineId: string;
  pipelineTitle: string;
  updatedAt: string | null;
  /** The lane completed on a spent review budget and its last fix was never
      re-reviewed (#2187 §3.5), so the seat reads that before it merges. */
  lastFixUnreviewed?: true;
  /** The merge runner stopped this lane's merge (#2187 §4.6), in its words. */
  mergeBlocked?: string;
  /** The lane finishes its task and the move to Done waits on this many other
      open pipelines on the task (#2187 §5.3). */
  taskWaits?: number;
}

/**
 * Why a check could not establish what this project's finished lanes left open.
 *
 * Machine tokens only, because the journal line carrying one is published:
 * `gh` could not be run or exited non-zero (`command-failed`), was killed at
 * its timeout (`timed-out`), answered with anything but a JSON array of rows
 * that can be attributed to a branch (`malformed-output`), or the lane records
 * the pull requests are correlated against could not be read
 * (`lanes-unreadable`).
 */
export type SeatTickPullRequestGap =
  | "timed-out"
  | "command-failed"
  | "malformed-output"
  | "lanes-unreadable";

/**
 * Why a check could not fully account for the seat's spawned children (#1465).
 *
 * One token per condition, because they call for different hands. Each is a
 * standing run like the pull-request source's: the gather keeps
 * {@link SeatTickProjectState.childrenGap} for it, and a run that outlives the
 * wake interval is put on the board once.
 *
 * - `registry-unreadable`: the registry read itself failed.
 * - `children-unindexed`: the registry backend has no indexed lineage
 *   projection (a JSON-mode registry), so children cannot be paged at all.
 * - `migration-pending` / `migration-blocked`: the SQLite accounting has not
 *   finished importing the legacy JSON row, or cannot — a blocked migration
 *   refuses every prepare, so nothing is woken until the legacy file is fixed.
 * - `discovery-incomplete`: an owner's lineage page or the seat file's
 *   revocations could not be read to the end this check.
 * - `ledger-gap`: a child's event ledger was replaced, torn, malformed or
 *   skipped a sequence; the outcomes read around it stand.
 * - `ledger-pending`: a child the running projection saw leave its running
 *   state whose ledger the poll queue has not reached yet, so its outcome is
 *   owed but not yet known.
 * - `child-departed`: a child the accounting tracks no longer projects under
 *   this seat and project.
 * - `child-unplaced`: a child the registry cannot place — no conversation
 *   record, or a turn it never observed with no host behind it.
 */
export type SeatTickChildrenGap =
  | "registry-unreadable"
  | "children-unindexed"
  | "migration-pending"
  | "migration-blocked"
  | "discovery-incomplete"
  | "ledger-gap"
  | "ledger-pending"
  | "child-departed"
  | "child-unplaced";

export const SEAT_TICK_CHILDREN_GAPS: readonly SeatTickChildrenGap[] = [
  "registry-unreadable",
  "children-unindexed",
  "migration-blocked",
  "migration-pending",
  "discovery-incomplete",
  "ledger-gap",
  "child-departed",
  "child-unplaced",
  "ledger-pending",
];

/**
 * One standalone child the seat spawned (#1465), projected from the durable
 * registry alone: the lineage edge, the launch receipt, the conversation's own
 * turn record and its host entries. No transcript is opened for it.
 *
 * `running` is a child with live host evidence — open work, and agenda enough
 * for the interval wake. `terminal` is a child whose outcome is the seat's to
 * harvest: it finished (`finished`) or its launch failed (`failed`). `unknown`
 * is a child the registry cannot place — no conversation record, or a turn it
 * never observed with no host behind it — and it is neither open work nor
 * harvestable: an unknown is kept unknown, never counted as completed.
 */
/**
 * Why the Viewer cannot read a spawned child's transcript (#1881).
 *
 * - `no-transcript`: the registry holds no transcript generation for it;
 * - `outside-roots`: the recorded path is outside every scanner root, as
 *   written and as it resolves on disk;
 * - `missing`: the path is inside a root and no file is there any more.
 */
export type SeatTickTranscriptGap = "no-transcript" | "outside-roots" | "missing";

export interface SeatTickChildInput {
  conversationId: string;
  /** Immutable completed-turn identity, independent of conversation reuse. */
  outcomeId?: string;
  /** Bounded, already redacted by the source. */
  title: string;
  status: "running" | "terminal" | "unknown";
  outcome: "finished" | "failed" | null;
  /** When the terminal outcome was recorded, for ordering the harvest oldest
      first and for the staleness test. Null while the child is not terminal.

      Its provenance is load-bearing (#1783): the child's own recorded terminal
      instant, or the last record of its transcript when the registry has none.
      NEVER the instant the registry last observed the turn or last rewrote the
      conversation — a rescan and a host-retirement sweep stamp hundreds of
      conversations with one instant, which is what made the #1749 age test a
      no-op against children whose work ended weeks earlier. */
  terminalAt: string | null;
  /** The instant of the last record of this child's transcript, from the same
      read that decided {@link SeatTickChildInput.transcript}, and present on
      every projection — running, terminal or unknown.

      It exists because {@link SeatTickChildInput.terminalAt} is null for a
      child the registry still records mid-turn (#1783 round two). A worker
      whose host died in August leaves a turn open for ever: the conversation
      row says `busy`, no terminal instant is ever written, and the age test
      read a null and excluded nothing — three such children, last written to
      on the 24th of August, reached a wake to a seat designated on the 18th of
      September. The transcript is appended to by the child and by nothing
      else, so this is the child's own clock whatever its turn record says, and
      it is what the age test falls back on. Absent only when the transcript
      could not be resolved, which is the case above it. */
  lastRecordAt?: string | null;
  /** Whether the Viewer can resolve this child's transcript at all (#1783):
      `unresolvable` is a path outside every scanner root, or one no longer on
      disk. Such a child can never be read or harvested by any seat, so it is
      never listed as harvestable and only counted. Absent is readable. */
  transcript?: "readable" | "unresolvable";
  /** Why an `unresolvable` transcript cannot be read (#1881), so the wake can
      name it per child instead of counting it. Absent on a readable one. */
  transcriptReason?: SeatTickTranscriptGap;
  /** Where a readable transcript lives and which engine wrote it (#1881). The
      pre-check never opens it; the controller reads the child's final message
      from its tail for a wake that is already going out. */
  transcriptPath?: string;
  engine?: string;
  /** When the seat's spawn of this child was recorded — the lineage edge's own
      instant, written once (#1881). The last fallback of the child's clock for
      a child with no terminal instant and no readable transcript, so its age
      against the designation can still be told. */
  spawnedAt?: string;
  /** The seat epoch whose landed wake last harvested an outcome of this child
      (#1749). An earlier epoch's harvest is what makes an outcome that predates
      this seat history rather than work, however the identity was re-minted:
      the conversation's result was consumed under a seat since retired. Absent
      until some wake has landed naming it. */
  harvestedEpoch?: number | null;
  /** The liveness plane's verdict for a running child's open turn, asked only
      when the registry says the turn is open. Null is no verdict, never a
      stall. */
  activity: SeatTickActivity | null;
  /** This seat launched the child through spawn_agent with its completion
      notices on (docs/design/spawn-completion-notice.md §6): each settled
      turn already reaches the seat as a message of its own, so the harvest
      does not report it a second time. */
  launcherNotice?: boolean;
}

/** A durable log line the Viewer already writes: a deploy outcome, the host
    retirement report, a seat whose own turn stopped progressing. */
export interface SeatTickSignalInput {
  /** A durable project obligation can supply work even on an empty board. */
  actionable?: boolean;
  /** Stable pressure crossing; free-space changes do not create a new warning. */
  episode?: string;
  id: string;
  label: string;
}

/** The knobs a deployment may turn. The wake interval is deliberately absent
    HERE: the default lives in `SEAT_TICK_WAKE_INTERVAL_MS` and the only thing
    that changes it is a project's own recorded settings (#1275), never an
    environment variable and never a per-deployment default. */
export interface SeatTickPolicy {
  checkIntervalMs: number;
  /**
   * What the tick asks the liveness plane to call stalled: forty minutes by
   * default, and the number that travels into the read rather than a second
   * threshold derived here.
   *
   * It measures SILENCE — the gap since the newest transcript record, tool
   * traffic included — and nothing else. Not how long a turn has been open: a
   * turn writing every thirty seconds never crosses it however long it runs.
   * And not "silence under an open turn" either, which is the reading that
   * looks obvious and is wrong — the liveness verdict crosses into `stalled`
   * on silence whether the transcript's turn is open or settled, so whether a
   * seat is stalled or merely quiet is decided by
   * {@link SeatTickActivity.turnState} beside it (#1262).
   */
  stallAfterMs: number;
  proposalIntervalMs: number;
  itemsPerWake: number;
  retryGuard: number;
  /** How long an assigned card nobody started stays an unstarted task before
      it becomes backlog the wake stops naming (#1262). */
  backlogAfterMs: number;
}

/**
 * What a wake changes about the row when it lands.
 *
 * Carried on the outstanding wake because a retained wake lands — or fails to —
 * after the check that raised it has ended, and the check that observes the
 * landing no longer holds the decision behind it. Committing the wake stamp
 * from anything else would credit the seat with a different message.
 */
export interface SeatTickWakeCommit {
  urgentLegatus?: { project: string; conversationId: string; senderEpoch?: number };
  responseBoundMs?: number;
  formPage?: SeatTickFormPage;
  /** Interval at preparation, used to preserve an outage across a delayed landing. */
  wakeIntervalMs?: number;
  catchUp?: SeatTickCatchUp;
  diskPressure?: { episode: string; version: string };
  /** Latest settlement timestamp carried by this delivered deploy agenda. */
  deployResumeThrough?: string;
  /** Versions of agenda items carried by this frozen delivery plan. */
  itemsShown?: string[];
  /** Prototype Telegram failure signals this plan carries, with their item
      versions, so the landing records exactly the ones the seat saw. */
  telegramFailuresShown?: { id: string; version: string }[];
  /** Stall episodes still active when this wake was decided. */
  activeStallTokens?: string[];
  /** Complete redacted bullets used to verify visibility in the frozen text. */
  itemLines?: { version: string; line: string }[];
  /** Each settlement credit is bound to the complete frozen bullet that earns it. */
  acknowledgmentLines?: { key: string; line: string }[];
  /** A proposal wake, which advances the 24-hour slot as well as the stamp. */
  proposal: boolean;
  reasons: SeatTickWakeReasonKind[];
  fingerprint: string;
  eventsThrough: number;
  /** Terminal children this wake names (#1465). A landing records them as
      harvested; a wake that never lands leaves them owed. */
  children: string[];
  /** The lane settlement keys this wake announces (#2081). Recorded by a
      landing and by nothing else, exactly as the harvested children are: an
      announcement the delivery layer never delivered told the seat nothing,
      and the lane stays announceable. */
  announcedLanes?: string[];
  /** The settled deployments this wake announces (#2063), recorded by a
      landing and by nothing else, so a deploy whose wake never arrived is
      offered again. */
  announcedMaintenance?: string[];
  announcedDeploys?: string[];
  /** The state tokens of every child line this wake carries (#1783 round two),
      recorded by a landing and by nothing else — a wake the layer never
      delivered showed the seat nothing, and must leave its children offerable
      exactly as #1465 requires of the harvest. */
  shownChildren?: string[];
  /** The revision of the monitor note this wake carries (#2030), or null when
      it carries none. Recorded by a landing and by nothing else, so the next
      wake shows the note again unless the seat actually received it. Absent
      on a plan written before this field existed, which records nothing. */
  noteShown?: string | null;
  /** The list of the operator's orders shown whole, by version and compaction (seatTickOrders.ts). */
  ordersShown?: string;
  /** Episode whose end-report request reached this seat. */
  autonomySummaryFor?: string;
  /** Revision of the autonomy rules shown in this seat epoch. */
  autonomyShown?: string;
  /** Revision of the Turbo overlay shown in this seat epoch. */
  turboShown?: string;
  /** The settled outcomes this wake announces, each under the key its report
      must carry (docs/design/orchestrator-reports.md §5.1). A landing records
      them as owed; a wake that never landed announced nothing. */
  reportsOwed?: { key: string; label: string }[];
  /** The report key and complete owed set named by this delivered wake. */
  reportRequest?: { key: string; outcomeKeys: string[] };
  /** The stall tokens of the stall lines this wake carries, recorded by a
      landing and by nothing else: a stall the per-wake bound cut was never
      reported. Absent on a plan written before this field, which records none. */
  reportedStalls?: string[];
}

export interface SeatTickCatchUp {
  key: string;
  from: string;
  through: string;
  covers: string[];
  pending?: boolean;
  after?: string;
}

/**
 * A wake the delivery layer accepted and has NOT landed, retained durably
 * against the conversation it was addressed to.
 *
 * It is remembered because the retention outlives the check that made it, and
 * both questions the tick can still ask about it are asked of whichever layer
 * is holding it:
 *
 * - **Did it land?** Only the holder knows. Until it answers, no stamp moves
 *   and no lifecycle event is acknowledged.
 * - **Can it be taken back?** The seat can rotate while the payload waits, and
 *   a payload that then flushes reaches a predecessor that no longer holds the
 *   project — the exact failure this mechanism exists to end.
 *
 * {@link operationId} is what makes both questions answerable of the right
 * layer: a send the runtime host queued is the runtime host's, and marking the
 * Viewer's mirror of it does not stop the host's drain from delivering it.
 */
export interface SeatTickOutstandingWake {
  clientMessageId: string;
  conversationId: string;
  seatEpoch: number;
  /** The runtime host operation holding this wake, when the runtime took it.
      Null when the retention is the Viewer registry's own reservation — an
      account migration hold, or a legacy send that never reached a host. */
  operationId: string | null;
  commit: SeatTickWakeCommit;
  /** Exact prepared payload, persisted before transport. */
  text?: string;
  /** When the attempt was prepared, or first observed outstanding by a check
      that found no instant on it (#1465). The attention bound is measured from
      here: an attempt still unresolved one wake interval later is put on the
      board. It ends nothing — an unresolved attempt keeps its identity. */
  preparedAt?: string;
  /** Complete host ledger prefix observed before this wake was admitted. */
  responseStart?: import("./seatWakeResponse").WakeResponseStart;
  /** The attention timestamp was synthesized from first observation. */
  preparationTimeUnknown?: true;
  /** The reservation guard rechecks this token. Expired callers are revoked
      before destination reconciliation. Legacy calls keep their frozen key
      and payload during idempotent recovery. */
  dispatch?: { token: string; state: "active" | "refused" | "returned"; deadlineAt?: string; reason?: string; legacy?: boolean; uncertain?: boolean };
  /** Recovery progress survives a Viewer restart even while send admission is closed. */
  recovery?: {
    checkedAt: string;
    lastAttemptAt: string | null;
    nextRetryAt: string;
    deadlineAt: string;
    reason: string;
  };
}

/**
 * A prepared attempt the project's seat has outlived (#1594).
 *
 * The fence an outstanding attempt puts on the next wake exists so that two
 * wakes are never in flight to ONE seat. Once the project's seat has been
 * superseded — a different conversation, at a strictly higher epoch — that
 * reason is spent: the kept attempt is addressed to a conversation that is no
 * longer the seat, and two wakes to two different seats are not a duplicate.
 * Before this existed, an attempt whose holder could never answer better than
 * `uncertain` withheld every later wake for the project for as long as the row
 * lived, which is a tick that has silently stopped.
 *
 * So the obligation is moved rather than ended. Everything that made it an
 * obligation travels with it — its key, its payload, its landing plan, its
 * dispatch record — and every check still asks its holder what became of it,
 * still tries to take it back while the holder has it, and still carries the
 * wait on the board. Two things it can no longer do: fence the successor's
 * wake, and credit anything. A landing observed here landed on a seat the
 * project has replaced, so no stamp moves, no cursor moves and no child is
 * acknowledged on it — every obligation it named is still owed, and the
 * successor's own wake is what carries it.
 */
export interface SeatTickRetiredWake {
  /** The attempt exactly as the row held it, key and payload unchanged. */
  wake: SeatTickOutstandingWake;
  /** When the check that retired it moved it here. */
  retiredAt: string;
  /** The seat whose existence is the proof, for a supersession; null for an
      age retirement, where the seat never moved and the evidence is the clock
      (#1746). Recorded because "the fence was released" is a claim, and this
      is the evidence behind it. */
  supersededBy: { conversationId: string; seatEpoch: number } | null;
  /** Why the attempt stopped fencing. Absent on every row written before
      #1746, and absent means `seat-superseded`: retirement had no other
      reason then. */
  reason?: SeatTickRetirementReason;
}

/**
 * Why an attempt was retired (#1746).
 *
 * - `seat-superseded` is #1594's reason: the conversation the attempt was
 *   addressed to no longer holds the seat, so the payload cannot reach the
 *   seat the tick is about to wake.
 * - `unresolved-age` is this issue's: the attempt has been fenced for its
 *   whole age bound and its holder has proved nothing either way. It is
 *   retired as unresolved rather than ended — never re-sent, crediting
 *   nothing — and the obligations it named are re-derived by the next check.
 */
export type SeatTickRetirementReason = "seat-superseded" | "unresolved-age";

/** Retired attempts one project's row may carry (#1594). A project that
    rotates or ages past the bound evicts the oldest entry whose own bound is
    spent to make room (#1746): that entry credits nothing whatever becomes of
    it and fences nothing, its retirement is in the journal, and keeping it
    would mean refusing to retire — which is the permanent fence this bound was
    quietly re-creating. */
export const SEAT_TICK_RETIRED_WAKE_LIMIT = 20;

/** State tokens one project's row remembers having shown its seat (#1783
    round two). A wake carries at most {@link SeatTickPolicy.itemsPerWake}
    children and up to two tokens each, so this is several wakes' worth; past
    it the oldest token is evicted and that child may be offered once more,
    which is the failure mode this bound is chosen to have. */
export const SEAT_TICK_CHILDREN_SHOWN_LIMIT = 64;

/** Settled deployment history has its own bounded announcement window. Lane
    announcements instead live for the lane's entire eligibility window. */
export const SEAT_TICK_ANNOUNCED_MAINTENANCE_LIMIT = 64;
export const SEAT_TICK_ANNOUNCED_DEPLOYS_LIMIT = 64;

/** Stall tokens one project's row remembers having reported to its seat. A
    token evicted past the bound puts a reported stall back ahead of the
    unstarted tasks once, which is a repeated line and no lost obligation. */
export const SEAT_TICK_REPORTED_STALLS_LIMIT = 64;

/**
 * A settled outcome the report log has not received yet
 * (docs/design/orchestrator-reports.md §5.1): a deploy the seat started, or a
 * lane of the seat's that completed, failed or parked, announced by a wake
 * that reached the seat. Kept, under the key its report must carry, until a
 * manager report with that key, naming it in `covers`, or filed with
 * `coversOwed` after this wake reached the seat, is in the log.
 */
export interface SeatTickReportOwed {
  key: string;
  /** How the wake names it: "deploy 1c41d361 succeeded". */
  label: string;
  /** When the wake that announced it reached the seat. */
  receivedAt: string;
  /** Request keys on delivered wakes that included this outcome. */
  requestedBy?: string[];
}

/** Outcome keys discharged from a delivered wake, retained so later agenda
    changes cannot turn the same parked outcome back into new report debt. */
export type SeatTickReportAcknowledged = SeatTickReportOwed;

/** Owed outcomes one project's row keeps; past it the oldest are dropped and
    counted (§5.1). */
export const SEAT_TICK_REPORTS_OWED_LIMIT = 64;

/**
 * What the report log says, read once per check (§5.1). Absent on a check
 * whose sources cannot read it, which records nothing, exactly as with bridge
 * reports off.
 */
export interface SeatTickReportsInput {
  /** The project's Bridge reports setting. Off: nothing is recorded and no
      report line is written. */
  bridgeReports: boolean;
  /** The operator's interface language, or null until a client reported it. */
  operatorLocale: "en" | "uk" | null;
  /** `at` of the newest manager report of the project. */
  lastReportAt: string | null;
  /** Project-scoped ids of manager reports filed under their own keys. */
  reportedIds: readonly string[];
  /** Project-scoped ids explicitly named by manager reports' `covers` field. */
  coveredIds?: readonly string[];
  /** Report ids retained after their full rows were retired. */
  reservedIds?: readonly string[];
  /** IDs of every current project report row, including worker-authored rows;
      these reserve keys without providing settlement evidence. */
  occupiedIds?: readonly string[];
  /** Outcome keys settled by an earlier check and retained in project state. */
  acknowledgedOutcomeKeys?: readonly string[];
  /** The ids a report filed under `key` may carry: scoped by the project, and
      by every older key of the project a manager report was filed under. */
  reportIdsFor: (key: string) => readonly string[];
  /** The newest `coversOwedAt` among the project's manager reports. */
  latestCoversOwedAt: string | null;
}

/** Telegram failure signals a landed wake showed; bounded, newest last. */
export const SEAT_TICK_TELEGRAM_FAILURES_SHOWN_LIMIT = 500;

/** A prototype Telegram failure signal a landed wake carried, and its recipient. */
export interface SeatTickTelegramFailureShown {
  id: string;
  conversationId: string | null;
  seatEpoch: number | null;
}

/** Project tick state; SQLite accounting owns persistence and legacy migration. */
export const SEAT_QUOTA_WAIT_REASONS = ["no-candidate", "turn", "pending", "admission", "custody", "evidence", "capacity"] as const;
export type SeatQuotaWaitReason = typeof SEAT_QUOTA_WAIT_REASONS[number];

/** The provider refused the seat's own account, so its wakes are held. */
export interface SeatProviderRefusal {
  cause: "limit" | "sign-in";
  conversationId: string;
  /** The refused request; stable across checks and restarts. */
  episode: string;
  engine: "claude" | "codex";
  accountId: string;
  refusedAt: number;
  /** Unix seconds, when the provider or a reading named one. */
  resetsAt: number | null;
}

/** What quota recovery saw of the seat in one check: the refusal that holds its
 * wakes, or how its latest turn ended (`answeredAt` is null unless the account
 * answered it). */
export type SeatWakeEvidence =
  | { kind: "refused"; refusal: SeatProviderRefusal }
  | { kind: "turn"; conversationId: string; accountId: string; answeredAt: number | null };

/**
 * One stretch of checks in which a refusal held a seat's wakes, and who has
 * been told about its current phase (`seatWakeStop.ts`).
 */
export interface SeatWakeStop extends SeatProviderRefusal {
  phase: "stopped" | "resumed";
  phaseAt: string;
  operatorTold: boolean;
  legatusTold: boolean;
}

export interface SeatTickProjectState {
  wakeResponse?: import("./seatWakeResponse").SeatWakeResponse;
  formPageAfter?: string;
  /** Last delivered deployment wake's cutoff for draining its pause instructions. */
  deployResumeThrough?: string;
  /** First identity-checked gone-host observation; cleared by a landed wake. */
  unreachableSince?: string | null;
  /** Last confirmed wake bounding the backlog held for that host loss. */
  unreachableBacklogSince?: string | null;
  hostRecovery?: import("./seatHostRecovery").SeatHostRecovery;
  hostRecoveryAlarm?: import("./seatHostRecovery").SeatHostRecoveryAlarm;
  autoRotation?: import("./seatAutoRotation").SeatAutoRotationState;
  authIncident?: SeatAuthIncident;
  /** Recovered credential scopes still owe their original operator notice. */
  authNoticesOwed?: SeatAuthIncident[];
  /** Proven pre-send refusals retry independently of credential recovery. */
  authTelegramOwed?: SeatAuthTelegramNotice[];
  /** Refused board writes survive recovery without keeping the seat parked. */
  authCardsOwed?: SeatAuthCardNotice[];
  /** Last failed turn cleared by a re-login; it cannot reopen on stale evidence. */
  authRecoveredThrough?: number;
  /** Latest readable credential observation, scoped to this seat activation. */
  authCredentialObserved?: SeatAuthCredentialBaseline;
  diskPressureShown?: string;
  /** Latest delivered versions, bounded to 2000 recent agenda items. */
  itemsShown?: string[];
  /** Prototype Telegram failure signals a landed wake showed, and to which
      seat. Kept across rotation, so a successor is not woken for them again. */
  telegramFailuresShown?: SeatTickTelegramFailureShown[];
  /** Problem versions whose delivered credit awaits the asynchronous memory read. */
  memoryProblemCreditOwed?: { shown: string[]; recipient: { conversationId: string; seatEpoch: number } | null };
  accounting?: { filename: string; revision: number; gap: string | null };
  seatEpoch: number | null;
  lastCheckAt: string | null;
  /** Last finished lane examined for local ancestry, persisted across checks. */
  localFinishedLaneCursor?: string | null;
  wakeDecidedSince?: string | null;
  /** The standing quota card still needs a confirmed close. */
  quotaAlarmPending?: boolean;
  quotaAlarm?: { seatEpoch: number; reason: SeatQuotaWaitReason };
  /** The provider refusal holding this project's wakes, and who knows. */
  wakeStop?: SeatWakeStop;
  /** The same for a failed sign-in; the operator has its own notice for it. */
  authWakeStop?: SeatWakeStop;
  /** A check-error notice may still be open, including a refused close. */
  checkErrorAlarmPending?: boolean;
  /** Whether the current consecutive-error episode has been observed by the watchdog. */
  checkErrorAlarmEpisodeActive?: boolean;
  /** Durable identity of the current check-failure episode, retained after recovery. */
  checkErrorAlarmVersion?: number;
  catchUpProgress?: Omit<SeatTickCatchUp, "pending"> | null;
  lastWakeAt: string | null;
  /** Task-page cadence. Legacy rows use lastWakeAt until the next landing. */
  lastTaskWakeAt?: string;
  lastWakeReasons: SeatTickWakeReasonKind[];
  /** Consecutive wakes carrying this reason that changed nothing. */
  wakesWithoutChange: Partial<Record<SeatTickWakeReasonKind, number>>;
  quietSince: string | null;
  idleSince: string | null;
  lastProposalAt: string | null;
  /** Lane ids observed stalled at the previous check — the whole memory behind
      "persisted across two consecutive checks". */
  stalledSeen: string[];
  /** Board and pipeline movement digest at the last delivered wake. Equal
      fingerprints across two wakes is what "the wake changed nothing" means,
      so the digest has to cover every field a wake reason is decided from —
      otherwise a guard keyed on it outlives its own condition (#1262). */
  lastWakeFingerprint: string | null;
  /**
   * Lifecycle journal seq the seat has actually been told about, or that this
   * check established nothing is owed on.
   *
   * A wake is what advances it past anything a seat still has to act on.
   * Acknowledging THAT at read time is how a lane event gets lost across a
   * rotation or a refused send: the cursor moves, the message never arrives,
   * and nothing offers the event again.
   *
   * The other half is #1285. Everything in front of the first event that is
   * still owed — routine progress, and terminal events belonging to lanes that
   * have themselves finished — is history a single look discharges, so a check
   * seals the cursor past it with no wake at all. Without that, a cursor that
   * fell behind drained at `itemsPerWake` per hourly wake: a burst of fifty
   * historical events became a ten-hour tail of resumed hosts and paid turns,
   * and the seat could not tell it from real work without reading every item.
   * The seal never crosses a live event, so nothing that is owed is discharged
   * by it.
   *
   * Null means the tick has never established where the journal stood for this
   * project, which is not the same as zero. Zero is a real cursor with the
   * whole journal ahead of it, and a first check that read it that way handed
   * the seat four days of settled work as its instruction for the turn
   * (#1262). The first check seals it to the journal head instead — a first
   * run has no backlog to catch up on — and every later check pages from it.
   */
  eventsThrough: number | null;
  /** The last wake the layer accepted without landing, and the seat it was
      addressed to. Survives a rotation precisely so the successor's first check
      can revoke what is still waiting for the predecessor. */
  outstandingWake: SeatTickOutstandingWake | null;
  /** Attempts a superseded seat left behind (#1594). They fence nothing and
      credit nothing; they are still asked after, still taken back where that
      is still possible, and still carried on the board. */
  retiredWakes: SeatTickRetiredWake[];
  /** The retired attempt asked about last, by client message id. The next check
      starts behind it, so a slow answer never holds up the others. */
  retiredWakeCursor?: string;
  /**
   * The last attempt a check released as proven never executed (#1672), or
   * null. Its key is bound in the runtime journal to the operation the journal
   * refused, and the delivery layer re-arms it under that same operation, so
   * a wake raised again under the same key can only replay the refusal — once
   * per check, for ever. The wake raised in its place therefore carries this
   * key folded into its own identity, which is a new key to the journal and a
   * new reservation to the record. Cleared by the landing that ends it; a
   * wake that never lands keeps replaying under the new key, as any unlanded
   * wake does.
   */
  releasedWake: { clientMessageId: string; releasedAt: string } | null;
  /** The pull-request source's unbroken run of failures (#1298), or null while
      it is answering. Cleared by an answer and by nothing else. */
  pullRequestGap: SeatTickSourceGap | null;
  /** The children source's unbroken run of failures (#1465), kept exactly as
      {@link SeatTickProjectState.pullRequestGap} is: cleared by a check that
      accounted for every child, and by nothing else. */
  childrenGap: SeatTickSourceGap | null;
  /** Legacy conversation-only acknowledgment evidence. The v3 store imports
      it into separate rows and keeps this transient compatibility field empty. */
  harvestedChildren: string[];
  /**
   * The state each child was in when a landed wake last showed it to this seat
   * (#1783 round two), one token per child and at most
   * {@link SEAT_TICK_CHILDREN_SHOWN_LIMIT} of them.
   *
   * It is the third clause of the one eligibility test both child paths share,
   * and the stall path is why it is kept at all. A harvest line discharges
   * itself: the landing acknowledges the owed outcomes behind it, and the
   * gather stops offering them. A stalled child has nothing to acknowledge — a
   * host that died over an open turn leaves that turn open for ever — so before
   * this, every wake for as long as the record stood carried the same dead
   * child again.
   *
   * It is THIS seat's, and the epoch is around the record rather than inside
   * its tokens: `seatTickStateForEpoch` keeps only the fields that are the
   * project's rather than the seat's, so a check that observes a rotation reads
   * this one empty, and the stall memory beside it empty too — the successor
   * re-observes the stall on its first check and is told on its second, the way
   * its predecessor was. Carried across a rotation instead, this record would
   * silence precisely the child it exists for: a dead host over an open turn
   * writes no further record, so the token never changes and a successor
   * answered "unchanged" would never be told at all.
   */
  childrenShown: string[];
  /**
   * Lane settlement keys a delivered wake announced (#2081). Decision keys
   * include the stage and attempt. A newer decision landing replaces the
   * earlier decision token for that lane.
   * Kept while the lane remains eligible, even when more than 64 settle.
   *
   * Legacy bare lane ids mean provisioning only. Unversioned decision keys
   * do not identify a particular attempt. A completed lane's automatic
   * closedAt is not evidence that its creator heard it completed.
   */
  announcedLanes: string[];
  /**
   * Settled deployments of the seat's a delivered wake has already announced
   * (#2063), newest last, bounded to {@link SEAT_TICK_ANNOUNCED_DEPLOYS_LIMIT}.
   * A settled deployment stays settled for ever, so this is the only discharge
   * its reason has: announced once, it is never offered again. Absent reads as
   * empty.
   */
  announcedMaintenance?: string[];
  announcedDeploys?: string[];
  /**
   * The revision of the monitor note the last landed wake carried to THIS
   * seat (#2030), or null/absent when none did. A wake whose note has this
   * revision says "unchanged" in one line instead of repeating the note. It is
   * the seat's, like {@link childrenShown}: a rotation reads it empty, so a
   * successor's first wake shows the note it never received.
   */
  noteShown?: string | null;
  /** The list of the operator's orders shown whole, by version and compaction (seatTickOrders.ts). */
  ordersShown?: string;
  /** Episode whose end-report request reached this seat. */
  autonomySummaryFor?: string;
  /** Revision of the autonomy rules shown in this seat epoch. */
  autonomyShown?: string;
  /** Revision of the Turbo overlay shown in this seat epoch. */
  turboShown?: string;
  /**
   * The stall tokens a landed wake showed THIS seat, newest last, bounded to
   * {@link SEAT_TICK_REPORTED_STALLS_LIMIT}. A persisted stall whose token is
   * here was reported and has not moved since, so it gives its place in the
   * item window to every unstarted task. A stall nobody reported keeps its
   * place. Absent reads as empty, and a rotation reads it empty too, like
   * {@link childrenShown}: a successor was told of no stall.
   */
  reportedStalls?: string[];
  /** The project's unbroken run of attempts released on the same permanent
      refusal, or null/absent when there is none. See
      {@link SeatTickRefusalRun}. */
  refusals?: SeatTickRefusalRun | null;
  /** Settled outcomes a landed wake announced that the report log has not
      received yet (§5.1). The project's, so a successor inherits them. */
  reportsOwed?: SeatTickReportOwed[];
  /** Bounded keys already discharged, preventing the same parked outcome
      from returning when its agenda presentation changes. */
  reportsAcknowledged?: string[];
  /** Owed outcomes dropped past the bound, which the wake states. */
  reportsOwedDropped?: number;
  /** The newest manager report this tick has observed, and the material
      fingerprint the digest compares against (§5.1). */
  reportSeenAt?: string | null;
  reportFingerprint?: string | null;
  /** The digest fingerprint of the previous check (legacy rows: board hash). */
  checkFingerprint?: string | null;
}

/**
 * Consecutive attempts the delivery layer refused for one reason waiting cannot
 * change. Each such attempt is released at once under its own key; after
 * `SEAT_TICK_REFUSAL_CIRCUIT` of them the tick stops preparing wakes for the
 * project. The run stands only while everything it was counted against still
 * holds — the seat epoch, the last landed wake and the project's tick settings
 * record — so a landing, a rotation or an operator settings write ends it
 * without anyone clearing it. Nothing else does: an attempt between two
 * permanent refusals that met a retryable refusal and retired on its age
 * bound leaves the count where it was. That is deliberate and the safe
 * direction — it only ever holds a seat that has refused this many times for
 * a reason waiting cannot change.
 */
export interface SeatTickRefusalRun {
  reason: string;
  count: number;
  /** The delivery layer's own words for the newest refusal, redacted. */
  detail: string;
  /** The newest refused attempt: its key and when it was prepared. */
  clientMessageId: string;
  preparedAt: string;
  refusedAt: string;
  seatEpoch: number;
  lastWakeAt: string | null;
  settingsUpdatedAt: string | null;
}

/** Compact facts from the board's ownership projection, independent of detail. */
export interface SeatTickSeatOwnedLane {
  id: string;
  title: string;
  reason: string;
  sinceMs: number | null;
}

/** One wait routed to the seat: the conversation or lane that asked, the
    exact wait, and one bounded line with the question and the answer path. */
export interface SeatTickWorkerAskInput {
  /** The route key: changes whenever the wait does. */
  key: string;
  /** The conversation id (or transcript path), lane id or task id. */
  id: string;
  label: string;
  /** Waiting tasks carried by this task or lane line. */
  waitingTaskIds?: readonly string[];
  /** Original wait time, used for oldest-first detail selection. */
  sinceMs?: number | null;
  /** The board's seat-owned lane, also carried when its detail was shown. */
  seatOwnedLane?: SeatTickSeatOwnedLane;
}

export interface SeatTickCheckInput {
  seatAgenda?: readonly import("./seatAgenda").SeatAgendaEntry[];
  /** Process-local fence attached by the owning seat sweep. */
  sweepIsCurrent?: () => boolean;
  releaseAlerts?: { kind: "release-settled" | "release-blocked"; id: string; label: string }[];
  project: string;
  workers?: { limit: number; source: string; machine: number; running: number };
  /** RAM, swap and the tmpfs /tmp, with the last stray temp sweep: one line, every wake. */
  machine?: string;
  now: number;
  seat: SeatTickSeatInput | null;
  /** Read only while {@link seat} is null: whether an orchestrator ever held
      the project (#2170). False for a project whose seat was never designated,
      which raises no «no active seat» card. Absent reads as true. */
  seatEverHeld?: boolean;
  pipelines: readonly SeatTickPipelineInput[];
  tasks: readonly SeatTickTaskInput[];
  overdueTasks?: readonly SeatTickTaskInput[];
  /** The waits «Waiting for you» routes to this project's seat first
      (docs/design/attention-auto-resolve.md), each with the line that says
      what was asked and how to answer it. Absent reads as none. */
  workerAsks?: readonly SeatTickWorkerAskInput[];
  pauseWaitingTasks?: SeatTickAgendaInput["pauseWaitingTasks"];
  /** False when the source failed or was skipped. Omitted sources read as
      empty; an unreadable source cannot prove a catch-up agenda complete. */
  workerAsksObserved?: boolean;
  decisionForms?: SeatTickAgendaInput["forms"];
  instructionReview?: string;
  /** Events after {@link SeatTickProjectState.eventsThrough}, oldest first. */
  events: readonly SeatTickEventInput[];
  /** Pull requests that finished lanes left open (#1289). Empty whenever the
      project has no finished lane, no repository to ask, or the check could
      not raise a wake at all — all of which are answers. A read that FAILED is
      not one of them; it arrives below. */
  pullRequests: readonly SeatTickPullRequestInput[];
  /**
   * Set when the list above could not be established.
   *
   * A check that cannot see what its finished lanes left open has not shown
   * that nothing is owed, so it may not go quiet: with nothing else owed the
   * check ends as an `error` the controller journals and retries, and no stamp
   * moves. A `gh` outage cannot buy the very silence it would otherwise be
   * mistaken for.
   *
   * What it does NOT do is withdraw the rest of the decision (#1298). Only the
   * reasons that rest on this evidence are withheld — the pull-request list
   * above is empty because it could not be read, so no `unmerged-pr` reason is
   * composed from it. A parked lane, a lane event and an unstarted card have
   * nothing to do with GitHub, and a wake carrying one of those goes out with
   * a {@link SeatTickEvidenceGap} naming what was unreadable.
   */
  pullRequestsUnavailable: SeatTickPullRequestGap | null;
  /** True only when this check actually verified the PR set. Gated reads keep
      their prior digest evidence without claiming the set is empty. */
  pullRequestsObserved?: boolean;
  /** Ephemeral eligibility key for this check's PR observation. Lane movement
      refreshes the local agenda while the PR observation keeps its captured associations. */
  pullRequestEvidenceKey?: string;
  signals: readonly SeatTickSignalInput[];
  /** Lanes the seat itself launched whose stage has settled (#1749). Empty for
      a seat that launched nothing and for lanes some other hand created: the
      obligation is the seat's own, and it is the one the tick was blind to. */
  ownLanes: readonly SeatTickOwnLaneInput[];
  /** Deployments the seat started that settled and were not announced yet
      (#2063). Absent reads as none. */
  settledMaintenance?: readonly MaintenanceRun[];
  settledDeploys?: readonly SeatTickDeployInput[];
  /** A deploy-only check carries an unannounced settlement deadline, so its
      delivery must not inherit an unrelated recent wake's quiet period. */
  deploySettlementWakeDue?: boolean;
  /** The seat's own standalone children (#1465), bounded and project-scoped,
      with already-harvested terminal ones removed. Empty when the seat spawned
      nothing, and empty when the registry could not be read — the field below
      says which. */
  children: readonly SeatTickChildInput[];
  /** Set when the children could not be fully accounted for. Read exactly like
      {@link SeatTickCheckInput.pullRequestsUnavailable}: the reasons resting on
      it are withheld, every other reason still wakes, and with nothing else
      owed the check ends `error` rather than quiet. The token names which
      condition stands (#1465); when several do, the most severe is carried. */
  childrenUnavailable: SeatTickChildrenGap | null;
  /** Set while catching up when this check did not reach every owed child
      outcome. The wake names it and still goes out. */
  childrenCatchUpPending?: boolean;
  /**
   * Digest of everything a wake could change, in two parts separated by a dot:
   * the evidence every check reads, then the pull-request evidence.
   *
   * Two parts because one of them can be missing (#1298). A single digest over
   * whatever happened to be readable makes an unreadable source look exactly
   * like a merged pull request — the rows are gone either way — and the retry
   * guard reads "the board moved" off that and resets. A source that failed
   * every other check would then hand every reason an unbounded wake, which is
   * the guard being walked around by the very gap that was supposed to cost
   * nothing. So the second part reads `unread` when the source could not be
   * read, and {@link seatTickBoardMoved} is the only thing that interprets it.
   */
  changeFingerprint: string;
  /** Material board and pull-request changes for digest accounting. Versioned
      separately from the retry guard, which also observes task timestamps.
      Absent on legacy inputs: retain their board-half comparison. */
  digestFingerprint?: string;
  state: SeatTickProjectState;
  policy: SeatTickPolicy;
  /** This project's own tick settings, with their expiry already applied
      (#1275). A project nobody has configured reads the defaults, which are
      exactly the behaviour that shipped before the settings existed. */
  settings: EffectiveSeatTickSettings;
  /** The report log and the asks (docs/design/orchestrator-reports.md §5.1).
      Absent reads as bridge reports off. */
  reports?: SeatTickReportsInput;
}

/** A card the check owes the board, identified by its `monitor-ref:` value so a
    second check re-finds it instead of minting a twin. */
export interface SeatTickCard {
  ref: string;
  kind: "no-seat" | "retry-guard" | "tick-settings" | "source-unreadable" | "wake-unresolved" | "check-errors" | "mcp-unavailable" | "auth-failed" | "auto-rotation" | "host-recovery" | "disk-pressure" | "memory-pressure";
  detail: string;
  /** Update a disk warning with the cleaner's durable completion report. */
  cleanupReport?: boolean;
  /**
   * Whether the condition still holds.
   *
   * `open` is the default and the only thing every kind but `tick-settings`
   * ever says: they describe something that happened, and an operator closes
   * the card. A source that cannot be read (#1298) is one of those — it is
   * raised once per outage and stays until someone has seen it, because an
   * outage that healed itself is still an outage the operator was blind to.
   * Tick settings are a STANDING state rather than an event (#1275) — a project
   * whose tick is off or slowed carries the card while that is true — so the
   * check that reads the settings back at their default resolves the card
   * instead of leaving the board claiming a quiet tick that is ticking again.
   */
  state?: "open" | "resolved";
  /** What the card is describing, for its body. Present only on
      `tick-settings`, and stamped with when the SETTING was recorded rather
      than when the check ran, so a card that has not changed is not rewritten
      on every check. */
  settings?: Pick<EffectiveSeatTickSettings, "enabled" | "wakeIntervalMs" | "reason" | "until" | "setBy" | "updatedAt">;
  /**
   * What distinguishes this OCCURRENCE of the condition from the last one, for
   * the create receipt (#1298).
   *
   * The `ref` is the condition and is deliberately stable, because it is what
   * re-finds a standing card instead of minting a twin. That made every outage
   * of one source share a create id: once the first card was completed, the
   * second outage replayed the first one's receipt, created nothing, and left a
   * board that says the source is fine. A per-occurrence component — the
   * outage's own start instant — makes the next outage its own card while the
   * `ref` still collapses the checks within one.
   *
   * Absent means the condition is its own occurrence: a project has one seat,
   * one tick-settings state, and one guard per reason kind.
   */
  instance?: string;
  /** The attempt a `wake-unresolved` card describes now. The card is one per
      project, so this is what tells a newer attempt from the one it already
      names, and what the card's attempt count moves on. */
  attempt?: string;
  /** The agent-facing account of an `auto-rotation` card (conversation ids,
      token counts, the engine's error). It goes to the task's collapsed
      `details` with the card's `monitor-ref:` line, so the card itself reads
      as `detail` alone. */
  record?: string;
}

export interface SeatTickDecision {
  verdict: SeatTickVerdict;
  /** The row to persist for this check, whatever the delivery does next. */
  state: SeatTickProjectState;
  cards: SeatTickCard[];
  /**
   * The source-gap row to persist INSTEAD, once the operator report in
   * {@link SeatTickDecision.cards} is a fact rather than an intention (#1298).
   *
   * `reported` is the tick's memory of having told the operator, and it is the
   * whole reason the outage is raised once. Writing it beside a decision made
   * it a memory of having INTENDED to: the controller catches a failed card
   * write, the row still said reported, and the report the state exists to
   * guarantee was suppressed for the rest of the outage. So it travels apart
   * from {@link SeatTickDecision.state} and is written only after the card
   * reached the board — a check whose write fails leaves the row unreported and
   * the next check raises the same card again.
   */
  reportedSourceGap?: SeatTickSourceGap | null;
  /** The same row for the children source (#1465), written by the controller
      once its card is on the board. */
  reportedChildrenGap?: SeatTickSourceGap | null;
}

/** What one check recorded. Five kinds are journal-only: `refused` is a sweep
    or a second clock refused for want of authority, and the other four are
    what became of a retained wake — it was taken back from a seat that had
    already been replaced (`revoked`), the layer holding it delivered it after
    all (`landed`), that layer settled it having PROVED it never delivered it
    (`dropped`), or it ended the send without proving arrival either way
    (`uncertain`, #1465): the attempt is kept under its original key, nothing
    it carried is acknowledged, no wake replaces it, and the board carries the
    wait. `retired` is the sixth (#1594): the seat the attempt was addressed to
    has been superseded, so the attempt stops fencing the successor's wake and
    goes on being reconciled as an obligation of the seat that is gone. */
export type SeatTickVerdictKind =
  | SeatTickVerdict["kind"]
  /** A check that threw outright, which the decision never gets to see. The
      decision has its own `error` above, for a check that ran and could not
      establish what is owed; both are read the same way off the journal. */
  | "error"
  | "refused"
  | "revoked"
  | "landed"
  | "dropped"
  | "uncertain"
  | "retired";

/**
 * One audited check. Like {@link MonitorRunRecord} it carries no transcript
 * text, no filesystem path and no account identity — counts, kinds and machine
 * ids only, so the journal can be read, pasted and published as it stands.
 */
export interface SeatTickRunRecord {
  schemaVersion: 1;
  timing?: import("./seatTickTiming").SeatTickTiming;
  at: string;
  project: string;
  seatEpoch: number | null;
  verdict: SeatTickVerdictKind;
  reasons: SeatTickWakeReasonKind[];
  /** Items carried in the wake, and items the per-wake bound held back. */
  items: number;
  deferred: number;
  /** Lifecycle journal seq the seat has been told about after this check. */
  eventsThrough: number;
  delivery: { clientMessageId: string; outcome: string } | null;
  detail: string | null;
}

export function emptySeatTickState(): SeatTickProjectState {
  return {
    seatEpoch: null,
    lastCheckAt: null,
    lastWakeAt: null,
    lastWakeReasons: [],
    wakesWithoutChange: {},
    quietSince: null,
    idleSince: null,
    lastProposalAt: null,
    stalledSeen: [],
    lastWakeFingerprint: null,
    eventsThrough: null,
    outstandingWake: null,
    retiredWakes: [],
    releasedWake: null,
    pullRequestGap: null,
    childrenGap: null,
    harvestedChildren: [],
    childrenShown: [],
    announcedLanes: [],
  };
}
