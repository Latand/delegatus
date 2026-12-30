import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";

/*
 * «How far Legatus decides alone»: what the block says in each state the
 * installation can be in. Off says so and where the switch is; on with a seat
 * explains the answers and what stays with the operator; on with no seat says
 * both facts and leaves «Start Legatus» in place; a failed read is never drawn
 * as off. The count comes from the answer log; the answers themselves are
 * listed in «Answered for you» under the block, never inside it. Every form
 * is synthetic.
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

const { LegatusAutonomy } = await import("./LegatusSeatLines");
const { LegatusScreen } = await import("./LegatusScreen");
const { DecisionOriginProvider } = await import("@/components/decisions/decisionOrigin");
const { LEGATUS_LOG_LIMIT } = await import("./legatusAutonomyRead");
const { setLocale, translate } = await import("@/lib/i18n");
const { resetDecisionSurfacesForTests } = await import("@/components/decisions/decisionSurface");
type LegatusScreenRead = import("@/lib/orchestrator/legatusScreen").LegatusScreenRead;

let root: Root | null = null;
const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; method: string }> = [];

interface Installation {
  /** The settings answer's `legatus`: null before anyone chose, or the stored switch; "fail" is a failed read. */
  legatus: null | { enabled: boolean } | "fail";
  /** The issue-report policy answer. */
  policy: null | { enabled: boolean } | "fail";
  /** The answer log: this many synthetic rows, or a refusal or a failure. */
  answers: number | "denied" | "fail";
}
let installation: Installation = { legatus: { enabled: true }, policy: null, answers: 0 };
let screenRead: LegatusScreenRead = { project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const hex = (index: number) => `pr_${(index + 1).toString(16).padStart(32, "0")}`;
const FORMS = [
  { project: "synthetic-shop", question: "Which cache should the catalog use?", options: ["Redis", "In memory"] },
  { project: "synthetic-bot", question: "Retry the failed broadcast now or in the morning?", options: ["Now", "In the morning"] },
];
function answerRow(index: number) {
  const form = FORMS[index % FORMS.length]!;
  return {
    id: hex(index), reviewId: hex(index), at: new Date(Date.UTC(2026, 11, 1, 12) - index * 37 * 60_000).toISOString(), project: form.project, taskId: null,
    subject: form.question, decidedBy: { kind: "legatus", conversationId: "conversation_synthetic" },
    chosen: [{ questionId: "q1", question: form.question, labels: [form.options[index % 2]!] }],
  };
}
function answersPage(total: number, url: URL) {
  const limit = Number(url.searchParams.get("limit"));
  const before = url.searchParams.get("before");
  const start = before ? Number.parseInt(before.split("/pr_")[1]!, 16) : 0;
  const end = Math.min(total, start + limit);
  const rows = Array.from({ length: end - start }, (_, offset) => answerRow(start + offset));
  return { decisions: rows, nextBefore: end < total ? `${rows.at(-1)!.at}/${rows.at(-1)!.id}` : null };
}

beforeEach(() => {
  calls.length = 0;
  setLocale("en");
  resetDecisionSurfacesForTests();
  installation = { legatus: { enabled: true }, policy: null, answers: 0 };
  screenRead = { project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url: `${url.pathname}${url.search}`, method });
    if (url.pathname === "/api/operator/settings") {
      return installation.legatus === "fail" ? json({ error: "unavailable" }, 500) : json({ ok: true, locale: null, timeZone: null, legatus: installation.legatus });
    }
    if (url.pathname === "/api/operator/settings/issue-report-policy") {
      return installation.policy === "fail" ? json({ error: "unavailable" }, 500) : json({ policy: installation.policy });
    }
    if (url.pathname === "/api/legatus/decisions") {
      if (installation.answers === "denied") return json({ error: "operator_only" }, 403);
      if (installation.answers === "fail") return json({ error: "unavailable" }, 500);
      return json(answersPage(installation.answers, url));
    }
    if (url.pathname === "/api/legatus" && method === "GET") return json(screenRead);
    if (url.pathname.startsWith("/api/projects/decisions")) return json({ project: "*", decisions: [] });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});
afterAll(() => { setLocale("en"); });

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(node); });
  return host;
}
const settle = async () => { for (let i = 0; i < 8; i += 1) await act(async () => { await Bun.sleep(5); }); };
async function until(check: () => boolean, maxMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > maxMs) throw new Error(`not reached within ${maxMs} ms`);
    await act(async () => { await Bun.sleep(10); });
  }
}
const block = (host: HTMLElement) => host.querySelector("[data-legatus-autonomy]") as HTMLDetailsElement;
const lines = (host: HTMLElement) => [...host.querySelectorAll("[data-legatus-autonomy-line]")].map((line) => line.getAttribute("data-legatus-autonomy-line"));
const summary = (host: HTMLElement) => host.querySelector("summary")!.textContent;
const originOf = (project: string) => `Name of ${project}`;
/** Open the disclosure as the browser does: the attribute changes, then `toggle` fires. */
const open = (host: HTMLElement) => act(async () => {
  block(host).open = true;
  block(host).dispatchEvent(new dom.Event("toggle") as never);
});
const unmount = async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();
};
const withOrigin = (node: React.ReactNode) => <DecisionOriginProvider value={{ projectName: originOf }}>{node}</DecisionOriginProvider>;

test.each([["en", null], ["uk", null], ["en", { enabled: false }], ["uk", { enabled: false }]] as const)("%s: off says it is off, that every form waits for the operator, and where the switch is; the closed block already names the mode (%j)", async (locale, legatus) => {
  setLocale(locale);
  installation = { legatus, policy: null, answers: 0 };
  const host = await render(withOrigin(<LegatusAutonomy seat />));
  await until(() => block(host).getAttribute("data-legatus-autonomy") === "off");
  expect(block(host).open).toBe(false);
  expect(summary(host)).toBe(translate(locale, "legatus.autonomy.summaryMode", { mode: translate(locale, "legatus.autonomy.mode.off") }));
  await open(host);
  await settle();
  expect(lines(host)).toEqual(["off"]);
  const path = `${translate(locale, "headerMenu.settings")} → ${translate(locale, "settings.section.roles")}`;
  expect(host.querySelector('[data-legatus-autonomy-line="off"]')!.textContent).toBe(translate(locale, "legatus.autonomy.off", { switch: translate(locale, "settings.legatus.label"), path }));
  /* The issue-report policy delegates nothing while the switch is off: it is not even read. */
  expect(calls.some((call) => call.url.startsWith("/api/operator/settings/issue-report-policy"))).toBe(false);
});

test.each(["en", "uk"] as const)("%s: on with a running seat explains the answers and what stays with the operator", async (locale) => {
  setLocale(locale);
  installation = { legatus: { enabled: true }, policy: null, answers: 0 };
  const host = await render(withOrigin(<LegatusAutonomy seat />));
  await until(() => block(host).getAttribute("data-legatus-autonomy") === "on");
  expect(block(host).getAttribute("data-legatus-autonomy-seat")).toBe("running");
  expect(block(host).open).toBe(false);
  await open(host);
  await until(() => lines(host).includes("stays"));
  expect(lines(host)).toEqual(["on", "stays"]);
  const explanation = host.querySelector('[data-legatus-autonomy-line="on"]')!.textContent!;
  expect(explanation).toContain(translate(locale, "decisions.answeredTab"));
  expect(explanation).toContain(locale === "en" ? "If you haven’t answered" : "якщо ви ще не відповіли");
  expect(explanation).toContain(locale === "en" ? "deadline" : "спливає час");
  expect(explanation).toContain(locale === "en" ? "recommended options" : "рекомендовані варіанти");
  expect(host.querySelector('[data-legatus-autonomy-line="stays"]')!.textContent).toBe(translate(locale, "legatus.autonomy.stays"));
});

test("on with an issue-report policy that is on names the exception; a policy that is off adds nothing; an unread one says so", async () => {
  for (const [policy, expected] of [[{ enabled: true }, ["on", "stays", "reports-on"]], [{ enabled: false }, ["on", "stays"]], [null, ["on", "stays"]], ["fail", ["on", "stays", "reports-unread"]]] as const) {
    installation = { legatus: { enabled: true }, policy, answers: 0 };
    calls.length = 0;
    const host = await render(withOrigin(<LegatusAutonomy seat />));
    await until(() => block(host).getAttribute("data-legatus-autonomy") === "on");
    await open(host);
    await until(() => calls.some((call) => call.url.startsWith("/api/legatus/decisions")));
    await settle();
    expect(lines(host)).toEqual([...expected]);
    await unmount();
  }
});

test("on with no seat running names the mode while closed, says both facts once open, and is drawn beside the start action in the not-started screen", async () => {
  installation = { legatus: { enabled: true }, policy: null, answers: 0 };
  const host = await render(withOrigin(<LegatusAutonomy seat={false} />));
  await until(() => block(host).getAttribute("data-legatus-autonomy") === "on");
  /* Closed on arrival, as with a seat: the summary names the mode beside «Legatus is not running». */
  expect(block(host).open).toBe(false);
  expect(summary(host)).toBe(translate("en", "legatus.autonomy.summaryMode", { mode: translate("en", "legatus.autonomy.mode.on") }));
  await open(host);
  await until(() => lines(host).includes("stays"));
  expect(block(host).getAttribute("data-legatus-autonomy-seat")).toBe("none");
  expect(lines(host)).toEqual(["on-no-seat", "stays"]);
  expect(host.querySelector('[data-legatus-autonomy-line="on-no-seat"]')!.textContent).toBe(translate("en", "legatus.autonomy.onNoSeat"));
  await unmount();
  calls.length = 0;

  const screen = await render(
    <LegatusScreen files={[]} projectDisplayNames={{}} needsByProject={new Map()} waitingCount={0} now={Date.parse("2026-12-01T12:00:00.000Z")}
      onOpenProject={() => {}} initial={screenRead} initialSystem={null} />,
  );
  const face = screen.querySelector("[data-legatus-not-started]")!;
  await until(() => face.querySelector("[data-legatus-autonomy]")?.getAttribute("data-legatus-autonomy") === "on");
  expect(face.querySelector("[data-legatus-autonomy]")!.getAttribute("data-legatus-autonomy-seat")).toBe("none");
  expect(face.textContent).toContain(translate("en", "legatus.notStarted.title"));
  expect((face.querySelector("[data-legatus-autonomy]") as HTMLDetailsElement).open).toBe(false);
  /* Closed, the block reads the switch alone; the log waits until it opens. */
  expect(calls.filter((call) => call.url.startsWith("/api/legatus/decisions"))).toHaveLength(0);
  /* The start action is still there and still works. */
  const start = face.querySelector("[data-legatus-start]") as HTMLButtonElement;
  expect(start.disabled).toBe(false);
  expect(face.querySelector("[data-legatus-autonomy]")!.compareDocumentPosition(start) & dom.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("a switch that cannot be read is neither off nor on, and says where it is", async () => {
  installation = { legatus: "fail", policy: null, answers: 0 };
  const host = await render(withOrigin(<LegatusAutonomy seat />));
  await until(() => block(host).getAttribute("data-legatus-autonomy") === "unread");
  expect(summary(host)).toBe(translate("en", "legatus.autonomy.summaryMode", { mode: translate("en", "legatus.autonomy.mode.unread") }));
  await open(host);
  await settle();
  expect(lines(host)).toEqual(["unread"]);
  /* An unreadable switch is not a reason to claim an exception it cannot back. */
  expect(calls.some((call) => call.url.startsWith("/api/operator/settings/issue-report-policy"))).toBe(false);
});

test("the answer count comes from the log whatever the switch says, and the block lists none of the answers", async () => {
  for (const legatus of [{ enabled: true }, null] as const) {
    installation = { legatus, policy: null, answers: 250 };
    const host = await render(withOrigin(<LegatusAutonomy seat />));
    await until(() => block(host).getAttribute("data-legatus-autonomy") !== "reading");
    await open(host);
    await until(() => host.querySelector("[data-legatus-answers-count]") !== null);
    expect(host.querySelector("[data-legatus-answers-count]")!.getAttribute("data-legatus-answers-count")).toBe("250");
    expect(host.querySelector("[data-legatus-answers-count]")!.textContent).toBe(translate("en", "legatus.autonomy.answers.count", { count: 250, days: 90 }));
    /* «Answered for you» lists the answers under the block; the block itself names no project, question or choice of them. */
    const text = block(host).textContent!;
    for (const form of FORMS) {
      expect(text).not.toContain(form.question);
      expect(text).not.toContain(originOf(form.project));
      for (const option of form.options) expect(text).not.toContain(option);
    }
    await unmount();
  }
});

test("no answers yet is a statement of zero, a count cut at the log's limit reads «at least», and a refused or failed log is neither", async () => {
  const draw = async (answers: Installation["answers"]) => {
    installation = { legatus: { enabled: true }, policy: null, answers };
    const host = await render(withOrigin(<LegatusAutonomy seat />));
    await until(() => block(host).getAttribute("data-legatus-autonomy") === "on");
    await open(host);
    await until(() => host.querySelector("[data-legatus-answers-state=reading]") === null && host.querySelector("[data-legatus-autonomy-line=stays]") !== null);
    await settle();
    return host;
  };
  let host = await draw(0);
  expect(host.querySelector("[data-legatus-answers-count]")!.getAttribute("data-legatus-answers-count")).toBe("0");
  expect(host.textContent).toContain(translate("en", "legatus.autonomy.answers.none", { days: 90 }));
  expect(host.querySelector("[data-legatus-answers]")).toBeNull();
  await unmount();

  host = await draw(LEGATUS_LOG_LIMIT);
  expect(host.querySelector("[data-legatus-answers-count]")!.textContent).toBe(translate("en", "legatus.autonomy.answers.atLeast", { count: LEGATUS_LOG_LIMIT, limit: LEGATUS_LOG_LIMIT, days: 90 }));
  await unmount();

  host = await draw("denied");
  expect(host.querySelector("[data-legatus-answers-count]")).toBeNull();
  expect(host.querySelector("[data-legatus-answers-state]")).toBeNull();
  expect(lines(host)).toEqual(["on", "stays"]);
  await unmount();

  host = await draw("fail");
  expect(host.querySelector("[data-legatus-answers-count]")).toBeNull();
  expect(host.querySelector("[data-legatus-answers-state]")!.getAttribute("data-legatus-answers-state")).toBe("unread");
  expect(host.querySelector("[data-legatus-answers-state]")!.textContent).toBe(translate("en", "legatus.autonomy.answers.unread"));
});

test("a log longer than the 20 pages the block walks reads «at least N», in both languages, never an exact figure", async () => {
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    /* Each language counts its own walk. */
    calls.length = 0;
    installation = { legatus: { enabled: true }, policy: null, answers: LEGATUS_LOG_LIMIT + 700 };
    const host = await render(withOrigin(<LegatusAutonomy seat />));
    await until(() => block(host).getAttribute("data-legatus-autonomy") === "on");
    await open(host);
    await until(() => host.querySelector("[data-legatus-answers-count]") !== null);
    expect(host.querySelector("[data-legatus-answers-count]")!.textContent).toBe(
      translate(locale, "legatus.autonomy.answers.atLeast", { count: LEGATUS_LOG_LIMIT, limit: LEGATUS_LOG_LIMIT, days: 90 }),
    );
    /* The walk stops at its bound: 20 requests of 100, none past it. */
    expect(calls.filter((call) => call.url.startsWith("/api/legatus/decisions"))).toHaveLength(LEGATUS_LOG_LIMIT / 100);
    await unmount();
  }
});

test("the log is read only once the block is open", async () => {
  installation = { legatus: { enabled: true }, policy: null, answers: 3 };
  const host = await render(withOrigin(<LegatusAutonomy seat />));
  await until(() => block(host).getAttribute("data-legatus-autonomy") === "on");
  await settle();
  expect(calls.filter((call) => call.url.startsWith("/api/legatus/decisions"))).toHaveLength(0);
  await open(host);
  await until(() => host.querySelector("[data-legatus-answers-count]") !== null);
  expect(calls.filter((call) => call.url.startsWith("/api/legatus/decisions"))).toHaveLength(1);
});
