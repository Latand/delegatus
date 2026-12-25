"use client";

import { useCallback, useSyncExternalStore } from "react";

/** Where this browser remembers that the whole sidebar is put away (issue #1819). The boot shell reads it too. */
export const SIDEBAR_HIDDEN_STORAGE_KEY = "llv:rail-hidden:v1";

/** Where this browser remembers that the system block is folded. */
export const SYSTEM_FOLDED_STORAGE_KEY = "llv:rail-footer:v1";

/* The server and the first paint read the default, so hydration is identical; a browser that refuses the write keeps the choice for the page. */
const listeners = new Set<() => void>();
const unsaved = new Map<string, string>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};

/** One screen's yes-or-no choice, kept in this browser. */
export function useStoredChoice(key: string, on: string, off: string): [boolean, () => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => {
      try {
        return (unsaved.get(key) ?? window.localStorage.getItem(key)) === on;
      } catch {
        return unsaved.get(key) === on;
      }
    },
    () => false,
  );
  const toggle = useCallback(() => {
    const next = value ? off : on;
    try {
      window.localStorage.setItem(key, next);
      unsaved.delete(key);
    } catch {
      unsaved.set(key, next);
    }
    for (const notify of listeners) notify();
  }, [key, on, off, value]);
  return [value, toggle];
}
