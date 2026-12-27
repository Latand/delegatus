import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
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
let sessionRenders: boolean[] = [];

function Surface({ file }: { file: FileEntry | null }) {
  const surface = useSeatSurface(file);
  surfaces.push(surface);
  return <output>{surface}</output>;
}
/** The reader of the whole record, which does render for each piece: the control for the test below. */
function Session() {
  const session = useRuntimeSession("seat");
  sessionRenders.push(session !== null);
  return null;
}

function publish(kind: string, payload: Record<string, unknown>) {
  const revision = (bus.getState().store.scopeHeads["session:seat"] ?? 0) + 1;
  source.onmessage?.({ data: JSON.stringify({ schemaVersion: 1, seq: ++seq, eventId: `seat-${seq}`, scope: { type: "session", id: "seat" }, revision, kind, payload: { conversationId: "seat", ...payload } }) });
}

beforeEach(async () => {
  dom = new Window({ url: "https://fixture.test" });
  const globals = { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event };
  saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  source = { onopen: null, onmessage: null, onerror: null, addEventListener() {}, close() {} };
  seq = 10; surfaces = []; sessionRenders = [];
  const session = { conversationId: "seat", sessionKey: { engine: "claude", sessionId: "seat" }, artifactPath: "/seat", host: "hosted", hostKind: "claude-broker",
    turn: "running", provenance: "structured", revision: 1, attentionIds: [], recentReceipts: [], activeTurnId: "turn-1", capabilities: { steer: false, structuredAttention: true } };
  bus = createRuntimeBus({
    fetch: async () => Response.json({ schemaVersion: 1, snapshotSeq: 10, retentionFloorSeq: 0, runtime: { hostEpoch: 1, health: "ready" }, structuredHostsEnabled: true,
      filesRevision: 1, sessions: [session], attentions: [], recentOperations: [], edges: [], flows: [], workflows: [], tasks: [] }),
    createEventSource: () => source, now: Date.now, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  setRuntimeUiEnabledForTests(true);
  setRuntimeBusForTests(bus);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as Element);
  bus.start();
  await Bun.sleep(0);
  source.onopen?.(null);
  flushSync(() => root.render(<><Surface file={SEAT} /><Session /></>));
  await Bun.sleep(40);
});

afterEach(async () => {
  flushSync(() => root.unmount());
  bus.stop();
  setRuntimeBusForTests(null);
  setRuntimeUiEnabledForTests(null);
  await Bun.sleep(30);
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

test("the orchestrator's streamed text renders no reader of its state", async () => {
  expect(surfaces.at(-1)).toBe("structured");
  surfaces = []; sessionRenders = [];
  for (let piece = 0; piece < 5; piece += 1) {
    publish("delta", { turnId: "turn-1", text: `piece ${piece} ` });
    await Bun.sleep(30);
  }
  expect(JSON.stringify(bus.getState().store.sessions.seat)).toContain("piece 4");
  expect(sessionRenders).toContain(true);
  expect(surfaces).toEqual([]);
});

test("a host that dies and one that comes back reach the reader, with text arriving around them", async () => {
  publish("delta", { turnId: "turn-1", text: "before " });
  publish("session-status", { host: "dead" });
  await Bun.sleep(40);
  /* The scan still sees the process run, so neither side is trusted. */
  expect(surfaces.at(-1)).toBe("unresolved");
  publish("session-status", { host: "hosted" });
  await Bun.sleep(40);
  expect(surfaces.at(-1)).toBe("structured");
});

test("another seat file answers in the same render, and no file answers null", () => {
  flushSync(() => root.render(<Surface file={{ ...SEAT, conversationId: "elsewhere", path: "/elsewhere", proc: null } as FileEntry} />));
  expect(surfaces.at(-1)).not.toBe("structured");
  flushSync(() => root.render(<Surface file={null} />));
  expect(surfaces.at(-1)).toBeNull();
});
