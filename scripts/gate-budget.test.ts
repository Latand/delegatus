import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fixtureGitEnv } from "./local-gate.fixture";
import { plan, type PlanEnvironment } from "./gate-plan";
import { DURATION_MAX_AGE_MS, planBudget, readTestDurations, recordTestDurations, UNTIMED_FILE_MS, usableDuration, type PlannedCheck } from "./gate-budget";
import { cacheDirectory } from "./gate-cache";
import { DEADLINE_RETRY_PUBLICATION_PUSH_MS, DEFAULT_PUBLICATION_PUSH_MS, publicationPushBudgetMs } from "../src/lib/pipelines/gateBudget";
import { publicationDeadlineOnly, decisiveRefusal } from "../src/lib/pipelines/publication";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const none: ReadonlyMap<string, number> = new Map();
const siblings = (count: number) => Array.from({ length: count }, (_, index) => `src/lib/monitor/seat${index}.test.ts`);
/** The plan as the gate builds it, with each step's files as it names them. */
function checksFor(changed: readonly string[], tests: readonly string[], extra: Partial<PlanEnvironment> = {}): PlannedCheck[] {
  return plan("pre-push", changed, { base: "base", existing: new Set(changed), tests, linux: false, runtime: false, native: false,
    linuxTests: [], runtimeTests: [], codexVersions: [], ...extra })
    .map(step => ({ step, files: step.command.filter(arg => /\.test\.tsx?$/.test(arg)).map(file => file.replace(/^\.\//, "")) }));
}
const budget = (changed: readonly string[], checks: PlannedCheck[], durations = none, cap = 4) =>
  publicationPushBudgetMs(changed, false, planBudget(checks, durations, cap).requiredMs);

test("sixteen changed files that select seventy tests get more than the path rule's fifteen minutes", () => {
  const tests = siblings(70);
  const changed = tests.slice(0, 16);
  const checks = checksFor([...changed, ...tests.slice(16).map(file => file.replace(".test.ts", ".ts"))], tests,
    { linux: true, linuxTests: Array.from({ length: 18 }, (_, index) => `src/lib/proc/p${index}.test.ts`) });
  expect(checks.find(check => check.step.name === "touched tests")!.files).toHaveLength(70);
  // The rule that sized every first attempt before the plan was read.
  expect(publicationPushBudgetMs(changed)).toBe(DEFAULT_PUBLICATION_PUSH_MS);
  expect(budget(changed, checks)).toBe(21 * 60_000);
});

test("a small change keeps the path rule's budget", () => {
  const checks = checksFor(["src/example.ts"], ["src/example.test.ts", "src/example.dom.test.ts"], { linux: true, linuxTests: siblings(18) });
  expect(budget(["src/example.ts"], checks)).toBe(DEFAULT_PUBLICATION_PUSH_MS);
  expect(planBudget(checks, none, 4).overCap).toBeUndefined();
});

test("recorded times replace the count, for slow files and for quick ones", () => {
  const tests = siblings(70), checks = checksFor(tests, tests);
  const every = (ms: number) => new Map(tests.map(file => [file, ms] as const));
  expect(budget(tests, checks, every(1_000))).toBe(DEFAULT_PUBLICATION_PUSH_MS);
  expect(budget(tests, checks, every(60_000))).toBeGreaterThan(budget(tests, checks));
  expect(budget(tests, checks, every(UNTIMED_FILE_MS))).toBe(budget(tests, checks));
});

test("one long file bounds its step, and fewer workers take longer", () => {
  const tests = siblings(40), checks = checksFor(tests, tests);
  expect(planBudget(checks, new Map([...tests.map(file => [file, 100] as const), [tests[0]!, 600_000]]), 4).requiredMs).toBeGreaterThanOrEqual(600_000 * 1.5);
  expect(planBudget(checks, none, 1).requiredMs).toBeGreaterThan(planBudget(checks, none, 4).requiredMs * 2);
});

test("steps of one lane add up and overlapping lanes do not", () => {
  const need = (names: readonly [string, string][]) => planBudget(names.map(([name, lane]) => ({ step: { name, lane, command: [] } })), none, 4).requiredMs;
  const types = need([["types", "a"]]), both = need([["types", "a"], ["eslint", "a"]]);
  expect(both).toBeGreaterThan(types);
  expect(need([["types", "a"], ["eslint", "b"]])).toBe(types);
  expect(need([["types", "a"], ["privacy", "b"]])).toBe(types);
});

test("checks GitHub runs are not counted", () => {
  const steps = ["privacy", "publication whitespace"].map(name => ({ step: { name, command: ["git"] } }));
  expect(planBudget(steps, none, 4)).toEqual({ requiredMs: 0 });
});

test("a plan over the cap names its size, gets the cap and reads as no refusal", () => {
  const tests = siblings(400), checks = checksFor(tests, tests);
  const { requiredMs, overCap } = planBudget(checks, new Map([[tests[0]!, 90_000]]), 4);
  expect(publicationPushBudgetMs(tests, false, requiredMs)).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  expect(overCap).toContain("400 test files (1 with recorded times)");
  const line = `pre-push: plan size: ${overCap}`;
  expect(decisiveRefusal(line)).toBe(false);
  expect(publicationDeadlineOnly(`${line}\npre-push: no verdict within the push budget of 2640 s: "touched tests" was still running after 2600 s and was stopped; nothing was judged`)).toBe(true);
});

const NOW = Date.UTC(2030, 0, 15);
function repository(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-budget-")); roots.push(dir);
  execFileSync("git", ["init", "--quiet", "--template=", dir], { env: fixtureGitEnv() });
  return dir;
}
const headFile = (file: string, ms: number | string, tail = "0 failures; complete") => `touched-tests: head file ${file}: ${ms}ms wall; ${tail}`;

test("only finished head files the step selected are kept, and later runs replace them", () => {
  const dir = repository();
  const command = ["bun", "scripts/local-gate-tests.ts", "--base", "base", "./src/a.test.ts", "./src/b.test.ts", "./src/c.test.ts"];
  recordTestDurations(dir, command, [headFile("src/a.test.ts", 1200), headFile("src/b.test.ts", 900, "2 failures; complete; over half the 300 s file budget; split it"),
    headFile("src/c.test.ts", 300_000, "0 failures; incomplete; runner did not finish (124)"), headFile("src/fixture.test.ts", 5),
    "touched-tests: base file src/c.test.ts: 40ms wall; 0 failures; complete", `  ${headFile("src/c.test.ts", 7)}`].join("\n"), NOW);
  expect([...readTestDurations(dir, NOW)].sort()).toEqual([["src/a.test.ts", 1200], ["src/b.test.ts", 900]]);
  recordTestDurations(dir, command, headFile("src/a.test.ts", 3400), NOW + 1_000);
  expect([...readTestDurations(dir, NOW + 1_000)].sort()).toEqual([["src/a.test.ts", 3400], ["src/b.test.ts", 900]]);
});

test("missing, damaged, impossible and old times fall back to the count", () => {
  const dir = repository(), file = "src/a.test.ts";
  const checks = checksFor([file], [file]);
  const estimate = (now: number) => planBudget(checks, readTestDurations(dir, now), 1);
  expect(readTestDurations(dir, NOW).size).toBe(0);
  recordTestDurations(dir, [file], headFile(file, 500_000), NOW);
  const counted = planBudget(checks, none, 1);
  expect(estimate(NOW)).not.toEqual(counted);
  expect(estimate(NOW + DURATION_MAX_AGE_MS + 1)).toEqual(counted);
  for (const ms of [0, 600_001, "9".repeat(400)]) {
    const other = repository();
    recordTestDurations(other, [file], headFile(file, ms), NOW);
    expect(readTestDurations(other, NOW).size).toBe(0);
  }
  const directory = cacheDirectory(dir, "test-durations"), [record] = readdirSync(directory);
  const target = path.join(directory, record!);
  writeFileSync(target, readFileSync(target, "utf8").replace("500000", "400000"));
  utimesSync(target, new Date(), new Date());
  expect(estimate(NOW)).toEqual(counted);
  expect(readTestDurations(path.join(dir, "absent"), NOW).size).toBe(0);
  const at = new Date(NOW).toISOString();
  for (const bad of [null, 5, {}, { ms: "5", at }, { ms: Number.NaN, at }, { ms: -5, at }, { ms: 5 }, { ms: 5, at: "soon" },
    { ms: 5, at: new Date(NOW + 3_600_000).toISOString() }]) expect(usableDuration(bad, NOW)).toBe(false);
  expect(usableDuration({ ms: 5, at }, NOW)).toBe(true);
});
