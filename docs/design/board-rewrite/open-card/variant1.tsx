"use client";

/* Variant 1, «Конвеєри» / "Pipelines": the chosen chain, one per pipeline. A
   pipeline is a heading that folds; the one that moves now is open and stands
   as the chain the operator chose, every run of a stage on its own row.
   Conversations outside a pipeline follow in a fold of their own, or by day
   when the task has nothing else. */

import { ChevronDown } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { Node } from "../prototype/parts";
import { say, talksOf, text } from "../prototype/say";
import { atWork, clock, dayName, dayOf, lanesOf, length, newestFirst, NOW, oldestFirst, type Lane, type Talk } from "./data";
import { Columns, LaneMark, Rest, Row, useOpen, useSettle, useWork, type WorkProps } from "./parts";

/** A pipeline of more rows than this keeps its newest and says how many stand before them. On the phone that leaves the stage at work on the first screen. */
const WHOLE = { wide: 8, narrow: 3, phone: 3, list: 99 } as const;

function Fold({ id, open, onToggle, mark, name, now, n, children }: { id: string; open: boolean; onToggle: () => void; mark: ReactNode; name: string; now?: string; n: number; children: ReactNode }) {
  return (
    <section className="oc1-fold" data-oc-fold={id} data-open={open ? "" : undefined}>
      <button type="button" className="oc1-head" aria-expanded={open} onClick={(event) => { event.stopPropagation(); onToggle(); }}>
        <span className="oc-node">{mark}</span>
        <span className="oc1-name"><b>{name}</b>{now ? <span>{now}</span> : null}</span>
        <span className="oc1-count">{talksOf(n)}</span><ChevronDown aria-hidden />
      </button>
      {open ? children : null}
    </section>
  );
}

/** A day or a loose group: the dot of work while somebody works, else the dot of what is over. One conversation's cross stays on its own row. */
const GroupMark = ({ talks }: { talks: Talk[] }) => <span className="oc-dot" data-doing={atWork(talks).length ? "run" : "done"} aria-hidden />;

function Chain({ task, lane, talks, layout }: WorkProps & { lane: Lane; talks: Talk[] }) {
  const [whole, setWhole] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useSettle(ref, String(whole));
  const row = oldestFirst(talks);
  const cut = whole ? 0 : Math.max(0, row.length - WHOLE[layout]);
  return (
    <div className="oc1-chain" ref={ref}>
      {cut ? <Rest talks={row.slice(0, cut)} onOpen={() => setWhole(true)}><span className="oc-node"><Node state="done" /></span></Rest> : null}
      {row.slice(cut).map((entry) => <Row key={entry.id} task={task} talk={entry} list={layout === "list"} />)}
      {lane.ahead.length ? <p className="oc1-ahead"><span className="oc-node"><Node state="todo" /></span>{text("Далі", "Next")} {lane.ahead.join(", ")}</p> : null}
    </div>
  );
}

export function Work1({ task, layout }: WorkProps) {
  const { ref, lanes, talks } = useWork(task);
  const { shown } = useOpen();
  const list = layout === "list";
  const byDay = !lanes.length;
  /* A chain reads downwards, so beside one every group does; days alone stand newest first. */
  const loose = (byDay ? newestFirst : oldestFirst)(talks.filter((entry) => entry.lane === null));
  /* What moves now is open; in the window, also the group of the conversation shown. */
  const home = talks.find((entry) => entry.id === shown);
  const [open, setOpen] = useState<Record<string, boolean>>(() => ({
    ...Object.fromEntries(lanes.map((lane) => [lane.id, lane.chain.doing === "run"])),
    loose: true, "0": true,
    ...(home ? { [home.lane ?? (byDay ? String(dayOf(home.from)) : "loose")]: true } : {}),
  }));
  const fold = (id: string) => ({ id, open: Boolean(open[id]), onToggle: () => setOpen({ ...open, [id]: !open[id] }) });
  useSettle(ref, JSON.stringify(open));
  const rows = (entries: Talk[]) => <div className="oc1-loose">{entries.map((entry) => <Row key={entry.id} task={task} talk={entry} list={list} />)}</div>;
  const days = [...new Set(loose.map((entry) => dayOf(entry.from)))];
  return (
    <div ref={ref} className="oc-work oc1" data-layout={layout}>
      {list ? null : <Columns>{byDay ? text(`${talksOf(talks.length)}, новіші вгорі`, `${talksOf(talks.length)}, newest first`) : text(`${lanesOf(lanes.length)}, розмови за часом`, `${lanesOf(lanes.length)}, each in order of time`)}</Columns>}
      {lanes.map((lane) => {
        const own = talks.filter((entry) => entry.lane === lane.id);
        return <Fold key={lane.id} {...fold(lane.id)} mark={<LaneMark lane={lane} />} name={say(lane.name)} now={list ? undefined : say(lane.now)} n={own.length}><Chain task={task} lane={lane} talks={own} layout={layout} /></Fold>;
      })}
      {byDay ? days.map((day) => {
        const own = loose.filter((entry) => dayOf(entry.from) === day);
        const busy = atWork(own).length;
        const sum = own.reduce((total, entry) => total + (entry.to ?? NOW) - entry.from, 0);
        const failed = own.filter((entry) => entry.state === "fail");
        const since = `${text("з", "from")} ${clock(own.at(-1)!.from)}`;
        return (
          <Fold key={day} {...fold(String(day))} mark={<GroupMark talks={own} />} name={dayName(day)} n={own.length}
            now={list ? undefined : busy ? text(`${busy} працюють зараз`, `${busy} working now`) : failed.length ? text(`${since}, ${failed.length} не завершено`, `${since}, ${failed.length} not finished`) : text(`${since}, разом ${length(sum)}`, `${since}, ${length(sum)} in all`)}>{rows(own)}</Fold>
        );
      }) : loose.length ? (
        <Fold {...fold("loose")} mark={<GroupMark talks={loose} />} name={text("Без конвеєра", "Outside a pipeline")} n={loose.length}>{rows(loose)}</Fold>
      ) : null}
    </div>
  );
}
