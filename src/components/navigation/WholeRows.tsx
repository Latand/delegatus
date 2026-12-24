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
 * `data-counted` are counted; a heading or another line is not. Room after the
 * last row lets the list end on a whole row at its top too.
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
  const [tail, setTail] = useState(0);
  const told = useRef(onOverflow);
  useEffect(() => { told.current = onOverflow; });
  const read = useCallback(() => {
    const room = outer.current;
    const list = inner.current;
    if (!room || !list) return;
    /* Layout positions, which a row gliding to its new place does not change. */
    const rows = [...list.querySelectorAll<HTMLElement>("[data-snap]")].map((row) => ({ start: row.offsetTop, end: row.offsetTop + row.offsetHeight, counted: row.dataset.counted !== undefined }));
    const full = room.clientHeight;
    const last = rows.at(-1)?.end ?? 0;
    const overflows = last > full + 1;
    told.current?.(overflows);
    if (!overflows) {
      setHeight(null);
      setBelow(null);
      setTail(0);
      return;
    }
    const rest = rows.find(({ start }) => last - start <= full - BELOW);
    setTail(rest ? rest.start + full - BELOW - last : 0);
    const top = list.scrollTop;
    const whole = rows.findLast(({ end }) => end > top && end - top <= full - BELOW);
    /* With the last row on screen the list keeps its whole height: cut to that row, it could scroll on and lose the rows above. */
    const next = whole && whole.end < last ? Math.ceil(whole.end - top) : full - BELOW;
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
        {tail ? <div aria-hidden style={{ height: tail }} /> : null}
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

/** The list above in a box as tall as its rows, up to `room` pixels and to what its own box leaves it: for a list that stands on its own, with nothing above it to fill. */
export function FitRows({ children, of, room, className = "" }: { children: ReactNode; of: keyof typeof WORDS; room: () => number; className?: string }) {
  const outer = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  const most = useRef(room);
  useEffect(() => { most.current = room; });
  const read = useCallback(() => {
    const rows = outer.current?.querySelectorAll<HTMLElement>("[data-snap]");
    const last = rows?.[rows.length - 1];
    if (last) setHeight(Math.min(Math.ceil(last.offsetTop + last.offsetHeight), Math.floor(most.current())));
  }, []);
  useLayoutEffect(() => {
    read();
    window.addEventListener("resize", read);
    /* Rows that arrive by themselves, as accounts do. */
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    for (const child of outer.current?.querySelector("[data-whole-rows]")?.children ?? []) watch?.observe(child);
    return () => { window.removeEventListener("resize", read); watch?.disconnect(); };
  }, [read, children]);
  return <div ref={outer} className={`flex min-h-0 flex-col ${className}`} style={{ height }}><WholeRows of={of}>{children}</WholeRows></div>;
}
