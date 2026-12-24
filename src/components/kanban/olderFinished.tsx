"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { OVERVIEW } from "@/components/projectModel";
import { canonicalClientProject } from "@/lib/projects/clientAliases";
import { boundedRead } from "@/hooks/boundedRead";
import { readBoardTasks, readBoardAliases, readBoardAuthority, readFilesBoardWindow, readOmittedMembership, subscribeFilesBoardWindow } from "@/hooks/useFiles";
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
/** The tasks route reads at most this many ids at once. */
const ID_CHUNK = 50;

export interface OlderFinished {
  /** Tasks the summary left out for this board. */
  count: number;
  /** Their upper bound: the summary's retention start. */
  doneBefore: string;
  projects: string[];
  aliases: Record<string, string>;
  key: string;
  current: (project: string) => boolean;
  /** What the loaded rows were authorized against, read live: the authority
      and which tasks the catalog omits from each of these projects. A loaded
      row is shown only while it was confirmed against the current value. */
  signature?: () => string;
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
    const signature = () => readOmittedMembership(projects);
    return count ? { count, doneBefore: window.retainedAt, projects, aliases, key, current, signature } : null;
  }, [aliases, authority, displayed, project, window]);
}

export type OlderPages = {
  /** The loaded rows the server confirmed under the current catalog. */
  rows: BoardTask[];
  /** `loading` also while loaded rows wait for that confirmation. `idle` has
      a page left to ask for, also after a changed catalog started the list
      over. */
  state: "idle" | "loading" | "failed" | "end";
  more: () => void;
  current: (task: BoardTask) => boolean;
};

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
const defaultFetcher: Fetcher = (url, init) => fetch(url, { cache: "no-store", ...init });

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

/** The same read narrowed to ids already shown: the rows the server still
    answers under the same filters are the ones that stay. */
export function olderFinishedIdsUrl(older: Pick<OlderFinished, "projects" | "aliases" | "doneBefore">, ids: readonly string[]): string {
  const url = new URL(olderFinishedUrl(older, null, ids.length), "http://local");
  for (const id of ids) url.searchParams.append("id", id);
  return `${url.pathname}${url.search}`;
}

/**
 * Pages of older finished tasks, newest finished first. Rows the summary
 * already carries (`known`) are dropped by id. The projects are fixed when
 * the surface opens, and a listing keeps one bound from its first page to its
 * last: a later summary moves its window forward, which must not restart a
 * list the operator is reading, and a cursor never crosses two bounds. A late
 * answer for an earlier project or a closed surface is dropped.
 *
 * A row is shown only while the server's answer for it still stands. When the
 * catalog changes which tasks it omits, the loaded ids are asked about again
 * and none is drawn until that answers; a refusal or a request that never
 * answers leaves Retry.
 *
 * The check can only say which loaded rows stay. A task that joined the
 * omitted ones is found by listing again: when the confirmed rows are fewer
 * than the catalog counts, the pages are read once more from the first, under
 * that catalog and its bound, and their answer orders the list. The bound is
 * the catalog's current one because the task that joined can have finished
 * after the bound the surface opened with: the window moves every hour, also
 * while the count stays the same.
 */
export function useOlderFinishedPages(older: OlderFinished | null, known: ReadonlySet<string>, fetcher: Fetcher = defaultFetcher): OlderPages {
  const [anchor] = useState(older);
  const carried = useSyncExternalStore(subscribeFilesBoardWindow, readBoardTasks, readBoardTasks);
  /* Signatures are told apart by the order they were seen in, never by value:
     a catalog that returns to an earlier value has still moved in between, so
     a row read under the earlier one is confirmed again all the same. */
  const [moveOf] = useState(() => {
    let last: string | null = null;
    let moves = 0;
    return (value: string) => {
      if (value !== last) { last = value; moves += 1; }
      return moves;
    };
  });
  const liveSignature = () => moveOf(anchor?.signature?.() ?? "");
  const signature = useSyncExternalStore(subscribeFilesBoardWindow, liveSignature, () => 0);
  const excluded = new Set(known);
  for (const task of carried) excluded.add(task.id);
  /* What the catalog counts and what this list leaves out, as last drawn: a
     check that ends after later renders compares its rows against these. */
  const drawn = useRef({ count: older?.count ?? 0, excluded });
  useEffect(() => { drawn.current = { count: older?.count ?? 0, excluded }; });
  /* Each row remembers the signature it was read or confirmed under. */
  const [loaded, setLoaded] = useState<{ task: BoardTask; at: number }[]>([]);
  const [state, setState] = useState<OlderPages["state"]>(anchor ? "idle" : "end");
  const cursor = useRef<string | null>(null);
  /* The bound of the listing in progress; each listing takes the catalog's
     current one with its first page. */
  const bound = useRef(anchor?.doneBefore ?? "");
  const filters = () => ({ projects: anchor!.projects, aliases: anchor!.aliases, doneBefore: bound.current });
  /* The last page was read: a retry after a failed check has no page to ask for. */
  const ended = useRef(false);
  /* The catalog the listing in progress started under (0: none yet), and the
     ids it has answered so far, in the server's order. */
  const listed = useRef(0);
  const pass = useRef<string[]>([]);
  const busy = useRef(false);
  const live = useRef(true);
  /* The signature the last run started under: one automatic check for each. */
  const checked = useRef(0);
  /* The ref is the truth the handlers read; the state only draws it. */
  const rowsRef = useRef(loaded);
  const commit = (update: (rows: typeof loaded) => typeof loaded) => {
    rowsRef.current = update(rowsRef.current);
    setLoaded(rowsRef.current);
  };
  const [settled, setSettled] = useState(0);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const confirmed = (task: BoardTask) => rowsRef.current.some(row => row.task.id === task.id && row.at === liveSignature());
  const current = (task: BoardTask) => live.current && Boolean(anchor?.current(task.project))
    && !excluded.has(task.id) && !readBoardTasks().some(row => row.id === task.id) && confirmed(task);

  const accept = (tasks: readonly BoardTask[] | undefined): BoardTask[] => (tasks ?? []).flatMap(task => {
    if (!task || typeof task.id !== "string" || task.status !== "done") return [];
    const project = canonicalClientProject(task.project, anchor!.aliases);
    return anchor!.current(project) ? [{ ...task, project }] : [];
  });

  const ask = (url: string) => boundedRead(async (signal) => {
    const response = await fetcher(url, { signal });
    if (!response.ok) throw new Error(`tasks read ${response.status}`);
    return await response.json() as { tasks?: BoardTask[]; nextCursor?: string | null };
  });

  /* Confirm the loaded rows under the current signature: a row the server no
     longer answers under the page's filters (moved to a project this reader
     cannot see, deleted, reopened) is dropped; the rest take its fresh copy. */
  const confirm = async () => {
    const at = liveSignature();
    const stale = rowsRef.current.filter(row => row.at !== at).map(row => row.task.id);
    for (let from = 0; from < stale.length && live.current; from += ID_CHUNK) {
      const ids = new Set(stale.slice(from, from + ID_CHUNK));
      const body = await ask(olderFinishedIdsUrl(filters(), [...ids]));
      const fresh = new Map(accept(body.tasks).map(task => [task.id, task]));
      commit(rows => rows.flatMap(row => {
        if (!ids.has(row.task.id)) return [row];
        const task = fresh.get(row.task.id);
        return task ? [{ task, at }] : [];
      }));
    }
  };
  const page = async () => {
    const at = liveSignature();
    if (!cursor.current) {
      listed.current = at;
      bound.current = readFilesBoardWindow()?.retainedAt ?? bound.current;
    }
    const body = await ask(olderFinishedUrl(filters(), cursor.current));
    if (!live.current) return;
    const tasks = accept(body.tasks);
    /* The rows this listing has answered lead, in its order; a row an earlier
       listing loaded and this one has not reached yet follows them. */
    commit((rows) => {
      const byId = new Map(rows.map((row) => [row.task.id, row] as const));
      const led = new Set(pass.current);
      for (const task of tasks) {
        if (!led.has(task.id)) { led.add(task.id); pass.current.push(task.id); }
        byId.set(task.id, { task, at });
      }
      return [...pass.current.flatMap((id) => byId.get(id) ?? []), ...rows.filter((row) => !led.has(row.task.id))];
    });
    cursor.current = typeof body.nextCursor === "string" ? body.nextCursor : null;
    ended.current = !cursor.current;
  };
  /* Fewer rows stand than the catalog counts, and the listing began under an
     earlier catalog: a task that joined since was never asked for. */
  const missesJoined = (at: number) => listed.current !== 0 && listed.current !== at
    && rowsRef.current.filter((row) => !drawn.current.excluded.has(row.task.id)).length < drawn.current.count;
  const listAgain = (at: number) => {
    cursor.current = null;
    ended.current = false;
    pass.current = [];
    listed.current = at;
  };

  const run = useCallback((wantsPage: boolean) => {
    if (!anchor || busy.current) return;
    busy.current = true;
    checked.current = liveSignature();
    setState("loading");
    void (async () => {
      try {
        if (rowsRef.current.some(row => row.at !== checked.current)) await confirm();
        if (live.current && missesJoined(checked.current)) listAgain(checked.current);
        if (live.current && wantsPage && !ended.current) await page();
        if (live.current) setState(ended.current ? "end" : "idle");
      } catch {
        if (live.current) setState("failed");
      } finally {
        busy.current = false;
        if (live.current) setSettled(value => value + 1);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor, fetcher]);
  const more = useCallback(() => { if (state !== "end") run(true); }, [run, state]);

  /* The catalog changed what it omits: confirm every loaded row again, also
     when it changed while another read was out, and list again when rows are
     missing, also when none was loaded. */
  useEffect(() => {
    if (busy.current || checked.current === signature) return;
    if (!rowsRef.current.some(row => row.at !== signature) && !missesJoined(signature)) return;
    run(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `missesJoined` reads refs; the count it compares arrives with the signature
  }, [signature, run, settled, loaded]);

  const waiting = loaded.some(row => row.at !== signature);
  const rows = loaded.filter(row => row.at === signature && !excluded.has(row.task.id)).map(row => row.task);
  return { rows, state: waiting && state !== "failed" ? "loading" : state, more, current };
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
