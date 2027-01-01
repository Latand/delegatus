import { expect, test } from "bun:test";

import type { Pipeline, PipelineEdgeActivation, PipelineStage } from "@/lib/pipelines/types";

import { cloudStageRunning, edgeCount, returnsInto, stageIdentity } from "./stageIdentity";

/*
 * The data model behind graph slice 5 (#1743): what a stage says it runs on,
 * and how often an edge fired. Nothing here touches copy or the DOM.
 *
 * The pipeline under test is the shape the operator watches: `build` passes to
 * `review`, and `review`'s fail edge returns the work to `build` with a budget
 * of two.
 */

const role = (over: Record<string, unknown> = {}) =>
  ({ roleId: "builder", engine: "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: null, ...over }) as never;

const BUILD: PipelineStage = {
  id: "build", kind: "run", prompt: "Build.", next: "review", onFail: null, role: { roleId: "builder" }, effectiveRole: role(),
} as unknown as PipelineStage;
const REVIEW: PipelineStage = {
  id: "review", kind: "run", prompt: "Review.", next: null, onFail: { to: "build", maxRounds: 2 },
  role: { roleId: "reviewer" }, effectiveRole: role({ roleId: "reviewer", model: "opus", effort: "medium" }),
} as unknown as PipelineStage;

const sentBack = (attempt: number): PipelineEdgeActivation => ({ stageId: "review", attempt, edge: "fail" });
const passedOn = (attempt: number): PipelineEdgeActivation => ({ stageId: "build", attempt, edge: "pass" });

function attempt(n: number, over: Record<string, unknown> = {}) {
  return { n, state: "passed", activatedBy: null, historical: false, effectiveRole: role(), ...over } as never;
}

function pipeline(stages: PipelineStage[], runs: Array<{ stageId: string; attempts: unknown[] }>): Pipeline {
  return { id: "p", stages, runs, cursor: null, state: "running" } as unknown as Pipeline;
}

const FAIL_EDGE = { from: "review", to: "build", kind: "fail" as const, maxRounds: 2 };
const PASS_EDGE = { from: "build", to: "review", kind: "pass" as const };

/* ── Edge counts ──────────────────────────────────────────────────────────── */

test("one return reads a travelled fail edge that fired once, with budget left", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1), attempt(2, { state: "running", activatedBy: sentBack(1) })] },
    { stageId: "review", attempts: [attempt(1, { state: "failed", activatedBy: passedOn(1) })] },
  ]);
  expect(edgeCount(record, FAIL_EDGE)).toEqual({ fired: 1, max: 2, travelled: true, exhausted: false });
});

test("several returns read as several, each from its own source attempt", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [
      attempt(1),
      attempt(2, { activatedBy: sentBack(1) }),
      attempt(3, { state: "running", activatedBy: sentBack(2) }),
    ] },
    { stageId: "review", attempts: [
      attempt(1, { state: "failed", activatedBy: passedOn(1) }),
      attempt(2, { state: "failed", activatedBy: passedOn(2) }),
    ] },
  ]);
  expect(edgeCount(record, FAIL_EDGE).fired).toBe(2);
});

test("a manual retry of the target is not a return: the arrow still reads one", () => {
  /* The first `build` respawn died, and the operator retried the stage twice.
     All three attempts carry the SAME activation, so one round was spent. */
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [
      attempt(1),
      attempt(2, { state: "failed", activatedBy: sentBack(1) }),
      attempt(3, { state: "failed", activatedBy: sentBack(1) }),
      attempt(4, { state: "running", activatedBy: sentBack(1) }),
    ] },
    { stageId: "review", attempts: [attempt(1, { state: "failed", activatedBy: passedOn(1) })] },
  ]);
  expect(edgeCount(record, FAIL_EDGE).fired).toBe(1);
});

test("an exhausted budget is marked exhausted once the returns reach the maximum", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [
      attempt(1),
      attempt(2, { activatedBy: sentBack(1) }),
      attempt(3, { activatedBy: sentBack(2) }),
    ] },
    { stageId: "review", attempts: [
      attempt(1, { state: "failed", activatedBy: passedOn(1) }),
      attempt(2, { state: "failed", activatedBy: passedOn(2) }),
      attempt(3, { state: "failed", activatedBy: passedOn(3) }),
    ] },
  ]);
  expect(edgeCount(record, FAIL_EDGE)).toEqual({ fired: 2, max: 2, travelled: true, exhausted: true });
});

test("a pass edge is counted the same way and carries no budget", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1), attempt(2, { activatedBy: sentBack(1) })] },
    { stageId: "review", attempts: [
      attempt(1, { state: "failed", activatedBy: passedOn(1) }),
      attempt(2, { state: "running", activatedBy: passedOn(2) }),
    ] },
  ]);
  expect(edgeCount(record, PASS_EDGE)).toEqual({ fired: 2, max: null, travelled: true, exhausted: false });
});

test("an untravelled edge fired zero times and is not exhausted", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "running" })] },
    { stageId: "review", attempts: [] },
  ]);
  expect(edgeCount(record, FAIL_EDGE)).toEqual({ fired: 0, max: 2, travelled: false, exhausted: false });
  expect(edgeCount(record, PASS_EDGE).travelled).toBe(false);
});

test("lineage-adopted evidence never marks an edge travelled", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1), attempt(2, { historical: true, activatedBy: sentBack(1) })] },
    { stageId: "review", attempts: [attempt(1, { state: "failed", activatedBy: passedOn(1) })] },
  ]);
  expect(edgeCount(record, FAIL_EDGE).fired).toBe(0);
});

test("a stage row says how often work came back to it, from the same edge rule", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [
      attempt(1),
      attempt(2, { activatedBy: sentBack(1) }),
      attempt(3, { state: "running", activatedBy: sentBack(2) }),
    ] },
    { stageId: "review", attempts: [
      attempt(1, { state: "failed", activatedBy: passedOn(1) }),
      attempt(2, { state: "failed", activatedBy: passedOn(2) }),
    ] },
  ]);
  /* Two of two used: the row that work returned to carries the count, and the
     stage that sent it back carries none. */
  expect(returnsInto(record, "build")).toEqual([{ fired: 2, max: 2, travelled: true, exhausted: true }]);
  expect(returnsInto(record, "review")).toEqual([]);
});

/* ── Launched values versus configured values ─────────────────────────────── */

test("a stage that has not launched shows its configuration, marked as configuration", () => {
  const record = pipeline([BUILD, REVIEW], [{ stageId: "build", attempts: [] }, { stageId: "review", attempts: [] }]);
  expect(stageIdentity(record, BUILD)).toEqual({
    engine: "claude", model: "opus", modelLabel: "Opus 5.6", effort: "high",
    source: "configured", modelIsDefault: false, next: null,
  });
});

test("an attempt recorded without the values it ran on falls back to the configuration, as configuration", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "passed", effectiveRole: undefined })] },
    { stageId: "review", attempts: [] },
  ]);
  const identity = stageIdentity(record, BUILD);
  expect(identity.source).toBe("configured");
  expect(identity.next).toBeNull();
  expect(identity.engine).toBe("claude");
});

test("a bound attempt that never left the queue is not a launch", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "pending", effectiveRole: role({ model: "haiku" }) })] },
  ]);
  const identity = stageIdentity(record, BUILD);
  expect(identity.source).toBe("configured");
  expect(identity.model).toBe("opus");
});

test("a skip that never started an agent is not a launch, so an override since then shows", () => {
  /* The skip was recorded while the stage still said Codex; the stage now says Opus. */
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "skipped", conversationId: null, agentPath: null, launchId: null,
      effectiveRole: role({ engine: "codex", model: "gpt-6.3-astra" }) })] },
  ]);
  expect(stageIdentity(record, BUILD)).toEqual({
    engine: "claude", model: "opus", modelLabel: "Opus 5.6", effort: "high",
    source: "configured", modelIsDefault: false, next: null,
  });
});

test("a skipped attempt whose agent did start keeps the values it ran on, and names the next ones", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "skipped", conversationId: "conversation_skipped", launchId: "launch-1",
      effectiveRole: role({ engine: "codex", model: "gpt-6.3-astra" }) })] },
  ]);
  const identity = stageIdentity(record, BUILD);
  expect(identity.source).toBe("launched");
  expect([identity.engine, identity.model]).toEqual(["codex", "gpt-6.3-astra"]);
  expect(identity.next).toEqual({ engine: "claude", model: "opus", modelLabel: "Opus 5.6", effort: "high" });
});

test("an engine override of a stage that never ran draws the new engine at once, as configuration", () => {
  const before = { ...REVIEW, effectiveRole: role({ roleId: "reviewer", engine: "codex", model: "gpt-6.3-astra", effort: "high" }) } as PipelineStage;
  const after = { ...REVIEW, effectiveRole: role({ roleId: "reviewer", engine: "claude", model: "opus", effort: "high" }) } as PipelineStage;
  const runs = [{ stageId: "build", attempts: [attempt(1, { state: "passed" })] }, { stageId: "review", attempts: [] }];
  expect(stageIdentity(pipeline([BUILD, before], runs), before)).toMatchObject({ engine: "codex", model: "gpt-6.3-astra", source: "configured", next: null });
  expect(stageIdentity(pipeline([BUILD, after], runs), after)).toMatchObject({ engine: "claude", model: "opus", source: "configured", next: null });
});

test("a stage that has run shows the values it was actually launched on, not the stage configuration", () => {
  /* The account fell back to Sonnet at launch; the stage still says Opus. */
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "running", effectiveRole: role({ model: "sonnet", effort: "medium" }) })] },
  ]);
  expect(stageIdentity(record, BUILD)).toEqual({
    engine: "claude", model: "sonnet", modelLabel: "Sonnet 5.6", effort: "medium",
    source: "launched", modelIsDefault: false, next: { engine: "claude", model: "opus", modelLabel: "Opus 5.6", effort: "high" },
  });
});

test("an edit made after the launch leaves the launched values on the node and names the next attempt", () => {
  const edited = { ...BUILD, effectiveRole: role({ engine: "codex", model: "gpt-5.6-terra", effort: "xhigh" }) } as PipelineStage;
  const record = pipeline([edited, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "passed" })] },
  ]);
  const identity = stageIdentity(record, edited);
  expect(identity.source).toBe("launched");
  expect(identity.engine).toBe("claude");
  expect(identity.next).toEqual({ engine: "codex", model: "gpt-5.6-terra", modelLabel: "5.6-Terra", effort: "xhigh" });
});

test("a launch that matches the configuration marks no next attempt", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [attempt(1, { state: "passed", effectiveRole: role() })] },
  ]);
  expect(stageIdentity(record, BUILD).next).toBeNull();
});

test("the latest own attempt wins, and lineage-adopted evidence is never it", () => {
  const record = pipeline([BUILD, REVIEW], [
    { stageId: "build", attempts: [
      attempt(1, { state: "passed", effectiveRole: role({ model: "haiku" }) }),
      attempt(2, { state: "running", effectiveRole: role({ model: "sonnet" }) }),
      attempt(3, { historical: true, effectiveRole: role({ model: "fable" }) }),
    ] },
  ]);
  expect(stageIdentity(record, BUILD).modelLabel).toBe("Sonnet 5.6");
});

test("a blank model resolves to the engine default, and an uncatalogued id keeps its own text", () => {
  const blank = { ...BUILD, effectiveRole: role({ engine: "codex", model: "", effort: "low" }) } as PipelineStage;
  const record = pipeline([blank, REVIEW], [{ stageId: "build", attempts: [] }]);
  const identity = stageIdentity(record, blank);
  expect(identity.modelIsDefault).toBe(true);
  expect(identity.modelLabel.length).toBeGreaterThan(0);

  const odd = { ...BUILD, effectiveRole: role({ engine: "claude", model: "opus-next-9", effort: "max" }) } as PipelineStage;
  const other = pipeline([odd, REVIEW], [{ stageId: "build", attempts: [] }]);
  expect(stageIdentity(other, odd).modelLabel).toBe("opus-next-9");
  expect(stageIdentity(other, odd).modelIsDefault).toBe(false);
});

/* Where a stage ran: the board reads it from the attempt, never from today's configuration. */
const CLOUD: PipelineStage = { ...REVIEW, runtime: "claude-cloud" } as PipelineStage;

test("a configured cloud stage says where it will run, and a local one says nothing", () => {
  expect(stageIdentity(pipeline([CLOUD], [{ stageId: "review", attempts: [] }]), CLOUD).place).toEqual({ provider: "claude", movedLocal: false, reason: null });
  expect(stageIdentity(pipeline([REVIEW], [{ stageId: "review", attempts: [] }]), REVIEW).place).toBeUndefined();
});

test("a launched stage shows the runtime it actually ran on, and a fallback keeps its cause", () => {
  const cloudAttempt = attempt(1, { state: "running", definition: { runtime: "claude-cloud" }, cloud: { phase: "polling" } });
  expect(stageIdentity(pipeline([CLOUD], [{ stageId: "review", attempts: [cloudAttempt] }]), CLOUD).place).toEqual({ provider: "claude", movedLocal: false, reason: null });
  const moved = attempt(1, { state: "running", definition: { runtime: "claude-cloud" }, cloud: { phase: "failed", fallback: { at: "t", reason: "model training is on" } } });
  expect(stageIdentity(pipeline([CLOUD], [{ stageId: "review", attempts: [moved] }]), CLOUD).place).toEqual({ provider: "claude", movedLocal: true, reason: "model training is on" });
  /* A stage moved to the cloud after a local attempt still says the attempt ran here. */
  const local = attempt(1, { state: "passed", definition: {} });
  expect(stageIdentity(pipeline([CLOUD], [{ stageId: "review", attempts: [local] }]), CLOUD).place).toBeUndefined();
  /* A record from before the provider existed reads as Codex. */
  const legacy = attempt(1, { state: "running", cloud: { phase: "polling" } });
  expect(stageIdentity(pipeline([REVIEW], [{ stageId: "review", attempts: [legacy] }]), REVIEW).place).toEqual({ provider: "codex", movedLocal: false, reason: null });
});

test("a legacy runtime marker with a missing fallback receipt still shows local execution and the recorded Cloud error", () => {
  const cloudStage = { ...REVIEW, runtime: "codex-cloud" as const };
  const legacy = attempt(1, { executionRuntime: "cloud-then-local", cloud: { phase: "failed", error: "registry connect failed" } });
  expect(stageIdentity(pipeline([cloudStage], [{ stageId: "review", attempts: [legacy] }]), cloudStage).place)
    .toEqual({ provider: "codex", movedLocal: true, reason: "registry connect failed" });
});

/* Work in a provider's cloud, read from the stored lane alone. */

const NOW = 1_800_000_000;
const at = (seconds: number) => new Date(seconds * 1000).toISOString();

type Cloud = Record<string, unknown>;

/* A running lane whose build stage was sent to the cloud. */
function cloudLane(id: string, cloud: Cloud = {}, attempt: Cloud = {}, lane: Cloud = {}, runtime = "claude-cloud"): Pipeline {
  return {
    id: `lane-${id}`, task: `Lane ${id}`, project: "fixture", state: "running", taskIds: [id],
    cursor: { stageId: "build", state: "running", input: null, activatedBy: null },
    stages: [{ id: "build", kind: "run", prompt: "", next: null, effectiveRole: {}, runtime }],
    runs: [{ stageId: "build", attempts: [{
      n: 1, state: "running", activatedBy: null, conversationId: null, agentPath: null, launchId: null, sessionId: null, paneId: null, flowId: null,
      effectiveRole: {}, output: null, verdict: null, error: null, startedAt: at(NOW - 300), completedAt: null,
      definition: { runtime }, executionRuntime: "cloud",
      cloud: { phase: "polling", taskId: "task_fixture", taskUrl: "https://example.com/task_fixture", ...cloud },
      ...attempt,
    }] }],
    createdAt: at(NOW - 3600),
    ...lane,
  } as unknown as Pipeline;
}

test.each(["claude-cloud", "codex-cloud"])("a stage polled in %s is cloud work", (runtime) => {
  expect(cloudStageRunning(cloudLane("cloud", {}, {}, {}, runtime))).toBe(true);
});

test("a stage that fell back to this machine is never cloud work", () => {
  expect(cloudStageRunning(cloudLane("moved",
    { phase: "failed", taskId: null, taskUrl: null, fallback: { at: at(NOW - 200), reason: "no environment" } },
    { executionRuntime: "cloud-then-local" }))).toBe(false);
});

const WAITING: Array<[string, Pipeline]> = [
  ["a task not yet sent", cloudLane("wait", { phase: "reserved", taskId: null, taskUrl: null })],
  ["a submission of unknown outcome under recovery", cloudLane("wait", { phase: "submitting", taskId: null, submissionRecovery: { state: "running", deadlineAt: at(NOW) } })],
  ["a finished turn whose changes are still being saved", cloudLane("wait", { save: { failures: 1, nextAt: at(NOW + 60), completed: true } })],
  ["a diff the controller stopped watching", cloudLane("wait", { save: { failures: 5, nextAt: at(NOW), ended: "container gone" } })],
  ["a completed task being collected", cloudLane("wait", { phase: "completed" })],
  ["a failed task", cloudLane("wait", { phase: "failed" })],
  ["a paused lane", cloudLane("wait", {}, {}, { state: "paused", pausedState: "running" })],
  ["a lane waiting on the operator", cloudLane("wait", {}, { state: "needs_decision" }, { state: "needs_decision" })],
  ["a settled attempt", cloudLane("wait", {}, { state: "passed" })],
  ["a lane that moved past the cloud stage", cloudLane("wait", {}, {}, { cursor: { stageId: "review", state: "pending", input: null, activatedBy: null } })],
];

test.each(WAITING)("a waiting lane is not cloud work: %s", (_name, lane) => {
  expect(cloudStageRunning(lane)).toBe(false);
});

test("a turn read as ended is not cloud work while its patch is collected", () => {
  const patch = { digest: "a".repeat(64), tree: "b".repeat(40) };
  expect((["completed", "failed", "pending"] as const).map((state) =>
    cloudStageRunning(cloudLane("observed", { patch, observed: { state, at: at(NOW - 10) } }, {}, {}, "codex-cloud")))).toEqual([false, false, true]);
});

test("a Claude submission counts while it is sent, stops when it fails without a receipt, and returns with one", () => {
  const sending = { phase: "submitting", taskId: null, taskUrl: null, submissionUnresolved: true };
  expect([
    cloudLane("sent", sending),
    cloudLane("sent", { ...sending, failures: 1, error: "Claude Cloud run outcome is unknown" }),
    cloudLane("sent", { submissionUnresolved: false }),
  ].map(cloudStageRunning)).toEqual([true, false, true]);
});
