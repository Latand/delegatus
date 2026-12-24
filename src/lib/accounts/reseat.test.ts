import { expect, test } from "bun:test";

import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";

import { chooseProjectReseatTarget, chooseReseatTarget } from "./reseat";
import type { ReserveStatus } from "./accountReserve";

const NOW = Date.parse("2026-07-10T18:00:00.000Z");

function observation(accountId: string, usedPercent: number, over: Partial<DurableQuotaObservation> = {}): DurableQuotaObservation {
  return {
    engine: "codex",
    accountId,
    authenticated: true,
    authCheckedAt: "2026-07-10T17:59:00.000Z",
    limits: { session: { usedPercent, resetsAt: null }, weekly: null, plan: null, capturedAt: null },
    provenance: { source: "live", reason: null, staleSince: null },
    observedAt: "2026-07-10T17:59:00.000Z",
    bootId: "boot",
    ...over,
  };
}

const ACCOUNTS = [
  { id: "limited", label: "Main" },
  { id: "backup", label: "Backup" },
  { id: "spare", label: "Spare" },
];

test("reseat can select only the opted-in credited account at its limit", () => {
  const credited = { ...observation("backup", 100), limits: { ...observation("backup", 100).limits!,
    credits: { hasCredits: true, balance: "12", unlimited: false } } };
  expect(chooseReseatTarget("limited", [credited], ACCOUNTS, NOW)).toBeNull();
  const approved = ACCOUNTS.map(account => ({ ...account, spendCredits: account.id === "backup" }));
  expect(chooseReseatTarget("limited", [credited], approved, NOW)?.accountId).toBe("backup");
  expect(chooseReseatTarget("limited", [{ ...credited, accountId: "spare" }], approved, NOW)).toBeNull();
  expect(chooseReseatTarget("limited", [{ ...credited, limits: { ...credited.limits, credits: { hasCredits: false, balance: "0", unlimited: false } } }], approved, NOW)).toBeNull();
});

test("the healthiest known account wins and the exhausted source is excluded", () => {
  const target = chooseReseatTarget("limited", [
    observation("limited", 100),
    observation("backup", 40),
    observation("spare", 10),
  ], ACCOUNTS, NOW);

  expect(target).toEqual({ accountId: "spare", label: "Spare", remainingPercent: 90, window: "session" });
});

test("stale, unauthenticated, thresholded, or unknown accounts never qualify", () => {
  expect(chooseReseatTarget("limited", [
    observation("backup", 40, { observedAt: "2026-07-10T17:00:00.000Z" }),
  ], ACCOUNTS, NOW)).toBeNull();
  expect(chooseReseatTarget("limited", [
    observation("backup", 40, { authenticated: false }),
  ], ACCOUNTS, NOW)).toBeNull();
  expect(chooseReseatTarget("limited", [
    observation("backup", 80),
  ], ACCOUNTS, NOW)).toBeNull();
  expect(chooseReseatTarget("limited", [
    observation("removed-account", 10),
  ], ACCOUNTS, NOW)).toBeNull();
});

test("a reseat never moves work onto an account past the operator's reserve, and the refusal names it", () => {
  const observations = [observation("limited", 100), observation("backup", 40), observation("spare", 10)];
  const status = (accountId: string): ReserveStatus => ({
    engine: "codex", accountId, shape: "ceiling", percent: 85, daytime: null, active: true, usedPercent: 88, resetsAt: null,
    pacePerDay: null, todaySpend: null, blocks: true, until: null,
    reason: `codex account ${accountId} is at 88% of its weekly window, past the operator's reserve that stops new work at 85%`,
  });
  const held = (...ids: string[]) => new Map(ids.map(id => [id, status(id)] as const));
  expect(chooseProjectReseatTarget("limited", observations, ACCOUNTS, null, NOW, null, [], held())).toMatchObject({ kind: "target", target: { accountId: "spare" } });
  expect(chooseProjectReseatTarget("limited", observations, ACCOUNTS, null, NOW, null, [], held("spare"))).toMatchObject({ kind: "target", target: { accountId: "backup" } });
  const fenced = chooseProjectReseatTarget("limited", observations, ACCOUNTS, ["limited", "backup", "spare"], NOW, null, [], held("spare", "backup"));
  expect(fenced).toMatchObject({ kind: "fenced", reserve: { accountIds: ["backup", "spare"] } });
  /* An unbound project with every successor held back reports the reserve instead of "none". */
  expect(chooseProjectReseatTarget("limited", observations, ACCOUNTS, null, NOW, null, [], held("spare", "backup"))).toMatchObject({ kind: "fenced", reserve: { accountIds: ["backup", "spare"] } });
});
