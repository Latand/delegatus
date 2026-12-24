"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { boundedRead } from "@/hooks/boundedRead";
import { readOmittedMembership, subscribeFilesBoardWindow } from "@/hooks/useFiles";
import type { BoardTask } from "@/lib/tasks/types";

/** The tasks route reads at most this many ids at once. */
const ID_CHUNK = 50;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
const defaultFetcher: Fetcher = (url, init) => fetch(url, { cache: "no-store", ...init });

export type TasksByIds = {
  rows: BoardTask[];
  /** `done` once every id was answered, whether or not it named a task. */
  state: "idle" | "loading" | "failed" | "done";
  retry: () => void;
  /** Whether `rows` still are the current answer, read live: a click can land
      between a catalog change and the render it causes. */
  current: () => boolean;
};

const unsubscribed = () => () => {};

/**
 * Tasks the board summary did not carry, read by id from the same
 * access-scoped route a keyed card read uses (docs/design/board-cold-load-summary.md).
 * An id the route does not answer (deleted, or outside the caller's reach) is
 * simply absent. `scope` names what the ids are read for (the lane and its
 * project): an answer belongs to one scope, one id list, one opening, one
 * reader and one set of older tasks the catalog leaves out. When any of these
 * changes, also while the surface stays open, the ids are read again and no
 * row of the earlier answer is offered meanwhile. A late answer for an ended
 * read or an unmounted surface is dropped, and a read that never answers
 * fails after the shared deadline.
 */
export function useTasksByIds(scope: string, ids: readonly string[], wanted: boolean, fetcher: Fetcher = defaultFetcher): TasksByIds {
  const reading = wanted && ids.length > 0;
  const read = () => (reading ? readOmittedMembership() : "");
  const membership = useSyncExternalStore(reading ? subscribeFilesBoardWindow : unsubscribed, read, () => "");
  const key = JSON.stringify([scope, ids, membership]);
  const [outcome, setOutcome] = useState<{ key: string; rows: BoardTask[]; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fetcherRef = useRef(fetcher);
  useEffect(() => { fetcherRef.current = fetcher; });
  useEffect(() => {
    if (!reading) return;
    let live = true;
    void (async () => {
      try {
        const rows: BoardTask[] = [];
        for (let from = 0; from < ids.length && live; from += ID_CHUNK) {
          const params = new URLSearchParams();
          for (const id of ids.slice(from, from + ID_CHUNK)) params.append("id", id);
          const body = await boundedRead(async (signal) => {
            const response = await fetcherRef.current(`/api/tasks?${params.toString()}`, { signal });
            if (!response.ok) throw new Error(`tasks read ${response.status}`);
            return await response.json() as { tasks?: BoardTask[] };
          });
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
    // The scope, the id list and the membership are compared by value through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, reading, attempt]);
  const settled = reading && outcome?.key === key ? outcome : null;
  const state = !reading ? "idle" : !settled ? "loading" : settled.failed ? "failed" : "done";
  return {
    rows: settled?.rows ?? [], state,
    retry: () => { setOutcome(null); setAttempt(value => value + 1); },
    current: () => Boolean(settled && !settled.failed) && read() === membership,
  };
}
