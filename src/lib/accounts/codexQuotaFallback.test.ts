import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CodexAccount } from "./codex";
import type { CodexQuotaProbe } from "./codexRuntime";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-quota-fallback-"));
const previousState = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(root, "state");

const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { attributeQuotaFixture } = await import("@/lib/limitsQuota.fixture");
const { selectVoiceAccount } = await import("@/lib/voiceCompanion/codexProvider");
const { selectHeadlessAccount, accountQuotaVerdict } = await import("./headlessSelection");
const { accountProjection } = await import("./accountProjection");
const { ManagedCodexRuntime, setManagedCodexRuntimeForTests } = await import("./codexRuntime");
const { refreshAccountLimits } = await import("./liveLimits");
const { QuotaController, liveQuotaProbe } = await import("./migration/quotaController");

afterAll(() => {
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(root, { recursive: true, force: true });
});

const cases = [
  ["off", "periodic"], ["off", "manual"], ["sqlite", "periodic"], ["sqlite", "manual"],
] as const;

test.each(cases)("%s registry preserves Codex auth after a %s quota failure", async (sqliteMode, refresh) => {
  const directory = path.join(root, `${sqliteMode}-${refresh}`);
  fs.mkdirSync(directory);
  const open = () => new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode });
  const registry = open();
  const home = path.join(directory, "account");
  const account: CodexAccount = {
    id: "account-fixture", label: "Fixture", kind: "managed", home, sessionsDir: path.join(home, "sessions"),
    authPresent: true, loginPane: null, createdAt: 1,
  };
  const transcript = path.join(account.sessionsDir, "2026", "10", "17", "fixture.jsonl");
  let now = Date.parse("2026-10-17T07:00:00.000Z");
  const iso = (at: number) => new Date(at).toISOString();
  const fixtureError = new Error("synthetic quota probe failure");
  const runtime = new ManagedCodexRuntime({
    stateFile: path.join(directory, "login.json"),
    startClient: async () => { throw new Error("unexpected app-server launch"); },
  });
  const probeQuota = spyOn(runtime, "probeQuota").mockRejectedValue(fixtureError);
  setManagedCodexRuntimeForTests(runtime);
  setAgentRegistryForTests(registry);
  const probe = { ...liveQuotaProbe, list: () => [account], active: () => account.id };
  const controller = new QuotaController(registry, probe, "fixture-boot", () => now);
  const refreshQuota = () => refresh === "periodic" ? controller.tick("codex")
    : refreshAccountLimits("codex", account.id, { registry, probe, now });
  const read = () => {
    const reader = open();
    try {
      const rows = reader.quotaObservations("codex");
      expect(reader.readOnlySnapshot().quotaObservations.codex[account.id]).toEqual(rows[0]);
      return rows;
    } finally { reader.close(); }
  };
  const select = (rows: ReturnType<typeof read>, candidate = account) =>
    selectHeadlessAccount([candidate], rows, null, [], now);
  const voice = (rows: ReturnType<typeof read>, candidate = account) =>
    selectVoiceAccount([candidate], rows, [], null, now);
  const writeTranscript = (at: number) => {
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, JSON.stringify({
      timestamp: iso(at),
      type: "event_msg",
      payload: { type: "token_count", rate_limits: {
        primary: { used_percent: 31, window_minutes: 300, resets_at: at / 1_000 + 3600 },
        secondary: null, plan_type: "pro",
      } },
    }) + "\n");
  };
  const liveAnswer = (authenticated: boolean): CodexQuotaProbe => ({
    account: { account: authenticated ? { type: "chatgpt" } : null, requiresOpenaiAuth: !authenticated },
    rateLimits: {
      primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: now / 1_000 + 3600 },
      secondary: null, planType: "pro",
    },
    authenticated, envelope: null, resetCredits: null,
  });
  const available = { kind: "available", accountId: account.id };
  const unavailable = { kind: "unavailable" };

  try {
    const first = await refreshQuota();
    if (refresh === "manual") {
      expect(first).toEqual({ kind: "probe_failed", detail: fixtureError.message });
      expect(read()).toEqual([]);
    } else {
      expect(read()[0]).toMatchObject({ authenticated: null, authCheckedAt: null, limits: null,
        provenance: { source: "unavailable", reason: "quota-probe-failed" } });
    }
    const firstRows = read();
    expect(select(firstRows)).toEqual(available);
    expect(voice(firstRows)).toEqual(account);

    let capturedAt = now + 1_000;
    writeTranscript(capturedAt);
    attributeQuotaFixture(transcript, account.id);
    now += 2_000;
    await refreshQuota();
    const fallbackRows = read();
    expect(fallbackRows[0]).toMatchObject({
      authenticated: null, authCheckedAt: null, observedAt: iso(capturedAt),
      provenance: { source: "transcript", reason: "transcript-fallback", staleSince: null },
      limits: { capturedAt: capturedAt / 1_000, session: { usedPercent: 31, observedAt: capturedAt / 1_000 }, weekly: null },
    });
    expect(select(fallbackRows)).toEqual(available);
    expect(voice(fallbackRows)).toEqual(account);

    const confirmedAt = now + 1_000;
    now = confirmedAt;
    probeQuota.mockResolvedValueOnce(liveAnswer(true));
    await refreshQuota();
    expect(read()[0]).toMatchObject({ authenticated: true, authCheckedAt: iso(confirmedAt) });

    capturedAt = now + 1_000;
    writeTranscript(capturedAt);
    for (const delay of [2_000, 4_000, 300_001]) {
      now = confirmedAt + delay;
      const result = await refreshQuota();
      if (refresh === "manual") expect(result).toMatchObject({ kind: "refreshed", probed: { authenticated: null } });
      const rows = read();
      expect(rows[0]).toMatchObject({
        authenticated: true, authCheckedAt: iso(confirmedAt), observedAt: iso(capturedAt),
        provenance: { source: "transcript", reason: "transcript-fallback" },
      });
      expect(accountProjection(rows[0], true, now)).toMatchObject({
        auth: { state: delay <= 300_000 ? "authenticated" : "unknown", checkedAt: iso(confirmedAt) },
        limits: { state: "stale", checkedAt: iso(capturedAt) },
      });
      expect(accountQuotaVerdict(rows, account.id, now).capacity).toBe("unknown");
      expect(select(rows)).toEqual(available);
      expect(voice(rows)).toEqual(account);
      const noCredentials = { ...account, authPresent: false };
      expect(select(rows, noCredentials)).toEqual(unavailable);
      expect(() => voice(rows, noCredentials)).toThrow("NO_CODEX_ACCOUNT");
      expect(() => voice(rows, { ...account, kind: "legacy" })).toThrow("NO_CODEX_ACCOUNT");
    }

    fs.unlinkSync(transcript);
    now += 1_000;
    await refreshQuota();
    const carried = read();
    expect(carried[0]).toMatchObject({ authenticated: true, authCheckedAt: iso(confirmedAt), observedAt: iso(capturedAt) });
    expect(select(carried)).toEqual(available);
    expect(voice(carried)).toEqual(account);

    const signedOutAt = now + 1_000;
    writeTranscript(capturedAt);
    now = signedOutAt;
    probeQuota.mockResolvedValueOnce(liveAnswer(false));
    await refreshQuota();
    const explicitSignOut = read();
    expect(explicitSignOut[0]).toMatchObject({ authenticated: false, authCheckedAt: iso(signedOutAt) });
    expect(select(explicitSignOut)).toEqual(unavailable);
    expect(() => voice(explicitSignOut)).toThrow("NO_CODEX_ACCOUNT");

    capturedAt = now + 1_000;
    writeTranscript(capturedAt);
    now += 2_000;
    await refreshQuota();
    const signedOut = read()[0]!;
    expect(signedOut).toMatchObject({
      authenticated: false, authCheckedAt: iso(signedOutAt), observedAt: iso(capturedAt),
      provenance: { source: "transcript", reason: "transcript-fallback" },
    });
    expect(select([signedOut])).toEqual(unavailable);
    expect(() => voice([signedOut])).toThrow("NO_CODEX_ACCOUNT");

    fs.unlinkSync(transcript);
    now += 1_000;
    await refreshQuota();
    const noTranscript = read();
    expect(noTranscript[0]).toMatchObject({ authenticated: false, authCheckedAt: iso(signedOutAt), observedAt: iso(capturedAt) });
    expect(select(noTranscript)).toEqual(unavailable);
    expect(() => voice(noTranscript)).toThrow("NO_CODEX_ACCOUNT");

    now = signedOutAt + 300_001;
    expect(select(noTranscript)).toEqual(available);
    expect(voice(noTranscript)).toEqual(account);

    // Recreate the old fallback record through the durable writer.
    const { confirmedSignOut: _confirmedSignOut, ...legacy } = signedOut;
    registry.recordQuotaObservation({ ...legacy, observedAt: iso(now), authCheckedAt: iso(now) });
    const legacyRows = read();
    expect(legacyRows[0]).toMatchObject({ authenticated: null, authCheckedAt: null, observedAt: iso(now),
      limits: signedOut.limits, provenance: signedOut.provenance });
    expect(select(legacyRows)).toEqual(available);
    expect(voice(legacyRows)).toEqual(account);

    now += 1_000;
    const guarded = liveAnswer(true);
    guarded.rateLimits.primary!.usedPercent = 100;
    guarded.rateLimits.credits = { hasCredits: true, balance: "10", unlimited: false };
    probeQuota.mockResolvedValueOnce(guarded);
    await refreshQuota();
    writeTranscript(now + 1_000);
    now += 2_000;
    await refreshQuota();
    const blocked = read();
    expect(blocked[0]).toMatchObject({ authenticated: true, limits: { session: { usedPercent: 100 } } });
    expect(select(blocked)).toMatchObject({ kind: "exhausted" });
    expect(() => voice(blocked)).toThrow("CODEX_LIMIT_REACHED");
  } finally {
    probeQuota.mockRestore();
    setManagedCodexRuntimeForTests(null);
    setAgentRegistryForTests(null);
    registry.close();
  }
});
