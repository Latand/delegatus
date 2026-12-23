import { useLayoutEffect, type RefObject } from "react";

/*
 * Lines of text as boxes, for the three places where the board's edges meet
 * them (docs/design/board-rewrite/README.md): the foot of a column, a card's
 * menu over its neighbours, and the state dot's popover inside its own card.
 * Each keeps every line it touches whole, or covers it whole.
 */

export interface Edge { left: number; right: number; top: number; bottom: number }
export interface Ink extends Edge { holder: Element }

/** Marks that are no text and no picture, yet are read. */
const MARKS = "svg, img, .bc-dot, .bc-node, .bc-answer, .bc-capsule";

/** Every line of text and every mark under `root`, except what `skip` holds. */
export function inkOf(root: Element, skip?: Element | null): Ink[] {
  const found: Ink[] = [];
  const add = (holder: Element, { left, right, top, bottom }: DOMRect) => { if (right - left > 1 && bottom - top > 1) found.push({ holder, left, right, top, bottom }); };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent?.trim() || skip?.contains(node)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const box of range.getClientRects()) add(node.parentElement!, box);
  }
  for (const element of root.querySelectorAll(MARKS)) if (!skip?.contains(element)) add(element, element.getBoundingClientRect());
  return found;
}

const cuts = (y: number, lines: readonly Edge[]) => lines.filter((line) => line.top < y - 0.5 && line.bottom > y + 0.5);

/** The nearest edge above `y` that passes between lines. */
export function edgeAbove(y: number, lines: readonly Edge[], gap = 4): number {
  for (let edge = y; ;) {
    const cut = cuts(edge, lines);
    if (!cut.length) return edge;
    edge = Math.min(...cut.map((line) => line.top)) - gap;
  }
}

/** The nearest edge below `y` that passes between lines. */
export function edgeBelow(y: number, lines: readonly Edge[], gap = 4): number {
  for (let edge = y; ;) {
    const cut = cuts(edge, lines);
    if (!cut.length) return edge;
    edge = Math.max(...cut.map((line) => line.bottom)) + gap;
  }
}

/** The lines of the cards and column heads a box touches. Only those are read: a long column's other cards are not laid out for it. */
export function inkUnder(root: ParentNode, box: Edge): Ink[] {
  return [...root.querySelectorAll(".card, .col-head")].filter((element) => {
    const rect = element.getBoundingClientRect();
    return rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top;
  }).flatMap((element) => inkOf(element)).filter((line) => line.right > box.left && line.left < box.right);
}

/** How long a scroll rests before the column's foot is fitted again. */
const REST_MS = 160;

/**
 * A column holding more than it shows ends between two lines, so its last row
 * is whole wherever a scroll comes to rest. Only the card on the edge is read;
 * while the column scrolls it has its full height.
 */
export function useWholeLines(ref: RefObject<HTMLElement | null>, key: string): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const free = () => { if (element.style.maxHeight) element.style.maxHeight = ""; };
    const fit = () => {
      free();
      if (element.scrollHeight - element.scrollTop <= element.clientHeight + 1) return;
      const box = element.getBoundingClientRect();
      const edge = { left: box.left, right: box.right, top: box.bottom - 1, bottom: box.bottom + 1 };
      const foot = edgeAbove(box.bottom, inkUnder(element, edge));
      if (foot < box.bottom && foot > box.top + box.height / 2) element.style.maxHeight = `${Math.floor(foot - box.top)}px`;
    };
    let rest: ReturnType<typeof setTimeout> | null = setTimeout(fit, REST_MS);
    const again = () => {
      free();
      if (rest) clearTimeout(rest);
      rest = setTimeout(fit, REST_MS);
    };
    const watch = new ResizeObserver(again);
    if (element.parentElement) watch.observe(element.parentElement);
    element.addEventListener("scroll", again, { passive: true });
    return () => {
      if (rest) clearTimeout(rest);
      free();
      watch.disconnect();
      element.removeEventListener("scroll", again);
    };
  }, [ref, key]);
}
