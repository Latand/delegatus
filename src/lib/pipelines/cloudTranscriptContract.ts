/** What the cloud conversation and its route agree on. Client-safe: no server module is reached from here. */

/** Steps on opening, and in every page further back. */
export const TRANSCRIPT_OPEN_STEPS = 100;
/** The newest-page refresh while the stage runs. */
export const TRANSCRIPT_REFRESH = {
  "claude-cloud": { everyMs: 5_000, steps: 20 },
  "codex-cloud": { everyMs: 15_000, steps: 30 },
} as const;
/** Pages one refresh may read back before it stops and marks a gap. */
export const TRANSCRIPT_CATCH_UP_PAGES = 5;
export const TRANSCRIPT_BACKOFF_MAX_MS = 60_000;
/** What an open window holds of a session; the rest is read again when the reader gets there. */
export const TRANSCRIPT_RETAINED = { steps: 1_000, chars: 8 * 1024 * 1024 } as const;
/** What one page may weigh. A heavier one is asked for again with fewer steps, so a full window always has a page boundary to let go at. */
export const TRANSCRIPT_PAGE_CHARS = TRANSCRIPT_RETAINED.chars / 2;

/** `input` is what Delegatus sent to the stage; the window draws it as a system row. */
export type CloudTranscriptStep = { id: string; kind: "input" | "step"; lines: string[];
  /** The provider reports this step again, under the same id, when it ends. */
  open?: true };

export type CloudTranscriptReply = {
  /** Oldest first. */
  steps: CloudTranscriptStep[];
  /** Continues further back; null at the session's start. Sealed: it means nothing outside the installation that wrote it. */
  before: string | null;
  /** False once the stage's cloud turn had ended before this page was read, so the page is its last word. */
  live: boolean;
  /** These steps come from this machine. `at` is when the provider last answered for the newest of them. */
  stored?: CloudTranscriptStored;
  /** Steps between this page and the one it was asked from were never read, and the provider did not give them now. */
  gap?: true;
};
/** `whole`: the ended session was read to its start, so the provider is not asked again. `cut`: its earliest steps passed the limit. */
export type CloudTranscriptStored = { at: number; whole?: true; cut?: true };

export const TRANSCRIPT_REFUSALS = {
  not_found: { status: 404, error: "This stage has no cloud session to read" },
  invalid_request: { status: 400, error: "Choose a stage attempt and a page of 1 to 100 steps" },
  position_lost: { status: 410, error: "This page of the session can no longer be reached from here" },
  login_changed: { status: 409, error: "The account that ran this stage is signed in as somebody else now" },
  submitter_unknown: { status: 409, error: "No record shows which sign-in started this stage" },
  session_gone: { status: 410, error: "The provider no longer has this session" },
  account_unavailable: { status: 503, error: "The account that ran this stage cannot be used now" },
  rate_limited: { status: 429, error: "The provider asked this account to slow down" },
  unavailable: { status: 503, error: "The provider did not answer the read" },
} as const;
export type CloudTranscriptRefusalCode = keyof typeof TRANSCRIPT_REFUSALS;
/** A refusal no later read can change while the window stays open. */
export const TRANSCRIPT_FINAL_REFUSALS: readonly CloudTranscriptRefusalCode[] = ["not_found", "invalid_request", "login_changed", "submitter_unknown", "session_gone"];
