import { expect, test, path, IDLE_TURN_QUIET_MS, defaultPipelinePorts, tickPipelines, AgentRegistry, setAgentRegistryForTests, loadPipelines, savePipelines, pipelineIdentity, pipelineRevision, durableStageTurnEvidence, ORIGIN_MAIN_SHA, entry, harness, create, withRuntimeSnapshot, PASS_TEXT, pinStageHead, runningStructuredStage, stageTranscript, BUDGET_STAGES, movingHeadHarness, continueReview, movingHead, driveLegacyTerminalRecheck, stagedRecoveryHarness, recoveryReport, providerRecoveryHarness } from "./engine.fixture";
import type { PipelinePorts } from "./engine.fixture";

test("a staged unpublished report bypasses the recovery probe and follows the pass edge", async () => {
  const f = await stagedRecoveryHarness();
  await tickPipelines([], f.h.ports);
  expect(f.starts()).toBe(1);
  expect(f.registry.readOnlySnapshot().receipts[f.launchId()]?.state).toBe("path-pending");
  const pipeline = loadPipelines()[0]!;
  const attempt = pipeline.runs[0]!.attempts[0]!;
  attempt.report = recoveryReport(f.h.ports.now());
  savePipelines([pipeline]);
  f.h.ports.conversationAgentActive = async () => false;
  pinStageHead(f.h);
  f.advance(3 * 60_000);
  const probes = f.lookups.length;
  await tickPipelines([], f.h.ports);
  expect(f.attempt().state).toBe("passed");
  expect(f.lookups).toHaveLength(probes);
});

test("four limit incidents stay stopped independently across reset", async () => {
  const f = await providerRecoveryHarness("claude", "rate_limit", "You've hit your session limit", 120_000);
  const source = loadPipelines()[0]!;
  const lanes = Array.from({ length: 4 }, (_, n) => {
    const lane = structuredClone(source);
    lane.id = `${source.id.slice(0, 7)}${n}`;
    Object.assign(lane, pipelineIdentity(lane.id, lane.task, lane.repoDir));
    if (lane.delivery) {
      lane.delivery.ownerId = lane.id;
      lane.delivery.target.branch = `refs/heads/${lane.branch}`;
    }
    return lane;
  });
  savePipelines(lanes);
  await tickPipelines([], f.h.ports);
  for (const delay of [0, 180_000, 3600_000]) {
    f.advance(delay);
    await tickPipelines([], { ...f.h.ports });
    const stopped = loadPipelines();
    expect(stopped).toHaveLength(4);
    for (const lane of stopped) {
      expect(lane.state).toBe("needs_decision");
      expect(lane.stateDetail).toContain(new Date(f.resetsAt! * 1_000).toISOString());
      expect(lane.runs[0]!.attempts).toHaveLength(1);
    }
  }
  expect(f.sends).toEqual([]);
  expect(f.h.spawnInputs).toHaveLength(1);
});

for (const reason of ["structured stage ended before its session was discovered", "stage agent exited before its session was discovered"]) {
  test(`a parked discovery failure settles its report: ${reason}`, async () => {
    const h = harness();
    await runningStructuredStage(h);
    h.setConversationActive(false);
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    lane.state = "needs_decision";
    lane.stateDetail = reason;
    attempt.state = "needs_decision";
    attempt.error = reason;
    attempt.report = recoveryReport(h.ports.now());
    savePipelines([lane]);
    await tickPipelines([], h.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.state).toBe("passed");
  });
}

test("a freshly recorded report waits for its live turn when the transcript still shows an older completed turn", async () => {
  const h = harness();
  await runningStructuredStage(h);
  h.setConversationActive(true);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.report = recoveryReport(h.ports.now());
  savePipelines([lane]);
  const oldTurnAt = Date.parse(attempt.report.at) - 1_000;
  h.durableTurns.set("/codex/stage-1.jsonl", { turn: "terminal", lastRecordAt: oldTurnAt,
    message: { text: PASS_TEXT, ts: oldTurnAt } });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.state).toBe("running");
  expect(loadPipelines()[0]!.cursor?.stageId).toBe("plan");
  h.durableTurns.set("/codex/stage-1.jsonl", { turn: "terminal", lastRecordAt: Date.parse(attempt.report.at) + 1_000,
    message: { text: PASS_TEXT, ts: Date.parse(attempt.report.at) + 1_000 } });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.state).toBe("passed");
});

test.each(["nonfatal", "older"] as const)("a %s memory notice leaves restart recovery authoritative", async (notice) => {
  const h = harness();
  await runningStructuredStage(h);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  h.durableTurns.set(attempt.agentPath!, { turn: "busy", message: null,
    lastRecordAt: Date.parse(attempt.startedAt!) + 1 });
  await tickPipelines([], { ...h.ports,
    conversationTurnInterrupted: async () => "dead",
    conversationOutOfMemory: async () => ({ at: notice === "older"
      ? new Date(Date.parse(attempt.startedAt!) - 1).toISOString() : h.ports.now(),
      limitBytes: 15 * 2 ** 30, limit: "agent", fatal: notice !== "nonfatal", process: null }),
  });
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.outOfMemory).toBeUndefined();
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restartRecovery!.replacementAttempt).toBe(2);
});

test("restart recovers a newer interrupted turn after a provider continuation even with an open scan projection", async () => {
  const f = await providerRecoveryHarness("codex", "stream_disconnected", "stream disconnected");
  await tickPipelines([], f.h.ports);
  f.advance(60_000);
  await tickPipelines([], f.h.ports);
  expect(f.sends).toHaveLength(1);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  f.h.durableTurns.set(attempt.agentPath!, { turn: "busy", message: null, lastRecordAt: f.now() + 1 });
  f.advance(IDLE_TURN_QUIET_MS + 1);
  f.h.setConversationActive(null);
  const restarted: PipelinePorts = { ...f.h.ports,
    restartRecoveryBootId: () => "new-turn-boot",
    conversationTurnInterrupted: async () => "idle",
  };
  const open = { ...entry(attempt.agentPath!), activity: "live" as const, activityReason: "jsonl_turn_open" as const };
  await tickPipelines([open], restarted);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restartRecovery!.replacementAttempt).toBe(2);
  await tickPipelines([open], restarted);
  expect(f.h.spawnInputs).toHaveLength(2);
  expect(f.sends).toHaveLength(1);
});

test.each(["codex", "claude"] as const)("a persisted provider cut recovers once behind a restored idle open scan (%s)", async (engine) => {
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const h = harness();
  await runningStructuredStage(h);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  const timestamp = new Date(Date.parse(attempt.startedAt!) + 1).toISOString();
  const transcript = stageTranscript(`provider-idle-${engine}`, engine === "codex" ? [
    { type: "event_msg", timestamp, payload: { type: "task_started", turn_id: "open-before-crash" } },
    { type: "response_item", timestamp, payload: { type: "function_call", name: "exec_command", call_id: "unfinished", arguments: "{}" } },
  ] : [
    { type: "user", timestamp, message: { role: "user", content: "run this stage" } },
    { type: "assistant", timestamp, message: { role: "assistant", stop_reason: null,
      content: [{ type: "tool_use", id: "unfinished", name: "Bash", input: { command: "build" } }] } },
  ]);
  expect(await durableStageTurnEvidence(engine, transcript)).toMatchObject({ turn: "busy", message: null });
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, `provider-idle-${engine}-registry.json`));
  const launchProfile = emptyLaunchProfile({ cwd: "/repo", project: "viewer" });
  registry.reconcileConversations([{ engine, path: transcript, accountId: "account-a", launchProfile,
    turn: { state: "busy", source: "assistant", terminalAt: null }, observedAt: timestamp }]);
  const conversation = registry.conversationForPath(transcript)!;
  const generation = conversation.generations.at(-1)!;
  registry.upsert({ key: { engine, sessionId: generation.id }, artifactPath: transcript, cwd: "/repo",
    accountId: "account-a", launchProfile, status: "idle", host: null,
    structuredHost: { kind: engine === "codex" ? "codex-app-server" : "claude-broker", endpoint: "stdio:fixture",
      process: null, eventCursor: 1, protocolVersion: "v2", writerClaimEpoch: 1,
      activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: "fixture", pendingAction: null });
  attempt.agentPath = transcript;
  attempt.conversationId = conversation.id;
  attempt.sessionId = generation.id;
  attempt.hostEpoch = 1;
  attempt.effectiveRole.engine = engine;
  attempt.effectiveRole.model = engine === "claude" ? "fable" : "gpt-5.6-sol";
  lane.stages[0]!.effectiveRole = { ...attempt.effectiveRole };
  savePipelines([lane]);
  const originalPaths = h.ports.pathForConversation;
  h.ports.pathForConversation = (id) => id === conversation.id ? transcript : originalPaths(id);
  const originalAllowed = h.ports.sourcePathAllowed;
  h.ports.sourcePathAllowed = (file) => file === transcript || originalAllowed(file);
  h.ports.durableTurnEvidence = async (kind, file) => file === transcript
    ? await durableStageTurnEvidence(kind, file) : h.durableTurns.get(file) ?? null;
  h.setConversationActive(false);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait?.condition.kind).toBe("host_death");
  h.advanceWallClock(60_000);
  const open = { ...entry(transcript), activity: "live" as const, activityReason: "jsonl_turn_open" as const };
  // Reload the registry as startup does, retaining the persisted cut in the pipeline store.
  setAgentRegistryForTests(new AgentRegistry(registry.filename));
  try {
    await withRuntimeSnapshot(() => ({ runtime: { hostEpoch: 2 }, sessions: [
      { conversationId: conversation.id, host: "hosted", turn: "idle", attentionIds: [] },
    ] }), async () => {
      for (let tick = 0; tick < 5; tick += 1) {
        const production = defaultPipelinePorts();
        expect(await production.conversationTurnInterrupted!(conversation.id)).toBe("idle");
        expect(await production.conversationAgentActive(conversation.id)).toBeNull();
        const recovered: PipelinePorts = { ...h.ports,
          conversationAgentActive: production.conversationAgentActive,
          conversationTurnInterrupted: production.conversationTurnInterrupted,
          conversationHostUnavailableSince: production.conversationHostUnavailableSince,
          runtimeHostEpoch: production.runtimeHostEpoch,
          restartRecoveryBootId: () => "provider-idle-restoration",
        };
        await tickPipelines([open], recovered);
        h.advanceWallClock(5 * 60_000);
      }
    });
    const attempts = loadPipelines()[0]!.runs[0]!.attempts;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.providerRecoveries?.filter((item) => item.action === "relaunch")).toHaveLength(1);
    expect(attempts[0]!.restartRecovery).toBeUndefined();
    expect(attempts[0]!.severedTurn).toBeUndefined();
    expect(h.spawnInputs).toHaveLength(2);
    expect(h.calls.filter((call) => call.startsWith("stop-host:"))).toHaveLength(1);
  } finally {
    setAgentRegistryForTests(null);
  }
});

test("review budget notes explain the fixed budget in both languages", async () => {
  const { parkedTaskNote } = await import("./taskStatusNote");
  for (const locale of ["en", "uk"] as const) {
    const note = parkedTaskNote("private diagnostics", locale, true, { kind: "review-budget" });
    expect(note).not.toContain("continue-review");
    expect(note).not.toContain("addRounds");
    expect(note).not.toContain("private diagnostics");
  }
});

test.each([false, true])("board actions refuse terminal budget extensions (legacy park: %s)", async (legacy) => {
  const { pipelineActionOptions } = await import("@/components/kanban/stagesModel");
  const { pipelineAnswers } = await import("@/components/pipelines/pipelineBlockModel");
  const h = movingHeadHarness(() => ORIGIN_MAIN_SHA);
  movingHead.ports = h.ports;
  await create(h.ports, BUDGET_STAGES({ to: "build", maxRounds: 1 }, null) as never);
  const parked = (await driveLegacyTerminalRecheck(h)).pipeline;
  if (legacy) { delete parked.reviewPending; savePipelines([parked]); }
  expect(pipelineActionOptions(parked).find(option => option.action === "continue-review")?.refusal).toBe("budget-fixed");
  expect(pipelineActionOptions(parked).find(option => option.action === "accept-head")?.refusal).toBeNull();
  expect(pipelineAnswers(parked, stage => stage.id)?.choices.map(choice => choice.action)).toEqual(["accept-head"]);
  const revision = pipelineRevision(loadPipelines()[0]!);
  expect((await continueReview(parked, "legacy-extension", 2)).status).toBe(409);
  expect(pipelineRevision(loadPipelines()[0]!)).toBe(revision);
});

test.each(["en", "uk"] as const)("provider retry card gives operator-local time in %s", async locale => {
  const { parkedTaskNote } = await import("./taskStatusNote");
  const note = parkedTaskNote("", locale, false, { kind: "provider-retry", resumeAt: "2026-10-05T19:01:00.000Z", timeZone: "Europe/Kyiv" });
  expect(note).toContain("22:01");
  expect(note).toContain("Kyiv");
  expect(note).not.toContain("2026-10-05T19:01:00.000Z");
});
