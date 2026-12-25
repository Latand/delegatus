import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SUPPORTED_CODEX_VERSIONS } from "../src/lib/accounts/codexVersions";
import * as platformScopeModule from "./ci-platform-scope";
import { executedPaths, platformScope, workflowEntries } from "./ci-platform-scope";
import { fingerprint, GateCache } from "./gate-cache";
import * as gateCache from "./gate-cache";
import { ciPublicationPlan, gatePlan } from "./gate-plan";
import { createHookFixture } from "./local-gate.fixture";

const roots: string[] = [];
const root = path.resolve(import.meta.dir, "..");
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fixture = () => createHookFixture(root, roots);
type Fixture = ReturnType<typeof fixture>;

function write(f: Fixture, file: string, content = "// fixture change\n") {
  const target = f.writablePath(file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}
function commit(f: Fixture) {
  f.git("-c", "core.hooksPath=/dev/null", "add", ".");
  f.git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "candidate");
  return f.git("rev-parse", "HEAD").toString().trim();
}
const names = (plan: ReturnType<typeof gatePlan>): readonly string[] => plan.checks.map(check => check.step.name);

const linux = process.platform === "linux" ? ["Linux backend", "Linux tests"] : [];
const runtime = ["runtime verdict tests", "Viewer build", "MCP size budgets", "Viewer runtime", "runtime host", "runtime negative controls",
  ...SUPPORTED_CODEX_VERSIONS.map(version => `native Codex ${version}`), "native Codex shared contracts"];

test("a canonical comparator selects a historical retry file and has its own plan identity", () => {
  const f = fixture();
  const retry = "scripts/local-gate.checkpoints-retry.test.ts";
  write(f, retry);
  commit(f);
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, "scripts/local-gate-tests.ts");
  commit(f);
  const ordinary = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  const comparator = f.writablePath(".git/canonical-comparator.ts");
  writeFileSync(comparator, "// canonical comparator\n");
  const env = { ...f.env, LLV_GATE_CANONICAL_TOOLS: "1", LLV_GATE_CANONICAL_COMPARATOR: comparator };
  const canonical = gatePlan(f.dir, { profile: "pre-push" }, env, process.execPath, ordinary.planId);
  expect(canonical.planId).not.toBe(ordinary.planId);
  expect(canonical.checks.find(check => check.step.name === "touched tests")).toMatchObject({
    step: { command: ["bun", comparator, "--base", canonical.base, `./${retry}`] },
    files: [retry],
  });
  expect(gatePlan(f.dir, { profile: "pre-push" }, env, process.execPath, canonical.planId).planId).toBe(canonical.planId);
  writeFileSync(comparator, "// changed comparator\n");
  expect(gatePlan(f.dir, { profile: "pre-push" }, env, process.execPath, canonical.planId).planId).not.toBe(canonical.planId);
});

test.each([
  { profile: "empty", file: "", push: ["privacy"], commit: ["staged whitespace"], batch: ["dependencies", "tsc", "privacy"] },
  { profile: "prose", file: "guide.md", push: ["privacy"], commit: ["staged whitespace"], batch: ["dependencies", "tsc", "privacy"] },
  { profile: "runtime and native matrix", file: "Dockerfile", push: ["privacy", ...runtime], commit: ["staged whitespace"], batch: ["dependencies", "tsc", "privacy"] },
  { profile: "dependency", file: "package.json", push: ["privacy", "frozen install", "types", ...linux, "audit retry tests", "supply chain"], commit: ["staged whitespace"], batch: ["dependencies", "tsc", "privacy"] },
  { profile: "workflow and privacy", file: ".github/workflows/privacy-publication.yml", push: ["privacy", "types", "touched tests"], commit: ["staged whitespace"], batch: ["dependencies", "tsc", "privacy"] },
  { profile: "shared source", file: "example.ts", push: ["privacy", "types", "eslint", "touched tests"], commit: ["staged whitespace", "eslint"], batch: ["dependencies", "tsc", "eslint", "tests", "privacy"] },
])("$profile preserves the ordered obligations of each adapter", ({ file, push, commit: staged, batch }) => {
  const f = fixture();
  if (file.includes("privacy-publication")) {
    write(f, "scripts/privacy-fixture.test.ts");
    commit(f);
    f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  }
  if (file) write(f, file);
  f.git("add", ".");
  expect(names(gatePlan(f.dir, { profile: "pre-commit" }, f.env))).toEqual(staged);
  if (file) commit(f);
  const plan = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  expect(names(plan)).toEqual(push);
  expect(names(gatePlan(f.dir, { profile: "batch", base: "origin/main" }, f.env))).toEqual(batch);
  if (file === "Dockerfile") {
    expect(plan.checks.find(check => check.step.name === "MCP size budgets")?.after).toEqual(["Viewer build"]);
    expect(plan.checks.find(check => check.step.name === "native Codex shared contracts")?.step.selection).toBe("--shared-only");
  }
  if (file === "package.json") {
    expect(plan.checks.find(check => check.step.name === "types")?.after).toEqual(["frozen install"]);
    expect(plan.checks.find(check => check.step.name === "frozen install")?.fresh).toBe(true);
  }
});

test("the engine family is complete and deduplicated, with a separate raw and browser profile", () => {
  const f = fixture();
  const source = "src/lib/pipelines/engine.ts";
  const members = spawnSync("git", ["ls-files", "-z", "src/lib/pipelines/engine.*.test.ts"],
    { cwd: root, encoding: "utf8" }).stdout.split("\0").filter(Boolean).sort();
  expect(members.length).toBeGreaterThanOrEqual(97);
  for (const file of [source, ...members, "src/lib/pipelines/engine.test.ts", "src/lib/pipelines/engine.browser.test.tsx"]) write(f, file);
  commit(f);
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, source, "// updated implementation\n");
  write(f, members[0]!, "// updated test\n");
  write(f, "src/lib/pipelines/engine.browser.test.tsx", "// updated browser test\n");
  commit(f);

  const hook = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  const tests = hook.checks.find(check => check.step.name === "touched tests")!.files;
  expect([...tests].sort()).toEqual([...members, "src/lib/pipelines/engine.test.ts"].sort());
  const batch = { profile: "batch", base: "origin/main" } as const;
  const raw = gatePlan(f.dir, batch, f.env).checks.find(check => check.step.name === "tests")!.files;
  expect(raw).toEqual([members[0]!, "src/lib/pipelines/engine.test.ts"].sort());
  expect(gatePlan(f.dir, { ...batch, browser: true }, f.env).checks.find(check => check.step.name === "tests")!.files)
    .toEqual([...raw, "src/lib/pipelines/engine.browser.test.tsx"].sort());
});

test("rename and deletion paths stay in the graph while reviewed blobs retain their own scope", () => {
  const f = fixture();
  write(f, "sub/old.ts", "// only this source is renamed\n");
  write(f, "sub/old.test.ts");
  write(f, "sub/deleted.test.ts", "// only this test is deleted\n");
  const base = commit(f);
  f.git("update-ref", "refs/remotes/origin/main", base);
  renameSync(f.writablePath("sub/old.ts"), f.writablePath("sub/new.ts"));
  rmSync(f.writablePath("sub/deleted.test.ts"));
  write(f, "sub/new.test.ts", "// new test has its own content\n");
  const head = commit(f);
  const push = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  expect(push.changedPaths).toEqual(["sub/deleted.test.ts", "sub/new.test.ts", "sub/new.ts", "sub/old.ts"]);
  expect(push.checks.find(check => check.step.name === "touched tests")!.files).toEqual(["sub/new.test.ts"]);

  const batch = gatePlan(f.dir, { profile: "batch", base, reviewed: [{ number: 7, base, head }, { number: 8, base, head: base }] }, f.env);
  expect(batch.changedPaths).toEqual(push.changedPaths);
  expect(batch.detectors?.native.map(entry => entry.file)).toEqual(["sub/new.test.ts"]);
  expect(batch.detectors?.main.map(entry => entry.file)).toEqual(["sub/deleted.test.ts"]);
  expect(batch.detectors?.reviewed.map(row => row.head.map(entry => entry.file))).toEqual([["sub/new.test.ts"], []]);
  expect(batch.detectors?.native[0]?.blob).toBe(f.git("rev-parse", "HEAD:sub/new.test.ts").toString().trim());
  expect(Object.isFrozen(batch.detectors?.native[0])).toBe(true);
  expect(batch.checks.find(check => check.step.name === "privacy")?.environment).toBe("trusted base");
  const nativeOnly = gatePlan(f.dir, { profile: "batch", base }, f.env);
  expect(nativeOnly.planId).not.toBe(batch.planId);
  expect(nativeOnly.checks.find(check => check.step.name === "tsc")?.checkKey)
    .toBe(batch.checks.find(check => check.step.name === "tsc")?.checkKey);
});

test("a valid handoff hits the immutable plan, and damaged, changed-base, or changed-selector plans rebuild", () => {
  const f = fixture();
  write(f, "example.ts");
  commit(f);
  const request = { profile: "pre-push" } as const;
  const first = gatePlan(f.dir, request, f.env);
  const dir = f.writablePath(".git/delegatus-gate/plans");
  const file = path.join(dir, `${fingerprint(first.planId)}.json`);
  const earlier = new Date(Date.now() - 60_000);
  utimesSync(file, earlier, earlier);
  const stamp = statSync(file).mtimeMs;
  const hit = gatePlan(f.dir, request, f.env, process.execPath, first.planId);
  expect(hit).toEqual(first);
  expect(statSync(file).mtimeMs).toBe(stamp);
  expect(Object.isFrozen(hit.checks[0]!.step.command)).toBe(true);

  const stored = JSON.parse(readFileSync(file, "utf8"));
  stored.value.version = 42;
  writeFileSync(file, JSON.stringify(stored));
  expect(gatePlan(f.dir, request, f.env, process.execPath, first.planId)).toEqual(first);
  expect(JSON.parse(readFileSync(file, "utf8")).value.version).toBe(1);

  const selector = f.writablePath(".git/selector/scripts/gate-plan.ts");
  mkdirSync(path.dirname(selector), { recursive: true });
  for (const file of ["ci-platform-scope.ts", "gate-cache.ts"])
    symlinkSync(path.join(import.meta.dir, file), path.join(path.dirname(selector), file));
  symlinkSync(path.join(root, "src"), f.writablePath(".git/selector/src"), "dir");
  symlinkSync(path.join(root, "tsconfig.json"), f.writablePath(".git/selector/tsconfig.json"));
  writeFileSync(selector, readFileSync(path.join(import.meta.dir, "gate-plan.ts")) + "\n// distinguish selector revisions\n");
  const revised = spawnSync(process.execPath, ["-e",
    `import { gatePlan } from ${JSON.stringify(selector)}; console.log(JSON.stringify(gatePlan(process.cwd(), { profile: "pre-push" })));`],
    { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 10_000 });
  expect(revised.status, revised.stderr).toBe(0);
  const revisedPlan = JSON.parse(revised.stdout) as typeof first;
  expect(revisedPlan.selector).not.toBe(first.selector);
  expect(revisedPlan.planId).not.toBe(first.planId);
  expect(revisedPlan.checks.map(check => check.step)).toEqual(first.checks.map(check => check.step));

  const other = gatePlan(f.dir, { profile: "batch", base: "origin/main" }, f.env);
  expect(other.planId).not.toBe(first.planId);
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const moved = gatePlan(f.dir, request, f.env, process.execPath, first.planId);
  expect(moved.base).not.toBe(first.base);
  expect(names(moved)).toEqual(["privacy"]);
});

test("an addressed handoff reads one cache entry and never scans unrelated plans", () => {
  const f = fixture();
  write(f, "example.ts"); commit(f);
  const first = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  const read = spyOn(GateCache.prototype, "read");
  try {
    expect(gatePlan(f.dir, { profile: "pre-push" }, f.env, process.execPath, first.planId)).toEqual(first);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toBe(first.planId);
    expect("find" in GateCache.prototype).toBe(false);
  } finally { read.mockRestore(); }
});

test("batch publication plans only the privacy gate and git diff --check for a head that changes source and tests", () => {
  const f = fixture();
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, "src/lib/batchExample.ts", "export const value = 1;\n");
  write(f, "src/lib/batchExample.test.ts", "import { test } from \"bun:test\";\ntest(\"value\", () => {});\n");
  commit(f);
  const plan = ciPublicationPlan(f.dir, undefined, f.env);
  expect(plan.checks.map(check => check.step.name)).toEqual(["privacy", "publication whitespace"]);
  expect(plan.checks[1]!.step.command).toEqual(["git", "diff", "--check", plan.base, "HEAD", "--"]);
  expect(plan.base).toBe(f.git("rev-parse", "origin/main").toString().trim());
  expect(plan.changedPaths).toEqual(["src/lib/batchExample.test.ts", "src/lib/batchExample.ts"]);
  expect(ciPublicationPlan(f.dir, undefined, f.env).planId).toBe(plan.planId);
});

test("compiler-free plans tolerate an invalid ignored TypeScript installation", () => {
  const f = fixture();
  const typescript = f.writablePath("node_modules/typescript");
  mkdirSync(path.dirname(typescript), { recursive: true });
  symlinkSync(f.writablePath("missing-typescript-target"), typescript);
  mkdirSync(f.writablePath(".git/info"), { recursive: true });
  writeFileSync(f.writablePath(".git/info/exclude"), "node_modules/\n");
  expect(names(gatePlan(f.dir, { profile: "pre-push" }, f.env))).toEqual(["privacy"]);
  expect(names(gatePlan(f.dir, { profile: "pre-commit" }, f.env))).toEqual(["staged whitespace"]);
  write(f, "example.ts"); commit(f);
  expect(() => gatePlan(f.dir, { profile: "pre-push" }, f.env)).toThrow();
});

test.skipIf(process.platform !== "linux")("a trailing-slash alias selects the platform checks in both discovery paths", () => {
  const f = fixture();
  const workflow = ".github/workflows/platform-tests.yml";
  const probe = "scripts/probe.ts";
  const index = "src/utilities/index.ts";
  const workflowText = [
    "jobs:",
    "  windows-platform:",
    "    steps:",
    "      - name: Platform tests",
    "        run: |",
    "          bun scripts/probe.ts",
    "          bun test src/platform.test.ts",
  ].join("\n");
  write(f, workflow, workflowText);
  write(f, "tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
  write(f, probe, 'import "@/utilities/";\n');
  write(f, "src/platform.test.ts");
  write(f, index);
  commit(f);
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, index, "export const value = 2;\n");
  commit(f);

  const run = spawnSync(process.execPath, [probe], { cwd: f.dir, encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  const shared = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  expect(shared.changedPaths).toEqual([index]);
  const single = platformScope({ root: f.dir, workflow, prefixes: [], changed: shared.changedPaths });
  expect({ single: single.run, shared: names(shared).filter(name => name.startsWith("Linux")) })
    .toEqual({ single: true, shared: ["Linux backend", "Linux tests"] });

  const reads = new Map<string, Buffer | null>();
  const entries = workflowEntries(workflowText);
  executedPaths(f.dir, entries, (file, contents) => reads.set(file, contents));
  expect(reads.get(index)?.toString("utf8")).toBe("export const value = 2;\n");
  rmSync(f.writablePath(index));
  reads.clear();
  expect(executedPaths(f.dir, entries, (file, contents) => reads.set(file, contents))).toContain(index);
  expect(reads.get(index)).toBeNull();
});

test("platform helper bytes invalidate cached discovery without changing the Git subject", () => {
  const f = fixture();
  const workflow = f.writablePath(".github/workflows/platform-tests.yml");
  let workflowText = readFileSync(workflow, "utf8");
  const anchor = "      - name: Platform tests\n";
  expect(workflowText).toContain(anchor);
  const runStart = workflowText.indexOf("        run: |", workflowText.indexOf(anchor));
  expect(runStart).toBeGreaterThan(0);
  const runEnd = runStart + "        run: |\n".length;
  workflowText = `${workflowText.slice(0, runEnd)}          bash scripts/ignored-platform-helper.sh\n${workflowText.slice(runEnd)}`;
  writeFileSync(workflow, workflowText);
  const helper = f.writablePath("scripts/ignored-platform-helper.sh");
  writeFileSync(helper, "#!/bin/sh\nexit 0\n");
  mkdirSync(f.writablePath(".git/info"), { recursive: true });
  writeFileSync(f.writablePath(".git/info/exclude"), "scripts/ignored-platform-helper.sh\n");
  f.git("add", ".github/workflows/platform-tests.yml");
  f.git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "platform helper baseline");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, "example.ts", "export const value = 2;\n");
  commit(f);
  const closure = spyOn(platformScopeModule, "executedPathGroups");
  let first: ReturnType<typeof gatePlan>;
  try {
    first = gatePlan(f.dir, { profile: "pre-push" }, f.env);
    expect(closure).toHaveBeenCalledTimes(1);
    expect(first.changedPaths).toEqual(["example.ts"]);
    expect(names(first)).not.toContain("Linux tests");
    const admitted = gatePlan(f.dir, { profile: "pre-push" }, f.env, process.execPath, first.planId);
    expect(admitted.planId).toBe(first.planId);
    expect(admitted.checks).toEqual(first.checks);
    expect(closure).toHaveBeenCalledTimes(1);
  } finally { closure.mockRestore(); }

  writeFileSync(helper, '#!/bin/sh\nbun "../example.ts"\n');
  const entries = workflowEntries(readFileSync(workflow, "utf8"));
  expect(entries).toContain("scripts/ignored-platform-helper.sh");
  expect(executedPaths(f.dir, entries)).toContain("example.ts");
  const after = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  expect(after.subject).toBe(first.subject);
  expect(after.base).toBe(first.base);
  expect(after.changedPaths).toEqual(first.changedPaths);
  expect(names(after)).toContain("Linux backend");
  expect(names(after)).toContain("Linux tests");
  expect(after.planId).not.toBe(first.planId);
});

test.skipIf(process.platform !== "linux")("an ignored helper in a new directory invalidates a plan handoff", () => {
  const f = fixture();
  const helper = "scripts/ignored-platform-directory/entry.sh";
  const workflow = f.writablePath(".github/workflows/platform-tests.yml");
  writeFileSync(workflow, readFileSync(workflow, "utf8") + `\n# ${helper}\n`);
  mkdirSync(f.writablePath(".git/info"), { recursive: true });
  writeFileSync(f.writablePath(".git/info/exclude"), "scripts/ignored-platform-directory/\n");
  commit(f);
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, "example.ts"); commit(f);
  const request = { profile: "pre-push" } as const;
  const parent = gatePlan(f.dir, request, f.env);
  expect(names(parent)).not.toContain("Linux tests");
  write(f, helper, '#!/bin/sh\nbun "../../example.ts"\n');
  expect(f.git("status", "--porcelain").toString()).toBe("");
  const admitted = gatePlan(f.dir, request, f.env, process.execPath, parent.planId);
  expect(admitted.changedPaths).toEqual(parent.changedPaths);
  expect(admitted.planId).not.toBe(parent.planId);
  expect(names(admitted).filter(name => name.startsWith("Linux"))).toEqual(linux);
});

test.skipIf(process.platform !== "linux").each(["helper", "missing helper", "workflow"])("a changed %s cannot hand off stale Linux discovery", input => {
  const f = fixture();
  const workflowFile = ".github/workflows/platform-tests.yml";
  const workflow = f.writablePath(workflowFile);
  const helper = "scripts/ignored-platform-helper.sh";
  const source = readFileSync(workflow, "utf8");
  const anchor = "      - name: Platform tests\n";
  const start = source.indexOf("        run: |", source.indexOf(anchor)) + "        run: |\n".length;
  const withEntry = (file: string) => `${source.slice(0, start)}          bash ${file}\n${source.slice(start)}`;
  writeFileSync(workflow, withEntry(helper));
  if (input !== "missing helper") write(f, helper, "#!/bin/sh\nexit 0\n");
  mkdirSync(f.writablePath(".git/info"), { recursive: true });
  writeFileSync(f.writablePath(".git/info/exclude"), `${helper}\n`);
  write(f, "scripts/plan-target.ts"); commit(f);
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, "scripts/plan-target.ts", "export const value = 2;\n"); commit(f);
  // Keep the Git subject and changed paths stable during the workflow swap.
  if (input === "workflow") f.git("update-index", "--assume-unchanged", workflowFile);
  const changedPath = input === "workflow" ? workflow : f.writablePath(helper);
  const digest = gateCache.fileFingerprint;
  let changed = false;
  const spy = spyOn(gateCache, "fileFingerprint").mockImplementation(file => {
    // Swap synchronously at the first filesystem digest after traversal
    // captured this path, before that digest can reach the handoff.
    if (!changed && file === changedPath) {
      changed = true;
      writeFileSync(file, input === "workflow" ? withEntry("scripts/plan-target.ts") : '#!/bin/sh\nbun "./plan-target.ts"\n');
    }
    return digest(file);
  });
  const request = { profile: "pre-push" } as const;
  let parent: ReturnType<typeof gatePlan> | undefined;
  try {
    try { parent = gatePlan(f.dir, request, f.env); }
    catch (error) { expect(String(error)).toContain("retry required"); }
  } finally { spy.mockRestore(); }
  expect(changed).toBeTrue();
  const admitted = gatePlan(f.dir, request, f.env, process.execPath, parent?.planId);
  expect(names(admitted).filter(name => name.startsWith("Linux"))).toEqual(linux);
});

test("privacy helper bytes invalidate a warm selection and preserve its privacy self-test", () => {
  const f = fixture();
  write(f, "scripts/privacy-fixture.test.ts", "import './ignored-privacy-helper';\n");
  write(f, "scripts/ignored-privacy-helper.ts", "export const value = 1;\n");
  write(f, "src/privacy-target.ts", "export const value = 1;\n");
  mkdirSync(f.writablePath(".git/info"), { recursive: true });
  writeFileSync(f.writablePath(".git/info/exclude"), "scripts/ignored-privacy-helper.ts\n");
  f.git("add", "scripts/privacy-fixture.test.ts");
  f.git("commit", "--quiet", "-m", "privacy closure baseline");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, "src/privacy-target.ts", "export const value = 2;\n");
  commit(f);
  const first = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  expect(names(first)).not.toContain("touched tests");
  writeFileSync(f.writablePath("scripts/ignored-privacy-helper.ts"), "import '../src/privacy-target.ts';\n");
  const warm = gatePlan(f.dir, { profile: "pre-push" }, f.env);
  const fresh = gatePlan(f.dir, { profile: "pre-push" }, f.env, process.execPath, "forced-fresh");
  expect(names(warm)).toContain("touched tests");
  expect(warm.checks.find(check => check.step.name === "touched tests")?.files).toContain("scripts/privacy-fixture.test.ts");
  expect(warm.planId).not.toBe(first.planId);
  expect(warm.planId).toBe(fresh.planId);
  expect(names(warm)).toEqual(names(fresh));
});

test("batch resolution selection works without the platform workflow", () => {
  const f = fixture();
  write(f, "src/example.ts", "export const value = 1;\n");
  const base = commit(f);
  write(f, "src/example.ts", "export const value = 2;\n");
  write(f, "src/example.test.ts", "test('native case', () => {});\n");
  const head = commit(f);
  rmSync(f.writablePath(".github/workflows/platform-tests.yml"));
  const batch = gatePlan(f.dir, { profile: "batch", base, subject: head }, f.env);
  expect(names(batch)).toEqual(["dependencies", "tsc", "eslint", "tests", "privacy"]);
  expect(batch.checks.find(check => check.step.name === "tests")?.step.command)
    .toEqual(["bun", "test", "./src/example.test.ts"]);
});

test("reviewed batch graph runs its full trusted scan before the reviewed test comparisons", () => {
  const f = fixture();
  write(f, "src/example.ts", "export const value = 1;\n");
  const base = commit(f);
  write(f, "src/example.ts", "export const value = 2;\n");
  write(f, "src/example.test.ts", "test('native case', () => {});\n");
  const head = commit(f);
  const plan = gatePlan(f.dir, { profile: "batch", base, reviewed: [{ number: 17, base, head }] }, f.env);
  expect(names(plan)).toEqual(["dependencies", "tsc", "eslint", "privacy", "reviewed detectors", "test attribution"]);
  expect(plan.checks.map(check => [check.step.name, check.after])).toEqual([
    ["dependencies", []], ["tsc", ["dependencies"]], ["eslint", ["tsc"]], ["privacy", ["eslint"]],
    ["reviewed detectors", ["privacy"]], ["test attribution", ["reviewed detectors"]],
  ]);
  expect(plan.checks.find(check => check.step.name === "privacy")?.step.command)
    .toEqual(["bun", "scripts/privacy-publication-gate.ts", "--base", base, "--require-known-values", "--check-commits"]);
  const dispatched = plan.checks.filter(check => !["reviewed detectors", "test attribution"].includes(check.step.name))
    .map(check => check.step.name);
  expect(dispatched).toEqual(["dependencies", "tsc", "eslint", "privacy"]);
  expect(plan.checks.find(check => check.step.name === "reviewed detectors")?.after).toEqual(["privacy"]);
  expect(plan.detectors?.native.map(test => test.file)).toEqual(["src/example.test.ts"]);
  expect(plan.detectors?.reviewed.map(row => row.head.map(test => test.file))).toEqual([["src/example.test.ts"]]);
});

test("reviewed browser selection is recorded separately for runnable and excluded profiles", () => {
  const f = fixture();
  const base = f.git("rev-parse", "HEAD").toString().trim();
  write(f, "src/example.browser.test.tsx", "test('browser case', () => {});\n");
  const head = commit(f);
  const reviewed = [{ number: 17, base, head }];
  const skipped = gatePlan(f.dir, { profile: "batch", base, reviewed, detectorBrowser: false }, f.env).detectors!;
  const included = gatePlan(f.dir, { profile: "batch", base, reviewed, detectorBrowser: true }, f.env).detectors!;
  expect(skipped.browser).toBe(false);
  expect(skipped.reviewed[0]?.head).toEqual([]);
  expect(skipped.excluded.reviewed[0]?.head.map(entry => entry.file)).toEqual(["src/example.browser.test.tsx"]);
  expect(Object.isFrozen(skipped.excluded.reviewed[0]?.head)).toBe(true);
  expect(Object.isFrozen(skipped.excluded.reviewed)).toBe(true);
  expect(included.browser).toBe(true);
  expect(included.reviewed[0]?.head.map(entry => entry.file)).toEqual(["src/example.browser.test.tsx"]);
  expect(included.excluded.reviewed[0]?.head).toEqual([]);
});

test("image and host obligations match and name different compiler observations", () => {
  const f = fixture();
  mkdirSync(f.writablePath("node_modules/typescript/bin"), { recursive: true });
  writeFileSync(f.writablePath("node_modules/typescript/package.json"), '{"name":"typescript"}\n');
  writeFileSync(f.writablePath("node_modules/typescript/bin/tsc"), "#!/usr/bin/env node\n// compiler first\n");
  write(f, "example.ts");
  commit(f);
  const which = Bun.which;
  const tool = spyOn(Bun, "which").mockImplementation((name, options) =>
    ["bun", "bunx"].includes(name) ? `/usr/local/bin/${name}` : which(name, options));
  try {
    const request = { profile: "pre-push" } as const;
    const host = gatePlan(f.dir, request, f.env, "/usr/local/bin/bun");
    const image = gatePlan(f.dir, request, f.env, "/usr/local/bin/bun-container", host.planId);
    expect(image.checks.map(check => [check.step.name, check.after, check.files]))
      .toEqual(host.checks.map(check => [check.step.name, check.after, check.files]));
    const compiler = (plan: typeof host) => plan.checks.find(check => check.step.name === "types")!;
    expect(compiler(host).step.command).toEqual(["bunx", "tsc", "--noEmit"]);
    expect(compiler(image).step.command).toEqual(["node", "node_modules/typescript/bin/tsc", "--noEmit"]);
    expect(compiler(image).checkKey).not.toBe(compiler(host).checkKey);
    expect(image.planId).not.toBe(host.planId);
    writeFileSync(f.writablePath("node_modules/typescript/bin/tsc"), "#!/usr/bin/env node\n// compiler second\n");
    const replaced = gatePlan(f.dir, request, f.env, "/usr/local/bin/bun-container");
    expect(compiler(replaced).checkKey).not.toBe(compiler(image).checkKey);
    expect(replaced.checks.map(check => check.step.name)).toEqual(image.checks.map(check => check.step.name));
  } finally { tool.mockRestore(); }
});

test.skipIf(process.platform !== "linux").each([
  { entry: "check-step", change: false, large: false, verdict: "reuses the selection in the admitted worker" },
  { entry: "pre-push", change: false, large: false, verdict: "reuses the selection in the admitted worker" },
  { entry: "pre-push", change: true, large: false, verdict: "rebuilds when an ignored discovery input changes" },
  { entry: "pre-push", change: false, large: true, verdict: "reuses a large selection in the admitted worker" },
])("$entry discovers once before admission and $verdict", async ({ entry, change, large }) => {
  const f = fixture();
  const preload = f.writablePath(".git/trace-discovery.ts");
  const traces = f.writablePath(".git/traversals.jsonl");
  const processes = f.writablePath(".git/processes.jsonl");
  const helper = "scripts/discovery-probe.sh";
  const helperPath = f.writablePath(helper);
  const gateSlot = f.writablePath("scripts/gate-slot.sh");
  writeFileSync(gateSlot, readFileSync(gateSlot, "utf8").replace("run() {\n",
    'run() {\n  export LC_CTYPE="${LC_CTYPE:-C.UTF-8}"\n'));
  writeFileSync(preload, `
    import fs from "node:fs";
    const entry = process.argv[1]?.endsWith("/local-gate.ts");
    if (entry) {
      const phase = process.argv.includes("--admitted") ? "admitted"
        : process.env.LLV_GATE_SANDBOX_RECORD ? "owned" : "parent";
      const locale = process.env.LC_CTYPE ?? null;
      fs.appendFileSync(${JSON.stringify(processes)}, JSON.stringify({ phase, locale }) + "\\n");
      if (phase === "admitted" && ${change}) {
        fs.writeFileSync(${JSON.stringify(helperPath)}, '#!/bin/sh\\nbun "../example.ts"\\n');
      }
      const read = fs.readFileSync;
      fs.readFileSync = (...args) => {
        if (args[0] === ${JSON.stringify(helperPath)}) {
          // The traversal reads the entry. Digest verification also reads it
          // in the fixed planner and is counted separately by its stack.
          if (new Error().stack.includes("ci-platform-scope.ts")) {
            fs.appendFileSync(${JSON.stringify(traces)}, JSON.stringify(phase) + "\\n");
          }
        }
        return read(...args);
      };
    }
  `);
  const workflow = f.writablePath(".github/workflows/platform-tests.yml");
  const entries = [helper];
  if (large) {
    // The repeated directory alone exceeds one MiB in a flat list of
    // discovery inputs. Privacy and platform also reach the same helper.
    const directory = `scripts/${"discovery-candidates-".repeat(5)}`;
    for (let index = 0; index < 12_000; index++) entries.push(`${directory}/input-${index}.sh`);
    write(f, "scripts/privacy-shared-discovery.test.ts", `import "./discovery-probe.sh";\n`);
  }
  writeFileSync(workflow, readFileSync(workflow, "utf8") + entries.map(file => `\n# ${file}`).join("") + "\n");
  mkdirSync(f.writablePath(".git/info"), { recursive: true });
  writeFileSync(f.writablePath(".git/info/exclude"), `${helper}\n`);
  write(f, helper, "#!/bin/sh\nexit 0\n");
  commit(f);
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(f, "example.ts"); commit(f);
  const env: NodeJS.ProcessEnv = { ...f.env, LANG: "C", BUN_OPTIONS: `--preload=${preload}` };
  // Exercise the hook's own bootstrap rather than the test runner's owner.
  delete env.LLV_GATE_SANDBOX_RECORD;
  delete env.LC_ALL;
  delete env.LC_CTYPE;
  const args = entry === "check-step" ? [entry, "types"] : [entry];
  const stage = Bun.spawn([process.execPath, "scripts/local-gate.ts", ...args], {
    cwd: f.dir, env, stderr: "pipe", timeout: 25_000,
  });
  const [code, stderr] = await Promise.all([stage.exited, new Response(stage.stderr).text()]);
  const observed = readFileSync(processes, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(observed[0]).toEqual({ phase: "parent", locale: null });
  expect(observed.at(-1)).toEqual({ phase: "admitted", locale: "C.UTF-8" });
  expect(readFileSync(traces, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual(change ? ["parent", "admitted"] : ["parent"]);
  if (change) {
    expect(code, stderr).not.toBe(0);
    expect(stderr).toContain("selection is outside the current publication plan");
    expect(stderr).not.toContain("pre-push: types");
    return;
  }
  expect(code, stderr).toBe(0);
  if (large) {
    const cache = f.writablePath(".git/delegatus-gate/plans");
    const records = readdirSync(cache).map(file => statSync(path.join(cache, file)).size);
    expect(records.length).toBeGreaterThan(0);
    expect(Math.max(...records)).toBeLessThanOrEqual(1024 * 1024);
  }
  expect(f.calls().map(call => call.args[0])).toContain("tsc");
  if (entry === "pre-push") expect(f.calls().map(call => call.args[0])).toContain("scripts/privacy-publication-gate.ts");
}, 35_000);

test("an admitted publication refuses a forged subset on reentry", () => {
  const f = fixture();
  write(f, "example.ts"); commit(f);
  const valid = spawnSync("bash", [".githooks/pre-push"], { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 25_000 });
  expect(valid.status, valid.stderr).toBe(0);
  const before = f.calls().length;
  const forged = spawnSync(process.execPath, ["scripts/local-gate.ts", "pre-push", "--admitted"], {
    cwd: f.dir, env: { ...f.env, LLV_GATE_PLAN_HANDOFF: JSON.stringify({ version: 1, planId: "a".repeat(64), steps: ["types"] }) },
    encoding: "utf8", timeout: 10_000,
  });
  expect(forged.status).not.toBe(0);
  expect(forged.stderr).toContain("selection is outside");
  expect(f.calls()).toHaveLength(before);
}, 40_000);
