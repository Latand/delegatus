import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

import { buildFeed } from "@/components/feed/parse";
import { setLocale } from "@/lib/i18n";
import { TRANSCRIPT_PAGE_CHARS, TRANSCRIPT_RETAINED, type CloudTranscriptStep } from "@/lib/pipelines/cloudTranscriptContract";
import type { FileEntry } from "@/lib/types";
import { gapLine, mergeNewest, useCloudTail, type CloudTailSource, type CloudTailState } from "./useCloudTail";

/* The window's reader over a scripted session: the route's answers come from
 * one list of steps, so what is read, when, and how much is all observable. */

const dom = new HappyWindow({ url: "http://localhost/" });
const kept = { window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator, localStorage: globalThis.localStorage, fetch: globalThis.fetch };
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
let hidden = false;
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
const setHidden = (value: boolean) => act(() => { hidden = value; dom.document.dispatchEvent(new dom.Event("visibilitychange")); });

const line = (id: string, words = id) => JSON.stringify({ type: "assistant", uuid: id, message: { role: "assistant", content: [{ type: "text", text: words }] } });
const step = (id: string, words?: string): CloudTranscriptStep => ({ id, kind: "step", lines: [line(id, words)] });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => step(String(from + index)));

type Read = { at: number; before: string | null; limit: number; first: boolean; signal: AbortSignal };
let session: CloudTranscriptStep[], live: boolean, reads: Read[], answer: ((read: Read) => Response | Promise<Response | null> | null) | null;
let root: Root | null = null, state: CloudTailState;
/** Looks at every state the feed is ever given, not only the one a wait ends on. */
let watch: ((tail: CloudTailState) => void) | null = null;
/** One Codex command under one id: running, or ended with its output. */
const command = (status: "inProgress" | "completed", id = "cmd"): CloudTranscriptStep => ({ id, kind: "step", ...(status === "inProgress" ? { open: true as const } : {}),
  lines: [JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "commandExecution", id, command: "sleep 9", status, ...(status === "completed" ? { aggregatedOutput: "the output", exitCode: 0 } : {}) } } })] });
const claude: CloudTailSource = { pipelineId: "lane-1", stageId: "build", attempt: 1, runtime: "claude-cloud" };
const codex: CloudTailSource = { ...claude, runtime: "codex-cloud" };

const drain = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };
const settle = () => act(drain);
/** Moves the clock in steps short enough that a read's own promises run between two timers. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 250) await act(async () => { jest.advanceTimersByTime(Math.min(250, left)); await drain(); });
}
function Probe({ source, following }: { source: CloudTailSource; following: boolean }) {
  const tail = useCloudTail(source, following);
  useLayoutEffect(() => { state = tail; watch?.(tail); });
  return null;
}
/** `following` is whether the reader is at the end of the feed. */
async function open(source: CloudTailSource, following = true) {
  root ??= createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  await act(async () => { root!.render(<Probe source={source} following={following} />); await drain(); });
  await act(async () => { jest.advanceTimersByTime(0); await drain(); });
}
const close = () => { if (root) act(() => root!.unmount()); root = null; };
const older = async () => { let added = 0; await act(async () => { added = await state.loadOlder(); }); return added; };
const words = () => buildFeed({ engine: "claude", fmt: "claude", path: "cloud", activity: "idle" } as FileEntry, state.lines, false, "").items.map(item => ("text" in item ? item.text : item.kind));

beforeEach(() => {
  jest.useFakeTimers({ now: Date.UTC(2026, 10, 1) });
  setLocale("en");
  hidden = false; session = range(1, 3); live = true; reads = []; answer = null; watch = null;
  globalThis.fetch = (async (target: string, init: RequestInit) => {
    const query = new URL(target, "http://localhost").searchParams;
    const read = { at: Date.now(), before: query.get("before"), limit: Number(query.get("limit")), first: query.get("first") === "1", signal: init.signal! };
    reads.push(read);
    const scripted = await answer?.(read);
    if (scripted) return scripted;
    const end = read.before === null ? session.length : Number(read.before), from = Math.max(0, end - read.limit);
    return Response.json({ steps: session.slice(from, end), before: from > 0 ? String(from) : null, live });
  }) as unknown as typeof fetch;
});
afterEach(() => { close(); jest.useRealTimers(); });
afterAll(async () => { await new Promise(resolve => setTimeout(resolve, 5)); Object.assign(globalThis, kept, { IS_REACT_ACT_ENVIRONMENT: undefined }); });

test.each([[claude, 5_000, 10_000, 20], [codex, 15_000, 20_000, 30]] as const)("%o: a new step is on screen within its bound, and refreshes stay small", async (source, every, bound, size) => {
  await open(source);
  expect(state.loading).toBe(false);
  expect(state.lines).toHaveLength(3);
  // The provider lists a step right after a read: the worst case for the wait.
  session = [...session, step("4", "the new one")];
  const listed = Date.now();
  while (state.lines.length < 4 && Date.now() - listed < 60_000) await pass(250);
  expect(Date.now() - listed).toBeLessThanOrEqual(bound);
  await pass(every * 4);
  const gaps = reads.slice(1).map((read, index) => read.at - reads[index]!.at);
  expect(gaps.every(gap => gap >= every)).toBe(true);
  expect(reads.map(read => read.limit)).toEqual([100, ...reads.slice(1).map(() => size)]);
});

test("a slow answer does not stretch the rhythm", async () => {
  answer = () => new Promise(resolve => setTimeout(() => resolve(null as never), 3_000));
  await open(claude);
  await pass(20_000);
  const gaps = reads.slice(1).map((read, index) => read.at - reads[index]!.at);
  expect(gaps.length).toBeGreaterThan(2);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(5_250);
});

test("closing the window ends every read, the one in flight included", async () => {
  await open(claude);
  answer = () => new Promise(() => {});
  await pass(5_000);
  expect(reads).toHaveLength(2);
  close();
  expect(reads[1]!.signal.aborted).toBe(true);
  await pass(120_000);
  expect(reads).toHaveLength(2);
});

test("a hidden page reads nothing and catches up when it is seen again", async () => {
  await open(claude);
  setHidden(true);
  await pass(120_000);
  expect(reads).toHaveLength(1);
  session = range(1, 30);
  setHidden(false);
  await pass(250);
  expect(state.lines).toHaveLength(30);
  expect(reads.slice(1).map(read => read.limit)).toEqual([20, 100]);
});

test("a window opened on a hidden page waits until it is seen", async () => {
  hidden = true;
  await open(claude);
  await pass(60_000);
  expect(reads).toHaveLength(0);
  setHidden(false); await pass(250);
  expect(reads).toHaveLength(1);
});

test("an ended stage is read once more and then left alone", async () => {
  await open(claude);
  session = [...session, step("last")]; live = false;
  await pass(120_000);
  expect(state.live).toBe(false);
  expect(words().at(-1)).toBe("last");
  expect(reads).toHaveLength(2);
  setHidden(true); setHidden(false); await pass(60_000);
  expect(reads).toHaveLength(2);
});

test("a finished stage opens with its newest 100 steps and reads back to its start", async () => {
  session = range(1, 250); live = false;
  await open(codex);
  expect(state.lines).toHaveLength(100);
  expect(state.hasMore).toBe(true);
  // A second request while one runs is not sent.
  let both: number[] = [];
  await act(async () => { both = await Promise.all([state.loadOlder(), state.loadOlder()]); });
  expect(both).toEqual([100, 0]);
  await settle();
  expect([state.linesStart, state.lines.length, state.prependGen]).toEqual([-100, 200, 1]);
  await older(); await settle();
  expect([state.linesStart, state.lines.length, state.hasMore]).toEqual([-150, 250, false]);
  expect(state.lines).toEqual(range(1, 250).flatMap(entry => entry.lines));
  expect(await older()).toBe(0);
  expect(reads).toHaveLength(3);
});

test("a page back that holds nothing to draw reads on to one that does", async () => {
  session = [...range(1, 10), ...range(11, 110).map(entry => ({ ...entry, lines: [] })), ...range(111, 210)]; live = false;
  await open(claude);
  expect(await older()).toBe(10); await settle();
});

test("steps missed beyond five pages leave one marker, in the reader's language, and none are invented", async () => {
  await open(claude);
  setHidden(true);
  session = range(1, 1_000);
  await pass(5_000); setHidden(false); await pass(250);
  expect(reads).toHaveLength(6);
  const at = state.lines.indexOf(gapLine("en"));
  expect(at).toBe(3);
  expect(state.lines.slice(0, 3)).toEqual(range(1, 3).flatMap(entry => entry.lines));
  expect(state.lines.slice(4)).toEqual(range(1_000 - 420 + 1, 1_000).flatMap(entry => entry.lines));
  act(() => setLocale("uk"));
  expect(state.lines[at]).toBe(gapLine("uk"));
  await pass(5_000);
  expect(state.lines.filter(entry => entry === gapLine("uk"))).toHaveLength(1);
});

test("a 429 is waited out for exactly as long as the provider asked", async () => {
  await open(claude);
  answer = () => Response.json({ code: "rate_limited", retryAfterMs: 42_000 }, { status: 429 });
  await pass(5_000);
  expect(reads).toHaveLength(2);
  expect(state.late).toEqual({ reason: "rate_limited", retryAt: Date.now() + 42_000 });
  expect(state.lines).toHaveLength(3);
  await pass(41_500);
  expect(reads).toHaveLength(2);
  answer = null;
  await pass(750);
  expect(reads).toHaveLength(3);
  expect(state.late).toBeNull();
});

test("other failures double the wait up to a minute, and one answer resets it", async () => {
  await open(claude);
  answer = () => Response.json({ code: "unavailable" }, { status: 503 });
  await pass(320_000);
  const gaps = reads.slice(1).map((read, index) => Math.round((read.at - reads[index]!.at) / 1_000));
  expect(gaps.slice(0, 7)).toEqual([5, 10, 20, 40, 60, 60, 60]);
  answer = null;
  await pass(60_000);
  const from = reads.length;
  await pass(11_000);
  expect(reads.length - from).toBeGreaterThanOrEqual(2);
});

test.each([["login_changed", 409], ["not_found", 404]] as const)("a %s refusal ends the reading", async (code, status) => {
  answer = () => Response.json({ code }, { status });
  await open(claude);
  await pass(120_000);
  expect(reads).toHaveLength(1);
  expect([state.refused, state.loading, typeof state.error]).toEqual([code, false, "string"]);
});

test("a member without access and a network failure are told apart", async () => {
  answer = () => Response.json({ code: "workspace_forbidden" }, { status: 403 });
  await open(claude);
  expect(state.refused).toBe("not_found");
  close();
  answer = () => Promise.reject(new Error("offline"));
  await open(claude);
  expect([state.refused, state.late?.reason]).toEqual([null, "unavailable"]);
});

test("a Codex turn that lists nothing says so until it lists a step", async () => {
  session = [{ id: "input", kind: "input", lines: [line("input")] }];
  await open(codex);
  expect(state.hasSteps).toBe(false);
  session = [...session, step("1")];
  await pass(15_250);
  expect(state.hasSteps).toBe(true);
});

test("a command that ends replaces its running form in place, however far back it is", async () => {
  session = [command("inProgress"), ...range(1, 50)];
  await open(codex);
  session = [command("completed"), ...range(1, 51)];
  await pass(15_250);
  expect(state.lines[0]).toContain('"status":"completed"');
  expect(state.lines).toHaveLength(52);
  await pass(15_000);
  expect(reads.map(read => read.limit)).toEqual([100, 81, 30]);
});

test("another attempt starts clean and drops an answer meant for the first", async () => {
  await open(claude);
  let release!: (response: Response) => void;
  answer = () => new Promise(resolve => { release = resolve; });
  await pass(5_000);
  answer = null; session = [step("other")];
  await open({ ...claude, attempt: 2 });
  release(Response.json({ steps: range(1, 9), before: null, live: true })); await settle();
  expect(words()).toEqual(["other"]);
});

test("terminal refresh reconciles a command 101 items back", async () => {
  session = [command("inProgress"), ...range(1, 99)];
  await open(codex);
  expect(state.lines).toHaveLength(100);
  session = [command("completed"), ...range(1, 100)]; live = false;
  await pass(15_250);
  const rows = state.lines.filter(line => line.includes("commandExecution"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("the output");
  const drawn = buildFeed({ engine: "codex", fmt: "codex", path: "cloud", activity: "idle" } as FileEntry, state.lines, false, "").items.filter(item => item.kind === "tool");
  expect(drawn).toMatchObject([{ command: "sleep 9", status: "ok" }]);
  expect(state.lines).toHaveLength(101);
  expect(reads.map(read => read.limit)).toEqual([100, 100, 100]);
  await pass(120_000);
  expect(reads).toHaveLength(3);
});

test("a command that ends far back is settled while the stage still runs, and one past five pages is marked once", async () => {
  session = [command("inProgress"), ...range(1, 40)];
  await open(codex);
  setHidden(true); session = [command("completed"), ...range(1, 300)]; setHidden(false);
  await pass(15_250);
  expect(state.lines[0]).toContain("the output");
  expect(state.lines).toHaveLength(301);
  close(); reads = [];
  session = [command("inProgress"), ...range(1, 40)];
  await open(codex);
  setHidden(true); session = [command("completed"), ...range(1, 700)]; setHidden(false);
  await pass(15_250);
  const marks = () => state.lines.filter(entry => entry === gapLine("en", "unsettled")).length;
  expect([marks(), state.lines.filter(entry => entry === gapLine("en", "missed")).length]).toEqual([1, 1]);
  expect(state.lines[1]).toBe(gapLine("en", "unsettled"));
  const before = reads.length;
  await pass(15_000);
  // What cannot be reached is not looked for again.
  expect([marks(), reads.slice(before).map(read => read.limit)]).toEqual([1, [30]]);
});

test("overlapping catch-up pages keep one completed seam item", async () => {
  session = range(1, 1);
  await open(codex);
  const pages: Record<string, { steps: CloudTranscriptStep[]; before: string | null }> = {
    newest: { steps: [command("completed", "3"), step("4")], before: "p2" }, p2: { steps: [step("1"), step("2"), command("inProgress", "3")], before: "p3" } };
  answer = read => Response.json({ ...pages[read.before ?? "newest"], live: false });
  await pass(15_250);
  expect(state.lines).toEqual([step("1"), step("2"), command("completed", "3"), step("4")].flatMap(entry => entry.lines));
  // The page read second may be the one that saw it end.
  close(); reads = []; answer = null; await open(codex);
  pages.newest!.steps[0] = command("inProgress", "3"); pages.p2!.steps[2] = command("completed", "3");
  answer = read => Response.json({ ...pages[read.before ?? "newest"], live: false });
  await pass(15_250);
  expect(state.lines).toEqual([step("1"), step("2"), command("completed", "3"), step("4")].flatMap(entry => entry.lines));
});

test("hide during history cancels it and prevents its continuation", async () => {
  session = [...range(1, 10), ...range(11, 110).map(entry => ({ ...entry, lines: [] })), ...range(111, 210)]; live = false;
  await open(claude, false);
  let release!: (response: Response) => void;
  answer = () => new Promise(resolve => { release = resolve; });
  let added = -1;
  await act(async () => { void state.loadOlder().then(count => { added = count; }); await drain(); });
  expect(state.loadingOlder).toBe(true);
  setHidden(true);
  expect([reads[1]!.signal.aborted, state.loadingOlder]).toEqual([true, false]);
  expect(await older()).toBe(0);
  answer = null;
  release(Response.json({ steps: [], before: "10", live: false })); await settle();
  expect([added, reads.length]).toEqual([0, 2]);
  setHidden(false);
  expect(await older()).toBe(10);
  expect(state.lines).toHaveLength(110);
});

test("finished history respects a throttle and a changed login", async () => {
  session = range(1, 250); live = false;
  await open(claude, false);
  answer = () => Response.json({ code: "rate_limited", retryAfterMs: 42_000 }, { status: 429 });
  expect(await older()).toBe(0); await settle();
  expect(reads).toHaveLength(2);
  expect(state.olderLate).toEqual({ reason: "rate_limited", retryAt: Date.now() + 42_000 });
  expect([state.late, state.hasMore, state.lines.length]).toEqual([null, true, 100]);
  await pass(41_500);
  expect(await older()).toBe(0);
  expect(reads).toHaveLength(2);
  await pass(750);
  // The wait is over, so nothing promises a time that passed.
  expect(state.olderLate).toBeNull();
  answer = () => Response.json({ code: "unavailable" }, { status: 503 });
  expect(await older()).toBe(0); await settle();
  expect(state.olderLate).toMatchObject({ reason: "unavailable" });
  // The second failure in a row waits twice the first one's time.
  await pass(20_250);
  answer = null;
  expect(await older()).toBe(100); await settle();
  // Each failure left the position where it was.
  expect(reads.slice(1).map(read => read.before)).toEqual(["150", "150", "150"]);
  answer = () => Response.json({ code: "login_changed" }, { status: 409 });
  expect(await older()).toBe(0); await settle();
  expect([state.refused, state.hasMore, state.lines.length]).toEqual(["login_changed", false, 0]);
  const told = reads.length;
  expect(await older()).toBe(0); await pass(120_000);
  expect(reads).toHaveLength(told);
});

test("a slow-down met in history rests the newest steps too, another failure there does not", async () => {
  session = range(1, 250);
  await open(claude, false);
  answer = read => read.before === null ? null : Response.json({ code: "unavailable" }, { status: 503 });
  await older();
  await pass(5_250);
  expect(reads.map(read => read.before)).toEqual([null, "150", null]);
  answer = read => read.before === null ? null : Response.json({ code: "rate_limited", retryAfterMs: 30_000 }, { status: 429 });
  await pass(5_000);
  const told = reads.length;
  await older();
  expect(state.late?.reason).toBe("rate_limited");
  await pass(29_500);
  expect(reads).toHaveLength(told + 1);
  await pass(1_000);
  expect(reads).toHaveLength(told + 2);
  expect(state.late).toBeNull();
});

test("a position the Viewer no longer knows says so and leaves the rest readable", async () => {
  session = range(1, 250); live = false;
  await open(claude, false);
  answer = () => Response.json({ code: "position_lost" }, { status: 410 });
  expect(await older()).toBe(1); await settle();
  expect([state.lines[0], state.linesStart, state.hasMore, state.refused]).toEqual([gapLine("en", "older"), -1, false, null]);
  expect(state.lines).toHaveLength(101);
});

/* ── What an open window holds ── */

test("sustained refresh and paging stay within the retained window, and what it let go loads again", async () => {
  const { steps: most, chars } = TRANSCRIPT_RETAINED;
  await open(claude);
  // Hours of steps, a third of them silent, watched at the end.
  const upTo = (count: number) => range(1, count).map((entry, index) => index % 3 ? entry : { ...entry, lines: [] });
  for (let count = 90; count <= 2_700; count += 90) { session = upTo(count); await pass(5_000); expect(state.lines.length).toBeLessThanOrEqual(most); }
  const drawn = session.flatMap(entry => entry.lines);
  expect(state.lines).toEqual(drawn.slice(-state.lines.length));
  expect(state.lines.length).toBeGreaterThan(most / 2);
  expect(state.hasMore).toBe(true);
  // The feed's line numbers go on counting what is gone.
  expect(state.linesStart + state.lines.length).toBe(drawn.length);

  // Back to the start: the way is whole, and the newest go instead.
  live = false; await pass(5_000); await open(claude, false);
  const seen = new Set(state.lines);
  while (state.hasMore) { await older(); await settle(); for (const entry of state.lines) seen.add(entry); expect(state.lines.length).toBeLessThanOrEqual(most + 1); }
  expect(state.lines[0]).toBe(drawn[0]!);
  expect(state.lines.at(-1)).toBe(gapLine("en", "newer"));
  expect(seen.size - 1).toBe(drawn.length);
  // A reader who is far back is left alone, and the end is read afresh on return.
  const before = reads.length; await pass(60_000);
  expect(reads).toHaveLength(before);
  await open(claude, true); await pass(250);
  expect(reads.slice(before).map(read => [read.before, read.limit])).toEqual([[null, 100]]);
  expect(state.lines).toEqual(session.slice(-100).flatMap(entry => entry.lines));
  expect(state.linesStart + state.lines.length).toBeLessThanOrEqual(drawn.length + 1);
  await pass(60_000);
  expect(reads).toHaveLength(before + 1);

  // Large steps are counted by what they hold.
  close(); live = true; session = [];
  await open(claude);
  const heavy = (id: number) => step(String(id), "x".repeat(chars / 40));
  for (let count = 10; count <= 120; count += 10) { session = Array.from({ length: count }, (_, index) => heavy(index + 1)); await pass(5_000); }
  expect(state.lines.reduce((total, entry) => total + entry.length, 0)).toBeLessThanOrEqual(chars);
  expect(state.lines.length).toBeGreaterThan(20);
  expect(state.lines.at(-1)).toBe(session.at(-1)!.lines[0]!);
}, 60_000);

test("a reader far back in a full window keeps what is on screen while the stage goes on", async () => {
  session = range(1, 1_400);
  await open(claude, false);
  while (state.lines.length < 1_000) { await older(); await settle(); }
  const first = state.lines[0];
  session = range(1, 1_410);
  await pass(5_250);
  expect(state.lines[0]).toBe(first!);
  expect(state.lines).toHaveLength(TRANSCRIPT_RETAINED.steps + 1);
  expect(state.lines.at(-1)).toBe(gapLine("en", "newer"));
  await open(claude, true); await pass(250);
  expect(state.lines.at(-1)).toBe(session.at(-1)!.lines[0]!);
  session = range(1, 1_411); await pass(5_250);
  expect(state.lines.at(-1)).toBe(session.at(-1)!.lines[0]!);
});

/** The steps on screen by number, without the markers. */
const numbers = (lines = state.lines) => lines.flatMap(entry => { const id = (JSON.parse(entry) as { uuid?: string }).uuid; return id === undefined ? [] : [Number(id)]; });
const chars = (lines = state.lines) => lines.reduce((total, entry) => total + entry.length, 0);
const unbroken = (ids: number[]) => ids.every((id, index) => !index || id === ids[index - 1]! + 1);
const pending = () => { let release!: (response: Response) => void; const held = new Promise<Response>(resolve => { release = resolve; }); return { held, release }; };

test.each([true, false])("detached return backs off after 503 (stage running: %p)", async running => {
  session = range(1, 1_400);
  await open(claude, false);
  while (state.lines.length < 1_000) { await older(); await settle(); }
  session = range(1, 1_410);
  await pass(5_250);
  expect(state.lines.at(-1)).toBe(gapLine("en", "newer"));
  live = running;
  answer = () => Response.json({ code: "unavailable" }, { status: 503 });
  const from = reads.length;
  // The return itself does not wait for the rhythm.
  await open(claude, true); await pass(250);
  expect(reads).toHaveLength(from + 1);
  const at = () => reads.slice(from).map(read => read.at - reads[from]!.at);
  await pass(9_500);
  expect(at()).toEqual([0]);
  await pass(750);
  expect(at()).toEqual([0, 10_000]);
  await pass(19_250);
  expect(at()).toHaveLength(2);
  answer = null;
  await pass(1_000);
  expect(at()).toEqual([0, 10_000, 30_000]);
  expect([state.late, state.lines.at(-1)]).toEqual([null, session.at(-1)!.lines[0]!]);
});

test("oversized opening and history pages stay bounded and reload in order", async () => {
  const heavy = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => step(String(from + index), "x".repeat(100_000)));
  let most = 0, broken = 0;
  watch = tail => { most = Math.max(most, chars(tail.lines)); if (!unbroken(numbers(tail.lines))) broken++; };
  session = heavy(1, 230);
  await open(claude);
  expect(numbers().at(-1)).toBe(230);
  expect(chars()).toBeLessThanOrEqual(TRANSCRIPT_PAGE_CHARS);
  expect(state.lines.length).toBeGreaterThan(20);
  // Followed at the end, where the oldest go.
  for (let count = 240; count <= 330; count += 15) { session = heavy(1, count); await pass(5_250); expect(numbers().at(-1)).toBe(count); }
  live = false; await pass(5_250);
  // Back to the first step: one page at a time, each joined to the one after it.
  await open(claude, false);
  const met = new Set(numbers()), sizes: number[] = [];
  while (state.hasMore) {
    const first = numbers()[0]!, asked = reads.length;
    expect(await older()).toBeGreaterThan(0); await settle();
    expect(numbers()).toContain(first);
    for (const id of numbers()) met.add(id);
    sizes.push(reads.length - asked);
  }
  expect(numbers()[0]).toBe(1);
  expect(met.size).toBe(330);
  // What fits was found once; later pages are not asked for twice.
  expect(sizes.slice(1).every(size => size === 1)).toBe(true);
  await open(claude, true); await pass(250);
  expect(numbers().at(-1)).toBe(330);
  expect(most).toBeLessThanOrEqual(TRANSCRIPT_RETAINED.chars);
  expect(broken).toBe(0);
});

test("one step heavier than a page is named in its place, and the steps around it load", async () => {
  let most = 0;
  watch = tail => { most = Math.max(most, chars(tail.lines)); };
  const huge = { ...command("inProgress", "2"), lines: ["x".repeat(TRANSCRIPT_RETAINED.chars + 1)] };
  session = [step("1"), huge, ...range(3, 120)];
  await open(codex, false);
  expect(await older()).toBeGreaterThan(0); await settle();
  expect([state.lines[0], state.lines[1], state.lines[2]]).toEqual([step("1").lines[0]!, gapLine("en", "large"), step("3").lines[0]!]);
  act(() => setLocale("uk"));
  expect(state.lines[1]).toBe(gapLine("uk", "large"));
  // It ends, and nothing looks for its end any longer.
  session = [step("1"), { ...huge, open: undefined }, ...range(3, 120)];
  await pass(15_250);
  const asked = reads.length;
  await pass(15_000);
  expect(reads.slice(asked).map(read => read.limit)).toEqual([30]);
  expect(state.lines).toHaveLength(120);
  expect(most).toBeLessThanOrEqual(TRANSCRIPT_RETAINED.chars);
});

test.each(["answers", "says its position is lost"])("history crossing a live front trim cannot skip the trimmed interval: the late read %s", async kind => {
  session = range(1, 1_400);
  await open(claude, false);
  while (state.lines.length < 1_000) { await older(); await settle(); }
  expect([numbers()[0], numbers().at(-1)]).toEqual([401, 1_400]);
  const late = pending();
  answer = read => read.before === "400" ? late.held : null;
  let added = -1;
  await act(async () => { void state.loadOlder().then(count => { added = count; }); await drain(); });
  expect(state.loadingOlder).toBe(true);
  // The reader goes back to the end, and the window lets its oldest steps go under the pending read.
  await open(claude, true);
  session = range(1, 1_420);
  await pass(5_250);
  expect(numbers().at(-1)).toBe(1_420);
  const trimmed = numbers()[0]!;
  expect(trimmed).toBeGreaterThan(401);
  late.release(kind === "answers" ? Response.json({ steps: range(301, 400), before: "300", live: true }) : Response.json({ code: "position_lost" }, { status: 410 }));
  await settle();
  expect([added, state.loadingOlder, state.hasMore, numbers()[0]]).toEqual([0, false, true, trimmed]);
  expect(unbroken(numbers())).toBe(true);
  answer = null;
  await open(claude, false);
  const met = new Set(numbers());
  while (state.hasMore) { expect(await older()).toBeGreaterThan(0); await settle(); expect(unbroken(numbers())).toBe(true); for (const id of numbers()) met.add(id); }
  expect(numbers()[0]).toBe(1);
  expect(met.size).toBe(1_420);
});

/* ── The merge on its own ── */

test("the merge keeps identity when nothing changed and follows the provider's order where the two meet", () => {
  const window = range(1, 5);
  expect(mergeNewest(window, range(3, 5), false)).toBe(window);
  expect(mergeNewest(window, [], false)).toBe(window);
  const late = mergeNewest(window, [step("4"), step("late"), step("5"), step("6")], false);
  expect(late.map(entry => entry.id)).toEqual(["1", "2", "3", "4", "late", "5", "6"]);
  const gapped = mergeNewest(window, range(9, 10), true);
  expect(gapped.map(entry => entry.kind)).toEqual(["step", "step", "step", "step", "step", "gap", "step", "step"]);
  // A later stretch that covers both sides of a marker closes it.
  expect(mergeNewest(gapped, range(4, 10), false).map(entry => entry.id)).toEqual(range(1, 10).map(entry => entry.id));
});

test("a marker both stretches have stands once, where the fresh one has it", () => {
  const marker = { id: "gap:partial", kind: "gap" as const, what: "partial" as const };
  const window = [step("1"), marker, step("2"), step("3")];
  expect(mergeNewest(window, [step("2"), marker, step("3")], false).map(({ id }) => id)).toEqual(["1", "2", "gap:partial", "3"]);
  expect(mergeNewest(window, [step("1"), marker, step("2"), step("3")], false)).toBe(window);
  expect(mergeNewest(window, [marker, step("8")], true).map(({ id }) => id)).toEqual(["1", "2", "3", "gap:gap:partial", "gap:partial", "8"]);
});

/* ── Steps kept on this machine ── */

const KEPT_AT = Date.UTC(2026, 9, 31, 9);
const kept_ = (from: number, to: number, over: Record<string, unknown> = {}) => Response.json({ steps: range(from, to), before: from > 1 ? String(from - 1) : null, live, stored: { at: KEPT_AT }, ...over });
const shown = () => state.lines.map(text => (JSON.parse(text) as { uuid?: string }).uuid ?? "gap");
const span = (from: number, to: number) => range(from, to).map(({ id }) => id);

test("kept steps are on screen before the provider answers, and what it answers joins them without doubles", async () => {
  session = range(1, 12);
  let release!: () => void;
  const answered = new Promise<void>(resolve => { release = resolve; });
  answer = async read => { if (read.first) return kept_(5, 10); await answered; return null; };
  await open(claude);
  expect(reads.map(({ first, before, limit }) => ({ first, before, limit }))).toEqual([{ first: true, before: null, limit: 100 }, { first: false, before: null, limit: 20 }]);
  // Whether more may come is the provider's to say; until then the steps are as old as their line says.
  expect({ shown: shown(), live: state.live, loading: state.loading, readAt: state.readAt, stored: state.stored, asking: state.asking }).toEqual({ shown: span(5, 10), live: null, loading: false, readAt: KEPT_AT, stored: { at: KEPT_AT }, asking: false });
  await pass(1_250);
  expect(state.asking).toBe(false);
  await pass(500);
  expect(state.asking).toBe(true);
  release(); await settle();
  expect({ shown: shown(), live: state.live, stored: state.stored, asking: state.asking, readAt: state.readAt === Date.now() }).toEqual({ shown: span(1, 12), live: true, stored: null, asking: false, readAt: true });
  await pass(5_000);
  expect(reads.map(({ first }) => first)).toEqual([true, false, false]);
});

test("a stage kept whole is read once and never asked about again, its earlier steps included", async () => {
  live = false;
  answer = read => read.before === null ? kept_(101, 200, { before: "100", stored: { at: KEPT_AT, whole: true, cut: true } }) : kept_(1, 100);
  await open(claude);
  await pass(120_000);
  expect(reads).toHaveLength(1);
  expect({ live: state.live, stored: state.stored, readAt: state.readAt }).toEqual({ live: false, stored: { at: KEPT_AT, whole: true, cut: true }, readAt: KEPT_AT });
  expect(await older()).toBe(100);
  expect([shown(), state.hasMore, reads.length]).toEqual([span(1, 200), false, 2]);
});

test("without the provider the kept steps stay with the time they are from, and it is asked again until it answers", async () => {
  let down: Response | (() => Response) = () => Response.json({ code: "unavailable" }, { status: 503 });
  answer = read => read.first ? kept_(1, 3) : (down as () => Response)();
  await open(claude);
  expect({ shown: shown(), late: state.late?.reason, readAt: state.readAt }).toEqual({ shown: span(1, 3), late: "unavailable", readAt: KEPT_AT });
  down = () => Response.json({ code: "account_unavailable" }, { status: 503 });
  await pass(10_000);
  expect(state.late?.reason).toBe("account");
  session = range(1, 4);
  answer = null;
  await pass(20_000);
  expect({ shown: shown(), late: state.late, stored: state.stored }).toEqual({ shown: span(1, 4), late: null, stored: null });
});

test("a stretch nobody read is marked where it is when the way back steps over it", async () => {
  answer = read => read.first ? kept_(81, 90, { before: "80" }) : read.before === "80" ? kept_(11, 20, { gap: true, before: "10" }) : read.before === "10" ? kept_(1, 10) : Response.json({ code: "unavailable" }, { status: 503 });
  await open(claude);
  expect(await older()).toBe(11);
  expect(shown()).toEqual([...span(11, 20), "gap", ...span(81, 90)]);
  expect(state.lines[10]).toBe(gapLine("en", "stored"));
  expect(await older()).toBe(10);
  expect(shown()).toEqual([...span(1, 20), "gap", ...span(81, 90)]);
});

test("newest steps that do not reach the kept ones take the window over, and the way back leads through both", async () => {
  session = range(1, 900);
  answer = read => read.first ? kept_(1, 100) : null;
  await open(claude);
  expect([shown()[0], shown().at(-1), shown().includes("gap"), state.stored]).toEqual(["481", "900", false, null]);
  for (let page = 0; state.hasMore && page < 9; page++) await older();
  expect(shown()).toEqual(span(1, 900));
});

test("a reader who is back in the kept steps keeps them, and finds the newest at the end", async () => {
  session = range(1, 900);
  let release!: () => void;
  const answered = new Promise<void>(resolve => { release = resolve; });
  let again = false;
  answer = async read => { if (read.first && !again) return kept_(1, 100); await answered; return null; };
  await open(claude, false);
  again = true; release(); await settle();
  expect(shown()).toEqual([...span(1, 100), "gap"]);
  expect(state.lines.at(-1)).toBe(gapLine("en", "newer"));
  await open(claude, true); await settle();
  expect(shown().at(-1)).toBe("900");
  for (let page = 0; state.hasMore && page < 9; page++) await older();
  expect(shown()).toEqual(span(1, 900));
});

test("a session that is gone ends the asking and leaves what is kept to be read back", async () => {
  live = false;
  answer = read => read.first ? kept_(11, 20) : read.before === "10" ? kept_(6, 10) : Response.json({ code: "session_gone" }, { status: 410 });
  await open(claude);
  expect({ refused: state.refused, shown: shown(), hasMore: state.hasMore }).toEqual({ refused: "session_gone", shown: span(11, 20), hasMore: true });
  const asked = reads.length;
  await pass(60_000);
  expect(reads).toHaveLength(asked);
  await older();
  expect([shown(), state.hasMore]).toEqual([span(6, 20), true]);
  // Before that nothing is kept and nobody is left to ask.
  expect(await older()).toBe(0);
  expect([shown(), state.hasMore]).toEqual([span(6, 20), false]);
});

test("a gap crossed after the session was found gone is marked without advice to open it again", async () => {
  live = false;
  answer = read => read.first ? kept_(81, 90, { before: "80" }) : read.before === "80" ? kept_(11, 20, { gap: true, before: null }) : Response.json({ code: "session_gone" }, { status: 410 });
  await open(claude);
  expect(state.refused).toBe("session_gone");
  expect(await older()).toBe(11);
  expect(shown()).toEqual([...span(11, 20), "gap", ...span(81, 90)]);
  expect(state.lines[10]).toBe(gapLine("en", "stored", true));
  expect(gapLine("en", "stored", true)).not.toBe(gapLine("en", "stored"));
  // What can still be done keeps its words.
  for (const what of ["newer", "older", "large"] as const) expect(gapLine("en", what, true)).toBe(gapLine("en", what));
});

test("a catch-up that ends in kept steps marks what lies between, until a provider's page closes it", async () => {
  session = range(1, 100);
  let silent = true;
  answer = read => read.first ? kept_(1, 10) : silent && read.before !== null ? kept_(1, 10, { gap: true }) : null;
  await open(claude);
  expect(reads.map(({ before }) => before)).toEqual([null, null, "80"]);
  expect([shown(), state.stored, state.live]).toEqual([[...span(1, 10), "gap", ...span(81, 100)], null, true]);
  expect(state.lines[10]).toBe(gapLine("en", "stored"));
  // An ordinary refresh meets the newest steps and says nothing of the gap; neither does the same stretch read again.
  session = range(1, 102);
  await pass(5_250);
  expect(shown()).toEqual([...span(1, 10), "gap", ...span(81, 102)]);
  session = range(1, 140);
  answer = read => read.before === "120" ? kept_(1, 10, { gap: true, steps: [...range(81, 120)], before: "80" }) : null;
  await pass(5_250);
  expect(shown().filter(id => id === "gap")).toHaveLength(2);
  silent = false; answer = null; session = range(1, 170);
  answer = read => read.before === null ? null : Response.json({ steps: range(1, Number(read.before)), before: null, live: true });
  await pass(5_250);
  expect(shown()).toEqual(span(1, 170));
});

/** Codex lists every other step while the turn runs and all of them once it has ended. */
const ended = (last: number) => { live = false; session = range(1, last); };
const running = (last: number) => { session = range(1, last).filter((_, index) => index % 2 === 1); };

test.each([["open when the turn ended", false], ["opened on kept steps", true]] as const)("a Codex window %s takes in the steps listed only then, back to the start", async (_name, stored) => {
  running(400);
  if (stored) { ended(400); answer = read => read.first ? kept_(301, 400, { before: "300", steps: range(201, 400).filter((_, index) => index % 2 === 1) }) : null; }
  await open(codex);
  if (!stored) { await older(); expect(state.lines).toHaveLength(200); ended(400); await pass(15_000); }
  expect({ live: state.live, newest: shown().slice(-100), stored: state.stored }).toEqual({ live: false, newest: span(301, 400), stored: null });
  for (let page = 0; state.hasMore && page < 9; page++) await older();
  expect(shown()).toEqual(span(1, 400));
  const asked = reads.length;
  await pass(60_000);
  expect(reads).toHaveLength(asked);
});

test("a Codex reader who is further back when the turn ends gets the late steps in place, or is told where they are", async () => {
  running(400);
  await open(codex, false);
  ended(400);
  await pass(15_000);
  expect([shown(), state.hasMore]).toEqual([span(202, 400), true]);
  close();
  live = true; running(2_000);
  await open(codex, false);
  for (let page = 0; page < 5; page++) await older();
  ended(2_000);
  await pass(15_000);
  expect(state.lines.at(-1)).toBe(gapLine("en", "newer"));
  await open(codex, true); await settle();
  expect(shown().slice(-100)).toEqual(span(1_901, 2_000));
});

test("kept steps that stand in for a finished Codex stage's earlier ones are marked once", async () => {
  ended(400);
  await open(codex);
  answer = read => read.before === "300" ? kept_(201, 300, { before: "200" }) : kept_(101, 200, { before: null });
  await older(); await older();
  expect(shown()).toEqual([...span(101, 300), "gap", ...span(301, 400)]);
  expect(state.lines[200]).toBe(gapLine("en", "partial"));
});

test.each([["at the end", true], ["further back", false]] as const)("the last read of a Codex stage keeps the warning when its second page is a kept one, for a reader %s", async (_name, following) => {
  running(400);
  await open(codex, following);
  const evens = range(202, 370).filter((_, index) => index % 2 === 0);
  ended(400);
  answer = read => read.before === "370" ? kept_(202, 370, { steps: evens, before: "201" }) : null;
  await pass(15_250);
  expect([shown(), state.live, state.stored]).toEqual([[...evens.map(({ id }) => id), "gap", ...span(371, 400)], false, null]);
  expect(state.lines[evens.length]).toBe(gapLine("en", "partial"));
  // Further back it is said once.
  answer = read => read.before === "201" ? kept_(102, 200, { before: null }) : null;
  await older();
  expect(shown().filter(id => id === "gap")).toHaveLength(1);
});

test("a reader who returns to the end is shown what is kept of it first", async () => {
  session = Array.from({ length: 1_400 }, (_, index) => step(String(index + 1)));
  await open(claude, false);
  for (let page = 0; page < 11; page++) await older();
  expect(state.lines.at(-1)).toBe(gapLine("en", "newer"));
  reads = [];
  await open(claude, true);
  await settle();
  expect(reads[0]).toMatchObject({ first: true, before: null });
  expect(shown().at(-1)).toBe("1400");
});

test("a reader who returns to the end of a session that is gone is given the kept newest steps it had let go", async () => {
  live = false;
  answer = read => read.first ? kept_(1_301, 1_400) : read.before === null ? Response.json({ code: "session_gone" }, { status: 410 }) : kept_(Number(read.before) - 99, Number(read.before));
  await open(claude, false);
  for (let page = 0; page < 11; page++) await older();
  expect([state.refused, state.detached, state.lines.at(-1)]).toEqual(["session_gone", true, gapLine("en", "newer")]);
  reads = [];
  await open(claude, true);
  await settle();
  // The kept end is read once, and the provider is asked once more for what came after it.
  expect(reads.map(({ first, before }) => [first, before])).toEqual([[true, null], [false, null]]);
  expect([state.refused, state.detached, shown().at(-1), shown().includes("gap"), state.stored]).toEqual(["session_gone", false, "1400", false, { at: KEPT_AT }]);
  await pass(60_000);
  expect(reads).toHaveLength(2);
});

test("a marker's words stand in the feed for both providers, and not folded into a system row", () => {
  for (const engine of ["claude", "codex"] as const) for (const what of ["missed", "newer", "older", "unsettled", "large", "stored", "partial"] as const) {
    const items = buildFeed({ engine, fmt: engine, path: "cloud", activity: "idle" } as FileEntry, [gapLine("en", what)], false, "").items;
    expect(items).toEqual([expect.objectContaining({ kind: "note", text: (JSON.parse(gapLine("en", what)) as { text: string }).text })]);
  }
});
