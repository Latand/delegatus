"use client";

import { useLayoutEffect, type RefObject } from "react";

/**
 * Keeps a scrolled list over the field ending on a whole line. When the room
 * cannot hold the list, it is as high as the lines that fit, and `data-above`
 * and `data-below` say on which side there is more. Cut by the room itself, a
 * line read as lying under the field (operator, 2026-12-25).
 *
 * The room is what the box around the list leaves it. With `parts`, a room
 * lower than the first line ends on a whole part of that line.
 */
export function useWholeLines(listRef: RefObject<HTMLElement | null>, parts = false): void {
  useLayoutEffect(() => {
    const lines = listRef.current, box = lines?.parentElement;
    if (!lines || !box) return;
    lines.toggleAttribute("data-whole-lines", true);
    const edges = () => {
      lines.toggleAttribute("data-above", lines.scrollTop > 1);
      lines.toggleAttribute("data-below", lines.scrollTop + lines.clientHeight < lines.scrollHeight - 1);
    };
    const fit = () => {
      const from = lines.scrollTop;
      lines.style.maxHeight = lines.style.minHeight = "";
      const spare = box.clientHeight - (box.scrollHeight - lines.offsetHeight);
      if (box.clientHeight > 0 && spare < lines.scrollHeight - 0.5) {
        const top = lines.getBoundingClientRect().top - from;
        const ends = (whole: HTMLCollection) => Array.from(whole, (part) => part.getBoundingClientRect().bottom - top).findLast((bottom) => bottom <= spare + 0.5);
        const part = parts && lines.firstElementChild ? ends(lines.firstElementChild.children) : undefined;
        /* The parts of a queue's row stand 2 px apart. */
        const end = ends(lines.children) ?? (part && Math.min(part + 2, spare));
        if (end) lines.style.maxHeight = lines.style.minHeight = `${end}px`;
      }
      lines.scrollTop = from;
      edges();
    };
    let frame = 0;
    fit();
    lines.addEventListener("scroll", edges, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit); });
    for (const seen of [lines.closest(".fld-form"), ...lines.children]) if (seen) observer?.observe(seen);
    return () => { lines.removeEventListener("scroll", edges); observer?.disconnect(); cancelAnimationFrame(frame); };
  });
}
