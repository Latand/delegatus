import { appendOwnershipFailure, cliAt, compareTests, execFileSync, expect, fixture, gateTemporaryRoot, mkdirSync, observedJUnitFailures, parseReport, path, readFileSync, root, roots, runnerAbortIdentity, source, spawnSync, spyOn, symlinkSync, canRunProcessFixtures, processTest, test, type TestRun, type TestSite, writeFileSync } from "./local-gate-tests.fixture";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { GATE_TASKS_MAX } from "./gate-tasks";
import { BudgetExhausted, comparatorEnding, comparisonDeadlines, comparisonFileWorkers, comparisonPhaseBudgetMs, confirmationBudgetMs, confirmedFileCleanup, confirmFailures } from "./local-gate-tests";
import { effectiveTestRunnerCap } from "./gate-test-slots";

test("comparison phase allowance grows again above 400 files", () => {
  expect([1, 30, 31, 51, 102, 130, 400, 401, 642, 1_000].map(comparisonPhaseBudgetMs))
    .toEqual([15, 15, 16, 21, 33, 40, 40, 41, 101, 135].map(minutes => minutes * 60_000));
});

test("comparison reserves baseline time even when head reaches its deadline", () => {
  const start = 12_345;
  for (const [files, minutes] of [[400, 40], [401, 56], [642, 116], [1_000, 150]] as const) {
    const { headUntil, comparisonDeadline } = comparisonDeadlines(start, files);
    expect(comparisonDeadline - start).toBe(minutes * 60_000);
    expect(comparisonDeadline - headUntil).toBe(files > 400 ? 15 * 60_000 : 0);
  }
});

test("only a large batch may confirm failures beyond the ordinary rerun budget", () => {
  const minutes = (value: number) => value * 60_000;
  expect(confirmationBudgetMs(400, minutes(35))).toBe(minutes(5));
  expect(confirmationBudgetMs(659, minutes(35))).toBe(minutes(35));
  expect(confirmationBudgetMs(659, minutes(2))).toBe(minutes(5));
});

test("only an exhausted comparator budget returns no verdict", () => {
  const message = "head: test run exceeded its 15 minute budget; 8 of 12 files completed";
  expect(comparatorEnding(new BudgetExhausted(message))).toEqual({
    line: `touched-tests: no verdict: ${message}; nothing was judged`, code: 75,
  });
  for (const error of [new Error(message), new Error("baseline setup failed"), "unknown failure"]) {
    expect(comparatorEnding(error)).toEqual({
      line: `touched-tests: ${error instanceof Error ? error.message : error}; gate error (blocking)`, code: 1,
    });
  }
});

test("Cloud file checkpoints require the owned runner's matching cleanup receipt", () => {
  const cloud = { platform: "linux", exitCode: 0, output: "portable cleanup", cloudCleanup: true, token: "run-token" };
  expect(confirmedFileCleanup({ ...cloud, receipt: "run-token" })).toBeTrue();
  expect(confirmedFileCleanup({ ...cloud, receipt: "other-run" })).toBeFalse();
  expect(confirmedFileCleanup({ ...cloud, receipt: undefined })).toBeFalse();
  expect(confirmedFileCleanup({ ...cloud, receipt: "run-token", survivors: "owned child" })).toBeFalse();
  expect(confirmedFileCleanup({ ...cloud, platform: "darwin", receipt: "run-token" })).toBeFalse();
  expect(confirmedFileCleanup({ ...cloud, exitCode: 1, receipt: "run-token" })).toBeFalse();
});


processTest("review evidence names the exact base and head without changing repository refs", async () => {
  const f = fixture(source(false));
  // The fixture's private run environment may acquire Bun cache files.
  mkdirSync(path.join(f.dir, ".git/info"), { recursive: true });
  writeFileSync(path.join(f.dir, ".git/info/exclude"), "env/\n");
  writeFileSync(path.join(f.dir, "example.test.ts"), `${source(false)}\ntest("added passing case", () => {});`);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "reviewed change");
  const head = f.git("rev-parse", "HEAD");
  const refs = f.git("for-each-ref"), worktrees = f.git("worktree", "list", "--porcelain");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", f.base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status).toBe(0);
  expect(cli.stdout).toContain(`touched-tests: base commit ${f.base}`);
  expect(cli.stdout).toContain(`touched-tests: reviewed head commit ${head}`);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: contract > same name & Unicode Ω");
  expect(cli.stdout).toContain("(base: FAIL; head: FAIL; non-blocking note)");
  expect(cli.stdout).toContain("0 new failures, 1 pre-existing failures");
  expect(f.git("rev-parse", "HEAD")).toBe(head);
  expect(f.git("for-each-ref")).toBe(refs);
  expect(f.git("worktree", "list", "--porcelain")).toBe(worktrees);
  expect(f.git("status", "--porcelain")).toBe("");
});

processTest("a new failure blocks by file and full test identity", async () => {
  const f = fixture(source(true)); writeFileSync(path.join(f.dir, "example.test.ts"), source(false));
  const result = await f.run();
  expect(result.introduced).toHaveLength(1); expect(result.preexisting).toHaveLength(0);
  expect(f.logs.join("\n")).toContain("NEW example.test.ts: contract > same name & Unicode Ω");
  expect(f.logs.at(-1)).toContain("1 new failures, 0 pre-existing failures");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", f.base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status).toBe(1); expect(cli.stdout).toContain("NEW example.test.ts");
});

test("complete JUnit assertions match by registration while retaining failure diagnostics", () => {
  const report = (type: string, message: string, line: number) => `<testsuites tests="1" failures="1"><testsuite><testcase classname="suite" name="same test" file="example.test.ts"><failure type="${type}" message="${message}">Error: ${message}\n    at fault (/checkout/example.test.ts:${line}:2)</failure></testcase></testsuite></testsuites>`;
  const failures = (type: string, message: string, line: number) =>
    parseReport(report(type, message, line), "", "example.test.ts", "/checkout").failures;
  const base = failures("Error", "inherited invariant", 8);
  const different = failures("RangeError", "candidate invariant", 12);
  const matching = failures("Error", "inherited invariant", 8);
  const run = (failures: TestSite[]): TestRun => ({ failures, passed: [], elapsedMs: 0, completed: ["example.test.ts"] });
  expect(compareTests(run(base), run(different)).preexisting).toEqual(different);
  expect(different[0]?.provenance).toContain("RangeError");
  expect(different[0]?.provenance).toContain("candidate invariant");
  expect(different[0]?.provenance).toContain("example.test.ts:12:2");
  expect(compareTests(run(base), run(matching)).preexisting).toHaveLength(1);
  expect(observedJUnitFailures(report("Error", "timed assertion", 9), "example.test.ts", "/checkout", "full")[0]?.provenance).toContain("timed assertion");
  expect(observedJUnitFailures(report("Error", "before timeout", 9).replace("</testsuites>", ""), "example.test.ts", "/checkout", "full")).toHaveLength(1);
});

test("hosted Bun JUnit properties are metadata and preserve complete assertion totals", () => {
  const report = '<testsuites tests="1" failures="0"><testsuite name="hosted" tests="1"><properties><property name="bunVersion" value="1.4.0"/><property name="githubActions" value="true"/></properties><testcase classname="suite" name="hosted case" file="example.test.ts" /></testsuite></testsuites>';
  const parsed = parseReport(report, "", "example.test.ts", "/checkout");
  expect(parsed.passed.map(site => site.name)).toEqual(["hosted case"]);
  expect(parsed.failures).toEqual([]);
});

test("runner abort identity retains status and diagnostic values while ignoring passing-case timings", () => {
  expect(runnerAbortIdentity("✓ prior passing test [130ms]\nError: inherited invariant", 2))
    .toBe(runnerAbortIdentity("✓ prior passing test [40ms]\nError: inherited invariant", 2));
  expect(runnerAbortIdentity("Error: inherited invariant", 2)).not.toBe(runnerAbortIdentity("Error: candidate invariant", 2));
  expect(runnerAbortIdentity("Error: inherited invariant", 2)).not.toBe(runnerAbortIdentity("Error: inherited invariant", 3));
  expect(runnerAbortIdentity("Error: expected 10 ms", 2)).not.toBe(runnerAbortIdentity("Error: expected 900 ms", 2));
  const base: TestSite = { file: "example.test.ts", suite: "", name: "<runner error> runner did not finish (2): prior passing test 130 ms; inherited invariant", kind: "error", identity: "inherited invariant" };
  const same: TestSite = { ...base, name: "<runner error> runner did not finish (2): prior passing test 40 ms; inherited invariant" };
  const different: TestSite = { ...base, name: "<runner error> runner did not finish (2): prior passing test 40 ms; candidate invariant", identity: "candidate invariant" };
  const run = (site: TestSite): TestRun => ({ failures: [site], passed: [], elapsedMs: 0, completed: [] });
  expect(compareTests(run(base), run(same)).preexisting).toHaveLength(1);
  expect(compareTests(run(base), run(different)).introduced).toHaveLength(1);
  expect(same.name).toContain("40 ms");
});

test.skipIf(!canRunProcessFixtures || process.platform !== "linux" || process.getuid?.() === 0)(
  "the comparator judges a file that leaves a sealed dependency cache", async () => {
    const f = fixture(source(true));
    const marker = path.join(f.scratch, "sealed-cache");
    writeFileSync(path.join(f.dir, "example.test.ts"), `
import { test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
test("leaves sealed directories", () => {
  const modules = join(process.env.TMPDIR, "node_modules");
  const pkg = join(modules, "fixture");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(${JSON.stringify(marker)}, modules);
  writeFileSync(join(pkg, "index.js"), "export {};");
  chmodSync(pkg, 0o555);
  chmodSync(modules, 0o555);
});
`);
    try {
      const result = await f.run();
      expect(result.introduced).toEqual([]);
      expect(f.logs.join("\n")).toContain("0 failures; complete");
      expect(f.logs.at(-1)).toContain("green head");
    } finally {
      // Let the deliberately broken control retire its own sandbox too.
      if (existsSync(marker)) {
        const modules = readFileSync(marker, "utf8");
        for (const directory of [modules, path.join(modules, "fixture")]) {
          if (existsSync(directory)) chmodSync(directory, 0o700);
        }
        rmSync(modules, { recursive: true, force: true });
      }
    }
  });

processTest("a failure on both first samples is PRE-EXISTING and its first observation cannot be reused", async () => {
  const marker = path.join(gateTemporaryRoot(), `gate-marker-${process.pid}-${Math.random()}`); roots.push(marker);
  const f = fixture(`import { test, expect } from "bun:test"; import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify("run\n")}); test("old red", () => expect(false).toBe(true));`);
  const samples = () => readFileSync(marker, "utf8").trim().split("\n").length;
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", f.base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status).toBe(0);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: old red");
  expect(cli.stdout).not.toContain("FLAKY"); expect(cli.stdout).not.toContain("flaky confirmation");
  expect(cli.stdout).toContain("0 new failures, 1 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  // One process per side: the base sample and the head sample, nothing more.
  expect(samples()).toBe(2);
  f.env.INVOCATION_ID = "another-systemd-scope";
  const again = await f.run(); expect(again.preexisting).toHaveLength(1); expect(again.introduced).toHaveLength(0);
  expect(samples()).toBe(4);
  expect(f.logs.join("\n")).toContain("baseline run");
});
processTest("a green head needs no main-side evidence, including fixed or skipped assertions", async () => {
  const f = fixture(source(false)); writeFileSync(path.join(f.dir, "example.test.ts"), source(true));
  expect((await f.run()).fixed).toHaveLength(0); expect(f.logs.join("\n")).toContain("green head; no baseline");
  writeFileSync(path.join(f.dir, "example.test.ts"), source(false).replace('test("same', 'test.skip("same'));
  const skipped = await f.run(); expect(skipped.fixed).toHaveLength(0); expect(skipped.absent).toHaveLength(0);
});
processTest("a fresh main sample uses the current origin before classifying a regression", async () => {
  const check = (extra = "true") => `import { test, expect } from "bun:test"; import { execFileSync } from "node:child_process"; const origin = execFileSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim(); test("origin contract", () => expect(origin.endsWith("green.git") && ${extra}).toBe(true));`;
  const f = fixture(check());
  f.git("remote", "set-url", "origin", "https://example.invalid/red.git");
  const red = await f.run(); expect(red.preexisting).toHaveLength(1);
  f.git("remote", "set-url", "origin", "https://example.invalid/green.git");
  writeFileSync(path.join(f.dir, "example.test.ts"), check("false"));
  f.logs.length = 0;
  const warm = await f.run();
  expect(warm.introduced.map(site => site.name)).toEqual(["origin contract"]);
  expect(warm.preexisting).toHaveLength(0);
  expect(f.logs.join("\n")).toContain("baseline run");
  const cold = await f.run();
  expect(cold.introduced).toEqual(warm.introduced);
  expect(cold.preexisting).toHaveLength(0);
});
processTest("a new test file is judged alone, even if an existing test with the same name failed", async () => {
  const f = fixture(source(false)); writeFileSync(path.join(f.dir, "new.test.ts"), source(false));
  f.git("remote", "remove", "origin");
  const result = await f.run(["./new.test.ts"]);
  expect(result.introduced).toHaveLength(1); expect(result.introduced[0]!.file).toBe("new.test.ts");
  expect(f.logs.join("\n")).toContain("1 new file(s), judged on head alone");
});
processTest("a broken baseline cannot block a green head", async () => {
  const f = fixture('process.exit(0);'); writeFileSync(path.join(f.dir, "example.test.ts"), source(true));
  expect((await f.run()).introduced).toHaveLength(0);
  expect(f.logs.join("\n")).not.toContain("baseline run");
});
processTest("a head crash is named and blocks without hiding results from other files", async () => {
  const f = fixture(source(true)); writeFileSync(path.join(f.dir, "example.test.ts"), "process.exit(2);");
  writeFileSync(path.join(f.dir, "z.test.ts"), source(false));
  const result = await f.run(["./example.test.ts", "./z.test.ts"]);
  expect(result.introduced).toHaveLength(2);
  expect(result.introduced.some(site => site.name.startsWith("<runner error>"))).toBe(true);
  expect(f.logs.at(-1)).toContain("2 new failures, 0 pre-existing failures");
});
processTest("same-status runner aborts compare their reported causes", async () => {
  const f = fixture('throw new TypeError("module import abort");');
  writeFileSync(path.join(f.dir, "example.test.ts"), 'throw new TypeError("test startup abort");');
  const distinct = await f.run();
  expect(distinct.introduced.some(site => site.name.includes("test startup abort"))).toBe(true);
  expect(distinct.preexisting).toHaveLength(0);

  writeFileSync(path.join(f.dir, "example.test.ts"), 'throw new TypeError("module import abort");');
  const shared = await f.run();
  expect(shared.introduced).toHaveLength(0);
  expect(shared.preexisting.some(site => site.name.includes("module import abort"))).toBe(true);
});
const taskControl = process.platform === "linux" && Bun.which("python3") && Bun.which("systemd-run")
  && spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 5_000 }).status === 0
  && readFileSync("/proc/self/cgroup", "utf8").split("\n").some(line => line.startsWith("0::") && existsSync(path.join("/sys/fs/cgroup", line.slice(3), "pids.max")));
const taskPeakLine = (denied: boolean) => new RegExp(
  `pids\\.peak=(\\d+)(?: \\(sampled lower bound\\))? pids\\.max=${GATE_TASKS_MAX} pids\\.events:max=${denied ? "[1-9]\\d*" : "0"}`,
);
function expectTaskPeak(output: string, denied: boolean) {
  const match = output.match(taskPeakLine(denied));
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeGreaterThan(0);
  expect(Number(match![1])).toBeLessThanOrEqual(GATE_TASKS_MAX);
}
test.skipIf(!canRunProcessFixtures || !taskControl)("per-file summaries retain the owning unit's task peak", async () => {
  const f = fixture(source(true));
  expect((await f.run()).introduced).toHaveLength(0);
  const line = f.logs.find(line => line.startsWith("touched-tests: head file "))!;
  expectTaskPeak(line, false);
});
test.skipIf(!canRunProcessFixtures || !taskControl)("a real bounded task-limit refusal keeps its name and unit through the comparator", async () => {
  const f = fixture(source(true));
  writeFileSync(path.join(f.dir, "storm.test.ts"), `import { test } from "bun:test";
    import { spawnSync } from "node:child_process";
    test("bounded task control", () => { spawnSync("python3", [${JSON.stringify(path.join(root, "scripts/fixtures/gateForkStorm.py"))}, "--exit-on-denial"]); });`);
  const result = await f.run(["./storm.test.ts"]);
  expect(result.introduced).toHaveLength(1);
  expect(result.introduced[0]!.name).toMatch(/GATE_TASK_LIMIT_REACHED: task limit reached in delegatus-gate-[a-f0-9-]+\.service/);
  expectTaskPeak(f.logs.join("\n"), true);
  expect(f.logs.join("\n")).toMatch(new RegExp(`GATE_TASK_LIMIT_REACHED: task limit reached in delegatus-gate-[a-f0-9-]+\\.service \\(pids\\.max=${GATE_TASKS_MAX}, pids\\.events:max=[1-9]\\d*\\)`));
  expect(f.logs.join("\n")).not.toContain("runner did not finish (70)");
}, 30_000);
processTest("per-file processes isolate globals and distinct state/HOME/TMPDIR before imports", async () => {
  const f = fixture('import { test } from "bun:test"; globalThis.sharedFixture = 1; test("first", () => {});');
  const second = `import { expect, test } from "bun:test"; import { stateDir } from ${JSON.stringify(path.join(root, "src/lib/configDir.ts"))}; test("isolated", () => { expect(globalThis.sharedFixture).toBeUndefined(); for (const key of ["LLV_STATE_DIR", "HOME", "TMPDIR"]) expect(process.env[key]).toStartWith(${JSON.stringify(path.join(gateTemporaryRoot(), "delegatus-test-comparison-"))}); expect(stateDir()).toBe(process.env.LLV_STATE_DIR); });`;
  writeFileSync(path.join(f.dir, "second.test.ts"), second);
  const result = await f.run(["./example.test.ts", "./second.test.ts"]);
  expect(result.introduced).toHaveLength(0);
});

processTest("gate samples allow tests beyond five seconds and retain explicit timeouts", async () => {
  const f = fixture(`import { test } from "bun:test";
    test("default exceeds five seconds", async () => { await Bun.sleep(6_000); });
    test("explicit deadline still refuses", async () => { await new Promise(() => {}); }, 50);
  `);
  const result = await f.run();
  expect(result.introduced).toHaveLength(0);
  expect(result.preexisting.map(site => site.name)).toEqual(["explicit deadline still refuses"]);
  expect(f.logs.join("\n")).toContain("0 new failures, 1 pre-existing failures");
});

processTest.each([150_000, 150_001])("head file growth hint uses half the file budget: %i ms", async elapsedMs => {
  const f = fixture(source(true));
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const spawn = Bun.spawn;
  const launch = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
    const child = spawn(...args);
    // Advance the parent's clock only after its real test runner settles.
    void child.exited.then(() => { now = elapsedMs; });
    return child;
  }) as typeof Bun.spawn);
  try {
    expect((await f.run()).introduced).toHaveLength(0);
    const line = f.logs.find(line => line.startsWith("touched-tests: head file "))!;
    expect(line).toContain(`${elapsedMs}ms wall; 0 failures; complete`);
    expect(line.includes("over half the 300 s file budget; split it")).toBe(elapsedMs > 150_000);
  } finally { launch.mockRestore(); clock.mockRestore(); }
});

test("comparison keys keep structured suite ancestry", async () => {
  const site: TestSite = { file: "f.test.ts", name: "same", suite: "outer > inner", suitePath: ["outer", "inner"], kind: "test" };
  const base = { failures: [site], passed: [], elapsedMs: 0, completed: [site.file] };
  const result = compareTests(base, { ...base, failures: [site, { ...site, suite: "outer > other", suitePath: ["outer", "other"] }] });
  expect(result.preexisting).toHaveLength(1); expect(result.introduced).toHaveLength(1);
});
test("between-tests diagnostics retain text after a divider inside the thrown message", () => {
  const xml = `<testsuites tests="1" failures="0"><testsuite><testcase classname="suite" name="anchor" file="example.test.ts"/></testsuite></testsuites>`;
  const report = (tail: string) => parseReport(xml, `# Unhandled error between tests\n${"-".repeat(39)}\nTypeError: shared first line\n${"-".repeat(39)}\n${tail}\n    at fault (example.test.ts:4:3)\n${"-".repeat(39)}\n1 error\n`, "example.test.ts", "/checkout");
  const base = report("base detail").failures[0]!;
  const head = report("candidate detail").failures[0]!;
  expect(head.name).toContain("TypeError: shared first line");
  expect(head.provenance).toContain("candidate detail");
  expect(compareTests({ failures: [base], passed: [], completed: [base.file], elapsedMs: 0 },
    { failures: [head], passed: [], completed: [head.file], elapsedMs: 0 }).introduced).toEqual([head]);
  const same = report("base detail").failures[0]!;
  expect(compareTests({ failures: [base], passed: [], completed: [base.file], elapsedMs: 0 },
    { failures: [same], passed: [], completed: [same.file], elapsedMs: 0 }).preexisting).toEqual([same]);
});
test("confirmation rounds retain selector-specific candidate diagnostics and paired base evidence", async () => {
  const assertion: TestSite = { file: "f.test.ts", suite: "", name: "alpha", kind: "test", occurrence: 0 };
  const diagnostic: TestSite = { file: assertion.file, suite: "", name: "<hook error> fixture teardown failed", kind: "error",
    selection: "[alpha,beta]", provenance: "Error: fixture teardown failed\nat teardown (<checkout>/fixture.ts:4:1)" };
  const base: TestRun = { failures: [], passed: [assertion], completed: [assertion.file], elapsedMs: 0 };
  const head: TestRun = { failures: [assertion], passed: [], completed: [assertion.file], elapsedMs: 0 };
  const sample = (side: "base" | "head", round: number, shared: boolean): TestRun => ({
    failures: [...(side === "head" ? [assertion] : []), ...(round === 0 && (side === "head" || shared) ? [diagnostic] : [])],
    passed: side === "base" ? [assertion] : [], completed: [assertion.file], elapsedMs: 0,
  });
  let candidateHeadRound = 0, candidateBaseRound = 0;
  const candidateOnly = await confirmFailures(base, head, async side => sample(side,
    side === "head" ? candidateHeadRound++ : candidateBaseRound++, false));
  expect(candidateOnly.introduced).toContainEqual(diagnostic);

  let sharedHeadRound = 0, sharedBaseRound = 0;
  const shared = await confirmFailures(base, head, async side => {
    return sample(side, side === "head" ? sharedHeadRound++ : sharedBaseRound++, true);
  });
  expect(shared.introduced).not.toContainEqual(diagnostic);
  expect(shared.preexisting).toContainEqual(diagnostic);
  expect(shared.baseDiagnostics).toContainEqual(diagnostic);
});
test("scope and service guards report an identical surviving tree once across the baseline", async () => {
  const file = "fixture.test.ts";
  const failures: TestSite[] = [{ file, suite: "", kind: "error",
    name: "<hook error> owned test scope children survived teardown: 22 (22:2), 21 (21:1)" }];
  appendOwnershipFailure(failures, file, "owned runner: surviving owned processes: 21 (21:1), 22 (22:2)");
  const base: TestRun = { failures: [{ file, suite: "", kind: "error",
    name: "<ownership error> owned runner: surviving owned processes: 31 (31:3), 32 (32:4)" }], passed: [], completed: [file], elapsedMs: 0 };
  const result = compareTests(base, { ...base, failures });
  expect(result.introduced).toEqual([]);
  expect(result.preexisting).toHaveLength(1);
  expect(result.preexisting[0]!.name).toContain("21 (21:1), 22 (22:2)");
  const selected: TestSite[] = [];
  appendOwnershipFailure(selected, file, "owned runner: surviving owned processes: 41 (41:1)", "[selected case]");
  expect(selected[0]!.selection).toBe("[selected case]");
});
test.each([
  ["owned test children survived teardown: 21, 22; guardian=0", "owned test children survived teardown: 31, 32; guardian=0", true],
  ["owned test children survived teardown: ; guardian=1", "owned test children survived teardown: 31; guardian=1", false],
  ["owned test scope children survived teardown: 21 (21:1), 22 (null)", "owned test scope children survived teardown: 31 (31:3), 32 (32:4)", true],
  ["owned test scope children survived teardown: 31 (31:1)", "owned test scope children survived teardown: ", false],
] as const)("teardown comparison preserves survivor counts: %s", (oldMessage, newMessage, sameCount) => {
  const site = (message: string): TestSite => ({ file: "fixture.test.ts", suite: "", kind: "error", name: `<hook error> ${message}` });
  const base: TestRun = { failures: [site(oldMessage)], passed: [], completed: ["fixture.test.ts"], elapsedMs: 0 };
  const head = { ...base, failures: [site(newMessage)] };
  const compared = compareTests(base, head);
  expect(compared.introduced).toEqual(sameCount ? [] : head.failures);
  expect(compared.preexisting).toEqual(sameCount ? head.failures : []);
  expect(head.failures[0]!.name).toBe(`<hook error> ${newMessage}`);
  const changed = site("owned test child survived the final identity check");
  expect(compareTests(base, { ...head, failures: [changed] })).toEqual({ introduced: [changed], preexisting: [], fixed: base.failures, absent: [] });
});
test("runner survivor normalization preserves added members while ignoring PID churn", () => {
  const site = (name: string): TestSite => ({ file: "fixture.test.ts", suite: "", kind: "error", name });
  const base: TestRun = { failures: [site("<ownership error> owned runner: surviving owned processes: 12 (12:1), 13 (13:2)")], passed: [], completed: ["fixture.test.ts"], elapsedMs: 0 };
  const same = { ...base, failures: [site("<ownership error> owned runner: surviving owned processes: 92 (92:7), 93 (93:8)")] };
  expect(compareTests(base, same).introduced).toEqual([]);
  const extra = { ...base, failures: [site("<ownership error> owned runner: surviving owned processes: 92 (92:7), 93 (93:8), 94 (94:9)")] };
  expect(compareTests(base, extra).introduced).toEqual(extra.failures);
});
test("teardown comparison retains the guardian outcome", () => {
  const site = (guardian: number): TestSite => ({ file: "fixture.test.ts", suite: "", kind: "error",
    name: `<hook error> owned test children survived teardown: 21; guardian=${guardian}` });
  const base: TestRun = { failures: [site(0)], passed: [], completed: ["fixture.test.ts"], elapsedMs: 0 };
  const head = { ...base, failures: [site(1)] };
  expect(compareTests(base, head)).toEqual({ introduced: head.failures, preexisting: [], fixed: base.failures, absent: [] });
});
test("runner abort matching requires the normalized cause as well as its exit status", () => {
  const baseSite: TestSite = { file: "fixture.test.ts", suite: "", kind: "error",
    name: "<runner error> runner did not finish (2): module import failed: missing dependency" };
  const candidateSite: TestSite = { ...baseSite,
    name: "<runner error> runner did not finish (2): test body failed: assertion setup crashed" };
  const run = (site: TestSite): TestRun => ({ failures: [site], passed: [], completed: [], elapsedMs: 0 });
  expect(compareTests(run(baseSite), run(candidateSite)).introduced).toEqual([candidateSite]);
  expect(compareTests(run(baseSite), run({ ...baseSite })).introduced).toEqual([baseSite]);
});
test("a paired deadline retains an extra candidate diagnostic occurrence as a refusal", async () => {
  const assertion: TestSite = { file: "f.test.ts", suite: "", name: "alpha", kind: "test", occurrence: 0 };
  const error: TestSite = { file: assertion.file, suite: "", name: "<hook error> fixture close failed", kind: "error",
    selection: "full", provenance: "Error: fixture close failed\nat close (<checkout>/fixture.ts:8:1)" };
  const base: TestRun = { failures: [error], passed: [assertion], completed: [assertion.file], elapsedMs: 0 };
  const head: TestRun = { failures: [assertion, error, error], passed: [], completed: [assertion.file], elapsedMs: 0 };
  await expect(confirmFailures(base, head, async side => {
    if (side === "base") return { ...base, failures: [error], passed: [assertion] };
    const deadline = new BudgetExhausted("confirmation budget exhausted");
    deadline.partial = { ...head, failures: [assertion, error, error], passed: [], completed: [] };
    throw deadline;
  })).rejects.toThrow(/NEW f\.test\.ts: <hook error> fixture close failed/);
});
test("distinct scope identities and unrelated hook failures remain blocking", async () => {
  const file = "fixture.test.ts";
  const failures: TestSite[] = [{ file, suite: "", kind: "error",
    name: "<hook error> owned test scope children survived teardown: 21 (21:9)" },
  { file, suite: "", kind: "error", name: "<hook error> fixture failed to close" }];
  appendOwnershipFailure(failures, file, "owned runner: surviving owned processes: 21 (21:1)");
  expect(failures).toHaveLength(3);
  const empty: TestRun = { failures: [], passed: [], completed: [file], elapsedMs: 0 };
  expect(compareTests(empty, { ...empty, failures }).introduced).toHaveLength(3);
});
processTest("swapped outcomes for duplicate names remain a blocking regression", () => {
  const f = fixture(source(true));
  const duplicateSource = (firstFails: boolean, secondFails: boolean) => `import { test, expect } from "bun:test";
test("same name", () => expect(${!firstFails}).toBe(true));
test("same name", () => expect(${!secondFails}).toBe(true));`;
  writeFileSync(path.join(f.dir, "example.test.ts"), duplicateSource(true, false));
  f.git("add", "example.test.ts"); f.git("commit", "-m", "duplicate outcome baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), duplicateSource(false, true));
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: same name");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: same name");
});
processTest("an unchanged parameterized table uses its row ordinal to catch a changed failing row", () => {
  const f = fixture(`import { test, expect } from "bun:test";
import cases from "./cases";
test.each(cases)("endpoint ready", ({ online }) => expect(online).toBe(true));`);
  mkdirSync(path.join(f.dir, "cases"));
  writeFileSync(path.join(f.dir, "cases/index.ts"), `export default [{ online: false }, { online: true }];`);
  f.git("add", "cases/index.ts"); f.git("commit", "-m", "base fixture");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "cases/index.ts"), `export default [{ online: true }, { online: false }];`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: endpoint ready");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: endpoint ready");
});
processTest.each(["inline callback", "nested local rows", "path alias rows"] as const)("reordered %s refuse a row-level allowance", variant => {
  const alias = variant === "path alias rows";
  const nested = variant === "nested local rows";
  const sourceFor = (rows: string[]) => `import { test, expect, describe } from "bun:test";
${alias ? 'import cases from "@/cases";' : ""}
describe("outer", () => {
  ${nested ? `const cases = ${JSON.stringify(rows)};` : ""}
  test.each(${alias ? "cases" : nested ? "cases" : JSON.stringify(rows)})("endpoint ready", row => {
    if (row === ${JSON.stringify(rows[0])}) throw new Error("row unavailable");
    expect(row).toBe("healthy");
  });
});`;
  const f = fixture(sourceFor(["broken", "healthy"]));
  if (alias) {
    mkdirSync(path.join(f.dir, "cases"));
    writeFileSync(path.join(f.dir, "cases/index.ts"), 'export default ["broken", "healthy"];');
    writeFileSync(path.join(f.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["*" ] } } }));
    f.git("add", "cases/index.ts", "tsconfig.json"); f.git("commit", "-m", "add aliased row fixture");
  }
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), sourceFor(["healthy", "broken"]));
  if (alias) writeFileSync(path.join(f.dir, "cases/index.ts"), 'export default ["healthy", "broken"];');
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: outer > endpoint ready");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: outer > endpoint ready");
});
processTest("an unchanged nested row registration still matches after a harmless edit", () => {
  const f = fixture(`import { test, expect, describe } from "bun:test";
describe("outer", () => {
  const rows = ["broken", "healthy"];
  test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("offline"); expect(row).toBe("healthy"); });
});`);
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect, describe } from "bun:test";
import { harmless } from "./unrelated";
describe("outer", () => {
  const rows = ["broken", "healthy"];
  test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("offline"); expect(row).toBe("healthy"); });
  test("unrelated", () => expect(harmless).toBe(true));
});`);
  writeFileSync(path.join(f.dir, "unrelated.ts"), "export const harmless = true;");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(0);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: outer > endpoint ready");
  expect(cli.stdout).not.toContain("NEW example.test.ts: outer > endpoint ready");
});
processTest("a changed parameterized callback cannot inherit the old row failure", () => {
  const f = fixture(`import { test, expect } from "bun:test";
const rows = ["broken", "healthy"];
test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("offline"); expect(row).toBe("healthy"); });`);
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
const rows = ["broken", "healthy"];
test.each(rows)("endpoint ready", row => { if (row === "broken") throw new Error("changed callback"); expect(row).toBe("healthy"); });`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: endpoint ready");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: endpoint ready");
});
processTest("a new unrelated relative import does not alter duplicate registration matching", () => {
  const f = fixture(`import { test, expect } from "bun:test";
test("shared", () => expect(false).toBe(true));
test("shared", () => expect(true).toBe(true));`);
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "extra.ts"), "export const value = true;");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
import { value } from "./extra";
test("shared", () => expect(false).toBe(true));
test("shared", () => expect(true).toBe(true));
test("new passing case", () => expect(value).toBe(true));`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(0);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: shared");
  expect(cli.stdout).not.toContain("NEW example.test.ts: shared");
});
processTest("duplicate registrations keep their match across comments and an unrelated passing test", () => {
  const f = fixture(`import { test, expect } from "bun:test";
import cases from "./cases";
test.each(cases)("endpoint ready", ({ online }) => expect(online).toBe(true));`);
  mkdirSync(path.join(f.dir, "cases"));
  writeFileSync(path.join(f.dir, "cases/index.ts"), `export default [{ online: false }, { online: true }];`);
  f.git("add", "cases/index.ts"); f.git("commit", "-m", "base fixture");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
import cases from "./cases";
/* a harmless note
   about the test */
test.each(cases)("endpoint ready", ({ online }) => expect(online).toBe(true));
test("unrelated passing test", () => expect(true).toBe(true));`);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(0);
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: endpoint ready");
  expect(cli.stdout).not.toContain("NEW example.test.ts: endpoint ready");
});
processTest("comment-shaped template contents stay in the row mapping when reordered", () => {
  const sourceFor = (rows: string[]) => `import { test, expect } from "bun:test";
const cases = \`${rows.join("\\n")}\`.split("\\n");
test.each(cases)("template row", row => expect(row).toBe("// secondary"));`;
  const f = fixture(sourceFor(["// primary", "// secondary"]));
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), sourceFor(["// secondary", "// primary"]));
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status, cli.stdout + cli.stderr).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: template row");
  expect(cli.stdout).not.toContain("PRE-EXISTING example.test.ts: template row");
});

const rowRegistration = (binding: string, callback = "row => expect(row).toBe('healthy')") =>
  `import { test, expect } from "bun:test";
${binding}
test.each(rows)("endpoint ready", ${callback});`;

function rowComparison(f: ReturnType<typeof fixture>, base: string, added: number, existing: number) {
  const result = cliAt(f, base);
  expect(result.status, result.stdout + result.stderr).toBe(added ? 1 : 0);
  expect(result.stdout).toContain(`${added} new failures, ${existing} pre-existing failures`);
  expect(result.stdout.match(/^NEW example\.test\.ts: endpoint ready/gm) ?? []).toHaveLength(added);
  expect(result.stdout.match(/^PRE-EXISTING example\.test\.ts: endpoint ready/gm) ?? []).toHaveLength(existing);
  expect(result.stdout).not.toContain("paired whole-file confirmation");
}

processTest("registration evidence: all-failing table needs stable inputs", () => {
  const f = fixture(rowRegistration('const rows = ["broken", "offline"];'));
  rowComparison(f, f.base, 0, 2);
  writeFileSync(path.join(f.dir, "example.test.ts"), rowRegistration('const rows = ["replaced", "offline"];'));
  rowComparison(f, f.base, 2, 0);
});

processTest("registration evidence: retargeted named row import", () => {
  const f = fixture(rowRegistration('import { oldRows as rows } from "./rows";'));
  writeFileSync(path.join(f.dir, "rows.ts"), 'export const oldRows = ["broken", "healthy"], nextRows = ["replaced", "healthy"];');
  f.git("add", "rows.ts"); f.git("commit", "-m", "Add named row tables");
  const base = f.git("rev-parse", "HEAD");
  rowComparison(f, base, 0, 1);
  writeFileSync(path.join(f.dir, "example.test.ts"), rowRegistration('import { nextRows as rows } from "./rows";'));
  rowComparison(f, base, 1, 0);
});

processTest("registration evidence: transitive TypeScript alias", () => {
  const f = fixture(rowRegistration('import { rows } from "./barrel";'));
  writeFileSync(path.join(f.dir, "barrel.ts"), 'export { cases as rows } from "@/cases";');
  writeFileSync(path.join(f.dir, "cases.ts"), 'export const cases = ["broken", "healthy"];');
  writeFileSync(path.join(f.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }));
  f.git("add", "barrel.ts", "cases.ts", "tsconfig.json"); f.git("commit", "-m", "Add aliased row export");
  const base = f.git("rev-parse", "HEAD");
  rowComparison(f, base, 0, 1);
  writeFileSync(path.join(f.dir, "cases.ts"), 'export const cases = ["replaced", "healthy"];');
  rowComparison(f, base, 1, 0);
});

processTest("registration evidence: destructured local row binding", () => {
  const f = fixture(rowRegistration('const input = { rows: ["broken", "healthy"] }; const { rows } = input;'));
  rowComparison(f, f.base, 0, 1);
  writeFileSync(path.join(f.dir, "example.test.ts"), rowRegistration('const input = { rows: ["replaced", "healthy"] }; const { rows } = input;'));
  rowComparison(f, f.base, 1, 0);
});

processTest("registration evidence: standalone and trailing comments", () => {
  const source = rowRegistration('const rows = ["broken", "healthy"];');
  const f = fixture(source);
  for (const edited of [source.replace("test.each", "// fixture note\ntest.each"), `${source} // fixture note`]) {
    writeFileSync(path.join(f.dir, "example.test.ts"), edited);
    rowComparison(f, f.base, 0, 1);
  }
});

processTest("registration evidence: callback parameter shadows an unrelated import", () => {
  for (const [parameter, imported] of [["value", "value"], ["row", "value"]] as const) {
    const source = rowRegistration(`import { ${imported} } from "./unrelated";\nconst rows = ["broken", "healthy"];`,
      `${parameter} => expect(${parameter}).toBe('healthy')`);
    const f = fixture(source);
    const unrelated = path.join(f.dir, "unrelated.ts");
    writeFileSync(unrelated, "export const value = 1;");
    f.git("add", "unrelated.ts"); f.git("commit", "-m", "Add unrelated import");
    const base = f.git("rev-parse", "HEAD");
    writeFileSync(unrelated, "export const value = 2;");
    rowComparison(f, base, 0, 1);
  }
});

processTest("registration evidence: selected row export excludes unused exports", () => {
  const f = fixture(rowRegistration('import { rows } from "./rows";'));
  const rows = path.join(f.dir, "rows.ts");
  writeFileSync(rows, 'const first = "broken"; export const rows = [first, "healthy"], unused = 1;');
  f.git("add", "rows.ts"); f.git("commit", "-m", "Add used and unused exports");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(rows, 'const first = "broken"; export const rows = [first, "healthy"], unused = 2;');
  rowComparison(f, base, 0, 1);
  writeFileSync(rows, 'const first = "replaced"; export const rows = [first, "healthy"], unused = 2;');
  rowComparison(f, base, 1, 0);
});

test("report errors are retained; incomplete reports and unidentifiable errors are refused", async () => {
  const xml = '<testsuites tests="1" failures="0"><testsuite><testcase file="f.test.ts" name="Ω &amp; &quot;quoted&quot;&#10;next" classname="outer &gt; inner" /></testsuite></testsuites>';
  const output = '# Unhandled error between tests\n----------------\nerror: failure in /checkout/file.ts\n----------------\n 1 error\n';
  const parsed = parseReport(xml, output, "f.test.ts", "/checkout");
  expect(parsed.passed[0]!.name).toBe('Ω & "quoted"\nnext'); expect(parsed.passed[0]!.suite).toBe("outer > inner");
  expect(parsed.failures[0]!.name).toContain("<checkout>/file.ts");
  expect(parsed.failures[0]!.selection).toBe("full");
  const filtered = parseReport(xml, `${output.trimEnd()}\n    at origin (/checkout/file.ts:9:3)\n----------------\n 1 error\n`, "f.test.ts", "/checkout", true);
  expect(filtered.failures[0]!.selection).toBe("filtered");
  const hook = parseReport('<testsuites tests="1" failures="1"><testsuite><testcase file="f.test.ts" name="(unnamed)" classname="outer"><error type="RangeError" message="same hook"/></testcase></testsuite></testsuites>',
    "", "f.test.ts", "/checkout");
  expect(hook.failures[0]!.name).toContain("RangeError: same hook");
  expect(() => parseReport(xml.slice(0, -12), "", "f.test.ts", "/checkout")).toThrow();
  expect(() => parseReport(xml.replace('tests="1"', 'tests="2"'), "", "f.test.ts", "/checkout")).toThrow();
  expect(() => parseReport(xml, " 1 error\n", "f.test.ts", "/checkout")).toThrow();
});

function betweenTestsReport(root: string, diagnostics: string[], diff?: (file: string) => string): TestRun {
  const checkout = mkdtempSync(path.join(gateTemporaryRoot(), "diagnostic-"));
  roots.push(checkout);
  for (const name of ["read.ts", "write.ts"]) writeFileSync(path.join(checkout, name), "throw failure\n".repeat(21));
  writeFileSync(path.join(checkout, "caller.ts"), "\n".repeat(20) + "throw failure\n");
  const file = "example.test.ts";
  const xml = '<testsuites tests="1" failures="0"><testcase file="example.test.ts" name="passing" /></testsuites>';
  const output = diagnostics.map(body => `# Unhandled error between tests\n----------------\n${body}\n----------------\n`).join("")
    + ` ${diagnostics.length} errors\n`;
  return { ...parseReport(xml, output.replaceAll(root, checkout), file, checkout, false, diff), completed: [file], elapsedMs: 0 };
}

const insertions = (file: string) => file === "caller.ts" ? "@@ -6,0 +7,3 @@" : "@@ -11,0 +12,9 @@";
const originalDiagnostic = "12 | throw failure\n      ^\nerror: ledger unreadable\n      at <anonymous> (/base/read.ts:12:56)\n      at /base/caller.ts:7:2";
const movedDiagnostic = "21 | throw failure\n      ^\nerror: ledger unreadable\n      at <anonymous> (/head/read.ts:21:56)\n      at /head/caller.ts:10:2";

processTest.each(["insertion", "branch", "message"] as const)("between-tests CLI classifies a source insertion, separate branch or multiline message (%s)", change => {
  const program = `import { basename } from "node:path";
import { describe, test } from "bun:test";
test("anchor", () => {});
const base = basename(process.cwd()) === "baseline";
const branch = base ? 1 : ${change === "branch" ? 2 : 1};
const detail = base ? 12 : ${change === "message" ? 21 : 12};
function read(n, offset) {
  if (n === 1) {
    throw new Error("invalid record\\n  at offset 0:" + offset + ":56");
  }
  if (n === 2) {
    throw new Error("invalid record\\n  at offset 0:" + offset + ":56");
  }
}
describe("load", () => read(branch, detail));`;
  const f = fixture(program);
  if (change === "insertion") writeFileSync(path.join(f.dir, "example.test.ts"), "// inserted above read\n" + program);
  const result = cliAt(f, f.base);
  const moved = change === "insertion";
  expect(result.stdout, result.stderr).toContain(`${moved ? "PRE-EXISTING" : "NEW"} example.test.ts: <between-tests error> error: invalid record`);
  expect(result.status).toBe(moved ? 0 : 1);
});

processTest.each(["replacement", "insertion", "message"] as const)("between-tests CLI resolves a throw and caller at the same line in different files (%s)", change => {
  const f = fixture(`import { describe, test } from "bun:test";
import { read } from "./read";
test("anchor", () => {});

function getData() { read(); }
describe("load", () => getData());`);
  const reader = path.join(f.dir, "read.ts");
  const detail = change === "message"
    ? ' + "\\n      at read (" + import.meta.path + ":" + (process.cwd().endsWith("baseline") ? 4 : 5) + ":22)"'
    : "";
  const source = `export function read() {
  const old = "failure"${detail};
  const alt = "failure";
  throw new Error(old);
}`;
  const shifted = "// inserted\n" + source;
  writeFileSync(reader, change === "replacement" ? shifted : source);
  f.git("add", "read.ts");
  f.git("commit", "-m", "Add reader");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(reader, change === "replacement" ? shifted.replace("Error(old)", "Error(alt)") : shifted);
  const result = cliAt(f, base);
  const moved = change === "insertion";
  expect(result.stdout, result.stderr).toContain(`${moved ? "PRE-EXISTING" : "NEW"} example.test.ts: <between-tests error> error: failure`);
  expect(result.status).toBe(moved ? 0 : 1);
});

processTest.each(["insertion", "message"] as const)("between-tests CLI maps recursive frames at one shifted location (%s)", change => {
  const f = fixture(`import { describe, test } from "bun:test";
import { read } from "./read";
test("anchor", () => {});
describe("load", () => { read(2); });`);
  const reader = path.join(f.dir, "read.ts");
  const detail = change === "message"
    ? ' + "\\n      at read (" + import.meta.path + ":" + (process.cwd().endsWith("baseline") ? 2 : 3) + ":57)"'
    : "";
  const source = `export function read(n) {
  if (n) return 1 + read(n-1); throw new Error("failure"${detail});
}`;
  writeFileSync(reader, source);
  f.git("add", "read.ts");
  f.git("commit", "-m", "Add recursive reader");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(reader, "// inserted\n" + source);
  const result = cliAt(f, base);
  const moved = change === "insertion";
  expect(result.stdout, result.stderr).toContain(`${moved ? "PRE-EXISTING" : "NEW"} example.test.ts: <between-tests error> error: failure`);
  expect(result.status).toBe(moved ? 0 : 1);
});

processTest.each(["replacement", "insertion"] as const)("between-tests CLI blocks a duplicated source excerpt (%s)", change => {
  const shared = `export function load() {
  // Both files print the same excerpt.
  const old = "failure";
  const alt = "failure";
  // Resolve the message at the throw site.
  throw new Error(next() || alt);
}`;
  const caller = `import { describe, test } from "bun:test";
import { load as next } from "./load";
${shared}
test("anchor", () => {});
describe("load", () => load());`;
  const f = fixture(caller);
  const reader = path.join(f.dir, "load.ts");
  const source = `function next() { return ""; }

${shared}`;
  const shifted = "// inserted\n" + source;
  writeFileSync(reader, change === "replacement" ? shifted.replace("next() || alt", "next() || old") : source);
  f.git("add", "load.ts");
  f.git("commit", "-m", "Add loader");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), "// inserted\n" + caller);
  writeFileSync(reader, shifted);
  const result = cliAt(f, base);
  // Even a pure insertion must block when the excerpt cannot identify the throw.
  expect(result.stdout, result.stderr).toContain("NEW example.test.ts: <between-tests error> error: failure");
  expect(result.status).toBe(1);
});

test("between-tests line movement preserves the match and the reported locations", () => {
  const base = betweenTestsReport("/base", [originalDiagnostic]);
  const head = betweenTestsReport("/head", [movedDiagnostic], insertions);
  expect(compareTests(base, head)).toEqual({ introduced: [], preexisting: head.failures, fixed: [], absent: [] });
  expect(base.failures[0]!.provenance).toContain("read.ts:12:56");
  expect(head.failures[0]!.provenance).toContain("read.ts:21:56");
});

test("between-tests comparison uses excerpt context when the caller shares the throw line's text", () => {
  const base = betweenTestsReport("/base", [originalDiagnostic]);
  const head = betweenTestsReport("/head", ["20 | throw failure\n" + movedDiagnostic.replace("caller.ts:10", "caller.ts:21")],
    file => file === "caller.ts" ? "@@ -6,0 +7,14 @@" : insertions(file));
  expect(compareTests(base, head).preexisting).toEqual(head.failures);
});

test("between-tests comparison keeps frame-shaped message text above the throw", async () => {
  const base = betweenTestsReport("/base", [originalDiagnostic.replace("unreadable",
    "unreadable\n      at read (/base/read.ts:12:56)")]);
  const head = betweenTestsReport("/head", [movedDiagnostic.replace("unreadable",
    "unreadable\n      at read (/head/read.ts:21:56)")], insertions);
  expect((await confirmFailures(base, head)).introduced).toEqual(head.failures);
});

test("between-tests comparison requires evidence for each moved frame", () => {
  const base = betweenTestsReport("/base", [originalDiagnostic]);
  for (const head of [
    betweenTestsReport("/head", [movedDiagnostic]),
    betweenTestsReport("/head", [movedDiagnostic.slice(movedDiagnostic.indexOf("error:"))], insertions),
    betweenTestsReport("/head", [movedDiagnostic.replace("throw failure", "throw other")], insertions),
    betweenTestsReport("/head", [movedDiagnostic], file => file === "caller.ts" ? "" : insertions(file)),
    betweenTestsReport("/head", [originalDiagnostic.replaceAll("/base/", "/head/")], insertions),
  ]) expect(compareTests(base, head).introduced).toEqual(head.failures);
  const missing = betweenTestsReport("/head", [movedDiagnostic.replace("read.ts", "missing.ts")], insertions);
  expect(missing.failures[0]!.comparisonProvenance).toBe(missing.failures[0]!.provenance);
});

test("between-tests frames on either side of a deletion map to the surviving lines", () => {
  const base = betweenTestsReport("/base", [originalDiagnostic]);
  const head = betweenTestsReport("/head", [originalDiagnostic.replaceAll("/base/", "/head/")
    .replace("12 |", "10 |").replace(":12:56", ":10:56")], file =>
    file === "caller.ts" ? "@@ -8,2 +7,0 @@" : "@@ -10,2 +9,0 @@");
  expect(compareTests(base, head).preexisting).toEqual(head.failures);
});

test.each([
  ["message", movedDiagnostic.replace("unreadable", "missing")],
  ["function", movedDiagnostic.replace("<anonymous>", "otherReader")],
  ["file", movedDiagnostic.replace("read.ts", "write.ts")],
  ["column", movedDiagnostic.replace(":56)", ":57)")],
  ["count", movedDiagnostic],
] as const)("between-tests line movement leaves a new failure for a changed %s", (change, extra) => {
  const base = betweenTestsReport("/base", change === "count" ? [originalDiagnostic] : [originalDiagnostic, originalDiagnostic]);
  const head = betweenTestsReport("/head", [movedDiagnostic, extra], insertions);
  expect(compareTests(base, head)).toEqual({
    introduced: [head.failures[1]], preexisting: [head.failures[0]], fixed: base.failures.slice(1), absent: [],
  });
});

test("diagnostic identity includes normalized throw-site provenance and file selection", () => {
  const report = (checkout: string, throwSite: string, filtered = false) => parseReport(
    '<testsuites tests="1" failures="0"><testcase file="f.test.ts" name="passing" /></testsuites>',
    `# Unhandled error between tests\n----------------\nTypeError: shared diagnostic\n    at ${throwSite} (${checkout}/f.test.ts:12:4)\n----------------\n 1 error\n`,
    "f.test.ts", checkout, filtered).failures[0]!;
  const candidate = report("/head/sandbox", "candidateFault");
  const sameBase = report("/base/sandbox", "candidateFault");
  const otherBase = report("/base/sandbox", "baseFault");
  const differentTail = parseReport('<testsuites tests="1" failures="0"><testcase file="f.test.ts" name="passing" /></testsuites>',
    "# Unhandled error between tests\n----------------\nTypeError: shared diagnostic\nsecond detail changed\n    at candidateFault (/base/sandbox/f.test.ts:12:4)\n----------------\n 1 error\n", "f.test.ts", "/base/sandbox").failures[0]!;
  const filteredBase = report("/base/sandbox", "candidateFault", true);
  const run = (site: TestSite): TestRun => ({ failures: [site], passed: [], completed: [site.file], elapsedMs: 0 });
  expect(compareTests(run(sameBase), run(candidate)).preexisting).toHaveLength(1);
  expect(compareTests(run(otherBase), run(candidate)).introduced).toHaveLength(1);
  expect(compareTests(run(differentTail), run(sameBase)).introduced).toHaveLength(1);
  expect(compareTests(run(filteredBase), run(candidate)).introduced).toHaveLength(1);
});

test("diagnostic classification requires the same per-file selector and complete exception provenance", () => {
  const target: TestSite = { file: "f.test.ts", suite: "", name: "alpha", kind: "test" };
  const diagnostic = (selection: string, provenance: string): TestSite => ({ file: target.file, suite: "",
    name: "<hook error> TypeError: shared failure", kind: "error", selection, provenance });
  const run = (failures: TestSite[], passed: TestSite[] = []): TestRun => ({ failures, passed, completed: [target.file], elapsedMs: 0 });
  const alphaBeta = diagnostic("[alpha,beta]", "TypeError: shared failure\nat atHook (<checkout>/hook.ts:8:2)\nsecond detail");
  const betaOnly = diagnostic("[beta]", alphaBeta.provenance!);
  const sameSelector = compareTests(run([betaOnly]), run([alphaBeta]));
  expect(sameSelector.preexisting).toHaveLength(0);
  expect(sameSelector.introduced).toEqual([alphaBeta]);
  const same = compareTests(run([alphaBeta]), run([alphaBeta]));
  expect(same.preexisting).toEqual([alphaBeta]);
  expect(same.fixed).toHaveLength(0);
  const fullBase = diagnostic("full", "TypeError: shared failure\nat atHook (<checkout>/hook.ts:8:2)");
  const unlikeSelection = compareTests(run([fullBase]), { failures: [], passed: [], completed: [target.file], elapsedMs: 0,
    selections: { [target.file]: "[beta]" } });
  expect(unlikeSelection.fixed).toHaveLength(0);
  expect(unlikeSelection.absent).toHaveLength(0);
  expect(compareTests(run([fullBase]), run([])).fixed).toEqual([fullBase]);
  expect(compareTests(run([alphaBeta]), run([diagnostic(alphaBeta.selection!, alphaBeta.provenance!.replace("second detail", "different second detail"))])).introduced).toHaveLength(1);
});

processTest("an unnamed teardown failure remains a named blocking diagnostic without a filtered retry", async () => {
  const f = fixture(source(true));
  writeFileSync(path.join(f.dir, "example.test.ts"), source(true) + '\nimport { afterAll } from "bun:test"; afterAll(() => { throw new Error("synthetic owned child survived teardown"); });');
  const result = await f.run();
  expect(result.introduced).toHaveLength(1);
  expect(result.introduced[0]!.kind).toBe("error");
  expect(result.introduced[0]!.name).toContain("synthetic owned child survived teardown");
  expect(f.logs.join("\n")).not.toContain("flaky confirmation");
});

test.skipIf(!canRunProcessFixtures || process.platform !== "linux")("a green JUnit report cannot hide the owned runner's survivor diagnostic", async () => {
  const f = fixture(source(true));
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test } from "bun:test";
test("detached worker", async () => {
  const child = Bun.spawn([process.execPath, "-e", 'require("node:child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }).unref(); process.exit(0);'], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
});`);
  await expect(f.run()).rejects.toThrow(/owned runner: surviving owned processes: \d+ \(\d+:\d+\)/);
});
test.skipIf(!canRunProcessFixtures || process.platform !== "linux")("a green head skips an old surviving-helper baseline", async () => {
  const f = fixture(source(true) + `\nimport { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).unref();`);
  writeFileSync(path.join(f.dir, "example.test.ts"), source(true));
  const result = await f.run();
  expect(result.introduced).toHaveLength(0);
  expect(result.fixed).toHaveLength(0);
  expect(f.logs.join("\n")).toContain("green head; no baseline");
});
test.skipIf(!canRunProcessFixtures || process.platform === "win32")("a surviving test helper fails the run and cannot keep the slot alive", async () => {
  const marker = path.join(gateTemporaryRoot(), `gate-helper-${process.pid}-${Math.random()}`); roots.push(marker);
  const helper = `const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(marker)}, process.pid + "\\n"); setInterval(() => {}, 1000);`;
  const f = fixture(`import { test } from "bun:test";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
test("helper", async () => {
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { detached: true, stdio: "ignore" });
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    try {
      if (readFileSync(${JSON.stringify(marker)}, "utf8").split("\\n").includes(String(child.pid))) {
        child.unref();
        return;
      }
    } catch { /* The child has yet to record readiness. */ }
    await Bun.sleep(20);
  }
  throw new Error("owned helper did not start");
});`);
  await expect(f.run()).rejects.toThrow("owned cleanup refused");
  if (process.platform === "linux") expect(f.logs.join("\n")).toMatch(/surviving owned processes: \d+ \(\d+:\d+\)/);
  for (const pid of readFileSync(marker, "utf8").trim().split("\n").map(Number)) {
    const probe = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    expect(probe.status !== 0 || probe.stdout.trim().startsWith("Z")).toBeTrue();
  }
});
processTest("real pre-push entry permits PRE-EXISTING and refuses NEW after privacy/types/lint", async () => {
  const f = fixture(source(false));
  for (const leaf of [".githooks", ".github/workflows", "shims"]) mkdirSync(path.join(f.dir, leaf), { recursive: true });
  mkdirSync(path.join(f.dir, "scripts"));
  for (const name of ["local-gate.ts", "local-gate-tests.ts", "gate-slot.sh", "cpu-admission.ts", "owned-runner.ts", "verify-native-codex-runtime.ts"]) symlinkSync(path.join(root, "scripts", name), path.join(f.dir, "scripts", name));
  writeFileSync(path.join(f.dir, ".githooks/pre-push"), readFileSync(path.join(root, ".githooks/pre-push")));
  for (const name of ["platform-tests.yml", "bun-runtime.yml"]) writeFileSync(path.join(f.dir, ".github/workflows", name), readFileSync(path.join(root, ".github/workflows", name)));
  const calls = path.join(f.scratch, "phases.log");
  for (const name of ["bun", "bunx"]) writeFileSync(path.join(f.dir, "shims", name), `#!/bin/bash\nif [[ "$1" == scripts/local-gate.ts || "$1" == scripts/local-gate-tests.ts ]]; then exec "$FIXTURE_BUN" "$@"; fi\nprintf '%s\\n' "$*" >> "$FIXTURE_CALLS"\n`, { mode: 0o700 });
  writeFileSync(path.join(f.dir, ".gitignore"), "env/\nshims/\nphases.log\ncache/\n");
  f.git("add", ".githooks", ".github", "scripts", ".gitignore"); f.git("commit", "-m", "hook fixture");
  const hookBase = f.git("rev-parse", "HEAD");
  const remote = path.join(f.scratch, "remote.git");
  execFileSync("git", ["init", "--bare", "-b", "main", remote], { env: f.env, stdio: "pipe" });
  execFileSync("git", ["--git-dir", remote, "fetch", f.dir, "HEAD:main"], { env: f.env, stdio: "pipe" });
  f.git("remote", "set-url", "origin", remote); f.git("update-ref", "refs/remotes/origin/main", hookBase);
  writeFileSync(path.join(f.dir, "example.test.ts"), `// harmless\n${source(false)}`);
  const env = { ...f.env, PATH: `${path.join(f.dir, "shims")}:${f.env.PATH}`, FIXTURE_BUN: process.execPath, LLV_GATE_BUN: process.execPath, FIXTURE_CALLS: calls, LLV_SKIP_HOOKS: "0", LLV_GATE_LOCK_DIR: f.scratch,
    LLV_GATE_CHECK_ENV: "FIXTURE_BUN,FIXTURE_CALLS" };
  const hook = () => { const result = spawnSync("bash", [".githooks/pre-push"], { cwd: f.dir, env, encoding: "utf8" }); return { ...result, stdout: result.stdout + result.stderr }; };
  const accepted = hook(); if (accepted.status !== 0) throw new Error(accepted.stdout + accepted.stderr); expect(accepted.status).toBe(0);
  expect(accepted.stdout).toContain("PRE-EXISTING example.test.ts: contract > same name & Unicode Ω");
  expect(accepted.stdout).toContain("(base: FAIL; head: FAIL; non-blocking note)");
  expect(accepted.stdout).toContain("0 new failures, 1 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  expect(readFileSync(calls, "utf8")).toContain("--check-commits");
  expect(readFileSync(calls, "utf8")).toContain("tsc --noEmit");
  expect(readFileSync(calls, "utf8")).toContain("scripts/eslint-changes.ts");
  writeFileSync(path.join(f.dir, "example.test.ts"), `${source(false)}\ntest("new red", () => expect(false).toBe(true));`);
  const refused = hook(); expect(refused.status).toBe(1);
  if (!refused.stdout.includes("NEW")) throw new Error(refused.stdout + refused.stderr);
  expect(refused.stdout).toContain("NEW example.test.ts: new red");
  expect(refused.stdout).toContain("1 new failures, 1 pre-existing failures");
  // The real shell entry must keep the same verdict for a branch-only file.
  writeFileSync(path.join(f.dir, "example.test.ts"), `// harmless\n${source(false)}`);
  writeFileSync(path.join(f.dir, "new.test.ts"), source(false));
  const newFile = hook(); expect(newFile.status, newFile.stdout).toBe(1);
  expect(newFile.stdout).toContain("NEW new.test.ts: contract > same name & Unicode Ω");
  expect(newFile.stdout).toContain("1 new file(s), judged on head alone");
  expect(newFile.stdout).toContain("1 new failures, 1 pre-existing failures");
  // A new file has no base evidence, even if its failure would later clear.
  const counter = path.join(f.scratch, "head-runs");
  writeFileSync(path.join(f.dir, "new.test.ts"), `import { test, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = ${JSON.stringify(counter)};
const run = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(run));
test("recovers", () => expect(run).toBeGreaterThan(1));`);
  const transient = hook(); expect(transient.status, transient.stdout).toBe(1);
  expect(transient.stdout).toContain("NEW new.test.ts: recovers");
  expect(transient.stdout).toContain("1 new failures, 1 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  expect(readFileSync(counter, "utf8")).toBe("1");
}, 60000);


processTest("between-test errors match across private roots without hiding a changed path", async () => {
  const xml = '<testsuites tests="1" failures="0"><testcase file="f.test.ts" name="passing" /></testsuites>';
  const run = (suffix: string, file = "missing") => {
    const home = path.join(gateTemporaryRoot(), `delegatus-test-comparison-${suffix}`, `test-${suffix}`, "home", file);
    const output = `# Unhandled error between tests\n----------------\nerror: ENOENT: ${home}\n----------------\n 1 error\n`;
    return { ...parseReport(xml, output, "f.test.ts", "/checkout"), elapsedMs: 0, completed: ["f.test.ts"] };
  };
  const old = run("ABCDEF"), head = run("GHIJKL");
  expect(compareTests(old, head).introduced).toHaveLength(0);
  expect(compareTests(old, head).preexisting).toHaveLength(1);
  expect(compareTests(old, run("GHIJKL", "different")).introduced).toHaveLength(1);
});

test("controller restart and isolated launch cases share a nested runner reservation", () => {
  const files = ["mechanicalRecovery", "mechanicalRecovery.launch", "mechanicalRecovery.authority",
    "fencedMessage", "launchLease", "rolePrivacyEffects", "rolePrivacyEffects.part2", "rolePrivacyEffects.part3",
    "claudeLimit", "recovery", "rolePrivacy", "routing", "spawnSilence", "terminalBudget"]
    .map(name => `src/lib/pipelines/engine.${name}.test.ts`);
  files.push("src/lib/pipelines/unconfirmedHosts.test.ts");
  expect(comparisonFileWorkers(files, 4)).toBe(1);
  const mixed = [...files, "src/lib/pipelines/engine.providerSignals.test.ts"];
  expect(comparisonFileWorkers(mixed, 4)).toBe(2);
  expect(comparisonFileWorkers(mixed, 4, true)).toBe(1);
});

test("gate harness selections limit nested workers while ordinary head and baseline files retain their parallelism", () => {
  const regular = Array.from({ length: 12 }, (_, n) => "src/example" + n + ".test.ts");
  const nested = ["scripts/local-gate-tests.baseline.test.ts", "scripts/local-gate.binding.test.ts", "scripts/privacy-commit-input.test.ts"];
  const publication = [
    "scripts/merge-batch.refresh.test.ts", "scripts/merge-batch.sampling.test.ts", "scripts/merge-batch.landing.test.ts",
    "src/lib/pipelines/stageAttemptPush.rehost.test.ts", "src/lib/pipelines/publicationRecovery.producer.test.ts",
    "src/lib/pipelines/git.test.ts", "src/lib/pipelines/parkedPublication.test.ts", "src/lib/git/agentHistoryGuard.test.ts",
    "src/lib/pipelines/stageCommitRepair.git.test.ts", "src/lib/pipelines/stagePublicationRepair.custody.test.ts",
  ];
  expect(comparisonFileWorkers(regular, 8)).toBe(8);
  expect(comparisonFileWorkers(regular, 3)).toBe(3);
  expect(comparisonFileWorkers(nested, 8)).toBe(2);
  const launches = ["claudeLimit", "fencedMessage", "launchLease", "rolePrivacyEffects", "rolePrivacyEffects.part2", "rolePrivacyEffects.part3", "routing", "terminalBudget"]
    .map(name => `src/lib/pipelines/engine.${name}.test.ts`);
  expect(comparisonFileWorkers(launches, 4)).toBe(1);
  expect(comparisonFileWorkers([...launches, "src/lib/pipelines/engine.ports.part2.test.ts"], 4)).toBe(2);
  expect(comparisonFileWorkers(publication, 8)).toBe(2);
  expect(comparisonFileWorkers([...publication, regular[0]!], 8)).toBe(3);
  expect(comparisonFileWorkers([...nested, regular[0]!], 8)).toBe(3);
  expect(comparisonFileWorkers([...nested, ...regular], 8)).toBe(8);
  expect(comparisonFileWorkers([...nested, ...regular], 3)).toBe(3);
  expect(comparisonFileWorkers([...nested, ...regular], 8, true)).toBe(1);
  expect(comparisonFileWorkers([...nested, ...regular], 1)).toBe(1);
  expect(comparisonFileWorkers([...nested, regular[0]!], 4)).toBe(2);
});

test.skipIf(effectiveTestRunnerCap(process.env) < 4 || process.platform === "linux" && Number(process.env.LLV_PORTABLE_TEST_RUNNER_PID) > 0)(
  "an ordinary file uses the slot left by a nested reservation",
  async () => {
    const f = fixture(source(true));
    mkdirSync(path.join(f.dir, "scripts"));
    const files = ["scripts/privacy-a.test.ts", "scripts/privacy-b.test.ts", "source.test.ts"];
    const coordination = `import { existsSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
const mark = (name: string) => writeFileSync(${JSON.stringify(f.dir)} + "/" + name, "");
const marked = (name: string) => existsSync(${JSON.stringify(f.dir)} + "/" + name);
async function waitFor(marks: string[]) {
  const deadline = performance.now() + 30_000;
  while (!marks.every(marked) && performance.now() < deadline) await Bun.sleep(20);
  expect(marks.filter(marked)).toEqual(marks);
}`;
    for (const [index, file] of files.entries()) {
      const body = [
        'mark("a"); await waitFor(["source"]); mark("a-done");',
        'expect(marked("a-done")).toBe(true);',
        'await waitFor(["a"]); expect(marked("a-done")).toBe(false); mark("source");',
      ][index];
      writeFileSync(path.join(f.dir, file), `${coordination}\ntest("worker coordination", async () => { ${body} });`);
    }
    f.git("add", ...files);
    f.git("commit", "-m", "Mixed worker fixtures");
    const result = await f.run(files);
    expect(result.introduced).toEqual([]);
    expect(f.logs).toContain("touched-tests: head selected 3 files with 2 file workers");
    expect(f.logs).toContain("touched-tests: green head; no baseline checkout or sample needed");
  },
);
