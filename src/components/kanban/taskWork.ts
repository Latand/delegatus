import { needLabel } from "@/components/attention/decision";
import { rowStateWord } from "@/components/mobile/mobileBoardModel";
import { attemptConversation, attemptStateLabel, stageNames } from "@/components/pipelines/pipelineModel";
import { pipelineEnded, pipelineTitle } from "@/components/pipelines/pipelineBlockModel";
import { frameRoleName } from "@/components/RoleFrameMark";
import { cleanTitle } from "@/components/utils";
import { conversationIdentity } from "@/lib/accounts/identity";
import { stageResultLine } from "@/lib/pipelines/answers";
import { latestAttempt } from "@/lib/pipelines/stageChip";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";
import { conversationFrameRole } from "@/lib/roleFrames";
import type { FileEntry } from "@/lib/types";

import { CARD_DRAWN, cardLanes, dayText, goingOn, laneFace, overdueText, spanText, type CardFace, type FaceWords, type LaneFace } from "./cardFace";
import { laneState } from "./cardState";
import type { KanbanCard, KanbanFolded, KanbanMember } from "./kanbanModel";
import { valuesOf } from "./stageIdentity";

/*
 * Who worked on a task, on what, when and what came of it
 * (docs/design/board-rewrite/README.md, "The opened card"): the runs of each
 * pipeline and the conversations outside one, newest first. The opened card,
 * the large window's list and the phone's full screen draw this one model, and
 * the closed card its working rows and counts. Every field is a record's own;
 * one the records do not hold is null, and nothing is drawn in its place. Pure.
 */

/** How a run or a conversation stands. */
export type TalkState = "run" | "ask" | "wait" | "pause" | "back" | "fail" | "skip" | "done";

/** One row: a run of a stage, a review round, or a conversation outside a pipeline. */
export interface Talk {
  key: string;
  state: TalkState;
  /** The stage's name, or the conversation's role. */
  role: string;
  /** Which run of its stage this is, from the second on. */
  round: string | null;
  engine: string;
  model: string | null;
  /** On what, in a few words. A run of a stage has none on record. */
  subject: string | null;
  /** What it left behind; for one at work, its agent's own words about now. */
  result: string | null;
  startedMs: number | null;
  /** When the work in flight began; null for one that is not at work. */
  sinceMs: number | null;
  /** When it ended; null while it works and where no record says. */
  endedMs: number | null;
  /** The conversation it opens, or null while it has none. */
  conversation: { path: string | null; conversationId: string | null } | null;
  /** The conversation's identity, as an open reader names it. */
  identity: string | null;
  /** Its transcript, where this board carries it. */
  file: FileEntry | null;
  /** Set on a run of a stage. */
  stage: { pipeline: Pipeline; stage: PipelineStage; latest: boolean } | null;
}

/** What a pipeline does now: a few words, and what there is to add to them. */
export interface LaneNow { head: string; rest: string | null }

export interface LaneWork {
  id: string;
  face: LaneFace;
  pipeline: Pipeline;
  name: string;
  now: LaneNow;
  over: boolean;
  /** Its runs and review rounds, newest first. */
  runs: Talk[];
  /** Stages it has not reached, in their order. */
  ahead: Array<{ stage: PipelineStage; name: string }>;
}

export interface TaskWork {
  /** In the card's order, the ones the closed card draws a chain for before those that are over: a stopped merge is among the first. */
  lanes: LaneWork[];
  /** Conversations outside a pipeline, newest first. */
  loose: Talk[];
}

/** A conversation of the card, with a tile on the board or folded away from it. */
type Known = KanbanMember | KanbanFolded;
const loaded = (member: Known | undefined): FileEntry | null => (member && "stage" in member ? member.file : null);

const LIVE = new Set<PipelineStageAttempt["state"]>(["spawning", "running", "reviewing", "committing"]);

const msOf = (stamp: string | null | undefined): number | null => {
  const value = Date.parse(stamp ?? "");
  return Number.isFinite(value) ? value : null;
};

/** Newest first; a run that has not started stands above every one that has. */
function newestFirst(talks: Talk[]): Talk[] {
  return talks.map((talk, index) => ({ talk, index }))
    .sort((a, b) => (b.talk.startedMs ?? Infinity) - (a.talk.startedMs ?? Infinity) || b.index - a.index)
    .map(({ talk }) => talk);
}

/** The attempt a fail edge of this one activated: where its work went back to. */
export function sentBackTo(pipeline: Pipeline, stageId: string, n: number): string | null {
  for (const run of pipeline.runs) {
    if (run.attempts.some((attempt) => attempt.activatedBy?.edge === "fail" && attempt.activatedBy.stageId === stageId && attempt.activatedBy.attempt === n)) return run.stageId;
  }
  return null;
}

function runState(face: LaneFace, attempt: PipelineStageAttempt, current: boolean, member: Known | undefined, back: string | null): TalkState {
  const { pipeline } = face.summary;
  const held = pipeline.state === "paused";
  if (attempt.state === "skipped") return "skip";
  if (attempt.state === "pending") return "wait";
  if (LIVE.has(attempt.state) && !attempt.completedAt) {
    if (held || attempt.suspension?.stoppedAt) return "pause";
    /* The agent has finished and the lane publishes or queues after it. */
    if (attempt.state === "committing" && face.doing !== "run") return "done";
    if (member?.working || (current && face.doing === "run")) return "run";
    return current && face.doing === "ask" ? "ask" : "wait";
  }
  if (member?.working && !held) return "run";
  if (back || attempt.decisionRequested) return "back";
  if (attempt.state === "needs_decision") return current && face.doing === "ask" ? "ask" : "wait";
  return attempt.state === "failed" || attempt.verdict?.status === "fail" ? "fail" : "done";
}

function runsOf(words: FaceWords, card: WorkCard, face: LaneFace, members: ReadonlyMap<string, Known>): Talk[] {
  const { t } = words;
  const { pipeline } = face.summary;
  const names = stageNames(t, pipeline);
  const talks: Talk[] = [];
  for (const stage of pipeline.stages) {
    const own = (pipeline.runs.find((run) => run.stageId === stage.id)?.attempts ?? []).filter((attempt) => !attempt.historical);
    for (const [index, attempt] of own.entries()) {
      const target = attemptConversation(pipeline, stage.id, attempt);
      const conversation = target ? { path: target.agentPath ?? null, conversationId: target.conversationId ?? null } : null;
      const member = members.get(attempt.conversationId ?? "") ?? members.get(attempt.agentPath ?? "");
      const latest = index === own.length - 1;
      const back = sentBackTo(pipeline, stage.id, attempt.n);
      const state = runState(face, attempt, latest && pipeline.cursor?.stageId === stage.id, member, back);
      const startedMs = msOf(attempt.startedAt);
      const turn = member?.file.lastTurn;
      const ended = msOf(attempt.completedAt) ?? msOf(attempt.suspension?.stoppedAt)
        ?? (turn?.endedAt && startedMs !== null && turn.startedAt >= startedMs ? turn.endedAt : null);
      const said = stageResultLine(attempt);
      const values = valuesOf(attempt.effectiveRole ?? stage.effectiveRole);
      talks.push({
        key: `${pipeline.id}:${stage.id}:${attempt.n}`,
        state,
        role: names.get(stage.id) ?? stage.id,
        round: index ? t("taskWork.attempt", { n: index + 1 }) : null,
        engine: values.engine,
        model: values.model,
        subject: null,
        result: state === "run" ? member ? doingNow(words, member) : null
          : state === "back" && back ? [t("taskWork.backTo", { stage: names.get(back) ?? back }), said ? goingOn(said, words.locale) : null].filter(Boolean).join(": ")
          : state === "wait" && member && quiet(member) ? stateWord(words, member)
          : said ?? (state === "fail" || state === "skip" ? sentence(words, attemptStateLabel(t, state === "fail" ? "failed" : "skipped")) : null),
        startedMs,
        sinceMs: state === "run" ? startedMs : null,
        endedMs: state === "run" || state === "wait" || startedMs === null || ended === null || ended < startedMs ? null : ended,
        conversation,
        identity: member ? conversationIdentity(member.file) : conversation ? conversation.conversationId ?? conversation.path : null,
        file: loaded(member),
        stage: { pipeline, stage, latest },
      });
    }
  }
  /* The rounds of a review loop, from before a review was a stage of its own: each with a conversation the stage's run does not already open. */
  const opened = new Set(talks.flatMap(({ conversation }) => [conversation?.conversationId, conversation?.path].filter((key) => typeof key === "string")));
  for (const round of card.past) {
    const { conversation } = round;
    if (round.kind !== "round" || round.pipelineId !== pipeline.id) continue;
    if (![conversation.conversationId, conversation.path].some(Boolean) || opened.has(conversation.conversationId ?? "") || opened.has(conversation.path ?? "")) continue;
    const member = members.get(conversation.conversationId ?? "") ?? members.get(conversation.path ?? "");
    const file = member?.file;
    talks.push({
      key: round.key, state: round.state === "REQUEST_CHANGES" ? "back" : "done", role: names.get(round.stageId) ?? round.stageId, round: t("taskWork.round", { n: round.n }),
      engine: file?.engine ?? "codex", model: file?.model ?? null, subject: null, result: null, startedMs: round.atMs || null, sinceMs: null, endedMs: null,
      conversation, identity: file ? conversationIdentity(file) : conversation.conversationId ?? conversation.path, file: loaded(member), stage: null,
    });
  }
  return newestFirst(talks);
}

/** «Working on Build», «Paused for 40 min» and by whom, «Merge stopped 25 min ago» and why, «PR #421 merged today». */
export function laneNow({ t, locale }: Pick<FaceWords, "t" | "locale">, face: LaneFace): LaneNow {
  const here = face.places.find((place) => place.at === "here");
  if (!here) return { head: face.line, rest: null };
  if (!here.chip) return { head: face.stand ?? "", rest: goingOn(face.line, locale) || null };
  const stage = stageNames(t, face.summary.pipeline).get(here.chip.stage.id) ?? here.chip.stage.id;
  return face.doing === "run" ? { head: t("taskWork.workingOn", { stage }), rest: null } : { head: stage, rest: face.line || null };
}

/** The same on one line, after a pipeline's own name: a stage and a line without a colon of its own are joined by one. */
export function nowLine({ locale }: Pick<FaceWords, "locale">, { now, face }: Pick<LaneWork, "now" | "face">): string {
  if (!now.rest) return now.head;
  return `${now.head}${face.stand !== null || now.rest.includes(": ") ? "," : ":"} ${goingOn(now.rest, locale)}`;
}

type WorkCard = Pick<KanbanCard, "task" | "pipelines" | "members" | "folded" | "past">;

function looseTalk(words: FaceWords, card: Pick<WorkCard, "task">, member: Known): Talk {
  const { t } = words;
  const { file } = member;
  const taken = card.task?.assignments?.find((entry) => (entry.conversationId && entry.conversationId === file.conversationId) || (entry.path && entry.path === file.path));
  const startedMs = msOf(file.sessionStartedAt) ?? msOf(taken?.at) ?? file.lastTurn?.startedAt ?? null;
  const ended = file.lastTurn?.endedAt ?? file.lastAgentWorkAt ?? null;
  const need = "need" in member && member.needsYou ? member.need : null;
  /* An agent gone quiet over an open turn is alive: it waits, and has neither finished nor failed. */
  const state: TalkState = member.working || member.state === "working" ? "run" : need ? "ask" : member.state === "killed" ? "fail"
    : member.state === "stalled" || member.state === "limit" || member.state === "held" || member.state === "waiting" ? "wait" : "done";
  return {
    key: member.key,
    state,
    role: frameRoleName(t, conversationFrameRole({ file })),
    round: null,
    engine: file.engine,
    model: file.model ?? file.launchModel ?? null,
    subject: cleanTitle(file.title ?? "", 80) || t("kanban.untitledConversation"),
    result: state === "run" ? doingNow(words, member) : need ? needLabel(t, need) : state === "fail" || state === "wait" ? stateWord(words, member) : null,
    startedMs,
    /* A conversation taken up again works since this turn, not since it was first opened. */
    sinceMs: state === "run" ? (file.lastTurn?.endedAt === null ? file.lastTurn.startedAt : startedMs) : null,
    endedMs: state === "run" || startedMs === null || ended === null || ended < startedMs ? null : ended,
    conversation: { path: file.path, conversationId: file.conversationId ?? null },
    identity: conversationIdentity(file),
    file: loaded(member),
    stage: null,
  };
}

const sentence = ({ locale }: Pick<FaceWords, "locale">, line: string) => line.charAt(0).toLocaleUpperCase(locale) + line.slice(1);

/** What the scan sees of an open turn: its agent waits on a check, or has gone quiet. */
const quiet = (member: Known) => "activity" in member && (member.activity === "checking" || member.activity === "idle");
/** An agent at work in its own words, or that it waits on a check. */
const doingNow = (words: FaceWords, member: Known) => (quiet(member) ? stateWord(words, member) : member.latest);
const stateWord = (words: FaceWords, member: Known) => sentence(words, rowStateWord(words.t, { key: member.state, activity: "activity" in member ? member.activity : undefined }));

/** Everything the task's agents did, for an opened card, the window beside it and the phone's list. */
export function taskWork(words: FaceWords, card: WorkCard, lead: LaneFace | null = null): TaskWork {
  const members = new Map<string, Known>();
  for (const member of [...card.folded, ...card.members]) for (const key of [member.file.conversationId, member.file.path]) if (key) members.set(key, member);
  const lanes = card.pipelines.map((summary): LaneWork => {
    const { pipeline } = summary;
    const face = summary === lead?.summary ? lead : laneFace(words, summary);
    const over = pipelineEnded(pipeline);
    const names = stageNames(words.t, pipeline);
    const runs = runsOf(words, card, face, members);
    /* A stage whose run is under way, a paused one too, is a row and nothing still to come. */
    const open = new Set(runs.flatMap((talk) => (talk.stage?.latest && ["run", "ask", "wait", "pause"].includes(talk.state) ? [talk.stage.stage.id] : [])));
    const ahead = over ? [] : face.places.filter((place) => place.chip && !open.has(place.chip.stage.id) && (place.at === "ahead" || (place.at === "here" && !latestAttempt(pipeline, place.chip.stage.id))));
    return {
      id: pipeline.id, face, pipeline, name: pipelineTitle(words.t, pipeline), now: laneNow(words, face), over,
      runs,
      ahead: ahead.map((place) => ({ stage: place.chip!.stage, name: names.get(place.chip!.stage.id) ?? place.chip!.stage.id })),
    };
  }).sort((a, b) => Number(laneState(a.pipeline).owner === "done") - Number(laneState(b.pipeline).owner === "done"));
  const staged = new Set(lanes.flatMap((lane) => lane.runs.flatMap((talk) => (talk.identity ? [talk.identity] : []))));
  const loose = [...card.members, ...card.folded].filter((member) => !("stage" in member && member.stage) && !staged.has(conversationIdentity(member.file)) && !staged.has(member.file.path));
  return { lanes, loose: newestFirst(loose.map((member) => looseTalk(words, card, member))) };
}

/** Every conversation of the task in the order its list shows, each once: the order ‹ › walk in. */
export function talkOrder(work: TaskWork): Talk[] {
  const seen = new Set<string>();
  return [...work.lanes.flatMap((lane) => lane.runs), ...work.loose].filter((talk) => {
    if (!talk.identity || seen.has(talk.identity)) return false;
    seen.add(talk.identity);
    return true;
  });
}

/** Two names a reader would read as one. */
export const sameName = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/** A conversation's name in one line: its role, which try, and on what. */
export const talkName = (talk: Talk) => [[talk.role, talk.round].filter(Boolean).join(" "), talk.subject].filter(Boolean).join(", ");

/** A conversation and where it stands in the task's list, with its neighbours there; null for one the list does not hold. */
export function talkPlace(work: TaskWork, identity: string | null): { talk: Talk; n: number; count: number; previous: Talk | null; next: Talk | null } | null {
  const order = talkOrder(work);
  const at = order.findIndex((talk) => talk.identity === identity);
  return at < 0 ? null : { talk: order[at]!, n: at + 1, count: order.length, previous: order[at - 1] ?? null, next: order[at + 1] ?? null };
}

export interface ClosedWork {
  /** A chain per pipeline that is not over; with nothing under way, the one the state is about. */
  chains: LaneFace[];
  /** Conversations at work outside a pipeline, newest first, in the room the chains leave. */
  now: Talk[];
  /** Several things stand on the card, so each chain says its name. */
  several: boolean;
  /** The rows say who works and for how long, so the card's own line, which would only count them, gives way. */
  told: boolean;
  /** The card's own line only counts who works, which every row of the opened card says better. */
  counts: boolean;
  /** Work under way that found no room. */
  left: number;
  /** What is over beside work under way; zeros where nothing is under way. */
  finished: { pipelines: number; talks: number; failed: number };
}

/** What a closed card draws under its title. */
export function closedWork(words: FaceWords, card: WorkCard, face: CardFace, state: { answers: boolean; remote: boolean }): ClosedWork {
  const lanes = cardLanes(words, card, face);
  /* A row that is no task is one conversation, and its title already names it. */
  const outside = card.task ? [...card.members, ...card.folded].filter((member) => !("stage" in member && member.stage)) : [];
  const loose = outside.map((member) => looseTalk(words, card, member));
  /* Whom the board counts as working: a command left running is a row of the opened card only. */
  const working = newestFirst(loose.filter((_, index) => outside[index]!.working));
  const now = working.slice(0, CARD_DRAWN - lanes.open);
  const beside = lanes.open + now.length > 0;
  const counts = working.length > 0 && face.line !== null && face.doing === "run" && !state.answers && !state.remote && overdueText(words, card.task) === null;
  return {
    chains: now.length && !lanes.open ? [] : lanes.chains,
    now,
    several: lanes.open + now.length > 1,
    told: counts && now.length === working.length,
    counts,
    left: lanes.more + working.length - now.length,
    finished: beside ? { pipelines: lanes.over, talks: loose.filter((talk) => talk.state === "done").length, failed: loose.filter((talk) => talk.state === "fail").length } : { pipelines: 0, talks: 0, failed: 0 },
  };
}

/* ── Words ─────────────────────────────────────────────────────────────── */

/** «14:46» in the browser's zone, the same in both languages. Built by hand: a date formatter's first use costs a phone a frame or two of the press. */
export const clockOf = (ms: number) => {
  const at = new Date(ms);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
};

/** «9 min», or «for 19 min» while it works; null where no record gives an end. */
export function lengthText(words: FaceWords, talk: Pick<Talk, "startedMs" | "sinceMs" | "endedMs">): string | null {
  if (talk.sinceMs !== null) return words.t("taskWork.already", { span: spanText(words, words.nowMs - talk.sinceMs) });
  return talk.endedMs === null || talk.startedMs === null ? null : spanText(words, talk.endedMs - talk.startedMs);
}

/** The row in one sentence, for a screen reader. */
export function spokenTalk(words: FaceWords, talk: Talk): string {
  const { t, nowMs } = words;
  const day = talk.startedMs !== null && dayKey(talk.startedMs) !== dayKey(nowMs) ? `${dayText(words, talk.startedMs)}, ` : "";
  return [talk.role, talk.round, talk.subject, t(`taskWork.state.${talk.state}`), talk.startedMs === null ? null : t("taskWork.started", { time: `${day}${clockOf(talk.startedMs)}` }), lengthText(words, talk), talk.result]
    .filter(Boolean).join(", ");
}

export const dayKey = (ms: number) => new Date(ms).toDateString();

/** Rows under the day they started on, both newest first; a row with no start on record goes with the newest day. */
export function talkDays(talks: readonly Talk[], nowMs: number): Array<{ key: string; atMs: number; talks: Talk[] }> {
  const days: Array<{ key: string; atMs: number; talks: Talk[] }> = [];
  for (const talk of talks) {
    const atMs = talk.startedMs ?? days.at(-1)?.atMs ?? nowMs;
    const key = dayKey(atMs);
    const last = days.at(-1);
    if (last?.key === key) last.talks.push(talk);
    else days.push({ key, atMs, talks: [talk] });
  }
  return days;
}

/** The same last line reserves its place in the phone's early links. */
export function closedCounts(t: FaceWords["t"], { finished, left }: ClosedWork): string {
  const over = [finished.pipelines ? t("taskWork.pipelines", { count: finished.pipelines }) : null, finished.talks ? t("boardCard.conversations", { count: finished.talks }) : null].filter((part): part is string => part !== null);
  const what = over.length > 1 ? t("taskWork.and", { a: over[0]!, b: over[1]! }) : over[0];
  /* A conversation that ended without finishing is over, and it is never counted as finished. */
  const ended = what ? [t("taskWork.finished", { what }), finished.failed ? t("taskWork.unfinished", { count: finished.failed }) : null].filter(Boolean).join(", ")
    : finished.failed ? t("taskWork.notFinished", { what: t("boardCard.conversations", { count: finished.failed }) }) : null;
  return [left ? t("taskWork.moreOpen", { count: left }) : null, ended].filter(Boolean).join(". ");
}
