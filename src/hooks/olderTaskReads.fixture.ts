import { expect } from "bun:test";

import type { BoardTask } from "@/lib/tasks/types";
import { requestFilesRefresh } from "@/lib/filesEvents";

import { TASK_READ_TIMEOUT_MS } from "./boundedRead";
import { resetFilesClientCacheForTests, useFiles } from "./useFiles";

/* A board whose summary leaves older tasks out, scripted over `fetch`: the
   catalog answers at once with what `state` says, and every task read is
   recorded and held until the test answers it or its deadline is run. Used by
   each surface that lists those tasks. */

export async function until(ready: () => boolean, what: string): Promise<void> {
  const limit = performance.now() + 2_000;
  while (!ready()) {
    if (performance.now() > limit) throw new Error(`waited too long for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** The retention start the scripted catalog opens with, and the next hourly steps. */
export const OLDER_BOUNDS = ["2026-11-28T12:00:00.000Z", "2026-11-28T13:00:00.000Z", "2026-11-28T14:00:00.000Z"] as const;

export function scriptOlderTasks(project: string, tasks = 2) {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const state = { set: "set-1", title: "one", retainedAt: OLDER_BOUNDS[0] as string };
  const asked: string[] = [];
  const held: Array<(response: Response) => void> = [];
  const deadlines: Array<() => void> = [];
  let catalogs = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/files")) {
      catalogs += 1;
      return Promise.resolve(Response.json({
        files: [], tasks: [], pipelines: [], flows: [], workflows: [], readProjection: "board-summary", projectDisplayNames: { elsewhere: state.title },
        boardWindow: { retainedAt: state.retainedAt, textClip: 600, omitted: { [project]: { tasks, set: state.set } } },
      }, { headers: { ETag: `"catalog-${catalogs}"` } }));
    }
    if (!url.startsWith("/api/tasks")) return realFetch(input, init);
    asked.push(url);
    return new Promise<Response>((resolve) => held.push(resolve));
  }) as typeof fetch;
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...rest: never[]) => {
    if (ms !== TASK_READ_TIMEOUT_MS) return realTimeout(callback, ms, ...rest);
    deadlines.push(callback);
    return realTimeout(() => {}, 0);
  }) as typeof setTimeout;
  resetFilesClientCacheForTests();
  const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => realTimeout(resolve, 0)); };
  /** Publish a catalog and wait until the cache has taken it. */
  const publish = async () => {
    const before = catalogs;
    requestFilesRefresh();
    await until(() => catalogs > before, "the catalog request");
    await settle();
  };
  return {
    asked, settle,
    /** Task reads nobody answered yet. */
    waiting: () => held.length,
    /** A change elsewhere on the board: the omitted tasks stand. */
    unrelated: () => { state.title += "!"; return publish(); },
    /** One older task replaced by another, at the same count; with
        `retainedAt`, in a catalog whose window moved forward as well. */
    move: (set: string, retainedAt?: string) => { state.set = set; if (retainedAt) state.retainedAt = retainedAt; return publish(); },
    /** The hourly window moved forward and the omitted tasks stand. */
    advance: (retainedAt: string) => { state.retainedAt = retainedAt; return publish(); },
    answer: async (response: Response) => {
      await until(() => held.length > 0, "a task read");
      held.shift()!(response);
      await settle();
    },
    /** The oldest waiting read is never answered: its deadline passes. */
    expire: async () => {
      await until(() => held.length > 0, "a task read");
      held.shift();
      deadlines.at(-1)!();
      await settle();
    },
    restore: () => {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realTimeout;
      resetFilesClientCacheForTests();
    },
  };
}

export const olderTask = (id: string, project: string): BoardTask => ({
  id, project, text: `Invoice ${id}\nmore`, status: "done", placement: "unplaced", assignments: [],
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", doneAt: "2026-11-02T00:00:00.000Z",
});

export const tasksAnswer = (...tasks: BoardTask[]) => Response.json({ tasks, nextCursor: null });

/** Mounts the catalog feed the surface reads beside it. */
export function CatalogFeed() { useFiles(); return null; }

/**
 * What every list of older finished tasks owes its reader while it stays open,
 * whichever surface draws it: rows confirmed under the current catalog only,
 * the task that joined when another left at the same count, and a way forward
 * when the server refuses or never answers.
 */
export async function olderListStaysConfirmed(surface: {
  board: ReturnType<typeof scriptOlderTasks>;
  project: string;
  text: () => string;
  rows: () => (string | null)[];
  /** Press the row's action on an element held from an earlier render. */
  hold: (id: string) => () => void;
  opened: () => string[];
  loading: () => boolean;
  failed: () => boolean;
  retry: () => void;
  /** Bring the end of the list into view, where the surface's observer is the
      test's own; a surface without one asks as soon as a page is left. */
  reveal?: () => void;
}): Promise<void> {
  const { board, project, rows } = surface;
  const older = (id: string) => olderTask(id, project);
  const bound = (url: string) => new URL(url, "http://localhost").searchParams.get("doneBefore");
  await board.answer(tasksAnswer(older("kept"), older("gone")));
  expect(rows()).toEqual(["kept", "gone"]);
  expect(surface.loading()).toBe(false);
  expect(bound(board.asked.at(-1)!)).toBe(OLDER_BOUNDS[0]);

  // An update elsewhere asks nothing and hides nothing.
  const before = board.asked.length;
  await board.unrelated();
  expect(board.asked).toHaveLength(before);
  expect(rows()).toEqual(["kept", "gone"]);

  // One task left and another took its place, in a catalog whose hourly window
  // moved forward too: the count stands, the rows do not.
  const stale = surface.hold("gone");
  await board.move("set-2", OLDER_BOUNDS[1]);
  expect(rows()).toEqual([]);
  expect(surface.text()).not.toContain("Invoice");
  expect(surface.loading()).toBe(true);
  stale();
  expect(surface.opened()).toEqual([]);
  expect(new URL(board.asked.at(-1)!, "http://localhost").searchParams.getAll("id")).toEqual(["kept", "gone"]);
  await board.answer(tasksAnswer(older("kept")));
  expect(rows()).toEqual(["kept"]);
  // The check kept one row of the two the catalog counts, so a task joined: the
  // list is read again from its first page, and that answer orders the rows.
  expect(surface.failed()).toBe(false);
  surface.reveal?.();
  await until(() => board.waiting() > 0, "the list read again from its first page");
  await board.settle();
  const listing = new URL(board.asked.at(-1)!, "http://localhost").searchParams;
  // The task that joined can have finished after the bound the list opened
  // with, so the listing that looks for it asks under the catalog's current one.
  expect({ ids: listing.getAll("id"), cursor: listing.get("cursor"), status: listing.get("status"), doneBefore: listing.get("doneBefore") })
    .toEqual({ ids: [], cursor: null, status: "done", doneBefore: OLDER_BOUNDS[1] });
  expect({ rows: rows(), loading: surface.loading() }).toEqual({ rows: ["kept"], loading: true });
  await board.answer(tasksAnswer(older("joined"), older("kept")));
  expect({ rows: rows(), loading: surface.loading() }).toEqual({ rows: ["joined", "kept"], loading: false });
  // As many rows as the catalog counts: an update elsewhere reads nothing more.
  const complete = board.asked.length;
  await board.unrelated();
  expect(board.asked).toHaveLength(complete);

  // Refused, then never answered: no row of the earlier answer, and Retry each time.
  await board.move("set-3");
  await board.answer(new Response("busy", { status: 503 }));
  expect({ rows: rows(), failed: surface.failed() }).toEqual({ rows: [], failed: true });
  surface.retry();
  await board.settle();
  expect({ rows: rows(), failed: surface.failed(), loading: surface.loading() }).toEqual({ rows: [], failed: false, loading: true });
  await board.expire();
  expect({ rows: rows(), failed: surface.failed() }).toEqual({ rows: [], failed: true });
  surface.retry();
  await board.answer(tasksAnswer(older("joined"), older("kept")));
  expect({ rows: rows(), failed: surface.failed(), loading: surface.loading() }).toEqual({ rows: ["joined", "kept"], failed: false, loading: false });
  // Every counted row stands confirmed: the changed catalog cost the check alone.
  expect(board.waiting()).toBe(0);

  // The set moves again while a check is out: that answer confirms nothing.
  await board.move("set-4");
  const asked = board.asked.length;
  await board.move("set-5");
  expect(board.asked).toHaveLength(asked);
  await board.answer(tasksAnswer(older("joined"), older("kept")));
  expect(rows()).toEqual([]);
  expect(board.asked).toHaveLength(asked + 1);
  await board.answer(tasksAnswer(older("joined"), older("kept")));
  expect(rows()).toEqual(["joined", "kept"]);
  surface.hold("kept")();
  expect(surface.opened()).toEqual(["kept"]);
  expect(board.waiting()).toBe(0);
}
