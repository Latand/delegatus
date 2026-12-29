import { parseStartContext, type StartContext } from "@/lib/agent/startContext";

import { clearDraftStorage, draftInFlight, draftText, newDraftId } from "../DraftAgentPane";

/**
 * The New agent window's questions that have no conversation yet. Each is an
 * agent draft: its text, its agent and a launch in flight live in this tab's
 * storage under its id. This list keeps the ids with the project and the
 * launch choices of each, so a closed window and a reload both find them.
 */
export interface NewAgentDraft {
  id: string;
  /** "" while no project is picked: the agent starts in the home folder. */
  project: string;
  /** What the agent receives besides the question. */
  context: StartContext;
  /** Why the last start of this question failed. */
  failed?: string;
}

/** The usual agent, with nothing added. */
export const USUAL_START: StartContext = { clean: false, repository: false, role: null, rules: [] };

const KEY = "llvNewAgentDrafts";

/** The stored choice, or the usual one where it was written by an older page or altered. */
function storedContext(value: unknown): StartContext {
  try {
    const { rules, ...choices } = value as StartContext;
    /* A choice made in clean mode is kept, unused, while the mode is usual. */
    const parsed = parseStartContext({ ...choices, clean: true, rules });
    return { ...parsed, clean: choices.clean === true };
  } catch {
    return USUAL_START;
  }
}

export function readNewAgentDrafts(): NewAgentDraft[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(value)
      ? value.flatMap((entry: Partial<NewAgentDraft> | null) => (entry && typeof entry.id === "string" && entry.id && typeof entry.project === "string"
        ? [{ id: entry.id, project: entry.project, context: storedContext(entry.context), ...(typeof entry.failed === "string" && entry.failed ? { failed: entry.failed } : {}) }]
        : []))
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
  const last = written.at(-1) ?? waiting.at(-1);
  /* With nothing typed the window opens on the usual agent, whatever was tried on in it before. */
  const front = !last ? { id: newDraftId(), project: "", context: USUAL_START } : written.includes(last) ? last : { ...last, context: USUAL_START };
  /* Emptied questions go, so the list never grows. */
  for (const { id } of waiting) if (id !== front.id && !written.some((draft) => draft.id === id)) clearDraftStorage(id);
  return { front, drafts: [...drafts.filter(({ id }) => id !== front.id && (draftInFlight(id) || written.some((draft) => draft.id === id))), front] };
}

/** The choices as the launch carries them: the usual agent takes no costume and no switch. */
export function launchContext({ clean, repository, role, rules }: StartContext, inRepository: boolean): StartContext {
  return clean ? { clean, repository: repository && inRepository, role, rules } : { ...USUAL_START, rules };
}
