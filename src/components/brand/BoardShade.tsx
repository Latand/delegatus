"use client";

import { memo, useEffect, useRef, type CSSProperties } from "react";

import { startGlances, useBoardShade } from "@/lib/boardShade";
import { BRAND_ASSET } from "@/lib/brand";

const MARK = { "--board-shade-mark": `url("${BRAND_ASSET.mark}")` } as CSSProperties;

/**
 * The Delegatus shade behind the board, dark theme only
 * (`src/styles/boardShade.css` draws it, `src/lib/boardShade.ts` lets it
 * glance at the mouse). It stands first in the Viewer's main area, takes no
 * room, no press and no name, and nothing the board renders depends on it.
 */
export const BoardShade = memo(function BoardShade() {
  const on = useBoardShade();
  const layer = useRef<HTMLDivElement | null>(null);
  useEffect(() => (on && layer.current ? startGlances(layer.current) : undefined), [on]);
  if (!on) return null;
  return (
    <div className="board-shade" data-board-shade="" aria-hidden="true" style={MARK}>
      <div className="board-shade-pane">
        <div ref={layer} className="board-shade-layer" data-board-shade-layer="">
          <div className="board-shade-glass" />
        </div>
      </div>
    </div>
  );
});
