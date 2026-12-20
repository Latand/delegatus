import { describe, expect, test } from "bun:test";

import { effectiveRemaining } from "./quotaPolicy";
import type { MigrationEngine } from "./contracts";

const now = Date.parse("2026-07-10T12:00:00.000Z");
const observation = (accountId: string, session: number, weekly: number, source: "live" | "cache" = "live") => ({ engine: "codex" as MigrationEngine, accountId, authenticated: true, limits: { session: { usedPercent: session, resetsAt: null }, weekly: { usedPercent: weekly, resetsAt: null }, plan: null, capturedAt: Math.floor(now / 1000) }, provenance: { source, reason: null, staleSince: null }, observedAt: now });

describe("remaining quota", () => {
  test("uses the minimum remaining window", () => {
    expect(effectiveRemaining(observation("a", 20, 90), now)).toEqual({ percent: 10, window: "weekly" });
  });

  test("a provider that says the limit is reached leaves no headroom while the windows still show room", () => {
    const reached = { ...observation("b", 10, 10), limitReached: true };
    expect(effectiveRemaining(reached, now)).toEqual({ percent: 0, window: "session" });
  });

  test("a reached marker with no percentage window still leaves no headroom, and a clear one with none stays unknown", () => {
    const bare = { ...observation("b", 0, 0), limitReached: true, limits: { session: null, weekly: null, plan: null, capturedAt: Math.floor(now / 1000) } };
    expect(effectiveRemaining(bare, now)).toEqual({ percent: 0, window: "session" });
    expect(effectiveRemaining({ ...bare, limits: null }, now)).toEqual({ percent: 0, window: "session" });
    expect(effectiveRemaining({ ...bare, limitReached: false }, now)).toBeNull();
    expect(effectiveRemaining({ ...bare, provenance: { source: "cache" as const, reason: null, staleSince: null } }, now)).toBeNull();
  });

  test("rejects invalid percentages and timestamps before an automatic decision", () => {
    const invalidPercent = observation("a", 101, 10);
    const invalidTime = { ...observation("a", 80, 10), observedAt: Number.NaN };
    const invalidReset = { ...observation("a", 80, 10), limits: { ...observation("a", 80, 10).limits, session: { usedPercent: 80, resetsAt: -1 } } };
    expect(effectiveRemaining(invalidPercent, now)).toBeNull();
    expect(effectiveRemaining(invalidTime, now)).toBeNull();
    expect(effectiveRemaining(invalidReset, now)).toBeNull();
  });
});

describe("per-model tier gating (#1358, #1796, #1431)", () => {
  /* Invented readings. `tiers` is what the provider meters per model tier; the
     account below reports Fable and Opus and nothing for Sonnet or Haiku. */
  const claude = (session: number, weekly: number, tiers: { tier: string; usedPercent: number }[]) => ({
    engine: "claude" as MigrationEngine,
    accountId: "a",
    authenticated: true,
    limits: {
      session: { usedPercent: session, resetsAt: null },
      weekly: { usedPercent: weekly, resetsAt: null },
      tiers: tiers.map((entry) => ({ usedPercent: entry.usedPercent, resetsAt: null, windowMinutes: 10_080, tier: entry.tier })),
      plan: "max",
      capturedAt: Math.floor(now / 1000),
    },
    provenance: { source: "live" as const, reason: null, staleSince: null },
    observedAt: now,
  });
  const metered = claude(20, 40, [{ tier: "fable", usedPercent: 95 }, { tier: "opus", usedPercent: 90 }]);

  test("each model answers to its own tier window, and an unstated model to the launch default's", () => {
    expect(effectiveRemaining(metered, now, { model: "fable" })).toEqual({ percent: 5, window: "tier:fable" });
    expect(effectiveRemaining(metered, now, { model: "claude-fable-5-1" })).toEqual({ percent: 5, window: "tier:fable" });
    expect(effectiveRemaining(metered, now, { model: "claude-opus-5" })).toEqual({ percent: 10, window: "tier:opus" });
    // No model stated resolves to the launch default, which is Opus.
    expect(effectiveRemaining(metered, now)).toEqual({ percent: 10, window: "tier:opus" });
  });

  test("a model the provider meters no bucket for is gated by the general windows only (#1431)", () => {
    expect(effectiveRemaining(metered, now, { model: "sonnet" })).toEqual({ percent: 60, window: "weekly" });
    expect(effectiveRemaining(metered, now, { model: "claude-haiku-4-5-20251001" })).toEqual({ percent: 60, window: "weekly" });
  });

  test("a comfortable tier window never lifts the minimum, and no buckets at all changes nothing", () => {
    expect(effectiveRemaining(claude(20, 40, [{ tier: "opus", usedPercent: 5 }]), now)).toEqual({ percent: 60, window: "weekly" });
    expect(effectiveRemaining(claude(20, 40, []), now)).toEqual({ percent: 60, window: "weekly" });
  });

  test("codex observations ignore any tier windows", () => {
    const codex = { ...metered, engine: "codex" as MigrationEngine };
    expect(effectiveRemaining(codex, now)).toEqual({ percent: 60, window: "weekly" });
  });
});
