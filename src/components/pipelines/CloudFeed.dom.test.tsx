import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale, translate, type Locale } from "@/lib/i18n";
import type { CloudTranscriptStep } from "@/lib/pipelines/cloudTranscriptContract";
import type { Pipeline } from "@/lib/pipelines/types";

/* A cloud attempt in the pane every conversation is drawn in, over the real
 * hook and feed: only the route's answers are scripted, and every request is
 * kept. Time stands still unless a case moves it, frames and page timers
 * included. */

const dom = new HappyWindow({ width: 1440, height: 900, url: "http://localhost/" });
const { MOBILE_LAYOUT_QUERY } = await import("@/lib/attention/eligibility");
let phone = false;
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: phone && query === MOBILE_LAYOUT_QUERY, media: query,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false });
/** The page's own timers and frames, on the clock the cases hold. Looked up when called, because each case installs that clock anew. */
Object.assign(dom, {
  setTimeout: (run: () => void, ms?: number) => setTimeout(run, ms), clearTimeout: (id: Timer) => clearTimeout(id),
  setInterval: (run: () => void, ms?: number) => setInterval(run, ms), clearInterval: (id: Timer) => clearInterval(id),
  requestAnimationFrame: (run: (at: number) => void) => setTimeout(() => run(performance.now()), 16), cancelAnimationFrame: (id: Timer) => clearTimeout(id),
});
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
/** Every observer a pane set up, so a case can scroll it out of sight and back. */
const observers: { run: (entries: { isIntersecting: boolean }[]) => void; alive: boolean }[] = [];
class TestIntersectionObserver {
  private readonly record;
  constructor(run: (entries: { isIntersecting: boolean }[]) => void) { this.record = { run, alive: true }; observers.push(this.record); }
  observe() { queueMicrotask(() => { if (this.record.alive) this.record.run([{ isIntersecting: true }]); }); }
  unobserve() {}
  disconnect() { this.record.alive = false; }
}
const scrolledOut = (out: boolean) => act(async () => { for (const observer of observers) if (observer.alive) observer.run([{ isIntersecting: !out }]); });
const globals: Record<string, unknown> = {
  ResizeObserver: TestResizeObserver, requestAnimationFrame: dom.requestAnimationFrame, cancelAnimationFrame: dom.cancelAnimationFrame,
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement, Element: dom.Element,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, FocusEvent: dom.FocusEvent, getComputedStyle: dom.getComputedStyle.bind(dom),
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage, IntersectionObserver: TestIntersectionObserver, IS_REACT_ACT_ENVIRONMENT: true,
};
Object.assign(globalThis, globals);

const { BranchPane } = await import("@/components/BranchPane");
const { cloudConversationFiles } = await import("./cloudConversation");
const { cloudAttemptRef } = await import("./pipelineModel");
const { releaseFeedSession, takeFeedSession, pooledFeedSessionCountForTests, resetFeedSessionPoolForTests } = await import("@/components/feed/sessionPool");
const { createFeedSession } = await import("@/components/feed/parse");
const { gapLine } = await import("@/hooks/useCloudTail");
const { useCloudRead } = await import("@/hooks/cloudReadStatus");
const { claudeTranscriptStep, codexTranscriptStep } = await import("@/lib/pipelines/cloudTranscript");

const AT = "2026-11-01T17:20:00.000Z";
const claude = (id: string, record: Record<string, unknown>, kind: CloudTranscriptStep["kind"] = "step"): CloudTranscriptStep => ({ id, kind, lines: [JSON.stringify({ timestamp: AT, uuid: `event-${id}`, ...record })] });
const input = claude("1", { type: "user", isMeta: true, message: { role: "user", content: "Input part 1/1: build the window" } }, "input");
const prose = (id: string, text: string) => claude(id, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
/** An answer in the records the provider's runtime is read as. */
const said = (runtime: "claude-cloud" | "codex-cloud", id: string, text: string): CloudTranscriptStep => runtime === "claude-cloud" ? prose(id, text)
  : { id, kind: "step", lines: [JSON.stringify({ timestamp: AT, type: "event_msg", payload: { type: "item_completed", item: { type: "agentMessage", id, text } } })] };

let requests: string[] = [], answer: (url: string) => Response | Promise<Response>;
const mounted: Root[] = [];
const reply = (steps: CloudTranscriptStep[], live = true, before: string | null = null) => () => Response.json({ steps, before, live });
beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(AT) });
  phone = false; requests = []; observers.length = 0; setLocale("en"); answer = reply([input, prose("2", "Reading the brief.")]);
  globalThis.fetch = (async (target: string | URL | Request, init?: RequestInit) => {
    const url = String(target instanceof Request ? target.url : target);
    requests.push(url);
    const dropped = new Promise<never>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
    return Promise.race([Promise.resolve(answer(url)), dropped]);
  }) as unknown as typeof fetch;
});
afterEach(() => { for (const root of mounted.splice(0)) act(() => root.unmount()); dom.document.body.replaceChildren(); jest.useRealTimers(); });

const drain = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); await new Promise<void>((resolve) => setImmediate(resolve)); };
/** Moves the clock, a frame at a time, and lets what each step released finish. */
async function pass(ms: number, step = 16) {
  for (let left = ms; left > 0; left -= step) await act(async () => { jest.advanceTimersByTime(Math.min(step, left)); await drain(); });
}
/** What is due now, and the few frames that draw it: far less than any refresh waits. */
const settle = () => pass(80);
/** An answer the case gives when it chooses to. */
const held = () => { let release!: (response: Response) => void; const answered = new Promise<Response>(resolve => { release = resolve; }); return { answered, release }; };

function lane(runtime: "claude-cloud" | "codex-cloud" = "claude-cloud", state = "running", attempts: Record<string, unknown>[] = [{}]): Pipeline {
  return { id: "lane-1", project: "p", state: "running", task: "Ship the export", taskIds: [], cursor: { stageId: "build", state, input: null, activatedBy: null }, stages: [{ id: "build", kind: "run", runtime, prompt: "", next: null, effectiveRole: { engine: runtime === "claude-cloud" ? "claude" : "codex", roleId: "builder", model: "m", access: "read-write" }, role: { roleId: "builder" } }],
    runs: [{ stageId: "build", attempts: attempts.map((attempt, index) => ({ n: index + 1, state, startedAt: AT, completedAt: state === "running" ? null : AT, conversationId: null, agentPath: null, definition: { runtime },
      effectiveRole: { engine: runtime === "claude-cloud" ? "claude" : "codex", roleId: "builder", model: "claude-opus-5-6", effort: "high", access: "read-write" },
      cloud: { phase: state === "running" ? "polling" : "completed", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" }, model: null }, ...attempt })) }] } as unknown as Pipeline;
}
const t = ((key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate("en", key, params)) as never;
const conversation = (pipeline: Pipeline) => cloudConversationFiles(t, [pipeline]).at(-1)!;

/** The pane the agent window draws, in the places a reader can stand. */
function Placed({ pipeline, place = "window" }: { pipeline: Pipeline; place?: "window" | "park" | "under-window" | "inert" }) {
  const pane = <BranchPane file={conversation(pipeline)} tasks={[]} isRoot={false} />;
  if (place === "park") return <div className="reader-park">{pane}</div>;
  if (place === "under-window") return <div data-kanban-board="" data-agent-window-open="">{pane}</div>;
  if (place === "inert") return <div inert>{pane}</div>;
  return <div data-agent-window-frame="">{pane}</div>;
}
async function mount(node: React.ReactNode) {
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  mounted.push(root);
  await act(async () => root.render(node)); await settle();
  return root;
}
const q = (selector: string) => dom.document.querySelector(selector) as unknown as HTMLElement | null;
const all = (selector: string) => [...dom.document.querySelectorAll(selector)] as unknown as HTMLElement[];
/** What the stage's card calls the place it runs in. */
const cloudName = (lang: Locale, runtime: "claude-cloud" | "codex-cloud") => translate(lang, runtime === "claude-cloud" ? "kanban.identity.claudeCloud" : "kanban.identity.codexCloud");
const click = (target: HTMLElement | null) => act(() => { target!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event); });
const feed = () => q("[data-log-feed-scroller]")!;
const notice = () => q("[data-feed-notice]");
const transcripts = () => requests.filter((url) => url.includes("/transcript?"));
const earlier = () => all("[data-log-feed-scroller] button").find((button) => [translate("en", "feed.showEarlier"), translate("uk", "feed.showEarlier")].includes((button.textContent ?? "").trim())) as HTMLButtonElement | undefined;

test("a running stage draws the provider's steps as a read-only conversation and asks for nothing else", async () => {
  answer = reply([input, prose("2", "See [the report](/root/work/report.md), [notes](docs/notes.md), ![shot](/root/work/shot.png) and [the docs](https://example.com/docs)."),
    claude("3", { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/root/work/shot.png" } }] } })]);
  await mount(<Placed pipeline={lane()} />);
  // The stage's input is a system row; nobody's own message is on screen.
  expect(all("[data-feed-key]").map((row) => row.getAttribute("data-feed-kind"))).toEqual(["notice", "answer", "block"]);
  expect(all("[data-own-message]")).toHaveLength(0);
  expect(all("textarea, [contenteditable]")).toHaveLength(0);
  // Cloud paths are words here, a web link stays one, and no picture is asked for.
  expect(all("[data-file-link], img")).toHaveLength(0);
  expect(all("[data-foreign-path]").map((node) => node.textContent)).toEqual(["the report", "notes", "[shot]"]);
  expect([...new Set(all("[data-feed-kind='answer'] a").map((node) => node.getAttribute("href")))]).toEqual(["https://example.com/docs"]);
  // No log, authorship, runtime session or file of this machine is looked up.
  expect(requests.filter((url) => !["/api/runtime/snapshot?view=summary", "/api/tts/backend", "/api/orchestrator/seat?scope=all"].includes(url)))
    .toEqual(["/api/pipelines/lane-1/transcript?stageId=build&attempt=1&limit=100"]);
});

const states: [string, "claude-cloud" | "codex-cloud", string, () => Response, string | null, string | null][] = [
  ["a finished stage", "claude-cloud", "passed", reply([input, prose("2", "Done.")], false), null, null],
  ["a failed stage", "codex-cloud", "failed", reply([input], false), null, null],
  ["a silent Codex turn", "codex-cloud", "running", reply([input]), "codex-silent", "cloudConversation.codexSilent"],
  ["a Codex turn that lists nothing at all", "codex-cloud", "running", reply([]), "codex-silent", "cloudConversation.codexSilent"],
  ["a changed login", "claude-cloud", "running", () => Response.json({ code: "login_changed" }, { status: 409 }), "login_changed", "cloudConversation.loginChanged"],
  ["a task with no record of its sign-in", "claude-cloud", "passed", () => Response.json({ code: "submitter_unknown" }, { status: 409 }), "submitter_unknown", "cloudConversation.submitterUnknown"],
  ["a session that is gone", "claude-cloud", "passed", () => Response.json({ code: "not_found" }, { status: 404 }), "not_found", "cloudConversation.unreadableHere"],
  ["a slow-down", "codex-cloud", "running", () => Response.json({ code: "rate_limited", retryAfterMs: 60_000 }, { status: 429 }), "rate_limited", "cloudConversation.slowDownFirst"],
  ["an outage", "claude-cloud", "running", () => Response.json({ code: "unavailable" }, { status: 503 }), "late", "cloudConversation.lateFirst"],
];
for (const lang of ["en", "uk"] as Locale[]) for (const small of [false, true]) test.each(states)(`%s reads as itself (${lang}, ${small ? "phone" : "desktop"})`, async (_name, runtime, state, response, shown, key) => {
  setLocale(lang); phone = small; answer = response;
  await mount(<Placed pipeline={lane(runtime, state)} />);
  if (!key) expect(notice()).toBeNull();
  else {
    const said = notice()!;
    expect(said.getAttribute("data-feed-notice")).toBe(shown);
    // Up to the first parameter: the clock in the rest is the reader's.
    const words = translate(lang, key as "cloudConversation.slowDown", { provider: cloudName(lang, runtime), next: "@", time: "@" }).split("@")[0]!;
    expect(said.textContent).toStartWith(words);
    expect(said.closest("[role='status']")).not.toBeNull();
    // The one line is the only reason given: the feed adds no sentence of its own.
    if (response().status !== 200) expect(feed().textContent).toBe(said.textContent);
  }
  expect(dom.document.body.textContent).not.toContain("Claude Cloud");
  if (lang === "uk") expect(dom.document.body.textContent).not.toContain("Codex Cloud");
});

const command = claude("3", { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "bun test src/lib/export.test.ts" } }] } });
for (const lang of ["en", "uk"] as Locale[]) for (const small of [false, true]) test.each([
  ["rate_limited", 429, "cloudConversation.slowDown"], ["unavailable", 503, "cloudConversation.late"], ["login_changed", 409, "cloudConversation.loginChanged"],
] as const)(`steps known only from an earlier read are dated and claim nothing about now: %s (${lang}, ${small ? "phone" : "desktop"})`, async (code, status, key) => {
  setLocale(lang); phone = small;
  const newest = reply([input, prose("2", "Next I run its test."), command]);
  answer = newest;
  await mount(<Placed pipeline={lane()} />);
  /* What says something happens now: the point at the end of the line, and a dot in a running colour. */
  const live = () => [all("[data-turn-status]").length, all("[data-log-feed-scroller] [data-tone='live'], [data-log-feed-scroller] [data-tone='running']").length > 0];
  expect(live()).toEqual([1, true]);
  expect(dom.document.body.textContent).not.toContain(translate(lang, "feed.wasRunning"));
  answer = () => Response.json({ code, ...(status === 429 ? { retryAfterMs: 60_000 } : {}) }, { status });
  await pass(5_000);
  expect(notice()!.textContent).toStartWith(translate(lang, key, { provider: cloudName(lang, "claude-cloud"), time: "@", next: "@" }).split("@")[0]!);
  expect(live()).toEqual([0, false]);
  // The step stays, and says what was known of it.
  expect(all("[data-tool-row]")).toHaveLength(1);
  expect(q("[data-tool-row]")!.textContent).toContain(translate(lang, "feed.wasRunning"));
  expect(q("[data-tool-row]")!.querySelector(".sr-only")).toBeNull();
  if (status === 409) return;
  answer = newest;
  await pass(61_000, 500);
  expect(notice()).toBeNull();
  expect(live()).toEqual([1, true]);
  expect(dom.document.body.textContent).not.toContain(translate(lang, "feed.wasRunning"));
});

for (const place of ["park", "under-window", "inert"] as const) test(`a mounted conversation that is ${place === "park" ? "parked for another agent" : place === "inert" ? "inert" : "covered by the agent window"} reads nothing`, async () => {
  await mount(<Placed pipeline={lane()} place={place} />);
  await pass(60_000, 500);
  expect(transcripts()).toEqual([]);
});

test("scrolled out of sight it stops reading, the read in flight is dropped, and it reads again on return", async () => {
  await mount(<Placed pipeline={lane()} />);
  await pass(5_200, 200);
  const first = transcripts().length;
  expect(first).toBeGreaterThanOrEqual(2);
  const late = held();
  answer = () => late.answered;
  await pass(5_000, 500);
  const asked = transcripts().length;
  expect(asked).toBe(first + 1);
  await scrolledOut(true);
  await pass(60_000, 500);
  expect(transcripts()).toHaveLength(asked);
  answer = reply([input, prose("2", "Back again.")]);
  await scrolledOut(false);
  await pass(6_000, 500);
  expect(transcripts().length).toBeGreaterThan(asked);
  // The dropped answer changed nothing when it arrived at last.
  await act(async () => { late.release(Response.json({ code: "login_changed" }, { status: 409 })); await drain(); });
  expect(notice()).toBeNull();
});

test("a hidden page reads nothing, and coming back reads again", async () => {
  await mount(<Placed pipeline={lane()} />);
  const visibility = (state: "hidden" | "visible") => act(async () => {
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => state });
    dom.document.dispatchEvent(new dom.Event("visibilitychange"));
  });
  try {
    await visibility("hidden");
    const read = transcripts().length;
    await pass(60_000, 500);
    expect(transcripts()).toHaveLength(read);
    await visibility("visible");
    await pass(6_000, 500);
    expect(transcripts().length).toBeGreaterThan(read);
  } finally { await visibility("visible"); }
});

/* `retry-stage` resumes the same attempt number, so the mounted reader is the one that has to start again. */
for (const runtime of ["claude-cloud", "codex-cloud"] as const) test(`a retried attempt is read again by the reader already on screen (${runtime})`, async () => {
  const every = runtime === "claude-cloud" ? 5_000 : 15_000;
  answer = reply([input, prose("2", "Reading the brief.")]);
  const root = await mount(<Placed pipeline={lane(runtime)} />);
  /* The stage reaches its limit: the record parks the attempt, and the last read says it has ended. */
  answer = reply([input, prose("2", "Reading the brief.")], false);
  await pass(every, 500);
  await act(async () => root.render(<Placed pipeline={lane(runtime, "failed", [{ cloud: { phase: "failed", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" }, model: null, observed: { state: "pending", at: AT } } }])} />));
  await pass(60_000, 500);
  const parked = transcripts().length;
  await pass(60_000, 500);
  expect(transcripts()).toHaveLength(parked);
  answer = reply([input, said(runtime, "2", "Reading the brief."), said(runtime, "3", "Back after the retry.")]);
  await act(async () => root.render(<Placed pipeline={lane(runtime, "running", [{ cloud: { phase: "polling", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" }, model: null, observed: { state: "pending", at: AT } } }])} />));
  await settle();
  expect(transcripts()).toHaveLength(parked + 1);
  expect(all("[data-feed-key]").map((row) => row.textContent!.includes("Back after the retry."))).toContain(true);
  await pass(every, 500);
  expect(transcripts().length).toBeGreaterThan(parked + 1);
});

/* A final refusal ends the reading while the conversation stays open, and no longer. */
for (const code of ["login_changed", "not_found"] as const) test(`a refused conversation is asked for again when it is opened again (${code})`, async () => {
  const running = lane();
  const newest = reply([input, prose("2", "Reading the brief.")]);
  answer = newest;
  const root = await mount(<Placed pipeline={running} />);
  answer = () => Response.json({ code }, { status: code === "login_changed" ? 409 : 404 });
  await pass(5_000, 500);
  expect(notice()!.getAttribute("data-feed-notice")).toBe(code);
  const refused = transcripts().length;
  /* While it stays on screen nothing is asked again. */
  await pass(60_000, 500);
  expect(transcripts()).toHaveLength(refused);
  /* Put away, with the sign-in restored meanwhile, it still asks for nothing. */
  await act(async () => root.render(<Placed pipeline={running} place="park" />));
  await scrolledOut(true);
  await pass(60_000, 500);
  expect(transcripts()).toHaveLength(refused);
  answer = newest;
  await act(async () => root.render(<Placed pipeline={running} />));
  await scrolledOut(false);
  await settle();
  expect(transcripts()).toHaveLength(refused + 1);
  expect(notice()).toBeNull();
  await pass(5_000, 500);
  expect(transcripts().length).toBeGreaterThan(refused + 1);
});

/* A return to a conversation whose refusal still stands says the same thing, once per opening. */
test("a conversation still refused on reopening keeps its line and asks once", async () => {
  const running = lane();
  answer = () => Response.json({ code: "login_changed" }, { status: 409 });
  const root = await mount(<Placed pipeline={running} />);
  expect(transcripts()).toHaveLength(1);
  const late = held();
  answer = () => late.answered;
  await act(async () => root.render(<Placed pipeline={running} place="park" />));
  await pass(5_000, 500);
  await act(async () => root.render(<Placed pipeline={running} />));
  await pass(5_000, 500);
  expect(transcripts()).toHaveLength(2);
  /* Until the provider answers, the line stands and nothing is drawn as happening now. */
  expect(notice()!.getAttribute("data-feed-notice")).toBe("login_changed");
  await act(async () => { late.release(Response.json({ code: "login_changed" }, { status: 409 })); await drain(); });
  await pass(60_000, 500);
  expect(transcripts()).toHaveLength(2);
  expect(notice()!.getAttribute("data-feed-notice")).toBe("login_changed");
});

/* An outage on the way back is an outage: it backs off and reads on, as any late read does. */
test("a reopened refusal that meets an outage goes on reading with the late line", async () => {
  const running = lane();
  answer = () => Response.json({ code: "login_changed" }, { status: 409 });
  const root = await mount(<Placed pipeline={running} />);
  await act(async () => root.render(<Placed pipeline={running} place="park" />));
  await pass(5_000, 500);
  answer = () => Response.json({ code: "unavailable" }, { status: 503 });
  await act(async () => root.render(<Placed pipeline={running} />));
  await pass(1_500, 500);
  expect(notice()!.getAttribute("data-feed-notice")).toBe("late");
  answer = reply([input, prose("2", "Reading the brief.")]);
  await pass(120_000, 1_000);
  expect(notice()).toBeNull();
});

/* A finished conversation asks for no newest page of its own accord, so the one asked for on return is asked until it is answered. */
test("an outage on reopening a finished conversation is tried again until it answers", async () => {
  const finished = lane("claude-cloud", "passed");
  const newest = reply([prose("2", "Done.")], false, "older");
  answer = (url) => url.includes("before=") ? Response.json({ code: "login_changed" }, { status: 409 }) : newest();
  const root = await mount(<Placed pipeline={finished} />);
  if (!notice()) { click(earlier()!); await settle(); }
  expect(notice()!.getAttribute("data-feed-notice")).toBe("login_changed");
  await act(async () => root.render(<Placed pipeline={finished} place="park" />));
  await pass(5_000, 500);
  answer = () => Response.json({ code: "unavailable" }, { status: 503 });
  await act(async () => root.render(<Placed pipeline={finished} />));
  await pass(1_500, 500);
  expect(notice()!.getAttribute("data-feed-notice")).toBe("late");
  const tried = transcripts().length;
  answer = newest;
  await pass(120_000, 1_000);
  expect(notice()).toBeNull();
  expect(transcripts()).toHaveLength(tried + 1);
});

/* A newest read that left before the refusal says nothing about the sign-in that refused the older one. */
test("a newest read in flight when an earlier page is refused does not lift the refusal", async () => {
  const late = held();
  let newest = reply([prose("2", "Working.")], true, "older");
  answer = (url) => url.includes("before=") ? Response.json({ code: "login_changed" }, { status: 409 }) : newest();
  await mount(<Placed pipeline={lane()} />);
  newest = () => late.answered as unknown as Response;
  await pass(5_000, 500);
  click(earlier()!); await settle();
  expect(notice()!.getAttribute("data-feed-notice")).toBe("login_changed");
  const asked = transcripts().length;
  await act(async () => { late.release(reply([prose("2", "Working.")], true, "older")()); await drain(); });
  await pass(60_000, 500);
  expect(notice()!.getAttribute("data-feed-notice")).toBe("login_changed");
  expect(transcripts()).toHaveLength(asked);
});

test("an ended stage is read once and no more, and closing releases the cloud parser without touching the local pool", async () => {
  resetFeedSessionPoolForTests();
  const local = Array.from({ length: 16 }, (_, index) => [`local-${index}`, createFeedSession({ engine: "claude", fmt: "claude", showSvc: false, lineFilter: "" })] as const);
  for (const [key, session] of local) releaseFeedSession(key, session);
  answer = reply([input, prose("2", "Done.")], false);
  try {
    for (let visit = 0; visit < 2; visit++) {
      const root = await mount(<Placed pipeline={lane("claude-cloud", "passed")} />);
      expect(all("[data-feed-key]").length).toBeGreaterThan(0);
      expect(pooledFeedSessionCountForTests()).toBe(16);
      await pass(60_000, 1_000);
      act(() => root.unmount()); mounted.splice(mounted.indexOf(root), 1);
      expect(pooledFeedSessionCountForTests()).toBe(16);
    }
    expect(transcripts()).toHaveLength(2);
    for (const [key, session] of local) expect(takeFeedSession(key)).toBe(session);
  } finally { resetFeedSessionPoolForTests(); }
});

for (const lang of ["en", "uk"] as Locale[]) test.each([
  ["rate_limited", 429, "cloudConversation.olderSlowDown"], ["unavailable", 503, "cloudConversation.olderLate"], ["login_changed", 409, "cloudConversation.loginChanged"],
] as const)(`a finished conversation says why earlier steps did not come: %s (${lang})`, async (code, status, key) => {
  setLocale(lang);
  const newest = reply([prose("2", "Done.")], false, "older");
  answer = (url) => url.includes("before=") ? Response.json({ code, retryAfterMs: 60_000 }, { status }) : newest();
  await mount(<Placed pipeline={lane("claude-cloud", "passed")} />);
  if (!notice()) { click(earlier()!); await settle(); }
  expect(notice()!.textContent).toStartWith(translate(lang, key as "cloudConversation.olderLate", { provider: cloudName(lang, "claude-cloud"), next: "@" }).split("@")[0]!);
  // The steps already here stay, and asking again before the time changes nothing.
  expect(all("[data-feed-kind='answer']")).toHaveLength(1);
  const asked = () => requests.filter((url) => url.includes("before=")).length;
  expect(asked()).toBe(1);
  const again = earlier();
  if (again) { click(again); await settle(); }
  expect(asked()).toBe(1);
});

test.each([
  ["claude-cloud", Array.from({ length: 100 }, (_, index): CloudTranscriptStep => ({ id: String(index + 10), kind: "step", lines: [] })), prose("9", "The first step drawn.")],
  ["codex-cloud", [], { id: "9", kind: "step", lines: [JSON.stringify({ timestamp: AT, type: "event_msg", payload: { type: "item_completed", item: { type: "agentMessage", id: "9", text: "The first step drawn." } } })] } as CloudTranscriptStep],
] as const)("an empty last page can still open earlier visible steps: %s", async (runtime, silent, first) => {
  const newest = reply([...silent], false, "older");
  answer = (url) => url.includes("before=") ? reply([first], false)() : newest();
  await mount(<Placed pipeline={lane(runtime, "passed")} />);
  expect(all("[data-feed-key]")).toHaveLength(0);
  expect(transcripts()).toHaveLength(1);
  // The session said things before this page, so the feed may not claim that it never did.
  expect(feed().textContent).toContain(translate("en", "feed.empty"));
  click(earlier()!); await settle();
  expect(all("[data-feed-key]").map((row) => row.textContent!.includes("The first step drawn."))).toEqual([true]);
  // Nothing earlier is left, and an ended session is not asked again.
  expect(earlier()).toBeUndefined();
  await pass(120_000, 1_000);
  expect(transcripts().map((url) => new URL(url, "http://localhost").searchParams.get("before"))).toEqual([null, "older"]);
});

test("only an attempt that ran in the cloud and holds its task has a conversation, an earlier one included", () => {
  const two = lane("claude-cloud", "running", [{ state: "failed" }, {}]);
  const attempts = two.runs[0]!.attempts;
  expect(cloudAttemptRef(two, "build", attempts[1]!)).toMatchObject({ attempt: 2, runtime: "claude-cloud", taskUrl: "https://claude.ai/code/session_1" });
  expect(cloudAttemptRef(two, "build", attempts[0]!)).toMatchObject({ attempt: 1 });
  const none = (attempt: Record<string, unknown>) => {
    const one = lane("codex-cloud", "running", [attempt]);
    expect(cloudAttemptRef(one, "build", one.runs[0]!.attempts[0]!)).toBeNull();
  };
  none({ cloud: undefined }); none({ cloud: { phase: "submitting", taskId: null } }); none({ cloud: { phase: "polling", taskId: "x" } });
  none({ conversationId: "conversation_local" }); none({ executionRuntime: "cloud-then-local" });
  // A task with a page and no session still opens, so the page stays reachable.
  const unbound = lane("codex-cloud", "failed", [{ cloud: { phase: "failed", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1" } }]);
  expect(cloudAttemptRef(unbound, "build", unbound.runs[0]!.attempts[0]!)).toMatchObject({ taskUrl: "https://claude.ai/code/session_1" });
});

test("what the record says of an attempt is what the header's facts are filled from", () => {
  const running = conversation(lane("codex-cloud"));
  expect([running.engine, running.model, running.effort, running.activity, running.proc, running.mtime]).toEqual(["codex", "claude-opus-5-6", "high", "live", null, 0]);
  expect(running.lastTurn).toEqual({ startedAt: Date.parse(AT), endedAt: null });
  const done = conversation(lane("claude-cloud", "passed"));
  expect([done.activity, done.proc, done.mtime]).toEqual(["idle", null, Date.parse(AT) / 1000]);
  // A turn the provider reports failed reads as stopped, as a local agent that died mid-turn does.
  const died = conversation(lane("claude-cloud", "failed", [{ cloud: { phase: "failed", failureConfirmed: true, taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" }, model: null } }]));
  expect([died.proc, died.lastTurn?.endedAt]).toEqual(["killed", null]);
  expect(running.path).toBe("cloud:lane-1:build:1");
});

for (const lang of ["en", "uk"] as Locale[]) for (const runtime of ["claude-cloud", "codex-cloud"] as const) test(`the opened live point names the attempt's recorded account in the cloud (${runtime}, ${lang})`, async () => {
  setLocale(lang);
  await mount(<Placed pipeline={lane(runtime, "running", [{ cloud: { phase: "polling", accountId: "acct-b", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" }, model: null } }])} />);
  click(q("[data-live-point] button"));
  expect(q("[data-status-where]")!.textContent).toBe(translate(lang, "conversation.live.whereCloud", { account: "acct-b" }));
});

test("the opened live point names no place when the attempt records no account", async () => {
  await mount(<Placed pipeline={lane()} />);
  click(q("[data-live-point] button"));
  expect(q("[data-status-more]")).not.toBeNull();
  expect(q("[data-status-where]")).toBeNull();
});

for (const lang of ["en", "uk"] as Locale[]) for (const runtime of ["claude-cloud", "codex-cloud"] as const) test(`every gap and the stage's input say their own words in the row (${runtime}, ${lang})`, async () => {
  setLocale(lang);
  const clean = (value: string) => value;
  const sent = "Input part 1/1: build the window";
  /* The stage's input exactly as the route writes it for this runtime. */
  const entry = runtime === "claude-cloud"
    ? claudeTranscriptStep({ id: "1", at: AT, endedAt: null, payload: { type: "user", message: { role: "user", content: sent } } }, clean)
    : codexTranscriptStep({ id: "1", at: AT, endedAt: null, payload: { type: "userMessage", content: [{ type: "text", text: sent }] } }, clean);
  const whats = ["missed", "newer", "older", "large", "unsettled"] as const;
  answer = reply([entry, ...whats.flatMap((what, index): CloudTranscriptStep[] => [
    { id: `gap-${what}`, kind: "step", lines: [gapLine(runtime, lang, what)] }, said(runtime, `a${index}`, `Answer ${index}.`)])], false);
  await mount(<Placed pipeline={lane(runtime, "passed")} />);
  const rows = all("[data-notice='system']").map((row) => row.textContent ?? "");
  expect(rows).toHaveLength(whats.length + 1);
  for (const [index, words] of [sent, ...whats.map((what) => translate(lang, `cloudConversation.gap.${what}`))].entries()) expect(rows[index]).toContain(words);
});

test("a window that let the newest steps go claims nothing about now, though the call's result was cut off", async () => {
  /* Heavy records the feed draws small: two older pages push the newest result out of the window. */
  const pad = "x".repeat(3 * 1024 * 1024);
  const heavy = (id: string, text: string) => claude(id, { type: "assistant", pad, message: { role: "assistant", content: [{ type: "text", text }] } });
  const later = "2026-11-01T17:25:00.000Z";
  const result = claude("4", { timestamp: later, type: "user", pad, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] } });
  answer = (url) => {
    const before = new URL(url, "http://localhost").searchParams.get("before");
    return before === null ? reply([command, result], true, "b2")() : before === "b2" ? reply([heavy("2", "Second.")], true, "b1")() : reply([heavy("1", "First.")])();
  };
  const path = "cloud:lane-1:build:1";
  /* What the pane's header is told, beside the pane. */
  function Told() { const read = useCloudRead(path); return <output data-told="">{JSON.stringify(read)}</output>; }
  const told = () => JSON.parse(q("[data-told]")!.textContent!) as { lastStepAt: number; stale: boolean };
  await mount(<><Placed pipeline={lane()} /><Told /></>);
  expect(all("[data-turn-status]")).toHaveLength(1);
  const newestStepAt = told().lastStepAt;
  await act(async () => { feed().dispatchEvent(new dom.WheelEvent("wheel", { deltaY: -100, bubbles: true }) as unknown as Event); });
  for (let page = 0; page < 2; page++) { click(earlier()!); await settle(); }
  expect(feed().textContent).toContain(translate("en", "cloudConversation.gap.newer"));
  expect(all("[data-tool-row]")).toHaveLength(1);
  expect(q("[data-tool-row]")!.textContent).toContain(translate("en", "feed.wasRunning"));
  expect(all("[data-turn-status]")).toHaveLength(0);
  expect(all("[data-log-feed-scroller] [data-tone='live'], [data-log-feed-scroller] [data-tone='running']")).toHaveLength(0);
  expect(told()).toEqual({ lastStepAt: newestStepAt, stale: true });
});
