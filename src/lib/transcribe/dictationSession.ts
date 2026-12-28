import { DictationInput } from "./dictationInput";
import { applySonioxFrame, sonioxLiveInitialState, sonioxStartRequest, SONIOX_FINALIZE_MESSAGE, SONIOX_LIVE_WS_URL } from "./sonioxLive";
import {
  openAiAppendFrame,
  openAiCommitEvent,
  openAiLiveProtocols,
  openAiSessionUpdate,
  openAiTranscriptText,
  OpenAiTurns,
  OPENAI_LIVE_SAMPLE_RATE,
  OPENAI_LIVE_WS_URL,
  OPENAI_MIN_COMMIT_SAMPLES,
  PcmResampler,
  reduceOpenAiTranscript,
  type OpenAiTranscript,
} from "./openaiLive";
import { DICTATION_RETIRE_LIMIT, publishDictationTrace, type DictationIdentityBranch, type DictationRetireReason, type DictationTrace } from "./dictationTrace";
import {
  DICTATION_BYTES_PER_SAMPLE,
  DICTATION_CONNECT_MS,
  DICTATION_PROBE_MS,
  DICTATION_RECONNECT_MS,
  DICTATION_SEGMENT_MS,
  DICTATION_STALL_MS,
  DICTATION_UNCONFIRMED_SECONDS,
  DICTATION_UPLOAD_SAMPLE_RATE,
  dictationBufferSamples,
  quietestCut,
  reconnectDelay,
} from "./dictationBuffer";
import { hasTranscript, type TranscriptionLanguage } from "./languages";

export { DICTATION_CONNECT_MS, DICTATION_PROBE_MS, DICTATION_STALL_MS, DICTATION_TOKEN_MS } from "./dictationBuffer";
export const DICTATION_DRAIN_MS = 8_000;
export const DICTATION_BATCH_MS = 120_000;
/** The batch upload that recovers an OpenAI Stop whose live drain did not finish. */
export const DICTATION_TAIL_BATCH_MS = 20_000;
/** The buffer at the 16 kHz capture rate: every sample of the retry span, never evicted. */
export const DICTATION_BUFFER_SAMPLES = dictationBufferSamples(16_000);
const MAX_SOCKET_BYTES = 256 * 1024;
/** UTF-16 code units of one OpenAI event accepted before parsing. */
const MAX_OPENAI_FRAME = 1_048_576;
/** Item ids of committed turns remembered so a repeated or late event is ignored. */
const MAX_FLUSHED_ITEMS = 256;

/** The realtime providers whose connection this session owns and can replace. */
export type DictationLiveProvider = "soniox" | "openai";

/** One OpenAI connection's turn state. Every connection starts at the confirmed seam with fresh state. */
interface OpenAiStream {
  resampler: PcmResampler;
  turns: OpenAiTurns;
  /** Commits sent and not yet released, in the order sent. `at` is when the commit
   * was sent; `voiced` says whether the turn held speech. `item` arrives with
   * `input_audio_buffer.committed`; `text` with the item's completed transcript. */
  pending: Array<{ through: number; at: number; voiced: boolean; item: string | null; text: string | null }>;
  heard: OpenAiTranscript;
  flushed: Set<string>;
}
/* Batch segments end in the quietest 100 ms of their last ten seconds. */
const SEGMENT_SEARCH_SECONDS = 10;
const SEGMENT_WINDOW_SECONDS = 0.1;

/** Why dictation ended without every word. "buffer" recovered the retained audio after the
 * memory buffer filled with no durable store to continue into; "stored" ended a recording that
 * continued into the durable store after the buffer filled, whose audio waits there for a
 * transcription; "tail" and "recovery" lost the transcription of the retained audio. */
export type DictationIssue = "tail" | "recovery" | "buffer" | "stored";

export type BatchFailure = number | "signIn" | "missingKey" | "network" | "deadline" | "invalid" | "noSpeech";

/** Stop and stored retries accept only known reasons or an HTTP status.
 * Older servers and proxies may include private details in an error. */
export async function batchResult(response: Response): Promise<{ text: string } | { failure: BatchFailure }> {
  const json = await response.json().catch(() => null) as { text?: unknown; error?: unknown } | null;
  if (response.ok) return hasTranscript(json) ? { text: json.text.trim() } : { failure: "invalid" };
  const error = json?.error;
  if (error === "ChatGPT sign-in required" || error === "ChatGPT session expired") return { failure: "signIn" };
  if (error === "invalid transcription response") return { failure: "invalid" };
  if (error === "missing transcription key") return { failure: "missingKey" };
  if (error === "transcription backend: HTTP 0 (network)") return { failure: "network" };
  const upstream = typeof error === "string" && /^transcription backend: HTTP ([45]\d{2})$/.exec(error);
  return { failure: upstream ? Number(upstream[1]) : response.status };
}

export interface DictationSessionCallbacks {
  partial(text: string): void;
  /** A reconnect can clear the provider overlay while the composer still shows words. */
  hasPartial(): boolean;
  commit(text: string, language?: TranscriptionLanguage): void;
  /** `unrecognized` is the audio, in seconds, that no transcription accounted for when `text` is null. */
  done(text: string | null, issue?: DictationIssue, unrecognized?: number, failure?: BatchFailure): void;
  busy(): void;
  /** Microphone released, even if transcription is still draining. */
  inputStopped?(): void;
  /** True while a dropped connection or a failed segment upload is being retried. */
  reconnecting?(active: boolean): void;
  recognizing?(active: boolean): void;
  /** A fresh single-use live token for this provider for a reconnect; null when none could be minted. */
  token?(provider: DictationLiveProvider): Promise<string | null>;
  /** Every captured chunk, with the absolute sample it begins at, for a durable copy. */
  audio?(chunk: Int16Array, start: number): void;
  /** Audio before this absolute sample is transcribed and need not be kept any longer. */
  confirmed?(through: number): void;
  /** Whether the durable copy holds every chunk so far, so a full buffer can continue into it. */
  durable?(): boolean;
  /** True once the buffer filled during an outage and recording continues into the durable copy only. */
  offline?(active: boolean): void;
  language: TranscriptionLanguage;
}

/**
 * One owner from microphone grant through live drain or one batch recovery.
 * The live connection is Soniox or OpenAI; both receive the PCM captured
 * before their connection opened, so speech before the token is never lost.
 *
 * Audio stays in `chunks` from the last sample the provider confirmed (a live
 * endpoint commit, a pause it finalised or a transcribed batch segment) to the
 * newest one, so it is bounded by unconfirmed audio, never by recording length. A live
 * connection that drops, errors or stalls is replaced with backoff for up to
 * DICTATION_RECONNECT_MS; each new connection receives the retained audio from
 * that seam once, in order, so no sample is lost and no confirmed one is sent
 * twice. Batch recordings upload in segments, retried on the same budget. A
 * spent budget never ends the recording: only Stop does. Retries continue at the
 * longest delay, and once the buffer fills the recording continues into the
 * durable copy (`callbacks.audio`) alone, whose audio is transcribed after Stop.
 * Without a durable copy a full buffer stops and recovers through one batch upload.
 */
export class DictationSession {
  readonly ctx: AudioContext;
  private input: DictationInput;
  private readonly capacity: number;
  private stopRequested = false;
  private chunks: Int16Array[] = [];
  private baseSample = 0;
  private sentSample = 0;
  private sentChunks = 0;
  /** Absolute sample at which the current connection's stream began. */
  private streamBase = 0;
  private discarded = false;
  private state = sonioxLiveInitialState();
  private provider: DictationLiveProvider = "soniox";
  private openAi: OpenAiStream | null = null;
  private ws: WebSocket | null = null;
  private connectTimer: number | null = null;
  private drainTimer: number | null = null;
  private drainDeadlineAt: number | null = null;
  private drainExpired = false;
  private batchAbort: AbortController | null = null;
  private inputStopped = false;
  private ending = false;
  private ended = false;
  private limit = false;
  private exhausted = false;
  /** The buffer filled and recording continues into the durable copy alone. */
  private overflow = false;
  /** One past the last captured absolute sample. */
  private endSample = 0;
  private mode: "pending" | "live" | "batch" = "pending";
  private stopPromise: Promise<void> | null = null;
  /** When the current failure began; null while a connection is answering. */
  private outageAt: number | null = null;
  /** Failing time already spent since the provider last confirmed audio. Only a
   * confirmed commit or segment resets it, so a failure that recurs on every new
   * connection still runs out of budget instead of reconnecting forever. */
  private spentMs = 0;
  private attempt = 0;
  private retryTimer: number | null = null;
  private retryGeneration = 0;
  private reconnecting = false;
  /** First send the live connection has not answered yet. */
  private unansweredSince: number | null = null;
  /** When the finalize probe went to a Soniox connection that had stopped answering. */
  private probeAt: number | null = null;
  /** When the current live attempt began opening its socket. */
  private attemptAt = 0;
  private socketOpen = false;
  /** When the socket's send buffer filled and sending paused. */
  private blockedSince: number | null = null;
  private segment: { abort: AbortController; generation: number } | null = null;
  private segmentGeneration = 0;
  private identityBase: number | null = null;
  private retiredBase: number | null = null;
  /** Later frames cannot release words or silence ahead of an in-flight PCM prefix. */
  private recovery: { frames: Array<{ data: string; sent: number }>; size: number } | null = null;
  private batchThrough = 0;

  constructor(private stream: MediaStream, private trace: DictationTrace, private callbacks: DictationSessionCallbacks,
    ctx: AudioContext, worklet: AudioWorkletNode | null) {
    this.ctx = ctx;
    this.capacity = dictationBufferSamples(ctx.sampleRate);
    this.trace.sampleRate = ctx.sampleRate;
    this.input = new DictationInput(ctx, stream, worklet, chunk => {
      if (this.inputStopped || this.ended) return;
      this.callbacks.audio?.(chunk, this.endSample);
      this.endSample += chunk.length;
      if (this.overflow) { this.trace.capturedSamples += chunk.length; return; }
      const count = Math.min(chunk.length, this.capacity - this.trace.bufferedSamples);
      if (count) {
        this.chunks.push(count === chunk.length ? chunk : chunk.slice(0, count));
        this.trace.capturedSamples += count;
        this.trace.bufferedSamples += count;
        this.trace.peakBufferedSamples = Math.max(this.trace.peakBufferedSamples, this.trace.bufferedSamples);
      }
      this.flush();
      this.checkStall();
      this.maybeSegment();
      if (this.trace.bufferedSamples >= this.capacity) this.bufferFull();
    }, () => this.bufferFull(), () => this.finish(null, "tail"));
    publishDictationTrace(this.trace);
  }

  private bufferFull() {
    if (this.overflow || this.ending || this.ended) return;
    if (!this.inputStopped && this.callbacks.durable?.()) { this.goOffline(); return; }
    this.limit = true;
    void this.recover();
  }

  /** The buffer is full: stop streaming and keep recording into the durable copy alone. */
  private goOffline(): void {
    this.overflow = true;
    this.clearConnect(); this.clearRetry();
    this.cancelSegment();
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch { /* Retired. */ }
    if (this.trace.connectOutcome === "pending") this.trace.connectOutcome = "error";
    this.setReconnecting(false);
    publishDictationTrace(this.trace);
    this.callbacks.offline?.(true);
  }

  get active(): boolean { return !this.stopRequested && !this.ending && !this.ended; }
  useBatch(): void { if (this.active) { this.mode = "batch"; this.trace.path = "batch"; this.trace.provider = "batch"; publishDictationTrace(this.trace); this.maybeSegment(); } }
  connect(token: string, provider: DictationLiveProvider = "soniox"): void {
    if (!this.active) return;
    this.mode = "live";
    this.provider = provider;
    this.trace.path = "live"; this.trace.provider = provider;
    this.open(token);
  }

  /** Opens one live connection that starts at the confirmed seam and resends everything retained after it. */
  private open(token: string): void {
    this.trace.connectOutcome = "pending";
    this.streamBase = this.baseSample; this.sentSample = this.baseSample; this.sentChunks = 0;
    this.state = sonioxLiveInitialState();
    const openAi = this.provider === "openai";
    if (openAi) {
      this.openAi = { resampler: new PcmResampler(this.ctx.sampleRate, OPENAI_LIVE_SAMPLE_RATE), turns: new OpenAiTurns(this.ctx.sampleRate),
        pending: [], heard: { items: [] }, flushed: new Set() };
      // Words the replaced connection heard and never confirmed are recognized again from the resent audio.
      this.callbacks.partial("");
    }
    this.unansweredSince = null; this.blockedSince = null; this.probeAt = null; this.socketOpen = false;
    const began = Date.now();
    this.attemptAt = began;
    try {
      const ws = openAi ? new WebSocket(OPENAI_LIVE_WS_URL, openAiLiveProtocols(token)) : new WebSocket(SONIOX_LIVE_WS_URL);
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      this.connectTimer = window.setTimeout(() => {
        this.connectTimer = null;
        if (this.ws !== ws) return;
        this.trace.connectMs = Date.now() - began;
        this.trace.connectOutcome = "deadline";
        this.lost("connect-deadline");
      }, DICTATION_CONNECT_MS);
      ws.addEventListener("open", () => {
        if (!this.active || this.ws !== ws) return;
        this.clearConnect();
        this.socketOpen = true;
        this.trace.connectMs = Date.now() - began; this.trace.connectOutcome = "ok";
        // OpenAI's client secret already fixes the session; the update restates its audio format before the first append.
        try { ws.send(JSON.stringify(openAi ? openAiSessionUpdate() : sonioxStartRequest({ token, sampleRate: this.ctx.sampleRate }))); this.flush(); }
        catch { this.trace.closeReason = "error"; this.lost("send-failed"); }
        publishDictationTrace(this.trace);
      });
      ws.addEventListener("message", event => {
        if (this.ended || this.ws !== ws) return;
        if (openAi) { this.onOpenAiFrame(event.data); return; }
        this.unansweredSince = null; this.probeAt = null;
        this.onSonioxFrame(event.data);
      });
      ws.addEventListener("close", event => {
        this.trace.closeCode = event.code;
        if (this.trace.closeReason !== "error") this.trace.closeReason = event.code === 1000 ? "normal" : "abnormal";
        if (this.trace.connectOutcome === "pending") this.trace.connectMs = Date.now() - began;
        publishDictationTrace(this.trace);
        if (this.ws !== ws || this.ended) return;
        this.lost("network-close");
      });
      ws.addEventListener("error", () => {
        if (this.ws !== ws || this.ended) return;
        this.trace.closeReason = "error";
        if (this.trace.connectOutcome === "pending") this.trace.connectMs = Date.now() - began;
        this.lost("socket-error");
      });
    } catch { this.trace.connectOutcome = "error"; this.lost("socket-error"); }
  }

  private onSonioxFrame(data: unknown, sent = this.sentSample): void {
    const pending = this.recovery;
    if (pending) {
      if (typeof data !== "string") return;
      // Bound the backlog even when the upload is slow or the peer floods us.
      if (pending.frames.length >= 512 || (pending.size += data.length) > 2_097_152) {
        this.batchSeam();
        return;
      }
      pending.frames.push({ data, sent });
      return;
    }
    const update = applySonioxFrame(this.state, data);
    if (!update) return;
    if (update.identityBranch) {
      this.recoverIdentity(update.identityBranch, update.recoveryEndMs, data, sent);
      return;
    }
    if (update.error) {
      this.trace.closeReason = "error";
      if (update.errorKind === "provider") this.trace.providerErrorCode = update.errorCode ?? null;
      this.lost(update.errorKind === "limit" ? "frame-limit" : "provider-error");
      return;
    }
    this.state = update.state;
    this.trace.finalSegments += update.finalSegments;
    this.trace.replayedFinals += update.replayedFinals;
    this.answered();
    if (update.commit) {
      const end = update.state.committedThroughMs;
      const through = end === undefined ? undefined : this.streamBase + Math.floor(end * this.ctx.sampleRate / 1000);
      if (!update.stableCommit || through === undefined || through > sent || through < this.baseSample) {
        this.recoverIdentity("unstable-commit", update.finalAudioMs, data, sent);
        return;
      }
      this.trace.commits += update.segments;
      // A stable initial 0 ms endpoint delivers text once (committedThroughMs
      // filters replays), without confirming audio or resetting the retry budget.
      if (through > this.baseSample) { this.confirmed(); this.trim(through); }
      this.callbacks.commit(update.commit, update.language);
      publishDictationTrace(this.trace);
    }
    // With no final word pending, the audio the provider has finalised holds
    // nothing unconfirmed: a pause moves the seam on, so silence is never
    // retained and a long one cannot fill the buffer.
    if (update.finalAudioMs !== undefined && !update.state.finalText.trim()) {
      const through = Math.min(sent, this.streamBase + Math.floor(update.finalAudioMs * this.ctx.sampleRate / 1000));
      if (through > this.baseSample) { this.confirmed(); this.trim(through); }
    }
    this.callbacks.partial(update.liveText);
    if (update.finished) {
      // The provider ended the stream on its own (its session cap): continue on a new one.
      if (!this.inputStopped) { this.lost("provider-finished"); return; }
      this.trace.drainOutcome = "ok";
      this.finish("");
    }
  }

  private recoverIdentity(branch: DictationIdentityBranch, endMs: number | undefined, data: unknown, sent: number): void {
    this.answered();
    const baseSample = this.baseSample;
    if (this.trace.identityRecoveries.length < DICTATION_RETIRE_LIMIT) this.trace.identityRecoveries.push({ branch, baseSample });
    this.trace.path = "live-batch";
    if (this.inputStopped) { void this.recover(); return; }
    if (sent <= baseSample) {
      this.state = { finalText: "", committedThroughMs: (baseSample - this.streamBase) * 1000 / this.ctx.sampleRate };
      publishDictationTrace(this.trace);
      return;
    }
    if (this.identityBase === baseSample) { this.batchSeam(); return; }
    this.identityBase = baseSample;
    // Without a trustworthy endpoint freeze the sent prefix. Later capture continues
    // on this socket. A timed collision can end earlier, inside a multi-turn frame.
    const end = endMs === undefined ? 0 : this.streamBase + Math.floor(endMs * this.ctx.sampleRate / 1000);
    const through = end > baseSample && end <= sent ? end : sent;
    this.recovery = { frames: [], size: 0 };
    const pending = this.recovery;
    this.state = { finalText: "", committedThroughMs: end === through ? endMs : (through - this.streamBase) * 1000 / this.ctx.sampleRate };
    this.callbacks.recognizing?.(true);
    this.trace.batchOutcome = "pending";
    publishDictationTrace(this.trace);
    // Stop in this same turn owns the whole retained tail and needs only one POST.
    queueMicrotask(() => {
      if (this.recovery !== pending || !this.active) return;
      void this.uploadSegment(through);
    });
    // Fold any later utterance in the same frame against the new watermark.
    if (branch === "token-range" && end === through) this.onSonioxFrame(data, sent);
  }

  private cancelSegment(): void {
    this.segment?.abort.abort(); this.segment = null;
    if (this.recovery && this.trace.batchOutcome === "pending") this.trace.batchOutcome = "error";
    this.recovery = null;
    this.callbacks.recognizing?.(false);
  }

  /** An unproductive replay switches to segment uploads immediately, even for
   * a short utterance below the normal batch threshold. */
  private batchSeam(): void {
    this.clearRetry();
    this.cancelSegment();
    this.fallBack();
    if (!this.active) return;
    this.setReconnecting(false);
    this.batchThrough = this.baseSample + this.trace.bufferedSamples;
    this.maybeSegment();
  }

  private flush(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.ending || this.ended) return;
    let progressed = false;
    try {
      while (this.sentChunks < this.chunks.length) {
        // A full socket (a resent backlog, a slow uplink) waits for the network.
        // The stall clock counts from its last progress, so a backlog that still
        // drains is kept; checkStall replaces one that takes nothing for the limit.
        if (ws.bufferedAmount > MAX_SOCKET_BYTES) {
          if (progressed || this.blockedSince === null) this.blockedSince = Date.now();
          return;
        }
        const chunk = this.chunks[this.sentChunks];
        const openAi = this.openAi;
        const pcm = openAi?.resampler.push(chunk);
        ws.send(pcm ? openAiAppendFrame(pcm) : chunk.slice().buffer);
        this.trace.sentSamples += chunk.length;
        this.sentSample += chunk.length;
        this.sentChunks++;
        progressed = true;
        // OpenAI answers a commit, not every append: its stall clock runs from the oldest unreleased commit.
        if (!openAi) this.unansweredSince ??= Date.now();
        else if (openAi.turns.push(chunk, pcm!.length) && !this.commitTurn(ws, openAi)) return;
      }
      this.blockedSince = null;
    } catch { this.trace.closeReason = "error"; this.lost("send-failed"); }
  }

  /** Soniox can stay quiet through a pause, so it gets a finalize probe before retirement.
   * OpenAI must answer its oldest commit: later turns cannot release audio ahead of it. */
  private checkStall(): void {
    const ws = this.ws;
    if (!ws || this.inputStopped) return;
    const now = Date.now();
    const head = this.openAi?.pending[0]?.at;
    if (head !== undefined && now - head >= DICTATION_STALL_MS
      && (this.blockedSince === null || head <= this.blockedSince)) {
      this.trace.closeReason = "error"; this.lost("stall", head); return;
    }
    if (this.blockedSince !== null && now - this.blockedSince >= DICTATION_STALL_MS) {
      this.trace.closeReason = "error"; this.lost("socket-full"); return;
    }
    if (this.unansweredSince === null || now - this.unansweredSince < DICTATION_STALL_MS) return;
    if (this.probeAt === null) {
      this.probeAt = now;
      try { ws.send(SONIOX_FINALIZE_MESSAGE); } catch { this.trace.closeReason = "error"; this.lost("send-failed"); }
      return;
    }
    if (now - this.probeAt < DICTATION_PROBE_MS) return;
    this.trace.closeReason = "error";
    this.lost("stall");
  }

  private trim(through: number): void {
    while (this.chunks.length && this.baseSample < through) {
      const chunk = this.chunks[0];
      const count = Math.min(chunk.length, through - this.baseSample);
      if (count === chunk.length) { this.chunks.shift(); this.sentChunks = Math.max(0, this.sentChunks - 1); }
      else this.chunks[0] = chunk.slice(count);
      this.baseSample += count;
      this.trace.bufferedSamples -= count;
    }
    this.callbacks.confirmed?.(this.baseSample);
  }
  private clearConnect(): void { if (this.connectTimer !== null) window.clearTimeout(this.connectTimer); this.connectTimer = null; }
  private clearRetry(): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryGeneration++;
  }
  /** A connection answered: the current failure ends, and its time stays spent. */
  private answered(): void {
    if (this.outageAt !== null) { this.spentMs += Date.now() - this.outageAt; this.outageAt = null; }
    this.setReconnecting(false);
  }
  /** The provider confirmed audio (a commit, a segment or finalised silence): the next failure starts a whole new budget. */
  private confirmed(): void {
    this.outageAt = null; this.spentMs = 0; this.attempt = 0; this.exhausted = false;
    this.setReconnecting(false);
  }
  private setReconnecting(active: boolean): void {
    if (this.reconnecting === active) return;
    this.reconnecting = active;
    this.callbacks.reconnecting?.(active);
  }
  private stopInput(): void {
    if (this.inputStopped) return;
    this.inputStopped = true;
    this.trace.stoppedAt ??= Date.now();
    this.input.close();
    this.stream.getTracks().forEach(track => track.stop());
    this.callbacks.inputStopped?.();
  }
  stop(): void {
    if (!this.active) return;
    this.stopRequested = true;
    this.callbacks.busy();
    this.input.drain(() => this.finishInput());
  }
  private finishInput(): void {
    if (this.inputStopped || this.ended) return;
    this.stopInput();
    // A recording that continued into the durable copy is transcribed from there.
    if (this.overflow) { this.finish(null, "stored"); return; }
    this.flush();
    // Audio still held back by a full socket is recovered through the batch route.
    if (this.recovery || this.mode !== "live" || this.ws?.readyState !== WebSocket.OPEN || this.sentChunks < this.chunks.length) { void this.recover(); return; }
    this.trace.drainOutcome = "pending";
    this.drainDeadlineAt = Date.now() + DICTATION_DRAIN_MS;
    this.drainTimer = window.setTimeout(() => {
      this.drainTimer = null;
      this.trace.drainOutcome = "deadline";
      // Every unconfirmed sample since the seam is still retained: one batch upload recovers it.
      this.drainExpired = true;
      void this.recover();
    }, DICTATION_DRAIN_MS);
    publishDictationTrace(this.trace);
    const openAi = this.openAi;
    if (!openAi) { try { this.ws.send(""); } catch { this.lost("send-failed"); } return; }
    // The last turn is committed whatever its length; commitTurn pads a short one to OpenAI's minimum.
    if (openAi.turns.length && !this.commitTurn(this.ws, openAi)) return;
    this.releaseOpenAi(openAi);
  }

  /** Commits everything sent since the previous commit; false when the send failed and the connection was retired. */
  private commitTurn(ws: WebSocket, openAi: OpenAiStream): boolean {
    try {
      // Only the Stop tail can be shorter than OpenAI accepts; silence after it lets its words commit.
      const padding = OPENAI_MIN_COMMIT_SAMPLES - openAi.turns.transmitted;
      if (padding > 0) ws.send(openAiAppendFrame(new Int16Array(padding)));
      ws.send(JSON.stringify(openAiCommitEvent()));
    } catch { this.trace.closeReason = "error"; this.lost("send-failed"); return false; }
    openAi.pending.push({ through: this.sentSample, at: Date.now(), voiced: openAi.turns.voiced, item: null, text: null });
    openAi.turns.reset();
    return true;
  }

  private onOpenAiFrame(data: unknown): void {
    const openAi = this.openAi;
    if (!openAi) return;
    if (typeof data !== "string" || data.length > MAX_OPENAI_FRAME) { this.trace.closeReason = "error"; this.lost("frame-limit"); return; }
    let value: unknown;
    try { value = JSON.parse(data); } catch { return; }
    if (!value || typeof value !== "object") return;
    const event = value as { type?: unknown; item_id?: unknown; error?: { code?: unknown } | null };
    this.answered();
    const unassigned = () => openAi.pending.find(entry => entry.item === null && entry.text === null);
    if (event.type === "error") {
      // A refused commit of silence confirms that turn with no words. A refused turn that held
      // speech keeps its audio: the connection is replaced and the audio resent from the seam,
      // or, after Stop, recovered through batch. Any other error replaces the connection too.
      const entry = event.error?.code === "input_audio_buffer_commit_empty" ? unassigned() : undefined;
      if (!entry || entry.voiced) { this.trace.closeReason = "error"; this.lost("provider-error"); return; }
      entry.text = "";
    } else if (event.type === "conversation.item.input_audio_transcription.failed") {
      this.trace.closeReason = "error"; this.lost("provider-error"); return;
    } else if (event.type === "input_audio_buffer.committed") {
      const entry = typeof event.item_id === "string" ? unassigned() : undefined;
      if (entry) {
        entry.item = event.item_id as string;
        const heard = openAi.heard.items.find(item => item.id === entry.item);
        if (heard?.complete) entry.text = heard.text;
      }
    } else if (typeof event.item_id === "string" && !openAi.flushed.has(event.item_id)) {
      const before = openAi.heard;
      openAi.heard = reduceOpenAiTranscript(before, value);
      if (event.type === "conversation.item.input_audio_transcription.completed" && openAi.heard !== before) {
        this.trace.finalSegments++;
        const heard = openAi.heard.items.find(item => item.id === event.item_id)!;
        const entry = openAi.pending.find(candidate => candidate.item === heard.id);
        if (entry) entry.text = heard.text;
      }
    }
    this.releaseOpenAi(openAi);
    if (this.ended) return;
    this.callbacks.partial(openAiTranscriptText(openAi.heard, openAi.pending.map(entry => entry.item)));
  }

  /** Releases finished turns strictly in the order they were committed: their words enter the draft and their audio leaves the buffer. */
  private releaseOpenAi(openAi: OpenAiStream): void {
    while (openAi.pending.length && openAi.pending[0].text !== null) {
      const entry = openAi.pending.shift()!;
      if (entry.item !== null) {
        const item = entry.item;
        // Only the released turn leaves the overlay: a later turn heard before this one completed keeps its words.
        openAi.heard = { items: openAi.heard.items.filter(heard => heard.id !== item) };
        openAi.flushed.add(item);
        if (openAi.flushed.size > MAX_FLUSHED_ITEMS) openAi.flushed.delete(openAi.flushed.values().next().value!);
      }
      this.confirmed();
      this.trim(entry.through);
      const text = entry.text!.trim();
      if (text) { this.trace.commits++; this.callbacks.commit(text); }
      publishDictationTrace(this.trace);
    }
    // After Stop, the session ends once the last committed turn is released.
    if (this.drainDeadlineAt !== null && this.inputStopped && !openAi.pending.length && !this.ending && !this.ended) {
      this.trace.drainOutcome = "ok";
      this.finish("");
    }
  }

  /** The live connection is gone or unusable: retire it and retry on the budget, keeping every retained sample. */
  private lost(reason: DictationRetireReason, failedAt = Date.now()): void {
    if (this.ending || this.ended || this.overflow) return;
    if (this.trace.retireReasons.length < DICTATION_RETIRE_LIMIT) this.trace.retireReasons.push(reason);
    // A Stop already draining recovers what it has under the provider's tail allowance.
    if (this.inputStopped) { void this.recover(); return; }
    const began = this.socketOpen
      ? Math.min(failedAt, this.unansweredSince ?? failedAt, this.blockedSince ?? failedAt)
      : this.attemptAt;
    this.clearConnect();
    if (this.trace.connectOutcome === "pending") this.trace.connectOutcome = "error";
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch { /* Retired. */ }
    this.unansweredSince = null; this.blockedSince = null; this.probeAt = null;
    if (this.recovery) this.cancelSegment();
    // Bound replay of rejected audio. Transport outages, stalls and transient
    // provider outages still use the continuous reconnect policy.
    const code = this.trace.providerErrorCode;
    const rejected = reason === "frame-limit" || reason === "provider-finished" ||
      (reason === "provider-error" && code !== 429 && (code ?? 0) < 500);
    if (this.provider === "soniox" && rejected && this.sentSample > this.baseSample) {
      if (this.retiredBase === this.baseSample) { this.batchSeam(); return; }
      this.retiredBase = this.baseSample;
    }
    if (!this.callbacks.token) { this.fallBack(); return; }
    this.retry(() => void this.reconnect(), began);
  }

  /** Charges the budget from the start of the failing attempt or stall. */
  private retry(run: () => void, began = Date.now(), connected = false): void {
    this.clearRetry();
    const now = Date.now();
    this.outageAt ??= Math.min(now, began);
    const remaining = DICTATION_RECONNECT_MS - this.spentMs - (now - this.outageAt);
    // A spent budget no longer ends the recording; retries continue at the longest delay until Stop.
    if (remaining <= 0) this.exhausted = true;
    this.setReconnecting(!connected);
    this.trace.reconnects++;
    publishDictationTrace(this.trace);
    const delay = reconnectDelay(this.attempt++, remaining > 0 ? remaining : Number.POSITIVE_INFINITY);
    const generation = this.retryGeneration;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (generation === this.retryGeneration && this.active) run();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    const generation = this.retryGeneration;
    let token: string | null = null;
    try { token = await this.callbacks.token!(this.provider); } catch { token = null; }
    if (generation !== this.retryGeneration || !this.active || this.mode !== "live" || this.ws) return;
    if (!token) { this.retry(() => void this.reconnect()); return; }
    this.open(token);
  }

  /** Keep recording through a failed live connection that cannot be replaced; batch the
   * retained seam and everything spoken afterwards in segments. */
  private fallBack(): void {
    if (this.ending || this.ended) return;
    if (this.inputStopped) { void this.recover(); return; }
    this.clearConnect();
    if (this.trace.connectOutcome === "pending") this.trace.connectOutcome = "error";
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch { /* Retired. */ }
    this.mode = "batch";
    this.trace.path = "live-batch";
    this.callbacks.partial("");
    publishDictationTrace(this.trace);
  }

  /** In batch mode a long recording transcribes in segments, so the buffer never fills while the route answers. */
  private maybeSegment(): void {
    if (this.mode !== "batch" || this.overflow || this.segment || this.retryTimer !== null || !this.active || this.inputStopped) return;
    if (this.batchThrough > this.baseSample) {
      this.setReconnecting(false);
      this.callbacks.recognizing?.(true);
      this.trace.batchOutcome = "pending";
      publishDictationTrace(this.trace);
      void this.uploadSegment(this.batchThrough);
      return;
    }
    const rate = this.ctx.sampleRate;
    const length = DICTATION_UNCONFIRMED_SECONDS * rate;
    if (this.trace.bufferedSamples < length) return;
    const cut = quietestCut(this.chunks, length - SEGMENT_SEARCH_SECONDS * rate, length, SEGMENT_WINDOW_SECONDS * rate);
    void this.uploadSegment(this.baseSample + cut);
  }

  private async uploadSegment(through: number): Promise<void> {
    if (this.recovery) this.trace.batchOutcome = "pending";
    const abort = new AbortController();
    const began = Date.now();
    const generation = ++this.segmentGeneration;
    const owned = () => this.segment?.generation === generation && !this.ending && !this.ended;
    this.segment = { abort, generation };
    const timer = window.setTimeout(() => abort.abort(), DICTATION_SEGMENT_MS);
    try {
      const form = new FormData(); form.append("file", this.wav(through), "dictation.wav"); form.append("language", this.callbacks.language);
      const response = await fetch("/api/transcribe", { method: "POST", body: form, signal: abort.signal });
      if (!owned()) return;
      const result = await batchResult(response);
      if (!owned()) return;
      if ("failure" in result || abort.signal.aborted) throw new Error("Segment unavailable");
      const { text } = result;
      if (!text && (this.recovery || this.callbacks.hasPartial())) throw new Error("Missing transcription");
      const pending = this.recovery;
      this.recovery = null;
      this.segment = null;
      this.confirmed();
      this.trim(through);
      // A silent segment transcribes to nothing and is simply confirmed.
      if (text) { this.trace.finalSegments++; this.trace.commits++; this.callbacks.commit(text); }
      if (pending || this.batchThrough === through) {
        this.callbacks.recognizing?.(false);
        this.trace.batchOutcome = "ok";
        this.callbacks.partial("");
      }
      publishDictationTrace(this.trace);
      if (pending) {
        const ws = this.ws;
        for (const frame of pending.frames) {
          if (!ws || this.ws !== ws) break;
          this.onSonioxFrame(frame.data, frame.sent);
        }
      }
    } catch {
      if (!owned()) return;
      this.segment = null;
      if (this.recovery || this.batchThrough === through) {
        this.trace.batchOutcome = abort.signal.aborted ? "deadline" : "error";
        if (this.recovery) {
          this.retry(() => void this.uploadSegment(through), began, true);
          return;
        }
        this.callbacks.recognizing?.(false);
      }
      this.retry(() => this.maybeSegment(), began);
    } finally { window.clearTimeout(timer); }
  }

  private recover(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.ended) return Promise.resolve();
    // Retire callbacks before close or the first await. Every failure gets one upload.
    this.ending = true;
    this.stopInput(); this.clearConnect(); this.clearRetry();
    // An unfinished segment is uploaded again inside the whole retained audio; its late answer is ignored.
    this.cancelSegment();
    this.setReconnecting(false);
    if (this.drainTimer !== null) window.clearTimeout(this.drainTimer);
    this.drainTimer = null;
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch { /* Retired. */ }
    if (this.trace.connectOutcome === "pending") this.trace.connectOutcome = "error";
    if (this.trace.drainOutcome === "pending") this.trace.drainOutcome = "error";
    this.callbacks.partial(""); this.callbacks.busy();
    this.trace.path = this.trace.path === "live" || this.trace.path === "live-batch" ? "live-batch" : "batch";
    if (this.trace.provider === "pending") this.trace.provider = "batch";
    this.trace.batchOutcome = "pending";
    publishDictationTrace(this.trace);
    this.stopPromise = this.upload();
    return this.stopPromise;
  }
  private async upload(): Promise<void> {
    if (!this.trace.bufferedSamples) { this.trace.batchOutcome = "ok"; this.finish(""); return; }
    const abort = new AbortController(); this.batchAbort = abort;
    // A Soniox close during live Stop shares the original drain deadline. An OpenAI Stop that
    // did not drain, by close or by deadline, gets one bounded upload for its unreleased turns.
    const allowance = this.drainDeadlineAt === null ? DICTATION_BATCH_MS
      : this.openAi || this.drainExpired ? DICTATION_TAIL_BATCH_MS : Math.max(0, this.drainDeadlineAt - Date.now());
    const timer = window.setTimeout(() => { this.trace.batchOutcome = "deadline"; abort.abort(); this.finish(null, "recovery", "deadline"); }, allowance);
    try {
      const form = new FormData(); form.append("file", this.wav(), "dictation.wav"); form.append("language", this.callbacks.language);
      const response = await fetch("/api/transcribe", { method: "POST", body: form, signal: abort.signal });
      if (this.ended) return;
      const result = await batchResult(response);
      if (this.ended) return;
      if ("failure" in result) {
        this.trace.batchOutcome = "error";
        this.finish(null, "recovery", result.failure);
        return;
      }
      const { text } = result;
      // After the provider confirmed earlier audio, a silent tail is simply the end of the speech.
      const complete = text !== "" || (this.trace.commits > 0 && !this.callbacks.hasPartial());
      this.trace.batchOutcome = complete ? "ok" : "error";
      if (text) { this.trace.finalSegments++; this.trace.commits++; }
      if (complete) this.finish(text);
      else this.finish(null, "recovery", "noSpeech");
    } catch {
      if (!this.ended) { this.trace.batchOutcome = "error"; this.finish(null, "recovery", "network"); }
    } finally { window.clearTimeout(timer); this.batchAbort = null; }
  }
  /** The retained audio from the seam up to `through` (all of it by default) as a 16-bit mono WAV
   * at no more than the upload rate, so the whole retry span stays inside the route's size limit. */
  private wav(through = Number.POSITIVE_INFINITY): Blob {
    const parts: Int16Array[] = [];
    let at = this.baseSample;
    for (const chunk of this.chunks) {
      if (at >= through) break;
      const count = Math.min(chunk.length, through - at);
      parts.push(count === chunk.length ? chunk : chunk.subarray(0, count));
      at += count;
    }
    return dictationWav(parts, this.ctx.sampleRate);
  }
  private finish(text: string | null, issue?: DictationIssue, failure?: BatchFailure): void {
    if (this.ended) return;
    if (text === "" && this.callbacks.hasPartial()) {
      text = null;
      failure = "noSpeech";
    }
    const unrecognized = (this.endSample - this.baseSample) / this.ctx.sampleRate;
    this.ended = true; this.stopInput(); this.clearConnect(); this.clearRetry();
    this.cancelSegment();
    this.setReconnecting(false);
    if (this.drainTimer !== null) window.clearTimeout(this.drainTimer); this.drainTimer = null;
    const ws = this.ws; this.ws = null;
    if (ws) { try { ws.close(1000); } catch { /* Closed. */ } }
    this.trace.endedAt = Date.now();
    this.trace.outcome = this.discarded ? "discarded" : text === null ? "incomplete"
      : this.limit ? "buffer-limit" : this.exhausted ? "reconnect-limit" : "complete";
    publishDictationTrace(this.trace);
    this.chunks = [];
    // Words already confirmed are in the draft; a stop without the rest says why.
    // A recovered text never claims a loss, and a lost one never claims recovery.
    if (this.discarded) { this.callbacks.done(text, issue); return; }
    if (text !== null) { this.callbacks.done(text, this.limit ? "buffer" : undefined); return; }
    this.callbacks.done(null, issue ?? "recovery", unrecognized, failure);
  }
  /** Retire the early capture when handing ownership to ElevenLabs, whose socket captures on its own. */
  release(): boolean {
    if (!this.active || this.trace.capturedSamples) return false;
    this.ended = true; this.chunks = [];
    this.input.close();
    return true;
  }
  discard(): void {
    if (this.ended) return;
    this.discarded = true;
    this.batchAbort?.abort();
    this.finish(null);
  }
}

/** 16-bit mono PCM as a WAV at no more than the upload rate, so the whole retry span stays inside the route's size limit. */
export function dictationWav(parts: readonly Int16Array[], sampleRate: number): Blob {
  const factor = Math.max(1, Math.floor(sampleRate / DICTATION_UPLOAD_SAMPLE_RATE));
  const rate = Math.round(sampleRate / factor);
  const body = factor === 1 ? parts.map(part => part.slice()) : [averageDown(parts, factor)];
  const bytes = body.reduce((sum, part) => sum + part.length, 0) * DICTATION_BYTES_PER_SAMPLE;
  const header = new ArrayBuffer(44); const view = new DataView(header);
  const tag = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  tag(0, "RIFF"); view.setUint32(4, 36 + bytes, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, bytes, true);
  return new Blob([header, ...body.map(part => part.buffer as ArrayBuffer)], { type: "audio/wav" });
}

/** Averages each run of `factor` samples into one: a box low-pass ahead of the decimation. */
function averageDown(parts: readonly Int16Array[], factor: number): Int16Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Int16Array(Math.floor(total / factor));
  let sum = 0; let count = 0; let index = 0;
  for (const part of parts) {
    for (const sample of part) {
      sum += sample; count++;
      if (count === factor) { if (index < out.length) out[index++] = Math.round(sum / factor); sum = 0; count = 0; }
    }
  }
  return out;
}
