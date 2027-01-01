import { expect, test } from "bun:test";

import type { RuntimeHostClient } from "./client";
import { runtimeScope, type RuntimeEvent } from "./contracts";
import { filesRevisionEvent } from "./filesRevision";
import { runtimeCursor, runtimeEventStream } from "./sse";

function event(seq: number): RuntimeEvent {
  return {
    schemaVersion: 1,
    seq,
    eventId: `evt-${seq}`,
    scope: runtimeScope("session", "conv-one"),
    revision: seq,
    kind: "turn-started",
    occurredAt: "2026-07-10T00:00:00.000Z",
    recordedAt: "2026-07-10T00:00:00.000Z",
    producer: { kind: "test" },
    causationId: null,
    correlationId: null,
    payload: { turnId: "turn-one" },
  };
}

test("SSE waits on host notifications and emits default message frames", async () => {
  let waits = 0;
  const client = {
    waitEvents: async () => {
      waits += 1;
      return { reset: false, floorSeq: 0, events: [event(1)] };
    },
    events: async () => { throw new Error("polling path used"); },
  } as unknown as RuntimeHostClient;
  const abort = new AbortController();
  const reader = runtimeEventStream(client, 0, abort.signal).getReader();
  const first = await reader.read();
  abort.abort();
  await reader.cancel();
  const text = new TextDecoder().decode(first.value);
  expect(waits).toBe(1);
  expect(text).toContain("id: 1\n");
  expect(text).toContain("data: {");
  expect(text).not.toContain("event: runtime");
});

test("SSE closes after an explicit retention reset", async () => {
  const client = {
    waitEvents: async () => ({ reset: true, floorSeq: 12, events: [] }),
  } as unknown as RuntimeHostClient;
  const reader = runtimeEventStream(client, 1, new AbortController().signal).getReader();
  const reset = await reader.read();
  const closed = await reader.read();
  expect(new TextDecoder().decode(reset.value)).toContain("event: reset");
  expect(closed.done).toBe(true);
});

test("SSE resumes from the larger valid query or Last-Event-ID cursor", () => {
  expect(runtimeCursor("4", "9")).toBe(9);
  expect(runtimeCursor("12", "9")).toBe(12);
  expect(runtimeCursor(null, "7")).toBe(7);
  expect(() => runtimeCursor("bad", null)).toThrow("cursor must be a non-negative sequence");
});

test("SSE drains a 128-event replay in strict page order on one stream", async () => {
  const events = Array.from({ length: 128 }, (_, index) => event(index + 1));
  const waits: number[] = [];
  const client = {
    waitEvents: async (after: number) => {
      waits.push(after);
      return { reset: false, floorSeq: 0, events: events.slice(after, after + 64) };
    },
  } as unknown as RuntimeHostClient;
  const abort = new AbortController();
  const reader = runtimeEventStream(client, 0, abort.signal).getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  const second = new TextDecoder().decode((await reader.read()).value);
  abort.abort();
  await reader.cancel();

  const ids = `${first}${second}`.match(/^id: (\d+)$/gm)?.map((line) => Number(line.slice(4)));
  expect(ids).toEqual(Array.from({ length: 128 }, (_, index) => index + 1));
  expect(waits.slice(0, 2)).toEqual([0, 64]);
});

test("SSE exposes runtime host failures as a reconnectable fault frame", async () => {
  const client = {
    waitEvents: async () => { throw new Error("socket unavailable"); },
  } as unknown as RuntimeHostClient;
  const reader = runtimeEventStream(client, 44, new AbortController().signal).getReader();
  const fault = new TextDecoder().decode((await reader.read()).value);
  expect(fault).toContain("event: fault");
  expect(fault).toContain('"code":"runtime-host-unavailable"');
  expect((await reader.read()).done).toBeTrue();
});

test("SSE emits a heartbeat while the journal cursor is quiet", async () => {
  const client = {
    waitEvents: async () => ({ reset: false, floorSeq: 0, events: [] }),
  } as unknown as RuntimeHostClient;
  const abort = new AbortController();
  const reader = runtimeEventStream(client, 44, abort.signal).getReader();
  const heartbeat = new TextDecoder().decode((await reader.read()).value);
  abort.abort();
  await reader.cancel();
  expect(heartbeat).toContain("event: heartbeat");
  expect(heartbeat).toContain('"publishedSeq":44');
});

test("SSE forwards every session's tool items, a session this tab never opened included", async () => {
  /* The distant typing of docs/design/sound-redesign.md §4.4 hears agents
     off screen from these `item` events. The stream asks the host for every
     event after the cursor, with no session or kind filter; if that ever
     changes, S2 has to fall back to turn starts and ends. */
  const item = (seq: number, conversationId: string): RuntimeEvent => ({
    ...event(seq),
    scope: runtimeScope("session", conversationId),
    kind: "item",
    payload: { conversationId, turnId: "turn-one", phase: "started", item: { type: "commandExecution", id: `call-${seq}` } },
  });
  const asked: unknown[][] = [];
  const client = {
    waitEvents: async (...args: unknown[]) => {
      asked.push(args.slice(0, 2));
      return { reset: false, floorSeq: 0, events: [item(1, "conv-on-screen"), item(2, "conv-never-opened")] };
    },
  } as unknown as RuntimeHostClient;
  const abort = new AbortController();
  const reader = runtimeEventStream(client, 0, abort.signal).getReader();
  const first = await reader.read();
  abort.abort();
  await reader.cancel();
  const frames = new TextDecoder().decode(first.value).split("\n\n").filter((frame) => frame.includes("data: "));
  const forwarded = frames.map((frame) => JSON.parse(frame.slice(frame.indexOf("data: ") + 6)) as RuntimeEvent);
  expect(asked).toEqual([[0, expect.any(Number)]]);
  expect(forwarded.map((e) => [e.kind, e.scope.id])).toEqual([["item", "conv-on-screen"], ["item", "conv-never-opened"]]);
});

test("SSE omits refused events while advancing the replay cursor past them", async () => {
  const afters: number[] = [];
  const client = {
    waitEvents: async (after: number) => {
      afters.push(after);
      return { reset: false, floorSeq: 0, events: after === 0 ? [event(1), event(2), event(3)] : [event(4)] };
    },
  } as unknown as RuntimeHostClient;
  const abort = new AbortController();
  const reader = runtimeEventStream(client, 0, abort.signal, () => row => row.seq !== 2, async () => 0).getReader();
  try {
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("id: 1\n");
    expect(first).toContain("id: 2\n");
    expect(first).not.toContain("id: 3\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("id: 3\n");
    expect(afters).toEqual([0, 3]);
  } finally { abort.abort(); await reader.cancel(); }
});


test("a hidden board revision and foreign session produce the same heartbeat as an idle workspace", async () => {
  const waits: number[] = [];
  const client = {
    waitEvents: async (cursor: number) => {
      waits.push(cursor);
      const events = cursor === 0 ? [{ ...event(1), ...filesRevisionEvent(8) }]
        : cursor === 1 ? [event(2)] : [];
      return { reset: false, floorSeq: 0, events };
    },
  } as unknown as RuntimeHostClient;
  const reader = runtimeEventStream(client, 0, new AbortController().signal, () => () => false).getReader();
  try {
    const heartbeat = new TextDecoder().decode((await reader.read()).value);
    expect(waits.slice(0, 3)).toEqual([0, 1, 2]);
    expect(heartbeat).toBe(': heartbeat published=0\nevent: heartbeat\ndata: {"publishedSeq":0}\n\n');
  } finally { await reader.cancel(); }
});

test("SSE verifies authority once per replay batch after the host wait", async () => {
  let scopes = 0;
  let live = true;
  let waits = 0;
  const abort = new AbortController();
  const client = { waitEvents: async () => {
    waits++;
    await Promise.resolve();
    if (waits === 2) live = false;
    if (waits > 2) return { reset: false, floorSeq: 0, events: [] };
    return { reset: false, floorSeq: 0, events: [event(waits * 2 - 1), event(waits * 2)] };
  } } as unknown as RuntimeHostClient;
  const reader = runtimeEventStream(client, 0, abort.signal, () => { scopes++; const admitted = live; return () => admitted; }).getReader();
  try {
    const first = new TextDecoder().decode((await reader.read()).value);
    const second = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("id: 1");
    expect(first).toContain("id: 2");
    expect(second).toContain('"publishedSeq":2');
    expect(second).not.toContain("id:");
    expect(scopes).toBe(2);
  } finally { abort.abort(); await reader.cancel(); }
});

test("scoped SSE sends identical bytes across hidden journal writes and a retention advance", async () => {
  async function frames(hidden: number) {
    const rows = [event(1), ...Array.from({ length: hidden }, (_, i) => ({ ...event(i + 2), ...filesRevisionEvent(i) })),
      { ...event(2), seq: 2 + hidden }];
    let reset = hidden > 0;
    const client = { waitEvents: async (cursor: number) => {
      if (reset) {
        reset = false;
        return { reset: true, floorSeq: 900, events: [] };
      }
      return { reset: false, floorSeq: 0, events: rows.slice(cursor) };
    } } as unknown as RuntimeHostClient;
    const reader = runtimeEventStream(client, 0, new AbortController().signal,
      () => row => row.scope.type === "session", async () => 0).getReader();
    try {
      const read = async () => new TextDecoder().decode((await reader.read()).value);
      return [await read(), await read()];
    } finally { await reader.cancel(); }
  }
  expect(await frames(7)).toEqual(await frames(0));
});

test.each([0, 1, 3])("scope changes reset at the heartbeat after %i hidden batches", async count => {
  const idle = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  let valid = true;
  const client = {
    waitEvents: async (cursor: number) => {
      valid = false;
      if (cursor < count) return { reset: false, floorSeq: 0, events: [event(cursor + 1)] };
      waiting.resolve();
      await idle.promise;
      return { reset: false, floorSeq: 0, events: [] };
    },
  } as unknown as RuntimeHostClient;
  const reader = runtimeEventStream(client, 0, new AbortController().signal,
    () => valid ? () => true : null, async () => 0).getReader();
  try {
    const frame = reader.read();
    expect(await Promise.race([waiting.promise.then(() => "waiting"), frame.then(() => "early")])).toBe("waiting");
    idle.resolve();
    expect(new TextDecoder().decode((await frame).value)).toBe('event: reset\ndata: {"floorSeq":0}\n\n');
    expect((await reader.read()).done).toBe(true);
  } finally { idle.resolve(); await reader.cancel(); }
});
