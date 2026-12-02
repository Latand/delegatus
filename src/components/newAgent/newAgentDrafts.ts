"use client";

/**
 * The questions of the sidebar's «New agent» that have no conversation yet.
 * Each is an agent draft (`DraftAgentPane`), whose text, runtime and launch in
 * flight live in this tab's storage under its id; this list keeps the ids and
 * the project picked for each, so a closed window and a reload both find what
 * was typed. At most one is being written; the others are on their way to
 * their agents or came back refused.
 */
export interface NewAgentDraft {
  id: string;
  /** "" while no project is picked: the agent starts in the home folder. */
  project: string;
  /** The launch failed while the window was closed: the next press shows it. */
  failed?: boolean;
}

export const NEW_AGENT_DRAFTS_KEY = "llvNewAgentDrafts";

export function readNewAgentDrafts(): NewAgentDraft[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(NEW_AGENT_DRAFTS_KEY) ?? "[]") as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry: Partial<NewAgentDraft> | null) => (entry && typeof entry.id === "string" && entry.id && typeof entry.project === "string"
      ? [{ id: entry.id, project: entry.project, ...(entry.failed === true ? { failed: true } : {}) }]
      : []));
  } catch {
    return [];
  }
}

export function writeNewAgentDrafts(drafts: readonly NewAgentDraft[]): void {
  try {
    if (drafts.length) sessionStorage.setItem(NEW_AGENT_DRAFTS_KEY, JSON.stringify(drafts));
    else sessionStorage.removeItem(NEW_AGENT_DRAFTS_KEY);
  } catch {
    /* No storage: the drafts stay for this page only. */
  }
}

/** The draft a press opens: one that failed unseen, then the one being written; null when the press starts a new one. */
export function draftToOpen(drafts: readonly NewAgentDraft[], inFlight: ReadonlyMap<string, unknown>): NewAgentDraft | null {
  return drafts.find((draft) => draft.failed) ?? drafts.find((draft) => !inFlight.has(draft.id)) ?? null;
}
