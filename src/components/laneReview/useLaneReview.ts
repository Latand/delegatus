"use client";

import { useCallback, type RefObject } from "react";

import { browserFetch, type FetchPort } from "./client";
import { useLaneChanges, useLaneStory } from "./useLaneChanges";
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
  const summary = load.kind === "ready" ? load.summary : null;
  const head = summary?.diffs ? summary.head : null;
  const listed = summary?.diffs ? summary.files : NOTHING;
  const story = useLaneStory(fetchPort, pipelineId, head, listed);
  const { go, openerOf, openWhole, ...open } = useLanePages({ pipelineId, head, listed, story });
  const { pages, at, page } = open;
  const diff = summary?.diffs?.find(file => file.path === page?.file?.path);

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
    ...open, load, retry, summary, story, show, step, diff,
    /* Closed on another file, it leaves the review on that file. */
    openWhole: openWhole ? () => openWhole(show) : null,
    state: load.kind === "ready" ? (load.summary.total ? "ready" as const : "empty" as const) : load.kind,
  };
}

export type LaneReview = ReturnType<typeof useLaneReview>;
