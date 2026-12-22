"use client";

/* Variant 3, «Стрічка часу» / "Time track": every conversation is a bar on one
   time axis, so work that went on side by side stands one bar over another. A
   pipeline is a heading with all its bars in one line; opened, each run of a
   stage has a line of its own. In the window the track stands over the
   conversation and its bars are the way to the others. */

import { ChevronDown, ChevronRight } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import type { Task } from "../prototype/data";
import { say, talksOf, text } from "../prototype/say";
import { clock, dayName, dayOf, lengthOf, NOW, oldestFirst, newestFirst, type Talk } from "./data";
import { LaneMark, Mark, Rest, Who, spoken, useOpen, usePress, useSettle, useWork, type WorkProps } from "./parts";

/* ── The axis ──────────────────────────────────────────────────────────── */

/** Hours nobody worked in are left out of the axis; a gap stands for them. */
const IDLE = 60;
interface Span { from: number; to: number; left: number; width: number }
interface Axis { spans: Span[]; at: (minute: number) => number; marks: Array<{ left: number; name: string; end?: boolean }> }

function axisOf(talks: Talk[]): Axis {
  const busy: Array<{ from: number; to: number }> = [];
  for (const entry of oldestFirst(talks)) {
    const [last, to] = [busy.at(-1), entry.to ?? NOW];
    if (last && entry.from - last.to <= IDLE) last.to = Math.max(last.to, to); else busy.push({ from: entry.from, to });
  }
  const worked = busy.reduce((sum, span) => sum + span.to - span.from, 0);
  const gaps = busy.map((span, index) => index === 0 ? 0 : dayOf(span.from) === dayOf(busy[index - 1]!.from) ? worked * 0.03 : worked * 0.08);
  const whole = worked + gaps.reduce((sum, gap) => sum + gap, 0);
  let left = 0;
  const spans = busy.map((span, index) => {
    left += gaps[index]! / whole * 100;
    const drawn = { ...span, left, width: (span.to - span.from) / whole * 100 };
    left += drawn.width;
    return drawn;
  });
  const at = (minute: number) => {
    const span = spans.find((entry) => minute <= entry.to) ?? spans.at(-1)!;
    return span.left + (Math.max(minute, span.from) - span.from) / (span.to - span.from) * span.width;
  };
  const days = [...new Set(spans.map((span) => dayOf(span.from)))];
  const marks: Axis["marks"] = days.length > 1
    ? days.map((day) => ({ left: spans.find((span) => dayOf(span.from) === day)!.left, name: day === 0 || day === -1 ? dayName(day) : text("19.12", "19 Dec") }))
    : [];
  if (days.length === 1) {
    const [start, end] = [spans[0]!.from, spans.at(-1)!.to];
    const step = end - start > 150 ? 60 : 15;
    for (let minute = Math.ceil(start / step) * step; at(minute) < 78 && minute < end; minute += step) marks.push({ left: at(minute), name: clock(minute) });
    marks.push({ left: 100, name: text("зараз", "now"), end: true });
  }
  return { spans, at, marks };
}

function Track({ axis, children }: { axis: Axis; children: ReactNode }) {
  return (
    <span className="oc3-track">
      {axis.spans.map((span) => <i key={span.from} style={{ left: `${span.left}%`, width: `${span.width}%` }} />)}
      {children}
    </span>
  );
}

const place = (axis: Axis, entry: Talk) => ({ left: `${axis.at(entry.from)}%`, width: `${axis.at(entry.to ?? NOW) - axis.at(entry.from)}%` });

function Scale({ axis, children }: { axis: Axis; children: ReactNode }) {
  return (
    <div className="oc3-scale">
      <span className="oc3-title">{children}</span>
      <span className="oc3-marks">{axis.marks.map((mark) => <span key={mark.name} data-end={mark.end ? "" : undefined} data-hour={mark.name.includes(":") ? "" : undefined} style={mark.end ? undefined : { left: `${mark.left}%` }}>{mark.name}</span>)}</span>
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
  const days = new Set(talks.map((entry) => dayOf(entry.from))).size;
  return (
    <div ref={ref} className="oc-work oc3" data-layout={layout}>
      <Scale axis={axis}>{talksOf(talks.length)}{days > 1 ? <small>{text("перерви стиснуто", "breaks left out")}</small> : null}</Scale>
      {lanes.map((lane) => {
        const own = oldestFirst(talks.filter((entry) => entry.lane === lane.id));
        const on = Boolean(open[lane.id]);
        return (
          <section key={lane.id} className="oc3-lane" data-oc-fold={lane.id} data-open={on ? "" : undefined}>
            <button type="button" className="oc3-head" aria-expanded={on} onClick={(event) => { event.stopPropagation(); setOpen({ ...open, [lane.id]: !on }); }}>
              <span className="oc-node"><LaneMark lane={lane} /></span>
              <b>{say(lane.name)}</b>
              {on ? null : <Track axis={axis}>{own.map((entry) => <b key={entry.id} data-state={entry.state} style={place(axis, entry)} />)}</Track>}
              <span className="oc3-now">{say(lane.now)}{lane.ahead.length ? text(`, далі ${lane.ahead.join(", ")}`, `, next ${lane.ahead.join(", ")}`) : ""}</span>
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

function Segment({ task, talk, axis }: { task: Task; talk: Talk; axis: Axis }) {
  return <button {...usePress(task, talk)} className="oc3-segment" data-state={talk.state} title={spoken(talk)} style={place(axis, talk)} />;
}

/** The task's whole track in a few lines: one for each pipeline, and as many for the other conversations as went on side by side. */
export function Strip({ task }: { task: Task }) {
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
    ...beside.map((own, index) => ({ id: `loose-${index}`, name: index ? "" : lanes.length ? text("Без конвеєра", "Outside a pipeline") : text("Розмови", "Conversations"), own })),
  ];
  return (
    <div className="oc3-strip">
      <Scale axis={axis}>{text("Розмови задачі", "The task's conversations")}</Scale>
      {lines.map((line) => (
        <div key={line.id} className="oc3-line" data-current={line.own.some((entry) => entry.id === shown) ? "" : undefined}>
          <span>{line.name}</span>
          <span className="oc3-track">{axis.spans.map((span) => <i key={span.from} style={{ left: `${span.left}%`, width: `${span.width}%` }} />)}{line.own.map((entry) => <Segment key={entry.id} task={task} talk={entry} axis={axis} />)}</span>
        </div>
      ))}
    </div>
  );
}
