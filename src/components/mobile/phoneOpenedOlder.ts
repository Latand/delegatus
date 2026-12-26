"use client";

import { useCallback, useSyncExternalStore } from "react";

/*
 * Older finished tasks the operator opened from the phone's Hidden tasks sheet
 * (docs/design/board-cold-load-summary.md, "Paging older finished tasks"): the
 * `opened` set of the board model, as the desktop board keeps it in its own
 * state. The phone's board leaves the screen whenever a task or a conversation
 * opens over it, so the set lives beside the document and each board (a
 * project's, the Overview's) reads its own. Nothing is stored: a reload starts
 * with the summary's own board again.
 */

/** As many as the files cache keeps hydrated task records: an older id whose
    record was evicted there draws no card. */
const OPENED_CAP = 32;
/** Task id → the group hide its Show found (`groupHidden.at`), null for none. */
type Opened = ReadonlyMap<string, string | null>;
const NONE: Opened = new Map();
const openedByBoard = new Map<string, Opened>();
const listeners = new Set<() => void>();

/** Stand this task's card on that board for the rest of the document, over
    the group hide the Show found (`hiddenAt`): a later hide hides it again. */
export function standOlderTask(board: string, id: string, hiddenAt: string | null = null): void {
  const current = openedByBoard.get(board) ?? NONE;
  if (current.has(id) && current.get(id) === hiddenAt) return;
  const next = [...current].filter(([key]) => key !== id);
  next.push([id, hiddenAt]);
  openedByBoard.set(board, new Map(next.slice(Math.max(0, next.length - OPENED_CAP))));
  for (const listener of listeners) listener();
}

/** The older tasks opened on this board; one stable map until it changes. */
export function useOpenedOlderTasks(board: string): Opened {
  const subscribe = useCallback((notify: () => void) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  }, []);
  return useSyncExternalStore(subscribe, () => openedByBoard.get(board) ?? NONE, () => NONE);
}

export function resetOpenedOlderTasksForTests(): void {
  openedByBoard.clear();
  for (const listener of listeners) listener();
}
