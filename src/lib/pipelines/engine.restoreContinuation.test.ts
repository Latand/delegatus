import { expect, test, fs, path, spawn, realExec, realWorktreeLane, stopFixtureProcess, harness, idleStageHostFixture, attachIdleStageHost, defaultPipelinePorts,
  patchPipeline, pipelineRevision, tickPipelines, loadPipelines, savePipelines, durableStageTurnEvidence, withRuntimeSnapshot, recoveryReport, engineModule, entry } from "./engine.fixture";
import { syntheticNoOpRecord, queueOperationRecords } from "@/lib/accounts/migration/fixtures/claudeRecoveryTail";
import type { PipelinePorts } from "./engine";
import { driveRuntimeSwitch, switchOperationKey } from "./runtimeSwitch";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";

const WAIT = 3 * 60_000;

async function saveFromPeerProcess(lane: ReturnType<typeof loadPipelines>[number]) {
  const source = `import { savePipelines } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
    savePipelines(JSON.parse(await Bun.stdin.text()));`;
  const child = spawn(process.execPath, ["-e", source], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.on("data", chunk => { stdout += chunk; });
  child.stderr!.on("data", chunk => { stderr += chunk; });
  const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  child.stdin!.end(JSON.stringify([lane]));
  assertStateChildSuccess(await exited, stderr);
  expect(stdout).toBe("");
}

/** The three delivery windows of one continuation, each ending in a tick. */
async function exhaustRestoreWindows(r: { advance: (ms: number) => void; ports: PipelinePorts }) {
  for (let window = 1; window <= 3; window++) {
    r.advance(WAIT);
    await tickPipelines([], r.ports);
  }
}

async function restoredStage(toolResultOffset?: number) {
  const h = harness();
  return restoreStageTranscript(h, await idleStageHostFixture(h), toolResultOffset);
}

function restoreStageTranscript(h: ReturnType<typeof harness>, f: Awaited<ReturnType<typeof attachIdleStageHost>>, toolResultOffset = -1000) {
  let wall = Date.parse(f.attempt.startedAt!) + 60_000;
  h.ports.now = () => new Date(wall).toISOString();
  const cutAt = h.ports.now();
  const stamp = (offset: number) => new Date(Date.parse(cutAt) + offset).toISOString();
  const records: Record<string, unknown>[] = [
    { type: "user", timestamp: stamp(-2000), message: { role: "user", content: "Finish the stage" } },
    { type: "assistant", timestamp: stamp(-1500), message: { role: "assistant", model: "claude-test", content: [
      { type: "tool_use", id: "background-command", name: "Bash", input: { command: "check", run_in_background: true } },
    ] } },
    { type: "user", timestamp: stamp(toolResultOffset), message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "background-command", content: "Exit code 137" },
    ] } },
    ...queueOperationRecords(stamp(100)),
    syntheticNoOpRecord(stamp(200)),
    { type: "user", uuid: "native-notification", timestamp: stamp(300), origin: "task-notification",
      promptSource: "system", queueTranscriptOnly: true, message: { role: "user", content:
        "<task-notification><task-id>background-command</task-id><status>failed</status><summary>Background shell command did not finish before the previous session ended</summary></task-notification>" } },
  ];
  const write = () => fs.writeFileSync(f.transcriptPath, records.map(row => JSON.stringify(row)).join("\n") + "\n");
  write();
  const sends: Parameters<NonNullable<PipelinePorts["resumeSeveredTurn"]>>[0][] = [];
  let outstanding = false;
  let completed = true;
  let active: boolean | null = null;
  let interrupted: "idle" | "dead" | null = "idle";
  let stopped = false;
  const ports: PipelinePorts = { ...h.ports,
    durableTurnEvidence: durableStageTurnEvidence,
    conversationRestartCut: () => ({ recordedAt: cutAt }),
    conversationAgentActive: async () => active,
    conversationTurnInterrupted: async () => interrupted,
    conversationOperatorStopped: async () => stopped,
    conversationDeliveryOutstanding: () => outstanding,
    conversationDeliveryCompleted: () => completed,
    resumeSeveredTurn: async input => {
      if (input.continuationAllowed && !await input.continuationAllowed()) return false;
      sends.push(input);
      return true;
    },
    pathForConversation: () => f.transcriptPath,
  };
  return { h, f, ports, records, write, sends, cutAt,
    advance: (ms: number) => { wall += ms; },
    setOutstanding: (value: boolean) => { outstanding = value; },
    setCompleted: (value: boolean) => { completed = value; },
    setStopped: () => { stopped = true; },
    setActive: () => { active = true; interrupted = null; },
  };
}

async function tickFromFreshController(r: Awaited<ReturnType<typeof restoredStage>>, cutAt = r.cutAt, surviving = false, queued?: boolean) {
  const probe = path.join(path.dirname(r.f.transcriptPath), "restore-probe.ts");
  const moduleUrl = (file: string) => new URL(file, import.meta.url).href;
  fs.writeFileSync(probe, `
    import { defaultPipelinePorts, tickPipelines } from ${JSON.stringify(moduleUrl("./engine.ts"))};
    import { loadPipelines } from ${JSON.stringify(moduleUrl("./store.ts"))};
    import { durableStageTurnEvidence } from ${JSON.stringify(moduleUrl("./durableEvidence.ts"))};
    import { registerPipelineTick } from ${JSON.stringify(moduleUrl("./controllerSignal.ts"))};
    import { AgentRegistry, setAgentRegistryForTests } from ${JSON.stringify(moduleUrl("../agent/registry.ts"))};
    registerPipelineTick(async () => {});
    const surviving = ${surviving};
    if (surviving) setAgentRegistryForTests(new AgentRegistry(${JSON.stringify(r.f.registry.filename)}, undefined, undefined, { sqliteMode: "off" }));
    const lane = loadPipelines()[0];
    const attempt = lane.runs[0].attempts[0];
    const keys = [];
    const ports = { ...defaultPipelinePorts(),
      now: () => process.argv[2], monotonicNow: () => 0,
      worktreePresent: () => true, headCwd: () => lane.worktreeDir,
      pathForConversation: () => attempt.agentPath,
      conversationIdForPath: () => attempt.conversationId,
      sourcePathAllowed: () => true,
      spawnReceipt: () => null, accountExhausted: () => false, allowedAccountIds: () => null,
      conversationOutOfMemory: async () => null,
      conversationAgentActive: async () => surviving ? false : null, conversationTurnInterrupted: async () => surviving ? "dead" : "idle",
      conversationRestartCutHeld: () => false, conversationInterruption: () => null,
      conversationRestartCut: () => ({recordedAt: ${JSON.stringify(cutAt)}}),
      conversationOperatorStopped: async () => false, conversationDeliveryOutstanding: () => ${!!queued},
      ...(${queued !== undefined} ? { conversationHostProcess: async () => ({ state: "alive", pid: ${r.f.hostPid} }),
        conversationHostLaunchedAt: () => undefined } : {}),
      conversationDeliveryCompleted: () => true,
      durableTurnEvidence: durableStageTurnEvidence,
      resumeSeveredTurn: async input => {
        if (!await input.continuationAllowed()) return false;
        keys.push(input.clientMessageId); return true;
      },
      scheduleTick: () => {},
    };
    await tickPipelines([], ports);
    const current = loadPipelines()[0];
    console.log(JSON.stringify({keys, state: current.state, backgroundWait: current.runs[0].attempts[0].backgroundWait, recovery: current.runs[0].attempts[0].restoreContinuation}));
    await (await import(${JSON.stringify(moduleUrl("../links/taskPageWorker.ts"))})).shutdownTaskPageWorker();
  `);
  const child = spawn(process.execPath, [probe, r.ports.now()], { env: { ...process.env, LLV_STRUCTURED_HOSTS: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.on("data", chunk => { stdout += chunk; });
  child.stderr!.on("data", chunk => { stderr += chunk; });
  const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  assertStateChildSuccess(exit, stderr);
  return { result: JSON.parse(stdout.trim()), pid: child.pid! };
}

test.each([1, 3])("a completed runtime switch retires restore continuation count %s before ordinary verdict handling", async count => {
  const r = await restoredStage();
  try {
    for (let n = 1; n <= count; n++) {
      await tickPipelines([], r.ports);
      r.advance(WAIT);
    }
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    expect(attempt.restoreContinuation?.count).toBe(count);
    const stage = lane.stages[0]!;
    const requestedAt = r.ports.now();
    const record: NonNullable<typeof attempt.runtimeSwitches>[number] = {
      id: "restore-switch", seq: 1, requestedAt, actor: { kind: "operator" }, mode: "fork", phase: "continuing",
      from: { engine: "claude", model: attempt.effectiveRole.model, effort: attempt.effectiveRole.effort,
        serviceTier: null, accountId: attempt.accountId ?? null, conversationId: attempt.conversationId!,
        launchId: attempt.launchId, sessionId: attempt.sessionId, agentPath: attempt.agentPath },
      to: { engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: attempt.accountId ?? null, accountPinned: false },
      cutAt: requestedAt,
    };
    const key = switchOperationKey(record, "continue");
    record.continuationDispatch = { key, at: requestedAt };
    attempt.runtimeSwitches = [record];
    savePipelines([lane]);
    const ledger = new FileClaudeDeliveryLedger();
    const session = path.basename(r.f.transcriptPath, ".jsonl");
    ledger.recordQueued(session, { id: key, text: "Continue the stage", origin: { kind: "agent", role: "pipeline" } }, "turn-started");
    ledger.confirmDelivered(session, key, "switch-prompt");
    r.advance(1000);
    const turnAt = r.ports.now();
    r.records.push({ type: "user", uuid: "switch-prompt", timestamp: turnAt,
      message: { role: "user", content: "Continue the stage" } });
    r.advance(1000);
    const answerAt = Date.parse(r.ports.now());
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "opus",
      stop_reason: "end_turn", content: [{ type: "text", text: "Stage work completed" }] } });
    r.write();
    r.ports.runtimeSwitchDelivery = async () => ({ state: "delivered", at: requestedAt });
    r.ports.conversationGeneration = () => ({ ...record.to, sessionId: "switched-session", agentPath: r.f.transcriptPath });
    await driveRuntimeSwitch(lane, stage, attempt, r.ports, () => savePipelines([lane]), async () => {
      throw new Error("delivered fork must not spawn");
    });
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ sessionId: "switched-session", runtimeEvidenceSince: turnAt,
      runtimeSwitches: [{ phase: "committed", continuedAt: turnAt }] });
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation).toBeUndefined();
    r.advance(WAIT);
    await tickPipelines([], r.ports);
    const current = loadPipelines()[0]!;
    expect(current.state).toBe("running");
    expect(current.runs[0]!.attempts[0]!.verdictRequest?.messageTs).toBe(answerAt);
    expect(current.runs[0]!.attempts[0]!.restoreContinuation).toBeUndefined();
    expect(r.sends).toHaveLength(count + 1);
    expect(r.sends.at(-1)!.clientMessageId).toMatch(/^stage-verdict-request-/);
    expect(r.h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
  } finally { await r.f.end(); }
});

test.each([false, true])("a restart cut before the effective turn cannot claim it (saved recovery: %s)", async saved => {
  const r = await restoredStage();
  try {
    if (saved) await tickPipelines([], r.ports);
    const lane = loadPipelines()[0]!;
    r.advance(1000);
    lane.runs[0]!.attempts[0]!.runtimeEvidenceSince = r.ports.now();
    savePipelines([lane]);
    const { result } = await tickFromFreshController(r);
    expect(result.keys).toEqual([]);
    expect(result.recovery).toBeUndefined();
    expect(result.state).toBe("running");
  } finally { await r.f.end(); }
});

test("a fresh controller gives a later restart its own continuation budget after retiring stale recovery", async () => {
  const r = await restoredStage();
  try {
    for (let n = 1; n <= 3; n++) {
      await tickPipelines([], r.ports);
      r.advance(WAIT);
    }
    const lane = loadPipelines()[0]!;
    lane.runs[0]!.attempts[0]!.runtimeEvidenceSince = r.ports.now();
    savePipelines([lane]);
    r.advance(1000);
    const cutAt = r.ports.now();
    const { result } = await tickFromFreshController(r, cutAt);
    expect(result.state).toBe("running");
    expect(result.recovery).toMatchObject({ cutAt, count: 1, acceptedAt: cutAt });
    expect(result.keys).toEqual([result.recovery.clientMessageId]);
    expect(r.sends.map(send => send.clientMessageId)).not.toContain(result.keys[0]);
  } finally { await r.f.end(); }
});

test.each([
  ["unhosted", -1000], ["missing", -1000],
  ["unhosted", 50], ["missing", 50],
] as const)
("native restore bookkeeping keeps its cut before unavailable-host settlement (%s projection, result at %d ms)", async (projection, toolResultOffset) => {
  const r = await restoredStage(toolResultOffset);
  try {
    // Real host persistence and production host-unavailability read, after grace.
    const unbind = await r.f.bind(0);
    r.f.host.emit({ status: "idle" });
    await unbind();
    fs.utimesSync(r.f.transcriptPath, new Date(r.cutAt), new Date(r.cutAt));
    r.advance(5 * 60_000);
    const production = defaultPipelinePorts({ liveness: { pidAlive: () => false, processIdentity: () => null } });
    r.ports.conversationHostUnavailableSince = production.conversationHostUnavailableSince;
    r.ports.conversationAgentActive = production.conversationAgentActive;
    r.ports.conversationTurnInterrupted = production.conversationTurnInterrupted;
    expect(await production.conversationHostUnavailableSince!(r.f.attempt.conversationId!)).toBe(new Date(Date.parse(r.cutAt) + 300).toISOString());
    expect(await durableStageTurnEvidence("claude", r.f.transcriptPath)).toMatchObject({ turn: "busy" });
    await withRuntimeSnapshot({ sessions: projection === "missing" ? []
      : [{ conversationId: r.f.attempt.conversationId, host: "unhosted", turn: "idle", attentionIds: [] }] },
      async () => { await tickPipelines([], r.ports); });
    const lane = loadPipelines()[0]!;
    expect({ state: lane.state, error: lane.runs[0]!.attempts[0]!.error, sendCount: r.sends.length })
      .toEqual({ state: "running", error: null, sendCount: 1 });
    expect(r.sends[0]).toMatchObject({ conversationId: r.f.attempt.conversationId, transcriptPath: r.f.transcriptPath, policy: "queue" });
    expect(lane.runs[0]!.attempts).toHaveLength(1);
    expect(lane.runs[0]!.attempts[0]!.state).toBe("running");
    expect(r.f.signals).toEqual([]);
    expect(r.h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
    expect(r.h.spawnInputs).toHaveLength(1);
    const evidence = await durableStageTurnEvidence("claude", r.f.transcriptPath);
    expect(evidence).toMatchObject({ turn: "busy", lastAgentEventAt: Date.parse(r.cutAt) + toolResultOffset,
      lastAgentOutputAt: Date.parse(r.cutAt) - 1500 });
  } finally { await r.f.end(); }
});

test.each(["text", "tool_use", "thinking", "prompt", "pipeline prompt"] as const)
("fresh Claude %s after a post-cut shutdown result prevents initial restore continuation", async kind => {
  const r = await restoredStage(50);
  try {
    const timestamp = new Date(Date.parse(r.cutAt) + 500).toISOString();
    if (kind === "pipeline prompt") {
      const ledger = new FileClaudeDeliveryLedger();
      const session = path.basename(r.f.transcriptPath, ".jsonl");
      ledger.recordQueued(session, { id: "fresh-prompt", text: "Check the current work",
        origin: { kind: "agent", role: "pipeline" } }, "turn-started");
      ledger.confirmDelivered(session, "fresh-prompt", "fresh-prompt-row");
    }
    r.records.push(kind.endsWith("prompt")
      ? { type: "user", uuid: "fresh-prompt-row", timestamp, message: { role: "user", content: "Check the current work" } }
      : { type: "assistant", timestamp, message: { role: "assistant", model: "claude-test", content: [
        kind === "text" ? { type: "text", text: "Checking the interrupted command" }
          : kind === "thinking" ? { type: "thinking", thinking: "Inspect the interrupted command" }
            : { type: "tool_use", id: "fresh-command", name: "Bash", input: { command: "check" } },
      ] } });
    r.write();
    await tickPipelines([], r.ports);
    expect(r.sends).toEqual([]);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation).toBeUndefined();
    expect(loadPipelines()[0]!.state).toBe("running");
  } finally { await r.f.end(); }
});

test.each(["deliver", "operator input", "unknown input", "queued operator input", "queued unknown input", "queued agent input", "task attachment", "operator stop", "report", "control", "identity", "lost ACK"] as const)
("restore continuation uses durable structured admission: %s", async scenario => {
  const r = await restoredStage();
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { enqueueStructuredMessage } = await import("@/lib/runtime/structuredMessageDelivery");
  const { delegatusMessageOrigin } = await import("@/lib/runtime/agentMessageAuthor");
  type RuntimeHostClient = import("@/lib/runtime/client").RuntimeHostClient;
  const journal = new RuntimeJournal(path.join(path.dirname(r.f.transcriptPath), "delivery.sqlite"), { structuredHosts: true });
  let commands = 0, deliveries = 0, changed = false;
  const commandInputs: Parameters<RuntimeHostClient["command"]>[0][] = [];
  const publish = () => journal.append({ scope: { type: "session", id: r.f.attempt.conversationId! }, kind: "session-status", payload: {
    conversationId: r.f.attempt.conversationId, sessionKey: r.f.key, hostKind: "claude-broker", host: "hosted", turn: "idle",
    activeTurnId: null, attentionIds: [], provenance: "structured", artifactPath: r.f.transcriptPath,
    writerClaim: "fixture:1", capabilities: { steer: false, structuredAttention: true },
  } });
  publish();
  const client = {
    readSession: async () => {
      if (!changed) {
        changed = true;
        if (scenario.endsWith("input") || scenario === "task attachment") {
          if (scenario.startsWith("queued") || scenario === "task attachment") {
            if (scenario === "queued agent input") {
              const { FileClaudeDeliveryLedger } = await import("@/lib/runtime/claudeStreamBrokerHost");
              const ledger = new FileClaudeDeliveryLedger();
              const session = path.basename(r.f.transcriptPath, ".jsonl");
              ledger.recordQueued(session, { id: "queued-agent-send", text: "Continue work", origin: { kind: "agent", role: "pipeline" } }, "turn-started");
              ledger.confirmDelivered(session, "queued-agent-send", "queued-source");
            }
            r.records.push({ type: "attachment", timestamp: r.ports.now(), entrypoint: "sdk-cli", attachment: {
              type: "queued_command", commandMode: scenario === "task attachment" ? "task-notification" : "prompt",
              source_uuid: "queued-source", prompt: scenario === "queued agent input" ? "Continue work" : "Wait for review",
              ...(scenario === "queued operator input" ? { origin: { kind: "human" } } : {}),
            } });
          } else r.records.push({ type: "user", timestamp: r.ports.now(),
            ...(scenario === "operator input" ? { origin: { kind: "human" } } : {}),
            message: { role: "user", content: "Wait for review" } });
          r.write();
        }
        if (scenario === "operator stop") r.setStopped();
        if (["report", "control", "identity"].includes(scenario)) {
          const lane = loadPipelines()[0]!;
          const attempt = lane.runs[0]!.attempts[0]!;
          if (scenario === "report") attempt.report = recoveryReport(r.ports.now());
          if (scenario === "control") lane.controlGeneration = "operator-control-generation";
          if (scenario === "identity") attempt.conversationId = "conversation_replacement";
          await saveFromPeerProcess(lane);
        }
      }
      return journal.readSession({ conversationId: r.f.attempt.conversationId! });
    },
    operationStatus: async (id: string) => journal.operationResult(id),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      commands++;
      commandInputs.push(structuredClone(command));
      let result = journal.executeOperation(command);
      if (result.receipt.status === "queued") {
        result = journal.transitionOperation(result.operationId, "delivering");
        if (result.receipt.status === "delivering") {
          deliveries++;
          result = journal.transitionOperation(result.operationId, "delivered");
        }
      }
      if (scenario === "lost ACK" && commands === 1) throw new Error("acknowledgment lost");
      return result;
    },
  } as unknown as RuntimeHostClient;
  r.ports.resumeSeveredTurn = async input => {
    const result = await enqueueStructuredMessage({ path: input.transcriptPath, conversationId: input.conversationId,
      clientMessageId: input.clientMessageId, text: input.text, policy: input.policy,
      origin: delegatusMessageOrigin("pipeline", input.project, input.cwd), ...(input.cohortAt ? { cohortAt: input.cohortAt } : {}) }, {
      enabled: () => true, registry: () => r.f.registry, client: () => client, kick: () => {},
      idleContinuationAllowed: input.continuationAllowed,
    });
    if (result?.ok) r.sends.push(input);
    return result?.ok === true;
  };
  try {
    await tickPipelines([], r.ports);
    if (scenario === "lost ACK") await tickPipelines([], r.ports);
    const allowed = ["deliver", "lost ACK", "queued agent input", "task attachment"].includes(scenario);
    expect(changed).toBe(true);
    expect({ commands, deliveries }).toEqual({ commands: scenario === "lost ACK" ? 2 : allowed ? 1 : 0, deliveries: allowed ? 1 : 0 });
    if (scenario === "lost ACK") expect(commandInputs[1]).toEqual(commandInputs[0]);
    expect(r.sends).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
      expect(r.f.registry.deliveryAdmissionForKey(attempt.conversationId!, attempt.restoreContinuation!.clientMessageId))
        .toMatchObject({ outcome: "admitted", state: "delivered" });
    }
  } finally { journal.close(); await r.f.end(); }
});

test("restored stage sends at most three continuations then parks with its persisted count", async () => {
  const r = await restoredStage();
  try {
    for (let n = 1; n <= 3; n++) {
      await tickPipelines([], { ...r.ports, restartRecoveryBootId: () => `boot-${n}` });
      expect(r.sends).toHaveLength(n);
      expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.count).toBe(n);
      r.advance(WAIT);
    }
    await tickPipelines([], r.ports);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
    expect(loadPipelines()[0]!.stateDetail).toContain("3");
    expect(loadPipelines()[0]!.stateDetail).toContain("retry-stage");
    expect(new Set(r.sends.map(send => send.clientMessageId)).size).toBe(3);
  } finally { await r.f.end(); }
});

test("fresh controller processes retain the delivery budget and its exhaustion", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(1);
    const pids: number[] = [];
    for (const count of [2, 3, 3, 3]) {
      r.advance(WAIT);
      const { result, pid } = await tickFromFreshController(r);
      pids.push(pid);
      expect(result.recovery.count).toBe(count);
      expect(result.keys).toHaveLength(count === 2 || pids.length === 2 ? 1 : 0);
      expect(result.state).toBe(pids.length < 3 ? "running" : "needs_decision");
    }
    expect(pids).toHaveLength(4);
  } finally { await r.f.end(); }
});

test("loaded restore records can be changed without mutating the persisted budget", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    const detached = loadPipelines()[0]!;
    detached.runs[0]!.attempts[0]!.restoreContinuation!.count = 3;
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.count).toBe(1);
  } finally { await r.f.end(); }
});

test("a pending delivery holds the restore continuation and cannot spend a second send", async () => {
  const r = await restoredStage();
  try {
    r.setOutstanding(true);
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
    r.setOutstanding(false);
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(1);
    r.setCompleted(false);
    await exhaustRestoreWindows(r);
    expect(r.sends).toHaveLength(1);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
  } finally { await r.f.end(); }
});

async function parkAtRestoreDeliveryDeadline(r: Awaited<ReturnType<typeof restoredStage>>) {
  const lane = loadPipelines()[0]!;
  lane.runs[0]!.attempts.at(-1)!.sessionId = r.f.key.sessionId;
  savePipelines([lane]);
  await tickPipelines([], r.ports);
  r.setCompleted(false);
  await exhaustRestoreWindows(r);
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain("continuation delivery did not complete before its deadline");
  const registryPorts = defaultPipelinePorts();
  r.ports.conversationGeneration = registryPorts.conversationGeneration;
  r.ports.spawnReceipt = registryPorts.spawnReceipt;
  r.ports.conversationHostProcess = registryPorts.conversationHostProcess;
  r.ports.sourcePathAllowed = pathname => pathname === r.f.transcriptPath;
  return parked;
}

test.each(["original", "replacement", "paused replacement", "pre-upgrade resume", "unknown host identity",
  "unknown host identity on dead row", "cleared live host", "cleared unverifiable host"] as const)
("the resumed conversation reports its saved output after retry refuses (%s)", async scenario => {
  const output = "design.md";
  const fixture = await realWorktreeLane("restore-design-output", [
    { id: "design", kind: "run", role: { roleId: "architect" }, engine: "claude", access: "read-only",
      outputs: [output], prompt: "Write the design", next: null },
  ]);
  let host: Awaited<ReturnType<typeof attachIdleStageHost>> | undefined;
  try {
    const replacement = scenario === "replacement" || scenario === "paused replacement" || scenario === "pre-upgrade resume";
    if (replacement) {
      const lane = loadPipelines()[0]!;
      const first = lane.runs[0]!.attempts[0]!;
      first.paneId = null;
      savePipelines([lane]);
      fixture.h.durableTurns.set(first.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(first.startedAt!) + 1 });
      const restarted: PipelinePorts = { ...fixture.h.ports,
        restartRecoveryBootId: () => "replacement-boot",
        restartRecoveryBootStartedAt: () => Date.parse(first.startedAt!) + 1,
        conversationTurnInterrupted: async () => "dead",
      };
      await tickPipelines([entry(first.agentPath!)], restarted);
      await tickPipelines([], restarted);
      expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)).toMatchObject({
        n: 2, restartRecovery: { replacedAttempt: 1 }, restartContext: { previousAttempt: 1 },
      });
    }
    host = await attachIdleStageHost(loadPipelines()[0]!);
    const r = restoreStageTranscript(fixture.h, host);
    const filename = path.join(fixture.worktree, output);
    const draft = "Draft retained after the restart.\n";
    fs.writeFileSync(filename, draft);
    const lane = await parkAtRestoreDeliveryDeadline(r);
    const attemptNumber = replacement ? 2 : 1;
    const guard = { expectedStageId: "design", expectedAttempt: attemptNumber };
    const stopCalls = () => r.h.calls.filter(call => call.startsWith("stop-host:"));
    const previousStops = stopCalls();
    if (scenario === "paused replacement") {
      expect(lane.runs[0]!.attempts.at(-1)).toMatchObject({
        restartRecovery: { replacedAttempt: 1 }, restoreContinuation: { conversationId: host.attempt.conversationId },
      });
      const paused = await patchPipeline(lane.id, { action: "pause", reason: "Wait for the design review" }, r.ports);
      expect(paused.pipeline).toMatchObject({ state: "paused", stateDetail: "paused by operator" });
      const resumed = await patchPipeline(lane.id, { action: "resume" }, r.ports);
      expect(resumed.pipeline).toMatchObject({ state: "needs_decision", stateDetail: lane.stateDetail });
    }
    if (scenario === "pre-upgrade resume") {
      // Load the old resume writer's record directly, before any action can repair its detail.
      lane.pausedAt = r.ports.now();
      r.advance(1_000);
      lane.resumedAt = r.ports.now();
      lane.controlGeneration = "legacy-resume";
      lane.stateDetail = "resumed by operator";
      await saveFromPeerProcess(lane);
      expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)).toMatchObject({
        restartRecovery: { replacedAttempt: 1 }, restoreContinuation: { conversationId: host.attempt.conversationId },
        error: expect.stringContaining("continuation delivery did not complete before its deadline"),
      });
      expect(defaultPipelinePorts().conversationHostExited!(host.attempt.conversationId!, host.attempt.launchId)).toBe(false);
    }
    if (scenario === "cleared live host" || scenario === "cleared unverifiable host") {
      host.registry.setStructuredHost(host.key, null, "dead");
      expect(host.row()).toMatchObject({ structuredHost: null, hostExitProcess: { pid: host.hostPid } });
      if (scenario === "cleared live host") {
        expect(await r.ports.conversationHostProcess!(host.attempt.conversationId!, { requireProcessEvidence: true }))
          .toEqual({ state: "alive", pid: host.hostPid });
      }
    }
    if (scenario === "unknown host identity" || scenario === "unknown host identity on dead row" || scenario === "cleared unverifiable host") {
      if (scenario === "unknown host identity on dead row") {
        host.registry.upsert({ ...host.row(), status: "dead" });
        expect(host.row()).toMatchObject({ status: "dead", structuredHost: { process: { pid: host.hostPid } } });
      }
      r.ports.conversationHostProcess = defaultPipelinePorts({ liveness: { processIdentity: () => null } }).conversationHostProcess;
      expect(await r.ports.conversationHostProcess!(host.attempt.conversationId!, { requireProcessEvidence: true }))
        .toEqual({ state: "unknown", pid: host.hostPid });
    }
    const resume = () => {
      r.setCompleted(true);
      r.setActive();
      r.advance(1_000);
      r.records.push({ type: "user", timestamp: r.ports.now(), origin: { kind: "human" },
        message: { role: "user", content: "Finish the design and report it." } });
      r.write();
    };
    if (scenario !== "original") resume();
    const beforeRetry = loadPipelines()[0]!;
    const retry = await patchPipeline(lane.id, { action: "retry-stage", ...guard }, r.ports);
    expect(retry).toMatchObject({ status: 409, error: expect.stringContaining("call stage_report") });
    expect(stopCalls()).toEqual(previousStops);
    const afterRetry = loadPipelines()[0]!;
    expect(afterRetry.state).toBe("needs_decision");
    expect(afterRetry.stateDetail).toBe(lane.stateDetail);
    expect(afterRetry.cursor).toEqual(beforeRetry.cursor);
    expect(afterRetry.runs).toEqual(beforeRetry.runs);
    if (scenario === "original") resume();
    expect(await fixture.git(fixture.worktree, "status", "--porcelain", "--", output)).toBe("?? design.md");
    r.advance(1_000);
    const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Design complete." },
      { kind: "agent", role: "architect", conversationId: host.attempt.conversationId! }, r.ports);
    expect(report).toMatchObject({ attempt: attemptNumber, report: { verdict: { status: "pass" }, provenance: { outputs: [{ path: output }] } } });
    expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)!.restoreContinuation).toBeUndefined();
    r.advance(1_000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      stop_reason: "end_turn", content: [{ type: "text", text: "Design complete." }] } });
    r.write();
    r.ports.conversationAgentActive = async () => false;
    await tickPipelines([], r.ports);
    const settled = loadPipelines()[0]!;
    expect(settled).toMatchObject({ id: fixture.id, state: "completed", worktreeDir: fixture.worktree });
    expect(settled.runs[0]!.attempts).toHaveLength(attemptNumber);
    expect(settled.runs[0]!.attempts.at(-1)).toMatchObject({
      n: attemptNumber, state: "passed", conversationId: host.attempt.conversationId, verdict: { status: "pass" }, error: null,
    });
    expect(await fixture.git(fixture.worktree, "rev-parse", "HEAD")).toBe(settled.lastPassedCommit);
    expect(await realExec("git", ["show", `HEAD:${output}`], fixture.worktree)).toMatchObject({ code: 0, stdout: draft });
    expect(fs.readFileSync(filename, "utf8")).toBe(draft);
    expect(stopCalls()).toEqual(previousStops);
  } finally {
    await host?.end();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test.each(["gone", "gone on dead row", "cleared host exits", "unknown at reset", "no PID at reset"] as const)
("restore retry checks host exit at the cursor reset (%s)", async scenario => {
  const r = await restoredStage();
  try {
    const lane = await parkAtRestoreDeliveryDeadline(r);
    r.setCompleted(true);
    const request = { action: "retry-stage" as const, expectedStageId: "build", expectedAttempt: 1 };
    if (scenario === "cleared host exits") {
      r.f.registry.setStructuredHost(r.f.key, null, "dead");
      expect(await patchPipeline(lane.id, request, r.ports)).toMatchObject({ status: 409 });
      expect(loadPipelines()[0]!.cursor).toEqual(lane.cursor);
    }
    await stopFixtureProcess(r.f.child);
    if (scenario === "gone on dead row") r.f.registry.upsert({ ...r.f.row(), status: "dead" });
    expect(await r.ports.conversationHostProcess!(r.f.attempt.conversationId!, { requireProcessEvidence: true }))
      .toEqual({ state: "gone", pid: r.f.hostPid });
    r.ports.withRetryCut = async (_conversationId, commit) => {
      if (scenario === "unknown at reset") r.ports.conversationHostProcess = async () => ({ state: "unknown", pid: r.f.hostPid });
      if (scenario === "no PID at reset") {
        const file = r.f.registry.snapshot();
        const row = file.entries[`claude:${r.f.key.sessionId}`]!;
        row.status = "dead";
        row.structuredHost = null;
        delete row.hostExitProcess;
        fs.writeFileSync(r.f.registry.filename, JSON.stringify(file));
      }
      return commit(null);
    };
    const retry = await patchPipeline(lane.id, request, r.ports);
    const after = loadPipelines()[0]!;
    if (scenario !== "unknown at reset" && scenario !== "no PID at reset") {
      expect(retry.error).toBeUndefined();
      expect(after).toMatchObject({ state: "running", cursor: { state: "pending" } });
    } else {
      expect(retry).toMatchObject({ status: 409, error: expect.stringContaining("exit is unconfirmed") });
      expect(after.stateDetail).toBe(lane.stateDetail);
      expect(after.cursor).toEqual(lane.cursor);
    }
    expect(r.h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
  } finally { await r.f.end(); }
});

test.each(["pass", "fail", "needs_decision"] as const)(
  "a restart continuation that re-hosted the stage still settles it with its own late %s", async verdict => {
    const r = await restoredStage();
    try {
      const lane = await parkAtRestoreDeliveryDeadline(r);
      const attempt = lane.runs[0]!.attempts[0]!;
      // Delivering the continuation resumes the same session under its own host operation.
      r.f.registry.upsert({ ...r.f.row(), structuredHostOperationId: "operation-restart-continuation" });
      expect(r.ports.spawnReceipt(attempt.launchId!)).toMatchObject({ state: "completed", currentGeneration: false,
        conversationId: attempt.conversationId, sessionId: attempt.sessionId });
      const says = (text: string, stop: string | null) => {
        r.advance(1_000);
        r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
          stop_reason: stop, content: [{ type: "text", text }] } });
        r.write();
      };
      r.advance(17 * 60_000);
      r.setCompleted(true);
      r.setActive();
      says("The review is finished.", null);
      const report = await engineModule.reportStageCompletion({ verdict, summary: "Finished after the restart.",
        ...(verdict === "pass" ? {} : { findings: [{ severity: "P1", text: "What the late report found" }] }) },
        { kind: "agent", role: "builder", conversationId: attempt.conversationId! }, r.ports);
      expect(report.error).toBeUndefined();
      expect(report).toMatchObject({ attempt: 1, report: { verdict: { status: verdict } } });
      expect(loadPipelines()[0]).toMatchObject({ state: "running", stateDetail: null });
      says("Reported.", "end_turn");
      r.ports.conversationAgentActive = async () => false;
      await tickPipelines([], r.ports);
      await tickPipelines([], r.ports);
      const settled = loadPipelines()[0]!;
      expect(settled.runs[0]!.attempts).toHaveLength(1);
      expect(settled.runs[0]!.attempts[0]).toMatchObject({ conversationId: attempt.conversationId, verdict: { status: verdict },
        state: verdict === "pass" ? "passed" : verdict === "fail" ? "failed" : "needs_decision" });
      expect(settled.state).toBe(verdict === "pass" ? "completed" : "needs_decision");
      expect(r.sends).toHaveLength(1);
      expect(r.h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
    } finally { await r.f.end(); }
  },
);

test.each(["legacy timeout", "successor", "other park", "generation changed during report"] as const)(
  "a resumed report is accepted for any controller park of its current owner (%s)", async scenario => {
    const r = await restoredStage();
    try {
      const lane = await parkAtRestoreDeliveryDeadline(r);
      const run = lane.runs[0]!;
      const attempt = run.attempts[0]!;
      if (scenario === "legacy timeout") {
        attempt.error = lane.stateDetail = "Claude stage build restart continuation 1 of 3 stopped: continuation delivery did not complete before its deadline; inspect background command outputs and retry-stage to continue";
      } else if (scenario === "successor") {
        run.attempts.push({ ...attempt, n: 2, conversationId: "conversation_replacement", state: "running", accounting: undefined });
      } else if (scenario === "other park") {
        attempt.error = lane.stateDetail = "An operator decision is required.";
      } else {
        r.ports.durableTurnEvidence = async () => { r.ports.conversationGeneration = () => null; return null; };
      }
      savePipelines([lane]);
      const before = loadPipelines();
      const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Design complete." },
        { kind: "agent", role: "builder", conversationId: attempt.conversationId! }, r.ports);
      if (scenario === "legacy timeout" || scenario === "other park") {
        expect(report.report?.verdict.status).toBe("pass");
      } else {
        expect(report).toMatchObject({ status: 409, code: "STAGE_REPORT_SETTLED" });
        expect(loadPipelines()).toEqual(before);
      }
    } finally { await r.f.end(); }
  },
);

test.each(["missing", "failed"] as const)("%s delivery proof cannot admit a second continuation", async proof => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    if (proof === "missing") delete r.ports.conversationDeliveryCompleted;
    else r.ports.conversationDeliveryCompleted = () => { throw new Error("receipt read refused"); };
    await exhaustRestoreWindows(r);
    expect(r.sends).toHaveLength(1);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.count).toBe(3);
  } finally { await r.f.end(); }
});

test.each(["refused", "lost ACK", "exception"] as const)("a %s continuation reuses its reserved delivery identity", async outcome => {
  const r = await restoredStage();
  try {
    const keys: string[] = [];
    r.ports.resumeSeveredTurn = async input => {
      keys.push(input.clientMessageId);
      if (outcome === "exception") throw new Error("transport unavailable");
      if (outcome === "lost ACK") input.onUncertain?.();
      return false;
    };
    await tickPipelines([], r.ports);
    await tickPipelines([], r.ports);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.count).toBe(1);
    await exhaustRestoreWindows(r);
    // Offered again in each window, always as the same one delivery.
    expect(new Set(keys).size).toBe(1);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
  } finally { await r.f.end(); }
});

test("operator stop retains its authority over restored stage recovery", async () => {
  const r = await restoredStage();
  try {
    r.setStopped();
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  } finally { await r.f.end(); }
});

test("a genuine running turn is never prompted or expired by restore recovery", async () => {
  const r = await restoredStage();
  try {
    r.setActive();
    await tickPipelines([], r.ports);
    r.advance(4 * WAIT);
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.state).toBe("running");
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  } finally { await r.f.end(); }
});

test("a surviving Claude process can report after the restart delivery deadline", async () => {
  const r = await restoredStage();
  try {
    // The restart saw an open turn, then attempted delivery before the
    // surviving process could publish another transcript record.
    r.ports.resumeSeveredTurn = async () => false;
    await tickPipelines([], r.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.count).toBe(1);
    const owner = spawn("sleep", ["300"], { stdio: "ignore" });
    const exited = new Promise(resolve => owner.once("exit", resolve));
    const { captureProcessIdentity } = await import("@/lib/processIdentity");
    const oldOwner = captureProcessIdentity(owner.pid!);
    owner.kill();
    await exited;
    r.f.registry.agentStateWrite(file => {
      file.entries[`claude:${r.f.key.sessionId}`]!.claimOwner = `structured-host:${JSON.stringify(oldOwner)}`;
    });
    Object.assign(r.ports, { conversationRestartSurvivor: defaultPipelinePorts().conversationRestartSurvivor });
    r.ports.conversationAgentActive = async () => false;
    r.ports.conversationTurnInterrupted = async () => "dead";
    r.advance(WAIT + 1000);
    const restarted = await tickFromFreshController(r, r.cutAt, true);
    expect(restarted.result).toMatchObject({ state: "running", keys: [] });
    const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Work and checks completed" },
      { kind: "agent", role: "builder", conversationId: r.f.attempt.conversationId! }, r.ports);
    expect(report).toHaveProperty("report.verdict.status", "pass");
    r.advance(1000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      stop_reason: "end_turn", content: [{ type: "text", text: "Work and checks completed." }] } });
    r.write();
    await tickPipelines([], r.ports);
    const [attempt] = loadPipelines()[0]!.runs[0]!.attempts;
    expect(attempt!.verdict?.status).toBe("pass");
    expect(r.h.spawnInputs).toHaveLength(1);
    expect(r.h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
  } finally { await r.f.end(); }
});

test("the native Claude verdict settles across a restart with stale open scan and journal rows", async () => {
  const r = await restoredStage();
  try {
    r.setActive();
    r.advance(1000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      stop_reason: "end_turn", content: [{ type: "text", text: 'Committed.\n\n```json\n{"status":"pass"}\n```' }] } });
    r.write();
    await tickPipelines([{ ...entry(r.f.transcriptPath), activity: "live" }], r.ports);
    const [attempt] = loadPipelines()[0]!.runs[0]!.attempts;
    expect(attempt!.verdict?.status).toBe("pass");
    expect(r.sends).toHaveLength(0);
  } finally { await r.f.end(); }
});

test("a scan and runtime that agree work is live retain the cheap controller path", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    r.setActive();
    let reads = 0;
    r.ports.durableTurnEvidence = async () => { reads++; throw new Error("live turn read its history"); };
    await tickPipelines([{ ...entry(r.f.transcriptPath), activity: "live" }], r.ports);
    expect(reads).toBe(0);
    expect(r.sends).toHaveLength(1);
    expect(loadPipelines()[0]!.state).toBe("running");
  } finally { await r.f.end(); }
});

test("real Claude tool work keeps the idle-host quiet bound after restore", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    r.advance(1000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      content: [{ type: "tool_use", id: "long-check", name: "Bash", input: { command: "check" } }] } });
    r.write();
    r.advance(WAIT);
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(1);
    expect(loadPipelines()[0]!.state).toBe("running");
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.count).toBe(1);
    r.advance(12 * 60_000);
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(2);
  } finally { await r.f.end(); }
});

test("work after continuation can report through the stage completion writer and settle normally", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(1);
    r.advance(1000);
    const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Work and checks completed" },
      { kind: "agent", role: "builder", conversationId: r.f.attempt.conversationId! }, r.ports);
    expect(report).not.toHaveProperty("error");
    r.advance(1000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      stop_reason: "end_turn", content: [{ type: "text", text: "Work and checks completed." }] } });
    r.write();
    await tickPipelines([], r.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
    expect(r.sends).toHaveLength(1);
  } finally { await r.f.end(); }
});

test("a restored terminal turn without a report gets another continuation before missing-verdict settlement", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    r.advance(1000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      stop_reason: "end_turn", content: [{ type: "text", text: "I will check the interrupted command." }] } });
    r.write();
    r.advance(WAIT);
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(2);
    expect(loadPipelines()[0]!.state).toBe("running");
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  } finally { await r.f.end(); }
});

test.each(["prompt", "stop", "pending", "active", "native tool work", "account", "restart hold", "deploy hold"] as const)
("restore delivery rechecks %s at the final admission callback", async change => {
  const r = await restoredStage();
  try {
    let changed = false;
    r.ports.allowedAccountIds = () => changed && change === "account" ? [] : null;
    r.ports.conversationRestartCutHeld = () => changed && change === "restart hold";
    r.ports.conversationInterruption = () => changed && change === "deploy hold" ? {
      state: "owed", recordedAt: r.ports.now(), resolvedAt: null,
    } : null;
    r.ports.resumeSeveredTurn = async input => {
      changed = true;
      if (change === "prompt") {
        r.records.push({ type: "user", timestamp: new Date(Date.parse(r.cutAt) + 500).toISOString(),
          origin: { kind: "human" }, message: { role: "user", content: "Wait for my review" } });
        r.write();
      } else if (change === "stop") r.setStopped();
      else if (change === "pending") r.setOutstanding(true);
      else if (change === "active") r.setActive();
      else if (change === "native tool work") {
        r.advance(1000);
        r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
          content: [{ type: "tool_use", id: "native-check", name: "Bash", input: { command: "check" } }] } });
        r.write();
      }
      const allowed = await input.continuationAllowed!();
      if (allowed) r.sends.push(input);
      return allowed;
    };
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  } finally { await r.f.end(); }
});

test.each(["unchanged", "report", "control", "identity", "session", "evidence floor", "engine"] as const)("a live queue callback rereads persisted %s authority", async change => {
  const r = await restoredStage();
  try {
    r.ports.resumeSeveredTurn = async input => {
      const lane = loadPipelines()[0]!;
      const attempt = lane.runs[0]!.attempts[0]!;
      if (change === "report") attempt.report = recoveryReport(r.ports.now());
      if (change === "control") lane.controlGeneration = "operator-control-generation";
      if (change === "identity") attempt.conversationId = "conversation_replacement";
      if (change === "session") attempt.sessionId = "switched-session";
      if (change === "evidence floor") attempt.runtimeEvidenceSince = new Date(Date.parse(r.cutAt) + 1000).toISOString();
      if (change === "engine") attempt.effectiveRole.engine = "codex";
      if (change !== "unchanged") await saveFromPeerProcess(lane);
      const before = loadPipelines()[0]!;
      const allowed = await input.continuationAllowed!();
      expect(allowed).toBe(change === "unchanged");
      expect(loadPipelines()[0]).toEqual(before);
      if (allowed) r.sends.push(input);
      return allowed;
    };
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(change === "unchanged" ? 1 : 0);
  } finally { await r.f.end(); }
});

test("a continuation reserved for an earlier conversation cannot be redirected by a later tick", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    attempt.conversationId = "conversation_successor";
    savePipelines([lane]);
    r.advance(WAIT);
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.conversationId).toBe(r.f.attempt.conversationId!);
  } finally { await r.f.end(); }
});

test.each(["transcript", "runtime", "operator lookup"] as const)("new input during the %s await withdraws restore admission", async step => {
  const r = await restoredStage();
  try {
    let injecting = false, changed = false;
    const change = () => {
      if (!injecting || changed) return;
      changed = true;
      r.records.push({ type: "user", timestamp: r.ports.now(), origin: { kind: "human" },
        message: { role: "user", content: "Hold for review" } });
      r.write();
    };
    if (step === "transcript") r.ports.durableTurnEvidence = async (...args) => {
      const evidence = await durableStageTurnEvidence(...args);
      change();
      return evidence;
    };
    if (step === "runtime") r.ports.conversationAgentActive = async () => { change(); return null; };
    if (step === "operator lookup") r.ports.conversationOperatorStopped = async () => { change(); return false; };
    r.ports.resumeSeveredTurn = async input => {
      injecting = true;
      const allowed = await input.continuationAllowed!();
      if (allowed) r.sends.push(input);
      expect(changed).toBe(true);
      return allowed;
    };
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
  } finally { await r.f.end(); }
});

test("a transcript append during delivery reconciliation cannot expire a newly working turn", async () => {
  const r = await restoredStage();
  try {
    await tickPipelines([], r.ports);
    r.advance(3 * WAIT);
    r.ports.conversationDeliveryCompleted = () => {
      r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
        content: [{ type: "tool_use", id: "recheck", name: "Bash", input: { command: "check" } }] } });
      r.write();
      return true;
    };
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(1);
    expect(loadPipelines()[0]!.state).toBe("running");
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.count).toBe(1);
  } finally { await r.f.end(); }
});

test("operator stop arriving during the final runtime lookup withdraws dispatch", async () => {
  const r = await restoredStage();
  try {
    let injecting = false;
    r.ports.conversationAgentActive = async () => { if (injecting) r.setStopped(); return null; };
    r.ports.resumeSeveredTurn = async input => {
      injecting = true;
      const allowed = await input.continuationAllowed!();
      if (allowed) r.sends.push(input);
      return allowed;
    };
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
  } finally { await r.f.end(); }
});

test.each(["unreadable", "partial history"] as const)("%s evidence refuses delivery and reaches a durable deadline", async cause => {
  const r = await restoredStage();
  try {
    r.ports.durableTurnEvidence = async () => cause === "unreadable" ? null
      : { turn: "busy", message: null, lastAgentEventAt: Date.parse(r.cutAt) - 1000, promptHistoryComplete: false };
    await tickPipelines([], r.ports);
    await exhaustRestoreWindows(r);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  } finally { await r.f.end(); }
});

test.each(["normal Claude", "Codex", "final verdict"] as const)("%s retains its existing settlement behaviour", async kind => {
  const r = await restoredStage(50);
  try {
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    if (kind === "normal Claude") r.ports.conversationRestartCut = () => null;
    if (kind === "Codex") {
      attempt.effectiveRole = { ...attempt.effectiveRole, engine: "codex", model: "gpt-5.6-sol" };
      savePipelines([lane]);
      r.ports.durableTurnEvidence = async () => ({ turn: "busy", message: null,
        lastAgentEventAt: Date.parse(r.cutAt) - 1000, lastRecordAt: Date.parse(r.cutAt) + 1000 });
    }
    if (kind === "final verdict") {
      r.records.push({ type: "assistant", timestamp: new Date(Date.parse(r.cutAt) + 1000).toISOString(),
        message: { role: "assistant", model: "claude-test", stop_reason: "end_turn", content: [
          { type: "text", text: 'Done\n\n```json\n{"status":"pass","findings":[]}\n```' },
        ] } });
      r.write();
    }
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation).toBeUndefined();
    if (kind === "final verdict") expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
  } finally { await r.f.end(); }
});

test.each(["restart hold", "deploy hold", "operator stop"] as const)
("a genuine final verdict settles before the restore %s", async hold => {
  const r = await restoredStage();
  try {
    r.records.push({ type: "assistant", timestamp: new Date(Date.parse(r.cutAt) + 1000).toISOString(),
      message: { role: "assistant", model: "claude-test", stop_reason: "end_turn", content: [
        { type: "text", text: 'Done\n\n```json\n{"status":"pass","findings":[]}\n```' },
      ] } });
    r.write();
    r.ports.conversationRestartCutHeld = () => hold === "restart hold";
    r.ports.conversationInterruption = () => hold === "deploy hold" ? { state: "owed", recordedAt: r.cutAt, resolvedAt: null } : null;
    if (hold === "operator stop") r.setStopped();
    await tickPipelines([], r.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
    expect(r.sends).toHaveLength(0);
  } finally { await r.f.end(); }
});

test.each(["plain", "queued"] as const)("same-millisecond %s operator input prevents restore continuation across controller restart", async shape => {
  const r = await restoredStage();
  try {
    r.records.push(shape === "plain" ? { type: "user", timestamp: r.cutAt, origin: { kind: "human" },
      message: { role: "user", content: "Wait for my review before doing more work" } }
      : { type: "attachment", timestamp: r.cutAt, attachment: { type: "queued_command", commandMode: "prompt",
        origin: { kind: "human" }, prompt: "Wait for my review before doing more work" } });
    r.write();
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation).toBeUndefined();
    const { result } = await tickFromFreshController(r);
    expect(result.keys).toEqual([]);
    expect(result.recovery).toBeUndefined();
  } finally { await r.f.end(); }
});


test.each(["plain", "queued"] as const)("same-time %s operator input cancels a persisted restore with an unknown prompt boundary", async shape => {
  const r = await restoredStage();
  try {
    r.ports.durableTurnEvidence = async () => null;
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(0);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.promptBoundary).toBeNull();
    r.records.push(shape === "plain" ? { type: "user", timestamp: r.cutAt, origin: { kind: "human" },
      message: { role: "user", content: "Wait for review" } }
      : { type: "attachment", timestamp: r.cutAt, attachment: { type: "queued_command", commandMode: "prompt",
        origin: { kind: "human" }, prompt: "Wait for review" } });
    r.write();
    const { result } = await tickFromFreshController(r);
    expect(result.keys).toEqual([]);
    expect(result.state).toBe("needs_decision");
    expect(result.recovery.promptBoundary).toBeNull();
    expect(result.recovery.count).toBe(1);
  } finally { await r.f.end(); }
});


test.each(["no input", "plain", "queued", "undated"] as const)("large restore history preserves %s input authority before the initial boundary", async shape => {
  const r = await restoredStage();
  try {
    r.records.unshift({ type: "system", subtype: "historical-context", content: "x".repeat(9 * 1024 * 1024) });
    if (shape !== "no input") r.records.push(shape !== "queued" ? { type: "user", ...(shape === "undated" ? {} : { timestamp: r.cutAt }), origin: { kind: "human" },
      message: { role: "user", content: "Wait for review" } }
      : { type: "attachment", timestamp: r.cutAt, attachment: { type: "queued_command", commandMode: "prompt",
        origin: { kind: "human" }, prompt: "Wait for review" } });
    r.write();
    await tickPipelines([], r.ports);
    expect(r.sends).toHaveLength(shape === "no input" ? 1 : 0);
    if (shape !== "no input") expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation?.acceptedAt).toBeUndefined();
  } finally { await r.f.end(); }
});

/* Recorded 2026-12-17: a Viewer restart left a fix stage's Claude engine
   running with its owner gone. The engine had ended its turn a minute before
   the cut to wait on its own background checks. A continuation was reserved
   and never admitted, and the lane parked at its three minute deadline; 52 s
   later the engine resumed on a background notification, worked on, ended its
   turn waiting again and would have reported. */
test("a surviving engine idle at the cut resumes after the delivery deadline and settles the same attempt", async () => {
  const r = await restoredStage();
  try {
    const stamp = (offset: number) => new Date(Date.parse(r.cutAt) + offset).toISOString();
    r.records.splice(0, r.records.length,
      { type: "user", timestamp: stamp(-120_000), message: { role: "user", content: "Apply the review finding" } },
      { type: "assistant", timestamp: stamp(-90_000), message: { role: "assistant", model: "claude-test", content: [
        { type: "tool_use", id: "privacy-gate", name: "Bash", input: { command: "check", run_in_background: true } }] } },
      { type: "user", timestamp: stamp(-89_000), message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "privacy-gate", content: "Command running in background with ID: privacy-gate." }] } },
      { type: "assistant", timestamp: stamp(-62_000), message: { role: "assistant", model: "claude-test", stop_reason: "end_turn",
        content: [{ type: "text", text: "Privacy gate and driver are both running; waiting." }] } });
    r.write();
    const refusals: string[] = [];
    r.ports.resumeSeveredTurn = async input => {
      if (input.continuationAllowed && !await input.continuationAllowed()) return false;
      input.onRefused?.("automatic continuation unavailable: recipient host is hosted and has no writer claim");
      refusals.push(input.clientMessageId);
      return false;
    };
    await tickPipelines([], r.ports);
    const reserved = loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation!;
    // The persisted record of the incident: count 1, reserved, never accepted.
    expect(reserved).toMatchObject({ count: 1, cutAt: r.cutAt, clientMessageId: expect.stringMatching(/^stage-restore-.+-1$/),
      deadline: stamp(WAIT) });
    expect(reserved).not.toHaveProperty("acceptedAt");
    expect(refusals).toHaveLength(1);

    // The restart left the engine running while its recorded owner is gone.
    const owner = spawn("sleep", ["300"], { stdio: "ignore" });
    const exited = new Promise(resolve => owner.once("exit", resolve));
    const { captureProcessIdentity } = await import("@/lib/processIdentity");
    const oldOwner = captureProcessIdentity(owner.pid!);
    owner.kill();
    await exited;
    r.f.registry.agentStateWrite(file => {
      file.entries[`claude:${r.f.key.sessionId}`]!.claimOwner = `structured-host:${JSON.stringify(oldOwner)}`;
    });
    Object.assign(r.ports, { conversationRestartSurvivor: defaultPipelinePorts().conversationRestartSurvivor });
    r.ports.conversationAgentActive = async () => false;
    r.ports.conversationTurnInterrupted = async () => "dead";

    const parkedOrReplaced = () => {
      const lane = loadPipelines()[0]!;
      return { state: lane.state, attempts: lane.runs[0]!.attempts.length, error: lane.runs[0]!.attempts[0]!.error };
    };
    r.advance(WAIT + 2_000);
    await tickPipelines([], r.ports);
    expect(parkedOrReplaced()).toEqual({ state: "running", attempts: 1, error: null });

    // 52 s after the deadline a background notification resumes the engine.
    r.advance(52_000);
    r.records.push({ type: "user", timestamp: r.ports.now(), origin: "task-notification", promptSource: "system", queueTranscriptOnly: true,
      message: { role: "user", content: "<task-notification><task-id>driver</task-id><status>completed</status></task-notification>" } });
    r.advance(1_000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      content: [{ type: "text", text: "The driver has started on the runner." }] } });
    r.write();
    await tickPipelines([], r.ports);
    expect(parkedOrReplaced()).toEqual({ state: "running", attempts: 1, error: null });

    // It ends that turn waiting on a new background check: nothing is owed now.
    r.advance(5 * 60_000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test", stop_reason: "end_turn",
      content: [{ type: "text", text: "The privacy gate is running on the merged head. I'll report when it finishes." }] } });
    r.write();
    await tickPipelines([], r.ports);
    expect(parkedOrReplaced()).toEqual({ state: "running", attempts: 1, error: null });
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.restoreContinuation).toBeUndefined();

    r.advance(10 * 60_000);
    const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Fix committed and checks passed" },
      { kind: "agent", role: "builder", conversationId: r.f.attempt.conversationId! }, r.ports);
    expect(report).toHaveProperty("report.verdict.status", "pass");
    r.advance(1_000);
    r.records.push({ type: "assistant", timestamp: r.ports.now(), message: { role: "assistant", model: "claude-test",
      stop_reason: "end_turn", content: [{ type: "text", text: "Fix committed and checks passed." }] } });
    r.write();
    await tickPipelines([], r.ports);
    const [attempt, ...others] = loadPipelines()[0]!.runs[0]!.attempts;
    expect(others).toEqual([]);
    expect(attempt!.verdict?.status).toBe("pass");
    // One restart continuation, never a second one past the survivor's deadline.
    expect(refusals.filter(key => key.startsWith("stage-restore-"))).toEqual([reserved.clientMessageId]);
    expect(r.h.spawnInputs).toHaveLength(1);
    expect(r.f.signals).toEqual([]);
    expect(r.h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
  } finally { await r.f.end(); }
});

/* Recorded 2026-12-17: retry-stage refused a parked attempt for its live
   host, while a send to that conversation was refused because the attempt
   had settled. The host was an orphan nobody could write to, and for five
   minutes neither operation could go through. */
async function orphanTheStageHost(r: Awaited<ReturnType<typeof restoredStage>>) {
  const owner = spawn("sleep", ["300"], { stdio: "ignore" });
  const exited = new Promise(resolve => owner.once("exit", resolve));
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const oldOwner = captureProcessIdentity(owner.pid!);
  owner.kill();
  await exited;
  r.f.registry.agentStateWrite(file => {
    file.entries[`claude:${r.f.key.sessionId}`]!.claimOwner = `structured-host:${JSON.stringify(oldOwner)}`;
  });
}

test("retry-stage stops an idle orphaned stage host and goes through", async () => {
  const r = await restoredStage();
  try {
    const lane = await parkAtRestoreDeliveryDeadline(r);
    const request = { action: "retry-stage" as const, expectedStageId: "build", expectedAttempt: 1 };
    // While its owner lives, the live host keeps the refusal it always had.
    r.ports.stopOrphanedStageHost = defaultPipelinePorts().stopOrphanedStageHost;
    expect(await patchPipeline(lane.id, request, r.ports)).toMatchObject({ status: 409, error: expect.stringContaining("call stage_report") });
    expect(await r.ports.conversationHostProcess!(r.f.attempt.conversationId!, { requireProcessEvidence: true }))
      .toEqual({ state: "alive", pid: r.f.hostPid });

    await orphanTheStageHost(r);
    const retry = await patchPipeline(lane.id, request, r.ports);
    expect(retry.error).toBeUndefined();
    expect(loadPipelines()[0]).toMatchObject({ state: "running", cursor: { state: "pending" } });
    expect((await r.ports.conversationHostProcess!(r.f.attempt.conversationId!, { requireProcessEvidence: true }))!.state).toBe("gone");
  } finally { await r.f.end(); }
});

test.each(["grace", "refused"] as const)("retry-stage names when an orphaned stage host in its %s is stopped", async state => {
  const r = await restoredStage();
  try {
    const lane = await parkAtRestoreDeliveryDeadline(r);
    const until = Date.parse(r.cutAt) + 10 * 60_000;
    const stops: string[] = [];
    r.ports.stopOrphanedStageHost = async conversationId => {
      stops.push(conversationId);
      return { state, until, detail: state === "grace" ? "background work (background task b1)" : "a pending stop owns the row" };
    };
    const retry = await patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }, r.ports);
    expect(retry.status).toBe(409);
    const error = String(retry.error);
    expect(error).toContain(new Date(until).toISOString());
    expect(error).toContain(state === "grace" ? "retry-stage is accepted from" : "retry-stage again from");
    expect(stops).toEqual([r.f.attempt.conversationId!]);
    const after = loadPipelines()[0]!;
    expect(after.state).toBe("needs_decision");
    expect(after.cursor).toEqual(lane.cursor);
    expect(r.f.signals).toEqual([]);
  } finally { await r.f.end(); }
});

/* Recorded 2026-12-17 (lane 7228da83, fix2 attempt 1): the restarted host
   wrote the CLI's transcript-only task notification and waited for a prompt.
   The continuation was reserved, and the queue asked the stage once more just
   before running it. That question counted the continuation's own assigned
   reservation as a newer delivery, so it cancelled itself ("automatic
   continuation cancelled after newer stage activity"), the deadline parked the
   attempt, and its live host kept the stage. Every restart continuation that
   reached the queue since 2026-11-26 ended this way. */
test.each(["its own reservation", "another delivery"] as const)
("a restart continuation the queue re-checks after reserving it counts only %s as outstanding", async pending => {
  const r = await restoredStage();
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { enqueueStructuredMessage } = await import("@/lib/runtime/structuredMessageDelivery");
  const { delegatusMessageOrigin } = await import("@/lib/runtime/agentMessageAuthor");
  type RuntimeHostClient = import("@/lib/runtime/client").RuntimeHostClient;
  const journal = new RuntimeJournal(path.join(path.dirname(r.f.transcriptPath), "delivery.sqlite"), { structuredHosts: true });
  journal.append({ scope: { type: "session", id: r.f.attempt.conversationId! }, kind: "session-status", payload: {
    conversationId: r.f.attempt.conversationId, sessionKey: r.f.key, hostKind: "claude-broker", host: "hosted", turn: "idle",
    activeTurnId: null, attentionIds: [], provenance: "structured", artifactPath: r.f.transcriptPath,
    writerClaim: "fixture:1", capabilities: { steer: false, structuredAttention: true },
  } });
  let deliveries = 0;
  let otherArrived = false;
  const client = {
    readSession: async () => journal.readSession({ conversationId: r.f.attempt.conversationId! }),
    operationStatus: async (id: string) => journal.operationResult(id),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
      let result = journal.executeOperation(command);
      if (result.receipt.status === "queued") {
        result = journal.transitionOperation(result.operationId, "delivering");
        if (result.receipt.status === "delivering") { deliveries++; result = journal.transitionOperation(result.operationId, "delivered"); }
      }
      return result;
    },
  } as unknown as RuntimeHostClient;
  // The production view, over the registry the queue writes its reservation to.
  r.ports.conversationDeliveryOutstanding = (conversationId, except) =>
    otherArrived || defaultPipelinePorts().conversationDeliveryOutstanding!(conversationId, except);
  let refusal: string | null = null;
  r.ports.resumeSeveredTurn = async input => {
    const result = await enqueueStructuredMessage({ path: input.transcriptPath, conversationId: input.conversationId,
      clientMessageId: input.clientMessageId, text: input.text, policy: input.policy,
      origin: delegatusMessageOrigin("pipeline", input.project, input.cwd), ...(input.cohortAt ? { cohortAt: input.cohortAt } : {}) }, {
      enabled: () => true, registry: () => r.f.registry, client: () => client, kick: () => {},
      idleContinuationAllowed: async () => {
        // In the control, a different send lands once this one is reserved.
        if (pending === "another delivery"
          && r.f.registry.deliveryAdmissionForKey(input.conversationId, input.clientMessageId).outcome === "admitted") otherArrived = true;
        return await input.continuationAllowed!();
      },
    });
    if (result?.ok) r.sends.push(input); else refusal = result?.error ?? null;
    return result?.ok === true;
  };
  try {
    await tickPipelines([], r.ports);
    const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
    const admission = r.f.registry.deliveryAdmissionForKey(attempt.conversationId!, attempt.restoreContinuation!.clientMessageId);
    if (pending === "its own reservation") {
      expect(refusal).toBeNull();
      expect(deliveries).toBe(1);
      expect(admission).toMatchObject({ outcome: "admitted", state: "delivered" });
      expect(attempt.restoreContinuation!.acceptedAt).toBeDefined();
      // Past the deadline the same attempt is still working, not parked.
      r.advance(WAIT + 1_000);
      await tickPipelines([], r.ports);
      const lane = loadPipelines()[0]!;
      expect(lane.state).toBe("running");
      expect(lane.runs[0]!.attempts).toHaveLength(1);
      expect(lane.runs[0]!.attempts[0]!.error ?? null).toBeNull();
    } else {
      expect(deliveries).toBe(0);
      expect(admission).toMatchObject({ outcome: "admitted", state: "failed" });
      expect(attempt.restoreContinuation!.acceptedAt).toBeUndefined();
    }
  } finally { journal.close(); await r.f.end(); }
});

test.each(["grace", "refused"] as const)("a quiet restart survivor schedules the next stop check after %s", async state => {
  const r = await restoredStage();
  try {
    r.advance(65 * 60_000);
    r.ports.conversationRestartSurvivor = () => true;
    const delays: number[] = [];
    r.ports.scheduleTick = ms => { if (ms !== undefined) delays.push(ms); };
    r.ports.stopOrphanedStageHost = async () => ({ state, until: Date.parse(r.ports.now()) + 17_000, detail: "still in flight" });
    for (let pass = 0; pass < 2; pass++) {
      delays.length = 0;
      await tickPipelines([], r.ports);
      expect(delays.filter(delay => delay === 17_000)).toEqual([17_000]);
      expect(loadPipelines()[0]!.state).toBe("running");
      expect(r.sends).toHaveLength(0);
    }
  } finally { await r.f.end(); }
});

test.each([[true, false, true], [false, false, true], [true, true, true], [false, true, true],
  [false, false, false], [false, true, false]])(
  "ordinary background work across restart (queued %s, finishes %s, end turn %s)", async (queued, finishes, ended) =>
    checkBackgroundWait(queued ? "queued" : "initial", finishes, ended));

for (const ended of [false, true]) {
  for (const finishes of [false, true]) {
    test(`late background command at queue admission (end turn ${ended}, finishes ${finishes})`, async () =>
      checkBackgroundWait("admission", finishes, ended));
  }
}

test("late background command at continuation preflight", async () => checkBackgroundWait("preflight", true, false));

async function checkBackgroundWait(timing: "initial" | "queued" | "preflight" | "admission", finishes: boolean, ended: boolean) {
  const queued = timing === "queued";
  const r = await restoredStage();
  try {
    if (queued) {
      await tickPipelines([], r.ports);
      r.setOutstanding(true);
    }
    r.ports.conversationHostProcess = async () => ({ state: "alive", pid: r.f.hostPid });
    const timestamp = new Date(Date.parse(r.cutAt) - 1000).toISOString();
    r.records.splice(2);
    const startCommand = () => {
      r.records.push({ type: "user", timestamp, toolUseResult: { backgroundTaskId: "background-command" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "background-command", content: "Command running in background" }] } });
      if (ended) r.records.push({ type: "assistant", timestamp, message: { role: "assistant", model: "claude-test", stop_reason: "end_turn",
        content: [{ type: "text", text: "Waiting for results." }] } });
      r.write();
    };
    let admissions = 0;
    if (timing === "preflight") {
      r.write();
      let reads = 0;
      r.ports.durableTurnEvidence = async (...args) => {
        if (++reads === 2) startCommand();
        return durableStageTurnEvidence(...args);
      };
      const deliver = r.ports.resumeSeveredTurn!;
      r.ports.resumeSeveredTurn = async input => { admissions++; return deliver(input); };
    } else if (timing === "admission") {
      r.write();
      const deliver = r.ports.resumeSeveredTurn!;
      r.ports.resumeSeveredTurn = async input => {
        r.ports.resumeSeveredTurn = deliver;
        startCommand();
        return deliver(input);
      };
    } else startCommand();
    await tickPipelines([], r.ports);
    const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
    const key = attempt.restoreContinuation!.clientMessageId;
    const until = new Date(Date.parse(r.cutAt) + 3600000).toISOString();
    expect(r.sends).toHaveLength(queued ? 1 : 0);
    if (timing === "preflight") expect(admissions).toBe(0);
    expect(attempt.backgroundWait?.until).toBe(until);
    r.advance(3 * WAIT);
    expect((await tickFromFreshController(r, r.cutAt, false, queued)).result).toMatchObject({
      state: "running", keys: [], recovery: { count: 1, clientMessageId: key }, backgroundWait: { until } });
    if (finishes) {
      r.records.push({ type: "user", timestamp: r.ports.now(), origin: "task-notification",
        message: { role: "user", content: "<task-notification><task-id>background-command</task-id><status>completed</status></task-notification>" } });
      r.write();
      await tickPipelines([], r.ports);
      expect(r.sends.map(send => send.clientMessageId)).toEqual([key]);
      r.setOutstanding(false);
      const result = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Check passed" },
        { kind: "agent", role: "builder", conversationId: r.f.attempt.conversationId! }, r.ports);
      expect(result).toHaveProperty("report.verdict.status", "pass");
      return;
    }
    r.advance(3600000 - 3 * WAIT);
    expect((await tickFromFreshController(r, r.cutAt, false, queued)).result.state).toBe("needs_decision");
    expect(r.sends).toHaveLength(queued ? 1 : 0);
  } finally { await r.f.end(); }
}
