"use client";

import { useMemo, useState, type ReactNode } from "react";

import { useIsMobile } from "@/hooks/useIsMobile";
import type { RuntimeLiveTurnItem } from "@/lib/runtime/liveTurn";

import { resolveDeliveredItem } from "../deliveredItem";
import { markBlocks, projectRows, type Row } from "../items";
import { useMessageProvenance } from "../messageProvenance";
import type { FeedEntry, Item } from "../parse";
import type { FeedEngine } from "../tools";
import { answerParts } from "./answers";
import { blockKey, detailKey } from "./Calls";
import { useOpenedSteps } from "./opened";
import { TimelineContext } from "./surface";
import { TimelineRow } from "./TimelineRow";

const NOTHING_OPEN: ReadonlySet<string> = new Set();

const perRow = new WeakMap<ReadonlySet<string>, Map<string, { calls: number; own: ReadonlySet<string> }>>();

/** The reader's open steps of one row. The same set while nothing in it
    changes, so opening one step draws one row. */
export function openedIn(row: Row, opened: ReadonlySet<string>): ReadonlySet<string> {
  if (!opened.size) return NOTHING_OPEN;
  const calls = row.kind === "block" ? row.calls : row.item.kind === "call" ? [row.item] : [];
  if (!calls.length) return NOTHING_OPEN;
  let rows = perRow.get(opened);
  if (!rows) perRow.set(opened, rows = new Map());
  const known = rows.get(row.key);
  if (known?.calls === calls.length) return known.own;
  const own = new Set(calls.flatMap((call) => [blockKey(call), detailKey(call)].filter((key) => opened.has(key))));
  rows.set(row.key, { calls: calls.length, own: own.size ? own : NOTHING_OPEN });
  return own.size ? own : NOTHING_OPEN;
}

/** The timeline of a list of records, where no feed scrolls: a parallel self's
    block, a fixture. `LogFeed` draws the same rows inside its own list. */
export function Timeline({ entries, live = [], running = false, engine = "claude", cwd = null, memoryKey = null, prefix, children }: {
  entries: readonly FeedEntry[];
  live?: readonly RuntimeLiveTurnItem[];
  running?: boolean;
  engine?: FeedEngine;
  cwd?: string | null;
  /** Remembers what the reader opened. */
  memoryKey?: string | null;
  /** Tells these rows from the feed's own where they stand inside it. */
  prefix?: string;
  children?: ReactNode;
}) {
  const phone = useIsMobile();
  const provenance = useMessageProvenance();
  const [opened, toggle] = useOpenedSteps(memoryKey);
  const [names] = useState(() => new Map<string, string>());
  const rows = useMemo(() => markBlocks(projectRows(
    [...entries.map((entry) => ({ entry })), ...live.map((item) => ({ live: item }))],
    { running, resolve: (item) => resolveDeliveredItem(item, provenance) },
  ).items, running, names), [entries, live, running, provenance, names]);
  const parts = useMemo(() => answerParts(rows), [rows]);
  const surface = useMemo(() => ({ phone, engine, cwd, toggle }), [phone, engine, cwd, toggle]);
  return (
    <TimelineContext.Provider value={surface}>
      <div className="tl" data-phone={phone ? "" : undefined} data-timeline="">
        {rows.map((row) => (
          <TimelineRow key={row.key} prefix={prefix} row={row} opened={openedIn(row, opened)} {...parts.get(row.key)} />
        ))}
        {children}
      </div>
    </TimelineContext.Provider>
  );
}

/** One record on its own. */
export const TimelineItem = ({ item, engine = "claude", ...rest }: { item: Item; engine?: FeedEngine; cwd?: string | null; running?: boolean; responseDurationMs?: number }) => {
  const { responseDurationMs, ...props } = rest;
  return <Timeline engine={engine} {...props} entries={[{ key: "one", anchorKey: null, item, ...(responseDurationMs === undefined ? {} : { responseDurationMs }) } as FeedEntry]} />;
};
