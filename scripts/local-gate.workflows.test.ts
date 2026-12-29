import { expect, test } from "bun:test";
import { readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { isImageInput } from "./docker-image-scope.cjs";
import { workflowEntries } from "./ci-platform-scope";
const root = path.resolve(import.meta.dir, "..");
function read(name: string) {
  return Bun.YAML.parse(readFileSync(path.join(root, ".github/workflows", name), "utf8")) as {
    on: { pull_request?: { paths?: string[]; types?: string[]; branches?: string[] }; push?: { branches?: string[]; tags?: string[] }; schedule?: { cron: string }[]; workflow_dispatch?: unknown };
    jobs: Record<string, { name?: string; if?: string; needs?: string; "timeout-minutes"?: number | string; steps?: { name?: string; run?: string; with?: Record<string, unknown> }[] }>;
    concurrency: { group: string; "cancel-in-progress": boolean | string };
  };
}
test("performance evidence is published only by release jobs and PR calibration has read-only credentials", () => {
  const workflow = Bun.YAML.parse(readFileSync(path.join(root, ".github/workflows/candidate-performance.yml"), "utf8")) as {
    on: { push: object; workflow_dispatch: { inputs: { revision: { required: boolean } } } };
    jobs: Record<string, { permissions: object; concurrency: { "cancel-in-progress": boolean }; "timeout-minutes": number }>;
  };
  expect(workflow.on.push).toEqual({ branches: ["main"], tags: ["v*"] });
  expect(workflow.on.workflow_dispatch.inputs.revision.required).toBeTrue();
  expect(workflow.jobs.measure).toMatchObject({ permissions: { contents: "read", actions: "read", checks: "write" },
    concurrency: { "cancel-in-progress": false }, "timeout-minutes": 150 });
  expect(workflow.jobs["dry-run"]?.permissions).toEqual({ contents: "read" });
});
test("every main PR receives the four required checks without an opt-in label or path filter", () => {
  for (const [file, id] of [
    ["privacy-publication.yml", "privacy-publication"],
    ["privacy-tracker-audit.yml", "privacy-tracker-audit"],
    ["memory-selection.yml", "typecheck"],
    ["bun-runtime.yml", "runtime-gate"],
  ] as const) {
    const { on, jobs } = read(file);
    expect(on, file).toHaveProperty("pull_request");
    const trigger = on.pull_request;
    expect(trigger?.branches ?? ["main"], file).toContain("main");
    expect(trigger?.paths, file).toBeUndefined();
    expect(trigger ?? {}, file).not.toHaveProperty("paths-ignore");
    expect(trigger ?? {}, file).not.toHaveProperty("branches-ignore");
    if (trigger?.types) expect(trigger.types, file).toEqual(expect.arrayContaining(["opened", "synchronize", "reopened"]));
    const job = jobs[id]!;
    expect(job.name ?? id, file).toBe(id);
    expect(job.if ?? "", file).not.toContain("labels");
  }
});
const cancellation = (file: string) => file === "docker-image.yml"
  ? "${{ github.event_name == 'pull_request' || github.event_name == 'push' && github.ref == 'refs/heads/main' }}"
  : "${{ github.event_name == 'pull_request' }}";

test("non-privacy PR workflows cancel superseded runs in their own PR group", () => {
  for (const file of readdirSync(path.join(root, ".github/workflows")).filter(name => /\.ya?ml$/.test(name))) {
    const { on, concurrency } = read(file);
    // The two trusted privacy workflows change only in privacy-only PRs.
    if (!("pull_request" in on) || file === "privacy-publication.yml" || file === "privacy-tracker-audit.yml") continue;
    expect(concurrency.group, file).toMatch(/github\.(ref|event\.pull_request\.number)/);
    expect([true, cancellation(file)], file).toContain(concurrency["cancel-in-progress"]);
    if (on.push) expect(concurrency.group, file).toContain("github.run_id");
  }
});
test("optional builds require an open labeled PR and keep main and manual runs", () => {
  for (const name of ["linux-app.yml", "macos-app.yml", "docker-image.yml"]) {
    const workflow = read(name);
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.on.push?.branches).toEqual(["main"]);
    expect(workflow.jobs.scope?.if).toContain("github.event.pull_request.state == 'open' && contains(github.event.pull_request.labels.*.name, 'full-ci')");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(cancellation(name));
  }
});
test("Docker publishing stays on main and tags; PR scope admits image inputs and rejects unrelated paths", () => {
  const docker = read("docker-image.yml");
  expect(docker.on.push).toEqual({ branches: ["main"], tags: ["v*"] });
  // Admission moved from GitHub's truncated paths filter to the complete diff.
  expect(docker.on).toHaveProperty("pull_request");
  expect(docker.on.pull_request?.paths).toBeUndefined();
  expect(docker.jobs.scope?.steps?.[1]?.run).toBe('node scripts/docker-image-scope.cjs "$BASE_SHA" "$HEAD_SHA" >> "$GITHUB_OUTPUT"');
  expect(docker.jobs.build?.needs).toBe("scope");
  expect(docker.jobs.build?.if).toBe("${{ !cancelled() && (github.event_name != 'pull_request' || needs.scope.outputs.build == 'true') }}");
  for (const file of ["Dockerfile", ".dockerignore", "package.json", "bun.lock", "patches/dependency.patch", "src/runtime-host/main.ts", "src/app/page.tsx", "public/icon.svg", "bin/cli.mjs", "scripts/published-image-entrypoint.sh", "scripts/build-mcp.ts", "vendor/connector/index.js", "landing/site/demo/taskIcons.json", "scripts/demo-capture-browser.cjs", ".env.production", ".postcssrc.json", ".github/workflows/docker-image.yml", "scripts/local-gate.ts"]) expect(isImageInput(file), file).toBeTrue();
  for (const file of ["CONTRIBUTING.md", "docs/guide.md", ".githooks/pre-commit"]) expect(isImageInput(file), file).toBeFalse();
  const imageRecipe = readFileSync(path.join(root, "Dockerfile"), "utf8");
  expect(imageRecipe).toContain("COPY --from=build /app/scripts ./scripts");
  expect(imageRecipe).toContain("COPY --from=build /app/.githooks/pre-push ./.githooks/pre-push");
  expect(isImageInput("scripts/local-gate-capabilities.json")).toBeTrue();
  expect(isImageInput(".githooks/pre-push")).toBeTrue();
  expect(docker.jobs.build!["timeout-minutes"]).toBe("${{ github.event_name == 'pull_request' && 45 || 360 }}");
  const build = docker.jobs.build!.steps!.find(step => step.name === "Publish both architectures")!;
  expect(build.with!.push).toBe(true);
  expect(build.with!.platforms).toBe("linux/amd64,linux/arm64");
});
test("OS-specific CI jobs are bounded and keep cancellation", () => {
  for (const [file, limits] of [
    ["platform-tests.yml", { scope: 3, "windows-platform": 10 }],
    ["macos-identity.yml", { scope: 3, "darwin-identity": 20 }],
    ["macos-newcomer.yml", { newcomer: 30 }],
  ] as const) {
    const workflow = read(file);
    for (const [job, timeout] of Object.entries(limits)) expect(workflow.jobs[job]!["timeout-minutes"]).toBe(timeout);
    expect(workflow.concurrency["cancel-in-progress"]).toBeTrue();
  }
});
test("supply-chain CI audits weekly and by dispatch using the shared script", () => {
  const workflow = read("supply-chain.yml");
  expect(workflow.on.pull_request).toBeUndefined();
  expect(workflow.on.schedule).toEqual([{ cron: "17 4 * * 1" }]);
  expect(workflow.on).toHaveProperty("workflow_dispatch");
  const runs = workflow.jobs.audit!.steps!.map(step => step.run ?? "").join("\n");
  expect(runs).toContain('bun scripts/supply-chain-check.ts --base "$BASE_SHA" --lockfile-only');
  expect(runs).toContain("bun scripts/supply-chain-check.ts --audit-only");
});

test("Windows caches Bun downloads by the candidate lockfile before install", () => {
  const job = read("platform-tests.yml").jobs["windows-platform"]!;
  const cache = job.steps!.find(step => step.name === "Cache Bun install downloads")!;
  expect(cache.with?.path).toBe("~/.bun/install/cache");
  expect(cache.with?.key).toContain("hashFiles('bun.lock')");
  expect(job.steps!.indexOf(cache)).toBeLessThan(job.steps!.findIndex(step => step.name === "Install dependencies"));
});

for (const stepName of ["Platform tests", "Terminal bootstrap custody with native Windows paths"]) {
  for (const failure of [false, true]) test(`${stepName} dispatches one owned file at a time and preserves ${failure ? "failure" : "success"}`, () => {
    const run = read("platform-tests.yml").jobs["windows-platform"]!.steps!.find(step => step.name === stepName)!.run!;
    const files = workflowEntries(run).filter(file => file.endsWith(".test.ts"));
    const dir = mkdtempSync(path.join(os.tmpdir(), "windows-workflow-"));
    try {
      for (const file of [...files, "scripts/gate-slot.sh"]) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), "");
      }
      writeFileSync(path.join(dir, "scripts/gate-slot.sh"), `#!/bin/bash
set -eu
[[ $# == 3 && $1 == bun && $2 == scripts/ci-test.ts && -f $3 ]] || exit 91
printf '%s\\n' "$3" >> "$CALLS"
[[ $3 != "$FAIL_FILE" ]] || exit 17
`);
      const calls = path.join(dir, "calls");
      const result = spawnSync("bash", ["-c", run], { cwd: dir, encoding: "utf8",
        env: { ...process.env, CALLS: calls, FAIL_FILE: failure ? files[1] : "" } });
      expect(files.length).toBeGreaterThan(2);
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: failure ? 17 : 0, stderr: "" });
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(failure ? files.slice(0, 2) : files);
      expect(result.stdout).toContain(`exit=${failure ? 17 : 0}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
