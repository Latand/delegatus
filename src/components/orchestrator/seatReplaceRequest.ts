"use client";

import { useSyncExternalStore } from "react";

/*
 * «Replace Legatus» pressed on a project board (the board's copy of Legatus's
 * recovery alarm): the press moves the page to the Legatus screen and leaves
 * one request here, naming the seat it was pressed for. The Legatus seat takes
 * it once, when it is drawn live on that same conversation, and opens its own
 * rotate draft there, where the operator still confirms. A request for a seat
 * that has since been replaced opens nothing.
 */
export interface SeatReplaceRequest { project: string; conversationId: string; nonce: number }

let request: SeatReplaceRequest | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

export function requestSeatReplace(project: string, conversationId: string): void {
  nonce += 1;
  request = { project, conversationId, nonce };
  for (const listener of [...listeners]) listener();
}

/** The standing request, re-read by a seat to take a new one. */
export function useSeatReplaceRequest(): SeatReplaceRequest | null {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => request, () => null);
}

/** True once, for the seat the request names; any other seat leaves it standing. */
export function takeSeatReplaceRequest(project: string, conversationId: string): boolean {
  if (!request || request.project !== project) return false;
  const matches = request.conversationId === conversationId;
  request = null;
  for (const listener of [...listeners]) listener();
  return matches;
}

/** Tests only. */
export function resetSeatReplaceRequestForTests(): void {
  request = null;
}
