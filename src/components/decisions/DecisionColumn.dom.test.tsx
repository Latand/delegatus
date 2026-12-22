import { afterEach, expect, test } from "bun:test";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";
import type { OperatorDecisionView, PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import type { ToolEvent } from "@/components/feed/parse";

const dom = new Window({ url: "http://localhost/" });
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  Element: dom.Element,
  HTMLElement: dom.HTMLElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  MouseEvent: dom.MouseEvent,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MutationObserver: dom.MutationObserver,
  localStorage: dom.localStorage,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (run: FrameRequestCallback) => setTimeout(() => run(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const DecisionColumn = await import("./DecisionColumn");
const { setLocale } = await import("@/lib/i18n");
const { DecisionRecord } = await import("./DecisionCard");
const { DecisionList, DecisionStripLine } = DecisionColumn;
const { DecisionPointer, decisionPointerOf, setDecisionRecordPollForTests } = await import("./DecisionPointer");
const { openOperatorDecisions, resetDecisionSurfacesForTests, useDecisionSheet, useDecisionSurface } = await import("./decisionSurface");
const { resetDecisionDraftsForTests, reloadDecisionDraftsForTests } = await import("@/components/prototypeReview/decisionDrafts");
const { publishPrototypeNotices, resetPrototypeReviewStoreForTests } = await import("@/components/prototypeReview/prototypeReviewStore");

const SEAT = `pr_${"a".repeat(32)}`;
const TASK = `pr_${"b".repeat(32)}`;
const media = (id: string, url: string | null) => ({ id: id.repeat(64), mime: "image/png" as const, bytes: 8, available: url !== null, url });
function seatDecision(extra: Partial<OperatorDecisionView> = {}): OperatorDecisionView {
  return { id: SEAT, title: "Deploy tonight?", taskId: null, project: "project-a", createdAt: "2026-10-11T14:42:00.000Z", source: { conversationId: "conversation_seat" }, variants: [],
    questions: [
      { id: "when", text: "When do we deploy?", options: [{ label: "Now", recommended: true }, { label: "Tonight" }] },
      { id: "why", text: "Anything else?", other: true, options: [{ label: "No", recommended: true }, { label: "Wait for CI" }] },
    ], ...extra };
}
function taskDecision(): OperatorDecisionView {
  return { id: TASK, title: "Update window", taskId: "task-1", taskTitle: "Self-update window", project: "project-a", createdAt: "2026-10-11T14:20:00.000Z", source: { conversationId: "conversation_lane" },
    variants: [{ number: 1, name: "List", description: "By project.", frames: [{ image: media("1", "/api/image?taskId=task-1&prototype=x&media=1"), caption: "" }], videos: [] },
      { number: 2, name: "Summary", description: "Short.", frames: [{ image: media("2", null), caption: "" }], videos: [] }],
    questions: [{ id: "variant", text: "Which variant?", options: [{ label: "1 — List", recommended: true }, { label: "2 — Summary" }] }] };
}

let root: Root | null = null;
const realFetch = globalThis.fetch;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  setLocale("en");
  globalThis.fetch = realFetch;
  resetDecisionSurfacesForTests();
  resetDecisionDraftsForTests();
  resetPrototypeReviewStoreForTests();
  setDecisionRecordPollForTests(null);
  dom.document.body.innerHTML = "";
});
async function render(node: React.ReactNode) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => root!.render(node));
  return host as unknown as HTMLElement;
}
const click = async (element: Element | null) => { expect(element).not.toBeNull(); await act(async () => (element as HTMLElement).click()); };

test("the Decisions tab and the strip count the waiting forms and leave out an answer whose delivery is stuck", async () => {
  const notice: PrototypeReviewNotice = { id: `prototype:${SEAT}`, project: "project-a", taskId: null, reviewId: SEAT,
    title: "Deploy tonight?", createdAt: "2026-10-11T14:42:00.000Z", target: { kind: "seat-decision", project: "project-a", reviewId: SEAT } };
  const stuck: PrototypeReviewNotice = { ...notice, id: "prototype:pr_stuck", reviewId: "pr_stuck", title: "Move the release?", undelivered: true,
    target: { kind: "seat-decision", project: "project-a", reviewId: "pr_stuck" } };
  function Counts() {
    const count = DecisionColumn.useOpenDecisionCount("project-a");
    return <><output>{count}</output><DecisionStripLine count={count} onOpen={() => {}} />
      <DecisionColumn.DecisionTabs count={count} tab="decisions" onTab={() => {}} /></>;
  }
  publishPrototypeNotices([notice, { ...notice, id: "other", project: "project-b" }]);
  const host = await render(<Counts />);
  expect(host.querySelector("output")!.textContent).toBe("1");
  expect(host.querySelector("[data-decision-strip]")!.getAttribute("data-decision-strip")).toBe("1");
  expect(host.querySelector("[data-decision-tab-count]")!.textContent).toBe("1");
  /* The same form answered and stuck in delivery: nothing waits, so no badge and no strip. */
  await act(async () => publishPrototypeNotices([{ ...notice, undelivered: true }]));
  expect(host.querySelector("output")!.textContent).toBe("0");
  expect(host.querySelector("[data-decision-strip]")).toBeNull();
  expect(host.querySelector("[data-decision-tab-count]")).toBeNull();
  /* A stuck answer beside a waiting form: the waiting one alone counts. */
  await act(async () => publishPrototypeNotices([stuck, notice]));
  expect(host.querySelector("output")!.textContent).toBe("1");
  expect(host.querySelector("[data-decision-strip]")!.getAttribute("data-decision-strip")).toBe("1");
  expect(host.querySelector("[data-decision-tab-count]")!.textContent).toBe("1");
});

test("an answer whose delivery is stuck counts nothing, leaves «Needs you», and stands with Retry among the saved answers", async () => {
  publishPrototypeNotices([{ id: `prototype:${SEAT}`, project: "project-a", taskId: null, reviewId: SEAT, title: "Deploy tonight?",
    createdAt: "2026-10-11T14:42:00.000Z", undelivered: true, target: { kind: "seat-decision", project: "project-a", reviewId: SEAT } }]);
  const held = seatDecision({ decision: { chosen: [], comment: "", answers: [{ questionId: "when", options: [0] }, { questionId: "why", options: [0] }], at: "2026-10-16T08:00:00Z", delivery: { state: "failed", retryable: true } } });
  globalThis.fetch = (async () => new Response(JSON.stringify({ project: "project-a", decisions: [held] }))) as unknown as typeof fetch;
  function Column() {
    const count = DecisionColumn.useOpenDecisionCount("project-a");
    return <><output>{count}</output><DecisionColumn.DecisionTabs count={count} tab="decisions" onTab={() => {}} />
      <DecisionList project="project-a" initial={[held]} /><DecisionList project="project-a" initial={[held]} records /></>;
  }
  const host = await render(<Column />);
  expect(host.querySelector("output")!.textContent).toBe("0");
  expect(host.querySelector("[data-decision-tab-count]")).toBeNull();
  /* «Needs you» lists the same set it counts: nothing. */
  const needs = host.querySelector("[data-decision-list]")!;
  expect(needs.getAttribute("data-decision-list")).toBe("0");
  expect(needs.querySelector("[data-decision-list-empty]")).not.toBeNull();
  expect(needs.querySelector("[data-decision-card]")).toBeNull();
  /* The record and its Retry stand in the saved answers. */
  const saved = host.querySelector("[data-decision-records]")!;
  expect(saved.getAttribute("data-decision-records")).toBe("1");
  expect(saved.querySelector('[data-decision-card="answered"] [data-decision-delivery="failed"]')).not.toBeNull();
  expect(host.querySelectorAll("[data-decision-retry]")).toHaveLength(1);
});

test("the saved answers draw nothing while no record is held, and only the records when forms wait beside them", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ project: "project-a", decisions: [] }))) as unknown as typeof fetch;
  const empty = await render(<DecisionList project="project-a" initial={[seatDecision()]} records />);
  expect(empty.querySelector("[data-decision-records]")).toBeNull();
  expect(empty.textContent).toBe("");
  await act(async () => { root?.unmount(); });
  root = null;
  const mixed = await render(<DecisionList project="project-a" initial={[seatDecision(), { ...failedRecord(), id: "pr_saved" }]} records />);
  expect(mixed.querySelector("[data-decision-records]")!.getAttribute("data-decision-records")).toBe("1");
  expect(mixed.querySelector('[data-decision-card="open"]')).toBeNull();
  expect(mixed.querySelector('[data-decision-card="answered"]')).not.toBeNull();
});

test("rejecting variants in a decision form requires corrections and keeps the rejected draft after a refused write", async () => {
  const posts: unknown[] = [];
  let refuse = true;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    posts.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(refuse ? { error: "try again" } : { project: "project-a", decisions: [] }), { status: refuse ? 409 : 200 });
  }) as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[taskDecision()]} />);
  await click(host.querySelector("[data-decision-reject]"));
  expect(host.querySelector<HTMLButtonElement>("[data-decision-send]")!.disabled).toBe(true);
  const field = host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!;
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find(key => key.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value: "Simplify every frame." } }); });
  await click(host.querySelector("[data-decision-send]"));
  expect(host.querySelector("[data-decision-error]")?.textContent).toContain("try again");
  expect(host.querySelector("[data-decision-reject]")?.getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("Simplify every frame.");
  refuse = false;
  await click(host.querySelector("[data-decision-send]"));
  expect(posts).toHaveLength(2);
  expect(posts[0]).toEqual(posts[1]);
  expect(posts[1]).toMatchObject({ reject: true, chosen: [], comment: "Simplify every frame." });
});

test("a refusal under the button is brought into the visible area of its scroller", async () => {
  const shown: unknown[] = [];
  const proto = (globalThis as unknown as { Element: { prototype: { scrollIntoView?: unknown } } }).Element.prototype;
  const before = proto.scrollIntoView;
  proto.scrollIntoView = function (this: Element, options: unknown) { shown.push([this.hasAttribute("data-decision-error"), options]); };
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "try again" }), { status: 409 })) as unknown as typeof fetch;
    const host = await render(<DecisionList project="project-a" initial={[taskDecision()]} />);
    await click(host.querySelector("[data-decision-reject]"));
    const field = host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!;
    const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find(key => key.startsWith("__reactProps$"))!]!;
    await act(async () => { props.onChange({ target: { value: "Simplify every frame." } }); });
    shown.length = 0;
    await click(host.querySelector("[data-decision-send]"));
    expect(host.querySelector("[data-decision-error]")).not.toBeNull();
    expect(shown).toContainEqual([true, { block: "nearest" }]);
  } finally { proto.scrollIntoView = before; }
});

test("one decision stands open as its form with the recommended answers chosen; one click and «Відповісти» answer it, and it leaves the column", async () => {
  const posts: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    posts.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ project: "project-a", decisions: [taskDecision()] }), { status: 200 });
  }) as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[seatDecision(), taskDecision()]} />);
  const card = host.querySelector(`[data-decision-card="open"][data-decision-review="${SEAT}"]`)!;
  expect(card).not.toBeNull();
  expect(host.querySelector(`[data-decision-row="${TASK}"]`)).not.toBeNull();
  expect(card.querySelector('[data-prototype-option="when:0"]')!.getAttribute("aria-checked")).toBe("true");
  expect(card.querySelector('[data-prototype-option="why:0"]')!.getAttribute("aria-checked")).toBe("true");
  await click(card.querySelector('[data-prototype-option="when:1"]'));
  expect(card.querySelector('[data-prototype-option="when:1"]')!.getAttribute("aria-checked")).toBe("true");
  await click(card.querySelector("[data-decision-send]"));
  expect(posts).toEqual([{ project: "project-a", reviewId: SEAT, chosen: [], comment: "", answers: [{ questionId: "when", options: [1] }, { questionId: "why", options: [0] }] }]);
  expect(host.querySelector(`[data-decision-review="${SEAT}"]`)).toBeNull();
  /* The next decision opens as the form, with its numbered frames. */
  const next = host.querySelector(`[data-decision-card="open"][data-decision-review="${TASK}"]`)!;
  expect(next.querySelector('[data-decision-thumb="1"]')).not.toBeNull();
  expect(next.querySelectorAll("[data-decision-thumbs] figure")).toHaveLength(2);
});

for (const touch of [false, true]) {
  test(`a seat's round with prototypes opens its full frames in the viewer over the form, and the form keeps its draft${touch ? " (phone)" : ""}`, async () => {
    const seatRound = seatDecision({ variants: taskDecision().variants.map((variant, at) => ({ ...variant, frames: [{ image: { ...media("2", "/api/image?prototype=seat&media=2"), source: at ? { kind: "external" as const } : undefined }, caption: "Wide" }] })) });
    const host = await render(<DecisionList project="project-a" initial={[seatRound]} touch={touch} />);
    const card = host.querySelector(`[data-decision-card="open"][data-decision-review="${SEAT}"]`)!;
    expect(card.querySelectorAll("[data-decision-thumb-open]")).toHaveLength(2);
    const captions = card.querySelectorAll("[data-decision-thumbs] figure [data-material-source]");
    expect(Array.from(captions, line => line.textContent)).toEqual(["Source not recorded", "External material"]);
    expect(card.querySelectorAll("[data-decision-open-prototypes]")).toHaveLength(touch ? 0 : 1);
    await click(card.querySelector('[data-prototype-option="when:1"]'));
    await click(card.querySelector('[data-decision-thumb-open="2"]'));
    const viewer = host.ownerDocument.body.querySelector('[role="dialog"][aria-modal="true"]')!;
    expect(viewer).not.toBeNull();
    expect(viewer.getAttribute("aria-label")).toBe("2 · Summary — Wide");
    expect(viewer.querySelector("[data-material-source]")?.textContent).toBe("External material");
    expect(viewer.querySelector('img[src="/api/image?prototype=seat&media=2"]')).not.toBeNull();
    expect(viewer.querySelector("[data-lightbox-position]")?.textContent).toBe("2 / 2");
    await click(viewer.querySelector('[data-lightbox-step="previous"]'));
    expect(host.ownerDocument.body.querySelector('[role="dialog"][aria-modal="true"]')!.getAttribute("aria-label")).toBe("1 · List — Wide");
    expect(viewer.querySelector("[data-material-source]")?.textContent).toBe("Source not recorded");
    await click(host.ownerDocument.body.querySelector(`[role="dialog"][aria-modal="true"] button[aria-label="Close"]`));
    expect(host.ownerDocument.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    const form = host.querySelector(`[data-decision-card="open"][data-decision-review="${SEAT}"]`)!;
    expect(form.querySelector('[data-prototype-option="when:1"]')!.getAttribute("aria-checked")).toBe("true");
    if (!touch) {
      await click(form.querySelector("[data-decision-open-prototypes]"));
      expect(host.ownerDocument.body.querySelector('[role="dialog"][aria-modal="true"]')!.getAttribute("aria-label")).toBe("1 · List — Wide");
    }
  });
}

test("«Інше» asks for the comment before the answer can go, and a refusal brings the form back with the reason", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "the seat is busy" }), { status: 409 })) as unknown as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  await click(host.querySelector('[data-prototype-other="why"]'));
  const send = host.querySelector<HTMLButtonElement>("[data-decision-send]")!;
  expect(send.disabled).toBe(true);
  const field = host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!;
  /* happy-dom's textarea does not feed React's value tracker, so the field's
     own change handler is called with what the operator typed. */
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find((key) => key.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value: "After the batch" } }); });
  expect(send.disabled).toBe(false);
  await click(send);
  expect(host.querySelector(`[data-decision-review="${SEAT}"]`)).not.toBeNull();
  expect(host.querySelector("[data-decision-error]")?.textContent).toContain("the seat is busy");
});

/** What the operator typed into the comment, through the field's own change handler. */
async function typeComment(host: HTMLElement, value: string) {
  const field = host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!;
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find((key) => key.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value } }); });
}
const checked = (host: HTMLElement, selector: string) => host.querySelector(selector)?.getAttribute("aria-checked");

for (const refusal of ["409", "network"] as const) {
  test(`a ${refusal} refusal that lands after the form left brings it back as the operator left it, and the second press sends the same answer`, async () => {
    const posts: unknown[] = [];
    let release: (() => void) | null = null;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      /* The refusal waits past React's next render, so the form is gone when it lands. */
      await new Promise<void>((resolve) => { release = resolve; });
      if (refusal === "network") throw new TypeError("network down");
      return new Response(JSON.stringify({ error: "the seat is busy" }), { status: 409 });
    }) as typeof fetch;
    const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
    await click(host.querySelector('[data-prototype-option="when:1"]'));
    await click(host.querySelector('[data-prototype-other="why"]'));
    await typeComment(host, "After the batch");
    await click(host.querySelector("[data-decision-send]"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(host.querySelector(`[data-decision-review="${SEAT}"]`)).toBeNull();
    await act(async () => { release!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(host.querySelector(`[data-decision-card="open"][data-decision-review="${SEAT}"]`)).not.toBeNull();
    expect(checked(host, '[data-prototype-option="when:1"]')).toBe("true");
    expect(checked(host, '[data-prototype-option="when:0"]')).toBe("false");
    expect(checked(host, '[data-prototype-other="why"]')).toBe("true");
    expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("After the batch");
    expect(host.querySelector("[data-decision-error]")?.textContent).toContain(refusal === "network" ? "network down" : "the seat is busy");
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ project: "project-a", decisions: [] }), { status: 200 });
    }) as typeof fetch;
    await click(host.querySelector("[data-decision-send]"));
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    expect(posts[0]).toEqual({ project: "project-a", reviewId: SEAT, chosen: [], comment: "After the batch", answers: [{ questionId: "when", options: [1] }, { questionId: "why", options: [], other: true }] });
    expect(host.querySelector("[data-decision-list-empty]")).not.toBeNull();
  });
}

const KEY = (id: string) => `llv.prototypeReview.draft:${id}`;
const stored = (id: string) => dom.localStorage.getItem(KEY(id));

test("a refused answer survives a reload: the form comes back from this browser's storage with the choice and the exact words", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "prototype review is unavailable" }), { status: 503 })) as unknown as typeof fetch;
  let host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  await click(host.querySelector('[data-prototype-option="when:1"]'));
  await click(host.querySelector('[data-prototype-other="why"]'));
  await typeComment(host, "  After the\nbatch ");
  await click(host.querySelector("[data-decision-send]"));
  expect(host.querySelector("[data-decision-error]")?.textContent).toContain("prototype review is unavailable");
  expect(JSON.parse(stored(SEAT)!)).toMatchObject({ comment: "  After the\nbatch ", taskId: null, project: "project-a" });
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  /* A new page: module memory is gone, storage stays. */
  reloadDecisionDraftsForTests();
  host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("  After the\nbatch ");
  expect(checked(host, '[data-prototype-option="when:1"]')).toBe("true");
  expect(checked(host, '[data-prototype-other="why"]')).toBe("true");
  expect(host.querySelector("[data-decision-error]")).toBeNull();
});

test("words typed in the open form survive opening another row and coming back, with no press on «Відповісти»", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision(), taskDecision()]} />);
  await click(host.querySelector('[data-prototype-option="when:1"]'));
  await typeComment(host, "Not before CI.");
  await click(host.querySelector(`[data-decision-row="${TASK}"]`));
  expect(host.querySelector(`[data-decision-card="open"][data-decision-review="${TASK}"]`)).not.toBeNull();
  expect(host.querySelector(`[data-decision-row="${SEAT}"]`)).not.toBeNull();
  /* The task's own form starts clean: the seat's words are not applied to another round. */
  expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("");
  expect(checked(host, '[data-prototype-option="variant:0"]')).toBe("true");
  await click(host.querySelector(`[data-decision-row="${SEAT}"]`));
  expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("Not before CI.");
  expect(checked(host, '[data-prototype-option="when:1"]')).toBe("true");
});

const LATE = `pr_${"c".repeat(32)}`;
const lateDecision = () => seatDecision({ id: LATE, title: "Which account tonight?", createdAt: "2026-10-11T15:05:00.000Z" });
const listed = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-decision-row], [data-decision-card]")].map((node) => node.dataset.decisionRow ?? node.dataset.decisionReview);

test("the newest decision is listed first and stands open; the read's oldest-first order and equal times are turned over", () => {
  const { decisionsByDeadline } = DecisionColumn;
  const early = taskDecision(); const late = seatDecision();
  expect(decisionsByDeadline([early, late]).map((decision) => decision.id)).toEqual([SEAT, TASK]);
  expect(decisionsByDeadline([late, early]).map((decision) => decision.id)).toEqual([SEAT, TASK]);
  const twin = seatDecision({ id: LATE, createdAt: late.createdAt });
  expect(decisionsByDeadline([early, late, twin]).map((decision) => decision.id)).toEqual([LATE, SEAT, TASK]);
  /* The two clocks the server writes compare as moments, whatever their spelling. */
  expect(decisionsByDeadline([seatDecision({ createdAt: "2026-10-11T14:42:00Z" }), lateDecision()]).map((decision) => decision.id)).toEqual([LATE, SEAT]);
});

for (const touch of [false, true]) test(`the column and the phone's sheet list the newest first and open it when nothing is picked${touch ? " (phone)" : ""}`, async () => {
  const host = await render(<DecisionList project="project-a" touch={touch} initial={[taskDecision(), seatDecision(), lateDecision()]} />);
  expect(listed(host)).toEqual([LATE, SEAT, TASK]);
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(LATE);
  expect(host.querySelector("[data-decision-list]")?.getAttribute("data-decision-expanded")).toBe(LATE);
});

test("the open form's header folds it back to its row, answers nothing, keeps its words, and the row opens it again", async () => {
  const posts: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { posts.push(init?.body ?? null); return new Response("{}", { status: 500 }); }) as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[seatDecision(), taskDecision()]} />);
  await click(host.querySelector('[data-prototype-option="when:1"]'));
  await typeComment(host, "Not before CI.");
  const fold = host.querySelector<HTMLButtonElement>(`[data-decision-review="${SEAT}"] header > [data-decision-collapse]`)!;
  expect(fold.tagName).toBe("BUTTON");
  expect(fold.getAttribute("type")).toBe("button");
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  expect(fold.getAttribute("aria-label")).toBe("Collapse «Deploy tonight?»");
  expect(fold.querySelector("[data-decision-title]")?.textContent).toBe("Deploy tonight?");
  await click(fold);
  expect(host.querySelector("[data-decision-card]")).toBeNull();
  expect(listed(host)).toEqual([SEAT, TASK]);
  expect(host.querySelector("[data-decision-list]")?.getAttribute("data-decision-expanded")).toBe("");
  const row = host.querySelector<HTMLElement>(`[data-decision-row="${SEAT}"]`)!;
  expect(row.getAttribute("aria-expanded")).toBe("false");
  /* The keyboard stays on the decision it folded. */
  expect(dom.document.activeElement as unknown).toBe(row);
  expect(posts).toEqual([]);
  await click(row);
  const back = host.querySelector(`[data-decision-card="open"][data-decision-review="${SEAT}"]`)!;
  expect(back).not.toBeNull();
  expect(dom.document.activeElement as unknown).toBe(back.querySelector("[data-decision-collapse]"));
  expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("Not before CI.");
  expect(checked(host, '[data-prototype-option="when:1"]')).toBe("true");
  expect(posts).toEqual([]);
});

test("a folded column stays folded while reads add and keep decisions, until the operator opens one", async () => {
  let decisions = [taskDecision(), seatDecision()];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") throw new Error("folding never answers");
    return new Response(JSON.stringify({ project: "project-a", decisions }), { status: 200 });
  }) as typeof fetch;
  const read = async () => { await act(async () => { window.dispatchEvent(new dom.Event("llv:tasks-changed") as unknown as Event); await new Promise((resolve) => setTimeout(resolve, 10)); }); };
  const host = await render(<DecisionList project="project-a" />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(SEAT);
  await click(host.querySelector(`[data-decision-review="${SEAT}"] [data-decision-collapse]`));
  decisions = [taskDecision(), seatDecision(), lateDecision()];
  await read();
  expect(listed(host)).toEqual([LATE, SEAT, TASK]);
  expect(host.querySelector("[data-decision-card]")).toBeNull();
  await click(host.querySelector(`[data-decision-row="${TASK}"]`));
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(TASK);
});

test("a newer decision read while the default form is being answered lists first as a row; the form stays open and focused until it leaves", async () => {
  let decisions = [seatDecision()];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") throw new Error("a read never answers");
    return new Response(JSON.stringify({ project: "project-a", decisions }), { status: 200 });
  }) as typeof fetch;
  const read = async () => { await act(async () => { window.dispatchEvent(new dom.Event("llv:tasks-changed") as unknown as Event); await new Promise((resolve) => setTimeout(resolve, 10)); }); };
  const host = await render(<DecisionList project="project-a" />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(SEAT);
  await typeComment(host, "Not before CI.");
  const field = host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!;
  field.focus();
  expect(dom.document.activeElement as unknown).toBe(field);
  decisions = [seatDecision(), lateDecision()];
  await read();
  expect(listed(host)).toEqual([LATE, SEAT]);
  expect(host.querySelector(`[data-decision-row="${LATE}"]`)).not.toBeNull();
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(SEAT);
  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("Not before CI.");
  expect(dom.document.activeElement as unknown).toBe(field);
  /* A form the operator opened from its row holds the same way. */
  decisions = [taskDecision(), seatDecision(), lateDecision()];
  await read();
  await click(host.querySelector(`[data-decision-row="${TASK}"]`));
  decisions = [taskDecision(), seatDecision(), lateDecision(), seatDecision({ id: `pr_${"f".repeat(32)}`, createdAt: "2026-10-11T15:30:00.000Z" })];
  await read();
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(TASK);
  /* Once the shown form leaves the read, the newest opens. */
  decisions = [seatDecision(), lateDecision(), seatDecision({ id: `pr_${"f".repeat(32)}`, createdAt: "2026-10-11T15:30:00.000Z" })];
  await read();
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(`pr_${"f".repeat(32)}`);
});

test("a request for a form opens it again after the operator folded the column", async () => {
  const draw = (focus: { reviewId?: string; nonce: number } | null) => <DecisionList project="project-a" focus={focus} initial={[seatDecision(), taskDecision(), lateDecision()]} />;
  const host = await render(draw({ reviewId: TASK, nonce: 1 }));
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(TASK);
  await click(host.querySelector(`[data-decision-review="${TASK}"] [data-decision-collapse]`));
  expect(host.querySelector("[data-decision-card]")).toBeNull();
  /* The same request drawn again is not a new one. */
  await act(async () => root!.render(draw({ reviewId: TASK, nonce: 1 })));
  expect(host.querySelector("[data-decision-card]")).toBeNull();
  await act(async () => root!.render(draw({ reviewId: TASK, nonce: 2 })));
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(TASK);
  await click(host.querySelector(`[data-decision-review="${TASK}"] [data-decision-collapse]`));
  await act(async () => root!.render(draw({ reviewId: SEAT, nonce: 3 })));
  expect(host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review")).toBe(SEAT);
});

test("an answer's record in the column folds to its row as well; the feed's record has nothing to fold", async () => {
  const held = seatDecision({ decision: { chosen: [], comment: "Keep the recommendation.", answers: [{ questionId: "when", options: [0] }, { questionId: "why", options: [0] }], at: "2026-10-16T08:00:00Z", delivery: { state: "failed", retryable: true } } });
  globalThis.fetch = (async () => new Response(JSON.stringify({ project: "project-a", decisions: [] }))) as unknown as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[held]} records />);
  const fold = host.querySelector('[data-decision-card="answered"] header > [data-decision-collapse]')!;
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  expect(fold.getAttribute("aria-label")).toBe("Collapse «Deploy tonight?»");
  await click(fold);
  expect(host.querySelector("[data-decision-card]")).toBeNull();
  expect(host.querySelector(`[data-decision-row="${SEAT}"] [data-decision-delivery="failed"]`)).not.toBeNull();
  await click(host.querySelector(`[data-decision-row="${SEAT}"]`));
  expect(host.querySelector('[data-decision-card="answered"]')).not.toBeNull();
  const { DecisionRecord } = await import("./DecisionCard");
  await act(async () => root!.render(<DecisionRecord decision={held} />));
  expect(host.querySelector('[data-decision-card="answered"]')).not.toBeNull();
  expect(host.querySelector("[data-decision-collapse]")).toBeNull();
});

test("a form unmounted before «Відповісти» comes back from storage, and a form left as it opened stores nothing", async () => {
  let host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  expect(stored(SEAT)).toBeNull();
  await typeComment(host, "Later.");
  expect(stored(SEAT)).not.toBeNull();
  await typeComment(host, "");
  expect(stored(SEAT)).toBeNull();
  await typeComment(host, "Later.");
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("Later.");
});

test("a saved answer removes the stored draft, and the same round opens clean next time", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ project: "project-a", decisions: [] }), { status: 200 })) as unknown as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  await typeComment(host, "Go ahead.");
  expect(stored(SEAT)).not.toBeNull();
  await click(host.querySelector("[data-decision-send]"));
  expect(host.querySelector("[data-decision-list-empty]")).not.toBeNull();
  expect(stored(SEAT)).toBeNull();
});

test("a stored draft whose questions do not match the round falls back to the recommended answers and keeps the words", async () => {
  dom.localStorage.setItem(KEY(SEAT), JSON.stringify({ v: 1, reviewId: SEAT, taskId: null, project: "project-a", updatedAt: Date.now(), reject: false, chosen: [], comment: "Old words",
    answers: [{ questionId: "another", options: [1] }, { questionId: "why", options: [1] }] }));
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  expect(checked(host, '[data-prototype-option="when:0"]')).toBe("true");
  expect(checked(host, '[data-prototype-option="why:0"]')).toBe("true");
  expect(host.querySelector<HTMLTextAreaElement>("[data-decision-comment]")!.value).toBe("Old words");
});

test("a read that shows the seat's round gone drops its draft; a failed read never does", async () => {
  dom.localStorage.setItem(KEY(SEAT), JSON.stringify({ v: 1, reviewId: SEAT, taskId: null, project: "project-a", updatedAt: Date.now(), reject: false, chosen: [], comment: "Words", answers: [{ questionId: "when", options: [1] }, { questionId: "why", options: [0] }] }));
  let mode: "down" | "gone" | "waiting" = "down";
  globalThis.fetch = (async () => {
    if (mode === "down") return new Response(JSON.stringify({ error: "prototype review is unavailable" }), { status: 503 });
    return new Response(JSON.stringify({ project: "project-a", decisions: mode === "waiting" ? [seatDecision()] : [] }), { status: 200 });
  }) as unknown as typeof fetch;
  const read = async () => { await act(async () => { window.dispatchEvent(new dom.Event("llv:tasks-changed") as unknown as Event); await new Promise((resolve) => setTimeout(resolve, 10)); }); };
  await render(<DecisionList project="project-a" />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  expect(stored(SEAT)).not.toBeNull();
  mode = "waiting"; await read();
  expect(stored(SEAT)).not.toBeNull();
  mode = "down"; await read();
  expect(stored(SEAT)).not.toBeNull();
  mode = "gone"; await read();
  expect(stored(SEAT)).toBeNull();
});

test("an empty column says nothing waits", async () => {
  const host = await render(<DecisionList project="project-a" initial={[]} />);
  expect(host.querySelector("[data-decision-list-empty]")).not.toBeNull();
});

test("the strip line counts the waiting decisions and is absent with none", async () => {
  let opened = 0;
  const host = await render(<><DecisionStripLine count={3} onOpen={() => opened++} /><DecisionStripLine count={0} onOpen={() => opened++} /></>);
  expect(host.querySelectorAll("[data-decision-strip]")).toHaveLength(1);
  await click(host.querySelector('[data-decision-strip="3"]'));
  expect(opened).toBe(1);
});

test("a request opens the project's column where one stands, else the sheet", async () => {
  const seen: unknown[] = [];
  let sheet: unknown = null;
  function Panel({ active }: { active: boolean }) {
    useDecisionSurface("project-a", active, (request) => seen.push(request));
    const opened = useDecisionSheet();
    useEffect(() => { sheet = opened; });
    return null;
  }
  await render(<Panel active />);
  await act(async () => openOperatorDecisions({ project: "project-a", reviewId: SEAT }));
  expect(seen).toEqual([{ project: "project-a", reviewId: SEAT }]);
  expect(sheet).toBeNull();
  await act(async () => openOperatorDecisions({ project: "project-b" }));
  expect(sheet).toEqual({ project: "project-b" });
});

function publishCall(result: Record<string, unknown> | null, status: ToolEvent["status"] = "ok"): ToolEvent {
  return { kind: "tool", id: "call", ts: "2026-10-11T14:42:00.000Z", srcCall: 0, family: "mcp", tool: "mcp__viewer__publish_prototype_review", icon: "plug", summary: "", chips: [], status, statusLabel: "", outputPreview: "", outputTruncated: false, open: false,
    mcp: { serverName: "viewer", toolName: "publish_prototype_review", args: { title: "Deploy tonight?" }, result } } as unknown as ToolEvent;
}

test("the seat's publication draws a pointer only when its result names the round and the project", () => {
  expect(decisionPointerOf(publishCall({ reviewId: SEAT, taskId: null, project: "project-a" }))).toEqual({ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" });
  expect(decisionPointerOf(publishCall({ reviewId: SEAT, taskId: null }))).toBeNull();
  expect(decisionPointerOf(publishCall({ error: "refused" }, "err"))).toBeNull();
  expect(decisionPointerOf(publishCall(null))).toBeNull();
});

test("the pointer points at the column while the decision waits, and becomes the answer's record once answered", async () => {
  const notice: PrototypeReviewNotice = { id: `prototype:${SEAT}`, project: "project-a", taskId: null, reviewId: SEAT, title: "Deploy tonight?", asks: "questions", createdAt: "2026-10-11T14:42:00.000Z", target: { kind: "seat-decision", project: "project-a", reviewId: SEAT } };
  publishPrototypeNotices([notice]);
  const reads: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    reads.push(String(url));
    return new Response(JSON.stringify({ project: "project-a", decisions: [], round: seatDecision({ decision: { chosen: [], answers: [{ questionId: "when", options: [1] }, { questionId: "why", options: [], other: true }], comment: "After the batch", at: "2026-10-11T14:46:00.000Z", delivery: { state: "sent", retryable: false } } }) }), { status: 200 });
  }) as typeof fetch;
  const opened: unknown[] = [];
  function Seat() { useDecisionSurface("project-a", true, (request) => opened.push(request)); return null; }
  const host = await render(<><Seat /><DecisionPointer target={{ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" }} /></>);
  expect(reads).toEqual([]);
  await click(host.querySelector("[data-decision-pointer-open]"));
  expect(opened).toEqual([{ project: "project-a", reviewId: SEAT }]);
  await act(async () => { publishPrototypeNotices([]); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(reads).toEqual([`/api/projects/decisions?project=project-a&review=${SEAT}`]);
  const record = host.querySelector('[data-decision-card="answered"]')!;
  expect(record).not.toBeNull();
  expect(record.querySelector('[data-decision-delivery="sent"]')).not.toBeNull();
  expect(record.textContent).toContain("Tonight");
  expect(record.querySelector("[data-decision-record-comment]")?.textContent).toBe("After the batch");
});

for (const state of ["failed", "uncertain", "no-orchestrator"] as const) {
  test(`a ${state} answer's record sends the saved answer again from the feed, once, and the action leaves once it is delivered`, async () => {
    const answered = (delivery: { state: "sent" | typeof state; retryable: boolean }) => seatDecision({ decision: { chosen: [], answers: [{ questionId: "when", options: [1] }, { questionId: "why", options: [0] }], comment: "", at: "2026-10-11T14:46:00.000Z", delivery } });
    let round = answered({ state, retryable: true });
    const calls: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (init?.method === "POST") {
        round = answered({ state: "sent", retryable: false });
        return new Response(JSON.stringify({ project: "project-a", decisions: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ project: "project-a", decisions: [], round }), { status: 200 });
    }) as typeof fetch;
    const host = await render(<DecisionPointer target={{ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" }} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(host.querySelector(`[data-decision-delivery="${state}"]`)).not.toBeNull();
    const retry = host.querySelectorAll("[data-decision-retry]");
    expect(retry).toHaveLength(1);
    expect(retry[0]!.textContent).toBe(state === "no-orchestrator" ? "Send now" : "Send again");
    await click(retry[0]!);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(calls.filter((call) => call.body)).toEqual([{ url: "/api/projects/decisions", body: { project: "project-a", reviewId: SEAT, retry: true } }]);
    expect(host.querySelector('[data-decision-delivery="sent"]')).not.toBeNull();
    expect(host.querySelector("[data-decision-retry]")).toBeNull();
  });
}

const settle = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const recordAt = (state: "pending" | "uncertain" | "failed" | "no-orchestrator" | "sent") => seatDecision({ decision: { chosen: [], answers: [{ questionId: "when", options: [0] }, { questionId: "why", options: [0] }], comment: "", at: "2026-10-11T14:46:00.000Z", delivery: { state, retryable: state !== "sent" } } });

for (const [name, answers] of [
  ["a failed answer that the worker recovers", [{ state: "failed" }, { state: "uncertain" }, { state: "sent" }]],
  ["an answer waiting for a seat that the worker finds", [{ state: "no-orchestrator" }, { state: "pending" }, { state: "sent" }]],
  ["a pending answer that turns uncertain", [{ state: "pending" }, { state: "uncertain" }, { state: "sent" }]],
  ["a read the server could not answer, or one that never arrived,", [{ status: 503 }, { thrown: true }, { status: 409 }, { state: "sent" }]],
] as const) {
  test(`${name} keeps the record reading until the receipt says sent, and the retry leaves without a second send`, async () => {
    setDecisionRecordPollForTests(1);
    const calls: Array<{ method: string }> = [];
    let at = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET" });
      const answer: { state?: "pending" | "uncertain" | "failed" | "no-orchestrator" | "sent"; status?: number; thrown?: true } = answers[Math.min(at++, answers.length - 1)]!;
      if (answer.thrown) throw new TypeError("offline");
      if (answer.status) return new Response(JSON.stringify({ error: "prototype decision is busy" }), { status: answer.status });
      return new Response(JSON.stringify({ project: "project-a", decisions: [], round: recordAt(answer.state!) }), { status: 200 });
    }) as typeof fetch;
    const host = await render(<DecisionPointer target={{ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" }} />);
    for (let wait = 0; wait < 40 && !host.querySelector('[data-decision-delivery="sent"]'); wait++) await settle(5);
    expect(host.querySelector('[data-decision-delivery="sent"]')).not.toBeNull();
    expect(host.querySelector("[data-decision-retry]")).toBeNull();
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls).toHaveLength(answers.length);
    await settle(20);
    expect(calls).toHaveLength(answers.length);
  });
}

test("an uncertain answer offers the retry while the record keeps reading", async () => {
  setDecisionRecordPollForTests(1);
  let reads = 0;
  globalThis.fetch = (async () => { reads++; return new Response(JSON.stringify({ project: "project-a", decisions: [], round: recordAt("uncertain") }), { status: 200 }); }) as unknown as typeof fetch;
  const host = await render(<DecisionPointer target={{ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" }} />);
  await settle(30);
  expect(host.querySelector('[data-decision-delivery="uncertain"]')).not.toBeNull();
  expect(host.querySelector("[data-decision-retry]")).not.toBeNull();
  expect(reads).toBeGreaterThan(2);
});

test("a read refused for good stops reading", async () => {
  setDecisionRecordPollForTests(1);
  let reads = 0;
  globalThis.fetch = (async () => { reads++; return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }); }) as unknown as typeof fetch;
  await render(<DecisionPointer target={{ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" }} />);
  await settle(30);
  expect(reads).toBe(1);
});

test("a refused retry says why and keeps the action", async () => {
  const round = seatDecision({ decision: { chosen: [], answers: [{ questionId: "when", options: [0] }, { questionId: "why", options: [0] }], comment: "", at: "2026-10-11T14:46:00.000Z", delivery: { state: "failed", retryable: true } } });
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => init?.method === "POST"
    ? new Response(JSON.stringify({ error: "prototype decision is busy" }), { status: 409 })
    : new Response(JSON.stringify({ project: "project-a", decisions: [], round }), { status: 200 })) as typeof fetch;
  const host = await render(<DecisionPointer target={{ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" }} />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await click(host.querySelector("[data-decision-retry]"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(host.querySelector("[data-decision-retry-error]")?.textContent).toContain("prototype decision is busy");
  expect(host.querySelector("[data-decision-retry]")).not.toBeNull();
});


test("an undelivered notice keeps the feed's saved answer and follows background recovery", async () => {
  setDecisionRecordPollForTests(1);
  publishPrototypeNotices([{ id: `prototype-delivery:${TASK}`, project: "project-a", taskId: "task-1", reviewId: TASK, title: "Self-update window", undelivered: true,
    createdAt: "2026-10-11T14:46:00.000Z", target: { kind: "prototype-review", taskId: "task-1", reviewId: TASK } }]);
  let state: "failed" | "sent" = "failed";
  const methods: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    const round = { ...recordAt(state), id: TASK, taskId: "task-1", taskTitle: "Self-update window" };
    return new Response(JSON.stringify({ project: "project-a", decisions: [], round }), { status: 200 });
  }) as typeof fetch;
  const host = await render(<DecisionPointer target={{ reviewId: TASK, project: "project-a", title: "Deploy tonight?" }} />);
  await settle(5);
  expect(host.querySelector('[data-decision-card="answered"]')).not.toBeNull();
  expect(host.querySelector("[data-decision-retry]")).not.toBeNull();
  expect(host.querySelector("[data-decision-pointer-open]")).toBeNull();
  state = "sent";
  for (let wait = 0; wait < 40 && !host.querySelector('[data-decision-delivery="sent"]'); wait++) await settle(5);
  expect(host.querySelector('[data-decision-delivery="sent"]')).not.toBeNull();
  expect(host.querySelector("[data-decision-retry]")).toBeNull();
  expect(methods.every(method => method === "GET")).toBe(true);
  const settled = methods.length;
  await settle(20);
  expect(methods).toHaveLength(settled);
});

test("the inline card submits a skipped question and its feed record reads Skipped", async () => {
  const posts: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)); posts.push(body);
    return new Response(JSON.stringify({ project: "project-a", decisions: [] }), { status: 200 });
  }) as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  await click(host.querySelector('[data-prototype-question-skip="why"]'));
  await click(host.querySelector("[data-decision-send]"));
  const answers = [{ questionId: "when", options: [0] }, { questionId: "why", options: [], skipped: true as const }];
  expect(posts).toHaveLength(1); expect(posts[0]).toMatchObject({ answers });
  await act(async () => root!.unmount()); root = null;
  const { DecisionRecord } = await import("./DecisionCard");
  const record = await render(<DecisionRecord decision={seatDecision({ decision: { chosen: [], answers, comment: "", at: "2026-10-11T14:46:00.000Z", delivery: { state: "sent", retryable: false } } })} />);
  expect(record.querySelector('[data-decision-record-skipped="why"]')?.textContent).toBe("Skipped");
});

for (const touch of [false, true]) test(`a native association can be revoked in the existing ${touch ? "phone" : "desktop"} decision list and retries a refused write`, async () => {
  const active = seatDecision({ nativeAssociationState: "approved", title: "Approve external Claude session", source: { conversationId: null },
    questions: ["identity", "evidence"].map(id => ({ id, text: id, options: [{ label: "Refuse", recommended: true }, { label: "Approve" }] })),
    decision: { chosen: [], answers: ["identity", "evidence"].map(questionId => ({ questionId, options: [1] })), comment: "", at: "2026-10-15T09:00:00Z", delivery: { state: "no-orchestrator", retryable: true } } });
  const posts: unknown[] = []; let refuse = true;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    posts.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(refuse ? { error: "association store busy" } : { project: "project-a", decisions: [] }), { status: refuse ? 409 : 200 });
  }) as typeof fetch;
  const host = await render(<DecisionList project="project-a" touch={touch} initial={[active]} records />);
  expect(host.textContent).toContain("Access approved"); expect(host.textContent).not.toContain("waiting for an orchestrator");
  await click(host.querySelector("[data-native-association-revoke]"));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("association store busy");
  expect(host.querySelector("[data-native-association-revoke]")).not.toBeNull();
  refuse = false; await click(host.querySelector("[data-native-association-revoke]"));
  expect(host.querySelector("[data-native-association-revoke]")).toBeNull();
  const expected = { project: "project-a", reviewId: SEAT, chosen: [], comment: "", answers: [{ questionId: "identity", options: [0] }, { questionId: "evidence", options: [0] }] };
  expect(posts).toEqual([expected, expected]);
});


test("C: an undelivered answer is shown as a record and retry uses the saved answer", async () => {
  const held = seatDecision({ decision: { chosen: [], comment: "Keep the recommendation.", answers: [{ questionId: "when", options: [0] }, { questionId: "why", options: [0] }], at: "2026-10-16T08:00:00Z", delivery: { state: "pending", phase: "attention", retryable: true } } });
  const posts: unknown[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ project: "project-a", decisions: [] }));
  }) as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[held]} records />);
  expect(host.querySelector('[data-decision-card="answered"]')).not.toBeNull();
  expect(host.querySelector("[data-decision-send]")).toBeNull();
  expect(host.textContent).toContain("Keep the recommendation.");
  expect(host.querySelector("[data-decision-delivery]")?.textContent).toContain("not delivered");
  await click(host.querySelector("[data-decision-retry]"));
  expect(posts).toEqual([{ project: "project-a", reviewId: SEAT, retry: true }]);
});

/* Audit B13/B14: a decided record's Retry and Revoke stay in place and draw their result at once. */
function heldPosts(answer: () => Response, read?: () => Response) {
  const posts: unknown[] = [];
  let release: () => void = () => {};
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") return read ? read() : new Response(JSON.stringify({ project: "project-a", decisions: [] }), { status: 200 });
    posts.push(JSON.parse(String(init.body)));
    await new Promise<void>((resolve) => { release = resolve; });
    return answer();
  }) as typeof fetch;
  return { posts, release: () => act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 0)); }) };
}
const failedRecord = () => seatDecision({ decision: { chosen: [], answers: [{ questionId: "when", options: [0] }, { questionId: "why", options: [0] }], comment: "", at: "2026-10-11T14:46:00.000Z", delivery: { state: "failed", retryable: true } } });

test("the column's Retry keeps the record in place as sending while the request is held, sends once, and a refusal restores it with the reason", async () => {
  const server = heldPosts(() => new Response(JSON.stringify({ error: "prototype decision is busy" }), { status: 409 }));
  const host = await render(<DecisionList project="project-a" initial={[failedRecord()]} records />);
  await click(host.querySelector("[data-decision-retry]"));
  expect(host.querySelector('[data-decision-card="answered"]')).not.toBeNull();
  expect(host.querySelector("[data-decision-delivery]")?.getAttribute("data-decision-delivery")).toBe("pending");
  expect(host.querySelector("[data-decision-retry]")).toBeNull();
  await server.release();
  expect(server.posts).toEqual([{ project: "project-a", reviewId: SEAT, retry: true }]);
  expect(host.querySelector("[data-decision-delivery]")?.getAttribute("data-decision-delivery")).toBe("failed");
  expect(host.querySelector("[data-decision-retry]")).not.toBeNull();
  expect(host.querySelector("[data-decision-retry-error]")?.textContent).toContain("prototype decision is busy");
  expect(host.textContent).not.toContain("Access could not be revoked");
});

test("the column's Revoke reads as refused at once and a refusal brings the approval and its button back with the reason", async () => {
  const active = seatDecision({ nativeAssociationState: "approved", source: { conversationId: null },
    decision: { chosen: [], answers: [{ questionId: "when", options: [1] }, { questionId: "why", options: [1] }], comment: "", at: "2026-10-15T09:00:00Z", delivery: { state: "no-orchestrator", retryable: true } } });
  const server = heldPosts(() => new Response(JSON.stringify({ error: "association store busy" }), { status: 409 }));
  const host = await render(<DecisionList project="project-a" initial={[active]} records />);
  await click(host.querySelector("[data-native-association-revoke]"));
  expect(host.textContent).toContain("Access refused");
  expect(host.querySelector("[data-native-association-revoke]")).toBeNull();
  await server.release();
  expect(server.posts).toHaveLength(1);
  expect(host.textContent).toContain("Access approved");
  expect(host.querySelector("[data-native-association-revoke]")).not.toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("association store busy");
  expect(host.querySelector("[data-decision-retry-error]")).toBeNull();
});

test("the pointer's Retry draws the message on its way at once, sends once, and a refusal restores the record with the reason", async () => {
  const round = failedRecord();
  const server = heldPosts(() => new Response(JSON.stringify({ error: "prototype decision is busy" }), { status: 409 }),
    () => new Response(JSON.stringify({ project: "project-a", decisions: [], round }), { status: 200 }));
  const host = await render(<DecisionPointer target={{ reviewId: SEAT, project: "project-a", title: "Deploy tonight?" }} />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await click(host.querySelector("[data-decision-retry]"));
  expect(host.querySelector("[data-decision-delivery]")?.getAttribute("data-decision-delivery")).toBe("pending");
  expect(host.querySelector("[data-decision-retry]")).toBeNull();
  await server.release();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(server.posts).toHaveLength(1);
  expect(host.querySelector("[data-decision-delivery]")?.getAttribute("data-decision-delivery")).toBe("failed");
  expect(host.querySelector("[data-decision-retry-error]")?.textContent).toContain("prototype decision is busy");
});


test("a form whose one question is its title says it once: the options stand under the header, and the group keeps the question as its name", async () => {
  const one = seatDecision({ title: "Deploy tonight?", questions: [{ id: "deploy", text: " Deploy  tonight? ", options: [{ label: "Yes", recommended: true }, { label: "No" }] }] });
  const host = await render(<DecisionList project="project-a" initial={[one]} />);
  const card = host.querySelector('[data-decision-card="open"]')!;
  expect(card.querySelector("[data-prototype-question-number]")).toBeNull();
  expect([...card.querySelectorAll("p, span")].filter((node) => !node.children.length && node.textContent?.replace(/\s+/g, " ").trim() === "Deploy tonight?")).toHaveLength(1);
  expect(card.querySelector('[role="radiogroup"]')!.getAttribute("aria-label")).toBe(" Deploy  tonight? ");
  expect(card.querySelectorAll('[data-prototype-option^="deploy:"]')).toHaveLength(2);
  /* Another question, or a second one, is drawn with its number. */
  await act(async () => { root!.render(<DecisionList key="two" project="project-a" initial={[seatDecision()]} />); });
  expect(host.querySelectorAll("[data-prototype-question-number]")).toHaveLength(seatDecision().questions!.length);
});

test("«Withdraw form» is the last line of the open card's own footer, for a form, a saved record and a round with no questions", async () => {
  for (const decision of [seatDecision(), failedRecord(), { ...taskDecision(), questions: undefined }]) {
    const host = await render(<DecisionList project="project-a" initial={[decision]} records={Boolean(decision.decision)} />);
    const withdraw = host.querySelector("[data-decision-withdraw]")!;
    const footer = withdraw.closest("footer")!;
    expect(footer.closest("[data-decision-card]")).not.toBeNull();
    expect(footer.lastElementChild!.contains(withdraw)).toBe(true);
    await act(async () => { root?.unmount(); });
    root = null;
  }
});

for (const lang of ["en", "uk"] as const) for (const decided of [false, true]) {
  test(`withdraws a ${decided ? "saved answer" : "taskless form"} with local errors and retry (${lang})`, async () => {
    setLocale(lang);
    const decision = decided ? failedRecord() : seatDecision();
    let mode: "offline" | "server" | "conflict" | "forbidden" | "ok" = "offline";
    const posts: unknown[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url) !== "/api/attention/dismissals") return new Response(JSON.stringify({ project: "project-a", decisions: [decision] }));
      posts.push(JSON.parse(String(init?.body)));
      if (mode === "offline") throw new Error("private server detail");
      return new Response(JSON.stringify({ ok: mode === "ok", error: "private server detail" }), { status: mode === "server" ? 503 : mode === "conflict" ? 409 : mode === "forbidden" ? 403 : 200 });
    }) as typeof fetch;
    const host = await render(<DecisionList project="project-a" initial={[decision]} records={decided} />);
    const list = decided ? "data-decision-records" : "data-decision-list";
    for (const failure of ["offline", "server", "conflict", "forbidden"] as const) {
      mode = failure;
      await click(host.querySelector("[data-decision-withdraw]"));
      expect(host.querySelector("[data-decision-withdraw-error]")?.textContent).toContain(lang === "uk" ? "Спробуйте ще раз" : "Try again");
      expect(host.textContent).not.toContain("private server detail");
      expect(host.querySelector(`[${list}]`)!.getAttribute(list)).toBe("1");
    }
    mode = "ok";
    await click(host.querySelector("[data-decision-withdraw]"));
    expect(posts).toHaveLength(5);
    expect(posts[4]).toEqual({ project: "project-a", target: { kind: "prototype", taskId: null, reviewId: SEAT } });
    /* The last saved answer withdrawn: the section leaves with it. */
    if (decided) expect(host.querySelector(`[${list}]`)).toBeNull();
    else expect(host.querySelector(`[${list}]`)!.getAttribute(list)).toBe("0");
  });
}

for (const lang of ["en", "uk"] as const) for (const state of ["pending", "uncertain", "failed", "no-orchestrator"] as const) test(`retired ${state} delivery has a terminal badge and reason (${lang})`, async () => {
  setLocale(lang);
  const record = failedRecord();
  record.decision!.delivery = { state, retryable: false, phase: "retired", settlement: { at: "2026-10-11T15:16:00.000Z", reason: "delivery-expired" } };
  const host = await render(<DecisionRecord decision={record} onRetry={() => { throw new Error("retired delivery cannot retry"); }} />);
  expect(host.querySelector("[data-decision-delivery]")?.textContent).toBe(lang === "uk" ? "припинено" : "retired");
  expect(host.querySelector("[data-decision-retired]")?.textContent).toContain(lang === "uk" ? "30 хвилин" : "30 minutes");
  expect(host.querySelector("[data-decision-retry]")).toBeNull();
});

test("the cross-project list reads every project's forms, names each one's author and project, and answers each through its own project", async () => {
  const { ALL_DECISIONS } = await import("./useOperatorDecisions");
  const { DecisionOriginProvider } = await import("./decisionOrigin");
  const legatusForm = seatDecision({ id: `pr_${"c".repeat(32)}`, title: "Roll back the release?", project: "legatus:install-1", createdAt: "2026-10-11T14:50:00.000Z" });
  const otherSeat = seatDecision({ id: `pr_${"d".repeat(32)}`, title: "Rotate the seat?", project: "project-b", createdAt: "2026-10-11T14:10:00.000Z" });
  let served = [taskDecision(), otherSeat, seatDecision(), legatusForm];
  const reads: string[] = [];
  const posts: Array<{ project: string; reviewId: string }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { project: string; reviewId: string };
      posts.push(body);
      served = served.filter((row) => row.id !== body.reviewId);
      return new Response(JSON.stringify({ project: body.project, decisions: served.filter((row) => row.project === body.project) }));
    }
    reads.push(String(url));
    return new Response(JSON.stringify({ project: "*", decisions: served }));
  }) as unknown as typeof fetch;
  const names: Record<string, string> = { "project-a": "Alpha", "project-b": "Beta" };
  const host = await render(
    <DecisionOriginProvider value={{ projectName: (project) => project.startsWith("legatus:") ? "Legatus" : names[project] ?? project }}>
      <DecisionList project={ALL_DECISIONS} />
    </DecisionOriginProvider>,
  );
  await act(async () => { await Bun.sleep(20); });
  expect(reads[0]).toBe("/api/projects/decisions?scope=all");
  expect(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list")).toBe("4");
  /* Every row says who asked and where from: Legatus's own form by its badge alone, an orchestrator's by its project, a task round by its project and task. */
  const origin = (id: string) => host.querySelector(`[data-decision-row="${id}"] [data-decision-origin], [data-decision-review="${id}"] [data-decision-origin]`)!;
  expect(origin(legatusForm.id).querySelector("[data-author-badge]")!.getAttribute("data-author-badge")).toBe("legatus");
  expect(origin(legatusForm.id).textContent).toBe("Legatus");
  expect(origin(otherSeat.id).querySelector("[data-author-badge]")!.getAttribute("data-author-badge")).toBe("orchestrator");
  /* Legatus's badge carries its helmet, 14 px; an orchestrator's keeps its glyph. */
  const legatusMark = origin(legatusForm.id).querySelector("[data-author-badge] img[data-role-avatar]")!;
  expect([legatusMark.getAttribute("data-role-avatar"), legatusMark.getAttribute("width")]).toEqual(["legatus", "14"]);
  expect(origin(otherSeat.id).querySelector("[data-author-badge] img[data-role-avatar]")).toBeNull();
  expect(origin(otherSeat.id).textContent).toBe("OrchestratorBeta");
  expect(origin(TASK).querySelector("[data-author-badge]")).toBeNull();
  expect(origin(TASK).textContent).toBe("Alpha · task: Self-update window");

  /* The newest, Legatus's own form, stands open; its answer goes to Legatus's project. */
  expect(host.querySelector("[data-decision-expanded]")!.getAttribute("data-decision-expanded")).toBe(legatusForm.id);
  await click(host.querySelector(`[data-decision-review="${legatusForm.id}"] [data-decision-send]`));
  expect(posts).toEqual([expect.objectContaining({ project: "legatus:install-1", reviewId: legatusForm.id })]);
  /* The other projects' forms stay listed; only the answered one leaves. */
  expect(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list")).toBe("3");
  await click(host.querySelector(`[data-decision-row="${otherSeat.id}"]`));
  await click(host.querySelector(`[data-decision-review="${otherSeat.id}"] [data-decision-send]`));
  expect(posts[1]).toMatchObject({ project: "project-b", reviewId: otherSeat.id });
  expect(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list")).toBe("2");
});

test("a task round named after its task names only its project above its title, so the title says the name once", async () => {
  const { ALL_DECISIONS } = await import("./useOperatorDecisions");
  const { DecisionOriginProvider } = await import("./decisionOrigin");
  const named = { ...taskDecision(), title: "Self-update  window" };
  globalThis.fetch = (async () => new Response(JSON.stringify({ project: "*", decisions: [named] }))) as unknown as typeof fetch;
  const host = await render(
    <DecisionOriginProvider value={{ projectName: () => "Alpha" }}>
      <DecisionList project={ALL_DECISIONS} />
    </DecisionOriginProvider>,
  );
  await act(async () => { await Bun.sleep(20); });
  const origin = host.querySelector(`[data-decision-row="${TASK}"] [data-decision-origin], [data-decision-review="${TASK}"] [data-decision-origin]`)!;
  expect(origin.textContent).toBe("Alpha");
});

/* ---- Slice 6: the answer timer ---- */
const MIN = 60_000;
type Timer = NonNullable<OperatorDecisionView["timer"]>;
const running = (minutes: number, extra: { extendedMs?: number } = {}): Timer => ({ state: "running", at: new Date(Date.now() + minutes * MIN - 20_000).toISOString(),
  extendedMs: extra.extendedMs ?? 0, basis: "Deploys are quiet at night.", takes: [{ questionId: "when", label: "Now" }, { questionId: "why", label: "No" }] });
const cancelled = (): Timer => ({ state: "cancelled", at: new Date(Date.now() + 20 * MIN).toISOString(), remainingMs: 20 * MIN, extendedMs: 0, basis: "", takes: [] });
const withTimer = (id: string, timer: Timer | undefined, createdAt: string): OperatorDecisionView => ({ ...seatDecision({ id, title: `Form ${id.slice(3, 5)}`, createdAt }), ...(timer ? { timer } : {}) });
const ids = { a: `pr_${"a".repeat(32)}`, b: `pr_${"b".repeat(32)}`, c: `pr_${"c".repeat(32)}`, d: `pr_${"d".repeat(32)}` };

test("lists run the soonest running deadline first, then cancelled, operator-only and no timer by their creation", () => {
  const { decisionsByDeadline } = DecisionColumn;
  const list = [
    withTimer(ids.a, undefined, "2026-10-11T10:00:00.000Z"),
    withTimer(ids.b, running(40), "2026-10-11T09:00:00.000Z"),
    withTimer(ids.c, running(5), "2026-10-11T08:00:00.000Z"),
    withTimer(ids.d, { state: "operator-only" }, "2026-10-11T11:00:00.000Z"),
  ];
  expect(decisionsByDeadline(list).map((decision) => decision.id)).toEqual([ids.c, ids.b, ids.d, ids.a]);
  const withCancelled = [...list, { ...withTimer(`pr_${"e".repeat(32)}`, cancelled(), "2026-10-11T12:00:00.000Z") }];
  expect(decisionsByDeadline(withCancelled).slice(0, 2).map((decision) => decision.id)).toEqual([ids.c, ids.b]);
});

function timerPosts(held: OperatorDecisionView[] = []) {
  const posts: Array<Record<string, unknown>> = [];
  let refuse: string | null = null;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    posts.push(JSON.parse(String(init?.body)));
    return refuse ? new Response(JSON.stringify({ error: refuse }), { status: 409 }) : new Response(JSON.stringify({ project: "project-a", decisions: held }));
  }) as typeof fetch;
  return { posts, refuse: (reason: string | null) => { refuse = reason; } };
}

test("«+30 min», «Cancel» and «Restore the timer» post the deadline action, and a refusal shows on the row with the form kept", async () => {
  const form = withTimer(SEAT, running(12), "2026-10-11T14:42:00.000Z");
  const net = timerPosts([form]);
  const host = await render(<DecisionList project="project-a" initial={[form]} />);
  const action = (name: string) => host.querySelector<HTMLButtonElement>(`[data-timer-action="${name}"]`);
  await click(action("extend"));
  await click(action("cancel"));
  expect(net.posts).toEqual([{ project: "project-a", reviewId: SEAT, deadline: "extend" }, { project: "project-a", reviewId: SEAT, deadline: "cancel" }]);
  net.refuse("Only the operator can change the timer.");
  await click(action("extend"));
  expect(host.querySelector("[data-timer-error]")?.textContent).toContain("Only the operator can change the timer.");
  expect(host.querySelector(`[data-decision-card="open"][data-decision-review="${SEAT}"]`)).not.toBeNull();
  expect(host.querySelector('[data-timer-row="running"]')).not.toBeNull();
  const again = await render(<DecisionList project="project-a" initial={[withTimer(SEAT, cancelled(), "2026-10-11T14:42:00.000Z")]} />);
  net.refuse(null);
  await click(again.querySelector('[data-timer-action="restore"]'));
  expect(net.posts.at(-1)).toEqual({ project: "project-a", reviewId: SEAT, deadline: "restore" });
});

test("the open row names the outcome at the deadline's clock time, the extension, and the draft line only while a draft is held", async () => {
  const timer = running(12, { extendedMs: 30 * MIN });
  const host = await render(<DecisionList project="project-a" initial={[withTimer(SEAT, timer, "2026-10-11T14:42:00.000Z")]} />);
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(new Date((timer as { at: string }).at));
  expect(host.querySelector("[data-timer-takes]")?.textContent).toBe(`At ${clock} Legatus picks: Now; No`);
  expect(host.querySelector("[data-timer-extended]")?.textContent).toBe("You extended it by 30 min.");
  expect(host.querySelector("[data-timer-draft]")).toBeNull();
  await click(host.querySelector('[data-prototype-option="when:1"]'));
  expect(host.querySelector("[data-timer-draft]")?.textContent).toBe("Your draft counts only after «Answer».");
});

test("a cancelled timer reads «No deadline» with no running arc, and the folded chip says the same", async () => {
  const host = await render(<DecisionList project="project-a" initial={[withTimer(SEAT, cancelled(), "2026-10-11T14:42:00.000Z")]} />);
  expect(host.querySelector('[data-timer-row="cancelled"] [data-timer-left]')?.textContent).toBe("No deadline");
  expect(host.querySelectorAll('[data-timer-row="cancelled"] svg circle')).toHaveLength(1);
  expect(host.querySelector('[data-timer-row="cancelled"] [data-timer-action="restore"]')?.textContent).toBe("Restore the timer");
  const folded = await render(<DecisionList project="project-a" initial={[withTimer(SEAT, cancelled(), "2026-10-11T14:42:00.000Z"), withTimer(ids.b, running(50, { extendedMs: 30 * MIN }), "2026-10-11T14:50:00.000Z"), withTimer(LATE, running(10), "2026-10-11T15:05:00.000Z")]} />);
  const chips = [...folded.querySelectorAll("[data-timer-chip]")].map((chip) => chip.textContent);
  expect(chips).toContain("No deadline");
  expect(chips.some((text) => text?.includes("extended"))).toBe(true);
});

test("the operator-only state is drawn with no ring and no actions", async () => {
  const host = await render(<DecisionList project="project-a" initial={[withTimer(SEAT, { state: "operator-only" }, "2026-10-11T14:42:00.000Z")]} />);
  const mark = host.querySelector('[data-timer-row="operator-only"]');
  expect(mark?.textContent).toBe("Only you");
  expect(mark?.getAttribute("aria-label")).toBe("Only you can answer");
  /* Beside the form's clock in its header, on no line of its own. */
  expect(mark?.closest("header")?.querySelector("time")).not.toBeNull();
  expect(host.querySelector("[data-timer-row] svg")).toBeNull();
  expect(host.querySelector("[data-timer-action]")).toBeNull();
});

test("only the danger ring pulses, and only where motion is allowed", async () => {
  const host = await render(<DecisionList project="project-a" initial={[withTimer(SEAT, running(3), "2026-10-11T14:42:00.000Z"), withTimer(TASK, running(41), "2026-10-11T14:20:00.000Z"), withTimer(LATE, running(12), "2026-10-11T15:05:00.000Z")]} />);
  const rings = [...host.querySelectorAll("[data-timer-ring]")];
  for (const ring of rings) {
    const pulses = ring.getAttribute("class")!.includes("motion-safe:animate-pulse");
    expect(pulses).toBe(ring.getAttribute("data-timer-ring") === "danger");
  }
  expect(rings.map((ring) => ring.getAttribute("data-timer-ring")).sort()).toContain("danger");
});

test("the strip and the phone chip carry «next deadline in N min», the phone chip without the count, in en and uk; an extension leaves counts alone", async () => {
  const base: PrototypeReviewNotice = { id: `prototype:${SEAT}`, project: "project-a", taskId: null, reviewId: SEAT, title: "Deploy tonight?",
    createdAt: "2026-10-11T14:42:00.000Z", target: { kind: "seat-decision", project: "project-a", reviewId: SEAT }, timer: running(4) as PrototypeReviewNotice["timer"] };
  const second: PrototypeReviewNotice = { ...base, id: "prototype:two", reviewId: "pr_two", timer: running(40) as PrototypeReviewNotice["timer"], target: { kind: "seat-decision", project: "project-a", reviewId: "pr_two" } };
  const { PrototypeNoticeChip } = await import("@/components/prototypeReview/PrototypeNoticeRow");
  publishPrototypeNotices([base, second]);
  const host = await render(<><DecisionStripLine count={2} onOpen={() => {}} project="project-a" /><PrototypeNoticeChip project="project-a" compact /></>);
  expect(host.querySelector("[data-decision-strip] [data-timer-nearest]")?.textContent).toBe("next deadline in 4 min");
  expect(host.querySelector("[data-decision-strip]")?.textContent).toContain("Needs you · 2");
  const chip = host.querySelector("[data-prototype-notice-chip]")!;
  expect(chip.querySelector("[data-prototype-notice-chip-word]")?.textContent).toBe("Needs you");
  expect(chip.querySelector("[data-timer-nearest]")?.textContent).toBe("next deadline in 4 min");
  await act(async () => setLocale("uk"));
  expect(host.querySelector("[data-decision-strip] [data-timer-nearest]")?.textContent).toBe("найближчий дедлайн за 4 хв");
  expect(host.querySelector("[data-prototype-notice-chip] [data-prototype-notice-chip-word]")?.textContent).toBe("Потрібні ви");
  /* An extension changes the deadline and nothing else: the count stays, the time moves. */
  await act(async () => publishPrototypeNotices([{ ...base, timer: running(34) as PrototypeReviewNotice["timer"] }, second]));
  expect(host.querySelector("[data-decision-strip]")?.getAttribute("data-decision-strip")).toBe("2");
  expect(host.querySelector("[data-decision-strip] [data-timer-nearest]")?.textContent).toBe("найближчий дедлайн за 34 хв");
});

test("the notice store republishes when a timer's deadline moves, and stays quiet when it did not", async () => {
  const notice: PrototypeReviewNotice = { id: "prototype:x", project: "project-a", taskId: null, reviewId: "x", title: "T", createdAt: "2026-10-11T14:42:00.000Z",
    target: { kind: "seat-decision", project: "project-a", reviewId: "x" }, timer: { state: "running", at: "2026-10-11T15:00:00.000Z" } };
  const { useAllPrototypeNotices } = await import("@/components/prototypeReview/prototypeReviewStore");
  const snapshots: unknown[] = [];
  function Probe() { const all = useAllPrototypeNotices(); snapshots.push(all); return null; }
  {
    await render(<Probe />);
    await act(async () => publishPrototypeNotices([notice]));
    const first = new Set(snapshots).size;
    await act(async () => publishPrototypeNotices([{ ...notice }]));
    expect(new Set(snapshots).size).toBe(first);
    await act(async () => publishPrototypeNotices([{ ...notice, timer: { state: "running", at: "2026-10-11T15:30:00.000Z" } }]));
    expect(new Set(snapshots).size).toBe(first + 1);
    await act(async () => publishPrototypeNotices([{ ...notice, timer: { state: "cancelled", at: "2026-10-11T15:30:00.000Z" } }]));
    expect(new Set(snapshots).size).toBe(first + 2);
  }
});

test("Legatus's strip, which counts every project's forms, names the nearest deadline among them all; a project's strip only its own", async () => {
  const { ALL_DECISIONS } = await import("./useOperatorDecisions");
  const notice = (id: string, project: string, minutes: number): PrototypeReviewNotice => ({ id: `prototype:${id}`, project, taskId: null, reviewId: id, title: id,
    createdAt: "2026-10-11T14:42:00.000Z", target: { kind: "seat-decision", project, reviewId: id }, timer: running(minutes) as PrototypeReviewNotice["timer"] });
  publishPrototypeNotices([notice("pr_own", "legatus:install-1", 22), notice("pr_far", "project-a", 9), notice("pr_near", "project-b", 4)]);
  const host = await render(<>
    <div data-every=""><DecisionStripLine count={3} onOpen={() => {}} project={ALL_DECISIONS} /></div>
    <div data-own=""><DecisionStripLine count={1} onOpen={() => {}} project="project-a" /></div>
  </>);
  expect(host.querySelector("[data-every] [data-timer-nearest]")?.textContent).toBe("next deadline in 4 min");
  expect(host.querySelector("[data-every] [data-timer-nearest]")?.getAttribute("data-timer-nearest")).toBe("danger");
  expect(host.querySelector("[data-own] [data-timer-nearest]")?.textContent).toBe("next deadline in 9 min");
});

test("the short nearest deadline is its ring and time alone, in en and uk", async () => {
  const { NearestDeadline } = await import("./AnswerTimer");
  const host = await render(<NearestDeadline timers={[running(40), running(4), { state: "operator-only" }]} short />);
  expect(host.querySelector("[data-timer-nearest]")?.textContent).toBe("4 min");
  expect(host.querySelector("[data-timer-nearest] [data-timer-ring]")?.getAttribute("data-timer-ring")).toBe("danger");
  await act(async () => setLocale("uk"));
  expect(host.querySelector("[data-timer-nearest]")?.textContent).toBe("4 хв");
});

test("a folded waiting form with a timer keeps its whole title beside the chip; one with no timer stays one line", async () => {
  const long = "Which merges first: the task limit or conversation switching?";
  const host = await render(<DecisionList project="project-a" initial={[
    withTimer(ids.a, running(3), "2026-10-11T14:50:00.000Z"),
    { ...withTimer(ids.b, running(14), "2026-10-11T14:42:00.000Z"), title: long },
    { ...withTimer(ids.c, undefined, "2026-10-11T14:40:00.000Z"), title: "No timer here" },
  ]} />);
  const title = (id: string) => host.querySelector(`[data-decision-row="${id}"] [data-decision-row-title]`)!;
  expect(title(ids.b).textContent).toBe(long);
  expect(title(ids.b).className).not.toContain("truncate");
  expect(host.querySelector(`[data-decision-row="${ids.b}"] [data-timer-chip]`)?.textContent).toBe("14 min");
  expect(title(ids.c).className).toContain("truncate");
});
