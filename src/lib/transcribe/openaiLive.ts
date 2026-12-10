import { TRANSCRIPTION_LANGUAGES } from "./languages";

/**
 * OpenAI realtime transcription over a browser WebSocket, kept pure so the
 * recorder stays a thin transport and the protocol is testable without a
 * socket. Documented contract (developers.openai.com/api/docs/guides/realtime-transcription):
 *
 *  - the client opens `wss://api.openai.com/v1/realtime?intent=transcription`
 *    (no model parameter). A browser authenticates with the short-lived client
 *    secret the token route minted, sent as the `openai-insecure-api-key.<secret>`
 *    subprotocol beside `realtime`; the account key never leaves the server;
 *  - audio goes up as `input_audio_buffer.append` events carrying base64 mono
 *    PCM16 at 24 kHz. `gpt-live-transcribe` has no server VAD, so the client
 *    sends `input_audio_buffer.commit` at the end of each turn;
 *  - the server answers `input_audio_buffer.committed` with the new item id,
 *    streams `conversation.item.input_audio_transcription.delta` while the
 *    speech is heard, and sends one `…completed` with the final transcript
 *    per committed item. Completions of different turns can arrive out of
 *    order, so they are matched by `item_id`.
 *
 * A WebSocket replaces the WebRTC transport because it can send the PCM the
 * recorder captured before the client secret arrived: WebRTC takes only the
 * live microphone track.
 */

export const OPENAI_LIVE_WS_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
export const OPENAI_LIVE_MODEL = "gpt-live-transcribe";
/** The only PCM rate the realtime input accepts. */
export const OPENAI_LIVE_SAMPLE_RATE = 24_000;
/** Subprotocols a browser WebSocket presents; the secret is the only credential in them. */
export function openAiLiveProtocols(secret: string): string[] {
  return ["realtime", `openai-insecure-api-key.${secret}`];
}

/** The transcription session the token route mints and the browser confirms on open. */
export function openAiTranscriptionSession() {
  return {
    type: "transcription" as const,
    audio: { input: {
      format: { type: "audio/pcm" as const, rate: OPENAI_LIVE_SAMPLE_RATE },
      transcription: { model: OPENAI_LIVE_MODEL, languages: [...TRANSCRIPTION_LANGUAGES], delay: "low" as const },
      turn_detection: null,
    } },
  };
}
export const openAiSessionUpdate = () => ({ type: "session.update" as const, session: openAiTranscriptionSession() });
export const openAiCommitEvent = () => ({ type: "input_audio_buffer.commit" as const });

/** One `input_audio_buffer.append` frame for 24 kHz PCM16. */
export function openAiAppendFrame(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  // Bounded argument lists: a long replay chunk must not overflow the call stack.
  for (let i = 0; i < bytes.length; i += 0x2000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return JSON.stringify({ type: "input_audio_buffer.append", audio: btoa(binary) });
}

/**
 * Streaming linear-interpolation resampler for PCM16. Positions are exact
 * integers in units of 1/`up` input sample and carry across chunks, so a
 * stream resampled in pieces equals the stream resampled whole. A fresh
 * instance starts each connection, because every connection's audio starts
 * at the confirmed seam.
 */
export class PcmResampler {
  /** Each output sample advances `down` / `up` input samples. */
  private readonly down: number;
  private readonly up: number;
  /** Position of the next output sample relative to the next chunk's first sample; never below -up. */
  private position = 0;
  private previous: number | null = null;

  constructor(readonly from: number, readonly to: number) {
    const source = Math.max(1, Math.round(from)); const target = Math.max(1, Math.round(to));
    const divisor = gcd(source, target);
    this.down = source / divisor; this.up = target / divisor;
  }

  push(input: Int16Array): Int16Array {
    if (this.down === this.up || !input.length) return input;
    const last = input.length - 1;
    const sample = (index: number) => index < 0 ? (this.previous ?? input[0]) : input[index];
    const out: number[] = [];
    let position = this.position;
    for (; position <= last * this.up; position += this.down) {
      const index = Math.floor(position / this.up);
      const remainder = position - index * this.up;
      const left = sample(index);
      const right = index < last ? sample(index + 1) : left;
      out.push(Math.round(left + (right - left) * remainder / this.up));
    }
    this.position = position - input.length * this.up;
    this.previous = input[last];
    return Int16Array.from(out);
  }
}
function gcd(a: number, b: number): number { while (b) [a, b] = [b, a % b]; return a; }

/** A turn ends after this much quiet that follows speech. */
export const OPENAI_PAUSE_MS = 700;
/** Audio with no speech is still committed this often, so silence never stays retained. */
export const OPENAI_SILENT_TURN_MS = 10_000;
/** A turn with no pause is committed at this length so retained audio stays bounded. */
export const OPENAI_MAX_TURN_MS = 30_000;
/** OpenAI refuses a commit of less audio than this. */
export const OPENAI_MIN_TURN_MS = 100;
/** The same minimum in the 24 kHz samples actually sent: resampling 100 ms of
 * capture can yield one sample short of it, and that commit would be refused. */
export const OPENAI_MIN_COMMIT_SAMPLES = OPENAI_LIVE_SAMPLE_RATE * OPENAI_MIN_TURN_MS / 1000;
const WINDOW_MS = 100;
/** Mean absolute level, in PCM16 units, that counts as speech (about 2 % of full scale). */
const SPEECH_LEVEL = 650;
/** Below this, or a quarter of the turn's loudest window, a window is quiet. */
const QUIET_LEVEL = 330;

/**
 * Client-side turn detection for a model without server VAD. It sees the
 * capture-rate samples exactly as they are sent, in 100 ms windows, and says
 * when everything sent so far should be committed: at a pause after speech,
 * after ten seconds with no speech, or after thirty seconds without a pause.
 * Whether a commit is large enough is judged on the 24 kHz samples actually
 * transmitted, which is what OpenAI measures.
 */
export class OpenAiTurns {
  private readonly window: number;
  private samples = 0;
  private sent = 0;
  private windowSum = 0;
  private windowFill = 0;
  private peak = 0;
  private speech = false;
  private quiet = 0;

  constructor(private readonly rate: number) { this.window = Math.max(1, Math.round(rate * WINDOW_MS / 1000)); }

  /** Capture-rate samples sent since the last commit. */
  get length(): number { return this.samples; }
  /** 24 kHz samples transmitted since the last commit. */
  get transmitted(): number { return this.sent; }
  /** True once the transmitted turn holds enough audio for OpenAI to accept a commit. */
  get committable(): boolean { return this.sent >= OPENAI_MIN_COMMIT_SAMPLES; }
  /** True when any part of the turn, including an unfinished last window, reached speech level.
   * Only a turn that is false here may be confirmed without words when OpenAI refuses it. */
  get voiced(): boolean { return this.speech || (this.windowFill > 0 && this.windowSum / this.windowFill >= SPEECH_LEVEL); }

  /** Feeds capture-rate samples just sent as `transmitted` 24 kHz samples; true when the turn should be committed now. */
  push(chunk: Int16Array, transmitted: number): boolean {
    for (const value of chunk) {
      this.windowSum += Math.abs(value);
      if (++this.windowFill < this.window) continue;
      const level = this.windowSum / this.window;
      this.windowSum = 0; this.windowFill = 0;
      this.peak = Math.max(this.peak, level);
      if (level >= SPEECH_LEVEL) this.speech = true;
      this.quiet = level < Math.max(QUIET_LEVEL, this.peak / 4) ? this.quiet + this.window : 0;
    }
    this.samples += chunk.length;
    this.sent += transmitted;
    if (!this.committable) return false;
    return (this.speech && this.quiet >= this.ms(OPENAI_PAUSE_MS))
      || (!this.speech && this.samples >= this.ms(OPENAI_SILENT_TURN_MS))
      || this.samples >= this.ms(OPENAI_MAX_TURN_MS);
  }

  reset(): void {
    this.samples = 0; this.sent = 0; this.windowSum = 0; this.windowFill = 0; this.peak = 0; this.speech = false; this.quiet = 0;
  }

  private ms(value: number): number { return Math.round(this.rate * value / 1000); }
}

/** Browser-safe transcript state: completion order may differ from item order. */
export interface OpenAiTranscriptItem { id: string; text: string; complete: boolean }
export interface OpenAiTranscript { items: OpenAiTranscriptItem[] }
export function reduceOpenAiTranscript(state: OpenAiTranscript, value: unknown): OpenAiTranscript {
  if (!value || typeof value !== "object") return state;
  const event = value as Record<string, unknown>;
  const complete = event.type === "conversation.item.input_audio_transcription.completed";
  if (!complete && event.type !== "conversation.item.input_audio_transcription.delta") return state;
  const text = complete ? event.transcript : event.delta;
  if (typeof event.item_id !== "string" || typeof text !== "string") return state;
  const items = state.items.slice();
  const index = items.findIndex(item => item.id === event.item_id);
  const item = index < 0 ? { id: event.item_id, text: "", complete: false } : items[index];
  if (item.complete) return state;
  const next = { id: item.id, text: complete ? text : item.text + text, complete };
  if (index < 0) items.push(next); else items[index] = next;
  return { items };
}
/** The heard words in spoken order: items named in `order` (commit order) first,
 * then items no commit names yet, which belong to later turns, in arrival order. */
export function openAiTranscriptText(state: OpenAiTranscript, order: readonly (string | null)[] = []): string {
  const rank = (id: string) => { const at = order.indexOf(id); return at < 0 ? order.length : at; };
  return state.items.map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item.id) - rank(b.item.id) || a.index - b.index)
    .map(({ item }) => item.text.trim()).filter(Boolean).join(" ");
}
