"use client";

import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import type { TaskStatus } from "@/lib/tasks/types";

import { KANBAN_STATUSES } from "../kanban/kanbanModel";

import { readPlace } from "./phoneKanbanPlace";

/*
 * What the phone's board draws first (docs/design/board-cold-load-summary.md):
 * the cards the open column shows before any scroll, then the rest of that
 * column, then each other column, one render apiece. Each later step runs in a
 * transition, so a touch between two of them is answered first, and renders
 * its own column alone. The order of the cards is final from the first frame
 * and every step only adds under what is drawn, so nothing on screen moves.
 * The tabs' counts come from the model and are whole from the start. A board
 * whose cards all fit one screen is drawn whole at once.
 */

/** Height of a short card with its gap, which decides how many cards cover
    the screen. */
const CARD_STEP_PX = 88;

/** `first`: the open column's first screen; `waiting`: not drawn yet. */
export type ColumnFill = "whole" | "first" | "waiting";

/** Boards this document has drawn whole: coming back to one draws it whole. */
const drawn = new Set<string>();

/** Tests: forget what was drawn, or start with these boards already whole. */
export function resetPhoneColumnFillForTests(...whole: string[]): void {
  drawn.clear();
  for (const project of whole) drawn.add(project);
}

/** How many of a column's cards cover the screen at its top. */
export function firstScreenCards(viewportPx: number): number {
  return Math.ceil(viewportPx / CARD_STEP_PX) + 1;
}

export interface PhoneColumnFill {
  project: string;
  active: TaskStatus;
  pages: RefObject<Map<TaskStatus, HTMLElement>>;
  /** The whole board is no more than one screen of cards: nothing to spread. */
  small: boolean;
  /** A column not drawn whole hands over how to make it so, and takes it back once it is. */
  join: (status: TaskStatus, fill: (() => void) | null) => void;
  /** Draws the next waiting column: the open one first, then left to right. */
  advance: () => void;
}

export function usePhoneColumnFill(project: string, active: TaskStatus, pages: RefObject<Map<TaskStatus, HTMLElement>>, small: boolean): PhoneColumnFill {
  const waiting = useRef(new Map<TaskStatus, () => void>());
  const open = useRef(active);
  useLayoutEffect(() => { open.current = active; }, [active]);
  const join = useCallback((status: TaskStatus, fill: (() => void) | null) => {
    if (fill) waiting.current.set(status, fill);
    else waiting.current.delete(status);
  }, []);
  const advance = useCallback(() => {
    const next = waiting.current.has(open.current) ? open.current : KANBAN_STATUSES.find((status) => waiting.current.has(status));
    if (next === undefined) drawn.add(project);
    else startTransition(waiting.current.get(next)!);
  }, [project]);
  /* The first step follows the first frame; each column's own effect asks for the one after it. */
  useEffect(advance, [advance]);
  return { project, active, pages, small, join, advance };
}

/** One column's cards, drawn as far as the board has got. Keyed by project. */
export function PhoneColumnCards({ status, fill: { project, active, pages, small, join, advance }, children }: { status: TaskStatus; fill: PhoneColumnFill; children: (fill: ColumnFill) => ReactNode }) {
  /* A kept offset needs the cards above it, so that column opens whole. */
  const [whole, setWhole] = useState(() => small || drawn.has(project) || (status === active && (readPlace(project).offsets[status] ?? 0) > 0));
  const filled = useRef(false);
  useLayoutEffect(() => {
    if (!whole) {
      filled.current = true;
      join(status, () => setWhole(true));
      return () => join(status, null);
    }
    /* A column drawn after the board opened takes the offset it was left at,
       which it had no cards to hold before. */
    const page = pages.current.get(status);
    const offset = readPlace(project).offsets[status] ?? 0;
    if (page && offset > 0 && page.scrollTop === 0) page.scrollTop = offset;
  }, [whole, status, join, pages, project]);
  useEffect(() => { if (whole && filled.current) advance(); }, [whole, advance]);
  return children(whole ? "whole" : status === active ? "first" : "waiting");
}
