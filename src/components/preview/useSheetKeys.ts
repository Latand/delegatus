"use client";

import { useEffect, useRef, type RefObject } from "react";

export const typesInto = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable);

/** A sheet's keys, heard only while it is the topmost dialog. They are taken
    at the sheet itself, before the board under it sees them, and at the window
    when a removed control left the focus on the page. `onKey` answers whether
    it took the key. */
export function useSheetKeys(containerRef: RefObject<HTMLElement | null>, isTop: () => boolean, onKey: (event: KeyboardEvent) => boolean): void {
  const handler = useRef(onKey);
  useEffect(() => { handler.current = onKey; });
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const hear = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isTop() || !handler.current(event)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const hearPage = (event: KeyboardEvent) => { if (event.target === document.body) hear(event); };
    container.addEventListener("keydown", hear);
    window.addEventListener("keydown", hearPage);
    return () => {
      container.removeEventListener("keydown", hear);
      window.removeEventListener("keydown", hearPage);
    };
  }, [containerRef, isTop]);
}

/** The key's scroll of the document under it, so it moves without being
    pressed first; null for every other key. `resting` is the sheet itself, where a
    space bar has no control to press. */
export function scrollByKey(event: KeyboardEvent, scroller: HTMLElement, resting: HTMLElement | null): number | null {
  const page = scroller.clientHeight * 0.9;
  const space = event.key === " " && event.target === resting;
  switch (event.key) {
    case "ArrowDown": return 60;
    case "ArrowUp": return -60;
    case "PageDown": return page;
    case "PageUp": return -page;
    case "Home": return -scroller.scrollHeight;
    case "End": return scroller.scrollHeight;
    default: return space ? (event.shiftKey ? -page : page) : null;
  }
}
