import { DictationInput } from "./dictationInput";
import { applySonioxFrame, sonioxLiveInitialState, sonioxStartRequest, SONIOX_FINALIZE_MESSAGE, SONIOX_LIVE_WS_URL } from "./sonioxLive";
import { DICTATION_RETIRE_LIMIT, publishDictationTrace, type DictationRetireReason, type DictationTrace } from "./dictationTrace";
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
import type { TranscriptionLanguage } from "./languages";

export { DICTATION_CONNECT_MS, DICTATION_PROBE_MS, DICTATION_STALL_MS, DICTATION_TOKEN_MS } from "./dictationBuffer";
export const DICTATION_DRAIN_MS = 8_000;
export const DICTATION_BATCH_MS = 120_000;
/** The buffer at the 16 kHz capture rate: every sample of the retry span, never evicted. */
export const DICTATION_BUFFER_SAMPLES = dictationBufferSamples(16_000);
const MAX_SOCKET_BYTES = 256 * 1024;
/* Batch segments end in the quietest 100 ms of their last ten seconds. */
const SEGMENT_SEARCH_SECONDS = 10;
const SEGMENT_WINDOW_SECONDS = 0.1;

/** Why dictation stopped early. "reconnect" recovered the retained audio after the
 * retry budget ran out; "reconnect-lost" ran out of budget and could not recover it. */
export type DictationIssue = "tail" | "recovery" | "buffer" | "reconnect" | "reconnect-lost";

export interface DictationSessionCallbacks {
  partial(text: string): void;
  commit(text: string, language?: TranscriptionLanguage): void;
  done(text: string | null, issue?: DictationIssue): void;
  busy(): void;
  /** True while a dropped connection or a failed segment upload is being retried. */
  reconnecting?(active: boolean): void;
  /** A fresh single-use live token for a reconnect; null when none could be minted. */
  token?(): Promise<string | null>;
  language: TranscriptionLanguage;
}

/**
 * One owner from microphone grant through live drain or one batch recovery.
 *
 * Audio stays in `chunks` from the last sample the provider confirmed (a live
 * endpoint commit, a pause it finalised or a transcribed batch segment) to the
 * newest one, so it is bounded by unconfirmed audio, never by recording length. A live
 * connection that drops, errors or stalls is replaced with backoff for up to
 * DICTATION_RECONNECT_MS; each new connection receives the retained audio from
 * that seam once, in order, so no sample is lost and no confirmed one is sent
 * twice. Batch recordings upload in segments, retried on the same budget. Once
 * the budget is spent the recording stops and the retained audio is recovered
 * through one batch upload.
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
  private ws: WebSocket | null = null;
  private connectTimer: number | null = null;
  private drainTimer: number | null = null;
  private drainDeadlineAt: number | null = null;
  private batchAbort: AbortController | null = null;
  private inputStopped = false;
  private ending = false;
  private ended = false;
  private limit = false;
  private exhausted = false;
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
  /** When the finalize probe went to a connection that had stopped answering. */
  private probeAt: number | null = null;
  /** When the current live attempt began opening its socket. */
  private attemptAt = 0;
  private socketOpen = false;
  /** When the socket's send buffer filled and sending paused. */
  private blockedSince: number | null = null;
  private segment: { abort: AbortController; generation: number } | null = null;
  private segmentGeneration = 0;

  constructor(private stream: MediaStream, private trace: DictationTrace, private callbacks: DictationSessionCallbacks,
    ctx: AudioContext, worklet: AudioWorkletNode | null) {
    this.ctx = ctx;
    this.capacity = dictationBufferSamples(ctx.sampleRate);
    this.trace.sampleRate = ctx.sampleRate;
    this.input = new DictationInput(ctx, stream, worklet, chunk => {
      if (this.inputStopped || this.ended) return;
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
    this.limit = true;
    void this.recover();
  }

  get active(): boolean { return !this.stopRequested && !this.ending && !this.ended; }
  useBatch(): void { if (this.active) { this.mode = "batch"; this.trace.path = "batch"; this.trace.provider = "batch"; publishDictationTrace(this.trace); this.maybeSegment(); } }
  connect(token: string): void {
    if (!this.active) return;
    this.mode = "live";
    this.trace.path = "live"; this.trace.provider = "soniox";
    this.open(token);
  }

  /** Opens one live connection that starts at the confirmed seam and resends everything retained after it. */
  private open(token: string): void {
    this.trace.connectOutcome = "pending";
    this.streamBase = this.baseSample; this.sentSample = this.baseSample; this.sentChunks = 0;
    this.state = sonioxLiveInitialState();
    this.unansweredSince = null; this.blockedSince = null; this.probeAt = null; this.socketOpen = false;
    const began = Date.now();
    this.attemptAt = began;
    try {
      const ws = new WebSocket(SONIOX_LIVE_WS_URL);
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
        try { ws.send(JSON.stringify(sonioxStartRequest({ token, sampleRate: this.ctx.sampleRate }))); this.flush(); }
        catch { this.trace.closeReason = "error"; this.lost("send-failed"); }
        publishDictationTrace(this.trace);
      });
      ws.addEventListener("message", event => {
        if (this.ended || this.ws !== ws) return;
        this.unansweredSince = null; this.probeAt = null;
        const update = applySonioxFrame(this.state, event.data);
        if (!update) return;
        if (update.error) {
          this.trace.closeReason = "error";
          if (update.errorCode !== undefined) this.trace.providerErrorCode = update.errorCode;
          this.lost(update.errorKind === "identity" ? "identity" : update.errorKind === "limit" ? "frame-limit" : "provider-error");
          return;
        }
        this.state = update.state;
        this.trace.finalSegments += update.finalSegments;
        this.trace.replayedFinals += update.replayedFinals;
        this.answered();
        if (update.commit) {
          // Missing identities cannot safely advance the recovery seam. Resend the retained audio.
          const end = update.state.committedThroughMs;
          const through = end === undefined ? undefined : this.streamBase + Math.floor(end * this.ctx.sampleRate / 1000);
          if (!update.stableCommit || through === undefined || through > this.sentSample) { this.trace.closeReason = "error"; this.lost("identity"); return; }
          this.trace.commits += update.segments;
          this.confirmed();
          this.trim(through);
          this.callbacks.commit(update.commit, update.language);
          publishDictationTrace(this.trace);
        }
        // With no final word pending, the audio the provider has finalised holds
        // nothing unconfirmed: a pause moves the seam on, so silence is never
        // retained and a long one cannot fill the buffer.
        if (update.finalAudioMs !== undefined && !update.state.finalText.trim()) {
          const through = Math.min(this.sentSample, this.streamBase + Math.floor(update.finalAudioMs * this.ctx.sampleRate / 1000));
          if (through > this.baseSample) { this.confirmed(); this.trim(through); }
        }
        this.callbacks.partial(update.liveText);
        if (update.finished) {
          // The provider ended the stream on its own (its session cap): continue on a new one.
          if (!this.inputStopped) { this.lost("provider-finished"); return; }
          this.trace.drainOutcome = "ok";
          this.finish("");
        }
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
        ws.send(chunk.slice().buffer);
        this.trace.sentSamples += chunk.length;
        this.sentSample += chunk.length;
        this.sentChunks++;
        progressed = true;
        this.unansweredSince ??= Date.now();
      }
      this.blockedSince = null;
    } catch { this.trace.closeReason = "error"; this.lost("send-failed"); }
  }

  /**
   * A connection that takes nothing, or answers nothing even when asked, is replaced like a dropped one.
   * Soniox documents no reply cadence, and it may stay quiet through a pause. So a quiet spell alone
   * proves nothing: after it the connection is sent `finalize`, which Soniox always answers with a
   * `<fin>` marker, and only a probe left unanswered for DICTATION_PROBE_MS is a stall.
   */
  private checkStall(): void {
    const ws = this.ws;
    if (!ws || this.inputStopped) return;
    const now = Date.now();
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
    this.outageAt = null; this.spentMs = 0; this.attempt = 0;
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
    this.flush();
    // Audio still held back by a full socket is recovered through the batch route.
    if (this.mode !== "live" || this.ws?.readyState !== WebSocket.OPEN || this.sentChunks < this.chunks.length) { void this.recover(); return; }
    this.trace.drainOutcome = "pending";
    this.drainDeadlineAt = Date.now() + DICTATION_DRAIN_MS;
    this.drainTimer = window.setTimeout(() => {
      this.trace.drainOutcome = "deadline";
      this.finish(null, "tail");
    }, DICTATION_DRAIN_MS);
    publishDictationTrace(this.trace);
    try { this.ws.send(""); } catch { void this.recover(); }
  }

  /** The live connection is gone or unusable: retire it and retry on the budget, keeping every retained sample. */
  private lost(reason: DictationRetireReason): void {
    if (this.ending || this.ended) return;
    if (this.trace.retireReasons.length < DICTATION_RETIRE_LIMIT) this.trace.retireReasons.push(reason);
    // The failure began when this attempt started, if its socket never opened, or else
    // when the connection last went quiet or stopped taking audio, not when it was noticed.
    const now = Date.now();
    const began = this.socketOpen ? Math.min(now, this.unansweredSince ?? now, this.blockedSince ?? now) : this.attemptAt;
    // A Stop already draining keeps its deadline and recovers what it has.
    if (this.inputStopped) { void this.recover(); return; }
    this.clearConnect();
    if (this.trace.connectOutcome === "pending") this.trace.connectOutcome = "error";
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch { /* Retired. */ }
    this.unansweredSince = null; this.blockedSince = null; this.probeAt = null;
    if (!this.callbacks.token) { this.fallBack(); return; }
    this.retry(() => void this.reconnect(), began);
  }

  /** Schedules `run` after the next backoff, or stops and recovers once the budget is spent.
   * `began` is when the failing attempt or stall started; the outage counts from there, so the
   * time it took to notice the failure is spent from the budget and never from the buffer. */
  private retry(run: () => void, began = Date.now()): void {
    this.clearRetry();
    const now = Date.now();
    this.outageAt ??= Math.min(now, began);
    const remaining = DICTATION_RECONNECT_MS - this.spentMs - (now - this.outageAt);
    if (remaining <= 0) { this.exhausted = true; void this.recover(); return; }
    this.setReconnecting(true);
    this.trace.reconnects++;
    publishDictationTrace(this.trace);
    const delay = reconnectDelay(this.attempt++, remaining);
    const generation = this.retryGeneration;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (generation === this.retryGeneration && this.active) run();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    const generation = this.retryGeneration;
    let token: string | null = null;
    try { token = await this.callbacks.token!(); } catch { token = null; }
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
    if (this.mode !== "batch" || this.segment || this.retryTimer !== null || !this.active || this.inputStopped) return;
    const rate = this.ctx.sampleRate;
    const length = DICTATION_UNCONFIRMED_SECONDS * rate;
    if (this.trace.bufferedSamples < length) return;
    const cut = quietestCut(this.chunks, length - SEGMENT_SEARCH_SECONDS * rate, length, SEGMENT_WINDOW_SECONDS * rate);
    void this.uploadSegment(this.baseSample + cut);
  }

  private async uploadSegment(through: number): Promise<void> {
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
      const json = await response.json() as { text?: unknown };
      if (!owned()) return;
      if (!response.ok || typeof json.text !== "string") throw new Error("Segment unavailable");
      this.segment = null;
      this.confirmed();
      this.trim(through);
      // A silent segment transcribes to nothing and is simply confirmed.
      const text = json.text.trim();
      if (text) { this.trace.finalSegments++; this.trace.commits++; this.callbacks.commit(text); }
      publishDictationTrace(this.trace);
    } catch {
      if (!owned()) return;
      this.segment = null;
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
    this.segment?.abort.abort(); this.segment = null;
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
    // A close during live Stop shares the original drain deadline.
    const allowance = this.drainDeadlineAt === null ? DICTATION_BATCH_MS : Math.max(0, this.drainDeadlineAt - Date.now());
    const timer = window.setTimeout(() => { this.trace.batchOutcome = "deadline"; abort.abort(); this.finish(null, "recovery"); }, allowance);
    try {
      const form = new FormData(); form.append("file", this.wav(), "dictation.wav"); form.append("language", this.callbacks.language);
      const response = await fetch("/api/transcribe", { method: "POST", body: form, signal: abort.signal });
      if (this.ended) return;
      const json = await response.json() as { text?: unknown };
      if (this.ended) return;
      if (!response.ok || typeof json.text !== "string") throw new Error("Batch unavailable");
      const text = json.text.trim();
      // After the provider confirmed earlier audio, a silent tail is simply the end of the speech.
      const complete = text !== "" || this.baseSample > 0;
      this.trace.batchOutcome = complete ? "ok" : "error";
      if (text) { this.trace.finalSegments++; this.trace.commits++; }
      this.finish(complete ? text : null, complete ? undefined : "recovery");
    } catch {
      if (!this.ended) { this.trace.batchOutcome = "error"; this.finish(null, "recovery"); }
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
    const factor = Math.max(1, Math.floor(this.ctx.sampleRate / DICTATION_UPLOAD_SAMPLE_RATE));
    const rate = Math.round(this.ctx.sampleRate / factor);
    const body = factor === 1 ? parts.map(part => part.slice()) : [averageDown(parts, factor)];
    const bytes = body.reduce((sum, part) => sum + part.length, 0) * DICTATION_BYTES_PER_SAMPLE;
    const header = new ArrayBuffer(44); const view = new DataView(header);
    const tag = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
    tag(0, "RIFF"); view.setUint32(4, 36 + bytes, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, bytes, true);
    return new Blob([header, ...body.map(part => part.buffer as ArrayBuffer)], { type: "audio/wav" });
  }
  private finish(text: string | null, issue?: DictationIssue): void {
    if (this.ended) return;
    this.ended = true; this.stopInput(); this.clearConnect(); this.clearRetry();
    this.segment?.abort.abort(); this.segment = null;
    this.setReconnecting(false);
    if (this.drainTimer !== null) window.clearTimeout(this.drainTimer); this.drainTimer = null;
    const ws = this.ws; this.ws = null;
    if (ws) { try { ws.close(1000); } catch { /* Closed. */ } }
    this.trace.endedAt = Date.now();
    this.trace.outcome = this.discarded ? "discarded" : text === null ? "incomplete"
      : this.exhausted ? "reconnect-limit" : this.limit ? "buffer-limit" : "complete";
    publishDictationTrace(this.trace);
    this.chunks = [];
    // Words already confirmed are in the draft; the stop says why it happened.
    // A recovery that failed after the budget ran out says so; it never claims recovered text.
    this.callbacks.done(text, this.discarded ? issue : this.exhausted ? (text === null ? "reconnect-lost" : "reconnect")
      : this.limit && text !== null ? "buffer" : issue);
  }
  /** Retire the early capture when handing ownership to another live provider. */
  release(observe?: (samples: number) => void): boolean {
    if (!this.active || this.trace.capturedSamples) return false;
    this.ended = true; this.chunks = [];
    if (observe) this.input.observe(observe);
    else this.stopObservation();
    return true;
  }
  /** End the counter-only observation retained by a WebRTC handoff. */
  stopObservation(): void {
    // A refused handoff leaves the same processor recording the batch clip.
    if (!this.ended) return;
    this.input.close();
  }
  discard(): void {
    if (this.ended) return;
    this.discarded = true;
    this.batchAbort?.abort();
    this.finish(null);
  }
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
