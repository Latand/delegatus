import { expect, test } from "bun:test";

import type { DurableQuotaObservation } from "./migration/contracts";
import { accountQuotaVerdict, seatQuotaTriggerUsedPercent, seatQuotaUsedPercent, selectHeadlessAccount } from "./headlessSelection";

const NOW = Date.parse("2026-07-12T10:00:00.000Z");

function observation(accountId: string, usedPercent: number, resetsAt: number | null = null): DurableQuotaObservation {
  return {
    engine: "codex",
    accountId,
    authenticated: true,
    authCheckedAt: new Date(NOW - 1_000).toISOString(),
    limits: {
      session: { usedPercent, resetsAt },
      weekly: null,
      plan: "pro",
      capturedAt: Math.floor((NOW - 1_000) / 1_000),
    },
    provenance: { source: "live", reason: null, staleSince: null },
    observedAt: new Date(NOW - 1_000).toISOString(),
    bootId: ["boot", "selection", "1371"].join("-"),
  };
}

const accounts = [
  { id: "default", authPresent: true },
  { id: "spare", authPresent: true },
];

const RESET = Math.floor(NOW / 1_000) + 86_400;

test.each(["session", "weekly"] as const)("a fresh %s crossing triggers despite its stale companion window", freshWindow => {
  const sample = observation("incumbent", 10, RESET);
  sample.limits!.weekly = { usedPercent: 20, resetsAt: RESET + 86_400, observedAt: Math.floor((NOW - 6 * 60_000) / 1_000), source: "live" };
  sample.limits!.session!.observedAt = Math.floor((NOW - 6 * 60_000) / 1_000);
  if (freshWindow === "session") {
    sample.limits!.session!.usedPercent = 95;
    sample.limits!.session!.observedAt = Math.floor((NOW - 1_000) / 1_000);
  } else {
    sample.limits!.weekly.usedPercent = 95;
    sample.limits!.weekly.observedAt = Math.floor((NOW - 1_000) / 1_000);
  }
  expect(seatQuotaUsedPercent(sample, NOW)).toBeNull();
  expect(seatQuotaTriggerUsedPercent(sample, NOW)).toBe(95);
});

for (const engine of ["codex", "claude"] as const) {
  for (const spare of [true, false]) test(engine + " uses the chosen account before inspecting capacity, spare " + spare, () => {
    const pool = spare ? accounts : accounts.slice(0, 1);
    const samples = [observation("default", 100, RESET), observation("spare", 10, RESET - 1000)].map(row => ({ ...row, engine }));
    for (const route of ["default", null]) {
      expect(selectHeadlessAccount(pool, samples, route, [], NOW)).toEqual({ kind: "exhausted", resetsAt: RESET });
      expect(selectHeadlessAccount(pool, [observation("default", 50, RESET), ...samples.slice(1)], route, [], NOW))
        .toEqual({ kind: "available", accountId: "default" });
    }
    expect(selectHeadlessAccount(pool, samples, "default", ["default"], NOW)).toEqual({ kind: "unavailable" });
    if (spare) expect(selectHeadlessAccount(pool, samples, "spare", [], NOW)).toEqual({ kind: "available", accountId: "spare" });
  });
}

test("a fresh transcript-reconciled usage limit removes that account from automatic admission (#1371)", () => {
  const limited = observation("default", 100, Math.floor(NOW / 1_000) + 900);
  limited.provenance = { source: "transcript", reason: "transcript-reconciled", staleSince: null };
  expect(selectHeadlessAccount(accounts, [limited, observation("spare", 25)], "default", [], NOW)).toEqual({
    kind: "exhausted", resetsAt: Math.floor(NOW / 1_000) + 900,
  });
});

function copilotSnapshot(accountId: string, usedPercent: number, resetsAt: number | null, observedAt = NOW - 10 * 60_000): DurableQuotaObservation {
  return {
    engine: "copilot",
    accountId,
    authenticated: true,
    authCheckedAt: new Date(NOW - 1_000).toISOString(),
    observedAt: new Date(observedAt).toISOString(),
    bootId: "copilot-monthly-test",
    limits: {
      session: null,
      weekly: { usedPercent, resetsAt, windowMinutes: 43_200, observedAt: Math.floor(observedAt / 1_000) },
      tiers: [],
      plan: null,
      capturedAt: Math.floor(observedAt / 1_000),
    },
    provenance: { source: "transcript", reason: null, staleSince: null },
  };
}

test("a stale exhausted Copilot monthly window blocks that account until reset", () => {
  const reset = Math.floor(NOW / 1_000) + 86_400;
  expect(selectHeadlessAccount(accounts, [copilotSnapshot("default", 100, reset), observation("spare", 10)], "default", [], NOW)).toEqual({
    kind: "exhausted", resetsAt: reset,
  });
});

test("stale partial or reset-expired Copilot snapshots are unknown", () => {
  const freshExhausted = observation("spare", 100, Math.floor(NOW / 1_000) + 86_400);
  expect(selectHeadlessAccount(accounts, [copilotSnapshot("default", 10, Math.floor(NOW / 1_000) + 86_400), freshExhausted], "default", [], NOW)).toEqual({
    kind: "available",
    accountId: "default",
  });
  expect(selectHeadlessAccount(accounts, [copilotSnapshot("default", 100, Math.floor(NOW / 1_000) - 1), freshExhausted], "default", [], NOW)).toEqual({
    kind: "available",
    accountId: "default",
  });
});

test("stale signed-out observations remain unknown for every engine; fresh sign-out is unavailable", () => {
  const staleSignedOut = (engine: DurableQuotaObservation["engine"]): DurableQuotaObservation => ({
    ...observation("default", 50),
    engine,
    authenticated: false,
    authCheckedAt: new Date(NOW - 60 * 60_000).toISOString(),
    observedAt: new Date(NOW - 60 * 60_000).toISOString(),
    provenance: { source: "cache", reason: null, staleSince: null },
  });
  const singleAccount = [{ id: "default", authPresent: true }];
  for (const engine of ["claude", "codex", "copilot"] as const) {
    expect(selectHeadlessAccount(singleAccount, [staleSignedOut(engine)], "default", [], NOW)).toEqual({
      kind: "available",
      accountId: "default",
    });
  }
  const freshSignedOut = { ...staleSignedOut("copilot"), authCheckedAt: new Date(NOW - 1_000).toISOString(), observedAt: new Date(NOW - 1_000).toISOString(), provenance: { source: "live" as const, reason: null, staleSince: null } };
  expect(selectHeadlessAccount(singleAccount, [freshSignedOut], "default", [], NOW)).toEqual({ kind: "unavailable" });
});

test("headless selection reports the selected account reset when every account is exhausted", () => {
  const firstReset = Math.floor(NOW / 1_000) + 900;
  const secondReset = Math.floor(NOW / 1_000) + 1_800;
  expect(selectHeadlessAccount(accounts, [observation("default", 100, secondReset), observation("spare", 100, firstReset)], null, [], NOW)).toEqual({
    kind: "exhausted",
    resetsAt: secondReset,
  });
});

test("headless selection keeps reset unknown when any exhausted governing window lacks a reset", () => {
  const reset = Math.floor(NOW / 1_000) + 900;
  const mixedReset = observation("default", 100, reset);
  mixedReset.limits!.weekly = { usedPercent: 100, resetsAt: null };
  expect(selectHeadlessAccount([accounts[0]!], [mixedReset], "default", [], NOW)).toEqual({
    kind: "exhausted",
    resetsAt: null,
  });
});

test("headless selection keeps reset unknown when exhausted evidence names an expired reset", () => {
  const expiredReset = Math.floor(NOW / 1_000) - 1;
  expect(selectHeadlessAccount([accounts[0]!], [observation("default", 100, expiredReset)], "default", [], NOW)).toEqual({
    kind: "exhausted",
    resetsAt: null,
  });
});

test("the hold verdict keeps an expired reset that selection reports as unknown, and the reading it rests on (#3158)", () => {
  const expiredReset = Math.floor(NOW / 1_000) - 1;
  const observations = [observation("default", 100, expiredReset)];
  expect(accountQuotaVerdict(observations, "default", NOW)).toEqual({
    capacity: "exhausted", resetsAt: expiredReset, observedAt: new Date(NOW - 1_000).toISOString() });
  expect(accountQuotaVerdict([observation("default", 100)], "default", NOW)).toMatchObject({ capacity: "exhausted", resetsAt: null });
});

test("headless selection distinguishes missing authentication from exhausted quota", () => {
  expect(selectHeadlessAccount([{ id: "default", authPresent: false }], [], "default", [], NOW)).toEqual({ kind: "unavailable" });
});

test("headless selection excludes fresh live signed-out evidence even when credentials remain on disk", () => {
  const signedOut = { ...observation("default", 20), authenticated: false };
  expect(selectHeadlessAccount(accounts, [signedOut], "default", [], NOW)).toEqual({
    kind: "unavailable",
  });
});

test("headless selection treats a fresh reached-limit reading as exhausted while its windows still have room", () => {
  const reached = { ...observation("default", 10), limitReached: true };
  expect(selectHeadlessAccount(accounts, [reached], "default", [], NOW)).toEqual({ kind: "exhausted", resetsAt: null });
  expect(selectHeadlessAccount([accounts[0]!], [reached], "default", [], NOW)).toEqual({ kind: "exhausted", resetsAt: null });
  // A later reading that says it is no longer reached, or a mark past the freshness horizon, restores it.
  expect(selectHeadlessAccount([accounts[0]!], [{ ...reached, limitReached: false }], "default", [], NOW)).toEqual({ kind: "available", accountId: "default" });
  expect(selectHeadlessAccount([accounts[0]!], [reached], "default", [], NOW + 5 * 60_000)).toEqual({ kind: "available", accountId: "default" });
  // Only the provider's live word counts; a carried reading does not refuse on it.
  expect(selectHeadlessAccount([accounts[0]!], [{ ...reached, provenance: { source: "cache", reason: "quota-probe-failed", staleSince: null } }], "default", [], NOW)).toEqual({ kind: "available", accountId: "default" });
});

test("headless selection honours a fresh reached-limit reading that carries no percentage window", () => {
  const bare = { ...observation("default", 0), limitReached: true, limits: { session: null, weekly: null, plan: "pro", capturedAt: Math.floor((NOW - 1_000) / 1_000) } };
  expect(selectHeadlessAccount(accounts, [bare], "default", [], NOW)).toEqual({ kind: "exhausted", resetsAt: null });
  expect(selectHeadlessAccount([accounts[0]!], [bare], "default", [], NOW)).toEqual({ kind: "exhausted", resetsAt: null });
  // A probe that read the marker but no limits at all says the same.
  expect(selectHeadlessAccount([accounts[0]!], [{ ...bare, limits: null }], "default", [], NOW)).toEqual({ kind: "exhausted", resetsAt: null });
  // A confirmed clear marker, the freshness horizon, or a carried reading leaves the account unknown and eligible.
  expect(selectHeadlessAccount([accounts[0]!], [{ ...bare, limitReached: false }], "default", [], NOW)).toEqual({ kind: "available", accountId: "default" });
  expect(selectHeadlessAccount([accounts[0]!], [bare], "default", [], NOW + 5 * 60_000)).toEqual({ kind: "available", accountId: "default" });
  expect(selectHeadlessAccount([accounts[0]!], [{ ...bare, provenance: { source: "cache", reason: "quota-probe-failed", staleSince: null } }], "default", [], NOW)).toEqual({ kind: "available", accountId: "default" });
});
