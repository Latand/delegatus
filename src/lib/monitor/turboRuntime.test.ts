import { afterEach, expect, test } from "bun:test";
import { turboAccountVerdict } from "./turbo";
import { reconcileCodexQuota } from "@/lib/accounts/migration/quotaController";
import { failedQuotaReading } from "@/lib/accounts/migration/quotaPolicy";
import { kickTurbo, turboReading } from "./turboRuntime";

const previousOwner = process.env.LLV_STATE_OWNER;
afterEach(() => {
  if (previousOwner === undefined) delete process.env.LLV_STATE_OWNER;
  else process.env.LLV_STATE_OWNER = previousOwner;
});

test("MCP-owned process without PORT cannot run the Viewer Turbo host sweep", async () => {
  process.env.LLV_STATE_OWNER = "mcp";
  delete process.env.PORT;
  await expect(kickTurbo("turbo-owner-fixture")).resolves.toBeUndefined();
});

test("the answer names the conversations of reasoned switch rows only when the registry knows them", async () => {
  process.env.LLV_STATE_OWNER = "tool";
  const { turboAnswer } = await import("./turboRuntime");
  const at = new Date().toISOString();
  const episode = { enabled: true, startedAt: at, until: new Date(Date.now() + 3_600_000).toISOString(), endedAt: null, endReason: null, updatedAt: at,
    setBy: { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null }, why: null, plan: [],
    credits: { approved: false, accounts: [], approvedAt: null, withdrawnAt: null, withdrawnBy: null, withdrawnWhy: null },
    switches: [{ conversationId: "conversation_unregistered", accountId: "acct-a", model: "gpt-6.1-sol", from: null, to: "ultrafast" as const, state: "failed" as const, reason: "refused", at }] };
  const answer = await turboAnswer("turbo-titles-fixture", { turbo: episode }, Date.now());
  expect(answer.titles).toEqual({});
});

test("an expired zero balance cannot waive the Turbo margin on a newer window", () => {
  const start = Date.UTC(2026, 9, 1);
  const minute = 60_000;
  const sample = (at: number, usedPercent: number, balance?: number) => ({
    engine: "codex" as const, accountId: "fixture", authenticated: true, observedAt: at,
    provenance: { source: "live" as const, reason: null, staleSince: null, pollMinutes: 3 as const },
    limits: { session: null, weekly: { usedPercent, resetsAt: null }, plan: null, capturedAt: at / 1000,
      credits: balance === undefined ? undefined : { hasCredits: false, balance: "0", unlimited: false, observedAt: balance / 1000 } },
  });
  const first = reconcileCodexQuota(sample(start, 97, start), undefined, "fixture");
  const next = reconcileCodexQuota(sample(start + 3 * minute, 98), first, "fixture");
  const missed = failedQuotaReading(next, start + 6 * minute, "quota-probe-timeout");
  const now = start + 8 * minute + 1000;
  expect(missed.limits?.credits?.observedAt).toBe(start / 1000);
  expect(turboReading(missed, now)?.stale).toBe(false);
  expect(turboAccountVerdict(null, "fixture", turboReading(missed, now), now).verdict).toBe("hold");
  const recovered = reconcileCodexQuota(sample(now, 98, now), missed, "fixture");
  expect(turboAccountVerdict(null, "fixture", turboReading(recovered, now), now).verdict).toBe("raise");
});
