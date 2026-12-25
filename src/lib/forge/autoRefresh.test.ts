import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CreatePipelineRequest, Pipeline, PipelineMerge } from "@/lib/pipelines/types";
import type { PullRequestState } from "./workLinks";
import type { RefreshOptions } from "./autoRefresh";
import type { BaseUpdatePush, BaseUpdateRequest } from "./baseUpdate";
import { createHash } from "node:crypto";
import type { MergeOnReviewSetting } from "@/lib/projects/settings";
import { COMMIT_ACCOUNT_REFUSAL } from "@/lib/git/forgeCommitAccount";
import { seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";

/* The merge runner (#2187 §4.3-§4.4) against a fake `gh` and clock: invented
   repositories, heads and checks, no network. The stores resolve their state
   directory at import, so a sandbox is pinned before the first store read. */
const sandbox = process.env.REFRESH_LIFECYCLE_STATE ?? fs.mkdtempSync(path.join(os.tmpdir(), "llv-auto-refresh-"));
fs.mkdirSync(sandbox, { recursive: true });
seedForgeCommitAccount(sandbox);
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;

const {
  MERGE_POLL_MS, MERGE_SETTLE_MS, MERGE_WAIT_LIMIT_MS, MERGE_REASONS, lanePullRequest, resetAutoMergeForTests, sweepAutoMerge, sweepTaskFinishes,
} = await import("./autoMerge");
const { ForgeAppWriteRefused } = await import("./appWrite");
const { BaseUpdateError } = await import("./baseUpdate");
const { checkFailedReason } = await import("./mergeReasons");
const { isPipelineMerge } = await import("@/lib/pipelines/storedRecord");

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  if (!process.env.REFRESH_LIFECYCLE_STATE) fs.rmSync(sandbox, { recursive: true, force: true });
});

const REPO = "acme/widgets";
const T0 = Date.parse("2026-09-25T10:00:00Z");
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const MAIN_1 = "1".repeat(40);
const MAIN_2 = "2".repeat(40);
const iso = (ms: number) => new Date(ms).toISOString();

const BUILDER = { engine: "claude", model: null, effort: null, roleId: null, access: "read-write", promptScaffold: null };
const REVIEWER = { ...BUILDER, access: "read-only" };

type Attempt = { n: number; state: string; budgetSpent?: boolean; activatedBy?: unknown };

function lane(id: string, extra: { closedAt?: number; reviews?: Attempt[]; builds?: Attempt[]; stages?: unknown[]; acceptances?: unknown[]; head?: string } = {}): Pipeline {
  return {
    id,
    project: "repo-fixture",
    task: `lane ${id}`,
    taskIds: [],
    state: "completed",
    closedAt: iso(extra.closedAt ?? T0 - 1_000),
    hiddenAt: null,
    createdAt: iso(T0 - 3_600_000),
    lastPassedCommit: extra.head ?? HEAD_A,
    stages: extra.stages ?? [
      { id: "build", kind: "run", prompt: "build", next: "review", onFail: null, effectiveRole: BUILDER },
      { id: "review", kind: "run", prompt: "review", next: null, onFail: { to: "build", maxRounds: 2 }, effectiveRole: REVIEWER },
    ],
    runs: [
      { stageId: "build", attempts: (extra.builds ?? [{ n: 1, state: "passed" }]).map((attempt) => ({ effectiveRole: BUILDER, ...attempt })) },
      { stageId: "review", attempts: (extra.reviews ?? [{ n: 1, state: "passed" }]).map((attempt) => ({ effectiveRole: REVIEWER, ...attempt })) },
    ],
    reviewAcceptances: extra.acceptances ?? [],
  } as unknown as Pipeline;
}

type Check = { name: string; status?: string; conclusion?: string; startedAt?: string };
type PullRequest = {
  number: number;
  state: string;
  head: string;
  base: string;
  mergeable: string | null;
  mergeStateStatus: string;
  checks: Check[];
  isDraft?: boolean;
  reviewDecision?: string;
  /** The head branch GitHub names, and whether it lives in a fork. */
  branch?: string;
  fork?: boolean;
};

const green = (name: string): Check => ({ name, status: "COMPLETED", conclusion: "SUCCESS" });
const red = (name: string): Check => ({ name, status: "COMPLETED", conclusion: "FAILURE" });

/** A fake GitHub: pull requests, commits, the base's required contexts, and
    strict-base changes and owned refresh delivery; GitHub updates are refused. */
function harness(options: { setting?: Partial<MergeOnReviewSetting>; required?: string[]; lanes: Pipeline[]; prs: PullRequest[]; tasks?: string[]; strict?: boolean; mergeBase?: string }) {
  let clock = T0;
  let mergeBase = options.mergeBase;
  const logs: string[] = [];
  const calls: string[][] = [];
  const pipelines = new Map(options.lanes.map((pipeline) => [pipeline.id, structuredClone(pipeline)]));
  const prs = new Map(options.prs.map((pr) => [pr.number, pr]));
  const prOf = new Map(options.lanes.map((pipeline, index) => [pipeline.id, options.prs[index]!.number]));
  const commits = new Map<string, { parents: string[]; committer: string; identity?: { name: string; email: string } }>();
  const tasks = new Map((options.tasks ?? []).map((id) => [id, "assigned"]));
  let setting: MergeOnReviewSetting = { enabled: true, changedAt: iso(T0 - 3_600_000), changedBy: "operator", ...options.setting };
  let mergeRefusal: string | null = null;
  let baseTip = MAIN_1;
  let cached: PullRequestState | null = null;
  let createMode: "ok" | "throw" | "lost" | "refuse" = "ok";
  const creates: Array<{ request: unknown; options: unknown }> = [];
  const byKey = new Map([...pipelines.values()].filter(pipeline => pipeline.creationRequest)
    .map(pipeline => [pipeline.creationRequest!.key, pipeline]));
  const fail = (stderr: string) => Object.assign(new Error("Command failed: gh"), { stderr });

  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      const pr = prs.get(Number(args[2]))!;
      return JSON.stringify({
        state: pr.state,
        isDraft: pr.isDraft ?? false,
        headRefOid: pr.head,
        baseRefName: pr.base,
        mergeable: pr.mergeable,
        mergeStateStatus: pr.mergeStateStatus,
        reviewDecision: pr.reviewDecision ?? "",
        mergeCommit: pr.state === "MERGED" ? { oid: "f".repeat(40) } : null,
        mergedAt: pr.state === "MERGED" ? iso(clock) : null,
        ...(pr.branch ? { headRefName: pr.branch, isCrossRepository: pr.fork ?? false } : {}),
        statusCheckRollup: pr.checks.map((check) => ({
          __typename: "CheckRun",
          name: check.name,
          status: check.status ?? "COMPLETED",
          conclusion: check.conclusion ?? "SUCCESS",
          startedAt: check.startedAt ?? iso(T0),
          completedAt: "0001-01-01T00:00:00Z",
          workflowName: "ci",
        })),
      });
    }
    if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) return "";
    if (args[0] === "api" && /\/pulls\/\d+\/reviews/.test(args[1] ?? "")) return "";
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/rules/branches/`)) return "[]";
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/compare/`)) return mergeBase ?? baseTip;
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/branches/`)) {
      return args.at(-1) === ".commit.sha" ? baseTip : JSON.stringify((options.required ?? ["ci"]).map(context => ({ context, app_id: null })));
    }
    if (args[0] === "repo" && args[1] === "view") return JSON.stringify({ squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true });
    if (args[0] === "api" && args[1] === "-X" && args[2] === "PUT") throw new Error("GitHub update-branch is forbidden");
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/commits/`)) {
      const sha = args[1].split("/").at(-1)!;
      return JSON.stringify(commits.get(sha) ?? { parents: [], committer: "someone" });
    }
    if (args[0] === "pr" && args[1] === "merge") {
      const pr = prs.get(Number(args[2]))!;
      if (mergeRefusal) throw fail(mergeRefusal);
      const match = args[args.indexOf("--match-head-commit") + 1];
      if (match !== pr.head) throw fail("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)");
      pr.state = "MERGED";
      if (options.strict) {
        baseTip = MAIN_2;
        for (const peer of prs.values()) if (peer.state === "OPEN") peer.mergeStateStatus = "BEHIND";
      }
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };

  const writes: Array<{ args: string[]; repository: string }> = [];
  let writeRefusal: string | null = null;
  const ports = {
    log: (message: string) => { logs.push(message); },
    now: () => clock,
    activeSeat: async () => ({ srcPath: null, srcConversationId: "seat-one" }),
    startRefresh: async (request: CreatePipelineRequest, options: RefreshOptions) => {
      creates.push({ request, options });
      if (createMode === "throw") throw new Error("store busy");
      if (createMode === "refuse") return { error: "target already owned", status: 409 };
      let refreshed = byKey.get(options.creationRequest.key);
      if (!refreshed) {
        refreshed = lane(`refresh-${byKey.size + 1}`);
        refreshed.state = "running";
        refreshed.stages = request.stages.map(stage => ({ ...stage,
          effectiveRole: stage.id === "review" ? REVIEWER : BUILDER })) as Pipeline["stages"];
        refreshed.runs = refreshed.stages.map(stage => ({ stageId: stage.id, attempts: stage.id === "fix" ? []
          : [{ n: 1, state: stage.id === "refresh" ? "running" : "passed", effectiveRole: stage.effectiveRole }] })) as Pipeline["runs"];
        refreshed.cursor = { stageId: "refresh", state: "running", input: null, activatedBy: null };
        refreshed.taskIds = request.taskIds ?? [];
        refreshed.delivery = { ...structuredClone(optionsLaneDelivery), active: true, ownerId: refreshed.id,
          target: { ...optionsLaneDelivery.target, ...request.delivery, branch: request.delivery!.branch } };
        refreshed.refreshOf = { pipelineId: options.refreshOf.pipelineId, base: options.refreshOf.base };
        refreshed.creationRequest = structuredClone(options.creationRequest);
        refreshed.srcConversationId = options.refreshOf.lineage.srcConversationId;
        byKey.set(options.creationRequest.key, refreshed);
        pipelines.set(refreshed.id, refreshed);
      }
      if (createMode === "lost") throw new Error("answer lost");
      return { pipeline: structuredClone(refreshed) };
    },
    run,
    write: async (args: string[], repository: string) => {
      writes.push({ args, repository });
      if (writeRefusal) throw new ForgeAppWriteRefused(writeRefusal);
      return run(args);
    },
    loadPipelines: () => [...pipelines.values()].map((pipeline) => structuredClone(pipeline)),
    loadRefreshByKey: (key: string) => byKey.get(key) ?? null,
    mutate: async (id: string, change: (pipeline: Pipeline) => boolean) => {
      const pipeline = pipelines.get(id);
      if (!pipeline) return false;
      const draft = structuredClone(pipeline);
      if (!change(draft)) return false;
      pipelines.set(id, draft);
      return true;
    },
    setting: () => setting,
    pullRequestOf: (pipeline: Pipeline) => lanePullRequest(pipeline) ?? (prOf.has(pipeline.id) ? { repository: REPO, number: prOf.get(pipeline.id)! } : null),
    cachedState: () => cached,
    finishTask: (taskId: string) => {
      if (!tasks.has(taskId)) return "missing" as const;
      if (tasks.get(taskId) === "done") return "already-done" as const;
      tasks.set(taskId, "done");
      return "moved" as const;
    },
  };

  return {
    enableIntegration: () => {
      Object.assign(ports, { startIntegration: async (expected: Pipeline) => {
        const { admitIntegration } = await import("@/lib/pipelines/integration");
        const { integrationStages } = await import("./autoRefresh");
        const current = pipelines.get(expected.id)!;
        const stages = integrationStages(expected).map(s => ({ ...s, effectiveRole: s.id === "integration-review" ? REVIEWER : BUILDER })) as Pipeline["stages"];
        const error = admitIntegration(current, expected, stages, iso(clock));
        return error ? { error } : { pipeline: structuredClone(current) };
      } });
    },
    creates,
    byKey,
    ports,
    setCached: (value: PullRequestState | null) => { cached = value; },
    setBase: (value: string) => { baseTip = value; },
    setMergeBase: (value: string) => { mergeBase = value; },
    logs,
    setCreateMode: (value: typeof createMode) => { createMode = value; },
    add: (value: Pipeline) => { pipelines.set(value.id, value); },
    remove: (id: string) => { pipelines.delete(id); },
    calls,
    prs,
    commits,
    merge: (id: string): PipelineMerge | undefined => pipelines.get(id)?.merge,
    pipeline: (id: string) => pipelines.get(id)!,
    taskStatus: (id: string) => tasks.get(id),
    setSetting: (next: Partial<MergeOnReviewSetting>) => { setting = { ...setting, ...next }; },
    refuseMerges: (message: string) => { mergeRefusal = message; },
    /** Every call that went through the App write seam, and how to refuse them. */
    writes,
    refuseAppWrites: (message: string | null) => { writeRefusal = message; },
    merges: () => calls.filter((args) => args[0] === "pr" && args[1] === "merge"),
    updates: () => calls.filter((args) => args[0] === "api" && args[2] === "PUT"),
    sweep: async () => sweepAutoMerge(ports),
    sweepFinishes: async () => sweepTaskFinishes(ports),
    /** Sweeps once per poll interval until `until` (ms after now), or until `stop`. */
    async run(forMs: number, stop: () => boolean = () => false) {
      const end = clock + forMs;
      while (clock <= end) {
        await sweepAutoMerge(ports);
        if (stop()) return;
        clock += MERGE_POLL_MS;
      }
    },
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
  };
}

const openPr = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({
  number, state: "OPEN", head: HEAD_A, base: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: [green("ci")], ...extra,
});


const optionsLaneDelivery = {
  target: { repository: "repo-fixture", remote: "https://github.com/acme/widgets.git", branch: "refs/heads/topic", pr: 11 },
  disposition: "owner" as const, publish: "disabled" as const, active: false, ownerId: "finished", epoch: 1, journal: [],
};
function finished() {
  const value = lane("finished");
  value.repoDir = "/fixture/repository";
  value.baseBranch = "main";
  value.taskIds = ["task-one"];
  value.finishesTaskIds = ["task-one"];
  value.delivery = structuredClone(optionsLaneDelivery);
  return value;
}
const conflicting = () => openPr(11, { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" });
beforeEach(() => resetAutoMergeForTests());

test("optional failures neither refresh nor block a reviewed PR", async () => {
  const h = harness({ required: ["ci"], mergeBase: MAIN_1, lanes: [finished()],
    prs: [openPr(11, { checks: [green("ci"), red("optional-audit")], mergeStateStatus: "UNSTABLE" })] });
  h.setBase(MAIN_2);
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "merged", optionalFailedChecks: ["optional-audit"] });
  expect(h.creates).toEqual([]);
  expect(h.merges()).toHaveLength(1);
  expect(h.calls.some(args => args[1]?.includes("/compare/"))).toBe(false);
});

test("a red check on a head containing current main keeps its failure reason", async () => {
  const h = harness({ required: ["optional-audit"], lanes: [finished()], prs: [openPr(11, { checks: [red("optional-audit")] })] });
  await h.sweep();
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: 'check "optional-audit" failed' });
  expect(h.creates).toEqual([]);
  expect(h.writes).toEqual([]);
});

test("a second evaluation of the same red head and main reuses the persisted refresh", async () => {
  if (process.env.REFRESH_RESTART_FIXTURE) {
    const stored = JSON.parse(fs.readFileSync(process.env.REFRESH_RESTART_FIXTURE, "utf8")) as { lanes: Pipeline[]; pr: PullRequest };
    const restarted = harness({ mergeBase: MAIN_1, lanes: stored.lanes, prs: stored.lanes.map(() => stored.pr) });
    restarted.setBase(MAIN_2);
    await restarted.run(10 * MERGE_POLL_MS);
    expect(restarted.merge("finished")!.refresh).toEqual(stored.lanes.find(lane => lane.id === "finished")!.merge!.refresh);
    expect(restarted.creates).toEqual([]);
    expect(restarted.writes).toEqual([]);
    return;
  }
  const h = harness({ mergeBase: MAIN_1, lanes: [finished()], prs: [openPr(11, { checks: [red("ci")] })] });
  h.setBase(MAIN_2);
  await h.sweep();
  const reservation = structuredClone(h.merge("finished")?.refresh);
  expect(reservation).toMatchObject({ base: MAIN_2, head: HEAD_A, pipelineId: "refresh-1" });
  resetAutoMergeForTests();
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("finished")!.refresh).toEqual(reservation);
  expect(h.creates).toHaveLength(1);
  expect(h.writes).toEqual([]);
  const fixture = path.join(sandbox, "refresh-restart.json");
  fs.writeFileSync(fixture, JSON.stringify({ lanes: h.ports.loadPipelines(), pr: h.prs.get(11) }));
  const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", "^a second evaluation of the same red head and main reuses the persisted refresh$"], {
    env: { ...process.env, REFRESH_RESTART_FIXTURE: fixture }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
});

test("a green PR behind main merges under soft protection without refreshing", async () => {
  const h = harness({ required: ["ci"], mergeBase: MAIN_1, lanes: [finished()], prs: [openPr(11)] });
  h.setBase(MAIN_2);
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "merged", by: "auto-merge" });
  expect(h.creates).toEqual([]);
  expect(h.merges()).toHaveLength(1);
  expect(h.calls.some(args => args[1]?.includes("/compare/"))).toBe(false);
});

test.each(["retry", "archive"] as const)("the durable refresh bound survives %s and a process restart", async mode => {
  const name = `the durable refresh bound survives ${mode} and a process restart`;
  if (!process.env.REFRESH_LIFECYCLE_PHASE) {
    const root = path.join(sandbox, `lifecycle-${mode}`);
    for (const phase of ["prepare", "verify"]) {
      const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", `^${name}$`], {
        env: { ...process.env, REFRESH_LIFECYCLE_PHASE: phase, REFRESH_LIFECYCLE_STATE: root },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(exit, `${phase}: ${out}\n${err}`).toBe(0);
    }
    return;
  }
  const store = await import("@/lib/pipelines/store");
  const { productionAutoMergePorts } = await import("./autoMerge");
  const { mergeOnReviewSetting, setMergeOnReview } = await import("@/lib/projects/settings");
  const makeLane = (id: string) => {
    const source = finished();
    const value = store.buildPipeline({ id, task: "Refresh bound", project: source.project, repoDir: source.repoDir,
      stages: source.stages, srcPath: null, srcConversationId: null, now: iso(T0), state: "draft" });
    Object.assign(value, { state: "completed", cursor: null, closedAt: iso(T0), lastPassedCommit: HEAD_A,
      delivery: { ...structuredClone(optionsLaneDelivery), ownerId: id } });
    for (const run of value.runs) run.attempts = [{
      n: 1, state: "passed", effectiveRole: run.stageId === "review" ? REVIEWER : BUILDER,
      launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
      startedAt: iso(T0), completedAt: iso(T0), output: null, verdict: { status: "pass" }, error: null,
    } as Pipeline["runs"][number]["attempts"][number]];
    return value;
  };
  const h = harness({ required: ["ci", "optional-audit"], lanes: [finished()], mergeBase: MAIN_1,
    prs: [openPr(11, { checks: [green("ci"), red("optional-audit")] })] });
  h.setBase(MAIN_2);
  let starts = 0;
  const ports = productionAutoMergePorts({
    loadPipelines: store.loadPipelinesForList, now: () => T0, run: h.ports.run,
    setting: mergeOnReviewSetting, activeSeat: async () => null,
    write: async () => { throw new Error("unexpected forge write"); },
    startRefresh: async (_request, options) => {
      starts++;
      const child = makeLane(`child-${process.env.REFRESH_LIFECYCLE_PHASE}-${starts}`);
      child.state = "closed";
      child.creationRequest = options.creationRequest;
      child.refreshOf = { pipelineId: options.refreshOf.pipelineId, base: options.refreshOf.base };
      store.savePipelines([...store.loadPipelines(), child]);
      return { pipeline: child };
    },
  });
  if (process.env.REFRESH_LIFECYCLE_PHASE === "prepare") {
    setMergeOnReview("repo-fixture", true, "operator", iso(T0 - 3_600_000));
    store.savePipelines([makeLane("original")]);
    await sweepAutoMerge(ports);
    expect(starts).toBe(1);
    expect(store.loadPipelines().find(p => p.id === "original")!.merge!.refresh).toMatchObject({
      base: MAIN_2, head: HEAD_A, pipelineId: "child-prepare-1",
    });
    if (mode === "retry") {
      const { patchPipeline } = await import("@/lib/pipelines/engine");
      const retried = await patchPipeline("original", { action: "retry-merge" });
      expect("pipeline" in retried).toBe(true);
      expect(store.loadPipelines().find(p => p.id === "original")!.merge!.refresh).toBeUndefined();
    } else {
      expect(await store.archiveSettledPipelines(T0 + 4 * 24 * 60 * 60_000)).toBe(2);
      expect(store.loadPipelinesForList()).toHaveLength(0);
      store.savePipelines([makeLane("next")]);
    }
    return;
  }
  const carrier = mode === "retry" ? "original" : "next";
  await sweepAutoMerge(ports);
  expect(starts).toBe(0);
  expect(store.loadPipelines().find(p => p.id === carrier)!.merge).toMatchObject({
    state: "blocked", reason: 'check "optional-audit" failed',
  });
  // The same immutable child receipt must not consume a newer main's tuple.
  h.setBase("3".repeat(40));
  const { patchPipeline } = await import("@/lib/pipelines/engine");
  const retried = await patchPipeline(carrier, { action: "retry-merge" });
  expect("pipeline" in retried).toBe(true);
  await sweepAutoMerge(ports);
  expect(starts).toBe(1);
  expect(store.loadPipelines().find(p => p.id === carrier)!.merge!.refresh).toMatchObject({ base: "3".repeat(40), head: HEAD_A });
});

test("completed lanes on one PR share the refresh bound across a process restart", async () => {
  const verifyBound = async (h: ReturnType<typeof harness>, existingCreations: number) => {
    await h.run(10 * MERGE_POLL_MS);
    expect(h.creates).toHaveLength(existingCreations);
    expect(h.merge("second")).toMatchObject({ state: "blocked", reason: 'check "ci" failed' });
    expect(h.merge("second")!.refresh).toBeUndefined();
    expect(h.writes).toEqual([]);

    // Retry the stopped carrier after a genuinely new main revision arrives.
    h.setBase("3".repeat(40));
    Object.assign(h.merge("second")!, { state: "queued", attempts: 1, reason: null, blockedAt: null,
      readFailures: 0, nextReadAt: null, head: null, headSeenAt: null, lastChecks: null, updatedAt: iso(h.now()) });
    await h.sweep();
    expect(h.creates).toHaveLength(existingCreations + 1);
    expect(h.merge("second")).toMatchObject({ state: "refreshing", refresh: { base: "3".repeat(40), head: HEAD_A, pipelineId: "refresh-2" } });
    expect(h.writes).toEqual([]);
  };
  if (process.env.SHARED_REFRESH_RESTART_FIXTURE) {
    const stored = JSON.parse(fs.readFileSync(process.env.SHARED_REFRESH_RESTART_FIXTURE, "utf8")) as { lanes: Pipeline[]; pr: PullRequest };
    const h = harness({ mergeBase: MAIN_1, lanes: stored.lanes, prs: stored.lanes.map(() => stored.pr) });
    h.setBase(MAIN_2);
    await verifyBound(h, 0);
    return;
  }
  const second = finished();
  second.id = "second";
  second.delivery!.ownerId = second.id;
  const pr = conflicting();
  pr.checks = [red("ci")];
  const h = harness({ mergeBase: MAIN_1, lanes: [finished(), second], prs: [pr, pr] });
  h.setBase(MAIN_2);
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  expect(h.merge("finished")!.refresh).toMatchObject({ base: MAIN_2, head: HEAD_A });
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  Object.assign(pr, { mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });

  const fixture = path.join(sandbox, "shared-refresh-restart.json");
  fs.writeFileSync(fixture, JSON.stringify({ lanes: h.ports.loadPipelines(), pr }));
  const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern",
    "^completed lanes on one PR share the refresh bound across a process restart$"], {
    env: { ...process.env, SHARED_REFRESH_RESTART_FIXTURE: fixture }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
  resetAutoMergeForTests();
  await verifyBound(h, 1);
});

test.each(["same", "repository", "PR", "head", "base"] as const)("an immutable refresh receipt distinguishes the %s tuple", async difference => {
  const h = harness({ mergeBase: MAIN_1, lanes: [finished()], prs: [conflicting()] });
  h.setBase(MAIN_2);
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  for (const id of ["finished", "refresh-1"]) {
    Object.assign(h.pipeline(id), { state: "closed", hiddenAt: iso(T0) });
    h.pipeline(id).delivery!.active = false;
  }
  const previous = h.merge("finished")!;
  if (difference === "repository") previous.repository = "acme/other";
  if (difference === "PR") previous.prNumber = 12;
  if (difference === "head") previous.refresh!.head = "b".repeat(40);
  if (difference === "base") previous.refresh!.base = "3".repeat(40);
  // Seed a child for the chosen tuple, then drop the mutable parent evidence.
  const { refreshReservation } = await import("./autoRefresh");
  const receipt = h.pipeline("refresh-1");
  const reservation = refreshReservation(h.pipeline("finished"), previous.refresh!.base, previous.refresh!.head, T0, "main");
  receipt.creationRequest = { key: reservation.key, digest: reservation.digest };
  h.byKey.clear();
  h.byKey.set(reservation.key, receipt);
  delete previous.refresh;
  const next = finished();
  next.id = "next";
  next.delivery!.ownerId = next.id;
  h.add(next);
  Object.assign(h.prs.get(11)!, { mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", checks: [red("ci")] });
  await h.sweep();
  expect(h.creates).toHaveLength(difference === "same" ? 1 : 2);
  expect(h.merge("next")!.state).toBe(difference === "same" ? "blocked" : "refreshing");
  expect(h.writes).toEqual([]);
});

test.each([
  ["base read", "carrier"], ["comparison", "carrier"], ["reservation", "carrier"],
  ["base read", "child"], ["comparison", "child"], ["reservation", "child"],
] as const)("a matching reservation arriving during %s on the %s prevents another refresh", async (seam, evidence) => {
  const prior = harness({ lanes: [finished()], prs: [conflicting()] });
  prior.setBase(MAIN_2);
  await prior.sweep();
  const reserved = structuredClone(prior.pipeline("finished"));
  Object.assign(reserved, { id: "previous", state: "closed", hiddenAt: iso(T0) });
  const h = harness({ mergeBase: MAIN_1, lanes: [finished()], prs: [openPr(11, { checks: [red("ci")] })] });
  h.setBase(MAIN_2);
  const insert = () => {
    if (evidence === "carrier") h.add(reserved);
    else {
      const child = prior.pipeline("refresh-1");
      h.byKey.set(child.creationRequest!.key, child);
    }
  };
  const run = h.ports.run;
  let compared = false;
  h.ports.run = async args => {
    const raw = await run(args);
    if (seam === "base read" && args.at(-1) === ".commit.sha") insert();
    if (args[1]?.includes("/compare/")) {
      compared = true;
      if (seam === "comparison") insert();
    }
    return raw;
  };
  const mutate = h.ports.mutate;
  h.ports.mutate = async (id, change) => {
    if (compared && seam === "reservation") insert();
    return mutate(id, change);
  };
  await h.sweep();
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: 'check "ci" failed' });
  expect(h.merge("finished")!.refresh).toBeUndefined();
  expect(h.creates).toEqual([]);
  expect(h.writes).toEqual([]);
});

test("an unavailable refresh receipt lookup starts no work and takes the bounded read-failure path", async () => {
  const h = harness({ mergeBase: MAIN_1, lanes: [finished()], prs: [openPr(11, { checks: [red("ci")] })] });
  h.setBase(MAIN_2);
  h.ports.loadRefreshByKey = () => { throw new Error("receipt lookup unavailable"); };
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: expect.stringMatching(/^GitHub read .*:/), readFailures: 3 });
  expect(h.merge("finished")!.refresh).toBeUndefined();
  expect(h.creates).toEqual([]);
  expect(h.writes).toEqual([]);
});

test.each(["unreadable", "malformed"])("a %s ancestry comparison takes the bounded read-failure path", async mode => {
  const h = harness({ lanes: [finished()], prs: [openPr(11, { checks: [red("ci")] })] });
  const run = h.ports.run;
  h.ports.run = async args => {
    const raw = await run(args);
    if (!args[1]?.includes("/compare/")) return raw;
    if (mode === "unreadable") throw new Error("comparison unavailable");
    return "null";
  };
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: expect.stringMatching(/^GitHub read .*:/), readFailures: 3 });
  expect(h.creates).toEqual([]);
  expect(h.writes).toEqual([]);
});

test.each(["base read", "comparison", "reservation"])("a red-check refresh rechecks admission after %s", async seam => {
  const h = harness({ mergeBase: MAIN_1, lanes: [finished()], prs: [openPr(11, { checks: [red("ci")] })] });
  h.setBase(MAIN_2);
  const run = h.ports.run;
  let compared = false;
  h.ports.run = async args => {
    const raw = await run(args);
    if (seam === "base read" && args.at(-1) === ".commit.sha") h.setSetting({ enabled: false });
    if (args[1]?.includes("/compare/")) {
      compared = true;
      if (seam === "comparison") h.pipeline("finished").delivery!.active = true;
    }
    return raw;
  };
  const mutate = h.ports.mutate;
  h.ports.mutate = async (id, change) => {
    if (compared && seam === "reservation") h.pipeline("finished").runs[1]!.attempts[0]!.state = "failed";
    return mutate(id, change);
  };
  await h.sweep();
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: 'check "ci" failed' });
  expect(h.creates).toEqual([]);
  expect(h.writes).toEqual([]);
});

test("a red refresh head missing the base it already tried blocks without another refresh", async () => {
  const value = finished();
  value.refreshOf = { pipelineId: "original", base: MAIN_2 };
  const h = harness({ mergeBase: MAIN_1, lanes: [value], prs: [openPr(11, { checks: [red("ci")] })] });
  h.setBase(MAIN_2);
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: 'check "ci" failed' });
  expect(h.creates).toEqual([]);
  expect(h.writes).toEqual([]);
});

test("red checks behind main refresh only the first queued PR", async () => {
  const first = finished();
  const second = finished();
  second.id = "second";
  second.closedAt = iso(T0);
  second.delivery!.target.branch = "refs/heads/second";
  second.delivery!.target.pr = 22;
  second.delivery!.ownerId = second.id;
  const h = harness({ mergeBase: MAIN_1, lanes: [first, second],
    prs: [openPr(11, { checks: [red("ci")] }), openPr(22, { checks: [red("ci")] })] });
  h.setBase(MAIN_2);
  await h.run(10 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(1);
  expect((h.creates[0]!.request as CreatePipelineRequest).delivery?.pr).toBe(11);
  expect(h.merge("second")).toMatchObject({ state: "checking", head: HEAD_A,
    reason: 'check "ci" failed; waiting for repository capacity held by refresh refresh-1' });
  expect(new Set(h.calls.filter(args => args[0] === "pr" && args[1] === "view").map(args => args[2]))).toEqual(new Set(["11", "22"]));
  expect(h.writes).toEqual([]);
});

test("one conflict starts one visible refresh on the same task and delivery, without a forge write", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.run(30 * 60_000);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("finished")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-1", base: MAIN_1, head: HEAD_A, attempt: 0 } });
  expect(h.creates[0]).toMatchObject({
    request: { taskIds: ["task-one"], finishesTask: ["task-one"], delivery: { branch: "refs/heads/topic", pr: 11 }, publication: "remote-branch", autoStart: true,
      stages: [
        { id: "refresh", role: { roleId: "merger" }, next: "review", onFail: null },
        { id: "review", role: { roleId: "reviewer" }, next: null, onFail: { to: "fix", maxRounds: 1, onExhausted: "advance" } },
        { id: "fix", role: { roleId: "merger" }, next: "review" },
      ] },
    options: { creationRequest: { key: expect.stringMatching(/^auto-refresh:[0-9a-f]{64}$/) }, refreshOf: { pipelineId: "finished", base: MAIN_1, lineage: { srcConversationId: "seat-one" } } },
  });
  expect(h.writes).toHaveLength(0);
});


test.each([false, true])("a spent budget's final passed fix can enter the merge queue and refresh (terminal: %s)", async terminal => {
  const value = finished();
  if (!terminal) {
    value.stages[1]!.next = "ship";
    value.stages.push({ ...value.stages[0]!, id: "ship", next: null });
    value.runs.push({ stageId: "ship", attempts: [{ ...value.runs[0]!.attempts[0]! }] });
  }
  value.runs[1]!.attempts[0]!.state = "failed";
  value.runs[1]!.attempts[0]!.budgetSpent = true;
  value.runs[0]!.attempts[0]!.activatedBy = { edge: "fail", budgetSpent: true, stageId: "review", attempt: 1 };
  const h = harness({ lanes: [value], prs: [conflicting()] });
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  expect(h.merge("finished")?.state).toBe("refreshing");
  expect(h.writes).toHaveLength(0);
});

test("a second base movement during integration reuses the original delivery owner", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  h.enableIntegration();
  await h.sweep();
  const firstEpoch = h.pipeline("finished").delivery!.epoch;
  h.setBase(MAIN_2);
  await h.run(5 * 60_000);
  expect(h.pipeline("finished").delivery!.epoch).toBe(firstEpoch);
  completeIntegration(h, "finished", HEAD_B);
  h.prs.get(11)!.head = HEAD_B;
  await h.sweep();
  await h.sweep();
  expect(h.ports.loadPipelines()).toHaveLength(1);
  expect(h.pipeline("finished").delivery).toMatchObject({ active: true, ownerId: "finished", epoch: firstEpoch + 1 });
  expect(h.merge("finished")?.integration).toMatchObject({ outcomeId: "finished", desiredBase: MAIN_2, cycles: 2 });
  const finalHead = "c".repeat(40);
  completeIntegration(h, "finished", finalHead);
  Object.assign(h.prs.get(11)!, openPr(11, { head: finalHead }));
  await h.run(8 * MERGE_POLL_MS, () => h.merge("finished")?.state === "merged");
  await h.sweep();
  expect(h.merge("finished")).toMatchObject({ state: "merged", mergedHead: finalHead,
    integration: { outcomeId: "finished", state: "landed", reviewedHead: finalHead, desiredBase: MAIN_2 } });
  expect(h.merges().map(args => args.at(-1))).toEqual([finalHead]);
  expect(h.ports.loadPipelines().map(p => p.id)).toEqual(["finished"]);
  expect(h.creates).toHaveLength(0);
});

test("legacy refresh ports wait for the running refresh, then start one successor", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  h.setBase(MAIN_2);
  await h.run(5 * 60_000);
  expect(h.creates).toHaveLength(1);
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  await h.sweep();
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect(h.pipeline("refresh-2").refreshOf).toEqual({ pipelineId: "refresh-1", base: MAIN_2 });
  expect(h.writes).toHaveLength(0);
});

test("a refresh conflicting against the same base stops instead of looping", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  expect(h.merge("refresh-1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.refreshSameBase });
});

test("a semantic conflict names its hunk on the successor and keeps the PR open", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  const request = h.creates[0]!.request as CreatePipelineRequest;
  expect(request.stages[0]!.onFail).toBeNull();
  h.pipeline("refresh-1").state = "needs_decision";
  h.pipeline("refresh-1").stateDetail = "src/example.ts:12 @@ -9,6 +9,7 @@ changes either side's behaviour";
  await h.run(30 * 60_000);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: h.pipeline("refresh-1").stateDetail });
  expect(h.pipeline("refresh-1").srcConversationId).toBe("seat-one");
  expect(h.creates).toHaveLength(1);
  expect(h.writes).toHaveLength(0);
});

test("setting off makes no reads or refresh and cancels an existing refresh without interrupting it", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()], setting: { enabled: false } });
  await h.sweep();
  expect(h.calls).toHaveLength(0);
  expect(h.merge("finished")).toBeUndefined();
  expect(h.creates).toHaveLength(0);
  h.setSetting({ enabled: true });
  await h.sweep();
  h.setSetting({ enabled: false });
  await h.sweep();
  expect(h.merge("finished")).toMatchObject({ state: "cancelled", reason: MERGE_REASONS.settingOff });
  expect(h.pipeline("refresh-1").state).toBe("running");
  h.pipeline("refresh-1").state = "completed";
  await h.sweep();
  expect(h.merge("refresh-1")).toBeUndefined();
  expect(h.writes).toHaveLength(0);
});

test.each(["running", "needs_review", "needs_decision"] as const)("a %s lane is left untouched", async (state) => {
  const value = finished();
  value.state = state;
  const h = harness({ lanes: [value], prs: [conflicting()] });
  await h.sweep();
  expect(h.merge("finished")).toBeUndefined();
  expect(h.calls).toHaveLength(0);
  expect(h.creates).toHaveLength(0);
});

test.each(["target", "pr"])("an open lane joined by %s prevents a refresh", async (join) => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  const open = finished();
  open.id = "other";
  open.state = "running";
  if (join === "pr") open.delivery!.target.branch = "refs/heads/other";
  else open.delivery!.target.pr = 12;
  h.add(open);
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.conflict });
});

test.each(["comparison", "multiple PRs"] as const)("a linked %s lane on another branch prevents refresh", async (association) => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  const open = lane("linked-work");
  open.state = "running";
  open.delivery = {
    ...structuredClone(optionsLaneDelivery),
    disposition: association === "comparison" ? "comparison" : "owner",
    active: association !== "comparison",
    target: { ...optionsLaneDelivery.target, branch: "refs/heads/other", pr: undefined },
  };
  open.workLinks = [11, ...(association === "multiple PRs" ? [12] : [])].map((number) => ({
    repository: REPO, number, kind: "pr" as const, addedAt: iso(T0), addedBy: "operator" as const,
  }));
  h.add(open);
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.conflict });
});

test.each(["throw", "lost"] as const)("restart after %s replays one reserved refresh", async (mode) => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  h.setCreateMode(mode);
  await h.sweep();
  const reserved = structuredClone(h.merge("finished")!.refresh!);
  expect(reserved.pipelineId).toBeNull();
  resetAutoMergeForTests();
  h.setCreateMode("ok");
  await h.sweep();
  expect(h.byKey.size).toBe(1);
  expect(h.merge("finished")!.refresh).toEqual({ ...reserved, pipelineId: "refresh-1" });
  expect(h.creates[1]!.options).toEqual(h.creates[0]!.options);
});

test("two concurrent Viewer sweeps reserve and create one refresh", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await Promise.all([sweepAutoMerge(h.ports), sweepAutoMerge({ ...h.ports })]);
  expect(h.byKey.size).toBe(1);
  expect(h.creates).toHaveLength(1);
});

test("refused creation and a closed successor leave a plain stopped reason", async () => {
  const refused = harness({ lanes: [finished()], prs: [conflicting()] });
  refused.setCreateMode("refuse");
  await refused.sweep();
  expect(refused.merge("finished")).toMatchObject({ state: "blocked", reason: "Delegatus could not start the refresh: target already owned" });
  const closed = harness({ lanes: [finished()], prs: [conflicting()] });
  await closed.sweep();
  closed.pipeline("refresh-1").state = "closed";
  await closed.sweep();
  expect(closed.merge("finished")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.refreshClosed });
  expect(refused.writes).toHaveLength(0);
  expect(closed.writes).toHaveLength(0);
});

test.each([false, true])("the successor settles its parent with optional failures=%s", async optional => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  h.prs.get(11)!.mergeStateStatus = "CLEAN";
  h.prs.get(11)!.mergeable = "MERGEABLE";
  if (optional) h.prs.get(11)!.checks = [green("ci"), red("optional-audit")];
  await h.run(6 * 60_000);
  expect(h.merge("refresh-1")).toMatchObject({ state: "merged", by: "auto-merge" });
  expect(h.merge("finished")).toMatchObject({ state: "merged", by: "auto-merge" });
  expect(h.merge("refresh-1")?.optionalFailedChecks).toEqual(optional ? ["optional-audit"] : []);
  expect(h.merge("finished")?.optionalFailedChecks).toEqual(optional ? ["optional-audit"] : []);
  expect(h.merges()).toHaveLength(1);
});

test("a failed successor check never merges red", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  h.prs.get(11)!.mergeStateStatus = "CLEAN";
  h.prs.get(11)!.mergeable = "MERGEABLE";
  h.prs.get(11)!.checks = [red("ci")];
  await h.run(6 * 60_000);
  expect(h.merge("refresh-1")).toMatchObject({ state: "blocked", reason: 'check "ci" failed' });
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: 'check "ci" failed' });
  expect(h.writes).toHaveLength(0);
});

const { laneMergeWord, mergeNeedsYou, mergeReasonText } = await import("@/components/pipelines/pipelineBlockModel");
const { translate } = await import("@/lib/i18n");
test("the refreshing card stays visible without Needs you and new stopped reasons render in both languages", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  expect(laneMergeWord(h.pipeline("finished"))).toBe("updating");
  expect(mergeNeedsYou(h.pipeline("finished"))).toBe(false);
  for (const lang of ["en", "uk"] as const) {
    const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(lang, key, params);
    for (const [reason, key] of [
      [MERGE_REASONS.refreshClosed, "refreshClosed"],
      ["the refresh was closed before the PR merged", "refreshClosed"],
      [MERGE_REASONS.refreshSameBase, "refreshSameBase"],
    ] as const) {
      expect(mergeReasonText(t, reason)).toBe(t(`pipelineBlock.mergeReason.${key}`));
      expect(t(`pipelineBlock.mergeReason.${key}`)).not.toContain("pipelineBlock.");
    }
    expect(mergeReasonText(t, "Delegatus could not start the refresh: target already owned")).toBe(t("pipelineBlock.mergeReason.refusedRefresh", { message: "target already owned" }));
  }
});


test("turning the setting off during the base-tip read admits no refresh", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  const run = h.ports.run;
  h.ports.run = async (args) => {
    const answer = await run(args);
    if (args.at(-1) === ".commit.sha") h.setSetting({ enabled: false });
    return answer;
  };
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.merge("finished")?.state).not.toBe("refreshing");
});

test("a persisted refreshing reservation survives store reload, and malformed metadata is refused", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  const { buildPipeline, savePipelines, loadPipelines } = await import("@/lib/pipelines/store");
  const value = buildPipeline({ id: "persisted", task: "Refresh", project: "fixture", repoDir: "/fixture/repository",
    stages: [{ id: "refresh", kind: "run", prompt: "Merge", next: null, effectiveRole: BUILDER as Pipeline["stages"][number]["effectiveRole"] }],
    srcPath: null, srcConversationId: null, now: iso(T0), state: "draft" });
  value.state = "completed";
  value.cursor = null;
  value.closedAt = iso(T0);
  value.merge = structuredClone(h.merge("finished")!);
  value.refreshOf = { pipelineId: "earlier", base: MAIN_1 };
  savePipelines([value]);
  expect(loadPipelines()[0]!.merge!.refresh).toEqual(value.merge.refresh);
  expect(loadPipelines()[0]!.refreshOf).toEqual(value.refreshOf);
  for (const bad of [{ base: "wrong" }, { baseBranch: "" }, { baseBranch: 7 }, { attempt: -1 }, { digest: "wrong" }, { pipelineId: 7 }]) {
    const invalid = structuredClone(value);
    Object.assign(invalid.merge!.refresh!, bad);
    expect(() => savePipelines([invalid])).toThrow("malformed pipeline record");
  }
});


test("setting cancellation during seat lookup starts no reserved work", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  h.ports.activeSeat = async () => {
    h.setSetting({ enabled: false });
    return { srcPath: null, srcConversationId: "seat-one" };
  };
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  await h.sweep();
  expect(h.merge("finished")).toMatchObject({ state: "cancelled", reason: MERGE_REASONS.settingOff });
});


test.each(["merged", "closed"] as const)("forge cache %s settles a refreshing parent", async (state) => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  h.setCached(state);
  h.prs.get(11)!.state = state.toUpperCase();
  await h.sweep();
  expect(h.merge("finished")).toMatchObject(state === "merged" ? { state: "merged", by: "outside" } : { state: "blocked", reason: MERGE_REASONS.closed });
  expect(h.creates).toHaveLength(1);
  expect(h.writes).toHaveLength(0);
});

test("three failed creates stop with a plain reason and one durable reservation", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  h.setCreateMode("throw");
  await h.run(5 * 60_000);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: "Delegatus could not start the refresh: store busy", refresh: { pipelineId: null } });
  expect(h.creates).toHaveLength(3);
  expect(new Set(h.creates.map(item => (item.options as RefreshOptions).creationRequest.key)).size).toBe(1);
  expect(h.writes).toHaveLength(0);
});

test("an old stopped conflict starts no refresh until an explicit retry", async () => {
  const value = finished();
  delete value.delivery;
  const h = harness({ lanes: [value], prs: [conflicting()] });
  await h.sweep();
  expect(h.merge("finished")?.state).toBe("blocked");
  h.pipeline("finished").delivery = structuredClone(optionsLaneDelivery);
  const calls = h.calls.length;
  await h.run(10 * 60_000);
  expect(h.creates).toHaveLength(0);
  expect(h.calls).toHaveLength(calls);
  const merge = h.pipeline("finished").merge!;
  merge.state = "queued";
  merge.attempts += 1;
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  expect((h.creates[0]!.options as RefreshOptions).creationRequest.key).toMatch(/^auto-refresh:[0-9a-f]{64}$/);
});


test("a completed refresh advances its parent's check state before merging", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  const successor = h.pipeline("refresh-1");
  successor.state = "completed";
  successor.delivery!.active = false;
  successor.lastPassedCommit = "b".repeat(40);
  Object.assign(h.prs.get(11)!, { head: successor.lastPassedCommit, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
  await h.sweep();
  await h.sweep();
  expect(h.merge("finished")?.state).toBe("waiting-checks");
  expect(h.writes).toHaveLength(0);
  await h.run(6 * 60_000);
  expect(h.merge("finished")).toMatchObject({ state: "merged", mergedHead: successor.lastPassedCommit });
  expect(h.merges()).toHaveLength(1);
});


test.each(["main", "release/stable"])("a PR successor names the forge base and its tip as the source, and the delivery branch only as the target", async base => {
  const value = finished();
  value.baseBranch = "topic";
  const h = harness({ lanes: [value], prs: [{ ...conflicting(), base }] });
  await h.sweep();
  const request = h.creates[0]!.request as CreatePipelineRequest;
  expect(h.merge("finished")!.refresh).toMatchObject({ baseBranch: base, base: MAIN_1 });
  expect(request.baseBranch).toBe(base);
  expect(request.delivery?.branch).toBe("refs/heads/topic");
});


test("a reserved refresh replays the same source and target after branch metadata changes", async () => {
  const value = finished();
  value.baseBranch = "topic";
  const h = harness({ lanes: [value], prs: [{ ...conflicting(), base: "release/stable" }] });
  h.setCreateMode("throw");
  await h.sweep();
  const reservation = structuredClone(h.merge("finished")!.refresh!);
  const request = structuredClone(h.creates[0]!.request as CreatePipelineRequest);
  h.pipeline("finished").baseBranch = "another-checkout-base";
  h.prs.get(11)!.base = "another-integration-base";
  h.setBase(MAIN_2);
  h.setCreateMode("ok");
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect(h.creates[1]!.request).toEqual(request);
  expect(h.creates[1]!.options).toEqual(h.creates[0]!.options);
  expect(h.merge("finished")!.refresh).toEqual({ ...reservation, pipelineId: "refresh-1" });
  expect(request.baseBranch).toBe("release/stable");
});

test("a legacy reservation replays with the forge base after a failed creation", async () => {
  const value = finished();
  value.baseBranch = "topic";
  const h = harness({ lanes: [value], prs: [{ ...conflicting(), base: "release/stable" }] });
  h.setCreateMode("throw");
  await h.sweep();
  delete h.pipeline("finished").merge!.refresh!.baseBranch;
  h.setCreateMode("ok");
  await h.sweep();
  expect((h.creates.at(-1)!.request as CreatePipelineRequest).baseBranch).toBe("release/stable");
  expect(h.creates[1]!.options).toEqual(h.creates[0]!.options);
});


test("a missing forge base uses the repository default branch", async () => {
  const value = finished(); value.baseBranch = "topic";
  const h = harness({ lanes: [value], prs: [{ ...conflicting(), base: "" }] });
  const run = h.ports.run;
  h.ports.run = async args => args[0] === "repo" && args.includes("defaultBranchRef") ? "trunk" : run(args);
  await h.sweep();
  expect((h.creates[0]!.request as CreatePipelineRequest).baseBranch).toBe("trunk");
});

test("an inconsistent forge base equal to the delivery branch starts no self-merge", async () => {
  const h = harness({ lanes: [finished()], prs: [{ ...conflicting(), base: "topic" }] });
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.writes).toHaveLength(0);
});


test("progress observed before write admission cannot advance a reopened successor", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  Object.assign(h.prs.get(11)!, { mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
  await h.sweep();
  const mutate = h.ports.mutate;
  h.ports.mutate = async (id, change) => {
    if (id === "finished") h.pipeline("refresh-1").state = "running";
    return mutate(id, change);
  };
  await h.sweep();
  expect(h.merge("finished")?.state).toBe("refreshing");
  expect(h.writes).toHaveLength(0);
});


test("strict protection refreshes the next PR locally and waits for checks on its new head", async () => {
  const first = finished(), second = finished();
  second.id = "second";
  second.closedAt = iso(T0);
  second.delivery!.ownerId = second.id;
  second.delivery!.target = { ...second.delivery!.target, branch: "refs/heads/second", pr: 22 };
  const oldChecks = [green("privacy-tracker-audit"), green("privacy-tracker-audit"), green("typecheck")]
    .map(check => ({ ...check, startedAt: iso(T0 - 7_200_000) }));
  const h = harness({ strict: true, required: ["privacy-tracker-audit", "typecheck"], lanes: [first, second],
    prs: [openPr(11, { checks: structuredClone(oldChecks) }), openPr(22, { checks: structuredClone(oldChecks) })] });
  await h.run(5 * 60_000, () => h.merges().length === 1);
  expect(h.merges().map(args => args[2])).toEqual(["11"]);
  expect(h.prs.get(22)!.mergeStateStatus).toBe("BEHIND");
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  expect(h.merge("second")).toMatchObject({ state: "refreshing", refresh: { base: MAIN_2, head: HEAD_A, pipelineId: "refresh-1" } });
  const request = h.creates[0]!.request as CreatePipelineRequest;
  expect(request.delivery).toMatchObject({ branch: "refs/heads/second", pr: 22 });
  expect(h.updates()).toHaveLength(0);
  const refreshedHead = "b".repeat(40);
  Object.assign(h.pipeline("refresh-1"), { state: "completed", lastPassedCommit: refreshedHead });
  h.pipeline("refresh-1").delivery!.active = false;
  Object.assign(h.prs.get(22)!, { head: refreshedHead, mergeStateStatus: "CLEAN", checks: [] });
  await h.sweep();
  expect(h.merge("refresh-1")).toMatchObject({ state: "waiting-checks", head: refreshedHead, headSeenAt: iso(h.now()) });
  h.advance(3 * 60_000);
  await h.sweep();
  expect(h.merges()).toHaveLength(1);
  h.prs.get(22)!.checks = [green("privacy-tracker-audit"), { name: "privacy-tracker-audit", status: "IN_PROGRESS", conclusion: "" }, green("typecheck")];
  await h.run(2 * MERGE_POLL_MS);
  expect(h.merges()).toHaveLength(1);
  h.prs.get(22)!.checks = structuredClone(oldChecks);
  await h.run(3 * MERGE_POLL_MS, () => h.merges().length === 2);
  expect(h.merges().map(args => [args[2], args.at(-1)])).toEqual([["11", HEAD_A], ["22", refreshedHead]]);
  expect(h.updates()).toHaveLength(0);
  expect(h.writes.every(write => write.args[0] === "pr" && write.args[1] === "merge")).toBe(true);
});

test.each(["missing delivery", "active owner", "disabled", "changed during base read", "retargeted delivery", "review changed", "changed during reservation"])("BEHIND never falls back to update-branch when refresh is %s", async mode => {
  const value = finished();
  if (mode === "missing delivery") delete value.delivery;
  const h = harness({ lanes: [value], prs: [openPr(11, { mergeStateStatus: "BEHIND" })] });
  if (mode === "active owner") {
    const owner = finished(); owner.id = "active"; owner.state = "running"; h.add(owner);
  }
  if (mode === "disabled") delete (h.ports as Partial<typeof h.ports>).startRefresh;
  if (mode === "changed during reservation") {
    const mutate = h.ports.mutate;
    h.ports.mutate = async (id, change) => {
      if (h.merge(id)) h.pipeline(id).delivery!.active = true;
      return mutate(id, change);
    };
  }
  if (["changed during base read", "retargeted delivery", "review changed"].includes(mode)) {
    const run = h.ports.run;
    h.ports.run = async args => {
      const result = await run(args);
      if (args.at(-1) === ".commit.sha") {
        if (mode === "retargeted delivery") h.pipeline("finished").delivery!.target.branch = "refs/heads/changed";
        else if (mode === "review changed") h.pipeline("finished").runs[1]!.attempts[0]!.state = "failed";
        else h.pipeline("finished").delivery!.active = true;
      }
      return result;
    };
  }
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.writes).toHaveLength(0);
  expect(h.merge("finished")?.state).toBe("blocked");
  expect(h.merge("finished")?.reason).toContain("Delegatus could not start the refresh");
});

function queuedRefreshes(required?: string[], count = 12) {
  const lanes = Array.from({ length: count }, (_, index) => {
    const value = finished();
    value.id = `queued-${index}`;
    value.closedAt = iso(T0 + index);
    value.delivery!.ownerId = value.id;
    value.delivery!.target = { ...value.delivery!.target, branch: `refs/heads/topic-${index}`, pr: index + 11 };
    return value;
  });
  return harness({ required, lanes, prs: lanes.map((_, index) => openPr(index + 11, { mergeStateStatus: "BEHIND" })) });
}

test("slow serial refreshes keep every behind PR queued beyond the checks deadline", async () => {
  const h = queuedRefreshes(["ci"], 5);
  await h.sweep();
  await h.run(4 * MERGE_WAIT_LIMIT_MS);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-0")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-1" } });
  for (let index = 1; index < 5; index++) {
    expect(h.merge(`queued-${index}`)).toMatchObject({ state: "checking", headSeenAt: null,
      reason: "PR is behind its base; waiting for repository capacity held by refresh refresh-1" });
  }
  // The next PR receives the slot after a slow refresh's publication/review.
  const child = h.pipeline("refresh-1");
  child.state = "completed";
  child.delivery!.active = false;
  child.lastPassedCommit = "b".repeat(40);
  Object.assign(h.prs.get(11)!, { head: child.lastPassedCommit, mergeStateStatus: "CLEAN" });
  await h.run(8 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(2);
  expect(h.merge("queued-1")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-2" } });
  expect(h.merge("refresh-1")?.state).toBe("merged");
});

test("a formerly behind head gets a full checks deadline and still blocks when its checks hang", async () => {
  const h = queuedRefreshes(["ci"], 2);
  await h.sweep();
  await h.run(2 * MERGE_WAIT_LIMIT_MS);
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "CLEAN",
    checks: [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }] });
  await h.sweep();
  const started = h.now();
  expect(h.merge("queued-1")).toMatchObject({ state: "waiting-checks", headSeenAt: iso(started) });
  h.advance(MERGE_WAIT_LIMIT_MS - 1);
  await h.sweep();
  expect(h.merge("queued-1")?.state).toBe("waiting-checks");
  h.advance(1);
  await h.sweep();
  expect(h.merge("queued-1")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for ci` });
  expect(h.writes).toEqual([]);
});

test("refresh waiting and the published head deadline survive a process restart", async () => {
  if (process.env.MERGE_CLOCK_RESTART_FIXTURE) {
    const stored = JSON.parse(fs.readFileSync(process.env.MERGE_CLOCK_RESTART_FIXTURE, "utf8")) as { lanes: Pipeline[]; prs: PullRequest[]; now: number };
    const h = harness({ ...stored, required: ["ci"] });
    h.advance(stored.now - T0);
    if (process.env.MERGE_CLOCK_RESTART_PHASE === "checks") {
      h.advance(MERGE_WAIT_LIMIT_MS - 1);
      await h.sweep();
      expect(h.merge("refresh-1")?.state).toBe("waiting-checks");
      h.advance(1);
      await h.sweep();
      expect(h.merge("refresh-1")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for ci` });
      expect(h.writes).toEqual([]);
      return;
    }
    await h.run(2 * MERGE_WAIT_LIMIT_MS);
    expect(h.merge("queued-1")).toMatchObject({ state: "checking", headSeenAt: null });
    expect(h.merge("queued-0")?.state).toBe("refreshing");
    const child = h.pipeline("refresh-1");
    child.state = "completed";
    child.delivery!.active = false;
    child.lastPassedCommit = "b".repeat(40);
    Object.assign(h.prs.get(11)!, { head: child.lastPassedCommit, mergeStateStatus: "CLEAN",
      checks: [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }] });
    await h.sweep();
    const started = h.now();
    expect(h.merge(child.id)).toMatchObject({ state: "waiting-checks", headSeenAt: iso(started) });
    // Recreate the real process again after the check clock has been persisted.
    fs.writeFileSync(process.env.MERGE_CLOCK_RESTART_FIXTURE, JSON.stringify({
      lanes: h.ports.loadPipelines(), prs: h.ports.loadPipelines().map(row => h.prs.get(row.delivery!.target.pr!)!), now: started,
    }));
    return;
  }
  const h = queuedRefreshes(["ci"], 3);
  await h.sweep();
  await h.run(4 * MERGE_POLL_MS);
  const fixture = path.join(sandbox, "merge-clock-restart.json");
  fs.writeFileSync(fixture, JSON.stringify({ lanes: h.ports.loadPipelines(), prs: h.ports.loadPipelines().map(row => h.prs.get(row.delivery!.target.pr!)!), now: h.now() }));
  const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern",
    "^refresh waiting and the published head deadline survive a process restart$"], {
    env: { ...process.env, MERGE_CLOCK_RESTART_FIXTURE: fixture }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
  const reader = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern",
    "^refresh waiting and the published head deadline survive a process restart$"], {
    env: { ...process.env, MERGE_CLOCK_RESTART_FIXTURE: fixture, MERGE_CLOCK_RESTART_PHASE: "checks" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(reader.stdout).text(), new Response(reader.stderr).text(), reader.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
});

/* The runner's own base update (docs/design/merge-queue-refresh-capacity.md §5):
   a fake Git that answers each plan with a commit derived from its inputs and
   lands each push on the PR whose branch it names. */
type UpdateSnapshot = { lanes: Pipeline[]; prs: PullRequest[]; now: number };
function behindQueue(count: number, options: { strict?: boolean; refreshConcurrency?: number; pr?: Partial<PullRequest>; resume?: UpdateSnapshot; mergeBase?: string } = {}) {
  const lanes = options.resume?.lanes ?? Array.from({ length: count }, (_, index) => {
    const value = finished();
    value.id = `queued-${index}`;
    value.closedAt = iso(T0 + index);
    value.delivery!.ownerId = value.id;
    value.delivery!.target = { ...value.delivery!.target, branch: `refs/heads/topic-${index}`, pr: index + 11 };
    return value;
  });
  const h = harness({ strict: options.strict ?? true, required: ["ci"], lanes, mergeBase: options.mergeBase,
    prs: options.resume?.prs ?? lanes.map((_, index) => openPr(index + 11, { mergeStateStatus: "BEHIND", branch: `topic-${index}`, ...options.pr })) });
  if (options.resume) h.advance(options.resume.now - T0);
  if (options.refreshConcurrency) Object.assign(h.ports, { refreshConcurrency: options.refreshConcurrency });
  const plans: BaseUpdateRequest[] = [];
  const pushes: Array<BaseUpdatePush & { mergesBefore: number }> = [];
  const git = { conflict: false, identityResolved: true, pushFailure: null as string | null,
    landed: (pr: PullRequest) => { pr.checks = [green("ci")]; }, moveHead: null as string | null,
    planned: null as (() => void) | null };
  Object.assign(h.ports, { updateBase: {
    plan: async (request: BaseUpdateRequest) => {
      plans.push(structuredClone(request));
      git.planned?.();
      if (git.conflict) return { kind: "conflict" as const };
      if (!git.identityResolved) return { kind: "refused" as const, reason: COMMIT_ACCOUNT_REFUSAL };
      return { kind: "commit" as const, commit: createHash("sha1").update(`${request.head}:${request.base}:${request.at}`).digest("hex") };
    },
    push: async (request: BaseUpdatePush) => {
      pushes.push({ ...structuredClone(request), mergesBefore: h.merges().length });
      const pr = [...h.prs.values()].find(candidate => `refs/heads/${candidate.branch}` === request.branch)!;
      if (git.moveHead) pr.head = git.moveHead;
      if (git.pushFailure) { const stderr = git.pushFailure; git.pushFailure = null; throw new BaseUpdateError("push", stderr); }
      Object.assign(pr, { head: request.commit, mergeStateStatus: "CLEAN" });
      git.landed(pr);
    },
  } });
  return { h, plans, pushes, git };
}

function designQueue(access: "read-write" | "read-only", localOutput = false) {
  const head = localOutput ? HEAD_A : HEAD_B;
  const queue = behindQueue(1, { pr: { head } });
  const design = queue.h.pipeline("queued-0");
  const work = design.stages[0]!;
  const passed = design.runs[0]!.attempts[0]!;
  const effectiveRole = { ...work.effectiveRole, roleId: "architect" as const, access };
  const ids = ["design", "critique", "revise"];
  design.stages = ids.map((id, i) => ({
    ...work, id, next: ids[i + 1] ?? null, effectiveRole,
    ...(access === "read-only" ? { outputs: ["docs/design.md"] } : {}),
  }));
  design.runs = ids.map(stageId => ({ stageId, attempts: [{ ...passed, effectiveRole }] }));
  design.lastPassedCommit = HEAD_B;
  design.publishedCommit = head;
  if (!localOutput) {
    design.publication = "remote-branch";
    design.delivery!.publish = "enabled";
  }
  if (access === "read-only") {
    Object.assign(design.runs[2]!.attempts[0]!, { outputBaseHead: HEAD_A, completedAt: design.closedAt });
  }
  return { ...queue, design };
}

test.each([
  { access: "read-write", localOutput: false, head: HEAD_B },
  { access: "read-only", localOutput: false, head: HEAD_B },
  { access: "read-only", localOutput: true, head: HEAD_A },
] as const)("design → critique → revise with $access stages and localOutput=$localOutput waits for checks on its base update", async ({ access, localOutput, head }) => {
  const { h, plans, pushes, git, design } = designQueue(access, localOutput);
  git.landed = pr => { pr.checks = []; };

  await h.sweep();
  expect(plans).toEqual([expect.objectContaining({ head, base: MAIN_1 })]);
  expect(pushes).toHaveLength(1);
  const updated = pushes[0]!.commit;
  await h.run(MERGE_SETTLE_MS + 2 * MERGE_POLL_MS);
  expect(h.merge(design.id)).toMatchObject({ state: "waiting-checks", head: updated });
  expect(h.merges()).toEqual([]);

  h.prs.get(11)!.checks = [green("ci")];
  await h.run(3 * MERGE_POLL_MS, () => h.merges().length > 0);
  expect(h.merge(design.id)).toMatchObject({ state: "merged", mergedHead: updated });
  expect(h.merges().map(args => args.at(-1))).toEqual([updated]);
});

test("a genuine review of the earlier design head blocks the published revision", async () => {
  const { h, design, plans } = designQueue("read-only");
  const critique = design.stages[1]!;
  critique.effectiveRole = { ...critique.effectiveRole, roleId: "reviewer" };
  Object.assign(design.runs[1]!.attempts[0]!, { effectiveRole: critique.effectiveRole, reviewHeadSha: HEAD_A });

  await h.sweep();
  expect(h.merge(design.id)).toBeUndefined();
  expect(h.logs.some(line => line.includes("review evidence does not bind the published commit"))).toBe(true);
  expect(plans).toEqual([]);
  expect(h.writes).toEqual([]);
});

test.each(["CLEAN", "BEHIND"])("a writable critique gate keeps a later %s ship commit out of the merge queue", async mergeStateStatus => {
  const { h, plans, pushes } = behindQueue(1, { pr: { head: HEAD_B, mergeStateStatus } });
  const lane = h.pipeline("queued-0");
  const build = lane.stages[0]!;
  const builder = { ...build.effectiveRole, roleId: "builder" as const };
  const work = { ...build, effectiveRole: builder };
  lane.stages = [
    { ...work, next: "critique" },
    { ...work, id: "critique", onFail: { to: "build", maxRounds: 1 }, next: "ship" },
    { ...work, id: "ship", next: null },
  ];
  const passed = { ...lane.runs[0]!.attempts[0]!, effectiveRole: builder };
  lane.runs = [
    { stageId: "build", attempts: [passed] },
    { stageId: "critique", attempts: [{ ...passed, reviewHeadSha: HEAD_A }] },
    { stageId: "ship", attempts: [{ ...passed }] },
  ];
  lane.lastPassedCommit = HEAD_B;
  lane.publishedCommit = HEAD_B;
  lane.publication = "remote-branch";
  lane.delivery!.publish = "enabled";

  await h.run(MERGE_SETTLE_MS + 2 * MERGE_POLL_MS);
  expect(h.merge(lane.id)).toBeUndefined();
  expect(plans).toEqual([]);
  expect(pushes).toEqual([]);
  expect(h.writes).toEqual([]);
});

test("a conflict on a design PR passes its admitted head to a refresh that requires its own review", async () => {
  const { h, git, design } = designQueue("read-write");
  git.conflict = true;
  await h.sweep();
  expect(h.merge(design.id)).toMatchObject({ state: "refreshing", refresh: { head: HEAD_B, base: MAIN_1, pipelineId: "refresh-1" } });
  const child = h.pipeline("refresh-1");
  expect(child.stages[0]!.role?.params).toMatchObject({ prs: `11@${HEAD_B}` });
  child.state = "completed";
  child.delivery!.active = false;
  child.runs[0]!.attempts[0]!.state = "passed";
  child.runs[1]!.attempts[0]!.state = "skipped";
  child.lastPassedCommit = "c".repeat(40);
  Object.assign(h.prs.get(11)!, { head: child.lastPassedCommit, mergeStateStatus: "CLEAN" });

  await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
  expect(h.merge(child.id)).toBeUndefined();
  expect(h.merge(design.id)?.state).toBe("blocked");
  expect(h.merges()).toEqual([]);
});

test("an unresolved GitHub account blocks a base update without reserving or pushing a commit", async () => {
  const { h, git, plans, pushes } = behindQueue(1);
  git.identityResolved = false;
  await h.sweep();
  expect(plans).toHaveLength(1);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: COMMIT_ACCOUNT_REFUSAL, updates: [] });
  expect([pushes.length, h.creates.length, h.merges().length]).toEqual([0, 0, 0]);
});

test("durable integration keeps the mechanical updater before requesting agent work", async () => {
  const { h, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40) });
  h.enableIntegration();
  await h.sweep();
  expect(plans).toHaveLength(1);
  expect(pushes).toHaveLength(1);
  expect(h.creates).toEqual([]);
  expect(h.merges()).toEqual([]);
  expect(h.pipeline("queued-0").state).toBe("completed");
  h.setMergeBase(MAIN_1);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(plans).toHaveLength(1);
  expect(pushes).toHaveLength(1);
  expect(h.pipeline("queued-0").cursor?.stageId).toBe("integration-review");
  expect(h.pipeline("queued-0").runs.find(run => run.stageId === "integration-resolve")?.attempts).toEqual([]);
  expect(h.merge("queued-0")?.integration).toMatchObject({ integratedHead: pushes[0]!.commit, reviewedHead: null });
});

function unknownQueue(count = 1, options: { resume?: UpdateSnapshot; current?: boolean; slots?: number } = {}) {
  const queue = behindQueue(count, { strict: false, resume: options.resume, refreshConcurrency: options.slots,
    pr: { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" } });
  const run = queue.h.ports.run;
  queue.h.ports.run = async args => args[1]?.includes("/compare/") && args.at(-1) === ".merge_base_commit.sha"
    ? options.current || queue.h.ports.loadPipelines().some(lane => lane.merge?.updates.some(update => update.commit && args[1]!.endsWith(update.commit)))
      ? MAIN_1 : "0".repeat(40) : run(args);
  queue.git.landed = pr => { pr.mergeable = "MERGEABLE"; pr.checks = [green("ci")]; };
  return queue;
}

test.each(["UNKNOWN", null])("unknown queue: %s refreshes a diverged reviewed head at the bound and merges its checked update", async mergeable => {
  const { h, pushes, plans } = unknownQueue();
  h.prs.get(11)!.mergeable = mergeable;
  await h.sweep();
  h.advance(MERGE_SETTLE_MS - MERGE_POLL_MS);
  await h.sweep();
  h.advance(MERGE_POLL_MS - 1);
  await h.sweep();
  expect(pushes).toEqual([]);
  h.advance(1);
  await h.sweep();
  expect(plans).toHaveLength(1);
  expect(plans[0]).toMatchObject({ head: HEAD_A, base: MAIN_1, at: iso(T0 + MERGE_SETTLE_MS) });
  expect(pushes).toHaveLength(1);
  expect(h.merges()).toEqual([]);
  expect(h.merge("queued-0")).toMatchObject({ state: "updating", headSeenAt: null });
  await h.run(MERGE_SETTLE_MS + 2 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merge("queued-0")).toMatchObject({ state: "merged", mergedHead: pushes[0]!.commit });
  expect(h.merges()[0]!.at(-1)).toBe(pushes[0]!.commit);
});

test.each(["pending", "missing"])("unknown queue: %s old-head checks do not delay a proven base refresh", async checks => {
  const { h, pushes } = unknownQueue();
  h.prs.get(11)!.checks = checks === "pending" ? [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }] : [];
  await h.sweep();
  h.advance(MERGE_SETTLE_MS);
  await h.sweep();
  expect(pushes).toHaveLength(1);
  expect(h.merge("queued-0")!.state).toBe("updating");
  expect(h.merges()).toEqual([]);
});

test("unknown queue: the persisted bound survives a process restart", async () => {
  const name = "unknown queue: the persisted bound survives a process restart";
  const fixture = process.env.BASE_UPDATE_QUEUE_FIXTURE;
  const saved = fixture ? JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot : undefined;
  const { h, pushes } = unknownQueue(1, { resume: saved });
  if (!saved) {
    await h.sweep();
    h.advance(MERGE_SETTLE_MS - MERGE_POLL_MS);
    await h.sweep();
    h.advance(MERGE_POLL_MS - 1);
    await restartBehindQueue(name, h);
    return;
  }
  expect(h.merge("queued-0")!.headSeenAt).toBe(iso(T0));
  await h.sweep();
  expect(pushes).toEqual([]);
  h.advance(1);
  await h.sweep();
  expect(pushes).toHaveLength(1);
});

for (const slots of [1, 2]) test(`unknown queue: a current-base UNKNOWN releases readiness for clean peers with ${slots} slots`, async () => {
  const fixture = process.env.BASE_UPDATE_QUEUE_FIXTURE;
  const saved = fixture ? JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot : undefined;
  const { h, pushes } = unknownQueue(3, { current: true, slots, resume: saved });
  for (const number of [12, 13]) Object.assign(h.prs.get(number)!, { mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
  if (!saved) {
    await h.run(MERGE_SETTLE_MS - MERGE_POLL_MS);
    await restartBehindQueue(`unknown queue: a current-base UNKNOWN releases readiness for clean peers with ${slots} slots`, h);
    return;
  }
  await h.sweep();
  h.advance(MERGE_SETTLE_MS);
  await h.run(MERGE_SETTLE_MS + 6 * MERGE_POLL_MS, () => h.merges().length === 2);
  expect(h.merges().map(args => args[2])).toEqual(["12", "13"]);
  expect(h.merge("queued-0")!.state).toBe("checking");
  expect(pushes).toEqual([]);
});

test("unknown queue: retiring an update clears a deferred reason without starting its clock", async () => {
  const { h } = unknownQueue(3, { current: true, slots: 2 });
  await h.sweep();
  const owner = h.merge("queued-1")!;
  owner.state = "merged";
  h.prs.get(12)!.state = "MERGED";
  const waiter = h.merge("queued-2")!;
  Object.assign(waiter, { state: "checking", reason: "waiting for the update of PR #12 (pipeline queued-1)",
    headSeenAt: null, nextReadAt: iso(T0 + MERGE_POLL_MS) });
  await h.sweep();
  expect(h.merge("queued-2")).toMatchObject({ state: "checking", reason: null, headSeenAt: null, nextReadAt: iso(T0 + MERGE_POLL_MS) });
});

test("unknown queue: a settled UNKNOWN update releases the next base update past the bound", async () => {
  const { h, git, pushes } = unknownQueue(2);
  git.landed = pr => { pr.mergeable = "UNKNOWN"; pr.mergeStateStatus = "UNKNOWN"; pr.checks = [green("ci")]; };
  await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS, () => pushes.length === 1);
  expect(pushes).toHaveLength(1);
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "BEHIND", mergeable: "MERGEABLE" });
  await h.run(2 * MERGE_SETTLE_MS + 6 * MERGE_POLL_MS, () => pushes.length === 2);
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0", "refs/heads/topic-1"]);
  expect(h.merge("queued-0")!.state).toBe("checking");
  expect(h.merges()).toEqual([]);
});

test("unknown queue: settled green checks never time out solely on UNKNOWN", async () => {
  const { h, pushes } = unknownQueue(1, { current: true });
  await h.sweep();
  h.advance(MERGE_WAIT_LIMIT_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "checking", headSeenAt: iso(T0), blockedAt: null });
  h.advance(MERGE_WAIT_LIMIT_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "checking", headSeenAt: iso(T0), blockedAt: null });
  expect(pushes).toEqual([]);
  expect(h.merges()).toEqual([]);
});

test.each(["refused", "malformed"])("unknown queue: %s ancestry cannot authorize a refresh", async failure => {
  const { h, pushes } = unknownQueue();
  const run = h.ports.run;
  h.ports.run = async args => {
    if (args[1]?.includes("/compare/")) {
      if (failure === "refused") throw new Error("connection reset by peer");
      return "";
    }
    return run(args);
  };
  await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
  expect(h.merge("queued-0")!.readFailures).toBeGreaterThan(0);
  expect(pushes).toEqual([]);
  expect(h.creates).toEqual([]);
  expect(h.merges()).toEqual([]);
});

test("unknown queue: a diverged head uses a reviewed refresh when mechanical updates are unavailable", async () => {
  const { h } = unknownQueue();
  Object.assign(h.ports, { updateBase: undefined });
  await h.run(MERGE_SETTLE_MS);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-0")!.state).toBe("refreshing");
  expect(h.merges()).toEqual([]);
});

test("unknown queue: unfinished required checks keep their own timeout", async () => {
  const { h } = unknownQueue(1, { current: true });
  h.prs.get(11)!.checks = [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }];
  await h.sweep();
  h.advance(MERGE_WAIT_LIMIT_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for ci` });
  expect(h.merges()).toEqual([]);
});

test.each(["base read", "comparison", "plan", "reservation"])("unknown queue: a retry racing the %s prevents the old update", async phase => {
  const { h, git, pushes } = unknownQueue();
  await h.sweep();
  const retry = () => { h.merge("queued-0")!.attempts++; };
  if (phase === "plan") git.planned = retry;
  else if (phase === "reservation") {
    const mutate = h.ports.mutate;
    h.ports.mutate = async (id, change) => {
      const result = await mutate(id, change);
      if (h.merge(id)?.updates.length) retry();
      return result;
    };
  } else {
    const run = h.ports.run;
    h.ports.run = async args => {
      const result = await run(args);
      if (phase === "base read" ? args.at(-1) === ".commit.sha" : args[1]?.includes("/compare/")) retry();
      return result;
    };
  }
  h.advance(MERGE_SETTLE_MS);
  await h.sweep();
  expect(pushes).toEqual([]);
  expect(h.merges()).toEqual([]);
});

test("unknown queue: a requested change arriving during planning stops the refreshed merge", async () => {
  const { h, git, pushes } = unknownQueue();
  git.planned = () => { h.prs.get(11)!.reviewDecision = "CHANGES_REQUESTED"; };
  await h.run(2 * MERGE_SETTLE_MS);
  expect(pushes).toHaveLength(1);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.changesRequested });
  expect(h.merges()).toEqual([]);
});

test("unknown queue: a merged update owner clears unvisited followers' stale reasons immediately", async () => {
  const { h } = unknownQueue(3, { current: true, slots: 2 });
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "BEHIND", mergeable: "MERGEABLE" });
  Object.assign(h.prs.get(13)!, { mergeStateStatus: "BEHIND", mergeable: "MERGEABLE" });
  const run = h.ports.run;
  let fail = true;
  h.ports.run = async args => {
    if (fail && args[0] === "pr" && args[1] === "view" && args[2] === "11") {
      fail = false;
      throw new Error("connection reset by peer");
    }
    return run(args);
  };
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("queued-2")!.reason).toContain("waiting for the update of PR #12");
  const headSeenAt = h.merge("queued-2")!.headSeenAt;
  await h.run(10 * MERGE_POLL_MS, () => h.merge("queued-1")!.state === "merged");
  expect(h.merge("queued-1")!.state).toBe("merged");
  expect(h.merge("queued-2")!.reason ?? "").not.toContain("PR #12");
  expect(h.merge("queued-2")!.headSeenAt).toBe(headSeenAt);
});

test.each(["conflict", "red", "requested change", "moved head"])("unknown queue: %s still prevents merging", async stop => {
  const { h, git, pushes } = unknownQueue();
  await h.sweep();
  const pr = h.prs.get(11)!;
  if (stop === "conflict") git.conflict = true;
  if (stop === "red") { pr.checks = [red("ci")]; git.landed = updated => { updated.checks = [red("ci")]; }; }
  if (stop === "requested change") pr.reviewDecision = "CHANGES_REQUESTED";
  if (stop === "moved head") pr.head = "d".repeat(40);
  await h.run(MERGE_SETTLE_MS + 5 * MERGE_POLL_MS);
  expect(h.merges()).toEqual([]);
  if (stop !== "red") expect(pushes).toEqual([]);
  if (stop === "conflict") expect(h.creates).toHaveLength(1);
  if (stop === "requested change") expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.changesRequested });
  if (stop === "moved head") expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
  if (stop === "red") {
    // Even a permitted refresh must stop on a red required check on its new head.
    expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: checkFailedReason("ci") });
  }
});

// Required failures and BEHIND still need an update; optional red alone does not.
for (const status of ["BEHIND", "UNSTABLE"]) for (const check of ["ci", "optional-audit"]) {
  test(`outdated red probe: ${status} with ${check} respects required checks and base status`, async () => {
    const { h, git, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40),
      pr: { mergeStateStatus: status, checks: check === "ci" ? [red(check)] : [green("ci"), red(check)] } });
    git.landed = pr => { pr.checks = []; };
    if (status === "UNSTABLE" && check === "optional-audit") {
      await h.run(5 * MERGE_POLL_MS);
      expect(h.merge("queued-0")).toMatchObject({ state: "merged", optionalFailedChecks: [check] });
      expect([plans.length, pushes.length, h.creates.length, h.merges().length]).toEqual([0, 0, 0, 1]);
      return;
    }
    await h.sweep();
    const counts = { plans: plans.length, pushes: pushes.length, refreshes: h.creates.length, merges: h.merges().length };
    console.log("outdated-red-probe", status, check, JSON.stringify(counts));
    expect(counts).toEqual({ plans: 1, pushes: 1, refreshes: 0, merges: 0 });
    const updated = pushes[0]!.commit;
    expect(h.merge("queued-0")!.updates).toEqual([{ requestedAt: iso(T0), head: null, commit: updated, base: MAIN_1, attempt: 0 }]);
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.merge("queued-0")).toMatchObject({ state: "waiting-checks", head: updated,
      headSeenAt: iso(T0 + MERGE_POLL_MS), reason: "waiting for ci" });
    expect(h.merges()).toEqual([]);
    h.prs.get(11)!.checks = [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }];
    await h.run(3 * MERGE_POLL_MS);
    expect(h.merges()).toEqual([]);
    h.prs.get(11)!.checks = [green("ci")];
    await h.run(3 * MERGE_POLL_MS, () => h.merges().length === 1);
    expect(h.merges().map(args => args.at(-1))).toEqual([updated]);
    expect(plans).toHaveLength(1);
    expect(pushes).toHaveLength(1);
    expect(h.creates).toEqual([]);
  });
}

test("outdated red probe: three reviewed PRs need no agent refresh lanes", async () => {
  const { h, plans, pushes } = behindQueue(3, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
  for (let poll = 0; poll < 60 && h.merges().length < 3; poll++) {
    await h.sweep();
    // On the old runner a refused refresh releases its slot for the next PR.
    for (const lane of h.ports.loadPipelines()) if (lane.refreshOf) h.pipeline(lane.id).state = "closed";
    h.advance(MERGE_POLL_MS);
  }
  const counts = { plans: plans.length, pushes: pushes.length, refreshes: h.creates.length, merges: h.merges().length };
  console.log("outdated-red-three-pr-probe", JSON.stringify(counts));
  expect(counts).toEqual({ plans: 3, pushes: 3, refreshes: 0, merges: 3 });
  expect(h.merges().map(args => args[2])).toEqual(["11", "12", "13"]);
  expect(h.merges().map(args => args.at(-1))).toEqual(pushes.map(push => push.commit));
  expect(pushes.map(push => push.mergesBefore)).toEqual([0, 1, 2]);
});

test.each(["ci", "optional-audit"])("current-base red %s blocks only when required with mechanical ports available", async check => {
  const { h, plans, pushes } = behindQueue(1, { pr: { mergeStateStatus: "UNSTABLE", checks: check === "ci" ? [red("optional-first"), red(check)] : [green("ci"), red(check)] } });
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject(check === "ci" ? { state: "blocked", reason: checkFailedReason(check) }
    : { state: "merged", reason: null, optionalFailedChecks: [check] });
  expect([plans.length, pushes.length, h.creates.length, h.merges().length]).toEqual([0, 0, 0, check === "ci" ? 0 : 1]);
});

test.each(["ci", "optional-audit"])("red %s during update and on the new head blocks only when required", async check => {
  const { h, git, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red(check)] } });
  git.landed = pr => { pr.checks = check === "ci" ? [red(check)] : [green("ci"), red(check)]; h.setMergeBase(MAIN_1); };
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "updating", reason: check === "ci" ? checkFailedReason(check) : null });
  if (check === "ci") expect(h.logs).toContain(`[auto merge] queued-0: ${checkFailedReason(check)} on ${HEAD_A}; recorded base update ${pushes[0]!.commit} from ${MAIN_1}`);
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject({ state: check === "ci" ? "blocked" : "merged",
    reason: check === "ci" ? checkFailedReason(check) : null, head: pushes[0]!.commit });
  expect([plans.length, pushes.length, h.creates.length, h.merges().length]).toEqual([1, 1, 0, check === "ci" ? 0 : 1]);
});

test("a stale forge comparison cannot refresh a red head Git proves current", async () => {
  const { h, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
  Object.assign(h.ports, { updateBase: { plan: async () => ({ kind: "current" }), push: async () => { throw new Error("unexpected push"); } } });
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: checkFailedReason("ci") });
  expect([plans.length, pushes.length, h.creates.length, h.merges().length]).toEqual([0, 0, 0, 0]);
});

test("an outdated red head with a real conflict gets one visible lane and cannot skip resolution review", async () => {
  const { h, git, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
  git.conflict = true;
  await h.run(3 * MERGE_POLL_MS);
  expect([plans.length, pushes.length, h.creates.length]).toEqual([1, 0, 1]);
  const child = h.pipeline("refresh-1");
  expect(child.refreshOf).toEqual({ pipelineId: "queued-0", base: MAIN_1 });
  const head = "c".repeat(40);
  Object.assign(child, { state: "completed", lastPassedCommit: head, closedAt: iso(h.now()) });
  child.delivery!.active = false;
  child.runs[1]!.attempts[0]!.state = "failed";
  Object.assign(h.prs.get(11)!, { head, checks: [green("ci")], mergeStateStatus: "CLEAN" });
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merges()).toEqual([]);
  expect(h.creates).toHaveLength(1);
});

for (const phase of ["comparison", "plan", "record"] as const) {
  test.each(["active", "foreign", "disabled", "review", "head", "target", "peer", "completed-peer", "proactive"])(`red update rejects changed authority after ${phase}: %s`, async change => {
    const { h, git, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
    const invalidate = () => {
      const owner = h.pipeline("queued-0");
      if (change === "active") owner.delivery!.active = true;
      if (change === "foreign") owner.delivery!.disposition = "comparison";
      if (change === "disabled") h.setSetting({ enabled: false });
      if (change === "review") owner.runs[1]!.attempts[0]!.state = "failed";
      if (change === "head") owner.lastPassedCommit = "b".repeat(40);
      if (change === "target") owner.delivery!.target.branch = "refs/heads/other";
      if (change === "proactive") owner.proactiveTaskIds = ["unadopted-task"];
      if (change === "peer" || change === "completed-peer") {
        const peer = structuredClone(owner);
        peer.id = "new-owner"; peer.state = change === "completed-peer" ? "completed" : "running";
        peer.delivery!.active = change !== "completed-peer";
        peer.delivery!.ownerId = peer.id;
        peer.delivery!.epoch += 1;
        delete peer.merge;
        h.add(peer);
      }
    };
    if (phase === "comparison") {
      const run = h.ports.run;
      h.ports.run = async args => { const result = await run(args); if (args[1]?.includes("/compare/")) invalidate(); return result; };
    } else if (phase === "plan") git.planned = invalidate;
    else {
      const mutate = h.ports.mutate;
      h.ports.mutate = async (id, change) => { const result = await mutate(id, change); if (h.merge(id)?.updates.length) invalidate(); return result; };
    }
    await h.sweep();
    expect(pushes).toEqual([]);
    expect(h.creates).toEqual([]);
    expect(h.merges()).toEqual([]);
  });
}

test.each([
  ["fork", { fork: true }], ["unnamed head", { branch: undefined }], ["foreign branch", { branch: "foreign" }],
] as const)("outdated red %s stays on the existing refresh path", async (_name, pr) => {
  const { h, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")], ...pr } });
  await h.sweep();
  expect([plans.length, pushes.length, h.creates.length, h.merges().length]).toEqual([0, 0, 1, 0]);
});

for (const outcome of ["unlanded", "landed", "unresolved account"] as const) {
  const name = outcome === "unresolved account" ? "outdated red uncertain push blocks when account resolution is lost after restart"
    : `outdated red uncertain push recovers the same tuple after restart, landed=${outcome === "landed"}`;
  test(name, async () => {
    const fixture = process.env.BASE_UPDATE_QUEUE_FIXTURE;
    if (fixture) {
      const saved = JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot;
      const { h, git, plans, pushes } = behindQueue(1, { resume: saved, mergeBase: "0".repeat(40) });
      const expected = h.merge("queued-0")!.updates[0]!.commit!;
      h.advance(MERGE_POLL_MS);
      if (outcome === "unresolved account") {
        git.identityResolved = false;
        await h.run(10 * MERGE_POLL_MS, () => h.merge("queued-0")?.state === "blocked");
        expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: COMMIT_ACCOUNT_REFUSAL, updates: [] });
        expect(plans.map(plan => plan.at)).toEqual([iso(T0)]);
        expect([pushes.length, h.creates.length, h.merges().length]).toEqual([0, 0, 0]);
        return;
      }
      await h.run(10 * MERGE_POLL_MS, () => h.merges().length === 1);
      expect(h.merge("queued-0")!.updates).toHaveLength(1);
      expect(plans.map(plan => plan.at)).toEqual(outcome === "landed" ? [] : [iso(T0)]);
      expect(pushes.map(push => push.commit)).toEqual(outcome === "landed" ? [] : [expected]);
      expect(h.merges().map(args => args.at(-1))).toEqual([expected]);
      expect(h.creates).toEqual([]);
      return;
    }
    const { h, git, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
    git.pushFailure = "connection refused";
    await h.sweep();
    expect(h.merge("queued-0")).toMatchObject({ state: "updating", readFailures: 1 });
    expect(pushes).toHaveLength(1);
    if (outcome === "landed") Object.assign(h.prs.get(11)!, { head: pushes[0]!.commit, checks: [green("ci")], mergeStateStatus: "CLEAN" });
    await restartBehindQueue(name, h);
  });
}

test("repeated reads of an unconfirmed red update reuse its recorded tuple", async () => {
  const { h, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
  const updateBase = (h.ports as unknown as { updateBase: { push: (request: BaseUpdatePush) => Promise<void> } }).updateBase;
  updateBase.push = async request => { pushes.push({ ...request, mergesBefore: 0 }); };
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject({ state: "updating", reason: checkFailedReason("ci") });
  expect(h.merge("queued-0")!.updates).toHaveLength(1);
  expect(new Set(plans.map(plan => plan.at))).toEqual(new Set([iso(T0)]));
  expect(new Set(pushes.map(push => push.commit)).size).toBe(1);
  expect(h.creates).toEqual([]);
  expect(h.merges()).toEqual([]);
});

test("a red update replans a changed base before replay and waits for the resulting head", async () => {
  const { h, git, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
  git.pushFailure = "connection refused";
  git.landed = pr => { pr.checks = []; };
  await h.sweep();
  h.setBase(MAIN_2);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(pushes).toHaveLength(1);
  expect(h.merge("queued-0")!.updates).toEqual([]);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(plans.map(plan => plan.base)).toEqual([MAIN_1, MAIN_2]);
  expect(pushes).toHaveLength(2);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "waiting-checks", head: pushes[1]!.commit });
  expect(h.merges()).toEqual([]);
  h.prs.get(11)!.checks = [green("ci")];
  await h.run(3 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merges().map(args => args.at(-1))).toEqual([pushes[1]!.commit]);
  expect(h.creates).toEqual([]);
});

test("a foreign push racing an outdated red update remains fenced", async () => {
  const { h, git, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
  git.moveHead = "d".repeat(40);
  git.pushFailure = "! [rejected] (non-fast-forward)";
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
  expect(pushes).toHaveLength(1);
  expect(h.creates).toEqual([]);
  expect(h.merges()).toEqual([]);
});

test.each(["comparison", "plan", "record"])("main moving after a red update's %s requires another exact-head check cycle", async phase => {
  const { h, git, plans, pushes } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [red("ci")] } });
  const move = () => { h.setBase(MAIN_2); };
  if (phase === "comparison") {
    const run = h.ports.run;
    h.ports.run = async args => { const result = await run(args); if (args[1]?.includes("/compare/")) move(); return result; };
  } else if (phase === "plan") git.planned = move;
  else {
    const mutate = h.ports.mutate;
    h.ports.mutate = async (id, change) => { const result = await mutate(id, change); if (h.merge(id)?.updates.length) move(); return result; };
  }
  git.landed = pr => { pr.mergeStateStatus = "BEHIND"; pr.checks = [green("ci")]; };
  await h.sweep();
  expect(pushes).toHaveLength(1);
  expect(h.merges()).toEqual([]);
  git.landed = pr => { pr.checks = []; };
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(plans.map(plan => [plan.head, plan.base])).toEqual([[HEAD_A, MAIN_1], [pushes[0]!.commit, MAIN_2]]);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "waiting-checks", head: pushes[1]!.commit });
  expect(h.merges()).toEqual([]);
  h.prs.get(11)!.checks = [green("ci")];
  await h.run(3 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merges().map(args => args.at(-1))).toEqual([pushes[1]!.commit]);
  expect(h.creates).toEqual([]);
});

test("PRs only behind main are updated by the runner one at a time and merge with no refresh lane", async () => {
  const { h, plans, pushes } = behindQueue(3);
  await h.run(60 * MERGE_POLL_MS, () => h.merges().length === 3);
  expect(h.merges().map(args => args[2])).toEqual(["11", "12", "13"]);
  expect(h.creates).toHaveLength(0);
  expect(h.updates()).toHaveLength(0);
  expect(h.writes.every(write => write.args[0] === "pr" && write.args[1] === "merge")).toBe(true);
  // Each update merges the base tip into the reviewed head, after the previous merge landed.
  expect(plans.map(plan => [plan.repoDir, plan.head, plan.base])).toEqual([
    ["/fixture/repository", HEAD_A, MAIN_1], ["/fixture/repository", HEAD_A, MAIN_2], ["/fixture/repository", HEAD_A, MAIN_2]]);
  expect(pushes.map(push => [push.branch, push.mergesBefore])).toEqual([["refs/heads/topic-0", 0], ["refs/heads/topic-1", 1], ["refs/heads/topic-2", 2]]);
  expect(h.merges().map(args => args.at(-1))).toEqual(pushes.map(push => push.commit));
  expect(h.merge("queued-1")).toMatchObject({ state: "merged", chain: [HEAD_A, pushes[1]!.commit], mergedHead: pushes[1]!.commit,
    updates: [{ requestedAt: plans[1]!.at, head: pushes[1]!.commit, commit: pushes[1]!.commit, base: MAIN_2 }] });
});

test("a second PR behind the same base tip waits for the first one's update", async () => {
  const { h, pushes } = behindQueue(2, { refreshConcurrency: 2 });
  await h.sweep();
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0"]);
  expect(h.merge("queued-0")).toMatchObject({ state: "updating", reason: null });
  expect(h.merge("queued-1")).toMatchObject({ state: "checking", headSeenAt: null,
    reason: "waiting for the update of PR #11 (pipeline queued-0)" });
  await h.run(20 * MERGE_POLL_MS, () => h.merges().length === 2);
  expect(h.merges().map(args => args[2])).toEqual(["11", "12"]);
  expect(pushes.map(push => push.mergesBefore)).toEqual([0, 1]);
  expect(h.creates).toHaveLength(0);
});

async function restartBehindQueue(name: string, h: ReturnType<typeof behindQueue>["h"]) {
  const file = path.join(sandbox, `update-queue-${createHash("sha1").update(name).digest("hex")}.json`);
  fs.writeFileSync(file, JSON.stringify({ lanes: h.ports.loadPipelines(), prs: [...h.prs.values()], now: h.now() }));
  const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t", `^${name}$`], {
    env: { ...process.env, BASE_UPDATE_QUEUE_FIXTURE: file }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
  expect(err).toContain("1 pass");
  expect(err).toContain("0 fail");
}

for (const slots of [1, 2]) test(`a recovered queue head keeps polling a later mechanical update owner with ${slots} slots after restart`, async () => {
  const fixture = process.env.BASE_UPDATE_QUEUE_FIXTURE;
  if (fixture) {
    const saved = JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot;
    const { h, pushes } = behindQueue(2, { resume: saved, refreshConcurrency: slots });
    const recorded = h.merge("queued-1")!.updates[0]!.commit!;
    expect(h.merge("queued-0")!.readFailures).toBe(0);
    h.advance(MERGE_POLL_MS);
    await h.run(2 * MERGE_WAIT_LIMIT_MS, () => h.merge("queued-0")!.state === "merged" && h.merge("queued-1")!.state === "merged");
    expect(h.merges().map(args => args[2])).toEqual(["12", "11"]);
    expect(h.merge("queued-1")).toMatchObject({ state: "merged", mergedHead: recorded });
    expect(pushes.map(push => [push.branch, push.mergesBefore])).toEqual([["refs/heads/topic-0", 1]]);
    expect(h.creates).toEqual([]);
    return;
  }
  const { h, pushes } = behindQueue(2, { refreshConcurrency: slots });
  const run = h.ports.run;
  let fail = true;
  h.ports.run = async args => {
    if (fail && args[0] === "pr" && args[1] === "view" && args[2] === "11") {
      fail = false;
      throw new Error("connection reset by peer");
    }
    return run(args);
  };
  await h.sweep();
  expect(h.merge("queued-0")!.readFailures).toBe(1);
  if (slots === 1) {
    h.advance(MERGE_POLL_MS);
    await h.sweep();
  }
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-1"]);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ readFailures: 0, state: "checking",
    reason: "waiting for the update of PR #12 (pipeline queued-1)" });
  await restartBehindQueue(`a recovered queue head keeps polling a later mechanical update owner with ${slots} slots after restart`, h);
});

for (const restart of [false, true]) {
  const name = `old update history yields to the latest base update after read recovery${restart ? " and restart" : ""}`;
  test(name, async () => {
    const fixture = process.env.BASE_UPDATE_QUEUE_FIXTURE;
    const saved = fixture ? JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot : undefined;
    const { h, pushes } = behindQueue(2, { refreshConcurrency: 2, resume: saved });
    if (saved) h.setBase(MAIN_2);
    if (!saved) {
      await h.sweep();
      h.advance(MERGE_POLL_MS);
      await h.sweep();
      expect(h.merge("queued-0")!.chain).toHaveLength(2);
      expect(h.merges()).toEqual([]);
      h.setBase(MAIN_2);
      for (const pr of h.prs.values()) pr.mergeStateStatus = "BEHIND";
      const run = h.ports.run;
      let fail = true;
      h.ports.run = async args => {
        if (fail && args[0] === "pr" && args[1] === "view" && args[2] === "11") {
          fail = false;
          throw new Error("connection reset by peer");
        }
        return run(args);
      };
      h.advance(MERGE_POLL_MS);
      await h.sweep();
      expect(h.merge("queued-0")!.readFailures).toBe(1);
      expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0", "refs/heads/topic-1"]);
      h.advance(MERGE_POLL_MS);
      await h.sweep();
    }
    const first = h.merge("queued-0")!, owner = h.merge("queued-1")!;
    expect(first).toMatchObject({ readFailures: 0, state: "checking",
      reason: "waiting for the update of PR #12 (pipeline queued-1)" });
    expect(first.readAt).toBe(owner.readAt);
    expect(first.updates.at(-1)!.base).toBe(MAIN_1);
    expect(owner.updates.at(-1)!.base).toBe(MAIN_2);
    const recorded = owner.updates.at(-1)!.commit!;
    if (restart && !saved) {
      await restartBehindQueue(name, h);
      return;
    }
    const before = pushes.length;
    await h.run(2 * MERGE_WAIT_LIMIT_MS, () => h.merges().length === 2);
    expect(h.merges().map(args => args[2])).toEqual(["12", "11"]);
    expect(h.merge("queued-1")).toMatchObject({ state: "merged", mergedHead: recorded });
    expect(h.merge("queued-0")!.state).toBe("merged");
    expect(pushes.slice(before).map(push => [push.branch, push.mergesBefore])).toEqual([["refs/heads/topic-0", 1]]);
    expect(h.creates).toEqual([]);
    expect(h.updates()).toEqual([]);
  });
}

test.each(["closed", "paused", "needs_decision", "running"] as const)("a %s mechanical update owner releases capacity after restart", async state => {
  const fixture = process.env.BASE_UPDATE_QUEUE_FIXTURE;
  if (fixture) {
    const saved = JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot;
    const { h, plans, pushes } = behindQueue(2, { resume: saved });
    const owner = structuredClone(h.pipeline("queued-0"));
    h.advance(MERGE_POLL_MS);
    await h.run(2 * MERGE_WAIT_LIMIT_MS, () => h.merge("queued-1")!.state === "merged");
    expect(plans.map(plan => plan.base)).toEqual([MAIN_1]);
    expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-1"]);
    expect(h.merges().map(args => args[2])).toEqual(["12"]);
    expect(h.merge("queued-1")!.state).toBe("merged");
    if (state === "closed") {
      expect(owner).toEqual({ ...h.pipeline("queued-0"), merge: owner.merge });
      expect(h.merge("queued-0")).toMatchObject({ state: "cancelled", reason: "Lane is closed", nextReadAt: null });
    } else expect(h.pipeline("queued-0")).toEqual(owner);
    expect(h.creates).toEqual([]);
    return;
  }
  const { h, pushes } = behindQueue(2);
  await h.sweep();
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0"]);
  expect(h.merge("queued-0")!.state).toBe("updating");
  h.pipeline("queued-0").state = state;
  await restartBehindQueue(`a ${state} mechanical update owner releases capacity after restart`, h);
});

test.each(["closed", "paused", "needs_decision", "running"] as const)("a %s mechanical update with an unresolved merge retains capacity after restart", async state => {
  const fixture = process.env.BASE_UPDATE_QUEUE_FIXTURE;
  if (fixture) {
    const saved = JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot;
    const { h, plans, pushes } = behindQueue(2, { resume: saved });
    h.advance(MERGE_POLL_MS);
    await h.run(2 * MERGE_WAIT_LIMIT_MS);
    expect(h.merge("queued-0")!.state).toBe("merging");
    expect(plans).toEqual([]);
    expect(pushes).toEqual([]);
    expect(h.merges()).toEqual([]);
    h.prs.get(11)!.state = "MERGED";
    await h.run(10 * MERGE_POLL_MS, () => h.merge("queued-1")!.state === "merged");
    expect(h.merge("queued-0")!.state).toBe("merged");
    expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-1"]);
    expect(h.merges().map(args => args[2])).toEqual(["12"]);
    expect(h.creates).toEqual([]);
    return;
  }
  const { h } = behindQueue(2);
  const write = h.ports.write;
  h.ports.write = async (args, repository) => {
    const result = await write(args, repository);
    // GitHub accepted the merge but has not reported its landing yet.
    if (args[0] === "pr" && args[1] === "merge" && args[2] === "11") h.prs.get(11)!.state = "OPEN";
    return result;
  };
  await h.run(10 * MERGE_POLL_MS, () => h.merge("queued-0")!.state === "merging");
  expect(h.merge("queued-0")!.state).toBe("merging");
  h.pipeline("queued-0").state = state;
  await restartBehindQueue(`a ${state} mechanical update with an unresolved merge retains capacity after restart`, h);
});

test("a textual conflict found by the runner's merge starts exactly one refresh lane", async () => {
  const { h, git, pushes } = behindQueue(1);
  git.conflict = true;
  await h.run(3 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(1);
  expect(pushes).toHaveLength(0);
  expect(h.merge("queued-0")).toMatchObject({ state: "refreshing", updates: [], refresh: { base: MAIN_1, head: HEAD_A, pipelineId: "refresh-1" } });
});

test("the runner waits for checks on its updated head before merging", async () => {
  const { h, git, pushes } = behindQueue(1);
  git.landed = pr => { pr.checks = [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }]; };
  await h.sweep();
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "waiting-checks", head: pushes[0]!.commit,
    headSeenAt: iso(T0 + MERGE_POLL_MS), reason: "waiting for ci" });
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merges()).toEqual([]);
  h.prs.get(11)!.checks = [green("ci")];
  await h.run(3 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merges().map(args => args.at(-1))).toEqual([pushes[0]!.commit]);
  expect(h.creates).toEqual([]);
});

test("a recorded update whose push failed is pushed again as the same commit", async () => {
  const { h, git, plans, pushes } = behindQueue(1);
  git.pushFailure = "fatal: unable to access the remote: Could not resolve host: github.com";
  await h.sweep();
  const recorded = structuredClone(h.merge("queued-0")!);
  expect(recorded).toMatchObject({ state: "updating", readFailures: 1 });
  expect(recorded.reason).toBe("Base update temporarily unavailable: details withheld for privacy");
  expect(recorded.updates).toEqual([{ requestedAt: iso(T0), head: null, commit: pushes[0]!.commit, base: MAIN_1, attempt: 0 }]);
  expect(h.prs.get(11)!.head).toBe(HEAD_A);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(plans.map(plan => plan.at)).toEqual([iso(T0), iso(T0)]);
  expect(pushes.map(push => push.commit)).toEqual([recorded.updates[0]!.commit!, recorded.updates[0]!.commit!]);
  expect(h.merge("queued-0")).toMatchObject({ state: "updating", readFailures: 0 });
  await h.run(10 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merges().map(args => args.at(-1))).toEqual([recorded.updates[0]!.commit!]);
  expect(h.merge("queued-0")!.updates).toHaveLength(1);
  expect(h.creates).toHaveLength(0);
});

test("an update recorded before a lost push reply recovers in a fresh process", async () => {
  const fixture = process.env.BASE_UPDATE_RESTART_FIXTURE;
  if (fixture) {
    const saved = JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot;
    const { h, pushes } = behindQueue(1, { resume: saved });
    const expected = h.merge("queued-0")!.updates[0]!.commit!;
    const alreadyLanded = saved.prs[0]!.head === expected;
    h.advance(MERGE_POLL_MS);
    await h.run(10 * MERGE_POLL_MS, () => h.merges().length === 1);
    expect(h.merge("queued-0")!.updates).toHaveLength(1);
    expect(h.merges().map(args => args.at(-1))).toEqual([expected]);
    expect(pushes.map(push => push.commit)).toEqual(alreadyLanded ? [] : [expected]);
    expect(h.creates).toEqual([]);
    return;
  }
  for (const landed of [false, true]) {
    const { h, git } = behindQueue(1);
    git.pushFailure = "connection refused";
    await h.sweep();
    const update = h.merge("queued-0")!.updates[0]!;
    if (landed) Object.assign(h.prs.get(11)!, { head: update.commit, mergeStateStatus: "CLEAN" });
    const file = path.join(sandbox, `base-update-restart-${landed}.json`);
    fs.writeFileSync(file, JSON.stringify({ lanes: h.ports.loadPipelines(), prs: [...h.prs.values()], now: h.now() }));
    const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t",
      "^an update recorded before a lost push reply recovers in a fresh process$"], {
      env: { ...process.env, BASE_UPDATE_RESTART_FIXTURE: file }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, `${out}\n${err}`).toBe(0);
  }
});

test("base update failures stop at the durable bound after restart and release the next PR", async () => {
  const fixture = process.env.BASE_UPDATE_FAILURE_FIXTURE;
  if (fixture) {
    const saved = JSON.parse(fs.readFileSync(fixture, "utf8")) as UpdateSnapshot;
    const { h, git, pushes } = behindQueue(2, { resume: saved });
    git.planned = () => {
      if (h.merge("queued-0")!.state !== "blocked") git.pushFailure = "connection refused";
    };
    h.advance(MERGE_POLL_MS);
    await h.run(10 * MERGE_POLL_MS, () => h.merges().length === 1);
    expect(h.merge("queued-0")).toMatchObject({ state: "blocked", readFailures: 3 });
    expect(h.merge("queued-0")!.reason).toBe("Base update temporarily unavailable: details withheld for privacy");
    expect(pushes.filter(push => push.branch === "refs/heads/topic-0")).toHaveLength(2);
    expect(h.merges().map(args => args[2])).toEqual(["12"]);
    expect(h.creates).toEqual([]);
    return;
  }
  const { h, git } = behindQueue(2);
  git.pushFailure = "connection refused";
  await h.sweep();
  expect(h.merge("queued-0")!.readFailures).toBe(1);
  const file = path.join(sandbox, "base-update-failure-restart.json");
  fs.writeFileSync(file, JSON.stringify({ lanes: h.ports.loadPipelines(), prs: [...h.prs.values()], now: h.now() }));
  const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t",
    "^base update failures stop at the durable bound after restart and release the next PR$"], {
    env: { ...process.env, BASE_UPDATE_FAILURE_FIXTURE: file }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
});

test("a recorded update that cannot be recreated exactly is dropped and planned again", async () => {
  const { h, git, plans, pushes } = behindQueue(1);
  git.pushFailure = "fatal: unable to access the remote: Could not resolve host: github.com";
  await h.sweep();
  const updateBase = (h.ports as unknown as { updateBase: { plan: (request: BaseUpdateRequest) => Promise<unknown> } }).updateBase;
  const plan = updateBase.plan;
  updateBase.plan = async request => { await plan(request); return { kind: "commit", commit: "c".repeat(40) }; };
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(pushes).toHaveLength(1);
  expect(h.merge("queued-0")).toMatchObject({ state: "checking", updates: [] });
  updateBase.plan = plan;
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(plans).toHaveLength(3);
  expect(h.merge("queued-0")).toMatchObject({ state: "updating", updates: [{ requestedAt: iso(T0 + 2 * MERGE_POLL_MS), head: null, base: MAIN_1 }] });
  expect(pushes.at(-1)!.commit).toBe(h.merge("queued-0")!.updates[0]!.commit!);
});

test("an unlanded update is replanned against a base that moved before replay", async () => {
  const { h, git, plans, pushes } = behindQueue(1);
  git.pushFailure = "connection refused";
  await h.sweep();
  h.setBase(MAIN_2);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(pushes).toHaveLength(1);
  expect(h.merge("queued-0")!.updates).toEqual([]);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(plans.at(-1)!.base).toBe(MAIN_2);
  expect(pushes).toHaveLength(2);
});

test.each(["initial", "replay"] as const)("%s update rechecks delivery authority after planning", async phase => {
  const { h, git, pushes } = behindQueue(1);
  if (phase === "replay") {
    git.pushFailure = "connection refused";
    await h.sweep();
    h.advance(MERGE_POLL_MS);
  }
  git.planned = () => { h.pipeline("queued-0").delivery!.active = true; };
  const count = pushes.length;
  await h.sweep();
  expect(pushes).toHaveLength(count);
  expect(h.merges()).toEqual([]);
});

test("an update rechecks authority after its durable record is written", async () => {
  const { h, pushes } = behindQueue(1);
  const mutate = h.ports.mutate;
  h.ports.mutate = async (id, change) => {
    const changed = await mutate(id, change);
    if (h.merge(id)?.updates.length) h.pipeline(id).delivery!.active = true;
    return changed;
  };
  await h.sweep();
  expect(h.merge("queued-0")!.updates).toHaveLength(1);
  expect(pushes).toEqual([]);
});

test("a branch moved by someone else between the record and the push blocks with headChanged", async () => {
  const { h, git } = behindQueue(1);
  git.moveHead = "d".repeat(40);
  git.pushFailure = "! [rejected] (non-fast-forward)";
  await h.sweep();
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
  expect(h.creates).toHaveLength(0);
  expect(h.merges()).toHaveLength(0);
});

test("a red required check after the runner's update blocks that PR and the next one is updated", async () => {
  const { h, git, pushes } = behindQueue(2);
  git.landed = pr => { pr.checks = pr.number === 11 ? [red("ci")] : [green("ci")]; };
  await h.run(10 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: checkFailedReason("ci") });
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0", "refs/heads/topic-1"]);
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
  expect(h.creates).toHaveLength(0);
});

/** One lane holds the base-update slot while unread peers fill the ordinary
    turns: the runner records and pushes the update, then its next poll is due. */
async function heldSlot(landed: (pr: PullRequest) => void, peers = 5) {
  const queue = behindQueue(peers + 1);
  queue.git.landed = landed;
  await queue.h.sweep();
  expect(queue.pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0"]);
  expect(queue.h.merge("queued-0")).toMatchObject({ state: "updating", updates: [{ head: null, commit: queue.pushes[0]!.commit }] });
  queue.h.advance(MERGE_POLL_MS);
  return queue;
}
const inProgress = (pr: PullRequest) => { pr.checks = [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }]; };

test("update slot: a landed update is recorded on its first due poll although unread peers wait", async () => {
  const { h, pushes } = await heldSlot(inProgress);
  const commit = pushes[0]!.commit;
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "waiting-checks", chain: [HEAD_A, commit], head: commit,
    headSeenAt: iso(h.now()), reason: "waiting for ci", updates: [{ requestedAt: iso(T0), head: commit, commit, base: MAIN_1 }] });
  // The same sweep still gives a peer its ordinary turn.
  expect(h.merge("queued-1")).toMatchObject({ readAt: iso(h.now()), state: "checking", reason: "waiting for the update of PR #11 (pipeline queued-0)" });
  expect(pushes).toHaveLength(1);
});

test.each(["unseen", "legacy", "seen"] as const)("update slot: a persisted older update without a head cannot hold the lane in updating (%s)", async kind => {
  const { h, plans, pushes } = await heldSlot(inProgress, 0);
  const commit = pushes[0]!.commit;
  const merge = h.merge("queued-0")!;
  merge.updates.unshift({ requestedAt: iso(T0 - MERGE_POLL_MS), head: null, ...(kind === "legacy" ? {} : { commit: "c".repeat(40), base: MAIN_2 }) });
  // An earlier runner admitted the newer update and left the older one open.
  if (kind === "seen") { merge.updates[1]!.head = commit; merge.chain = [HEAD_A, commit]; }
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "waiting-checks", chain: [HEAD_A, commit], head: commit, headSeenAt: iso(h.now()),
    updates: [{ requestedAt: iso(T0), head: commit, commit, base: MAIN_1 }] });
  expect([plans.length, pushes.length]).toEqual([1, 1]);
});

test("update slot: an older update the chain proves landed keeps its entry and records its head", async () => {
  const { h, pushes } = await heldSlot(inProgress, 0);
  const older = "c".repeat(40), commit = pushes[0]!.commit;
  const merge = h.merge("queued-0")!;
  merge.updates.unshift({ requestedAt: iso(T0 - MERGE_POLL_MS), head: null, commit: older, base: MAIN_2 });
  merge.chain = [HEAD_A, older];
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "waiting-checks", chain: [HEAD_A, older, commit] });
  expect(h.merge("queued-0")!.updates.map(update => update.head)).toEqual([older, commit]);
});

test("update slot: a read that fails after seeing the update still records its head and starts the clock", async () => {
  const { h, pushes } = await heldSlot(inProgress, 0);
  const run = h.ports.run, seen = h.now(), commit = pushes[0]!.commit;
  h.ports.run = async args => {
    if (args[1]?.includes("/reviews")) throw new Error("connection reset by peer");
    return run(args);
  };
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ readFailures: 1, head: commit, headSeenAt: iso(seen), chain: [HEAD_A, commit],
    updates: [{ head: commit, commit }] });
  h.ports.run = run;
  h.advance(2 * MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ readFailures: 0, state: "waiting-checks", headSeenAt: iso(seen) });
  expect(pushes).toHaveLength(1);
});

test("update slot: a red required check on the updated head blocks by name and the next lane updates in the same sweep", async () => {
  const { h, pushes } = await heldSlot(pr => { pr.checks = pr.number === 11 ? [red("ci")] : [green("ci")]; });
  h.setMergeBase(MAIN_1);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: checkFailedReason("ci"), head: pushes[0]!.commit });
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0", "refs/heads/topic-1"]);
  expect(h.merge("queued-1")!.state).toBe("updating");
  expect(h.creates).toEqual([]);
});

test("update slot: checks that finish red later release the slot at the next poll", async () => {
  const { h, pushes } = await heldSlot(inProgress);
  await h.sweep();
  expect(h.merge("queued-0")!.state).toBe("waiting-checks");
  h.prs.get(11)!.checks = [red("ci")];
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: checkFailedReason("ci") });
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0", "refs/heads/topic-2"]);
});

test("update slot: main moving under a red updated head does not hand the slot back, and a retry may update again", async () => {
  const { h, pushes } = await heldSlot(pr => { pr.checks = [red("ci")]; }, 1);
  const updated = pushes[0]!.commit;
  h.setBase(MAIN_2);
  h.setMergeBase(MAIN_1);
  h.prs.get(12)!.state = "CLOSED";
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: checkFailedReason("ci"), head: updated });
  expect(pushes).toHaveLength(1);
  // What retry-merge writes.
  Object.assign(h.merge("queued-0")!, { state: "queued", attempts: 1, reason: null, blockedAt: null, readFailures: 0,
    nextReadAt: null, head: null, headSeenAt: null, lastChecks: null });
  await h.sweep();
  expect(h.merge("queued-0")!.state).toBe("updating");
  expect(pushes.map(push => push.commit)).toEqual([updated, h.merge("queued-0")!.updates[1]!.commit!]);
  expect(h.creates).toEqual([]);
});

test.each(["recorded", "legacy"] as const)("update slot: a retried red lane waits several polls for another holder, then updates once; its new red head is final (%s)", async kind => {
  const { h, pushes } = await heldSlot(pr => { pr.checks = pr.number === 11 ? [red("ci")] : [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }]; }, 1);
  const lanePushes = () => pushes.filter(push => push.branch === "refs/heads/topic-0").length;
  const blocked = { state: "blocked", reason: checkFailedReason("ci") };
  h.setMergeBase(MAIN_1);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ ...blocked, updates: [{ attempt: 0 }] });
  h.setBase(MAIN_2);
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "BEHIND" });
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("queued-1")!.updates.at(-1)!.base).toBe(MAIN_2);
  // Main moved and nobody retried: the red head stays blocked.
  expect(h.merge("queued-0")).toMatchObject(blocked);
  if (kind === "legacy") delete h.merge("queued-0")!.updates[0]!.attempt;
  // What retry-merge writes.
  Object.assign(h.merge("queued-0")!, { state: "queued", attempts: 1, reason: null, blockedAt: null, readFailures: 0,
    nextReadAt: null, head: null, headSeenAt: null, lastChecks: null });
  for (let poll = 0; poll < 5; poll++) {
    await h.sweep();
    expect(h.merge("queued-0")).toMatchObject({ state: "checking", updates: [{ attempt: 0 }] });
    expect(h.merge("queued-0")!.reason).toContain("waiting for the update of PR #12");
    h.advance(MERGE_POLL_MS);
  }
  expect(lanePushes()).toBe(1);
  h.prs.get(12)!.state = "CLOSED";
  await h.run(4 * MERGE_POLL_MS, () => lanePushes() === 2);
  expect(h.merge("queued-0")).toMatchObject({ state: "updating", updates: [{ attempt: 0 }, { base: MAIN_2, attempt: 1 }] });
  // The retry bought one update: its red head is final although main moves again.
  h.setMergeBase(MAIN_2);
  h.setBase("e".repeat(40));
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject(blocked);
  expect(lanePushes()).toBe(2);
  expect(h.creates).toEqual([]);
  // The stored-record check accepts what the runner wrote, with or without the attempt.
  const written = h.merge("queued-0")!;
  const withAttempt = (attempt: unknown) => ({ ...written, updates: written.updates.map(update => ({ ...update, attempt })) });
  expect(isPipelineMerge(written)).toBe(true);
  expect([undefined, 0, 1].map(attempt => isPipelineMerge(withAttempt(attempt)))).toEqual([true, true, true]);
  expect([null, -1, 0.5, "0"].map(attempt => isPipelineMerge(withAttempt(attempt)))).toEqual([false, false, false, false]);
});

test("update slot: a red head from an older runner's update is final without a retry", async () => {
  const { h, pushes } = await heldSlot(inProgress, 0);
  await h.sweep();
  delete h.merge("queued-0")!.updates[0]!.attempt;
  h.prs.get(11)!.checks = [red("ci")];
  h.setMergeBase(MAIN_1);
  h.setBase(MAIN_2);
  await h.run(3 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: checkFailedReason("ci"), updates: [{ attempt: 0 }] });
  expect(pushes).toHaveLength(1);
});

test.each(["CLOSED", "MERGED"] as const)("update slot: a PR %s outside releases it at the next poll", async state => {
  const { h, pushes } = await heldSlot(pr => { pr.checks = [green("ci")]; });
  h.prs.get(11)!.state = state;
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ updates: [{ head: pushes[0]!.commit }],
    ...(state === "CLOSED" ? { state: "blocked", reason: MERGE_REASONS.closed } : { state: "merged", by: "outside", mergedHead: pushes[0]!.commit }) });
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(pushes).toHaveLength(2);
  expect(h.merges()).toEqual([]);
});

test.each(["updating", "closed before"] as const)("update slot: a closed PR whose updated head landed in a batch settles as merged (%s)", async recorded => {
  const { h, pushes } = await heldSlot(pr => { pr.checks = [green("ci")]; }, 0);
  const landing = "d".repeat(40), run = h.ports.run;
  // An ordinary lane without a review: its receipt needs no local patch replay.
  const lane = h.pipeline("queued-0");
  lane.stages = [{ ...lane.stages[0]!, next: null }];
  lane.runs = [lane.runs[0]!];
  if (recorded === "closed before") Object.assign(h.merge("queued-0")!, { state: "blocked", reason: MERGE_REASONS.closed });
  h.prs.get(11)!.state = "CLOSED";
  h.ports.run = async args => {
    if (args[1]?.includes("/issues/11/comments")) return JSON.stringify({ author: "acme", body: `Landed on main as ${landing} through #99` });
    if (args[0] === "pr" && args[2] === "99") return JSON.stringify({ state: "MERGED", baseRefName: "main", mergeCommit: { oid: landing }, mergedAt: iso(T0) });
    if (args[1]?.includes("/compare/")) return JSON.stringify({ status: "ahead", merge_base_commit: { sha: landing } });
    return run(args);
  };
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "merged", by: "outside", mergeCommit: landing,
    mergedHead: pushes[0]!.commit, updates: [{ head: pushes[0]!.commit }] });
});

test("update slot: an update that has not landed is read at every due poll while every peer keeps its turn", async () => {
  const peers = 5;
  const { h, pushes } = behindQueue(peers + 1);
  const updateBase = (h.ports as unknown as { updateBase: { push: (request: BaseUpdatePush) => Promise<void> } }).updateBase;
  // Git accepted the push, and the PR does not show its commit yet.
  updateBase.push = async request => { pushes.push({ ...request, mergesBefore: 0 }); };
  await h.sweep();
  for (let poll = 1; poll <= peers; poll++) {
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.merge("queued-0")).toMatchObject({ state: "updating", readAt: iso(h.now()), updates: [{ head: null }] });
    expect(h.merge(`queued-${poll}`)).toMatchObject({ state: "checking", readAt: iso(h.now()),
      reason: "waiting for the update of PR #11 (pipeline queued-0)" });
  }
  // One mechanical update for the base: the replay pushes the recorded commit.
  expect(new Set(pushes.map(push => push.commit)).size).toBe(1);
  expect(h.merges()).toEqual([]);
  // Another sweep inside the poll interval leaves the holder alone.
  const before = h.calls.length;
  await h.sweep();
  expect(h.calls.slice(before).filter(args => args[0] === "pr" && args[1] === "view" && args[2] === "11")).toEqual([]);
});

test("update slot: a clean peer still merges while the slot holder waits for checks", async () => {
  const { h } = await heldSlot(inProgress, 2);
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "CLEAN", checks: [green("ci")] });
  await h.run(MERGE_SETTLE_MS + 6 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
});

test("update slot: a head nobody recorded blocks as changed and releases the slot", async () => {
  const { h, pushes } = await heldSlot(pr => { pr.checks = [green("ci")]; });
  h.prs.get(11)!.head = "d".repeat(40);
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged, chain: [HEAD_A], updates: [{ head: null }] });
  expect(pushes.map(push => push.branch)).toEqual(["refs/heads/topic-0", "refs/heads/topic-1"]);
  expect(h.merges()).toEqual([]);
});

test.each([
  ["a fork", { fork: true }],
  ["another head branch", { branch: "renamed" }],
  ["an unnamed head branch", { branch: undefined }],
] as const)("a PR from %s keeps the refresh-lane path", async (_name, pr) => {
  const { h, plans } = behindQueue(1, { pr: pr as Partial<PullRequest> });
  await h.sweep();
  expect(plans).toHaveLength(0);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-0")).toMatchObject({ state: "refreshing", updates: [] });
});

test("a lane without a checkout keeps the refresh-lane path", async () => {
  const { h, plans } = behindQueue(1);
  delete (h.pipeline("queued-0") as Partial<Pipeline>).repoDir;
  await h.sweep();
  expect(plans).toHaveLength(0);
  expect(h.creates).toHaveLength(1);
});

test.each([false, true])("a reviewed proactive lane keeps the refresh-lane path, red=%s", async failed => {
  const { h, plans } = behindQueue(1, { mergeBase: "0".repeat(40), pr: { checks: [failed ? red("ci") : green("ci")] } });
  const lane = h.pipeline("queued-0");
  const { admitProactiveTask, decideProactiveTask, proactiveDecisionToken } = await import("@/lib/tasks/proactive");
  const { candidate, context, authority } = await import("@/lib/tasks/proactive.fixture");
  const { task } = await admitProactiveTask({ ...candidate("base-update-exclusion"), project: lane.project },
    { ...context(), project: lane.project }, undefined, authority());
  await decideProactiveTask(task.id, "adopt", "operator", proactiveDecisionToken(task));
  lane.taskIds = [task.id];
  lane.proactiveTaskIds = [task.id];
  const review = lane.stages[1]!;
  if (review.kind !== "run") throw new Error("expected a result review");
  review.effectiveRole.roleId = "reviewer";
  lane.runs[1]!.attempts[0]!.reviewHeadSha = lane.lastPassedCommit;
  await h.sweep();
  expect(plans).toEqual([]);
  expect(h.creates).toHaveLength(1);
  expect(h.merge(lane.id)!.state).toBe("refreshing");
});

test("the runner's update entries survive store reload, and malformed ones are refused", async () => {
  const { h } = behindQueue(1);
  await h.sweep();
  const { buildPipeline, savePipelines, loadPipelines } = await import("@/lib/pipelines/store");
  const value = buildPipeline({ id: "persisted-update", task: "Update", project: "fixture", repoDir: "/fixture/repository",
    stages: [{ id: "build", kind: "run", prompt: "Build", next: null, effectiveRole: BUILDER as Pipeline["stages"][number]["effectiveRole"] }],
    srcPath: null, srcConversationId: null, now: iso(T0), state: "draft" });
  value.state = "completed";
  value.cursor = null;
  value.closedAt = iso(T0);
  value.merge = structuredClone(h.merge("queued-0")!);
  expect(value.merge.updates).toHaveLength(1);
  savePipelines([value]);
  expect(loadPipelines()[0]!.merge!.updates).toEqual(value.merge!.updates);
  for (const bad of [{ commit: "wrong" }, { base: 7 }, { commit: null }]) {
    const invalid = structuredClone(value);
    Object.assign(invalid.merge!.updates[0]!, bad);
    expect(() => savePipelines([invalid])).toThrow("malformed pipeline record");
  }
});

test.each([
  ["refresh", "running", "running", true],
  ["refresh", "spawning", "running", true],
  ["refresh", "reviewing", "running", true],
  ["refresh", "committing", "committing", false],
  ["refresh", "passed", "committing", false],
  ["refresh", "skipped", "committing", false],
  ["refresh", "failed", "pending", true],
  ["refresh", "passed", "pending", true],
  ["refresh", "needs_decision", "pending", true],
  ["refresh", "skipped", "pending", true],
  ["refresh", "passed", "running", false],
  ["refresh", "failed", "running", false],
  ["refresh", "needs_decision", "running", false],
  ["refresh", "skipped", "running", false],
  ["review", "passed", "running", false],
  ["fix", "passed", "committing", false],
  ["later-work", "passed", "running", false],
] as const)("refresh capacity at %s with refresh %s and cursor %s is held=%s", async (stageId, state, cursorState, held) => {
  const h = queuedRefreshes();
  await h.sweep();
  const child = h.pipeline("refresh-1");
  child.runs.find(run => run.stageId === "refresh")!.attempts[0]!.state = state;
  child.cursor = { stageId, state: cursorState, input: null, activatedBy: null };
  if (stageId === "later-work") child.stages.push({ ...child.stages[0]!, id: stageId, next: null });
  const owner = structuredClone(child);
  await h.sweep();
  expect(h.pipeline(child.id)).toEqual(owner);
  expect(h.merge("queued-1")!.state).toBe(held ? "checking" : "refreshing");
  if (held) expect(h.merge("queued-1")!.reason).toBe("PR is behind its base; waiting for repository capacity held by refresh refresh-1");
  else expect(h.merge("queued-1")!.reason).toBeNull();
  expect(h.creates).toHaveLength(held ? 1 : 2);
  expect(h.writes).toEqual([]);
});

/* 2026-10-30: the refresh agent passed at 21:01, then the lane waited on
   passed-stage settlement (`running`, cursor `refresh/committing`, attempt
   `passed`), parked in needs_decision, and every seat retry-stage or publish
   returned it to that phase. Each time it took the repository slot again. */
test("a passed refresh waiting on settlement, parked or resumed by the seat holds no refresh capacity", async () => {
  const h = queuedRefreshes(["ci"], 3);
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  const settle = (id: string) => {
    const child = h.pipeline(id);
    const attempt = child.runs.find(run => run.stageId === "refresh")!.attempts[0]! as unknown as Record<string, unknown>;
    Object.assign(attempt, { state: "passed", verdict: { status: "pass" }, completedAt: iso(h.now() - 60_000),
      settlementAdmissionRetry: { failures: 1, retryAt: iso(h.now() - 1) } });
    child.state = "running";
    child.cursor = { stageId: "refresh", state: "committing", input: null, activatedBy: null };
    child.stateDetail = "no controller job became available for passed-stage settlement within 15 minutes; automatic retry 1/3";
  };
  settle("refresh-1");
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect(h.merge("queued-1")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-2" } });
  // The seat's retry-stage parks it and returns it to running/committing.
  for (const state of ["needs_decision", "running"] as const) {
    h.pipeline("refresh-1").state = state;
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.merge("queued-2")!.reason).toBe("PR is behind its base; waiting for repository capacity held by refresh refresh-2");
  }
  // A seat publish of the accepted head: settled, cursor not yet moved on.
  const published = h.pipeline("refresh-1");
  published.delivery!.operation = { id: "publication-1", epoch: published.delivery!.epoch, passedStage: true,
    state: "settled", sha: published.lastPassedCommit,
    result: { ok: true, sha: published.lastPassedCommit, remote: "published" } };
  settle("refresh-2");
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.creates).toHaveLength(3);
  expect(h.merge("queued-2")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-3" } });
  expect(h.updates()).toHaveLength(0);
});

test.each(["paused", "needs_decision"] as const)("a refresh %s with its agent unfinished releases refresh capacity", async state => {
  const h = queuedRefreshes(["ci"], 2);
  await h.sweep();
  h.pipeline("refresh-1").state = state;
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect(h.merge("queued-1")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-2" } });
});

test("an unresolved repository merge holds dispatch across polling windows and process restarts", async () => {
  const verify = async (h: ReturnType<typeof harness>) => {
    const owner = structuredClone(h.merge("queued-1"));
    await h.sweep();
    expect(h.merge("queued-1")).toEqual(owner);
    expect(h.merges()).toEqual([]);
    expect(h.merge("queued-2")).toMatchObject({ state: "queued", reason: "waiting for repository merge of PR #12 (pipeline queued-1)", readAt: iso(h.now()) });
    // Once the refresh leaves the queue, an older queued PR must still let
    // this accepted merge reconcile its landing outside ordinary FIFO reads.
    h.remove("refresh-1");
    h.merge("queued-0")!.state = "merged";
    h.merge("queued-1")!.requestedAt = iso(T0 + 100);
    h.prs.get(12)!.state = "MERGED";
    await h.run(4 * MERGE_POLL_MS, () => h.merge("queued-2")!.state === "merged");
    expect(h.merge("queued-1")!.state).toBe("merged");
    expect(h.merges().map(args => args[2])).toEqual(["13"]);
    expect(h.creates).toHaveLength(0);
  };
  if (process.env.REPOSITORY_MERGE_FIXTURE) {
    const stored = JSON.parse(fs.readFileSync(process.env.REPOSITORY_MERGE_FIXTURE, "utf8")) as { lanes: Pipeline[]; prs: PullRequest[] };
    await verify(harness(stored));
    return;
  }
  const h = queuedRefreshes(undefined, 3);
  await h.sweep();
  for (const index of [1, 2]) {
    h.prs.get(index + 11)!.mergeStateStatus = "CLEAN";
    Object.assign(h.merge(`queued-${index}`)!, { state: index === 1 ? "merging" : "queued", head: HEAD_A,
      headSeenAt: iso(T0 - MERGE_SETTLE_MS), lastChecks: ["ci"], seenChecks: ["ci"],
      nextReadAt: index === 1 ? iso(T0 + MERGE_POLL_MS) : null });
  }
  const lanes = h.ports.loadPipelines();
  const fixture = path.join(sandbox, "repository-merge.json");
  const stored = { lanes, prs: lanes.map(lane => h.prs.get(lane.delivery!.target.pr!)!) };
  fs.writeFileSync(fixture, JSON.stringify(stored));
  await verify(harness(stored));
  const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", "^an unresolved repository merge holds dispatch across polling windows and process restarts$"], {
    env: { ...process.env, REPOSITORY_MERGE_FIXTURE: fixture }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
});

/** Rebuild ports in a fresh interpreter from the records the sweep wrote. */
async function mergeOwnerRestart(name: string, prepare: () => Promise<ReturnType<typeof harness>>, verify: (h: ReturnType<typeof harness>) => Promise<void>) {
  if (process.env.MERGE_OWNER_RESTART) {
    const stored = JSON.parse(fs.readFileSync(process.env.MERGE_OWNER_RESTART, "utf8")) as { lanes: Pipeline[]; prs: PullRequest[] };
    await verify(harness(stored));
    return;
  }
  const h = await prepare();
  const fixture = path.join(sandbox, `${name.replaceAll(" ", "-")}.json`);
  fs.writeFileSync(fixture, JSON.stringify({ lanes: h.ports.loadPipelines(), prs: h.ports.loadPipelines().map(lane => h.prs.get(lane.delivery!.target.pr!)!), required: ["ci"] }));
  await verify(harness(JSON.parse(fs.readFileSync(fixture, "utf8"))));
  const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", `^${name}$`], {
    env: { ...process.env, MERGE_OWNER_RESTART: fixture }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
}

function settledMerge(h: ReturnType<typeof harness>, id: string, state: PipelineMerge["state"]) {
  Object.assign(h.merge(id)!, { state, head: HEAD_A, headSeenAt: iso(T0 - MERGE_SETTLE_MS),
    lastChecks: ["ci"], seenChecks: ["ci"], nextReadAt: null });
}

test.each(["unknown", "pending", "clean", "red", "read-error"])("accepted merge retains ownership through %s polls and restart", async mode => {
  await mergeOwnerRestart(`accepted merge retains ownership through ${mode} polls and restart`, async () => {
    const h = queuedRefreshes(["ci"], 3);
    await h.sweep();
    settledMerge(h, "queued-1", "merging");
    settledMerge(h, "queued-2", "queued");
    Object.assign(h.prs.get(12)!, { mergeStateStatus: mode === "unknown" ? "UNKNOWN" : "CLEAN",
      checks: mode === "pending" ? [{ name: "ci", status: "IN_PROGRESS" }] : [mode === "red" ? red("ci") : green("ci")] });
    h.prs.get(13)!.mergeStateStatus = "CLEAN";
    return h;
  }, async h => {
    const run = h.ports.run;
    let ownerReads = 0;
    h.ports.run = async args => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "12") {
        ownerReads += 1;
        if (mode === "read-error") throw new Error("read unavailable");
      }
      return run(args);
    };
    await h.run(mode === "read-error" ? MERGE_WAIT_LIMIT_MS + MERGE_POLL_MS : 3 * MERGE_POLL_MS);
    await h.sweep();
    const reads = ownerReads;
    await h.sweep();
    await h.sweep();
    expect(ownerReads).toBe(reads);
    expect(h.merge("queued-1")!.state).toBe("merging");
    expect(h.merges()).toEqual([]);
    expect(h.creates).toEqual([]);
    h.ports.run = run;
    h.prs.get(12)!.state = "MERGED";
    await h.run(4 * MERGE_POLL_MS, () => h.merge("queued-2")!.state === "merged");
    expect(h.merge("queued-1")).toMatchObject({ state: "merged", by: "auto-merge", postMergeWatch: true });
    expect(h.merges().map(args => args[2])).toEqual(["13"]);
  });
});

test.each(["completed", "closed"] as const)("a %s mirrored refresh parent preserves its child merge through polls and restart", async lifecycle => {
  await mergeOwnerRestart(`a ${lifecycle} mirrored refresh parent preserves its child merge through polls and restart`, async () => {
    const h = queuedRefreshes(undefined, 3);
    await h.sweep();
    h.pipeline("refresh-1").state = "completed";
    h.prs.get(11)!.mergeStateStatus = "CLEAN";
    await h.sweep(); // Admit the completed child and start an unrelated refresh.
    settledMerge(h, "refresh-1", "merging");
    settledMerge(h, "queued-2", "queued");
    h.prs.get(13)!.mergeStateStatus = "CLEAN";
    await h.sweep(); // Persist the parent's mirrored merging state.
    h.pipeline("queued-0").state = lifecycle;
    return h;
  }, async h => {
    await h.run(3 * MERGE_POLL_MS);
    expect(h.merge("queued-0")!.state).toBe("merging");
    expect(h.merge("refresh-1")!.state).toBe("merging");
    expect(h.merges()).toEqual([]);
    h.prs.get(11)!.state = "MERGED";
    await h.run(5 * MERGE_POLL_MS, () => h.merge("queued-2")!.state === "merged");
    if (lifecycle === "completed") expect(h.merge("queued-0")!.state).toBe("merged");
    expect(h.merge("refresh-1")!.state).toBe("merged");
    expect(h.merges().map(args => args[2])).toEqual(["13"]);
  });
});

test.each(["closed", "hidden", "needs-decision", "paused"])("a retained %s merge owner reconciles landing after restart", async lifecycle => {
  await mergeOwnerRestart(`a retained ${lifecycle} merge owner reconciles landing after restart`, async () => {
    const h = queuedRefreshes(undefined, 2);
    for (const pr of h.prs.values()) pr.mergeStateStatus = "CLEAN";
    await h.sweep();
    settledMerge(h, "queued-0", "merging");
    settledMerge(h, "queued-1", "queued");
    const owner = h.pipeline("queued-0");
    if (lifecycle === "hidden") owner.hiddenAt = iso(T0);
    else owner.state = lifecycle === "needs-decision" ? "needs_decision" : lifecycle as Pipeline["state"];
    return h;
  }, async h => {
    const before = structuredClone(h.pipeline("queued-0"));
    await h.run(3 * MERGE_POLL_MS);
    expect(h.merge("queued-0")!.state).toBe("merging");
    expect(h.merge("queued-0")!.readAt).toBe(iso(h.now() - MERGE_POLL_MS));
    expect(h.merges()).toEqual([]);
    h.prs.get(11)!.state = "MERGED";
    await h.run(5 * MERGE_POLL_MS, () => h.merge("queued-1")!.state === "merged");
    expect(h.merge("queued-0")!.state).toBe("merged");
    expect(h.pipeline("queued-0").state).toBe(before.state);
    expect(h.pipeline("queued-0").hiddenAt).toBe(before.hiddenAt);
    expect(h.merges().map(args => args[2])).toEqual(["12"]);
  });
});

test.each(["MERGED", "CLOSED", "read-error"])("a paused refresh merge owner reconciles %s without dispatch", async terminal => {
  const h = queuedRefreshes(undefined, 2);
  await h.sweep();
  h.pipeline("refresh-1").state = "completed";
  h.prs.get(11)!.mergeStateStatus = "CLEAN";
  await h.sweep();
  settledMerge(h, "refresh-1", "merging");
  h.pipeline("refresh-1").state = "paused";
  settledMerge(h, "queued-1", "queued");
  h.prs.get(12)!.mergeStateStatus = "CLEAN";
  const run = h.ports.run;
  if (terminal === "read-error") h.ports.run = async args => {
    if (args[0] === "pr" && args[1] === "view" && args[2] === "11") throw new Error("landing unavailable");
    return run(args);
  };
  else h.prs.get(11)!.state = terminal;
  await h.run(4 * MERGE_POLL_MS);
  expect(h.pipeline("refresh-1").state).toBe("paused");
  if (terminal === "read-error") {
    expect(h.merge("refresh-1")!.state).toBe("merging");
    expect(h.writes).toEqual([]);
    h.ports.run = run;
    h.prs.get(11)!.state = "MERGED";
    await h.run(4 * MERGE_POLL_MS, () => h.merge("queued-1")!.state === "merged");
  } else expect(h.merge("refresh-1")!.state).toBe(terminal === "MERGED" ? "merged" : "blocked");
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
});

test("a failed landing persistence preserves an expired merge owner", async () => {
  const h = queuedRefreshes(undefined, 2);
  for (const pr of h.prs.values()) pr.mergeStateStatus = "CLEAN";
  await h.sweep();
  settledMerge(h, "queued-0", "merging");
  settledMerge(h, "queued-1", "queued");
  h.merge("queued-0")!.headSeenAt = iso(T0 - MERGE_WAIT_LIMIT_MS);
  h.prs.get(11)!.state = "MERGED";
  const mutate = h.ports.mutate;
  let refused = false;
  h.ports.mutate = async (id, change) => {
    if (id === "queued-0") { refused = true; throw new Error("landing persistence unavailable"); }
    return mutate(id, change);
  };
  await h.sweep();
  expect(refused).toBe(true);
  expect(h.merge("queued-0")!.state).toBe("merging");
  expect(h.writes).toEqual([]);
  h.ports.mutate = mutate;
  await h.run(4 * MERGE_POLL_MS, () => h.merge("queued-1")!.state === "merged");
  expect(h.merge("queued-0")!.state).toBe("merged");
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
});

test.each(["read", "method", "reservation", "dispatch"])("repository merge ownership is reread at %s", async seam => {
  const h = queuedRefreshes(undefined, 3);
  await h.sweep();
  h.prs.get(12)!.mergeStateStatus = "CLEAN";
  Object.assign(h.merge("queued-1")!, { head: HEAD_A, headSeenAt: iso(T0 - MERGE_SETTLE_MS), lastChecks: ["ci"], seenChecks: ["ci"] });
  const takeOwnership = () => { h.merge("queued-2")!.state = "merging"; };
  let raced = false;
  const run = h.ports.run;
  h.ports.run = async args => {
    const result = await run(args);
    if ((seam === "read" && args[0] === "pr" && args[1] === "view" && args[2] === "12") || (seam === "method" && args[0] === "repo")) {
      raced = true; takeOwnership();
    }
    return result;
  };
  const mutate = h.ports.mutate;
  h.ports.mutate = async (id, change) => {
    if (seam === "reservation" && id === "queued-1") { raced = true; takeOwnership(); }
    return mutate(id, change);
  };
  if (seam === "dispatch") {
    const write = h.ports.write;
    Object.assign(h.ports, { write: async (args: string[], repository: string, beforeDispatch: () => void) => {
      await Promise.resolve(); raced = true; takeOwnership(); beforeDispatch();
      return write(args, repository);
    } });
  }
  await h.sweep();
  expect(raced).toBe(true);
  expect(h.writes).toEqual([]);
  expect(h.merges()).toEqual([]);
  expect(h.merge("queued-1")!.state).toBe("queued");
  expect(h.merge("queued-1")!.reason).toContain("repository merge of PR #13 (pipeline queued-2)");
});

test.each(["refresh", "later-work"])("a clean green follower passes a deferred conflict while the refresh lane is at %s", async stageId => {
  const h = queuedRefreshes(["ci"]);
  await h.sweep();
  const child = h.pipeline("refresh-1");
  child.cursor!.stageId = stageId;
  if (stageId !== "refresh") child.runs.find(run => run.stageId === "refresh")!.attempts[0]!.state = "passed";
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" });
  h.prs.get(21)!.mergeStateStatus = "CLEAN";
  const owner = structuredClone(child);
  for (let tick = 0; tick < 30 && h.merge("queued-10")!.state !== "merged"; tick++) {
    const calls = h.calls.length;
    await h.sweep();
    const readPrs = new Set(h.calls.slice(calls).filter(args => args[0] === "pr" && args[1] === "view").map(args => args[2]));
    expect(readPrs.size).toBeLessThanOrEqual(1);
    h.advance(MERGE_POLL_MS);
  }
  expect(h.merges().map(args => args[2])).toEqual(["21"]);
  expect(h.merge("queued-10")).toMatchObject({ state: "merged", reason: null });
  expect(h.pipeline(child.id)).toEqual(owner);
  if (stageId === "refresh") {
    expect(h.creates).toHaveLength(1);
    expect(h.merge("queued-1")!.reason).toContain("refresh-1");
  } else expect(h.creates).toHaveLength(2);
});

test("a completed refresh stage releases capacity after a process restart while its lane continues", async () => {
  if (process.env.MERGE_STAGE_RELEASE_FIXTURE) {
    const stored = JSON.parse(fs.readFileSync(process.env.MERGE_STAGE_RELEASE_FIXTURE, "utf8")) as { lanes: Pipeline[]; prs: PullRequest[] };
    const h = harness(stored);
    await h.sweep();
    expect(h.creates).toHaveLength(1);
    expect(h.merge("queued-1")!.state).toBe("refreshing");
    expect(h.pipeline("refresh-1").cursor!.stageId).toBe("later-work");
    return;
  }
  const h = queuedRefreshes();
  await h.sweep();
  const child = h.pipeline("refresh-1");
  child.cursor!.stageId = "later-work";
  child.runs.find(run => run.stageId === "refresh")!.attempts[0]!.state = "passed";
  const lanes = h.ports.loadPipelines();
  const fixture = path.join(sandbox, "merge-stage-release.json");
  fs.writeFileSync(fixture, JSON.stringify({ lanes, prs: lanes.map(lane => h.prs.get(lane.delivery!.target.pr!)) }));
  const processChild = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", "^a completed refresh stage releases capacity after a process restart while its lane continues$"], {
    env: { ...process.env, MERGE_STAGE_RELEASE_FIXTURE: fixture }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(processChild.stdout).text(), new Response(processChild.stderr).text(), processChild.exited]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
});

test.each(["reservation", "creation"])("refresh capacity is reread at %s after an await", async seam => {
  const h = queuedRefreshes(undefined, 2);
  await h.sweep();
  const child = h.pipeline("refresh-1");
  child.cursor!.stageId = "review";
  child.runs.find(run => run.stageId === "refresh")!.attempts[0]!.state = "passed";
  const holder = structuredClone(child);
  holder.id = "racing-refresh";
  holder.cursor!.stageId = "refresh";
  holder.runs.find(run => run.stageId === "refresh")!.attempts[0]!.state = "running";
  holder.delivery!.target = { ...holder.delivery!.target, branch: "refs/heads/another-refresh", pr: 99 };
  holder.refreshOf!.pipelineId = "another-parent";
  let raced = false;
  if (seam === "reservation") {
    const mutate = h.ports.mutate;
    h.ports.mutate = async (id, change) => {
      if (id === "queued-1" && !raced) { await Promise.resolve(); raced = true; h.add(holder); }
      return mutate(id, change);
    };
  } else {
    h.ports.activeSeat = async () => {
      await Promise.resolve(); raced = true; h.add(holder);
      return { srcPath: null, srcConversationId: "seat-one" };
    };
  }
  await h.sweep();
  expect(raced).toBe(true);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-1")!.state).toBe(seam === "reservation" ? "checking" : "refreshing");
  expect(h.merge("queued-1")!.reason).toContain("racing-refresh");
  expect(h.merge("queued-1")!.refresh?.pipelineId).toBe(seam === "creation" ? null : undefined);
  expect(h.writes).toEqual([]);
  holder.cursor!.stageId = "review";
  h.add(holder);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect(h.merge("queued-1")!.refresh!.pipelineId).toBe("refresh-2");
});

test.each(["provisioning", "running"] as const)("an admitted refresh keeps its slot during %s before first dispatch", async state => {
  const h = queuedRefreshes(undefined, 2);
  await h.sweep();
  const request = h.creates[0]!.request as CreatePipelineRequest;
  const { normalizeStages } = await import("@/lib/pipelines/engine");
  const { pipelineRoleLookup } = await import("@/lib/pipelines/roles");
  const { buildPipeline } = await import("@/lib/pipelines/store");
  const normalized = normalizeStages(request.stages, pipelineRoleLookup);
  expect(normalized.error).toBeUndefined();
  const initial = buildPipeline({ id: "refresh-1", task: request.task, taskIds: [], project: "repo-fixture",
    repoDir: "/repo", stages: normalized.stages!, srcPath: null, srcConversationId: null, now: iso(T0), state: "provisioning" });
  initial.state = state;
  initial.refreshOf = h.pipeline("refresh-1").refreshOf;
  initial.delivery = h.pipeline("refresh-1").delivery;
  h.add(initial);
  await h.run(2 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-1")!.reason).toContain("refresh-1");
  expect(h.writes).toEqual([]);
});

test("an unattached refresh reservation cannot consume a clean follower's readiness reads", async () => {
  const h = queuedRefreshes(undefined, 3);
  await h.sweep();
  const { refreshReservation } = await import("./autoRefresh");
  const waiting = h.pipeline("queued-1");
  waiting.merge!.refresh = refreshReservation(waiting, MAIN_1, HEAD_A, T0, "main");
  waiting.merge!.state = "refreshing";
  h.prs.get(13)!.mergeStateStatus = "CLEAN";
  await h.run(10 * MERGE_POLL_MS, () => h.merge("queued-2")!.state === "merged");
  expect(h.merges().map(args => args[2])).toEqual(["13"]);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-1")).toMatchObject({ state: "refreshing", reason: "waiting for repository capacity held by refresh refresh-1" });
  h.pipeline("refresh-1").cursor!.stageId = "review";
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect(h.merge("queued-1")!.refresh!.pipelineId).toBe("refresh-2");
});

test("a main move refreshes only the queue head across repeated sweeps", async () => {
  const h = queuedRefreshes();
  await h.run(5 * MERGE_POLL_MS);
  h.setBase(MAIN_2);
  await h.run(5 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-1")).toMatchObject({ state: "checking", reviewedHead: HEAD_A, head: HEAD_A });
  expect(h.calls.filter(args => args[0] === "pr" && args[1] === "view").some(args => args[2] === "12")).toBe(true);
  expect(h.merge("queued-1")!.reason).toContain("refresh-1");
});

test("a merged head releases the next refresh", async () => {
  const h = queuedRefreshes();
  await h.sweep();
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").merge = { ...h.merge("queued-0")!, state: "merged" };
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect(h.merge("queued-1")?.state).toBe("refreshing");
});

test("two refresh slots are honoured and larger limits are capped", async () => {
  for (const concurrency of [2, 20]) {
    resetAutoMergeForTests();
    const h = queuedRefreshes();
    Object.assign(h.ports, { refreshConcurrency: concurrency });
    await h.run(5 * MERGE_POLL_MS);
    expect(h.creates).toHaveLength(2);
  }
});

test.each([0, -1, Number.NaN, 1.9])("refresh concurrency %s retains one head slot", async refreshConcurrency => {
  const h = queuedRefreshes();
  Object.assign(h.ports, { refreshConcurrency });
  await h.run(5 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-1")).toMatchObject({ state: "checking", reviewedHead: HEAD_A, head: HEAD_A });
});

test.each(["closed", "needs_decision"] as const)("a %s head refresh retains its reason and releases the next PR", async state => {
  const h = queuedRefreshes();
  await h.sweep();
  h.pipeline("refresh-1").state = state;
  h.pipeline("refresh-1").stateDetail = "Resolution needs a decision";
  await h.sweep();
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reason: state === "closed" ? MERGE_REASONS.refreshClosed : "Resolution needs a decision" });
  expect(h.creates).toHaveLength(2);
});

for (const refusal of ["hidden", "setting moved"] as const) for (const refreshConcurrency of [1, 2]) {
  test(`a completed refresh refused admission by ${refusal} releases the next PR at concurrency ${refreshConcurrency}`, async () => {
    const h = queuedRefreshes();
    Object.assign(h.ports, { refreshConcurrency });
    await h.sweep();
    const child = h.pipeline("refresh-1");
    child.state = "completed";
    child.closedAt = iso(T0);
    child.delivery!.active = false;
    if (refusal === "hidden") child.hiddenAt = iso(T0);
    else h.setSetting({ changedAt: iso(T0 + 1) });

    await h.sweep();
    const stoppedAt = h.merge("queued-0")!.updatedAt;
    await h.run(5 * MERGE_POLL_MS);
    expect(h.merge("refresh-1")).toBeUndefined();
    expect(h.merge("queued-0")).toMatchObject({ state: "blocked", reviewedHead: HEAD_A,
      reason: `Refresh was not admitted: ${refusal === "hidden" ? "lane is hidden" : "lane did not complete after the merge setting was enabled"}` });
    expect(h.creates).toHaveLength(refreshConcurrency + 1);
    expect((h.creates[refreshConcurrency]!.request as CreatePipelineRequest).delivery?.pr).toBe(11 + refreshConcurrency);
    expect(h.merge(`queued-${refreshConcurrency}`)?.state).toBe("refreshing");
    expect(h.merge(`queued-${refreshConcurrency + 1}`)).toMatchObject({ state: "checking", reviewedHead: HEAD_A, head: HEAD_A });
    expect(h.merge("queued-0")!.updatedAt).toBe(stoppedAt);
    expect(h.writes).toHaveLength(0);
  });
}

for (const change of ["visible", "running", "different base"] as const) test(`a completed refresh admission refusal is rechecked under the original's lock: ${change}`, async () => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  const child = h.pipeline("refresh-1");
  child.state = "completed";
  child.delivery!.active = false;
  child.hiddenAt = iso(T0);
  const mutate = h.ports.mutate;
  let raced = false;
  h.ports.mutate = async (id, apply) => {
    if (id === "queued-0" && !raced) {
      raced = true;
      if (change === "visible") h.pipeline(child.id).hiddenAt = null;
      else if (change === "running") h.pipeline(child.id).state = "running";
      else h.pipeline(child.id).refreshOf!.base = MAIN_2;
    }
    return mutate(id, apply);
  };
  await h.sweep();
  expect(raced).toBe(true);
  expect(h.merge("queued-0")).toMatchObject({ state: "refreshing", reason: null });
  expect(h.creates).toHaveLength(change === "running" ? 1 : 2);
  expect(h.writes).toHaveLength(0);
});

test("a completed refresh awaiting admission releases refresh capacity and acquires its own check clock", async () => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  const child = h.pipeline("refresh-1");
  child.state = "completed";
  child.delivery!.active = false;
  child.lastPassedCommit = "b".repeat(40);
  Object.assign(h.prs.get(11)!, { head: child.lastPassedCommit, mergeStateStatus: "CLEAN", checks: [] });
  const mutate = h.ports.mutate;
  let holdAdmission = true;
  h.ports.mutate = async (id, apply) => id === child.id && holdAdmission ? false : mutate(id, apply);
  await h.sweep();
  expect(h.merge(child.id)).toBeUndefined();
  expect(h.merge("queued-0")?.state).toBe("refreshing");
  expect(h.creates).toHaveLength(2);
  holdAdmission = false;
  await h.run(2 * MERGE_POLL_MS);
  expect(h.merge(child.id)).toMatchObject({ state: "waiting-checks", reviewedHead: child.lastPassedCommit });
  expect(h.merge("queued-0")?.state).toBe("waiting-checks");
  expect(h.merge("queued-1")).toMatchObject({ state: "refreshing", reviewedHead: HEAD_A, head: null });
  expect(h.creates).toHaveLength(2);
  expect(h.writes).toHaveLength(0);
});

test.each(["closed", "needs_decision"] as const)("a hidden original releases its %s refresh with the failure reason", async state => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  h.pipeline("queued-0").hiddenAt = iso(T0);
  h.pipeline("refresh-1").state = state;
  h.pipeline("refresh-1").stateDetail = "Resolution needs a decision";
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("queued-0")).toMatchObject({ state: "blocked",
    reason: state === "closed" ? MERGE_REASONS.refreshClosed : "Resolution needs a decision" });
  expect(h.creates).toHaveLength(2);
  expect((h.creates[1]!.request as CreatePipelineRequest).delivery?.pr).toBe(12);
  expect(h.merge("queued-2")?.head).toBe(HEAD_A);
});

test.each([1, 2])("closed originals retain their active refresh slots at concurrency %s", async refreshConcurrency => {
  const h = queuedRefreshes(undefined, 4);
  Object.assign(h.ports, { refreshConcurrency });
  await h.sweep();
  for (let i = 0; i < refreshConcurrency; i++) h.pipeline(`queued-${i}`).state = "closed";
  await h.run(5 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(refreshConcurrency);
  expect(h.merge(`queued-${refreshConcurrency}`)).toMatchObject({ state: "checking", head: HEAD_A });
});

test("an out-of-window refresh permits clean merges and external landing recovery", async () => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  h.pipeline("queued-0").merge!.requestedAt = iso(T0 + 100);
  h.prs.get(12)!.mergeStateStatus = "CLEAN";
  h.prs.get(13)!.state = "MERGED";
  const owner = structuredClone(h.pipeline("refresh-1"));
  await h.sweep();
  expect(h.merge("queued-1")).toMatchObject({ state: "waiting-checks", head: HEAD_A, readAt: iso(T0), headSeenAt: iso(T0) });
  await h.sweep();
  expect(h.merge("queued-2")).toMatchObject({ state: "merged", by: "outside", mergedHead: HEAD_A,
    readAt: iso(T0), nextReadAt: null });
  await h.run(10 * MERGE_POLL_MS, () => h.merge("queued-1")?.state === "merged");
  expect(h.merge("queued-1")).toMatchObject({ state: "merged", reason: null });
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
  expect(h.creates).toHaveLength(1);
  expect(h.pipeline("refresh-1")).toEqual(owner);
});

test("an expired unknown head is read ahead of unread followers despite a future poll", async () => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "UNKNOWN", mergeable: null });
  Object.assign(h.merge("queued-1")!, { head: HEAD_A, headSeenAt: iso(T0), nextReadAt: iso(T0 + 2 * MERGE_WAIT_LIMIT_MS) });
  h.advance(MERGE_WAIT_LIMIT_MS);
  await h.sweep();
  expect(h.merge("queued-1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.checksTimeout,
    readAt: iso(h.now()), nextReadAt: null });
  expect(h.creates).toHaveLength(1);
  expect(h.writes).toEqual([]);
});

test("queued followers retain a readiness reason until their own checks replace it", async () => {
  const h = queuedRefreshes(undefined, 3);
  await h.sweep();
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" });
  h.prs.get(13)!.mergeStateStatus = "CLEAN";
  await h.sweep();
  const reason = "waiting for merge readiness poll";
  expect(h.merge("queued-2")).toMatchObject({ state: "queued", reason, readAt: null, nextReadAt: null, attempts: 0 });
  expect(h.merge("queued-1")!.reason).toBe(`${MERGE_REASONS.conflict}; waiting for repository capacity held by refresh refresh-1`);
  // A carrier replacement does not falsely make the clean follower wait on it.
  const nextHead = structuredClone(h.pipeline("queued-1"));
  nextHead.id = "head-successor";
  nextHead.delivery!.ownerId = nextHead.id;
  h.remove("queued-1");
  h.add(nextHead);
  await h.sweep();
  expect(h.merge("queued-2")).toMatchObject({ state: "waiting-checks", reason: "waiting for checks to settle", readAt: iso(T0) });
  const retained = structuredClone(h.merge("queued-2"));
  let followerWrites = 0;
  const mutate = h.ports.mutate;
  h.ports.mutate = async (id, change) => {
    const changed = await mutate(id, change);
    if (id === "queued-2" && changed) followerWrites++;
    return changed;
  };
  h.advance(1);
  await h.sweep();
  expect(h.merge("queued-2")).toEqual(retained);
  expect(followerWrites).toBe(0);
  expect(h.writes).toEqual([]);

  const holder = structuredClone(h.pipeline("refresh-1"));
  holder.id = "refresh-replacement";
  holder.delivery!.ownerId = holder.id;
  h.remove("refresh-1");
  h.add(holder);
  h.merge("queued-0")!.refresh!.pipelineId = holder.id;
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("head-successor")!.reason).toBe(`${MERGE_REASONS.conflict}; waiting for repository capacity held by refresh ${holder.id}`);
  await h.run(10 * MERGE_POLL_MS, () => h.merge("queued-2")?.state === "merged");
  expect(h.merges().map(args => args[2])).toEqual(["13"]);
  expect(h.merge("queued-2")).toMatchObject({ state: "merged", reason: null });
  h.pipeline(holder.id).cursor!.stageId = "review";
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("head-successor")).toMatchObject({ state: "refreshing", reason: null });
});

test("a clean follower in the second polling slot retains its FIFO explanation", async () => {
  const h = queuedRefreshes(["ci"]);
  Object.assign(h.ports, { refreshConcurrency: 2 });
  h.prs.get(11)!.mergeStateStatus = "CLEAN";
  h.prs.get(11)!.checks = [{ name: "ci", status: "IN_PROGRESS" }];
  h.prs.get(12)!.mergeStateStatus = "CLEAN";
  await h.sweep();
  h.advance(MERGE_SETTLE_MS);
  await h.sweep();
  expect(h.merge("queued-1")).toMatchObject({ state: "queued", head: HEAD_A,
    reason: "queued behind PR #11 (pipeline queued-0)" });
  const retained = structuredClone(h.merge("queued-1"));
  h.advance(1);
  await h.sweep();
  expect(h.merge("queued-1")).toEqual(retained);
  expect(h.creates).toEqual([]);
  expect(h.writes).toEqual([]);
  h.prs.get(11)!.checks = [green("ci")];
  await h.run(5 * MERGE_POLL_MS, () => h.merges().length === 2);
  expect(h.merges().map(args => args[2])).toEqual(["11", "12"]);
  expect(h.merge("queued-1")).toMatchObject({ state: "merged", reason: null });
});

test.each(["retry", "cancel", "running"] as const)("a queued explanation preserves a racing %s", async change => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  h.pipeline("queued-0").merge!.requestedAt = iso(T0 + 100);
  const mutate = h.ports.mutate;
  let raced = false;
  let retained: PipelineMerge | undefined;
  h.ports.mutate = async (id, apply) => {
    if (id === "queued-2" && !raced) {
      raced = true;
      const current = h.pipeline(id);
      if (change === "retry") current.merge!.attempts++;
      else if (change === "cancel") current.merge!.state = "cancelled";
      else current.state = "running";
      current.merge!.reason = "new operator decision";
      retained = structuredClone(current.merge);
    }
    return mutate(id, apply);
  };
  await h.sweep();
  expect(raced).toBe(true);
  expect(h.merge("queued-2")).toEqual(retained);
  expect(h.writes).toEqual([]);
});

test.each(["BEHIND", "DIRTY"])("an out-of-window refresh defers a %s head without losing its blocker or owner", async mergeStateStatus => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  h.pipeline("queued-0").merge!.requestedAt = iso(T0 + 100);
  Object.assign(h.prs.get(12)!, { mergeStateStatus, mergeable: mergeStateStatus === "DIRTY" ? "CONFLICTING" : "MERGEABLE" });
  const owner = structuredClone(h.pipeline("refresh-1"));
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("queued-1")).toMatchObject({ state: "checking", head: HEAD_A });
  expect(typeof h.merge("queued-1")!.readAt).toBe("string");
  expect(h.merge("queued-1")!.refresh).toBeUndefined();
  expect(h.merge("queued-1")!.reason).toContain("refresh-1");
  expect(h.merge("queued-1")!.reason).toContain(mergeStateStatus === "DIRTY" ? MERGE_REASONS.conflict : "behind");
  expect(h.creates).toHaveLength(1);
  expect(h.writes).toEqual([]);
  expect(h.merges()).toEqual([]);
  expect(h.pipeline("refresh-1")).toEqual(owner);
  expect(h.merge("queued-2")).toMatchObject({ state: "checking", head: HEAD_A });

  h.pipeline("refresh-1").state = "closed";
  h.pipeline("refresh-1").delivery!.active = false;
  await h.sweep();
  expect(h.merge("queued-1")!.state).toBe("refreshing");
  expect(h.creates).toHaveLength(2);
  expect((h.creates[1]!.request as CreatePipelineRequest).delivery?.pr).toBe(12);
  expect(h.writes).toEqual([]);
});

test.each([false, true])("an out-of-window refresh permits an expired failed read, preserving a racing retry: %s", async retry => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  h.pipeline("queued-0").merge!.requestedAt = iso(T0 + 100);
  Object.assign(h.merge("queued-1")!, { head: HEAD_A, headSeenAt: iso(T0 - MERGE_WAIT_LIMIT_MS),
    lastChecks: ["ci"], nextReadAt: iso(T0 + MERGE_WAIT_LIMIT_MS) });
  const owner = structuredClone(h.pipeline("refresh-1"));
  const run = h.ports.run;
  let read = false;
  h.ports.run = async args => {
    if (args[0] !== "pr" || args[1] !== "view" || args[2] !== "12") return run(args);
    await Promise.resolve();
    read = true;
    if (retry) Object.assign(h.merge("queued-1")!, { attempts: 1, head: null, headSeenAt: null, state: "queued", nextReadAt: null });
    throw new Error("fixture forge unavailable");
  };
  await h.sweep();
  expect(read).toBe(true);
  expect(h.merge("queued-1")).toMatchObject(retry
    ? { state: "queued", attempts: 1, headSeenAt: null, readFailures: 0 }
    : { state: "queued", reason: "GitHub read failed: details withheld for privacy", nextReadAt: iso(T0 + MERGE_POLL_MS), readFailures: 1 });
  expect(h.creates).toHaveLength(1);
  expect(h.writes).toEqual([]);
  expect(h.merges()).toEqual([]);
  expect(h.pipeline("refresh-1")).toEqual(owner);
});

test("a green conflicting PR keeps waiting with its conflict and capacity holder", async () => {
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  h.pipeline("queued-0").merge!.requestedAt = iso(T0 + 100);
  Object.assign(h.prs.get(12)!, { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" });
  const owner = structuredClone(h.pipeline("refresh-1"));
  await h.sweep();
  h.advance(MERGE_WAIT_LIMIT_MS);
  await h.run(4 * MERGE_POLL_MS);
  expect(h.merge("queued-1")).toMatchObject({ state: "checking", headSeenAt: null,
    reason: `${MERGE_REASONS.conflict}; waiting for repository capacity held by refresh refresh-1` });
  expect(h.creates).toHaveLength(1);
  expect(h.writes).toEqual([]);
  expect(h.merges()).toEqual([]);
  expect(h.pipeline("refresh-1")).toEqual(owner);
});

test("an out-of-window refresh defers an unattached reservation until capacity returns", async () => {
  const h = queuedRefreshes(undefined, 4);
  h.setCreateMode("throw");
  await h.sweep();
  const reservation = structuredClone(h.merge("queued-0")!.refresh!);
  h.pipeline("queued-0").merge!.requestedAt = iso(T0 + 100);
  h.setCreateMode("ok");
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  const owner = structuredClone(h.pipeline("refresh-1"));

  h.pipeline("queued-0").merge!.requestedAt = iso(T0 - 1);
  await h.run(5 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(2);
  expect(h.merge("queued-0")!.refresh).toEqual(reservation);
  expect(h.pipeline("refresh-1")).toEqual(owner);
  expect(h.writes).toEqual([]);
  expect(h.merges()).toEqual([]);

  h.pipeline("refresh-1").state = "closed";
  h.pipeline("refresh-1").delivery!.active = false;
  await h.sweep();
  expect(h.creates).toHaveLength(3);
  expect(h.merge("queued-0")!.refresh!.pipelineId).toBe("refresh-2");
});

test("out-of-window refresh capacity is reconstructed after a process restart", async () => {
  if (process.env.MERGE_CAPACITY_RESTART_FIXTURE) {
    const stored = JSON.parse(fs.readFileSync(process.env.MERGE_CAPACITY_RESTART_FIXTURE, "utf8")) as { lanes: Pipeline[]; prs: PullRequest[] };
    const h = harness(stored);
    h.prs.get(12)!.mergeStateStatus = "CLEAN";
    const owner = structuredClone(h.pipeline("refresh-1"));
    await h.run(12 * MERGE_POLL_MS, () => h.merge("queued-1")!.state === "merged");
    expect(h.merge("queued-1")).toMatchObject({ state: "merged", head: HEAD_A, reason: null });
    expect(h.creates).toEqual([]);
    expect(h.merges().map(args => args[2])).toEqual(["12"]);
    expect(h.merge("queued-2")!.reason).toContain("refresh-1");
    expect(h.pipeline("refresh-1")).toEqual(owner);
    return;
  }
  const h = queuedRefreshes(undefined, 4);
  await h.sweep();
  h.pipeline("queued-0").merge!.requestedAt = iso(T0 + 100);
  const lanes = h.ports.loadPipelines();
  const fixture = path.join(sandbox, "merge-capacity-restart.json");
  fs.writeFileSync(fixture, JSON.stringify({ lanes, prs: lanes.map(lane => h.prs.get(lane.delivery!.target.pr!)) }));
  const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", "^out-of-window refresh capacity is reconstructed after a process restart$"], {
    env: { ...process.env, MERGE_CAPACITY_RESTART_FIXTURE: fixture }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
});

test("an archived original preserves its completed refresh's queue position", async () => {
  const h = queuedRefreshes();
  await h.sweep();
  const archived = structuredClone(h.pipeline("queued-0"));
  h.remove(archived.id);
  const ancestryReads: string[][] = [];
  Object.assign(h.ports, { loadRefreshAncestors: (ids: readonly string[]) => {
    ancestryReads.push([...ids]);
    return ids.includes(archived.id) ? [archived] : [];
  } });
  const child = h.pipeline("refresh-1");
  child.state = "completed";
  child.closedAt = iso(T0 + 10 * MERGE_POLL_MS);
  child.delivery!.active = false;
  child.lastPassedCommit = "b".repeat(40);
  Object.assign(h.prs.get(11)!, { head: child.lastPassedCommit, mergeStateStatus: "CLEAN", checks: [] });
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(ancestryReads).toEqual([[archived.id]]);
  expect(h.merge("refresh-1")?.state).toBe("waiting-checks");
  expect(h.creates).toHaveLength(1);
  expect(h.merge("queued-1")?.head).toBeNull();
});

test("a refreshed carrier keeps the head slot when main moves again", async () => {
  const h = queuedRefreshes();
  await h.sweep();
  const head = "b".repeat(40);
  Object.assign(h.pipeline("refresh-1"), { state: "completed", lastPassedCommit: head });
  h.pipeline("refresh-1").delivery!.active = false;
  Object.assign(h.prs.get(11)!, { head, mergeStateStatus: "CLEAN", checks: [] });
  await h.sweep();
  h.setBase(MAIN_2);
  h.prs.get(11)!.mergeStateStatus = "BEHIND";
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.creates).toHaveLength(2);
  expect((h.creates[1]!.request as CreatePipelineRequest).delivery?.pr).toBe(11);
  expect(h.merge("queued-1")?.state).toBe("queued");
});

test("a second ready slot merges while refresh slots remain full", async () => {
  const h = queuedRefreshes();
  Object.assign(h.ports, { refreshConcurrency: 2 });
  h.prs.get(12)!.mergeStateStatus = "CLEAN";
  await h.run(15 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.creates).toHaveLength(2);
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
  expect(h.merge("queued-1")).toMatchObject({ state: "merged", reason: null });
  expect(h.merge("queued-2")?.state).toBe("refreshing");
});

test("persisted refresh reservations replay only within the head limit", async () => {
  const h = queuedRefreshes();
  h.setCreateMode("throw");
  await h.sweep();
  const reservation = structuredClone(h.merge("queued-0")!.refresh!);
  for (let index = 1; index < 12; index++) {
    const merge = h.pipeline(`queued-${index}`).merge!;
    merge.state = "refreshing";
    merge.refresh = { ...reservation, key: `refresh-reservation-${index}` };
  }
  h.setCreateMode("ok");
  await h.run(5 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(2); // First failed call, then the head replay.
  expect(h.merge("queued-0")!.refresh!.pipelineId).toBe("refresh-1");
  expect(h.merge("queued-1")!.refresh!.pipelineId).toBeNull();
});

test("a published refresh owns the extended head only after its resolution review", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  const head = "b".repeat(40);
  Object.assign(h.prs.get(11)!, { head, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
  h.pipeline("refresh-1").lastPassedCommit = head;
  const reviewAttempt = { ...h.pipeline("refresh-1").runs[1]!.attempts[0]!, reviewHeadSha: head };
  h.pipeline("refresh-1").runs[1]!.attempts = [];
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("finished")!.chain).toEqual([HEAD_A]);
  expect(h.merges()).toHaveLength(0);
  h.pipeline("refresh-1").runs[1]!.attempts = [reviewAttempt];
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("refresh-1")).toMatchObject({ state: "merged", chain: [head], reviewedHead: head, mergedHead: head });
  expect(h.merge("finished")).toMatchObject({ state: "merged", chain: [HEAD_A], mergedHead: head });
  expect(h.merges()).toHaveLength(1);
});

test("a refresh closed after publication blocks before resolution review", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  Object.assign(h.prs.get(11)!, { head: "b".repeat(40), mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
  h.pipeline("refresh-1").runs[1]!.attempts = [];
  h.pipeline("refresh-1").state = "closed";
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.refreshClosed });
  expect(h.merge("refresh-1")).toBeUndefined();
  expect(h.merge("finished")!.chain).toEqual([HEAD_A]);
  expect(h.merges()).toHaveLength(0);
});

test("a foreign push after refresh review still blocks with headChanged", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").lastPassedCommit = "b".repeat(40);
  h.pipeline("refresh-1").delivery!.active = false;
  Object.assign(h.prs.get(11)!, { head: "c".repeat(40), mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("refresh-1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
  expect(h.merges()).toHaveLength(0);
});


test("a machine main merge outside refresh lineage automatically gets resolution review", async () => {
  const h = harness({ lanes: [finished()], prs: [openPr(11)] });
  await h.sweep();
  const head = "b".repeat(40);
  h.commits.set(head, { parents: [HEAD_A, MAIN_1], committer: "", identity: { name: "Delegatus", email: ["noreply", "delegatus.invalid"].join("@") } });
  h.prs.get(11)!.head = head;
  await h.run(2 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("finished")).toMatchObject({ state: "refreshing", chain: [HEAD_A], refresh: { head: HEAD_A, base: MAIN_1 } });
  expect(h.merges()).toHaveLength(0);
  h.pipeline("refresh-1").lastPassedCommit = head;
  h.pipeline("refresh-1").runs[1]!.attempts[0]!.reviewHeadSha = head;
  h.pipeline("refresh-1").state = "completed";
  h.pipeline("refresh-1").delivery!.active = false;
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("refresh-1")).toMatchObject({ state: "merged", chain: [head] });
  expect(h.merge("finished")!.state).toBe("merged");
});


test.each(["foreign identity", "wrong first parent", "wrong base", "one parent"])("an unrelated head keeps headChanged: %s", async change => {
  const h = harness({ lanes: [finished()], prs: [openPr(11)] });
  await h.sweep();
  const head = "b".repeat(40);
  const parents = change === "one parent" ? [HEAD_A] : [change === "wrong first parent" ? "c".repeat(40) : HEAD_A, change === "wrong base" ? MAIN_2 : MAIN_1];
  h.commits.set(head, { parents, committer: "", identity: { name: change === "foreign identity" ? "Other tool" : "Delegatus", email: ["noreply", "delegatus.invalid"].join("@") } });
  h.prs.get(11)!.head = head;
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged, chain: [HEAD_A] });
  expect(h.creates).toHaveLength(0);
  expect(h.merges()).toHaveLength(0);
});

test("closing the automatic resolution review of a published machine merge never merges it", async () => {
  const h = harness({ lanes: [finished()], prs: [openPr(11)] });
  await h.sweep();
  const head = "b".repeat(40);
  h.commits.set(head, { parents: [HEAD_A, MAIN_1], committer: "", identity: { name: "Delegatus", email: ["noreply", "delegatus.invalid"].join("@") } });
  h.prs.get(11)!.head = head;
  await h.run(2 * MERGE_POLL_MS);
  h.pipeline("refresh-1").runs[1]!.attempts = [];
  h.pipeline("refresh-1").state = "closed";
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("finished")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.refreshClosed, chain: [HEAD_A] });
  expect(h.merge("finished")!.reason).toContain("resolution review");
  expect(h.merges()).toHaveLength(0);
});


test("an exhausted resolution review cannot merge before its final fix passes", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  await h.sweep();
  const child = h.pipeline("refresh-1");
  child.state = "completed";
  child.delivery!.active = false;
  child.lastPassedCommit = "b".repeat(40);
  const review = child.runs[1]!.attempts[0]!;
  review.state = "failed";
  review.budgetSpent = true;
  const fix = child.runs.find(run => run.stageId === "fix")!;
  fix.attempts.push({ ...child.runs[0]!.attempts[0]!, state: "failed",
    activatedBy: { edge: "fail", budgetSpent: true, stageId: "review", attempt: review.n } });
  Object.assign(h.prs.get(11)!, { head: child.lastPassedCommit, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
  await h.run(10 * MERGE_POLL_MS);
  expect(h.merge("refresh-1")).toBeUndefined();
  expect(h.merge("finished")!.state).toBe("blocked");
  expect(h.merges()).toHaveLength(0);
});

/* Role rows as the registry would resolve them for a project: merger and
   reviewer only, so a stage that fell back to another row would show it. */
function roleRows(rows: Record<string, { engine: "claude" | "codex"; model: string; effort: string; serviceTier?: string }>) {
  return (roleId: string) => rows[roleId] ? { ...rows[roleId]!, access: roleId === "reviewer" ? "read-only" as const : "read-write" as const,
    promptScaffold: `${roleId} fixture guidance` } : roleId === "builder"
    ? { engine: "codex" as const, model: "gpt-6.1-sol", effort: "xhigh", serviceTier: "ultrafast", access: "read-write" as const, promptScaffold: "builder fixture guidance" }
    : null;
}

test.each([
  ["claude", { merger: { engine: "claude", model: "opus", effort: "high" }, reviewer: { engine: "claude", model: "opus", effort: "medium" } }],
  ["codex", { merger: { engine: "codex", model: "gpt-6.1-sol", effort: "medium", serviceTier: "priority" }, reviewer: { engine: "codex", model: "gpt-6.1-sol", effort: "low" } }],
] as const)("refresh stages take the project's %s role runtime, as an ordinary stage with that role does", async (_engine, rows) => {
  const { refreshRequest } = await import("./autoRefresh");
  const { normalizeStages } = await import("@/lib/pipelines/engine");
  const value = finished();
  value.merge = { prNumber: 11, refresh: { base: MAIN_1, head: HEAD_A } } as PipelineMerge;
  const request = refreshRequest(value);
  for (const stage of request.stages) {
    for (const field of ["engine", "model", "effort", "serviceTier", "preferredServiceTier", "account"] as const) expect(stage[field]).toBeUndefined();
  }
  const lookup = roleRows(rows as Parameters<typeof roleRows>[0]);
  const refresh = normalizeStages(request.stages, lookup, undefined, undefined, value.project);
  expect(refresh.error).toBeUndefined();
  const ordinary = normalizeStages([
    { id: "merge", kind: "run", role: { roleId: "merger" }, prompt: "merge", next: "check", onFail: null },
    { id: "check", kind: "run", role: { roleId: "reviewer" }, prompt: "review", next: null, onFail: null },
  ], lookup, undefined, undefined, value.project);
  expect(ordinary.error).toBeUndefined();
  const runtime = (stage: Pipeline["stages"][number]) => {
    const { engine, model, effort, serviceTier, preferredServiceTier } = stage.effectiveRole;
    return { engine, model, effort, serviceTier, preferredServiceTier };
  };
  const [merger, reviewer] = ordinary.stages!.map(runtime);
  expect(refresh.stages!.map(runtime)).toEqual([merger, reviewer, merger]);
  expect(merger).toMatchObject({ engine: rows.merger.engine, model: rows.merger.model, effort: rows.merger.effort });
  expect(reviewer).toMatchObject({ engine: rows.reviewer.engine, model: rows.reviewer.model, effort: rows.reviewer.effort });
  expect(refresh.stages!.map(stage => stage.effectiveRole.roleId)).toEqual(["merger", "reviewer", "merger"]);
  if (rows.merger.engine === "claude") {
    for (const stage of refresh.stages!) {
      expect(stage.effectiveRole.serviceTier).toBeUndefined();
      expect(stage.effectiveRole.preferredServiceTier).toBeUndefined();
    }
  } else {
    expect(merger!.serviceTier).toBe("priority");
    expect(reviewer!.serviceTier).toBeUndefined();
  }
});

const mergerScope = (prs: string | null, project: string | null = "repo-fixture") =>
  ({ conversationId: "conversation_batch-merger", project, prs });

test("no refresh lane starts for a PR a live batch merger of the project holds, and one starts once it ends", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  let scopes = [mergerScope(`9@${HEAD_B}, 11@${HEAD_A}`)];
  Object.assign(h.ports, { mergerScopes: () => scopes });
  await h.sweep();
  expect(h.creates).toEqual([]);
  expect(h.merge("finished")).toMatchObject({ state: "checking",
    reason: `${MERGE_REASONS.conflict}; refresh held: live merger conversation_batch-merger holds PR #11 in its authorized scope` });
  expect(h.merge("finished")!.refresh).toBeUndefined();
  await h.run(3 * MERGE_POLL_MS);
  expect(h.creates).toEqual([]);
  scopes = [];
  await h.run(2 * MERGE_POLL_MS, () => h.creates.length > 0);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("finished")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-1" } });
});

test.each([
  ["another PR", mergerScope(`12@${HEAD_A}`)],
  ["another project", mergerScope(`11@${HEAD_A}`, "repo-other")],
  ["an unscoped merger", mergerScope("")],
])("a live merger holding %s leaves the refresh to start", async (_case, scope) => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  Object.assign(h.ports, { mergerScopes: () => [scope] });
  await h.sweep();
  expect(h.creates).toHaveLength(1);
  expect(h.merge("finished")).toMatchObject({ state: "refreshing", refresh: { pipelineId: "refresh-1" } });
});

test.each([
  ["the registry read fails", () => { throw new Error("registry busy"); }, "refresh skipped: merger ownership of PR #11 could not be read: registry busy"],
  ["the merger recorded no role parameters", () => [mergerScope(null)], "refresh skipped: live merger conversation_batch-merger recorded no authorized PR scope, so its ownership of PR #11 could not be read"],
  ["the scope is not N@sha pairs", () => [mergerScope("11 and the rest")], "refresh skipped: live merger conversation_batch-merger has an unreadable authorized PR scope, so its ownership of PR #11 could not be read"],
  ["the merger names the PR but no project", () => [mergerScope(`11@${HEAD_A}`, null)], "refresh skipped: live merger conversation_batch-merger names PR #11 but no project, so its ownership could not be read"],
])("refresh is skipped with its reason recorded when %s", async (_case, scopes, reason) => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  Object.assign(h.ports, { mergerScopes: scopes });
  await h.sweep();
  expect(h.creates).toEqual([]);
  expect(h.merge("finished")).toMatchObject({ state: "checking", reason: `${MERGE_REASONS.conflict}; ${reason}` });
});

test("a merger that takes the PR after the reservation keeps the reserved refresh from being created", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  let reads = 0;
  // The reservation reads no hold; the merger appears before creation.
  Object.assign(h.ports, { mergerScopes: () => (reads++ === 0 ? [] : [mergerScope(`11@${HEAD_A}`)]) });
  await h.sweep();
  expect(reads).toBe(2);
  expect(h.creates).toEqual([]);
  expect(h.merge("finished")).toMatchObject({ state: "refreshing",
    reason: "refresh held: live merger conversation_batch-merger holds PR #11 in its authorized scope", refresh: { pipelineId: null } });
  Object.assign(h.ports, { mergerScopes: () => [] });
  await h.run(2 * MERGE_POLL_MS, () => h.creates.length > 0);
  expect(h.creates).toHaveLength(1);
  expect(h.merge("finished")!.refresh!.pipelineId).toBe("refresh-1");
});

test("live merger scopes come from the registry's live hosts and the role parameters recorded at spawn", async () => {
  const { liveMergerScopes } = await import("@/lib/runtime/checkoutMergerRecovery");
  const conversation = (id: string, sessionId: string, role: string | null, profile: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
    id, engine: "claude", agentRole: role, supersededBy: null, continuityPaths: [], projectOwnership: null,
    generations: [{ id: sessionId, path: `/transcripts/${sessionId}.jsonl`, accountId: null, launchProfile: profile, historyHash: null, host: null, createdAt: iso(T0), archivedAt: null }],
    ...extra,
  });
  const entry = (sessionId: string, status: string) => ({ key: { engine: "claude", sessionId }, artifactPath: `/transcripts/${sessionId}.jsonl`, cwd: "/fixture/repository", status });
  const profile = (params?: Record<string, string>) => ({ cwd: "/fixture/repository", project: "repo-fixture", ...(params ? { agentMemoryRoleParams: params } : {}) });
  const file = {
    conversations: {
      conversation_scoped: conversation("conversation_scoped", "s-scoped", "merger", profile({ prs: `11@${HEAD_A}` })),
      conversation_unscoped: conversation("conversation_unscoped", "s-unscoped", "merger", profile({})),
      conversation_legacy: conversation("conversation_legacy", "s-legacy", "merger", profile()),
      conversation_ended: conversation("conversation_ended", "s-ended", "merger", profile({ prs: `11@${HEAD_A}` })),
      conversation_builder: conversation("conversation_builder", "s-builder", "builder", profile({ prs: `11@${HEAD_A}` })),
      conversation_stage: conversation("conversation_stage", "s-stage", "merger", profile({ prs: `11@${HEAD_A}` })),
      conversation_replaced: conversation("conversation_replaced", "s-replaced", "merger", profile({ prs: `11@${HEAD_A}` }),
        { supersededBy: { conversationId: "conversation_scoped" } }),
    },
    entries: {
      "claude:s-scoped": entry("s-scoped", "idle"),
      "claude:s-unscoped": entry("s-unscoped", "live"),
      "claude:s-legacy": entry("s-legacy", "starting"),
      "claude:s-ended": entry("s-ended", "dead"),
      "claude:s-builder": entry("s-builder", "live"),
      "claude:s-stage": entry("s-stage", "live"),
      "claude:s-replaced": entry("s-replaced", "live"),
    },
    memberships: { conversation_stage: [{ kind: "pipeline", role: "merger", createdAt: iso(T0) }] },
    conversationAliases: {}, lineageEdges: {}, receipts: {},
  } as unknown as Parameters<typeof liveMergerScopes>[0];
  expect(liveMergerScopes(file).sort((a, b) => a.conversationId.localeCompare(b.conversationId))).toEqual([
    { conversationId: "conversation_legacy", project: "repo-fixture", prs: null },
    { conversationId: "conversation_scoped", project: "repo-fixture", prs: `11@${HEAD_A}` },
    { conversationId: "conversation_unscoped", project: "repo-fixture", prs: "" },
  ]);
});

test("automatic refresh carries the publication title separately from its local task", async () => {
  const { refreshRequest } = await import("./autoRefresh");
  const p = lane("publication-refresh");
  p.task = "Виправити публікацію"; p.prTitle = "Fix publication text";
  p.merge = { prNumber: 7, refresh: { base: MAIN_1, head: HEAD_A, baseBranch: "main" } } as PipelineMerge;
  p.delivery = { target: { branch: "refs/heads/pipeline/publication-refresh" } } as Pipeline["delivery"];
  const request = refreshRequest(p);
  expect(request.prTitle).toBe("Fix publication text");
  expect(request.task).toContain("Виправити публікацію");
});


test("durable integration keeps the original outcome when conflict work starts", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  h.enableIntegration();
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.merge("finished")?.integration?.outcomeId).toBe("finished");
});

test("durable integration preserves a colliding feature stage and its graph", async () => {
  const lane = finished();
  lane.stages.find(stage => stage.id === "build")!.next = "integration-review";
  lane.stages.find(stage => stage.id === "review")!.id = "integration-review";
  lane.runs.find(run => run.stageId === "review")!.stageId = "integration-review";
  const stages = structuredClone(lane.stages), runs = structuredClone(lane.runs);
  const h = harness({ lanes: [lane], prs: [conflicting()] });
  h.enableIntegration();
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.pipeline("finished").stages).toEqual(stages);
  expect(h.pipeline("finished").runs).toEqual(runs);
});

test("durable integration adopts an unstarted reservation without a successor", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  h.enableIntegration();
  h.setCreateMode("throw");
  await h.sweep();
  h.setCreateMode("ok");
  await h.sweep();
  expect(h.creates).toHaveLength(0);
  expect(h.ports.loadPipelines()).toHaveLength(1);
});


function completeIntegration(h: ReturnType<typeof harness>, id: string, head: string) {
  const p = h.pipeline(id), i = p.merge!.integration!;
  p.state = "completed"; p.cursor = null; p.closedAt = iso(T0); p.lastPassedCommit = head;
  p.delivery!.active = false;
  i.integratedHead = head; i.reviewedHead = head; i.state = "checking";
  i.binding = { stageId: "integration-review", attempt: i.cycles, launchId: `launch-${i.cycles}`, conversationId: `conversation_${i.cycles}` };
  p.merge!.chain.push(head); p.merge!.state = "queued"; p.merge!.head = null; p.merge!.nextReadAt = null;
  delete p.merge!.refresh;
  const run = p.runs.find(r => r.stageId === "integration-review")!;
  run.attempts.push({ n: i.cycles, state: "passed", reviewHeadSha: head } as Pipeline["runs"][number]["attempts"][number]);
}

test("durable integration twenty base changes and duplicate events keep one outcome and feature history", async () => {
  await mergeOwnerRestart("durable integration twenty base changes and duplicate events keep one outcome and feature history", async () => {
    const h = harness({ lanes: [finished()], prs: [conflicting()] }); h.enableIntegration();
    await h.sweep(); return h;
  }, async h => {
    h.enableIntegration();
    const history = structuredClone(h.pipeline("finished").runs.filter(r => ["build", "review"].includes(r.stageId)));
    const key = h.merge("finished")!.integration!.reservationKey;
    const baselineRss = process.memoryUsage().rss;
    let maxSweepCalls = 0, peakRss = baselineRss;
    for (let n = 1; n <= 20; n++) {
      const before = h.calls.length;
      const head = n.toString(16).padStart(40, "0");
      completeIntegration(h, "finished", head);
      h.prs.get(11)!.head = head;
      h.setBase((n + 100).toString(16).padStart(40, "0"));
      h.advance(MERGE_POLL_MS);
      await h.sweep(); await h.sweep();
      expect(h.ports.loadPipelines()).toHaveLength(1);
      expect(h.merge("finished")!.integration!.reservationKey).toBe(key);
      expect(h.merge("finished")!.integration!.cycles).toBe(n + 1);
      maxSweepCalls = Math.max(maxSweepCalls, h.calls.length - before);
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }
    expect(maxSweepCalls).toBeLessThanOrEqual(12);
    console.info("integration work probe", JSON.stringify({ corpus: "one synthetic outcome, twenty bases, duplicate sweeps", samples: 20,
      maxSweepCalls, baselineRss, peakRss, retainedBytes: JSON.stringify(h.pipeline("finished")).length }));
    expect(h.creates).toHaveLength(0);
    expect(h.pipeline("finished").runs.slice(0, history.length)).toEqual(history);
  });
});

test("durable integration resolves two batch items sequentially and a clean item can pass", async () => {
  const h = queuedRefreshes(undefined, 3); h.enableIntegration();
  h.prs.get(13)!.mergeable = "MERGEABLE"; h.prs.get(13)!.mergeStateStatus = "CLEAN";
  await h.sweep();
  expect(h.pipeline("queued-0").state).toBe("provisioning");
  expect(h.pipeline("queued-1").state).toBe("completed");
  await h.run(8 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merges().map(args => args[2])).toEqual(["13"]);
  completeIntegration(h, "queued-0", MAIN_2);
  Object.assign(h.prs.get(11)!, { head: MAIN_2, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: [{ name: "ci", status: "IN_PROGRESS" }] });
  await h.run(4 * MERGE_POLL_MS, () => h.pipeline("queued-1").state === "provisioning");
  expect(h.pipeline("queued-1").state).toBe("provisioning");
  expect(h.merge("queued-1")!.integration!.batch.owner).toBe("queued-0");
  expect(h.merge("queued-0")!.integration!.batch.cursor).toBeGreaterThanOrEqual(1);
  expect(h.creates).toHaveLength(0);
});

test("durable integration waits for a named predecessor while an independent item lands", async () => {
  const h = queuedRefreshes(undefined, 3); h.enableIntegration();
  const predecessor = h.pipeline("queued-0");
  predecessor.delivery!.target.branch = "refs/heads/predecessor";
  h.prs.get(12)!.base = "predecessor";
  for (const n of [12, 13]) { h.prs.get(n)!.mergeable = "MERGEABLE"; h.prs.get(n)!.mergeStateStatus = "CLEAN"; }
  await h.run(12 * MERGE_POLL_MS, () => h.merges().length === 1);
  expect(h.merges().map(args => args[2])).toEqual(["13"]);
  expect(h.merge("queued-1")!.reason).toContain("predecessor PR #11");
});

test("durable integration retains historical feature review but withholds landing on an unreviewed integrated tree", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] }); h.enableIntegration();
  await h.sweep();
  completeIntegration(h, "finished", MAIN_2);
  h.merge("finished")!.integration!.reviewedHead = null;
  Object.assign(h.prs.get(11)!, { head: MAIN_2, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
  await h.run(5 * MERGE_POLL_MS);
  expect(h.merges()).toHaveLength(0);
  expect(h.merge("finished")!.state).toBe("blocked");
  expect(h.pipeline("finished").runs.find(r => r.stageId === "review")!.attempts[0]!.state).toBe("passed");
});


test("durable integration a transitive base contract change on a CLEAN PR requires review despite identical feature diff", async () => {
  // The old boolean mock remains green after access() starts returning an
  // object. Different files merge cleanly; only current-base ancestry reveals
  // that the original review did not cover the changed contract.
  const feature = (access: () => unknown) => Boolean(access());
  expect(feature(() => false)).toBe(false);
  expect(feature(() => ({ allowed: false }))).toBe(true);
  const h = harness({ lanes: [finished()], prs: [openPr(11, { checks: [green("ci")] })], mergeBase: MAIN_1 });
  h.enableIntegration(); h.setBase(MAIN_2);
  await h.run(5 * MERGE_POLL_MS);
  expect(h.creates).toHaveLength(0);
  expect(h.pipeline("finished").state).toBe("provisioning");
  expect(h.merge("finished")!.integration!.desiredBase).toBe(MAIN_2);
  expect(h.merge("finished")!.integration!.reviewedHead).toBeNull();
  expect(h.merges()).toHaveLength(0);
});


test("durable integration resumes a compatible batch after a real process restart", async () => {
  await mergeOwnerRestart("durable integration resumes a compatible batch after a real process restart", async () => {
    const h = queuedRefreshes(undefined, 2); h.enableIntegration();
    await h.sweep();
    h.pipeline("queued-0").state = "needs_decision";
    h.merge("queued-0")!.integration!.state = "blocked";
    return h;
  }, async h => {
    h.enableIntegration();
    await h.run(5 * MERGE_POLL_MS, () => h.pipeline("queued-1").state === "provisioning");
    expect(h.pipeline("queued-1").state).toBe("provisioning");
    expect(h.merge("queued-0")!.integration!.batch.cursor).toBe(1);
    expect(h.creates).toHaveLength(0);
  });
});

test("durable integration reconciles a lost merge acknowledgement after restart without another write", async () => {
  await mergeOwnerRestart("durable integration reconciles a lost merge acknowledgement after restart without another write", async () => {
    const h = harness({ lanes: [finished()], prs: [conflicting()] }); h.enableIntegration();
    await h.sweep(); completeIntegration(h, "finished", MAIN_2);
    Object.assign(h.prs.get(11)!, { head: MAIN_2, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
    const run = h.ports.run, write = h.ports.write;
    let lost = false;
    h.ports.run = async args => {
      if (lost && args[0] === "pr" && args[1] === "view") throw new Error("readback unavailable");
      return run(args);
    };
    h.ports.write = async (args, repo, admit?: () => void) => {
      admit?.(); await write(args, repo); lost = true; throw new Error("merge acknowledgement lost");
    };
    await h.run(6 * MERGE_POLL_MS, () => lost);
    expect(h.writes).toHaveLength(1);
    expect(h.merge("finished")!.effectUncertain).toBe(true);
    return h;
  }, async h => {
    h.enableIntegration();
    await h.run(4 * MERGE_POLL_MS, () => h.merge("finished")!.state === "merged");
    expect(h.merge("finished")!.state).toBe("merged");
    expect(h.merge("finished")!.integration!.state).toBe("landed");
    expect(h.writes).toHaveLength(0);
    expect(h.creates).toHaveLength(0);
  });
});


test.each(["main", "release"])("durable integration an unknown main landing fences target %s across scopes", async base => {
  const h = queuedRefreshes(undefined, 2); h.enableIntegration();
  h.prs.get(11)!.mergeStateStatus = "CLEAN"; h.prs.get(12)!.mergeStateStatus = "CLEAN";
  await h.sweep();
  Object.assign(h.merge("queued-0")!, { state: "blocked", effectUncertain: true, targetBranch: "main", nextReadAt: null });
  h.pipeline("queued-1").project = "another-project-scope";
  h.prs.get(12)!.base = base;
  await h.run(6 * MERGE_POLL_MS);
  expect(h.merges().map(args => args[2])).toEqual(base === "release" ? ["12"] : []);
  expect(h.merge("queued-0")!.effectUncertain).toBe(true);
});


test("durable integration a matching persisted scope cannot land after its workspace grant is lost", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] }); h.enableIntegration();
  await h.sweep(); completeIntegration(h, "finished", MAIN_2);
  const p = h.pipeline("finished"); p.workspace = { memberId: "fixture-member", workspaceId: "missing-workspace" };
  const { integrationScope } = await import("@/lib/pipelines/integration"); p.merge!.integration!.scope = integrationScope(p);
  Object.assign(h.prs.get(11)!, { head: MAIN_2, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
  await h.run(6 * MERGE_POLL_MS);
  expect(h.writes).toHaveLength(0);
  expect(h.merge("finished")!.reason).toContain("workspace access denied");
});


test("durable integration recovers a newly outdated UNKNOWN head after its old checks time out", async () => {
  const { h } = unknownQueue(1, { current: true });
  h.enableIntegration();
  Object.assign(h.ports, { updateBase: undefined });
  h.prs.get(11)!.checks = [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }];
  await h.sweep();
  expect(h.pipeline("queued-0").state).toBe("completed");
  h.advance(MERGE_WAIT_LIMIT_MS);
  h.setBase(MAIN_2);
  await h.sweep();
  expect(h.creates).toEqual([]);
  expect(h.merges()).toEqual([]);
  expect(h.pipeline("queued-0").cursor?.stageId).toBe("integration-resolve");
  expect(h.merge("queued-0")?.integration).toMatchObject({ desiredBase: MAIN_2, reviewedHead: null });
});

test.each([false, true])("a base move during merge preparation requeues the reviewed outcome, retry=%s", async retry => {
  const h = harness({ lanes: [finished()], prs: [conflicting()], mergeBase: MAIN_1 });
  h.enableIntegration();
  await h.sweep();
  completeIntegration(h, "finished", HEAD_B);
  Object.assign(h.prs.get(11)!, openPr(11, { head: HEAD_B }));
  const merge = h.merge("finished")!;
  if (retry) merge.authorRetry = { repository: merge.repository, prNumber: 11, head: HEAD_B, attempt: merge.attempts };
  let prepared = false;
  Object.assign(h.ports.write, { prepare: async () => {
    prepared = true;
    h.setBase(MAIN_2);
    return h.ports.write;
  } });
  await h.run(8 * MERGE_POLL_MS, () => prepared);
  expect(prepared).toBe(true);
  expect(h.writes).toEqual([]);
  expect(h.merge("finished")!.state).toBe("queued");
  expect(h.merge("finished")!.reason).toContain("base changed");
  expect(h.merge("finished")!.effectUncertain).toBeUndefined();
  await h.run(4 * MERGE_POLL_MS);
  expect(h.merge("finished")!.integration).toMatchObject({ outcomeId: "finished", desiredBase: MAIN_2, cycles: 2 });
  expect(h.writes).toEqual([]);
});

test("retained web flow update requires review after restart", async () => {
  await mergeOwnerRestart("retained web flow update requires review after restart", async () => {
    const h = harness({ lanes: [finished()], prs: [openPr(11)] });
    await h.sweep();
    const merge = h.merge("finished")!;
    merge.updates.push({ requestedAt: iso(T0), head: null });
    Object.assign(merge, { state: "updating", head: null, headSeenAt: null, nextReadAt: null });
    h.prs.get(11)!.head = HEAD_B;
    return h;
  }, async h => {
    h.enableIntegration();
    h.commits.set(HEAD_B, { parents: [HEAD_A, MAIN_1], committer: "web-flow" });
    await h.run(6 * MERGE_POLL_MS);
    expect(h.writes).toEqual([]);
    expect(h.pipeline("finished").cursor?.stageId).toBe("integration-review");
    expect(h.merge("finished")!.integration).toMatchObject({ integratedHead: HEAD_B, reviewedHead: null });
  });
});

async function storedIntegration(h: ReturnType<typeof harness>, failFirst = false) {
  const { buildPipeline, savePipelines, loadPipelines, pipelineDeliveryLookup } = await import("@/lib/pipelines/store");
  const { defaultPipelinePorts, startPipelineIntegration, patchPipeline } = await import("@/lib/pipelines/engine");
  const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
  const { setMergeOnReview } = await import("@/lib/projects/settings");
  registerPipelineTick(async () => {});
  const source = h.pipeline("finished");
  const value = buildPipeline({ id: source.id, task: source.task, project: source.project, repoDir: source.repoDir,
    stages: [{ id: "feature", kind: "run", prompt: "Feature", next: null, effectiveRole: { ...BUILDER, engine: "codex", access: "read-write" } }],
    srcPath: null, srcConversationId: null, now: iso(T0), state: "draft", publication: "remote-branch" });
  Object.assign(value, { state: "completed", cursor: null, closedAt: iso(T0), baseBranch: "main", baseRef: HEAD_A,
    lastPassedCommit: HEAD_A, delivery: source.delivery, merge: source.merge });
  setMergeOnReview(value.project, true, "operator", h.ports.setting().changedAt!);
  savePipelines([value]);
  const driver = defaultPipelinePorts();
  driver.now = () => iso(h.now());
  driver.roleLookup = id => ({ engine: "codex", model: null, effort: null, access: id === "reviewer" ? "read-only" : "read-write", promptScaffold: "Fixture role" });
  let probes = 0;
  driver.exec = async () => ++probes === 1 && failFirst
    ? { code: 1, stdout: "", stderr: "temporary outage" }
    : { code: 0, stdout: HEAD_A + "\trefs/heads/topic\n", stderr: "" };
  h.ports.loadPipelines = loadPipelines;
  h.ports.loadRefreshByKey = key => pipelineDeliveryLookup({ requestKey: key }) ?? null;
  h.ports.mutate = async (id, change) => {
    const rows = loadPipelines(), row = rows.find(p => p.id === id);
    if (!row || !change(row)) return false;
    savePipelines(rows);
    return true;
  };
  Object.assign(h.ports, { startIntegration: (p: Pipeline, base?: string) => startPipelineIntegration(p, driver, base) });
  return { current: () => loadPipelines()[0]!, probes: () => probes, savePipelines,
    retry: () => patchPipeline(value.id, { action: "retry-merge" }, driver) };
}

test("retry after failed integration readback reuses the reservation through review and landing", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  const store = await storedIntegration(h, true);
  await h.sweep();
  const stopped = store.current();
  expect(stopped.merge).toMatchObject({ state: "blocked", integration: { reviewedHead: null } });
  const { key, digest } = stopped.merge!.refresh!;
  h.advance(2 * MERGE_POLL_MS);
  expect((await store.retry()).error).toBeUndefined();
  await h.sweep();
  const active = store.current();
  expect(store.probes()).toBe(2);
  expect(active).toMatchObject({ state: "provisioning", adoptedCreationRequests: [{ key, digest }],
    merge: { integration: { reservationKey: key, cycles: 1, reviewedHead: null } } });
  expect(h.merges()).toHaveLength(0);
  await landStoredIntegration(h, store, key);
});

async function landStoredIntegration(h: ReturnType<typeof harness>, store: Awaited<ReturnType<typeof storedIntegration>>, key: string) {
  const active = store.current();
  h.add(active);
  completeIntegration(h, active.id, HEAD_B);
  active.merge!.reviewedHead = HEAD_B;
  const review = active.stages.find(stage => stage.id === "integration-review")!;
  Object.assign(active.runs.find(run => run.stageId === review.id)!.attempts[0]!, {
    effectiveRole: review.effectiveRole, startedAt: iso(h.now()), completedAt: iso(h.now()), output: null,
    error: null, verdict: { status: "pass" }, launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
  });
  store.savePipelines([active]);
  Object.assign(h.prs.get(11)!, openPr(11, { head: HEAD_B }));
  await h.run(8 * MERGE_POLL_MS, () => store.current().merge?.state === "merged");
  expect(store.current().merge).toMatchObject({ state: "merged", mergedHead: HEAD_B, integration: { state: "landed", reservationKey: key } });
  expect(h.merges().map(args => args.at(-1))).toEqual([HEAD_B]);
  expect(h.creates).toHaveLength(0);
}

test.each(["confirmed", "missing", "changed", "conflict"])("legacy integration recovers its forge branch across restart %s", async mode => {
  await mergeOwnerRestart("legacy integration recovers its forge branch across restart " + mode, async () => {
    const h = harness({ lanes: [finished()], prs: [{ ...conflicting(), base: "release/stable" }] });
    h.setCreateMode("throw");
    await h.sweep();
    delete h.merge("finished")!.refresh!.baseBranch;
    return h;
  }, async h => {
    const { key, digest } = h.merge("finished")!.refresh!;
    if (mode === "missing") h.prs.get(11)!.base = "";
    if (mode === "changed") h.setBase(MAIN_2);
    if (mode === "conflict") h.merge("finished")!.targetBranch = "another-base";
    const store = await storedIntegration(h);
    await h.sweep();
    if (mode !== "confirmed") {
      expect(store.probes()).toBe(0);
      expect(store.current().delivery!.active).toBe(false);
      return;
    }
    expect(store.current()).toMatchObject({ state: "provisioning", adoptedCreationRequests: [{ key, digest }],
      merge: { refresh: { key, digest, baseBranch: "release/stable" }, integration: { reservationKey: key } } });
    expect(h.creates).toHaveLength(0);
  });
});

test.each(["owner", "policy", "revision", "head", "branch", "fork", "base branch"])("retry after failed integration readback refuses a changed %s", async change => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  const store = await storedIntegration(h, true);
  await h.sweep();
  expect(store.current().merge?.state).toBe("blocked");
  h.advance(2 * MERGE_POLL_MS);
  expect((await store.retry()).error).toBeUndefined();
  h.setBase(MAIN_2);
  if (change === "head") h.prs.get(11)!.head = HEAD_B;
  if (change === "branch") h.prs.get(11)!.branch = "renamed";
  if (change === "base branch") h.prs.get(11)!.base = "other";
  if (change === "fork") Object.assign(h.prs.get(11)!, { branch: "topic", fork: true });
  if (change === "revision") h.setSetting({ changedAt: iso(h.now()) });
  if (change === "policy") h.setSetting({ enabled: false });
  if (change === "owner") {
    const current = store.current();
    current.delivery!.epoch++;
    store.savePipelines([current]);
  }
  await h.sweep();
  expect(store.current().delivery!.active).toBe(false);
  expect(store.current().merge!.integration!.cycles).toBe(0);
  expect(store.current().merge!.refresh!.base).toBe(MAIN_1);
  expect(store.probes()).toBe(1);
  expect(h.merges()).toHaveLength(0);
});

test.each(["denied", "granted", "revoked", "recorded", "policy", "replay", "replay-revoked"])("CLEAN base movement checks workspace and policy before updating: %s", async mode => {
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const { h, git, plans, pushes } = behindQueue(1, { mergeBase: MAIN_1, pr: { mergeStateStatus: "CLEAN" } });
  h.enableIntegration();
  h.setBase(MAIN_2);
  const p = h.pipeline("queued-0");
  const dir = fs.mkdtempSync(path.join(sandbox, "workspace-"));
  process.env.LLV_STATE_DIR = dir;
  resetTeamStoreForTests();
  try {
    const store = teamStore(), workspaceId = "w_" + "c".repeat(32);
    const owner = { id: "m_owner", name: "Owner", role: "owner" as const, status: "active" as const, color: "teal" as const,
      telegram: null, createdAt: iso(T0), createdBy: "claim", revokedAt: null };
    store.insertMember(owner);
    store.insertMember({ ...owner, id: "m_member", name: "Member", role: "member" });
    createWorkspace(store, owner, { id: workspaceId, name: "Alpha", projects: [p.project] });
    p.workspace = { workspaceId, memberId: "m_member" };
    if (mode !== "denied") store.putWorkspaceMember(workspaceId, "m_member", "member", owner.id, iso(T0));
    const revoke = () => store.removeWorkspaceMember(workspaceId, "m_member");
    if (mode.startsWith("replay")) {
      git.pushFailure = "unavailable";
      await h.sweep();
      expect(pushes.splice(0)).toHaveLength(1);
      plans.length = 0;
      h.advance(2 * MERGE_POLL_MS);
      if (mode === "replay") revoke();
    }
    if (mode === "recorded") {
      const mutate = h.ports.mutate;
      h.ports.mutate = async (id, change) => {
        const saved = await mutate(id, change);
        if (saved && h.merge(id)?.state === "updating") revoke();
        return saved;
      };
    }
    if (mode.endsWith("revoked")) git.planned = revoke;
    if (mode === "policy") git.planned = () => h.setSetting({ changedAt: iso(T0) });
    await h.sweep();
    expect(plans).toHaveLength(mode === "denied" || mode === "replay" ? 0 : 1);
    expect(pushes).toHaveLength(mode === "granted" ? 1 : 0);
    expect(h.prs.get(11)!.head).toBe(mode === "granted" ? pushes[0]!.commit : HEAD_A);
    expect(h.merges()).toHaveLength(0);
  } finally {
    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = sandbox;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a second conflicting base retains the first mechanical receipt through one reviewed landing", async () => {
  const { h, git, pushes } = behindQueue(1, { mergeBase: "0".repeat(40) });
  h.enableIntegration();
  await h.sweep();
  const tip = pushes[0]!.commit;
  h.setBase(MAIN_2); h.setMergeBase(MAIN_1); git.conflict = true;
  Object.assign(h.prs.get(11)!, { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" });
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.pipeline("queued-0")).toMatchObject({ baseRef: tip, cursor: { stageId: "integration-resolve" },
    merge: { updates: [{ commit: tip, head: tip, base: MAIN_1 }], integration: { expectedRemoteHead: tip, desiredBase: MAIN_2 } } });
  expect(h.merges()).toHaveLength(0);
  completeIntegration(h, "queued-0", HEAD_B);
  h.merge("queued-0")!.reviewedHead = HEAD_B;
  Object.assign(h.prs.get(11)!, openPr(11, { head: HEAD_B, branch: "topic-0" }));
  h.setMergeBase(MAIN_2);
  await h.run(8 * MERGE_POLL_MS);
  expect(h.merges().map(args => args.at(-1))).toEqual([HEAD_B]);
  expect(h.merge("queued-0")!.state).toBe("merged");
  expect(h.ports.loadPipelines()).toHaveLength(1);
  expect(pushes).toHaveLength(1);
});

test("a stacked PR waits for the current predecessor and ignores its superseded history after landing", async () => {
  const parent = finished(), child = finished();
  child.id = "dependent"; child.delivery!.ownerId = child.id;
  Object.assign(child.delivery!.target, { pr: 12, branch: "refs/heads/stack" });
  const h = harness({ lanes: [parent, child], prs: [openPr(11, { branch: "topic" }), openPr(12, { base: "topic", branch: "stack" })] });
  h.enableIntegration();
  await h.sweep();
  const next = structuredClone(h.pipeline(parent.id));
  next.id = "replacement"; next.delivery!.ownerId = next.id; next.delivery!.epoch++;
  next.merge!.state = "blocked";
  h.add(next);
  await h.run(4 * MERGE_POLL_MS);
  expect(h.merge(parent.id)!.state).toBe("cancelled");
  expect(h.merge(child.id)!.reason).toContain("predecessor PR #11");
  expect(h.merges()).toHaveLength(0);
  Object.assign(h.merge(next.id)!, { state: "merged", mergedHead: HEAD_A, mergedAt: iso(h.now()), by: "auto-merge" });
  h.prs.get(11)!.state = "MERGED";
  await h.run(8 * MERGE_POLL_MS);
  expect(h.merge(child.id)!.state).toBe("merged");
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
  expect(h.merge(parent.id)!.state).toBe("cancelled");
});

test.each(["moved", "expired", "both"])("unused integration retry recovers once across restart when %s", async mode => {
  await mergeOwnerRestart("unused integration retry recovers once across restart when " + mode, async () => {
    const h = harness({ lanes: [finished()], prs: [{ ...conflicting(), branch: "topic" }] });
    const store = await storedIntegration(h, true);
    await h.sweep();
    expect(store.current().merge!.state).toBe("blocked");
    expect(store.probes()).toBe(1);
    return h;
  }, async h => {
    const store = await storedIntegration(h, true);
    const original = store.current().merge!, prior = original.refresh!;
    const base = mode === "expired" ? MAIN_1 : MAIN_2;
    h.setBase(base);
    h.advance(mode === "moved" ? MERGE_POLL_MS : 3_601_000);
    expect((await store.retry()).error).toBeUndefined();
    await h.sweep();
    expect(store.probes()).toBe(1);
    expect(store.current().merge).toMatchObject({ state: "blocked", refresh: prior, integration: { cycles: 0 } });
    expect(store.current().adoptedCreationRequests ?? []).toEqual([]);
    h.advance(MERGE_POLL_MS);
    expect((await store.retry()).error).toBeUndefined();
    await h.sweep();
    const active = store.current(), reservation = active.merge!.refresh!, item = active.merge!.integration!;
    expect(store.probes()).toBe(2);
    expect(active).toMatchObject({ id: "finished", state: "provisioning", cursor: { stageId: "integration-resolve" },
      merge: { integration: { cycles: 1, desiredBase: base, reservationKey: prior.key }, refresh: { base, head: HEAD_A } } });
    expect(reservation.key === prior.key).toBe(base === MAIN_1);
    expect(active.adoptedCreationRequests).toEqual([{ key: reservation.key, digest: reservation.digest }]);
    expect(Date.parse(item.batch.deadline)).toBeGreaterThan(h.now());
    expect(Date.parse(item.batch.deadline)).toBeLessThanOrEqual(h.now() + 3_600_000);
    expect(h.merges()).toHaveLength(0);
    await landStoredIntegration(h, store, prior.key);
  });
}, 60_000);

test("expiry cannot release an unsettled peer's batch effect", async () => {
  const h = harness({ lanes: [finished()], prs: [conflicting()] });
  const store = await storedIntegration(h, true);
  await h.sweep();
  const stopped = store.current(), peer = structuredClone(stopped);
  peer.id = "peer";
  peer.worktreeDir = stopped.worktreeDir.slice(0, -stopped.id.length) + peer.id;
  peer.branch = stopped.branch.slice(0, -stopped.id.length) + peer.id;
  peer.delivery!.ownerId = peer.id;
  Object.assign(peer.delivery!.target, { branch: "refs/heads/peer", pr: 12 });
  Object.assign(peer.merge!, { prNumber: 12, state: "merging", effectUncertain: true });
  delete peer.merge!.refresh;
  delete peer.merge!.integration;
  const batch = stopped.merge!.integration!.batch;
  batch.items.push(peer.id);
  store.savePipelines([stopped, peer]);
  h.advance(3_601_000);
  h.prs.set(12, openPr(12, { branch: "peer" }));
  expect((await store.retry()).error).toBeUndefined();
  await h.sweep();
  const current = h.ports.loadPipelines().find(p => p.id === stopped.id)!;
  expect(current.delivery!.active).toBe(false);
  expect(current.merge!.integration).toMatchObject({ cycles: 0, batch });
  expect(h.merges()).toHaveLength(0);
});
