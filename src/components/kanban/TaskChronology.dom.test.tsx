import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { setLocale } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";

import { pastAttempts } from "./pipelineGraph";
import { TaskChronology } from "./TaskChronology";
import { taskChronology } from "./taskChronologyModel";

/*
 * The timeline's result lines and answer links (variant 3 «Панеллю»,
 * 2026-10-26): a stage's line under its entry, and an entry that answers
 * another names it as a link beside its open button, never inside it; the
 * link opens the «Earlier · N» fold when its target is under it, and focuses
 * the target.
 */

const dom = new Window();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, localStorage: dom.localStorage,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
});

const T0 = Date.parse("2026-10-24T08:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const run = (n: number, start: number, end: number, extra: Record<string, unknown> = {}) => ({
  n, state: "passed", startedAt: at(start), completedAt: at(end), error: null, verdict: { status: "pass", findings: [] }, report: null,
  agentPath: `/fixture/${n}-${start}.jsonl`, conversationId: `conversation_${n}_${start}`, flowId: null, ...extra,
});
const RESULT = "Повтор продовжує з останньої підтвердженої частини";

/* Lane A: a review that fails, and the fix that answers it, finished long
   after; lane B's eight stages pass between them, so the review falls under the fold. */
const laneA = {
  id: "a", task: "Lane A", taskIds: ["t"], project: "p", state: "completed", createdAt: at(0), closedAt: null, stateDetail: null, cursor: null,
  stages: [{ id: "review", kind: "run", role: { roleId: "reviewer" }, next: null, onFail: { to: "fix", maxRounds: 2 } }, { id: "fix", kind: "run", role: { roleId: "builder" }, next: "review", onFail: null }],
  runs: [
    { stageId: "review", attempts: [run(1, 1, 5, { state: "failed", verdict: { status: "fail", findings: ["P1 — one"] }, report: { verdict: { status: "fail", findings: ["P1 — one"] }, result: "Три зауваження" } })] },
    { stageId: "fix", attempts: [run(1, 6, 100, { activatedBy: { stageId: "review", attempt: 1, edge: "fail" }, report: { verdict: { status: "pass", findings: [] }, result: RESULT } })] },
  ],
} as unknown as Pipeline;
const laneB = {
  id: "b", task: "Lane B", taskIds: ["t"], project: "p", state: "completed", createdAt: at(2), closedAt: null, stateDetail: null, cursor: null,
  stages: Array.from({ length: 8 }, (_, index) => ({ id: `step-${index + 1}`, kind: "run", next: null, onFail: null })),
  runs: Array.from({ length: 8 }, (_, index) => ({ stageId: `step-${index + 1}`, attempts: [run(1, 10 + index * 10, 15 + index * 10)] })),
} as unknown as Pipeline;
const PIPELINES = [laneA, laneB];
const ENTRIES = taskChronology({ taskCreatedAt: at(-1), pipelines: PIPELINES, past: pastAttempts(PIPELINES, new Map()), cleared: [], seatConversationIds: [] });

let mounted: Root | null = null;
afterEach(() => {
  if (mounted) flushSync(() => mounted!.unmount());
  mounted = null;
  document.body.innerHTML = "";
  setLocale("en");
});

function render(): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  flushSync(() => mounted!.render(<TaskChronology entries={ENTRIES} pipelines={PIPELINES} nowMs={T0 + 200 * 60_000} onOpen={() => undefined} />));
  return host;
}
const entry = (host: HTMLElement, key: string) => [...host.querySelectorAll<HTMLElement>("[data-chronology-entry]")].find((element) => element.dataset.chronologyEntry === key) ?? null;
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("an answering entry carries the rule, the reason with its link beside the open button, and its result, lowercased after the colon in uk", () => {
  setLocale("uk");
  const host = render();
  const fix = entry(host, "a:fix:attempt:1")!;
  expect(fix.classList.contains("answers")).toBe(true);
  const line = fix.querySelector("[data-chronology-result]")!;
  expect(line.textContent).toBe(`Відповідь на Review: ${RESULT[0]!.toLowerCase()}${RESULT.slice(1)}`);
  /* The link is a sibling of the open button, never inside it. */
  const link = fix.querySelector<HTMLButtonElement>("[data-chronology-answers]")!;
  expect(link.textContent).toBe("Review");
  expect(link.getAttribute("aria-label")).toBe("Перейти до Review у хронології");
  expect(link.closest(".chronology-open")).toBeNull();
  expect(fix.querySelector(".chronology-open")?.textContent).toBe("Fix: пройдено");
  /* An entry with no result line and no answer is drawn as before. */
  const step = entry(host, "b:step-8:attempt:1")!;
  expect(step.querySelector("[data-chronology-result]")).toBeNull();
  expect(step.classList.contains("answers")).toBe(false);
});

test("in en the result keeps its capital after the reason", () => {
  const host = render();
  expect(entry(host, "a:fix:attempt:1")!.querySelector("[data-chronology-result]")!.textContent).toBe(`Answers Review: ${RESULT}`);
});

test("the link opens the fold over its target, brings it to the middle, focuses its open button and marks it until focus leaves", async () => {
  const scrolled: { key: string | undefined; options: unknown }[] = [];
  const original = dom.HTMLElement.prototype.scrollIntoView;
  dom.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, options?: unknown) { scrolled.push({ key: this.dataset.chronologyEntry, options }); } as typeof original;
  try {
    const host = render();
    const section = host.querySelector<HTMLElement>("section.chronology")!;
    expect(Number(section.dataset.chronologyHidden)).toBeGreaterThan(0);
    expect(entry(host, "a:review:attempt:1")).toBeNull();
    const link = host.querySelector<HTMLButtonElement>("[data-chronology-answers]")!;
    link.click();
    await settle();
    expect(section.dataset.chronologyHidden).toBe("0");
    const review = entry(host, "a:review:attempt:1")!;
    expect(review.querySelector("[data-chronology-result]")?.textContent).toBe("Три зауваження");
    expect(document.activeElement).toBe(review.querySelector(".chronology-open"));
    expect(scrolled).toEqual([{ key: "a:review:attempt:1", options: { block: "center", inline: "nearest" } }]);
    expect(review.hasAttribute("data-chronology-landed")).toBe(true);
    expect(review.classList.contains("landed")).toBe(true);
    expect(host.querySelectorAll("[data-chronology-landed]").length).toBe(1);
    /* Focus moves on: the mark goes with it. */
    flushSync(() => link.focus());
    expect(host.querySelectorAll("[data-chronology-landed]").length).toBe(0);
    expect(review.classList.contains("landed")).toBe(false);
  } finally { dom.HTMLElement.prototype.scrollIntoView = original; }
});

test("only the merge detail already on the card is shortened, keeping both stop menus", () => {
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  const stops = PIPELINES.map(({ id }) => ({
    kind: "merge-stopped" as const, key: id, atMs: T0, pipelineId: id, stageId: null, attempt: null, stop: true as const,
    mergeReason: `the PR is a draft: waiting for check-${id}`,
  }));
  const show = (checkLane?: string) => flushSync(() => mounted!.render(
    <TaskChronology entries={stops} pipelines={PIPELINES} checkLane={checkLane} nowMs={T0}
      onOpen={() => undefined} onStopMenu={() => undefined} />,
  ));
  show("a");
  expect(entry(host, "a")!.textContent).not.toContain("check-a");
  expect(entry(host, "a")!.textContent).toContain("merge stopped");
  expect(entry(host, "b")!.textContent).toContain("check-b");
  expect(host.querySelectorAll("[data-chronology-stop-menu]")).toHaveLength(2);
  show();
  expect(entry(host, "a")!.textContent).toContain("check-a");
});

test("a stopped lane's Details opens its whole diagnostic from the board summary, on the phone and the desktop, with no read", async () => {
  const { boardSummary } = await import("@/lib/boardSummary");
  const diagnostic = `committing the passed stage: ${"log ".repeat(160)}fatal: index.lock exists`;
  const stopped = {
    id: "stopped", task: "Stopped lane", taskIds: ["t"], project: "p", state: "needs_decision", stateDetail: diagnostic, createdAt: at(0), closedAt: null,
    cursor: { stageId: "build", input: null, state: "needs_decision", activatedBy: null },
    stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "build", next: null, onFail: null }],
    runs: [{ stageId: "build", attempts: [run(1, 1, 5, { state: "failed", error: diagnostic, verdict: null })] }],
  } as unknown as Pipeline;
  // The lanes as the board summary carries them: what a card draws before any lane is read in full.
  const lanes = boardSummary({ now: T0 + 200 * 60_000, files: [], flows: [], tasks: [], pipelines: [stopped] }).pipelines;
  const entries = taskChronology({ taskCreatedAt: at(-1), pipelines: lanes, past: [], cleared: [], seatConversationIds: [] });
  const realFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => { requests += 1; return new Response(null, { status: 404 }); }) as unknown as typeof fetch;
  try {
    for (const phone of [true, false]) {
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      flushSync(() => root.render(<TaskChronology entries={entries} pipelines={lanes} nowMs={T0 + 200 * 60_000} onOpen={() => undefined} phone={phone} />));
      const detail = host.querySelector<HTMLElement>("[data-chronology-detail]")!;
      flushSync(() => detail.querySelector("summary")!.click());
      await settle();
      const shown = detail.querySelector("p")!.textContent!;
      expect({ phone, length: shown.length, end: shown.slice(-24) }).toEqual({ phone, length: diagnostic.length, end: "fatal: index.lock exists" });
      expect(shown).toBe(diagnostic);
      flushSync(() => root.unmount());
    }
    expect(requests).toBe(0);
  } finally { globalThis.fetch = realFetch; }
});

test.each([["en", "member", "you"], ["uk", "учасник", "ви"]] as const)(
  "a decision answered by a member keeps the recorded actor in %s", (locale, member, owner) => {
    setLocale(locale);
    const question = { stageId: "review", expectedRevision: "r", attempt: 1, nextAttempt: 2, question: "Format?", answer: "Text" };
    const pipeline: Pipeline = { ...laneA, decisionAnswers: [
      { ...question, at: at(1), clientRequestId: "first", actor: { kind: "member", memberId: "m_member" } },
      { ...question, at: at(2), clientRequestId: "second", actor: { kind: "operator" } },
    ] };
    const entries = taskChronology({ pipelines: [pipeline], taskCreatedAt: at(-1), past: [], cleared: [], seatConversationIds: [] });
    const host = document.createElement("div");
    document.body.append(host);
    mounted = createRoot(host);
    flushSync(() => mounted!.render(<TaskChronology entries={entries} pipelines={[pipeline]} nowMs={T0 + 200 * 60_000} onOpen={() => undefined} />));
    expect(entry(host, "a:answer:first")?.textContent).toContain("· " + member);
    expect(entry(host, "a:answer:second")?.textContent).toContain("· " + owner);
  });
