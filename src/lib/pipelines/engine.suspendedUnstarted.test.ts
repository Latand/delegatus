import { afterEach } from "bun:test";
import { agentRegistry } from "@/lib/agent/registry";
import { beginLegacySpawnFixture, structuredHostFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity, processIdentityMayRun } from "@/lib/processIdentity";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { RuntimeJournal } from "@/runtime-host/journal";
import { PIPELINE_CONTROLLER_MAX_JOBS } from "./controllerJobs";
import { pipelineStopReadLanes, runControllerStopReadLane, settlePipelineStopReadLanes } from "./controllerStopRead";
import { create, defaultPipelinePorts, engineModule, expect, fs, harness, loadPipelines, patchPipeline, path, savePipelines, test, tickPipelines } from "./engine.fixture";

/* Issue #4789: the usage guard suspends an attempt whose launch reserved its
   ids and never reached a provider. The registry, the runtime journal and the
   withdrawal are the real ones, and so are the host stop and the rebinding of
   the attempt; only the account readings are the test's. */

const REFUSAL = "the reserved launch was refused before host setup";
const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

type Launch = "failed" | "starting" | "starting-orphaned" | "staged-orphaned";
/** What the exited Viewer left of a launch it had already staged. */
type StagedCut = { hostPid?: number; claimed?: boolean; custody?: boolean };

let lateHosts = 0;
const lateSessionId = () => `00000000-0000-4000-8000-${String(++lateHosts).padStart(12, "0")}`;

async function reserveInExitedViewer(cwd: string, staged?: StagedCut): Promise<{ launchId: string; conversationId: string }> {
  const child = Bun.spawn([process.execPath, "-e", `
    const { agentRegistry } = await import("./src/lib/agent/registry.ts");
    const { beginLegacySpawnFixture } = await import("./src/lib/agent/registryTestFixtures.ts");
    const { receipt } = beginLegacySpawnFixture(agentRegistry(), { engine: "codex", cwd: process.env.LLV_TEST_CWD, transport: "structured" });
    if (process.env.LLV_TEST_STAGED) {
      const { captureProcessIdentity } = await import("./src/lib/processIdentity.ts");
      const cut = JSON.parse(process.env.LLV_TEST_STAGED);
      const registry = agentRegistry(), owner = receipt.admissionOwner;
      const host = cut.hostPid ? null : Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
      if (cut.custody !== false) {
        registry.beginStructuredHostSetup(receipt.launchId, owner, Date.now());
        registry.recordStructuredHostSetup(receipt.launchId, owner);
        registry.recordStructuredHostSetup(receipt.launchId, owner, captureProcessIdentity(cut.hostPid ?? host.pid));
      }
      // The staging write of the spawn layer: unhosted, with no host process yet.
      const key = { engine: "codex", sessionId: process.env.LLV_TEST_SESSION };
      const settled = registry.stageStructuredSpawn(receipt.launchId, { key, artifactPath: process.env.LLV_TEST_CWD + "/" + key.sessionId + ".jsonl",
        cwd: process.env.LLV_TEST_CWD, accountId: "account-a", status: "unhosted", host: null,
        structuredHost: { kind: "codex-app-server", endpoint: "stdio:pending", process: null, eventCursor: 0, protocolVersion: null,
          writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
        claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
      if (settled.kind !== "settled") throw Error("staging refused");
      if (cut.claimed && !registry.claimStructuredHost(key, owner, { allowUnhosted: true })) throw Error("claim refused");
      if (host) { host.kill("SIGKILL"); await host.exited; }
    }
    console.log(JSON.stringify({ launchId: receipt.launchId, conversationId: receipt.conversationId }));
    process.exit(0);
  `], { env: { ...process.env, LLV_TEST_CWD: cwd, LLV_TEST_SESSION: lateSessionId(), ...(staged ? { LLV_TEST_STAGED: JSON.stringify(staged) } : {}) }, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(30_000) });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assertStateChildSuccess(code, stderr);
  return JSON.parse(stdout.trim());
}

async function fixture(launch: Launch = "failed", cut: StagedCut = {}) {
  const h = harness();
  const registry = agentRegistry();
  const directory = fs.mkdtempSync(path.join(process.env.LLV_STATE_DIR!, "unstarted-"));
  const journalFile = path.join(directory, "runtime.sqlite");
  const journal = new RuntimeJournal(journalFile, { structuredHosts: true, now: () => Date.parse(h.ports.now()) });
  let reachable = true;
  const reads: string[] = [];
  const read = <T>(name: string, value: () => T) => async () => {
    reads.push(name);
    if (!reachable) throw new Error("runtime host is unavailable");
    return value();
  };
  const client = {
    operationStatus: (id: string) => read("operation", () => journal.operationResult(id))(),
    readSession: (identity: Parameters<RuntimeJournal["readSession"]>[0]) => read("session", () => journal.readSession(identity))(),
    launchDispatchEvidence: (...ids: Parameters<RuntimeJournal["launchDispatchEvidence"]>) =>
      read("dispatch", () => journal.launchDispatchEvidence(...ids))(),
    producerCursor: async () => 0,
    appendSessionFenced: async () => { throw new Error("nothing may be appended for an unstarted launch"); },
  } as unknown as RuntimeHostClient;
  const scopeStops: string[] = [];
  const production = () => defaultPipelinePorts({ spawnRecoveryClient: () => client,
    termination: { stopScope: async (scope, options) => { options.authorize(); scopeStops.push(scope.unit); } } });
  Object.assign(h.ports, {
    spawnReceipt: (id: string) => production().spawnReceipt(id),
    suspendedLaunchRefusal: (...args: unknown[]) => (production() as unknown as Record<string, (...input: unknown[]) => unknown>)
      .suspendedLaunchRefusal!(...args),
    invalidateProviderContinuation: (id: string, owner: Parameters<typeof engineModule.invalidateProviderContinuation>[2]) =>
      engineModule.invalidateProviderContinuation(id, client, owner),
    conversationRegistered: (id: string) => production().conversationRegistered!(id),
    conversationDeliveryOutstanding: (id: string) => production().conversationDeliveryOutstanding!(id),
    firstMessageDelivery: (id: string) => production().firstMessageDelivery!(id),
    transcriptPresent: (pathname: string) => production().transcriptPresent!(pathname),
    stageHostTreeStillRunning: (ids: readonly string[]) => production().stageHostTreeStillRunning!(ids),
    stageHostResident: (target: Parameters<typeof h.ports.stageHostResident>[0], scope?: boolean) => production().stageHostResident(target, scope),
    stopStageAgent: (...args: Parameters<typeof h.ports.stopStageAgent>) => production().stopStageAgent(...args),
    // Every pass copies the registered generation into the attempt.
    pathForConversation: (id: string) => production().pathForConversation(id),
    claimSpawnRetry: (id: string, claimId: string) => production().claimSpawnRetry(id, claimId),
    conversationGeneration: (id: string) => production().conversationGeneration!(id),
    scheduleTick: () => {},
  });
  // The guard's own readings: account A is spent, account B has room.
  const exhausted = new Set<string>();
  h.ports.allowedAccountIds = () => ["account-a", "account-b"];
  h.ports.accountExhausted = (_engine, id) => exhausted.has(id);
  h.ports.resolveProjectSpawn = (engine, request) => {
    const accountId = [request.requestedId ?? null, "account-a", "account-b"].find(id =>
      id && !exhausted.has(id) && !request.unavailableIds?.includes(id) && (!request.requestedId || id === request.requestedId));
    return accountId ? { kind: "available", account: { engine, accountId, kind: "managed", home: directory, transcriptRoot: directory, env: { NODE_ENV: "test" } } }
      : { kind: "exhausted", resetsAt: null, allowedAccountIds: ["account-a", "account-b"] };
  };
  h.ports.roleLookup = () => ({ engine: "codex", model: "gpt-6-astra", effort: "medium", promptScaffold: "Build" });
  const spawn = h.ports.spawnAgent;
  let reserved: { launchId: string; conversationId: string } | null = null;
  h.ports.spawnAgent = async (input, onReserved) => {
    if (reserved) return { ...await spawn(input, onReserved), accountId: input.requestedAccountId ?? "account-b", paneId: null };
    if (launch === "starting-orphaned") reserved = await reserveInExitedViewer(directory);
    else if (launch === "staged-orphaned") {
      reserved = await reserveInExitedViewer(directory, cut);
      // Admission filed its placeholder; no host was ever registered for it.
      journal.append({ scope: { type: "session", id: reserved.conversationId }, kind: "session-status",
        payload: { conversationId: reserved.conversationId, sessionKey: { engine: "codex", sessionId: reserved.conversationId },
          hostKind: "codex-app-server", host: "registering", turn: "unknown" } });
    }
    else {
      const { receipt } = beginLegacySpawnFixture(registry, { engine: "codex", cwd: directory, transport: "structured" });
      reserved = { launchId: receipt.launchId, conversationId: receipt.conversationId };
    }
    await onReserved({ ...reserved, accountId: "account-a" });
    if (launch === "failed") registry.failSpawn(reserved.launchId, REFUSAL);
    exhausted.add("account-a");
    throw new Error(REFUSAL);
  };
  const lane = await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null }] as never);
  const row = () => loadPipelines().find(item => item.id === lane.id)!;
  for (let pass = 0; pass < 4 && !reserved; pass++) await tickPipelines([], h.ports);
  const ids = reserved!;
  const attempts = () => row().runs[0]!.attempts;
  // The incident's shape: parked while activating, two ids and nothing else.
  expect(row()).toMatchObject({ state: "needs_decision", cursor: { state: "spawning" } });
  expect(attempts()).toMatchObject([{ ...ids, state: "needs_decision", agentPath: null, sessionId: null, paneId: null, verdict: null }]);
  if (launch === "staged-orphaned") {
    expect(registry.spawnReceipt(ids.launchId)).toMatchObject({ state: "path-pending" });
    expect(registry.conversation(ids.conversationId as never)?.generations).toHaveLength(1);
  } else expect(registry.conversation(ids.conversationId as never)).toBeNull();
  let closed = false;
  const closeJournal = () => { if (!closed) journal.close(); closed = true; };
  disposers.push(() => { closeJournal(); savePipelines([]); fs.rmSync(directory, { recursive: true, force: true }); });
  const tick = async (times = 1) => { for (let n = 0; n < times; n++) await tickPipelines([], h.ports); };
  return { h, registry, journal, journalFile, closeJournal, directory, reads, row, attempts, tick, scopeStops, ...ids,
    messageId: `spawn_message_${ids.launchId}`,
    reach: (value: boolean) => { reachable = value; },
    expireWait: () => h.advanceWallClock(61_000),
    /** Agents started for the lane after the refused launch. */
    started: () => h.spawnInputs.length,
    retry: () => patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: attempts().at(-1)!.n }, h.ports),
    close: () => patchPipeline(lane.id, { action: "close" }, h.ports),
    override: (account: string) => patchPipeline(lane.id, { action: "override-stage", stageId: "build", account }, h.ports) };
}

test.each([null, "account-b"])("an attempt suspended before any provider session gets a fresh attempt by itself (configured account %s)", async account => {
  const f = await fixture();
  if (account) expect((await f.override(account)).error).toBeUndefined();
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[0]).toMatchObject({ state: "failed", launchId: f.launchId });
  expect(f.attempts()[1]).toMatchObject({ state: "running", accountId: "account-b", restartContext: { previousAttempt: 1, transcriptPath: null } });
  expect(f.row()).toMatchObject({ state: "running", cursor: { state: "running" } });
  expect(f.started()).toBe(1);
});

test.each(["", "; retry-stage after confirming delivery settlement"])("a lane stuck before the update recovers on the next pass (parked with%s)", async suffix => {
  const f = await fixture();
  const lane = f.row();
  // What the earlier controller left: a confirmed stop, and after a retry its spent deadline.
  const detail = "the stage account reached its usage or paid-credit guard; host stopped, waiting to withdraw queued continuation: Error: provider withdrawal cannot prove session authority";
  lane.runs[0]!.attempts[0]!.suspension = { reason: "account", detail: "the stage account reached its usage or paid-credit guard",
    requestedAt: "1970-01-01T00:00:01.000Z", stoppedAt: "1970-01-01T00:00:02.000Z" };
  lane.stateDetail = detail + suffix;
  if (suffix) lane.runs[0]!.attempts[0]!.error = detail + suffix;
  savePipelines([lane]);
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[1]).toMatchObject({ state: "running", accountId: "account-b" });
  expect(f.started()).toBe(1);
});

test.each(["the next pass", "retry-stage"])("a lane whose retry-stage the earlier controller refused recovers on %s", async way => {
  const f = await fixture();
  earlierLaunch(f, true);
  const lane = f.row(), attempt = lane.runs[0]!.attempts[0]!;
  // The refusal that controller stored while its Viewer still owned the launch.
  const refusal = `stage launch recovery cannot prove no dispatch began: a reserved receipt is not recorded on the attempt as safely retired; reconcile original operation spawn_message_${f.launchId} (failed: ${REFUSAL})`;
  attempt.suspension = { reason: "account", detail: "the stage account reached its usage or paid-credit guard",
    requestedAt: "1970-01-01T00:00:01.000Z", stoppedAt: "1970-01-01T00:00:02.000Z" };
  Object.assign(attempt, { error: refusal, spawnCalls: 1 });
  lane.stateDetail = refusal;
  savePipelines([lane]);
  if (way === "retry-stage") {
    expect((await f.retry()).error).toBeUndefined();
    expect(f.row().stateDetail ?? "").not.toContain("cannot prove no dispatch began");
  }
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[1]).toMatchObject({ state: "running", accountId: "account-b" });
  expect(f.started()).toBe(1);
});

test("a lane whose refused retry left its error still parks while its launch is unproven", async () => {
  const f = await fixture("starting");
  const lane = f.row();
  lane.runs[0]!.attempts[0]!.suspension = { reason: "account", detail: "the stage account reached its usage or paid-credit guard", requestedAt: f.h.ports.now() };
  lane.stateDetail = lane.runs[0]!.attempts[0]!.error = "stage launch recovery cannot prove no dispatch began: the original launch still has an admission owner; original launch retained";
  savePipelines([lane]);
  await expectPark(f, "its launch is still being admitted by a running Viewer");
});

/** Holds for an unproven launch: it waits, then parks with the reason and the way out. */
async function expectPark(f: Awaited<ReturnType<typeof fixture>>, reason: string, wayOut = "retry-stage starts a fresh attempt once nothing recorded of this launch can still run") {
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  expect(f.row().stateDetail).toContain(reason);
  f.expireWait();
  await f.tick(2);
  expect(f.row()).toMatchObject({ state: "needs_decision", cursor: { state: "pending" } });
  expect(f.row().stateDetail).toContain(`it is unproven that its launch ${f.launchId} never started: ${reason}; ${wayOut}`);
  expect(f.attempts()).toHaveLength(1);
  expect(f.started()).toBe(0);
}

const session = (f: Awaited<ReturnType<typeof fixture>>, payload: Record<string, unknown>) => f.journal.append({
  scope: { type: "session", id: f.conversationId }, kind: "session-status",
  payload: { conversationId: f.conversationId, sessionKey: { engine: "codex", sessionId: f.conversationId },
    hostKind: "codex-app-server", host: "dead", turn: "idle", ...payload } });

test("no session and another owner's session are told apart, and only the first is replaced", async () => {
  const f = await fixture();
  // The launch's own admission placeholder is no session of an agent.
  session(f, { host: "registering", turn: "unknown" });
  session(f, { sessionKey: { engine: "codex", sessionId: "another-session" }, artifactPath: "/codex/another.jsonl" });
  const wayOut = "no retry can replace this attempt, so close the lane and start a new one";
  await expectPark(f, "the runtime session of its conversation belongs to another owner", wayOut);
  expect((await f.retry()).error).toBeUndefined();
  f.expireWait();
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  expect(f.row().stateDetail).toContain(wayOut);
  expect(f.started()).toBe(0);
});

test("the launch's own admission placeholder does not hold the replacement", async () => {
  const f = await fixture();
  session(f, { host: "registering", turn: "unknown" });
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("the withdrawal names which of the two refusals it met", async () => {
  const f = await fixture();
  const withdraw = (artifactPath: string | null) => f.h.ports.invalidateProviderContinuation!(f.conversationId, { key: "fixture-withdrawal", artifactPath });
  await expect(withdraw("/codex/mine.jsonl")).rejects.toThrow("cannot prove session authority: no session exists for this conversation");
  session(f, { host: "registering", turn: "unknown" });
  await expect(withdraw("/codex/mine.jsonl")).rejects.toThrow("cannot prove session authority: its session is only the placeholder its launch filed");
  session(f, { sessionKey: { engine: "codex", sessionId: "another-session" }, artifactPath: "/codex/another.jsonl" });
  await expect(withdraw("/codex/mine.jsonl")).rejects.toThrow("cannot prove session authority: the session belongs to another owner");
  await expect(withdraw(null)).rejects.toThrow("cannot prove session authority: the attempt recorded no transcript");
});

test("a launch a running Viewer still admits is never doubled; it is replaced once it ends unstarted", async () => {
  const f = await fixture("starting");
  const parked = "its launch is still being admitted by a running Viewer";
  await expectPark(f, parked);
  // An explicit retry does not outrank a launch that can still start.
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  expect(f.row().stateDetail).toContain(parked);
  expect(f.registry.spawnReceipt(f.launchId)!.state).toBe("starting");
  f.registry.failSpawn(f.launchId, REFUSAL);
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("a reservation whose Viewer exited is ended before its replacement, and can stage nothing afterwards", async () => {
  const f = await fixture("starting-orphaned");
  expect(f.registry.spawnReceipt(f.launchId)!.state).toBe("starting");
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
  expect(f.registry.spawnReceipt(f.launchId)).toMatchObject({ state: "failed", key: null });
  expect(stage(f)).toMatchObject({ kind: "conflict" });
  expect(f.registry.conversation(f.conversationId as never)).toBeNull();
});

/** The late host's own registration, as the spawn layer writes it. */
function stage(f: Awaited<ReturnType<typeof fixture>>, host: ReturnType<typeof captureProcessIdentity> | null = captureProcessIdentity(process.pid), cwd = f.directory, scope?: string) {
  const lateKey = { engine: "codex" as const, sessionId: lateSessionId() };
  return f.registry.stageStructuredSpawn(f.launchId, { key: lateKey, artifactPath: path.join(f.directory, `${lateKey.sessionId}.jsonl`),
    cwd, accountId: "account-a", status: "idle", host: null,
    structuredHost: { ...structuredHostFixture(host, "codex-app-server"), ...(scope ? { scope: { unit: scope, bootEpoch: host!.bootEpoch! } } : {}) },
    claimEpoch: 1, claimOwner: null, pendingAction: null });
}

/** A host process this test started, stopped by its own handle only. */
async function liveHost() {
  const child = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const end = async () => { child.kill("SIGKILL"); await child.exited; };
  disposers.push(() => child.kill("SIGKILL"));
  return { identity: captureProcessIdentity(child.pid), end };
}

test("a host that registers late keeps the attempt until it is stopped and its launch has ended", async () => {
  const f = await fixture("starting");
  await f.tick();
  const host = await liveHost();
  const { admissionOwner } = f.registry.spawnReceipt(f.launchId)!;
  f.registry.beginStructuredHostSetup(f.launchId, admissionOwner!, Date.parse(f.h.ports.now()));
  f.registry.recordStructuredHostSetup(f.launchId, admissionOwner!);
  f.registry.recordStructuredHostSetup(f.launchId, admissionOwner!, host.identity);
  expect(stage(f, host.identity)).toMatchObject({ kind: "settled" });
  // Asked directly, neither the controller nor an explicit retry may pass it over.
  for (const released of [false, true]) expect(await f.h.ports.suspendedLaunchRefusal!(f.launchId, f.conversationId, released))
    .toContain("its launch is still being admitted by a running Viewer");
  const stop = f.h.ports.stopStageAgent;
  f.h.ports.stopStageAgent = async (_target, options) => ({ outcome: "unconfirmed", operationId: options!.operationId!, detail: "late host still runs" });
  await f.tick(2);
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  expect(f.row().stateDetail).toContain("late host still runs");
  expect(f.started()).toBe(0);
  // Stopped, but the Viewer that admitted the launch has not ended it yet.
  await host.end();
  f.h.ports.stopStageAgent = stop;
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  expect(f.attempts()[0]!.agentPath).not.toBeNull();
  expect(f.row().stateDetail).toContain("its launch is still being admitted by a running Viewer");
  f.registry.failStructuredSpawn(f.launchId, "the late host was stopped");
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[1]).toMatchObject({ state: "running", restartContext: { previousAttempt: 1, transcriptPath: null } });
  expect(f.started()).toBe(1);
});

test.each([false, true])("a launch whose Viewer exited between staging and host registration is replaced by itself (writer claimed: %s)", async claimed => {
  const f = await fixture("staged-orphaned", { claimed });
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[1]).toMatchObject({ state: "running", accountId: "account-b", restartContext: { previousAttempt: 1, transcriptPath: null } });
  expect(f.started()).toBe(1);
  expect(f.registry.spawnReceipt(f.launchId)).toMatchObject({ state: "failed" });
  // The ended launch can neither stage again nor send its first message.
  expect(stage(f)).toMatchObject({ kind: "conflict" });
});

test("a session the exited Viewer left as hosted does not hold a staged launch whose host is gone", async () => {
  const f = await fixture("staged-orphaned");
  const { key, artifactPath } = f.registry.spawnReceipt(f.launchId)!;
  session(f, { sessionKey: key, artifactPath, host: "hosted", writerClaim: "exited-viewer" });
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("a staged launch parked by the earlier controller recovers on the next pass", async () => {
  const f = await fixture("staged-orphaned");
  const lane = f.row(), attempt = lane.runs[0]!.attempts[0]!;
  const detail = "the stage account reached its usage or paid-credit guard; host stopped, waiting to withdraw queued continuation: Error: provider withdrawal cannot prove session authority: the session belongs to another owner; retry-stage after confirming delivery settlement";
  Object.assign(attempt, f.h.ports.conversationGeneration!(f.conversationId), { error: detail });
  attempt.suspension = { reason: "account", detail: "the stage account reached its usage or paid-credit guard",
    requestedAt: "1970-01-01T00:00:01.000Z", stoppedAt: "1970-01-01T00:00:02.000Z" };
  lane.stateDetail = detail;
  savePipelines([lane]);
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("a staged launch whose recorded host still runs is never doubled, and recovers once it is gone", async () => {
  const host = await liveHost();
  const f = await fixture("staged-orphaned", { hostPid: host.identity.pid });
  await expectPark(f, "a host process of its launch may still run");
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  await host.end();
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("a staged launch without a host record parks, and the retry-stage it names clears it", async () => {
  const f = await fixture("staged-orphaned", { custody: false });
  await expectPark(f, "the cleanup of its launch's host processes is unconfirmed");
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("a staged launch whose transcript records a turn is not replaced as unstarted", async () => {
  const f = await fixture("staged-orphaned");
  const at = new Date(Date.parse(f.h.ports.now())).toISOString();
  fs.writeFileSync(f.registry.spawnReceipt(f.launchId)!.artifactPath!, [
    { timestamp: at, type: "session_meta", payload: { id: "stage" } },
    { timestamp: at, type: "event_msg", payload: { type: "task_started" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  await expectPark(f, "the transcript of its launch does not show that no agent worked");
});

test("a staged launch whose conversation carries another owner's session is refused before and after retry-stage", async () => {
  const f = await fixture("staged-orphaned");
  session(f, { sessionKey: { engine: "codex", sessionId: "another-session" }, artifactPath: "/codex/another.jsonl" });
  const wayOut = "no retry can replace this attempt, so close the lane and start a new one";
  await expectPark(f, "the runtime session of its conversation belongs to another owner", wayOut);
  expect((await f.retry()).error).toBeUndefined();
  f.expireWait();
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  expect(f.started()).toBe(0);
});

test("a receipt that changes while the journal is read wins over the finished check", async () => {
  const f = await fixture("starting-orphaned");
  const read = f.journal.readSession.bind(f.journal);
  let staged = false;
  f.journal.readSession = identity => {
    const found = read(identity);
    if (!staged) { staged = true; expect(stage(f, null)).toMatchObject({ kind: "settled" }); }
    return found;
  };
  expect(await f.h.ports.suspendedLaunchRefusal!(f.launchId, f.conversationId, false)).toContain("its launch recorded a session identity or a transcript while it was checked");
  expect(staged).toBe(true);
  expect(f.registry.spawnReceipt(f.launchId)!.state).not.toBe("failed");
});

test("a turn in the journal holds the replacement until an explicit retry finds it settled", async () => {
  const f = await fixture();
  f.journal.append({ scope: { type: "session", id: f.conversationId }, kind: "turn-started", payload: { conversationId: f.conversationId, turnId: "seen-turn" } });
  await expectPark(f, "a host of its launch may still run");
  expect((await f.retry()).error).toBeUndefined();
  expect(f.attempts()).toHaveLength(1);
  session(f, { activeTurnId: null });
  // The stopped turn stays evidence: only the retry above releases it.
  expect(await f.h.ports.suspendedLaunchRefusal!(f.launchId, f.conversationId, false)).toBe("the runtime journal has a message or a turn of its launch");
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("a first message still on its way is never outrun, not even by an explicit retry", async () => {
  const f = await fixture();
  session(f, { host: "hosted", provenance: "structured", capabilities: { steer: true, structuredAttention: true } });
  f.journal.executeOperation({ kind: "send", operationId: f.messageId, idempotencyKey: `spawn_${f.launchId}`,
    conversationId: f.conversationId, text: "Build", policy: "queue" });
  session(f, { host: "dead" });
  await expectPark(f, "its first message is still on its way");
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  f.journal.transitionOperation(f.messageId, "failed", { reason: "no host took it" });
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("an unreadable journal proves nothing, and the parked lane goes on once it answers", async () => {
  const f = await fixture();
  f.reach(false);
  await expectPark(f, "the runtime journal could not be read (Error: runtime host is unavailable)");
  expect((await f.retry()).error).toBeUndefined();
  expect(f.attempts()).toHaveLength(1);
  f.reach(true);
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("a missing launch receipt parks, and the retry-stage it names clears it", async () => {
  const f = await fixture();
  const lane = f.row();
  const lost = "launch-lost";
  lane.runs[0]!.attempts[0]!.launchId = lost;
  savePipelines([lane]);
  await expectPark({ ...f, launchId: lost }, "its launch receipt is missing");
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[1]).toMatchObject({ state: "running", accountId: "account-b" });
  expect(f.started()).toBe(1);
});

/** An earlier launch of the same attempt: retired on its record, or known only
 * from the registry's history of the attempt's requests. */
function earlierLaunch(f: Awaited<ReturnType<typeof fixture>>, retired: boolean, host?: ReturnType<typeof captureProcessIdentity>, scope?: string) {
  const lane = f.row(), attempt = lane.runs[0]!.attempts[0]!;
  const { receipt } = beginLegacySpawnFixture(f.registry, { engine: "codex", cwd: lane.worktreeDir, transport: "structured",
    clientAttemptId: `pipeline_${lane.id}_build_1`,
    memberships: [{ kind: "pipeline", containerId: lane.id, role: attempt.effectiveRole.roleId ?? "agent", slot: "build:1", stageId: "build",
      stageOrder: 0, round: 1, parentConversationId: null }] });
  if (host) {
    f.registry.beginStructuredHostSetup(receipt.launchId, receipt.admissionOwner!, Date.parse(f.h.ports.now()));
    f.registry.recordStructuredHostSetup(receipt.launchId, receipt.admissionOwner!);
    f.registry.recordStructuredHostSetup(receipt.launchId, receipt.admissionOwner!, host);
    expect(stage({ ...f, launchId: receipt.launchId }, host, lane.worktreeDir, scope)).toMatchObject({ kind: "settled" });
    // The refused launch keeps the row of the host whose release was not confirmed.
    f.registry.failStructuredSpawn(receipt.launchId, REFUSAL, { retainRegisteredHost: true });
  } else f.registry.failSpawn(receipt.launchId, REFUSAL);
  if (retired) attempt.retiredLaunches = [{ launchId: receipt.launchId, conversationId: receipt.conversationId, error: REFUSAL, retiredAt: f.h.ports.now() }];
  savePipelines([lane]);
  return receipt;
}

test.each([[true, "retired"], [false, "known from the request history"]] as const)("an earlier launch's live host blocks the replacement and retry-stage until it is gone (%#: %s)", async retired => {
  const f = await fixture();
  const host = await liveHost();
  const { launchId } = earlierLaunch(f, retired, host.identity);
  const stop = f.h.ports.stopStageAgent;
  const stops: Array<string | null | undefined> = [];
  f.h.ports.stopStageAgent = async (target, options) => {
    stops.push(target.launchId);
    return target.launchId === launchId ? { outcome: "failed", error: "release not confirmed" } : stop(target, options);
  };
  const park = async () => {
    await f.tick(2);
    f.expireWait();
    await f.tick(2);
    expect(f.attempts()).toHaveLength(1);
    expect(f.row()).toMatchObject({ state: "needs_decision" });
    expect(f.row().stateDetail).toContain(`an earlier launch ${launchId} of the attempt is not proven over: `);
    expect(f.started()).toBe(0);
  };
  await park();
  expect(stops).toContain(launchId);
  // A stop that answers without ending the recorded process proves nothing either.
  f.h.ports.stopStageAgent = async () => ({ outcome: "not-running" });
  expect((await f.retry()).error).toBeUndefined();
  await park();
  expect(f.row().stateDetail).toContain("a host process of its launch may still run");
  await host.end();
  f.h.ports.stopStageAgent = stop;
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("an earlier launch's live host is stopped by its recorded identity before the replacement starts", async () => {
  const f = await fixture();
  const host = await liveHost();
  earlierLaunch(f, true, host.identity);
  await f.tick(4);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
  expect(processIdentityMayRun(host.identity)).toBe(false);
});

test.each(["this lane", "another owner"])("an earlier launch's live scoped host retired under the retry claim of %s", async owner => {
  const f = await fixture();
  const host = await liveHost();
  const unit = "delegatus-agent-retired-fixture.scope";
  const { launchId } = earlierLaunch(f, true, host.identity, unit);
  const own = `${f.row().id}:build:${launchId}`;
  expect(await f.h.ports.claimSpawnRetry(launchId, owner === "this lane" ? own : "another-owner")).toBe("claimed");
  if (owner === "this lane") {
    await f.tick(4);
    expect(processIdentityMayRun(host.identity)).toBe(false);
    expect(f.scopeStops).toEqual([unit]);
    expect(f.attempts()).toHaveLength(2);
    expect(f.started()).toBe(1);
    return;
  }
  await f.tick(2);
  f.expireWait();
  await f.tick(2);
  expect(f.row()).toMatchObject({ state: "needs_decision" });
  expect(f.row().stateDetail).toContain("the stage launch no longer owns the recorded scope");
  expect((await f.retry()).error).toBeUndefined();
  await f.tick(2);
  expect(processIdentityMayRun(host.identity)).toBe(true);
  expect(f.scopeStops).toEqual([]);
  expect(f.attempts()).toHaveLength(1);
  expect(f.started()).toBe(0);
});

test.each(["this lane", "another owner"])("the suspended launch's own live scoped host, claimed by %s", async owner => {
  const f = await fixture("starting");
  const host = await liveHost();
  const unit = "delegatus-agent-current-fixture.scope";
  const { admissionOwner } = f.registry.spawnReceipt(f.launchId)!;
  f.registry.beginStructuredHostSetup(f.launchId, admissionOwner!, Date.parse(f.h.ports.now()));
  f.registry.recordStructuredHostSetup(f.launchId, admissionOwner!);
  f.registry.recordStructuredHostSetup(f.launchId, admissionOwner!, host.identity);
  expect(stage(f, host.identity, f.directory, unit)).toMatchObject({ kind: "settled" });
  f.registry.failStructuredSpawn(f.launchId, REFUSAL, { retainRegisteredHost: true });
  expect(await f.h.ports.claimSpawnRetry(f.launchId, owner === "this lane" ? `${f.row().id}:build:${f.launchId}` : "another-owner")).toBe("claimed");
  await f.tick(4);
  const own = owner === "this lane";
  expect(processIdentityMayRun(host.identity)).toBe(!own);
  expect(f.scopeStops).toEqual(own ? [unit] : []);
  expect(f.attempts()).toHaveLength(own ? 2 : 1);
  expect(f.started()).toBe(own ? 1 : 0);
  if (!own) expect(f.row().stateDetail).toContain("the stage launch no longer owns the recorded scope");
});

test("a pause that lands while the ordinary stop fails withdraws the stop by recorded identity", async () => {
  const f = await fixture("starting");
  const host = await liveHost();
  const { admissionOwner } = f.registry.spawnReceipt(f.launchId)!;
  f.registry.beginStructuredHostSetup(f.launchId, admissionOwner!, Date.parse(f.h.ports.now()));
  f.registry.recordStructuredHostSetup(f.launchId, admissionOwner!);
  f.registry.recordStructuredHostSetup(f.launchId, admissionOwner!, host.identity);
  expect(stage(f, host.identity, f.directory, "delegatus-agent-paused-fixture.scope")).toMatchObject({ kind: "settled" });
  f.registry.failStructuredSpawn(f.launchId, REFUSAL, { retainRegisteredHost: true });
  const stop = f.h.ports.stopStageAgent;
  let paused = false;
  f.h.ports.stopStageAgent = async (target, options) => {
    const answer = await stop(target, options);
    if (!paused) {
      paused = true;
      expect(answer).toMatchObject({ outcome: "failed" });
      const lane = f.row();
      Object.assign(lane, { state: "paused", pausedState: "needs_decision", pausedAt: f.h.ports.now() });
      savePipelines([lane]);
    }
    return answer;
  };
  await f.tick().catch(() => { /* The pause also refuses this pass's own checkpoint. */ });
  expect(paused).toBe(true);
  expect(processIdentityMayRun(host.identity)).toBe(true);
  expect(f.scopeStops).toEqual([]);
  expect(f.attempts()).toHaveLength(1);
});

test("an earlier launch without a readable receipt blocks both paths, and closing the lane works", async () => {
  const f = await fixture();
  const lane = f.row();
  lane.runs[0]!.attempts[0]!.retiredLaunches = [{ launchId: "launch-retired", conversationId: null, error: REFUSAL, retiredAt: f.h.ports.now() }];
  savePipelines([lane]);
  const wayOut = "an earlier launch launch-retired of the attempt is not proven over: its receipt is missing or conflicts; no retry can replace this attempt, so close the lane and start a new one";
  await f.tick(2);
  f.expireWait();
  await f.tick(2);
  expect(f.row()).toMatchObject({ state: "needs_decision" });
  expect(f.row().stateDetail).toContain(wayOut);
  expect((await f.retry()).error).toBeUndefined();
  f.expireWait();
  await f.tick(2);
  expect(f.attempts()).toHaveLength(1);
  expect(f.row().stateDetail).toContain(wayOut);
  expect(f.started()).toBe(0);
  expect((await f.close()).error).toBeUndefined();
  await f.tick(2);
  expect(f.row().state).toBe("closed");
});

test("an earlier launch that ended unstarted does not hold the replacement", async () => {
  const f = await fixture();
  earlierLaunch(f, true);
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("unconfirmed host cleanup parks; retry-stage waits for a live process and clears a dead one", async () => {
  const f = await fixture("starting");
  const receipt = f.registry.spawnReceipt(f.launchId)!;
  f.registry.beginStructuredHostSetup(f.launchId, receipt.admissionOwner!, Date.parse(f.h.ports.now()));
  const process_ = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  try {
    f.registry.recordStructuredHostSetupWaiter(f.launchId, receipt.admissionOwner!, captureProcessIdentity(process_.pid));
    f.registry.failStructuredSpawn(f.launchId, REFUSAL);
    await expectPark(f, "a host process of its launch may still run");
    expect((await f.retry()).error).toBeUndefined();
    await f.tick();
    expect(f.attempts()).toHaveLength(1);
  } finally { process_.kill("SIGKILL"); await process_.exited; }
  // Dead, but nobody confirmed the cleanup: no proof, so only the retry above releases it.
  expect(await f.h.ports.suspendedLaunchRefusal!(f.launchId, f.conversationId, false)).toContain("cleanup of its launch's host processes is unconfirmed");
  await f.tick(3);
  expect(f.attempts()).toHaveLength(2);
  expect(f.started()).toBe(1);
});

test("the controller lane hands over a slow launch proof, and refuses another while every slot is taken", async () => {
  const gate = Promise.withResolvers<string | null>();
  const asked: string[] = [];
  const ports = { suspendedLaunchRefusal: async (launchId: string) => { asked.push(launchId); return gate.promise; } } as unknown as Parameters<typeof runControllerStopReadLane>[1];
  const answers: Array<string | null> = [];
  const lane = (id: string) => runControllerStopReadLane(id, ports, async lanePorts => {
    const answer = await lanePorts.suspendedLaunchRefusal!(id, "conversation_fixture", false);
    answers.push(answer);
    return answer;
  });
  const slots = Array.from({ length: PIPELINE_CONTROLLER_MAX_JOBS }, (_, n) => `slow-launch-proof-${n}`);
  try {
    // The proof is still open, so each pass gets its lane back without an answer.
    for (const id of slots) expect(await lane(id)).toBeUndefined();
    expect(pipelineStopReadLanes()).toEqual(slots);
    expect(answers).toEqual([]);
    expect(await lane("one-too-many")).toBe("its launch evidence is waiting for controller capacity");
    expect(asked).toEqual(slots);
  } finally {
    gate.resolve("proven later");
    await settlePipelineStopReadLanes();
  }
  expect(answers.slice(1)).toEqual(slots.map(() => "proven later"));
  expect(pipelineStopReadLanes()).toEqual([]);
}, 20_000);

test("a controller killed after ending the reservation leaves one replacement to its successor", async () => {
  const f = await fixture("starting-orphaned");
  f.closeJournal();
  const controller = async (dies: boolean) => {
    const child = Bun.spawn([process.execPath, "-e", `
      const { defaultPipelinePorts, tickPipelines } = await import("./src/lib/pipelines/engine.ts");
      const { registerPipelineTick } = await import("./src/lib/pipelines/controllerSignal.ts");
      const { RuntimeJournal } = await import("./src/runtime-host/journal.ts");
      const journal = new RuntimeJournal(process.env.LLV_TEST_JOURNAL, { structuredHosts: true });
      const client = { operationStatus: async id => journal.operationResult(id), readSession: async id => journal.readSession(id),
        launchDispatchEvidence: async (...ids) => journal.launchDispatchEvidence(...ids) };
      registerPipelineTick(async () => {});
      await tickPipelines([], { ...defaultPipelinePorts({ spawnRecoveryClient: () => client }), now: () => process.env.LLV_TEST_NOW,
        exec: async () => ({ code: 0, stdout: "", stderr: "" }), worktreePresent: () => true, drainHold: () => null, cpuPressureHold: () => null,
        structuredDeliveryPublication: () => "ready", engineReadiness: () => "connected", conversationOperatorStopped: async () => false,
        accountQuota: undefined, accountExhausted: (_engine, id) => id === "account-a", allowedAccountIds: () => ["account-a", "account-b"],
        resolveProjectSpawn: engine => {
          if (process.env.LLV_TEST_DIES) process.exit(9);
          return { kind: "available", account: { engine, accountId: "account-b", kind: "managed", home: "/", transcriptRoot: "/", env: {} } };
        },
        spawnAgent: async () => { throw Error("replacement must first be recorded"); } });
      process.exit(0);
    `], { env: { ...process.env, LLV_TEST_JOURNAL: f.journalFile, LLV_TEST_NOW: f.h.ports.now(), ...(dies ? { LLV_TEST_DIES: "1" } : {}) },
      stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(30_000) });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (dies) expect(code, stderr).toBe(9); else assertStateChildSuccess(code, stderr);
  };
  await controller(true);
  expect(f.registry.spawnReceipt(f.launchId)!.state).toBe("failed");
  expect(f.attempts()).toHaveLength(1);
  await controller(false);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[1]).toMatchObject({ launchId: null, definition: { account: "account-b" } });
}, 60_000);
