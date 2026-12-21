import { CAP_SECONDS } from "@/lib/dictationTimer";
import { TRANSCRIPTION_LANGUAGES, transcriptionResult } from "./languages";
import type { TranscriptionLanguage } from "./languages";

/**
 * Soniox realtime STT wire protocol, kept pure so the browser hook stays a
 * thin transport around it and the frame handling is unit-testable without a
 * socket. Documented contract (soniox.com/docs/stt/api-reference/websocket-api):
 *
 *  - the client opens `wss://stt-rt.soniox.com/transcribe-websocket` and sends
 *    one JSON start request, then raw audio as binary frames;
 *  - the server answers with `{ tokens: [{ text, is_final, … }], finished,
 *    error_code, error_message }` frames. Final tokens are emitted once and
 *    never change; non-final tokens are re-sent (and rewritten) every frame;
 *  - with endpoint detection on, a finished utterance arrives as its tokens
 *    turning final followed by a final `<end>` token — the segment boundary;
 *  - an empty frame from the client ends the stream, answered by `finished`;
 *  - `{"type":"finalize"}` finalises everything sent so far, answered by its
 *    final tokens and a final `<fin>` marker (docs.soniox.com/stt/rt/manual-finalization).
 *    The client sends it only as a liveness probe after a long quiet spell.
 */

/** Soniox tokens are sub-word units, so a committed draft segment is only cut
    at the endpoint marker — never per token, which would spell words apart. */
const ENDPOINT_TOKEN = "<end>";
/** Answers a finalize probe. A control marker: it is never text and never a segment boundary. */
const FINALIZE_TOKEN = "<fin>";
/** The probe sent to a connection that has answered nothing for a while. */
export const SONIOX_FINALIZE_MESSAGE = JSON.stringify({ type: "finalize" });
const MAX_TOKENS = 8192;
/** UTF-16 code units: at most 128 KiB of retained text and a 2 MiB wire string. */
const MAX_TEXT = 65536;
const MAX_FRAME = 1048576;

export const SONIOX_LIVE_WS_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
export const SONIOX_LIVE_MODEL = "stt-rt-v5";
/** Soniox documents 300 minutes per real-time stream; an older reference page
 * says 65. The shorter figure bounds what a temporary key asks for. */
export const SONIOX_STREAM_LIMIT_S = 65 * 60;
/** A temporary key's stream length: the whole recording cap plus a minute for the
 * drain after Stop. Its timer starts when the stream opens, after the recording
 * began, and every reconnect mints a new key, so no stream ends before the cap. */
export const SONIOX_SESSION_SECONDS = Math.min(SONIOX_STREAM_LIMIT_S, CAP_SECONDS + 60);

export interface SonioxStartRequest {
  api_key: string;
  model: string;
  audio_format: "pcm_s16le";
  sample_rate: number;
  num_channels: number;
  enable_endpoint_detection: boolean;
  language_hints: readonly TranscriptionLanguage[];
  language_hints_strict: true;
  enable_language_identification: true;
}

/**
 * The start request for a browser microphone stream. `api_key` carries the
 * server-minted temporary key — the real account key never leaves the server.
 */
export function sonioxStartRequest({ token, sampleRate }: {
  token: string;
  sampleRate: number;
  languageHints?: string[];
}): SonioxStartRequest {
  const request: SonioxStartRequest = {
    api_key: token,
    model: SONIOX_LIVE_MODEL,
    audio_format: "pcm_s16le",
    sample_rate: Math.round(sampleRate),
    num_channels: 1,
    /* Gives us utterance boundaries (`<end>`), which is what turns the live
       stream into draft-sized segments instead of one growing blob. */
    enable_endpoint_detection: true,
    language_hints: TRANSCRIPTION_LANGUAGES,
    language_hints_strict: true,
    enable_language_identification: true,
  };
  return request;
}

/** Finalized text of the utterance in progress, still short of its endpoint. */
export interface SonioxLiveState {
  finalText: string;
  language?: TranscriptionLanguage;
  /** Monotone provider audio positions, independent of recognized words. */
  committedThroughMs?: number;
  finalThroughMs?: number;
  finalTokenIds?: string[];
  finalIdentityValid?: boolean;
  finalTokenCount?: number;
}

export interface SonioxLiveUpdate {
  state: SonioxLiveState;
  language?: TranscriptionLanguage;
  /** Segment closed by an endpoint token; ready to drop into the draft. Empty
      when this frame carried no boundary. */
  commit: string;
  /** What the mic overlay shows right now: carried finals plus the tail that
      is still being rewritten. */
  liveText: string;
  /** The server closed the stream (our empty frame, or its own session cap). */
  finished: boolean;
  error: string | null;
  /** Why the frame failed: the provider's own error frame, a timestamp identity
      the client cannot trust, or a client size limit. Absent without an error. */
  errorKind?: SonioxFrameFailure;
  identityBranch?: "endpoint-marker" | "token-range";
  /** Last timed final of the ambiguous utterance, when its endpoint is in this frame. */
  recoveryEndMs?: number;
  /** The provider's numeric `error_code`, when its error frame carried one. */
  errorCode?: number;
  /** The frame's `final_audio_proc_ms` (stream audio the provider has turned into
      final tokens), never past the start of a non-final word. With no final text
      pending, everything before it is either committed or silence. */
  finalAudioMs?: number;
  segments: number;
  replayedFinals: number;
  finalSegments: number;
  stableCommit: boolean;
}

export type SonioxFrameFailure = "provider" | "identity" | "limit";

export function sonioxLiveInitialState(): SonioxLiveState {
  return { finalText: "" };
}

interface SonioxToken {
  language?: unknown;
  text?: unknown;
  is_final?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
}

interface SonioxFrame {
  tokens?: unknown;
  finished?: unknown;
  error_code?: unknown;
  error_message?: unknown;
  final_audio_proc_ms?: unknown;
}

/** Error frames carry a code plus a human message; normal frames send
    `error_code: null`, which is not a failure. */
function frameError(frame: SonioxFrame): string | null {
  const message = typeof frame.error_message === "string" ? frame.error_message.trim() : "";
  const code = frame.error_code;
  const failed = message.length > 0 || (code !== null && code !== undefined && code !== 0);
  if (!failed) return null;
  return message || `Soniox stream error ${String(code)}`;
}

/**
 * Folds one server frame into the live state. Returns null for anything that
 * is not a JSON object frame (binary keepalives, malformed text), which the
 * caller ignores exactly like the ElevenLabs path does.
 */
export function applySonioxFrame(state: SonioxLiveState, data: unknown): SonioxLiveUpdate | null {
  if (typeof data !== "string") return null;
  const failed = (error: string, errorKind: SonioxFrameFailure): SonioxLiveUpdate => ({ state, commit: "", liveText: state.finalText, finished: false,
    error, errorKind, segments: 0, replayedFinals: 0, finalSegments: 0, stableCommit: false });
  if (data.length > MAX_FRAME) return failed("Soniox frame limit", "limit");
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const frame = parsed as SonioxFrame;
  if (Array.isArray(frame.tokens) && frame.tokens.length > MAX_TOKENS) return failed("Soniox token limit", "limit");

  let finalText = state.finalText;
  let tail = "";
  const segments: string[] = [];
  const languages: unknown[] = [state.language];
  let committedThroughMs = state.committedThroughMs;
  let finalThroughMs = state.finalThroughMs;
  const tokenIds = new Set(state.finalTokenIds ?? []);
  let replayedFinals = 0;
  let finalSegments = 0;
  let finalIdentityValid = state.finalIdentityValid ?? !state.finalText;
  let stableCommit = true;
  let collision = false;
  let frameFinalEndMs: number | undefined;
  /* Where the first non-final word of this frame begins; the silence seam never passes it. */
  let tailStartMs = Number.POSITIVE_INFINITY;
  let finalTokenCount = state.finalTokenCount ?? (state.finalText ? 1 : 0);
  const commitSegment = () => {
    const segment = finalText.trim();
    if (segment) {
      segments.push(segment);
      stableCommit = stableCommit && finalIdentityValid;
      committedThroughMs = finalIdentityValid ? finalThroughMs : undefined;
    }
    finalText = "";
    finalTokenCount = 0;
    finalIdentityValid = true;
    tokenIds.clear();
  };
  for (const raw of Array.isArray(frame.tokens) ? frame.tokens : []) {
    if (!raw || typeof raw !== "object") continue;
    const token = raw as SonioxToken;
    if (typeof token.text !== "string" || !token.text || token.text === FINALIZE_TOKEN) continue;
    languages.push(token.language);
    if (token.is_final !== true) {
      if (finalText.length + tail.length + token.text.length > MAX_TEXT) return failed("Soniox text limit", "limit");
      tail += token.text;
      tailStartMs = Math.min(tailStartMs, typeof token.start_ms === "number" && Number.isFinite(token.start_ms) ? Math.max(0, token.start_ms) : 0);
      continue;
    }
    if (token.text === ENDPOINT_TOKEN) {
      finalSegments++;
      // A replayed boundary belongs to the old timed finals in this frame,
      // even if newer finals are already waiting in state.
      if (frameFinalEndMs !== undefined && committedThroughMs !== undefined && frameFinalEndMs <= committedThroughMs) continue;
      if (collision) return { ...failed("Soniox token identity is ambiguous", "identity"), identityBranch: "token-range",
        recoveryEndMs: finalIdentityValid ? finalThroughMs : undefined };
      // A standalone marker after an earlier commit has no identity tying it
      // to the pending subwords. It may replay the old endpoint: retain PCM.
      if (finalText && finalIdentityValid && committedThroughMs !== undefined && frameFinalEndMs === undefined) {
        return { ...failed("Soniox endpoint identity is ambiguous", "identity"), identityBranch: "endpoint-marker" };
      }
      commitSegment();
      continue;
    }
    const start = token.start_ms;
    const end = token.end_ms;
    if (typeof start === "number" && Number.isFinite(start) && start >= 0
      && typeof end === "number" && Number.isFinite(end) && end >= start) {
      frameFinalEndMs = Math.max(frameFinalEndMs ?? 0, end);
      const id = `${start}:${end}`;
      if (committedThroughMs !== undefined && end <= committedThroughMs) {
        replayedFinals++;
        continue;
      }
      // A shared timestamp range leaves token identity ambiguous. Recover the
      // uncommitted segment from PCM so distinct subwords retain all letters.
      if (tokenIds.has(id)) collision = true;
      tokenIds.add(id);
      finalThroughMs = Math.max(finalThroughMs ?? 0, end);
    } else finalIdentityValid = false;
    if (finalTokenCount >= MAX_TOKENS) return failed("Soniox token limit", "limit");
    if (finalText.length + tail.length + token.text.length > MAX_TEXT) return failed("Soniox text limit", "limit");
    finalTokenCount++;
    finalText += token.text;
  }

  if (collision) return { ...failed("Soniox token identity is ambiguous", "identity"), identityBranch: "token-range" };
  if (frame.finished === true && finalText.trim()) { finalSegments++; commitSegment(); }
  const language = transcriptionResult("", languages).language;
  const finalAudio = frame.final_audio_proc_ms;
  const error = frameError(frame);
  const code = frame.error_code;
  return {
    ...(language ? { language } : {}),
    ...(typeof finalAudio === "number" && Number.isFinite(finalAudio) && finalAudio >= 0 ? { finalAudioMs: Math.min(finalAudio, tailStartMs) } : {}),
    state: { finalText, committedThroughMs, finalThroughMs, finalTokenIds: [...tokenIds], finalIdentityValid, finalTokenCount, ...(finalText && language ? { language } : {}) },
    segments: segments.length,
    replayedFinals,
    finalSegments,
    stableCommit,
    commit: segments.join(" "),
    /* Tokens carry their own spacing, so the seam needs no separator — only
       the leading space of a fresh segment is dropped, since the composer
       already puts one between the draft and the overlay. */
    liveText: (finalText + tail).replace(/^\s+/, ""),
    finished: frame.finished === true,
    error,
    ...(error ? { errorKind: "provider" as const } : {}),
    ...(error && typeof code === "number" && Number.isInteger(code) && code > 0 && code <= 9999 ? { errorCode: code } : {}),
  };
}
