import { afterAll, expect, test, harness, create, tickPipelines, loadPipelines, savePipelines, failedReceipt, frozenWallClock, forbiddenSleep, fs, path, defaultPipelinePorts, AgentRegistry, setAgentRegistryForTests, crypto, stageHostChild } from "./engine.fixture";
import { SEND_LOST_REASON, SEND_UNVERIFIED_REASON } from "@/lib/runtime/sendSettlement";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { RuntimeJournal } from "@/runtime-host/journal";
import { startUnreapedChild } from "@/lib/testing/unreapedChild";
import { processIdentityMayRun, processIdentityStatus } from "@/lib/processIdentity";

test("a fenced first message relaunches automatically and succeeds", async () => {
  const h = harness();
  await create(h.ports);
  const advance = frozenWallClock(h);
  const spawn = h.ports.spawnAgent;
  let calls = 0;
  const keys: string[] = [];
  h.ports.spawnAgent = async (input, onReserved, prepare) => {
    calls++;
    keys.push(input.clientAttemptId);
    if (calls === 1) {
      await onReserved({ launchId: "launch-fenced", conversationId: "conversation_fenced" });
      throw new Error(SEND_LOST_REASON);
    }
    return spawn(input, onReserved, prepare);
  };
  h.ports.spawnReceipt = id => id === "launch-fenced"
    ? { ...failedReceipt(id, "conversation_fenced", SEND_LOST_REASON), staged: true, currentGeneration: true }
    : null;
  Object.assign(h.ports, { fencedFirstMessageRetrySafe: async () => true, sleep: forbiddenSleep });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "running", cursor: { state: "pending" } });
  expect(calls).toBe(1);
  advance(999);
  await tickPipelines([], h.ports);
  expect(calls).toBe(1);
  advance(1);
  await tickPipelines([], h.ports);
  expect(calls).toBe(2);
  expect(new Set(keys).size).toBe(2);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "running",
    retiredLaunches: [{ launchId: "launch-fenced", error: SEND_LOST_REASON }] });
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "pass")], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.state).toBe("passed");
});

test("production adapters resume their persisted retry claim after a controller restart", async () => {
  const inheritedRoot = process.env.LLV_FENCED_PROD_RESTART_ROOT;
  if (inheritedRoot) {
    const root = inheritedRoot;
    const lane = JSON.parse(fs.readFileSync(path.join(root, "lane.json"), "utf8"));
    savePipelines([lane]);
    const h = harness();
    const registry = new AgentRegistry(path.join(root, "agent-registry.json"));
    const journal = new RuntimeJournal(path.join(root, "runtime-journal.sqlite"), {
      structuredHosts: true, now: () => Date.parse("2026-10-20T12:00:00Z"),
    });
    try {
      setAgentRegistryForTests(registry);
      const production = defaultPipelinePorts({ spawnRecoveryClient: () => ({
        operationStatus: async (id: string) => journal.currentRetryResult(id),
      } as never) });
      h.ports.spawnReceipt = production.spawnReceipt;
      h.ports.claimSpawnRetry = production.claimSpawnRetry;
      h.ports.fencedFirstMessageRetrySafe = production.fencedFirstMessageRetrySafe;
      h.ports.stopStageAgent = async () => ({ outcome: "not-running" });
      h.ports.scheduleTick = () => {};
      h.ports.now = () => "2026-10-20T12:00:00.000Z";

      await tickPipelines([], h.ports);
      expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "pending", fencedMessageRetries: 1 });
      h.ports.now = () => "2026-10-20T12:00:01.000Z";
      await tickPipelines([], h.ports);
      const recovered = loadPipelines()[0]!;
      expect(h.spawnInputs).toHaveLength(1);
      expect(recovered.runs[0]!.attempts[0]).toMatchObject({ state: "running", launchId: "launch-1",
        retiredLaunches: [{ error: SEND_LOST_REASON }] });
      fs.writeFileSync(path.join(root, "result.json"), JSON.stringify({ state: recovered.state,
        attempt: recovered.runs[0]!.attempts[0], spawnCount: h.spawnInputs.length,
        retryClaim: registry.spawnReceipt(recovered.runs[0]!.attempts[0]!.retiredLaunches![0]!.launchId!)?.retryClaim }));
      console.log("production retry claim recovered after controller process restart");
    } finally {
      journal.close();
      registry.close();
      setAgentRegistryForTests(null);
    }
    return;
  }

  const h = harness();
  const stages = [{ id: "build", kind: "run", role: { roleId: "builder" }, engine: "codex", access: "read-write", prompt: "Build", next: null }] as const;
  const pipeline = await create(h.ports, stages as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);

  const root = fs.mkdtempSync(path.join(process.env.LLV_STATE_DIR!, "fenced-production-"));
  const registryPath = path.join(root, "agent-registry.json");
  const journalPath = path.join(root, "runtime-journal.sqlite");
  const registry = new AgentRegistry(registryPath);
  const journal = new RuntimeJournal(journalPath, { structuredHosts: true, now: () => Date.parse("2026-10-20T12:00:00Z") });
  let storesOpen = true;
  try {
    const begun = registry.beginSpawnRequest({ engine: "codex", cwd: root, transport: "structured", role: "builder",
      launchProfile: { title: "Fenced production fixture" },
      clientAttemptId: "fenced-production-launch", conversationId: `conversation_${crypto.randomUUID()}` });
    if (begun.kind !== "created") throw new Error("failed to reserve the production-adapter fixture launch");
    const artifactPath = path.join(root, "stage.jsonl");
    fs.writeFileSync(artifactPath, "");
    const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
    expect(registry.stageStructuredSpawn(begun.receipt.launchId, { key, artifactPath, cwd: root,
      accountId: "account-a", launchProfile: begun.receipt.launchProfile, status: "dead", host: null,
      structuredHost: null, claimEpoch: 1, claimOwner: null, pendingAction: null }).kind).toBe("settled");
    expect(registry.failStructuredSpawn(begun.receipt.launchId, SEND_LOST_REASON).claimed).toBe(true);

    const operationId = `spawn_message_${begun.receipt.launchId}`;
    journal.append({ scope: { type: "session", id: begun.receipt.conversationId }, kind: "session-status", payload: {
      conversationId: begun.receipt.conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted",
      turn: "idle", provenance: "structured", capabilities: { steer: true, structuredAttention: true },
    } });
    journal.executeOperation({ kind: "send", operationId, idempotencyKey: `spawn_${begun.receipt.launchId}`,
      conversationId: begun.receipt.conversationId, text: "Build", policy: "queue" });
    journal.transitionOperation(operationId, "failed", { reason: SEND_LOST_REASON }, { fromStatuses: ["queued"] });
    const lane = loadPipelines().find(item => item.id === pipeline.id)!;
    const attempt = lane.runs[0]!.attempts[0]!;
    const stageId = lane.cursor!.stageId!;
    attempt.state = "spawning";
    attempt.error = null;
    attempt.launchId = begun.receipt.launchId;
    attempt.conversationId = begun.receipt.conversationId;
    attempt.sessionId = null;
    attempt.agentPath = null;
    attempt.paneId = null;
    lane.state = "running";
    lane.stateDetail = null;
    lane.cursor!.state = "spawning";
    savePipelines([lane]);

    const claimId = `${pipeline.id}:${stageId}:${begun.receipt.launchId}`;
    expect(registry.claimFailedSpawnForRetry(begun.receipt.launchId, claimId).kind).toBe("claimed");
    fs.writeFileSync(path.join(root, "lane.json"), JSON.stringify(lane));
    registry.close();
    journal.close();
    storesOpen = false;
    const childRoot = path.join(root, "child");
    for (const name of ["home", "config", "tmp", "state"]) fs.mkdirSync(path.join(childRoot, name), { recursive: true });
    const child = Bun.spawn([process.execPath, "test", import.meta.filename, "--test-name-pattern",
      "production adapters resume their persisted retry claim after a controller restart"], {
      env: { ...process.env, HOME: path.join(childRoot, "home"), XDG_CONFIG_HOME: path.join(childRoot, "config"),
        TMPDIR: path.join(childRoot, "tmp"), LLV_STATE_DIR: path.join(childRoot, "state"),
        LLV_FENCED_PROD_RESTART_ROOT: root },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(60_000),
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(stdout).toContain("production retry claim recovered after controller process restart");
    const result = JSON.parse(fs.readFileSync(path.join(root, "result.json"), "utf8"));
    expect(result).toMatchObject({ state: "running", spawnCount: 1,
      attempt: { state: "running", fencedMessageRetries: 1, retiredLaunches: [{ launchId: begun.receipt.launchId }] },
      retryClaim: { claimId } });
  } finally {
    if (storesOpen) { journal.close(); registry.close(); }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("fenced first-message retries exhaust their persisted bound", async () => {
  const inherited = process.env.LLV_FENCED_CAP_INPUT;
  if (inherited) {
    const lane = JSON.parse(fs.readFileSync(inherited, "utf8"));
    const a = lane.runs[0].attempts[0];
    lane.state = "running"; lane.cursor.state = "spawning";
    a.state = "spawning"; a.error = null;
    savePipelines([lane]);
    const h = harness();
    h.ports.now = () => "2026-10-20T12:02:00Z";
    h.ports.spawnReceipt = id => ({ ...failedReceipt(id, a.conversationId, SEND_LOST_REASON), staged: true });
    Object.assign(h.ports, { fencedFirstMessageRetrySafe: async () => true });
    await tickPipelines([], h.ports);
    expect(h.spawnInputs).toHaveLength(0);
    expect(loadPipelines()[0]!.stateDetail).toBe(`stage first-message recovery exhausted after 3 automatic retries: ${SEND_LOST_REASON}`);
    console.log("fenced retry bound survived restart");
    return;
  }
  const h = harness();
  await create(h.ports, [{ id: "plan", kind: "run", role: { roleId: "architect" }, engine: "codex",
    model: "gpt-6.1-sol", access: "read-only", prompt: "Plan", next: null }] as never);
  const advance = frozenWallClock(h);
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "fenced-cap-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"));
  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  setAgentRegistryForTests(registry);
  try {
    const real = defaultPipelinePorts({ spawnRecoveryClient: () => ({
      operationStatus: async (id: string) => journal.currentRetryResult(id),
    } as never) });
    h.ports.spawnReceipt = id => defaultPipelinePorts().spawnReceipt(id);
    h.ports.claimSpawnRetry = real.claimSpawnRetry;
    h.ports.stopStageAgent = real.stopStageAgent;
    h.ports.fencedFirstMessageRetrySafe = real.fencedFirstMessageRetrySafe;
    let calls = 0;
    const keys: string[] = [];
    h.ports.spawnAgent = async (input, onReserved) => {
      calls++;
      keys.push(input.clientAttemptId);
      const { receipt } = registry.beginSpawnRequest({ engine: input.role.engine, cwd: input.cwd, transport: "structured",
        clientAttemptId: input.clientAttemptId, memberships: [input.membership], launchProfile: { title: input.title } });
      await onReserved({ launchId: receipt.launchId, conversationId: receipt.conversationId });
      const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
      expect(registry.stageStructuredSpawn(receipt.launchId, { key, artifactPath: path.join(root, `rollout-2026-10-20T12-00-00-${key.sessionId}.jsonl`),
        cwd: input.cwd, accountId: null, launchProfile: emptyLaunchProfile(), status: "idle", host: null,
        claimEpoch: 0, claimOwner: null, pendingAction: null }).kind).toBe("settled");
      expect((await registry.failStructuredSpawnOffLoop(receipt.launchId, SEND_LOST_REASON)).claimed).toBe(true);
      journal.append({ scope: { type: "session", id: receipt.conversationId }, kind: "session-status", payload: {
        conversationId: receipt.conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted",
        turn: "idle", provenance: "structured", capabilities: { steer: true, structuredAttention: true },
      } });
      const operationId = `spawn_message_${receipt.launchId}`;
      journal.executeOperation({ kind: "send", operationId, idempotencyKey: `spawn_${receipt.launchId}`,
        conversationId: receipt.conversationId, text: input.prompt, policy: "queue" });
      journal.transitionOperation(operationId, "failed", { reason: SEND_LOST_REASON });
      throw new Error(SEND_LOST_REASON);
    };
    h.ports.sleep = forbiddenSleep;
    for (const delay of [1_000, 5_000, 15_000]) {
      await tickPipelines([], h.ports);
      const a = loadPipelines()[0]!.runs[0]!.attempts[0]!;
      expect(loadPipelines()[0]!.state).toBe("running");
      expect(Date.parse(a.controllerWait!.retryAfter) - Date.parse(h.ports.now())).toBe(delay);
      advance(delay);
    }
    await tickPipelines([], h.ports);
    const parked = loadPipelines()[0]!;
    expect(calls).toBe(4);
    expect(new Set(keys).size).toBe(4);
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toBe(`stage first-message recovery exhausted after 3 automatic retries: ${SEND_LOST_REASON}`);
    expect(parked.runs[0]!.attempts[0]!.retiredLaunches).toHaveLength(3);
    for (let i = 0; i < 3; i++) { advance(60_000); await tickPipelines([], h.ports); }
    expect(calls).toBe(4);
    const input = path.join(root, "lane.json");
    fs.writeFileSync(input, JSON.stringify(loadPipelines()[0]));
    const child = Bun.spawn([process.execPath, "test", import.meta.filename, "--test-name-pattern",
      "fenced first-message retries exhaust their persisted bound"], {
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: root,
        LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_FENCED_CAP_INPUT: input },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(60_000),
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(stdout).toContain("fenced retry bound survived restart");
  } finally {
    journal.close(); registry.close(); setAgentRegistryForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test.each(["spawning", "running", "needs_decision"] as const)("a fenced first-message receipt recovers from %s", async state => {
  const h = harness();
  await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const advance = frozenWallClock(h);
  const lane = loadPipelines()[0]!;
  const a = lane.runs[0]!.attempts[0]!;
  const original = a.launchId!;
  const conversation = a.conversationId!;
  a.paneId = null; a.agentPath = null; a.state = state;
  lane.state = state === "needs_decision" ? state : "running";
  lane.cursor!.state = state === "needs_decision" ? "spawning" : state;
  a.error = lane.stateDetail = state === "needs_decision" ? SEND_LOST_REASON : null;
  savePipelines([lane]);
  h.ports.spawnReceipt = id => id === original ? { ...failedReceipt(id, conversation, SEND_LOST_REASON), staged: true } : null;
  Object.assign(h.ports, { fencedFirstMessageRetrySafe: async () => true });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.cursor!.state).toBe("pending");
  advance(1_000);
  await tickPipelines([], h.ports);
  expect(h.spawnInputs).toHaveLength(2);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.launchId).not.toBe(original);
});

test.each([SEND_UNVERIFIED_REASON, SEND_LOST_REASON])("missing journal proof never resends: %s", async reason => {
  const h = harness();
  await create(h.ports);
  const advance = frozenWallClock(h);
  let calls = 0;
  h.ports.spawnAgent = async (_input, onReserved) => {
    calls++;
    await onReserved({ launchId: "launch-unknown", conversationId: "conversation_unknown" });
    throw new Error(reason);
  };
  h.ports.spawnReceipt = id => failedReceipt(id, "conversation_unknown", reason);
  Object.assign(h.ports, { fencedFirstMessageRetrySafe: async () => false, sleep: forbiddenSleep });
  await tickPipelines([], h.ports);
  advance(60_000);
  await tickPipelines([], h.ports);
  expect(calls).toBe(1);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
});

test("a safe-looking error without a reserved launch never authorizes a retry", async () => {
  const h = harness();
  await create(h.ports);
  let calls = 0;
  h.ports.spawnAgent = async () => { calls++; throw new Error(SEND_LOST_REASON); };
  await tickPipelines([], h.ports);
  expect(calls).toBe(1);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.controllerWait).toBeUndefined();
});

test.each(["journal-read", "retry-claim", "host-stop"] as const)("new ownership or delivery evidence at %s withdraws a fenced retry", async seam => {
  const h = harness();
  await create(h.ports);
  let calls = 0;
  const receipt = { ...failedReceipt("launch-fenced", "conversation_fenced", SEND_LOST_REASON), staged: true, currentGeneration: true };
  h.ports.spawnAgent = async (_input, onReserved) => {
    calls++;
    await onReserved(receipt);
    throw new Error(SEND_LOST_REASON);
  };
  h.ports.spawnReceipt = () => ({ ...receipt });
  Object.assign(h.ports, { fencedFirstMessageRetrySafe: async () => {
    if (seam === "journal-read") receipt.conversationId = "conversation_other";
    return true;
  } });
  h.ports.claimSpawnRetry = async () => {
    if (seam === "retry-claim") receipt.currentGeneration = false;
    return "claimed" as const;
  };
  h.ports.stopStageAgent = async () => {
    if (seam === "host-stop") receipt.error = SEND_UNVERIFIED_REASON;
    return { outcome: "not-running" };
  };
  await tickPipelines([], h.ports);
  const a = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(calls).toBe(1);
  expect(a.launchId).toBe("launch-fenced");
  expect(a.retiredLaunches).toBeUndefined();
});

test("fenced retry delivers once across controller processes before and after dispatch", async () => {
  const inherited = process.env.LLV_FENCED_RESTART_ROOT;
  if (inherited) {
    const laneFile = path.join(inherited, "lane.json");
    const transportFile = path.join(inherited, "transport.json");
    const lane = JSON.parse(fs.readFileSync(laneFile, "utf8"));
    savePipelines([lane]);
    const h = harness();
    h.ports.now = () => "2026-10-20T12:01:00Z";
    const delivered = { launchId: "launch-success", conversationId: "conversation_success", state: "completed" as const,
      "transcript": "/codex/stage-1.jsonl", sessionId: "session-success", paneId: null, staged: true, currentGeneration: true };
    h.ports.spawnReceipt = id => id === delivered.launchId ? delivered : null;
    h.ports.spawnAgent = async (input, onReserved) => {
      const transport = JSON.parse(fs.readFileSync(transportFile, "utf8"));
      expect(transport.keys).not.toContain(input.clientAttemptId);
      transport.keys.push(input.clientAttemptId);
      transport.deliveries++;
      fs.writeFileSync(transportFile, JSON.stringify(transport));
      await onReserved(delivered);
      // The receipt and dispatch checkpoint committed; the controller exits
      // before receiving the spawn answer. The successor must adopt that key.
      fs.writeFileSync(laneFile, JSON.stringify(loadPipelines()[0]));
      process.exit(0);
    };
    await tickPipelines([], h.ports);
    const recovered = loadPipelines()[0]!;
    expect(recovered.runs[0]!.attempts[0]).toMatchObject({ state: "running", launchId: delivered.launchId });
    expect(JSON.parse(fs.readFileSync(transportFile, "utf8"))).toMatchObject({ deliveries: 1 });
    console.log("original dispatch adopted once");
    return;
  }
  const h = harness();
  h.ports.now = () => "2026-10-20T12:00:00Z";
  await create(h.ports);
  h.ports.spawnAgent = async (_input, onReserved) => {
    await onReserved({ launchId: "launch-fenced", conversationId: "conversation_fenced" });
    throw new Error(SEND_LOST_REASON);
  };
  h.ports.spawnReceipt = id => failedReceipt(id, "conversation_fenced", SEND_LOST_REASON);
  Object.assign(h.ports, { fencedFirstMessageRetrySafe: async () => true });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.cursor!.state).toBe("pending");
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "fenced-controller-"));
  try {
    fs.writeFileSync(path.join(root, "lane.json"), JSON.stringify(loadPipelines()[0]));
    fs.writeFileSync(path.join(root, "transport.json"), JSON.stringify({ keys: [], deliveries: 0 }));
    for (const phase of ["dispatch", "adopt"]) {
      const childRoot = path.join(root, phase);
      fs.mkdirSync(childRoot);
      const child = Bun.spawn([process.execPath, "test", import.meta.filename, "--test-name-pattern",
        "fenced retry delivers once across controller processes"], {
        env: { ...process.env, HOME: childRoot, XDG_CONFIG_HOME: path.join(childRoot, "config"), TMPDIR: childRoot,
          LLV_STATE_DIR: path.join(childRoot, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_FENCED_RESTART_ROOT: root },
        stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(60_000),
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ code, stderr }).toMatchObject({ code: 0 });
      if (phase === "adopt") expect(stdout).toContain("original dispatch adopted once");
    }
    expect(JSON.parse(fs.readFileSync(path.join(root, "transport.json"), "utf8"))).toMatchObject({ deliveries: 1 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 120_000);

const recordedHosts: Awaited<ReturnType<typeof stageHostChild>>[] = [];
/* A case that times out never reaches its finally; its host is ended after the
   file's last test so it cannot outlive the file. */
async function ownedHost() {
  const host = await stageHostChild();
  recordedHosts.push(host);
  return host;
}
afterAll(async () => { for (const host of recordedHosts.splice(0)) await host.end(); });

/* 2026-10-23: four failed-startup recoveries parked on "could not terminate its
   recorded host: stage launch changed or wrote its transcript before
   termination" while the recorded host pid no longer existed, and a manual
   retry-stage then replaced each one. A fenced first-message launch whose
   recorded host is a real child this test started, stopped through the
   production recorded-identity adapter over a real registry and journal. Every
   ladder signal is recorded and never sent; the host ends only by `end`. */
async function fencedLaunchWithRecordedHost(recordedIdentity?: (host: import("@/lib/processIdentity").ProcessIdentity) => import("@/lib/processIdentity").ProcessIdentity) {
  const h = harness();
  const stages = [{ id: "build", kind: "run", role: { roleId: "builder" }, engine: "codex", access: "read-write", prompt: "Build", next: null }] as const;
  const pipeline = await create(h.ports, stages as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const root = fs.mkdtempSync(path.join(process.env.LLV_STATE_DIR!, "fenced-recorded-host-"));
  const registry = new AgentRegistry(path.join(root, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(root, "runtime-journal.sqlite"), { structuredHosts: true, now: () => Date.parse("2026-10-23T12:00:00Z") });
  const host = await ownedHost();
  setAgentRegistryForTests(registry);
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: root, transport: "structured", role: "builder",
    launchProfile: { title: "Recorded host fixture" },
    clientAttemptId: "fenced-recorded-host-launch", conversationId: `conversation_${crypto.randomUUID()}` });
  if (begun.kind !== "created") throw new Error("failed to reserve the recorded-host fixture launch");
  const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
  const artifactPath = path.join(root, `rollout-2026-10-23T12-00-00-${key.sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  // The Viewer generation that started the host is this test process, still running.
  const claimOwner = `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`;
  const recorded = recordedIdentity?.(host.process) ?? host.process;
  expect(registry.stageStructuredSpawn(begun.receipt.launchId, { key, artifactPath, cwd: root,
    accountId: "account-a", launchProfile: begun.receipt.launchProfile, status: "idle", host: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:fixture", process: recorded, eventCursor: 0,
      protocolVersion: "1", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner, pendingAction: null }).kind).toBe("settled");
  // The spawn layer could not confirm the host's cleanup, so the row keeps its exact process identity.
  expect(registry.failStructuredSpawn(begun.receipt.launchId, SEND_LOST_REASON, { retainRegisteredHost: true }).claimed).toBe(true);
  expect(registry.readOnlySnapshot().entries[`codex:${key.sessionId}`]!.structuredHost?.process).toEqual(recorded);
  const operationId = `spawn_message_${begun.receipt.launchId}`;
  journal.append({ scope: { type: "session", id: begun.receipt.conversationId }, kind: "session-status", payload: {
    conversationId: begun.receipt.conversationId, sessionKey: key, hostKind: "codex-app-server", host: "hosted",
    turn: "idle", provenance: "structured", capabilities: { steer: true, structuredAttention: true },
  } });
  journal.executeOperation({ kind: "send", operationId, idempotencyKey: `spawn_${begun.receipt.launchId}`,
    conversationId: begun.receipt.conversationId, text: "Build", policy: "queue" });
  journal.transitionOperation(operationId, "failed", { reason: SEND_LOST_REASON }, { fromStatuses: ["queued"] });
  const lane = loadPipelines().find(item => item.id === pipeline.id)!;
  const attempt = lane.runs[0]!.attempts[0]!;
  // Replace the synthetic launch with the recorded host at both sides
  // of the binding. Only this host's exit may free its replacement.
  const { acquireWorker, releaseWorker } = await import("@/lib/state/workerSlots");
  expect(await releaseWorker(attempt.workerGrant!.id, "verified-exit")).toBe(true);
  const { grant } = await acquireWorker({ owner: "lane:" + lane.id, project: lane.project, directory: lane.repoDir,
    generation: JSON.stringify(["build", attempt.n, "local"]), kind: "local", dispatch: true,
    binding: begun.receipt.launchId, conversation: begun.receipt.conversationId, now: h.ports.now() });
  expect(grant).toBeDefined();
  attempt.workerGrant = grant;
  Object.assign(attempt, { state: "spawning", error: null, launchId: begun.receipt.launchId,
    conversationId: begun.receipt.conversationId, sessionId: null, agentPath: null, paneId: null });
  lane.state = "running";
  lane.stateDetail = null;
  lane.cursor!.state = "spawning";
  savePipelines([lane]);
  const signals: string[] = [];
  const row = () => registry.readOnlySnapshot().entries[`codex:${key.sessionId}`]!;
  const tick = async (terminateOwnedHost: (key: { engine: string; sessionId: string }) => Promise<boolean>, now = "2026-10-23T12:00:00.000Z") => {
    const production = defaultPipelinePorts({
      spawnRecoveryClient: () => ({ operationStatus: async (id: string) => journal.currentRetryResult(id) } as never),
      termination: { signal: (pid, value) => { signals.push(`${value}:${pid}`); }, terminateOwnedHost },
    });
    await tickPipelines([], { ...h.ports, spawnReceipt: production.spawnReceipt, claimSpawnRetry: production.claimSpawnRetry,
      fencedFirstMessageRetrySafe: production.fencedFirstMessageRetrySafe, stopStageAgent: production.stopStageAgent,
      scheduleTick: () => {}, sleep: forbiddenSleep, now: () => now });
  };
  return { h, root, registry, host, key, artifactPath, launchId: begun.receipt.launchId, signals, row, tick,
    attempt: () => loadPipelines()[0]!.runs[0]!.attempts[0]!,
    end: async () => { setAgentRegistryForTests(null); journal.close(); registry.close(); await host.end(); } };
}

function expectReplacedAfterFailedStartup(f: Awaited<ReturnType<typeof fencedLaunchWithRecordedHost>>) {
  const lane = loadPipelines()[0]!;
  expect(lane.stateDetail ?? "").not.toContain("could not terminate its recorded host");
  expect(lane.state).toBe("running");
  expect(f.attempt()).toMatchObject({ state: "pending", launchId: null, fencedMessageRetries: 1,
    retiredLaunches: [{ launchId: f.launchId, error: SEND_LOST_REASON }] });
}

test("failed startup recovery replaces the attempt when the stop's own release ends the host and its last write moves the transcript", async () => {
  const f = await fencedLaunchWithRecordedHost();
  try {
    const spawned = f.h.spawnInputs.length;
    // The runtime's own release: the host process ends, writing one last record as it exits.
    await f.tick(async () => {
      await f.host.end();
      fs.appendFileSync(f.artifactPath, JSON.stringify({ type: "session_meta", payload: { id: "exiting-host" } }) + "\n");
      return true;
    });
    expectReplacedAfterFailedStartup(f);
    // The ladder ran to its end: no signal was needed, and the row is retired.
    expect(f.signals).toEqual([]);
    expect(f.row()).toMatchObject({ status: "dead", claimOwner: null, structuredHost: null, structuredTerminationSurvivors: [] });
    await f.tick(async () => false, "2026-10-23T12:00:01.000Z");
    expect(f.h.spawnInputs).toHaveLength(spawned + 1);
    expect(f.attempt()).toMatchObject({ state: "running", retiredLaunches: [{ launchId: f.launchId }] });
  } finally { await f.end(); }
});

test("failed startup recovery replaces the attempt when the host is gone and the row was retired under the stop", async () => {
  const f = await fencedLaunchWithRecordedHost();
  try {
    await f.tick(async () => {
      await f.host.end();
      const before = f.registry.readOnlySnapshot();
      const next = structuredClone(before);
      Object.assign(next.entries[`codex:${f.key.sessionId}`]!, { status: "dead", claimOwner: null, structuredHost: null, structuredTerminationSurvivors: [] });
      f.registry.restoreSnapshot(before, next);
      return true;
    });
    expectReplacedAfterFailedStartup(f);
    expect(f.signals).toEqual([]);
  } finally { await f.end(); }
});

test("failed startup recovery replaces the attempt without a signal when the recorded pid now names another process", async () => {
  // The recorded start identity no longer matches the process at that pid.
  const f = await fencedLaunchWithRecordedHost(host => ({ ...host, startIdentity: `${host.startIdentity}:recycled` }));
  const viewer = await ownedHost();
  try {
    const before = f.registry.readOnlySnapshot();
    const next = structuredClone(before);
    next.entries[`codex:${f.key.sessionId}`]!.claimOwner = `structured-host:${JSON.stringify(viewer.process)}`;
    f.registry.restoreSnapshot(before, next);
    let asked = 0;
    await f.tick(async () => { asked++; return false; });
    expectReplacedAfterFailedStartup(f);
    expect(asked).toBe(0);
    expect(f.signals).toEqual([]);
    const { processIdentityStatus } = await import("@/lib/processIdentity");
    expect(processIdentityStatus(f.host.process)).toBe("alive");
  } finally { await f.end(); await viewer.end(); }
});

test("a turn the exiting host wrote while it stopped keeps the launch: the first message is never sent twice", async () => {
  const f = await fencedLaunchWithRecordedHost();
  try {
    const spawned = f.h.spawnInputs.length;
    await f.tick(async () => {
      await f.host.end();
      fs.appendFileSync(f.artifactPath, [
        { timestamp: "2026-10-23T12:00:00.000Z", type: "session_meta", payload: { id: "exiting-host" } },
        { timestamp: "2026-10-23T12:00:00.000Z", type: "event_msg", payload: { type: "task_started" } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      return true;
    });
    expect(f.attempt()).toMatchObject({ launchId: f.launchId });
    expect(f.attempt().retiredLaunches).toBeUndefined();
    expect(f.h.spawnInputs).toHaveLength(spawned);
    expect(loadPipelines()[0]!.stateDetail).toBe("waiting for the failed startup host to terminate; keeping uncommitted work");
  } finally { await f.end(); }
});

test.each(["unset", "set"] as const)("failed startup recovery never signals a live writing host whose row moved to another process, and parks (control socket %s)", async socket => {
  const socketSet = socket === "set";
  const prior = process.env.LLV_RUNTIME_HOST_SOCKET;
  if (socketSet) process.env.LLV_RUNTIME_HOST_SOCKET = path.join(process.env.TMPDIR!, "closed-runtime-host.sock");
  const f = await fencedLaunchWithRecordedHost();
  const peer = await ownedHost();
  try {
    await f.tick(async () => {
      fs.appendFileSync(f.artifactPath, JSON.stringify({ type: "session_meta", payload: { id: "live-host" } }) + "\n");
      const before = f.registry.readOnlySnapshot();
      const next = structuredClone(before);
      const entry = next.entries[`codex:${f.key.sessionId}`]!;
      entry.structuredHost = { ...entry.structuredHost!, process: peer.process };
      f.registry.restoreSnapshot(before, next);
      return true;
    });
    const lane = loadPipelines()[0]!;
    expect(lane.state).toBe("needs_decision");
    expect(lane.stateDetail).toContain("failed startup recovery could not terminate its recorded host");
    expect(f.attempt()).toMatchObject({ launchId: f.launchId });
    expect(f.signals).toEqual([]);
    const { processIdentityStatus } = await import("@/lib/processIdentity");
    expect(processIdentityStatus(f.host.process)).toBe("alive");
    expect(processIdentityStatus(peer.process)).toBe("alive");
    // The report names the channel this process actually had.
    if (socketSet) {
      expect(lane.stateDetail).toContain("structured delivery controller");
      expect(lane.stateDetail).not.toContain("LLV_RUNTIME_HOST_SOCKET is unset");
    } else expect(lane.stateDetail).toContain("LLV_RUNTIME_HOST_SOCKET is unset");
  } finally {
    if (prior === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = prior;
    await f.end(); await peer.end();
  }
});

test.each(["host", "owner"] as const)("socketless startup recovery defers within its own deadline and recovers after %s exit", async exited => {
  const prior = process.env.LLV_RUNTIME_HOST_SOCKET;
  delete process.env.LLV_RUNTIME_HOST_SOCKET;
  const f = await fencedLaunchWithRecordedHost();
  const viewer = await ownedHost();
  try {
    const before = f.registry.readOnlySnapshot();
    const next = structuredClone(before);
    next.entries[`codex:${f.key.sessionId}`]!.claimOwner = `structured-host:${JSON.stringify(viewer.process)}`;
    f.registry.restoreSnapshot(before, next);
    let asked = 0;
    await f.tick(async () => { asked++; return false; });
    expect(loadPipelines()[0]!.state).toBe("running");
    expect(f.attempt()).toMatchObject({ state: "spawning", launchId: f.launchId });
    expect(f.attempt().controllerWait).toBeUndefined();
    expect(f.attempt().startupOwnerWait).toEqual({ launchId: f.launchId, deadline: "2026-10-23T12:10:00.000Z" });
    expect(f.attempt().unresolvedTermination).toBeUndefined();
    expect(asked).toBe(0);
    expect(f.signals).toEqual([]);
    await f.tick(async () => { asked++; return false; }, "2026-10-23T12:09:59.000Z");
    expect(loadPipelines()[0]!.state).toBe("running");
    expect(f.attempt().controllerWait).toBeUndefined();
    expect(asked).toBe(0);
    if (exited === "host") await f.host.end();
    else await viewer.end();
    // Exit evidence wins even when the handoff's deadline has now elapsed.
    await f.tick(async () => { asked++; await f.host.end(); return true; }, "2026-10-23T12:10:01.000Z");
    expectReplacedAfterFailedStartup(f);
    expect(f.attempt().startupOwnerWait).toBeUndefined();
    const spawned = f.h.spawnInputs.length;
    await f.tick(async () => false, "2026-10-23T12:10:02.000Z");
    await f.tick(async () => false, "2026-10-23T12:10:03.000Z");
    expect(f.h.spawnInputs).toHaveLength(spawned + 1);
  } finally {
    if (prior === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = prior;
    await f.end(); await viewer.end();
  }
});

test("a live starting Viewer's handoff deadline survives controller restarts and ownership changes", async () => {
  const inheritedRoot = process.env.LLV_FENCED_OWNER_WAIT_ROOT;
  if (inheritedRoot) {
    const h = harness();
    savePipelines(JSON.parse(fs.readFileSync(path.join(inheritedRoot, "owner-lane.json"), "utf8")));
    const registry = new AgentRegistry(path.join(inheritedRoot, "agent-registry.json"));
    const journal = new RuntimeJournal(path.join(inheritedRoot, "runtime-journal.sqlite"), { structuredHosts: true });
    try {
      setAgentRegistryForTests(registry);
      const production = defaultPipelinePorts({
        spawnRecoveryClient: () => ({ operationStatus: async (id: string) => journal.currentRetryResult(id) } as never),
        termination: { signal: () => { throw new Error("live owner's engine must not be signalled"); },
          terminateOwnedHost: async () => { throw new Error("live owner's engine must not be released"); } },
      });
      await tickPipelines([], { ...h.ports, spawnReceipt: production.spawnReceipt, claimSpawnRetry: production.claimSpawnRetry,
        fencedFirstMessageRetrySafe: production.fencedFirstMessageRetrySafe, stopStageAgent: production.stopStageAgent,
        scheduleTick: () => {}, sleep: forbiddenSleep, now: () => process.env.LLV_FENCED_OWNER_WAIT_NOW! });
      expect(h.spawnInputs).toHaveLength(0);
      fs.writeFileSync(path.join(inheritedRoot, "owner-lane.json"), JSON.stringify(loadPipelines()));
    } finally { setAgentRegistryForTests(null); journal.close(); registry.close(); }
    return;
  }

  const prior = process.env.LLV_RUNTIME_HOST_SOCKET;
  delete process.env.LLV_RUNTIME_HOST_SOCKET;
  const f = await fencedLaunchWithRecordedHost();
  const viewer = await ownedHost();
  const successor = await ownedHost();
  const setOwner = (identity: typeof viewer.process) => {
    const before = f.registry.readOnlySnapshot();
    const next = structuredClone(before);
    next.entries[`codex:${f.key.sessionId}`]!.claimOwner = `structured-host:${JSON.stringify(identity)}`;
    f.registry.restoreSnapshot(before, next);
  };
  try {
    setOwner(viewer.process);
    await f.tick(async () => { throw new Error("must defer to live owner"); });
    const wait = f.attempt().startupOwnerWait;
    expect(wait).toEqual({ launchId: f.launchId, deadline: "2026-10-23T12:10:00.000Z" });
    fs.writeFileSync(path.join(f.root, "owner-lane.json"), JSON.stringify(loadPipelines()));
    for (const [index, now] of ["2026-10-23T12:05:00.000Z", "2026-10-23T12:09:59.000Z",
      "2026-10-23T12:10:00.000Z", "2026-10-23T13:00:00.000Z", "2026-10-24T12:00:00.000Z"].entries()) {
      if (index === 1) setOwner(successor.process);
      const childRoot = path.join(f.root, `controller-${index}`);
      for (const name of ["home", "config", "tmp", "state"]) fs.mkdirSync(path.join(childRoot, name), { recursive: true });
      const child = Bun.spawn([process.execPath, "test", import.meta.filename, "--test-name-pattern",
        "a live starting Viewer's handoff deadline survives controller restarts and ownership changes"], {
        env: { ...process.env, HOME: path.join(childRoot, "home"), XDG_CONFIG_HOME: path.join(childRoot, "config"),
          TMPDIR: path.join(childRoot, "tmp"), LLV_STATE_DIR: path.join(childRoot, "state"),
          LLV_FENCED_OWNER_WAIT_ROOT: f.root, LLV_FENCED_OWNER_WAIT_NOW: now },
        stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(60_000),
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
      const [lane] = JSON.parse(fs.readFileSync(path.join(f.root, "owner-lane.json"), "utf8"));
      expect(lane.state).toBe(index < 2 ? "running" : "needs_decision");
      expect(lane.runs[0].attempts[0]).toMatchObject({ launchId: f.launchId, startupOwnerWait: wait });
      expect(lane.runs[0].attempts[0].fencedMessageRetries ?? 0).toBe(0);
      expect(lane.runs[0].attempts[0].retiredLaunches).toBeUndefined();
      expect(processIdentityMayRun(f.host.process)).toBeTrue();
      if (index >= 2) expect(lane.stateDetail).toContain("timed out waiting for the starting Viewer");
    }
    expect(f.signals).toEqual([]);
  } finally {
    if (prior === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = prior;
    await f.end(); await viewer.end(); await successor.end();
  }
}, 120_000);

test.skipIf(process.platform !== "linux")("an exited unreaped starting Viewer receives immediate recorded-host recovery", async () => {
  const prior = process.env.LLV_RUNTIME_HOST_SOCKET;
  delete process.env.LLV_RUNTIME_HOST_SOCKET;
  const f = await fencedLaunchWithRecordedHost();
  const viewer = await startUnreapedChild();
  try {
    expect(processIdentityStatus(viewer.zombie)).toBe("alive");
    expect(processIdentityMayRun(viewer.zombie)).toBeFalse();
    const before = f.registry.readOnlySnapshot();
    const next = structuredClone(before);
    next.entries[`codex:${f.key.sessionId}`]!.claimOwner = `structured-host:${JSON.stringify(viewer.zombie)}`;
    f.registry.restoreSnapshot(before, next);
    let asked = 0;
    await f.tick(async () => { asked++; await f.host.end(); return true; });
    expect(asked).toBe(1);
    expectReplacedAfterFailedStartup(f);
    expect(f.attempt().startupOwnerWait).toBeUndefined();
    expect(f.signals).toEqual([]);
  } finally {
    if (prior === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = prior;
    await f.end(); await viewer.stop();
  }
});

test("failed startup recovery replaces a recorded host that exited before recovery", async () => {
  const f = await fencedLaunchWithRecordedHost();
  try {
    await f.host.end();
    await f.tick(async () => false);
    expectReplacedAfterFailedStartup(f);
    expect(f.signals).toEqual([]);
  } finally { await f.end(); }
});
