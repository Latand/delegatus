"use client";

import { ChevronDown, ChevronRight, CornerUpLeft, X } from "lucide-react";
import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { EngineMark } from "@/components/EngineMark";
import { useLocale } from "@/lib/i18n";
import { stageHeld } from "@/lib/pipelines/laneStanding";
import type { Pipeline, PipelineStage } from "@/lib/pipelines/types";

import { dayText, spanText, type CardDoing, type FaceWords } from "./cardFace";
import { identityTitle } from "./identityMarks";
import { CloseGlyph } from "./kanbanGlyphs";
import { glyphTier, modelGlyphKind, type GlyphMotion } from "./modelGlyph";
import { PlaceNode, StillDot } from "./StageChain";
import { StageGlyph } from "./StageGlyph";
import { stageIdentity } from "./stageIdentity";
import { stageDraftable } from "./stagesModel";
import { clockOf, dayKey, lengthText, nowLine, sameName, spokenTalk, talkDays, talkName, type LaneNow, type LaneWork, type Talk, type TaskWork } from "./taskWork";

/*
 * The work of an opened card (docs/design/board-rewrite/README.md, "The opened
 * card"): a fold per pipeline, the one that moves now open, then the
 * conversations outside a pipeline, or days where there is none. Newest first
 * throughout: what runs next stands over the newest run, and one line joins
 * them down to the oldest. A row says who, when, for how long and what came of
 * it, and a press opens its conversation. The desktop card, the phone's, the
 * large window's list and the phone's full screen all draw this.
 */

export interface TaskWorkPorts {
  onOpenTalk: (talk: Talk) => void;
  /** A stage that has not run opens its first message, where it still can be written. */
  onOpenStage?: (pipeline: Pipeline, stage: PipelineStage) => void;
}

export interface TaskWorkListProps extends TaskWorkPorts {
  work: TaskWork;
  words: FaceWords;
  /** `card` in the opened card; `list` beside the conversation, a name and a time a row; `sheet` on the phone's full screen, every row whole. */
  layout: "card" | "list" | "sheet";
  /** The card's title: a lone pipeline of the same name is not named twice. */
  title: string;
  /** The conversation on screen, by its identity. */
  current?: string | null;
  /** What a pipeline asks or offers: a question's form, a draft's Start. */
  under?: (pipeline: Pipeline) => ReactNode;
  /** The pipeline the card's state is about: open when none moves. */
  lead?: string | null;
  /** A finger gets the line of stages still to come as one press: on the phone every one of them opens on its pipeline's screen. */
  wholeNext?: boolean;
  /** The conversations open in the window, each with a × beside its row. */
  open?: ReadonlySet<string>;
  onClose?: (identity: string) => void;
}

/** A longer list keeps its newest rows and says how many stand below them. */
const WHOLE = { wide: 8, narrow: 3 } as const;
const MOVES = new Set<CardDoing>(["run", "publish", "queue", "ask"]);

/** One hidden row costs as much as the line that would count it. */
const cutAt = (length: number, limit: number) => (length > limit + 1 ? limit : length);

/** How a row stands: the dot of work, a ring, a tick, the turn back, a cross or a dash. The words are in the row's name. */
function TalkMark({ talk }: { talk: Talk }) {
  if (talk.state === "done" || talk.state === "skip") return <PlaceNode place={{ at: "past", end: talk.state === "done" ? "passed" : "skipped" }} />;
  if (talk.state === "back") return <CornerUpLeft className="wk-mark" data-state="back" aria-hidden />;
  if (talk.state === "fail") return <X className="wk-mark" data-state="fail" aria-hidden />;
  return <StillDot doing={talk.state} />;
}

/** The model that ran it, the role in bold and which try it was. */
export function TalkWho({ talk }: { talk: Talk }) {
  const live = talk.state === "run";
  const motion: GlyphMotion = live ? glyphTier(talk.engine, talk.file?.serviceTier) : talk.state === "pause" || talk.state === "wait" ? "waiting" : "still";
  return (
    <span className="wk-who">
      {modelGlyphKind(talk.engine, talk.model) ? <StageGlyph state={live ? "running" : talk.state === "pause" || talk.state === "wait" ? "pending" : "passed"} model={{ engine: talk.engine, model: talk.model ?? "" }} fallback="mark" badge={false} motion={motion} /> : <EngineMark engine={talk.engine} size={12} working={live} />}
      <b>{talk.role}</b>{talk.round ? <small>{talk.round}</small> : null}
    </span>
  );
}

function Row({ talk, words, layout, current, open, onOpenTalk, onClose, late, last }: { talk: Talk; /** Left out of a narrow card. */ late: boolean; /** The oldest of all: the line ends at its mark. */ last: boolean } & Pick<TaskWorkListProps, "words" | "layout" | "current" | "open" | "onOpenTalk" | "onClose">) {
  const { t } = useLocale();
  const list = layout === "list";
  const spoken = spokenTalk(words, talk);
  const shown = talk.identity !== null && talk.identity === current;
  const listed = talk.identity !== null && Boolean(open?.has(talk.identity));
  /* The stage's model in words, its effort and where it runs: its newest run speaks for all of that. */
  const runs = talk.stage?.latest ? identityTitle(t, stageIdentity(talk.stage.pipeline, talk.stage.stage)) : undefined;
  const held = talk.stage ? stageHeld(talk.stage.pipeline, "running") : false;
  const marks = {
    "data-talk": talk.key,
    "data-state": talk.state,
    "data-stage": talk.stage?.stage.id,
    "data-about": talk.subject ? "" : undefined,
    "data-stage-live": talk.stage && talk.state === "run" && !held ? "" : undefined,
    "data-member": talk.stage ? undefined : talk.file?.path,
    "data-open-agent-jump": listed ? talk.identity! : undefined,
  };
  const body = <>
    <span className="wk-node"><TalkMark talk={talk} /></span>
    <span className="wk-line"><TalkWho talk={talk} />{talk.subject ? <> <span className="wk-about">{talk.subject}</span></> : null}</span>
    <time>{talk.startedMs === null ? "" : clockOf(talk.startedMs)}</time>
    {list ? null : <>
      <span className="wk-result">{talk.result}</span>
      <span className="wk-long">{lengthText(words, talk)}</span>
      {talk.conversation ? <ChevronRight className="wk-go" aria-hidden /> : null}
    </>}
  </>;
  return (
    <li className="wk-item" data-late={late ? "" : undefined} data-last={last ? "" : undefined} data-current={shown ? "" : undefined} data-open-agent={listed ? talk.identity! : undefined}>
      {talk.conversation
        ? <button type="button" className="wk-row" {...marks} aria-label={spoken} aria-current={shown ? "true" : undefined} title={(list && talk.result) || runs} onClick={() => onOpenTalk(talk)}>{body}</button>
        : <div className="wk-row" {...marks} role="group" aria-label={spoken} title={runs}>{body}</div>}
      {listed && onClose ? <button type="button" className="or-x" data-open-agent-close={talk.identity!} aria-label={t("kanban.openAgents.close", { name: talkName(talk) })} title={t("kanban.openAgents.close", { name: talkName(talk) })} onClick={(event) => {
        /* The × goes with the agent it closed; its row stays and keeps the keyboard. */
        event.currentTarget.parentElement?.querySelector<HTMLElement>(".wk-row")?.focus({ preventScroll: true });
        onClose(talk.identity!);
      }}><CloseGlyph /></button> : null}
    </li>
  );
}

/** Rows newest first, a caption where another day begins, and one line for what a long list leaves out. */
function Rows({ talks, lane, days, ...props }: { talks: readonly Talk[]; lane?: LaneWork; /** The days are named by the folds around the rows. */ days: boolean } & TaskWorkListProps) {
  const { t } = useLocale();
  const { words, layout } = props;
  const [whole, setWhole] = useState(false);
  const from = useRef<number | null>(null);
  const ref = useRef<HTMLOListElement>(null);
  /* The line pressed is gone: the first row it gave way to takes the focus. */
  useLayoutEffect(() => {
    if (!whole || from.current === null) return;
    ref.current?.querySelectorAll<HTMLElement>(".wk-item > .wk-row")[from.current]?.focus({ preventScroll: true });
    from.current = null;
  }, [whole]);
  const all = whole || layout !== "card";
  const wide = all ? talks.length : cutAt(talks.length, WHOLE.wide);
  const narrow = all ? talks.length : cutAt(talks.length, WHOLE.narrow);
  const today = dayKey(words.nowMs);
  /* A row with no start on record stands with the newest day. */
  const dayAt = (index: number) => { const ms = talks[index]?.startedMs ?? null; return ms === null ? today : dayKey(ms); };
  const more = (cut: number, room: "wide" | "narrow") => {
    if (cut >= talks.length) return null;
    const rest = talks.slice(cut);
    const timed = rest.flatMap((talk) => (talk.startedMs === null ? [] : [talk.startedMs]));
    const when = (ms: number) => (dayKey(ms) === today ? clockOf(ms) : `${dayText(words, ms)}, ${clockOf(ms)}`);
    return (
      <li className="wk-rest" data-room={room}>
        <button type="button" data-more-talks={rest.length} onClick={() => { from.current = cut; setWhole(true); }}>
          <b>{t("taskWork.more", { talks: t("boardCard.conversations", { count: rest.length }) })}</b>
          {timed.length ? <span>{t("taskWork.span", { from: when(Math.min(...timed)), to: when(Math.max(...timed)) })}</span> : null}
        </button>
      </li>
    );
  };
  const ahead = lane?.ahead ?? [];
  const opens = ({ stage }: LaneWork["ahead"][number]) => Boolean(props.onOpenStage && stageDraftable(lane!.pipeline, stage.id));
  const firstOpen = props.wholeNext ? ahead.find(opens) : undefined;
  const next = <>{t("taskWork.next")} {ahead.map((place, index) => {
    const { stage, name } = place;
    const runs = identityTitle(t, stageIdentity(lane!.pipeline, stage));
    return <Fragment key={stage.id}>{index ? ", " : null}{!props.wholeNext && opens(place)
      ? <button type="button" data-stage={stage.id} aria-label={t("boardCard.stageAria", { stage: name })} title={runs} onClick={() => props.onOpenStage!(lane!.pipeline, stage)}>{name}</button>
      : <span data-stage={stage.id} title={runs}>{name}</span>}</Fragment>;
  })}</>;
  return (
    <ol ref={ref} className="wk-rows" data-full-chain={lane?.id} data-chained={lane ? "" : undefined}>
      {ahead.length ? (
        <li className="wk-ahead" data-ahead="">
          <span className="wk-node"><PlaceNode place={{ at: "ahead", end: null }} /></span>
          {firstOpen ? <button type="button" onClick={() => props.onOpenStage!(lane!.pipeline, firstOpen.stage)}>{next}</button> : <span>{next}</span>}
        </li>
      ) : null}
      {talks.slice(0, wide).map((talk, index) => {
        const caption = days && talk.startedMs !== null && dayAt(index) !== (index ? dayAt(index - 1) : today) ? dayText(words, talk.startedMs) : null;
        const late = index >= narrow;
        return <Fragment key={talk.key}>
          {caption ? <li className="wk-day" data-late={late ? "" : undefined}>{sentence(caption, words)}</li> : null}
          <Row talk={talk} late={late} last={index === talks.length - 1} {...props} />
        </Fragment>;
      })}
      {more(narrow, "narrow")}
      {more(wide, "wide")}
    </ol>
  );
}

const sentence = (line: string, { locale }: FaceWords) => line.charAt(0).toLocaleUpperCase(locale) + line.slice(1);

function Fold({ id, open, onToggle, mark, name, now, state, count, children, ...marks }: { id: string; open: boolean; onToggle: () => void; mark: ReactNode; name: string | null; now?: string; /** What heads a fold with no name of its own. */ state?: LaneNow; count: number; children: ReactNode; "data-doing"?: CardDoing; "data-halt"?: string }) {
  const { t } = useLocale();
  return (
    <section className="wk-fold" data-work-fold={id} data-open={open ? "" : undefined} {...marks}>
      <h4>
        <button type="button" className="wk-head" aria-expanded={open} onClick={onToggle}>
          <span className="wk-node">{mark}</span>
          <span className="wk-name">{name ? <b>{name}</b> : null}{now ? <span className="wk-now">{now}</span> : null}{state ? <span className="wk-now" data-state=""><b>{state.head}</b>{state.rest ? <> <span>{state.rest}</span></> : null}</span> : null}</span>
          {count ? <span className="wk-count">{t("boardCard.conversations", { count })}</span> : <span />}
          <ChevronDown aria-hidden />
        </button>
      </h4>
      {open ? children : null}
    </section>
  );
}

const talksIn = (talks: readonly Talk[]) => talks.filter((talk) => talk.conversation).length;

export function TaskWorkList(props: TaskWorkListProps) {
  const { work, words, layout, title, current = null, under, lead = null } = props;
  const { lanes, loose } = work;
  const { t } = useLocale();
  /* Only what the operator folded or unfolded is kept: a pipeline that starts to move opens by itself. */
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  if (!lanes.length && !loose.length) return null;
  const list = layout === "list";
  const holds = (talks: readonly Talk[]) => current !== null && talks.some((talk) => talk.identity === current);
  const moving = lanes.some((lane) => !lane.over && MOVES.has(lane.face.doing));
  const alone = lanes.length === 1 && !loose.length;
  const fold = (id: string, first: boolean) => {
    const open = chosen[id] ?? first;
    return { id, open, onToggle: () => setChosen({ ...chosen, [id]: !open }) };
  };
  const total = lanes.reduce((sum, lane) => sum + talksIn(lane.runs), 0) + loose.length;
  const looseMark = (talks: readonly Talk[]) => <StillDot doing={talks.some((talk) => talk.state === "run") ? "run" : talks.some((talk) => talk.state === "ask") ? "ask" : "done"} />;
  const days = lanes.length ? [] : talkDays(loose, words.nowMs);
  /* The line above counts everything, so a lone group says no number of its own. */
  const single = !list && lanes.length + (lanes.length && loose.length ? 1 : 0) + days.length === 1;
  const talks = t("boardCard.conversations", { count: total });
  const pipelines = t("taskWork.pipelines", { count: lanes.length });
  /* One conversation has no order to announce. */
  const counted = lanes.length > 1 ? total > 1 ? t("taskWork.newestPipelines", { pipelines }) : pipelines : total > 1 ? t("taskWork.newestTalks", { talks }) : total ? talks : pipelines;
  return (
    <section className="wk" data-task-agents="" data-layout={layout} aria-label={t("taskWork.list")}>
      {list ? null : (
        <p className="wk-columns">
          <span>{counted}</span>
          {total ? <span>{t("taskWork.columns")}</span> : null}
        </p>
      )}
      {lanes.map((lane) => {
        const { doing } = lane.face;
        const settled = lane.over && doing === "done";
        const named = !sameName(lane.name, title);
        return (
          <Fold key={lane.id} {...fold(lane.id, holds(lane.runs) || alone || (!lane.over && (MOVES.has(doing) || (!moving && lead === lane.id))))} data-doing={doing} data-halt={lane.face.places.find((place) => place.at === "here")?.halt ?? undefined}
            mark={settled && lane.pipeline.state !== "closed" ? <PlaceNode place={{ at: "past", end: "passed" }} /> : <StillDot doing={doing} />} name={named ? lane.name : null} now={named && !list ? nowLine(words, lane) : undefined} state={named ? undefined : lane.now} count={single ? 0 : talksIn(lane.runs)}>
            {under?.(lane.pipeline)}
            <Rows {...props} talks={lane.runs} lane={lane} days />
          </Fold>
        );
      })}
      {lanes.length && loose.length ? (
        <Fold {...fold("loose", true)} mark={looseMark(loose)} name={t("taskWork.outside")} count={loose.length}><Rows {...props} talks={loose} days /></Fold>
      ) : null}
      {days.map(({ key, atMs, talks }, index) => {
        const working = talks.filter((talk) => talk.state === "run").length;
        const failed = talks.filter((talk) => talk.state === "fail").length;
        const spent = talks.reduce((sum, talk) => sum + (talk.endedMs !== null && talk.startedMs !== null ? talk.endedMs - talk.startedMs : 0), 0);
        const started = talks.at(-1)!.startedMs;
        const now = working ? t("taskWork.workingNow", { count: working }) : [
          started === null ? null : t("taskWork.since", { time: clockOf(started) }),
          failed ? t("taskWork.unfinished", { count: failed }) : spent ? t("taskWork.inAll", { span: spanText(words, spent) }) : null,
        ].filter(Boolean).join(", ");
        return <Fold key={key} {...fold(key, index === 0 || holds(talks))} mark={looseMark(talks)} name={sentence(dayText(words, atMs), words)} now={list ? undefined : now} count={single ? 0 : talks.length}><Rows {...props} talks={talks} days={false} /></Fold>;
      })}
    </section>
  );
}

/** A conversation at work outside a pipeline, on a line of the closed card. It is a fact there; the card's own press opens the list. */
export function WorkingTalk({ talk, words, dot }: { talk: Talk; words: FaceWords; /** The card's own dot, where this line is its state. */ dot?: ReactNode }) {
  return (
    <p className="wk-working" data-working-talk={talk.identity ?? talk.key}>
      {dot ?? <StillDot doing="run" />}<TalkWho talk={talk} />{talk.subject ? <span className="wk-about">{talk.subject}</span> : null}<span className="wk-long">{lengthText(words, talk)}</span>
    </p>
  );
}
