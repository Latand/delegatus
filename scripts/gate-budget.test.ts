import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fixtureGitEnv } from "./local-gate.fixture";
import { discover, plan, type PlanEnvironment } from "./gate-plan";
import { DURATION_MAX_AGE_MS, type ExecutionPlace, planBudget, readTestDurations, recordTestDurations, UNTIMED_FILE_MS, UNTIMED_NESTED_FILE_MS, usableDuration, type PlannedCheck } from "./gate-budget";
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
  publicationPushBudgetMs(changed, false, planBudget(checks, () => durations, cap).requiredMs);

test("sixteen changed files that select seventy tests get more than the path rule's fifteen minutes", () => {
  const tests = siblings(70);
  const changed = tests.slice(0, 16);
  const checks = checksFor([...changed, ...tests.slice(16).map(file => file.replace(".test.ts", ".ts"))], tests,
    { linux: true, linuxTests: Array.from({ length: 18 }, (_, index) => `src/lib/proc/p${index}.test.ts`) });
  expect(checks.find(check => check.step.name === "touched tests")!.files).toHaveLength(70);
  // The rule that sized every first attempt before the plan was read.
  expect(publicationPushBudgetMs(changed)).toBe(DEFAULT_PUBLICATION_PUSH_MS);
  // Four workers need 18 and 5 waves, plus two setups and the Linux backend.
  expect(budget(changed, checks)).toBe(22 * 60_000);
});

test("a shared portable runner serializes each selection containing a nested fixture", () => {
  const tests = ["scripts/merge-batch.test.ts", ...siblings(9)];
  const { linuxTests } = discover(path.resolve(import.meta.dir, ".."), "base", [], "pre-push", []);
  const checks = checksFor(tests, tests, { linux: true, linuxTests });
  const times = new Map([...tests.map(file => [file, 54_000] as const), ...linuxTests.map(file => [file, 30_000] as const)]);
  const serialMs = 10 * 54_000 + linuxTests.length * 30_000 + 2 * 30_000 + 60_000;
  const expectedMs = Math.ceil(serialMs * 1.5 / 60_000) * 60_000 + 60_000;
  const portable = planBudget(checks, () => times, 4, true);
  expect(publicationPushBudgetMs(tests, false, portable.requiredMs)).toBe(expectedMs);
  expect(planBudget(checks, () => times, 4, false).requiredMs).toBeLessThan(expectedMs);
  const ordinary = checksFor(siblings(9), siblings(9));
  expect(planBudget(ordinary, () => times, 4, true)).toEqual(planBudget(ordinary, () => times, 4, false));
});

test("queued ordinary files retain their turn between nested reservations", () => {
  const files = ["a.test.ts", "b.test.ts", "scripts/local-gate.a.test.ts", "scripts/local-gate.b.test.ts", "z.test.ts"];
  const times = new Map(files.map((file, i) => [file, [200, 100, 90, 100, 300][i]! * 1_000] as const));
  // The first nested file waits for three slots until 100s. The last ordinary
  // file is already queued behind it and runs from 190s to 490s.
  const checks = [{ step: { name: "touched tests", command: [] }, files: files.reverse() }];
  expect(planBudget(checks, () => times, 4, false).requiredMs).toBe(14 * 60_000);
});

test("a small change keeps the path rule's budget", () => {
  const checks = checksFor(["src/example.ts"], ["src/example.test.ts", "src/example.dom.test.ts"], { linux: true, linuxTests: siblings(18) });
  expect(budget(["src/example.ts"], checks)).toBe(DEFAULT_PUBLICATION_PUSH_MS);
  expect(planBudget(checks, () => none, 4).overCap).toBeUndefined();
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
  expect(planBudget(checks, () => new Map([...tests.map(file => [file, 100] as const), [tests[0]!, 600_000]]), 4).requiredMs).toBeGreaterThanOrEqual(600_000 * 1.5);
  expect(planBudget(checks, () => none, 1).requiredMs).toBeGreaterThan(planBudget(checks, () => none, 4).requiredMs * 2);
});

test("steps of one lane add up and overlapping lanes do not", () => {
  const need = (names: readonly [string, string][]) => planBudget(names.map(([name, lane]) => ({ step: { name, lane, command: [] } })), () => none, 4).requiredMs;
  const types = need([["types", "a"]]), both = need([["types", "a"], ["eslint", "a"]]);
  expect(both).toBeGreaterThan(types);
  expect(need([["types", "a"], ["eslint", "b"]])).toBe(types);
  expect(need([["types", "a"], ["privacy", "b"]])).toBe(types);
});

test("checks GitHub runs are not counted", () => {
  const steps = ["privacy", "publication whitespace"].map(name => ({ step: { name, command: ["git"] } }));
  expect(planBudget(steps, () => none, 4)).toEqual({ requiredMs: 0 });
});

test("a plan over the cap names its size, gets the cap and reads as no refusal", () => {
  const tests = siblings(400), checks = checksFor(tests, tests);
  const { requiredMs, overCap } = planBudget(checks, () => new Map([[tests[0]!, 90_000]]), 4);
  expect(publicationPushBudgetMs(tests, false, requiredMs)).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  expect(overCap).toContain("400 test files (1 with recorded times)");
  const line = `pre-push: plan size: ${overCap}`;
  expect(decisiveRefusal(line)).toBe(false);
  expect(publicationDeadlineOnly(`${line}\npre-push: no verdict within the push budget of 2640 s: "touched tests" was still running after 2600 s and was stopped; nothing was judged`)).toBe(true);
});

const NOW = Date.UTC(2030, 0, 15);
const HERE: ExecutionPlace = "this machine", THERE: ExecutionPlace = "test machine";
function repository(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-budget-")); roots.push(dir);
  execFileSync("git", ["init", "--quiet", "--template=", dir], { env: fixtureGitEnv() });
  return dir;
}
const headFile = (file: string, ms: number | string, tail = "0 failures; complete") => `touched-tests: head file ${file}: ${ms}ms wall; ${tail}`;

test("only finished head files the step selected are kept, and later runs replace them", () => {
  const dir = repository();
  const command = ["bun", "scripts/local-gate-tests.ts", "--base", "base", "./src/a.test.ts", "./src/b.test.ts", "./src/c.test.ts"];
  recordTestDurations(dir, HERE, command, [headFile("src/a.test.ts", 1200), headFile("src/b.test.ts", 900, "0 failures; complete; over half the 300 s file budget; split it"),
    headFile("src/c.test.ts", 300_000, "0 failures; incomplete; runner did not finish (124)"), headFile("src/fixture.test.ts", 5),
    "touched-tests: base file src/c.test.ts: 40ms wall; 0 failures; complete", `  ${headFile("src/c.test.ts", 7)}`].join("\n"), NOW);
  expect([...readTestDurations(dir, HERE, NOW)].sort()).toEqual([["src/a.test.ts", 1200], ["src/b.test.ts", 900]]);
  recordTestDurations(dir, HERE, command, headFile("src/a.test.ts", 3400), NOW + 1_000);
  expect([...readTestDurations(dir, HERE, NOW + 1_000)].sort()).toEqual([["src/a.test.ts", 3400], ["src/b.test.ts", 900]]);
});

test("a failed run never lowers a file's price and may raise it", () => {
  const dir = repository(), tests = siblings(120), checks = checksFor(tests, tests);
  const run = (ms: number, failures: number, at: number) => recordTestDurations(dir, HERE, tests,
    tests.map(file => headFile(file, ms, `${failures} failures; complete`)).join("\n"), at);
  const minutes = (at: number) => budget(tests, checks, readTestDurations(dir, HERE, at)) / 60_000;
  const counted = minutes(NOW);
  run(900, 7, NOW);
  expect(minutes(NOW)).toBe(counted);
  run(60_000, 0, NOW + 1);
  const green = minutes(NOW + 1);
  expect(green).toBeGreaterThan(counted);
  run(900, 7, NOW + 2);
  expect(minutes(NOW + 2)).toBe(green);
  // The ignored run renews nothing: the green time still ends at its own age.
  expect(minutes(NOW + 1 + DURATION_MAX_AGE_MS)).toBe(green);
  expect(minutes(NOW + 2 + DURATION_MAX_AGE_MS)).toBe(counted);
  run(70_000, 1, NOW + 3);
  expect(readTestDurations(dir, HERE, NOW + 3).get(tests[0]!)).toBe(70_000);
  run(1_000, 0, NOW + 4);
  expect(minutes(NOW + 4)).toBe(DEFAULT_PUBLICATION_PUSH_MS / 60_000);
});

test("a file known only from failed runs costs at least its count", () => {
  const dir = repository(), plain = "src/a.test.ts", nested = "scripts/local-gate.test.ts";
  const failed = (ms: number, at: number) => recordTestDurations(dir, HERE, [plain, nested],
    [plain, nested].map(file => headFile(file, ms, "3 failures; complete")).join("\n"), at);
  failed(UNTIMED_FILE_MS, NOW);
  expect(readTestDurations(dir, HERE, NOW).size).toBe(0);
  failed(UNTIMED_FILE_MS + 1, NOW + 1);
  expect([...readTestDurations(dir, HERE, NOW + 1)]).toEqual([[plain, UNTIMED_FILE_MS + 1]]);
  failed(UNTIMED_NESTED_FILE_MS + 1, NOW + 2);
  expect(readTestDurations(dir, HERE, NOW + 2).get(nested)).toBe(UNTIMED_NESTED_FILE_MS + 1);
});

test("a file that finishes only on its whole-file retry keeps that time", () => {
  const dir = repository(), file = "src/a.test.ts";
  recordTestDurations(dir, HERE, [file], [headFile(file, 300_400, "0 failures; incomplete; runner did not finish (124)"),
    `touched-tests: baseline file retry file ${file}: 9000ms wall; 0 failures; complete`,
    `touched-tests: head file retry file ${file}: 420000ms wall; 0 failures; complete`].join("\n"), NOW);
  expect([...readTestDurations(dir, HERE, NOW)]).toEqual([[file, 420_000]]);
});

test("a time counts only where it was measured", () => {
  const dir = repository(), tests = siblings(100), checks = checksFor(tests, tests);
  const need = (place: ExecutionPlace) => budget(tests, checks, readTestDurations(dir, place, NOW));
  const record = (place: ExecutionPlace, ms: number) => recordTestDurations(dir, place, tests, tests.map(file => headFile(file, ms)).join("\n"), NOW);
  const counted = need(HERE);
  record(THERE, 15_000);
  expect(need(HERE)).toBe(counted);
  expect(need(THERE)).toBeLessThan(counted);
  record(HERE, 40_000);
  expect(need(HERE)).toBeGreaterThan(counted);
  expect(readTestDurations(dir, THERE, NOW).get(tests[0]!)).toBe(15_000);
});

test("each step of one plan is priced by its own place", () => {
  const files = siblings(40), step = (name: string) => ({ step: { name, lane: name, command: [] }, files });
  const slow = new Map(files.map(file => [file, 120_000] as const));
  const checks = [step("touched tests"), step("Linux tests")];
  const both = planBudget(checks, () => none, 4).requiredMs;
  expect(planBudget(checks, ({ name }) => name === "Linux tests" ? slow : none, 4).requiredMs).toBeGreaterThan(both);
  expect(planBudget([checks[0]!], ({ name }) => name === "Linux tests" ? slow : none, 4).requiredMs).toBe(both);
});

test("missing, damaged, impossible and old times fall back to the count", () => {
  const dir = repository(), file = "src/a.test.ts";
  const checks = checksFor([file], [file]);
  const estimate = (now: number) => planBudget(checks, () => readTestDurations(dir, HERE, now), 1);
  expect(readTestDurations(dir, HERE, NOW).size).toBe(0);
  recordTestDurations(dir, HERE, [file], headFile(file, 500_000), NOW);
  const counted = planBudget(checks, () => none, 1);
  expect(estimate(NOW)).not.toEqual(counted);
  expect(estimate(NOW + DURATION_MAX_AGE_MS + 1)).toEqual(counted);
  for (const ms of [0, 600_001, "9".repeat(400)]) {
    const other = repository();
    recordTestDurations(other, HERE, [file], headFile(file, ms), NOW);
    expect(readTestDurations(other, HERE, NOW).size).toBe(0);
  }
  const directory = cacheDirectory(dir, "test-durations"), [record] = readdirSync(directory);
  const target = path.join(directory, record!);
  writeFileSync(target, readFileSync(target, "utf8").replace("500000", "400000"));
  utimesSync(target, new Date(), new Date());
  expect(estimate(NOW)).toEqual(counted);
  expect(readTestDurations(path.join(dir, "absent"), HERE, NOW).size).toBe(0);
  const at = new Date(NOW).toISOString();
  for (const bad of [null, 5, {}, { ms: "5", at }, { ms: Number.NaN, at }, { ms: -5, at }, { ms: 5 }, { ms: 5, at: "soon" },
    { ms: 5, at: new Date(NOW + 3_600_000).toISOString() }]) expect(usableDuration(bad, NOW)).toBe(false);
  expect(usableDuration({ ms: 5, at }, NOW)).toBe(true);
});
