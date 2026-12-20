import { beforeEach } from "bun:test";
import { deliverUsageLimits } from "@/lib/monitor/usageLimit";
import { expect, test, harness, create, createPipelineFromRequest, tickPipelines, loadPipelines, savePipelines, patchPipeline, providerRecoveryHarness, LIMITED_ACCOUNT, PASS_TEXT, AgentRegistry, path, fs } from "./engine.fixture";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import { accountQuotaVerdict, selectHeadlessAccount } from "@/lib/accounts/headlessSelection";
import { ProjectAccountRefusedError } from "@/lib/accounts/manager";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";

beforeEach(() => {
  fs.rmSync(path.join(process.env.LLV_STATE_DIR!, "usage-limits"), { recursive: true, force: true });
});

async function fixture() {
  const h = harness();
  const roleLookup = h.ports.roleLookup!;
  h.ports.roleLookup = (roleId, params, project) => {
    const role = roleLookup(roleId, params, project);
    return role?.engine === "codex" ? { ...role, serviceTier: "ultrafast" } : role;
  };
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = async (input, reserved) => ({ ...await spawn(input, reserved), paneId: null });
  await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, account: "account-a", prompt: "Build", next: null }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  let allowed = ["account-a", "account-b"];
  const accounts = allowed.map(id => ({ id, authPresent: true }));
  const now = Date.parse(h.ports.now());
  const observations: DurableQuotaObservation[] = accounts.map(account => ({ engine: "codex", accountId: account.id,
    authenticated: true, authCheckedAt: new Date(now).toISOString(), observedAt: new Date(now).toISOString(), bootId: "fixture",
    provenance: { source: "live", reason: null, staleSince: null },
    limits: { session: null, weekly: { usedPercent: 50, resetsAt: now / 1000 + 86400 }, plan: "pro", capturedAt: now / 1000,
      credits: { hasCredits: true, balance: "10", unlimited: false } } }));
  h.ports.allowedAccountIds = () => allowed;
  h.ports.accountExhausted = (engine, id, model) => selectHeadlessAccount([{ id, authPresent: true }], observations, id, [], now, model).kind === "exhausted";
  h.ports.accountQuota = (engine, id, model) => accountQuotaVerdict(observations, id, now, model);
  h.ports.resolveProjectSpawn = (engine, request) => {
    const selected = selectProjectAccount({ ...request, engine, accounts, observations, now,
      bindings: engine === "antigravity" ? [] : allowed.map(accountId => ({ project: lane.project!, engine, accountId, createdAt: new Date(now).toISOString() })) });
    return selected.kind === "available" ? { kind: "available", account: { engine, accountId: selected.accountId!, kind: "managed",
      home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" } } } : selected;
  };
  const sends: string[] = [];
  h.ports.resumeSeveredTurn = async input => { sends.push(input.clientMessageId); return true; };
  h.durableTurns.set(attempt.agentPath!, { turn: "busy", message: null, lastRecordAt: now });
  return { h, lane, attempt, observations, sends, allow: (ids: string[]) => { allowed = ids; },
    current: () => loadPipelines()[0]! };
}

test.each(["binding", "abort"])("%s stops the old host and continues a pinned stage on an allowed account", async kind => {
  const f = await fixture();
  const stop = f.h.ports.stopStageAgent;
  f.h.ports.stopStageAgent = async (...args) => {
    expect(f.current().runs[0]!.attempts[0]!.suspension?.requestedAt).toBeDefined();
    return stop(...args);
  };
  if (kind === "binding" || kind === "abort") f.allow(["account-b"]);
  if (kind === "abort") f.h.durableTurns.set(f.attempt.agentPath!, { turn: "terminal", message: null,
    terminalProviderMessage: { ts: Date.parse(f.h.ports.now()), text: "aborted", errorClass: "turn_aborted" } });
  await tickPipelines([], f.h.ports);
  const next = f.current().runs[0]!.attempts[1]!;
  expect(f.h.calls).toContain("stop-host:build:1:conversation_stage_1");
  expect(next).toMatchObject({ accountId: "account-b", input: f.attempt.input,
    restartContext: { previousAttempt: 1, transcriptPath: f.attempt.agentPath }, effectiveRole: { serviceTier: "ultrafast" } });
  expect(f.current().worktreeDir).toBe(f.lane.worktreeDir);
  expect(f.sends).toEqual([]);
  await tickPipelines([], f.h.ports);
  expect(f.h.spawnInputs.at(-1)).toMatchObject({ requestedAccountId: "account-b", requireAccountCapacity: true, cwd: f.lane.worktreeDir });
});

test("pause stops a running turn; restart keeps it stopped; resume continues on the newly allowed account", async () => {
  const f = await fixture();
  expect((await patchPipeline(f.lane.id, { action: "pause" }, f.h.ports)).error).toBeUndefined();
  expect(f.current().state).toBe("paused");
  expect(f.current().runs[0]!.attempts[0]!.suspension?.stoppedAt).toBeDefined();
  f.allow(["account-b"]);
  await tickPipelines([], { ...f.h.ports });
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  expect(f.sends).toEqual([]);
  await patchPipeline(f.lane.id, { action: "resume" }, f.h.ports);
  await tickPipelines([], { ...f.h.ports });
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
});

test("an aborted turn cannot settle an older assistant verdict during account recovery", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  const now = Date.parse(f.h.ports.now());
  f.h.durableTurns.set(f.attempt.agentPath!, { turn: "terminal", message: { ts: now + 1, text: PASS_TEXT },
    terminalProviderMessage: { ts: now + 2, text: "aborted", errorClass: "turn_aborted" } });
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
  expect(f.current().runs[0]!.attempts[0]!.verdict).toBeNull();
});

test.each(["binding"])("retry-stage admits %s evacuation while delivery settles and preserves the checkout", async kind => {
  const f = await fixture();
  if (kind === "binding") f.allow(["account-b"]);
  else f.observations[0]!.limits!.weekly!.usedPercent = 99;
  // Explicit retry obeys the stage's configured pin; release it before requesting evacuation.
  expect((await patchPipeline(f.lane.id, { action: "override-stage", stageId: "build", account: null }, f.h.ports)).error).toBeUndefined();
  let outstanding = true;
  f.h.ports.conversationDeliveryOutstanding = () => outstanding;
  const request = { action: "retry-stage" as const, expectedStageId: "build", expectedAttempt: 1 };
  expect((await patchPipeline(f.lane.id, request, f.h.ports)).error).toBeUndefined();
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  expect(f.current().runs[0]!.attempts[0]!.suspension?.stoppedAt).toBeDefined();
  outstanding = false;
  await tickPipelines([], { ...f.h.ports });
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
  expect(f.h.calls.some(call => call.includes("reset --hard") || call.includes("clean -"))).toBe(false);
});

test("an unconfirmed stop is retried with the same operation key before any replacement", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  const keys: string[] = [];
  let confirm = false;
  f.h.ports.stopStageAgent = async (_target, options) => {
    keys.push(options!.operationId!);
    return confirm ? { outcome: "stopped" } : { outcome: "unconfirmed", operationId: options!.operationId!, detail: "pending" };
  };
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  confirm = true;
  await tickPipelines([], { ...f.h.ports });
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(f.current().runs[0]!.attempts).toHaveLength(2);
});

test("a binding change during a usage stop never sends the stage to a spare", async () => {
  const f = await fixture();
  f.observations[0]!.limits!.weekly!.usedPercent = 99;
  let revoke = true;
  f.h.ports.stopStageAgent = async () => { if (revoke) f.allow(["account-a"]); revoke = false; return { outcome: "stopped" }; };
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  f.allow(["account-b"]);
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
});

test("guarded retry replay retains the stop key until termination is confirmed", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  const keys: string[] = [];
  f.h.ports.stopStageAgent = async (_target, options) => {
    keys.push(options!.operationId!); throw Error("runtime unavailable");
  };
  const request = { action: "retry-stage" as const, expectedStageId: "build", expectedAttempt: 1 };
  expect((await patchPipeline(f.lane.id, request, f.h.ports)).error).toBeUndefined();
  expect((await patchPipeline(f.lane.id, request, f.h.ports)).error).toBeUndefined();
  expect(new Set(keys).size).toBe(1);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
});

test("a reactivated predecessor must stop again before delivery settlement admits its successor", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  let outstanding = true, active = true, stopAllowed = true;
  const keys: string[] = [];
  f.h.ports.stageHostResident = async () => active;
  f.h.ports.conversationDeliveryOutstanding = () => outstanding;
  f.h.ports.stopStageAgent = async (_target, options) => {
    keys.push(options!.operationId!);
    if (!stopAllowed) return { outcome: "unconfirmed", operationId: options!.operationId!, detail: "still active" };
    active = false; return { outcome: "stopped" };
  };
  await tickPipelines([], f.h.ports);
  expect(active).toBe(false);
  active = true; outstanding = false; stopAllowed = false;
  await tickPipelines([], f.h.ports);
  expect(active).toBe(true);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  expect(keys[1]).not.toBe(keys[0]);
  expect(await patchPipeline(f.lane.id, { action: "override-stage", stageId: "build", account: "account-b", applyNow: true }, f.h.ports))
    .toMatchObject({ status: 409, error: expect.stringContaining("suspended") });
  stopAllowed = true;
  await tickPipelines([], f.h.ports);
  expect(active).toBe(false);
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
});

test("custody is rechecked after transcript reads and suspended attempts refuse late dispatch", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  let active = true, stops = 0;
  f.h.ports.stageHostResident = async () => active;
  f.h.ports.stopStageAgent = async () => { stops++; active = false; return { outcome: "stopped" }; };
  const read = f.h.ports.durableTurnEvidence;
  f.h.ports.durableTurnEvidence = async (...args) => {
    const evidence = await read(...args);
    active = true;
    return evidence;
  };
  await tickPipelines([], f.h.ports);
  expect(stops).toBeGreaterThanOrEqual(2);
  expect(active).toBe(false);
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
  const { assertPipelineTurnAllowed } = await import("@/lib/runtime/accountCreditGuard");
  expect(() => assertPipelineTurnAllowed(f.attempt.conversationId!)).toThrow("suspended");
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "suspended-turn-membership.json"));
  try {
    const transcript = path.join(process.env.LLV_STATE_DIR!, "guard-session.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    registry.reconcileConversations([{ engine: "codex", path: transcript, accountId: "account-a", launchProfile: emptyLaunchProfile(), turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: f.h.ports.now() }]);
    const conversation = registry.conversationForPath(transcript)!;
    const lane = f.current();
    lane.runs[0]!.attempts[0]!.conversationId = conversation.id;
    savePipelines([lane]);
    registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: lane.id, role: "builder", slot: "build:1", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
    expect(() => assertPipelineTurnAllowed(conversation.id, registry)).toThrow("suspended");
  } finally { registry.close(); }
});

test("a failed continuation withdrawal still stops usage and holds replacement until withdrawal succeeds", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  let available = false;
  f.h.ports.invalidateProviderContinuation = async () => { if (!available) throw Error("runtime unavailable"); };
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts[0]!.suspension?.stoppedAt).toBeDefined();
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  available = true;
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
});

test.each(["account", "recovered pause"] as const)("account guard stops a denied host before a slow withdrawal (%s)", async prior => {
  const { ownedStageControl } = await import("./fixtures/ownedStageControl");
  const { claimWithdrawal } = await import("./stageControlCustody");
  const { defaultPipelinePorts } = await import("./engine");
  const { tickPipelinesController } = await import("./controllerPass");
  const { settlePipelineStopReadLanes } = await import("./controllerStopRead");
  const f = await fixture();
  if (prior === "recovered pause") {
    f.h.ports.conversationAgentActive = async () => true;
    f.h.ports.stopStageAgent = async (_target, options) => ({
      outcome: "unconfirmed", operationId: options?.operationId ?? null, detail: "pause remains pending",
    });
    expect((await patchPipeline(f.lane.id, { action: "pause" }, f.h.ports)).pipeline?.state).toBe("paused");
    expect((await patchPipeline(f.lane.id, { action: "resume" }, f.h.ports)).pipeline?.state).toBe("running");
    expect(f.current().runs[0]!.attempts[0]!.suspension?.reason).toBe("pause");
  }
  const requestedAt = f.h.ports.now();
  f.h.ports.now = () => requestedAt;
  const control = await ownedStageControl("withdrawal", requestedAt, false, {
    readDelayMs: 8_000, fixtureOrdinal: prior === "account" ? 1 : 2,
  });
  try {
    f.allow(["account-b"]);
    const lane = f.current();
    const active = lane.runs[0]!.attempts[0]!;
    Object.assign(active, { conversationId: control.conversationId, launchId: control.launchId, agentPath: control.transcriptPath });
    active.suspension = { reason: prior === "account" ? "account" : "pause", detail: "fixture account is now disallowed", requestedAt };
    savePipelines([lane]);
    const previous = control.journal.readSession({ conversationId: control.conversationId })!;
    const owner = `stage-continuation-withdrawal:${lane.id}:build:${active.n}:${requestedAt}`;
    expect((await claimWithdrawal(owner, { conversationId: control.conversationId, sessionKey: control.key,
      artifactPath: control.transcriptPath, revision: previous.revision, writerClaim: previous.writerClaim ?? null })).acquired).toBe(true);
    control.publish("idle", "fixture-writer-two");
    f.h.durableTurns.set(control.transcriptPath, { turn: "busy", message: null, lastRecordAt: Date.parse(requestedAt) });
    f.h.ports.invalidateProviderContinuation = defaultPipelinePorts().invalidateProviderContinuation;
    const stops: Array<{ operationId?: string; reads: number }> = [];
    f.h.ports.stopStageAgent = async (target, options) => {
      expect(target).toMatchObject({ conversationId: control.conversationId, launchId: control.launchId, agentPath: control.transcriptPath });
      expect(options?.automatic).toBe(true);
      stops.push({ operationId: options?.operationId, reads: control.reads.length });
      return { outcome: "stopped" };
    };
    await tickPipelinesController([], f.h.ports);
    await settlePipelineStopReadLanes();
    const attempts = f.current().runs[0]!.attempts;
    expect(control.reads).toEqual(["producer-cursor", "session-read"]);
    expect(control.withdrawals).toEqual([]);
    expect(stops).toEqual([{ operationId: `stage-suspend-${lane.id}-build-1-${Date.parse(requestedAt)}-0`, reads: 0 }]);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.suspension?.stoppedAt).toBe(requestedAt);
  } finally { await control.dispose(); }
}, 28_000);

test("an absent registry host still requires the recorded pane to stop", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  const lane = f.current();
  lane.runs[0]!.attempts[0]!.paneId = "%1";
  savePipelines([lane]);
  f.h.ports.stopStageAgent = async () => ({ outcome: "not-running" });
  f.h.ports.stopStagePane = async () => ({ outcome: "unknown", detail: "pane status unavailable" });
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  f.h.ports.stopStagePane = async () => ({ outcome: "stopped" });
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
});

test("a later operator stop fences evacuation until an explicit retry", async () => {
  const f = await fixture();
  f.allow(["account-b"]);
  let stopped = true;
  f.h.ports.conversationOperatorStopped = async () => stopped;
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  expect(f.current().stateDetail).toContain("operator");
  stopped = false;
  await tickPipelines([], f.h.ports);
  expect(f.current().runs[0]!.attempts).toHaveLength(1);
  expect((await patchPipeline(f.lane.id, { action: "override-stage", stageId: "build", account: null }, f.h.ports)).error).toBeUndefined();
  await patchPipeline(f.lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }, f.h.ports);
  expect(f.current().runs[0]!.attempts[1]!.accountId).toBe("account-b");
});

test("an allowed account below the credit threshold keeps its running turn and refuses a healthy retry", async () => {
  const f = await fixture();
  f.observations[0]!.limits!.weekly!.usedPercent = 98.9;
  await tickPipelines([], f.h.ports);
  expect(f.h.calls.some(call => call.startsWith("stop-host:"))).toBe(false);
  expect((await patchPipeline(f.lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }, f.h.ports)).error).toContain("not confirmed stalled");
});

test.each(["binding", "credit"])("aborted continuation rechecks %s immediately before sending", async kind => {
  const f = await providerRecoveryHarness("codex", "turn_aborted", "turn aborted", null, true);
  let blocked = false;
  f.h.ports.allowedAccountIds = () => kind === "binding" && blocked ? ["account-b"] : [LIMITED_ACCOUNT, "account-b"];
  f.h.ports.accountExhausted = () => kind === "credit" && blocked;
  let admissions = 0;
  f.h.ports.resumeSeveredTurn = async input => {
    admissions++;
    blocked = true;
    expect(await input.continuationAllowed!()).toBe(false);
    return false;
  };
  await tickPipelines([], f.h.ports);
  f.advance(120_000);
  await tickPipelines([], f.h.ports);
  expect(admissions).toBe(1);
  expect(f.sends).toEqual([]);
  await tickPipelines([], f.h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.suspension).toBeDefined();
});

/* Issue #3158: one account at its weekly limit, a poller that re-confirms the
   100% reading every fourth tick and lets it age in between, and a launch that
   requires capacity refusing while that reading is fresh, as the real
   requireCapacity admission does. Each tick is two minutes of controller time
   on the harness clock, which every quota read below shares. */
async function guardedAccountClock(accountIds: string[] = ["account-a"]) {
  const f = await fixture();
  f.allow(accountIds);
  let now = Date.parse(f.h.ports.now());
  const resetsAt = Math.floor(now / 1_000) + 4 * 3_600;
  const accounts = accountIds.map(id => ({ id, authPresent: true }));
  for (const id of accountIds) if (!f.observations.some(item => item.accountId === id))
    f.observations.push({ ...structuredClone(f.observations[0]!), accountId: id });
  const read = (accountId: string, usedPercent: number, reset = resetsAt) => {
    const observation = f.observations.find(item => item.accountId === accountId)!;
    observation.observedAt = observation.authCheckedAt = new Date(now).toISOString();
    observation.limits = { ...observation.limits!, credits: undefined, weekly: { usedPercent, resetsAt: reset } };
  };
  for (const id of accountIds) read(id, id === "account-a" ? 100 : 20);
  f.h.ports.accountExhausted = (engine, id, model) => selectHeadlessAccount([{ id, authPresent: true }], f.observations, id, [], now, model).kind === "exhausted";
  f.h.ports.accountQuota = (engine, id, model) => accountQuotaVerdict(f.observations, id, now, model);
  f.h.ports.resolveProjectSpawn = (engine, request) => {
    const selected = selectProjectAccount({ ...request, engine, accounts, observations: f.observations, now,
      bindings: engine === "antigravity" ? [] : accountIds.map(accountId => ({ project: f.lane.project!, engine, accountId, createdAt: new Date(now).toISOString() })) });
    return selected.kind === "available" ? { kind: "available", account: { engine, accountId: selected.accountId!, kind: "managed",
      home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" } } } : selected;
  };
  const spawn = f.h.ports.spawnAgent;
  f.h.ports.spawnAgent = async (input, reserved) => {
    if (input.requireAccountCapacity && f.h.ports.accountExhausted!("codex", input.requestedAccountId!, null))
      throw new ProjectAccountRefusedError({ kind: "exhausted", resetsAt, allowedAccountIds: accountIds }, "codex", f.lane.project!);
    return spawn(input, reserved);
  };
  const advance = (ms: number) => { f.h.advanceWallClock(ms); now = Date.parse(f.h.ports.now()); };
  const attempts = () => f.current().runs[0]!.attempts;
  return { ...f, read, advance, attempts, resetsAt, now: () => now };
}


for (const spare of [true, false]) test("exhausted account stops once and remains selected across reset, spare " + spare, async () => {
  const f = await guardedAccountClock(spare ? ["account-a", "account-b"] : ["account-a"]);
  f.h.ports.accountLabel = () => "Main subscription";
  const alerts: string[] = [];
  const tick = async () => {
    await tickPipelines([], { ...f.h.ports });
    await deliverUsageLimits(f.lane.project!, async (_key, text) => { alerts.push(text); return true; });
  };
  const starts = f.h.spawnInputs.length;
  await tick();
  expect(f.current().state).toBe("needs_decision");
  expect(f.attempts()[0]?.suspension?.stoppedAt).toBeDefined();
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("Main subscription");
  expect(alerts[0]).toContain("build");
  expect(alerts[0]).toContain(new Date(f.resetsAt * 1000).toISOString());
  await tick();
  await patchPipeline(f.lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }, f.h.ports);
  expect(f.attempts()[0]?.suspension?.retryRequestedAt).toBeUndefined();
  f.advance(5 * 3600_000);
  f.read("account-a", 1);
  await tick();
  await tick();
  expect(f.h.calls.filter(call => call === "stop-host:build:1:conversation_stage_1")).toHaveLength(1);
  expect(f.attempts()).toHaveLength(1);
  expect(f.attempts()[0]?.accountId).toBe("account-a");
  expect(alerts).toHaveLength(1);
  expect(f.current().worktreeDir).toBe(f.lane.worktreeDir);
  expect(f.h.spawnInputs).toHaveLength(starts);
  expect(f.sends).toEqual([]);
});

test("explicit account override and retry continue the stopped stage in the same checkout", async () => {
  const f = await guardedAccountClock(["account-a", "account-b"]);
  await tickPipelines([], f.h.ports);
  expect(f.current().state).toBe("needs_decision");
  expect((await patchPipeline(f.lane.id, { action: "override-stage", stageId: "build", account: "account-b" }, f.h.ports)).error).toBeUndefined();
  await tickPipelines([], f.h.ports);
  expect(f.attempts()).toHaveLength(1);
  expect((await patchPipeline(f.lane.id, { action: "retry-stage", expectedStageId: "build", expectedAttempt: 1 }, f.h.ports)).error).toBeUndefined();
  await tickPipelines([], f.h.ports);
  await tickPipelines([], f.h.ports);
  expect(f.attempts()).toHaveLength(2);
  expect(f.attempts()[1]).toMatchObject({ accountId: "account-b", input: f.attempt.input,
    restartContext: { previousAttempt: 1, transcriptPath: f.attempt.agentPath } });
  expect(f.h.spawnInputs.at(-1)).toMatchObject({ requestedAccountId: "account-b", cwd: f.lane.worktreeDir });
});

test("a stage moved to Claude before it starts launches on Claude with no Codex tier", async () => {
  const h = harness();
  savePipelines([]);
  const created = await createPipelineFromRequest({ task: "Move a stage to Claude", spec: "AC1", repoDir: "/repo", publication: "internal", autoStart: false, stages: [
    { id: "review", kind: "run", role: { roleId: "reviewer" }, engine: "codex", model: "gpt-5.6-sol", effort: "high", preferredServiceTier: "ultrafast", prompt: "Review", next: "plan" },
    { id: "plan", kind: "run", role: { roleId: "architect" }, access: "read-only", prompt: "Plan", next: null },
  ] } as never, h.ports, { allowOperatorDraftWithoutLineage: true });
  const id = created.pipeline!.id;
  const moved = await patchPipeline(id, { action: "override-stage", stageId: "review", engine: "claude", model: "opus", effort: "high" }, h.ports);
  expect(moved.error).toBeUndefined();
  expect((await patchPipeline(id, { action: "start" }, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(h.spawnInputs).toHaveLength(1);
  const attempt = loadPipelines()[0]!.runs.find(run => run.stageId === "review")!.attempts[0]!;
  for (const role of [h.spawnInputs[0]!.role, attempt.effectiveRole]) {
    expect(role).toMatchObject({ engine: "claude", model: "opus", effort: "high" });
    for (const key of ["serviceTier", "serviceTierSource", "preferredServiceTier"] as const) expect(role[key as keyof typeof role]).toBeUndefined();
  }
});

for (const engine of ["codex", "claude"] as const) test(engine + " terminal usage cut never selects a spare or restarts after reset", async () => {
  const f = await providerRecoveryHarness(engine, engine === "codex" ? "usage_limit_exceeded" : "rate_limit", "Usage limit reached", 60_000);
  const lane = loadPipelines()[0]!;
  const starts = f.h.spawnInputs.length;
  const alerts: string[] = [];
  let selections = 0;
  f.h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, "spare"];
  f.h.ports.resolveProjectSpawn = () => {
    selections++;
    throw new Error("unexpected replacement");
  };
  for (const delay of [0, 1000, 120_000, 3600_000]) {
    f.advance(delay);
    await tickPipelines([], { ...f.h.ports });
    await deliverUsageLimits(lane.project!, async (_key, text) => { alerts.push(text); return true; });
  }
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect(f.h.spawnInputs).toHaveLength(starts);
  expect(selections).toBe(0);
  expect(f.sends).toEqual([]);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("account A");
  expect(alerts[0]).toContain(new Date(f.resetsAt! * 1000).toISOString());
});
