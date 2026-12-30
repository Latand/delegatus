import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { instanceCpuPrioritySource } from "../src/lib/runtime/cpuAdmissionScope";
import { cpuPriorityEnv } from "../src/lib/runtime/cpuPriority";
import { bindMergerContract } from "../src/lib/pipelines/mergerContract.fixture";
import { isolatedEnvironment } from "./local-gate";
import { commandRunner, git, type RunState } from "./merge-batch";
import { cleanupBatchFixtures, isBatchMerge, isolateBatchGateLocks, landingFixture, restartBatch } from "./merge-batch.fixture";

let restoreGateLocks: () => void;
const cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(() => { restoreGateLocks = isolateBatchGateLocks(); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  cleanupBatchFixtures();
});
afterAll(() => restoreGateLocks());

const HAND_MADE_BRANCH = "merge-batch/33333333-3333-3333-3333-333333333333";

/** A merger stage on a lane that already carries a producer's commit, driving
 * the real command line under the real stage guard. Its forge is this process,
 * reached through a `gh` on PATH, so the forge's own Git writes stay outside
 * the stage. Every remote is a local bare repository. */
async function stage() {
  const f = landingFixture();
  const lane = join(f.root, "lane"), bin = join(f.root, "bin"), stateFile = f.batch.stateFile;
  const head = f.addPr(12, "a.txt", "reviewed change\n");
  git(f.repo, ["worktree", "add", "-b", "pipeline/lane", lane, "main"]);
  writeFileSync(join(lane, "produced.txt"), "earlier stage of this lane\n");
  git(lane, ["add", "."]); git(lane, ["commit", "-m", "Producer output"]);
  git(lane, ["push", "origin", "pipeline/lane"]);

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try { return new Response(await f.batch.gh(await request.json() as string[])); }
    catch (error) { return new Response(String(error), { status: 500 }); }
  } });
  cleanups.push(() => server.stop(true));
  mkdirSync(bin);
  const client = join(bin, "gh.ts");
  writeFileSync(client, `const answer = await fetch(${JSON.stringify(server.url.href)}, { method: "POST", body: JSON.stringify(process.argv.slice(2)) });
console.log(await answer.text());
if (!answer.ok) process.exit(1);
export {};
`);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec '${process.execPath}' '${client}' "$@"\n`, { mode: 0o700 });
  // Every gate command reaches this in place of Bun and passes.
  const passing = join(bin, "passing-gate");
  writeFileSync(passing, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

  const contract = await bindMergerContract(lane, `merge-batch-stage-${f.root.split("/").at(-1)}`, {
    ...isolatedEnvironment(join(f.root, "isolated"), process.env), TMPDIR: f.root, PATH: `${bin}:${process.env.PATH}`,
    ...cpuPriorityEnv(instanceCpuPrioritySource([])),
    DELEGATUS_AGENT_CPU: "off", LLV_GATE_BUN: passing, LLV_GATE_LOCK_DIR: join(f.root, "gate-locks"),
  });
  cleanups.push(() => rmSync(contract.receipt, { recursive: true, force: true }));
  const cli = (...args: string[]) => commandRunner(lane, [process.execPath, join(import.meta.dir, "merge-batch.ts"), ...args], contract.env);
  const ok = async (...args: string[]) => {
    const result = await cli(...args);
    expect(result.code, result.output).toBe(0);
    return result.output;
  };
  return {
    ...f, lane, head, contract, cli, ok,
    state: () => JSON.parse(readFileSync(stateFile, "utf8")) as RunState,
    stageGit: (cwd: string, ...args: string[]) => commandRunner(cwd, ["git", ...args], { ...contract.env, LLV_SKIP_HOOKS: "1" }),
    remoteRef: (ref: string) => git(f.repo, ["ls-remote", "origin", ref]).split("\t")[0]!,
    refusal: () => existsSync(join(contract.receipt, "refused")) ? readFileSync(join(contract.receipt, "refused"), "utf8") : null,
    receiptFile: (tip: string) => join(contract.receipt, "batches", tip),
    moveMain: (file: string) => f.seed(file, "main moved\n"),
  };
}

test("a merger stage publishes and lands the batch it built and gated", async () => {
  const s = await stage();
  s.moveMain("later.txt");
  await s.ok("build", `12@${s.head}`);
  await s.ok("gate", "--local");
  const { tip, branch } = s.state();
  expect(await s.ok("land")).toContain("| #12 | merged ");
  expect(s.remoteRef(`refs/heads/${branch}`)).toBe(tip);
  expect(git(s.repo, ["show", "origin/main:a.txt"])).toBe("reviewed change");
  expect(s.calls.filter(isBatchMerge)).toHaveLength(1);
  expect(s.refusal()).toBeNull();
  // The lane keeps its own head, and the attempt settles without a refusal.
  expect(await s.contract.settle()).toBeNull();
}, 60_000);

test("a batch rebuilt on a moved main passes the same rule and an unreplaced tip does not", async () => {
  const s = await stage();
  await s.ok("build", `12@${s.head}`);
  await s.ok("gate", "--local");
  const before = s.state();
  s.moveMain("later.txt");
  const stale = await s.stageGit(before.work, "push", "origin", `${before.tip}:refs/heads/${before.branch}`);
  expect(stale.code).not.toBe(0);
  expect(stale.output).toContain("main moved after this tip was built");
  expect(s.remoteRef(`refs/heads/${before.branch}`)).toBe("");
  // Movement is no evidence against the stage: nothing marks it refused.
  expect(s.refusal()).toBeNull();

  await s.ok("land");
  const after = s.state();
  expect(after.tip).not.toBe(before.tip);
  expect(existsSync(s.receiptFile(after.tip))).toBe(true);
  expect(s.remoteRef(`refs/heads/${after.branch}`)).toBe(after.tip);
  expect(await s.contract.settle()).toBeNull();
}, 60_000);

test("a rebuilt tip inherits no receipt when the tip it replaces had none", async () => {
  const s = await stage();
  await s.ok("build", `12@${s.head}`);
  await s.ok("gate", "--local");
  rmSync(s.receiptFile(s.state().tip));
  s.moveMain("later.txt");
  const landed = await s.cli("land");
  expect(landed.code).toBe(1);
  expect(landed.output).toContain("no passing gate receipt for this tip");
  expect(s.remoteRef(`refs/heads/${s.state().branch}`)).toBe("");
}, 60_000);

test.each(["batch", "merge-batch"].flatMap(prefix =>
  ["no receipt", "forged receipt", "forged receipt, extra commit"].map(mode => [prefix, mode] as const)
))("a hand-made commit pushed to a %s branch is refused: %s", async (prefix, mode) => {
  const branch = HAND_MADE_BRANCH.replace("merge-batch", prefix);
  const s = await stage();
  const work = join(s.root, "hand-made");
  expect((await s.stageGit(s.lane, "worktree", "add", "-b", branch, work, "origin/main")).code).toBe(0);
  if (mode === "forged receipt, extra commit") {
    expect((await s.stageGit(work, "fetch", "origin", "refs/pull/12/head")).code).toBe(0);
    expect((await s.stageGit(work, "merge", "--squash", s.head)).code).toBe(0);
    expect((await s.stageGit(work, "commit", "-m", "Feature 12 (#12)")).code).toBe(0);
  }
  writeFileSync(join(work, "a.txt"), "unreviewed change\n");
  await s.stageGit(work, "add", ".");
  const made = await s.stageGit(work, "commit", "-m", "Feature 12 (#12)");
  expect(made.code, made.output).toBe(0);
  const tip = git(work, ["rev-parse", "HEAD"]);
  expect(existsSync(join(s.contract.receipt, "commits", tip))).toBe(true);
  if (mode !== "no receipt") {
    mkdirSync(join(s.contract.receipt, "batches"));
    writeFileSync(s.receiptFile(tip), `branch ${branch}\nmain ${git(work, ["rev-parse", "origin/main"])}\nmember 12 ${s.head}\n`);
    await s.stageGit(work, "fetch", "origin", "refs/pull/12/head");
  }
  const push = await s.stageGit(work, "push", "origin", `${tip}:refs/heads/${branch}`);
  expect(push.code).not.toBe(0);
  expect(push.output).toContain(`stage push refused: commit ${tip}`);
  expect(push.output).toContain(mode === "no receipt" ? "no passing gate receipt"
    : mode === "forged receipt" ? "differs from the reviewed head of #12" : "carries commits outside its members");
  expect(s.remoteRef(`refs/heads/${branch}`)).toBe("");
  expect(await s.contract.settle()).toMatchObject({ ok: false, error: expect.stringContaining("stage push refused") });
}, 60_000);

test.each(["refs/heads/main", "refs/heads/topic-12", "refs/heads/pipeline/lane", `refs/heads/${HAND_MADE_BRANCH}`])("a gated batch tip pushed to %s is refused", async ref => {
  const s = await stage();
  await s.ok("build", `12@${s.head}`);
  await s.ok("gate", "--local");
  const { tip, work, branch } = s.state();
  const before = s.remoteRef(ref);
  // The admitted ref in the same push carries the refused one no further.
  const push = await s.stageGit(work, "push", "--force", "origin", `${tip}:refs/heads/${branch}`, `${tip}:${ref}`);
  expect(push.code).not.toBe(0);
  expect(push.output).toContain(`stage push refused: commit ${tip}`);
  expect(s.remoteRef(ref)).toBe(before);
  expect(s.remoteRef(`refs/heads/${branch}`)).toBe("");
}, 60_000);

test("a batch without a passing gate stays unpublished by the script and by a direct push", async () => {
  const s = await stage();
  await s.ok("build", `12@${s.head}`);
  const { tip, work, branch } = s.state();
  const landed = await s.cli("land");
  expect(landed.code).toBe(1);
  expect(landed.output).toContain("Run gate --local, then land");
  // The script stops first, so the attempt can still gate and land.
  expect(s.refusal()).toBeNull();
  const push = await s.stageGit(work, "push", "origin", `${tip}:refs/heads/${branch}`);
  expect(push.code).not.toBe(0);
  expect(push.output).toContain("no passing gate receipt for this tip");
  expect(s.remoteRef(`refs/heads/${branch}`)).toBe("");
}, 60_000);

test("a refused publication names the guard's reason, the command and the next step", async () => {
  const s = await stage();
  await s.ok("build", `12@${s.head}`);
  await s.ok("gate", "--local");
  const { tip, branch } = s.state();
  rmSync(s.receiptFile(tip));
  const landed = await s.cli("land");
  expect(landed.code).toBe(1);
  expect(landed.output).toContain(`git push origin ${tip}:refs/heads/${branch} failed (exit 1)`);
  expect(landed.output).toContain(`stage push refused: commit ${tip} is not a gated merge batch of this attempt: no passing gate receipt`);
  expect(landed.output).toContain("Next step: ");
  expect(landed.output).not.toContain(s.root);
  expect(s.calls.some(args => args[1] === "create")).toBe(false);
}, 60_000);

test("a push that loses a race with main rebuilds and lands", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "reviewed change\n");
  await f.batch.build(`12@${head}`);
  await f.batch.gate();
  const first = f.batch.read().tip;
  const hooks = join(f.root, "hooks"), raced = join(f.root, "raced");
  mkdirSync(hooks);
  // Main advances after the script's last read, and the first push is stopped.
  writeFileSync(join(hooks, "pre-push"), `#!/bin/sh
[ ! -e '${raced}' ] || exit 0
: > '${raced}'
moved=$(git commit-tree 'origin/main^{tree}' -p origin/main -m 'Main moves')
git push -q origin "$moved:refs/heads/main"
exit 1
`);
  chmodSync(join(hooks, "pre-push"), 0o700);
  git(f.repo, ["config", "core.hooksPath", hooks]);
  const batch = restartBatch(f, async args => {
    // The fixture's forge merges from its own checkout of main.
    if (isBatchMerge(args)) git(f.repo, ["merge", "--ff-only", "origin/main"]);
    return f.batch.gh(args);
  });
  const landed = await batch.land();
  expect(existsSync(raced)).toBe(true);
  expect(landed.rows[0]!.status).toBe("merged");
  expect(landed.tip).not.toBe(first);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${landed.branch}`]).split("\t")[0]).toBe(landed.tip);
}, 60_000);

test("a stopped command's report keeps its own words and withholds credentials and home paths", async () => {
  // Loaded here so that every case above also runs on a base without it.
  const { failureReport } = await import("./merge-batch");
  const secret = ["fixture", "credential"].join("-");
  const home = ["", "home", "someone", "private checkout"].join("/");
  const f = landingFixture();
  let failure: unknown;
  try { git(f.repo, ["push", `file://user:${secret}@localhost${home}`, "main"]); } catch (error) { failure = error; }
  const report = failureReport(failure, "land");
  expect(report).toMatch(/^git push .* failed \(exit \d+\): /);
  expect(report).toContain("fatal: ");
  expect(report).toContain("Next step: the run state is kept. Clear the cause above, then run land again.");
  expect(report).not.toContain(secret);
  expect(report).not.toContain("someone");
  expect(failureReport(new Error("Merge outcome unknown", { cause: failure }), "land")).toContain("Cause: git push ");
});
