import { afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createPublicationFixtures } from "./publicationHook.fixture";
import { readTestDurations, recordTestDurations, type ExecutionPlace } from "./gate-budget";
import { runSteps } from "./local-gate";
import { publishPipelineBranch } from "../src/lib/pipelines/git";
import { pipelineCorpus } from "../src/lib/pipelines/fixtures/corpus";
import { findPipelineRecord, loadPipelines, savePipelines } from "../src/lib/pipelines/store";
import { seedForgeCommitAccount } from "../src/test-helpers/forgeCommitAccount";
import { realExec, type ExecPort } from "../src/lib/workflows/provision";
import { DEADLINE_RETRY_PUBLICATION_PUSH_MS, DEFAULT_PUBLICATION_PUSH_MS, PUBLICATION_PACK_MARGIN_MS } from "../src/lib/pipelines/gateBudget";

const root = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const { fixture, httpFixture } = createPublicationFixtures(root, roots);
const NOW = 1_900_000_000_000;
beforeAll(() => seedForgeCommitAccount());

/** A branch with `count` new test files. Its comparator is a stub that prints
 * the times the real one prints, `ms` for each file. */
function branch(count: number, ms = 1_000, nested = false) {
  const f = fixture();
  // The fixture estimates below assume the default four test runners.
  f.env.LLV_GATE_TEST_RUNNERS = "4";
  f.git("config", "core.hooksPath", "/dev/null");
  const files = Array.from({ length: count }, (_, index) => `src/wide/case${index}.test.ts`);
  if (nested) files[0] = "scripts/merge-batch.fixture.test.ts";
  fs.mkdirSync(f.writablePath("src/wide"), { recursive: true });
  for (const file of files) fs.writeFileSync(f.writablePath(file), "// selected test\n");
  // The publisher prices only repositories that carry the comparator.
  fs.writeFileSync(f.writablePath("scripts/local-gate-tests.ts"), "// comparator stub\n");
  fs.appendFileSync(f.writablePath("record.ts"), `\nif (process.argv[2] === "scripts/local-gate-tests.ts") for (const file of process.argv.slice(5))
    console.log("touched-tests: head file " + file.slice(2) + ": ${ms}ms wall; 0 failures; complete");\n`);
  f.git("add", "."); f.git("commit", "-m", "wide branch");
  f.git("config", "core.hooksPath", ".githooks");
  f.head = f.git("rev-parse", "HEAD").toString().trim();
  f.env.LLV_GATE_PUSH_HEAD = f.head;
  return { ...f, files };
}
type Branch = ReturnType<typeof branch>;

function planned(f: Branch, extra: Partial<NodeJS.ProcessEnv> = {}): { requiredMs: number; overCap?: string } {
  const result = spawnSync("bun", ["scripts/local-gate.ts", "push-budget"], { cwd: f.dir, env: { ...f.env, ...extra }, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
const PRIVACY = "scripts/privacy-publication-gate.ts";
/** A direct push, with no caller deadline and no publisher. */
function push(f: Branch, extra: Partial<NodeJS.ProcessEnv> = {}) {
  const env: NodeJS.ProcessEnv = { ...f.env, ...extra };
  for (const name of Object.keys(env)) if (name.startsWith("LLV_GATE_PUBLICATION_") || name === "LLV_GATE_PUSH_DEADLINE") delete env[name];
  const result = spawnSync("bash", [".githooks/pre-push"], { cwd: f.dir, env, encoding: "utf8" });
  expect(result.status === 0, result.stdout + result.stderr).toBe(!extra.HOOK_FAIL);
  return result.stderr;
}
/** The budget that push chose, read off a clock stopped at `now`. */
function direct(f: Branch, extra: Partial<NodeJS.ProcessEnv> = {}, now = NOW) {
  const clock = f.writablePath(".git/clock.ts"), deadlines = f.writablePath(".git/deadlines");
  // The routed dispatcher has no shell slot. Record the deadline at the
  // real launch on both paths, before a privacy refusal can stop the child.
  fs.writeFileSync(clock, `
    Date.now = () => ${now};
    const spawn = Bun.spawn;
    Bun.spawn = (...args) => {
      const child = spawn(...args);
      const { cmd, env } = args[0];
      if (cmd?.includes("--admitted") && env?.LLV_GATE_PUSH_DEADLINE)
        require("node:fs").appendFileSync(${JSON.stringify(deadlines)}, env.LLV_GATE_PUSH_DEADLINE + "\\n");
      return child;
    };
  `);
  fs.writeFileSync(deadlines, "");
  const output = push(f, { ...extra, HOOK_CLOCK: clock });
  const seen = new Set(fs.readFileSync(deadlines, "utf8").split("\n").filter(Boolean));
  expect(seen.size).toBe(1);
  return { budgetMs: Number([...seen][0]) - now + PUBLICATION_PACK_MARGIN_MS, output };
}
/** With `runner`, the caller's gate runner settings, the publication stops
 * before its checks: only its budget is read. */
async function published(f: Branch, { afterDeadline = false, runner }: { afterDeadline?: boolean; runner?: Partial<NodeJS.ProcessEnv> } = {}) {
  const base = f.git("rev-parse", "origin/main").toString().trim();
  const http = await httpFixture(f), previous = loadPipelines();
  const plan = planned(f, runner);
  try {
    const subject = pipelineCorpus(2, 1)[1]!;
    Object.assign(subject, { project: "fixture", repoDir: path.join(path.dirname(f.dir), "source"), worktreeDir: f.dir, lastPassedCommit: f.head });
    subject.delivery = { target: { repository: "repo-fixture", remote: http.remote, branch: "refs/heads/main" },
      disposition: "owner", publish: "enabled", active: true, ownerId: subject.id, epoch: 1, journal: [] };
    if (afterDeadline) subject.publicationRecovery = { [f.head]: { sha: f.head, failures: 1, totalAttempts: 1, history: [{
      operationId: "prior", epoch: 1, at: "2026-01-01T00:00:00.000Z", retryAt: null, cause: "infrastructure-deadline", detail: "a check reached its deadline" }] } };
    savePipelines([subject]);
    let budgetMs = 0;
    const journalAtStart: string[] = [];
    const exec: ExecPort = async (command, args, cwd, env, options) => {
      if (args.includes("--publication-prepare")) {
        budgetMs = options?.timeoutMs ?? 0;
        journalAtStart.push(...findPipelineRecord(subject.id)!.delivery!.journal.map(entry => entry.reason));
        if (runner) return { code: 1, stdout: "", stderr: "stopped by the fixture" };
      }
      return realExec(command, args, cwd, { ...f.env, ...runner, ...env }, options);
    };
    const result = await publishPipelineBranch(subject, exec, { acceptedSha: f.head });
    expect(result).toMatchObject(runner ? { ok: false } : { ok: true, sha: f.head });
    return { plan, budgetMs, journalAtStart };
  } finally {
    savePipelines(previous);
    http.close();
    // A successful push can advance the tracking ref. The direct hook must
    // still see the same changed files when it prices the branch again.
    f.git("update-ref", "refs/remotes/origin/main", base);
  }
}

test("the publisher and the direct hook give a wide branch one budget above the path rule", async () => {
  const f = branch(80);
  const { plan, budgetMs } = await published(f);
  expect(plan.requiredMs).toBeGreaterThan(DEFAULT_PUBLICATION_PUSH_MS);
  expect(plan.requiredMs).toBeLessThan(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  expect(budgetMs).toBe(plan.requiredMs);
  // Forget the publication's passes and recorded times: the hook plans the same work.
  fs.rmSync(f.writablePath(".git/delegatus-gate"), { recursive: true, force: true });
  expect(direct(f).budgetMs).toBe(budgetMs);
}, 120_000);

test.skipIf(process.platform !== "linux")("a portable publisher and direct hook both budget for serial nested fixtures", async () => {
  const f = branch(10, 1_000, true);
  const runner = { LLV_PORTABLE_TEST_RUNNER_PID: String(process.pid), LLV_GATE_TEST_RUNNERS: "4", LLV_GATE_RUNNER: "off" };
  recordTestDurations(f.dir, "this machine", f.files,
    f.files.map(file => `touched-tests: head file ${file}: 90000ms wall; 0 failures; complete`).join("\n"));
  const { plan, budgetMs } = await published(f, { runner });
  expect(plan.requiredMs).toBeGreaterThanOrEqual(25 * 60_000);
  expect(budgetMs).toBe(plan.requiredMs);
  expect(direct(f, { ...runner, HOOK_FAIL: PRIVACY }, Date.now()).budgetMs).toBe(budgetMs);
}, 120_000);

test("times the hook read from its comparator size the next push", () => {
  const f = branch(80, 150_000);
  const counted = planned(f);
  expect(counted.overCap).toBeUndefined();
  // The store ages by file time, so this push runs on the real clock.
  push(f);
  expect(readTestDurations(f.dir, "this machine").get(f.files[0]!)).toBe(150_000);
  const timed = planned(f);
  expect(timed.requiredMs).toBeGreaterThan(counted.requiredMs);
  expect(timed.overCap).toMatch(/\([1-9]\d* with recorded times\) need about 5\d minutes/);
}, 90_000);

test("a step's times are kept for the place that ran it", async () => {
  const f = branch(1), file = f.files[0]!;
  const run = (ms: number, routed: boolean) => runSteps("pre-push", [{ name: "touched tests", command: ["bun", `./${file}`] }], {
    root: f.dir, deadline: null, logDir: f.writablePath(".git"), say: () => {}, routed: () => routed,
    prepare: () => ({ command: ["/bin/sh", "-c", `echo "touched-tests: head file ${file}: ${ms}ms wall; 0 failures; complete"`], env: f.env }) });
  await run(2_000, true);
  expect(readTestDurations(f.dir, "this machine").size).toBe(0);
  await run(5_000, false);
  expect(readTestDurations(f.dir, "test machine").get(file)).toBe(2_000);
  expect(readTestDurations(f.dir, "this machine").get(file)).toBe(5_000);
}, 60_000);

// Routing exists only on Linux (runnerPreference).
test.skipIf(process.platform !== "linux")("the publisher and the direct hook price a push for the place its runner setting names", async () => {
  const f = branch(80), config = f.writablePath(".git/gate-runner.json");
  fs.writeFileSync(config, JSON.stringify({ ssh: "runner-alias", dgRun: { project: "fixture-gate" } }));
  // A test process never routes; these stand for an agent's push.
  const routed = { NODE_ENV: undefined, LLV_GATE_RUNNER: "", LLV_GATE_RUNNER_CONFIG: config };
  const off = { ...routed, LLV_GATE_RUNNER: "off" };
  const record = (place: ExecutionPlace, ms: number) => recordTestDurations(f.dir, place, f.files,
    f.files.map(file => `touched-tests: head file ${file}: ${ms}ms wall; 0 failures; complete`).join("\n"));
  const counted = planned(f, off).requiredMs;
  expect(planned(f, routed).requiredMs).toBe(counted);
  record("test machine", 60_000);
  const there = planned(f, routed).requiredMs;
  expect(there).toBeGreaterThan(counted);
  expect(planned(f, off).requiredMs).toBe(counted);
  record("this machine", 80_000);
  const here = planned(f, off).requiredMs;
  expect(here).toBeGreaterThan(there);
  expect(planned(f, routed).requiredMs).toBe(there);
  expect((await published(f, { runner: routed })).budgetMs).toBe(there);
  // A refused privacy check ends the push before anything is sent.
  // The clock stops now, because the recorded times age by file time.
  expect(direct(f, { ...routed, HOOK_FAIL: PRIVACY }, Date.now()).budgetMs).toBe(there);
  expect(direct(f, { ...off, HOOK_FAIL: PRIVACY }, Date.now()).budgetMs).toBe(here);
}, 120_000);

test("a plan over the cap is named before its checks start, by the hook and in the lane's journal", async () => {
  const f = branch(420);
  const publisher = await published(f);
  const { overCap } = publisher.plan;
  expect(overCap).toMatch(/exceeds the 45-minute cap: \d+ checks with \d+ test files/);
  expect(publisher.budgetMs).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  expect(publisher.journalAtStart).toContain(overCap!);
  fs.rmSync(f.writablePath(".git/delegatus-gate"), { recursive: true, force: true });
  const hook = direct(f);
  expect(hook.budgetMs).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  const lines = hook.output.split("\n");
  const named = lines.findIndex(line => line.startsWith("pre-push: plan size: "));
  expect(named).toBeGreaterThanOrEqual(0);
  expect(named).toBeLessThan(lines.indexOf("pre-push: privacy"));
}, 120_000);

test("a retry after a missed deadline gets the cap for any plan", async () => {
  const f = branch(1);
  expect((await published(f, { afterDeadline: true })).budgetMs).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
}, 60_000);
