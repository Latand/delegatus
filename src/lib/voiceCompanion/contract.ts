/**
 * The voice companion's event contract, version 1 (#2519,
 * docs/design/voice-companion-research.md §6).
 *
 * These are normalized application events. The simulator emits them from a
 * script; the official-realtime adapter derives them from provider,
 * playback and delivery/report events. The companion consumes one reducer
 * over this stream and has no branch for either source.
 *
 * Transcript events carry the text the model generated. Generation runs ahead
 * of playback and carries no word timing, so a transcript says nothing about
 * which words were heard; playback events alone say how much audio played.
 *
 * Pure and dependency-free: the reducer runs in the browser and in tests.
 */

import type { SessionTranscriptRecord } from "./transcriptRecord";
import type { RetainedCall } from "./callHistoryTypes";

export type Id = string;
export type Locale = "en" | "uk";

export const BROWSER_DROP_CAUSES = ["ice-failed", "ice-grace", "channel-closed", "viewer-unreachable", "audio-refused"] as const;
export type DropCause = typeof BROWSER_DROP_CAUSES[number] | "watchdog" | "sideband" | "provider-connection_lost" | "provider-expired" | "provider-remote_hangup" | "provider-content" | "provider-error" | "viewer-restart" | "answer-lost" | "mint-failed";
export interface ConnectionEpisode { ms: number; speaking: "voice" | "operator" | null }
/** Browser drop facts replayed with a resume start when the close request was lost. */
export interface DropDiagnostic { cause: typeof BROWSER_DROP_CAUSES[number]; episode?: ConnectionEpisode }
export interface ReconnectRecord { tier: 2; attempts: number; automatic: boolean; noticedToStartMs: number }

export type Recipient = {
  project: Id;
  conversationId: Id;
  seatEpoch: number;
  engine: "claude" | "codex";
};

export type Proposal = {
  authority?: "live-model";
  proposalId: Id;
  callId: Id;
  sourceItemId: Id;
  instruction: string;
  recipient: Recipient;
  /** Present when the model asked for the operator's answer before sending, with its short reason. */
  confirmation?: { reason: string };
};

export type Delivery = {
  proposalId: Id;
  callId: Id;
  clientMessageId: Id;
  /** null while an unknown outcome awaits receipt recovery */
  operationId: Id | null;
  recipient: Recipient;
};

export type CompanionMode = "simulated" | "official-realtime";

/** One window of the paying account's plan, as Codex reports it. */
export interface PlanWindow {
  usedPercent: number;
  /** Unix seconds; null when Codex gave no reset. */
  resetsAt: number | null;
  windowMinutes: number | null;
}
/** The plan of the Codex account a call runs on. It is that whole account's
 * use, its workers included, and names nothing but the plan type. */
export interface CompanionPlan {
  type: string | null;
  primary: PlanWindow | null;
  secondary: PlanWindow | null;
  limitReached: boolean;
  observedAt: number;
}
/** A call on the API: what it cost against the monthly cap. */
export interface ApiCompanionUsage {
  backend?: "api";
  callUsd: number;
  callFinal: boolean;
  callIncomplete: boolean;
  month: string;
  monthUsd: number;
  monthCapUsd: number;
}
/** A call on Codex: its length and the plan window of the account it runs on. */
export interface CodexCompanionUsage {
  backend: "codex";
  /** The call's length on the server clock, from the voice's start to its close. */
  callSeconds: number;
  /** The call has ended and its length is final. */
  callFinal: boolean;
  plan: CompanionPlan | null;
  /** The primary window's use at the call's first reading: the meter's rise starts there. */
  planStartPercent: number | null;
}
/** The figures of the backend a call actually ran on. */
export type CompanionUsage = ApiCompanionUsage | CodexCompanionUsage;

export type Payload =
  | { type: "usage.updated"; usage: CompanionUsage }
  | { type: "context.updated"; project: string | null }
  | { type: "session.ready"; mode: CompanionMode; handsFree?: boolean }
  | { type: "hands-free.updated"; enabled: boolean }
  | { type: "session.closed"; reason: "operator" | "tool" | "cap" | "limit" | "transport" | "error" | "content"; incomplete?: boolean; cause?: DropCause; episode?: ConnectionEpisode }
  | { type: "connection.unsteady"; unsteady: boolean }
  | { type: "input.speech.started"; itemId: Id }
  | { type: "input.speech.stopped"; itemId: Id }
  | { type: "transcript.delta"; speaker: "operator" | "companion"; itemId: Id; responseId?: Id; delta: string }
  | { type: "transcript.final"; speaker: "operator" | "companion"; itemId: Id; responseId?: Id; text: string }
  /** Whole display segment; final marks a display boundary, never consent.
   * A companion snapshot after a fallback can no longer correct that cut. */
  | { type: "transcript.snapshot"; speaker: "operator" | "companion"; itemId: Id; text: string; final: boolean; startMs?: number; endMs?: number; audioMs?: number; fallbackFor?: Id }
  | { type: "response.started"; responseId: Id; itemId: Id }
  | { type: "response.generated"; responseId: Id; status: "completed" | "cancelled" | "failed" }
  /** A started playback names the line it plays. The same response again names
   * the line its audio turned out to belong to, with what has played so far. */
  | { type: "playback.started"; responseId: Id; itemId: Id; playedMs?: number }
  | { type: "playback.level"; responseId: Id; itemId: Id; rms: number; playedMs: number }
  | { type: "playback.stopped"; responseId: Id; itemId: Id; playedMs: number; reason: "ended" | "interrupted" | "muted" | "closed" }
  | { type: "tool.called"; callId: Id; name: string; summary: string }
  | { type: "tool.result"; callId: Id; status: "done" | "failed"; summary: string }
  | { type: "delegation.tool.called"; callId: Id; sourceItemId: Id; instruction: string }
  /** The default: the model raised the delegation with no confirmation asked, and delivery starts at once. */
  | { type: "delegation.sending"; proposal: Proposal }
  /** The exception: the model asked for the operator's answer first. */
  | { type: "delegation.confirmation.required"; proposal: Proposal }
  | { type: "delegation.retargeted"; proposalId: Id; recipient: Recipient }
  | { type: "delegation.confirmed"; proposalId: Id; via: "tap" | "speech"; confirmationItemId?: Id }
  | {
      type: "delegation.tool.result";
      callId: Id;
      proposalId?: Id;
      result:
        | { status: "delivered" | "queued" | "unknown"; delivery: Delivery }
        | { status: "refused" | "cancelled"; code: string };
    }
  | { type: "delegation.delivery.settled"; delivery: Delivery; status: "delivered" | "failed"; code?: string }
  | { type: "orchestrator.report"; reportId: Id; status: "progress" | "result" | "question" | "blocked" | "message"; text: string; at: number; project: string }
  | { type: "orchestrator.answer"; delivery: Delivery; reportId: Id; status: "progress" | "result" | "question" | "blocked"; text: string }
  /** A timer came up and the voice was handed its words: the page plays the timer cue. */
  | { type: "timer.fired"; timerId: Id }
  /** `resetsAt` (Unix seconds) names when a refused plan limit resets. */
  | { type: "error"; code: string; recoverable: boolean; resetsAt?: number };

export type CompanionEvent = Payload & {
  version: 1;
  /** local companion session, separate from provider IDs */
  sessionId: Id;
  /** changes on reconnect */
  generation: number;
  /** deduplication within generation */
  eventId: Id;
  /** adapter ordering within generation */
  seq: number;
  /** monotonic session time, useful for replay/measurement */
  atMs: number;
};

export type CompanionCommand =
  | ({ type: "episode"; episodeId?: Id } & ConnectionEpisode)
  | { type: "poll-recovered"; episodeId: Id; ms: number; failures: number }
  | { type: "cut"; cutId: Id; cursor: ResumeCursor }
  | { type: "confirmation"; proposalId: Id; decision: "send" | "cancel"; via: "tap" | "speech"; confirmationItemId?: Id }
  | { type: "interrupt"; responseId: Id; cutId?: Id }
  | { type: "hands-free"; enabled: boolean }
  | { type: "mute"; muted: boolean };

/** A call that dropped and can go on as the same conversation. */
export interface ResumableCall { sessionId: Id; project: string | null }
/** An open call whose browser has not polled for this long has lost it: a live browser polls every half second.
 * Until then the Viewer answers that nothing dropped, so a page that reloaded mid-call asks again after it. */
export const STALE_BROWSER_MS = 5_000;

/** Browser playback evidence, interpreted only against the part named by resume. */
export interface ResumeCursor {
  heard?: { itemId: Id; playedMs: number };
  unplayed?: Id[];
  operatorOpen?: Id;
  /** Playback began before its transcript arrived; keep the stop point unknown until that line is identified. */
  uncertain?: true;
}
/** Shared by HTTP admission and the service; no text or authority comes from a cursor. */
export function resumeCursorValid(value: unknown): value is ResumeCursor {
  const object = (row: unknown): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row);
  const id = (row: unknown) => typeof row === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(row);
  if (!object(value) || Object.keys(value).some(key => !["heard", "unplayed", "operatorOpen", "uncertain"].includes(key))) return false;
  return (value.heard === undefined || object(value.heard) && Object.keys(value.heard).every(key => ["itemId", "playedMs"].includes(key))
    && id(value.heard.itemId) && Number.isSafeInteger(value.heard.playedMs) && (value.heard.playedMs as number) >= 0)
    && (value.unplayed === undefined || Array.isArray(value.unplayed) && value.unplayed.length <= 64 && value.unplayed.every(id))
    && (value.operatorOpen === undefined || id(value.operatorOpen))
    && (value.uncertain === undefined || value.uncertain === true);
}

export interface VoiceCompanionAdapter {
  readonly mode: CompanionMode;
  /** `resume` continues a dropped call: the new session starts with its conversation. */
  start(options: { locale: Locale; project: Id; resume?: Id; cursor?: ResumeCursor; drop?: DropDiagnostic; reconnect?: ReconnectRecord; signal?: AbortSignal }): Promise<void>;
  /** Call-wide retry sounds and release of retained media on give-up. */
  reconnect?(status: "trying" | "tick" | "gave-up" | "cancelled"): void;
  /** Updates browser context on the same call, including while it starts. */
  setProject?(project: string | null): Promise<void>;
  subscribe(emit: (event: CompanionEvent) => void): () => void;
  command(command: CompanionCommand): Promise<void>;
  /** drains ownership cleanup; idempotent */
  close(): Promise<void>;
  /** Optional read-only delivery observation, including after media hangup. */
  refresh?(): Promise<void>;
  /** The whole conversation of the latest session, still readable after it ended; null before the first. */
  transcript?(sessionId?: Id): Promise<SessionTranscriptRecord | null>;
  /** The operator's retained calls, newest first, each with what it did; `transcript(sessionId)` opens one. Read
   * when a page opens, so a reload keeps the history the page itself never saw. */
  calls?(): Promise<RetainedCall[]>;
  /** The operator's dropped call the Viewer still offers, read when a page opens and after a drop; its record becomes the one `transcript` reads. */
  resumable?(): Promise<ResumableCall | null>;
  /** Unmount also releases delivery observation. */
  dispose?(): Promise<void>;
}

/** The presentation channel a voice delegation carries into the
    orchestrator's conversation. It tints the row and grants no authority. */
export const VOICE_DELEGATUS_CHANNEL = "voice-delegatus";
