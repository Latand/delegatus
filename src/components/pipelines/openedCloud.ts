import { useState } from "react";

import { isCloudConversationPath } from "@/lib/pipelines/cloudStage";

/*
 * The cloud conversations the phone has opened, kept for the tab
 * (docs/design/cloud-stage-conversation.md). A local conversation the operator
 * opens stays among the board's windows; a cloud one has none, so this list is
 * what keeps it in the phone's switcher and in reach of a swipe.
 */

const KEY = "llvCloudOpened";
/** As many as a person can step back through; the oldest leaves first. */
const OPENED_CLOUD_LIMIT = 20;

function read(): string[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((path): path is string => typeof path === "string" && isCloudConversationPath(path)).slice(-OPENED_CLOUD_LIMIT) : [];
  } catch {
    return [];
  }
}

/** The list with `path` in it, newest last, or the same list when it is there already. */
function withOpened(list: readonly string[], path: string): readonly string[] {
  return list.includes(path) ? list : [...list, path].slice(-OPENED_CLOUD_LIMIT);
}

/** The cloud conversations opened in this tab, `current` recorded among them. */
export function useOpenedCloudConversations(current: string | null): readonly string[] {
  const [held, setHeld] = useState<readonly string[]>(read);
  if (current !== null && isCloudConversationPath(current) && !held.includes(current)) {
    const next = withOpened(held, current);
    setHeld(next);
    try {
      sessionStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* private mode: the list holds for this page only */
    }
  }
  return held;
}
