import { expect, test, tickPipelines, loadPipelines, LIMITED_ACCOUNT, SPARE_ACCOUNT, providerRecoveryHarness } from "./engine.fixture";

for (const engine of ["claude", "codex"] as const) {
  test.each([false, true])(`${engine} a reset never creates a successor even without a continuation port (pool=%s)`, async pool => {
    const f = await providerRecoveryHarness(engine, engine === "claude" ? "rate_limit" : "usage_limit_exceeded",
      "You've hit your session limit", 120_000, !pool);
    f.h.ports.resumeSeveredTurn = undefined;
    f.h.ports.allowedAccountIds = () => pool ? [LIMITED_ACCOUNT, SPARE_ACCOUNT] : [LIMITED_ACCOUNT];
    const original = loadPipelines()[0]!;
    for (const delay of [0, 180_000, 3600_000]) {
      f.advance(delay);
      await tickPipelines([], { ...f.h.ports });
      const lane = loadPipelines()[0]!;
      expect(lane.state).toBe("needs_decision");
      expect(lane.worktreeDir).toBe(original.worktreeDir);
      expect(lane.runs[0]!.attempts.map(row => row.launchId)).toEqual([original.runs[0]!.attempts[0]!.launchId]);
      expect(f.h.spawnInputs).toHaveLength(1);
    }
  });
}
