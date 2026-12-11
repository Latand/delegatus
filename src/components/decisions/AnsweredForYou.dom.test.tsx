import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";

/*
 * «Answered for you» (docs/design/legatus/build-plan.md, slice 8): the list of
 * Legatus's decisions, its «Why», «It's mine», «Change» and its read states,
 * against a fetch that answers as the routes of #4689 do.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Element: dom.Element,
  MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, PointerEvent: dom.PointerEvent, Event: dom.Event, CustomEvent: dom.CustomEvent,
  localStorage: dom.localStorage, sessionStorage: dom.sessionStorage, MutationObserver: dom.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  matchMedia: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }),
});

const { AnsweredForYou, answeredWhen } = await import("./AnsweredForYou");
const { DecisionOriginProvider } = await import("./decisionOrigin");
type Row = import("@/lib/prototypeReview/legatusDecisions").LegatusDecisionRow;

const id = (n: number) => `pr_${n.toString(16).padStart(32, "0")}`;
const row = (n: number, over: Partial<Row> = {}): Row => ({
  id: id(n), reviewId: id(n), at: `2026-11-${String(10 + n).padStart(2, "0")}T09:30:00.000Z`, project: "repo-alpha", taskId: `task-${n}`,
  taskTitle: `Card ${n}`, subject: `Question ${n}`, decidedBy: { kind: "legatus", conversationId: "legatus-chat" },
  chosen: [{ questionId: "place", question: "Where?", labels: ["Existing review"], recommended: true }], ...over,
} as Row);

type Answer = (url: string, method: string, body: unknown) => Response | undefined;
let root: Root | null = null;
const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; method: string; body: unknown }> = [];
let answer: Answer = () => undefined;
let pages: Record<string, { decisions: Row[]; nextBefore: string | null } | number> = {};

beforeEach(() => {
  calls.length = 0;
  answer = () => undefined;
  pages = { "": { decisions: [], nextBefore: null } };
  sessionStorage.clear();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : init?.body ?? null;
    calls.push({ url, method, body });
    const custom = answer(url, method, body);
    if (custom) return custom;
    if (url.startsWith("/api/legatus/decisions?")) {
      const before = new URL(url, "http://localhost").searchParams.get("before") ?? "";
      const page = pages[before];
      if (typeof page === "number") return Response.json({ error: "refused" }, { status: page });
      return Response.json(page ?? { decisions: [], nextBefore: null });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});

/* The list's clock is fixed; the wall clock is moved onto a row's day in one case to show nothing reads it. */
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const clock = () => NOW;
const when = (at: string) => answeredWhen(at, "en", NOW);

const origin = { projectName: (project: string) => project === "repo-alpha" ? "Alpha" : project };
async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(<DecisionOriginProvider value={origin}>{node}</DecisionOriginProvider>); });
  return host;
}
const click = (element: Element | null | undefined) => act(async () => {
  if (!element) throw new Error("nothing to click");
  element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as never);
});
async function until(check: () => boolean, maxMs = 3_000): Promise<void> {
  const started = performance.now();
  while (!check()) {
    if (performance.now() - started > maxMs) throw new Error(`not reached within ${maxMs} ms`);
    await act(async () => { await Bun.sleep(10); });
  }
}
const rowOf = (host: HTMLElement, n: number) => host.querySelector<HTMLLIElement>(`[data-answered-row="${id(n)}"]`)!;
const text = (element: Element | null | undefined) => element?.textContent ?? "";

test("the row's moment is the time today and the date with the time on another day", () => {
  const now = Date.parse("2026-12-04T12:00:00.000Z");
  expect(answeredWhen("2026-12-04T11:00:00.000Z", "en", now)).toBe(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(new Date("2026-12-04T11:00:00.000Z")));
  expect(answeredWhen("2026-11-20T11:00:00.000Z", "en", now)).toBe(new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date("2026-11-20T11:00:00.000Z")));
  expect(answeredWhen("2025-11-20T11:00:00.000Z", "uk", now)).toContain("2025");
});

test("each row names Legatus, when, the project and card, the subject and the choice; «Why» starts closed and never claims a reason it lacks", async () => {
  pages[""] = { nextBefore: null, decisions: [
    row(3, { afterDeadline: true, decidedBy: { kind: "legatus", conversationId: "legatus-chat", via: "deadline" } }),
    row(2, { taskId: null, taskTitle: undefined, rule: { id: "r_1", text: "Ship small changes on Fridays.", at: "2026-11-01T10:00:00.000Z", state: "archived" } }),
    row(1, { chosen: [{ questionId: "place", question: "Where?", labels: ["New window"], recommended: false }, { questionId: "scope", question: "Which?", labels: [], recommended: false }] }),
  ] };
  /* The wall clock on row 3's own day would draw its time alone; the list reads its own clock. */
  const wall = Date.now;
  Date.now = () => Date.parse(row(3).at) + 60_000;
  let host!: HTMLElement;
  try {
    host = await render(<AnsweredForYou clock={clock} />);
    await until(() => !!host.querySelector("[data-answered-list]"));
  } finally { Date.now = wall; }
  expect([...host.querySelectorAll("[data-answered-row]")].map(entry => entry.getAttribute("data-answered-row"))).toEqual([id(3), id(2), id(1)]);
  for (const entry of host.querySelectorAll("[data-answered-row]")) {
    expect(entry.querySelector('[data-author-badge="legatus"]')).not.toBeNull();
    expect(entry.querySelector("[data-answered-why-toggle]")!.getAttribute("aria-expanded")).toBe("false");
    expect(entry.querySelector("[data-answered-why]")).toBeNull();
  }
  expect(text(rowOf(host, 3).querySelector("[data-answered-where]"))).toBe("Alpha › Card 3");
  expect(text(rowOf(host, 2).querySelector("[data-answered-where]"))).toBe("Alpha");
  expect(text(rowOf(host, 3).querySelector("time"))).toBe(when(row(3).at));
  expect(text(rowOf(host, 3).querySelector("[data-answered-chosen]"))).toBe("Chosen after the deadline: Existing review");
  expect(text(rowOf(host, 1).querySelector("[data-answered-chosen]"))).toBe("Chosen: New window; Skipped");

  const why = async (n: number) => {
    await click(rowOf(host, n).querySelector("[data-answered-why-toggle]"));
    return text(rowOf(host, n).querySelector("[data-answered-why]"));
  };
  expect(await why(3)).toBe("The form's recommended option");
  /* One «Why» is open at a time. */
  expect(rowOf(host, 3).querySelector("[data-answered-why]")).not.toBeNull();
  const ruled = await why(2);
  expect(ruled).toStartWith("Role memory, ");
  expect(ruled).toEndWith("«Ship small changes on Fridays.» (rule retired)");
  expect(rowOf(host, 3).querySelector("[data-answered-why]")).toBeNull();
  expect(await why(1)).toBe("No reason recorded");
  /* No count on the list, and its actions are in the rows alone. */
  expect(host.querySelectorAll("[data-answered-mine]")).toHaveLength(3);
  expect(host.querySelectorAll("[data-answered-change]")).toHaveLength(3);
});

test("the read's states: loading, a failure with Retry, the owner-only refusal apart from the empty list, and «Show older» with the cursor", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  pages[""] = 503;
  const slow = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => { await held; return slow(input, init); }) as typeof fetch;
  const host = await render(<AnsweredForYou clock={clock} />);
  expect(host.querySelector('[data-answered-state="loading"]')!.textContent).toBe("Reading Legatus's decisions…");
  release();
  await until(() => !!host.querySelector('[data-answered-state="failed"]'));
  expect(text(host.querySelector('[data-answered-state="failed"] p'))).toBe("Could not read Legatus's decisions.");

  pages[""] = { decisions: [row(5)], nextBefore: `${row(5).at}/${id(5)}` };
  pages[`${row(5).at}/${id(5)}`] = { decisions: [row(4)], nextBefore: null };
  await click(host.querySelector("[data-answered-retry]"));
  await until(() => !!host.querySelector("[data-answered-list]"));
  await click(host.querySelector("[data-answered-older]"));
  await until(() => host.querySelectorAll("[data-answered-row]").length === 2);
  expect(calls.at(-1)!.url).toBe(`/api/legatus/decisions?limit=50&before=${encodeURIComponent(`${row(5).at}/${id(5)}`)}`);
  expect(host.querySelector("[data-answered-older]")).toBeNull();
  await act(async () => { root?.unmount(); });
  root = null;

  pages[""] = 403;
  const refused = await render(<AnsweredForYou clock={clock} />);
  await until(() => !!refused.querySelector('[data-answered-state="owner-only"]'));
  expect(text(refused.querySelector('[data-answered-state="owner-only"]'))).toBe("Only the owner of this installation sees Legatus's decisions.");
  expect(refused.querySelector("[data-decision-answered-empty]")).toBeNull();
  await act(async () => { root?.unmount(); });
  root = null;

  pages[""] = { decisions: [], nextBefore: null };
  const empty = await render(<AnsweredForYou clock={clock} />);
  await until(() => !!empty.querySelector("[data-decision-answered-empty]"));
  expect(text(empty.querySelector("[data-decision-answered-empty]"))).toBe("Nobody has answered anything for you yet.");
});

test("«It's mine» sends one POST with no body and shows whose it is; a refusal and an expired row each say their own thing", async () => {
  pages[""] = { decisions: [row(3), row(2), row(1)], nextBefore: null };
  answer = (url, method) => {
    if (method !== "POST") return undefined;
    if (url === `/api/legatus/decisions/${id(3)}/mine`) return Response.json({ id: id(3), decidedBy: row(3).decidedBy, mine: { at: "2026-11-30T08:15:00.000Z", by: { kind: "operator" } } });
    if (url === `/api/legatus/decisions/${id(2)}/mine`) return Response.json({ error: "operator_only" }, { status: 403 });
    if (url === `/api/legatus/decisions/${id(1)}/mine`) return Response.json({ error: "no such Legatus decision" }, { status: 404 });
    return undefined;
  };
  const host = await render(<AnsweredForYou clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  await click(rowOf(host, 3).querySelector("[data-answered-mine]"));
  await until(() => !!rowOf(host, 3).querySelector("[data-answered-mine-saved]"));
  const posts = calls.filter(call => call.method === "POST");
  expect(posts).toEqual([{ url: `/api/legatus/decisions/${id(3)}/mine`, method: "POST", body: null }]);
  const adoptedRow = rowOf(host, 3);
  const stamp = adoptedRow.querySelector("[data-answered-mine-saved]");
  expect(text(stamp)).toBe(`Yours · ${when("2026-11-30T08:15:00.000Z")}`);
  expect(stamp?.parentElement).toBe(adoptedRow);
  expect(rowOf(host, 3).querySelector("[data-answered-mine]")).toBeNull();
  /* The author stays Legatus. */
  expect(rowOf(host, 3).querySelector('[data-author-badge="legatus"]')).not.toBeNull();

  await click(rowOf(host, 2).querySelector("[data-answered-mine]"));
  await until(() => !!rowOf(host, 2).querySelector('[data-answered-note="owner-only"]'));
  expect(text(rowOf(host, 2).querySelector("[data-answered-note]"))).toBe("Only the owner of this installation sees Legatus's decisions.");

  const reads = calls.filter(call => call.method === "GET").length;
  pages[""] = { decisions: [row(3), row(2)], nextBefore: null };
  await click(rowOf(host, 1).querySelector("[data-answered-mine]"));
  await until(() => !!host.querySelector("[data-answered-status]"));
  expect(text(host.querySelector("[data-answered-status]"))).toBe("That decision is older than 90 days and has left the list.");
  await until(() => host.querySelectorAll("[data-answered-row]").length === 2);
  expect(calls.filter(call => call.method === "GET").length).toBe(reads + 1);
});

test("a row the operator changed shows the current choice beside Legatus's and offers «Change» alone", async () => {
  pages[""] = { decisions: [row(1, { current: { author: "operator", at: "2026-11-12T10:00:00.000Z", chosen: [{ questionId: "place", labels: ["New window"] }] } })], nextBefore: null };
  const host = await render(<AnsweredForYou clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  expect(text(rowOf(host, 1).querySelector("[data-answered-chosen]"))).toBe("Chosen: Existing review");
  expect(text(rowOf(host, 1).querySelector('[data-answered-current="operator"]'))).toBe(`You changed it · ${when("2026-11-12T10:00:00.000Z")}: New window`);
  expect(rowOf(host, 1).querySelector("[data-answered-mine]")).toBeNull();
  expect(rowOf(host, 1).querySelector("[data-answered-change]")).not.toBeNull();
});

const round = (over: Record<string, unknown> = {}) => ({
  id: id(1), taskId: "task-1", project: "repo-alpha", variants: [], createdAt: "2026-11-11T09:00:00.000Z",
  questions: [{ id: "place", text: "Where should this live?", options: [{ label: "Existing review", recommended: true }, { label: "New window" }] }],
  decision: { chosen: [], comment: "", at: "2026-11-11T09:30:00.000Z", answers: [{ questionId: "place", options: [0] }], delivery: { state: "sent", retryable: false } },
  ...over,
});

test("«Change» opens the form under the row with the current answer and saves the operator's own revision", async () => {
  pages[""] = { decisions: [row(1)], nextBefore: null };
  let saved = false;
  answer = (url, method) => {
    if (url === `/api/projects/decisions?project=repo-alpha&review=${id(1)}`) return Response.json({ project: "repo-alpha", decisions: [], round: round() });
    if (url === "/api/projects/decisions" && method === "POST") {
      saved = true;
      pages[""] = { decisions: [row(1, { current: { author: "operator", at: "2026-11-12T10:00:00.000Z", chosen: [{ questionId: "place", labels: ["New window"] }] } })], nextBefore: null };
      return Response.json({ project: "repo-alpha", decisions: [] });
    }
    return undefined;
  };
  const host = await render(<AnsweredForYou chat="legatus-chat" clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  await click(rowOf(host, 1).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(host, 1).querySelector("[data-answered-amend]"));
  expect(rowOf(host, 1).querySelector('[data-prototype-option="place:0"]')!.getAttribute("aria-checked")).toBe("true");
  await click(rowOf(host, 1).querySelector('[data-prototype-option="place:1"]'));
  await click(rowOf(host, 1).querySelector("[data-answered-amend-save]"));
  await until(() => saved && !rowOf(host, 1).querySelector("[data-answered-amend]"));
  expect(calls.find(call => call.method === "POST")!.body).toEqual({ project: "repo-alpha", reviewId: id(1), chosen: [], comment: "", answers: [{ questionId: "place", options: [1] }] });
  await until(() => !!rowOf(host, 1).querySelector('[data-answered-current="operator"]'));
  /* Nothing went to the chat. */
  expect(sessionStorage.length).toBe(0);
});

test("«Change» refused by the server keeps the form open with the reason", async () => {
  pages[""] = { decisions: [row(1)], nextBefore: null };
  answer = (url, method) => {
    if (url.startsWith("/api/projects/decisions?")) return Response.json({ project: "repo-alpha", decisions: [], round: round() });
    if (url === "/api/projects/decisions" && method === "POST") return Response.json({ error: "decision already delivered" }, { status: 409 });
    return undefined;
  };
  const host = await render(<AnsweredForYou chat="legatus-chat" clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  await click(rowOf(host, 1).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(host, 1).querySelector("[data-answered-amend-save]"));
  await click(rowOf(host, 1).querySelector("[data-answered-amend-save]"));
  await until(() => !!rowOf(host, 1).querySelector('[data-answered-note="change-failed"]'));
  expect(text(rowOf(host, 1).querySelector("[data-answered-note]"))).toBe("The change was not saved: decision already delivered");
  expect(rowOf(host, 1).querySelector("[data-answered-amend]")).not.toBeNull();
});

test("a form that cannot open here becomes a draft in Legatus's chat, or says what still works when there is no chat", async () => {
  pages[""] = { decisions: [row(3), row(2), row(1)], nextBefore: null };
  answer = (url) => {
    if (url === `/api/projects/decisions?project=repo-alpha&review=${id(3)}`) return Response.json({ project: "repo-alpha", decisions: [], round: null });
    if (url === `/api/projects/decisions?project=repo-alpha&review=${id(2)}`) return Response.json({ project: "repo-alpha", decisions: [], round: round({ id: id(2), supersededBy: id(9) }) });
    if (url === `/api/projects/decisions?project=repo-alpha&review=${id(1)}`) return Response.json({ error: "no such project" }, { status: 404 });
    return undefined;
  };
  const host = await render(<AnsweredForYou chat="legatus-chat" clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  const drafts = () => [...Array(sessionStorage.length).keys()].map(index => sessionStorage.getItem(sessionStorage.key(index)!) ?? "");
  await click(rowOf(host, 2).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(host, 2).querySelector('[data-answered-note="change-in-chat"]'));
  expect(rowOf(host, 2).querySelector("[data-answered-amend]")).toBeNull();
  expect(drafts()).toEqual([`Change Legatus's decision «Question 2» (Alpha, ${when(row(2).at)}): `]);
  for (const n of [3, 1]) {
    sessionStorage.clear();
    await click(rowOf(host, n).querySelector("[data-answered-change]"));
    await until(() => !!rowOf(host, n).querySelector('[data-answered-note="change-in-chat"]'));
    expect(drafts()).toEqual([`Change Legatus's decision «Question ${n}» (Alpha, ${when(row(n).at)}): `]);
  }
  await act(async () => { root?.unmount(); });
  root = null;

  sessionStorage.clear();
  answer = (url) => url.startsWith("/api/projects/decisions?") ? Response.json({ project: "repo-alpha", decisions: [], round: null }) : undefined;
  const without = await render(<AnsweredForYou clock={clock} />);
  await until(() => !!without.querySelector("[data-answered-list]"));
  await click(rowOf(without, 1).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(without, 1).querySelector('[data-answered-note="change-unavailable"]'));
  expect(text(rowOf(without, 1).querySelector("[data-answered-note]"))).toContain("«It's mine» still works.");
  expect(sessionStorage.length).toBe(0);
});

test("a failed read of the form is said on the row and «Change» tries again; nothing goes to the chat", async () => {
  pages[""] = { decisions: [row(1)], nextBefore: null };
  let failure: "server" | "network" | null = "server";
  answer = (url) => {
    if (!url.startsWith("/api/projects/decisions?")) return undefined;
    if (failure === "server") return Response.json({ error: "unavailable" }, { status: 500 });
    if (failure === "network") throw new TypeError("network down");
    return Response.json({ project: "repo-alpha", decisions: [], round: round() });
  };
  const host = await render(<AnsweredForYou chat="legatus-chat" clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  for (const kind of ["server", "network"] as const) {
    failure = kind;
    await click(rowOf(host, 1).querySelector("[data-answered-change]"));
    await until(() => !!rowOf(host, 1).querySelector('[data-answered-note="change-read-failed"]'));
    expect(text(rowOf(host, 1).querySelector("[data-answered-note]"))).toBe("Could not open the form. Press «Change» to try again.");
    expect(rowOf(host, 1).querySelector("[data-answered-amend]")).toBeNull();
    expect(rowOf(host, 1).querySelector<HTMLButtonElement>("[data-answered-change]")!.disabled).toBe(false);
    expect(sessionStorage.length).toBe(0);
  }
  failure = null;
  await click(rowOf(host, 1).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(host, 1).querySelector("[data-answered-amend]"));
  expect(rowOf(host, 1).querySelector("[data-answered-note]")).toBeNull();
});

/** What the operator typed into the change's comment, through the field's own change handler (happy-dom's textarea does not feed React's value tracker). */
async function typeComment(scope: Element, value: string) {
  const field = scope.querySelector<HTMLTextAreaElement>("[data-answered-amend-comment]")!;
  const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(field).find((key) => key.startsWith("__reactProps$"))!]!;
  await act(async () => { props.onChange({ target: { value } }); });
}

test("«Other» in «Change» keeps Save off until the comment is written, and the POST carries that comment", async () => {
  pages[""] = { decisions: [row(1)], nextBefore: null };
  const questions = [{ id: "place", text: "Where should this live?", other: true, options: [{ label: "Existing review", recommended: true }, { label: "New window" }] }];
  answer = (url, method) => {
    if (url.startsWith("/api/projects/decisions?")) return Response.json({ project: "repo-alpha", decisions: [], round: round({ questions }) });
    if (url === "/api/projects/decisions" && method === "POST") return Response.json({ project: "repo-alpha", decisions: [] });
    return undefined;
  };
  const host = await render(<AnsweredForYou chat="legatus-chat" clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  await click(rowOf(host, 1).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(host, 1).querySelector("[data-answered-amend]"));
  const save = () => rowOf(host, 1).querySelector<HTMLButtonElement>("[data-answered-amend-save]")!;
  expect(save().disabled).toBe(false);
  await click(rowOf(host, 1).querySelector('[data-prototype-other="place"]'));
  expect(save().disabled).toBe(true);
  expect(text(rowOf(host, 1).querySelector("[data-answered-amend-hint]"))).toBe("Write your answer in the field below");
  await click(save());
  expect(calls.filter(call => call.method === "POST")).toEqual([]);
  await typeComment(rowOf(host, 1), "In the release notes");
  expect(save().disabled).toBe(false);
  expect(rowOf(host, 1).querySelector("[data-answered-amend-hint]")).toBeNull();
  await click(save());
  await until(() => !rowOf(host, 1).querySelector("[data-answered-amend]"));
  expect(calls.filter(call => call.method === "POST").map(call => call.body)).toEqual([
    { project: "repo-alpha", reviewId: id(1), chosen: [], comment: "In the release notes", answers: [{ questionId: "place", options: [], other: true }] },
  ]);
});

test("an earlier comment comes back in «Change» and survives an unrelated change", async () => {
  pages[""] = { decisions: [row(1)], nextBefore: null };
  const decision = { chosen: [], comment: "Keep the old one for now", at: "2026-11-12T10:00:00.000Z", answers: [{ questionId: "place", options: [0] }], delivery: { state: "sent", retryable: false }, decidedBy: { kind: "member" } };
  answer = (url, method) => {
    if (url.startsWith("/api/projects/decisions?")) return Response.json({ project: "repo-alpha", decisions: [], round: round({ decision }) });
    if (url === "/api/projects/decisions" && method === "POST") return Response.json({ project: "repo-alpha", decisions: [] });
    return undefined;
  };
  const host = await render(<AnsweredForYou chat="legatus-chat" clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  await click(rowOf(host, 1).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(host, 1).querySelector("[data-answered-amend]"));
  expect(rowOf(host, 1).querySelector<HTMLTextAreaElement>("[data-answered-amend-comment]")!.value).toBe("Keep the old one for now");
  await click(rowOf(host, 1).querySelector('[data-prototype-option="place:1"]'));
  await click(rowOf(host, 1).querySelector("[data-answered-amend-save]"));
  await until(() => !rowOf(host, 1).querySelector("[data-answered-amend]"));
  expect(calls.find(call => call.method === "POST")!.body).toEqual({ project: "repo-alpha", reviewId: id(1), chosen: [], comment: "Keep the old one for now", answers: [{ questionId: "place", options: [1] }] });
});

test("«Change» on a row past the first page shows the change at once and takes «It's mine» away", async () => {
  const cursor = `${row(5).at}/${id(5)}`;
  pages[""] = { decisions: [row(5)], nextBefore: cursor };
  pages[cursor] = { decisions: [row(4)], nextBefore: null };
  answer = (url, method) => {
    if (url === `/api/projects/decisions?project=repo-alpha&review=${id(4)}`) return Response.json({ project: "repo-alpha", decisions: [], round: round({ id: id(4) }) });
    if (url === "/api/projects/decisions" && method === "POST") return Response.json({ project: "repo-alpha", decisions: [] });
    return undefined;
  };
  const host = await render(<AnsweredForYou chat="legatus-chat" clock={clock} />);
  await until(() => !!host.querySelector("[data-answered-list]"));
  await click(host.querySelector("[data-answered-older]"));
  await until(() => !!rowOf(host, 4));
  expect(rowOf(host, 4).querySelector("[data-answered-mine]")).not.toBeNull();
  await click(rowOf(host, 4).querySelector("[data-answered-change]"));
  await until(() => !!rowOf(host, 4).querySelector("[data-answered-amend]"));
  await click(rowOf(host, 4).querySelector('[data-prototype-option="place:1"]'));
  await click(rowOf(host, 4).querySelector("[data-answered-amend-save]"));
  await until(() => !rowOf(host, 4).querySelector("[data-answered-amend]"));
  /* The first page was read again and row 4 is still under it, now with the operator's choice. */
  await until(() => calls.filter(call => call.url === "/api/legatus/decisions?limit=50").length >= 2);
  expect([...host.querySelectorAll("[data-answered-row]")].map(entry => entry.getAttribute("data-answered-row"))).toEqual([id(5), id(4)]);
  expect(text(rowOf(host, 4).querySelector('[data-answered-current="operator"]'))).toBe(`You changed it · ${when(new Date(NOW).toISOString())}: New window`);
  expect(rowOf(host, 4).querySelector("[data-answered-mine]")).toBeNull();
  expect(rowOf(host, 5).querySelector("[data-answered-mine]")).not.toBeNull();
});
