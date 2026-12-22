import { afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createPublicationFixtures } from "./publicationHook.fixture";
import { readTestDurations } from "./gate-budget";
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
function branch(count: number, ms = 1_000) {
  const f = fixture();
  f.git("config", "core.hooksPath", "/dev/null");
  const files = Array.from({ length: count }, (_, index) => `src/wide/case${index}.test.ts`);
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

function planned(f: Branch): { requiredMs: number; overCap?: string } {
  const result = spawnSync("bun", ["scripts/local-gate.ts", "push-budget"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
/** A direct push, with no caller deadline and no publisher. */
function push(f: Branch, extra: Partial<NodeJS.ProcessEnv> = {}) {
  const env: NodeJS.ProcessEnv = { ...f.env, ...extra };
  for (const name of Object.keys(env)) if (name.startsWith("LLV_GATE_PUBLICATION_") || name === "LLV_GATE_PUSH_DEADLINE") delete env[name];
  const before = fs.existsSync(f.env.HOOK_LOG!) ? f.calls().length : 0;
  const result = spawnSync("bash", [".githooks/pre-push"], { cwd: f.dir, env, encoding: "utf8" });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const types = f.calls().slice(before).find(call => call.args[0] === "tsc")!;
  return { deadline: Number(types.deadline), output: result.stderr };
}
/** The budget that push chose, read off a stopped clock. */
function direct(f: Branch) {
  const clock = f.writablePath(".git/clock.ts");
  fs.writeFileSync(clock, `Date.now = () => ${NOW};\n`);
  const { deadline, output } = push(f, { HOOK_CLOCK: clock });
  return { budgetMs: deadline - NOW + PUBLICATION_PACK_MARGIN_MS, output };
}
async function published(f: Branch, afterDeadline = false) {
  const http = await httpFixture(f), previous = loadPipelines();
  const plan = planned(f);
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
      }
      return realExec(command, args, cwd, { ...f.env, ...env }, options);
    };
    const result = await publishPipelineBranch(subject, exec, { acceptedSha: f.head });
    expect(result).toMatchObject({ ok: true, sha: f.head });
    return { plan, budgetMs, journalAtStart };
  } finally { savePipelines(previous); http.close(); }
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

test("times the hook read from its comparator size the next push", () => {
  const f = branch(80, 150_000);
  const counted = planned(f);
  expect(counted.overCap).toBeUndefined();
  // The store ages by file time, so this push runs on the real clock.
  push(f);
  expect(readTestDurations(f.dir).get(f.files[0]!)).toBe(150_000);
  const timed = planned(f);
  expect(timed.requiredMs).toBeGreaterThan(counted.requiredMs);
  expect(timed.overCap).toMatch(/\([1-9]\d* with recorded times\) need about 5\d minutes/);
}, 90_000);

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
  expect((await published(f, true)).budgetMs).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
}, 60_000);
