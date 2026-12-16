"use client";

import { useEffect, useRef, useState } from "react";

import type { BoardTask } from "@/lib/tasks/types";

/** The tasks route reads at most this many ids at once. */
const ID_CHUNK = 50;

type Fetcher = (url: string) => Promise<Response>;
const defaultFetcher: Fetcher = (url) => fetch(url, { cache: "no-store" });

export type TasksByIds = {
  rows: BoardTask[];
  /** `done` once every id was answered, whether or not it named a task. */
  state: "idle" | "loading" | "failed" | "done";
  retry: () => void;
};

/**
 * Tasks the board summary did not carry, read by id from the same
 * access-scoped route a keyed card read uses (docs/design/board-cold-load-summary.md).
 * An id the route does not answer (deleted, or outside the caller's reach) is
 * simply absent. `scope` names what the ids are read for (the lane and its
 * project): an answer belongs to one scope, one id list and one opening.
 * Closing the surface, another scope or another list ends it, so the next
 * opening reads again and offers no row of the earlier answer meanwhile. A
 * late answer for an ended read or an unmounted surface is dropped.
 */
export function useTasksByIds(scope: string, ids: readonly string[], wanted: boolean, fetcher: Fetcher = defaultFetcher): TasksByIds {
  const key = JSON.stringify([scope, ids]);
  const [outcome, setOutcome] = useState<{ key: string; rows: BoardTask[]; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fetcherRef = useRef(fetcher);
  useEffect(() => { fetcherRef.current = fetcher; });
  useEffect(() => {
    if (!wanted || !ids.length) return;
    let live = true;
    void (async () => {
      try {
        const rows: BoardTask[] = [];
        for (let from = 0; from < ids.length; from += ID_CHUNK) {
          const params = new URLSearchParams();
          for (const id of ids.slice(from, from + ID_CHUNK)) params.append("id", id);
          const response = await fetcherRef.current(`/api/tasks?${params.toString()}`);
          if (!response.ok) throw new Error(`tasks read ${response.status}`);
          const body = await response.json() as { tasks?: BoardTask[] };
          for (const task of body.tasks ?? []) if (task && typeof task.id === "string" && ids.includes(task.id)) rows.push(task);
        }
        if (live) setOutcome({ key, rows, failed: false });
      } catch {
        if (live) setOutcome({ key, rows: [], failed: true });
      }
    })();
    /* The answer ends with the read that asked for it: membership is
       confirmed again by whatever opens next. */
    return () => { live = false; setOutcome(null); };
    // The scope and the id list are compared by value through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, wanted, attempt]);
  const settled = wanted && outcome?.key === key ? outcome : null;
  const state = !ids.length || !wanted ? "idle" : !settled ? "loading" : settled.failed ? "failed" : "done";
  return { rows: settled?.rows ?? [], state, retry: () => { setOutcome(null); setAttempt(value => value + 1); } };
}
