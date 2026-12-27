import { clearDraftStorage, draftInFlight, draftText, newDraftId } from "../DraftAgentPane";

/**
 * The New agent window's questions that have no conversation yet. Each is an
 * agent draft: its text, its agent and a launch in flight live in this tab's
 * storage under its id. This list keeps the ids and the project picked for
 * each, so a closed window and a reload both find what was typed.
 */
export interface NewAgentDraft {
  id: string;
  /** "" while no project is picked: the agent starts in the home folder. */
  project: string;
}

const KEY = "llvNewAgentDrafts";

export function readNewAgentDrafts(): NewAgentDraft[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(value)
      ? value.flatMap((entry: Partial<NewAgentDraft> | null) => (entry && typeof entry.id === "string" && entry.id && typeof entry.project === "string" ? [{ id: entry.id, project: entry.project }] : []))
      : [];
  } catch {
    return [];
  }
}

export function writeNewAgentDrafts(drafts: readonly NewAgentDraft[]): void {
  try {
    if (drafts.length) sessionStorage.setItem(KEY, JSON.stringify(drafts));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* No storage: the drafts stay for this page only. */
  }
}

/** The question a press opens: the one last left with words in it, else a clean one. A launch in flight is never reopened. */
export function questionToOpen(drafts: readonly NewAgentDraft[]): { front: NewAgentDraft; drafts: NewAgentDraft[] } {
  const waiting = drafts.filter(({ id }) => !draftInFlight(id));
  const written = waiting.filter(({ id }) => draftText(id).trim());
  const front = written.at(-1) ?? waiting.at(-1) ?? { id: newDraftId(), project: "" };
  /* Emptied questions go, so the list never grows. */
  for (const { id } of waiting) if (id !== front.id && !written.some((draft) => draft.id === id)) clearDraftStorage(id);
  return { front, drafts: [...drafts.filter(({ id }) => id !== front.id && (draftInFlight(id) || written.some((draft) => draft.id === id))), front] };
}
