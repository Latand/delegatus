import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CodexAccount } from "./codex";
import type { CodexQuotaProbe } from "./codexRuntime";
import type { QuotaProbePort } from "./migration/quotaController";
import type { QuotaObservation } from "./migration/quotaPolicy";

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
      const rows = reader.quotaObservations("codex").filter(row => row.accountId === account.id);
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
    const exhausted = liveAnswer(true);
    exhausted.rateLimits.primary!.usedPercent = 100;
    exhausted.rateLimits.credits = { hasCredits: false, balance: "0", unlimited: false };
    probeQuota.mockResolvedValueOnce(exhausted);
    await refreshQuota();
    const [liveHold] = read();
    expect(liveHold).toMatchObject({
      authenticated: true, authCheckedAt: iso(confirmedAt), observedAt: iso(confirmedAt),
      limits: { session: { usedPercent: 100 }, credits: { balance: "0" } },
      provenance: { source: "live" },
    });
    expect(select([liveHold!])).toEqual({ kind: "exhausted", resetsAt: confirmedAt / 1_000 + 3600 });
    expect(() => voice([liveHold!])).toThrow("CODEX_LIMIT_REACHED");

    now += 1_000;
    const olderFallback = await refreshQuota();
    if (refresh === "manual") expect(olderFallback).toMatchObject({
      kind: "refreshed", probed: { authenticated: null, observedAt: capturedAt },
    });
    const held = read();
    expect(held).toEqual([liveHold]);
    expect(select(held)).toEqual({ kind: "exhausted", resetsAt: confirmedAt / 1_000 + 3600 });
    expect(() => voice(held)).toThrow("CODEX_LIMIT_REACHED");

    capturedAt = now;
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
      authenticated: false, authCheckedAt: iso(signedOutAt), confirmedSignOut: true, observedAt: iso(capturedAt),
      provenance: { source: "transcript", reason: "transcript-fallback" },
    });
    expect(accountProjection(signedOut, true, now).auth).toMatchObject({ state: "signed_out", checkedAt: iso(signedOutAt) });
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
    const oldFallback = { ...legacy, observedAt: iso(now), authCheckedAt: iso(now) };
    registry.recordQuotaObservation({ ...oldFallback, limits: { ...legacy.limits!, capturedAt: 8.64e12 + 1 } });
    expect(read()[0]).toMatchObject({ authenticated: null, authCheckedAt: null, observedAt: iso(now) });
    registry.recordQuotaObservation(oldFallback);
    const legacyRows = read();
    expect(legacyRows[0]).toMatchObject({ authenticated: null, authCheckedAt: null, observedAt: iso(capturedAt),
      limits: signedOut.limits, provenance: signedOut.provenance });
    expect(accountProjection(legacyRows[0], true, now).limits.checkedAt).toBe(iso(capturedAt));
    expect(select(legacyRows)).toEqual(available);
    expect(voice(legacyRows)).toEqual(account);

    const newerCapture = now - 1_000;
    expect(newerCapture).toBeGreaterThan(capturedAt);
    writeTranscript(newerCapture);
    await refreshQuota();
    expect(read()[0]).toMatchObject({ authenticated: null, authCheckedAt: null, observedAt: iso(newerCapture),
      limits: { capturedAt: newerCapture / 1_000 }, provenance: { source: "transcript", reason: "transcript-fallback" } });

    const ambiguousAt = now;
    registry.recordQuotaObservation({
      ...legacy, observedAt: iso(ambiguousAt), authCheckedAt: iso(ambiguousAt),
      provenance: { source: "cache", reason: "quota-probe-failed", staleSince: iso(ambiguousAt) },
    });
    const ambiguousRows = read();
    expect(ambiguousRows[0]).not.toHaveProperty("confirmedSignOut");
    expect(accountProjection(ambiguousRows[0], true, now).auth).toMatchObject({ state: "error", checkedAt: iso(ambiguousAt) });
    expect(select(ambiguousRows)).toEqual(unavailable);
    expect(() => voice(ambiguousRows)).toThrow("NO_CODEX_ACCOUNT");

    capturedAt = now + 1_000;
    writeTranscript(capturedAt);
    now += 2_000;
    await refreshQuota();
    const carriedAmbiguous = read();
    expect(carriedAmbiguous[0]).toMatchObject({
      authenticated: false, authCheckedAt: iso(ambiguousAt), confirmedSignOut: false, observedAt: iso(capturedAt),
      provenance: { source: "transcript", reason: "transcript-fallback" },
    });
    expect(accountProjection(carriedAmbiguous[0], true, now).auth).toMatchObject({ state: "error", checkedAt: iso(ambiguousAt) });
    expect(select(carriedAmbiguous)).toEqual(unavailable);
    expect(() => voice(carriedAmbiguous)).toThrow("NO_CODEX_ACCOUNT");
    expect(accountProjection(carriedAmbiguous[0], true, ambiguousAt + 300_001).auth.state).toBe("unknown");

    // Let a completed sign-in wait to commit while the other refresh writes
    // newer transcript quota carrying the previous sign-out.
    now += 1_000;
    probeQuota.mockResolvedValueOnce(liveAnswer(false));
    await refreshQuota();
    const raceSignOutAt = now;
    const raceAuthAt = now + 1_000;
    now = raceAuthAt;
    const authRead = Promise.withResolvers<QuotaObservation>();
    const finish = Promise.withResolvers<void>();
    const peerHome = path.join(directory, "peer");
    const peer = { ...account, id: "account-peer", home: peerHome, sessionsDir: path.join(peerHome, "sessions"), authPresent: false };
    const delayedProbe: QuotaProbePort = {
      ...probe,
      list: () => refresh === "periodic" ? [account, peer] : [account],
      async probe(engine, candidate, at, options) {
        if (candidate.id === peer.id) {
          await finish.promise;
          return liveQuotaProbe.probe(engine, candidate, at, options);
        }
        const result = await liveQuotaProbe.probe(engine, candidate, at, options);
        authRead.resolve(result);
        if (refresh === "manual") await finish.promise;
        return result;
      },
    };
    probeQuota.mockResolvedValueOnce(liveAnswer(true));
    const earlier = refresh === "periodic"
      ? new QuotaController(registry, delayedProbe, "fixture-sweep", () => now).tick("codex")
      : refreshAccountLimits("codex", account.id, { registry, probe: delayedProbe, now });
    try {
      const completed = await Promise.race([authRead.promise, earlier.then(() => {
        throw new Error("refresh settled before observing auth");
      })]);
      expect(completed).toMatchObject({ authenticated: true, authCheckedAt: raceAuthAt, observedAt: raceAuthAt });
      capturedAt = raceAuthAt + 1_000;
      writeTranscript(capturedAt);
      now = capturedAt + 1_000;
      if (refresh === "periodic") await refreshAccountLimits("codex", account.id, { registry, probe, now });
      else await controller.tick("codex");
      const during = read();
      expect(during[0]).toMatchObject({ authenticated: false, confirmedSignOut: true, authCheckedAt: iso(raceSignOutAt),
        observedAt: iso(capturedAt), provenance: { source: "transcript", reason: "transcript-fallback" } });
      expect(select(during)).toEqual(unavailable);
      expect(() => voice(during)).toThrow("NO_CODEX_ACCOUNT");
    } finally {
      finish.resolve();
      await earlier;
    }
    const restored = read();
    expect(restored[0]).toMatchObject({ authenticated: true, authCheckedAt: iso(raceAuthAt), observedAt: iso(capturedAt),
      limits: { capturedAt: capturedAt / 1_000, session: { usedPercent: 31 }, weekly: null },
      provenance: { source: "transcript", reason: "transcript-fallback" } });
    expect(restored[0]).not.toHaveProperty("confirmedSignOut");
    expect(select(restored)).toEqual(available);
    expect(voice(restored)).toEqual(account);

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
