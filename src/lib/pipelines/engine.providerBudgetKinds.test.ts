import { expect, test, tickPipelines, loadPipelines, LIMITED_ACCOUNT, SPARE_ACCOUNT, stageTranscript, readFixtures, providerRecoveryHarness, cutChainKit, CHAIN_RESET, otherKindCut } from "./engine.fixture";

for (const engine of ["claude", "codex"] as const) {
  for (const pool of [false, true]) {
    test.each(["capacity", "auth"] as const)(`${engine} a later %s observation leaves the quota stop intact (pool=${pool})`, async kind => {
      const f = await providerRecoveryHarness(engine, engine === "claude" ? "rate_limit" : "usage_limit_exceeded", "You've hit your session limit", null, !pool);
      f.advance(Date.parse("2026-10-05T17:22:09Z") - f.now());
      const reset = CHAIN_RESET["10pm"];
      f.h.ports.allowedAccountIds = () => pool ? [LIMITED_ACCOUNT, SPARE_ACCOUNT] : [LIMITED_ACCOUNT];
      const records: Record<string, unknown>[] = [];
      const file = stageTranscript(`chain-kind-${engine}-${pool}-${kind}`, []);
      const k = cutChainKit(f, engine, () => file, records);
      k.notice("10pm", reset);
      k.write();
      readFixtures(f.h, { "/codex/stage-1.jsonl": file });
      await tickPipelines([], f.h.ports);
      const stopped = loadPipelines()[0]!;
      expect(stopped.state).toBe("needs_decision");
      f.advance(reset * 1000 + 60_000 - f.now());
      await k.harnessWake();
      otherKindCut(f, engine, records, kind);
      k.write();
      await tickPipelines([], { ...f.h.ports });
      const lane = loadPipelines()[0]!;
      expect(lane.stateDetail).toBe(stopped.stateDetail);
      expect(lane.runs[0]!.attempts).toHaveLength(1);
      expect(f.h.spawnInputs).toHaveLength(1);
      expect(f.sends).toEqual([]);
    });
  }
}
