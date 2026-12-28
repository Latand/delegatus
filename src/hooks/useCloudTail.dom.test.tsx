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

type Read = { at: number; before: string | null; limit: number; signal: AbortSignal };
let session: CloudTranscriptStep[], live: boolean, reads: Read[], answer: ((read: Read) => Response | Promise<Response> | null) | null;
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
    const read = { at: Date.now(), before: query.get("before"), limit: Number(query.get("limit")), signal: init.signal! };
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
  const at = state.lines.indexOf(gapLine("claude-cloud", "en"));
  expect(at).toBe(3);
  expect(state.lines.slice(0, 3)).toEqual(range(1, 3).flatMap(entry => entry.lines));
  expect(state.lines.slice(4)).toEqual(range(1_000 - 420 + 1, 1_000).flatMap(entry => entry.lines));
  act(() => setLocale("uk"));
  expect(state.lines[at]).toBe(gapLine("claude-cloud", "uk"));
  await pass(5_000);
  expect(state.lines.filter(entry => entry === gapLine("claude-cloud", "uk"))).toHaveLength(1);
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
  const marks = () => state.lines.filter(entry => entry === gapLine("codex-cloud", "en", "unsettled")).length;
  expect([marks(), state.lines.filter(entry => entry === gapLine("codex-cloud", "en", "missed")).length]).toEqual([1, 1]);
  expect(state.lines[1]).toBe(gapLine("codex-cloud", "en", "unsettled"));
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
  expect([state.refused, state.hasMore, state.lines.length]).toEqual(["login_changed", false, 200]);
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
  expect([state.lines[0], state.linesStart, state.hasMore, state.refused]).toEqual([gapLine("claude-cloud", "en", "older"), -1, false, null]);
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
  expect(state.lines.at(-1)).toBe(gapLine("claude-cloud", "en", "newer"));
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
  expect(state.lines.at(-1)).toBe(gapLine("claude-cloud", "en", "newer"));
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
  expect(state.lines.at(-1)).toBe(gapLine("claude-cloud", "en", "newer"));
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
  expect([state.lines[0], state.lines[1], state.lines[2]]).toEqual([step("1").lines[0]!, gapLine("codex-cloud", "en", "large"), step("3").lines[0]!]);
  act(() => setLocale("uk"));
  expect(state.lines[1]).toBe(gapLine("codex-cloud", "uk", "large"));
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
