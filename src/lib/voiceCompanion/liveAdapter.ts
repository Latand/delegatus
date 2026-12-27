"use client";

import { holdAudioSession } from "@/lib/audio/session";
import { setVoiceConnected, setVoiceSpeaking } from "@/lib/audio/app";
import { BROWSER_DROP_CAUSES, type CompanionCommand, type CompanionEvent, type CompanionUsage, type ConnectionEpisode, type DropCause, type Payload, type ResumableCall, type ResumeCursor, type VoiceCompanionAdapter } from "./contract";
import { createBrowserCues, type CompanionCues } from "./cues";
import { clientTimeZone } from "@/lib/i18n";
import type { SessionTranscriptRecord } from "./transcriptRecord";
import type { RetainedCall } from "./callHistoryTypes";
import { BrowserCompanionMedia, type CompanionMedia, type MediaCallbacks } from "./media";

interface AdapterOptions {
  fetch?: typeof fetch;
  media?(callbacks: MediaCallbacks): CompanionMedia;
  pollMs?: number;
  /** The clock playback pauses are measured on. */
  now?(): number;
  /** The sounds that mark a connect and a disconnect; the browser's own unless a test replaces them. */
  cues?: CompanionCues;
  /** The call's claim on the tab's audio (the voice lease and who is audible); the app's own unless a test replaces it. */
  audio?: CallAudio;
}
/**
 * What a connected call tells the tab's shared audio: that it holds the voice
 * (event sounds play 6 dB down and the quiet ones stop), and who is audible
 * right now (event sounds wait for them and 300 ms after).
 */
export interface CallAudio {
  connected(on: boolean): void;
  speaking(speaker: "operator" | "agent" | null): void;
}
function appCallAudio(owner: object): CallAudio {
  return { connected: on => setVoiceConnected(owner, on), speaking: speaker => setVoiceSpeaking(owner, speaker) };
}
type StartOptions = Parameters<VoiceCompanionAdapter["start"]>[0];
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const aborted = () => { reject(new Error("PROVIDER_ERROR")); };
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
    if (signal.aborted) aborted();
    else signal.addEventListener("abort", aborted, { once: true });
  });
}
type StopReason = Extract<Payload, { type: "playback.stopped" }>["reason"];
/** How long after the last growth of the operator's line, seen on the poll, they still count as speaking. */
const OPERATOR_QUIET_MS = 1_500;
const UNBOUND_TRANSCRIPT_GRACE_MS = 1_500;
/** A pause in played audio shorter than the transcript's display pause continues the same line. */
export const CONTINUE_MS = 1_500;
const ICE_GRACE_MS = 5_000;
const POLL_TIMEOUT_MS = 10_000;
type RecoveryDiagnostic = Extract<CompanionCommand, { type: "episode" | "poll-recovered" }>;
interface PendingCut {
  id: string;
  cursor: ResumeCursor;
  responseId: string;
  unbound?: number;
  uncertainPlayed?: number;
  interrupted: boolean;
  released: boolean;
  ready: boolean;
  sent: boolean;
  operatorReconcile: boolean;
  operatorPollAfter?: number;
}

/** Typed adapter consumed by useVoiceCompanion. Server events own transcripts,
 * proposals, receipt/reply correlation and usage. Local events own played RMS.
 * No provider key, provider tool invocation or usage submission enters here.
 *
 * Played audio and the companion's lines arrive separately, in either order:
 * audio is heard at once, its words come with the next poll. A stretch of audio
 * plays the oldest line nothing has played yet, or carries on the line it
 * paused in; with no such line it waits, mouth moving, and takes the next line
 * that arrives, even after it stopped. Stretches waiting for words take them
 * oldest first. An explicit interrupt cuts it, and lines already
 * shown that never played stay unplayed. */
export class OfficialVoiceCompanionAdapter implements VoiceCompanionAdapter {
  readonly mode = "official-realtime";
  private listeners = new Set<(event: CompanionEvent) => void>();
  private media: CompanionMedia | null = null;
  private sessionId: string | null = null;
  private observedId: string | null = null;
  private pendingDeliveries = new Set<string>();
  private requestId: string | null = null;
  private project: string | null = null;
  private syncedProject: string | null | undefined;
  private contextSync: Promise<void> | null = null;
  /** A dispatched context can have reached the server even when its reply is lost. */
  private contextUncertain = false;
  private muted = false;
  /** Local mute survives a gap with no provider session; input stays paused until its replacement is ready. */
  private recovering = false;
  /** A browser close can be lost. The next resume start carries its validated diagnostic until the server commits it. */
  private pendingDrop: ({ sessionId: string } & { cause: typeof BROWSER_DROP_CAUSES[number]; episode?: ConnectionEpisode }) | null = null;
  private cursor = 0;
  private resumeCut: { sessionId: string; cursor: ResumeCursor } | null = null;
  private durations = new Map<string, { ms: number; final: boolean }>();
  private operatorOpen: string | undefined;
  /** The poll shows the operator mid-sentence: the last growth of their line is recent. Never outlives the quiet bound. */
  private operatorHeard: string | null = null;
  private operatorQuiet: ReturnType<typeof setTimeout> | null = null;
  private peerConnected = false;
  private hearReady = true;
  private peerReady: (() => void) | null = null;
  private seq = 0;
  private born = 0;
  private epoch = 0;
  private localSession = "";
  /** Companion lines in arrival order, and those audio has played or skipped. */
  private outputs: string[] = [];
  private claimed = new Set<string>();
  /** `bound` is false while the audio waits for its line's words. */
  private playing: { responseId: string; itemId: string; bound: boolean; offsetMs: number; playedMs: number } | null = null;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private pausedAt: number | null = null;
  private lastPlayed: { responseId: string; itemId: string; bound: boolean; endedAt: number; playedMs: number } | null = null;
  /** Audio that ended before its words arrived, oldest first. */
  private unbound: Array<{ responseId: string; playedMs: number; reason: StopReason }> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closing: Promise<void> | null = null;
  private starting: Promise<void> | null = null;
  private releaseStarting: (() => void) | null = null;
  private poll: Promise<void> | null = null;
  private pollAbort: AbortController | null = null;
  private pollEpoch = -1;
  private pollSequence = 0;
  private pollOutage: { since: number; failures: number } | null = null;
  private pollNotice: ReturnType<typeof setTimeout> | null = null;
  private iceNotice: ReturnType<typeof setTimeout> | null = null;
  private iceGrace: ReturnType<typeof setTimeout> | null = null;
  private unsteady = false;
  private cut: PendingCut | null = null;
  private pendingCutReceipt: { sessionId: string; command: Extract<CompanionCommand, { type: "cut" }> } | null = null;
  private uncertainPlayback: { cut: PendingCut; playedMs: number; correction?: Extract<CompanionCommand, { type: "cut" }> } | null = null;
  private unboundCutTimer: ReturnType<typeof setTimeout> | null = null;
  private diagnostics: RecoveryDiagnostic[] = [];
  private recoveryWork: Promise<void> | null = null;
  private readonly cues: CompanionCues;
  private readonly callAudio: CallAudio;
  /** The output analyser hears the voice right now. */
  private outputAudible = false;
  /** What the shared audio was last told, so each change is told once. */
  private reported: "operator" | "agent" | null = null;
  /** Set by the connect cue, so a session that never connected has no disconnect to mark, and each end sounds once. */
  private connected = false;
  private episode: { at: number; speaking: ConnectionEpisode["speaking"] } | null = null;
  private inputSpeaking = false;
  private buffering: CompanionEvent[] | null = null;
  private attemptError: Error | null = null;
  private attemptCause?: DropCause;
  private resuming = false;
  constructor(private readonly options: AdapterOptions = {}) { this.cues = options.cues ?? createBrowserCues(); this.callAudio = options.audio ?? appCallAudio(this); }
  subscribe(emit: (event: CompanionEvent) => void): () => void { this.listeners.add(emit); return () => { this.listeners.delete(emit); }; }
  private emit(payload: Payload, original?: CompanionEvent): void {
    const event = { ...payload, version: 1 as const, sessionId: original?.sessionId ?? this.sessionId ?? this.observedId ?? this.localSession, generation: 1,
      eventId: original?.eventId ?? crypto.randomUUID(), seq: ++this.seq, atMs: Math.max(0, performance.now() - this.born) } as CompanionEvent;
    if (this.buffering) this.buffering.push(event);
    else for (const listener of this.listeners) listener(event);
  }
  private async request(body?: unknown, query = "", signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await abortable((this.options.fetch ?? fetch)(`/api/voice-companion/session${query}`, {
      cache: "no-store", signal: signal ?? AbortSignal.timeout(40_000),
      ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }), signal);
    const result = await abortable(response.json(), signal);
    if (!response.ok) {
      const failure = new Error(typeof result?.code === "string" && /^[A-Z_]{1,40}$/.test(result.code) ? result.code : "COMPANION_UNAVAILABLE");
      /* A refused plan limit names when it resets. */
      if (Number.isSafeInteger(result?.resetsAt) && result.resetsAt > 0) Object.assign(failure, { resetsAt: result.resetsAt as number });
      throw failure;
    }
    return result;
  }
  start(options: StartOptions): Promise<void> {
    if (this.starting) return this.starting;
    /* Cover the Talk tap and negotiation until the connected lease takes over. */
    const release = holdAudioSession("play-and-record");
    this.project = options.project;
    const promise = this.begin(options);
    this.starting = promise;
    this.releaseStarting = release;
    return promise.finally(() => {
      release();
      if (this.starting === promise) { this.starting = null; this.releaseStarting = null; }
    });
  }
  private async begin(options: StartOptions): Promise<void> {
    this.cues.prepare();
    const preparingAt = this.clock();
    if (this.sessionId || (!options.resume && this.media)) await this.close();
    this.stopObserver();
    const cut = options.resume && this.resumeCut?.sessionId === options.resume ? this.resumeCut.cursor : undefined;
    if (!options.resume) this.resumeCut = null;
    this.peerConnected = false; this.hearReady = !options.resume;
    this.contextSync = null; this.syncedProject = undefined; this.contextUncertain = false;
    if (!options.resume) this.muted = false;
    this.recovering = !!options.resume;
    this.contextMute();
    this.resuming = !!options.resume; this.attemptError = null; this.attemptCause = undefined;
    this.buffering = options.resume ? [] : null;
    const epoch = ++this.epoch;
    this.localSession = crypto.randomUUID(); this.requestId = crypto.randomUUID();
    this.cursor = 0; this.seq = 0; this.born = performance.now();
    this.durations.clear(); this.operatorOpen = undefined; this.hearOperator(null); this.outputAudible = false; this.inputSpeaking = false;
    this.outputs = []; this.claimed = new Set(); this.playing = null; this.lastPlayed = null; this.unbound = [];
    this.pendingCutReceipt = null;
    this.uncertainPlayback = null;
    const callbacks: MediaCallbacks = { playback: sample => { if (epoch === this.epoch) this.playback(sample); },
      input: speaking => { if (epoch === this.epoch) { this.inputSpeaking = speaking; this.reportAudible(); } }, lost: (code, cause) => { if (epoch === this.epoch) this.lost(code, cause); },
      connection: (state, inputSpeaking) => { if (epoch === this.epoch) this.connection(state, inputSpeaking); },
      outputUnmuted: () => {
        if (epoch !== this.epoch || !this.cut?.released) return;
        this.cut.ready = true;
        this.flushRecovery();
      } };
    const retained = this.media;
    const media = this.media = retained?.restart ? retained : this.options.media?.(callbacks) ?? new BrowserCompanionMedia(callbacks);
    this.contextMute();
    const signal = options.signal ?? (options.resume ? AbortSignal.timeout(15_000) : undefined);
    let failureCause: DropCause = "ice-failed";
    try {
      if (retained && retained !== media) await retained.close();
      const sdp = await abortable(retained === media && media.restart ? media.restart(callbacks) : media.open(), signal);
      if (epoch !== this.epoch) throw new Error("SESSION_CLOSED");
      const reconnect = options.reconnect ?? { tier: 2, automatic: false, attempts: 1, noticedToStartMs: 0 };
      const pendingDrop = options.resume && this.pendingDrop?.sessionId === options.resume ? this.pendingDrop : null;
      const drop = pendingDrop ? { cause: pendingDrop.cause, ...(pendingDrop.episode ? { episode: pendingDrop.episode } : {}) } : null;
      const body = { action: "start", ...options, signal: undefined, ...clientTimeZone(), sdp, requestId: this.requestId,
        ...(drop ? { drop } : {}), ...(options.cursor ?? cut ? { cursor: options.cursor ?? cut } : {}),
        ...(options.resume ? { reconnect: { ...reconnect, noticedToStartMs: reconnect.noticedToStartMs + Math.max(0, Math.round(this.clock() - preparingAt)) } } : {}) };
      let result: Record<string, unknown>;
      try { result = await this.request(body, "", signal); }
      catch (error) {
        // A transport failure has no server answer. Replay this exact offer/key once.
        if (!options.resume || signal?.aborted || (error instanceof Error && /^[A-Z_]{1,40}$/.test(error.message))) throw error;
        result = await this.request(body, "", signal);
      }
      if (typeof result.sessionId !== "string" || typeof result.sdp !== "string") throw new Error("PROVIDER_ERROR");
      if (pendingDrop && this.pendingDrop === pendingDrop) this.pendingDrop = null;
      if (epoch !== this.epoch) { await this.request({ action: "close", sessionId: result.sessionId }); throw new Error("SESSION_CLOSED"); }
      this.sessionId = result.sessionId;
      this.observedId = result.sessionId;
      this.localSession = result.sessionId;
      this.syncedProject = options.project;
      void this.syncContext().catch(() => undefined);
      await abortable(media.answer(result.sdp), signal);
      if (this.attemptError) throw this.attemptError;
      this.contextMute();
      if (epoch !== this.epoch) throw new Error("SESSION_CLOSED");
      if (options.resume && !this.peerConnected) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await abortable(new Promise<void>(resolve => { this.peerReady = resolve; timer = setTimeout(resolve, 5_000); }), signal);
        } finally { if (timer) clearTimeout(timer); this.peerReady = null; }
      }
      if (epoch !== this.epoch) throw new Error("SESSION_CLOSED");
      this.hearReady = true;
      failureCause = "viewer-unreachable";
      await abortable(this.readEvents(), signal);
      if (this.attemptError) throw this.attemptError;
      if (epoch !== this.epoch) throw new Error("SESSION_CLOSED");
      if (!this.sessionId && options.resume) throw new Error("SESSION_CLOSED");
      this.recovering = false;
      this.contextMute();
      const buffered = this.buffering; this.buffering = null;
      if (buffered) for (const event of buffered) for (const listener of this.listeners) listener(event);
      this.schedule(epoch);
      if (epoch === this.epoch && this.sessionId && !this.connected) { this.connected = true; this.callAudio.connected(true); this.reportAudible(); this.cues.connect(); }
    } catch (error) {
      this.buffering = null;
      if (epoch !== this.epoch) throw error;
      // Publish readiness for a failed local attempt so hooks can display its
      // error even when no server session was minted (microphone/key/cap).
      if (!options.resume && !this.sessionId) this.emit({ type: "session.ready", mode: this.mode });
      const code = error instanceof Error && /^[A-Z_]{1,40}$/.test(error.message) ? error.message : "PROVIDER_ERROR";
      const resetsAt = (error as { resetsAt?: unknown }).resetsAt;
      if (options.resume) {
        const resumedId = this.sessionId;
        if (resumedId) {
          Object.assign(error as object, { resumeSessionId: resumedId });
          void this.end(true, code === "AUDIO_REFUSED" ? "audio-refused" : this.attemptCause ?? failureCause, true);
        } else {
          // A transport failure after both same-key requests leaves the mint
          // outcome unknown. Keep its key so End can close a part the server
          // created; closeRequest is harmless when no part exists.
          const mintUnanswered = !signal?.aborted && !(error instanceof Error && /^[A-Z_]{1,40}$/.test(error.message));
          if (!mintUnanswered) this.requestId = null;
          this.stopObserver();
        }
        // Only automatic retries have a next attempt to inherit the microphone.
        if (!options.reconnect?.automatic && this.media === media) {
          this.media = null;
          await media.close();
        }
      } else await this.close();
      if (!options.resume) this.emit({ type: "error", code, recoverable: false, ...(typeof resetsAt === "number" ? { resetsAt } : {}) });
      throw error;
    }
  }
  private schedule(epoch: number): void {
    if (this.timer || epoch !== this.epoch || !this.observedId || (!this.sessionId && !this.pendingDeliveries.size)) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.readEvents().catch(() => undefined);
    }, this.pollOutage ? 500 * 2 ** Math.min(this.pollOutage.failures - 1, 3) : this.options.pollMs ?? (this.sessionId ? 500 : 2_000));
  }
  private readEvents(): Promise<void> {
    const sessionId = this.observedId;
    if (!sessionId || !this.hearReady) return Promise.resolve();
    if (this.poll && this.pollEpoch === this.epoch) return this.poll;
    const epoch = this.epoch;
    const pollSequence = ++this.pollSequence;
    const started = this.clock();
    const abort = this.pollAbort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), POLL_TIMEOUT_MS);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const promise = (async () => {
      // Context acknowledgements can take longer than the heartbeat window.
      // Reconcile independently; input stays paused until acknowledgement.
      void this.syncContext().catch(() => undefined);
      const result = await this.request(undefined, `?sessionId=${encodeURIComponent(sessionId)}&after=${this.cursor}`, abort.signal);
      if (epoch !== this.epoch) return;
      if (!Array.isArray(result.events)) throw new Error("COMPANION_UNAVAILABLE");
      for (const value of result.events as CompanionEvent[]) {
        if (epoch !== this.epoch) return;
        if (value.sessionId !== sessionId || value.seq <= this.cursor) continue;
        this.cursor = value.seq;
        if (value.type === "delegation.tool.result" && "delivery" in value.result) this.pendingDeliveries.add(value.result.delivery.clientMessageId);
        if (value.type === "delegation.delivery.settled" && value.status === "failed") this.pendingDeliveries.delete(value.delivery.clientMessageId);
        if (value.type === "orchestrator.answer" && value.status !== "progress") this.pendingDeliveries.delete(value.delivery.clientMessageId);
        if (value.type !== "session.closed") this.emit(value, value);
        if (value.type === "timer.fired") this.cues.timer();
        if (value.type === "transcript.snapshot") {
          if (value.speaker === "companion") {
            const cut = this.uncertainPlayback?.cut;
            if (cut && value.fallbackFor === `cut-${cut.id}`) {
              this.unbound = this.unbound.filter(row => row.responseId !== cut.responseId);
              if (this.cut === cut) this.cut = null;
              this.uncertainPlayback = null;
            }
            if (typeof value.audioMs === "number") this.durations.set(value.itemId, { ms: value.audioMs, final: value.final });
            else if (typeof value.startMs === "number" && typeof value.endMs === "number") this.durations.set(value.itemId, { ms: Math.max(0, value.endMs - value.startMs), final: value.final });
            this.arrived(value.itemId);
          } else if (!value.final) { this.operatorOpen = value.itemId; this.hearOperator(value.itemId); }
          /* The live-model backend ends the operator's line as a final snapshot and sends no `transcript.final`. */
          else this.hearOperator(null, value.itemId);
        }
        if (value.type === "transcript.final" && value.speaker === "operator") {
          if (this.operatorOpen === value.itemId) this.operatorOpen = undefined;
          this.hearOperator(null, value.itemId);
        }
        if (value.type === "session.closed") {
          if (["transport", "error"].includes(value.reason)) this.takeDropCut();
          this.clearRecovery();
          this.disconnected();
          this.stopPlayback("closed");
          this.media?.mute(true);
          if (value.reason === "content" && this.buffering) this.attemptError = new Error("CONTENT_BLOCKED");
          if (!["transport", "error"].includes(value.reason)) {
            const media = this.media; await media?.close();
            if (epoch !== this.epoch) return;
            if (this.media === media) this.media = null;
          }
          this.sessionId = null; this.requestId = null;
          if (this.timer) clearTimeout(this.timer); this.timer = null;
          this.emit(value, value);
        }
      }
      /* Another call's figures are that call's own: they come with its record and never reach this call's state. */
      if (sessionId === this.observedId && result.usage && typeof result.usage === "object") this.emit({ type: "usage.updated", usage: result.usage as CompanionUsage });
      if (epoch === this.epoch && this.sessionId === sessionId) {
        if (this.cut?.operatorReconcile && this.peerConnected && pollSequence >= (this.cut.operatorPollAfter ?? Infinity)) this.cut.operatorReconcile = false;
        if (this.pollOutage) {
          this.addDiagnostic({ type: "poll-recovered", episodeId: crypto.randomUUID(), ms: this.elapsed(this.pollOutage.since), failures: this.pollOutage.failures });
          this.pollOutage = null;
          if (this.pollNotice) clearTimeout(this.pollNotice);
          this.pollNotice = null;
          this.updateNotice();
        }
        this.flushRecovery();
      }
    })();
    const settled = promise.catch(error => {
      if (epoch !== this.epoch) return;
      if (!this.connected) {
        if (this.sessionId) throw error; // The initial heartbeat still proves readiness.
        this.emit({ type: "error", code: "COMPANION_UNAVAILABLE", recoverable: true });
        return;
      }
      const outage = this.pollOutage ??= { since: started, failures: 0 };
      if (++outage.failures === 1) {
        const remaining = Math.max(0, POLL_TIMEOUT_MS - this.elapsed(outage.since));
        if (remaining === 0) this.updateNotice();
        else this.pollNotice = setTimeout(() => { this.pollNotice = null; this.updateNotice(); }, remaining);
      }
    }).finally(() => {
      clearTimeout(deadline);
      if (this.poll === settled) { this.poll = null; this.pollAbort = null; }
      this.schedule(epoch);
    });
    this.poll = settled;
    this.pollEpoch = epoch;
    return settled;
  }
  private clock(): number { return this.options.now?.() ?? performance.now(); }
  private elapsed(since: number): number { return Math.min(86_400_000, Math.max(0, Math.round(this.clock() - since))); }
  private updateNotice(): void {
    const unsteady = (!!this.episode && this.elapsed(this.episode.at) >= 1_000)
      || (!!this.pollOutage && this.elapsed(this.pollOutage.since) >= POLL_TIMEOUT_MS);
    if (unsteady === this.unsteady) return;
    this.unsteady = unsteady;
    this.emit({ type: "connection.unsteady", unsteady });
  }
  private clearIceTimers(): void {
    if (this.iceNotice) clearTimeout(this.iceNotice);
    if (this.iceGrace) clearTimeout(this.iceGrace);
    this.iceNotice = this.iceGrace = null;
  }
  private clearRecovery(): void {
    this.clearIceTimers();
    if (this.pollNotice) clearTimeout(this.pollNotice);
    this.pollNotice = null;
    if (this.unboundCutTimer) clearTimeout(this.unboundCutTimer);
    this.unboundCutTimer = null;
    this.episode = this.cut = this.pollOutage = null;
    this.pendingCutReceipt = null;
    this.uncertainPlayback = null;
    this.diagnostics = [];
    this.recoveryWork = null;
    this.updateNotice();
  }
  private addDiagnostic(command: RecoveryDiagnostic): void { this.diagnostics = [...this.diagnostics, command].slice(-64); }
  private connection(state: "disconnected" | "connected", inputSpeaking?: boolean): void {
    this.peerConnected = state === "connected";
    if (this.peerConnected) {
      this.peerReady?.();
      if (!this.episode) return;
      const { at, speaking } = this.episode;
      this.episode = null;
      this.clearIceTimers();
      this.updateNotice();
      if (this.cut?.operatorReconcile) this.cut.operatorPollAfter = this.pollSequence + 1;
      this.addDiagnostic({ type: "episode", episodeId: crypto.randomUUID(), ms: this.elapsed(at), speaking });
      this.flushRecovery();
      return;
    }
    if (!this.sessionId || this.episode) return;
    const now = this.clock();
    const voice = this.playing ?? (this.lastPlayed && now - this.lastPlayed.endedAt < CONTINUE_MS ? this.lastPlayed : null);
    const speaking = this.outputAudible || this.playing ? "voice" : (inputSpeaking ?? this.inputSpeaking) || this.operatorHeard ? "operator" : null;
    this.episode = { at: now, speaking };
    if (!this.cut || this.cut.sent) {
      const cursor = this.captureCursor(voice, speaking === "operator" ? this.operatorOpen : null);
      if (speaking || cursor.heard || cursor.unplayed?.length) {
        const id = crypto.randomUUID();
        this.cut = { id, cursor, responseId: voice?.responseId ?? id, interrupted: false, released: false, ready: false, sent: false,
          operatorReconcile: speaking === "operator" || inputSpeaking === true || this.inputSpeaking,
          ...(voice && !voice.bound ? { unbound: this.heardMs(voice.playedMs) } : {}) };
        if (this.cut.unbound !== undefined) {
          if (this.unboundCutTimer) clearTimeout(this.unboundCutTimer);
          const pending = this.cut;
          this.unboundCutTimer = setTimeout(() => {
            this.unboundCutTimer = null;
            if (this.cut !== pending || pending.unbound === undefined) return;
            pending.uncertainPlayed = pending.unbound;
            delete pending.cursor.heard;
            pending.cursor.uncertain = true;
            pending.unbound = undefined;
            this.flushRecovery();
          }, UNBOUND_TRANSCRIPT_GRACE_MS);
        }
      }
    }
    if (this.cut && !this.cut.sent) {
      this.cut.released = this.cut.ready = false;
      this.yieldPlayback(true);
    }
    this.iceNotice = setTimeout(() => this.updateNotice(), 1_000);
    this.iceGrace = setTimeout(() => this.lost("PROVIDER_ERROR", "ice-grace"), ICE_GRACE_MS);
  }
  /** Reconcile after an answered poll. Retries reuse each command's identity and stay on this part. */
  private flushRecovery(): void {
    const sessionId = this.sessionId;
    if (!sessionId || this.pollOutage || this.recoveryWork || (!this.cut && !this.pendingCutReceipt && !this.uncertainPlayback?.correction && !this.diagnostics.length)) return;
    const epoch = this.epoch;
    const current = () => epoch === this.epoch && sessionId === this.sessionId;
    const send = (command: CompanionCommand) => this.request({ action: "command", sessionId, command }, "", AbortSignal.timeout(POLL_TIMEOUT_MS));
    const cut = this.cut;
    const work = (async () => {
      const receipt = this.pendingCutReceipt;
      if (receipt?.sessionId === sessionId) {
        await send(receipt.command);
        if (!current()) return;
        if (this.pendingCutReceipt === receipt) this.pendingCutReceipt = null;
        if (this.cut?.sent && this.cut.id === receipt.command.cutId) this.cut = null;
      }
      if (cut && !cut.interrupted) {
        await send({ type: "interrupt", responseId: cut.responseId, cutId: cut.id });
        if (!current() || this.cut !== cut) return;
        cut.interrupted = true;
      }
      if (!this.peerConnected) return;
      if (cut && !cut.released) {
        cut.released = true;
        if (this.media?.releaseInterrupt) this.media.releaseInterrupt();
        else cut.ready = true;
      }
      if (cut?.ready && !cut.sent) {
        if (cut.operatorReconcile || cut.unbound !== undefined) return;
        if (!cut.cursor.operatorOpen && this.operatorOpen) cut.cursor.operatorOpen = this.operatorOpen;
        const command = { type: "cut" as const, cutId: cut.id, cursor: cut.cursor };
        if (command.cursor.uncertain && cut.uncertainPlayed !== undefined) {
          this.uncertainPlayback = { cut, playedMs: cut.uncertainPlayed };
        }
        cut.sent = true;
        const pending = this.pendingCutReceipt = { sessionId, command };
        await send(command);
        if (!current()) return;
        if (this.pendingCutReceipt === pending) this.pendingCutReceipt = null;
        if (this.cut === cut) this.cut = null;
      }
      const playback = this.uncertainPlayback;
      if (playback?.correction) {
        await send(playback.correction);
        if (!current()) return;
        if (this.uncertainPlayback === playback) this.uncertainPlayback = null;
      }
      const diagnostic = this.diagnostics[0];
      if (diagnostic) {
        await send(diagnostic);
        if (current() && this.diagnostics[0] === diagnostic) this.diagnostics.shift();
      }
    })().catch(async error => {
      if (!current() || !(error instanceof Error) || error.message !== "SESSION_CLOSED") return;
      // The poll can distinguish a transport drop from an intentional end.
      // If it cannot reach the Viewer, the command's refusal still proves this part ended.
      await this.readEvents().catch(() => undefined);
      if (current()) this.lost("PROVIDER_ERROR");
    }).finally(() => { if (this.recoveryWork === work) this.recoveryWork = null; });
    this.recoveryWork = work;
  }
  /** A companion line's words arrived: the oldest audio still waiting for its
   * line takes it. Audio that already finished came first, so it goes before
   * the stretch playing now, which waits for the line after. */
  private arrived(itemId: string): void {
    if (this.outputs.includes(itemId)) return;
    this.outputs = [...this.outputs, itemId].slice(-64);
    for (const id of this.durations.keys()) if (!this.outputs.includes(id)) this.durations.delete(id);
    const finished = this.unbound.shift();
    if (finished) {
      this.claimed.add(itemId);
      if (this.cut && this.cut.unbound !== undefined && !this.cut.sent && this.cut.responseId === finished.responseId) {
        this.cut.cursor.heard = { itemId, playedMs: this.cut.unbound };
        this.cut.unbound = undefined;
        this.cut.uncertainPlayed = undefined;
        if (this.unboundCutTimer) clearTimeout(this.unboundCutTimer);
        this.unboundCutTimer = null;
        this.flushRecovery();
      } else if (this.cut && this.cut.uncertainPlayed !== undefined && !this.cut.sent && this.cut.responseId === finished.responseId) {
        this.cut.cursor.heard = { itemId, playedMs: this.cut.uncertainPlayed };
        delete this.cut.cursor.uncertain;
        this.cut.cursor.unplayed = this.cut.cursor.unplayed?.filter(id => id !== itemId);
        this.cut.uncertainPlayed = undefined;
        this.flushRecovery();
      }
      const uncertain = this.uncertainPlayback;
      if (uncertain?.cut.responseId === finished.responseId && !uncertain.correction) {
        const { cut, playedMs } = uncertain;
        // Keep the first POST and its retries immutable. The matching line
        // updates the drop cursor and follows that POST under the same cut ID.
        cut.cursor = { ...cut.cursor, heard: { itemId, playedMs }, unplayed: cut.cursor.unplayed?.filter(id => id !== itemId) };
        delete cut.cursor.uncertain;
        uncertain.correction = { type: "cut", cutId: cut.id, cursor: cut.cursor };
        this.flushRecovery();
      }
      this.emit({ type: "playback.stopped", responseId: finished.responseId, itemId, playedMs: finished.playedMs, reason: finished.reason });
      return;
    }
    if (this.cut && !this.cut.sent) {
      this.claimed.add(itemId);
      this.cut.cursor.unplayed = [...(this.cut.cursor.unplayed ?? []), itemId].slice(-64);
      return;
    }
    if (this.playing && !this.playing.bound) {
      this.claimed.add(itemId);
      Object.assign(this.playing, { itemId, bound: true });
      this.emit({ type: "playback.started", responseId: this.playing.responseId, itemId, playedMs: this.playing.playedMs });
    }
  }
  /**
   * Tell the shared audio who is audible: the voice first, else the operator,
   * else nobody. The operator is heard from the microphone level when the media
   * reports one, and from the transcript poll (an open operator line) either
   * way. Nothing is reported before the call has connected.
   */
  /**
   * The poll's view of the operator speaking. Each growth of their open line
   * restarts a short quiet bound; the line itself is only finalized when the
   * next fragment starts, so without the bound a silent turn would hold the
   * shared audio.
   */
  private hearOperator(item: string | null, ended?: string): void {
    /* A final for an earlier line leaves a later open line alone. */
    if (item === null && ended !== undefined && this.operatorHeard !== null && this.operatorHeard !== ended) return;
    if (this.operatorQuiet) clearTimeout(this.operatorQuiet);
    this.operatorQuiet = null;
    this.operatorHeard = item;
    if (item !== null) {
      const epoch = this.epoch;
      this.operatorQuiet = setTimeout(() => { this.operatorQuiet = null; if (epoch === this.epoch) { this.operatorHeard = null; this.reportAudible(); } }, OPERATOR_QUIET_MS);
    }
    this.reportAudible();
  }
  private reportAudible(): void {
    const speaker = !this.connected ? null : this.outputAudible ? "agent" : this.inputSpeaking || this.operatorHeard !== null ? "operator" : null;
    if (speaker === this.reported) return;
    this.reported = speaker; this.callAudio.speaking(speaker);
  }
  private playback(sample: { rms: number; playedMs: number; speaking: boolean }): void {
    if (!this.sessionId) return;
    if (sample.speaking !== this.outputAudible) { this.outputAudible = sample.speaking; this.reportAudible(); }
    if (sample.speaking && this.paused && this.playing) {
      if (this.pauseTimer) clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
      this.paused = false; this.pausedAt = null;
      // Media's played clock restarts for the resumed audible stretch.
      this.playing.offsetMs = this.playing.playedMs;
    }
    if (sample.speaking && !this.playing) {
      const paused = this.lastPlayed && this.clock() - this.lastPlayed.endedAt < CONTINUE_MS ? this.lastPlayed : null;
      if (paused && !paused.bound) this.unbound = this.unbound.filter(row => row.responseId !== paused.responseId);
      const next = paused ? null : this.outputs.find(id => !this.claimed.has(id)) ?? null;
      if (next) this.claimed.add(next);
      this.playing = { responseId: `played-${crypto.randomUUID()}`, itemId: paused?.itemId ?? next ?? `audio-${crypto.randomUUID()}`,
        bound: paused ? paused.bound : !!next, offsetMs: paused?.playedMs ?? 0, playedMs: paused?.playedMs ?? 0 };
      this.lastPlayed = null;
      this.emit({ type: "playback.started", responseId: this.playing.responseId, itemId: this.playing.itemId, playedMs: this.playing.playedMs });
    }
    if (this.playing) {
      if (!this.paused) this.playing.playedMs = this.playing.offsetMs + sample.playedMs;
      const { responseId, itemId, playedMs } = this.playing;
      if (sample.speaking) this.emit({ type: "playback.level", responseId, itemId, playedMs, rms: sample.rms });
      else if (!this.paused) {
        this.paused = true; this.pausedAt = this.clock();
        this.emit({ type: "playback.level", responseId, itemId, playedMs, rms: 0 });
        this.pauseTimer = setTimeout(() => { this.pauseTimer = null; this.stopPlayback("ended"); }, CONTINUE_MS);
      }
    }
  }
  private stopPlayback(reason: StopReason): void {
    if (this.pauseTimer) clearTimeout(this.pauseTimer);
    const endedAt = this.pausedAt ?? this.clock();
    this.pauseTimer = null; this.paused = false; this.pausedAt = null;
    const playing = this.playing;
    this.playing = null;
    if (!playing) return;
    const { responseId, itemId, playedMs, bound } = playing;
    this.emit({ type: "playback.stopped", responseId, itemId, playedMs, reason });
    if (!bound) this.unbound = [...this.unbound, { responseId, playedMs, reason }].slice(-4);
    this.lastPlayed = reason === "ended" ? { responseId, itemId, bound, endedAt, playedMs } : null;
  }
  /** An explicit interruption: what plays is cut, and lines that never played will not. */
  private yieldPlayback(hold = false): void {
    this.stopPlayback("interrupted");
    this.lastPlayed = null;
    for (const itemId of this.outputs) this.claimed.add(itemId);
    this.media?.interrupt(hold);
  }
  async command(command: CompanionCommand): Promise<void> {
    if (command.type === "mute") {
      this.muted = command.muted;
      this.contextMute();
      if (!this.sessionId) return;
    } else if (!this.sessionId) throw new Error("SESSION_CLOSED");
    if (command.type === "interrupt") this.yieldPlayback();
    await this.request({ action: "command", sessionId: this.sessionId, command });
    await this.readEvents();
  }
  async setProject(project: string | null): Promise<void> {
    this.project = project;
    this.contextMute();
    await this.syncContext();
  }
  private contextMute(): void {
    this.media?.mute(this.muted || this.recovering || (!!this.sessionId && (this.contextSync !== null || this.contextUncertain || this.project !== this.syncedProject)));
  }
  private syncContext(): Promise<void> {
    if (this.contextSync) return this.contextSync;
    if (!this.sessionId || (this.project === this.syncedProject && !this.contextUncertain)) return Promise.resolve();
    const epoch = this.epoch;
    const sessionId = this.sessionId;
    this.contextUncertain = true;
    this.contextMute();
    const promise = (async () => {
      while (epoch === this.epoch && this.sessionId === sessionId && (this.contextUncertain || this.project !== this.syncedProject)) {
        const project = this.project;
        this.contextUncertain = true;
        await this.request({ action: "context", sessionId, project });
        if (epoch === this.epoch && this.sessionId === sessionId) {
          this.syncedProject = project;
          this.contextUncertain = false;
          this.contextMute();
          this.emit({ type: "context.updated", project });
        }
      }
    })().catch(error => {
      if (epoch === this.epoch && this.sessionId) this.emit({ type: "error", code: "CONTEXT_UNCONFIRMED", recoverable: true });
      throw error;
    });
    this.contextSync = promise;
    return promise.finally(() => { if (this.contextSync === promise) { this.contextSync = null; this.contextMute(); } });
  }
  /** The one place the disconnect cue sounds: whichever end comes first, the others find it spent. */
  private disconnected(): void {
    if (!this.connected) return;
    this.connected = false;
    this.outputAudible = false;
    this.callAudio.connected(false);
    /* Letting go of the lease drops whatever it had reported. */
    this.reported = null;
    this.hearOperator(null);
    this.cues.disconnect();
  }
  private heardMs(playedMs: number): number { return Math.max(0, Math.round(playedMs - (!this.playing || this.paused ? 250 : 0))); }
  /** Take browser-only evidence before cleanup erases playback. A completed line is never marked cut. */
  private captureCursor(playing = this.playing ?? this.lastPlayed, operatorOpen: string | null | undefined = this.operatorOpen): ResumeCursor {
    const heard = playing?.bound ? { itemId: playing.itemId, playedMs: this.heardMs(playing.playedMs) } : undefined;
    const duration = heard ? this.durations.get(heard.itemId) : undefined;
    const complete = heard && duration?.final && playing!.playedMs >= duration.ms;
    return {
      ...(heard && !complete ? { heard } : {}),
      unplayed: this.outputs.filter(id => !this.claimed.has(id)),
      ...(operatorOpen ? { operatorOpen } : {}),
    };
  }
  private takeDropCut(): void {
    if (this.sessionId) {
      const cut = this.cut ?? this.uncertainPlayback?.cut;
      const newerPlayback = cut?.sent && this.playing && this.playing.responseId !== cut.responseId;
      const cursor = !cut || newerPlayback ? this.captureCursor() : cut.cursor;
      const operatorOpen = cut?.operatorReconcile ? cursor.operatorOpen ?? this.operatorOpen : cursor.operatorOpen;
      this.resumeCut = { sessionId: this.sessionId, cursor: { ...cursor, ...(operatorOpen ? { operatorOpen } : {}) } };
    }
  }
  /** A failed peer, expired grace or closed channel drops the part. */
  private lost(code: string, cause?: DropCause): void {
    if (this.buffering) { this.attemptError = new Error(code); this.attemptCause = cause; return; }
    if (!this.sessionId) return;
    const drop = code === "PROVIDER_ERROR";
    this.takeDropCut();
    this.stopPlayback("closed");
    this.disconnected();
    const ending = this.end(drop || this.resuming, cause);
    this.emit({ type: "error", code: drop ? "CONNECTION_LOST" : code, recoverable: false });
    void ending.catch(() => undefined);
  }
  reconnect(status: "trying" | "tick" | "gave-up" | "cancelled"): void {
    if (status === "tick") this.cues.tick?.();
    if (status === "gave-up") {
      const media = this.media; this.media = null;
      if (this.sessionId) void this.end(true, "viewer-unreachable", true);
      this.requestId = null; this.cues.giveUp?.(); void media?.close();
    }
  }
  async resumable(): Promise<ResumableCall | null> {
    const response = await (this.options.fetch ?? fetch)("/api/voice-companion/resume", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null;
    const value = (await response.json() as { resumable?: { sessionId?: unknown; project?: unknown } | null } | null)?.resumable;
    if (!value || typeof value.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value.sessionId) || this.sessionId || this.starting) return null;
    /* Its record is the one the conversation view reads until a call starts. */
    this.observedId = value.sessionId;
    return { sessionId: value.sessionId, project: typeof value.project === "string" ? value.project : null };
  }
  async transcript(chosen?: string): Promise<SessionTranscriptRecord | null> {
    const sessionId = chosen ?? this.observedId;
    if (!sessionId) return null;
    const result = await this.request(undefined, `?sessionId=${encodeURIComponent(sessionId)}&view=transcript`);
    if (!Array.isArray(result.entries)) return null;
    /* Another retained call's usage is its own record's, and never this page's call's. */
    if (sessionId === this.observedId && result.usage && typeof result.usage === "object") this.emit({ type: "usage.updated", usage: result.usage as CompanionUsage });
    return result as unknown as SessionTranscriptRecord;
  }
  async calls(): Promise<RetainedCall[]> {
    const response = await (this.options.fetch ?? fetch)("/api/voice-companion/calls", { cache: "no-store", signal: AbortSignal.timeout(40_000) });
    const result = await response.json() as { calls?: unknown; code?: unknown };
    if (!response.ok || !Array.isArray(result.calls)) throw new Error(typeof result.code === "string" && /^[A-Z_]{1,40}$/.test(result.code) ? result.code : "COMPANION_UNAVAILABLE");
    return result.calls as RetainedCall[];
  }
  async refresh(): Promise<void> { await this.readEvents(); this.schedule(this.epoch); }
  private stopObserver(): void {
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    this.pollAbort?.abort();
    this.observedId = null; this.pendingDeliveries.clear();
  }
  async dispose(): Promise<void> {
    const observedId = this.observedId;
    await this.close();
    if (this.observedId === observedId) { ++this.epoch; this.stopObserver(); await this.poll; }
    this.cues.dispose();
  }
  close(): Promise<void> { return this.end(false); }
  private end(retain: boolean, cause?: DropCause, silent = false): Promise<void> {
    this.releaseStarting?.();
    if (this.closing && !this.sessionId && !this.requestId) {
      if (!retain) { const media = this.media; this.media = null; void media?.close(); }
      return this.closing;
    }
    ++this.epoch;
    this.peerReady?.();
    if (retain && this.resumeCut?.sessionId !== this.sessionId) this.takeDropCut();
    this.pollAbort?.abort();
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    this.disconnected();
    this.hearOperator(null);
    /* A call that never connected has no lease to release, but may still have been reported audible. */
    this.outputAudible = false; this.reportAudible();
    this.stopPlayback("closed");
    const sessionId = this.sessionId; const requestId = this.requestId;
    const dropped = retain;
    const episode = this.episode ? { ms: this.elapsed(this.episode.at), speaking: this.episode.speaking } : undefined;
    this.clearRecovery();
    const dropDiagnostic = sessionId && dropped && cause && BROWSER_DROP_CAUSES.includes(cause as typeof BROWSER_DROP_CAUSES[number])
      ? { sessionId, cause: cause as typeof BROWSER_DROP_CAUSES[number], ...(episode ? { episode } : {}) } : null;
    if (dropDiagnostic) this.pendingDrop = dropDiagnostic;
    const media = this.media;
    this.sessionId = null; this.requestId = null;
    if (!retain) this.media = null;
    const epoch = this.epoch;
    const promise = (async () => {
      // Disable microphone input immediately; keep WebRTC alive while final
      // provider usage drains through the server's close request.
      media?.mute(true);
      try {
        if (sessionId || requestId) {
          await this.request({ action: "close", ...(sessionId ? { sessionId, ...(dropped ? { reason: "transport", ...(cause ? { cause } : {}), ...(episode ? { episode } : {}) } : {}) } : { requestId }) });
          if (dropDiagnostic && this.pendingDrop === dropDiagnostic) this.pendingDrop = null;
        }
        if (sessionId && !silent && epoch === this.epoch) { await this.poll; if (epoch === this.epoch) await this.readEvents(); }
      } catch { if (!retain && epoch === this.epoch) this.emit({ type: "error", code: "FINALIZATION_INCOMPLETE", recoverable: true }); }
      finally {
        if (!retain) await media?.close();
        this.schedule(this.epoch);
      }
    })();
    this.closing = promise;
    return promise.finally(() => { if (this.closing === promise) this.closing = null; });
  }
}
