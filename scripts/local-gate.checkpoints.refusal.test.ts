import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkpointFixtures, serviceTest } from "./local-gate.checkpoints.fixture";
import { descendantTestSlots, testRunnerCap } from "./gate-test-slots";

const fixture = checkpointFixtures();
const firstWave = Math.min(3, descendantTestSlots(process.env), testRunnerCap(process.env.LLV_GATE_TEST_RUNNERS));

serviceTest.each(["shared", "introduced"] as const)("a remaining-budget cutoff compares a %s failure before deciding", kind => {
  const f = fixture();
  f.env.LLV_GATE_TEST_RUNNERS = String(firstWave);
  const files = Array.from({ length: 9 }, (_, index) => `sample-${index}.test.ts`);
  const failedFile = files[0]!;
  const marker = path.join(f.root, "samples.txt");
  const source = (file: string, passes: boolean) => `
import { test, expect } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
appendFileSync(marker, ${JSON.stringify(file + "\n")});
test("fixture contract", async () => {
  while (readFileSync(marker, "utf8").trim().split("\\n").length < ${firstWave}) await Bun.sleep(5);
  expect(${passes}).toBe(true);
});`;
  for (const file of files) writeFileSync(path.join(f.repo, file), source(file, kind === "introduced" || file !== failedFile));
  f.git("add", ...files); f.git("commit", "-m", "Set comparison baseline");
  const base = f.git("rev-parse", "HEAD");
  f.git("update-ref", "refs/remotes/origin/main", base);
  writeFileSync(path.join(f.repo, failedFile), source(failedFile, false));
  f.git("add", failedFile); f.git("commit", "--allow-empty", "-m", "Set comparison candidate");
  const driver = path.join(f.root, "compare-cutoff.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(import.meta.dir, "local-gate-tests.ts"))};
import { publicationDeadlineOnly } from ${JSON.stringify(path.join(import.meta.dir, "../src/lib/pipelines/publication.ts"))};
import { existsSync, readFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
const stops = process.argv.at(-1) === "stop";
Object.defineProperty(performance, "now", { value: () => stops && existsSync(marker)
  && readFileSync(marker, "utf8").trim().split("\\n").length >= ${firstWave} ? 580_000 : 0 });
const lines: string[] = [];
try {
  const result = await touchedTests(${JSON.stringify(f.repo)}, ${JSON.stringify(base)}, ${JSON.stringify(files)},
    { budgets: { fileMs: 300_000, runMs: 900_000 }, log: line => lines.push(line) });
  process.exitCode = result.introduced.length ? 1 : 0;
} catch (error) {
  const ending = comparatorEnding(error);
  lines.push(ending.line); process.exitCode = ending.code;
}
const output = lines.join("\\n");
console.log(output);
console.log("retryable=" + publicationDeadlineOnly(output));
`);
  const run = (mode: "stop" | "continue") => {
    const result = spawnSync(process.execPath, [driver, mode], { cwd: f.repo,
      env: f.env, encoding: "utf8", timeout: 30_000 });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const stopped = run("stop");
  expect(f.samples()[files.at(-1)!], stopped.output).toBeUndefined();
  expect(stopped.output).toContain("touched-tests: baseline selected 1 files");
  if (kind === "introduced") {
    expect(stopped.status, stopped.output).toBe(1);
    expect(stopped.output).toContain(`NEW ${failedFile}: fixture contract`);
    expect(stopped.output).toContain("retryable=false");
    return;
  }
  expect(stopped.status, stopped.output).toBe(75);
  expect(stopped.output).toContain(`PRE-EXISTING ${failedFile}: fixture contract`);
  expect(stopped.output).toContain("remaining run budget cannot fit a full file and its cleanup");
  expect(stopped.output).toContain("retryable=true");
  expect(stopped.output).not.toContain("NEW ");
  const resumed = run("continue");
  expect(resumed.status, resumed.output).toBe(0);
  expect(resumed.output.match(/reused complete green head file/g)).toHaveLength(firstWave - 1);
  expect(resumed.output).toContain(`PRE-EXISTING ${failedFile}: fixture contract`);
  expect(f.samples()[files.at(-1)!]).toBe(1);
}, 60_000);

serviceTest.each([false, true])("a phase cutoff leaves the file incomplete (observed refusal: %s)", refused => {
  const f = fixture();
  const file = "a.test.ts";
  const hung = f.source("a").replace("expect(1).toBe(1);",
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 90_000);");
  writeFileSync(path.join(f.repo, file), refused
    ? hung.replace('test("fixture contract"', 'test("recorded refusal", () => expect(1).toBe(2));\ntest("fixture contract"')
    : hung);
  f.git("add", "."); f.git("commit", "-m", "Hung baseline fixture");
  const base = f.git("rev-parse", "HEAD");
  f.git("update-ref", "refs/remotes/origin/main", base);
  f.git("commit", "--allow-empty", "-m", "Same hung file on head");
  const driver = path.join(f.root, "phase-cutoff.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(import.meta.dir, "local-gate-tests.ts"))};
try {
  const result = await touchedTests(${JSON.stringify(f.repo)}, ${JSON.stringify(base)}, [${JSON.stringify(file)}],
    { budgets: { fileMs: 8000, runMs: 4000 } });
  process.exitCode = result.introduced.length ? 1 : 0;
} catch (error) {
  const ending = comparatorEnding(error);
  console.error(ending.line);
  process.exitCode = ending.code;
}
`);
  const result = spawnSync(process.execPath, [driver], { cwd: f.repo, env: f.env, encoding: "utf8", timeout: 25_000 });
  expect(result.status, result.stdout + result.stderr).toBe(75);
  expect(result.stderr).toContain("head: a.test.ts: runner did not finish (124); phase budget exhausted");
  expect(result.stdout).not.toContain("NEW a.test.ts: recorded refusal");
  expect(result.stdout).not.toContain("touched-tests: baseline selected");
  expect(f.samples()).toEqual({ a: 1 });
}, 60_000);

serviceTest("an observed cleanup refusal stays decisive when the next file exhausts the aggregate", () => {
  const f = fixture();
  f.env.LLV_GATE_TEST_RUNNERS = String(firstWave);
  rmSync(path.join(f.repo, "a.test.ts")); rmSync(path.join(f.repo, "b.test.ts"));
  const files = Array.from({ length: 9 }, (_, index) => `sample-${index}.test.ts`);
  const marker = path.join(f.root, "samples.txt");
  for (const [index, file] of files.entries()) writeFileSync(path.join(f.repo, file), `
import { test, expect } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(file + "\n")});
test("fixture contract", async () => {
  while (process.env.CLEANUP_CONTROL_MODE === "aggregate" && readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length < ${firstWave}) await Bun.sleep(5);
  ${index === 0 ? `const child = Bun.spawn([process.execPath, "-e", 'require("node:child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }).unref(); process.exit(0);'], { stdout: "ignore", stderr: "ignore" });
  await child.exited;` : ""}
  expect(1).toBe(1);
});`);
  f.git("add", "."); f.git("commit", "-m", "Mixed cleanup and aggregate deadline fixture");
  const base = f.git("rev-parse", "origin/main");
  const driver = path.join(f.root, "cleanup-driver.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(import.meta.dir, "local-gate-tests.ts"))};
import { publicationDeadlineOnly } from ${JSON.stringify(path.join(import.meta.dir, "../src/lib/pipelines/publication.ts"))};
import { existsSync, readFileSync } from "node:fs";
const aggregate = process.env.CLEANUP_CONTROL_MODE === "aggregate";
Object.defineProperty(performance, "now", { value: () => aggregate && existsSync(${JSON.stringify(marker)})
  && readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length >= ${firstWave} ? 1000000 : 0 });
const lines: string[] = [];
try {
  const result = await touchedTests(${JSON.stringify(f.repo)}, ${JSON.stringify(base)}, aggregate ? ${JSON.stringify(files)} : [${JSON.stringify(files[0])}],
    { budgets: { fileMs: 300000, runMs: 15000 }, log: line => lines.push(line) });
  process.exitCode = result.introduced.length ? 1 : 0;
} catch (error) {
  const ending = comparatorEnding(error); lines.push(ending.line); process.exitCode = ending.code;
}
console.log(lines.join("\\n"));
// Include an execution timeout as the publisher can observe from a peer phase.
console.log("retryable=" + publicationDeadlineOnly(lines.join("\\n") + "\\nowned runner: deadline expired"));
`);
  for (const mode of ["single", "aggregate"]) {
    rmSync(marker, { force: true });
    const result = spawnSync(process.execPath, [driver], { cwd: f.repo,
      env: { ...f.env, CLEANUP_CONTROL_MODE: mode }, encoding: "utf8", timeout: 30_000 });
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("NEW sample-0.test.ts:");
    expect(output).toContain("owned runner: surviving owned processes:");
    expect(output).toContain("retryable=false");
    expect(output).not.toContain("touched-tests: no verdict:");
    expect(Object.keys(f.samples())).toHaveLength(mode === "aggregate" ? firstWave : 1);
  }
}, 60_000);
