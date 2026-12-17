import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { SUPPORTED_CODEX_VERSIONS } from "../src/lib/accounts/codexVersions";
import {
  CHROME_SOCKET_SUFFIX_BYTES, UNIX_SOCKET_PATH_BYTES, browserDrivers, omitRequiredOwnerTests, parseArguments,
  selectPullRequestTests, shardFiles, shortBrowserTemp,
} from "./ci-pr-tests";
import { batchTests } from "./gate-plan";
import { isolatedEnvironment } from "./local-gate";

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

const workflow = Bun.YAML.parse(workflowSource) as {
  jobs: Record<string, { if?: string; needs?: string[]; outputs?: Record<string, string>; strategy?: { matrix: { repetition?: number[]; codex?: string; shard?: number[]; driver?: string[] } }; steps: WorkflowStep[] }>;
};
const steps = workflow.jobs["bun-runtime"].steps;
const prSteps = workflow.jobs["pull-request-tests"].steps;
const fetchBase = prSteps.findIndex(step => step.name === "Fetch the pull request's merge base");
const scripts = steps.map((step) => step.run ?? "");

test("dispatch preserves both runtime verification processes", () => {
  // The Viewer half: the compiled server runtimes load, and the served build
  // answers 200. The host half: a completed succession, endpoints held.
  expect(scripts).toContain("bun scripts/verify-viewer-runtime.ts");
  // The Codex socket transport writes a masked frame from the built Viewer.
  expect(scripts).toContain("bun scripts/verify-viewer-runtime.ts --codex-socket");
  expect(steps.findIndex(step => step.name === "Build the Viewer"))
    .toBeLessThan(scripts.indexOf("bun scripts/verify-viewer-runtime.ts --codex-socket"));
  expect(scripts).toContain("bun scripts/verify-runtime-host.ts");
  expect(scripts).toContain('npm pack --pack-destination "$RUNNER_TEMP"');
});

test("the runtime build can reuse a matching compiler cache and has no fallback across source changes", () => {
  const cache = steps.find(step => step.with?.path === ".next/cache")?.with;
  expect(cache?.key).toContain("hashFiles('src/**'");
  expect(cache?.["restore-keys"]).toBeUndefined();
});

test("no step can fail without failing the job", () => {
  for (const step of steps) {
    expect(step["continue-on-error"]).toBeUndefined();
    // A conditional step is a step that can decline to run, and a check that
    // did not run reports nothing while the job still reports success.
    expect(step.if).toBeUndefined();
  }
  for (const script of scripts) {
    for (const swallow of ["|| true", "|| echo", "set +e", "continue-on-error"]) {
      expect(script).not.toContain(swallow);
    }
    // The pinned-interpreter and pin-resolution steps are pipelines, where a
    // failure in any but the last command is invisible without `pipefail`.
    if (script.includes("|")) expect(script).toContain("set -euo pipefail");
  }
});

test("the interpreter under test is the pin the image ships, not a version written here", () => {
  const setupBun = steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
  expect(setupBun?.with?.["bun-version"]).toBe("${{ steps.pin.outputs.version }}");
  // The Dockerfile's three pins agree — `dockerfile-permissions.test.ts` holds
  // that — so resolving them here is what makes a future move self-verifying.
  expect(workflowSource).toContain("npm install -g bun@[0-9]+\\.[0-9]+\\.[0-9]+");
  expect(dockerfile).toContain("npm install -g bun@");
});

test("the job proves its own checks can go red, and does not only report that they went green", () => {
  // The tests that hold both verdicts — an empty target list is a failure, and
  // every way the rehearsal can be let down produces `ok: false` — run in this
  // job, at the same commit, rather than in a suite no workflow invokes.
  const held = scripts.find((script) => script.includes("bun scripts/ci-test.ts")) ?? "";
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
  expect(scripts.some(script => script.includes("bun scripts/verify-bun-runtime-controls.ts"))).toBeTrue();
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
  const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  expect(checkout?.with?.ref).toContain("github.event.pull_request.head.sha");
  expect(prSteps.find(step => step.uses?.startsWith("actions/checkout@"))?.with?.ref)
    .toContain("github.event.pull_request.head.sha");
  expect(fetchBase).toBeGreaterThanOrEqual(0);
  expect(prSteps.findIndex(step => step.run?.includes("bun scripts/ci-pr-tests.ts"))).toBeGreaterThan(fetchBase);
});

test("the native queue campaign is manual-only and exercises twenty cases per supported CLI", () => {
  const campaign = workflow.jobs["native-queue-campaign"];
  expect(campaign.if).toBe("github.event_name == 'workflow_dispatch' && inputs.native_queue_campaign");
  expect(campaign.strategy?.matrix.repetition).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  expect(campaign.strategy?.matrix.codex).toBe("${{ fromJSON(needs.codex-versions.outputs.versions) }}");
  const run = campaign.steps.find(step => step.name === "Exercise cold resume and native queue dispatch")!.run!;
  expect(run).toContain("bun scripts/ci-test.ts src/lib/runtime/nativeQueueHost.integration.test.ts");
  expect(run).toContain("NATIVE_CODEX_QUEUE_TEST_BINARY=");
  expect(run).toContain("grep -q '1 pass'");
  expect(run).toContain("set -euo pipefail");
  expect(workflow.jobs["bun-runtime"].if).toBe("github.event_name != 'workflow_dispatch' || !inputs.native_queue_campaign");
});

test("the native Codex matrices resolve the latest three reviewed pins at the proposed commit", () => {
  const resolver = workflow.jobs["codex-versions"];
  expect(resolver.needs).toBeUndefined();
  expect(resolver.if).toBeUndefined();
  expect(resolver.steps.find(step => step.uses?.startsWith("actions/checkout@"))?.with?.ref)
    .toBe("${{ github.event.pull_request.head.sha || github.sha }}");
  expect(resolver.outputs?.versions).toBe("${{ steps.versions.outputs.versions }}");
  expect(resolver.outputs?.latest).toBe("${{ steps.versions.outputs.latest }}");
  for (const name of ["native-codex-runtime", "native-queue-campaign"]) {
    const job = workflow.jobs[name];
    expect(job.needs).toEqual(["codex-versions"]);
  }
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
    expect(JSON.parse(values.latest!)).toEqual([SUPPORTED_CODEX_VERSIONS[0]]);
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
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("supported Codex CLIs run the full native contracts at the proposed commit", () => {
  const job = workflow.jobs["native-codex-runtime"];
  expect(job.if).toBe(workflow.jobs["bun-runtime"].if);
  expect(job.steps.find(step => step.uses?.startsWith("actions/checkout@"))?.with?.ref)
    .toContain("github.event.pull_request.head.sha");
  expect(job.steps.find(step => step.uses?.startsWith("oven-sh/setup-bun@"))?.with?.["bun-version"])
    .toBe("${{ steps.pin.outputs.version }}");
  expect(job.steps.some(step => step.run?.includes("@openai/codex@${{ matrix.codex }}"))).toBeTrue();
  const interpreter = job.steps.find(step => step.name === "Require the pinned interpreter");
  expect(interpreter?.env?.EXPECTED_BUN).toBe("${{ steps.pin.outputs.version }}");
  expect(interpreter?.run).toContain('actual="$(bun --version)"');
  expect(interpreter?.run).toContain('if [[ "$actual" != "$EXPECTED_BUN" ]]');
  expect(interpreter?.run).toContain("exit 1");
  expect(job.steps.some(step => step.run?.includes("bun scripts/verify-native-codex-runtime.ts") && !step.run.includes("--steering-only"))).toBeTrue();
  for (const step of job.steps) {
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    for (const swallow of ["|| true", "set +e"]) expect(step.run ?? "").not.toContain(swallow);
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
] as const)("native matrix for %s %s <- %s selects full window: %s", (event, base, head, full) => {
  const expression = workflow.jobs["native-codex-runtime"].strategy!.matrix.codex!;
  // Execute this workflow expression's boolean, string and JSON primitives.
  // The outputs come from the same reviewed window the resolver test executes.
  const select = new Function("github", "needs", "fromJSON", "startsWith",
    `return ${expression.slice(3, -2).replaceAll("needs.codex-versions", 'needs["codex-versions"]')}`);
  const actual = select({ event_name: event, base_ref: base, head_ref: head }, {
    "codex-versions": { outputs: {
      versions: JSON.stringify(SUPPORTED_CODEX_VERSIONS),
      latest: JSON.stringify(SUPPORTED_CODEX_VERSIONS.slice(0, 1)),
    } },
  }, JSON.parse, (value: string, prefix: string) => value.toLowerCase().startsWith(prefix.toLowerCase()));
  expect(actual).toEqual(full ? SUPPORTED_CODEX_VERSIONS : SUPPORTED_CODEX_VERSIONS.slice(0, 1));
});

test("runtime CI checks main pushes and nightly runs as well as PRs and dispatch", () => {
  const triggers = Bun.YAML.parse(workflowSource) as { on: Record<string, unknown> };
  expect(Object.keys(triggers.on)).toEqual(["pull_request", "push", "schedule", "workflow_dispatch"]);
  expect(triggers.on.push).toEqual({ branches: ["main"] });
  expect(triggers.on.pull_request).toEqual({ branches: ["main"] });
  expect(triggers.on.schedule).toEqual([{ cron: "17 3 * * *" }]);
});

test("runtime CI requires installed-package MCP and audio smoke after prepack", () => {
  const index = steps.findIndex(step => step.name === "Install the packed package and discover MCP tools and audio");
  expect(index).toBeGreaterThan(steps.findIndex(step => step.name === "Build the Viewer"));
  const step = steps[index]!;
  expect(step.run).toContain("bash scripts/gate-slot.sh bun scripts/npm-package-smoke.mjs --mcp-assets");
  expect(step.run).toContain("set -euo pipefail");
  expect(step.if).toBeUndefined();
  expect(step["continue-on-error"]).toBeUndefined();
  for (const key of ["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "TMPDIR"]) expect(step.env?.[key]).toContain("runner.temp");
  expect(step.env?.LLV_VIEWER_CONTROL_URL).toBe("http://127.0.0.1:1");
});

const runtimeGate = workflow.jobs["runtime-gate"];

test("one stable runtime context receives the PR selection and both runtime jobs", () => {
  expect(runtimeGate.needs).toEqual(["bun-runtime", "native-codex-runtime", "pull-request-tests"]);
  expect(runtimeGate.if).toBe(`always() && (${workflow.jobs["bun-runtime"]!.if})`);
  expect(scripts.join("\n").match(/bun scripts\/build-mcp\.ts/g)).toBeNull();
  expect(steps.findIndex(step => step.name === "Build the Viewer")).toBeLessThan(steps.findIndex(step => step.name?.startsWith("Enforce MCP")));
});

test("browser drivers report outside the required verdict, one job per driver", () => {
  const browserJob = workflow.jobs["pull-request-browser"]!;
  expect(runtimeGate.needs).not.toContain("pull-request-browser");
  expect(browserJob.if).toBe("github.event_name == 'pull_request'");
  expect(browserJob.strategy?.matrix.driver).toEqual(browserDrivers.map(driver => driver.file));
  expect(browserJob.steps.at(-1)!.run).toContain('--browser "$DRIVER"');
  const shards = workflow.jobs["pull-request-tests"]!;
  expect(shards.strategy?.matrix.shard).toEqual([1, 2, 3, 4, 5, 6]);
  expect(prSteps.at(-1)!.env?.SHARD).toBe("${{ matrix.shard }}/${{ strategy.job-total }}");
  expect(prSteps.at(-1)!.run).toContain('--shard "$SHARD"');
});

test("PR test shards cover every selected file once and spread comparator fixtures first", () => {
  const sizes: Record<string, number> = {
    "scripts/local-gate-tests.test.ts": 60, "scripts/local-gate-tests.recovery.test.ts": 29,
    "scripts/local-gate-tests.baseline.test.ts": 21, "scripts/local-gate-tests.retry.test.ts": 20,
    "src/lib/scanner/describe.test.ts": 90, "src/lib/proc/index.test.ts": 3, "bin/bind-guard.test.ts": 10,
  };
  const files = Object.keys(sizes).reverse();
  const plan = [0, 1, 2, 3].map(index => shardFiles(files, index, 4, file => sizes[file]!));
  expect(plan.flat().sort()).toEqual([...files].sort());
  // Each of the four comparator fixtures lands on its own shard.
  expect(plan.map(shard => shard.filter(file => file.startsWith("scripts/local-gate-tests")).length)).toEqual([1, 1, 1, 1]);
  expect(plan[0]).toEqual(["scripts/local-gate-tests.test.ts", "src/lib/scanner/describe.test.ts"]);
  // Input order and duplicates do not change the plan.
  expect([0, 1, 2, 3].map(index => shardFiles([...files, ...files].sort(), index, 4, file => sizes[file]!))).toEqual(plan);
  expect(shardFiles(files, 0, 1, file => sizes[file]!)).toEqual([...files].sort());
  expect(() => shardFiles(files, 4, 4, () => 1)).toThrow("Invalid shard 5/4");
});

test("PR test arguments select one shard or one browser driver", () => {
  const head = "a".repeat(40), base = "b".repeat(40);
  expect(parseArguments([head, base])).toEqual({ head, base, shard: { index: 0, count: 1 } });
  expect(parseArguments([head, base, "--shard", "3/4"])).toEqual({ head, base, shard: { index: 2, count: 4 } });
  expect(parseArguments([head, base, "--browser", browserDrivers[0]!.file])).toEqual({ head, base, browser: browserDrivers[0]!.file });
  for (const invalid of [[head], [head, base, "--shard"], [head, base, "--shard", "5/4"], [head, base, "--shard", "0/4"],
    [head, base, "--shard", "1/4", "extra"], [head, base, "--other", "1"]]) {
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

test("only a change that reaches what a driver draws selects that browser driver", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pr-browser-select-"));
  try {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
      GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
      { cwd: scratch, env, encoding: "utf8", stdio: "pipe" }).trim();
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.join(scratch, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(scratch, file), text);
    };
    for (const name of ["bun-runtime.yml", "platform-tests.yml"]) {
      const file = path.join(".github/workflows", name);
      write(file, fs.readFileSync(path.join(repositoryRoot, file), "utf8"));
    }
    const [kanban, conversation, mobile] = browserDrivers.map(driver => driver.file);
    write(kanban!, `import { Card } from "@/components/shared/Card";\nimport { load } from "@/lib/board";\n`);
    write(conversation!, `import { Thread } from "@/components/thread/Thread";\n`);
    write(mobile!, `import { Card } from "@/components/shared/Card";\n`);
    write("src/components/shared/Card.tsx", "export const Card = 1;\n");
    write("src/components/thread/Thread.tsx", "export const Thread = 1;\n");
    write("src/components/unused/Panel.tsx", "export const Panel = 1;\n");
    write("src/lib/board.ts", "export const load = 1;\n");
    write("src/app/api/board/route.ts", "export const GET = 1;\n");
    write("scripts/tool.ts", "export const tool = 1;\n");
    write("tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
    git("init");
    git("add", ".");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    const selected = (file: string) => {
      git("checkout", "--quiet", "--detach", base);
      fs.appendFileSync(path.join(scratch, file), "// changed\n");
      git("commit", "--quiet", "-am", file);
      return selectPullRequestTests(scratch, git("rev-parse", "HEAD"), base).browsers.map(driver => driver.file);
    };
    expect(selected("scripts/tool.ts")).toEqual([]);
    expect(selected("src/lib/board.ts")).toEqual([]);
    expect(selected("src/app/api/board/route.ts")).toEqual([]);
    expect(selected("src/components/unused/Panel.tsx")).toEqual([]);
    expect(selected("src/components/shared/Card.tsx")).toEqual([kanban, mobile]);
    expect(selected("src/components/thread/Thread.tsx")).toEqual([conversation]);
    expect(selected(kanban!)).toEqual([kanban]);
    expect(selected("tsconfig.json")).toEqual([kanban, conversation, mobile]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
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
function runtimeGateExit(event: string, bun: string, codex: string, selection: string) {
  return Bun.spawnSync(["bash", "-c", runtimeGate.steps[0]!.run!], {
    env: { ...process.env, GITHUB_EVENT_NAME: event, BUN_RESULT: bun, CODEX_RESULT: codex, PR_TEST_RESULT: selection },
  }).exitCode;
}

test.each(runtimeVerdicts.flatMap(bun => runtimeVerdicts.map(codex => [bun, codex] as const)))(
  "runtime gate verdict for Bun=%j and native Codex=%j", (bun, codex) => {
    for (const selection of runtimeVerdicts) {
      const runtimesPassed = bun === "success" && codex === "success";
      expect(runtimeGateExit("pull_request", bun, codex, selection)).toBe(runtimesPassed && selection === "success" ? 0 : 1);
      expect(runtimeGateExit("push", bun, codex, selection)).toBe(runtimesPassed ? 0 : 1);
    }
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
      // Run the real shallow fetch and pin. Only the comparison API is offline.
      const githubEnv = path.join(scratch, head);
      execFileSync("bash", ["-c", `gh() { echo "$PR_BASE_SHA"; }\n${prSteps[fetchBase]!.run!}`], {
        cwd: checkout, stdio: "pipe",
        env: { ...env, PR_HEAD_SHA: head, PR_BASE_SHA: mergeBase, GITHUB_REPOSITORY: "test/fixture", GITHUB_ENV: githubEnv },
      });
      expect(fs.readFileSync(githubEnv, "utf8").trim()).toBe(`PR_MERGE_BASE=${mergeBase}`);
      expect(git(checkout, "rev-parse", "refs/heads/pipeline-test-base")).toBe(mergeBase);
      const exists = (file: string) => fs.existsSync(path.join(checkout, file));
      expect(git(checkout, "diff", "--name-only", mergeBase, head)).toBe(engine);
      expect(batchTests([engine], exists, false)).toEqual([exact]);
      expect(selectPullRequestTests(checkout, head, mergeBase)).toEqual({ touched: [sibling, exact], linux: [], browsers: [] });
      const result = Bun.spawnSync([process.execPath, path.join(repositoryRoot, "scripts/ci-pr-tests.ts"), head, mergeBase],
        { cwd: checkout, env: { ...env, CI: "true", GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: undefined }, timeout: 60_000 });
      const output = result.stdout.toString() + result.stderr.toString();
      expect(result.exitCode, output).toBe(expected);
      expect(output).toMatch(evidence);
      if (head !== incomplete) expect(output).toMatch(/PRE-EXISTING .*known baseline failure/);
      if (head !== regression) expect(output).not.toMatch(/^NEW /m);
      expect(runtimeGateExit("pull_request", "success", "success", expected ? "failure" : "success")).toBe(expected);
      console.log(`PR control ${head}: exact=1 hosted=2, selection exit=${expected}, runtime-gate exit=${expected}`);
      console.log(output.split("\n").filter(line => /^(?:NEW |PRE-EXISTING |Incomplete test coverage)/.test(line)).join("\n"));
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 210_000);

test("parallel runtime controls require both processes to finish successfully", () => {
  const script = scripts.find(script => script.includes("controls_pid="))!;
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

test("README seed and all frame layouts run against the PR build with isolated state", () => {
  const index = steps.findIndex(step => step.name === "Check README seed and frame layout");
  expect(index).toBeGreaterThan(steps.findIndex(step => step.name === "Build the Viewer"));
  const step = steps[index]!;
  expect(step.if).toBeUndefined();
  for (const name of ["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "TMPDIR"]) expect(step.env?.[name]).toContain("${{ runner.temp }}/readme-");
  expect(step.env?.LLV_VIEWER_CONTROL_URL).toBe("http://127.0.0.1:1");
  expect(step.run).toContain("bash scripts/gate-slot.sh bun scripts/ci-test.ts scripts/capture-readme-media.test.ts");
  expect(step.run).toContain("bash scripts/gate-slot.sh bun scripts/capture-readme-media.ts --check-layout");
});

test("README layout uses installed Chrome offline and preserves every failed check", () => {
  const script = steps.find(step => step.name === "Check README seed and frame layout")!.run!;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "readme-browser-"));
  try {
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    for (const command of ["bash", "mkdir"]) fs.symlinkSync(Bun.which(command)!, path.join(bin, command));
    // An installer call fails even when every test stub would succeed.
    fs.writeFileSync(path.join(bin, "bun"), "#!/bin/bash\nexit 97\n", { mode: 0o755 });
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(path.join(root, "scripts/gate-slot.sh"), `#!/bin/bash
set -eu
printf '%s|%s\\n' "$CHROME_BIN" "$*" >> "$RUNNER_TEMP/invocations"
if [[ "$2" == scripts/ci-test.ts ]]; then exit "$SEED_EXIT"; fi
exit "$LAYOUT_EXIT"
`);
    const chrome = path.join(bin, "google-chrome");
    for (const [installed, version, seed, layout] of [
      [true, 0, 0, 0], [false, 0, 0, 0], [true, 19, 0, 0], [true, 0, 17, 0], [true, 0, 0, 23],
    ] as const) {
      if (installed) fs.writeFileSync(chrome, '#!/bin/bash\n[[ "$*" == --version ]] || exit 98\nexit "$VERSION_EXIT"\n', { mode: 0o755 });
      else fs.rmSync(chrome);
      const scratch = fs.mkdtempSync(path.join(root, "sample-"));
      const result = Bun.spawnSync([Bun.which("bash")!, "-c", script], {
        cwd: root, timeout: 5000, env: { ...process.env, PATH: bin, CHROME_BIN: undefined,
          RUNNER_TEMP: scratch, HOME: path.join(scratch, "home"), XDG_CONFIG_HOME: path.join(scratch, "config"),
          LLV_STATE_DIR: path.join(scratch, "state"), TMPDIR: path.join(scratch, "tmp"),
          VERSION_EXIT: String(version), SEED_EXIT: String(seed), LAYOUT_EXIT: String(layout) },
      });
      expect(result.exitCode).toBe(installed ? version || seed || layout : 1);
      const invocations = path.join(scratch, "invocations");
      const calls = fs.existsSync(invocations) ? fs.readFileSync(invocations, "utf8").trim().split("\n") : [];
      expect(calls).toEqual(!installed || version !== 0 ? [] : [
        `${chrome}|bun scripts/ci-test.ts scripts/capture-readme-media.test.ts`,
        ...(seed === 0 ? [`${chrome}|bun scripts/capture-readme-media.ts --check-layout`] : []),
      ]);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
