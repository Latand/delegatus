import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkpointFixtures, processTest, serviceTest } from "./local-gate.checkpoints.fixture";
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

// The test machine gives every job a fresh checkout and cache, so nothing the
// comparator writes there survives to the publication's retry. With carry
// output on, each green head file comes out as a record; the next job, in a
// fresh clone of the same commit with only those records, runs just the files
// the stopped job never finished, so retry N starts where retry N-1 stopped.
// No user service manager is needed, as there is none on the test machine.
processTest("a fresh checkout resumes a stopped selection from the carried green head files", () => {
  const f = fixture();
  delete f.env.DBUS_SESSION_BUS_ADDRESS;
  delete f.env.LLV_GATE_CHECKPOINT_CLEANUP;
  const firstWave = Math.min(2, descendantTestSlots(process.env), testRunnerCap(f.env.LLV_GATE_TEST_RUNNERS));
  f.env.LLV_GATE_TEST_RUNNERS = String(firstWave);
  rmSync(path.join(f.repo, "a.test.ts")); rmSync(path.join(f.repo, "b.test.ts"));
  const files = Array.from({ length: 6 }, (_, index) => `slow-${index}.test.ts`);
  const marker = path.join(f.root, "samples.txt");
  for (const file of files) writeFileSync(path.join(f.repo, file), f.source(file).replace('test("fixture contract", () => {',
    `test("fixture contract", async () => { while (require("node:fs").readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length < ${firstWave}) await Bun.sleep(5);`));
  f.git("add", "."); f.git("commit", "-m", "Slow selection fixture");
  const base = f.git("rev-parse", "origin/main");
  const driver = path.join(f.root, "carry-driver.ts");
  // The parent clock passes the phase budget once the first wave has sampled.
  writeFileSync(driver, `import * as comparator from ${JSON.stringify(path.join(import.meta.dir, "local-gate-tests.ts"))};
import { existsSync, readFileSync } from "node:fs";
const mode = process.argv.at(-1);
const expires = mode === "stop";
const log = (line: string) => {
  console.log(line);
  if (mode === "rewrite" && line.startsWith("touched-tests: green head")) {
    require("node:fs").appendFileSync("slow-0.test.ts", "// changed during sampling");
  }
};
Object.defineProperty(performance, "now", { value: () => expires && existsSync(${JSON.stringify(marker)})
  && readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length >= ${firstWave} ? 20_000 : 0 });
try { await comparator.touchedTests(process.cwd(), ${JSON.stringify(base)}, ${JSON.stringify(files)}, { log, budgets: { fileMs: 300_000, runMs: 15_000 } }); }
catch (error) { const ending = comparator.comparatorEnding(error); console.error(ending.line); process.exitCode = ending.code; }
`);
  const job = (mode: string, carry?: string) => {
    // Each job checks out the commit afresh, as the test machine does.
    const checkout = path.join(f.root, `job-${mode}`);
    f.git("clone", "--quiet", "--shared", f.repo, checkout);
    const env = { ...f.env, LLV_GATE_HEAD_CARRY_OUT: "1", ...(carry ? { LLV_GATE_HEAD_CARRY_IN: carry } : {}) };
    return spawnSync(process.execPath, [driver, mode], { cwd: checkout, env, encoding: "utf8", timeout: 30_000 });
  };
  const stopped = job("stop");
  expect(stopped.status, stopped.stdout + stopped.stderr).toBe(75);
  const records = stopped.stdout.split("\n").filter(line => line.startsWith("touched-tests: carry green head file "))
    .map(line => JSON.parse(line.slice("touched-tests: carry green head file ".length)));
  expect(records.map(record => record.run.completed[0]).sort()).toEqual(Object.keys(f.samples()).sort());
  expect(records).toHaveLength(firstWave);
  const carry = path.join(f.root, "carry.json");
  writeFileSync(carry, JSON.stringify(records));
  const resumed = job("continue", carry);
  expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
  expect(resumed.stdout.match(/reused complete green head file .* from an earlier test machine run/g)).toHaveLength(firstWave);
  // Every file ran exactly once across the two jobs.
  expect(f.samples()).toEqual(Object.fromEntries(files.map(file => [file, 1])));
  const rewritten = job("rewrite", carry);
  expect(rewritten.stdout).toContain("reused complete green head file slow-0.test.ts");
  expect(rewritten.status, rewritten.stdout + rewritten.stderr).toBe(1);
  expect(rewritten.stderr).toContain("head inputs changed during sampling");
  // A record for another head is not reused.
  writeFileSync(path.join(f.repo, "slow-0.test.ts"), f.source("slow-0 changed"));
  f.git("commit", "-q", "-am", "Another head");
  const other = job("other", carry);
  expect(other.status, other.stdout + other.stderr).toBe(0);
  expect(other.stdout).not.toContain("from an earlier test machine run");
}, 90_000);
