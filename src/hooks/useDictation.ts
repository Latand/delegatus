"use client";

import { holdAudioSession } from "@/lib/audio/session";
import { useEffect, useRef, useState } from "react";
import { KEYS_CHANGED_EVENT } from "@/components/keys/openKeys";

import {
  drawMeter,
  float32ToBase64Pcm16,
  fmtElapsed,
  METER_BARS,
  METER_HEIGHT,
  METER_WIDTH,
} from "@/lib/audio";
import { chime } from "@/lib/chime";
import { CAP_SECONDS, dictationCues, remaining as remainingSeconds } from "@/lib/dictationTimer";
import { useLocale } from "@/lib/i18n";
import { TRANSCRIPTION_LANGUAGES, transcriptionLanguage, transcriptionResult, type TranscriptionLanguage } from "@/lib/transcribe/languages";
import { rememberMicGrant } from "@/lib/micPermission";
import { prepareDictationInput } from "@/lib/transcribe/dictationInput";
import { DictationSession, DICTATION_BUFFER_SAMPLES, DICTATION_CONNECT_MS, DICTATION_TOKEN_MS, type BatchFailure, type DictationLiveProvider } from "@/lib/transcribe/dictationSession";
import { newDictationTrace, publishDictationTrace, type DictationTrace } from "@/lib/transcribe/dictationTrace";
import { dictationAudioStore, transcribeStoredAudio, type StoredRecordingMeta } from "@/lib/transcribe/dictationAudioStore";

/* Re-exported so existing importers (MicButton and friends) keep resolving
   these through the hook module after the pure helpers moved to lib/audio. */
export { drawMeter, fmtElapsed, METER_BARS, METER_HEIGHT, METER_WIDTH };

/** "starting" covers microphone permission. Capture and the recording phase
    begin on grant, while the token and connection may still be pending. */
export type DictationPhase = "idle" | "starting" | "rec" | "busy";

const MAX_SECONDS = CAP_SECONDS;
/* How long the "stopped at the cap" chip holds before the mic returns to idle,
   so an auto-stop is unmistakable even if the transcription lands instantly. */
const CAP_HOLD_MS = 5_000;

/* Both realtime providers want raw 16kHz PCM. ElevenLabs commits a segment
   after this much VAD silence; Soniox marks the same boundary with its
   endpoint token. Either way speech becomes committed text mid-recording. */
const LIVE_SAMPLE_RATE = 16_000;
const LIVE_VAD_SILENCE_SECS = "1.2";
const LIVE_WS_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
/* The ElevenLabs socket must open within this, or the press stops with the connection lost. */
const LIVE_CONNECT_MS = DICTATION_CONNECT_MS;

/* Single-use realtime tokens are minted for free, so one can be requested
   the moment a recording looks likely (composer focus, mic hover) and spent
   on the actual press — the mint round-trip leaves the tap-to-record path.
   Module-level on purpose: every composer's hook instance draws from the one
   pool, and whichever mic is pressed first consumes the warm token. */
const TOKEN_FRESH_MS = 45_000;
/* A null mint means "no live mode" (other backend / no key); remembering it
   briefly keeps hover-driven prewarms from re-asking the server every time. */
const TOKEN_NULL_MS = 15_000;

/** Which realtime provider the minted token belongs to — the socket URL, the
    handshake and the frame format all follow from it. */
type LiveProvider = "elevenlabs" | "soniox" | "openai";
interface LiveToken {
  token: string;
  provider: LiveProvider;
  authority: number;
}
type TokenResult = LiveToken | "deadline" | null;

let tokenCache: { token: LiveToken | null; expiresAt: number } | null = null;
let tokenInflight: Promise<TokenResult> | null = null;
/* Bumped whenever a key or the dictation provider may have changed: a token
   minted under an older value is never spent on a new press. */
let tokenAuthority = 0;
let authorityWindow: Window | null = null;

/** Drops the warm and the pending token after a key or provider change; a session already connected keeps its own. */
export function invalidateLiveToken(): void {
  tokenAuthority++;
  tokenCache = null;
  tokenInflight = null;
}

function watchTokenAuthority(): void {
  if (typeof window === "undefined" || authorityWindow === window) return;
  authorityWindow?.removeEventListener(KEYS_CHANGED_EVENT, invalidateLiveToken);
  authorityWindow = window;
  window.addEventListener(KEYS_CHANGED_EVENT, invalidateLiveToken);
}

/* A non-200 from the token route means live mode is off (other backend, no
   key) — the caller falls back to batch without surfacing anything. */
const mintLiveToken = async (): Promise<TokenResult> => {
  const authority = tokenAuthority;
  const signal = AbortSignal.timeout(DICTATION_TOKEN_MS);
  try {
    const res = await fetch("/api/transcribe/token", { method: "POST", signal });
    if (!res.ok) return null;
    const json = (await res.json()) as { token?: string; provider?: string };
    if (typeof json.token !== "string" || !json.token) return null;
    /* A token is only ever spent on the provider that minted it; one the client cannot place records instead. */
    const provider = json.provider === "soniox" || json.provider === "openai" ? json.provider
      : json.provider === undefined || json.provider === "elevenlabs" ? "elevenlabs" : null;
    return provider ? { token: json.token, provider, authority } : null;
  } catch {
    return signal.aborted ? "deadline" : null;
  }
};

/** Mint a live token ahead of the mic press so the press itself only waits
    for the microphone. Free (auth-only, no audio billed); no-op while a
    fresh token or an in-flight mint is already there. */
export function prewarmLiveToken(): void {
  watchTokenAuthority();
  if (tokenInflight) return;
  if (tokenCache && tokenCache.expiresAt > Date.now()) return;
  const pending: Promise<TokenResult> = mintLiveToken().then((token) => {
    /* An invalidation meanwhile retired this mint; a newer one may own the slot. */
    if (tokenInflight !== pending) return null;
    tokenInflight = null;
    if (token === "deadline") return token;
    tokenCache = { token, expiresAt: Date.now() + (token ? TOKEN_FRESH_MS : TOKEN_NULL_MS) };
    return token;
  });
  tokenInflight = pending;
}

/** The dictation provider the server resolves now; undefined when it could not be read. */
const servedDictationProvider = async (): Promise<string | undefined> => {
  try {
    const res = await fetch("/api/transcribe/backend", { cache: "no-store", signal: AbortSignal.timeout(DICTATION_TOKEN_MS) });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { backend?: unknown };
    return typeof json.backend === "string" ? json.backend : undefined;
  } catch {
    return undefined;
  }
};

/* Consume the prewarmed token (they are single-use, so a real one leaves the
   cache with its taker); a cached null is left in place — "no live mode" is
   an answer, not a spendable resource. Cold cache mints inline. An OpenAI
   client secret is minted again at the press: the key can be removed or
   replaced on another tab or device, and only the token route reads the
   current key and choice (docs/design/openai-key-services.md, P3). Any other
   warm answer is spent only while the server still resolves dictation to its
   provider: a key saved again elsewhere moves a held choice back to OpenAI
   without an event reaching this tab. */
const takeLiveToken = async (): Promise<TokenResult> => {
  watchTokenAuthority();
  const inflight = tokenInflight;
  const cached = tokenCache;
  let warm: LiveToken | null;
  if (inflight) {
    const authority = tokenAuthority;
    const result = await inflight;
    if (authority !== tokenAuthority) return mintLiveToken();
    if (result === "deadline") return result;
    warm = result;
    if (warm && tokenCache?.token === warm) tokenCache = null;
  } else if (cached && cached.expiresAt > Date.now()) {
    warm = cached.token;
    if (warm) tokenCache = null;
  } else {
    tokenCache = null;
    return mintLiveToken();
  }
  if (warm && (warm.provider === "openai" || warm.authority !== tokenAuthority)) return mintLiveToken();
  const authority = tokenAuthority;
  const served = await servedDictationProvider();
  if (authority !== tokenAuthority) return mintLiveToken();
  if (warm) return served === warm.provider ? warm : mintLiveToken();
  /* A remembered "no live mode" holds only while the server still serves no live provider. */
  return served === "elevenlabs" || served === "soniox" || served === "openai" || served === undefined ? mintLiveToken() : null;
};

interface LiveSession {
  ws: WebSocket;
  ctx: AudioContext;
  processor: ScriptProcessorNode;
  stream: MediaStream;
  /* ElevenLabs audio frames captured while its socket opens. The bounded
     capture, connection and drain of Soniox and OpenAI are owned by
     DictationSession. */
  preOpenQueue: Array<{ frame: string; samples: number }>;
  partial: string;
  trace: DictationTrace;
  connectTimer: number | null;
  connectBegan: number;
}

export interface UseDictationOptions {
  /** A temporary error lasts until the saved recording has its own notice. */
  onError: (message: string, until?: Promise<boolean>) => void;
  /** Receives a transcript no stop() call was waiting for. The cap auto-stop
      fires with no pending resolver; without this handler that recording's
      text would be silently dropped. Composers return the insertion offset
      so a retry can verify the exact span it owns. */
  onUnclaimedText: (text: string) => number | void;
  /** Realtime mode delivers each finished segment here the moment it arrives
      (an ElevenLabs VAD commit, a Soniox endpoint, an OpenAI turn ended by a
      pause) — the composer appends it
      to the draft right away, so stop() only ever returns the short
      uncommitted tail. */
  onLiveCommit: (segment: string, language?: TranscriptionLanguage) => void;
  /** Where this control's recordings are kept for a retry: the composer's draft key. Without
      one nothing is stored, and a failed transcription says its audio was not saved. */
  scope?: string;
  /** Register a kept partial for review. Empty text releases it. */
  onPendingText?: (id: string, shown: string, shownStart?: number) => void;
  /** Check already inserted partials against the draft restored at mount. */
  onStoredRead?: (rows: StoredRecordingMeta[]) => void;
  /** A retried transcription of stored audio. `shown` is the text the failure kept in the field
      for that audio; the composer replaces it with `text` where it still stands, else appends. */
  onRecoveredText?: (text: string, shown: string, id: string) => void;
}

/** A recording whose audio is kept in this browser because no transcription of it succeeded. */
export interface StoredDictation {
  id: string;
  /** What is kept and what is not, in the operator's language. */
  message: string;
}

export interface UseDictationResult {
  phase: DictationPhase;
  elapsed: number;
  /** The recording cap in seconds; the view derives the countdown from it. */
  maxSeconds: number;
  /** Seconds left before the auto-stop (`maxSeconds - elapsed`, never negative). */
  remaining: number;
  /** True while recording continues through a lost connection that is being
      re-established; the audio is kept and resent, so nothing is stopped. */
  reconnecting: boolean;
  recognizing?: boolean;
  /** True once a long outage filled the memory buffer: recording continues into
      this browser's storage, and its text is transcribed after Stop. */
  offline: boolean;
  /** The newest recording of this scope still waiting for a transcription, or null. */
  stored: StoredDictation | null;
  /** True while a stored recording is being transcribed again. */
  retrying: boolean;
  /** Transcribes the stored recording again; its text enters the field on success. */
  retryStored: () => Promise<void>;
  /** Deletes the stored recording without transcribing it. */
  dismissStored: () => void;
  /** True once the cap fired the stop, held briefly so the "stopped" chip and
      chime are unmistakable; self-clears. A manual stop or discard never sets
      it, so the capped state and a user stop stay visually distinct. */
  capStopped: boolean;
  /** Screen-reader announcement for the near-cap warning and the cap stop,
      surfaced through a `role="status"` region by the mic view. Empty when
      there is nothing to announce. */
  srMessage: string;
  /** The in-flight partial of the current segment while a realtime session
      records; committed segments have already left through onLiveCommit.
      Empty in batch mode. Composers overlay it on the draft so speech shows
      up in the input as it is spoken. */
  liveText: string;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  start: () => Promise<void>;
  /**
   * Stops recording and resolves the remaining recognized text. Confirmed
   * live segments already entered the draft through onLiveCommit. Soniox and
   * OpenAI drain their final words under a deadline. An incomplete result returns null
   * and reports an error, so voice send keeps the draft for review.
   */
  stop: (intent?: "send") => Promise<string | null>;
  discard: () => void;
}

/**
 * Recording + transcription state machine shared by every dictation control.
 * Two paths behind one interface:
 *  - realtime: raw PCM streams to ElevenLabs Scribe, Soniox or OpenAI over
 *    WebSocket and the transcript arrives live via `liveText` (picked when
 *    /api/transcribe/token hands out a session token, i.e. one of those
 *    backends is selected — the answer names the provider). Soniox and OpenAI
 *    also receive the audio captured before their token arrived;
 *  - batch: bounded microphone PCM (WAV) posted to /api/transcribe on stop —
 *    the fallback whenever no token is available.
 * Lifted out of MicButton so a composer can orchestrate its own send button
 * around the same recording (see ConversationComposer's stop-and-send).
 */
export function useDictation({ onError, onUnclaimedText, onLiveCommit, scope, onRecoveredText, onPendingText, onStoredRead }: UseDictationOptions): UseDictationResult {
  const { t, locale } = useLocale();
  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [liveText, setLiveText] = useState("");
  const [capStopped, setCapStopped] = useState(false);
  const [srMessage, setSrMessage] = useState("");
  const [recognizing, setRecognizing] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [offline, setOffline] = useState(false);
  const [storedList, setStoredList] = useState<Array<StoredDictation & { scope?: string }>>([]);
  const stored = storedList.find(item => item.scope === scope);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  /* The recording whose audio this hook keeps in the store, until its end decides keep or delete. */
  const recordingRef = useRef<string | null>(null);
  /* The unconfirmed words on screen since the last commit. A reconnect or a recovery
     can blank the provider's own overlay; the words stay shown, and a failure keeps
     them in the field. `holdRef` keeps the longer text through a reconnect until the
     new connection has recognised at least as much again. */
  const shownRef = useRef("");
  const holdRef = useRef<string | null>(null);
  const callbacksRef = useRef({ onError, onUnclaimedText, onRecoveredText, onPendingText, onStoredRead, scope });
  useEffect(() => { callbacksRef.current = { onError, onUnclaimedText, onRecoveredText, onPendingText, onStoredRead, scope }; });
  /* The interval owns elapsed through this ref rather than a functional
     setState updater: the cap chimes and stop must fire exactly once, and a
     reducer body can be re-invoked (StrictMode) which would double them. */
  const elapsedRef = useRef(0);
  const capHoldRef = useRef<number | null>(null);
  const liveRef = useRef<LiveSession | null>(null);
  const captureRef = useRef<DictationSession | null>(null);
  const traceRef = useRef<DictationTrace | null>(null);
  const stopWaitersRef = useRef<Array<{ resolve: (text: string | null) => void; intent?: "send" }>>([]);
  const discardRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const meterRef = useRef<{ ctx: AudioContext; raf: number } | null>(null);
  const pendingRef = useRef<((text: string | null) => void) | null>(null);
  const releaseAudio = useRef<(() => void) | null>(null);
  const startingRef = useRef(false);
  const startGenerationRef = useRef(0);
  const mountedRef = useRef(true);

  const finishTrace = (outcome: DictationTrace["outcome"] = "complete") => {
    const trace = traceRef.current;
    if (!trace || trace.endedAt !== null) return;
    trace.stoppedAt ??= Date.now(); trace.endedAt = Date.now(); trace.outcome = outcome;
    publishDictationTrace(trace);
  };

  /* What a failed transcription keeps and what it does not, said exactly. */
  const batchReason = (failure: BatchFailure, retry = false) => typeof failure === "number"
    ? t(retry ? "dictation.retryFailed" : "dictation.batchFailed", { status: failure })
    : t(`dictation.batch.${failure}`);
  const lostMessage = (seconds: number, shown: boolean, saved: boolean, failure?: BatchFailure) => [
    ...(failure === undefined ? [] : [batchReason(failure)]),
    t("dictation.notRecognized", { seconds: Math.max(1, Math.round(seconds)) }),
    t(shown ? "dictation.shownKept" : "dictation.nothingShown"),
    t(saved ? "dictation.audioSaved" : "dictation.audioNotSaved"),
  ].join(" ");

  const stopStream = (stream: MediaStream | null) => {
    stream?.getTracks().forEach((track) => track.stop());
  };

  const stopTimer = () => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const clearCapHold = () => {
    if (capHoldRef.current !== null) {
      clearTimeout(capHoldRef.current);
      capHoldRef.current = null;
    }
  };

  /* Marks the cap-fired stop and holds the "stopped" chip briefly. Only the
     timer's cap branch calls this — stop()/discard() leave it untouched, so a
     manual stop never shows the capped state or plays the stop chime. */
  const flagCapStopped = () => {
    clearCapHold();
    setCapStopped(true);
    setSrMessage(t("dictation.capStopped", { minutes: MAX_SECONDS / 60 }));
    chime("dictStop", 0);
    capHoldRef.current = window.setTimeout(() => {
      capHoldRef.current = null;
      if (mountedRef.current) setCapStopped(false);
    }, CAP_HOLD_MS);
  };

  const stopMeter = () => {
    const meter = meterRef.current;
    meterRef.current = null;
    if (meter) {
      cancelAnimationFrame(meter.raf);
      void meter.ctx.close().catch(() => undefined);
    }
  };

  /* Live input-level bars during recording. Dictation works without them, so
     an AudioContext failure only costs the visual. */
  const startMeter = (stream: MediaStream) => {
    let ctx: AudioContext;
    try {
      ctx = new AudioContext();
    } catch {
      return;
    }
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.7;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const bins = new Uint8Array(analyser.frequencyBinCount);
    const draw = () => {
      if (!meterRef.current) return;
      meterRef.current.raf = requestAnimationFrame(draw);
      analyser.getByteFrequencyData(bins);
      const canvas = canvasRef.current;
      if (canvas) drawMeter(canvas, bins);
    };
    meterRef.current = { ctx, raf: requestAnimationFrame(draw) };
  };

  const teardownLive = (stopTracks = true) => {
    const live = liveRef.current;
    liveRef.current = null;
    if (!live) return;
    if (live.connectTimer !== null) window.clearTimeout(live.connectTimer);
    live.processor.onaudioprocess = null;
    try {
      live.processor.disconnect();
    } catch {
      /* already disconnected */
    }
    try {
      live.ws.close();
    } catch {
      /* already closed */
    }
    if (stopTracks) {
      live.stream.getTracks().forEach((track) => track.stop());
      releaseAudio.current?.();
    }
    void live.ctx.close().catch(() => undefined);
  };

  /* Ends a live session and hands the uncommitted tail to whoever waits for
     it: the pending stop() resolver, or onUnclaimedText for the auto-stop.
     Committed segments are already in the draft via onLiveCommit. */
  const finishLive = (live: LiveSession, dropped = false) => {
    if (liveRef.current !== live) return;
    live.trace.closeReason = live.trace.closeReason === "none" ? "normal" : live.trace.closeReason;
    if (live.trace.connectOutcome === "pending") {
      live.trace.connectOutcome = "error"; live.trace.connectMs = Date.now() - live.connectBegan;
    }
    stopTimer();
    stopMeter();
    teardownLive();
    setLiveText("");
    setPhase("idle");
    const resolvePending = pendingRef.current;
    pendingRef.current = null;
    if (discardRef.current) {
      resolvePending?.(null);
      return;
    }
    const tail = live.partial.trim();
    if (tail) live.trace.commits++;
    finishTrace(dropped ? "incomplete" : "complete");
    if (resolvePending && !dropped) resolvePending(tail);
    else { if (tail) onUnclaimedText(tail); resolvePending?.(null); }
  };

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      stopTimer();
      stopMeter();
      clearCapHold();
      discardRef.current = true;
      teardownLive();
      /* An unmount is not the operator's discard: the recording's audio and shown
         words wait for the next composer of this scope. */
      const kept = recordingRef.current;
      recordingRef.current = null;
      if (kept && captureRef.current) void dictationAudioStore()?.fail(kept, shownRef.current, "unclaimed");
      else if (kept) void dictationAudioStore()?.remove(kept);
      captureRef.current?.discard();
      captureRef.current = null;
      releaseAudio.current?.();
      finishTrace("discarded");

    };
  }, []);

  /* Recordings of this scope left by a failed transcription, a closed page or an
     unmounted composer. One left mid-recording gets its shown words back in the field. */
  const readStored = async (): Promise<Array<StoredRecordingMeta & { adopted: boolean }>> => {
    const store = scope === undefined ? null : dictationAudioStore();
    if (!store) return [];
    try {
      await store.prune(scope!);
      return await store.pending(scope!);
    } catch { return []; /* Storage unavailable: nothing to offer. */ }
  };
  const showStored = (rows: Array<StoredRecordingMeta & { adopted: boolean }>) => {
    if (!mountedRef.current) return;
    callbacksRef.current.onStoredRead?.(rows.filter(row => !row.adopted && row.shownText.trim()));
    const notices = rows.map(row => {
      const shown = Boolean(row.shownText.trim());
      if (row.adopted && shown) {
        const at = callbacksRef.current.onUnclaimedText(row.shownText);
        callbacksRef.current.onPendingText?.(row.id, row.shownText, at ?? undefined);
      }
      return { id: row.id, scope, message: lostMessage((row.end - row.base) / row.sampleRate, shown, true) };
    });
    notices.reverse();
    // The initial read can finish after a new failure. Keep that failure first.
    setStoredList(previous => {
      const current = previous.filter(item => item.scope === scope);
      return [...current, ...notices.filter(row => !current.some(item => item.id === row.id))];
    });
  };
  useEffect(() => {
    let current = true;
    void readStored().then(rows => { if (current) showStored(rows); });
    return () => { current = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  const forgetNotice = (id: string) => {
    callbacksRef.current.onPendingText?.(id, "");
    setStoredList(list => list.filter(item => item.id !== id));
  };

  const retry = async (notice: StoredDictation | undefined, sendRefused = false) => {
    const store = dictationAudioStore();
    if (!notice || !store || retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    try {
      const loaded = await store.load(notice.id).catch(() => undefined);
      if (!mountedRef.current || callbacksRef.current.scope !== scope) return;
      if (loaded === undefined) {
        setStoredList(list => list.map(item => item.id === notice.id ? { ...item, message: t("dictation.readFailed") } : item));
        return;
      }
      if (!loaded) {
        forgetNotice(notice.id);
        if (sendRefused) callbacksRef.current.onError(t("dictation.failed"));
        return;
      }
      const text = await transcribeStoredAudio(loaded.pcm, loaded.meta.sampleRate, loaded.meta.language);
      if (!mountedRef.current || callbacksRef.current.scope !== scope) return;
      if (typeof text !== "string") {
        const failed = { ...notice, scope, message: `${batchReason(text.failure, true)} ${t("dictation.audioSaved")}` };
        setStoredList(list => list.map(item => item.id === notice.id ? failed : item));
        return;
      }
      const recovered = callbacksRef.current.onRecoveredText;
      if (recovered) recovered(text, loaded.meta.shownText, notice.id);
      else callbacksRef.current.onUnclaimedText(text);
      forgetNotice(notice.id);
      // Inserting the recovered words clears the status. Explain the refused Send afterwards.
      if (sendRefused) callbacksRef.current.onError(t("dictation.recoveredUnsent"));
      await store.remove(notice.id);
    } finally {
      retryingRef.current = false;
      if (mountedRef.current) setRetrying(false);
    }
  };

  const retryStored = () => retry(stored);

  const dismissStored = () => {
    const notice = stored;
    if (!notice || retryingRef.current) return;
    forgetNotice(notice.id);
    void dictationAudioStore()?.remove(notice.id);
  };

  const startElevenLabsLive = (stream: MediaStream, token: string, trace: DictationTrace): boolean => {
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: LIVE_SAMPLE_RATE });
    } catch {
      return false;
    }
    const params = new URLSearchParams({
      model_id: "scribe_v2_realtime",
      token,
      audio_format: `pcm_${LIVE_SAMPLE_RATE}`,
      commit_strategy: "vad",
      language_code: transcriptionLanguage(locale),
      vad_silence_threshold_secs: LIVE_VAD_SILENCE_SECS,
    });
    for (const language of TRANSCRIPTION_LANGUAGES) {
      if (language !== transcriptionLanguage(locale)) params.append("secondary_languages", language);
    }
    const began = Date.now();
    trace.connectOutcome = "pending"; trace.sampleRate = ctx.sampleRate;
    let ws: WebSocket;
    try { ws = new WebSocket(`${LIVE_WS_URL}?${params.toString()}`); }
    catch {
      trace.connectOutcome = "error"; trace.connectMs = Date.now() - began;
      void ctx.close().catch(() => undefined); publishDictationTrace(trace); return false;
    }
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const live: LiveSession = { ws, ctx, processor, stream, preOpenQueue: [], partial: "", trace, connectTimer: null, connectBegan: began };
    live.connectTimer = window.setTimeout(() => {
      if (liveRef.current !== live) return;
      trace.connectOutcome = "deadline"; trace.connectMs = Date.now() - began;
      onError(t("dictation.connectionLost")); finishLive(live, true);
    }, LIVE_CONNECT_MS);
    liveRef.current = live;

    const source = ctx.createMediaStreamSource(stream);
    processor.onaudioprocess = (event) => {
      if (liveRef.current !== live) return;
      const open = ws.readyState === WebSocket.OPEN;
      if (!open && ws.readyState !== WebSocket.CONNECTING) return;
      const input = event.inputBuffer.getChannelData(0);
      trace.capturedSamples += input.length;
      const frame = JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: float32ToBase64Pcm16(input),
      });
      try {
        if (open) { ws.send(frame); trace.sentSamples += input.length; }
        else {
          if (trace.bufferedSamples + input.length > DICTATION_BUFFER_SAMPLES) {
            onError(t("dictation.bufferLimit")); finishLive(live, true); return;
          }
          live.preOpenQueue.push({ frame, samples: input.length });
          trace.bufferedSamples += input.length;
          trace.peakBufferedSamples = Math.max(trace.peakBufferedSamples, trace.bufferedSamples);
        }
      } catch { trace.closeReason = "error"; onError(t("dictation.connectionLost")); finishLive(live, true); }
    };
    source.connect(processor);
    processor.connect(ctx.destination);

    ws.addEventListener("open", () => {
      if (liveRef.current !== live) return;
      if (live.connectTimer !== null) window.clearTimeout(live.connectTimer);
      live.connectTimer = null;
      trace.connectOutcome = "ok"; trace.connectMs = Date.now() - began;
      try {
        for (const chunk of live.preOpenQueue) {
          ws.send(chunk.frame); trace.sentSamples += chunk.samples; trace.bufferedSamples -= chunk.samples;
        }
        live.preOpenQueue = [];
      } catch { trace.closeReason = "error"; onError(t("dictation.connectionLost")); finishLive(live, true); }
      publishDictationTrace(trace);
    });

    ws.addEventListener("message", (event) => {
      if (liveRef.current !== live) return;
      try {
        const msg = JSON.parse(event.data as string) as { message_type: string; text?: string; error?: string; language_code?: string };
        if (msg.message_type === "partial_transcript") {
          live.partial = msg.text ?? "";
        } else if (
          (msg.message_type === "committed_transcript" || msg.message_type === "committed_transcript_with_timestamps") &&
          msg.text
        ) {
          /* Straight into the draft, mid-recording. */
          live.partial = "";
          trace.finalSegments++; trace.commits++;
          publishDictationTrace(trace);
          onLiveCommit(msg.text, transcriptionResult(msg.text, [msg.language_code], locale).language ?? transcriptionLanguage(locale));
        } else if (
          msg.message_type === "auth_error" ||
          msg.message_type === "error" ||
          msg.message_type === "invalid_request" ||
          msg.message_type === "quota_exceeded"
        ) {
          trace.closeReason = "error";
          onError(t("dictation.liveError"));
          finishLive(live, true);
          return;
        }
        setLiveText(live.partial);
      } catch {
        /* non-JSON frame — ignore */
      }
    });

    ws.addEventListener("error", () => {
      if (liveRef.current !== live) return;
      trace.closeReason = "error";
      if (trace.connectOutcome === "pending") { trace.connectOutcome = "error"; trace.connectMs = Date.now() - began; }
      onError(t("dictation.connectionLost")); finishLive(live, true);
    });
    ws.addEventListener("close", event => {
      trace.closeCode = event.code;
      if (trace.closeReason !== "error") trace.closeReason = event.code === 1000 ? "normal" : "abnormal";
      if (trace.connectOutcome === "pending") { trace.connectOutcome = "error"; trace.connectMs = Date.now() - began; }
      publishDictationTrace(trace);
      if (liveRef.current !== live) return;
      /* Unexpected drop mid-recording: keep what was already transcribed. */
      if (liveRef.current === live && !pendingRef.current) {
        onError(t("dictation.connectionLost"));
        finishLive(live, true);
      }
    });

    return true;
  };

  const start = async () => {
    /* getUserMedia can hang on a permission prompt; a second tap during that
       wait would spin up a second recorder over the first and leak its stream. */
    if (startingRef.current || liveRef.current || captureRef.current) return;
    startingRef.current = true;
    const generation = ++startGenerationRef.current;
    const release = holdAudioSession("play-and-record");
    releaseAudio.current = release;
    setPhase("starting");
    discardRef.current = false;
    let stream: MediaStream | null = null;
    let streamOwned = true;
    let prepared: ReturnType<typeof prepareDictationInput> | null = null;
    try {
      const trace = newDictationTrace();
      traceRef.current = trace;
      publishDictationTrace(trace);
      const tokenBegan = Date.now();
      let tokenTimer: number | undefined;
      const tokenPending = Promise.race([
        takeLiveToken(),
        new Promise<null>(resolve => { tokenTimer = window.setTimeout(() => { trace.tokenOutcome = "deadline"; resolve(null); }, DICTATION_TOKEN_MS); }),
      ]).then(token => {
        if (tokenTimer !== undefined) window.clearTimeout(tokenTimer);
        trace.tokenMs = Date.now() - tokenBegan;
        if (token === "deadline") trace.tokenOutcome = "deadline";
        else if (trace.tokenOutcome !== "deadline") trace.tokenOutcome = token ? "ok" : "unavailable";
        publishDictationTrace(trace);
        return token === "deadline" ? null : token;
      });
      prepared = prepareDictationInput();
      const worklet = await prepared.ready;
      if (!mountedRef.current || discardRef.current || generation !== startGenerationRef.current) return;
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      rememberMicGrant();
      if (!mountedRef.current || discardRef.current || generation !== startGenerationRef.current) return;
      setLiveText("");
      shownRef.current = ""; holdRef.current = null;
      const store = scope === undefined ? null : dictationAudioStore();
      const recording = trace.id;
      if (store) {
        recordingRef.current = recording;
        void store.begin({ id: recording, scope: scope!, sampleRate: prepared.ctx.sampleRate, language: transcriptionLanguage(locale), startedAt: trace.startedAt });
      }
      const capture = new DictationSession(stream, trace, {
        language: transcriptionLanguage(locale),
        hasPartial: () => Boolean(shownRef.current.trim()),
        partial: text => {
          let shown = text;
          const hold = holdRef.current;
          if (hold !== null && text.length < hold.length) shown = hold;
          else if (text) { holdRef.current = null; }
          else shown = shownRef.current;
          shownRef.current = shown;
          if (store) store.shown(recording, shown);
          if (mountedRef.current) setLiveText(shown);
        },
        commit: (text, language) => {
          shownRef.current = ""; holdRef.current = null;
          if (store) store.shown(recording, "");
          if (mountedRef.current && !discardRef.current) onLiveCommit(text, language);
        },
        audio: store ? (chunk, start) => store.append(recording, chunk, start) : undefined,
        confirmed: store ? through => store.confirm(recording, through) : undefined,
        durable: () => Boolean(store && !store.broken),
        offline: active => {
          if (!mountedRef.current || captureRef.current !== capture) return;
          setOffline(active);
          if (active) setSrMessage(t("dictation.offline"));
        },
        inputStopped: release,
        busy: () => { stopTimer(); stopMeter(); if (mountedRef.current) setPhase("busy"); },
        recognizing: active => {
          if (!mountedRef.current || captureRef.current !== capture) return;
          setRecognizing(active);
          const notice = t("mic.recognizing");
          setSrMessage(previous => active ? notice : previous === notice ? "" : previous);
        },
        reconnecting: active => {
          if (!mountedRef.current || captureRef.current !== capture) return;
          if (active && shownRef.current) holdRef.current = shownRef.current;
          setReconnecting(active);
          const notice = t("dictation.reconnecting");
          setSrMessage(previous => active ? notice : previous === notice ? "" : previous);
        },
        /* Every reconnect spends a fresh single-use token, minted under the current key for the same provider. */
        token: async (provider: DictationLiveProvider) => {
          const minted = await mintLiveToken();
          return minted && minted !== "deadline" && minted.provider === provider && minted.authority === tokenAuthority ? minted.token : null;
        },
        done: (text, issue, unrecognized = 0, failure) => {
          if (captureRef.current !== capture) return;
          captureRef.current = null;
          if (startGenerationRef.current === generation) startingRef.current = false;
          stopTimer(); stopMeter();
          const waiters = stopWaitersRef.current.splice(0);
          const shown = shownRef.current.trim();
          shownRef.current = ""; holdRef.current = null;
          if (mountedRef.current) { setLiveText(""); setPhase("idle"); setReconnecting(false); setRecognizing(false); setOffline(false); }
          /* Only this hook's own end decides about the stored copy; an unmount already kept it. */
          const owned = store !== null && recordingRef.current === recording;
          if (owned) recordingRef.current = null;
          if (discardRef.current || !mountedRef.current) {
            if (owned && discardRef.current && mountedRef.current) void store.remove(recording);
            waiters.forEach(({ resolve }) => resolve(null));
            return;
          }
          if (text !== null) {
            if (owned) void store.remove(recording);
            if (issue === "buffer") {
              if (text) onUnclaimedText(text);
              onError(t("dictation.bufferLimit"));
              waiters.forEach(({ resolve }) => resolve(null));
            } else if (waiters.length) waiters.forEach(({ resolve }, index) => resolve(index === 0 ? text : null));
            else if (text) onUnclaimedText(text);
            return;
          }
          /* No transcription for the retained audio: the words already on screen stay in
             the field, the audio stays in this browser for a retry, and the notice says so. */
          const shownStart = shown ? onUnclaimedText(shown) ?? undefined : undefined;
          if (shown) onPendingText?.(recording, shown, shownStart);
          const sendRefused = waiters.some(waiter => waiter.intent === "send");
          waiters.forEach(({ resolve }) => resolve(null));
          if (!owned || !unrecognized) {
            if (owned) void store.remove(recording);
            onError(lostMessage(unrecognized, Boolean(shown), false, failure));
            return;
          }
          const saving = store.fail(recording, shown, "failed", shownStart);
          // A slow store must not delay the explanation or claim the audio is already safe.
          onError(failure === undefined ? t("dictation.failed") : batchReason(failure), saving);
          void saving.then(saved => {
            if (!mountedRef.current || callbacksRef.current.scope !== scope) return;
            if (!saved) { void store.remove(recording); callbacksRef.current.onError(lostMessage(unrecognized, Boolean(shown), false, failure)); return; }
            // The write receipt is enough to offer this recording, even if a list read would fail.
            const notice = { id: recording, scope, message: lostMessage(unrecognized, Boolean(shown), true, failure) };
            setStoredList(list => [notice, ...list.filter(item => item.id !== recording)]);
            if (issue === "stored") void retry(notice, sendRefused);
          });
        },
      }, prepared.ctx, worklet);
      prepared = null;
      captureRef.current = capture;
      streamOwned = false;
      startMeter(stream);
      /* A fresh recording clears any lingering cap-stopped chip / SR text from
         a previous run so the new session starts clean. */
      clearCapHold();
      setCapStopped(false);
      setSrMessage("");
      setReconnecting(false);
      setRecognizing(false);
      setOffline(false);
      elapsedRef.current = 0;
      setElapsed(0);
      setPhase("rec");
      const recordingBegan = performance.now();
      timerRef.current = window.setInterval(() => {
        const prev = elapsedRef.current;
        const next = Math.min(MAX_SECONDS, Math.floor((performance.now() - recordingBegan) / 1000));
        elapsedRef.current = next;
        setElapsed(next);
        const cues = dictationCues(prev, next, MAX_SECONDS);
        /* Near-cap warning: announce once, then the two pings once. */
        if (cues.warn) setSrMessage(t("dictation.capWarn"));
        if (cues.ping) chime("dictWarn", 0);
        if (cues.capped) {
          flagCapStopped();
          /* The transcript is preserved and reviewed, never auto-sent: the
             stop resolves through onUnclaimedText (no pending stop() waits). */
          if (liveRef.current) finishLive(liveRef.current);
          else captureRef.current?.stop();
        }
      }, 1_000);
      const token = await tokenPending;
      if (!mountedRef.current || discardRef.current || captureRef.current !== capture || !capture.active) return;
      // Soniox and OpenAI receive everything captured since the press, then the live audio.
      if (token?.authority === tokenAuthority && (token.provider === "soniox" || token.provider === "openai")) capture.connect(token.token, token.provider);
      else if (token?.authority === tokenAuthority) {
        // The ElevenLabs transport cannot replay the early PCM capture. Keep its
        // one owner and use the existing batch route if any audio already arrived.
        if (trace.capturedSamples) { capture.useBatch(); return; }
        trace.provider = token.provider; trace.path = "live";
        const started = startElevenLabsLive(stream, token.token, trace);
        if (started && capture.release()) {
          captureRef.current = null;
          // ElevenLabs captures on its own socket from here; nothing of this session is kept.
          if (store && recordingRef.current === recording) { recordingRef.current = null; void store.remove(recording); }
        }
        else { teardownLive(false); setLiveText(""); capture.useBatch(); }
      } else capture.useBatch();
    } catch {
      if (captureRef.current) { captureRef.current.discard(); captureRef.current = null; }
      const begun = recordingRef.current;
      if (begun) { recordingRef.current = null; void dictationAudioStore()?.remove(begun); }
      finishTrace(stream ? "incomplete" : "no-microphone");
      if (mountedRef.current) onError(stream ? t("dictation.unsupported") : t("dictation.noMic"));
    } finally {
      if (prepared) void prepared.ctx.close().catch(() => undefined);
      if (streamOwned) {
        stopStream(stream);
        release();
      }
      // An earlier token waiter cannot unlock or reset a newer microphone press.
      if (startGenerationRef.current === generation) {
        startingRef.current = false;
        if (mountedRef.current) setPhase((prev) => (prev === "starting" ? "idle" : prev));
      }
    }
  };

  const stop = (intent?: "send"): Promise<string | null> => {
    return new Promise((resolve) => {
      const trace = traceRef.current;
      if (trace && trace.stoppedAt === null) { trace.stoppedAt = Date.now(); publishDictationTrace(trace); }
      const capture = captureRef.current;
      if (capture) {
        stopWaitersRef.current.push({ resolve, intent });
        capture.stop();
        return;
      }
      const live = liveRef.current;
      if (live) {
        /* Instant: the current partial IS the tail — no waiting for the
           server to confirm it. finishLive resolves synchronously. */
        pendingRef.current = resolve;
        finishLive(live);
        return;
      }
      if (intent === "send") onError(t("dictation.failed"));
      resolve(null);
    });
  };

  const discard = () => {
    discardRef.current = true;
    shownRef.current = ""; holdRef.current = null;
    captureRef.current?.discard();
    releaseAudio.current?.();
    finishTrace("discarded");
    if (liveRef.current) finishLive(liveRef.current);
  };

  return {
    phase,
    elapsed,
    maxSeconds: MAX_SECONDS,
    remaining: remainingSeconds(elapsed, MAX_SECONDS),
    reconnecting,
    recognizing,
    offline,
    stored: stored ?? null,
    retrying,
    retryStored,
    dismissStored,
    capStopped,
    srMessage,
    liveText,
    canvasRef,
    start,
    stop,
    discard,
  };
}
