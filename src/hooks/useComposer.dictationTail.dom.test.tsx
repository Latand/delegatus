import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { useComposer, type UseComposerReturn } from "@/hooks/useComposer";
import { invalidateLiveToken } from "@/hooks/useDictation";
import { en } from "@/lib/i18n/en";

/*
 * An incomplete stop always leaves a visible missing-tail warning.
 *
 * Every case drives the real `useComposer` over fake sockets (OpenAI's
 * transcription socket and Soniox's) and reads the composer's
 * own `status` after the received text has been inserted: inserting text clears
 * the status, so a warning raised before the insert is lost.
 */

const dom = new Window();
const saved = new Map<string, PropertyDescriptor | undefined>();
const originalNow = Date.now;
const realSetTimeout = globalThis.setTimeout;
let now = 1_800_000_000_000;
let nextTimer = 0;
const timers = new Map<number, { at: number; run: () => void }>();
const originalWindowTimeout = dom.setTimeout.bind(dom);
const originalWindowClear = dom.clearTimeout.bind(dom);
dom.setTimeout = ((run: () => void, ms = 0) => { const id = ++nextTimer; timers.set(id, { at: now + ms, run }); return id; }) as unknown as typeof dom.setTimeout;
dom.clearTimeout = ((id: number) => { timers.delete(id); }) as unknown as typeof dom.clearTimeout;
(dom as unknown as { matchMedia(query: string): unknown }).matchMedia = (query: string) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
});
Date.now = () => now;
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
/* React commits state through its own scheduler; a real timer lets it drain. */
const settleReact = () => new Promise<void>((resolve) => realSetTimeout(resolve, 20));
async function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const entry = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!entry) break;
    now = entry[1].at; timers.delete(entry[0]); entry[1].run(); await tick();
  }
  now = end; await tick(); await settleReact();
}

const track = { enabled: true, stop() {} };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
Object.defineProperty(dom.navigator, "mediaDevices", { value: { getUserMedia: async () => stream } });
class AudioFixture {
  static processors: Array<{ onaudioprocess: ((e: unknown) => void) | null; connect(): void; disconnect(): void }> = [];
  sampleRate = 16000; destination = {};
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
  drop() { this.readyState = 3; this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "fixture" })); }
}
let provider = "openai";
/* A lost connection after Stop recovers through the batch route; here that recovery fails too. */
const fakeFetch = (async (url: unknown) => {
  const target = String(url);
  if (target.endsWith("/diagnostics")) return new Response(null, { status: 204 });
  if (target.endsWith("/token")) return Response.json({ provider, token: "fixture" });
  if (target.endsWith("/backend")) return Response.json({ backend: provider });
  if (target.endsWith("/api/transcribe")) return new Response(null, { status: 503 });
  throw new Error(`Unexpected fixture request ${target}`);
}) as typeof fetch;
for (const [key, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, Node: dom.Node,
  requestAnimationFrame: () => 1, cancelAnimationFrame() {}, AudioContext: AudioFixture, WebSocket: Socket,
  fetch: fakeFetch,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

let root: Root | undefined;
let composer: UseComposerReturn;
const submitted: unknown[] = [];
function Harness() {
  const result = useComposer({ initialText: () => "", persistText: () => {}, submit: (text?: string) => { submitted.push(text); } });
  useLayoutEffect(() => { composer = result; });
  return null;
}
function mount(which: string) {
  provider = which;
  invalidateLiveToken(); AudioFixture.processors = []; Socket.latest = undefined; submitted.length = 0;
  const host = dom.document.createElement("div"); dom.document.body.append(host);
  root = createRoot(host as unknown as HTMLElement); flushSync(() => root!.render(<Harness />));
}
function audio(value = 0.25) {
  AudioFixture.processors.at(-1)!.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(1600).fill(value) } });
}
/* One spoken turn: 400 ms of speech and the 700 ms pause after which the client commits it. */
function phrase() { for (let i = 0; i < 4; i++) audio(); for (let i = 0; i < 7; i++) audio(0); }
/* OpenAI's answer to one commit: its item, a partial and the final transcript. */
function turn(ws: Socket, item: string, text: string) {
  ws.emit({ type: "input_audio_buffer.committed", item_id: item, previous_item_id: null });
  ws.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: item, delta: text.slice(0, 3) });
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: item, transcript: text });
}
const draft = () => composer.textRef.current;
/* The existing message in the active language; no new copy. */
const missingTail = () => ({ kind: "err" as const, text: en["dictation.tailMissing"] });

afterEach(() => { flushSync(() => root?.unmount()); root = undefined; timers.clear(); dom.document.body.replaceChildren(); });
afterAll(async () => {
  await new Promise((resolve) => realSetTimeout(resolve, 20));
  Date.now = originalNow; dom.setTimeout = originalWindowTimeout; dom.clearTimeout = originalWindowClear;
  for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); }
});

test("OpenAI: confirmed words join the typed draft while recording, the draft stays editable and nothing is sent", async () => {
  mount("openai");
  composer.setText("Typed first.");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  phrase(); turn(ws, "item-1", "Привіт, як справи?"); await settleReact();
  expect(draft()).toBe("Typed first. Привіт, як справи?");
  expect(composer.dictation.phase).toBe("rec");
  composer.setText(draft() + " edited");
  phrase(); turn(ws, "item-2", "Как дела?"); await settleReact();
  expect(draft()).toBe("Typed first. Привіт, як справи? edited Как дела?");
  expect(await composer.dictation.stop()).toBe("");
  await settleReact();
  expect(draft()).toBe("Typed first. Привіт, як справи? edited Как дела?");
  expect(submitted).toEqual([]); expect(composer.status).toBeNull();
});

test("OpenAI: Stop, then the drain deadline without the final, keeps the draft and says the tail is missing", async () => {
  mount("openai");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  phrase(); turn(ws, "item-1", "received words"); audio();
  const stopped = composer.dictation.stop(); await tick();
  await advance(8000);
  expect(await stopped).toBeNull();
  expect(draft()).toBe("received words");
  expect(composer.status).toEqual(missingTail());
});

test("OpenAI: a close after Stop and before the final keeps the draft and says the tail is missing", async () => {
  mount("openai");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  phrase(); turn(ws, "item-1", "received words"); audio();
  const stopped = composer.dictation.stop(); await tick();
  ws.drop();
  expect(await stopped).toBeNull();
  await settleReact();
  expect(draft()).toBe("received words");
  expect(composer.status).toEqual(missingTail());
});

test("OpenAI: a close after Stop with nothing received still says the tail is missing", async () => {
  mount("openai");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio();
  const stopped = composer.dictation.stop(); await tick();
  ws.drop();
  expect(await stopped).toBeNull();
  await settleReact();
  expect(draft()).toBe("");
  expect(composer.status).toEqual(missingTail());
});

test("Soniox control: the Stop deadline keeps the committed draft and says the tail is missing", async () => {
  mount("soniox");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio();
  ws.emit({ tokens: [{ text: "kept", start_ms: 0, end_ms: 100, is_final: true }, { text: "<end>", is_final: true }] });
  ws.emit({ tokens: [{ text: "unconfirmed", is_final: false }] });
  const stopped = composer.dictation.stop(); await tick();
  await advance(8000);
  expect(await stopped).toBeNull();
  expect(draft()).toBe("kept");
  expect(composer.status).toEqual(missingTail());
});
