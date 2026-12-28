import { fileAgentActivity, type AgentActivity } from "@/lib/lifecycle/agentActivity";
import type { TFunction } from "@/lib/i18n";
import { accountIdFromPath } from "@/lib/accounts/badge";
import { activeCardMigration } from "@/lib/accounts/migration";
import { laneRouteNow } from "@/lib/attention/routeTypes";
import { pipelineHiddenFromBoard } from "@/lib/pipelines/laneMovement";
import { pipelineReviewSummary, type PipelineReviewSummary } from "@/lib/pipelines/failEdgeBudget";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";
import { cleanTitle } from "@/lib/title";
import type { FileEntry } from "@/lib/types";

export { pipelineHiddenFromBoard } from "@/lib/pipelines/laneMovement";

import { attentionReason, buildAttentionQueue, heldStuckDelivery, reasonAsksOperator, stalledAttention, type ConversationReason } from "../attention";
import { pipelineNeedsYou } from "../pipelines/pipelineBlockModel";
import { isAuxTask, isChildConversation, isConversation, isSubagent, projectKey } from "../projectModel";
import { formatResetClock } from "../rateLimit";
import { clockDuration, hostGoneWorkExpired, turnIsRunning, turnLeftOpen } from "../turnDuration";
import { fmtAgeWith } from "../utils";
import { workingSince } from "../workingSince";

/*
 * What the phone's board shows, as one pure projection (issue #1439, lane 2;
 * docs/design/mobile-v2/README.md §4.1, §4.2).
 *
 * The board is the desktop switchboard's triage grouping — Needs you, Working,
 * Recent — with the orchestrator seat first, the pipelines summary above
 * Working while any pipeline is active, and Recent capped at three rows. A
 * conversation's state is computed ONCE here, by the design's precedence
 *
 *     killed > waiting > stalled > limit > held > working > returned > done
 *
 * (offline and degraded are screen-level and live in the shell's banner slot),
 * and every phone surface renders that one answer: a badge on the rows that
 * need the operator, a phrase in the meta line otherwise.
 *
 * «waiting» is the only state that needs the operator
 * (docs/design/needs-attention.md §3): a question outranks a quiet turn, and a
 * stalled or rate-limited row keeps its word and its dot in Working, because
 * its turn is still open and nothing is asked of anyone.
 *
 * Nothing here invents a lifecycle. Each branch names the authority the board
 * already trusts: the kill is the process state read together with the turn
 * it left behind (a host stopped after its turn settled is a finished
 * conversation, not a killed one — #1487), «waiting» is the attention
 * queue's own reason (`attentionReason`, so the bar's badge and these rows
 * cannot count different things), «stalled» is the quiet-turn rule it no
 * longer counts, «limit» is the rate-limit wall,
 * «held» is the account-switch delivery fence read exactly as the card status
 * reads it, and «working» is the open-turn condition the working spinner
 * paints from, measured from the anchor that spinner counts with.
 *
 * It is i18n-free on purpose: it answers with facts and numbers, and the
 * component turns them into the operator's words.
 */

/** The eight conversation states, in precedence order. */
export type MobileRowStateKey =
  | "killed"
  | "waiting"
  | "stalled"
  | "limit"
  | "held"
  | "working"
  | "returned"
  | "done";

/** The three sections of the board; the switcher and the swipe read the same. */
export type MobileBoardSection = "needs" | "working" | "recent";

/** The trailing badge of a row that needs the operator: its reason. */
export type MobileRowBadge = "question" | "plan" | "decision" | "permission" | "delivery" | "launch" | "memory" | "ask";

export type MobileRowDot = "success" | "warning" | "danger" | "accent" | "neutral";

export interface MobileRowState {
  key: MobileRowStateKey;
  section: MobileBoardSection;
  dot: MobileRowDot;
  /** The 3 px left edge; only a row that needs the operator carries one. */
  edge: "warning" | "danger" | null;
  badge: MobileRowBadge | null;
  /** Seconds behind the state phrase: waiting for, stalled for, working, age. */
  seconds: number | null;
  /** Messages queued behind a held delivery. */
  held: number;
  /** What a running agent is doing by its transcript, when the scan carries
      that fact: the board dot, the reader header and the rail all read it. */
  activity?: AgentActivity["state"] | null;
  /** Epoch seconds the blocked account's window reopens, when the engine says. */
  resetAt: number | null;
  /** The account the wall belongs to, when the read names one; the limit row
      reads «Main resets 16:40» (README §4.2), so both halves travel together. */
  account: string | null;
}

const NEEDS: ReadonlySet<MobileRowStateKey> = new Set(["waiting"]);
/* A stalled or rate-limited turn is still open or held, so it sits with the
   work in flight rather than with what is asked of the operator. */
const WORKING: ReadonlySet<MobileRowStateKey> = new Set(["held", "working", "stalled", "limit"]);

function sectionOf(key: MobileRowStateKey): MobileBoardSection {
  if (NEEDS.has(key)) return "needs";
  if (WORKING.has(key)) return "working";
  return "recent";
}

/** Epoch seconds an ISO timestamp names, or null when it does not parse. */
function isoSeconds(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/** The badge that names a reason. How long the operator has been owed an
    answer is the reason's own `since`, the instant the attention queue freezes
    as its sort key. */
function waitingBadge(reason: ConversationReason): MobileRowBadge {
  switch (reason.kind) {
    case "decision": return "decision";
    case "plan": return "plan";
    case "question": return "question";
    case "permission": return "permission";
    case "delivery": return "delivery";
    case "launch": return "launch";
    case "memory": return "memory";
    case "ask": return "ask";
  }
}

/** Messages queued behind something that is not the agent: the account-switch fence's count, else the one reservation
    the outbox is still holding past the queue's wait. Either way the lane must not read as running. */
function heldDeliveries(file: FileEntry, now: number): number {
  const fence = activeCardMigration(file.migration, accountIdFromPath(file.path))?.heldDeliveries ?? 0;
  if (fence > 0) return fence;
  return file.stuckDelivery && heldStuckDelivery(file, now) !== null ? 1 : 0;
}

/**
 * The one state of one conversation, by the design's precedence. `now` is in
 * epoch seconds, like every other clock the board reads.
 */
export function mobileRowState(
  file: FileEntry,
  now: number = Date.now() / 1000,
  { decisionWaiting = false, seatWaiting = false }: {
    decisionWaiting?: boolean;
    /** The project's seat is hosted and idle between turns, with no form open: it is waiting for the next task, quietly. */
    seatWaiting?: boolean;
  } = {},
): MobileRowState {
  const bits = (over: Partial<MobileRowState> & { key: MobileRowStateKey }): MobileRowState => ({
    section: sectionOf(over.key),
    dot: "neutral",
    edge: null,
    badge: null,
    seconds: null,
    held: 0,
    activity: null,
    resetAt: null,
    account: null,
    ...over,
  });
  /* `proc === "killed"` is two outcomes, not one (#1487). A host that died
     while its turn was open is the zombie the liveness snapshot reports as
     `host_gone_turn_open`, and the one row worth the danger dot. A host
     stopped AFTER its turn settled — `host_gone_turn_settled` — is how every
     finished stage ends: it falls through to the ordinary reading of a
     finished conversation, in the neutral tone, so the alarming word keeps
     meaning something when it does appear. */
  if ((file.proc === "killed" || file.proc === "done" || hostGoneWorkExpired(file, now)) && turnLeftOpen(file)) return bits({ key: "killed", dot: "danger", seconds: Math.max(0, now - file.mtime) });
  /* Right after the kill: a question outranks a quiet turn, because a turn
     that asked something and went quiet is waiting on the answer. A reason
     someone dismissed, or one its project's seat answers first, falls
     through to what the conversation is doing. */
  const reason = attentionReason(file, now);
  if (reason && reasonAsksOperator(reason)) {
    return bits({ key: "waiting", dot: "warning", edge: "warning", badge: waitingBadge(reason), seconds: Math.max(0, now - reason.since) });
  }
  if (stalledAttention(file, now)) {
    const idle = file.agentActivity ? fileAgentActivity(file, now * 1000) : null;
    return bits({ key: "stalled", dot: "danger", activity: idle?.state ?? null, seconds: idle ? (idle.idleForMs ?? 0) / 1000 : Math.max(0, now - file.mtime) });
  }
  if (file.rateLimit) {
    return bits({
      key: "limit",
      dot: "warning",
      resetAt: file.rateLimit.resetAt ?? null,
      account: file.rateLimit.accountId ?? null,
      seconds: Math.max(0, now - file.mtime),
    });
  }
  const held = heldDeliveries(file, now);
  if (held > 0) return bits({ key: "held", dot: "warning", held });
  /* A dead host runs nothing, whatever freshness the transcript still carries. */
  if (file.proc !== "killed" && turnIsRunning(file)) {
    const since = workingSince(file);
    const activity = file.agentActivity && file.proc === "running" ? fileAgentActivity(file, now * 1000).state : null;
    return bits({ key: "working", dot: "success", activity, seconds: since === null ? null : Math.max(0, now - since / 1000) });
  }
  /* The seat's own turn is over while a decision form of its project waits: it is waiting on the operator, and says so, not «done». */
  if (decisionWaiting) return bits({ key: "waiting", dot: "warning", edge: "warning", badge: "decision", seconds: Math.max(0, now - file.mtime) });
  /* An idle hosted seat is waiting for its next task. It asks nothing of the
     operator, so it keeps the neutral dot, no badge, and the recent section. */
  if (seatWaiting) return bits({ key: "waiting", section: "recent", dot: "neutral", seconds: Math.max(0, now - file.mtime) });
  /* A cloud task whose turn may still be running: not stopped, not done, and nothing asked here. */
  if (file.cloudAttempt?.unresolved) return bits({ key: "waiting", section: "recent", dot: "neutral", seconds: Math.max(0, now - file.mtime) });
  if (file.activity === "recent") return bits({ key: "returned", dot: "accent", seconds: Math.max(0, now - file.mtime) });
  return bits({ key: "done", dot: "neutral", seconds: Math.max(0, now - file.mtime) });
}

/** The word a state is named by on the reader header, the rail and the tile:
    the dot's own words for an agent whose activity the scan knows («idle»,
    «waiting on a check»), the row key's word otherwise. The key's word is the
    phone's word for the same state, so one conversation reads one way on both. */
export function rowStateWord(t: TFunction, row: { key: string; activity?: MobileRowState["activity"]; badge?: MobileRowState["badge"] }): string {
  if (row.activity === "idle") return t("cardStatus.idle");
  if (row.activity === "checking") return t("cardStatus.checking");
  /* A wait that asks the operator nothing (an idle seat) is «waiting», the word the seat's own head wears; «needs you» is for a wait with a badge. */
  if (row.key === "waiting" && row.badge === null) return t("orchPanel.badgeWaiting");
  return t(`kanban.memberState.${row.key as MobileRowStateKey}`);
}

/** The seat chip, board and conversation use the reader's word. Keep the
    clock next to it only when it describes that state. */
export function statePhrase(t: TFunction, row: MobileRowState, now: number, ageSeconds = row.seconds): string {
  const word = rowStateWord(t, row);
  if (row.activity === "checking") return word;
  if (row.activity === "idle") {
    return `${word} ${t("cardStatus.idleMinutes", { n: Math.floor((row.seconds ?? 0) / 60) })}`;
  }
  switch (row.key) {
    case "limit": {
      const account = row.account;
      if (row.resetAt === null || !Number.isFinite(new Date(row.resetAt * 1000).getTime())) {
        return account ? `${word} · ${account}` : word;
      }
      const time = formatResetClock(row.resetAt, now);
      const reset = account ? t("mobile2.board.limitAccountResets", { account, time }) : t("mobile2.board.limitResets", { time });
      return `${word} · ${reset}`;
    }
    case "held":
      return t("mobile2.chat.stateHeldQueued", { count: row.held });
    case "working":
      return row.seconds === null ? word : `${word} ${clockDuration(row.seconds)}`;
    default: {
      const age = ageSeconds === null ? "" : fmtAgeWith(t, ageSeconds);
      return age ? `${word} · ${age}` : word;
    }
  }
}

/**
 * What the agent is doing right now, for the meta line of a working row: its
 * own plan step, else the goal it declared. Both are the agent's words about
 * the work in flight; neither is invented here, and a conversation that
 * published neither gets no fragment rather than a guess.
 */
export function nowFragment(file: FileEntry): string | null {
  const current = file.plan?.current?.trim();
  if (current) return current;
  const objective = file.goal?.status === "active" ? file.goal.objective?.trim() : null;
  return objective ? objective : null;
}

/**
 * When the conversation was launched, in epoch seconds, or null when nothing
 * durable names it (#1487: the operator wants every row to say when a thing
 * was started, not only how long since it last moved). The transcript
 * header's own creation time first; before a transcript exists, the launch's
 * admission — the same instant the working timer counts from in the starting
 * window.
 */
export function launchedAt(file: FileEntry): number | null {
  const started = isoSeconds(file.sessionStartedAt);
  if (started !== null) return started;
  const launch = file.spawn ?? file.launch ?? null;
  const admitted = launch?.admittedAt ?? launch?.promptAt;
  return typeof admitted === "number" && Number.isFinite(admitted) ? admitted / 1000 : null;
}

export interface MobileBoardConversation {
  file: FileEntry;
  path: string;
  title: string;
  state: MobileRowState;
  /** The agent's current step, on a working row. */
  now: string | null;
  /** Epoch seconds the conversation was launched, when known; the row ends
      with «started 3h ago» so the state's own age and the launch both read. */
  launchedAt: number | null;
  crowned: boolean;
}

export interface MobileBoardPipelineRow {
  pipeline: Pipeline;
  id: string;
  task: string;
  /** 1-based position of the cursor stage, and how many stages there are. */
  stage: number;
  total: number;
  /** The cursor stage as the pipeline declares it. The row says the stage in
      the operator's words, and the one derivation for that (`stageChipLabel`:
      the role's name, «review loop» for a loop, the id for a role-less stage)
      is i18n-bound, so the stage travels and the component names it. */
  stageRef: PipelineStage | null;
  /** The stage's last round returned a `fail` verdict — the reason most of
      these rows are in the queue at all, and the one outcome word the badge
      («needs a decision») does not already say. */
  stageFailed: boolean;
  /** Findings the failing round reported, when the verdict carried any. */
  findings: number | null;
  /** Seconds since the pipeline stopped and asked for the operator. */
  seconds: number | null;
  /** On a needs_review lane (#1938): the last verdict and both heads. */
  review: PipelineReviewSummary | null;
}

export type MobileNeedsYouItem =
  | ({ kind: "conversation" } & MobileBoardConversation)
  | ({ kind: "pipeline" } & MobileBoardPipelineRow);

/** One row of the board, for what is done to it (#1671: the swipe tray and
    the long-press sheet). */
export type MobileBoardRowRef =
  | { kind: "conversation"; row: MobileBoardConversation }
  | { kind: "pipeline"; row: MobileBoardPipelineRow };

export interface MobilePipelinesSummary {
  total: number;
  active: number;
  needsDecision: number;
  completed: number;
}

export interface MobileBoardModel {
  /** Conversations and pipelines that need the operator, oldest signal first. */
  needsYou: MobileNeedsYouItem[];
  working: MobileBoardConversation[];
  /** Capped at three rows (README §4.1); `recentTotal` is how many there are. */
  recent: MobileBoardConversation[];
  /** The Recent rows past the cap, in the same order: what «All conversations»
      appends first, from memory, before it asks the catalog for more (#1671). */
  recentRest: MobileBoardConversation[];
  recentTotal: number;
  pipelines: MobilePipelinesSummary | null;
  /** The pipelines row sits above Working while any pipeline is active, so ten
      working lanes cannot push it past the fold. */
  pipelinesFirst: boolean;
  /** The bar's badge count: the Needs-you rows, conversations and pipelines. */
  attentionCount: number;
}

/** How many Recent rows the board shows before «All conversations · n ›». */
export const RECENT_CAP = 3;

const ACTIVE_PIPELINE_STATES: ReadonlySet<Pipeline["state"]> = new Set(["running", "provisioning", "paused"]);

/** The pipelines this board counts: everything but the closed and the hidden. */
function boardPipelines(pipelines: readonly Pipeline[]): Pipeline[] {
  return pipelines.filter((pipeline) => pipeline.state !== "closed" && pipeline.state !== "draft" && !pipeline.hiddenAt);
}

function pipelineRow(pipeline: Pipeline, now: number): MobileBoardPipelineRow {
  /* A needs_review lane has no cursor (#1938); it stands on its review stage. */
  const review = pipelineReviewSummary(pipeline);
  const stageId = pipeline.cursor?.stageId ?? review?.stageId ?? null;
  const index = stageId ? pipeline.stages.findIndex((stage) => stage.id === stageId) : -1;
  const stage = index >= 0 ? pipeline.stages[index] : null;
  const attempts = stageId ? pipeline.runs.find((run) => run.stageId === stageId)?.attempts ?? [] : [];
  const last = attempts.length ? attempts[attempts.length - 1] : null;
  const findings = last?.verdict?.findings?.length ?? null;
  const at = isoSeconds(last?.completedAt ?? last?.startedAt ?? pipeline.createdAt);
  return {
    pipeline,
    id: pipeline.id,
    task: cleanTitle(pipeline.task, 90),
    stage: index >= 0 ? index + 1 : pipeline.stages.length,
    total: pipeline.stages.length,
    stageRef: stage ?? null,
    stageFailed: last?.verdict?.status === "fail",
    findings,
    seconds: at === null ? null : Math.max(0, now - at),
    review,
  };
}

/**
 * The pipelines of one project that are waiting on the operator, as queue rows.
 *
 * Exported because the badge, the queue sheet and the board's Needs-you section
 * are one list (README §4.1, §4.6): the bar reads this to count, the sheet
 * reads it to list, and the board reads it through `buildMobileBoard`. Three
 * readers, one answer.
 */
export function needsDecisionPipelineRows(
  pipelines: readonly Pipeline[],
  project: string,
  now: number = Date.now() / 1000,
  /** The lanes whose close is on its way: held by its receipt, or sent and not
      answered yet (#1671). */
  closing: readonly string[] = NO_IDS,
): MobileBoardPipelineRow[] {
  return boardPipelines(pipelines)
    /* The lanes the cards name (`pipelineAsks`, what `laneNeed` flags): a lane
       the operator hid while it waits on this decision, or is closing, no
       longer waits on them here (#1671); the pipelines list still carries a
       hidden one. */
    .filter((pipeline) => pipeline.project === project && pipelineAsks(pipeline) && !closing.includes(pipeline.id))
    .map((pipeline) => pipelineRow(pipeline, now));
}

const NO_IDS: readonly string[] = [];

/**
 * Whether a lane asks the operator for anything now: parked on them, not
 * dismissed for the decision it waits on, and not answered first by its
 * project's seat or by an automatic retry
 * (docs/design/attention-auto-resolve.md). The desktop card, the phone's
 * columns and the ⚠ sheet all read this, so a lane cleared on one surface is
 * cleared on every one (docs/design/needs-attention.md §4).
 */
export function pipelineAsks(pipeline: Pipeline): boolean {
  return pipelineNeedsYou(pipeline) && !pipelineHiddenFromBoard(pipeline) && !laneRouteNow(pipeline);
}

/** A conversation the phone board may list: no background task, no subagent
    (children open from the feed, README §6), no archived predecessor and no
    superseded round — the successor is the row that carries that work. */
export function isBoardConversation(file: FileEntry): boolean {
  if (isAuxTask(file) || isSubagent(file)) return false;
  if (file.migratedTo || file.supersededBy) return false;
  return isConversation(file) || isChildConversation(file);
}

export interface MobileBoardInput {
  files: readonly FileEntry[];
  pipelines: readonly Pipeline[];
  project: string;
  /** The seat's transcript: it is the card above the sections, never a row. */
  seatPath?: string | null;
  /** Closed cards and archived conversations stay off the board. */
  hidden?: ReadonlySet<string>;
  archived?: ReadonlySet<string>;
  /** Crowned conversations wear the mark on their row. */
  crowned?: ReadonlySet<string>;
  /** Lanes whose close is on its way: their rows are already gone. */
  closing?: readonly string[];
  now?: number;
}

const EMPTY: ReadonlySet<string> = new Set();

function boardConversation(file: FileEntry, now: number, crowned: ReadonlySet<string>): MobileBoardConversation {
  const state = mobileRowState(file, now);
  return {
    file,
    path: file.path,
    title: cleanTitle(file.title, 90),
    state,
    now: state.key === "working" ? nowFragment(file) : null,
    launchedAt: launchedAt(file),
    crowned: crowned.has(file.path),
  };
}

export function buildMobileBoard({
  files,
  pipelines,
  project,
  seatPath = null,
  hidden = EMPTY,
  archived = EMPTY,
  crowned = EMPTY,
  closing = NO_IDS,
  now = Date.now() / 1000,
}: MobileBoardInput): MobileBoardModel {
  const rows: MobileBoardConversation[] = [];
  for (const file of files) {
    if (projectKey(file) !== project) continue;
    if (file.path === seatPath) continue;
    if (hidden.has(file.path) || archived.has(file.path)) continue;
    if (!isBoardConversation(file)) continue;
    rows.push(boardConversation(file, now, crowned));
  }

  /* The queue reads in the attention queue's OWN order — oldest signal first —
     because §4.6 makes the rows, the bar's badge and the sheet's «Next ›»
     one queue: an order of our own here would walk the operator through the
     same items in a different sequence. `buildAttentionQueue` is the authority
     that decides it, so it is asked rather than imitated. Anything it does not
     rank (nothing today: every «needs» state carries an `attentionId`) falls
     to the end, oldest first. The other two sections read newest first, like
     every recency list here. */
  const rank = new Map<string, number>();
  buildAttentionQueue([...files], now, project).forEach((item, index) => {
    if (!rank.has(item.file.path)) rank.set(item.file.path, index);
  });
  const byWait = (a: MobileBoardConversation, b: MobileBoardConversation) =>
    (b.state.seconds ?? 0) - (a.state.seconds ?? 0) || a.path.localeCompare(b.path);
  const byQueue = (a: MobileBoardConversation, b: MobileBoardConversation) =>
    (rank.get(a.path) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.path) ?? Number.MAX_SAFE_INTEGER) || byWait(a, b);
  const byFreshness = (a: MobileBoardConversation, b: MobileBoardConversation) =>
    b.file.mtime - a.file.mtime || a.path.localeCompare(b.path);

  const needsConversations = rows.filter((row) => row.state.section === "needs").sort(byQueue);
  const working = rows.filter((row) => row.state.section === "working").sort(byFreshness);
  const recentRows = rows.filter((row) => row.state.section === "recent").sort(byFreshness);

  const live = boardPipelines(pipelines).filter((pipeline) => pipeline.project === project && !closing.includes(pipeline.id));
  const needsPipelines = needsDecisionPipelineRows(pipelines, project, now, closing);
  const active = live.filter((pipeline) => ACTIVE_PIPELINE_STATES.has(pipeline.state));
  const completed = live.filter((pipeline) => pipeline.state === "completed");

  const needsYou: MobileNeedsYouItem[] = [
    ...needsConversations.map((row) => ({ kind: "conversation" as const, ...row })),
    ...needsPipelines.map((row) => ({ kind: "pipeline" as const, ...row })),
  ];

  return {
    needsYou,
    working,
    recent: recentRows.slice(0, RECENT_CAP),
    recentRest: recentRows.slice(RECENT_CAP),
    recentTotal: recentRows.length,
    pipelines: live.length ? { total: live.length, active: active.length, needsDecision: needsPipelines.length, completed: completed.length } : null,
    pipelinesFirst: active.length > 0,
    attentionCount: needsYou.length,
  };
}

/**
 * The stored catalog's rows that continue the Recent list (#1671), in the
 * catalog's own order. «All conversations» is the same list going further
 * down, so whatever the board already shows anywhere, the seat, a closed card,
 * and a predecessor generation the board keeps off are dropped here, and a
 * path two pages both carried appears once. An entry the scan still carries
 * reads from the scan, which knows more than the catalog's lightweight row.
 */
export function catalogContinuation(
  model: MobileBoardModel,
  entries: readonly FileEntry[],
  {
    files,
    seatPath = null,
    hidden = EMPTY,
    archived = EMPTY,
    crowned = EMPTY,
    now = Date.now() / 1000,
  }: Omit<MobileBoardInput, "pipelines" | "project" | "closing">,
): MobileBoardConversation[] {
  const listed = new Set<string>([
    ...model.needsYou.flatMap((item) => (item.kind === "conversation" ? [item.path] : [])),
    ...model.working.map((row) => row.path),
    ...model.recent.map((row) => row.path),
    ...model.recentRest.map((row) => row.path),
  ]);
  if (seatPath) listed.add(seatPath);
  const live = new Map(files.map((file) => [file.path, file] as const));
  const rows: MobileBoardConversation[] = [];
  for (const entry of entries) {
    if (listed.has(entry.path) || hidden.has(entry.path) || archived.has(entry.path)) continue;
    listed.add(entry.path);
    const file = live.get(entry.path) ?? entry;
    if (!isBoardConversation(file)) continue;
    rows.push(boardConversation(file, now, crowned));
  }
  return rows;
}
