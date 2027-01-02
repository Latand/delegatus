import { Database } from "bun:sqlite";
import { reopenStageGitGuard, retireStageGitGuard, stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { installPipelineControllerIndex } from "@/lib/state/pipelineControllerIndex";
import { realExec } from "@/lib/workflows/provision";
import { closeAndDrain, engineModule, savePipelines, expect, finishReported, fs, loadPipelines, patchPipeline, path, realWorktreeLane, test, tickPipelines } from "./engine.fixture";
import { withControllerPipelineScope } from "./controllerScope";

const stages = [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null }];
const commit = ["commit", "--no-verify", "--allow-empty", "-m", "Fixture stage commit"];

test("a fresh controller database indexes terminal stage Git bindings on first startup", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE state_rows(collection TEXT, row_key TEXT, value_json TEXT, row_order INTEGER)");
    db.run("INSERT INTO state_rows VALUES ('pipelines','pipeline-fixture',?,1)", [JSON.stringify({
      state: "running", runs: [{ attempts: [{ state: "failed", launchId: "fixture-launch" }] }],
    })]);

    installPipelineControllerIndex(db, process.env.LLV_STATE_DIR!);
    const candidates = () => db.query("SELECT row_key FROM pipeline_controller_work WHERE kind='stage-git-retirement'").all();
    expect(candidates()).toEqual([{ row_key: "pipeline-fixture" }]);
    expect(db.query("SELECT version FROM pipeline_controller_work_meta").get()).toEqual({ version: 5 });
    expect(installPipelineControllerIndex(db, process.env.LLV_STATE_DIR!)).toBe(false);
    expect(candidates()).toEqual([{ row_key: "pipeline-fixture" }]);

    db.run("UPDATE state_rows SET value_json=?", [JSON.stringify({ state: "running", runs: [] })]);
    expect(candidates()).toEqual([]);
  } finally { db.close(); }
});

test("upgrading the controller wakes completed lanes with a pending worker retry", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE state_rows(collection TEXT, row_key TEXT, value_json TEXT, row_order INTEGER)");
    db.exec("CREATE TABLE pipeline_controller_work_meta(version INTEGER); INSERT INTO pipeline_controller_work_meta VALUES (2)");
    db.run("INSERT INTO state_rows VALUES ('pipelines','waiting',?,1)", [JSON.stringify({
      state: "completed", workerRetry: { request: { action: "retry-stage" } }, runs: [],
    })]);
    expect(installPipelineControllerIndex(db, process.env.LLV_STATE_DIR!)).toBe(true);
    const retries = () => db.query("SELECT row_key FROM pipeline_controller_work WHERE kind='remote'").all();
    expect(retries()).toEqual([{ row_key: "waiting" }]);
    db.run("UPDATE state_rows SET value_json=?", [JSON.stringify({ state: "completed", runs: [] })]);
    expect(retries()).toEqual([]);
  } finally { db.close(); }
});

async function lane(launchError?: string) {
  const fixture = await realWorktreeLane("stage-git-lifecycle", stages, undefined, false, false, { launchError });
  const current = () => loadPipelines().find(pipeline => pipeline.id === fixture.id)!;
  const attempt = () => current().runs[0]!.attempts[0]!;
  const receipt = stageGitReceiptDirectory(attempt().launchId!);
  const markers = () => fs.existsSync(path.join(receipt, "commits")) ? fs.readdirSync(path.join(receipt, "commits")).sort() : [];
  const head = () => fixture.git(fixture.worktree, "rev-parse", "HEAD");
  return { ...fixture, current, attempt, receipt, markers, head, cleanup: () => fs.rmSync(fixture.root, { recursive: true, force: true }) };
}

test("a scoped pass retires a legacy completed launch before dropping its last obligation", async () => {
  const f = await lane();
  try {
    const { selectPipelineControllerWork } = await import("./store");
    const queued = async () => (await selectPipelineControllerWork(0, [], 4, [f.id])).some(row => row.row_key === f.id);
    const pipeline = f.current();
    pipeline.state = "completed";
    pipeline.cursor = null;
    pipeline.runs[0]!.attempts[0]!.state = "passed";
    pipeline.runs[0]!.attempts[0]!.completedAt = f.h.ports.now();
    pipeline.terminalReap = { rounds: 1, stopped: 1, lastAt: pipeline.createdAt, settledAt: pipeline.createdAt, settledAttempts: ["build:1"] };
    savePipelines([pipeline]);
    const owner = path.join(f.receipt, "owner");
    const pass = () => withControllerPipelineScope([f.id], () => tickPipelines([], f.h.ports));
    expect(await queued()).toBe(true);
    expect(fs.readFileSync(owner, "utf8")).not.toBe("/dev/null");
    fs.renameSync(owner, owner + ".saved");
    fs.mkdirSync(owner);
    await expect(pass()).rejects.toThrow();
    expect(f.attempt().gitRetiredLaunchId).toBeUndefined();
    expect(await queued()).toBe(true);
    fs.rmdirSync(owner);
    fs.renameSync(owner + ".saved", owner);
    await pass();
    expect(fs.readFileSync(owner, "utf8")).toBe("/dev/null");
    expect(f.attempt().gitRetiredLaunchId).toBe(f.attempt().launchId!);
    expect(await queued()).toBe(false);
  } finally { f.cleanup(); }
});

test("closed launches retain the repair until the matching spawn receipt settles", async () => {
  const f = await lane();
  try {
    const { selectControllerPipelines } = await import("./store");
    const candidate = async () => (await selectControllerPipelines("closed-launch")).some(row => row.id === f.id);
    const pipeline = f.current();
    pipeline.state = "closed";
    pipeline.closedAt = f.h.ports.now();
    pipeline.cursor = null;
    const attempt = pipeline.runs[0]!.attempts[0]!;
    attempt.paneId = null;
    const receipt = { launchId: attempt.launchId!, conversationId: attempt.conversationId!, paneId: null,
      sessionId: attempt.sessionId, transcript: attempt.agentPath };
    savePipelines([pipeline]);
    const pass = () => withControllerPipelineScope([f.id], () => tickPipelines([], f.h.ports));
    f.h.ports.spawnReceipt = () => ({ ...receipt, state: "path-pending" });
    await pass();
    expect(await candidate()).toBe(true);
    f.h.ports.spawnReceipt = () => ({ ...receipt, conversationId: "other", state: "completed" });
    await pass();
    expect(await candidate()).toBe(true);
    f.h.ports.spawnReceipt = () => ({ ...receipt, state: "completed" });
    await pass();
    expect(f.attempt().closedLaunchSettledId).toBe(receipt.launchId);
    expect(await candidate()).toBe(false);
  } finally { f.cleanup(); }
});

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
      f.h.ports.originalLaunchOperations = async () => "rejected";
      await tickPipelines([], f.h.ports);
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

test("a provider cut keeps the binding, so the work its agent finishes later is committed and accepted", async () => {
  const f = await lane();
  try {
    f.h.ports.conversationGeneration = () => ({ engine: "codex", model: f.attempt().effectiveRole.model, effort: f.attempt().effectiveRole.effort,
      serviceTier: null, accountId: f.attempt().accountId ?? null, sessionId: "session-1", agentPath: "/codex/stage-1.jsonl" });
    f.h.setConversationActive(false);
    const text = "Provider refused the turn";
    const ts = Date.parse(f.h.ports.now());
    f.h.durableTurns.set("/codex/stage-1.jsonl", { turn: "terminal", message: { text, ts }, terminalProviderMessage: { text, ts, errorClass: "other" } });
    await tickPipelines([], f.h.ports);
    expect(f.current()).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("stage cut by provider error") });

    const committed = await f.agentGit(commit);
    expect(committed.code, committed.stderr).toBe(0);
    const head = await f.head();
    expect(f.markers()).toEqual([head]);
    const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Finished after the cut" },
      { kind: "agent", role: "builder", conversationId: f.attempt().conversationId! }, f.h.ports);
    expect(report.error).toBeUndefined();
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", "Finished")], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(f.attempt().state).toBe("passed");
    expect(f.current().lastPassedCommit).toBe(head);
    expect((await f.agentGit(commit)).stderr).toContain("binding is retired");
  } finally { f.cleanup(); }
});

test("controller startup retires a retained failed receipt from an older installed guard", async () => {
  const f = await lane("fixture launch rejected before dispatch");
  try {
    const gitDir = await f.git(f.worktree, "rev-parse", "--absolute-git-dir");
    const ownerFile = path.join(gitDir, "delegatus-stage-owner");
    fs.writeFileSync(path.join(f.receipt, "owner"), ownerFile);
    fs.writeFileSync(ownerFile, f.receipt);
    f.h.ports.originalLaunchOperations = async () => "rejected";
    expect(fs.readFileSync(path.join(f.receipt, "owner"), "utf8")).toBe(ownerFile);
    const restarted = await import(new URL("./engine.ts?stage-git-rollout-retirement", import.meta.url).href) as typeof import("./engine");
    await restarted.tickPipelines([], f.h.ports);
    expect(fs.readFileSync(path.join(f.receipt, "owner"), "utf8")).toBe("/dev/null");
    const before = await f.head();
    const result = await f.agentGit(commit, { LLV_STAGE_GIT_RECEIPT: f.receipt, LLV_STAGE_GIT_WORKTREE: f.worktree });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("binding is retired");
    expect(await f.head()).toBe(before);
    expect(f.markers()).toEqual([]);
  } finally { f.cleanup(); }
});

test("the legacy /dev/null owner marker reports retirement with the lane recovery route", async () => {
  const f = await lane();
  try {
    const installedHooks = await f.git(f.worktree, "config", "--path", "--get", "core.hooksPath");
    const installedHook = path.join(path.isAbsolute(installedHooks) ? installedHooks : path.resolve(f.worktree, installedHooks), "reference-transaction");
    expect(fs.existsSync(installedHook)).toBe(true);
    const installedContents = fs.readFileSync(installedHook);
    expect((await closeAndDrain(f.id, { action: "close" }, f.h.ports)).error).toBeUndefined();
    expect(fs.readFileSync(path.join(f.receipt, "owner"), "utf8")).toBe("/dev/null");
    expect(fs.readFileSync(installedHook)).toEqual(installedContents);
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

test("a reopened binding takes commits again until a successor owns the worktree", async () => {
  const f = await lane();
  try {
    const launchId = f.attempt().launchId!;
    await retireStageGitGuard(launchId);
    expect((await f.agentGit(commit)).stderr).toContain("binding is retired");
    expect(await reopenStageGitGuard(launchId, f.worktree, realExec)).toBe(true);
    const committed = await f.agentGit(commit);
    expect(committed.code, committed.stderr).toBe(0);
    expect(f.markers()).toEqual([await f.head()]);

    await retireStageGitGuard(launchId);
    const gitDirectory = await f.git(f.worktree, "rev-parse", "--absolute-git-dir");
    fs.writeFileSync(path.join(gitDirectory, "delegatus-stage-owner"), stageGitReceiptDirectory("fixture-successor"));
    expect(await reopenStageGitGuard(launchId, f.worktree, realExec)).toBe(false);
    expect((await f.agentGit(commit)).code).not.toBe(0);
    expect(f.markers()).toEqual([await f.head()]);
  } finally { f.cleanup(); }
});

test.each(["seat", "operator", "agent"] as const)("skip-stage attributes the result to the %s", async role => {
  const f = await lane();
  try {
    await tickPipelines([f.h.finish(f.attempt().agentPath!, "needs_decision", "Choose the next step")], f.h.ports);
    const actor = role === "operator" ? { kind: "operator" as const } : {
      kind: "agent" as const, role: role === "seat" || role === "agent" ? "orchestrator" : null, conversationId: "conversation_fixture_actor",
      ...(role === "seat" ? { designatedSeat: true as const } : {}),
    };
    const skipped = await patchPipeline(f.id, { action: "skip-stage" }, f.h.ports, actor);
    expect(skipped.error).toBeUndefined();
    expect(f.attempt()).toMatchObject({ state: "skipped", output: `Skipped by ${role}.` });
    expect(f.current().remoteAction?.actor).toEqual(actor);
  } finally { f.cleanup(); }
});

test("an aborted commit after close leaves no marker from its prepared transaction", async () => {
  const f = await lane();
  const configuredHooks = await f.git(f.worktree, "config", "--path", "--get", "core.hooksPath");
  const hooks = path.isAbsolute(configuredHooks) ? configuredHooks : path.resolve(f.worktree, configuredHooks);
  const prepared = path.join(f.root, "transaction-prepared");
  const release = path.join(f.root, "release-transaction");
  let committing: ReturnType<typeof f.agentGit> | undefined;
  const transactionHook = path.join(hooks, "reference-transaction");
  const installedHook = fs.readFileSync(transactionHook, "utf8");
  const gate = `if [ "$1" = prepared ] && [ -n "\${LLV_FIXTURE_PREPARED:-}" ] && [ -n "\${LLV_FIXTURE_RELEASE:-}" ]; then
  cat >/dev/null
  : > "$LLV_FIXTURE_PREPARED"
  while [ ! -e "$LLV_FIXTURE_RELEASE" ]; do sleep 0.01; done
fi`;
  const ownerCheck = 'stage_owner_check "$@"';
  expect(installedHook).toContain(ownerCheck);
  fs.writeFileSync(transactionHook, installedHook.replace(ownerCheck, `${gate}\n${ownerCheck}`), { mode: 0o700 });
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
    if (committing) await Promise.resolve(committing).catch(() => undefined);
    f.cleanup();
  }
});
