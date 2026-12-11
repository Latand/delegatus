import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { dictationTraceSchema } from "@/lib/transcribe/dictationTraceStore";
import { DICTATION_BUFFER_SAMPLES, DICTATION_CONNECT_MS, DICTATION_PROBE_MS, DICTATION_STALL_MS } from "@/lib/transcribe/dictationSession";
import { DICTATION_RECONNECT_MS, DICTATION_UNCONFIRMED_SECONDS } from "@/lib/transcribe/dictationBuffer";
import { CAP_SECONDS } from "@/lib/dictationTimer";
import { translate } from "@/lib/i18n/core";
import { SONIOX_FINALIZE_MESSAGE } from "@/lib/transcribe/sonioxLive";
import { invalidateLiveToken, useDictation, type UseDictationResult } from "./useDictation";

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
const mediaDevices = { getUserMedia: async () => stream };
Object.defineProperty(dom.navigator, "mediaDevices", { value: mediaDevices });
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
  static latest: Socket | undefined;
  readyState = 0; bufferedAmount = 0; sent: Array<string | ArrayBuffer> = [];
  constructor() { super(); Socket.latest = this; }
  send(data: string | ArrayBuffer) { this.sent.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  emit(value: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  drop() { this.readyState = 3; this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "untrusted reason" })); }
}
const uploads: File[] = [];
const traces: Record<string, unknown>[] = [];
let tokenAnswer: () => Promise<Response> = async () => Response.json({ provider: "soniox", token: "fixture" });
let batchAnswer: () => Response = () => Response.json({ text: "recovered tail" });
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  if (String(url).endsWith("/diagnostics")) { traces.push(dictationTraceSchema.parse(JSON.parse(String(init?.body)))); return new Response(null, { status: 204 }); }
  if (String(url).endsWith("/token")) return tokenAnswer();
  if (String(url).endsWith("/backend")) return Response.json({ backend: "soniox" });
  if (String(url).endsWith("/transcribe")) { uploads.push((init!.body as FormData).get("file") as File); return batchAnswer(); }
  throw new Error("Unexpected fixture request");
}) as typeof fetch;
for (const [key, value] of Object.entries({ window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, Node: dom.Node, requestAnimationFrame: () => 1, cancelAnimationFrame() {}, AudioContext: AudioFixture, WebSocket: Socket, fetch: fakeFetch })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
let root: Root | undefined;
let current: UseDictationResult;
const commits: string[] = []; const unclaimed: string[] = []; const errors: string[] = [];
function Harness() { const result = useDictation({ onError: e => errors.push(e), onLiveCommit: text => commits.push(text), onUnclaimedText: text => unclaimed.push(text) }); useLayoutEffect(() => { current = result; }); return null; }
function mount() {
  invalidateLiveToken(); AudioFixture.processors = []; AudioFixture.rate = 16000; Socket.latest = undefined; uploads.length = traces.length = commits.length = unclaimed.length = errors.length = 0;
  tokenAnswer = async () => Response.json({ provider: "soniox", token: "fixture" }); batchAnswer = () => Response.json({ text: "recovered tail" });
  const host = dom.document.createElement("div"); dom.document.body.append(host); root = createRoot(host as unknown as HTMLElement); flushSync(() => root!.render(<Harness />));
}
function audio(samples = 1600, value = 0.25) {
  const p = AudioFixture.processors.at(-1); expect(p).toBeDefined();
  p!.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(samples).fill(value) } });
}
function segment(text: string, start: number, end: number) { return { tokens: [{ text, start_ms: start, end_ms: end, is_final: true }, { text: "<end>", is_final: true }] }; }
afterEach(() => { flushSync(() => root?.unmount()); root = undefined; timers.clear(); dom.document.body.replaceChildren(); });
afterAll(async () => { await new Promise(resolve => setTimeout(resolve, 20)); Date.now = originalNow; dom.setTimeout = originalWindowTimeout; dom.clearTimeout = originalWindowClear; for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); } });

test("acceptance 1: Stop drains delayed finals through finished, exactly once", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio();
  let settled = false; const stopped = current.stop().then(text => { settled = true; return text; }); await tick();
  expect(ws.readyState).toBe(Socket.OPEN); expect(settled).toBe(false); expect(ws.sent.at(-1)).toBe("");
  await advance(500); const final = segment("last words", 0, 100); ws.emit(final); ws.emit(final);
  expect(commits).toEqual(["last words"]); expect(settled).toBe(false);
  ws.emit({ finished: true }); expect(await stopped).toBe(""); expect(ws.readyState).toBe(3); expect(errors).toEqual([]);
});

test("acceptance 2: close uploads only audio after the committed boundary", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  ws.emit(segment("kept draft", 0, 100)); ws.drop(); await tick();
  expect(commits).toEqual(["kept draft"]); expect(uploads).toHaveLength(0);
  audio(1600, 0.5); const stopped = current.stop(); await tick();
  expect(await stopped).toBe("recovered tail"); expect(uploads).toHaveLength(1);
  const wav = await uploads[0].arrayBuffer(); expect(wav.byteLength).toBe(44 + 3200 * 2);
  expect(new Int16Array(wav, 44).at(-1)).toBe(16383);
  expect(unclaimed).toEqual([]);
});

test.each([5000, 20000])("acceptance 3: capture flows during a %i ms token delay", async delay => {
  mount(); let resolve!: (r: Response) => void; tokenAnswer = () => new Promise(r => { resolve = r; });
  const started = current.start(); await tick();
  try {
    for (let elapsed = 0; elapsed < delay; elapsed += 100) { audio(1600, 0.25); await advance(100); }
    audio(1600, 0.5);
  } finally { resolve(Response.json({ provider: "soniox", token: "fixture" })); }
  await started; await tick();
  if (Socket.latest) {
    Socket.latest.open();
    const pcm = Socket.latest.sent.filter((v): v is ArrayBuffer => v instanceof ArrayBuffer);
    expect(pcm.reduce((n, v) => n + v.byteLength, 0)).toBe((delay * 16 + 1600) * 2);
    expect(new Int16Array(pcm[0])[0]).toBe(8191);
    expect(new Int16Array(pcm.at(-1)!)[0]).toBe(16383);
    const stopped = current.stop(); Socket.latest.emit({ finished: true }); await stopped; }
  else { expect(await current.stop()).toBe("recovered tail"); expect(uploads[0].size).toBe(44 + (delay * 16 + 1600) * 2); }
  if (delay === 20000) expect(Socket.latest).toBeUndefined();
});

test("acceptance 4: replayed finals commit once; identical later speech survives", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(6400);
  const first = segment("again again", 0, 100); ws.emit(first); ws.emit(first); ws.emit(segment("again again", 100, 200));
  expect(commits).toEqual(["again again", "again again"]);
  const stopped = current.stop(); ws.emit({ finished: true }); await stopped;
});


test("Stop deadline preserves commits, reports missing tail and blocks send", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  ws.emit(segment("kept", 0, 100)); ws.emit({ tokens: [{ text: "unconfirmed", is_final: false }] });
  const stopped = current.stop(); await advance(8000);
  expect(await stopped).toBeNull(); expect(commits).toEqual(["kept"]); expect(errors).toHaveLength(1);
  expect(traces.at(-1)).toMatchObject({ drainOutcome: "deadline", outcome: "incomplete", commits: 1 });
  ws.emit(segment("late", 100, 200)); ws.emit({ finished: true }); expect(commits).toEqual(["kept"]);
});

test("connect deadline batches first and last samples and ignores a late open", async () => {
  mount(); await current.start(); const ws = Socket.latest!; audio(1600); await advance(10000);
  expect(uploads).toHaveLength(0); audio(1600, 0.5);
  expect(await current.stop()).toBe("recovered tail");
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 6400);
  ws.open(); expect(ws.sent).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ connectOutcome: "deadline", batchOutcome: "ok" });
});

test("a long session stops at the bounded buffer and recovers without eviction", async () => {
  mount(); await current.start(); Socket.latest!.open();
  for (let i = 0; i < DICTATION_BUFFER_SAMPLES / 16000; i++) audio(16000);
  audio(16000); await tick();
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + DICTATION_BUFFER_SAMPLES * 2);
  expect(unclaimed).toEqual(["recovered tail"]); expect(errors).toHaveLength(1);
  expect(traces.at(-1)).toMatchObject({ capturedSamples: DICTATION_BUFFER_SAMPLES, peakBufferedSamples: DICTATION_BUFFER_SAMPLES, outcome: "buffer-limit" });
});

test.each(["error", "close"])("%s plus close causes one recovery, even while Stop waits", async kind => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  ws.emit(segment("kept", 0, 100)); const stopped = current.stop();
  if (kind === "error") ws.dispatchEvent(new Event("error"));
  ws.drop(); await tick(); expect(await stopped).toBe("recovered tail"); expect(uploads).toHaveLength(1); expect(commits).toEqual(["kept"]);
});

test("failed recovery preserves the committed draft and reports an incomplete tail", async () => {
  mount(); batchAnswer = () => new Response(null, { status: 503 }); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  ws.emit(segment("kept", 0, 100)); ws.drop(); await tick();
  expect(await current.stop()).toBeNull();
  expect(commits).toEqual(["kept"]); expect(errors).toHaveLength(1); expect(unclaimed).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ batchOutcome: "error", outcome: "incomplete" });
});

test("discard after the batch fetch await never inserts its late result", async () => {
  mount(); let resolve!: (r: Response) => void;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => String(url).endsWith("/transcribe") ? new Promise<Response>(r => { resolve = r; }) : oldFetch(url as string, init)) as typeof fetch;
  try {
    await current.start(); Socket.latest!.open(); audio(); const stopped = current.stop(); Socket.latest!.drop(); await tick();
    current.discard(); resolve(Response.json({ text: "late batch" })); await tick();
    expect(await stopped).toBeNull(); expect(commits).toEqual([]); expect(unclaimed).toEqual([]); expect(errors).toEqual([]);
  } finally { globalThis.fetch = oldFetch; }
});

test("Stop during token wait batches captured audio and a late token cannot open a socket", async () => {
  mount(); let resolve!: (r: Response) => void; tokenAnswer = () => new Promise(r => { resolve = r; });
  const starting = current.start(); await tick(); audio(); expect(await current.stop()).toBe("recovered tail");
  resolve(Response.json({ token: "fixture", provider: "soniox" })); await starting;
  expect(Socket.latest).toBeUndefined(); expect(uploads).toHaveLength(1);
});

test("finished flushes final tokens even without an endpoint", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio();
  const stopped = current.stop(); ws.emit({ tokens: [{ text: "tail", start_ms: 0, end_ms: 100, is_final: true }], finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["tail"]);
});


test("ambiguous pending finals recover from audio without comparing words", async () => {
  mount(); batchAnswer = () => Response.json({ text: "first" }); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  const tokens = { tokens: [{ text: "first", start_ms: 0, end_ms: 100, is_final: true }] };
  ws.emit(tokens); ws.emit(tokens); ws.emit({ tokens: [{ text: "<end>", is_final: true }] });
  expect(commits).toEqual([]); expect(await current.stop()).toBe("first"); expect(uploads).toHaveLength(1);
});

test("the batch deadline ends Stop explicitly and ignores a later response", async () => {
  mount(); let resolve!: (r: Response) => void; const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => String(url).endsWith("/transcribe") ? new Promise<Response>(r => { resolve = r; }) : oldFetch(url as string, init)) as typeof fetch;
  try {
    tokenAnswer = async () => new Response(null, { status: 409 });
    await current.start(); audio(); const stopped = current.stop(); await tick();
    await advance(120000); expect(await stopped).toBeNull(); expect(errors).toHaveLength(1);
    expect(traces.at(-1)).toMatchObject({ batchOutcome: "deadline", outcome: "incomplete" });
    resolve(Response.json({ text: "late tail" })); await tick(); expect(unclaimed).toEqual([]);
  } finally { globalThis.fetch = oldFetch; }
});

test("discard after the response body await ignores the late decoded transcript", async () => {
  mount(); let resolve!: (value: unknown) => void;
  batchAnswer = () => { const response = Response.json({}); response.json = () => new Promise(r => { resolve = r; }); return response; };
  await current.start(); Socket.latest!.open(); audio(); const stopped = current.stop(); Socket.latest!.drop(); await tick();
  current.discard(); resolve({ text: "late decoded tail" }); await tick();
  expect(await stopped).toBeNull(); expect(unclaimed).toEqual([]); expect(errors).toEqual([]);
});


test("a close during Stop shares its original eight-second deadline", async () => {
  mount(); let resolve!: (r: Response) => void; const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => String(url).endsWith("/transcribe") ? new Promise<Response>(r => { resolve = r; }) : oldFetch(url as string, init)) as typeof fetch;
  try {
    await current.start(); Socket.latest!.open(); audio(); const stopped = current.stop(); await advance(7000);
    Socket.latest!.drop(); await tick(); await advance(1000);
    expect(await stopped).toBeNull(); expect(errors).toHaveLength(1);
    expect(traces.at(-1)).toMatchObject({ batchOutcome: "deadline", outcome: "incomplete" });
    resolve(Response.json({ text: "too late" })); await tick(); expect(unclaimed).toEqual([]);
  } finally { globalThis.fetch = oldFetch; }
});


test("a full buffer whose batch fails reports missing words and cannot claim recovery", async () => {
  mount(); batchAnswer = () => new Response(null, { status: 503 }); await current.start(); Socket.latest!.open();
  audio(DICTATION_BUFFER_SAMPLES); await tick(); expect(unclaimed).toEqual([]); expect(errors).toHaveLength(1);
  expect(traces.at(-1)).toMatchObject({ batchOutcome: "error", outcome: "incomplete", peakBufferedSamples: DICTATION_BUFFER_SAMPLES });
});


test("a socket error keeps capturing subsequent speech until Stop", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio();
  ws.dispatchEvent(new Event("error")); await tick(); expect(uploads).toHaveLength(0);
  audio(1600, 0.5); expect(await current.stop()).toBe("recovered tail");
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 6400);
  expect(traces.at(-1)).toMatchObject({ path: "live-batch", capturedSamples: 3200, commits: 1 });
});

test("concurrent Stop callers consume a batch tail once", async () => {
  mount(); tokenAnswer = async () => new Response(null, { status: 409 }); await current.start(); audio();
  const first = current.stop(); const second = current.stop();
  expect(await Promise.all([first, second])).toEqual(["recovered tail", null]); expect(uploads).toHaveLength(1);
});


test("a new dictation can start after early Stop while the old token is still pending", async () => {
  mount(); let resolve!: (r: Response) => void; tokenAnswer = () => new Promise(r => { resolve = r; });
  const firstStart = current.start(); await tick(); audio(); expect(await current.stop()).toBe("recovered tail");
  tokenAnswer = async () => Response.json({ token: "fixture", provider: "soniox" });
  await current.start(); const secondSocket = Socket.latest!; expect(secondSocket).toBeDefined(); secondSocket.open(); audio();
  resolve(Response.json({ token: "fixture", provider: "soniox" })); await firstStart;
  expect(Socket.latest).toBe(secondSocket);
  const stopped = current.stop(); secondSocket.emit(segment("new dictation", 0, 100)); secondSocket.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["new dictation"]);
});


test("a final without timestamps falls back before inserting or acknowledging that segment", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(6400);
  ws.emit(segment("kept", 0, 100)); ws.emit({ tokens: [{ text: "untimed", is_final: true }, { text: "<end>", is_final: true }] });
  expect(commits).toEqual(["kept"]); audio(1600, 0.5);
  expect(await current.stop()).toBe("recovered tail"); expect(uploads[0].size).toBe(44 + 6400 * 2);
  expect(commits).toEqual(["kept"]);
});


test("distinct subwords sharing a timestamp range are recovered without dropping letters", async () => {
  mount(); batchAnswer = () => Response.json({ text: "Hello" }); await current.start(); const ws = Socket.latest!; ws.open(); audio();
  ws.emit({ tokens: [
    { text: "Hel", start_ms: 0, end_ms: 100, is_final: true },
    { text: "lo", start_ms: 0, end_ms: 100, is_final: true }, { text: "<end>", is_final: true },
  ] });
  expect(commits).toEqual([]); expect(await current.stop()).toBe("Hello"); expect(uploads[0].size).toBe(44 + 3200);
});

test.each([false, true])("a replayed standalone endpoint recovers the whole next word (close=%s)", async close => {
  mount(); batchAnswer = () => Response.json({ text: "Hello" });
  await current.start(); const ws = Socket.latest!; ws.open(); audio(6400);
  const endpoint = { tokens: [{ text: "<end>", is_final: true }] };
  ws.emit({ tokens: [{ text: "first", start_ms: 0, end_ms: 100, is_final: true }] }); ws.emit(endpoint);
  ws.emit({ tokens: [{ text: "Hel", start_ms: 100, end_ms: 200, is_final: true }] }); ws.emit(endpoint);
  expect(commits).toEqual(["first"]);
  if (close) ws.drop();
  ws.emit({ tokens: [{ text: "lo", start_ms: 200, end_ms: 300, is_final: true }, { text: "<end>", is_final: true }] });
  const stopped = current.stop(); ws.emit({ finished: true });
  expect([...commits, await stopped].join(" ")).toBe("first Hello");
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 4800 * 2);
  expect(traces.at(-1)).toMatchObject({ capturedSamples: 6400, bufferedSamples: 4800, commits: 2, batchOutcome: "ok" });
});

test.each(["elevenlabs", "openai"])("early PCM stays owned through a delayed %s token", async provider => {
  mount(); let resolve!: (r: Response) => void; tokenAnswer = () => new Promise(r => { resolve = r; });
  const started = current.start(); await tick(); audio(1600); await advance(5000);
  resolve(Response.json({ provider, token: "fixture" })); await started;
  Socket.latest?.open(); audio(1600, 0.5);
  expect(await current.stop()).toBe("recovered tail"); expect(uploads).toHaveLength(1);
  const pcm = new Int16Array(await uploads[0].arrayBuffer(), 44);
  expect(pcm.length).toBe(3200); expect(pcm[0]).toBe(8191); expect(pcm.at(-1)).toBe(16383);
  expect(commits).toEqual([]); expect(Socket.latest).toBeUndefined();
  expect(traces.at(-1)).toMatchObject({ path: "batch", capturedSamples: 3200, commits: 1, outcome: "complete" });
});

test("an abort-aware token fetch records its native timeout as a deadline", async () => {
  mount(); const oldTimeout = AbortSignal.timeout; const oldFetch = globalThis.fetch;
  AbortSignal.timeout = ((ms: number) => {
    const controller = new AbortController();
    dom.setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), ms);
    return controller.signal;
  }) as typeof AbortSignal.timeout;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/token")) return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    return oldFetch(url as string, init);
  }) as typeof fetch;
  try {
    const started = current.start(); await tick(); audio(); await advance(10000); await started;
    expect(await current.stop()).toBe("recovered tail");
    expect(traces.at(-1)).toMatchObject({ tokenMs: 10000, tokenOutcome: "deadline", batchOutcome: "ok" });
  } finally { AbortSignal.timeout = oldTimeout; globalThis.fetch = oldFetch; }
});

test.each(["http", "network"])("a token %s refusal remains unavailable and preserves capture", async kind => {
  mount(); tokenAnswer = async () => {
    if (kind === "network") throw new TypeError("fixture network failure");
    return new Response(null, { status: 503 });
  };
  await current.start(); audio();
  expect(await current.stop()).toBe("recovered tail");
  expect(traces.at(-1)).toMatchObject({ tokenOutcome: "unavailable", batchOutcome: "ok" });
});

test("untimed final overflow recovers PCM while retaining the committed draft", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  ws.emit(segment("kept", 0, 100));
  ws.emit({ tokens: Array.from({ length: 100000 }, () => ({ text: "x", is_final: true })) });
  audio(1600, 0.5);
  const stopped = current.stop(); ws.emit({ finished: true });
  expect(await stopped).toBe("recovered tail"); expect(commits).toEqual(["kept"]);
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44 + 6400);
});


class ReviewChannel extends EventTarget {
  closed = false;
  send(_data: string) {}
  close() { this.closed = true; this.dispatchEvent(new Event("close")); }
}
class ReviewPeer extends EventTarget {
  static all: ReviewPeer[] = [];
  static barrier = async (_peer: ReviewPeer, _step: string) => {};
  channel = new ReviewChannel();
  connectionState = "new";
  closed = false;
  constructor() { super(); ReviewPeer.all.push(this); }
  createDataChannel(_label: string) { return this.channel; }
  addTrack(_track: unknown, _stream: unknown) {}
  async createOffer() { await ReviewPeer.barrier(this, "offer-created"); return { type: "offer", sdp: "v=0 review-offer" }; }
  async setLocalDescription(_value: unknown) { await ReviewPeer.barrier(this, "local-description"); }
  async setRemoteDescription(_value: unknown) {
    await ReviewPeer.barrier(this, "remote-description");
    this.connectionState = "connected";
    await ReviewPeer.barrier(this, "channel-open");
    queueMicrotask(() => this.channel.dispatchEvent(new Event("open")));
  }
  close() { this.closed = true; }
}
test("review: a retired OpenAI offer cannot close the next dictation socket", async () => {
  mount();
  const peerBefore = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: ReviewPeer });
  Object.assign(stream, { getAudioTracks: () => [track] });
  const previousFetch = globalThis.fetch;
  let answer!: (response: Response) => void;
  let offered!: () => void;
  const atOffer = new Promise<void>(resolve => { offered = resolve; });
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) === "https://api.openai.com/v1/realtime/calls") {
      offered(); return new Promise<Response>(resolve => { answer = resolve; });
    }
    return previousFetch(url as string, init);
  }) as typeof fetch;
  try {
    tokenAnswer = async () => Response.json({ provider: "openai", token: "fixture" });
    const firstStart = current.start(); await atOffer; audio();
    expect(await current.stop()).toBe("recovered tail");
    tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
    await current.start(); const secondSocket = Socket.latest!; secondSocket.open();
    expect(secondSocket.readyState).toBe(Socket.OPEN);
    answer(new Response("v=0 review-answer")); await firstStart;
    secondSocket.emit({ message_type: "committed_transcript", text: "new words" });
    expect({ state: secondSocket.readyState, commits }).toEqual({ state: Socket.OPEN, commits: ["new words"] });
  } finally {
    current.discard(); globalThis.fetch = previousFetch;
    if (peerBefore) Object.defineProperty(globalThis, "RTCPeerConnection", peerBefore); else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  }
});

test("review: a retired OpenAI offer cannot orphan the next OpenAI recording", async () => {
  mount();
  const peerBefore = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: ReviewPeer });
  Object.assign(stream, { getAudioTracks: () => [track] });
  const previousFetch = globalThis.fetch;
  let answer!: (response: Response) => void;
  let offered!: () => void;
  let calls = 0;
  const atOffer = new Promise<void>(resolve => { offered = resolve; });
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) === "https://api.openai.com/v1/realtime/calls") {
      if (++calls === 1) { offered(); return new Promise<Response>(resolve => { answer = resolve; }); }
      return new Response("v=0 second-answer");
    }
    return previousFetch(url as string, init);
  }) as typeof fetch;
  let secondPeer: ReviewPeer | undefined;
  try {
    tokenAnswer = async () => Response.json({ provider: "openai", token: "fixture" });
    const firstStart = current.start(); await atOffer; audio();
    expect(await current.stop()).toBe("recovered tail");
    await current.start(); secondPeer = ReviewPeer.all.at(-1)!;
    expect(secondPeer.closed).toBe(false);
    answer(new Response("v=0 first-answer")); await firstStart;
    const stopped = current.stop();
    secondPeer.channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: "second", transcript: "new words" }) }));
    expect({ result: await stopped, closed: secondPeer.closed }).toEqual({ result: "new words", closed: true });
  } finally {
    current.discard(); secondPeer?.close(); globalThis.fetch = previousFetch;
    if (peerBefore) Object.defineProperty(globalThis, "RTCPeerConnection", peerBefore); else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  }
});

test("review: successful ElevenLabs live reports its actual audio and commit counters", async () => {
  mount(); tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
  await current.start(); const ws = Socket.latest!; ws.open(); audio();
  ws.emit({ message_type: "committed_transcript", text: "recognized words" });
  expect(commits).toEqual(["recognized words"]);
  expect(await current.stop()).toBe("");
  expect(traces.at(-1)).toMatchObject({ provider: "elevenlabs", path: "live", outcome: "complete", connectOutcome: "ok", capturedSamples: 1600, sentSamples: 1600, commits: 1, finalSegments: 1 });
});


test("review: Stop twice and a start during drain do not replace the old owner", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  const first = current.stop(); const second = current.stop();
  await current.start(); expect(Socket.latest).toBe(ws);
  ws.emit(segment("old final", 0, 100)); ws.emit({ finished: true });
  expect(await Promise.all([first, second])).toEqual(["", null]); expect(commits).toEqual(["old final"]);
  await current.start(); expect(Socket.latest).not.toBe(ws);
  const next = Socket.latest!; next.open(); audio();
  ws.emit(segment("stale", 100, 200)); next.emit(segment("next", 0, 100));
  const third = current.stop(); next.emit({ finished: true }); expect(await third).toBe("");
  expect(commits).toEqual(["old final", "next"]);
});

test("review: close while CONNECTING retains first and last PCM", async () => {
  mount(); await current.start(); const ws = Socket.latest!; audio(); ws.drop(); audio(1600,0.5);
  expect(await current.stop()).toBe("recovered tail"); expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44+6400);
  ws.open(); expect(ws.sent).toEqual([]);
});

test("review: close between partial and final excludes already acknowledged PCM", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(3200);
  ws.emit(segment("opening",0,100)); ws.emit({tokens:[{text:"tail",is_final:false}]}); ws.drop();
  const sentBeforeReopen = ws.sent.length; ws.open();
  ws.emit(segment("late live tail",100,200)); audio(1600,0.5);
  expect(ws.sent.length).toBe(sentBeforeReopen);
  expect(await current.stop()).toBe("recovered tail"); expect(commits).toEqual(["opening"]);
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44+6400);
  expect(Socket.latest).toBe(ws);
});

test("review: never answering token has a deadline while capture continues", async () => {
  mount(); tokenAnswer = () => new Promise(() => undefined);
  const started=current.start(); await tick(); audio(); await advance(10000); await started;
  audio(1600,0.5); expect(Socket.latest).toBeUndefined(); expect(await current.stop()).toBe("recovered tail");
  expect(uploads[0].size).toBe(44+6400); expect(traces.at(-1)).toMatchObject({tokenOutcome:"deadline",outcome:"complete"});
});

test("review: socket backpressure preserves bounded PCM for one batch", async () => {
  mount(); await current.start(); const ws=Socket.latest!; ws.open(); ws.bufferedAmount=300000; audio(3200);
  audio(1600,0.5); expect(await current.stop()).toBe("recovered tail");
  expect(uploads).toHaveLength(1); expect(uploads[0].size).toBe(44+9600);
  expect(ws.sent.filter(x=>x instanceof ArrayBuffer)).toHaveLength(0);
});




async function withReviewPeer(run: () => Promise<void>) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: ReviewPeer });
  ReviewPeer.all = []; track.enabled = true;
  try { await run(); } finally {
    current.discard(); ReviewPeer.barrier = async () => {};
    if (before) Object.defineProperty(globalThis, "RTCPeerConnection", before); else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  }
}
function completed(peer: ReviewPeer, text = "new words") {
  peer.channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
    type: "conversation.item.input_audio_transcription.completed", item_id: "second", transcript: text,
  }) }));
}

test.each(["close", "error"])("ElevenLabs %s checkpoints preserve live audio and commits", async kind => {
  mount(); tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
  await current.start(); const ws = Socket.latest!;
  audio(); await advance(200); ws.open(); audio();
  ws.emit({ message_type: "committed_transcript", text: "kept" });
  if (kind === "close") ws.drop(); else ws.dispatchEvent(new Event("error"));
  expect(commits).toEqual(["kept"]); expect(errors).toHaveLength(1);
  expect(traces.at(-1)).toMatchObject({ provider: "elevenlabs", capturedSamples: 3200, sentSamples: 3200,
    bufferedSamples: 0, peakBufferedSamples: 1600, finalSegments: 1, commits: 1, connectMs: 200,
    connectOutcome: "ok", closeCode: kind === "close" ? 1006 : null,
    closeReason: kind === "close" ? "abnormal" : "error", outcome: "incomplete" });
  const snapshot = traces.at(-1); audio(); ws.emit({ message_type: "committed_transcript", text: "late" });
  expect(traces.at(-1)).toEqual(snapshot); expect(commits).toEqual(["kept"]);
});

test("ElevenLabs connect deadline is explicit and retires late socket callbacks", async () => {
  mount(); tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
  await current.start(); const ws = Socket.latest!; audio(); await advance(10000);
  expect(traces.at(-1)).toMatchObject({ connectOutcome: "deadline", connectMs: 10000, outcome: "incomplete", capturedSamples: 1600, sentSamples: 0 });
  expect(errors).toHaveLength(1); ws.open(); expect(ws.sent).toEqual([]);
});

test.each(["complete", "drop", "deadline"])("OpenAI handoff retains capture and final counters through %s", mode => withReviewPeer(async () => {
  mount(); const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => String(url) === "https://api.openai.com/v1/realtime/calls"
    ? new Response("v=0 answer") : previousFetch(url as string, init)) as typeof fetch;
  try {
    tokenAnswer = async () => Response.json({ provider: "openai", token: "fixture" });
    await current.start(); const peer = ReviewPeer.all.at(-1)!; audio();
    // A completed item is counted once even if the provider repeats its frame.
    completed(peer); completed(peer);
    let result: string | null = null;
    if (mode === "drop") peer.channel.close();
    else { const stopped = current.stop(); if (mode === "complete") completed(peer); else await advance(10000); result = await stopped; }
    expect(result).toBe(mode === "complete" ? "new words" : null);
    expect(traces.at(-1)).toMatchObject({ provider: "openai", capturedSamples: 1600, sentSamples: 1600,
      finalSegments: 1, commits: 1, connectOutcome: "ok", connectMs: 0,
      drainOutcome: mode === "complete" ? "ok" : mode === "drop" ? "unused" : "deadline",
      outcome: mode === "complete" ? "complete" : "incomplete" });
    expect(peer.closed).toBe(true); expect(peer.channel.closed).toBe(true);
    const snapshot = traces.at(-1); audio(); completed(peer); expect(traces.at(-1)).toEqual(snapshot);
  } finally { globalThis.fetch = previousFetch; }
}));

test.each(["offer-created", "local-description", "offer-response", "answer-body", "remote-description", "channel-open"])(
  "retiring an OpenAI start at %s preserves the next peer and its own tracks", seam => withReviewPeer(async () => {
    mount();
    const previousFetch = globalThis.fetch; const previousMic = mediaDevices.getUserMedia;
    let release!: () => void; const held = new Promise<void>(r => { release = r; });
    let entered!: () => void; const atBarrier = new Promise<void>(r => { entered = r; });
    const pause = async (step: string) => { if (step === seam) { entered(); await held; } };
    const tracks = [0, 1].map(() => ({ enabled: true, stops: 0, stop() { this.stops++; } }));
    let mic = 0; let offers = 0;
    mediaDevices.getUserMedia = (async () => { const t = tracks[mic++]; return { getTracks: () => [t], getAudioTracks: () => [t] }; }) as unknown as typeof previousMic;
    ReviewPeer.barrier = (peer, step) => peer === ReviewPeer.all[0] ? pause(step) : Promise.resolve();
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url) !== "https://api.openai.com/v1/realtime/calls") return previousFetch(url as string, init);
      if (++offers > 1) return new Response("v=0 next answer");
      await pause("offer-response");
      const response = new Response("v=0 old answer");
      response.text = async () => { await pause("answer-body"); return "v=0 old answer"; };
      return response;
    }) as typeof fetch;
    try {
      tokenAnswer = async () => Response.json({ provider: "openai", token: "fixture" });
      const first = current.start(); await atBarrier; const oldPeer = ReviewPeer.all[0]; audio();
      expect(await current.stop()).toBe("recovered tail"); expect(tracks[0].stops).toBe(1);
      await current.start(); const next = ReviewPeer.all[1];
      expect(oldPeer.closed).toBe(true); expect(next.closed).toBe(false); expect(tracks[1].stops).toBe(0);
      release(); await first; await tick();
      expect(next.closed).toBe(false); expect(tracks[1].stops).toBe(0);
      const stopped = current.stop(); completed(next); completed(next);
      expect(await stopped).toBe("new words"); expect(next.closed).toBe(true); expect(next.channel.closed).toBe(true);
      expect(tracks[1].stops).toBe(1); expect(unclaimed).toEqual([]);
    } finally { release(); globalThis.fetch = previousFetch; mediaDevices.getUserMedia = previousMic; }
  }),
);


test("ElevenLabs queue overflow records its bound and stops explicitly", async () => {
  mount(); tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
  await current.start(); const ws = Socket.latest!; audio(DICTATION_BUFFER_SAMPLES); audio();
  expect(traces.at(-1)).toMatchObject({ capturedSamples: DICTATION_BUFFER_SAMPLES + 1600, bufferedSamples: DICTATION_BUFFER_SAMPLES,
    peakBufferedSamples: DICTATION_BUFFER_SAMPLES, sentSamples: 0, outcome: "incomplete" });
  expect(errors).toHaveLength(1); expect(ws.readyState).toBe(3);
});

test("ElevenLabs failed send counts captured samples without claiming they were sent", async () => {
  mount(); tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
  await current.start(); const ws = Socket.latest!; ws.open(); ws.send = () => { throw new Error("fixture send failed"); }; audio();
  expect(traces.at(-1)).toMatchObject({ capturedSamples: 1600, sentSamples: 0, closeReason: "error", outcome: "incomplete" });
  expect(errors).toHaveLength(1);
});

test.each(["refused", "deadline"])("OpenAI %s connection checkpoints survive batch recovery", mode => withReviewPeer(async () => {
  mount(); const previousFetch = globalThis.fetch; let release!: (r: Response) => void;
  let entered!: () => void; const offered = new Promise<void>(r => { entered = r; });
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) !== "https://api.openai.com/v1/realtime/calls") return previousFetch(url as string, init);
    entered(); return mode === "refused" ? new Response(null, { status: 503 }) : new Promise<Response>(r => { release = r; });
  }) as typeof fetch;
  try {
    tokenAnswer = async () => Response.json({ provider: "openai", token: "fixture" });
    const started = current.start(); await offered; audio();
    if (mode === "deadline") await advance(10000);
    await started; expect(await current.stop()).toBe("recovered tail");
    expect(traces.at(-1)).toMatchObject({ capturedSamples: 1600, sentSamples: 0, commits: 1,
      connectOutcome: mode === "deadline" ? "deadline" : "error", connectMs: mode === "deadline" ? 10000 : 0,
      batchOutcome: "ok", outcome: "complete" });
    if (release) { release(new Response("v=0 late answer")); await tick(); }
    expect(ReviewPeer.all[0].closed).toBe(true);
  } finally { globalThis.fetch = previousFetch; }
}));

test("OpenAI unmount stops only its owned peer, microphone and sample observer", () => withReviewPeer(async () => {
  mount(); const previousFetch = globalThis.fetch; const previousMic = mediaDevices.getUserMedia;
  const owned = { enabled: true, stops: 0, stop() { this.stops++; } };
  mediaDevices.getUserMedia = (async () => ({ getTracks: () => [owned], getAudioTracks: () => [owned] })) as unknown as typeof previousMic;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => String(url) === "https://api.openai.com/v1/realtime/calls"
    ? new Response("v=0 answer") : previousFetch(url as string, init)) as typeof fetch;
  try {
    tokenAnswer = async () => Response.json({ provider: "openai", token: "fixture" });
    await current.start(); audio(); const peer = ReviewPeer.all[0];
    flushSync(() => root!.unmount()); root = undefined;
    expect(peer.closed).toBe(true); expect(peer.channel.closed).toBe(true); expect(owned.stops).toBe(1);
    expect(traces.at(-1)).toMatchObject({ capturedSamples: 1600, sentSamples: 1600, outcome: "discarded" });
    const snapshot = traces.at(-1); audio(); completed(peer); expect(traces.at(-1)).toEqual(snapshot);
  } finally { globalThis.fetch = previousFetch; mediaDevices.getUserMedia = previousMic; }
}));


test("ElevenLabs queue flushing counts only frames accepted before a failed send", async () => {
  mount(); tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
  await current.start(); const ws = Socket.latest!; audio(); audio();
  const send = ws.send.bind(ws); let calls = 0;
  ws.send = data => { if (++calls === 2) throw new Error("fixture send failed"); send(data); };
  ws.open();
  expect(traces.at(-1)).toMatchObject({ capturedSamples: 3200, sentSamples: 1600, bufferedSamples: 1600,
    peakBufferedSamples: 3200, closeReason: "error", outcome: "incomplete" });
  expect(errors).toHaveLength(1);
});


test("a delayed ElevenLabs close records its own code while the next socket keeps recording", async () => {
  mount(); tokenAnswer = async () => Response.json({ provider: "elevenlabs", token: "fixture" });
  await current.start(); const old = Socket.latest!; old.open(); audio();
  expect(await current.stop()).toBe(""); const oldId = traces.at(-1)!.id;
  await current.start(); const next = Socket.latest!; next.open(); audio();
  old.dispatchEvent(Object.assign(new Event("close"), { code: 1000, reason: "untrusted reason" }));
  expect(traces.at(-1)).toMatchObject({ id: oldId, closeCode: 1000, closeReason: "normal", capturedSamples: 1600 });
  expect(next.readyState).toBe(Socket.OPEN); next.emit({ message_type: "committed_transcript", text: "next words" });
  expect(await current.stop()).toBe(""); expect(commits).toEqual(["next words"]);
  expect(traces.at(-1)!.id).not.toBe(oldId);
});


test.each([false, true])("OpenAI Stop retains one waiter and reports commit send errors (sendError=%s)", sendError => withReviewPeer(async () => {
  mount(); const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => String(url) === "https://api.openai.com/v1/realtime/calls"
    ? new Response("v=0 answer") : previousFetch(url as string, init)) as typeof fetch;
  try {
    tokenAnswer = async () => Response.json({ provider: "openai", token: "fixture" });
    await current.start(); const peer = ReviewPeer.all[0]; audio();
    if (sendError) peer.channel.send = () => { throw new Error("fixture send failed"); };
    const first = current.stop(); const second = current.stop();
    if (!sendError) completed(peer);
    expect(await Promise.all([first, second])).toEqual([sendError ? null : "new words", null]);
    expect(errors).toHaveLength(sendError ? 1 : 0);
    expect(traces.at(-1)).toMatchObject({ drainOutcome: sendError ? "error" : "ok", outcome: sendError ? "incomplete" : "complete" });
  } finally { globalThis.fetch = previousFetch; }
}));

test("the microphone begins only after its recorder is ready, including a slow module load", async () => {
  const oldMic = mediaDevices.getUserMedia;
  const originalSource = process.env.NEXT_PUBLIC_DICTATION_WORKLET_SOURCE;
  process.env.NEXT_PUBLIC_DICTATION_WORKLET_SOURCE = "/* fixture */";
  const urls: string[] = [];
  const oldNode = Object.getOwnPropertyDescriptor(globalThis, "AudioWorkletNode");
  const prototype = AudioFixture.prototype;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  Object.defineProperty(prototype, "audioWorklet", { configurable: true, value: { addModule: async (url: string) => { urls.push(url); await ready; } } });
  Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: class {
    port = { onmessage: null, close() {} };
    constructor() { order.push("recorder"); }
    connect() {} disconnect() {}
  } });
  mediaDevices.getUserMedia = async () => { order.push("microphone"); return stream; };
  try {
    mount(); const started = current.start(); await tick();
    const whileLoading = [...order];
    release(); await started;
    expect(urls).toHaveLength(1);
    expect(urls[0]).toStartWith("blob:");
    expect(whileLoading).toEqual([]);
    expect(order).toEqual(["recorder", "microphone"]);
  } finally {
    if (originalSource === undefined) delete process.env.NEXT_PUBLIC_DICTATION_WORKLET_SOURCE;
    else process.env.NEXT_PUBLIC_DICTATION_WORKLET_SOURCE = originalSource;
    release(); mediaDevices.getUserMedia = oldMic; Reflect.deleteProperty(prototype, "audioWorklet");
    if (oldNode) Object.defineProperty(globalThis, "AudioWorkletNode", oldNode);
    else Reflect.deleteProperty(globalThis, "AudioWorkletNode");
  }
});


/* Reconnects (acceptance 2–4 of the dictation reconnect work): the transport is replaced, never the recording. */
const pcmOf = (ws: Socket) => ws.sent.filter((v): v is ArrayBuffer => v instanceof ArrayBuffer).flatMap(v => [...new Int16Array(v)]);
/* React commits state outside act on its scheduler's own macrotask. */
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
const samplesOf = (file: File) => (file.size - 44) / 2;

test("reconnect: a dropped socket is replaced and resends the unconfirmed audio once, in order", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  audio(1600, 0.25); audio(1600, 0.5);
  first.emit(segment("opening", 0, 100));
  first.drop(); await settle();
  expect(current.reconnecting).toBe(true); expect(current.phase).toBe("rec"); expect(errors).toEqual([]); expect(uploads).toHaveLength(0);
  audio(1600, 0.75);
  await advance(1000); await tick();
  const second = Socket.latest!; expect(second).not.toBe(first); second.open();
  // Only the audio after the confirmed seam, including what was spoken while disconnected.
  expect(pcmOf(second)).toEqual([...Array(1600).fill(16383), ...Array(1600).fill(24575)]);
  // The new stream's timestamps start at the seam.
  second.emit(segment("middle", 0, 100)); await settle();
  expect(current.reconnecting).toBe(false);
  audio(1600, 0.25); expect(pcmOf(second)).toHaveLength(4800);
  const stopped = current.stop(); second.emit(segment("end", 100, 300)); second.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["opening", "middle", "end"]);
  expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ reconnects: 1, outcome: "complete", capturedSamples: 6400 });
});

test("reconnect: a late frame or close from the replaced socket changes nothing", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open(); audio(1600, 0.25);
  first.drop(); await advance(1000); await tick();
  const second = Socket.latest!; second.open();
  first.emit(segment("stale", 0, 100)); first.drop();
  expect(commits).toEqual([]); expect(Socket.latest).toBe(second); expect(second.readyState).toBe(Socket.OPEN);
  const stopped = current.stop(); second.emit(segment("fresh", 0, 100)); second.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["fresh"]); expect(uploads).toHaveLength(0);
});

const probesOf = (ws: Socket) => ws.sent.filter(v => v === SONIOX_FINALIZE_MESSAGE).length;

test("reconnect: a socket that stays open but answers nothing, not even the finalize probe, is replaced", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  audio(1600, 0.25); await advance(DICTATION_STALL_MS - 1); audio(1600, 0.5);
  expect(probesOf(first)).toBe(0);
  // Quiet for the stall limit: asked to finalise, not yet replaced.
  await advance(1); audio(1600, 0.75);
  expect(probesOf(first)).toBe(1); expect(first.readyState).toBe(Socket.OPEN);
  await advance(DICTATION_PROBE_MS - 1); audio(1600, 0.25);
  expect(probesOf(first)).toBe(1); expect(first.readyState).toBe(Socket.OPEN); expect(Socket.latest).toBe(first);
  await advance(1); audio(1600, 0.5);
  expect(first.readyState).toBe(3); await settle(); expect(current.reconnecting).toBe(true);
  await advance(1000); await tick();
  const second = Socket.latest!; expect(second).not.toBe(first); second.open();
  expect(pcmOf(second)).toEqual([...Array(1600).fill(8191), ...Array(1600).fill(16383), ...Array(1600).fill(24575), ...Array(1600).fill(8191), ...Array(1600).fill(16383)]);
  const stopped = current.stop(); second.emit(segment("whole", 0, 500)); second.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["whole"]); expect(uploads).toHaveLength(0);
  expect(traces.at(-1)).toMatchObject({ retireReasons: ["stall"], reconnects: 1, outcome: "complete" });
});

test("probe: a socket silent through a three-minute pause that answers the finalize probe is kept, and <fin> never reaches the draft", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  audio(1600, 0.25); ws.emit(segment("said", 0, 100));
  audio(1600, 0.5); ws.emit({ tokens: [{ text: " more", is_final: false, start_ms: 100 }] });
  const sentMs = () => pcmOf(ws).length / 16;
  let answered = 0; let sawReconnecting = false;
  for (let second = 0; second < 180; second++) {
    audio(16000, 0);
    // The provider says nothing during the pause unless it is asked to finalise.
    if (probesOf(ws) > answered) {
      ws.emit(answered === 0
        ? { tokens: [{ text: " more", is_final: true, start_ms: 100, end_ms: 200 }, { text: "<end>", is_final: true }, { text: "<fin>", is_final: true }], final_audio_proc_ms: sentMs() }
        : { tokens: [{ text: "<fin>", is_final: true }], final_audio_proc_ms: sentMs() });
      answered++;
    }
    await advance(1000);
    if (second % 30 === 29) { await settle(); sawReconnecting ||= current.reconnecting; expect(current.liveText).not.toContain("<fin>"); }
  }
  expect(answered).toBeGreaterThanOrEqual(10);
  expect(Socket.latest).toBe(ws); expect(ws.readyState).toBe(Socket.OPEN); expect(sawReconnecting).toBe(false); expect(errors).toEqual([]);
  audio(1600, 0.75); const end = sentMs(); ws.emit(segment("after", end - 100, end));
  const stopped = current.stop(); ws.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["said", "more", "after"]); expect(uploads).toHaveLength(0);
  expect(traces.at(-1)).toMatchObject({ reconnects: 0, retireReasons: [], outcome: "complete" });
  // Each probe answer released the finalised silence, so the pause never accumulated.
  expect((traces.at(-1) as { peakBufferedSamples: number }).peakBufferedSamples).toBeLessThan(20 * 16000);
});

test("reconnect: an answering socket never counts as stalled during a pause", async () => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 4; i++) { audio(1600); await advance(DICTATION_STALL_MS - 1); ws.emit({ tokens: [] }); }
  audio(1600); expect(Socket.latest).toBe(ws); expect(ws.readyState).toBe(Socket.OPEN);
  const stopped = current.stop(); ws.emit({ finished: true }); expect(await stopped).toBe("");
});

test("reconnect: once the budget is spent the recording stops with recovered text and says why", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  // A minute of speech the provider has not confirmed yet, then the connection drops for good.
  for (let i = 0; i < 60; i++) audio(16000, 0.25);
  tokenAnswer = async () => new Response(null, { status: 503 });
  first.drop();
  for (let second = 1; second < DICTATION_RECONNECT_MS / 1000; second++) { await advance(1000); audio(16000, 0.5); }
  await settle();
  expect(current.phase).toBe("rec"); expect(current.reconnecting).toBe(true);
  expect(errors).toEqual([]); expect(uploads).toHaveLength(0); expect(Socket.latest).toBe(first);
  await advance(1000); await tick(); await tick(); await settle();
  // Every sample of the minute and the outage reaches the recovery; the buffer never filled.
  expect(uploads).toHaveLength(1); expect(samplesOf(uploads[0])).toBe((60 + 89) * 16000);
  expect(unclaimed).toEqual(["recovered tail"]);
  expect((["en", "uk"] as const).map(locale => translate(locale, "dictation.reconnectFailed", { seconds: 90 }))).toContain(errors[0]);
  expect(errors).toHaveLength(1); expect(current.phase).toBe("idle"); expect(current.reconnecting).toBe(false);
  expect(traces.at(-1)).toMatchObject({ outcome: "reconnect-limit", path: "live-batch", batchOutcome: "ok" });
  expect((traces.at(-1) as { reconnects: number }).reconnects).toBeGreaterThan(10);
});

test("reconnect: Stop while reconnecting recovers the retained audio at once", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open(); audio(3200, 0.25);
  first.emit(segment("kept", 0, 100)); first.drop(); audio(1600, 0.5);
  expect(await current.stop()).toBe("recovered tail");
  expect(uploads).toHaveLength(1); expect(samplesOf(uploads[0])).toBe(3200);
  await advance(DICTATION_RECONNECT_MS); expect(Socket.latest).toBe(first); expect(errors).toEqual([]);
});

test("batch: a long recording transcribes in segments ending in a pause and never fills the buffer", async () => {
  mount(); let call = 0; batchAnswer = () => Response.json({ text: `part ${++call}` });
  tokenAnswer = async () => new Response(null, { status: 409 });
  await current.start(); await tick();
  const seconds = 200;
  for (let second = 0; second < seconds; second++) { audio(16000, second === 55 ? 0 : 0.25); await tick(); }
  // The first segment ends in the middle of the first silent 100 ms of its last ten seconds.
  expect(samplesOf(uploads[0])).toBe(55 * 16000 + 800);
  await settle();
  const last = await current.stop();
  expect(errors).toEqual([]); expect(unclaimed).toEqual([]);
  expect(uploads.length).toBeGreaterThan(2);
  expect([...commits, last]).toEqual(uploads.map((_, index) => `part ${index + 1}`));
  // Every captured sample was transcribed exactly once.
  expect(uploads.reduce((sum, file) => sum + samplesOf(file), 0)).toBe(seconds * 16000);
  expect(traces.at(-1)).toMatchObject({ outcome: "complete", path: "batch", capturedSamples: seconds * 16000 });
});

test("batch: a failed segment retries on the budget and a Stop during its upload sends that audio once", async () => {
  mount(); tokenAnswer = async () => new Response(null, { status: 409 });
  batchAnswer = () => new Response(null, { status: 503 });
  await current.start(); await tick();
  for (let second = 0; second < 60; second++) { audio(16000, 0.25); await tick(); }
  await settle();
  expect(uploads).toHaveLength(1); expect(commits).toEqual([]); expect(current.reconnecting).toBe(true); expect(errors).toEqual([]);
  let resolve!: (r: Response) => void; const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/transcribe") && uploads.length === 1) {
      uploads.push((init!.body as FormData).get("file") as File); return new Promise<Response>(r => { resolve = r; });
    }
    return oldFetch(url as string, init);
  }) as typeof fetch;
  try {
    await advance(1000); expect(uploads).toHaveLength(2);
    audio(16000, 0.5); batchAnswer = () => Response.json({ text: "whole" });
    const stopped = current.stop(); await tick();
    resolve(Response.json({ text: "late segment" })); await tick();
    expect(await stopped).toBe("whole"); expect(commits).toEqual([]);
    expect(uploads).toHaveLength(3); expect(samplesOf(uploads[2])).toBe(61 * 16000); expect(errors).toEqual([]);
  } finally { globalThis.fetch = oldFetch; }
});

test("a 48 kHz capture uploads at 16 kHz so the whole retry span fits the batch route", async () => {
  mount(); AudioFixture.rate = 48000; tokenAnswer = async () => new Response(null, { status: 409 });
  await current.start(); audio(4800, 0.25); audio(4800, 0.5);
  expect(await current.stop()).toBe("recovered tail");
  const wav = await uploads[0].arrayBuffer();
  expect(new DataView(wav).getUint32(24, true)).toBe(16000);
  expect(new Int16Array(wav, 44)).toEqual(Int16Array.from([...Array(1600).fill(8191), ...Array(1600).fill(16383)]));
  expect(traces.at(-1)).toMatchObject({ sampleRate: 48000, capturedSamples: 9600 });
});

test("reconnect: a resent backlog waits on a full socket instead of reconnecting, and a socket full past the stall limit is replaced", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open(); audio(1600, 0.25);
  first.drop(); audio(1600, 0.5); await advance(1000); await tick();
  const second = Socket.latest!; second.bufferedAmount = 300000; second.open();
  expect(pcmOf(second)).toEqual([]); audio(1600, 0.75);
  expect(Socket.latest).toBe(second); expect(second.readyState).toBe(Socket.OPEN);
  second.bufferedAmount = 0; audio(1600, 0.25);
  expect(pcmOf(second)).toEqual([...Array(1600).fill(8191), ...Array(1600).fill(16383), ...Array(1600).fill(24575), ...Array(1600).fill(8191)]);
  second.emit(segment("all four", 0, 400));
  second.bufferedAmount = 300000; audio(1600, 0.5); await advance(DICTATION_STALL_MS); audio(1600, 0.75);
  expect(second.readyState).toBe(3);
  await advance(1000); await tick();
  const third = Socket.latest!; expect(third).not.toBe(second); third.open();
  expect(pcmOf(third)).toEqual([...Array(1600).fill(16383), ...Array(1600).fill(24575)]);
  const stopped = current.stop(); third.emit(segment("rest", 0, 200)); third.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["all four", "rest"]); expect(uploads).toHaveLength(0);
});

test("reconnect: a spent budget whose recovery upload fails reports the loss and claims no recovered text", async () => {
  mount(); batchAnswer = () => new Response(null, { status: 503 });
  await current.start(); const first = Socket.latest!; first.open();
  audio(3200, 0.25); first.emit(segment("kept", 0, 100));
  tokenAnswer = async () => new Response(null, { status: 503 });
  first.drop();
  for (let second = 0; second < DICTATION_RECONNECT_MS / 1000 + 5 && errors.length === 0; second++) { await advance(1000); audio(16000, 0.5); }
  await tick(); await settle();
  expect(uploads).toHaveLength(1);
  expect(commits).toEqual(["kept"]); expect(unclaimed).toEqual([]); expect(errors).toHaveLength(1);
  expect((["en", "uk"] as const).map(locale => translate(locale, "dictation.reconnectLost", { seconds: 90 }))).toContain(errors[0]);
  expect((["en", "uk"] as const).map(locale => translate(locale, "dictation.reconnectFailed", { seconds: 90 }))).not.toContain(errors[0]);
  expect(traces.at(-1)).toMatchObject({ outcome: "incomplete", batchOutcome: "error" });
});

test("reconnect: a resent backlog that keeps draining past the stall limit keeps its socket; one that stops draining is replaced", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open(); audio(1600, 0.25);
  first.drop();
  // Each chunk is tagged by its level so the order on the wire is visible: 0.25, 0.5 and 0.75 become 8191, 16383 and 24575.
  const levels = [[0.25, 8191], [0.5, 16383], [0.75, 24575]] as const;
  const retained: number[] = [8191];
  for (let i = 0; i < 40; i++) { const [level, pcm] = levels[i % 3]; audio(1600, level); retained.push(pcm); }
  await advance(1000); await tick();
  const second = Socket.latest!; expect(second).not.toBe(first);
  // A slow uplink: every chunk fills the send buffer until the network takes it.
  second.send = data => { second.sent.push(data); if (data instanceof ArrayBuffer) second.bufferedAmount += 300_000; };
  second.open();
  const chunks = () => second.sent.filter((v): v is ArrayBuffer => v instanceof ArrayBuffer).map(v => new Int16Array(v)[0]);
  expect(chunks()).toHaveLength(1);
  for (let i = 0; i < 2 * DICTATION_STALL_MS / 1000; i++) {
    await advance(1000); second.emit({ tokens: [] }); second.bufferedAmount = 0; audio(1600, 0.25);
  }
  // Thirty seconds of a full but draining socket: kept, and the backlog went out in order, once.
  expect(Socket.latest).toBe(second); expect(second.readyState).toBe(Socket.OPEN); expect(current.reconnecting).toBe(false);
  expect(chunks()).toHaveLength(31);
  expect(chunks()).toEqual(retained.slice(0, 31));
  // The network stops taking anything: replaced once the socket has made no progress for the stall limit.
  for (let i = 1; i < DICTATION_STALL_MS / 1000; i++) { await advance(1000); second.emit({ tokens: [] }); audio(1600, 0.5); }
  expect(second.readyState).toBe(Socket.OPEN); expect(chunks()).toHaveLength(31);
  await advance(1000); second.emit({ tokens: [] }); audio(1600, 0.5);
  expect(second.readyState).toBe(3); await settle(); expect(current.reconnecting).toBe(true);
  expect(await current.stop()).toBe("recovered tail"); expect(errors).toEqual([]);
});

test("reconnect: a failure that recurs on every new connection still runs out of budget instead of reconnecting forever", async () => {
  mount(); await current.start(); audio(1600, 0.25);
  const seen = new Set<Socket>();
  let elapsed = 0;
  for (; elapsed < 170 && errors.length === 0; elapsed++) {
    const ws = Socket.latest!;
    if (!seen.has(ws)) {
      seen.add(ws); ws.open();
      // Every connection answers once, then fails the same way.
      ws.emit({ tokens: [] }); ws.emit({ error_code: 503, error_message: "overloaded" });
    }
    await advance(1000); audio(1600, 0.5);
  }
  await tick(); await settle();
  // The budget ran out on failing time, well before the buffer could fill.
  expect(elapsed).toBeLessThanOrEqual(DICTATION_RECONNECT_MS / 1000 + 5);
  expect(seen.size).toBeGreaterThan(5); expect(seen.size).toBeLessThan(20);
  expect(uploads).toHaveLength(1); expect(unclaimed).toEqual(["recovered tail"]); expect(errors).toHaveLength(1);
  expect((["en", "uk"] as const).map(locale => translate(locale, "dictation.reconnectFailed", { seconds: 90 }))).toContain(errors[0]);
  expect(traces.at(-1)).toMatchObject({ outcome: "reconnect-limit" });
});

test("reconnect: time on a healthy connection does not spend the budget of the next drop", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open(); audio(1600, 0.25);
  first.drop(); await advance(1000); await tick();
  const second = Socket.latest!; second.open(); second.emit({ tokens: [] }); await settle();
  expect(current.reconnecting).toBe(false);
  // A long pause with nothing to commit: the provider keeps answering, the budget stands still.
  for (let i = 0; i < 10; i++) { await advance(DICTATION_STALL_MS - 1000); audio(1600, 0); second.emit({ tokens: [] }); }
  second.drop(); await settle();
  expect(current.reconnecting).toBe(true); expect(errors).toEqual([]); expect(uploads).toHaveLength(0);
  await advance(2000); await tick();
  const third = Socket.latest!; expect(third).not.toBe(second); third.open();
  const stopped = current.stop(); third.emit({ finished: true });
  expect(await stopped).toBe(""); expect(errors).toEqual([]); expect(uploads).toHaveLength(0);
});

test("batch: a silent final tail after confirmed segments completes without reporting missing words", async () => {
  mount(); let call = 0; batchAnswer = () => Response.json({ text: ++call === 1 ? "part 1" : "" });
  tokenAnswer = async () => new Response(null, { status: 409 });
  await current.start(); await tick();
  // The first segment ends in the silence from second 50, so everything after it is silent.
  for (let second = 0; second < 65; second++) { audio(16000, second >= 50 ? 0 : 0.25); await tick(); }
  await settle();
  expect(commits).toEqual(["part 1"]);
  expect(await current.stop()).toBe("");
  expect(uploads).toHaveLength(2); expect(errors).toEqual([]); expect(unclaimed).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ outcome: "complete", batchOutcome: "ok", commits: 1 });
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

test("an hour: a live recording keeps going past two minutes and through a five-minute pause, and stops only at the cap", async () => {
  const restore = fakeRecordingClock();
  try {
    mount(); const rate = 1000; AudioFixture.rate = rate;
    await current.start(); const ws = Socket.latest!; ws.open();
    let said = 0;
    for (let t = 0; t < CAP_SECONDS; t++) {
      if (t === 121) { await settle(); expect(current.phase).toBe("rec"); expect(errors).toEqual([]); expect(uploads).toHaveLength(0); }
      // Speech with an endpoint every ten seconds, and five minutes of silence from minute ten.
      const silent = t >= 600 && t < 900;
      const from = (t - (t % 10)) * 1000;
      audio(rate, silent ? 0 : 0.25);
      if (silent) ws.emit({ tokens: [], final_audio_proc_ms: (t + 1) * 1000 });
      else if (t % 10 === 9) { said++; ws.emit({ ...segment(`s${t}`, from, (t + 1) * 1000), final_audio_proc_ms: (t + 1) * 1000 }); }
      else ws.emit({ tokens: [{ text: "…", is_final: false, start_ms: from }], final_audio_proc_ms: from });
      if (t === CAP_SECONDS - 1) { await settle(); expect(current.phase).toBe("rec"); expect(current.capStopped).toBe(false); expect(errors).toEqual([]); }
      await advance(1000);
    }
    await settle();
    // The cap's tick stopped the recording and the stream drains.
    expect(current.elapsed).toBe(CAP_SECONDS); expect(current.capStopped).toBe(true); expect(current.phase).toBe("busy");
    expect(ws.sent.at(-1)).toBe("");
    ws.emit({ finished: true }); await settle();
    expect(current.phase).toBe("idle"); expect(errors).toEqual([]); expect(uploads).toHaveLength(0);
    expect(Socket.latest).toBe(ws); expect(commits).toHaveLength(said);
    // The retained audio never grew past one utterance, even across the long pause.
    expect(traces.at(-1)).toMatchObject({ outcome: "complete", reconnects: 0, capturedSamples: CAP_SECONDS * rate });
    expect((traces.at(-1) as { peakBufferedSamples: number }).peakBufferedSamples).toBeLessThanOrEqual(10 * rate);
  } finally { restore(); }
});

test("an hour: a batch recording (an OpenAI token after capture began) keeps transcribing in segments and stops only at the cap", async () => {
  const restore = fakeRecordingClock();
  try {
    mount(); const rate = 1000; AudioFixture.rate = rate;
    let call = 0; batchAnswer = () => Response.json({ text: `part ${++call}` });
    let resolve!: (r: Response) => void; tokenAnswer = () => new Promise(r => { resolve = r; });
    const started = current.start(); await tick();
    audio(rate, 0.25); resolve(Response.json({ provider: "openai", token: "fixture" })); await started; await tick();
    for (let t = 0; t < CAP_SECONDS; t++) {
      if (t) audio(rate, 0.25);
      if (t === 121) { await settle(); expect(current.phase).toBe("rec"); expect(errors).toEqual([]); expect(uploads.length).toBeGreaterThan(0); }
      if (t === CAP_SECONDS - 1) { await settle(); expect(current.phase).toBe("rec"); expect(current.capStopped).toBe(false); expect(errors).toEqual([]); }
      await advance(1000);
    }
    await settle();
    expect(current.capStopped).toBe(true); expect(current.phase).toBe("idle"); expect(errors).toEqual([]);
    // Every captured sample was transcribed exactly once, in order, and no upload held more than one segment.
    expect(uploads.reduce((sum, file) => sum + samplesOf(file), 0)).toBe(CAP_SECONDS * rate);
    expect(Math.max(...uploads.map(samplesOf))).toBeLessThanOrEqual(DICTATION_UNCONFIRMED_SECONDS * rate);
    expect([...commits, ...unclaimed]).toEqual(uploads.map((_, index) => `part ${index + 1}`));
    expect(traces.at(-1)).toMatchObject({ outcome: "complete", path: "batch", capturedSamples: CAP_SECONDS * rate });
    expect((traces.at(-1) as { peakBufferedSamples: number }).peakBufferedSamples).toBeLessThanOrEqual((DICTATION_UNCONFIRMED_SECONDS + 1) * rate);
  } finally { restore(); }
});

test("silence: audio the provider finalised with nothing pending is not retained, up to the next word's start", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  audio(1600, 0.25); first.emit(segment("said", 0, 100));
  audio(1600, 0); audio(1600, 0);
  first.emit({ tokens: [{ text: "ne", is_final: false, start_ms: 250 }], final_audio_proc_ms: 300 });
  audio(1600, 0.5);
  first.drop(); await advance(1000); await tick();
  const second = Socket.latest!; expect(second).not.toBe(first); second.open();
  // The seam moved through the pause to where the unfinished word begins, and no further.
  expect(pcmOf(second)).toEqual([...Array(800).fill(0), ...Array(1600).fill(16383)]);
  second.emit(segment("next", 0, 150));
  const stopped = current.stop(); second.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["said", "next"]); expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
});

test("silence: a final word still waiting for its endpoint keeps its audio for the next connection", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  audio(1600, 0.25); first.emit(segment("said", 0, 100));
  audio(1600, 0.5); audio(1600, 0);
  first.emit({ tokens: [{ text: " more", is_final: true, start_ms: 100, end_ms: 200 }], final_audio_proc_ms: 300 });
  first.drop(); await advance(1000); await tick();
  const second = Socket.latest!; second.open();
  expect(pcmOf(second)).toEqual([...Array(1600).fill(16383), ...Array(1600).fill(0)]);
  const stopped = current.stop(); second.emit(segment("more", 0, 100)); second.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["said", "more"]); expect(uploads).toHaveLength(0);
});

test("rotation: a stream the provider ends at its session limit continues on a new one from the confirmed seam", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  audio(1600, 0.25); first.emit(segment("before", 0, 100)); audio(1600, 0.5);
  // The provider's answer when a temporary key's stream length runs out.
  first.emit({ error_code: 403, error_message: "Temporary API key session duration limit exceeded" }); first.drop(); await settle();
  expect(current.phase).toBe("rec"); expect(errors).toEqual([]);
  audio(1600, 0.75); await advance(1000); await tick();
  const second = Socket.latest!; expect(second).not.toBe(first); second.open();
  expect(pcmOf(second)).toEqual([...Array(1600).fill(16383), ...Array(1600).fill(24575)]);
  second.emit(segment("after", 0, 200));
  const stopped = current.stop(); second.emit({ finished: true });
  expect(await stopped).toBe(""); expect(commits).toEqual(["before", "after"]); expect(uploads).toHaveLength(0); expect(errors).toEqual([]);
});

/* Each way a live connection is retired is recorded, so a stall can be told from an identity failure afterwards. */
const retirePaths: Array<[string, string, (ws: Socket) => void | Promise<void>]> = [
  ["a network close", "network-close", ws => ws.drop()],
  ["a socket error event", "socket-error", ws => { ws.dispatchEvent(new Event("error")); }],
  ["a provider error frame", "provider-error", ws => ws.emit({ error_code: 503, error_message: "overloaded" })],
  ["a stream the provider ended while recording", "provider-finished", ws => ws.emit({ finished: true })],
  ["two finals sharing one timestamp range", "identity", ws => ws.emit({ tokens: [
    { text: "a", is_final: true, start_ms: 0, end_ms: 50 }, { text: "b", is_final: true, start_ms: 0, end_ms: 50 }] })],
  ["an endpoint after untimed finals", "identity", ws => ws.emit({ tokens: [{ text: "a", is_final: true }, { text: "<end>", is_final: true }] })],
  ["an oversized frame", "frame-limit", ws => { ws.dispatchEvent(new MessageEvent("message", { data: " ".repeat(1048577) })); }],
  ["a send that throws", "send-failed", ws => { ws.send = () => { throw new Error("closed"); }; audio(1600); }],
  ["a send buffer that stays full", "socket-full", async ws => { ws.bufferedAmount = 300000; audio(1600); await advance(DICTATION_STALL_MS); audio(1600); }],
  ["a connection that ignores the probe", "stall", async () => {
    audio(1600); await advance(DICTATION_STALL_MS); audio(1600); await advance(DICTATION_PROBE_MS); audio(1600);
  }],
];
test.each(retirePaths)("retire reason: %s is recorded as %s", async (_, reason, retire) => {
  mount(); await current.start(); const ws = Socket.latest!; ws.open(); audio(1600); ws.emit({ tokens: [] });
  await retire(ws); await settle();
  expect(ws.readyState).toBe(3); expect(current.reconnecting).toBe(true); expect(errors).toEqual([]);
  expect(await current.stop()).toBe("recovered tail");
  expect(traces.at(-1)).toMatchObject({ retireReasons: [reason], providerErrorCode: reason === "provider-error" ? 503 : null });
});

test("retire reason: a socket that never opens is recorded as connect-deadline", async () => {
  mount(); await current.start(); const ws = Socket.latest!; audio(1600); await advance(DICTATION_CONNECT_MS); await settle();
  expect(current.reconnecting).toBe(true);
  expect(await current.stop()).toBe("recovered tail"); expect(ws.sent).toEqual([]);
  expect(traces.at(-1)).toMatchObject({ retireReasons: ["connect-deadline"], providerErrorCode: null });
});

/* The outage clock starts when the failing attempt or stall began, so the budget runs out before the buffer fills. */
test("batch: a route that never answers ends on the reconnect budget, never on a full buffer", async () => {
  mount(); tokenAnswer = async () => new Response(null, { status: 409 });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (!String(url).endsWith("/transcribe")) return oldFetch(url as string, init);
    uploads.push((init!.body as FormData).get("file") as File);
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
  }) as typeof fetch;
  try {
    await current.start(); await tick();
    let second = 0;
    for (; second < 400 && errors.length === 0; second++) { audio(16000, 0.25); await advance(1000); }
    await settle();
    expect(errors).toHaveLength(1);
    const lost = (["en", "uk"] as const).flatMap(locale => [translate(locale, "dictation.reconnectLost", { seconds: 90 }), translate(locale, "dictation.reconnectFailed", { seconds: 90 })]);
    expect(lost).toContain(errors[0]);
    expect((["en", "uk"] as const).map(locale => translate(locale, "dictation.bufferLimit"))).not.toContain(errors[0]);
    expect(unclaimed).toEqual([]); expect(commits).toEqual([]);
    const trace = traces.at(-1) as { outcome: string; peakBufferedSamples: number; reconnects: number };
    expect(trace.outcome).toBe("incomplete"); expect(trace.reconnects).toBeGreaterThan(0);
    expect(trace.peakBufferedSamples).toBeLessThan(DICTATION_BUFFER_SAMPLES);
    // Segment attempts, then one recovery upload of everything retained.
    expect(samplesOf(uploads.at(-1)!)).toBe(trace.peakBufferedSamples);
  } finally { globalThis.fetch = oldFetch; }
});

test("reconnect: connections that open but never answer spend the budget from the first quiet send, before the buffer fills", async () => {
  mount(); await current.start(); const first = Socket.latest!; first.open();
  // A minute of speech the provider answers but has not confirmed yet.
  for (let second = 0; second < 60; second++) { audio(16000, 0.25); first.emit({ tokens: [] }); await advance(1000); }
  // From here on every connection opens and then answers nothing, not even the probe.
  const seen = new Set<Socket>([first]);
  for (let second = 0; second < 200 && errors.length === 0; second++) {
    const ws = Socket.latest!;
    if (!seen.has(ws)) { seen.add(ws); ws.open(); }
    audio(16000, 0.5); await advance(1000);
  }
  await tick(); await settle();
  expect(errors).toHaveLength(1);
  expect((["en", "uk"] as const).map(locale => translate(locale, "dictation.reconnectFailed", { seconds: 90 }))).toContain(errors[0]);
  expect(unclaimed).toEqual(["recovered tail"]);
  const trace = traces.at(-1) as { outcome: string; peakBufferedSamples: number; retireReasons: string[] };
  expect(trace.outcome).toBe("reconnect-limit"); expect(trace.retireReasons.every(reason => reason === "stall")).toBe(true);
  expect(trace.peakBufferedSamples).toBeLessThan(DICTATION_BUFFER_SAMPLES);
  expect(samplesOf(uploads[0])).toBe(trace.peakBufferedSamples);
});
