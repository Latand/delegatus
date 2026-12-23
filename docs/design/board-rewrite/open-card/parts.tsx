"use client";

/* What the three opened cards share: the row of one conversation, the closed
   card for several pipelines and for conversations alone, and the menu. */

import { ChevronRight, CornerUpLeft, ListTree, Pause, Play, RotateCcw, Workflow, X } from "lucide-react";
import { createContext, useContext, useEffect, useRef, type ReactNode, type RefObject } from "react";

import type { Task } from "../prototype/data";
import type { Layout } from "../prototype/frame";
import { chainMenu } from "../prototype/menus";
import { ModelMark, Node, type Groups } from "../prototype/parts";
import { say, talksOf, text } from "../prototype/say";
import { LongChain, TallChain } from "../prototype/variant1";
import { WORK, atWork, clock, lanesOf, lengthOf, newestFirst, roleOf, roundOf, STATE_WORDS, type Lane, type Talk } from "./data";

/* ── Opening a conversation ────────────────────────────────────────────── */

export interface Opening { /** The conversation in the window. */ shown: string | null; show: (task: Task, talk: Talk) => void }
export const Open = createContext<Opening>({ shown: null, show: () => {} });
export const useOpen = () => useContext(Open);

/** What a variant draws of one task's work: in the card, or beside the conversation in the window. */
export interface WorkProps { task: Task; layout: Layout | "list" }

/** The track over the conversation; it tells the window which bar is pointed at. */
export interface StripProps { task: Task; onPoint: (talk: Talk | null) => void }

/** A fold that opened or closed changes what stands at the column's foot, so the column settles on whole lines again. */
export function useSettle(ref: RefObject<HTMLElement | null>, key: string) {
  useEffect(() => { ref.current?.closest(".br-body")?.dispatchEvent(new Event("scroll")); }, [ref, key]);
}

/* ── One conversation ──────────────────────────────────────────────────── */

/** How a conversation stands: a tick, the task's dot, a ring, the turn back, or a cross. The words are in its row's name and result. */
export function Mark({ talk }: { talk: Talk }) {
  if (talk.state === "done") return <Node state="done" />;
  if (talk.state === "back") return <CornerUpLeft className="oc-mark" data-state="back" aria-hidden />;
  if (talk.state === "fail") return <X className="oc-mark" data-state="fail" aria-hidden />;
  return <span className="oc-dot" data-doing={talk.state} aria-hidden />;
}

export function Who({ talk }: { talk: Talk }) {
  return (
    <span className="oc-who">
      <ModelMark stage={{ name: roleOf(talk), engine: talk.engine, model: talk.model, state: talk.state === "run" ? "run" : talk.state === "pause" ? "pause" : "done" }} />
      <b>{roleOf(talk)}</b>{talk.round ? <small>{roundOf(talk)}</small> : null}
    </span>
  );
}

export const spoken = (talk: Talk) => [roleOf(talk), roundOf(talk), say(talk.about), say(STATE_WORDS[talk.state]), `${text("початок", "started")} ${clock(talk.from)}`, lengthOf(talk), say(talk.result)].filter(Boolean).join(", ");

/** Every row opens its conversation, so a press anywhere on it does. */
export function usePress(task: Task, talk: Talk) {
  const { show, shown } = useOpen();
  return {
    type: "button" as const,
    "data-oc-talk": talk.id,
    "data-state": talk.state,
    "aria-label": spoken(talk),
    "aria-current": shown === talk.id ? "true" as const : undefined,
    onClick: (event: React.MouseEvent) => { event.stopPropagation(); show(task, talk); },
  };
}

/** Who, on what, when and how long; under it, the result. `lead` is the variant's own mark at the left. */
export function Row({ task, talk, lead, name, list = false }: { task: Task; talk: Talk; lead?: ReactNode; /** Its pipeline, on the first row after another one's. */ name?: string; list?: boolean }) {
  return (
    <button {...usePress(task, talk)} className="oc-row" data-list={list ? "" : undefined}>
      {lead ?? <span className="oc-node"><Mark talk={talk} /></span>}
      <span className="oc-line"><Who talk={talk} /> <span className="oc-about">{say(talk.about)}</span></span>
      <time>{clock(talk.from)}</time>
      <span className="oc-result">{list ? null : say(talk.result)}{name ? <span className="oc-lane-name">{name}</span> : null}</span>
      <span className="oc-long">{lengthOf(talk)}</span>
      {list ? null : <ChevronRight className="oc-go" aria-hidden />}
    </button>
  );
}

/** What the two figures at the right of every row are. */
export function Columns({ children }: { children: ReactNode }) {
  return <p className="oc-columns"><span>{children}</span><span>{text("початок, тривалість", "start, length")}</span></p>;
}

/** The rest of a long list: how many, from when, and one press to see them where they belong. */
export function Rest({ talks, onOpen, children }: { talks: Talk[]; onOpen: () => void; children?: ReactNode }) {
  const sorted = newestFirst(talks);
  const [from, to] = [clock(sorted.at(-1)!.from), clock(sorted[0]!.from)];
  return (
    <button type="button" className="oc-rest" data-oc-rest={talks.length} onClick={(event) => { event.stopPropagation(); onOpen(); }}>
      {children}<b>{text(`Ще ${talksOf(talks.length)}`, `${talks.length} more`)}</b><span>{text(`з ${from} до ${to}`, `from ${from} to ${to}`)}</span>
    </button>
  );
}

/* ── The closed card, one for all three ────────────────────────────────── */

/** A conversation at work, on one line of the closed card. It is a fact there; the card's own press opens the list. */
function Working({ talk }: { talk: Talk }) {
  return (
    <p className="oc-now"><span className="oc-dot" data-doing="run" aria-hidden /><Who talk={talk} /><span>{say(talk.about)}</span><span className="oc-long">{lengthOf(talk)}</span></p>
  );
}

const DRAWN = 3;

/**
 * The closed card draws what is not over: every pipeline that runs or waits as
 * its own chain under its name, then the conversations at work outside them.
 * At most three stand there; the rest, and what is over, are one line of counts.
 */
export function Closed({ task, layout, tokens }: { task: Task; layout: Layout; tokens: ReactNode }) {
  const { lanes, talks } = WORK[task.id]!;
  const wide = layout === "wide";
  const open = lanes.filter((lane) => lane.chain.doing !== "done");
  const loose = newestFirst(atWork(talks).filter((entry) => entry.lane === null));
  const past = talks.filter((entry) => entry.lane === null && entry.to !== null);
  const failed = past.filter((entry) => entry.state === "fail").length;
  const over = { lanes: lanes.length - open.length, talks: past.length - failed };
  const chains = open.slice(0, DRAWN);
  const now = loose.slice(0, DRAWN - chains.length);
  const more = open.length + loose.length - chains.length - now.length;
  const words = [over.lanes ? lanesOf(over.lanes) : "", over.talks ? talksOf(over.talks) : ""].filter(Boolean).join(text(" і ", " and "));
  /* A conversation that ended without finishing is over, and it is never counted as finished. */
  const ended = words ? text(`Завершено: ${words}`, `Finished: ${words}`) + (failed ? text(`, ${failed} не завершено`, `, ${failed} not finished`) : "") : failed ? text(`Не завершено: ${talksOf(failed)}`, `Not finished: ${talksOf(failed)}`) : "";
  const counts = [more ? text(`Ще ${more} не завершено`, `${more} more not finished`) : "", ended].filter(Boolean).join(". ");
  const chain = (lane: Lane) => wide ? <LongChain task={lane.chain} /> : <TallChain task={lane.chain} tokens={null} wide />;
  return (
    <div className="oc-closed" data-layout={layout}>
      {chains.map((lane) => <div key={lane.id} className="oc-closed-lane"><p className="oc-closed-name">{say(lane.name)}</p>{chain(lane)}</div>)}
      {now.length ? <div className="oc-closed-loose">{now.map((entry) => <Working key={entry.id} talk={entry} />)}</div> : null}
      {counts ? <p className="oc-over">{counts}</p> : null}
      {wide || !task.stages ? null : tokens}
    </div>
  );
}

/** A pipeline's state in its heading: the settled dot, or a tick when it is over. */
export function LaneMark({ lane }: { lane: Lane }) {
  return lane.chain.doing === "done" ? <Node state="done" /> : <span className="oc-dot" data-doing={lane.chain.doing} aria-hidden />;
}

/** What a pipeline does and what comes next; a second line starts with what comes next. */
export function LaneNow({ lane }: { lane: Lane }) {
  return <><span className="oc-step">{say(lane.now)}{lane.ahead.length ? "," : ""}</span>{lane.ahead.length ? <> <span className="oc-step">{text("далі", "next")} {lane.ahead.join(", ")}</span></> : null}</>;
}

/** With several pipelines the menu's first group names each one that is not over; its actions drop open under it. */
export function workMenu(task: Task): Groups {
  const open = (WORK[task.id]?.lanes ?? []).filter((lane) => lane.chain.doing !== "done");
  const [own, ...rest] = chainMenu(task);
  if (open.length < 2) return [own!, ...rest];
  return [open.map((lane) => ({
    icon: Workflow, name: say(lane.short), inside: [
      lane.chain.doing === "pause" ? { icon: Play, name: text("Продовжити", "Resume") } : { icon: Pause, name: text("Поставити на паузу", "Pause") },
      { icon: ListTree, name: text("Відкрити етапи", "Open stages") },
      { icon: RotateCcw, name: text("Повторити або пропустити", "Retry or skip") },
    ],
  })), ...rest.map((group) => group.filter((entry) => entry.tone !== "danger"))];
}

export function useWork(task: Task) {
  const ref = useRef<HTMLDivElement>(null);
  return { ref, ...WORK[task.id]! };
}
