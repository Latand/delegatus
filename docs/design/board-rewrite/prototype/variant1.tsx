"use client";

/* Variant 1, «Ланцюг етапів» / "Stage chain": where is the work? The chain is
   the card. The task's dot stands on it at the place the lane has reached, and
   the state is written there: the place's name in bold with the progress
   capsule beside it, and one line that adds what the name does not say. */

import { MessageCircleQuestion, MoreHorizontal } from "lucide-react";
import { useRef, type ComponentType, type ReactNode, type RefObject } from "react";

import { COLUMN_NAMES, TASKS, links, type ColumnId, type Doing, type Link, type Task } from "./data";
import { Attached, ColumnMore, Fold, Links, Strip, Summary, menuBeside, usePhoneColumns, type Layout } from "./frame";
import { chainMenu } from "./menus";
import { Answer, Capsule, Dot, FloatMenu, ModelMark, More, Node, Sheet, Title, Tokens, noPrice, toWindow, tokensOf, totals, usdOf, useBoard, useCard, useInView, useModelName, useWholeLines, type Board, type Edging, type Groups } from "./parts";
import { Scene } from "./scenes";
import { say, shotsOf, stagesOf, text } from "./say";

/* ── The chain ─────────────────────────────────────────────────────────── */

/** What the line under a place says; the place's bold name is never repeated in it. */
const lineOf = (task: Task) => say(task.chain ?? task.state);

function Place({ link }: { link: Link }) {
  return <a className="v1-name" {...toWindow}>{link.stage ? <ModelMark stage={link.stage} /> : null}{say(link.name)}</a>;
}

/** A wide card: one line, with the room given to the place the lane stands at. The state starts under that place and may run on under the stages ahead. */
export function LongChain({ task }: { task: Task }) {
  const row = links(task);
  const here = row.findIndex((link) => link.at === "here");
  return (
    <ol className="v1-long" style={{ gridTemplateColumns: row.map((link) => link.at === "here" ? "minmax(0, 1fr)" : "auto").join(" ") }}>
      {row.map((link, index) => (
        <li key={link.name[1]} data-at={link.at} data-last={index === row.length - 1 ? "" : undefined}>
          <span className="v1-line">{link.at === "here" ? <Dot task={task} /> : <Node state={link.at === "past" ? "done" : "todo"} />}</span>
          {link.at === "here" ? <span className="v1-head"><Place link={link} /><Capsule task={task} /></span> : <Place link={link} />}
        </li>
      ))}
      {here < 0 ? null : <li className="v1-under" style={{ gridColumn: `${here + 1} / -1` }}><span className="v1-say"><span>{lineOf(task)}</span>{task.question ? <Answer /> : null}</span></li>}
    </ol>
  );
}

/** A narrow card and the phone: the same chain standing up, what is behind it folded into a count. */
export function TallChain({ task, tokens, wide = false }: { task: Task; tokens: ReactNode; wide?: boolean }) {
  const row = links(task);
  const past = row.filter((link) => link.at === "past");
  const ahead = row.filter((link) => link.at === "ahead");
  const here = row.find((link) => link.at === "here");
  const finished = task.doing === "done";
  return (
    <div className="v1-stand">{tokens}<ol className="v1-tall">
      {finished || past.length ? <li><Node state="done" /><a className="v1-name" {...toWindow}>{finished ? stagesOf(row.length) : past.length === 1 ? say(past[0]!.name) : text(`${stagesOf(past.length)} пройдено`, `${stagesOf(past.length)} passed`)}</a></li> : null}
      <li data-at="here">
        <Dot task={task} />
        <span className="v1-here">
          {finished ? null : <span className="v1-head">{here ? <Place link={here} /> : null}<Capsule task={task} /></span>}
          <span className="v1-say"><span>{lineOf(task)}</span></span>
          {task.question ? <Answer wide={wide} /> : null}
        </span>
      </li>
      {ahead.length ? <li><Node state="todo" /><span className="v1-name">{ahead.map((link) => say(link.name)).join(", ")}</span></li> : null}
    </ol></div>
  );
}

/** The opened card: every stage on its own line with what it left behind. */
function FullChain({ task }: { task: Task }) {
  return (
    <ol className="v1-full">
      {links(task).map((link) => (
        <li key={link.name[1]} data-at={link.at}>
          {link.at === "here" ? <Dot task={task} /> : <Node state={link.at === "past" ? "done" : "todo"} />}
          <Place link={link} />
          {link.at === "here" ? <span className="v1-say"><Capsule task={task} /><span>{lineOf(task)}</span></span>
            : <span className="v1-result">{link.stage?.result ? say(link.stage.result) : ""}</span>}
          <span className="v1-took">{link.stage?.took ? say(link.stage.took) : ""}</span>
        </li>
      ))}
    </ol>
  );
}

/* ── The card ──────────────────────────────────────────────────────────── */

/** The spend flap: the card's own lower edge folded out, as wide as the card. The cards under it move down, so none loses its title. */
function Flap({ task }: { task: Task }) {
  const ref = useRef<HTMLDivElement>(null);
  const name = useModelName();
  const sum = totals(task.spent ?? []);
  useInView(ref);
  return (
    <div ref={ref} className="v1-flap" data-br-spend-pop="" role="dialog" aria-label={text("Витрати задачі", "Task spend")} onClick={(event) => event.stopPropagation()}>
      <table>
        <thead><tr><th scope="col">{text("Витрати задачі", "Task spend")}</th><th scope="col">{text("Токени", "Tokens")}</th><th scope="col">{text("За цінами API", "At API prices")}</th></tr></thead>
        <tbody>{sum.rows.map((row) => (
          <tr key={row.model}><th scope="row"><ModelMark stage={{ name: "", state: "done", engine: row.engine, model: row.model }} />{name(row)}</th><td>{tokensOf(row.tokens)}</td><td data-missing={row.usd === null ? "" : undefined}>{row.usd === null ? noPrice() : usdOf(row.usd)}</td></tr>
        ))}</tbody>
        <tfoot><tr><th scope="row">{text("Разом", "Total")}{sum.missing.length ? <span>{text(`без ${sum.missing.map(name).join(", ")}`, `without ${sum.missing.map(name).join(", ")}`)}</span> : null}</th><td>{tokensOf(sum.tokens)}</td><td>{usdOf(sum.usd)}</td></tr></tfoot>
      </table>
    </div>
  );
}

function Opened({ task }: { task: Task }) {
  return (
    <div className="v1-open" onClick={(event) => event.stopPropagation()}>
      <Summary task={task} />
      {task.stages ? <FullChain task={task} /> : null}
      {task.news?.length ? (
        <dl className="v1-facts">
          <dt>{text("Новини", "News")}</dt>
          <dd>{task.news.slice(0, 2).map((entry) => <p key={entry.at}><time>{entry.at}</time>{say(entry.text)}</p>)}</dd>
          {task.images?.length ? <><dt>{shotsOf(task.images.length)}</dt><dd className="br-shots">{task.images.map((id) => <Scene key={id} id={id} />)}</dd></> : null}
        </dl>
      ) : null}
      <Links task={task} ask={MessageCircleQuestion} />
      <Fold task={task} />
    </div>
  );
}

export interface CardProps { task: Task; board: Board; layout: Layout }
/** What another drawing of the card puts in place of the chain and of the opened card's content (../open-card). */
export interface CardInside { closed?: (tokens: ReactNode) => ReactNode; opened?: ReactNode }

export function Card({ task, board, layout, closed, opened: inside }: CardProps & CardInside) {
  const { opened, props } = useCard(task, board);
  const spending = board.spend === task.id;
  const long = layout === "wide";
  const tokens = <Tokens task={task} open={spending} onToggle={board.setSpend} />;
  const chain = opened ? null : closed ? closed(tokens) : task.stages ? (long ? <LongChain task={task} /> : <TallChain task={task} tokens={tokens} wide={layout === "phone"} />)
    : <p className="v1-plain"><Dot task={task} /><Capsule task={task} /><span>{say(task.state)}</span></p>;
  return (
    <article className="v1-card" {...props} data-layout={layout} data-spending={spending ? "" : undefined}>
      {layout === "phone" && !opened ? null : <More task={task} board={board}><MoreHorizontal aria-hidden /></More>}
      <div className="v1-top"><Title task={task} opened={opened} />{long ? tokens : null}</div>
      {chain}
      {opened ? inside ?? <Opened task={task} /> : null}
      {long || !(opened || !task.stages) ? null : tokens}
      {layout === "phone" && !opened ? <Attached task={task} /> : null}
      {spending ? <Flap task={task} /> : null}
    </article>
  );
}

/* ── The columns ───────────────────────────────────────────────────────── */

/* Only a question to the operator is amber. What the machine or the orchestrator sees to by itself is neutral, and a failed check has its own colour. */
const SHARES: ReadonlyArray<{ id: string; of: readonly Doing[]; name: readonly [string, string] }> = [
  { id: "ask", of: ["ask"], name: ["чекає на вас", "waiting for you"] },
  { id: "run", of: ["run"], name: ["працює", "running"] },
  { id: "wait", of: ["publish", "queue", "fix"], name: ["публікація, черга, конфлікт", "publishing, queue, conflict"] },
  { id: "fail", of: ["fail"], name: ["перевірка не пройшла", "failed check"] },
  { id: "pause", of: ["pause"], name: ["на паузі", "paused"] },
];

/** Two pixels under the name: how the column divides between what waits for the operator and what goes on without them. The words are its tooltip. */
function ShareBar({ id }: { id: ColumnId }) {
  const parts = SHARES.map((share) => ({ ...share, n: TASKS[id].filter((task) => share.of.includes(task.doing)).length })).filter((share) => share.n);
  const words = parts.map((share) => `${text(share.name[0], share.name[1])}: ${share.n}`).join("; ");
  return (
    <span className="v1-share" role="img" aria-label={words || text("Нічого не рухається", "Nothing is moving")} title={words || undefined}>
      {parts.map((share) => <span key={share.id} data-share={share.id} style={{ flexGrow: share.n }} />)}
    </span>
  );
}

/** The board takes the card, its menu and the way a column ends from the caller, so ../open-card draws them on the same columns. */
export interface BoardParts { card?: ComponentType<CardProps>; menu?: (task: Task) => Groups; edging?: Edging }

function Column({ id, board, layout, card: One = Card, edging }: { id: ColumnId; board: Board; layout: Layout } & BoardParts) {
  const body = useRef<HTMLDivElement>(null);
  useWholeLines(body, `${board.opened}:${board.spend}`, edging);
  return (
    <section className="v1-column" data-column={id} aria-label={say(COLUMN_NAMES[id])}>
      <header className="v1-header"><h2>{say(COLUMN_NAMES[id])}</h2><span>{TASKS[id].length}</span><ColumnMore id={id} /><ShareBar id={id} /></header>
      <div className="br-body" ref={body}>{TASKS[id].map((task) => <One key={task.id} task={task} board={board} layout={layout} />)}</div>
    </section>
  );
}

export function Desktop1({ root, card, menu = chainMenu, edging }: { root: RefObject<HTMLDivElement | null> } & BoardParts) {
  const board = useBoard();
  return (
    <div className="v1-board" data-spending={board.spend ? "" : undefined}>
      <Column id="inbox" board={board} layout="narrow" card={card} />
      <Column id="work" board={board} layout="wide" card={card} edging={edging} />
      <Strip id="waiting" />
      <Column id="done" board={board} layout="narrow" card={card} />
      {board.menu ? <FloatMenu key={board.menu.task.id} label={say(board.menu.task.title)} groups={menu(board.menu.task)} place={menuBeside(root, board.menu.anchor)} onClose={() => board.setMenu(null)} /> : null}
    </div>
  );
}

export function Phone1({ card: One = Card, menu = chainMenu, edging }: BoardParts) {
  const board = useBoard();
  const columns = usePhoneColumns({
    meta: (id) => <ShareBar id={id} />,
    card: (task) => <One key={task.id} task={task} board={board} layout="phone" />,
    board, edging,
  });
  return <>{columns}{board.menu ? <Sheet title={say(board.menu.task.title)} groups={menu(board.menu.task)} onClose={() => board.setMenu(null)} /> : null}</>;
}
