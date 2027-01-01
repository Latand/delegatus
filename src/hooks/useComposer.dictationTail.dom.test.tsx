import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { ConversationComposer } from "@/components/ConversationComposer";
import { readOutbox, resetOutboxForTests } from "@/components/conversation/outbox";
import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import { withComposerSubmission } from "@/lib/composerSubmissionPayloads";
import type { FileEntry } from "@/lib/types";
import { KanbanTaskComposer } from "@/components/kanban/KanbanDrafts";
import { TaskSheet } from "@/components/tasks/TaskSheet";
import { ComposerBar } from "@/components/ComposerBar";
import { useComposer, type UseComposerReturn } from "@/hooks/useComposer";
import { invalidateLiveToken } from "@/hooks/useDictation";
import { getLocale, setLocale, translate } from "@/lib/i18n";
import { en } from "@/lib/i18n/en";
import { DICTATION_BUFFER_SAMPLES, DICTATION_DRAIN_MS } from "@/lib/transcribe/dictationSession";
import { dictationAudioStore } from "@/lib/transcribe/dictationAudioStore";
import { installComposerStorageForTests, type ComposerStorageForTests } from "@/test-helpers/composerStorage";

/*
 * An incomplete stop never erases what was on screen and always says exactly
 * what is kept: the words in the field, the audio in this browser or not.
 *
 * Every case drives the real `useComposer` over fake sockets (OpenAI's
 * transcription socket and Soniox's), a fake microphone and, where a composer
 * keeps its audio, a process-local IndexedDB. It reads the composer's own
 * `status` after the received text has been inserted: inserting text clears
 * the status, so a warning raised before the insert is lost.
 */

let phone = false;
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
  matches: phone && query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {},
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
class Socket extends dom.EventTarget {
  static CONNECTING = 0; static OPEN = 1;
  static latest: Socket | undefined;
  readyState = 0; bufferedAmount = 0; sent: Array<string | ArrayBuffer> = [];
  constructor() { super(); Socket.latest = this; }
  send(data: string | ArrayBuffer) { this.sent.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.dispatchEvent(new dom.Event("open")); }
  emit(value: unknown) { this.dispatchEvent(new dom.MessageEvent("message", { data: JSON.stringify(value) })); }
  drop() { this.readyState = 3; this.dispatchEvent(Object.assign(new dom.Event("close"), { code: 1006, reason: "fixture" })); }
}
let provider = "openai";
/* A lost connection after Stop recovers through the batch route; by default that recovery fails too. */
let batchAnswer = () => new Response(null, { status: 503 });
const uploads: number[] = [];
const uploadSizes: number[] = [];
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  const target = String(url);
  if (target.endsWith("/api/tasks") && init?.method === "POST") {
    submitted.push(JSON.parse(String(init.body)).text);
    return Response.json({ error: "Task refused" }, { status: 409 });
  }
  if (target.endsWith("/diagnostics")) return new Response(null, { status: 204 });
  if (target.endsWith("/token") && provider === "chatgpt") return new Response(null, { status: 409 });
  if (target.endsWith("/token")) return Response.json({ provider, token: "fixture" });
  if (target.endsWith("/backend")) return Response.json({ backend: provider });
  if (target.endsWith("/api/transcribe")) { uploads.push(1); uploadSizes.push(((init!.body as FormData).get("file") as File).size); return batchAnswer(); }
  throw new Error(`Unexpected fixture request ${target}`);
}) as typeof fetch;
for (const [key, value] of Object.entries({
  Event: dom.Event, CustomEvent: dom.CustomEvent, sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLButtonElement: dom.HTMLButtonElement,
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
/* The real composer bar, so an edit goes through the field the operator types in. With a
   scope, the composer keeps its dictation audio in IndexedDB under that draft key. */
let scope: string | undefined;
function BarHarness({ initial = "" }: { initial?: string }) {
  const result = useComposer({ initialText: () => initial, persistText: () => {}, submit: (text?: string) => { submitted.push(text); }, dictationScope: scope, holdInputWhileBusy: false });
  useLayoutEffect(() => { composer = result; });
  return (
    <ComposerBar composer={result} placeholder="Prompt" textareaAriaLabel="Prompt" imageAriaLabel="Add images"
      leftSlot={null} sendLabelIdle="Send" sendLabelRecording="Stop" />
  );
}
function mount(which: string, bar = false, keepScope = false, initial = "") {
  if (!keepScope) scope = undefined;
  provider = which; batchAnswer = () => new Response(null, { status: 503 }); uploads.length = 0; uploadSizes.length = 0;
  invalidateLiveToken(); AudioFixture.processors = []; Socket.latest = undefined; submitted.length = 0;
  const host = dom.document.createElement("div"); dom.document.body.append(host);
  root = createRoot(host as unknown as HTMLElement); flushSync(() => root!.render(bar ? <BarHarness initial={initial} /> : <Harness />));
}
const field = () => dom.document.querySelector("textarea") as unknown as HTMLTextAreaElement;
/* Types into the field through React's own change handler, the way the other
   composer tests drive it; the test DOM does not deliver its input event there. */
function type(value: string) {
  const el = field();
  const props = (el as unknown as Record<string, { onChange(event: unknown): void }>)[Object.keys(el).find((key) => key.startsWith("__reactProps$"))!]!;
  flushSync(() => { el.value = value; props.onChange({ target: el, currentTarget: el }); });
}
const delta = (ws: Socket, item: string, text: string) =>
  ws.emit({ type: "conversation.item.input_audio_transcription.delta", item_id: item, delta: text });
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
/* What a lost transcription says, exactly, in the active language. */
const lost = (seconds: number, shown: boolean, saved: boolean) => [en["dictation.notRecognized"].replace("{seconds}", String(seconds)),
  en[shown ? "dictation.shownKept" : "dictation.nothingShown"], en[saved ? "dictation.audioSaved" : "dictation.audioNotSaved"]].join(" ");
const lostStatus = (seconds: number, shown: boolean) => ({ kind: "err" as const, text: `Transcription failed (HTTP 503). ${lost(seconds, shown, false)}` });
const notice = () => dom.document.querySelector("[data-testid='dictation-stored']") as unknown as HTMLElement | null;
const retryButton = () => dom.document.querySelector("[data-dictation-retry]") as unknown as HTMLButtonElement | null;
const soniox = (ws: Socket, text: string) => ws.emit({ tokens: [{ text, is_final: false }] });
const final = (ws: Socket, text: string, end: number) => ws.emit({ tokens: [{ text, start_ms: 0, end_ms: end, is_final: true }, { text: "<end>", is_final: true }] });
let storage: ComposerStorageForTests | null = null;
/* The fake IndexedDB settles on microtasks and React on its scheduler; a few real turns drain both. */
const settleAll = async () => { for (let i = 0; i < 5; i++) { await tick(); await settleReact(); } };

afterEach(() => {
  flushSync(() => root?.unmount()); root = undefined; timers.clear(); dom.document.body.replaceChildren();
  phone = false;
  storage?.uninstall(); storage = null;
});
afterAll(async () => {
  await new Promise((resolve) => realSetTimeout(resolve, 20));
  Date.now = originalNow; dom.setTimeout = originalWindowTimeout; dom.clearTimeout = originalWindowClear;
  for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); }
});

test.each([
  ["en", "Transcription failed (HTTP 500).", 502, "transcription backend: HTTP 500"],
  ["uk", "Помилка розпізнавання мовлення (HTTP 500).", 502, "transcription backend: HTTP 500"],
  ["en", "Transcription failed (HTTP 502).", 502, "transcription backend: HTTP 500: private provider detail"],
  ["uk", "Помилка розпізнавання мовлення (HTTP 503).", 503, null],
  ["en", "Sign in to ChatGPT again.", 502, "ChatGPT session expired"],
] as const)("a rejected batch keeps the draft and blocks voice send (%s, %s)", async (locale, reason, status, error) => {
  const previous = getLocale();
  setLocale(locale);
  try {
    mount("soniox", true);
    batchAnswer = () => error === null ? new Response("untrusted response", { status }) : Response.json({ error }, { status });
    type("Typed words");
    await composer.dictation.start(); await tick();
    const ws = Socket.latest!;
    ws.open(); audio(); audio();
    final(ws, "confirmed words", 100);
    soniox(ws, "shown words");
    const sending = composer.stopAndSend();
    await tick(); ws.drop();
    await sending; await settleReact();
    expect(uploads).toHaveLength(1);
    expect(submitted).toEqual([]);
    expect(draft()).toBe("Typed words confirmed words shown words");
    expect(field().value).toBe(draft());
    const message = dom.document.querySelector('[data-testid="composer-status"]')?.textContent;
    expect(message).toBe([reason, translate(locale, "dictation.notRecognized", { seconds: 1 }),
      translate(locale, "dictation.shownKept"), translate(locale, "dictation.audioNotSaved")].join(" "));
  } finally { flushSync(() => setLocale(previous)); }
});

test("batch-only dictation reports a rejected WAV and keeps the recording for retry", async () => {
  storage = installComposerStorageForTests(); scope = "draft-batch";
  mount("chatgpt", true, true);
  type("Typed words");
  batchAnswer = () => Response.json({ error: "transcription backend: HTTP 500" }, { status: 502 });
  await composer.dictation.start(); await tick(); audio();
  await composer.stopAndSend(); await settleAll();
  expect(uploads).toHaveLength(1);
  expect(submitted).toEqual([]);
  expect(field().value).toBe("Typed words");
  expect(notice()!.textContent).toContain(`Transcription failed (HTTP 500). ${lost(1, false, true)}`);
  expect(retryButton()).not.toBeNull();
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

test("OpenAI: the typed draft stays editable in the field while live words are shown; the edit survives completion and nothing is sent", async () => {
  mount("openai", true);
  flushSync(() => composer.setText("Typed first."));
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 4; i++) audio();
  delta(ws, "item-1", "Привіт"); await settleReact();
  expect(field().readOnly).toBe(false);
  expect(field().value).toBe("Typed first. Привіт");
  // An edit of the typed draft in front of the live word is kept.
  type("Typed first, edited. Привіт"); await settleReact();
  expect(draft()).toBe("Typed first, edited.");
  expect(field().value).toBe("Typed first, edited. Привіт");
  // An edit inside the live word is undone; the provider still owns it.
  type("Typed first, edited. Прив");
  expect(field().value).toBe("Typed first, edited. Привіт");
  expect(draft()).toBe("Typed first, edited.");
  delta(ws, "item-1", ", як"); await settleReact();
  expect(field().value).toBe("Typed first, edited. Привіт, як");
  for (let i = 0; i < 7; i++) audio(0);
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item-1", previous_item_id: null });
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1", transcript: "Привіт, як справи?" });
  await settleReact();
  // The edit survived and the dictated words joined it once.
  expect(draft()).toBe("Typed first, edited. Привіт, як справи?");
  expect(field().value).toBe(draft());
  expect(await composer.dictation.stop()).toBe(""); await settleReact();
  expect(draft()).toBe("Typed first, edited. Привіт, як справи?");
  expect(submitted).toEqual([]); expect(composer.status).toBeNull();
});

test("the next partial keeps a new caret and accepts typing inside the previous utterance", async () => {
  mount("openai", true);
  type("abc");
  await composer.dictation.start(); await tick();
  const ws = Socket.latest!; ws.open();
  const el = field();
  el.focus();
  phrase(); turn(ws, "first", "hello"); await settleReact();
  expect(el.value).toBe("abc hello");
  el.setSelectionRange(5, 5);
  for (let i = 0; i < 4; i++) audio();
  delta(ws, "second", "world"); await settleReact();
  expect(el.value).toBe("abc hello world");
  expect([el.selectionStart, el.selectionEnd]).toEqual([5, 5]);
  type(el.value.slice(0, el.selectionStart) + "!" + el.value.slice(el.selectionEnd));
  expect(draft()).toBe("abc h!ello");
  expect(el.value).toBe("abc h!ello world");
  composer.dictation.discard();
});

test.each(["partial", "commit", "commit with selection", "changed preview"])("a spoken %s waits for the IME to finish the draft", async kind => {
  mount("openai", true);
  type("abc");
  await composer.dictation.start(); await tick();
  const ws = Socket.latest!; ws.open();
  const el = field();
  el.focus();
  const send = (name: string) => flushSync(() => el.dispatchEvent(new dom.Event(name) as unknown as Event));
  const preview = kind === "changed preview" ? " hel" : "";
  if (preview) {
    for (let i = 0; i < 4; i++) audio();
    delta(ws, "first", "hel"); await settleReact();
    expect(el.value).toBe("abc hel");
    el.setSelectionRange(3, 3);
  }
  send("compositionstart");
  el.value = "abcに" + preview;
  el.setSelectionRange(4, 4);
  send("input");
  if (kind.startsWith("commit")) { phrase(); turn(ws, "first", "hello"); }
  else if (preview) delta(ws, "first", "lo");
  else {
    for (let i = 0; i < 4; i++) audio();
    delta(ws, "first", "hello");
  }
  await settleReact();
  expect([el.value, el.selectionStart, el.selectionEnd]).toEqual(["abcに" + preview, 4, 4]);
  el.value = "abc日" + preview;
  if (!preview) send("input");
  expect(el.value).toBe("abc日" + preview);
  const start = kind === "commit with selection" ? 1 : 4;
  el.setSelectionRange(start, 4, "backward");
  el.scrollTop = 23;
  send("compositionend");
  await settleReact();
  expect(el.value).toBe("abc日 hello");
  expect([el.selectionStart, el.selectionEnd, el.selectionDirection, el.scrollTop]).toEqual([start, 4, "backward", 23]);
  expect(draft()).toBe(kind.startsWith("commit") ? "abc日 hello" : "abc日");
  composer.dictation.discard();
});

test.each([0, 9])("IME completion keeps a blank line and a selection of length %i before final speech", async length => {
  phone = true;
  mount("openai", true);
  const beginning = "A long draft with words. ".repeat(20).trim();
  type(beginning);
  await composer.dictation.start(); await tick();
  const ws = Socket.latest!; ws.open();
  const el = field();
  el.focus();
  const send = (name: string) => flushSync(() => el.dispatchEvent(new dom.Event(name) as unknown as Event));
  send("compositionstart");
  el.value = beginning + "に\n\n";
  send("input");
  phrase(); turn(ws, "first", "hello");
  await settleReact();
  expect(el.value).toBe(beginning + "に\n\n");
  const composed = beginning + "日\n\n";
  el.value = composed;
  send("input");
  el.setSelectionRange(composed.length - length, composed.length, length ? "backward" : "none");
  el.scrollTop = 73;
  send("compositionend");
  await settleReact();
  expect(el.value).toBe(composed + "hello");
  expect(draft()).toBe(el.value);
  expect([el.selectionStart, el.selectionEnd, el.selectionDirection, el.scrollTop])
    .toEqual([composed.length - length, composed.length, length ? "backward" : "none", 73]);
  composer.dictation.discard();
});

test("live words and their commit keep a backward selection up to the draft boundary", async () => {
  mount("openai", true);
  flushSync(() => composer.setText("Typed first.   "));
  await composer.dictation.start(); await tick();
  const ws = Socket.latest!;
  ws.open();
  const el = field();
  el.focus();
  el.setSelectionRange(3, 12, "backward");
  const selection = () => [el.selectionStart, el.selectionEnd, el.selectionDirection];
  for (let i = 0; i < 4; i++) audio();
  for (const part of ["One", " two", " three"]) {
    delta(ws, "item-1", part);
    await settleReact();
    expect(selection()).toEqual([3, 12, "backward"]);
  }
  expect(el.value).toBe("Typed first.   One two three");
  for (let i = 0; i < 7; i++) audio(0);
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item-1", previous_item_id: null });
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1", transcript: "One, two, three." });
  await settleReact();
  expect(el.value).toBe("Typed first.   One, two, three.");
  expect(selection()).toEqual([3, 12, "backward"]);
  await composer.dictation.stop();
});

test("OpenAI: Stop with the socket held open past the drain deadline uploads the unfinished turn once and appends it after the typed draft and earlier turns", async () => {
  mount("openai");
  batchAnswer = () => Response.json({ text: "recovered tail" });
  composer.setText("Typed first.");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  phrase(); turn(ws, "item-1", "Привіт."); await settleReact();
  for (let i = 0; i < 4; i++) audio();
  delta(ws, "item-2", "Как"); await settleReact();
  expect(composer.dictation.liveText).toBe("Как");
  const stopped = composer.dictation.stop(); await tick();
  ws.emit({ type: "input_audio_buffer.committed", item_id: "item-2", previous_item_id: "item-1" });
  await advance(DICTATION_DRAIN_MS);
  const recovered = await stopped;
  expect(recovered).toBe("recovered tail");
  // Stop's text goes into the draft the way the mic button hands it over.
  flushSync(() => composer.insertSpoken(recovered!)); await settleReact();
  expect(draft()).toBe("Typed first. Привіт. recovered tail");
  expect(uploads).toHaveLength(1);
  // The retired socket's late final adds nothing.
  ws.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-2", transcript: "Как дела?" });
  await settleReact();
  expect(draft()).toBe("Typed first. Привіт. recovered tail");
  expect(submitted).toEqual([]); expect(composer.status).toBeNull();
});

test("OpenAI: Stop, then the drain deadline and a failed batch recovery, keeps the draft and says what was not transcribed", async () => {
  mount("openai");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  phrase(); turn(ws, "item-1", "received words"); audio();
  const stopped = composer.dictation.stop(); await tick();
  await advance(8000);
  expect(await stopped).toBeNull();
  expect(draft()).toBe("received words");
  expect(composer.status).toEqual(lostStatus(1, false));
});

test("OpenAI: a close after Stop and before the final keeps the draft and says what was not transcribed", async () => {
  mount("openai");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  phrase(); turn(ws, "item-1", "received words"); audio();
  const stopped = composer.dictation.stop(); await tick();
  ws.drop();
  expect(await stopped).toBeNull();
  await settleReact();
  expect(draft()).toBe("received words");
  expect(composer.status).toEqual(lostStatus(1, false));
});

test("OpenAI: a close after Stop with nothing received still says what was not transcribed", async () => {
  mount("openai");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio();
  const stopped = composer.dictation.stop(); await tick();
  ws.drop();
  expect(await stopped).toBeNull();
  await settleReact();
  expect(draft()).toBe("");
  expect(composer.status).toEqual(lostStatus(1, false));
});

test("Soniox: the Stop deadline recovers the unconfirmed audio through batch; when that fails too the shown words stay in the field", async () => {
  mount("soniox");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio();
  final(ws, "kept", 100);
  audio(); soniox(ws, "unconfirmed"); await settleReact();
  const stopped = composer.dictation.stop(); await tick();
  await advance(8000); await settleAll();
  expect(uploads).toHaveLength(1);
  expect(await stopped).toBeNull();
  expect(draft()).toBe("kept unconfirmed");
  // Without a storage scope the audio was not kept, and the notice says so.
  expect(composer.status).toEqual(lostStatus(1, true));
});

test("Soniox: a recovery that transcribes no words keeps the words that were on screen", async () => {
  mount("soniox");
  batchAnswer = () => Response.json({ text: "" });
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio();
  final(ws, "kept", 100);
  audio(); soniox(ws, "still shown"); await settleReact();
  ws.drop(); await settleReact();
  const stopped = composer.dictation.stop(); await settleAll();
  expect(uploads).toHaveLength(1);
  expect(await stopped).toBeNull();
  expect(draft()).toBe("kept still shown");
  expect(composer.status?.text).toBe(`${en["dictation.batch.noSpeech"]} ${lost(1, true, false)}`);
});

/*
 * The P0 of 2026-12-19, step by step: Soniox live text on screen, the connection drops, the
 * operator presses Stop while the chip says it is reconnecting, and the final transcription
 * fails. On main the field went empty, no audio was kept and the notice claimed the text was in
 * the draft. Now the words stay in the field, the audio stays in IndexedDB, the notice says both,
 * and «Retry transcription» transcribes the stored audio and puts its text where the kept words were.
 */
test("incident: a drop, Stop while reconnecting and a failed final transcription keep the shown words and the audio; retry replaces them", async () => {
  storage = installComposerStorageForTests(); scope = "llvDraft:seat-telegram-posts";
  mount("soniox", true, true);
  flushSync(() => composer.setText("Typed first."));
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 20; i++) audio();
  final(ws, "Confirmed words.", 100);
  for (let i = 0; i < 20; i++) audio();
  soniox(ws, "and these were on screen"); await settleReact();
  expect(field().value).toBe("Typed first. Confirmed words. and these were on screen");
  ws.drop(); await settleReact();
  expect(composer.dictation.reconnecting).toBe(true); expect(composer.dictation.phase).toBe("rec");
  // The words stay on screen through the drop.
  expect(field().value).toBe("Typed first. Confirmed words. and these were on screen");
  for (let i = 0; i < 10; i++) audio();
  const stopped = composer.dictation.stop(); await settleAll();
  expect(await stopped).toBeNull(); await settleAll();
  expect(uploads).toHaveLength(1);
  // Nothing on screen was erased: the words are in the field, and nothing was sent.
  expect(draft()).toBe("Typed first. Confirmed words. and these were on screen");
  expect(field().value).toBe(draft()); expect(submitted).toEqual([]);
  // The notice says what is kept and offers the retry; the audio is in the store.
  expect(notice()!.textContent).toContain(`Transcription failed (HTTP 503). ${lost(5, true, true)}`);
  expect(retryButton()!.textContent).toBe(en["dictation.retry"]);
  expect(composer.status).toBeNull();
  const kept = await dictationAudioStore()!.pending(scope);
  expect(kept.map(row => [row.end - row.base, row.shownText])).toEqual([[1600 * 49, "and these were on screen"]]);
  // A retry gets a new reason. A provider detail cannot reach the notice.
  batchAnswer = () => Response.json({ error: "private provider detail" }, { status: 502 });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(uploads).toHaveLength(2);
  expect(notice()!.textContent).not.toContain("private provider detail");
  expect(notice()!.textContent).toContain(`The transcription retry failed (HTTP 502). ${en["dictation.audioSaved"]}`);
  expect(draft()).toBe("Typed first. Confirmed words. and these were on screen");
  // The network is back: the stored audio is transcribed and replaces the kept words in place.
  batchAnswer = () => Response.json({ text: "and these words came back." });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(uploads).toHaveLength(3); expect(uploadSizes.at(-1)).toBe(44 + 1600 * 49 * 2);
  expect(draft()).toBe("Typed first. Confirmed words. and these words came back.");
  expect(notice()).toBeNull();
  // A transcribed recording leaves the store.
  expect(await dictationAudioStore()!.pending(scope)).toEqual([]);
  expect(submitted).toEqual([]);
});

test("after a reload the stored recording is offered again, and its retry still works", async () => {
  storage = installComposerStorageForTests(); scope = "llvDraft:seat-telegram-posts";
  mount("soniox", true, true);
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 10; i++) audio();
  soniox(ws, "words before the reload"); await settleReact();
  ws.drop(); await settleReact();
  expect(await composer.dictation.stop()).toBeNull(); await settleAll();
  expect(notice()).not.toBeNull();
  // The page reloads: a new composer over the same draft key (the draft itself came back from storage).
  await reloadDraft();
  expect(notice()!.textContent).toContain(lost(1, true, true));
  batchAnswer = () => Response.json({ text: "words recovered after the reload." });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(draft()).toBe("words recovered after the reload.");
  expect(notice()).toBeNull();
});

test("a page closed mid-recording leaves its audio and shown words; the next composer of that draft restores both", async () => {
  storage = installComposerStorageForTests(); scope = "llvDraft:seat-telegram-posts";
  mount("soniox", true, true);
  flushSync(() => composer.setText("Typed first."));
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 10; i++) audio();
  soniox(ws, "half a sentence"); await settleReact();
  // The composer goes away mid-recording (a closed card, a reload): that is not the operator's discard.
  flushSync(() => root!.unmount()); dom.document.body.replaceChildren(); await settleAll();
  const host = dom.document.createElement("div"); dom.document.body.append(host);
  root = createRoot(host as unknown as HTMLElement); flushSync(() => root!.render(<BarHarness />));
  await settleAll();
  // The words that were on screen come back into the field, and the audio is offered for a retry.
  expect(draft()).toBe("half a sentence");
  expect(notice()!.textContent).toContain(lost(1, true, true));
  batchAnswer = () => Response.json({ text: "half a sentence, finished." });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(draft()).toBe("half a sentence, finished.");
  expect(notice()).toBeNull();
});

test("the operator's own discard deletes the stored audio and offers no retry", async () => {
  storage = installComposerStorageForTests(); scope = "llvDraft:seat-telegram-posts";
  mount("soniox", true, true);
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 20; i++) audio();
  soniox(ws, "never mind"); await settleReact();
  flushSync(() => composer.dictation.discard()); await settleAll();
  expect(notice()).toBeNull();
  expect(await dictationAudioStore()!.pending(scope)).toEqual([]);
  expect(draft()).toBe("");
});

async function recordThroughOutage() {
  storage = installComposerStorageForTests(); scope = "draft-outage";
  mount("soniox", true, true);
  type("Typed");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  const second = () => AudioFixture.processors.at(-1)!.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(16000).fill(0.25) } });
  second(); ws.drop(); await settleReact();
  // No connection comes back: well past the 190-second buffer, the recording goes on.
  for (let i = 1; i < DICTATION_BUFFER_SAMPLES / 16000 + 20; i++) { second(); if (i % 20 === 0) await settleAll(); }
  await settleAll();
  expect(composer.dictation.phase).toBe("rec"); expect(composer.dictation.offline).toBe(true);
  expect(composer.dictation.reconnecting).toBe(false);
  expect(dom.document.querySelector("[data-mic-offline]")?.textContent).toContain(en["mic.offline"]);
  expect(uploads).toHaveLength(0); expect(composer.status).toBeNull();
}

test.each(["Stop", "Send"])("after a long outage %s recovers the full recording into the draft without sending", async action => {
  await recordThroughOutage();
  batchAnswer = () => Response.json({ text: "every word of the outage" });
  if (action === "Send") flushSync(() => sendButton().click());
  else expect(await composer.dictation.stop()).toBeNull();
  await settleAll(); await settleAll();
  // Stop transcribed the stored audio at once: all of it, in one route-sized upload, and nothing waits any more.
  expect(uploads).toHaveLength(1); expect(uploadSizes[0]).toBe(44 + (DICTATION_BUFFER_SAMPLES + 20 * 16000) * 2);
  expect(submitted).toEqual([]);
  expect(field().value).toBe("Typed every word of the outage");
  expect(notice()).toBeNull(); expect(composer.dictation.offline).toBe(false);
  expect(await dictationAudioStore()!.pending(scope!)).toEqual([]);
  const status = dom.document.querySelector("[data-testid=composer-status]");
  if (action === "Send") expect(status?.textContent).toBe(en["dictation.recoveredUnsent"]);
  else expect(status).toBeNull();
});

test("a failed automatic recovery after Send leaves the refusal and the audio available", async () => {
  await recordThroughOutage();
  await composer.stopAndSend(); await settleAll();
  expect(submitted).toEqual([]);
  expect(field().value).toBe("Typed");
  expect(notice()?.textContent).toContain("HTTP 503");
  expect(retryButton()?.disabled).toBe(false);
});

test("Send still explains the refusal if the stored recording disappears before recovery", async () => {
  await recordThroughOutage();
  const store = dictationAudioStore()!;
  const load = store.load;
  store.load = async id => { await store.remove(id); return load.call(store, id); };
  try {
    await composer.stopAndSend(); await settleAll();
    expect(submitted).toEqual([]);
    expect(field().value).toBe("Typed");
    expect(notice()).toBeNull();
    expect(dom.document.querySelector("[data-testid=composer-status]")?.textContent).toBe(en["dictation.failed"]);
  } finally { store.load = load; }
});

test("a recording transcribed in full leaves nothing in the store", async () => {
  storage = installComposerStorageForTests(); scope = "llvDraft:seat-telegram-posts";
  mount("soniox", true, true);
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  for (let i = 0; i < 20; i++) audio();
  const stopped = composer.dictation.stop(); await tick();
  final(ws, "all of it", 2000); ws.emit({ finished: true });
  expect(await stopped).toBe(""); await settleAll();
  expect(draft()).toBe("all of it"); expect(notice()).toBeNull();
  expect(await dictationAudioStore()!.pending(scope)).toEqual([]);
});

test.each([{ error: "failure", text: "private diagnostic" }, { error: "private diagnostic" }, {}, { text: 17 }])(
  "a malformed batch success %j cannot reach the draft or voice send", async body => {
    mount("chatgpt", true);
    type("Typed words");
    batchAnswer = () => Response.json(body);
    await composer.dictation.start(); await tick(); audio();
    await composer.stopAndSend(); await settleAll();
    expect(submitted).toEqual([]);
    expect(field().value).toBe("Typed words");
    expect(composer.status?.text).toBe(`${en["dictation.batch.invalid"]} ${lost(1, false, false)}`);
  },
);

test("voice send keeps a partial in the draft when the retained audio returns no words", async () => {
  mount("soniox", true);
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  audio(); audio();
  final(ws, "Confirmed words.", 100);
  soniox(ws, "tentative"); await settleReact();
  batchAnswer = () => Response.json({ text: " " });
  const sending = composer.stopAndSend(); await tick(); ws.drop();
  await sending; await settleAll();
  expect(submitted).toEqual([]);
  expect(field().value).toBe("Confirmed words. tentative");
  expect(composer.status?.text).toContain(en["dictation.batch.noSpeech"]);
});

test.each([
  ["Bob", "Call Alice tomorrow. Bob Robert"],
  ["Alice later Alice", "Call Alice tomorrow. Robert later Alice"],
] as const)("retry owns only the original partial when the tail becomes %s", async (edit, expected) => {
  storage = installComposerStorageForTests(); scope = "draft-repeated";
  mount("soniox", true, true);
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  audio(); audio();
  final(ws, "Call Alice tomorrow.", 100);
  soniox(ws, "Alice"); await settleReact();
  ws.drop(); await settleReact();
  expect(await composer.dictation.stop()).toBeNull(); await settleAll();
  expect(draft()).toBe("Call Alice tomorrow. Alice");
  type(`Call Alice tomorrow. ${edit}`);
  batchAnswer = () => Response.json({ text: "Robert" });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(field().value).toBe(expected);
  expect(notice()).toBeNull();
  expect(submitted).toEqual([]);
});

test.each(["retry", "delete"])("the latest failure owns the notice and its %s action", async action => {
  storage = installComposerStorageForTests(); scope = "draft-queue";
  mount("chatgpt", true, true);
  for (const status of [500, 429]) {
    batchAnswer = () => Response.json({ error: `transcription backend: HTTP ${status}` }, { status: 502 });
    await composer.dictation.start(); await tick(); audio();
    if (status === 429) audio();
    await composer.stopAndSend(); await settleAll(); await advance(1000);
  }
  const store = dictationAudioStore()!;
  const rows = await store.pending(scope);
  expect(rows).toHaveLength(2);
  expect(notice()?.textContent).toContain("HTTP 429");
  expect(composer.dictation.stored?.id).toBe(rows[1].id);
  if (action === "retry") {
    batchAnswer = () => Response.json({ text: "newer" });
    flushSync(() => retryButton()!.click()); await settleAll();
    expect(uploadSizes.at(-1)).toBe(44 + 2 * 1600 * 2);
    expect(draft()).toBe("newer");
  } else {
    flushSync(() => composer.dictation.dismissStored()); await settleAll();
    expect(draft()).toBe("");
  }
  expect(notice()?.textContent).toContain("HTTP 500");
  expect((await store.pending(scope)).map(row => row.id)).toEqual([rows[0].id]);
  expect(submitted).toEqual([]);
});

test("a saved failure and its retry survive an unavailable recording list", async () => {
  storage = installComposerStorageForTests(); scope = "draft-unavailable";
  mount("chatgpt", true, true); await settleAll();
  const store = dictationAudioStore()!;
  const pending = store.pending;
  store.pending = async () => { throw new Error("read aborted"); };
  try {
    batchAnswer = () => Response.json({ error: "transcription backend: HTTP 500" }, { status: 502 });
    await composer.dictation.start(); await tick(); audio();
    await composer.stopAndSend(); await settleAll();
    expect(notice()?.textContent).toContain("HTTP 500");
  } finally { store.pending = pending; }
  expect(await store.pending(scope)).toHaveLength(1);
  batchAnswer = () => Response.json({ text: "recovered" });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(draft()).toBe("recovered");
  expect(await store.pending(scope)).toEqual([]);
});

test.each(["en", "uk"] as const)("a silent Stop and retry keep the audio and explain why in %s", async locale => {
  storage = installComposerStorageForTests(); scope = "draft-silence";
  const previous = getLocale();
  setLocale(locale);
  try {
    mount("chatgpt", true, true);
    type("Typed words");
    batchAnswer = () => Response.json({ text: " " });
    await composer.dictation.start(); await tick(); audio();
    await composer.stopAndSend(); await settleAll();
    const reason = translate(locale, "dictation.batch.noSpeech");
    expect(notice()?.textContent).toContain(reason);
    const store = dictationAudioStore()!;
    const [row] = await store.pending(scope);
    flushSync(() => retryButton()!.click()); await settleAll();
    expect(uploads).toHaveLength(2);
    expect(notice()?.textContent).toContain(reason);
    expect((await store.load(row.id))?.pcm.length).toBe(1600);
    expect(field().value).toBe("Typed words");
    expect(submitted).toEqual([]);
    flushSync(() => composer.dictation.dismissStored()); await settleAll();
    expect(await store.load(row.id)).toBeNull();
  } finally { flushSync(() => setLocale(previous)); }
});

test("an older saved recording without an insertion position cannot replace matching draft words", async () => {
  storage = installComposerStorageForTests(); scope = "draft-legacy";
  const store = dictationAudioStore()!;
  await store.begin({ id: "legacy", scope, sampleRate: 16_000, language: "en", startedAt: now });
  store.append("legacy", new Int16Array(1600), 0);
  await store.fail("legacy", "Alice");
  mount("chatgpt", true, true);
  type("Call Alice tomorrow."); await settleAll();
  batchAnswer = () => Response.json({ text: "Robert" });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(draft()).toBe("Call Alice tomorrow. Robert");
  expect(await store.pending(scope)).toEqual([]);
});

async function failPartial() {
  storage = installComposerStorageForTests(); scope = "draft-partial";
  mount("soniox", true, true);
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  audio(); audio(); final(ws, "Call", 100); soniox(ws, "Alice"); await settleReact();
  const sending = composer.stopAndSend(); await tick(); ws.drop();
  await sending; await settleAll();
  expect(draft()).toBe("Call Alice");
  expect(submitted).toEqual([]);
  expect(notice()?.textContent).toContain("HTTP 503");
  await advance(1000);
}

async function confirmAndSend(words: string) {
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  audio(); audio(); final(ws, words, 200); await settleReact();
  const sending = composer.stopAndSend(); await tick(); ws.emit({ finished: true });
  await sending; await settleAll();
}

async function reloadDraft(duringRead?: () => void) {
  const savedDraft = draft();
  flushSync(() => root!.unmount()); dom.document.body.replaceChildren();
  const host = dom.document.createElement("div"); dom.document.body.append(host);
  root = createRoot(host as unknown as HTMLElement); flushSync(() => root!.render(<BarHarness initial={savedDraft} />));
  duringRead?.();
  await settleAll();
}

const sendButton = () => document.querySelector<HTMLButtonElement>("button[data-composer-send=recording]")!;
function enter() {
  const el = field();
  const props = (el as unknown as Record<string, { onKeyDown(event: unknown): void }>)[Object.keys(el).find(key => key.startsWith("__reactProps$"))!]!;
  props.onKeyDown({ key: "Enter", nativeEvent: { isComposing: false }, preventDefault() {} });
}

test.each([false, true])("Enter and repeated clicks queue once during a previous delivery (phone %s)", async mobile => {
  phone = mobile;
  mount("soniox", true);
  type("Typed");
  flushSync(() => composer.setBusy(true));
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  audio(); await settleReact();
  const button = sendButton();
  expect(button.hasAttribute("data-mobile2-send")).toBe(mobile);
  flushSync(() => { enter(); button.click(); button.click(); });
  await tick();
  expect(ws.sent.filter(frame => frame === "")).toHaveLength(1);
  expect(submitted).toEqual([]);
  final(ws, "last words", 100); ws.emit({ finished: true }); await settleAll();
  expect(submitted).toEqual(["Typed last words"]);
});

test.each(["free", "saving"])("a delayed voice send reaches the conversation outbox or explains the refusal (%s)", async state => {
  const id = "voice-draft";
  const file = {
    path: "voice.jsonl", root: "codex-sessions", name: "voice.jsonl", project: "draft",
    engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1,
    activity: "idle", proc: "running", pid: null, conversationId: id, pendingQuestion: null, waitingInput: null,
  } as FileEntry;
  setRuntimeUiEnabledForTests(false);
  const original = globalThis.fetch;
  globalThis.fetch = ((url, init) => String(url).includes("/transcribe")
    ? fakeFetch(url, init) : new Promise<Response>(() => {})) as typeof fetch;
  try {
    mount("soniox");
    dom.sessionStorage.setItem("llvDraft:" + id, "Send");
    flushSync(() => root!.render(<ConversationComposer file={file} />));
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-mic-phase=idle]")!.click());
    await settleAll(); const ws = Socket.latest!; ws.open(); audio();
    flushSync(enter); await settleReact();
    const finish = async () => { final(ws, "this", 100); ws.emit({ finished: true }); await settleAll(); };
    if (state === "saving") await withComposerSubmission(id, finish);
    else await finish();
    expect(readOutbox(id).map(entry => entry.text)).toEqual(state === "saving" ? [] : ["Send this"]);
    expect(field().value).toBe(state === "saving" ? "Send this" : "");
    if (state === "saving") expect(dom.document.querySelector("[data-testid=composer-status]")?.textContent).toBe(en["composer.previousSend"]);
  } finally {
    flushSync(() => root?.unmount()); root = undefined;
    globalThis.fetch = original;
    setRuntimeUiEnabledForTests(null);
    resetOutboxForTests(); dom.sessionStorage.clear(); dom.localStorage.clear();
  }
});

test.each(["board", "sheet"])("the %s task composer accepts its own voice send after a delayed final", async surface => {
  mount("soniox");
  dom.localStorage.clear();
  flushSync(() => root!.render(surface === "board"
    ? <KanbanTaskComposer project="draft" onCreated={() => {}} onCancel={() => {}} />
    : <TaskSheet project="draft" initialView="new" files={[]} tasks={[]} onOpenTask={() => {}} onClose={() => {}} />));
  type("Review");
  flushSync(() => document.querySelector<HTMLButtonElement>("[data-mic-phase=idle]")!.click());
  await settleAll(); const ws = Socket.latest!; ws.open(); audio();
  flushSync(() => sendButton().click()); await settleReact();
  expect(submitted).toEqual([]);
  final(ws, "this", 100); ws.emit({ finished: true }); await settleAll();
  expect(submitted).toEqual(["Review this"]);
  expect(field().value).toBe("Review this");
  expect(dom.document.querySelector("[data-testid=composer-status]")?.textContent).toBe("Task refused");
});

test.each(["text", "image", "file", "empty"])("Send after a silent live drain with %s", async content => {
  mount("soniox", true);
  if (content === "text") type("Typed");
  if (content === "image") flushSync(() => composer.attachments.replace([{ id: "image", base64: "YQ==", mime: "image/png", preview: "data:image/png;base64,YQ==" }]));
  if (content === "file") flushSync(() => composer.attachments.replace([], [{ id: "file", name: "note.txt", mime: "text/plain", base64: "YQ==" }]));
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio(0);
  const sending = composer.stopAndSend(); await tick();
  expect(submitted).toEqual([]);
  ws.emit({ finished: true }); await sending; await settleAll();
  const status = dom.document.querySelector("[data-testid=composer-status]");
  if (content === "empty") {
    expect(submitted).toEqual([]);
    expect(status?.textContent).toBe(en["dictation.batch.noSpeech"]);
  } else {
    expect(submitted).toEqual([content === "text" ? "Typed" : ""]);
    expect(status).toBeNull();
  }
});

test("a file that fails during a silent live drain blocks Send and explains why", async () => {
  mount("soniox", true);
  type("Typed");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio(0);
  const sending = composer.stopAndSend(); await tick();
  flushSync(() => composer.attachments.replace([], [{ id: "file", name: "note.txt" }]));
  ws.emit({ finished: true }); await sending; await settleAll();
  expect(submitted).toEqual([]);
  expect(field().value).toBe("Typed");
  expect(dom.document.body.textContent).toContain(en["attach.blockedFailed"]);
});

test("a live drain with unconfirmed words keeps them in the draft and refuses Send", async () => {
  mount("soniox", true);
  type("Typed");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio();
  soniox(ws, "tentative"); await settleReact();
  const sending = composer.stopAndSend(); await tick(); ws.emit({ finished: true });
  await sending; await settleAll();
  expect(submitted).toEqual([]);
  expect(field().value).toBe("Typed tentative");
  expect(dom.document.querySelector("[data-testid=composer-status]")?.textContent).toContain(en["dictation.batch.noSpeech"]);
});

test("a failed transcription explains the refusal even while its storage write is pending", async () => {
  storage = installComposerStorageForTests(); scope = "draft-saving";
  mount("soniox", true, true);
  const store = dictationAudioStore()!;
  const fail = store.fail;
  let finish!: () => void;
  store.fail = (...args) => new Promise(resolve => { finish = () => resolve(fail.apply(store, args)); });
  try {
    await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open(); audio();
    soniox(ws, "shown");
    const sending = composer.stopAndSend(); await tick(); ws.drop();
    await sending; await settleReact();
    expect(submitted).toEqual([]);
    expect(field().value).toBe("shown");
    expect(dom.document.querySelector("[data-testid=composer-status]")?.textContent).toContain("HTTP 503");
  } finally { store.fail = fail; finish?.(); await settleAll(); }
  expect(notice()?.textContent).toContain("HTTP 503");
  expect(composer.status).toBeNull();
});

test.each(["answered", "pending"])("Send includes the mounted draft and final words with the recording list %s", async state => {
  storage = installComposerStorageForTests(); scope = "draft-mounted";
  const store = dictationAudioStore()!;
  const id = "previous";
  await store.begin({ id, scope, sampleRate: 16_000, language: "en", startedAt: now });
  store.append(id, new Int16Array(1600), 0);
  expect(await store.fail(id, "back", "failed", 5)).toBe(true);
  const pending = store.pending;
  if (state === "pending") store.pending = () => new Promise(() => {});
  try {
    mount("soniox", true, true, "Call back"); await settleAll();
    expect(field().value).toBe("Call back");
    expect(Boolean(notice())).toBe(state === "answered");
    await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
    audio(); audio(); await settleReact();
    flushSync(() => sendButton().click());
    await tick();
    expect(submitted).toEqual([]);
    final(ws, "tomorrow.", 200); ws.emit({ finished: true }); await settleAll();
    expect(submitted).toEqual(["Call back tomorrow."]);
    expect((await store.load(id))?.pcm.length).toBeGreaterThan(0);
    if (state === "answered") {
      expect(retryButton()?.disabled).toBe(false);
      expect(notice()?.querySelector<HTMLButtonElement>("button[aria-label]")?.disabled).toBe(false);
      type(""); type("Call back later.");
      batchAnswer = () => Response.json({ text: "again" });
      flushSync(() => retryButton()!.click()); await settleAll();
      expect(field().value).toBe("Call back later. again");
      expect(submitted).toEqual(["Call back tomorrow."]);
    }
  } finally { store.pending = pending; }
});

test.each([false, true])("a later confirmation survives retry after deleting the original partial (reload %s)", async reload => {
  await failPartial();
  type("Call");
  await confirmAndSend("Alice tomorrow.");
  expect(draft()).toBe("Call Alice tomorrow.");
  const sent = draft();
  if (reload) await reloadDraft();
  batchAnswer = () => Response.json({ text: "Robert" });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(field().value).toBe("Call Alice tomorrow. Robert");
  expect(notice()).toBeNull();
  expect(submitted).toEqual([sent]);
});

test.each([false, true])("voice send includes the partial and retry only edits the draft (reload %s)", async reload => {
  await failPartial();
  if (reload) await reloadDraft();
  await confirmAndSend("tomorrow.");
  expect(field().value).toBe("Call Alice tomorrow.");
  const sent = draft();
  expect(submitted).toEqual([sent]);
  batchAnswer = () => Response.json({ text: "Robert" });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(draft()).toBe("Call Robert tomorrow.");
  expect(notice()).toBeNull();
  await advance(1000); await confirmAndSend("Please.");
  expect(submitted).toEqual([sent, draft()]);
});

test("edits during the initial recording read cannot give new words to a saved retry", async () => {
  await failPartial();
  await reloadDraft(() => { type("Call"); type("Call Alice tomorrow."); });
  await reloadDraft();
  batchAnswer = () => Response.json({ text: "Robert" });
  flushSync(() => retryButton()!.click()); await settleAll();
  expect(field().value).toBe("Call Alice tomorrow. Robert");
});

test("editing while a retry awaits its response revokes the original position", async () => {
  await failPartial();
  let resolve!: (body: unknown) => void;
  batchAnswer = () => {
    const response = Response.json({});
    response.json = () => new Promise(r => { resolve = r; });
    return response;
  };
  flushSync(() => retryButton()!.click()); await settleAll();
  type("Call"); type("Call Alice tomorrow.");
  resolve({ text: "Robert" }); await settleAll();
  expect(field().value).toBe("Call Alice tomorrow. Robert");
  expect(notice()).toBeNull();
});

test.each(["en", "uk"] as const)("a failed audio read gives a safe reason and leaves retry and delete available in %s", async locale => {
  const previous = getLocale(); setLocale(locale);
  try {
    await failPartial();
    const store = dictationAudioStore()!;
    const read = store.load;
    store.load = async () => { throw new Error("private diagnostic"); };
    try {
      flushSync(() => retryButton()!.click()); await settleAll();
      expect(uploads).toHaveLength(1);
      expect(notice()?.textContent).toContain(translate(locale, "dictation.readFailed"));
      expect(notice()?.textContent).not.toContain("private diagnostic");
      expect(notice()?.textContent).not.toContain("HTTP 503");
      expect(field().value).toBe("Call Alice");
      expect(retryButton()?.disabled).toBe(false);
      expect(notice()?.querySelector<HTMLButtonElement>("button[aria-label]")?.disabled).toBe(false);
    } finally { store.load = read; }
    batchAnswer = () => Response.json({ text: "Robert" });
    flushSync(() => retryButton()!.click()); await settleAll();
    expect(field().value).toBe("Call Robert");
    expect(notice()).toBeNull();
    expect(uploads).toHaveLength(2);
    expect(submitted).toEqual([]);
  } finally { flushSync(() => setLocale(previous)); }
});

test("failure markers alongside text cannot complete Stop or a retry", async () => {
  storage = installComposerStorageForTests(); scope = "draft-diagnostic";
  mount("soniox", true, true); type("Typed");
  await composer.dictation.start(); await tick(); const ws = Socket.latest!; ws.open();
  audio(); audio(); final(ws, "confirmed", 100); await settleReact();
  batchAnswer = () => Response.json({ status: "error", error_message: "private diagnostic", text: "private diagnostic" });
  const sending = composer.stopAndSend(); await tick(); ws.drop();
  await sending; await settleAll();
  const store = dictationAudioStore()!;
  for (const attempt of ["stop", "retry"]) {
    if (attempt === "retry") {
      batchAnswer = () => Response.json({ error_message: "private diagnostic", text: "private diagnostic" });
      flushSync(() => retryButton()!.click()); await settleAll();
    }
    expect(notice()?.textContent).toContain(en["dictation.batch.invalid"]);
    expect(notice()?.textContent).not.toContain("private diagnostic");
    expect(field().value).toBe("Typed confirmed");
    expect(submitted).toEqual([]);
    expect(await store.pending(scope)).toHaveLength(1);
  }
});
