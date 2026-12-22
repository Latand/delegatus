"use client";

/* Variant 3, «Історія» / "Story": what happened? A card leads with the last
   thing that mattered, in plain words and pictures; a question to the operator
   comes before it, larger. What moved since the last
   visit is written large; what the operator has seen already is one quiet line. */

import { ChevronDown, MessageCircleQuestion, MoreHorizontal } from "lucide-react";
import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

import { COLUMN_NAMES, TASKS, standsAt, type ColumnId, type News, type Task } from "./data";
import { ColumnMore, Links, Strip, Summary, menuBeside, usePhoneColumns, type Layout } from "./frame";
import { storyMenu } from "./menus";
import { above, ink, Answer, Capsule, Dot, FloatMenu, More, Node, Sheet, Title, Tokens, noPrice, placeName, toWindow, tokensOf, totals, usdOf, useBoard, useCard, useModelName, useWholeLines, type Board } from "./parts";
import { Scene } from "./scenes";
import { count, say, shotsOf, stagesOf, talksOf, text } from "./say";

/* ── The chain at the card's foot ──────────────────────────────────────── */

function Beads({ task, tall, bare = false }: { task: Task; tall: boolean; bare?: boolean }) {
  const here = standsAt(task);
  const stages = task.stages ?? [];
  if (!stages.length) return null;
  const finished = task.doing === "done";
  const name = finished ? stagesOf(stages.length) : task.doing === "idle" ? text(`спершу ${stages[0]!.name}`, `${stages[0]!.name} first`) : placeName(task);
  return (
    <a className="v3-beads" data-tall={tall ? "" : undefined} data-bare={bare ? "" : undefined} {...toWindow} aria-label={text(`Етапи: ${name}`, `Stages: ${name}`)} style={{ "--n": stages.length } as CSSProperties}>
      <span aria-hidden>{stages.map((stage, index) => (
        <i key={stage.name} data-state={finished || stage.state === "done" ? "done" : index === here && !task.between ? "here" : "ahead"} />
      ))}</span>
      {bare ? null : name}
    </a>
  );
}

/* ── The stream ────────────────────────────────────────────────────────── */

function Entry({ entry, layout }: { entry: News; layout: Layout }) {
  return (
    <li>
      <time>{entry.at}</time>
      <div>
        <p>{say(entry.text)}</p>
        {entry.cause ? <p className="v3-cause">{say(entry.cause)}</p> : null}
        {entry.act ? <a className="v3-act" {...toWindow}>{say(entry.act)}</a> : null}
        {entry.images?.length ? <div className="br-shots" data-layout={layout}>{entry.images.map((id) => <Scene key={id} id={id} />)}</div> : null}
      </div>
    </li>
  );
}

function SpendLine({ task }: { task: Task }) {
  const [open, setOpen] = useState(false);
  const name = useModelName();
  const sum = totals(task.spent ?? []);
  if (!sum.rows.length) return null;
  return (
    <li className="v3-spend-line">
      <span aria-hidden><Node state="done" /></span>
      <div>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {text(`Витрачено ${tokensOf(sum.tokens)} токенів, ${usdOf(sum.usd)} за цінами API`, `Spent ${tokensOf(sum.tokens)} tokens, ${usdOf(sum.usd)} at API prices`)}<ChevronDown aria-hidden />
        </button>
        {open ? <SpendRows task={task} /> : sum.missing.length ? <p>{text(`Без ${sum.missing.map(name).join(", ")}: ціни ще немає`, `Without ${sum.missing.map(name).join(", ")}: no price yet`)}</p> : null}
      </div>
    </li>
  );
}

function Stream({ task, layout }: { task: Task; layout: Layout }) {
  const [routine, setRoutine] = useState(false);
  return (
    <div className="v3-open" onClick={(event) => event.stopPropagation()}>
      <Summary task={task} />
      <ol className="v3-stream">
        {task.news?.map((entry) => <Entry key={entry.at} entry={entry} layout={layout} />)}
        {task.routine ? <li className="v3-routine"><span aria-hidden><Node state="todo" /></span><div><button type="button" aria-expanded={routine} onClick={() => setRoutine(!routine)}>
          {count(task.routine, ["звичайна подія", "звичайні події", "звичайних подій"], ["routine event", "routine events"])}<ChevronDown aria-hidden /></button>
          {routine ? <p>{text("Запуски етапів, коміти, перевірки, гілка від main.", "Stage starts, commits, checks, the branch from main.")}</p> : null}</div></li> : null}
        <SpendLine task={task} />
      </ol>
      <Links task={task} ask={MessageCircleQuestion} />
    </div>
  );
}

/* ── Spend ─────────────────────────────────────────────────────────────── */

function SpendRows({ task }: { task: Task }) {
  const name = useModelName();
  const sum = totals(task.spent ?? []);
  return (
    <><dl className="v3-spend-rows">
      {sum.rows.map((row) => <div key={row.model}><dt>{name(row)}</dt><dd>{tokensOf(row.tokens)}</dd><dd data-missing={row.usd === null ? "" : undefined}>{row.usd === null ? noPrice() : usdOf(row.usd)}</dd></div>)}
      {sum.rows.length > 1 ? <div data-total=""><dt>{sum.missing.length ? text(`Разом за API, без ${sum.missing.map(name).join(", ")}`, `Total at API prices, without ${sum.missing.map(name).join(", ")}`) : text("Разом", "Total")}</dt><dd>{tokensOf(sum.tokens)}</dd><dd>{usdOf(sum.usd)}</dd></div> : null}
    </dl>{sum.missing.length ? null : <p className="v3-spend-note">{text("За цінами API", "At API prices")}</p>}</>
  );
}

/** Over the card's own lower half: it never leaves the card and never halves a line of it. */
function Spend({ task }: { task: Task }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    const box = panel.getBoundingClientRect();
    const head = above(box.top, ink(panel.parentElement!, panel));
    if (head < box.top) panel.style.minHeight = `${box.bottom - head}px`;
  }, []);
  return <div ref={ref} className="v3-spend" data-br-spend-pop="" role="dialog" aria-label={text("Витрати задачі", "Task spend")} onClick={(event) => event.stopPropagation()}><SpendRows task={task} /></div>;
}

/* ── The card ──────────────────────────────────────────────────────────── */

function Card({ task, board, layout }: { task: Task; board: Board; layout: Layout }) {
  const { opened, props } = useCard(task, board);
  const spending = board.spend === task.id;
  const news = task.news?.[0];
  const shots = task.images ?? [];
  /* One picture stands beside the news; several make a strip under it. */
  const beside = layout === "wide" && shots.length === 1 && !opened;
  return (
    <article className="v3-card" {...props} data-layout={layout} data-fresh={task.fresh ? "" : undefined} data-asks={task.question ? "" : undefined} data-beside={beside ? "" : undefined}>
      {layout === "phone" && !opened ? null : <More task={task} board={board}><MoreHorizontal aria-hidden /></More>}
      <Title task={task} opened={opened} />
      <p className="v3-state"><Dot task={task} /><Capsule task={task} /><span>{say(task.question ? task.lead : task.state)}</span></p>
      {task.question ? <div className="v3-ask"><p>{say(task.question)}</p><Answer wide={layout === "phone"} /></div> : null}
      {opened ? <>{layout === "wide" ? null : <Beads task={task} tall bare />}<Stream task={task} layout={layout} /></> : <>
        {news ? <p className="v3-news">{news.at ? <time>{news.at}</time> : null}{say(news.text)}</p> : null}
        {shots.length ? (
          <div className="v3-shots">
            <div className="br-shots">{shots.slice(0, layout === "wide" ? 3 : 2).map((id) => <Scene key={id} id={id} />)}</div>
            {shots.length > (layout === "wide" ? 3 : 1) ? <a className="v3-count" {...toWindow}>{shotsOf(shots.length)}</a> : null}
          </div>
        ) : null}
        {task.stages || task.talks ? (
          <div className="v3-foot">
            <Beads task={task} tall={layout !== "wide"} />
            {task.talks ? <a className="v3-talks" {...toWindow}>{talksOf(task.talks)}</a> : null}
            <Tokens task={task} open={spending} onToggle={board.setSpend} />
          </div>
        ) : null}
      </>}
      {spending ? <Spend task={task} /> : null}
    </article>
  );
}

const freshIn = (id: ColumnId) => TASKS[id].filter((task) => task.fresh).length;
const changes = (n: number) => count(n, ["зміна", "зміни", "змін"], ["change", "changes"]);

function Column({ id, board, layout }: { id: ColumnId; board: Board; layout: Layout }) {
  const body = useRef<HTMLDivElement>(null);
  const fresh = freshIn(id);
  useWholeLines(body, `${board.opened}`);
  return (
    <section className="v3-column" data-column={id} aria-label={say(COLUMN_NAMES[id])}>
      <header className="v3-header">
        <h2>{say(COLUMN_NAMES[id])}</h2><span>{TASKS[id].length}</span>
        {fresh ? <small title={text("Стільки карток змінилося, відколи ви востаннє дивилися на дошку", "Cards that changed since you last looked at the board")}>{text(`${changes(fresh)} з 15:55`, `${changes(fresh)} since 15:55`)}</small> : null}
        <ColumnMore id={id} />
      </header>
      <div className="br-body" ref={body}>{TASKS[id].map((task) => <Card key={task.id} task={task} board={board} layout={layout} />)}</div>
    </section>
  );
}

export function Desktop3({ root }: { root: RefObject<HTMLDivElement | null> }) {
  const board = useBoard();
  return (
    <div className="v3-board">
      <Column id="inbox" board={board} layout="narrow" />
      <Column id="work" board={board} layout="wide" />
      <Strip id="waiting" />
      <Column id="done" board={board} layout="narrow" />
      {board.menu ? <FloatMenu key={board.menu.task.id} label={say(board.menu.task.title)} groups={storyMenu(board.menu.task)} place={menuBeside(root, board.menu.anchor)} onClose={() => board.setMenu(null)} /> : null}
    </div>
  );
}

export function Phone3() {
  const board = useBoard();
  const columns = usePhoneColumns({
    meta: (id) => freshIn(id) ? <em>{changes(freshIn(id))}</em> : null,
    card: (task) => <Card key={task.id} task={task} board={board} layout="phone" />,
    board,
  });
  return <>{columns}{board.menu ? <Sheet title={say(board.menu.task.title)} groups={storyMenu(board.menu.task)} onClose={() => board.setMenu(null)} /> : null}</>;
}
