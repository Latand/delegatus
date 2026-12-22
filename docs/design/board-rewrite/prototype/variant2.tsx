"use client";

/* Variant 2, «Що потрібно» / "What it needs": what do I have to do? A column
   is one sheet of plain rows. Only a real question to the operator rises out
   of it, with its answer; everything else says its state and what comes next. */

import { MessageCircleQuestion, MoreHorizontal } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { COLUMN_NAMES, TASKS, links, standsAt, type ColumnId, type Task } from "./data";
import { Attached, ColumnMore, Fold, Links, Strip, Summary, usePhoneColumns, type Layout } from "./frame";
import { needMenu } from "./menus";
import { Answer, Capsule, Dot, FloatMenu, More, Node, Sheet, Title, Tokens, noPrice, placeName, toWindow, tokensOf, totals, usdOf, useBoard, useCard, useInView, useModelName, useWholeLines, type Board, type MenuPlace } from "./parts";
import { Scene } from "./scenes";
import { say, shotsOf, text } from "./say";

/** One step between two marks of the chain, and the height of the task's dot beside its state line. */
const STEP = 11;
const DOT = 13;

/** The lane as a thin joined line through the task's dot: what has passed over it, what is ahead under it, one step between any two, and no line beyond the last mark. */
function Spine({ task }: { task: Task }) {
  const row = links(task);
  const here = row.findIndex((link) => link.at === "here");
  if (here < 0) return null;
  const ahead = row.length - here - 1;
  return <span className="v2-spine" aria-hidden>
    {here ? <b data-part="past" style={{ top: DOT - here * STEP, height: here * STEP }} /> : null}
    {ahead ? <b style={{ top: DOT, height: ahead * STEP }} /> : null}
    {row.map((link, index) => (index === here ? null : <i key={link.name[1]} data-part={link.at} style={{ top: DOT + (index - here) * STEP - 2.5 }} />))}
  </span>;
}

/** The row's foot: what follows, and the stage the lane stands at only when no line above has named it. */
function place(task: Task, said: string): string[] {
  const stages = task.stages ?? [];
  if (!stages.length) return [text("без конвеєра", "no pipeline")];
  const at = standsAt(task);
  if (task.doing === "idle") return [text(`спершу ${stages[0]!.name}`, `${stages[0]!.name} first`)];
  /* A failed check sends the lane back, not on. */
  if (task.doing === "fail") return said.includes(stages[at]!.name) ? [] : [text(`далі знову ${stages[at]!.name}`, `then ${stages[at]!.name} again`)];
  const next = stages[at + 1]?.name;
  return [...(said.includes(stages[at]!.name) ? [] : [placeName(task)]), ...(next ? [text(`далі ${next}`, `then ${next}`)] : [])];
}

/** The spend unfolds inside the row; the rows under it move down, so none loses its title. */
function Spend({ task }: { task: Task }) {
  const ref = useRef<HTMLDivElement>(null);
  const name = useModelName();
  const sum = totals(task.spent ?? []);
  useInView(ref);
  return (
    <div ref={ref} className="v2-spend" data-br-spend-pop="" role="dialog" aria-label={text("Витрати задачі", "Task spend")} onClick={(event) => event.stopPropagation()}>
      <dl>{sum.rows.map((row) => <div key={row.model}><dt>{name(row)}</dt><dd>{tokensOf(row.tokens)}</dd><dd data-missing={row.usd === null ? "" : undefined}>{row.usd === null ? noPrice() : usdOf(row.usd)}</dd></div>)}
        <div data-total=""><dt>{text("Разом", "Total")}</dt><dd>{tokensOf(sum.tokens)}</dd><dd>{usdOf(sum.usd)}</dd></div></dl>
      <p>{text("За цінами API", "At API prices")}{sum.missing.length ? text(`, без ${sum.missing.map(name).join(", ")}`, `, without ${sum.missing.map(name).join(", ")}`) : ""}</p>
    </div>
  );
}

/** The opened row's stages: one standing joined list, in place of the foot. */
function Stages({ task }: { task: Task }) {
  const word = (at: string, asks: boolean) => (at !== "here" ? "" : asks ? text("чекає на вас", "waits for you") : text("зараз", "now"));
  return (
    <ol className="v2-stages">
      {links(task).map((link) => (
        <li key={link.name[1]} data-at={link.at}>
          {link.at === "here" && task.doing !== "done" ? <i aria-hidden /> : <Node state={link.at === "ahead" ? "todo" : "done"} />}
          {link.stage ? <a {...toWindow}>{say(link.name)}</a> : <span>{say(link.name)}</span>}
          <span>{link.stage?.took ? say(link.stage.took) : link.stage && task.doing !== "done" ? word(link.at, Boolean(task.question)) : ""}</span>
        </li>
      ))}
    </ol>
  );
}

function Opened({ task, tokens, spend }: { task: Task; tokens: ReactNode; spend: ReactNode }) {
  return (
    <div className="v2-open" onClick={(event) => event.stopPropagation()}>
      <Summary task={task} />
      {task.news?.length ? <section><h4>{text("Новини", "News")}</h4>{task.news.slice(0, 3).map((entry) => <p key={entry.at}>{say(entry.text)} <time>{entry.at}</time></p>)}</section> : null}
      {task.images?.length ? <section><h4>{shotsOf(task.images.length)}</h4><div className="br-shots">{task.images.map((id) => <Scene key={id} id={id} />)}</div></section> : null}
      {task.stages ? <section><div className="v2-stages-head"><h4>{text("Етапи", "Stages")}</h4>{tokens}</div>{spend}<Stages task={task} /></section> : null}
      <Links task={task} ask={MessageCircleQuestion} />
      <Fold task={task} />
    </div>
  );
}

function Row({ task, board, layout }: { task: Task; board: Board; layout: Layout }) {
  const { opened, props } = useCard(task, board);
  const spending = board.spend === task.id;
  const asks = Boolean(task.question);
  const phone = layout === "phone";
  /* On the phone a quiet row is its title and its state; the rest is one press away. */
  const brief = phone && !asks && !opened;
  const finished = task.doing === "done";
  const said = [say(task.lead), task.question || !brief ? say(task.next) : ""].join(" ");
  /* An opened row keeps its tokens beside its stages. */
  const inside = opened && !finished && Boolean(task.stages);
  const spend = spending ? <Spend task={task} /> : null;
  const tokens = <Tokens task={task} open={spending} onToggle={board.setSpend} />;
  return (
    <article className="v2-row" {...props} data-asks={asks ? "" : undefined} data-layout={layout}>
      {phone && !opened ? null : <More task={task} board={board}><MoreHorizontal aria-hidden /></More>}
      <Title task={task} opened={opened} />
      <span className="v2-now">{opened ? null : <Spine task={task} />}<Dot task={task} /></span>
      <div className="v2-say">
        <p className="v2-lead"><Capsule task={task} /><span>{say(task.lead)}</span>{finished ? tokens : null}</p>
        {task.question ? <p className="v2-question">{say(task.question)}</p> : null}
        {task.question ? <div className="v2-reply"><Answer wide={phone} /><p>{say(task.next)}</p></div>
          : brief || !say(task.next) ? null : <p className="v2-next">{say(task.next)}</p>}
        {phone && !opened ? <Attached task={task} /> : null}
        {opened ? <Opened task={task} tokens={inside ? tokens : null} spend={inside ? spend : null} /> : null}
        {finished || inside || !(task.stages || task.spent) ? null : (
          <p className="v2-foot"><span className="v2-place">{place(task, said).map((part) => <span key={part}>{part}</span>)}</span>{tokens}</p>
        )}
        {inside ? null : spend}
      </div>
    </article>
  );
}

/** The one signal of this board, the same words in the header and on the phone's tab. */
const needs = (n: number) => text(`${n} ${n % 10 === 1 && n % 100 !== 11 ? "чекає" : "чекають"} на вас`, n === 1 ? "1 needs you" : `${n} need you`);

function Column({ id, board, layout }: { id: ColumnId; board: Board; layout: Layout }) {
  const body = useRef<HTMLDivElement>(null);
  const [only, setOnly] = useState(false);
  const asking = TASKS[id].filter((task) => task.question).length;
  const shown = only ? TASKS[id].filter((task) => task.question) : TASKS[id];
  useWholeLines(body, `${board.opened}:${board.spend}:${only}`);
  return (
    <section className="v2-column" data-column={id} aria-label={say(COLUMN_NAMES[id])}>
      <header className="v2-header">
        <h2>{say(COLUMN_NAMES[id])}</h2><span>{TASKS[id].length}</span>
        {asking ? <button type="button" className="v2-asking" aria-pressed={only} title={text("Показати лише задачі, що чекають вашої відповіді", "Show only the tasks that wait for your answer")} onClick={() => setOnly(!only)}>
          {needs(asking)}
        </button> : null}
        <ColumnMore id={id} />
      </header>
      <div className="br-body" ref={body}>{shown.map((task) => <Row key={task.id} task={task} board={board} layout={layout} />)}</div>
    </section>
  );
}

/** Under the row it is about, or, when the window ends too soon, over it with its foot on the ⋯: it touches its row and leaves it in view either way. */
function menuBy(anchor: HTMLElement): (height: number) => MenuPlace {
  return (height) => {
    const row = (anchor.closest("[data-br-card]") ?? anchor).getBoundingClientRect();
    /* As wide as the row, so no covered row leaves its dot or its tokens beside the menu. */
    const { width, left } = row;
    if (innerHeight - row.bottom > height + 16 || row.top - 12 - height < 56) return { left, top: row.bottom + 2, width };
    return { left, top: row.top - 12 - height, bottom: row.top - 12, width };
  };
}

export function Desktop2() {
  const board = useBoard();
  return (
    <div className="v2-board" data-spending={board.spend ? "" : undefined}>
      <Column id="inbox" board={board} layout="narrow" />
      <Column id="work" board={board} layout="narrow" />
      <Strip id="waiting" />
      <Column id="done" board={board} layout="narrow" />
      {board.menu ? <FloatMenu key={board.menu.task.id} label={say(board.menu.task.title)} groups={needMenu(board.menu.task)} place={menuBy(board.menu.anchor)} onClose={() => board.setMenu(null)} /> : null}
    </div>
  );
}

export function Phone2() {
  const board = useBoard();
  const columns = usePhoneColumns({
    meta: (id) => {
      const asking = TASKS[id].filter((task) => task.question).length;
      return asking ? <em>{needs(asking)}</em> : null;
    },
    card: (task) => <Row key={task.id} task={task} board={board} layout="phone" />,
    board,
  });
  return <>{columns}{board.menu ? <Sheet title={say(board.menu.task.title)} groups={needMenu(board.menu.task)} onClose={() => board.setMenu(null)} /> : null}</>;
}
