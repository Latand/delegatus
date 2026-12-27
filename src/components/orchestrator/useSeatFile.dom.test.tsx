import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { TeamView } from "@/lib/team/contract";
import type { FileEntry } from "@/lib/types";

/* The seat's conversation is read by its id, on one clock, and an answer that
   failed never takes an open chat away. */

const dom = new HappyWindow();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node,
  HTMLElement: dom.HTMLElement, Event: dom.Event,
});
let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });

const { SEAT_TRANSCRIPT_TIMEOUT_MS, resetConversationEntriesForTests, useConversationEntry } = await import("./useSeatFile");
const { SEAT_POLL_MS } = await import("./useOrchestratorSeat");
const { setTeamViewForTests } = await import("../team/teamClient");

type Entry = ReturnType<typeof useConversationEntry>;
type Seat = NonNullable<Parameters<typeof useConversationEntry>[1]>;

const realFetch = globalThis.fetch;
const conversation = { path: "/transcripts/seat.jsonl", conversationId: "conversation_seat", generation: 2, mtime: 100, size: 10, title: "Seat", model: "opus" };
let answer: (url: URL, signal: AbortSignal) => Promise<Response> | Response;
let asked: { url: URL; at: number; signal: AbortSignal }[];
let seat: Seat;
let files: FileEntry[];
let seen: Entry[];
let root: Root;

const ok = (file: Record<string, unknown> = conversation, complete = true) => Response.json({ file, attention: { complete } });
const refused = (status: number) => new Response(null, { status });
const latest = () => seen.at(-1)!;

function Reader({ onRead }: { onRead: (entry: Entry) => void }) {
  onRead(useConversationEntry("atlas", seat, files));
  return null;
}
const render = (surfaces = 1) => flushSync(() => root.render(
  Array.from({ length: surfaces }, (_, index) => <Reader key={index} onRead={(entry) => { if (!index) seen.push(entry); }} />),
));
async function flush() {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
  flushSync(() => undefined);
}
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 100) {
    jest.advanceTimersByTime(Math.min(left, 100));
    await flush();
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  resetConversationEntriesForTests();
  setTeamViewForTests(null);
  visibility = "visible";
  seat = { conversationId: "conversation_seat", seatEpoch: 4, path: "/transcripts/activation.jsonl" };
  files = [];
  seen = [];
  asked = [];
  answer = () => ok();
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    const url = new URL(input, "http://localhost");
    asked.push({ url, at: performance.now(), signal: init.signal! });
    return answer(url, init.signal!);
  }) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  flushSync(() => root.unmount());
  await flush();
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  document.body.replaceChildren();
});

test("the seat opens by its id alone, with an empty board, and every surface shares the request", async () => {
  render(3);
  expect(latest()).toMatchObject({ file: null, transcriptPending: true });
  await flush();
  expect(asked.map(({ url }) => url.pathname + url.search)).toEqual(["/api/conversations/entry?conversationId=conversation_seat"]);
  expect(latest()).toMatchObject({ transcriptPending: false, transcriptMissing: false, transcriptUnavailable: false,
    file: { ...conversation, pid: null, proc: null, pendingQuestion: null } });
});

test("a failed, stalled or half-read poll keeps the open chat and its last readings", async () => {
  render();
  await flush();
  const opened = latest().file;
  for (const failure of [() => refused(503), () => Promise.reject(new Error("offline")), () => refused(409), () => new Promise<Response>(() => undefined)]) {
    answer = failure;
    const before = asked.length;
    await pass(SEAT_POLL_MS + SEAT_TRANSCRIPT_TIMEOUT_MS);
    expect(asked.length).toBeGreaterThan(before);
    expect(latest()).toMatchObject({ transcriptUnavailable: false, transcriptMissing: false });
    expect(latest().file).toBe(opened);
  }
  expect(asked.at(-1)!.signal.aborted || asked.at(-2)!.signal.aborted).toBe(true);
  answer = () => ok({ path: conversation.path, conversationId: conversation.conversationId, generation: 2, mtime: 101, size: 11, title: "Seat" }, false);
  await pass(SEAT_POLL_MS);
  expect(latest().file).toMatchObject({ mtime: 101, model: "opus" });
});

test("unchanged answers re-render nothing", async () => {
  render();
  await flush();
  const renders = seen.length;
  await pass(SEAT_POLL_MS * 3);
  expect(asked.length).toBe(4);
  expect(seen.length).toBe(renders);
});

test("a seat visible for a minute starts at most ten reads, never two at once or closer than the interval", async () => {
  answer = async () => { await new Promise((resolve) => setTimeout(resolve, 900)); return ok({ ...conversation, mtime: asked.length }); };
  render(2);
  await pass(59_900);
  expect(asked.length).toBeLessThanOrEqual(10);
  expect(asked.length).toBeGreaterThanOrEqual(9);
  for (let index = 1; index < asked.length; index += 1) expect(asked[index]!.at - asked[index - 1]!.at).toBeGreaterThanOrEqual(SEAT_POLL_MS);
  expect(asked.some(({ signal }) => signal.aborted)).toBe(false);
});

test("a hidden page asks nothing and asks once on return", async () => {
  render();
  await flush();
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await pass(SEAT_POLL_MS * 3);
  expect(asked.length).toBe(1);
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  expect(asked.length).toBe(2);
});

test("missing, starting, unavailable and refused are different answers", async () => {
  const states = [];
  for (const status of [404, 409, 503, 403]) {
    answer = () => refused(status);
    seat = { ...seat, seatEpoch: seat.seatEpoch + 1 };
    render();
    await flush();
    const { file, transcriptMissing, transcriptUnavailable, transcriptDenied } = latest();
    states.push({ status, file, transcriptMissing, transcriptUnavailable, transcriptDenied });
  }
  expect(states).toEqual([
    { status: 404, file: null, transcriptMissing: true, transcriptUnavailable: false, transcriptDenied: false },
    { status: 409, file: null, transcriptMissing: false, transcriptUnavailable: true, transcriptDenied: false },
    { status: 503, file: null, transcriptMissing: false, transcriptUnavailable: true, transcriptDenied: false },
    { status: 403, file: null, transcriptMissing: false, transcriptUnavailable: true, transcriptDenied: true },
  ]);
});

test("a confirmed absence closes the chat, and the file's return or Re-bind opens it again", async () => {
  render();
  await flush();
  answer = () => refused(404);
  await pass(SEAT_POLL_MS);
  expect(latest()).toMatchObject({ file: null, transcriptMissing: true });
  answer = () => ok();
  latest().retryTranscript();
  await flush();
  expect(latest()).toMatchObject({ file: conversation, transcriptMissing: false });
});

test("revoked access closes the chat at the next poll and leaves nothing behind for a return", async () => {
  render();
  await flush();
  answer = () => refused(403);
  await pass(SEAT_POLL_MS);
  expect(latest()).toMatchObject({ file: null, transcriptDenied: true });
  flushSync(() => root.render(null));
  await flush();
  answer = () => new Promise<Response>(() => undefined);
  render();
  expect(latest().file).toBeNull();
});

test("another member never sees the previous one's answer", async () => {
  const member = (id: string) => ({ mode: "team", me: { id, role: "member" } }) as unknown as TeamView;
  setTeamViewForTests(member("member-a"));
  render();
  await flush();
  expect(latest().file).toMatchObject(conversation);
  answer = () => new Promise<Response>(() => undefined);
  flushSync(() => setTeamViewForTests(member("member-b")));
  expect(latest().file).toBeNull();
  flushSync(() => setTeamViewForTests(member("member-b"), true));
  expect(latest()).toMatchObject({ file: null, transcriptUnavailable: true });
});

test("a reply for the previous seat, or from an older generation, never replaces the current one", async () => {
  let late!: (response: Response) => void;
  answer = () => new Promise<Response>((resolve) => { late = resolve; });
  render();
  await flush();
  const successor = { ...conversation, conversationId: "conversation_next", path: "/transcripts/next.jsonl" };
  answer = () => ok(successor);
  seat = { conversationId: "conversation_next", seatEpoch: 5, path: null };
  render();
  await flush();
  late(ok());
  await flush();
  expect(latest().file).toMatchObject(successor);
  answer = () => ok({ ...successor, generation: 1, path: "/transcripts/older.jsonl" });
  await pass(SEAT_POLL_MS);
  expect(latest().file).toMatchObject(successor);
});

test("a seat older than the registry's record of it opens at the path kept with it", async () => {
  const legacy: Partial<typeof conversation> = { ...conversation, path: "/transcripts/activation.jsonl" };
  delete legacy.conversationId;
  delete legacy.generation;
  answer = (url) => url.searchParams.has("path") ? ok(legacy) : refused(404);
  render();
  await flush();
  expect(asked.map(({ url }) => [...url.searchParams][0])).toEqual([["conversationId", "conversation_seat"], ["path", "/transcripts/activation.jsonl"]]);
  expect(latest().file).toMatchObject({ path: legacy.path, conversationId: "conversation_seat" });
  // The same path held by somebody else is not this seat.
  answer = (url) => url.searchParams.has("path") ? ok({ ...legacy, conversationId: "conversation_other" }) : refused(404);
  await pass(SEAT_POLL_MS);
  expect(latest()).toMatchObject({ file: null, transcriptMissing: true });
});

test("a board row adds to the open conversation and never opens or replaces it", async () => {
  const row = (over: Partial<FileEntry>) => ({ ...conversation, parent: "/transcripts/parent.jsonl", model: "sonnet", pid: 42, proc: "running", ...over }) as unknown as FileEntry;
  answer = () => new Promise<Response>(() => undefined);
  files = [row({})];
  render();
  await flush();
  expect(latest().file).toBeNull();
  answer = () => ok();
  latest().retryTranscript();
  await flush();
  expect(latest().file).toMatchObject({ parent: "/transcripts/parent.jsonl", pid: 42, model: "opus" });
  files = [row({ mtime: 200 })];
  render();
  expect(latest().file).toMatchObject({ mtime: 200, model: "sonnet" });
  files = [row({ path: "/transcripts/activation.jsonl" }), row({ conversationId: "conversation_other" })];
  render();
  expect(latest().file).toMatchObject({ path: conversation.path, model: "opus", pid: null, parent: null });
});
