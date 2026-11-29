import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolatedEnvironment, plan, type PlanEnvironment } from "./local-gate";
import { headFileCache } from "./local-gate-tests";
import { fixtureCheckAdmissionEnv } from "./local-gate.fixture";
import { recordGateSandbox, releaseGateSandbox } from "./gateSandboxRecords";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const serviceTest = test.skipIf(process.platform !== "linux"
  || spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" }).status !== 0);

test("shared comparator inputs retain every split test group in publication selection", () => {
  const groups = ["scripts/local-gate-tests.test.ts", "scripts/local-gate-tests.retry.test.ts", "scripts/local-gate-tests.recovery.test.ts", "scripts/local-gate-tests.teardown.test.ts",
    "scripts/local-gate-tests.rendezvous.test.ts", "scripts/local-gate-tests.baseline.test.ts", "scripts/local-gate-tests.dependencies.test.ts", "scripts/local-gate-tests.equivalence.test.ts"];
  const checkpointFiles = ["scripts/local-gate.checkpoints.test.ts", "scripts/local-gate.checkpoints.hook.test.ts", "scripts/local-gate.checkpoints.stepPasses.test.ts"];
  const publication = ["scripts/local-gate.runtime.test.ts", "scripts/local-gate.execution.test.ts", "scripts/local-gate.groups.test.ts", "scripts/local-gate.invalidation.test.ts", "scripts/local-gate.git.test.ts", "scripts/local-gate.lint.test.ts", "scripts/local-gate.native.test.ts", "scripts/local-gate.binding.test.ts", "scripts/local-gate.hooks.test.ts", "scripts/local-gate.publication.test.ts", "scripts/local-gate.transport.test.ts", "scripts/local-gate.transport.native.test.ts", "scripts/local-gate.transport.budget.test.ts", "scripts/local-gate.transport.custody.test.ts"];
  const context: PlanEnvironment = { base: "base", existing: new Set(["scripts/local-gate-tests.fixture.ts", "scripts/local-gate-tests.ts", "scripts/gate-cache.ts"]),
    tests: [...groups, ...publication, ...checkpointFiles, "scripts/unrelated.test.ts"],
    linux: false, runtime: false, native: false, linuxTests: [], runtimeTests: [], codexVersions: [] };
  const selected = (file: string) => plan("pre-push", [file], context).find(step => step.name === "touched tests")!.command.slice(4).sort();
  expect(selected("scripts/local-gate-tests.fixture.ts")).toEqual(groups.map(file => `./${file}`).sort());
  for (const shared of ["scripts/gate-cache.ts", "scripts/local-gate.fixture.ts", "scripts/gateTest.fixture.ts", "scripts/publicationHook.fixture.ts"]) {
    expect(selected(shared)).toEqual([...groups, ...publication, ...checkpointFiles].map(file => `./${file}`).sort());
  }
  expect(selected("scripts/local-gate-tests.ts")).toEqual([...groups, ...checkpointFiles].map(file => `./${file}`).sort());
});

test("the shared role-memory dispatch fixture selects every test group", () => {
  const fixture = "src/lib/pipelines/engine.roleMemoryDispatch.fixture.ts";
  const tests = ["src/lib/pipelines/engine.roleMemoryDispatch.test.ts", "src/lib/pipelines/engine.roleMemoryDispatch.recovery.test.ts",
    "src/lib/pipelines/engine.roleMemoryDispatch.custody.test.ts"];
  const context: PlanEnvironment = { base: "base", existing: new Set([fixture]),
    tests: [...tests, "src/lib/pipelines/engine.roleMemory.test.ts"],
    linux: false, runtime: false, native: false, linuxTests: [], runtimeTests: [], codexVersions: [] };
  const selected = plan("pre-push", [fixture], context).find(step => step.name === "touched tests")!.command.slice(4).sort();
  expect(selected).toEqual(tests.map(file => `./${file}`).sort());
});

test("shared compiler fixtures retain every owned launch matrix in publication selection", () => {
  const groups = ["scripts/compiler-admission.test.ts", "scripts/compiler-admission.portable.test.ts", "scripts/compiler-admission.service.test.ts", "scripts/compiler-admission.budget.test.ts"];
  const context: PlanEnvironment = { base: "base", existing: new Set(["scripts/compiler-admission.fixture.ts"]), tests: [...groups, "scripts/unrelated.test.ts"], linux: false, runtime: false, native: false, linuxTests: [], runtimeTests: [], codexVersions: [] };
  const selected = plan("pre-push", ["scripts/compiler-admission.fixture.ts"], context).find(step => step.name === "touched tests")!.command.slice(4).sort();
  expect(selected).toEqual(groups.map(file => `./${file}`).sort());
});

test.each(["scripts/owned-runner.integration.fixture.ts", "scripts/owned-runner.cleanup.ts"])("shared runner input retains every owned lifecycle group in publication selection: %s", shared => {
  const groups = ["integration", "portable", "fallback", "direct", "runner", "gate", "watchdog", "cleanup"].map(group => `scripts/owned-runner.${group}.test.ts`);
  const context: PlanEnvironment = { base: "base", existing: new Set([shared]), tests: [...groups, "scripts/unrelated.test.ts"], linux: false, runtime: false, native: false, linuxTests: [], runtimeTests: [], codexVersions: [] };
  const selected = plan("pre-push", [shared], context).find(step => step.name === "touched tests")!.command.slice(4).sort();
  expect(selected).toEqual(groups.map(file => `./${file}`).sort());
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "gate-head-checkpoint-")); roots.push(root);
  const repo = path.join(root, "repo"); mkdirSync(repo);
  const env = isolatedEnvironment(path.join(root, "environment"), process.env);
  Object.assign(env, fixtureCheckAdmissionEnv(repo), { LLV_GATE_LOCK_DIR: path.join(root, "cpu-gate"),
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main"); git("config", "core.hooksPath", "/dev/null");
  git("remote", "add", "origin", "https://example.invalid/fixture.git");
  const marker = path.join(root, "samples.txt");
  const source = (name: string, interrupted = false) => `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(name + "\n")});
test("fixture contract", () => { ${interrupted ? "process.exit(124);" : "expect(1).toBe(1);"} });\n`;
  writeFileSync(path.join(repo, "a.test.ts"), source("a"));
  git("add", "."); git("commit", "-m", "Baseline");
  const base = git("rev-parse", "HEAD"); git("update-ref", "refs/remotes/origin/main", base);
  writeFileSync(path.join(repo, "b.test.ts"), source("b", true));
  git("add", "."); git("commit", "-m", "Add incomplete check fixture");
  const run = (extra: Partial<NodeJS.ProcessEnv> = {}, cwd = repo, comparison = base) => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dir, "local-gate-tests.ts"), "--base", comparison, "./a.test.ts", "./b.test.ts"],
      { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const samples = () => readFileSync(marker, "utf8").trim().split("\n").reduce((counts, name) => {
    counts[name] = (counts[name] ?? 0) + 1; return counts;
  }, {} as Record<string, number>);
  return { root, repo, env, git, source, run, samples };
}

serviceTest("an incomplete head run retains only complete green files across fresh isolated workers", () => {
  const f = fixture();
  const run = (supervisor: number) => {
    const sandbox = recordGateSandbox(mkdtempSync(path.join(f.root, "delegatus-local-gate-")));
    try {
      return f.run({ ...isolatedEnvironment(sandbox, { NODE_ENV: "test" }), LLV_CHECK_ENTRY_SUPERVISOR: String(supervisor) });
    } finally {
      releaseGateSandbox(sandbox);
    }
  };
  const first = run(100);
  expect(first.status, first.output).toBe(0);
  expect(first.output).toContain("warning: b.test.ts remained incomplete");
  expect(f.samples()).toEqual({ a: 1, b: 2 });
  const repeated = run(101);
  expect(repeated.status, repeated.output).toBe(0);
  expect(repeated.output).toContain("reused complete green head file a.test.ts");
  expect(repeated.output).not.toContain("reused complete green head file b.test.ts");
  expect(f.samples()).toEqual({ a: 1, b: 4 });
  writeFileSync(path.join(f.repo, "b.test.ts"), f.source("b"));
  f.git("add", "b.test.ts"); f.git("commit", "-m", "Complete fixture check");
  const changed = f.run(); expect(changed.status, changed.output).toBe(0);
  expect(f.samples()).toEqual({ a: 2, b: 5 });
  const green = f.run(); expect(green.status, green.output).toBe(0);
  expect(f.samples()).toEqual({ a: 2, b: 5 });
}, 60_000);

serviceTest("external roots with gate-shaped names retain their distinct checkpoint keys", () => {
  const f = fixture();
  const rootsFor = (name: string) => isolatedEnvironment(path.join(f.root, `delegatus-local-gate-${name}`), process.env);
  const first = rootsFor("aaaaaa"), second = rootsFor("bbbbbb");
  const checkpoint = "reused complete green head file a.test.ts";
  expect(f.run(first).output).not.toContain(checkpoint);
  expect(f.run(second).output).not.toContain(checkpoint);
  expect(f.run(first).output).toContain(checkpoint);
  expect(f.samples()).toEqual({ a: 2, b: 3 });
}, 60_000);

serviceTest.each(["XDG_STATE_HOME", "XDG_RUNTIME_DIR"])("changing only an external %s invalidates head checkpoints", name => {
  const f = fixture();
  const pathFor = (id: string) => {
    const directory = path.join(f.root, id);
    mkdirSync(directory);
    return { [name]: directory, LLV_GATE_CHECK_ENV: name };
  };
  const first = pathFor("first"), second = pathFor("second");
  const checkpoint = "reused complete green head file a.test.ts";
  expect(f.run(first).output).not.toContain(checkpoint);
  expect(f.run(second).output).not.toContain(checkpoint);
  expect(f.run(first).output).toContain(checkpoint);
  expect(f.samples()).toEqual({ a: 2, b: 3 });
}, 60_000);

serviceTest("identical detached worktrees in the shared cache require their own file observations", () => {
  const f = fixture();
  const peer = path.join(f.root, "peer");
  f.git("checkout", "--detach");
  f.git("worktree", "add", "--detach", peer, "HEAD");
  const checkpoint = "reused complete green head file a.test.ts";
  expect(f.run().output).not.toContain(checkpoint);
  expect(f.run({}, peer).output).not.toContain(checkpoint);
  expect(f.run().output).toContain(checkpoint);
  expect(f.samples()).toEqual({ a: 2, b: 3 });
}, 60_000);

serviceTest("green head files outlast the files other lanes of the repository complete before the retry", () => {
  const f = fixture();
  writeFileSync(path.join(f.repo, "b.test.ts"), f.source("b"));
  f.git("add", "b.test.ts"); f.git("commit", "-m", "Complete fixture check");
  expect(f.run().status).toBe(0);
  expect(f.samples()).toEqual({ a: 1, b: 1 });
  // Six engine-family pushes of other lanes, each a different tree.
  const others = headFileCache(f.repo);
  for (let index = 0; index < 400; index++) {
    const file = `other-lane-${index}.test.ts`;
    others.write(`other lane tree ${index}`, { failures: [], passed: [{ file, suite: "", name: "fixture contract", kind: "test", occurrence: 0 }], completed: [file], elapsedMs: 1 });
  }
  const retry = f.run();
  expect(retry.status, retry.output).toBe(0);
  expect(retry.output).toContain("reused complete green head file a.test.ts");
  expect(retry.output).toContain("reused complete green head file b.test.ts");
  expect(f.samples()).toEqual({ a: 1, b: 1 });
}, 60_000);

serviceTest("head checkpoints invalidate environment and ignored inputs, and refuse corrupt receipts", () => {
  const f = fixture();
  writeFileSync(path.join(f.repo, "b.test.ts"), f.source("b"));
  f.git("add", "b.test.ts"); f.git("commit", "-m", "Complete fixture check");
  expect(f.run().status).toBe(0); expect(f.run().status).toBe(0);
  expect(f.samples()).toEqual({ a: 1, b: 1 });
  expect(f.run({ LANG: "C" }).status).toBe(0);
  expect(f.samples()).toEqual({ a: 2, b: 2 });
  mkdirSync(path.join(f.repo, ".git/info"), { recursive: true });
  writeFileSync(path.join(f.repo, ".git/info/exclude"), "generated.json\n");
  writeFileSync(path.join(f.repo, "generated.json"), '{"version":1}');
  expect(f.run().status).toBe(0); expect(f.run().status).toBe(0);
  expect(f.samples()).toEqual({ a: 3, b: 3 });
  writeFileSync(path.join(f.repo, "generated.json"), '{"version":2}');
  expect(f.run().status).toBe(0);
  expect(f.samples()).toEqual({ a: 4, b: 4 });
  const cache = path.join(f.repo, ".git/delegatus-gate/head-files");
  for (const name of readdirSync(cache)) writeFileSync(path.join(cache, name), "incomplete receipt");
  expect(f.run().status).toBe(0);
  expect(f.samples()).toEqual({ a: 5, b: 5 });
}, 60_000);

serviceTest("head checkpoints invalidate installed dependency bytes and the merge base", () => {
  const f = fixture();
  const dependency = path.join(f.repo, "node_modules", "fixture", "index.js");
  mkdirSync(path.dirname(dependency), { recursive: true });
  mkdirSync(path.join(f.repo, ".git/info"), { recursive: true });
  writeFileSync(path.join(f.repo, ".git/info/exclude"), "node_modules/\n");
  writeFileSync(dependency, "export default 1;\n");
  writeFileSync(path.join(f.repo, "b.test.ts"), f.source("b"));
  f.git("add", "."); f.git("commit", "-m", "Complete fixture check");
  const base = f.git("rev-parse", "HEAD^"), head = f.git("rev-parse", "HEAD");
  const run = (comparison = base) => {
    f.git("update-ref", "refs/remotes/origin/main", comparison);
    const result = f.run({}, f.repo, comparison);
    expect(result.status, result.output).toBe(0);
    return result.output;
  };
  const checkpoint = "reused complete green head file";
  expect(run()).not.toContain(checkpoint);
  expect(run().match(new RegExp(checkpoint, "g"))).toHaveLength(2);
  writeFileSync(dependency, "export default 2;\n");
  expect(run()).not.toContain(checkpoint);
  expect(f.samples()).toEqual({ a: 2, b: 2 });
  expect(run(head)).not.toContain(checkpoint);
  expect(f.samples()).toEqual({ a: 3, b: 3 });
  expect(run(head).match(new RegExp(checkpoint, "g"))).toHaveLength(2);
}, 60_000);

serviceTest.each(["phase", "comparison", "remaining"])("an expanded retry retains green files after the %s budget runs short", limit => {
  const f = fixture();
  rmSync(path.join(f.repo, "a.test.ts")); rmSync(path.join(f.repo, "b.test.ts"));
  const files = Array.from({ length: 12 }, (_, index) => `sample-${String(index).padStart(2, "0")}.test.ts`);
  for (const file of files) writeFileSync(path.join(f.repo, file), f.source(file).replace('test("fixture contract", () => {',
    `test("fixture contract", async () => { while (require("node:fs").readFileSync(${JSON.stringify(path.join(f.root, "samples.txt"))}, "utf8").trim().split("\\n").length < 8) await Bun.sleep(5);`));
  f.git("add", "."); f.git("commit", "-m", "Aggregate deadline fixture");
  const base = f.git("rev-parse", "origin/main"), marker = path.join(f.root, "samples.txt");
  const driver = path.join(f.root, "deadline-driver.ts");
  writeFileSync(driver, `import * as comparator from ${JSON.stringify(path.join(import.meta.dir, "local-gate-tests.ts"))};
import { existsSync, readFileSync } from "node:fs";
const mode = process.argv.at(-1);
const expires = mode !== "continue";
const [elapsed, runMs] = mode === "phase" ? [20_000, 15_000] : mode === "comparison"
  ? [41 * 60_000, 45 * 60_000] : mode === "remaining" ? [580_000, 900_000] : [0, 30_000];
// The parent clock advances after eight children start. The workers keep
// their real clocks and execution bounds.
Object.defineProperty(performance, "now", { value: () => expires && existsSync(${JSON.stringify(marker)})
  && readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length >= 8 ? elapsed : 0 });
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
  expect(Object.keys(f.samples())).toHaveLength(8);
  const resumed = run("continue");
  expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
  expect(resumed.stdout.match(/reused complete green head file/g)).toHaveLength(8);
  expect(f.samples()).toEqual(Object.fromEntries(files.map(file => [file, 1])));
}, 60_000);

serviceTest("a hung file still hits its individual limit on a retry with a warm checkpoint", () => {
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
  const run = () => spawnSync(process.execPath, [driver], { cwd: f.repo, encoding: "utf8", timeout: 25_000 });
  for (const attempt of [1, 2]) {
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(75);
    expect(result.stderr).toContain("head: b.test.ts: runner did not finish (124)");
    expect(result.stdout).not.toContain("NEW b.test.ts");
    expect(f.samples()).toEqual({ a: 1, b: attempt });
    if (attempt === 2) expect(result.stdout).toContain("reused complete green head file a.test.ts");
  }
}, 60_000);

serviceTest.each(["shared", "introduced"] as const)("a remaining-budget cutoff compares a %s failure before deciding", kind => {
  const f = fixture();
  const files = Array.from({ length: 9 }, (_, index) => `sample-${index}.test.ts`);
  const failedFile = files[0]!;
  const marker = path.join(f.root, "samples.txt");
  const source = (file: string, passes: boolean) => `
import { test, expect } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
appendFileSync(marker, ${JSON.stringify(file + "\n")});
test("fixture contract", async () => {
  while (readFileSync(marker, "utf8").trim().split("\\n").length < 8) await Bun.sleep(5);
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
  && readFileSync(marker, "utf8").trim().split("\\n").length >= 8 ? 580_000 : 0 });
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
  expect(resumed.output.match(/reused complete green head file/g)).toHaveLength(7);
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
  const result = spawnSync(process.execPath, [driver], { cwd: f.repo, encoding: "utf8", timeout: 25_000 });
  expect(result.status, result.stdout + result.stderr).toBe(75);
  expect(result.stderr).toContain("head: a.test.ts: runner did not finish (124); phase budget exhausted");
  expect(result.stdout).not.toContain("NEW a.test.ts: recorded refusal");
  expect(result.stdout).not.toContain("touched-tests: baseline selected");
  expect(f.samples()).toEqual({ a: 1 });
}, 60_000);

serviceTest("an observed cleanup refusal stays decisive when the next file exhausts the aggregate", () => {
  const f = fixture();
  rmSync(path.join(f.repo, "a.test.ts")); rmSync(path.join(f.repo, "b.test.ts"));
  const files = Array.from({ length: 9 }, (_, index) => `sample-${index}.test.ts`);
  const marker = path.join(f.root, "samples.txt");
  for (const [index, file] of files.entries()) writeFileSync(path.join(f.repo, file), `
import { test, expect } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(file + "\n")});
test("fixture contract", async () => {
  while (process.env.CLEANUP_CONTROL_MODE === "aggregate" && readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length < 8) await Bun.sleep(5);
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
  && readFileSync(${JSON.stringify(marker)}, "utf8").trim().split("\\n").length >= 8 ? 1000000 : 0 });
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
    expect(Object.keys(f.samples())).toHaveLength(mode === "aggregate" ? 8 : 1);
  }
}, 60_000);

test("portable file samples remain fresh even when their assertions pass", () => {
  const f = fixture();
  writeFileSync(path.join(f.repo, "b.test.ts"), f.source("b"));
  f.git("add", "b.test.ts"); f.git("commit", "-m", "Portable check fixture");
  const noManager = { XDG_RUNTIME_DIR: path.join(f.root, "no-manager"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(f.root, "no-manager", "bus")}` };
  const first = f.run(noManager), again = f.run(noManager);
  expect(first.status, first.output).toBe(0); expect(again.status, again.output).toBe(0);
  expect(again.output).not.toContain("reused complete green head file");
  expect(f.samples()).toEqual({ a: 2, b: 2 });
}, 60_000);

test("Cloud portable cleanup receipt preserves green files across an incomplete retry", () => {
  const f = fixture();
  const noManager = { LLV_GATE_CHECKPOINT_CLEANUP: "cloud-owned-runner", XDG_RUNTIME_DIR: path.join(f.root, "no-manager"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(f.root, "no-manager", "bus")}` };
  const first = f.run(noManager);
  expect(first.status, first.output).toBe(0);
  expect(first.output).not.toContain("reused complete green head file a.test.ts");
  const retry = f.run(noManager);
  expect(retry.status, retry.output).toBe(0);
  expect(retry.output).toContain("reused complete green head file a.test.ts");
  expect(retry.output).not.toContain("reused complete green head file b.test.ts");
  expect(f.samples()).toEqual({ a: 1, b: 4 });
}, 60_000);

serviceTest.each(["CHECKPOINT_TEST_MODE", "GIT_AUTHOR_NAME", "LLV_PRIVACY_TEST_MODE", "HTTPS_PROXY"])(
  "a consumed caller environment value invalidates warm checkpoints: %s", name => {
    const f = fixture();
    for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`),
      f.source(file).replace("expect(1).toBe(1);", `expect(process.env[${JSON.stringify(name)}]).toBe("green");`));
    f.git("add", "."); f.git("commit", "-m", "Consumed environment fixture");
    const first = f.run({ [name]: "green" });
    expect(first.status, first.output).toBe(0);
    const changed = f.run({ [name]: "red" });
    expect(changed.status, changed.output).toBe(1);
    expect(changed.output).not.toContain("reused complete green head file");
    expect(changed.output).toContain("NEW a.test.ts");
    expect(changed.output).toContain("NEW b.test.ts");
  }, 60_000);

serviceTest("service checkpoints are not consumed after switching to portable execution", () => {
  const f = fixture();
  for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`), f.source(file).replace("expect(1).toBe(1);",
    'expect(require("node:child_process").spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" }).status).toBe(0);'));
  f.git("add", "."); f.git("commit", "-m", "Service boundary fixture");
  const first = f.run(); expect(first.status, first.output).toBe(0);
  const portable = f.run({ XDG_RUNTIME_DIR: path.join(f.root, "missing-manager"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(f.root, "missing-manager", "bus")}` });
  expect(portable.status, portable.output).toBe(1);
  expect(portable.output).not.toContain("reused complete green head file");
  expect(portable.output).toContain("NEW a.test.ts");
  expect(portable.output).toContain("NEW b.test.ts");
}, 60_000);

serviceTest("recorded runs share green checkpoints across timing directories and bind the test input", () => {
  const f = fixture();
  for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`), f.source(file).replace("expect(1).toBe(1);",
    'expect(process.env.CHECKPOINT_TEST_MODE).toBe("green");'));
  f.git("add", "."); f.git("commit", "-m", "Recorded comparison fixture");
  const firstTiming = path.join(f.root, "first-recorder", "queue-timing");
  const secondTiming = path.join(f.root, "second-recorder", "queue-timing");
  for (const timing of [firstTiming, secondTiming]) mkdirSync(timing, { recursive: true });
  const run = (timing: string, mode: string) => f.run({ LLV_RECORDED_CHECK_WAIT_ROOT: timing, CHECKPOINT_TEST_MODE: mode });
  const first = run(firstTiming, "green");
  expect(first.status, first.output).toBe(0);
  const second = run(secondTiming, "green");
  expect(second.status, second.output).toBe(0);
  expect(second.output.match(/reused complete green head file/g)).toHaveLength(2);
  expect(first.output).toContain("CPU admission;");
  expect(second.output).toContain("CPU admission;");
  expect(f.samples()).toEqual({ a: 1, b: 1 });
  const changed = run(secondTiming, "red");
  expect(changed.status, changed.output).toBe(1);
  expect(changed.output).not.toContain("reused complete green head file");
  expect(changed.output).toContain("NEW a.test.ts");
  expect(changed.output).toContain("NEW b.test.ts");
}, 60_000);

serviceTest("declared transport inputs invalidate warm receipts like a fresh comparator", () => {
  const f = fixture();
  for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`), f.source(file).replace("expect(1).toBe(1);",
    'expect(process.env.LLV_GATE_REVIEW_MODE).toBe("green");'));
  f.git("add", "."); f.git("commit", "-m", "Declared environment fixture");
  const declared = { LLV_GATE_CHECK_ENV: "LLV_GATE_REVIEW_MODE", LLV_GATE_REVIEW_MODE: "green" };
  const first = f.run(declared); expect(first.status, first.output).toBe(0);
  const unchanged = f.run(declared); expect(unchanged.status, unchanged.output).toBe(0);
  expect(unchanged.output.match(/reused complete green head file/g)).toHaveLength(2);
  expect(f.samples()).toEqual({ a: 1, b: 1 });
  const red = { ...declared, LLV_GATE_REVIEW_MODE: "red" };
  const warm = f.run(red);
  const cache = path.join(f.repo, ".git", "delegatus-gate", "head-files");
  renameSync(cache, `${cache}.warm-saved`);
  const cold = f.run(red);
  expect(cold.status, cold.output).toBe(1);
  expect(warm.status, warm.output).toBe(cold.status);
  for (const result of [warm, cold]) {
    expect(result.output).not.toContain("reused complete green head file");
    expect(result.output).toContain("NEW a.test.ts");
    expect(result.output).toContain("NEW b.test.ts");
  }
}, 60_000);
