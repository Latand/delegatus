import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { closeAndDrain, expect, finishReported, fs, loadPipelines, patchPipeline, path, realWorktreeLane, test, tickPipelines } from "./engine.fixture";

const stages = [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null }];
const commit = ["commit", "--no-verify", "--allow-empty", "-m", "Fixture stage commit"];

async function lane(launchError?: string) {
  const fixture = await realWorktreeLane("stage-git-lifecycle", stages, undefined, false, false, { launchError });
  const current = () => loadPipelines().find(pipeline => pipeline.id === fixture.id)!;
  const attempt = () => current().runs[0]!.attempts[0]!;
  const receipt = stageGitReceiptDirectory(attempt().launchId!);
  const markers = () => fs.existsSync(path.join(receipt, "commits")) ? fs.readdirSync(path.join(receipt, "commits")).sort() : [];
  const head = () => fixture.git(fixture.worktree, "rev-parse", "HEAD");
  return { ...fixture, current, attempt, receipt, markers, head, cleanup: () => fs.rmSync(fixture.root, { recursive: true, force: true }) };
}

test("a live stage can commit with a creation receipt", async () => {
  const f = await lane();
  try {
    expect(f.attempt().state).toBe("running");
    const result = await f.agentGit(commit);
    expect(result.code, result.stderr).toBe(0);
    expect(await f.head()).not.toBe(f.base);
    expect(f.markers()).toEqual([await f.head()]);
  } finally { f.cleanup(); }
});

test("missing binding names the lane and routes for new work and an existing head", async () => {
  const f = await lane();
  try {
    const result = await f.agentGit(commit, { LLV_STAGE_GIT_RECEIPT: "", LLV_STAGE_GIT_WORKTREE: "" });
    expect(result.code).not.toBe(0);
    expect(await f.head()).toBe(f.base);
    expect(f.markers()).toEqual([]);
    expect(result.stderr).toContain("missing binding");
    expect(result.stderr).toContain(path.basename(f.worktree));
    expect(result.stderr).toContain("run or retry the stage");
    expect(result.stderr).toContain("skip-stage accepts an existing head");
    expect(result.stderr).toContain("Do not set LLV_STAGE_GIT_RECEIPT or LLV_STAGE_GIT_WORKTREE by hand");
  } finally { f.cleanup(); }
});

test.each(["failed launch", "pass", "fail", "park", "close"] as const)("hand-set binding cannot credit a commit after %s", async end => {
  const f = await lane(end === "failed launch" ? "fixture launch rejected before dispatch" : undefined);
  try {
    if (end === "pass" || end === "fail") {
      await tickPipelines([finishReported(f.h, f.attempt().agentPath!, end, "Stage finished")], f.h.ports);
      expect(f.attempt().state).toBe(end === "pass" ? "passed" : "failed");
    } else if (end === "park") {
      await tickPipelines([f.h.finish(f.attempt().agentPath!, "needs_decision", "Choose the next step")], f.h.ports);
      expect(f.current().state).toBe("needs_decision");
    } else if (end === "close") {
      expect((await closeAndDrain(f.id, { action: "close" }, f.h.ports)).error).toBeUndefined();
      expect(f.current().state).toBe("closed");
    } else {
      expect(f.h.ports.spawnReceipt(f.attempt().launchId!)).toMatchObject({ state: "failed", transcript: null });
      expect(f.attempt().agentPath).toBeNull();
      expect(f.current().state).toBe("needs_decision");
    }
    const before = await f.head();
    const receipts = f.markers();
    const denied = await f.agentGit(commit, { LLV_STAGE_GIT_RECEIPT: f.receipt, LLV_STAGE_GIT_WORKTREE: f.worktree });
    expect({ accepted: denied.code === 0, head: await f.head(), markers: f.markers() }).toEqual({ accepted: false, head: before, markers: receipts });
    expect(denied.stderr).toContain("binding is retired");
    expect(denied.stderr).toContain(path.basename(f.worktree));
    expect(denied.stderr).toContain("run or retry the stage");
    expect(denied.stderr).toContain("skip-stage accepts an existing head");
    expect(denied.stderr).toContain("Do not set LLV_STAGE_GIT_RECEIPT or LLV_STAGE_GIT_WORKTREE by hand");
  } finally { f.cleanup(); }
});

test("the legacy /dev/null owner marker reports retirement with the lane recovery route", async () => {
  const f = await lane();
  try {
    fs.writeFileSync(path.join(f.receipt, "owner"), "/dev/null");
    const result = await f.agentGit(commit, { LLV_STAGE_GIT_RECEIPT: f.receipt, LLV_STAGE_GIT_WORKTREE: f.worktree });
    expect(result.code).not.toBe(0);
    expect(await f.head()).toBe(f.base);
    expect(f.markers()).toEqual([]);
    expect(result.stderr).toContain("binding is retired");
    expect(result.stderr).toContain(path.basename(f.worktree));
    expect(result.stderr).toContain("run or retry the stage");
    expect(result.stderr).toContain("skip-stage accepts an existing head");
    expect(result.stderr).toContain("Do not set LLV_STAGE_GIT_RECEIPT or LLV_STAGE_GIT_WORKTREE by hand");
  } finally { f.cleanup(); }
});

test.each(["seat", "operator", "agent"] as const)("skip-stage attributes the result to the %s", async role => {
  const f = await lane();
  try {
    await tickPipelines([f.h.finish(f.attempt().agentPath!, "needs_decision", "Choose the next step")], f.h.ports);
    const actor = role === "operator" ? { kind: "operator" as const } : {
      kind: "agent" as const, role: role === "seat" ? "orchestrator" : null, conversationId: "conversation_fixture_actor",
    };
    const skipped = await patchPipeline(f.id, { action: "skip-stage" }, f.h.ports, actor);
    expect(skipped.error).toBeUndefined();
    expect(f.attempt()).toMatchObject({ state: "skipped", output: `Skipped by ${role}.` });
    expect(f.current().remoteAction?.actor).toEqual(actor);
  } finally { f.cleanup(); }
});

test("an aborted commit after close leaves no marker from its prepared transaction", async () => {
  const f = await lane();
  const gitDir = await f.git(f.worktree, "rev-parse", "--absolute-git-dir");
  const hooks = path.join(gitDir, "hooks");
  const prepared = path.join(f.root, "transaction-prepared");
  const release = path.join(f.root, "release-transaction");
  let committing: ReturnType<typeof f.agentGit> | undefined;
  fs.writeFileSync(path.join(hooks, "reference-transaction"), `#!/bin/sh
if [ "$1" = prepared ]; then
  cat >/dev/null
  : > "$LLV_FIXTURE_PREPARED"
  while [ ! -e "$LLV_FIXTURE_RELEASE" ]; do sleep 0.01; done
fi
`, { mode: 0o700 });
  try {
    const first = await f.agentGit(commit);
    expect(first.code, first.stderr).toBe(0);
    const beforeHead = await f.head();
    const beforeMarkers = f.markers();
    expect(beforeMarkers).toEqual([beforeHead]);
    committing = f.agentGit(commit, { LLV_FIXTURE_PREPARED: prepared, LLV_FIXTURE_RELEASE: release });
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(prepared) && Date.now() < deadline) await Bun.sleep(10);
    expect(fs.existsSync(prepared)).toBe(true);
    expect(f.markers()).toEqual(beforeMarkers);
    expect((await closeAndDrain(f.id, { action: "close" }, f.h.ports)).error).toBeUndefined();
    fs.writeFileSync(release, "continue");
    const result = await committing;
    expect(result.code).not.toBe(0);
    expect(await f.head()).toBe(beforeHead);
    expect(f.markers()).toEqual(beforeMarkers);
    expect(f.markers().some(name => name.startsWith(".pending-"))).toBe(false);
  } finally {
    fs.writeFileSync(release, "continue");
    if (committing) await committing.catch(() => undefined);
    f.cleanup();
  }
});
