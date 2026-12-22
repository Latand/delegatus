import type { RuntimeLiveTurnItem } from "@/lib/runtime/liveTurn";

import { createFeedSession, splitInboxBatchFeed, type FeedSessionConfig, type Item } from "../parse";
import { projectRows } from "./project";
import type { ConversationItem } from "./types";

export { callEvent, projectItems, projectRows, recordOf, type Projected, type Source } from "./project";
export { markBlocks, type Block, type Row } from "./blocks";
export { pageStart } from "./window";
export { callDetail, type CallDetail, type CallInput } from "./detail";
export { blockTitle, callTitle, noticeTitle, unknownTitle } from "./titles";
export type * from "./types";

export type ReadOptions = {
  /** The agent's turn is running. */
  running: boolean;
  /** Live rows the transcript has not claimed (`liveTurnHandoff`). */
  live?: readonly RuntimeLiveTurnItem[];
  /** Delivery evidence, the way the feed already reads it: who sent a message
      (`resolveDeliveredItem`), and the parts of a delivered batch. */
  resolve?: (item: Item) => Item;
  messageFor?: Parameters<typeof splitInboxBatchFeed>[1];
};

export type ItemsSession = {
  /** `lines` is the transcript window and `start` the index of its first line. */
  read(lines: string[], start: number, options: ReadOptions): { items: ConversationItem[]; hidden: number };
};

/** One conversation read into items, from its transcript and its live turn. */
export function createItemsSession(cfg: Omit<FeedSessionConfig, "items">): ItemsSession {
  const session = createFeedSession({ ...cfg, items: true });
  return {
    read(lines, start, { running, live = [], resolve, messageFor }) {
      const parsed = session.feed(lines, start, running);
      const snapshot = messageFor ? splitInboxBatchFeed(parsed, messageFor) : parsed;
      return {
        items: projectRows([...snapshot.items.map((entry) => ({ entry })), ...live.map((live) => ({ live }))], { running, resolve }).items,
        hidden: snapshot.hiddenServiceCount,
      };
    },
  };
}
