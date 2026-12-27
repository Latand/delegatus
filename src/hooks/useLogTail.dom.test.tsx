import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";

import type { LogSubscriber } from "./logBus";
import type { FileEntry, LogChunk } from "@/lib/types";

const actualLogBus = await import("./logBus");
const subscribers = new Map<string, LogSubscriber>();
mock.module("@/hooks/logBus", () => ({
  subscribeLog(subscriber: LogSubscriber) {
    subscribers.set(subscriber.path, subscriber);
    return () => {
      if (subscribers.get(subscriber.path) === subscriber) subscribers.delete(subscriber.path);
    };
  },
}));

const { useLogTail } = await import("./useLogTail");
const dom = new Window({ url: "http://localhost/" });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};

beforeAll(() => {
  for (const key of Object.keys(OVERRIDES)) {
    HAS[key] = key in G;
    SAVED[key] = G[key];
    G[key] = OVERRIDES[key];
  }
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const key of Object.keys(OVERRIDES)) {
    if (HAS[key]) G[key] = SAVED[key];
    else delete G[key];
  }
  mock.module("@/hooks/logBus", () => actualLogBus);
});

let roots: Root[] = [];
afterEach(() => {
  for (const root of roots) flushSync(() => root.unmount());
  roots = [];
  subscribers.clear();
  dom.document.body.replaceChildren();
});

const entry = (path: string): FileEntry => ({
  path,
  root: "codex-sessions",
  name: path.split("/").at(-1) ?? "session.jsonl",
  project: path.includes("project-a") ? "project-a" : "project-b",
  cwd: "/repo",
  projectRoot: "/repo",
  title: path,
  engine: "codex",
  kind: "session",
  fmt: "codex",
  parent: null,
  mtime: 1,
  size: 128,
  activity: "recent",
  proc: null,
  pid: null,
  model: null,
  pendingQuestion: null,
  waitingInput: null,
});

function Probe({ file }: { file: FileEntry }) {
  const tail = useLogTail(file);
  return <output data-offset={tail.linesStart}>{tail.lines.join("|")}</output>;
}

function mount(file: FileEntry): Root {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(<Probe file={file} />));
  roots.push(root);
  return root;
}

const waitForSubscriber = async (path: string) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const subscriber = subscribers.get(path);
    if (subscriber) return subscriber;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`missing log subscriber for ${path}`);
};

const deliver = (subscriber: LogSubscriber, chunk: LogChunk) => {
  flushSync(() => subscriber.onChunk(chunk));
};

test("A to B to A restores cached tail lines before the delayed transport responds", async () => {
  const a = entry("/sessions/project-a/session.jsonl");
  const b = entry("/sessions/project-b/session.jsonl");

  const cachedA = '{"message":"cached A"}\n';
  const liveA = '{"message":"live A"}\n';
  mount(a);
  const aSubscriber = await waitForSubscriber(a.path);
  deliver(aSubscriber, { data: cachedA, offset: cachedA.length, size: cachedA.length, start: 0 });
  expect(dom.document.querySelector("output")?.textContent).toContain("cached A");

  flushSync(() => roots.pop()!.unmount());
  mount(b);
  const bSubscriber = await waitForSubscriber(b.path);
  deliver(bSubscriber, { data: '{"message":"cached B"}\n', offset: 23, size: 23, start: 0 });
  expect(dom.document.querySelector("output")?.textContent).toContain("cached B");

  flushSync(() => roots.pop()!.unmount());
  mount(a);
  const resumed = await waitForSubscriber(a.path);
  expect(dom.document.querySelector("output")?.textContent).toContain("cached A");
  /* The cached window is painted at once and then proved: the read resumes at
     the record it ends with (#1821), which the answer replays before the
     fresh one. */
  expect(resumed.getOffset()).toBe(0);
  deliver(resumed, { data: cachedA + liveA, offset: cachedA.length + liveA.length, size: cachedA.length + liveA.length, start: 0 });
  expect(dom.document.querySelector("output")?.textContent).toBe('{"message":"cached A"}|{"message":"live A"}');
});

/* #1498: a chunk that begins past where the window left off — the bounded
   catch-up jumping a stale subscriber forward — starts inside a record whose
   head was never delivered. The carried partial line and the half record it
   begins with are both dropped, so no spliced garbage line ever reaches the
   parser; a contiguous chunk still joins the partial it continues. */
test("a resumed chunk drops the carried partial and the half record it begins with; a contiguous chunk still joins its partial", async () => {
  const a = entry("/sessions/project-a/resumed.jsonl");
  mount(a);
  const subscriber = await waitForSubscriber(a.path);
  const one = '{"message":"one"}\n';
  const head = '{"mess';
  deliver(subscriber, { data: one + head, offset: one.length + head.length, size: 400, start: 0 });
  expect(dom.document.querySelector("output")?.textContent).toBe('{"message":"one"}');

  /* The server jumped ahead: this chunk starts well past the offset the
     window left off at, inside a record the client never saw the head of. */
  const jumpStart = 200;
  const half = 'age-of-a-different-record"}\n';
  const live = '{"message":"live"}\n';
  deliver(subscriber, { data: half + live, offset: jumpStart + half.length + live.length, size: 400, start: jumpStart });
  const text = dom.document.querySelector("output")?.textContent ?? "";
  expect(text).toBe('{"message":"one"}|{"message":"live"}');
  expect(text).not.toContain("different-record");

  /* A contiguous chunk (start === the offset the window left off at) keeps
     joining the partial it continues, exactly as before. */
  const from = subscriber.getOffset();
  deliver(subscriber, { data: '{"mess', offset: from + 6, size: 400, start: from });
  deliver(subscriber, { data: 'age":"two"}\n', offset: from + 6 + 12, size: 400, start: from + 6 });
  expect(dom.document.querySelector("output")?.textContent).toBe('{"message":"one"}|{"message":"live"}|{"message":"two"}');
});


test("an unchanged stream heartbeat does not render its reader again", async () => {
  const file = entry("fixtures/idle-heartbeat.jsonl");
  let renders = 0;
  function IdleReader() {
    useLayoutEffect(() => { renders += 1; });
    const tail = useLogTail(file);
    return <output data-error={tail.error ?? ""}>{tail.lines.join("|")}</output>;
  }
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  flushSync(() => root.render(<IdleReader />));
  const subscriber = await waitForSubscriber(file.path);
  flushSync(() => subscriber.onChunk({ data: "first\n", start: 0, offset: 6, size: 6 }));
  const before = renders;
  flushSync(() => subscriber.onChunk({ data: "", start: 6, offset: 6, size: 6 }));
  expect(renders).toBe(before);
  flushSync(() => subscriber.onChunk({ transportError: true }));
  expect(host.querySelector("output")?.getAttribute("data-error")).not.toBe("");
  flushSync(() => subscriber.onChunk({ data: "", start: 6, offset: 6, size: 6 }));
  expect(host.querySelector("output")?.getAttribute("data-error")).toBe("");
  flushSync(() => subscriber.onChunk({ error: "path not allowed" }));
  expect(host.querySelector("output")?.getAttribute("data-error")).toBe("path not allowed");
  flushSync(() => subscriber.onChunk({ data: "", start: 6, offset: 6, size: 6 }));
  expect(host.querySelector("output")?.getAttribute("data-error")).toBe("");
  expect(host.querySelector("output")?.textContent).toBe("first");
});

test("a catalog catch-up during idle heartbeats still rejects a later truncated transcript before paint", async () => {
  const path = "fixtures/idle-catalog-catch-up.jsonl";
  const data = '{"message":"one"}\n{"message":"two"}\n';
  const size = data.length;
  const at = (catalogSize: number): FileEntry => ({ ...entry(path), size: catalogSize });
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(<Probe file={at(1)} />));
  const subscriber = await waitForSubscriber(path);
  deliver(subscriber, { data, start: 0, offset: size, size });
  expect(host.querySelector("output")?.textContent).toBe('{"message":"one"}|{"message":"two"}');

  /* The catalog catches up while the transcript is idle: only heartbeats arrive. */
  flushSync(() => root.render(<Probe file={at(size)} />));
  deliver(subscriber, { data: "", start: size, offset: size, size });
  flushSync(() => root.unmount());
  host.remove();

  mount(at(size - 1));
  expect(dom.document.querySelector("output")?.textContent).toBe("");
});

test("a pane that mounts while another pane on the same transcript gets its first rows shows them too", async () => {
  const file = entry("/project-a/moving-pane.jsonl");
  const chunk = { data: "first\nsecond\n", start: 0, offset: 13, size: 13 } as LogChunk;
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  function Moved() {
    /* The pane has rendered with nothing kept, and its own effects have not run. */
    useLayoutEffect(() => { leaving.onChunk(chunk); }, []);
    return <Probe file={file} />;
  }
  flushSync(() => root.render(<Probe key="leaving" file={file} />));
  const leaving = await waitForSubscriber(file.path);
  flushSync(() => root.render(<Moved key="arriving" />));
  const arriving = await waitForSubscriber(file.path);
  expect(arriving).not.toBe(leaving);
  deliver(arriving, chunk);
  expect(host.textContent).toBe("first|second");
  deliver(arriving, { data: "third\n", start: 13, offset: 19, size: 19 } as LogChunk);
  expect(host.textContent).toBe("first|second|third");
});
