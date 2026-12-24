import { expect, test, fs, path, tickPipelines, savePipelines, pipelineRevision, rawPatchPipeline, entry } from "./engine.fixture";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { OPERATOR_PAUSE_RESUME_ACTOR } from "@/lib/pauseResumeActor";
import { currentPipelineBranchHead } from "./git";
import { current, fixture, stages, isolatePublicationGit } from "./publicationRecovery.fixture";

isolatePublicationGit();

test.each(["before restart", "after restart", "previously parked", "missing receipt", "lost content", "remote race"] as const)
("a replacement settles a published stage rebased on main (%s)", async shape => {
  const build = { id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: "fix" };
  const f = await fixture(undefined, [build, { ...build, id: "fix", next: "review" }, stages[1]!]);
  try {
    const lane = f.lane();
    await f.commit("published implementation");
    await f.git(f.repo, "commit", "--allow-empty", "-m", "first main advance");
    await f.git(f.repo, "push", "origin", "main");
    await f.git(lane, "fetch", "origin", "main");
    await f.git(lane, "rebase", "origin/main");
    const published = await f.git(lane, "rev-parse", "HEAD");
    await f.finish();
    expect(current().publishedCommit).toBe(published);
    await tickPipelines([], f.h.ports);
    const first = current().runs.find(run => run.stageId === "fix")!.attempts[0]!;
    fs.writeFileSync(path.join(f.repo, "main.txt"), "new main work\n");
    await f.git(f.repo, "add", "main.txt");
    await f.git(f.repo, "commit", "-m", "advance main");
    await f.git(f.repo, "push", "origin", "main");
    await f.git(lane, "fetch", "origin", "main");
    if (shape !== "after restart") await f.git(lane, "rebase", "origin/main");
    const inherited = await f.git(lane, "rev-parse", "HEAD");
    if (shape === "missing receipt") fs.unlinkSync(path.join(stageGitReceiptDirectory(first.launchId!), "commits", inherited));
    f.h.durableTurns.set(first.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(first.startedAt!) + 1 });
    f.h.advanceWallClock(600_000);
    f.h.ports.conversationTurnInterrupted = async () => "dead";
    await tickPipelines([entry(first.agentPath!)], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(current().runs.find(run => run.stageId === "fix")!.attempts[1]!.restartContext?.previousAttempt).toBe(1);
    if (shape === "after restart") await f.git(lane, "rebase", "origin/main");
    if (shape === "lost content") await f.git(lane, "reset", "--hard", "origin/main");
    fs.writeFileSync(path.join(lane, "fix.txt"), "replacement work\n");
    await f.git(lane, "add", "fix.txt");
    await f.git(lane, "commit", "-m", "replacement work");
    const head = await f.git(lane, "rev-parse", "HEAD");
    if (shape === "remote race") {
      const exec = f.h.ports.exec;
      let moved = false;
      f.h.ports.exec = async (command, args, ...rest) => {
        const result = await exec(command, args, ...rest);
        if (!moved && command === "git" && args[0] === "rev-list" && args.includes("--max-count=128")) {
          moved = true;
          await f.git(f.remote, "update-ref", current().delivery!.target.branch, current().baseRef, published);
        }
        return result;
      };
    }
    if (shape === "previously parked" || shape === "missing receipt") {
      const parked = current();
      const replacement = parked.runs.find(run => run.stageId === "fix")!.attempts[1]!;
      parked.state = "needs_decision";
      parked.cursor!.state = "committing";
      replacement.state = "needs_decision";
      replacement.verdict = { status: "pass" };
      replacement.error = parked.stateDetail = "settling the stage push: the replacement dropped its starting history; both tips are preserved";
      savePipelines([parked]);
      await tickPipelines([], f.h.ports);
    } else await f.finish(3);
    const settled = current();
    const remote = await f.git(f.remote, "rev-parse", settled.delivery!.target.branch);
    if (shape === "missing receipt" || shape === "lost content" || shape === "remote race") {
      expect(settled.state).toBe("needs_decision");
      expect(settled.stateDetail).toContain("publish with acceptedSha");
      expect(remote).toBe(shape === "remote race" ? settled.baseRef : published);
      expect(await f.git(lane, "rev-parse", "HEAD")).toBe(head);
      if (shape === "missing receipt") {
        expect(settled.stateDetail).toContain("not created in the attempt worktree");
        await tickPipelines([], f.h.ports);
        expect(current().stateDetail).toBe(settled.stateDetail);
      }
    } else {
      expect(settled.cursor?.stageId, settled.stateDetail ?? "").toBe("review");
      expect(settled.lastPassedCommit).toBe(remote);
      expect(settled.publishedCommit).toBe(remote);
      expect(await f.git(lane, "show", "-s", "--format=%P", remote)).toBe(`${head} ${published}`);
      expect(await f.git(lane, "rev-parse", `${remote}^{tree}`)).toBe(await f.git(lane, "rev-parse", `${head}^{tree}`));
    }
  } finally { f.close(); }
});

test("a custody decision without a repair turn expires only after checking current work", async () => {
  const f = await fixture();
  try {
    const head = await f.commit("unrecorded output");
    const attempt = current().runs[0]!.attempts[0]!;
    fs.unlinkSync(path.join(stageGitReceiptDirectory(attempt.launchId!), "commits", head));
    await f.finish();
    const parked = current();
    expect(parked.runs[0]!.attempts[0]!.completedAt).toBeNull();
    expect(parked.runs[0]!.attempts[0]!.publicationRepair).toBeUndefined();
    const answer = (key: string) => rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: key,
      answer: "Investigate the unrecorded output.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    f.h.setConversationActive(null);
    expect((await answer("early")).status).toBe(409);
    f.h.advanceWallClock(3_600_000);
    f.h.setConversationActive(true);
    expect((await answer("active")).status).toBe(409);
    f.h.setConversationActive(null);
    f.h.ports.conversationDeliveryOutstanding = () => true;
    expect((await answer("queued")).status).toBe(409);
    f.h.ports.conversationDeliveryOutstanding = () => false;
    const now = Date.parse(f.h.ports.now());
    f.h.durableTurns.set(attempt.agentPath!, { turn: "busy", message: null, lastRecordAt: now });
    expect((await answer("recent")).status).toBe(409);
    f.h.durableTurns.set(attempt.agentPath!, { turn: "terminal", message: null, backgroundTasks: [
      { kind: "command", id: "producer-check", startedAt: now, expiresAt: null },
    ] });
    expect((await answer("background")).status).toBe(409);
    f.h.durableTurns.delete(attempt.agentPath!);
    expect((await answer("expired")).error).toBeUndefined();
    expect(current().runs[0]!.attempts).toHaveLength(2);
  } finally { f.close(); }
});

test.each(["running", "paused"] as const)("retry-stage rechecks a dirty publication while %s", async state => {
  const f = await fixture();
  try {
    const head = await f.commit("passed implementation");
    f.refuse();
    await f.finish();
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    const lane = current();
    expect(lane.stateDetail).toContain("retry-stage");
    const attempt = lane.runs[0]!.attempts[0]!;
    const operation = lane.delivery!.operation!;
    if (state === "paused") {
      attempt.publicationRepair = { sha: head, baseSha: lane.baseRef, stageId: "build", attempt: attempt.n,
        operationId: operation.id, refusedAt: f.h.ports.now(), paths: [], messageTs: null, detail: lane.stateDetail!,
        outcome: { status: "rejected", reason: "producer could not repair the original failure" } };
    }
    // The retry settled before the controller consumed the new refusal.
    const file = path.join(f.lane(), "pending.txt");
    fs.writeFileSync(file, "preserve this work\n");
    const dirty = await currentPipelineBranchHead(lane, f.h.ports.exec);
    if (dirty.ok) throw new Error("expected a dirty checkout");
    expect(dirty.error).toContain("uncommitted changes");
    operation.id = "retry-publication";
    // The paused case carries the wording older controllers stored.
    operation.result = { ok: false, error: state === "paused" ? `${dirty.error} review` : dirty.error };
    operation.passedStage = true;
    lane.state = "running";
    savePipelines([lane]);
    if (state === "paused") expect((await rawPatchPipeline(lane.id, { action: "pause" }, f.h.ports)).error).toBeUndefined();
    const retry = { action: "retry-stage" as const, expectedStageId: "build", expectedAttempt: attempt.n };
    expect((await rawPatchPipeline(lane.id, { ...retry, expectedAttempt: attempt.n + 1 }, f.h.ports)).code).toBe("STAGE_CHANGED");
    if (state === "paused") {
      f.h.setConversationActive(true);
      expect((await rawPatchPipeline(lane.id, retry, f.h.ports)).error).toContain("producer repair turn");
      f.h.setConversationActive(false);
    } else {
      const active = f.h.ports.conversationAgentActive;
      f.h.ports.conversationAgentActive = async () => {
        const moved = current();
        moved.delivery!.operation!.id = "later-publication";
        savePipelines([moved]);
        return false;
      };
      expect((await rawPatchPipeline(lane.id, retry, f.h.ports)).status).toBe(409);
      expect(current().delivery!.operation!.id).toBe("later-publication");
      f.h.ports.conversationAgentActive = active;
    }
    expect((await rawPatchPipeline(lane.id, retry, f.h.ports)).error).toBeUndefined();
    expect(current().state).toBe(state);
    expect(current().delivery!.operation).toBeUndefined();
    expect(current().lastPassedCommit).toBe(head);
    expect(fs.readFileSync(file, "utf8")).toBe("preserve this work\n");
    fs.unlinkSync(file);
    if (state === "paused") expect((await rawPatchPipeline(lane.id, { action: "resume" }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current()).toMatchObject({ publishedCommit: head, cursor: { stageId: "review" } });
    expect(f.h.spawnInputs).toHaveLength(1);
  } finally { f.close(); }
});
