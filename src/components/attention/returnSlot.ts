import { useSyncExternalStore } from "react";

/**
 * The place an open agent window keeps for the way back. The window covers the
 * board and the control docked over it, so while one is open the control stands
 * in the window's own list (docs/design/navigation-rewrite, "An agent's request").
 */
let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

function set(next: HTMLElement | null) {
  slot = next;
  for (const listener of listeners) listener();
}

/** The `ref` of the element that holds the way back. */
export function returnSlotRef(element: HTMLElement | null) {
  if (!element) return;
  set(element);
  return () => { if (slot === element) set(null); };
}

export function useReturnSlot(): HTMLElement | null {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => slot, () => null);
}
