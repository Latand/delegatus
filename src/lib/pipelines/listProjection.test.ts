/**
 * Issue #863. The acceptance properties the bounded `list_pipelines` projection
 * establishes, asserted against the same 500-pipeline production-shaped registry
 * the profile was measured on (`spikes/issue-863/`).
 *
 * The bars here are STRUCTURAL — response bytes, which fields exist, which
 * filters and ordering hold, whether a checkpoint can abandon the walk. Wall
 * clock and RSS stay in the spike script: they are the reason this exists, but
 * they are host-speed measurements and would make this suite flaky.
 */
import { describe, expect, setSystemTime, test } from "bun:test";

import { CORPUS_BODY_MARKERS, pipelineCorpus } from "./fixtures/corpus";
import {
  PIPELINE_LIST_MAX_LIMIT,
  pipelineCompactRow,
  pipelineListRow,
  projectPipelineListRows,
  selectPipelineListRecords,
} from "./listProjection";
import type { Pipeline } from "./types";

const CORPUS_SIZE = 500;
/* A board card is identity, placement, state, cursor and per-stage counts. The
   profiled rows were 365 KB each; 4 KB is the bar that keeps a 100-row page
   under half a megabyte instead of 37 MB. */
const ROW_BUDGET_BYTES = 4 * 1024;

const corpus = pipelineCorpus(CORPUS_SIZE);
const source = () => corpus;

/** The naive filter the previous binding applied, kept as the parity oracle. */
function naiveFilter(
  pipelines: readonly Pipeline[],
  { project, state, includeClosed }: { project?: string; state?: string; includeClosed?: boolean },
): Pipeline[] {
  return pipelines
    .filter((pipeline) => !project || pipeline.project === project)
    .filter((pipeline) => !state || pipeline.state === state)
    .filter((pipeline) => includeClosed || pipeline.state !== "closed");
}

const listPage = (filter: Parameters<typeof projectPipelineListRows>[0]) =>
  projectPipelineListRows(filter, { source });

test("local list attempts retain their fields without projecting transcript output as a Cloud conclusion", () => {
  const pipeline = pipelineCorpus(1)[0]!;
  const attempt = pipeline.runs[0]!.attempts.at(-1)!;
  attempt.output = "Local transcript output";
  const before = structuredClone(pipeline);
  const compact = pipelineCompactRow(pipeline).stages[0]!.latestAttempt!;
  expect(compact).toEqual({ n: attempt.n, state: attempt.state, verdict: attempt.verdict!.status });
  const listed = pipelineListRow(pipeline).stages[0]!.latestAttempt!;
  expect(listed).not.toHaveProperty("summary");
  expect(listed).not.toHaveProperty("result");
  expect(listed).not.toHaveProperty("runtime");
  expect(listed.execution).not.toHaveProperty("taskUrl");
  expect(pipeline).toEqual(before);
});

describe("bounded list rows", () => {
  test("a 100-row page stays within the row budget", async () => {
    const rows = await listPage({ project: "viewer", includeClosed: false, limit: 100 });
    expect(rows).toHaveLength(100);
    const bytes = Buffer.byteLength(JSON.stringify(rows));
    expect(bytes / rows.length).toBeLessThanOrEqual(ROW_BUDGET_BYTES);
  });

  test("no stage prompt, scaffold, spec body, relay input or transcript tail reaches a row", async () => {
    const serialized = JSON.stringify(await listPage({ project: "viewer", limit: 100 }));
    for (const marker of Object.values(CORPUS_BODY_MARKERS)) {
      expect(serialized).not.toContain(marker);
    }
  });

  test("rows carry no attempt history, only counts and the latest attempt's outcome", async () => {
    const [row] = await listPage({ project: "viewer", limit: 1 });
    expect(row).not.toHaveProperty("runs");
    expect(row).not.toHaveProperty("spec");
    expect(row.hasSpec).toBe(true);
    /* 2 stages x 6 attempts in the fixture. */
    expect(row.attemptCount).toBe(12);
    expect(row.stages.map((stage) => stage.attempts)).toEqual([6, 6]);
    for (const stage of row.stages) {
      expect(stage).not.toHaveProperty("prompt");
      expect(stage).not.toHaveProperty("effectiveRole");
      expect(stage.latestAttempt).toMatchObject({ n: 6, state: "passed", verdict: "pass" });
      expect(stage.latestAttempt).not.toHaveProperty("input");
      expect(stage.latestAttempt).not.toHaveProperty("output");
    }
  });

  test("the operator-useful identity, placement and cursor survive", async () => {
    const [record] = naiveFilter(corpus, { project: "viewer" });
    const [row] = await listPage({ project: "viewer", limit: 1 });
    expect(row).toMatchObject({
      id: record.id,
      task: record.task,
      project: "viewer",
      repoDir: record.repoDir,
      worktreeDir: record.worktreeDir,
      branch: record.branch,
      state: record.state,
      createdAt: record.createdAt,
      cursor: record.cursor && { stageId: record.cursor.stageId, state: record.cursor.state },
    });
    expect(row.stages.map((stage) => ({ id: stage.id, kind: stage.kind, roleId: stage.roleId, next: stage.next })))
      .toEqual([
        { id: "build", kind: "run", roleId: "builder", next: "review" },
        { id: "review", kind: "review-loop", roleId: "reviewer", next: null },
      ]);
  });

  test("operator free text is clamped, so a row has a length bound the registry does not", async () => {
    const long = "x".repeat(5_000);
    const row = pipelineListRow({ ...corpus[1], task: long, stateDetail: long });
    expect(row.task.length).toBeLessThan(600);
    expect(row.stateDetail!.length).toBeLessThan(600);
    expect(row.task.startsWith("x".repeat(400))).toBe(true);
  });

  /* A lineage-adopted attempt is evidence, never the stage's current work — the
     same rule `latestOperationalStageAttempt` enforces everywhere else. */
  test("a trailing historical attempt is not reported as the stage's latest", () => {
    const record = corpus[1];
    const [firstRun, ...rest] = record.runs;
    const adopted = { ...firstRun.attempts[0], n: 99, state: "failed" as const, historical: true };
    const row = pipelineListRow({
      ...record,
      runs: [{ ...firstRun, attempts: [...firstRun.attempts, adopted] }, ...rest],
    });
    expect(row.stages[0].attempts).toBe(7);
    expect(row.stages[0].latestAttempt).toMatchObject({ n: 6, state: "passed" });
    expect(row.attemptCount).toBe(13);
  });

  test("a record with no runs projects an empty history rather than throwing", () => {
    const row = pipelineListRow({ ...corpus[1], runs: undefined as never });
    expect(row.attemptCount).toBe(0);
    expect(row.stages.map((stage) => stage.latestAttempt)).toEqual([null, null]);
  });

  /* A compact read tells a park edge from an advance edge (#1868), with the
     unnamed option read as its default, the same as get_pipeline's stage view. */
  test("a fail edge projects its onExhausted, defaulted to advance", () => {
    const record = corpus[1];
    const [build, ...rest] = record.stages;
    const withEdge = (onFail: Pipeline["stages"][number]["onFail"]) =>
      pipelineListRow({ ...record, stages: [{ ...build, onFail }, ...rest] }).stages[0].onFail;
    expect(withEdge({ to: "build", maxRounds: 2 })).toEqual({ to: "build", maxRounds: 2, onExhausted: "advance" });
    expect(withEdge({ to: "build", maxRounds: 2, onExhausted: "park" })).toEqual({ to: "build", maxRounds: 2, onExhausted: "park" });
    expect(withEdge(null)).toBeNull();
  });

  test("a row aliases nothing from the source record", async () => {
    const [row] = await listPage({ project: "viewer", limit: 1 });
    const [record] = naiveFilter(corpus, { project: "viewer" });
    expect(row.taskIds).not.toBe(record.taskIds);
    row.taskIds.push("mutated");
    expect(record.taskIds).not.toContain("mutated");
  });
});

describe("filter, ordering and limit semantics are unchanged", () => {
  const cases: { name: string; filter: { project?: string; state?: string; includeClosed?: boolean } }[] = [
    { name: "unfiltered open pipelines", filter: {} },
    { name: "project", filter: { project: "viewer" } },
    { name: "state", filter: { state: "running" } },
    { name: "project + state", filter: { project: "project-2", state: "running" } },
    { name: "includeClosed", filter: { project: "viewer", includeClosed: true } },
    { name: "closed only", filter: { state: "closed", includeClosed: true } },
    { name: "a project with no pipelines", filter: { project: "absent" } },
  ];

  for (const { name, filter } of cases) {
    test(`${name} selects the same records, in registry order`, async () => {
      const expected = naiveFilter(corpus, filter).slice(0, 100);
      const rows = await listPage({ ...filter, limit: 100 });
      expect(rows.map((row) => row.id)).toEqual(expected.map((pipeline) => pipeline.id));
      expect(rows).toHaveLength(expected.length);
    });
  }

  test("closed pipelines are excluded unless includeClosed asks for them", async () => {
    const open = await listPage({ limit: PIPELINE_LIST_MAX_LIMIT });
    expect(open.some((row) => row.state === "closed")).toBe(false);
    const all = await listPage({ includeClosed: true, limit: PIPELINE_LIST_MAX_LIMIT });
    expect(all.some((row) => row.state === "closed")).toBe(true);
    /* A closed lane still reports when it closed — the board needs it to render. */
    expect(all.find((row) => row.state === "closed")!.closedAt).toBeString();
  });

  test("a hidden lane leaves the active listing and comes back with includeClosed (#1274)", () => {
    const [open] = selectPipelineListRecords(corpus, { project: "viewer", limit: 1 });
    /* The record #1274 was reported from: hidden by a discard, still carrying
       `state: "draft"` and `closedAt: null`, and therefore listed as in flight
       to every project's seat rather than only its owner's. */
    const hidden: Pipeline = { ...open!, id: "hidden01", state: "draft", closedAt: null, hiddenAt: "2026-08-28T15:01:15.000Z" };
    const registry = [hidden, ...corpus];
    expect(selectPipelineListRecords(registry, { limit: 10 }).map((pipeline) => pipeline.id)).not.toContain("hidden01");
    expect(selectPipelineListRecords(registry, { state: "draft", limit: 10 }).map((pipeline) => pipeline.id)).not.toContain("hidden01");
    expect(selectPipelineListRecords(registry, { includeClosed: true, limit: 10 }).map((pipeline) => pipeline.id)).toContain("hidden01");
  });

  test("limit is clamped to the published bounds", async () => {
    expect(await listPage({ limit: 0 })).toHaveLength(1);
    expect(await listPage({ limit: -5 })).toHaveLength(1);
    expect(await listPage({ limit: 10_000 })).toHaveLength(PIPELINE_LIST_MAX_LIMIT);
    expect(await listPage({ limit: null })).toHaveLength(100);
    expect(await listPage({})).toHaveLength(100);
  });

  test("selection stops at the limit instead of filtering the whole registry first", () => {
    const selected = selectPipelineListRecords(corpus, { project: "viewer", limit: 5 });
    expect(selected).toHaveLength(5);
    expect(selected.map((pipeline) => pipeline.id))
      .toEqual(naiveFilter(corpus, { project: "viewer" }).slice(0, 5).map((pipeline) => pipeline.id));
  });
});

describe("cancellation", () => {
  test("a checkpoint that throws abandons the projection", async () => {
    const boom = new Error("deadline exceeded");
    let calls = 0;
    await expect(projectPipelineListRows({ limit: 100 }, {
      source,
      checkpoint: () => { calls += 1; if (calls > 1) throw boom; },
    })).rejects.toThrow("deadline exceeded");
  });

  test("the projection yields, so a deadline armed by the caller can actually land", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("caller gave up")), 0);
    await expect(projectPipelineListRows({ limit: PIPELINE_LIST_MAX_LIMIT }, {
      source,
      checkpoint: () => {
        if (controller.signal.aborted) throw controller.signal.reason as Error;
      },
    })).rejects.toThrow("caller gave up");
  });

  test("a page that fits inside one batch still completes without a checkpoint", async () => {
    expect(await projectPipelineListRows({ limit: 3 }, { source })).toHaveLength(3);
  });
});

/* #1938: a lane parked in needs_review carries the reviewed head, the current
   unreviewed head and the last verdict on both row shapes. */
describe("needs_review rows", () => {
  const reviewed = "a".repeat(40);
  const unreviewed = "b".repeat(40);
  function needsReview(): Pipeline {
    const record = structuredClone(corpus[0]!);
    const review = record.stages[1]!;
    review.onFail = { to: record.stages[0]!.id, maxRounds: 2 };
    record.state = "needs_review";
    record.cursor = null;
    record.closedAt = null;
    record.reviewPending = {
      stageId: review.id, attempt: 2, fixStageId: record.stages[0]!.id, fixAttempt: 3,
      reviewedHead: reviewed, currentHead: unreviewed, verdict: "fail", findings: 2, at: "2026-09-20T00:00:00.000Z",
    };
    return record;
  }

  test("the full and compact rows name both heads and the last verdict", () => {
    const expected = { stageId: needsReview().stages[1]!.id, reviewedHead: reviewed, currentHead: unreviewed, lastVerdict: "fail", findings: 2 };
    expect(pipelineListRow(needsReview())).toMatchObject({ state: "needs_review", review: expected });
    expect(pipelineCompactRow(needsReview())).toMatchObject({ state: "needs_review", review: expected });
  });

  test("an open listing includes it, and a completed or closed lane carries no review field", () => {
    const record = needsReview();
    expect(selectPipelineListRecords([record], { state: "open" })).toHaveLength(1);
    expect(selectPipelineListRecords([record], { state: "needs_review" })).toHaveLength(1);
    const closed = { ...needsReview(), state: "closed" as const, closedAt: "2026-09-21T00:00:00.000Z" };
    expect(pipelineListRow(closed)).not.toHaveProperty("review");
    expect(pipelineListRow(corpus[0]!)).not.toHaveProperty("review");
  });

  test("a stage's listed maxRounds includes the rounds continue-review granted", () => {
    const record = needsReview();
    record.reviewGrants = [{
      clientRequestId: "grant", expectedRevision: "0".repeat(64), stageId: record.stages[1]!.id, rounds: 3,
      reviewedHead: reviewed, currentHead: unreviewed, actor: { kind: "operator" }, at: "2026-09-20T00:00:00.000Z",
    }];
    expect(pipelineListRow(record).stages[1]!.onFail?.maxRounds).toBe(5);
  });
});

for (const project of [pipelineListRow, pipelineCompactRow]) {
  test(`${project.name} reports the board's effective dismissal`, () => {
    const original = corpus[1]!;
    const dismissedAt = "2026-09-24T10:00:00.000Z";
    const parked = { ...original, state: "needs_decision", runs: [], dismissedAt } as Pipeline;
    expect(project(parked)).toMatchObject({ dismissedAt, hiddenFromBoard: true });
    expect(project({ ...parked, dismissedAt: null })).toMatchObject({ dismissedAt: null, hiddenFromBoard: false });
    expect(project({ ...parked, dismissedAt: undefined })).toMatchObject({ dismissedAt: null, hiddenFromBoard: false });
    expect(project({ ...parked, state: "running" })).toMatchObject({ dismissedAt, hiddenFromBoard: false });
    expect(project({ ...parked, state: "needs_review" })).toMatchObject({ dismissedAt, hiddenFromBoard: true });
    const moved = { ...parked, runs: [{ stageId: "build", attempts: [{ startedAt: "2026-09-24T10:01:00.000Z" }] }] } as Pipeline;
    expect(project(moved)).toMatchObject({ dismissedAt, hiddenFromBoard: false });
    expect(project({ ...parked, dismissedAt: "invalid" })).toMatchObject({ hiddenFromBoard: false });
    expect(original.dismissedAt).toBeUndefined();
  });
}

test.each([true, false])("list and compact reads retain a successful legacy local-after-cloud-failure result (fallback receipt: %s)", receipt => {
  setSystemTime(new Date("2026-11-12T00:00:00Z"));
  try {
    const row = pipelineCorpus(1)[0]!;
    const stage = row.stages[0]!, attempt = row.runs.find(run => run.stageId === stage.id)!.attempts.at(-1)!;
    stage.runtime = "codex-cloud"; stage.model = stage.effectiveRole.model;
    if (attempt.definition) attempt.definition.runtime = "codex-cloud";
    attempt.state = "passed";
    attempt.verdict = { status: "pass", findings: [] };
    attempt.executionRuntime = "cloud-then-local";
    attempt.cloud = { phase: "failed", environmentId: "asenvcfg_fixture", branch: "pipeline/fixture", headSha: "a".repeat(40),
      deadlineAt: "2026-11-12T00:00:00Z", nextPollAt: "2026-11-12T00:00:00Z", polls: 0, taskId: null, taskUrl: null, model: null,
      error: "registry connect failed", ...(receipt ? { fallback: { at: "2026-11-12T00:00:00Z", reason: "registry connect failed" } } : {}) };
    const expected = { requestedRuntime: "codex-cloud", executionRuntime: "local-after-cloud-failure", reason: "registry connect failed" } as const;
    expect(pipelineListRow(row).stages[0]!.latestAttempt).toMatchObject({ verdict: "pass", execution: expected });
    expect(pipelineCompactRow(row).stages[0]!.latestAttempt).toEqual({ n: attempt.n, state: "passed", verdict: "pass", execution: expected });
    // Still running locally: the move stays visible and nothing says it runs in the cloud.
    attempt.state = "running";
    attempt.verdict = null;
    expect(pipelineCompactRow(row).stages[0]!.latestAttempt).toEqual({ n: attempt.n, state: "running", verdict: null, execution: expected });
  } finally { setSystemTime(); }
});

/* A seat reads the compact list on every wake, so a cloud stage's report,
   runtime and task link stay behind get_pipeline. */
describe("compact cloud attempts", () => {
  const AT = "2026-11-16T10:00:00.000Z";
  const conclusion = "The focused checks passed. ".repeat(60);
  const taskId = "00000000-0000-0000-0000-000000000000";

  /** Turns the latest attempt of one stage into a settled Cloud attempt. */
  function toCloud(pipeline: Pipeline, index = 0) {
    const stage = pipeline.stages[index]!;
    const attempt = pipeline.runs[index]!.attempts.at(-1)!;
    stage.runtime = "codex-cloud";
    Object.assign(attempt, { state: "passed", executionRuntime: "cloud", output: conclusion, completedAt: AT,
      verdict: { status: "pass", findings: [] },
      cloud: { phase: "completed", environmentId: "asenvcfg_fixture", branch: "pipeline/fixture", headSha: "a".repeat(40),
        deadlineAt: AT, nextPollAt: AT, polls: 1, taskId, taskUrl: `codex://threads/${taskId}`, model: "gpt-6.1-sol",
        accountId: "account-cloud", result: { output: conclusion, verdict: { status: "pass", findings: [] } } } });
    return { pipeline, stage, attempt };
  }
  const cloudLane = () => toCloud(pipelineCorpus(1)[0]!);
  const compactOf = (pipeline: Pipeline) => pipelineCompactRow(pipeline).stages[0]!.latestAttempt!;

  test("a settled cloud attempt is n, state and verdict, while the board card keeps its conclusion", () => {
    const { pipeline, attempt } = cloudLane();
    expect(compactOf(pipeline)).toEqual({ n: attempt.n, state: "passed", verdict: "pass" });
    expect(pipelineListRow(pipeline).stages[0]!.latestAttempt).toMatchObject({
      summary: expect.stringContaining("The focused checks passed."), result: expect.any(String),
      runtime: { model: "gpt-6.1-sol" }, execution: { executionRuntime: "cloud", taskId },
    });
  });

  test("a running cloud attempt says where it runs and how its remote turn stands", () => {
    const { pipeline, attempt } = cloudLane();
    Object.assign(attempt, { state: "running", verdict: null, output: null, completedAt: null });
    Object.assign(attempt.cloud!, { phase: "polling", result: undefined, observed: { state: "pending", at: AT } });
    expect(compactOf(pipeline)).toEqual({ n: attempt.n, state: "running", verdict: null, runsIn: "codex-cloud",
      remoteTurn: { state: "pending", readAt: AT, limitAt: expect.any(String) } });
    // A saved diff nobody applied and the stage's own limit are signals too.
    Object.assign(attempt.cloud!, { limitMinutes: 90, patch: { digest: "b".repeat(64), tree: "c".repeat(40) } });
    expect(compactOf(pipeline)).toEqual({ n: attempt.n, state: "running", verdict: null, runsIn: "codex-cloud",
      remoteTurn: { state: "pending", readAt: AT, limitAt: expect.any(String), limitMinutes: 90 }, diffSaved: true });
    attempt.cloud!.patch!.applied = true;
    expect(compactOf(pipeline)).not.toHaveProperty("diffSaved");
  });

  test("an attempt no cloud task was accepted for claims no place it runs in", () => {
    const { pipeline, stage, attempt } = cloudLane();
    const cloud = attempt.cloud!;
    // The definition bound at admission is what names the requested runtime.
    attempt.definition = { boundAt: AT, runtime: "codex-cloud", stageDigest: "d".repeat(64), prompt: stage.prompt,
      account: null, role: null, sandbox: null, outputs: null };
    const base = { n: attempt.n, verdict: null };
    const execution = { requestedRuntime: "codex-cloud", reason: "environment changed" } as const;
    // Rejected before any submission.
    Object.assign(attempt, { state: "failed", verdict: null, output: null, error: "environment changed", cloud: undefined });
    expect(compactOf(pipeline)).toEqual({ ...base, state: "failed", execution: { ...execution, executionRuntime: "not-executed" } });
    // Submitted without a receipt.
    attempt.cloud = { ...cloud, phase: "failed", taskId: null, taskUrl: null, result: undefined, submissionUnresolved: true, error: "environment changed" };
    expect(compactOf(pipeline)).toEqual({ ...base, state: "failed", execution: { ...execution, executionRuntime: "unknown" } });
    // Released: the reason is redacted and bounded.
    const secret = "ghp_" + "a1B2".repeat(9);
    attempt.cloud.submissionAbandoned = { at: AT, reason: `${secret} ${"checked ".repeat(100)}` };
    const released = compactOf(pipeline).custodyReleased!;
    expect(released.at).toBe(AT);
    expect(released.reason).not.toContain(secret);
    expect(released.reason!.length).toBeLessThanOrEqual(301);
  });

  test("a held unsettled result is flagged and not quoted", () => {
    const { pipeline, attempt } = cloudLane();
    Object.assign(attempt, { state: "needs_decision", verdict: null, output: null });
    Object.assign(attempt.cloud!, { phase: "failed", error: "Cloud collection failed. " + "detail ".repeat(100),
      submissionAbandoned: { at: AT, reason: "released by decision" } });
    const compact = compactOf(pipeline);
    expect(compact).toMatchObject({ verdict: null, runsIn: "codex-cloud", resultUnsettled: true,
      remoteTurn: { state: null }, custodyReleased: { at: AT, reason: "released by decision" },
      execution: { executionRuntime: "cloud" } });
    expect(compact.execution!.reason!.length).toBeLessThanOrEqual(201);
    for (const key of ["summary", "result", "runtime"]) expect(compact).not.toHaveProperty(key);
    expect(compact.execution).not.toHaveProperty("taskId");
    expect(compact.execution).not.toHaveProperty("taskUrl");
    expect(JSON.stringify(compact)).not.toContain("The focused checks passed.");
  });

  test("12 lanes with several settled cloud stages stay small", () => {
    const lanes = pipelineCorpus(12, 1).map(pipeline => {
      pipeline.stages = [0, 1, 0, 1].map((from, index) => ({ ...structuredClone(pipeline.stages[from]!), id: `stage-${index}` }));
      pipeline.runs = pipeline.stages.map((stage, index) => ({ stageId: stage.id, attempts: structuredClone(pipeline.runs[index % 2]!.attempts) }));
      pipeline.stages.forEach((_stage, index) => toCloud(pipeline, index));
      return pipeline;
    });
    expect(JSON.stringify(lanes.map(pipelineCompactRow)).length).toBeLessThan(12 * 700);
  });
});
