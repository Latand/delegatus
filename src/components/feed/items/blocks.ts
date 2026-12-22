import type { CallItem, ConversationItem } from "./types";

/** Neighbouring calls, drawn one line each while `open`, one line for all when
    folded. */
export type Block = {
  kind: "block";
  /** Stays the same while calls join the block and when it folds. */
  key: string;
  calls: readonly CallItem[];
  open: boolean;
  running: number;
  failed: number;
  /** First start to last end, so parallel calls are not counted twice. */
  durationMs: number | null;
  context: { tokens: number; estimated: boolean; heaviest: number } | null;
};

export type Row = { kind: "item"; key: string; item: ConversationItem } | Block;

const blocks = new WeakMap<CallItem, Block>();

function blockOf(key: string, calls: readonly CallItem[], open: boolean): Block {
  const known = blocks.get(calls[0]!);
  if (known && known.key === key && known.open === open && known.calls.length === calls.length
    && known.calls.every((call, index) => call === calls[index])) return known;
  let running = 0;
  let failed = 0;
  let start = Infinity;
  let end = -Infinity;
  let tokens = 0;
  let heaviest = 0;
  let estimated = false;
  for (const call of calls) {
    if (call.state === "running") running += 1;
    if (call.state === "failed") failed += 1;
    if (call.at !== null && call.durationMs !== null) {
      start = Math.min(start, call.at);
      end = Math.max(end, call.at + call.durationMs);
    }
    if (call.context) {
      tokens += call.context.tokens;
      heaviest = Math.max(heaviest, call.context.tokens);
      estimated ||= call.context.estimated;
    } else if (call.state !== "running") estimated = true;
  }
  const block: Block = {
    kind: "block", key, calls, open, running, failed,
    durationMs: end >= start ? end - start : null,
    context: tokens ? { tokens, estimated, heaviest } : null,
  };
  blocks.set(calls[0]!, block);
  return block;
}

/**
 * Which calls are folded. One rule for every conversation and both engines:
 * the last block of calls is open while it is the last thing in the feed and
 * the turn runs. Anything after it, or the end of the turn, folds it into one
 * line. Nothing but the order of the items and `running` is asked.
 */
export function markBlocks(items: readonly ConversationItem[], running: boolean): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < items.length;) {
    const item = items[i]!;
    if (item.kind !== "call" || item.alone) {
      rows.push({ kind: "item", key: item.key, item });
      i += 1;
      continue;
    }
    const calls: CallItem[] = [];
    let next = i;
    for (; next < items.length; next += 1) {
      const call = items[next]!;
      if (call.kind !== "call" || call.alone) break;
      calls.push(call);
    }
    /* Named after what stands before it: a call that arrives late can become
       the first of the block without making it another block. */
    rows.push(blockOf(`b:${items[i - 1]?.key ?? "start"}`, calls, running && next === items.length));
    i = next;
  }
  return rows;
}
