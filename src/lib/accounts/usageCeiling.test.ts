import { expect, test } from "bun:test";

import type { DurableQuotaObservation } from "./migration/contracts";
import type { AccountProjectBinding } from "./projectBindings";
import { ceilingBreach, DEFAULT_USAGE_CEILING, effectiveCeiling, validUsageCeiling } from "./usageCeiling";

const NOW = Date.parse("2026-12-08T10:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW / 1_000);
const FUTURE = NOW_SECONDS + 86_400;
const PROJECT = "project-atlas";

interface Reading {
  engine?: "claude" | "codex";
  weekly?: number | null;
  session?: number | null;
  tier?: number | null;
  resetsAt?: number | null;
  ageMs?: number;
  authenticated?: boolean;
  source?: "live" | "cache";
}

function observation(accountId: string, reading: Reading): DurableQuotaObservation {
  const observedAt = new Date(NOW - (reading.ageMs ?? 1_000)).toISOString();
  const resetsAt = reading.resetsAt === undefined ? FUTURE : reading.resetsAt;
  return {
    engine: reading.engine ?? "claude",
    accountId,
    authenticated: reading.authenticated ?? true,
    authCheckedAt: observedAt,
    limits: {
      session: reading.session === undefined || reading.session === null ? null : { usedPercent: reading.session, resetsAt },
      weekly: reading.weekly === undefined || reading.weekly === null ? null : { usedPercent: reading.weekly, resetsAt },
      ...(reading.tier === undefined || reading.tier === null ? {} : { tiers: [{ usedPercent: reading.tier, resetsAt, tier: "fable", label: "Fable" }] }),
      plan: "max",
      capturedAt: Math.floor((NOW - (reading.ageMs ?? 1_000)) / 1_000),
    },
    provenance: { source: reading.source ?? "live", reason: null, staleSince: null },
    observedAt,
    bootId: "boot-ceiling",
  };
}

function row(accountId: string, ceiling?: number, project = PROJECT): AccountProjectBinding {
  return { engine: "claude", accountId, project, createdAt: new Date(NOW).toISOString(), ...(ceiling === undefined ? {} : { ceiling }) };
}

test("an account with no ceiling answers to the 95 percent default, in a project, in an unbound one and with no project", () => {
  expect(DEFAULT_USAGE_CEILING).toBe(95);
  expect(effectiveCeiling([row("a"), row("b", 80)], PROJECT, "claude", "a")).toBe(95);
  expect(effectiveCeiling([], PROJECT, "claude", "a")).toBe(95);
  expect(effectiveCeiling([row("b", 80)], null, "claude", "b")).toBe(95);
  expect(effectiveCeiling([row("b", 80)], "  ", "claude", "b")).toBe(95);
  expect(effectiveCeiling([row("b", 80)], PROJECT, "copilot", "b")).toBe(95);
});

test("a stored ceiling belongs to its project, engine and account only", () => {
  const rows = [row("a", 80), row("a", 50, "project-beacon"), { ...row("a", 60), engine: "codex" as const }];
  expect(effectiveCeiling(rows, PROJECT, "claude", "a")).toBe(80);
  expect(effectiveCeiling(rows, "project-beacon", "claude", "a")).toBe(50);
  expect(effectiveCeiling(rows, PROJECT, "codex", "a")).toBe(60);
  expect(effectiveCeiling(rows, PROJECT, "claude", "b")).toBe(95);
  expect(effectiveCeiling([row("a", 100)], PROJECT, "claude", "a")).toBe(100);
});

test("only integers from 1 to 100 are ceilings", () => {
  for (const value of [1, 50, 95, 100]) expect(validUsageCeiling(value)).toBe(true);
  for (const value of [0, 101, -1, 1.5, "95", null, undefined, Number.NaN]) expect(validUsageCeiling(value)).toBe(false);
});

test("a fresh reading at the ceiling is over it and one below is not", () => {
  expect(ceilingBreach(observation("a", { weekly: 95 }), 95, NOW)).toEqual({ window: "weekly", usedPercent: 95, ceiling: 95, resetsAt: FUTURE });
  expect(ceilingBreach(observation("a", { weekly: 94 }), 95, NOW)).toBeNull();
  expect(ceilingBreach(observation("a", { weekly: 50 }), 50, NOW)?.usedPercent).toBe(50);
});

test("100 is no ceiling: it never blocks below exhaustion", () => {
  expect(ceilingBreach(observation("a", { weekly: 99 }), 100, NOW)).toBeNull();
  expect(ceilingBreach(observation("a", { weekly: 100 }), 100, NOW)).toBeNull();
});

test("the 5-hour session has no ceiling", () => {
  expect(ceilingBreach(observation("a", { session: 99, weekly: 10 }), 50, NOW)).toBeNull();
  expect(ceilingBreach(observation("a", { session: 100 }), 95, NOW)).toBeNull();
});

test("a stale reading at the ceiling stays over it until its reset, however old", () => {
  const old = 3 * 24 * 3_600_000;
  expect(ceilingBreach(observation("a", { weekly: 96, ageMs: old }), 95, NOW)).toMatchObject({ window: "weekly", resetsAt: FUTURE });
  expect(ceilingBreach(observation("a", { weekly: 96, ageMs: old, source: "cache" }), 95, NOW)).not.toBeNull();
  // Not over: the reset arrived, and the old reading proves nothing about the new window.
  expect(ceilingBreach(observation("a", { weekly: 96, ageMs: old, resetsAt: NOW_SECONDS - 60 }), 95, NOW)).toBeNull();
  expect(ceilingBreach(observation("a", { weekly: 96, ageMs: old, resetsAt: NOW_SECONDS }), 95, NOW)).toBeNull();
  expect(ceilingBreach(observation("a", { weekly: 96, ageMs: old, resetsAt: null }), 95, NOW)).toBeNull();
});

test("a reading with no reset or a passed one counts only while fresh and live, at 4:59 and 5:01", () => {
  for (const resetsAt of [null, NOW_SECONDS - 1]) {
    expect(ceilingBreach(observation("a", { weekly: 97, resetsAt, ageMs: 4 * 60_000 + 59_000 }), 95, NOW)).toMatchObject({ resetsAt: resetsAt === null ? null : NOW_SECONDS - 1 });
    expect(ceilingBreach(observation("a", { weekly: 97, resetsAt, ageMs: 5 * 60_000 + 1_000 }), 95, NOW)).toBeNull();
    expect(ceilingBreach(observation("a", { weekly: 97, resetsAt, ageMs: 1_000, source: "cache" }), 95, NOW)).toBeNull();
  }
});

test("a signed-out or missing reading claims nothing", () => {
  expect(ceilingBreach(undefined, 95, NOW)).toBeNull();
  expect(ceilingBreach(observation("a", { weekly: 99, authenticated: false }), 95, NOW)).toBeNull();
});

test("a model tier week counts only for the model it belongs to", () => {
  const sample = observation("a", { weekly: 10, tier: 97 });
  expect(ceilingBreach(sample, 95, NOW, "fable")).toMatchObject({ window: "tier:fable", usedPercent: 97 });
  expect(ceilingBreach(sample, 95, NOW, "haiku")).toBeNull();
  expect(ceilingBreach(observation("a", { weekly: 96, tier: 20 }), 95, NOW, "fable")).toMatchObject({ window: "weekly" });
});

test("Codex weekly windows are governed the same way", () => {
  expect(ceilingBreach(observation("a", { engine: "codex", weekly: 96 }), 95, NOW)).toMatchObject({ window: "weekly" });
  expect(ceilingBreach(observation("a", { engine: "codex", weekly: 96, ageMs: 3_600_000 }), 95, NOW)).not.toBeNull();
});
