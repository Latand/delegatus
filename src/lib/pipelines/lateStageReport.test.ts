import { engineModule, expect, harness, loadPipelines, parkedAccountHarness, patchPipeline, providerRecoveryHarness, runningStructuredStage, savePipelines, test, tickPipelines } from "./engine.fixture";
import { parkRuntimeSwitch } from "./runtimeSwitch";
import type { PipelinePorts } from "./engine.fixture";
import type { Pipeline, PipelineStageAttempt } from "./types";

/* A park the controller made itself leaves the stage's answer open: the
   attempt's own conversation can still report it, and nothing else can. */

type Fixture = { h: ReturnType<typeof harness>; now: () => number; advance: (ms: number) => void };

const TRANSCRIPT = "/codex/stage-1.jsonl";
const actor = { kind: "agent", role: "builder", conversationId: "conversation_stage_1" } as const;
const lane = () => loadPipelines()[0]!;
const attempt = () => lane().runs[0]!.attempts[0]!;
const report = (f: Fixture, verdict: "pass" | "fail" | "needs_decision", from: typeof actor | { kind: "agent"; role: string; conversationId: string } = actor) =>
  engineModule.reportStageCompletion({ verdict, summary: `Reported ${verdict}`, ...(verdict === "pass" ? {} : { findings: [{ severity: "P1", text: `Finding of the late ${verdict}` }] }) }, from, f.h.ports);

/** The registry's answer about the attempt's conversation, as production reads it. */
function bindGeneration(ports: PipelinePorts, override: Partial<NonNullable<ReturnType<NonNullable<PipelinePorts["conversationGeneration"]>>>> = {}) {
  ports.conversationGeneration = id => id !== actor.conversationId ? null : { engine: attempt().effectiveRole.engine as "claude" | "codex",
    model: attempt().effectiveRole.model, effort: attempt().effectiveRole.effort, serviceTier: null,
    accountId: attempt().accountId ?? null, sessionId: "session-1", agentPath: TRANSCRIPT, ...override };
}

/** The launch receipt of a conversation that has since been given a new host. */
function launchCompleted(ports: PipelinePorts) {
  ports.spawnReceipt = launchId => ({ state: "completed", launchId, conversationId: actor.conversationId, sessionId: "session-1",
    "transcript": TRANSCRIPT, paneId: null, accountId: null, currentGeneration: false });
}

/** Rewrites the live record the way the controller path under test leaves it. */
function record(change: (pipeline: Pipeline, attempt: PipelineStageAttempt) => void) {
  const pipeline = lane();
  change(pipeline, pipeline.runs[0]!.attempts[0]!);
  savePipelines([pipeline]);
}
function controllerPark(detail: string, extra: Partial<PipelineStageAttempt> = {}) {
  record((pipeline, current) => {
    Object.assign(current, { state: "needs_decision", error: detail }, extra);
    Object.assign(pipeline, { state: "needs_decision", stateDetail: detail });
  });
}

async function tickUntilParked(f: Fixture) {
  for (let round = 0; round < 40 && lane().state !== "needs_decision"; round++) {
    await tickPipelines([], f.h.ports);
    f.advance(5 * 60_000);
  }
  expect(lane().state).toBe("needs_decision");
}

/** A turn of the stage's own that ended on `text`. */
async function endedTurn(text: string): Promise<Fixture> {
  const f = await providerRecoveryHarness("codex", "other", "unused");
  f.h.durableTurns.set(TRANSCRIPT, { turn: "terminal", message: { text, ts: f.now() }, lastRecordAt: f.now() });
  return f;
}

const parks = {
  "a provider error": async () => {
    const f = await providerRecoveryHarness("codex", "other", "Provider refused the turn");
    await tickUntilParked(f);
    expect(lane().stateDetail).toContain("stage cut by provider error");
    return f;
  },
  "a usage limit with its automatic retry booked": async () => {
    const f = await parkedAccountHarness("codex", "usage_limit");
    await tickUntilParked(f);
    expect(attempt().providerWait?.stageRetry).toBeDefined();
    return f;
  },
  "a signed-out account": async () => {
    const f = await parkedAccountHarness("codex", "auth_required");
    await tickUntilParked(f);
    return f;
  },
  "a verdict nobody wrote": async () => {
    const f = await endedTurn("Still looking into it.");
    await tickUntilParked(f);
    expect(lane().stateDetail).toContain("stage verdict recovery exhausted");
    return f;
  },
  "a final message whose verdict could not be read": async () => {
    const f = await endedTurn('Done.\n\n```json\n{"status":"maybe"}\n```');
    await tickUntilParked(f);
    return f;
  },
  "a second interruption after a restart": async () => {
    const f = await providerRecoveryHarness("codex", "other", "unused");
    controllerPark("a restart interrupted the replacement attempt again; retry-stage to start another attempt",
      { restartRecovery: { bootId: "fixture-boot", requestedAt: f.h.ports.now(), lastRecordAt: null, replacedAttempt: 1 } });
    return f;
  },
  "a background wait over its limit": async () => {
    const f = await providerRecoveryHarness("codex", "other", "unused");
    controllerPark("background task check ran past its limit", { backgroundWait: { openedAt: f.h.ports.now(), since: f.h.ports.now(),
      until: f.h.ports.now(), silentSince: null, tasks: [{ id: "check", kind: "command" }] } });
    return f;
  },
  "a host found gone on resume": async () => {
    const f = await providerRecoveryHarness("codex", "other", "unused");
    controllerPark("stage host exit confirmed on resume; signal SIGKILL", { completedAt: f.h.ports.now(),
      verdict: { status: "needs_decision" }, pausedHostExit: "stage host exit confirmed on resume; signal SIGKILL" });
    record(pipeline => { pipeline.cursor!.state = "pending"; });
    return f;
  },
  "a runtime switch that failed": async () => {
    const f = await providerRecoveryHarness("codex", "other", "unused");
    record((pipeline, current) => {
      const seat = { engine: "codex" as const, model: current.effectiveRole.model, effort: current.effectiveRole.effort, serviceTier: null, accountId: current.accountId ?? null };
      current.runtimeSwitches = [{ id: "fixture-switch", seq: 1, requestedAt: f.h.ports.now(), settledAt: f.h.ports.now(), actor: { kind: "operator" },
        mode: "fork", phase: "failed", to: { ...seat, accountPinned: false },
        from: { ...seat, conversationId: current.conversationId!, launchId: current.launchId, sessionId: current.sessionId, agentPath: current.agentPath } }];
      parkRuntimeSwitch(pipeline, current, current.runtimeSwitches[0]!, "runtime switch continuation failed: delivery failed", f.h.ports.now());
    });
    return f;
  },
} satisfies Record<string, () => Promise<Fixture>>;

/** The agent works on by itself, reports, and its turn ends. */
async function reportsLate(f: Fixture, verdict: "pass" | "fail" | "needs_decision") {
  f.advance(17 * 60_000);
  f.h.durableTurns.set(TRANSCRIPT, { turn: "busy", message: null, lastRecordAt: f.now(), lastAgentOutputAt: f.now() });
  f.h.setConversationActive(true);
  const accepted = await report(f, verdict);
  expect(accepted.error).toBeUndefined();
  expect(accepted).toMatchObject({ stageId: "plan", attempt: 1, replaced: false, report: { verdict: { status: verdict } } });
}
async function endTurn(f: Fixture) {
  f.advance(60_000);
  f.h.durableTurns.set(TRANSCRIPT, { turn: "terminal", message: { text: "Reported.", ts: f.now() }, lastRecordAt: f.now() });
  f.h.setConversationActive(false);
  await tickPipelines([], f.h.ports);
  await tickPipelines([], f.h.ports);
}

for (const [name, makePark] of Object.entries(parks)) {
  test.each(["pass", "fail", "needs_decision"] as const)(`after ${name} the attempt's own late %s settles it`, async verdict => {
    const f = await makePark();
    bindGeneration(f.h.ports);
    expect(attempt().state).toBe("needs_decision");

    await reportsLate(f, verdict);
    expect(lane().state).toBe("running");
    expect(attempt()).toMatchObject({ state: "running", error: null, completedAt: null });
    expect(attempt().verdict ?? null).toBeNull();
    for (const wait of ["providerWait", "controllerWait", "backgroundWait", "restoreContinuation"] as const) expect(attempt()[wait]).toBeUndefined();

    await endTurn(f);
    expect(lane().runs[0]!.attempts).toHaveLength(1);
    expect(f.h.spawnInputs.filter(input => input.membership.stageId === "plan")).toHaveLength(1);
    expect(attempt().verdict?.status).toBe(verdict);
    if (verdict === "pass") {
      expect(attempt().state).toBe("passed");
      expect(lane().cursor?.stageId).toBe("build");
    } else {
      expect(attempt().state).toBe(verdict === "fail" ? "failed" : "needs_decision");
      expect(lane()).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining(`Finding of the late ${verdict}`) });
    }
    expect((await report(f, "pass")).code).toBe("STAGE_REPORT_SETTLED");
  });
}

test("a late report is settled from the session the conversation continued in", async () => {
  const f = await parks["a provider error"]();
  bindGeneration(f.h.ports, { sessionId: "session-moved", accountId: "account-moved", agentPath: "/codex/stage-1-moved.jsonl" });
  launchCompleted(f.h.ports);
  await reportsLate(f, "pass");
  expect(attempt()).toMatchObject({ sessionId: "session-moved", accountId: "account-moved", agentPath: "/codex/stage-1-moved.jsonl" });
});

const refusals: Record<string, { change: (pipeline: Pipeline, current: PipelineStageAttempt, f: Fixture) => void; code?: string; reason: string }> = {
  "has a successor": { reason: "a later attempt of this stage replaced it", change: (pipeline, current) => {
    pipeline.runs[0]!.attempts.push({ ...structuredClone(current), n: 2, state: "running", error: null, completedAt: null, conversationId: "conversation_successor", accounting: undefined });
    pipeline.state = "running";
  } },
  "was skipped": { reason: "the stage was skipped", change: (_pipeline, current) => { current.state = "skipped"; } },
  "was answered by resolve-decision": { reason: "resolve-decision already answered it", change: (pipeline, current) => {
    pipeline.decisionAnswers = [{ clientRequestId: "answer", expectedRevision: "a".repeat(64), stageId: "plan", attempt: current.n, nextAttempt: 2,
      question: "Which way?", answer: "This way", actor: { kind: "operator" }, at: "2026-01-01T00:00:00.000Z" }];
  } },
  "carries the agent's needs_decision": { reason: "its agent already answered needs_decision", change: (_pipeline, current) => {
    current.verdict = { status: "needs_decision", findings: ["Which way?"] };
  } },
  "carries the agent's needs_decision without findings": { reason: "its agent already answered needs_decision", change: (_pipeline, current) => {
    current.verdict = { status: "needs_decision" };
  } },
  "is on a closed lane": { reason: "the lane is closed", change: pipeline => {
    pipeline.state = "closed"; pipeline.cursor = null; pipeline.closedAt = "2026-01-01T00:00:00.000Z";
  } },
  "is behind the lane's cursor": { reason: "the lane has moved on", change: pipeline => { pipeline.cursor!.stageId = "build"; } },
  "lost its launch to a retry": { reason: "its launch was released to a replacement", change: (_pipeline, current, f) => {
    f.h.ports.spawnReceipt = launchId => ({ state: "completed", launchId, conversationId: actor.conversationId, sessionId: "session-1",
      "transcript": TRANSCRIPT, paneId: null, accountId: null, retryClaimId: "retry" });
  } },
  "has no session left in the registry": { reason: "its conversation has no current session", change: (_pipeline, _current, f) => { f.h.ports.conversationGeneration = () => null; } },
};
test.each(Object.keys(refusals))("a late report is refused and writes nothing when the attempt %s", async name => {
  const f = await parks["a provider error"]();
  bindGeneration(f.h.ports);
  record((pipeline, current) => refusals[name]!.change(pipeline, current, f));
  const before = loadPipelines();
  const refused = await report(f, "pass");
  expect(refused).toMatchObject({ status: 409, code: "STAGE_REPORT_SETTLED", error: expect.stringContaining(refusals[name]!.reason) });
  expect(loadPipelines()).toEqual(before);
});

test("a late report from another conversation is refused and writes nothing", async () => {
  const f = await parks["a provider error"]();
  bindGeneration(f.h.ports);
  const before = loadPipelines();
  expect(await report(f, "pass", { ...actor, conversationId: "conversation_stranger" })).toMatchObject({ status: 403, code: "STAGE_REPORT_NOT_AN_ATTEMPT" });
  expect(loadPipelines()).toEqual(before);
});

test("two late reports racing settle the attempt once", async () => {
  const f = await parks["a provider error"]();
  bindGeneration(f.h.ports);
  f.advance(60_000);
  f.h.durableTurns.set(TRANSCRIPT, { turn: "busy", message: null, lastRecordAt: f.now(), lastAgentOutputAt: f.now() });
  const answers = await Promise.all([report(f, "pass"), report(f, "fail")]);
  const accepted = answers.filter(answer => answer.report);
  expect(accepted).toHaveLength(1);
  expect(answers.find(answer => !answer.report)?.code).toBe("STAGE_REPORT_CHANGED");
  expect(lane().stageReports).toHaveLength(1);
  await endTurn(f);
  expect(lane().runs[0]!.attempts).toHaveLength(1);
  expect(attempt().verdict?.status).toBe(accepted[0]!.report!.verdict.status);
});

test("a late report on a paused lane is kept and settles after resume", async () => {
  const f = await parks["a provider error"]();
  bindGeneration(f.h.ports);
  expect((await patchPipeline(lane().id, { action: "pause", reason: "Hold the lane" }, f.h.ports)).error).toBeUndefined();
  await reportsLate(f, "pass");
  expect(lane().state).toBe("paused");
  await endTurn(f);
  expect(lane()).toMatchObject({ state: "paused", cursor: { stageId: "plan" } });
  expect((await patchPipeline(lane().id, { action: "resume" }, f.h.ports)).error).toBeUndefined();
  await endTurn(f);
  expect(attempt().state).toBe("passed");
  expect(lane().cursor?.stageId).toBe("build");
});

test("a retry refused for a live host names the report the parked attempt still accepts", async () => {
  const f = await parks["a background wait over its limit"]();
  bindGeneration(f.h.ports);
  launchCompleted(f.h.ports);
  f.h.ports.conversationHostProcess = async () => ({ state: "alive", pid: 2_000_000_001 });
  const retry = () => patchPipeline(lane().id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, f.h.ports);
  expect(await retry()).toMatchObject({ status: 409, error: expect.stringContaining("call stage_report") });
  f.h.ports.conversationGeneration = () => null;
  const unreportable = await retry();
  expect(unreportable.status).toBe(409);
  expect(unreportable.error).not.toContain("stage_report");
});

test("an ordinary running attempt keeps reporting without a park decision", async () => {
  const h = harness();
  await runningStructuredStage(h);
  expect((await engineModule.reportStageCompletion({ verdict: "pass", summary: "Done" }, actor, h.ports)).report?.verdict.status).toBe("pass");
});
