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
  HTMLElement: dom.HTMLElement, Event: dom.Event, localStorage: dom.localStorage,
});
let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });

const { SEAT_TRANSCRIPT_TIMEOUT_MS, resetConversationEntriesForTests, useConversationEntry } = await import("./useSeatFile");
const { SEAT_POLL_MS } = await import("./useOrchestratorSeat");
const { setTeamViewForTests } = await import("../team/teamClient");
const { setWorkspacesForTests } = await import("../team/workspacesClient");
const { resetTailStoreForTests } = await import("@/hooks/logTailStore");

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
const member = (id: string) => ({ mode: "team", me: { id, role: "member" } }) as unknown as TeamView;
const leave = async () => { flushSync(() => root.render(null)); await flush(); };
/** What the browser would show again for this transcript. */
const keepTail = (path: string) => localStorage.setItem(`llvTail:v1:${path}`, JSON.stringify({ v: 1, lines: ["private line"], start: 0, size: 13, offset: 13,
  historyStart: 0, hasMore: false, tickTime: null, savedAt: Date.now() }));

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
  setWorkspacesForTests(null);
  resetTailStoreForTests();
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
    const { file, transcriptPending, transcriptMissing, transcriptUnavailable, transcriptDenied } = latest();
    states.push({ status, file, transcriptPending, transcriptMissing, transcriptUnavailable, transcriptDenied });
  }
  const none = { file: null, transcriptPending: false, transcriptMissing: false, transcriptUnavailable: false, transcriptDenied: false };
  expect(states).toEqual([
    { status: 404, ...none, transcriptMissing: true },
    { status: 409, ...none, transcriptPending: true },
    { status: 503, ...none, transcriptUnavailable: true },
    { status: 403, ...none, transcriptUnavailable: true, transcriptDenied: true },
  ]);
});

test("a conversation that is still starting opens by itself once it has written", async () => {
  answer = () => refused(409);
  render();
  await flush();
  expect(latest().transcriptPending).toBe(true);
  answer = () => ok();
  await pass(SEAT_POLL_MS);
  expect(latest()).toMatchObject({ file: conversation, transcriptPending: false });
});

test("a confirmed absence closes the chat and is asked about once, until Re-bind", async () => {
  render();
  await flush();
  answer = () => refused(404);
  await pass(SEAT_POLL_MS);
  expect(latest()).toMatchObject({ file: null, transcriptMissing: true });
  await pass(60_000);
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  // By id each time: the path kept with the seat proves nothing about it.
  expect(asked.map(({ url }) => url.search)).toEqual(["?conversationId=conversation_seat", "?conversationId=conversation_seat"]);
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

test("a member comes back to nothing until the server has answered again", async () => {
  setTeamViewForTests(member("member-a"));
  render();
  await flush();
  expect(latest().file).toMatchObject(conversation);
  await leave();
  for (const answered of [() => new Promise<Response>(() => undefined), () => refused(503), () => refused(403)]) {
    answer = answered;
    seen = [];
    render();
    await pass(SEAT_TRANSCRIPT_TIMEOUT_MS + 100);
    expect(seen.map((entry) => entry.file)).toEqual(seen.map(() => null));
    await leave();
  }
});

test("without a team the last answer paints at once on return", async () => {
  setTeamViewForTests({ mode: "solo" } as TeamView);
  render();
  await flush();
  await leave();
  seen = [];
  answer = () => new Promise<Response>(() => undefined);
  render();
  expect(latest().file).toMatchObject(conversation);
});

test("a refusal takes the kept transcript with the chat, also after a leave", async () => {
  setTeamViewForTests(member("member-a"));
  render();
  await flush();
  keepTail(conversation.path);
  answer = () => refused(403);
  await pass(SEAT_POLL_MS);
  expect(localStorage.getItem(`llvTail:v1:${conversation.path}`)).toBeNull();
  await leave();
  keepTail(seat.path!);
  render();
  await flush();
  expect(localStorage.getItem(`llvTail:v1:${seat.path}`)).toBeNull();
});

test("another member, role or grant never sees the previous one's answer", async () => {
  const workspaces = (projects: string[]) => ({ mode: "team", reader: { id: "member-b", role: "member" }, canManage: false, managedWorkspaceIds: [],
    workspaces: [{ id: "workspace-1", projects }] }) as unknown as Parameters<typeof setWorkspacesForTests>[0];
  setTeamViewForTests(member("member-a"));
  render();
  await flush();
  expect(latest().file).toMatchObject(conversation);
  keepTail(conversation.path);
  const stalled = () => new Promise<Response>(() => undefined);
  const changes = [() => setTeamViewForTests(member("member-b")), () => setTeamViewForTests({ mode: "team", me: { id: "member-b", role: "admin" } } as unknown as TeamView)];
  for (const change of changes) {
    answer = stalled;
    flushSync(change);
    expect(latest().file).toBeNull();
    answer = () => ok();
    latest().retryTranscript();
    await flush();
    expect(latest().file).toMatchObject(conversation);
  }
  expect(localStorage.getItem(`llvTail:v1:${conversation.path}`)).toBeNull();
  setTeamViewForTests(member("member-b"));
  // Learning the grant changes nothing; a project taken out of it does.
  flushSync(() => setWorkspacesForTests(workspaces(["atlas", "borealis"])));
  answer = () => ok();
  latest().retryTranscript();
  await flush();
  const before = asked.length;
  flushSync(() => setWorkspacesForTests(workspaces(["atlas"])));
  expect(latest().file).toMatchObject(conversation);
  expect(asked.length).toBe(before);
  answer = stalled;
  flushSync(() => setWorkspacesForTests(workspaces([])));
  expect(latest().file).toBeNull();
  flushSync(() => setTeamViewForTests(member("member-b"), true));
  expect(latest()).toMatchObject({ file: null, transcriptUnavailable: true });
});

test("learning who the reader is keeps the answer the server already gave them", async () => {
  render();
  await flush();
  flushSync(() => setTeamViewForTests(member("member-a")));
  expect(latest().file).toMatchObject(conversation);
  expect(asked.length).toBe(1);
});

test("a seat whose designation was revoked asks for nothing and opens nothing", async () => {
  seat = { ...seat, revoked: true };
  files = [conversation as unknown as FileEntry];
  render();
  await flush();
  expect(asked).toEqual([]);
  expect(latest()).toMatchObject({ file: null, transcriptPending: false, transcriptUnavailable: true, transcriptDenied: true });
});

test("what waits on the operator is withheld while nobody can prove it, and comes back in place", async () => {
  const question = { toolUseId: "tool-1", questions: [] };
  const asking = { ...conversation, pid: 7, proc: "running", pendingQuestion: question, pendingPermission: { requestId: "permission-1" } };
  answer = () => ok(asking);
  files = [{ ...asking, waitingInput: { reason: "prompt" }, parent: "/transcripts/parent.jsonl" } as unknown as FileEntry];
  render();
  await flush();
  expect(latest()).toMatchObject({ attentionUnavailable: false, file: { pendingQuestion: question, waitingInput: { reason: "prompt" } } });
  // The dismissal could not be read, so the question may already be settled.
  answer = () => ok(asking, false);
  await pass(SEAT_POLL_MS);
  expect(latest().attentionUnavailable).toBe(true);
  expect(latest().file).toMatchObject({ pendingQuestion: null, waitingInput: null, pid: 7, parent: "/transcripts/parent.jsonl" });
  expect(latest().file!.pendingPermission).toBeUndefined();
  const dismissal = { reasonId: "question-1", by: { kind: "operator" } };
  answer = () => ok({ ...asking, attentionDismissal: dismissal });
  latest().retryTranscript();
  await flush();
  expect(latest()).toMatchObject({ attentionUnavailable: false, file: { pendingQuestion: question, attentionDismissal: dismissal } });
  // Undo.
  answer = () => ok(asking);
  await pass(SEAT_POLL_MS);
  expect(latest().file!.attentionDismissal).toBeUndefined();
  expect(latest().file).toMatchObject({ pendingQuestion: question });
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
  // The entry's own reading stands whichever of the two was read later.
  files = [row({ mtime: 200, title: "Row", activity: "live" })];
  render();
  expect(latest().file).toMatchObject({ mtime: 100, model: "opus", title: "Seat", parent: "/transcripts/parent.jsonl" });
  // Another path, conversation or generation is another file, even when newer.
  for (const other of [row({ path: "/transcripts/activation.jsonl" }), row({ conversationId: "conversation_other" }),
    row({ generation: 1, mtime: 300, pid: 13 }), row({ generation: undefined, mtime: 300, pid: 13 })]) {
    files = [other];
    render();
    expect(latest().file).toMatchObject({ path: conversation.path, generation: 2, model: "opus", pid: null, parent: null });
  }
});
