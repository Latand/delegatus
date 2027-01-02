import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildBurndownMonth, MONTH_HISTORY_DAYS } from "./burndownMonth";
import { historySamples, historySince, readHistory, recordLimitSample, recordLimitSamples, resetLimitsHistoryStoreForTests, RETENTION_S, weeklyHistorySamples } from "./limitsHistoryStore";
import { readStateCollectionRevision } from "./state/sqliteStateStore";
import type { EngineLimits } from "./types";

let dir: string;
const prev = process.env.LLV_STATE_DIR;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-history-"));
  process.env.LLV_STATE_DIR = dir;
});

afterEach(() => {
  resetLimitsHistoryStoreForTests();
  if (prev === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
});

const limits = (session: number, weekly: number): EngineLimits => ({
  session: { usedPercent: session, resetsAt: null },
  weekly: { usedPercent: weekly, resetsAt: null },
  plan: "pro",
  capturedAt: null,
});

test("a batch appends every account in one transaction and retains the five-minute gap", () => {
  const t = 1_700_000_000_000;
  const revision = () => readStateCollectionRevision(path.join(dir, "state.sqlite"), "limits_history");
  recordLimitSamples("codex", [{ accountId: "a", source: "live", limits: limits(10,20) }, { accountId: "b", source: "live", limits: limits(30,40) }],t);
  const first = revision();
  expect(first).not.toBeNull();
  // Inside every series' gap: no transaction at all.
  recordLimitSamples("codex", [{ accountId: "a", source: "live", limits: limits(20,30) }, { accountId: "b", source: "live", limits: limits(40,50) }],t+60000);
  expect(revision()).toBe(first);
  expect(historySamples("codex","b","weekly",t/1000)).toEqual([{ t: t/1000,remaining: 60 }]);
  recordLimitSamples("codex", [{ accountId: "a", source: "live", limits: limits(20,30) }],t+300000);
  expect(revision()).toBe(first! + 1);
  expect(historySamples("codex","a","weekly",t/1000+300)).toHaveLength(2);
});

test("Codex forward history keeps only windows its own live probe answered", () => {
  const t0 = 1_700_000_000_000;
  const mixed: EngineLimits = { ...limits(10, 96),
    session: { usedPercent: 10, resetsAt: null, source: "live" }, weekly: { usedPercent: 96, resetsAt: null, source: "transcript" } };
  recordLimitSamples("codex", [{ accountId: "mixed", source: "transcript", limits: mixed },
    { accountId: "fallback", source: "transcript", limits: limits(20, 30) }, { accountId: "live", source: "live", limits: limits(40, 50) }], t0);
  expect(historySamples("codex", "mixed", "session", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 90 }]);
  expect(historySamples("codex", "mixed", "weekly", t0 / 1000)).toEqual([]);
  expect(readHistory().series["codex|fallback|session"]).toBeUndefined();
  expect(readHistory().series["codex|fallback|weekly"]).toBeUndefined();
  expect(historySamples("codex", "live", "weekly", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 50 }]);
  // A transcript-marked window stays out even when the read as a whole was live.
  recordLimitSample("codex", "marked", mixed, "live", t0);
  expect(historySamples("codex", "marked", "weekly", t0 / 1000)).toEqual([]);
  recordLimitSample("claude", "claude", limits(20, 40), "transcript", t0);
  expect(historySamples("claude", "claude", "weekly", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 60 }]);
});

test("records a remaining-quota sample per window and persists it", () => {
  const t0 = 1_700_000_000_000;
  recordLimitSample("claude", "acct", limits(20, 40), "live", t0);
  expect(historySamples("claude", "acct", "session", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 80 }]);
  expect(historySamples("claude", "acct", "weekly", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 60 }]);
  expect(historySince()).toBe(new Date(t0).toISOString());
  // Survives a fresh read of the file.
  expect(readHistory().series["claude|acct|session"]).toHaveLength(1);
});

test("legacy Codex samples are excluded and retained in quarantine on the next write", () => {
  const file = path.join(dir, "limits-history.json"), t = 1_700_000_000;
  const mixed = [{ t, remaining: 96 }, { t: t + 300, remaining: 85 }];
  fs.writeFileSync(file, JSON.stringify({ version: 1, since: new Date(t * 1000).toISOString(), series: {
    "codex|a|weekly": mixed, "claude|a|weekly": [{ t, remaining: 50 }],
  } }));
  expect(historySamples("codex", "a", "weekly", t + 600)).toEqual([]);
  expect(historySamples("claude", "a", "weekly", t + 600)).toEqual([{ t, remaining: 50 }]);
  recordLimitSample("codex", "a", limits(20, 30), "live", (t + 600) * 1000);
  // The write imported the file; the quarantine moved with it.
  expect(fs.statSync(file).isDirectory()).toBe(true);
  expect(historySamples("codex", "a", "weekly", t + 600)).toEqual([{ t: t + 600, remaining: 70 }]);
  expect(readHistory().unattributedCodexSeries).toEqual({ "codex|a|weekly": mixed });
  recordLimitSample("claude", "b", limits(10, 10), "live", (t + 900) * 1000);
  expect(readHistory().unattributedCodexSeries).toEqual({ "codex|a|weekly": mixed });
});

test("downsamples samples closer than five minutes apart", () => {
  const t0 = 1_700_000_000_000;
  recordLimitSample("codex", "acct", limits(10, 10), "live", t0);
  recordLimitSample("codex", "acct", limits(11, 11), "live", t0 + 60_000); // +1 min → dropped
  recordLimitSample("codex", "acct", limits(12, 12), "live", t0 + 6 * 60_000); // +6 min → kept
  expect(historySamples("codex", "acct", "session", (t0 + 6 * 60_000) / 1000)).toEqual([
    { t: t0 / 1000, remaining: 90 },
    { t: (t0 + 6 * 60_000) / 1000, remaining: 88 },
  ]);
});

test("prunes samples older than the retention window on write", () => {
  const old = 1_700_000_000; // seconds
  const now = old + RETENTION_S + 3600; // just past retention
  recordLimitSample("claude", "acct", limits(50, 50), "live", old * 1000);
  recordLimitSample("claude", "acct", limits(60, 60), "live", now * 1000);
  const kept = readHistory().series["claude|acct|session"];
  expect(kept).toEqual([{ t: now, remaining: 40 }]);
});

test("keeps per-account series separate", () => {
  const t0 = 1_700_000_000_000;
  recordLimitSample("codex", "a", limits(10, 10), "live", t0);
  recordLimitSample("codex", "b", limits(20, 20), "live", t0);
  expect(historySamples("codex", "a", "session", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 90 }]);
  expect(historySamples("codex", "b", "session", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 80 }]);
});

test("skips windows with no numeric usage", () => {
  const t0 = 1_700_000_000_000;
  recordLimitSample("claude", "acct", { session: null, weekly: { usedPercent: 25, resetsAt: null }, plan: null, capturedAt: null }, "live", t0);
  expect(historySamples("claude", "acct", "session", t0 / 1000)).toEqual([]);
  expect(historySamples("claude", "acct", "weekly", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 75 }]);
});

test("a sample another process records is read here without reading the other series again", async () => {
  const t0 = 1_700_000_000_000;
  recordLimitSample("claude", "acct", limits(20, 40), "live", t0);
  expect(readHistory().series["claude|acct|session"]).toHaveLength(1);
  const child = Bun.spawn([process.execPath, "-e", `const { recordLimitSample } = await import(${JSON.stringify(path.resolve(import.meta.dir, "limitsHistoryStore.ts"))});`
    + `recordLimitSample("claude", "other", { session: { usedPercent: 30, resetsAt: null }, weekly: { usedPercent: 30, resetsAt: null }, plan: "pro", capturedAt: null }, "live", ${t0 + 6 * 60_000});`], {
    env: { ...process.env, LLV_STATE_DIR: dir }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect([stdout, stderr, code]).toEqual(["", "", 0]);
  expect(Object.keys(readHistory().series).sort()).toEqual(["claude|acct|session", "claude|acct|weekly", "claude|other|session", "claude|other|weekly"]);
  expect(historySamples("claude", "other", "weekly", t0 / 1000 + 360)).toEqual([{ t: t0 / 1000 + 360, remaining: 70 }]);
  expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("records the window's reset moment with each sample, and none for a window that names none", () => {
  const t0 = 1_700_000_000_000;
  const reset5h = t0 / 1000 + 3 * 3600 + 0.4;
  recordLimitSample("claude", "acct", { session: { usedPercent: 29, resetsAt: reset5h }, weekly: { usedPercent: 9, resetsAt: null }, plan: "max", capturedAt: null }, "live", t0);
  expect(historySamples("claude", "acct", "session", t0 / 1000)).toEqual([{ t: t0 / 1000, remaining: 71, resetsAt: Math.round(reset5h) }]);
  const weekly = historySamples("claude", "acct", "weekly", t0 / 1000);
  expect(weekly).toEqual([{ t: t0 / 1000, remaining: 91 }]);
  expect("resetsAt" in weekly[0]!).toBe(false);
});

test("a reading with nothing used and no reset moment is stored as no open window, and stays one after a restart", () => {
  const t0 = 1_700_000_000_000, t = t0 / 1000;
  recordLimitSample("claude", "acct", { session: { usedPercent: 0, resetsAt: null }, weekly: { usedPercent: 9, resetsAt: t + 86_400 }, plan: "max", capturedAt: null }, "live", t0);
  expect(historySamples("claude", "acct", "session", t)).toEqual([{ t, remaining: 100, resetsAt: null }]);
  resetLimitsHistoryStoreForTests();
  expect(historySamples("claude", "acct", "session", t)).toEqual([{ t, remaining: 100, resetsAt: null }]);
});

test("rows written before reset moments were stored still read, and a stored reset moment that is neither a number nor null is dropped", () => {
  const file = path.join(dir, "limits-history.json"), t = 1_700_000_000;
  fs.writeFileSync(file, JSON.stringify({ version: 1, codexAttributionVersion: 1, since: new Date(t * 1000).toISOString(), series: {
    "claude|a|session": [{ t, remaining: 50 }, { t: t + 300, remaining: 48, resetsAt: t + 9000 }, { t: t + 600, remaining: 47, resetsAt: "soon" }, { t: t + 900, remaining: 46, resetsAt: null }],
  } }));
  expect(historySamples("claude", "a", "session", t + 900)).toEqual([
    { t, remaining: 50 },
    { t: t + 300, remaining: 48, resetsAt: t + 9000 },
    { t: t + 600, remaining: 47 },
    { t: t + 900, remaining: 46, resetsAt: null },
  ]);
  // The next write imports the file into the store; the same values read back from SQLite.
  recordLimitSample("claude", "b", limits(10, 10), "live", (t + 1200) * 1000);
  expect(historySamples("claude", "a", "session", t + 1200)).toEqual([
    { t, remaining: 50 },
    { t: t + 300, remaining: 48, resetsAt: t + 9000 },
    { t: t + 600, remaining: 47 },
    { t: t + 900, remaining: 46, resetsAt: null },
  ]);
});

const DAY = 86_400;
const START = 20_000 * DAY;

test("hourly weekly readings keep both sides of resets and the onset of exhaustion", () => {
  const end = START + 7 * DAY;
  const readings = [
    [50, end], [53, end + 21600], // Neither a three-point rise nor exactly six hours counts.
    [49, end + 21600], [53, end + 21600],
    [52, end + 21600], [51, end + 21600],
    [50, end - 1], [49, end + 21600],
    [0, end + 21600], [0, end + 21600], [0, end + 21600], [0, end + 21600],
    [0, end + 21600], [0, end + 21600],
  ] as const;
  const raw = readings.map(([remaining, resetsAt], i) => {
    const t = START + 300 * i;
    recordLimitSample("claude", "a", {
      ...limits(0, 0), weekly: { usedPercent: 100 - remaining, resetsAt },
    }, "live", t * 1000);
    return { t, remaining, resetsAt };
  });
  const now = START + 10 * DAY;
  const kept = [0, 1, 2, 3, 5, 6, 7, 8, 11, 12, 13].map((i) => raw[i]!);
  // A read while the poller is offline sees the same points as a compacted day.
  expect(weeklyHistorySamples("claude", "a", now)).toEqual(kept);
  recordLimitSample("claude", "a", limits(20, 10), "live", now * 1000);
  resetLimitsHistoryStoreForTests();
  const recent = [{ t: now, remaining: 90 }];
  expect(weeklyHistorySamples("claude", "a", now)).toEqual([...kept, ...recent]);
  expect(historySamples("claude", "a", "weekly", now)).toEqual(recent);
  expect(readHistory().series).toEqual({ "claude|a|weekly": recent, "claude|a|session": [{ t: now, remaining: 80 }] });
});

test("Month keeps the measured gap across hourly thinning, before and after SQLite compaction", () => {
  const now = START + 14 * DAY;
  for (const delta of [-600, -1, 0, 1]) {
    const id = `gap-${delta}`;
    const first = START + 20 * 60;
    const second = first + 12 * 3600 + delta;
    const third = START + 12 * 3600 + 55 * 60;
    for (const [index, t] of [first, second, third].entries()) {
      recordLimitSample("claude", id, { ...limits(0, 0), weekly: { usedPercent: index + 10, resetsAt: START + 7 * DAY } }, "live", t * 1000);
    }
    const check = () => {
      const { windows, gaps } = buildBurndownMonth(weeklyHistorySamples("claude", id, now, MONTH_HISTORY_DAYS), now);
      expect(windows[0]!.runs).toHaveLength(delta > 0 ? 2 : 1);
      expect(gaps.filter(gap => gap.from === first)).toEqual(delta > 0 ? [{ from: first, to: second }] : []);
    };
    check();
    recordLimitSample("claude", id, limits(0, 0), "live", now * 1000);
    resetLimitsHistoryStoreForTests();
    check();
  }
});

test("fractional weekly readings preserve a four-point reset but exclude a 3.99-point rise", () => {
  const now = START + 12 * DAY;
  for (const [id, usedAfter, indices] of [["a", 32.4, [0, 1, 2, 4, 5, 6]], ["b", 32.41, [0, 4, 5, 6]]] as const) {
    const raw = [35, 36.4, usedAfter, 33, 100, 100, 100].map((used, i) => {
      const t = START + 300 * i;
      recordLimitSample("claude", id, limits(0, used), "live", t * 1000);
      return { t, remaining: 100 - used };
    });
    const kept = indices.map((i) => raw[i]!);
    const offline = weeklyHistorySamples("claude", id, now);
    recordLimitSample("claude", id, limits(0, 10), "live", now * 1000);
    resetLimitsHistoryStoreForTests();
    const reopened = weeklyHistorySamples("claude", id, now);
    expect({ offline, reopened }).toEqual({ offline: kept, reopened: [...kept, { t: now, remaining: 90 }] });
  }
});

test("the eight-day cutoff splits an hour without changing any recent reading or the five-minute gap", () => {
  const raw = Array.from({ length: 12 }, (_, i) => {
    const t = START + 300 * i;
    recordLimitSample("codex", "a", limits(i, i + 1), "live", t * 1000);
    recordLimitSample("codex", "a", limits(99, 99), "live", (t + 299) * 1000);
    return { t, remaining: 99 - i };
  });
  const now = START + 8 * DAY + 1800;
  recordLimitSample("codex", "a", limits(45, 50), "live", now * 1000);
  const recent = [...raw.slice(6), { t: now, remaining: 50 }];
  expect(RETENTION_S).toBe(8 * DAY);
  expect(historySamples("codex", "a", "weekly", now)).toEqual(recent);
  expect(readHistory().series["codex|a|weekly"]).toEqual(recent);
  expect(weeklyHistorySamples("codex", "a", now)).toEqual([raw[0]!, raw[4]!, raw[5]!, ...recent]);
  expect(historySamples("codex", "a", "session", now)).toEqual([
    ...raw.slice(6).map(({ t, remaining }) => ({ t, remaining: remaining + 1 })), { t: now, remaining: 55 },
  ]);
});

test("weekly retention is inclusive through 100 days and isolated by engine, account and attribution", () => {
  for (const t of [START, START + 100 * DAY]) {
    for (const engine of ["codex", "claude"] as const) {
      recordLimitSamples(engine, [
        { accountId: "a", source: "live", limits: limits(10, engine === "codex" ? 20 : 30) },
        { accountId: "b", source: "live", limits: limits(15, 40) },
        { accountId: "c", source: "transcript", limits: limits(20, 45) },
      ], t * 1000);
    }
  }
  const now = START + 100 * DAY;
  for (const engine of ["codex", "claude"] as const) {
    for (const [id, remaining] of [["a", engine === "codex" ? 80 : 70], ["b", 60]] as const) {
      expect(weeklyHistorySamples(engine, id, now)).toEqual([{ t: START, remaining }, { t: now, remaining }]);
      expect(weeklyHistorySamples(engine, id, now + 1)).toEqual([{ t: now, remaining }]);
      expect(weeklyHistorySamples(engine, id, now - 1)).toEqual([{ t: START, remaining }]);
      expect(readHistory().series[`${engine}|${id}|session`]).toHaveLength(1);
    }
  }
  expect(weeklyHistorySamples("codex", "c", now)).toEqual([]);
  expect(weeklyHistorySamples("claude", "c", now)).toHaveLength(2);
  expect(weeklyHistorySamples("codex", "a", NaN)).toEqual([]);
});

test("even resets every five minutes cannot crowd out day 100 or grow through repeated polls", () => {
  // Seed the last eight days as an older release would. Every point borders a reset.
  const dense = Array.from({ length: 8 * 288 }, (_, i) => ({ t: START + 300 * i, remaining: i % 2 ? 80 : 20 }));
  fs.writeFileSync(path.join(dir, "limits-history.json"), JSON.stringify({
    version: 1, codexAttributionVersion: 1, series: { "codex|a|weekly": dense },
  }));
  const record = (t: number, remaining: number) =>
    recordLimitSample("codex", "a", { ...limits(0, 100 - remaining), session: null }, "live", t * 1000);
  const tail = Array.from({ length: 6 * 288 + 1 }, (_, i) => {
    const t = START + 94 * DAY + 300 * i;
    const remaining = i % 2 ? 80 : 20;
    record(t, remaining);
    return { t, remaining };
  });
  const now = START + 100 * DAY;
  for (let i = 0; i < 500; i++) record(now, 0);
  resetLimitsHistoryStoreForTests();
  expect(weeklyHistorySamples("codex", "a", now)).toEqual([...dense, ...tail]);
  expect(historySamples("codex", "a", "weekly", now)).toEqual(tail);
  record(now + 101 * DAY, 10);
  record(START, 50);
  expect(weeklyHistorySamples("codex", "a", now + 101 * DAY)).toEqual([{ t: now + 101 * DAY, remaining: 10 }]);
  expect(weeklyHistorySamples("codex", "a", now)).toEqual([]);
});

test("a stale poll after a refill invents no week when readings without clocks are compacted", () => {
  const minute = 60;
  // The refill, then one poll that still reports the spent week: mid-hour, and last before midnight.
  for (const [id, refill, stale] of [["hour", 605, 630], ["midnight", 1390, 1435]] as const) {
    const write = (t: number, remaining: number) =>
      recordLimitSample("claude", id, { ...limits(0, 100 - remaining), session: null }, "live", t * 1000);
    for (let at = 0; at <= 1800; at += 5) {
      const polls = (at - refill) / 5;
      write(START + at * minute, polls < 0 || at === stale ? 0 : polls === 0 ? 100 : polls === 1 ? 98 : 96 - Math.floor(polls / 60));
    }
    const end = START + 1800 * minute;
    const months = (now: number) => buildBurndownMonth(weeklyHistorySamples("claude", id, now, MONTH_HISTORY_DAYS), now)
      .windows.map(({ start, end, remaining, exhaustedAt }) => ({ start, end, remaining, exhaustedAt }));
    const expected = [
      { start: START, end: START + refill * minute, remaining: 0, exhaustedAt: START },
      { start: START + refill * minute, end, remaining: 96 - Math.floor((1800 - refill) / 300), exhaustedAt: null },
    ];
    expect(months(end), id).toEqual(expected);
    const later = START + 10 * DAY;
    write(later, 50);
    resetLimitsHistoryStoreForTests();
    expect(weeklyHistorySamples("claude", id, later).length, id).toBeLessThan(60);
    expect(months(later - 1), id).toEqual(expected);
  }
});

test("the first reading of a history survives compaction and still opens its first week", () => {
  const first = START + 10 * 3600 + 300;
  for (let i = 0; i < 24; i++) recordLimitSample("claude", "a", { ...limits(0, 10 + i), session: null }, "live", (first + 300 * i) * 1000);
  const starts = (now: number) => buildBurndownMonth(weeklyHistorySamples("claude", "a", now), now).windows.map(w => w.start);
  expect(starts(first + 7200)).toEqual([first]);
  const later = START + 10 * DAY;
  recordLimitSample("claude", "a", { ...limits(0, 50), session: null }, "live", later * 1000);
  resetLimitsHistoryStoreForTests();
  const kept = weeklyHistorySamples("claude", "a", later - 1);
  expect(kept[0]).toEqual({ t: first, remaining: 90 });
  expect(kept.length).toBeLessThan(8);
  expect(starts(later - 1)).toEqual([first]);
});

test("weekly windows keep their resets and lows on raw, dormant and compacted reads", () => {
  const hour = 3600, noon = START + 12 * hour;
  const old = noon + DAY, next = noon + 7 * DAY;
  const cases: [string, [number, number?][], number[], boolean[]][] = [
    ["drift", [[60], [62], [64], [65]], [60], [false]],
    ["refill", [[60], [62], [66], [65]], [60, 65], [false, false]],
    ["low", [[75], [73], [70], [73]], [70], [false]],
    ["clock", [[61, old], [60], [59, next]], [60, 59], [true, false]],
    ["same-clock", [[61, old], [60], [59, old + 6 * hour]], [59], [false]],
    ["clock-drift", [[61, old], [60, old + 4 * hour], [59, old + 8 * hour]], [59], [false]],
    ["flicker", [[11, noon], [100, next], [10], [94, next]], [11, 94], [false, false]],
    ["sustained", [[11, noon], [100, next], [10], [9], [94, next]], [11, 9, 94], [false, true, false]],
  ];
  for (const [id, readings, lows, early] of cases) {
    // Straddle midnight too, when the writer compacts the two halves separately.
    for (const start of [noon - 300, START + DAY - 300]) {
      const account = id + start;
      const write = (t: number, remaining: number, resetsAt?: number) => recordLimitSample("claude", account, {
        ...limits(0, 0), weekly: { usedPercent: 100 - remaining, resetsAt: resetsAt ?? null },
      }, "live", t * 1000);
      readings.forEach(([level, clock], i) => write(start + 300 * i, level, clock));
      const check = (now: number) => {
        const samples = weeklyHistorySamples("claude", account, now, MONTH_HISTORY_DAYS);
        const { windows } = buildBurndownMonth(samples, now);
        expect(windows.map(w => w.remaining), account).toEqual(lows);
        expect(windows.map(w => w.early), account).toEqual(early);
      };
      check(start + hour);
      const later = start + 10 * DAY;
      check(later);
      write(later + 300, 100);
      resetLimitsHistoryStoreForTests();
      check(later);
    }
  }
});
