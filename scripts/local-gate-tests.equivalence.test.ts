import { cliAt, expect, fixture, path, readFileSync, runnerAbortIdentity, source, spawnSync, test, writeFileSync } from "./local-gate-tests.fixture";

const sample = (base: string, head: string) => {
  const f = fixture(base);
  writeFileSync(path.join(f.dir, "example.test.ts"), head);
  const result = cliAt(f, f.base);
  return { status: result.status, output: result.stdout + result.stderr };
};

test("the CLI compares the full file when setup is itself a test", () => {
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

test("the CLI retains a new signature after the base reproduces the first failure", () => {
  const f = fixture(source(true));
  const marker = path.join(f.dir, "runs");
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
  expect(result.status, output).toBe(1);
  expect(output).toMatch(/NEW example\.test\.ts: same assertion[^]*RangeError[^]*head-only retry signature/);
  expect(output).toMatch(/PRE-EXISTING example\.test\.ts: same assertion[^]*TypeError[^]*reproduced signature/);
  expect(Number(readFileSync(marker + "-head", "utf8"))).toBeGreaterThanOrEqual(2);
});

test.each([0, 1])("the CLI retains both missing-report causes when the base exits %i", baseExit => {
  const result = sample(`console.error("base startup cause"); process.exit(${baseExit});`,
    'console.error("head startup cause"); process.exit(1);');
  expect(result.status, result.output).toBe(1);
  expect(result.output).toMatch(new RegExp(`\\(${baseExit}\\)[^]*base startup cause`));
  expect(result.output).toMatch(/\(1\)[^]*head startup cause/);
  expect(result.output).not.toContain("PRE-EXISTING");
});

test("the CLI retains diagnostics when identical invalid JUnit reports accompany different aborts", () => {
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

test.each(["silent", "stdout only"] as const)("the CLI requires a concrete cause when both reports are absent: %s", mode => {
  const script = mode === "silent" ? "process.exit(0);" : 'console.log("startup complete"); process.exit(0);';
  const result = sample(script, script);
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("cause unavailable");
  expect(result.output).not.toContain("PRE-EXISTING");
});

test("the CLI retains diagnostic text beginning with Duration", () => {
  const result = sample('console.error("Duration: base database lock"); process.exit(2);',
    'console.error("Duration: head protocol crash"); process.exit(2);');
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("Duration: head protocol crash");
  expect(result.output).not.toContain("PRE-EXISTING");
});

test("progress-only stderr cannot identify matching runner aborts", () => {
  const result = sample('console.error("Loading configuration"); process.exit(1);',
    'console.error("Loading configuration"); process.exit(1);');
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("cause unavailable");
  expect(result.output).not.toContain("PRE-EXISTING");
});

test("nested suite ancestry cannot alias a literal suite name", () => {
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

test("reordered duplicate named tests are ambiguous and block comparison", () => {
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
  expect(result.stdout).not.toContain("PRE-EXISTING");
});

test("abort timing is normalized only for runner emitted queue records", () => {
  const abort = (duration: number) => `console.error("gate-slot: CPU admission queue lock acquired after ${duration} ms");
console.error("teardown stopped"); process.exit(2);`;
  const result = sample(abort(101), abort(202));
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("202 ms");
  expect(result.output).not.toContain("PRE-EXISTING");
});

test("only pre-test queue timing is normalized across otherwise identical aborts", () => {
  const runnerEvidence = (duration: number) => `gate-slot: CPU admission queue lock acquired after ${duration} ms\nbun test v1.4.0 (abc1234)\nError: teardown stopped`;
  expect(runnerAbortIdentity(runnerEvidence(101), 2)).toBe(runnerAbortIdentity(runnerEvidence(202), 2));
  const testEvidence = (duration: number) => `gate-slot: delegatus-gate-abcdef12-1234-1234-1234-abcdef123456.service: pids.peak=20 pids.max=768 pids.events:max=0\nbun test v1.4.0 (abc1234)\ngate-slot: CPU admission queue lock acquired after ${duration} ms\nError: teardown stopped`;
  expect(runnerAbortIdentity(testEvidence(101), 2)).not.toBe(runnerAbortIdentity(testEvidence(202), 2));
});

test("runner task-limit diagnostics remain semantic evidence", () => {
  const evidence = (limit: number) => `bun test v1.4.0 (abc1234)\npids.max=${limit}\nError: teardown stopped`;
  expect(runnerAbortIdentity(evidence(32), 2)).not.toBe(runnerAbortIdentity(evidence(64), 2));
});

test("literal escaped angle text stays distinct from the same literal message", () => {
  const result = sample(`import { test } from "bun:test"; test("same", () => { throw new Error("Cannot reach <destination>"); });`,
    String.raw`import { test } from "bun:test"; test("same", () => { throw new Error("Cannot reach \x3cdestination\x3e"); });`);
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("NEW example.test.ts: same");
});

test("warning-only incomplete runs with unrelated terminal causes cannot match", () => {
  const warningOnly = `console.error("Missing optional configuration; using defaults"); process.exit(1);`;
  const result = sample(warningOnly, warningOnly);
  expect(result.status, result.output).toBe(1);
  expect(result.output).not.toContain("PRE-EXISTING");
});

test("duplicate failing identities cannot match across incomplete runs", () => {
  const source = (failing: "primary" | "secondary") => `import { afterAll, expect, test } from "bun:test";
const endpoint = (name: string) => expect(name === ${JSON.stringify(failing)}).toBe(true);
test("endpoint ready", () => endpoint("primary"));
test("endpoint ready", () => endpoint("secondary"));
afterAll(() => { console.error("Error: teardown stopped"); process.exit(2); });`;
  const f = fixture(source("primary"));
  writeFileSync(path.join(f.dir, "example.test.ts"), source("secondary"));
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).not.toContain("PRE-EXISTING");
});

test("duplicate green JUnit testcase names remain a complete passing report", () => {
  const f = fixture(`import { test, expect } from "bun:test";
test.each([1, 2])(\"positive number\", value => expect(value).toBeGreaterThan(0));`);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("green head; no baseline checkout or sample needed");
});

test("a literal checkout token cannot alias a normalized real checkout path", () => {
  const result = sample(`import { test } from "bun:test";
test("same assertion", () => { throw new Error("Cannot reach " + process.cwd()); });`,
    'import { test } from "bun:test"; test("same assertion", () => { throw new Error("Cannot reach <checkout>"); });');
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("NEW example.test.ts: same assertion");
  expect(result.output).not.toContain("PRE-EXISTING");
});

test.each(["shared", "head-only"] as const)("the CLI compares a %s failure before an identical teardown abort", mode => {
  const identical = mode === "shared";
  const fixtureSource = (passes: boolean) => `import { afterAll, expect, test } from "bun:test";
test("assertion before teardown", () => expect(${passes}).toBe(true));
afterAll(() => { console.error("teardown aborted"); process.exit(2); });`;
  const result = sample(fixtureSource(!identical), fixtureSource(false));
  expect(result.status, result.output).toBe(identical ? 0 : 1);
  expect(result.output).toContain(`${identical ? "PRE-EXISTING" : "NEW"} example.test.ts: assertion before teardown`);
  expect(result.output).toContain("teardown aborted");
});

test("the CLI keeps a whole-file diagnostic beside an unrelated incomplete base", () => {
  const result = sample('console.error("unrelated baseline abort"); process.exit(2);', `import { describe, test } from "bun:test";
test("passing anchor", () => {});
describe("load", () => { throw new TypeError("head diagnostic"); });`);
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("NEW example.test.ts: <between-tests error> TypeError: head diagnostic");
  expect(result.output).toContain("incomplete runner has no matching incomplete head evidence");
  expect(result.output).toContain("unrelated baseline abort");
  expect(result.output).not.toContain("FIXED example.test.ts");
});
