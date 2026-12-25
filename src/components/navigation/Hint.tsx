"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Z } from "../layers";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

interface Size { width: number; height: number }
export interface HintBox {
  left: number;
  top: number;
  width?: number;
  /** The line from the row to a box that found its place above or below it. */
  lead?: { left: number; top: number; width: number; height: number; down: boolean };
}
/** Where a popover goes, read from its trigger and its own size. */
export type HintPlace = (trigger: HTMLElement, panel: Size) => HintBox;

/**
 * A small mark that says itself in words on hover, focus or a press. `place`
 * puts the words where they hide nothing they explain: `besideRow` for a row
 * of the sidebar, `overFoot` for a card of the Overview. The whole sentence is the mark's accessible name.
 */
export function Hint({ text, label, place, children, className = "", tabIndex }: {
  /** One line, or a few short ones. */
  text: string | readonly string[];
  /** Whose mark it is; it starts the accessible name. */
  label: string;
  place: HintPlace;
  children: ReactNode;
  className?: string;
  /** -1 where the arrow keys move between rows and one row is the Tab stop. */
  tabIndex?: number;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const lines = typeof text === "string" ? [text] : text;
  const words = lines.join(". ");
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<HintBox | null>(null);
  const placed = useRef(place);
  const id = useId();
  useEffect(() => { placed.current = place; });
  useLayoutEffect(() => {
    if (open && trigger.current && panel.current) setBox(placed.current(trigger.current, panel.current.getBoundingClientRect()));
  }, [open, words]);
  useEffect(() => {
    if (!open) return;
    /* A list that scrolls or a window that changes size leaves the words beside nothing. */
    const close = () => setOpen(false);
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-hint=""
        tabIndex={tabIndex}
        aria-label={`${label}: ${words}`}
        aria-describedby={open ? id : undefined}
        className={`relative grid shrink-0 place-items-center rounded-full before:absolute before:-inset-2 before:content-[''] ${FOCUS} ${className}`}
        onPointerEnter={() => setOpen(true)}
        onPointerLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={(event) => { event.stopPropagation(); setOpen(true); }}
      >
        {children}
      </button>
      {open ? createPortal(
        <>
          {box?.lead ? (
            <svg aria-hidden="true" data-hint-lead="" className={`pointer-events-none fixed ${Z.tooltip} text-muted`} width={box.lead.width} height={box.lead.height + 2} style={{ left: box.lead.left, top: box.lead.top - 1 }}>
              <path fill="none" stroke="currentColor" d={box.lead.down ? `M0 1.5H${box.lead.width - 2.5}V${box.lead.height + 0.5}H${box.lead.width}` : `M0 ${box.lead.height + 0.5}H${box.lead.width - 2.5}V1.5H${box.lead.width}`} />
            </svg>
          ) : null}
          <div
            ref={panel}
            id={id}
            role="tooltip"
            data-hint-panel=""
            className={`pointer-events-none fixed ${Z.tooltip} w-max whitespace-nowrap rounded-control border border-strong bg-raised px-2 py-[3px] text-label leading-[14px] text-primary shadow-2`}
            style={box ? { left: box.left, top: box.top, minWidth: box.width } : { left: 0, top: 0, visibility: "hidden" }}
          >
            {lines.map((line) => <span key={line} className="block">{line}</span>)}
          </div>
        </>,
        document.body,
      ) : null}
    </>
  );
}

/** The room a popover keeps from every word it could hide. */
const CLEAR = 4;

interface Taken { top: number; bottom: number }

/**
 * The heights at which words and small marks stand in the strip `left` to
 * `right` of `page`. A subtree that lies wholly outside the strip is skipped
 * without being read, so a board of hundreds of cards costs one column of it.
 */
function takenHeights(page: Element, left: number, right: number, into: Taken[]): void {
  const inStrip = (box: DOMRect, clear: number) => box.right + clear > left && box.left - clear < right;
  /* What a scrolled list has cut away hides nothing. */
  const visit = (element: Element, clip: Taken) => {
    for (const child of element.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (!child.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        for (const box of range.getClientRects()) {
          if (inStrip(box, CLEAR) && box.bottom > clip.top && box.top < clip.bottom) into.push({ top: box.top - CLEAR, bottom: box.bottom + CLEAR });
        }
        continue;
      }
      if (!(child instanceof Element)) continue;
      const box = child.getBoundingClientRect();
      if (child.tagName.toLowerCase() === "svg" || child.tagName === "IMG") {
        if (box.width && box.width <= 32 && inStrip(box, 1) && box.bottom > clip.top && box.top < clip.bottom) into.push({ top: box.top - 1, bottom: box.bottom + 1 });
        continue;
      }
      if (box.width && box.height && !inStrip(box, CLEAR)) continue;
      const scrolls = child.scrollHeight > child.clientHeight + 1 && child.clientHeight > 0 && getComputedStyle(child).overflowY !== "visible";
      visit(child, scrolls ? { top: Math.max(clip.top, box.top), bottom: Math.min(clip.bottom, box.bottom) } : clip);
    }
  };
  visit(page, { top: 0, bottom: window.innerHeight });
}

/**
 * Past the sidebar's edge, so every name in the list stays readable, at the
 * nearest height where the words touch no word of the page beside it. Where
 * that is not the row's own height, a line along the edge leads from the row.
 */
export const besideRow = (selector: string): HintPlace => (trigger, { width, height }) => {
  const row = (trigger.closest<HTMLElement>(selector) ?? trigger).getBoundingClientRect();
  const sidebar = trigger.closest<HTMLElement>("[data-project-rail]");
  const left = (sidebar?.getBoundingClientRect().right ?? row.right) + 5;
  const inside = (top: number) => Math.max(CLEAR, Math.min(window.innerHeight - height - CLEAR, top));
  const middle = Math.round(row.top + row.height / 2);
  const level = inside(Math.round(middle - height / 2));
  const taken: Taken[] = [];
  for (const page of sidebar?.parentElement?.children ?? []) if (page !== sidebar) takenHeights(page, left, left + width, taken);
  const free = (top: number) => inside(top) === top && !taken.some((words) => words.bottom > top && words.top < top + height);
  let top = level;
  for (let step = 0; step < window.innerHeight; step += 1) {
    const found = [level + step, level - step].find(free);
    if (found !== undefined) { top = found; break; }
  }
  if (top < middle && top + height > middle) return { left, top };
  const end = top + height / 2;
  return { left, top, lead: { left: row.right, width: left - row.right, top: Math.min(middle, end), height: Math.abs(end - middle), down: end > middle } };
};

/** Over the foot of its own card, clear of the title: a card's words are read from its title, and no other card loses any. */
export const overFoot: HintPlace = (trigger, { width, height }) => {
  const card = trigger.closest<HTMLElement>("[data-card]") ?? trigger;
  const box = card.getBoundingClientRect();
  const title = card.querySelector("[data-card-title]")?.getBoundingClientRect() ?? box;
  const row = card.querySelector("[data-card-foot]")?.lastElementChild?.getBoundingClientRect() ?? box;
  const left = Math.max(CLEAR, Math.min(box.left + 4, window.innerWidth - width - CLEAR));
  return { left, top: Math.max(title.bottom + CLEAR, Math.round(row.top + (row.height - height) / 2)), width: box.right - 4 - left };
};
