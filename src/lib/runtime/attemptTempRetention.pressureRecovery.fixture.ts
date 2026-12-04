import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { AttemptTempStore } from "./attemptTempRetention";
import { savePipelines } from "../pipelines/store";
import { finishedLane } from "./attemptTempRetention.testSupport";
import { statePath } from "../configDir";
import { cleanupPressureFixtures, NOW, fixture, realParentPass, restoreEnvironment } from "./attemptTempPressure.testSupport";

export function mixedPressureRecoveryTests(lowSpace: boolean) {
  afterEach(cleanupPressureFixtures);
  for (const timeoutPrefix of [1, 8, 32]) {
    test.each(["allocation", "protection"] as const)(
      `real parent progresses through mixed timeout/finite %s proofs (timeouts=${timeoutPrefix}, low-space=${lowSpace})`,
      async phase => {
        const originalEnv = { ...process.env }, f = fixture();
        const state = path.join(f.root, "state"), scratch = path.join(state, "scratch"); fs.mkdirSync(scratch, { recursive: true });
        process.env.LLV_STATE_DIR = state;
        const store = new AttemptTempStore(), config = path.join(f.root, "fixture.json");
        const directories: { directory: string; identity: string; bytes: number }[] = [];
        const finiteCount = timeoutPrefix === 1 ? 32 : 8, count = timeoutPrefix + finiteCount;
        try {
          savePipelines([finishedLane(f.root, new Date(NOW - 2 * 86400_000).toISOString())]);
          for (let n = 0; n < count; n++) {
            const directory = path.join(scratch, `llv-stage-${String(n).padStart(6, "0")}`);
            fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "data"), Buffer.alloc(4096));
            store.register({ directory, pipelineId: "retention-lane", launchId: "retention-launch", retainUntilClose: false, createdAt: NOW - 1000 });
            const stat = fs.statSync(directory);
            const blocks = fs.readdirSync(directory).reduce(
              (total, name) => total + fs.lstatSync(path.join(directory, name)).blocks, stat.blocks);
            const bytes = blocks * 512;
            expect(bytes).toBeGreaterThan(0);
            store.measure(directory, bytes);
            directories.push({ directory, identity: `${stat.dev}:${stat.ino}`, bytes });
          }
          process.env.LLV_TEMP_SWEEP = "on"; process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = lowSpace ? "1000000000" : "0";
          process.env.LLV_PRESSURE_FIXTURE = config;
          let removed = 0;
          let previousFirst: string | undefined;
          for (let pass = 0; pass < 8 && removed < finiteCount; pass++) {
            fs.writeFileSync(config, JSON.stringify({ pressureInventory: true, now: NOW, freeBytes: lowSpace ? 0 : 1e12,
              slowProof: { phase, prefix: count, timeoutPrefix, requiredCost: 1500 } }));
            const report = await realParentPass(), clock = JSON.parse(fs.readFileSync(config, "utf8"));
            // Fully unavailable roots get bounded visits and a durable cursor.
            // A tick spent on that prefix need not repeat it on the next start.
            expect(report.pass?.position).toBeGreaterThan(0);
            expect(report.errors).toBe(0); expect(report.checked).toBeLessThanOrEqual(count + 32);
            expect(clock.elapsed ?? 0).toBeLessThanOrEqual(40_001);
            expect(Math.max(...(clock.windows ?? [0]))).toBeLessThanOrEqual(5000);
            if (timeoutPrefix > 1 && removed < finiteCount) {
              const first = report.outcomes[0]!.directory;
              if (previousFirst) expect(first > previousFirst).toBeTrue();
              previousFirst = first;
            }
            removed += report.removed;
            const remaining = directories.filter(row => fs.existsSync(row.directory));
            expect(remaining).toHaveLength(count - removed);
            expect(report.bytes).toBe(remaining.reduce((total, row) => total + row.bytes, 0));
            for (const { directory, identity } of directories.slice(0, timeoutPrefix)) {
              const stat = fs.statSync(directory); expect(`${stat.dev}:${stat.ino}`).toBe(identity);
              expect(fs.readFileSync(path.join(directory, "data")).length).toBe(4096);
            }
            console.error(JSON.stringify({ fixture: "mixed-timeout-finite", phase, timeoutPrefix, lowSpace, pass,
              checked: report.checked, removed: report.removed, removedBytes: report.removedBytes,
              deferred: report.deferred, bytes: report.bytes, elapsed: clock.elapsed }));
          }
          expect(removed).toBe(finiteCount);
          if (timeoutPrefix === 8) expect(fs.existsSync(directories[timeoutPrefix]!.directory)).toBeFalse();
          // A new helper with the same ledger recovers when the unavailable
          // proofs return. Timeout roots retained their bytes and inode above.
          fs.writeFileSync(config, JSON.stringify({ pressureInventory: true, now: NOW, freeBytes: lowSpace ? 0 : 1e12 }));
          for (let pass = 0; store.bytes() > 0 && pass < 3; pass++) {
            const report = await realParentPass(); expect(report.removed).toBeGreaterThan(0); expect(report.errors).toBe(0);
          }
          expect(store.bytes()).toBe(0);
          for (const { directory } of directories) expect(fs.existsSync(directory)).toBeFalse();
          expect(JSON.parse(fs.readFileSync(statePath("attempt-temp-report.json"), "utf8")).condition.failing).toBeFalse();
        } finally { store.close(); f.store.close(); restoreEnvironment(originalEnv); }
      }, 120_000);
  }
}
