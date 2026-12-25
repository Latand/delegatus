"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

/*
 * A box that scrolls sideways says so: the edge that hides more content fades
 * out, the way the account chip row does (`edgeFade` in
 * src/components/draft/AgentLaunchControls.tsx). A mask needs no colour, so
 * it reads the same on every surface and in both themes.
 */

export interface ScrollEdges {
  /** Content is hidden past the left edge. */
  start: boolean;
  /** Content is hidden past the right edge. */
  end: boolean;
}

/** Which edges of a sideways scroller hide content, kept current as it scrolls and resizes. */
export function useScrollEdges<T extends HTMLElement>(watch?: unknown, enabled = true): { ref: RefObject<T | null>; edges: ScrollEdges } {
  const ref = useRef<T | null>(null);
  const [edges, setEdges] = useState<ScrollEdges>({ start: false, end: false });
  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled) return;
    const read = () => setEdges((current) => {
      const start = element.scrollLeft > 1;
      const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
      return current.start === start && current.end === end ? current : { start, end };
    });
    read();
    element.addEventListener("scroll", read, { passive: true });
    const observer = new ResizeObserver(read);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => {
      element.removeEventListener("scroll", read);
      observer.disconnect();
    };
  }, [watch, enabled]);
  return { ref, edges };
}

/** The mask that fades a sideways scroller out at each edge more content is hidden behind. */
export function edgeFade({ start, end }: ScrollEdges, width = 28): CSSProperties | undefined {
  if (!start && !end) return undefined;
  const image = `linear-gradient(to right, ${start ? `transparent, #000 ${width}px` : "#000"}, ${end ? `#000 calc(100% - ${width}px), transparent` : "#000"})`;
  return { maskImage: image, WebkitMaskImage: image };
}
