import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { AgentSourceRead } from "@/lib/activity/agentSource";
import type { HostReport, HostSourceRead, HumanInputRead } from "@/lib/activity/hostSources";
import type { HumanInput } from "@/lib/activity/humanInput";
import type { AgentConversation, HostCoverage, Interval } from "@/lib/activity/method";
import { activityResponse, type ActivityRequestViewer, type ActivityResponse, type ActivityResponseDependencies } from "@/lib/activity/report";
import { ActivityStore } from "@/lib/activity/store";
import { activityTokensResponse } from "@/lib/activity/tokenReport";
import { commitUsage } from "@/lib/activity/tokenStore";
import type { TokenCounts } from "@/lib/activity/tokenUsage";
import { setLocale, translate } from "@/lib/i18n";
import { installActEnv } from "@/test-helpers/actEnv";

import { ActivityPage } from "./ActivityPage";
import { niceMax, unreadRuns } from "./Columns";
import { datesLabel, hoursText, orMore } from "./format";
import { projectFromSearch, rangeFromSearch } from "./pageParams";
import { groupDays, joined, tokenBars } from "./TimeChart";
import { brief } from "./tokenParts";
import { timeGaps, timeView } from "./view";

/* The /activity page driven the way a person drives it, over the real API
   functions with invented hosts, projects and agents. It is mounted as the
   route mounts it: everything it shows comes from the address. */

const dom = new Window({ url: "http://localhost/activity?range=7d", width: 1440, height: 900 });
class NoResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  location: dom.location,
  history: dom.history,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  SVGElement: dom.SVGElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  PopStateEvent: dom.PopStateEvent,
  ResizeObserver: NoResizeObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
});
installActEnv();

const NOW = Date.parse("2026-09-24T15:00:00Z");
const at = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00Z`);
const HARBOR = "repo-1111aaaa2222bbbb3333cccc4444dddd";
const CLIENT = "repo-5555eeee6666ffff7777aaaa8888bbbb";
const ALWAYS: Interval = { start: 0, end: Number.MAX_SAFE_INTEGER };

function input(date: string, hhmm: string, project: string, host = "workstation"): HumanInput {
  return { ids: [`${host}:${date}:${hhmm}`], at: at(date, hhmm), host, source: "transcripts", project, kind: "message", surface: "desktop", hash: null };
}
function source(kind: HostSourceRead["source"], state: HostSourceRead["state"], covered: Interval[]): HostReport["sources"][number] {
  return { source: kind, state, scope: "all", covered, inputs: 0, excluded: {}, exportedAt: null, readAt: state === "read" ? NOW : null, error: null };
}
function run(key: string, project: string, date: string, from: string, to: string): AgentConversation {
  return { key, project, engine: "codex", role: "builder", pipelineId: null, stageId: null, activity: [{ start: at(date, from), end: at(date, to) }] };
}

/** This workstation reads everything; a stage host holds the client project. */
function deps(stagePull: HostReport["sources"][number], inputs: HumanInput[], agents: AgentConversation[]): Partial<ActivityResponseDependencies> {
  const local = [source("ingest", "read", [ALWAYS])];
  const coverage: HostCoverage[] = [
    { host: "workstation", projects: "all", since: null, covered: [ALWAYS] },
    { host: "stage", projects: [CLIENT], since: null, covered: stagePull.covered },
  ];
  const human: HumanInputRead = {
    inputs,
    coverage,
    hosts: [
      { host: "workstation", label: "Workstation", local: true, configured: true, projects: "all", since: null, sources: local, unknownAuthors: 2, configurationGap: false },
      { host: "stage", label: "Stage host", local: false, configured: true, projects: [CLIENT], since: null, sources: [stagePull], unknownAuthors: 0, configurationGap: false },
    ],
    config: "ok",
    unknownAuthors: 2,
  };
  return {
    now: () => NOW,
    settings: () => ({ tz: "UTC", billable: [], workdays: [1, 2, 3, 4, 5] }),
    humanInputs: () => human,
    agents: (): AgentSourceRead => ({ agents, index: { available: true, indexedAtMs: NOW }, local: "ingest" }),
    canonicalProject: (project) => project,
    projectNames: async () => new Map([[HARBOR, "harbor"], [CLIENT, "client-portal"]]),
  };
}

const READ = deps(source("pull", "read", [ALWAYS]), [
  input("2026-09-22", "09:02", HARBOR), input("2026-09-22", "09:30", HARBOR), input("2026-09-22", "09:55", HARBOR),
  input("2026-09-23", "13:05", CLIENT, "stage"), input("2026-09-23", "13:40", CLIENT, "stage"), input("2026-09-24", "10:00", HARBOR),
], [run("h", HARBOR, "2026-09-22", "08:00", "11:00"), run("c", CLIENT, "2026-09-23", "12:00", "16:00")]);

let current = READ;
/* Who asks: nobody in particular (a member-blind read) unless a case signs in. */
let viewer: ActivityRequestViewer | undefined;
const requests: URLSearchParams[] = [];

/* The tokens come from the real token report over a store seeded through the
   ingest's own write: three responses a day before NOW, in two projects. */
const tokenRoot = fs.mkdtempSync(path.join(os.tmpdir(), "activity-tokens-dom-"));
const tokenFile = path.join(tokenRoot, "records.sqlite");
afterAll(() => fs.rmSync(tokenRoot, { recursive: true, force: true }));
const TOKEN_OWNER = "m_owner0000000000000000000000000";
const counts = (partial: Partial<TokenCounts>): TokenCounts => ({ input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, requests: 1, ...partial });
function seedTokens(id: string, project: string, role: string, engine: "claude" | "codex", model: string, tier: string, usage: TokenCounts, at = NOW - 86_400_000) {
  const store = ActivityStore.open(tokenFile);
  try {
    store.transaction(() => commitUsage(store.db, {
      owner: { conversation: id, project, engine, role, pipelineId: null, stageId: null },
      /* A Codex response carries its thread's running total, as a rollout's record does. */
      records: [{ engine, id, at, model, tier, counts: usage, ...(engine === "codex" ? { cumulative: {
        total: usage.input + usage.cacheRead + usage.cacheWrite + usage.output, input: usage.input + usage.cacheRead + usage.cacheWrite,
        cached: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, reasoning: usage.reasoning,
      } } : {}) }],
      attribution: () => ({ member: TOKEN_OWNER, account: "account-a", model: null, tier: null }),
      malformed: 0,
      now: NOW,
    }));
  } finally {
    store.close();
  }
}
/** `complete` is 0 while older transcripts are still being counted. The version keeps an earlier answer out of the cache. */
function markTokensRead(complete: 0 | 1 = 1) {
  const store = ActivityStore.open(tokenFile);
  try { store.db.exec(`UPDATE usage_meta SET complete=${complete}, pending_bytes=0, version=version+1`); } finally { store.close(); }
}
seedTokens("opus", HARBOR, "builder", "claude", "claude-opus-5-5", "standard", counts({ input: 1e6, cacheRead: 40e6, cacheWrite: 2e6, cacheWrite1h: 1e6, output: 5e5, reasoning: 2e5 }));
seedTokens("sol", CLIENT, "reviewer", "codex", "gpt-6.1-sol", "default", counts({ input: 2e6, cacheRead: 20e6, output: 1e6, reasoning: 5e5 }));
seedTokens("mystery", HARBOR, "builder", "claude", "fixture-model", "standard", counts({ input: 1e5 }));
/* Counting reaches back before the default week, so a 7-day range is read in full. */
seedTokens("early", HARBOR, "builder", "claude", "claude-opus-5-5", "standard", counts({ input: 10 }), NOW - 20 * 86_400_000);
markTokensRead();
const TOKEN_TOTAL = 43.5e6 + 23e6 + 1e5;
/** The store the token report reads: a case may bring its own. */
let tokensAt = tokenFile;
const tokenRequests: URLSearchParams[] = [];
const SOLO: ActivityRequestViewer = { mode: "solo", memberId: null, canChoose: true };
const tokenDeps = {
  now: () => NOW,
  file: () => tokensAt,
  tz: () => "UTC",
  aliases: () => ({}),
  canonical: (project: string) => project,
  projectNames: async () => new Map([[HARBOR, "harbor"], [CLIENT, "client-portal"]]),
  roster: () => [{ id: TOKEN_OWNER, name: "Ada Quill", color: "teal", initials: "AQ", self: false }],
  accounts: () => new Map([["account-a", "Claude · A"]]),
};

/** While set, that route answers 500, as a failed read does. */
let hoursFail = false;
let tokensFail = false;
/** The server's estimate of Codex work outside this machine, where it makes one. */
let codexOutside: unknown;

globalThis.fetch = (async (resource: string | URL | Request) => {
  const url = new URL(String(resource), "http://localhost");
  const refused = () => new Response(JSON.stringify({ error: "fixture" }), { status: 500 });
  if (url.pathname === "/api/activity/tokens") {
    tokenRequests.push(url.searchParams);
    return tokensFail ? refused() : new Response(JSON.stringify({ ...await activityTokensResponse(url.searchParams, viewer ?? SOLO, tokenDeps), ...(codexOutside === undefined ? {} : { codexOutside }) }), { status: 200 });
  }
  if (url.pathname !== "/api/activity") throw new Error(`unexpected request ${url.pathname}`);
  requests.push(url.searchParams);
  return hoursFail ? refused() : new Response(JSON.stringify(await activityResponse(url.searchParams, current, viewer)), { status: 200 });
}) as typeof fetch;

let root: Root | null = null;
let host: ReturnType<typeof dom.document.createElement> | null = null;

async function settle() {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Mount the page as the route does. */
async function open(address: string) {
  dom.history.replaceState(null, "", address);
  host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as Element);
  await act(async () => root!.render(<ActivityPage initialRange={rangeFromSearch(dom.location.search)} initialProject={projectFromSearch(dom.location.search)} />));
  await settle();
}
async function unmount() {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  dom.document.body.replaceChildren();
}
async function click(element: Element | null) {
  expect(element).not.toBeNull();
  await act(async () => { element!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  await settle();
}

const $ = (selector: string) => dom.document.querySelector(selector) as unknown as HTMLElement | null;
const address = () => new URLSearchParams(dom.location.search);
const lastRequest = () => requests.at(-1)!;
const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate("en", key, params);
const rowOf = async (project: string, range = "7d") => (await activityResponse(new URLSearchParams({ range }), current)).projects.find((row) => row.project === project)!;

beforeEach(() => {
  setLocale("en");
  current = READ;
  viewer = undefined;
  hoursFail = false;
  tokensFail = false;
  tokensAt = tokenFile;
  codexOutside = undefined;
  requests.length = 0;
  tokenRequests.length = 0;
});
afterEach(unmount);

const option = (name: string) => $(`[data-activity-option="${name}"]`);
const row = (id: string) => $(`[data-activity-row="${id}"]`);
const rowSpoken = (id: string) => row(id)!.querySelector("button")!.getAttribute("aria-label")!;
const listed = () => [...dom.document.querySelectorAll("[data-activity-row]")].map((line) => line.getAttribute("data-activity-row"));
type Measure = "you" | "agents" | "tokens" | "price";
/** The answer's figures as they are drawn: today's where it stands, and the period's. */
const figures = (measure: Measure) => [...dom.document.querySelectorAll(`[data-activity-answer-row="${measure}"] td [aria-hidden]`)].map((cell) => cell.textContent);
const figure = (measure: Measure) => figures(measure).at(-1);
const gaps = () => $("[data-activity-gaps]")?.textContent ?? "";
/** The page is one sentence: no table, chart, list or note beside it. */
function onlySays(sentence: string) {
  expect($("[data-activity-empty]")!.textContent).toBe(sentence);
  for (const part of ["answer", "chart", "clock", "projects", "gaps"]) expect($(`[data-activity-${part}]`)).toBeNull();
}
/** What a project's page opens with, in the words of its line. */
const opened = (name: string) => `${name}: ${(["you", "agents", "tokens"] as const).map((measure) => `${t(measure === "tokens" ? "activity.tokens.figure" : measure === "you" ? "activityPage.you" : "activityPage.agents")} ${[...dom.document.querySelectorAll(`[data-activity-answer-row="${measure}"] td .sr-only`)].at(-1)!.textContent}`).join(", ")}`;
const chips = () => [...dom.document.querySelectorAll("[data-activity-scope]")].map((chip) => chip.textContent);
/* happy-dom does not feed React's value tracker, so a field is typed through
   its own change handler, as the project's other forms are. */
async function type(selector: string, value: string) {
  const field = $(selector) as unknown as HTMLInputElement;
  expect(field).not.toBeNull();
  const key = Object.keys(field).find((name) => name.startsWith("__reactProps$"))!;
  const props = (field as unknown as Record<string, { onChange(event: unknown): void }>)[key]!;
  await act(async () => props.onChange({ target: { value } }));
  await settle();
}
async function press(element: Element | null, key: string) {
  expect(element).not.toBeNull();
  await act(async () => { element!.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event); });
  await settle();
}

describe("the answer", () => {
  test("hours, tokens and their price stand in one table, today beside the period", async () => {
    await open("/activity?range=7d");
    const all = await activityResponse(new URLSearchParams({ range: "7d" }), current);
    expect([...dom.document.querySelectorAll("[data-activity-answer] thead th")].map((cell) => cell.textContent)).toEqual([t("activity.range.today"), t("activity.range.7d")]);
    expect(figure("you")).toBe(hoursText(all.totals.humanHours, "en", t));
    expect(figure("agents")).toBe("7 h");
    /* Nothing was spent today. Opus 5.5: 4 + 8 + 5 + 8 + 10; GPT-6.1 Sol at its
       default tier: 4 + 2 + 10. The fixture model has no price, so the sum is at least that. */
    expect(figures("tokens")).toEqual(["0", brief(TOKEN_TOTAL, "en")]);
    expect(figures("price")).toEqual(["0", "≈ $51+"]);
    expect(gaps()).toBe("");
    expect(requests).toHaveLength(1);
    expect(tokenRequests.map((request) => request.get("range")).sort()).toEqual(["7d", "today"]);
    expect([...requests, ...tokenRequests].some((request) => request.has("member"))).toBe(false);
  });

  test("Codex work outside this machine is one line beside the figures and in none of them", async () => {
    const line = () => $("[data-activity-elsewhere]")?.textContent ?? null;
    const outside = (...accounts: Array<number[] | null>) => ({ from: "2026-09-18", to: "2026-09-24", accounts: accounts.map((days) => ({ days: days?.map((tokens) => ({ date: "2026-09-22", tokens, final: true })) ?? null })) });
    for (const [answer, says] of [
      [undefined, null], [null, null], [outside([], null), null],
      [outside([8_400_000, 3_300_000], [300_000]), "12M"], [outside([12_000_000], null), "12+M"],
    ] as const) {
      codexOutside = answer;
      await open("/activity?range=7d");
      expect(line()).toBe(says && t("activityPage.codexElsewhere", { tokens: says }));
      expect(figure("tokens")).toBe(brief(TOKEN_TOTAL, "en"));
      expect(gaps()).toBe("");
      await unmount();
    }
    current = deps(source("pull", "read", [ALWAYS]), [], []);
    codexOutside = outside([12_000_000]);
    await open("/activity?range=today");
    onlySays(t("activityPage.nothing"));
    expect(line()).toBe(t("activityPage.codexElsewhere", { tokens: "12M" }));
  });

  test("a year still tells today's tokens, which its weeks cannot", async () => {
    await open("/activity?range=365d");
    expect(figures("tokens")).toEqual(["0", orMore(brief(TOKEN_TOTAL + 10, "en", true), true)]);
  });

  test("today alone is one column and a clock", async () => {
    await open("/activity?range=today");
    expect(figures("you")).toHaveLength(1);
    expect($("[data-activity-clock]")).not.toBeNull();
    expect(tokenRequests).toHaveLength(1);
    await click(option("30d"));
    expect($("[data-activity-clock]")).toBeNull();
    expect($("[data-activity-chart]")).not.toBeNull();
  });

  test("a link to a view the page no longer has opens the page and leaves a clean address", async () => {
    viewer = { mode: "team", memberId: "m_bo000000000000000000000000000000", canChoose: false };
    await open("/activity?range=30d&view=people&member=all&stack=member&list=member");
    expect($("[data-activity-failed]")).toBeNull();
    expect($("[data-activity-projects]")).not.toBeNull();
    expect(dom.location.search).toBe("?range=30d");
  });

  test("a period with nothing in it says so once, with no table or chart of zeros", async () => {
    current = deps(source("pull", "read", [ALWAYS]), [], []);
    await open("/activity?range=today");
    onlySays(t("activityPage.nothing"));
  });

  test("a project with nothing in the period says the same, whatever the others did", async () => {
    current = deps(source("pull", "read", [ALWAYS]), [input("2026-09-24", "10:00", HARBOR), input("2026-09-22", "09:02", "docs")], []);
    await open("/activity?range=7d&project=docs");
    expect(figure("you")).not.toBe("0");
    await click(option("today"));
    expect(chips()).toHaveLength(1);
    onlySays(t("activityPage.nothing"));
    await unmount();
    await open("/activity?from=2026-09-19&to=2026-09-20&project=docs");
    onlySays(t("activityPage.nothing"));
  });

  test("while tokens are being counted, or could not be read, the sentence claims no more than is known", async () => {
    current = deps(source("pull", "read", [ALWAYS]), [], []);
    markTokensRead(0);
    try {
      await open("/activity?range=today");
      onlySays(t("activityPage.nothingCounting"));
    } finally { markTokensRead(); }
    await unmount();
    tokensFail = true;
    await open("/activity?range=today");
    expect($("[data-activity-failed]")).not.toBeNull();
    onlySays(t("activityPage.nothingHours"));
  });

  test("a period that starts before counting is a lower bound, and one wholly before it is not a zero", async () => {
    /* Counting starts 20 days before NOW; this range starts 27 days before it. */
    await open("/activity?from=2026-08-28&to=2026-09-24");
    expect(figure("tokens")).toBe(orMore(brief(TOKEN_TOTAL + 10, "en", true), true));
    expect(gaps()).toContain(t("activityPage.tokensFrom", { date: "4 September" }));
    await unmount();
    current = deps(source("pull", "read", [ALWAYS]), [input("2026-08-05", "09:02", HARBOR)], []);
    await open("/activity?from=2026-08-01&to=2026-08-10");
    expect(figures("tokens")).toEqual(["?"]);
    expect(figures("price")).toEqual(["?"]);
    expect(rowSpoken(HARBOR)).toEndWith(`${t("activity.tokens.figure")} ${t("activityPage.notRead")}`);
    await unmount();
    /* With no counted time either there is no table, and the one sentence says from when tokens are known. */
    await open("/activity?from=2026-08-11&to=2026-08-20");
    onlySays(t("activityPage.nothingFrom", { date: "4 September" }));
  });

  test("free dates apply once both are valid and keep at most a year", async () => {
    current = deps(source("pull", "read", [ALWAYS]), [input("2026-09-14", "09:02", HARBOR), input("2026-09-22", "09:02", HARBOR)], []);
    await open("/activity?range=7d");
    await click(option("custom"));
    expect($("[data-activity-dates]")).not.toBeNull();
    const field = (side: "from" | "to") => `[data-activity-range-input="${side}"]`;
    const value = (side: "from" | "to") => ($(field(side)) as unknown as HTMLInputElement).value;
    await type(field("from"), "");
    expect(requests).toHaveLength(1);
    await type(field("from"), "2026-09-10");
    expect(value("to")).toBe("2026-09-24");
    await type(field("to"), "2026-09-20");
    for (const request of [lastRequest(), tokenRequests.findLast((entry) => entry.get("range") !== "today")!]) {
      expect(request.get("from")).toBe("2026-09-10");
      expect(request.get("to")).toBe("2026-09-20");
      expect(request.has("range")).toBe(false);
    }
    expect(address().get("from")).toBe("2026-09-10");
    expect(address().has("range")).toBe(false);
    expect(option("custom")!.getAttribute("aria-pressed")).toBe("true");
    expect(option("custom")!.textContent).toBe(datesLabel("2026-09-10", "2026-09-20", "en"));
    /* The period ended before today, so today has no column. */
    expect(figures("you")).toHaveLength(1);
    await type(field("from"), "2024-01-01");
    expect(lastRequest().get("from")).toBe("2025-09-20");
    expect(value("from")).toBe("2025-09-20");
    /* The fields close with Escape and hand focus back to their button. */
    await press($("[data-activity-dates]"), "Escape");
    expect($("[data-activity-dates]")).toBeNull();
    expect(dom.document.activeElement?.getAttribute("data-activity-option")).toBe("custom");
    await click(option("90d"));
    expect(lastRequest().get("range")).toBe("90d");
    expect(lastRequest().has("from")).toBe(false);
  });
});

describe("the projects", () => {
  test("a line narrows the page to its project as a step Back undoes; the period and a reload keep it", async () => {
    await open("/activity?range=7d");
    expect(listed()).toEqual([HARBOR, CLIENT]);
    const before = dom.history.length;
    await click(row(HARBOR)!.querySelector("button"));
    expect(address().get("project")).toBe(HARBOR);
    expect(dom.history.length).toBe(before + 1);
    expect(lastRequest().get("project")).toBe(HARBOR);
    expect(chips()).toEqual(["harbor"]);
    expect(figure("you")).toBe(hoursText((await rowOf(HARBOR)).humanHours, "en", t));
    expect(figure("tokens")).toBe(brief(43.6e6, "en"));
    /* The page is about one project now, so the list gives way. */
    expect($("[data-activity-projects]")).toBeNull();

    await click(option("30d"));
    expect(address().get("project")).toBe(HARBOR);
    expect(figure("you")).toBe(hoursText((await rowOf(HARBOR, "30d")).humanHours, "en", t));
    await unmount();
    await open(`/activity${dom.location.search}`);
    expect(chips()).toEqual(["harbor"]);

    await act(async () => dom.history.back());
    await settle();
    expect(address().has("project")).toBe(false);
    expect(chips()).toEqual([]);
    expect(listed()).toEqual([HARBOR, CLIENT]);
  });

  test("a line and the page it opens say the same, with tokens counted and while they are not", async () => {
    /* `docs` has hours and no tokens; on Wednesday agents worked on `night` alone and nothing was asked. */
    current = deps(source("pull", "read", [ALWAYS]), [input("2026-09-22", "09:02", HARBOR), input("2026-09-22", "11:02", "docs"), input("2026-09-24", "10:00", CLIENT)],
      [run("n", "night", "2026-09-23", "01:00", "04:00"), run("d", "docs", "2026-09-22", "11:00", "12:00")]);
    for (const complete of [1, 0] as const) {
      markTokensRead(complete);
      try {
        await open("/activity?range=7d");
        const keys = listed() as string[];
        expect(keys.toSorted()).toEqual([CLIENT, HARBOR, "docs", "night"].toSorted());
        for (const key of keys) {
          const said = rowSpoken(key);
          await click(row(key)!.querySelector("button"));
          expect(opened(chips()[0]!)).toBe(said);
          if (key === "docs") {
            expect(figure("tokens")).toBe(complete ? "0" : "?");
            /* Wednesday's agents worked on another project, so it is no gap of this one. */
            expect(figure("you")).not.toContain("+");
            expect(gaps()).toBe(complete ? "" : t("activityPage.tokensLower"));
          }
          if (key === "night") expect(gaps()).toStartWith(t("activityPage.silentDays", { count: 1 }));
          await click($("[data-activity-scope-clear]"));
        }
      } finally { markTokensRead(); }
      await unmount();
    }
  });

  test("with more projects than the server lists, one it leaves out is not told as zero", async () => {
    tokensAt = path.join(tokenRoot, "crowd.sqlite");
    const store = ActivityStore.open(tokensAt);
    try {
      const spend = (project: string, input: number) => commitUsage(store.db, {
        owner: { conversation: project, project, engine: "claude", role: "builder", pipelineId: null, stageId: null },
        /* Counted since before the week, so the week is known in full. */
        records: [NOW - 20 * 86_400_000, NOW - 86_400_000].map((at, index) => ({ engine: "claude", id: `${project}-${index}`, at, model: "claude-opus-5-5", tier: "standard", counts: counts({ input }) })),
        attribution: () => ({ member: TOKEN_OWNER, account: "account-a", model: null, tier: null }),
        malformed: 0,
        now: NOW,
      });
      store.transaction(() => {
        for (let index = 0; index < 500; index += 1) spend(`crowd-${String(index).padStart(3, "0")}`, 2_000);
        spend("last-one", 1_000);
      });
      store.db.exec("UPDATE usage_meta SET complete=1, pending_bytes=0, version=version+1");
    } finally { store.close(); }
    current = deps(source("pull", "read", [ALWAYS]), [], [run("l", "last-one", "2026-09-22", "08:00", "09:00"), run("c", "crowd-000", "2026-09-22", "08:00", "09:00")]);
    await open("/activity?range=7d");
    const tokens = t("activity.tokens.figure");
    expect(rowSpoken("last-one")).toEndWith(`${tokens} ${t("activityPage.notRead")}`);
    expect(rowSpoken("crowd-000")).toEndWith(`${tokens} 2,000`);
    await click(row("last-one")!.querySelector("button"));
    expect(figure("tokens")).toBe("1K");
  });

  test("the chip returns to every project", async () => {
    await open(`/activity?range=7d&project=${CLIENT}`);
    expect(chips()).toEqual(["client-portal"]);
    await click($("[data-activity-scope-clear]"));
    expect(address().has("project")).toBe(false);
    expect(lastRequest().has("project")).toBe(false);
    expect($("[data-activity-projects]")).not.toBeNull();
  });

  test("a heading sorts the list and says which way it goes", async () => {
    current = deps(source("pull", "read", [ALWAYS]), [input("2026-09-23", "13:05", CLIENT, "stage")], [run("c", CLIENT, "2026-09-23", "12:00", "13:00"), run("h", HARBOR, "2026-09-22", "08:00", "11:00")]);
    await open("/activity?range=7d");
    const marked = () => ["you", "agents", "tokens"].filter((column) => $(`[data-activity-sort="${column}"] svg`));
    expect(marked()).toEqual(["you"]);
    expect(listed()).toEqual([CLIENT, HARBOR]);
    for (const column of ["agents", "tokens"]) {
      await click($(`[data-activity-sort="${column}"]`));
      expect($(`[data-activity-sort="${column}"]`)!.getAttribute("aria-pressed")).toBe("true");
      expect(marked()).toEqual([column]);
      expect(listed()).toEqual([HARBOR, CLIENT]);
    }
  });

  test("a project that spent tokens without counted time has its line", async () => {
    current = deps(source("pull", "read", [ALWAYS]), [input("2026-09-22", "09:02", HARBOR)], []);
    await open("/activity?range=7d");
    expect(listed()).toEqual([HARBOR, CLIENT]);
    expect(rowSpoken(CLIENT)).toBe(`client-portal: ${t("activityPage.you")} 0, ${t("activityPage.agents")} 0, ${t("activity.tokens.figure")} 23,000,000`);
  });

  test("a long list folds, and the rest is found by name", async () => {
    const many = Array.from({ length: 20 }, (_, index) => `project-${String.fromCharCode(97 + index)}`);
    current = deps(source("pull", "read", [ALWAYS]), [], many.map((project, index) => run(project, project, "2026-09-22", "08:00", `${String(9 + (index % 6)).padStart(2, "0")}:00`)));
    await open("/activity?range=7d");
    /* The two that spent tokens stand beside the twenty. */
    expect(listed()).toHaveLength(12);
    expect($("[data-activity-search]")).toBeNull();
    expect($("[data-activity-more]")!.textContent).toBe(t("activityPage.more", { count: 10 }));
    await click($("[data-activity-more]"));
    expect(listed()).toHaveLength(22);
    await type("[data-activity-search]", "PROJECT-T");
    expect(listed()).toEqual(["project-t"]);
    await type("[data-activity-search]", "nowhere");
    expect(listed()).toEqual([]);
    expect(dom.document.body.textContent).toContain(t("activity.filter.noMatch"));
  });

  test("a project whose host was not read: its hours are unknown, never zero, its agents' time is a lower bound, and the host is named", async () => {
    /* The stage host is listed and its pull never answered: nothing of the
       client project's input was read, and its agents there never arrived. */
    current = deps(source("pull", "pending", []), [input("2026-09-22", "09:02", HARBOR)], [run("c", CLIENT, "2026-09-23", "12:00", "14:00")]);
    await open("/activity?range=7d");
    expect(rowSpoken(CLIENT)).toStartWith(`client-portal: ${t("activityPage.you")} ${t("activityPage.notRead")}, ${t("activityPage.agents")} ${t("activityPage.atLeast", { value: "2 h" })}`);
    expect(gaps()).toBe("Stage host: hours in this period were not read.");
    await click(row(CLIENT)!.querySelector("button"));
    expect(figure("you")).toBe("?");
    expect(figure("agents")).toBe("2+ h");
  });
});

describe("agents' time where a computer was not read", () => {
  test("75 minutes are at least 75 minutes in the table, the list and the chart", async () => {
    /* The stage host never answered, so everything of the client's is a lower bound. */
    current = deps(source("pull", "pending", []), [], [run("c", CLIENT, "2026-09-23", "12:00", "13:15")]);
    const room = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, "clientWidth");
    Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
    try {
      await open("/activity?range=7d");
      expect(rowSpoken(CLIENT)).toContain(`${t("activityPage.agents")} ${t("activityPage.atLeast", { value: "1\u00a0h 15\u00a0m" })}`);
      expect(figure("agents")).toBe("1\u00a0h 15+\u00a0m");
      expect([...dom.document.querySelectorAll("[data-activity-chart] [data-activity-figure]")].map((cell) => cell.textContent)).toContain("1+");
      expect(dom.document.body.textContent).not.toContain("1.5");
    } finally {
      if (room) Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", room);
      else delete (dom.HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    }
  });
});

describe("the clock of a day on which the clocks change", () => {
  test("noon on the scale stands where noon was, on the 23-hour day and on the 25-hour one", async () => {
    for (const [date, noon, night] of [["2026-03-29", "10:00", "2026-03-29T04:00:00Z"], ["2026-10-25", "11:00", "2026-10-25T05:00:00Z"]] as const) {
      const agent = run("n", HARBOR, date, noon, `${noon.slice(0, 3)}30`);
      agent.activity.push({ start: Date.parse(night), end: Date.parse(night) + 1_800_000 });
      current = { ...deps(source("pull", "read", [ALWAYS]), [], [agent]), now: () => Date.parse("2026-12-01T12:00:00Z"), settings: () => ({ tz: "Europe/Berlin", billable: [], workdays: [1, 2, 3, 4, 5] }) };
      await open(`/activity?from=${date}&to=${date}`);
      const left = (selector: string) => [...dom.document.querySelectorAll(selector)].map((mark) => Number.parseFloat((mark as unknown as HTMLElement).style.left));
      const hours = left("[data-activity-hour]");
      expect(hours).toHaveLength(5);
      expect([hours[0], hours[4]]).toEqual([0, 100]);
      /* Six in the morning and noon, by the clock on the wall. */
      const marks = left('[data-activity-lane="supervised"] > span');
      expect(marks).toHaveLength(2);
      expect(hours[1]).toBeCloseTo(marks[0]!, 6);
      expect(hours[2]).toBeCloseTo(marks[1]!, 6);
      await unmount();
    }
  });
});

describe("a read that fails", () => {
  test("without the tokens the hours stay, and one line reads the tokens again", async () => {
    tokensFail = true;
    await open("/activity?range=7d");
    expect($("[data-activity-failed]")!.textContent).toContain(t("activityPage.tokensFailed"));
    expect(figure("you")).not.toBe("?");
    expect(figures("tokens")).toEqual(["?", "?"]);
    expect(rowSpoken(HARBOR)).toEndWith(`${t("activity.tokens.figure")} ${t("activityPage.notRead")}`);
    tokensFail = false;
    await click($("[data-activity-failed] button"));
    expect($("[data-activity-failed]")).toBeNull();
    expect(figure("tokens")).toBe(brief(TOKEN_TOTAL, "en"));
    expect(requests).toHaveLength(1);
  });

  test("without the hours there is one sentence and the way to try again", async () => {
    hoursFail = true;
    await open("/activity?range=7d");
    expect($("[data-activity-failed]")!.textContent).toBe(`${t("activityPage.failed")}${t("activity.retry")}`);
    expect($("[data-activity-answer]")).toBeNull();
    hoursFail = false;
    await click($("[data-activity-failed] button"));
    expect($("[data-activity-answer]")).not.toBeNull();
  });
});

describe("what was not read, in words", () => {
  const DAY = 86_400_000;
  const YEAR = Date.parse("2025-12-18T00:00:00Z");
  /** Computers and the days they were not read for, as `[from, to)` places in a period of `count` days. */
  const said = (locale: "en" | "uk", from: number, count: number, gaps: Record<string, Array<[number, number]>>, agents = gaps) => {
    const days = Array.from({ length: count }, (_, index) => {
      const start = YEAR + (from + index) * DAY;
      return { date: new Date(start).toISOString().slice(0, 10), start, end: start + DAY, wallMs: 0, missingSource: null };
    });
    const start = days[0]!.start;
    const unread = (spans: Array<[number, number]>) => spans.map(([a, b]) => ({ start: start + a * DAY, end: start + b * DAY }));
    const hosts = Object.keys(gaps).map((name) => ({ host: name, label: name, unread: unread(gaps[name]!), agentsUnread: unread(agents[name]!) }));
    const data = { days, range: { start, end: start + count * DAY, now: start + count * DAY }, params: { tz: "UTC" }, projects: [], totals: { humanMs: 1, requests: 1 }, coverage: { agentIndex: "ok", hosts } } as unknown as ActivityResponse;
    return timeGaps(timeView(data, locale, (key, params) => translate(locale, key, params)));
  };

  test("days no computer was read for are said once, and a computer is named only with its own", () => {
    const year = { Workstation: [[0, 205]], Stage: [[0, 205], [362, 364]] } satisfies Record<string, Array<[number, number]>>;
    expect(said("en", 0, 365, year)).toEqual(["Hours before 11 July were not read.", "Stage: hours on 15–16 December were not read."]);
    expect(said("uk", 0, 365, year)).toEqual(["Години до 11 липня не прочитано.", "Stage: години за 15–16 грудня не прочитано."]);
    expect(said("en", 0, 365, { Workstation: [[0, 205]], Stage: [[0, 365]] })).toEqual(["Hours before 11 July were not read.", "Stage: hours in this period were not read."]);
  });

  test("a date carries its year once, and only where it is not the period's last", () => {
    expect(said("uk", 0, 60, { Workstation: [], Stage: [[12, 18]] })).toEqual(["Stage: години за 30 грудня 2025 – 4 січня не прочитано."]);
    expect(said("en", 0, 60, { Workstation: [], Stage: [[2, 5]] })).toEqual(["Stage: hours on 20–22 December 2025 were not read."]);
  });

  test("many stretches are a number of days, computers with the same gap share a line, and past two lines they are only named", () => {
    expect(said("en", 0, 60, { Workstation: [], Stage: [[2, 5], [9, 10], [20, 24]] })).toEqual(["Stage: hours on 8 days were not read."]);
    expect(said("en", 300, 30, { Workstation: [], Stage: [[0, 9]], Mirror: [[0, 9]] })).toEqual(["Stage and Mirror: hours before 23 October were not read."]);
    expect(said("en", 300, 30, { Workstation: [], Stage: [[0, 9]], Mirror: [[4, 6]], Depot: [[7, 8]] })).toEqual(["Stage, Mirror and 1 more: not all hours in this period were read."]);
  });

  test("a day read in part is not called unread", () => {
    expect(said("en", 300, 1, { Workstation: [], Stage: [[0.5, 0.6]] })).toEqual(["Stage: not all hours in this period were read."]);
    expect(said("en", 300, 1, { Workstation: [[0, 1]] })).toEqual(["Hours in this period were not read."]);
    expect(said("en", 300, 7, { Workstation: [] })).toEqual([]);
  });

  test("your hours and the agents' are told apart where their days differ", () => {
    expect(said("en", 0, 365, { Workstation: [[0, 205]] }, { Workstation: [] })).toEqual(["Your hours before 11 July were not read."]);
    /* An export brings a person's requests and no agent's turn. */
    expect(said("uk", 300, 7, { Workstation: [], Stage: [] }, { Workstation: [], Stage: [[0, 7]] })).toEqual(["Stage: години агентів за цей період не прочитано."]);
    expect(said("en", 300, 7, { Workstation: [], Stage: [[1, 2]] }, { Workstation: [], Stage: [[1, 3]] })).toEqual(["Stage: your hours on 15 October were not read.", "Stage: agents' hours on 15–16 October were not read."]);
  });
});

describe("the chart's arithmetic", () => {
  test("neighbouring columns that were not read are one stretch", () => {
    const columns = [true, true, false, true, false, false, true].map((unread) => ({ unread }));
    expect(unreadRuns(columns)).toEqual([{ from: 0, to: 1 }, { from: 3, to: 3 }, { from: 6, to: 6 }]);
    expect(unreadRuns([])).toEqual([]);
  });

  test("an axis ends on a round number whose half is round too", () => {
    for (const peak of [0, 1, 2.5, 3, 7, 9, 14, 18, 32, 95, 1.2e6]) {
      const max = niceMax(peak);
      expect(max).toBeGreaterThanOrEqual(peak);
      expect(Number((max / 2).toPrecision(2))).toBe(max / 2);
    }
  });

  test("days are drawn one by one up to a month, then by Monday weeks, then by months", async () => {
    const days = async (range: string) => (await activityResponse(new URLSearchParams({ range }), current)).days;
    expect(groupDays(await days("30d")).grain).toBe("day");
    const weeks = groupDays(await days("90d"));
    expect(weeks.grain).toBe("week");
    expect(weeks.groups.slice(1).every((group) => new Date(`${group[0]!.date}T12:00:00Z`).getUTCDay() === 1)).toBe(true);
    const year = await days("365d");
    const months = groupDays(year);
    expect(months.grain).toBe("month");
    expect(months.groups.flat()).toEqual(year);
  });

  test("tokens add up to the columns of the hours, and under months each week keeps its place", async () => {
    const read = async (range: string) => {
      const days = (await activityResponse(new URLSearchParams({ range }), current)).days;
      const { series, totals } = await activityTokensResponse(new URLSearchParams({ range, stack: "kind" }), SOLO, tokenDeps);
      const total = totals.input + totals.cacheRead + totals.cacheWrite + totals.output;
      return { grouped: groupDays(days), series, total };
    };
    for (const range of ["7d", "30d", "90d"]) {
      const { grouped, series, total } = await read(range);
      const bars = tokenBars(series, grouped, "en");
      expect(bars.map(({ from, to }) => [from, to])).toEqual(grouped.groups.map((_, index) => [index, index + 1]));
      expect(bars.reduce((sum, bar) => sum + bar.value, 0)).toBe(total);
    }
    const { grouped, series, total } = await read("365d");
    const weeks = tokenBars(series, grouped, "en");
    expect(weeks).toHaveLength(series.length);
    expect(weeks[0]!.from).toBe(0);
    expect(weeks.at(-1)!.to).toBe(grouped.groups.length);
    weeks.slice(1).forEach((week, index) => expect(week.from).toBe(weeks[index]!.to));
    expect(weeks.reduce((sum, bar) => sum + bar.value, 0)).toBe(total);
  });

  test("stretches that touch are one, and a break keeps them apart", () => {
    const minute = 60_000;
    expect(joined([{ start: 10 * minute, end: 20 * minute }, { start: 0, end: 10 * minute }, { start: 40 * minute, end: 50 * minute }])).toEqual([{ start: 0, end: 20 * minute }, { start: 40 * minute, end: 50 * minute }]);
  });
});
