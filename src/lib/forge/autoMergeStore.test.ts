import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Pipeline } from "@/lib/pipelines/types";
import type { ExecPort } from "@/lib/workflows/provision";
import { fixtureNoreply, seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { batchLandingFixture } from "./batchLanding.fixture";

/* The merge runner against the real pipeline store and settings file
   (#2187 §4.1, §4.4, §4.6): a record it writes survives the store's
   validation, a stopped merge raises lane-merge, and retry-merge requeues it.
   The stores resolve their state directory at import, so a sandbox is pinned
   before any of them loads. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-auto-merge-store-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;
seedForgeCommitAccount(sandbox);

const { MERGE_POLL_MS, MERGE_SETTLE_MS, MERGE_WAIT_LIMIT_MS, MERGE_REASONS, mergeAdmission, mergeEligible, productionAutoMergePorts, resetAutoMergeForTests, sweepAutoMerge, sweepTaskFinishes } = await import("./autoMerge");
const { refreshRequest, refreshReservation } = await import("./autoRefresh");
const { defaultPipelinePorts, normalizeStages } = await import("@/lib/pipelines/engine");
const { patchPipeline } = await import("@/lib/pipelines/operatorPatch.fixture");
const { pipelineRoleLookup } = await import("@/lib/pipelines/roles");
const { takeoverPipelineDelivery, assignPipelineDelivery, buildPipeline, archiveSettledPipelines, loadArchivedPipelinesForOwnership, loadPipelines, loadPipelinesForList, pipelineArtifactsDir, pipelineIdentity, savePipelines } = await import("@/lib/pipelines/store");
const { mergeOnReviewSetting, resetProjectSettingsForTests, setMergeOnReview } = await import("@/lib/projects/settings");
const { laneNeed } = await import("@/components/attention/needReason");
const { pipelineAnswers } = await import("@/components/pipelines/pipelineBlockModel");
const { refreshLifecycleJournal } = await import("@/lib/lifecycle/projector");
const { queryLifecycleEvents } = await import("@/lib/lifecycle/journal");
const { createTask } = await import("@/lib/tasks/commands");
const { loadTasks, mutateTasks } = await import("@/lib/tasks/store");
const { stampAttentionRoutes } = await import("@/lib/attention/routing");
const { seatAgendaAsks } = await import("@/lib/attention/seatAgenda");
const { FlowPipelineController } = await import("@/lib/pipelines/controller");
const { controllerPipelineKeys, withControllerPipelineScope } = await import("@/lib/pipelines/controllerScope");
const { registerPipelineTick, requestPipelineTick } = await import("@/lib/pipelines/controllerSignal");

/** Known successful state diagnostics do not change a child's result. */
function expectMergeChildSuccess(code: number, error: string): void {
  if (error) console.error(error.trimEnd());
  expect(code, error).toBe(0);
  for (const line of error.split("\n").filter(Boolean)) {
    const waitPrefix = "[blocking-wait] ";
    const holdPrefix = "[state transaction-hold] ";
    if (line.startsWith(waitPrefix)) {
      expect(JSON.parse(line.slice(waitPrefix.length))).toMatchObject({
        site: "state-write-lock", stateWait: { outcome: "success" },
      });
    } else {
      expect(line.startsWith(holdPrefix), error).toBe(true);
      const hold = JSON.parse(line.slice(holdPrefix.length));
      expect(hold.collection).toBe("pipelines");
      expect(hold.heldMs).toBeNumber();
      expect(hold.heldMs).toBeGreaterThanOrEqual(0);
    }
  }
}

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const PROJECT = "repo-merge-fixture";
const REPO = "acme/widgets";
const HEAD = "a".repeat(40);
const T0 = Date.parse("2026-09-25T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const BUILDER = { engine: "claude", model: null, effort: null, roleId: null, access: "read-write", promptScaffold: null };
const REVIEWER = { ...BUILDER, access: "read-only" };

function markedTask(lane: Pipeline): string {
  const task = mutateTasks((tasks) => {
    const created = createTask(tasks, { project: PROJECT, text: "Finish the lane output", placement: "unplaced" });
    if (!created.ok) throw new Error(created.error);
    return { tasks: created.tasks, result: created.task };
  });
  lane.taskIds = [task.id];
  lane.finishesTaskIds = [task.id];
  return task.id;
}

function missingPrLane(id: string): Pipeline {
  const lane = completedLane(id);
  lane.baseRef = "b".repeat(40);
  lane.delivery = {
    target: { repository: PROJECT, remote: `https://github.com/${REPO}.git`, branch: `refs/heads/${lane.branch}` },
    disposition: "owner", publish: "disabled", ownerId: lane.id, epoch: 1, active: false, journal: [],
  };
  return lane;
}

function workerAsks(lane: Pipeline, lanes = [lane]) {
  stampAttentionRoutes([], lanes, T0 / 1000, {
    seatFor: () => "conversation_seat", canonicalProject: (project) => project,
    isSeatConversation: (id) => id === "conversation_seat", escalation: () => null, formWaiting: () => false,
  });
  return seatAgendaAsks({ files: [], pipelines: lanes }, T0 / 1000, PROJECT);
}

function attempt(n: number, state: string, role: typeof BUILDER) {
  return {
    n, state, effectiveRole: role, launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: iso(T0 - 60_000), completedAt: iso(T0 - 30_000), input: null, activatedBy: null, output: null, verdict: null, error: null,
  };
}

function completedLane(id: string): Pipeline {
  return {
    id,
    task: "ship the merge runner",
    taskIds: [],
    project: PROJECT,
    repoDir: "/repo",
    ...pipelineIdentity(id, "ship the merge runner", "/repo"),
    baseBranch: "main",
    baseRef: "main",
    lastPassedCommit: HEAD,
    stages: [
      { id: "build", kind: "run", prompt: "build", next: "review", onFail: null, effectiveRole: BUILDER },
      { id: "review", kind: "run", prompt: "review", next: null, onFail: { to: "build", maxRounds: 2 }, effectiveRole: REVIEWER, access: "read-only" },
    ],
    runs: [{ stageId: "build", attempts: [attempt(1, "passed", BUILDER)] }, { stageId: "review", attempts: [attempt(1, "passed", REVIEWER)] }],
    cursor: null,
    state: "completed",
    pausedState: null,
    stateDetail: null,
    srcPath: null,
    srcConversationId: null,
    createdAt: iso(T0 - 3_600_000),
    closedAt: iso(T0 - 1_000),
  } as unknown as Pipeline;
}

test.each(["released", "replaced", "advanced", "rescheduled", "lost-reply"] as const)("a deferred review-pass refresh handles %s", async scenario => {
  resetAutoMergeForTests();
  const { ensureStagePullRequest } = await import("@/lib/pipelines/stagePullRequest");
  const lane = missingPrLane("deferred-review-pass");
  lane.repoDir = path.join(sandbox, "repo");
  Object.assign(lane, pipelineIdentity(lane.id, lane.task, lane.repoDir));
  const target = { ...lane.delivery!.target, pr: 7 };
  const epoch = 2;
  lane.delivery = { ...lane.delivery!, target, epoch, active: true, publish: "enabled",
    operation: { id: "review-publication", epoch, sha: HEAD, passedStage: true, state: "settled",
      result: { ok: true, sha: HEAD, remote: "published" } } };
  lane.publishedCommit = HEAD;
  lane.state = "running";
  lane.closedAt = null;
  lane.cursor = { stageId: "review", state: "committing", input: null, activatedBy: null };
  const review = lane.runs[1]!.attempts[0]!;
  review.reviewHeadSha = HEAD;
  review.verdict = { status: "pass", confidence: 1 };
  const prefix = "Operator notes.\r\n<!-- delegatus:latest-pipeline-result -->";
  const suffix = "<!-- /delegatus:latest-pipeline-result -->\n\n\nProducer notes.\n";
  const resultBody = (head: string, outcome: string) => `${prefix}\n## Latest pipeline result\n\nHead: \`${head}\`\n\n**${outcome}**\n${suffix}`;
  const original = resultBody(lane.baseRef, "Last fix re-checked with 1 findings left (P1: 1).");
  const refreshed = resultBody(HEAD, "Review passed with no findings on this head.");
  let body = original;
  let available = scenario === "lost-reply";
  let takeoverStarted = false;
  const calls: string[] = [];
  const exec: ExecPort = async (command, args) => {
    if (command === "git" && args[0] === "ls-remote")
      return { code: 0, stdout: `${HEAD}\t${target.branch}\n`, stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "view") {
      if (!available) return { code: 1, stdout: "", stderr: "forge unavailable" };
      calls.push("view");
      if (scenario === "rescheduled") {
        const current = loadPipelines();
        current.find(row => row.id === lane.id)!.delivery!.pendingPullRequestRefresh!.nextAttemptAt = iso(T0 + 300_000);
        savePipelines(current);
      }
      if (scenario === "replaced" && !takeoverStarted) {
        takeoverStarted = true;
        const takeover = await takeoverPipelineDelivery("new-review-owner", lane.id, epoch, "continue delivery", null);
        expect(takeover.error).toBeUndefined();
      }
      return { code: 0, stdout: JSON.stringify({ number: target.pr, headRefName: lane.branch, baseRefName: lane.baseBranch,
        state: "OPEN", isCrossRepository: false, headRefOid: HEAD, title: lane.task, body }), stderr: "" };
    }
    if (command === "gh" && args[0] === "api" && args[2] === "PATCH") {
      calls.push("patch");
      const field = args.find(arg => arg.startsWith("body=@"))!;
      body = fs.readFileSync(field.slice("body=@".length), "utf8");
      if (scenario === "lost-reply") {
        available = false;
        return { code: null, stdout: "", stderr: "response lost" };
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error("unexpected PR refresh command");
  };
  try {
    fs.mkdirSync(pipelineArtifactsDir(lane.id), { recursive: true, mode: 0o700 });
    expect(await ensureStagePullRequest(lane, review, exec)).toEqual({ ok: true });
    expect(body).toBe(scenario === "lost-reply" ? refreshed : original);
    lane.state = "completed";
    lane.cursor = null;
    lane.closedAt = iso(T0);
    savePipelines([lane]);
    const released = loadPipelines().find(row => row.id === lane.id)!;
    expect(released.delivery).toMatchObject({ active: false, publish: "disabled", pendingPullRequestRefresh: {
      epoch, sha: HEAD, number: target.pr, kind: "review-pass",
    } });
    if (scenario === "replaced") {
      const comparison = buildPipeline({ id: "new-review-owner", task: released.task, project: released.project,
        repoDir: released.repoDir, stages: released.stages, srcPath: null, srcConversationId: null, now: iso(T0) });
      assignPipelineDelivery(comparison, target, true);
      savePipelines([released, comparison]);
    } else if (scenario === "advanced") {
      released.lastPassedCommit = "c".repeat(40);
      savePipelines([released]);
    }
    available = true;
    let now = T0;
    const ports = productionAutoMergePorts({ now: () => now, loadPipelines, exec, cachedState: () => null,
      pullRequestOf: () => ({ repository: REPO, number: target.pr }),
      setting: () => ({ enabled: false, changedAt: null, changedBy: null }), log: () => undefined,
      run: async () => { throw new Error("unexpected merge read"); } });
    await sweepAutoMerge(ports);
    const rows = loadPipelines();
    const pending = rows.find(row => row.id === lane.id)!.delivery!.pendingPullRequestRefresh;
    now += 60_000;
    await sweepAutoMerge(ports);
    if (scenario === "rescheduled") {
      expect(pending).toEqual({ ...released.delivery!.pendingPullRequestRefresh!, nextAttemptAt: iso(T0 + 300_000) });
    } else {
      expect(pending).toBeUndefined();
    }
    if (scenario === "replaced") {
      expect(rows.find(row => row.id === "new-review-owner")!.delivery).toMatchObject({ active: true, epoch: epoch + 1 });
    }
    if (scenario === "replaced" || scenario === "advanced" || scenario === "rescheduled") {
      expect(calls).toEqual(scenario === "advanced" ? [] : ["view"]);
      expect(body).toBe(original);
    } else {
      expect(calls).toEqual(["view", "patch", "view"]);
      expect(body).toBe(refreshed);
    }
  } finally { savePipelines([]); }
});

function gitOnlyFixture(id: string) {
  const directory = fs.mkdtempSync(path.join(sandbox, "git-only-"));
  const bare = path.join(directory, "remote.git"), repo = path.join(directory, "repo"), work = `${repo}-pipeline-${id}`;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_COUNT: "0", GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture.invalid", GIT_COMMITTER_EMAIL: "fixture.invalid",
      GIT_AUTHOR_DATE: "2026-11-14T10:00:00Z", GIT_COMMITTER_DATE: "2026-11-14T10:00:00Z" },
  }).trim();
  fs.mkdirSync(work);
  git(directory, "init", "--bare", "--initial-branch=main", bare);
  git(work, "init", "--initial-branch=main");
  git(work, "config", "user.name", "Fixture"); git(work, "config", "user.email", "fixture.invalid");
  fs.writeFileSync(path.join(work, "base.txt"), "base\n");
  git(work, "add", "base.txt"); git(work, "commit", "-m", "base");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "remote", "add", "origin", bare); git(work, "push", "origin", "main");
  git(work, "checkout", "-b", "delivery");
  fs.writeFileSync(path.join(work, "change.txt"), "reviewed change\n");
  git(work, "add", "change.txt"); git(work, "commit", "-m", "reviewed change");
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "origin", "HEAD:refs/heads/delivery");
  const lane = completedLane(id);
  lane.repoDir = repo; lane.worktreeDir = work;
  lane.baseBranch = "main"; lane.baseRef = base; lane.lastPassedCommit = head; lane.publishedCommit = head;
  lane.runs[1]!.attempts[0]!.reviewHeadSha = head;
  lane.delivery = { target: { repository: REPO, remote: bare, branch: "refs/heads/delivery" },
    disposition: "owner", publish: "disabled", ownerId: id, epoch: 1, active: false, journal: [],
    operation: { id: "git-only-publication", epoch: 1, sha: head, passedStage: true, state: "settled",
      result: { ok: true, sha: head, remote: "published" } } };
  lane.taskIds = [];
  lane.closedAt = iso(T0);
  return { directory, bare, work, base, head, git, lane };
}

function gitOnlyHostedEvidence(head: string, conclusion: "success" | "failure" | "pending" = "success") {
  return async (args: string[]) => {
    const endpoint = args[1] ?? "";
    if (endpoint.endsWith("/branches/main") && args.at(-1)?.includes("required_status_checks")) return '["ci"]';
    if (endpoint.endsWith("/branches/main/protection")) return '[{"context":"ci","app_id":null}]';
    if (endpoint.endsWith("/rules/branches/main")) return "[]";
    if (endpoint.includes(`/commits/${head}/check-runs`)) {
      const status = conclusion === "pending" ? "in_progress" : "completed";
      const result = conclusion === "success" ? "success" : conclusion === "failure" ? "failure" : null;
      return JSON.stringify({ total_count: 1, check_runs: [{ name: "ci", head_sha: head, status, conclusion: result }] });
    }
    if (endpoint.includes(`/commits/${head}/statuses`)) return JSON.stringify([]);
    throw new Error(`unexpected hosted evidence read: ${endpoint}`);
  };
}

test.each(["OPEN", "MERGED", "CLOSED", "read-error"])("a real closed merge record reconciles %s after a fresh process reads it", async terminal => {
  resetAutoMergeForTests();
  savePipelines([completedLane("retained-owner")]);
  let clock = T0;
  const view = { state: "OPEN", isDraft: false, headRefOid: HEAD, baseRefName: "main",
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] };
  const ports = productionAutoMergePorts({
    now: () => clock, loadPipelines, cachedState: () => null, pullRequestOf: () => ({ repository: REPO, number: 7 }),
    setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }), log: () => undefined,
    run: async args => {
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify(view);
      if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
      if (args[1]?.includes("/reviews")) return "";
      if (args[1]?.includes("/branches/")) return "[]";
      throw new Error("unexpected forge read");
    },
    write: async () => "",
  });
  await sweepAutoMerge(ports);
  clock += MERGE_SETTLE_MS;
  await sweepAutoMerge(ports);
  expect(loadPipelines()[0]!.merge?.state).toBe("merging");
  const closed = await patchPipeline("retained-owner", { action: "close" }, { now: () => iso(clock) } as never);
  expect(closed.error).toBeUndefined();
  expect(loadPipelines()[0]!).toMatchObject({ state: "closed", merge: { state: "merging" } });
  const script = `
    const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge.ts");
    const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
    let reads = 0, writes = 0;
    const ports = productionAutoMergePorts({ now: () => ${clock + MERGE_POLL_MS}, loadPipelines,
      cachedState: () => null, log: () => undefined,
      run: async args => {
        if (args[0] === "api" && args[1]?.includes("/comments")) return "";
        if (args[0] !== "pr" || args[1] !== "view") throw new Error("unexpected forge read");
        reads += 1;
        if (${JSON.stringify(terminal)} === "read-error") throw new Error("landing read unavailable");
        return JSON.stringify({ ...${JSON.stringify(view)}, state: ${JSON.stringify(terminal)}, mergeStateStatus: "UNKNOWN" });
      },
      write: async () => { writes += 1; throw new Error("landing reconciliation must not dispatch"); },
    });
    await sweepAutoMerge(ports);
    await sweepAutoMerge(ports);
    console.log(JSON.stringify({ reads, writes, state: loadPipelines()[0].state, merge: loadPipelines()[0].merge }));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, error).toBe(0);
  const result = JSON.parse(output);
  expect(result).toMatchObject({ reads: 1, writes: 0, state: "closed", merge: {
    state: terminal === "MERGED" ? "merged" : terminal === "CLOSED" ? "blocked" : "merging",
    readAt: iso(clock + MERGE_POLL_MS),
  } });
  expect(loadPipelines()[0]!.merge).toEqual(result.merge);
});

test("merge mutations yield after releasing the selected lane and recover after a refused change", async () => {
  const first = completedLane("bounded-merge-first"), second = completedLane("bounded-merge-second");
  savePipelines([first, second]);
  const ports = productionAutoMergePorts({ loadPipelines: loadPipelinesForList });
  let timerRan = false;
  expect(await ports.mutate(first.id, live => {
    expect(controllerPipelineKeys()).toEqual([first.id]);
    live.stateDetail = "first bounded mutation";
    setImmediate(() => { timerRan = true; });
    return true;
  })).toBe(true);
  expect(timerRan).toBe(true);
  await expect(ports.mutate(second.id, live => {
    live.stateDetail = "must roll back";
    throw Error("refused mutation");
  })).rejects.toThrow("refused mutation");
  expect(loadPipelinesForList().find(row => row.id === second.id)?.stateDetail).toBeNull();
  expect(await ports.mutate(second.id, live => { live.stateDetail = "recovered mutation"; return true; })).toBe(true);
  expect(loadPipelinesForList().find(row => row.id === first.id)?.stateDetail).toBe("first bounded mutation");
});

describe("global merge admission", () => {
  const settingsFile = path.join(sandbox, "project-settings.json");
  let previousSettings: Buffer | null;
  beforeEach(() => { previousSettings = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : null; });
  afterEach(() => {
    if (previousSettings === null) fs.rmSync(settingsFile, { force: true });
    else fs.writeFileSync(settingsFile, previousSettings);
    resetProjectSettingsForTests();
  });

  test("a PR-free implementation fast-forwards and proves the exact reviewed head with Git only", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-landing");
    try {
      const taskId = markedTask(fixture.lane);
      savePipelines([fixture.lane]);
      const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, pullRequestOf: () => null,
        cachedState: () => null, setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: gitOnlyHostedEvidence(fixture.head) });
      await sweepAutoMerge(ports);
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "merged", gitOnly: true, prNumber: null, reviewedHead: fixture.head });
      await sweepTaskFinishes(ports);
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "merged", by: "auto-merge", gitOnly: true,
        reviewedHead: fixture.head, mergedHead: fixture.head });
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.head);
      expect(loadTasks().find(task => task.id === taskId)?.status).toBe("done");
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test("Git-only landing accepts the exact published head from a passed terminal budget fix", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-terminal-budget-fix");
    try {
      const reviewStage = fixture.lane.stages.find(stage => stage.id === "review")!;
      reviewStage.onFail = { to: "build", maxRounds: 1, onExhausted: "advance" };
      const review = fixture.lane.runs.find(run => run.stageId === "review")!.attempts[0]!;
      const earlierStage = { ...reviewStage, id: "earlier-review", next: "review", onFail: null };
      fixture.lane.stages.unshift(earlierStage);
      fixture.lane.runs.unshift({ stageId: earlierStage.id, attempts: [{
        ...structuredClone(review), state: "passed", reviewHeadSha: fixture.base,
        budgetSpent: undefined, activatedBy: undefined,
      }] } as unknown as Pipeline["runs"][number]);
      Object.assign(review, { state: "failed", budgetSpent: true, activatedBy: { stageId: "build", attempt: 1, edge: "pass" },
        verdict: { status: "fail", findings: ["P2 — Retained finding"] } });
      const fix = fixture.lane.runs.find(run => run.stageId === "build")!.attempts[0]!;
      fix.activatedBy = { stageId: "review", attempt: review.n, edge: "fail", budgetSpent: true };
      savePipelines([fixture.lane]);
      const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, pullRequestOf: () => null,
        cachedState: () => null, setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: gitOnlyHostedEvidence(fixture.head) });
      await sweepAutoMerge(ports);
      await sweepTaskFinishes(ports);
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "merged", gitOnly: true, prNumber: null, reviewedHead: fixture.head, mergedHead: fixture.head });
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.head);
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test.each(["failure", "pending", "unknown"] as const)("Git-only terminal fix holds its base when hosted checks are %s", async evidence => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture(`git-only-terminal-${evidence}`);
    try {
      const reviewStage = fixture.lane.stages.find(stage => stage.id === "review")!;
      reviewStage.onFail = { to: "build", maxRounds: 1, onExhausted: "advance" };
      const review = fixture.lane.runs.find(run => run.stageId === "review")!.attempts[0]!;
      Object.assign(review, { state: "failed", budgetSpent: true, activatedBy: { stageId: "build", attempt: 1, edge: "pass" },
        verdict: { status: "fail", findings: ["P2 — Retained finding"] } });
      const fix = fixture.lane.runs.find(run => run.stageId === "build")!.attempts[0]!;
      fix.activatedBy = { stageId: "review", attempt: review.n, edge: "fail", budgetSpent: true };
      savePipelines([fixture.lane]);
      const read = evidence === "unknown" ? async () => { throw new Error("hosted evidence unavailable"); }
        : gitOnlyHostedEvidence(fixture.head, evidence);
      const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, pullRequestOf: () => null,
        cachedState: () => null, setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }), run: read });
      await sweepAutoMerge(ports);
      await sweepTaskFinishes(ports);
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
      expect(loadPipelines()[0]!.merge?.state).toBe("blocked");
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test("Git-only landing refuses a passed review that names another commit", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-review-head-mismatch");
    try {
      const taskId = markedTask(fixture.lane);
      fixture.lane.runs[1]!.attempts[0]!.reviewHeadSha = fixture.base;
      fixture.lane.delivery!.target.prRepository = REPO;
      savePipelines([fixture.lane]);
      const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, pullRequestOf: () => null,
        cachedState: () => null, setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async () => { throw new Error("unexpected forge read before review-head refusal"); } });
      await sweepAutoMerge(ports);
      await sweepAutoMerge(ports);
      await sweepTaskFinishes(ports);
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
      expect(loadTasks().find(task => task.id === taskId)?.status).not.toBe("done");
      expect(loadPipelines()[0]!.merge?.gitOnly).not.toBe(true);
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test.each(["reviewHeadSha", "outputBaseHead", "provenance"] as const)(
    "F1: linked forge merge binds %s with exact and exception controls", async field => {
      for (const control of ["mismatch", "exact", "integration", "acceptance"] as const) {
        resetAutoMergeForTests();
        setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
        const fixture = gitOnlyFixture("linked-review-capture");
        try {
          const taskId = markedTask(fixture.lane);
          const attempt = fixture.lane.runs[1]!.attempts[0]!;
          delete attempt.reviewHeadSha;
          const captured = control === "exact" ? fixture.head : fixture.base;
          if (field === "provenance") attempt.report = { seq: 1, at: iso(T0), actor: { kind: "operator" },
            verdict: { status: "pass" }, summary: "Review passed.", calls: 1,
            provenance: { head: captured, branch: "delivery", uncommitted: [], pullRequest: null, outputs: [] } };
          else attempt[field] = captured;
          if (control === "integration") attempt.publicationIntegration = {
            passedSha: captured, acceptedSha: fixture.head, mainSha: fixture.base,
          } as typeof attempt.publicationIntegration;
          if (control === "acceptance") fixture.lane.reviewAcceptances = [{ stageId: "review", attempt: 1,
            currentHead: fixture.head, clientRequestId: "accept-fixture", expectedRevision: "0".repeat(64),
            fixStageId: "build", fixAttempt: 1, reviewedHead: captured, actor: { kind: "operator" }, at: iso(T0) }] as Pipeline["reviewAcceptances"];
          fixture.lane.delivery!.target.pr = 17;
          fixture.lane.delivery!.target.prRepository = REPO;
          savePipelines([fixture.lane]);
          let forgeWrites = 0, clock = T0;
          const ports = productionAutoMergePorts({ now: () => clock, loadPipelines,
            pullRequestOf: () => ({ repository: REPO, number: 17 }), cachedState: () => null,
            setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
            run: async args => {
              if (args[0] === "pr") return JSON.stringify({ state: forgeWrites ? "MERGED" : "OPEN", isDraft: false,
                headRefOid: fixture.head, baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
                mergeCommit: forgeWrites ? { oid: fixture.head } : null, mergedAt: forgeWrites ? iso(T0) : null,
                statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] });
              if (args[1]?.includes("/reviews")) return "";
              if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
              return "[]";
            },
            write: async (_args, _repository, beforeDispatch) => { beforeDispatch?.(); forgeWrites++; return ""; } });
          for (let poll = 0; poll < 4; poll++) {
            await sweepAutoMerge(ports);
            await sweepTaskFinishes(ports);
            clock += MERGE_SETTLE_MS;
          }
          expect(forgeWrites, control).toBe(control === "mismatch" ? 0 : 1);
          expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
          expect(loadTasks().find(task => task.id === taskId)?.status === "done", control).toBe(control !== "mismatch");
        } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
      }
    });

  test.each([false, true])("F2: durable queued review mismatch=%s never bypasses reservation", async mismatch => {
    resetAutoMergeForTests();
    const fixture = gitOnlyFixture("durable-review-proof");
    try {
      const taskId = markedTask(fixture.lane);
      fixture.lane.delivery!.target.pr = 17;
      let clock = T0, writes = 0;
      const ports = productionAutoMergePorts({ now: () => clock, loadPipelines,
        pullRequestOf: () => ({ repository: REPO, number: 17 }), cachedState: () => null,
        setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async args => {
          if (args[0] === "pr") return JSON.stringify({ state: writes ? "MERGED" : "OPEN", isDraft: false,
            headRefOid: fixture.head, baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
            mergeCommit: writes ? { oid: fixture.head } : null, mergedAt: writes ? iso(T0) : null,
            statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] });
          if (args[1]?.includes("/reviews")) return "";
          if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
          return "[]";
        },
        write: async (_args, _repository, beforeDispatch) => { beforeDispatch?.(); writes++; return ""; } });
      const admission = mergeAdmission(fixture.lane, clock, ports);
      if (!("merge" in admission)) throw new Error(admission.reason);
      fixture.lane.merge = admission.merge;
      if (mismatch) fixture.lane.runs[1]!.attempts[0]!.reviewHeadSha = fixture.base;
      savePipelines([fixture.lane]);
      expect(loadPipelines()[0]!.merge?.state).toBe("queued");
      resetAutoMergeForTests();
      for (let poll = 0; poll < 4; poll++) {
        await sweepAutoMerge(ports);
        await sweepTaskFinishes(ports);
        clock += MERGE_SETTLE_MS;
      }
      expect(writes).toBe(mismatch ? 0 : 1);
      expect(loadTasks().find(task => task.id === taskId)?.status === "done").toBe(!mismatch);
      if (mismatch) expect(loadPipelines()[0]!.merge?.reason).toContain("review evidence does not bind the published commit");
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test.each(["admission", "checks"] as const)("ambiguous links at %s prevent a Git-only push", async phase => {
    resetAutoMergeForTests();
    const fixture = gitOnlyFixture("linked-while-checking");
    try {
      const links: Pipeline["workLinks"] = [11, 12].map(number => ({
        repository: REPO, number, kind: "pr", addedAt: iso(T0), addedBy: "operator",
      }));
      if (phase === "admission") fixture.lane.workLinks = links;
      savePipelines([fixture.lane]);
      const evidence = gitOnlyHostedEvidence(fixture.head);
      const ports = productionAutoMergePorts({ loadPipelines, now: () => T0, cachedState: () => null,
        setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async args => {
          const result = await evidence(args);
          if (phase === "checks" && args[1]?.endsWith("/statuses")) {
            savePipelines([{ ...loadPipelines()[0]!, workLinks: links }]);
          }
          return result;
        } });
      await sweepAutoMerge(ports);
      const current = loadPipelines()[0]!;
      expect(current.workLinks).toHaveLength(2);
      expect(current.merge?.state).not.toBe("merged");
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test("a linked draft refuses Git fallback after a failed read and a restart with legacy state", async () => {
    resetAutoMergeForTests();
    const snapshot = process.env.LINKED_DRAFT_FIXTURE;
    const fixture = snapshot ? null : gitOnlyFixture("linked-draft");
    try {
      const row: Pipeline = fixture?.lane ?? JSON.parse(fs.readFileSync(snapshot!, "utf8"));
      row.delivery!.target.pr = 17;
      savePipelines([row]);
      let clock = T0 + (snapshot ? MERGE_POLL_MS : 0), views = 0, writes = 0;
      const evidence = gitOnlyHostedEvidence(row.lastPassedCommit);
      const ports = productionAutoMergePorts({ loadPipelines, now: () => clock,
        pullRequestOf: () => ({ repository: REPO, number: 17 }), cachedState: () => null,
        setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        write: async () => { writes++; throw new Error("refused"); },
        run: async args => {
          if (args[1]?.includes("/reviews")) return "";
          if (args[0] !== "pr" || args[1] !== "view") return evidence(args);
          views++;
          if (!snapshot) throw Object.assign(new Error("forge unavailable"), { code: "ECONNREFUSED" });
          return JSON.stringify({ state: "OPEN", isDraft: true, headRefOid: row.lastPassedCommit,
            baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
            statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] });
        } });
      await sweepAutoMerge(ports);
      if (!fixture) {
        clock += MERGE_POLL_MS;
        await sweepAutoMerge(ports);
        expect(views).toBe(1);
        expect(writes).toBe(0);
        expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", reason: MERGE_REASONS.draft });
        expect(loadPipelines()[0]!.merge?.gitOnly).toBeUndefined();
        return;
      }
      const saved = loadPipelines()[0]!;
      expect(saved.merge).toMatchObject({ state: "queued", readFailures: 1, prNumber: 17 });
      expect(saved.merge?.gitOnly).toBeUndefined();
      const file = path.join(fixture.directory, "legacy.json");
      fs.writeFileSync(file, JSON.stringify({ ...saved, merge: { ...saved.merge, gitOnly: true } }));
      const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t", "a linked draft refuses Git fallback"], {
        env: { ...process.env, LINKED_DRAFT_FIXTURE: file }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, out + err).toBe(0);
      expect(err).toContain("1 pass");
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
    } finally { if (fixture) fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test("a linked PR cannot land without exact-head hosted check evidence", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-linked-offline");
    try {
      const taskId = markedTask(fixture.lane);
      fixture.lane.delivery!.target.pr = 17;
      savePipelines([fixture.lane]);
      let clock = T0;
      let forgeReads = 0;
      const ports = productionAutoMergePorts({ now: () => clock, loadPipelines,
        pullRequestOf: () => ({ repository: REPO, number: 17 }), cachedState: () => null,
        setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async () => { forgeReads++; throw Object.assign(new Error("forge unavailable"), { code: "ECONNREFUSED" }); } });
      for (let attempt = 0; attempt < 4 && loadPipelines()[0]!.merge?.state !== "blocked"; attempt++) {
        await sweepAutoMerge(ports);
        await sweepTaskFinishes(ports);
        clock += MERGE_POLL_MS;
      }
      expect(forgeReads).toBeGreaterThan(0);
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "queued", readFailures: 3, nextReadAt: iso(T0 + 7 * MERGE_POLL_MS) });
      expect(loadPipelines()[0]!.merge?.gitOnly).toBeUndefined();
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
      expect(loadTasks().find(task => task.id === taskId)?.status).not.toBe("done");
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test.each([
    ["DNS lookup", "error connecting to api.github.com: lookup api.github.com: no such host", "DNS lookup failed"],
    ["TLS hostname mismatch", "connection failed: tls: failed to verify certificate: x509: certificate is valid for example.invalid, not api.github.com", "certificate verification failed"],
    ["missing pull request", "gh: pull request not found\nwarning: connection closed", "not found"],
    ["unreachable network", "dial tcp: ENETUNREACH", "temporarily unavailable"],
  ])("%s keeps the linked PR's ref and task open", async (_case, stderr, reason) => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-linked-read-refused");
    const previousPath = process.env.PATH;
    try {
      const taskId = markedTask(fixture.lane);
      fixture.lane.delivery!.target.pr = 17;
      savePipelines([fixture.lane]);
      const bin = fs.mkdtempSync(path.join(fixture.directory, "gh-"));
      const calls = path.join(bin, "calls");
      fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2, 4).join(" ") + "\\n");
process.stderr.write(${JSON.stringify(stderr)});
process.exit(1);
`, { mode: 0o700 });
      process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
      const { githubRunner } = await import("../monitor/githubEvidence");
      let clock = T0;
      const ports = productionAutoMergePorts({ now: () => clock, loadPipelines,
        pullRequestOf: () => ({ repository: REPO, number: 17 }), cachedState: () => null,
        setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: githubRunner(fixture.work, 30_000, { declared: () => false }) });
      for (let poll = 0; poll < 3; poll++) {
        await sweepAutoMerge(ports);
        await sweepTaskFinishes(ports);
        clock += MERGE_POLL_MS;
      }
      // Draft readiness reads the policy and the PR once, again when its 60 s
      // backoff ends, and then waits out the 120 s backoff after the second failure.
      const draftReads = [`api repos/${REPO}/branches/main`, "api graphql"];
      expect({
        ref: fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main"),
        task: loadTasks().find(task => task.id === taskId)?.status,
        calls: fs.readFileSync(calls, "utf8").trim().split("\n"),
      }).toEqual({ ref: fixture.base, task: "inbox",
        calls: [...draftReads, "pr view", ...draftReads, "pr view", "pr view"] });
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", reason: expect.stringContaining(reason) });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  test.each(["red", "pending", "head", "draft", "closed", "review", "protection"] as const)(
    "F3: a %s PR observation survives a later endpoint outage and an unavailable retry", async condition => {
      resetAutoMergeForTests();
      const fixture = gitOnlyFixture("partial-forge-outage");
      try {
        const taskId = markedTask(fixture.lane);
        fixture.lane.delivery!.target.pr = 17;
        savePipelines([fixture.lane]);
        let clock = T0, reads = 0, writes = 0;
        const unavailable = () => Object.assign(new Error("forge unavailable"), { code: "ECONNREFUSED" });
        const ports = productionAutoMergePorts({ now: () => clock, loadPipelines,
          pullRequestOf: () => ({ repository: REPO, number: 17 }), cachedState: () => null,
          setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
          run: async args => {
            if (args[0] === "pr" && args[1] === "view" && reads++ === 0) return JSON.stringify({
              state: condition === "closed" ? "CLOSED" : "OPEN", isDraft: condition === "draft",
              headRefOid: condition === "head" ? "d".repeat(40) : fixture.head, baseRefName: "main",
              mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
              statusCheckRollup: [{ __typename: "CheckRun", name: "ci",
                status: condition === "pending" ? "IN_PROGRESS" : "COMPLETED",
                conclusion: condition === "red" ? "FAILURE" : "SUCCESS" }] });
            if (args[1]?.includes("/reviews") && (condition === "review" || condition === "protection"))
              return condition === "review" ? JSON.stringify({ reviewer: "reviewer", isBot: false, state: "CHANGES_REQUESTED" }) : "";
            throw unavailable();
          },
          write: async () => { writes++; throw new Error("partial outage must refuse writes"); } });
        for (let poll = 0; poll < 6; poll++) {
          await sweepAutoMerge(ports);
          await sweepTaskFinishes(ports);
          clock += MERGE_SETTLE_MS;
          // Reload the durable stop without carrying in-memory admission state.
          resetAutoMergeForTests();
        }
        expect(reads).toBeGreaterThan(0);
        expect(writes).toBe(0);
        expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
        expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked" });
        expect(loadPipelines()[0]!.merge?.gitOnly).not.toBe(true);
        expect(loadPipelines()[0]!.merge?.reason).toBeTruthy();
        expect(loadTasks().find(task => task.id === taskId)?.status).not.toBe("done");
      } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
    });

  test.each(["exact", "mismatch", "integration", "acceptance"] as const)(
    "F4: offline landing requires hosted evidence after review check (%s)", async control => {
      resetAutoMergeForTests();
      const fixture = gitOnlyFixture("offline-latest-review");
      try {
        const taskId = markedTask(fixture.lane);
        const older = fixture.lane.runs[1]!.attempts[0]!;
        older.reviewHeadSha = fixture.base;
        older.completedAt = iso(T0 - 3_000);
        fixture.lane.stages[1]!.next = "final-review";
        fixture.lane.stages.splice(1, 0, { ...fixture.lane.stages[1]!, id: "final-review", next: null });
        const latest = { ...older, reviewHeadSha: control === "mismatch" || control === "integration" ? fixture.base : fixture.head,
          completedAt: iso(T0 - 1_000) };
        fixture.lane.runs.splice(1, 0, { stageId: "final-review", attempts: [latest] });
        if (control === "integration") latest.publicationIntegration = {
          passedSha: fixture.base, acceptedSha: fixture.head, mainSha: fixture.base,
        };
        if (control === "acceptance") {
          older.state = "skipped";
          fixture.lane.reviewAcceptances = [{ stageId: "review", attempt: 1, currentHead: fixture.head,
            clientRequestId: "accept-older-review", expectedRevision: "0".repeat(64), fixStageId: "build", fixAttempt: 1,
            reviewedHead: fixture.base, actor: { kind: "operator" }, at: iso(T0) }];
        }
        savePipelines([fixture.lane]);
        let clock = T0;
        const ports = productionAutoMergePorts({ now: () => clock, loadPipelines, pullRequestOf: () => null,
          cachedState: () => null, setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
          run: async () => { throw new Error("offline landing must use Git only"); },
          write: async () => { throw new Error("offline landing must not write to the forge"); } });
        for (let poll = 0; poll < 4; poll++) {
          await sweepAutoMerge(ports);
          await sweepTaskFinishes(ports);
          clock += MERGE_SETTLE_MS;
        }
        expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
        expect(loadTasks().find(task => task.id === taskId)?.status).not.toBe("done");
        if (control !== "mismatch") expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", gitOnly: true,
          reviewedHead: fixture.head });
      } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
    });

  test("an offline fork PR leaves both bases unchanged without hosted check evidence", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-fork-upstream");
    const upstream = path.join(fixture.directory, "upstream.git");
    try {
      fixture.git(fixture.directory, "init", "--bare", "--initial-branch=main", upstream);
      fixture.git(fixture.work, "remote", "add", "upstream", "https://github.com/upstream/widgets.git");
      fixture.git(fixture.work, "config", `url.${upstream}.insteadOf`, "https://github.com/upstream/widgets.git");
      fixture.git(fixture.work, "push", "upstream", `${fixture.base}:refs/heads/main`);
      fixture.lane.delivery!.target.repository = "contributor/widgets";
      fixture.lane.delivery!.target.remote = fixture.bare;
      fixture.lane.delivery!.target.pr = 17;
      fixture.lane.delivery!.target.prRepository = "upstream/widgets";
      const taskId = markedTask(fixture.lane);
      savePipelines([fixture.lane]);
      let clock = T0;
      const ports = productionAutoMergePorts({ now: () => clock, loadPipelines,
        pullRequestOf: () => ({ repository: "upstream/widgets", number: 17 }), cachedState: () => null,
        setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async () => { throw Object.assign(new Error("forge unavailable"), { code: "ECONNREFUSED" }); } });
      for (let attempt = 0; attempt < 4 && loadPipelines()[0]!.merge?.state !== "blocked"; attempt++) {
        await sweepAutoMerge(ports);
        await sweepTaskFinishes(ports);
        clock += MERGE_POLL_MS;
      }
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "queued", readFailures: 3, nextReadAt: iso(T0 + 7 * MERGE_POLL_MS) });
      expect(loadPipelines()[0]!.merge?.gitOnly).toBeUndefined();
      expect(fixture.git(upstream, "--git-dir", upstream, "rev-parse", "refs/heads/main")).toBe(fixture.base);
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "queued", repository: "upstream/widgets", prNumber: 17,
        reviewedHead: fixture.head });
      expect(loadTasks().find(task => task.id === taskId)?.status).not.toBe("done");
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test.each(["red", "pending"] as const)("a readable linked PR with %s checks never falls back to Git landing", async condition => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture(`readable-${condition}-checks`);
    try {
      fixture.lane.delivery!.target.pr = 17;
      savePipelines([fixture.lane]);
      let reads = 0, writes = 0;
      const ports = productionAutoMergePorts({ now: () => T0, loadPipelines,
        pullRequestOf: () => ({ repository: REPO, number: 17 }), cachedState: () => null,
        setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async args => {
          reads++;
          if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: "OPEN", isDraft: false,
            headRefOid: fixture.head, baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
            statusCheckRollup: [{ __typename: "CheckRun", name: "privacy", status: condition === "red" ? "COMPLETED" : "IN_PROGRESS",
              conclusion: condition === "red" ? "FAILURE" : "" }] });
          if (args[1]?.includes("/reviews")) return "";
          if (args[1]?.includes("/rules/branches/")) return "[]";
          if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
          if (args[1]?.includes("/branches/") && args.at(-1) === ".commit.sha") return fixture.base;
          if (args[1]?.includes("/branches/")) return "[]";
          if (args[1]?.includes("/compare/")) return fixture.base;
          throw new Error(`unexpected forge read ${args.join(" ")}`);
        },
        write: async () => { writes++; throw new Error("red or pending checks must hold the merge"); } });
      await sweepAutoMerge(ports);
      await sweepTaskFinishes(ports);
      expect(reads).toBeGreaterThan(0);
      expect(writes).toBe(0);
      expect(loadPipelines()[0]!.merge?.gitOnly).not.toBe(true);
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test("a changed delivery owner cannot enter the PR-free landing consumer", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-replaced-owner");
    try {
      const taskId = markedTask(fixture.lane);
      fixture.lane.delivery!.ownerId = "replacement-owner";
      savePipelines([fixture.lane]);
      const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, pullRequestOf: () => null,
        cachedState: () => null, setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async () => { throw new Error("no forge read expected"); } });
      await sweepAutoMerge(ports);
      expect(loadPipelines()[0]!.merge).toBeUndefined();
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(fixture.base);
      await sweepTaskFinishes(ports);
      expect(loadTasks().find(task => task.id === taskId)?.status).not.toBe("done");
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  test("a divergent remote base refuses Git-only landing and keeps its task open", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const fixture = gitOnlyFixture("git-only-divergent-base");
    try {
      const taskId = markedTask(fixture.lane);
      fixture.git(fixture.work, "checkout", "main");
      fs.writeFileSync(path.join(fixture.work, "other.txt"), "independent base update\n");
      fixture.git(fixture.work, "add", "other.txt"); fixture.git(fixture.work, "commit", "-m", "independent base update");
      const changedBase = fixture.git(fixture.work, "rev-parse", "HEAD");
      fixture.git(fixture.work, "push", "origin", "main");
      fixture.git(fixture.work, "checkout", "delivery");
      savePipelines([fixture.lane]);
      const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, pullRequestOf: () => null,
        cachedState: () => null, setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
        run: async () => { throw new Error("no forge read expected"); } });
      await sweepAutoMerge(ports); await sweepAutoMerge(ports); await sweepTaskFinishes(ports);
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", gitOnly: true, prNumber: null,
        reason: "Git-only landing refused: the reviewed head cannot fast-forward the current base" });
      expect(fixture.git(fixture.bare, "--git-dir", fixture.bare, "rev-parse", "refs/heads/main")).toBe(changedBase);
      expect(loadTasks().find(task => task.id === taskId)?.status).not.toBe("done");
    } finally { fs.rmSync(fixture.directory, { recursive: true, force: true }); }
  });

  function spentReviewLane(id: string): Pipeline {
    const lane = completedLane(id);
    lane.stages[1]!.onFail = { to: "fix", maxRounds: 2 };
    lane.stages[1]!.next = "ship";
    lane.stages.push({ ...lane.stages[0]!, id: "ship", next: null });
    lane.runs.push({ stageId: "ship", attempts: [{ ...lane.runs[0]!.attempts[0]! }] });
    lane.stages.push({ ...lane.stages[0]!, id: "fix", next: null });
    Object.assign(lane.runs[1]!.attempts[0]!, { state: "failed", budgetSpent: true });
    lane.runs.push({ stageId: "fix", attempts: [{ ...lane.runs[0]!.attempts[0]!,
      activatedBy: { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true },
    }] });
    return lane;
  }

  for (const trigger of ["signal", "direct"] as const) test(`a ${trigger} from an in-flight lane runs the global controller outside its scope and admits all five completed peers`, async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lanes = [1, 2, 3, 4, 5].map(n => spentReviewLane(`eligible-${n}`));
    savePipelines(lanes);
    const ports = productionAutoMergePorts({
      now: () => T0, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }), cachedState: () => null,
      run: async () => { throw new Error("offline fixture"); }, log: () => undefined,
    });
    let sweep = Promise.resolve();
    const controller = new FlowPipelineController({
      now: () => 0, tickPipelines: async () => ({ changed: false }),
      sweepAutoMerge: () => { sweep = sweepAutoMerge(ports); },
    }, { maxPasses: 1 });
    let resolve!: () => void, reject!: (error: unknown) => void;
    const finished = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const tick = async () => { await controller.tick(); await sweep; };
    const unregister = registerPipelineTick(async () => { try { await tick(); resolve(); } catch (error) { reject(error); } });
    try {
      await withControllerPipelineScope(["signalling-lane"], async () => {
        if (trigger === "signal") { requestPipelineTick(); await finished; }
        else await tick();
        // Clearing the global job must leave its caller's authority intact.
        expect(controllerPipelineKeys()).toEqual(["signalling-lane"]);
        expect(loadPipelines().toSorted((a, b) => a.id.localeCompare(b.id)).map(lane => [lane.id, lane.merge?.reviewedHead]))
          .toEqual(lanes.map(lane => [lane.id, HEAD]));
      });
    } finally { for (let i = 0; i < 20; i++) await Promise.resolve(); unregister(); }
  });

  test("a missed admission is logged and the next sweep retries the persisted completed lane", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    savePipelines([spentReviewLane("missed-admission")]);
    const logs: string[] = [];
    const ports = productionAutoMergePorts({
      now: () => T0, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }), cachedState: () => null,
      run: async () => { throw new Error("offline fixture"); }, log: message => { logs.push(message); },
    });
    const mutate = ports.mutate;
    ports.mutate = async () => false;
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]!.merge).toBeUndefined();
    expect(logs.some(message => message.includes("missed-admission") && message.includes("not admitted"))).toBe(true);
    ports.mutate = mutate;
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]!.merge?.reviewedHead).toBe(HEAD);
    const childRoot = fs.mkdtempSync(path.join(sandbox, "fresh-reader-"));
    for (const directory of ["home", "config", "tmp"]) fs.mkdirSync(path.join(childRoot, directory));
    const reader = Bun.spawn([process.execPath, "-e", 'const { loadPipelines } = await import("./src/lib/pipelines/store.ts"); console.log(JSON.stringify(loadPipelines().map(lane => [lane.id, lane.merge?.reviewedHead])));'], {
      cwd: process.cwd(), env: { ...process.env, HOME: path.join(childRoot, "home"), XDG_CONFIG_HOME: path.join(childRoot, "config"),
        TMPDIR: path.join(childRoot, "tmp"), LLV_STATE_DIR: sandbox, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [output, error, code] = await Promise.all([new Response(reader.stdout).text(), new Response(reader.stderr).text(), reader.exited]);
    expectMergeChildSuccess(code, error);
    expect(JSON.parse(output)).toEqual([["missed-admission", HEAD]]);
  });

  test("a hold during a queued PR read survives reload and release starts a fresh check", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = completedLane("hold-queued");
    savePipelines([lane]);
    let clock = T0;
    const toggle = (mergeHold: boolean) => patchPipeline(lane.id, { action: "set-merge-hold", mergeHold },
      { ...defaultPipelinePorts(), now: () => iso(clock) }, { kind: "operator" });
    let holdDuringRead = false;
    const writes: string[] = [];
    const ports = productionAutoMergePorts({
      now: () => clock, loadPipelines: loadPipelinesForList, cachedState: () => null,
      pullRequestOf: () => ({ repository: REPO, number: 7 }), log: () => undefined,
      run: async args => {
        if (args[0] === "pr" && args[1] === "view") {
          if (holdDuringRead) {
            holdDuringRead = false;
            await toggle(true);
          }
          return JSON.stringify({ state: writes.length ? "MERGED" : "OPEN", isDraft: false, headRefOid: HEAD, baseRefName: "main",
            mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] });
        }
        if (args[1]?.includes("/reviews")) return "";
        if (args[1]?.includes("/branches/")) return "[]";
        if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
        throw new Error("unexpected forge read");
      },
      write: async args => { writes.push(args[1]!); return ""; },
    });
    await sweepAutoMerge(ports);
    const queued = loadPipelines()[0]!.merge!;
    expect(queued.state).toBe("waiting-checks");
    clock += MERGE_SETTLE_MS;
    holdDuringRead = true;
    await sweepAutoMerge(ports);
    const held = loadPipelines()[0]!;
    expect(held.mergeHeldBy).toBe("operator");
    expect(held.merge).toEqual({ ...queued, updatedAt: iso(clock) });
    expect((await patchPipeline(lane.id, { action: "retry-merge" })).status).toBe(409);
    clock += 4 * 24 * 60 * 60_000;
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]).toEqual(held);
    expect(writes).toEqual([]);
    expect(await archiveSettledPipelines(clock)).toBe(0);
    expect((await toggle(false)).error).toBeUndefined();
    expect(await archiveSettledPipelines(clock)).toBe(0);
    expect(loadPipelines()[0]!.mergeHeldBy).toBeUndefined();
    await sweepAutoMerge(ports);
    expect(writes).toEqual([]);
    clock += MERGE_SETTLE_MS;
    await sweepAutoMerge(ports);
    expect(writes).toEqual(["merge"]);
    expect(loadPipelines()[0]!.merge?.state).toBe("merged");
    expect((await toggle(true)).status).toBe(409);
  });

  test("only an authorized explicit retry admits a pre-setting completion and records the exception", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, false, "operator", iso(T0 - 100));
    const lane = missingPrLane("older-completion");
    lane.delivery!.target.pr = 7;
    lane.publishedCommit = HEAD;
    savePipelines([lane]);
    const ports = { now: () => iso(T0 + 1) } as never;
    const retry = { action: "retry-merge", admitBeforeSetting: true } as const;
    expect((await patchPipeline(lane.id, retry, ports)).error).toContain("setting is off");
    setMergeOnReview(PROJECT, true, "operator", iso(T0));
    expect(mergeAdmission(lane, T0)).toEqual({ reason: "lane did not complete after the merge setting was enabled" });
    const impostor = { kind: "agent", conversationId: "conversation_other", role: "orchestrator", designatedSeat: true } as const;
    expect((await patchPipeline(lane.id, retry, ports, impostor)).status).toBe(403);
    expect((await patchPipeline(lane.id, { ...retry, admitBeforeSetting: "true" } as never, ports)).status).toBe(400);
    expect((await patchPipeline(lane.id, retry, ports, { kind: "operator" }, undefined, "member")).status).toBe(403);
    expect(loadPipelines()[0]!.merge).toBeUndefined();
    expect((await patchPipeline(lane.id, retry, ports, { kind: "operator" })).error).toBeUndefined();
    expect(loadPipelines()[0]!.merge).toMatchObject({ state: "queued", policyChangedAt: iso(T0),
      explicitAdmission: { beforeSetting: true, actor: { kind: "operator" }, at: iso(T0 + 1) } });
  });

  test("a separate review binds a terminal pass to the build, project, delivery and published SHA", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, false, "operator", iso(T0 - 8_000_000));
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = missingPrLane("external-review");
    lane.delivery!.target.pr = 7;
    lane.publishedCommit = HEAD;
    lane.runs[1]!.attempts = [];
    lane.runs[0]!.attempts[0]!.conversationId = "conversation_build";
    savePipelines([lane]);
    expect(mergeAdmission(lane, T0)).toEqual({ reason: "lane has not met the review merge bar" });
    const file = path.join(sandbox, "review.jsonl");
    const answer = (head: string, verdict: string) => fs.writeFileSync(file, JSON.stringify({
      type: "assistant", timestamp: iso(T0 - 500), message: { role: "assistant", stop_reason: "end_turn",
        content: [{ type: "text", text: `Reviewed head: ${head}\nVerdict: ${verdict}` }] },
    }) + "\n");
    const req = { action: "retry-merge", reviewConversationId: "conversation_review" } as const;
    const source = { project: PROJECT, build: "conversation_build", path: file, engine: "claude" as const };
    const ports = { ...defaultPipelinePorts(), now: () => iso(T0), sourcePathAllowed: () => true, separateReview: () => source };
    answer(HEAD, "fail");
    expect((await patchPipeline(lane.id, req, ports)).status).toBe(409);
    answer("b".repeat(40), "pass");
    expect((await patchPipeline(lane.id, req, ports)).status).toBe(409);
    answer(HEAD, "pass");
    expect((await patchPipeline(lane.id, req, ports, null)).status).toBe(403);
    const changed = await patchPipeline(lane.id, req, { ...ports, durableTurnEvidence: async (...args) => {
      const current = await ports.durableTurnEvidence(...args);
      answer(HEAD, "needs_decision");
      return current;
    } });
    expect(changed.status).toBe(409);
    answer(HEAD, "pass");
    for (const mismatch of [{ project: "other" }, { build: "conversation_other" }]) {
      expect((await patchPipeline(lane.id, req, { ...ports, separateReview: () => ({ ...source, ...mismatch }) })).status).toBe(409);
    }
    expect(loadPipelines()[0]!.merge).toBeUndefined();
    expect((await patchPipeline(lane.id, req, ports)).error).toBeUndefined();
    const stored = loadPipelines()[0]!;
    expect(stored.merge?.explicitAdmission?.review).toEqual({ conversationId: req.reviewConversationId,
      buildConversationId: source.build, head: HEAD, at: iso(T0 - 500), epoch: 1 });
    expect(mergeEligible(stored)).toBe(true);
    stored.delivery!.epoch++;
    expect(mergeEligible(stored)).toBe(false);
  });

  test("retry-merge creates a missing record for a completed eligible lane and preserves it on a duplicate retry", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = spentReviewLane("retry-missing");
    lane.workLinks = [{ kind: "pr", repository: REPO, number: 7, addedAt: iso(T0), addedBy: "operator" }];
    savePipelines([lane]);
    const unregister = registerPipelineTick(async () => {});
    try {
      const result = await patchPipeline(lane.id, { action: "retry-merge" }, { now: () => iso(T0) } as never);
      expect(result.error).toBeUndefined();
      expect(loadPipelines()[0]!.merge).toMatchObject({ state: "queued", prNumber: 7, repository: REPO, chain: [HEAD], attempts: 0 });
      const recorded = loadPipelines()[0]!.merge;
      expect((await patchPipeline(lane.id, { action: "retry-merge" }, { now: () => iso(T0 + 1) } as never)).status).toBe(409);
      expect(loadPipelines()[0]!.merge).toEqual(recorded);
    } finally { for (let i = 0; i < 20; i++) await Promise.resolve(); unregister(); }
  });

  test("retry-merge with no record and no implementation PR persists the visible missing-PR block", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = spentReviewLane("retry-missing-pr");
    lane.delivery = missingPrLane(lane.id).delivery;
    savePipelines([lane]);
    const result = await patchPipeline(lane.id, { action: "retry-merge" }, { now: () => iso(T0) } as never);
    expect(result.error).toBeUndefined();
    expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", prNumber: null, reason: MERGE_REASONS.noPr });
  });

  test("a missing record on a running lane cannot be retried", async () => {
    const lane = completedLane("retry-running");
    lane.state = "running";
    lane.closedAt = null;
    lane.cursor = { stageId: "build", state: "running", input: null, activatedBy: null };
    savePipelines([lane]);
    const result = await patchPipeline(lane.id, { action: "retry-merge" }, { now: () => iso(T0) } as never);
    expect(result.status).toBe(409);
    expect(result.error).toContain("only a completed pipeline");
    expect(loadPipelines()[0]!.merge).toBeUndefined();
  });

  test("admission uses the passed head and linked PR read after awaiting the write lock", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = spentReviewLane("rebound-admission");
    lane.workLinks = [{ kind: "pr", repository: REPO, number: 7, addedAt: iso(T0), addedBy: "operator" }];
    savePipelines([lane]);
    const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, cachedState: () => null,
      run: async () => { throw new Error("offline fixture"); }, log: () => undefined });
    const mutate = ports.mutate;
    let changed = false;
    ports.mutate = async (id, change) => {
      await Promise.resolve();
      if (!changed) {
        changed = true;
        const current = loadPipelines()[0]!;
        current.lastPassedCommit = "b".repeat(40);
        current.workLinks![0]!.number = 8;
        savePipelines([current]);
      }
      return mutate(id, change);
    };
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]!.merge).toMatchObject({ reviewedHead: "b".repeat(40), prNumber: 8, chain: ["b".repeat(40)] });
  });

  const refusalCases = ["setting off", "completed before setting", "review failed", "no passed commit", "hidden", "comparison", "no repository", "no PR required"] as const;
  type RefusalCase = typeof refusalCases[number];
  function refuseAdmission(lane: Pipeline, reason: RefusalCase) {
    if (reason === "setting off") setMergeOnReview(PROJECT, false, "operator", iso(T0));
    if (reason === "completed before setting") lane.closedAt = iso(T0 - 8_000_000);
    if (reason === "review failed") lane.runs.at(-1)!.attempts[0]!.state = "failed";
    if (reason === "no passed commit") lane.lastPassedCommit = "";
    if (reason === "hidden") lane.hiddenAt = iso(T0);
    if (reason === "comparison") lane.delivery = { target: { repository: PROJECT, remote: `https://github.com/${REPO}.git`, branch: `refs/heads/${lane.branch}` },
      disposition: "comparison", publish: "disabled", ownerId: "other-lane", epoch: 1, active: false, journal: [] };
    if (reason === "no PR required") lane.baseRef = HEAD;
  }

  for (const reason of refusalCases) test(`missing-record admission refuses and logs ${reason} through sweep and retry`, async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = spentReviewLane("refused-admission");
    if (!["comparison", "no repository", "no PR required"].includes(reason)) lane.workLinks = [{ kind: "pr", repository: REPO, number: 7, addedAt: iso(T0), addedBy: "operator" }];
    refuseAdmission(lane, reason);
    savePipelines([lane]);
    const logs: string[] = [];
    const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, cachedState: () => null,
      run: async () => { throw new Error("refused admission must not read GitHub"); }, log: message => { logs.push(message); } });
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]!.merge).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("refused-admission: not admitted:");
    const result = await patchPipeline(lane.id, { action: "retry-merge" }, { now: () => iso(T0) } as never);
    expect(result.status).toBe(409);
    expect(logs[0]).toEndWith(result.error!);
    expect(loadPipelines()[0]!.merge).toBeUndefined();
  });

  for (const reason of refusalCases) test(`admission rechecks ${reason} after awaiting its write lock`, async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = spentReviewLane("changed-admission");
    lane.workLinks = [{ kind: "pr", repository: REPO, number: 7, addedAt: iso(T0), addedBy: "operator" }];
    savePipelines([lane]);
    const logs: string[] = [];
    const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, cachedState: () => null,
      run: async () => { throw new Error("refused admission must not read GitHub"); }, log: message => { logs.push(message); } });
    const mutate = ports.mutate;
    ports.mutate = async (id, change) => {
      await Promise.resolve();
      const current = loadPipelines()[0]!;
      if (["comparison", "no repository", "no PR required"].includes(reason)) delete current.workLinks;
      refuseAdmission(current, reason);
      savePipelines([current]);
      return mutate(id, change);
    };
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]!.merge).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("changed-admission: not admitted:");
  });

  test("an admission exception is logged without preventing eligible peers from getting records", async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    savePipelines([spentReviewLane("exception-lane"), spentReviewLane("peer-lane")]);
    const logs: Array<[string, unknown]> = [];
    const failure = new Error("admission unavailable");
    const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }), cachedState: () => null,
      run: async () => { throw new Error("offline fixture"); }, log: (message, error) => { logs.push([message, error]); } });
    const mutate = ports.mutate;
    ports.mutate = (id, change) => id === "exception-lane" ? Promise.reject(failure) : mutate(id, change);
    await sweepAutoMerge(ports);
    expect(loadPipelines().find(lane => lane.id === "exception-lane")!.merge).toBeUndefined();
    expect(loadPipelines().find(lane => lane.id === "peer-lane")!.merge?.reviewedHead).toBe(HEAD);
    await sweepAutoMerge(ports);
    const failures = logs.filter(([message]) => message.includes("exception-lane") && message.includes(failure.message));
    expect(failures).toHaveLength(1);
    ports.mutate = mutate;
    await sweepAutoMerge(ports);
    expect(loadPipelines().find(lane => lane.id === "exception-lane")!.merge?.reviewedHead).toBe(HEAD);
  });

});

test("the setting defaults off, and turning it on keeps its first changedAt on a repeat", () => {
  resetProjectSettingsForTests();
  expect(mergeOnReviewSetting(PROJECT)).toEqual({ enabled: false, changedAt: null, changedBy: null });
  const on = setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
  expect(on).toEqual({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" });
  expect(setMergeOnReview(PROJECT, true, "operator", iso(T0))?.changedAt).toBe(iso(T0 - 7_200_000));
  expect(mergeOnReviewSetting(PROJECT).enabled).toBe(true);
  const stored = JSON.parse(fs.readFileSync(path.join(sandbox, "project-settings.json"), "utf8"));
  expect(stored).toEqual({ schemaVersion: 1, projects: { [PROJECT]: { mergeOnReview: on } } });
});

test("retry-merge clears the persisted read failure and its counter", async () => {
  resetAutoMergeForTests();
  setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
  const id = "read-auth-retry";
  savePipelines([completedLane(id)]);
  let clock = T0;
  const ports = productionAutoMergePorts({
    now: () => clock, loadPipelines, cachedState: () => null, log: () => {},
    pullRequestOf: () => ({ repository: REPO, number: 7 }),
    run: async () => { throw Object.assign(new Error("Command failed: gh"), { stderr: "HTTP 401: Bad credentials" }); },
    write: async () => { throw new Error("forbidden write"); },
  });
  for (let n = 0; n < 3; n++, clock += MERGE_POLL_MS) await sweepAutoMerge(ports);
  expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", readFailures: 3, reason: "GitHub read authentication failed: details withheld for privacy" });
  const retried = await patchPipeline(id, { action: "retry-merge" }, { now: () => iso(clock) } as never);
  expect(retried.error).toBeUndefined();
  expect(loadPipelines()[0]!.merge).toMatchObject({ state: "queued", readFailures: 0, reason: null, nextReadAt: null });
  await sweepAutoMerge(ports);
  expect(loadPipelines()[0]!.merge).toMatchObject({ readFailures: 1, nextReadAt: iso(clock + MERGE_POLL_MS) });
});

test("transient backoff yields to a healthy follower across fresh processes and recovery merges once", async () => {
  const id = "read-recovery";
  const follower = completedLane("read-follower");
  follower.closedAt = iso(T0);
  savePipelines([completedLane(id), follower]);
  const script = `
    const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
    const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge.ts");
    const clock = Number(process.env.FIXTURE_CLOCK);
    const recovering = process.env.FIXTURE_RECOVER === "yes";
    let merged = false, reads = 0, failedReads = 0, writes = 0;
    const head = "a".repeat(40);
    const ports = productionAutoMergePorts({
      loadPipelines, now: () => clock,
      setting: () => ({ enabled: true, changedAt: "2026-09-25T08:00:00Z", changedBy: "operator" }),
      pullRequestOf: lane => ({ repository: "acme/widgets", number: lane.id === "read-recovery" ? 7 : 8 }),
      cachedState: () => null, log: () => {},
      run: async args => {
        reads++;
        if (args[0] === "pr" && args[1] === "view" && args[2] === "7") failedReads++;
        if (!recovering && args[0] === "pr" && args[1] === "view" && args[2] === "7") throw Object.assign(new Error("Command failed: gh"), { killed: true, signal: "SIGTERM" });
        if (args[0] === "pr" && args[1] === "view") return JSON.stringify({
          state: merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: head, baseRefName: "main",
          mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "",
          statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
          mergeCommit: merged ? { oid: "f".repeat(40) } : null, mergedAt: merged ? new Date(clock).toISOString() : null,
        });
        if (args[1]?.includes("/pulls/")) return "";
        if (args[0] === "api") return "[]";
        if (args[0] === "repo") return '{"squashMergeAllowed":true}';
        throw new Error("unexpected read");
      },
      write: async (args, repository, beforeDispatch) => {
        beforeDispatch?.();
        if (!["7", "8"].includes(args[2]) || repository !== "acme/widgets" || args.join(" ") !== ["pr", "merge", args[2], "--repo", "acme/widgets", "--squash", "--author-email", ${JSON.stringify(fixtureNoreply)}, "--match-head-commit", head].join(" ")) throw new Error("unexpected write");
        writes++; merged = true; return "";
      },
    });
    await sweepAutoMerge(ports);
    console.log(JSON.stringify({ merge: loadPipelines().find(lane => lane.id === "read-recovery").merge, follower: loadPipelines().find(lane => lane.id === "read-follower").merge, reads, failedReads, writes }));
  `;
  const run = async (clock: number, recover = false) => {
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox, FIXTURE_CLOCK: String(clock), FIXTURE_RECOVER: recover ? "yes" : "no" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expectMergeChildSuccess(code, error);
    return JSON.parse(output.trim()) as { merge: NonNullable<Pipeline["merge"]>; follower: NonNullable<Pipeline["merge"]>; reads: number; failedReads: number; writes: number };
  };
  let clock = T0, followerWrites = 0;
  for (let failure = 1; failure <= 6; failure++) {
    const result = await run(clock);
    expect(result).toMatchObject({ reads: 1, writes: 0, merge: { state: "queued", readFailures: failure, reason: expect.stringMatching(/^GitHub read timed out:/) } });
    const due = Date.parse(result.merge.nextReadAt!);
    expect(due - clock).toBe(Math.min(600_000, 60_000 * 2 ** (failure - 1)));
    if (failure === 3) {
      const progress = await run(T0 + 4 * MERGE_POLL_MS);
      expect(progress).toMatchObject({ failedReads: 0, writes: 1, follower: { state: "merged" } });
      followerWrites += progress.writes;
    }
    const waiting = await run(due - 1);
    expect(waiting.failedReads).toBe(0);
    expect(waiting.merge.readFailures).toBe(failure);
    expect(waiting.merge.reason).toStartWith("GitHub read timed out:");
    followerWrites += waiting.writes;
    if (failure >= 3) expect(waiting.follower.state).toBe("merged");
    clock = due;
  }
  expect(followerWrites).toBe(1);
  expect((await run(clock, true)).merge).toMatchObject({ state: "waiting-checks", readFailures: 0, reason: "waiting for checks to settle" });
  const merged = await run(clock + MERGE_SETTLE_MS, true);
  expect(merged).toMatchObject({ writes: 1, merge: { state: "merged", readFailures: 0, reason: null } });
  expect(await run(clock + MERGE_SETTLE_MS + MERGE_POLL_MS, true)).toMatchObject({ writes: 0, merge: { state: "merged" } });
}, 30_000);

test.each([[12, 1], [21, 2]])("%s due failures yield to a healthy follower with %s slots after every process restart", async (count, slots) => {
  const rows = Array.from({ length: count }, (_, index) => completedLane(`failed-${String(index).padStart(2, "0")}`));
  const follower = completedLane("healthy-follower");
  follower.closedAt = iso(T0);
  savePipelines([...rows, follower]);
  const script = `
    const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
    const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge.ts");
    const clock = Number(process.env.FIXTURE_CLOCK);
    let merged = false;
    const failures = [], writes = [];
    const ports = productionAutoMergePorts({ loadPipelines, now: () => clock, refreshConcurrency: ${slots},
      setting: () => ({ enabled: true, changedAt: "2026-09-25T08:00:00Z", changedBy: "operator" }),
      pullRequestOf: lane => ({ repository: "acme/widgets", number: lane.id === "healthy-follower" ? 99 : Number(lane.id.slice(7)) + 1 }),
      cachedState: () => null, log: () => {},
      run: async args => {
        if (args[0] === "pr" && args[1] === "view") {
          if (args[2] !== "99") {
            failures.push(Number(args[2]));
            throw Object.assign(new Error("Command failed: gh"), { killed: true, signal: "SIGTERM" });
          }
          return JSON.stringify({ state: merged ? "MERGED" : "OPEN", isDraft: false,
            headRefOid: "a".repeat(40), baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
            statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
            mergeCommit: merged ? { oid: "f".repeat(40) } : null, mergedAt: merged ? new Date(clock).toISOString() : null });
        }
        if (args[1]?.includes("/reviews")) return "";
        if (args[0] === "api") return "[]";
        if (args[0] === "repo") return '{"squashMergeAllowed":true}';
        throw new Error("unexpected read");
      },
      write: async (args, repository, beforeDispatch) => {
        beforeDispatch?.();
        if (repository !== "acme/widgets" || args.join(" ") !== ["pr", "merge", "99", "--repo", repository, "--squash", "--author-email", ${JSON.stringify(fixtureNoreply)}, "--match-head-commit", "a".repeat(40)].join(" ")) throw new Error("unexpected write");
        writes.push(99); merged = true; return "";
      },
    });
    await sweepAutoMerge(ports);
    console.log(JSON.stringify({ failures, writes, rows: loadPipelines() }));
  `;
  let writes = 0;
  const attempted = new Set<number>();
  for (let minute = 0; minute < 32; minute++) {
    const clock = T0 + minute * MERGE_POLL_MS;
    const before = loadPipelines();
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox, FIXTURE_CLOCK: String(clock) },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expectMergeChildSuccess(code, error);
    const result = JSON.parse(output) as { failures: number[]; writes: number[]; rows: Pipeline[] };
    expect(result.rows).toEqual(loadPipelines());
    for (const number of result.failures) {
      attempted.add(number);
      const previous = before.find(row => row.id === rows[number - 1]!.id)?.merge;
      if (previous?.nextReadAt) expect(clock).toBeGreaterThanOrEqual(Date.parse(previous.nextReadAt));
    }
    writes += result.writes.length;
  }
  expect(attempted.size).toBe(count);
  expect(writes).toBe(1);
  expect(loadPipelines().find(row => row.id === follower.id)?.merge?.state).toBe("merged");
  for (const row of loadPipelines().filter(row => row.id !== follower.id)) {
    expect(row.merge).toMatchObject({ state: "queued", reason: expect.stringMatching(/^GitHub read timed out:/) });
    expect(row.merge!.readFailures).toBeGreaterThan(1);
  }
}, 30_000);

test.each(["conflict", "legacy optional failure"])("a stopped %s is stored and retry-merge requeues and merges it", async mode => {
  resetAutoMergeForTests();
  savePipelines([completedLane("pipe-merge")]);
  let clock = T0;
  const calls: string[][] = [];
  let mergeState = "DIRTY";
  const ports = productionAutoMergePorts({
    now: () => clock,
    loadPipelines,
    pullRequestOf: () => ({ repository: REPO, number: 7 }),
    cachedState: () => null,
    log: () => undefined,
    run: async (args) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        const merged = mergeState === "MERGED";
        return JSON.stringify({
          state: merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: HEAD, baseRefName: "main",
          mergeable: mergeState === "DIRTY" ? "CONFLICTING" : "MERGEABLE", mergeStateStatus: merged ? "UNKNOWN" : mergeState,
          statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: iso(T0) },
            ...(mode === "legacy optional failure" ? [{ __typename: "CheckRun", name: "optional-audit", status: "COMPLETED", conclusion: "FAILURE" }] : [])],
          mergeCommit: merged ? { oid: "f".repeat(40) } : null, mergedAt: merged ? iso(clock) : null,
        });
      }
      if (args[0] === "api" && args[1] === `repos/${REPO}/pulls/7/reviews?per_page=100`) return "";
      if (args[0] === "api" && args[1] === `repos/${REPO}/rules/branches/main`) return "[]";
      if (args[0] === "api" && args[1] === `repos/${REPO}/branches/main`) return '[{"context":"ci","app_id":null}]';
      if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
      if (args[0] === "pr" && args[1] === "merge") { mergeState = "MERGED"; return ""; }
      throw new Error(`unexpected gh ${args.join(" ")}`);
    },
  });
  /* The fake `gh` above stands in for the App write seam as well: no token is minted. */
  ports.write = (args) => ports.run(args);

  await sweepAutoMerge(ports);
  const reason = mode === "legacy optional failure" ? 'check "optional-audit" failed' : MERGE_REASONS.conflict;
  if (mode === "legacy optional failure") {
    // Replay a record written by the earlier runner, through the real reader.
    const lanes = loadPipelines();
    lanes.find(lane => lane.id === "pipe-merge")!.merge!.reason = reason;
    savePipelines(lanes);
  }
  const blocked = loadPipelines().find((pipeline) => pipeline.id === "pipe-merge")!;
  expect(blocked.merge).toMatchObject({ state: "blocked", reason, repository: REPO, prNumber: 7, chain: [HEAD] });

  const need = laneNeed(blocked);
  expect(need?.cleared).toBeNull();
  expect(need?.need).toMatchObject({ subject: "pipeline", kind: "lane-merge", key: "pipeline:pipe-merge:merge" });
  expect(pipelineAnswers(blocked, (stage) => stage.id)?.choices.map((choice) => choice.action)).toEqual(["dismiss", "retry-merge"]);

  /* Refused while the merge still waits, and while the setting is off. */
  setMergeOnReview(PROJECT, false, "operator");
  const off = await patchPipeline("pipe-merge", { action: "retry-merge" }, { now: () => iso(clock) } as never);
  expect(off.status).toBe(409);
  setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));

  const retried = await patchPipeline("pipe-merge", { action: "retry-merge" }, { now: () => iso(clock) } as never);
  expect(retried.error).toBeUndefined();
  expect(retried.pipeline?.merge).toMatchObject({ state: "queued", attempts: 1, reason: null, blockedAt: null, chain: [HEAD] });
  expect(laneNeed(retried.pipeline!)).toBeNull();
  const again = await patchPipeline("pipe-merge", { action: "retry-merge" }, { now: () => iso(clock) } as never);
  expect(again.status).toBe(409);

  /* The conflict is resolved elsewhere; the runner merges on its next reads. */
  mergeState = "CLEAN";
  for (let step = 0; step < 6; step += 1) {
    clock += MERGE_POLL_MS;
    await sweepAutoMerge(ports);
  }
  const merged = loadPipelines().find((pipeline) => pipeline.id === "pipe-merge")!;
  expect(merged.merge).toMatchObject({ state: "merged", by: "auto-merge", mergedHead: HEAD, mergeCommit: "f".repeat(40), method: "squash" });
  expect(calls.filter((args) => args[1] === "merge")).toEqual([["pr", "merge", "7", "--repo", REPO, "--squash", "--author-email", fixtureNoreply, "--match-head-commit", HEAD]]);

  if (mode === "legacy optional failure") expect(merged.merge?.optionalFailedChecks).toEqual(["optional-audit"]);
  refreshLifecycleJournal({ pipelines: [merged] }, { force: true });
  const events = queryLifecycleEvents({ pipelineId: "pipe-merge", limit: 50 }).events;
  expect(events.filter((event) => event.type === "pipeline_merged").map((event) => event.summary)).toEqual([`pull request #7 merged by Delegatus, head ${HEAD} — ship the merge runner`]);
});

test("Leave the PR open clears the need and the record stays blocked", async () => {
  const lane = { ...completedLane("pipe-leave"), merge: {
    state: "blocked", by: null, repository: REPO, prNumber: 8, policyChangedAt: iso(T0), reviewedHead: HEAD, chain: [HEAD], updates: [],
    seenChecks: [], head: HEAD, headSeenAt: iso(T0), lastChecks: [], readAt: iso(T0), nextReadAt: null, readFailures: 0, requestedAt: iso(T0),
    mergedHead: null, mergeCommit: null, method: null, mergedAt: null, attempts: 0, reason: MERGE_REASONS.noChecks, blockedAt: iso(T0), updatedAt: iso(T0),
  } } as Pipeline;
  savePipelines([...loadPipelines(), lane]);
  const dismissed = await patchPipeline("pipe-leave", { action: "dismiss" }, { now: () => iso(T0 + 60_000) } as never);
  expect(dismissed.pipeline?.merge?.state).toBe("blocked");
  const need = laneNeed(dismissed.pipeline!);
  expect(need?.cleared).not.toBeNull();
  expect(pipelineAnswers(dismissed.pipeline!, (stage) => stage.id)).toBeNull();
});

test("a completed lane with no PR keeps its task open, persists a visible block, and retry-merge waits for a real PR", async () => {
  resetAutoMergeForTests();
  setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
  const task = mutateTasks((tasks) => {
    const created = createTask(tasks, { project: PROJECT, text: "Deliver the reviewed change", placement: "unplaced" });
    if (!created.ok) throw new Error(created.error);
    return { tasks: created.tasks, result: created.task };
  });
  const lane = completedLane("pipe-no-pr");
  lane.baseRef = "b".repeat(40);
  lane.taskIds = [task.id];
  lane.finishesTaskIds = [task.id];
  lane.publishedCommit = HEAD;
  lane.delivery = {
    target: { repository: PROJECT, remote: `https://github.com/${REPO}.git`, branch: `refs/heads/${lane.branch}` },
    disposition: "owner", publish: "disabled", ownerId: lane.id, epoch: 1, active: false, journal: [],
  };
  savePipelines([lane]);
  let clock = T0;
  let merged = false;
  const calls: string[][] = [];
  const ports = productionAutoMergePorts({
    now: () => clock, loadPipelines, cachedState: () => null,
    run: async (args) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        expect(args[2]).toBe("7");
        return JSON.stringify({
          state: merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: HEAD, baseRefName: "main",
          mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
          mergeCommit: merged ? { oid: "f".repeat(40) } : null, mergedAt: merged ? iso(clock) : null,
        });
      }
      if (args[0] === "api" && args[1] === `repos/${REPO}/pulls/7/reviews?per_page=100`) return "";
      if (args[0] === "api" && args[1] === `repos/${REPO}/rules/branches/main`) return "[]";
      if (args[0] === "api" && args[1] === `repos/${REPO}/branches/main`) return "[]";
      if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
      if (args[0] === "pr" && args[1] === "merge") { merged = true; return ""; }
      throw new Error(`unexpected gh ${args.join(" ")}`);
    },
  });
  ports.write = (args) => ports.run(args);

  await sweepAutoMerge(ports);
  await sweepTaskFinishes(ports);
  const blocked = loadPipelines()[0]!;
  expect(blocked.merge).toMatchObject({ state: "blocked", prNumber: null, reason: "no pull request is linked to this lane; open or attach its PR, then try the merge again" });
  expect(laneNeed(blocked)?.need.kind).toBe("lane-merge");
  expect(pipelineAnswers(blocked, (stage) => stage.id)?.choices.map((choice) => choice.action)).toContain("retry-merge");
  expect(loadTasks().find((item) => item.id === task.id)?.status).toBe("inbox");
  expect(blocked.taskFinishes).toBeUndefined();
  await sweepAutoMerge(ports);
  expect(loadPipelines()[0]!.merge).toEqual(blocked.merge);
  expect(calls).toEqual([]);

  const retried = await patchPipeline(lane.id, { action: "retry-merge" }, { now: () => iso(clock) } as never);
  expect(retried.error).toBeUndefined();
  await sweepAutoMerge(ports);
  expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", prNumber: null, attempts: 1 });
  expect(calls).toEqual([]);

  const attached = loadPipelines()[0]!;
  attached.delivery!.target.pr = 7;
  savePipelines([attached]);
  const withPr = await patchPipeline(lane.id, { action: "retry-merge" }, { now: () => iso(clock) } as never);
  expect(withPr.error).toBeUndefined();
  for (let step = 0; step < 6; step += 1) {
    clock += MERGE_POLL_MS;
    await sweepAutoMerge(ports);
    await sweepTaskFinishes(ports);
    if (!merged) expect(loadTasks().find((item) => item.id === task.id)?.status).toBe("inbox");
  }
  expect(loadPipelines()[0]!.merge).toMatchObject({ state: "merged", prNumber: 7, attempts: 2, mergedHead: HEAD });
  expect(loadTasks().find((item) => item.id === task.id)?.status).toBe("done");
  expect(calls.filter((args) => args[1] === "merge")).toHaveLength(1);
});

test("a human change request persists, and retry-merge waits for that reviewer's approval (#2866)", async () => {
  resetAutoMergeForTests();
  setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
  savePipelines([completedLane("pipe-human-review")]);
  let clock = T0;
  let approved = false;
  let merged = false;
  let writes = 0;
  const ports = productionAutoMergePorts({
    now: () => clock, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }), cachedState: () => null,
    run: async (args) => {
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify({
        state: merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: HEAD, baseRefName: "main",
        mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "",
        statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      });
      if (args[0] === "api" && args[1]?.includes("/reviews")) return [
        { reviewer: "reviewer-a", isBot: false, state: "CHANGES_REQUESTED" },
        ...(approved ? [{ reviewer: "reviewer-a", isBot: false, state: "APPROVED" }] : []),
      ].map((review) => JSON.stringify(review)).join("\n");
      if (args[0] === "api" && args[1]?.includes("/rules/branches/")) return "[]";
      if (args[0] === "api") return "[]";
      if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
      if (args[0] === "pr" && args[1] === "merge") { merged = true; return ""; }
      throw new Error(`unexpected gh ${args.join(" ")}`);
    },
  });
  ports.write = (args) => { writes += 1; return ports.run(args); };
  await sweepAutoMerge(ports);
  let stored = loadPipelines()[0]!;
  expect(stored.merge).toMatchObject({ state: "blocked", reason: "a reviewer requested changes" });
  expect(laneNeed(stored)?.need.kind).toBe("lane-merge");
  expect(pipelineAnswers(stored, (stage) => stage.id)?.choices.map((choice) => choice.action)).toContain("retry-merge");
  expect(writes).toBe(0);

  // A re-request changes no submitted review; retry must still refuse.
  expect((await patchPipeline(stored.id, { action: "retry-merge" }, { now: () => iso(clock) } as never)).error).toBeUndefined();
  clock += MERGE_POLL_MS;
  await sweepAutoMerge(ports);
  stored = loadPipelines()[0]!;
  expect(stored.merge).toMatchObject({ state: "blocked", reason: "a reviewer requested changes", attempts: 1 });
  expect(writes).toBe(0);

  approved = true;
  expect((await patchPipeline(stored.id, { action: "retry-merge" }, { now: () => iso(clock) } as never)).error).toBeUndefined();
  for (let step = 0; step < 6; step += 1) {
    clock += MERGE_POLL_MS;
    await sweepAutoMerge(ports);
  }
  expect(loadPipelines()[0]!.merge).toMatchObject({ state: "merged", by: "auto-merge", attempts: 2, reason: null });
  expect(writes).toBe(1);
});

function setBatchReviewHead(lane: Pipeline, graph: ReturnType<typeof batchLandingFixture>) {
  lane.lastPassedCommit = graph.outputHead ?? graph.head;
  if (!graph.outputHead) return;
  lane.publishedCommit = graph.head;
  lane.delivery = {
    target: { repository: PROJECT, remote: `https://github.com/${REPO}.git`, branch: `refs/heads/${lane.branch}` },
    disposition: "owner", publish: "disabled", ownerId: lane.id, epoch: 1, active: false, journal: [],
  };
  lane.stages[1]!.outputs = ["result.md"];
  const review = lane.runs[1]!.attempts[0]!;
  review.completedAt = lane.closedAt;
  review.outputBaseHead = lane.id.includes("unproved") ? graph.landing : graph.head;
}

// Archived batch lanes retained CLOSED plus a trusted landing receipt. The
// individual landing commit precedes the rebased batch's final merge commit.
for (const kind of ["rebased", "nearby-rebase", "offset-rebase", "local-output", "followup", "deletion", "binary", "mode", "reverted", "partial-revert", "reverted-deletion", "reverted-binary", "reverted-mode"] as const) for (const initial of ["queued", "blocked", "refreshing"] as const) test(`batch-landed ${kind} closure settles a ${initial} lane without a worker ask`, async () => {
  const stopped = initial !== "queued";
  resetAutoMergeForTests();
  setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
  const lane = completedLane("batch-landed");
  const graph = batchLandingFixture(sandbox, kind);
  lane.repoDir = graph.directory;
  Object.assign(lane, pipelineIdentity(lane.id, lane.task, lane.repoDir));
  setBatchReviewHead(lane, graph);
  const taskId = markedTask(lane);
  savePipelines([lane]);
  let receipt = !stopped;
  let readFailure = false;
  let clock = T0;
  const calls: string[][] = [];
  const landing = graph.landing;
  const batchTip = graph.tip;
  const ports = productionAutoMergePorts({
    now: () => clock, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }),
    cachedState: () => "closed", log: () => undefined,
    write: async () => { throw new Error("a landed lane must never write to GitHub"); },
    run: async (args) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify({
        state: args[2] === "9" ? "MERGED" : "CLOSED", headRefOid: graph.head, baseRefName: "main",
        mergeCommit: args[2] === "9" ? { oid: batchTip } : null, mergedAt: args[2] === "9" ? iso(T0 - 500) : null,
      });
      if (args[1] === `repos/${REPO}/branches/main`) return graph.base;
      if (args[1] === `repos/${REPO}/issues/7/comments?per_page=100`) {
        expect(args).toContain("--paginate");
        if (readFailure) throw new Error("comments unavailable");
        return receipt ? JSON.stringify({ body: `Landed on main as ${landing} through #9.`, author: "acme" }) : "";
      }
      if (args[1]?.startsWith(`repos/${REPO}/compare/`)) {
        const base = args[1].split("/compare/")[1]!.split("...")[0]!;
        return JSON.stringify({ status: "ahead", merge_base_commit: { sha: base } });
      }
      throw new Error(`unexpected gh ${args.join(" ")}`);
    },
  });
  if (stopped) {
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]!.merge?.state).toBe("blocked");
    expect(laneNeed(loadPipelines()[0]!)?.need.kind).toBe("lane-merge");
    expect(workerAsks(loadPipelines()[0]!)).toHaveLength(1);
    if (graph.outputHead) {
      // Replay the chain an older watcher stored before admitting the PR head.
      const legacy = loadPipelines()[0]!;
      legacy.merge!.chain = [graph.outputHead];
      savePipelines([legacy]);
    }
    await sweepTaskFinishes(ports);
    expect(loadTasks().find((task) => task.id === taskId)?.status).toBe("inbox");
    await sweepAutoMerge(ports);
    const reads = calls.length;
    await sweepAutoMerge(ports);
    expect(calls).toHaveLength(reads);
    const blockedAt = loadPipelines()[0]!.merge!.blockedAt;
    readFailure = true;
    clock += MERGE_POLL_MS;
    await sweepAutoMerge(ports);
    expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", reason: MERGE_REASONS.closed, blockedAt });
    expect(workerAsks(loadPipelines()[0]!)).toHaveLength(1);
    readFailure = false;
    receipt = true;
    clock += MERGE_POLL_MS;
    if (initial === "refreshing") {
      const refreshing = loadPipelines()[0]!;
      refreshing.merge!.state = "refreshing";
      refreshing.merge!.reason = null;
      refreshing.merge!.blockedAt = null;
      refreshing.merge!.refresh = { attempt: 1, base: batchTip, head: graph.head, key: "refresh-fixture", digest: "f".repeat(64), requestedAt: iso(clock), pipelineId: "successor" };
      savePipelines([refreshing]);
    }
  }
  let sharedMerge: Pipeline["merge"];
  let sharedChain: string[];
  if (kind === "local-output" && (initial === "blocked" || initial === "refreshing")) {
    const shared = loadPipelinesForList().find((candidate) => candidate.id === lane.id)!;
    sharedMerge = shared.merge;
    sharedChain = [...shared.merge!.chain];
    Object.freeze(shared.merge!.chain);
    Object.freeze(shared.merge);
    ports.loadPipelines = loadPipelinesForList;
  }
  await sweepAutoMerge(ports);
  if (kind === "local-output" && (initial === "blocked" || initial === "refreshing")) {
    expect(sharedMerge!.chain).toEqual(sharedChain!);
  }
  await sweepTaskFinishes(ports);
  const landed = loadPipelines()[0]!;
  expect(landed.merge).toMatchObject({ state: "merged", by: "outside", chain: [graph.head], mergedHead: graph.head, mergeCommit: landing, reason: null, blockedAt: null });
  expect(laneNeed(landed)).toBeNull();
  expect(workerAsks(landed)).toEqual([]);
  expect(loadTasks().find((task) => task.id === taskId)?.status).toBe("done");
  const reads = calls.length;
  await sweepAutoMerge(ports);
  await sweepTaskFinishes(ports);
  expect(calls).toHaveLength(reads);
  expect(loadPipelines()[0]!.taskFinishes).toHaveLength(1);
});

const batchRunId = ["aaaaaaaa", "aaaa", "4aaa", "8aaa", "aaaaaaaaaaaa"].join("-");
const legacyBatchBranch = `merge-batch/${batchRunId}`;
const currentBatchBranch = `batch/${batchRunId}`;
const batchReceiptCases: {
  name: string;
  branch?: string;
  version?: number;
  mismatch?: "owner" | "member" | "base";
  comment?: "owner" | "collaborator";
  outsideBase?: boolean;
  outcome: "record" | "comment" | "blocked";
}[] = [
  { name: "legacy branch and version 1 record", branch: legacyBatchBranch, version: 1, outcome: "record" },
  { name: "legacy branch and version 3 record", branch: legacyBatchBranch, outcome: "record" },
  { name: "new branch and version 3 record", branch: currentBatchBranch, outcome: "record" },
  { name: "named legacy branch", branch: "merge-batch/widgets", outcome: "blocked" },
  { name: "named batch branch", branch: "batch/widgets", outcome: "blocked" },
  { name: "malformed run ID", branch: `batch/${"a".repeat(36)}`, outcome: "blocked" },
  { name: "nested batch branch", branch: `batch/archive/${batchRunId}`, outcome: "blocked" },
  { name: "lookalike namespace", branch: `merge-batches/${batchRunId}`, outcome: "blocked" },
  { name: "record with mismatched owner ID", branch: currentBatchBranch, mismatch: "owner", outcome: "blocked" },
  { name: "record for another member", branch: currentBatchBranch, mismatch: "member", outcome: "blocked" },
  { name: "record for another base", branch: currentBatchBranch, mismatch: "base", outcome: "blocked" },
  { name: "owner comment", comment: "owner", outcome: "comment" },
  { name: "collaborator comment", comment: "collaborator", outcome: "blocked" },
  { name: "absent receipt", outcome: "blocked" },
  { name: "comment outside base", comment: "owner", outsideBase: true, outcome: "blocked" },
  { name: "legacy record outside base", branch: legacyBatchBranch, outsideBase: true, outcome: "blocked" },
  { name: "new record outside base", branch: currentBatchBranch, outsideBase: true, outcome: "blocked" },
];

test.each(batchReceiptCases)(
  "a completed PR without a review stage reconciles a batch landing: $name",
  async ({ branch, version = 3, mismatch, comment, outsideBase, outcome }) => {
    const graph = batchLandingFixture(sandbox, "reverted");
    const lane = completedLane("completed-batch-member");
    lane.stages = [{ ...lane.stages[0]!, next: null }];
    lane.runs = lane.runs.slice(0, 1);
    lane.repoDir = graph.directory;
    lane.lastPassedCommit = graph.head;
    Object.assign(lane, pipelineIdentity(lane.id, lane.task, lane.repoDir));
    const taskId = markedTask(lane);
    savePipelines([lane]);
    if (branch) {
      const directory = fs.mkdtempSync(path.join(sandbox, "batch-run-"));
      const work = path.join(directory, "merge-batch-fixture", "checkout");
      graph.git("worktree", "add", "-b", branch, work, graph.tip);
      const { recordWorktreeProvenance } = await import("@/lib/pipelines/worktreeProvenance");
      expect(recordWorktreeProvenance(work, {
        creator: "merge-batch", id: mismatch === "owner" ? legacyBatchBranch : branch,
      }, new Date(T0))).toBe(true);
      fs.writeFileSync(path.join(directory, "merge-batch.json"), JSON.stringify({
        version, repo: graph.directory, work, branch, landed: true, batch: { number: 9, url: `https://github.com/${REPO}/pull/9` },
        rows: [{
          number: mismatch === "member" ? 8 : 7, head: graph.head, commit: graph.landing, status: "merged", detail: "closed",
          view: { baseRefName: mismatch === "base" ? "other" : "main" },
        }],
      }));
    }
    const calls: string[][] = [];
    const landed = outcome !== "blocked";
    const ports = productionAutoMergePorts({
      now: () => T0, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }), cachedState: () => "closed",
      setting: () => ({ enabled: true, changedBy: "operator", changedAt: iso(T0 - 7_200_000) }),
      write: async () => { throw new Error("unexpected forge write"); },
      run: async args => {
        calls.push(args);
        if (args[0] === "pr" && args[2] === "7") return JSON.stringify({ state: "CLOSED", headRefOid: graph.head, baseRefName: "main" });
        if (args[1]?.includes("/issues/7/comments")) return !comment ? "" : JSON.stringify({
          body: `Landed on main as ${graph.landing} through #9. https://github.com/${REPO}/pull/9`,
          author: comment === "collaborator" ? "another-writer" : "acme", author_association: "COLLABORATOR",
        });
        if (args[0] === "pr" && args[2] === "9") return JSON.stringify({
          state: "MERGED", baseRefName: "main", mergeCommit: { oid: graph.tip }, mergedAt: iso(T0 - 500),
        });
        if (args[1] === `repos/${REPO}/branches/main`) return outsideBase ? graph.head : graph.base;
        if (args[1]?.startsWith(`repos/${REPO}/compare/`)) {
          const [ancestor, target] = args[1].split("/compare/")[1]!.split("...");
          const sha = graph.git("merge-base", ancestor!, target!);
          return JSON.stringify({ status: sha === ancestor ? "ahead" : "diverged", merge_base_commit: { sha } });
        }
        throw new Error("unexpected forge read");
      },
    });
    await sweepAutoMerge(ports);
    await sweepTaskFinishes(ports);
    const stored = loadPipelines()[0]!;
    expect(stored.merge).toMatchObject(landed
      ? { state: "merged", by: "outside", mergeCommit: graph.landing, mergedAt: iso(T0 - 500), blockedAt: null }
      : { state: "blocked", reason: MERGE_REASONS.closed, mergeCommit: null });
    expect(workerAsks(stored)).toHaveLength(landed ? 0 : 1);
    expect(loadTasks().find(task => task.id === taskId)?.status).toBe(landed ? "done" : "inbox");
    const readRecord = outcome === "record" || Boolean(branch && outsideBase);
    expect(calls.filter(args => args[1]?.includes("/comments"))).toHaveLength(readRecord ? 0 : 1);
    if (!landed && !outsideBase) expect(calls).toHaveLength(2);
  },
);

test.each(["queued", "blocked"] as const)("a restart bounds %s batch receipt reads across repositories", async state => {
  const lanes = [4, 3, 2, 1].map(n => {
    const lane = completedLane(`closed-backlog-${n}`);
    const ports = productionAutoMergePorts({ loadPipelines, pullRequestOf: () => ({ repository: `acme/project-${n}`, number: n }),
      setting: () => ({ enabled: true, changedBy: "operator", changedAt: iso(T0 - 7_200_000) }) });
    const admission = mergeAdmission(lane, T0, ports);
    if (!("merge" in admission)) throw new Error(admission.reason);
    lane.merge = state === "queued" ? admission.merge : { ...admission.merge, state, blockedAt: iso(T0), reason: MERGE_REASONS.closed };
    return lane;
  });
  savePipelines(lanes);
  const poll = async (now: number) => {
    const script = `
      const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge");
      const { loadPipelines } = await import("./src/lib/pipelines/store");
      const reads = [];
      await sweepAutoMerge(productionAutoMergePorts({ now: () => ${now}, loadPipelines,
        cachedState: () => "closed", setting: () => ({ enabled: true, changedBy: "operator", changedAt: ${JSON.stringify(iso(T0 - 7_200_000))} }),
        log: () => {}, run: async args => {
          if (args[1]?.includes("/comments")) return "";
          if (args[0] !== "pr" || args[1] !== "view") throw new Error("unexpected forge read");
          reads.push(Number(args[2]));
          return JSON.stringify({ state: "CLOSED", headRefOid: ${JSON.stringify(HEAD)}, baseRefName: "main" });
        } }));
      console.log(JSON.stringify(reads));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, error).toBe(0);
    return JSON.parse(output);
  };
  const first: number[] = await poll(T0);
  expect(first).toHaveLength(2);
  if (state === "blocked") {
    expect(first).toEqual([1, 2]);
    expect(await poll(T0 + MERGE_POLL_MS)).toEqual([3, 4]);
    expect(loadPipelines().every(row => row.merge?.blockedAt === iso(T0))).toBe(true);
  } else {
    const second: number[] = await poll(T0);
    expect([...new Set(first.concat(second))].sort()).toEqual([1, 2, 3, 4]);
    expect(loadPipelines().every(row => row.merge?.state === "blocked")).toBe(true);
  }
});

for (const kind of ["new-head", "wrong-sha", "whitespace", "wrong-occurrence", "unproved-local-output"] as const) for (const initial of ["queued", "blocked"] as const) {
  test(`landing safety: ${kind} / ${initial}`, async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const graph = batchLandingFixture(sandbox, kind);
    const lane = completedLane(`landing-${kind}-${initial}`);
    lane.repoDir = graph.directory;
    Object.assign(lane, pipelineIdentity(lane.id, lane.task, lane.repoDir));
    setBatchReviewHead(lane, graph);
    const taskId = markedTask(lane);
    savePipelines([lane]);
    let clock = T0;
    let receipt = initial === "queued";
    const ports = productionAutoMergePorts({
      now: () => clock, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }),
      cachedState: () => "closed", log: () => undefined,
      write: async () => { throw new Error("closed PR must not write"); },
      run: async (args) => {
        if (args[0] === "pr" && args[1] === "view") return JSON.stringify({
          state: args[2] === "9" ? "MERGED" : "CLOSED", headRefOid: graph.head, baseRefName: "main",
          mergeCommit: args[2] === "9" ? { oid: graph.tip } : null, mergedAt: iso(T0 - 500),
        });
        if (args[1] === `repos/${REPO}/issues/7/comments?per_page=100`) return receipt
          ? JSON.stringify({ body: `Landed on main as ${graph.landing} through #9.`, author: "acme" }) : "";
        if (args[1] === `repos/${REPO}/branches/main`) return graph.base;
        if (args[1]?.startsWith(`repos/${REPO}/compare/`)) {
          const [base, target] = args[1].split("/compare/")[1]!.split("...").map(decodeURIComponent);
          graph.git("merge-base", "--is-ancestor", base!, target!);
          return JSON.stringify({ status: base === target ? "identical" : "ahead", merge_base_commit: { sha: base } });
        }
        throw new Error(`unexpected gh ${args.join(" ")}`);
      },
    });
    if (kind === "unproved-local-output") {
      // Retained queue entries predate the capture guard. Keep exercising
      // the landing reader with the original, unproved output capture.
      const admittedLane = structuredClone(lane);
      admittedLane.runs[1]!.attempts[0]!.outputBaseHead = graph.head;
      const admission = mergeAdmission(admittedLane, clock, ports);
      if (!("merge" in admission)) throw new Error(admission.reason);
      lane.merge = admission.merge;
      savePipelines([lane]);
    }
    await sweepAutoMerge(ports);
    if (initial === "blocked") {
      expect(loadPipelines()[0]!.merge?.state).toBe("blocked");
      receipt = true;
      clock += MERGE_POLL_MS;
      await sweepAutoMerge(ports);
    }
    await sweepTaskFinishes(ports);
    const stored = loadPipelines()[0]!;
    expect(stored.merge?.state).toBe("blocked");
    expect(stored.merge).toMatchObject({ state: "blocked", reason: MERGE_REASONS.closed, mergeCommit: null });
    expect(stored.taskFinishes ?? []).toHaveLength(0);
    expect(loadTasks().find((task) => task.id === taskId)?.status).toBe("inbox");
    expect(workerAsks(stored)).toHaveLength(1);
    expect(graph.git("status", "--porcelain")).toBe("");
    expect(graph.git("rev-parse", "main")).toBe(graph.base);
  });
}

for (const kind of ["read-only outputs", "unchanged writer then outputs", "unchanged", "published prototype"] as const) for (const stopped of [false, true]) {
  test(`no PR is expected for ${kind}: ${stopped ? "retire the old stop" : "skip admission"}, no worker ask, marked task finishes`, async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = missingPrLane(`no-pr-${kind.replaceAll(" ", "-")}`);
    const taskId = markedTask(lane);
    const ports = productionAutoMergePorts({
      now: () => T0, loadPipelines, pullRequestOf: () => null, cachedState: () => null,
      run: async () => { throw new Error("no PR means no GitHub reads"); },
    });
    if (stopped) {
      savePipelines([lane]);
      await sweepAutoMerge(ports);
      lane.merge = loadPipelines()[0]!.merge;
      expect(lane.merge?.reason).toBe(MERGE_REASONS.noPr);
    }
    if (kind === "unchanged") lane.baseRef = HEAD;
    if (kind === "unchanged writer then outputs") {
      lane.runs[0]!.attempts[0]!.completedAt = iso(T0 - 60_000);
      lane.stages[1]!.outputs = ["docs/design/audit.md"];
      lane.runs[1]!.attempts[0]!.outputBaseHead = lane.baseRef;
    }
    if (kind === "read-only outputs") {
      // Archived design/prototype lanes advance HEAD through controller-owned
      // output commits, including when the critic spends its fail-edge budget.
      lane.stages[0]!.effectiveRole = REVIEWER as never;
      lane.stages[0]!.outputs = ["docs/design/prototype"];
      lane.runs[0]!.attempts[0]!.effectiveRole = REVIEWER as never;
      lane.runs[0]!.attempts[0]!.outputBaseHead = lane.baseRef;
    }
    if (kind === "published prototype") {
      // The later archived prototype used writable builders and a terminal
      // publisher. Its form is durably bound to that exact lane and attempt.
      lane.stages.push({ id: "publish", kind: "run", prompt: "publish", next: null, onFail: null, effectiveRole: BUILDER } as never);
      lane.stages[1]!.next = "publish";
      lane.runs.push({ stageId: "publish", attempts: [attempt(1, "passed", BUILDER)] } as never);
      lane.runs.at(-1)!.attempts[0]!.report = {
        seq: 1, at: iso(T0 - 30_000), actor: { kind: "operator" }, verdict: { status: "pass" }, summary: null, calls: 1,
        provenance: { state: "complete", head: HEAD, branch: lane.branch, uncommitted: [], pullRequest: null, pullRequestState: "absent", outputs: [] },
      };
      mutateTasks((tasks) => {
        tasks.find((task) => task.id === taskId)!.prototypeReviews = [{
          id: `pr_${"a".repeat(32)}`, title: "Prototype choices", taskId, project: PROJECT, createdAt: iso(T0 - 500),
          source: { conversationId: null, pipelineId: lane.id, stageId: "publish", attempt: 1 },
          publicationKey: "prototype-fixture", inputDigest: "fixture", variants: [],
        }];
        return { tasks, result: undefined };
      });
    }
    savePipelines([lane]);
    await sweepAutoMerge(ports);
    await sweepTaskFinishes(ports);
    expect(loadPipelines()[0]!.merge).toBeUndefined();
    expect(laneNeed(loadPipelines()[0]!)).toBeNull();
    expect(workerAsks(loadPipelines()[0]!)).toEqual([]);
    expect(loadTasks().find((task) => task.id === taskId)?.status).toBe("done");
  });
}

for (const evidence of ["another lane's form", "earlier publisher attempt", "older published head", "writer changed the output base", "pre-settlement report only"] as const) {
  test(`${evidence} keeps a missing implementation PR blocked`, async () => {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const lane = missingPrLane("implementation-needs-pr");
    const taskId = markedTask(lane);
    const publisher = lane.runs[1]!.attempts[0]!;
    publisher.report = {
      seq: 1, at: iso(T0 - 30_000), actor: { kind: "operator" }, verdict: { status: "pass" }, summary: null, calls: 1,
      provenance: { state: "complete", head: evidence === "older published head" ? lane.baseRef : HEAD,
        branch: lane.branch, uncommitted: [], pullRequest: null, pullRequestState: "absent", outputs: [] },
    };
    if (evidence === "earlier publisher attempt") {
      lane.runs[1]!.attempts.unshift(structuredClone(publisher));
      publisher.n = 2;
    }
    if (evidence === "writer changed the output base") {
      publisher.outputBaseHead = "c".repeat(40);
      lane.runs[0]!.attempts[0]!.completedAt = iso(T0 - 60_000);
    }
    if (evidence === "pre-settlement report only") {
      lane.runs[0]!.attempts[0]!.report = structuredClone(publisher.report);
      lane.runs[0]!.attempts[0]!.report!.provenance.head = lane.baseRef;
    }
    if (evidence.includes("form") || evidence.includes("publisher") || evidence.includes("published")) mutateTasks((tasks) => {
      tasks.find((task) => task.id === taskId)!.prototypeReviews = [{
        id: `pr_${"b".repeat(32)}`, title: "Choices", taskId, project: PROJECT, createdAt: iso(T0 - 500),
        source: { conversationId: null, pipelineId: evidence === "another lane's form" ? "different-lane" : lane.id, stageId: "review", attempt: 1 },
        publicationKey: "wrong-form-fixture", inputDigest: "fixture", variants: [],
      }];
      return { tasks, result: undefined };
    });
    savePipelines([lane]);
    const ports = productionAutoMergePorts({
      now: () => T0, loadPipelines, pullRequestOf: () => null, cachedState: () => null,
      run: async () => { throw new Error("a missing PR must not query GitHub"); },
    });
    await sweepAutoMerge(ports);
    await sweepTaskFinishes(ports);
    expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", reason: MERGE_REASONS.noPr });
    expect(workerAsks(loadPipelines()[0]!)).toHaveLength(1);
    expect(loadTasks().find((task) => task.id === taskId)?.status).toBe("inbox");
  });
}


/** Build claims with the same defaults and epoch lookup as lane creation. */
function claimedLane(id: string, target: NonNullable<Pipeline["delivery"]>["target"]): Pipeline {
  const template = completedLane(id);
  const lane = buildPipeline({ id, task: template.task, project: PROJECT, repoDir: template.repoDir,
    stages: template.stages, srcPath: null, srcConversationId: null, now: iso(T0), publication: "remote-branch" });
  assignPipelineDelivery(lane, target);
  lane.runs = template.runs;
  lane.lastPassedCommit = HEAD;
  lane.baseRef = "b".repeat(40);
  lane.state = "completed";
  lane.cursor = null;
  lane.closedAt = iso(T0);
  return lane;
}

test.each(["queued", "checking", "waiting-checks", "updating", "merging", "refreshing", "blocked", "merged"] as const)(
  "only the current delivery owner raises a merge ask when its merge is %s", async state => {
    resetAutoMergeForTests();
    const target = { repository: PROJECT, remote: `https://github.com/${REPO}.git`, branch: "refs/heads/shared-delivery", pr: 7 };
    const original = claimedLane("old-delivery", target);
    savePipelines([original]);
    const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, cachedState: () => null,
      setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
      log: () => undefined,
      run: async () => JSON.stringify({ state: "OPEN", isDraft: true, headRefOid: HEAD, baseRefName: "main", statusCheckRollup: [] }) });
    await sweepAutoMerge(ports);
    const old = loadPipelines()[0]!;
    old.merge!.state = "blocked";
    old.merge!.reason = MERGE_REASONS.refreshClosed;
    old.merge!.blockedAt = iso(T0);
    savePipelines([old]);
    expect(workerAsks(old).map(ask => ask.id)).toEqual([old.id]);
    const current = claimedLane("current-delivery", target);
    expect(current.delivery!.epoch).toBe(old.delivery!.epoch + 1);
    savePipelines([old, current]);
    await sweepAutoMerge(ports);
    const rows = loadPipelines();
    const owner = rows.find(row => row.id === current.id)!;
    owner.merge!.state = state;
    owner.merge!.reason = state === "blocked" ? "a reviewer requested changes" : null;
    owner.merge!.blockedAt = state === "blocked" ? iso(T0) : null;
    if (state === "refreshing") owner.merge!.refresh = refreshReservation(owner, "b".repeat(40), HEAD, T0, "main");
    savePipelines(rows);
    // Completion releases the publication claim, but this lane still delivers the PR.
    expect(loadPipelines().find(row => row.id === current.id)!.delivery!.active).toBe(false);
    for (const lanes of [loadPipelines(), loadPipelines().reverse()]) {
      expect(workerAsks(old, lanes).map(ask => ask.id)).toEqual(state === "blocked" ? [current.id] : []);
    }
    // Delivery of the same PR can move to another branch.
    const moved = structuredClone(owner);
    moved.delivery!.target.branch = "refs/heads/moved-delivery";
    expect(workerAsks(old, [old, moved]).map(ask => ask.id)).toEqual(state === "blocked" ? [current.id] : []);
    // Another repository, PR, a comparison or a closed successor cannot hide a real ask.
    for (const variant of ["repository", "pr", "comparison", "foreign-owner", "closed"] as const) {
      const peer = structuredClone(owner);
      if (variant === "repository") {
        peer.delivery!.target.repository = "repo-other";
        peer.merge!.repository = "other/widgets";
      }
      if (variant === "pr") {
        peer.delivery!.target.pr = 8;
        peer.merge!.prNumber = 8;
      }
      if (variant === "comparison") peer.delivery!.disposition = "comparison";
      if (variant === "foreign-owner") peer.delivery!.ownerId = "another-owner";
      if (variant === "closed") peer.state = "closed";
      expect(workerAsks(old, [old, peer]).some(ask => ask.id === old.id), variant).toBe(true);
    }
  });

describe("refresh retry recovery", () => {
  async function waitingRefresh(state: Pipeline["state"]) {
    resetAutoMergeForTests();
    setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
    const parent = claimedLane("refresh-parent", { repository: PROJECT, remote: `https://github.com/${REPO}.git`, branch: "refs/heads/refresh-parent", pr: 7 });
    parent.workLinks = [{ kind: "pr", repository: REPO, number: 7, addedAt: iso(T0), addedBy: "operator" }];
    savePipelines([parent]);
    const pipelinePorts = defaultPipelinePorts();
    pipelinePorts.now = () => iso(T0);
    expect((await patchPipeline(parent.id, { action: "retry-merge" }, pipelinePorts)).error).toBeUndefined();
    const waiting = loadPipelines()[0]!;
    waiting.merge!.state = "refreshing";
    waiting.merge!.refresh = refreshReservation(waiting, "b".repeat(40), HEAD, T0, "main");
    waiting.merge!.refresh.pipelineId = "refresh-child";
    const child = completedLane("refresh-child");
    const request = refreshRequest(waiting);
    const normalized = normalizeStages(request.stages, pipelineRoleLookup);
    expect(normalized.error).toBeUndefined();
    child.stages = normalized.stages!;
    child.runs = child.stages.map(stage => ({ stageId: stage.id, attempts: stage.id === "fix" ? []
      : [attempt(1, stage.id === "refresh" && state === "running" ? "running" : "passed", stage.effectiveRole as typeof BUILDER)] })) as Pipeline["runs"];
    child.cursor = state === "running" ? { stageId: "refresh", state: "running", input: null, activatedBy: null } : null;
    child.refreshOf = { pipelineId: waiting.id, base: "b".repeat(40) };
    child.lastPassedCommit = "d".repeat(40);
    child.workLinks = structuredClone(parent.workLinks);
    child.state = state;
    savePipelines([waiting, child]);
    return { waiting, child };
  }

  test.each(["completed", "running", "retired"] as const)("a successor refused merge admission keeps its predecessor withdrawn (%s)", async startingState => {
    const settingsFile = path.join(sandbox, "project-settings.json");
    const previousSettings = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : null;
    try {
      const { waiting, child: template } = await waitingRefresh("completed");
      const child = buildPipeline({ id: template.id, task: template.task, project: PROJECT, repoDir: template.repoDir,
        stages: template.stages, srcPath: null, srcConversationId: null, now: iso(T0), publication: "remote-branch" });
      const initialCommit = child.lastPassedCommit;
      assignPipelineDelivery(child, waiting.delivery!.target);
      child.runs = structuredClone(template.runs);
      child.refreshOf = template.refreshOf;
      child.workLinks = template.workLinks;
      child.lastPassedCommit = template.lastPassedCommit;
      child.state = "completed";
      child.cursor = null;
      child.closedAt = iso(T0);
      let clock = T0;
      const ports = productionAutoMergePorts({ now: () => clock, loadPipelines, cachedState: () => null, log: () => undefined,
        run: async () => { throw new Error("a refused refresh needs no forge read"); } });
      if (startingState === "running") {
        child.state = "running";
        child.closedAt = null;
        child.lastPassedCommit = initialCommit;
        child.cursor = { stageId: child.stages[0]!.id, state: "running", input: null, activatedBy: null };
        Object.assign(child.runs[0]!.attempts[0]!, { state: "running", completedAt: null });
        savePipelines([waiting, child]);
        await sweepAutoMerge(ports);
        const rows = loadPipelines();
        const parent = rows.find(row => row.id === waiting.id)!;
        expect(parent.merge!.state).toBe("cancelled");
        expect(workerAsks(parent, rows)).toEqual([]);
        child.state = "completed";
        child.closedAt = iso(T0);
        child.lastPassedCommit = template.lastPassedCommit;
        child.cursor = null;
        child.runs = structuredClone(template.runs);
      }
      savePipelines([waiting, child]);
      expect(loadPipelines().find(row => row.id === child.id)!.delivery!.active).toBe(false);
      if (startingState === "retired") {
        expect(await ports.mutate(waiting.id, live => {
          live.merge!.state = "cancelled";
          live.merge!.reason = `Merge superseded by delivery owner ${child.id}`;
          live.merge!.nextReadAt = null;
          return true;
        })).toBe(true);
      }
      setMergeOnReview(PROJECT, false, "operator", iso(T0 + 1_000));
      setMergeOnReview(PROJECT, true, "operator", iso(T0 + 2_000));
      clock = T0 + 3_000;
      if (startingState === "retired") {
        const script = `
          const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge.ts");
          const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
          await sweepAutoMerge(productionAutoMergePorts({ now: () => ${T0 + 3_000}, loadPipelines,
            cachedState: () => null, log: () => undefined,
            run: async () => { throw new Error("unexpected forge read"); } }));
          console.log(JSON.stringify(loadPipelines().find(row => row.id === "${waiting.id}").merge));
        `;
        const replay = Bun.spawn([process.execPath, "-e", script], { cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox },
          stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [output, error, code] = await Promise.all([new Response(replay.stdout).text(), new Response(replay.stderr).text(), replay.exited]);
        expectMergeChildSuccess(code, error);
        expect(JSON.parse(output).state).toBe("cancelled");
      }
      for (let pass = 0; pass < 2; pass++) {
        await sweepAutoMerge(ports);
        const rows = loadPipelines();
        const parent = rows.find(row => row.id === waiting.id)!;
        expect(parent.merge!.state).toBe("cancelled");
        expect(parent.merge!.reason).toBe(`Merge superseded by delivery owner ${child.id}`);
        expect(rows.find(row => row.id === child.id)!.merge).toBeUndefined();
        for (const lanes of [rows, [...rows].reverse()]) {
          const asks = workerAsks(parent, lanes);
          expect(asks).toEqual([]);
        }
        clock += 60_000;
      }
      const pipelinePorts = defaultPipelinePorts();
      pipelinePorts.now = () => iso(clock);
      expect((await patchPipeline(waiting.id, { action: "dismiss" }, pipelinePorts)).error).toBeUndefined();
      await sweepAutoMerge(ports);
      const rows = loadPipelines();
      expect(workerAsks(rows.find(row => row.id === waiting.id)!, rows)).toEqual([]);
      // An operator cancellation remains terminal, even with this refused child.
      const parent = rows.find(row => row.id === waiting.id)!;
      parent.merge!.state = "cancelled";
      parent.merge!.reason = MERGE_REASONS.settingOff;
      savePipelines(rows);
      await sweepAutoMerge(ports);
      expect(loadPipelines().find(row => row.id === waiting.id)!.merge!.state).toBe("cancelled");
      if (startingState === "retired") {
        parent.merge!.reason = `Merge superseded by delivery owner ${child.id}`;
        savePipelines(rows);
        setMergeOnReview(PROJECT, false, "operator", iso(clock));
        await sweepAutoMerge(ports);
        expect(loadPipelines().find(row => row.id === waiting.id)!.merge!.state).toBe("cancelled");
      }
    } finally {
      if (previousSettings === null) fs.rmSync(settingsFile, { force: true });
      else fs.writeFileSync(settingsFile, previousSettings);
      resetProjectSettingsForTests();
    }
  });

  test.each(["closed", "needs_decision"] as const)("an unchanged %s refresh stays dismissed across sweeps and a process restart", async state => {
    const { waiting } = await waitingRefresh(state);
    let clock = T0;
    const ports = productionAutoMergePorts({ now: () => clock, loadPipelines, cachedState: () => null,
      run: async () => { throw new Error("a stopped refresh needs no forge read"); } });
    await sweepAutoMerge(ports);
    const stopped = loadPipelines().find(row => row.id === waiting.id)!;
    const first = workerAsks(stopped);
    expect(first.map(ask => ask.id)).toEqual([waiting.id]);
    clock += 1_000;
    const pipelinePorts = defaultPipelinePorts();
    pipelinePorts.now = () => iso(clock);
    expect((await patchPipeline(waiting.id, { action: "dismiss" }, pipelinePorts)).error).toBeUndefined();
    expect(workerAsks(loadPipelines().find(row => row.id === waiting.id)!)).toEqual([]);
    // A new process has none of the runner's in-memory suppression state.
    const script = `
      const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge.ts");
      const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
      const { stampAttentionRoutes } = await import("./src/lib/attention/routing.ts");
      const { seatAgendaAsks } = await import("./src/lib/attention/seatAgenda.ts");
      let clock = ${T0 + 60_000};
      const ports = productionAutoMergePorts({ now: () => clock, loadPipelines, cachedState: () => null, log: () => undefined,
        run: async () => { throw new Error("unexpected forge read"); } });
      for (let pass = 0; pass < 2; pass++) { await sweepAutoMerge(ports); clock += 60_000; }
      const rows = loadPipelines();
      stampAttentionRoutes([], rows, clock / 1000, { seatFor: () => "conversation_seat", canonicalProject: p => p,
        isSeatConversation: () => false, escalation: () => null, formWaiting: () => false });
      console.log(JSON.stringify({ merge: rows.find(row => row.id === "${waiting.id}").merge,
        asks: seatAgendaAsks({ files: [], pipelines: rows }, clock / 1000, "${PROJECT}") }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox },
      stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expectMergeChildSuccess(code, error);
    const replayed = JSON.parse(output);
    expect(replayed.merge).toEqual(stopped.merge);
    expect(replayed.asks.map((ask: { id: string }) => ask.id)).toEqual(state === "needs_decision" ? ["refresh-child"] : []);
    // A different stop on the same refresh is new information and asks again.
    const rows = loadPipelines();
    const refresh = rows.find(row => row.id === "refresh-child")!;
    refresh.state = "needs_decision";
    refresh.stateDetail = "refresh needs a new base choice";
    savePipelines(rows);
    clock = T0 + 180_000;
    await sweepAutoMerge(ports);
    const renewed = workerAsks(loadPipelines().find(row => row.id === waiting.id)!);
    expect(renewed.map(ask => ask.id)).toEqual([waiting.id]);
    expect(renewed[0]!.key).not.toBe(first[0]!.key);
  });

  test.each(["completed", "closed"] as const)("retry accepts a refreshing record after its refresh lane is %s", async state => {
    const { waiting, child } = await waitingRefresh(state);
    const result = await patchPipeline(waiting.id, { action: "retry-merge" }, { now: () => iso(T0 + 1_000) } as never);
    expect(result.error).toBeUndefined();
    const stored = loadPipelines();
    if (state === "completed") {
      expect(stored.find(lane => lane.id === child.id)?.merge).toMatchObject({ state: "queued", reviewedHead: child.lastPassedCommit });
      expect(stored.find(lane => lane.id === waiting.id)?.merge?.refresh?.pipelineId).toBe(child.id);
    } else {
      expect(stored.find(lane => lane.id === waiting.id)?.merge).toMatchObject({ state: "queued", attempts: 1 });
      expect(stored.find(lane => lane.id === waiting.id)?.merge?.refresh).toBeUndefined();
    }
  });

  test.each(["later", "failed", "passed", "needs_decision", "skipped", "publishing"] as const)("a persisted refresh reservation at %s releases capacity once its refresh attempt has a verdict or leaves refresh", async state => {
    const { child } = await waitingRefresh("running");
    child.cursor!.stageId = state === "later" ? "review" : "refresh";
    child.cursor!.state = state === "publishing" ? "committing" : "pending";
    child.runs.find(run => run.stageId === "refresh")!.attempts[0]!.state = state === "publishing" ? "skipped" : state === "later" ? "passed" : state;
    const peer = missingPrLane("refresh-peer");
    peer.closedAt = iso(T0);
    peer.delivery!.target.pr = 8;
    peer.workLinks = [{ kind: "pr", repository: REPO, number: 8, addedAt: iso(T0), addedBy: "operator" }];
    savePipelines([...loadPipelines().filter(lane => lane.id !== child.id), child, peer]);
    const script = `
      const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge.ts");
      const { loadPipelines, savePipelines } = await import("./src/lib/pipelines/store.ts");
      const starts = [];
      let clock = ${T0};
      const ports = productionAutoMergePorts({
        now: () => clock, loadPipelines, cachedState: () => null,
        run: async args => {
          if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: "OPEN", isDraft: false,
            headRefOid: "${HEAD}", baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "BEHIND", statusCheckRollup: [] });
          if (args[1]?.includes("/reviews")) return "";
          if (args.at(-1) === ".commit.sha") return "${"b".repeat(40)}";
          if (args[1]?.includes("/branches/")) return "[]";
          throw new Error("unexpected forge read");
        },
        write: async () => { throw new Error("unexpected forge write"); },
        startRefresh: async request => { starts.push(request.delivery.pr); return { error: "fixture refresh refused" }; },
      });
      await sweepAutoMerge(ports);
      const peer = loadPipelines().find(lane => lane.id === "refresh-peer");
      const before = { starts: [...starts], state: peer.merge.state, reason: peer.merge.reason };
      const lanes = loadPipelines();
      lanes.find(lane => lane.id === "refresh-child").cursor.stageId = "review";
      savePipelines(lanes);
      clock += ${MERGE_POLL_MS};
      await sweepAutoMerge(ports);
      console.log(JSON.stringify({ before, starts }));
    `;
    const processChild = Bun.spawn([process.execPath, "-e", script], {
      cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [output, error, code] = await Promise.all([new Response(processChild.stdout).text(), new Response(processChild.stderr).text(), processChild.exited]);
    expect(code, error).toBe(0);
    expect(JSON.parse(output)).toEqual({
      before: state === "later" || state === "publishing"
        ? { starts: [8], state: "blocked", reason: "Delegatus could not start the refresh: fixture refresh refused" }
        : { starts: [], state: "checking", reason: "PR is behind its base; waiting for repository capacity held by refresh refresh-child" },
      starts: [8],
    });
    expect(loadPipelines().find(lane => lane.id === child.id)?.cursor?.stageId).toBe("review");
  });

  test.each(["running", "needs_decision"] as const)("retry refuses a refresh still %s", async state => {
    const { waiting } = await waitingRefresh(state);
    const before = loadPipelines();
    const result = await patchPipeline(waiting.id, { action: "retry-merge" }, { now: () => iso(T0 + 1_000) } as never);
    expect(result.status).toBe(409);
    expect(loadPipelines()).toEqual(before);
  });

  test.each(["lineage", "project", "PR", "review"] as const)("retry refuses changed refresh %s evidence without changing either lane", async evidence => {
    const { waiting } = await waitingRefresh("completed");
    const lanes = loadPipelines();
    const child = lanes.find(lane => lane.id === "refresh-child")!;
    if (evidence === "lineage") child.refreshOf!.base = "e".repeat(40);
    if (evidence === "project") child.project = "repo-other";
    if (evidence === "PR") child.workLinks![0]!.number = 9;
    if (evidence === "review") child.runs[1]!.attempts[0]!.state = "failed";
    savePipelines(lanes);
    const before = loadPipelines();
    const result = await patchPipeline(waiting.id, { action: "retry-merge" }, { now: () => iso(T0 + 1_000) } as never);
    expect(result.status).toBe(409);
    expect(loadPipelines()).toEqual(before);
  });

  test("retry recovery uses persisted completion and settings after a process restart", async () => {
    await waitingRefresh("completed");
    const childRoot = fs.mkdtempSync(path.join(sandbox, "refresh-restart-"));
    for (const directory of ["home", "config", "tmp"]) fs.mkdirSync(path.join(childRoot, directory));
    const reader = Bun.spawn([process.execPath, "-e", `
      const { patchPipeline } = await import("./src/lib/pipelines/engine.ts");
      const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
      const result = await patchPipeline("refresh-parent", { action: "retry-merge" }, { now: () => "2026-09-25T10:00:01.000Z" });
      console.log(JSON.stringify({ error: result.error ?? null, lanes: loadPipelines().map(lane => [lane.id, lane.merge?.state, lane.merge?.reviewedHead]).sort((a, b) => a[0].localeCompare(b[0])) }));
    `], {
      cwd: process.cwd(), env: { ...process.env, HOME: path.join(childRoot, "home"), XDG_CONFIG_HOME: path.join(childRoot, "config"),
        TMPDIR: path.join(childRoot, "tmp"), LLV_STATE_DIR: sandbox, LLV_STAGING: "1", LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, stdout: "pipe", stderr: "pipe",
    });
    const [output, error, code] = await Promise.all([new Response(reader.stdout).text(), new Response(reader.stderr).text(), reader.exited]);
    expectMergeChildSuccess(code, error);
    expect(JSON.parse(output)).toEqual({ error: null, lanes: [["refresh-child", "queued", "d".repeat(40)], ["refresh-parent", "queued", HEAD]] });
  });

  test.each([
    ["completed", "closed"], ["closed", "closed"], ["archived", "closed"],
    ["hidden", "closed"], ["hidden", "needs_decision"],
  ] as const)("a refresh with a %s original holds its slot across process restarts and releases on %s", async (original, failure) => {
    const { waiting } = await waitingRefresh("running");
    const peer = missingPrLane("refresh-peer");
    peer.closedAt = iso(T0);
    peer.delivery!.target.pr = 8;
    peer.workLinks = [{ kind: "pr", repository: REPO, number: 8, addedAt: iso(T0), addedBy: "operator" }];
    const rows = loadPipelines();
    const parent = rows.find(lane => lane.id === waiting.id)!;
    if (original === "closed") parent.state = "closed";
    if (original === "hidden") parent.hiddenAt = iso(T0);
    if (original === "archived") parent.closedAt = iso(T0 - 4 * 24 * 60 * 60_000);
    savePipelines([...rows, peer]);
    if (original === "archived") {
      await archiveSettledPipelines(T0);
      expect(loadPipelines().some(lane => lane.id === waiting.id)).toBe(false);
      expect(loadArchivedPipelinesForOwnership([waiting.id])).toHaveLength(1);
    }
    const childRoot = fs.mkdtempSync(path.join(sandbox, "refresh-slot-restart-"));
    for (const directory of ["home", "config", "tmp"]) fs.mkdirSync(path.join(childRoot, directory));
    const script = `
      const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge.ts");
      const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
      const reads = [], starts = [];
      const ports = productionAutoMergePorts({
        now: () => FIXTURE_CLOCK, loadPipelines, cachedState: () => null,
        run: async args => {
          if (args[0] === "pr" && args[1] === "view") {
            reads.push(Number(args[2]));
            return JSON.stringify({ state: "OPEN", isDraft: false, headRefOid: "${HEAD}", baseRefName: "main",
              mergeable: "MERGEABLE", mergeStateStatus: Number(args[2]) === 7 ? "CLEAN" : "BEHIND", statusCheckRollup: [] });
          }
          if (args[1]?.includes("/reviews")) return "";
          if (args.at(-1) === ".commit.sha") return "${"b".repeat(40)}";
          if (args[1]?.includes("/branches/")) return "[]";
          throw new Error("unexpected forge read");
        },
        write: async () => { throw new Error("unexpected forge write"); },
        startRefresh: async request => {
          starts.push(request.delivery.pr);
          return { error: "fixture refresh refused" };
        },
      });
      const before = loadPipelines().find(lane => lane.id === "refresh-peer")?.merge?.reason;
      await sweepAutoMerge(ports);
      console.log(JSON.stringify({ before, reads, starts, lanes: loadPipelines().map(lane => ({ id: lane.id, merge: lane.merge })) }));
    `;
    for (const state of ["running", "completed", failure] as const) {
      const failed = state === failure;
      if (state !== "running") {
        const rows = loadPipelines();
        const child = rows.find(lane => lane.id === "refresh-child")!;
        child.state = state;
        child.cursor = null;
        child.runs.find(run => run.stageId === "refresh")!.attempts[0]!.state = "passed";
        child.lastPassedCommit = HEAD;
        child.stateDetail = "Resolution needs a decision";
        savePipelines(rows);
      }
      const child = Bun.spawn([process.execPath, "-e", script.replace("FIXTURE_CLOCK", String(T0 + (state === "running" ? 1_000 : MERGE_POLL_MS + 1_000)))], {
        cwd: process.cwd(), env: { ...process.env, HOME: path.join(childRoot, "home"), XDG_CONFIG_HOME: path.join(childRoot, "config"),
          TMPDIR: path.join(childRoot, "tmp"), LLV_STATE_DIR: sandbox, LLV_STAGING: "1", LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, error).toBe(0);
      const result = JSON.parse(output);
      const fifoReason = "queued behind PR #7 (pipeline refresh-child)";
      if (state === "completed") expect(result.before).toBe("PR is behind its base; waiting for repository capacity held by refresh refresh-child");
      expect(result.reads).toEqual(failed ? [8] : state === "completed" ? [7] : [8]);
      expect(result.starts).toEqual(failed ? [8] : []);
      if (state === "completed") expect(result.lanes.find((lane: Pipeline) => lane.id === "refresh-child").merge)
        .toMatchObject({ state: "waiting-checks", reviewedHead: HEAD });
      if (original !== "archived" && original !== "closed") {
        expect(result.lanes.find((lane: Pipeline) => lane.id === waiting.id).merge).toMatchObject(failed
          ? { state: "blocked", reason: failure === "closed" ? MERGE_REASONS.refreshClosed : "Resolution needs a decision" }
          : { state: "refreshing", refresh: { pipelineId: "refresh-child" } });
      }
      expect(result.lanes.find((lane: Pipeline) => lane.id === peer.id).merge).toMatchObject(failed
        ? { state: "blocked", reason: "Delegatus could not start the refresh: fixture refresh refused", reviewedHead: HEAD }
        : { state: "checking", reviewedHead: HEAD, head: HEAD,
          reason: `PR is behind its base; ${state === "running" ? "waiting for repository capacity held by refresh refresh-child" : fifoReason}` });
    }
  });

  test.each(["completed", "closed"] as const)("a stale refreshing record on a %s lane cannot prevent a carrier on the same PR from queueing", async state => {
    const { waiting } = await waitingRefresh("closed");
    const closed = loadPipelines().find(lane => lane.id === waiting.id)!;
    closed.state = state;
    const carrier = completedLane("carrier");
    carrier.workLinks = structuredClone(closed.workLinks);
    savePipelines([closed, carrier]);
    const ports = productionAutoMergePorts({ now: () => T0, loadPipelines: loadPipelinesForList,
      cachedState: () => null, run: async () => { throw new Error("offline fixture"); }, log: () => undefined });
    await sweepAutoMerge(ports);
    expect(loadPipelines().find(lane => lane.id === carrier.id)?.merge).toMatchObject({ prNumber: 7, reviewedHead: HEAD });
  });
});


test("a timed-out lane retries old duplicate green checks and merges after a real process restart", async () => {
  resetAutoMergeForTests();
  setMergeOnReview(PROJECT, true, "operator", iso(T0 - 7_200_000));
  savePipelines([completedLane("retry-duplicates")]);
  let clock = T0;
  const ports = productionAutoMergePorts({
    now: () => clock, loadPipelines, pullRequestOf: () => ({ repository: REPO, number: 7 }),
    cachedState: () => null, log: () => undefined,
    write: async () => { throw new Error("pending checks must not merge"); },
    run: async args => {
      if (args[0] === "pr") return JSON.stringify({ state: "OPEN", headRefOid: HEAD, baseRefName: "main",
        mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
        statusCheckRollup: [{ name: "privacy-tracker-audit", status: "IN_PROGRESS", conclusion: "" }] });
      if (args[1]?.includes("/reviews")) return "";
      if (args[1]?.includes("/rules/branches/")) return "[]";
      if (args[1]?.includes("/branches/")) return '[{"context":"privacy-tracker-audit","app_id":null}]';
      throw new Error("unexpected fixture read");
    },
  });
  await sweepAutoMerge(ports);
  clock += MERGE_WAIT_LIMIT_MS;
  await sweepAutoMerge(ports);
  expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for privacy-tracker-audit` });
  clock += 1;
  const unregister = registerPipelineTick(async () => {});
  try {
    expect((await patchPipeline("retry-duplicates", { action: "retry-merge" }, { now: () => iso(clock) } as never)).error).toBeUndefined();
    expect(loadPipelines()[0]!.merge).toMatchObject({ state: "queued", attempts: 1, headSeenAt: null });
    const observations: Array<{ logs: string[] }> = [];
    for (const elapsed of [0, MERGE_SETTLE_MS]) {
      const root = fs.mkdtempSync(path.join(sandbox, "retry-reader-"));
      for (const directory of ["home", "config", "tmp"]) fs.mkdirSync(path.join(root, directory));
      const child = Bun.spawn([process.execPath, "-e", `
        const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge");
        const { loadPipelinesForList } = await import("./src/lib/pipelines/store");
        let merged = false;
        const logs = [], writes = [];
        const ports = () => productionAutoMergePorts({
          now: () => ${clock + elapsed}, loadPipelines: loadPipelinesForList,
          cachedState: () => null, log: line => logs.push(line),
          write: async args => { writes.push(args); merged = true; return ""; },
          run: async args => {
            if (args[0] === "pr") return JSON.stringify({ state: merged ? "MERGED" : "OPEN", headRefOid: "${HEAD}",
              baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
              statusCheckRollup: [0, 6000].map(offset => ({ __typename: "CheckRun", name: "privacy-tracker-audit",
                workflowName: "Privacy tracker audit", status: "COMPLETED", conclusion: "SUCCESS",
                startedAt: new Date(${T0 - MERGE_WAIT_LIMIT_MS * 2} + offset).toISOString(),
                completedAt: "${iso(T0 - MERGE_WAIT_LIMIT_MS)}" })) });
            if (args[0] === "repo") return '{"squashMergeAllowed":true}';
            if (args[1].includes("/reviews")) return "";
            if (args[1].includes("/rules/branches/")) return "[]";
            if (args[1].includes("/branches/")) return '[{"context":"privacy-tracker-audit","app_id":null}]';
            throw new Error("unexpected fixture read");
          },
        });
        await sweepAutoMerge(ports());
        await sweepAutoMerge(ports());
        console.log(JSON.stringify({ state: loadPipelinesForList()[0].merge.state, writes, logs }));
      `], { cwd: process.cwd(), env: { ...process.env, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"),
        TMPDIR: path.join(root, "tmp"), LLV_STATE_DIR: sandbox, LLV_STAGING: "1", LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
        stdout: "pipe", stderr: "pipe" });
      const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expectMergeChildSuccess(code, error);
      const result = JSON.parse(output);
      expect(result.state).toBe(elapsed ? "merged" : "waiting-checks");
      expect(result.writes).toEqual(elapsed ? [["pr", "merge", "7", "--repo", REPO, "--squash", "--author-email", fixtureNoreply, "--match-head-commit", HEAD]] : []);
      observations.push(result);
    }
    expect(loadPipelines()[0]!.merge).toMatchObject({ state: "merged", attempts: 1 });
    expect(observations[0]!.logs.filter(line => line.includes("waiting-checks"))).toHaveLength(1);
    expect(observations[1]!.logs.some(line => line.includes("waiting-checks"))).toBe(false);
  } finally { for (let i = 0; i < 20; i++) await Promise.resolve(); unregister(); }
});

test("a newer delivery owner retires the completed predecessor merge with its successor named", async () => {
  const old = completedLane("predecessor");
  const olderWithoutMerge = completedLane("predecessor-without-merge");
  const owner = completedLane("successor");
  const target = { repository: PROJECT, remote: "", branch: "refs/heads/review", pr: 7 };
  old.delivery = { target, disposition: "owner", publish: "disabled", active: false, ownerId: old.id, epoch: 1, journal: [] };
  olderWithoutMerge.delivery = { target, disposition: "owner", publish: "disabled", active: false, ownerId: olderWithoutMerge.id, epoch: 1, journal: [] };
  owner.delivery = { target, disposition: "owner", publish: "enabled", active: true, ownerId: owner.id, epoch: 2, journal: [] };
  old.merge = {
    state: "blocked", by: null, repository: REPO, prNumber: 7, policyChangedAt: iso(T0), reviewedHead: HEAD, chain: [HEAD], updates: [],
    seenChecks: [], head: HEAD, headSeenAt: iso(T0), lastChecks: [], readAt: iso(T0), nextReadAt: null, requestedAt: iso(T0),
    mergedHead: null, mergeCommit: null, method: null, mergedAt: null, attempts: 0, reason: MERGE_REASONS.conflict, blockedAt: iso(T0), updatedAt: iso(T0),
  };
  owner.merge = structuredClone(old.merge);
  owner.merge.reason = MERGE_REASONS.conflict;
  owner.merge.state = "blocked";
  savePipelines([old, olderWithoutMerge, owner]);
  const reloaded = loadPipelines();
  expect(reloaded.find(lane => lane.id === owner.id)!.delivery!.active).toBe(false);
  stampAttentionRoutes([], reloaded, T0 / 1000, {
    seatFor: () => "conversation_seat", canonicalProject: project => project,
    isSeatConversation: id => id === "conversation_seat", escalation: () => null, formWaiting: () => false,
  });
  expect(seatAgendaAsks({ files: [], pipelines: reloaded }, T0 / 1000, PROJECT).map(ask => ask.id)).toEqual([owner.id]);
  const ports = productionAutoMergePorts({ loadPipelines, now: () => T0, log: () => undefined });
  await sweepAutoMerge(ports);
  const retired = loadPipelines().find(lane => lane.id === old.id)!;
  expect(retired.merge).toMatchObject({ state: "cancelled", reason: "Merge superseded by delivery owner successor" });
  expect(loadPipelines().find(lane => lane.id === olderWithoutMerge.id)!.merge).toBeUndefined();
  const stamp = retired.merge!.updatedAt;
  await sweepAutoMerge(ports);
  expect(loadPipelines().find(lane => lane.id === old.id)!.merge!.updatedAt).toBe(stamp);
});

test.each([
  ["queued", "exhausted"], ["checking", "exhausted"], ["waiting-checks", "exhausted"],
  ["queued", "skipped"], ["checking", "skipped"], ["waiting-checks", "skipped"],
] as const)("a reloaded completed refresh with a %s merge and %s review cannot dispatch", async (mergeState, reviewOutcome) => {
  const parent = completedLane("refresh-parent");
  const refresh = completedLane(`refresh-review-${mergeState}-${reviewOutcome}`);
  refresh.refreshOf = { pipelineId: "refresh-parent", base: "b".repeat(40) };
  if (reviewOutcome === "exhausted") {
    refresh.stages[1]!.onFail = { to: "fix", maxRounds: 2 };
    refresh.stages.push({ ...refresh.stages[0]!, id: "fix", next: null });
    Object.assign(refresh.runs[1]!.attempts[0]!, { state: "failed", budgetSpent: true });
    refresh.runs.push({ stageId: "fix", attempts: [{ ...refresh.runs[0]!.attempts[0]!,
      state: "failed",
      activatedBy: { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true },
    }] });
  } else {
    refresh.runs[1]!.attempts[0]!.state = "skipped";
  }
  refresh.merge = {
    state: mergeState, by: null, repository: REPO, prNumber: 7, policyChangedAt: iso(T0), reviewedHead: HEAD, chain: [HEAD], updates: [],
    seenChecks: [], head: null, headSeenAt: null, lastChecks: null, readAt: null, nextReadAt: null, requestedAt: iso(T0),
    mergedHead: null, mergeCommit: null, method: null, mergedAt: null, attempts: 0, reason: null, blockedAt: null, updatedAt: iso(T0),
  };
  parent.merge = structuredClone(refresh.merge);
  Object.assign(parent.merge, { state: "refreshing", refresh: {
    attempt: 1, base: "b".repeat(40), head: HEAD, key: "refresh-key", digest: "d".repeat(64), requestedAt: iso(T0), pipelineId: refresh.id,
  } });
  savePipelines([parent, refresh]);
  expect(loadPipelines().find(lane => lane.id === refresh.id)!.merge!.state).toBe(mergeState);
  const writes: string[][] = [];
  const ports = productionAutoMergePorts({
    loadPipelines, now: () => T0, cachedState: () => null,
    run: async () => { throw new Error("review gate should stop before forge reads"); },
    write: async args => { writes.push(args); return ""; }, log: () => undefined,
  });
  for (let poll = 0; poll < 8; poll++) await sweepAutoMerge(ports);
  expect(loadPipelines().find(lane => lane.id === refresh.id)!.merge).toMatchObject({ state: "blocked", reason: MERGE_REASONS.refreshReviewRequired });
  expect(loadPipelines().find(lane => lane.id === parent.id)!.merge).toMatchObject({
    state: "blocked", reason: `Refresh was not admitted: ${MERGE_REASONS.refreshReviewRequired}`,
  });
  expect(writes).toEqual([]);
});

test("a refresh review that fails at the merge mutation fence refuses dispatch", async () => {
  const refresh = completedLane("refresh-review-race");
  refresh.refreshOf = { pipelineId: "refresh-parent", base: "b".repeat(40) };
  refresh.merge = {
    state: "queued", by: null, repository: REPO, prNumber: 7, policyChangedAt: iso(T0), reviewedHead: HEAD, chain: [HEAD], updates: [],
    seenChecks: ["privacy-tracker-audit"], head: HEAD, headSeenAt: iso(T0 - MERGE_SETTLE_MS * 2), lastChecks: ["privacy-tracker-audit"], readAt: null, nextReadAt: null, requestedAt: iso(T0),
    mergedHead: null, mergeCommit: null, method: null, mergedAt: null, attempts: 0, reason: null, blockedAt: null, updatedAt: iso(T0),
  };
  savePipelines([refresh]);
  const writes: string[][] = [];
  const ports = productionAutoMergePorts({
    loadPipelines, now: () => T0, cachedState: () => null,
    run: async args => {
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: "OPEN", isDraft: false, headRefOid: HEAD,
        baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [{ __typename: "CheckRun", name: "privacy-tracker-audit",
          workflowName: "Privacy tracker audit", status: "COMPLETED", conclusion: "SUCCESS",
          startedAt: iso(T0 - MERGE_SETTLE_MS * 2), completedAt: iso(T0 - MERGE_SETTLE_MS) }] });
      if (args[1]?.includes("/reviews")) return "";
      if (args[0] === "api" && args[1]?.includes("/branches/")) return "null";
      if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
      throw new Error(`unexpected fixture read: ${args.join(" ")}`);
    },
    write: async args => { writes.push(args); return ""; }, log: () => undefined,
  });
  const mutate = ports.mutate;
  let changed = false;
  ports.mutate = (id, change) => mutate(id, live => {
    if (!changed && live.merge?.state === "queued") {
      live.runs[1]!.attempts[0]!.state = "failed";
      changed = true;
    }
    return change(live);
  });
  await sweepAutoMerge(ports);
  expect(changed).toBe(true);
  expect(loadPipelines()[0]!.merge).toMatchObject({ state: "blocked", reason: MERGE_REASONS.refreshReviewRequired });
  expect(writes).toEqual([]);
});


test.each(["queued", "checking", "waiting-checks", "updating", "refreshing", "blocked"] as const)(
  "close durably withdraws a %s merge before teardown", async state => {
    const record = completedLane("close-queue");
    savePipelines([record]);
    const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, cachedState: () => null,
      pullRequestOf: () => ({ repository: REPO, number: 7 }),
      setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }), log: () => undefined,
      run: async () => { throw new Error("close fixture does not read the forge"); } });
    await sweepAutoMerge(ports);
    const queued = loadPipelines()[0]!;
    queued.merge!.state = state;
    if (state === "refreshing") queued.merge!.refresh = refreshReservation(queued, "b".repeat(40), HEAD, T0, "main");
    queued.merge!.reason = "waiting for repository capacity";
    queued.merge!.nextReadAt = iso(T0 + MERGE_POLL_MS);
    savePipelines([queued]);
    const result = await patchPipeline(record.id, { action: "close" }, { now: () => iso(T0) } as never);
    expect(result.error).toBeUndefined();
    expect(loadPipelines()[0]!).toMatchObject({ state: "closed", merge: { state: "cancelled", reason: "Lane is closed", nextReadAt: null } });
    const child = Bun.spawn([process.execPath, "-e", `
      const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
      console.log(JSON.stringify(loadPipelines()[0].merge));
    `], { cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: sandbox }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ state: "cancelled", reason: "Lane is closed", nextReadAt: null });
  });


for (const change of ["takeover", "a new claim", "a verified rename", "a claim using the old name", "a rename with a queued merge", "a manual reference"] as const) {
  test.each([false, true])(`a PR hold survives ${change} (draft %s) until the original lane releases it`, async draft => {
    resetAutoMergeForTests();
    savePipelines([]);
    const oldOwner = change === "a verified rename" || change === "a rename with a queued merge";
    const oldName = "acme/former";
    const { emptyRepositoryEntry, updateForgeCache } = await import("./cache");
    if (oldOwner || change === "a claim using the old name") {
      updateForgeCache(cache => { delete cache.repositories[oldName]; });
    }
    const target = { ...missingPrLane("held-original").delivery!.target, pr: 7 };
    if (oldOwner) target.remote = `https://github.com/${oldName}.git`;
    const original = claimedLane("held-original", target);
    original.publishedCommit = HEAD;
    if (change === "a rename with a queued merge") {
      const admission = mergeAdmission(original, T0, productionAutoMergePorts({
        loadPipelines,
        setting: () => ({ enabled: true, changedBy: "operator", changedAt: iso(T0 - 7_200_000) }),
      }));
      if (!("merge" in admission)) throw new Error(admission.reason);
      original.merge = admission.merge;
      expect(original.merge.repository).toBe(oldName);
    }
    savePipelines([original]);
    let clock = T0;
    const toggle = (mergeHold: boolean) => patchPipeline(original.id, { action: "set-merge-hold", mergeHold },
      { ...defaultPipelinePorts(), now: () => iso(clock) }, { kind: "operator" });
    expect((await toggle(true)).error).toBeUndefined();
    if (oldOwner || change === "a claim using the old name") {
      updateForgeCache(cache => { cache.repositories[oldName] = { ...emptyRepositoryEntry(), canonical: REPO }; });
    }
    const upstream = change === "a claim using the old name" ? oldName : REPO;
    const successor = claimedLane("current-owner", { ...target, remote: `https://github.com/${upstream}.git` });
    if (change === "takeover") {
      const comparison = buildPipeline({ id: successor.id, task: original.task, project: PROJECT, repoDir: original.repoDir,
        stages: original.stages, srcPath: null, srcConversationId: null, now: iso(T0) });
      assignPipelineDelivery(comparison, target, true);
      savePipelines([...loadPipelines(), comparison]);
      const taken = await takeoverPipelineDelivery(comparison.id, original.id, original.delivery!.epoch, "continue delivery", null);
      expect(taken.error).toBeUndefined();
      successor.delivery = taken.pipeline!.delivery;
    }
    successor.baseBranch = "main";
    successor.publishedCommit = HEAD;
    successor.runs[1]!.attempts[0]!.reviewHeadSha = HEAD;
    const rows = [loadPipelines().find(row => row.id === original.id)!, successor];
    if (change === "a manual reference") {
      const draftLane = buildPipeline({ id: "reference", state: "draft", task: original.task, project: PROJECT, repoDir: original.repoDir,
        stages: original.stages, srcPath: null, srcConversationId: null, now: iso(T0) });
      assignPipelineDelivery(draftLane, { repository: PROJECT, remote: target.remote, branch: "refs/heads/reference" });
      draftLane.mergeHeldBy = "creator";
      draftLane.workLinks = [{ kind: "pr", repository: REPO, number: 7, addedAt: iso(T0), addedBy: "operator" }];
      rows.push(draftLane);
    }
    savePipelines(rows);
    expect(successor.delivery!.epoch).toBe(original.delivery!.epoch + 1);
    const writes: string[] = [];
    let isDraft = draft;
    const ports = productionAutoMergePorts({
      now: () => clock, loadPipelines: loadPipelinesForList, cachedState: () => null, log: () => {},
      setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }),
      run: async args => {
        const check = { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
        const view = { state: writes.includes("merge") ? "MERGED" : "OPEN", isDraft, headRefOid: HEAD, baseRefName: "main",
          mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [check] };
        if (args[1] === "graphql") return JSON.stringify({ data: { repository: { pullRequest: {
          ...view, baseRef: { target: { oid: original.baseRef } }, commits: { nodes: [{ commit: { oid: HEAD,
            statusCheckRollup: { contexts: { nodes: [check], totalCount: 1, pageInfo: { hasNextPage: false } } } } }] },
        } } } });
        if (args[0] === "pr" && args[1] === "view") return JSON.stringify(view);
        if (args[1]?.includes("/reviews")) return "";
        if (args[1]?.includes("/rules/branches/")) return "[]";
        if (args[1]?.includes("/branches/")) return JSON.stringify([{ context: "ci", app_id: null }]);
        if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
        throw new Error("unexpected forge read");
      },
      write: async (args, _repo, guard) => {
        guard?.();
        writes.push(args[1]!);
        if (args[1] === "ready") isDraft = false;
        return "";
      },
    });
    const pass = async () => { await sweepAutoMerge(ports); clock += MERGE_SETTLE_MS + MERGE_POLL_MS; };
    await pass();
    await pass();
    expect(writes).toEqual([]);
    expect(loadPipelines().find(row => row.id === successor.id)?.merge).toBeUndefined();
    expect((await patchPipeline(successor.id, { action: "retry-merge" })).status).toBe(409);
    clock += 4 * 24 * 60 * 60_000;
    expect(await archiveSettledPipelines(clock)).toBe(0);
    expect((await toggle(false)).error).toBeUndefined();
    expect(loadPipelines().find(row => row.id === successor.id)?.mergeReleasedAt).toBe(iso(clock));
    expect(await archiveSettledPipelines(clock)).toBe(0);
    await pass();
    await pass();
    expect(writes).toEqual(draft ? ["ready", "merge"] : ["merge"]);
    expect(loadPipelines().find(row => row.id === successor.id)?.merge?.state).toBe("merged");
    if (change === "a manual reference") {
      expect(loadPipelines().find(row => row.id === "reference")).toMatchObject({ state: "draft", mergeHeldBy: "creator" });
    }
  });
}

test("delivery takeover withdraws the old queue entry in the ownership transaction", async () => {
  savePipelines([]);
  const target = { repository: PROJECT, remote: `https://github.com/${REPO}.git`, branch: "refs/heads/takeover", pr: 7 };
  const original = claimedLane("takeover-original", target);
  savePipelines([original]);
  const ports = productionAutoMergePorts({ now: () => T0, loadPipelines, cachedState: () => null,
    pullRequestOf: () => ({ repository: REPO, number: 7 }),
    setting: () => ({ enabled: true, changedAt: iso(T0 - 7_200_000), changedBy: "operator" }), log: () => undefined,
    run: async () => { throw new Error("fixture does not read the forge"); } });
  await sweepAutoMerge(ports);
  const old = loadPipelines()[0]!;
  const successor = buildPipeline({ id: "takeover-successor", task: old.task, project: PROJECT, repoDir: old.repoDir,
    stages: old.stages, srcPath: null, srcConversationId: null, now: iso(T0) });
  successor.delivery = { ...old.delivery!, disposition: "comparison", journal: [] };
  savePipelines([old, successor]);
  const before = loadPipelines();
  const refused = await takeoverPipelineDelivery(successor.id, old.id, old.delivery!.epoch + 1, "replace delivery", null);
  expect(refused.status).toBe(409);
  expect(loadPipelines()).toEqual(before);
  const result = await takeoverPipelineDelivery(successor.id, old.id, old.delivery!.epoch, "replace delivery", null);
  expect(result.error).toBeUndefined();
  expect(loadPipelines().find(row => row.id === old.id)).toMatchObject({
    delivery: { active: false, publish: "disabled" },
    merge: { state: "cancelled", reason: `Merge superseded by delivery owner ${successor.id}`, nextReadAt: null },
  });
  expect(loadPipelines().find(row => row.id === successor.id)!.delivery).toMatchObject({ active: true, ownerId: successor.id, epoch: old.delivery!.epoch + 1 });
});
