import { afterEach, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import { createPipelineFromRequest, rawPatchPipeline, loadPipelines, savePipelines, tickPipelines,
  finishReported, projectPipelineEvents, fs, path } from "./engine.fixture";
import { fixture, isolatePublicationGit, stages } from "./publicationRecovery.fixture";
import { archiveSettledPipelines, buildPipeline, createPipelineWithDelivery, findPipelineRecord, loadArchivedPipelines, pipelineArtifactsDir, takeoverPipelineDelivery, withPipelineMutation } from "./store";
import { reportStageCompletion, settlePendingRemoteActions } from "./engine";
import { acquirePublicationFileLock, releasePublicationFileLock } from "./git";
import { recordWorktreeProvenance } from "./worktreeProvenance";

isolatePublicationGit();
const CLOCK = "2026-11-01T10:00:00.000Z";
let restoreIds: (() => void) | undefined;
function pinIds(label: string) {
  let id = 0;
  const mocked = spyOn(crypto, "randomUUID").mockImplementation(() =>
    `${crypto.createHash("sha256").update(`${label}:${++id}`).digest("hex").slice(0, 8)}-0000-4000-8000-000000000000`);
  restoreIds = () => mocked.mockRestore();
}
afterEach(() => { restoreIds?.(); restoreIds = undefined; });

async function successor(f: Awaited<ReturnType<typeof fixture>>, stageList = stages, diverged = false) {
  const owner = loadPipelines()[0]!;
  const target = { ...owner.delivery!.target, pr: 17 };
  owner.delivery!.target = target;
  savePipelines([owner]);
  const prHead = diverged
    ? await f.git(f.repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "existing PR work")
    : owner.lastPassedCommit;
  await f.git(f.repo, "push", "origin", `${prHead}:${target.branch}`);
  if (diverged) {
    await f.git(f.repo, "commit", "--allow-empty", "-m", "integration branch advances");
    await f.git(f.repo, "push", "origin", "main");
  }
  const base = await f.git(f.repo, "rev-parse", "HEAD");
  const created = await createPipelineFromRequest({ task: "Continue the existing PR", repoDir: f.repo, baseRef: base,
    delivery: { branch: target.branch, remote: "origin", pr: target.pr }, stages: stageList as never }, f.h.ports);
  expect(created.error).toBeUndefined();
  const lane = created.pipeline!;
  expect(lane.delivery).toMatchObject({ disposition: "comparison", ownerId: owner.id, epoch: 1, target });
  expect(lane.branch).not.toBe(target.branch.replace(/^refs\/heads\//, ""));
  const take = { action: "takeover", expectedOwner: owner.id, expectedEpoch: 1, reason: "Continue delivery" } as const;
  return { owner, lane, target, base, prHead, take, read: () => findPipelineRecord(lane.id)! };
}

test.each(["pass", "skip"] as const)("a read-only first stage takes its %s edge without pushing the integration base", async outcome => {
  pinIds(`read-only-delivery-${outcome}`);
  const f = await fixture();
  try {
    const { lane, target, base, prHead, take, read } = await successor(f, [
      { id: "design", kind: "run", role: { roleId: "architect" }, access: "read-only", prompt: "Design", next: "build" },
      { ...stages[0]!, next: null },
    ], true);
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    expect((await rawPatchPipeline(lane.id, take, f.h.ports)).error).toBeUndefined();
    await settlePendingRemoteActions(f.h.ports);
    expect(read().delivery).toMatchObject({ ownerId: lane.id, epoch: 2, target });
    if (outcome === "skip") {
      // This is the durable pass and refusal left by a pre-fix controller.
      await withPipelineMutation(async (rows, persist) => {
        const current = rows.find(row => row.id === lane.id)!;
        current.state = "needs_decision";
        current.stateDetail = "publishing the passed stage: the local and remote pipeline branches diverged";
        current.cursor!.state = "committing";
        Object.assign(current.runs[0]!.attempts[0]!, { state: "passed", verdict: { status: "pass" }, completedAt: CLOCK });
        current.delivery!.operation = { id: "old-base-publication", epoch: 2, sha: base, state: "settled",
          passedStage: true, requestKey: "pass:design:1", result: { ok: false, error: current.stateDetail } };
        await persist([current]);
      });
      expect((await rawPatchPipeline(lane.id, { action: "skip-stage" }, f.h.ports)).error).toBeUndefined();
      await settlePendingRemoteActions(f.h.ports);
      expect(read().delivery!.operation?.id).toBe("old-base-publication");
    } else {
      await f.finish(2);
      expect(read().delivery!.operation).toBeUndefined();
    }
    expect(read()).toMatchObject({ state: "running", stateDetail: null, cursor: { stageId: "build", state: "pending" },
      lastPassedCommit: base, publishedCommit: null });
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(prHead);
    await tickPipelines([], f.h.ports);
    await f.agentGit(lane.worktreeDir, "merge", "--no-edit", prHead);
    const accepted = await f.commit("writer integrates the PR");
    await f.finish(3);
    expect(read()).toMatchObject({ state: "completed", lastPassedCommit: accepted, publishedCommit: accepted, delivery: { target } });
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(accepted);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/main")).toBe(base);
  } finally { f.close(); }
}, 20_000);

test("a successful takeover resumes an idle passing attempt after a superseded claim", async () => {
  pinIds("superseded-successor");
  const f = await fixture();
  let descriptor: number | null = null;
  try {
    const { lane, target, base, prHead, take, read } = await successor(f);
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    expect((await rawPatchPipeline(lane.id, take, f.h.ports)).error).toBeUndefined();
    await withPipelineMutation(async (rows, persist) => {
      const current = rows.find(row => row.id === lane.id)!;
      current.lastPassedCommit = "b".repeat(40);
      await persist([current]);
    });
    await settlePendingRemoteActions(f.h.ports);
    expect(read()).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("delivery takeover failed"),
      remoteAction: { state: "settled", error: "remote action superseded" } });
    await withPipelineMutation(async (rows, persist) => {
      const current = rows.find(row => row.id === lane.id)!;
      current.lastPassedCommit = base;
      await persist([current]);
    });
    const accepted = await f.commit("passed successor work");
    expect((await rawPatchPipeline(lane.id, { ...take, reason: "Retry delivery with current evidence" }, f.h.ports)).error).toBeUndefined();
    const attempt = read().runs[0]!.attempts[0]!;
    const report = await reportStageCompletion({ verdict: "pass", summary: "Successor work is ready" },
      { kind: "agent", role: "builder", conversationId: attempt.conversationId! }, f.h.ports);
    expect(report.error).toBeUndefined();
    await settlePendingRemoteActions(f.h.ports);
    expect(read()).toMatchObject({ state: "running", stateDetail: null, cursor: { stageId: "build", state: "running" },
      delivery: { target, ownerId: lane.id, epoch: 2 }, remoteAction: { state: "settled" } });
    expect(read().remoteAction!.error).toBeUndefined();
    expect(await rawPatchPipeline(lane.id, { action: "publish" }, f.h.ports)).toMatchObject({ status: 409,
      error: expect.stringContaining("no accepted revision") });
    expect(read().delivery!.operation).toBeUndefined();
    const lock = path.join(pipelineArtifactsDir(lane.id), "publication.lock");
    descriptor = await acquirePublicationFileLock(lock);
    expect(descriptor).not.toBeNull();
    await tickPipelines([finishReported(f.h, attempt.agentPath!, "pass", "implemented")], f.h.ports);
    expect(read()).toMatchObject({ lastPassedCommit: accepted, cursor: { stageId: "build", state: "committing" },
      runs: [{ stageId: "build", attempts: [expect.objectContaining({ state: "passed" })] }, { stageId: "review", attempts: [] }] });
    expect((await rawPatchPipeline(lane.id, { action: "publish" }, f.h.ports)).error).toBeUndefined();
    expect(read().delivery!.operation).toMatchObject({ sha: accepted, state: "pending" });
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(prHead);
    releasePublicationFileLock(descriptor!); descriptor = null;
    await tickPipelines([], f.h.ports);
    expect(read()).toMatchObject({ state: "running", publishedCommit: accepted,
      cursor: { stageId: "review", state: "pending" }, delivery: { target } });
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(accepted);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/main")).toBe(base);
  } finally {
    if (descriptor !== null) releasePublicationFileLock(descriptor);
    f.close();
  }
}, 20_000);

test.each(["automatic", "publish", "self-takeover", "newer-owner"] as const)("terminal delivery handles %s", async recovery => {
  pinIds(`terminal-delivery-${recovery}`);
  const f = await fixture();
  try {
    const finalStage = { id: "design", kind: "run", role: { roleId: "architect" },
      access: "read-only", prompt: "Write the design", next: null, outputs: ["design.md"] };
    const { owner, lane, target, base, prHead, take, read } = await successor(f, [finalStage]);
    expect((await rawPatchPipeline(owner.id, { action: "close" }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    if (recovery === "automatic") {
      expect((await rawPatchPipeline(lane.id, take, f.h.ports)).error).toBeUndefined();
      await settlePendingRemoteActions(f.h.ports);
    }
    fs.writeFileSync(path.join(lane.worktreeDir, "design.md"), "Accepted design\n");
    await f.finish(2);
    const accepted = await f.git(lane.worktreeDir, "rev-parse", "HEAD");
    expect(accepted).not.toBe(base);
    if (recovery !== "automatic") {
      // Start recovery with the completed owner row an older controller wrote.
      expect(read()).toMatchObject({ state: "completed", publishedCommit: null, lastPassedCommit: accepted });
      expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(prHead);
      await withPipelineMutation(async (rows, persist) => {
        const current = rows.find(row => row.id === lane.id)!;
        delete current.publication;
        Object.assign(current.delivery!, { disposition: "owner", ownerId: lane.id, active: false, publish: "disabled", epoch: 2 });
        current.delivery!.journal.push({ at: CLOCK, kind: "takeover", ownerId: lane.id, epoch: 2,
          reason: "Continue delivery", conversationId: null });
        await persist([current]);
      });
      expect(await rawPatchPipeline(lane.id, { action: "takeover", expectedOwner: lane.id,
        expectedEpoch: 1, reason: "Try stale delivery" }, f.h.ports)).toMatchObject({ status: 409 });
      if (recovery === "newer-owner") {
        const newer = await createPipelineFromRequest({ task: "Take the released PR", repoDir: f.repo, autoStart: false,
          baseRef: base, delivery: { branch: target.branch, remote: "origin", pr: target.pr }, stages: stages as never }, f.h.ports);
        expect(newer.pipeline?.delivery).toMatchObject({ active: true, epoch: 3, target });
        expect(await rawPatchPipeline(lane.id, { action: "publish" }, f.h.ports)).toMatchObject({ status: 409 });
        expect(await rawPatchPipeline(lane.id, { action: "takeover", expectedOwner: lane.id,
          expectedEpoch: 2, reason: "Try a superseded owner claim" }, f.h.ports)).toMatchObject({ status: 409 });
        expect(read()).toMatchObject({ state: "completed", lastPassedCommit: accepted, publishedCommit: null });
        expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(prHead);
        return;
      }
      if (recovery === "publish") {
        expect(await rawPatchPipeline(lane.id, { action: "publish", acceptedSha: base }, f.h.ports)).toMatchObject({ status: 409 });
        expect((await rawPatchPipeline(lane.id, { action: "publish" }, f.h.ports)).error).toBeUndefined();
      } else {
        expect((await rawPatchPipeline(lane.id, { action: "takeover", expectedOwner: lane.id,
          expectedEpoch: 2, reason: "Recover the unpublished pass" }, f.h.ports)).error).toBeUndefined();
        await settlePendingRemoteActions(f.h.ports);
      }
      expect(read()).toMatchObject({ state: "running", cursor: { stageId: "design", state: "committing" }, lastPassedCommit: accepted });
      await tickPipelines([], f.h.ports);
    }
    expect(read()).toMatchObject({ state: "completed", lastPassedCommit: accepted, publishedCommit: accepted,
      delivery: { active: false, publish: "disabled", target, operation: { sha: accepted, state: "settled" } } });
    expect(read().runs[0]!.attempts).toHaveLength(1);
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(accepted);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/main")).toBe(base);
  } finally { f.close(); }
}, 20_000);

test.each(["own", "foreign"] as const)("takeover waits during checkout creation and provisioning retry checks %s custody", async custody => {
  pinIds(`takeover-during-provisioning-${custody}`);
  const f = await fixture();
  try {
    const { lane, target, base, prHead, take, read } = await successor(f, [{ ...stages[0]!, next: null }]);
    const provision = f.h.ports.provisionExec!;
    let admitted: Awaited<ReturnType<typeof rawPatchPipeline>> | undefined;
    let interrupt = false;
    f.h.ports.provisionExec = async (...args) => {
      const [, argv, cwd] = args;
      if (interrupt && cwd === lane.worktreeDir && argv[0] === "rev-parse" && argv[1] === "HEAD") {
        interrupt = false;
        return { code: 128, stdout: "", stderr: "fixture stopped before recording checkout provenance" };
      }
      const result = await provision(...args);
      if (argv[0] === "worktree" && argv[1] === "add" && argv.includes(lane.worktreeDir)) {
        admitted = await rawPatchPipeline(lane.id, take, f.h.ports);
        await settlePendingRemoteActions(f.h.ports);
        interrupt = true;
      }
      return result;
    };
    await tickPipelines([], f.h.ports);
    expect(admitted).toMatchObject({ status: 409, error: expect.stringContaining("wait for checkout provisioning") });
    expect(read()).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("fixture stopped"),
      provisioningJob: { status: "parked", admittedAdd: expect.any(Object) } });
    expect(read().remoteAction).toBeUndefined();
    expect(read().runs[0]!.attempts).toHaveLength(0);
    expect(await f.git(lane.worktreeDir, "branch", "--show-current")).toBe(lane.branch);
    expect(await f.git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(base);
    expect(await f.git(lane.worktreeDir, "status", "--porcelain")).toBe("");
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(prHead);
    if (custody === "foreign") expect(recordWorktreeProvenance(lane.worktreeDir,
      { creator: "pipeline", id: "foreign-fixture-lane" }, new Date(CLOCK))).toBe(true);
    f.h.ports.provisionExec = provision;
    expect((await rawPatchPipeline(lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 0 }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    if (custody === "foreign") {
      expect(read()).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("no matching creation evidence") });
      expect(read().runs[0]!.attempts).toHaveLength(0);
      expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(prHead);
      return;
    }
    expect(read()).toMatchObject({ state: "running", stateDetail: null, checkoutVerified: true, cursor: { stageId: "build", state: "running" } });
    expect((await rawPatchPipeline(lane.id, take, f.h.ports)).error).toBeUndefined();
    await settlePendingRemoteActions(f.h.ports);
    const accepted = await f.commit("deliver after provisioning retry");
    await f.finish(2);
    expect(read()).toMatchObject({ state: "completed", lastPassedCommit: accepted, publishedCommit: accepted, delivery: { target } });
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(accepted);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/main")).toBe(base);
  } finally { f.close(); }
}, 20_000);

test("close owner, create successor on its PR, and publish the successor head", async () => {
  pinIds("closed-owner-successor");
  const f = await fixture();
  try {
    const owner = loadPipelines()[0]!;
    const target = { ...owner.delivery!.target, pr: 17 };
    owner.delivery!.target = target;
    savePipelines([owner]);
    const closed = await rawPatchPipeline(owner.id, { action: "close" }, f.h.ports);
    expect(closed.error).toBeUndefined();
    expect(findPipelineRecord(owner.id)!.state).toBe("closed");
    // Creation must work while teardown still owes the old stage's host.
    expect(findPipelineRecord(owner.id)!.closeTeardown?.phase).not.toBe("settled");
    const successor = await createPipelineFromRequest({ task: "Continue the PR", repoDir: f.repo,
      baseRef: owner.lastPassedCommit, delivery: { branch: target.branch, remote: "origin", pr: target.pr },
      stages: stages as never }, f.h.ports);
    expect(successor.error).toBeUndefined();
    const lane = successor.pipeline!;
    expect(lane.delivery).toMatchObject({ disposition: "owner", active: true, epoch: 2, target });
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    const head = await f.commit("successor implementation");
    await f.finish(2);
    const published = findPipelineRecord(lane.id)!;
    expect(published.publishedCommit).toBe(head);
    expect(published.delivery!.target).toEqual(target);
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(head);
    expect(findPipelineRecord(owner.id)!.delivery).toMatchObject({ active: false, publish: "disabled" });
  } finally { f.close(); }
});

test("a completed comparison takes over a closed owner's PR and publishes its passed head", async () => {
  pinIds("completed-comparison");
  const f = await fixture();
  try {
    const owner = loadPipelines()[0]!;
    const target = { ...owner.delivery!.target, pr: 17 };
    owner.delivery!.target = target; savePipelines([owner]);
    const created = await createPipelineFromRequest({ task: "Compare the fix", repoDir: f.repo,
      baseRef: owner.lastPassedCommit, delivery: { branch: target.branch, remote: "origin", pr: target.pr },
      stages: stages as never }, f.h.ports);
    expect(created.error).toBeUndefined();
    const id = created.pipeline!.id;
    expect(created.pipeline!.delivery!.disposition).toBe("comparison");
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    const head = await f.commit("passed comparison fix");
    await f.finish(2); await tickPipelines([], f.h.ports); await f.finish(3);
    expect(findPipelineRecord(id)!.state).toBe("completed");
    expect(findPipelineRecord(id)!.publishedCommit).not.toBe(head);
    expect((await rawPatchPipeline(owner.id, { action: "close" }, f.h.ports)).error).toBeUndefined();
    await withPipelineMutation(async (pipelines, persist) => {
      const archivedOwner = pipelines.find(pipeline => pipeline.id === owner.id)!;
      archivedOwner.closedAt = "2026-10-01T10:00:00.000Z";
      archivedOwner.closeTeardown = undefined;
      archivedOwner.closeReport = undefined;
      archivedOwner.terminalReap = { rounds: 1, stopped: 0, lastAt: CLOCK, settledAt: CLOCK, settledAttempts: [] };
      await persist();
    });
    expect(await archiveSettledPipelines(Date.parse(CLOCK) + 4 * 86_400_000)).toBe(1);
    expect(loadPipelines().some(pipeline => pipeline.id === owner.id)).toBe(false);
    expect(loadArchivedPipelines().some(pipeline => pipeline.id === owner.id)).toBe(true);
    expect((await rawPatchPipeline(id, { action: "takeover", expectedOwner: owner.id,
      expectedEpoch: 1, reason: "Deliver the passed comparison" }, f.h.ports)).error).toBeUndefined();
    // A fresh controller reads the pending intent and reopens the real stored
    // pass. No parent-process copy supplies the outcome or publication cursor.
    const restarted = await f.execute(process.execPath, ["-e", `
      const { settlePendingRemoteActions } = await import("./src/lib/pipelines/engine.ts");
      await settlePendingRemoteActions();
    `], process.cwd());
    expect(restarted.code, restarted.stderr).toBe(0);
    expect(findPipelineRecord(id)!.remoteAction!.error).toBeUndefined();
    expect((await rawPatchPipeline(id, { action: "publish" }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(await f.git(f.remote, "rev-parse", target.branch)).toBe(head);
    expect(findPipelineRecord(id)).toMatchObject({ state: "completed", publishedCommit: head });
    expect(loadPipelines().some(pipeline => pipeline.id === owner.id)).toBe(false);
  } finally { f.close(); }
});

test.each(["live owner", "closed successor", "hidden successor", "failed verdict", "missing head", "running publisher", "stale epoch"] as const)(
  "completed comparison recovery refuses %s", async condition => {
    savePipelines([]);
    const target = { repository: "fixture", branch: "refs/heads/result", remote: "origin", pr: 17 };
    const lane = (id: string) => buildPipeline({ id, task: "Deliver the passed head", project: "fixture", repoDir: "/fixture",
      now: CLOCK, srcPath: null, srcConversationId: null, stages: [{ id: "review", kind: "run", prompt: "Review", next: null,
        effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-only", promptScaffold: null } }] });
    const owner = await createPipelineWithDelivery(lane("owner"), target);
    const comparison = await createPipelineWithDelivery(lane("comparison"), target);
    owner.state = condition === "live owner" ? "running" : "closed";
    owner.closedAt = condition === "live owner" ? null : CLOCK;
    if (owner.state === "closed") owner.cursor = null;
    if (condition === "running publisher") owner.delivery!.operation = { id: "writer", epoch: 1,
      sha: "a".repeat(40), state: "running" };
    comparison.state = condition === "closed successor" ? "closed" : "completed";
    comparison.closedAt = CLOCK; comparison.cursor = null;
    comparison.hiddenAt = condition === "hidden successor" ? CLOCK : null;
    comparison.lastPassedCommit = condition === "missing head" ? "" : "a".repeat(40);
    comparison.runs[0]!.attempts = [{ n: 1, state: "passed", verdict: { status: condition === "failed verdict" ? "fail" : "pass" },
      effectiveRole: comparison.stages[0]!.effectiveRole, startedAt: CLOCK, completedAt: CLOCK,
      launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
      input: null, output: null, error: null, activatedBy: null }];
    savePipelines([owner, comparison]);
    const taken = await takeoverPipelineDelivery(comparison.id, owner.id, condition === "stale epoch" ? 99 : 1, "Recover", null);
    expect(taken.status).toBe(409);
    expect(findPipelineRecord(comparison.id)!.delivery).toMatchObject({ disposition: "comparison", active: false, epoch: 1 });
    expect(findPipelineRecord(owner.id)!.delivery!.epoch).toBe(1);
    if (condition === "running publisher") expect(findPipelineRecord(owner.id)!.delivery!.active).toBe(true);
  });

test.each(["refused", "superseded"] as const)("a %s takeover parks a progressing comparison and emits a lane event", async (outcome) => {
  pinIds(`takeover-${outcome}`);
  const f = await fixture();
  try {
    const owner = loadPipelines()[0]!;
    const created = await createPipelineFromRequest({ task: "Recover publication", repoDir: f.repo,
      baseRef: owner.lastPassedCommit, delivery: { branch: owner.delivery!.target.branch, remote: "origin" },
      stages: stages as never }, f.h.ports);
    expect(created.error).toBeUndefined();
    const id = created.pipeline!.id;
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    expect((await rawPatchPipeline(id, { action: "takeover", expectedOwner: owner.id,
      expectedEpoch: outcome === "refused" ? 99 : 1, reason: "Recover delivery" }, f.h.ports)).error).toBeUndefined();
    if (outcome === "superseded") await withPipelineMutation(async (lanes, persist) => {
      const lane = lanes.find(item => item.id === id)!;
      lane.lastPassedCommit = "b".repeat(40);
      await persist([lane]);
    });
    await settlePendingRemoteActions({ ...f.h.ports, now: () => CLOCK });
    const lane = findPipelineRecord(id)!;
    expect(lane.remoteAction!.state).toBe("settled");
    expect(lane.remoteAction!.error).toBeTypeOf("string");
    expect(lane.state).toBe("needs_decision");
    expect(lane.stateDetail).toContain(lane.remoteAction!.error!);
    expect(projectPipelineEvents([lane])).toContainEqual(expect.objectContaining({
      type: "stage_blocked", at: CLOCK, summary: expect.stringContaining(lane.remoteAction!.error!),
    }));
    expect(lane.publishedCommit).toBeNull();
  } finally { f.close(); }
});

test("a pending takeover holds the pass boundary until its owner claim settles", async () => {
  pinIds("pending-takeover");
  const f = await fixture();
  let descriptor: number | null = null;
  try {
    const owner = loadPipelines()[0]!;
    const created = await createPipelineFromRequest({ task: "Take over before passing", repoDir: f.repo,
      baseRef: owner.lastPassedCommit, delivery: { branch: owner.delivery!.target.branch, remote: "origin" },
      stages: stages as never }, f.h.ports);
    expect(created.error).toBeUndefined();
    const id = created.pipeline!.id;
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    const head = await f.commit("waiting for delivery authority");
    expect((await rawPatchPipeline(id, { action: "takeover", expectedOwner: owner.id,
      expectedEpoch: 1, reason: "Deliver before advancing" }, f.h.ports)).error).toBeUndefined();
    const lock = path.join(pipelineArtifactsDir(id), "remote-action.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    descriptor = await acquirePublicationFileLock(lock);
    expect(descriptor).not.toBeNull();
    await f.finish(2);
    const waiting = findPipelineRecord(id)!;
    expect(waiting.remoteAction!.state).toBe("pending");
    expect(waiting.cursor).toMatchObject({ stageId: "build", state: "running" });
    expect(waiting.lastPassedCommit).toBe(owner.lastPassedCommit);
    releasePublicationFileLock(descriptor!); descriptor = null;
    await settlePendingRemoteActions(f.h.ports);
    expect(findPipelineRecord(id)!.remoteAction!.error).toBeUndefined();
    await f.finish(2);
    expect(await f.git(f.remote, "rev-parse", owner.delivery!.target.branch)).toBe(head);
  } finally {
    if (descriptor !== null) releasePublicationFileLock(descriptor);
    f.close();
  }
});

test("a takeover lock refusal replaces its pending acknowledgement with a visible park", async () => {
  pinIds("takeover-lock-refusal");
  const f = await fixture();
  try {
    const owner = loadPipelines()[0]!;
    const created = await createPipelineFromRequest({ task: "Recover the parked PR", repoDir: f.repo,
      baseRef: owner.lastPassedCommit, delivery: { branch: owner.delivery!.target.branch, remote: "origin" },
      stages: stages as never }, f.h.ports);
    expect(created.error).toBeUndefined();
    const lane = created.pipeline!;
    lane.state = "needs_decision"; lane.stateDetail = null;
    savePipelines([owner, lane]);
    expect((await rawPatchPipeline(lane.id, { action: "takeover", expectedOwner: owner.id,
      expectedEpoch: 1, reason: "Recover publication" }, f.h.ports)).error).toBeUndefined();
    const lock = path.join(pipelineArtifactsDir(lane.id), "remote-action.lock");
    fs.mkdirSync(lock, { recursive: true });
    await settlePendingRemoteActions(f.h.ports);
    const current = findPipelineRecord(lane.id)!;
    expect(current.state).toBe("needs_decision");
    expect(current.stateDetail).toContain("could not be opened");
    expect(current.remoteAction!.error).toContain("could not be opened");
    expect(current.delivery!.journal.at(-1)!.reason).toContain("refused");
  } finally { f.close(); }
});

test.each(["pause", "owner epoch", "passed head"] as const)("takeover revalidates %s after its remote probe", async changed => {
  pinIds(`probe-${changed}`);
  const f = await fixture();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let settlement: Promise<void> | undefined;
  try {
    const owner = loadPipelines()[0]!;
    const created = await createPipelineFromRequest({ task: "Revalidate takeover", repoDir: f.repo,
      baseRef: owner.lastPassedCommit, delivery: { branch: owner.delivery!.target.branch, remote: "origin" },
      stages: stages as never }, f.h.ports);
    expect(created.error).toBeUndefined();
    const id = created.pipeline!.id;
    const lock = path.join(f.root, "interrupted-publisher.lock"); fs.writeFileSync(lock, "");
    const stat = fs.statSync(lock);
    owner.delivery!.operation = { id: "interrupted-publisher", epoch: 1, sha: owner.lastPassedCommit, state: "running",
      executor: { pid: 1, identity: null, lock, lockIdentity: `${stat.dev}:${stat.ino}` } };
    savePipelines([owner, findPipelineRecord(id)!]);
    expect((await rawPatchPipeline(id, { action: "takeover", expectedOwner: owner.id,
      expectedEpoch: 1, reason: "Reconcile the writer" }, f.h.ports)).error).toBeUndefined();
    let entered!: () => void;
    const probing = new Promise<void>(resolve => { entered = resolve; });
    settlement = settlePendingRemoteActions({ ...f.h.ports, exec: async (...args) => {
      entered(); await held;
      return f.h.ports.exec(...args);
    } });
    expect(await Promise.race([probing.then(() => true), settlement.then(() => false)])).toBe(true);
    if (changed === "pause") expect((await rawPatchPipeline(id, { action: "pause" }, f.h.ports)).error).toBeUndefined();
    else await withPipelineMutation(async (lanes, persist) => {
      const current = lanes.find(item => item.id === (changed === "owner epoch" ? owner.id : id))!;
      if (changed === "owner epoch") { current.delivery!.epoch++; current.delivery!.operation!.epoch++; }
      else current.lastPassedCommit = "b".repeat(40);
      await persist([current]);
    });
    release(); await settlement;
    const refused = findPipelineRecord(id)!;
    expect(refused.remoteAction!.error).toBeTypeOf("string");
    expect(refused.delivery).toMatchObject({ disposition: "comparison", active: false, epoch: 1 });
    expect(refused.state).toBe(changed === "pause" ? "paused" : "needs_decision");
    if (changed === "pause") expect(refused.stateDetail).toContain("paused");
  } finally { release(); await settlement; f.close(); }
});
