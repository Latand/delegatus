"use client";

/* Variant 2, «Хронологія» / "Chronology": one list, newest first. The
   pipelines stand above it as the heads of thin rails; a rail runs down
   through the list and every conversation sits on the rail of its pipeline.
   Pressing a pipeline leaves only its rows. */

import { ListFilter } from "lucide-react";
import { useState } from "react";

import { say, talksOf, text } from "../prototype/say";
import { dayName, dayOf, newestFirst, type Talk } from "./data";
import { Columns, LaneMark, LaneNow, Mark, Rest, Row, useOpen, useSettle, useWork, type WorkProps } from "./parts";

const SHOWN = { wide: 8, narrow: 6, phone: 6, list: 99 } as const;
const STEP = 12;

/** The rails that pass a line, and the mark that sits on one of them. */
function Rails({ through, from, to, at, children }: { through: number[]; /** A rail that begins here. */ from?: number; /** A rail that ends here. */ to?: number; at: number; children?: React.ReactNode }) {
  return (
    <span className="oc2-rails" aria-hidden>
      {through.map((rail) => <i key={rail} data-part={rail === from ? "from" : rail === to ? "to" : undefined} style={{ left: rail * STEP + 3 }} />)}
      {children ? <span style={{ left: at * STEP - 2 }}>{children}</span> : null}
    </span>
  );
}

export function Work2({ task, layout }: WorkProps) {
  const { ref, lanes, talks } = useWork(task);
  const { shown } = useOpen();
  const [only, setOnly] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  useSettle(ref, `${only}:${whole}`);
  const list = layout === "list";
  const all = newestFirst(talks);
  const picked = only === null ? all : all.filter((entry) => (entry.lane ?? "loose") === only);
  const limit = whole || only !== null ? picked.length : SHOWN[layout];
  /* One conversation is never hidden behind a line that would take its place. */
  const rows = picked.length - limit < 2 ? picked : picked.slice(0, limit);
  const rest = picked.slice(rows.length);
  const loose = talks.filter((entry) => entry.lane === null);
  const railOf = (entry: Talk) => entry.lane === null ? lanes.length : lanes.findIndex((lane) => lane.id === entry.lane);
  /** The last of the picked rows on each rail: a rail runs from its pipeline's name down to there. */
  const ends = lanes.map((lane) => picked.findLastIndex((entry) => entry.lane === lane.id));
  const passing = (index: number) => ends.flatMap((end, rail) => end >= index ? [rail] : []);
  const width = lanes.length ? (lanes.length + 1) * STEP + 2 : 18;
  const today = talks.every((entry) => dayOf(entry.from) === 0);
  const pick = (id: string) => (event: React.MouseEvent) => { event.stopPropagation(); setOnly(only === id ? null : id); };
  const total = only === null ? talksOf(talks.length) : text(`${rows.length} з ${talksOf(talks.length)}`, `${rows.length} of ${talksOf(talks.length)}`);
  return (
    <div ref={ref} className="oc-work oc2" data-layout={layout} style={{ "--rails": `${width}px` } as React.CSSProperties}>
      {list ? null : <Columns>{total}{today ? text(" за сьогодні", " today") : ""}{text(", новіші вгорі", ", newest first")}</Columns>}
      {lanes.length ? (
        <div className="oc2-heads" role="group" aria-label={text("Показати один конвеєр", "Show one pipeline")}>
          {lanes.map((lane, index) => (
            <button key={lane.id} type="button" className="oc2-head" data-oc-only={lane.id} aria-pressed={only === lane.id} onClick={pick(lane.id)}>
              <Rails through={lanes.flatMap((_, rail) => rail <= index && ends[rail]! >= 0 ? [rail] : [])} from={index} at={index}><LaneMark lane={lane} /></Rails>
              <b>{list ? say(lane.short) : say(lane.name)}</b>
              {list ? null : <span><LaneNow lane={lane} /></span>}
              <em>{list ? talks.filter((entry) => entry.lane === lane.id).length : talksOf(talks.filter((entry) => entry.lane === lane.id).length)}</em><ListFilter aria-hidden />
            </button>
          ))}
          {loose.length ? (
            <button type="button" className="oc2-head" data-oc-only="loose" aria-pressed={only === "loose"} onClick={pick("loose")}>
              <Rails through={passing(0)} at={lanes.length} /><b>{text("Без конвеєра", "Outside a pipeline")}</b><em>{list ? loose.length : talksOf(loose.length)}</em><ListFilter aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}
      {lanes.length ? <div className="oc2-gap"><Rails through={passing(0)} at={0} /></div> : null}
      <div className="oc2-list">
        {rows.map((entry, index) => {
          const rail = railOf(entry);
          const day = !today && (index === 0 || dayOf(rows[index - 1]!.from) !== dayOf(entry.from)) ? dayName(dayOf(entry.from)) : null;
          /* The rail says the pipeline on every row; its name stands where it changes. */
          const turn = lanes.length > 0 && only === null && !list && (index === 0 || rows[index - 1]!.lane !== entry.lane);
          const lane = lanes[rail];
          return (
            <div key={entry.id} data-shown={shown === entry.id ? "" : undefined}>
              {day ? <p className="oc2-day">{day}</p> : null}
              <Row task={task} talk={entry} list={list} name={turn ? lane ? say(lane.short) : text("Окрема розмова", "On its own") : undefined}
                lead={<Rails through={passing(index)} to={ends[rail] === index ? rail : undefined} at={rail}><Mark talk={entry} /></Rails>} />
            </div>
          );
        })}
        {rest.length ? <Rest talks={rest} onOpen={() => setWhole(true)}><Rails through={passing(rows.length)} at={0} /></Rest> : null}
      </div>
      {only !== null ? <button type="button" className="oc-rest oc2-all" onClick={(event) => { event.stopPropagation(); setOnly(null); }}><b>{text(`Показати всі ${talks.length}`, `Show all ${talks.length}`)}</b></button> : null}
    </div>
  );
}
