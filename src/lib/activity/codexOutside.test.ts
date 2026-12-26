import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCodexAccountUsage } from "./codexAccountUsage";
import { codexOutsideAccounts, codexOutsideWindow, localCodexDays, outsideTokens, type CodexAccountDays, type CodexUsageReading, type LocalCodexDays } from "./codexOutside";
import { ActivityStore, LOCAL_HOST_KEY } from "./store";
import { activityTokensResponse } from "./tokenReport";
import { evidenceCodexTotals, evidenceUncertainReadings, seedTokenEvidence } from "./tokenEvidence.fixture";
import { commitUsage } from "./tokenStore";

/* The calculation behind the Codex figure on Activity: an account's daily total
   minus what this host counted for it. All figures are invented; the shares are
   the ones measured on real accounts (1–8% above the local count on days
   without cloud work, one day 24% below, a day of cloud builds 61% above). */

const TODAY = "2026-12-23";
const WINDOW = { from: "2026-12-17", to: TODAY };
const days = (entries: Record<string, number>) => new Map(Object.entries(entries));
const NOW = Date.parse("2026-12-23T15:00:00Z");
/** Each key is a login of its own unless a case says otherwise. */
const reading = (key: string, entries: Record<string, number> | null, name = key, over: Partial<CodexAccountDays> = {}): CodexAccountDays =>
  ({ key, name, days: entries === null ? null : days(entries), login: `login of ${key}`, since: null, readAt: NOW, ...over });
const local = (entries: Record<string, Record<string, number>>): LocalCodexDays =>
  new Map(Object.entries(entries).map(([key, value]) => [key, days(value)]));
const figures = (account: { days: Array<{ date: string; tokens: number }> | null } | undefined) =>
  account?.days?.map(day => [day.date, day.tokens]);

test("a difference below the threshold is not reported as cloud work", () => {
  // 5% above the local count, and a megatoken of it: ordinary disagreement.
  expect(outsideTokens(21_000_000, 20_000_000)).toBeNull();
  // Far above the local count in share, but under the floor in tokens.
  expect(outsideTokens(99_999, 0)).toBeNull();
  expect(outsideTokens(150_000, 60_000)).toBeNull();
});

test("a difference inside the threshold, up to its very edge, is not reported", () => {
  expect(outsideTokens(12_400_000, 10_000_000)).toBeNull();
  expect(outsideTokens(12_500_000, 10_000_000)).toBeNull();
});

test("a difference above the threshold is reported whole", () => {
  expect(outsideTokens(12_500_001, 10_000_000)).toBe(2_500_001);
  expect(outsideTokens(16_100_000, 10_000_000)).toBe(6_100_000);
  expect(outsideTokens(100_000, 0)).toBe(100_000);
});

test("a day whose account total is below the local count yields no figure and never a negative one", () => {
  expect(outsideTokens(7_600_000, 10_000_000)).toBeNull();
  expect(outsideTokens(0, 10_000_000)).toBeNull();
  const [account] = codexOutsideAccounts([reading("codex:a", { "2026-12-20": 7_600_000 })],
    local({ "codex:a": { "2026-12-20": 10_000_000, "2026-12-21": 5_000_000 } }), WINDOW);
  expect(account!.days).toEqual([]);
});

test("the current day is marked as not final, and earlier days as final", () => {
  const [account] = codexOutsideAccounts([reading("codex:a", { "2026-12-22": 3_000_000, [TODAY]: 2_000_000 })],
    local({}), WINDOW);
  expect(account!.days).toEqual([{ date: "2026-12-22", tokens: 3_000_000, final: true }, { date: TODAY, tokens: 2_000_000, final: false }]);
});

test("a day with no local row counts the whole total; a day outside the checked window is left alone", () => {
  const [account] = codexOutsideAccounts([reading("codex:a", { "2026-12-10": 9_000_000, "2026-12-19": 4_000_000, "2026-12-20": 1_050_000 })],
    local({ "codex:a": { "2026-12-20": 1_000_000 } }), WINDOW);
  expect(figures(account)).toEqual([["2026-12-19", 4_000_000]]);
});

test("an unreadable account beside a readable one hides nothing and takes nothing from it", () => {
  const got = codexOutsideAccounts([reading("codex:a", null, "Codex · A"), reading("codex:b", { "2026-12-20": 3_000_000 }, "Codex · B")],
    local({ "codex:a": { "2026-12-20": 8_000_000 } }), WINDOW);
  expect(got).toEqual([
    { keys: ["codex:a"], names: ["Codex · A"], days: null, missing: 7, provisional: [], ambiguous: false },
    { keys: ["codex:b"], names: ["Codex · B"], days: [{ date: "2026-12-20", tokens: 3_000_000, final: true }], missing: 6, provisional: [], ambiguous: false },
  ]);
});

test("each account is compared with its own local tokens", () => {
  const got = codexOutsideAccounts([reading("codex:a", { "2026-12-20": 10_200_000 }), reading("codex:b", { "2026-12-20": 6_000_000 })],
    local({ "codex:a": { "2026-12-20": 10_000_000 }, "codex:b": { "2026-12-20": 1_000_000 } }), WINDOW);
  expect(got.map(figures)).toEqual([[], [["2026-12-20", 5_000_000]]]);
});

test("local tokens no login is known for are charged to nobody, and each figure they may lower says so", () => {
  const got = codexOutsideAccounts([reading("codex:a", { "2026-12-20": 5_000_000 }), reading("codex:b", { "2026-12-20": 9_000_000 })],
    local({ unknown: { "2026-12-20": 3_000_000 }, "codex:removed": { "2026-12-20": 2_000_000 } }), WINDOW);
  expect(got.map(figures)).toEqual([[["2026-12-20", 5_000_000]], [["2026-12-20", 9_000_000]]]);
  expect(got.map(account => account.ambiguous)).toEqual([true, true]);
  // On a day nothing is compared they put nothing in doubt.
  expect(codexOutsideAccounts([reading("codex:a", { "2026-12-20": 5_000_000 })], local({ unknown: { "2026-12-19": 3_000_000 } }), WINDOW)[0]!.ambiguous).toBe(false);
});

/* A signed in as "one" and B as "two"; on the 20th A spent 500k here and B spent 1M here against 1.61M reported. */
const SPENT = local({ "codex:a": { "2026-12-20": 500_000 }, "codex:b": { "2026-12-20": 1_000_000 } });
const B = reading("codex:b", { "2026-12-20": 1_610_000 }, "B", { login: "two" });
const B_ROW = { keys: ["codex:b"], names: ["B"], days: [{ date: "2026-12-20", tokens: 610_000, final: true }], missing: 6, provisional: [], ambiguous: false };
const CHANGED = Date.parse("2026-12-22T10:00:00Z");

test("a login a home had before keeps what it spent, also after the home is removed", () => {
  const rows = (a: CodexAccountDays) => codexOutsideAccounts([a, B], SPENT, WINDOW);
  expect(rows(reading("codex:a", {}, "A", { login: "one" }))[1]).toEqual(B_ROW);
  expect(rows(reading("codex:a", {}, "A", { login: "three", since: CHANGED, past: [{ login: "one", until: CHANGED }] }))[1]).toEqual(B_ROW);
  expect(rows(reading("codex:a", null, "", { login: "one", removed: true }))).toEqual([B_ROW]);
  // An earlier login that could not be named may have been B's: nothing is taken off, and B says so.
  expect(rows(reading("codex:a", {}, "A", { login: "three", since: CHANGED, past: [{ login: null, until: CHANGED }] }))[1]).toEqual({ ...B_ROW, ambiguous: true });
});

test("what a login spent in a home it has left still comes off that login's own total", () => {
  const moved = (over: Partial<CodexAccountDays>) => codexOutsideAccounts([reading("codex:a", {}, "A", over), B], SPENT, WINDOW).at(-1)!;
  // B's login was the one signed in to A then: 1.61M less 1.5M is inside the noise.
  expect(moved({ login: "three", since: CHANGED, past: [{ login: "two", until: CHANGED }] })).toMatchObject({ days: [], ambiguous: false });
  // On the day of the change itself the split between the two logins is not known.
  const midday = Date.parse("2026-12-20T10:00:00Z");
  expect(moved({ login: "three", since: midday, past: [{ login: "two", until: midday }] })).toEqual({ ...B_ROW, ambiguous: true });
  expect(moved({ login: "three", since: midday, past: [{ login: "one", until: midday }] })).toEqual(B_ROW);
});

test("replacing a distinct login and restarting preserves B's 610k difference", async () => {
  const seen = { a: "one", b: "two" } as Record<string, string>;
  let saved = {}, now = Date.parse("2026-12-21T10:00:00Z"), homes = ["a", "b"];
  const process = () => createCodexAccountUsage({
    accounts: () => homes.map(id => ({ id, label: id.toUpperCase(), home: id, createdAt: 1, authPresent: true })), now: () => now,
    login: home => ({ login: seen[home]!, generation: seen[home]! }), history: { read: () => structuredClone(saved), write: next => { saved = structuredClone(next); } },
    start: async home => ({ readDailyUsage: async () => days(home === "b" ? { "2026-12-20": 1_610_000 } : {}), close: () => {} }),
  });
  const rowOfB = async (usage: ReturnType<typeof process>) => {
    usage.readings(); await usage.settled();
    return codexOutsideAccounts(usage.readings(), SPENT, WINDOW).find(account => account.keys.includes("codex:b"));
  };
  const row = { ...B_ROW, names: ["Codex · B"] };
  const first = process();
  expect(await rowOfB(first)).toEqual(row);
  now = CHANGED; seen.a = "three";
  expect(await rowOfB(first)).toEqual(row);
  expect(await rowOfB(process())).toEqual(row);
  homes = ["b"];
  expect(await rowOfB(process())).toEqual(row);
});

test("shared login's later final correction supersedes a larger provisional bucket in both orders", () => {
  const early = reading("codex:a", { "2026-12-22": 1_600_000 }, "A", { login: "one", readAt: Date.parse("2026-12-22T23:50:00Z") });
  const late = reading("codex:b", { "2026-12-22": 1_050_000 }, "B", { login: "one", readAt: Date.parse("2026-12-23T00:05:00Z") });
  const spent = local({ "codex:a": { "2026-12-22": 1_000_000 } });
  for (const pair of [[early, late], [late, early]]) {
    expect(codexOutsideAccounts(pair, spent, WINDOW)[0]).toMatchObject({ days: [], provisional: [] });
  }
  // A later reading without that day corrects nothing, and the day stays provisional.
  expect(codexOutsideAccounts([early, { ...late, days: days({}) }], spent, WINDOW)[0]).toMatchObject({ days: [{ date: "2026-12-22", tokens: 600_000, final: false }], provisional: ["2026-12-22"] });
});

test("a day that is not final is named also when its total shows no difference", () => {
  const [account] = codexOutsideAccounts([reading("codex:a", { "2026-12-22": 1_000_000, [TODAY]: 400_000 })],
    local({ "codex:a": { "2026-12-22": 1_000_000, [TODAY]: 900_000 } }), WINDOW);
  expect(account).toMatchObject({ days: [], provisional: [TODAY] });
});

test("activity-tokens / codex-outside before the first Kyiv turn and after it", async () => {
  for (const [at, turns] of [["2026-12-23T01:00:00Z", false], ["2026-12-23T12:00:00Z", true]] as const) {
    const now = Date.parse(at), store = path.join(root, `${turns}.sqlite`);
    seedTokenEvidence(store, now);
    const opened = ActivityStore.open(store);
    let counted: ReadonlyMap<string, number>;
    try {
      opened.setHostState(LOCAL_HOST_KEY, { coveredUntil: now });
      counted = localCodexDays(opened.db, { from: "2026-11-24", to: TODAY }).get("codex:default")!;
    } finally { opened.close(); }
    expect((counted.get(TODAY) ?? 0) > 0).toBe(turns);
    const ask = async (codexUsage: CodexUsageReading[]) => (await activityTokensResponse(new URLSearchParams("range=30d"), { mode: "solo", memberId: null, canChoose: true },
      { now: () => now, file: () => store, tz: () => "Europe/Kyiv", aliases: () => ({}), canonical: project => project, projectNames: async () => new Map(), roster: () => [],
        accounts: () => new Map(), codexUsage: () => codexUsage })).codexOutside!.accounts;
    const totals = new Map(evidenceCodexTotals(now, counted).map(day => [day.startDate, day.tokens]));
    const [main] = await ask([{ key: "codex:default", name: "Main", days: totals, login: null, since: null, readAt: now, stamp: 1 }]);
    expect(main!.days!.at(-1)).toMatchObject({ date: TODAY, final: false });
    const uncertain = await ask(evidenceUncertainReadings(now, counted));
    expect(uncertain[0]).toMatchObject({ days: [], provisional: [TODAY] });
    expect(uncertain[1]).toMatchObject({ days: [{ date: "2026-12-22", tokens: 3_000_000, final: false }], ambiguous: true });
  }
});

test("two homes signed in to one account are one account, counted against the tokens of both", () => {
  // The provider answers both with the same account-wide days; the two newest may have moved between the two reads.
  const shared = { "2026-12-19": 2_000_000, "2026-12-20": 9_000_000 };
  const got = codexOutsideAccounts([
    reading("codex:default", { ...shared, "2026-12-22": 50, [TODAY]: 100 }, "Codex · Main", { login: "one" }),
    reading("codex:work", { ...shared, "2026-12-22": 90, [TODAY]: 200 }, "Codex · Work", { login: "one" }),
  ], local({ "codex:default": { "2026-12-19": 2_000_000, "2026-12-20": 4_000_000 }, "codex:work": { "2026-12-20": 1_000_000 } }), WINDOW);
  expect(got).toHaveLength(1);
  expect(got[0]!.keys).toEqual(["codex:default", "codex:work"]);
  expect(got[0]!.names).toEqual(["Codex · Main", "Codex · Work"]);
  expect(figures(got[0])).toEqual([["2026-12-20", 4_000_000]]);
});

test("two accounts that merely have no usage are not taken for one", () => {
  const got = codexOutsideAccounts([reading("codex:a", {}), reading("codex:b", {}), reading("codex:c", { "2026-12-20": 0 }),
    reading("codex:d", { "2026-12-20": 0 })], local({}), WINDOW);
  expect(got).toHaveLength(4);
});

test("shared login with only current usage subtracts both homes once", () => {
  const got = codexOutsideAccounts([reading("codex:a", { [TODAY]: 1_000_000 }, "A", { login: "one" }), reading("codex:b", { [TODAY]: 1_000_000 }, "B", { login: "one" })],
    local({ "codex:a": { [TODAY]: 500_000 }, "codex:b": { [TODAY]: 500_000 } }), WINDOW);
  expect(got).toEqual([{ keys: ["codex:a", "codex:b"], names: ["A", "B"], days: [], missing: 6, provisional: [TODAY], ambiguous: false }]);
});

test("a home whose read failed still brings its local tokens to the login it shares", () => {
  const got = codexOutsideAccounts([reading("codex:a", { "2026-12-20": 6_000_000 }, "A", { login: "one" }), reading("codex:b", null, "B", { login: "one" })],
    local({ "codex:b": { "2026-12-20": 6_000_000 } }), WINDOW);
  expect(got.map(figures)).toEqual([[]]);
});

test("distinct logins with identical older buckets keep independent differences", () => {
  const older = { "2026-12-18": 2_000_000 };
  const spent = local({ "codex:a": { "2026-12-18": 2_000_000, "2026-12-22": 1_000_000 }, "codex:b": { "2026-12-18": 2_000_000, "2026-12-22": 4_000_000 } });
  const pair = (login?: null) => codexOutsideAccounts([reading("codex:a", { ...older, "2026-12-22": 3_000_000 }, "A", login === null ? { login } : {}),
    reading("codex:b", { ...older, "2026-12-22": 9_000_000 }, "B", login === null ? { login } : {})], spent, WINDOW);
  expect(pair().map(figures)).toEqual([[["2026-12-22", 2_000_000]], [["2026-12-22", 5_000_000]]]);
  expect(pair().map(account => account.ambiguous)).toEqual([false, false]);
  // With neither login named they stay apart too, and each says it may be missing the other's tokens.
  expect(pair(null).map(figures)).toEqual(pair().map(figures));
  expect(pair(null).map(account => account.ambiguous)).toEqual([true, true]);
});

test("an unnamed login puts nothing in doubt while it spent nothing here", () => {
  const got = codexOutsideAccounts([reading("codex:a", { "2026-12-22": 3_000_000 }), reading("codex:b", null, "B", { login: null })], local({}), WINDOW);
  expect(got.map(account => account.ambiguous)).toEqual([false, false]);
});

test("tokens an earlier login of the home spent are not compared with the new login's totals", () => {
  const totals = { "2026-12-20": 9_000_000, "2026-12-21": 9_000_000, "2026-12-22": 9_000_000 };
  const got = codexOutsideAccounts([reading("codex:a", totals, "A", { since: Date.parse("2026-12-21T10:00:00Z") }), reading("codex:b", totals, "B")],
    local({ "codex:a": { "2026-12-20": 2_000_000, "2026-12-21": 3_000_000, "2026-12-22": 4_000_000 } }), WINDOW);
  // Only the days after the change are the new login's; before it, those tokens may be any other login's, which B says.
  expect(got.map(figures)).toEqual([[["2026-12-22", 5_000_000]], [["2026-12-20", 9_000_000], ["2026-12-21", 9_000_000], ["2026-12-22", 9_000_000]]]);
  expect(got.map(account => account.ambiguous)).toEqual([false, true]);
  expect(got[0]!.missing).toBe(6);
});

test("empty and disjoint readings are unread beside an explicit zero day", () => {
  const got = codexOutsideAccounts([reading("codex:empty", {}), reading("codex:older", { "2026-12-01": 9_000_000 }), reading("codex:zero", { "2026-12-20": 0 })], local({}), WINDOW);
  expect(got.map(account => [account.days, account.missing])).toEqual([[null, 7], [null, 7], [[], 6]]);
});

test("a day read before it ended is not final until a read that began after it", () => {
  const at = (readAt: string) => codexOutsideAccounts([reading("codex:a", { "2026-12-22": 3_000_000 }, "A", { readAt: Date.parse(readAt) })], local({}), WINDOW)[0]!.days![0]!.final;
  expect(at("2026-12-22T23:59:00Z")).toBe(false);
  expect(at("2026-12-23T00:01:00Z")).toBe(true);
});

/* The checked window: UTC dates this host has both counted and read in full. */
const window = (over: Partial<Parameters<typeof codexOutsideWindow>[0]> = {}) => codexOutsideWindow({ from: "2026-12-17", to: "2026-12-23",
  now: NOW, countedFrom: Date.parse("2026-10-01T10:00:00Z"), readUntil: NOW - 60_000, ...over });

test("the whole requested range is checked when counting and reading cover it", () => {
  expect(window()).toEqual({ from: "2026-12-17", to: "2026-12-23" });
  expect(window({ to: "2026-12-30" })).toEqual({ from: "2026-12-17", to: "2026-12-23" });
});

test("a day this host did not count in full is not checked: before counting began, or beyond the hourly rows", () => {
  // The first counted day is partial, so checking starts on the next one.
  expect(window({ countedFrom: Date.parse("2026-12-19T10:00:00Z") })).toEqual({ from: "2026-12-20", to: "2026-12-23" });
  expect(window({ countedFrom: null })).toBeNull();
  expect(window({ countedFrom: NOW })).toBeNull();
  expect(window({ from: "2026-01-01", countedFrom: Date.parse("2026-01-01T00:00:00Z") })!.from).toBe("2026-09-23");
});

test("a day this host has not read to the end is not checked", () => {
  expect(window({ readUntil: Date.parse("2026-12-21T06:00:00Z") })).toEqual({ from: "2026-12-17", to: "2026-12-20" });
  // Read to midnight: today's local work so far is read, so today is checked, as not final.
  expect(window({ readUntil: Date.parse("2026-12-23T00:00:00Z") })).toEqual({ from: "2026-12-17", to: "2026-12-23" });
  expect(window({ readUntil: Date.parse("2026-12-17T06:00:00Z") })).toBeNull();
  expect(window({ readUntil: null })).toBeNull();
});

/* The same figure as the Tokens report offers it, over a real store. */
let root: string, file: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-outside-")); file = path.join(root, "records.sqlite"); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** One response of `total` tokens, as the ingest files it: a fresh thread whose running total is that response. */
function spent(thread: string, at: string, total: number, account: string, engine: "claude" | "codex" = "codex") {
  const store = ActivityStore.open(file);
  try {
    store.transaction(() => commitUsage(store.db, {
      owner: { conversation: thread, project: "repo-fixture", engine, role: "builder", pipelineId: null, stageId: null },
      records: [{ engine, id: thread, at: Date.parse(at), model: "gpt-6.1-sol", tier: "default",
        counts: { input: total / 10, cacheRead: total * 7 / 10, cacheWrite: 0, cacheWrite1h: 0, output: total * 2 / 10, reasoning: total / 10, requests: 1 },
        ...(engine === "codex" ? { cumulative: { total, input: total * 8 / 10, cached: total * 7 / 10, cacheWrite: 0, output: total * 2 / 10, reasoning: total / 10 } } : {}) }],
      attribution: () => ({ account, member: "operator", model: null, tier: null }), malformed: 0, now: NOW,
    }));
  } finally { store.close(); }
}
function readTo(until: number | null) {
  const store = ActivityStore.open(file);
  try { store.setHostState(LOCAL_HOST_KEY, { coveredUntil: until }); } finally { store.close(); }
}
/** Counting reaches back before the range; two Codex accounts, and Claude work that is no part of the figure. */
function seedHost() {
  spent("early", "2026-12-01T10:00:00Z", 1_000, "codex:default");
  // Late on the 20th in UTC, already the 21st in Kyiv: the provider's days are UTC.
  spent("late", "2026-12-20T23:30:00Z", 10_000_000, "codex:default");
  spent("claude", "2026-12-20T12:00:00Z", 50_000_000, "claude:default", "claude");
  readTo(NOW);
}
const reads = (over: Array<Partial<CodexUsageReading>> = []): CodexUsageReading[] => [
  { key: "codex:default", name: "Codex · Main", days: days({ "2026-12-20": 16_100_000, "2026-12-22": 2_000_000 }), login: "main", since: null, readAt: NOW, stamp: 1, ...over[0] },
  { key: "codex:work", name: "Codex · Work", days: null, login: "work", since: null, readAt: NOW, stamp: 1, ...over[1] },
];
let asked = 0;
const report = (query = "range=7d", readings = reads(), viewer: Parameters<typeof activityTokensResponse>[1] = { mode: "solo", memberId: null, canChoose: true }, now = NOW, tz = "Europe/Kyiv") =>
  activityTokensResponse(new URLSearchParams(query), viewer, { now: () => now, file: () => file, tz: () => tz, aliases: () => ({}),
    canonical: project => project, projectNames: async () => new Map(), roster: () => [], accounts: () => new Map(),
    codexUsage: () => { asked++; return readings; } });

test("the report offers the figure per account and UTC day, apart from the counted totals", async () => {
  seedHost();
  const got = await report();
  expect(got.codexOutside).toEqual({ from: "2026-12-17", to: "2026-12-23", minShare: 0.25, minTokens: 100_000, accounts: [
    { keys: ["codex:default"], names: ["Codex · Main"], days: [{ date: "2026-12-20", tokens: 6_100_000, final: true }, { date: "2026-12-22", tokens: 2_000_000, final: true }], missing: 5, provisional: [], ambiguous: false },
    { keys: ["codex:work"], names: ["Codex · Work"], days: null, missing: 7, provisional: [], ambiguous: false },
  ] });
  // Nothing of the estimate is in the totals, the list or the chart.
  expect(got.totals.input + got.totals.cacheRead + got.totals.cacheWrite + got.totals.output).toBe(60_000_000);
  expect((await report("range=7d&engine=codex")).codexOutside?.accounts).toHaveLength(2);
  expect((await report("range=7d&account=codex%3Adefault")).codexOutside?.accounts.map(account => account.names)).toEqual([["Codex · Main"]]);
});

test("a new reading is shown at once, not held by the cached report", async () => {
  seedHost();
  expect((await report()).codexOutside?.accounts[0]!.days).toHaveLength(2);
  const later = await report("range=7d", reads([{ days: days({ "2026-12-20": 10_000_000 }), stamp: 2 }]));
  expect(later.codexOutside?.accounts[0]!.days).toEqual([]);
});

test("a view of one project, member, role or model, and anyone but the owner, is offered no account figure and reads none", async () => {
  seedHost();
  asked = 0;
  for (const query of ["range=7d&project=repo-fixture", "range=7d&member=operator", "range=7d&role=builder", "range=7d&model=gpt-6.1-sol",
    "range=7d&engine=claude", "range=7d&account=claude%3Adefault"]) {
    expect((await report(query)).codexOutside).toBeNull();
  }
  expect((await report("range=7d", reads(), { mode: "team", memberId: "member-b", canChoose: false })).codexOutside).toBeNull();
  expect((await report("range=7d", reads(), { mode: "team", memberId: "member-b", canChoose: true, workspaceProjects: { allowed: ["repo-fixture"] } })).codexOutside).toBeNull();
  expect(asked).toBe(0);
  const unread = await report("range=7d&account=codex%3Awork");
  expect(unread.codexOutside).toBeNull();
});

test("with no account read, a range before counting or a host not read yet, nothing is offered", async () => {
  seedHost();
  expect((await report("range=7d", reads([{ days: null }]))).codexOutside).toBeNull();
  expect((await report("from=2026-11-01&to=2026-11-07")).codexOutside).toBeNull();
  expect((await report("range=7d", [])).codexOutside).toBeNull();
  // Answers that hold no asked day are no answer for this range, so the page says Codex Cloud is not counted.
  expect((await report("range=7d", reads([{ days: days({}) }, { days: days({ "2026-12-01": 5_000_000 }) }]))).codexOutside).toBeNull();
  readTo(null);
  expect((await report("range=7d&compare=previous")).codexOutside).toBeNull();
});

test("Today and 7d follow UTC across local midnight in Kyiv and Los Angeles", async () => {
  seedHost();
  readTo(Date.parse("2026-12-24T09:00:00Z"));
  const totals = { "2026-12-16": 1e6, "2026-12-17": 1e6, "2026-12-18": 1e6, "2026-12-22": 2e6, "2026-12-23": 3e6, "2026-12-24": 4e6 };
  let stamp = 10;
  const shown = async (query: string, at: string, tz: string) => {
    const now = Date.parse(at);
    const got = (await report(query, reads([{ days: days(totals), readAt: now, stamp: ++stamp }]), undefined, now, tz)).codexOutside!;
    return { from: got.from, to: got.to, last: got.accounts[0]!.days!.at(-1) };
  };
  for (const [at, tz, today, week, tokens] of [
    ["2026-12-23T21:30:00Z", "Europe/Kyiv", "2026-12-23", "2026-12-17", 3e6],
    ["2026-12-23T22:30:00Z", "Europe/Kyiv", "2026-12-23", "2026-12-17", 3e6],
    ["2026-12-24T07:30:00Z", "America/Los_Angeles", "2026-12-24", "2026-12-18", 4e6],
    ["2026-12-24T08:30:00Z", "America/Los_Angeles", "2026-12-24", "2026-12-18", 4e6],
  ] as const) {
    const last = { date: today, tokens, final: false };
    expect(await shown("range=today", at, tz)).toEqual({ from: today, to: today, last });
    expect(await shown("range=7d", at, tz)).toEqual({ from: week, to: today, last });
  }
  // Dates picked by hand are the UTC dates of the same name.
  expect(await shown("from=2026-12-22&to=2026-12-23", "2026-12-23T22:30:00Z", "Europe/Kyiv")).toEqual({ from: "2026-12-22", to: "2026-12-23", last: { date: "2026-12-23", tokens: 3e6, final: false } });
});
