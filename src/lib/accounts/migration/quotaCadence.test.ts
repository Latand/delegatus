import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as registries from "@/lib/agent/registry";
import * as claude from "../claude";
import * as codex from "../codex";
import { readLimits } from "@/lib/limits";
import { accountLimitRows } from "@/lib/mcp/compactAnswers";
import { AgentRegistry } from "@/lib/agent/registry";
import * as cli from "@/lib/agent/claudeHeadless";
import { effectiveRemaining } from "./quotaPolicy";
import { accountProjection } from "../accountProjection";
import { creditGuardBlock } from "../creditGuard";
import { seatQuotaTriggerUsedPercent, selectHeadlessAccount } from "../headlessSelection";
import { refreshAccountLimits } from "../liveLimits";
import { QuotaController, claudeQuotaObservation, durableQuotaObservation, type QuotaProbePort } from "./quotaController";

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

test("a timeout rests across a worker process restart and retries after the bound", async () => {
  const f = fixture();
  f.accounts.splice(1);
  f.meter.timeout = true;
  try {
    await f.poll(0);
    const run = async (elapsed: number) => {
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
    };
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
      const bound = (pollMinutes ? pollMinutes + 1 : 5) * minute;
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
      expect(pick(bound + 1).kind).toBe("unavailable");
      expect(pick(2 * (pollMinutes ?? 5) * minute).kind).toBe("unavailable");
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
    await read(32);
    expect(starts).toBe(1);
    expect(f.calls.length).toBe(3);
  } finally { activeClaude.mockRestore(); activeCodex.mockRestore(); registry.mockRestore(); f.close(); }
});
