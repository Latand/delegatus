import { browserZone, clockText, intlLocale } from "@/components/activity/format";
import { accountWallText } from "@/components/rateLimit";
import { mobileRowState } from "@/components/mobile/mobileBoardModel";
import { humanizeDuration } from "@/components/turnDuration";
import { fmtAgeWith } from "@/components/utils";
import { laneMergeWord, mergeHoldText, mergeReasonText, pendingCheckNames, pipelineReason } from "@/components/pipelines/pipelineBlockModel";
import { laneQuestion } from "@/components/pipelines/laneQuestion";
import { attemptStateLabel, stageNames } from "@/components/pipelines/pipelineModel";
import { remoteLaneNote, remoteLaneSummary } from "@/components/pipelines/remoteLaneSummary";
import type { Locale, TFunction } from "@/lib/i18n";
import { laneCpuWait, laneWait } from "@/lib/pipelines/laneStanding";
import { MERGE_REASON_PATTERNS } from "@/lib/forge/mergeReasons";
import type { LaneStopKind } from "@/lib/pipelines/laneStop";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import type { Pipeline } from "@/lib/pipelines/types";
import { formatDue, isOverdue } from "@/lib/tasks/helpers";
import type { FileEntry } from "@/lib/types";

import { cardStatePopover, cardStateText, clearedWho, laneState, laneStopWhy, type CardState, type LaneState } from "./cardState";
import type { KanbanCard } from "./kanbanModel";
import { laneChain, type ChainPlace } from "./laneChain";
import type { KanbanPipeline } from "./pipelineSummary";
import { motionLabel } from "./motionWords";
import { progressLine } from "./progressLine";
import type { RemoteCard } from "./remoteFeed";

/*
 * What a board card says about its state (docs/design/board-rewrite/README.md):
 * the tone of its dot, the one line beside it and the dot's three short facts.
 * `cardState` decides who has the card; this only puts it into words, for the
 * desktop card and the phone's alike. Pure, so a test reads it without React.
 */

/** What the card is doing now, which is the tone of its dot and its share of the column's bar. */
export type CardDoing = "ask" | "run" | "publish" | "queue" | "pause" | "fail" | "fix" | "wait" | "idle" | "done";

export interface FaceWords {
  t: TFunction;
  locale: Locale;
  nowMs: number;
  /** The pull request the lane delivers to, where the board knows one. */
  prOf?: (pipelineId: string) => number | null;
}

/** One lane on the card: its places, and what its current place says. */
export interface LaneFace {
  summary: KanbanPipeline;
  doing: CardDoing;
  places: ChainPlace[];
  /** The bold name of the place where the lane stands on no stage, with how long a pause or a stopped merge has lasted; null on a stage. */
  stand: string | null;
  /** Adds to the bold name of the place the lane stands at, never repeats it. */
  line: string;
}

export interface CardFace {
  doing: CardDoing;
  /** The lane the chain draws, or null for a card with none. */
  lane: LaneFace | null;
  /** The card's own state line, drawn above the chain; null where the chain's current place says it all. */
  line: string | null;
  /** At most three short facts for the dot's popover, the state first. */
  facts: string[];
}

const NBSP = "\u00a0";
const DAY_MS = 86_400_000;

/** «14 хв», «3 год 5 хв», «4 дн»: how long, in the unit that matters and never splitting from its number. */
export function spanText({ t, locale }: Pick<FaceWords, "t" | "locale">, ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t("boardCard.underMinute");
  if (ms >= 2 * DAY_MS) return t("boardCard.days", { count: Math.floor(ms / DAY_MS) }).replace(/ /g, NBSP);
  return humanizeDuration(Math.floor(seconds / 60) * 60, locale).replace(/ /g, NBSP);
}

/** «today», «yesterday», else the day and the month. */
export function dayText({ t, locale, nowMs }: FaceWords, atMs: number): string {
  const day = (ms: number) => new Date(ms).toDateString();
  if (day(atMs) === day(nowMs)) return t("boardCard.today");
  if (day(atMs) === day(nowMs - DAY_MS)) return t("boardCard.yesterday");
  return new Intl.DateTimeFormat(intlLocale(locale), { day: "numeric", month: "short" }).format(atMs).replace(/ /g, NBSP);
}

/** The words as a line of their own: they start as a sentence does. */
function sentence(line: string, locale: Locale): string {
  return line.charAt(0).toLocaleUpperCase(intlLocale(locale)) + line.slice(1);
}

/** Words that go on after a colon or a comma: an ordinary first word loses its capital, a name or an acronym keeps it. */
export function goingOn(line: string, locale: Locale): string {
  const first = /^\p{Lu}[\p{Ll}\u0027’ʼ-]*(?=$|[\s,.:;…?!])/u.exec(line)?.[0];
  if (!first || first === "I" || first === "Delegatus" || /^\s\p{Lu}/u.test(line.slice(first.length))) return line;
  return line.charAt(0).toLocaleLowerCase(intlLocale(locale)) + line.slice(1);
}

/** A stop that is a failure, not a question somebody is answering. */
const FAILURES: ReadonlySet<LaneStopKind> = new Set(["review", "commit", "publish", "auth", "transport", "provisioning", "merge", "other"]);

function laneDoing(lane: LaneState): CardDoing {
  const { pipeline, owner, stop } = lane;
  if (owner === "you") return "ask";
  if (pipeline.state === "paused") return "pause";
  /* The orchestrator is on it, whatever stopped the lane: one state, one colour. */
  if (owner === "seat") return "fix";
  if (owner === "done") return "done";
  const wait = laneWait(pipeline);
  if (wait) return wait.reason === "cpu-queue" ? "queue" : "publish";
  const merge = laneMergeWord(pipeline);
  if (merge === "waiting" || merge === "updating" || merge === "merging") return "publish";
  if (owner === "working") return laneCpuWait(pipeline) ? "queue" : "run";
  if (lane.retryAtMs !== null) return "queue";
  if (stop && !lane.cleared) return FAILURES.has(stop.kind) ? "fail" : "fix";
  return pipeline.state === "draft" ? "idle" : "wait";
}

/** The first line of a stage's question, short enough for a card's two or three lines. */
export function questionLine(text: string, limit = 150): string {
  const line = (text.split(/\r?\n/).map((part) => part.replace(/^[#>*\-\s]+/, "").replace(/[*_`]+/g, "").trim()).find(Boolean)) ?? "";
  if (line.length <= limit) return line;
  const cut = line.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 30)).trimEnd()}…`;
}

function pausedBy({ t }: FaceWords, pipeline: Pipeline): string {
  const actor = pipeline.pause?.actor;
  if (actor?.kind === "operator" || (!actor && pipeline.stateDetail?.trim() === "paused by operator")) return t("boardCard.by.operator");
  if (!actor) return t("boardCard.by.unknown");
  return t(actor.designatedSeat || actor.role === "orchestrator" ? "boardCard.by.seat" : "boardCard.by.agent");
}

/** Two parts of a line: the second goes on after a comma, or is a sentence of its own when it is written as one. */
function andThen(first: string | null, second: string, locale: Locale): string {
  if (!first || !second) return first || second;
  return goingOn(second, locale) === second && !second.endsWith(".") ? `${first}, ${second}` : `${first}. ${second}`;
}

/** Why the merge stopped, under a place that already says that it did. */
function mergeStopLine({ t, locale }: FaceWords, pipeline: Pipeline, pr: number | null): string {
  const reason = pipeline.merge?.reason ?? null;
  const refused = MERGE_REASON_PATTERNS.refusedMerge.exec(reason ?? "")?.[1];
  return andThen(pr ? `PR${NBSP}#${pr}` : null, refused ? t("boardCard.mergeRefused", { message: refused }) : mergeReasonText(t, reason), locale);
}

/** What the lane's current place says beside its name. */
function laneLine(words: FaceWords, lane: LaneState): string {
  const { t, locale, nowMs } = words;
  const { pipeline, stop } = lane;
  const since = (ms: number | null) => (ms === null ? null : spanText(words, nowMs - ms));
  const pr = pipeline.merge?.prNumber ?? words.prOf?.(pipeline.id) ?? null;
  if (pipeline.state === "paused") {
    const until = pipeline.pause?.resumeCondition;
    return [
      pausedBy(words, pipeline),
      until?.kind === "date" ? t("boardCard.pausedUntil", { date: dayText(words, Date.parse(until.at)) }) : null,
    ].filter(Boolean).join(", ");
  }
  /* The place says that the merge stopped; whose turn it is stands after the reason. */
  if (stop?.kind === "merge" && !lane.cleared) {
    const why = mergeStopLine(words, pipeline, pr);
    const turn = lane.owner === "you" ? t("cardState.you.plain") : lane.owner === "seat" ? t("cardState.seat.plain") : null;
    return turn && why ? `${why.replace(/\.$/, "")}. ${turn}` : turn ?? why;
  }
  if (lane.owner === "you") {
    const asked = lane.answer === "question" ? laneQuestion(pipeline) : null;
    if (asked) return t("boardCard.question", { question: goingOn(questionLine(asked.text), locale) });
    return stop ? t("cardState.you.lane", { why: laneStopWhy(t, pipeline, stop, true) }) : t("cardState.you.plain");
  }
  if (lane.owner === "seat") return stop ? t("cardState.seat.lane", { why: laneStopWhy(t, pipeline, stop, true) }) : t("cardState.seat.plain");
  if (lane.owner === "done") {
    const when = lane.sinceMs === null ? null : dayText(words, lane.sinceMs);
    if (pipeline.state === "closed") return when ? t("boardCard.closed", { when }) : t("boardCard.closedPlain");
    if (laneMergeWord(pipeline) === "merged") return pr ? t("boardCard.merged", { pr, when: when ?? "" }).trim() : t("cardState.done.mergedNoPr");
    return when ? t("boardCard.finished", { when }) : t("cardState.done.plain");
  }
  const cpu = laneCpuWait(pipeline);
  if (cpu) {
    const waited = spanText(words, cpu.minutes * 60_000);
    return t(cpu.stalled ? "boardCard.cpuStalled" : cpu.heldBy === "pressure" ? "boardCard.cpuPressure" : "boardCard.cpuQueue", { position: cpu.position, waited });
  }
  if (laneWait(pipeline)) {
    const age = since(lane.sinceMs);
    if (!age) return pr ? `PR${NBSP}#${pr}` : "";
    return pr ? t("boardCard.publishingPr", { age, pr }) : t("boardCard.publishing", { age });
  }
  const merge = laneMergeWord(pipeline);
  if (merge === "waiting") {
    const names = pendingCheckNames(pipeline.merge);
    return [pr ? `PR${NBSP}#${pr}` : null, names || t("boardCard.checksWait")].filter(Boolean).join(", ");
  }
  if (merge === "updating" || merge === "merging") return [pr ? `PR${NBSP}#${pr}` : null, t(`boardCard.${merge}`)].filter(Boolean).join(", ");
  if (lane.retryAtMs !== null) return t("boardCard.retryAt", { time: clockText(lane.retryAtMs, locale, browserZone()) });
  if (lane.cleared) return t("cardState.waiting.cleared", { who: clearedWho(t, lane.cleared) });
  if (stop) return laneStopWhy(t, pipeline, stop, true);
  if (lane.answer === "delivery") return t("cardState.waiting.answerPlain");
  if (pipeline.state === "draft") return t("boardCard.laneReady");
  const names = stageNames(t, pipeline);
  if (pipeline.state === "provisioning") return pipelineReason(t, pipeline, (stage) => names.get(stage.id) ?? stage.id, nowMs) ?? t("boardCard.preparing");
  const attempt = pipeline.cursor ? latestAttempt(pipeline, pipeline.cursor.stageId) : null;
  const started = Date.parse(attempt?.startedAt ?? "");
  if (!attempt || attempt.state === "pending" || attempt.state === "spawning" || !Number.isFinite(started)) return attemptStateLabel(t, "spawning");
  const age = spanText(words, nowMs - started);
  return attempt.n > 1 ? t("boardCard.workingAttempt", { age, n: attempt.n }) : t("boardCard.working", { age });
}

/** The bold name of the place where the lane stands on no stage. */
function standName(words: FaceWords, lane: LaneState, places: readonly ChainPlace[]): string | null {
  const { t, nowMs } = words;
  const here = places.find((place) => place.at === "here");
  if (!here?.halt) return null;
  const age = lane.sinceMs === null ? null : spanText(words, nowMs - lane.sinceMs);
  if (here.halt === "paused" && age) return t("boardCard.pausedFor", { age });
  if (here.halt === "merge" && laneMergeWord(lane.pipeline) === "stopped") return age ? t("boardCard.mergeStoppedAgo", { age }) : t("boardCard.mergeStopped");
  return haltName(t, here);
}

export function laneFace(words: FaceWords, summary: KanbanPipeline, state = laneState(summary.pipeline)): LaneFace {
  const places = laneChain(summary);
  return { summary, doing: laneDoing(state), places, stand: standName(words, state, places), line: sentence([laneLine(words, state), mergeHoldText(words.t, summary.pipeline.mergeHeldBy)].filter(Boolean).join(" · "), words.locale) };
}

/** The chain of a task another machine runs: its lane still under way, else its newest. The row says what the lane waits
    for and when it last moved, and nothing here answers it. Null where the machine sent no stages. */
export function remoteFace(words: FaceWords, remote: Pick<RemoteCard, "lanes" | "host">, title: string): LaneFace | null {
  const over = (state: string) => state === "completed" || state === "closed";
  const row = remote.lanes.find((lane) => !over(lane.s)) ?? remote.lanes[0];
  if (!row?.g.length) return null;
  const read = laneFace(words, remoteLaneSummary(row, title));
  /* The row says when the lane last moved, which is no record of when it was paused. */
  const here = read.places.find((place) => place.at === "here");
  const face = { ...read, stand: here?.halt ? haltName(words.t, here) : null };
  if (over(row.s)) return face;
  const said = remoteLaneNote(words.t, row, remote.host, row.stale ? { asOf: row.asOf, locale: words.locale } : null);
  /* An old picture of the lane is no proof that anybody works on it now, so it says its age. */
  const waits = row.stale ? said.note : said.reason;
  if (waits) return { ...face, doing: row.s === "paused" ? "pause" : "wait", line: sentence(waits, words.locale) };
  return { ...face, line: row.s === "running" ? sentence(words.t("boardCard.working", { age: spanText(words, words.nowMs - row.at) }), words.locale) : "" };
}

/** A place that is no stage, in a word or two. */
function haltName(t: TFunction, place: Pick<ChainPlace, "halt">): string {
  return place.halt ? t(`boardCard.halt.${place.halt}`) : "";
}

/** The engine's own note on a stop whose kind names nothing («stopped»), as the lane's line: the account is hidden,
    the attempts are spent. An agent's or a person's note is news, never the state. */
export function stopNote(task: KanbanCard["task"], lane: Pick<LaneState, "owner" | "stop" | "cleared" | "retryAtMs"> | null): string | null {
  const note = task?.note;
  if (!lane || lane.owner !== "waiting" || lane.stop?.kind !== "other" || lane.cleared || lane.retryAtMs !== null) return null;
  return note?.author.kind === "orchestrator" && !note.author.conversationId ? note.text.trim().replace(/\.$/, "") : null;
}

type FaceInput = Pick<KanbanCard, "pipelines" | "motion" | "task" | "working" | "workingSinceMs" | "origin" | "holdTarget" | "priority"> & Partial<Pick<KanbanCard, "members">>;

/** Which lane the chain draws: the one the state is about, else the one still under way, else the newest that ended. */
function leadLane(card: FaceInput, state: CardState | null): LaneState | null {
  const lanes = state?.lanes ?? card.pipelines.map((summary) => laneState(summary.pipeline));
  if (state?.subject.kind === "lane") return state.subject.lane;
  const subject = state?.subject;
  const asked = subject?.kind === "form" ? lanes.find((lane) => lane.route?.form?.reviewId === subject.reviewId) : undefined;
  const byOwner = (owner: LaneState["owner"]) => lanes.find((lane) => lane.owner === owner);
  const waits = card.motion.reason === "publishing" || card.motion.reason === "cpu-queue"
    ? lanes.find((lane) => laneWait(lane.pipeline)?.reason === card.motion.reason) : undefined;
  const ended = lanes.filter((lane) => lane.owner === "done").sort((a, b) => (b.sinceMs ?? 0) - (a.sinceMs ?? 0))[0];
  return asked ?? waits ?? byOwner("you") ?? byOwner("seat") ?? byOwner("working") ?? byOwner("waiting") ?? ended ?? null;
}

/** Whether the lane's own words are the card's: nothing outside the lane decides the state. */
function laneSpeaks(card: FaceInput, state: CardState | null, lane: LaneState): boolean {
  if (!state) return lane.owner !== "done";
  if (state.subject.kind === "lane") return true;
  if (state.subject.kind !== "motion") return false;
  const { key, reason } = card.motion;
  if (typeof reason === "object" && reason !== null) return false;
  if (key === "working") return lane.owner === "working";
  if (reason === "publishing" || reason === "cpu-queue") return laneWait(lane.pipeline)?.reason === reason;
  if (reason === "paused") return lane.pipeline.state === "paused";
  return key === "done" && lane.owner === "done";
}

const TALK_WORDS = { killed: "mobile2.board.killedAge", stalled: "mobile2.board.stalled", returned: "mobile2.board.returned", done: "mobile2.board.done" } as const;

/** A conversation no task holds that is not at work: it ran, so its own last turn says how it stands. */
function restingTalk(card: FaceInput): { file: FileEntry; state: keyof typeof TALK_WORDS } | null {
  const { key, reason } = card.motion;
  const member = card.members?.[0];
  if (card.task || card.pipelines.length || reason || !member || (key !== "not-started" && key !== "stopped")) return null;
  return member.state in TALK_WORDS ? { file: member.file, state: member.state as keyof typeof TALK_WORDS } : null;
}

function motionDoing(card: FaceInput): CardDoing {
  const { key, reason } = card.motion;
  const talk = restingTalk(card);
  if (talk) return talk.state === "killed" || talk.state === "stalled" ? "fail" : "done";
  if (key === "needs-you") return "ask";
  if (key === "working") return "run";
  if (key === "done") return "done";
  if (key === "not-started") return "idle";
  return reason === "publishing" ? "publish" : reason === "cpu-queue" ? "queue" : reason === "paused" ? "pause" : "wait";
}

function motionWords(words: FaceWords, card: FaceInput): string {
  const { t, locale, nowMs } = words;
  const { key, since } = card.motion;
  if (key === "done") return t("cardState.done.plain");
  if (key === "working") {
    const who = t("boardCard.agentsWorking", { count: Math.max(1, card.working) });
    return card.workingSinceMs ? `${who}, ${spanText(words, nowMs - card.workingSinceMs)}` : who;
  }
  /* An account's limit lifts by its own clock, so the card says when. */
  const wall = card.members?.find((member) => member.file.rateLimit)?.file.rateLimit;
  if (wall && (key === "stopped" || key === "not-started") && !card.motion.reason) return accountWallText(t, { account: wall.accountId ?? null, resetAt: wall.resetAt ?? null }, nowMs / 1000);
  const talk = restingTalk(card);
  if (talk) return t(TALK_WORDS[talk.state], { age: fmtAgeWith(t, mobileRowState(talk.file, nowMs / 1000).seconds ?? 0) });
  if (key === "not-started") return t("boardCard.notStarted");
  const target = card.holdTarget?.title;
  const label = motionLabel(t, locale, card.motion, card.working, target);
  const age = since && Number.isFinite(Date.parse(since)) ? spanText(words, nowMs - Date.parse(since)) : null;
  /* A hold whose words carry no note says what it waits for beside them. */
  const hold = typeof card.motion.reason === "object" ? card.motion.reason : null;
  const note = hold && !["operator", "external", "postponed", "unstated"].includes(hold.kind) ? hold.note : null;
  return [label, note, card.motion.due ? t("kanban.motion.due") : null, age].filter(Boolean).join(", ");
}

/** The words of an overdue date, for the end of the state line; never a colour. */
export function overdueText(words: FaceWords, task: FaceInput["task"]): string | null {
  if (!task?.dueAt || task.status === "done" || !isOverdue(task.dueAt, words.nowMs)) return null;
  return words.t("boardCard.overdue", { date: dayText(words, Date.parse(task.dueAt)) });
}

/** The state in its owner's tone, for a card whose state is not its lane's. */
function ownDoing(card: FaceInput, state: CardState | null): CardDoing {
  if (!state) return restingTalk(card) ? motionDoing(card) : "idle";
  if (state.subject.kind === "motion") return motionDoing(card);
  if (state.owner === "you") return "ask";
  if (state.subject.kind === "fault") return "fail";
  return state.owner === "seat" ? "fix" : state.owner === "working" ? "run" : state.owner === "done" ? "done" : "wait";
}

/** The lane the card's state is about, when the lane's words are the card's own. */
function speaker(card: FaceInput, state: CardState | null): { lead: LaneState | null; speaks: boolean } {
  const lead = leadLane(card, state);
  return { lead, speaks: Boolean(lead && lead.pipeline.stages.length && laneSpeaks(card, state, lead)) };
}

/** The tone alone, for the column's bar: the same answer the card's dot gives. */
export function cardDoing(card: FaceInput, state: CardState | null): CardDoing {
  const { lead, speaks } = speaker(card, state);
  return speaks ? laneDoing(lead!) : ownDoing(card, state);
}

export function cardFace(words: FaceWords, card: FaceInput, state: CardState | null): CardFace {
  const { t, locale, nowMs } = words;
  const { lead, speaks } = speaker(card, state);
  const summary = lead ? card.pipelines.find((entry) => entry.pipeline.id === lead.pipeline.id) ?? null : null;
  const lane = lead && summary ? laneFace(words, summary, lead) : null;
  const stopped = stopNote(card.task, lead);
  if (lane && stopped) lane.line = sentence(stopped, locale);
  const own = (): string => {
    if (state?.subject.kind === "conversation" && state.subject.need.kind === "question") {
      const question = state.subject.need.file.pendingQuestion?.questions?.[0]?.question;
      if (question?.trim()) return t("cardState.you.conversation", { need: questionLine(question) });
    }
    return (state ? cardStateText(t, state, (ms) => clockText(ms, locale, browserZone())) : null) ?? motionWords(words, card);
  };
  const doing = speaks ? lane!.doing : ownDoing(card, state);
  const overdue = overdueText(words, card.task);
  const line = sentence([speaks ? lane!.line : own(), overdue].filter(Boolean).join(", "), locale);
  if (speaks) lane!.line = line;
  /* The card's line names the question; its lane would only repeat that one waits. */
  else if (lane?.doing === "ask" && doing === "ask") lane.line = "";

  /* The dot's popover: how long, how far, and what comes next. */
  const age = state && state.sinceMs !== null ? spanText(words, nowMs - state.sinceMs) : null;
  const ahead = lane && lane.doing !== "done" ? lane.places.filter((place) => place.at === "ahead" && place.chip) : [];
  const names = summary ? stageNames(t, summary.pipeline) : null;
  const nextStages = ahead.slice(0, 2).map((place) => names?.get(place.chip!.stage.id) ?? place.key).join(", ");
  const due = card.task?.dueAt && card.task.dueTz ? formatDue(card.task.dueAt, card.task.dueTz, locale) : null;
  const facts = [
    state && age ? cardStatePopover(t, state, age) : line,
    card.task?.progress ? progressLine(t, card.task.progress, nowMs) : null,
    nextStages ? t("boardCard.ahead", { stages: ahead.length > 2 ? `${nextStages} +${ahead.length - 2}` : nextStages }) : null,
    card.priority !== "normal" ? t(`kanban.priorityMark.${card.priority}`) : null,
    due ? t("boardCard.due", { date: due }) : null,
  ].filter((fact): fact is string => Boolean(fact)).slice(0, 3);
  return { doing, lane, line: speaks ? null : line, facts };
}

/** Chains and working conversations a closed card draws; what is left is counted. */
export const CARD_DRAWN = 3;

export interface CardLanes {
  /** Every pipeline that is not over, in the card's order (the newest work first), at most three; the card's own is always among them. With none, the one the state is about. */
  chains: LaneFace[];
  /** How many of `chains` are not over: all, or none. */
  open: number;
  /** Unfinished ones left out. */
  more: number;
  /** The card's pipelines that are over. */
  over: number;
}

/** The chains of a closed card, the desktop's and the phone's alike. */
export function cardLanes(words: FaceWords, card: Pick<KanbanCard, "pipelines">, face: Pick<CardFace, "lane">): CardLanes {
  const { lane } = face;
  if (!lane) return { chains: [], open: 0, more: 0, over: 0 };
  const states = card.pipelines.map((summary) => ({ summary, state: laneState(summary.pipeline) }));
  const over = states.filter(({ state }) => state.owner === "done").length;
  const open = states.filter(({ summary, state }) => state.owner !== "done" && (summary === lane.summary || summary.pipeline.stages.length > 0));
  if (!open.length) return { chains: [lane], open: 0, more: 0, over };
  const drawn = open.slice(0, CARD_DRAWN);
  const own = open.find(({ summary }) => summary === lane.summary);
  if (own && !drawn.includes(own)) drawn[CARD_DRAWN - 1] = own;
  return {
    chains: drawn.map(({ summary, state }) => (summary === lane.summary ? lane : laneFace(words, summary, state))),
    open: drawn.length,
    more: open.length - drawn.length,
    over,
  };
}
