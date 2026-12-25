"use client";

import { useEffect, useRef } from "react";

/**
 * Closes a panel that stands beside the sidebar when a press lands outside it.
 * The panel is drawn into the system block's own host, away from the line that
 * opened it, so the line's list can scroll without cutting the panel. Escape
 * belongs to the panel itself.
 */
export function useOutsidePress(open: boolean, inside: string, close: () => void): void {
  const latest = useRef(close);
  useEffect(() => { latest.current = close; });
  useEffect(() => {
    if (!open) return;
    const down = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(inside)) return;
      latest.current();
    };
    window.addEventListener("pointerdown", down);
    return () => window.removeEventListener("pointerdown", down);
  }, [open, inside]);
}
