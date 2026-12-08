import "./engineEnvironment.fixture";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_CPU_PRESSURE_POLICY } from "@/lib/runtime/cpuPressure";
import { BUILD_ONLY, create, expect, harness, loadPipelines, patchPipeline, test, tickPipelines } from "./engine.fixture";

const START = Date.parse("2026-11-26T10:00:00Z");
const DEADLINE = START + 30 * 60_000;
const stamp = (ms: number) => new Date(ms).toISOString();
const current = () => loadPipelines()[0]!;
const attempt = () => current().runs[0]!.attempts[0]!;
const REASON = "Agent launch refused: 1536 MiB RAM available; at least 2048 MiB required. Retry after memory is freed.";

test("a memory-starved stage waits before launch admission, then starts the same attempt", async () => {
  const h = harness();
  let now = START;
  let availableMiB: number | null = 1536;
  let probes = 0;
  h.ports.now = () => stamp(now);
  h.ports.launchMemoryShortage = async () => { probes++; return availableMiB; };
  await create(h.ports, BUILD_ONLY as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);

  expect(current()).toMatchObject({ state: "running", cursor: { state: "pending" },
    stateDetail: "waiting for launch memory: 1536 MiB RAM available, 2048 MiB required" });
  expect(attempt()).toMatchObject({ n: 1, state: "pending", launchId: null, launchMemoryWait: {
    startedAt: stamp(START), rounds: 1, retryAfter: stamp(START + 5000), availableMiB: 1536, requiredMiB: 2048,
  } });
  now += 4999;
  await tickPipelines([], h.ports);
  expect(probes).toBe(1);
  for (const backoff of [10_000, 20_000, 30_000, 30_000]) {
    now = Date.parse(attempt().launchMemoryWait!.retryAfter);
    await tickPipelines([], h.ports);
    expect(Date.parse(attempt().launchMemoryWait!.retryAfter)).toBe(now + backoff);
    expect(current().state).toBe("running");
  }
  expect(h.spawnInputs).toHaveLength(0);

  availableMiB = null;
  now = Date.parse(attempt().launchMemoryWait!.retryAfter);
  expect((await patchPipeline(current().id, { action: "pause" }, h.ports)).pipeline?.state).toBe("paused");
  await tickPipelines([], h.ports);
  expect(h.spawnInputs).toHaveLength(0);
  expect((await patchPipeline(current().id, { action: "resume" }, h.ports)).pipeline?.state).toBe("running");
  await tickPipelines([], h.ports);
  expect(h.spawnInputs).toHaveLength(1);
  expect(current()).toMatchObject({ state: "running", cursor: { state: "running" }, stateDetail: "resumed by operator" });
  expect(current().runs[0]!.attempts).toHaveLength(1);
  expect(attempt().launchMemoryWait).toBeUndefined();
});

test("a healthy sample ends the RAM wait while CPU admission holds the launch", async () => {
  const h = harness();
  let now = START;
  let availableMiB: number | null = 1536;
  h.ports.now = () => stamp(now);
  h.ports.launchMemoryShortage = () => availableMiB;
  await create(h.ports, BUILD_ONLY as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().launchMemoryWait?.startedAt).toBe(stamp(START));

  const recovered = START + 5_000;
  now = recovered;
  availableMiB = null;
  h.ports.cpuPressureHold = () => ({ since: recovered, avg10: 90, deferred: false, policy: DEFAULT_CPU_PRESSURE_POLICY });
  await tickPipelines([], h.ports);
  expect(current().stateDetail).toContain("held for CPU pressure");
  expect(attempt().launchMemoryWait).toBeUndefined();
  now = DEADLINE + 1;
  availableMiB = 1664;
  await tickPipelines([], h.ports);

  expect(current()).toMatchObject({ state: "running", cursor: { state: "pending" },
    stateDetail: "waiting for launch memory: 1664 MiB RAM available, 2048 MiB required" });
  expect(attempt().launchMemoryWait).toMatchObject({ startedAt: stamp(now), rounds: 1, retryAfter: stamp(now + 5_000) });
  expect(h.spawnInputs).toHaveLength(0);
});

test("a launch-memory deadline survives a controller process restart", async () => {
  const h = harness();
  h.ports.now = () => stamp(START);
  h.ports.launchMemoryShortage = () => 1792;
  await create(h.ports, BUILD_ONLY as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempt().launchMemoryWait?.startedAt).toBe(stamp(START));

  const result = spawnSync(process.execPath, ["--no-env-file", fileURLToPath(new URL("./fixtures/launchMemoryRestart.ts", import.meta.url)),
    current().id, stamp(DEADLINE)], {
    cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, NODE_ENV: "test", LLV_TEST_LAUNCH_MEMORY_RESTART: "1" },
  });
  expect(result.status, result.stderr || result.error?.message).toBe(0);
  const report = JSON.parse(result.stdout.trimEnd().split("\n").at(-1)!);
  expect(report).toMatchObject({ beforeDeadline: { state: "running", retryAfter: stamp(DEADLINE) }, starts: 0 });
  expect(current().state).toBe("needs_decision");
  expect(current().stateDetail).toContain("Launch memory did not recover within 30 minutes (1664 MiB RAM available, 2048 MiB required)");
  expect(attempt().launchMemoryWait?.startedAt).toBe(stamp(START));
}, 25_000);

test.each([true, false])("a memory refusal after reservation requires proof of non-execution (proof=%s)", async neverBegan => {
  const h = harness();
  let now = START;
  h.ports.now = () => stamp(now);
  h.ports.deferStageGit = true;
  const launch = h.ports.spawnAgent;
  const reservation = { launchId: "memory-refused", conversationId: "conversation_memory_refused" };
  let refusals = 0;
  const requestIds: string[] = [];
  h.ports.spawnAgent = async (input, reserve) => {
    requestIds.push(input.clientAttemptId);
    if (refusals > 0) return launch(input, reserve);
    await reserve(reservation);
    refusals++;
    throw new Error(REASON);
  };
  h.ports.spawnReceipt = id => id === reservation.launchId && refusals > 0
    ? { ...reservation, state: "failed", neverBegan, error: REASON, sessionId: null, transcript: null, paneId: null }
    : null;
  await create(h.ports, BUILD_ONLY as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(requestIds).toHaveLength(1);
  expect(h.spawnInputs).toHaveLength(0);
  if (!neverBegan) {
    expect(current()).toMatchObject({ state: "needs_decision", stateDetail: REASON });
    expect(attempt().launchId).toBe(reservation.launchId);
    return;
  }

  expect(current()).toMatchObject({ state: "running", cursor: { state: "pending" } });
  expect(attempt()).toMatchObject({ launchId: null, retiredLaunches: [{ launchId: reservation.launchId, error: REASON }],
    launchMemoryWait: { retryAfter: stamp(START + 5000), availableMiB: 1536 } });
  now += 5000;
  await tickPipelines([], h.ports);
  expect(requestIds).toHaveLength(2);
  expect(requestIds[1]).not.toBe(requestIds[0]!);
  expect(h.spawnInputs).toHaveLength(1);
  expect(current()).toMatchObject({ state: "running", cursor: { state: "running" }, stateDetail: null });
});
