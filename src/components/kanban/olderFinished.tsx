"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { OVERVIEW } from "@/components/projectModel";
import { canonicalClientProject } from "@/lib/projects/clientAliases";
import { readBoardTasks, readBoardAliases, readBoardAuthority, readFilesBoardWindow, subscribeFilesBoardWindow } from "@/hooks/useFiles";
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
  projects: string[];
  aliases: Record<string, string>;
  key: string;
  current: (project: string) => boolean;
}

/** The same project set as the visible board, including its effective aliases. */
export function useOlderFinished(project: string, displayed?: readonly string[]): OlderFinished | null {
  const window = useSyncExternalStore(subscribeFilesBoardWindow, readFilesBoardWindow, () => undefined);
  const aliases = useSyncExternalStore(subscribeFilesBoardWindow, readBoardAliases, readBoardAliases);
  const authority = useSyncExternalStore(subscribeFilesBoardWindow, readBoardAuthority, readBoardAuthority);
  return useMemo(() => {
    if (!window) return null;
    const projects = (project === OVERVIEW ? displayed ?? [] : [project]).filter(id => window.omitted[id]?.tasks).sort();
    const count = projects.reduce((sum, id) => sum + window.omitted[id]!.tasks, 0);
    const key = JSON.stringify([authority, projects, aliases]);
    const current = (id: string) => authority === readBoardAuthority() && aliases === readBoardAliases()
      && projects.includes(id) && Boolean(readFilesBoardWindow()?.omitted[id]?.tasks);
    return count ? { count, doneBefore: window.retainedAt, projects, aliases, key, current } : null;
  }, [aliases, authority, displayed, project, window]);
}

export type OlderPages = {
  rows: BoardTask[];
  state: "idle" | "loading" | "failed" | "end";
  more: () => void;
  current: (task: BoardTask) => boolean;
};

type Fetcher = (url: string) => Promise<Response>;
const defaultFetcher: Fetcher = (url) => fetch(url, { cache: "no-store" });

/** The URL of one page; exported for its test. */
export function olderFinishedUrl(older: Pick<OlderFinished, "projects" | "aliases" | "doneBefore">, cursor: string | null, limit = OLDER_FINISHED_PAGE): string {
  const params = new URLSearchParams({ status: "done", doneBefore: older.doneBefore, limit: String(limit) });
  const projects = new Set(older.projects);
  for (const source of Object.keys(older.aliases)) {
    if (projects.has(canonicalClientProject(source, older.aliases))) projects.add(source);
  }
  for (const id of projects) params.append("project", id);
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
  const [anchor] = useState(older);
  const carried = useSyncExternalStore(subscribeFilesBoardWindow, readBoardTasks, readBoardTasks);
  const excluded = new Set(known);
  for (const task of carried) excluded.add(task.id);
  const [rows, setRows] = useState<BoardTask[]>([]);
  const [state, setState] = useState<OlderPages["state"]>(anchor ? "idle" : "end");
  const cursor = useRef<string | null>(null);
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const current = (task: BoardTask) => live.current && Boolean(anchor?.current(task.project))
    && !excluded.has(task.id) && !readBoardTasks().some(row => row.id === task.id);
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
        const page = (body.tasks ?? []).flatMap(task => {
          if (!task || typeof task.id !== "string" || task.status !== "done") return [];
          const project = canonicalClientProject(task.project, anchor.aliases);
          return anchor.current(project) ? [{ ...task, project }] : [];
        });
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
  return { rows: rows.filter(task => !excluded.has(task.id)), state, more, current };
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
