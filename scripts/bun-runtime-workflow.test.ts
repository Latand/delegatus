import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { SUPPORTED_CODEX_VERSIONS } from "../src/lib/accounts/codexVersions";
import {
  CHROME_SOCKET_SUFFIX_BYTES, UNIX_SOCKET_PATH_BYTES, browserDriverEnvironment, browserDrivers, omitRequiredOwnerTests,
  packShards, parseArguments, planShards, selectPullRequestTests, shardRunnerCap, shortBrowserTemp,
} from "./ci-pr-tests";
import { comparisonPhaseBudgetMs } from "./local-gate-tests";
import { batchTests, discover } from "./gate-plan";
import { nativeBatches, nativeShard, parseNativeArguments } from "./verify-native-codex-runtime";
import { isolatedEnvironment } from "./local-gate";
import { pullRequestHistory } from "./pull-request-base.fixture";
import { evaluateExpression, laneGuarded } from "./workflow-lane-guard.fixture";

/* The job in `bun-runtime.yml` is the answer to "nobody here can reproduce
   that": it runs the runtime verification at the pull request's own commit so
   the evidence has a SHA on it. A job that runs those checks and then does not
   care what they said would be worse than no job, because it produces the
   artefact a reviewer asked for without the substance. That property is what
   this file holds. */

const repositoryRoot = path.join(import.meta.dir, "..");
const workflowSource = fs.readFileSync(
  path.join(repositoryRoot, ".github", "workflows", "bun-runtime.yml"),
  "utf8",
);
const dockerfile = fs.readFileSync(path.join(repositoryRoot, "Dockerfile"), "utf8");

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: unknown;
  with?: Record<string, string>;
  env?: Record<string, string>;
}

type WorkflowJob = { if?: string; env?: Record<string, string>; needs?: string[]; name?: string; outputs?: Record<string, string>; strategy?: { "max-parallel"?: number; matrix: { repetition?: number[]; codex?: string; shard?: number[] | string; driver?: string[] } }; steps: WorkflowStep[] };
const workflow = Bun.YAML.parse(workflowSource) as { jobs: Record<string, WorkflowJob> };
// The build job and the runtime checks that need no build.
const steps = workflow.jobs["bun-runtime"].steps;
const controlSteps = workflow.jobs["runtime-controls"].steps;
const prSteps = workflow.jobs["pull-request-tests"].steps;
const fetchBase = prSteps.findIndex(step => step.name === "Fetch the pull request's merge base");
const scripts = steps.map((step) => step.run ?? "");
const controlScripts = controlSteps.map((step) => step.run ?? "");
const builtChecks = steps.find(step => step.name === "Verify the built Viewer and its package")!;
const runtimeGate = workflow.jobs["runtime-gate"];

test("dispatch preserves both runtime verification processes", () => {
  // The Viewer half: the compiled server runtimes load, and the served build
  // answers 200. The host half: a completed succession, endpoints held.
  expect(builtChecks.run).toContain("bun scripts/verify-viewer-runtime.ts\n");
  // The Codex socket transport writes a masked frame from the built Viewer.
  expect(builtChecks.run).toContain("bun scripts/verify-viewer-runtime.ts --codex-socket");
  expect(steps.findIndex(step => step.name === "Build the Viewer")).toBeLessThan(steps.indexOf(builtChecks));
  // The host runs from source, beside the build.
  expect(controlScripts).toContain("bun scripts/verify-runtime-host.ts");
  expect(scripts).toContain('npm pack --pack-destination "$RUNNER_TEMP"');
});

test("the local gate keeps running the tests of both hosted runtime jobs", () => {
  const runtime = discover(repositoryRoot, "HEAD", ["Dockerfile"]);
  for (const file of [
    "scripts/bun-runtime-workflow.test.ts", "src/runtime-host/hostRehearsalRun.test.ts",
    "src/lib/runtime/claudeStreamBrokerHost.nativeQueue.test.ts", "src/runtime-host/candidateLiveHandoff.test.ts",
    "src/lib/agent/spawnCommand.cleaner.test.ts", "src/lib/mcp/answerSizes.test.ts", "scripts/capture-readme-media.test.ts",
  ]) expect(runtime.runtimeTests).toContain(file);
});

test("only a pull request's build leaves its type pass to the required typecheck, which types Next's routes", () => {
  const build = steps.find(step => step.name === "Build the Viewer")!;
  const value = (event: string) => new Function("github", `return ${build.env!.LLV_NEXT_BUILD_TYPES!.slice(3, -2).replaceAll("==", "===")}`)({ event_name: event });
  expect(value("pull_request")).toBe("off");
  for (const event of ["push", "schedule", "workflow_dispatch"]) expect(value(event)).toBe("");
  const typecheck = (Bun.YAML.parse(fs.readFileSync(path.join(repositoryRoot, ".github/workflows/memory-selection.yml"), "utf8")) as
    { jobs: Record<string, WorkflowJob> }).jobs.typecheck!.steps;
  const generate = typecheck.findIndex(step => step.run === "bunx next typegen");
  expect(generate).toBeGreaterThan(typecheck.findIndex(step => step.run === "node scripts/ci-install.mjs"));
  expect(typecheck.findIndex(step => step.run === "bunx tsc --noEmit")).toBeGreaterThan(generate);
});

test("the runtime build can reuse a matching compiler cache and has no fallback across source changes", () => {
  const cache = steps.find(step => step.with?.path === ".next/cache")?.with;
  expect(cache?.key).toContain("hashFiles('src/**'");
  expect(cache?.["restore-keys"]).toBeUndefined();
});

test("no step can fail without failing the job", () => {
  for (const step of [...steps, ...controlSteps]) {
    expect(step["continue-on-error"]).toBeUndefined();
    // A conditional step is a step that can decline to run, and a check that
    // did not run reports nothing while the job still reports success.
    expect(step.if).toBeUndefined();
  }
  for (const script of [...scripts, ...controlScripts]) {
    for (const swallow of ["|| true", "|| echo", "set +e", "continue-on-error"]) {
      expect(script).not.toContain(swallow);
    }
    // The pinned-interpreter and pin-resolution steps are pipelines, where a
    // failure in any but the last command is invisible without `pipefail`.
    if (script.includes("|")) expect(script).toContain("set -euo pipefail");
  }
});

test("the interpreter under test is the pin the image ships, not a version written here", () => {
  for (const job of [steps, controlSteps]) {
    expect(job.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"))?.with?.["bun-version"]).toBe("${{ steps.pin.outputs.version }}");
    expect(job.find(step => step.name === "Require the pinned interpreter")?.env?.EXPECTED_BUN).toBe("${{ steps.pin.outputs.version }}");
  }
  // The Dockerfile's three pins agree — `dockerfile-permissions.test.ts` holds
  // that — so resolving them here is what makes a future move self-verifying.
  expect(workflowSource).toContain("npm install -g bun@[0-9]+\\.[0-9]+\\.[0-9]+");
  expect(dockerfile).toContain("npm install -g bun@");
});

test("the job proves its own checks can go red, and does not only report that they went green", () => {
  // The tests that hold both verdicts — an empty target list is a failure, and
  // every way the rehearsal can be let down produces `ok: false` — run in this
  // job, at the same commit, rather than in a suite no workflow invokes.
  const held = controlScripts.find((script) => script.includes("bun scripts/ci-test.ts")) ?? "";
  for (const file of [
    "scripts/bun-runtime-workflow.test.ts",
    "scripts/verify-viewer-runtime.test.ts",
    "src/runtime-host/hostRehearsal.test.ts",
  ]) {
    expect(held).toContain(file);
  }

  // And end to end on the runner: each half is handed a subject that does not
  // hold. What makes these controls rather than ceremony is that a check which
  // stays green against one of them fails the job, so the refusals are named.
  expect(controlScripts.some(script => script.includes("bun scripts/verify-bun-runtime-controls.ts"))).toBeTrue();
  const control = fs.readFileSync(path.join(repositoryRoot, "scripts/verify-bun-runtime-controls.ts"), "utf8");
  expect(control).toContain("app-page.runtime.prod.js");
  expect(control).toContain("LLV_RUNTIME_HOST_REHEARSAL_ROOT");
  for (const refusal of [
    "Viewer check passed with no build present",
    "Viewer check did not reject and name the unloadable",
    "runtime-host rehearsal did not report a failed verdict",
  ]) {
    expect(control).toContain(refusal);
  }
});

test("the job runs at the pull request's own commit", () => {
  for (const job of ["bun-runtime", "runtime-controls", "native-codex-runtime", "native-codex-latest"]) {
    const checkout = workflow.jobs[job]!.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.ref).toContain("github.event.pull_request.head.sha");
  }
  expect(prSteps.find(step => step.uses?.startsWith("actions/checkout@"))?.with?.ref)
    .toContain("github.event.pull_request.head.sha");
  expect(fetchBase).toBeGreaterThanOrEqual(0);
  expect(prSteps.findIndex(step => step.run?.includes("bun scripts/ci-pr-tests.ts"))).toBeGreaterThan(fetchBase);
});

test("the native queue campaign is manual-only and exercises twenty cases per supported CLI", () => {
  const campaign = workflow.jobs["native-queue-campaign"];
  expect(campaign.if).toBe(laneGuarded("github.event_name == 'workflow_dispatch' && inputs.native_queue_campaign"));
  expect(campaign.strategy?.matrix.repetition).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  expect(campaign.strategy?.matrix.codex).toBe("${{ fromJSON(needs.codex-versions.outputs.versions) }}");
  const run = campaign.steps.find(step => step.name === "Exercise cold resume and native queue dispatch")!.run!;
  expect(run).toContain("bun scripts/ci-test.ts src/lib/runtime/nativeQueueHost.integration.test.ts");
  expect(run).toContain("NATIVE_CODEX_QUEUE_TEST_BINARY=");
  expect(run).toContain("grep -q '1 pass'");
  expect(run).toContain("set -euo pipefail");
  expect(workflow.jobs["bun-runtime"].if).toBe(laneGuarded("github.event_name != 'workflow_dispatch' || !inputs.native_queue_campaign"));
});

/** A GitHub expression evaluated with the workflow's own boolean, string and
 * comparison operators, as the condition text appears in the workflow. */
function evaluate(expression: string, context: { event: string; base?: string; head?: string; campaign?: boolean }) {
  return evaluateExpression(expression, {
    github: { event_name: context.event, base_ref: context.base ?? "", head_ref: context.head ?? "" },
    inputs: { native_queue_campaign: context.campaign ?? false },
  });
}

test("the native Codex window resolves the latest three reviewed pins at the proposed commit", () => {
  const resolver = workflow.jobs["codex-versions"];
  expect(resolver.needs).toBeUndefined();
  expect(resolver.steps.find(step => step.uses?.startsWith("actions/checkout@"))?.with?.ref)
    .toBe("${{ github.event.pull_request.head.sha || github.sha }}");
  expect(resolver.outputs?.versions).toBe("${{ steps.versions.outputs.versions }}");
  for (const name of ["native-codex-runtime", "native-queue-campaign"]) {
    const job = workflow.jobs[name];
    expect(job.needs).toEqual(["codex-versions"]);
  }
  // An ordinary PR's native shards wait for no other job.
  expect(workflow.jobs["native-codex-latest"]!.needs).toBeUndefined();
  const step = resolver.steps.find(step => (step as WorkflowStep & { id?: string }).id === "versions")!;
  expect(step.if).toBeUndefined();
  expect(step["continue-on-error"]).toBeUndefined();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-matrix-"));
  try {
    const output = path.join(root, "output");
    const run = Bun.spawnSync(["bash", "-c", step.run!], {
      cwd: repositoryRoot, env: { ...process.env, GITHUB_OUTPUT: output }, timeout: 5000,
    });
    expect(run.exitCode).toBe(0);
    const values = Object.fromEntries(fs.readFileSync(output, "utf8").trim().split("\n").map(line => {
      const split = line.indexOf("=");
      return [line.slice(0, split), line.slice(split + 1)];
    }));
    const versions = JSON.parse(values.versions!);
    expect(versions).toEqual(SUPPORTED_CODEX_VERSIONS);
    expect(versions).toHaveLength(3);

    // A failed selection cannot publish a successful empty matrix.
    const bin = path.join(root, "bin"); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "bun"), "#!/bin/sh\nexit 23\n", { mode: 0o755 });
    fs.rmSync(output);
    const failed = Bun.spawnSync([Bun.which("bash")!, "-c", step.run!], {
      cwd: repositoryRoot, env: { ...process.env, PATH: bin, GITHUB_OUTPUT: output }, timeout: 5000,
    });
    expect(failed.exitCode).toBe(23);
    expect(fs.readFileSync(output, "utf8")).toBe("");

    // The ordinary PR's own resolver reads the newest pin and refuses a failed read.
    const latest = workflow.jobs["native-codex-latest"]!.steps.find(step => step.name === "Resolve the newest reviewed Codex pin")!;
    const own = Bun.spawnSync(["bash", "-c", latest.run!], {
      cwd: repositoryRoot, env: { ...process.env, GITHUB_OUTPUT: output }, timeout: 5000,
    });
    expect(own.exitCode).toBe(0);
    expect(fs.readFileSync(output, "utf8").trim()).toBe(`version=${SUPPORTED_CODEX_VERSIONS[0]}`);
    fs.rmSync(output);
    const refused = Bun.spawnSync([Bun.which("bash")!, "-c", latest.run!], {
      cwd: repositoryRoot, env: { ...process.env, PATH: bin, GITHUB_OUTPUT: output }, timeout: 5000,
    });
    expect(refused.exitCode).not.toBe(0);
    expect(fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "").toBe("");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("supported Codex CLIs run the full native contracts at the proposed commit, three shards per pin", () => {
  for (const name of ["native-codex-runtime", "native-codex-latest"]) {
    const job = workflow.jobs[name]!;
    expect(job.strategy?.matrix.shard).toEqual([1, 2, 3]);
    expect(job.steps.find(step => step.uses?.startsWith("oven-sh/setup-bun@"))?.with?.["bun-version"])
      .toBe("${{ steps.pin.outputs.version }}");
    const interpreter = job.steps.find(step => step.name === "Require the pinned interpreter");
    expect(interpreter?.env?.EXPECTED_BUN).toBe("${{ steps.pin.outputs.version }}");
    expect(interpreter?.run).toContain('actual="$(bun --version)"');
    expect(interpreter?.run).toContain('if [[ "$actual" != "$EXPECTED_BUN" ]]');
    expect(interpreter?.run).toContain("exit 1");
    const verify = job.steps.find(step => step.run?.includes("bun scripts/verify-native-codex-runtime.ts"))!;
    expect(verify.run).not.toContain("--steering-only");
    expect(verify.run).toContain('--shard "$SHARD"');
    expect(verify.env?.SHARD).toBe("${{ matrix.shard }}/3");
    for (const step of job.steps) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
      for (const swallow of ["|| true", "set +e"]) expect(step.run ?? "").not.toContain(swallow);
    }
  }
  expect(workflow.jobs["native-codex-runtime"]!.steps.some(step => step.run?.includes("@openai/codex@${{ matrix.codex }}"))).toBeTrue();
  expect(workflow.jobs["native-codex-latest"]!.steps.some(step => step.run?.includes("@openai/codex@${{ steps.codex.outputs.version }}"))).toBeTrue();
});

test("three native shards run every selected file exactly once, balanced by hosted time", () => {
  const files = nativeBatches().flat();
  const plan = [0, 1, 2].map(index => nativeShard(files, index, 3));
  expect(plan.flat().sort()).toEqual([...files].sort());
  // The heaviest files land on different shards.
  const heavy = ["src/lib/runtime/claudeStreamBrokerHost.test.ts", "src/lib/runtime/nativeQueueHost.integration.test.ts",
    "src/lib/runtime/codexAppServerHost.test.ts"];
  expect(heavy.map(file => plan.findIndex(shard => shard.includes(file))).sort()).toEqual([0, 1, 2]);
  // Input order is kept, and one shard is the whole selection.
  for (const shard of plan) expect(shard).toEqual(files.filter(file => shard.includes(file)));
  expect(nativeShard(files, 0, 1)).toEqual(files);
  for (const selection of ["--engine-only", "--shared-only"] as const) {
    const chosen = nativeBatches(selection).flat();
    expect([0, 1, 2].flatMap(index => nativeShard(chosen, index, 3)).sort()).toEqual([...chosen].sort());
  }
  expect(() => nativeShard(files, 3, 3)).toThrow("Invalid native shard 4/3");
  expect(parseNativeArguments(["/bin/codex", "--shard", "2/3"])).toEqual({ binary: "/bin/codex", selection: undefined, shard: { index: 1, count: 3 } });
  expect(parseNativeArguments(["--shared-only"])).toEqual({ binary: undefined, selection: "--shared-only", shard: { index: 0, count: 1 } });
  expect(parseNativeArguments(["/bin/codex", "--engine-only"])).toEqual({ binary: "/bin/codex", selection: "--engine-only", shard: { index: 0, count: 1 } });
  for (const invalid of [["/bin/codex", "--shard"], ["/bin/codex", "--shard", "4/3"], ["/bin/codex", "--shard", "0/3"]]) {
    expect(() => parseNativeArguments(invalid)).toThrow("--shard");
  }
});

test.each([
  ["pull_request", "main", "pipeline/runtime-fix", false],
  ["pull_request", "main", "batch/runtime", true],
  ["pull_request", "main", "BATCH/runtime", true],
  ["pull_request", "main", "batch-like/runtime", false],
  ["pull_request", "other", "batch/runtime", false],
  ["schedule", "", "", true],
  ["push", "", "", true],
  ["workflow_dispatch", "", "", true],
] as const)("native contracts for %s %s <- %s run the full window: %s", (event, base, head, full) => {
  const context = { event, base, head };
  expect(evaluate(workflow.jobs["codex-versions"]!.if!, context)).toBe(full);
  expect(evaluate(workflow.jobs["native-codex-runtime"]!.if!, context)).toBe(full);
  expect(evaluate(workflow.jobs["native-codex-latest"]!.if!, context)).toBe(!full);
  // The gate requires the native job that ran.
  expect(evaluate(runtimeGate.steps[0]!.env!.NATIVE_WINDOW!, context)).toBe(full ? "1" : "0");
  // The manual queue campaign keeps its own resolver and skips the runtime jobs.
  if (event === "workflow_dispatch") {
    expect(evaluate(workflow.jobs["codex-versions"]!.if!, { ...context, campaign: true })).toBeTrue();
    for (const job of ["native-codex-runtime", "runtime-controls", "bun-runtime"]) {
      expect(evaluate(workflow.jobs[job]!.if!, { ...context, campaign: true })).toBeFalse();
    }
  }
});

test("runtime CI checks main pushes and nightly runs as well as PRs and dispatch", () => {
  const triggers = Bun.YAML.parse(workflowSource) as { on: Record<string, unknown> };
  expect(Object.keys(triggers.on)).toEqual(["pull_request", "push", "schedule", "workflow_dispatch"]);
  expect(triggers.on.push).toEqual({ branches: ["main"] });
  expect(triggers.on.pull_request).toEqual({ branches: ["main"] });
  expect(triggers.on.schedule).toEqual([{ cron: "17 3 * * *" }]);
});

test("runtime CI requires installed-package MCP and audio smoke after prepack", () => {
  expect(steps.indexOf(builtChecks)).toBeGreaterThan(steps.findIndex(step => step.name === "Build the Viewer"));
  expect(builtChecks.run).toContain("bash scripts/gate-slot.sh bun scripts/npm-package-smoke.mjs --mcp-assets");
  expect(builtChecks.run).toContain("set -euo pipefail");
  expect(builtChecks.if).toBeUndefined();
  expect(builtChecks["continue-on-error"]).toBeUndefined();
});


test("one stable runtime context receives the PR selection and every runtime job", () => {
  expect(runtimeGate.needs).toEqual(["runtime-controls", "bun-runtime", "native-codex-runtime", "native-codex-latest", "pull-request-plan", "pull-request-tests"]);
  expect(runtimeGate.if).toBe(laneGuarded("always() && (github.event_name != 'workflow_dispatch' || !inputs.native_queue_campaign)"));
  expect(workflow.jobs["runtime-controls"]!.if).toBe(workflow.jobs["bun-runtime"]!.if);
  expect([...scripts, ...controlScripts].join("\n").match(/bun scripts\/build-mcp\.ts/g)).toBeNull();
  // The checks that need no build do not wait for it.
  expect(workflow.jobs["runtime-controls"]!.needs).toBeUndefined();
  expect(controlSteps.some(step => step.name?.startsWith("Enforce MCP"))).toBeTrue();
  const readmeRules = controlSteps.find(step => step.run?.includes("scripts/capture-readme-media.test.ts"));
  expect(readmeRules?.run).toContain('CHROME_BIN="$(command -v google-chrome)"');
  expect(readmeRules?.env?.LLV_STATE_DIR).toBe("${{ runner.temp }}/readme-rules-state");
  expect(scripts.join("\n")).not.toContain("capture-readme-media.test.ts");
  const shards = workflow.jobs["pull-request-tests"]!;
  const planner = workflow.jobs["pull-request-plan"]!;
  expect(planner.if).toBe(laneGuarded("github.event_name == 'pull_request'"));
  // The plan alone resolves the base; the checkout, its fetch and the pin are shared.
  expect([planner.steps[0], ...planner.steps.slice(2, 4)]).toEqual(prSteps.slice(0, 3));
  expect(planner.steps[4]!.with?.["bun-version"]).toBe("${{ steps.pin.outputs.version }}");
  expect(planner.steps.at(-1)).toMatchObject({ id: "plan" });
  expect(planner.outputs?.shards).toBe("${{ steps.plan.outputs.shards }}");
  expect(shards.needs).toEqual(["pull-request-plan"]);
  expect(shards.strategy?.matrix.shard).toBe("${{ fromJSON(needs.pull-request-plan.outputs.shards) }}");
  expect(shards.strategy?.["max-parallel"]).toBe(26);
  expect(runtimeGate.steps[0]!.env).toMatchObject({
    PR_PLAN_RESULT: "${{ needs.pull-request-plan.result }}",
    PR_SHARDS: "${{ needs.pull-request-plan.outputs.shards }}",
    PR_TEST_RESULT: "${{ needs.pull-request-tests.result }}",
  });
  expect(prSteps.at(-1)!.env?.SHARD).toBe("${{ matrix.shard }}/${{ strategy.job-total }}");
  expect(prSteps.at(-1)!.run).toContain('--shard "$SHARD"');
});

test("browser drivers never start on a pull request and run one named driver by dispatch", () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    expect(JSON.stringify(job.steps)).not.toContain("--browser");
    expect(name).not.toContain("browser");
  }
  const browserWorkflow = Bun.YAML.parse(fs.readFileSync(path.join(repositoryRoot, ".github/workflows/browser-drivers.yml"), "utf8")) as {
    on: Record<string, { inputs: Record<string, { options?: string[]; default?: string }> }>; jobs: Record<string, WorkflowJob & { "timeout-minutes": number }>;
  };
  expect(Object.keys(browserWorkflow.on)).toEqual(["workflow_dispatch"]);
  expect(browserWorkflow.on.workflow_dispatch!.inputs.driver!.options).toEqual(browserDrivers.map(driver => driver.file));
  const job = browserWorkflow.jobs["browser-driver"]!;
  // The owned budget ends the driver with a verdict before the job limit.
  expect(Number(browserWorkflow.on.workflow_dispatch!.inputs.budget_minutes!.default)).toBeLessThan(job["timeout-minutes"]);
  const run = job.steps.at(-1)!;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "browser-dispatch-"));
  try {
    const bin = path.join(root, "bin"); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "bun"), '#!/bin/bash\nprintf "%s\\n" "$@" > "$ARGS"\n', { mode: 0o755 });
    for (const tests of ["", "board timeline"]) {
      const args = path.join(root, "args");
      const result = Bun.spawnSync(["bash", "-c", run.run!], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ARGS: args,
        DRIVER_HEAD: "a".repeat(40), DRIVER_BASE: "b".repeat(40), DRIVER: browserDrivers[0]!.file, TESTS: tests, BUDGET: "170" } });
      expect(result.exitCode).toBe(0);
      const passed = fs.readFileSync(args, "utf8").trim().split("\n");
      expect(parseArguments(passed.slice(1))).toEqual({ head: "a".repeat(40), base: "b".repeat(40), browser: browserDrivers[0]!.file,
        budgetMinutes: 170, ...(tests ? { tests } : {}) });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a dispatched driver gets its base revision, the isolation smoke cell and a short Chrome temp root", () => {
  const isolated: NodeJS.ProcessEnv = { NODE_ENV: "test", HOME: "/tmp/home", TMPDIR: "/tmp/deep/isolated/tmpdir" };
  for (const driver of browserDrivers) {
    const env = browserDriverEnvironment(driver, "b".repeat(40), "/usr/bin/google-chrome", isolated, "/tmp/prc-AbCdEf", "/tmp/evidence");
    expect(env[driver.flag]).toBe("1");
    expect(env.LLV_HISTORY_BASE).toBe("b".repeat(40));
    expect(env.ISOLATION_MODE).toBe("smoke");
    for (const key of ["TMPDIR", "CLAUDE_CODE_TMPDIR", "LLV_CHROME_TMPDIR"]) expect(env[key]).toBe("/tmp/prc-AbCdEf");
    expect(env.LLV_TEST_STARTUP_HOME).toBe("/tmp/home");
  }
  // A measurement that brings its own mode keeps it.
  expect(browserDriverEnvironment(browserDrivers[0]!, "b".repeat(40), "/c", { ...isolated, ISOLATION_MODE: "structure" }, "/t", "/e").ISOLATION_MODE)
    .toBe("structure");
});

test("engine shards leave capacity for restart children and respect smaller limits", () => {
  const files = ["src/lib/pipelines/engine.terminalBudget.test.ts", "src/lib/pipelines/store.test.ts"];
  expect(shardRunnerCap(files, "4")).toBe(2);
  expect(shardRunnerCap(files, "1")).toBe(1);
  expect(shardRunnerCap(files.slice(1), "4")).toBe(4);
  expect(() => shardRunnerCap(files, "0")).toThrow();
});

test("PR test shards cover every selected file once and spread comparator fixtures first", () => {
  const files = [
    "scripts/local-gate-tests.test.ts", "scripts/local-gate-tests.recovery.test.ts",
    "scripts/local-gate-tests.baseline.test.ts", "scripts/local-gate-tests.retry.test.ts",
    "src/lib/scanner/describe.test.ts", "src/lib/proc/index.test.ts", "bin/bind-guard.test.ts",
  ];
  const plan = packShards(files, 4);
  expect(plan.flatMap(shard => shard.files).sort()).toEqual([...files].sort());
  expect(plan.map(shard => shard.files.filter(file => file.startsWith("scripts/local-gate-tests")).length)).toEqual([1, 1, 1, 1]);
  expect(packShards([...files, ...files].reverse(), 4)).toEqual(plan);
  expect(packShards(files, 1)[0]!.files.sort()).toEqual([...files].sort());
  expect(() => packShards(files, 0)).toThrow("Invalid shard count");
});

test("even an empty selection emits a job and a large diff keeps all 26", () => {
  expect(planShards([], 0)).toEqual([{ files: [], seconds: 0 }]);
  const files = Array.from({ length: 72 }, (_, i) => `ordinary.${i}.test.ts`);
  expect(planShards(files, 150)).toHaveLength(6);
  expect(planShards(files.slice(0, 1), 151)).toHaveLength(26);
});

test("engine work expands a small diff and reserves time for the last worker and nested files", () => {
  const engine = (name: string) => `src/lib/pipelines/engine.${name}.test.ts`;
  const files = Array.from({ length: 72 }, (_, i) => engine(`new.${i}`));
  const plan = planShards(files, 1);
  expect(plan).toHaveLength(15);
  expect(plan.flatMap(shard => shard.files).sort()).toEqual([...files].sort());
  for (const shard of plan) expect(shard.seconds * 1000).toBeLessThanOrEqual(0.6 * comparisonPhaseBudgetMs(shard.files.length));
  expect(packShards([engine("cloud.continuation"), engine("accountGuard"), engine("fencedMessage")], 1)[0]!.seconds)
    .toBe(270 + 200 / 2 + 50);
  const heavy = ["cloud.continuation", "providerBudgetChains.part2", "proactive"].map(engine);
  const balanced = packShards([...heavy, engine("historyWrites"), engine("capacity")], 3);
  expect(balanced.map(shard => shard.files[0])).toEqual(heavy);
  expect(planShards(Array.from({ length: 200 }, (_, i) => engine(`future.${i}`)), 1)).toHaveLength(26);
});

test("the head estimate waits for both engine slots before each nested file in path order", () => {
  const engine = (name: string) => `src/lib/pipelines/engine.${name}.test.ts`;
  const rest = ["deliveryConfirmation", "mechanicalRecovery.launch",
    "publicationLanguage", "restoreContinuation", "routing", "succession.part2"];
  const estimate = (first: string) => packShards([first, ...rest].map(engine).reverse(), 1)[0]!.seconds;
  // Lifecycle shares the first wave with delivery confirmation. The deadline
  // fixture reserves both slots for its child, so confirmation takes another 10s.
  expect(estimate("cloud.lifecycle")).toBe(165 + 41 + 167 + 118 + 96);
  expect(estimate("cloud.deadline")).toBe(146 + 10 + 41 + 167 + 118 + 96);
});

test("an ordinary file queued behind a nested reservation runs before the next nested file", () => {
  const files = ["controllerSnapshot", "mechanicalRecovery.authority", "mechanicalRecovery.launch",
    "ports", "providerBudgetPoolOutput.part2"].map(name => `src/lib/pipelines/engine.${name}.test.ts`);
  expect(packShards(files, 1)[0]!.seconds).toBe(11 + 90 + 155 + 41 + 25);
});

test("idle time at nested files pushes a six-shard plan past the head target", () => {
  const files = Array.from({ length: 6 }, (_, i) => [
    "a", "b", "c", "scripts/local-gate.sample", "src/lib/pipelines/engine.new",
    "src/lib/pipelines/engine.rolePrivacyEffects.part90", "x", "y", "z",
  ].map(prefix => `${prefix}${i}.test.ts`)).flat();
  // The packing weight is 540. The three short files on each end need two waves.
  expect(packShards(files, 6).map(shard => shard.seconds)).toEqual(Array(6).fill(40 + 120 + 180 + 180 + 40));
  expect(planShards(files, 1)).toHaveLength(7);
});

test("PR test arguments select one shard or one browser driver", () => {
  const head = "a".repeat(40), base = "b".repeat(40);
  const driver = browserDrivers[0]!.file;
  expect(parseArguments([head, base, "--plan", "151"])).toEqual({ head, base, changedFiles: 151 });
  expect(parseArguments([head, base])).toEqual({ head, base, shard: { index: 0, count: 1 } });
  expect(parseArguments([head, base, "--shard", "3/4"])).toEqual({ head, base, shard: { index: 2, count: 4 } });
  expect(parseArguments([head, base, "--browser", driver])).toEqual({ head, base, browser: driver, budgetMinutes: 55 });
  expect(parseArguments([head, base, "--browser", driver, "--tests", "a|b", "--budget-minutes", "90"]))
    .toEqual({ head, base, browser: driver, tests: "a|b", budgetMinutes: 90 });
  for (const invalid of [[head], [head, base, "--plan"], [head, base, "--plan", "invalid"],
    [head, base, "--shard"], [head, base, "--shard", "1/27"], [head, base, "--shard", "5/4"], [head, base, "--shard", "0/4"],
    [head, base, "--shard", "1/4", "extra"], [head, base, "--other", "1"], [head, base, "--browser", driver, "--tests"],
    [head, base, "--browser", driver, "--budget-minutes", "0"], [head, base, "--browser", driver, "--tests", "a", "--tests", "b"],
    [head, base, "--browser", driver, "--other", "1"]]) {
    expect(() => parseArguments(invalid)).toThrow("usage:");
  }
});

test.skipIf(process.platform === "win32")("a browser driver's temp root leaves room for Chrome's singleton socket", () => {
  // The hosted job leaves TMPDIR unset, so its OS temp root is /tmp. The test
  // preload gives this process a deeper one, so name the hosted parent.
  const root = shortBrowserTemp("/tmp");
  try {
    expect(path.dirname(root)).toBe("/tmp");
    const socket = path.join(root, "llv-test-run-AbCdEf", "delegatus-local-gate-AbCdEf", "com.google.Chrome.AbCdEf", "SingletonSocket");
    expect(Buffer.byteLength(socket) - Buffer.byteLength(root)).toBe(CHROME_SOCKET_SUFFIX_BYTES);
    expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(UNIX_SOCKET_PATH_BYTES);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  const deep = fs.mkdtempSync(path.join(os.tmpdir(), "x".repeat(40)));
  try {
    expect(() => shortBrowserTemp(deep)).toThrow("leaves no room for Chrome's singleton socket");
    expect(fs.readdirSync(deep)).toEqual([]);
  } finally { fs.rmSync(deep, { recursive: true, force: true }); }
});

test("scoped PR tests leave exact-head coverage to existing required owners", () => {
  const selected = [
    "scripts/bun-runtime-workflow.test.ts",
    "scripts/privacy-publication-gate.test.ts",
    "src/lib/pipelines/engine.test.ts",
  ];
  expect(omitRequiredOwnerTests(selected, true)).toEqual(["src/lib/pipelines/engine.test.ts"]);
  expect(omitRequiredOwnerTests(selected, false)).toEqual([
    "scripts/privacy-publication-gate.test.ts",
    "src/lib/pipelines/engine.test.ts",
  ]);
});

const runtimeVerdicts = ["success", "failure", "cancelled", "skipped", ""];
type GateResults = { controls: string; bun: string; codex: string; latest: string; plan: string; selection: string };
const gateVariables = { controls: "CONTROLS_RESULT", bun: "BUN_RESULT", codex: "CODEX_RESULT", latest: "CODEX_LATEST_RESULT", plan: "PR_PLAN_RESULT", selection: "PR_TEST_RESULT" } as const;
function runtimeGateExit(event: string, window: "0" | "1", results: GateResults, shards = "[1,2]") {
  const env: Record<string, string | undefined> = { ...process.env, GITHUB_EVENT_NAME: event, NATIVE_WINDOW: window, PR_SHARDS: shards };
  for (const [key, name] of Object.entries(gateVariables)) env[name] = results[key as keyof GateResults];
  return Bun.spawnSync(["bash", "-c", runtimeGate.steps[0]!.run!], { env }).exitCode;
}
const allSucceeded: GateResults = { controls: "success", bun: "success", codex: "success", latest: "success", plan: "success", selection: "success" };

test.each(Object.keys(gateVariables).flatMap(job => runtimeVerdicts.map(verdict => [job, verdict] as const)))(
  "runtime gate verdict when %s is %j", (job, verdict) => {
    const results = { ...allSucceeded, [job]: verdict };
    for (const [event, window] of [["pull_request", "0"], ["pull_request", "1"], ["push", "1"], ["schedule", "1"]] as const) {
      // The gate requires the native job that this event runs and ignores the other one.
      const required = ["controls", "bun", window === "1" ? "codex" : "latest", ...(event === "pull_request" ? ["plan", "selection"] : [])];
      expect(runtimeGateExit(event, window, results)).toBe(required.includes(job) && verdict !== "success" ? 1 : 0);
    }
  },
);

test.each(["", "[]", "{", "null", "{}", "[0]", "[1,1]", "[1,3]", '["1"]', "[1] [2]",
  JSON.stringify(Array.from({ length: 27 }, (_, i) => i + 1))])(
  "runtime gate refuses missing or malformed shard output %j even with successful jobs", shards => {
    expect(runtimeGateExit("pull_request", "0", allSucceeded, shards)).toBe(1);
    expect(runtimeGateExit("push", "1", allSucceeded, shards)).toBe(0);
  },
);

test.skipIf(process.env.LLV_PR_CI_CONTROL !== "1")("required PR selection distinguishes new, reproducible and incomplete test results", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pr-verdict-"));
  try {
    const env = isolatedEnvironment(path.join(scratch, "env"), process.env);
    Object.assign(env, {
      GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
      GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      LLV_GATE_TEST_RUNNERS: "4", LLV_GATE_LOCK_DIR: path.join(scratch, "locks"),
    });
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
      { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
    const origin = path.join(scratch, "fixture");
    const engine = "src/lib/pipelines/engine.ts";
    const exact = "src/lib/pipelines/engine.test.ts";
    const sibling = "src/lib/pipelines/engine.cpuAdmissionPolling.test.ts";
    fs.mkdirSync(path.join(origin, path.dirname(engine)), { recursive: true });
    fs.mkdirSync(path.join(origin, ".github/workflows"), { recursive: true });
    for (const name of ["bun-runtime.yml", "platform-tests.yml"]) {
      const file = path.join(".github/workflows", name);
      fs.copyFileSync(path.join(repositoryRoot, file), path.join(origin, file));
    }
    fs.writeFileSync(path.join(origin, exact), `
      import { test, expect } from "bun:test";
      import { admitted } from "./engine";
      test("engine exposes an admission decision", () => expect(typeof admitted).toBe("boolean"));
    `);
    fs.writeFileSync(path.join(origin, sibling), `
      import { test, expect } from "bun:test";
      import { admitted, finish } from "./engine";
      test("known baseline failure", () => expect(false).toBe(true));
      test("produce a complete observation", () => { if (!finish) process.exit(0); });
      test("new engine regression", () => expect(admitted).toBe(true));
    `);
    git(origin, "init");
    const commit = (admitted: boolean, label: string, finish = true) => {
      fs.writeFileSync(path.join(origin, engine), `export const admitted = ${admitted}; export const finish = ${finish}; // ${label}\n`);
      git(origin, "add", ".");
      git(origin, "commit", "-m", label);
      return git(origin, "rev-parse", "HEAD");
    };
    const base = commit(true, "baseline");
    const ready = commit(true, "ready");
    const regression = commit(false, "regression");
    const incompleteBase = commit(true, "incomplete baseline", false);
    const incomplete = commit(true, "incomplete head", false);
    const samples = [
      { head: ready, mergeBase: base, expected: 0, evidence: /PRE-EXISTING .*known baseline failure/ },
      { head: regression, mergeBase: base, expected: 1, evidence: /NEW .*new engine regression/ },
      { head: incomplete, mergeBase: incompleteBase, expected: 1, evidence: /Incomplete test coverage/ },
    ];
    for (const { head, mergeBase, expected, evidence } of samples) {
      const checkout = fs.mkdtempSync(path.join(scratch, "head-"));
      git(checkout, "init");
      git(checkout, "remote", "add", "origin", origin);
      git(checkout, "fetch", "--depth=1", "origin", head);
      git(checkout, "checkout", "--detach", head);
      // Run the real shallow fetch and pin.
      execFileSync("bash", ["-c", prSteps[fetchBase]!.run!], {
        cwd: checkout, stdio: "pipe", env: { ...env, PR_HEAD_SHA: head, PR_MERGE_BASE: mergeBase },
      });
      expect(git(checkout, "rev-parse", "refs/heads/pipeline-test-base")).toBe(mergeBase);
      const exists = (file: string) => fs.existsSync(path.join(checkout, file));
      expect(git(checkout, "diff", "--name-only", mergeBase, head)).toBe(engine);
      expect(batchTests([engine], exists, false)).toEqual([exact]);
      expect(selectPullRequestTests(checkout, head, mergeBase)).toEqual({ touched: [sibling, exact], linux: [] });
      const matrix = path.join(scratch, head + ".matrix");
      const script = path.join(repositoryRoot, "scripts/ci-pr-tests.ts");
      const planning = Bun.spawnSync([process.execPath, "--no-install", script, head, mergeBase, "--plan", "1"],
        { cwd: checkout, env: { ...env, GITHUB_OUTPUT: matrix, GITHUB_STEP_SUMMARY: undefined } });
      expect(planning.exitCode, planning.stderr.toString()).toBe(0);
      const outputLine = fs.readFileSync(matrix, "utf8").trim();
      expect(outputLine).toBe("shards=[1,2]");
      expect(runtimeGateExit("pull_request", "0", allSucceeded, outputLine.slice("shards=".length))).toBe(0);
      const result = Bun.spawnSync([process.execPath, script, head, mergeBase],
        { cwd: checkout, env: { ...env, CI: "true", GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: undefined }, timeout: 60_000 });
      const output = result.stdout.toString() + result.stderr.toString();
      expect(result.exitCode, output).toBe(expected);
      expect(output).toMatch(evidence);
      if (head !== incomplete) expect(output).toMatch(/PRE-EXISTING .*known baseline failure/);
      if (head !== regression) expect(output).not.toMatch(/^NEW /m);
      expect(runtimeGateExit("pull_request", "0", { ...allSucceeded, codex: "skipped", selection: expected ? "failure" : "success" })).toBe(expected);
      console.log(`PR control ${head}: exact=1 hosted=2, selection exit=${expected}, runtime-gate exit=${expected}`);
      console.log(output.split("\n").filter(line => /^(?:NEW |PRE-EXISTING |Incomplete test coverage)/.test(line)).join("\n"));
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 210_000);

const engineFile = "src/lib/pipelines/engine.ts";
const engineTest = (name: string) => `src/lib/pipelines/engine.${name}.test.ts`;
const engineCase = (name: string, body: string) => `
  import { test, expect } from "bun:test";
  import { admitted } from "./engine";
  test(${JSON.stringify(name)}, () => ${body});
`;
/** A branch opened at an old main that the event still records. Main then
 * changed a source file and gained a failing engine test, and the branch
 * merged it. The plan and shard steps of the workflow run on top of it. */
function stalePullRequest(scratch: string) {
  const history = pullRequestHistory(scratch, {
    recorded: {
      ...Object.fromEntries([".github/workflows/bun-runtime.yml", ".github/workflows/platform-tests.yml"]
        .map(file => [file, fs.readFileSync(path.join(repositoryRoot, file), "utf8")])),
      [engineFile]: "export const admitted = true;\n",
      [engineTest("old")]: engineCase("old engine case", "expect(admitted).toBe(true)"),
      "src/lib/other.ts": "export const other = 1;\n",
      "src/lib/other.test.ts": 'import { test, expect } from "bun:test";\ntest("other", () => expect(1).toBe(1));\n',
    },
    main: {
      "src/lib/other.ts": "export const other = 2;\n",
      [engineTest("fromMain")]: engineCase("failure main already has", "expect(admitted).toBe(1 as never)"),
    },
    branch: { [engineFile]: "export const admitted = true; // branch\n" },
  });
  // The fixture tree has no scripts; the real selector runs from this checkout.
  history.script("bun", `#!/bin/bash
args=()
for arg in "$@"; do [[ "$arg" != scripts/ci-pr-tests.ts ]] || arg=${JSON.stringify(path.join(repositoryRoot, "scripts/ci-pr-tests.ts"))}; args+=("$arg"); done
exec ${JSON.stringify(process.execPath)} "\${args[@]}"
`);
  const planner = workflow.jobs["pull-request-plan"]!;
  const plan = (cwd: string, event = history.event()) => {
    let env: Record<string, string> = {}, output: Record<string, string> = {}, text = "";
    for (const step of planner.steps.filter(step => step.run && step.name !== "Resolve the image's Bun pin")) {
      const result = history.runStep(step, cwd, { event, token: "fixture" }, env);
      env = { ...env, ...result.env }; output = { ...output, ...result.output }; text += result.text;
      if (result.exit !== 0) return { exit: result.exit, env, output, text };
    }
    return { exit: 0, env, output, text };
  };
  const shard = (cwd: string, outputs: Record<string, string>, event = history.event(), extra: Record<string, string> = {}) => {
    const job = workflow.jobs["pull-request-tests"]!;
    const needs = { "pull-request-plan": { result: "success", outputs } };
    let env: Record<string, string> = { ...extra, SHARD: "1/1", ...Object.fromEntries(Object.entries(job.env ?? {})
      .map(([key, value]) => [key, String(evaluateExpression(value, { github: {}, needs }) ?? "")])) };
    let text = "";
    for (const step of [prSteps[fetchBase]!, prSteps.at(-1)!]) {
      const result = history.runStep(step, cwd, { event, token: "fixture" }, env, needs);
      env = { ...env, ...result.env }; text += result.text;
      if (result.exit !== 0) return { exit: result.exit, text };
    }
    return { exit: 0, text };
  };
  return { ...history, plan, shard };
}

test("the plan compares with the current base branch, and the event's old base chooses nothing", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pr-stale-plan-"));
  try {
    const f = stalePullRequest(scratch);
    const checkout = f.checkout("plan", f.head);
    for (const recorded of [f.recorded, f.head, ""]) {
      const planned = f.plan(checkout, f.event({ recorded }));
      expect(planned.exit, planned.text).toBe(0);
      expect(planned.env.PR_MERGE_BASE).toBe(f.merged);
      // The event says 2,228 changed files; one file differs from main.
      expect(planned.output).toEqual({ merge_base: f.merged, shards: "[1,2]" });
    }
    expect(f.git(checkout, "rev-parse", "refs/heads/pipeline-test-base")).toBe(f.merged);
    expect(selectPullRequestTests(checkout, f.head, f.merged)).toEqual({ touched: [engineTest("fromMain"), engineTest("old")], linux: [] });
    // The old base also selected what only main had changed.
    f.git(checkout, "fetch", "-q", "--depth=1", "origin", f.recorded);
    expect(selectPullRequestTests(checkout, f.head, f.recorded).touched).toContain("src/lib/other.test.ts");
    // A real difference above 150 files still gets every shard.
    const wide = f.commit("topic", Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`docs/${i}.md`, "x\n"])));
    const large = f.plan(f.checkout("wide", wide), f.event({ head: wide }));
    expect(JSON.parse(large.output.shards!), large.text).toHaveLength(26);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}, 60_000);

test("a base that cannot be read, or a head already in the base branch, fails the plan and the shard", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pr-stale-base-"));
  try {
    const f = stalePullRequest(scratch);
    const checkout = f.checkout("head", f.head);
    const refused = (planned: ReturnType<typeof f.plan>) => {
      expect(planned.exit).not.toBe(0);
      expect(planned.output).toEqual({});
    };
    refused(f.plan(checkout, f.event({ ref: "missing" })));
    refused(f.plan(checkout, f.event({ ref: "" })));
    const landed = f.plan(f.checkout("landed", f.merged), f.event({ head: f.merged }));
    refused(landed);
    expect(landed.text).toContain("already in main");
    // The comparison answers, but the commit cannot be fetched.
    for (const merge_base of ["", "not-a-commit", "0".repeat(40)]) {
      const result = f.shard(checkout, { merge_base });
      expect(result.exit).not.toBe(0);
      expect(result.text).not.toContain("Pull request test selection");
    }
    // An API that answers with something other than a commit, or fails.
    for (const body of ["echo '{}'", "exit 1"]) {
      f.script("gh", `#!/bin/bash\n${body}\n`);
      refused(f.plan(checkout));
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}, 60_000);

test.skipIf(process.env.LLV_PR_CI_CONTROL !== "1")("a branch that merged a newer main answers only for its own failures, also when main moves during the run", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pr-stale-verdict-"));
  try {
    const f = stalePullRequest(scratch);
    const env = isolatedEnvironment(path.join(scratch, "env"), f.env);
    const extra = Object.fromEntries(Object.entries({ ...env, LLV_GATE_LOCK_DIR: path.join(scratch, "locks"), CI: "true", GITHUB_ACTIONS: "true" })
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0] !== "PATH"));
    const broken = f.commit("topic", {
      [engineFile]: "export const admitted = false;\n",
      [engineTest("added")]: engineCase("failure in the branch's own file", "expect(1).toBe(2)"),
    });
    for (const [name, head] of [["clean", f.head], ["broken", broken]] as const) {
      const event = f.event({ head });
      const planned = f.plan(f.checkout(`${name}-plan`, head), event);
      expect(planned.exit, planned.text).toBe(0);
      // Main moves after the plan, and now contains what the branch changed.
      f.commit("main", { [engineFile]: `export const admitted = false; // ${name}\n` });
      const result = f.shard(f.checkout(`${name}-shard`, head), planned.output, event, extra);
      const lines = result.text.split("\n").filter(line => /^(?:NEW |PRE-EXISTING )/.test(line));
      console.log(`Stale base control ${name}: exit ${result.exit}\n${lines.join("\n")}`);
      expect(result.text).toContain(`merge base \`${f.merged}\``);
      expect(lines.some(line => /^PRE-EXISTING .*failure main already has/.test(line)), result.text).toBeTrue();
      const introduced = lines.filter(line => line.startsWith("NEW ")).join("\n");
      if (name === "clean") expect(introduced).toBe("");
      else {
        expect(introduced).toContain("old engine case");
        expect(introduced).toContain("failure in the branch's own file");
        expect(introduced).not.toContain("failure main already has");
      }
      expect(result.exit, result.text).toBe(name === "clean" ? 0 : 1);
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}, 210_000);

test("parallel runtime controls require both processes to finish successfully", () => {
  const script = controlScripts.find(script => script.includes("controls_pid="))!;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-pair-"));
  try {
    const bin = path.join(root, "bin"); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "bun"), `#!/bin/bash
set -eu
if [[ "$1" == scripts/ci-test.ts ]]; then
  touch "$RUNNER_TEMP/held-ready"
  for attempt in {1..100}; do [[ -f "$RUNNER_TEMP/controls-ready" ]] && break; sleep 0.01; done
  test -f "$RUNNER_TEMP/controls-ready"
  exit "$HELD_EXIT"
fi
touch "$RUNNER_TEMP/controls-ready"
for attempt in {1..100}; do [[ -f "$RUNNER_TEMP/held-ready" ]] && break; sleep 0.01; done
test -f "$RUNNER_TEMP/held-ready"
exit "$CONTROL_EXIT"
`, { mode: 0o755 });
    for (const file of script.match(/(?:scripts|src)\/[\w/.-]+\.test\.ts/g)!) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "");
    }
    for (const [held, control] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const scratch = fs.mkdtempSync(path.join(root, "sample-"));
      const result = Bun.spawnSync(["bash", "-c", script], {
        cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: scratch,
          HELD_EXIT: String(held), CONTROL_EXIT: String(control) }, timeout: 5000,
      });
      expect(result.exitCode === 0).toBe(held === 0 && control === 0);
      expect(fs.existsSync(path.join(scratch, "held-ready"))).toBeTrue();
      expect(fs.existsSync(path.join(scratch, "controls-ready"))).toBeTrue();
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("built Viewer checks run at once, each in its own roots, and every failure fails the step", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "built-checks-"));
  try {
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    for (const command of ["bash", "mkdir", "cat", "touch", "sleep"]) fs.symlinkSync(Bun.which(command)!, path.join(bin, command));
    // Each stub records its call, then waits until the other two checks have
    // started: run one after another, the first one would time out.
    const record = `printf '%s|%s|%s|%s\\n' "$CHECK" "\${HOME:-}" "\${LLV_STATE_DIR:-}" "$*" >> "$RUNNER_TEMP/invocations"
touch "$RUNNER_TEMP/started-$CHECK"
for attempt in {1..300}; do
  [[ -f "$RUNNER_TEMP/started-package" && -f "$RUNNER_TEMP/started-readme" && -f "$RUNNER_TEMP/started-serve" ]] && break
  sleep 0.01
done
[[ -f "$RUNNER_TEMP/started-package" && -f "$RUNNER_TEMP/started-readme" && -f "$RUNNER_TEMP/started-serve" ]] || exit 90
`;
    fs.writeFileSync(path.join(bin, "bun"), `#!/bin/bash
set -eu
CHECK=serve
${record}
if [[ "$*" == *--codex-socket* ]]; then exit "$SOCKET_EXIT"; fi
exit "$SERVE_EXIT"
`, { mode: 0o755 });
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(path.join(root, "scripts/gate-slot.sh"), `#!/bin/bash
set -eu
if [[ "$2" == scripts/npm-package-smoke.mjs ]]; then CHECK=package; else CHECK=readme; fi
${record}
case "$2" in
  scripts/npm-package-smoke.mjs) exit "$PACKAGE_EXIT" ;;
  scripts/capture-readme-media.ts) [[ "$CHROME_BIN" == */google-chrome ]] || exit 91; exit "$LAYOUT_EXIT" ;;
  *) exit 92 ;;
esac
`);
    const chrome = path.join(bin, "google-chrome");
    type Sample = { chrome?: boolean; version?: number; tarballs?: number; package?: number; layout?: number; serve?: number; socket?: number };
    const samples: Sample[] = [{}, { chrome: false }, { version: 19 }, { layout: 23 }, { package: 29 }, { tarballs: 0 },
      { tarballs: 2 }, { serve: 31 }, { socket: 37 }];
    for (const sample of samples) {
      const { chrome: installed = true, version = 0, tarballs = 1 } = sample;
      if (installed) fs.writeFileSync(chrome, '#!/bin/bash\n[[ "$*" == --version ]] || exit 98\nexit "$VERSION_EXIT"\n', { mode: 0o755 });
      else fs.rmSync(chrome, { force: true });
      const scratch = fs.mkdtempSync(path.join(root, "sample-"));
      for (let n = 0; n < tarballs; n++) fs.writeFileSync(path.join(scratch, `delegatus-cli-${n}.tgz`), "");
      // A readme check that cannot start still lets the others finish.
      if (!installed || version) fs.writeFileSync(path.join(scratch, "started-readme"), "");
      if (tarballs !== 1) fs.writeFileSync(path.join(scratch, "started-package"), "");
      const result = Bun.spawnSync([Bun.which("bash")!, "-c", builtChecks.run!], {
        cwd: root, timeout: 20_000, env: { PATH: bin, RUNNER_TEMP: scratch, VERSION_EXIT: String(version),
          PACKAGE_EXIT: String(sample.package ?? 0), LAYOUT_EXIT: String(sample.layout ?? 0),
          SERVE_EXIT: String(sample.serve ?? 0), SOCKET_EXIT: String(sample.socket ?? 0) },
      });
      const output = result.stdout.toString() + result.stderr.toString();
      const failed = !installed || version || tarballs !== 1 || sample.package || sample.layout || sample.serve || sample.socket;
      expect(result.exitCode, output).toBe(failed ? 1 : 0);
      for (const check of ["package", "readme", "serve"]) expect(output).toMatch(new RegExp(`::group::${check} exited \\d+`));
      const calls = fs.existsSync(path.join(scratch, "invocations"))
        ? fs.readFileSync(path.join(scratch, "invocations"), "utf8").trim().split("\n").map(line => line.split("|")) : [];
      const of = (check: string) => calls.filter(call => call[0] === check).map(call => call[3]);
      expect(of("package")).toEqual(tarballs === 1 ? [`bun scripts/npm-package-smoke.mjs --mcp-assets ${scratch}/delegatus-cli-0.tgz`] : []);
      // The README capture rules need no build and run in runtime-controls.
      expect(of("readme")).toEqual(!installed || version ? [] : ["bun scripts/capture-readme-media.ts --check-layout"]);
      expect(of("serve")).toEqual(["scripts/verify-viewer-runtime.ts", ...(sample.serve ? [] : ["scripts/verify-viewer-runtime.ts --codex-socket"])]);
      // The package and README checks each run in their own isolated roots.
      for (const check of ["package", "readme"]) for (const call of calls.filter(call => call[0] === check)) {
        expect(call[1]).toBe(path.join(scratch, `${check}-home`));
        expect(call[2]).toBe(path.join(scratch, `${check}-state`));
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);
