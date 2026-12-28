"use client";

import { Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type RefObject } from "react";

import { useLocale } from "@/lib/i18n";

import { endingsOf, folderEndingsOf, shortName } from "./shortName";
import { useRoom } from "./useRoom";

/* The few controls the preview and its panes share. */

export const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

/** An icon with no frame of its own; 44 px under a thumb, 32 px under a pointer. */
export function QuietButton({ label, mobile, pressed, className = "", children, ...rest }: {
  label: string;
  mobile: boolean;
  pressed?: boolean;
  children: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "aria-pressed" | "title">) {
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      className={`flex shrink-0 items-center justify-center rounded-control hover:bg-sunken hover:text-primary disabled:pointer-events-none disabled:opacity-35 ${FOCUS} ${
        mobile ? "h-11 w-11 [&_svg]:h-5 [&_svg]:w-5" : "h-8 w-8 [&_svg]:h-4 [&_svg]:w-4"
      } ${pressed ? "text-accent" : "text-secondary"} ${className}`}
    >
      {children}
    </button>
  );
}

/**
 * Text on one line, cut in its middle by measure where the line is too short
 * for it. The whole of it stays underneath, unseen: it holds the place, and it
 * is what a screen reader reads and the browser finds.
 */
function OneLine({ text, endings, share, className }: { text: string; endings: (text: string) => number[]; share: number; className: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  /* Draws again when the room changes. */
  useRoom(ref);
  const [short, setShort] = useState<string | null>(null);
  /* After every draw: letters change their width with their weight too. */
  useLayoutEffect(() => {
    const node = ref.current;
    const letters = node?.firstChild;
    if (!node || !letters || node.scrollWidth <= node.clientWidth) {
      setShort(null);
      return;
    }
    const range = document.createRange();
    const width = (from: number, to: number) => {
      range.setStart(letters, from);
      range.setEnd(letters, to);
      return range.getBoundingClientRect().width;
    };
    /* An ellipsis is never wider than its type is high. */
    setShort(shortName(text, { room: node.getBoundingClientRect().width, dots: parseFloat(getComputedStyle(node).fontSize), width, endings: endings(text), share }));
  });
  return (
    <span className={`relative flex min-w-0 ${className}`}>
      <span ref={ref} className={`overflow-hidden whitespace-pre ${short === null ? "" : "opacity-0"}`}>{text}</span>
      {short === null ? null : <span aria-hidden data-short-name="" className="absolute left-0 top-0 whitespace-pre">{short}</span>}
    </span>
  );
}

/** A file's name with its beginning and its ending. */
export function FileName({ name, className = "" }: { name: string; className?: string }) {
  return <OneLine text={name} endings={endingsOf} share={0.5} className={className} />;
}

/** A folder, cut before its last part, which says the most. */
export function FolderName({ folder, className = "" }: { folder: string; className?: string }) {
  return <OneLine text={folder} endings={folderEndingsOf} share={0.75} className={className} />;
}

/** Waiting shows only once it lasts: a file that opens at once never flashes it. */
export function Waiting() {
  const { t } = useLocale();
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 300);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-body text-secondary" role="status">
      {late ? t("preview.loading") : null}
    </div>
  );
}

/** What the keyboard can ask the open pane to do with its size. */
export interface PaneZoom {
  by: (factor: number) => void;
  reset: () => void;
}

const AWAKE_MS = 1800;

/** True while the mouse moves over `ref`, what is in it scrolls or its size
    changes, and for a moment after. Nothing floats over a file at any other time. */
export function useAwake(ref: RefObject<HTMLElement | null>, scale: number): boolean {
  const [awake, setAwake] = useState(false);
  const [sized, setSized] = useState(scale);
  if (sized !== scale) {
    setSized(scale);
    setAwake(true);
  }
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restSoon = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setAwake(false), AWAKE_MS);
  }, []);
  useEffect(() => restSoon(), [scale, restSoon]);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const wake = () => { setAwake(true); restSoon(); };
    const onMove = (event: PointerEvent) => { if (event.pointerType === "mouse") wake(); };
    const onLeave = () => setAwake(false);
    node.addEventListener("pointermove", onMove);
    node.addEventListener("pointerleave", onLeave);
    /* A scroll does not bubble, so it is heard on its way down. */
    node.addEventListener("scroll", wake, true);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      node.removeEventListener("pointermove", onMove);
      node.removeEventListener("pointerleave", onLeave);
      node.removeEventListener("scroll", wake, true);
    };
  }, [ref, restSoon]);
  return awake;
}

/**
 * What floats over the foot of a picture or a document while the reader moves
 * through it: the page they are at, and its size. It goes once they rest, so
 * no line stays covered. A finger sizes with a pinch, so on a phone the size
 * joins only when it is not the resting one.
 */
export function ViewPill({ zoom, scale, zoomed, awake, page, mobile }: {
  zoom: PaneZoom;
  scale: number;
  zoomed: boolean;
  awake: boolean;
  page?: { at: number; of: number };
  mobile: boolean;
}) {
  const { t } = useLocale();
  const sized = zoomed || !mobile;
  if (!sized && !page) return null;
  const step = `flex items-center justify-center rounded-control text-secondary hover:bg-sunken hover:text-primary ${FOCUS} ${mobile ? "h-11 w-11" : "h-7 w-7"}`;
  const resting = mobile ? "pointer-events-none opacity-0" : "[&:not(:hover)]:pointer-events-none [&:not(:hover)]:opacity-0";
  return (
    <div
      data-preview-pill={awake ? "awake" : "resting"}
      className={`absolute bottom-[calc(0.75rem+var(--sheet-foot,0px))] left-1/2 z-[2] flex -translate-x-1/2 items-center whitespace-nowrap rounded-surface border border-border bg-raised px-1 py-0.5 text-ui font-semibold tabular-nums text-primary shadow-2 transition-opacity duration-150 motion-reduce:transition-none ${awake ? "" : `${resting} has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100`}`}
    >
      {page ? <span data-pdf-page-label="" className={`px-2 ${mobile ? "py-1.5" : "py-1"}`}>{t("preview.pageOf", { page: page.at, pages: page.of })}</span> : null}
      {sized ? (
        <span className={`flex items-center ${page ? "border-l border-border pl-1" : ""}`}>
          <button type="button" className={step} aria-label={t("lightbox.zoomOut")} title={t("lightbox.zoomOut")} onClick={() => zoom.by(1 / 1.25)}><Minus className="h-4 w-4" aria-hidden /></button>
          <button type="button" data-preview-scale="" className={`min-w-12 rounded-control px-1 text-center hover:bg-sunken ${FOCUS} ${mobile ? "h-11" : "h-7"}`} aria-label={t("preview.fitAgain")} title={t("preview.fitAgain")} onClick={zoom.reset}>
            {Math.round(scale * 100)}%
          </button>
          <button type="button" className={step} aria-label={t("lightbox.zoomIn")} title={t("lightbox.zoomIn")} onClick={() => zoom.by(1.25)}><Plus className="h-4 w-4" aria-hidden /></button>
        </span>
      ) : null}
    </div>
  );
}
