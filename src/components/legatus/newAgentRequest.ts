"use client";

import { useSyncExternalStore } from "react";

/*
 * The sidebar's «New agent» (docs/design/legatus/build-plan.md, slice 4): it
 * opens today's board launch, a new agent draft on the board it moves to,
 * until the launch window of its own lane lands. The press leaves one request
 * here; the board takes it once, when its catalog has loaded.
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
