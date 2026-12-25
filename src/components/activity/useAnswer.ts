"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/*
 * One read of the Activity page, repeated every minute while the page is
 * visible. An answer is kept with the query it was asked for: while the next
 * one is on its way the page dims what it has, and when the next one fails the
 * old figures are withdrawn, so they never stand under a period they do not
 * belong to.
 */

const REFRESH_MS = 60_000;

export interface Answered<T> {
  answer: T | null;
  /** A newer answer is on its way and the one shown belongs to another query. */
  loading: boolean;
  /** The last read of this query failed; an answer beside it is an older read of the same query. */
  failed: boolean;
  retry(): void;
}

export function useAnswer<T>({ path, query, enabled = true }: { path: string; query: string; enabled?: boolean }): Answered<T> {
  const [answered, setAnswered] = useState<{ query: string; body: T } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const request = useRef(0);

  const load = useCallback(async (target: string) => {
    const id = ++request.current;
    try {
      const response = await fetch(`${path}?${target}`, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as T;
      if (id !== request.current) return;
      setAnswered({ query: target, body });
      setFailed(null);
    } catch {
      if (id === request.current) setFailed(target);
    }
  }, [path]);

  useEffect(() => {
    if (!enabled) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set when the answer arrives
    void load(query);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(query);
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [enabled, load, query]);

  const current = answered?.query === query;
  const broken = enabled && failed === query;
  return {
    answer: answered && (current || !broken) ? answered.body : null,
    loading: enabled && !current && !broken,
    failed: broken,
    retry: () => { setFailed(null); void load(query); },
  };
}
