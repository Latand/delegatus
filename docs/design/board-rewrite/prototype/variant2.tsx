"use client";

/* Variant 2, «Що потрібно» / "What it needs": what do I have to do? A column
   is one sheet of plain rows. Only a real question to the operator rises out
   of it, with its answer; everything else says its state and what comes next. */

import { MessageCircleQuestion, MoreHorizontal } from "lucide-react";
import { useRef, useState, type CSSProperties } from "react";

import { COLUMN_NAMES, TASKS, standsAt, type ColumnId, type Task } from "./data";
import { ColumnMore, Fold, Links, Strip, Summary, usePhoneColumns, type Layout } from "./frame";
import { needMenu } from "./menus";
import { ink, Answer, Capsule, Dot, FloatMenu, More, Node, Sheet, Title, Tokens, noPrice, placeName, toWindow, tokensOf, totals, usdOf, useBoard, useCard, useCoverWhole, useModelName, useWholeLines, type Board, type MenuPlace } from "./parts";
import { Scene } from "./scenes";
import { say, shotsOf, text } from "./say";

/** The lane as a thin joined line down the row's left edge: behind the dot what has passed, under it what is ahead. */
function Spine({ task, part }: { task: Task; part: "past" | "ahead" }) {
  const here = standsAt(task);
  const total = task.stages?.length ?? 0;
  const n = !task.stages ? 0 : part === "past" ? (task.doing === "done" ? total : here + (task.between ? 1 : 0)) : task.doing === "done" ? 0 : total - here - 1;
  return <span className="v2-spine" data-part={part} data-empty={n ? undefined : ""} style={{ "--n": n } as CSSProperties} aria-hidden>
    {Array.from({ length: n }, (_, index) => <i key={index} />)}
  </span>;
}

/** The same lane lying down, for a column with the room. */
function FootChain({ task }: { task: Task }) {
  const here = standsAt(task);
  return <span className="v2-foot-chain" aria-hidden>{task.stages!.map((stage, index) => <Node key={stage.name} state={index < here || stage.state === "done" ? "done" : "todo"} />)}</span>;
}

/** Where the lane stands, then what follows; without the room for both, what follows goes whole. */
function place(task: Task): [string, string?] {
  const total = task.stages?.length ?? 0;
  if (!total) return [text("без конвеєра", "no pipeline")];
  const next = task.stages!.slice(standsAt(task) + 1)[0]?.name;
  return [text(`${placeName(task)}, ${standsAt(task) + 1} з ${total}`, `${placeName(task)}, ${standsAt(task) + 1} of ${total}`), next ? text(`далі ${next}`, `then ${next}`) : undefined];
}

function Spend({ task }: { task: Task }) {
  const ref = useRef<HTMLDivElement>(null);
  const name = useModelName();
  const sum = totals(task.spent ?? []);
  useCoverWhole(ref, task.id);
  return (
    <div ref={ref} className="v2-spend" data-br-spend-pop="" role="dialog" aria-label={text("Витрати задачі", "Task spend")} onClick={(event) => event.stopPropagation()}>
      <dl>{sum.rows.map((row) => <div key={row.model}><dt>{name(row)}</dt><dd>{tokensOf(row.tokens)}</dd><dd data-missing={row.usd === null ? "" : undefined}>{row.usd === null ? noPrice() : usdOf(row.usd)}</dd></div>)}
        <div data-total=""><dt>{text("Разом", "Total")}</dt><dd>{tokensOf(sum.tokens)}</dd><dd>{usdOf(sum.usd)}</dd></div></dl>
      <p>{text("За цінами API", "At API prices")}{sum.missing.length ? text(`, без ${sum.missing.map(name).join(", ")}`, `, without ${sum.missing.map(name).join(", ")}`) : ""}</p>
    </div>
  );
}

function Opened({ task }: { task: Task }) {
  return (
    <div className="v2-open" onClick={(event) => event.stopPropagation()}>
      <Summary task={task} />
      {task.news?.length ? <section><h4>{text("Новини", "News")}</h4>{task.news.slice(0, 3).map((entry) => <p key={entry.at}>{say(entry.text)} <time>{entry.at}</time></p>)}</section> : null}
      {task.images?.length ? <section><h4>{shotsOf(task.images.length)}</h4><div className="br-shots">{task.images.map((id) => <Scene key={id} id={id} />)}</div></section> : null}
      {task.stages ? <section><h4>{text("Етапи", "Stages")}</h4><p className="v2-stages">{task.stages.map((stage, index) => (
        <a key={stage.name} data-state={stage.state} {...toWindow}>{index === standsAt(task) && !task.between && stage.state !== "done" ? <i aria-hidden /> : <Node state={stage.state === "done" ? "done" : "todo"} />}{stage.name}{index === standsAt(task) && !task.between && stage.state !== "done" ? <span>{text("зараз", "now")}</span> : null}</a>
      ))}</p></section> : null}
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
  const tokens = <Tokens task={task} open={spending} onToggle={board.setSpend} />;
  return (
    <article className="v2-row" {...props} data-asks={asks ? "" : undefined} data-layout={layout}>
      {phone && !opened ? null : <More task={task} board={board}><MoreHorizontal aria-hidden /></More>}
      <Spine task={task} part="past" />
      <Title task={task} opened={opened} />
      <span className="v2-now"><Dot task={task} /><Spine task={task} part="ahead" /></span>
      <div className="v2-say">
        <p className="v2-lead"><Capsule task={task} /><span>{say(task.lead)}</span>{finished ? tokens : null}</p>
        {task.question ? <p className="v2-question">{say(task.question)}</p> : null}
        {task.question ? <div className="v2-reply"><Answer wide={phone} /><p>{say(task.next)}</p></div>
          : brief || !say(task.next) ? null : <p className="v2-next">{say(task.next)}</p>}
        {opened ? <Opened task={task} /> : null}
        {finished || !(task.stages || task.spent) ? null : (
          <p className="v2-foot">
            {layout === "wide" && task.stages ? <FootChain task={task} /> : null}
            <span className="v2-place">{place(task).filter(Boolean).map((part) => <span key={part}>{part}</span>)}</span>{tokens}
          </p>
        )}
        {spending ? <Spend task={task} /> : null}
      </div>
    </article>
  );
}

function Column({ id, board, layout }: { id: ColumnId; board: Board; layout: Layout }) {
  const body = useRef<HTMLDivElement>(null);
  const [only, setOnly] = useState(false);
  const asking = TASKS[id].filter((task) => task.question).length;
  const shown = only ? TASKS[id].filter((task) => task.question) : TASKS[id];
  useWholeLines(body, `${board.opened}:${only}`);
  return (
    <section className="v2-column" data-column={id} aria-label={say(COLUMN_NAMES[id])}>
      <header className="v2-header">
        <h2>{say(COLUMN_NAMES[id])}</h2><span>{TASKS[id].length}</span>
        {asking ? <button type="button" className="v2-asking" aria-pressed={only} title={text("Показати лише задачі, що чекають вашої відповіді", "Show only the tasks that wait for your answer")} onClick={() => setOnly(!only)}>
          {text(`${asking} чекає вас`, asking === 1 ? "1 needs you" : `${asking} need you`)}
        </button> : null}
        <ColumnMore id={id} />
      </header>
      <div className="br-body" ref={body}>{shown.map((task) => <Row key={task.id} task={task} board={board} layout={layout} />)}</div>
    </section>
  );
}

/** Under the row it is about, or beside it over the neighbouring column when the window ends too soon: the row stays in view either way. */
function menuBy(anchor: HTMLElement): () => MenuPlace {
  return () => {
    const row = (anchor.closest("[data-br-card]") ?? anchor).getBoundingClientRect();
    const width = Math.min(320, row.width);
    if (innerHeight - row.bottom > 450) return { left: row.right - width, top: row.bottom, width };
    /* Its left edge falls before the neighbour's words, never through them. */
    const edge = row.left - width - 8;
    const cut = ink(document.querySelector("[data-br-board]") ?? document.body, null).filter((line) => line.top > innerHeight - 480 && line.left < edge && line.right > edge);
    const left = Math.min(edge, ...cut.map((line) => line.left - 10));
    return { left: left > 256 ? left : row.right + 8, top: row.top, width };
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
      return <><b>{TASKS[id].length || text("порожньо", "empty")}</b>{asking ? <em>{text(`${asking} до вас`, `${asking} for you`)}</em> : null}</>;
    },
    card: (task) => <Row key={task.id} task={task} board={board} layout="phone" />,
    board,
  });
  return <>{columns}{board.menu ? <Sheet title={say(board.menu.task.title)} groups={needMenu(board.menu.task)} onClose={() => board.setMenu(null)} /> : null}</>;
}
