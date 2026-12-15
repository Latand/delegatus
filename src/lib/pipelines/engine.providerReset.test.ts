import { expect, test, tickPipelines, loadPipelines, savePipelines, LIMITED_ACCOUNT, SPARE_ACCOUNT, providerRecoveryHarness } from "./engine.fixture";

for (const engine of ["claude", "codex"] as const) {
  for (const pinned of [true, false]) {
    test.each([null, -120_000, 6 * 3600_000])(
      engine + " usage cut has no automatic continuation, pinned " + pinned + ", reset delay %s",
      async resetDelay => {
        const f = await providerRecoveryHarness(engine, engine === "claude" ? "rate_limit" : "usage_limit_exceeded",
          "You've hit your session limit", resetDelay, pinned);
        const initial = loadPipelines()[0]!;
        const starts = f.h.spawnInputs.length;
        const scheduled: number[] = [];
        const moves: string[] = [];
        f.h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
        f.h.ports.requestConversationReseat = async (_id, target) => { moves.push(target); };
        f.h.ports.scheduleTick = delay => { scheduled.push(delay); };
        for (const delay of [0, 60_000, 7 * 3600_000]) {
          f.advance(delay);
          await tickPipelines([], { ...f.h.ports });
          const lane = loadPipelines()[0]!;
          expect(lane.state).toBe("needs_decision");
          expect(lane.runs[0]!.attempts).toHaveLength(1);
          expect(lane.runs[0]!.attempts[0]!.conversationId).toBe(initial.runs[0]!.attempts[0]!.conversationId);
          expect(lane.worktreeDir).toBe(initial.worktreeDir);
          expect(lane.runs[0]!.attempts[0]!.providerWait?.stageRetry).toBeUndefined();
          savePipelines([lane]);
        }
        expect(scheduled).not.toContain(15 * 60_000);
        expect(moves).toEqual([]);
        expect(f.sends).toEqual([]);
        expect(f.h.spawnInputs).toHaveLength(starts);
      },
    );
  }
}
