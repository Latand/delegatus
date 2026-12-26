"use client";

import { useSyncExternalStore } from "react";

/*
 * «New agent» of the phone's project sheet (docs/design/legatus/build-plan.md,
 * slice 4): it opens a new agent draft on the board it moves to. The press
 * leaves one request here; the board takes it once, when its catalog has
 * loaded. The desktop's own window is `navigation/NewAgentWindow.tsx`.
 */
let requested = 0;
let taken = 0;
const listeners = new Set<() => void>();

export function requestNewAgent(): void {
  requested += 1;
  for (const listener of [...listeners]) listener();
}

export function useNewAgentRequest(): number {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => requested, () => 0);
}

/** True once per request. */
export function takeNewAgentRequest(): boolean {
  if (taken === requested) return false;
  taken = requested;
  return true;
}
