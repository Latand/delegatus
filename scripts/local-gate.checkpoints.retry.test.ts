import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkpointFixtures, serviceTest } from "./local-gate.checkpoints.fixture";
import { descendantTestSlots, testRunnerCap } from "./gate-test-slots";

const fixture = checkpointFixtures();

serviceTest.each(["phase", "comparison", "remaining"])("an expanded retry retains green files after the %s budget runs short", limit => {
  const f = fixture();
  const firstWave = Math.min(3, descendantTestSlots(process.env), testRunnerCap(f.env.LLV_GATE_TEST_RUNNERS));
  f.env.LLV_GATE_TEST_RUNNERS = String(firstWave);
  rmSync(path.join(f.repo, "a.test.ts")); rmSync(path.join(f.repo, "b.test.ts"));
  const files = Array.from({ length: 12 }, (_, index) => `sample-${String(index).padStart(2, "0")}.test.ts`);
  for (const file of files) writeFileSync(path.join(f.repo, file), f.source(file).replace('test("fixture contract", () => {',
    `test("fixture contract", async () => { while (require("node:fs").readFileSync(${JSON.stringify(path.join(f.root, "samples.txt"))}, "utf8").trim().split("\\n").length < ${firstWave}) await Bun.sleep(5);`));
  f.git("add", "."); f.git("commit", "-m", "Aggregate deadline fixture");
  const base = f.git("rev-parse", "origin/main"), marker = path.join(f.root, "samples.txt");
  const driver = path.join(f.root, "deadline-driver.ts");
  writeFileSync(driver, `import * as comparator from ${JSON.stringify(path.join(import.meta.dir, "local-gate-tests.ts"))};
import { existsSync, readFileSync } from "node:fs";
const mode = process.argv.at(-1);
const expires = mode !== "continue";
const [elapsed, runMs] = mode === "phase" ? [20_000, 15_000] : mode === "comparison"
  ? [41 * 60_000, 45 * 60_000] : mode === "remaining" ? [580_000, 900_000] : [0, 30_000];
// The parent clock advances after the first wave starts. The workers keep
// their real clocks and execution bounds.
Object.defineProperty(performance, "now", { value: () => expires && existsSync(${JSON.stringify(marker)})
  && readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length >= ${firstWave} ? elapsed : 0 });
try { await comparator.touchedTests(${JSON.stringify(f.repo)}, ${JSON.stringify(base)}, ${JSON.stringify(files)},
  { budgets: { fileMs: 300_000, runMs } }); } catch (error) {
  const ending = comparator.comparatorEnding?.(error);
  console.error(ending?.line ?? String(error)); process.exitCode = ending?.code ?? 1;
}
`);
  const run = (mode: string) => spawnSync(process.execPath, [driver, mode],
    { cwd: f.repo, env: f.env, encoding: "utf8", timeout: 30_000 });
  const stopped = run(limit);
  expect(stopped.status, stopped.stdout + stopped.stderr).toBe(75);
  const reason = limit === "remaining" ? "remaining run budget cannot fit a full file and its cleanup" : `test run exceeded its ${limit} budget`;
  expect(stopped.stderr).toContain(`touched-tests: no verdict: head: ${reason}`);
  expect(Object.keys(f.samples())).toHaveLength(firstWave);
  const resumed = run("continue");
  expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
  expect(resumed.stdout.match(/reused complete green head file/g)).toHaveLength(firstWave);
  expect(f.samples()).toEqual(Object.fromEntries(files.map(file => [file, 1])));
}, 60_000);

serviceTest("a hung file retries its own limit and a warm checkpoint is still reusable", () => {
  const f = fixture();
  writeFileSync(path.join(f.repo, "b.test.ts"), f.source("b").replace("expect(1).toBe(1);",
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 90_000);"));
  f.git("add", "."); f.git("commit", "-m", "Hung file fixture");
  const base = f.git("rev-parse", "origin/main");
  const driver = path.join(f.root, "hung-driver.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(import.meta.dir, "local-gate-tests.ts"))};
try {
  const result = await touchedTests(${JSON.stringify(f.repo)}, ${JSON.stringify(base)}, ["a.test.ts", "b.test.ts"],
    { budgets: { fileMs: 5000, runMs: 60_000 } });
  process.exitCode = result.introduced.length ? 1 : 0;
} catch (error) {
  const ending = comparatorEnding(error);
  console.error(ending.line);
  process.exitCode = ending.code;
}
`);
  const run = () => spawnSync(process.execPath, [driver], { cwd: f.repo, env: f.env, encoding: "utf8", timeout: 25_000 });
  for (const attempt of [1, 2]) {
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("warning: b.test.ts remained incomplete");
    expect(result.stdout).not.toContain("NEW b.test.ts");
    expect(f.samples()).toEqual({ a: 1, b: attempt * 2 });
    if (attempt === 2) expect(result.stdout).toContain("reused complete green head file a.test.ts");
  }
}, 60_000);
