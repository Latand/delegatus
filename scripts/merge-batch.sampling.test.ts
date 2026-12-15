import { expect, test, afterAll, afterEach, beforeAll } from "bun:test";
import { writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { attributeBatchTests, halveMembers, report, git, MAX_REQUIRED_CHECK_POLLS, commandRunner } from "./merge-batch";
import { batchView, recorded, site, cleanupBatchFixtures, extendPr, fixture, isBatchMerge, isolateBatchGateLocks, landingFixture, restartBatch, successfulCommand, testResult } from "./merge-batch.fixture";

afterEach(cleanupBatchFixtures);
let restoreGateLocks: () => void;
beforeAll(() => { restoreGateLocks = isolateBatchGateLocks(); });
afterAll(() => restoreGateLocks());

test("landing uses hosted checks and leaves optional local test execution out", async () => {
  const f = landingFixture("green", undefined, fixture => {
    fixture.seed("check.test.ts", "native baseline");
    return async (cwd, args) => {
      if (args[2] === "bun" && args[3] === "test") {
        return testResult("check.test.ts", existsSync(join(cwd, "bad.txt")) ? ["regression", "pre-existing"] : ["pre-existing"],
          existsSync(join(cwd, "bad.txt")) ? [] : ["regression"]);
      }
      return successfulCommand(args);
    };
  });
  const a = f.addPr(12, "check.test.ts", "candidate regression coverage");
  const bad = f.addPr(13, "bad.txt", "bad");
  const c = f.addPr(14, "healthy.txt", "healthy");
  const built = await f.batch.build(`12@${a},13@${bad},14@${c}`);
  const diagnostic = await f.batch.gate();
  expect(diagnostic.tip).toBe(built.tip);
  expect(diagnostic.rows).toEqual(built.rows);
  expect(diagnostic.gated).toBeNull();
  expect(diagnostic.attributionLog.map(entry => entry.prs)).toEqual([[13]]);
  const landed = await f.batch.land();
  expect(landed.rows.map(row => row.status)).toEqual(["merged", "merged", "merged"]);
  expect(git(f.repo, ["log", "--reverse", "--format=%s", `${landed.base}..HEAD`]).split("\n")).toEqual(["Feature 12 (#12)", "Feature 13 (#13)", "Feature 14 (#14)"]);
  expect(git(f.repo, ["ls-remote", "origin", "refs/heads/topic-13"]).split(/\s/)[0]).toBe(bad);
  const summary = report(landed);
  expect(summary).toContain(`| #12 | merged ${landed.rows[0]!.commit} |`);
  expect(summary).not.toContain("culprit test regression");
  expect(landed.testInventories?.[0]?.decisions[0]?.attributed.map(entry => entry.test.name)).toEqual(["regression"]);
});

for (const restored of ["assertion", "file"] as const) {
  test(`a membership rebuild restores the second failing ${restored} and diagnoses its member`, async () => {
    const f = landingFixture("green", async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
      ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args));
    f.seed("a.js", "exports.value = 1;\n");
    f.seed("b.js", "exports.value = 1;\n");
    const aTest = "const { test, expect } = require('bun:test');\nconst a = require('./a.js');\ntest('A', () => expect(a.value).toBe(1));\n";
    const bTest = "const b = require('./b.js');\ntest('B', () => expect(b.value).toBe(1));\n";
    const firstTestFile = restored === "assertion" ? "check.test.ts" : "a.test.ts";
    f.seed(firstTestFile, restored === "assertion" ? aTest + bTest : aTest);
    if (restored === "file") f.seed("restored.test.ts", "const { test, expect } = require('bun:test');\n" + bTest);
    f.addPr(12, "a.js", "exports.value = 2;\n");
    git(f.repo, ["checkout", "topic-12"]);
    if (restored === "assertion") writeFileSync(join(f.repo, "check.test.ts"), aTest);
    else rmSync(join(f.repo, "restored.test.ts"));
    git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "Remove second detector"]);
    const first = git(f.repo, ["rev-parse", "HEAD"]);
    git(f.repo, ["push", "origin", `${first}:refs/pull/12/head`, `${first}:refs/heads/topic-12`]);
    f.views.get(12)!.headRefOid = first;
    git(f.repo, ["checkout", "main"]);
    const second = f.addPr(13, "b.js", "exports.value = 2;\n");
    const healthy = f.addPr(14, "healthy.txt", "healthy");
    await f.batch.build(`12@${first},13@${second},14@${healthy}`);
    const gated = await f.batch.gate();
    expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean", "clean"]);
    expect(gated.gated).toBeNull();
    expect(gated.attributionLog.map(entry => [entry.test.name, entry.prs])).toEqual([["A", [12]]]);
    extendPr(f, 12, { "a.js": "exports.value = 3;\n" });
    const interrupted = restartBatch(f, async args => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "99") throw new Error("hosted checks unavailable");
      return f.batch.gh(args);
    });
    await expect(interrupted.land()).rejects.toThrow("hosted checks unavailable");
    const rebuilt = await restartBatch(f).gate();
    expect(rebuilt.rows.map(row => row.status)).toEqual(["head-moved", "clean", "clean"]);
    expect(rebuilt.tip).not.toBe(gated.tip);
    expect(rebuilt.gated).toBeNull();
    expect(rebuilt.attributionLog.at(-1)).toMatchObject({ test: { name: "B" }, prs: [13],
      candidate: { prs: [{ number: 13, head: second }, { number: 14, head: healthy }] } });

    f.views.get(13)!.statusCheckRollup = [{ name: "privacy", status: "COMPLETED", conclusion: "FAILURE" }];
    const landed = await restartBatch(f, async args => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "99" && f.batch.read().tip === rebuilt.tip) return batchView(f, "FAILURE");
      return f.batch.gh(args);
    }).land();
    expect(landed.rows.map(row => row.status)).toEqual(["head-moved", "culprit", "merged"]);
    expect(git(f.repo, ["log", "--format=%s", `${landed.base}..HEAD`])).toBe("Feature 14 (#14)");
    expect((await commandRunner(f.repo, [process.execPath, "test", `./${firstTestFile}`,
      ...(restored === "file" ? ["./restored.test.ts"] : [])])).code).toBe(0);
  }, 30_000);
}

for (const outcome of ["regression", "pre-existing", "between-test error"] as const) {
  test(`a non-test culprit restores the only selected native file and preserves its ${outcome} verdict`, async () => {
    const f = landingFixture("green", async (cwd, args, env) => {
      if (args[0] === "git" && args[1] === "bisect") {
        // Supply recorded non-test attribution; the native test samples below
        // still use real Git subjects and Bun, with no forge outside the fixture.
        const state = f.batch.read();
        git(cwd, ["update-ref", "refs/bisect/bad", state.rows[0]!.commit]);
        return { code: 0, output: "" };
      }
      if (args[2] === "bun" && args[3] === "test") return commandRunner(cwd, args.slice(2), env);
      if (args.some(arg => arg.endsWith("/eslint-changes.ts")) && existsSync(join(cwd, "bad.js"))) return { code: 1, output: "fixture lint regression" };
      return successfulCommand(args);
    });
    f.seed("b.js", `exports.value = ${outcome === "pre-existing" ? 2 : 1};\n`);
    const contents = "const { test, expect } = require('bun:test');\nconst b = require('./b.js');\ntest('B', () => expect(b.value).toBe(1));\n"
      + (outcome === "between-test error" ? "if (b.value === 2) throw new Error('restored fixture error');\n" : "");
    f.seed("b.test.ts", contents);
    f.addPr(12, "bad.js", "exports.fixture = true;\n");
    git(f.repo, ["checkout", "topic-12"]);
    rmSync(join(f.repo, "b.test.ts"));
    git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "Remove sole detector"]);
    const first = git(f.repo, ["rev-parse", "HEAD"]);
    git(f.repo, ["push", "origin", `${first}:refs/pull/12/head`, `${first}:refs/heads/topic-12`]);
    f.views.get(12)!.headRefOid = first;
    git(f.repo, ["checkout", "main"]);
    const second = f.addPr(13, "b.js", `exports.value = ${outcome === "pre-existing" ? 3 : 2};\n`);
    const healthy = f.addPr(14, "healthy.txt", "healthy");
    await f.batch.build(`12@${first},13@${second},14@${healthy}`);
    // A file fault on main does not produce remains diagnostic and does not
    // remove a member from hosted landing.
    const gated = await f.batch.gate();
    expect(gated.testInventories).toBeUndefined();
    expect(gated.attributionLog[0]!.reason).toBe("local diagnostic only");
    if (outcome === "pre-existing") {
      expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean", "clean"]);
      expect(gated.attributionLog[0]!.source).toBe("local gate");
    } else {
      expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean", "clean"]);
      expect(gated.attributionLog[0]!.reason).toBe("local diagnostic only");
    }
    const landed = await f.batch.land();
    expect(landed.rows[2]!.status).toBe("merged");
    expect(git(f.repo, ["ls-remote", "origin", "refs/heads/topic-12"]).split(/\s/)[0]).toBe(first);
    if (outcome !== "pre-existing") expect(git(f.repo, ["ls-remote", "origin", "refs/heads/topic-13"]).split(/\s/)[0]).toBe(second);
  }, 30_000);
}

for (const mode of ["green", "behind"] as const) {
  test(`native selection retains a deleted test path after a reviewed head moves (${mode})`, async () => {
    let moved = false;
    const f = landingFixture(mode, async (cwd, args, env) => {
      if (args[2] === "bun" && args[3] === "test") {
        if (!moved && readFileSync(join(cwd, "a.js"), "utf8").includes("2")) {
          moved = true;
          f.views.get(12)!.headRefOid = f.base;
        }
        return commandRunner(cwd, args.slice(2), env);
      }
      return successfulCommand(args);
    });
    f.seed("a.js", "exports.value = 1;\n");
    f.seed("b.js", "exports.value = 1;\n");
    f.seed("a.test.ts", "const { test, expect } = require('bun:test');\nconst a = require('./a.js');\ntest('A', () => expect(a.value).toBe(1));\n");
    f.seed("restored.test.ts", "const { test, expect } = require('bun:test');\nconst b = require('./b.js');\ntest('B', () => expect(b.value).toBe(1));\n");
    const author = f.addPr(12, "restored.test.ts", "removed");
    git(f.repo, ["checkout", "topic-12"]);
    rmSync(join(f.repo, "restored.test.ts"));
    git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "Delete detector"]);
    const removed = git(f.repo, ["rev-parse", "HEAD"]);
    git(f.repo, ["push", "origin", `${removed}:refs/pull/12/head`, `${removed}:refs/heads/topic-12`]);
    f.views.get(12)!.headRefOid = removed;
    git(f.repo, ["checkout", "main"]);
    const second = f.addPr(13, "b.js", "exports.value = 2;\n");
    const first = f.addPr(14, "a.js", "exports.value = 2;\n");
    const healthy = f.addPr(15, "healthy.txt", "healthy");
    expect(author).not.toBe(removed);
    await f.batch.build(`12@${removed},13@${second},14@${first},15@${healthy}`);
    const gated = await f.batch.gate();
    expect(gated.rows.map(row => row.status)).toEqual(["clean", "clean", "clean", "clean"]);
    expect(gated.gated).toBeNull();
    expect(gated.rows[0]!.paths).toContain("restored.test.ts");
    if (mode === "behind") {
      const bounded = f.batch.read(); bounded.landPolls = MAX_REQUIRED_CHECK_POLLS - 2; f.batch.save(bounded);
      await expect(f.batch.land()).rejects.toThrow("polling bound");
      expect(f.batch.read().attributionLog.length).toBeGreaterThan(0);
      return;
    }
    const landed = await f.batch.land();
    expect(landed.rows.map(row => row.status)).toEqual(["head-moved", "merged", "merged", "merged"]);
    expect(git(f.repo, ["log", "--format=%s", `${landed.base}..HEAD`]).split("\n").sort()).toEqual([
      "Feature 13 (#13)", "Feature 14 (#14)", "Feature 15 (#15)",
    ]);
    expect((await commandRunner(f.repo, [process.execPath, "test", "./a.test.ts", "./restored.test.ts"])).code).toBe(1);
  }, 60_000);
}

for (const mode of ["new", "modified"] as const) {
  test(`a ${mode} feature detector distinguishes an added test from an existing invariant with real git and Bun`, async () => {
    const f = landingFixture("green", async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
      ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args));
    f.seed("adder.js", "exports.existing = 1;\n");
    if (mode === "modified") f.seed("adder.test.ts", "const { test, expect } = require('bun:test');\ntest('double', () => expect(1).toBe(1));\n");
    const main = git(f.repo, ["rev-parse", "main"]);
    const healthy = f.addPr(12, "healthy.txt", "healthy");
    const implementation = f.addPr(13, "adder.js", "exports.existing = 1;\nexports.double = x => x * 3;\n");
    const contents = "const { test, expect } = require('bun:test');\nconst { double } = require('./adder.js');\ntest('double', () => expect(double?.(2)).toBe(4));\n";
    const detector = f.addPr(14, "adder.test.ts", contents);
    await f.batch.build(`12@${healthy},13@${implementation},14@${detector}`);
    if (mode === "new") {
      const state = await f.batch.gate();
      expect(state.rows.map(row => row.status)).toEqual(["clean", "clean", "clean"]);
      expect(state.attributionLog.map(entry => [entry.test.name, entry.prs, entry.reason]))
        .toEqual([["double", [14], "member-specific: adds the failing test"]]);
      expect(state.gated).toBeNull();
      expect((await f.batch.land()).rows.map(row => row.status)).toEqual(["merged", "merged", "merged"]);
      expect(f.batch.read().attributionLog.map(entry => entry.prs)).toEqual([[14]]);
      return;
    }
    await expect(f.batch.gate()).rejects.toThrow("Cannot establish attribution");
    const state = f.batch.read();
    expect(state.gated).toBeNull();
    expect(state.rows.map(row => row.status)).toEqual(["clean", "clean", "clean"]);
    expect(git(state.work, ["show", `${detector}:adder.test.ts`])).toBe(contents.trimEnd());
    expect(readFileSync(join(state.work, "adder.test.ts"), "utf8")).toBe(contents);
    expect(f.calls.some(args => isBatchMerge(args) || (args[0] === "pr" && ["create", "close"].includes(args[1]!)))).toBeFalse();
    expect(git(f.repo, ["rev-parse", "main"])).toBe(main);
    for (const [number, head] of [[13, implementation], [14, detector]] as const) {
      expect(git(f.repo, ["ls-remote", "origin", `refs/heads/topic-${number}`]).split(/\s/)[0]).toBe(head);
    }
  }, 60_000);
}

test("odd halves recurse on both matching failures, reject interactions and stop on unavailable probes", async () => {
  const samples: number[][] = [];
  const found = await halveMembers([1, 2, 3, 4, 5], async kept => {
    samples.push(kept);
    return kept.includes(2) || kept.includes(5) ? "fail" : "pass";
  });
  expect(samples).toEqual([[1, 2, 3], [4, 5], [1, 2], [3], [1], [2], [4], [5]]);
  expect(found).toEqual([2, 5]);
  await expect(halveMembers([1, 2], async () => "pass")).rejects.toThrow("Integration required");
  await expect(halveMembers([1, 2], async () => { throw new Error("unavailable"); })).rejects.toThrow("unavailable");
});

test("selected tests isolate both culprits, require lane and task receipts and gate survivors together once", async () => {
  let types = 0;
  const f = landingFixture("green", undefined, fixture => {
    fixture.seed("check.test.ts", "native baseline");
    return async (cwd, args) => {
      if (args.includes("tsc")) types++;
      if (args[3] !== "test") return successfulCommand(args);
      const bad = ["bad.txt", "also-bad.txt"].some(file => existsSync(join(cwd, file)));
      return bad ? testResult("check.test.ts", ["regression", "pre-existing"], [])
        : testResult("check.test.ts", ["pre-existing"], ["regression"]);
    };
  });
  f.addPr(12, "check.test.ts", "candidate regression coverage");
  const head = f.addPr(13, "bad.txt", "bad");
  f.addPr(14, "healthy.txt", "healthy");
  f.addPr(15, "also-bad.txt", "bad");
  f.addPr(16, "healthy-too.txt", "healthy");
  f.evidence().pulls[13]!.owner = null;
  f.saveLanes();
  f.votes.set(13, JSON.stringify({ reviewer: "one", state: "APPROVED", isBot: false, commit_id: head }));
  await f.batch.select();
  await f.batch.build("--selected");
  const red = await f.batch.gate();
  expect(red.gated).toBeNull();
  expect(red.attributionLog.map(entry => entry.prs)).toEqual([[13, 15]]);
  expect(red.handoffs?.map(route => [route.number, route.lane])).toEqual([[13, undefined], [15, "lane-15"]]);
  expect(red.handoffs?.every(route => route.reason.includes("regression"))).toBeTrue();
  await expect(restartBatch(f).gate()).rejects.toThrow("Missing fix");
  const receipts = red.handoffs!.map(route => ({ ...route, ...(route.lane ? { laneId: route.lane } : { taskId: "repair" }) }));
  writeFileSync(join(f.root, "merge-batch-handoffs.json"), JSON.stringify(receipts));
  expect((await restartBatch(f).gate()).gated!.members!.map(row => row.number)).toEqual([12, 14, 16]);
  const landed = await restartBatch(f).land();
  expect(types).toBe(2);
  expect(landed.rows.map(row => row.status)).toEqual(["merged", "culprit", "merged", "culprit", "merged"]);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
}, 30_000);

test.each([1, 75])("selected compiler diagnostic or infrastructure exit %i", async code => {
  const f = landingFixture("green", async (cwd, args) => args.includes("tsc") && existsSync(join(cwd, "bad.txt"))
    ? { code, output: "file.ts(1,1): error TS1234: fixture" } : successfulCommand(args));
  f.addPr(12, "bad.txt", "bad");
  f.addPr(13, "good.txt", "good");
  f.evidence();
  await f.batch.select();
  await f.batch.build("--selected");
  if (code === 75) {
    await expect(f.batch.gate()).rejects.toThrow("cannot run");
    expect(f.batch.read().handoffs).toEqual([]);
  } else {
    const red = await f.batch.gate();
    expect(red.handoffs).toMatchObject([{ number: 12, action: "fix", diagnostic: expect.stringContaining("TS1234") }]);
  }
});

test("a member-added assertion needs native ownership and singleton reproduction", async () => {
  const added = site("added");
  const failed = recorded([added]);
  const check = (owners: number[], reproduce: boolean) => attributeBatchTests(recorded(), failed, [12, 13],
    async () => failed, async removed => removed.length === 2 || reproduce ? failed : recorded([], [added]), undefined, {
      halve: true,
      memberTests: async () => ({ preExisting: [], added: [{ test: added, prs: owners }] }),
    });
  expect((await check([12], true)).attributed.map(row => row.prs)).toEqual([[12]]);
  await expect(check([12], false)).rejects.toThrow("No clearing control");
  await expect(check([12, 13], true)).rejects.toThrow("No clearing control");
});

test("missing assertions during halving cannot prove a culprit", async () => {
  const failure = site("regression");
  const failed = recorded([failure]), passed = recorded([], [failure]);
  await expect(attributeBatchTests(passed, failed, [12, 13], async () => failed,
    async removed => removed.length === 2 ? passed : recorded(), undefined, { halve: true }))
    .rejects.toThrow("Probe did not report");
});
