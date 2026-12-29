import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

/* Reads of one seat overlap: its poll, a refresh after a rotation, another
   checkout's poll and the identity read. Whatever order they land in, the seat
   on screen is the one that was designated last. */

const dom = new HappyWindow();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node,
  HTMLElement: dom.HTMLElement, Event: dom.Event,
});

const { startOpeningSeat } = await import("./openingSeat");
const { SEAT_POLL_MS, resetOrchestratorSeatCacheForTests, useOrchestratorSeat } = await import("./useOrchestratorSeat");

type Read = ReturnType<typeof useOrchestratorSeat>;
interface Asked { url: URL; view: "identity" | "full"; cwd: string | null; reply: (response: Response) => Promise<void> }

const PROJECT = `repo-${"a".repeat(32)}`;
const realFetch = globalThis.fetch;
let asked: Asked[];
let root: Root;
let seen: Map<string, Read>;

const seat = (epoch: number, over: Record<string, unknown> = {}) => ({
  project: PROJECT, seatEpoch: epoch, conversationId: `conversation_${epoch}`, path: `/transcripts/${epoch}.jsonl`, mandate: "run it", state: "active",
  intent: { clientRequestId: `request-${epoch}`, mode: "spawn", launchId: "launch-a", error: null }, ...over,
});
const full = (epoch: number | null, over: Record<string, unknown> = {}) =>
  Response.json({ seat: epoch === null ? null : seat(epoch), pending: null, exists: true, viewerMcpRegistered: true, ...over });
const identity = (epoch: number | null, state: string, over: Record<string, unknown> = {}) =>
  Response.json({ project: PROJECT, seat: epoch === null ? null : seat(epoch, { mandate: "" }), pending: null, exists: state === "ready", state, ...over });
const refused = () => new Response(null, { status: 503 });

function Reader({ cwd }: { cwd?: string }) {
  seen.set(cwd ?? "", useOrchestratorSeat(PROJECT, cwd));
  return null;
}
const render = (...cwds: string[]) => flushSync(() => root.render(cwds.length ? cwds.map((cwd) => <Reader key={cwd} cwd={cwd} />) : <Reader />));
const read = (cwd = "") => seen.get(cwd)!;
const shown = (cwd = "") => read(cwd).status?.seat?.conversationId ?? null;
const open = (view: Asked["view"], cwd: string | null = null) => asked.filter((entry) => entry.view === view && entry.cwd === cwd).at(-1)!;
/* React schedules a listener's update on the real event loop. */
const realImmediate = setImmediate;
async function flush() {
  for (let turn = 0; turn < 6; turn += 1) await new Promise<void>((resolve) => { realImmediate(resolve); });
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
  resetOrchestratorSeatCacheForTests();
  asked = [];
  seen = new Map();
  globalThis.fetch = ((input: string) => new Promise<Response>((resolve) => {
    const url = new URL(input, "http://localhost");
    asked.push({ url, view: url.searchParams.get("view") === "identity" ? "identity" : "full", cwd: url.searchParams.get("cwd"),
      reply: (response) => { resolve(response); return flush(); } });
  })) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  flushSync(() => root.unmount());
  await flush();
  jest.useRealTimers();
  resetOrchestratorSeatCacheForTests();
  globalThis.fetch = realFetch;
  document.body.replaceChildren();
});

/** A seat this tab has read in full. */
async function seated(epoch: number, ...cwds: string[]) {
  render(...cwds);
  for (const read of asked.filter(({ view }) => view === "identity")) await read.reply(identity(epoch, "ready"));
  for (const cwd of cwds.length ? cwds : [null]) await open("full", cwd).reply(full(epoch));
}

test("the first poll takes the shell's completed read once and still validates it in full", async () => {
  const cancel = startOpeningSeat(PROJECT)!;
  await open("identity").reply(identity(1, "ready"));
  render();
  await flush();
  expect(shown()).toBe("conversation_1");
  expect(asked.map(({ view }) => view)).toEqual(["identity", "full"]);
  expect(startOpeningSeat(PROJECT)).toBeUndefined();
  cancel();
  await open("full").reply(full(2));
  expect(shown()).toBe("conversation_2");
});

test.each(["navigation", "expired", "different project", "after handoff", "failed"])(
  "the first poll discards a shell answer after %s", async mode => {
    const cancel = startOpeningSeat(mode === "different project" ? `dir-${"b".repeat(32)}` : PROJECT)!;
    const early = open("identity");
    if (mode === "navigation") cancel();
    if (mode === "expired") await pass(1_801);
    render();
    if (mode === "after handoff") cancel();
    await early.reply(mode === "failed" ? refused() : identity(9, "ready"));
    expect(shown()).toBeNull();
    if (mode !== "after handoff" && mode !== "failed") {
      expect(open("identity")).not.toBe(early);
      await open("identity").reply(identity(1, "ready"));
      expect(shown()).toBe("conversation_1");
    }
    await open("full").reply(full(2));
    expect(shown()).toBe("conversation_2");
    cancel();
  },
);

test("the full read waits for the identity answer, and for no longer than its head start", async () => {
  render();
  await flush();
  expect(asked.map(({ view }) => view)).toEqual(["identity"]);
  await open("identity").reply(identity(1, "ready"));
  expect(shown()).toBe("conversation_1");
  expect(asked.map(({ view }) => view)).toEqual(["identity", "full"]);

  resetOrchestratorSeatCacheForTests();
  flushSync(() => root.render(null));
  asked = [];
  render();
  await pass(2_000);
  expect(asked.map(({ view }) => view)).toEqual(["identity", "full"]);
  await open("full").reply(full(2));
  expect(shown()).toBe("conversation_2");
});

test("a poll that left before a rotation cannot bring the retired seat back", async () => {
  await seated(1);
  await pass(SEAT_POLL_MS);
  const late = open("full");
  const refreshed = read().refresh();
  await flush();
  await open("full").reply(full(2));
  await refreshed;
  expect(shown()).toBe("conversation_2");
  await late.reply(full(1));
  expect(shown()).toBe("conversation_2");
  // Its failure would say nothing either.
  await pass(SEAT_POLL_MS);
  const older = open("full");
  const again = read().refresh();
  await flush();
  await open("full").reply(full(2));
  await again;
  await older.reply(refused());
  expect(read()).toMatchObject({ failed: false });
  // A read asked for afterwards is believed, whatever epoch a restored store holds.
  await pass(SEAT_POLL_MS);
  await open("full").reply(full(1));
  expect(shown()).toBe("conversation_1");
});

test("a slow refresh still wins over a poll that started after it and read the seat earlier", async () => {
  await seated(1);
  const refreshed = read().refresh();
  await flush();
  const rotation = open("full");
  await pass(SEAT_POLL_MS);
  const poll = open("full");
  await rotation.reply(full(2));
  await refreshed;
  await poll.reply(full(1));
  expect(shown()).toBe("conversation_2");
});

test("every checkout of the project shows the designation one of them learnt of, and keeps its own registration", async () => {
  await seated(1, "/a", "/b");
  const refreshed = read("/a").refresh();
  await flush();
  await open("full", "/a").reply(full(2, { viewerMcpRegistered: false }));
  await refreshed;
  expect([shown("/a"), shown("/b")]).toEqual(["conversation_2", "conversation_2"]);
  expect([read("/a").status?.viewerMcpRegistered, read("/b").status?.viewerMcpRegistered]).toEqual([false, true]);
});

test("a full read that is refused hides neither an earlier nor a later identity", async () => {
  render();
  await open("identity").reply(identity(1, "ready"));
  await open("full").reply(refused());
  expect(shown()).toBe("conversation_1");

  resetOrchestratorSeatCacheForTests();
  flushSync(() => root.render(null));
  asked = [];
  seen.clear();
  render();
  await pass(2_000);
  await open("full").reply(refused());
  expect(read()).toMatchObject({ status: null, failed: true });
  await open("identity").reply(identity(1, "ready"));
  expect(shown()).toBe("conversation_1");
  // While the full read stays down the identity is asked again and follows the seat.
  await pass(SEAT_POLL_MS);
  await open("identity").reply(identity(2, "ready"));
  await open("full").reply(refused());
  expect(shown()).toBe("conversation_2");
});

test("identity vacancy retires the incumbent but only full status enables creation", async () => {
  await seated(1);
  const late = read().refresh();
  const earlier = open("full");
  await pass(SEAT_POLL_MS);
  await open("full").reply(refused());
  expect(shown()).toBe("conversation_1");
  await pass(SEAT_POLL_MS);
  await open("identity").reply(identity(null, "vacant"));
  expect(read().status).toBeNull();
  await open("full").reply(refused());
  await earlier.reply(full(1));
  await late;
  expect(read()).toMatchObject({ status: null, failed: true });
  await pass(SEAT_POLL_MS);
  await open("identity").reply(identity(null, "vacant"));
  await open("full").reply(full(null, { exists: false }));
  expect(read()).toMatchObject({ status: { seat: null, exists: false }, failed: false });
});

test("identity revocation closes a cached seat through full outages and an earlier delayed reply", async () => {
  await seated(1);
  const late = read().refresh();
  const earlier = open("full");
  await pass(SEAT_POLL_MS);
  await open("full").reply(refused());
  expect(shown()).toBe("conversation_1");
  await pass(SEAT_POLL_MS);
  await open("identity").reply(identity(null, "revoked"));
  expect(read().status?.seat?.revoked).toBe(true);
  await open("full").reply(refused());
  await earlier.reply(full(1));
  await late;
  expect(read().status?.seat?.revoked).toBe(true);
  await pass(SEAT_POLL_MS);
  await open("full").reply(full(2));
  expect(shown()).toBe("conversation_2");
  expect(read().status?.seat?.revoked).toBeUndefined();
});

test("a first launch shows at once while the full read stalls, and both its ends arrive unasked", async () => {
  const pending = seat(1, { conversationId: null, path: null, state: "pending" });
  for (const end of ["launched", "failed"] as const) {
    resetOrchestratorSeatCacheForTests();
    flushSync(() => root.render(null));
    asked = [];
    seen.clear();
    render();
    await open("identity").reply(identity(null, "pending", { pending: { ...pending, mandate: "" } }));
    expect(read().status).toMatchObject({ seat: null, pending: { intent: { clientRequestId: "request-1" } } });
    await open("full").reply(full(null, { pending }));
    await pass(SEAT_POLL_MS);
    const failure = { error: "the launch failed", designatedAt: "2026-12-01T00:00:00.000Z", terminalizedAt: "2026-12-01T00:01:00.000Z",
      clientRequestId: "request-1", seatEpoch: 1, stage: "launch" };
    await open("full").reply(end === "launched" ? full(1) : full(null, { pending: { ...pending, intent: { ...pending.intent, error: failure.error } } }));
    if (end === "launched") expect(shown()).toBe("conversation_1");
    else expect(read().status).toMatchObject({ seat: null, pending: { intent: { error: "the launch failed" } } });
  }
});

test("a revoked designation is marked, and one granted again is not", async () => {
  await seated(1);
  await pass(SEAT_POLL_MS);
  await open("full").reply(full(1, { grant: "revoked" }));
  expect(read().status?.seat).toMatchObject({ conversationId: "conversation_1", revoked: true });
  await pass(SEAT_POLL_MS);
  await open("full").reply(full(1));
  expect(read().status?.seat?.revoked).toBeUndefined();
});
