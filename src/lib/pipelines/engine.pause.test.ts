import { AgentRegistry, create, defaultPipelinePorts, engineModule, expect, frozenWallClock, fs, harness, loadPipelines, patchPipeline,
  path, recoveryReport, savePipelines, setAgentRegistryForTests, spawn, stopFixtureProcess, test, tickPipelines } from "./engine.fixture";
import { beginLegacySpawnFixture, structuredHostFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity, processIdentityMayRun, type ProcessIdentity } from "@/lib/processIdentity";
import { ownFixtureTree, stopFixtureIdentity, stopFixtureTree } from "@/lib/testing/fixtureProcess";
import { assertPipelineTurnAllowed } from "@/lib/runtime/accountCreditGuard";
import { StructuredDeliveryQueue } from "@/lib/runtime/structuredDeliveryQueue";
import type { EngineHost } from "@/lib/runtime/engineHost";
import { once } from "node:events";

const root = process.env.LLV_STATE_DIR!;
const now = "2026-01-01T00:00:00.000Z";
const sessionId = `00000000-0000-4000-8000-${String(1).padStart(12, "0")}`;

async function running(engine: "codex" | "claude", next = false) {
  const h = harness();
  const prompt = "Build";
  await create(h.ports, [{ id: "build", kind: "run", engine, role: { roleId: engine === "claude" ? "architect" : "builder" },
    prompt, next: next ? "verify" : null },
    ...(next ? [{ id: "verify", kind: "run", role: { roleId: "builder" }, prompt, next: null }] : [])] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.paneId = null;
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine, accountId: "account-a",
    kind: "managed", home: root, transcriptRoot: root, env: { NODE_ENV: "test" } } });
  return { h, lane, attempt };
}

for (const engine of ["codex", "claude"] as const) {
  for (const exited of [false, true]) test.skipIf(process.platform !== "linux")(`an immediate pause (host exited: ${exited}) bypasses a blocked ${engine} queue and reaps a detached flock waiter before resume`, async () => {
    const { h, lane, attempt } = await running(engine);
    const directory = fs.mkdtempSync(path.join(root, "pause-"));
    const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const key = { engine, sessionId };
    const artifactPath = path.join(directory, sessionId + ".jsonl");
    fs.writeFileSync(artifactPath, "{}\n");
    // A peer owns the fixture lock until after pause. The detached waiter
    // and its parent ignore TERM, so the stop has to finish both trees.
    const advance = frozenWallClock(h);
    const peer = ownFixtureTree(spawn("flock", ["-F", "queue.lock", "sh", "-c", "echo locked; read release"],
      { cwd: directory, stdio: ["pipe", "pipe", "inherit"] }));
    const locked = once(peer.stdout, "data", { signal: AbortSignal.timeout(3000) });
    // The host will launch a second command if it receives the post-pause cue.
    const host = ownFixtureTree(spawn(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      process.stdin.once("data", () => {
        const tool = spawn("sh", ["-c", "trap '' TERM; echo ready; exec flock -F queue.lock touch admitted"], { detached: true });
        tool.stdout.once("data", () => console.log(tool.pid));
        process.stdin.once("data", () => spawn("flock", ["-F", "queue.lock", "touch", "late"]));
      });
    `], { cwd: directory, detached: true, stdio: ["pipe", "pipe", "inherit"] }));
    const identity = captureProcessIdentity(host.pid!);
    const peerIdentity = captureProcessIdentity(peer.pid!);
    let tool: ProcessIdentity | undefined;
    try {
      await locked;
      const waiting = once(host.stdout, "data", { signal: AbortSignal.timeout(3000) });
      host.stdin.write("queue");
      const [ready] = await waiting;
      tool = captureProcessIdentity(Number(String(ready).trim()));
      expect(processIdentityMayRun(tool)).toBeTrue();
      const waiter = tool;
      // A sandboxed flock can sleep during startup before it tries the lock.
      // Wait for this tool to appear behind the peer on the fixture inode.
      const inode = fs.statSync(path.join(directory, "queue.lock")).ino;
      const blocked = () => fs.readFileSync("/proc/locks", "utf8").split("\n").some(line => {
        const [, arrow, kind, , , pid, file] = line.split(/\s+/);
        return arrow === "->" && kind === "FLOCK" && pid === String(waiter.pid) && file?.endsWith(`:${inode}`);
      });
      for (let i = 0; i < 100 && !blocked(); i++) await Bun.sleep(10);
      expect(blocked()).toBeTrue();
      expect(fs.readFileSync(`/proc/${waiter.pid}/stat`, "utf8")).toContain("(flock) S");
      if (exited) {
        await stopFixtureIdentity(identity);
        expect(processIdentityMayRun(waiter)).toBeTrue();
      }
      const begun = beginLegacySpawnFixture(registry, { engine, cwd: directory, transport: "structured", accountId: "account-a" });
      if (begun.kind !== "created") throw new Error("stage launch unavailable");
      const { launchId, conversationId } = begun.receipt;
      if (!conversationId) throw new Error("stage has no conversation");
      const scope = { unit: "delegatus-agent-pause-fixture.scope", bootEpoch: identity.bootEpoch! };
      expect(registry.settleSpawn(launchId, {
        key, artifactPath, cwd: directory, accountId: "account-a", structuredHostOperationId: launchId, status: exited ? "dead" : "live", host: null,
        structuredHost: { ...structuredHostFixture(identity, engine === "claude" ? "claude-broker" : "codex-app-server"),
          activeTurnRef: exited ? null : "active", scope, ...(exited ? { process: null, exitProcess: identity } : {}) },
        claimEpoch: 1, claimOwner: exited ? null : "structured-host:fixture", pendingAction: null,
      }).kind).toBe("settled");
      registry.rememberMembership(conversationId, { kind: "pipeline", containerId: lane.id, role: "builder", slot: "build:1",
        stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
      Object.assign(attempt, { launchId, conversationId, sessionId, agentPath: artifactPath });
      savePipelines([lane]);
      setAgentRegistryForTests(registry);
      const sequence: string[] = [];
      const ports = defaultPipelinePorts({ termination: {
        onFirstEffect: () => {
          expect(() => assertPipelineTurnAllowed(conversationId, registry)).toThrow("suspended");
          sequence.push("terminate");
        },
        stopScope: async (target, options) => {
          options.authorize();
          expect(target).toEqual(scope);
          sequence.push("scope");
          if (exited) await stopFixtureIdentity(waiter);
        },
      } });
      h.ports.stageHostResident = ports.stageHostResident;
      h.ports.stopStageAgent = ports.stopStageAgent;
      // The registry proves the exit of the host this pause ends.
      h.ports.pausedStageHostExit = () => ({ detail: "stage host exit confirmed on resume; signal SIGKILL", custodyClear: true });
      h.ports.conversationAgentActive = async () => { sequence.push("runtime-read"); return !exited; };
      h.ports.invalidateProviderContinuation = async () => { sequence.push("withdraw"); };
      const target = { stageId: "build", attempt: 1, launchId, conversationId, agentPath: artifactPath, paneId: null };
      let authorized = true;
      const refused = await engineModule.stopPipelineStageAgent(target, {
        pause: true, termination: {
          persistCapturedTree: async () => { authorized = false; return true; },
          stopScope: async (_scope, options) => {
            authorized = false;
            options.authorize();
          },
        },
        eligible: () => authorized,
      });
      expect(refused.outcome).toBe("failed");
      expect(authorized).toBeFalse();
      expect(processIdentityMayRun(identity)).toBe(!exited);
      expect(processIdentityMayRun(tool)).toBeTrue();
      const paused = await patchPipeline(lane.id, { action: "pause", stopNow: true }, h.ports);
      expect(paused.pipeline?.stateDetail).toContain("host stopped");
      expect(paused.pipeline?.runs[0]!.attempts[0]!.suspension).toMatchObject({ hostResident: true, stoppedAt: expect.any(String) });
      expect(sequence).toEqual(exited ? ["scope", "withdraw"] : ["terminate", "scope", "withdraw"]);
      expect(processIdentityMayRun(identity)).toBeFalse();
      expect(processIdentityMayRun(tool)).toBeFalse();
      expect(processIdentityMayRun(peerIdentity)).toBeTrue();
      expect(registry.hostEntry(key)?.status).toBe("dead");
      host.stdin.on("error", () => {});
      if (host.stdin.writable) host.stdin.end("run");
      expect(() => assertPipelineTurnAllowed(conversationId, registry)).toThrow("suspended");
      const released = once(peer, "exit", { signal: AbortSignal.timeout(3000) });
      peer.stdin.end("release\n");
      expect(await released).toEqual([0, null]);
      // Exercise controller wakes across a full minute with the queue open.
      for (let i = 0; i < 6; i++) {
        advance(10_000);
        await tickPipelines([], h.ports);
        const current = loadPipelines()[0]!;
        expect(current.state).toBe("paused");
        expect(current.runs[0]!.attempts).toHaveLength(1);
        expect(fs.existsSync(path.join(directory, "admitted"))).toBeFalse();
        expect(fs.existsSync(path.join(directory, "late"))).toBeFalse();
      }
      expect((await patchPipeline(lane.id, { action: "resume" }, h.ports)).pipeline?.state).toBe("paused");
      await tickPipelines([], h.ports);
      expect(loadPipelines()[0]!.runs[0]!.attempts[1]?.restartContext?.previousAttempt).toBe(1);
    } finally {
      setAgentRegistryForTests(null);
      const cleanup = await Promise.allSettled([stopFixtureTree(host), stopFixtureProcess(peer), tool && stopFixtureIdentity(tool)]);
      registry.close();
      for (const result of cleanup) if (result.status === "rejected") throw result.reason;
    }
  }, 15_000);
}

test("a paused idle attempt cannot accept a new turn until resume", async () => {
  const { h, lane, attempt } = await running("codex");
  savePipelines([lane]);
  h.ports.conversationAgentActive = async () => false;
  const paused = await patchPipeline(lane.id, { action: "pause" }, h.ports);
  expect(paused.pipeline?.runs[0]!.attempts[0]!.suspension).toBeUndefined();
  expect(() => assertPipelineTurnAllowed(attempt.conversationId!)).toThrow("suspended");
  await patchPipeline(lane.id, { action: "resume" }, h.ports);
  expect(() => assertPipelineTurnAllowed(attempt.conversationId!)).not.toThrow();
});

test("a paused stop retries its original key and clears stale pending detail even when account reads fail", async () => {
  const { h, lane, attempt } = await running("codex");
  savePipelines([lane]);
  const keys: string[] = [];
  h.ports.stopStageAgent = async (_target, options) => {
    keys.push(options!.operationId!);
    return keys.length === 1 ? { outcome: "unconfirmed", operationId: keys[0]!, detail: "still busy" } : { outcome: "stopped" };
  };
  const paused = await patchPipeline(lane.id, { action: "pause", stopNow: true }, h.ports);
  expect(paused.pipeline?.stateDetail).toContain("still busy");
  expect(paused.pipeline?.runs[0]!.attempts[0]!.suspension?.stoppedAt).toBeUndefined();
  expect(() => assertPipelineTurnAllowed(attempt.conversationId!)).toThrow("suspended");
  await tickPipelines([], { ...h.ports, allowedAccountIds: () => { throw new Error("account evidence unavailable"); } });
  expect(keys).toEqual([keys[0]!, keys[0]!]);
  expect(loadPipelines()[0]!.stateDetail).toContain("host stopped");
});

test("urgent seat sends cross MCP and HTTP, overtake an ordinary waiting note and respect engine capabilities", async () => {
  const { NextRequest } = await import("next/server");
  const { viewerMcpBindings, productionDomainDependencies } = await import("@/lib/mcp/bindings");
  const { conversationHostPOST } = await import("@/app/api/conversation-host/handlers");
  const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");
  const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
  const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const registry = new AgentRegistry(path.join(root, "messages.json"), undefined, undefined, { sqliteMode: "off" });
  const project = "repo-pause";
  const seat = { project, clientRequestId: "pause-seat", conversationId: "conversation_seat", now };
  beginOrchestratorSeatIntent({ ...seat, mode: "existing", mandate: "Coordinate the project" });
  completeOrchestratorSeatIntent({ ...seat, path: null });
  const transcript = path.join(root, sessionId + ".jsonl");
  fs.writeFileSync(transcript, "{}\n");
  registry.reconcileConversations([{ engine: "claude", path: transcript, accountId: "account-a", launchProfile: emptyLaunchProfile({ project }),
    turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: now }]);
  const conversationId = registry.conversationForPath(transcript)!.id;
  let caller = seat.conversationId;
  setAgentRegistryForTests(registry);
  setCallerConversationResolverForTests(() => caller);
  const messages: import("@/lib/runtime/structuredMessageDelivery").StructuredMessageRequest[] = [];
  setConversationHostDependenciesForTests({ enqueueStructuredMessage: async request => {
    request.admissionGuard?.();
    messages.push(request);
    return { ok: true, structured: true, target: conversationId, outcome: "held", operationId: request.clientMessageId!, waitReason: "awaiting-turn" };
  } });
  const post = (body: object) => conversationHostPOST(new NextRequest("http://localhost/api/conversation-host", {
    method: "POST", headers: { host: "localhost", [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) }, body: JSON.stringify(body),
  }));
  try {
    const bindings = viewerMcpBindings(undefined, { post: async (_url, body) => (await post(body)).json() },
      { ...productionDomainDependencies, registrySnapshot: () => registry.readOnlySnapshot(),
        callerAttribution: () => ({ kind: "manager", conversationId: caller, role: "orchestrator" }) });
    const response = await bindings.send_message({ conversationId, text: "Stop the task", urgent: true, clientRequestId: "stop-work" });
    expect(response).toMatchObject({ deliveryConfirmed: false, notice: expect.stringContaining("wait") });
    expect(messages[0]?.origin).toMatchObject({ kind: "agent", conversationId: caller, urgent: true });
    const message = messages[0]!;
    const held = registry.holdDelivery(conversationId, message.text, message.clientMessageId, "text", [], null, message,
      { admissionGuard: message.admissionGuard });
    const saved = registry.heldDeliveryById(held.id)!;
    const payload = { ...saved.command, conversationId, text: saved.text };
    expect(payload).toMatchObject({ policy: "steer-or-queue", origin: { kind: "agent", urgent: true, role: "orchestrator" } });
    expect(() => registry.holdDelivery(conversationId, message.text, message.clientMessageId, "text", [], null,
      { ...message, origin: { ...message.origin!, urgent: undefined } })).toThrow();
    caller = "conversation_other";
    expect(() => messages[0]!.admissionGuard?.()).toThrow("urgent_seat_required");
    expect((await post({ ...payload, urgent: true })).status).toBe(403);
    expect(messages).toHaveLength(1);
    expect((await post({ ...payload, clientMessageId: "ordinary" })).status).toBe(200);
    expect(messages[1]?.origin?.urgent).toBeUndefined();
    caller = seat.conversationId;
    for (const mode of ["claude", "codex", "unsupported"] as const) {
      const writes: string[] = [];
      const host: EngineHost = {
        supportsSteer: mode === "codex", acceptsInputDuringTurn: mode === "claude", sendWaitsForRunningTurn: true,
        attach: () => ({ async *[Symbol.asyncIterator]() {} }),
        health: async () => ({ sessionKey: sessionId, status: "active", activeTurnRef: "busy", pendingAttention: [],
          activeFlags: [], endpoint: "fixture", pid: 1, processStartIdentity: "start", eventCursor: 1, protocolVersion: "1", account: null }),
        send: async entry => { writes.push(`send:${entry.id}:${entry.expectedTurnId}`); return { outcome: "queued-next-turn", turnId: entry.id }; },
        steer: async entry => { writes.push(`steer:${entry.id}`); return { turnId: "busy", observe: async () => "landed" }; },
        interrupt: async () => { writes.push("interrupt"); }, answer: async () => {}, release: async () => {},
      };
      const states = new Map<string, string>();
      const queue = new StructuredDeliveryQueue({
        effects: async () => ["ordinary", "urgent"].map((id, eventSeq) => ({ id, kind: "runtime.send", eventSeq: eventSeq + 1,
          payload: { ...payload, operationId: id, ...(id === "ordinary" ? { policy: "queue", origin: { kind: "agent" } } : {}) } })),
        hostClaim: async () => "fixture", status: async id => ({ status: states.get(id) ?? "queued", revision: 1 }),
        transition: async (id, status) => { states.set(id, status); },
      }, () => host);
      await queue.drain();
      expect(writes).toEqual(mode === "claude" ? ["send:urgent:busy"] : mode === "codex" ? ["steer:urgent"] : []);
    }
  } finally {
    setCallerConversationResolverForTests(null);
    setConversationHostDependenciesForTests(null);
    setAgentRegistryForTests(null);
    registry.close();
  }
}, 15_000);

for (const engine of ["codex", "claude"] as const) test(`pause lets a running ${engine} turn report and holds the next stage`, async () => {
  const { h, lane, attempt } = await running(engine, true);
  savePipelines([lane]);
  h.ports.stageHostResident = async () => true;
  h.ports.conversationAgentActive = async () => true;
  const paused = await patchPipeline(lane.id, { action: "pause" }, h.ports);
  expect(paused.pipeline?.state).toBe("paused");
  expect(paused.pipeline?.runs[0]!.attempts[0]!.suspension).toBeUndefined();
  expect(h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
  const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Ready for review" },
    { kind: "agent", role: attempt.effectiveRole.roleId, conversationId: attempt.conversationId! }, h.ports);
  expect(report.error).toBeUndefined();
  h.ports.conversationAgentActive = async () => false;
  h.ports.stageHostResident = async () => false;
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("paused");
  expect(h.spawnInputs).toHaveLength(1);
  await patchPipeline(lane.id, { action: "resume" }, h.ports);
  for (let n = 0; n < 4; n++) await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
  expect(h.spawnInputs).toHaveLength(2);
});

test("resume settles a report checkpointed during withdrawal without starting a replacement", async () => {
  const { h, lane, attempt } = await running("codex");
  savePipelines([lane]);
  h.ports.stageHostResident = async () => false;
  h.ports.conversationAgentActive = async () => true;
  await patchPipeline(lane.id, { action: "pause", stopNow: true }, h.ports);
  const saved = loadPipelines()[0]!;
  saved.runs[0]!.attempts[0]!.report = { ...recoveryReport(h.ports.now()),
    actor: { kind: "agent", role: "builder", conversationId: attempt.conversationId! } };
  savePipelines([saved]);
  h.ports.conversationAgentActive = async () => false;
  expect((await patchPipeline(lane.id, { action: "resume" }, h.ports)).pipeline?.state).toBe("paused");
  await tickPipelines([], h.ports);
  const current = loadPipelines()[0]!;
  expect(current.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
  expect(current.runs[0]!.attempts).toHaveLength(1);
  expect(current.pausedState).toBeNull();
  expect(h.spawnInputs).toHaveLength(1);
});

test.each(["late", "missing", "pending"] as const)("resume reconciles a %s withdrawal without showing a running agent", async mode => {
  const { h, lane } = await running("codex");
  savePipelines([lane]);
  h.ports.stageHostResident = async () => false;
  h.ports.conversationAgentActive = async () => true;
  const keys = new Set<string>();
  let confirmed = false;
  h.ports.invalidateProviderContinuation = async (_id, owner) => {
    keys.add(owner!.key);
    if (!confirmed) throw new Error("provider withdrawal awaits a confirmed receipt");
  };
  h.ports.conversationDeliveryOutstanding = () => mode === "pending";
  const paused = await patchPipeline(lane.id, { action: "pause", stopNow: true }, h.ports);
  expect(paused.pipeline?.runs[0]!.attempts[0]!.suspension?.stoppedAt).toBeDefined();
  h.advanceWallClock(20_000);
  h.ports.conversationAgentActive = async () => false;
  await patchPipeline(lane.id, { action: "resume" }, h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).not.toBe("running");
  expect(h.spawnInputs).toHaveLength(1);
  h.advanceWallClock(61_000);
  confirmed = mode !== "missing";
  await tickPipelines([], { ...h.ports });
  const current = loadPipelines()[0]!;
  expect(keys.size).toBe(1);
  if (mode === "late") {
    expect(current.runs[0]!.attempts).toHaveLength(2);
  } else {
    expect(current.state).toBe("needs_decision");
    expect(current.runs[0]!.attempts).toHaveLength(1);
    expect(current.stateDetail).toContain("retry-stage");
  }
});

test.each(["dead", "unhosted", "changed", "active", "attention"] as const)("a lost suspension append reuses its exact revision only after exit (%s)", async mode => {
  const { attempt } = await running("codex");
  const conversationId = attempt.conversationId!;
  const owner = { key: "stage-continuation-withdrawal:fixture-" + mode, artifactPath: attempt.agentPath };
  const writes: unknown[] = [];
  let cursor = 0;
  const session = { conversationId, sessionKey: { engine: "codex", sessionId: "session-" + mode }, artifactPath: owner.artifactPath,
    revision: 3, host: mode === "unhosted" ? "unhosted" : "dead", writerClaim: null as string | null,
    attentionIds: [] as string[], activeTurnId: null as string | null };
  const client = {
    readSession: async () => session,
    producerCursor: async () => cursor,
    appendSessionFenced: async (event: unknown) => {
      writes.push(event);
      if (writes.length === 1) throw new Error("lost append");
      cursor = 1;
    },
  } as unknown as import("@/lib/runtime/client").RuntimeHostClient;
  const withdraw = () => engineModule.invalidateProviderContinuation(conversationId, client, owner);
  await expect(withdraw()).rejects.toThrow("lost append");
  if (mode === "changed") session.writerClaim = "new-writer";
  if (mode === "active") session.activeTurnId = "active";
  if (mode === "attention") session.attentionIds.push("open");
  if (mode === "dead" || mode === "unhosted") {
    await withdraw();
    await withdraw();
    expect(writes).toEqual([writes[0], writes[0]]);
  } else {
    await expect(withdraw()).rejects.toThrow("confirmed receipt");
    expect(writes).toHaveLength(1);
  }
});

test("an immediate pause from a stale menu retains the new owner", async () => {
  const { h, lane } = await running("codex");
  const stopped = await patchPipeline(lane.id, { action: "pause", stopNow: true, expectedStageId: "build", expectedAttempt: 2 }, h.ports);
  expect(stopped.code).toBe("STAGE_CHANGED");
  expect(loadPipelines()[0]!.state).toBe("running");
  expect(h.calls.filter(call => call.startsWith("stop-host:"))).toEqual([]);
});

test.each(["provider wait", "operator stop"] as const)("resume turns a stopped %s into a decision its guarded retry accepts", async mode => {
  const { h, lane, attempt } = await running("codex");
  if (mode === "provider wait") attempt.providerWait = { condition: { kind: "usage_limit", label: "usage limit", resetLabel: null, scope: "usage" },
    text: "limit reached", accountId: "account-a", turnTs: Date.parse(h.ports.now()), tries: 0, startedAt: h.ports.now(),
    resumeAt: new Date(Date.parse(h.ports.now()) + 3_600_000).toISOString(), resetsAt: null };
  savePipelines([lane]);
  h.ports.stageHostResident = async () => false;
  let active = true;
  h.ports.conversationAgentActive = async () => active;
  let withdrawn = 0;
  h.ports.invalidateProviderContinuation = async () => { withdrawn++; };
  await patchPipeline(lane.id, { action: "pause", stopNow: true }, h.ports);
  active = false;
  h.advanceWallClock(5_000);
  await patchPipeline(lane.id, { action: "resume" }, h.ports);
  let operatorStopped = mode === "operator stop";
  h.ports.conversationOperatorStopped = async () => operatorStopped;
  await tickPipelines([], h.ports);
  for (let restart = 0; restart < 2; restart++) {
    const parked = loadPipelines()[0]!;
    expect(parked).toMatchObject({ state: "needs_decision", pausedState: null, cursor: { state: "pending" } });
    expect(parked.runs[0]!.attempts).toHaveLength(1);
    expect(parked.runs[0]!.attempts[0]).toMatchObject({ launchId: attempt.launchId, suspension: { stoppedAt: expect.any(String) } });
    h.advanceWallClock(31_000);
    await tickPipelines([], { ...h.ports });
  }
  operatorStopped = false;
  expect(h.spawnInputs).toHaveLength(1);
  const retry = await patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }, h.ports);
  expect(retry.error).toBeUndefined();
  for (let n = 0; n < 3; n++) await tickPipelines([], h.ports);
  expect(withdrawn).toBeGreaterThan(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  expect(h.spawnInputs).toHaveLength(2);
});
