import { seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

setDefaultTimeout(60_000);

// A running merge stage finds its pull request behind main, merges main into
// the lane, and asks the controller to publish that merge. Only a verified
// clean integration of the remote's main is published; anything else still
// goes back to review.
const previousState = process.env.LLV_STATE_DIR;
const state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-merge-integration-"));
process.env.LLV_STATE_DIR = state;
seedForgeCommitAccount();
const { savePipelines, findPipelineRecord, buildPipeline } = await import("./store");
const { defaultPipelinePorts, patchPipeline, tickPipelines } = await import("./engine");
const { realExec } = await import("@/lib/workflows/provision");
const { projectIdentityFromRemote } = await import("@/lib/projects/identity");
const { registerPipelineTick } = await import("./controllerSignal");
const { mergerStage } = await import("./mergerContract.fixture");
const { pipelineCorpus } = await import("./fixtures/corpus");
const restore = registerPipelineTick(async () => {});
afterAll(() => {
  restore();
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(state, { recursive: true, force: true });
});

const STAGE_CONVERSATION = "conversation_merge_stage";
const STARTED = "2026-12-19T08:00:00.000Z";
const deliveryRemote = "https://github.com/example/widgets.git";
const mergeStageActor = { kind: "agent" as const, role: "merger", conversationId: STAGE_CONVERSATION };

let sequence = 0;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-merge-integration-repo-"));
  const repo = path.join(root, "source"); fs.mkdirSync(repo);
  const remote = path.join(root, "remote.git");
  const hookLog = path.join(root, "pre-push.log");
  let cwd = repo;
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", ...args], { cwd, encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-12-19T07:00:00Z", GIT_COMMITTER_DATE: "2026-12-19T07:00:00Z" } });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const commitFile = (file: string, text: string, message: string) => {
    fs.writeFileSync(path.join(cwd, file), text); git("add", "."); git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main"); git("init", "-q", "--bare", remote);
  // The repository's own pre-push: it records every push it was asked to admit.
  fs.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-push"), `#!/bin/sh\ncat >> '${hookLog}'\n`, { mode: 0o700 });
  const base = commitFile("shared.txt", "line one\nline two\n", "base");
  const id = `merge${String(++sequence).padStart(3, "0")}`;
  const stage = mergerStage({ id: "merge", role: { roleId: "merger" } });
  const lane = buildPipeline({ id, task: "Merge the reviewed lane", project: "fixture", repoDir: repo,
    stages: [stage], srcPath: null, srcConversationId: null, now: STARTED });
  const branch = lane.branch;
  git("checkout", "-q", "-b", branch);
  const passed = commitFile("lane.txt", "reviewed lane work\n", "reviewed lane work");
  git("config", `url.${remote}.insteadOf`, deliveryRemote);
  git("remote", "add", "origin", deliveryRemote);
  git("push", "-q", "--no-verify", "origin", "main", branch);
  fs.rmSync(hookLog, { force: true });
  git("checkout", "-q", "main");
  const checkout = lane.worktreeDir;
  git("worktree", "add", "-q", checkout, branch);
  // Main moves on after the lane's pull request was published.
  const mainTip = commitFile("main.txt", "main moved on\n", "main moves on");
  git("push", "-q", "--no-verify", "origin", "main");
  cwd = checkout;
  git("fetch", "-q", "origin", "main");

  Object.assign(lane, { baseBranch: "main", baseRef: base, lastPassedCommit: passed, publishedCommit: passed,
    state: "running", stateDetail: null, publication: "remote-branch", closedAt: null,
    cursor: { stageId: "merge", state: "running", input: null, activatedBy: null } });
  lane.delivery = { target: { repository: projectIdentityFromRemote(deliveryRemote, checkout)!.project, remote: deliveryRemote, branch: `refs/heads/${branch}` },
    disposition: "owner", publish: "enabled", ownerId: id, epoch: 1, active: true, journal: [] };
  const attempt = structuredClone(pipelineCorpus(1, 1)[0]!.runs[0]!.attempts[0]!);
  Object.assign(attempt, { n: 1, state: "running", effectiveRole: stage.effectiveRole, launchId: null,
    conversationId: STAGE_CONVERSATION, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: STARTED, completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null });
  lane.runs[0]!.attempts = [attempt];
  savePipelines([lane]);

  let pushes = 0;
  const ports = { ...defaultPipelinePorts(), exec: async (...args: Parameters<typeof realExec>) => {
    if (args[0] === "git" && args[1][0] === "push") pushes++;
    return realExec(...args);
  }, conversationAgentActive: async () => true, stageHostResident: async () => true,
  paneAgentAlive: async () => true, getFlow: () => null, worktreePresent: () => true };
  // The source checkout keeps main; main moves there and reaches the remote.
  const moveMain = (file: string, text: string, message: string) => {
    const lane = cwd; cwd = repo;
    try {
      const sha = commitFile(file, text, message);
      git("push", "-q", "--no-verify", "origin", "main");
      return sha;
    } finally { cwd = lane; }
  };
  const remoteTip = () => spawnSync("git", ["--git-dir", remote, "rev-parse", `refs/heads/${branch}`], { encoding: "utf8" }).stdout.trim();
  return { root, repo, checkout, remote, hookLog, lane, git, commitFile, moveMain, passed, mainTip, ports, remoteTip,
    pushes: () => pushes,
    current: () => findPipelineRecord(id)!,
    tick: async () => { for (let n = 0; n < 3; n++) await tickPipelines([], ports); },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

type Fixture = ReturnType<typeof fixture>;

function expectStageStillRunning(h: Fixture) {
  const current = h.current();
  expect(current).toMatchObject({ state: "running", cursor: { stageId: "merge", state: "running" }, lastPassedCommit: h.passed });
  expect(current.runs[0]!.attempts).toHaveLength(1);
  expect(current.runs[0]!.attempts[0]).toMatchObject({ state: "running", verdict: null, completedAt: null });
}

function expectNothingPublished(h: Fixture) {
  expect(h.current().delivery!.operation).toBeUndefined();
  expect(h.current().publishedCommit).toBe(h.passed);
  expect(h.remoteTip()).toBe(h.passed);
  expect(h.pushes()).toBe(0);
  expect(fs.existsSync(h.hookLog)).toBe(false);
}

function expectPublicationTrail(h: Fixture, merged: string, main: string, published: string) {
  const { journal, operation } = h.current().delivery!;
  const proof = journal.findIndex(row => row.reason.includes(`asked to publish ${merged}: a verified clean integration of origin/main at ${main} over published ${published}`));
  const execution = journal.findIndex(row => row.reason.startsWith(`publication ${operation!.id} via owner-action`));
  expect(proof).toBeGreaterThanOrEqual(0);
  expect(execution).toBeGreaterThan(proof);
  for (const index of [proof, execution]) {
    expect(journal[index]).toMatchObject({ kind: "recovery", conversationId: STAGE_CONVERSATION });
  }
}

test("a merge stage's clean main merge is published by the controller and the stage keeps running", async () => {
  const h = fixture();
  try {
    h.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main into the lane");
    const merged = h.git("rev-parse", "HEAD");
    const result = await patchPipeline(h.lane.id, { action: "publish", acceptedSha: merged }, h.ports, mergeStageActor);
    expect(result.error).toBeUndefined();
    expect(h.current().delivery!.operation).toMatchObject({ sha: merged, state: "pending" });
    expectStageStillRunning(h);
    await h.tick();
    expect(h.remoteTip()).toBe(merged);
    expect(h.current().publishedCommit).toBe(merged);
    expect(h.current().delivery!.operation).toMatchObject({ sha: merged, state: "settled", result: { ok: true, remote: "published", sha: merged } });
    // The push went through the repository's own pre-push, once.
    expect(h.pushes()).toBe(1);
    expect(fs.readFileSync(h.hookLog, "utf8")).toContain(`${merged} refs/heads/${h.lane.branch} ${h.passed}`);
    expectStageStillRunning(h);
    expectPublicationTrail(h, merged, h.mainTip, h.passed);

    // Main moves again while checks run: a second clean merge publishes the same way.
    const second = h.moveMain("second.txt", "main moved again\n", "main moves again");
    h.git("fetch", "-q", "origin", "main");
    h.git("merge", "-q", "--no-ff", second, "-m", "Merge origin/main into the lane again");
    const again = h.git("rev-parse", "HEAD");
    expect((await patchPipeline(h.lane.id, { action: "publish", acceptedSha: again.slice(0, 12) }, h.ports, mergeStageActor)).error).toBeUndefined();
    await h.tick();
    expect(h.remoteTip()).toBe(again);
    expect(h.current().publishedCommit).toBe(again);
    expect(h.pushes()).toBe(2);
    expectPublicationTrail(h, again, second, merged);
    expectStageStillRunning(h);
  } finally { h.cleanup(); }
});

test("the lane's creator or seat may ask on the stage's behalf; another conversation may not", async () => {
  const h = fixture();
  try {
    h.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main into the lane");
    const merged = h.git("rev-parse", "HEAD");
    const stranger = { kind: "agent" as const, role: "builder", conversationId: "conversation_somebody_else" };
    expect(await patchPipeline(h.lane.id, { action: "publish", acceptedSha: merged }, h.ports, stranger)).toMatchObject({ status: 403 });
    expect(await patchPipeline(h.lane.id, { action: "publish", acceptedSha: merged }, h.ports,
      undefined, undefined, undefined, false)).toMatchObject({ status: 403 });
    await h.tick();
    expectNothingPublished(h);
    // A direct user action is the operator.
    expect((await patchPipeline(h.lane.id, { action: "publish", acceptedSha: merged }, h.ports, { kind: "operator" })).error).toBeUndefined();
    await h.tick();
    expect(h.remoteTip()).toBe(merged);
    expectStageStillRunning(h);
  } finally { h.cleanup(); }
});

const refusals = {
  "conflict resolution": "a merge that cannot be proven clean",
  "extra lane work": "additional lane work beyond clean main merges",
  "extra merge content": "additional content or resolutions in a main merge",
  "merge of a moved tracking ref": "a merge from outside the configured main branch",
} as const;

for (const kind of Object.keys(refusals) as (keyof typeof refusals)[]) {
  test(`a merge stage's ${kind} is not published and still needs review`, async () => {
    const h = fixture();
    try {
      if (kind === "conflict resolution") {
        // Main and the lane both change the same line; the stage resolves it.
        h.moveMain("shared.txt", "line one from main\nline two\n", "main edits the shared line");
        h.commitFile("shared.txt", "line one from the lane\nline two\n", "the lane edits the shared line");
        h.git("push", "-q", "--no-verify", "origin", h.lane.branch);
        const lane = findPipelineRecord(h.lane.id)!;
        lane.lastPassedCommit = h.git("rev-parse", "HEAD"); lane.publishedCommit = lane.lastPassedCommit;
        savePipelines([lane]);
        h.git("fetch", "-q", "origin", "main");
        const conflicted = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "merge", "--no-ff", "origin/main", "-m", "Merge origin/main"],
          { cwd: h.checkout, encoding: "utf8" });
        expect(conflicted.status).not.toBe(0);
        fs.writeFileSync(path.join(h.checkout, "shared.txt"), "line one from main and the lane\nline two\n");
        h.git("add", "shared.txt"); h.git("commit", "-q", "--no-edit");
      } else if (kind === "merge of a moved tracking ref") {
        // A local commit dressed up as main: the remote's main never had it.
        h.git("checkout", "-q", "-b", "not-main", "origin/main");
        const fake = h.commitFile("injected.txt", "never reviewed\n", "not on main");
        h.git("checkout", "-q", h.lane.branch);
        h.git("update-ref", "refs/remotes/origin/main", fake);
        h.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main into the lane");
      } else {
        h.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main into the lane");
        if (kind === "extra lane work") h.commitFile("lane.txt", "unreviewed lane work\n", "more lane work");
        else {
          fs.writeFileSync(path.join(h.checkout, "lane.txt"), "unreviewed lane work\n");
          h.git("add", "."); h.git("commit", "-q", "--amend", "--no-edit");
        }
      }
      const head = h.git("rev-parse", "HEAD");
      const publishedBefore = h.current().publishedCommit!;
      const result = await patchPipeline(h.lane.id, { action: "publish", acceptedSha: head }, h.ports, mergeStageActor);
      expect(result.status).toBe(409);
      expect(result.error).toContain(refusals[kind]);
      expect(result.error).toContain("fresh review");
      await h.tick();
      expect(h.current().delivery!.operation).toBeUndefined();
      expect(h.current().publishedCommit).toBe(publishedBefore);
      expect(h.remoteTip()).toBe(publishedBefore);
      expect(fs.existsSync(h.hookLog)).toBe(false);
      expect(h.current()).toMatchObject({ state: "running", cursor: { stageId: "merge", state: "running" } });
      expect(h.current().runs[0]!.attempts[0]).toMatchObject({ state: "running", verdict: null });
    } finally { h.cleanup(); }
  });
}

test("a merge stage's integration needs a clean worktree at the named head", async () => {
  const h = fixture();
  try {
    h.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main into the lane");
    const merged = h.git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(h.checkout, "scratch.txt"), "left behind\n");
    expect(await patchPipeline(h.lane.id, { action: "publish", acceptedSha: merged }, h.ports, mergeStageActor)).toMatchObject({ status: 409,
      error: expect.stringContaining("uncommitted changes") });
    fs.rmSync(path.join(h.checkout, "scratch.txt"));
    // A SHA other than the worktree HEAD names nothing the stage can publish.
    expect(await patchPipeline(h.lane.id, { action: "publish", acceptedSha: h.mainTip }, h.ports, mergeStageActor)).toMatchObject({ status: 409 });
    await h.tick();
    expectNothingPublished(h);
    expectStageStillRunning(h);
  } finally { h.cleanup(); }
});

test("the running merger must keep its worktree clean through the remote read", async () => {
  const h = fixture();
  try {
    h.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main into the lane");
    const merged = h.git("rev-parse", "HEAD");
    const exec = h.ports.exec;
    h.ports.exec = async (...args) => {
      const result = await exec(...args);
      if (args[1][0] === "fetch") fs.writeFileSync(path.join(h.checkout, "late.txt"), "new work");
      return result;
    };
    expect(await patchPipeline(h.lane.id, { action: "publish", acceptedSha: merged }, h.ports, mergeStageActor))
      .toMatchObject({ status: 409, error: expect.stringContaining("uncommitted changes") });
    expectNothingPublished(h);
    expectStageStillRunning(h);
  } finally { h.cleanup(); }
});

test("a running stage of another role cannot publish a moved head", async () => {
  const h = fixture();
  try {
    const lane = findPipelineRecord(h.lane.id)!;
    const builder = mergerStage({ id: "merge", role: { roleId: "builder" } });
    lane.stages = [builder]; lane.runs[0]!.attempts[0]!.effectiveRole = builder.effectiveRole;
    savePipelines([lane]);
    h.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge origin/main into the lane");
    const merged = h.git("rev-parse", "HEAD");
    expect(await patchPipeline(h.lane.id, { action: "publish", acceptedSha: merged }, h.ports, mergeStageActor)).toMatchObject({ status: 409,
      error: expect.stringContaining("parked passed stage") });
    await h.tick();
    expectNothingPublished(h);
  } finally { h.cleanup(); }
});
