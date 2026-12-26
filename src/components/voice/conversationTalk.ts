"use client";

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

/*
 * Talking to an agent by voice, as its conversation's ⋯ menu offers it. The
 * composer owns the call; on the phone the menu is drawn outside it, so what
 * the menu needs is published here by conversation. While a call runs there is
 * nothing to offer: its End button stands in the field's row.
 */
export interface ConversationTalk {
  label: string;
  /** Why this agent cannot be talked to; absent when it can. */
  reason?: string;
  start: () => void;
}

const talks = new Map<string, ConversationTalk>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function usePublishedTalk(conversationId: string, talk: ConversationTalk | null): void {
  const start = useRef(talk?.start);
  useEffect(() => { start.current = talk?.start; });
  const label = talk?.label, reason = talk?.reason;
  useEffect(() => {
    if (label === undefined) return;
    const mine: ConversationTalk = { label, ...(reason ? { reason } : {}), start: () => start.current?.() };
    talks.set(conversationId, mine);
    notify();
    return () => {
      if (talks.get(conversationId) !== mine) return;
      talks.delete(conversationId);
      notify();
    };
  }, [conversationId, label, reason]);
}

export function useConversationTalk(conversationId: string): ConversationTalk | null {
  return useSyncExternalStore(subscribe, useCallback(() => talks.get(conversationId) ?? null, [conversationId]), () => null);
}
