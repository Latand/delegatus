"use client";

import { useLayoutEffect, type RefObject } from "react";

/* The way back to the tail floats at the feed's bottom right. Rows keep their
   small controls at that edge too, so once the feed rests it steps left of the
   ones it would lie on. A row's own line is a control as wide as the feed: the
   pill may stand at its end, as over any line. */

const EDGE_PX = 8;
const GAP_PX = 4;
/** Less than the smallest control, so none slips between two points. */
const STEP_PX = 12;
const REST_MS = 120;
const CONTROLS = "button, a[href], input, select, summary, [role=button]";

export interface Box { left: number; right: number; top: number; bottom: number }

/** How far from the feed's right edge a box of `width` stands clear of controls. */
export function clearRight(feed: Box, width: number, controlIn: (left: number, right: number) => Box | null): number {
  let right = EDGE_PX;
  for (let tries = 0; tries < 6; tries += 1) {
    const end = feed.right - right, start = end - width;
    if (start < feed.left + EDGE_PX) return EDGE_PX;
    const control = controlIn(start, end);
    if (!control) return right;
    right = Math.ceil(feed.right - control.left) + GAP_PX;
  }
  return EDGE_PX;
}

function place(strip: HTMLElement, scroller: HTMLElement): void {
  const doc = strip.ownerDocument;
  const feed = scroller.getBoundingClientRect(), at = strip.getBoundingClientRect();
  if (!at.width || !feed.width || typeof doc.elementsFromPoint !== "function") return;
  const steps = (from: number, to: number) => {
    const count = Math.max(1, Math.ceil((to - from - 2) / STEP_PX));
    return Array.from({ length: count + 1 }, (_, index) => from + 1 + ((to - from - 2) * index) / count);
  };
  const rows = steps(at.top, at.bottom);
  const right = clearRight(feed, at.width, (left, end) => {
    let first: Box | null = null;
    for (const x of steps(left, end)) for (const y of rows) {
      for (const element of doc.elementsFromPoint(x, y)) {
        const control = scroller.contains(element) ? element.closest(CONTROLS) : null;
        const box = control?.getBoundingClientRect();
        if (box && box.width < feed.width / 2 && (!first || box.left < first.left)) first = box;
      }
    }
    return first;
  });
  strip.style.right = `${right}px`;
}

export function useWayBackPlace(shown: boolean, strip: RefObject<HTMLElement | null>, scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!shown || !el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const now = () => { if (strip.current) place(strip.current, el); };
    const rested = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(now, REST_MS);
    };
    now();
    el.addEventListener("scroll", rested, { passive: true });
    /* An opened output or a grown field moves the rows without a scroll. */
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(rested);
    for (const box of [el, content.current, strip.current]) if (box) sizes?.observe(box);
    return () => {
      if (timer) clearTimeout(timer);
      el.removeEventListener("scroll", rested);
      sizes?.disconnect();
    };
  }, [shown, strip, scroller, content]);
}
