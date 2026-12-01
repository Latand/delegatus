"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { OVERVIEW } from "@/components/projectModel";
import { applyTaskSnapshot, readFilesBoardWindow, subscribeFilesBoardWindow } from "@/hooks/useFiles";
import type { BoardTask } from "@/lib/tasks/types";

/**
 * Older finished tasks (docs/design/board-cold-load-summary.md, "Paging older
 * finished tasks"). The board summary leaves out tasks finished before its
 * retention window and says how many per project; the hidden tray and the
 * phone's hidden sheet, their only readers, page them in from `/api/tasks`
 * when their section scrolls into view. Pages live in the surface that asked
 * and never reach the board model, so they move no column, count or need.
 */

export const OLDER_FINISHED_PAGE = 50;

export interface OlderFinished {
  /** Tasks the summary left out for this board. */
  count: number;
  /** Their upper bound: the summary's retention start. */
  doneBefore: string;
  /** The project to page, or null for every project (the Overview). */
  project: string | null;
}

/** What the board summary left out for `project` (the Overview sums every
    project), or null when it left nothing out. */
export function useOlderFinished(project: string): OlderFinished | null {
  const window = useSyncExternalStore(subscribeFilesBoardWindow, readFilesBoardWindow, () => undefined);
  if (!window) return null;
  const overview = project === OVERVIEW;
  const count = overview
    ? Object.values(window.omitted).reduce((sum, entry) => sum + entry.tasks, 0)
    : window.omitted[project]?.tasks ?? 0;
  return count > 0 ? { count, doneBefore: window.retainedAt, project: overview ? null : project } : null;
}

export type OlderPages = {
  rows: BoardTask[];
  state: "idle" | "loading" | "failed" | "end";
  more: () => void;
};

type Fetcher = (url: string) => Promise<Response>;
const defaultFetcher: Fetcher = (url) => fetch(url, { cache: "no-store" });

/** The URL of one page; exported for its test. */
export function olderFinishedUrl(older: Pick<OlderFinished, "project" | "doneBefore">, cursor: string | null, limit = OLDER_FINISHED_PAGE): string {
  const params = new URLSearchParams({ status: "done", doneBefore: older.doneBefore, limit: String(limit) });
  if (older.project) params.set("project", older.project);
  if (cursor) params.set("cursor", cursor);
  return `/api/tasks?${params.toString()}`;
}

/**
 * Pages of older finished tasks, newest finished first. Rows the summary
 * already carries (`known`) are dropped by id. The bound and project are
 * fixed when the surface opens: a later summary moves its window forward,
 * which must not restart a list the operator is reading. A late answer for
 * an earlier project or a closed surface is dropped.
 */
export function useOlderFinishedPages(older: OlderFinished | null, known: ReadonlySet<string>, fetcher: Fetcher = defaultFetcher): OlderPages {
  const [anchor] = useState(() => older ? { project: older.project, doneBefore: older.doneBefore } : null);
  const [rows, setRows] = useState<BoardTask[]>([]);
  const [state, setState] = useState<OlderPages["state"]>(anchor ? "idle" : "end");
  const cursor = useRef<string | null>(null);
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const knownRef = useRef(known);
  useEffect(() => { knownRef.current = known; }, [known]);
  const more = useCallback(() => {
    if (!anchor || busy.current || state === "end") return;
    busy.current = true;
    setState("loading");
    void (async () => {
      try {
        const response = await fetcher(olderFinishedUrl(anchor, cursor.current));
        if (!response.ok) throw new Error(`tasks page ${response.status}`);
        const body = await response.json() as { tasks?: BoardTask[]; nextCursor?: string | null };
        if (!live.current) return;
        const page = (body.tasks ?? []).filter((task) => task && typeof task.id === "string" && !knownRef.current.has(task.id));
        setRows((current) => {
          const seen = new Set(current.map((task) => task.id));
          return [...current, ...page.filter((task) => !seen.has(task.id))];
        });
        cursor.current = typeof body.nextCursor === "string" ? body.nextCursor : null;
        setState(cursor.current ? "idle" : "end");
      } catch {
        if (live.current) setState("failed");
      } finally {
        busy.current = false;
      }
    })();
  }, [anchor, fetcher, state]);
  return { rows: rows.filter((task) => !known.has(task.id)), state, more };
}

/** Calls `onVisible` when the element scrolls into view; without an
    IntersectionObserver (an old engine) it asks once on mount. */
export function useWhenVisible<T extends Element>(onVisible: () => void, enabled: boolean) {
  const ref = useRef<T | null>(null);
  const callback = useRef(onVisible);
  useEffect(() => { callback.current = onVisible; }, [onVisible]);
  useEffect(() => {
    const node = ref.current;
    if (!enabled || !node) return;
    if (typeof IntersectionObserver === "undefined") {
      callback.current();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) callback.current();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);
  return ref;
}

/** "Show on board" on a paged row: the row joins the board's tasks first, so
    the write and its card find it, then the surface's own Show runs. */
export function showOlderTask(task: BoardTask, show: (task: BoardTask) => void): void {
  applyTaskSnapshot(task, true);
  show(task);
}
