import { expect, test, loadPipelines, savePipelines, patchPipeline, fs, path, realProvisioningRepo } from "./engine.fixture";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { setCodexCloudEnvironmentId } from "@/lib/projects/settings";
import { create, stage, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";

const failVerdict = 'Partial.\n\n```json\n{"status":"fail","findings":["P1 — existing.txt:1 the work is unfinished"]}\n```';
const passVerdict = 'Done.\n\n```json\n{"status":"pass","findings":[]}\n```';
const diffOf = (after: string, before = "before") => [
  "diff --git a/existing.txt b/existing.txt", "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", `-${before}`, `+${after}`, "",
].join("\n");

/** A Codex Cloud builder in a real repository whose first attempt returned a
    partial diff and a fail verdict, with that diff committed by the seat. */
async function partialCloudBuilder(name: string, committed = true) {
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
  await create(h.ports, [{ ...stage, id: "build", role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}", next: null }] as never,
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
  expect(await git(lane().worktreeDir, "diff", "--cached", "--name-only")).toBe("existing.txt");
  if (committed) await git(lane().worktreeDir, "commit", "-m", "Land the partial cloud diff");
  const remoteHead = async () => (await git(repo, "ls-remote", "--heads", "origin", `refs/heads/${lane().branch}`)).split("\t")[0]!;
  const settle = async (h2: typeof h) => { for (let i = 0; i < 4; i++) await step(h2); };
  return { ...context, ...native, base, remoteHead, settle, worktree: () => lane().worktreeDir,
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
    // and names the publish route instead of silently building on a head nobody accepted.
    expect(submits).toHaveLength(1);
    expect(attempt().error).toContain("published lane branch");
  } finally { await f.cleanup(); }
}, 90_000);
