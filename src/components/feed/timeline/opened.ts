import { useCallback, useState } from "react";

import { BoundedLru } from "../scrollMemory";

/* Which steps the reader opened, per conversation. They stay open when new
   items arrive, when the block folds and when the pane is drawn anew. */

const EMPTY: ReadonlySet<string> = new Set();
const memory = new BoundedLru<ReadonlySet<string>>(300);

export function useOpenedSteps(conversation: string | null): [ReadonlySet<string>, (keys: readonly string[], open: boolean) => void] {
  const read = () => (conversation ? memory.get(conversation) : undefined) ?? EMPTY;
  const [state, setState] = useState(() => ({ conversation, opened: read() }));
  const current = state.conversation === conversation ? state : { conversation, opened: read() };
  if (current !== state) setState(current);
  const toggle = useCallback((keys: readonly string[], open: boolean) => setState((before) => {
    const opened = new Set(before.opened);
    for (const key of keys) if (open) opened.add(key); else opened.delete(key);
    if (before.conversation) memory.set(before.conversation, opened);
    return { ...before, opened };
  }), []);
  return [current.opened, toggle];
}
