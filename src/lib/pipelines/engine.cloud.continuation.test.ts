import { expect, test, harness, create as createLane, loadPipelines, savePipelines, patchPipeline, pipelineRevision, rawPatchPipeline, tickPipelines, fs, path, realProvisioningRepo } from "./engine.fixture";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { tickPipelinesController } from "./controllerPass";
import { pipelineArtifactsDir, selectPipelineControllerWork } from "./store";
import { setClaudeCloudTasks, setCodexCloudEnvironmentId } from "@/lib/projects/settings";
import { createClaudeCloudStageClient } from "./cloudClaudeClient";
import { fakeClaudeCloud } from "./claudeCloud.fixture";
import { PUBLICATION_PENDING_DETAIL } from "./headContinuation";
import { publicationChallenge } from "./publicationGrant";
import { CloudSubmissionNotStartedError } from "./cloudHostedClient";
import { HostedCloudError } from "./cloudHostedErrors";
import { create, stage, lane, attempt, fixture, step, submitted, taskId } from "./engine.cloud.fixture";

const failVerdict = 'Partial.\n\n```json\n{"status":"fail","findings":["P1 — existing.txt:1 the work is unfinished"]}\n```';
const passVerdict = 'Done.\n\n```json\n{"status":"pass","findings":[]}\n```';
const diffOf = (after: string, before = "before") => [
  "diff --git a/existing.txt b/existing.txt", "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", `-${before}`, `+${after}`, "",
].join("\n");

const builder = { ...stage, id: "build", role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}", next: null };
const fixer = { ...builder, id: "fix", role: { roleId: "builder", params: { mode: "apply-fixes" } }, next: "review" };
const reviewer = { ...stage, id: "review", next: null };
const failReason = "P1 — existing.txt:1 the work is unfinished";

/** A Codex Cloud builder in a real repository with a bare remote, before its
    first submission. */
async function cloudBuilder(name: string, stages: unknown[]) {
  const native = await realProvisioningRepo(name);
  const { repo, root, git, realExec } = native;
  fs.writeFileSync(path.join(repo, "existing.txt"), "before\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "base");
  const origin = path.join(root, "origin.git");
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(repo, "remote", "add", "origin", origin); await git(repo, "push", "origin", "main");
  const context = await fixture();
  const { h } = context;
  h.ports.exec = realExec;
  const { realProvisionExec } = await import("./git"); h.ports.provisionExec = realProvisionExec;
  await create(h.ports, stages as never,
    { publication: "remote-branch", repoDir: repo });
  setCodexCloudEnvironmentId(lane().project, "env-fixture");
  let reply = failVerdict, diff = diffOf("partial");
  h.ports.cloudClient!.readDiff = async () => diff;
  h.ports.cloudClient!.readFinalMessage = async () => ({ message: reply, model: "gpt-6.1-sol" });
  const remoteHead = async () => (await git(repo, "ls-remote", "--heads", "origin", `refs/heads/${lane().branch}`)).split("\t")[0]!;
  const head = () => git(lane().worktreeDir, "rev-parse", "HEAD");
  const publish = async (acceptedSha: string) => patchPipeline(lane().id, { action: "publish", acceptedSha }, h.ports);
  const settle = async (h2: typeof h) => { for (let i = 0; i < 4; i++) await step(h2); };
  const park = async () => { for (let i = 0; i < 6 && lane().state === "running"; i++) await step(h); expect(lane().state).toBe("needs_decision"); };
  return { ...context, ...native, origin, remoteHead, head, publish, settle, park, worktree: () => lane().worktreeDir,
    reply: (next: string) => { reply = next; }, diff: (next: string) => { diff = next; },
    cleanup: async () => { await settlePipelineControllerJobs(); fs.rmSync(native.root, { recursive: true, force: true }); } };
}

/** A clean retry leaves the failed export in private storage. For an explicit
    continuation the seat reviews and stages that exact patch before committing. */
async function stagePartialDiff(git: Awaited<ReturnType<typeof realProvisioningRepo>>["git"]) {
  const { id, worktreeDir } = lane();
  const cloud = attempt().cloud!;
  const patch = cloud.patch!;
  expect(patch.applied).toBeUndefined();
  expect(await git(worktreeDir, "status", "--porcelain")).toBe("");
  expect(await git(worktreeDir, "rev-parse", "HEAD")).toBe(cloud.headSha);
  const root = path.join(pipelineArtifactsDir(id), "cloud");
  const files = fs.readdirSync(root).map(key => path.join(root, key, patch.digest + ".patch"));
  const file = files.find(candidate => fs.existsSync(candidate));
  expect(file).toBeDefined();
  await git(worktreeDir, "apply", "--index", "--", file!);
  expect(await git(worktreeDir, "write-tree")).toBe(patch.tree);
}

/** The same builder after its first attempt returned a partial diff and a fail
    verdict, with that diff committed by the seat. */
async function partialCloudBuilder(name: string, stages: unknown[] = [builder]) {
  const f = await cloudBuilder(name, stages);
  await submitted(f.h);
  await f.park();
  const base = lane().lastPassedCommit;
  expect(attempt().verdict?.status).toBe("fail");
  if (attempt().effectiveRole.access === "read-write") {
    await stagePartialDiff(f.git);
    expect(await f.git(lane().worktreeDir, "diff", "--cached", "--name-only")).toBe("existing.txt");
    await f.git(lane().worktreeDir, "commit", "-m", "Land the partial cloud diff");
  }
  return { ...f, base };
}

/** The seat's own commit on top of the head the parked attempt started from. */
async function seatCommit(f: Awaited<ReturnType<typeof cloudBuilder>>) {
  fs.writeFileSync(path.join(f.worktree(), "existing.txt"), "seat work\n");
  await f.git(f.worktree(), "commit", "-am", "Seat work");
  return f.head();
}

const agentWithoutRole = { kind: "agent" as const, role: "worker", conversationId: "conversation-of-another-lane" };

test("a retry on Cloud before the head is published is refused and names the way forward", async () => {
  const f = await partialCloudBuilder("continuation-refusal");
  try {
    const { h, git } = f;
    expect(await f.remoteHead()).toBe(f.base);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(attempt().error).toContain("requires the clean accepted head on the published lane branch");
    expect(attempt().error).toContain("pipeline_action publish");
    expect(attempt().error).toContain("acceptedSha");
    expect(f.submits).toHaveLength(1);
    expect(await f.remoteHead()).toBe(f.base);
    expect(await git(f.worktree(), "rev-parse", "HEAD")).not.toBe(f.base);
  } finally { await f.cleanup(); }
}, 60_000);

test.each(["operator", "creator"] as const)("a failed Cloud stage's committed head is published for continuation and the next Cloud attempt starts from it (%s)", async requester => {
  const f = await partialCloudBuilder(`continuation-success-${requester}`);
  try {
    const { h, git, submits } = f;
    const head = await git(f.worktree(), "rev-parse", "HEAD");
    const firstAttempt = attempt().n;
    const creator = { kind: "agent" as const, role: "orchestrator", conversationId: "conversation_creator" };
    const published = await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, requester === "creator" ? creator : undefined);
    expect(published.error).toBeUndefined();
    expect(lane().state).toBe("needs_decision");
    // The publisher may already have run; either way it targets exactly this head.
    expect(lane().delivery?.operation).toMatchObject({ sha: head, requestKey: `review:build:${firstAttempt}` });
    await f.settle(h);
    // The head reached the lane branch; nothing was accepted or reviewed.
    expect(await f.remoteHead()).toBe(head);
    expect(lane().delivery?.operation?.state).toBe("settled");
    expect(lane().lastPassedCommit).toBe(f.base);
    expect(lane().state).toBe("needs_decision");
    const failed = lane().runs[0]!.attempts.find(item => item.n === firstAttempt)!;
    expect(failed.verdict?.status).toBe("fail");
    expect(failed.headContinuation).toMatchObject({ sha: head, parentSha: f.base,
      ...(requester === "creator" ? { by: "agent", conversationId: "conversation_creator" } : { by: "operator" }) });
    expect(lane().delivery?.journal?.some(entry => entry.reason.includes("not accepted or reviewed"))).toBe(true);

    const { acquireWorker, activeWorkers, releaseWorker } = await import("@/lib/state/workerSlots");
    const { setProjectWorkerLimit } = await import("@/lib/operator/workerLimit");
    const actor = { kind: "operator", via: "test" } as const;
    const project = lane().project;
    setProjectWorkerLimit(project, 1, actor, null);
    const blocker = await acquireWorker({ project, owner: "helper", generation: "one", kind: "helper",
      now: h.ports.now(), dispatch: true });
    expect(blocker.grant?.after).toBe(1);
    try {
      expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
      await step(h);
      expect(lane().workerRetry?.hold).toMatchObject({ running: 1, limit: 1 });
      expect(submits).toHaveLength(1);
      expect(await releaseWorker(blocker.grant!.id, "verified-exit")).toBeTrue();
      h.advanceWallClock(10_000);
      f.reply(passVerdict); f.diff(diffOf("complete", "partial"));
      await f.settle(h);
      expect(submits).toHaveLength(2);
      expect(attempt().workerGrant).toMatchObject({ kind: "cloud", before: 0, after: 1, limit: 1 });
      expect(attempt().workerGrant!.id).not.toBe(failed.workerGrant!.id);
      expect(activeWorkers()).toHaveLength(0);
    } finally {
      if (blocker.grant) await releaseWorker(blocker.grant.id, "verified-exit");
      setProjectWorkerLimit(project, null, actor, null);
    }
    expect(submits[1]!.headSha).toBe(head);
    expect(submits[1]!.prompt).toContain(`Start from exactly commit ${head}`);
    expect(attempt().cloud?.continuedFrom).toEqual({ sha: head, parentSha: f.base, attempt: firstAttempt });
    expect({ state: lane().state, detail: lane().stateDetail }).toMatchObject({ state: "completed" });
    expect(attempt().verdict?.status).toBe("pass");
    // The new result sits on top of the published head; the pass is its own.
    expect(await git(f.worktree(), "show", "HEAD:existing.txt")).toBe("complete");
    expect(await git(f.worktree(), "rev-parse", "HEAD~1")).toBe(head);
    expect(lane().lastPassedCommit).not.toBe(head);
    expect(await f.remoteHead()).toBe(lane().lastPassedCommit);
  } finally { await f.cleanup(); }
}, 90_000);

test.each(["stale", "changed"] as const)("a %s SHA directs a failed Cloud builder to publish before retrying", async shape => {
  const f = await partialCloudBuilder(`continuation-hint-${shape}`);
  try {
    const { ports } = f.h, exec = ports.exec, first = await f.head();
    let head = first;
    ports.exec = async (command, args, ...rest) => {
      const result = await exec(command, args, ...rest);
      if (shape === "changed" && head === first && args[0] === "rev-parse" && args[1] === "HEAD") {
        head = await seatCommit(f);
      }
      return result;
    };
    const refused = await f.publish(shape === "changed" ? first : "f".repeat(40));
    ports.exec = exec;
    if (shape === "changed") expect(head).not.toBe(first);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("pipeline_action publish");
    expect(refused.error).not.toContain("use retry-stage");
    expect((await f.publish(head)).error).toBeUndefined();
    expect(await f.remoteHead()).toBe(head);
    expect((await f.publish("f".repeat(40))).error).toContain("use retry-stage");
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, ports)).error).toBeUndefined();
    await step(f.h);
    await submitted(f.h);
    expect(attempt().n).toBe(2);
    expect(f.submits.map(input => input.headSha)).toEqual([f.base, head]);
  } finally { await f.cleanup(); }
}, 90_000);

test("publishing a failed stage's head refuses every unsafe request and changes nothing", async () => {
  const f = await partialCloudBuilder("continuation-guards");
  try {
    const { h, git } = f;
    const head = await git(f.worktree(), "rev-parse", "HEAD");
    const before = JSON.stringify(lane());
    // Only the creator, the project's seat or the operator may ask.
    expect(await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, agentWithoutRole)).toMatchObject({ status: 403 });
    // An uncommitted change makes the head unclean.
    fs.writeFileSync(path.join(f.worktree(), "unsaved.txt"), "keep\n");
    expect(await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports)).toMatchObject({ status: 409 });
    fs.rmSync(path.join(f.worktree(), "unsaved.txt"));
    // A commit that is neither the accepted head nor the worktree's HEAD.
    expect(await patchPipeline(lane().id, { action: "publish", acceptedSha: "0".repeat(40) }, h.ports)).toMatchObject({ status: 409 });
    expect(await f.remoteHead()).toBe(f.base);
    expect(JSON.stringify(lane())).toBe(before);
    expect(lane().runs[0]!.attempts.every(item => item.headContinuation === undefined)).toBe(true);
  } finally { await f.cleanup(); }
}, 60_000);

test("a creator replaced while the head is verified no longer publishes it", async () => {
  const f = await partialCloudBuilder("continuation-creator-race");
  try {
    const { h } = f, exec = h.ports.exec, head = await f.head();
    const creator = { kind: "agent" as const, role: "orchestrator", conversationId: "conversation_creator" };
    expect(lane().srcConversationId).toBe(creator.conversationId);
    let raced = 0;
    h.ports.exec = async (command, args, ...rest) => {
      const result = await exec(command, args, ...rest);
      // What set-src with overwrite stores for the lane's new creator.
      if (args[0] === "merge-base" && !raced++) savePipelines([{ ...lane(), srcConversationId: "conversation_successor" }]);
      return result;
    };
    const refused = await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, creator);
    h.ports.exec = exec;
    expect(raced).toBeGreaterThan(0);
    expect(refused).toMatchObject({ status: 403, error: expect.stringContaining("only the pipeline creator conversation") });
    await f.settle(h);
    expect(attempt().headContinuation).toBeUndefined();
    expect(lane()).toMatchObject({ stateDetail: failReason, lastPassedCommit: f.base });
    expect(await f.remoteHead()).toBe(f.base);
    // The lane's new creator may ask for the same head.
    expect((await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, { ...creator, conversationId: "conversation_successor" })).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(head);
  } finally { await f.cleanup(); }
}, 90_000);

test.each(["accepted", "published"] as const)("an unrelated head must be rebuilt on the %s history before Cloud retry", async history => {
  const f = await partialCloudBuilder(`continuation-unrelated-${history}`);
  try {
    const { h, git } = f;
    const first = await f.head();
    if (history === "published") expect((await f.publish(first)).error).toBeUndefined();
    const parent = history === "published" ? first : f.base;
    const parked = lane();
    // An orphan commit stands for a rewritten history that dropped the accepted head.
    const orphan = await git(f.worktree(), "commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-m", "Rewritten history");
    await git(f.worktree(), "reset", "--hard", orphan);
    const refused = await patchPipeline(lane().id, { action: "publish", acceptedSha: orphan }, h.ports);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("not an ancestor");
    expect(refused.error).toContain(f.base);
    expect(refused.error).toContain("published lane history");
    expect(refused.error).not.toContain("use retry-stage to continue from the current head");
    fs.writeFileSync(path.join(f.worktree(), "keep.txt"), "preserve this work\n");
    await git(f.worktree(), "add", "keep.txt");
    await git(f.worktree(), "commit", "-m", "Work on the unrelated branch");
    const work = await f.head();
    expect((await f.publish(work)).status).toBe(409);
    expect(await f.remoteHead()).toBe(parent);
    expect(lane()).toEqual(parked);
    await git(f.worktree(), "branch", "saved-work", work);
    await git(f.worktree(), "reset", "--hard", parent);
    await git(f.worktree(), "cherry-pick", "saved-work");
    const rebuilt = await f.head();
    expect(await git(f.worktree(), "rev-parse", "HEAD^")).toBe(parent);
    expect(await git(f.worktree(), "show", "HEAD:keep.txt")).toBe("preserve this work");
    expect((await f.publish(rebuilt)).error).toBeUndefined();
    expect(await f.remoteHead()).toBe(rebuilt);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await step(h);
    await submitted(h);
    expect(f.submits.map(input => input.headSha)).toEqual([f.base, rebuilt]);
    expect(lane().lastPassedCommit).toBe(f.base);
    expect(lane().runs[0]!.attempts[0]!.verdict?.status).toBe("fail");
  } finally { await f.cleanup(); }
}, 60_000);

test("a passed stage still refuses a moved head outside its parked publication, and says how to continue a failed one", async () => {
  const f = await partialCloudBuilder("continuation-passed");
  try {
    const { h, git } = f;
    const head = await git(f.worktree(), "rev-parse", "HEAD");
    const record = lane();
    const current = record.runs[0]!.attempts.at(-1)!;
    // The same record read as a pass that is not parked in committing is not a failed stage.
    current.verdict = { status: "pass", findings: [] };
    current.state = "passed";
    record.state = "running";
    savePipelines([record]);
    const refused = await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("requires a parked passed stage in committing");
    expect(refused.error).toContain("acceptedSha");
    expect(loadPipelines()[0]!.runs[0]!.attempts.every(item => item.headContinuation === undefined)).toBe(true);
    expect(await f.remoteHead()).toBe(f.base);
  } finally { await f.cleanup(); }
}, 60_000);

test("a continuation whose worktree was reset starts from the accepted head again", async () => {
  const f = await partialCloudBuilder("continuation-abandoned");
  try {
    const { h, git, submits } = f;
    const head = await git(f.worktree(), "rev-parse", "HEAD");
    expect((await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(head);
    // The seat drops the partial commit locally instead of continuing it.
    await git(f.worktree(), "reset", "--hard", f.base);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(attempt().cloud?.continuedFrom).toBeUndefined();
    expect(attempt().cloud?.headSha).toBe(f.base);
    // The remote lane branch is ahead of the accepted head, so the Cloud attempt is refused
    // and names the reset instead of a publication the fast-forward rule would refuse.
    expect(submits).toHaveLength(1);
    expect(attempt().error).toContain("published lane branch");
    expect(attempt().error).toContain(`Reset the lane worktree to ${head}`);
    expect(attempt().error).not.toContain("pipeline_action publish");
    // A different head that dropped the published one is refused with the same way back.
    fs.writeFileSync(path.join(f.worktree(), "existing.txt"), "other\n");
    await git(f.worktree(), "commit", "-am", "Diverge");
    const refused = await f.publish(await f.head());
    expect(refused.status).toBe(409);
    expect(refused.error).toContain(`Reset the lane worktree to ${head}`);
    expect(lane().runs[0]!.attempts.filter(item => item.headContinuation).map(item => item.headContinuation!.sha)).toEqual([head]);
    // Following it continues the lane.
    await git(f.worktree(), "reset", "--hard", head);
    f.reply(passVerdict); f.diff(diffOf("complete", "partial"));
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(submits.at(-1)!.headSha).toBe(head);
    expect(lane().state).toBe("completed");
  } finally { await f.cleanup(); }
}, 90_000);

test.each(["empty", "partial"] as const)("a continued fixer that fails again parks again and accepts nothing (%s diff)", async change => {
  const f = await partialCloudBuilder(`continuation-fixer-${change}`, [fixer, reviewer]);
  try {
    const { h, submits } = f;
    const head = await f.head();
    expect((await f.publish(head)).error).toBeUndefined();
    await f.settle(h);
    f.diff(change === "empty" ? "" : diffOf("partial two", "partial"));
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h); await f.settle(h);
    expect(attempt().cloud?.continuedFrom?.sha).toBe(head);
    expect({ state: lane().state, cursor: lane().cursor?.stageId }).toEqual({ state: "needs_decision", cursor: "fix" });
    expect(attempt()).toMatchObject({ n: 2, state: "failed" });
    expect(attempt().acceptedForReview).toBeUndefined();
    expect(lane().lastPassedCommit).toBe(f.base);
    expect(lane().runs.find(run => run.stageId === "review")?.attempts ?? []).toHaveLength(0);
    expect(submits).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 90_000);

test("a read-only stage never publishes a head for continuation and pays for no second run", async () => {
  const f = await partialCloudBuilder("continuation-read-only", [reviewer]);
  try {
    const { h, git, submits } = f;
    fs.writeFileSync(path.join(f.worktree(), "existing.txt"), "fixed\n");
    await git(f.worktree(), "commit", "-am", "Seat fix");
    const refused = await f.publish(await f.head());
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("read-only");
    expect(refused.error).not.toContain("pipeline_action publish");
    expect(attempt().headContinuation).toBeUndefined();
    expect(await f.remoteHead()).toBe(f.base);
    f.reply(passVerdict);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(submits).toHaveLength(1);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().error).toContain("read-only");
    expect(attempt().error).not.toContain("pipeline_action publish");
  } finally { await f.cleanup(); }
}, 90_000);

test("a retry before the publication settles is refused and the publication still lands", async () => {
  const f = await partialCloudBuilder("continuation-early-retry");
  try {
    const { h, submits } = f;
    const head = await f.head();
    const operator = { kind: "operator" } as never;
    expect((await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, operator)).error).toBeUndefined();
    for (const state of ["pending", "running"] as const) {
      const record = lane();
      record.delivery!.operation!.state = state;
      savePipelines([record]);
      const early = await rawPatchPipeline(lane().id, { action: "retry-stage" }, h.ports, operator);
      expect(early.status).toBe(409);
      expect(early.error).toContain("still being published");
      expect(lane().runs[0]!.attempts).toHaveLength(1);
      expect(lane().state).toBe("needs_decision");
      record.delivery!.operation!.state = "pending";
      savePipelines([record]);
    }
    await f.settle(h);
    expect(await f.remoteHead()).toBe(head);
    f.reply(passVerdict); f.diff(diffOf("complete", "partial"));
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(submits.map(item => item.headSha)).toEqual([f.base, head]);
    expect(lane().state).toBe("completed");
  } finally { await f.cleanup(); }
}, 90_000);

test("an answered decision waits for the publication of the stage's head instead of cancelling it", async () => {
  const f = await partialCloudBuilder("continuation-early-answer");
  try {
    const { h } = f;
    const head = await f.head();
    // The same stop, reported as a question instead of a failure.
    const record = lane();
    const parked = record.runs[0]!.attempts.at(-1)!;
    parked.state = "needs_decision"; parked.verdict = { status: "needs_decision", findings: [failReason] };
    savePipelines([record]);
    const operator = { kind: "operator" } as never;
    expect((await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, operator)).error).toBeUndefined();
    const answer = (clientRequestId: string) => rawPatchPipeline(lane().id, { action: "resolve-decision", clientRequestId, answer: "Continue.",
      expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) }, h.ports, operator);
    const early = await answer("answer-early");
    expect(early.status).toBe(409);
    expect(early.error).toContain("still being published");
    expect(lane().runs[0]!.attempts).toHaveLength(1);
    await f.settle(h);
    expect(await f.remoteHead()).toBe(head);
    expect((await answer("answer-settled")).error).toBeUndefined();
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(lane().lastPassedCommit).toBe(f.base);
  } finally { await f.cleanup(); }
}, 90_000);

const operator = { kind: "operator" } as never;

test.each(["success", "admission", "reservation", "transport"] as const)(
  "a fresh owner grant retries only the refused continuation (%s)", async boundary => {
    const f = await partialCloudBuilder(`continuation-grant-${boundary}`);
    try {
      const { ports } = f.h, exec = ports.exec, head = await f.head(), id = lane().id;
      const verdict = attempt().verdict;
      savePipelines([{ ...lane(), publicationRetryGate: {} }]);
      let pushes = 0, changeOnRead = "";
      const changeParent = () => {
        const row = lane();
        row.runs[0]!.attempts.at(-1)!.headContinuation!.parentSha = "a".repeat(40);
        savePipelines([row]);
      };
      ports.exec = async (command, args, ...rest) => {
        if (command === "git" && args[0] === "push") pushes++;
        const result = await exec(command, args, ...rest);
        if (changeOnRead && args[0] === changeOnRead) {
          changeOnRead = "";
          changeParent();
        }
        return result;
      };
      const allow = refusePushes(f.origin);
      expect((await f.publish(head)).error).toContain("REFUSED-BY-POLICY");
      allow();
      const refused = lane();
      const request = { action: "publish" as const, acceptedSha: head, publicationRetryChallenge: publicationChallenge(refused) };
      expect(request.publicationRetryChallenge).toBeTruthy();
      const retry = () => rawPatchPipeline(id, request, ports, operator);
      expect((await rawPatchPipeline(id, request, ports, agentWithoutRole)).status).toBe(403);
      for (const acceptedSha of [f.base, head.slice(0, 10), "f".repeat(40)]) {
        expect((await rawPatchPipeline(id, { ...request, acceptedSha }, ports, operator)).status).toBe(409);
      }
      const other = structuredClone(refused);
      other.delivery!.operation!.sha = other.runs[0]!.attempts.at(-1)!.headContinuation!.sha = "b".repeat(40);
      expect((await rawPatchPipeline(id, { ...request, publicationRetryChallenge: publicationChallenge(other) }, ports, operator)).status).toBe(409);
      expect(lane()).toEqual(refused);
      expect(pushes).toBe(1);
      if (boundary === "success") {
        const early = await rawPatchPipeline(id, { action: "retry-stage" }, ports, operator);
        expect(early.status).toBe(409);
        expect(early.error).toContain("get_pipeline");
        expect(early.error).toContain("publicationRetryChallenge");
        expect(early.error).toContain(`acceptedSha=${head}`);
        expect(lane()).toEqual(refused);
        expect(f.submits).toHaveLength(1);
      }
      if (boundary === "admission") {
        changeOnRead = "merge-base";
        expect((await retry()).status).toBe(409);
        expect(changeOnRead).toBe("");
        expect(lane().delivery!.operation).toEqual(refused.delivery!.operation);
        expect(pushes).toBe(1);
        return;
      }
      expect((await retry()).error).toBeUndefined();
      expect((await retry()).status).toBe(409);
      if (boundary === "reservation") changeParent();
      if (boundary === "transport") changeOnRead = "ls-remote";
      const { publishPipelineBranch } = await import("./git");
      const result = await publishPipelineBranch(lane(), ports.exec, { acceptedSha: head });
      expect(changeOnRead).toBe("");
      expect(result.ok).toBe(boundary === "success");
      expect(lane().delivery!.operation!.state).toBe("settled");
      expect((await retry()).status).toBe(409);
      expect(pushes).toBe(boundary === "success" ? 2 : 1);
      expect(await f.remoteHead()).toBe(boundary === "success" ? head : f.base);
      expect(lane()).toMatchObject({ state: "needs_decision", lastPassedCommit: f.base });
      expect(attempt().verdict).toEqual(verdict);
      expect(attempt().acceptedForReview).not.toBe(true);
      if (boundary === "success") {
        expect(publicationChallenge(lane())).toBeUndefined();
        expect((await patchPipeline(id, { action: "retry-stage" }, ports)).error).toBeUndefined();
        await step(f.h);
        await submitted(f.h);
        expect(attempt().n).toBe(2);
        expect(f.submits.map(input => input.headSha)).toEqual([f.base, head]);
        expect(lane().lastPassedCommit).toBe(f.base);
        expect(attempt().cloud?.continuedFrom).toEqual({ sha: head, parentSha: f.base, attempt: 1 });
        expect(pushes).toBe(2);
      }
    } finally { await f.cleanup(); }
  }, 90_000);

test.each(["pause", "override"] as const)("a fresh grant replaces a continuation reservation superseded by %s", async change => {
  const f = await partialCloudBuilder(`continuation-superseded-${change}`);
  try {
    const { ports } = f.h, exec = ports.exec, id = lane().id, head = await f.head(), verdict = attempt().verdict;
    savePipelines([{ ...lane(), publicationRetryGate: {} }]);
    const allow = refusePushes(f.origin);
    expect((await f.publish(head)).error).toContain("REFUSED-BY-POLICY");
    allow();
    let pushes = 0;
    ports.exec = async (command, args, ...rest) => {
      if (command === "git" && args[0] === "push") pushes++;
      return exec(command, args, ...rest);
    };
    const publish = (publicationRetryChallenge: string | undefined) =>
      rawPatchPipeline(id, { action: "publish", acceptedSha: head, publicationRetryChallenge }, ports, operator);
    const stale = publicationChallenge(lane());
    expect((await publish(stale)).error).toBeUndefined();
    const reservation = lane().delivery!.operation!;
    expect(reservation.state).toBe("pending");
    if (change === "pause") {
      expect((await rawPatchPipeline(id, { action: "pause", reason: "hold" }, ports, operator)).error).toBeUndefined();
      expect((await rawPatchPipeline(id, { action: "resume" }, ports, operator)).error).toBeUndefined();
    } else {
      expect((await rawPatchPipeline(id, { action: "override-stage", stageId: "build", runtime: "local" }, ports, operator)).error).toBeUndefined();
    }
    await f.settle(f.h);
    expect(lane().delivery!.operation).toMatchObject({ id: reservation.id, state: "settled", result: { outcome: "superseded" } });
    expect(pushes).toBe(0);
    expect(await f.remoteHead()).toBe(f.base);
    const fresh = publicationChallenge(lane());
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(stale);
    expect((await publish(stale)).status).toBe(409);
    expect((await publish(fresh)).error).toBeUndefined();
    expect((await publish(fresh)).status).toBe(409);
    await f.settle(f.h);
    expect((await publish(fresh)).status).toBe(409);
    expect(lane().publicationRecovery?.[head]?.history.filter(entry => entry.operationId === reservation.id))
      .toEqual([expect.objectContaining({ cause: "superseded", retryAt: null })]);
    expect(pushes).toBe(1);
    expect(await f.remoteHead()).toBe(head);
    expect(lane()).toMatchObject({ state: "needs_decision", lastPassedCommit: f.base });
    expect(attempt().verdict).toEqual(verdict);
    expect(attempt().acceptedForReview).not.toBe(true);
  } finally { await f.cleanup(); }
}, 90_000);

test.each(["answer", "reset", "local"] as const)("a gated continuation preserves the owner's recovery route (%s)", async route => {
  const f = await partialCloudBuilder(`continuation-retry-${route}`);
  try {
    const { ports } = f.h, id = lane().id, first = await f.head();
    const row = lane();
    row.publicationRetryGate = {};
    if (route === "answer") {
      const parked = row.runs[0]!.attempts.at(-1)!;
      parked.state = "needs_decision";
      parked.verdict = { status: "needs_decision", findings: [failReason] };
    }
    savePipelines([row]);
    if (route === "reset") {
      expect((await f.publish(first)).error).toBeUndefined();
      await seatCommit(f);
    }
    const head = await f.head(), allow = refusePushes(f.origin);
    expect((await f.publish(head)).error).toContain("REFUSED-BY-POLICY");
    allow();
    const retry = () => patchPipeline(id, { action: "retry-stage" }, ports, operator);
    if (route === "answer") {
      const answer = (clientRequestId: string) => rawPatchPipeline(id, { action: "resolve-decision", clientRequestId, answer: "Continue.",
        expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) }, ports, operator);
      expect(await answer("early-answer")).toMatchObject({ status: 409, error: expect.stringContaining(`acceptedSha=${head}`) });
      expect(attempt().n).toBe(1);
      expect((await patchPipeline(id, { action: "publish", acceptedSha: head, publicationRetryChallenge: publicationChallenge(lane()) }, ports)).error).toBeUndefined();
      expect((await answer("after-push")).error).toBeUndefined();
    } else if (route === "reset") {
      expect(await f.remoteHead()).toBe(first);
      await f.git(f.worktree(), "reset", "--hard", first);
      const exec = ports.exec;
      ports.exec = async (command, args, ...rest) => {
        const result = await exec(command, args, ...rest);
        if (args[0] === "rev-parse" && args[1] === "HEAD") savePipelines([{ ...lane(), controlGeneration: "changed" }]);
        return result;
      };
      expect((await retry()).status).toBe(409);
      ports.exec = exec;
      expect((await retry()).error).toBeUndefined();
    } else {
      expect((await rawPatchPipeline(id, { action: "override-stage", stageId: "build", runtime: "local" }, ports, operator)).error).toBeUndefined();
      expect((await retry()).error).toBeUndefined();
      expect(await f.remoteHead()).toBe(f.base);
      return;
    }
    await step(f.h);
    await submitted(f.h);
    expect(f.submits.map(input => input.headSha)).toEqual([f.base, first]);
    expect(lane().lastPassedCommit).toBe(f.base);
  } finally { await f.cleanup(); }
}, 90_000);

test.each(["merge", "reset"] as const)("a fresh grant publishes the replacement continuation after %s", async route => {
  const f = await partialCloudBuilder(`continuation-replacement-${route}`);
  try {
    const { h, git, submits } = f, id = lane().id, first = await f.head();
    savePipelines([{ ...lane(), publicationRetryGate: {} }]);
    const retry = () => patchPipeline(id, { action: "retry-stage" }, h.ports);
    const { viewerMcpBindings, productionDomainDependencies, viewerMcpToolPolicy } = await import("@/lib/mcp/bindings");
    const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
    const domain: import("@/lib/mcp/bindings").ViewerMcpDomainDependencies = {
      ...productionDomainDependencies,
      callerAttribution: () => ({ kind: "agent", conversationId: "conversation_creator", role: "builder" }),
      attentionAuthority: () => ({ kind: "worker", conversationId: "conversation_creator", role: "builder" }),
      patchPipeline: (id, req, _ports, actor, assert) => rawPatchPipeline(id, req, h.ports, actor, assert),
    };
    const service = createMcpToolService(viewerMcpBindings(undefined, undefined, domain), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain));
    const read = async (publicationRetrySha?: string, scope: { full?: boolean; stageId?: string } = {}) => {
      const answer = await service.callTool("get_pipeline", { pipelineId: id, publicationRetrySha, ...scope });
      if (!answer.ok) throw new Error(answer.error);
      expect(answer.publicationRetryChallenge).toHaveLength(64);
      if (typeof answer.publicationRetryChallenge !== "string") throw new Error("Missing retry challenge");
      return answer.publicationRetryChallenge;
    };
    let remote = first, refused = first;
    if (route === "merge") {
      const tree = await git(f.worktree(), "rev-parse", `${f.base}^{tree}`);
      remote = await git(f.worktree(), "commit-tree", tree, "-p", f.base, "-m", "Other published work");
      await git(f.worktree(), "push", "origin", `${remote}:refs/heads/${lane().branch}`);
      expect((await f.publish(first)).error).toContain("fetch and merge");
    } else {
      expect((await f.publish(first)).error).toBeUndefined();
      refused = await seatCommit(f);
      const allow = refusePushes(f.origin);
      expect((await f.publish(refused)).error).toContain("REFUSED-BY-POLICY");
      allow();
    }
    const old = await read(), original = lane(), after = original.publicationRetryGate!.after;
    expect(old).toBeTruthy();
    expect(after).toBeTruthy();
    if (route === "merge") {
      await git(f.worktree(), "fetch", "origin", lane().branch);
      await git(f.worktree(), "merge", "--no-edit", "FETCH_HEAD");
    } else {
      await git(f.worktree(), "reset", "--hard", first);
      f.diff(diffOf("two", "partial"));
      expect((await retry()).error).toBeUndefined();
      await f.settle(h);
      expect(attempt()).toMatchObject({ n: 2, state: "failed" });
      await stagePartialDiff(git);
      await git(f.worktree(), "commit", "-m", "Continue from the previous published head");
    }
    const clean = await f.head(), before = lane(), failed = before.runs[0]!.attempts;
    expect(before.publicationRetryGate?.after).toBe(after);
    expect(await git(f.worktree(), "status", "--porcelain")).toBe("");
    const publish = (publicationRetryChallenge: string, acceptedSha = clean) =>
      rawPatchPipeline(id, { action: "publish", acceptedSha, publicationRetryChallenge }, h.ports, operator);
    expect((await publish(old)).status).toBe(409);
    const challenge = await read(clean);
    expect(challenge).toBeTruthy();
    for (const scope of [{ full: true }, { stageId: "build" }]) {
      expect(await read(clean, scope)).toBe(challenge);
    }
    const { GET } = await import("@/app/api/pipelines/[id]/route");
    const { NextRequest } = await import("next/server");
    const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
    const response = await GET(new NextRequest(`http://127.0.0.1/api/pipelines/${id}?publicationRetrySha=${clean}`,
      { headers: { cookie: `llv_operator=${soloBrowserSession()}` } }),
      { params: Promise.resolve({ id }) });
    expect(await response.json()).toMatchObject({ ok: true, publicationRetryChallenge: challenge });
    if (route === "reset") {
      // Even a challenge for the right SHA must have the current attempt.
      expect((await publish(publicationChallenge(original, clean)!)).status).toBe(409);
    }
    const early = await retry();
    expect(early.status).toBe(409);
    expect(early.error).toContain(`publicationRetrySha=${clean}`);
    expect((await publish(challenge, refused)).status).toBe(409);
    expect((await publish(challenge, clean.slice(0, 10))).status).toBe(409);
    const request = { action: "publish" as const, acceptedSha: clean, publicationRetryChallenge: challenge };
    expect((await rawPatchPipeline(id, request, h.ports, agentWithoutRole)).status).toBe(403);
    expect((await rawPatchPipeline(id, request, h.ports, operator, undefined, undefined, false)).status).toBe(403);
    fs.writeFileSync(path.join(f.worktree(), "unsaved.txt"), "keep\n");
    expect((await publish(challenge)).status).toBe(409);
    fs.rmSync(path.join(f.worktree(), "unsaved.txt"));
    // Keep just one side of the merge, or drop the published start of attempt 2.
    const tree = await git(f.worktree(), "rev-parse", `${clean}^{tree}`);
    for (const parent of route === "merge" ? [remote, first] : [f.base]) {
      const dropped = await git(f.worktree(), "commit-tree", tree, "-p", parent, "-m", "Missing history");
      await git(f.worktree(), "reset", "--hard", dropped);
      const rejected = await publish(await read(dropped), dropped);
      expect(rejected.status).toBe(409);
      expect(rejected.error).toContain(parent === remote ? first : remote);
    }
    await git(f.worktree(), "reset", "--hard", clean);
    expect(await f.remoteHead()).toBe(remote);
    expect(lane()).toEqual(before);
    let pushes = 0;
    const exec = h.ports.exec;
    h.ports.exec = async (command, args, ...rest) => {
      if (command === "git" && args[0] === "push") pushes++;
      return exec(command, args, ...rest);
    };
    const admitted = await service.callTool("pipeline_action", { pipelineId: id, clientRequestId: "publish-replacement", ...request });
    expect(admitted.ok, admitted.ok ? "" : admitted.error).toBe(true);
    expect(challenge).not.toBe(old);
    expect((await publish(challenge)).status).toBe(409);
    await f.settle(h);
    expect((await publish(old)).status).toBe(409);
    expect((await publish(challenge)).status).toBe(409);
    expect(pushes).toBe(1);
    expect(await f.remoteHead()).toBe(clean);
    await git(f.worktree(), "merge-base", "--is-ancestor", remote, clean);
    await git(f.worktree(), "merge-base", "--is-ancestor", first, clean);
    expect(attempt().headContinuation).toMatchObject({ sha: clean, parentSha: f.base });
    expect((await retry()).error).toBeUndefined();
    await step(h);
    await submitted(h);
    expect(submits.map(input => input.headSha)).toEqual(route === "merge" ? [f.base, clean] : [f.base, first, clean]);
    expect(attempt().cloud?.continuedFrom).toEqual({ sha: clean, parentSha: f.base, attempt: failed.length });
    const continued = lane();
    expect(continued.lastPassedCommit).toBe(f.base);
    expect(continued.reviewPending).toEqual(before.reviewPending);
    expect(continued.reviewGrants).toEqual(before.reviewGrants);
    expect(continued.reviewAcceptances).toEqual(before.reviewAcceptances);
    for (const [i, prior] of failed.entries()) {
      const retained = continued.runs[0]!.attempts[i]!;
      expect(retained.verdict).toEqual(prior.verdict);
      expect(retained.verdict?.status).toBe("fail");
      expect(retained.acceptedForReview).not.toBe(true);
      expect(retained.expectedReviewHeadSha).toEqual(prior.expectedReviewHeadSha);
      expect(retained.reviewHeadSha).toEqual(prior.reviewHeadSha);
    }
  } finally { await f.cleanup(); }
}, 90_000);

/** Another lane for the same branch, as creation records it. */
async function competingLane(name: string, owner = lane()) {
  const { buildPipeline, createPipelineWithDelivery } = await import("./store");
  const other = buildPipeline({ id: name, task: "Compare", project: owner.project, repoDir: owner.repoDir, now: owner.createdAt,
    srcPath: null, srcConversationId: null, stages: structuredClone(owner.stages) } as never);
  other.state = "paused"; other.pausedState = "running";
  await createPipelineWithDelivery(other, owner.delivery!.target as never);
  return loadPipelines().find(row => row.id === name)!;
}

test.each(["retry", "answer", "paused"] as const)("a takeover before the push starts leaves the old lane free to continue (%s)", async route => {
  const f = await partialCloudBuilder(`continuation-takeover-${route}`);
  try {
    const { h } = f, id = lane().id, head = await f.head();
    const mine = () => loadPipelines().find(row => row.id === id)!;
    if (route === "answer") {
      const record = lane(), parked = record.runs[0]!.attempts.at(-1)!;
      parked.state = "needs_decision"; parked.verdict = { status: "needs_decision", findings: [failReason] };
      savePipelines([record]);
    }
    expect((await rawPatchPipeline(id, { action: "publish", acceptedSha: head }, h.ports, operator)).error).toBeUndefined();
    expect((await rawPatchPipeline(id, { action: "retry-stage" }, h.ports, operator)).status).toBe(409);
    if (route === "paused") expect((await rawPatchPipeline(id, { action: "pause", reason: "hold" }, h.ports, operator)).error).toBeUndefined();
    const { takeoverPipelineDelivery } = await import("./store");
    expect((await competingLane("continuation-taker")).delivery!.disposition).toBe("comparison");
    expect((await takeoverPipelineDelivery("continuation-taker", id, mine().delivery!.epoch, "take the branch", null)).error).toBeUndefined();
    await f.settle(h);
    const released = mine();
    if (route === "paused") expect((await rawPatchPipeline(id, { action: "resume" }, h.ports, operator)).error).toBeUndefined();
    expect((await rawPatchPipeline(id, { action: "publish", acceptedSha: head }, h.ports, operator)).status).toBe(409);
    expect((await rawPatchPipeline(id, { action: "override-stage", stageId: "build", runtime: "local" }, h.ports, operator)).error).toBeUndefined();
    const next = route === "answer"
      ? await rawPatchPipeline(id, { action: "resolve-decision", clientRequestId: "answer-after-takeover", answer: "Continue.",
        expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(mine()) }, h.ports, operator)
      : await rawPatchPipeline(id, { action: "retry-stage" }, h.ports, operator);
    expect(next.error).toBeUndefined();
    await f.settle(h);
    expect(mine().runs[0]!.attempts).toHaveLength(2);
    expect(mine().lastPassedCommit).toBe(f.base);
    expect(await f.remoteHead()).toBe(f.base);
    // The request ended with the takeover, and the lane said so above its own reason.
    expect(released.delivery).toMatchObject({ active: false, operation: { state: "settled", result: { ok: false, outcome: "superseded" } } });
    if (route !== "paused") {
      expect(released.stateDetail).toContain("delivery was taken over by continuation-taker");
      expect(released.stateDetail).toEndWith(failReason);
    }
  } finally { await f.cleanup(); }
}, 90_000);

test("a lane closed before the push starts publishes nothing and frees its branch", async () => {
  const f = await partialCloudBuilder("continuation-close");
  try {
    const { h } = f, id = lane().id, head = await f.head();
    const mine = () => loadPipelines().find(row => row.id === id)!;
    expect((await rawPatchPipeline(id, { action: "publish", acceptedSha: head }, h.ports, operator)).error).toBeUndefined();
    expect((await rawPatchPipeline(id, { action: "close" }, h.ports, operator)).error).toBeUndefined();
    await f.settle(h);
    expect(mine()).toMatchObject({ state: "closed", lastPassedCommit: f.base, delivery: { active: false } });
    expect(await f.remoteHead()).toBe(f.base);
    // Closing is final, so no retry can wait on the publication.
    const retry = await rawPatchPipeline(id, { action: "retry-stage" }, h.ports, operator);
    expect(retry.error).toBeDefined();
    expect(retry.error).not.toContain("still being published");
    expect((await competingLane("continuation-after-close", mine())).delivery).toMatchObject({ disposition: "owner", active: true });
  } finally { await f.cleanup(); }
}, 90_000);

test("a restart mid-publication settles the request of a local-only lane too", async () => {
  const f = await partialCloudBuilder("continuation-internal-restart");
  try {
    const { h } = f, head = await f.head();
    savePipelines([{ ...lane(), publication: "internal" }]);
    expect((await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, operator)).error).toBeUndefined();
    const { publishPipelineBranch } = await import("./git");
    await publishPipelineBranch(lane(), async (command, args, cwd, env, options) => {
      if (args[0] === "push") throw new Error("publisher interrupted");
      return h.ports.exec(command, args, cwd, env, options);
    }, { acceptedSha: head });
    const record = lane(), executor = record.delivery!.operation!.executor!;
    expect(record.delivery!.operation!.state).toBe("running");
    delete executor.finished; delete executor.result; executor.pid = 999_999;
    savePipelines([record]);
    expect((await rawPatchPipeline(lane().id, { action: "retry-stage" }, h.ports, operator)).status).toBe(409);
    await f.settle(h);
    expect(lane().delivery!.operation!.state).toBe("settled");
    expect(lane().stateDetail).toEndWith(failReason);
    expect((await rawPatchPipeline(lane().id, { action: "override-stage", stageId: "build", runtime: "local" }, h.ports, operator)).error).toBeUndefined();
    expect((await rawPatchPipeline(lane().id, { action: "retry-stage" }, h.ports, operator)).error).toBeUndefined();
    expect(lane().lastPassedCommit).toBe(f.base);
  } finally { await f.cleanup(); }
}, 90_000);

test("the lane keeps its own reason after a landed publication, a refused one and a repeat", async () => {
  const f = await partialCloudBuilder("continuation-reason");
  try {
    const { h } = f;
    const head = await f.head();
    expect(lane().stateDetail).toBe(failReason);
    const hook = path.join(f.origin, "hooks", "pre-receive");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho REFUSED-BY-POLICY >&2\nexit 1\n", { mode: 0o755 });
    // Twice: a repeated request must not record the refusal as the stage's reason.
    for (let round = 0; round < 2; round++) {
      expect((await f.publish(head)).error).toContain("REFUSED-BY-POLICY");
      await f.settle(h);
      expect(lane().delivery?.operation?.result?.ok).toBe(false);
      expect(lane().stateDetail).toStartWith("publishing the failed stage's head: ");
      expect(lane().stateDetail).toEndWith(`\nThe stage is still parked on: ${failReason}`);
      expect(lane().state).toBe("needs_decision");
      expect(lane().lastPassedCommit).toBe(f.base);
      expect(await f.remoteHead()).toBe(f.base);
    }
    fs.rmSync(hook);
    expect((await f.publish(head)).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(head);
    expect(lane().stateDetail).toBe(failReason);
  } finally { await f.cleanup(); }
}, 90_000);

test.each([true, false])("a restart mid-publication restores the lane's reason (push landed: %p)", async landed => {
  const f = await partialCloudBuilder(`continuation-restart-${landed}`);
  try {
    const { h, submits } = f;
    const head = await f.head();
    expect((await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, { kind: "operator" } as never)).error).toBeUndefined();
    expect(lane().stateDetail).toBe(PUBLICATION_PENDING_DETAIL);
    const { publishPipelineBranch } = await import("./git");
    await publishPipelineBranch(lane(), async (command, args, cwd, env, options) => {
      if (args[0] === "push") {
        if (landed) await h.ports.exec(command, args, cwd, env, options);
        throw new Error("publisher interrupted");
      }
      return h.ports.exec(command, args, cwd, env, options);
    }, { acceptedSha: head });
    // The stopped Viewer recorded neither the outcome nor its own end.
    const record = lane(), executor = record.delivery!.operation!.executor!;
    expect(record.delivery!.operation!.state).toBe("running");
    delete executor.finished; delete executor.result; executor.pid = 999_999;
    savePipelines([record]);
    await f.settle(h);
    expect(lane().delivery?.operation?.state).toBe("settled");
    expect(lane().lastPassedCommit).toBe(f.base);
    if (landed) expect(lane().stateDetail).toBe(failReason);
    else {
      expect(lane().stateDetail).toContain("interrupted publication did not leave its accepted head on the remote");
      expect(lane().stateDetail).toEndWith(failReason);
      expect((await f.publish(head)).error).toBeUndefined();
      await f.settle(h);
    }
    f.reply(passVerdict); f.diff(diffOf("complete", "partial"));
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(submits.at(-1)!.headSha).toBe(head);
    expect(lane().state).toBe("completed");
  } finally { await f.cleanup(); }
}, 120_000);

test("a parked lane whose push a stopped Viewer left running is read again until that push settles", async () => {
  const f = await partialCloudBuilder("continuation-restart-unsettled");
  try {
    const { h } = f, exec = h.ports.exec, id = lane().id, head = await f.head();
    expect((await rawPatchPipeline(id, { action: "publish", acceptedSha: head }, h.ports, operator)).error).toBeUndefined();
    const { publishPipelineBranch } = await import("./git");
    await publishPipelineBranch(lane(), async (command, args, cwd, env, options) => {
      const result = await exec(command, args, cwd, env, options);
      if (args[0] === "push") throw new Error("publisher interrupted");
      return result;
    }, { acceptedSha: head });
    const record = lane(), executor = record.delivery!.operation!.executor!;
    delete executor.finished; delete executor.result; executor.pid = 999_999;
    savePipelines([record]);
    const now = h.ports.now(), at = Date.parse(now);
    h.ports.now = () => now;
    // Neither a remote that does not answer nor a push still in flight writes the lane.
    let reads = 0;
    h.ports.exec = async (command, args, ...rest) => {
      if (args[0] !== "ls-remote") return exec(command, args, ...rest);
      reads += 1;
      return { code: 128, stdout: "", stderr: "fatal: unable to access the remote" };
    };
    const pass = async () => { await tickPipelinesController([], h.ports); await settlePipelineControllerJobs(); };
    for (let i = 0; i < 4; i++) await pass();
    expect(reads).toBeGreaterThan(0);
    expect(lane().delivery!.operation!.state).toBe("running");
    expect((await rawPatchPipeline(id, { action: "retry-stage" }, h.ports, operator)).status).toBe(409);
    // The retry waits for this publication, so its lane keeps the ordinary walk.
    expect((await selectPipelineControllerWork(at + 30_000, [])).map(row => row.row_key)).toEqual([id]);
    h.ports.exec = exec;
    for (let i = 0; i < 4; i++) await pass();
    expect(lane()).toMatchObject({ stateDetail: failReason, publishedCommit: head, delivery: { operation: { state: "settled" } } });
    // Settled, the lane rests like any other parked one.
    expect(await selectPipelineControllerWork(at + 30_000, [])).toEqual([]);
  } finally { await f.cleanup(); }
}, 90_000);

test("a builder that fails again after a continuation publishes its next head and continues from it", async () => {
  const f = await partialCloudBuilder("continuation-rounds");
  try {
    const { h, git, submits } = f;
    const first = await f.head();
    expect((await f.publish(first)).error).toBeUndefined();
    await f.settle(h);
    f.diff(diffOf("two", "partial"));
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(attempt()).toMatchObject({ n: 2, state: "failed" });
    expect(lane().lastPassedCommit).toBe(f.base);
    await stagePartialDiff(git);
    await git(f.worktree(), "commit", "-m", "Land the second partial diff");
    const second = await f.head();
    expect((await f.publish(second)).error).toBeUndefined();
    await f.settle(h);
    expect(lane().stateDetail).toBe(failReason);
    f.reply(passVerdict); f.diff(diffOf("three", "two"));
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(submits.map(item => item.headSha)).toEqual([f.base, first, second]);
    expect(lane().state).toBe("completed");
    expect(await f.remoteHead()).toBe(lane().lastPassedCommit);
  } finally { await f.cleanup(); }
}, 120_000);

/** The remote refuses every push to the lane until the returned call. */
function refusePushes(origin: string) {
  const hook = path.join(origin, "hooks", "pre-receive");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\necho REFUSED-BY-POLICY >&2\nexit 1\n", { mode: 0o755 });
  return () => fs.rmSync(hook);
}

test.each(["refused", "refused twice", "interrupted", "later attempt"] as const)("the lane recovers its published head after a second one did not land (%s)", async route => {
  const f = await partialCloudBuilder(`continuation-recover-${route.replace(" ", "-")}`);
  try {
    const { h, git, submits } = f, first = await f.head();
    expect((await f.publish(first)).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(first);
    if (route === "later attempt") {
      f.diff(diffOf("two", "partial"));
      expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
      await f.settle(h);
      expect(attempt()).toMatchObject({ n: 2, state: "failed" });
      await stagePartialDiff(git);
      await git(f.worktree(), "commit", "-m", "Land the second partial diff");
    }
    const holder = attempt().n;
    const accept = refusePushes(f.origin);
    for (let round = 0; round < (route === "refused twice" ? 2 : 1); round++) {
      fs.writeFileSync(path.join(f.worktree(), "existing.txt"), `seat work ${round}\n`);
      await git(f.worktree(), "commit", "-am", "Seat work");
      const next = await f.head();
      if (route === "interrupted") {
        expect((await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: next }, h.ports, operator)).error).toBeUndefined();
        const { publishPipelineBranch } = await import("./git");
        await publishPipelineBranch(lane(), async (command, args, cwd, env, options) => {
          if (args[0] === "push") throw new Error("publisher interrupted");
          return h.ports.exec(command, args, cwd, env, options);
        }, { acceptedSha: next });
        // The stopped Viewer recorded neither the outcome nor its own end.
        const record = lane(), executor = record.delivery!.operation!.executor!;
        delete executor.finished; delete executor.result; executor.pid = 999_999;
        savePipelines([record]);
      } else expect((await f.publish(next)).error).toContain("REFUSED-BY-POLICY");
      await f.settle(h);
      expect(lane().delivery?.operation).toMatchObject({ sha: next, state: "settled", result: { ok: false } });
      expect(attempt().headContinuation?.sha).toBe(next);
      expect(await f.remoteHead()).toBe(first);
    }
    accept();
    // Dropping every seat commit leaves the way back to the head the remote holds.
    await git(f.worktree(), "reset", "--hard", f.base);
    fs.writeFileSync(path.join(f.worktree(), "existing.txt"), "other\n");
    await git(f.worktree(), "commit", "-am", "Diverge");
    const diverged = await f.publish(await f.head());
    expect(diverged).toMatchObject({ status: 409, error: expect.stringContaining(`Reset the lane worktree to ${first}`) });
    await git(f.worktree(), "reset", "--hard", first);
    f.reply(passVerdict); f.diff(diffOf("complete", "partial"));
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(attempt().error).toBeNull();
    expect(attempt().cloud?.continuedFrom).toEqual({ sha: first, parentSha: f.base, attempt: 1 });
    expect(attempt().n).toBe(holder + 1);
    expect(submits.at(-1)!.headSha).toBe(first);
    expect(lane().state).toBe("completed");
    expect(await git(f.worktree(), "rev-parse", "HEAD~1")).toBe(first);
    expect(await f.remoteHead()).toBe(lane().lastPassedCommit);
  } finally { await f.cleanup(); }
}, 120_000);

/** The remote accepts the next push, but git reports exit 1 because the reply was lost. */
function loseNextPushReply(f: Awaited<ReturnType<typeof partialCloudBuilder>>) {
  const { ports } = f.h, exec = ports.exec;
  ports.exec = async (command, args, ...rest) => {
    const result = await exec(command, args, ...rest);
    if (args[0] !== "push") return result;
    ports.exec = exec;
    expect(result.code).toBe(0);
    return { ...result, code: 1, stdout: "", stderr: "fatal: the remote end hung up unexpectedly" };
  };
}

/** What a new process reads from the store for the first attempt. */
function continuationAfterRestart() {
  const child = Bun.spawnSync([process.execPath, "-e",
    'const { loadPipelines } = await import("@/lib/pipelines/store"); console.log(JSON.stringify(loadPipelines()[0].runs[0].attempts[0].headContinuation))'],
  { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
  expect({ code: child.exitCode, error: child.stderr.toString() }).toMatchObject({ code: 0 });
  return JSON.parse(child.stdout.toString());
}

/** Reset to the head the remote holds and retry: one new submission starts from it. */
async function expectContinuesFrom(f: Awaited<ReturnType<typeof partialCloudBuilder>>, head: string, before: string) {
  const { h, git, submits } = f, count = submits.length;
  await git(f.worktree(), "reset", "--hard", head);
  f.reply(passVerdict); f.diff(diffOf("complete", before));
  const submit = h.ports.cloudClient!.submit, accepted: string[] = [];
  h.ports.cloudClient!.submit = async (...args) => { accepted.push(lane().lastPassedCommit); return submit(...args); };
  expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
  await f.settle(h);
  expect(attempt().error).toBeNull();
  expect(attempt().cloud?.continuedFrom).toEqual({ sha: head, parentSha: f.base, attempt: 1 });
  expect(submits).toHaveLength(count + 1);
  expect(submits.at(-1)!.headSha).toBe(head);
  expect(accepted).toEqual([f.base]);
  expect(lane().state).toBe("completed");
}

test("recover A after a lost nonzero push reply for A and refused B", async () => {
  const f = await partialCloudBuilder("continuation-lost-reply");
  try {
    const { h } = f, first = await f.head();
    loseNextPushReply(f);
    expect((await f.publish(first)).error).toContain("the remote end hung up unexpectedly");
    await f.settle(h);
    // The push landed, and the record still says it did not.
    expect(await f.remoteHead()).toBe(first);
    expect(lane().delivery?.operation).toMatchObject({ sha: first, state: "settled", result: { ok: false } });
    expect(lane().publishedCommit).not.toBe(first);
    refusePushes(f.origin);
    const second = await seatCommit(f);
    expect((await f.publish(second)).error).toContain("REFUSED-BY-POLICY");
    await f.settle(h);
    expect(await f.remoteHead()).toBe(first);
    fs.rmSync(path.join(f.origin, "hooks", "pre-receive"));
    expect(continuationAfterRestart()).toMatchObject({ sha: second, published: { sha: first, parentSha: f.base } });
    await expectContinuesFrom(f, first, "partial");
  } finally { await f.cleanup(); }
}, 120_000);

test("a landed B whose reply was lost replaces the confirmed A before C is refused", async () => {
  const f = await partialCloudBuilder("continuation-lost-second");
  try {
    const { h } = f, first = await f.head();
    expect((await f.publish(first)).error).toBeUndefined();
    await f.settle(h);
    const second = await seatCommit(f);
    loseNextPushReply(f);
    expect((await f.publish(second)).error).toContain("the remote end hung up unexpectedly");
    await f.settle(h);
    expect(await f.remoteHead()).toBe(second);
    expect(lane().publishedCommit).toBe(first);
    const accept = refusePushes(f.origin);
    fs.writeFileSync(path.join(f.worktree(), "existing.txt"), "more seat work\n");
    await f.git(f.worktree(), "commit", "-am", "More seat work");
    expect((await f.publish(await f.head())).error).toContain("REFUSED-BY-POLICY");
    await f.settle(h);
    accept();
    expect(continuationAfterRestart().published.sha).toBe(second);
    await expectContinuesFrom(f, second, "seat work");
  } finally { await f.cleanup(); }
}, 120_000);

test("an unconfirmed earlier head refuses the next one while the remote cannot be read", async () => {
  const f = await partialCloudBuilder("continuation-unreadable");
  try {
    const { h } = f, first = await f.head();
    loseNextPushReply(f);
    await f.publish(first);
    await f.settle(h);
    const second = await seatCommit(f), exec = h.ports.exec, before = JSON.stringify(lane());
    h.ports.exec = async (command, args, ...rest) => args[0] === "ls-remote"
      ? { code: 128, stdout: "", stderr: "fatal: Could not resolve host: example.com" } : exec(command, args, ...rest);
    const refused = await f.publish(second);
    h.ports.exec = exec;
    expect(refused.status).toBe(409);
    expect(refused.error).toContain(`cannot confirm whether ${first}`);
    expect(refused.error).toContain("Could not resolve host");
    expect(JSON.stringify(lane())).toBe(before);
    expect((await f.publish(second)).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(second);
    expect(attempt().headContinuation).toMatchObject({ sha: second, published: { sha: first } });
  } finally { await f.cleanup(); }
}, 120_000);

test("a head that lands while the next one is verified keeps its provenance", async () => {
  const f = await partialCloudBuilder("continuation-landing-race");
  try {
    const { h, git } = f, first = await f.head(), accept = refusePushes(f.origin);
    await f.publish(first);
    await f.settle(h);
    accept();
    const second = await seatCommit(f), exec = h.ports.exec;
    const settled = lane(), inFlight = lane();
    inFlight.delivery!.operation!.state = "running";
    savePipelines([inFlight]);
    let raced = 0;
    h.ports.exec = async (command, args, ...rest) => {
      const result = await exec(command, args, ...rest);
      if (args[0] === "ls-remote" && !raced++) {
        // The first push lands after this read and settles without its reply.
        await git(f.worktree(), "push", "origin", `${first}:refs/heads/${lane().branch}`);
        savePipelines([settled]);
      }
      return result;
    };
    const refused = await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: second }, h.ports, operator);
    h.ports.exec = exec;
    expect(raced).toBeGreaterThan(0);
    expect(refused).toMatchObject({ status: 409, error: expect.stringContaining("the lane changed during accepted-head verification") });
    expect(attempt().headContinuation?.sha).toBe(first);
    expect(await f.remoteHead()).toBe(first);
    expect((await f.publish(second)).error).toBeUndefined();
    expect(attempt().headContinuation).toMatchObject({ sha: second, published: { sha: first } });
  } finally { await f.cleanup(); }
}, 120_000);

test("a refused first head on a remote without the lane branch does not block the next one", async () => {
  const f = await partialCloudBuilder("continuation-absent-branch");
  try {
    const { h, git } = f, first = await f.head();
    await git(f.worktree(), "push", "origin", "--delete", lane().branch);
    const accept = refusePushes(f.origin);
    expect((await f.publish(first)).error).toContain("REFUSED-BY-POLICY");
    await f.settle(h);
    accept();
    const second = await seatCommit(f);
    expect((await f.publish(second)).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(second);
    expect(attempt().headContinuation?.published).toBeUndefined();
  } finally { await f.cleanup(); }
}, 120_000);

/** A Claude Cloud builder in a real repository, driven by a fake Claude Cloud. */
async function claudeCloudBuilder(name: string, first: ReturnType<typeof fakeClaudeCloud>) {
  const native = await realProvisioningRepo(name);
  const { repo, root, git, realExec } = native;
  fs.writeFileSync(path.join(repo, "existing.txt"), "before\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "base");
  const origin = path.join(root, "origin.git"), remote = "https://github.com/sample/project.git";
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(repo, "remote", "add", "origin", origin); await git(repo, "push", "origin", "main");
  const h = harness();
  let clock = Date.UTC(2026, 10, 1);
  h.ports.now = () => new Date(clock).toISOString();
  h.ports.resolveProjectSpawn = (engine, request) => ({ kind: "available", account: { engine, accountId: request.requestedId ?? "account-a", kind: "managed",
    home: path.resolve("fixture-account"), transcriptRoot: path.resolve("fixture-account"), env: { NODE_ENV: "test" } } });
  const connect = (cloud: typeof first) => { h.ports.claudeCloudClient = createClaudeCloudStageClient({ ...cloud.dependencies, queueTaskPreparation: () => {} }); };
  connect(first);
  await createLane(h.ports, [{ ...builder, runtime: "claude-cloud", engine: "claude", model: "opus", effort: "high" }] as never,
    { publication: "remote-branch", repoDir: repo });
  const record = lane();
  record.project = "claude-cloud-continuation"; record.inputContext = { handoffDigest: "Preserve the accepted scope." };
  record.delivery!.target.remote = remote; record.baseBranch = "main";
  savePipelines([record]);
  expect(setClaudeCloudTasks(record.project, [{ accountId: "account-a", taskId: "task-1" }])).toBe(true);
  h.ports.exec = async (command, args, cwd, env, options) => realExec(command, args.map(arg => arg === remote ? origin : arg), cwd, env, options);
  const { realProvisionExec } = await import("./git"); h.ports.provisionExec = realProvisionExec;
  const run = async () => {
    for (let i = 0; i < 16 && ["provisioning", "running"].includes(lane().state); i++) {
      clock += 30_000; await tickPipelines([], h.ports); await settlePipelineControllerJobs();
    }
  };
  const settle = async () => { for (let i = 0; i < 4; i++) { await tickPipelines([], h.ports); await settlePipelineControllerJobs(); } };
  const remoteHead = async () => (await git(repo, "ls-remote", "--heads", "origin", `refs/heads/${lane().branch}`)).split("\t")[0]!;
  const cleanup = async () => { await settlePipelineControllerJobs(); fs.rmSync(root, { recursive: true, force: true }); };
  return { h, git, connect, run, settle, remoteHead, cleanup };
}

test("a Claude Cloud builder that ended partial continues from its published head", async () => {
  const token = "Receipt {TOKEN}\n";
  const one = fakeClaudeCloud({ exportDiff: diffOf("partial"), finalMessage: token + failVerdict });
  const two = fakeClaudeCloud({ sessionId: "cse_fixture0002", exportDiff: diffOf("complete", "partial") });
  const f = await claudeCloudBuilder("continuation-claude", one);
  try {
    const { h, git, connect, run } = f;
    await run();
    expect({ state: lane().state, detail: lane().stateDetail }).toEqual({ state: "needs_decision", detail: failReason });
    const base = lane().lastPassedCommit;
    await stagePartialDiff(git);
    await git(lane().worktreeDir, "commit", "-m", "Land the partial cloud diff");
    const head = await git(lane().worktreeDir, "rev-parse", "HEAD");
    expect((await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports)).error).toBeUndefined();
    await f.settle();
    expect(lane()).toMatchObject({ state: "needs_decision", stateDetail: failReason, lastPassedCommit: base, publishedCommit: head });
    connect(two);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await run();
    expect(attempt().cloud?.continuedFrom).toEqual({ sha: head, parentSha: base, attempt: 1 });
    expect({ state: lane().state, detail: lane().stateDetail }).toMatchObject({ state: "completed" });
    expect([one.runCalls(), two.runCalls()]).toEqual([1, 1]);
    expect(await git(lane().worktreeDir, "show", "HEAD:existing.txt")).toBe("complete");
    expect(await git(lane().worktreeDir, "rev-parse", "HEAD~1")).toBe(head);
  } finally { one.stop(); two.stop(); await f.cleanup(); }
}, 120_000);

test.each(["pass", "fail"] as const)("an attempt parked on the time limit keeps its task: publish is refused and retry-stage collects it (%s)", async outcome => {
  const f = await cloudBuilder(`continuation-custody-${outcome}`, [builder]);
  try {
    const { h, git, submits } = f;
    const poll = h.ports.cloudClient!.poll;
    h.ports.cloudClient!.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
    await submitted(h);
    h.advanceWallClock(Date.parse(attempt().cloud!.deadlineAt) - Date.parse(h.ports.now()));
    await f.park();
    expect(attempt()).toMatchObject({ n: 1, state: "failed", verdict: null, cloud: { phase: "failed", taskId } });
    const base = lane().lastPassedCommit;
    const head = await seatCommit(f);
    const parked = JSON.stringify(lane());
    const refused = await f.publish(head);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("still holds its Codex Cloud task");
    expect(refused.error).toContain("Run retry-stage first, so the original task is collected");
    expect(refused.error).toContain(`must sit on ${base}`);
    // The refusal wrote nothing. Later passes only keep watching the held task.
    expect(JSON.stringify(lane())).toBe(parked);
    const operation = lane().delivery?.operation;
    await f.settle(h);
    expect(lane().delivery?.operation).toEqual(operation);
    expect(attempt().headContinuation).toBeUndefined();
    expect(lane().lastPassedCommit).toBe(base);
    expect(await f.remoteHead()).toBe(base);

    // The remote task finished meanwhile. Following the refusal collects it.
    h.ports.cloudClient!.poll = poll;
    f.reply(outcome === "pass" ? passVerdict : failVerdict); f.diff(diffOf("collected"));
    await git(f.worktree(), "branch", "seat-work");
    await git(f.worktree(), "reset", "--hard", base);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(submits).toHaveLength(1);
    expect(lane().runs[0]!.attempts).toHaveLength(1);
    expect(attempt().cloud?.taskId).toBe(taskId);
    expect(attempt().verdict?.status).toBe(outcome);
    if (outcome === "pass") {
      expect(lane().state).toBe("completed");
      expect(await git(f.worktree(), "show", "HEAD:existing.txt")).toBe("collected");
      expect(await f.remoteHead()).toBe(lane().lastPassedCommit);
      return;
    }
    // The collected task ended with a fail verdict and holds nothing any more.
    await stagePartialDiff(git);
    await git(f.worktree(), "commit", "-m", "Land the partial cloud diff");
    const collected = await f.head();
    expect((await f.publish(collected)).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(collected);
    expect(lane().lastPassedCommit).toBe(base);
  } finally { await f.cleanup(); }
}, 90_000);

test.each(["restored", "kept"] as const)("after an override to local the refusal separates collecting the task from abandoning it (runtime %s)", async choice => {
  const f = await cloudBuilder(`continuation-moved-${choice}`, [builder]);
  try {
    const { h, git, submits } = f, poll = h.ports.cloudClient!.poll;
    h.ports.cloudClient!.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
    await submitted(h);
    h.advanceWallClock(Date.parse(attempt().cloud!.deadlineAt) - Date.parse(h.ports.now()));
    await f.park();
    const base = lane().lastPassedCommit, head = await seatCommit(f);
    const moveTo = async (runtime: "local" | "codex-cloud") =>
      expect((await patchPipeline(lane().id, { action: "override-stage", stageId: "build", runtime }, h.ports)).error).toBeUndefined();
    await moveTo("local");
    const refused = await f.publish(head);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("still holds its Codex Cloud task");
    expect(refused.error).not.toContain("Run retry-stage first");
    expect(refused.error).toContain("retry-stage would now give the task up, ignore its result and start a new attempt on the local runtime");
    expect(refused.error).toContain("To collect it, first return the stage to Codex Cloud with override-stage, then run retry-stage");
    expect(refused.error).toContain(`must sit on ${base}`);
    expect(attempt().cloud?.submissionAbandoned).toBeUndefined();
    h.ports.cloudClient!.poll = poll;
    f.reply(passVerdict); f.diff(diffOf("collected"));
    if (choice === "restored") {
      await moveTo("codex-cloud");
      expect((await f.publish(head)).error).toContain("Run retry-stage first, so the original task is collected");
      await git(f.worktree(), "reset", "--hard", base);
    }
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(submits).toHaveLength(1);
    const [original] = lane().runs[0]!.attempts;
    if (choice === "restored") {
      expect(lane().runs[0]!.attempts).toHaveLength(1);
      expect(original!.cloud?.submissionAbandoned).toBeUndefined();
      expect(lane().state).toBe("completed");
      expect(await git(f.worktree(), "show", "HEAD:existing.txt")).toBe("collected");
    } else {
      expect(lane().runs[0]!.attempts).toHaveLength(2);
      expect(original!.cloud?.submissionAbandoned?.reason).toContain(`${taskId} is abandoned`);
      expect(original!.verdict).toBeNull();
      expect(h.spawnInputs).toHaveLength(1);
    }
  } finally { await f.cleanup(); }
}, 90_000);

test("a held task that retry-stage cannot collect names the way to give it up", async () => {
  const f = await cloudBuilder("continuation-uncollectable", [builder]);
  try {
    const { h, submits } = f;
    h.ports.cloudClient!.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
    await submitted(h);
    h.advanceWallClock(Date.parse(attempt().cloud!.deadlineAt) - Date.parse(h.ports.now()));
    await f.park();
    const record = lane(), ended = "Codex Cloud reviewed head changed during export";
    record.runs[0]!.attempts.at(-1)!.cloud!.save = { failures: 1, nextAt: h.ports.now(), headChanged: true, ended };
    savePipelines([record]);
    const base = lane().lastPassedCommit;
    const head = await seatCommit(f);
    expect(await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).toMatchObject({ status: 409, error: ended });
    const refused = await f.publish(head);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain(`retry-stage cannot collect it: ${ended}`);
    expect(refused.error).not.toContain("Run retry-stage first");
    await f.settle(h);
    expect(await f.remoteHead()).toBe(base);
    // Following it gives the task up and starts another attempt.
    expect((await patchPipeline(lane().id, { action: "override-stage", stageId: "build", runtime: "local" }, h.ports)).error).toBeUndefined();
    const moved = await f.publish(head);
    expect(moved.status).toBe(409);
    expect(moved.error).toContain(`retry-stage cannot collect it: ${ended}`);
    expect(moved.error).toContain("To give the task up, run retry-stage: it starts a new attempt on the local runtime");
    expect(moved.error).not.toContain("return the stage to");
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(lane().runs[0]!.attempts[0]!.cloud?.submissionAbandoned?.reason).toContain(taskId);
    expect(submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 90_000);

test.each(["recorded", "legacy", "stale"] as const)("a submission whose outcome is unknown keeps its custody: publish is refused (%s record)", async shape => {
  const f = await cloudBuilder(`continuation-unknown-${shape}`, [builder]);
  try {
    const { h, submits } = f;
    h.ports.cloudClient!.submit = async input => {
      submits.push(input);
      throw new HostedCloudError("Cloud connection lost after submission", "unavailable");
    };
    for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await step(h);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud).toMatchObject({ phase: "failed", taskId: null, submissionUnresolved: true });
    if (shape === "legacy") {
      // Older controllers recorded only the account of such a submission.
      const record = lane();
      delete record.runs[0]!.attempts.at(-1)!.cloud!.submissionUnresolved;
      savePipelines([record]);
    }
    const base = lane().lastPassedCommit;
    const head = await seatCommit(f);
    const refused = await f.publish(shape === "stale" ? "f".repeat(40) : head);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("a Codex Cloud submission whose outcome is unknown");
    expect(refused.error).not.toContain("use retry-stage");
    expect(refused.error).not.toContain("Run retry-stage first");
    expect(refused.error).toContain("retry-stage refuses it on every runtime");
    await f.settle(h);
    expect(await f.remoteHead()).toBe(base);
    expect(attempt().headContinuation).toBeUndefined();
    if (shape !== "stale") {
      // Both actions read the same custody, also after the stage moved to another runtime.
      const retry = () => patchPipeline(lane().id, { action: "retry-stage" }, h.ports);
      expect(await retry()).toMatchObject({ status: 409, error: expect.stringContaining("submission outcome unknown") });
      expect((await patchPipeline(lane().id, { action: "override-stage", stageId: "build", runtime: "local" }, h.ports)).error).toBeUndefined();
      expect(await retry()).toMatchObject({ status: 409, error: expect.stringContaining("submission outcome unknown") });
      expect((await f.publish(head)).error).toBe(refused.error);
    }
    expect(submits).toHaveLength(1);
    // The way out it names: the seat accepts the committed head and leaves the stage.
    expect(refused.error).toContain("skip-stage");
    expect((await patchPipeline(lane().id, { action: "skip-stage" }, h.ports)).error).toBeUndefined();
    await f.settle(h);
    expect(lane()).toMatchObject({ state: "completed", lastPassedCommit: head });
    expect(await f.remoteHead()).toBe(head);
    expect(submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 90_000);

test("a submission that never started holds nothing and its lane publishes", async () => {
  const f = await cloudBuilder("continuation-not-started", [builder]);
  try {
    const { h } = f;
    h.ports.cloudClient!.submit = async () => { throw new CloudSubmissionNotStartedError("Cloud model setup refused", "invalid"); };
    for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await step(h);
    expect(attempt().cloud).toMatchObject({ phase: "failed", taskId: null, submissionUnresolved: false });
    const head = await seatCommit(f);
    expect((await f.publish(head)).error).toBeUndefined();
    await f.settle(h);
    expect(await f.remoteHead()).toBe(head);
  } finally { await f.cleanup(); }
}, 90_000);

test("custody that appears while the head is verified stops the publication inside the mutation", async () => {
  const f = await cloudBuilder("continuation-custody-race", [builder]);
  try {
    const { h } = f;
    h.ports.cloudClient!.submit = async () => { throw new CloudSubmissionNotStartedError("Cloud model setup refused", "invalid"); };
    for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await step(h);
    const base = lane().lastPassedCommit;
    const head = await seatCommit(f);
    const exec = h.ports.exec;
    let raced = 0;
    h.ports.exec = async (command, args, ...rest) => {
      const result = await exec(command, args, ...rest);
      if (args[0] === "status" && !raced++) {
        const record = lane();
        Object.assign(record.runs[0]!.attempts.at(-1)!.cloud!, { taskId, taskUrl: `https://example.com/cloud/${taskId}` });
        savePipelines([record]);
      }
      return result;
    };
    const refused = await f.publish(head);
    h.ports.exec = exec;
    expect(raced).toBeGreaterThan(0);
    expect(refused).toMatchObject({ status: 409, error: expect.stringContaining("the lane changed during accepted-head verification") });
    await f.settle(h);
    expect(await f.remoteHead()).toBe(base);
    expect(attempt().headContinuation).toBeUndefined();
  } finally { await f.cleanup(); }
}, 90_000);

test("a Claude Cloud submission with an unknown outcome is refused until a decision gives it up", async () => {
  const cloud = fakeClaudeCloud({ runAnswer: () => new Response("{}", { status: 503 }) });
  const f = await claudeCloudBuilder("continuation-claude-unknown", cloud);
  try {
    const { h, git } = f;
    await f.run();
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud).toMatchObject({ phase: "failed", taskId: null, submissionUnresolved: true });
    const base = lane().lastPassedCommit;
    fs.writeFileSync(path.join(lane().worktreeDir, "existing.txt"), "seat work\n");
    await git(lane().worktreeDir, "commit", "-am", "Seat work");
    const head = await git(lane().worktreeDir, "rev-parse", "HEAD");
    const refused = await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, operator);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("a Claude Cloud submission whose outcome is unknown");
    // The controller already spent the one lookup of this submission, so a retry is refused.
    expect(attempt().cloud?.submissionRecovery?.state).toBe("unknown");
    expect(refused.error).toContain("retry-stage cannot collect it: its one lookup is already spent");
    expect(refused.error).toContain("resolve-decision gives the submission up");
    expect(await rawPatchPipeline(lane().id, { action: "retry-stage" }, h.ports, operator)).toMatchObject({ status: 409, error: expect.stringContaining("submission outcome unknown") });
    await f.settle();
    expect(await f.remoteHead()).toBe(base);
    expect((await rawPatchPipeline(lane().id, { action: "resolve-decision", clientRequestId: "give-up", answer: "The remote session was checked.",
      expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) }, h.ports, operator)).error).toBeUndefined();
    expect((await rawPatchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, operator)).error).toBeUndefined();
    await f.settle();
    expect(await f.remoteHead()).toBe(head);
    expect(lane().lastPassedCommit).toBe(base);
    expect(cloud.runCalls()).toBe(1);
  } finally { cloud.stop(); await f.cleanup(); }
}, 90_000);

test("an unknown Claude Cloud submission is looked up on its own runtime and given up by a retry on local", async () => {
  const cloud = fakeClaudeCloud({ runAnswer: () => new Response("{}", { status: 503 }) });
  const f = await claudeCloudBuilder("continuation-claude-moved", cloud);
  try {
    const { h, git } = f;
    await f.run();
    // A submission parked before the controller could look it up, as an interrupted Viewer leaves it.
    const record = lane();
    delete record.runs[0]!.attempts.at(-1)!.cloud!.submissionRecovery;
    savePipelines([record]);
    fs.writeFileSync(path.join(lane().worktreeDir, "existing.txt"), "seat work\n");
    await git(lane().worktreeDir, "commit", "-am", "Seat work");
    const head = await git(lane().worktreeDir, "rev-parse", "HEAD");
    const publish = () => rawPatchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports, operator);
    expect(await publish()).toMatchObject({ status: 409, error: expect.stringContaining("Run retry-stage first, so the original task is collected") });
    expect((await rawPatchPipeline(lane().id, { action: "override-stage", stageId: "build", runtime: "local" }, h.ports, operator)).error).toBeUndefined();
    const moved = await publish();
    expect(moved.status).toBe(409);
    expect(moved.error).not.toContain("Run retry-stage first");
    expect(moved.error).toContain("retry-stage would now give the submission up, ignore its result and start a new attempt on the local runtime");
    expect(moved.error).toContain("To collect it, first return the stage to Claude Cloud with override-stage");
    expect((await rawPatchPipeline(lane().id, { action: "retry-stage" }, h.ports, operator)).error).toBeUndefined();
    expect(lane().runs[0]!.attempts[0]!.cloud?.submissionAbandoned?.reason).toContain("local runtime");
    expect(cloud.runCalls()).toBe(1);
  } finally { cloud.stop(); await f.cleanup(); }
}, 90_000);
