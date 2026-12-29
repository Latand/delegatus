"use client";

import { ArrowDown } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

/** The height of the line at the foot, with the room above its words. */
export const READING_FOOT = 30;

/**
 * A list to be read, as tall as its content and no taller than its box. What
 * does not fit scrolls, whole lines only, over a line that says there is more.
 * The lines are kept whole by clipping what is painted, so the list, the
 * window around it and the room it scrolls in keep their size at every step.
 */
export function ReadingList({ children, className = "" }: { children: ReactNode; className?: string }) {
  const { t } = useLocale();
  const list = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState({ above: 0, below: 0 });
  const read = useCallback(() => {
    const box = list.current;
    if (!box) return;
    const more = box.scrollHeight - box.scrollTop - box.clientHeight > 1;
    let above = 0;
    let below = 0;
    if (more || box.scrollTop > 0) {
      const { top, bottom } = box.getBoundingClientRect();
      let first = top;
      let last = more ? bottom - READING_FOOT : bottom;
      const lines: DOMRect[] = [...box.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
      const range = document.createRange();
      const texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) {
        range.selectNodeContents(texts.currentNode);
        lines.push(...range.getClientRects());
      }
      /* A glyph can reach a pixel out of its line's box. */
      if (box.scrollTop > 0) for (const line of lines.sort((a, b) => a.top - b.top)) if (line.top < first - 0.5 && line.bottom + 1 > first) first = line.bottom + 1;
      if (more) for (const line of lines.sort((a, b) => b.bottom - a.bottom)) if (line.bottom > last + 0.5 && line.top - 1 < last) last = line.top - 1;
      above = Math.ceil(first - top);
      below = Math.ceil(bottom - last);
    }
    setCut((now) => (now.above === above && now.below === below ? now : { above, below }));
  }, []);
  useLayoutEffect(() => {
    read();
    if (typeof ResizeObserver === "undefined" || !list.current) return;
    const watch = new ResizeObserver(read);
    watch.observe(list.current);
    for (const child of list.current.children) watch.observe(child);
    return () => watch.disconnect();
  }, [read, children]);
  return (
    <div className={`relative flex min-h-0 flex-col ${className}`}>
      <div
        ref={list}
        data-reading-list=""
        data-cut-above={cut.above || undefined}
        data-cut-below={cut.below || undefined}
        className="relative min-h-0 overflow-y-auto overscroll-y-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{ scrollPaddingBottom: READING_FOOT, clipPath: cut.above || cut.below ? `inset(${cut.above}px 0 ${cut.below}px 0)` : undefined }}
        onScroll={read}
      >
        {children}
      </div>
      {cut.below ? (
        <button
          type="button"
          data-below=""
          tabIndex={-1}
          className="absolute bottom-0 left-1/2 flex h-6 -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-control px-2 text-label text-muted hover:text-primary"
          onClick={() => list.current?.scrollBy({ top: list.current.clientHeight - cut.below, behavior: "smooth" })}
        >
          <ArrowDown className="h-3 w-3" aria-hidden />
          {t("nav.belowMore")}
        </button>
      ) : null}
    </div>
  );
}
