import { checkTestEntry, finishFixtures, isolated, prepareFixtures, restartIsolatedTest } from "./scripts/isolated-environment";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach } from "bun:test";

import { spawn } from "node:child_process";

checkTestEntry("test preload");
restartIsolatedTest();
const { claimTestTempRoot } = await import("./src/lib/tempDirs");
const { beginTestChildOwnership } = await import("./src/lib/testing/testChildren");
const { captureProcessIdentity } = await import("./src/lib/processIdentity");
const { setHeadlessSpawnForTests } = await import("./src/lib/runtime/agentSignalSandbox");
const { darwinProcessArgv } = await import("./src/lib/proc/darwinArgv");
const { windowsBackend } = await import("./src/lib/proc/windows");
const { admitTestProcess } = await import("./scripts/check-admission");
const { homeKeys, accountAliasKeys, isolateHomes } = await import("./scripts/check-test-home");

// Some readers have no home override (Codex auth, transcript defaults, legacy
// migrations). Bun caches os.homedir() at startup, so changing HOME here cannot
// isolate those readers. Re-enter once with a private startup home as well.
function testArguments(): string[] {
  // Bun's JS argv drops test flags. Use the existing native argument readers
  // to retain filters, repeats, timeouts and arguments containing spaces.
  const argv = process.platform === "linux"
    ? fs.readFileSync("/proc/self/cmdline", "utf8").split("\0").filter(Boolean)
    : process.platform === "darwin" ? darwinProcessArgv(process.pid) : windowsBackend.readArgv(process.pid);
  if (!argv?.length) throw new Error("test preload could not read its original command line");
  return argv;
}
function ownedTestCommand() {
  return [process.execPath,
    path.resolve(import.meta.dir, "scripts/owned-runner.ts"), ...(process.platform === "linux" ? [] : ["--portable"]), ...testArguments()];
}
if (process.env.LLV_TEST_STARTUP_HOME !== os.homedir()) {
  // Keep the child's temp parent: nesting its repetition root under this
  // startup root makes Chromium's SingletonSocket exceed the Unix path limit.
  const env = { ...process.env };
  const startup = claimTestTempRoot();
  try {
    isolateHomes(startup.root, env);
    env.LLV_TEST_STARTUP_HOME = env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
    env.LLV_OWNED_RUN_PARENT_IDENTITY = JSON.stringify(captureProcessIdentity(process.pid));
    const command = ownedTestCommand();
    const runner = Bun.spawn(command, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    const terminate = () => runner.kill("SIGTERM");
    const interrupt = () => runner.kill("SIGINT");
    process.on("SIGTERM", terminate);
    process.on("SIGINT", interrupt);
    try { process.exitCode = await runner.exited; }
    finally { process.off("SIGTERM", terminate); process.off("SIGINT", interrupt); }
  } finally { startup.release(); }
  process.exit(process.exitCode);
}

// Each Linux test runner enters its own service when a manager is available.
// A nested runner cannot reuse its parent's admission. Without a manager the
// owned runner binds portable admission to the command PID and warns about
// polling limits. Re-enter before modules load, preserving Bun's command line.
const admitted = Boolean(process.env.LLV_CHECK_BROKER ?? process.env.DELEGATUS_CHECK_BROKER) && (process.platform !== "linux"
  || Number(process.env.LLV_PORTABLE_TEST_RUNNER_PID) === process.pid
  || (Number(process.env.LLV_OWNED_TEST_RUNNER_PID) === process.pid
    && fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").some(line => line === `0::${process.env.LLV_OWNED_TEST_RUN_CGROUP}`)));
if (!admitted) {
  const runner = Bun.spawn(ownedTestCommand(), {
    env: { ...process.env, LLV_OWNED_RUN_PARENT_IDENTITY: JSON.stringify(captureProcessIdentity(process.pid)) },
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  process.on("SIGTERM", () => runner.kill("SIGTERM"));
  process.on("SIGINT", () => runner.kill("SIGINT"));
  process.exit(await runner.exited);
}

// Each actual test process spends one machine permit, including comparator
// branch/base runs and children of an already admitted gate. No inherited
// lease can bypass it. Hold through all repetitions and asynchronous cleanup;
// the next waiter reclaims the row once this exact process has exited.
await admitTestProcess();
checkTestEntry("test imports");

// Bun preserves an ambient NODE_ENV. Pin the test runtime before JSX modules load.
Object.assign(process.env, { NODE_ENV: "test" });

// DOM nodes print as one line, so a failed element comparison stays a failure (#2182).
await import("./src/test-helpers/domInspect");

/*
 * One temp root per file repetition, removed after its children finish (#1957).
 *
 * Every temp directory a test makes afterwards goes inside it, whatever its
 * prefix and however it imported `mkdtemp` (see `src/lib/tempDirs.ts`), so a
 * suite that forgets its own cleanup no longer leaves anything behind. Before
 * this, 1050 `llv-test-state-*` roots and some 5000 other test directories
 * filled the workstation's disk.
 *
 * The removal is a global `afterAll`, because Bun's test runner exits without
 * emitting `exit` or `beforeExit`. A run that is killed leaves its root, named
 * with an owned prefix, and the Viewer's sweeper removes it once it is stale.
 */
// A launch's hooksPath outranks fixture config, and its forge shim can
// delegate to a fixture's Git wrapper and recurse. Drop launch bindings
// before test modules load, including the task database a gate waited on.
// The gate has already claimed its CPU slot; fixtures get their own bindings.
// Keep newly generated guards in this run too.
if (process.env.PATH) process.env.PATH = process.env.PATH.split(path.delimiter)
  .filter(directory => !/[/\\]delegatus[/\\]agent-(?:git-hooks|forge)[/\\]/.test(directory)).join(path.delimiter);
for (const key of Object.keys(process.env)) {
  if (/^GIT_(?:CONFIG(?:_|$)|DIR$|WORK_TREE$|COMMON_DIR$|INDEX_FILE$|OBJECT_DIRECTORY$|ALTERNATE_OBJECT_DIRECTORIES$|IMPLICIT_WORK_TREE$|GRAFT_FILE$|NO_REPLACE_OBJECTS$|REPLACE_REF_BASE$|PREFIX$|SHALLOW_FILE$)/.test(key)
    || /^LLV_(?:AGENT_GIT_GUARD_DIR|AGENT_GIT_ORIGINAL_HOOKS|AGENT_FORGE_(?:DIR|REPOSITORIES|AUDIT_FILE)|REPOSITORY_PUBLICATION_IDENTITY|STAGE_GIT_RECEIPT|STAGE_GIT_WORKTREE|GATE_CPU_PRIORITY_SOURCE|GATE_PUSH_HEAD|GATE_LANE_ID|GATE_STAGE_ID|GATE_CLOUD_CONFIG|GATE_STATE_DIR)$/.test(key)) delete process.env[key];
}
// Fixture repositories own their heads and settings. An enclosing publication's
// Cloud endpoint and selectors must not reach them; Cloud tests opt in explicitly.
process.env.LLV_GATE_EXECUTION = "local";
process.env.GIT_CONFIG_NOSYSTEM = "1";

/*
 * Test-suite guard: force an isolated LLV_STATE_DIR before ANY module loads.
 *
 * Several state modules bake their file path at import time
 * (`const FLOWS_FILE = statePath("flows.json")`), so a test that isolates the
 * state dir at its own top only wins if it is the first to import that module.
 * In a full `bun test` run the import order is not guaranteed — another test
 * file can load the store first with LLV_STATE_DIR unset, baking the path to
 * the user's REAL `~/.config/agent-log-viewer/state`, and a later
 * `saveFlows(...)` then clobbers real flows. Running this preload first pins the
 * state dir to a throwaway temp dir before imports, so no test can ever
 * write the user's real viewer state. A test that wants its own isolated dir
 * still overrides this value itself.
 */
const isolatedKeys = [...homeKeys, ...accountAliasKeys, "TMPDIR", "GIT_CONFIG_GLOBAL", "GIT_TEMPLATE_DIR", "LLV_STATE_DIR", "LLV_FIXTURE_PARENT_IDENTITY", "LLV_TEST_STARTUP_HOME"] as const;
const inherited = Object.fromEntries(isolatedKeys.map(key => [key, process.env[key]]));
let run: ReturnType<typeof claimTestTempRoot> | undefined;
let releaseChildren: (() => Promise<void>) | undefined;
async function beginRepetition() {
  run = claimTestTempRoot();
  // Bun caches os.homedir() at process start. Pin account and CLI overrides
  // too, including inherited ones, before a resolver or scanner can load.
  isolateHomes(run.root, process.env);
  // Children inheriting this home already start isolated. A fixture changing
  // its launch home invalidates this binding and re-enters the preload above.
  process.env.LLV_TEST_STARTUP_HOME = process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
  process.env.GIT_CONFIG_GLOBAL = path.join(process.env.HOME!, ".gitconfig");
  // `git init` must never copy a template hook pointing outside this root.
  process.env.GIT_TEMPLATE_DIR = path.join(run.root, "git-template");
  fs.mkdirSync(process.env.GIT_TEMPLATE_DIR, { recursive: true, mode: 0o700 });
  if (!process.env.LLV_STATE_DIR) {
    process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(run.root, "llv-test-state-"));
  }
  const guardian = prepareFixtures(run.root);
  try {
    releaseChildren = await beginTestChildOwnership(run.root, guardian);
  } catch (error) {
    run.release();
    if (!isolated) throw error;
    console.error("isolated fixture guardian refused");
    process.exit(69);
  }
  finishFixtures();
}
// Install before module evaluation too: fixtures may spawn at top level.
await beginRepetition();
// This fixture reaches memory state while importing. Load it only after the
// private state and temp roots exist, so that import belongs to cleanup too.
const { beginCodexFeatureFixture } = await import("./src/lib/agent/codexSpawnPolicyTestFixtures");
// Fake launchers share an inventory; native policy tests restore this default.
beginCodexFeatureFixture();
setHeadlessSpawnForTests(spawn);
beforeAll(async () => { if (!run) await beginRepetition(); });
// The browser downloads a dialog when it is first opened. A suite finds every
// one its modules name already there; `onDemand.dom.test.tsx` covers the wait.
beforeEach((await import("./src/lib/client/part")).loadPartsEagerlyForTests());
// Ownership teardown drains recorded processes and waits for its guardian,
// which together outlast Bun's five-second default hook timeout.
afterAll(async () => {
  try { await releaseChildren?.(); }
  finally {
    run?.release();
    run = undefined;
    releaseChildren = undefined;
    for (const key of isolatedKeys) {
      if (inherited[key] === undefined) delete process.env[key];
      else process.env[key] = inherited[key];
    }
  }
}, 30_000);

/*
 * CPU placement and CPU-pressure admission act on the live user manager and
 * read the machine's pressure. A test that exercises them passes its own env
 * and slices; no test process configures a live slice or waits on load. The
 * folded `LLV_` names are the ones every entry point leaves behind
 * (bin/envAlias.mjs), so a fold later in the run cannot turn this back on.
 */
for (const name of ["AGENT_CPU", "CPU_PRESSURE"]) {
  delete process.env[`DELEGATUS_${name}`];
  process.env[`LLV_${name}`] = "off";
}
finishFixtures(true);
