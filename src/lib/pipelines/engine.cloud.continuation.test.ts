import { expect, test, harness, create as createLane, loadPipelines, savePipelines, patchPipeline, pipelineRevision, rawPatchPipeline, tickPipelines, fs, path, realProvisioningRepo } from "./engine.fixture";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { setClaudeCloudTasks, setCodexCloudEnvironmentId } from "@/lib/projects/settings";
import { createClaudeCloudStageClient } from "./cloudClaudeClient";
import { fakeClaudeCloud } from "./claudeCloud.fixture";
import { PUBLICATION_PENDING_DETAIL } from "./headContinuation";
import { create, stage, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";

const failVerdict = 'Partial.\n\n```json\n{"status":"fail","findings":["P1 — existing.txt:1 the work is unfinished"]}\n```';
const passVerdict = 'Done.\n\n```json\n{"status":"pass","findings":[]}\n```';
const diffOf = (after: string, before = "before") => [
  "diff --git a/existing.txt b/existing.txt", "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", `-${before}`, `+${after}`, "",
].join("\n");

/** A Codex Cloud builder in a real repository whose first attempt returned a
    partial diff and a fail verdict, with that diff committed by the seat. */
const builder = { ...stage, id: "build", role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}", next: null };
const fixer = { ...builder, id: "fix", role: { roleId: "builder", params: { mode: "apply-fixes" } }, next: "review" };
const reviewer = { ...stage, id: "review", next: null };
const failReason = "P1 — existing.txt:1 the work is unfinished";

async function partialCloudBuilder(name: string, stages: unknown[] = [builder]) {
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
  await submitted(h);
  for (let i = 0; i < 6 && lane().state === "running"; i++) await step(h);
  const base = lane().lastPassedCommit;
  expect({ state: lane().state, detail: lane().stateDetail }).toMatchObject({ state: "needs_decision" });
  expect(attempt().verdict?.status).toBe("fail");
  if (attempt().effectiveRole.access === "read-write") {
    expect(await git(lane().worktreeDir, "diff", "--cached", "--name-only")).toBe("existing.txt");
    await git(lane().worktreeDir, "commit", "-m", "Land the partial cloud diff");
  }
  const remoteHead = async () => (await git(repo, "ls-remote", "--heads", "origin", `refs/heads/${lane().branch}`)).split("\t")[0]!;
  const head = () => git(lane().worktreeDir, "rev-parse", "HEAD");
  const publish = async (acceptedSha: string) => patchPipeline(lane().id, { action: "publish", acceptedSha }, h.ports);
  const settle = async (h2: typeof h) => { for (let i = 0; i < 4; i++) await step(h2); };
  return { ...context, ...native, base, origin, remoteHead, head, publish, settle, worktree: () => lane().worktreeDir,
    reply: (next: string) => { reply = next; }, diff: (next: string) => { diff = next; },
    cleanup: async () => { await settlePipelineControllerJobs(); fs.rmSync(native.root, { recursive: true, force: true }); } };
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

    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    f.reply(passVerdict); f.diff(diffOf("complete", "partial"));
    await f.settle(h);
    expect(submits).toHaveLength(2);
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

test("a head that does not descend from the accepted head is not published", async () => {
  const f = await partialCloudBuilder("continuation-unrelated");
  try {
    const { h, git } = f;
    // An orphan commit stands for a rewritten history that dropped the accepted head.
    const orphan = await git(f.worktree(), "commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-m", "Rewritten history");
    await git(f.worktree(), "reset", "--hard", orphan);
    const refused = await patchPipeline(lane().id, { action: "publish", acceptedSha: orphan }, h.ports);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("not an ancestor");
    expect(await f.remoteHead()).toBe(f.base);
    expect(lane().runs[0]!.attempts.every(item => item.headContinuation === undefined)).toBe(true);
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

test("a Claude Cloud builder that ended partial continues from its published head", async () => {
  const native = await realProvisioningRepo("continuation-claude");
  const { repo, root, git, realExec } = native;
  const token = "Receipt {TOKEN}\n";
  const one = fakeClaudeCloud({ exportDiff: diffOf("partial"), finalMessage: token + failVerdict });
  const two = fakeClaudeCloud({ sessionId: "cse_fixture0002", exportDiff: diffOf("complete", "partial") });
  try {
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
    const connect = (cloud: typeof one) => { h.ports.claudeCloudClient = createClaudeCloudStageClient({ ...cloud.dependencies, queueTaskPreparation: () => {} }); };
    connect(one);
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
    await run();
    expect({ state: lane().state, detail: lane().stateDetail }).toEqual({ state: "needs_decision", detail: failReason });
    const base = lane().lastPassedCommit;
    await git(lane().worktreeDir, "commit", "-m", "Land the partial cloud diff");
    const head = await git(lane().worktreeDir, "rev-parse", "HEAD");
    expect((await patchPipeline(lane().id, { action: "publish", acceptedSha: head }, h.ports)).error).toBeUndefined();
    for (let i = 0; i < 4; i++) { await tickPipelines([], h.ports); await settlePipelineControllerJobs(); }
    expect(lane()).toMatchObject({ state: "needs_decision", stateDetail: failReason, lastPassedCommit: base, publishedCommit: head });
    connect(two);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await run();
    expect(attempt().cloud?.continuedFrom).toEqual({ sha: head, parentSha: base, attempt: 1 });
    expect({ state: lane().state, detail: lane().stateDetail }).toMatchObject({ state: "completed" });
    expect([one.runCalls(), two.runCalls()]).toEqual([1, 1]);
    expect(await git(lane().worktreeDir, "show", "HEAD:existing.txt")).toBe("complete");
    expect(await git(lane().worktreeDir, "rev-parse", "HEAD~1")).toBe(head);
  } finally { one.stop(); two.stop(); await settlePipelineControllerJobs(); fs.rmSync(root, { recursive: true, force: true }); }
}, 120_000);
