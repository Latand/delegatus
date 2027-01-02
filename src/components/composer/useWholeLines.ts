"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** One thing a list shows whole: a notice, a card, a row of the queue. `ends` is false inside one that fell into parts. */
interface Line { element: HTMLElement; top: number; bottom: number; ends: boolean }
/** What a list shows at rest: its lines `first` to `last`, scrolled to `top`. */
interface Rest { first: number; last: number; top: number }

const QUEUE = '[data-testid="native-queue-panel"]';
const RECEIPTS = '[data-testid="composer-receipts"]';
const OPEN_LIST = "[data-runtime-receipt-stack][open]";
const HOLD = "[data-runtime-switch-hold]";

const styleOf = (element: Element) => element.ownerDocument.defaultView!.getComputedStyle(element);
/** In sight and in the flow: words kept for a screen reader are no line. */
const drawn = (element: Element): element is HTMLElement => element.getClientRects().length > 0 && !["absolute", "fixed"].includes(styleOf(element).position);
const heightOf = (element: Element) => element.getBoundingClientRect().height;

/** A line that no room can hold falls apart into its words and its controls. */
function parts(element: HTMLElement): HTMLElement[] {
  const inside = [...element.children].filter(drawn).flatMap((child) => (child.tagName === "DIV" ? parts(child) : [child]));
  return inside.length ? inside : [element];
}

function linesOf(scroller: HTMLElement, items: HTMLElement[], room: number): Line[] {
  const origin = scroller.getBoundingClientRect().top + scroller.clientTop - scroller.scrollTop;
  const lines = items.flatMap((item) => (heightOf(item) <= room + 0.5 ? [item] : parts(item)).map((element, index, all) => {
    const at = element.getBoundingClientRect();
    return { element, top: at.top - origin, bottom: at.bottom - origin, ends: index === all.length - 1 };
  }));
  /* Controls beside words end where the lower of the two ends. */
  for (let index = 1; index < lines.length; index += 1) lines[index]!.bottom = Math.max(lines[index]!.bottom, lines[index - 1]!.bottom);
  for (let index = lines.length - 2; index >= 0; index -= 1) lines[index]!.top = Math.min(lines[index]!.top, lines[index + 1]!.top);
  if (lines.length) lines[0]!.top = 0;
  return lines;
}

/** The whole lines to show around where the list was left. */
export function restAt(lines: readonly Pick<Line, "top" | "bottom" | "ends">[], room: number, { from, atEnd, on, before }: { from: number; atEnd: boolean; on: number; before?: Rest }): Rest {
  const fits = (first: number, last: number) => lines[last]!.bottom - lines[first]!.top <= room + 0.5;
  const around = (line: number): Rest => {
    let first = line, last = line;
    while (last + 1 < lines.length && fits(first, last + 1)) last += 1;
    while (first > 0 && fits(first - 1, last)) first -= 1;
    /* It ends after a whole thing before it ends inside one. */
    const end = lines.findLastIndex((line, index) => line.ends && index >= first && index <= last);
    if (end >= line) last = end;
    return { first, last, top: lines[first]!.top };
  };
  if (on >= 0) return around(on);
  if (atEnd) return around(lines.length - 1);
  const over = lines.findIndex((line) => line.top <= from && line.bottom >= from + room);
  const nearest = over >= 0 ? over : lines.reduce((best, line, index) => (Math.abs(line.top - from) < Math.abs(lines[best]!.top - from) ? index : best), 0);
  const rest = around(nearest);
  /* Scrolled on, a list does not come back to the lines it left. */
  if (before && before.first === rest.first && before.last === rest.last) {
    if (from > before.top + 1 && rest.last + 1 < lines.length) return around(rest.last + 1);
    if (from < before.top - 1 && rest.first > 0) return around(rest.first - 1);
  }
  return rest;
}

function markEdges(list: HTMLElement): void {
  list.toggleAttribute("data-above", list.scrollTop > 1);
  list.toggleAttribute("data-below", list.scrollTop + list.clientHeight < list.scrollHeight - 1);
}

/**
 * What stands over the message field ends on whole lines. When the room cannot
 * hold the queue or the undelivered messages, each is as high as the lines that
 * fit, and `data-above` and `data-below` say on which side there is more. Cut by
 * the room itself, a line read as lying under the field (operator, 2026-12-25).
 *
 * The opened list of undelivered messages comes before the notices over it:
 * they give up their room and stay one scroll above. `floor` is the height that
 * list holds while it is open. `onNeed` hears the least height in which the
 * queue, a held message or that list can be read and answered, 0 without them.
 */
export function useWholeLines(regionRef: RefObject<HTMLElement | null>, { shown, open, floor, onNeed }: {
  shown: boolean; open: number | null; floor: number | null; onNeed?: (px: number) => void;
}): void {
  const memory = useRef({ rests: new WeakMap<HTMLElement, Rest>(), onList: false });
  const listOpen = open !== null;
  useEffect(() => { memory.current.onList = listOpen; }, [listOpen]);
  useLayoutEffect(() => {
    const region = regionRef.current;
    if (!region || !shown) return;
    const state = memory.current;
    if (listOpen) state.onList = true;

    const settle = (list: HTMLElement, room: number, items: HTMLElement[], left: { from: number; atEnd: boolean }, scrolled: boolean) => {
      list.removeAttribute("data-lines");
      for (const marked of list.querySelectorAll("[data-line]")) marked.removeAttribute("data-line");
      if (!(room > 0) || list.scrollHeight <= room + 0.5) { state.rests.delete(list); markEdges(list); return; }
      const lines = linesOf(list, items, room);
      if (!lines.length) return;
      const openList = lines.findIndex((line) => line.element.matches(OPEN_LIST));
      const rest = restAt(lines, room, { ...left, on: state.onList && !scrolled ? openList : -1, before: scrolled ? state.rests.get(list) : undefined });
      if (scrolled && openList >= 0) state.onList = rest.first <= openList && openList <= rest.last;
      /* Its own height holds the room from here on. */
      if (list.style.minHeight) list.style.minHeight = "0px";
      const { top, bottom } = { top: lines[rest.first]!.top, bottom: lines[rest.last]!.bottom };
      const whole = bottom - top <= room + 0.5;
      list.setAttribute("data-lines", "");
      for (const line of lines) line.element.setAttribute("data-line", "");
      list.style.height = `${(whole ? bottom - top : room) + list.offsetHeight - list.clientHeight}px`;
      /* Words higher than the room are read by scrolling through them. */
      rest.top = whole ? top : Math.min(Math.max(left.from, top), bottom - room);
      list.scrollTop = rest.top;
      state.rests.set(list, rest);
      markEdges(list);
    };

    const fit = (scrolled?: EventTarget | null) => {
      const kids = [...region.children].filter(drawn);
      const queue = kids.find((kid) => kid.matches(QUEUE)), receipts = kids.find((kid) => kid.matches(RECEIPTS));
      const rows = queue?.querySelector<HTMLElement>(':scope > [data-testid="native-queue-rows"]') ?? null;
      const lists = [queue, rows, receipts].filter((list) => list != null);
      const left = new Map(lists.map((list) => [list, { from: list.scrollTop, atEnd: list.scrollTop > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight - 1 }]));
      queue?.removeAttribute("data-tight");
      for (const list of lists) { list.removeAttribute("data-lines"); list.style.height = ""; }
      if (queue) queue.style.minHeight = "";
      const openList = receipts?.querySelector<HTMLElement>(`:scope > ${OPEN_LIST}`);
      // Measuring without the cap can clamp the drawer to an earlier scroll
      // position. Keep the operator's place when the cap comes back.
      const drawerTop = openList?.scrollTop ?? 0;
      if (openList) openList.style.maxHeight = "";
      if (receipts && floor !== null) receipts.style.minHeight = region.clientHeight > 0 ? `${Math.min(floor, region.clientHeight)}px` : `${floor}px`;

      const items = receipts ? [...receipts.children].flatMap((child) => (child.matches(".fld-undelivered") ? [...child.children] : [child])).filter(drawn) : [];
      const queued = rows ? [...rows.children].filter(drawn) : [], over = queue ? [...queue.children].filter((child) => child !== rows).filter(drawn) : [];
      const style = styleOf(region), gap = parseFloat(style.rowGap) || 0, held = items[0]?.matches(HOLD);
      const queueLeast = over.reduce((sum, part) => sum + heightOf(part), 2) + (queued[0] ? heightOf(queued[0]) : 0);
      const least = kids.reduce((sum, kid) => sum + (kid === queue ? queueLeast
        : kid === receipts ? open ?? (items[0] ? heightOf(items[0]) + (held && items[1] ? gap + heightOf(items[1]) : 0) : 0)
          : kid.offsetHeight), gap * Math.max(0, kids.length - 1));
      onNeed?.(queue || held || open !== null ? Math.ceil(least + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0)) : 0);
      /* The queue's first message is whole wherever the rest keeps a line of its own beside it. */
      if (queue && receipts && least <= region.clientHeight + 0.5) queue.style.minHeight = `${queueLeast}px`;

      if (queue && rows) {
        const room = queue.clientHeight - over.reduce((sum, part) => sum + heightOf(part), 0);
        /* The header and the queue's own notices stay while a row fits under
           them; after that the whole panel scrolls. */
        const tight = queue.clientHeight > 0 && rows.scrollHeight > room + 0.5 && queued.length > 0 && heightOf(queued[0]!) > room + 0.5;
        queue.toggleAttribute("data-tight", tight);
        if (tight) settle(queue, queue.clientHeight, [...queue.children].flatMap((child) => (child === rows ? queued : [child])).filter(drawn), left.get(queue)!, scrolled === queue);
        else { settle(rows, room, queued, left.get(rows)!, scrolled === rows); markEdges(queue); }
      }
      if (receipts) {
        const room = receipts.clientHeight;
        if (openList && room > 0 && heightOf(openList) > room) openList.style.maxHeight = `${room}px`;
        settle(receipts, room, items, left.get(receipts)!, scrolled === receipts);
        if (openList && openList.scrollTop !== drawerTop) openList.scrollTop = drawerTop;
      }
    };

    let frame = 0, resting: ReturnType<typeof setTimeout> | undefined, touched = false, moved: EventTarget | null = null;
    const cancel = () => { if (frame) cancelAnimationFrame(frame); };
    const again = () => { cancel(); frame = requestAnimationFrame(() => fit()); };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(again);
    const watch = () => { sizes?.disconnect(); for (const seen of [region.closest(".fld-form"), ...region.querySelectorAll(":scope > *, :scope > * > *")]) if (seen) sizes?.observe(seen); };
    const content = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => { watch(); again(); });
    /* A list scrolled by hand ends on whole lines again once it rests. */
    const rest = () => { clearTimeout(resting); if (moved && !touched) resting = setTimeout(() => { const list = moved; moved = null; fit(list); }, 140); };
    const scroll = (event: Event) => {
      const list = event.target as HTMLElement;
      if (!list.matches(`${QUEUE}, ${QUEUE} > ul, ${RECEIPTS}`)) return;
      markEdges(list);
      const shownAt = state.rests.get(list);
      if (shownAt && Math.abs(list.scrollTop - shownAt.top) > 1) moved = list;
      rest();
    };
    const press = () => { touched = true; }, release = () => { touched = false; rest(); };
    fit();
    watch();
    content?.observe(region, { childList: true, subtree: true });
    region.addEventListener("scroll", scroll, { capture: true, passive: true });
    region.addEventListener("touchstart", press, { passive: true });
    for (const end of ["touchend", "touchcancel"] as const) region.addEventListener(end, release, { passive: true });
    return () => {
      sizes?.disconnect(); content?.disconnect(); cancel(); clearTimeout(resting);
      region.removeEventListener("scroll", scroll, { capture: true });
      region.removeEventListener("touchstart", press);
      for (const end of ["touchend", "touchcancel"] as const) region.removeEventListener(end, release);
      onNeed?.(0);
    };
  }, [regionRef, shown, listOpen, open, floor, onNeed]);
}
