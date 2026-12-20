import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity } from "@/lib/processIdentity";

/* This suite exercises the close path's host teardown, which terminates agent
   processes. Everything it touches is a throwaway registry inside this sandbox
   and a stubbed conversation-action seam — it never reads the shared runtime
   state directory and can never dispatch a real kill. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-stop-host-"));
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
/* Pinned, never inherited: with structured hosting off, even a bypassed module
   mock could not reach the operator's runtime host. */
process.env.LLV_STRUCTURED_HOSTS = "0";
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

type KillRequest = { conversationId: string; transcriptPath: string; action: string; actor?: { kind: "agent"; conversationId: string } };
const killed: KillRequest[] = [];
let settleKill: (() => void) | undefined;
let killResult: { status: number; body: Record<string, unknown> } = { status: 200, body: { ok: true, structured: true } };

/** Marks every answer this suite produces, so a test can prove the stubbed
    action — never the real one — served the kill. */
const MOCK_MARKER = "stub-conversation-action";
mock.module("@/lib/conversation/actions", () => ({
  CONVERSATION_ACTIONS: ["interrupt", "kill", "resume", "compact"] as const,
  applyConversationAction: async (request: KillRequest) => {
    killed.push(request);
    settleKill?.();
    return { status: killResult.status, body: { ...killResult.body, target: MOCK_MARKER } };
  },
}));

const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { procBackend } = await import("@/lib/proc");
const { sessionKeyId } = await import("@/lib/agent/sessionKey");
const { defaultPipelinePorts, retirePipelineStageAgent, stopPipelineStageAgent } = await import("./engine");
type RuntimeHostClient = import("@/lib/runtime/client").RuntimeHostClient;

type Registry = InstanceType<typeof AgentRegistry>;

/** Seats a structured conversation whose host process is this test process, so
    the liveness probe reports a resident host without spawning anything. */
function hostedConversation(options: { status?: "live" | "dead"; hosted?: boolean;
  process?: ReturnType<typeof captureProcessIdentity>; exitProcess?: ReturnType<typeof captureProcessIdentity> } = {}): {
  registry: Registry;
  conversationId: string;
  launchId: string;
  path: string;
  key: { engine: "codex"; sessionId: string };
} {
  const id = crypto.randomUUID();
  const pathname = path.join(sandbox, `${id}.jsonl`);
  const registry = new AgentRegistry(path.join(sandbox, `${id}.registry.json`), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: sandbox, transport: "structured", accountId: "codex-subscription" });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const settled = registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: id },
    artifactPath: pathname,
    cwd: sandbox,
    accountId: "codex-subscription",
    structuredHostOperationId: begun.receipt.launchId,
    status: options.status ?? "live",
    host: null,
    structuredHost: options.hosted === false ? null : {
      kind: "codex-app-server",
      endpoint: "fake:stdio",
      process: options.process ?? { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) },
      ...(options.exitProcess ? { exitProcess: options.exitProcess } : {}),
      eventCursor: 1,
      protocolVersion: "fake-v1",
      writerClaimEpoch: 1,
      activeTurnRef: "turn-live",
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 1,
    claimOwner: "structured-host:test",
    pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
  /* Fence the fixture itself: a "not-running" verdict must come from the seated
     host state, never from an entry the registry silently failed to record. */
  const entry = registry.readOnlySnapshot().entries[sessionKeyId({ engine: "codex", sessionId: id })];
  if (!entry) throw new Error("registry fixture did not record the session entry");
  expect(entry.status).toBe(options.status ?? "live");
  setAgentRegistryForTests(registry);
  return { registry, conversationId: begun.receipt.conversationId, launchId: begun.receipt.launchId, path: pathname, key: { engine: "codex", sessionId: id } };
}

function target(conversationId: string | null, agentPath: string | null = null) {
  return { stageId: "build", attempt: 1, conversationId, agentPath, paneId: null };
}

beforeEach(() => {
  killed.length = 0;
  settleKill = undefined;
  killResult = { status: 200, body: { ok: true, structured: true } };
});

test("a resident stage host is terminated through the conversation kill control (#670)", async () => {
  /* Prove the seam this suite depends on: the kill control resolves to the stub,
     so no test here can reach the operator's runtime host. */
  const { applyConversationAction } = await import("@/lib/conversation/actions");
  const probe = await applyConversationAction({ conversationId: "", transcriptPath: "", action: "kill" });
  expect((probe.body as { target?: string }).target).toBe(MOCK_MARKER);
  killed.length = 0;

  const fixture = hostedConversation();
  settleKill = () => { fixture.registry.terminateStructuredHost(fixture.key); };
  /* Delivered on the spot, the shape a legacy pane kill and a replayed terminal
     kill both produce. */
  killResult = { status: 200, body: { ok: true, structured: true, operationId: "kill-op-1", receipt: { status: "delivered" } } };

  const result = await defaultPipelinePorts().stopStageAgent(target(fixture.conversationId));

  expect(result).toEqual({ outcome: "stopped" });
  expect(killed).toEqual([{ conversationId: fixture.conversationId, transcriptPath: fixture.path, action: "kill" }]);
  setAgentRegistryForTests(null);
});

test("an automatic stage retirement stamps its control actor", async () => {
  const fixture = hostedConversation();
  settleKill = () => { fixture.registry.terminateStructuredHost(fixture.key); };
  killResult = { status: 200, body: { ok: true, structured: true, operationId: "automatic-stop", receipt: { status: "delivered" } } };
  try {
    expect(await defaultPipelinePorts().stopStageAgent(target(fixture.conversationId), { automatic: true })).toEqual({ outcome: "stopped" });
    expect(killed).toEqual([{ conversationId: fixture.conversationId, transcriptPath: fixture.path, action: "kill",
      actor: { kind: "agent", conversationId: fixture.conversationId } }]);
  } finally { setAgentRegistryForTests(null); }
});

test("an attempt whose conversation id no longer resolves is found by its transcript (#670)", async () => {
  const fixture = hostedConversation();
  settleKill = () => { fixture.registry.terminateStructuredHost(fixture.key); };

  const result = await stopPipelineStageAgent({
    stageId: "build",
    attempt: 1,
    conversationId: "conversation_retired_alias",
    agentPath: fixture.path,
    paneId: null,
  });

  expect(result).toEqual({ outcome: "stopped" });
  expect(killed).toMatchObject([{ conversationId: fixture.conversationId, action: "kill" }]);
  setAgentRegistryForTests(null);
});

/** A queued receipt is what the runtime answers first; these cover what the
    close may conclude from it. */
function queuedKill() {
  killResult = { status: 202, body: { ok: true, structured: true, operationId: "kill-op-queued", receipt: { status: "queued" } } };
}

function confirmationProbes(overrides: Partial<Parameters<typeof stopPipelineStageAgent>[1]> = {}) {
  let clock = 0;
  return {
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    client: null,
    ...overrides,
  };
}

function statusClient(receipt: { status: string; reason?: string | null }): RuntimeHostClient {
  return {
    operationStatus: async (operationId: string) => ({ operationId, receipt: { ...receipt, at: "now" }, replayed: false }),
  } as unknown as RuntimeHostClient;
}

test("a queued kill with no evidence of termination is unconfirmed, never a clean stop (#670)", async () => {
  const fixture = hostedConversation();
  queuedKill();

  const result = await stopPipelineStageAgent(target(fixture.conversationId), confirmationProbes());

  expect(result).toEqual({
    outcome: "unconfirmed",
    operationId: "kill-op-queued",
    detail: "kill accepted as queued but termination was not confirmed",
  });
  expect(killed).toHaveLength(1);
  setAgentRegistryForTests(null);
});

test("a queued kill confirmed by the host leaving the registry is a stop (#670)", async () => {
  const fixture = hostedConversation();
  queuedKill();
  /* The runtime tears the host down while the close waits — exactly what the
     durable projection records after a delivered kill. */
  const probes = confirmationProbes();
  const result = await stopPipelineStageAgent(target(fixture.conversationId), {
    ...probes,
    sleep: async (ms: number) => {
      await probes.sleep(ms);
      fixture.registry.terminateStructuredHost(fixture.key);
    },
  });

  expect(result).toEqual({ outcome: "stopped" });
  setAgentRegistryForTests(null);
});

test("a delivered kill receipt without registry termination remains unconfirmed (#670)", async () => {
  const fixture = hostedConversation();
  queuedKill();

  const result = await stopPipelineStageAgent(
    target(fixture.conversationId),
    confirmationProbes({ client: statusClient({ status: "delivered" }) }),
  );

  expect(result).toEqual({ outcome: "unconfirmed", operationId: "kill-op-queued",
    detail: "kill accepted as queued but termination was not confirmed" });
  setAgentRegistryForTests(null);
});

test("a queued kill whose operation terminally failed leaves the host still running (#670)", async () => {
  const fixture = hostedConversation();
  queuedKill();

  const result = await stopPipelineStageAgent(
    target(fixture.conversationId),
    confirmationProbes({ client: statusClient({ status: "failed", reason: "host process did not exit" }) }),
  );

  expect(result).toEqual({ outcome: "failed", error: "host process did not exit" });
  setAgentRegistryForTests(null);
});

test.each(["idle-retirement-deferred", "structured host termination is unavailable"] as const)(
  "a proven no-effect idle stop (%s) gets a fresh operation at the same writer revision",
  async reason => {
    const fixture = hostedConversation();
    const { terminalIdleStopKey } = await import("./stageControlCustody");
    const recorded = { ...target(fixture.conversationId, fixture.path), launchId: fixture.launchId };
    const ownerKey = terminalIdleStopKey(recorded);
    const operationIds: string[] = [];
    let statusReads = 0;
    let sessionReads = 0;
    let activeTurn = false;
    const onlyIfIdle = { revision: 7, writerClaim: "fixture:writer" };
    const client = {
      readSession: async () => {
        sessionReads++;
        return { conversationId: fixture.conversationId, sessionKey: fixture.key, host: "hosted",
          turn: activeTurn ? "running" : "idle", activeTurnId: activeTurn ? "fixture-turn" : null,
          attentionIds: [], retirementBlocked: false, writerClaim: onlyIfIdle.writerClaim,
          artifactPath: fixture.path, revision: onlyIfIdle.revision };
      },
      operationStatus: async (operationId: string) => {
        statusReads++;
        return { operationId, receipt: { operationId, idempotencyKey: operationId, conversationId: fixture.conversationId,
          kind: "kill", origin: "system", originAuthenticated: true, status: "failed",
          reason, at: "fixture" }, replayed: false };
      },
    } as unknown as RuntimeHostClient;
    const action = async (request: { operationId?: string }) => {
      const operationId = request.operationId!;
      operationIds.push(operationId);
      if (operationIds.length === 1) return { status: 200, body: { ok: true, structured: true, operationId,
        receipt: { status: "failed", reason } } };
      fixture.registry.terminateStructuredHost(fixture.key);
      return { status: 200, body: { ok: true, structured: true, operationId, receipt: { status: "delivered" } } };
    };
    try {
      expect(await retirePipelineStageAgent(recorded, { operationId: ownerKey, client, action })).toEqual({ outcome: "deferred" });
      activeTurn = true;
      expect(await retirePipelineStageAgent(recorded, { operationId: ownerKey, client, action })).toEqual({ outcome: "deferred" });
      expect(operationIds).toHaveLength(1);
      expect(await defaultPipelinePorts().stageHostResident(recorded)).toBe(true);
      activeTurn = false;
      expect(await retirePipelineStageAgent(recorded, { operationId: ownerKey, client, action })).toEqual({ outcome: "stopped" });
      expect(statusReads).toBeGreaterThanOrEqual(2);
      expect(sessionReads).toBe(3);
      expect(operationIds).toHaveLength(2);
      expect(operationIds[0]).not.toBe(operationIds[1]);
      expect(await defaultPipelinePorts().stageHostResident(recorded)).toBe(false);
    } finally { setAgentRegistryForTests(null); }
});

test("queued stop confirmation gives each status read only its remaining budget", async () => {
  const fixture = hostedConversation();
  queuedKill();
  let clock = 0;
  const budgets: number[] = [];
  const client = {
    operationStatus: async (_id: string, options?: { timeoutMs?: number; signal?: AbortSignal }) => {
      expect(options?.signal?.aborted).toBe(false);
      const remaining = options?.timeoutMs ?? 2_800;
      budgets.push(remaining);
      clock += Math.min(600, remaining);
      return { receipt: { status: "queued" } };
    },
  } as unknown as RuntimeHostClient;
  try {
    const result = await stopPipelineStageAgent(target(fixture.conversationId), {
      client, budgetMs: 1_500, intervalMs: 250, now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    expect(result).toMatchObject({ outcome: "unconfirmed", operationId: "kill-op-queued" });
    expect(budgets).toEqual([1_500, 650]);
    expect(clock).toBe(1_500);
    expect(killed).toHaveLength(1);
  } finally { setAgentRegistryForTests(null); }
});

test("cancellation releases an unresponsive confirmation and keeps its accepted operation", async () => {
  const fixture = hostedConversation();
  queuedKill();
  const abort = new AbortController();
  let enter!: () => void, reply!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const pending = new Promise<void>(resolve => { reply = resolve; });
  let reads = 0, signal: AbortSignal | undefined;
  const client = {
    operationStatus: async (_id: string, options?: { signal?: AbortSignal }) => {
      reads++;
      signal = options?.signal;
      enter();
      await pending;
      return { receipt: { status: "queued" } };
    },
  } as unknown as RuntimeHostClient;
  const result = stopPipelineStageAgent(target(fixture.conversationId), { client, signal: abort.signal });
  try {
    await entered;
    abort.abort();
    expect(await result).toMatchObject({ outcome: "unconfirmed", operationId: "kill-op-queued" });
    expect(signal?.aborted).toBe(true);
    expect(reads).toBe(1);
    expect(killed).toHaveLength(1);
  } finally {
    reply();
    await result;
    setAgentRegistryForTests(null);
  }
});

test("a stage whose host is already gone reports not-running without dispatching a kill (#670)", async () => {
  /* Gone means the recorded process is gone too: a pid no machine hands out. */
  const dead = hostedConversation({ status: "dead", process: { pid: 2_000_000_123, startIdentity: "exited-host" } });
  expect(await defaultPipelinePorts().stopStageAgent(target(dead.conversationId))).toEqual({ outcome: "not-running" });

  /* A dead row over a process that still runs is an orphan, never "not running"
     (#2790). It has no stream for a kill command, so none is dispatched; the
     recorded-identity stop refuses here because this attempt names no launch. */
  const orphan = hostedConversation({ status: "dead" });
  expect(await defaultPipelinePorts().stopStageAgent(target(orphan.conversationId))).toMatchObject({
    outcome: "failed",
    error: expect.stringContaining("nothing was signalled"),
  });
  /* Retirement takes the same route: no idle evidence can come from a host
     whose stream is gone. */
  const { retirePipelineStageAgent } = await import("./engine");
  expect(await retirePipelineStageAgent(target(orphan.conversationId))).toMatchObject({
    outcome: "failed",
    error: expect.stringContaining("nothing was signalled"),
  });

  const unhosted = hostedConversation({ hosted: false });
  expect(await defaultPipelinePorts().stopStageAgent(target(unhosted.conversationId))).toEqual({ outcome: "not-running" });

  const unknown = hostedConversation();
  expect(await defaultPipelinePorts().stopStageAgent(target("conversation_missing"))).toEqual({ outcome: "not-running" });
  expect(await defaultPipelinePorts().stopStageAgent(target(null, path.join(sandbox, "never-seen.jsonl")))).toEqual({ outcome: "not-running" });
  expect(unknown.registry.conversation(unknown.conversationId as `conversation_${string}`)).not.toBeNull();

  expect(killed).toEqual([]);
  setAgentRegistryForTests(null);
});

test("a refused kill surfaces the still-running host instead of claiming a stop (#670)", async () => {
  const fixture = hostedConversation();
  killResult = { status: 503, body: { error: "structured runtime host is unavailable" } };

  expect(await defaultPipelinePorts().stopStageAgent(target(fixture.conversationId)))
    .toEqual({ outcome: "failed", error: "structured runtime host is unavailable" });

  killResult = { status: 200, body: { ok: false, outcome: "failed" } };
  expect(await defaultPipelinePorts().stopStageAgent(target(fixture.conversationId)))
    .toEqual({ outcome: "failed", error: "stage host kill was refused with status 200" });
  setAgentRegistryForTests(null);
});

/* #1501: the typed "no control channel" answer is the one refusal the stop
   may act on by itself, from the registry row's recorded identity — and only
   for an attempt affirmatively bound to that row through its launch receipt.
   The fixture row here names this test process without a boot epoch, so a
   bound attempt is refused by name and signals nothing; the full process cases
   run in stageHostGenerationClose.integration.test.ts. */
test("a typed no-channel answer enters the identity path, which refuses an incomplete row without a signal (#1501)", async () => {
  const fixture = hostedConversation();
  killResult = { status: 503, body: { error: "structured runtime host is unavailable", code: "runtime-host-unavailable" } };
  let signalled = 0;

  const result = await stopPipelineStageAgent({ ...target(fixture.conversationId), launchId: fixture.launchId }, {
    termination: { signal: () => { signalled += 1; } },
  });

  expect(result).toMatchObject({ outcome: "failed" });
  const error = (result as { error: string }).error;
  expect(error).toContain("boot epoch is unknown");
  expect(error).toContain("nothing was signalled");
  expect(error).toContain("no structured control channel");
  expect(signalled).toBe(0);
  expect(killed).toHaveLength(1);
  setAgentRegistryForTests(null);
});

test("an attempt with no launch identity, or a launch with no receipt, is unresolved ownership: no signal (#1501)", async () => {
  const fixture = hostedConversation();
  killResult = { status: 503, body: { error: "structured runtime host is unavailable", code: "runtime-host-unavailable" } };
  let signalled = 0;
  const termination = { signal: () => { signalled += 1; } };

  const unlaunched = await stopPipelineStageAgent(target(fixture.conversationId), { termination });
  expect(unlaunched).toMatchObject({ outcome: "failed" });
  expect((unlaunched as { error: string }).error).toContain("records no launch identity");

  const unreceipted = await stopPipelineStageAgent({ ...target(fixture.conversationId), launchId: "launch_never_recorded" }, { termination });
  expect(unreceipted).toMatchObject({ outcome: "failed" });
  expect((unreceipted as { error: string }).error).toContain("no launch receipt exists");

  expect(signalled).toBe(0);
  setAgentRegistryForTests(null);
});

test("an untyped refusal never enters the identity path (#1501)", async () => {
  const fixture = hostedConversation();
  killResult = { status: 503, body: { error: "structured runtime host is unavailable" } };
  let signalled = 0;

  const result = await stopPipelineStageAgent(target(fixture.conversationId), {
    termination: { signal: () => { signalled += 1; } },
  });

  expect(result).toEqual({ outcome: "failed", error: "structured runtime host is unavailable" });
  expect(signalled).toBe(0);
  setAgentRegistryForTests(null);
});

test("the residency probe reads host state without dispatching anything (#670)", async () => {
  const live = hostedConversation();
  const ports = defaultPipelinePorts();
  expect(await ports.stageHostResident(target(live.conversationId))).toBeTrue();

  /* What the tick trusts to retire an unconfirmed record: the host is gone. */
  live.registry.terminateStructuredHost(live.key);
  expect(await ports.stageHostResident(target(live.conversationId))).toBeFalse();
  expect(await ports.stageHostResident(target("conversation_never_seen"))).toBeFalse();
  expect(killed).toEqual([]);
  setAgentRegistryForTests(null);
});

test.each([true, false])("owned orphan retirement checks the recorded attempt authority (idle evidence required %s)", async requireIdleEvidence => {
  const pid = 2_000_000_124;
  const signals: number[] = [];
  let alive = true;
  const originalIdentity = procBackend.processIdentity.bind(procBackend), originalAlive = procBackend.pidAlive.bind(procBackend);
  const identity = (candidate: number) => candidate === pid ? alive ? "fixture-orphan-root" : null : originalIdentity(candidate);
  const living = (candidate: number) => candidate === pid ? alive : originalAlive(candidate);
  const identitySpy = spyOn(procBackend, "processIdentity").mockImplementation(identity);
  const aliveSpy = spyOn(procBackend, "pidAlive").mockImplementation(living);
  try {
    const processRef = captureProcessIdentity(pid);
    const fixture = hostedConversation({ status: "dead", process: processRef });
    const { retirePipelineStageAgent } = await import("./engine");
    const { terminalIdleStopKey } = await import("./stageControlCustody");
    const recorded = { ...target(fixture.conversationId, fixture.path), launchId: fixture.launchId };
    const result = await retirePipelineStageAgent(recorded, {
      operationId: terminalIdleStopKey(recorded),
      ...(requireIdleEvidence ? { requireIdleEvidence: true as const } : {}),
      termination: { processIdentity: identity, bootEpoch: () => processRef.bootEpoch ?? null, pidAlive: living,
        ppidMap: () => new Map(), processGroupId: () => null,
        signal: candidate => { signals.push(candidate); alive = false; }, sleep: async () => {}, terminateOwnedHost: async () => false,
        retireRegistryEntry: () => true },
    });
    expect(signals).toEqual(requireIdleEvidence ? [] : [pid]);
    expect(result.outcome).toBe(requireIdleEvidence ? "deferred" : "stopped");
    expect(killed).toEqual([]);
  } finally { identitySpy.mockRestore(); aliveSpy.mockRestore(); }
});

test("provider recovery authority survives the engine idle retirement helper", async () => {
  const fixture = hostedConversation();
  settleKill = () => { fixture.registry.terminateStructuredHost(fixture.key); };
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: null };
  const onlyIfIdle = { revision: 1, writerClaim: "fixture:1" };
  const client = { readSession: async () => ({ conversationId: fixture.conversationId, host: "hosted", turn: "idle", activeTurnId: null,
    attentionIds: [], retirementBlocked: false, revision: 1, writerClaim: onlyIfIdle.writerClaim, artifactPath: fixture.path }) } as unknown as RuntimeHostClient;
  const { retirePipelineStageAgent } = await import("./engine");
  expect(await retirePipelineStageAgent(target(fixture.conversationId, fixture.path), { client, providerRecovery, requireIdleEvidence: true })).toEqual({ outcome: "stopped" });
  expect(killed).toEqual([expect.objectContaining({ onlyIfIdle, providerRecovery })]);
});

test.each(["idle", "active", "changed owner", "changed launch", "queued", "unknown"] as const)(
  "strict retirement reads idle state and the recorded session before dispatch (%s)", async state => {
    const processIdentity = captureProcessIdentity(process.pid);
    const fixture = hostedConversation({ process: processIdentity });
    const { terminalIdleStopKey } = await import("./stageControlCustody");
    const recorded = { ...target(fixture.conversationId, fixture.path),
      launchId: state === "changed launch" ? "launch-unrelated" : fixture.launchId };
    const fence = { revision: 7, writerClaim: "fixture:writer" };
    const client = { readSession: async () => ({ conversationId: fixture.conversationId,
      sessionKey: { ...fixture.key, sessionId: state === "changed owner" ? "replacement" : fixture.key.sessionId },
      host: "hosted", turn: state === "active" ? "running" : state === "unknown" ? "unknown" : "idle",
      activeTurnId: state === "active" ? "turn-fixture" : null, attentionIds: [], retirementBlocked: state === "queued",
      artifactPath: fixture.path, ...fence }) } as unknown as RuntimeHostClient;
    const providerRecovery = { pipelineId: "pipeline-fixture", stageId: recorded.stageId, attempt: recorded.attempt,
      turnTs: 42, controlGeneration: null, launchId: recorded.launchId };
    let stops = 0;
    const originalIdentity = procBackend.processIdentity.bind(procBackend);
    const identity = spyOn(procBackend, "processIdentity").mockImplementation(pid =>
      pid === process.pid && stops ? "fixture-reused-pid" : originalIdentity(pid));
    try {
      const stop = () => retirePipelineStageAgent(recorded, { client, providerRecovery, requireIdleEvidence: true,
        operationId: terminalIdleStopKey(recorded), expectedSessionId: fixture.key.sessionId, action: async request => {
          expect(request).toMatchObject({ onlyIfIdle: fence, providerRecovery });
          stops++;
          fixture.registry.terminateStructuredHost(fixture.key);
          return { status: 200, body: { ok: true } };
        } });
      const result = await stop();
      if (state === "idle") {
        expect(result).toEqual({ outcome: "stopped" });
        expect(await stop()).toEqual({ outcome: "not-running" });
      } else {
        const detail = { active: "recorded host has an active turn or pending attention", "changed owner": "recorded host ownership changed",
          "changed launch": "recorded host launch ownership changed or could not be verified",
          queued: "recorded host has a queued or unsettled runtime operation", unknown: "recorded host idle state could not be verified" }[state];
        expect(result).toEqual({ outcome: "deferred", detail });
        expect(await defaultPipelinePorts().stageHostResident(recorded)).toBe(true);
      }
      expect(stops).toBe(state === "idle" ? 1 : 0);
      expect(killed).toEqual([]);
    } finally { identity.mockRestore(); setAgentRegistryForTests(null); }
  },
);

test.each(["live", "unknown", "live with a different retained waiter"] as const)(
  "a terminal row retains its stop ID while the original process is %s", async state => {
  const processIdentity = captureProcessIdentity(process.pid);
  const exitProcess = state === "live with a different retained waiter" ? captureProcessIdentity(2_000_000_124) : processIdentity;
  const fixture = hostedConversation({ process: processIdentity, exitProcess });
  const recorded = { ...target(fixture.conversationId, fixture.path), launchId: fixture.launchId };
  const { readIdleStop, terminalIdleStopKey } = await import("./stageControlCustody");
  const operationId = terminalIdleStopKey(recorded);
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: recorded.stageId, attempt: recorded.attempt,
    turnTs: 42, controlGeneration: null, launchId: fixture.launchId };
  const client = { readSession: async () => ({ conversationId: fixture.conversationId, sessionKey: fixture.key,
    host: "hosted", turn: "idle", activeTurnId: null, attentionIds: [], retirementBlocked: false,
    artifactPath: fixture.path, writerClaim: "fixture:writer", revision: 7 }),
  } as unknown as RuntimeHostClient;
  let dispatches = 0;
  let observedIdentity = processIdentity.startIdentity;
  const originalIdentity = procBackend.processIdentity.bind(procBackend);
  const identity = spyOn(procBackend, "processIdentity").mockImplementation(pid => pid === process.pid ? observedIdentity : originalIdentity(pid));
  try {
    const stop = () => retirePipelineStageAgent(recorded, confirmationProbes({ client, providerRecovery, operationId,
      expectedSessionId: fixture.key.sessionId, requireIdleEvidence: true, budgetMs: 10_000,
      intervalMs: 1_000, action: async request => {
        dispatches++;
        fixture.registry.terminateStructuredHost(fixture.key);
        if (state === "unknown") observedIdentity = null;
        return { status: 202, body: { ok: true, operationId: request.operationId, receipt: { status: "queued" } } };
      } }));
    const result = await stop();
    expect(result).toMatchObject({ outcome: "unconfirmed", operationId: expect.stringMatching(/^pipeline-stop-/),
      detail: "recorded host process exit could not be verified" });
    const binding = await readIdleStop(operationId);
    expect(result).toHaveProperty("operationId", binding?.operationId);
    expect(binding?.stopIdentities).toContainEqual(processIdentity);
    const entry = fixture.registry.hostEntry(fixture.key);
    expect(entry).toMatchObject({ status: "dead", structuredHost: null, hostExitProcess: exitProcess });

    setAgentRegistryForTests(new AgentRegistry(fixture.registry.filename, undefined, undefined, { sqliteMode: "off" }));
    expect(await stop()).toMatchObject({ outcome: "unconfirmed", operationId: binding?.operationId });
    // The same PID now belongs to a different process. The recorded host exited.
    observedIdentity = "fixture-reused-pid";
    expect(await stop()).toEqual({ outcome: "not-running" });
    expect(dispatches).toBe(1);
    expect(killed).toEqual([]);
  } finally { identity.mockRestore(); setAgentRegistryForTests(null); }
});


test("provider recovery authority cannot select an unconditional engine stop", async () => {
  const fixture = hostedConversation();
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: null };
  expect(await stopPipelineStageAgent(target(fixture.conversationId, fixture.path), { providerRecovery })).toEqual({ outcome: "deferred" });
  expect(killed).toEqual([]);
});

test("runtime-switch handoff forwards its stable owned stop identity to the kill control", async () => {
  const fixture = hostedConversation();
  settleKill = () => { fixture.registry.terminateStructuredHost(fixture.key); };
  killResult = { status: 200, body: { ok: true, operationId: "switch-owned-stop", receipt: { status: "delivered" } } };
  expect(await defaultPipelinePorts().stopStageAgent(target(fixture.conversationId), { operationId: "switch-owned-stop" })).toEqual({ outcome: "stopped" });
  expect(killed[0]).toMatchObject({ operationId: "switch-owned-stop", conversationId: fixture.conversationId });
  setAgentRegistryForTests(null);
});
