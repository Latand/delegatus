import * as headlessCli from "@/lib/agent/claudeHeadless";
import { setSubscriptionApiConsent } from "@/lib/accounts/subscriptionApiConsent";
import { afterAll, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-limits-account-test-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
const OLD_HOME = process.env.LLV_CODEX_HOME;
const OLD_CLAUDE_HOME = process.env.LLV_CLAUDE_HOME;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");
setSubscriptionApiConsent(true);
const cliFallback = spyOn(headlessCli, "runHeadlessClaudeOnce").mockResolvedValue({ status: "failed", records: [] });

process.env.LLV_CODEX_HOME = path.join(SANDBOX, "legacy");
process.env.LLV_CLAUDE_HOME = path.join(SANDBOX, "legacy-claude");
fs.mkdirSync(process.env.LLV_CLAUDE_HOME, { recursive: true });
fs.writeFileSync(path.join(process.env.LLV_CLAUDE_HOME, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test-token", subscriptionType: "max" } }), { mode: 0o600 });

const { createManagedCodexAccount, setActiveCodexAccount, listCodexAccounts } = await import("@/lib/accounts/codex");
const {
  cachedLimitsProvenance,
  fetchClaudeLimits,
  mapAppServerRateLimits,
  providerThrottleRetryAt,
  PROVIDER_THROTTLE_GRACE_MS,
  readBurndown,
  readCodexLimits,
  readCodexTranscriptLimits,
  readLimits,
} = await import("./limits");
const { attributeQuotaFixture } = await import("./limitsQuota.fixture");
const { recordLimitSample } = await import("@/lib/limitsHistoryStore");
const { selectHeadlessAccount } = await import("@/lib/accounts/headlessSelection");
const { effectiveRemaining } = await import("@/lib/accounts/migration/quotaPolicy");

afterAll(() => {
  cliFallback.mockRestore();
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  if (OLD_HOME === undefined) delete process.env.LLV_CODEX_HOME;
  else process.env.LLV_CODEX_HOME = OLD_HOME;
  if (OLD_CLAUDE_HOME === undefined) delete process.env.LLV_CLAUDE_HOME;
  else process.env.LLV_CLAUDE_HOME = OLD_CLAUDE_HOME;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

const codexLiveReader = async () => ({
  primary: { usedPercent: 12, resetsAt: 100, windowDurationMins: 300 },
  secondary: null,
  planType: "pro",
});

/** Synthetic transcript writes declare custody explicitly for these parser and
 * reconciliation cases. Hostile/unregistered cases use fs.writeFileSync. */
function writeQuotaFixture(file: string, data: string): void {
  fs.writeFileSync(file, data);
  if (!file.endsWith(".jsonl")) return;
  const account = listCodexAccounts().find(a => file.startsWith(a.sessionsDir + path.sep));
  if (!account) throw new Error("fixture transcript account missing");
  attributeQuotaFixture(file, account.id);
}

function resetLimitsCache(): void {
  delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;
  delete (globalThis as { __llvLimitsInflight?: unknown }).__llvLimitsInflight;
  fs.rmSync(path.join(process.env.LLV_STATE_DIR!, "limits-cache.json"), { force: true });
}

test("paid-credit metadata survives transcript/live reconciliation and windowless balance events", async () => {
  const account = createManagedCodexAccount("account A credits");
  const file = path.join(account.sessionsDir, "2026", "10", "15", "credits.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const now = Date.parse("2026-10-15T00:00:00Z");
  writeQuotaFixture(file, [
    { timestamp: new Date(now - 1000).toISOString(), payload: { rate_limits: {
      primary: { used_percent: 99, window_minutes: 10080, resets_at: now / 1000 + 86400 },
      credits: { has_credits: true, balance: "10", unlimited: false } } } },
    { timestamp: new Date(now).toISOString(), payload: { rate_limits: { credits: { has_credits: true, balance: "12", unlimited: false } } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  expect(readCodexTranscriptLimits(account.sessionsDir, account.id).data?.credits).toEqual({ hasCredits: true, balance: "12", unlimited: false, observedAt: now / 1000 });
  const live = await readCodexLimits({ account, now: () => now, liveReader: async () => ({
    primary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: now / 1000 + 86400 }, secondary: null, planType: "pro",
    credits: { hasCredits: true, balance: "11", unlimited: false },
  }) });
  expect(live.data?.credits).toEqual({ hasCredits: true, balance: "11", unlimited: false, observedAt: now / 1000 });
  const fallback = await readCodexLimits({ account, now: () => now, liveReader: async () => { throw Error("offline"); } });
  expect(fallback.data?.credits).toEqual({ hasCredits: true, balance: "12", unlimited: false, observedAt: now / 1000 });
});

test("account throttle provenance round-trips from disk and expires after retry grace", () => {
  resetLimitsCache();
  const retryAtMs = Date.parse("2026-08-23T09:12:00.000Z");
  const retryAt = new Date(retryAtMs).toISOString();
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    version: 2,
    engines: {
      claude: {
        "account-a": {
          at: retryAtMs - 60_000,
          data: null,
          provenance: { source: "unavailable", reason: "oauth-rate-limited", staleSince: null, retryAt },
          retryAt: retryAtMs,
        },
      },
      codex: {},
    },
  }));
  delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;

  const provenance = cachedLimitsProvenance("claude", "account-a");
  expect(provenance).toEqual({ source: "unavailable", reason: "oauth-rate-limited", staleSince: null, retryAt });
  expect(providerThrottleRetryAt(provenance, retryAtMs + PROVIDER_THROTTLE_GRACE_MS)).toBe(retryAt);
  expect(providerThrottleRetryAt(provenance, retryAtMs + PROVIDER_THROTTLE_GRACE_MS + 1)).toBeNull();
  resetLimitsCache();
});

test("present healthy memory provenance wins over stale throttled disk provenance", () => {
  resetLimitsCache();
  const retryAt = "2026-08-23T09:12:00.000Z";
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    version: 2,
    engines: {
      claude: {},
      codex: {
        "account-a": {
          at: Date.parse(retryAt) - 60_000,
          data: null,
          provenance: { source: "cache", reason: "oauth-rate-limited", staleSince: null, retryAt },
        },
      },
    },
  }));
  (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache = {
    version: 2,
    engines: {
      claude: {},
      codex: {
        "account-a": {
          at: Date.parse(retryAt),
          data: null,
          provenance: { source: "live", reason: null, staleSince: null, retryAt: null },
        },
      },
    },
  };

  expect(cachedLimitsProvenance("codex", "account-a")).toEqual({
    source: "live",
    reason: null,
    staleSince: null,
    retryAt: null,
  });
  resetLimitsCache();
});

function claudeUsage(usedPercent = 20): Response {
  return Response.json({ five_hour: { utilization: usedPercent } });
}

test("Claude usage probes honor a caller-specific timeout", async () => {
  const realFetch = globalThis.fetch;
  let observedAbort = false;
  globalThis.fetch = (async (
    _url: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const signal = init?.signal;
    if (!signal) throw new Error("missing timeout signal");
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
      observedAbort = true;
      resolve();
    }, { once: true }));
    throw new Error("probe aborted");
  }) as unknown as typeof fetch;
  /* The probe's deadline is the one it asked the platform for, read at the
     request rather than raced against the runner's clock. */
  const timeouts = spyOn(AbortSignal, "timeout");
  try {
    const result = await fetchClaudeLimits(
      path.join(process.env.LLV_CLAUDE_HOME!, ".credentials.json"),
      Date.now,
      20,
    );
    expect(result).toMatchObject({ source: "unavailable" });
    expect(result.reason).toBe("oauth usage fetch failed");
    expect(observedAbort).toBeTrue();
    expect(timeouts.mock.calls).toEqual([[20]]);
  } finally {
    timeouts.mockRestore();
    globalThis.fetch = realFetch;
  }
});

test("switching to an account without events never reuses another account's Codex limits", async () => {
  const legacySession = path.join(process.env.LLV_CODEX_HOME!, "sessions", "2026", "07", "09", "rollout.jsonl");
  fs.mkdirSync(path.dirname(legacySession), { recursive: true });
  writeQuotaFixture(legacySession, JSON.stringify({ timestamp: "2026-07-09T00:00:00.000Z", payload: { rate_limits: { primary: { used_percent: 37 }, plan_type: "pro" } } }) + "\n");
  expect((await readCodexLimits({ liveReader: async () => { throw new Error("offline"); } })).data?.session?.usedPercent).toBe(37);

  const fresh = createManagedCodexAccount("No events");
  setActiveCodexAccount(fresh.id);
  expect(await readCodexLimits({ liveReader: async () => { throw new Error("offline"); } })).toEqual({ data: null, reason: "app-server-unavailable", source: "unavailable" });
});

test("structured app-server windows map directly to the account-panel limits shape", () => {
  expect(mapAppServerRateLimits({
    primary: { usedPercent: 12, resetsAt: 100, windowDurationMins: 300 },
    secondary: { usedPercent: 55, resetsAt: 200, windowDurationMins: 10_080 },
    planType: "pro",
  }, 77)).toEqual({
    session: { usedPercent: 12, resetsAt: 100, windowMinutes: 300 },
    weekly: { usedPercent: 55, resetsAt: 200, windowMinutes: 10_080 },
    plan: "pro",
    capturedAt: 77,
  });
});

test("a weekly-only app-server snapshot maps to the weekly window, never the 5h one", () => {
  // A Codex plan with no 5-hour limit sends its weekly window in the primary
  // slot and leaves the secondary null (issue #606).
  const capturedAt = 1_784_914_879;
  expect(mapAppServerRateLimits({
    primary: { usedPercent: 15, resetsAt: capturedAt + 437_631, windowDurationMins: 10_080 },
    secondary: null,
    planType: "pro",
  }, capturedAt)).toEqual({
    session: null,
    weekly: { usedPercent: 15, resetsAt: capturedAt + 437_631, windowMinutes: 10_080 },
    plan: "pro",
    capturedAt,
  });
});

test("a weekly-only transcript event feeds the weekly window of the fallback read", async () => {
  const weeklyOnly = createManagedCodexAccount("Weekly only");
  const session = path.join(weeklyOnly.sessionsDir, "2026", "07", "13", "weekly.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, JSON.stringify({
    timestamp: "2026-07-13T21:04:47.943Z",
    payload: { rate_limits: { primary: { used_percent: 15, window_minutes: 10_080, resets_at: 1_784_574_264 }, secondary: null, plan_type: "pro" } },
  }) + "\n");
  const result = await readCodexLimits({ account: weeklyOnly, liveReader: async () => { throw new Error("offline"); } });
  expect(result.data?.session).toBeNull();
  expect(result.data?.weekly).toMatchObject({ usedPercent: 15, resetsAt: 1_784_574_264, windowMinutes: 10_080 });
});

test("a provider-exhausted transcript window overrides a newer app-server probe", async () => {
  const account = createManagedCodexAccount("Exhausted reconciliation");
  const nowS = Math.floor(Date.now() / 1000);
  const resetsAt = nowS + 6 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "15", "exhausted.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, JSON.stringify({
    timestamp: new Date((nowS - 600) * 1000).toISOString(),
    payload: { rate_limits: { limit_id: "codex", primary: { used_percent: 100, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "prolite" } },
  }) + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly?.usedPercent).toBe(100);
  expect(result.data?.weekly?.resetsAt).toBe(resetsAt);
});

test("a usage_limit terminal record makes the matching transcript window authoritative immediately (#1371)", async () => {
  const account = createManagedCodexAccount("Rejected reconciliation");
  const nowS = Math.floor(Date.now() / 1000);
  const resetsAt = nowS + 6 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "15", "rejected.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date((nowS - 120) * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((nowS - 60) * 1000).toISOString(),
      payload: { type: "task_complete", message: "You've hit your usage limit. Try again after reset.", codex_error_info: "usage_limit" },
    }),
  ].join("\n") + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 0, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt, observedAt: nowS - 60 });
  expect(result.source).toBe("transcript");
});

test("a redeemed reset makes the later live window authoritative and keeps the account admissible (#1406)", async () => {
  const account = createManagedCodexAccount("Redeemed weekly reset");
  const now = Date.parse("2026-09-01T09:00:00.000Z");
  const transcriptReset = Date.parse("2026-09-07T02:36:00.000Z") / 1000;
  const liveReset = Date.parse("2026-09-08T08:48:00.000Z") / 1000;
  const session = path.join(account.sessionsDir, "2026", "09", "01", "redeemed-reset.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: "2026-09-01T02:35:00.000Z",
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 90, window_minutes: 10_080, resets_at: transcriptReset }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: "2026-09-01T02:36:00.000Z",
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }),
  ].join("\n") + "\n");

  const result = await readCodexLimits({
    account,
    now: () => now,
    liveReader: async () => ({
      primary: { usedPercent: 0, resetsAt: liveReset, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result).toMatchObject({
    source: "live",
    reason: null,
    data: { weekly: { usedPercent: 0, resetsAt: liveReset } },
  });
  expect(selectHeadlessAccount(
    [{ id: "account-a", authPresent: true }],
    [{
      engine: "codex",
      accountId: "account-a",
      authenticated: true,
      authCheckedAt: new Date(now).toISOString(),
      limits: result.data,
      provenance: { source: result.source, reason: result.reason, staleSince: null },
      observedAt: new Date(now).toISOString(),
      bootId: "boot-selection-1406",
    }],
    "account-a",
    [],
    now,
  )).toEqual({ kind: "available", accountId: "account-a" });
});

test("a transcript's last 100% yields to the live 0% of the cycle a redeemed reset opened (8feee404)", async () => {
  const account = createManagedCodexAccount("Redeemed exhausted weekly");
  const now = Date.parse("2026-09-28T09:46:00.000Z");
  const transcriptReset = Date.parse("2026-10-04T19:00:16.000Z") / 1000;
  const liveReset = Date.parse("2026-10-05T09:42:56.000Z") / 1000;
  const session = path.join(account.sessionsDir, "2026", "09", "27", "exhausted-before-reset.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, JSON.stringify({
    timestamp: "2026-09-27T21:10:00.000Z",
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 100, window_minutes: 10_080, resets_at: transcriptReset }, secondary: null, plan_type: "prolite" } },
  }) + "\n");

  const result = await readCodexLimits({
    account,
    now: () => now,
    liveReader: async () => ({
      primary: { usedPercent: 0, resetsAt: liveReset, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result).toMatchObject({ source: "live", reason: null, data: { weekly: { usedPercent: 0, resetsAt: liveReset } } });
});

test("usage_limit_exceeded clears an already-expired quota reset", async () => {
  const account = createManagedCodexAccount("Expired reset rejection reconciliation");
  const nowS = Math.floor(Date.now() / 1000);
  const expiredReset = nowS - 300;
  const session = path.join(account.sessionsDir, "2026", "08", "15", "expired-reset-rejected.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date((nowS - 120) * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: expiredReset }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((nowS - 60) * 1000).toISOString(),
      payload: { type: "task_complete", error: { message: "You've hit your usage limit. Try again after reset.", codex_error_info: "usage_limit_exceeded" } },
    }),
  ].join("\n") + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt: nowS + 6 * 86_400, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt: null, observedAt: nowS - 60 });
});

test("a cleared-reset exhaustion stops governing once its window length has passed", async () => {
  const account = createManagedCodexAccount("Expired reset rejection lifetime");
  const nowS = Math.floor(Date.now() / 1000);
  const expiredReset = nowS - 300;
  const session = path.join(account.sessionsDir, "2026", "08", "15", "expired-reset-lifetime.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date((nowS - 120) * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: expiredReset }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((nowS - 60) * 1000).toISOString(),
      payload: { type: "task_complete", error: { message: "You've hit your usage limit. Try again after reset.", codex_error_info: "usage_limit_exceeded" } },
    }),
  ].join("\n") + "\n");

  // Read a whole weekly window later: the rejection cleared the reset, so the
  // exhaustion it established has no stated end and must not outlive the cycle
  // it was observed in.
  const laterS = nowS + 7 * 86_400;
  const resetsAt = laterS + 6 * 86_400;
  const result = await readCodexLimits({
    account,
    now: () => laterS * 1000,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 21, resetsAt });
  expect(result.source).toBe("live");
});

test("a standalone usage_limit_exceeded event exhausts the live governing window", async () => {
  const account = createManagedCodexAccount("Standalone rejection reconciliation");
  const nowS = Math.floor(Date.now() / 1000);
  const resetsAt = nowS + 6 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "15", "standalone-rejection.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, JSON.stringify({
    timestamp: new Date((nowS - 60) * 1000).toISOString(),
    payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
  }) + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt, observedAt: nowS - 60 });
  expect(result.source).toBe("transcript");
});

test("a standalone rejection exhausts a cached window when the live probe fails", async () => {
  resetLimitsCache();
  const account = createManagedCodexAccount("Cached standalone rejection");
  setActiveCodexAccount(account.id);
  const nowMs = Date.parse("2026-08-15T12:00:00.000Z");
  const resetsAt = nowMs / 1000 + 6 * 86_400;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => claudeUsage()) as unknown as typeof fetch;
  try {
    const first = await readLimits({
      now: () => nowMs,
      codexLiveReader: async () => ({
        primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
        secondary: null,
        planType: "prolite",
      }),
    });
    expect(first.codex?.weekly?.usedPercent).toBe(21);

    const session = path.join(account.sessionsDir, "2026", "08", "15", "cached-standalone-rejection.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    writeQuotaFixture(session, JSON.stringify({
      timestamp: "2026-08-15T12:00:30.000Z",
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }) + "\n");
    const rejected = await readLimits({
      now: () => nowMs + 31_000,
      codexLiveReader: async () => { throw new Error("offline"); },
    });

    expect(rejected.codex?.weekly).toMatchObject({ usedPercent: 100, observedAt: nowMs / 1000 + 30, source: "transcript" });
    expect(rejected.provenance.codex.source).toBe("transcript");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a rejection from a previous cycle never exhausts the live window", async () => {
  const account = createManagedCodexAccount("Previous cycle rejection");
  const nowS = Math.floor(Date.now() / 1000);
  // A weekly window resetting in five days opened two days ago; the rejection
  // predates that start, so the quota it exhausted has already reset.
  const resetsAt = nowS + 5 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "12", "previous-cycle-rejection.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, JSON.stringify({
    timestamp: new Date((nowS - 3 * 86_400) * 1000).toISOString(),
    payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
  }) + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 21, resetsAt });
  expect(result.source).toBe("live");
});

test("a rejection past the transcript window's cycle never exhausts the live probe", async () => {
  const account = createManagedCodexAccount("Rolled-over transcript cycle rejection");
  const nowS = Math.floor(Date.now() / 1000);
  // A 5h window captured four days ago, and a rejection that landed a day after
  // that window's reset — two cycles back — in the same transcript file.
  const capturedAt = nowS - 4 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "11", "rolled-over-cycle.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date(capturedAt * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 40, window_minutes: 300, resets_at: capturedAt + 5 * 3_600 }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((nowS - 3 * 86_400) * 1000).toISOString(),
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }),
  ].join("\n") + "\n");

  const resetsAt = nowS + 3 * 3_600;
  const live = async () => ({
    primary: { usedPercent: 21, resetsAt, windowDurationMins: 300 },
    secondary: null,
    planType: "prolite",
  });
  const result = await readCodexLimits({ account, liveReader: live });

  expect(result.data?.session).toMatchObject({ usedPercent: 21, resetsAt });
  expect(result.source).toBe("live");

  // The same fixture with no probe to reconcile against: the transcript snapshot
  // stands as recorded rather than as an exhaustion synthesized from a rolled
  // cycle.
  const offline = await readCodexLimits({ account, liveReader: async () => { throw new Error("offline"); } });

  expect(offline.data?.session).toMatchObject({ usedPercent: 40, resetsAt: capturedAt + 5 * 3_600 });
});

test("a fresh rejection exhausts the live window when the transcript snapshot is from a rolled cycle", async () => {
  const account = createManagedCodexAccount("Fresh rejection stale transcript");
  const nowS = Math.floor(Date.now() / 1000);
  const capturedAt = nowS - 10 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "05", "stale-snapshot-fresh-rejection.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date(capturedAt * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: capturedAt + 86_400 }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((nowS - 60) * 1000).toISOString(),
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }),
  ].join("\n") + "\n");

  const resetsAt = nowS + 6 * 86_400;
  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt, observedAt: nowS - 60 });
  expect(result.source).toBe("transcript");
});

test("a live cycle that opened after the rejection ends its reset-erased exhaustion", async () => {
  const account = createManagedCodexAccount("Rolled live cycle vs erased reset");
  const nowS = Math.floor(Date.now() / 1000);
  // The transcript's weekly window reset seven days ago and the rejection landed
  // half a day later, so the rejection erases that past reset.
  const snapshotAt = nowS - 8 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "07", "rolled-live-cycle.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date(snapshotAt * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 30, window_minutes: 10_080, resets_at: nowS - 7 * 86_400 }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((nowS - 6.5 * 86_400) * 1000).toISOString(),
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }),
  ].join("\n") + "\n");

  // The live probe's own weekly cycle opened a day ago — proof the cycle the
  // rejection exhausted has rolled, well inside the exhaustion's week-long
  // fallback lifetime.
  const resetsAt = nowS + 6 * 86_400;
  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 21, resetsAt });
  expect(result.source).toBe("live");
});

test("a rejection projected onto cache keeps the failed probe's backoff", async () => {
  resetLimitsCache();
  const account = createManagedCodexAccount("Cached rejection backoff");
  setActiveCodexAccount(account.id);
  const nowMs = Date.parse("2026-08-16T12:00:00.000Z");
  const resetsAt = nowMs / 1000 + 6 * 86_400;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => claudeUsage()) as unknown as typeof fetch;
  try {
    await readLimits({
      now: () => nowMs,
      codexLiveReader: async () => ({
        primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
        secondary: null,
        planType: "prolite",
      }),
    });

    const session = path.join(account.sessionsDir, "2026", "08", "16", "cached-rejection-backoff.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    writeQuotaFixture(session, JSON.stringify({
      timestamp: "2026-08-16T12:00:30.000Z",
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }) + "\n");

    // Serving a projection does not mean the app-server answered: five polls
    // against a hanging initialize must still back off.
    let probes = 0;
    const hanging = async () => {
      probes += 1;
      throw new Error("Codex app-server request timed out: initialize");
    };
    let latest: Awaited<ReturnType<typeof readLimits>> | null = null;
    for (let poll = 1; poll <= 5; poll += 1) {
      latest = await readLimits({ now: () => nowMs + poll * 31_000, codexLiveReader: hanging });
    }

    expect(probes).toBeLessThanOrEqual(2);
    expect(latest?.provenance.codex.retryAt).not.toBeNull();
    expect(latest?.codex?.weekly).toMatchObject({ usedPercent: 100, source: "transcript" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a cached rejection stops being current once the window it exhausted resets", async () => {
  resetLimitsCache();
  const account = createManagedCodexAccount("Cached rejection expiry");
  setActiveCodexAccount(account.id);
  const nowMs = Date.parse("2026-08-17T12:00:00.000Z");
  const resetsAt = nowMs / 1000 + 600;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => claudeUsage()) as unknown as typeof fetch;
  try {
    await readLimits({
      now: () => nowMs,
      codexLiveReader: async () => ({
        primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
        secondary: null,
        planType: "prolite",
      }),
    });

    const session = path.join(account.sessionsDir, "2026", "08", "17", "cached-rejection-expiry.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    writeQuotaFixture(session, JSON.stringify({
      timestamp: "2026-08-17T12:05:00.000Z",
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }) + "\n");

    const offline = async () => { throw new Error("offline"); };
    const exhausted = await readLimits({ now: () => nowMs + 6 * 60_000, codexLiveReader: offline });
    expect(exhausted.codex?.weekly).toMatchObject({ usedPercent: 100, resetsAt });
    expect(exhausted.provenance.codex.source).toBe("transcript");

    // Five days on, with the probe still down, that window has long reset: the
    // reading the projection was computed from stands on its own as cache.
    const later = await readLimits({ now: () => nowMs + 5 * 86_400_000, codexLiveReader: offline });

    expect(later.codex?.weekly).toMatchObject({ usedPercent: 21, resetsAt });
    expect(later.provenance.codex.source).toBe("cache");
    expect(later.provenance.codex.staleSince).not.toBeNull();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an elapsed rejection stops governing the offline transcript fallback", async () => {
  const account = createManagedCodexAccount("Elapsed rejection transcript fallback");
  const nowS = Math.floor(Date.now() / 1000);
  // The weekly window reset thirty days ago and the rejection landed an hour
  // after it, so the exhaustion's own week-long lifetime is long over.
  const resetsAt = nowS - 30 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "07", "19", "elapsed-fallback.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date((resetsAt - 3_600) * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((resetsAt + 3_600) * 1000).toISOString(),
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }),
  ].join("\n") + "\n");

  const offline = async () => { throw new Error("offline"); };
  const elapsed = await readCodexLimits({ account, liveReader: offline });

  expect(elapsed.data?.weekly).toMatchObject({ usedPercent: 21, resetsAt });
  expect(elapsed.reason).toBe("transcript-fallback");

  // Read while that exhaustion was still running and it governs, as it must.
  const running = await readCodexLimits({ account, now: () => (resetsAt + 7_200) * 1000, liveReader: offline });

  expect(running.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt: null, observedAt: resetsAt + 3_600 });
  expect(running.reason).toBe("transcript-fallback");
});

test("a rejection reconciled during a live poll leaves the live reading in the cache", async () => {
  resetLimitsCache();
  const account = createManagedCodexAccount("Reconciled rejection cache base");
  setActiveCodexAccount(account.id);
  const nowMs = Date.parse("2026-08-19T12:00:00.000Z");
  const resetsAt = nowMs / 1000 + 600;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => claudeUsage()) as unknown as typeof fetch;
  try {
    const session = path.join(account.sessionsDir, "2026", "08", "19", "reconciled-rejection.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    writeQuotaFixture(session, JSON.stringify({
      timestamp: "2026-08-19T11:59:30.000Z",
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }) + "\n");

    const exhausted = await readLimits({
      now: () => nowMs,
      codexLiveReader: async () => ({
        primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
        secondary: null,
        planType: "prolite",
      }),
    });
    expect(exhausted.codex?.weekly).toMatchObject({ usedPercent: 100, resetsAt });
    expect(exhausted.provenance.codex.source).toBe("transcript");

    // Past that reset with the probe down: the live 21% the projection overrode
    // is still the account's last real reading.
    const later = await readLimits({
      now: () => nowMs + 20 * 60_000,
      codexLiveReader: async () => { throw new Error("offline"); },
    });

    expect(later.codex?.weekly).toMatchObject({ usedPercent: 21, resetsAt });
    expect(later.provenance.codex.source).toBe("cache");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a rejection on a window declaring no bounds expires at its canonical horizon", async () => {
  const account = createManagedCodexAccount("Boundless window rejection");
  const nowS = Math.floor(Date.now() / 1000);
  // A legacy transcript event: a used percentage with neither a reset nor a
  // length, so the rejection that follows it has nothing of its own to expire
  // against beyond the 5h horizon the window is filed under.
  const capturedAt = nowS - 400 * 86_400;
  const rejectedAt = capturedAt + 60;
  const session = path.join(account.sessionsDir, "2026", "07", "10", "boundless.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({ timestamp: new Date(capturedAt * 1000).toISOString(), payload: { rate_limits: { primary: { used_percent: 22 } } } }),
    JSON.stringify({ timestamp: new Date(rejectedAt * 1000).toISOString(), payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" } }),
  ].join("\n") + "\n");

  const offline = async () => { throw new Error("offline"); };
  const healthy = async () => ({
    primary: { usedPercent: 7, resetsAt: null, windowDurationMins: 300 },
    secondary: null,
    planType: "prolite",
  });
  const inCycle = () => (rejectedAt + 120) * 1000;
  const expired = () => (rejectedAt + 300 * 60) * 1000;

  // Inside the horizon the exhaustion governs on both paths, as it must.
  expect((await readCodexLimits({ account, now: inCycle, liveReader: offline })).data?.session).toMatchObject({ usedPercent: 100 });
  expect((await readCodexLimits({ account, now: inCycle, liveReader: healthy })).data?.session).toMatchObject({ usedPercent: 100 });

  const stale = await readCodexLimits({ account, now: expired, liveReader: offline });
  expect(stale.data?.session).toMatchObject({ usedPercent: 22 });
  expect(stale.reason).toBe("transcript-fallback");

  const live = await readCodexLimits({ account, now: expired, liveReader: healthy });
  expect(live.data?.session).toMatchObject({ usedPercent: 7 });
  expect(live.source).toBe("live");
});

test("a rejection from a previous cycle leaves a cached window as cached evidence", async () => {
  resetLimitsCache();
  const account = createManagedCodexAccount("Cached previous-cycle rejection");
  setActiveCodexAccount(account.id);
  const nowMs = Date.parse("2026-08-15T12:00:00.000Z");
  const resetsAt = nowMs / 1000 + 5 * 86_400;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => claudeUsage()) as unknown as typeof fetch;
  try {
    const first = await readLimits({
      now: () => nowMs,
      codexLiveReader: async () => ({
        primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
        secondary: null,
        planType: "prolite",
      }),
    });
    expect(first.codex?.weekly?.usedPercent).toBe(21);

    const session = path.join(account.sessionsDir, "2026", "08", "12", "cached-previous-cycle-rejection.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    writeQuotaFixture(session, JSON.stringify({
      timestamp: "2026-08-12T12:00:00.000Z",
      payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
    }) + "\n");
    const rejected = await readLimits({
      now: () => nowMs + 31_000,
      codexLiveReader: async () => { throw new Error("offline"); },
    });

    expect(rejected.codex?.weekly).toMatchObject({ usedPercent: 21, resetsAt });
    expect(rejected.provenance.codex.source).toBe("cache");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a root-envelope usage_limit_exceeded event is authoritative in one transcript file", async () => {
  const account = createManagedCodexAccount("Root-envelope rejection reconciliation");
  const nowS = Math.floor(Date.now() / 1000);
  const resetsAt = nowS + 6 * 86_400;
  const session = path.join(account.sessionsDir, "2026", "08", "15", "root-rejected.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({
      timestamp: new Date((nowS - 120) * 1000).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "prolite" } },
    }),
    JSON.stringify({
      timestamp: new Date((nowS - 60) * 1000).toISOString(),
      payload: { type: "task_complete", message: "You've hit your usage limit. Try again after reset.", codex_error_info: "usage_limit_exceeded" },
    }),
  ].join("\n") + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt, observedAt: nowS - 60 });
});

test("usage_limit_exceeded carries from the newest transcript file to an older quota event", async () => {
  const account = createManagedCodexAccount("Cross-file rejection reconciliation");
  const nowS = Math.floor(Date.now() / 1000);
  const resetsAt = nowS + 6 * 86_400;
  const quotaFile = path.join(account.sessionsDir, "2026", "08", "14", "quota.jsonl");
  const rejectionFile = path.join(account.sessionsDir, "2026", "08", "15", "rejection.jsonl");
  fs.mkdirSync(path.dirname(quotaFile), { recursive: true });
  fs.mkdirSync(path.dirname(rejectionFile), { recursive: true });
  writeQuotaFixture(quotaFile, JSON.stringify({
    timestamp: new Date((nowS - 120) * 1000).toISOString(),
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "prolite" } },
  }) + "\n");
  writeQuotaFixture(rejectionFile, JSON.stringify({
    timestamp: new Date((nowS - 60) * 1000).toISOString(),
    payload: { type: "task_complete", message: "You've hit your usage limit. Try again after reset.", codex_error_info: "usage_limit_exceeded" },
  }) + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt, observedAt: nowS - 60 });
});

test("transcript reconciliation selects a newer rejection by event time across session directories", async () => {
  const account = createManagedCodexAccount("Global rejection reconciliation");
  const nowS = Math.floor(Date.now() / 1000);
  const resetsAt = nowS + 6 * 86_400;
  const quotaFile = path.join(account.sessionsDir, "2026", "08", "15", "quota.jsonl");
  const rejectionFile = path.join(account.sessionsDir, "2026", "08", "14", "long-running.jsonl");
  fs.mkdirSync(path.dirname(quotaFile), { recursive: true });
  fs.mkdirSync(path.dirname(rejectionFile), { recursive: true });
  writeQuotaFixture(quotaFile, JSON.stringify({
    timestamp: new Date((nowS - 120) * 1000).toISOString(),
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "prolite" } },
  }) + "\n");
  writeQuotaFixture(rejectionFile, JSON.stringify({
    timestamp: new Date((nowS - 60) * 1000).toISOString(),
    payload: { type: "task_complete", error: { message: "You've hit your usage limit. Try again after reset.", codex_error_info: "usage_limit_exceeded" } },
  }) + "\n");

  const result = await readCodexLimits({
    account,
    liveReader: async () => ({
      primary: { usedPercent: 21, resetsAt, windowDurationMins: 10_080 },
      secondary: null,
      planType: "prolite",
    }),
  });

  expect(result.data?.weekly).toMatchObject({ usedPercent: 100, resetsAt, observedAt: nowS - 60 });
});

test("a newer sub-second quota event supersedes an older cross-file rejection", () => {
  const account = createManagedCodexAccount("Sub-second rejection ordering");
  const rejectionFile = path.join(account.sessionsDir, "2026", "08", "14", "rejection.jsonl");
  const quotaFile = path.join(account.sessionsDir, "2026", "08", "15", "quota.jsonl");
  fs.mkdirSync(path.dirname(rejectionFile), { recursive: true });
  fs.mkdirSync(path.dirname(quotaFile), { recursive: true });
  writeQuotaFixture(rejectionFile, JSON.stringify({
    timestamp: "2026-08-15T12:00:00.100Z",
    payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
  }) + "\n");
  writeQuotaFixture(quotaFile, JSON.stringify({
    timestamp: "2026-08-15T12:00:00.400Z",
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: 1_787_000_000 }, secondary: null, plan_type: "prolite" } },
  }) + "\n");

  expect(readCodexTranscriptLimits(account.sessionsDir, account.id).data?.weekly).toMatchObject({
    usedPercent: 21,
    observedAt: Date.parse("2026-08-15T12:00:00.400Z") / 1000,
  });
});

test("cross-file quota events retain sub-second ordering", () => {
  const account = createManagedCodexAccount("Sub-second quota ordering");
  const olderFile = path.join(account.sessionsDir, "2026", "08", "15", "older.jsonl");
  const newerFile = path.join(account.sessionsDir, "2026", "08", "14", "newer-long-running.jsonl");
  fs.mkdirSync(path.dirname(olderFile), { recursive: true });
  fs.mkdirSync(path.dirname(newerFile), { recursive: true });
  writeQuotaFixture(olderFile, JSON.stringify({
    timestamp: "2026-08-15T12:00:00.100Z",
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 37, window_minutes: 10_080, resets_at: 1_787_000_000 }, secondary: null, plan_type: "prolite" } },
  }) + "\n");
  writeQuotaFixture(newerFile, JSON.stringify({
    timestamp: "2026-08-15T12:00:00.400Z",
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: 1_787_000_000 }, secondary: null, plan_type: "prolite" } },
  }) + "\n");

  expect(readCodexTranscriptLimits(account.sessionsDir, account.id).data?.weekly).toMatchObject({
    usedPercent: 21,
    observedAt: Date.parse("2026-08-15T12:00:00.400Z") / 1000,
  });
});

test("transcript candidate discovery bounds metadata reads in a large session tree", () => {
  const account = createManagedCodexAccount("Bounded transcript candidates");
  for (let day = 1; day <= 40; day += 1) {
    const dir = path.join(account.sessionsDir, "2026", "07", String(day).padStart(2, "0"));
    fs.mkdirSync(dir, { recursive: true });
    for (let file = 0; file < 20; file += 1) {
      fs.writeFileSync(path.join(dir, `rollout-${String(file).padStart(2, "0")}.jsonl`), "{}\n");
    }
  }
  const current = path.join(account.sessionsDir, "2026", "07", "40", "zz-current.jsonl");
  writeQuotaFixture(current, JSON.stringify({
    timestamp: "2026-08-15T12:00:00.400Z",
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: 1_787_000_000 }, secondary: null, plan_type: "prolite" } },
  }) + "\n");

  const realStatSync = fs.statSync.bind(fs);
  let sessionStats = 0;
  const statSync = spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, ...args: unknown[]) => {
    if (String(target).startsWith(account.sessionsDir)) sessionStats += 1;
    return realStatSync(target, ...args as []);
  }) as typeof fs.statSync);
  try {
    expect(readCodexTranscriptLimits(account.sessionsDir, account.id).data?.weekly?.usedPercent).toBe(21);
    expect(sessionStats).toBeLessThanOrEqual(120);
  } finally {
    statSync.mockRestore();
  }
});

test("recent history indexes a long-running rejection beyond the day-bucket bound", async () => {
  const account = createManagedCodexAccount("Indexed long-running rejection");
  const startedAt = Date.parse("2026-06-01T12:00:00.000Z");
  const prefix = startedAt.toString(16).padStart(12, "0");
  const sessionId = `${prefix.slice(0, 8)}-${prefix.slice(8)}-7000-8000-000000000001`;
  const started = new Date(startedAt);
  const oldDir = path.join(
    account.sessionsDir,
    String(started.getFullYear()),
    String(started.getMonth() + 1).padStart(2, "0"),
    String(started.getDate()).padStart(2, "0"),
  );
  const oldFile = path.join(oldDir, `rollout-2026-06-01T12-00-00-${sessionId}.jsonl`);
  fs.mkdirSync(oldDir, { recursive: true });
  writeQuotaFixture(oldFile, JSON.stringify({
    timestamp: "2026-08-15T12:00:01.000Z",
    payload: { type: "task_complete", codex_error_info: "usage_limit_exceeded" },
  }) + "\n");
  fs.writeFileSync(path.join(account.home, "history.jsonl"), JSON.stringify({
    session_id: sessionId,
    ts: Date.parse("2026-08-15T12:00:00.900Z") / 1000,
    text: "continue",
  }) + "\n");
  for (let day = 1; day <= 10; day += 1) {
    const dir = path.join(account.sessionsDir, "2026", "08", String(day).padStart(2, "0"));
    fs.mkdirSync(dir, { recursive: true });
    writeQuotaFixture(path.join(dir, "quota.jsonl"), JSON.stringify({
      timestamp: "2026-08-15T12:00:00.400Z",
      payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 21, window_minutes: 10_080, resets_at: 1_787_000_000 }, secondary: null, plan_type: "prolite" } },
    }) + "\n");
  }

  // The indexed rejection travels on the read, and the consumer that projects
  // it turns the newest quota event into the exhaustion it reports.
  const transcript = readCodexTranscriptLimits(account.sessionsDir, account.id);
  expect(transcript.rejectedAt).toBe(Date.parse("2026-08-15T12:00:01.000Z") / 1000);
  expect(transcript.data?.weekly).toMatchObject({ usedPercent: 21 });

  // Read a minute after the rejection, inside the window it exhausted, so the
  // fixture's fixed timestamps decide the outcome rather than the wall clock.
  const result = await readCodexLimits({
    account,
    now: () => Date.parse("2026-08-15T12:01:00.000Z"),
    liveReader: async () => { throw new Error("offline"); },
  });
  expect(result.data?.weekly).toMatchObject({
    usedPercent: 100,
    observedAt: Date.parse("2026-08-15T12:00:01.000Z") / 1000,
  });
});

test("a newer windowless rate-limits event does not mask the account's real windows", async () => {
  // Codex emits `rate_limits` events for other limit families with both windows
  // null; taking the newest line regardless left the account looking windowless.
  const masked = createManagedCodexAccount("Windowless newest");
  const session = path.join(masked.sessionsDir, "2026", "07", "24", "masked.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, [
    JSON.stringify({ timestamp: "2026-07-24T06:00:00.000Z", payload: { rate_limits: { limit_id: "codex", primary: { used_percent: 15, window_minutes: 10_080, resets_at: 1_785_000_000 }, secondary: null, plan_type: "pro" } } }),
    JSON.stringify({ timestamp: "2026-07-24T13:05:43.423Z", payload: { rate_limits: { limit_id: "premium", primary: null, secondary: null, plan_type: null } } }),
  ].join("\n") + "\n");
  const result = await readCodexLimits({ account: masked, liveReader: async () => { throw new Error("offline"); } });
  expect(result.data?.weekly).toMatchObject({ usedPercent: 15, resetsAt: 1_785_000_000, windowMinutes: 10_080 });
  expect(result.data?.plan).toBe("pro");
});

test("managed transcript fallback reports per-engine provenance without account cross-contamination", async () => {
  const fallback = createManagedCodexAccount("Transcript fallback");
  const session = path.join(fallback.sessionsDir, "2026", "07", "10", "fallback.jsonl");
  fs.mkdirSync(path.dirname(session), { recursive: true });
  writeQuotaFixture(session, JSON.stringify({ timestamp: "2026-07-10T00:00:00.000Z", payload: { rate_limits: { primary: { used_percent: 22 } } } }) + "\n");
  const result = await readCodexLimits({ account: fallback, liveReader: async () => { throw new Error("offline access_token=secret"); } });
  expect(result.data?.session?.usedPercent).toBe(22);
  expect(result.source).toBe("transcript");
  expect(result.reason).toBe("transcript-fallback");
  expect(result.reason).not.toContain("secret");
});

test("readLimits stamps the active account id into the payload and disk cache", async () => {
  // Force Claude offline so the payload is driven purely by Codex transcripts and
  // no real network call is made.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  try {
    // A fresh account with no transcripts: the id must still be stamped even
    // though there is no Codex data and nothing is written to the cache.
    const empty = createManagedCodexAccount("Stamp empty");
    setActiveCodexAccount(empty.id);
    const emptyPayload = await readLimits({ codexLiveReader: async () => { throw new Error("offline"); } });
    expect(emptyPayload.codexAccountId).toBe(empty.id);

    // The legacy account has a rate-limits event, so its payload is remembered:
    // the disk cache must round-trip the account id inside the payload too.
    setActiveCodexAccount("default");
    const payload = await readLimits({ codexLiveReader: async () => { throw new Error("offline"); } });
    expect(payload.codexAccountId).toBe("default");
    const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { accountId: string; data: { codexAccountId: string } };
    expect(cached.accountId).toBe("default");
    expect(cached.data.codexAccountId).toBe("default");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("readLimits discards a legacy Codex cache with unproven account attribution while refreshing Claude", async () => {
  const account = createManagedCodexAccount("Legacy cache");
  setActiveCodexAccount(account.id);
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    at: Date.now(),
    accountId: account.id,
    data: {
      claude: null,
      codex: { session: { usedPercent: 37, resetsAt: null }, weekly: null, plan: "pro", capturedAt: null },
      staleSince: null,
    },
  }));
  delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;

  const realFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("Claude refresh unavailable");
  }) as unknown as typeof fetch;
  try {
    const payload = await readLimits({ codexLiveReader: async () => { throw new Error("offline"); } });
    expect(payload.codexAccountId).toBe(account.id);
    expect(payload.codex).toBeNull();
    expect(fetchCalled).toBeTrue();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a fresh Claude cache still refreshes missing Codex limits", async () => {
  setActiveCodexAccount("default");
  const legacySession = path.join(process.env.LLV_CODEX_HOME!, "sessions", "2026", "07", "09", "refresh.jsonl");
  fs.mkdirSync(path.dirname(legacySession), { recursive: true });
  writeQuotaFixture(legacySession, JSON.stringify({ timestamp: "2026-07-09T00:00:00.000Z", payload: { rate_limits: { primary: { used_percent: 37 }, plan_type: "pro" } } }) + "\n");
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    version: 2,
    engines: {
      claude: {
        default: {
          at: Date.now(),
          data: { session: { usedPercent: 11, resetsAt: null }, weekly: null, plan: "max", capturedAt: null },
          provenance: { source: "live", reason: null, staleSince: null },
        },
      },
      codex: {},
    },
  }));
  delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("fresh Claude cache should skip the OAuth request");
  }) as unknown as typeof fetch;
  try {
    const payload = await readLimits({ codexLiveReader: async () => { throw new Error("offline"); } });
    expect(payload.claude?.session?.usedPercent).toBe(11);
    expect(payload.codex?.session?.usedPercent).toBe(37);
    expect(payload.codexAccountId).toBe("default");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("consecutive Claude 429s back off and suppress a third fetch inside the cooldown", async () => {
  resetLimitsCache();
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return new Response(null, { status: 429 });
  }) as unknown as typeof fetch;
  try {
    const first = await readLimits({ codexLiveReader, now: () => 1_000_000 });
    expect(first.provenance.claude).toMatchObject({ source: "unavailable", reason: "oauth-rate-limited", retryAt: new Date(1_060_000).toISOString() });
    const second = await readLimits({ codexLiveReader, now: () => 1_060_001 });
    expect(second.provenance.claude.retryAt).toBe(new Date(1_180_001).toISOString());
    const third = await readLimits({ codexLiveReader, now: () => 1_120_000 });
    expect(third.provenance.claude).toEqual(second.provenance.claude);
    expect(fetches).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("consecutive Codex initialize timeouts back off exponentially", async () => {
  resetLimitsCache();
  const account = createManagedCodexAccount("Initialize timeout backoff");
  setActiveCodexAccount(account.id);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => claudeUsage()) as unknown as typeof fetch;
  let probes = 0;
  const timedOutProbe = async () => {
    probes += 1;
    throw new Error("Codex app-server request timed out: initialize");
  };
  try {
    const first = await readLimits({ codexLiveReader: timedOutProbe, now: () => 6_000_000 });
    expect(first.provenance.codex).toMatchObject({
      source: "unavailable",
      reason: "app-server-initialize-timeout",
      retryAt: new Date(6_060_000).toISOString(),
    });
    const second = await readLimits({ codexLiveReader: timedOutProbe, now: () => 6_060_001 });
    expect(second.provenance.codex.retryAt).toBe(new Date(6_180_001).toISOString());
    const suppressed = await readLimits({ codexLiveReader: timedOutProbe, now: () => 6_120_000 });
    expect(suppressed.provenance.codex).toEqual(second.provenance.codex);
    expect(probes).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Claude 429 honors Retry-After when it exceeds the exponential delay", async () => {
  resetLimitsCache();
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return fetches === 1
      ? new Response(null, { status: 429, headers: { "retry-after": "600" } })
      : claudeUsage();
  }) as unknown as typeof fetch;
  try {
    const limited = await readLimits({ codexLiveReader, now: () => 2_000_000 });
    expect(limited.provenance.claude.retryAt).toBe(new Date(2_600_000).toISOString());
    await readLimits({ codexLiveReader, now: () => 2_300_000 });
    expect(fetches).toBe(1);
    const recovered = await readLimits({ codexLiveReader, now: () => 2_600_001 });
    expect(recovered.provenance.claude).toMatchObject({ source: "live", reason: null, retryAt: null });
    expect(fetches).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Claude 429 preserves an HTTP-date Retry-After deadline across response latency", async () => {
  resetLimitsCache();
  const realFetch = globalThis.fetch;
  let now = 10_000_000;
  let fetches = 0;
  const retryHeader = new Date(10_121_000).toUTCString();
  const retryAt = Date.parse(retryHeader);
  globalThis.fetch = (async () => {
    fetches += 1;
    if (fetches === 1) {
      now = 10_001_500;
      return new Response(null, { status: 429, headers: { "retry-after": retryHeader } });
    }
    return claudeUsage();
  }) as unknown as typeof fetch;
  try {
    const limited = await readLimits({ codexLiveReader, now: () => now });
    expect(limited.provenance.claude.retryAt).toBe(new Date(retryAt).toISOString());
    now = retryAt - 1;
    await readLimits({ codexLiveReader, now: () => now });
    expect(fetches).toBe(1);
    now = retryAt + 1;
    const recovered = await readLimits({ codexLiveReader, now: () => now });
    expect(recovered.provenance.claude.source).toBe("live");
    expect(fetches).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Claude 401 records re-authentication provenance", async () => {
  resetLimitsCache();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
  try {
    const result = await readLimits({ codexLiveReader, now: () => 3_000_000 });
    expect(result.provenance.claude).toMatchObject({
      source: "unavailable",
      reason: "oauth-reauthentication-required",
      retryAt: new Date(3_060_000).toISOString(),
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a Claude success resets 429 backoff and preserves the fresh-cache fast path", async () => {
  resetLimitsCache();
  const realFetch = globalThis.fetch;
  const replies = [
    new Response(null, { status: 429 }),
    claudeUsage(21),
    new Response(null, { status: 429 }),
  ];
  let fetches = 0;
  globalThis.fetch = (async () => replies[fetches++]) as unknown as typeof fetch;
  try {
    await readLimits({ codexLiveReader, now: () => 4_000_000 });
    const recovered = await readLimits({ codexLiveReader, now: () => 4_060_001 });
    expect(recovered.claude?.session?.usedPercent).toBe(21);
    await readLimits({ codexLiveReader, now: () => 4_080_000 });
    expect(fetches).toBe(2);
    // Claude reads rest for the 50-second window both paths share (#1849).
    await readLimits({ codexLiveReader, now: () => 4_110_000 });
    expect(fetches).toBe(2);
    const limitedAgain = await readLimits({ codexLiveReader, now: () => 4_110_002 });
    expect(limitedAgain.provenance.claude.retryAt).toBe(new Date(4_170_002).toISOString());
    expect(fetches).toBe(3);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("concurrent Claude refreshes share one provider request at each retry boundary", async () => {
  resetLimitsCache();
  const realFetch = globalThis.fetch;
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };
  let response = deferred<Response>();
  let started = deferred<void>();
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    started.resolve();
    return response.promise;
  }) as unknown as typeof fetch;
  try {
    const firstWave = Array.from({ length: 6 }, () => readLimits({ codexLiveReader, now: () => 5_000_000 }));
    await started.promise;
    expect(fetches).toBe(1);
    response.resolve(new Response(null, { status: 429 }));
    const firstResults = await Promise.all(firstWave);
    expect(firstResults.every((result) => result.provenance.claude.retryAt === new Date(5_060_000).toISOString())).toBeTrue();

    response = deferred<Response>();
    started = deferred<void>();
    const secondWave = Array.from({ length: 6 }, () => readLimits({ codexLiveReader, now: () => 5_060_001 }));
    await started.promise;
    expect(fetches).toBe(2);
    response.resolve(new Response(null, { status: 429 }));
    const secondResults = await Promise.all(secondWave);
    expect(secondResults.every((result) => result.provenance.claude.retryAt === new Date(5_180_001).toISOString())).toBeTrue();

    await readLimits({ codexLiveReader, now: () => 5_120_000 });
    expect(fetches).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test.each([
  "2026-10-23T06:15:13.499Z",
  "2026-10-25T23:59:59.499Z",
  "2026-10-26T00:00:00.500Z",
  "2026-10-26T00:00:00.501Z",
])("a weekly-only Codex account charts its weekly window and names the missing 5h one (%s)", async (instant) => {
  // The production shape behind issue #606: the provider reports a single
  // 10080-minute window in the primary slot. The weekly chart must draw from
  // the transcript backfill plus the live value, and the 5h tab must say the
  // plan reports no such window instead of "no history yet".
  resetLimitsCache();
  const account = createManagedCodexAccount("Weekly burndown");
  setActiveCodexAccount(account.id);
  const now = Date.parse(instant);
  const nowS = Math.round(now / 1000);
  const resetsAt = nowS + 2 * 86_400;
  const event = (agoS: number, usedPercent: number) => JSON.stringify({
    timestamp: new Date((nowS - agoS) * 1000).toISOString(),
    payload: { rate_limits: { primary: { used_percent: usedPercent, window_minutes: 10_080, resets_at: resetsAt }, secondary: null, plan_type: "pro" } },
  });
  const transcript = path.join(account.sessionsDir, "2026", "07", "20", "weekly-burndown.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  writeQuotaFixture(transcript, [event(7_200, 30), event(3_600, 45)].join("\n") + "\n");
  fs.utimesSync(transcript, nowS, nowS);
  expect(fs.statSync(transcript).mtimeMs).toBe(nowS * 1_000);

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  try {
    // The poll history and chart's live point must share a rounded second.
    // Freeze the whole read at a UTC instant, including Sunday/Monday rollover.
    setSystemTime(new Date(now));
    const burndown = await readBurndown({
      codexLiveReader: async () => {
        expect(Date.now()).toBe(now);
        return {
          primary: { usedPercent: 52, resetsAt, windowDurationMins: 10_080 },
          secondary: null,
          planType: "pro",
        };
      },
    });
    expect(burndown.codexAccountId).toBe(account.id);
    const weekly = burndown.codex!.weekly;
    expect(weekly.samples.map((sample) => sample.remaining)).toEqual([70, 55, 48]);
    expect(weekly.samples.map((sample) => sample.t)).toEqual([nowS - 7_200, nowS - 3_600, nowS]);
    expect(weekly.windowSeconds).toBe(10_080 * 60);
    expect(weekly.resetsAt).toBe(resetsAt);
    expect(weekly.windowUnreported).toBeFalsy();

    const session = burndown.codex!.session;
    expect(session.samples).toEqual([]);
    expect(session.windowUnreported).toBeTrue();
  } finally {
    setSystemTime();
    globalThis.fetch = realFetch;
  }
});

test("a snapshot with no windows at all charts the forward history and claims nothing about horizons", async () => {
  // Codex answers with a windowless snapshot for limit families that carry no
  // quota window (both slots null). That is not evidence that a horizon is
  // unreported: the recorded poll history must still chart, and neither tab may
  // claim the plan has no such window.
  resetLimitsCache();
  const account = createManagedCodexAccount("Windowless snapshot");
  setActiveCodexAccount(account.id);
  const nowS = Math.round(Date.now() / 1000);
  const weekly = (usedPercent: number) => ({ session: null, weekly: { usedPercent, resetsAt: nowS + 2 * 86_400, windowMinutes: 10_080 }, plan: "pro", capturedAt: nowS });
  recordLimitSample("codex", account.id, weekly(30), "live", (nowS - 7_200) * 1000);
  recordLimitSample("codex", account.id, weekly(45), "live", (nowS - 3_600) * 1000);

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  try {
    const burndown = await readBurndown({
      codexLiveReader: async () => ({ primary: null, secondary: null, planType: "pro" }),
    });
    expect(burndown.codex!.weekly.samples.map((sample) => sample.remaining)).toEqual([70, 55]);
    expect(burndown.codex!.weekly.windowUnreported).toBeFalsy();
    expect(burndown.codex!.session.windowUnreported).toBeFalsy();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a transcript left with only windowless events reports no snapshot rather than an empty one", async () => {
  const account = createManagedCodexAccount("Windowless transcript");
  const nowS = Math.round(Date.now() / 1000);
  const transcript = path.join(account.sessionsDir, "2026", "07", "24", "windowless.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  writeQuotaFixture(transcript, [
    JSON.stringify({ timestamp: new Date((nowS - 1_800) * 1000).toISOString(), payload: { rate_limits: { limit_id: "premium", primary: null, secondary: null, plan_type: null } } }),
    JSON.stringify({ timestamp: new Date((nowS - 600) * 1000).toISOString(), payload: { rate_limits: { limit_id: "premium", primary: null, secondary: null, plan_type: null } } }),
  ].join("\n") + "\n");
  const result = await readCodexLimits({ account, liveReader: async () => { throw new Error("offline"); } });
  expect(result.data).toBeNull();
  expect(result.source).toBe("unavailable");
});

test("a Claude usage payload's tier bucket becomes a tier window, named by the provider's tier (#1358)", async () => {
  const realFetch = globalThis.fetch;
  let payload: Record<string, unknown> = {
    five_hour: { utilization: 12, resets_at: "2026-09-01T14:00:00.000Z" },
    seven_day: { utilization: 40, resets_at: "2026-09-05T08:00:00.000Z" },
    seven_day_opus: { utilization: 63, resets_at: "2026-09-05T08:00:00.000Z" },
    seven_day_sonnet: { utilization: 5, resets_at: "2026-09-05T08:00:00.000Z" },
    seven_day_oauth_apps: { utilization: 1 },
    seven_day_overage_included: false,
  };
  globalThis.fetch = (async () => Response.json(payload)) as unknown as typeof fetch;
  try {
    const credentials = path.join(process.env.LLV_CLAUDE_HOME!, ".credentials.json");
    const withBucket = await fetchClaudeLimits(credentials);
    expect(withBucket.source).toBe("live");
    expect(withBucket.data?.tiers?.find((window) => window.tier === "opus"))
      .toEqual({ usedPercent: 63, resetsAt: Math.round(Date.parse("2026-09-05T08:00:00.000Z") / 1000), windowMinutes: 10_080, tier: "opus" });
    expect(withBucket.data?.weekly).toMatchObject({ usedPercent: 40 });
    // The provider sends a tier key as null when the account has no bucket for
    // it (observed on a live payload): that tier has no line, while the tiers
    // it does meter keep theirs. Non-tier keys never become a row.
    payload = { five_hour: { utilization: 12 }, seven_day: { utilization: 40 }, seven_day_opus: null, seven_day_sonnet: { utilization: 5 } };
    const without = await fetchClaudeLimits(credentials);
    expect(without.data?.tiers?.map((window) => window.tier)).toEqual(["sonnet"]);
    expect(without.data?.weekly).toMatchObject({ usedPercent: 40 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("forgetting one account's cached limits sends the next read back to the provider (#1418)", async () => {
  resetLimitsCache();
  const { forgetCachedLimits } = await import("./limits");
  const account = createManagedCodexAccount("Forgettable");
  setActiveCodexAccount(account.id);
  let reads = 0;
  const reader = async () => { reads += 1; return { primary: { usedPercent: 12, resetsAt: 100, windowDurationMins: 10_080 }, secondary: null, planType: "pro" }; };
  await readLimits({ codexLiveReader: reader });
  await readLimits({ codexLiveReader: reader });
  expect(reads).toBe(1); // the second read is served from the 30-second cache
  forgetCachedLimits("codex", account.id);
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  const disk = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { engines: { codex: Record<string, unknown> } };
  expect(disk.engines.codex[account.id]).toBeUndefined();
  await readLimits({ codexLiveReader: reader });
  expect(reads).toBe(2);
  resetLimitsCache();
});


test("Claude limits uses the shared account store and contains unknown-store errors", async () => {
  const store = await import("./accounts/claudeCredentials");
  const read = spyOn(store, "readClaudeCredentialsAsync");
  const request = spyOn(globalThis, "fetch").mockImplementation((async (_url: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
    return Response.json({ five_hour: { utilization: 23 } });
  }) as typeof fetch);
  try {
    read.mockResolvedValue({ state: "present", source: "keychain", document: { claudeAiOauth: { accessToken: "fixture", subscriptionType: "max" } } });
    const file = path.join(SANDBOX, "keychain-account", ".credentials.json");
    expect(await fetchClaudeLimits(file)).toMatchObject({ source: "live", data: { plan: "max", session: { usedPercent: 23 } } });
    expect(read).toHaveBeenCalledWith(path.dirname(file));
    read.mockResolvedValue({ state: "unknown" });
    expect(await fetchClaudeLimits(file)).toEqual({ source: "unavailable", data: null, reason: "credential store unavailable" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(file)).toBe(false);
  } finally { read.mockRestore(); request.mockRestore(); }
});

test("every model tier the provider meters becomes its own window, and a spawn is gated by its own model's (#1796)", async () => {
  const realFetch = globalThis.fetch;
  const resets = "2026-09-26T08:00:00.000Z";
  const resetsAt = Math.round(Date.parse(resets) / 1000);
  /* Invented values. The tier buckets are the model tiers the provider meters;
     `oauth_apps`, `overage_included` and `cowork` are buckets of the same
     `seven_day_*` shape that are NOT model tiers and never become a line. */
  const payload = {
    five_hour: { utilization: 12, resets_at: "2026-09-19T14:00:00.000Z" },
    seven_day: { utilization: 30, resets_at: resets },
    seven_day_fable: { utilization: 88, resets_at: resets },
    seven_day_opus: { utilization: 63, resets_at: resets },
    seven_day_sonnet: { utilization: 5, resets_at: resets },
    seven_day_oauth_apps: { utilization: 99, resets_at: resets },
    seven_day_overage_included: { utilization: 97, resets_at: resets },
    seven_day_cowork: { utilization: 96, resets_at: resets },
  };
  globalThis.fetch = (async () => Response.json(payload)) as unknown as typeof fetch;
  let read: Awaited<ReturnType<typeof fetchClaudeLimits>>;
  try {
    read = await fetchClaudeLimits(path.join(process.env.LLV_CLAUDE_HOME!, ".credentials.json"));
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(read.source).toBe("live");
  // One line per model tier, in a stable order, and no line for the rest.
  expect(read.data?.tiers?.map((window) => window.tier)).toEqual(["fable", "opus", "sonnet"]);
  expect(read.data?.tiers?.find((window) => window.tier === "fable"))
    .toEqual({ usedPercent: 88, resetsAt, windowMinutes: 10_080, tier: "fable" });
  expect(read.data?.weekly).toMatchObject({ usedPercent: 30 });
  const { limitRows } = await import("@/components/AccountsPanel");
  const { reconcileQuotaReadings } = await import("./rateLimit");
  const { translate } = await import("./i18n");
  const quota = reconcileQuotaReadings({ limits: read.data, observedAt: Date.now() / 1000, stale: false, source: "live" }, null, Date.now() / 1000);
  expect(limitRows(quota, (key, params) => translate("en", key, params)).map((row) => row.label))
    .toEqual(["5h", "Week", "Fable · Week", "Opus · Week", "Sonnet · Week"]);


  // The gate follows the same data: each model answers to its own window, and a
  // model the provider meters no bucket for answers to the general week alone.
  const now = Date.now();
  const observation = {
    engine: "claude" as const,
    accountId: "default",
    authenticated: true,
    limits: read.data,
    provenance: { source: "live" as const, reason: null, staleSince: null },
    observedAt: now,
    authCheckedAt: now,
  };
  expect(effectiveRemaining(observation, now, { model: "fable" })).toEqual({ percent: 12, window: "tier:fable" });
  expect(effectiveRemaining(observation, now, { model: "opus" })).toEqual({ percent: 37, window: "tier:opus" });
  expect(effectiveRemaining(observation, now, { model: "sonnet" })).toEqual({ percent: 70, window: "weekly" });
  expect(effectiveRemaining(observation, now, { model: "haiku" })).toEqual({ percent: 70, window: "weekly" });
});


test("pre-tier-list cached limits keep their bucket, and an older parser's entry never rests on the backoff (#1839)", async () => {
  resetLimitsCache();
  const now = Date.now();
  const legacy = {
    session: { usedPercent: 11, resetsAt: Math.floor(now / 1000) + 3600 },
    weekly: { usedPercent: 30, resetsAt: Math.floor(now / 1000) + 86400 },
    flagship: { tier: "opus", usedPercent: 70, resetsAt: Math.floor(now / 1000) + 86400 },
    plan: "max", capturedAt: Math.floor(now / 1000),
  };
  const file = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeQuotaFixture(file, JSON.stringify({ version: 2, engines: {
    claude: { default: { at: now, data: legacy, provenance: { source: "live", reason: null, staleSince: null }, retryAt: now + 15 * 60_000 } }, codex: {},
  } }));
  const request = spyOn(globalThis, "fetch").mockImplementation((async () => { throw new Error("offline"); }) as unknown as typeof fetch);
  try {
    /* An entry no current parser wrote is re-read at once (#1839): neither its
       age nor the provider backoff it carried can make it rest, because what it
       says about tiers is an older parser's reading of the payload. While the
       provider is unreachable its own numbers still serve, and its `flagship`
       bucket still reads as the tier list. */
    const cached = await readLimits({ codexLiveReader, now: () => now });
    expect(request).toHaveBeenCalledTimes(1);
    expect(cached.claude?.tiers).toEqual([legacy.flagship]);
    expect(cached.claude?.weekly).toEqual(legacy.weekly);
    request.mockImplementation((async () => Response.json({
      five_hour: { utilization: 11 }, seven_day: { utilization: 30 }, seven_day_fable: { utilization: 88 },
    })) as unknown as typeof fetch);
    const fresh = await readLimits({ codexLiveReader, now: () => now + 16 * 60_000 });
    expect(fresh.claude?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
    expect(request).toHaveBeenCalledTimes(2);
    const { historySamples } = await import("./limitsHistoryStore");
    expect(historySamples("claude", "default", "weekly").at(-1)?.remaining).toBe(70);
  } finally { request.mockRestore(); resetLimitsCache(); }
});


/* Issue #1839. The key set below is the live provider payload's, read once by
   the seat at 08:42Z with key names and shapes only; every value here is
   invented. What matters is what the provider does NOT send: there is no
   `seven_day_fable` key, `seven_day_opus` and `seven_day_sonnet` arrive null,
   and the third window the operator sees at the provider arrives under a
   codenamed top-level bucket of the same shape as `seven_day`. A parser that
   reads tiers out of `seven_day_<tier>` keys finds nothing here, which is why
   production answered `claude.tiers: []` for every account.

   The element shapes of `limits[]` and `seven_day_breakdown.rows[]` were
   captured by one masked read per account on two accounts (key names and label
   strings only): see `providerLimits` below. On both, the codenamed
   `nimbus_quill` window matched neither the Fable entry's percent nor its
   reset, so it is a separate pool. */
function usagePayloadWithCodenamedTier(limits?: unknown[]): Record<string, unknown> {
  const resets = "2026-09-26T08:00:00.000Z";
  const window = (utilization: number) => ({
    utilization,
    resets_at: resets,
    // Invented figures; the provider's own are never read into a transcript.
    limit_dollars: 100,
    used_dollars: utilization,
    remaining_dollars: 100 - utilization,
    locked_reason: null,
  });
  return {
    five_hour: { ...window(12), resets_at: "2026-09-19T14:00:00.000Z" },
    seven_day: window(30),
    // Every tier-shaped key the provider sends for this account, all null.
    seven_day_opus: null,
    seven_day_sonnet: null,
    seven_day_oauth_apps: null,
    seven_day_cowork: null,
    seven_day_omelette: null,
    // The codenamed top-level buckets. Only one carries a window.
    tangelo: null,
    iguana_necktie: null,
    omelette_promotional: null,
    nimbus_quill: window(88),
    cinder_cove: null,
    copper_kite: null,
    harbor_lantern: null,
    wattle_ember: null,
    amber_ladder: null,
    juniper_tide: null,
    cedar_ember: null,
    amber_gauge: null,
    ...(limits ? { limits } : {}),
    seven_day_breakdown: {
      as_of: resets,
      // A window-shaped object nested here must never become a row: the scan
      // is over top-level buckets, and per-model usage inside the week is not
      // a window of its own.
      rows: [
        { key: "claude_code", display_name: "Claude Code", percent: 21 },
        { key: "chat", display_name: "Chats", percent: 5 },
        { key: "cowork", display_name: "Cowork", percent: 0 },
        { key: "other", display_name: "Other", percent: 4 },
      ],
      window_started_at: "2026-09-19T08:00:00.000Z",
    },
    extra_usage: null,
    spend: null,
    member_dashboard_available: false,
  };
}

/** `limits[]` as the provider sends it, captured live with every number masked:
    the general session and week, then one `weekly_scoped` entry per metered
    model, naming the model only by `display_name`. Values here are invented. */
function providerLimits(fablePercent: number): unknown[] {
  const week = "2026-09-26T08:00:00.000000+00:00";
  return [
    { kind: "session", group: "session", percent: 12, severity: "normal", resets_at: "2026-09-19T14:00:00.000000+00:00", scope: null, is_active: true },
    { kind: "weekly_all", group: "weekly", percent: 30, severity: "normal", resets_at: week, scope: null, is_active: false },
    { kind: "weekly_scoped", group: "weekly", percent: fablePercent, severity: "normal", resets_at: week, scope: { model: { id: null, display_name: "Fable" }, surface: null }, is_active: false },
  ];
}

async function readUsage(payload: Record<string, unknown>) {
  const credentials = path.join(process.env.LLV_CLAUDE_HOME!, ".credentials.json");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(payload)) as unknown as typeof fetch;
  try { return await fetchClaudeLimits(credentials); } finally { globalThis.fetch = realFetch; }
}

type UsageData = Awaited<ReturnType<typeof fetchClaudeLimits>>["data"];

async function usageRowLabels(data: UsageData): Promise<string[]> {
  const { limitRows } = await import("@/components/AccountsPanel");
  const { reconcileQuotaReadings } = await import("./rateLimit");
  const { translate } = await import("./i18n");
  const quota = reconcileQuotaReadings({ limits: data, observedAt: Date.now() / 1000, stale: false, source: "live" }, null, Date.now() / 1000);
  return limitRows(quota, (key, params) => translate("en", key, params)).map((row) => row.label);
}

function usageGate(data: UsageData, model: string) {
  const now = Date.now();
  return effectiveRemaining({
    engine: "claude" as const,
    accountId: "default",
    authenticated: true,
    limits: data,
    provenance: { source: "live" as const, reason: null, staleSince: null },
    observedAt: now,
    authCheckedAt: now,
  }, now, { model });
}

test("Fable's line is read from the provider's model-scoped limits entry, and a Fable spawn is gated on it (#1839)", async () => {
  const resetsAt = Math.round(Date.parse("2026-09-26T08:00:00.000Z") / 1000);
  const live = await readUsage(usagePayloadWithCodenamedTier(providerLimits(64)));
  expect(live.source).toBe("live");
  /* The Fable window is the scoped entry's; the codenamed bucket beside it is
     another pool and does not become a row while the list names a model. */
  expect(live.data?.tiers).toEqual([
    { usedPercent: 64, resetsAt, windowMinutes: 10_080, tier: "fable", label: "Fable" },
  ]);
  expect(await usageRowLabels(live.data)).toEqual(["5h", "Week", "Fable · Week"]);
  expect(usageGate(live.data, "fable")).toEqual({ percent: 36, window: "tier:fable" });
  expect(usageGate(live.data, "opus")).toEqual({ percent: 70, window: "weekly" });
});

test("an accounting pool in limits[] never becomes a model tier or gates Fable, inline or through a bucket (#1839 review)", async () => {
  const resetsAt = Math.round(Date.parse("2026-09-26T08:00:00.000Z") / 1000);
  const legitimate = { kind: "weekly_scoped", group: "weekly", percent: 40, resets_at: "2026-09-26T08:00:00Z", scope: { model: { id: null, display_name: "Fable" }, surface: null } };
  const cases: unknown[][] = [
    // Inline: the pool carries its own exhausted window and names Fable.
    [{ limit_type: "seven_day_oauth_apps", name: "Fable OAuth apps", model: "claude-fable", utilization: 100 }],
    // Scoped to a pool surface rather than a model tier.
    [{ kind: "weekly_scoped", group: "weekly", percent: 100, resets_at: "2026-09-26T08:00:00Z", scope: { model: { id: null, display_name: "Fable" }, surface: "oauth_apps" } }],
    // Bucket-referencing: the pool points at the codenamed bucket's window.
    [{ limit_type: "seven_day_oauth_apps", bucket: "nimbus_quill", model: "claude-fable" }],
    [{ kind: "extra_usage", bucket: "nimbus_quill", scope: { model: { id: "claude-fable", display_name: "Fable" } } }],
  ];
  for (const limits of cases) {
    const alone = await readUsage(usagePayloadWithCodenamedTier(limits));
    expect(alone.data?.tiers?.map((tier) => tier.tier)).toEqual(["nimbus_quill"]);
    expect(usageGate(alone.data, "fable")).toEqual({ percent: 70, window: "weekly" });
    // Beside a legitimate Fable entry, the pool changes nothing about it.
    const beside = await readUsage(usagePayloadWithCodenamedTier([...limits, legitimate]));
    expect(beside.data?.tiers).toEqual([{ usedPercent: 40, resetsAt, windowMinutes: 10_080, tier: "fable", label: "Fable" }]);
    expect(usageGate(beside.data, "fable")).toEqual({ percent: 60, window: "tier:fable" });
  }
});

test("a human display name outranks a machine name, and a codename never reaches the row (#1839 review)", async () => {
  const labelled = await readUsage(usagePayloadWithCodenamedTier([
    { limit_type: "nimbus_quill", name: "nimbus_quill", display_name: "Fable", model: "claude-fable" },
  ]));
  expect(labelled.data?.tiers?.map((tier) => [tier.tier, tier.label])).toEqual([["fable", "Fable"]]);
  expect(await usageRowLabels(labelled.data)).toEqual(["5h", "Week", "Fable · Week"]);
  expect(usageGate(labelled.data, "fable")).toEqual({ percent: 12, window: "tier:fable" });
  const { claudeTierDisplayName } = await import("./agent/models");
  expect(claudeTierDisplayName(labelled.data!.tiers![0].tier, labelled.data!.tiers![0].label)).toBe("Fable");

  // A machine name alone is no label: the model's own name stands.
  const machineOnly = await readUsage(usagePayloadWithCodenamedTier([
    { limit_type: "nimbus_quill", name: "nimbus_quill", model: "claude-fable" },
  ]));
  expect(machineOnly.data?.tiers?.map((tier) => [tier.tier, tier.label ?? null])).toEqual([["fable", null]]);
  expect(await usageRowLabels(machineOnly.data)).toEqual(["5h", "Week", "Fable · Week"]);

  // `name: "Fable"` is a human label and is kept.
  const named = await readUsage(usagePayloadWithCodenamedTier([{ limit_type: "nimbus_quill", name: "Fable" }]));
  expect(named.data?.tiers?.map((tier) => [tier.tier, tier.label])).toEqual([["fable", "Fable"]]);
});

test("a tier the provider meters under a codename becomes its own window, labelled and gated by the model it names (#1839)", async () => {
  const resetsAt = Math.round(Date.parse("2026-09-26T08:00:00.000Z") / 1000);
  const credentials = path.join(process.env.LLV_CLAUDE_HOME!, ".credentials.json");
  const read = async (payload: Record<string, unknown>) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json(payload)) as unknown as typeof fetch;
    try { return await fetchClaudeLimits(credentials); } finally { globalThis.fetch = realFetch; }
  };
  const { limitRows } = await import("@/components/AccountsPanel");
  const { reconcileQuotaReadings } = await import("./rateLimit");
  const { translate } = await import("./i18n");
  const rowLabels = (data: Awaited<ReturnType<typeof fetchClaudeLimits>>["data"]) => {
    const quota = reconcileQuotaReadings({ limits: data, observedAt: Date.now() / 1000, stale: false, source: "live" }, null, Date.now() / 1000);
    return limitRows(quota, (key, params) => translate("en", key, params)).map((row) => row.label);
  };
  const gate = (data: Awaited<ReturnType<typeof fetchClaudeLimits>>["data"], model: string) => {
    const now = Date.now();
    return effectiveRemaining({
      engine: "claude" as const,
      accountId: "default",
      authenticated: true,
      limits: data,
      provenance: { source: "live" as const, reason: null, staleSince: null },
      observedAt: now,
      authCheckedAt: now,
    }, now, { model });
  };

  /* The provider's own labelled list names the window and the model it meters,
     so the row reads as the operator's model and the gate finds Fable's own
     window under a bucket key that never says "fable". */
  const labelled = await read(usagePayloadWithCodenamedTier([
    { limit_type: "five_hour", name: "Session" },
    { limit_type: "seven_day", name: "Weekly" },
    { limit_type: "nimbus_quill", name: "Fable", model: "claude-fable-5-1" },
  ]));
  expect(labelled.source).toBe("live");
  expect(labelled.data?.weekly).toMatchObject({ usedPercent: 30 });
  expect(labelled.data?.tiers).toEqual([
    { usedPercent: 88, resetsAt, windowMinutes: 10_080, tier: "fable", label: "Fable" },
  ]);
  expect(rowLabels(labelled.data)).toEqual(["5h", "Week", "Fable · Week"]);
  expect(gate(labelled.data, "fable")).toEqual({ percent: 12, window: "tier:fable" });
  expect(gate(labelled.data, "sonnet")).toEqual({ percent: 70, window: "weekly" });

  /* The same payload whose `limits[]` says nothing this parser can use — the
     shape was never captured, so it has to be allowed to be anything. The
     window is still read from the bucket and still rendered; with nothing
     attributing it to a model, it is named for its bucket rather than shown
     raw as `nimbus_quill`, and no spawn is refused on another tier's number. */
  const unattributed = await read(usagePayloadWithCodenamedTier([{ foo: 1 }, "opaque", null]));
  expect(unattributed.data?.tiers).toEqual([
    { usedPercent: 88, resetsAt, windowMinutes: 10_080, tier: "nimbus_quill" },
  ]);
  expect(rowLabels(unattributed.data)).toEqual(["5h", "Week", "Nimbus Quill · Week"]);
  expect(gate(unattributed.data, "fable")).toEqual({ percent: 70, window: "weekly" });

  /* An entry for one of the two general windows is never adopted as a tier,
     however it is labelled: filing the 5-hour window under the model its label
     names would show a session number as a week and gate that model on it. */
  const generalNamed = await read(usagePayloadWithCodenamedTier([
    { limit_type: "five_hour", name: "Opus session", model: "claude-opus-5" },
    { limit_type: "nimbus_quill", name: "Fable" },
  ]));
  expect(generalNamed.data?.tiers).toEqual([
    { usedPercent: 88, resetsAt, windowMinutes: 10_080, tier: "fable", label: "Fable" },
  ]);
  expect(generalNamed.data?.session).toMatchObject({ usedPercent: 12, windowMinutes: 300 });

  // No `limits` key at all is the same story: the bucket scan stands alone.
  const bucketsOnly = await read(usagePayloadWithCodenamedTier());
  expect(bucketsOnly.data?.tiers?.map((tier) => tier.tier)).toEqual(["nimbus_quill"]);
});

test("a cached snapshot an older parser wrote never holds back a tier the live payload carries (#1839)", async () => {
  resetLimitsCache();
  const now = Date.now();
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  /* What production was serving: a snapshot the pre-#1839 parser wrote, with an
     empty tier list, held alive by the provider's 429 backoff. The backoff is
     what made a correct parser show nothing — the read never happened. */
  fs.writeFileSync(cacheFile, JSON.stringify({
    version: 2,
    engines: {
      claude: {
        default: {
          at: now,
          data: { session: { usedPercent: 11, resetsAt: Math.floor(now / 1000) + 3_600 }, weekly: { usedPercent: 30, resetsAt: Math.floor(now / 1000) + 86_400 }, tiers: [], plan: "max", capturedAt: Math.floor(now / 1000) },
          provenance: { source: "cache", reason: "oauth-rate-limited", staleSince: null, retryAt: new Date(now + 15 * 60_000).toISOString() },
          retryAt: now + 15 * 60_000,
          consecutive429s: 4,
        },
      },
      codex: {},
    },
  }));
  const request = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json(usagePayloadWithCodenamedTier(providerLimits(64)))) as unknown as typeof fetch);
  try {
    const payload = await readLimits({ codexLiveReader, now: () => now });
    expect(request).toHaveBeenCalledTimes(1);
    expect(payload.claude?.tiers?.map((tier) => [tier.tier, tier.label])).toEqual([["fable", "Fable"]]);
    expect(payload.provenance.claude.source).toBe("live");
    // The entry the new parser wrote carries its generation, so the next read
    // rests on the backoff again rather than going live every poll.
    const disk = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { engines: { claude: Record<string, { parser?: number }> } };
    expect(disk.engines.claude.default.parser).toBe(3);
  } finally { request.mockRestore(); resetLimitsCache(); }
});

/* ---- One usage snapshot per account, shared by the footer and the accounts path ---- */

const { AgentRegistry } = await import("@/lib/agent/registry");
const { QuotaController } = await import("@/lib/accounts/migration/quotaController");

function claudeAccountFixture() {
  return { id: "default", label: "Main", kind: "legacy" as const, home: process.env.LLV_CLAUDE_HOME!, projectsDir: path.join(process.env.LLV_CLAUDE_HOME!, "projects"), authPresent: true, createdAt: 0 };
}

/** The accounts path as production wires it: the quota controller over the
    production Claude probe, with only the CLI's auth-status read stubbed. */
async function accountsPath(registry: InstanceType<typeof AgentRegistry>) {
  const { claudeQuotaObservation } = await import("@/lib/accounts/migration/quotaController");
  const account = claudeAccountFixture();
  const port = {
    list: () => [account],
    active: () => account.id,
    probe: (_engine: "claude" | "codex", _candidate: unknown, now: number, options?: { force?: boolean }) =>
      claudeQuotaObservation(account, now, { ...options, authStatus: async () => ({ loggedIn: true }) }),
  };
  return { port, controller: new QuotaController(registry, port as never) };
}

/** What production held: a snapshot the older parser wrote with no tiers,
    resting on a 429 backoff that the footer path kept extending. */
function writeTierlessThrottledCache(now: number): void {
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    version: 2,
    engines: {
      claude: {
        default: {
          at: now - 60_000,
          data: { session: { usedPercent: 11, resetsAt: Math.floor(now / 1000) + 3_600 }, weekly: { usedPercent: 35, resetsAt: Math.floor(now / 1000) + 86_400 }, tiers: [], plan: "max", capturedAt: null },
          provenance: { source: "cache", reason: "oauth-rate-limited", staleSince: new Date(now - 20 * 60_000).toISOString(), retryAt: new Date(now + 15 * 60_000).toISOString() },
          retryAt: now + 15 * 60_000,
          consecutive429s: 4,
          parser: 3,
        },
      },
      codex: {},
    },
  }));
  delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;
}

test("the footer answers with the tier the accounts path recorded while its own path is rate-limited (#1849)", async () => {
  resetLimitsCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-shared-snapshot-"));
  const now = Date.now();
  writeTierlessThrottledCache(now);
  const request = spyOn(globalThis, "fetch").mockImplementation((async () => new Response(null, { status: 429 })) as unknown as typeof fetch);
  try {
    const registry = new AgentRegistry(path.join(root, "registry.json"));
    const account = claudeAccountFixture();
    /* The accounts path already holds a live snapshot with the Fable tier. */
    const live = await readUsage(usagePayloadWithCodenamedTier(providerLimits(16)));
    await new QuotaController(registry, {
      list: () => [account],
      active: () => account.id,
      probe: async (engine, candidate, observedAt) => ({ engine, accountId: candidate.id, authenticated: true, authCheckedAt: observedAt, limits: live.data, provenance: { source: "live", reason: null, staleSince: null }, observedAt }),
    }, "boot", () => now).tick("claude");

    const payload = await readLimits({ codexLiveReader, now: () => now + 1_000 });
    expect(payload.claude?.tiers?.map((tier) => [tier.tier, tier.label, tier.usedPercent])).toEqual([["fable", "Fable", 16]]);

    /* The next accounts tick meets the same backoff; the older tierless
       snapshot does not replace the newer one with the tier on either path. */
    await (await accountsPath(registry)).controller.tick("claude");
    expect(registry.readOnlySnapshot().quotaObservations.claude.default?.limits?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
    const later = await readLimits({ codexLiveReader, now: () => now + 2_000 });
    expect(later.claude?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
    const { adoptClaudeLimitsSnapshot } = await import("./limits");
    expect(adoptClaudeLimitsSnapshot("default", { ...live.data!, tiers: [] }, now - 1, now + 3_000)).toBeFalse();
    expect((await readLimits({ codexLiveReader, now: () => now + 3_000 })).claude?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
    expect(request).toHaveBeenCalledTimes(0);
  } finally { request.mockRestore(); resetLimitsCache(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("both paths refreshing one account inside the window call the provider once, and share one backoff (#1849)", async () => {
  resetLimitsCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-shared-snapshot-"));
  const now = Date.now();
  let status = 200;
  const request = spyOn(globalThis, "fetch").mockImplementation((async () => status === 200
    ? Response.json(usagePayloadWithCodenamedTier(providerLimits(16)))
    : new Response(null, { status })) as unknown as typeof fetch);
  try {
    const registry = new AgentRegistry(path.join(root, "registry.json"));
    const { controller } = await accountsPath(registry);
    await controller.tick("claude");
    expect(request).toHaveBeenCalledTimes(1);
    expect(registry.readOnlySnapshot().quotaObservations.claude.default?.limits?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
    const footer = await readLimits({ codexLiveReader, now: () => Date.now() });
    expect(request).toHaveBeenCalledTimes(1);
    expect(footer.claude?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);

    /* The footer's read after the window meets a 429; the accounts path's
       next tick rests on that backoff instead of calling again. */
    status = 429;
    const throttled = await readLimits({ codexLiveReader, now: () => now + 120_000 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(throttled.provenance.claude.reason).toBe("oauth-rate-limited");
    expect(throttled.claude?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
    await new QuotaController(registry, (await accountsPath(registry)).port as never, "boot", () => now + 125_000).tick("claude");
    expect(request).toHaveBeenCalledTimes(2);
    expect(registry.readOnlySnapshot().quotaObservations.claude.default?.limits?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
  } finally { request.mockRestore(); resetLimitsCache(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("an operator's live re-read lands in the snapshot the footer answers from, with one provider read (#1849)", async () => {
  resetLimitsCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-shared-snapshot-"));
  const now = Date.now();
  writeTierlessThrottledCache(now);
  const request = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json(usagePayloadWithCodenamedTier(providerLimits(16)))) as unknown as typeof fetch);
  try {
    const registry = new AgentRegistry(path.join(root, "registry.json"));
    const { refreshAccountLimits } = await import("@/lib/accounts/liveLimits");
    const result = await refreshAccountLimits("claude", "default", { registry, probe: (await accountsPath(registry)).port as never, now });
    expect(result.kind).toBe("refreshed");
    expect(request).toHaveBeenCalledTimes(1);
    const footer = await readLimits({ codexLiveReader, now: () => now + 1_000 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(footer.claude?.tiers?.map((tier) => tier.tier)).toEqual(["fable"]);
    expect(footer.provenance.claude.source).toBe("live");
  } finally { request.mockRestore(); resetLimitsCache(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a snapshot the other process wrote is what the next read answers from (#1849)", async () => {
  resetLimitsCache();
  const now = Date.now();
  const request = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json(usagePayloadWithCodenamedTier(providerLimits(16)))) as unknown as typeof fetch);
  try {
    await readLimits({ codexLiveReader, now: () => now });
    expect(request).toHaveBeenCalledTimes(1);
    /* The inventory sidecar's quota tick writes the same file from its own
       process; this one's copy in memory must not outlive that write. */
    const cacheFile = path.join(process.env.LLV_STATE_DIR!, "limits-cache.json");
    const written = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    expect(written.engines.claude.default.data.weekly.usedPercent).not.toBe(77);
    written.engines.claude.default.data.weekly.usedPercent = 77;
    fs.writeFileSync(cacheFile, JSON.stringify(written));
    fs.utimesSync(cacheFile, new Date(), new Date(Date.now() + 5_000));
    const payload = await readLimits({ codexLiveReader, now: () => now + 2_000 });
    expect(payload.claude?.weekly?.usedPercent).toBe(77);
    expect(request).toHaveBeenCalledTimes(1);
  } finally { request.mockRestore(); resetLimitsCache(); }
});

test("live reads and offline fallback exclude foreign and unregistered quota in a mixed store", async () => {
  resetLimitsCache();
  const account = createManagedCodexAccount("account A"), other = createManagedCodexAccount("account B");
  setActiveCodexAccount(account.id);
  const now = Date.parse("2026-10-18T12:00:00Z"), reset = now / 1000 + 86400;
  const event = (used: number, at: number) => JSON.stringify({ timestamp: new Date(at).toISOString(),
    payload: { rate_limits: { primary: { used_percent: used, window_minutes: 10080, resets_at: reset }, plan_type: "pro" } } }) + "\n";
  const dir = path.join(account.sessionsDir, "2026", "10", "18");
  fs.mkdirSync(dir, { recursive: true });
  const own = path.join(dir, "own.jsonl"), foreign = path.join(dir, "foreign.jsonl");
  fs.writeFileSync(own, event(25, now - 1000)); attributeQuotaFixture(own, account.id);
  fs.writeFileSync(foreign, event(100, now)); attributeQuotaFixture(foreign, other.id);
  fs.writeFileSync(path.join(dir, "unknown.jsonl"), event(99, now));
  const offline = async () => { throw new Error("fixture offline"); };
  expect((await readCodexLimits({ account, liveReader: offline, now: () => now })).data?.weekly?.usedPercent).toBe(25);
  const read = await readCodexLimits({ account, now: () => now, liveReader: async () => ({
    primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: reset }, secondary: null, planType: "pro",
  }) });
  expect(read.data?.weekly?.usedPercent).toBe(30);
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  try {
    await readLimits({ now: () => now, codexLiveReader: offline });
    const { readHistory } = await import("./limitsHistoryStore");
    // The offline fallback serves A's own transcript reading, which the
    // backfill rereads under current custody; forward history keeps only live.
    expect(readHistory().series[`codex|${account.id}|weekly`]).toBeUndefined();
  } finally { globalThis.fetch = fetchBefore; resetLimitsCache(); }
});

test("a transcript reading whose custody is later quarantined never stays in forward history, burndown or calibration input", async () => {
  const { setSystemTime } = await import("bun:test");
  const { agentRegistry, closeAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const { QuotaController, codexObservationFromProbe } = await import("@/lib/accounts/migration/quotaController");
  const { historySamples, readHistory } = await import("./limitsHistoryStore");
  resetLimitsCache();
  const account = createManagedCodexAccount("custody account A");
  setActiveCodexAccount(account.id);
  const at = (clock: string) => Date.parse(`2026-10-20T${clock}:00.000Z`);
  const weeklyReset = at("12:00") / 1000 + 5 * 86_400, sessionReset = at("12:00") / 1000 + 4 * 3600;
  const file = path.join(account.sessionsDir, "2026", "10", "20", "reused.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A holds verified custody of the rollout; B's 96% weekly reading lands in it at 13:00.
  writeQuotaFixture(file, JSON.stringify({ timestamp: new Date(at("13:00")).toISOString(), payload: { rate_limits: {
    primary: { used_percent: 96, window_minutes: 10080, resets_at: weeklyReset }, plan_type: "pro" } } }) + "\n");
  const session = (usedPercent: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: sessionReset });
  const weekly = (usedPercent: number) => ({ usedPercent, windowDurationMins: 10080, resetsAt: weeklyReset });
  let rateLimits: { primary: ReturnType<typeof session>; secondary: ReturnType<typeof weekly> | null; planType: string } =
    { primary: session(10), secondary: null, planType: "pro" };
  let now = at("13:01");
  const tick = () => new QuotaController(agentRegistry(), {
    list: () => [account], active: () => account.id, credentialIdentity: () => "stable-fixture",
    probe: async (_engine, _candidate, probedAt) => codexObservationFromProbe(account, {
      account: { account: null, requiresOpenaiAuth: true }, rateLimits, resetCredits: null, authenticated: true, envelope: null,
    }, probedAt),
  }, "custody-fixture-boot", () => now).tick("codex");
  const inventory = (accountId: string, observedAt: string) => agentRegistry().reconcileConversations([{
    engine: "codex", path: file, accountId, launchProfile: emptyLaunchProfile(), observedAt,
    turn: { state: "idle", source: "empty", terminalAt: null },
  }]);
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  try {
    // 13:01: A's authenticated probe reports only its session window.
    await tick();
    // 14:00: inventory discovers B on the rollout; then a restart, and the binding returns to A.
    inventory("custody-account-b", new Date(at("14:00")).toISOString());
    closeAgentRegistryForTests();
    inventory(account.id, new Date(at("15:00")).toISOString());
    now = at("15:10");
    rateLimits = { primary: session(12), secondary: weekly(20), planType: "pro" };
    await tick();
    const nowS = now / 1000;
    // Each stored sample keeps the reset moment of the window it read.
    expect(historySamples("codex", account.id, "weekly", nowS)).toEqual([{ t: nowS, remaining: 80, resetsAt: weeklyReset }]);
    expect(historySamples("codex", account.id, "session", nowS)).toEqual([
      { t: at("13:01") / 1000, remaining: 90, resetsAt: sessionReset }, { t: nowS, remaining: 88, resetsAt: sessionReset },
    ]);
    // Rate calibration reads exactly this store.
    expect(Object.entries(readHistory().series).filter(([key]) => key.startsWith(`codex|${account.id}|`))
      .flatMap(([, samples]) => samples).some(sample => sample.remaining === 4)).toBe(false);
    setSystemTime(new Date(now));
    resetLimitsCache();
    const burndown = await readBurndown({ codexLiveReader: async () => rateLimits });
    expect(burndown.codex!.weekly.samples).toEqual([{ t: nowS, remaining: 80 }]);
    expect(burndown.codex!.session.samples.map(sample => sample.remaining)).toEqual([90, 88]);
  } finally { setSystemTime(); globalThis.fetch = fetchBefore; resetLimitsCache(); }
});
