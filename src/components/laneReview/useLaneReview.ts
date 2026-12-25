"use client";

import { useCallback, useEffect, type RefObject } from "react";

import { browserFetch, type FetchPort } from "./client";
import { useLaneChanges, useLaneDiffs, useLaneStory } from "./useLaneChanges";
import { useLanePages } from "./useLanePages";

const NOTHING: readonly never[] = [];

/** The whole review of one lane, for both of its shells: what was read, which
    page is open, and the way from one page to the next. `onShown` hears every
    turn after it is drawn, with what opened the page the person came back from. */
export function useLaneReview({ pipelineId, fetchPort = browserFetch, rootRef, onShown }: {
  pipelineId: string;
  fetchPort?: FetchPort;
  rootRef: RefObject<HTMLElement | null>;
  onShown: (opener: HTMLElement | null) => void;
}) {
  const { load, retry } = useLaneChanges(fetchPort, pipelineId);
  const { entries, read, again } = useLaneDiffs(fetchPort, pipelineId);
  const summary = load.kind === "ready" ? load.summary : null;
  const base = summary?.base ?? null;
  const head = summary?.head ?? null;
  const listed = summary?.files ?? NOTHING;
  const story = useLaneStory(fetchPort, pipelineId, head, listed);
  const { go, openerOf, openWhole, ...open } = useLanePages({ pipelineId, head, listed, story });
  const { pages, at, page, face } = open;

  const path = page?.file?.path ?? null;
  useEffect(() => { if (base && head && path && face === "lines") read(base, head, path); }, [base, head, path, face, read]);
  const readAgain = useCallback(() => { if (base && head && path) again(base, head, path); }, [base, head, path, again]);

  const left = page?.key ?? null;
  const show = useCallback((next: string | null, tile = false) => {
    go(next, tile);
    queueMicrotask(() => onShown(next === null && left !== null ? openerOf(rootRef.current, left) : null));
  }, [go, openerOf, left, rootRef, onShown]);
  /* The overview stands before the first file. */
  const step = useCallback((direction: -1 | 1) => {
    const next = at + direction;
    if (next < -1 || next >= pages.length) return;
    show(next < 0 ? null : pages[next]!.key);
  }, [at, pages, show]);

  return {
    ...open, load, retry, summary, story, show, step, readAgain,
    /* Closed on another file, it leaves the review on that file. */
    openWhole: openWhole ? () => openWhole(show) : null,
    entry: path === null ? undefined : entries[path],
    state: load.kind === "ready" ? (load.summary.total ? "ready" as const : "empty" as const) : load.kind,
  };
}

export type LaneReview = ReturnType<typeof useLaneReview>;
