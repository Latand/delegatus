import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childStopGraceMs, FULL_STOP_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS, shutdownTimeoutMs, STANDBY_DRAIN_MS, launcherStartupDeadline, ROLLBACK_TIMEOUT_MS, rollbackSelectionMatches, STOP_TIMEOUT_MS, SWITCH_TIMEOUT_MS, TERMINAL_BOOTSTRAP_TIMEOUT_MS, startupHandoffSucceeded, terminalHealthPublishedBefore } from "./launcher-deadline.mjs";
import { renderLoginService } from "./login-service.mjs";
import { waitForRuntimeHostStartup } from "./server-runtime.mjs";

const healthyRecord = {
  launcher: { pid: 41, startIdentity: "41:fixed", state: "healthy" },
  web: { pid: 51, state: "healthy" },
  runtimeHost: { pid: 61, state: "healthy" },
};

test("startup expiry yields supervision only to its live, recorded healthy child", () => {
  expect(startupHandoffSucceeded(41, true, false, healthyRecord)).toBe(true);
  expect(startupHandoffSucceeded(42, true, false, healthyRecord)).toBe(false);
  expect(startupHandoffSucceeded(41, false, false, healthyRecord)).toBe(false);
  expect(startupHandoffSucceeded(41, true, true, healthyRecord)).toBe(false);
  expect(startupHandoffSucceeded(41, true, false, { ...healthyRecord, web: { state: "starting" } })).toBe(false);
  expect(startupHandoffSucceeded(41, true, false, { ...healthyRecord, runtimeHost: { state: "starting" } })).toBe(false);
  expect(startupHandoffSucceeded(41, true, false, { ...healthyRecord, launcher: { pid: 41, startIdentity: "", state: "healthy" } })).toBe(false);
});

test("launcher escalation leaves both relay processes their transport and completion budgets", () => {
  const state = mkdtempSync(join(tmpdir(), "relay-exit-"));
  try {
    expect(childStopGraceMs(state)).toBe(2000);
    expect(shutdownTimeoutMs(state)).toBe(2 * STOP_TIMEOUT_MS);
    mkdirSync(join(state, "external-relay"));
    expect(childStopGraceMs(state)).toBeGreaterThan((25 + 15 + 5) * 1000);
    expect(shutdownTimeoutMs(state)).toBe(SHUTDOWN_TIMEOUT_MS);
    expect(SHUTDOWN_TIMEOUT_MS).toBeGreaterThan(childStopGraceMs(state) + STOP_TIMEOUT_MS);
    // The standby's 5 s claim, its transport and one busy completion.
    expect(childStopGraceMs(state, STANDBY_DRAIN_MS)).toBeGreaterThan((5 + 15 + 5) * 1000);
  } finally { rmSync(state, { recursive: true, force: true }); }
});

test("a full stop drains the Viewer, the agents and the runtime host inside the login service's stop timeout", () => {
  const state = mkdtempSync(join(tmpdir(), "relay-full-stop-"));
  try {
    mkdirSync(join(state, "external-relay"));
    const agentDrainMs = 15_000;
    expect(FULL_STOP_TIMEOUT_MS).toBeGreaterThan(childStopGraceMs(state) + agentDrainMs + childStopGraceMs(state, STANDBY_DRAIN_MS));
  } finally { rmSync(state, { recursive: true, force: true }); }
  const service = (platform: "linux" | "darwin") => renderLoginService({ platform, root: "/opt/delegatus", bun: "/opt/bun", port: 8898, env: {}, home: "/srv/fixture" });
  const seconds = [/TimeoutStopSec=(\d+)/.exec(service("linux")), /<key>ExitTimeOut<\/key><integer>(\d+)/.exec(service("darwin"))].map(match => Number(match?.[1]));
  for (const limit of seconds) expect(FULL_STOP_TIMEOUT_MS).toBeLessThan(limit * 1000);
});

test("the terminal bootstrap covers the switch, rollback, both combined shutdowns and a margin", () => {
  expect(TERMINAL_BOOTSTRAP_TIMEOUT_MS).toBeGreaterThan(SWITCH_TIMEOUT_MS + ROLLBACK_TIMEOUT_MS + 2 * SHUTDOWN_TIMEOUT_MS);
  expect(TERMINAL_BOOTSTRAP_TIMEOUT_MS).toBe(SWITCH_TIMEOUT_MS + ROLLBACK_TIMEOUT_MS + 2 * SHUTDOWN_TIMEOUT_MS + 30_000);
});

test("terminal readiness is judged by the durable publication timestamp", () => {
  const expiry = Date.parse("2026-11-26T12:00:00.000Z");
  expect(terminalHealthPublishedBefore({ updatedAt: "2026-11-26T11:59:59.999Z" }, expiry)).toBe(true);
  expect(terminalHealthPublishedBefore({ updatedAt: "2026-11-26T12:00:00.450Z" }, expiry)).toBe(false);
  expect(terminalHealthPublishedBefore({}, expiry)).toBe(false);
});

test("checkout fallback requires the selected pointer to match the prior release", () => {
  const prior = JSON.stringify({ sha: "a".repeat(40), dir: "/prior" }) + "\n";
  const candidate = JSON.stringify({ sha: "b".repeat(40), dir: "/candidate" }) + "\n";
  expect(rollbackSelectionMatches(null, null)).toBe(true);
  expect(rollbackSelectionMatches(candidate, null)).toBe(false);
  expect(rollbackSelectionMatches(prior, prior)).toBe(true);
  expect(rollbackSelectionMatches(candidate, prior)).toBe(false);
});

test("runtime-host readiness accepts a socket probe already in flight at the silence boundary", async () => {
  let now = 0;
  await waitForRuntimeHostStartup({
    now: () => now, silenceMs: 30_000, ceilingMs: 300_000,
    timeout: () => "timed out",
    check: async () => { now = 29_900; now = 30_001; return true; },
    progress: async () => [], sleep: async milliseconds => { now += milliseconds; },
  });
  expect(now).toBe(30_001);
});

test("runtime-host readiness applies its in-flight file snapshot before the pending socket result", async () => {
  let now = 0;
  let checks = 0;
  await waitForRuntimeHostStartup({
    now: () => now, silenceMs: 30_000, ceilingMs: 300_000,
    timeout: () => "timed out",
    check: async () => {
      checks++;
      if (checks === 1) { now = 29_500; return false; }
      now = 30_600;
      return true;
    },
    progress: async () => { now = 30_500; return [["phase", 2, "fence-acquired"]]; },
    sleep: async milliseconds => { now += milliseconds; },
  });
  expect(checks).toBe(2);
  expect(now).toBe(30_600);
});

test("runtime-host readiness adapts synchronous evidence and sleep callbacks", async () => {
  let checks = 0;
  await waitForRuntimeHostStartup({
    now: () => checks * 100,
    check: () => ++checks > 1,
    progress: () => [["phase", 1, "fence-acquired"]],
    timeout: () => "timed out",
    sleep: async () => {},
  });
  expect(checks).toBe(2);
});

test("checkout startup follows the durable rollback expiry after the switch window", () => {
  const switchDeadline = 10_000, rollbackDeadlineAt = 610_000, bootstrapDeadline = 640_000;
  const trial = { requestId: "fixed-request", target: "fixed-target", state: "rolled-back", rollbackDeadlineAt };
  expect(launcherStartupDeadline({ active: true, switchDeadline, trial, requestId: trial.requestId, target: trial.target,
    bootstrapDeadline, teardownGraceMs: 2 * STOP_TIMEOUT_MS, now: 10_100 })).toEqual({
    phase: "rollback", deadline: rollbackDeadlineAt, expired: false,
  });
  expect(launcherStartupDeadline({ active: true, switchDeadline, trial: { ...trial, refused: true, detail: "guard refused" },
    requestId: trial.requestId, target: trial.target, bootstrapDeadline, teardownGraceMs: 2 * STOP_TIMEOUT_MS,
    now: 10_100 })).toEqual({ phase: "refused", deadline: 10_100, expired: true });
  expect(launcherStartupDeadline({ active: true, switchDeadline, trial: { ...trial, state: "starting" },
    requestId: trial.requestId, target: trial.target, bootstrapDeadline, teardownGraceMs: 2 * STOP_TIMEOUT_MS,
    now: switchDeadline + 2 * STOP_TIMEOUT_MS })).toMatchObject({ phase: "switch", expired: true });
});
