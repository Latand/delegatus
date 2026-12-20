import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, spyOn, test } from "bun:test";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { attemptReferencesClear } from "./attemptTempFilesystem";
import { runAttemptTempSweep } from "./attemptTempProduction";
import { seedWorkScratchFixture, WORK_TICK } from "./attemptTempProduction.testSupport";

test("work-shaped backlog visits beyond four and drains the 279 overdue registered roots", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-work-drain-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  let closeStore: (() => void) | undefined;
  let restoreClock: (() => void) | undefined;
  try {
    const { store, directories } = seedWorkScratchFixture(root, 812, 279);
    closeStore = () => store.close();
    let now = WORK_TICK;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    restoreClock = () => clock.mockRestore();
    const ticks: { ms: number; cpu: number; checked: number; removed: number }[] = [];
    let firstCheckoutDeferral = true;
    const tick = async (injectDeferral = false) => {
      const start = performance.now();
      const report = (await runAttemptTempSweep({
        scan: () => ({ ownNamespace: null, processes: [] }),
        availableBytes: () => 412e9,
        references: async (original, current, scan) => {
          if (injectDeferral && original === directories[0] && firstCheckoutDeferral) {
            firstCheckoutDeferral = false;
            throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
          }
          return attemptReferencesClear(original, current, scan, async () => true);
        },
      }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" }))!;
      ticks.push({ ms: performance.now() - start, cpu: report.cleanup.sweepCpuSeconds, checked: report.checked, removed: report.removed });
      return report;
    };
    const first = await tick(true);
    // Keep the first-tick sample even when the fix is absent on the baseline.
    if (process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK === "1")
      console.log(JSON.stringify({ fixture: "work-drain-first-tick", ...ticks[0] }));
    expect(first.checked).toBeGreaterThan(4);
    expect(first.outcomes).toContainEqual(expect.objectContaining({ directory: directories[0], reasonCode: "checkout_budget" }));
    const horizon = WORK_TICK + 2 * 60 * 60_000;
    while (now < horizon && directories.slice(0, 279).some(directory => fs.existsSync(directory))) {
      const pendingRetries = directories.slice(0, 279).map(directory => store.owner(directory)?.checkedAt ?? now)
        .filter(retryAt => retryAt > now);
      now = Math.max(now + 120_000, pendingRetries.length ? Math.min(...pendingRetries) : now + 120_000);
      await tick();
    }
    if (process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK === "1")
      console.log(JSON.stringify({ fixture: "work-drain", ticks: ticks.length, maxMs: Math.max(...ticks.map(tick => tick.ms)),
        cpuSeconds: ticks.reduce((sum, tick) => sum + tick.cpu, 0), removed: ticks.reduce((sum, tick) => sum + tick.removed, 0) }));
    expect(directories.slice(0, 279).filter(directory => fs.existsSync(directory))).toHaveLength(0);
    expect(firstCheckoutDeferral).toBeFalse();
    expect(directories.slice(279).every(directory => store.has(directory) && fs.existsSync(directory))).toBeTrue();
  } finally {
    restoreClock?.();
    closeStore?.();
    closeAgentRegistryForTests();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 300_000);
