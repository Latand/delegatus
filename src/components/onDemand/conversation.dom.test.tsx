import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import * as partModule from "@/lib/client/part";
import type { FileEntry } from "@/lib/types";

/* A conversation opened while its view downloads: the transcript's loading
   shape and a field that takes the keyboard, then the real two together. */

const dom = new Window({ url: "http://127.0.0.1:8899/", width: 1280, height: 800 });
installActEnv();
const matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
Object.assign(dom, { matchMedia });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage, matchMedia,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, Event: dom.Event, CustomEvent: dom.CustomEvent,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: clearTimeout,
});
globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;

/* The page declares the part once; each case gets it anew and answers its downloads. */
const parts = { ...partModule };
let current: partModule.Part<unknown>;
mock.module("@/lib/client/part", () => ({
  ...parts,
  part: () => ({ load: () => current.load(), state: () => current.state(), subscribe: (listener: () => void) => current.subscribe(listener) }),
}));
const { LogFeed, ConversationComposer } = await import("./conversation");

const view = { LogFeed: () => <div data-real-feed="" />, ConversationComposer: () => <form><textarea aria-label="Real" /></form> };
const file = { path: "/logs/a.jsonl", name: "a.jsonl", root: "claude-projects", kind: "session", proc: "running", activity: "live", project: "atlas", title: "A", pid: 7 } as unknown as FileEntry;
let asks: { arrive: () => void; fail: (cause: unknown) => void }[] = [];
let root: Root | null = null;

async function open() {
  asks = [];
  current = parts.createPart(() => new Promise((resolve, reject) => { asks.push({ arrive: () => resolve(view), fail: reject }); }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const feed = { file, showSvc: false, lineFilter: "", onStatus() {}, paused: false, follow: true, setFollow() {} } as ComponentProps<typeof LogFeed>;
  await act(async () => { root!.render(<section><button id="elsewhere" type="button" /><LogFeed {...feed} /><ConversationComposer file={file} /></section>); });
}
const settle = (run: () => void) => act(async () => { run(); await new Promise((done) => setTimeout(done, 20)); });
const waitingFeed = () => document.querySelector("[data-skeleton='feed']");
const waitingField = () => document.querySelector<HTMLElement>("[data-late-composer] textarea");
const failures = () => [...document.querySelectorAll("[data-load-failure]")];
const focused = () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id;
/* The waiting field hands the keyboard over in a frame after the composer is drawn. */
const handedOver = async () => { for (let turn = 0; turn < 100 && focused() !== "Real"; turn += 1) await settle(() => {}); };
afterEach(async () => { await act(async () => { root?.unmount(); }); root = null; document.body.innerHTML = ""; });

test("the transcript and the composer have their places at once and arrive in one download", async () => {
  await open();
  expect(waitingFeed()).not.toBeNull();
  expect(waitingField()).not.toBeNull();
  await settle(() => asks[0]!.arrive());
  expect(asks).toHaveLength(1);
  expect(document.querySelector("[data-real-feed]")).not.toBeNull();
  expect(waitingField()).toBeNull();
});

test("the keyboard put in the waiting field goes to the composer's field", async () => {
  await open();
  waitingField()!.focus();
  await settle(() => asks[0]!.arrive());
  await handedOver();
  expect(focused()).toBe("Real");
});

test("the composer takes no keyboard from another control", async () => {
  await open();
  document.getElementById("elsewhere")!.focus();
  await settle(() => asks[0]!.arrive());
  await settle(() => {});
  expect(document.querySelector("textarea[aria-label=Real]")).not.toBeNull();
  expect(focused()).toBe("elsewhere");
});

test("a failed download is told once, and Retry brings the conversation", async () => {
  await open();
  await settle(() => asks[0]!.fail(new Error("offline")));
  expect(failures()).toHaveLength(1);
  expect(waitingField()).toBeNull();
  await settle(() => failures()[0]!.querySelector<HTMLElement>("button")!.click());
  expect(failures()).toEqual([]);
  expect(waitingFeed()).not.toBeNull();
  await settle(() => asks[1]!.arrive());
  expect(document.querySelector("[data-real-feed]")).not.toBeNull();
});

test("one transcript subscription starts with the open, pauses on failure and survives the retry's arrival", async () => {
  const { setLogFeedDependenciesForTests } = await import("../logFeedDependencies");
  const events: string[] = [];
  const { useEffect } = await import("react");
  setLogFeedDependenciesForTests({
    useLogTail(entry, paused) {
      const path = entry?.path;
      useEffect(() => {
        if (paused || !path) return;
        events.push("start " + path);
        return () => { events.push("stop " + path); };
      }, [paused, path]);
      return { lines: [], linesStart: 0, size: 0, loading: true, error: null, tickTime: null,
        paused: Boolean(paused), setPaused() {}, clear() {}, hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0 };
    },
  });
  const start = "start " + file.path, stop = "stop " + file.path;
  try {
    await open();
    expect(waitingFeed()).not.toBeNull();
    expect(events).toEqual([start]);
    await settle(() => asks[0]!.fail(new Error("offline")));
    expect(events).toEqual([start, stop]);
    await settle(() => failures()[0]!.querySelector<HTMLElement>("button")!.click());
    expect(events).toEqual([start, stop, start]);
    await settle(() => asks[1]!.arrive());
    expect(document.querySelector("[data-real-feed]")).not.toBeNull();
    expect(events).toEqual([start, stop, start]);
    await settle(() => root!.unmount());
    root = null;
    expect(events).toEqual([start, stop, start, stop]);
  } finally { setLogFeedDependenciesForTests(null); }
});
