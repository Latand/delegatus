import { afterAll, expect, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";

import { fixture, lane as created, submitted } from "@/lib/pipelines/engine.cloud.fixture";
import { installation } from "@/lib/pipelines/cloudTranscriptRestart.testSupport";
import { useCloudTail, type CloudTailState } from "./useCloudTail";

/* The window's own reader over HTTP to a real Viewer process, which is killed
 * under it and started again. Nothing in the page is reloaded. */

const network = globalThis.fetch;
const f = await fixture();
f.client.submit = async () => ({ taskId: "current-review-1", taskUrl: "https://example.com/cloud/current-review-1", thread: { threadId: "current-review-1", turnId: "turn-1" } });
f.client.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
await submitted(f.h);
const base = structuredClone(created());

const dom = new HappyWindow({ url: "http://localhost/" });
const kept = { window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator, localStorage: globalThis.localStorage };
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { Object.assign(globalThis, kept, { fetch: network, IS_REACT_ACT_ENVIRONMENT: undefined }); });

test("an open window goes on by itself when the Viewer is killed and started again, back to the start of the session", async () => {
  const i = installation();
  const page = { state: null as CloudTailState | null, asked: 0 };
  function Probe() {
    const tail = useCloudTail({ pipelineId: "lane", stageId: "review", attempt: 1, runtime: "claude-cloud" });
    useLayoutEffect(() => { page.state = tail; });
    return null;
  }
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  const numbers = () => page.state!.lines.map(line => /step (\d+)/.exec(line)?.[1] ?? "gap");
  const until = async (met: () => boolean) => { for (const end = Date.now() + 25_000; !met();) { if (Date.now() > end) throw new Error(`waited for too long at ${JSON.stringify([numbers().slice(-3), page.state!.late])}`); await act(() => Bun.sleep(50)); } };
  try {
    await i.viewer.start();
    globalThis.fetch = ((target: string, init?: RequestInit) => { page.asked++; globalThis.fetch = network; try { return i.viewer.fetch(target, init); } finally { globalThis.fetch = relayed; } }) as typeof fetch;
    const relayed = globalThis.fetch;
    for (let n = 1; n <= 230; n++) i.provider.says(`step ${n}`);
    globalThis.fetch = network; await i.lanes([i.lane(base, "lane", "claude-cloud", "running")]); globalThis.fetch = relayed;
    await act(async () => { root.render(<Probe />); });
    await until(() => page.state!.lines.length === 100);
    await act(() => i.viewer.kill());
    for (let n = 231; n <= 233; n++) i.provider.says(`step ${n}`);
    await act(() => i.viewer.start());
    await until(() => page.state!.lines.length === 103);
    // The way back was handed out by the process that is gone.
    for (let pages = 0; page.state!.hasMore && pages < 5; pages++) await act(async () => { await page.state!.loadOlder(); });
    expect(numbers()).toEqual(Array.from({ length: 233 }, (_, index) => String(index + 1)));
    expect([page.state!.late, page.state!.refused, page.state!.olderLate]).toEqual([null, null, null]);
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = network;
    await i.close();
  }
}, 60_000);

test("a finished Codex stage opened before it is collected reaches every step, those listed only at its end included", async () => {
  const i = installation();
  let state: CloudTailState | null = null;
  function Probe() {
    const tail = useCloudTail({ pipelineId: "lane", stageId: "review", attempt: 1, runtime: "codex-cloud" });
    useLayoutEffect(() => { state = tail; });
    return null;
  }
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  try {
    await i.viewer.start();
    const items = Array.from({ length: 400 }, (_, index) => ({ type: "agentMessage", id: `item-${index + 1}`, text: `step ${index + 1}` }));
    const turn = { id: "turn-1", status: "completed", items: items.filter((_, index) => index % 2 === 1) };
    i.provider.turns.push(turn);
    await i.lanes([i.lane(base, "lane", "codex-cloud", "running")]);
    expect((await i.read("lane")).steps).toHaveLength(200);
    turn.items = items;
    await i.lanes([i.lane(base, "lane", "codex-cloud", "finished")]);
    globalThis.fetch = ((target: string, init?: RequestInit) => { const relayed = globalThis.fetch; globalThis.fetch = network; try { return i.viewer.fetch(target, init); } finally { globalThis.fetch = relayed; } }) as typeof fetch;
    await act(async () => { root.render(<Probe />); });
    for (const end = Date.now() + 25_000; (state as CloudTailState | null)?.live !== false;) { if (Date.now() > end) throw new Error("the provider's answer did not arrive"); await act(() => Bun.sleep(50)); }
    for (let pages = 0; state!.hasMore && pages < 10; pages++) await act(async () => { await state!.loadOlder(); });
    expect(state!.lines.map(line => /step (\d+)/.exec(line)?.[1] ?? "gap")).toEqual(items.map((_, index) => String(index + 1)));
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = network;
    await i.close();
  }
}, 60_000);

test("a running stage opened again after 800 unwatched steps reaches every step in that one opening", async () => {
  const i = installation();
  let state: CloudTailState | null = null;
  function Probe() {
    const tail = useCloudTail({ pipelineId: "lane", stageId: "review", attempt: 1, runtime: "claude-cloud" });
    useLayoutEffect(() => { state = tail; });
    return null;
  }
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  const numbers = () => state!.lines.map(line => /step (\d+)/.exec(line)?.[1] ?? "gap");
  try {
    await i.viewer.start();
    for (let n = 1; n <= 100; n++) i.provider.says(`step ${n}`);
    await i.lanes([i.lane(base, "lane", "claude-cloud", "running")]);
    await i.page("lane", { first: "1" });
    for (let n = 101; n <= 900; n++) i.provider.says(`step ${n}`);
    globalThis.fetch = ((target: string, init?: RequestInit) => { const relayed = globalThis.fetch; globalThis.fetch = network; try { return i.viewer.fetch(target, init); } finally { globalThis.fetch = relayed; } }) as typeof fetch;
    await act(async () => { root.render(<Probe />); });
    for (const end = Date.now() + 25_000; !(state as CloudTailState | null)?.live;) { if (Date.now() > end) throw new Error("the provider's answer did not arrive"); await act(() => Bun.sleep(50)); }
    for (let pages = 0; state!.hasMore && pages < 10; pages++) await act(async () => { await state!.loadOlder(); });
    expect(numbers()).toEqual(Array.from({ length: 900 }, (_, index) => String(index + 1)));
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = network;
    await i.close();
  }
}, 60_000);
