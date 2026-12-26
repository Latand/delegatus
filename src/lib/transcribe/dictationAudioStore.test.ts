import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { installComposerStorageForTests, type ComposerStorageForTests } from "@/test-helpers/composerStorage";
import {
  DICTATION_RETRY_SEGMENT_SECONDS,
  DICTATION_STORE_ABANDONED_MS,
  DICTATION_STORE_RETENTION_MS,
  DictationAudioStore,
  transcribeStoredAudio,
} from "./dictationAudioStore";

let storage: ComposerStorageForTests;
let now = 1_800_000_000_000;
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 5));
const pcm = (length: number, from = 0) => Int16Array.from({ length }, (_, index) => (from + index) % 30_000);
const meta = (id: string, scope = "llvDraft:card-1") => ({ id, scope, sampleRate: 16_000, language: "uk", startedAt: now });

beforeEach(() => { storage = installComposerStorageForTests(); now = 1_800_000_000_000; });
afterEach(() => storage.uninstall());
afterAll(() => undefined);

function store() {
  return new DictationAudioStore(globalThis.indexedDB as IDBFactory, () => now);
}

test("audio is written in order and confirmed audio leaves the store as the seam moves on", async () => {
  const audio = store();
  expect(await audio.begin(meta("rec-1"))).toBe(true);
  audio.append("rec-1", pcm(16_000), 0);
  audio.append("rec-1", pcm(16_000, 16_000), 16_000);
  audio.append("rec-1", pcm(8_000, 32_000), 32_000);
  await audio.flush("rec-1");
  audio.confirm("rec-1", 20_000);
  await settle();
  const loaded = await audio.load("rec-1");
  expect(loaded!.meta).toMatchObject({ base: 20_000, end: 40_000, status: "recording" });
  // Only the unconfirmed samples, in order: the first one-second row is gone, the second is cut at the seam.
  expect(loaded!.pcm.length).toBe(20_000);
  expect(loaded!.pcm[0]).toBe(20_000 % 30_000);
  expect(loaded!.pcm.at(-1)).toBe(39_999 % 30_000);
});

test("a failed recording keeps its audio and shown words for its own scope only; remove deletes every row", async () => {
  const audio = store();
  await audio.begin(meta("rec-1"));
  await audio.begin(meta("rec-2", "llvDraft:card-2"));
  audio.append("rec-1", pcm(4_000), 0);
  audio.append("rec-2", pcm(4_000), 0);
  expect(await audio.fail("rec-1", "words that were on screen")).toBe(true);
  expect(await audio.fail("rec-2", "")).toBe(true);
  const pending = await audio.pending("llvDraft:card-1");
  expect(pending.map(row => [row.id, row.status, row.shownText, row.end - row.base, row.adopted]))
    .toEqual([["rec-1", "failed", "words that were on screen", 4_000, false]]);
  expect(await audio.remove("rec-1")).toBe(true);
  expect(await audio.pending("llvDraft:card-1")).toEqual([]);
  expect(await audio.load("rec-1")).toBeNull();
  expect((await audio.load("rec-2"))!.pcm.length).toBe(4_000);
});

test("losing a position during save survives reopening without losing audio or reviving deleted rows", async () => {
  const audio = store();
  await audio.begin(meta("rec-1"));
  audio.append("rec-1", pcm(1600), 0);
  const saving = audio.fail("rec-1", "Alice", "failed", 5);
  await audio.forgetPosition("rec-1");
  expect(await saving).toBe(true);
  const reopened = store();
  const loaded = await reopened.load("rec-1");
  expect(loaded?.meta.shownStart).toBeUndefined();
  expect(loaded?.pcm).toEqual(pcm(1600));
  await reopened.remove("rec-1");
  await audio.forgetPosition("rec-1");
  expect(await reopened.load("rec-1")).toBeNull();
});

test("a recording whose page closed mid-recording is adopted exactly once, after it stops being refreshed", async () => {
  const writer = store();
  await writer.begin(meta("rec-1"));
  writer.append("rec-1", pcm(16_000), 0);
  writer.shown("rec-1", "half a sentence");
  await writer.flush("rec-1");
  // A second page (the reload) opens its own store over the same database.
  const reloaded = store();
  expect(await reloaded.pending("llvDraft:card-1")).toEqual([]);
  now += DICTATION_STORE_ABANDONED_MS;
  const first = await reloaded.pending("llvDraft:card-1");
  expect(first.map(row => [row.id, row.adopted, row.shownText])).toEqual([["rec-1", true, "half a sentence"]]);
  const second = await reloaded.pending("llvDraft:card-1");
  expect(second.map(row => [row.id, row.adopted, row.status])).toEqual([["rec-1", false, "failed"]]);
});

test("a recording this page is still recording is never offered, however long it runs", async () => {
  const audio = store();
  await audio.begin(meta("rec-1"));
  audio.append("rec-1", pcm(16_000), 0);
  now += DICTATION_STORE_ABANDONED_MS * 10;
  expect(await audio.pending("llvDraft:card-1")).toEqual([]);
});

test("an unmounted composer's recording is adopted by the next one with its shown words", async () => {
  const audio = store();
  await audio.begin(meta("rec-1"));
  audio.append("rec-1", pcm(1_600), 0);
  await audio.fail("rec-1", "shown before unmount", "unclaimed");
  expect((await audio.pending("llvDraft:card-1")).map(row => [row.adopted, row.shownText])).toEqual([[true, "shown before unmount"]]);
  expect((await audio.pending("llvDraft:card-1")).map(row => row.adopted)).toEqual([false]);
});

test("a write that fails marks the store broken, so a failure never claims its audio was saved", async () => {
  const audio = store();
  await audio.begin(meta("rec-1"));
  storage.uninstall();
  audio.append("rec-1", pcm(16_000), 0);
  await settle();
  // The handle the fixture closed refuses the next transaction.
  expect(await audio.fail("rec-1", "words")).toBe(false);
  expect(audio.broken).toBe(true);
  storage = installComposerStorageForTests();
});

test("prune deletes recordings past retention and failed ones with nothing left", async () => {
  const audio = store();
  await audio.begin(meta("old"));
  audio.append("old", pcm(1_600), 0);
  await audio.fail("old", "");
  await audio.begin(meta("empty"));
  await audio.fail("empty", "");
  now += DICTATION_STORE_RETENTION_MS + 1;
  await audio.begin(meta("fresh"));
  audio.append("fresh", pcm(1_600), 0);
  await audio.fail("fresh", "");
  await audio.prune("llvDraft:card-1");
  expect(await audio.load("old")).toBeNull();
  expect(await audio.load("empty")).toBeNull();
  expect((await audio.pending("llvDraft:card-1")).map(row => row.id)).toEqual(["fresh"]);
});

test("stored audio is transcribed in route-sized segments in order, and any failed segment fails the whole", async () => {
  const realFetch = globalThis.fetch;
  const sizes: number[] = [];
  let fail = false;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const file = (init!.body as FormData).get("file") as File;
    sizes.push(file.size);
    if (fail && sizes.length === 2) return new Response(null, { status: 503 });
    return Response.json({ text: ` part ${sizes.length} ` });
  }) as typeof fetch;
  try {
    const seconds = DICTATION_RETRY_SEGMENT_SECONDS * 2 + 10;
    expect(await transcribeStoredAudio(new Int16Array(16_000 * seconds), 16_000, "uk")).toBe("part 1 part 2 part 3");
    expect(sizes).toEqual([44 + DICTATION_RETRY_SEGMENT_SECONDS * 16_000 * 2, 44 + DICTATION_RETRY_SEGMENT_SECONDS * 16_000 * 2, 44 + 10 * 16_000 * 2]);
    sizes.length = 0; fail = true;
    expect(await transcribeStoredAudio(new Int16Array(16_000 * seconds), 16_000, "uk")).toEqual({ failure: 503 });
    expect(await transcribeStoredAudio(new Int16Array(0), 16_000, "uk")).toEqual({ failure: "noSpeech" });
  } finally { globalThis.fetch = realFetch; }
});

test("silent segments can surround words, while silence alone and mixed errors cannot finish a retry", async () => {
  const realFetch = globalThis.fetch;
  const pcm = new Int16Array(DICTATION_RETRY_SEGMENT_SECONDS * 2 + 1);
  let responses: unknown[] = [];
  globalThis.fetch = (async () => Response.json(responses.shift())) as unknown as typeof fetch;
  try {
    responses = [{ text: "" }, { text: "words" }, { text: " " }];
    expect(await transcribeStoredAudio(pcm, 1, "uk")).toBe("words");
    responses = [{ text: "" }, { text: " " }, { text: "" }];
    expect(await transcribeStoredAudio(pcm, 1, "uk")).toEqual({ failure: "noSpeech" });
    responses = [{ text: "first" }, { text: "private diagnostic", error_code: 500 }];
    expect(await transcribeStoredAudio(pcm, 1, "uk")).toEqual({ failure: "invalid" });
    responses = [{ text: "first" }, { text: "private diagnostic", error: "failure" }];
    expect(await transcribeStoredAudio(pcm, 1, "uk")).toEqual({ failure: "invalid" });
  } finally { globalThis.fetch = realFetch; }
});
