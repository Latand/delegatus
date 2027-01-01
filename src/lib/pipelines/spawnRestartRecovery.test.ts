import { afterAll, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { releaseSimulatedWorkers } from "@/lib/state/workerSlots.fixture";

process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "stage-spawn-restart-"));
process.env.LLV_CODEX_HOME = path.join(process.env.LLV_STATE_DIR, "codex");
const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { captureProcessIdentity } = await import("@/lib/processIdentity");
const { adoptCodexRegistryHosts } = await import("@/lib/runtime/registry");
const { RuntimeHostUnavailableError } = await import("@/lib/runtime/client");
const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
const { shutdownTaskPageWorker } = await import("@/lib/links/taskPageWorker");
const { recoverStagedStructuredLaunch, spawnStructuredConversation, stagedLaunchRecovery, STAGED_RECOVERY_BUDGET_MS } = await import("@/lib/runtime/structuredSpawn");
const { createPipelineFromRequest, defaultPipelinePorts, patchPipeline, tickPipelines } = await import("./engine");
const { loadPipelines, savePipelines } = await import("./store");
const { registerPipelineTick } = await import("./controllerSignal");
type PipelinePorts = import("./engine").PipelinePorts;
type RuntimeHostClient = import("@/lib/runtime/client").RuntimeHostClient;
type RuntimeOperationResult = import("@/lib/runtime/contracts").RuntimeOperationResult;

registerPipelineTick(async () => {});
afterAll(async () => {
  await shutdownTaskPageWorker();
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
});

const HEAD = "a".repeat(40);

async function fixture(unstaged = false, admissionRestarts = 0, sqliteMode: "off" | "sqlite" = "off", privacyConflict = false) {
  savePipelines([]);
  // The previous case discarded its simulated host. Release the slot it held.
  await releaseSimulatedWorkers();
  const root = fs.mkdtempSync(path.join(process.env.LLV_STATE_DIR!, "launch-"));
  // The missing-file check accepts only a native transcript root. Keep the
  // simulated account inside this test's isolated session inventory.
  const transcriptRoot = privacyConflict ? path.join(process.env.LLV_CODEX_HOME!, "sessions", path.basename(root)) : root;
  if (privacyConflict) fs.mkdirSync(transcriptRoot, { recursive: true });
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode });
  setAgentRegistryForTests(registry);
  let clock = Date.parse("2026-10-19T12:00:00Z");
  let unavailable = !privacyConflict;
  let starts = 0;
  let messages = 0;
  const deliveredPrompts: string[] = [];
  let probes = 0;
  let launchId = "";
  let artifactPath = "";
  const restartDuringAdmission = admissionRestarts > 0;
  const operations = new Map<string, RuntimeOperationResult>();
  const record = (id: string, conversationId: string, status: "queued" | "delivered") => {
    const result = { receipt: { operationId: id, conversationId, status }, replayed: false } as RuntimeOperationResult;
    operations.set(id, result);
    return result;
  };
  const client = {
    command: async (command) => {
      if (admissionRestarts-- > 0) {
        expect(starts).toBe(0);
        throw new RuntimeHostUnavailableError("runtime host is unavailable");
      }
      if (restartDuringAdmission) unavailable = false;
      return record(command.operationId!, command.conversationId!, "queued");
    },
    operationStatus: async (id) => {
      probes++;
      if (unavailable) throw new RuntimeHostUnavailableError("runtime host is unavailable");
      return operations.get(id) ?? null;
    },
    transitionOperation: async (id, status) => record(id, operations.get(id)!.receipt.conversationId, status as "delivered"),
  } as RuntimeHostClient;
  const real = () => defaultPipelinePorts();
  const ports: PipelinePorts = {
    exec: async (_command, args) => {
      if (args[0] === "rev-parse" && args[1] === "--git-dir") return { code: 0, stdout: ".git\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
      if (args[0] === "branch") return { code: 0, stdout: `${loadPipelines()[0]?.branch ?? ""}\n`, stderr: "" };
      if (args[0] === "remote") return { code: 0, stdout: args[1] === "get-url" ? "https://forge.example/repo.git\n" : "origin\n", stderr: "" };
      if (args[0] === "-c" && args[2] === "remote" && args[3] === "-v") {
        const probe = /^remote\.([^=]+)\.url=(.*)$/.exec(args[1]!);
        if (probe) return { code: 0, stdout: `${probe[1]}\t${probe[2]} (fetch)\n${probe[1]}\t${probe[2]} (push)\n`, stderr: "" };
      }
      if (args[0] === "ls-remote") return { code: 0, stdout: `${HEAD}\trefs/heads/${loadPipelines()[0]?.branch}\n`, stderr: "" };
      return { code: 0, stdout: args[0] === "rev-parse" ? `${HEAD}\n` : "", stderr: "" };
    },
    preflightRepo: (repoDir) => ({ ok: true, repoDir, gitCommonDir: path.join(repoDir, ".git"), worktreeParent: path.dirname(repoDir) }),
    roleLookup: () => ({ engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: "Builder guidance" }),
    spawnAgent: async (input, reserve, preparePrompt) => {
      const profile = emptyLaunchProfile({ cwd: root });
      const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: root, transport: "structured", launchProfile: profile, memberships: [input.membership] });
      if (begun.kind !== "created") throw new Error("fixture launch was not created");
      launchId = begun.receipt.launchId;
      await reserve({ launchId, conversationId: begun.receipt.conversationId });
      if (unstaged) {
        registry.releaseStructuredSpawnAdmissionOwner(launchId, begun.receipt.admissionOwner!);
        registry.preserveSpawnArtifactOwnership(launchId, "structured launch recovery: " + JSON.stringify({
          phase: "unpublished", startedAt: clock, checks: 0, nextTryAt: clock, reason: "runtime host is unavailable",
        }));
        return { launchId, conversationId: begun.receipt.conversationId, sessionId: null, transcript: null, paneId: null };
      }
      artifactPath = path.join(transcriptRoot, `${starts + 1}.jsonl`);
      const threadId = randomUUID();
      const response = await spawnStructuredConversation({ engine: "codex", receipt: begun.receipt, registry, client, prompt: input.prompt,
        preparePrompt: privacyConflict ? async () => "Build with [learned rule]" : preparePrompt,
        spec: { engine: "codex", command: "codex", cwd: root, windowName: "fixture", launchProfile: profile },
        account: { engine: "codex", accountId: "account-a", kind: "managed", home: privacyConflict ? process.env.LLV_CODEX_HOME! : root, transcriptRoot, env: { NODE_ENV: "test" } },
      }, {
        now: () => clock,
        sleep: async ms => { clock += ms; },
        startHost: async () => {
          starts++;
          return { identity: { threadId, path: artifactPath }, health: async () => ({ status: "idle" }), release: async () => {},
            sessionMaterializationEvidence: async () => ({ state: "materialized" }),
          } as unknown as import("@/lib/runtime/structuredSpawn").SpawnedStructuredHost;
        },
        bindHost: async (store, key, _host, owner, epoch) => {
          const entry = store.readOnlySnapshot().entries[`codex:${key.sessionId}`]!;
          store.setStructuredHostClaimed(key, { ...entry.structuredHost!, process: captureProcessIdentity(privacyConflict ? 2_147_483_647 : process.pid) }, "idle", owner, epoch);
          return () => {};
        },
        publishHost: async () => {
          if (unavailable) throw new RuntimeHostUnavailableError("runtime host is unavailable");
          return async () => {};
        },
        deliverFirst: async delivery => {
          if (privacyConflict && starts === 1) {
            roleMemoryCollection(true)!.boundedPatch(1, tx => tx.put({
              kind: "rule", id: "retry-after-staged-role-memory-conflict", scope: "machine",
              rule: "Preserve the current privacy filtered launch prompt", why: "", state: "active", hints: [],
              source: { project: "fixture", pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder",
                fixRound: false, conversationId: begun.receipt.conversationId },
              createdAt: "2026-10-20T00:00:00Z", changedAt: "2026-10-20T00:00:01Z",
            }));
          }
          await delivery.authorize?.();
          deliveredPrompts.push(delivery.prompt);
          messages++;
          record(`spawn_message_${launchId}`, begun.receipt.conversationId, "delivered");
          fs.writeFileSync(artifactPath, JSON.stringify({ type: "session_meta", payload: { id: threadId } }) + "\n");
        },
      });
      return { launchId, conversationId: begun.receipt.conversationId, sessionId: null, transcript: response.path ?? null, paneId: null };
    },
    spawnReceipt: id => real().spawnReceipt(id),
    spawnReceiptState: id => registry.readOnlySnapshot().receipts[id]?.state ?? null,
    failStageLaunch: (id, conversation, reason) => real().failStageLaunch!(id, conversation, reason),
    claimSpawnRetry: (id, claim) => real().claimSpawnRetry(id, claim),
    recoverStagedLaunch: async (id, eligible) => { await recoverStagedStructuredLaunch(id, registry, client, { eligible, now: () => clock }); },
    paneAgentAlive: async () => false,
    stopStageAgent: async () => ({ outcome: "not-running" }),
    stopStagePane: async () => ({ outcome: "not-running" }),
    stageHostResident: async () => false,
    conversationAgentActive: async () => null,
    conversationHostProcess: id => real().conversationHostProcess!(id),
    transcriptPresent: pathname => fs.existsSync(pathname),
    pathForConversation: () => null,
    pipelineAdoptionCandidates: () => [],
    sourcePathAllowed: pathname => pathname === "/codex/creator.jsonl",
    conversationIdForPath: () => "conversation_creator",
    durableTurnEvidence: async () => null,
    lastMessage: () => null,
    headCwd: () => loadPipelines()[0]?.worktreeDir ?? null,
    patchFlow: () => ({}), closeFlow: async () => ({}), getFlow: () => null,
    projectForCwd: () => "viewer",
    worktreePresent: () => true,
    scheduleTick: () => {},
    now: () => new Date(clock).toISOString(), monotonicNow: () => clock,
  };
  const created = await createPipelineFromRequest({ task: "Recover the stage launch", spec: "Recover or safely retry", publication: "internal", repoDir: root, src: "/codex/creator.jsonl",
    stages: [
      { id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: "verify" },
      { id: "verify", kind: "run", role: { roleId: "builder" }, prompt: "Verify", next: null },
    ],
  }, ports);
  if (!created.pipeline) throw new Error(created.error);
  await tickPipelines([], ports);
  await tickPipelines([], ports);
  if (!launchId) throw new Error(loadPipelines()[0]?.stateDetail ?? "fixture stage did not launch");
  const original = registry.readOnlySnapshot().receipts[launchId]!;
  if (!unstaged && !original.key) throw new Error(original.error ?? loadPipelines()[0]?.stateDetail ?? "fixture host was not bound");
  const attempt = () => loadPipelines()[0]!.runs[0]!.attempts[0]!;
  const park = () => {
    const pipelines = loadPipelines();
    const pipeline = pipelines[0]!;
    const a = pipeline.runs[0]!.attempts[0]!;
    // Older controllers rebound the reserved identity before the file existed.
    a.agentPath = original.artifactPath;
    a.sessionId = original.key?.sessionId ?? null;
    a.state = "needs_decision";
    a.error = "stage spawn recovery stopped: runtime host recovery exhausted after 0 checks; original launch retained";
    pipeline.state = "needs_decision";
    pipeline.stateDetail = a.error;
    savePipelines(pipelines);
  };
  const loseHost = () => {
    const entry = registry.readOnlySnapshot().entries[`codex:${original.key!.sessionId}`]!;
    registry.upsert({ ...entry, claimOwner: null, status: "dead", structuredHost: { ...entry.structuredHost!, process: null } });
  };
  return { registry, client, ports, original, attempt, park, loseHost,
    advance: (ms: number) => { clock += ms; }, restore: () => { unavailable = false; },
    starts: () => starts, messages: () => messages, probes: () => probes, deliveredPrompts };
}

test("a failed staged role-memory launch retries after privacy stabilizes", async () => {
  const f = await fixture(false, 0, "off", true);
  try {
    expect(f.attempt().state).toBe("pending");
    expect(f.messages()).toBe(0);
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]).toMatchObject({
      state: "failed", error: "Role-memory privacy changed; retrying before dispatch", key: expect.any(Object),
    });
    for (let n = 0; n < 12 && f.messages() === 0; n++) {
      f.advance(61_000);
      await tickPipelines([], f.ports);
    }
    expect(f.messages()).toBe(1);
    expect(f.starts()).toBe(2);
    expect(f.attempt().state).toBe("running");
    expect(f.deliveredPrompts).toHaveLength(1);
    expect(f.deliveredPrompts[0]).not.toContain("Preserve the current privacy filtered launch prompt");
    expect(f.deliveredPrompts[0]).toBe("Build with [learned rule]");
  } finally {
    roleMemoryCollection(true)?.boundedPatch(1, tx => tx.delete("r:retry-after-staged-role-memory-conflict"));
    setAgentRegistryForTests(null);
  }
});

test("a stage launch interrupted before its first message recovers after the runtime host returns", async () => {
  const f = await fixture();
  try {
    expect(f.attempt().state).toBe("spawning");
    expect(f.messages()).toBe(0);
    f.advance(61_000);
    await tickPipelines([], f.ports);
    expect(f.attempt().state).toBe("spawning");
    f.restore();
    for (let n = 0; n < 2; n++) { f.advance(61_000); await tickPipelines([], f.ports); }
    expect(f.attempt()).toMatchObject({ state: "running", launchId: f.original.launchId, spawnCalls: 1 });
    expect(f.starts()).toBe(1);
    expect(f.messages()).toBe(1);
  } finally { setAgentRegistryForTests(null); }
});

test("a runtime host restart before native spawn completes the original launch once the host returns", async () => {
  const f = await fixture(false, 3);
  try {
    expect(f.attempt()).toMatchObject({ state: "running", launchId: f.original.launchId, spawnCalls: 1 });
    expect(f.starts()).toBe(1);
    expect(f.messages()).toBe(1);
  } finally { setAgentRegistryForTests(null); }
});

test("a controller without the lost host still probes recovery, including a first check after restart downtime", async () => {
  const f = await fixture();
  try {
    f.loseHost();
    f.advance(STAGED_RECOVERY_BUDGET_MS + 1_000);
    await tickPipelines([], f.ports);
    expect(f.probes()).toBeGreaterThan(0);
    expect(stagedLaunchRecovery(f.registry.readOnlySnapshot().receipts[f.original.launchId])?.checks).toBe(1);
    expect(loadPipelines()[0]!.state).toBe("running");
    f.restore();
    f.advance(61_000);
    await tickPipelines([], f.ports);
    expect(stagedLaunchRecovery(f.registry.readOnlySnapshot().receipts[f.original.launchId])?.checks).toBe(2);
  } finally { setAgentRegistryForTests(null); }
});

test.each([false, true])("an exhausted launch with a missing reserved transcript permits retry-stage (explicit launch: %s)", async explicit => {
  const f = await fixture();
  try {
    f.loseHost(); f.park();
    const request = { action: "retry-stage" as const, ...(explicit ? { stageId: "build", launchId: f.original.launchId } : {}) };
    const result = await patchPipeline(loadPipelines()[0]!.id, request, f.ports);
    expect(result.error).toBeUndefined();
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.state).toBe("failed");
    await tickPipelines([], f.ports);
    const next = loadPipelines()[0]!.runs[0]!.attempts.at(-1)!;
    expect(next.n).toBe(2);
    expect(next.launchId).not.toBe(f.original.launchId);
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeDefined();
    expect(f.registry.recoverStructuredSpawnFromEvidence(f.original.launchId).kind).toBe("conflict");
  } finally { setAgentRegistryForTests(null); }
});

test("retry-stage keeps a launch with a live host fenced even when its reserved transcript is absent", async () => {
  const f = await fixture();
  try {
    f.park();
    const result = await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports);
    expect(result.error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.state).toBe("path-pending");
    expect(f.starts()).toBe(1);
  } finally { setAgentRegistryForTests(null); }
});

function retainDeadNative(f: Awaited<ReturnType<typeof fixture>>) {
  const entry = f.registry.readOnlySnapshot().entries[`codex:${f.original.key!.sessionId}`]!;
  // A different start token proves this recorded incarnation is gone.
  const dead = { ...captureProcessIdentity(process.pid), startIdentity: "previous-incarnation" };
  f.registry.upsert({ ...entry, structuredHost: { ...entry.structuredHost!, process: dead } });
  return dead;
}

test.each(["live", "unverified", "unreadable"] as const)("retry retains a %s setup claim beside a dead native identity", async kind => {
  const f = await fixture();
  try {
    f.loseHost(); f.park(); retainDeadNative(f);
    const claimed = f.registry.claimStructuredHost(f.original.key!, captureProcessIdentity(process.pid), { allowUnhosted: true })!;
    expect(claimed).not.toBeNull();
    if (kind !== "live") f.registry.upsert({ ...claimed, claimOwner: kind === "unreadable" ? "legacy-claim"
      : `structured-host:${JSON.stringify({ ...captureProcessIdentity(process.pid), startIdentity: null })}` });
    const before = f.registry.readOnlySnapshot();
    f.advance(STAGED_RECOVERY_BUDGET_MS + 1_000);
    await recoverStagedStructuredLaunch(f.original.launchId, f.registry, f.client, { now: () => Date.now() + STAGED_RECOVERY_BUDGET_MS + 1_000, eligible: () => true });
    expect(f.probes()).toBe(0);
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toContain("path-pending");
    const after = f.registry.readOnlySnapshot();
    expect(after.receipts[f.original.launchId]).toEqual(before.receipts[f.original.launchId]);
    expect(after.entries[`codex:${f.original.key!.sessionId}`]).toEqual(before.entries[`codex:${f.original.key!.sessionId}`]);
    expect(f.starts()).toBe(1);
  } finally { setAgentRegistryForTests(null); }
});

test("retry remains fenced while real boot adoption awaits its replacement host", async () => {
  const f = await fixture();
  let entered!: () => void;
  let release!: () => void;
  const atAdoption = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let adoption: ReturnType<typeof adoptCodexRegistryHosts> | undefined;
  try {
    f.loseHost(); f.park(); retainDeadNative(f);
    adoption = adoptCodexRegistryHosts(f.registry, () => ({ command: "codex", cwd: path.dirname(f.original.artifactPath!) }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, () => true, undefined, {
        admit: () => null,
        adoptHost: async () => { entered(); await barrier; throw new Error("fixture adoption ended"); },
      });
    await atAdoption;
    const before = f.registry.readOnlySnapshot();
    expect(before.entries[`codex:${f.original.key!.sessionId}`]?.claimOwner).toBeTruthy();
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toContain("path-pending");
    const after = f.registry.readOnlySnapshot();
    expect(after.receipts[f.original.launchId]).toEqual(before.receipts[f.original.launchId]);
    expect(after.entries[`codex:${f.original.key!.sessionId}`]).toEqual(before.entries[`codex:${f.original.key!.sessionId}`]);
  } finally { release(); await adoption; setAgentRegistryForTests(null); }
});

test("a proven dead native and dead setup owner still permit retry", async () => {
  const f = await fixture();
  try {
    f.loseHost(); f.park();
    const dead = retainDeadNative(f);
    const entry = f.registry.readOnlySnapshot().entries[`codex:${f.original.key!.sessionId}`]!;
    f.registry.upsert({ ...entry, claimOwner: `structured-host:${JSON.stringify(dead)}` });
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toBeUndefined();
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.state).toBe("failed");
  } finally { setAgentRegistryForTests(null); }
});

function holdFirstMessage(f: Awaited<ReturnType<typeof fixture>>) {
  return f.registry.holdDelivery(f.original.conversationId, "Build", `spawn_${f.original.launchId}`, "text", [], null,
    { kind: "send", operationId: `spawn_message_${f.original.launchId}` });
}

test.each([false, true])("retry preserves a first-message attempt independently of unpublished recovery (at failure boundary: %s)", async atBoundary => {
  const f = await fixture(false, 0, atBoundary ? "sqlite" : "off");
  let seam: ReturnType<typeof spyOn> | undefined;
  try {
    f.loseHost(); f.park();
    const delivery = holdFirstMessage(f);
    expect(delivery.state).toBe("assigned");
    const attempt = () => expect(f.registry.beginDeliveryAttempt(delivery.id, delivery.generationId!)?.state).toBe("delivery-uncertain");
    if (atBoundary) {
      const fail = f.registry.failNeverStartedStageSpawnNow.bind(f.registry);
      let attempted = false;
      seam = spyOn(f.registry, "failNeverStartedStageSpawnNow").mockImplementation((...args) => {
        if (!attempted) { attempt(); attempted = true; }
        return fail(...args);
      });
    } else attempt();
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.state).toBe("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeUndefined();
    expect(f.registry.readOnlySnapshot().heldDeliveries[delivery.id]?.state).toBe("delivery-uncertain");
    await tickPipelines([], f.ports);
    expect(f.starts()).toBe(1);
  } finally { seam?.mockRestore(); setAgentRegistryForTests(null); f.registry.close(); }
});

test.each(["reservation", "owner"] as const)("retry retains unverified first-message %s ownership", async mismatch => {
  const f = await fixture();
  try {
    f.loseHost(); f.park();
    const delivery = holdFirstMessage(f);
    const file = f.registry.snapshot();
    if (mismatch === "reservation") file.heldDeliveries[delivery.id]!.command.operationId = "other-message";
    else file.deliveryOperationOwners[delivery.command.operationId]!.clientMessageId = "other-message";
    fs.writeFileSync(f.registry.filename, JSON.stringify(file));
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeUndefined();
    expect(f.registry.readOnlySnapshot().heldDeliveries[delivery.id]?.state).toBe("assigned");
  } finally { setAgentRegistryForTests(null); }
});

test.each(["pending", "delivered", "unverified"] as const)("retry preserves retained %s first-message operation evidence without its reservation", async outcome => {
  const f = await fixture();
  try {
    f.loseHost(); f.park();
    const delivery = holdFirstMessage(f);
    const file = f.registry.snapshot();
    delete file.heldDeliveries[delivery.id];
    const owner = file.deliveryOperationOwners[delivery.command.operationId]!;
    owner.terminalState = outcome === "pending" ? null : outcome === "delivered" ? "delivered" : "failed";
    owner.terminalDisposition = outcome === "pending" ? null : outcome;
    fs.writeFileSync(f.registry.filename, JSON.stringify(file));
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeUndefined();
    expect(f.registry.readOnlySnapshot().deliveryOperationOwners[delivery.command.operationId]).toEqual(owner);
  } finally { setAgentRegistryForTests(null); }
});

test("retry atomically terminalizes an unattempted first message", async () => {
  const f = await fixture();
  try {
    f.loseHost(); f.park();
    const delivery = holdFirstMessage(f);
    expect(delivery.state).toBe("assigned");
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toBeUndefined();
    expect(f.registry.readOnlySnapshot().heldDeliveries[delivery.id]?.state).toBe("failed");
    expect(f.registry.beginDeliveryAttempt(delivery.id, delivery.generationId ?? "absent")).toBeNull();
    await tickPipelines([], f.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.n).toBe(2);
  } finally { setAgentRegistryForTests(null); }
});

test("a transcript arriving at the registry failure boundary cancels the retry", async () => {
  const f = await fixture();
  const fail = f.registry.failNeverStartedStageSpawnNow.bind(f.registry);
  const boundary = spyOn(f.registry, "failNeverStartedStageSpawnNow").mockImplementation((...args) => {
    fs.writeFileSync(f.original.artifactPath!, "{}\n");
    return fail(...args);
  });
  try {
    f.loseHost(); f.park();
    const result = await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports);
    expect(result.error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.state).toBe("path-pending");
    expect(f.starts()).toBe(1);
  } finally { boundary.mockRestore(); setAgentRegistryForTests(null); }
});

test("a queued first-message lookup fences replacement by a controller that lost its host", async () => {
  const f = await fixture();
  const lookup = f.client.operationStatus.bind(f.client);
  f.client.operationStatus = async id => id === `spawn_message_${f.original.launchId}`
    ? { receipt: { operationId: id, conversationId: f.original.conversationId, status: "queued" }, replayed: false } as RuntimeOperationResult
    : lookup(id);
  try {
    f.loseHost(); f.restore();
    f.advance(61_000);
    await tickPipelines([], f.ports);
    expect(stagedLaunchRecovery(f.registry.readOnlySnapshot().receipts[f.original.launchId])?.phase).toBe("uncertain");
    f.park();
    const result = await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports);
    expect(result.error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeUndefined();
  } finally { setAgentRegistryForTests(null); }
});

test.each(["uncertainty", "writer"] as const)("recovery retains newer %s recorded at its persistence boundary", async boundary => {
  const f = await fixture();
  const persist = f.registry.preserveSpawnArtifactOwnership.bind(f.registry);
  let raced = false;
  const seam = spyOn(f.registry, "preserveSpawnArtifactOwnership").mockImplementation((...args) => {
    const incoming = stagedLaunchRecovery({ error: args[1] });
    if (!raced && incoming?.checks === 1 && incoming.phase === "unpublished") {
      raced = true;
      if (boundary === "writer") {
        expect(f.registry.claimStructuredHost(f.original.key!, captureProcessIdentity(process.pid), { allowUnhosted: true })).not.toBeNull();
      } else {
        const latest = stagedLaunchRecovery(f.registry.readOnlySnapshot().receipts[f.original.launchId])!;
        persist(f.original.launchId, "structured launch recovery: " + JSON.stringify({ ...latest, phase: "uncertain", reason: "first-message dispatch is unconfirmed" }));
      }
    }
    return persist(...args);
  });
  try {
    f.loseHost(); f.restore(); f.advance(61_000);
    await tickPipelines([], f.ports);
    expect(raced).toBe(true);
    expect(stagedLaunchRecovery(f.registry.readOnlySnapshot().receipts[f.original.launchId])).toMatchObject({
      phase: boundary === "writer" ? "unpublished" : "uncertain", checks: 0,
    });
    f.park();
    expect((await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports)).error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeUndefined();
  } finally { seam.mockRestore(); setAgentRegistryForTests(null); }
});

test("retry-stage replaces an exhausted reservation with no transcript, host or registry generation", async () => {
  const f = await fixture(true);
  try {
    f.park();
    expect(f.original.key).toBeNull();
    expect(f.registry.readOnlySnapshot().conversations[f.original.conversationId]?.generations ?? []).toHaveLength(0);
    const result = await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage", stageId: "build", launchId: f.original.launchId }, f.ports);
    expect(result.error).toBeUndefined();
    await tickPipelines([], f.ports);
    const next = loadPipelines()[0]!.runs[0]!.attempts.at(-1)!;
    expect(next.n).toBe(2);
    expect(next.launchId).not.toBe(f.original.launchId);
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeDefined();
  } finally { setAgentRegistryForTests(null); }
});

test("recovery exhaustion with no agent settles the receipt and retry-stage launches a fresh attempt", async () => {
  const f = await fixture(true);
  try {
    for (let n = 0; n < 11; n++) { f.advance(61_000); await tickPipelines([], f.ports); }
    expect(f.probes()).toBeGreaterThan(0);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.state).toBe("failed");
    const result = await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports);
    expect(result.error).toBeUndefined();
    await tickPipelines([], f.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)).toMatchObject({ n: 2, spawnCalls: 1 });
    expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)!.launchId).not.toBe(f.original.launchId);
  } finally { setAgentRegistryForTests(null); }
});

test.each(["uncertain", "delivered", "transcript", "unverified", "survivor", "replacement", "same-path"] as const)("retry preserves %s evidence that an agent might exist", async evidence => {
  const f = await fixture();
  try {
    f.loseHost(); f.park();
    if (evidence === "uncertain" || evidence === "delivered") {
      const recovery = stagedLaunchRecovery(f.registry.readOnlySnapshot().receipts[f.original.launchId])!;
      f.registry.preserveSpawnArtifactOwnership(f.original.launchId, "structured launch recovery: " + JSON.stringify({ ...recovery, phase: evidence }));
    } else if (evidence === "transcript") {
      fs.writeFileSync(f.original.artifactPath!, "{}\n");
    } else {
      const entry = f.registry.readOnlySnapshot().entries[`codex:${f.original.key!.sessionId}`]!;
      f.registry.upsert({ ...entry, ...(evidence === "same-path"
        ? { key: { engine: "codex", sessionId: randomUUID() }, status: "idle", structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(process.pid) } }
        : evidence === "unverified"
        ? { structuredHost: { ...entry.structuredHost!, process: { pid: process.pid, startIdentity: null } } }
        : evidence === "replacement" ? { structuredHostOperationId: "other" }
        : { structuredTerminationSurvivors: [captureProcessIdentity(process.pid)] }) });
    }
    const result = await patchPipeline(loadPipelines()[0]!.id, { action: "retry-stage" }, f.ports);
    expect(result.error).toContain("path-pending");
    expect(f.registry.readOnlySnapshot().receipts[f.original.launchId]?.retryClaim).toBeUndefined();
    expect(f.starts()).toBe(1);
  } finally { setAgentRegistryForTests(null); }
});


test("a live owner gets a real first recovery check after controller downtime", async () => {
  const f = await fixture();
  try {
    f.advance(STAGED_RECOVERY_BUDGET_MS + 1_000);
    await tickPipelines([], f.ports);
    expect(f.probes()).toBeGreaterThan(0);
    const recovery = stagedLaunchRecovery(f.registry.readOnlySnapshot().receipts[f.original.launchId]);
    expect(recovery?.checks).toBeGreaterThan(0);
    expect(recovery?.stopped).not.toBe(true);
    expect(loadPipelines()[0]!.stateDetail).not.toContain("after 0 checks");
  } finally { setAgentRegistryForTests(null); }
});


test("an exhausted path-pending reservation with no host is automatically replaced", async () => {
  const f = await fixture(true);
  try {
    f.ports.failStoppedStageLaunch = (...args) => defaultPipelinePorts().failStoppedStageLaunch!(...args);
    f.advance(61_000); await tickPipelines([], f.ports);
    f.advance(STAGED_RECOVERY_BUDGET_MS); await tickPipelines([], f.ports);
    const lane = loadPipelines()[0]!;
    expect(lane.runs[0]!.attempts).toHaveLength(2);
    expect(lane.runs[0]!.attempts[0]!.state).toBe("failed");
    expect(f.registry.spawnReceipt(f.original.launchId)?.state).toBe("failed");
  } finally { setAgentRegistryForTests(null); }
});
