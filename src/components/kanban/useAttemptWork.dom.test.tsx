import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { TranscriptWork } from "@/lib/board/attemptWork";
import { useAttemptWork, WORK_BATCH, WORK_REFRESH_MS, type ChartWork, type WantedWork, type WorkBatchAnswer, type WorkBatchRequest, type WorkLoader } from "./useAttemptWork";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator });

const roots: Root[] = [];
afterEach(() => { for (const root of roots.splice(0)) flushSync(() => root.unmount()); document.body.replaceChildren(); });

const evidence = (start: number): TranscriptWork => ({ windows: [[start, start + 60_000]], lastRecordAt: start + 60_000, complete: true });
const BASE = 1_800_000_000_000;
const none: string[] = [];

/** A loader that answers each identity from `answer` and records every request it received. */
function loader(answer: (identity: string, asked: number) => TranscriptWork | null, tasks: (taskId: string) => { firstStartedAtMs: number | null } | null = () => ({ firstStartedAtMs: BASE - 86_400_000 })) {
  const requests: WorkBatchRequest[] = [];
  const asks = new Map<string, number>();
  const load: WorkLoader = async request => {
    requests.push({ identities: [...request.identities], taskIds: [...request.taskIds] });
    const reply: WorkBatchAnswer = { work: {}, tasks: {} };
    for (const identity of request.identities) { asks.set(identity, (asks.get(identity) ?? 0) + 1); reply.work[identity] = answer(identity, asks.get(identity)!); }
    for (const taskId of request.taskIds) reply.tasks[taskId] = tasks(taskId);
    return reply;
  };
  return { load, requests, asked: () => requests.flatMap(request => request.identities) };
}

function mount(load: WorkLoader) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  let latest: ChartWork = { reads: new Map(), starts: new Map() };
  const Probe = ({ wanted, taskIds, nowMs }: { wanted: WantedWork[]; taskIds: string[]; nowMs: number }) => { latest = useAttemptWork(wanted, taskIds, nowMs, load); return null; };
  const render = (wanted: WantedWork[], nowMs: number, taskIds: string[] = none) => flushSync(() => root.render(<Probe wanted={wanted} taskIds={taskIds} nowMs={nowMs} />));
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  return { render, settle, reads: () => latest.reads, starts: () => latest.starts, unmount: () => { flushSync(() => root.unmount()); roots.splice(roots.indexOf(root), 1); } };
}

const identities = (count: number, settled = true) => Array.from({ length: count }, (_, index) => ({ identity: `conversation_${String(index).padStart(3, "0")}`, settled }));

test("the attempts due in one step make one request, and forty make two (32 and 8), one after the other", async () => {
  const eight = loader(() => evidence(BASE));
  const small = mount(eight.load);
  small.render(identities(8), BASE);
  await small.settle();
  expect(eight.requests).toHaveLength(1);
  expect(eight.requests[0]!.identities).toHaveLength(8);
  expect(small.reads().size).toBe(8);

  const forty = loader(() => evidence(BASE));
  const large = mount(forty.load);
  large.render(identities(40), BASE);
  await large.settle();
  expect(forty.requests.map(request => request.identities.length)).toEqual([WORK_BATCH, 8]);
  expect(new Set(forty.asked()).size).toBe(40);
  expect(large.reads().size).toBe(40);
});

test("task ids ride the same requests, in batches of 32, and their starts are exposed by task id", async () => {
  const ids = Array.from({ length: 33 }, (_, index) => `task-${index}`);
  const calls = loader(() => evidence(BASE), taskId => ({ firstStartedAtMs: BASE - Number(taskId.slice(5)) * 1000 }));
  const view = mount(calls.load);
  view.render(identities(3), BASE, ids);
  await view.settle();
  expect(calls.requests.map(request => [request.identities.length, request.taskIds.length])).toEqual([[3, 32], [0, 1]]);
  expect(view.starts().get("task-0")).toBe(BASE);
  expect(view.starts().get("task-32")).toBe(BASE - 32_000);
  // A start is durable: a task whose number is known is never asked again, at any later step.
  view.render(identities(3), BASE + 3 * WORK_REFRESH_MS, ids);
  await view.settle();
  expect(calls.requests).toHaveLength(2);
});

test("a task start unknown or refused: a refused task is asked once, one with no recorded start at each step, and a known start is never lost", async () => {
  let answers: Record<string, { firstStartedAtMs: number | null } | null> = { gone: null, empty: { firstStartedAtMs: null } };
  const calls = loader(() => evidence(BASE), taskId => answers[taskId] ?? null);
  const view = mount(calls.load);
  view.render([], BASE, ["gone", "empty"]);
  await view.settle();
  expect(view.starts().get("gone")).toBeNull();
  expect(view.starts().get("empty")).toBeNull();
  answers = { gone: null, empty: { firstStartedAtMs: BASE - 5000 } };
  view.render([], BASE + WORK_REFRESH_MS, ["gone", "empty"]);
  await view.settle();
  expect(calls.requests.flatMap(request => request.taskIds)).toEqual(["empty", "gone", "empty"]);
  expect(view.starts().get("empty")).toBe(BASE - 5000);
  expect(view.starts().get("gone")).toBeNull();
  // A later answer that lost the record does not replace a number already known.
  answers = { gone: null, empty: { firstStartedAtMs: null } };
  view.render([], BASE + 2 * WORK_REFRESH_MS, ["gone", "empty"]);
  await view.settle();
  expect(view.starts().get("empty")).toBe(BASE - 5000);
});

test("a settled attempt is read once, a running one again at each 30-second step of the board clock, and ticks inside a step ask nothing", async () => {
  const calls = loader((_identity, asked) => evidence(BASE + asked));
  const view = mount(calls.load);
  const wanted = [{ identity: "settled", settled: true }, { identity: "running", settled: false }];
  view.render(wanted, BASE);
  await view.settle();
  expect(calls.asked().sort()).toEqual(["running", "settled"]);
  expect([...view.reads().keys()].sort()).toEqual(["running", "settled"]);
  view.render(wanted, BASE + 10_000);
  view.render([...wanted], BASE + WORK_REFRESH_MS - 1);
  await view.settle();
  expect(calls.asked()).toHaveLength(2);
  view.render(wanted, BASE + WORK_REFRESH_MS + 5);
  await view.settle();
  expect(calls.asked().filter(id => id === "running")).toHaveLength(2);
  expect(calls.asked().filter(id => id === "settled")).toHaveLength(1);
  // An attempt that joins the rows later is read when it appears, and the others are not asked again.
  view.render([...wanted, { identity: "joined", settled: true }], BASE + WORK_REFRESH_MS + 6);
  await view.settle();
  expect(calls.asked().filter(id => id === "joined")).toHaveLength(1);
  expect(calls.asked().filter(id => id === "settled")).toHaveLength(1);
});

test("a failed request keeps what was known, answers unknown when nothing was, and retries its identities at the next step", async () => {
  let fail = false;
  const asked: string[] = [];
  const view = mount(async request => {
    asked.push(...request.identities);
    if (fail) throw new Error("refused");
    return { work: Object.fromEntries(request.identities.map(identity => [identity, evidence(BASE)])), tasks: {} };
  });
  const wanted = [{ identity: "a", settled: false }, { identity: "b", settled: true }];
  view.render([wanted[0]!], BASE);
  await view.settle();
  const known = view.reads().get("a")!.work;
  expect(known?.complete).toBe(true);
  fail = true;
  view.render(wanted, BASE + WORK_REFRESH_MS);
  await view.settle();
  expect(view.reads().get("a")?.work).toEqual(known);
  expect(view.reads().get("b")).toEqual({ at: BASE + WORK_REFRESH_MS - (BASE % WORK_REFRESH_MS), work: null });
  fail = false;
  view.render(wanted, BASE + 2 * WORK_REFRESH_MS);
  await view.settle();
  // The settled attempt that failed is read again, now that the server answers.
  expect(view.reads().get("b")?.work?.complete).toBe(true);
  expect(asked.filter(id => id === "b")).toHaveLength(2);
});

test("an unread answer never replaces a known value, and a settled attempt that got one is asked again", async () => {
  const unread: TranscriptWork = { windows: [], lastRecordAt: null, complete: false };
  const answers: TranscriptWork[] = [evidence(BASE), unread, unread, evidence(BASE + 5_000)];
  const calls = loader(() => answers.shift() ?? null);
  const view = mount(calls.load);
  const wanted = [{ identity: "a", settled: true }, { identity: "b", settled: true }];
  // "a" gets a complete answer first, so it is never asked again; "b" gets an unread one and nothing known before it.
  view.render([wanted[0]!], BASE);
  await view.settle();
  const known = view.reads().get("a")!.work;
  expect(known?.complete).toBe(true);
  view.render(wanted, BASE + WORK_REFRESH_MS);
  await view.settle();
  expect(view.reads().get("b")?.work).toEqual(unread);
  expect(view.reads().get("a")?.work).toBe(known);
  // The next step asks "b" again though its attempt settled; the complete answer then replaces the unread one.
  view.render(wanted, BASE + 2 * WORK_REFRESH_MS);
  await view.settle();
  expect(calls.asked().filter(id => id === "b")).toHaveLength(2);
  expect(view.reads().get("b")?.work?.complete).toBe(false);
  view.render(wanted, BASE + 3 * WORK_REFRESH_MS);
  await view.settle();
  expect(view.reads().get("b")?.work?.complete).toBe(true);
  expect(calls.asked().filter(id => id === "a")).toHaveLength(1);
});

test("a running attempt's unread answer keeps its known value", async () => {
  const unread: TranscriptWork = { windows: [], lastRecordAt: null, complete: false };
  const answers: TranscriptWork[] = [evidence(BASE), unread];
  const view = mount(loader(() => answers.shift() ?? null).load);
  const wanted = [{ identity: "live", settled: false }];
  view.render(wanted, BASE);
  await view.settle();
  const known = view.reads().get("live")!.work;
  view.render(wanted, BASE + WORK_REFRESH_MS);
  await view.settle();
  expect(view.reads().get("live")?.work).toBe(known);
});

test("unmounting abandons the reads in flight", async () => {
  let release: (answer: WorkBatchAnswer) => void = () => {};
  let signal: AbortSignal | null = null;
  const view = mount((_request, abort) => { signal = abort; return new Promise(resolve => { release = resolve; }); });
  view.render([{ identity: "slow", settled: true }], BASE);
  view.unmount();
  expect(signal).not.toBeNull();
  expect((signal as unknown as AbortSignal).aborted).toBe(true);
  release({ work: { slow: evidence(BASE) }, tasks: {} });
  await new Promise(resolve => setTimeout(resolve, 5));
});
