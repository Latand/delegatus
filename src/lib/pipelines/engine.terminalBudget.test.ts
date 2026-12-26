import { spyOn } from "bun:test";
import { pipelineRoleLookup } from "./roles";
import { expect, test, create, BUDGET_STAGES, movingHeadHarness, driveWithController,
  loadPipelines, savePipelines, realExec, pipelineCompletedUnreviewed, LIMITED_ACCOUNT,
  structuredLatest, tickPipelines, driveLegacyTerminalRecheck, patchPipeline, pipelineRevision } from "./engine.fixture";
import { mergeEligible } from "@/lib/forge/autoMerge";
import { prototypeCriticGate } from "@/lib/prototypeReview/criticGate";
import type { PipelineStageAttempt } from "./types";

async function createFixedLane(h: ReturnType<typeof movingHeadHarness>, stages: unknown, caseId: string) {
  let sequence = 0;
  const ids = spyOn(crypto, "randomUUID").mockImplementation(() =>
    `${caseId}-0000-0000-0000-${(++sequence).toString(16).padStart(12, "0")}`);
  try { await create(h.ports, stages as never); }
  finally { ids.mockRestore(); }
}

function recordReviewLaunches(h: ReturnType<typeof movingHeadHarness>) {
  const observed: Array<{ head: string; state: string }> = [];
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = async (...args) => {
    const lane = loadPipelines()[0]!;
    if (lane.cursor?.stageId === "critique") {
      const head = await h.ports.exec("git", ["rev-parse", "HEAD"], args[0].cwd);
      expect(head.code).toBe(0);
      observed.push({ head: head.stdout.trim(), state: lane.state });
    }
    return spawn(...args);
  };
  return observed;
}

type CriticPolicy = "park" | "advance" | "stop-after-fix" | undefined;
type Intermediate = "prepare" | "validate";

function prototypeStages(policy: CriticPolicy, intermediate?: Intermediate) {
  const builder = { kind: "run", role: { roleId: "builder" }, prompt: "{{task}}" };
  return [
    { ...builder, id: "prototype", next: "critic" },
    { kind: "run", role: { roleId: "visual-critic" }, prompt: "{{prev.output}}", id: "critic",
      next: intermediate === "prepare" ? "prepare" : "publish",
      onFail: { to: "protofix", maxRounds: 2, onExhausted: policy } },
    { ...builder, id: "protofix", next: intermediate === "validate" ? "validate" : "publish" },
    ...(intermediate ? [{ ...builder, id: intermediate, next: "publish" }] : []),
    { ...builder, id: "publish", next: null },
  ];
}

const prototypeCases: Array<{ caseId: string; policy: CriticPolicy; criticPasses: boolean; intermediate?: Intermediate }> = [
  { caseId: "00000011", policy: "park", criticPasses: true },
  { caseId: "00000012", policy: "park", criticPasses: false },
  { caseId: "00000013", policy: "advance", criticPasses: false },
  { caseId: "00000014", policy: "stop-after-fix", criticPasses: false },
  { caseId: "00000015", policy: undefined, criticPasses: false },
  { caseId: "00000016", policy: "park", intermediate: "prepare", criticPasses: true },
  { caseId: "00000017", policy: "park", intermediate: "prepare", criticPasses: false },
  { caseId: "00000018", policy: "park", intermediate: "validate", criticPasses: true },
  { caseId: "00000019", policy: "park", intermediate: "validate", criticPasses: false },
];

test.each(prototypeCases)("prototype routing ($policy, intermediate=$intermediate, re-review passes=$criticPasses)", async ({ caseId, policy, intermediate, criticPasses }) => {
  const h = movingHeadHarness(() => "1".repeat(40));
  h.ports.roleLookup = pipelineRoleLookup;
  await createFixedLane(h, prototypeStages(policy, intermediate), caseId);
  if (policy === undefined) {
    // Older lanes predate the default that creation now writes to the critic edge.
    const lane = loadPipelines()[0]!;
    delete lane.stages.find(stage => stage.id === "critic")!.onFail!.onExhausted;
    savePipelines([lane]);
  }
  const route: string[] = [];
  const { pipeline } = await driveWithController(h, (id, n) => {
    route.push(id);
    if (id === "publish") expect(prototypeCriticGate(loadPipelines()[0]!, id).ok).toBe(true);
    return id === "critic" && (n === 1 || !criticPasses);
  });
  const repair = intermediate === "validate" ? ["protofix", "validate"] : ["protofix"];
  const expected = ["prototype", "critic", ...repair];
  if (policy === "park") {
    expected.push("critic");
    if (!criticPasses) expected.push(...repair, "critic");
  }
  const publishes = policy !== "park" || criticPasses;
  if (publishes && intermediate === "prepare") expected.push("prepare");
  if (publishes) expected.push("publish");
  expect(route).toEqual(expected);
  expect(pipeline.state).toBe(publishes ? "completed" : "needs_decision");
  const gate = prototypeCriticGate(pipeline, "publish");
  if (publishes) {
    expect(gate).toMatchObject({ ok: true, pass: { stageId: "critic", outcome: criticPasses ? "passed" : "fixed" } });
  } else {
    expect(pipeline.cursor?.stageId).toBe("critic");
    expect(pipeline.stateDetail).toContain("fail-edge budget exhausted after 2 round(s)");
    expect(pipeline.runs.find(run => run.stageId === "publish")?.attempts ?? []).toHaveLength(0);
    expect(gate.ok).toBe(false);
  }
});

test("a prototype critic that loses both re-review retries still gates publication after the second fix", async () => {
  const h = movingHeadHarness(() => "1".repeat(40));
  h.ports.roleLookup = pipelineRoleLookup;
  await createFixedLane(h, prototypeStages("park"), "00000021");
  await driveWithController(h, id => id === "critic", 0, (id, n) => id === "critic" && n === 2);

  h.setConversationActive(false);
  for (const n of [2, 3, 4]) {
    const running = loadPipelines()[0]!;
    expect(running.cursor).toMatchObject({ stageId: "critic", state: "running" });
    const index = running.runs.findIndex(run => run.stageId === "critic");
    expect(running.runs[index]!.attempts.at(-1)!.n).toBe(n);
    structuredLatest(index);
    const lostAt = h.ports.now();
    h.ports.conversationHostUnavailableSince = async () => lostAt;
    h.advanceWallClock(5 * 60_000);
    await tickPipelines([], h.ports);
    const routed = loadPipelines()[0]!;
    expect(routed.runs[index]!.attempts.at(-1)).toMatchObject({ state: "failed", verdict: null });
    expect(routed.cursor).toMatchObject({ stageId: n < 4 ? "critic" : "protofix", state: "pending" });
    if (n < 4) await tickPipelines([], h.ports);
  }
  h.setConversationActive(null);
  const { pipeline: reviewing } = await driveWithController(h, new Set(), 0, (id, n) => id === "critic" && n === 5);
  expect(reviewing.cursor).toMatchObject({ stageId: "critic", state: "running" });
  expect(reviewing.runs.find(run => run.stageId === "protofix")!.attempts.at(-1)).toMatchObject({ n: 2, state: "passed" });
  expect(reviewing.runs.find(run => run.stageId === "publish")!.attempts).toHaveLength(0);
  expect(prototypeCriticGate(reviewing, "publish").ok).toBe(false);

  const { pipeline } = await driveWithController(h, new Set());
  expect(pipeline.state).toBe("completed");
  expect(prototypeCriticGate(pipeline, "publish")).toMatchObject({ ok: true, pass: { attempt: 5, outcome: "passed" } });
  expect(pipeline.runs.find(run => run.stageId === "publish")!.attempts).toHaveLength(1);
});

const restartCase = "a fresh controller returns to the prototype critic from a";
test.each(["running repair", "pending publisher"])(`${restartCase} %s`, async checkpoint => {
  const h = movingHeadHarness(() => "1".repeat(40));
  h.ports.roleLookup = pipelineRoleLookup;
  const savedState = process.env.PROTOTYPE_RESTART_STATE;
  if (savedState) {
    const fixtureState = process.env.LLV_STATE_DIR!;
    try {
      process.env.LLV_STATE_DIR = savedState;
      const lane = loadPipelines()[0]!;
      const fix = lane.runs.find(run => run.stageId === "protofix")!.attempts.at(-1)!;
      expect(fix).toMatchObject({ n: 2, state: checkpoint === "running repair" ? "running" : "passed",
        activatedBy: { stageId: "critic", attempt: 2, edge: "fail" } });
      h.advanceWallClock(Date.parse(fix.completedAt ?? fix.startedAt!) + 1_000 - Date.parse(h.ports.now()));
      h.beforeBuildPass();
      // The new process must reserve a fresh conversation for the third review.
      h.ports.spawnAgent = async (input, reserve) => {
        expect(loadPipelines()[0]!.cursor?.stageId).toBe("critic");
        const identity = { launchId: "launch-resumed", conversationId: "conversation_resumed", accountId: input.requestedAccountId ?? LIMITED_ACCOUNT };
        await reserve(identity);
        return { ...identity, sessionId: "session-resumed", transcript: "/codex/resumed.jsonl", paneId: "%9" };
      };
      await driveWithController(h, id => id === "critic");
    } finally {
      process.env.LLV_STATE_DIR = fixtureState;
    }
    return;
  }

  await createFixedLane(h, prototypeStages("park"), checkpoint === "running repair" ? "00000020" : "00000022");
  const { pipeline } = await driveWithController(h, id => id === "critic", 0, (id, n) => id === "protofix" && n === 2);
  expect(pipeline.cursor).toMatchObject({ stageId: "protofix", state: "running" });
  if (checkpoint === "pending publisher") {
    const fix = pipeline.runs.find(run => run.stageId === "protofix")!.attempts.at(-1)!;
    h.beforeBuildPass();
    const passed = h.finish(fix.agentPath!, "pass");
    await tickPipelines([passed], h.ports);
    const saved = loadPipelines()[0]!;
    expect(saved.cursor).toMatchObject({ stageId: "critic", state: "pending",
      activatedBy: { stageId: "protofix", attempt: 2, edge: "pass" } });
    expect(saved.runs.find(run => run.stageId === "critic")!.attempts.at(-1)!.state).toBe("failed");
    expect(saved.runs.find(run => run.stageId === "publish")!.attempts).toHaveLength(0);
    // The previous controller wrote the same pass relay with the fix's declared successor.
    saved.cursor!.stageId = "publish";
    savePipelines([saved]);
  }
  const child = await realExec(process.execPath, ["test", "--timeout=60000", import.meta.filename, "--test-name-pattern", `${restartCase} ${checkpoint}`], process.cwd(), {
    LLV_STATE_DIR: "", PROTOTYPE_RESTART_STATE: process.env.LLV_STATE_DIR!,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_RUNTIME_HOST_CONTROL_URL: "http://127.0.0.1:1",
  }, { timeoutMs: 75_000 });
  expect(child.code, child.stderr).toBe(0);
  const parked = loadPipelines().find(lane => lane.id === pipeline.id)!;
  expect(parked).toMatchObject({ state: "needs_decision", cursor: { stageId: "critic" } });
  expect(parked.stateDetail).toContain("fail-edge budget exhausted after 2 round(s)");
  expect(parked.runs.find(run => run.stageId === "protofix")!.attempts.map(a => a.state)).toEqual(["passed", "passed"]);
  const reviews = parked.runs.find(run => run.stageId === "critic")!.attempts;
  expect(reviews).toHaveLength(3);
  expect(reviews[2]).toMatchObject({ verdict: { status: "fail" }, activatedBy: { stageId: "protofix", attempt: 2, edge: "pass" } });
  expect(parked.runs.find(run => run.stageId === "publish")?.attempts ?? []).toHaveLength(0);
  expect(prototypeCriticGate(parked, "publish").ok).toBe(false);
}, 120_000);

test.each([null, "ship"] as const)("an unconfigured visual critic parks at its budget before %s", async next => {
  const h = movingHeadHarness();
  h.ports.roleLookup = pipelineRoleLookup;
  const stages = BUDGET_STAGES({ to: "build", maxRounds: 2 }, next);
  Object.assign(stages[1]!, { role: { roleId: "visual-critic" }, engine: "claude", access: "read-only" });
  await createFixedLane(h, stages, next ? "30370011" : "30370010");
  const { pipeline } = await driveWithController(h, id => id === "critique");
  expect(pipeline.stages[1]!.onFail?.onExhausted).toBe("park");
  expect(pipeline.state).toBe("needs_decision");
  expect(pipeline.runs.find(run => run.stageId === "critique")!.attempts).toHaveLength(3);
  expect(pipeline.runs.find(run => run.stageId === "build")!.attempts).toHaveLength(3);
  expect(pipeline.runs.find(run => run.stageId === "ship")?.attempts ?? []).toHaveLength(0);
  expect(mergeEligible(pipeline)).toBe(false);
  expect(prototypeCriticGate(pipeline, next ?? "build").ok).toBe(false);
  const snapshot = (lane: typeof pipeline) => ({ state: lane.state, stateDetail: lane.stateDetail, cursor: lane.cursor,
    attempts: lane.runs.map(run => [run.stageId, run.attempts.length]), merge: mergeEligible(lane),
    publication: prototypeCriticGate(lane, next ?? "build").ok });
  const expected = snapshot(pipeline);
  // This process has no controller caches or in-memory fail-edge counters.
  const result = await realExec(process.execPath, ["-e", `
    const { defaultPipelinePorts, tickPipelines } = await import("@/lib/pipelines/engine");
    const { FlowPipelineController } = await import("@/lib/pipelines/controller");
    const { loadPipelines } = await import("@/lib/pipelines/store");
    const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
    const { mergeEligible } = await import("@/lib/forge/autoMerge");
    const { prototypeCriticGate } = await import("@/lib/prototypeReview/criticGate");
    registerPipelineTick(async () => {});
    const read = () => {
      const lane = loadPipelines().find(lane => lane.id === ${JSON.stringify(pipeline.id)});
      return { state: lane.state, stateDetail: lane.stateDetail, cursor: lane.cursor,
        attempts: lane.runs.map(run => [run.stageId, run.attempts.length]), merge: mergeEligible(lane),
        publication: prototypeCriticGate(lane, ${JSON.stringify(next ?? "build")}).ok };
    };
    const before = read();
    let spawns = 0, effects = 0, ticks = 0;
    const errors = [];
    const ports = { ...defaultPipelinePorts(), now: () => ${JSON.stringify(h.ports.now())},
      conversationAgentActive: async () => false, stageHostResident: async () => false,
      paneAgentAlive: async () => false, durableTurnEvidence: async () => null,
      stopStageAgent: async () => ({ outcome: "not-running" }),
      spawnAgent: async () => { spawns++; throw new Error("unexpected budget worker"); },
      exec: async () => { effects++; return { code: 1, stdout: "", stderr: "no external effects" }; } };
    const controller = new FlowPipelineController({
      scan: async () => ({ files: [], complete: true }),
      tickPipelines: async entries => { ticks++; return tickPipelines(entries, ports); },
      tickFlows: async () => ({ changed: false }), now: () => 0,
      publishHeartbeat: () => {}, sweepForgeLinks: () => {}, log: (_message, error) => { if (error) errors.push(String(error)); },
    });
    await controller.tick("test");
    console.log(JSON.stringify({ before, after: read(), spawns, effects, ticked: ticks > 0, errors }));
  `], process.cwd(), { LLV_STATE_DIR: process.env.LLV_STATE_DIR!,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_RUNTIME_HOST_CONTROL_URL: "http://127.0.0.1:1" }, { timeoutMs: 30_000 });
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout.trim())).toEqual({ before: expected, after: expected, spawns: 0, effects: 0, ticked: true, errors: [] });
  expect(snapshot(loadPipelines().find(lane => lane.id === pipeline.id)!)).toEqual(expected);
});

test.each([
  { caseId: "30370001", role: "reviewer", rounds: 3, changed: true },
  { caseId: "30370003", role: "visual-critic", rounds: 2, changed: true },
  { caseId: "30370005", role: "reviewer", rounds: 1, changed: false },
] as const)("terminal $role completes after the final fix (rounds=$rounds, changed=$changed)", async ({ caseId, role, rounds, changed }) => {
  const h = changed ? movingHeadHarness() : movingHeadHarness(() => "1".repeat(40));
  const launched = recordReviewLaunches(h);
  const roleLookup = h.ports.roleLookup!;
  h.ports.roleLookup = id => roleLookup(id === "visual-critic" ? "architect" : id);
  const stages = BUDGET_STAGES({ to: "build", maxRounds: rounds, onExhausted: "advance" }, null);
  Object.assign(stages[1]!, { role: { roleId: role }, engine: role === "visual-critic" ? "claude" : "codex", access: "read-only" });
  await createFixedLane(h, stages, caseId);
  const { pipeline } = await driveWithController(h);
  const reviews = pipeline.runs.find(run => run.stageId === "critique")!.attempts;
  const builds = pipeline.runs.find(run => run.stageId === "build")!.attempts;
  expect(reviews).toHaveLength(rounds);
  expect(builds).toHaveLength(rounds + 1);
  expect(launched).toHaveLength(rounds);
  expect(pipeline).toMatchObject({ state: "completed", cursor: null });
  expect(pipeline.reviewPending).toBeUndefined();
  expect(mergeEligible(pipeline)).toBe(true);
  expect(pipelineCompletedUnreviewed(pipeline)).toMatchObject({ stageId: "critique", findings: 1 });
});

test.each([
  { caseId: "30370006", kind: "repair" }, { caseId: "30370008", kind: "validation" },
] as const)("a terminal spent budget completes after its fix path through $kind", async ({ caseId, kind }) => {
  const h = movingHeadHarness();
  const launched = recordReviewLaunches(h);
  const stages = BUDGET_STAGES({ to: "build", maxRounds: 1 }, null);
  Object.assign(stages[1]!, { role: { roleId: "reviewer" }, access: "read-only" });
  if (kind === "repair") Object.assign(stages[0]!, { onFail: { to: "repair", maxRounds: 1 } });
  else stages[0]!.next = "validation";
  stages.push({ ...stages[0]!, id: kind, next: kind === "repair" ? null : "critique", onFail: undefined } as never);
  await createFixedLane(h, stages, caseId);
  const { pipeline } = await driveWithController(h, (id, n) => id === "critique"
    || (kind === "repair" && id === "build" && n === 2));
  expect(pipeline).toMatchObject({ state: "completed", cursor: null });
  expect(mergeEligible(pipeline)).toBe(true);
  expect(pipelineCompletedUnreviewed(pipeline)?.stageId).toBe("critique");
  expect(launched).toHaveLength(1);
  expect(pipeline.runs.find(run => run.stageId === kind)!.attempts).toHaveLength(1);
});

test.each([true, false])("accept-head delivers the old failed terminal re-check's head (stored metadata: %s)", async hasPending => {
  const h = movingHeadHarness();
  const stages = BUDGET_STAGES({ to: "build", maxRounds: 1 }, null);
  Object.assign(stages[1]!, { role: { roleId: "reviewer" }, access: "read-only" });
  await createFixedLane(h, stages, hasPending ? "30370002" : "30370004");
  const { pipeline: parked } = await driveLegacyTerminalRecheck(h);
  expect(parked.state).toBe("needs_decision");
  expect(mergeEligible(parked)).toBe(false);
  expect(parked.reviewPending?.terminalRecheck).toBe(true);
  if (!hasPending) {
    delete parked.reviewPending;
    savePipelines([parked]);
  }
  const request = { action: "accept-head" as const, clientRequestId: "accept-legacy-terminal-head",
    expectedRevision: pipelineRevision(loadPipelines()[0]!) };
  const stale = await patchPipeline(parked.id, { ...request, expectedRevision: "a".repeat(40) }, h.ports);
  expect(stale.code).toBe("STAGE_CHANGED");
  const accepted = await patchPipeline(parked.id, request, h.ports);
  expect(accepted.error).toBeUndefined();
  expect(accepted.reviewAcceptance).toMatchObject({ stageId: "critique", attempt: 2,
    fixStageId: "build", fixAttempt: 2, currentHead: parked.lastPassedCommit });
  const completed = loadPipelines()[0]!;
  expect(completed).toMatchObject({ state: "completed", cursor: null, lastPassedCommit: parked.lastPassedCommit });
  expect(completed.reviewPending).toBeUndefined();
  expect(completed.runs.find(run => run.stageId === "critique")!.attempts.map(attempt => attempt.state)).toEqual(["failed", "failed"]);
  expect(mergeEligible(completed)).toBe(true);
  expect((await patchPipeline(parked.id, request, h.ports)).replayed).toBe(true);
});

test("restart reconciles a legacy terminal re-check through its passed repair ancestry", async () => {
  const h = movingHeadHarness();
  const stages = BUDGET_STAGES({ to: "build", maxRounds: 1 }, null);
  Object.assign(stages[0]!, { onFail: { to: "repair", maxRounds: 1 } });
  stages.push({ ...stages[0]!, id: "repair", next: null, onFail: undefined } as never);
  await createFixedLane(h, stages, "30370010");
  const saved = loadPipelines()[0]!;
  const reviewStage = saved.stages.find(stage => stage.id === "critique")!;
  const buildStage = saved.stages.find(stage => stage.id === "build")!;
  const repairStage = saved.stages.find(stage => stage.id === "repair")!;
  const at = "2026-12-08T00:00:00.000Z";
  const attempt = (stage: typeof buildStage, n: number, state: PipelineStageAttempt["state"],
    activatedBy: PipelineStageAttempt["activatedBy"], verdict: PipelineStageAttempt["verdict"], output: string): PipelineStageAttempt => ({
    n, state, effectiveRole: structuredClone(stage.effectiveRole), launchId: null, conversationId: null, sessionId: null,
    agentPath: null, paneId: null, flowId: null, startedAt: at, completedAt: at, input: null, activatedBy,
    output, verdict, error: null,
  });
  const review = attempt(reviewStage, 1, "failed", { stageId: "build", attempt: 1, edge: "pass" },
    { status: "fail", findings: ["P2 — Retained terminal finding"] }, "P2 — Retained terminal finding");
  review.budgetSpent = true;
  const firstFix = attempt(buildStage, 1, "passed", null, { status: "pass" }, "first fix");
  const finalFix = attempt(buildStage, 2, "passed", { stageId: "critique", attempt: 1, edge: "fail", budgetSpent: true },
    { status: "pass" }, "final fix");
  const repairSha = "c".repeat(40);
  const repair = attempt(repairStage, 1, "passed", { stageId: "build", attempt: 2, edge: "pass" }, { status: "pass" }, repairSha);
  saved.runs.find(run => run.stageId === "critique")!.attempts = [review];
  saved.runs.find(run => run.stageId === "build")!.attempts = [firstFix, finalFix];
  saved.runs.find(run => run.stageId === "repair")!.attempts = [repair];
  saved.lastPassedCommit = repairSha;
  saved.state = "running";
  saved.closedAt = null;
  saved.cursor = { stageId: "critique", state: "pending", input: repair.output,
    activatedBy: { stageId: "repair", attempt: repair.n, edge: "pass", budgetRecheck: true } };
  savePipelines([saved]);

  await tickPipelines([], h.ports);
  const recovered = loadPipelines()[0]!;
  expect(recovered).toMatchObject({ state: "completed", cursor: null, lastPassedCommit: repairSha });
  expect(recovered.runs.find(run => run.stageId === "critique")!.attempts[0]!.verdict?.findings).toEqual(["P2 — Retained terminal finding"]);
  expect(h.spawnInputs).toHaveLength(0);
});
