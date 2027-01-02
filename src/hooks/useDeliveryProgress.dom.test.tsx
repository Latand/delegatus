import { afterAll, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { DeliveryProgressStore, setDeliveryProgressStoreForTests } from "@/lib/runtime/deliveryProgress";
import { GET } from "@/app/api/runtime/delivery-progress/route";
import { resetDeliveryProgressPollerForTests, useDeliveryProgress } from "./useDeliveryProgress";

const dom = new Window({ url: "http://localhost/" });
installActEnv();
const saved = { window: globalThis.window, document: globalThis.document };
Object.assign(globalThis, { window: dom, document: dom.document });
afterAll(async () => {
  Object.assign(globalThis, saved);
  await dom.happyDOM.abort();
});

test("65 subscriptions across consumers read every stall and retain other batches after unsubscribe or a failed read", async () => {
  const ids = Array.from({ length: 65 }, (_, n) => `poll-operation-${n}`);
  const store = new DeliveryProgressStore(null);
  ids.forEach((id, n) => {
    store.note(id, `conversation_poll_${n < 64 ? "a" : "b"}`, { waitReason: "checking", detail: "reading the host state" });
    store.stalled(id);
  });
  setDeliveryProgressStoreForTests(store);
  const batches: string[][] = [];
  let refuseFirstBatch = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input), "http://localhost");
    const batch = url.searchParams.getAll("operationId");
    batches.push(batch);
    if (refuseFirstBatch && batch.includes(ids[0]!)) return new Response(null, { status: 503 });
    return GET(new Request(url));
  }) as typeof fetch;
  function Reading({ operations, name }: { operations: string[]; name: string }) {
    const reading = useDeliveryProgress(operations, true);
    return <output data-reader={name}>{operations.map(id => reading.records.get(id)?.stalledSince ? id : "missing").join(",")}</output>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<><Reading name="receipts" operations={ids.slice(0, 64)} /><Reading name="message" operations={ids.slice(64)} /></>);
      await Bun.sleep(100);
    });
    expect(new Set(batches.flat()).size).toBe(65);
    expect(batches.every(batch => batch.length <= 64)).toBe(true);
    expect(container.querySelector('[data-reader="message"]')?.textContent).toBe(ids[64]!);
    expect(container.querySelector('[data-reader="receipts"]')?.textContent).not.toContain("missing");
    refuseFirstBatch = true;
    await act(async () => { await Bun.sleep(3_100); });
    expect(container.querySelector('[data-reader="receipts"]')?.textContent).not.toContain("missing");
    expect(container.querySelector('[data-reader="message"]')?.textContent).toBe(ids[64]!);
    await act(async () => { root.render(<Reading name="message" operations={ids.slice(64)} />); await Bun.sleep(100); });
    expect(container.textContent).toBe(ids[64]!);
    await act(async () => root.render(null));
    globalThis.fetch = Object.assign(async () => new Response(null, { status: 503 }), { preconnect() {} });
    await act(async () => { root.render(<Reading name="message" operations={ids.slice(64)} />); await Bun.sleep(25); });
    expect(container.textContent).toBe(ids[64]!);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    setDeliveryProgressStoreForTests(null);
    store.close();
    container.remove();
  }
}, 10_000);

test("an answered batch publishes its stall while another batch stays pending through poll aborts", async () => {
  const ids = Array.from({ length: 65 }, (_, n) => `pending-poll-operation-${n}`);
  const store = new DeliveryProgressStore(null);
  for (const id of ids) {
    store.note(id, "conversation_pending_poll", { waitReason: "checking", detail: "reading the host state" });
    store.stalled(id);
  }
  setDeliveryProgressStoreForTests(store);
  resetDeliveryProgressPollerForTests(new Map(ids.slice(0, 64).map(id => [id, store.get(id)!])));
  let abortedBatches = 0;
  let answeredBatches = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    if (url.searchParams.getAll("operationId").includes(ids[0]!)) {
      return new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener("abort", () => {
          abortedBatches++;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    answeredBatches++;
    return GET(new Request(url));
  }) as typeof fetch;
  function Reading({ operations, name }: { operations: string[]; name: string }) {
    const reading = useDeliveryProgress(operations, true);
    return <output data-reader={name}>{operations.map(id => reading.records.get(id)?.stalledSince ? id : "missing").join(",")}</output>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<><Reading key="receipts" name="receipts" operations={ids.slice(0, 64)} /><Reading key="message" name="message" operations={ids.slice(64)} /></>);
      await Bun.sleep(100);
    });
    expect(answeredBatches).toBeGreaterThan(0);
    expect(container.querySelector('[data-reader="message"]')?.textContent).toBe(ids[64]!);
    expect(container.querySelector('[data-reader="receipts"]')?.textContent).not.toContain("missing");
    await act(async () => { await Bun.sleep(3_100); });
    expect(abortedBatches).toBeGreaterThan(0);
    expect(answeredBatches).toBeGreaterThan(1);
    expect(container.querySelector('[data-reader="message"]')?.textContent).toBe(ids[64]!);
    expect(container.querySelector('[data-reader="receipts"]')?.textContent).not.toContain("missing");
    await act(async () => { root.render(<Reading key="message" name="message" operations={ids.slice(64)} />); });
    expect(container.textContent).toBe(ids[64]!);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    resetDeliveryProgressPollerForTests();
    setDeliveryProgressStoreForTests(null);
    store.close();
    container.remove();
  }
}, 10_000);

test("an answered batch only commits the consumers of its operation ids, including a missing record", async () => {
  const ids = Array.from({ length: 65 }, (_, i) => "isolated-poll-" + i);
  const finish = new Map<string, (response: Response) => void>();
  const commits = [0, 0];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const batch = new URL(String(input), "http://localhost").searchParams.getAll("operationId");
    return new Promise<Response>((resolve, reject) => {
      finish.set(batch[0]!, resolve);
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once:true });
    });
  }) as typeof fetch;
  function Reader({ index }: { index: number }) {
    const reading = useDeliveryProgress(index ? ids.slice(64) : ids.slice(0,64), true);
    useLayoutEffect(() => { commits[index] = (commits[index] ?? 0) + 1; });
    return <output data-batch={index}>{reading.readAt}</output>;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<><Reader index={0}/><Reader index={1}/></>); });
    expect(finish.has(ids[64]!)).toBe(true);
    const mounted = [...commits];
    await act(async () => { finish.get(ids[64]!)!(Response.json({ records: [] })); });
    expect(Number(host.querySelector('[data-batch="1"]')!.textContent)).toBeGreaterThan(0);
    expect(commits[0]).toBe(mounted[0]);
    expect(commits[1]).toBeGreaterThan(mounted[1]!);
    const afterSecond = commits[1];
    await act(async () => { finish.get(ids[0]!)!(Response.json({ records: [] })); });
    expect(Number(host.querySelector('[data-batch="0"]')!.textContent)).toBeGreaterThan(0);
    expect(commits[1]).toBe(afterSecond);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    resetDeliveryProgressPollerForTests();
    host.remove();
  }
});

test("a slow poll can close an accepted send and trigger one recipient check across multiple ticks", async () => {
  const { DELIVERY_PROGRESS_POLL_MS, useOperatorMessage } = await import("./useDeliveryProgress");
  const originalInterval = globalThis.setInterval;
  const originalFetch = globalThis.fetch;
  let tick: (() => void) | undefined;
  const requests: Array<{ poll: boolean; finish: (value: Response) => void }> = [];
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    if (ms !== DELIVERY_PROGRESS_POLL_MS) return originalInterval(callback, ms);
    tick = callback;
    return originalInterval(callback, 100_000);
  }) as typeof setInterval;
  globalThis.fetch = ((input: RequestInfo | URL) => new Promise<Response>(finish => {
    const url = new URL(String(input), "http://localhost");
    requests.push({ poll: url.searchParams.get("poll") === "1", finish });
  })) as typeof fetch;
  const container = document.createElement("div");
  const root = createRoot(container);
  const ref = { conversationId: "conversation_slow", submissionId: "slow" };
  function Reading() {
    const { delivery } = useOperatorMessage(ref.conversationId, ref.submissionId, "one");
    return <output>{delivery.state}</output>;
  }
  const answer = (index: number, value: object) => act(async () => requests[index]!.finish(
    Response.json({ operatorMessages: [{ ...ref, ...value }] })));
  try {
    await act(async () => root.render(<Reading />));
    await answer(0, { state: "accepted" });
    expect(container.textContent).toBe("accepted");
    tick!();
    tick!();
    expect(requests.map(r => r.poll)).toEqual([false, true]);
    await answer(1, { state: "unknown" });
    expect(requests.map(r => r.poll)).toEqual([false, true, false]);
    await answer(2, { state: "confirmed", proof: "claude-echo" });
    tick!();
    expect(container.textContent).toBe("confirmed");
    expect(requests).toHaveLength(3);
  } finally {
    globalThis.setInterval = originalInterval;
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});

test("late answers cannot overwrite a newer check or move to another conversation with the same key", async () => {
  const { useOperatorMessage } = await import("./useDeliveryProgress");
  const pending: Array<(value: Response) => void> = [];
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(() => new Promise<Response>(resolve => pending.push(resolve)), { preconnect() {} });
  const container = document.createElement("div");
  const root = createRoot(container);
  function Reading({ conversation }: { conversation: string }) {
    const { delivery, check } = useOperatorMessage(conversation, "same", "one");
    return <button onClick={check}>{delivery.state}</button>;
  }
  const answer = (index: number, conversationId: string, value: object) => act(async () => pending[index]!(
    Response.json({ operatorMessages: [{ conversationId, submissionId: "same", ...value }] })));
  try {
    await act(async () => root.render(<Reading conversation="conversation_one" />));
    await act(async () => container.querySelector("button")!.click());
    await answer(1, "conversation_one", { state: "confirmed", proof: "claude-input" });
    await answer(0, "conversation_one", { state: "lost", proof: "rejected" });
    expect(container.textContent).toBe("confirmed");
    await act(async () => root.render(<Reading conversation="conversation_two" />));
    await answer(2, "conversation_one", { state: "confirmed", proof: "claude-input" });
    expect(container.textContent).toBe("unknown");
    await act(async () => container.querySelector("button")!.click());
    await answer(3, "conversation_two", { state: "lost" });
    expect(container.textContent).toBe("unknown");
  } finally { await act(async () => root.unmount()); globalThis.fetch = original; }
});

/* A missed read cannot revoke an arrival: an empty or failed batch is read
   again at most twice, and neither it nor a batch without this message turns a
   confirmed message back to unknown. */
test("a confirmed message stays confirmed through failed, empty and unmatched reads, and an empty read is retried twice", async () => {
  const { DELIVERY_PROGRESS_POLL_MS, useOperatorMessage } = await import("./useDeliveryProgress");
  const originalInterval = globalThis.setInterval;
  const originalTimeout = globalThis.setTimeout;
  const originalFetch = globalThis.fetch;
  const retries: Array<{ ms: number; run: () => void }> = [];
  globalThis.setInterval = ((callback: () => void, ms: number) => originalInterval(callback, ms === DELIVERY_PROGRESS_POLL_MS ? 100_000 : ms)) as typeof setInterval;
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms && ms % DELIVERY_PROGRESS_POLL_MS === 0) {
      retries.push({ ms, run: callback });
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return originalTimeout(callback, ms, ...rest);
  }) as typeof setTimeout;
  const requests: Array<(value: Response) => void> = [];
  globalThis.fetch = Object.assign(() => new Promise<Response>(resolve => requests.push(resolve)), { preconnect() {} });
  const ref = { conversationId: "conversation_kept", submissionId: "kept" };
  const container = document.createElement("div");
  const root = createRoot(container);
  function Reading() {
    const { delivery, check } = useOperatorMessage(ref.conversationId, ref.submissionId, "one");
    return <button onClick={check}>{delivery.state}</button>;
  }
  const reply = (index: number, response: Response) => act(async () => requests[index]!(response));
  try {
    await act(async () => root.render(<Reading />));
    await reply(0, Response.json({ operatorMessages: [{ ...ref, state: "confirmed", proof: "claude-echo" }] }));
    expect(container.textContent).toBe("confirmed");

    await act(async () => container.querySelector("button")!.click());
    await reply(1, new Response(null, { status: 503 }));
    expect(container.textContent).toBe("confirmed");
    expect(retries.map(retry => retry.ms)).toEqual([DELIVERY_PROGRESS_POLL_MS]);
    await act(async () => retries[0]!.run());
    await reply(2, Response.json({ operatorMessages: [] }));
    expect(container.textContent).toBe("confirmed");
    expect(retries.map(retry => retry.ms)).toEqual([DELIVERY_PROGRESS_POLL_MS, 2 * DELIVERY_PROGRESS_POLL_MS]);
    await act(async () => retries[1]!.run());
    await reply(3, Response.json({ operatorMessages: [] }));
    /* Two retries, then the read stops; the arrival stands. */
    expect(requests).toHaveLength(4);
    expect(retries).toHaveLength(2);
    expect(container.textContent).toBe("confirmed");

    /* A batch that answered other messages but not this one is no retraction either. */
    await act(async () => container.querySelector("button")!.click());
    await reply(4, Response.json({ operatorMessages: [{ ...ref, submissionId: "another", state: "unknown" }] }));
    expect(retries).toHaveLength(2);
    expect(container.textContent).toBe("confirmed");
  } finally {
    globalThis.setInterval = originalInterval;
    globalThis.setTimeout = originalTimeout;
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});

test("an open unknown operation rechecks without user input until confirmed", async () => {
  const { DELIVERY_PROGRESS_POLL_MS, useOperatorMessage } = await import("./useDeliveryProgress");
  const originalInterval = globalThis.setInterval, originalFetch = globalThis.fetch;
  const start = Date.parse("2026-12-26T08:20:00Z");
  setSystemTime(start);
  let tick: () => void;
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    if (ms !== DELIVERY_PROGRESS_POLL_MS) return originalInterval(callback, ms);
    tick = callback;
    return originalInterval(callback, 100_000);
  }) as typeof setInterval;
  const ref = { conversationId: "conversation_recheck", submissionId: "old", operationId: "old-send" };
  const polls: boolean[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    polls.push(new URL(String(input), "http://localhost").searchParams.has("poll"));
    return Response.json({ operatorMessages: [{ ...ref, ...(polls.length < 3
      ? { state: "unknown" } : { state: "confirmed", proof: "delivery-progress" }) }] });
  }) as typeof fetch;
  const container = document.createElement("div");
  const root = createRoot(container);
  function Reading() {
    const { delivery } = useOperatorMessage(ref.conversationId, ref.submissionId, "one", ref.operationId);
    return <output>{delivery.state}</output>;
  }
  try {
    await act(async () => root.render(<Reading />));
    for (const ms of [29999, 30000, 60000, 90000]) {
      setSystemTime(start + ms);
      await act(async () => tick!());
      expect(container.textContent).toBe(ms < 60000 ? "unknown" : "confirmed");
    }
    expect(polls).toEqual([false, true, true]);
  } finally {
    globalThis.setInterval = originalInterval;
    globalThis.fetch = originalFetch;
    setSystemTime();
    await act(async () => root.unmount());
  }
});
