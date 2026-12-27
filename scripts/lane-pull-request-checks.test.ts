import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { evaluateExpression, type ExpressionContext } from "./workflow-lane-guard.fixture";

/* In batch mode a pipeline lane reaches main only inside a merge-batch pull
   request, so its own pull request runs the privacy checks and nothing heavy
   while LANE_PR_CHECKS is privacy-only (docs/batch-branches.md). These cases
   evaluate every job's condition the way GitHub would for each kind of run. */

const directory = path.join(import.meta.dir, "..", ".github", "workflows");
type Job = { if?: string; name?: string; needs?: string | string[] };
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };
const workflows = Object.fromEntries(fs.readdirSync(directory).filter(file => file.endsWith(".yml")).sort()
  .map(file => [file, Bun.YAML.parse(fs.readFileSync(path.join(directory, file), "utf8")) as Workflow]));
const PRIVACY = ["privacy-publication.yml", "privacy-tracker-audit.yml"];
const heavy = Object.keys(workflows).filter(file => "pull_request" in workflows[file]!.on && !PRIVACY.includes(file));

const BATCH_MODE = { LANE_PR_CHECKS: "privacy-only" };
const pullRequest = (head: string, vars: Record<string, string> = BATCH_MODE, source = "owner/repository"): ExpressionContext => ({
  github: { event_name: "pull_request", event: { pull_request: { head: { repo: { full_name: source } } } }, base_ref: "main", head_ref: head, ref: "refs/pull/1/merge", repository: "owner/repository" }, vars,
});
const push: ExpressionContext = { github: { event_name: "push", base_ref: "", head_ref: "", ref: "refs/heads/main", repository: "owner/repository" }, vars: BATCH_MODE };
const LANE = "pipeline/task-0001";
const BATCH = "merge-batch/batch-0001";

/** Every parent succeeded and asked for its work, so a job's own condition and
 * the lane guard are the only things deciding it. */
function runs(workflow: Workflow, job: string, context: ExpressionContext): boolean {
  const needs = [workflow.jobs[job]!.needs ?? []].flat();
  const parents = Object.fromEntries(needs.map(name => [name, { result: "success", outputs: { run: "true", build: "true", shards: "[1,2]" } }]));
  const condition = workflow.jobs[job]!.if;
  if (condition === undefined) return true;
  return Boolean(evaluateExpression(condition, { ...context, needs: parents }));
}

test("the workflows a lane pull request could start are the ones this guard covers", () => {
  expect(heavy).toEqual([
    "bun-runtime.yml", "candidate-performance-cases.yml", "candidate-performance.yml", "docker-image.yml", "linux-app.yml",
    "macos-app.yml", "macos-identity.yml", "macos-newcomer.yml", "memory-selection.yml", "platform-tests.yml",
  ]);
});

test("in batch mode a lane pull request starts no job outside the privacy checks", () => {
  for (const file of heavy) {
    for (const job of Object.keys(workflows[file]!.jobs)) {
      expect(runs(workflows[file]!, job, pullRequest(LANE)), `${file} ${job}`).toBeFalse();
      expect(runs(workflows[file]!, job, pullRequest("PIPELINE/task-0001")), `${file} ${job} (GitHub compares case-insensitively)`).toBeFalse();
    }
  }
  for (const file of PRIVACY) {
    const workflow = workflows[file]!;
    const [job] = Object.keys(workflow.jobs);
    expect(runs(workflow, job!, pullRequest(LANE)), file).toBeTrue();
  }
});

test("the guard changes nothing outside a batch-mode lane pull request", () => {
  const unchanged = [
    // The variable unset, or set to anything else, leaves lanes on the full matrix.
    [pullRequest(LANE, {}), pullRequest("feature/work", {})],
    [pullRequest(LANE, { LANE_PR_CHECKS: "full" }), pullRequest("feature/work", {})],
    // The batch, other branches and main keep what they ran before.
    [pullRequest(LANE, BATCH_MODE, "fork/repository"), pullRequest(LANE, {})],
    [pullRequest(BATCH), pullRequest(BATCH, {})],
    [pullRequest("feature/work"), pullRequest("feature/work", {})],
    [pullRequest("pipelines/lookalike"), pullRequest("pipelines/lookalike", {})],
    [push, { ...push, vars: {} }],
  ] as const;
  for (const file of heavy) {
    for (const job of Object.keys(workflows[file]!.jobs)) {
      for (const [guarded, plain] of unchanged) {
        expect(runs(workflows[file]!, job, guarded), `${file} ${job} ${JSON.stringify(guarded.github)}`)
          .toBe(runs(workflows[file]!, job, plain));
      }
    }
  }
});

test("main's required contexts still report on the batch pull request and on main", () => {
  const required = [["memory-selection.yml", "typecheck"], ["bun-runtime.yml", "runtime-gate"]] as const;
  for (const [file, job] of required) {
    const workflow = workflows[file]!;
    // The context name branch protection requires is the job's name, or its key.
    expect(workflow.jobs[job]!.name ?? job).toBe(job);
    expect(workflow.on.pull_request).toEqual({ branches: ["main"] });
    expect(runs(workflow, job, pullRequest(LANE, {})), `${file} on a direct lane`).toBeTrue();
    expect(runs(workflow, job, pullRequest(LANE, BATCH_MODE, "fork/repository")), `${file} on a fork`).toBeTrue();
    expect(runs(workflow, job, pullRequest(BATCH)), `${file} on the batch`).toBeTrue();
    expect(runs(workflow, job, push), `${file} on main`).toBeTrue();
    // A skipped required job reports as passed; it never blocks the batch.
    expect(runs(workflow, job, pullRequest(LANE)), `${file} on a lane`).toBeFalse();
  }
  for (const file of PRIVACY) {
    const workflow = workflows[file]!;
    expect(Object.keys(workflow.jobs)[0]).toBe(file.replace(/\.yml$/, ""));
    for (const context of [pullRequest(BATCH), pullRequest(LANE), push]) expect(runs(workflow, Object.keys(workflow.jobs)[0]!, context)).toBeTrue();
  }
});
