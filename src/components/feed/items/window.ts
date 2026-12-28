import type { FeedEntry } from "../parse";

/* A page of the feed is counted in what the reader sees. A folded block is one
   line however many calls it holds, so a run of calls counts once. */

const isCall = ({ item }: FeedEntry): boolean => item.kind === "tool" && item.facts?.kind !== "agent";
/** Draws nothing, so it neither counts nor parts a run of calls. */
const isSilent = ({ item }: FeedEntry): boolean => item.kind === "think" && !item.text.trim();

/** The first entry of a page of `rows` lines that ends at the last entry. It
    never falls inside a run of calls, so a block is always whole. */
export function pageStart(entries: readonly FeedEntry[], rows: number): number {
  let start = entries.length;
  let count = 0;
  let inRun = false;
  while (start > 0) {
    const entry = entries[start - 1]!;
    if (!isSilent(entry)) {
      const call = isCall(entry);
      if (!(call && inRun)) {
        if (count >= rows) break;
        count += 1;
      }
      inRun = call;
    }
    start -= 1;
  }
  return start;
}
