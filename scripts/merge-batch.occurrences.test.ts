import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { commandRunner, git } from "./merge-batch";
import { installMergeBatchFixtures, landingFixture, successfulCommand } from "./merge-batch.fixture";

installMergeBatchFixtures();

test("(a)(c) a case native main completes before aborting still names its culprit with the real sampler", async () => {
  const f = landingFixture("green", async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
    ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args));
  f.seed("value.js", "exports.value = 1;\n");
  f.seed("abort.txt", "main aborts this file\n");
  f.seed("value.test.ts", "const { test, expect } = require('bun:test');\nconst { existsSync } = require('node:fs');\nconst { join } = require('node:path');\n"
    + "test('shared invariant', () => expect(require('./value.js').value).toBe(1));\n"
    + "test('main aborts', () => { if (existsSync(join(__dirname, 'abort.txt'))) process.exit(1); });\n");
  const main = await commandRunner(f.repo, [process.execPath, "test", "./value.test.ts"]);
  expect(main.code).toBe(1);
  expect(main.output).not.toContain("1 pass");
  const healthy = f.addPr(12, "healthy.txt", "healthy");
  f.addPr(13, "value.js", "exports.value = 2;\n");
  git(f.repo, ["checkout", "topic-13"]);
  git(f.repo, ["rm", "-q", "abort.txt"]); git(f.repo, ["commit", "-m", "Stop aborting"]);
  const regression = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "origin", `${regression}:refs/pull/13/head`, `${regression}:refs/heads/topic-13`]);
  f.views.get(13)!.headRefOid = regression;
  git(f.repo, ["checkout", "main"]);
  await f.batch.build(`12@${healthy},13@${regression}`);
  const gated = await f.batch.gate();
  expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean"]);
  const evidence = gated.attributionLog.find(entry => entry.test.name === "shared invariant")!;
  expect(evidence.prs).toEqual([13]);
  expect(evidence.confirmation).toEqual(["fail", "fail", "fail"]);
  // Without #13 the file aborts again; the case it reached still passes.
  expect(evidence.removals).toEqual([{ removed: [12], outcome: "fail" }, { removed: [13], outcome: "pass" }]);
  const final = gated.testInventories![0]!.decisions.at(-1)!;
  expect(final.attributed.map(entry => entry.prs)).toEqual([[13]]);
  expect(final.preExisting).toEqual([]);
  const landed = await f.batch.land();
  expect(landed.rows.map(row => row.status)).toEqual(["merged", "merged"]);
  expect(git(f.repo, ["log", "--format=%s", `${landed.base}..HEAD`]).split("\n").sort()).toEqual(["Feature 12 (#12)", "Feature 13 (#13)"]);
}, 60_000);

test("(a)(c) a named case main aborts on does not erase another named case's baseline with the real sampler", async () => {
  const f = landingFixture("green", async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
    ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args));
  f.seed("value.js", "exports.value = 1;\n");
  f.seed("value.test.ts", "const { test, expect } = require('bun:test');\nconst { value } = require('./value.js');\n"
    + "test('shared invariant', () => expect(value).toBe(1));\n"
    + "test('main aborts', () => { if (value === 1) process.exit(1); expect(value).toBe(1); });\n");
  const healthy = f.addPr(12, "healthy.txt", "healthy");
  const regression = f.addPr(13, "value.js", "exports.value = 2;\n");
  await f.batch.build(`12@${healthy},13@${regression}`);
  const gated = await f.batch.gate();
  expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean"]);
  // Both named cases fail on the candidate; together they abort main again,
  // so each runs alone there and the shared invariant keeps its pass.
  const evidence = gated.attributionLog.find(entry => entry.test.name === "shared invariant")!;
  expect(evidence.prs).toEqual([13]);
  expect(evidence.removals).toEqual([{ removed: [12], outcome: "fail" }, { removed: [13], outcome: "pass" }]);
  expect(gated.attributionLog.some(entry => entry.test.name === "main aborts")).toBe(false);
  const final = gated.testInventories![0]!.decisions.at(-1)!;
  expect(final.attributed.map(entry => entry.prs)).toEqual([[13]]);
  expect(final.preExisting).toEqual([]);
  const landed = await f.batch.land();
  expect(landed.rows.map(row => row.status)).toEqual(["merged", "merged"]);
  expect(git(f.repo, ["log", "--format=%s", `${landed.base}..HEAD`]).split("\n").sort()).toEqual(["Feature 12 (#12)", "Feature 13 (#13)"]);
}, 60_000);

test("(a)(c) a namesake main aborts on does not erase a completed occurrence's baseline with the real sampler", async () => {
  const f = landingFixture("green", async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
    ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args));
  f.seed("value.js", "exports.value = 1;\n");
  f.seed("value.test.ts", "const { test, expect } = require('bun:test');\nconst { value } = require('./value.js');\n"
    + "test('shared invariant', () => expect(value).toBe(1));\n"
    + "test('shared invariant', () => { if (value === 1) process.exit(1); expect(value).toBe(1); });\n");
  const healthy = f.addPr(12, "healthy.txt", "healthy");
  const regression = f.addPr(13, "value.js", "exports.value = 2;\n");
  await f.batch.build(`12@${healthy},13@${regression}`);
  const gated = await f.batch.gate();
  expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean"]);
  // A name filter runs both occurrences, so each runs without its namesake's
  // body: the first keeps its pass on main, the one main aborts on stays
  // uncompared.
  const evidence = gated.attributionLog.filter(entry => entry.test.name === "shared invariant");
  expect(evidence.map(entry => entry.test.occurrence)).toEqual([0]);
  expect(evidence[0]!.prs).toEqual([13]);
  expect(evidence[0]!.removals).toEqual([{ removed: [12], outcome: "fail" }, { removed: [13], outcome: "pass" }]);
  const final = gated.testInventories![0]!.decisions.at(-1)!;
  expect(final.attributed.map(entry => entry.prs)).toEqual([[13]]);
  expect(final.preExisting).toEqual([]);
  const landed = await f.batch.land();
  expect(landed.rows.map(row => row.status)).toEqual(["merged", "merged"]);
  expect(git(f.repo, ["log", "--format=%s", `${landed.base}..HEAD`]).split("\n").sort()).toEqual(["Feature 12 (#12)", "Feature 13 (#13)"]);
  expect(readdirSync(dirname(f.batch.stateFile)).filter(name => name.startsWith("merge-occurrence-"))).toEqual([]);
}, 90_000);

test("(a)(c) a skipped namesake does not shift the completed occurrence main runs alone with the real sampler", async () => {
  const f = landingFixture("green", async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
    ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args));
  f.seed("value.js", "exports.value = 1;\n");
  f.seed("value.test.ts", "const { test, expect } = require('bun:test');\nconst { value } = require('./value.js');\n"
    + "test.skip('shared invariant', () => {});\n"
    + "test('shared invariant', () => expect(value).toBe(1));\n"
    + "test('shared invariant', () => { if (value === 1) process.exit(1); expect(value).toBe(1); });\n");
  const healthy = f.addPr(12, "healthy.txt", "healthy");
  const regression = f.addPr(13, "value.js", "exports.value = 2;\n");
  await f.batch.build(`12@${healthy},13@${regression}`);
  const gated = await f.batch.gate();
  expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean"]);
  // JUnit numbers the skipped case 0, the preload never sees it: occurrence 1
  // still runs alone on main and keeps its pass there.
  const evidence = gated.attributionLog.filter(entry => entry.test.name === "shared invariant");
  expect(evidence.map(entry => entry.test.occurrence)).toEqual([1]);
  expect(evidence[0]!.prs).toEqual([13]);
  expect(evidence[0]!.removals).toEqual([{ removed: [12], outcome: "fail" }, { removed: [13], outcome: "pass" }]);
  const final = gated.testInventories![0]!.decisions.at(-1)!;
  expect(final.attributed.map(entry => entry.prs)).toEqual([[13]]);
  expect(final.preExisting).toEqual([]);
  const landed = await f.batch.land();
  expect(landed.rows.map(row => row.status)).toEqual(["merged", "merged"]);
  expect(git(f.repo, ["log", "--format=%s", `${landed.base}..HEAD`]).split("\n").sort()).toEqual(["Feature 12 (#12)", "Feature 13 (#13)"]);
  expect(readdirSync(dirname(f.batch.stateFile)).filter(name => name.startsWith("merge-occurrence-"))).toEqual([]);
}, 60_000);

test("a selected batch never exempts a literal suite through a nested suite's flattened classname with the real sampler", async () => {
  const f = landingFixture("green", async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
    ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args));
  f.seed("mode.js", "exports.mode = 'nested';\n");
  // Main fails the nested case; the candidate moves the failure to the
  // literal suite whose name repeats the nested classname.
  f.seed("suites.test.ts", "const { describe, test, expect } = require('bun:test');\nconst { mode } = require('./mode.js');\n"
    + "describe('outer', () => describe('inner', () => test('case', () => expect(mode).not.toBe('nested'))));\n"
    + "describe('inner > outer', () => test('case', () => expect(mode).not.toBe('literal')));\n");
  f.addPr(12, "mode.js", "exports.mode = 'literal';\n");
  f.addPr(13, "healthy.txt", "healthy");
  f.evidence();
  await f.batch.select();
  await f.batch.build("--selected");
  const red = await f.batch.gate();
  expect(red.gated).toBeNull();
  const [inventory] = red.testInventories!;
  const nested = inventory!.baseline.failures.filter(site => site.name === "case");
  const literal = red.attributionLog.filter(entry => entry.test.name === "case").map(entry => entry.test);
  expect(nested).toHaveLength(1);
  expect(literal).toHaveLength(1);
  // The fixture is only meaningful while Bun gives both suites one classname.
  expect(literal[0]!.suite).toBe(nested[0]!.suite);
  expect(literal[0]!.suitePath).not.toEqual(nested[0]!.suitePath);
  expect(red.attributionLog.map(entry => entry.prs)).toEqual([[12]]);
  expect(inventory!.decisions.flatMap(decision => decision.preExisting).map(site => site.suitePath)).toEqual([]);
  expect(red.handoffs?.map(route => [route.number, route.action])).toEqual([[12, "fix"]]);
}, 90_000);
