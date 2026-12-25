"use client";

import { createContext, useContext, type ReactNode } from "react";

import { useIsMobile } from "@/hooks/useIsMobile";

import type { FeedEngine } from "../tools";

/* What every row of one timeline shares: where it is drawn and whose
   conversation it is. The same rows are drawn in the agent window, the
   orchestrator's panel, the Legatus screen and on the phone. */

export interface TimelineSurface {
  phone: boolean;
  engine: FeedEngine;
  /** Relative links of the conversation resolve from here. */
  cwd: string | null;
  /** The steps are only as of an earlier read, with nothing newer known: one
      that had not ended then is drawn still and in the past tense, because
      nobody can say that it runs now. */
  stale?: boolean;
  /** The reader opened or closed steps; `keys` are `b:<call>` for a folded
      block's own calls and `d:<call>` for one call's input and output. */
  toggle: (keys: readonly string[], open: boolean) => void;
}

const none = () => undefined;
export const TimelineContext = createContext<TimelineSurface>({ phone: false, engine: "claude", cwd: null, toggle: none });
export const useTimeline = (): TimelineSurface => useContext(TimelineContext);

/** The timeline's own box: its rows take their edges and their targets from it. */
export function TimelineBox({ className = "", children }: { className?: string; children: ReactNode }) {
  const phone = useIsMobile();
  return <div className={`tl ${className}`.trimEnd()} data-phone={phone ? "" : undefined} data-timeline="">{children}</div>;
}
