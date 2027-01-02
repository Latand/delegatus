import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as registries from "@/lib/agent/registry";
import * as claude from "../claude";
import * as codex from "../codex";
import { parseAccountLimits } from "@/hooks/useEngineAccounts";
import { reconcileQuotaReadings, quotaReadingFromAccountLimits, quotaReadingFromEngineLimits } from "@/lib/rateLimit";
import * as events from "@/lib/events";
import * as credentials from "../claudeCredentials";
import { setSubscriptionApiConsent } from "../subscriptionApiConsent";
import { resolvePinnedSpawnAdmission } from "@/lib/runtime/structuredSpawn";
import { cachedLimitsProvenance, claudeAdmissionRead, claudeProbeDeferred, readLimits } from "@/lib/limits";
import { attributeQuotaFixture } from "@/lib/limitsQuota.fixture";
import { accountLimitRows } from "@/lib/mcp/compactAnswers";
import { AgentRegistry } from "@/lib/agent/registry";
import * as cli from "@/lib/agent/claudeHeadless";
import { effectiveRemaining, quotaFreshMs } from "./quotaPolicy";
import { accountProjection } from "../accountProjection";
import { proactiveAccountReserveError } from "../proactiveReserve";
import { creditGuardBlock } from "../creditGuard";
import { selectProjectAccount } from "../projectSelection";
import { turboAccountVerdict } from "@/lib/monitor/turbo";
import { turboReading } from "@/lib/monitor/turboRuntime";
import { accountQuotaVerdict, seatQuotaTriggerUsedPercent, selectHeadlessAccount } from "../headlessSelection";
import { refreshAccountLimits } from "../liveLimits";
import { QuotaController, claudeQuotaObservation, codexObservationFromProbe, durableQuotaObservation, type QuotaProbePort } from "./quotaController";

const start = Date.parse("2026-10-10T10:00:00Z");
const minute = 60_000;
const prior = process.env.LLV_STATE_DIR;
const roots: string[] = [];
afterEach(() => {
  delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;
  if (prior === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = prior;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-meter-"));
  roots.push(root);
  process.env.LLV_STATE_DIR = root;
  fs.writeFileSync(path.join(root, "subscription-api-consent.json"), JSON.stringify({ version: 1, enabled: false, source: "operator" }));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const accounts = [0, 1, 2, 3].map(index => {
    const home = path.join(root, String(index));
    const projectsDir = path.join(home, "projects");
    fs.mkdirSync(projectsDir, { recursive: true });
    return { id: String(index), home, projectsDir, label: "Fixture", kind: "managed" as const, authPresent: true, createdAt: 1 };
  });
  const calls: { id: string; at: number; command: string; bytes: number }[] = [];
  const meter = { now: start, reset: start + 7_200_000, timeout: false, weekly: [49, 49, 49, 90], busy: new Set<string>() };
  const working = spyOn(registry, "busyAccountCarriers").mockImplementation(() => [...meter.busy].map(accountId =>
    ({ engine: "claude", busy: true, accountId, ownership: null, launchProfile: null, path: "" })));
  const headless = spyOn(cli, "runHeadlessClaudeOnce").mockImplementation(async request => {
    const id = accounts.find(row => row.home === request.account.home)!.id;
    expect(request.prompt).toBe("/usage");
    // The fake CLI charges 4 KiB per process plus a full history for /usage.
    const history = [8_200_000_000, 4_000_000_000, 1_800_000_000, 6_000_000_000];
    calls.push({ id, at: meter.now, command: request.prompt, bytes: 4096 + history[Number(id)]! });
    if (meter.timeout) return { status: "timeout", records: [] };
    const resets_at = new Date(meter.reset).toISOString();
    return { status: "done", records: [{ type: "assistant", usage_report: { rate_limits: { limits: [
      { kind: "session", percent: 23, resets_at }, { kind: "weekly_all", percent: meter.weekly[Number(id)], resets_at },
    ] } } }, { type: "result", subtype: "success", local_command: "usage", num_turns: 0 }] };
  });
  const probe: QuotaProbePort = {
    list: () => accounts, active: () => "0",
    probe: async (_, account, now, options) => claudeQuotaObservation(accounts.find(item => item.id === account.id)!, now, { ...options, authStatus: async () => {
      calls.push({ id: account.id, at: now, command: "status", bytes: 4096 });
      return { loggedIn: true };
    } }),
  };
  const delays: number[] = [];
  const worker = new QuotaController(registry, probe, "fixture", () => meter.now, undefined, async ms => { delays.push(ms); });
  const poll = async (ms: number) => {
    meter.now = start + ms;
    await worker.tick("claude", undefined, { periodic: true });
  };
  return { registry, accounts, meter, delays, calls, probe, poll, close() { working.mockRestore(); headless.mockRestore(); registry.close(); } };
}

test("one hour of minute ticks for two idle, one busy and one 90% account", async () => {
  const f = fixture();
  f.meter.busy.add("2");
  try {
    let maxBusyAge = 0;
    for (let tick = 0; tick < 60; tick++) {
      await f.poll(tick * minute);
      const current = f.registry.quotaObservations("claude").find(row => row.accountId === "2")!;
      maxBusyAge = Math.max(maxBusyAge, f.meter.now - Date.parse(current.observedAt));
    }
    const starts = f.accounts.map(({ id }) => f.calls.filter(call => call.id === id && call.command === "/usage").length);
    const bytes = f.calls.reduce((total, call) => total + call.bytes, 0);
    console.info("quota fixture", { starts, total: f.calls.length, bytes, maxBusyAge });
    expect(starts).toEqual([2, 2, 6, 20]);
    expect(maxBusyAge).toBe(9 * minute);
    expect(f.calls.length).toBe(60);
    expect(bytes).toBe(155_200_245_760);
    expect(new Set(f.delays.slice(0, 4)).size).toBe(4);
    expect(Math.max(...f.delays)).toBeLessThan(3000);
  } finally { f.close(); }
});

test("hourly Codex app-server starts follow the same idle, busy and session schedule", async () => {
  const f = fixture();
  f.accounts.splice(3);
  const calls = [0, 0, 0];
  const running = spyOn(f.registry, "busyAccountCarriers").mockReturnValue([
    { engine: "codex", busy: true, accountId: "1", ownership: null, launchProfile: null, path: "" },
  ]);
  f.probe.probe = async (engine, account, now) => {
    calls[Number(account.id)]++;
    return { engine, accountId: account.id, observedAt: now, authenticated: true,
      provenance: { source: "live", reason: null, staleSince: null },
      limits: { session: { usedPercent: account.id === "2" ? 90 : 20, resetsAt: null },
        weekly: null, plan: null, capturedAt: now / 1000 } };
  };
  const worker = new QuotaController(f.registry, f.probe, "fixture", () => f.meter.now, undefined, async () => {});
  try {
    for (let tick = 0; tick < 60; tick++) {
      f.meter.now = start + tick * minute;
      await worker.tick("codex", undefined, { periodic: true });
    }
    console.info("Codex fixture", { calls, bytes: calls.reduce((sum, n) => sum + n * 400_000_000, 0) });
    expect(calls).toEqual([2, 6, 20]);
  } finally { running.mockRestore(); f.close(); }
});

test("work shortens idle polling immediately and the first weekly 90% reading schedules three minutes", async () => {
  const f = fixture();
  f.accounts.splice(1);
  try {
    await f.poll(0);
    await f.poll(6 * minute);
    expect(f.calls.length).toBe(2);
    f.meter.busy.add("0");
    await f.poll(7 * minute);
    expect(f.calls.length).toBe(4);
    f.meter.weekly[0] = 90;
    await f.poll(16 * minute);
    await f.poll(17 * minute);
    await f.poll(19 * minute);
    expect(f.calls.length).toBe(6);
    f.meter.weekly[0] = 98;
    await f.poll(20 * minute);
    expect(f.calls.length).toBe(8);
    expect(seatQuotaTriggerUsedPercent(f.registry.quotaObservations("claude")[0], f.meter.now)).toBe(98);
  } finally { f.close(); }
});

test("Codex probes follow recent launches and a session reaching 90%, including a forced reading", async () => {
  const f = fixture();
  f.accounts.splice(1);
  const starts: number[] = [];
  let percent = 20;
  f.probe.probe = async (engine, account, now) => {
    starts.push((now - start) / minute);
    return { engine, accountId: account.id, observedAt: now, authenticated: true,
      provenance: { source: "live", reason: null, staleSince: null },
      limits: { session: { usedPercent: percent, resetsAt: null }, weekly: null, plan: null, capturedAt: now / 1000 } };
  };
  const worker = new QuotaController(f.registry, f.probe, "fixture", () => f.meter.now, undefined, async () => {});
  const poll = async (minutes: number) => {
    f.meter.now = start + minutes * minute;
    await worker.tick("codex", undefined, { periodic: true });
  };
  try {
    await poll(0);
    await poll(6);
    setSystemTime(new Date(start + 7 * minute));
    try {
      f.registry.beginSpawnRequest({ engine: "codex", cwd: f.accounts[0]!.home, accountId: "0", transport: "structured",
        launchProfile: { title: "Fixture" } });
    } finally { setSystemTime(); }
    await poll(8);
    await poll(17);
    await poll(18);
    percent = 90;
    await refreshAccountLimits("codex", "0", { registry: f.registry, probe: f.probe, now: start + 19 * minute });
    await poll(21);
    await poll(22);
    expect(starts).toEqual([0, 8, 18, 19, 22]);
  } finally { f.close(); }
});

test("passed reset bypasses a fresh cache once and operator refresh bypasses both cadence and timeout", async () => {
  const f = fixture();
  f.accounts.splice(1);
  f.meter.reset = start + 10_000;
  try {
    await f.poll(0);
    await f.poll(11_000);
    await f.poll(12_000);
    expect(f.calls.map(row => row.at - start)).toEqual([0, 0, 11000, 11000]);
    f.meter.timeout = true;
    const force = () => refreshAccountLimits("claude", "0", { registry: f.registry, probe: f.probe, now: f.meter.now });
    await force();
    await f.poll(minute);
    expect(f.calls.length).toBe(6);
    f.meter.timeout = false;
    await force();
    expect(f.calls.length).toBe(8);
    expect(f.registry.quotaObservations("claude")[0]?.observedAt).toBe(new Date(start + minute).toISOString());
  } finally { f.close(); }
});

async function restartedWorker(f: ReturnType<typeof fixture>, elapsed: number) {
  const root = process.env.LLV_STATE_DIR!;
  const tmp = fs.mkdtempSync(path.join(root, "worker-"));
  const child = Bun.spawn([process.execPath, "-e", `
    import { AgentRegistry } from "./src/lib/agent/registry";
    import { QuotaController } from "./src/lib/accounts/migration/quotaController";
    const registry = new AgentRegistry(process.env.LLV_STATE_DIR + "/registry.json", undefined, undefined, { sqliteMode: "sqlite" });
    let calls = 0;
    const worker = new QuotaController(registry, {
      list: () => [${JSON.stringify(f.accounts[0])}], active: () => "0",
      probe: async () => { calls++; throw Error("offline"); },
    }, "restart", () => ${start + elapsed}, undefined, async () => {});
    await worker.tick("claude", undefined, { periodic: true });
    registry.close();
    console.log(calls);
  `], { env: { ...process.env, HOME: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: tmp, XDG_STATE_HOME: tmp, LLV_STATE_DIR: root }, stdout: "pipe" });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return output.trim();
}

test("a timeout rests across a worker process restart and retries after the bound", async () => {
  const f = fixture();
  f.accounts.splice(1);
  f.meter.timeout = true;
  try {
    await f.poll(0);
    const run = (elapsed: number) => restartedWorker(f, elapsed);
    expect(f.calls.length).toBe(2);
    expect(await run(minute)).toBe("0");
    expect(await run(3 * minute)).toBe("1");
    f.meter.timeout = false;
    await f.poll(6 * minute);
    expect(await run(35 * minute)).toBe("0");
    expect(await run(36 * minute)).toBe("1");
  } finally { f.close(); }
});

test("selection, panel and balancing agree through the margin, with the old bound for unmarked evidence", () => {
  const f = fixture();
  try {
    const account = f.accounts[0]!;
    for (const pollMinutes of [3, 10, 30, undefined] as const) {
      const bound = (pollMinutes ? pollMinutes + 4 : 5) * minute;
      const observation = { accountId: account.id, engine: "codex" as const, observedAt: start, authenticated: true,
        provenance: { source: "live" as const, reason: null, staleSince: null, pollMinutes },
        limits: { session: null, weekly: { usedPercent: pollMinutes === 3 ? 90 : 20, resetsAt: null }, plan: null, capturedAt: start / 1000 } };
      const sample = durableQuotaObservation(observation, "fixture");
      const pick = (age: number) => selectHeadlessAccount([account], [sample], null, [], start + age, undefined, undefined, "seat");
      const tool = (age: number) => accountLimitRows({ engine: "codex", now: start + age,
        accounts: { claude: [], codex: [{ accountId: account.id }], copilot: [] },
        active: { claude: null, codex: account.id, copilot: null },
        observations: { claude: {}, codex: { [account.id]: sample }, copilot: {} } })[0];
      expect(tool(bound)).toMatchObject({ fresh: true, observedAt: sample.observedAt });
      expect(tool(bound + 1)?.fresh).toBeFalse();
      expect(pick(bound - 2 * minute).kind).toBe("available");
      expect(pick(bound).kind).toBe("available");
      expect(effectiveRemaining(observation, start + bound)).not.toBeNull();
      expect(accountProjection(sample, true, start + bound).limits).toMatchObject({ state: "fresh", checkedAt: sample.observedAt });
      const panel = quotaReadingFromAccountLimits(parseAccountLimits(accountProjection(sample, true, start + bound).limits));
      const footer = quotaReadingFromEngineLimits(sample.limits, sample.provenance, start / 1000);
      for (const reading of [panel, footer]) {
        expect(reconcileQuotaReadings(reading, null, (start + bound) / 1000).weekly?.stale).toBeFalse();
        expect(reconcileQuotaReadings(reading, null, (start + bound + 1) / 1000).weekly?.stale).toBeTrue();
      }
      expect(pick(bound + 1).kind).toBe("unavailable");
      expect(effectiveRemaining(observation, start + bound + 1)).toBeNull();
      expect(accountProjection(sample, true, start + bound + 1).limits).toMatchObject({ state: "stale", checkedAt: sample.observedAt });
      sample.limits!.credits = { hasCredits: true, unlimited: false, balance: "1" };
      sample.limits!.weekly = { usedPercent: 99, resetsAt: start / 1000 + 60 };
      expect(creditGuardBlock("codex", sample.limits)).toEqual({ resetsAt: start / 1000 + 60 });
      expect(pick(bound).kind).toBe("exhausted");
      expect(pick(60 * minute).kind).toBe("exhausted");
    }
  } finally { f.close(); }
});

test("a late failed probe cannot replace an operator reading or delay its next threshold check", async () => {
  const f = fixture();
  f.accounts.splice(1);
  const pending = Promise.withResolvers<never>();
  const entered = Promise.withResolvers<void>();
  const original = f.probe.probe;
  try {
    f.probe.probe = async () => { entered.resolve(); return pending.promise; };
    const first = f.poll(0);
    await entered.promise;
    f.probe.probe = original;
    f.meter.weekly[0] = 90;
    f.meter.now = start + minute;
    await refreshAccountLimits("claude", "0", { registry: f.registry, probe: f.probe, now: f.meter.now });
    pending.reject(new Error("offline"));
    await first;
    const row = f.registry.quotaObservations("claude")[0]!;
    expect(row.provenance.pollMinutes).toBe(3);
    expect(row.failedPollAt).toBeUndefined();
    await f.poll(4 * minute);
    expect(f.calls.length).toBe(4);
  } finally { f.close(); }
});

test("the limits footer shares scheduled readings across worker and Viewer polls", async () => {
  const f = fixture();
  f.accounts.splice(1);
  const account = f.accounts[0]!;
  const registry = spyOn(registries, "agentRegistry").mockReturnValue(f.registry);
  const activeClaude = spyOn(claude, "claudeAccountForSpawn").mockReturnValue(account);
  const activeCodex = spyOn(codex, "accountForSpawn").mockReturnValue({ ...account, sessionsDir: account.projectsDir });
  try {
    await f.poll(0);
    const row = f.registry.quotaObservations("claude")[0]!;
    f.registry.recordQuotaObservation({ ...row, engine: "codex" });
    let starts = 0;
    const read = (minutes: number) => readLimits({ now: () => start + minutes * minute,
      codexLiveReader: async () => { starts++; throw new Error("offline"); } });
    expect((await read(20)).codex?.weekly?.usedPercent).toBe(49);
    expect(starts).toBe(0);
    expect(f.calls.length).toBe(2);
    await read(35);
    expect(starts).toBe(1);
    expect(f.calls.length).toBe(3);
  } finally { activeClaude.mockRestore(); activeCodex.mockRestore(); registry.mockRestore(); f.close(); }
});

test("one refused Claude probe leaves the live reading eligible in selection, panel and account limits", async () => {
  const f = fixture();
  f.accounts.splice(1);
  f.meter.busy.add("0");
  try {
    await f.poll(0);
    const good = f.registry.quotaObservations("claude")[0]!;
    f.probe.probe = async (engine, account, now) => ({
      engine, accountId: account.id, observedAt: now, authenticated: true, authCheckedAt: now, limits: null,
      provenance: { source: "unavailable", reason: "oauth-rate-limited", staleSince: null },
    });
    await f.poll(10 * minute);
    const row = f.registry.quotaObservations("claude")[0]!;
    const now = start + 12 * minute;
    expect(row).toMatchObject({ observedAt: good.observedAt, authCheckedAt: good.authCheckedAt,
      limits: good.limits, failedPollAt: start + 10 * minute, provenance: { reason: "oauth-rate-limited" } });
    expect(accountProjection(row, true, now).limits).toMatchObject({ state: "fresh", checkedAt: good.observedAt });
    expect(seatQuotaTriggerUsedPercent(row, now)).toBe(49);
    expect(effectiveRemaining({ ...row, observedAt: Date.parse(row.observedAt), authCheckedAt: Date.parse(row.authCheckedAt!) }, now)?.percent).toBe(51);
    expect(proactiveAccountReserveError("0", null, row, now)).toBeNull();
    expect(selectHeadlessAccount(f.accounts, [row], null, [], now, undefined, undefined, "seat").kind).toBe("available");
    expect(accountLimitRows({ engine: "claude", now,
      accounts: { claude: [{ accountId: "0" }], codex: [], copilot: [] },
      active: { claude: "0", codex: null, copilot: null },
      observations: { claude: { "0": row }, codex: {}, copilot: {} } })[0]).toMatchObject({ fresh: true, observedAt: good.observedAt });
  } finally { f.close(); }
});

function refuseUsage(seconds: number) {
  setSubscriptionApiConsent(true);
  const auth = spyOn(credentials, "readClaudeCredentialsAsync").mockResolvedValue({
    state: "present", source: "file", document: { claudeAiOauth: { ["access" + "Token"]: String(start) } },
  });
  const request = spyOn(globalThis, "fetch").mockImplementation((async () =>
    new Response(null, { status: 429, headers: { "Retry-After": String(seconds) } })) as unknown as typeof fetch);
  return { request, restore() { request.mockRestore(); auth.mockRestore(); } };
}

test("the three-minute retry recovers an alternating hour of refused reads", async () => {
  const f = fixture();
  f.accounts.splice(1);
  f.meter.weekly[0] = 90;
  const { request, restore } = refuseUsage(60);
  try {
    for (let tick = 0; tick < 60; tick++) {
      f.meter.timeout = tick % 6 >= 3;
      await f.poll(tick * minute);
      const row = f.registry.quotaObservations("claude")[0]!;
      const checked = new Date(start + (tick - tick % 6) * minute).toISOString();
      expect(row.observedAt).toBe(checked);
      expect(row.authCheckedAt).toBe(checked);
      expect(row.failedPollAt != null).toBe(f.meter.timeout);
      expect(row.provenance.reason).toBe(f.meter.timeout ? "oauth-rate-limited" : null);
      expect(accountProjection(row, true, f.meter.now).limits.state).toBe("fresh");
    }
    expect(f.calls.filter(call => call.command === "/usage").map(call => (call.at - start) / minute))
      .toEqual(Array.from({ length: 20 }, (_, n) => n * 3));
    expect(request).toHaveBeenCalledTimes(10);
  } finally { restore(); f.close(); }
});

test.each(["claude", "codex"] as const)("%s becomes stale when the second probe actually fails", async engine => {
  const f = fixture();
  f.accounts.splice(1);
  const calls: number[] = [];
  f.probe.probe = async (_, account, now) => {
    calls.push(now);
    if (now > start) throw Error("offline");
    return { engine, accountId: account.id, observedAt: now, authenticated: true,
      provenance: { source: "live", reason: null, staleSince: null },
      limits: { session: null, weekly: { usedPercent: 19, resetsAt: null }, plan: null, capturedAt: now / 1000 } };
  };
  const worker = new QuotaController(f.registry, f.probe, "fixture", () => f.meter.now, undefined, async () => {});
  try {
    for (const tick of [0, 30, 32, 33]) {
      f.meter.now = start + tick * minute;
      await worker.tick(engine, undefined, { periodic: true });
      const row = f.registry.quotaObservations(engine)[0]!;
      expect(row.observedAt).toBe(new Date(start).toISOString());
      expect(accountProjection(row, true, f.meter.now).limits.state).toBe(tick < 33 ? "fresh" : "stale");
    }
    expect(calls).toEqual([start, start + 30 * minute, start + 33 * minute]);
  } finally { f.close(); }
});

test.each(["sign-out", "reauth", "identity", "reached", "older", "empty"] as const)(
  "a Claude %s answer takes effect independently of the retry clock", async outcome => {
    const f = fixture();
    f.accounts.splice(1);
    f.meter.weekly[0] = 90;
    let generation = "original";
    f.probe.credentialIdentity = () => generation;
    try {
      await f.poll(0);
      f.probe.probe = async (engine, account, now) => {
        if (outcome === "identity") generation = "changed";
        return { engine, accountId: account.id, observedAt: outcome === "older" ? start - minute : now,
          authenticated: outcome !== "sign-out", authCheckedAt: now,
          provenance: { source: outcome === "reauth" ? "cache" : "live",
            reason: outcome === "reauth" ? "oauth-reauthentication-required" : null, staleSince: null },
          limits: outcome === "older" || outcome === "reauth" ? {
            session: null, weekly: { usedPercent: 0, resetsAt: null }, plan: null, capturedAt: start / 1000,
          } : null,
          ...(outcome === "reached" ? { limitReached: true } : {}) };
      };
      await f.poll(3 * minute);
      const row = f.registry.quotaObservations("claude")[0]!;
      const pick = selectHeadlessAccount(f.accounts, [row], null, [], f.meter.now);
      if (outcome === "older" || outcome === "empty") {
        expect(row.limits?.weekly?.usedPercent).toBe(90);
        expect(row.authCheckedAt).toBe(new Date(start).toISOString());
        expect(accountProjection(row, true, f.meter.now).limits.state).toBe("fresh");
      } else {
        expect(pick.kind).toBe(outcome === "reached" ? "exhausted" : "unavailable");
        expect(accountProjection(row, true, f.meter.now).effective?.percent ?? 0).toBe(0);
      }
    } finally { f.close(); }
  });

test("a ten-minute Retry-After spans worker restarts, footer, admission and the second miss", async () => {
  const f = fixture();
  f.accounts.splice(1);
  f.meter.weekly[0] = 90;
  const account = f.accounts[0]!;
  const registry = spyOn(registries, "agentRegistry").mockReturnValue(f.registry);
  const active = spyOn(claude, "claudeAccountForSpawn").mockReturnValue(account);
  const inactive = spyOn(codex, "accountForSpawn").mockReturnValue({ ...account, sessionsDir: account.projectsDir });
  const { request, restore } = refuseUsage(600);
  const event = spyOn(events, "logQuotaEvent");
  try {
    await f.poll(0);
    f.meter.timeout = true;
    await f.poll(3 * minute);
    const row = f.registry.quotaObservations("claude")[0]!;
    expect(row.provenance).toMatchObject({ source: "live", reason: "oauth-rate-limited",
      retryAt: new Date(start + 13 * minute).toISOString() });
    expect(event).toHaveBeenLastCalledWith(expect.objectContaining({ reasonCode: "oauth-rate-limited", provenance: "unavailable" }));
    expect(quotaFreshMs(row.provenance)).toBe(14 * minute);
    expect(quotaFreshMs({ ...row.provenance, retryAt: new Date(start + 63 * minute).toISOString() })).toBe(19 * minute);
    expect(quotaFreshMs({ ...row.provenance, pollMinutes: undefined })).toBe(5 * minute);
    expect(await restartedWorker(f, 9 * minute)).toBe("0");
    const justBefore = 13 * minute - 1;
    await f.poll(justBefore);
    setSystemTime(new Date(f.meter.now));
    const footer = await readLimits({ now: () => f.meter.now, codexLiveReader: async () => { throw Error("offline"); } });
    expect(footer.provenance.claude.source).toBe("live");
    expect(footer.claude?.weekly?.usedPercent).toBe(90);
    expect(accountProjection(row, true, f.meter.now).limits.state).toBe("fresh");
    expect((await resolvePinnedSpawnAdmission("claude", { engine: "claude", accountId: "0", kind: "managed",
      home: account.home, transcriptRoot: account.projectsDir, env: { NODE_ENV: "test" } })).kind).toBe("admissible");
    expect((await refreshAccountLimits("claude", "0", { registry: f.registry, probe: f.probe, now: f.meter.now,
      phase: "spawn-admission" })).kind).toBe("probe_failed");
    expect(f.calls.length).toBe(4);
    expect(request).toHaveBeenCalledTimes(1);
    await f.poll(13 * minute);
    expect(request).toHaveBeenCalledTimes(2);
    expect(accountProjection(f.registry.quotaObservations("claude")[0], true, f.meter.now).limits.state).toBe("stale");
    f.meter.timeout = false;
    await refreshAccountLimits("claude", "0", { registry: f.registry, probe: f.probe, now: f.meter.now + 1 });
    expect(f.calls.length).toBe(8);
    expect(f.registry.quotaObservations("claude")[0]?.failedPollAt).toBeUndefined();
  } finally {
    setSystemTime();
    event.mockRestore(); restore(); inactive.mockRestore(); active.mockRestore(); registry.mockRestore();
    f.close();
  }
});

test("admission backoff doubles across restarts, holds past reset and caps only the exponential delay", async () => {
  const f = fixture();
  f.accounts.splice(1);
  f.meter.reset = start + minute;
  const registry = spyOn(registries, "agentRegistry").mockReturnValue(f.registry);
  let attempts = 0;
  try {
    await f.poll(0);
    let elapsed = minute / 2;
    for (const wait of [1, 2, 4, 8, 15, 20]) {
      const probe = () => claudeAdmissionRead("0", async () => {
        attempts++;
        return { data: null, reason: "oauth-rate-limited", source: "unavailable",
          ...(wait === 20 ? { retryAt: Date.now() + wait * minute } : {}) };
      });
      setSystemTime(new Date(start + elapsed));
      const before = attempts;
      await probe();
      expect(attempts).toBe(before + 1);
      elapsed += wait * minute;
      const row = f.registry.quotaObservations("claude")[0]!;
      expect(row.provenance.retryAt).toBe(new Date(start + elapsed).toISOString());
      expect(accountProjection(row, true, start + elapsed - 1).limits.state).toBe("stale");
      setSystemTime(new Date(start + elapsed - 1));
      await probe();
      expect(attempts).toBe(before + 1);
      expect(await restartedWorker(f, elapsed - 1)).toBe("0");
      delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;
    }
  } finally { setSystemTime(); registry.mockRestore(); f.close(); }
});

test.each(["exhaustion", "reauth"] as const)("launch admission preserves %s during a later provider wait", async outcome => {
  const f = fixture();
  f.accounts.splice(1);
  const registry = spyOn(registries, "agentRegistry").mockReturnValue(f.registry);
  const account = f.accounts[0]!;
  const pinned = () => resolvePinnedSpawnAdmission("claude", { engine: "claude", accountId: account.id, kind: account.kind,
    home: account.home, transcriptRoot: account.projectsDir, env: { NODE_ENV: "test" } });
  try {
    await f.poll(0);
    const row = () => f.registry.quotaObservations("claude")[0]!;
    expect(row().provenance.pollMinutes).toBe(30);
    setSystemTime(new Date(start + minute));
    f.meter.weekly[0] = 90;
    await pinned();
    expect(row().provenance.pollMinutes).toBe(3);
    setSystemTime(new Date(start + 2 * minute));
    if (outcome === "exhaustion") {
      f.meter.weekly[0] = 100;
      expect((await pinned()).kind).toBe("retry-at");
    } else {
      await claudeAdmissionRead("0", async () => ({ source: "unavailable", data: null, reason: "oauth-reauthentication-required" }));
      expect(row().authenticated).toBe(false);
      expect(row().limits).toBeNull();
    }
    setSystemTime(new Date(start + 3 * minute));
    await claudeAdmissionRead("0", async () => ({ source: "unavailable", data: null, reason: "oauth-rate-limited", retryAt: start + 23 * minute }));
    const calls = f.calls.length;
    for (const tick of [4, 22]) {
      setSystemTime(new Date(start + tick * minute));
      expect((await pinned()).kind).toBe(outcome === "exhaustion" ? "retry-at" : "unavailable");
      expect(accountQuotaVerdict([row()], "0", Date.now()).capacity).toBe(outcome === "exhaustion" ? "exhausted" : "unavailable");
    }
    expect(f.calls.length).toBe(calls);
  } finally { setSystemTime(); registry.mockRestore(); f.close(); }
});

test.each(["network", "timeout"] as const)("a failed force (%s) cannot shorten the provider deadline after restart", async failure => {
  const f = fixture();
  f.accounts.splice(1);
  const account = f.accounts[0]!;
  const registry = spyOn(registries, "agentRegistry").mockReturnValue(f.registry);
  const active = spyOn(claude, "claudeAccountForSpawn").mockReturnValue(account);
  const inactive = spyOn(codex, "accountForSpawn").mockReturnValue({ ...account, sessionsDir: account.projectsDir });
  const { request, restore } = refuseUsage(600);
  try {
    await f.poll(0);
    const force = (tick: number) => refreshAccountLimits("claude", "0", { registry: f.registry, probe: f.probe, now: start + tick * minute });
    f.meter.timeout = true;
    await force(2);
    expect(request).toHaveBeenCalledTimes(1);
    if (failure === "network") request.mockRejectedValueOnce(Error("offline"));
    else setSubscriptionApiConsent(false);
    await force(3);
    const deadline = start + 12 * minute;
    delete (globalThis as { __llvLimitsCache?: unknown }).__llvLimitsCache;
    const row = f.registry.quotaObservations("claude")[0]!;
    for (const meta of [row.provenance, cachedLimitsProvenance("claude", "0")]) {
      expect(meta?.reason).not.toBe("oauth-rate-limited");
      expect(meta?.retryAt).toBe(new Date(deadline).toISOString());
    }
    expect(claudeProbeDeferred("0", deadline - 1)).toBe(true);
    expect(claudeProbeDeferred("0", deadline, row)).toBe(false);
    expect(await restartedWorker(f, 6 * minute)).toBe("0");
    const calls = f.calls.length;
    setSystemTime(new Date(deadline - 1));
    await f.poll(12 * minute - 1);
    await readLimits({ now: () => f.meter.now, codexLiveReader: async () => { throw Error("offline"); } });
    let launched = false;
    await claudeAdmissionRead("0", async () => { launched = true; throw Error("early"); });
    expect(launched).toBe(false);
    expect(f.calls).toHaveLength(calls);
    f.meter.timeout = false;
    await f.poll(12 * minute);
    expect(f.calls).toHaveLength(calls + 2);
    expect(f.registry.quotaObservations("claude")[0]!.provenance.reason).toBeNull();
  } finally { setSystemTime(); restore(); inactive.mockRestore(); active.mockRestore(); registry.mockRestore(); f.close(); }
});

test.each(["changed", "newer", "removed"] as const)("forced Claude refresh rechecks ownership before publishing (%s)", async mode => {
  const f = fixture();
  f.accounts.splice(1);
  let generation = "first";
  f.probe.credentialIdentity = () => generation;
  const read = f.probe.probe;
  const force = (tick: number) => refreshAccountLimits("claude", "0", { registry: f.registry, probe: f.probe, now: start + tick * minute });
  try {
    await f.poll(0);
    f.meter.weekly[0] = 15;
    f.probe.probe = async (...args) => {
      const result = await read(...args);
      generation = "second";
      if (mode === "removed") f.accounts.splice(0);
      if (mode === "newer") {
        f.probe.probe = read;
        f.meter.weekly[0] = 96;
        expect((await force(2)).kind).toBe("refreshed");
      }
      return result;
    };
    expect((await force(1)).kind).toBe("probe_failed");
    const row = f.registry.quotaObservations("claude")[0]!;
    if (mode === "changed") {
      expect(row.authenticated).toBe(false);
      expect(accountQuotaVerdict([row], "0", start + minute).capacity).toBe("unavailable");
      expect(cachedLimitsProvenance("claude", "0")).toBeNull();
    } else {
      const expected = mode === "newer" ? 96 : 49;
      expect(row.limits?.weekly?.usedPercent).toBe(expected);
      const cache = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "limits-cache.json"), "utf8"));
      expect(cache.engines.claude["0"].data.weekly.usedPercent).toBe(expected);
    }
  } finally { f.close(); }
});

test("thrown refresh timeouts count once each and a late failure cannot overwrite a recovery", async () => {
  const f = fixture();
  f.accounts.splice(1);
  const force = (tick: number) => refreshAccountLimits("claude", "0", { registry: f.registry, probe: f.probe, now: start + tick * minute });
  const read = f.probe.probe;
  try {
    await force(1);
    const row = () => f.registry.quotaObservations("claude")[0]!;
    const good = row();
    f.probe.probe = async () => { throw Error("quota-probe-timeout"); };
    for (const tick of [2, 5]) {
      expect((await force(tick)).kind).toBe("probe_failed");
      const now = start + tick * minute;
      expect(row()).toMatchObject({ observedAt: good.observedAt, authCheckedAt: good.authCheckedAt,
        failedPollAt: now, limits: good.limits, provenance: { reason: "quota-probe-timeout" } });
      expect(accountProjection(row(), true, now).limits.state).toBe(tick === 2 ? "fresh" : "stale");
    }
    f.probe.probe = async () => {
      f.probe.probe = read;
      await force(7);
      throw Error("offline");
    };
    expect((await force(6)).kind).toBe("probe_failed");
    expect(row().observedAt).toBe(new Date(start + 7 * minute).toISOString());
    expect(row().failedPollAt).toBeUndefined();
  } finally { f.close(); }
});

test("live Codex windows cannot use a transcript zero to lift the paid stop between periodic probes", async () => {
  const f = fixture();
  const account = { ...f.accounts[0]!, loginPane: null, sessionsDir: path.join(f.accounts[0]!.home, "sessions") };
  const file = path.join(account.sessionsDir, "2026", "10", "10", "rollout.jsonl");
  const resetsAt = f.meter.reset / 1000;
  const calls: number[] = [];
  const worker = new QuotaController(f.registry, {
    list: () => [account], active: () => account.id,
    probe: async (_, __, now) => {
      const tick = (now - start) / minute;
      calls.push(tick);
      return codexObservationFromProbe(account, {
        account: { account: null, requiresOpenaiAuth: true }, authenticated: true, resetCredits: null, envelope: null,
        rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt }, secondary: null, planType: "pro",
          ...(tick === 3 ? {} : { credits: { hasCredits: tick < 9, balance: tick < 9 ? "1" : "0", unlimited: false } }) },
      }, now);
    },
  }, "fixture", () => f.meter.now, undefined, async () => {});
  registries.setAgentRegistryForTests(f.registry);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ timestamp: new Date(start - 10 * minute).toISOString(),
      payload: { rate_limits: { primary: { used_percent: 80, window_minutes: 300, resets_at: resetsAt },
        credits: { has_credits: false, balance: "0", unlimited: false } } } }) + "\n");
    attributeQuotaFixture(file, account.id);
    for (let tick = 0; tick <= 9; tick++) {
      f.meter.now = start + tick * minute;
      await worker.tick("codex", undefined, { periodic: true });
      const row = f.registry.quotaObservations("codex")[0]!;
      expect(row.provenance.source).toBe("live");
      expect(row.limits?.credits?.observedAt).toBe((start + (tick < 6 ? 0 : tick < 9 ? 6 : 9) * minute) / 1000);
      expect(!!creditGuardBlock("codex", row.limits)).toBe(tick < 9);
      expect(accountQuotaVerdict([row], account.id, f.meter.now).capacity).toBe(tick < 9 ? "exhausted" : "available");
    }
    expect(calls).toEqual([0, 3, 6, 9]);
  } finally { registries.setAgentRegistryForTests(null); f.close(); }
});

test.each([false, true])("an older Codex fallback counts both misses and preserves a paid stop (%s)", async paid => {
  const f = fixture();
  f.accounts.splice(1);
  f.probe.probe = async (engine, account, now) => {
    const live = now === start;
    const observedAt = live ? start : start - minute;
    return { engine, accountId: account.id, observedAt, authenticated: live ? true : null,
      provenance: { source: live ? "live" : "transcript", reason: live ? null : "transcript-fallback", staleSince: null },
      limits: { session: { usedPercent: live ? paid ? 99 : 91 : 15, resetsAt: null },
        weekly: null, plan: null, capturedAt: observedAt / 1000,
        credits: { hasCredits: live && paid, unlimited: false, balance: null, observedAt: observedAt / 1000 } } };
  };
  const worker = new QuotaController(f.registry, f.probe, "fixture", () => f.meter.now, undefined, async () => {});
  try {
    for (const tick of [0, 3, 6]) {
      f.meter.now = start + tick * minute;
      await worker.tick("codex", undefined, { periodic: true });
      const row = f.registry.quotaObservations("codex")[0]!;
      expect(row.observedAt).toBe(new Date(start).toISOString());
      expect(row.authCheckedAt).toBe(row.observedAt);
      expect(row.failedPollAt).toBe(tick ? f.meter.now : undefined);
      expect(row.provenance.reason).toBe(tick ? "transcript-fallback" : null);
      expect(accountProjection(row, true, f.meter.now).limits.state).toBe(tick === 6 ? "stale" : "fresh");
      expect(accountQuotaVerdict([row], "0", f.meter.now).capacity).toBe(paid ? "exhausted" : tick === 6 ? "unknown" : "available");
    }
  } finally { f.close(); }
});

test.each(["old", "missing", "refused"] as const)("paid credits stay unspent while the next reading is %s", async kind => {
  const f = fixture();
  f.accounts.splice(1);
  const accountId = "0";
  const resetsAt = f.meter.reset / 1000;
  let attempts = 0;
  let answer: "paid" | "room" | "missing" | "refused" = "paid";
  f.probe.probe = async (engine, account, now) => {
    attempts++;
    if (answer === "refused") throw new Error("429 Too Many Requests");
    return { engine, accountId: account.id, observedAt: now, authCheckedAt: now, authenticated: true,
      provenance: { source: "live", reason: null, staleSince: null },
      limits: answer === "missing" ? null : { session: null, plan: "pro", capturedAt: now / 1000,
        weekly: { usedPercent: answer === "paid" ? 99 : 10, resetsAt: answer === "paid" ? resetsAt : now / 1000 + 3600 },
        credits: { hasCredits: true, balance: "10", unlimited: false, observedAt: now / 1000 } } };
  };
  const worker = new QuotaController(f.registry, f.probe, "fixture", () => f.meter.now, undefined, async () => {});
  const poll = () => worker.tick("codex", undefined, { periodic: true });
  const own = { id: accountId, authPresent: true }, spare = { id: "spare", authPresent: true };
  /** Every decision that could start work on the paid account. */
  const decisions = (registry: AgentRegistry) => {
    const observations = registry.quotaObservations("codex");
    const row = observations.find(item => item.accountId === accountId);
    const now = f.meter.now;
    const pick = { project: null, engine: "codex" as const, observations, bindings: [], now, preferredId: accountId };
    return {
      verdict: accountQuotaVerdict(observations, accountId, now).capacity,
      alone: selectProjectAccount({ ...pick, accounts: [own] }).kind,
      withSpare: selectProjectAccount({ ...pick, accounts: [own, spare] }),
      pinned: selectProjectAccount({ ...pick, accounts: [own, spare], requestedId: accountId, requestedChoice: "explicit" }).kind,
      proactive: proactiveAccountReserveError(accountId, null, row, now) === null,
      turbo: turboAccountVerdict(null, accountId, turboReading(row, now), now).verdict,
    };
  };
  const stopped = { verdict: "exhausted", alone: "exhausted", withSpare: { kind: "available", accountId: "spare" },
    pinned: "exhausted", proactive: false, turbo: "hold" };
  try {
    await poll();
    expect(decisions(f.registry)).toEqual(stopped as ReturnType<typeof decisions>);
    // Two misses, then a day in which the named reset passes as well.
    for (const tick of [3, 6, 24 * 60]) {
      f.meter.now = start + tick * minute;
      if (kind !== "old") { answer = kind; await poll(); }
      expect(decisions(f.registry)).toEqual(stopped as ReturnType<typeof decisions>);
    }
    expect(attempts).toBe(kind === "old" ? 1 : 4);
    // The stop is stored, so a new process finds it too.
    const reopened = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    try { expect(decisions(reopened)).toEqual(stopped as ReturnType<typeof decisions>); } finally { reopened.close(); }
    // Only a new reading with room left ends it.
    f.meter.now += 30 * minute;
    answer = "room";
    await poll();
    expect(decisions(f.registry)).toMatchObject({ verdict: "available", alone: "available", pinned: "available", turbo: "raise" });
  } finally { f.close(); }
});

test("the quota poll wakes at a delayed refusal's exact deadline and keeps headroom while retrying", async () => {
  const { pollAccountQuota } = await import("./controller");
  const f = fixture();
  f.accounts.splice(1);
  f.meter.weekly[0] = 91;
  const { restore } = refuseUsage(600);
  const timers = new Map<number, () => void>();
  const finish = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const started = start + 3 * minute;
  const retryAt = started + 8_000 + 10 * minute;
  const read = f.probe.probe;
  const worker = new QuotaController(f.registry, f.probe, "fixture", () => f.meter.now, undefined, async () => {});
  let stop = () => {};
  const ticks: Promise<unknown>[] = [];
  try {
    await f.poll(0);
    f.meter.timeout = true;
    f.probe.probe = (engine, account, now, options) => read(engine, account, now, { ...options, responseClock: () => started + 8_000 });
    await f.poll(3 * minute);
    const row = () => f.registry.quotaObservations("claude")[0]!;
    expect(row().provenance.retryAt).toBe(new Date(retryAt).toISOString());
    f.meter.timeout = false;
    f.probe.probe = async (...args) => { entered.resolve(); await finish.promise; return read(...args); };
    const clock = (at: number) => { f.meter.now = at; setSystemTime(new Date(at)); };
    clock(retryAt - 9_000);
    stop = pollAccountQuota(f.registry, { tick: async (engine, left, options) => {
      if (engine !== "claude") return;
      const tick = worker.tick(engine, left, options);
      ticks.push(tick);
      return tick;
    } }, (run, delay) => {
      const due = Date.now() + delay;
      timers.set(due, run);
      return () => { timers.delete(due); };
    });
    const wake = (at: number) => {
      clock(at);
      const run = timers.get(at)!;
      timers.delete(at);
      run();
    };
    wake(retryAt - 8_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    await Promise.all(ticks);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.calls).toHaveLength(4);
    expect(Math.min(...timers.keys())).toBe(retryAt);
    wake(retryAt);
    await entered.promise;
    clock(retryAt + 5_000);
    expect(accountProjection(row(), true, Date.now()).limits.state).toBe("fresh");
    expect(accountQuotaVerdict([row()], "0", Date.now()).capacity).toBe("available");
    finish.resolve();
    await Promise.all(ticks);
    expect(row().observedAt).toBe(new Date(retryAt).toISOString());
    expect(row().failedPollAt).toBeUndefined();
    expect(f.calls).toHaveLength(6);
  } finally {
    stop(); finish.resolve(); await Promise.allSettled(ticks);
    setSystemTime(); restore(); f.close();
  }
});
