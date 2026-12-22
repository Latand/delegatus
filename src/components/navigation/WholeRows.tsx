"use client";

import { ArrowDown } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

/** The height of the line under a list, with the room above its words. */
const BELOW = 30;

/** What the line below counts: rows that carry the attribute `data-counted`. */
const WORDS = {
  project: "nav.belowProjects",
  task: "nav.belowTasks",
  account: "nav.belowAccounts",
  agent: "nav.belowAgents",
} as const;

/**
 * A list that scrolls what does not fit and never shows half a row: its height
 * is cut back to the last whole `[data-snap]`, and a line under it says how
 * many more projects, tasks or accounts there are. Only rows that also carry
 * `data-counted` are counted; a heading or another line is not.
 */
export function WholeRows({ children, of, className = "", onOverflow }: {
  children: ReactNode;
  of: keyof typeof WORDS;
  className?: string;
  /** Whether the whole list has room, told on every change. */
  onOverflow?: (overflows: boolean) => void;
}) {
  const { t } = useLocale();
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [below, setBelow] = useState<number | null>(null);
  const told = useRef(onOverflow);
  useEffect(() => { told.current = onOverflow; });
  const read = useCallback(() => {
    const room = outer.current;
    const list = inner.current;
    if (!room || !list) return;
    /* Layout positions, which a row gliding to its new place does not change. */
    const rows = [...list.querySelectorAll<HTMLElement>("[data-snap]")].map((row) => ({ end: row.offsetTop + row.offsetHeight, counted: row.dataset.counted !== undefined }));
    const full = room.clientHeight;
    const overflows = (rows.at(-1)?.end ?? 0) > full + 1;
    told.current?.(overflows);
    if (!overflows) {
      setHeight(null);
      setBelow(null);
      return;
    }
    const top = list.scrollTop;
    const whole = rows.findLast(({ end }) => end > top && end - top <= full - BELOW);
    const next = whole ? Math.ceil(whole.end - top) : full - BELOW;
    setHeight(next);
    const hidden = rows.filter(({ end }) => end > top + next + 1);
    setBelow(hidden.length ? hidden.filter(({ counted }) => counted).length : null);
  }, []);
  useLayoutEffect(() => {
    read();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(read);
    if (outer.current) watch.observe(outer.current);
    for (const child of inner.current?.children ?? []) watch.observe(child);
    return () => watch.disconnect();
  }, [read, children]);
  return (
    <div ref={outer} className={`flex min-h-0 flex-1 flex-col ${className}`}>
      <div
        ref={inner}
        data-whole-rows=""
        className="relative shrink-0 snap-y snap-proximity overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&_[data-snap]]:snap-start"
        style={height === null ? { maxHeight: "100%" } : { height }}
        onScroll={read}
      >
        {children}
      </div>
      {below !== null ? (
        <button
          type="button"
          data-below=""
          tabIndex={-1}
          className="mx-auto mt-1.5 flex h-6 shrink-0 items-center gap-1 rounded-control px-2 text-label text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          onClick={() => inner.current?.scrollBy({ top: inner.current.clientHeight, behavior: "smooth" })}
        >
          <ArrowDown className="h-3 w-3" aria-hidden />
          {below ? t(WORDS[of], { count: below }) : t("nav.belowMore")}
        </button>
      ) : null}
    </div>
  );
}
