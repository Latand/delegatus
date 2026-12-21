"use client";

/* Variant 1, «Ланцюг етапів» / "Stage chain": where is the work? The chain is
   the card. The task's dot stands on it at the place the lane has reached, its
   progress capsule runs on from the dot, and the state is written there. */

import { MessageCircleQuestion, MoreHorizontal } from "lucide-react";
import { useRef, type ReactNode, type RefObject } from "react";

import { COLUMN_NAMES, TASKS, standsAt, type ColumnId, type Stage, type Task } from "./data";
import { ColumnMore, Fold, Links, Strip, Summary, menuBeside, usePhoneColumns, type Layout } from "./frame";
import { chainMenu } from "./menus";
import { Answer, Capsule, Dot, FloatMenu, ModelMark, More, Node, Sheet, Title, Tokens, noPrice, toWindow, tokensOf, totals, usdOf, useBoard, useCard, useCoverWhole, useModelName, useWholeLines, type Board } from "./parts";
import { Scene } from "./scenes";
import { say, shotsOf, stagesOf, text } from "./say";

/* ── The chain ─────────────────────────────────────────────────────────── */

interface Link { name: string; stage?: Stage; at: "past" | "here" | "ahead" }

/** The chain's links in order, with the place between two stages as a link of its own. */
function links(task: Task): Link[] {
  const stages = task.stages ?? [];
  const here = standsAt(task);
  const row: Link[] = stages.map((stage, index) => ({ name: stage.name, stage, at: task.between ? (index <= here ? "past" : "ahead") : index < here ? "past" : index === here ? "here" : "ahead" }));
  if (task.between) row.splice(here + 1, 0, { name: say(task.between.name), at: "here" });
  return row;
}

/** A wide card: one line, with the room given to the place the lane stands at. The state starts under that place and may run on under the stages ahead. */
function LongChain({ task }: { task: Task }) {
  const row = links(task);
  const here = row.findIndex((link) => link.at === "here");
  return (
    <ol className="v1-long" style={{ gridTemplateColumns: row.map((link) => link.at === "here" ? "minmax(0, 1fr)" : "auto").join(" ") }}>
      {row.map((link, index) => (
        <li key={link.name} data-at={link.at} data-last={index === row.length - 1 ? "" : undefined}>
          <span className="v1-line">{link.at === "here" ? <><Dot task={task} /><Capsule task={task} /></> : <Node state={link.at === "past" ? "done" : "todo"} />}</span>
          <a className="v1-name" {...toWindow}>{link.stage ? <ModelMark stage={link.stage} /> : null}{link.name}</a>
        </li>
      ))}
      {here < 0 ? null : <li className="v1-under" style={{ gridColumn: `${here + 1} / -1` }}><span className="v1-say"><span>{say(task.state)}</span>{task.question ? <Answer /> : null}</span></li>}
    </ol>
  );
}

/** A narrow card and the phone: the same chain standing up, what is behind it folded into a count. */
function TallChain({ task, tokens, wide = false }: { task: Task; tokens: ReactNode; wide?: boolean }) {
  const row = links(task);
  const past = row.filter((link) => link.at === "past");
  const ahead = row.filter((link) => link.at === "ahead");
  const here = row.find((link) => link.at === "here");
  const finished = task.doing === "done";
  return (
    <div className="v1-stand">{tokens}<ol className="v1-tall">
      {finished || past.length ? <li><Node state="done" /><a className="v1-name" {...toWindow}>{finished ? stagesOf(row.length) : past.length === 1 ? past[0]!.name : text(`${stagesOf(past.length)} пройдено`, `${stagesOf(past.length)} passed`)}</a></li> : null}
      <li data-at="here">
        <Dot task={task} />
        <span className="v1-here">
          {finished ? null : <span className="v1-head"><Capsule task={task} />{here ? <a className="v1-name" {...toWindow}>{here.stage ? <ModelMark stage={here.stage} /> : null}{here.name}</a> : null}</span>}
          <span className="v1-say"><span>{say(task.state)}</span></span>
          {task.question ? <Answer wide={wide} /> : null}
        </span>
      </li>
      {ahead.length ? <li><Node state="todo" /><span className="v1-name">{ahead.map((link) => link.name).join(", ")}</span></li> : null}
    </ol></div>
  );
}

/** The opened card: every stage on its own line with what it left behind. */
function FullChain({ task }: { task: Task }) {
  return (
    <ol className="v1-full">
      {links(task).map((link) => (
        <li key={link.name} data-at={link.at}>
          {link.at === "here" ? <Dot task={task} /> : <Node state={link.at === "past" ? "done" : "todo"} />}
          <a className="v1-name" {...toWindow}>{link.stage ? <ModelMark stage={link.stage} /> : null}{link.name}</a>
          {link.at === "here" ? <span className="v1-say"><Capsule task={task} /><span>{say(task.state)}</span></span>
            : <span className="v1-result">{link.stage?.result ? say(link.stage.result) : ""}</span>}
          <span className="v1-took">{link.stage?.took ? say(link.stage.took) : ""}</span>
        </li>
      ))}
    </ol>
  );
}

/* ── The card ──────────────────────────────────────────────────────────── */

/** The spend flap: the card's own lower edge folded out, as wide as the card. */
function Flap({ task }: { task: Task }) {
  const ref = useRef<HTMLDivElement>(null);
  const name = useModelName();
  const sum = totals(task.spent ?? []);
  useCoverWhole(ref, task.id);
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

function Card({ task, board, layout }: { task: Task; board: Board; layout: Layout }) {
  const { opened, props } = useCard(task, board);
  const spending = board.spend === task.id;
  const long = layout === "wide";
  const tokens = <Tokens task={task} open={spending} onToggle={board.setSpend} />;
  const chain = opened ? null : task.stages ? (long ? <LongChain task={task} /> : <TallChain task={task} tokens={tokens} wide={layout === "phone"} />)
    : <p className="v1-plain"><Dot task={task} /><Capsule task={task} /><span>{say(task.state)}</span></p>;
  return (
    <article className="v1-card" {...props} data-layout={layout} data-spending={spending ? "" : undefined}>
      {layout === "phone" && !opened ? null : <More task={task} board={board}><MoreHorizontal aria-hidden /></More>}
      <div className="v1-top"><Title task={task} opened={opened} />{long ? tokens : null}</div>
      {chain}
      {opened ? <Opened task={task} /> : null}
      {long || !(opened || !task.stages) ? null : tokens}
      {spending ? <Flap task={task} /> : null}
    </article>
  );
}

/* ── The columns ───────────────────────────────────────────────────────── */

const SHARES = [
  { id: "run", of: ["run"], name: ["працює", "running"] },
  { id: "wait", of: ["ask", "publish", "queue", "fail", "fix"], name: ["чекає", "waiting"] },
  { id: "pause", of: ["pause"], name: ["на паузі", "paused"] },
] as const;

/** Two pixels under the name: how much of the column runs, waits and is paused. The words are its tooltip. */
function ShareBar({ id }: { id: ColumnId }) {
  const parts = SHARES.map((share) => ({ ...share, n: TASKS[id].filter((task) => (share.of as readonly string[]).includes(task.doing)).length })).filter((share) => share.n);
  const words = parts.map((share) => `${share.n} ${text(share.name[0], share.name[1])}`).join(", ");
  return (
    <span className="v1-share" role="img" aria-label={words || text("Нічого не рухається", "Nothing is moving")} title={words || undefined}>
      {parts.map((share) => <span key={share.id} data-share={share.id} style={{ flexGrow: share.n }} />)}
    </span>
  );
}

function Column({ id, board, layout }: { id: ColumnId; board: Board; layout: Layout }) {
  const body = useRef<HTMLDivElement>(null);
  useWholeLines(body, `${board.opened}`);
  return (
    <section className="v1-column" data-column={id} aria-label={say(COLUMN_NAMES[id])}>
      <header className="v1-header"><h2>{say(COLUMN_NAMES[id])}</h2><span>{TASKS[id].length}</span><ColumnMore id={id} /><ShareBar id={id} /></header>
      <div className="br-body" ref={body}>{TASKS[id].map((task) => <Card key={task.id} task={task} board={board} layout={layout} />)}</div>
    </section>
  );
}

export function Desktop1({ root }: { root: RefObject<HTMLDivElement | null> }) {
  const board = useBoard();
  return (
    <div className="v1-board" data-spending={board.spend ? "" : undefined}>
      <Column id="inbox" board={board} layout="narrow" />
      <Column id="work" board={board} layout="wide" />
      <Strip id="waiting" />
      <Column id="done" board={board} layout="narrow" />
      {board.menu ? <FloatMenu key={board.menu.task.id} label={say(board.menu.task.title)} groups={chainMenu(board.menu.task)} place={menuBeside(root, board.menu.anchor)} onClose={() => board.setMenu(null)} /> : null}
    </div>
  );
}

export function Phone1() {
  const board = useBoard();
  const columns = usePhoneColumns({
    meta: (id) => <><b>{TASKS[id].length || text("порожньо", "empty")}</b><ShareBar id={id} /></>,
    card: (task) => <Card key={task.id} task={task} board={board} layout="phone" />,
    board,
  });
  return <>{columns}{board.menu ? <Sheet title={say(board.menu.task.title)} groups={chainMenu(board.menu.task)} onClose={() => board.setMenu(null)} /> : null}</>;
}
