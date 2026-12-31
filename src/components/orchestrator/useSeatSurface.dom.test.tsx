import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { createRuntimeBus, setRuntimeBusForTests, setRuntimeUiEnabledForTests, type EventSourceLike } from "@/hooks/runtimeBus";
import { useRuntimeSession } from "@/hooks/useRuntime";
import type { FileEntry } from "@/lib/types";

import { useSeatSurface } from "./useSeatSurface";

/* The board and the panel head read one word about the seat's conversation. A
   streamed answer replaces its session record with every piece of text, and each
   piece used to render the whole board (docs/design/board-main-thread.md). */

const SEAT = {
  path: "/seat", conversationId: "seat", root: "claude-projects", kind: "session", engine: "claude", fmt: "claude", parent: null,
  title: "Seat", name: "seat", project: "test", mtime: 0, size: 0, activity: "live", proc: "running", pid: 1, model: null,
  waitingInput: null, pendingQuestion: null,
} as unknown as FileEntry;

let dom: Window;
let root: Root;
let source: EventSourceLike;
let bus: ReturnType<typeof createRuntimeBus>;
let saved: Map<string, PropertyDescriptor | undefined>;
let seq = 10;
let surfaces: Array<string | null> = [];
let sessions: string[] = [];
let clock: ReturnType<typeof manualClock>;

function Surface({ file }: { file: FileEntry | null }) {
  const surface = useSeatSurface(file);
  surfaces.push(surface);
  return <output>{surface}</output>;
}
/** The reader of the whole record, which does render for each piece: the control for the test below. */
function Session() {
  const session = useRuntimeSession("seat");
  sessions.push(JSON.stringify(session));
  return null;
}

/** The bus's own timers, run by hand: nothing in it happens until the test moves the clock. */
function manualClock() {
  let now = 0, last = 0;
  const due = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    set: (run: () => void, ms: number) => { due.set(++last, { at: now + ms, run }); return last as unknown as ReturnType<typeof setTimeout>; },
    clear: (handle: unknown) => { due.delete(handle as number); },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const next = [...due].filter(([, timer]) => timer.at <= until).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
        if (!next) break;
        due.delete(next[0]); now = next[1].at; next[1].run();
      }
      now = until;
    },
  };
}
/** Past any interval the bus may batch its notifications by, well inside its heartbeat, with React's answer committed. */
const deliver = () => act(() => clock.advance(1_000));

function publish(kind: string, payload: Record<string, unknown>) {
  const revision = (bus.getState().store.scopeHeads["session:seat"] ?? 0) + 1;
  source.onmessage?.({ data: JSON.stringify({ schemaVersion: 1, seq: ++seq, eventId: `seat-${seq}`, scope: { type: "session", id: "seat" }, revision, kind, payload: { conversationId: "seat", ...payload } }) });
}

beforeEach(async () => {
  dom = new Window({ url: "https://fixture.test" });
  const globals = { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, IS_REACT_ACT_ENVIRONMENT: true };
  saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  source = { onopen: null, onmessage: null, onerror: null, addEventListener() {}, close() {} };
  seq = 10; surfaces = []; sessions = []; clock = manualClock();
  const session = { conversationId: "seat", sessionKey: { engine: "claude", sessionId: "seat" }, artifactPath: "/seat", host: "hosted", hostKind: "claude-broker",
    turn: "running", provenance: "structured", revision: 1, attentionIds: [], recentReceipts: [], activeTurnId: "turn-1", capabilities: { steer: false, structuredAttention: true } };
  let opened = () => {};
  const streaming = new Promise<void>((resolve) => { opened = resolve; });
  bus = createRuntimeBus({
    fetch: async () => Response.json({ schemaVersion: 1, snapshotSeq: 10, retentionFloorSeq: 0, runtime: { hostEpoch: 1, health: "ready" }, structuredHostsEnabled: true,
      filesRevision: 1, sessions: [session], attentions: [], recentOperations: [], edges: [], flows: [], workflows: [], tasks: [] }),
    createEventSource: () => { opened(); return source; }, now: clock.now, setTimeout: clock.set, clearTimeout: clock.clear,
    setInterval: () => 0 as unknown as ReturnType<typeof setInterval>, clearInterval: () => {},
  });
  setRuntimeUiEnabledForTests(true);
  setRuntimeBusForTests(bus);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as Element);
  bus.start();
  await streaming;
  source.onopen?.(null);
  act(() => root.render(<><Surface file={SEAT} /><Session /></>));
  deliver();
});

afterEach(() => {
  act(() => root.unmount());
  bus.stop();
  setRuntimeBusForTests(null);
  setRuntimeUiEnabledForTests(null);
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

test("the orchestrator's streamed text renders no reader of its state", () => {
  expect(surfaces.at(-1)).toBe("structured");
  surfaces = [];
  for (let piece = 0; piece < 5; piece += 1) {
    sessions = [];
    publish("delta", { turnId: "turn-1", text: `piece ${piece} ` });
    expect(sessions).toEqual([]);
    deliver();
    /* The reader of the whole record was told of this batch and drew it; the reader of the one word was not. */
    expect(sessions.at(-1)).toContain(`piece ${piece}`);
    expect(surfaces).toEqual([]);
  }
});

test("a host that dies and one that comes back reach the reader, with text arriving around them", () => {
  publish("delta", { turnId: "turn-1", text: "before " });
  publish("session-status", { host: "dead" });
  expect(surfaces.at(-1)).toBe("structured");
  deliver();
  /* The scan still sees the process run, so neither side is trusted. */
  expect(surfaces.at(-1)).toBe("unresolved");
  publish("session-status", { host: "hosted" });
  publish("delta", { turnId: "turn-1", text: "after " });
  deliver();
  expect(surfaces.at(-1)).toBe("structured");
});

test("another seat file answers in the same render, and no file answers null", () => {
  act(() => root.render(<Surface file={{ ...SEAT, conversationId: "elsewhere", path: "/elsewhere", proc: null } as FileEntry} />));
  expect(surfaces.at(-1)).not.toBe("structured");
  act(() => root.render(<Surface file={null} />));
  expect(surfaces.at(-1)).toBeNull();
});
