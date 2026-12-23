"use client";

/* The parts of the frame every variant stands in: the empty column's strip,
   the column's ⋯, the opened card's reading blocks, and the phone's tabs. */

import { ChevronDown, ChevronRight, MoreHorizontal, type LucideIcon } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";

import { COLUMN_NAMES, COLUMN_ORDER, TASKS, type ColumnId, type Task } from "./data";
import { columnMenu } from "./menus";
import { FloatMenu, toWindow, useWholeLines, type Board, type Edging, type MenuPlace } from "./parts";
import { Scene } from "./scenes";
import { count, say, shotsOf, talksOf, text } from "./say";

export type Layout = "wide" | "narrow" | "phone";

/** An empty column folds to a strip that still says its name and that nothing is in it. */
export function Strip({ id }: { id: ColumnId }) {
  return (
    <section className="br-strip" data-column={id} aria-label={say(COLUMN_NAMES[id])} title={text("Тут нікого. Сюди потрапляють задачі, які чекають чогось поза дошкою.", "Nothing here. Tasks that wait for something outside the board come here.")}>
      <h2>{say(COLUMN_NAMES[id])}</h2><span>{text("порожньо", "empty")}</span>
    </section>
  );
}

export function ColumnMore({ id }: { id: ColumnId }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const label = text(`Дії колонки «${say(COLUMN_NAMES[id])}»`, `Actions for the “${say(COLUMN_NAMES[id])}” column`);
  return <>
    <button type="button" className="br-column-more" aria-haspopup="menu" aria-label={label} title={label} onClick={(event) => setAnchor(event.currentTarget)}><MoreHorizontal aria-hidden /></button>
    {anchor ? <FloatMenu label={label} groups={columnMenu()} onClose={() => setAnchor(null)} place={() => {
      const box = anchor.getBoundingClientRect();
      return { left: Math.max(8, box.right - 220), top: box.bottom + 4, width: 220 };
    }} /> : null}
  </>;
}

/** The menu of a card in the wide column stands against its right edge, level with the ⋯ that opened it, over the empty strip and the finished column. */
export function menuBeside(root: RefObject<HTMLElement | null>, anchor: HTMLElement): () => MenuPlace {
  return () => {
    const card = (anchor.closest("[data-br-card]") ?? anchor).getBoundingClientRect();
    const right = Math.min(innerWidth, root.current?.getBoundingClientRect().right ?? innerWidth) - 8;
    const room = right - card.right;
    if (room >= 240) return { left: card.right + 2, top: card.top - 11, width: Math.min(320, room - 2) };
    const width = Math.min(320, Math.max(240, card.width));
    const left = card.left - width - 2;
    return left > 256 ? { left, top: card.top, width } : { left: card.right - width, top: card.top + 40, width };
  };
}

/* ── The opened card ───────────────────────────────────────────────────── */

export function Summary({ task }: { task: Task }) {
  if (!task.summary) return null;
  return (
    <div className="br-summary">
      <p className="br-summary-head">{say(task.summary.head)}</p>
      <p>{say(task.summary.text)}</p>
      <p><b>{text("Лишилося:", "Left:")}</b> {say(task.summary.left)}</p>
    </div>
  );
}

/** Conversations and Ask: one press each, both into the large window. */
export function Links({ task, ask: Ask }: { task: Task; ask: LucideIcon }) {
  return (
    <div className="br-links">
      <a className="br-ask" {...toWindow}><Ask aria-hidden />{text("Запитати про задачу", "Ask about this task")}</a>
      {task.talks ? <a className="br-talks" {...toWindow}>{talksOf(task.talks)}<ChevronRight aria-hidden /></a> : null}
    </div>
  );
}

/** A closed phone card's pictures: the first one whole, and how many there are. */
export function Attached({ task }: { task: Task }) {
  if (!task.images?.length) return null;
  return <div className="br-attached"><Scene id={task.images[0]!} /><a {...toWindow}>{shotsOf(task.images.length)}</a></div>;
}

/** Branch, attempts and dates stay folded under everything a person reads first. */
export function Fold({ task }: { task: Task }) {
  const [open, setOpen] = useState(false);
  if (!task.stages) return null;
  return (
    <div className="br-fold">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{text("Технічні деталі", "Technical details")}<ChevronDown aria-hidden /></button>
      {open ? <p>{count(task.routine ?? 0, ["звичайна подія", "звичайні події", "звичайних подій"], ["routine event", "routine events"])}, {text("гілка від main, створено 20 грудня", "branched from main, created on 20 December")}</p> : null}
    </div>
  );
}

/* ── The phone ─────────────────────────────────────────────────────────── */

/** Four columns and the timeline, all five in view, each one press away; the page under them is one column. */
export function usePhoneColumns({ meta, card, board, edging }: { /** The tab's one signal, on a line of its own under the name and the total. */ meta: (id: ColumnId) => ReactNode; card: (task: Task) => ReactNode; board: Board; edging?: Edging }): ReactNode {
  const [tab, setTab] = useState<ColumnId>("work");
  const page = useRef<HTMLDivElement>(null);
  useWholeLines(page, `${tab}:${board.opened}:${board.spend}`, edging);
  return (
    <div className="br-phone">
      <div className="br-tabs" role="tablist" aria-label={text("Колонки", "Columns")}>
        {COLUMN_ORDER.map((id) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} data-br-tab={id} onClick={() => { setTab(id); if (page.current) page.current.scrollTop = 0; }}>
            <span>{say(COLUMN_NAMES[id])}{TASKS[id].length ? <b>{TASKS[id].length}</b> : null}</span><span className="br-tab-meta">{TASKS[id].length ? meta(id) : text("порожньо", "empty")}</span>
          </button>
        ))}
        <button type="button" role="tab" aria-selected={false}><span>{text("Графік", "Timeline")}</span></button>
      </div>
      <div className="br-body br-page" ref={page} role="tabpanel" aria-label={say(COLUMN_NAMES[tab])}>
        {TASKS[tab].length ? TASKS[tab].map(card) : (
          <div className="br-nobody"><strong>{text("Нічого не очікує", "Nothing is waiting")}</strong><p>{text("Сюди потрапляють задачі, які чекають чогось поза дошкою.", "Tasks that wait for something outside the board come here.")}</p></div>
        )}
      </div>
    </div>
  );
}
