"use client";

/* Where a press on a row leads: the product's large window on the desktop
   (docs/design/agent-window.md) and its full screen on the phone. The
   conversation in it is a stand-in for the product's own; what this directory
   proposes is how the task's other conversations stand beside it. */

import { ChevronDown, ChevronLeft, ChevronRight, Mic, MoreHorizontal, Paperclip, Play, X } from "lucide-react";
import { useEffect, useRef, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";

import { modelName } from "@/components/activity/tokenParts";
import { EngineMark } from "@/components/EngineMark";
import { useLocale } from "@/lib/i18n";

import type { Task } from "../prototype/data";
import { useWholeLines } from "../prototype/parts";
import { say, text } from "../prototype/say";
import { WORK, clock, lengthOf, newestFirst, oldestFirst, roleOf, roundOf, STATE_WORDS, type Talk } from "./data";
import { holdBack } from "./edge";
import { Open, Who, type StripProps, type WorkProps } from "./parts";

/** The order ‹ › walk in: the variant's own order of rows. */
export function orderOf(task: Task, variant: number): Talk[] {
  const { lanes, talks } = WORK[task.id]!;
  if (variant === 2) return newestFirst(talks);
  if (variant === 3) return oldestFirst(talks);
  return [...lanes.flatMap((lane) => oldestFirst(talks.filter((entry) => entry.lane === lane.id))), ...(lanes.length ? oldestFirst : newestFirst)(talks.filter((entry) => entry.lane === null))];
}

function Reading({ talk }: { talk: Talk }) {
  const from = talk.from;
  const said = (minute: number, words: string) => <div className="ocw-said" key={minute}><p><EngineMark engine={talk.engine} size={13} /><b>{talk.engine === "claude" ? "Claude" : "Codex"}</b><time>{clock(minute)}</time></p><p>{words}</p></div>;
  return (
    <div className="ocw-feed">
      <p className="ocw-asked">{say(talk.about)}. {text("Починай з того, що вже вирішено в задачі, і напиши коротко, що вийшло.", "Start from what the task has already settled and say briefly what came of it.")}</p>
      {said(from + 1, text("Прочитав підсумок задачі та результати попередніх розмов.", "Read the task's summary and the results of the earlier conversations."))}
      {talk.to === null ? said(from + 9, text("Основне готове й перевірене на трьох прикладах. Лишився один випадок.", "The main part is done and checked on three examples. One case is left.")) : null}
      {said(talk.to ?? from + 14, `${say(talk.result)}.`)}
    </div>
  );
}

function Composer({ phone }: { phone: boolean }) {
  return (
    <div className="ocw-composer" data-phone={phone ? "" : undefined}>
      <span>{text("написати агенту…", "message the agent…")}</span>
      <Paperclip aria-hidden /><Mic aria-hidden /><i><Play aria-hidden /></i>
    </div>
  );
}

function State({ talk }: { talk: Talk }) {
  const { t } = useLocale();
  return (
    <p className="ocw-state"><span className="oc-dot" data-doing={talk.state === "run" || talk.state === "pause" ? talk.state : "done"} aria-hidden />
      <span>{say(STATE_WORDS[talk.state])}, {talk.to === null ? lengthOf(talk) : `${clock(talk.from)}–${clock(talk.to)}`}</span><span>{modelName(talk.model, talk.engine, t)}</span></p>
  );
}

export function TalkWindow({ task, talk, variant, phone, Work, Strip, onShow, onClose }: {
  task: Task; talk: Talk; variant: number; phone: boolean; Work: ComponentType<WorkProps>;
  /** Variant 3 stands over the conversation instead of beside it. */
  Strip?: ComponentType<StripProps>;
  onShow: (talk: Talk) => void; onClose: () => void;
}) {
  const [sheet, setSheet] = useState(false);
  /** The conversation under the pointer or the focus on the track. */
  const [pointed, setPointed] = useState<Talk | null>(null);
  const frame = useRef<HTMLElement>(null);
  const beside = useRef<HTMLDivElement>(null);
  const below = useRef<HTMLDivElement>(null);
  useWholeLines(beside, talk.id, holdBack);
  useWholeLines(below, String(sheet), holdBack);
  const order = orderOf(task, variant);
  const here = order.findIndex((entry) => entry.id === talk.id);
  const [before, after] = [order[here - 1], order[here + 1]];
  const lane = WORK[task.id]!.lanes.find((entry) => entry.id === talk.lane);
  useEffect(() => {
    const root = document.getElementById("root");
    root?.setAttribute("inert", "");
    frame.current?.focus({ preventScroll: true });
    frame.current?.querySelector(".ocw-list [aria-current]")?.scrollIntoView({ block: "nearest" });
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", key);
    return () => { root?.removeAttribute("inert"); document.removeEventListener("keydown", key); };
  }, [onClose]);
  const name = [roleOf(talk), roundOf(talk)].filter(Boolean).join(", ");
  const count = text(`${here + 1} з ${order.length}`, `${here + 1} of ${order.length}`);
  const step = (to: Talk | undefined, back: boolean) => (
    <button type="button" className="ocw-step" disabled={!to} data-oc-step={back ? "back" : "on"} aria-label={to ? `${back ? text("Попередня", "Previous") : text("Наступна", "Next")}: ${roleOf(to)} ${roundOf(to)}` : text("Далі нікого", "Nothing further")} onClick={() => to && onShow(to)}>
      {back ? <ChevronLeft aria-hidden /> : null}<span>{to ? <>{roleOf(to)}{to.round ? <small>{roundOf(to)}</small> : null}</> : ""}</span>{back ? null : <ChevronRight aria-hidden />}
    </button>
  );
  const title = <h2><Who talk={talk} /> <span>{say(talk.about)}</span></h2>;
  const context = { shown: talk.id, show: (_: Task, to: Talk) => { setSheet(false); onShow(to); } };
  return createPortal(
    <Open.Provider value={context}>
      <div className="br br-host kb-viewer ocw-layer" data-phone={phone ? "" : undefined} data-oc-window={talk.id}>
        <div className="br-scrim" onClick={onClose} />
        <section ref={frame} tabIndex={-1} className="ocw" data-strip={Strip && !phone ? "" : undefined} role="dialog" aria-modal aria-label={`${name}: ${say(talk.about)}`}>
          {phone || Strip ? null : (
            <nav className="ocw-list" aria-label={text("Розмови задачі", "The task's conversations")}>
              <div className="ocw-list-head"><b>{say(task.title)}</b></div>
              <div className="br-body" ref={beside}><Work task={task} layout="list" /></div>
            </nav>
          )}
          <div className="ocw-main">
            {phone ? (
              <header className="ocw-phone-head">
                <button type="button" aria-label={text("Назад до картки", "Back to the card")} onClick={onClose}><ChevronLeft aria-hidden /></button>
                <div>{title}<State talk={talk} /></div>
                <span aria-hidden><MoreHorizontal /></span>
              </header>
            ) : (
              <header className="ocw-head">
                <div>{title}<State talk={talk} />{lane ? <p>{say(lane.name)}</p> : null}</div>
                {Strip ? null : <span className="ocw-arrows">{count}{([[before, true], [after, false]] as const).map(([to, back]) => (
                  <button key={String(back)} type="button" disabled={!to} data-oc-step={back ? "back" : "on"} aria-label={back ? text("Попередня розмова", "Previous conversation") : text("Наступна розмова", "Next conversation")} title={to ? `${roleOf(to)}, ${say(to.about)}` : undefined} onClick={() => to && onShow(to)}>{back ? <ChevronLeft aria-hidden /> : <ChevronRight aria-hidden />}</button>
                ))}</span>}
                <button type="button" className="ocw-close" aria-label={text("Закрити вікно", "Close the window")} title={text("Закрити вікно", "Close the window")} onClick={onClose}><X aria-hidden /></button>
              </header>
            )}
            {Strip && !phone ? <Strip task={task} onPoint={setPointed} /> : null}
            {phone || Strip ? (
              <div className="ocw-steps">{step(before, true)}
                {phone ? <button type="button" className="ocw-all" aria-expanded={sheet} data-oc-all="" onClick={() => setSheet(!sheet)}>{count}<ChevronDown aria-hidden /></button> : pointed ? <p className="ocw-pointed" data-oc-pointed={pointed.id}><Who talk={pointed} /><span>{say(pointed.about)}</span><time>{pointed.to === null ? `${text("з", "since")} ${clock(pointed.from)}` : `${clock(pointed.from)}–${clock(pointed.to)}`}</time><span>{lengthOf(pointed)}</span></p> : <span>{count}</span>}
                {step(after, false)}</div>
            ) : null}
            <Reading talk={talk} />
            <Composer phone={phone} />
          </div>
          {sheet ? (
            <div className="br-sheet-layer" data-oc-sheet="">
              <div className="br-scrim" onClick={() => setSheet(false)} />
              <div className="br-sheet" role="dialog" aria-modal aria-label={text("Розмови задачі", "The task's conversations")}>
                <span className="br-grab" aria-hidden />
                <div className="br-sheet-head"><h2>{say(task.title)}</h2><button type="button" aria-label={text("Закрити", "Close")} onClick={() => setSheet(false)}><X aria-hidden /></button></div>
                <div className="br-mobile"><div className="br-body" ref={below}><Work task={task} layout="phone" /></div></div>
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </Open.Provider>, document.body);
}
