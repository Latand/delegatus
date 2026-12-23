"use client";

/* Variant 3, «Стрічка часу» / "Time track": every conversation is a bar on one
   time axis, so work that went on side by side stands one bar over another. A
   pipeline is a heading with all its bars in one line; opened, each run of a
   stage has a line of its own. In the window the track stands over the
   conversation and its bars are the way to the others. */

import { ChevronDown, ChevronRight } from "lucide-react";
import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { Task } from "../prototype/data";
import { say, talksOf, text } from "../prototype/say";
import { clock, dayName, dayOf, lengthOf, NOW, oldestFirst, newestFirst, roleOf, type Talk } from "./data";
import { LaneMark, LaneNow, Mark, Rest, Who, useOpen, usePress, useSettle, useWork, type StripProps, type WorkProps } from "./parts";

/* ── The axis ──────────────────────────────────────────────────────────── */

/** Space between two days, in pixels; a thin line stands in its middle. */
const NIGHT = 17;
/** A place on the axis: a share of its width and pixels on top. */
interface Place { share: number; px: number }
interface Day { from: number; left: Place; width: Place }
interface Axis { days: Day[]; at: (minute: number) => Place; marks: Array<{ at: Place; name: string; hour?: boolean; end?: boolean }> }

const css = ({ share, px }: Place) => `calc(${share * 100}% + ${px}px)`;
const between = (from: Place, to: Place): Place => ({ share: to.share - from.share, px: to.px - from.px });

/** One stretch per day, from its first start to its last end; the nights are left out. A short day keeps room for its name. */
function axisOf(talks: Talk[]): Axis {
  const spans: Array<{ from: number; to: number }> = [];
  for (const entry of oldestFirst(talks)) {
    const [last, to] = [spans.at(-1), entry.to ?? NOW];
    if (last && dayOf(entry.from) === dayOf(last.from)) last.to = Math.max(last.to, to); else spans.push({ from: entry.from, to });
  }
  const least = Math.min(0.24, 0.72 / spans.length);
  const worked = spans.reduce((sum, span) => sum + span.to - span.from, 0);
  const wished = spans.map((span) => Math.max(least, (span.to - span.from) / worked));
  const all = wished.reduce((sum, share) => sum + share, 0);
  const nights = (spans.length - 1) * NIGHT;
  /* A share is of what the nights leave. */
  const place = (share: number, before: number): Place => ({ share, px: before * NIGHT - nights * share });
  const starts = wished.map((_, index) => wished.slice(0, index).reduce((sum, share) => sum + share, 0) / all);
  const at = (minute: number) => {
    const index = Math.max(0, spans.findLastIndex((span) => span.from <= minute));
    const span = spans[index]!;
    return place(starts[index]! + (minute - span.from) / (span.to - span.from) * wished[index]! / all, index);
  };
  const days = spans.map((span) => ({ from: span.from, left: at(span.from), width: between(at(span.from), at(span.to)) }));
  if (spans.length > 1) return { days, at, marks: spans.map((span) => { const day = dayOf(span.from); return { at: at(span.from), name: day === 0 || day === -1 ? dayName(day) : text("19.12", "19 Dec") }; }) };
  const [{ from, to }] = spans as [{ from: number; to: number }];
  const step = to - from > 150 ? 60 : 15;
  const hours = Array.from({ length: Math.floor(to / step) - Math.ceil(from / step) + 1 }, (_, index) => (Math.ceil(from / step) + index) * step);
  return { days, at, marks: [...hours.map((minute) => ({ at: at(minute), name: clock(minute), hour: true })), { at: at(to), name: text("зараз", "now"), end: true }] };
}

function Track({ axis, children }: { axis: Axis; children: ReactNode }) {
  return (
    <span className="oc3-track">
      {axis.days.map((day, index) => <Fragment key={day.from}>{index ? <u style={{ left: css({ share: day.left.share, px: day.left.px - (NIGHT + 1) / 2 }) }} /> : null}<i style={{ left: css(day.left), width: css(day.width) }} /></Fragment>)}
      {children}
    </span>
  );
}

/** The shortest bar drawn (`min-width` in open-card.css); one that ends now stays inside the track. */
const LEAST = 5;
const place = (axis: Axis, entry: Talk) => ({ left: `min(${css(axis.at(entry.from))}, 100% - ${LEAST}px)`, width: css(between(axis.at(entry.from), axis.at(entry.to ?? NOW))) });

/** Runs now and whenever the element's width changes. */
function useFit(fit: (element: HTMLElement) => void) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    const run = () => fit(element);
    run();
    const watch = new ResizeObserver(run);
    watch.observe(element);
    return () => watch.disconnect();
  });
  return ref;
}

/** The least space between two printed names, in pixels. */
const CLEAR = 12;

/** Every hour and day whose printed name clears the names beside it, «зараз» first of all. */
function clearMarks(marks: HTMLElement) {
  const names = [...marks.querySelectorAll<HTMLElement>("span")];
  const now = names.find((name) => name.dataset.end !== undefined)?.getBoundingClientRect().left ?? Infinity;
  let edge = -Infinity;
  for (const name of names) {
    const box = name.getBoundingClientRect();
    const clear = name.dataset.end !== undefined || (box.left >= edge + CLEAR && box.right <= now - CLEAR);
    name.style.visibility = clear ? "" : "hidden";
    if (clear) edge = box.right;
  }
}

function Scale({ axis, children }: { axis: Axis; children: ReactNode }) {
  const ref = useFit(clearMarks);
  return (
    <div className="oc3-scale">
      <span className="oc3-title">{children}</span>
      <div className="oc3-marks" ref={ref}>{axis.marks.map((mark) => <span key={mark.name} data-end={mark.end ? "" : undefined} data-hour={mark.hour ? "" : undefined} style={mark.end ? undefined : { left: css(mark.at) }}>{mark.name}</span>)}</div>
    </div>
  );
}

/* ── In the card ───────────────────────────────────────────────────────── */

function Bar({ task, talk, axis }: { task: Task; talk: Talk; axis: Axis }) {
  return (
    <button {...usePress(task, talk)} className="oc3-row">
      <span className="oc-node"><Mark talk={talk} /></span>
      <span className="oc-line"><Who talk={talk} /> <span className="oc-about">{say(talk.about)}</span></span>
      <Track axis={axis}><b data-state={talk.state} style={place(axis, talk)} /></Track>
      <time>{clock(talk.from)}</time>
      <span className="oc-result">{say(talk.result)}</span>
      <span className="oc-long">{lengthOf(talk)}</span>
      <ChevronRight className="oc-go" aria-hidden />
    </button>
  );
}

/** A longer group keeps its newest rows and says how many stand before them. */
const WHOLE = 10;

function Bars({ task, talks, axis }: { task: Task; /** Newest first. */ talks: Talk[]; axis: Axis }) {
  const [whole, setWhole] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useSettle(ref, String(whole));
  const shown = whole || talks.length <= WHOLE + 1 ? talks : talks.slice(0, WHOLE);
  return (
    <div ref={ref}>
      {shown.map((entry) => <Bar key={entry.id} task={task} talk={entry} axis={axis} />)}
      {shown.length < talks.length ? <Rest talks={talks.slice(shown.length)} onOpen={() => setWhole(true)} /> : null}
    </div>
  );
}

export function Work3({ task, layout }: WorkProps) {
  const { ref, lanes, talks } = useWork(task);
  const [open, setOpen] = useState<Record<string, boolean>>(() => Object.fromEntries(lanes.map((lane) => [lane.id, lane.chain.doing === "run"])));
  useSettle(ref, JSON.stringify(open));
  const axis = axisOf(talks);
  const loose = newestFirst(talks.filter((entry) => entry.lane === null));
  return (
    <div ref={ref} className="oc-work oc3" data-layout={layout}>
      <Scale axis={axis}>{talksOf(talks.length)}</Scale>
      {lanes.map((lane) => {
        const own = oldestFirst(talks.filter((entry) => entry.lane === lane.id));
        const on = Boolean(open[lane.id]);
        return (
          <section key={lane.id} className="oc3-lane" data-oc-fold={lane.id} data-open={on ? "" : undefined}>
            <button type="button" className="oc3-head" aria-expanded={on} onClick={(event) => { event.stopPropagation(); setOpen({ ...open, [lane.id]: !on }); }}>
              <span className="oc-node"><LaneMark lane={lane} /></span>
              <b>{say(lane.name)}</b>
              {on ? null : <Track axis={axis}>{own.map((entry) => <b key={entry.id} data-state={entry.state} style={place(axis, entry)} />)}</Track>}
              <span className="oc3-now"><LaneNow lane={lane} /></span>
              <span className="oc-long">{talksOf(own.length)}</span><ChevronDown aria-hidden />
            </button>
            {on ? <Bars task={task} talks={newestFirst(own)} axis={axis} /> : null}
          </section>
        );
      })}
      {loose.length ? (
        <section className="oc3-lane" data-open="">
          {lanes.length ? <p className="oc3-loose">{text("Без конвеєра", "Outside a pipeline")}</p> : null}
          <Bars task={task} talks={loose} axis={axis} />
        </section>
      ) : null}
    </div>
  );
}

/* ── Over the conversation ─────────────────────────────────────────────── */

/** «Critic 2»: the role and which try, as short as a bar needs it. */
const shortOf = (talk: Talk) => [roleOf(talk), talk.round].filter(Boolean).join(" ");
const pointing = (talk: Talk, onPoint: StripProps["onPoint"]) => ({ onPointerEnter: () => onPoint(talk), onPointerLeave: () => onPoint(null), onFocus: () => onPoint(talk), onBlur: () => onPoint(null) });

/** A name stands in its bar when it fits there, else under it from the bar's left edge, moved only as far as its neighbour or the track's end asks. */
function nameBars(line: HTMLElement) {
  const track = line.getBoundingClientRect();
  let edge = track.left;
  for (const bar of line.querySelectorAll<HTMLElement>(".oc3-segment")) {
    const name = bar.firstElementChild as HTMLElement;
    const box = bar.getBoundingClientRect();
    const inside = name.offsetWidth + 10 <= box.width;
    name.dataset.at = inside ? "in" : "under";
    const left = Math.min(Math.max(box.left, edge), track.right - name.offsetWidth);
    name.style.left = inside ? "" : `${left - box.left}px`;
    if (!inside) edge = left + name.offsetWidth + 8;
  }
  line.toggleAttribute("data-under", Boolean(line.querySelector("[data-at=under]")));
}

function Segment({ task, talk, axis, onPoint }: StripProps & { talk: Talk; axis: Axis }) {
  return <button {...usePress(task, talk)} {...pointing(talk, onPoint)} className="oc3-segment" style={place(axis, talk)}><span>{shortOf(talk)}</span></button>;
}

function Segments({ task, own, axis, onPoint }: StripProps & { own: Talk[]; axis: Axis }) {
  const ref = useFit(nameBars);
  return (
    <div className="oc3-segments" ref={ref}><Track axis={axis}>
      {oldestFirst(own).map((talk) => <Segment key={talk.id} task={task} talk={talk} axis={axis} onPoint={onPoint} />)}
    </Track></div>
  );
}

/** One conversation on a line of its own, named at the left. */
function Single({ task, talk, axis, onPoint }: StripProps & { talk: Talk; axis: Axis }) {
  return (
    <button {...usePress(task, talk)} {...pointing(talk, onPoint)} className="oc3-line oc3-single">
      <span>{say(talk.about)}</span>
      <Track axis={axis}><b data-state={talk.state} style={place(axis, talk)} /></Track>
    </button>
  );
}

/**
 * The task's whole track, every bar named: a line for each pipeline, and as many
 * for the other conversations as went on side by side. A task with no pipeline
 * gives each conversation its line, because its roles alone would not tell them apart.
 */
export function Strip({ task, onPoint }: StripProps) {
  const { lanes, talks } = useWork(task);
  const { shown } = useOpen();
  const axis = axisOf(talks);
  const beside: Talk[][] = [];
  for (const entry of oldestFirst(talks.filter((one) => one.lane === null))) {
    const line = beside.find((row) => (row.at(-1)!.to ?? NOW) <= entry.from);
    if (line) line.push(entry); else beside.push([entry]);
  }
  const lines = [
    ...lanes.map((lane) => ({ id: lane.id, name: say(lane.name), own: talks.filter((entry) => entry.lane === lane.id) })),
    ...beside.map((own, index) => ({ id: `loose-${index}`, name: index ? "" : text("Без конвеєра", "Outside a pipeline"), own })),
  ];
  return (
    <div className="oc3-strip">
      <Scale axis={axis}>{text("Розмови задачі", "The task's conversations")}</Scale>
      {lanes.length ? lines.map((line) => (
        <div key={line.id} className="oc3-line" data-current={line.own.some((entry) => entry.id === shown) ? "" : undefined}>
          <span>{line.name}</span>
          <Segments task={task} own={line.own} axis={axis} onPoint={onPoint} />
        </div>
      )) : oldestFirst(talks).map((talk) => <Single key={talk.id} task={task} talk={talk} axis={axis} onPoint={onPoint} />)}
    </div>
  );
}
