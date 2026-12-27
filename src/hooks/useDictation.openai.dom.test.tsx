import { fakeAudioSession } from "@/test-helpers/audioSession";
import { setVoiceConnected } from "@/lib/audio/app";
import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { dictationTraceSchema } from "@/lib/transcribe/dictationTraceStore";
import { DICTATION_DRAIN_MS, DICTATION_STALL_MS } from "@/lib/transcribe/dictationSession";
import { DICTATION_RECONNECT_MS } from "@/lib/transcribe/dictationBuffer";
import { OPENAI_LIVE_WS_URL, OPENAI_MIN_COMMIT_SAMPLES, openAiSessionUpdate } from "@/lib/transcribe/openaiLive";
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
  /* The PCM16 samples appended between commit `index` (0 = the start) and the next commit. */
  turnPcm(index: number): number[] {
    const out: number[] = []; let turn = 0;
    for (const event of this.events()) {
      if (event.type === "input_audio_buffer.commit") { turn++; continue; }
      if (turn !== index || event.type !== "input_audio_buffer.append") continue;
      out.push(...new Int16Array(Uint8Array.from(atob(event.audio!), c => c.charCodeAt(0)).buffer));
    }
    return out;
  }
  delta(item: string, delta: string) { this.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: item, content_index: 0, delta }); }
  refuseEmpty() { this.emit({ type: "error", error: { type: "invalid_request_error", code: "input_audio_buffer_commit_empty" } }); }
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
/* The exact words of a lost transcription; the hook speaks the active UI locale, so either shipped language. */
const lostText = (seconds: number, shown: boolean, saved: boolean) => (["en", "uk"] as const).map(locale => [
  translate(locale, "dictation.batchFailed", { status: 503 }),
  translate(locale, "dictation.notRecognized", { seconds }), translate(locale, shown ? "dictation.shownKept" : "dictation.nothingShown"),
  translate(locale, saved ? "dictation.audioSaved" : "dictation.audioNotSaved")].join(" "));
const resampled = (samples: number) => Math.floor((samples - 1) * 1.5) + 1;
afterEach(() => { flushSync(() => root?.unmount()); root = undefined; timers.clear(); dom.document.body.replaceChildren(); });
afterAll(async () => { await new Promise(resolve => setTimeout(resolve, 20)); Date.now = originalNow; dom.setTimeout = originalWindowTimeout; dom.clearTimeout = originalWindowClear; for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); } });

test("audio session covers dictation through microphone stop and survives a call ending", async () => {
  mount();
  const { session, changes, restore } = fakeAudioSession();
  try {
    const started = current.start();
    expect(session.type).toBe("play-and-record");
    await started;
    setVoiceConnected("card", true);
    setVoiceConnected("card", false);
    await tick();
    expect(session.type).toBe("play-and-record");
    Socket.latest!.open();
    const stopped = current.stop();
    expect(session.type).toBe("ambient");
    await stopped;
    await current.start();
    current.discard();
    expect(changes).toEqual(["auto", "play-and-record", "ambient", "play-and-record", "ambient"]);
  } finally { restore(); }
});

test("audio session is released on microphone refusal and discard during permission", async () => {
  mount();
  const { session, changes, restore } = fakeAudioSession();
  const devices = navigator.mediaDevices;
  const original = devices.getUserMedia;
  try {
    devices.getUserMedia = async () => { throw new Error("refused"); };
    await current.start();
    expect(session.type).toBe("ambient");
    let grant!: (stream: MediaStream) => void;
    devices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
    const pending = current.start();
    await tick();
    current.discard();
    expect(session.type).toBe("ambient");
    grant(stream as unknown as MediaStream);
    await pending;
    expect(changes).toEqual(["auto", "play-and-record", "ambient", "play-and-record", "ambient"]);
  } finally { devices.getUserMedia = original; restore(); }
});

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

test("an empty commit OpenAI refuses confirms a silent turn with no words", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  // Ten seconds without speech are committed as one turn.
  for (let i = 0; i < 100; i++) audio(1600, 0);
  expect(ws.commitCount()).toBe(1);
  ws.refuseEmpty();
  expect(commits).toEqual([]); expect(Socket.all).toHaveLength(1);
  expect(traces.at(-1)).toMatchObject({ bufferedSamples: 0 });
  phrase(); ws.turn("item_b", "далі");
  expect(await current.stop()).toBe(""); expect(commits).toEqual(["далі"]); expect(errors).toEqual([]);
});

test("a refused commit of speech keeps its audio: a new socket receives it from the seam and transcribes it", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  phrase(); first.turn("item_a", "перше");
  phrase(0.5); expect(first.commitCount()).toBe(2);
  first.refuseEmpty(); await settle();
  // Nothing was confirmed and nothing left the buffer; the connection is replaced.
  expect(commits).toEqual(["перше"]); expect(current.reconnecting).toBe(true);
  expect(traces.at(-1)).toMatchObject({ bufferedSamples: 11 * 1600 });
  await advance(1000); await tick(); await settle();
  const second = Socket.latest!; expect(second).not.toBe(first);
  second.open();
  expect(second.pcm()).toHaveLength(resampled(11 * 1600)); expect(second.pcm()[0]).toBe(16383);
  expect(second.commitCount()).toBe(1);
  second.turn("item_b", "друге");
  expect(await current.stop()).toBe(""); expect(commits).toEqual(["перше", "друге"]);
  expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
});

test("Stop: a spoken tail under 100 ms is padded with silence to OpenAI's minimum and committed", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); ws.turn("item_a", "перше");
  audio(800, 0.5);
  const stopped = current.stop(); await tick();
  expect(ws.commitCount()).toBe(2);
  const tail = ws.turnPcm(1);
  expect(tail).toHaveLength(OPENAI_MIN_COMMIT_SAMPLES);
  // 50 ms of speech resample to 1,200 samples (the first one interpolates from the pause
  // before it); silence makes up the rest of OpenAI's minimum.
  expect(tail.slice(1, 1200).every(value => value === 16383)).toBe(true);
  expect(tail.slice(1200).every(value => value === 0)).toBe(true);
  ws.turn("item_b", "так");
  expect(await stopped).toBe(""); expect(commits).toEqual(["перше", "так"]);
  expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
});

test("Stop: OpenAI refusing the spoken tail recovers it through batch instead of finishing without it", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); ws.turn("item_a", "перше");
  audio(800, 0.5);
  const stopped = current.stop(); await tick();
  ws.refuseEmpty();
  expect(await stopped).toBe("recovered tail"); expect(commits).toEqual(["перше"]);
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 800 * 2);
  expect(errors).toEqual([]);
});

test("Stop: a socket held open past the drain deadline gives its unreleased turns to one batch upload", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); ws.turn("item_a", "kept");
  for (let i = 0; i < 4; i++) audio(1600, 0.5);
  ws.delta("item_b", "хві"); await settle();
  expect(current.liveText).toBe("хві");
  const stopped = current.stop(); await tick(); expect(ws.commitCount()).toBe(2);
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item_b", previous_item_id: "item_a" });
  await advance(DICTATION_DRAIN_MS);
  // The retained turn, from the confirmed seam, is uploaded once and its text returned once.
  expect(await stopped).toBe("recovered tail"); expect(commits).toEqual(["kept"]);
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 6400 * 2);
  expect(new Int16Array(await uploads[0].arrayBuffer(), 44)[0]).toBe(16383);
  expect(errors).toEqual([]);
  await settle(); expect(current.liveText).toBe("");
  expect(traces.at(-1)).toMatchObject({ drainOutcome: "deadline", path: "live-batch", batchOutcome: "ok", outcome: "complete" });
  // The socket was retired: its late transcript adds nothing.
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_b", content_index: 0, transcript: "late" });
  expect(commits).toEqual(["kept"]); expect(uploads).toHaveLength(1);
});

test("Stop: a failed batch upload after the drain deadline keeps the confirmed draft and says what was not transcribed", async () => {
  mount(); batchAnswer = () => new Response(null, { status: 503 });
  await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); ws.turn("item_a", "kept");
  for (let i = 0; i < 4; i++) audio(1600, 0.25);
  const stopped = current.stop(); await tick();
  await advance(DICTATION_DRAIN_MS);
  expect(await stopped).toBeNull(); expect(commits).toEqual(["kept"]); expect(uploads).toHaveLength(1);
  expect(errors).toHaveLength(1); expect(lostText(1, false, false)).toContain(errors[0]);
  expect(traces.at(-1)).toMatchObject({ drainOutcome: "deadline", batchOutcome: "error", outcome: "incomplete" });
});

test("a later turn heard before an earlier one completes keeps its words when the earlier one is released", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  phrase(); expect(ws.commitCount()).toBe(1);
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item_a", previous_item_id: null });
  // B is still being spoken and is not committed; its first delta arrives before any transcript event of A.
  for (let i = 0; i < 4; i++) audio(1600, 0.25);
  ws.delta("item_b", "Как"); await settle();
  expect(current.liveText).toBe("Как");
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", content_index: 0, transcript: "Привіт." }); await settle();
  expect(commits).toEqual(["Привіт."]); expect(current.liveText).toBe("Как");
  ws.delta("item_b", " дела"); await settle();
  expect(current.liveText).toBe("Как дела");
  for (let i = 0; i < 7; i++) audio(1600, 0);
  expect(ws.commitCount()).toBe(2);
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item_b", previous_item_id: "item_a" });
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_b", content_index: 0, transcript: "Как дела?" }); await settle();
  expect(commits).toEqual(["Привіт.", "Как дела?"]); expect(current.liveText).toBe("");
  expect(await current.stop()).toBe(""); expect(commits).toEqual(["Привіт.", "Как дела?"]); expect(errors).toEqual([]);
});

test("stall: a committed turn whose transcript never arrives replaces the socket within the stall bound, even while later turns complete", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  phrase(); expect(first.commitCount()).toBe(1);
  first.emit({ type: "input_audio_buffer.committed", item_id: "item_a", previous_item_id: null });
  first.delta("item_a", "пер");
  // Every second another turn is heard and completed; the first one's transcript is withheld.
  const seconds = DICTATION_STALL_MS / 1000 - 1;
  for (let second = 1; second <= seconds; second++) {
    await advance(1000);
    phrase(); first.turn(`item_${second}`, `later ${second}`);
  }
  await settle();
  // Nothing behind the withheld turn can enter the draft or leave the buffer yet.
  expect(commits).toEqual([]); expect(Socket.all).toHaveLength(1); expect(current.reconnecting).toBe(false);
  await advance(1000); audio(1600, 0.25); await settle();
  expect(current.reconnecting).toBe(true); expect(current.phase).toBe("rec");
  await advance(1000); await tick(); await settle();
  const second = Socket.latest!; expect(second).not.toBe(first);
  second.open();
  // The new socket starts at the confirmed seam: every turn since the start, once, in order.
  const retained = (seconds + 1) * 11 * 1600 + 1600;
  expect(second.pcm()).toHaveLength(resampled(retained));
  expect(second.commitCount()).toBe(seconds + 1);
  second.turn("item_r0", "перше");
  for (let turn = 1; turn <= seconds; turn++) second.turn(`item_r${turn}`, `later ${turn}`);
  first.turn("item_stale", "stale");
  const expected = ["перше", ...Array.from({ length: seconds }, (_, index) => `later ${index + 1}`)];
  expect(commits).toEqual(expected);
  const stopped = current.stop(); await tick();
  second.turn("item_tail", "кінець");
  expect(await stopped).toBe(""); expect(commits).toEqual([...expected, "кінець"]);
  expect(errors).toEqual([]); expect(uploads).toHaveLength(0);
  expect(traces.at(-1)).toMatchObject({ provider: "openai", path: "live", reconnects: 1, retireReasons: ["stall"], outcome: "complete" });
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
  // The replaced connection's unconfirmed words stay on screen while the resent audio is heard again.
  expect(current.liveText).toBe("дру");
  // Each attempt spends a fresh secret from the token route.
  expect(requests.filter(url => url.endsWith("/token"))).toHaveLength(2);
  second.open();
  const resent = second.pcm();
  expect(resent).toHaveLength(resampled(8000));
  expect(resent[0]).toBe(16383); expect(resent.at(-1)).toBe(24575);
  first.turn("item_x", "stale"); expect(commits).toEqual(["перше"]);
  const stopped = current.stop(); await tick(); second.turn("item_c", "друге");
  expect(await stopped).toBe(""); expect(commits).toEqual(["перше", "друге"]); expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ provider: "openai", reconnects: 1, retireReasons: ["provider-error"], providerErrorCode: null, outcome: "complete" });
});

test("fallback: when every socket fails the recording goes on past the budget, and Stop transcribes the retained audio through batch", async () => {
  mount(); await current.start();
  await settle();
  expect(current.phase).toBe("rec");
  audio(1600, 0.25);
  // Every attempt closes before it opens.
  for (let elapsed = 0; elapsed <= DICTATION_RECONNECT_MS + 20_000; elapsed += 500) {
    const ws = Socket.latest; if (ws && ws.readyState === 0) ws.drop();
    await advance(500); await settle();
  }
  await settle();
  expect(current.phase).toBe("rec"); expect(current.reconnecting).toBe(true); expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
  expect(Socket.all.length).toBeGreaterThan(5);
  expect(Socket.all.every(ws => ws.sent.length === 0 && ws.url === OPENAI_LIVE_WS_URL)).toBe(true);
  expect(await current.stop()).toBe("recovered tail");
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 1600 * 2);
  expect(unclaimed).toEqual([]); expect(errors).toEqual([]);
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
