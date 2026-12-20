import { expect, test, tickPipelines, loadPipelines, providerRecoveryHarness } from "./engine.fixture";

test.each(["claude", "codex"] as const)("%s limit with an unconfirmed stop keeps custody until the host is stopped", async engine => {
  const f = await providerRecoveryHarness(engine, engine === "claude" ? "rate_limit" : "usage_limit_exceeded",
    "You've hit your session limit", 60_000);
  const stop = f.h.ports.stopStageAgent;
  let confirmed = false;
  f.h.ports.stopStageAgent = async (...args) => confirmed ? stop(...args) : { outcome: "failed", error: "still live" };
  await tickPipelines([], f.h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.suspension?.stoppedAt).toBeUndefined();
  confirmed = true;
  f.advance(120_000);
  await tickPipelines([], f.h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane.state).toBe("needs_decision");
  expect(lane.runs[0]!.attempts[0]!.suspension?.stoppedAt).toBeDefined();
  expect(f.h.spawnInputs).toHaveLength(1);
  expect(f.sends).toEqual([]);
});
