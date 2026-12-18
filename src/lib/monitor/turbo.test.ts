import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TURBO_HISTORY_LIMIT, TURBO_SWITCH_LIMIT, turboActive, turboCreditExempt, turboAccountVerdict, turboMandate, turboNotice,
  turboProgress, upsertTurboSwitches, type TurboPlanAccount, type TurboSwitch,
} from "./turbo";
import { applySeatTickSettingsChange, defaultSeatTickSettings, effectiveSeatTickSettings, seatTickSettingsAfterLapse, type SeatTickSettings, type SeatTickSettingsActor, type SeatTickSettingsChange } from "./seatTickSettings";
import type { EngineLimits } from "@/lib/types";
import { seatTickWakeMessage } from "./report";

const project = "turbo-fixture";
const at = "2026-10-21T12:00:00.000Z";
const now = Date.parse(at);
const hour = 3_600_000;
const operator: SeatTickSettingsActor = { kind: "gateway", project: null, conversationId: null, seatEpoch: null };
const seat: SeatTickSettingsActor = { kind: "manager", project, conversationId: "conversation_seat", seatEpoch: 1 };
const worker: SeatTickSettingsActor = { kind: "agent", project, conversationId: "conversation_worker", seatEpoch: null };
const foreignSeat: SeatTickSettingsActor = { kind: "manager", project: "other", conversationId: "conversation_other", seatEpoch: 1 };
const plan: TurboPlanAccount[] = [
  { accountId: "acct-a", label: "Account A", plan: "promax", tiers: { "gpt-6.1-sol": "ultrafast", "gpt-6-luna": "priority" }, hadCredits: true },
  { accountId: "acct-b", label: "Account B", plan: "pro", tiers: { "gpt-6.1-sol": "priority" }, hadCredits: true },
  { accountId: "acct-c", label: "Account C", plan: "prolite", tiers: { "gpt-6.1-sol": "priority" }, hadCredits: false },
];
const turboContext = { plan, allowedAccounts: ["acct-a", "acct-b", "acct-c"] };

function change(row: SeatTickSettings, fields: SeatTickSettingsChange, actor = operator, time = now) {
  const result = applySeatTickSettingsChange(row, fields, { actor, at: new Date(time).toISOString(), turbo: turboContext });
  if (!result.ok) throw new Error(result.error);
  return result.settings;
}
const refused = (row: SeatTickSettings, fields: SeatTickSettingsChange, actor = operator, time = now) => {
  const result = applySeatTickSettingsChange(row, fields, { actor, at: new Date(time).toISOString(), turbo: turboContext });
  return result.ok ? null : result.error;
};
const on = (fields: Record<string, unknown> = {}) => change(defaultSeatTickSettings(project), { turbo: { enabled: true, ...fields } });

test("fresh processes retain the original tier, reconcile expiry and preserve the switch deadline", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turbo-restart-"));
  try {
    const script = `
      const { changeSeatTickSettings, readSeatTickSettings, readSeatTickSettingsFile, writeSeatTickSettings, updateTurboEpisode } = await import("./src/lib/monitor/seatTickSettings");
      const { endedTurbo } = await import("./src/lib/monitor/turbo");
      const { TurboSweep } = await import("./src/lib/monitor/turboSweep");
      const project = "turbo-restart-fixture";
      if (process.argv.at(-1) === "seed") {
        const row = JSON.parse(process.env.TURBO_RESTART_ROW);
        writeSeatTickSettings(project, { ...row, project });
      } else if (process.argv.at(-1) === "seed-legacy") {
        const fs = await import("node:fs");
        const row = JSON.parse(process.env.TURBO_RESTART_ROW);
        fs.writeFileSync(process.env.LLV_SEAT_TICK_SETTINGS_FILE, JSON.stringify({ version: 1, projects: { [project]: { ...row, project } } }));
      } else if (process.argv.at(-1) === "inspect") {
        console.log(JSON.stringify(readSeatTickSettingsFile()[project].turbo.switches));
      } else if (process.argv.at(-1) === "legacy-autonomy") {
        const at = "2026-10-21T13:00:00.000Z";
        const actor = { kind: "gateway", project: null, conversationId: null, seatEpoch: null };
        const result = changeSeatTickSettings(project, { autonomy: { enabled: true } }, { at, actor });
        if (!result.ok) throw new Error(result.error);
        console.log(JSON.stringify(readSeatTickSettings(project)));
      } else {
        const now = Date.parse(["recover-active", "recover-cut"].includes(process.argv.at(-1)) ? "2026-10-21T12:03:00.000Z" : "2026-10-21T15:00:00.000Z");
        const calls = [];
        const continuations = [];
        await new TurboSweep({ now: () => now, sleep: () => new Promise(() => {}),
          read: () => ({ turbo: endedTurbo(readSeatTickSettings(project).turbo, now) }),
          update: (project, key, fn) => updateTurboEpisode(project, key, fn),
          candidates: async () => { throw new Error("expired episodes never discover acceleration candidates"); },
          liveTier: async () => ({ live: true, tier: "ultrafast" }),
          reading: () => ({ stale: false, limits: { session: null, weekly: { usedPercent: 10, resetsAt: null }, plan: "pro", capturedAt: null, credits: { hasCredits: false, balance: null, unlimited: false } } }),
          setTier: async (id, key, tier, cut) => { calls.push({ tier, cut }); return { cut: "none" }; },
          cutState: (_key, _id, turnId) => turnId === "interrupted-turn" ? "cut" : "unknown", cancelCut: async () => {},
          continueConversation: async (id, key) => { continuations.push({ id, key }); },
          notify: async () => ({ delivered: true }),
        }).kick(project);
        if (process.argv.at(-1) === "recover-cut") {
          while (readSeatTickSettings(project).turbo.switches[0].state === "armed") await new Promise(resolve => setImmediate(resolve));
        }
        console.log(JSON.stringify({ calls, continuations, episode: readSeatTickSettings(project).turbo }));
      }
    `;
    const row = on({ hours: 1, credits: true, creditAccounts: ["acct-a"] });
    row.turbo!.switches = [{ conversationId: "conversation_restart", accountId: "acct-a", model: "gpt-6.1-sol", from: "default", to: "ultrafast", state: "applying", at }];
    const environment = { ...process.env, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "xdg"), TMPDIR: path.join(root, "tmp"),
      LLV_STATE_DIR: path.join(root, "state"), LLV_SEAT_TICK_SETTINGS_FILE: path.join(root, "state", "seat-tick-settings.json"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:9",
      TURBO_RESTART_ROW: JSON.stringify(row) };
    for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "LLV_STATE_DIR"] as const) fs.mkdirSync(environment[key]!, { recursive: true });
    const run = async (phase: string) => {
      const child = Bun.spawn([process.execPath, "--eval", script, phase], { cwd: process.cwd(), env: environment, stdout: "pipe", stderr: "pipe" });
      const watchdog = setTimeout(() => child.kill(), 15_000);
      try {
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect(code, stderr).toBe(0);
        return stdout;
      } finally { clearTimeout(watchdog); if (child.exitCode === null) { child.kill(); await child.exited; } }
    };
    await run("seed");
    const result = JSON.parse(await run("recover"));
    expect(result.calls).toEqual([{ tier: "default", cut: "none" }]);
    expect(result.episode.switches[0].state).toBe("reverted");
    expect(result.episode.revertedAt).toBeDefined();
    expect(result.episode.credits.approved).toBe(false);
    const active = on({ hours: 2 });
    active.turbo!.switches = [{ ...row.turbo!.switches[0]!, state: "queued", startedAt: at }];
    environment.TURBO_RESTART_ROW = JSON.stringify(active);
    await run("seed");
    const resumed = JSON.parse(await run("recover-active"));
    expect(resumed.calls).toEqual([]);
    expect(resumed.episode.switches[0]).toMatchObject({ state: "failed", reason: "timed out", startedAt: at });
    active.turbo!.switches = [{ ...row.turbo!.switches[0]!, state: "armed", cutTurnId: "interrupted-turn" }];
    environment.TURBO_RESTART_ROW = JSON.stringify(active);
    await run("seed");
    const recoveredCut = JSON.parse(await run("recover-cut"));
    expect(recoveredCut.calls).toEqual([]);
    expect(recoveredCut.continuations).toEqual([{ id: "conversation_restart", key: `turbo:${at}:conversation_restart:continue` }]);
    expect(recoveredCut.episode.switches[0].state).toBe("switched");
    expect(JSON.parse(await run("recover-cut")).continuations).toEqual([]);
    active.turbo!.switches = Array.from({ length: TURBO_SWITCH_LIMIT + 7 }, (_, i) => ({
      ...row.turbo!.switches[0]!, conversationId: `conversation_retained_${i}`, state: "switched" as const,
    }));
    environment.TURBO_RESTART_ROW = JSON.stringify(active);
    await run("seed");
    expect(JSON.parse(await run("inspect"))).toEqual(active.turbo!.switches);
    environment.LLV_SEAT_TICK_SETTINGS_FILE = path.join(root, "legacy", "seat-tick-settings.json");
    fs.mkdirSync(path.dirname(environment.LLV_SEAT_TICK_SETTINGS_FILE), { recursive: true });
    await run("seed-legacy");
    expect(JSON.parse(await run("inspect"))).toEqual(active.turbo!.switches);
    const legacy = JSON.parse(await run("legacy-autonomy"));
    expect(legacy.autonomy.until).toBe("2026-10-21T21:00:00.000Z");
    expect(legacy.turbo).toMatchObject({ startedAt: at, until: "2026-10-21T14:00:00.000Z" });
    expect(legacy.turbo.autonomyEpisode).toBeUndefined();
    expect(turboActive(legacy.turbo, now + 2 * hour)).toBe(false);

    environment.LLV_SEAT_TICK_SETTINGS_FILE = path.join(root, "legacy-unlimited", "seat-tick-settings.json");
    fs.mkdirSync(path.dirname(environment.LLV_SEAT_TICK_SETTINGS_FILE), { recursive: true });
    environment.TURBO_RESTART_ROW = JSON.stringify(on({ hours: null }));
    await run("seed-legacy");
    const unlimited = JSON.parse(await run("legacy-autonomy"));
    expect(unlimited.turbo).toMatchObject({ startedAt: at, until: null });
    expect(unlimited.turbo.autonomyEpisode).toBeUndefined();
    expect(turboActive(unlimited.turbo, now + 20 * hour)).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("episode-linked Turbo reloads an authorized extension and restores at its deadline in fresh processes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turbo-episode-restart-"));
  const environment = { ...process.env, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "xdg"), TMPDIR: path.join(root, "tmp"),
    LLV_STATE_DIR: path.join(root, "state"), LLV_SEAT_TICK_SETTINGS_FILE: path.join(root, "state", "seat-tick-settings.json") };
  const script = `
    import { readSeatTickSettings, readTurboSettings, changeSeatTickSettings, updateTurboEpisode, writeSeatTickSettings } from "./src/lib/monitor/seatTickSettings";
    import { endedTurbo } from "./src/lib/monitor/turbo";
    import { TurboSweep } from "./src/lib/monitor/turboSweep";
    const [phase, at] = process.argv.slice(-2);
    const now = Date.parse(at);
    Date.now = () => now;
    const project = "restart-fixture";
    const actor = { kind: "gateway", project: null, conversationId: null, seatEpoch: null };
    const apply = change => {
      const result = changeSeatTickSettings(project, change, { at, actor });
      if (!result.ok) throw new Error(result.error);
    };
    const calls = [];
    if (phase === "enable") {
      apply({ autonomy: { enabled: true }, turbo: { enabled: true } });
      updateTurboEpisode(project, at, row => ({ ...row, switches: [
        { conversationId: "conversation_fixture", accountId: "acct-a", model: "fixture", from: "default", to: "priority", state: "switched", at },
      ] }));
      writeSeatTickSettings("other-fixture", readSeatTickSettings(project));
    } else if (phase === "extend") {
      apply({ autonomy: { hours: 8 } });
    } else if (phase === "restore") {
      await new TurboSweep({ now: () => now, sleep: () => new Promise(() => {}),
        read: project => ({ turbo: endedTurbo(readTurboSettings(project).turbo, now) }),
        update: (project, startedAt, update) => updateTurboEpisode(project, startedAt, update),
        candidates: async () => { calls.push("unexpected discovery"); return []; },
        liveTier: async () => ({ live: true, tier: "priority" }),
        setTier: async (_id, _key, tier, cut) => { calls.push({ tier, cut }); return { cut: "none" }; },
      }).kick(project);
    }
    console.log(JSON.stringify({ turbo: readTurboSettings(project).turbo, other: readTurboSettings("other-fixture"), calls }));
  `;
  try {
    for (const directory of [environment.HOME, environment.XDG_CONFIG_HOME, environment.TMPDIR, environment.LLV_STATE_DIR]) fs.mkdirSync(directory, { recursive: true });
    const run = async (phase: string, hours: number) => {
      const child = Bun.spawn([process.execPath, "--eval", script, phase, new Date(now + hours * hour).toISOString()], {
        env: environment, stdout: "pipe", stderr: "pipe",
      });
      const watchdog = setTimeout(() => child.kill(), 10_000);
      try {
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect(code, stderr).toBe(0);
        return JSON.parse(stdout) as { turbo: NonNullable<SeatTickSettings["turbo"]>; other: object; calls: unknown[] };
      } finally {
        clearTimeout(watchdog);
        if (child.exitCode === null) { child.kill(); await child.exited; }
      }
    };
    expect((await run("enable", 0)).other).toEqual({});
    await run("extend", 3);
    const before = await run("read", 8);
    expect(before.turbo).toMatchObject({ startedAt: at, autonomyEpisode: { startedAt: at }, until: "2026-10-21T23:00:00.000Z" });
    expect(turboActive(before.turbo, now + 8 * hour)).toBe(true);
    const ended = await run("restore", 11);
    expect(ended.calls).toEqual([{ tier: "default", cut: "none" }]);
    expect(ended.turbo).toMatchObject({ enabled: false, endReason: "expired", revertedAt: "2026-10-21T23:00:00.000Z",
      switches: [{ state: "reverted" }] });
    expect((await run("restore", 11)).calls).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 20_000);

test("episode-linked Turbo follows a seat's autonomy stop or shortening, and an explicit Turbo duration detaches", () => {
  const simultaneous = change(defaultSeatTickSettings(project), { autonomy: { enabled: true }, turbo: { enabled: true } });
  expect(refused(simultaneous, { turbo: { hours: "episode", why: "stay accelerated" } }, seat)).toContain("only the operator");
  expect(refused(simultaneous, { turbo: { hours: "episode", why: "other project" } }, foreignSeat)).toContain("this project's seat");
  const rootAgent = { ...operator, conversationId: "conversation_root" };
  expect(change(simultaneous, { autonomy: { hours: 9 } }, rootAgent)).toMatchObject({
    autonomy: { until: "2026-10-21T21:00:00.000Z" }, turbo: { until: "2026-10-21T20:00:00.000Z" },
  });
  expect(refused(simultaneous, { turbo: { hours: "episode" } }, rootAgent)).toContain("only the operator");
  const standalone = change(change(defaultSeatTickSettings(project), { autonomy: { enabled: true } }),
    { turbo: { enabled: true } }, rootAgent);
  expect(standalone.turbo).toMatchObject({ enabled: true, until: "2026-10-21T14:00:00.000Z" });
  expect(standalone.turbo?.autonomyEpisode).toBeUndefined();
  const shortened = change(simultaneous, { autonomy: { hours: 1, why: "finish sooner" } }, seat, now + hour);
  expect(shortened.turbo?.until).toBe("2026-10-21T14:00:00.000Z");
  const stopped = change(simultaneous, { autonomy: { enabled: false, why: "finished" } }, seat, now + hour);
  expect(stopped.turbo).toMatchObject({ enabled: false, endedAt: "2026-10-21T13:00:00.000Z", endReason: "turned-off" });
  const wakesOff = change(simultaneous, { enabled: false, reason: "pause wakes" }, operator, now + hour);
  expect(wakesOff.turbo).toMatchObject({ enabled: false, endReason: "turned-off" });
  const restarted = change(stopped, { autonomy: { enabled: true } }, operator, now + hour);
  expect(restarted.autonomy?.startedAt).toBe("2026-10-21T13:00:00.000Z");
  expect(restarted.turbo?.enabled).toBe(false);
  const reauthorized = change(restarted, { turbo: { enabled: true, hours: "episode" } }, operator, now + hour);
  expect(reauthorized.turbo).toMatchObject({ startedAt: restarted.autonomy?.startedAt, autonomyEpisode: { startedAt: restarted.autonomy?.startedAt } });
  const fixed = change(simultaneous, { turbo: { hours: 1, why: "shorter Turbo" } }, seat);
  expect(fixed.turbo?.autonomyEpisode).toBeUndefined();
  expect(change(fixed, { autonomy: { hours: 10 } }).turbo?.until).toBe("2026-10-21T13:00:00.000Z");
  const untilOff = change(simultaneous, { turbo: { hours: null } });
  expect(untilOff.turbo?.autonomyEpisode).toBeUndefined();
  expect(change(untilOff, { autonomy: { enabled: false } }).turbo).toMatchObject({ enabled: true, until: null });
});

test("episode-linked Turbo keeps the default credit window finite and requires fresh approval on extension", () => {
  const autonomy = { enabled: true };
  const turbo = { enabled: true, credits: true, creditAccounts: ["acct-a"] };
  const paid = change(defaultSeatTickSettings(project), { autonomy, turbo });
  expect(paid.turbo).toMatchObject({ until: "2026-10-21T20:00:00.000Z", credits: { approved: true, until: "2026-10-21T14:00:00.000Z" } });
  expect(turboCreditExempt(paid.turbo, "acct-b", now)).toBe(false);
  expect(turboCreditExempt(paid.turbo, "acct-a", now + 2 * hour - 1)).toBe(true);
  expect(turboCreditExempt(paid.turbo, "acct-a", now + 2 * hour)).toBe(false);
  expect(effectiveSeatTickSettings(paid, now + 2 * hour, hour).turbo).toMatchObject({ enabled: true, credits: { approved: false } });
  expect(turboMandate(paid.turbo, now).join("\n")).toContain("on this project until 2026-10-21T14:00:00.000Z");

  const equalDeadlines = change(defaultSeatTickSettings(project), { autonomy: { ...autonomy, hours: 2 }, turbo });
  const extended = change(equalDeadlines, { autonomy: { hours: 8 } }, operator, now + hour);
  expect(extended.turbo).toMatchObject({ until: "2026-10-21T21:00:00.000Z", credits: { approved: true, until: "2026-10-21T14:00:00.000Z" } });
  expect(turboCreditExempt(extended.turbo, "acct-a", now + 2 * hour - 1)).toBe(true);
  expect(turboCreditExempt(extended.turbo, "acct-a", now + 2 * hour)).toBe(false);

  const shortenedParent = change(paid, { autonomy: { hours: 1 } }, operator);
  const extendedAgain = change(shortenedParent, { autonomy: { hours: 8 } }, operator, now + hour / 2);
  expect(turboCreditExempt(extendedAgain.turbo, "acct-a", now + hour - 1)).toBe(true);
  expect(turboCreditExempt(extendedAgain.turbo, "acct-a", now + hour)).toBe(true);
  expect(turboCreditExempt(extendedAgain.turbo, "acct-a", now + 2 * hour - 1)).toBe(true);
  expect(turboCreditExempt(extendedAgain.turbo, "acct-a", now + 2 * hour)).toBe(false);

  const selected = change(defaultSeatTickSettings(project), { autonomy, turbo: { ...turbo, hours: "episode" } });
  expect(turboCreditExempt(selected.turbo, "acct-a", now + 7 * hour)).toBe(true);
  const noRenewal = change(selected, { autonomy: { hours: 8 } }, operator, now + hour);
  expect(noRenewal.turbo).toMatchObject({ until: "2026-10-21T21:00:00.000Z", credits: { approved: false } });
  const renewed = change(selected, { autonomy: { hours: 8 }, turbo: { ...turbo, hours: "episode" } }, operator, now + hour);
  expect(turboCreditExempt(renewed.turbo, "acct-a", now + 9 * hour - 1)).toBe(true);
  expect(turboCreditExempt(renewed.turbo, "acct-a", now + 9 * hour)).toBe(false);
  expect(refused(defaultSeatTickSettings(project), { autonomy: { enabled: true, hours: 9 }, turbo: { ...turbo, hours: "episode" } })).toContain("finite Turbo");

  const unlimited = { enabled: true, hours: null };
  const paidUnlimited = change(defaultSeatTickSettings(project), { autonomy: unlimited, turbo });
  expect(paidUnlimited.turbo).toMatchObject({ enabled: true, until: null,
    credits: { approved: true, until: "2026-10-21T14:00:00.000Z" } });
  expect(turboCreditExempt(paidUnlimited.turbo, "acct-a", now + 2 * hour - 1)).toBe(true);
  expect(turboCreditExempt(paidUnlimited.turbo, "acct-a", now + 2 * hour)).toBe(false);
  expect(refused(defaultSeatTickSettings(project), { autonomy: unlimited, turbo: { ...turbo, hours: "episode" } })).toContain("finite Turbo");
  const free = change(selected, { autonomy: unlimited }, operator, now + hour);
  expect(free.turbo).toMatchObject({ enabled: true, until: null, credits: { approved: false } });
  expect(turboCreditExempt(free.turbo, "acct-a", now + 100 * hour)).toBe(false);
  expect(turboAccountVerdict(free.turbo, "acct-a", null, now + 100 * hour, true).verdict).toBe("hold");
  const shortened = change(free, { autonomy: { hours: 1 } }, operator, now + 100 * hour);
  expect(shortened.turbo?.credits.approved).toBe(false);
  expect(turboActive(shortened.turbo, now + 101 * hour)).toBe(false);
});

test("Turbo is off by default; the operator turns it on for 2 h, 1/2/4/8 h or until off; expiry is read on every read", () => {
  expect(turboActive(defaultSeatTickSettings(project).turbo, now)).toBe(false);
  let row = on();
  expect(row.turbo).toMatchObject({ enabled: true, startedAt: at, until: new Date(now + 2 * hour).toISOString(), endedAt: null, setBy: operator, plan,
    credits: { approved: false, accounts: [] }, switches: [] });
  expect(turboActive(row.turbo, now + 2 * hour - 1)).toBe(true);
  expect(turboActive(row.turbo, now + 2 * hour)).toBe(false);
  // A stopped Viewer cannot keep a past deadline alive: the read itself ends it.
  expect(effectiveSeatTickSettings(row, now + 3 * hour, hour).turbo).toMatchObject({ enabled: false, endReason: "expired", endedAt: row.turbo!.until });
  for (const hours of [1, 2, 4, 8]) expect(on({ hours }).turbo!.until).toBe(new Date(now + hours * hour).toISOString());
  expect(on({ hours: null }).turbo!.until).toBeNull();
  for (const hours of [0, 3, 12, 24, -1, "2"]) expect(refused(defaultSeatTickSettings(project), { turbo: { enabled: true, hours: hours as number } })).toContain("1, 2, 4 or 8");
  row = change(row, { turbo: { enabled: false } }, operator, now + hour);
  expect(row.turbo).toMatchObject({ enabled: false, endReason: "turned-off", endedAt: new Date(now + hour).toISOString() });
});

test("only the operator enables or extends; the seat shortens or turns off with a why; workers and other seats are refused", () => {
  const row = on();
  expect(refused(defaultSeatTickSettings(project), { turbo: { enabled: true, why: "operator asked" } }, seat)).toContain("only the operator");
  expect(refused(row, { turbo: { hours: 8, why: "operator asked" } }, seat)).toContain("only the operator");
  expect(refused(row, { turbo: { hours: 1 } }, seat)).toContain("why");
  expect(change(row, { turbo: { hours: 1, why: "limits drain too fast" } }, seat).turbo!.until).toBe(new Date(now + hour).toISOString());
  expect(change(row, { turbo: { enabled: false, why: "lane finished" } }, seat).turbo).toMatchObject({ enabled: false, why: "lane finished", setBy: seat });
  expect(refused(row, { turbo: { enabled: false, why: "x" } }, worker)).toContain("only the operator or this project's seat");
  expect(refused(row, { turbo: { enabled: false, why: "x" } }, foreignSeat)).toContain("only the operator or this project's seat");
  // An extension keeps the episode; a new start after off is a new episode.
  const extended = change(row, { turbo: { hours: 4 } }, operator, now + hour);
  expect(extended.turbo).toMatchObject({ startedAt: at, until: new Date(now + 5 * hour).toISOString() });
  const restarted = change(change(row, { turbo: { enabled: false } }), { turbo: { enabled: true } }, operator, now);
  expect(restarted.turbo!.startedAt).not.toBe(at);
  expect(restarted.turboHistory?.[0]?.startedAt).toBe(at);
});

test("the paid-credit approval is separate, off by default, operator-only, names accounts, needs a finite 1–8 h episode", () => {
  expect(on().turbo!.credits.approved).toBe(false);
  const paid = on({ credits: true, creditAccounts: ["acct-a", "acct-b"], hours: 4 });
  expect(paid.turbo!.credits).toMatchObject({ approved: true, accounts: ["acct-a", "acct-b"], approvedAt: at, withdrawnAt: null });
  // «Until off» is never offered with credits.
  expect(refused(defaultSeatTickSettings(project), { turbo: { enabled: true, hours: null, credits: true, creditAccounts: ["acct-a"] } })).toContain("1–8 h");
  expect(refused(on(), { turbo: { hours: null, credits: true, creditAccounts: ["acct-a"] } })).toContain("1–8 h");
  // It rides only on an enable or an extension, from the operator, naming allowed accounts.
  expect(refused(on(), { turbo: { credits: true, creditAccounts: ["acct-a"] } })).toContain("enables or extends");
  expect(refused(defaultSeatTickSettings(project), { turbo: { enabled: true, credits: true, creditAccounts: [] } })).toContain("name the accounts");
  expect(refused(defaultSeatTickSettings(project), { turbo: { enabled: true, credits: true, creditAccounts: ["acct-z"] } })).toContain("not allowed");
  expect(refused(on(), { turbo: { hours: 1, credits: true, creditAccounts: ["acct-a"], why: "operator said so" } }, seat)).toContain("only the operator");
  // The seat may withdraw it, with a why, and Turbo stays on.
  expect(refused(paid, { turbo: { credits: false } }, seat)).toContain("why");
  const withdrawn = change(paid, { turbo: { credits: false, why: "spend looks high" } }, seat);
  expect(withdrawn.turbo).toMatchObject({ enabled: true, credits: { approved: false, accounts: ["acct-a", "acct-b"], withdrawnBy: seat, withdrawnWhy: "spend looks high" } });
  // An extension asks again: extending without the approval drops it.
  expect(change(paid, { turbo: { hours: 8 } }, operator, now + hour).turbo!.credits.approved).toBe(false);
  expect(change(paid, { turbo: { hours: 8, credits: true, creditAccounts: ["acct-a"] } }, operator, now + hour).turbo!.credits).toMatchObject({ approved: true, accounts: ["acct-a"] });
  // It ends with the episode.
  const off = change(paid, { turbo: { enabled: false } }, operator, now + hour);
  expect(off.turbo!.credits.approved).toBe(false);
  expect(turboCreditExempt(off.turbo, "acct-a", now + hour)).toBe(false);
});

test("the credit guard exemption covers only named accounts, while the episode and its approval last", () => {
  const paid = on({ credits: true, creditAccounts: ["acct-a"], hours: 2 }).turbo!;
  expect(turboCreditExempt(paid, "acct-a", now)).toBe(true);
  expect(turboCreditExempt(paid, "acct-b", now)).toBe(false);
  expect(turboCreditExempt(paid, "acct-a", now + 2 * hour)).toBe(false);
  expect(turboCreditExempt(on().turbo, "acct-a", now)).toBe(false);
  expect(turboCreditExempt(null, "acct-a", now)).toBe(false);
});

test("credit rule: credit-holding accounts stop at 90 % without approval; missing or stale readings count as holding credits", () => {
  const limits = (usedPercent: number, credits?: EngineLimits["credits"]): EngineLimits => ({ session: { usedPercent: 10, resetsAt: null }, weekly: { usedPercent, resetsAt: null }, plan: "pro", capturedAt: null, ...(credits ? { credits } : {}) });
  const holding = { hasCredits: true, balance: "412", unlimited: false };
  const none = { hasCredits: false, balance: null, unlimited: false };
  const free = on().turbo!;
  const paid = on({ credits: true, creditAccounts: ["acct-a"] }).turbo!;
  expect(turboAccountVerdict(free, "acct-a", { limits: limits(100, holding), stale: false }, now, true)).toEqual({ verdict: "spend" });
  expect(turboAccountVerdict(free, "acct-b", { limits: limits(100, holding), stale: false }, now, false)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(free, "acct-a", { limits: limits(100, none), stale: false }, now, true)).toEqual({ verdict: "raise" });
  expect(turboAccountVerdict(free, "acct-c", { limits: limits(99, none), stale: false }, now)).toMatchObject({ verdict: "raise" });
  expect(turboAccountVerdict(free, "acct-a", { limits: limits(89.9, holding), stale: false }, now)).toMatchObject({ verdict: "raise" });
  expect(turboAccountVerdict(free, "acct-a", { limits: limits(90, holding), stale: false }, now)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(free, "acct-a", { limits: { ...limits(10, holding), session: { usedPercent: 95, resetsAt: null } }, stale: false }, now)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(free, "acct-a", { limits: limits(90, { hasCredits: false, balance: null, unlimited: true }), stale: false }, now)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(free, "acct-c", { limits: limits(95, none), stale: true }, now)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(free, "acct-c", { limits: limits(10, undefined), stale: false }, now)).toMatchObject({ verdict: "raise" });
  expect(turboAccountVerdict(free, "acct-c", { limits: limits(95, undefined), stale: false }, now)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(free, "acct-c", null, now)).toMatchObject({ verdict: "hold" });
  // A project approval needs the account's durable opt-in as well.
  expect(turboAccountVerdict(paid, "acct-a", { limits: limits(99.5, holding), stale: false }, now, false)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(paid, "acct-a", { limits: limits(99.5, holding), stale: false }, now, true)).toMatchObject({ verdict: "spend" });
  expect(turboAccountVerdict(paid, "acct-b", { limits: limits(95, holding), stale: false }, now, false)).toMatchObject({ verdict: "hold" });
  expect(turboAccountVerdict(paid, "acct-a", { limits: limits(95, holding), stale: false }, now + 3 * hour, true)).toMatchObject({ verdict: "spend" });
});

test("switch rows retain all pending work and bound only completed history, keyed by conversation", () => {
  const row = (id: number, state: TurboSwitch["state"]): TurboSwitch => ({ conversationId: `conversation_${id}`, accountId: "acct-a", model: "gpt-6.1-sol", from: null, to: "ultrafast", state, at });
  const many = upsertTurboSwitches([], Array.from({ length: TURBO_SWITCH_LIMIT + 7 }, (_, i) => row(i, "queued")));
  expect(many).toHaveLength(TURBO_SWITCH_LIMIT + 7);
  expect(many[0]!.conversationId).toBe("conversation_0");
  const updated = upsertTurboSwitches(many, [row(7, "switched")]);
  expect(updated).toHaveLength(TURBO_SWITCH_LIMIT + 7);
  expect(updated.find(item => item.conversationId === "conversation_7")!.state).toBe("switched");
  const terminal = Array.from({ length: TURBO_SWITCH_LIMIT + 7 }, (_, i) => row(1000 + i, "reverted"));
  const retained = upsertTurboSwitches(updated, terminal);
  expect(retained.filter(item => item.state === "reverted")).toHaveLength(TURBO_SWITCH_LIMIT);
  expect(retained.filter(item => item.state !== "reverted")).toEqual(updated);
  expect(retained.some(item => item.conversationId === "conversation_1000")).toBe(false);
  expect(turboProgress([row(1, "queued"), row(2, "switched"), row(3, "armed"), row(4, "skipped"), row(5, "failed"), row(6, "applying")]))
    .toEqual({ total: 6, switched: 1, armed: 1, skipped: 1, failed: 1, pending: 2, reverted: 0 });
});

test("ended episodes keep only the newest few in history; a lapse of the wake schedule keeps Turbo", () => {
  let row = defaultSeatTickSettings(project);
  for (let i = 0; i < TURBO_HISTORY_LIMIT + 3; i += 1) {
    row = change(row, { turbo: { enabled: true } }, operator, now + i * 10_000);
    row = change(row, { turbo: { enabled: false } }, operator, now + i * 10_000 + 5_000);
  }
  expect(row.turboHistory).toHaveLength(TURBO_HISTORY_LIMIT);
  const active = change(change(defaultSeatTickSettings(project), { enabled: false, reason: "quiet", until: new Date(now + hour).toISOString() }), { turbo: { enabled: true } });
  const lapsed = effectiveSeatTickSettings(active, now + 90 * 60_000, hour);
  expect(lapsed.lapsed).toBe(true);
  expect(seatTickSettingsAfterLapse(project, lapsed).turbo?.startedAt).toBe(active.turbo!.startedAt);
});

test("the wake overlay: full text on a new revision, a pointer after, nothing once ended; names the credit approval", () => {
  const labels = (id: string) => ({ "acct-a": "Account A", "acct-b": "Account B", "acct-c": "Account C" }[id] ?? id);
  const free = on().turbo!;
  const full = turboMandate(free, now, false, labels).join("\n");
  expect(full).toContain(`Turbo on until ${free.until}`);
  expect(full).toContain("Account A: ultrafast on gpt-6.1-sol");
  expect(full).toContain("Paid credits: not approved");
  expect(full).toContain("90 %");
  expect(full.length).toBeLessThanOrEqual(700);
  const pointer = turboMandate(free, now, true, labels).join("\n");
  expect(pointer).toContain("no paid credits");
  expect(pointer.length).toBeLessThanOrEqual(200);
  const paid = on({ credits: true, creditAccounts: ["acct-a", "acct-b"] }).turbo!;
  expect(turboMandate(paid, now, false, labels).join("\n")).toContain("Paid credits: approved for Account A, Account B on this project until");
  expect(turboMandate(paid, now, true, labels).join("\n")).toContain("paid credits approved (Account A, Account B)");
  expect(turboMandate(free, now + 3 * hour, false, labels)).toEqual([]);
});

test("the seat notices: one on, one off, each with a stable idempotency key and no operator text", () => {
  const labels = (id: string) => id.toUpperCase();
  const free = on().turbo!;
  const notice = turboNotice(free, "on", { conversations: 7 }, labels);
  expect(notice.key).toBe(`turbo:${free.startedAt}:on`);
  expect(notice.text).toContain("Turbo is on");
  expect(notice.text).toContain("7 live Codex conversation");
  const off = change(defaultSeatTickSettings(project), { turbo: { enabled: true } });
  const ended = change(off, { turbo: { enabled: false } }, operator, now + hour).turbo!;
  const offNotice = turboNotice(ended, "off", { conversations: 0 }, labels);
  expect(offNotice.key).toBe(`turbo:${free.startedAt}:off`);
  expect(offNotice.text).toContain("Turbo ended (turned-off");
});

test("a wake with both full overlays and a full agenda stays within 4,000 characters, agenda cut first", () => {
  const autonomyRow = applySeatTickSettingsChange(defaultSeatTickSettings(project), { autonomy: { enabled: true } }, { actor: operator, at }).ok;
  expect(autonomyRow).toBe(true);
  const row = change(change(defaultSeatTickSettings(project), { autonomy: { enabled: true } }), { turbo: { enabled: true, hours: 2, credits: true, creditAccounts: ["acct-a", "acct-b"] } });
  const base = { project, reasons: [{ kind: "interval" as const, detail: "work" }], signals: [], deferred: 0, mandateCarriesContract: true, now };
  const quiet = seatTickWakeMessage({ ...base, items: [], autonomy: row.autonomy, turbo: row.turbo });
  expect(quiet).toContain("Full autonomy until");
  expect(quiet).toContain("Turbo on until");
  expect(quiet).toContain("Paid credits: approved for Account A, Account B");
  const busy = seatTickWakeMessage({ ...base, autonomy: row.autonomy, turbo: row.turbo, monitorPrompt: "note ".repeat(3200), operatorInstructions: "x".repeat(500),
    items: Array.from({ length: 40 }, (_, i) => ({ kind: "task" as const, id: `t${i}`, label: `work item ${i} `.repeat(20) })) });
  expect(busy.length).toBeLessThanOrEqual(4000);
  expect(busy).toContain("Full autonomy until");
  expect(busy).toContain("Turbo on until");
  expect(busy).toContain("…");
  const pointer = seatTickWakeMessage({ ...base, items: [], turbo: row.turbo, turboUnchanged: true });
  expect(pointer).toContain("paid credits approved (Account A, Account B)");
  expect(pointer).not.toContain("Delegatus switches live Codex conversations itself");
  expect(seatTickWakeMessage({ ...base, items: [], turbo: row.turbo, now: now + 3 * hour })).not.toContain("Turbo");
});

test("a project approval still requires the account spending opt-in", async () => {
  const { writeSeatTickSettings } = await import("./seatTickSettings");
  const { selectProjectAccount, admitAutomaticAccountTarget } = await import("@/lib/accounts/projectSelection");
  const observation = (accountId: string) => ({ engine: "codex" as const, accountId, authenticated: true, authCheckedAt: at,
    limits: { session: { usedPercent: 10, resetsAt: null }, weekly: { usedPercent: 99.5, resetsAt: Math.floor(now / 1000) + 3600 }, plan: "promax", capturedAt: Math.floor(now / 1000),
      credits: { hasCredits: true, balance: "412", unlimited: false } },
    provenance: { source: "live" as const, reason: null, staleSince: null }, observedAt: at, bootId: "boot-turbo" });
  const select = (forProject: string) => selectProjectAccount({ project: forProject, engine: "codex", accounts: [{ id: "acct-a", authPresent: true }],
    observations: [observation("acct-a")], bindings: [], requestedId: "acct-a", now });
  writeSeatTickSettings(project, change(defaultSeatTickSettings(project), { turbo: { enabled: true } }));
  expect(select(project).kind).toBe("exhausted");
  writeSeatTickSettings(project, change(defaultSeatTickSettings(project), { turbo: { enabled: true, credits: true, creditAccounts: ["acct-a"] } }));
  expect(select(project).kind).toBe("exhausted");
  expect(select("another-project").kind).toBe("exhausted");
  for (const bindings of [[], [{ project, engine: "codex" as const, accountId: "acct-a", createdAt: at }]]) {
    expect(selectProjectAccount({ project, engine: "codex", accounts: [{ id: "acct-a", authPresent: true }], observations: [observation("acct-a")],
      bindings, requestedId: "acct-a", requireCapacity: true, now }).kind).toBe("exhausted");
  }
  expect(admitAutomaticAccountTarget({ project, engine: "codex", observations: [observation("acct-a")], bindings: [], targetId: "acct-a", now }).kind).toBe("exhausted");
  // Expiry ends the exemption.
  expect(selectProjectAccount({ project, engine: "codex", accounts: [{ id: "acct-a", authPresent: true }], observations: [observation("acct-a")], bindings: [], requestedId: "acct-a", now: now + 3 * hour }).kind).toBe("exhausted");
});
