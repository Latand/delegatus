import { cliAt, expect, fixture, path, readFileSync, runnerAbortIdentity, source, spawnSync, processTest, test, writeFileSync } from "./local-gate-tests.fixture";
import { compareTests, type TestRun, type TestSite } from "./local-gate-tests";

const sample = (base: string, head: string) => {
  const f = fixture(base);
  writeFileSync(path.join(f.dir, "example.test.ts"), head);
  const result = cliAt(f, f.base);
  return { status: result.status, output: result.stdout + result.stderr };
};

test("duplicate assertion matching requires parsed registration evidence for ordinal allowance", () => {
  const site = (registration: string, provenance = "diagnostic", occurrence = Number(registration)): TestSite => ({ file: "example.test.ts", suite: "suite", suitePath: ["suite"], name: "endpoint ready", kind: "test", occurrence, registration, provenance });
  const run = (failures: TestSite[], passed: TestSite[]): TestRun => ({ failures, passed, completed: ["example.test.ts"], elapsedMs: 1 });
  const baseFailure = site("10", "old path");
  const basePass = site("20");
  const headFailure = site("20", "new path");
  const headPass = site("10");
  const swapped = compareTests(run([baseFailure], [basePass]), run([headFailure], [headPass]));
  expect(swapped.introduced).toEqual([headFailure]);
  expect(swapped.preexisting).toEqual([]);

  const ambiguousBase = [site("10", "first old", 0), site("10", "second old", 1)];
  const ambiguousHead = [site("10", "first new", 0), site("10", "second new", 1)];
  const ambiguous = compareTests(run(ambiguousBase, [site("10", "pass", 2)]), run(ambiguousHead, [site("10", "pass", 2)]));
  expect(ambiguous.introduced).toHaveLength(2);
  expect(ambiguous.preexisting).toHaveLength(0);

  const missingEvidence = compareTests(run(ambiguousBase, []), run(ambiguousHead, []));
  expect(missingEvidence.introduced).toEqual(ambiguousHead);
  const parsed = (sites: TestSite[]) => sites.map(site => ({ ...site, registrationFingerprint: "shared rows", sourceLine: 10 }));
  const equivalent = compareTests(run(parsed(ambiguousBase), []), run(parsed(ambiguousHead), []));
  expect(equivalent.preexisting).toHaveLength(2);
  expect(equivalent.introduced).toHaveLength(0);
});

test("a duplicate failure on the old source line cannot match a shifted registration", () => {
  const site = (registration: string, occurrence: number): TestSite => ({
    file: "example.test.ts", suite: "suite", suitePath: ["suite"], name: "same identity",
    kind: "test", occurrence, registration,
  });
  const run = (failures: TestSite[], passed: TestSite[]): TestRun => ({
    failures, passed, completed: ["example.test.ts"], elapsedMs: 1,
  });
  const result = compareTests(
    run([site("10", 0)], [site("20", 1)]),
    run([site("10", 1)], [site("20", 0)]),
  );
  expect(result.introduced).toEqual([site("10", 1)]);
  expect(result.preexisting).toEqual([]);
});

processTest("the CLI compares the full file when setup is itself a test", () => {
  const setup = (ready: boolean) => `import { expect, test } from "bun:test";
let initialized = false;
test("initialize", () => { initialized = ${ready}; });
test("requires setup", () => expect(initialized).toBe(true));`;
  const f = fixture(setup(true));
  const control = spawnSync(process.execPath, ["test", "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(control.status, control.stderr).toBe(0);
  expect(control.stderr).toContain("2 pass");
  writeFileSync(path.join(f.dir, "example.test.ts"), setup(false));
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("NEW example.test.ts: requires setup");
  expect(result.stdout).not.toContain("PRE-EXISTING example.test.ts: requires setup");
});

processTest("the CLI matches a reproduced assertion despite a changed confirmation diagnostic", () => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "runs");
  const scheduled = `import { test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const base = basename(process.cwd()) === "baseline";
const marker = ${JSON.stringify(marker)} + (base ? "-base" : "-head");
const attempt = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
writeFileSync(marker, String(attempt));
test("same assertion", () => {
  if (base && attempt === 1) return;
  if (!base && attempt > 1) throw new RangeError("head-only retry signature");
  throw new TypeError("reproduced signature");
});`;
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled);
  f.git("add", "example.test.ts");
  f.git("commit", "-m", "Record the assertion schedule");
  const result = cliAt(f, f.git("rev-parse", "HEAD"));
  const output = result.stdout + result.stderr;
  expect(result.status, output).toBe(0);
  expect(output).not.toMatch(/^NEW /m);
  expect(output).toMatch(/PRE-EXISTING example\.test\.ts: same assertion[^]*TypeError[^]*reproduced signature/);
  expect(Number(readFileSync(marker + "-head", "utf8"))).toBeGreaterThanOrEqual(2);
});

processTest.each([0, 1])("the CLI retains both missing-report causes when the base exits %i", baseExit => {
  const result = sample(`console.error("base startup cause"); process.exit(${baseExit});`,
    'console.error("head startup cause"); process.exit(1);');
  expect(result.status, result.output).toBe(1);
  expect(result.output).toMatch(new RegExp(`\\(${baseExit}\\)[^]*base startup cause`));
  expect(result.output).toMatch(/\(1\)[^]*head startup cause/);
  expect(result.output).not.toContain("PRE-EXISTING");
});

processTest("the CLI retains diagnostics when identical invalid JUnit reports accompany different aborts", () => {
  const abort = (cause: string) => `import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
const report = resolve(process.env.TMPDIR!, "..", "junit.xml");
writeFileSync(report, '<testsuites tests="1" failures="0"><!-- <testcase name="phantom" file="example.test.ts"/> --></testsuites>');
console.error(${JSON.stringify(cause)});
process.exit(0);`;
  const result = sample(abort("invalid base report"), abort("invalid head report"));
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("JUnit totals incomplete");
  expect(result.output).toContain("invalid head report");
  expect(result.output).toContain("invalid base report");
});

processTest.each(["silent", "stdout only"] as const)("the CLI warns after both reports stay absent: %s", mode => {
  const script = mode === "silent" ? "process.exit(0);" : 'console.log("startup complete"); process.exit(0);';
  const result = sample(script, script);
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain("warning: example.test.ts remained incomplete");
  expect(result.output).not.toContain("PRE-EXISTING");
});

processTest("the CLI retains diagnostic text beginning with Duration", () => {
  const result = sample('console.error("Duration: base database lock"); process.exit(2);',
    'console.error("Duration: head protocol crash"); process.exit(2);');
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("Duration: head protocol crash");
  expect(result.output).not.toContain("PRE-EXISTING");
});

processTest("progress-only stderr cannot identify matching runner aborts", () => {
  const result = sample('console.error("Loading configuration"); process.exit(1);',
    'console.error("Loading configuration"); process.exit(1);');
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("cause unavailable");
  expect(result.output).not.toContain("PRE-EXISTING");
});

processTest("nested suite ancestry cannot alias a literal suite name", () => {
  const base = `import { describe, expect, test } from "bun:test";
describe("outer", () => describe("inner", () => test("case", () => expect(false).toBe(true))));
describe("inner > outer", () => test("case", () => expect(true).toBe(true)));`;
  const head = `import { describe, expect, test } from "bun:test";
describe("inner > outer", () => test("case", () => expect(false).toBe(true)));
describe("outer", () => describe("inner", () => test("case", () => expect(true).toBe(true))));`;
  const result = sample(base, head);
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("NEW example.test.ts: inner > outer > case");
  expect(result.output).not.toContain("PRE-EXISTING");
});

processTest("reordered duplicate named tests with mixed outcomes block when registration shows a new failure", () => {
  const source = (failing: "primary" | "secondary") => `import { describe, expect, test } from "bun:test";
const endpoint = (name: string) => { if (name === ${JSON.stringify(failing)}) expect(false).toBe(true); else expect(true).toBe(true); };
describe("endpoints", () => {
  test("endpoint ready", () => endpoint("${failing === "primary" ? "primary" : "secondary"}"));
  test("endpoint ready", () => endpoint("${failing === "primary" ? "secondary" : "primary"}"));
});`;
  const f = fixture(source("primary"));
  writeFileSync(path.join(f.dir, "example.test.ts"), source("secondary"));
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("NEW example.test.ts: endpoints > endpoint ready");
  expect(result.stdout).not.toContain("PRE-EXISTING example.test.ts: endpoints > endpoint ready");
});

processTest("abort timing is normalized only for runner emitted queue records", () => {
  const abort = (duration: number) => `console.error("gate-slot: CPU admission queue lock acquired after ${duration} ms");
console.error("teardown stopped"); process.exit(2);`;
  const result = sample(abort(101), abort(202));
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("202 ms");
  expect(result.output).not.toContain("PRE-EXISTING");
});

test("only supervisor queue timing is normalized across otherwise identical aborts", () => {
  const queue = (duration: number) => `gate-slot: CPU admission queue lock acquired after ${duration} ms\n`;
  const child = "TypeError: startup stopped";
  expect(runnerAbortIdentity(child, 1, queue(101))).toBe(runnerAbortIdentity(child, 1, queue(202)));
  expect(runnerAbortIdentity(queue(101) + child, 1)).not.toBe(runnerAbortIdentity(queue(202) + child, 1));
});

test("runner task-limit diagnostics remain semantic evidence", () => {
  const evidence = (limit: number) => `bun test v1.4.0 (abc1234)\npids.max=${limit}\nError: teardown stopped`;
  expect(runnerAbortIdentity(evidence(32), 2)).not.toBe(runnerAbortIdentity(evidence(64), 2));
});

processTest("literal escape sequences in complete JUnit assertions stay visible without affecting the match", () => {
  const f = fixture(`import { readFileSync } from "node:fs"; import { test } from "bun:test";
test("same assertion", () => { throw new Error(readFileSync("value.txt", "utf8")); });`);
  const value = path.join(f.dir, "value.txt");
  writeFileSync(value, "Cannot reach <destination>");
  f.git("add", "value.txt"); f.git("commit", "-m", "Record base message");
  writeFileSync(value, String.raw`Cannot reach \x3cdestination\x3e`);
  const result = cliAt(f, f.git("rev-parse", "HEAD"));
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("PRE-EXISTING example.test.ts: same assertion");
});

processTest("the same error-shaped warning cannot identify unrelated terminal exits", () => {
  const f = fixture(`import { readFileSync } from "node:fs";
console.error("Error: optional configuration missing; using defaults");
if (readFileSync("value.txt", "utf8") === "missing-port") process.exit(1);
if (readFileSync("value.txt", "utf8") === "missing-manifest") process.exit(1);`);
  const value = path.join(f.dir, "value.txt");
  writeFileSync(value, "missing-port");
  f.git("add", "value.txt"); f.git("commit", "-m", "Missing port");
  writeFileSync(value, "missing-manifest");
  const result = cliAt(f, f.git("rev-parse", "HEAD"));
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).not.toContain("PRE-EXISTING");
});

processTest("missing JUnit cannot certify a duplicate whose namesake never runs", () => {
  const f = fixture(`import { readFileSync } from "node:fs"; import { expect, test } from "bun:test";
const [first, later] = readFileSync("value.txt", "utf8").split(" ");
const endpoint = (value: string) => expect(value).toBe("ready");
test("endpoint ready", () => endpoint(first));
test("interrupt before the second result", () => {
  console.error("Error: teardown stopped");
  process.exit(2);
});
test("endpoint ready", () => endpoint(later));`);
  const value = path.join(f.dir, "value.txt");
  writeFileSync(value, "down ready");
  f.git("add", "value.txt"); f.git("commit", "-m", "Test primary endpoint first");
  writeFileSync(value, "down broken");
  const result = cliAt(f, f.git("rev-parse", "HEAD"));
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("NEW example.test.ts: endpoint ready");
  expect(result.stdout).not.toContain("PRE-EXISTING");
});

processTest("divergent child task metrics remain visible in portable aborts", () => {
  const abort = (peak: number) => `console.error("gate-slot: delegatus-gate-abcdef123456.service: pids.peak=${peak} pids.max=768 pids.events:max=0");
console.error("Error: teardown stopped");
process.exit(2);`;
  const f = fixture(abort(32));
  const systemctl = path.join(f.scratch, "systemctl");
  writeFileSync(systemctl, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  if (process.platform === "linux") f.env.PATH = f.scratch + path.delimiter + f.env.PATH;
  writeFileSync(path.join(f.dir, "example.test.ts"), abort(64));
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("pids.peak=64");
  expect(result.stdout).not.toMatch(/touched-tests: head file .*pids\.peak=64/);
  expect(result.stdout).not.toContain("PRE-EXISTING");
});

processTest("duplicate green JUnit testcase names remain a complete passing report", () => {
  const f = fixture(`import { test, expect } from "bun:test";
test.each([1, 2])(\"positive number\", value => expect(value).toBeGreaterThan(0));`);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("green head; no baseline checkout or sample needed");
});

processTest("checkout paths in complete assertion diagnostics do not control matching", () => {
  const result = sample(`import { test } from "bun:test";
test("same assertion", () => { throw new Error("Cannot reach " + process.cwd()); });`,
    'import { test } from "bun:test"; test("same assertion", () => { throw new Error("Cannot reach <checkout>"); });');
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain("PRE-EXISTING example.test.ts: same assertion");
});

processTest.each(["shared", "head-only"] as const)("the CLI compares a %s registered failure alongside an identical unhandled diagnostic", mode => {
  const identical = mode === "shared";
  const fixtureSource = (passes: boolean) => `import { describe, expect, test } from "bun:test";
test("assertion before teardown", () => expect(${passes}).toBe(true));
describe("teardown", () => { throw new TypeError("teardown aborted"); });`;
  const result = sample(fixtureSource(!identical), fixtureSource(false));
  expect(result.status, result.output).toBe(identical ? 0 : 1);
  expect(result.output).toContain(`${identical ? "PRE-EXISTING" : "NEW"} example.test.ts: assertion before teardown`);
  expect(result.output).toContain("teardown aborted");
});

processTest("the CLI keeps a whole-file diagnostic beside an unrelated incomplete base", () => {
  const result = sample('console.error("unrelated baseline abort"); process.exit(2);', `import { describe, test } from "bun:test";
test("passing anchor", () => {});
describe("load", () => { throw new TypeError("head diagnostic"); });`);
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("NEW example.test.ts: <between-tests error> TypeError: head diagnostic");
  expect(result.output).toContain("incomplete runner has no matching incomplete head evidence");
  expect(result.output).toContain("unrelated baseline abort");
  expect(result.output).not.toContain("FIXED example.test.ts");
});

processTest("a cleanup refusal inside a named JUnit failure stays blocking", () => {
  const ordinary = `import { expect, test } from "bun:test"; test("observed", () => expect(1).toBe(2));`;
  const cleanup = `import { test } from "bun:test"; test("observed", () => { throw new Error("owned test scope children survived teardown: 123 (4:5)"); });`;
  const result = sample(ordinary, cleanup);
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("owned cleanup refused");
  expect(result.output).not.toContain("PRE-EXISTING example.test.ts: observed");
});

processTest.each([false, true])("an explicit child exit 124 gets a file retry without claiming an owned deadline (child deadline text: %s)", fakeDeadline => {
  const f = fixture(source(true));
  const script = fakeDeadline ? 'console.error("owned runner: deadline expired"); process.exit(124);' : 'process.exit(124);';
  writeFileSync(path.join(f.dir, "new.test.ts"), script);
  const result = cliAt(f, f.base, ["new.test.ts"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("warning: new.test.ts remained incomplete");
  expect(result.stdout).not.toMatch(/^NEW /m);
  expect(result.stderr).not.toContain("runner deadline expired");
});


processTest("equivalent generated checkout paths match in real JUnit messages", () => {
  const failing = `import { test } from "bun:test";
test("same assertion", () => { throw new Error("Cannot reach " + process.cwd() + "/destination"); });`;
  const result = sample(failing, failing);
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain("PRE-EXISTING example.test.ts: same assertion");
});
