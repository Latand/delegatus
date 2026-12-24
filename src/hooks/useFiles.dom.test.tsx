import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { FLOWS_CHANGED_EVENT } from "@/components/flows/flowModel";
import { LivePoint } from "@/components/feed/timeline/LivePoint";
import { turnIsRunning } from "@/components/turnDuration";
import { chatState } from "@/components/mobile/mobileChatState";
import type { FileEntry } from "@/lib/types";
import { turnStateFromRecords } from "@/lib/scanner/activity";
import recordedTurnEnd from "@/lib/runtime/fixtures/recorded-turn-end.json";
import { useSwitchboardData } from "./useSwitchboardData";
import type { EventSourceLike, RuntimeBus } from "./runtimeBus";

const actualRuntimeBus = { ...await import("./runtimeBus") };
const createTestRuntimeBus = actualRuntimeBus.createRuntimeBus;
afterAll(() => mock.module("./runtimeBus", () => actualRuntimeBus));
let testRuntimeBus: RuntimeBus | null = null;

let revisionListener: ((revision: number) => void) | null = null;

mock.module("./runtimeBus", () => ({
  ...actualRuntimeBus,
  isRuntimeUiEnabled: () => true,
  getRuntimeBus: () => testRuntimeBus ?? ({
    getState: () => ({ connection: "live" }),
    subscribe: () => () => {},
    subscribeFilesRevision: (listener: (revision: number) => void) => {
      revisionListener = listener;
      return () => { revisionListener = null; };
    },
  }),
}));

const {
  applyPipelineSnapshot,
  applySpawnedConversationSnapshot,
  filesApiUrl,
  resetFilesClientCacheForTests,
  revertPipelineSnapshot,
  useFiles,
  usePipelineFullRecord,
  useTaskRecord,
} = await import("./useFiles");
const { LaneReadNotice, TaskReadNotice } = await import("@/components/kanban/FullRecordReader");
const { TASK_READ_TIMEOUT_MS } = await import("./boundedRead");
const dom = new Window();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
});

const originalFetch = globalThis.fetch;

beforeEach(() => {
  resetFilesClientCacheForTests();
});

afterEach(() => {
  testRuntimeBus?.stop();
  testRuntimeBus = null;
  globalThis.fetch = originalFetch;
  revisionListener = null;
  document.body.replaceChildren();
});

function Probe() {
  const data = useFiles();
  return <div data-loaded={String(data.loaded)}>{data.files[0]?.path ?? "empty"}</div>;
}

function TurnStatusProbe({ now, pinnedPath }: { now: number; pinnedPath?: string }) {
  const data = useFiles(undefined, pinnedPath);
  const board = useSwitchboardData(data.files, [], "", now);
  return <>
    <span data-working-count>{board.working.length}</span>
    {data.files.map((file) => <section key={file.path} data-card-state={file.activity}>
      <span data-phone-state>{chatState(file)}</span>
      <span data-card-status>{[...board.working, ...board.waiting, ...board.recent, ...board.older]
        .find((item) => item.file.path === file.path)?.statusLine}</span>
      <LivePoint file={file} running={turnIsRunning(file)} step={{ call: null, doing: "working", since: null }} ended={null} />
    </section>)}
  </>;
}

const turnEndReplays = (["claude", "codex"] as const)
  .flatMap((engine) => (["recorded", "idle recovery", "unknown recovery", "same-batch running", "same-batch unknown"] as const)
    .map((mode) => ({ engine, mode })));
for (const { engine, mode } of turnEndReplays) {
  test(`${engine}: ${mode} turn end settles every status surface while the scan remains live`, async () => {
    const coalesced = mode !== "recorded";
    // Recorded QA transcript boundaries with identities and prose removed.
    // Replay their canonical lifecycle into the bus; the catalog stays
    // at the preceding open turn, as it did during the five-minute scan window.
    const conversationId = "conversation_turn-end";
    const artifactPath = `/sessions/${engine}-turn-end.jsonl`;
    let source: EventSourceLike | null = null;
    let recovered = false;
    testRuntimeBus = createTestRuntimeBus({
      fetch: async () => new Response(JSON.stringify({
        schemaVersion: 1, snapshotSeq: recovered ? 102 : 100, retentionFloorSeq: 0,
        runtime: { hostEpoch: 1, health: "ready" }, filesRevision: 1,
        sessions: [{ conversationId, sessionKey: { engine, sessionId: "session-turn-end" },
          artifactPath, hostKind: engine === "claude" ? "claude-broker" : "codex-app-server",
          host: "hosted", turn: recovered ? mode === "unknown recovery" ? "unknown" : "idle" : coalesced ? "unknown" : "running",
          provenance: "structured", revision: recovered ? 3 : 1,
          attentionIds: [], recentReceipts: [], activeTurnId: coalesced ? null : "turn-end", capabilities: {} }],
        attentions: [], recentOperations: [], edges: [], flows: [], workflows: [], tasks: [],
      })),
      createEventSource: () => source = {
        onopen: null, onmessage: null, onerror: null,
        close: () => {}, addEventListener: () => {},
      },
      now: Date.now, setTimeout, clearTimeout, setInterval, clearInterval,
    });
    testRuntimeBus.start();
    await Bun.sleep(20);
    source!.onopen?.(null);
    const scanned: FileEntry = {
      path: artifactPath, conversationId, root: engine === "claude" ? "claude-projects" : "codex-sessions",
      engine, fmt: engine, kind: "session", name: "turn-end", title: "Replay", project: "demo",
      parent: null, mtime: Date.now() / 1000, size: 1, activity: "live", proc: "running", pid: null,
      model: null, pendingQuestion: null, waitingInput: null, rateLimit: null,
      lastTurn: { startedAt: Date.now() - 8000, endedAt: null },
    };
    let fileReads = 0;
    globalThis.fetch = mock(async () => {
      fileReads += 1;
      return new Response(JSON.stringify({ files: [scanned] }));
    }) as unknown as typeof fetch;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      flushSync(() => root.render(<TurnStatusProbe now={scanned.mtime} />));
      await Bun.sleep(40);
      expect(host.querySelector("[data-working-count]")?.textContent).toBe("1");
      expect(host.querySelector('[data-turn-status="running"]')).not.toBeNull();
      expect(host.querySelector("[data-phone-state]")?.textContent).toBe("working");
      const ended = recordedTurnEnd[engine];
      const turn = turnStateFromRecords([ended], engine);
      expect(turn).toBe("done");
      // Deliver both lifecycle events within the bus's 16 ms subscriber batch.
      const offset = coalesced ? 1 : 0;
      const lateOffset = offset + (mode.startsWith("same-batch") ? 1 : 0);
      if (coalesced) source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 101, eventId: `${engine}-start`,
        scope: { type: "session", id: conversationId }, revision: 2, kind: "turn-started",
        payload: { conversationId, turnId: "turn-end" },
      }) });
      source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 101 + offset, eventId: `${engine}-end`,
        scope: { type: "session", id: conversationId }, revision: 2 + offset, kind: turn === "done" ? "turn-ended" : "item",
        occurredAt: ended.timestamp,
        payload: { conversationId, turnId: "turn-end", outcome: "completed" },
      }) });
      if (mode === "idle recovery" || mode === "unknown recovery") {
        // A snapshot replacement before the first batched render must retain
        // the terminal identity too; the wire snapshot has no active turn.
        recovered = true;
        expect(await testRuntimeBus.refresh()).toBe(true);
      }
      if (mode.startsWith("same-batch")) source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 103, eventId: "same-batch-status",
        scope: { type: "session", id: conversationId }, revision: 4, kind: "session-status",
        payload: { conversationId, host: "hosted", turn: mode === "same-batch running" ? "running" : "unknown",
          activeTurnId: mode === "same-batch running" ? "turn-end" : null },
      }) });
      await Bun.sleep(60);
      expect(testRuntimeBus.getState().store.sessions[conversationId]?.settledTurnId).toBe("turn-end");
      expect(host.querySelector("[data-working-count]")?.textContent).toBe("0");
      expect(host.querySelector('[data-turn-status="running"]')).toBeNull();
      expect(host.querySelector("[data-phone-state]")?.textContent).not.toBe("working");
      source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 102 + lateOffset, eventId: "host-after-end",
        scope: { type: "session", id: conversationId }, revision: 3 + lateOffset, kind: "session-status",
        payload: { conversationId, host: "dead", turn: "unknown" },
      }) });
      await Bun.sleep(60);
      expect(host.querySelector("[data-working-count]")?.textContent).toBe("0");
      expect(host.querySelector('[data-turn-status="running"]')).toBeNull();
      expect(host.querySelector("[data-phone-state]")?.textContent).not.toBe("working");
      expect(host.querySelector("[data-card-status]")?.textContent).toBe("finished the turn — waiting for a reply");
      expect(fileReads).toBe(1);
      // A same-turn status snapshot can arrive after the terminal event while
      // the host still reports the last activeTurnId. It must preserve idle.
      source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 104 + lateOffset, eventId: "late-same-turn-status",
        scope: { type: "session", id: conversationId }, revision: 4 + lateOffset, kind: "session-status",
        payload: { conversationId, host: "hosted", turn: "running", activeTurnId: "turn-end" },
      }) });
      await Bun.sleep(60);
      expect(host.querySelector("[data-working-count]")?.textContent).toBe("0");

      // Opening the transcript changes the files scope and restarts its
      // subscription effect. The settlement must remain visible during that
      // render and on every status surface.
      flushSync(() => root.render(<TurnStatusProbe now={scanned.mtime} pinnedPath={artifactPath} />));
      await Bun.sleep(60);
      expect(host.querySelector("[data-working-count]")?.textContent).toBe("0");
      expect(host.querySelector('[data-turn-status="running"]')).toBeNull();
      expect(host.querySelector("[data-phone-state]")?.textContent).not.toBe("working");
      expect(host.querySelector("[data-card-status]")?.textContent).toBe("finished the turn — waiting for a reply");

      // Recovery first reports unknown, then proves that a different turn
      // started. This transition must invalidate the retained idle overlay.
      source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 105 + lateOffset, eventId: "unknown-after-end",
        scope: { type: "session", id: conversationId }, revision: 5 + lateOffset, kind: "session-status",
        payload: { conversationId, host: "dead", turn: "unknown", activeTurnId: null },
      }) });
      source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 106 + lateOffset, eventId: "next-turn-started",
        scope: { type: "session", id: conversationId }, revision: 6 + lateOffset, kind: "session-status",
        payload: { conversationId, host: "hosted", turn: "running", activeTurnId: "turn-next" },
      }) });
      await Bun.sleep(60);
      expect(host.querySelector("[data-working-count]")?.textContent).toBe("1");
      expect(host.querySelector('[data-turn-status="running"]')).not.toBeNull();
      expect(host.querySelector("[data-phone-state]")?.textContent).toBe("working");
      // A late catalog answer still containing the pre-terminal row cannot
      // bring working back after the runtime end has already reached the DOM.
      source!.onmessage?.({ data: JSON.stringify({
        schemaVersion: 1, seq: 107 + lateOffset, eventId: "files-after-end",
        scope: { type: "system", id: "files" }, kind: "files.revision", payload: { filesRevision: 2 },
      }) });
      await Bun.sleep(500);
      expect(fileReads).toBeGreaterThanOrEqual(2);
      expect(host.querySelector("[data-working-count]")?.textContent).toBe("1");
      expect(host.querySelector('[data-turn-status="running"]')).not.toBeNull();
      expect(host.querySelector("[data-phone-state]")?.textContent).toBe("working");
    } finally {
      flushSync(() => root.unmount());
    }
  });
}

test("an already open live board renders a new agent after SSE snapshot recovery", async () => {
  let filesRevision = 1;
  const sources: Array<{ source: EventSourceLike; reset: () => void }> = [];
  testRuntimeBus = createTestRuntimeBus({
    fetch: async () => new Response(JSON.stringify({
      schemaVersion: 1, snapshotSeq: filesRevision === 1 ? 100 : 200,
      retentionFloorSeq: 0, runtime: { hostEpoch: 1, health: "ready" }, filesRevision,
      sessions: [], attentions: [], recentOperations: [], edges: [], flows: [], workflows: [], tasks: [],
    })),
    createEventSource: () => {
      let reset = () => {};
      const source: EventSourceLike = {
        onopen: null, onmessage: null, onerror: null, close: () => {},
        addEventListener: (name, listener) => {
          if (name === "reset") reset = () => listener({ data: "{}" });
        },
      };
      sources.push({ source, reset: () => reset() });
      return source;
    },
    now: Date.now, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  testRuntimeBus.start();
  await Bun.sleep(20);
  sources[0]!.source.onopen?.(null);
  let fileReads = 0;
  globalThis.fetch = mock(async () => {
    fileReads += 1;
    return new Response(JSON.stringify({ files: [{ path: filesRevision === 1 ? "/sessions/seat.jsonl" : "/sessions/new-agent.jsonl" }] }));
  }) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => { root.render(<Probe />); });
    await Bun.sleep(30);
    expect(host.textContent).toBe("/sessions/seat.jsonl");
    expect(fileReads).toBe(1);
    filesRevision = 7;
    sources[0]!.reset();
    await Bun.sleep(20);
    sources.at(-1)!.source.onopen?.(null);
    await Bun.sleep(500);
    expect(testRuntimeBus.getState().connection).toBe("live");
    expect(host.textContent).toBe("/sessions/new-agent.jsonl");
    expect(fileReads).toBe(2);
  } finally {
    flushSync(() => { root.unmount(); });
    host.remove();
  }
});

function ScopedProbe({ pinnedPath }: { pinnedPath?: string }) {
  const data = useFiles(undefined, pinnedPath);
  return <div>{JSON.stringify({
    files: data.files.map((entry) => entry.path),
    pins: data.pinOverlayPaths,
    scope: data.requestScope,
    certified: data.scopeCertified,
    task: data.pipelines[0]?.task ?? "",
  })}</div>;
}

function pipelineRow(task: string) {
  return { id: "p1", task, project: "project-a", state: "draft", stages: [], runs: [], cursor: null, hiddenAt: null };
}

test("concurrent pinned and global hooks keep their scopes through local pipeline apply and revert", async () => {
  const pinnedPath = "/archive/dom-scoped-pin.jsonl";
  let fetches = 0;
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    fetches += 1;
    const url = String(input);
    const pinned = new URL(url, "http://localhost").searchParams.has("path");
    return new Response(JSON.stringify({
      files: pinned ? [{ path: "/global" }, { path: pinnedPath }] : [{ path: "/global" }],
      pinOverlayPaths: pinned ? [pinnedPath] : [],
      pipelines: [pipelineRow("server")],
    }));
  }) as unknown as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => {
    root.render(<>
      <ScopedProbe pinnedPath={pinnedPath} />
      <ScopedProbe />
    </>);
  });
  await Bun.sleep(30);

  applyPipelineSnapshot(pipelineRow("patched") as never, false);
  await Bun.sleep(0);
  expect(fetches).toBe(2);
  expect(host.children[0]?.textContent).toBe(JSON.stringify({
    files: ["/global", pinnedPath],
    pins: [pinnedPath],
    scope: filesApiUrl(undefined, pinnedPath),
    certified: true,
    task: "patched",
  }));
  expect(host.children[1]?.textContent).toBe(JSON.stringify({
    files: ["/global"],
    pins: [],
    scope: filesApiUrl(),
    certified: true,
    task: "patched",
  }));

  revertPipelineSnapshot("p1");
  await Bun.sleep(0);
  expect(fetches).toBe(2);
  expect(host.children[0]?.textContent).toContain('"task":"server"');
  expect(host.children[0]?.textContent).toContain(pinnedPath);
  expect(host.children[1]?.textContent).toBe(JSON.stringify({
    files: ["/global"],
    pins: [],
    scope: filesApiUrl(),
    certified: true,
    task: "server",
  }));

  flushSync(() => { root.unmount(); });
  host.remove();
});

/* #1432: a scope with no representation yet paints the last known GLOBAL rows,
   marked uncertified, instead of an empty placeholder — and never the rows only
   another pin admitted. */
test("hook initialization paints the last known global rows for an unfetched scope, never another pin's rows", async () => {
  const pinA = "/archive/pin-a.jsonl";
  const pinB = "/archive/pin-b.jsonl";
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    calls += 1;
    const url = String(input);
    if (calls > 1) await gate;
    const pinnedPath = new URL(url, "http://localhost").searchParams.get("path");
    return new Response(JSON.stringify({
      files: pinnedPath ? [{ path: "/global" }, { path: pinnedPath }] : [{ path: "/global" }],
      pinOverlayPaths: pinnedPath ? [pinnedPath] : [],
    }));
  }) as unknown as typeof fetch;

  const warmHost = document.createElement("div");
  document.body.append(warmHost);
  const warmRoot = createRoot(warmHost);
  flushSync(() => { warmRoot.render(<ScopedProbe pinnedPath={pinA} />); });
  await Bun.sleep(20);
  expect(warmHost.textContent).toContain(pinA);
  flushSync(() => { warmRoot.unmount(); });
  warmHost.remove();

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => {
    root.render(<>
      <ScopedProbe />
      <ScopedProbe pinnedPath={pinB} />
      <ScopedProbe pinnedPath={pinA} />
    </>);
  });

  expect(host.children[0]?.textContent).toContain('"files":["/global"]');
  expect(host.children[0]?.textContent).toContain('"certified":false');
  expect(host.children[1]?.textContent).toContain('"files":["/global"]');
  expect(host.children[1]?.textContent).toContain('"certified":false');
  expect(host.children[2]?.textContent).toContain(pinA);
  expect(host.children[2]?.textContent).toContain('"certified":true');
  expect(host.children[0]?.textContent).not.toContain(pinA);
  expect(host.children[1]?.textContent).not.toContain(pinA);

  release();
  await Bun.sleep(30);
  flushSync(() => { root.unmount(); });
  host.remove();
});

test("an already-mounted hook drops pin-only rows in the render that changes scope", async () => {
  const pinA = "/archive/switch-pin-a.jsonl";
  const pinB = "/archive/switch-pin-b.jsonl";
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    calls += 1;
    const url = String(input);
    if (calls > 1) await gate;
    const pinnedPath = new URL(url, "http://localhost").searchParams.get("path");
    return new Response(JSON.stringify({
      files: pinnedPath ? [{ path: "/global" }, { path: pinnedPath }] : [{ path: "/global" }],
      pinOverlayPaths: pinnedPath ? [pinnedPath] : [],
    }));
  }) as unknown as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => { root.render(<ScopedProbe pinnedPath={pinA} />); });
  await Bun.sleep(20);
  expect(host.textContent).toContain(pinA);

  flushSync(() => { root.render(<ScopedProbe pinnedPath={pinB} />); });
  expect(host.textContent).toContain('"files":["/global"]');
  expect(host.textContent).toContain('"certified":false');
  expect(host.textContent).not.toContain(pinA);

  flushSync(() => { root.render(<ScopedProbe />); });
  expect(host.textContent).toContain('"files":["/global"]');
  expect(host.textContent).toContain('"certified":false');
  expect(host.textContent).not.toContain(pinA);

  release();
  await Bun.sleep(30);
  flushSync(() => { root.unmount(); });
  host.remove();
});

test("a failed cold hydration keeps creation guarded and retries until a snapshot succeeds", async () => {
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls += 1;
    if (calls === 1) throw new Error("cold files transport failed");
    return new Response(JSON.stringify({ files: [{ path: "/sessions/recovered.jsonl" }] }));
  }) as unknown as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => { root.render(<Probe />); });
  await Bun.sleep(20);
  expect(host.firstElementChild?.getAttribute("data-loaded")).toBe("false");
  expect(host.textContent).toBe("empty");

  await Bun.sleep(1_100);
  expect(calls).toBe(2);
  expect(host.firstElementChild?.getAttribute("data-loaded")).toBe("true");
  expect(host.textContent).toBe("/sessions/recovered.jsonl");
  flushSync(() => { root.unmount(); });
  host.remove();
});

test("a live-mode remount paints A from cache and reaches B through one background revalidation", async () => {
  let calls = 0;
  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  globalThis.fetch = mock(async () => {
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify({ files: [{ path: "/sessions/project-a.jsonl" }] }));
    await gateB;
    return new Response(JSON.stringify({ files: [{ path: "/sessions/project-b.jsonl" }] }));
  }) as unknown as typeof fetch;

  const firstHost = document.createElement("div");
  document.body.append(firstHost);
  const firstRoot = createRoot(firstHost);
  flushSync(() => { firstRoot.render(<Probe />); });
  await Bun.sleep(20);
  expect(firstHost.textContent).toBe("/sessions/project-a.jsonl");
  flushSync(() => { firstRoot.unmount(); });
  firstHost.remove();

  const secondHost = document.createElement("div");
  document.body.append(secondHost);
  const secondRoot = createRoot(secondHost);
  flushSync(() => { secondRoot.render(<Probe />); });
  expect(secondHost.textContent).toBe("/sessions/project-a.jsonl");
  await Bun.sleep(20);
  expect(calls).toBe(2);

  releaseB();
  await Bun.sleep(20);
  expect(secondHost.textContent).toBe("/sessions/project-b.jsonl");
  expect(calls).toBe(2);
  flushSync(() => { secondRoot.unmount(); });
  secondHost.remove();
});

test("a failed live revision hydration retries without another revision event", async () => {
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls += 1;
    if (calls === 2) throw new Error("transient files failure");
    const path = calls === 1 ? "/sessions/old.jsonl" : "/sessions/new.jsonl";
    return new Response(JSON.stringify({ files: [{ path }] }), {
      headers: { ETag: `"${calls}"` },
    });
  }) as unknown as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => { root.render(<Probe />); });
  await Bun.sleep(20);
  expect(host.textContent).toBe("/sessions/old.jsonl");

  revisionListener?.(7);
  await Bun.sleep(450);
  expect(calls).toBe(2);

  await Bun.sleep(1_100);
  expect(calls).toBe(3);
  expect(host.textContent).toBe("/sessions/new.jsonl");
  flushSync(() => { root.unmount(); });
  host.remove();
});

test("a delayed ordinary refresh cannot overwrite a newer revision hydration", async () => {
  let calls = 0;
  let resolveLate!: (response: Response) => void;
  globalThis.fetch = mock(async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ files: [{ path: "/sessions/initial.jsonl" }] }));
    }
    if (calls === 2) {
      return new Promise<Response>((resolve) => { resolveLate = resolve; });
    }
    return new Response(JSON.stringify({ files: [{ path: "/sessions/fresh-revision.jsonl" }] }));
  }) as unknown as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => { root.render(<Probe />); });
  await Bun.sleep(20);
  expect(host.textContent).toBe("/sessions/initial.jsonl");

  window.dispatchEvent(new dom.Event(FLOWS_CHANGED_EVENT) as unknown as Event);
  await Bun.sleep(10);
  expect(calls).toBe(2);
  revisionListener?.(8);
  await Bun.sleep(450);

  resolveLate(new Response(JSON.stringify({ files: [{ path: "/sessions/stale-late.jsonl" }] })));
  await Bun.sleep(30);
  expect(calls).toBe(3);
  expect(host.textContent).toBe("/sessions/fresh-revision.jsonl");
  flushSync(() => { root.unmount(); });
  host.remove();
});

/** Costs a millisecond, so a render of many rows is long enough to be interrupted. */
function spendOneMillisecond() {
  const until = performance.now() + 1;
  while (performance.now() < until) { /* busy */ }
}

function Row({ path }: { path: string }) {
  spendOneMillisecond();
  return <i>{path}</i>;
}

function StreamedProbe({ tick }: { tick: number }) {
  const data = useFiles();
  return (
    <div data-tick={tick}>
      <b>{data.files.map((file) => file.path).join("|")}</b>
      {Array.from({ length: 60 }, (_, index) => <Row key={`r${index}`} path={data.files[0]?.path ?? ""} />)}
    </div>
  );
}

test("a catalog update commits while a stream of urgent renders keeps interrupting it", async () => {
  let generation = 0;
  globalThis.fetch = mock(async () => new Response(JSON.stringify({
    files: [{ path: `/sessions/generation-${generation}.jsonl` }],
  }))) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let tick = 0;
  const render = () => { root.render(<StreamedProbe tick={tick} />); };
  flushSync(render);
  for (let waited = 0; waited < 2_000 && host.querySelector("b")?.textContent !== "/sessions/generation-0.jsonl"; waited += 20) {
    await Bun.sleep(20);
  }
  expect(host.querySelector("b")?.textContent).toBe("/sessions/generation-0.jsonl");
  /* Each tick is an urgent render landing inside the 60 ms transition render. */
  const stream = setInterval(() => {
    tick += 1;
    flushSync(render);
  }, 5);
  try {
    generation = 1;
    const sentAt = performance.now();
    window.dispatchEvent(new dom.Event(FLOWS_CHANGED_EVENT) as unknown as Event);
    let landedAfter = Number.POSITIVE_INFINITY;
    while (performance.now() - sentAt < 3_000) {
      await Bun.sleep(10);
      if (host.querySelector("b")?.textContent === "/sessions/generation-1.jsonl") {
        landedAfter = performance.now() - sentAt;
        break;
      }
    }
    expect(landedAfter).toBeLessThan(1_000);
  } finally {
    clearInterval(stream);
    flushSync(() => { root.unmount(); });
    host.remove();
  }
});


test("an urgent spawned row survives a starved background deadline", async () => {
  let generation = 0;
  globalThis.fetch = mock(async () => new Response(JSON.stringify({
    files: [{ path: `/sessions/generation-${generation}.jsonl` }],
  }))) as unknown as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let tick = 0;
  const render = () => root.render(<StreamedProbe tick={tick} />);
  let stream: ReturnType<typeof setInterval> | undefined;
  try {
    flushSync(render);
    for (let waited = 0; waited < 2_000 && host.querySelector("b")?.textContent !== "/sessions/generation-0.jsonl"; waited += 20) {
      await Bun.sleep(20);
    }
    expect(host.querySelector("b")?.textContent).toBe("/sessions/generation-0.jsonl");
    stream = setInterval(() => { tick += 1; flushSync(render); }, 5);
    generation = 1;
    window.dispatchEvent(new dom.Event(FLOWS_CHANGED_EVENT) as unknown as Event);
    await Bun.sleep(60);
    applySpawnedConversationSnapshot({ path: "/sessions/spawned.jsonl" } as FileEntry);
    await Bun.sleep(20);
    expect(host.querySelector("b")?.textContent).toContain("/sessions/spawned.jsonl");
    const until = performance.now() + 1_200;
    while (performance.now() < until) {
      await Bun.sleep(20);
      expect(host.querySelector("b")?.textContent).toContain("/sessions/spawned.jsonl");
    }
  } finally {
    clearInterval(stream);
    flushSync(() => root.unmount());
    host.remove();
  }
});

test("a settled card becomes idle on its own timer without another catalog read or bus frame", async () => {
  const { emptyStore } = await import("@/components/runtime/runtimeModel");
  const id = "quiet-conversation", path = "/fixture/quiet.jsonl";
  const clock = Date.now, nativeTimer = globalThis.setTimeout;
  let now = 2_000_000_000_000;
  Date.now = () => now;
  const store = emptyStore();
  store.sessions[id] = { conversationId:id, sessionKey:{engine:"claude",sessionId:id}, artifactPath:path,
    hostKind:"claude-broker",host:"hosted",turn:"idle",provenance:"structured",revision:1,
    attentionIds:[],recentReceipts:[],activeTurnId:null,settledTurnId:"ended",capabilities:{steer:false,structuredAttention:true},
    accountId:null,parentConversationId:null,flowId:null,workflowId:null,cwd:null };
  testRuntimeBus = {getState:() => ({ store,enabled:true,structuredHostsEnabled:true,connection:"live",resyncedAt:null,lastEventAt:now }),
    subscribe:() => () => {},subscribeFilesRevision:() => () => {},start() {},stop() {},refresh:async () => true};
  const scanned: FileEntry = { path,conversationId:id,root:"claude-projects",engine:"claude",fmt:"claude",kind:"session",
    name:"quiet",title:"Quiet",project:"atlas",parent:null,mtime:now/1000,size:2,activity:"live",proc:"running",pid:null,model:null,
    pendingQuestion:null,waitingInput:null };
  let reads = 0;
  globalThis.fetch = mock(async () => { reads++; return Response.json({files:[scanned]}); }) as unknown as typeof fetch;
  let fireExpiry: (() => void) | undefined;
  const capture = (fn: () => void, ms?: number, ...args: unknown[]) => {
    const timer = nativeTimer(fn, ms, ...args);
    if (ms === 900_000) fireExpiry = () => { clearTimeout(timer); fn(); };
    return timer;
  };
  globalThis.setTimeout = Object.assign(capture,nativeTimer) as typeof setTimeout;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<TurnStatusProbe now={now/1000} />));
    await Bun.sleep(50);
    expect(container.querySelector("[data-card-state]")?.getAttribute("data-card-state")).toBe("recent");
    expect(fireExpiry).toBeDefined();
    now += 900_000;
    flushSync(() => fireExpiry!());
    await Bun.sleep(30);
    expect(container.querySelector("[data-card-state]")?.getAttribute("data-card-state")).toBe("idle");
    expect(reads).toBe(1);
  } finally { flushSync(() => root.unmount()); globalThis.setTimeout = nativeTimer; Date.now = clock; }
});

/* An opened card reads its full record while the catalog row it was opened
   from can be one revision behind (docs/design/board-cold-load-summary.md,
   "Card open"): the task or the lane changed after the summary was built. The
   server's answer is a successful read, so the surface waits for the catalog
   instead of saying the record could not be read. */
const recordRevision = (n: number) => `task-v1:rev-${n}`;
const laneRevision = (n: number) => `lane-rev-${n}`;

/** The board loads first; the records are opened from the rows it carries. */
function RecordProbe({ open }: { open: boolean }) {
  useFiles();
  return open ? <OpenRecords /> : null;
}

function OpenRecords() {
  const task = useTaskRecord("task", true);
  const lane = usePipelineFullRecord("lane", true);
  return <>
    <section data-probe="task">
      {task.read === "ready" ? <p data-details>{task.task?.details}</p> : <TaskReadNotice failed={task.read === "failed"} retry={task.retry} />}
    </section>
    <section data-probe="lane">
      {lane.read === "ready" ? <p data-spec>{lane.pipeline?.spec}</p> : <LaneReadNotice id="lane" />}
    </section>
  </>;
}

/** A board whose summary stands at `catalog` while the stored records stand at
    `stored`. `hold()` keeps every later catalog answer back until released. */
function recordServer() {
  const state = { catalog: 1, stored: 2 };
  const asked = { catalog: 0, task: 0, lane: 0 };
  let gate: Promise<void> | null = null;
  const row = { id: "task", project: "project-a", status: "assigned", text: "Task", placement: "unplaced", assignments: [],
    createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z" };
  const lane = { id: "lane", task: "Lane", project: "project-a", state: "draft", stages: [], runs: [], cursor: null, hiddenAt: null };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/files") {
      asked.catalog += 1;
      await gate;
      return Response.json({ files: [],
        tasks: [{ ...row, revision: recordRevision(state.catalog), omitted: { details: true } }],
        pipelines: [{ ...lane, boardRevision: laneRevision(state.catalog), omitted: { texts: true } }],
      }, { headers: { ETag: `"board-${state.catalog}"` } });
    }
    if (url.pathname === "/api/tasks") {
      asked.task += 1;
      return Response.json({ tasks: [{ ...row, revision: recordRevision(state.stored), details: `Details ${state.stored}` }] });
    }
    if (url.pathname === "/api/pipelines/lane") {
      asked.lane += 1;
      return Response.json({ revision: laneRevision(state.stored), pipeline: { ...lane, spec: `Spec ${state.stored}` } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return {
    state, asked,
    hold() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      return () => { gate = null; release(); };
    },
  };
}

async function until(holds: () => boolean, ms = 2000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!holds() && performance.now() < deadline) await Bun.sleep(5);
  expect(holds()).toBe(true);
}

test("a record newer than its catalog row keeps loading with no alert, asks the catalog once per read, and is drawn when the catalog carries its revision", async () => {
  const server = recordServer();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const probe = (kind: "task" | "lane") => host.querySelector(`[data-probe="${kind}"]`)!;
  try {
    flushSync(() => root.render(<RecordProbe open={false} />));
    await until(() => server.asked.catalog === 1);
    await Bun.sleep(20);
    // The answers to both reads ask the catalog to move; that answer is held back.
    const release = server.hold();
    flushSync(() => root.render(<RecordProbe open />));
    await until(() => server.asked.task === 1 && server.asked.lane === 1 && server.asked.catalog === 2);
    await Bun.sleep(30);
    expect(probe("task").querySelector("[data-task-read]")?.getAttribute("data-task-read")).toBe("loading");
    expect(probe("lane").querySelector("[data-lane-read]")?.getAttribute("data-lane-read")).toBe("loading");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("button")).toBeNull();
    // Neither read repeats while the catalog has not moved.
    expect(server.asked).toEqual({ catalog: 2, task: 1, lane: 1 });

    server.state.catalog = 2;
    release();
    await until(() => host.querySelector("[data-details]") !== null && host.querySelector("[data-spec]") !== null);
    expect(host.querySelector("[data-details]")?.textContent).toBe("Details 2");
    expect(host.querySelector("[data-spec]")?.textContent).toBe("Spec 2");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("button")).toBeNull();
    // One catalog question per overtaken read, shared by both readers of the lane; one read per revision.
    await until(() => server.asked.catalog === 3);
    await Bun.sleep(30);
    expect(server.asked).toEqual({ catalog: 3, task: 2, lane: 2 });
  } finally { flushSync(() => root.unmount()); }
});

test("a catalog that does not move within the read deadline ends the wait as a failed read, and Retry reads again and asks the catalog again", async () => {
  const server = recordServer();
  const nativeTimer = globalThis.setTimeout;
  /* The deadline of the wait, fired by hand; every other timer runs. */
  const deadlines: Array<() => void> = [];
  const capture = (fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== TASK_READ_TIMEOUT_MS) return nativeTimer(fn, ms, ...args);
    deadlines.push(fn);
    return nativeTimer(() => {}, 0);
  };
  globalThis.setTimeout = Object.assign(capture, nativeTimer) as typeof setTimeout;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const probe = (kind: "task" | "lane") => host.querySelector(`[data-probe="${kind}"]`)!;
  try {
    flushSync(() => root.render(<RecordProbe open={false} />));
    await until(() => server.asked.catalog === 1);
    await Bun.sleep(20);
    flushSync(() => root.render(<RecordProbe open />));
    // The catalog answers each question and still carries the older rows.
    await until(() => server.asked.task === 1 && server.asked.lane === 1 && server.asked.catalog === 3);
    await Bun.sleep(30);
    expect(probe("task").querySelector("[data-task-read]")?.getAttribute("data-task-read")).toBe("loading");
    expect(probe("lane").querySelector("[data-lane-read]")?.getAttribute("data-lane-read")).toBe("loading");
    expect(server.asked).toEqual({ catalog: 3, task: 1, lane: 1 });

    flushSync(() => { for (const fire of deadlines.splice(0)) fire(); });
    expect(probe("task").querySelector('[role="alert"][data-task-read="failed"] button')).not.toBeNull();
    expect(probe("lane").querySelector('[role="alert"][data-lane-read="failed"] button')).not.toBeNull();

    // Retry while the catalog is still behind: the record is read again and waits again.
    flushSync(() => (probe("task").querySelector("[data-task-read=failed] button") as unknown as HTMLElement).click());
    expect(probe("task").querySelector("[data-task-read]")?.getAttribute("data-task-read")).toBe("loading");
    await until(() => server.asked.task === 2 && server.asked.catalog === 4);
    await Bun.sleep(30);
    expect(probe("task").querySelector("[data-task-read]")?.getAttribute("data-task-read")).toBe("loading");
    expect(probe("task").querySelector('[role="alert"]')).toBeNull();
    expect(probe("lane").querySelector("[data-lane-read]")?.getAttribute("data-lane-read")).toBe("failed");

    // The catalog moves: the waiting task and the failed lane both read under their new rows.
    server.state.catalog = 2;
    flushSync(() => (probe("lane").querySelector("[data-lane-read=failed] button") as unknown as HTMLElement).click());
    await until(() => host.querySelector("[data-details]") !== null && host.querySelector("[data-spec]") !== null);
    expect(host.querySelector("[data-details]")?.textContent).toBe("Details 2");
    expect(host.querySelector("[data-spec]")?.textContent).toBe("Spec 2");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally { flushSync(() => root.unmount()); globalThis.setTimeout = nativeTimer; }
});
