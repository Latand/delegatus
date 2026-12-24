import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { DurableQuotaObservation } from "./migration/contracts";
import {
  accountReserves,
  accountReserveStatuses,
  evaluateAccountReserve,
  inDaytime,
  InvalidReserveError,
  localDayBounds,
  nextDaytimeStart,
  recordedDayStartUsed,
  setAccountReserve,
  type AccountReserve,
  type ReserveEvaluation,
} from "./accountReserve";
import { recordLimitSample, resetLimitsHistoryStoreForTests } from "@/lib/limitsHistoryStore";

const KYIV = "Europe/Kyiv";
/* 2026-12-17 00:05Z is 02:05 in Kyiv (UTC+2 in winter). */
const NOW = Date.parse("2026-12-17T00:05:00.000Z");
const RESET = Math.floor(Date.parse("2026-12-21T21:01:00.000Z") / 1_000);
const KYIV_MIDNIGHT = Date.parse("2026-12-16T22:00:00.000Z");
const NEXT_KYIV_MIDNIGHT = Date.parse("2026-12-17T22:00:00.000Z");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "account-reserve-"));
const previous = { state: process.env.LLV_STATE_DIR };
beforeAll(() => { process.env.LLV_STATE_DIR = path.join(root, "state"); });
afterEach(() => {
  resetLimitsHistoryStoreForTests();
  fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
});
afterAll(() => {
  if (previous.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous.state;
  fs.rmSync(root, { recursive: true, force: true });
});

function reading(accountId: string, used: number, options: { now?: number; resetsAt?: number | null; ageMs?: number; engine?: "claude" | "codex"; authenticated?: boolean } = {}): DurableQuotaObservation {
  const now = options.now ?? NOW;
  const at = new Date(now - (options.ageMs ?? 1_000)).toISOString();
  const resetsAt = options.resetsAt === undefined ? RESET : options.resetsAt;
  return {
    engine: options.engine ?? "codex", accountId, authenticated: options.authenticated ?? true, authCheckedAt: at, observedAt: at,
    limits: { session: { usedPercent: 10, resetsAt: Math.floor(now / 1_000) + 3_600 }, weekly: { usedPercent: used, resetsAt }, plan: "pro",
      capturedAt: Math.floor((now - (options.ageMs ?? 1_000)) / 1_000) },
    provenance: { source: "live", reason: null, staleSince: null }, bootId: "boot-reserve",
  };
}

function reserve(shape: "ceiling" | "pace", percent: number, daytime: AccountReserve["daytime"] = null, accountId = "main"): AccountReserve {
  return { engine: "codex", accountId, shape, percent, daytime, updatedAt: "2026-12-17T00:00:00.000Z" };
}

const evaluation = (dayStartUsed: number | null = null): ReserveEvaluation => ({ timeZone: KYIV, dayStartUsed: () => dayStartUsed });

test("a fixed ceiling refuses new work at and above its percent, and names the reserve", () => {
  const below = evaluateAccountReserve(reserve("ceiling", 85), reading("main", 84.9), NOW, evaluation());
  expect(below).toMatchObject({ active: true, blocks: false, usedPercent: 84.9, reason: null });
  const at = evaluateAccountReserve(reserve("ceiling", 85), reading("main", 85), NOW, evaluation());
  expect(at).toMatchObject({ blocks: true, until: RESET });
  expect(at.reason).toContain("operator's reserve");
  expect(at.reason).toContain("85%");
});

test("a stale reading over the ceiling holds until its reset; once the reset passed it proves nothing", () => {
  const stale = evaluateAccountReserve(reserve("ceiling", 85), reading("main", 90, { ageMs: 2 * 86_400_000 }), NOW, evaluation());
  expect(stale.blocks).toBe(true);
  const passed = evaluateAccountReserve(reserve("ceiling", 85), reading("main", 90, { ageMs: 2 * 86_400_000, resetsAt: Math.floor(NOW / 1_000) - 60 }), NOW, evaluation());
  expect(passed).toMatchObject({ blocks: false, usedPercent: null });
  expect(evaluateAccountReserve(reserve("ceiling", 85), undefined, NOW, evaluation()).blocks).toBe(false);
  expect(evaluateAccountReserve(reserve("ceiling", 85), reading("main", 99, { authenticated: false }), NOW, evaluation()).blocks).toBe(false);
});

test("the daytime window lifts the reserve inside its hours, edges included", () => {
  const day = { start: 8, end: 23 };
  /* Kyiv is UTC+2 on these dates. */
  const at = (iso: string) => Date.parse(iso);
  expect(inDaytime(day, at("2026-12-17T05:59:59Z"), KYIV)).toBe(false); // 07:59:59
  expect(inDaytime(day, at("2026-12-17T06:00:00Z"), KYIV)).toBe(true); // 08:00
  expect(inDaytime(day, at("2026-12-17T20:59:59Z"), KYIV)).toBe(true); // 22:59:59
  expect(inDaytime(day, at("2026-12-17T21:00:00Z"), KYIV)).toBe(false); // 23:00
  const wraps = { start: 22, end: 6 };
  expect(inDaytime(wraps, at("2026-12-17T21:30:00Z"), KYIV)).toBe(true); // 23:30
  expect(inDaytime(wraps, at("2026-12-17T03:59:00Z"), KYIV)).toBe(true); // 05:59
  expect(inDaytime(wraps, at("2026-12-17T04:00:00Z"), KYIV)).toBe(false); // 06:00

  const night = evaluateAccountReserve(reserve("ceiling", 85, day), reading("main", 88), NOW, evaluation());
  expect(night).toMatchObject({ active: true, blocks: true, until: Math.floor(at("2026-12-17T06:00:00Z") / 1_000) });
  const morning = at("2026-12-17T06:00:00Z");
  const daytime = evaluateAccountReserve(reserve("ceiling", 85, day), reading("main", 88, { now: morning }), morning, evaluation());
  expect(daytime).toMatchObject({ active: false, blocks: false });
  const evening = at("2026-12-17T21:00:00Z");
  expect(evaluateAccountReserve(reserve("ceiling", 85, day), reading("main", 88, { now: evening }), evening, evaluation()).blocks).toBe(true);
  expect(nextDaytimeStart(day, evening, KYIV)).toBe(at("2026-12-18T06:00:00Z"));
});

test("the daily pace divides what is left above the floor by the days to the reset, measured at the day's start", () => {
  /* Day start 55 % used, floor 5 %: 40 points over 4 d 23 h 01 min. */
  const days = (RESET * 1_000 - KYIV_MIDNIGHT) / 86_400_000;
  const pace = 40 / days;
  const room = evaluateAccountReserve(reserve("pace", 5), reading("main", 56), NOW, evaluation(55));
  expect(room).toMatchObject({ blocks: false, todaySpend: 1, pacePerDay: Math.round(pace * 10) / 10 });
  const spent = evaluateAccountReserve(reserve("pace", 5), reading("main", 55 + pace + 0.001), NOW, evaluation(55));
  expect(spent).toMatchObject({ blocks: true, until: Math.floor(NEXT_KYIV_MIDNIGHT / 1_000) });
  expect(spent.reason).toContain("daily pace");
  const under = evaluateAccountReserve(reserve("pace", 5), reading("main", 55 + pace - 0.01), NOW, evaluation(55));
  expect(under.blocks).toBe(false);
});

test("pace blocks only once today's spend exceeds it: spend exactly at the pace still admits", () => {
  /* Two whole days to the reset from the local day start: (95 - 55) / 2 = 20 points a day. */
  const reset = Math.floor((KYIV_MIDNIGHT + 2 * 86_400_000) / 1_000);
  const at = evaluateAccountReserve(reserve("pace", 5), reading("main", 75, { resetsAt: reset }), NOW, evaluation(55));
  expect(at).toMatchObject({ blocks: false, pacePerDay: 20, todaySpend: 20 });
  const past = evaluateAccountReserve(reserve("pace", 5), reading("main", 75.01, { resetsAt: reset }), NOW, evaluation(55));
  expect(past).toMatchObject({ blocks: true, until: Math.floor(NEXT_KYIV_MIDNIGHT / 1_000) });
});

test("pace without a recorded day start counts today's spend from the current reading", () => {
  expect(evaluateAccountReserve(reserve("pace", 5), reading("main", 70), NOW, evaluation(null))).toMatchObject({ blocks: false, todaySpend: 0 });
  /* A history value above the current reading (a reset in between) cannot make spend negative. */
  expect(evaluateAccountReserve(reserve("pace", 5), reading("main", 20), NOW, evaluation(60))).toMatchObject({ blocks: false, todaySpend: 0 });
});

test("pace across the reset: a week that began today starts from zero, and a reset due today spends what is left", () => {
  const reset = Math.floor((NOW - 3_600_000) / 1_000) + 7 * 86_400; // the window began an hour ago
  const fresh = evaluateAccountReserve(reserve("pace", 5), reading("main", 3, { resetsAt: reset }), NOW, evaluation(90));
  expect(fresh.blocks).toBe(false);
  expect(fresh.todaySpend).toBe(3);
  expect(fresh.pacePerDay).toBe(Math.round((95 / ((reset * 1_000 - (NOW - 3_600_000)) / 86_400_000)) * 10) / 10);
  const dueSoon = Math.floor(NOW / 1_000) + 3 * 3_600;
  const lastDay = evaluateAccountReserve(reserve("pace", 5), reading("main", 80, { resetsAt: dueSoon }), NOW, evaluation(70));
  expect(lastDay).toMatchObject({ blocks: false, pacePerDay: 25, todaySpend: 10 });
});

test("pace keeps the floor: at or past 100 minus the floor it refuses until the reset", () => {
  const floor = evaluateAccountReserve(reserve("pace", 5), reading("main", 95), NOW, evaluation(95));
  expect(floor).toMatchObject({ blocks: true, until: RESET });
  expect(floor.reason).toContain("keeps for its reset");
});

test("local day bounds follow the zone across a daylight-saving change", () => {
  /* 2026-03-29: Kyiv moves from UTC+2 to UTC+3 at 03:00, a 23-hour day. */
  const bounds = localDayBounds(Date.parse("2026-03-29T12:00:00Z"), KYIV);
  expect(bounds.start).toBe(Date.parse("2026-03-28T22:00:00Z"));
  expect(bounds.next).toBe(Date.parse("2026-03-29T21:00:00Z"));
  expect(localDayBounds(NOW, KYIV)).toEqual({ start: KYIV_MIDNIGHT, next: NEXT_KYIV_MIDNIGHT });
});

test("the record stores, replaces and clears one account's reserve, and refuses invalid settings", () => {
  expect(accountReserves()).toEqual([]);
  const stamp = () => "2026-12-17T01:00:00.000Z";
  expect(setAccountReserve("codex", "main", { shape: "pace", percent: 5, daytime: null }, stamp)).toEqual({
    engine: "codex", accountId: "main", shape: "pace", percent: 5, daytime: null, updatedAt: stamp(),
  });
  setAccountReserve("codex", "spare", { shape: "ceiling", percent: 85, daytime: { start: 8, end: 23 } }, stamp);
  setAccountReserve("codex", "main", { shape: "ceiling", percent: 95, daytime: null }, stamp);
  expect(accountReserves().map(item => `${item.accountId}:${item.shape}:${item.percent}`).sort()).toEqual(["main:ceiling:95", "spare:ceiling:85"]);
  expect(setAccountReserve("codex", "main", null)).toBeNull();
  expect(accountReserves().map(item => item.accountId)).toEqual(["spare"]);
  for (const bad of [
    () => setAccountReserve("copilot", "main", null),
    () => setAccountReserve("codex", " ", null),
    () => setAccountReserve("codex", "main", { shape: "ceiling", percent: 100, daytime: null }),
    () => setAccountReserve("codex", "main", { shape: "ceiling", percent: 0, daytime: null }),
    () => setAccountReserve("codex", "main", { shape: "pace", percent: 5.5, daytime: null }),
    () => setAccountReserve("codex", "main", { shape: "ceiling", percent: 85, daytime: { start: 8, end: 8 } }),
    () => setAccountReserve("codex", "main", { shape: "ceiling", percent: 85, daytime: { start: 8, end: 24 } }),
  ]) expect(bad).toThrow(InvalidReserveError);
  expect(accountReserves().map(item => item.accountId)).toEqual(["spare"]);
});

test("a damaged record keeps its valid entries and never throws at selection", () => {
  const file = path.join(process.env.LLV_STATE_DIR!, "account-reserves.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ not json");
  expect(accountReserves()).toEqual([]);
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, reserves: [
    { engine: "codex", accountId: "main", shape: "ceiling", percent: 85, daytime: null, updatedAt: "2026-12-17T00:00:00.000Z" },
    { engine: "codex", accountId: "bad", shape: "ceiling", percent: 120, daytime: null, updatedAt: "2026-12-17T00:00:00.000Z" },
  ] }));
  expect(accountReserves().map(item => item.accountId)).toEqual(["main"]);
});

test("installed statuses read the day start from the limits history", () => {
  /* Samples at 23:30 and 01:00 Kyiv: the one before midnight is the day start. */
  const limits = (used: number) => ({ session: null, weekly: { usedPercent: used, resetsAt: RESET }, plan: "pro", capturedAt: null });
  recordLimitSample("codex", "main", limits(50), "live", KYIV_MIDNIGHT - 30 * 60_000);
  recordLimitSample("codex", "main", limits(52), "live", KYIV_MIDNIGHT + 60 * 60_000);
  expect(recordedDayStartUsed("codex", "main", RESET, KYIV_MIDNIGHT)).toBe(50);
  /* No sample before the day start: the first one after it stands in. */
  expect(recordedDayStartUsed("codex", "main", RESET, KYIV_MIDNIGHT - 3 * 3_600_000)).toBe(50);
  expect(recordedDayStartUsed("codex", "other", RESET, KYIV_MIDNIGHT)).toBeNull();
  const statuses = accountReserveStatuses("codex", ["main", "spare"], [reading("main", 60)], NOW, null, [reserve("pace", 5)]);
  expect([...statuses.keys()]).toEqual(["main"]);
  /* 10 points spent since the day start, past a pace of about 9.1 a day. */
  expect(statuses.get("main")).toMatchObject({ todaySpend: 10, blocks: true });
  expect(accountReserveStatuses("copilot", ["main"], [], NOW, null, [reserve("pace", 5)]).size).toBe(0);
});

test("the operator's three settings hold on either engine: a night ceiling, a pace floor and an always-on ceiling", () => {
  const DAY = Date.parse("2026-12-17T10:00:00.000Z"); // 12:00 in Kyiv
  const NEXT_DAYTIME = Date.parse("2026-12-17T06:00:00.000Z"); // 08:00 in Kyiv
  const at = (accountId: string, used: number, engine: "claude" | "codex", now = NOW) => reading(accountId, used, { engine, now });
  const forEngine = (engine: "claude" | "codex", value: AccountReserve): AccountReserve => ({ ...value, engine });
  for (const engine of ["claude", "codex"] as const) {
    // An 85 % weekly ceiling at night only: blocks at 02:05, lifts at 08:00, spends freely by day.
    const night = forEngine(engine, reserve("ceiling", 85, { start: 8, end: 23 }, "night"));
    const blocked = evaluateAccountReserve(night, at("night", 86, engine), NOW, evaluation());
    expect(blocked).toMatchObject({ engine, active: true, blocks: true, until: Math.floor(NEXT_DAYTIME / 1_000) });
    expect(blocked.reason).toContain(`${engine} account night`);
    expect(evaluateAccountReserve(night, at("night", 86, engine, DAY), DAY, evaluation())).toMatchObject({ active: false, blocks: false });

    // Reach the reset with at least 5 % left: a daily pace, and a hard stop at 95 %.
    const paced = forEngine(engine, reserve("pace", 5, null, "paced"));
    expect(evaluateAccountReserve(paced, at("paced", 96, engine), NOW, evaluation(96))).toMatchObject({ blocks: true, until: RESET });
    expect(evaluateAccountReserve(paced, at("paced", 40, engine), NOW, evaluation(40))).toMatchObject({ blocks: false, todaySpend: 0 });

    // Never chosen once less than 15 % of the week remains, day or night.
    const always = forEngine(engine, reserve("ceiling", 85, null, "always"));
    expect(evaluateAccountReserve(always, at("always", 85.5, engine), NOW, evaluation())).toMatchObject({ blocks: true, until: RESET });
    expect(evaluateAccountReserve(always, at("always", 85.5, engine, DAY), DAY, evaluation())).toMatchObject({ active: true, blocks: true });
    expect(evaluateAccountReserve(always, at("always", 84, engine, DAY), DAY, evaluation())).toMatchObject({ blocks: false });
  }
});

test("a Claude reserve is stored beside a Codex reserve on the same account id and evaluated on its own engine", () => {
  setAccountReserve("codex", "shared", { shape: "ceiling", percent: 85, daytime: null });
  setAccountReserve("claude", "shared", { shape: "ceiling", percent: 85, daytime: null });
  expect(accountReserves().map(item => item.engine).sort()).toEqual(["claude", "codex"]);
  const claude = accountReserveStatuses("claude", ["shared"], [reading("shared", 90, { engine: "claude" })], NOW);
  const codex = accountReserveStatuses("codex", ["shared"], [reading("shared", 50)], NOW);
  expect(claude.get("shared")).toMatchObject({ engine: "claude", blocks: true });
  expect(codex.get("shared")).toMatchObject({ engine: "codex", blocks: false });
});
