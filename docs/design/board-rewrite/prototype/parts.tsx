"use client";

/* What the three variants share: the state dot and its capsule, the stage's
   model mark, tokens per engine, the menu, the phone's sheet, and the two
   measurements that keep a scroll edge or a popover from cutting a line. */

import { ChevronDown, X, type LucideIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

import { compact, modelName } from "@/components/activity/tokenParts";
import { EngineMark } from "@/components/EngineMark";
import { StageGlyph } from "@/components/kanban/StageGlyph";
import type { StageChipState } from "@/components/pipelines/pipelineModel";
import { useLocale } from "@/lib/i18n";

import { standsAt, type Spent, type Stage, type StageState, type Task } from "./data";
import { LOCALE, say, text } from "./say";

const NBSP = "\u00a0";

/* ── State ─────────────────────────────────────────────────────────────── */

/** What the dot's popover never covers: the card's state, its question, its pictures and its buttons. The title goes under it only on a phone row that has no other room. */
const KEPT = ".v1-head, .v1-say, .v1-plain, .v2-lead, .v2-question, .v3-state, .v3-ask, .br-dot, .br-answer, .br-shot, .br-more";

/**
 * Puts the popover inside the dot's own card: over empty space when there is
 * room for it, else over whole lines that say less than the state. It stands as
 * three lines or lies as one, whichever covers less and stays nearer the dot.
 */
function placePop(dot: HTMLElement) {
  const pop = dot.querySelector<HTMLElement>(".br-dot-pop")!;
  const card = dot.closest<HTMLElement>("[data-br-card]");
  if (!card) return;
  const own = card.getBoundingClientRect();
  const view = card.closest(".br-body")?.getBoundingClientRect() ?? own;
  const room = { left: own.left + 4, right: own.right - 4, top: Math.max(own.top, view.top) + 3, bottom: Math.min(own.bottom, view.bottom) - 3 };
  const lines = ink(card, pop, ".br-token, .br-shot, .br-more, .v3-beads > span");
  const kept = lines.filter((line) => line.holder.closest(KEPT));
  const loose = lines.filter((line) => !line.holder.closest(KEPT));
  const meets = (a: Edge, b: Edge) => a.left < b.right + 6 && a.right > b.left - 6 && a.top < b.bottom + 1 && a.bottom > b.top - 1;
  const at = dot.getBoundingClientRect();
  let best: { box: Edge; row: boolean; cost: number } | null = null;
  pop.style.cssText = "display: flex; visibility: hidden";
  for (const row of [false, true]) {
    pop.toggleAttribute("data-row", row);
    const { width, height } = pop.getBoundingClientRect();
    const lefts = [at.left - 8, room.right - width, ...lines.flatMap((line) => [line.left - 11, line.right + 8])];
    for (const left of lefts) for (let top = room.top; top + height <= room.bottom; top += 0.5) {
      const box = { left, right: left + width, top, bottom: top + height };
      const under = new Set<Ink>();
      for (let grew = true; grew;) {
        grew = false;
        for (const line of loose) if (!under.has(line) && meets(box, line)) {
          under.add(line); grew = true;
          box.left = Math.min(box.left, line.left - 4); box.right = Math.max(box.right, line.right + 4);
          box.top = Math.min(box.top, line.top); box.bottom = Math.max(box.bottom, line.bottom);
        }
      }
      if (box.left < room.left || box.right > room.right || box.top < room.top || box.bottom > room.bottom || kept.some((line) => meets(box, line))) continue;
      const away = Math.hypot(Math.max(box.left - at.right, at.left - box.right, 0), Math.max(box.top - at.bottom, at.top - box.bottom, 0));
      const cost = away + [...under].reduce((sum, line) => sum + (line.holder.closest(".br-title") ? 1000 : 60), 0);
      if (!best || cost < best.cost) best = { box, row, cost };
    }
  }
  pop.toggleAttribute("data-row", best?.row ?? false);
  pop.style.cssText = best ? `left: ${best.box.left - at.left}px; top: ${best.box.top - at.top}px; min-width: ${best.box.right - best.box.left}px; min-height: ${best.box.bottom - best.box.top}px` : "";
}

/** 8 px, and at most three short lines in its popover on hover or focus. */
export function Dot({ task }: { task: Task }) {
  const id = useId();
  return (
    <span className="br-dot" data-doing={task.doing} role="img" tabIndex={0} aria-label={say(task.state)} aria-describedby={id} onClick={(event) => event.stopPropagation()}
      onPointerEnter={(event) => placePop(event.currentTarget)} onFocus={(event) => placePop(event.currentTarget)}>
      <span className="br-dot-pop" id={id} role="tooltip">{task.dot.map((line, index) => <span key={index}>{say(line)}</span>)}</span>
    </span>
  );
}

/** How far the task is, by the agents' estimate: a capsule 28 px long, right beside the dot. */
export function Capsule({ task }: { task: Task }) {
  if (task.percent === undefined) return null;
  return (
    <span className="br-capsule" data-doing={task.doing} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.percent}
      aria-label={text("Скільки зроблено", "How much is done")}>
      <span style={{ width: `${task.percent}%` }} />
    </span>
  );
}

const CHIP: Record<StageState, StageChipState> = { done: "passed", run: "running", ask: "needs_decision", pause: "pending", fix: "failed", todo: "pending" };

/** The model a stage runs on. Only a stage that runs glows. */
export function ModelMark({ stage }: { stage: Stage }) {
  return <StageGlyph state={CHIP[stage.state]} model={{ engine: stage.engine, model: stage.model }} fallback="mark" badge={false}
    motion={stage.state === "run" ? "ordinary" : stage.state === "todo" || stage.state === "pause" ? "waiting" : "still"} title={stage.model} />;
}

/** The mark of a stage's own state on the line: a tick, a ring or the task's dot. */
export function Node({ state }: { state: "done" | "todo" }) {
  return state === "done"
    ? <svg className="br-node" data-state="done" viewBox="0 0 12 12" aria-hidden><path d="m2.6 6.4 2.4 2.4 4.6-5" /></svg>
    : <span className="br-node" data-state="todo" aria-hidden />;
}

/** The stage the lane stands at, in words: «Build», «зупинено на Build» in a pause, or «після Build» while it waits between two stages. */
export function placeName(task: Task): string {
  const stage = task.stages?.[standsAt(task)];
  if (!stage) return "";
  if (task.doing === "pause") return text(`зупинено на${NBSP}${stage.name}`, `stopped at${NBSP}${stage.name}`);
  return task.between ? text(`після${NBSP}${stage.name}`, `after${NBSP}${stage.name}`) : stage.name;
}

/** Opens the product's one large window; nothing of it is drawn in the card. */
export const toWindow = { href: "#window", onClick: (event: React.MouseEvent) => { event.preventDefault(); event.stopPropagation(); } };

/* ── Spend ─────────────────────────────────────────────────────────────── */

export interface SpendTotals { engines: Array<{ engine: Spent["engine"]; name: string; tokens: number }>; rows: Spent[]; tokens: number; usd: number; missing: Spent[] }

export function totals(spent: Spent[]): SpendTotals {
  const engines = (["claude", "codex"] as const).map((engine) => ({ engine, name: engine === "claude" ? "Claude" : "Codex", tokens: spent.filter((row) => row.engine === engine).reduce((sum, row) => sum + row.tokens, 0) })).filter((row) => row.tokens > 0);
  return {
    engines, rows: spent, tokens: spent.reduce((sum, row) => sum + row.tokens, 0),
    usd: spent.reduce((sum, row) => sum + (row.usd ?? 0), 0), missing: spent.filter((row) => row.usd === null),
  };
}

export const tokensOf = (value: number) => compact(value, LOCALE).replace(/\s/g, NBSP);
export const usdOf = (value: number) => `≈$${new Intl.NumberFormat(LOCALE === "uk" ? "uk-UA" : "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;
export const noPrice = () => text("ціни немає", "no price yet");

export function useModelName() {
  const { t } = useLocale();
  return (row: Spent) => modelName(row.model, row.engine, t);
}

/** Tokens per engine: one mark, one number, the same for both. It is text that answers a press, with no box of its own. */
export function Tokens({ task, open, onToggle }: { task: Task; open: boolean; onToggle: (id: string | null) => void }) {
  const mark = useRef<HTMLSpanElement>(null);
  const kept = useRef(false);
  const wait = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(wait.current), []);
  /* Opened by the pointer resting here, the spend goes when the pointer leaves the card; opened by a press, it stays until the next one. */
  useEffect(() => {
    if (!open) { kept.current = false; return; }
    const card = mark.current?.closest("[data-br-card]");
    const leave = () => { if (!kept.current) onToggle(null); };
    card?.addEventListener("pointerleave", leave);
    return () => card?.removeEventListener("pointerleave", leave);
  }, [open, onToggle]);
  const press = () => { clearTimeout(wait.current); const close = open && kept.current; kept.current = !close; onToggle(close ? null : task.id); };
  if (!task.spent?.length) return null;
  const sum = totals(task.spent);
  return (
    <span ref={mark} className="br-tokens" role="button" tabIndex={0} aria-expanded={open} data-br-spend={task.id}
      aria-label={text("Витрати задачі: ", "Task spend: ") + sum.engines.map((row) => `${row.name} ${tokensOf(row.tokens)}`).join(", ")}
      onPointerEnter={(event) => { if (event.pointerType === "mouse" && !open) wait.current = setTimeout(() => onToggle(task.id), 180); }} onPointerLeave={() => clearTimeout(wait.current)}
      onClick={(event) => { event.stopPropagation(); press(); }}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); press(); } }}>
      {sum.engines.map((row) => <span key={row.engine} className="br-token"><EngineMark engine={row.engine} size={12} />{tokensOf(row.tokens)}</span>)}
    </span>
  );
}

/* ── Whole lines ───────────────────────────────────────────────────────── */

interface Edge { left: number; right: number; top: number; bottom: number }
interface Ink extends Edge { holder: Element }

/** Every line of text and every picture under `root`, except what `skip` holds; `also` names more marks to count. */
export function ink(root: Element, skip?: Element | null, also?: string): Ink[] {
  const found: Ink[] = [];
  const add = (holder: Element, { left, right, top, bottom }: DOMRect) => { found.push({ holder, left, right, top, bottom }); };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent?.trim() || skip?.contains(node)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const box of range.getClientRects()) if (box.width > 1 && box.height > 1) add(node.parentElement!, box);
  }
  for (const element of root.querySelectorAll(`svg, .br-dot, .br-node, .br-answer, .v2-spine > i${also ? `, ${also}` : ""}`)) if (!skip?.contains(element)) add(element, element.getBoundingClientRect());
  return found;
}

/** The nearest edge above `y` that passes between lines. */
export function above(y: number, lines: Edge[]): number {
  for (;;) {
    const cut = lines.filter((line) => line.top < y - 0.5 && line.bottom > y + 0.5);
    if (!cut.length) return y;
    y = Math.min(...cut.map((line) => line.top)) - 4;
  }
}

/** The nearest edge below `y` that passes between lines. */
export function below(y: number, lines: Edge[]): number {
  for (;;) {
    const cut = lines.filter((line) => line.top < y - 0.5 && line.bottom > y + 0.5);
    if (!cut.length) return y;
    y = Math.max(...cut.map((line) => line.bottom)) + 4;
  }
}

/** Another way to end a column (../open-card/edge.ts); true when it has done so. While the column moves it shows everything. */
export type Edging = (column: HTMLElement, moving: boolean) => boolean;

/** A column that has more than it can show ends between two lines, so its last row is whole, wherever a scroll comes to rest. */
export function useWholeLines(ref: RefObject<HTMLElement | null>, key: string, edging?: Edging) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const fit = () => {
      element.style.maxHeight = "";
      if (edging?.(element, false)) return;
      if (element.scrollHeight - element.scrollTop <= element.clientHeight + 1) return;
      const box = element.getBoundingClientRect();
      element.style.maxHeight = `${Math.floor(above(box.bottom, ink(element).filter((line) => line.bottom > box.top)) - box.top)}px`;
    };
    fit();
    let rest: ReturnType<typeof setTimeout> | null = null;
    const free = () => { element.style.maxHeight = ""; edging?.(element, true); if (rest) clearTimeout(rest); rest = setTimeout(fit, 160); };
    const watch = new ResizeObserver(fit);
    if (element.parentElement) watch.observe(element.parentElement);
    element.addEventListener("scroll", free, { passive: true });
    return () => { if (rest) clearTimeout(rest); watch.disconnect(); element.removeEventListener("scroll", free); };
  }, [ref, key, edging]);
}

/** A spend that opens low in its column is brought into view whole. */
export function useInView(ref: RefObject<HTMLElement | null>) {
  useEffect(() => { ref.current?.scrollIntoView({ block: "nearest" }); }, [ref]);
}

/** A panel over the board covers the lines under its foot whole. */
export function useCoverWhole(ref: RefObject<HTMLElement | null>, key: string | null) {
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel || !key) return;
    panel.style.minHeight = "";
    const board = panel.closest("[data-br-board]") ?? document.body;
    const box = panel.getBoundingClientRect();
    const under = ink(board, panel).filter((line) => line.right > box.left && line.left < box.right);
    const foot = below(box.bottom, under);
    if (foot > box.bottom && foot < innerHeight - 4) panel.style.minHeight = `${foot - box.top}px`;
  }, [ref, key]);
}

/* ── Menu ──────────────────────────────────────────────────────────────── */

export interface Entry { icon: LucideIcon; name: string; tone?: "danger"; fits?: boolean; inside?: Array<{ icon: LucideIcon; name: string; on?: boolean }> }
export type Groups = Entry[][];

function Rows({ groups, onDone }: { groups: Groups; onDone: () => void }) {
  const [section, setSection] = useState<string | null>(null);
  return groups.map((group, index) => (
    <div className="br-menu-group" role="group" key={index}>
      {group.map((entry) => {
        const open = section === entry.name;
        return (
          <div key={entry.name} role="none">
            <button type="button" role="menuitem" className="br-menu-row" data-tone={entry.tone} data-fits={entry.fits ? "" : undefined} aria-expanded={entry.inside ? open : undefined}
              onClick={() => (entry.inside ? setSection(open ? null : entry.name) : onDone())}>
              <entry.icon aria-hidden /><span>{entry.name}</span>{entry.inside ? <ChevronDown className="br-menu-fold" aria-hidden /> : null}
            </button>
            {open ? <div className="br-menu-inside" role="group" aria-label={entry.name}>
              {entry.inside!.map((row) => (
                <button key={row.name} type="button" role="menuitem" className="br-menu-row" aria-current={row.on || undefined} onClick={onDone}><row.icon aria-hidden /><span>{row.name}</span></button>
              ))}
            </div> : null}
          </div>
        );
      })}
    </div>
  ));
}

export interface MenuPlace { left: number; top: number; width: number }

/** The desktop menu. `place` puts it where it hides neither the card it is about nor half a line of another. */
export function FloatMenu({ label, groups, place, onClose }: { label: string; groups: Groups; place: () => MenuPlace; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<MenuPlace | null>(null);
  useLayoutEffect(() => {
    const height = ref.current!.offsetHeight;
    const spot = place();
    const lines = ink(document.querySelector("[data-br-board]") ?? document.body, ref.current).filter((line) => line.right > spot.left && line.left < spot.left + spot.width);
    setAt({ ...spot, top: Math.max(56, above(Math.min(spot.top, innerHeight - height - 12), lines)) });
    // The place is chosen once, when the menu opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useCoverWhole(ref, at && `${at.top}`);
  /* An unfolded section lifts the menu as far as it needs; folding it puts the menu back. */
  useEffect(() => {
    const panel = ref.current!;
    if (!at) return;
    const watch = new ResizeObserver(() => { panel.style.top = `${Math.max(8, Math.min(at.top, innerHeight - 8 - panel.offsetHeight))}px`; });
    watch.observe(panel);
    return () => watch.disconnect();
  }, [at]);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    const away = (event: PointerEvent) => { if (!ref.current?.contains(event.target as globalThis.Node)) onClose(); };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); onClose(); return; }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const rows = [...ref.current!.querySelectorAll<HTMLElement>("button")];
      const now = rows.indexOf(document.activeElement as HTMLElement);
      rows[(now + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key, true); };
  }, [onClose]);
  return createPortal(
    <div ref={ref} className="br br-menu" role="menu" aria-label={label} data-br-menu="" style={at ? { left: at.left, top: at.top, width: at.width } : { left: 0, top: 0, width: 300, visibility: "hidden" }}>
      <Rows groups={groups} onDone={onClose} />
    </div>, document.body);
}

/** The phone's menu: the same rows in a sheet, 46 px each. Everything behind it is inert. */
export function Sheet({ title, groups, onClose }: { title: string; groups: Groups; onClose: () => void }) {
  useEffect(() => {
    const root = document.getElementById("root");
    root?.setAttribute("inert", "");
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", key);
    return () => { root?.removeAttribute("inert"); document.removeEventListener("keydown", key); };
  }, [onClose]);
  return createPortal(
    <div className="br br-sheet-layer">
      <div className="br-scrim" onClick={onClose} />
      <div className="br-sheet" role="dialog" aria-modal aria-label={title} data-br-menu="">
        <span className="br-grab" aria-hidden />
        <div className="br-sheet-head">
          <h2>{title}</h2>
          <button type="button" aria-label={text("Закрити", "Close")} onClick={onClose}><X aria-hidden /></button>
        </div>
        <div role="menu" aria-label={title}><Rows groups={groups} onDone={onClose} /></div>
      </div>
    </div>, document.body);
}

/* ── One board's open things ───────────────────────────────────────────── */

export interface Board {
  opened: string | null;
  spend: string | null;
  menu: { task: Task; anchor: HTMLElement } | null;
  open: (id: string | null) => void;
  setSpend: (id: string | null) => void;
  setMenu: (menu: Board["menu"]) => void;
}

export function useBoard(): Board {
  const [opened, open] = useState<string | null>(null);
  const [spend, setSpend] = useState<string | null>(null);
  const [menu, setMenu] = useState<Board["menu"]>(null);
  useEffect(() => {
    if (!spend) return;
    const away = (event: PointerEvent) => { if (!(event.target as Element).closest("[data-br-spend], [data-br-spend-pop]")) setSpend(null); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setSpend(null); };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key); };
  }, [spend]);
  return { opened, spend, menu, open, setSpend, setMenu };
}

/**
 * What every card does: a press on its title or body opens it in place, and
 * the menu comes by the right button, a long press, or the ⋯ that shows over
 * the card's top edge while the pointer or the focus is on it.
 */
export function useCard(task: Task, board: Board) {
  const opened = board.opened === task.id;
  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);
  const release = () => { if (hold.current) clearTimeout(hold.current); hold.current = null; };
  return {
    opened,
    props: {
      "data-br-card": task.id,
      "data-doing": task.doing,
      "data-opened": opened ? "" : undefined,
      "data-menu": board.menu?.task.id === task.id ? "" : undefined,
      onClick: () => { if (held.current) { held.current = false; return; } board.open(opened ? null : task.id); },
      onContextMenu: (event: React.MouseEvent<HTMLElement>) => { event.preventDefault(); held.current = false; board.setMenu({ task, anchor: event.currentTarget }); },
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        if (event.pointerType === "mouse") return;
        const anchor = event.currentTarget;
        hold.current = setTimeout(() => { held.current = true; board.setMenu({ task, anchor }); }, 450);
      },
      onPointerUp: release, onPointerCancel: release, onPointerLeave: release,
    },
  };
}

/** The title is the card's own button for the keyboard and assistive tech. */
export function Title({ task, opened }: { task: Task; opened: boolean }) {
  return <h3 className="br-title"><button type="button" aria-expanded={opened}>{say(task.title)}</button></h3>;
}

export function More({ task, board, children }: { task: Task; board: Board; children: ReactNode }) {
  return (
    <button type="button" className="br-more" aria-haspopup="menu" aria-label={text(`Дії з задачею «${say(task.title)}»`, `Actions for “${say(task.title)}”`)} title={text("Дії з задачею", "Task actions")}
      data-br-more={task.id} aria-expanded={board.menu?.task.id === task.id} onClick={(event) => { event.stopPropagation(); board.setMenu({ task, anchor: event.currentTarget }); }}>{children}</button>
  );
}

export function Answer({ wide = false }: { wide?: boolean }) {
  return <a className="br-answer" data-wide={wide ? "" : undefined} {...toWindow}>{text("Відповісти", "Answer")}</a>;
}
