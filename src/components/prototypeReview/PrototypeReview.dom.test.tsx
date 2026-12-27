import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";
import { fakeAudioSession } from "@/test-helpers/audioSession";
import { allowSharedAudio, holdAudioSession } from "@/lib/audio/session";
import type { DictationPhase, UseDictationOptions } from "@/hooks/useDictation";
import type { PrototypeReviewNotice, PrototypeReviewRead } from "@/lib/prototypeReview/types";
import { setLocale } from "@/lib/i18n";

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

/* The phone's layout query answers as a case sets it; every other query is the window's own. */
const { MOBILE_LAYOUT_QUERY } = await import("@/lib/attention/eligibility");
let phoneLayout = false;
const ownMatchMedia = dom.matchMedia.bind(dom);
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => (query === MOBILE_LAYOUT_QUERY
  ? { matches: phoneLayout, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }
  : ownMatchMedia(query));

/* The real dictation hook with its phase held where a case puts it: a
   recording needs a microphone this DOM has none of. With no phase held the
   hook answers as it does everywhere else. */
const realDictation = { ...await import("@/hooks/useDictation") };
let heldPhase: DictationPhase | null = null;
let dictationOptions: UseDictationOptions | null = null;
mock.module("@/hooks/useDictation", () => ({
  ...realDictation,
  useDictation: (options: UseDictationOptions) => {
    dictationOptions = options;
    const held = realDictation.useDictation(options);
    return heldPhase ? { ...held, phase: heldPhase } : held;
  },
}));

const { PrototypeReview } = await import("./PrototypeReview");
const { PrototypeReviewHost } = await import("./PrototypeReviewHost");
const { openPrototypeReview } = await import("@/hooks/usePrototypeReview");
const { resetDecisionDraftsForTests, reloadDecisionDraftsForTests } = await import("./decisionDrafts");

const media = (id: string) => ({ id: id.repeat(64), mime: "image/png" as const, bytes: 8, available: false, url: null });
const variant = (number: number, name: string) => ({ number, name, description: `${name} layout.`, frames: [{ image: media(String(number)), caption: "Board" }], videos: [] });
function reviewRead(decision?: { chosen: number[]; comment: string }): PrototypeReviewRead {
  return { taskId: "task-1", waitingReviewId: decision ? null : `pr_${"a".repeat(32)}`, rounds: [{
    id: `pr_${"a".repeat(32)}`, title: "Layout", taskId: "task-1", project: "project-a", createdAt: "2026-10-06T10:00:00.000Z", source: { conversationId: null },
    variants: [variant(1, "Compact"), variant(2, "Roomy")],
    ...(decision ? { decision: { ...decision, at: "2026-10-06T11:00:00.000Z", delivery: { state: "sent" as const, retryable: false } } } : {}),
  }] };
}

let root: Root | null = null;
const realFetch = globalThis.fetch;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  heldPhase = null;
  phoneLayout = false;
  setLocale("en");
  globalThis.fetch = realFetch;
  dom.document.body.innerHTML = "";
  /* Drafts persist in this browser, and the cases share review ids. */
  resetDecisionDraftsForTests();
});

test.each([false, true])("a Telegram failure has a visible reason and resend keeps the draft (phone: %s)", async phone => {
  phoneLayout = phone;
  const read = reviewRead();
  read.rounds[0]!.telegramPost = { key: "automatic", state: "failed", reason: "forbidden", at: "2026-10-13T00:00:00Z" };
  const posts: Record<string, unknown>[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) === "/api/prototype-reviews/telegram") {
      const body = JSON.parse(String(init?.body)); posts.push(body);
      return Response.json({ reviewId: body.reviewId, telegramPost: { key: body.clientRequestId, state: "sent", at: "2026-10-13T00:01:00Z" } });
    }
    return Response.json(read);
  }) as typeof fetch;
  const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout" onClose={() => {}} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(document.querySelector("[data-prototype-telegram-state]")?.textContent).toContain("forbidden");
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-variant='1']")?.click(); });
  const field = document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find(key => key.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value: "Keep this draft" } }); });
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-telegram-resend]")!.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ reviewId: read.rounds[0]!.id, clientRequestId: expect.any(String) });
  expect(document.querySelector("[data-prototype-telegram-state]")?.textContent).toContain("Telegram");
  expect(field.value).toBe("Keep this draft");
});

test.each([false, true])("Hide and history Undo share dismissal identity and keep a real choice available (phone: %s)", async (phone) => {
  phoneLayout = phone;
  const calls: unknown[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) === "/api/attention/dismissals") {
      const body = JSON.parse(String(init?.body)); calls.push(body);
      return new Response(JSON.stringify({ ok: true, dismissed: [body.target], alreadyClear: [], changed: [], undo: body.undo,
        at: "2026-10-09T12:00:00Z", by: { kind: "operator", surface: phone ? "phone" : "desktop" } }));
    }
    return new Response(JSON.stringify(reviewRead()));
  }) as typeof fetch;
  const host = document.createElement("div"); document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(document.querySelector("[data-prototype-hide]")).not.toBeNull();
  expect(document.querySelector("[data-prototype-save]")).not.toBeNull();
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-hide]")!.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(document.querySelector("[data-prototype-hidden]")).not.toBeNull();
  expect(document.querySelector("[data-prototype-save]")).toBeNull();
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-undo-hide]")!.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(document.querySelector("[data-prototype-save]")).not.toBeNull();
  expect(calls).toEqual([false, true].map(undo => ({ target: { kind: "prototype", taskId: "task-1", reviewId: `pr_${"a".repeat(32)}` }, undo, surface: phone ? "phone" : "desktop" })));
});

test.each(["rec", "busy"] as const)("Hide keeps the voice controls available while dictation is %s", async phase => {
  heldPhase = phase;
  const writes: unknown[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") writes.push(url);
    return new Response(JSON.stringify(reviewRead()));
  }) as typeof fetch;
  const host = document.createElement("div"); document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout" onClose={() => {}} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const hide = document.querySelector<HTMLButtonElement>("[data-prototype-hide]")!;
  expect(hide.disabled).toBe(true);
  await act(async () => { hide.click(); });
  expect(writes).toEqual([]);
  expect(document.querySelector("[data-prototype-hidden]")).toBeNull();
});

test("the comment is saved as it was written: edge spaces and line breaks reach the save request", async () => {
  const written = "  Keep the spacing.\nAdd a button.  \n";
  const posted: Array<{ reviewId: string; chosen: number[]; comment: string }> = [];
  let saved: { chosen: number[]; comment: string } | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posted.push(body);
      saved = { chosen: body.chosen, comment: body.comment };
    }
    return new Response(JSON.stringify(reviewRead(saved)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
  const field = document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
  expect(field).not.toBeNull();
  /* happy-dom's textarea does not feed React's value tracker, so the field's
     own change handler is called with what the operator typed. */
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find((key) => key.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value: written } }); });
  expect(field.value).toBe(written);
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, chosen: [2], comment: written }]);
  expect(document.querySelector("[data-prototype-comment]")?.textContent).toBe(written);
});

test("nothing saves while speech is recorded or transcribed, by the button or by Ctrl+Enter; afterwards the whole comment saves once", async () => {
  const posted: Array<{ reviewId: string; chosen: number[]; comment: string }> = [];
  let saved: { chosen: number[]; comment: string } | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posted.push(body);
      saved = { chosen: body.chosen, comment: body.comment };
    }
    return new Response(JSON.stringify(reviewRead(saved)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="1"]')!.click(); });
  type FieldProps = { onChange: (event: { target: { value: string } }) => void; onKeyDown: (event: { key: string; ctrlKey: boolean; metaKey: boolean; preventDefault: () => void }) => void };
  const fieldProps = () => {
    const field = document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
    return (field as unknown as Record<string, FieldProps>)[Object.keys(field).find((key) => key.startsWith("__reactProps$"))!]!;
  };
  const shortcut = async (meta: boolean) => act(async () => {
    fieldProps().onKeyDown({ key: "Enter", ctrlKey: !meta, metaKey: meta, preventDefault: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  for (const phase of ["starting", "rec", "busy"] as const) {
    heldPhase = phase;
    await act(async () => { fieldProps().onChange({ target: { value: "Typed prefix" } }); });
    expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(true);
    await shortcut(false);
    await shortcut(true);
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(posted).toEqual([]);
  }
  /* The recording ends and its words land in the field. */
  heldPhase = null;
  await act(async () => { dictationOptions!.onLiveCommit("and the spoken rest."); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(false);
  /* Pressed twice before the first answer is back. */
  await act(async () => {
    const props = fieldProps();
    for (let press = 0; press < 2; press += 1) props.onKeyDown({ key: "Enter", ctrlKey: true, metaKey: false, preventDefault: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, chosen: [1], comment: "Typed prefix and the spoken rest." }]);
  expect(document.querySelector("[data-prototype-comment]")?.textContent).toBe("Typed prefix and the spoken rest.");
});

test("closing while speech is starting or transcribed asks first, with nothing typed: keeping receives the late words and saves them once, only discarding closes", async () => {
  const posted: Array<{ reviewId: string; chosen: number[]; comment: string }> = [];
  let saved: { chosen: number[]; comment: string } | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posted.push(body);
      saved = { chosen: body.chosen, comment: body.comment };
    }
    return new Response(JSON.stringify(reviewRead(saved)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let closed = 0;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => { closed += 1; }} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const guard = () => document.querySelector("[data-prototype-guard]");
  const dismissals: Array<[string, () => void]> = [
    ["Escape", () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); }],
    ["the close button", () => { document.querySelector<HTMLElement>("[data-prototype-close]")!.click(); }],
    ["the backdrop", () => { document.querySelector<HTMLElement>("[data-prototype-review]")!.click(); }],
  ];
  /* Idle and empty, each of them closes: the guard below is about speech. */
  for (const [, dismiss] of dismissals) await act(async () => { dismiss(); });
  expect(closed).toBe(dismissals.length);
  closed = 0;
  for (const phase of ["starting", "busy"] as const) {
    for (const [name, dismiss] of dismissals) {
      heldPhase = phase;
      await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle={`Layout task ${phase} ${name}`} onClose={() => { closed += 1; }} />); });
      expect(guard()).toBeNull();
      await act(async () => { dismiss(); });
      expect([phase, name, closed, guard() !== null]).toEqual([phase, name, 0, true]);
      await act(async () => { document.querySelector<HTMLElement>("[data-prototype-guard-keep]")!.click(); });
      expect(guard()).toBeNull();
    }
  }
  /* The answer comes back while the question is still up. */
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-close]")!.click(); });
  expect(guard()).not.toBeNull();
  heldPhase = null;
  await act(async () => { dictationOptions!.onUnclaimedText("Move the caption under the picture."); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(closed).toBe(0);
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-guard-keep]")!.click(); });
  expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("Move the caption under the picture.");
  await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")?.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, chosen: [2], comment: "Move the caption under the picture." }]);
  expect(closed).toBe(0);
});

test("discarding in the guard is what drops speech still being transcribed", async () => {
  globalThis.fetch = (async (_url: unknown) => new Response(JSON.stringify(reviewRead()), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  let closed = 0;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  heldPhase = "busy";
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => { closed += 1; }} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-close]")!.click(); });
  expect(closed).toBe(0);
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-guard-discard]")!.click(); });
  expect(closed).toBe(1);
});

async function mountReview(read: PrototypeReviewRead, posts?: Record<string, unknown>[]) {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { if (init?.method === "POST") posts?.push(JSON.parse(String(init.body))); return new Response(JSON.stringify(read), { status: 200, headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

for (const lang of ["en", "uk"] as const) test(`task review history explains why saved delivery retired (${lang})`, async () => {
  setLocale(lang);
  const read = reviewRead({ chosen: [1], comment: "Saved answer." });
  read.rounds[0]!.decision!.delivery = { state: "pending", retryable: false, phase: "retired",
    settlement: { at: "2026-10-11T15:16:00.000Z", reason: "delivery-expired" } };
  await mountReview(read);
  const reason = document.querySelector("[data-prototype-delivery-retirement]")!;
  expect(reason.textContent).toContain(lang === "uk" ? "30 хвилин" : "30 minutes");
  expect(document.querySelector("[data-prototype-delivery-said]")?.textContent).toContain(lang === "uk" ? "доставку припинено" : "delivery retired");
  expect(document.querySelector("[data-prototype-retry]")).toBeNull();
  expect(document.querySelector("[data-prototype-comment]")?.textContent).toBe("Saved answer.");
});

test("every gallery tile names its variant and caption, with no stage or strip", async () => {
  await mountReview(reviewRead());
  expect(document.querySelector("[data-prototype-stage]")).toBeNull();
  expect(document.querySelector("[data-prototype-strip]")).toBeNull();
  expect([...document.querySelectorAll("[data-prototype-tile-caption]")].map(el => el.textContent)).toEqual(["Board", "Board"]);
  expect(document.querySelector('[data-prototype-tile="1:f0"]')?.getAttribute("aria-label")).toContain("1 · Compact — Board");
});

for (const state of ["no-orchestrator", "failed", "uncertain"] as const) {
  test(`a ${state} delivery keeps its mark and its words in one group, and only the retry stands beside it`, async () => {
    const read = reviewRead({ chosen: [1], comment: "" });
    read.rounds[0]!.decision!.delivery = { state, retryable: true };
    await mountReview(read);
    const line = document.querySelector<HTMLElement>("[data-prototype-delivery]")!;
    expect([...line.children].map((child) => child.tagName)).toEqual(["SPAN", "BUTTON"]);
    const said = line.querySelector<HTMLElement>("[data-prototype-delivery-said]")!;
    expect(said.className).not.toContain("flex-wrap");
    expect(said.querySelector("svg")).not.toBeNull();
    expect(said.textContent?.startsWith("Saved.")).toBe(true);
    expect(said.contains(line.querySelector("[data-prototype-retry]"))).toBe(false);
  });
}

/* Two rounds of one task that both wait, the older first. */
function twoRounds(): PrototypeReviewRead {
  const read = reviewRead();
  const older = { ...read.rounds[0]!, id: `pr_${"b".repeat(32)}`, title: "Older layout", createdAt: "2026-10-06T09:00:00.000Z" };
  return { ...read, rounds: [older, read.rounds[0]!] };
}
const commentField = () => document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
const shownRound = () => document.querySelector<HTMLElement>("[data-prototype-round][aria-pressed=true]")?.dataset.prototypeRound ?? null;

test("speech belongs to the round it was started in: another round cannot be opened until the words land, and they land in that round only", async () => {
  const [older, newer] = twoRounds().rounds.map((entry) => entry.id) as [string, string];
  const posted: Array<{ reviewId: string; chosen: number[]; comment: string }> = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") posted.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(twoRounds()), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${older}"]`)!.click(); });
  expect(shownRound()).toBe(older);
  for (const phase of ["starting", "rec", "busy"] as const) {
    heldPhase = phase;
    await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle={`Layout task ${phase}`} onClose={() => {}} />); });
    const other = document.querySelector<HTMLButtonElement>(`[data-prototype-round="${newer}"]`)!;
    await act(async () => { other.click(); });
    expect([phase, shownRound(), other.disabled]).toEqual([phase, older, true]);
  }
  /* The recording ends and its words come back. */
  heldPhase = null;
  await act(async () => { dictationOptions!.onUnclaimedText("Keep the older header."); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(shownRound()).toBe(older);
  expect(commentField().value).toBe("Keep the older header.");
  await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${newer}"]`)!.click(); });
  expect(shownRound()).toBe(newer);
  expect(commentField().value).toBe("");
  await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(posted).toEqual([{ reviewId: newer, chosen: [2], comment: "" }]);
  await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${older}"]`)!.click(); });
  expect(commentField().value).toBe("Keep the older header.");
});

test("a round published while speech is recorded leaves the speech, and the stage, in the round where it started", async () => {
  const read = twoRounds();
  const [older, newer] = read.rounds.map((entry) => entry.id) as [string, string];
  let answer: PrototypeReviewRead = { ...read, rounds: [read.rounds[0]!], waitingReviewId: older };
  globalThis.fetch = (async () => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  /* The press on the microphone: this DOM has no microphone, so the phase is held from here. */
  await act(async () => { document.querySelector<HTMLElement>('[aria-label="Dictate"]')!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  heldPhase = "rec";
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task rec" onClose={() => {}} />); });
  answer = read;
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2_200)); });
  expect(document.querySelector(`[data-prototype-round="${newer}"]`)).not.toBeNull();
  expect(shownRound()).toBe(older);
  await act(async () => { dictationOptions!.onLiveCommit("Older words."); await new Promise((resolve) => setTimeout(resolve, 20)); });
  heldPhase = null;
  await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task idle" onClose={() => {}} />); });
  expect(shownRound()).toBe(older);
  expect(commentField().value).toBe("Older words.");
  await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${newer}"]`)!.click(); });
  expect(commentField().value).toBe("");
});

test("a round a later decision retired says so where a waiting round asks for a choice, and opens its choice only when the operator asks", async () => {
  const read = twoRounds();
  const [older, newer] = read.rounds.map((entry) => entry.id) as [string, string];
  read.rounds[1] = { ...read.rounds[1]!, decision: { chosen: [2], comment: "", at: "2026-08-30T11:00:00.000Z", delivery: { state: "sent", retryable: false } } };
  read.rounds[0] = { ...read.rounds[0]!, supersededBy: newer };
  read.waitingReviewId = null;
  await mountReview(read);
  await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${older}"]`)!.click(); });
  expect(shownRound()).toBe(older);
  /* The tab's mark is as large as the decided check, and its words show on hover. */
  const mark = document.querySelector<SVGElement>(`[data-prototype-round="${older}"] [data-prototype-superseded]`)!;
  expect([mark.tagName.toLowerCase(), mark.getAttribute("aria-label"), mark.getAttribute("class")?.includes("h-3 w-3")]).toEqual(["svg", "superseded by round 2", true]);
  expect(document.querySelector<HTMLElement>(`[data-prototype-round="${older}"]`)!.title).toEndWith(" · superseded by round 2");
  const footer = () => document.querySelector<HTMLElement>("footer")!;
  expect(footer().querySelector("[data-prototype-superseded-line]")?.textContent).toContain("Superseded by round 2, decided on 30 Aug 2026.");
  expect(footer().textContent).not.toContain("nothing yet");
  expect(document.querySelector("[data-prototype-save]")).toBeNull();
  expect(document.querySelector("[data-prototype-comment-field]")).toBeNull();
  expect(document.querySelector<HTMLButtonElement>('[data-prototype-choose="1"]')!.disabled).toBe(true);
  /* The link opens the round that decided. */
  await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-open-round="${newer}"]`)!.click(); });
  expect(shownRound()).toBe(newer);
  /* Deciding the retired round is still the operator's to ask for. */
  await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${older}"]`)!.click(); });
  await act(async () => { document.querySelector<HTMLElement>("[data-prototype-decide-anyway]")!.click(); });
  expect(document.querySelector("[data-prototype-decide-anyway]")).toBeNull();
  expect(footer().querySelector("[data-prototype-superseded-line]")).not.toBeNull();
  expect(document.querySelector<HTMLButtonElement>('[data-prototype-choose="1"]')!.disabled).toBe(false);
  expect(document.querySelector("[data-prototype-save]")).not.toBeNull();
});

test("a decided round frames its first chosen variant and tints only chosen rows", async () => {
  const read = reviewRead({ chosen: [2], comment: "" });
  read.rounds[0]!.variants.push(variant(3, "Wide"));
  await mountReview(read);
  expect(document.querySelector('[data-prototype-show="2"]')?.getAttribute("aria-current")).toBe("true");
  const row = (number: number) => document.querySelector<HTMLElement>(`li[data-prototype-variant="${number}"]`)!;
  const tinted = (number: number) => row(number).className.split(/\s+/).includes("bg-accent-soft") || /\bborder-accent/.test(row(number).className);
  expect([1, 2, 3].map(tinted)).toEqual([false, true, false]);
  /* Stepping onto an unchosen variant frames it, in no accent. */
  await act(async () => { document.querySelector<HTMLElement>('[data-prototype-show="1"]')!.click(); });
  expect(document.querySelector('[data-prototype-show="1"]')?.getAttribute("aria-current")).toBe("true");
  expect([1, 2, 3].map(tinted)).toEqual([false, true, false]);
  expect(row(1).className).toContain("border-strong");
});

/* The chip where the seat's «Потрібні ви» column is put away: it counts the
   forms that wait under the name every surface uses, and an answer stuck in
   delivery is in no count; alone it names the stuck delivery with no number. */
describe("the seat's form chip", () => {
  const notice = (taskId: string, extra: Partial<PrototypeReviewNotice> = {}): PrototypeReviewNotice => ({ id: `n-${taskId}`, project: "project-a", taskId, reviewId: `r-${taskId}`, title: `Task ${taskId}`, createdAt: "2026-10-06T10:00:00.000Z", target: { kind: "prototype-review" as const, taskId, reviewId: `r-${taskId}` }, ...extra });
  async function mountChip(notices: PrototypeReviewNotice[], compact: boolean) {
    const { PrototypeNoticeChip } = await import("./PrototypeNoticeRow");
    const { publishPrototypeNotices } = await import("./prototypeReviewStore");
    publishPrototypeNotices(notices);
    const host = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.appendChild(host as never);
    root = createRoot(host);
    await act(async () => root!.render(<PrototypeNoticeChip project="project-a" compact={compact} />));
    return host.querySelector<HTMLElement>("[data-prototype-notice-chip]");
  }
  afterEach(async () => { const { publishPrototypeNotices } = await import("./prototypeReviewStore"); publishPrototypeNotices([]); });

  for (const compact of [true, false]) {
    const where = compact ? "the phone seat card" : "the folded seat";
    test(`${where}: prototypes and questions read as «Needs you · N», without the stuck answer`, async () => {
      const chip = (await mountChip([notice("stuck", { undelivered: true, asks: "questions" }), notice("a"), notice("b", { asks: "questions" }), notice("c")], compact))!;
      expect(chip.dataset.prototypeNoticeChip).toBe("3");
      expect(chip.hasAttribute("data-prototype-notice-chip-stuck")).toBe(false);
      expect(chip.querySelector("[data-prototype-notice-chip-word]")?.textContent).toBe("Needs you · 3");
      expect(chip.textContent).toBe("Needs you · 3");
      /* It opens the first waiting form, never the stuck record ahead of it. */
      expect(chip.getAttribute("aria-label")).toBe("Needs you · 3: Task a. Go to prototype");
      if (compact) expect(chip.className).toContain("h-11");
    });

    test(`${where}: a stuck answer alone names the stuck delivery with no number`, async () => {
      const chip = (await mountChip([notice("stuck", { undelivered: true, asks: "questions" }), notice("stuck-2", { undelivered: true })], compact))!;
      expect(chip.dataset.prototypeNoticeChip).toBe("0");
      expect(chip.hasAttribute("data-prototype-notice-chip-stuck")).toBe(true);
      expect(chip.textContent).toBe(compact ? "Not delivered" : "Decision not delivered");
      expect(chip.textContent).not.toMatch(/\d|Questions/);
      expect(chip.getAttribute("aria-label")).toBe("Decision not delivered: Task stuck. Go to prototype");
    });
  }

  test("nothing left draws no chip", async () => {
    expect(await mountChip([], true)).toBeNull();
  });
});

/* The full-screen viewer over a review: the picture pressed, the frames of its
   variant to step through, a pair as one picture with its original switched in
   place, and the hand's swipes. happy-dom lays nothing out, so a pointer is
   read from the frame's corner; the browser drivers measure the rest. */
describe("the full-screen viewer", () => {
  const available = (id: string) => ({ ...media(id), available: true, url: `/media/${id}.png` });
  const video = (id: string) => ({ media: { ...media(id), mime: "video/webm" as const, available: true, url: `/media/${id}.webm` }, caption: "Walk" });
  /* Variant 1: a pair, a plain frame and a video; variant 2: one frame. */
  function pairRead(): PrototypeReviewRead {
    const read = reviewRead();
    read.rounds[0]!.variants[0]!.frames = [{ image: available("c"), original: available("o"), caption: "Board" }, { image: available("p"), caption: "Phone" }];
    read.rounds[0]!.variants[0]!.videos = [video("v")];
    read.rounds[0]!.variants[1]!.frames = [{ image: available("r"), caption: "Roomy board" }];
    return read;
  }
  const lightbox = () => document.querySelector<HTMLElement>("[role=dialog] [data-lightbox-position]")?.closest<HTMLElement>("[role=dialog]") ?? null;
  const place = () => lightbox()?.querySelector("[data-lightbox-position]")?.textContent ?? null;
  const caption = () => lightbox()?.querySelector("[data-lightbox-caption]")?.textContent ?? null;
  const visible = () => [...lightbox()!.querySelectorAll<HTMLImageElement>("img")].filter((image) => !image.hidden);
  const scale = () => /scale\(([\d.]+)\)/.exec(visible()[0]!.style.transform)![1];
  const press = (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click(); });
  const key = (name: string) => act(async () => { dom.document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

  describe("prototype video audio", () => {
    let audio: ReturnType<typeof fakeAudioSession>;
    const player = () => document.querySelector<HTMLVideoElement>("[data-prototype-video]")!;
    beforeEach(() => {
      phoneLayout = true;
      Object.defineProperty(dom.navigator, "userAgent", { configurable: true, value: "iPhone" });
      audio = fakeAudioSession();
      allowSharedAudio();
    });
    afterEach(() => {
      audio.restore();
      Reflect.deleteProperty(dom.navigator, "userAgent");
    });

    test.each(["pause", "ended", "error", "emptied", "unmount"])("play holds playback until %s", async stop => {
      await mountReview(pairRead());
      const element = player();
      expect(audio.session.type).toBe("ambient");
      await element.play();
      expect(audio.session.type).toBe("playback");
      await act(async () => {
        if (stop === "unmount") { root!.unmount(); root = null; }
        else if (stop === "pause") element.pause();
        else element.dispatchEvent(new Event(stop));
      });
      element.dispatchEvent(new Event("volumechange"));
      expect(audio.changes).toEqual(["auto", "ambient", "playback", "ambient"]);
    });

    test("switching rounds replaces the source and releases its owner", async () => {
      const read = twoRounds();
      read.rounds[0]!.variants = pairRead().rounds[0]!.variants;
      read.rounds[1]!.variants[0]!.videos = [video("b")];
      await mountReview(read);
      const old = player();
      const source = old.src;
      await old.play();
      await press("[data-prototype-round][aria-pressed=false]");
      expect(player().src).not.toBe(source);
      old.dispatchEvent(new Event("play"));
      expect(audio.changes).toEqual(["auto", "ambient", "playback", "ambient"]);
    });

    test("a call takes priority across overlapping videos until the last player pauses", async () => {
      const read = pairRead();
      read.rounds[0]!.variants[1]!.videos = [video("w")];
      await mountReview(read);
      const elements = document.querySelectorAll<HTMLVideoElement>("[data-prototype-video]");
      await elements[0]!.play();
      await elements[1]!.play();
      elements[0]!.pause();
      const hangUp = holdAudioSession("play-and-record");
      try {
        await elements[0]!.play();
        elements[1]!.pause();
        expect(audio.session.type).toBe("play-and-record");
      } finally { hangUp(); }
      expect(audio.session.type).toBe("playback");
      elements[0]!.pause();
      expect(audio.changes).toEqual(["auto", "ambient", "playback", "play-and-record", "playback", "ambient"]);
    });

    test("only audible playback takes a session as tracks and volume change", async () => {
      const tracks = Object.assign(new dom.EventTarget(), { length: 0, 0: { enabled: true } });
      Object.defineProperty(dom.HTMLVideoElement.prototype, "audioTracks", { configurable: true, value: tracks });
      try { await mountReview(pairRead()); }
      finally { Reflect.deleteProperty(dom.HTMLVideoElement.prototype, "audioTracks"); }
      const element = player();
      await element.play();
      expect(audio.session.type).toBe("ambient");
      element.muted = true;
      tracks.length = 1;
      element.dispatchEvent(new Event("loadedmetadata"));
      element.muted = false;
      element.volume = 0;
      element.dispatchEvent(new Event("volumechange"));
      expect(audio.changes).toEqual(["auto", "ambient"]);
      element.volume = 1;
      element.dispatchEvent(new Event("volumechange"));
      expect(audio.session.type).toBe("playback");
      tracks[0].enabled = false;
      tracks.dispatchEvent(new dom.Event("change"));
      expect(audio.session.type).toBe("ambient");
      tracks[0].enabled = true;
      tracks.dispatchEvent(new dom.Event("change"));
      expect(audio.session.type).toBe("playback");
      element.muted = true;
      element.dispatchEvent(new Event("volumechange"));
      expect(audio.session.type).toBe("ambient");
    });

    test("desktop playback leaves the audio session alone", async () => {
      Reflect.deleteProperty(dom.navigator, "userAgent");
      phoneLayout = false;
      await mountReview(pairRead());
      await player().play();
      player().pause();
      expect(audio.changes).toEqual(["auto", "ambient"]);
    });
  });

  /* One finger at fit, from one point to another, as the phone sends it. */
  const swipe = async (from: [number, number], to: [number, number]) => {
    const target = visible()[0]!;
    const fire = (type: string, [x, y]: [number, number]) => target.dispatchEvent(new dom.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", isPrimary: true, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y }) as unknown as Event);
    await act(async () => { fire("pointerdown", from); });
    await act(async () => { fire("pointermove", [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]); });
    await act(async () => { fire("pointermove", to); });
    await act(async () => { fire("pointerup", to); });
  };

  test("tiles open the round gallery across variants and close back to the last shown tile", async () => {
    await mountReview(pairRead());
    await press('[data-prototype-tile="1:f1"]');
    expect(place()).toBe("2 / 3");
    expect(caption()).toContain("1 · Compact — Phone");
    await key("ArrowRight"); expect(place()).toBe("3 / 3");
    expect(caption()).toContain("2 · Roomy — Roomy board");
    await key("Escape");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(lightbox()).toBeNull();
    expect(document.querySelector("[data-prototype-review]")).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-prototype-tile")).toBe("2:f0");
  });

  test("identical frame URLs keep each tile's caption, position and return focus on desktop and phone", async () => {
    for (const phone of [false, true]) {
      phoneLayout = phone;
      const read = reviewRead();
      read.rounds[0]!.variants[0]!.frames[0]!.image = available("c");
      read.rounds[0]!.variants[1]!.frames[0]!.image = read.rounds[0]!.variants[0]!.frames[0]!.image;
      await mountReview(read);
      await press('[data-prototype-tile="2:f0"]');
      expect([place(), caption()?.includes("2 · Roomy — Board")]).toEqual(["2 / 2", true]);
      await key("ArrowLeft");
      expect([place(), caption()?.includes("1 · Compact — Board")]).toEqual(["1 / 2", true]);
      await key("ArrowRight");
      expect([place(), caption()?.includes("2 · Roomy — Board")]).toEqual(["2 / 2", true]);
      await key("Escape");
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(document.activeElement?.getAttribute("data-prototype-tile")).toBe("2:f0");
      await act(async () => root?.unmount());
      root = null;
      dom.document.body.innerHTML = "";
    }
  });

  test("a pair is one picture: the switch puts the original in its place at the same zoom, and a step returns to the changed side unzoomed", async () => {
    await mountReview(pairRead());
    /* The desktop draws the pair side by side; a press on the original opens the pair showing it. */
    await press('[data-prototype-tile="1:f0"]');
    expect(place()).toBe("1 / 3");
    expect(visible().map((image) => image.getAttribute("src"))).toEqual(["/media/c.png"]);
    expect(caption()).toContain("Board · Changed");
    const side = (name: "before" | "after") => lightbox()!.querySelector<HTMLElement>(`[data-lightbox-compare-side="${name}"]`)!;
    expect([side("before").getAttribute("aria-pressed"), side("after").getAttribute("aria-pressed")]).toEqual(["false", "true"]);
    /* Both sides are loaded with the pair, so the switch shows the other at once. */
    expect(lightbox()!.querySelectorAll("img[data-lightbox-side]")).toHaveLength(2);
    await act(async () => { side("after").click(); });
    expect(visible().map((image) => image.getAttribute("src"))).toEqual(["/media/c.png"]);
    expect(caption()).toContain("Board · Changed");
    await key("+");
    expect(scale()).toBe("1.4");
    await act(async () => { side("before").click(); });
    expect(visible().map((image) => image.getAttribute("src"))).toEqual(["/media/o.png"]);
    expect(scale()).toBe("1.4");
    expect(lightbox()).not.toBeNull();
    await key("ArrowRight");
    expect(place()).toBe("2 / 3");
    expect(scale()).toBe("1");
    expect(lightbox()!.querySelector("[data-lightbox-compare]")).toBeNull();

  });

  test("a finger swipes to the neighbouring picture and back, and a drag down closes the viewer and nothing else", async () => {
    await mountReview(pairRead());
    await press('[data-prototype-tile="1:f0"]');
    expect(place()).toBe("1 / 3");
    await swipe([300, 400], [180, 404]);
    expect(place()).toBe("2 / 3");

    /* A further swipe reaches the next variant. */
    await swipe([300, 400], [180, 400]);
    expect(place()).toBe("3 / 3");
    await swipe([180, 400], [300, 400]);
    expect(place()).toBe("2 / 3");
    await swipe([300, 200], [300, 360]);
    expect(lightbox()).toBeNull();
    expect(document.querySelector("[data-prototype-review]")).not.toBeNull();
  });

  test("the phone gallery has square contained images, pairs in the Lightbox and a fixed footer", async () => {
    phoneLayout = true;
    await mountReview(pairRead());
    const sheet = document.querySelector<HTMLElement>("[data-mobile2-sheet=prototype-review]")!;
    expect(sheet.className).toContain("h-full");
    expect(document.querySelector("[data-prototype-pair-mode]")).toBeNull();
    expect(document.querySelector("[data-prototype-grid]")?.className).toContain("grid-cols-2");
    expect(document.querySelector("[data-prototype-tile-square]")?.className).toContain("aspect-square");
    expect(document.querySelector("[data-prototype-tile] img")?.className).toContain("object-contain");
    await press('[data-prototype-tile="1:f0"]');
    expect(place()).toBe("1 / 3");
    expect(visible().map(image => image.getAttribute("src"))).toEqual(["/media/c.png"]);
    expect(lightbox()!.querySelector("[data-lightbox-compare]")).not.toBeNull();
    await key("Escape");
    expect(sheet.querySelector("[data-mobile2-sheet-body] [data-prototype-save]")).toBeNull();
    expect(sheet.querySelector("[data-prototype-save]")).not.toBeNull();
    expect(document.querySelector("[data-prototype-video]")).not.toBeNull();
  });

});


/* The orchestrator's first form (a form without a task): its questions can be answered but not skipped, and with no
   Telegram relay or bot there is no Telegram line to report on. */
describe("a form with no Telegram channel and questions that cannot be skipped", () => {
  const formQuestions = [
    { id: "first", text: "What should I do first?", other: true, skippable: false, options: [{ label: "A tour of the code — one agent, read-only", recommended: true }, { label: "Fix issue #12 — a builder and a reviewer" }, { label: "Add tests — a builder and a reviewer" }] },
  ];
  async function mountForm(post: { state: "failed" | "sent"; reason?: string } | null, withSkippable = true) {
    const data = reviewRead(); data.rounds[0]!.variants = [];
    data.rounds[0]!.questions = withSkippable ? formQuestions : formQuestions.map(({ skippable: _skippable, ...q }) => q);
    if (post) data.rounds[0]!.telegramPost = { key: "automatic", at: "2026-10-13T00:00:00Z", ...post };
    globalThis.fetch = (async () => new Response(JSON.stringify(data), { status: 200 })) as unknown as typeof fetch;
    const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
    await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="First form" onClose={() => {}} />); await new Promise(r => setTimeout(r, 20)); });
  }
  test.each([false, true])("skippable:false removes the Already decided row, and without it the row is there (phone=%s)", async phone => {
    phoneLayout = phone;
    await mountForm(null);
    expect(document.querySelector('[data-prototype-question="first"]')).not.toBeNull();
    expect(document.querySelector("[data-prototype-question-skip]")).toBeNull();
    await act(async () => root?.unmount()); root = null; document.body.innerHTML = "";
    await mountForm(null, false);
    expect(document.querySelector('[data-prototype-question-skip="first"]')).not.toBeNull();
  });
  test.each(["no_relay", "bot_not_connected"])("a failed post for %s leaves no Telegram line", async reason => {
    await mountForm({ state: "failed", reason });
    expect(document.querySelector('[data-prototype-question="first"]')).not.toBeNull();
    expect(document.querySelector("[data-prototype-telegram-actions]")).toBeNull();
  });
  test.each(["paused", "forbidden", "no_target"])("a failed post for %s keeps its line and its resend", async reason => {
    await mountForm({ state: "failed", reason });
    expect(document.querySelector("[data-prototype-telegram-actions]")).not.toBeNull();
    expect(document.querySelector("[data-prototype-telegram-resend]")).not.toBeNull();
  });
});

describe("short questionnaire", () => {
  const questions = [
    { id: "place", text: "Where?", options: [{ label: "Here", recommended: true }, { label: "There" }] },
    { id: "scope", text: "Which surfaces?", multiple: true, options: [{ label: "Desktop", recommended: true }, { label: "Phone" }] },
    { id: "timing", text: "When?", other: true, options: [{ label: "Now", recommended: true }, { label: "Later" }] },
  ];
  async function mountQuestions(phone = false, answered = false) {
    phoneLayout = phone;
    const data = reviewRead(); data.rounds[0]!.variants = []; data.rounds[0]!.questions = questions;
    if (answered) data.rounds[0]!.decision = { chosen: [], answers: questions.map(q => ({ questionId: q.id, options: [0] })), skipped: true, comment: "", at: data.rounds[0]!.createdAt, delivery: { state: "sent", retryable: false } };
    const posted: unknown[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)); posted.push(body);
        data.rounds[0]!.decision = { chosen: [], answers: body.answers ?? questions.map(q => ({ questionId: q.id, options: [0] })), ...(body.skip ? { skipped: true as const } : {}), comment: body.comment, at: data.rounds[0]!.createdAt, delivery: { state: "sent", retryable: false } };
      }
      return new Response(JSON.stringify(data), { status: 200 });
    }) as typeof fetch;
    const host = document.createElement("div"); document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); await new Promise(r => setTimeout(r,20)); });
    return posted;
  }
  const click = async (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click(); });
  test.each([false, true])("skip one question, save once and read the decided skip (phone=%s)", async phone => {
    const posted = await mountQuestions(phone);
    const row = document.querySelector<HTMLButtonElement>('[data-prototype-question-skip="scope"]');
    expect(row).not.toBeNull();
    expect(row!.getAttribute("role")).toBe("checkbox");
    expect(row!.tabIndex).toBe(0);
    expect(row!.closest('[role="group"], [role="radiogroup"]')).toBeNull();
    expect(row!.textContent).toBe("Already decided");
    expect(row!.getAttribute("aria-label")).toBe("Already decided: skip this question, it is no longer relevant");
    expect(row!.title).toBe("Already decided: skip this question, it is no longer relevant");
    const footerSkip = document.querySelector<HTMLButtonElement>("[data-prototype-skip]");
    expect(footerSkip).not.toBeNull();
    expect(footerSkip!.textContent).toBe("Skip");
    expect(footerSkip!.textContent).not.toBe(row!.textContent);
    await click('[data-prototype-question-skip="scope"]');
    const pressed = document.querySelector<HTMLButtonElement>('[data-prototype-question-skip="scope"]')!;
    expect(pressed.textContent).toBe("Skipped");
    expect(pressed.className).toContain("font-semibold");
    expect(pressed.querySelector("[data-prototype-skip-mark]")!.className).toContain("bg-strong");
    expect(document.querySelector('[data-prototype-question="scope"] [role="radiogroup"], [data-prototype-question="scope"] [role="group"]')!.className).toContain("opacity-60");
    expect(document.querySelector('[data-prototype-question="place"] [role="radiogroup"], [data-prototype-question="place"] [role="group"]')!.className).not.toContain("opacity-60");
    expect(document.querySelector('[data-prototype-question="scope"]')?.hasAttribute("data-prototype-question-skipped")).toBe(true);
    expect(document.querySelector('[data-prototype-option="scope:0"]')?.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[data-prototype-question="scope"] [data-prototype-hint]')).toBeNull();
    await click("[data-prototype-save]");
    expect(posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, chosen: [], comment: "", answers: [{ questionId: "place", options: [0] }, { questionId: "scope", options: [], skipped: true }, { questionId: "timing", options: [0] }] }]);
    const saved = document.querySelector<HTMLButtonElement>('[data-prototype-question-skip="scope"]')!;
    expect(saved.disabled).toBe(true); expect(saved.getAttribute("aria-checked")).toBe("true");
    expect(saved.textContent).toBe("Skipped: already decided or no longer relevant");
    expect(saved.className).not.toContain("opacity-60");
    expect(document.querySelector('[data-prototype-question="place"] [data-prototype-question-skip]')).toBeNull();
    expect(document.querySelector('[data-prototype-question="timing"] [data-prototype-question-skip]')).toBeNull();
  });
  test.each([false, true])("a skip toggles back to the recommendation or un-skips with an option (phone=%s)", async phone => {
    await mountQuestions(phone);
    expect(document.querySelector('[data-prototype-question-skip="place"]')).not.toBeNull();
    await click('[data-prototype-question-skip="place"]');
    await click('[data-prototype-option="place:1"]');
    expect(document.querySelector('[data-prototype-question-skip="place"]')!.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[data-prototype-option="place:1"]')!.getAttribute("aria-checked")).toBe("true");
    await click('[data-prototype-question-skip="place"]');
    await click('[data-prototype-question-skip="place"]');
    expect(document.querySelector('[data-prototype-option="place:0"]')!.getAttribute("aria-checked")).toBe("true");
    await click('[data-prototype-other="timing"]');
    expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(true);
    await click('[data-prototype-question-skip="timing"]');
    expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(false);
    await click('[data-prototype-other="timing"]');
    expect(document.querySelector('[data-prototype-question-skip="timing"]')!.getAttribute("aria-checked")).toBe("false");
  });
  test.each([false, true])("an empty multiple answer becomes savable by skipping (phone=%s)", async phone => {
    await mountQuestions(phone);
    await click('[data-prototype-option="scope:0"]');
    expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(true);
    expect(document.body.textContent).toContain("Answer or skip every question");
    expect(document.querySelector('[data-prototype-question-skip="scope"]')).not.toBeNull();
    await click('[data-prototype-question-skip="scope"]');
    expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(false);
  });
  test("questions only preselect recommendations, single and multiple choices and shared other save once", async () => {
    const posted = await mountQuestions();
    expect(Boolean(document.querySelector("[data-prototype-variants]"))).toBe(false);
    expect(Boolean(document.querySelector("[data-prototype-stage]"))).toBe(false);
    expect(document.querySelectorAll("[data-prototype-recommended]")).toHaveLength(3);
    expect(document.querySelector('[data-prototype-option="place:0"]')?.getAttribute("aria-checked")).toBe("true");
    await click('[data-prototype-option="place:1"]');
    expect(document.querySelector('[data-prototype-option="place:0"]')?.getAttribute("aria-checked")).toBe("false");
    await click('[data-prototype-option="scope:1"]');
    await click('[data-prototype-other="timing"]');
    expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(true);
    const field = document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
    const props = (field as unknown as Record<string, { onChange: (e: { target: { value: string } }) => void }>)[Object.keys(field).find(k => k.startsWith("__reactProps$"))!]!;
    await act(async () => props.onChange({ target: { value: "  Start after lunch.\nKeep this.  " } }));
    await click("[data-prototype-save]");
    expect(posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, chosen: [], comment: "  Start after lunch.\nKeep this.  ", answers: [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0,1] }, { questionId: "timing", options: [], other: true }] }]);
  });
  test("images accompanying questions keep variant choices optional", async () => {
    const read = reviewRead();
    read.rounds[0]!.questions = questions;
    await mountReview(read);
    expect(document.querySelector<HTMLButtonElement>("[data-prototype-save]")!.disabled).toBe(false);
    expect(document.querySelector("[data-prototype-decide]")?.textContent).not.toContain("Choose one or more");
  });
  test("the Questions section label shows over the list only beside images", async () => {
    await mountQuestions();
    expect(document.querySelector("[data-prototype-questions-label]")).toBeNull();
    /* The first review is closed before the second opens: a tree left mounted would still follow the draft store. */
    await act(async () => root?.unmount());
    await mountReview((() => { const read = reviewRead(); read.rounds[0]!.questions = questions; return read; })());
    expect(document.querySelector("[data-prototype-questions-label]")?.textContent).toBe("Questions");
  });
  test("a question's number sits in its own column so wrapped text keeps one left edge", async () => {
    await mountQuestions();
    const number = document.querySelector("[data-prototype-question] [data-prototype-question-number]")!;
    expect(number.nextElementSibling?.tagName).toBe("P");
    expect(number.parentElement?.className).toContain("flex");
  });
  test("phone skip posts only skip and leaves read-only recommended answers", async () => {
    const posted = await mountQuestions(true);
    expect(document.querySelector("[data-prototype-actions]")?.contains(document.querySelector("[data-prototype-skip]"))).toBe(true);
    await click("[data-prototype-skip]");
    expect(posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, chosen: [], comment: "", skip: true }]);
    expect(document.querySelector("[data-prototype-skipped]")).not.toBeNull();
    expect(document.querySelector<HTMLButtonElement>('[data-prototype-option="place:0"]')?.disabled).toBe(true);
  });
  test("marks carry no letters and the recommended pill sits beside the words", async () => {
    await mountQuestions();
    for (const mark of document.querySelectorAll("[data-prototype-mark]")) expect(mark.textContent).toBe("");
    for (const pill of document.querySelectorAll("[data-prototype-recommended]")) expect(pill.closest("[data-prototype-option]")?.tagName).toBe("BUTTON");
  });
  test("a questions-only review is titled Questions, not Prototype review", async () => {
    await mountQuestions();
    expect(document.querySelector("[role=dialog] header p")?.textContent).toBe("Questions · Layout task");
    expect(document.body.textContent).not.toContain("Prototype review");
  });
  test("an answered questionnaire fades unpicked options, drops the hint and shows one status line", async () => {
    await mountQuestions(false, true);
    expect(document.querySelector('[data-prototype-option="place:1"]')?.className).toContain("opacity-60");
    expect(document.querySelector('[data-prototype-option="place:0"]')?.className).not.toContain("opacity-60");
    expect(document.body.textContent).not.toContain("Choose any");
    const footer = document.querySelector("[data-prototype-decision]")!;
    expect(footer.textContent).toContain("Skipped, recommended answers taken");
    expect(footer.textContent).not.toMatch(/answered|No comment/i);
  });
  const escape = async () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  const typeComment = async (value: string) => {
    const field = document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
    const props = (field as unknown as Record<string, { onChange: (e: { target: { value: string } }) => void }>)[Object.keys(field).find(k => k.startsWith("__reactProps$"))!]!;
    await act(async () => props.onChange({ target: { value } }));
  };
  test("closing after only an answer changed asks about the answers, not a comment", async () => {
    await mountQuestions();
    await escape();
    expect(document.querySelector("[data-prototype-guard]")).toBeNull();
    await click('[data-prototype-option="place:1"]');
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("");
    await escape();
    const guard = document.querySelector("[data-prototype-guard]")!;
    expect(guard.textContent).toContain("Discard the unsaved answers?");
    expect(guard.textContent).not.toMatch(/comment/i);
  });
  test("closing an images-only review with a comment keeps the comment wording", async () => {
    await mountReview(reviewRead());
    await typeComment("Tighter spacing.");
    await escape();
    expect(document.querySelector("[data-prototype-guard]")!.textContent).toContain("Discard the unsaved comment?");
  });
  test("an open questionnaire keeps the hint and unfaded options", async () => {
    await mountQuestions();
    expect(document.body.textContent).toContain("Choose any");
    expect(document.querySelector('[data-prototype-option="place:1"]')?.className).not.toContain("opacity-60");
  });
});

describe("a saved decision answers at once", () => {
  const typeComment = async (value: string) => {
    const field = document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
    const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find((key) => key.startsWith("__reactProps$"))!]!;
    await act(async () => { props.onChange({ target: { value } }); });
  };
  /* The server answers a save only when the case lets it, as a seat that does not answer would hold it. */
  function heldServer(answer: (body: { chosen: number[]; comment: string }) => Response) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const posted: unknown[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(JSON.stringify(reviewRead()), { status: 200 });
      const body = JSON.parse(String(init.body));
      posted.push(body);
      await held;
      return answer(body);
    }) as typeof fetch;
    return { release, posted };
  }
  async function mount(onClose: () => void = () => {}) {
    const host = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.appendChild(host as never);
    root = createRoot(host);
    await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={onClose} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  }

  const earlierId = `pr_${"a".repeat(32)}`;
  const draftOf = (id: string) => dom.localStorage.getItem(`llv.prototypeReview.draft:${id}`);
  const pressClose = () => act(async () => { document.querySelector<HTMLElement>("[data-prototype-close]")!.click(); });
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  test("a save reads as saved at once while the server writes it, sends once, and a close pressed meanwhile closes at once (audit B12)", async () => {
    const server = heldServer((body) => {
      const read = reviewRead(body);
      read.rounds[0]!.decision!.delivery = { state: "pending", retryable: true, phase: "saved" };
      return new Response(JSON.stringify(read), { status: 200 });
    });
    let closed = 0;
    await mount(() => { closed += 1; });
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await typeComment("Roomier, please.");
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    expect(server.posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, chosen: [2], comment: "Roomier, please." }]);
    // The server has not answered: the review already reads as the saved decision, with nothing left to press twice.
    expect(document.querySelector("[data-prototype-comment-field]")).toBeNull();
    expect(document.querySelector("[data-prototype-save]")).toBeNull();
    expect([...document.querySelectorAll<HTMLElement>("[data-prototype-chosen]")].map((chip) => chip.dataset.prototypeChosen)).toEqual(["2"]);
    expect(document.querySelector("[data-prototype-comment]")?.textContent).toBe("Roomier, please.");
    const line = document.querySelector<HTMLElement>("[data-prototype-delivery]")!;
    expect(line.dataset.prototypeDeliveryPhase).toBe("saved");
    expect(line.textContent).toBe("Decision saved");
    // A close closes at once and asks nothing.
    await pressClose();
    expect(document.querySelector("[data-prototype-guard]")).toBeNull();
    expect(closed).toBe(1);
    await act(async () => { server.release(); });
    await settle();
    expect(server.posted).toHaveLength(1);
    expect(document.querySelector<HTMLElement>("[data-prototype-delivery]")!.dataset.prototypeDeliveryPhase).toBe("saved");
  });

  test("a save the server refuses reopens the round with the choice and the words where they were, and says why", async () => {
    const server = heldServer(() => new Response(JSON.stringify({ error: "prototype review is unavailable" }), { status: 503 }));
    let closed = 0;
    await mount(() => { closed += 1; });
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="1"]')!.click(); });
    await typeComment("Keep these words.");
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    expect(document.querySelector("[data-prototype-comment-field]")).toBeNull();
    await act(async () => { server.release(); });
    await settle();
    expect(closed).toBe(0);
    expect(document.querySelector("[data-prototype-decision]")).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("Keep these words.");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="1"]')!.getAttribute("aria-checked")).toBe("true");
    // The banner leads with the same words as the seat card, so the refusal says the answer was not saved.
    expect(document.querySelector("[data-prototype-error]")?.textContent?.trim()).toBe("The answer was not saved: prototype review is unavailable");
    expect(JSON.parse(draftOf(earlierId)!)).toMatchObject({ comment: "Keep these words.", chosen: [1] });
    // A retry sends the same answer.
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    expect(server.posted).toHaveLength(2);
    expect(server.posted[1]).toEqual(server.posted[0]);
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("Keep these words.");
    // The words are still unsaved, so a close asks first.
    await pressClose();
    expect(document.querySelector("[data-prototype-guard]")).not.toBeNull();
    expect(closed).toBe(0);
  });

  /* The page's one review surface, as the board mounts it: closing and opening another task really unmount the review. */
  function hostServer(answer: "commit" | "refuse") {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let decided: { chosen: number[]; comment: string } | null = null;
    const posted: unknown[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const taskId = decodeURIComponent(String(url).split("/")[3] ?? "");
      if (init?.method !== "POST") {
        const read = reviewRead(taskId === "task-1" ? decided ?? undefined : undefined);
        if (taskId !== "task-1") read.rounds[0]!.id = `pr_${"c".repeat(32)}`;
        if (read.rounds[0]!.decision) read.rounds[0]!.decision.delivery = { state: "pending", retryable: true, phase: "delivering" };
        return new Response(JSON.stringify({ ...read, taskId }), { status: 200 });
      }
      const body = JSON.parse(String(init.body));
      posted.push(body);
      await held;
      if (answer === "refuse") return new Response(JSON.stringify({ error: "prototype review is unavailable" }), { status: 503 });
      decided = { chosen: body.chosen, comment: body.comment };
      const read = reviewRead(decided);
      read.rounds[0]!.decision!.delivery = { state: "pending", retryable: true, phase: "saved" };
      return new Response(JSON.stringify(read), { status: 200 });
    }) as typeof fetch;
    return { release, posted };
  }
  async function mountHost() {
    const host = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.appendChild(host as never);
    root = createRoot(host);
    await act(async () => { root!.render(<PrototypeReviewHost tasks={[]} />); });
  }
  const openReview = async (taskId: string) => {
    await act(async () => { openPrototypeReview({ kind: "prototype-review", taskId, reviewId: `pr_${"a".repeat(32)}`, from: "card" }); });
    await settle();
  };
  const reviewOf = () => document.querySelector<HTMLElement>("[data-prototype-review]");

  test("a refused save whose review was replaced meanwhile comes back with the choice, the exact words and the reason when the review opens again", async () => {
    const server = hostServer("refuse");
    await mountHost();
    await openReview("task-1");
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await typeComment("  Roomier,\nplease. ");
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    // Another task's review takes the surface: the first one is unmounted with its save in flight.
    await openReview("task-2");
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("");
    await act(async () => { server.release(); });
    await settle();
    await pressClose();
    expect(reviewOf()).toBeNull();
    await openReview("task-1");
    expect(server.posted).toHaveLength(1);
    expect(document.querySelector("[data-prototype-decision]")).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("  Roomier,\nplease. ");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="1"]')!.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector("[data-prototype-error]")?.textContent).toContain("prototype review is unavailable");
    // Once the review has it again, it is not kept twice: a discard and a reopen start clean.
    await pressClose();
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-guard-discard]")!.click(); });
    expect(reviewOf()).toBeNull();
    await openReview("task-1");
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("");
    expect(document.querySelector("[data-prototype-error]")).toBeNull();
  });

  test("a refused save whose review was closed while it was on its way comes back with its choice when the review opens again", async () => {
    const server = hostServer("refuse");
    await mountHost();
    await openReview("task-1");
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    // The save reads as decided, so one press closes.
    await pressClose();
    expect(reviewOf()).toBeNull();
    await act(async () => { server.release(); });
    await settle();
    await openReview("task-1");
    expect(document.querySelector("[data-prototype-decision]")).toBeNull();
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector("[data-prototype-error]")?.textContent).toContain("prototype review is unavailable");
  });

  test("a save closes at once, before the server has written it; it opens again on the saved decision", async () => {
    const server = hostServer("commit");
    await mountHost();
    await openReview("task-1");
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await typeComment("Roomier, please.");
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    await pressClose();
    expect(reviewOf()).toBeNull();
    await act(async () => { server.release(); });
    await settle();
    expect(document.querySelector("[data-prototype-guard]")).toBeNull();
    await openReview("task-1");
    expect(server.posted).toHaveLength(1);
    expect(document.querySelector("[data-prototype-comment-field]")).toBeNull();
    expect(document.querySelector("[data-prototype-comment]")?.textContent).toBe("Roomier, please.");
    expect(document.querySelector<HTMLElement>("[data-prototype-delivery]")!.dataset.prototypeDeliveryPhase).toBe("delivering");
  });

  /* Two waiting rounds of one task: the earlier one is saved, the later one may still hold the operator's words. */
  const earlier = `pr_${"a".repeat(32)}`;
  const later = `pr_${"b".repeat(32)}`;
  function twoRoundServer() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let decided: { chosen: number[]; comment: string } | null = null;
    const posted: unknown[] = [];
    const read = (): PrototypeReviewRead => {
      const first = reviewRead(decided ?? undefined).rounds[0]!;
      if (first.decision) first.decision.delivery = { state: "pending", retryable: true, phase: "saved" };
      return { taskId: "task-1", waitingReviewId: later, rounds: [first, { ...reviewRead().rounds[0]!, id: later, title: "Spacing", createdAt: "2026-10-06T12:00:00.000Z" }] };
    };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(JSON.stringify(read()), { status: 200 });
      const body = JSON.parse(String(init.body));
      posted.push(body);
      await held;
      decided = { chosen: body.chosen, comment: body.comment };
      return new Response(JSON.stringify(read()), { status: 200 });
    }) as typeof fetch;
    return { release, posted };
  }
  /* Opens the later round, writes its words if any, then saves the earlier round's choice and presses Close while the server holds the save. */
  async function saveEarlierAndClose(laterWords: string) {
    const server = twoRoundServer();
    await mountHost();
    await act(async () => { openPrototypeReview({ kind: "prototype-review", taskId: "task-1", reviewId: later, from: "card" }); });
    await settle();
    if (laterWords) await typeComment(laterWords);
    await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${earlier}"]`)!.click(); });
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    await pressClose();
    await act(async () => { server.release(); });
    await settle();
    expect(server.posted).toEqual([{ reviewId: earlier, chosen: [2], comment: "" }]);
  }

  test("a close while a save is on its way asks when another round still holds unsaved words; keeping leaves them exact, discarding closes", async () => {
    await saveEarlierAndClose("  Tighter,\nplease. ");
    expect(reviewOf()).not.toBeNull();
    expect(document.querySelector("[data-prototype-guard]")).not.toBeNull();
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-guard-keep]")!.click(); });
    expect(document.querySelector("[data-prototype-guard]")).toBeNull();
    // The earlier round is decided; the later one still waits with its words as they were written.
    await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${later}"]`)!.click(); });
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("  Tighter,\nplease. ");
    await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${earlier}"]`)!.click(); });
    expect(document.querySelector("[data-prototype-comment-field]")).toBeNull();
    expect(document.querySelector<HTMLElement>("[data-prototype-delivery]")!.dataset.prototypeDeliveryPhase).toBe("saved");
    // A close now asks again, and only the discard closes.
    await pressClose();
    expect(document.querySelector("[data-prototype-guard]")).not.toBeNull();
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-guard-discard]")!.click(); });
    expect(reviewOf()).toBeNull();
  });

  test("a close while a save is on its way closes at once when no other round holds unsaved words", async () => {
    await saveEarlierAndClose("");
    expect(reviewOf()).toBeNull();
    expect(document.querySelector("[data-prototype-guard]")).toBeNull();
  });


  test("a reload restores the draft: the choice, the exact words and nothing else", async () => {
    const server = heldServer(() => new Response("{}", { status: 500 }));
    await mount();
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await typeComment("  Roomier,\nplease. ");
    expect(JSON.parse(draftOf(earlierId)!)).toMatchObject({ chosen: [2], comment: "  Roomier,\nplease. ", reject: false, taskId: "task-1", project: "project-a" });
    await act(async () => root?.unmount());
    root = null;
    dom.document.body.innerHTML = "";
    // A new page: the module's memory is gone and only this browser's storage is left.
    reloadDecisionDraftsForTests();
    await mount();
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("  Roomier,\nplease. ");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="1"]')!.getAttribute("aria-checked")).toBe("false");
    expect(server.posted).toHaveLength(0);
  });

  test("a reload restores a rejection with its corrections", async () => {
    heldServer(() => new Response("{}", { status: 500 }));
    await mount();
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-reject]")!.click(); });
    await typeComment("Simplify every frame.");
    await act(async () => root?.unmount());
    root = null;
    dom.document.body.innerHTML = "";
    reloadDecisionDraftsForTests();
    await mount();
    expect(document.querySelector<HTMLElement>("[data-prototype-reject]")!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("Simplify every frame.");
  });

  test("a draft left as the form opened stores nothing", async () => {
    heldServer(() => new Response("{}", { status: 500 }));
    await mount();
    await typeComment("x");
    expect(draftOf(earlierId)).not.toBeNull();
    await typeComment("");
    expect(draftOf(earlierId)).toBeNull();
  });

  test("a saved decision clears its draft, and the round opens on the record", async () => {
    const server = hostServer("commit");
    await mountHost();
    await openReview("task-1");
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await typeComment("Roomier, please.");
    expect(draftOf(earlierId)).not.toBeNull();
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    // The press alone does not clear it: the words are kept until the server has them.
    expect(draftOf(earlierId)).not.toBeNull();
    await act(async () => { server.release(); });
    await settle();
    expect(draftOf(earlierId)).toBeNull();
    await pressClose();
    await openReview("task-1");
    expect(document.querySelector("[data-prototype-comment-field]")).toBeNull();
    expect(document.querySelector("[data-prototype-comment]")?.textContent).toBe("Roomier, please.");
  });

  test("a save that lands after the window was closed still clears the draft", async () => {
    const server = hostServer("commit");
    await mountHost();
    await openReview("task-1");
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-save]")!.click(); });
    await settle();
    await pressClose();
    expect(reviewOf()).toBeNull();
    expect(draftOf(earlierId)).not.toBeNull();
    await act(async () => { server.release(); });
    await settle();
    expect(draftOf(earlierId)).toBeNull();
  });

  test("another review replacing the window keeps the typed words for when it opens again", async () => {
    hostServer("commit");
    await mountHost();
    await openReview("task-1");
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.click(); });
    await typeComment("  Roomier,\nplease. ");
    // No save and no close: a notice opens another task's review over this one.
    await openReview("task-2");
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.getAttribute("aria-checked")).toBe("false");
    await openReview("task-1");
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("  Roomier,\nplease. ");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="2"]')!.getAttribute("aria-checked")).toBe("true");
  });

  test("a draft is never applied to a different round: the other round of the task opens clean, and a stored draft for other questions is not used", async () => {
    twoRoundServer();
    await mountHost();
    await act(async () => { openPrototypeReview({ kind: "prototype-review", taskId: "task-1", reviewId: later, from: "card" }); });
    await settle();
    await typeComment("Tighter, please.");
    await act(async () => { document.querySelector<HTMLElement>('[data-prototype-choose="1"]')!.click(); });
    expect(draftOf(later)).not.toBeNull();
    expect(draftOf(earlier)).toBeNull();
    await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${earlier}"]`)!.click(); });
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("");
    expect(document.querySelector<HTMLElement>('[data-prototype-choose="1"]')!.getAttribute("aria-checked")).toBe("false");
    await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${later}"]`)!.click(); });
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("Tighter, please.");
    // Stored variants the round does not have are dropped; its words stay.
    dom.localStorage.setItem(`llv.prototypeReview.draft:${earlier}`, JSON.stringify({ v: 1, reviewId: earlier, taskId: "task-1", project: "project-a", updatedAt: Date.now(), reject: false, chosen: [7], comment: "Stale", answers: [] }));
    reloadDecisionDraftsForTests();
    await act(async () => { document.querySelector<HTMLElement>(`[data-prototype-round="${earlier}"]`)!.click(); });
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("Stale");
    expect([...document.querySelectorAll<HTMLElement>("[data-prototype-choose]")].every((box) => box.getAttribute("aria-checked") === "false")).toBe(true);
  });

  test("a failed read never drops the draft; a read that shows the round decided or gone does", async () => {
    let mode: "down" | "undecided" | "decided" | "gone" = "down";
    const reads: Record<string, number> = { down: 0, undecided: 0, decided: 0, gone: 0 };
    globalThis.fetch = (async () => {
      reads[mode]! += 1;
      if (mode === "down") return new Response(JSON.stringify({ error: "prototype review is unavailable" }), { status: 503 });
      const read = mode === "decided" ? reviewRead({ chosen: [1], comment: "Elsewhere" }) : reviewRead();
      if (mode === "gone") read.rounds[0]!.id = `pr_${"d".repeat(32)}`;
      return new Response(JSON.stringify(read), { status: 200 });
    }) as unknown as typeof fetch;
    const seed = () => {
      dom.localStorage.setItem(`llv.prototypeReview.draft:${earlierId}`, JSON.stringify({ v: 1, reviewId: earlierId, taskId: "task-1", project: "project-a", updatedAt: Date.now(), reject: false, chosen: [2], comment: "Mine", answers: [] }));
      reloadDecisionDraftsForTests();
    };
    // Each mode is one page load: the mount effect reads once, so the read in that mode is observed, not awaited by wall clock.
    const load = async (next: typeof mode) => {
      mode = next;
      const before = reads[next]!;
      await act(async () => { root?.unmount(); });
      root = null;
      seed();
      const host = dom.document.createElement("div") as unknown as HTMLElement;
      dom.document.body.appendChild(host as never);
      root = createRoot(host);
      await act(async () => { root!.render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout task" onClose={() => {}} />); });
      await settle();
      expect(reads[next]!).toBeGreaterThan(before);
    };
    await load("down");
    expect(document.querySelector("[data-prototype-error]")).not.toBeNull();
    expect(draftOf(earlierId)).not.toBeNull();
    await load("undecided");
    expect(document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!.value).toBe("Mine");
    expect(draftOf(earlierId)).not.toBeNull();
    await load("decided");
    expect(draftOf(earlierId)).toBeNull();
    await load("gone");
    expect(draftOf(earlierId)).toBeNull();
  });

  for (const [phase, words, retry] of [
    ["saved", "Decision saved", false],
    ["delivering", "Decision saved · delivering to the orchestrator", false],
    ["delivered", "Decision saved · delivered to the orchestrator", false],
    ["waiting-seat", "Decision saved · it goes to the orchestrator once the project has one", false],
    ["attention", "Decision saved, but the orchestrator has not received it yet. Still trying.Send again", true],
  ] as const) {
    test(`a ${phase} delivery reads «${words.replace("Send again", "")}»${retry ? " and offers to send again" : " with nothing to press"}`, async () => {
      const read = reviewRead({ chosen: [1], comment: "" });
      read.rounds[0]!.decision!.delivery = { state: phase === "delivered" ? "sent" : phase === "attention" ? "failed" : phase === "waiting-seat" ? "no-orchestrator" : "pending", retryable: phase !== "delivered", phase };
      await mountReview(read);
      const line = document.querySelector<HTMLElement>("[data-prototype-delivery]")!;
      expect(line.dataset.prototypeDeliveryPhase).toBe(phase);
      expect(line.textContent).toBe(words);
      expect(Boolean(line.querySelector("[data-prototype-retry]"))).toBe(retry);
      expect(line.className).toContain(phase === "delivered" ? "text-success" : phase === "attention" ? "text-warning" : "text-muted");
    });
  }

  test("a retry shows the message on its way at once", async () => {
    const read = reviewRead({ chosen: [1], comment: "" });
    read.rounds[0]!.decision!.delivery = { state: "failed", retryable: true, phase: "attention" };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const posted: unknown[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") { posted.push(JSON.parse(String(init.body))); await held; }
      return new Response(JSON.stringify(read), { status: 200 });
    }) as typeof fetch;
    await mount();
    await act(async () => { document.querySelector<HTMLElement>("[data-prototype-retry]")!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(posted).toEqual([{ reviewId: `pr_${"a".repeat(32)}`, retry: true }]);
    expect(document.querySelector<HTMLElement>("[data-prototype-delivery]")!.dataset.prototypeDeliveryPhase).toBe("delivering");
    expect(document.querySelector("[data-prototype-retry]")).toBeNull();
    await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  });
});


test.each([false, true])("none fits clears choices, asks for corrections without posting, and sends explicit rejection (phone: %s)", async phone => {
  phoneLayout = phone;
  const posts: Record<string, unknown>[] = [];
  const read = reviewRead();
  await mountReview(read, posts);
  const press = (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click(); });
  await press('[data-prototype-choose="1"]');
  await press('[data-prototype-reject]');
  expect(document.querySelector('[data-prototype-choose="1"]')?.getAttribute("aria-checked")).toBe("false");
  expect(document.querySelector('[data-prototype-reject]')?.getAttribute("aria-checked")).toBe("true");
  await press('[data-prototype-save]');
  expect(posts).toHaveLength(0);
  expect(document.querySelector('[data-prototype-reject-needs]')?.textContent).toBe("First write or dictate what to redo");
  expect(document.activeElement).toBe(document.querySelector('[data-prototype-comment-field]'));
  await act(async () => { dom.document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "2", bubbles: true })); });
  expect(document.querySelector('[data-prototype-reject]')?.getAttribute("aria-checked")).toBe("false");
  await press('[data-prototype-reject]');
  const field = document.querySelector<HTMLTextAreaElement>("[data-prototype-comment-field]")!;
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find(key => key.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value: "Simplify every frame." } }); });
  await press('[data-prototype-save]');
  expect(posts).toHaveLength(1);
  expect(posts[0]).toEqual({ reviewId: read.rounds[0]!.id, chosen: [], comment: "Simplify every frame.", reject: true });
});
