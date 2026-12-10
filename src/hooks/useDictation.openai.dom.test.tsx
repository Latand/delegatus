import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { dictationTraceSchema } from "@/lib/transcribe/dictationTraceStore";
import { DICTATION_DRAIN_MS } from "@/lib/transcribe/dictationSession";
import { DICTATION_RECONNECT_MS } from "@/lib/transcribe/dictationBuffer";
import { OPENAI_LIVE_WS_URL, openAiSessionUpdate } from "@/lib/transcribe/openaiLive";
import { CAP_SECONDS } from "@/lib/dictationTimer";
import { translate } from "@/lib/i18n/core";
import { invalidateLiveToken, useDictation, type UseDictationResult } from "./useDictation";

/*
 * OpenAI live dictation over the transcription WebSocket. Everything runs on a
 * fixture clock: timers, Date.now and (for the cap) performance.now and the
 * recording interval. The socket, the token route and the batch route are fakes;
 * no request leaves the process.
 */

const dom = new Window();
const saved = new Map<string, PropertyDescriptor | undefined>();
const originalNow = Date.now;
let now = 1_800_000_000_000;
let nextTimer = 0;
const timers = new Map<number, { at: number; run: () => void }>();
const originalWindowTimeout = dom.setTimeout.bind(dom);
const originalWindowClear = dom.clearTimeout.bind(dom);
dom.setTimeout = ((run: () => void, ms = 0) => { const id = ++nextTimer; timers.set(id, { at: now + ms, run }); return id; }) as unknown as typeof dom.setTimeout;
dom.clearTimeout = ((id: number) => { timers.delete(id); }) as unknown as typeof dom.clearTimeout;
Date.now = () => now;
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
/* React commits state outside act on its scheduler's own macrotask. */
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
async function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const entry = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!entry) break;
    now = entry[1].at; timers.delete(entry[0]); entry[1].run(); await tick();
  }
  now = end; await tick();
}
const track = { enabled: true, stop() {} };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
Object.defineProperty(dom.navigator, "mediaDevices", { value: { getUserMedia: async () => stream } });
class AudioFixture {
  static processors: Array<{ onaudioprocess: ((e: unknown) => void) | null; connect(): void; disconnect(): void }> = [];
  static rate = 16000;
  sampleRate = AudioFixture.rate; destination = {};
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createScriptProcessor() { const p = { onaudioprocess: null, connect() {}, disconnect() {} }; AudioFixture.processors.push(p); return p; }
  createAnalyser() { return { frequencyBinCount: 64, getByteFrequencyData() {} }; }
  async close() {}
}
class Socket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1;
  static all: Socket[] = [];
  static get latest(): Socket | undefined { return Socket.all.at(-1); }
  readyState = 0; bufferedAmount = 0; sent: string[] = [];
  constructor(readonly url: string, readonly protocols?: string[]) { super(); Socket.all.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  emit(value: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  drop() { this.readyState = 3; this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "fixture" })); }
  /* The events the client sent, decoded; audio is summarized as its PCM16 samples. */
  events() { return this.sent.map(data => JSON.parse(data) as { type: string; audio?: string }); }
  pcm(): number[] {
    return this.events().filter(event => event.type === "input_audio_buffer.append").flatMap(event => {
      const bytes = Uint8Array.from(atob(event.audio!), c => c.charCodeAt(0));
      return [...new Int16Array(bytes.buffer)];
    });
  }
  commitCount() { return this.events().filter(event => event.type === "input_audio_buffer.commit").length; }
  /* The provider's answer to one commit: the item, its deltas and its final transcript. */
  turn(item: string, final: string, deltas: string[] = []) {
    this.emit({ type: "input_audio_buffer.committed", item_id: item, previous_item_id: null });
    for (const delta of deltas) this.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: item, content_index: 0, delta });
    this.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: item, content_index: 0, transcript: final });
  }
}
/* Built at run time: a literal secret-shaped value reads as a credential to the publication gate. */
const SECRET = ["client", "secret", "fixture"].join("-");
const requests: string[] = [];
const uploads: File[] = [];
const traces: Record<string, unknown>[] = [];
let tokenAnswer: () => Promise<Response> = async () => Response.json({ provider: "openai", token: SECRET });
let batchAnswer: () => Response = () => Response.json({ text: "recovered tail" });
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  const target = String(url);
  if (target.endsWith("/diagnostics")) { traces.push(dictationTraceSchema.parse(JSON.parse(String(init?.body)))); return new Response(null, { status: 204 }); }
  requests.push(target);
  if (target.endsWith("/token")) return tokenAnswer();
  if (target.endsWith("/backend")) return Response.json({ backend: "openai" });
  if (target.endsWith("/transcribe")) { uploads.push((init!.body as FormData).get("file") as File); return batchAnswer(); }
  throw new Error("Unexpected fixture request");
}) as typeof fetch;
for (const [key, value] of Object.entries({ window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, Node: dom.Node, requestAnimationFrame: () => 1, cancelAnimationFrame() {}, AudioContext: AudioFixture, WebSocket: Socket, fetch: fakeFetch })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
let root: Root | undefined;
let current: UseDictationResult;
const commits: string[] = []; const unclaimed: string[] = []; const errors: string[] = []; const shown: string[] = [];
function Harness() {
  const result = useDictation({ onError: e => errors.push(e), onLiveCommit: text => commits.push(text), onUnclaimedText: text => unclaimed.push(text) });
  useLayoutEffect(() => { current = result; if (result.liveText && shown.at(-1) !== result.liveText) shown.push(result.liveText); });
  return null;
}
function mount() {
  invalidateLiveToken(); AudioFixture.processors = []; AudioFixture.rate = 16000; Socket.all = [];
  requests.length = uploads.length = traces.length = commits.length = unclaimed.length = errors.length = shown.length = 0;
  tokenAnswer = async () => Response.json({ provider: "openai", token: SECRET }); batchAnswer = () => Response.json({ text: "recovered tail" });
  const host = dom.document.createElement("div"); dom.document.body.append(host); root = createRoot(host as unknown as HTMLElement); flushSync(() => root!.render(<Harness />));
}
function audio(samples = 1600, value = 0.25) {
  const p = AudioFixture.processors.at(-1); expect(p).toBeDefined();
  p!.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(samples).fill(value) } });
}
/* 400 ms of speech, then the 700 ms pause that ends the turn: the client commits it with the last chunk. */
function phrase(value = 0.25) { for (let i = 0; i < 4; i++) audio(1600, value); for (let i = 0; i < 7; i++) audio(1600, 0); }
/* The hook speaks the active UI locale; either shipped language is the same message. */
const message = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
  (["en", "uk"] as const).map(locale => translate(locale, key, params));
const resampled = (samples: number) => Math.floor((samples - 1) * 1.5) + 1;
afterEach(() => { flushSync(() => root?.unmount()); root = undefined; timers.clear(); dom.document.body.replaceChildren(); });
afterAll(async () => { await new Promise(resolve => setTimeout(resolve, 20)); Date.now = originalNow; dom.setTimeout = originalWindowTimeout; dom.clearTimeout = originalWindowClear; for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); } });

test("pre-connect audio: speech captured before the secret arrives is sent once, in order, at 24 kHz, before the live audio", async () => {
  mount(); let resolve!: (r: Response) => void; tokenAnswer = () => new Promise(r => { resolve = r; });
  const started = current.start(); await tick();
  audio(1600, 0.25); await advance(100); audio(1600, 0.25); await advance(100); audio(1600, 0.5); await advance(100);
  expect(Socket.all).toHaveLength(0);
  resolve(Response.json({ provider: "openai", token: SECRET })); await started; await tick();
  const ws = Socket.latest!;
  // The secret travels only in the subprotocol; the URL names the transcription intent and nothing else.
  expect(ws.url).toBe(OPENAI_LIVE_WS_URL);
  expect(ws.protocols).toEqual(["realtime", `openai-insecure-api-key.${SECRET}`]);
  expect(requests.some(url => url.includes("openai.com"))).toBe(false);
  expect(ws.sent).toEqual([]);
  audio(1600, 0.5);
  ws.open();
  expect(ws.events()[0]).toEqual(openAiSessionUpdate());
  const replay = ws.pcm();
  expect(replay).toHaveLength(resampled(6400));
  expect(replay[0]).toBe(8191); expect(replay.at(-1)).toBe(16383);
  // Monotone through the step from 0.25 to 0.5: nothing reordered or sent twice.
  expect(replay.every((value, index) => index === 0 || value >= replay[index - 1])).toBe(true);
  audio(1600, 0.75);
  const after = ws.pcm();
  expect(after).toHaveLength(resampled(8000)); expect(after.at(-1)).toBe(24575);
  expect(ws.commitCount()).toBe(0);
  const stopped = current.stop(); await tick();
  expect(ws.commitCount()).toBe(1); ws.turn("item_a", "Привіт");
  expect(await stopped).toBe(""); expect(commits).toEqual(["Привіт"]); expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ provider: "openai", path: "live", capturedSamples: 8000, sentSamples: 8000, outcome: "complete", drainOutcome: "ok" });
});

test("deltas: Ukrainian and Russian phrases with a pause update the text several times before Stop, in item order", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 4; i++) audio(1600, 0.25);
  ws.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_a", delta: "Привіт, " }); await settle();
  ws.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_a", delta: "як справи" }); await settle();
  expect(current.liveText).toBe("Привіт, як справи");
  expect(ws.commitCount()).toBe(0);
  // The pause ends the turn: everything sent so far is committed once.
  for (let i = 0; i < 8; i++) audio(1600, 0);
  expect(ws.commitCount()).toBe(1);
  // The next phrase is heard before the first one's transcript completes.
  for (let i = 0; i < 4; i++) audio(1600, 0.25);
  ws.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_b", delta: "Как дела" }); await settle();
  expect(current.liveText).toBe("Привіт, як справи Как дела");
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item_a", previous_item_id: null });
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", transcript: "Привіт, як справи?" }); await settle();
  expect(commits).toEqual(["Привіт, як справи?"]); expect(current.liveText).toBe("Как дела");
  expect(current.phase).toBe("rec");
  expect(shown).toEqual(["Привіт,", "Привіт, як справи", "Привіт, як справи Как дела", "Как дела"]);
  const stopped = current.stop(); await tick();
  expect(ws.commitCount()).toBe(2);
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item_b", previous_item_id: "item_a" });
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_b", transcript: "Как дела?" });
  expect(await stopped).toBe("");
  expect(commits).toEqual(["Привіт, як справи?", "Как дела?"]);
  expect(errors).toEqual([]); expect(uploads).toHaveLength(0);
  expect(traces.at(-1)).toMatchObject({ provider: "openai", path: "live", finalSegments: 2, commits: 2, outcome: "complete" });
});

test("completed: a repeated completion or a late delta adds nothing, and turns that complete out of order enter the draft in order", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); phrase(); phrase();
  expect(ws.commitCount()).toBe(3);
  ws.turn("item_a", "один");
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", transcript: "один" });
  ws.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_a", delta: "late" });
  expect(commits).toEqual(["один"]);
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item_b", previous_item_id: "item_a" });
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item_c", previous_item_id: "item_b" });
  // The third turn's transcript arrives first; it waits for the second.
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_c", transcript: "три" });
  expect(commits).toEqual(["один"]);
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_b", transcript: "два" });
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_c", transcript: "три" });
  expect(commits).toEqual(["один", "два", "три"]);
  await settle(); expect(current.liveText).toBe("");
  // Every confirmed turn released its audio.
  expect(traces.at(-1)).toMatchObject({ bufferedSamples: 0, finalSegments: 3, commits: 3 });
  expect(ws.commitCount()).toBe(3);
  expect(await current.stop()).toBe(""); expect(commits).toEqual(["один", "два", "три"]); expect(errors).toEqual([]);
});

test("an empty commit OpenAI refuses confirms that turn with no words", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); expect(ws.commitCount()).toBe(1);
  ws.emit({ type: "error", error: { type: "invalid_request_error", code: "input_audio_buffer_commit_empty" } });
  expect(commits).toEqual([]); expect(Socket.all).toHaveLength(1);
  expect(traces.at(-1)).toMatchObject({ bufferedSamples: 0 });
  phrase(); ws.turn("item_b", "далі");
  expect(await current.stop()).toBe(""); expect(commits).toEqual(["далі"]); expect(errors).toEqual([]);
});

test("Stop: the deadline keeps the confirmed draft, reports the missing tail and ignores a late transcript", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); ws.turn("item_a", "kept");
  for (let i = 0; i < 4; i++) audio(1600, 0.25);
  const stopped = current.stop(); await tick(); expect(ws.commitCount()).toBe(2);
  await advance(DICTATION_DRAIN_MS);
  expect(await stopped).toBeNull(); expect(commits).toEqual(["kept"]);
  expect(errors).toHaveLength(1); expect(message("dictation.tailMissing")).toContain(errors[0]);
  expect(traces.at(-1)).toMatchObject({ drainOutcome: "deadline", outcome: "incomplete" });
  ws.turn("item_b", "late"); expect(commits).toEqual(["kept"]);
});

test("Stop: a drop while the last turn transcribes recovers that turn's audio through batch", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); ws.turn("item_a", "kept");
  for (let i = 0; i < 4; i++) audio(1600, 0.5);
  const stopped = current.stop(); await tick(); ws.drop();
  expect(await stopped).toBe("recovered tail"); expect(commits).toEqual(["kept"]);
  // Only the unconfirmed turn is uploaded, at the capture rate.
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 6400 * 2);
  expect(new Int16Array(await uploads[0].arrayBuffer(), 44)[0]).toBe(16383);
});

test("reconnect: an error frame replaces the socket, which receives only the audio after the confirmed turn", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  phrase(); first.turn("item_a", "перше");
  for (let i = 0; i < 4; i++) audio(1600, 0.5);
  first.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_b", delta: "дру" }); await settle();
  expect(current.liveText).toBe("дру");
  first.emit({ type: "error", error: { type: "server_error", code: "server_error" } }); await settle();
  expect(current.reconnecting).toBe(true); expect(current.phase).toBe("rec");
  audio(1600, 0.75);
  await advance(1000); await tick(); await settle();
  const second = Socket.latest!; expect(second).not.toBe(first);
  // The replaced connection's unconfirmed words leave the overlay; the resent audio is heard again.
  expect(current.liveText).toBe("");
  // Each attempt spends a fresh secret from the token route.
  expect(requests.filter(url => url.endsWith("/token"))).toHaveLength(2);
  second.open();
  const resent = second.pcm();
  expect(resent).toHaveLength(resampled(8000));
  expect(resent[0]).toBe(16383); expect(resent.at(-1)).toBe(24575);
  first.turn("item_x", "stale"); expect(commits).toEqual(["перше"]);
  const stopped = current.stop(); await tick(); second.turn("item_c", "друге");
  expect(await stopped).toBe(""); expect(commits).toEqual(["перше", "друге"]); expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ provider: "openai", reconnects: 1, outcome: "complete" });
});

test("fallback: when every socket fails, the retained audio is transcribed through batch once the budget is spent", async () => {
  mount(); await current.start();
  audio(1600, 0.25);
  // Every attempt closes before it opens.
  for (let elapsed = 0; elapsed <= DICTATION_RECONNECT_MS + 1000 && current.phase === "rec"; elapsed += 500) {
    const ws = Socket.latest; if (ws && ws.readyState === 0) ws.drop();
    await advance(500); await settle();
  }
  await settle();
  expect(current.phase).toBe("idle");
  expect(Socket.all.length).toBeGreaterThan(5);
  expect(Socket.all.every(ws => ws.sent.length === 0 && ws.url === OPENAI_LIVE_WS_URL)).toBe(true);
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 1600 * 2);
  expect(unclaimed).toEqual(["recovered tail"]);
  expect(errors).toHaveLength(1);
  expect(message("dictation.reconnectFailed", { seconds: DICTATION_RECONNECT_MS / 1000 })).toContain(errors[0]);
  expect(traces.at(-1)).toMatchObject({ provider: "openai", path: "live-batch", batchOutcome: "ok", outcome: "reconnect-limit" });
});

test("fallback: no OpenAI secret keeps the whole recording on batch", async () => {
  mount(); tokenAnswer = async () => new Response(null, { status: 502 });
  await current.start(); await tick(); audio(1600, 0.25);
  expect(Socket.all).toHaveLength(0);
  expect(await current.stop()).toBe("recovered tail"); expect(uploads).toHaveLength(1);
  expect(traces.at(-1)).toMatchObject({ path: "batch", outcome: "complete" });
});

/* The recording timer reads performance.now() and ticks on window.setInterval. Both
   follow the fixture clock here, so an hour of recording runs in fake time. */
function fakeRecordingClock(): () => void {
  const intervals = new Set<number>();
  const savedInterval = dom.setInterval; const savedClear = globalThis.clearInterval;
  const savedNow = Object.getOwnPropertyDescriptor(performance, "now");
  const schedule = (id: number, run: () => void, ms: number) => {
    timers.set(id, { at: now + ms, run: () => { if (!intervals.has(id)) return; schedule(id, run, ms); run(); } });
  };
  dom.setInterval = ((run: () => void, ms = 0) => { const id = ++nextTimer; intervals.add(id); schedule(id, run, Math.max(1, ms)); return id; }) as unknown as typeof dom.setInterval;
  globalThis.clearInterval = ((id?: number) => { if (typeof id === "number" && intervals.delete(id)) timers.delete(id); else savedClear(id as never); }) as unknown as typeof clearInterval;
  Object.defineProperty(performance, "now", { configurable: true, writable: true, value: () => now });
  return () => {
    dom.setInterval = savedInterval; globalThis.clearInterval = savedClear; intervals.clear();
    if (savedNow) Object.defineProperty(performance, "now", savedNow); else Reflect.deleteProperty(performance, "now");
  };
}

test("an hour: OpenAI live keeps going past 2:01 with a bounded buffer and stops only at 60:00", async () => {
  const restore = fakeRecordingClock();
  try {
    // At 24 kHz the socket carries the capture unchanged, which keeps an hour of fixture audio cheap.
    mount(); const rate = 24_000; AudioFixture.rate = rate;
    await current.start(); const ws = Socket.latest!; ws.open();
    let turns = 0;
    // Answers each commit; audio frames are dropped unparsed so an hour stays cheap.
    const answer = () => {
      const sent = ws.sent.splice(0);
      for (const data of sent) if (data.startsWith('{"type":"input_audio_buffer.commit"')) { turns++; ws.turn(`item_${turns}`, `s${turns}`, [`s${turns}`]); }
    };
    for (let t = 0; t < CAP_SECONDS; t++) {
      // Five seconds of speech, then two of silence; one second per capture chunk.
      audio(rate, t % 7 < 5 ? 0.25 : 0);
      answer();
      if (t === 121) { await settle(); expect(current.phase).toBe("rec"); expect(errors).toEqual([]); expect(uploads).toHaveLength(0); expect(turns).toBeGreaterThan(15); }
      if (t === CAP_SECONDS - 1) { await settle(); expect(current.phase).toBe("rec"); expect(current.capStopped).toBe(false); expect(errors).toEqual([]); }
      await advance(1000);
    }
    await settle();
    // The cap's tick stopped the recording; the last turn drains.
    expect(current.elapsed).toBe(CAP_SECONDS); expect(current.capStopped).toBe(true);
    answer(); await settle();
    expect(current.phase).toBe("idle"); expect(errors).toEqual([]); expect(uploads).toHaveLength(0);
    expect(Socket.all).toHaveLength(1); expect([...commits, ...unclaimed]).toHaveLength(turns);
    expect(traces.at(-1)).toMatchObject({ outcome: "complete", reconnects: 0, capturedSamples: CAP_SECONDS * rate, bufferedSamples: 0 });
    // The retained audio never grew past one turn and the second before its transcript arrived.
    expect((traces.at(-1) as { peakBufferedSamples: number }).peakBufferedSamples).toBeLessThanOrEqual(7 * rate);
  } finally { restore(); }
}, 120_000);
