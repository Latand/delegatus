import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isolatedEnvironment, plan, type PlanEnvironment } from "./local-gate";
import { headFileCache } from "./local-gate-tests";
import { checkpointFixtures, serviceTest } from "./local-gate.checkpoints.fixture";
import { recordGateSandbox, releaseGateSandbox } from "./gateSandboxRecords";

const fixture = checkpointFixtures();

test("shared comparator inputs retain every split test group in publication selection", () => {
  const groups = ["scripts/local-gate-tests.test.ts", "scripts/local-gate-tests.retry.test.ts", "scripts/local-gate-tests.recovery.test.ts", "scripts/local-gate-tests.teardown.test.ts",
    "scripts/local-gate-tests.rendezvous.test.ts", "scripts/local-gate-tests.baseline.test.ts", "scripts/local-gate-tests.dependencies.test.ts", "scripts/local-gate-tests.equivalence.test.ts"];
  const checkpointFiles = ["scripts/local-gate.checkpoints.test.ts", "scripts/local-gate.checkpoints.environment.test.ts",
    "scripts/local-gate.checkpoints.refusal.test.ts", "scripts/local-gate.checkpoints.retry.test.ts",
    "scripts/local-gate.checkpoints.hook.test.ts", "scripts/local-gate.checkpoints.stepPasses.test.ts"];
  const publication = ["scripts/local-gate.runtime.test.ts", "scripts/local-gate.execution.test.ts", "scripts/local-gate.groups.test.ts", "scripts/local-gate.invalidation.test.ts", "scripts/local-gate.git.test.ts", "scripts/local-gate.lint.test.ts", "scripts/local-gate.lint.merge.test.ts", "scripts/local-gate.native.test.ts", "scripts/local-gate.native.cold.test.ts", "scripts/local-gate.binding.test.ts", "scripts/local-gate.binding.operation.test.ts", "scripts/local-gate.hooks.test.ts", "scripts/local-gate.publication.test.ts", "scripts/local-gate.transport.test.ts", "scripts/local-gate.transport.native.test.ts", "scripts/local-gate.transport.budget.test.ts", "scripts/local-gate.transport.custody.test.ts"];
  const context: PlanEnvironment = { base: "base", existing: new Set(["scripts/local-gate-tests.fixture.ts", "scripts/local-gate-tests.ts", "scripts/gate-cache.ts"]),
    tests: [...groups, ...publication, ...checkpointFiles, "scripts/unrelated.test.ts"],
    linux: false, runtime: false, native: false, linuxTests: [], runtimeTests: [], codexVersions: [] };
  const selected = (file: string) => plan("pre-push", [file], context).find(step => step.name === "touched tests")!.command.slice(4).sort();
  expect(selected("scripts/local-gate-tests.fixture.ts")).toEqual(groups.map(file => `./${file}`).sort());
  for (const shared of ["scripts/gate-cache.ts", "scripts/local-gate.fixture.ts", "scripts/gateTest.fixture.ts", "scripts/publicationHook.fixture.ts"]) {
    expect(selected(shared)).toEqual([...groups, ...publication, ...checkpointFiles].map(file => `./${file}`).sort());
  }
  expect(selected("scripts/local-gate-tests.ts")).toEqual([...groups, ...checkpointFiles].map(file => `./${file}`).sort());
  expect(selected("scripts/local-gate.checkpoints.fixture.ts")).toEqual(checkpointFiles.map(file => `./${file}`).sort());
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

test("the shared binding fixture selects both prepared-operation binding groups", () => {
  const groups = ["scripts/local-gate.binding.test.ts", "scripts/local-gate.binding.operation.test.ts"];
  const context: PlanEnvironment = { base: "base", existing: new Set(["scripts/local-gate.binding.fixture.ts"]), tests: [...groups, "scripts/local-gate.lint.test.ts", "scripts/unrelated.test.ts"], linux: false, runtime: false, native: false, linuxTests: [], runtimeTests: [], codexVersions: [] };
  const selected = plan("pre-push", ["scripts/local-gate.binding.fixture.ts"], context).find(step => step.name === "touched tests")!.command.slice(4).sort();
  expect(selected).toEqual(groups.map(file => `./${file}`).sort());
});

test.each(["scripts/owned-runner.integration.fixture.ts", "scripts/owned-runner.cleanup.ts"])("shared runner input retains every owned lifecycle group in publication selection: %s", shared => {
  const groups = ["integration", "portable", "fallback", "direct", "runner", "gate", "watchdog", "cleanup"].map(group => `scripts/owned-runner.${group}.test.ts`);
  const context: PlanEnvironment = { base: "base", existing: new Set([shared]), tests: [...groups, "scripts/unrelated.test.ts"], linux: false, runtime: false, native: false, linuxTests: [], runtimeTests: [], codexVersions: [] };
  const selected = plan("pre-push", [shared], context).find(step => step.name === "touched tests")!.command.slice(4).sort();
  expect(selected).toEqual(groups.map(file => `./${file}`).sort());
});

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
  expect(f.samples()).toEqual({ a: 2, b: 6 });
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
  expect(f.samples()).toEqual({ a: 2, b: 6 });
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
  expect(f.samples()).toEqual({ a: 2, b: 6 });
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
