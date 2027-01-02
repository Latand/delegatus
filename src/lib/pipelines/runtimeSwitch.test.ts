import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";


/* Isolated state only: this suite drives the production pipeline controller
   over a store of its own and must never read or write the operator's. */
process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-severed-turn-resume-"));
const { createPipelineFromRequest, tickPipelines, reportStageCompletion } = await import("./engine");
const { patchPipeline } = await import("./operatorPatch.fixture");
const { loadPipelines, savePipelines } = await import("./store");
const { registerPipelineTick } = await import("./controllerSignal");
type PipelinePorts = import("./engine").PipelinePorts;
type StageTurnEvidence = import("./durableEvidence").StageTurnEvidence;

/* A tick this suite did not ask for must never reach the real ports. */
registerPipelineTick(async () => {});

afterAll(async () => {
  await (await import("@/lib/links/taskPageWorker")).shutdownTaskPageWorker();
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
});

const STAGE_TRANSCRIPT = "/claude/stage-1.jsonl";
const STAGE_CONVERSATION = "conversation_stage_1";

function tierSessionId(label: string): string {
  const hex = createHash("sha256").update(label).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), `4${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join("-");
}

/**
 * The lane the three production deploys left behind: a pane-less Claude stage
 * whose turn was open when the runtime host was replaced. The successor host
 * resumed the session and sits idle over a transcript whose last record is the
 * tool call the deploy cut, while the runtime ledger still projects a running
 * turn — the reading that kept the attempt `running` and the card working.
 */
function harness() {
  const continuations: Array<{ conversationId: string; transcriptPath: string; clientMessageId: string; text: string }> = [];
  /* The production clock of the third deploy: the lane's last transcript
     record at 15:59:11, the succession that cut it at 16:02:32 — silent for
     three minutes and twenty-one seconds before its host was replaced. */
  let wall = Date.parse("2026-09-18T16:02:32.000Z");
  let hostEpoch = 1_015;
  let turn: StageTurnEvidence = { turn: "busy", message: null, lastRecordAt: Date.parse("2026-09-18T15:59:11.000Z") };
  let deliveryOutstanding = false;
  let resumeAccepted = true;
  let spawns = 0;
  const spawnInputs: Array<Parameters<PipelinePorts["spawnAgent"]>[0]> = [];
  const ports: PipelinePorts = {
    exec: (rawCommand, rawArgs) => {
      const args = rawCommand === "timeout" ? rawArgs.slice(rawArgs.indexOf("git") + 1) : rawArgs;
      if (args[0] === "remote" && args[1] === "get-url") return { code: 2, stdout: "", stderr: "No such remote" };
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return { code: 1, stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--git-dir") return { code: 0, stdout: ".git\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
      if (args[0] === "branch") return { code: 0, stdout: `${loadPipelines()[0]?.branch ?? ""}\n`, stderr: "" };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${"9".repeat(40)}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    preflightRepo: (repoDir) => ({
      ok: true,
      repoDir,
      gitCommonDir: path.join(repoDir, ".git"),
      worktreeParent: path.dirname(repoDir),
    }),
    roleLookup: (roleId) => roleId === "builder"
      ? { engine: "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: "Builder guidance" }
      : { engine: "claude", model: "fable", effort: "high", access: "read-only", promptScaffold: "Architect guidance" },
    spawnAgent: async (input, onReserved) => {
      spawns += 1; spawnInputs.push(input);
      const conversationId = spawns === 1 ? STAGE_CONVERSATION : `${STAGE_CONVERSATION}_${spawns}`;
      const accountId = input.requestedAccountId ?? "default";
      await onReserved({ launchId: `launch-${spawns}`, conversationId, accountId });
      return {
        launchId: `launch-${spawns}`,
        conversationId,
        sessionId: `session-${spawns}`,
        "transcript": STAGE_TRANSCRIPT,
        /* Pane-less: the transport a release succession replaces. */
        paneId: null,
        accountId,
      };
    },
    spawnReceipt: () => null,
    claimSpawnRetry: () => "claimed",
    paneAgentAlive: async () => false,
    stopStageAgent: async () => ({ outcome: "not-running" }),
    retireRuntimeSwitch: async () => null,
    stopStagePane: async () => ({ outcome: "not-running" }),
    stageHostResident: async () => false,
    monotonicNow: () => wall,
    worktreePresent: () => true,
    /* The ledger reading that outlives the cut: the turn still reads running. */
    conversationAgentActive: async () => true,
    runtimeHostEpoch: async () => hostEpoch,
    conversationDeliveryOutstanding: () => deliveryOutstanding,
    transcriptPresent: () => true,
    resumeSeveredTurn: async (input) => {
      continuations.push({ ...input });
      return resumeAccepted;
    },
    durableTurnEvidence: async () => turn,
    headCwd: () => loadPipelines()[0]?.worktreeDir ?? null,
    lastMessage: () => null,
    pathForConversation: (id) => id === STAGE_CONVERSATION ? STAGE_TRANSCRIPT : null,
    sourcePathAllowed: (pathname) => pathname.endsWith(".jsonl"),
    conversationIdForPath: (pathname) => pathname === STAGE_TRANSCRIPT
      ? STAGE_CONVERSATION
      : pathname === "/claude/creator.jsonl" ? "conversation_creator" : null,
    pipelineAdoptionCandidates: () => [],
    patchFlow: () => ({}),
    closeFlow: async () => {},
    getFlow: () => null,
    projectForCwd: () => "viewer",
    now: () => new Date(wall).toISOString(),
  };
  return {
    ports,
    spawnInputs,
    continuations,
    advance: (milliseconds: number) => { wall += milliseconds; },
    succeed: () => { hostEpoch += 2; },
    setTurn: (next: StageTurnEvidence) => { turn = next; },
    setDeliveryOutstanding: (outstanding: boolean) => { deliveryOutstanding = outstanding; },
    refuseResume: () => { resumeAccepted = false; },
    acceptResume: () => { resumeAccepted = true; },
    spawnCount: () => spawns,
    wallClock: () => wall,
  };
}

/** A pipeline whose single read-only stage is running, pane-less and silent. */
async function runningStage(h: ReturnType<typeof harness>) {
  savePipelines([]);
  const created = await createPipelineFromRequest({
    task: "Survive a deploy",
    spec: "AC1",
    repoDir: path.join(process.env.LLV_STATE_DIR!, "repo"),
    src: "/claude/creator.jsonl",
    stages: [{ id: "plan", kind: "run", role: { roleId: "architect" }, access: "read-only", "prompt": "Plan", next: null }],
  } as never, h.ports);
  if (!created.pipeline) throw new Error(created.error);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const running = loadPipelines()[0]!;
  expect(running.runs[0]!.attempts[0]).toMatchObject({ state: "running", paneId: null, conversationId: STAGE_CONVERSATION });
  expect(running.runs[0]!.attempts[0]!.hostEpoch).toBe(1_015);
  fs.mkdirSync(running.worktreeDir, { recursive: true });
  return running;
}

test("apply now admits a durable switch on the same running attempt", async () => {
  const h = harness();
  const pipeline = await runningStage(h);
  const result = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports, { kind: "operator" });
  expect(result.error).toBeUndefined();
  expect(result.runtimeSwitch).toMatchObject({ phase: "requested", mode: "fork", to: { model: "opus" } });
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.n).toBe(1);
  expect(attempt.effectiveRole.model).toBe("fable");
  expect(attempt.runtimeSwitches).toHaveLength(1);
});

function switchAccount(engine: "claude" | "codex", accountId: string): import("@/lib/accounts/contracts").AccountContext {
  const home = path.join(process.env.LLV_STATE_DIR!, "switch-accounts", engine, accountId);
  const transcriptRoot = path.join(home, engine === "codex" ? "sessions" : "projects");
  fs.mkdirSync(transcriptRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700); fs.chmodSync(transcriptRoot, 0o700);
  return { engine, accountId, kind: "managed", home, transcriptRoot, env: { NODE_ENV: "test" } };
}

function switchHarness() {
  const h = harness();
  h.ports.resolveProjectSpawn = (engine, request) => ({ kind: "available",
    account: switchAccount(engine as "claude" | "codex", request.requestedId ?? request.preferredId ?? "default") });
  const operations = new Map<string, string>();
  const deliveries = new Map<string, { state: "delivered" | "failed" | "pending"; at: string }>();
  let outcome: "pending" | "applied" | "failed" | "superseded" = "applied";
  let seat: import("./types").PipelineRuntimeSeat & { sessionId: string; agentPath: string } = { engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-new", agentPath: STAGE_TRANSCRIPT };
  h.ports.runtimeSwitchControl = async (_id, _path, action, key, target) => { operations.set(key, action); if (action === "reconfigure" && (outcome === "applied" || outcome === "superseded")) seat = { ...seat, ...target }; };
  h.ports.runtimeSwitchOutcome = async () => ({ state: outcome, error: outcome === "failed" ? "account refused" : undefined });
  h.ports.runtimeSwitchDelivery = (_id, key) => deliveries.get(key) ?? { state: "pending" };
  h.ports.cancelRuntimeSwitch = async () => { operations.set("cancel", "cancel"); };
  h.ports.conversationGeneration = () => seat;
  const readTurn = h.ports.durableTurnEvidence;
  let continuationStart = h.wallClock() + 1;
  h.ports.durableTurnEvidence = async (...args) => {
    const evidence = await readTurn(...args);
    return evidence && deliveries.size ? { ...evidence, turnStartedAt: evidence.turnStartedAt ?? continuationStart } : evidence;
  };
  h.ports.resumeSeveredTurn = async (input) => { if (!deliveries.has(input.clientMessageId)) { h.continuations.push(input); continuationStart = h.wallClock() + 1; } deliveries.set(input.clientMessageId, { state: "delivered", at: new Date(h.wallClock()+1).toISOString() }); return true; };
  return { ...h, operations, deliveries, setOutcome: (value: typeof outcome) => { outcome = value; }, setSeat: (value: typeof seat) => { seat = value; } };
}
async function requestSwitch(h: ReturnType<typeof switchHarness>, body = {}) {
  const pipeline = await runningStage(h);
  return await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true, ...body }, h.ports, { kind: "operator" });
}

function dirtyCheckout(directory: string, branch: string) {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
  git("init", "-b", branch);
  git("config", "user.name", "Fixture"); git("config", "user.email", "noreply@example.com");
  fs.writeFileSync(path.join(directory, "tracked"), "base\n");
  git("add", "tracked"); git("commit", "-m", "fixture");
  fs.writeFileSync(path.join(directory, "tracked"), "staged\n"); git("add", "tracked");
  fs.writeFileSync(path.join(directory, "tracked"), "modified\n");
  fs.writeFileSync(path.join(directory, "untracked"), Buffer.from([0, 255, 10, 1]));
  const snapshot = () => ({ head: git("rev-parse", "HEAD"), branch: git("branch", "--show-current"),
    index: git("show", ":tracked"), tracked: fs.readFileSync(path.join(directory, "tracked")),
    untracked: fs.readFileSync(path.join(directory, "untracked")), status: git("status", "--porcelain") });
  return { before: snapshot(), snapshot };
}

for (const engine of ["claude", "codex"] as const) for (const source of ["dead", "absent", "limited-idle", "limited-dead", "limited-unknown-reset"] as const) {
  for (const parked of [false, true]) test(`fresh runtime attempt preserves the dirty checkout: ${engine}, ${source}, parked=${parked}`, async () => {
    const h = switchHarness();
    const role = h.ports.roleLookup!;
    const model = engine === "codex" ? "gpt-6-astra" : "opus";
    const effort = engine === "codex" ? "xhigh" : "high";
    const serviceTier = engine === "codex" ? "priority" : null;
    let targetId = "target";
    if (engine === "codex") {
      const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
      const target = createManagedCodexAccount("Switch target");
      targetId = target.id;
      fs.writeFileSync(path.join(target.home, "models_cache.json"), JSON.stringify({ models: [{ slug: model, service_tiers: [{ id: serviceTier }] }] }));
    }
    h.ports.roleLookup = id => ({ ...role(id)!, engine, model, effort });
    const lane = await runningStage(h);
    const checkout = dirtyCheckout(lane.worktreeDir, lane.branch);
    h.ports.exec = (await import("@/lib/workflows/provision")).realExec;
    const rows = loadPipelines(); const attempt = rows[0]!.runs[0]!.attempts[0]!;
    rows[0]!.baseRef = rows[0]!.lastPassedCommit = checkout.before.head.trim();
    if (source.startsWith("limited")) attempt.providerWait = {
      condition: { kind: "usage_limit", scope: "usage", resetLabel: null, label: "usage limit" },
      text: "quota exhausted", accountId: "default", tries: 0, turnTs: h.wallClock(), startedAt: h.ports.now(),
      resumeAt: new Date(h.wallClock() + 86400000).toISOString(), resetsAt: source === "limited-unknown-reset" ? null : h.wallClock() / 1000 + 86400,
    };
    if (parked) { rows[0]!.state = "needs_decision"; attempt.state = "needs_decision"; }
    savePipelines(rows);
    h.ports.conversationTurnInterrupted = async id => id === STAGE_CONVERSATION ? (source === "dead" || source === "limited-dead" ? "dead" : "idle") : null;
    h.ports.runtimeSwitchSourceUnavailable = id => id === STAGE_CONVERSATION && source === "absent";
    h.ports.conversationGeneration = id => ({ engine, model, effort, serviceTier,
      accountId: id === STAGE_CONVERSATION ? "default" : targetId, sessionId: id === STAGE_CONVERSATION ? "session-1" : "session-2", agentPath: STAGE_TRANSCRIPT });
    h.ports.allowedAccountIds = () => ["default", targetId];
    const chosen = await patchPipeline(lane.id, { action: "override-stage", stageId: "plan", account: targetId, model, effort, serviceTier, applyNow: true,
      expectedAttempt: 1, expectedConversationId: STAGE_CONVERSATION }, h.ports);
    expect(chosen.error).toBeUndefined();
    const restarted = await import(`./engine?fresh-switch=${crypto.randomUUID()}`) as typeof import("./engine");
    await restarted.tickPipelines([], h.ports);
    await restarted.tickPipelines([], h.ports);
    await restarted.tickPipelines([], h.ports);
    const after = loadPipelines()[0]!;
    expect(after.worktreeDir).toBe(lane.worktreeDir); expect(after.branch).toBe(lane.branch);
    expect(checkout.snapshot()).toEqual(checkout.before);
    expect(after.runs[0]!.attempts).toHaveLength(2); expect({ state: after.state, detail: after.stateDetail, next: after.runs[0]!.attempts[1]?.error, spawns: h.spawnCount() }).toMatchObject({ spawns: 2 });
    expect(h.operations.size).toBe(0); expect(h.continuations).toHaveLength(0);
    const [old, next] = after.runs[0]!.attempts;
    expect(old!.verdict?.status).toBe("needs_decision"); expect(old!.completedAt).toBe(h.ports.now());
    expect(old!.launchId).toBe("launch-1"); expect(old!.providerWait).toBeUndefined();
    expect(old!.runtimeSwitches![0]!.retry?.completedAt).toBe(h.ports.now());
    expect(next).toMatchObject({ n: 2, state: "running", accountId: targetId, effectiveRole: { engine, model, effort } });
    expect(next!.effectiveRole.serviceTier ?? null).toBe(serviceTier);
    expect(next!.restartContext).toEqual({ previousAttempt: 1, transcriptPath: STAGE_TRANSCRIPT });
    expect(h.spawnInputs[1]).toMatchObject({ cwd: lane.worktreeDir, requestedAccountId: targetId, supersedes: STAGE_CONVERSATION });
  });
}

for (const phase of ["requested", "cutting", "switching", "continuing", "failed", "superseded", "committed"] as const) {
  test(`legacy ${phase} park accepts one retry and replays cleanup after restart`, async () => {
    const h = switchHarness(); const chosen = await requestSwitch(h);
    const rows = loadPipelines(); const old = rows[0]!.runs[0]!.attempts[0]!;
    rows[0]!.state = "needs_decision"; old.state = "needs_decision";
    Object.assign(old.runtimeSwitches![0]!, { phase, rollback: true, continuationDispatch: { key: "kept-send", at: h.ports.now() } });
    savePipelines(rows);
    h.ports.retireRuntimeSwitch = async () => "runtime socket unavailable";
    const request = { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 } as const;
    expect((await patchPipeline(chosen.pipeline!.id, request, h.ports)).error).toBeUndefined();
    const intent = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!;
    h.advance(1000);
    const restarted = await import(`./engine?legacy-retry=${crypto.randomUUID()}`) as typeof import("./engine");
    expect((await restarted.patchPipeline(chosen.pipeline!.id, request, h.ports)).error).toBeUndefined();
    await restarted.tickPipelines([], h.ports);
    const pending = loadPipelines()[0]!.runs[0]!.attempts[0]!;
    expect(pending.runtimeSwitches![0]!.retry?.requestedAt).toBe(intent.retry!.requestedAt);
    expect(pending.runtimeSwitches![0]!.continuationDispatch).toEqual(intent.continuationDispatch);
    expect(pending.runtimeSwitches![0]!.retry?.pendingReason).toContain("socket unavailable");
    expect(pending.verdict?.status).toBe("needs_decision"); expect(pending.completedAt).not.toBeNull();
    expect(h.spawnCount()).toBe(1);
    h.ports.retireRuntimeSwitch = async () => null;
    await restarted.tickPipelines([], h.ports); await restarted.tickPipelines([], h.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2); expect(h.spawnCount()).toBe(2);
    expect((await restarted.patchPipeline(chosen.pipeline!.id, request, h.ports)).status).toBe(409);
  });
}

for (const action of ["pause", "close"] as const) test(`runtime retry cleanup cannot overwrite ${action}`, async () => {
  const h = switchHarness(); const chosen = await requestSwitch(h);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  h.ports.retireRuntimeSwitch = async () => { entered(); await held; return null; };
  expect((await patchPipeline(chosen.pipeline!.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports)).error).toBeUndefined();
  const ticking = tickPipelines([], h.ports);
  try {
    await started;
    expect((await patchPipeline(chosen.pipeline!.id, { action }, h.ports)).error).toBeUndefined();
  } finally { release(); await ticking; }
  expect(loadPipelines()[0]!.state).toBe(action === "pause" ? "paused" : "closed");
  expect(h.spawnCount()).toBe(1);
});

test("runtime retry retains its intent when target authorization changes during source teardown", async () => {
  const h = switchHarness(); const chosen = await requestSwitch(h, { account: "target" });
  h.ports.allowedAccountIds = () => ["default", "target"];
  h.ports.stopStageAgent = async () => { h.ports.allowedAccountIds = () => ["default"]; return { outcome: "not-running" }; };
  expect((await patchPipeline(chosen.pipeline!.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  // Cleanup settles; the new attempt keeps the stage's pin and the launch's own account admission holds it.
  const held = loadPipelines()[0]!;
  expect({ detail: held.stateDetail ?? "", attempts: held.runs[0]!.attempts.length, retry: held.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry })
    .toEqual({ detail: expect.not.stringContaining("cleanup pending"), attempts: 2, retry: expect.objectContaining({ completedAt: expect.any(String) }) });
  expect(held.runs[0]!.attempts[1]!.definition?.account).toBe("target");
  expect(h.spawnCount()).toBe(1);
  h.ports.stopStageAgent = async () => ({ outcome: "not-running" }); h.ports.allowedAccountIds = () => ["default", "target"];
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.spawnCount()).toBe(2);
  expect(h.spawnInputs[1]).toMatchObject({ requestedAccountId: "target" });
});

/* The 2026-11-17 lanes: an apply-now Claude→Codex handoff picked the
   project's fallback Codex account automatically, the seat paused the lane
   while the switch was still cutting (the pause's stop reads as a kill), the
   lane resumed, the switch failed on that kill and retry-stage was accepted.
   Each lane then sat in "cleanup pending" until it was closed. */
async function stuckSwitchRetry(h: ReturnType<typeof switchHarness>, codexPool = ["codex-primary", "codex-fallback"]) {
  const pool: Record<string, string[]> = { claude: ["default"], codex: codexPool };
  h.ports.fallbackAccountIds = (_project, engine) => engine === "codex" ? ["codex-fallback"] : [];
  let codexReady = true;
  let killed = false;
  h.ports.allowedAccountIds = (_project, engine) => pool[engine] ?? null;
  h.ports.engineReadiness = engine => engine === "codex" && !codexReady ? "signed-out" : "connected";
  // Automatic selection lands on the last allowed account: the fallback while it is allowed.
  h.ports.resolveProjectSpawn = (engine, request) => ({ kind: "available",
    account: switchAccount(engine as "claude" | "codex", request.requestedId ?? pool[engine]!.at(-1)!) });
  h.ports.runtimeSwitchKilled = async () => killed;
  // A launch without a requested account is placed by the project binding, as the account manager does.
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = (input, ...rest) => spawn({ ...input, requestedAccountId: input.requestedAccountId ?? pool[input.role.engine]!.at(-1)! }, ...rest);
  h.ports.stopStageAgent = async (_target, options) => {
    if (options?.operationId?.startsWith("stage-suspend")) { killed = true; return { outcome: "stopped" }; }
    if (options?.operationId?.endsWith("-stop")) return { outcome: "unconfirmed", operationId: options.operationId, detail: "stop answer pending" };
    return { outcome: "not-running" };
  };
  // Each conversation runs the runtime its launch asked for.
  h.ports.conversationGeneration = id => {
    const index = id === STAGE_CONVERSATION ? 0 : Number(id.slice(`${STAGE_CONVERSATION}_`.length)) - 1;
    const input = h.spawnInputs[index];
    return input ? { engine: input.role.engine, model: input.role.model, effort: input.role.effort, serviceTier: null,
      accountId: input.requestedAccountId ?? "default", sessionId: `session-${index + 1}`, agentPath: STAGE_TRANSCRIPT } : null;
  };
  const lane = await runningStage(h);
  const operator = { kind: "operator" } as const;
  const codex = { engine: "codex", model: "gpt-6.1-sol", effort: "high" } as const;
  const chosen = await patchPipeline(lane.id, { action: "override-stage", stageId: "plan", ...codex, applyNow: true }, h.ports, operator);
  expect(chosen.runtimeSwitch).toMatchObject({ mode: "handoff", to: { accountId: codexPool.at(-1), accountPinned: false } });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.phase).toBe("cutting");
  expect((await patchPipeline(lane.id, { action: "pause", stopNow: true, reason: "switch landed on the fallback account" }, h.ports, operator)).error).toBeUndefined();
  expect((await patchPipeline(lane.id, { action: "resume" }, h.ports, operator)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision", stateDetail: "stage stopped by kill during runtime switch" });
  const retry = { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 } as const;
  return { lane, operator, codex, pool, retry, chosen,
    setCodexReady: (ready: boolean) => { codexReady = ready; },
    attempts: () => loadPipelines()[0]!.runs[0]!.attempts };
}

test("a stop during a runtime switch that is confirmed after resume hands the lane back to the switch", async () => {
  const h = switchHarness();
  const operator = { kind: "operator" } as const;
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  expect((await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" })).error).toBeUndefined();
  let confirmed = false;
  let killed = false;
  h.ports.runtimeSwitchKilled = async () => killed;
  h.ports.stopStageAgent = async (_target, options) => {
    if (options?.operationId?.startsWith("stage-suspend") && confirmed) { killed = true; return { outcome: "stopped" }; }
    return { outcome: "unconfirmed", operationId: options?.operationId ?? null, detail: "stop answer pending" };
  };
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane.runs[0]!.attempts[0]!.runtimeSwitches![0]!.phase).toBe("cutting");
  expect((await patchPipeline(lane.id, { action: "pause", stopNow: true, reason: "stop the switch" }, h.ports, operator)).error).toBeUndefined();
  expect((await patchPipeline(lane.id, { action: "resume" }, h.ports, operator)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("paused");
  expect(h.spawnInputs).toHaveLength(1);

  confirmed = true;
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision", stateDetail: "stage stopped by kill during runtime switch" });
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect(h.spawnInputs).toHaveLength(1);
});

test("a switch retry whose target account left the binding starts the stage's configured runtime on an allowed account", async () => {
  const h = switchHarness(); const lane = await stuckSwitchRetry(h);
  lane.pool.codex = ["codex-primary"];
  expect((await patchPipeline(lane.lane.id, lane.retry, h.ports, lane.operator)).error).toBeUndefined();
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  const after = loadPipelines()[0]!;
  expect({ state: after.state, detail: after.stateDetail ?? "", attempts: lane.attempts().length }).toEqual({ state: "running", detail: expect.not.stringContaining("cleanup pending"), attempts: 2 });
  expect(lane.attempts()[0]!.runtimeSwitches![0]!.retry?.completedAt).toBe(h.ports.now());
  expect(lane.attempts()[1]).toMatchObject({ n: 2, state: "running", accountId: "codex-primary", restartContext: { previousAttempt: 1 } });
  // The automatic choice is made again for the new attempt; the fallback never became a pin.
  expect(lane.attempts()[1]!.definition?.account).toBeNull();
  expect(h.spawnInputs[1]).toMatchObject({ role: lane.codex, requestedAccountId: "codex-primary", cwd: lane.lane.worktreeDir });
});

for (const primaryAvailable of [false, true]) test(`a switch and its retry name a fallback account (primary available=${primaryAvailable})`, async () => {
  const { pipelineStageRead } = await import("@/lib/mcp/compactAnswers");
  const h = switchHarness(); const lane = await stuckSwitchRetry(h, primaryAvailable ? ["codex-primary"] : ["codex-primary", "codex-fallback"]);
  const chosen = lane.chosen;
  expect(chosen.runtimeSwitch!.to.accountId).toBe(primaryAvailable ? "codex-primary" : "codex-fallback");
  expect(chosen.runtimeSwitch!.to.accountFallback).toBe(primaryAvailable ? undefined : true);
  expect(chosen.graphEdit!.summary.includes("fallback account")).toBe(!primaryAvailable);
  expect((await patchPipeline(lane.lane.id, lane.retry, h.ports, lane.operator)).error).toBeUndefined();
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(lane.attempts()[1]).toMatchObject({ n: 2, state: "running", accountId: primaryAvailable ? "codex-primary" : "codex-fallback" });
  const read = pipelineStageRead(loadPipelines()[0]!, "plan").attempt as { fallbackAccount?: string };
  expect(read.fallbackAccount).toBe(primaryAvailable ? undefined : "codex-fallback");
  const { isStoredPipeline } = await import("./store");
  expect(isStoredPipeline(loadPipelines()[0]!)).toBe(true);
});

test("a switch retry whose target engine is unavailable completes its cleanup and leaves the launch to report the engine", async () => {
  const h = switchHarness(); const lane = await stuckSwitchRetry(h);
  lane.setCodexReady(false);
  expect((await patchPipeline(lane.lane.id, lane.retry, h.ports, lane.operator)).error).toBeUndefined();
  for (let tick = 0; tick < 3; tick++) { await tickPipelines([], h.ports); h.advance(60_000); }
  const waiting = loadPipelines()[0]!;
  expect({ detail: waiting.stateDetail ?? "", retry: lane.attempts()[0]!.runtimeSwitches![0]!.retry, attempts: lane.attempts().length })
    .toEqual({ detail: expect.not.stringContaining("cleanup pending"), retry: expect.objectContaining({ completedAt: expect.any(String) }), attempts: 2 });
  expect(h.spawnCount()).toBe(1);
  // The fresh attempt's own launch admission names the engine; it is an ordinary stage retry from here.
  expect(waiting.stateDetail).toContain("no Codex account is signed in");
  lane.setCodexReady(true);
  expect((await patchPipeline(lane.lane.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 2 }, h.ports, lane.operator)).error).toBeUndefined();
  for (let tick = 0; tick < 3 && h.spawnCount() < 2; tick++) { await tickPipelines([], h.ports); h.advance(60_000); }
  expect({ spawns: h.spawnCount(), detail: loadPipelines()[0]!.stateDetail }).toMatchObject({ spawns: 2 });
  expect(h.spawnInputs[1]).toMatchObject({ role: lane.codex });
  expect(lane.attempts().at(-1)).toMatchObject({ state: "running", effectiveRole: lane.codex });
});

test("a dead same-engine source with path-pending recovery blocks until a fresh retry can retire it", async () => {
  const h = switchHarness();
  const role = h.ports.roleLookup!;
  const profile = { engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "priority" } as const;
  h.ports.roleLookup = id => ({ ...role(id)!, engine: profile.engine, model: profile.model, effort: profile.effort });
  h.setSeat({ ...profile, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
  const lane = await runningStage(h);
  const selected = await patchPipeline(lane.id, { action: "override-stage", stageId: "plan",
    engine: "codex", model: profile.model, effort: "medium", serviceTier: null, applyNow: true,
    expectedAttempt: 1, expectedConversationId: STAGE_CONVERSATION }, h.ports, { kind: "operator" });
  expect(selected.error).toBeUndefined();
  expect(selected.runtimeSwitch).toMatchObject({ to: { engine: "codex", effort: "medium", serviceTier: null } });
  h.ports.runtimeSwitchSourceUnavailable = id => id === STAGE_CONVERSATION;
  const pending = "old host recovery reservation is still path-pending";
  h.ports.retireRuntimeSwitch = async () => pending;
  const attempts = () => loadPipelines()[0]!.runs[0]!.attempts;
  await tickPipelines([], h.ports);
  expect(attempts()[0]!.runtimeSwitches![0]!.retry).toMatchObject({ reason: "source host is gone", pendingReason: pending });
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(attempts()[0]!.runtimeSwitches![0]!.retry?.blockedAt).toBe(h.ports.now());
  expect(h.spawnCount()).toBe(1);
  h.ports.retireRuntimeSwitch = async () => null;
  expect((await patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(attempts()).toHaveLength(2);
  expect(attempts()[1]).toMatchObject({ state: "running", effectiveRole: { engine: "codex", effort: "medium" } });
  expect(attempts()[1]!.effectiveRole.serviceTier ?? null).toBeNull();
});

test("a switch retry whose old runtime cannot be proven retired blocks after its budget and a later retry-stage starts fresh", async () => {
  const h = switchHarness(); const lane = await stuckSwitchRetry(h);
  let retirements = 0;
  h.ports.retireRuntimeSwitch = async () => { retirements++; return "runtime socket unavailable"; };
  expect((await patchPipeline(lane.lane.id, lane.retry, h.ports, lane.operator)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.stateDetail).toContain("cleanup pending: runtime socket unavailable");
  // The budget is read from the persisted retry, so a controller restart does not renew it.
  h.advance(10 * 60_000);
  const restarted = await import(`./engine?retry-budget=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  const blocked = loadPipelines()[0]!;
  expect(blocked.state).toBe("needs_decision");
  expect(blocked.stateDetail).toContain("retry-stage to try again");
  expect(blocked.stateDetail).not.toContain("cleanup pending");
  expect(lane.attempts()[0]!.runtimeSwitches![0]!.retry).toMatchObject({ blockedAt: h.ports.now(), pendingReason: "runtime socket unavailable" });
  // The store's reader accepts what the controller wrote and refuses a malformed stamp.
  const { isStoredPipeline } = await import("./store");
  expect(isStoredPipeline(blocked)).toBe(true);
  const malformed = structuredClone(blocked);
  malformed.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry!.blockedAt = "not a time";
  expect(isStoredPipeline(malformed)).toBe(false);
  // Settled: later ticks neither poll the old runtime nor start a writer beside it.
  const polled = retirements;
  h.advance(60 * 60_000); await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(retirements).toBe(polled);
  expect(h.spawnCount()).toBe(1);
  // A new choice meanwhile is kept for the fresh attempt and names the step that starts it.
  const chosen = await patchPipeline(lane.lane.id, { action: "override-stage", stageId: "plan", ...lane.codex, effort: "xhigh", applyNow: true }, h.ports, lane.operator);
  expect(chosen.graphEdit?.summary).toContain("retry-stage starts it on this runtime");
  expect(h.spawnCount()).toBe(1);
  h.ports.retireRuntimeSwitch = async () => null;
  const again = await patchPipeline(lane.lane.id, lane.retry, h.ports, lane.operator);
  expect(again.error).toBeUndefined();
  expect(again.replayed).toBe(false);
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(lane.attempts()).toHaveLength(2);
  expect(lane.attempts()[1]).toMatchObject({ n: 2, state: "running" });
  expect(h.spawnInputs[1]).toMatchObject({ role: { ...lane.codex, effort: "xhigh" } });
});

for (const paused of [false, true]) test(`apply now on a stage with a pending switch retry sets the runtime its fresh attempt runs (paused=${paused})`, async () => {
  const h = switchHarness(); const lane = await stuckSwitchRetry(h);
  h.ports.retireRuntimeSwitch = async () => "old conversation host recovery is still settling";
  expect((await patchPipeline(lane.lane.id, lane.retry, h.ports, lane.operator)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  if (paused) expect((await patchPipeline(lane.lane.id, { action: "pause", reason: "choose another account" }, h.ports, lane.operator)).error).toBeUndefined();
  const chosen = await patchPipeline(lane.lane.id, { action: "override-stage", stageId: "plan", ...lane.codex, account: "codex-primary", applyNow: true }, h.ports, lane.operator);
  expect(chosen.error).toBeUndefined();
  expect(chosen.runtimeSwitch ?? null).toBeNull();
  expect(chosen.graphEdit?.summary).toContain("runtime switch retry starts on this runtime");
  expect(loadPipelines()[0]!.stages[0]!.account).toBe("codex-primary");
  if (paused) expect((await patchPipeline(lane.lane.id, { action: "resume" }, h.ports, lane.operator)).error).toBeUndefined();
  h.ports.retireRuntimeSwitch = async () => null;
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(lane.attempts()).toHaveLength(2);
  expect(h.spawnInputs[1]).toMatchObject({ role: lane.codex, requestedAccountId: "codex-primary" });
  expect(lane.attempts()[1]).toMatchObject({ n: 2, state: "running", accountId: "codex-primary", definition: { account: "codex-primary" } });
});

test("retry is accepted with a recorded live survivor and waits until that child exits", async () => {
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  try {
    const identity = captureProcessIdentity(child.pid!);
    expect(identity).not.toBeNull();
    const h = switchHarness(); const chosen = await requestSwitch(h);
    const rows = loadPipelines();
    rows[0]!.runs[0]!.attempts[0]!.unresolvedTermination = { recordedAt: h.ports.now(), error: "surviving CLI", survivors: [identity!] };
    savePipelines(rows);
    const request = { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 } as const;
    expect((await patchPipeline(chosen.pipeline!.id, request, h.ports)).error).toBeUndefined();
    h.ports.stopStageAgent = async (_target, options) => {
      expect(options?.recordedSurvivors).toEqual([identity!]);
      return { outcome: "not-running" };
    };
    await tickPipelines([], h.ports);
    expect(h.spawnCount()).toBe(1);
    expect(loadPipelines()[0]!.stateDetail).toContain("still running");
    expect((await patchPipeline(chosen.pipeline!.id, request, h.ports)).replayed).toBe(true);
    child.kill(); await exited;
    h.ports.stopStageAgent = async () => ({ outcome: "not-running" });
    await tickPipelines([], h.ports); await tickPipelines([], h.ports);
    expect(h.spawnCount()).toBe(2);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; }
});

for (const operatorKill of [false, true]) test(`pending retry fences terminal reap and preserves authority after an automatic kill (later operator kill=${operatorKill})`, async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { hasRuntimeSwitchKill } = await import("./runtimeSwitch");
  const h = switchHarness();
  const pipeline = await runningStage(h);
  const journal = new RuntimeJournal(path.join(process.env.LLV_STATE_DIR!, `retry-reap-${operatorKill}.sqlite`), { structuredHosts: true, now: h.wallClock });
  const sessionKey = { engine: "claude" as const, sessionId: "retry-reap-session" };
  const client = { effectBatch: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor), operationStatus: async id => journal.operationResult(id) } as import("@/lib/runtime/client").RuntimeHostClient;
  let resident = true;
  let cleanupPending = true;
  let reaps = 0;
  h.ports.runtimeSwitchKilled = (id, since, ignored) => hasRuntimeSwitchKill(client, id, since, ignored);
  h.ports.conversationOperatorStopped = (id, since, ignored) => hasRuntimeSwitchKill(client, id, since, ignored, true);
  h.ports.stageHostResident = async target => resident && target.conversationId === STAGE_CONVERSATION;
  h.ports.conversationAgentActive = async id => id !== STAGE_CONVERSATION;
  h.ports.conversationGeneration = id => ({ engine: "claude", model: id === STAGE_CONVERSATION ? "fable" : "opus", effort: "high", serviceTier: null,
    accountId: id === STAGE_CONVERSATION ? "default" : "target", sessionId: id === STAGE_CONVERSATION ? "session-1" : "session-2", agentPath: STAGE_TRANSCRIPT });
  h.setTurn({ turn: "terminal", message: null, lastRecordAt: h.wallClock() });
  const readSource = h.ports.durableTurnEvidence;
  h.ports.durableTurnEvidence = async (...args) => h.spawnCount() === 1 ? readSource(...args) : { turn: "busy", message: null, lastRecordAt: h.wallClock() };
  h.ports.retireRuntimeSwitch = async () => cleanupPending ? "continuation retirement pending" : null;
  h.ports.stopStageAgent = async () => {
    if (!resident) return { outcome: "not-running" };
    reaps++;
    return { outcome: "deferred" };
  };
  try {
    const rows = loadPipelines();
    rows[0]!.runs[0]!.attempts[0]!.providerWait = {
      condition: { kind: "usage_limit", scope: "usage", resetLabel: null, label: "usage limit" },
      text: "quota exhausted", accountId: "default", tries: 0, turnTs: h.wallClock(), startedAt: h.ports.now(),
      resumeAt: new Date(h.wallClock() + 86400000).toISOString(), resetsAt: null,
    };
    savePipelines(rows);
    expect((await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", account: "target", model: "opus", applyNow: true }, h.ports)).error).toBeUndefined();
    await tickPipelines([], h.ports);
    const intent = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry!;
    expect(intent.pendingReason).toContain("retirement pending");
    h.advance(1000);
    await tickPipelines([], h.ports);
    expect(reaps).toBe(0);
    // A pending switch owns the source. An independent automatic stop can
    // still reach the journal while the switch waits for retirement.
    const operationId = "automatic-source-stop";
    journal.executeOperation({ kind: "kill", operationId, idempotencyKey: operationId, conversationId: STAGE_CONVERSATION, sessionKey,
      origin: { kind: "agent", role: "pipeline" } });
    journal.transitionOperation(operationId, "delivered");
    resident = false;
    expect(await h.ports.runtimeSwitchKilled(STAGE_CONVERSATION, intent.requestedAt)).toBe(true);
    expect(await h.ports.conversationOperatorStopped(STAGE_CONVERSATION, intent.requestedAt)).toBe(false);
    const pending = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry!;
    expect(pending.operatorStoppedAt).toBeUndefined();
    expect(pending.pendingReason).toContain("retirement pending");
    expect(h.spawnCount()).toBe(1);

    const restarted = await import(`./engine?retry-reap=${crypto.randomUUID()}`) as typeof import("./engine");
    cleanupPending = false;
    if (operatorKill) {
      h.advance(1000);
      journal.executeOperation({ kind: "kill", operationId: "later-operator-kill", idempotencyKey: "later-operator-kill", conversationId: STAGE_CONVERSATION, sessionKey, origin: { kind: "operator" } });
      journal.transitionOperation("later-operator-kill", "failed");
      await restarted.tickPipelines([], h.ports);
      const stopped = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry!;
      expect(stopped.operatorStoppedAt).toBe(h.ports.now());
      expect(stopped.pendingReason).toContain("operator kill after retry");
      expect(stopped.completedAt).toBeUndefined();
      expect(h.spawnCount()).toBe(1);
      h.advance(1000);
      expect((await restarted.patchPipeline(pipeline.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports)).error).toBeUndefined();
    }
    await restarted.tickPipelines([], h.ports);
    await restarted.tickPipelines([], h.ports);
    await restarted.tickPipelines([], h.ports);
    const lane = loadPipelines()[0]!;
    expect(lane.runs[0]!.attempts).toHaveLength(2);
    expect(lane.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry?.completedAt).toBeDefined();
    expect(lane.runs[0]!.attempts[1]).toMatchObject({ n: 2, state: "running", accountId: "target", effectiveRole: { model: "opus" } });
    expect(h.spawnCount()).toBe(2);
    expect(h.spawnInputs[1]).toMatchObject({ cwd: pipeline.worktreeDir, requestedAccountId: "target" });
    expect(lane.branch).toBe(pipeline.branch);
  } finally { journal.close(); }
});

for (const status of ["pass", "fail"] as const) test(`retired attempt cannot settle through exhausted verdict recovery: ${status}`, async () => {
  const h = switchHarness();
  const pipeline = await runningStage(h);
  h.ports.conversationAgentActive = async id => id !== STAGE_CONVERSATION;
  h.ports.conversationTurnInterrupted = async id => id === STAGE_CONVERSATION ? "dead" : null;
  h.ports.conversationGeneration = id => ({ engine: "claude", model: id === STAGE_CONVERSATION ? "fable" : "opus", effort: "high", serviceTier: null,
    accountId: id === STAGE_CONVERSATION ? "default" : "target", sessionId: id === STAGE_CONVERSATION ? "session-1" : "session-2", agentPath: STAGE_TRANSCRIPT });
  const rows = loadPipelines();
  const old = rows[0]!.runs[0]!.attempts[0]!;
  old.state = "needs_decision"; old.completedAt = h.ports.now();
  old.error = "stage verdict recovery exhausted after 3 checks";
  old.verdictRecovery = { state: "exhausted", checks: 3, maxChecks: 3, startedAt: h.ports.now(), lastCheckedAt: h.ports.now(), nextCheckAt: null, reason: "canonical turn unavailable", messageTs: null };
  rows[0]!.state = "needs_decision"; rows[0]!.stateDetail = old.error;
  savePipelines(rows);
  h.ports.retireRuntimeSwitch = async () => "continuation retirement pending";
  expect((await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", account: "target", model: "opus", applyNow: true }, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  const retired = loadPipelines()[0]!;
  const before = retired.runs[0]!.attempts[0]!;
  expect(before.runtimeSwitches![0]!.retry?.pendingReason).toContain("retirement pending");
  h.advance(1000);
  h.setTurn({ turn: "terminal", message: { text: '```json\n' + JSON.stringify({ status, findings: [] }) + '\n```', ts: h.wallClock() }, lastRecordAt: h.wallClock() });
  const restarted = await import(`./engine?retry-verdict=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  const waiting = loadPipelines()[0]!;
  expect(waiting.state).toBe("needs_decision");
  expect(waiting.cursor).toEqual(retired.cursor);
  expect(waiting.runs[0]!.attempts[0]!.verdict).toEqual(before.verdict);
  expect(waiting.runs[0]!.attempts[0]!.verdictRecovery).toEqual(before.verdictRecovery);
  expect(waiting.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry?.completedAt).toBeUndefined();
  expect(h.spawnCount()).toBe(1);
  h.ports.retireRuntimeSwitch = async () => null;
  // Only the retired source carries that late verdict; the successor starts a new turn.
  const readSource = h.ports.durableTurnEvidence;
  h.ports.durableTurnEvidence = async (...args) => h.spawnCount() === 1 ? readSource(...args) : { turn: "busy", message: null, lastRecordAt: h.wallClock() };
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane.runs[0]!.attempts).toHaveLength(2);
  expect(lane.runs[0]!.attempts[0]!.verdict).toEqual(before.verdict);
  expect(lane.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry?.completedAt).toBeDefined();
  expect(lane.runs[0]!.attempts[1]).toMatchObject({ n: 2, state: "running", accountId: "target", effectiveRole: { model: "opus" } });
  expect(h.spawnCount()).toBe(2);
});

test("a kill during retry cleanup wins until a later explicit retry", async () => {
  const h = switchHarness(); const chosen = await requestSwitch(h);
  const request = { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 } as const;
  await patchPipeline(chosen.pipeline!.id, request, h.ports);
  let killedAt: string | null = null;
  h.ports.conversationOperatorStopped = async (_id, since) => !!killedAt && killedAt >= since;
  h.ports.stopStageAgent = async () => { killedAt ??= h.ports.now(); return { outcome: "not-running" }; };
  await tickPipelines([], h.ports);
  expect(h.spawnCount()).toBe(1);
  expect(loadPipelines()[0]!.stateDetail).toContain("operator kill after retry");
  h.advance(1000);
  expect((await patchPipeline(chosen.pipeline!.id, request, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.spawnCount()).toBe(2);
});

test("retry reconciles a late producer before allocating the replacement", async () => {
  const h = switchHarness(); const chosen = await requestSwitch(h);
  let reads = 0;
  h.ports.retireRuntimeSwitch = async () => ++reads === 1 ? null : "late recovery reservation";
  await patchPipeline(chosen.pipeline!.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports);
  await tickPipelines([], h.ports);
  expect(h.spawnCount()).toBe(1);
  expect(loadPipelines()[0]!.stateDetail).toContain("late recovery reservation");
  h.ports.retireRuntimeSwitch = async () => null;
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.spawnCount()).toBe(2);
});

test("matching override and retry replay while retired reports remain fenced", async () => {
  const h = switchHarness(); const chosen = await requestSwitch(h);
  const retry = { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 } as const;
  await patchPipeline(chosen.pipeline!.id, retry, h.ports);
  const same = await patchPipeline(chosen.pipeline!.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true,
    expectedAttempt: 1, expectedConversationId: STAGE_CONVERSATION }, h.ports);
  expect(same.replayed).toBe(true);
  // Another choice cuts nothing: it is the stage definition the retry's fresh attempt binds.
  const other = await patchPipeline(chosen.pipeline!.id, { action: "override-stage", stageId: "plan", model: "fable", applyNow: true }, h.ports);
  expect(other.error).toBeUndefined(); expect(other.runtimeSwitch ?? null).toBeNull();
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toHaveLength(1);
  const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Late answer" },
    { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  expect(report.status).toBe(409);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.report).toBeUndefined();
});

test("a failed source read cannot overwrite a report accepted during that read", async () => {
  const h = switchHarness(); await requestSwitch(h);
  let enter!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  h.ports.conversationTurnInterrupted = async () => { enter(); await held; throw new Error("runtime socket timed out"); };
  const ticking = tickPipelines([], h.ports);
  try {
    await ready;
    const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Completed before the cut" },
      { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
    expect(report.error).toBeUndefined();
  } finally { release(); await ticking; }
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.report?.verdict.status).toBe("pass");
  expect(attempt.error).toBeNull();
});

test("durable retry revokes reconfigure and host recovery across a registry reopen", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const { runtimeSwitchRetirementReason, pipelineSwitchFence, switchOperationKey } = await import("./runtimeSwitchFence");
  const { retireRuntimeSwitchProducers } = await import("./runtimeSwitchRecovery");
  const { recoverDeadStructuredConversation } = await import("@/lib/runtime/structuredRecovery");
  const h = switchHarness(); const chosen = await requestSwitch(h);
  const filename = path.join(process.env.LLV_STATE_DIR!, "retry-registry.json");
  const transcript = path.join(process.env.LLV_STATE_DIR!, "retry-session.jsonl"); fs.writeFileSync(transcript, "");
  let registry = new AgentRegistry(filename);
  const conversation = registry.ensureConversation("claude", transcript, "default");
  registry.upsert({ key: { engine: "claude", sessionId: "retry-session" }, artifactPath: transcript,
    cwd: chosen.pipeline!.worktreeDir, accountId: "default", launchProfile: emptyLaunchProfile({ cwd: chosen.pipeline!.worktreeDir, title: "Recover switched stage" }),
    status: "dead", host: null, structuredHost: null, claimEpoch: 1, claimOwner: null, pendingAction: null });
  registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: chosen.pipeline!.id, role: "architect", slot: "plan:1",
    stageId: "plan", stageOrder: 0, round: 1, parentConversationId: null });
  const rows = loadPipelines(); const attempt = rows[0]!.runs[0]!.attempts[0]!;
  attempt.conversationId = conversation.id; attempt.runtimeSwitches![0]!.from.conversationId = conversation.id;
  savePipelines(rows);
  const operationId = switchOperationKey(attempt.runtimeSwitches![0]!, "reconfigure");
  expect(registry.claimConversationReconfigure(conversation.id, { operationId, revision: 1, profile: { model: "opus", effort: "high", fast: false } }).kind).toBe("claimed");
  let enter!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let spawns = 0;
  const recovering = recoverDeadStructuredConversation({ path: transcript, conversationId: conversation.id }, {
    registry, client: {} as never, transportAvailable: () => true, park: () => null,
    resolveAccount: () => ({ engine: "claude", accountId: "default", kind: "legacy", home: path.dirname(transcript),
      transcriptRoot: path.dirname(transcript), env: { NODE_ENV: "test" } }),
    ownership: { operationId, revision: 1, owns: async () => true, releaseHost: async () => true,
      authorizeAccount: async () => { enter(); await held; } },
    spawn: async () => { spawns++; throw new Error("unexpected spawn"); },
  }).then(() => null, error => error as Error);
  try {
    await ready;
    expect((await patchPipeline(chosen.pipeline!.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports)).error).toBeUndefined();
    const pending = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!;
    expect(await retireRuntimeSwitchProducers(pending, registry)).toContain("host recovery is still settling");
  } finally { release(); }
  expect((await recovering)?.message).toContain("withdrew");
  expect(spawns).toBe(0);
  const record = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!;
  expect(record.from.conversationId).toBe(conversation.id);
  expect(registry.conversation(conversation.id)?.reconfigure?.status).toBe("applying");
  expect(await retireRuntimeSwitchProducers(record, registry)).toContain("executor is still settling");
  registry.settleConversationReconfigure(conversation.id, operationId, 1, "failed", "retired");
  registry.close(); registry = new AgentRegistry(filename);
  try {
    expect(await retireRuntimeSwitchProducers(record, registry)).toBeNull();
    expect(runtimeSwitchRetirementReason(conversation.id, registry)).toContain("withdrew");
    expect(() => pipelineSwitchFence(operationId)!.authorize()).toThrow("withdrew");
    await expect(recoverDeadStructuredConversation({ path: transcript, conversationId: conversation.id }, {
      registry, transportAvailable: () => true, client: null, park: () => null,
      spawn: async () => { spawns++; throw new Error("unexpected spawn"); },
    })).rejects.toThrow("withdrew");
    expect(spawns).toBe(0);
    const reserved = registry.beginSpawnRequest({ engine: "claude", cwd: chosen.pipeline!.worktreeDir, transport: "structured",
      conversationId: conversation.id, accountId: "default", purpose: "resume-successor", expectedArtifactPath: transcript,
      launchProfile: emptyLaunchProfile({ cwd: chosen.pipeline!.worktreeDir, title: "Recover switched stage" }) });
    if (reserved.kind !== "created") throw new Error("expected a pending recovery fixture");
    expect(await retireRuntimeSwitchProducers(record, registry)).toContain("reservation is still starting");
    registry.failSpawn(reserved.receipt.launchId, "old recovery retired");
    expect(await retireRuntimeSwitchProducers(record, registry)).toBeNull();
  } finally { registry.close(); }
});

/* The 2026-12-19 lane: the old host died after its resume passed publication,
   so nothing settled the resume receipt and every retry waited on it. */
for (const phase of ["uncertain", "delivered"] as const) for (const owner of ["dead", "live-claim", "live-host", "live-survivor", "live-admission", "unverifiable-claim", "unrecorded"] as const) {
  test(`a switch retry settles a dead host's ${phase} resume and starts once (owner=${owner})`, async () => {
    const { AgentRegistry } = await import("@/lib/agent/registry");
    const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
    const { captureProcessIdentity } = await import("@/lib/processIdentity");
    const { retireRuntimeSwitchProducers } = await import("./runtimeSwitchRecovery");
    const { STAGED_RECOVERY_PREFIX } = await import("@/lib/runtime/stagedRecovery");
    const h = switchHarness(); const chosen = await requestSwitch(h);
    const cwd = chosen.pipeline!.worktreeDir;
    const root = fs.mkdtempSync(path.join(process.env.LLV_STATE_DIR!, "dead-resume-"));
    const sessionId = tierSessionId("dead-resume");
    const transcript = path.join(root, `${sessionId}.jsonl`);
    fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "stage brief" } })}\n`);
    const registry = new AgentRegistry(path.join(root, "registry.json"));
    try {
      const conversation = registry.ensureConversation("claude", transcript, "default");
      const launchProfile = emptyLaunchProfile({ cwd, title: "Recover switched stage" });
      const live = captureProcessIdentity(process.pid)!;
      const gone = { pid: 2_000_000_001, startIdentity: "gone", bootEpoch: live.bootEpoch };
      const entry = { key: { engine: "claude" as const, sessionId }, artifactPath: transcript, cwd, accountId: "default", launchProfile,
        status: "dead" as const, host: null, structuredHost: null, claimEpoch: 1, claimOwner: null, pendingAction: null };
      registry.upsert(entry);
      registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: chosen.pipeline!.id, role: "architect", slot: "plan:1",
        stageId: "plan", stageOrder: 0, round: 1, parentConversationId: null });
      const rows = loadPipelines(); const attempt = rows[0]!.runs[0]!.attempts[0]!;
      attempt.conversationId = conversation.id; attempt.runtimeSwitches![0]!.from.conversationId = conversation.id;
      savePipelines(rows);
      const reserved = registry.beginSpawnRequest({ engine: "claude", cwd, transport: "structured", conversationId: conversation.id,
        accountId: "default", purpose: "resume-successor", expectedArtifactPath: transcript, launchProfile });
      if (reserved.kind !== "created") throw new Error("expected a resume reservation");
      const launchId = reserved.receipt.launchId;
      expect(registry.stageStructuredSpawn(launchId, entry).kind).toBe("settled");
      registry.preserveSpawnArtifactOwnership(launchId, STAGED_RECOVERY_PREFIX + JSON.stringify({ phase, startedAt: h.wallClock(), checks: 1, nextTryAt: h.wallClock(), reason: "transcript publication pending" }));
      const admission = registry.spawnReceipt(launchId)?.admissionOwner;
      if (admission && owner !== "live-admission") registry.releaseStructuredSpawnAdmissionOwner(launchId, admission);
      const structuredHost = (identity: typeof live) => ({ kind: "claude-broker" as const, endpoint: "stdio:managed", process: identity, eventCursor: 1,
        protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null });
      const record = (patch: object) => registry.upsert({ ...registry.readOnlySnapshot().entries[`claude:${sessionId}`]!, ...patch } as Parameters<typeof registry.upsert>[0]);
      if (owner === "dead") record({ structuredHost: structuredHost(gone), claimOwner: `structured-host:${JSON.stringify(gone)}` });
      if (owner === "live-claim") record({ claimOwner: `structured-host:${JSON.stringify(live)}` });
      if (owner === "live-host") record({ structuredHost: structuredHost(live) });
      if (owner === "live-survivor") record({ structuredTerminationSurvivors: [live] });
      if (owner === "unverifiable-claim") record({ claimOwner: "unknown-writer" });
      if (owner === "unrecorded") record({ status: "live" });
      h.ports.retireRuntimeSwitch = switched => retireRuntimeSwitchProducers(switched, registry);
      h.ports.runtimeSwitchSourceUnavailable = id => id === conversation.id;
      // The fresh conversation runs what its launch asked for; the harness seat is the old host's.
      const oldSeat = h.ports.conversationGeneration!;
      h.ports.conversationGeneration = id => {
        const role = id === `${STAGE_CONVERSATION}_2` ? h.spawnInputs[1]?.role : null;
        return role ? { engine: role.engine, model: role.model, effort: role.effort, serviceTier: null, accountId: "default", sessionId: "session-2", agentPath: STAGE_TRANSCRIPT } : oldSeat(id);
      };
      for (let tick = 0; tick < 4; tick++) await tickPipelines([], h.ports);
      const attempts = loadPipelines()[0]!.runs[0]!.attempts;
      if (owner === "dead") {
        expect(registry.spawnReceipt(launchId)?.state).toBe("failed");
        expect(attempts).toHaveLength(2);
        expect(attempts[1]).toMatchObject({ n: 2, state: "running", effectiveRole: { engine: "claude", model: "opus" } });
        expect(h.spawnCount()).toBe(2);
        expect(h.spawnInputs[1]!.role).toMatchObject({ engine: "claude", model: "opus" });
      } else {
        expect(registry.spawnReceipt(launchId)?.state).toBe("path-pending");
        expect(attempts).toHaveLength(1);
        expect(h.spawnCount()).toBe(1);
        expect(attempts[0]!.runtimeSwitches![0]!.retry?.pendingReason).toContain("reservation is still path-pending");
      }
    } finally { registry.close(); }
  }, 60_000);
}

test("the production runtime-switch control preserves the fast flag for Ultrafast", async () => {
  const controls = await import("@/lib/runtime/structuredControls");
  const { defaultPipelinePorts } = await import("./engine");
  const requests: import("@/lib/runtime/structuredControls").StructuredControlRequest[] = [];
  const dispatch = spyOn(controls, "dispatchStructuredControl").mockImplementation(async request => {
    requests.push(request);
    return { status: 202, body: { ok: true, structured: true, target: request.conversationId, operationId: request.operationId!, receipt: { operationId: request.operationId!, status: "queued" } } };
  });
  try {
    await defaultPipelinePorts().runtimeSwitchControl!("conversation_tier_control", "/codex/tier-control.jsonl", "reconfigure", "tier-control",
      { engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "ultrafast", accountId: "default", accountPinned: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.reconfiguration).toMatchObject({ fast: true });
  } finally { dispatch.mockRestore(); }
});

test("the production continuation port preserves the next-turn fence at admission", async () => {
  const messages = await import("@/lib/runtime/structuredMessageDelivery");
  const { defaultPipelinePorts } = await import("./engine");
  const requests: import("@/lib/runtime/structuredMessageDelivery").StructuredMessageRequest[] = [];
  const enqueue = spyOn(messages, "enqueueStructuredMessage").mockImplementation(async request => {
    requests.push(request);
    return { ok: true, structured: true, target: STAGE_CONVERSATION, outcome: "held", operationId: "fixture-continuation" };
  });
  try {
    expect(await defaultPipelinePorts().resumeSeveredTurn!({ conversationId: STAGE_CONVERSATION, transcriptPath: STAGE_TRANSCRIPT,
      clientMessageId: "fixture-continuation", text: "Continue the stage", policy: "steer-or-queue", turnId: null })).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ clientMessageId: "fixture-continuation", policy: "steer-or-queue", turnId: null });
  } finally { enqueue.mockRestore(); }
});

test("a same-account tier-only switch reaches the exact-tier reconfigure executor", async () => {
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const controls = await import("@/lib/runtime/structuredControls");
  const { defaultPipelinePorts } = await import("./engine");
  const prior = agentRegistry();
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "tier-only-registry.json"));
  const transcript = path.join(process.env.LLV_STATE_DIR!, "tier-only-stage.jsonl");
  registry.reconcileConversations([{ engine: "codex", path: transcript, accountId: "default",
    launchProfile: emptyLaunchProfile({ model: "gpt-6-astra", effort: "high", fast: true, serviceTier: "priority" }),
    turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: new Date().toISOString() }]);
  const conversationId = registry.conversationForPath(transcript)!.id;
  const requests: import("@/lib/runtime/structuredControls").StructuredControlRequest[] = [];
  const dispatch = spyOn(controls, "dispatchStructuredControl").mockImplementation(async request => {
    requests.push(request);
    return { status: 202, body: { ok: true, structured: true, target: request.conversationId,
      operationId: request.operationId!, receipt: { operationId: request.operationId!, status: "queued" } } };
  });
  setAgentRegistryForTests(registry);
  try {
    await defaultPipelinePorts().runtimeSwitchControl!(conversationId, transcript, "reconfigure", "tier-only-control",
      { engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "ultrafast", accountId: "default", accountPinned: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.reconfiguration).toMatchObject({ model: "gpt-6-astra", effort: "high", fast: true });
    expect(requests[0]!.reconfiguration?.accountId).toBe("default");
    expect(requests[0]!.profileChanged).toBe(true);
  } finally { dispatch.mockRestore(); setAgentRegistryForTests(prior); }
});

for (const edit of ["model", "effort", "account", "standard", "priority"] as const) {
  test(`a displayed Ultrafast stage choice reaches its native generation and pipeline projection: ${edit}`, async () => {
    const { AgentRegistry } = await import("@/lib/agent/registry");
    const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
    const { applyStructuredReconfigure } = await import("@/lib/runtime/structuredReconfigure");
    const { pipelineSwitchFence, switchOperationKey } = await import("./runtimeSwitchFence");
    const { createManagedCodexAccount, listCodexAccounts } = await import("@/lib/accounts/codex");
    const targetAccount = createManagedCodexAccount(`Tier account ${edit}`);
    for (const account of listCodexAccounts()) {
      fs.mkdirSync(account.home, { recursive: true });
      fs.writeFileSync(path.join(account.home, "models_cache.json"), JSON.stringify({ models: ["gpt-6-astra", "gpt-6.1-sol"].map(slug => ({ slug, service_tiers: [{ id: "priority" }, { id: "ultrafast" }] })) }));
    }
    const h = switchHarness();
    h.ports.roleLookup = () => ({ engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "ultrafast", access: "read-only", promptScaffold: "Stage guidance" });
    h.setSeat({ engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "ultrafast", accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
    const lane = await runningStage(h);
    const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, `tier-${edit}.json`));
    const source = switchAccount("codex", "default");
    const sourceId = tierSessionId(`tier-source-${edit}`);
    const transcript = path.join(source.transcriptRoot, `rollout-${sourceId}.jsonl`);
    fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: sourceId, cwd: lane.worktreeDir } }) + "\n", { mode: 0o600 });
    registry.reconcileConversations([{
      engine: "codex", path: transcript, accountId: "default",
      launchProfile: emptyLaunchProfile({ cwd: lane.worktreeDir, title: "Stage tier", model: "gpt-6-astra", effort: "high", fast: true, serviceTier: "ultrafast" }),
      turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: h.ports.now(),
    }]);
    registry.upsert({ key: { engine: "codex", sessionId: sourceId }, artifactPath: transcript,
      cwd: lane.worktreeDir, accountId: "default", status: "idle", host: null, structuredHost: null,
      claimEpoch: 1, claimOwner: null, pendingAction: null });
    const conversationId = registry.conversationForPath(transcript)!.id;
    const records = loadPipelines();
    Object.assign(records[0]!.runs[0]!.attempts[0]!, { conversationId, agentPath: transcript });
    savePipelines(records);
    h.ports.pathForConversation = () => transcript;
    h.ports.conversationIdForPath = () => conversationId;
    h.ports.conversationGeneration = () => {
      const generation = registry.conversation(conversationId)!.generations.at(-1)!;
      return { engine: "codex", model: generation.launchProfile.model, effort: generation.launchProfile.effort, serviceTier: generation.launchProfile.serviceTier ?? null,
        accountId: generation.accountId, sessionId: generation.id, agentPath: generation.path };
    };
    let nativeStarts = 0;
    const nativeProfiles: unknown[] = [];
    h.ports.runtimeSwitchControl = async (_id, _path, action, key, target) => {
      h.operations.set(key, action);
      if (action !== "reconfigure") return;
      await applyStructuredReconfigure({ kind: "reconfigure", operationId: key, conversationId,
        model: target!.model!, effort: target!.effort!, fast: ![null, "standard", "default"].includes(target!.serviceTier), accountId: target!.accountId!, eventSeq: 1 }, {
        registry, validateAccount: async () => {}, resolveAccount: () => ({}) as never, releaseHost: async () => true,
        preflightSource: async (generation, _accounts, assertCurrent) => {
          const { preflightCodexSource } = await import("@/lib/accounts/migration/provider");
          await preflightCodexSource(generation, { resolveTranscriptOwner: () => source }, assertCurrent);
        },
        recover: async () => {
          nativeStarts += 1;
          nativeProfiles.push(registry.conversation(conversationId)!.generations.at(-1)!.launchProfile);
          return { target: null, path: transcript, conversationId, spawned: true };
        },
        migrate: async (id, accountId, store, _owns, _operation, authorize) => {
          await authorize?.();
          let migration = store.conversation(id)!.migration!;
          migration = store.transitionConversationMigration(id, migration.revision, [migration.phase], { phase: "successor-starting" }).migration!;
          const receipt = { operationId: migration.operationId, nativeId: tierSessionId(`tier-successor-${edit}`), path: transcript + ".successor.jsonl", continuityPaths: [], historyHash: "tier-history",
            host: { kind: "codex-app-server" as const, identity: "tier-successor", epoch: 1, verifiedAt: h.ports.now() } };
          store.persistMigrationProviderReceipt(id, migration.revision, migration.operationId, receipt);
          const committed = store.commitSuccessor(id, { id: receipt.nativeId, path: receipt.path, accountId, historyHash: receipt.historyHash, host: receipt.host }, migration.revision, migration.operationId, receipt);
          nativeStarts += 1;
          nativeProfiles.push(committed.generations.at(-1)!.launchProfile);
          return committed;
        },
      });
    };
    const tier = edit === "standard" ? "standard" : edit === "priority" ? "priority" : "ultrafast";
    const body = { action: "override-stage" as const, stageId: "plan", engine: "codex" as const, model: edit === "model" ? "gpt-6.1-sol" : "gpt-6-astra",
      effort: edit === "effort" ? "xhigh" : "high", serviceTier: tier, ...(edit === "account" ? { account: targetAccount.id } : {}), applyNow: true };
    const result = await patchPipeline(lane.id, body, h.ports, { kind: "operator" });
    expect(result.error).toBeUndefined();
    expect(result.runtimeSwitch?.to.serviceTier).toBe(tier);
    expect(pipelineSwitchFence(switchOperationKey(result.runtimeSwitch!, "reconfigure"))!.serviceTier).toBe(tier === "standard" ? null : tier);
    expect(await patchPipeline(lane.id, body, h.ports, { kind: "operator" })).toMatchObject({ replayed: true, runtimeSwitch: { id: result.runtimeSwitch!.id } });
    await tickPipelines([], h.ports);
    const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
    expect(attempt.runtimeSwitches).toHaveLength(1);
    expect(attempt.runtimeSwitches![0]!.phase).toBe("committed");
    expect(nativeStarts).toBe(1);
    expect(nativeProfiles).toEqual([expect.objectContaining({ fast: tier !== "standard" })]);
    expect((nativeProfiles[0] as import("@/lib/accounts/migration/contracts").LaunchProfile).serviceTier ?? null).toBe(tier === "standard" ? null : tier);
    expect(attempt.effectiveRole.serviceTier ?? null).toBe(tier === "standard" ? null : tier);
  });
}
test("a model switch interrupts, reconfigures and continues once, keeping the attempt and receipts", async () => {
  const h = switchHarness(); const requested = await requestSwitch(h);
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("committed");
  expect([...h.operations.values()]).toEqual(["interrupt", "reconfigure"]);
  expect(h.continuations).toHaveLength(1);
  expect(h.continuations[0]?.text).not.toContain("cut by aborted");
  expect(attempt).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, launchId: "launch-1", effectiveRole: { model: "opus" } });
  expect(attempt.providerWait).toBeUndefined();
  expect(attempt.definition?.prompt).toBe("Plan");
  expect(requested.pipeline?.branch).toBe(loadPipelines()[0]?.branch);
});
test("a transcript question after a completed switch keeps ordinary decision admission", async () => {
  const { pipelineRevision } = await import("./store");
  const { drainRuntimeSwitches } = await import("./engine");
  const h = switchHarness(); await requestSwitch(h);
  await tickPipelines([], h.ports);
  h.advance(2000);
  h.ports.conversationAgentActive = async () => false;
  h.setTurn({ turn: "terminal", message: { text: 'Which format?\n```json\n{"status":"needs_decision","findings":[]}\n```', ts: h.wallClock() } });
  await tickPipelines([], h.ports);
  const settled = loadPipelines()[0]!;
  expect(settled.runs[0]!.attempts[0]).toMatchObject({ state: "needs_decision", verdict: { status: "needs_decision" } });
  expect(settled.runs[0]!.attempts[0]!.report).toBeUndefined();
  h.ports.runtimeSwitchSourceUnavailable = () => true;
  await drainRuntimeSwitches(h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toEqual(settled.runs[0]!.attempts);
  const answer = await patchPipeline(settled.id, { action: "resolve-decision", clientRequestId: "format-answer", answer: "Use Markdown.",
    expectedStageId: "plan", expectedAttempt: 1, expectedRevision: pipelineRevision(loadPipelines()[0]!) }, h.ports, { kind: "operator" });
  expect(answer.error).toBeUndefined();
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
});

for (const question of ["transcript", "stage_report"] as const) test(`ordinary retry after completed switch honors deferred runtime and account: ${question}`, async () => {
  const h = switchHarness(); await requestSwitch(h);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("committed");
  h.ports.spawnReceipt = id => id === "launch-1" ? { state: "completed", launchId: id, conversationId: STAGE_CONVERSATION,
    sessionId: "session-1", transcript: STAGE_TRANSCRIPT, paneId: null, accountId: "default" } : null;
  const sourceGeneration = h.ports.conversationGeneration!;
  h.ports.conversationGeneration = id => id === STAGE_CONVERSATION ? sourceGeneration(id) : null;
  h.advance(2000);
  h.ports.conversationAgentActive = async () => false;
  h.setTurn({ turn: "terminal", message: { text: 'Which format?\n```json\n{"status":"needs_decision","findings":[]}\n```', ts: h.wallClock() } });
  if (question === "stage_report") {
    const report = await reportStageCompletion({ verdict: "needs_decision", findings: [], summary: "Which format?" },
      { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
    expect(report.error).toBeUndefined();
  }
  await tickPipelines([], h.ports);
  const settled = loadPipelines()[0]!;
  expect(settled.runs[0]!.attempts[0]).toMatchObject({ state: "needs_decision", verdict: { status: "needs_decision" } });
  expect(!!settled.runs[0]!.attempts[0]!.report).toBe(question === "stage_report");
  const override = await patchPipeline(settled.id, { action: "override-stage", stageId: "plan", model: "sonnet", account: "retry-target" }, h.ports);
  expect(override.error).toBeUndefined();
  const retry = await patchPipeline(settled.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports);
  expect(retry.error).toBeUndefined();
  h.ports.conversationAgentActive = async () => true;
  h.setTurn({ turn: "busy", message: null, lastRecordAt: h.wallClock() });
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempts = lane.runs[0]!.attempts;
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toMatchObject({ n: 2, state: "running", effectiveRole: { model: "sonnet" },
    definition: { account: "retry-target" }, accountId: "retry-target" });
  expect(h.spawnInputs[1]).toMatchObject({ cwd: settled.worktreeDir, requestedAccountId: "retry-target", role: { model: "sonnet" } });
  expect(attempts[0]!.runtimeSwitches?.[0]?.retry).toBeUndefined();
  expect(lane.branch).toBe(settled.branch);
  expect(h.continuations).toHaveLength(1);
});

test("a mechanical switch park requires retry retirement before a decision continuation", async () => {
  const { pipelineRevision } = await import("./store");
  const h = switchHarness(); await requestSwitch(h);
  h.ports.runtimeSwitchControl = async () => { throw new Error("structured control unavailable"); };
  h.advance(10 * 60_000 + 1);
  await tickPipelines([], h.ports);
  const settled = loadPipelines()[0]!;
  expect(settled.runs[0]!.attempts[0]!.verdict?.status).toBe("needs_decision");
  const answer = await patchPipeline(settled.id, { action: "resolve-decision", clientRequestId: "unsafe-answer", answer: "Continue.",
    expectedStageId: "plan", expectedAttempt: 1, expectedRevision: pipelineRevision(settled) }, h.ports, { kind: "operator" });
  expect(answer.error).toContain("retry-stage");
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect((await patchPipeline(settled.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports)).error).toBeUndefined();
});
test("concurrent requests replay one target and refuse a different target", async () => {
  const h = switchHarness(); const first = await requestSwitch(h); const id = first.pipeline!.id;
  const replay = await patchPipeline(id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports);
  expect(replay).toMatchObject({ replayed: true, runtimeSwitch: { id: first.runtimeSwitch!.id } });
  const conflict = await patchPipeline(id, { action: "override-stage", stageId: "plan", model: "sonnet", applyNow: true }, h.ports);
  expect(conflict).toMatchObject({ status: 409, code: "RUNTIME_SWITCH_IN_PROGRESS" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toHaveLength(1);
});
test("a no-op switch stops re-admitting its pending continuation", async () => {
  const h = switchHarness();
  h.ports.runtimeSwitchControl = async (_id, _path, action) => action === "reconfigure" ? "already-current" : undefined;
  let admissions = 0;
  h.ports.resumeSeveredTurn = async input => {
    admissions++;
    h.deliveries.set(input.clientMessageId, { state: "pending", at: h.ports.now() });
    return true;
  };
  await requestSwitch(h);
  await tickPipelines([], h.ports);
  h.advance(1000);
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(admissions).toBe(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("continuing");
});

test("an unverified no-op continuation accepts retry and retains its cleanup fence", async () => {
  const h = switchHarness();
  h.ports.runtimeSwitchControl = async (_id, _path, action) => action === "reconfigure" ? "already-current" : undefined;
  h.ports.runtimeSwitchDelivery = (_id, key) => {
    const delivery = h.deliveries.get(key);
    return delivery ? { ...delivery, duplicateRisk: true, error: "arrival is unverified" } : { state: "pending" };
  };
  h.ports.resumeSeveredTurn = async input => {
    h.continuations.push(input);
    h.deliveries.set(input.clientMessageId, { state: "failed", at: h.ports.now() });
    return true;
  };
  const requested = await requestSwitch(h);
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("continuing");
  h.ports.spawnReceipt = () => ({ state: "completed", launchId: "launch-1" } as never);
  h.ports.retireRuntimeSwitch = async () => "continuation retirement pending";
  expect((await patchPipeline(requested.pipeline!.id, {
    action: "retry-stage", stageId: "plan", launchId: "launch-1", expectedStageId: "plan", expectedAttempt: 1,
  }, h.ports)).error).toBeUndefined();
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect(h.spawnCount()).toBe(1);
});

for (const parked of [false, true]) test(`a refused no-op continuation settles promptly and allows retry (parked=${parked})`, async () => {
  const h = switchHarness();
  h.ports.runtimeSwitchControl = async (_id, _path, action) => action === "reconfigure" ? "already-current" : undefined;
  h.setOutcome("pending"); // A no-op never wrote a reconfigure receipt.
  h.ports.resumeSeveredTurn = async input => {
    h.continuations.push(input);
    h.deliveries.set(input.clientMessageId, { state: "failed", at: h.ports.now() });
    return true;
  };
  const requested = await requestSwitch(h);
  await tickPipelines([], h.ports);
  if (parked) {
    const rows = loadPipelines();
    rows[0]!.state = "needs_decision";
    rows[0]!.runs[0]!.attempts[0]!.state = "needs_decision";
    savePipelines(rows);
  }
  const restarted = await import(`./engine?terminal-noop=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("continuation failed") });
  expect(lane.runs[0]!.attempts[0]!.runtimeSwitches?.[0]).toMatchObject({ phase: "failed", settledAt: h.ports.now() });
  expect(h.continuations).toHaveLength(2);
  h.ports.spawnReceipt = () => ({ state: "completed", launchId: "launch-1" } as never);
  const retry = await restarted.patchPipeline(requested.pipeline!.id, {
    action: "retry-stage", stageId: "plan", launchId: "launch-1", expectedStageId: "plan", expectedAttempt: 1,
  }, h.ports);
  expect(retry.error).toBeUndefined();
});
for (const outcome of ["no-op", "failed"] as const) for (const parked of [false, true]) test(`a ${outcome} continuation refused before admission settles without waiting for its deadline (parked=${parked})`, async () => {
  const h = switchHarness();
  if (outcome === "no-op") {
    h.ports.runtimeSwitchControl = async (_id, _path, action) => action === "reconfigure" ? "already-current" : undefined;
    h.setOutcome("pending");
  } else {
    const { listCodexAccounts } = await import("@/lib/accounts/codex");
    for (const account of listCodexAccounts()) {
      fs.mkdirSync(account.home, { recursive: true });
      fs.writeFileSync(path.join(account.home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-astra", service_tiers: [{ id: "priority" }] }] }));
    }
    h.ports.roleLookup = () => ({ engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "standard", access: "read-only", promptScaffold: "Stage guidance" });
    h.setSeat({ engine: "codex", model: "gpt-6-astra", effort: "high", serviceTier: "standard", accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
    h.setOutcome("failed");
  }
  h.ports.runtimeSwitchDelivery = () => ({ state: "pending", admitted: false });
  let provenRefusal = !parked;
  h.ports.resumeSeveredTurn = async input => {
    h.continuations.push(input);
    input.onRefused?.("fixture ownership is unavailable", provenRefusal ? "refused" : undefined);
    return false;
  };
  const requested = await requestSwitch(h, outcome === "failed" ? { model: "gpt-6-astra", serviceTier: "priority" } : {});
  expect(requested.error).toBeUndefined();
  await tickPipelines([], h.ports);
  if (parked) {
    const rows = loadPipelines();
    expect(rows[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("switching");
    rows[0]!.state = "needs_decision";
    rows[0]!.runs[0]!.attempts[0]!.state = "needs_decision";
    savePipelines(rows);
  }
  provenRefusal = true;
  const restarted = await import(`./engine?admission-refusal=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("fixture ownership is unavailable") });
  expect(lane.runs[0]!.attempts[0]!.runtimeSwitches?.[0]).toMatchObject({ phase: "failed", settledAt: h.ports.now() });
  h.ports.spawnReceipt = () => ({ state: "completed", launchId: "launch-1" } as never);
  const retry = await patchPipeline(requested.pipeline!.id, {
    action: "retry-stage", stageId: "plan", launchId: "launch-1", expectedStageId: "plan", expectedAttempt: 1,
  }, h.ports);
  expect(retry.error).toBeUndefined();
});

for (const outcome of ["no-op", "failed"] as const) for (const proof of ["untracked", "transport-uncertain"] as const) test(`an uncertain ${outcome} admission retains its fence after the deadline (${proof})`, async () => {
  const h = switchHarness();
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { defaultPipelinePorts } = await import("./engine");
  const prior = agentRegistry();
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "untracked-refusal-registry.json"));
  setAgentRegistryForTests(registry);
  try {
    if (outcome === "no-op") h.ports.runtimeSwitchControl = async (_id, _path, action) => action === "reconfigure" ? "already-current" : undefined;
    else h.setOutcome("failed");
    h.ports.runtimeSwitchDelivery = proof === "untracked" ? defaultPipelinePorts().runtimeSwitchDelivery
      : () => ({ state: "pending", admitted: false });
    h.ports.resumeSeveredTurn = async input => {
      input.onRefused?.("fixture admission is unverified", "refused");
      if (proof === "transport-uncertain") input.onUncertain?.();
      return false;
    };
    const requested = await requestSwitch(h);
    await tickPipelines([], h.ports);
    h.advance(11 * 60_000);
    await tickPipelines([], h.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("switching");
    h.ports.spawnReceipt = () => ({ state: "completed", launchId: "launch-1" } as never);
    h.ports.retireRuntimeSwitch = async () => "continuation retirement pending";
    expect((await patchPipeline(requested.pipeline!.id, {
      action: "retry-stage", stageId: "plan", launchId: "launch-1", expectedStageId: "plan", expectedAttempt: 1,
    }, h.ports)).error).toBeUndefined();
    await tickPipelines([], h.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
    expect(h.spawnCount()).toBe(1);
  } finally { setAgentRegistryForTests(prior); }
});

for (const parked of [false, true]) test(`a refused rollback continuation closes a failed reconfigure immediately (parked=${parked})`, async () => {
  const h = switchHarness();
  h.setOutcome("pending");
  h.ports.runtimeSwitchDelivery = (_id, key) => h.deliveries.get(key) ?? { state: "pending", admitted: false };
  h.ports.resumeSeveredTurn = async input => {
    h.continuations.push(input);
    if (input.clientMessageId.endsWith("rollback")) {
      input.onRefused?.("fixture rollback ownership is unavailable", "refused");
      return false;
    }
    h.deliveries.set(input.clientMessageId, { state: "failed", at: h.ports.now() });
    return true;
  };
  const requested = await requestSwitch(h);
  await tickPipelines([], h.ports);
  if (parked) {
    const rows = loadPipelines();
    rows[0]!.state = "needs_decision";
    rows[0]!.runs[0]!.attempts[0]!.state = "needs_decision";
    savePipelines(rows);
  }
  h.setOutcome("failed");
  const restarted = await import(`./engine?rollback-refusal=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane.state).toBe("needs_decision");
  expect(lane.stateDetail).toContain("fixture rollback ownership is unavailable");
  expect(lane.runs[0]!.attempts[0]!.runtimeSwitches?.[0]).toMatchObject({ phase: "failed", rollback: true, settledAt: h.ports.now() });
  expect(h.continuations).toHaveLength(2);
  expect(h.continuations[1]!.clientMessageId).toContain("rollback");
  h.ports.spawnReceipt = () => ({ state: "completed", launchId: "launch-1" } as never);
  const retry = await restarted.patchPipeline(requested.pipeline!.id, {
    action: "retry-stage", stageId: "plan", launchId: "launch-1", expectedStageId: "plan", expectedAttempt: 1,
  }, h.ports);
  expect(retry.error).toBeUndefined();
});

test("persisted switching replays deterministic operations and owes only one continuation", async () => {
  const h = switchHarness(); h.setOutcome("pending"); await requestSwitch(h);
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect([...h.operations.values()]).toEqual(["interrupt", "reconfigure"]);
  expect(h.continuations).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait).toBeUndefined();
  h.setOutcome("applied"); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("committed");
});
test("a failed account switch releases the hold and delivers a keyed rollback", async () => {
  const h = switchHarness(); h.setOutcome("failed");
  h.ports.resumeSeveredTurn = async input => { h.continuations.push(input); h.deliveries.set(input.clientMessageId, { state: input.clientMessageId.endsWith("rollback") ? "delivered" : "failed", at: new Date(h.wallClock()+1).toISOString() }); return true; };
  await requestSwitch(h); await tickPipelines([], h.ports);
  h.setSeat({ engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
  await tickPipelines([], h.ports);
  expect(h.operations.get("cancel")).toBe("cancel");
  expect(h.continuations.filter(item => item.clientMessageId.endsWith("rollback"))).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!).toMatchObject({ n: 1, effectiveRole: { model: "fable" }, runtimeSwitches: [{ phase: "rolled-back" }] });
});
test("a delivered failed switch cannot settle on a source account after its project authorization is revoked", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  let allowed = ["default"];
  h.ports.allowedAccountIds = () => allowed;
  const readOutcome = h.ports.runtimeSwitchOutcome!;
  h.ports.runtimeSwitchOutcome = async (...args) => {
    const outcome = await readOutcome(...args);
    if (outcome?.state === "failed") allowed = ["other"];
    return outcome;
  };
  await requestSwitch(h);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("switching");
  h.setOutcome("failed");
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(lane.state).toBe("needs_decision");
  expect(lane.stateDetail).toContain("source account is no longer allowed");
  expect(attempt.accountId).toBe("default");
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("switching");
});
test("an externally superseded continuation cannot adopt an account outside project policy", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.allowedAccountIds = () => ["default"];
  const readOutcome = h.ports.runtimeSwitchOutcome!;
  h.ports.runtimeSwitchOutcome = async (...args) => {
    const outcome = await readOutcome(...args);
    if (outcome?.state === "superseded") {
      h.setSeat({ engine: "claude", model: "sonnet", effort: "high", serviceTier: null, accountId: "outside", sessionId: "session-external", agentPath: STAGE_TRANSCRIPT });
    }
    return outcome;
  };
  await requestSwitch(h);
  await tickPipelines([], h.ports);
  h.setOutcome("superseded");
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(lane.state).toBe("needs_decision");
  expect(lane.stateDetail).toContain("actual account is no longer allowed");
  expect(attempt.accountId).toBe("default");
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("continuing");
});
test("apply now refuses prompt edits, reports and unrelated agents", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  expect(await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", prompt: "Changed", applyNow: true }, h.ports)).toMatchObject({ status: 400 });
  expect(await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports, { kind: "agent", conversationId: "conversation_unrelated", role: "builder" })).toMatchObject({ status: 403 });
});

test("engine change stops before spawning and keeps the slot, access and attempt", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  const calls: string[] = []; let input: Parameters<PipelinePorts["spawnAgent"]>[0] | undefined;
  h.ports.allowedAccountIds = () => ["default"];
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine: "codex", accountId: "default", kind: "default", home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: {} } } as never);
  h.ports.stopStageAgent = async () => { calls.push("stop"); return { outcome: "stopped" }; };
  h.ports.spawnAgent = async (value, reserved) => { calls.push("spawn"); input = value; await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" }); return { launchId: "launch-new", conversationId: "conversation_new", accountId: "default", sessionId: "session-new", transcript: "/codex/new.jsonl", paneId: null }; };
  const request = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", engine: "codex", model: "gpt-6.1-sol", effort: "high", applyNow: true }, h.ports);
  expect(request.error).toBeUndefined();
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.stateDetail).not.toContain("waiting:");
  expect(calls).toEqual(["stop", "spawn"]);
  expect(input).toMatchObject({ supersedes: STAGE_CONVERSATION, membership: { slot: "plan:1", round: 1 }, runtimeProfile: { access: "read-only", sandbox: "full" } });
  expect(Buffer.byteLength(input!.prompt)).toBeLessThanOrEqual(32000);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!).toMatchObject({ n: 1, conversationId: "conversation_new", runtimeSwitches: [{ mode: "handoff", phase: "committed" }] });
});

test("runtime switch retirement answers from keyed memberships without a whole snapshot", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { runtimeSwitchRetirementReason } = await import("./runtimeSwitchFence");
  const h = switchHarness(); const chosen = await requestSwitch(h);
  const filename = path.join(process.env.LLV_STATE_DIR!, "retirement-keyed.json");
  const transcript = path.join(process.env.LLV_STATE_DIR!, "retirement-keyed.jsonl"); fs.writeFileSync(transcript, "");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const conversation = registry.ensureConversation("claude", transcript, "default");
    registry.rememberMembership(conversation.id, { kind: "pipeline", containerId: chosen.pipeline!.id, role: "architect", slot: "plan:1",
      stageId: "plan", stageOrder: 0, round: 1, parentConversationId: null });
    const rows = loadPipelines(); const attempt = rows[0]!.runs[0]!.attempts[0]!;
    attempt.conversationId = conversation.id; attempt.runtimeSwitches![0]!.from.conversationId = conversation.id;
    savePipelines(rows);
    expect((await patchPipeline(chosen.pipeline!.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports)).error).toBeUndefined();
    /* The delivery controller asks this inside writer admission. A whole
       snapshot there rebuilt every collection of retained history: 1–3.5 s
       loop slices on a production-sized registry copy. */
    const wholeSnapshot = spyOn(registry, "readOnlySnapshot").mockImplementation(() => {
      throw new Error("runtime switch retirement materialized the whole registry");
    });
    try {
      expect(runtimeSwitchRetirementReason(conversation.id, registry)).toContain("withdrew");
      expect(runtimeSwitchRetirementReason("conversation_unrelated", registry)).toBeNull();
      expect(runtimeSwitchRetirementReason("/claude/not-a-conversation.jsonl", registry)).toBeNull();
      expect(wholeSnapshot).not.toHaveBeenCalled();
    } finally { wholeSnapshot.mockRestore(); }
  } finally { registry.close(); }
});

test("switch-owned teardown preserves a failed operator stop through compaction", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { hasRuntimeSwitchKill, switchOperationKey } = await import("./runtimeSwitch");
  const h = switchHarness();
  const pipeline = await runningStage(h);
  const filename = path.join(process.env.LLV_STATE_DIR!, "switch-stop-custody.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: h.wallClock });
  const sessionKey = { engine: "claude" as const, sessionId: "switch-stop-session" };
  journal.executeOperation({ kind: "kill", operationId: "real-operator-stop", idempotencyKey: "real-operator-stop", conversationId: STAGE_CONVERSATION, sessionKey, origin: { kind: "operator" } });
  journal.transitionOperation("real-operator-stop", "failed");
  h.ports.allowedAccountIds = () => ["default"];
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine: "codex", accountId: "default", kind: "default", home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: {} } } as never);
  h.ports.stopStageAgent = async (target, options) => {
    const operationId = options!.operationId!;
    journal.executeOperation({ kind: "kill", operationId, idempotencyKey: operationId, conversationId: target.conversationId!, sessionKey,
      origin: options?.automatic ? { kind: "agent", role: "pipeline" } : { kind: "operator" } });
    journal.transitionOperation(operationId, "delivered");
    return { outcome: "stopped" };
  };
  h.ports.spawnAgent = async (_input, reserved) => {
    await reserved({ launchId: "launch-switch-successor", conversationId: "conversation_switch_successor", accountId: "default" });
    return { launchId: "launch-switch-successor", conversationId: "conversation_switch_successor", accountId: "default", sessionId: "switch-successor", transcript: "/codex/switch-successor.jsonl", paneId: null };
  };
  try {
    expect((await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", engine: "codex", model: "gpt-6.1-sol", applyNow: true }, h.ports)).error).toBeUndefined();
    await tickPipelines([], h.ports);
    const record = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!;
    expect(record.phase).toBe("committed");
    journal.append({ scope: { type: "session", id: STAGE_CONVERSATION }, kind: "delta", payload: { text: "later history" } });
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    const client = { effectBatch: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor), operationStatus: async id => journal.operationResult(id) } as import("@/lib/runtime/client").RuntimeHostClient;
    expect(await hasRuntimeSwitchKill(client, STAGE_CONVERSATION, new Date(h.wallClock() - 1).toISOString(),
      [switchOperationKey(record, "stop"), switchOperationKey(record, "stop-launch")], true)).toBe(true);
  } finally { journal.close(); }
});

test("quota-neutral switches suppress their own abort notice and old verdicts", async () => {
  const h = switchHarness(); await requestSwitch(h); const cut = h.wallClock();
  await tickPipelines([], h.ports);
  h.setTurn({ turn: "terminal", message: { text: '```json\n{"status":"pass","findings":[]}\n```', ts: cut }, terminalProviderMessage: { text: "aborted", errorClass: "turn_aborted", ts: cut } });
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.state).toBe("running"); expect(attempt.providerWait).toBeUndefined();
  h.setTurn({ turn: "terminal", message: { text: '```json\n{"status":"pass","findings":[]}\n```', ts: cut + 2 } });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
});
test("a failed profile-only switch with a delivered continuation sends no rollback", async () => {
  const h = switchHarness(); h.setOutcome("failed"); await requestSwitch(h); await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("rolled-back");
});
test("a superseding runtime selection follows its actual generation and one continuation", async () => {
  const h = switchHarness(); h.setOutcome("superseded"); await requestSwitch(h); await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!).toMatchObject({ effectiveRole: { model: "opus" }, runtimeSwitches: [{ phase: "superseded" }] });
});
test("budget expiry cancels the accepted switch and rolls back with one continuation", async () => {
  const h = switchHarness(); h.setOutcome("pending"); await requestSwitch(h); await tickPipelines([], h.ports);
  h.advance(10 * 60_000); await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.operations.get("cancel")).toBe("cancel");
  expect(h.continuations).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("rolled-back");
});
test("a cancellation that cannot be confirmed parks with its reason", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.cancelRuntimeSwitch = async () => { throw new Error("switch has already started"); };
  await requestSwitch(h); await tickPipelines([], h.ports); h.advance(10 * 60_000); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision", stateDetail: expect.stringContaining("switch has already started") });
  expect(h.continuations).toHaveLength(1);
});
test("retry-stage persists pending cleanup while a parked switch owns its continuation, including after engine restart", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.cancelRuntimeSwitch = async () => { throw new Error("switch has already started"); };
  const requested = await requestSwitch(h);
  await tickPipelines([], h.ports); h.advance(10 * 60_000); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  // The retry receipt is complete, yet the accepted switch and queued continuation remain owned.
  h.ports.spawnReceipt = () => ({ state: "completed", launchId: "launch-1" } as never);
  const restarted = await import(`./engine?retry-fence-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  const retry = await restarted.patchPipeline(requested.pipeline!.id, {
    action: "retry-stage", stageId: "plan", launchId: "launch-1", expectedStageId: "plan", expectedAttempt: 1,
  }, h.ports);
  expect(retry.error).toBeUndefined();
  h.ports.retireRuntimeSwitch = async () => "continuation retirement pending";

  // Accepted retry persists while its old producers remain unresolved.
  await restarted.tickPipelines([], h.ports); await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane.runs[0]!.attempts).toHaveLength(1);
  expect(lane.runs[0]!.attempts[0]!.runtimeSwitches?.[0]).toMatchObject({ phase: "failed", retry: { pendingReason: expect.stringContaining("retirement pending") }, continuationDispatch: { key: expect.any(String) } });
  expect(lane.cursor).toMatchObject({ stageId: "plan", state: "running" });
  expect(h.continuations).toHaveLength(1);
});
test("a dead-host switch accepts retry while a surviving child prevents its replacement", async () => {
  const h = switchHarness();
  const requested = await requestSwitch(h);
  let stops = 0;
  h.ports.runtimeSwitchControl = async () => { throw new Error("structured control unavailable"); };
  h.ports.conversationTurnInterrupted = async () => "dead";
  h.ports.stopStageAgent = async () => { stops++; return { outcome: "unconfirmed", operationId: "owned-stop", detail: "child is still running" }; };
  await tickPipelines([], h.ports);
  const old = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(old.verdict?.status).toBe("needs_decision");
  expect(old.completedAt).toBe(h.ports.now());
  expect(old.runtimeSwitches![0]!.retry?.pendingReason).toContain("child is still running");
  const restarted = await import(`./engine?retry-open-switch=${crypto.randomUUID()}`) as typeof import("./engine");
  const retry = await restarted.patchPipeline(requested.pipeline!.id, {
    action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1,
  }, h.ports);
  expect(retry.error).toBeUndefined();
  await restarted.tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect(stops).toBeGreaterThan(0);
  expect(h.spawnCount()).toBe(1);
  h.ports.stopStageAgent = async () => ({ outcome: "not-running" });
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  expect(h.spawnCount()).toBe(2);
});
test("a late successful parked switch accepts its successor verdict once after engine restart", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.cancelRuntimeSwitch = async () => { throw new Error("switch has already started"); };
  const requested = await requestSwitch(h);
  await tickPipelines([], h.ports);
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  h.setOutcome("applied");
  h.setSeat({ engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-fork", agentPath: STAGE_TRANSCRIPT });
  h.setTurn({ turn: "terminal", turnStartedAt: h.wallClock() + 2, message: { text: "Completed in the fork", ts: h.wallClock() + 3 }, lastRecordAt: h.wallClock() + 3 });
  const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Completed in the fork" },
    { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  expect(report.error).toBeUndefined();

  const restarted = await import(`./engine?late-switch-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("committed");
  expect(attempt).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, effectiveRole: { model: "opus" }, verdict: { status: "pass" } });
  expect(attempt.report?.calls).toBe(1);
  expect(attempt.runtimeSwitches).toHaveLength(1);
  expect(h.spawnCount()).toBe(1);
  expect(requested.pipeline!.runs[0]!.attempts[0]!.n).toBe(1);
});
test("a parked fork with a failed send uses one replacement continuation after its outcome settles", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.cancelRuntimeSwitch = async () => { throw new Error("switch has already started"); };
  let firstKey: string | null = null;
  h.ports.resumeSeveredTurn = async input => {
    if (firstKey === null) {
      firstKey = input.clientMessageId;
      h.continuations.push(input);
      h.deliveries.set(input.clientMessageId, { state: "failed", at: new Date(h.wallClock() + 1).toISOString() });
    } else if (input.clientMessageId !== firstKey) {
      h.continuations.push(input);
      h.deliveries.set(input.clientMessageId, { state: "delivered", at: new Date(h.wallClock() + 1).toISOString() });
    }
    return true;
  };
  const requested = await requestSwitch(h);
  await tickPipelines([], h.ports);
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  h.setOutcome("applied");
  h.setSeat({ engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-fork", agentPath: STAGE_TRANSCRIPT });
  const restarted = await import(`./engine?late-send-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const continuationKeys = h.continuations.map(item => item.clientMessageId);
  expect(continuationKeys).toHaveLength(2);
  expect(new Set(continuationKeys).size).toBe(2);
  expect(continuationKeys[1]).toContain("continue-2");
  expect(h.deliveries.get(continuationKeys[1]!)?.state).toBe("delivered");

  h.setTurn({ turn: "terminal", turnStartedAt: h.wallClock() + 2, message: { text: "Completed after retry", ts: h.wallClock() + 3 }, lastRecordAt: h.wallClock() + 3 });
  const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Completed after retry" },
    { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  expect(report.error).toBeUndefined();
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("committed");
  expect(attempt).toMatchObject({ n: 1, effectiveRole: { model: "opus" }, verdict: { status: "pass" }, report: { calls: 1 } });
  expect(attempt.runtimeSwitches).toHaveLength(1);
  expect(h.spawnCount()).toBe(1);
  expect(requested.pipeline!.runs[0]!.attempts[0]!.n).toBe(1);
});
test.each(["completed", "failed", "killed"] as const)("stage projection keeps reserved handoff runtime coherent through a %s outcome", async (outcome) => {
  const { pipelineStageRead } = await import("@/lib/mcp/compactAnswers");
  const h = switchHarness();
  h.ports.resolveProjectSpawn = engine => ({ kind: "available", account: { accountId: engine === "codex" ? "target-account" : "default" } } as never);
  const requested = await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol" });
  expect(requested.error).toBeUndefined();
  const read = () => pipelineStageRead(loadPipelines()[0]!, "plan").attempt!;
  expect(read().runtime).toEqual({ engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", serviceTierSource: null });
  let receipt: ReturnType<PipelinePorts["spawnReceipt"]> = null;
  let launches = 0;
  h.ports.spawnReceipt = () => receipt;
  h.ports.spawnAgent = async (_input, reserved) => {
    launches++;
    await reserved({ launchId: "projection-launch", conversationId: "conversation_projection", accountId: "target-account" });
    throw new Error("launch acknowledgement lost");
  };
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({
    accountId: "target-account", effectiveRole: { engine: "claude", model: "fable" },
    runtimeSwitches: [{ mode: "handoff", phase: "switching" }],
  });
  expect(read().runtime).toBeNull();
  receipt = { state: "starting", launchId: "projection-launch", conversationId: "conversation_projection" } as never;
  const restarted = await import(`./engine?projection-restart=${outcome}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  expect(read().runtime).toBeNull();
  expect(launches).toBe(1);

  if (outcome === "killed") {
    // A terminal switch failure can retain the reserved successor identities.
    h.ports.runtimeSwitchKilled = async () => true;
    await restarted.tickPipelines([], h.ports);
    expect(read().runtimeSwitch?.phase).toBe("failed");
    expect(read().runtime).toBeNull();
    expect(launches).toBe(1);
    return;
  }
  receipt = { state: outcome, launchId: "projection-launch", conversationId: "conversation_projection", accountId: "target-account",
    sessionId: "projection-session", transcript: "/codex/projection.jsonl", paneId: null, ...(outcome === "failed" ? { error: "launch refused" } : {}) } as never;
  if (outcome === "completed") h.setSeat({ engine: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: null,
    accountId: "target-account", sessionId: "projection-session", agentPath: "/codex/projection.jsonl" });
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  expect(read().runtimeSwitch?.phase).toBe(outcome === "completed" ? "committed" : "rolled-back");
  expect(read().runtime).toEqual(outcome === "completed"
    ? { engine: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: null, accountId: "target-account", serviceTierSource: null }
    : { engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", serviceTierSource: null });
  expect(launches).toBe(1);
});

test("a completed parked handoff receipt settles its successor after engine restart", async () => {
  const h = switchHarness();
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  const requested = await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol" });
  let receipt: ReturnType<PipelinePorts["spawnReceipt"]> = null;
  let handoffCalls = 0;
  h.ports.spawnReceipt = () => receipt;
  h.ports.spawnAgent = async (_input, reserved) => {
    handoffCalls++;
    await reserved({ launchId: "launch-handoff", conversationId: "conversation_fork", accountId: "default" });
    throw new Error("launch acknowledgement lost");
  };
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ conversationId: "conversation_fork", launchId: "launch-handoff", runtimeSwitches: [{ mode: "handoff", phase: "switching" }] });
  // The handoff stopped its own source. That expected death must leave the
  // reserved successor alone while its original launch is still progressing.
  h.ports.runtimeSwitchSourceUnavailable = id => id === STAGE_CONVERSATION;
  receipt = { state: "starting", launchId: "launch-handoff", conversationId: "conversation_fork" } as never;
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry).toBeUndefined();
  expect(handoffCalls).toBe(1);
  receipt = null;
  h.ports.stopStageAgent = async () => ({ outcome: "unconfirmed", operationId: null, detail: "receipt still pending" });
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  receipt = { state: "completed", launchId: "launch-handoff", conversationId: "conversation_fork", accountId: "default",
    sessionId: "session-fork", transcript: "/codex/fork.jsonl", paneId: null } as never;
  h.setTurn({ turn: "terminal", turnStartedAt: h.wallClock() + 2, message: { text: "Finished handoff", ts: h.wallClock() + 3 }, lastRecordAt: h.wallClock() + 3 });
  const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Finished handoff" },
    { kind: "agent", conversationId: "conversation_fork", role: "builder" }, h.ports);
  expect(report.error).toBeUndefined();

  const restarted = await import(`./engine?handoff-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("committed");
  expect(attempt).toMatchObject({ n: 1, launchId: "launch-handoff", conversationId: "conversation_fork", verdict: { status: "pass" } });
  expect(attempt.report?.calls).toBe(1);
  expect(handoffCalls).toBe(1);
  expect(h.spawnCount()).toBe(1);
  expect(requested.pipeline!.runs[0]!.attempts[0]!.n).toBe(1);
});
test("a late failed reconfigure restores the authorized source continuation and its verdict", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.cancelRuntimeSwitch = async () => { throw new Error("switch has already started"); };
  const requested = await requestSwitch(h);
  await tickPipelines([], h.ports);
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  h.setOutcome("failed");
  h.setTurn({ turn: "terminal", turnStartedAt: h.wallClock() + 2, message: { text: "Finished on source runtime", ts: h.wallClock() + 3 }, lastRecordAt: h.wallClock() + 3 });
  const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Finished on source runtime" },
    { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  expect(report.error).toBeUndefined();

  const restarted = await import(`./engine?late-failure-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("rolled-back");
  expect(attempt).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, effectiveRole: { model: "fable" }, verdict: { status: "pass" } });
  expect(attempt.report?.calls).toBe(1);
  expect(h.continuations).toHaveLength(1);
  expect(h.spawnCount()).toBe(1);
  expect(requested.pipeline!.runs[0]!.attempts[0]!.n).toBe(1);
});
test("a parked handoff resumes after the original stop is confirmed", async () => {
  const h = switchHarness();
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  const requested = await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol" });
  let stopConfirmed = false;
  let handoffCalls = 0;
  h.ports.stopStageAgent = async () => stopConfirmed
    ? { outcome: "stopped" }
    : { outcome: "unconfirmed", operationId: null, detail: "host stop is unconfirmed" };
  h.ports.spawnAgent = async (_input, reserved) => {
    handoffCalls++;
    await reserved({ launchId: "launch-resumed-handoff", conversationId: "conversation_fork", accountId: "default" });
    return { launchId: "launch-resumed-handoff", conversationId: "conversation_fork", sessionId: "session-fork",
      "transcript": "/codex/fork.jsonl", paneId: null, accountId: "default" } as never;
  };
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("cutting");
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  stopConfirmed = true;
  const restarted = await import(`./engine?cutting-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(lane.state).toBe("running");
  expect(attempt).toMatchObject({ n: 1, state: "running", launchId: "launch-resumed-handoff", conversationId: "conversation_fork", runtimeSwitches: [{ phase: "committed" }] });
  expect(handoffCalls).toBe(1);
  expect(h.spawnCount()).toBe(1);
  expect(requested.pipeline!.runs[0]!.attempts[0]!.n).toBe(1);
});
test("a late failed handoff receipt restores the authorized source conversation", async () => {
  const h = switchHarness();
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  const requested = await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol" });
  let receipt: ReturnType<PipelinePorts["spawnReceipt"]> = null;
  h.ports.spawnReceipt = () => receipt;
  h.ports.spawnAgent = async (_input, reserved) => {
    await reserved({ launchId: "launch-failed-handoff", conversationId: "conversation_fork", accountId: "default" });
    throw new Error("launch acknowledgement lost");
  };
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("switching");
  const prematureReport = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Unverified successor" },
    { kind: "agent", conversationId: "conversation_fork", role: "builder" }, h.ports);
  expect(prematureReport).toMatchObject({ status: 409, code: "STAGE_REPORT_RUNTIME_SWITCH" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.report).toBeUndefined();
  h.ports.stopStageAgent = async () => ({ outcome: "unconfirmed", operationId: null, detail: "receipt still pending" });
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  receipt = { state: "failed", launchId: "launch-failed-handoff", conversationId: "conversation_fork", accountId: "default", error: "spawn refused" } as never;
  const restarted = await import(`./engine?failed-handoff-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(lane.state).toBe("running");
  expect(attempt.runtimeSwitches?.[0]?.phase).toBe("rolled-back");
  expect(attempt).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, launchId: "launch-1", state: "running", effectiveRole: { engine: "claude", model: "fable" } });
  expect(h.continuations).toHaveLength(1);
  expect(h.spawnCount()).toBe(1);
  expect(requested.pipeline!.runs[0]!.attempts[0]!.n).toBe(1);
});
test("a parked handoff rollback with no successor launch settles on the source's late delivery and accepts its verdict once", async () => {
  const h = switchHarness();
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  /* The source accepts the keyed continuation and delivers it only later. */
  h.ports.resumeSeveredTurn = async (input) => {
    if (!h.deliveries.has(input.clientMessageId)) {
      h.continuations.push(input);
      h.deliveries.set(input.clientMessageId, { state: "pending", at: new Date(h.wallClock()).toISOString() });
    }
    return true;
  };
  const requested = await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol" });
  let handoffCalls = 0;
  h.ports.spawnAgent = async () => { handoffCalls++; throw new Error("target unavailable"); };
  await tickPipelines([], h.ports);
  const rolling = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(rolling.runtimeSwitches?.[0]).toMatchObject({ phase: "continuing", rollback: true, launch: { launchId: null } });
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  const parkedLane = loadPipelines()[0]!;
  expect(parkedLane).toMatchObject({ state: "needs_decision" });
  const { worktreeDir, branch } = parkedLane;

  /* Still pending after a restart: the lane keeps waiting and nothing is sent again. */
  const early = await import(`./engine?rollback-pending-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await early.tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("continuing");

  const key = h.continuations[0]!.clientMessageId;
  h.deliveries.set(key, { state: "delivered", at: new Date(h.wallClock() + 1).toISOString() });
  h.setSeat({ engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
  h.setTurn({ turn: "busy", turnStartedAt: h.wallClock() + 2, message: null, lastRecordAt: h.wallClock() + 2 });
  const restarted = await import(`./engine?rollback-delivered-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(lane).toMatchObject({ state: "running", worktreeDir, branch });
  expect(attempt.runtimeSwitches?.[0]).toMatchObject({ phase: "rolled-back", rollback: true, launch: { launchId: null } });
  expect(attempt).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, launchId: "launch-1", state: "running", effectiveRole: { engine: "claude", model: "fable" } });

  h.setTurn({ turn: "terminal", turnStartedAt: h.wallClock() + 2, message: { text: "Finished on source runtime", ts: h.wallClock() + 3 }, lastRecordAt: h.wallClock() + 3 });
  const report = await restarted.reportStageCompletion({ verdict: "pass", findings: [], summary: "Finished on source runtime" },
    { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  expect(report.error).toBeUndefined();
  await restarted.tickPipelines([], h.ports);
  const settled = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(settled).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, verdict: { status: "pass" } });
  expect(settled.report?.calls).toBe(1);
  expect(settled.runtimeSwitches).toHaveLength(1);
  expect(h.continuations).toHaveLength(1);
  expect(handoffCalls).toBe(1);
  expect(h.spawnCount()).toBe(1);
  expect(requested.pipeline!.runs[0]!.attempts[0]!.n).toBe(1);
});
test("a parked handoff rollback stays fenced when the project dropped the source account", async () => {
  const h = switchHarness();
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  h.ports.resumeSeveredTurn = async (input) => {
    if (!h.deliveries.has(input.clientMessageId)) {
      h.continuations.push(input);
      h.deliveries.set(input.clientMessageId, { state: "pending", at: new Date(h.wallClock()).toISOString() });
    }
    return true;
  };
  await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol" });
  h.ports.spawnAgent = async () => { throw new Error("target unavailable"); };
  await tickPipelines([], h.ports);
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision" });

  h.deliveries.set(h.continuations[0]!.clientMessageId, { state: "delivered", at: new Date(h.wallClock() + 1).toISOString() });
  h.setSeat({ engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
  h.setTurn({ turn: "busy", turnStartedAt: h.wallClock() + 2, message: null, lastRecordAt: h.wallClock() + 2 });
  h.ports.allowedAccountIds = (_project, engine) => engine === "claude" ? ["another"] : ["default"];
  const restarted = await import(`./engine?rollback-revoked-restart=${crypto.randomUUID()}`) as typeof import("./engine");
  await restarted.tickPipelines([], h.ports);
  await restarted.tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  expect(lane.state).toBe("needs_decision");
  expect(lane.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("continuing");
  expect(h.continuations).toHaveLength(1);
});
test("operator kill supersedes the switch without resurrecting the stage", async () => {
  const h = switchHarness(); await requestSwitch(h); h.ports.runtimeSwitchKilled = async () => true;
  await tickPipelines([], h.ports);
  expect(h.operations.size).toBe(0); expect(h.continuations).toHaveLength(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]).toMatchObject({ phase: "failed", outcome: expect.stringContaining("kill") });
});
test("closing the lane supersedes a requested switch without dispatching it", async () => {
  const h = switchHarness(); const requested = await requestSwitch(h);
  await patchPipeline(requested.pipeline!.id, { action: "close" }, h.ports);
  await tickPipelines([], h.ports);
  expect(h.operations.size).toBe(0); expect(h.continuations).toHaveLength(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("superseded");
});
for (const change of ["paused", "spawning", "pane", "historical", "reported"] as const) {
  test(`apply now refuses ${change} without changing the stage`, async () => {
    const h = switchHarness(); const lane = await runningStage(h); const attempt = lane.runs[0]!.attempts[0]!;
    if (change === "paused") lane.state = "paused";
    if (change === "spawning") attempt.state = "spawning";
    if (change === "pane") attempt.paneId = "%1";
    if (change === "historical") attempt.historical = true;
    if (change === "reported") attempt.report = { seq: 1, calls: 1, at: h.ports.now(), verdict: { status: "pass", findings: [] }, summary: null, conversationId: STAGE_CONVERSATION, launchId: "launch-1", actor: { kind: "agent", role: "architect", conversationId: STAGE_CONVERSATION }, provenance: { head: null, branch: lane.branch, uncommitted: [], pullRequest: null, outputs: [] } } as never;
    savePipelines([lane]);
    const result = await patchPipeline(lane.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports);
    expect(result.status).toBe(409);
    expect(loadPipelines()[0]!.stages[0]!.effectiveRole.model).toBe("fable");
  });
}
test("the current runtime is a no-op with no switch record", async () => {
  const h = switchHarness(); const lane = await runningStage(h);
  expect(await patchPipeline(lane.id, { action: "override-stage", stageId: "plan", applyNow: true }, h.ports)).toMatchObject({ runtimeSwitch: null, appliedNow: "already-current" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toBeUndefined();
});
test("an unconfirmed handoff stop never spawns a second agent", async () => {
  const h = switchHarness(); const lane = await runningStage(h);
  h.ports.allowedAccountIds = () => ["default"];
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine: "codex", accountId: "default", kind: "managed", home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" } } });
  h.ports.stopStageAgent = async () => ({ outcome: "failed", error: "identity changed" });
  const result = await patchPipeline(lane.id, { action: "override-stage", stageId: "plan", engine: "codex", model: "gpt-6.1-sol", applyNow: true }, h.ports);
  expect(result.error).toBeUndefined(); await tickPipelines([], h.ports);
  expect(h.spawnCount()).toBe(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!).toMatchObject({ conversationId: STAGE_CONVERSATION, runtimeSwitches: [{ phase: "failed" }] });
});


test("creator can move its stage before any orchestrator seat exists", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  const result = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports, { kind: "agent", conversationId: "conversation_creator", role: "builder" });
  expect(result.error).toBeUndefined();
  expect(result.runtimeSwitch?.phase).toBe("requested");
});
test("an already-current runtime can still persist a changed account pin for future attempts", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  const result = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", account: "default", applyNow: true }, h.ports);
  expect(result.appliedNow).toBe("already-current");
  expect(loadPipelines()[0]!.stages[0]!.account).toBe("default");
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toBeUndefined();
});
test("switch admission uses project selection with continuity and known exhausted accounts", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  const state = loadPipelines(); state[0]!.runs[0]!.attempts[0]!.usageLimitedAccounts = [{ engine: "claude", accountId: "default", limitedAt: h.wallClock(), resetsAt: null }]; savePipelines(state);
  h.ports.allowedAccountIds = () => ["default", "account-b"];
  const selections: unknown[] = [];
  h.ports.resolveProjectSpawn = (engine, request) => { selections.push(request); return { kind: "available", account: switchAccount(engine as "claude" | "codex", "account-b") }; };
  const answer = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports);
  expect(selections).toMatchObject([{ project: "viewer", preferredId: "default", unavailableIds: ["default"] }]);
  expect(answer.runtimeSwitch?.to.accountId).toBe("account-b");
});
test("a handoff stop's own kill boundary cannot cancel reconciliation after spawn fails before reservation", async () => {
  const h = switchHarness(); h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  const request = await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" }); expect(request.error).toBeUndefined();
  let ownKillAt = 0;
  h.ports.stopStageAgent = async () => { h.advance(1000); ownKillAt = h.wallClock(); h.advance(1); return { outcome: "stopped" }; };
  h.ports.runtimeSwitchKilled = async (_id, since, ignored) => ownKillAt > Date.parse(since) && !ignored?.some(key => key.endsWith("-stop"));
  h.ports.spawnAgent = async () => { throw new Error("target unavailable"); };
  await tickPipelines([], h.ports);
  h.setSeat({ engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("rolled-back");
});

test("resetting a runtime field resolves the existing native generation before cutting", async () => {
  const h = switchHarness(); const answer = await requestSwitch(h, { model: null, effort: "xhigh" });
  expect(answer.error).toBeUndefined();
  expect(answer.runtimeSwitch?.to.model).toBe("fable");
});
test("kill boundary lookup includes later pages and fails closed on a stalled cursor", async () => {
  const { hasRuntimeSwitchKill } = await import("./runtimeSwitch");
  const calls: number[] = [];
  const client = { effectBatch: async (_kinds: unknown, after = 0) => { calls.push(after); return after === 0 ? Array.from({ length: 100 }, (_, index) => ({ eventSeq: index + 1, payload: { conversationId: "conversation_other", operationId: `old-${index}` } })) : [{ eventSeq: 101, payload: { conversationId: STAGE_CONVERSATION, operationId: "kill-new" } }]; }, operationStatus: async () => ({ receipt: { admittedAt: "2026-10-02T10:01:00Z", at: "2026-10-02T10:01:01Z" } }) };
  expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, "2026-10-02T10:00:00Z")).toBe(true);
  expect(calls).toEqual([0, 100]);
});
test("cancellation cannot claim success when withdrawal loses to a queue claim", async () => {
  const { cancelPendingRuntimeSwitch } = await import("./runtimeSwitch");
  let released = false;
  const registry = { deliveryWriteOrBusy: async (_correlation: unknown, write: () => unknown) => write(), conversation: () => ({}), withdrawConversationReconfigure: () => ({ kind: "claimed", conversation: {} }), releaseSwitchHold: () => { released = true; } };
  await expect(cancelPendingRuntimeSwitch(registry as never, STAGE_CONVERSATION, "switch-one")).rejects.toThrow("already applying");
  expect(released).toBe(false);
});

test("rollback reuses a pending held continuation that cancellation rearms", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.resumeSeveredTurn = async input => { if (!h.deliveries.has(input.clientMessageId)) { h.continuations.push(input); h.deliveries.set(input.clientMessageId, { state: "pending", at: h.ports.now() }); } return true; };
  h.ports.cancelRuntimeSwitch = async () => { for (const [key] of h.deliveries) h.deliveries.set(key, { state: "delivered", at: h.ports.now() }); };
  await requestSwitch(h); await tickPipelines([], h.ports); h.advance(10 * 60_000); await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  h.setSeat({ engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("rolled-back");
});
test("a crash after the owned stop replays that stop and excludes only its kill boundary", async () => {
  const h = switchHarness(); h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  let ownKey: string | undefined; let calls = 0;
  h.ports.runtimeSwitchKilled = async (_id, _since, ignored) => !!ownKey && !ignored?.includes(ownKey);
  h.ports.stopStageAgent = async (_target, options) => { ownKey = options?.operationId; calls++; if (calls === 1) throw new Error("crash after accepted stop"); return { outcome: "stopped" }; };
  h.ports.spawnAgent = async (_input, reserved) => { await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" }); return { launchId: "launch-new", conversationId: "conversation_new", accountId: "default", sessionId: "new", transcript: "/codex/new.jsonl", paneId: null }; };
  await tickPipelines([], h.ports); expect(ownKey).toBeString(); await tickPipelines([], h.ports);
  expect(calls).toBe(2);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("committed");
});

test("a handoff whose stop landed while its answer was lost still starts its target (#3797)", async () => {
  const h = switchHarness(); h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  let stopped = false; let calls = 0; let spawned = 0;
  // The runtime ended the source and the answer timed out; from then on the source reads as gone.
  h.ports.stopStageAgent = async () => { calls++; if (!stopped) { stopped = true; throw new Error("runtime host request timed out"); } return { outcome: "not-running" }; };
  h.ports.runtimeSwitchSourceUnavailable = id => id === STAGE_CONVERSATION && stopped;
  h.ports.spawnAgent = async (_input, reserved) => { spawned++; await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" }); return { launchId: "launch-new", conversationId: "conversation_new", accountId: "default", sessionId: "new", transcript: "/codex/new.jsonl", paneId: null }; };
  await tickPipelines([], h.ports); expect(stopped).toBe(true); await tickPipelines([], h.ports);
  const record = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0];
  expect(calls).toBe(2);
  expect(spawned).toBe(1);
  expect(record?.phase).toBe("committed");
  expect(record?.retry).toBeUndefined();
  expect(loadPipelines()[0]!.state).toBe("running");
});

test("handoff accepts an early successor verdict and rejects the former conversation's report", async () => {
  const h = switchHarness(); h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  const cut = h.wallClock();
  h.ports.spawnAgent = async (_input, reserved) => { await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" }); h.advance(1000); return { launchId: "launch-new", conversationId: "conversation_new", accountId: "default", sessionId: "new", transcript: "/codex/new.jsonl", paneId: null }; };
  await tickPipelines([], h.ports);
  const refused = await reportStageCompletion({ verdict: "pass", findings: [] }, { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  expect(refused).toMatchObject({ status: 403, code: "STAGE_REPORT_SUPERSEDED" });
  h.setTurn({ turn: "terminal", message: { text: '```json\n{"status":"pass","findings":[]}\n```', ts: cut + 10 } });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
});

test("an unresolved running identity is refused before any runtime edit", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h); const records = loadPipelines(); records[0]!.runs[0]!.attempts[0]!.conversationId = null; savePipelines(records);
  const answer = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports);
  expect(answer).toMatchObject({ status: 409, code: "RUNTIME_SWITCH_UNAVAILABLE" }); expect(loadPipelines()[0]!.stages[0]!.effectiveRole.model).toBe("fable");
});

test("a kill during switching stays fenced across later recovery ticks", async () => {
  const h = switchHarness(); await requestSwitch(h); h.ports.runtimeSwitchKilled = async () => true;
  await tickPipelines([], h.ports); h.advance(60_000);
  h.ports.conversationAgentActive = async () => false;
  h.setTurn({ turn: "terminal", message: null, terminalProviderMessage: { text: "aborted", errorClass: "turn_aborted", ts: h.wallClock() } });
  await tickPipelines([], h.ports); h.advance(60_000); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision", stateDetail: "stage stopped by kill during runtime switch" });
  expect(h.continuations).toHaveLength(0); expect(h.spawnCount()).toBe(1);
});

for (const pinned of [true, false]) test(`an already-current runtime updates its live pin (${pinned ? "clear" : "pin"})`, async () => {
  const { attemptAccountPin } = await import("./runtimeSwitch");
  const h = switchHarness(); const pipeline = await runningStage(h); const records = loadPipelines();
  if (pinned) { records[0]!.stages[0]!.account = "default"; records[0]!.runs[0]!.attempts[0]!.definition!.account = "default"; savePipelines(records); }
  const result = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", account: pinned ? null : "default", applyNow: true }, h.ports);
  expect(result.appliedNow).toBe("already-current");
  const stored = loadPipelines()[0]!;
  expect(attemptAccountPin(stored.stages[0]!, stored.runs[0]!.attempts[0]!)).toBe(pinned ? null : "default");
});

for (const action of ["pause", "close"] as const) test(`a held handoff launch leaves ${action} admission free and cannot overwrite it`, async () => {
  const h = switchHarness(); h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  const request = await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  let enter!: () => void; let release!: () => void; let dispatched = false;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  h.ports.spawnAgent = async (_input, reserved) => {
    enter(); await held;
    await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" });
    dispatched = true;
    return { launchId: "launch-new", conversationId: "conversation_new", accountId: "default", sessionId: "new", transcript: "/codex/new.jsonl", paneId: null };
  };
  const work = tickPipelines([], h.ports); await entered;
  const oldWait = process.env.LLV_PIPELINE_LOCK_WAIT_MS; process.env.LLV_PIPELINE_LOCK_WAIT_MS = "20";
  try {
    const result = await patchPipeline(request.pipeline!.id, { action }, h.ports);
    expect(result.error).toBeUndefined();
  } finally {
    if (oldWait === undefined) delete process.env.LLV_PIPELINE_LOCK_WAIT_MS; else process.env.LLV_PIPELINE_LOCK_WAIT_MS = oldWait;
    release(); await work;
  }
  expect(dispatched).toBe(false);
  expect(loadPipelines()[0]!.state).toBe(action === "close" ? "closed" : "paused");
});

test("a Codex tier fallback can hand off to Claude and persist the successor runtime", async () => {
  const h = switchHarness();
  h.ports.roleLookup = () => ({ engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-only", promptScaffold: "Architect guidance" });
  h.setSeat({ engine: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT } as never);
  const pipeline = await runningStage(h); const rows = loadPipelines();
  rows[0]!.runs[0]!.attempts[0]!.effectiveRole.preferredServiceTier = "priority";
  rows[0]!.runs[0]!.attempts[0]!.effectiveRole.serviceTierSource = "role-default";
  savePipelines(rows);
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  let successorRole: Parameters<PipelinePorts["spawnAgent"]>[0]["role"] | undefined;
  h.ports.spawnAgent = async (input, reserved) => { successorRole = input.role; await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" }); return { launchId: "launch-new", conversationId: "conversation_new", accountId: "default", sessionId: "new", transcript: "/claude/new.jsonl", paneId: null }; };
  const answer = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", engine: "claude", model: "opus", effort: "high", applyNow: true }, h.ports);
  expect(answer.error).toBeUndefined(); await tickPipelines([], h.ports);
  expect(successorRole?.preferredServiceTier).toBeUndefined();
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt).toMatchObject({ conversationId: "conversation_new", effectiveRole: { engine: "claude", model: "opus" }, runtimeSwitches: [{ phase: "committed" }] });
  expect(attempt.effectiveRole.preferredServiceTier).toBeUndefined();
});

test("a receipt-free already-current reconfigure continues once and commits promptly", async () => {
  const h = switchHarness(); h.setOutcome("pending");
  h.ports.runtimeSwitchControl = async (_id, _path, action, key) => { h.operations.set(key, action); if (action === "reconfigure") { h.setSeat({ engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-new", agentPath: STAGE_TRANSCRIPT }); return "already-current"; } };
  await requestSwitch(h); await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!).toMatchObject({ effectiveRole: { model: "opus" }, runtimeSwitches: [{ phase: "committed" }] });
});

test("apply now observes a native runtime change before the pipeline rebinds", async () => {
  const h = switchHarness();
  h.setSeat({ engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: "default", sessionId: "session-new", agentPath: STAGE_TRANSCRIPT });
  const answer = await requestSwitch(h);
  expect(answer.appliedNow).toBe("already-current");
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!).toMatchObject({ effectiveRole: { model: "opus" }, sessionId: "session-new" });
  expect(h.operations.size).toBe(0); expect(h.continuations).toHaveLength(0);
});

for (const handoff of [false, true]) test(`operator kill in the switch millisecond fences ${handoff ? "handoff" : "fork"} dispatch`, async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { hasRuntimeSwitchKill } = await import("./runtimeSwitch");
  const h = switchHarness(); const pipeline = await runningStage(h);
  if (handoff) {
    h.ports.allowedAccountIds = () => ["default"];
    h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine: "codex", accountId: "default", kind: "default", home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: {} } } as never);
    h.ports.stopStageAgent = async () => ({ outcome: "stopped" });
  }
  const requested = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", applyNow: true,
    ...(handoff ? { engine: "codex", model: "gpt-6.1-sol", effort: "high" } : { model: "opus" }) }, h.ports);
  expect(requested.error).toBeUndefined();
  const since = requested.runtimeSwitch!.requestedAt;
  const journal = new RuntimeJournal(path.join(process.env.LLV_STATE_DIR!, `same-millisecond-${handoff}.sqlite`), { structuredHosts: true, now: () => Date.parse(since) });
  try {
    const operationId = "operator-kill";
    journal.executeOperation({ kind: "kill", operationId, idempotencyKey: operationId, conversationId: STAGE_CONVERSATION, sessionKey: { engine: "claude", sessionId: "stage-session" } });
    journal.transitionOperation(operationId, "delivering"); journal.transitionOperation(operationId, "delivered");
    const client = { effectBatch: async (kinds: string[], cursor: number) => journal.effectBatch(100, kinds, cursor), operationStatus: async (id: string) => journal.operationResult(id) };
    h.ports.runtimeSwitchKilled = (id, boundary, ignored) => hasRuntimeSwitchKill(client as never, id, boundary, ignored);
    await tickPipelines([], h.ports); await tickPipelines([], h.ports);
    expect(h.operations.size).toBe(0); expect(h.continuations).toHaveLength(0); expect(h.spawnCount()).toBe(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]).toMatchObject({ phase: "failed", outcome: expect.stringContaining("kill") });
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, since, [operationId])).toBe(false);
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, new Date(Date.parse(since) + 1).toISOString())).toBe(false);
  } finally { journal.close(); }
});

test("a retained kill boundary with a compacted receipt fences switch continuation", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { hasRuntimeSwitchKill } = await import("./runtimeSwitch");
  const h = switchHarness(); h.setOutcome("pending"); await requestSwitch(h); await tickPipelines([], h.ports);
  let now = h.wallClock() + 1;
  const journal = new RuntimeJournal(path.join(process.env.LLV_STATE_DIR!, "compacted-kill.sqlite"), { structuredHosts: true, now: () => now });
  const key = { engine: "claude" as const, sessionId: "stage-session" };
  try {
    journal.executeOperation({ kind: "kill", operationId: "operator-kill", idempotencyKey: "operator-kill", conversationId: STAGE_CONVERSATION, sessionKey: key });
    journal.transitionOperation("operator-kill", "delivering"); now++; journal.transitionOperation("operator-kill", "delivered"); now++;
    journal.append({ scope: { type: "session", id: STAGE_CONVERSATION }, kind: "session-status", payload: { conversationId: STAGE_CONVERSATION, sessionKey: key, host: "dead", turn: "idle", activeTurnId: null } });
    journal.compact(1);
    expect(journal.operationResult("operator-kill")).toBeNull();
    const client = { effectBatch: async (kinds: string[], cursor: number) => journal.effectBatch(100, kinds, cursor), operationStatus: async (id: string) => journal.operationResult(id) };
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, new Date(h.wallClock()).toISOString())).toBe(true);
    h.ports.runtimeSwitchKilled = (id, since, ignored) => hasRuntimeSwitchKill(client as never, id, since, ignored);
    await tickPipelines([], h.ports);
    expect(loadPipelines()[0]!.stateDetail).toContain("stage stopped by kill");
    h.advance(10 * 60_000); await tickPipelines([], h.ports);
    expect(loadPipelines()[0]!.state).toBe("needs_decision"); expect(h.continuations).toHaveLength(1);
  } finally { journal.close(); }
});

test("compacted historical operator kills do not block a later switch-owned teardown", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { hasRuntimeSwitchKill } = await import("./runtimeSwitch");
  const filename = path.join(process.env.LLV_STATE_DIR!, "historical-kill.sqlite");
  let now = Date.parse("2026-10-02T10:00:00Z");
  const firstAt = now;
  let journal = new RuntimeJournal(filename, { structuredHosts: true, now: () => now });
  const sessionKey = { engine: "claude" as const, sessionId: "historical-kill-session" };
  try {
    for (const [operationId, origin] of [["historical-operator", { kind: "operator" }], ["owned-switch-stop", { kind: "agent", role: "pipeline" }]] as const) {
      journal.executeOperation({ kind: "kill", operationId, idempotencyKey: operationId, conversationId: STAGE_CONVERSATION, sessionKey, origin });
      journal.transitionOperation(operationId, "delivered");
      now += 1000;
    }
    journal.append({ scope: { type: "session", id: STAGE_CONVERSATION }, kind: "delta", payload: { text: "later history" } });
    journal.compact(1);
    journal.close();
    journal = new RuntimeJournal(filename, { structuredHosts: true });
    expect(journal.operationResult("historical-operator")).toBeNull();
    expect(journal.operationResult("owned-switch-stop")).toBeNull();
    const client = { effectBatch: async (kinds: string[], cursor: number) => journal.effectBatch(100, kinds, cursor), operationStatus: async (id: string) => journal.operationResult(id) };
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, new Date(firstAt + 500).toISOString(), ["owned-switch-stop"])).toBe(false);
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, new Date(firstAt).toISOString(), ["owned-switch-stop"])).toBe(true);
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, new Date(firstAt + 500).toISOString())).toBe(true);
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, new Date(now).toISOString())).toBe(false);
  } finally { journal.close(); }
});

test("an authenticated operator stop queued before a merger cut still fences recovery", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { hasRuntimeSwitchKill } = await import("./runtimeSwitch");
  const since = "2026-11-20T10:00:00.000Z";
  const journal = new RuntimeJournal(path.join(process.env.LLV_STATE_DIR!, "queued-pre-cut-stop.sqlite"), {
    structuredHosts: true, now: () => Date.parse(since) - 1_000,
  });
  const operationId = "authenticated-stop-before-cut";
  journal.executeOperation({ kind: "kill", operationId, idempotencyKey: operationId,
    conversationId: STAGE_CONVERSATION, sessionKey: { engine: "claude", sessionId: "stage-session" },
    origin: { kind: "operator" } });
  const client = { effectBatch: async (kinds: string[], cursor: number) => journal.effectBatch(100, kinds, cursor),
    operationStatus: async (id: string) => journal.operationResult(id) };
  try {
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, since, [], true)).toBe(false);
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, since, [], true, true)).toBe(true);
    journal.transitionOperation(operationId, "failed");
    expect(await hasRuntimeSwitchKill(client as never, STAGE_CONVERSATION, since, [], true, true)).toBe(false);
  } finally { journal.close(); }
});

test("an early continuation verdict survives a delayed send acknowledgement", async () => {
  const h = switchHarness(); await requestSwitch(h); const started = h.wallClock();
  h.ports.resumeSeveredTurn = async input => {
    if (!h.deliveries.has(input.clientMessageId)) h.continuations.push(input);
    h.setTurn({ turn: "terminal", message: { text: '```json\n{"status":"pass","findings":[]}\n```', ts: started + 1000 }, lastRecordAt: started + 1000, turnStartedAt: started + 500 });
    h.deliveries.set(input.clientMessageId, { state: "delivered", at: new Date(started + 2000).toISOString() }); h.advance(2000); return true;
  };
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
});

test("a changed account pin conflicts with an open automatic-account switch", async () => {
  const h = switchHarness(); const first = await requestSwitch(h);
  const answer = await patchPipeline(first.pipeline!.id, { action: "override-stage", stageId: "plan", model: "opus", account: "default", applyNow: true }, h.ports, { kind: "operator" });
  expect(answer).toMatchObject({ status: 409, code: "RUNTIME_SWITCH_IN_PROGRESS" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toHaveLength(1);
});


test("the continuation boundary excludes a late predecessor verdict before the new native turn", async () => {
  const h = switchHarness(); await requestSwitch(h); const started = h.wallClock();
  h.ports.resumeSeveredTurn = async input => {
    h.setTurn({ turn: "terminal", message: { text: '```json\n{"status":"pass","findings":[]}\n```', ts: started + 1000 }, lastRecordAt: started + 2000, turnStartedAt: started + 1500 });
    h.deliveries.set(input.clientMessageId, { state: "delivered", at: new Date(started + 500).toISOString() }); h.advance(2000); return true;
  };
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict).toBeNull();
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.continuedAt).toBe(new Date(started + 1500).toISOString());
});


test("a delivered continuation waits for its native turn witness without dispatching twice", async () => {
  const h = switchHarness(); await requestSwitch(h);
  const predecessorStart = h.wallClock() - 1000;
  h.ports.durableTurnEvidence = async () => ({ turn: "terminal", message: null, turnStartedAt: predecessorStart });
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("continuing");
  expect(h.continuations).toHaveLength(1);
  h.advance(10 * 60_000); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.stateDetail).toContain("native turn start");
  expect(h.continuations).toHaveLength(1);
});


test("a kill after reconfigure admission prevents the continuation dispatch", async () => {
  const h = switchHarness(); await requestSwitch(h); let killed = false;
  const control = h.ports.runtimeSwitchControl!;
  h.ports.runtimeSwitchKilled = async () => killed;
  h.ports.runtimeSwitchControl = async (...args) => { const result = await control(...args); if (args[2] === "reconfigure") killed = true; return result; };
  await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(0);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
});

test("the verdict evidence boundary survives bounded switch-history eviction", async () => {
  const h = switchHarness(); const first = await requestSwitch(h); await tickPipelines([], h.ports);
  const floor = loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.continuedAt!;
  for (let n = 0; n < 8; n++) {
    h.ports.allowedAccountIds = () => ["default"];
    const result = await patchPipeline(first.pipeline!.id, { action: "override-stage", stageId: "plan", model: n % 2 ? "sonnet" : "fable", applyNow: true }, h.ports, { kind: "operator" });
    expect(result.error).toBeUndefined();
    h.ports.allowedAccountIds = () => [];
    await tickPipelines([], h.ports);
  }
  const { attemptEvidenceFloor } = await import("./runtimeSwitch");
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches).toHaveLength(8);
  expect(attemptEvidenceFloor(attempt)).toBe(floor);
});


test("a handoff successor report waits for its completed launch receipt", async () => {
  const h = switchHarness(); h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  let receipt: ReturnType<PipelinePorts["spawnReceipt"]> = null;
  h.ports.spawnReceipt = () => receipt;
  h.ports.spawnAgent = async (_input, reserved) => {
    await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" });
    throw new Error("launch acknowledgement unavailable");
  };
  await tickPipelines([], h.ports);
  const prematureReport = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Completed in the successor" }, { kind: "agent", conversationId: "conversation_new", role: "builder" }, h.ports);
  expect(prematureReport).toMatchObject({ status: 409, code: "STAGE_REPORT_RUNTIME_SWITCH" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.report).toBeUndefined();
  receipt = { state: "completed", launchId: "launch-new", conversationId: "conversation_new", accountId: "default", sessionId: "new", transcript: "/codex/new.jsonl", paneId: null } as never;
  const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Completed in the successor" }, { kind: "agent", conversationId: "conversation_new", role: "builder" }, h.ports);
  expect(report?.error).toBeUndefined();
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.report?.verdict.status).toBe("pass");
  h.setTurn({ turn: "terminal", message: null, lastRecordAt: h.wallClock() + 10 });
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
});


test("a stopped unpublished handoff rolls back through its own switch driver", async () => {
  const h = switchHarness(); h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { accountId: "default" } } as never);
  await requestSwitch(h, { engine: "codex", model: "gpt-6.1-sol", effort: "high" });
  h.ports.spawnAgent = async (_input, reserved) => { await reserved({ launchId: "launch-new", conversationId: "conversation_new", accountId: "default" }); throw new Error("launch acknowledgement unavailable"); };
  await tickPipelines([], h.ports);
  h.ports.spawnReceipt = id => id === "launch-new" ? { launchId: id, conversationId: "conversation_new", sessionId: null, transcript: null, paneId: null, accountId: "default", state: "path-pending", staged: true, error: "structured launch recovery: " + JSON.stringify({ phase: "unpublished", startedAt: h.wallClock(), checks: 3, nextTryAt: h.wallClock(), reason: "first delivery refused", stopped: true }) } : null;
  h.ports.failStageLaunch = () => true;
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  expect(h.continuations).toHaveLength(1);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, completedAt: null });
  expect(attempt.runtimeSwitches?.[0]?.rollback).toBe(true);
});


test("a predecessor report preflight cannot cross a committed same-engine switch", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  let enter!: () => void; let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }); const held = new Promise<void>(resolve => { release = resolve; });
  const read = h.ports.durableTurnEvidence; let first = true;
  h.ports.durableTurnEvidence = async (...args) => { if (first) { first = false; enter(); await held; } return await read(...args); };
  const stale = reportStageCompletion({ verdict: "fail", findings: [{ severity: "P1", text: "Predecessor result" }], summary: "Predecessor result" }, { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  await entered;
  await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports, { kind: "operator" });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("committed");
  release(); const report = await stale;
  expect(report).toMatchObject({ status: 409, code: "STAGE_REPORT_CHANGED" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.report).toBeUndefined();
});

test("target account revocation during interrupt fences reconfigure and continuation", async () => {
  const h = switchHarness(); let allowed = ["default", "target"];
  h.ports.allowedAccountIds = () => allowed;
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: switchAccount("claude", "target") });
  await requestSwitch(h, { account: "target" });
  const control = h.ports.runtimeSwitchControl!;
  h.ports.runtimeSwitchControl = async (...args) => { const result = await control(...args); if (args[2] === "interrupt") allowed = ["default"]; return result; };
  await tickPipelines([], h.ports);
  expect([...h.operations.values()]).not.toContain("reconfigure");
  expect(h.continuations).toHaveLength(0);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.stateDetail).toContain("no longer allowed");
});

test("rollback refuses to cancel or rearm a continuation on a revoked source account", async () => {
  const h = switchHarness(); h.setOutcome("failed"); let allowed = ["default", "target"];
  h.ports.allowedAccountIds = () => allowed;
  h.ports.runtimeSwitchControl = async (_id, _path, action, key) => {
    h.operations.set(key, action);
    if (action === "interrupt") allowed = ["target"];
  };
  h.ports.resumeSeveredTurn = async input => {
    if (!h.deliveries.has(input.clientMessageId)) {
      h.continuations.push(input);
      h.deliveries.set(input.clientMessageId, { state: "failed", at: h.ports.now() });
    }
    return true;
  };
  await requestSwitch(h, { account: "target" });
  await tickPipelines([], h.ports);
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain("source account is no longer allowed");
  expect(h.operations.get("cancel")).toBeUndefined();
  expect(h.continuations).toHaveLength(1);
});

test("rollback waits visibly when source account authorization cannot be read", async () => {
  const h = switchHarness(); let unreadable = false;
  h.ports.allowedAccountIds = () => { if (unreadable) throw new Error("project account bindings are unreadable"); return ["default"]; };
  h.ports.runtimeSwitchOutcome = async () => { unreadable = true; return { state: "failed", error: "account refused" }; };
  h.ports.resumeSeveredTurn = async input => {
    if (!h.deliveries.has(input.clientMessageId)) {
      h.continuations.push(input);
      h.deliveries.set(input.clientMessageId, { state: "failed", at: h.ports.now() });
    }
    return true;
  };
  await requestSwitch(h);
  await tickPipelines([], h.ports);
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain("account authorization unavailable");
  expect(h.operations.get("cancel")).toBeUndefined();
  expect(h.continuations).toHaveLength(1);
});

test("rollback does not rearm a held continuation after its source account is revoked", async () => {
  const h = switchHarness(); h.setOutcome("pending"); let allowed = ["default", "target"];
  h.ports.allowedAccountIds = () => allowed;
  h.ports.resumeSeveredTurn = async input => {
    if (!h.deliveries.has(input.clientMessageId)) {
      h.continuations.push(input);
      h.deliveries.set(input.clientMessageId, { state: "pending", at: h.ports.now() });
    }
    return true;
  };
  h.ports.cancelRuntimeSwitch = async () => {
    h.operations.set("cancel", "cancel");
    for (const key of h.deliveries.keys()) h.deliveries.set(key, { state: "delivered", at: h.ports.now() });
  };
  await requestSwitch(h, { account: "target" });
  await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  allowed = ["target"];
  h.advance(10 * 60_000);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.stateDetail).toContain("source account is no longer allowed");
  expect(h.operations.get("cancel")).toBeUndefined();
  expect(h.continuations).toHaveLength(1);
});


test("a successor report relays only prose after the native continuation boundary", async () => {
  const h = switchHarness(); await requestSwitch(h); const started = h.wallClock();
  const transcript = path.join(process.env.LLV_STATE_DIR!, "continuation-report-prose.jsonl");
  fs.writeFileSync(transcript, [
    { type: "assistant", timestamp: new Date(started + 100).toISOString(), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Predecessor prose" }] } },
    { type: "user", timestamp: new Date(started + 1000).toISOString(), message: { role: "user", content: "Continue the stage" } },
    { type: "assistant", timestamp: new Date(started + 2000).toISOString(), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Successor conclusion" }] } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n");
  const { durableStageTurnEvidence } = await import("./durableEvidence");
  h.ports.durableTurnEvidence = (engine, _path, reportAt, floor) => durableStageTurnEvidence(engine, transcript, reportAt, floor);
  h.ports.resumeSeveredTurn = async input => { h.deliveries.set(input.clientMessageId, { state: "delivered", at: new Date(started).toISOString() }); h.advance(1500); return true; };
  await tickPipelines([], h.ports);
  const result = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Successor report" }, { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
  expect(result.error).toBeUndefined();
  h.advance(1000); await tickPipelines([], h.ports);
  const output = loadPipelines()[0]!.runs[0]!.attempts[0]!.output;
  expect(output).toContain("Successor conclusion");
  expect(output).not.toContain("Predecessor prose");
});


test("a model-only override prefers the actual native account before snapshot rebinding", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  h.setSeat({ engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "native-current", sessionId: "session-native", agentPath: STAGE_TRANSCRIPT });
  h.ports.allowedAccountIds = () => ["default", "native-current"];
  h.ports.resolveProjectSpawn = (_engine, request) => ({ kind: "available", account: { accountId: request.preferredId } } as never);
  const answer = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", applyNow: true }, h.ports, { kind: "operator" });
  expect(answer.error).toBeUndefined();
  expect(answer.runtimeSwitch?.from.accountId).toBe("native-current");
  expect(answer.runtimeSwitch?.to.accountId).toBe("native-current");
});

for (const completion of ["report", "transcript"] as const) {
  test(`a ${completion} before the switch drain supersedes its uncut request`, async () => {
    const { drainRuntimeSwitches } = await import("./engine");
    const h = switchHarness(); await requestSwitch(h);
    if (completion === "report") {
      const report = await reportStageCompletion({ verdict: "pass", findings: [], summary: "Finished before cut" }, { kind: "agent", conversationId: STAGE_CONVERSATION, role: "builder" }, h.ports);
      expect(report.error).toBeUndefined();
    } else h.setTurn({ turn: "terminal", message: { text: '```json\n{"status":"pass","findings":[]}\n```', ts: h.wallClock() + 1 } });
    await drainRuntimeSwitches(h.ports);
    expect(h.operations.size).toBe(0); expect(h.continuations).toHaveLength(0);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("superseded");
  });
}


test("restart settles a delivered continuation whose start is beyond the capped final tail", async () => {
  const h = switchHarness(); await requestSwitch(h); const started = h.wallClock();
  const { switchOperationKey } = await import("./runtimeSwitch");
  const records = loadPipelines(); const record = records[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!;
  const key = switchOperationKey(record, "continue"); record.phase = "continuing"; record.cutAt = h.ports.now(); record.continuationDispatch = { key, at: h.ports.now() }; savePipelines(records);
  const file = path.join(process.env.LLV_STATE_DIR!, "large-restarted-continuation.jsonl");
  fs.writeFileSync(file, [
    { type: "user", timestamp: new Date(started + 1000).toISOString(), message: { role: "user", content: "Continue" } },
    ...Array.from({ length: 100 }, () => ({ type: "user", timestamp: new Date(started + 1500).toISOString(), message: { role: "user", content: [{ type: "tool_result", content: "t".repeat(100_000) }] } })),
    { type: "assistant", timestamp: new Date(started + 2000).toISOString(), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: '```json\n{"status":"pass","findings":[]}\n```' }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const { durableStageTurnEvidence } = await import("./durableEvidence");
  h.ports.durableTurnEvidence = (engine, _path, reportAt, floor) => durableStageTurnEvidence(engine, file, reportAt, floor);
  h.deliveries.set(key, { state: "delivered", at: new Date(started).toISOString() });
  h.setSeat({ engine: "claude", model: "opus", effort: "high", serviceTier: null, accountId: "default", sessionId: "new", agentPath: STAGE_TRANSCRIPT });
  h.advance(10 * 60_000 + 1000); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches?.[0]?.phase).toBe("committed");
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
  expect(h.continuations).toHaveLength(0);
});

/* Review round of 2026-10-05: the request the runtime pill sends. */
test("a choice made on an earlier attempt or conversation is refused before anything changes", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  const send = (body: Record<string, unknown>) => patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", engine: "claude", model: "opus", effort: "high", applyNow: true, ...body } as never, h.ports, { kind: "operator" });
  const before = JSON.stringify(loadPipelines()[0]);
  for (const stale of [{ expectedAttempt: 2 }, { expectedAttempt: 0 }, { expectedAttempt: 1, expectedConversationId: "conversation_before_retry" }, { expectedConversationId: "conversation_before_retry" }]) {
    expect(await send(stale)).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
  }
  expect(JSON.stringify(loadPipelines()[0])).toBe(before);
  expect(h.operations.size).toBe(0);
  expect(await send({ expectedConversationId: "" })).toMatchObject({ status: 400, field: "expectedConversationId" });
  expect(await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", expectedConversationId: STAGE_CONVERSATION } as never, h.ports, { kind: "operator" }))
    .toMatchObject({ status: 400, field: "expectedConversationId" });
  expect(await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", expectedAttempt: 1 } as never, h.ports, { kind: "operator" }))
    .toMatchObject({ status: 400, field: "expectedAttempt" });

  const current = { expectedAttempt: 1, expectedConversationId: STAGE_CONVERSATION };
  const accepted = await send(current);
  expect(accepted.error).toBeUndefined();
  expect(accepted.runtimeSwitch).toMatchObject({ phase: "requested", from: { conversationId: STAGE_CONVERSATION } });
  expect(await send(current)).toMatchObject({ replayed: true, runtimeSwitch: { id: accepted.runtimeSwitch!.id } });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toHaveLength(1);
});

test("the pill's own engine moves the running attempt after the next attempt was set to another engine", async () => {
  const h = switchHarness(); const pipeline = await runningStage(h);
  const future = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", engine: "codex", model: "gpt-6.1-sol", effort: "high" }, h.ports, { kind: "operator" });
  expect(future.error).toBeUndefined();
  expect(loadPipelines()[0]!.stages[0]!.effectiveRole.engine).toBe("codex");
  /* The next attempt also carries a Codex speed, which Claude has no place for. */
  const stored = loadPipelines();
  Object.assign(stored[0]!.stages[0]!, { serviceTier: "priority" });
  Object.assign(stored[0]!.stages[0]!.effectiveRole, { serviceTier: "priority", serviceTierSource: "explicit" });
  savePipelines(stored);
  /* Without its engine the choice would be read against the future definition. */
  expect(await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", model: "opus", effort: "high", applyNow: true }, h.ports, { kind: "operator" }))
    .toMatchObject({ status: 400 });
  const moved = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "plan", engine: "claude", model: "opus", effort: "high", serviceTier: null, applyNow: true, expectedAttempt: 1, expectedConversationId: STAGE_CONVERSATION }, h.ports, { kind: "operator" });
  expect(moved.error).toBeUndefined();
  expect(moved.runtimeSwitch?.to.serviceTier).toBeNull();
  expect(moved.runtimeSwitch).toMatchObject({ mode: "fork", from: { engine: "claude", model: "fable" }, to: { engine: "claude", model: "opus", effort: "high" } });
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.at(-1)?.phase).toBe("committed");
  expect(attempt).toMatchObject({ n: 1, conversationId: STAGE_CONVERSATION, effectiveRole: { engine: "claude", model: "opus" } });
});

test("a continuation on a runtime other than the selected one is never committed as the selection", async () => {
  const h = switchHarness();
  /* The executor reports the operation applied while the conversation keeps its runtime. */
  h.ports.runtimeSwitchControl = async (_id, _path, action, key) => { h.operations.set(key, action); };
  await requestSwitch(h);
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.[0]).toMatchObject({ phase: "superseded", outcome: "continued on a runtime that differs from the selection" });
  expect(attempt.effectiveRole.model).toBe("fable");
  expect(h.continuations).toHaveLength(1);
});

test("the executor's fence reads the switch record and the project's allowed accounts at the time it runs", async () => {
  const { pipelineSwitchFence, switchOperationKey } = await import("./runtimeSwitchFence");
  const { bindAccountToProject, unbindAccountFromProject } = await import("@/lib/accounts/projectBindings");
  const h = switchHarness();
  const { accountManager } = await import("@/lib/accounts/manager");
  const resolve = spyOn(accountManager, "resolveSpawn").mockImplementation((engine, id) => switchAccount(engine as "claude" | "codex", id ?? "default"));
  try {
    h.ports.resolveProjectSpawn = undefined;
    expect(bindAccountToProject("claude", "default", "viewer").ok).toBe(true);
    expect(bindAccountToProject("claude", "target", "viewer").ok).toBe(true);
    const requested = await requestSwitch(h, { account: "target" });
    expect(requested.error).toBeUndefined();
    const record = requested.runtimeSwitch!;
    expect(record.to.accountId).toBe("target");
    const operationId = switchOperationKey(record, "reconfigure");

    expect(pipelineSwitchFence("switch-of-a-conversation")).toBeNull();
    const fence = pipelineSwitchFence(operationId)!;
    expect(fence.serviceTier).toBeUndefined();
    expect(() => fence.authorize()).not.toThrow();
    /* Revoked after admission: the fence taken earlier answers for now, and so does one read after a restart. */
    expect(unbindAccountFromProject("claude", "target", "viewer").ok).toBe(true);
    expect(() => fence.authorize()).toThrow("target account is no longer allowed on this project");
    expect(() => pipelineSwitchFence(operationId)!.authorize()).toThrow("target account is no longer allowed on this project");
    expect(bindAccountToProject("claude", "target", "viewer").ok).toBe(true);
    expect(() => fence.authorize()).not.toThrow();
    /* Asked about the account a host would start on, the source included. */
    expect(() => fence.authorize("default")).not.toThrow();
    expect(unbindAccountFromProject("claude", "default", "viewer").ok).toBe(true);
    expect(() => fence.authorize("default")).toThrow("account is no longer allowed on this project");
    expect(() => fence.authorize(null)).toThrow("no longer allowed");
    expect(() => fence.authorize()).not.toThrow();
    expect(bindAccountToProject("claude", "default", "viewer").ok).toBe(true);
    /* A switch whose record is gone authorizes nothing. */
    expect(() => pipelineSwitchFence(switchOperationKey({ id: "p-gone:plan:1:1" }, "reconfigure"))!.authorize()).toThrow("no longer allowed");
    expect(unbindAccountFromProject("claude", "target", "viewer").ok).toBe(true);
    expect(unbindAccountFromProject("claude", "default", "viewer").ok).toBe(true);
  } finally { resolve.mockRestore(); }
});

// Real migration and history-copy paths; only native CLI/auth/host ports are stubbed.
const { AgentRegistry } = await import("@/lib/agent/registry");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { applyStructuredReconfigure } = await import("@/lib/runtime/structuredReconfigure");
const { advanceConversationMigration } = await import("@/lib/accounts/migration/coordinator");

for (const engine of ["codex", "claude"] as const) for (const scenario of ["success", "target-root-0777", "target-root-changed", "continuation-refusal"] as const) {
  test(`account-only applyNow through engine and reconfigure: ${engine} ${scenario}`, async () => {
    const h = switchHarness();
    const model = engine === "codex" ? "gpt-6-astra" : "opus";
    h.ports.roleLookup = () => ({ engine, model, effort: "high", access: "read-only", promptScaffold: "Stage guidance" });
    h.setSeat({ engine, model, effort: "high", serviceTier: null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT });
    const lane = await runningStage(h);
    const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, `${engine}-${scenario}-registry.json`));
    const account = (id: string) => {
      const home = path.join(process.env.LLV_STATE_DIR!, `${engine}-${scenario}`, id);
      const transcriptRoot = path.join(home, engine === "codex" ? "sessions" : "projects");
      fs.mkdirSync(transcriptRoot, { recursive: true, mode: 0o700 });
      fs.chmodSync(home, 0o700); fs.chmodSync(transcriptRoot, 0o700);
      return { engine, accountId: id, kind: "managed" as const, home, transcriptRoot, env: { ...process.env } };
    };
    const source = account("default"), targetAccount = account("target");
    if (scenario === "target-root-0777") fs.chmodSync(targetAccount.transcriptRoot, 0o777);
    const sourceId = crypto.randomUUID();
    const transcript = path.join(source.transcriptRoot, `${engine === "codex" ? "rollout-" : ""}${sourceId}.jsonl`);
    const codexMeta = (id: string, parent?: string) => JSON.stringify({ type: "session_meta", timestamp: h.ports.now(), payload: { id, ...(parent ? { forked_from_id: parent } : {}), cwd: lane.worktreeDir } }) + "\n";
    const history = engine === "codex" ? codexMeta(sourceId) + JSON.stringify({ type: "event_msg", timestamp: h.ports.now(), payload: { type: "task_complete" } }) + "\n"
      : [ { type: "user", sessionId: sourceId, cwd: lane.worktreeDir, message: { role: "user", content: "Fixture question" } },
          { type: "assistant", sessionId: sourceId, message: { role: "assistant", content: [{ type: "text", text: "Fixture answer" }] } },
          { type: "result", timestamp: h.ports.now(), subtype: "success" } ].map(item => JSON.stringify(item)).join("\n") + "\n";
    fs.writeFileSync(transcript, history, { mode: 0o600 });
    registry.reconcileConversations([{ engine, path: transcript, accountId: "default",
      launchProfile: emptyLaunchProfile({ cwd: lane.worktreeDir, model, effort: "high", title: "Account boundary fixture" }),
      turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: h.ports.now() }]);
    const conversationId = registry.conversationForPath(transcript)!.id;
    const rows = loadPipelines();
    Object.assign(rows[0]!.runs[0]!.attempts[0]!, { conversationId, agentPath: transcript });
    savePipelines(rows);
    h.ports.pathForConversation = () => registry.conversation(conversationId)!.generations.at(-1)!.path;
    h.ports.conversationIdForPath = () => conversationId;
    h.ports.allowedAccountIds = () => ["default", "target"];
    h.ports.resolveProjectSpawn = (_engine, request) => ({ kind: "available", account: request.requestedId === "target" ? targetAccount : source });
    h.ports.conversationGeneration = () => {
      const g = registry.conversation(conversationId)!.generations.at(-1)!;
      return { engine, model: g.launchProfile.model, effort: g.launchProfile.effort, serviceTier: null, accountId: g.accountId, sessionId: g.id, agentPath: g.path };
    };
    const sourceGeneration = h.ports.conversationGeneration(conversationId);
    const controls: string[] = [];
    let providerCreates = 0;
    const { RegisteredSuccessorProvider, preflightCodexSource } = await import("@/lib/accounts/migration/provider");
    const realProvider = new RegisteredSuccessorProvider({
      registry, accounts: { resolveSpawn: () => targetAccount, resolveTranscriptOwner: () => source },
      startCodex: async home => ({
        async readAccount() { return { account: { type: "chatgpt" }, requiresOpenaiAuth: true }; },
        async forkThread(id: string) {
          expect(home).toBe(source.home);
          const forkId = crypto.randomUUID(); const forkPath = path.join(source.transcriptRoot, `rollout-${forkId}.jsonl`);
          fs.writeFileSync(forkPath, codexMeta(forkId, id), { mode: 0o600 });
          return { id: forkId, path: forkPath };
        },
        async resumeThread(id: string, options: { path: string }) { expect(home).toBe(targetAccount.home); return { id, path: options.path }; },
        async readThread(id: string) { return { id, path: null }; },
        async setThreadName() {}, async setThreadGoal() {}, close() {},
      }) as never,
      claudeStatus: async () => ({ loggedIn: true }),
      publishCodexHost: async () => async () => {}, publishClaudeHost: async () => async () => {},
      journalRoot: path.join(process.env.LLV_STATE_DIR!, `${engine}-${scenario}-operations`),
      claudeJournalRoot: path.join(process.env.LLV_STATE_DIR!, `${engine}-${scenario}-claude-operations`), now: h.ports.now,
    });
    const provider = {
      create: async (input: Parameters<import("@/lib/accounts/migration/contracts").SuccessorProviderPort["create"]>[0]) => { providerCreates++; return realProvider.create(input); },
      verify: realProvider.verify.bind(realProvider), publishHost: realProvider.publishHost.bind(realProvider), cleanup: realProvider.cleanup.bind(realProvider),
    } as import("@/lib/accounts/migration/contracts").SuccessorProviderPort;
    h.ports.runtimeSwitchControl = async (_id, _path, action, key, target) => {
      controls.push(action);
      if (action !== "reconfigure") return;
      try {
        await applyStructuredReconfigure({ kind: "reconfigure", operationId: key, conversationId, model: target!.model!, effort: target!.effort!, fast: false,
          accountId: target!.accountId!, eventSeq: 1 }, {
          registry, validateAccount: async () => {}, resolveAccount: () => ({}) as never, releaseHost: async () => true,
          preflightSource: (generation, _accounts, assertCurrent) =>
            preflightCodexSource(generation, { resolveTranscriptOwner: () => source }, assertCurrent),
          recover: async input => ({ target: null, path: input.path, conversationId, spawned: true }),
          migrate: (id, _account, store, ownsOperation, reconfigureOperationId, authorizeTarget) =>
            advanceConversationMigration(id, store, provider, { ownsOperation, reconfigureOperationId, authorizeTarget }),
        });
      } catch (error) { expect(String(error)).toContain("target transcript directory failed safety checks"); }
    };
    h.ports.runtimeSwitchOutcome = async () => {
      const r = registry.conversation(conversationId)!.reconfigure!;
      return { state: r.status === "applying" ? "pending" : r.status === "applied" ? "applied" : "failed", error: r.error ?? undefined };
    };
    const deliver = h.ports.resumeSeveredTurn!;
    h.ports.resumeSeveredTurn = async input => {
      if (scenario === "continuation-refusal") {
        input.onRefused?.("fixture continuation refused", "refused"); return false;
      }
      return deliver(input);
    };
    h.ports.runtimeSwitchDelivery = (_id, key) => h.deliveries.get(key) ?? { state: "pending", admitted: false };
    const request: import("./types").PatchPipelineRequest = { action: "override-stage", stageId: "plan", account: "target", applyNow: true,
      expectedAttempt: 1, expectedConversationId: conversationId };
    if (scenario === "target-root-0777") {
      const before = loadPipelines();
      const refused = await patchPipeline(lane.id, request, h.ports, { kind: "operator" });
      expect(refused.status).toBe(409);
      expect(refused.code).toBe("RUNTIME_SWITCH_UNAVAILABLE");
      expect(refused.error).toContain("target transcript directory");
      expect(refused.error).toContain("repair");
      expect(refused.error).not.toContain(targetAccount.home);
      expect(loadPipelines()).toEqual(before);
      expect(controls).toEqual([]);
      expect(h.continuations).toEqual([]);
      expect(providerCreates).toBe(0);
      expect(h.ports.conversationGeneration(conversationId)).toEqual(sourceGeneration);
      // Repairing the target makes the same attempt switchable without a stage retry.
      fs.chmodSync(targetAccount.transcriptRoot, 0o700);
    }
    const requested = await patchPipeline(lane.id, request, h.ports, { kind: "operator" });
    expect(requested.error).toBeUndefined();
    expect(requested.runtimeSwitch).toMatchObject({ mode: "fork", to: { accountId: "target", model } });
    if (scenario === "target-root-changed") fs.chmodSync(targetAccount.transcriptRoot, 0o777);
    await tickPipelines([], h.ports); await tickPipelines([], h.ports);
    const after = loadPipelines()[0]!;
    const attempt = after.runs[0]!.attempts[0]!;
    const record = attempt.runtimeSwitches![0]!;
    expect(after.worktreeDir).toBe(lane.worktreeDir); expect(after.branch).toBe(lane.branch);
    expect(after.runs[0]!.attempts).toHaveLength(1); expect(attempt.n).toBe(1);
    if (scenario === "target-root-changed") {
      expect(record.phase).toBe("rolled-back");
      expect(record.outcome).toContain("target transcript directory");
      expect(after.state).toBe("running");
      expect(attempt.accountId).toBe("default");
      expect(fs.statSync(targetAccount.transcriptRoot).mode & 0o777).toBe(0o777);
    } else if (scenario !== "continuation-refusal") {
      expect(record.phase).toBe("committed"); expect(attempt.accountId).toBe("target");
      expect(attempt.conversationId).toBe(conversationId); expect(attempt.launchId).toBe("launch-1");
      expect(h.ports.conversationGeneration(conversationId)!.sessionId).not.toBe(sourceGeneration!.sessionId);
      expect(h.continuations).toHaveLength(1); expect(providerCreates).toBe(1);
    } else {
      expect(after.state).toBe("needs_decision"); expect(attempt.verdict?.status).toBe("needs_decision");
      h.ports.spawnReceipt = id => ({ state: "completed", launchId: id }) as never;
      const retry = await patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, h.ports);
      expect(retry.error).toBeUndefined(); expect(retry.pipeline).toBeDefined();
    }
  });
}


test("runtime-switch cancellation awaits each admission and keeps its original revision fence", async () => {
  const { cancelPendingRuntimeSwitch } = await import("./runtimeSwitch");
  for (const changed of [false, true]) {
    const effects: string[] = [];
    let revision = 7;
    const registry = {
      deliveryWriteOrBusy: async (correlation: { label: string }, write: () => unknown) => {
        effects.push(`wait:${correlation.label}`);
        await new Promise<void>(resolve => setImmediate(resolve));
        if (changed && correlation.label === "pipeline.switch-cancel") revision++;
        return write();
      },
      conversation: () => ({ migration: { revision } }),
      withdrawConversationReconfigure: () => {
        effects.push("withdraw"); return { kind: "claimed", conversation: { migration: { revision } } };
      },
      reconfigureOwnedCancellableSwitch: () => true,
      cancelConversationSwitch: (_id: string, expected: number) => {
        effects.push(`cancel:${expected}`);
        if (expected !== revision) throw new Error("migration revision is stale");
      },
      releaseSwitchHold: () => { effects.push("release"); },
    };
    const result = cancelPendingRuntimeSwitch(registry as never, STAGE_CONVERSATION, "switch-one");
    expect(effects).toEqual(["wait:pipeline.switch-withdraw"]);
    if (changed) await expect(result).rejects.toThrow("revision is stale");
    else await result;
    expect(effects).toEqual([
      "wait:pipeline.switch-withdraw", "withdraw", "wait:pipeline.switch-cancel", "cancel:7",
      ...changed ? [] : ["wait:pipeline.switch-release", "release"],
    ]);
  }
});

test("runtime-switch cancellation preserves settled failures and an admission failure releases nothing", async () => {
  const { cancelPendingRuntimeSwitch } = await import("./runtimeSwitch");
  for (const kind of ["refused", "settled", "failed", "missing"] as const) {
    const effects: string[] = [];
    const registry = {
      deliveryWriteOrBusy: async (_correlation: unknown, write: () => unknown) => {
        if (kind === "refused") throw new Error("writer deadline");
        return write();
      },
      conversation: () => ({}),
      withdrawConversationReconfigure: () => kind === "missing" ? { kind: "withdrawn", conversation: {} }
        : { kind: "settled", conversation: { reconfigure: { status: kind === "failed" ? "failed" : "applied" } } },
      releaseSwitchHold: () => { effects.push("release"); },
    };
    const result = cancelPendingRuntimeSwitch(registry as never, STAGE_CONVERSATION, "switch-one");
    if (kind === "refused" || kind === "settled") {
      await expect(result).rejects.toThrow(kind === "refused" ? "writer deadline" : "already settled");
      expect(effects).toEqual([]);
    } else {
      await result; expect(effects).toEqual(["release"]);
    }
  }
});


test("a newer runtime selection or failed-switch hold appearing during release keeps its custody", async () => {
  const { cancelPendingRuntimeSwitch } = await import("./runtimeSwitch");
  for (const change of ["selection", "hold"] as const) {
    let current = { reconfigure: { operationId: "switch-one", status: "cancelled" }, switchHold: null as unknown };
    let released = false;
    const registry = {
      conversation: () => current,
      withdrawConversationReconfigure: () => ({ kind: "replayed", conversation: structuredClone(current) }),
      deliveryWriteOrBusy: async (correlation: { label: string }, write: () => unknown) => {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (correlation.label === "pipeline.switch-release") current = change === "selection"
          ? { ...current, reconfigure: { operationId: "switch-two", status: "applying" } }
          : { ...current, switchHold: { reason: "a newer failed switch" } };
        return write();
      },
      releaseSwitchHold: () => { released = true; },
    };
    await expect(cancelPendingRuntimeSwitch(registry as never, STAGE_CONVERSATION, "switch-one"))
      .rejects.toThrow("runtime switch changed");
    expect(released).toBe(false);
  }
});

/* Turbo (docs/design/turbo-mode.md §2.6): a tier-only applyNow on a Codex
   stage changes the live thread's tier in place: no interrupt-and-restart, no
   reconfigure executor, and a continuation only when a turn was actually cut. */
async function inPlaceHarness() {
  const { listCodexAccounts } = await import("@/lib/accounts/codex");
  for (const account of listCodexAccounts()) {
    fs.mkdirSync(account.home, { recursive: true });
    fs.writeFileSync(path.join(account.home, "models_cache.json"), JSON.stringify({ models: ["gpt-6.1-sol", "gpt-6-astra"].map(slug => ({ slug, service_tiers: [{ id: "priority" }, { id: "ultrafast" }] })) }));
  }
  const h = switchHarness();
  h.ports.roleLookup = () => ({ engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-only", promptScaffold: "Stage guidance" });
  let seat = { engine: "codex" as const, model: "gpt-6.1-sol", effort: "high", serviceTier: null as string | null, accountId: "default", sessionId: "session-1", agentPath: STAGE_TRANSCRIPT };
  h.ports.conversationGeneration = () => seat;
  const tierCalls: Array<{ conversationId: string; operationId: string; serviceTier: string | null; cut: string }> = [];
  let answer: "cut" | "armed" | "none" = "none";
  let cutState: "armed" | "cut" | "turn-ended" | "cancelled" | "host-gone" | "unknown" = "armed";
  let refuse: string | null = null;
  const cancelled: string[] = [];
  h.ports.runtimeSwitchTier = async (conversationId, operationId, serviceTier, cut) => {
    tierCalls.push({ conversationId, operationId, serviceTier, cut });
    if (refuse) throw new Error(refuse);
    seat = { ...seat, serviceTier };
    return { cut: answer, appliedTier: serviceTier };
  };
  h.ports.runtimeSwitchTierCut = () => cutState;
  h.ports.cancelRuntimeSwitchTierCut = (_id, key) => { cancelled.push(key); };
  const lane = await runningStage(h);
  const request = (body: Record<string, unknown> = {}) => patchPipeline(lane.id, { action: "override-stage", stageId: "plan", serviceTier: "ultrafast", applyNow: true,
    expectedAttempt: 1, expectedConversationId: STAGE_CONVERSATION, ...body }, h.ports, { kind: "operator" });
  return { ...h, lane, tierCalls, cancelled, request,
    answer: (value: typeof answer) => { answer = value; }, cutState: (value: typeof cutState) => { cutState = value; }, refuse: (value: string | null) => { refuse = value; } };
}

test("production Turbo records an operator tier switch on the running attempt", async () => {
  const h = await inPlaceHarness();
  const { productionPorts } = await import("@/lib/monitor/turboRuntime");
  const ports = spyOn(await import("./engine"), "defaultPipelinePorts").mockReturnValue(h.ports);
  try {
    const result = await productionPorts().stageTier({ pipelineId: h.lane.id, stageId: "plan", attempt: 1,
      definitionTier: null, switchOpen: false, conversationId: STAGE_CONVERSATION }, "ultrafast", "boundary", "turbo:" + h.ports.now());
    expect(result).toEqual({ ok: true });
    await tickPipelines([], h.ports);
    expect(h.tierCalls).toHaveLength(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toMatchObject([{ n: 1, runtimeSwitches: [
      { actor: { kind: "operator" }, inPlace: true, to: { serviceTier: "ultrafast" } },
    ] }]);
  } finally { ports.mockRestore(); }
});

test("production account move records an immediate operator switch on the running attempt", async () => {
  const h = switchHarness();
  const lane = await runningStage(h);
  const { productionPorts } = await import("@/lib/accounts/claudeAccountDecisionForms");
  const ports = spyOn(await import("./engine"), "defaultPipelinePorts").mockReturnValue(h.ports);
  try {
    const at = h.ports.now();
    const result = await productionPorts.moveStage({ version: 1, key: "move", accountId: "default", problem: "limit",
      resetsAt: null, requestedAt: at, updatedAt: at, state: "open",
      work: { kind: "stage", pipelineId: lane.id, stageId: "plan", attempt: 1, project: lane.project, title: lane.task } }, "account-b");
    expect(result.ok).toBe(true);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toMatchObject([{ n: 1, runtimeSwitches: [
      { actor: { kind: "operator" }, phase: "requested", to: { accountId: "account-b" } },
    ] }]);
  } finally { ports.mockRestore(); }
});

test("in-place: a persisted cut intent recovers the interrupted turn before issuing another native switch", async () => {
  const h = await inPlaceHarness();
  await h.request();
  const lane = loadPipelines()[0]!;
  const record = lane.runs[0]!.attempts[0]!.runtimeSwitches![0]!;
  Object.assign(record, { phase: "cutting", cutTurnId: "turn-cut", appliedServiceTier: "ultrafast" });
  savePipelines([lane]);
  const generation = h.ports.conversationGeneration!;
  h.ports.conversationGeneration = (...args) => ({ ...generation(...args)!, serviceTier: "ultrafast" });
  h.ports.runtimeSwitchTierCut = (_conversation, _operation, turnId) => turnId === "turn-cut" ? "cut" : "unknown";
  h.ports.runtimeSwitchTier = async () => { throw new Error("must reconcile the saved cut first"); };
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.phase).toBe("committed");
});

test("in-place: an idle Codex stage takes the tier for its next turn; nothing is cut, restarted or continued", async () => {
  const h = await inPlaceHarness();
  const initial = loadPipelines()[0]!;
  Object.assign(initial.runs[0]!.attempts[0]!.effectiveRole, { preferredServiceTier: "priority", serviceTierSource: "role-default" });
  savePipelines([initial]);
  const chosen = await h.request({ turbo: "turbo:2026-10-21T12:00:00.000Z", applyNowCut: "boundary" });
  expect(chosen.error).toBeUndefined();
  expect(chosen.runtimeSwitch).toMatchObject({ mode: "fork", inPlace: true, cut: "boundary", turbo: "turbo:2026-10-21T12:00:00.000Z", to: { serviceTier: "ultrafast", accountId: "default" } });
  expect(chosen.graphEdit?.summary).toContain("(Turbo turbo:2026-10-21T12:00:00.000Z)");
  await tickPipelines([], h.ports);
  const after = loadPipelines()[0]!;
  const attempt = after.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches![0]).toMatchObject({ phase: "committed", tierCut: "none" });
  expect(attempt.effectiveRole).toMatchObject({ preferredServiceTier: "priority", serviceTierSource: "role-default" });
  expect(after.stages.find(stage => stage.id === "plan")!.serviceTier ?? null).toBeNull();
  expect(h.tierCalls).toEqual([{ conversationId: STAGE_CONVERSATION, operationId: expect.stringMatching(/^pswitch-.*-tier$/), serviceTier: "ultrafast", cut: "boundary" }]);
  expect(h.operations.size).toBe(0);
  expect(h.continuations).toHaveLength(0);
  expect(attempt.n).toBe(1); expect(h.spawnCount()).toBe(1);
});

test("#3976: an armed tier boundary accepts the running turn's completion", async () => {
  const h = await inPlaceHarness();
  const originalTurnStartedAt = h.wallClock() - 100;
  h.setTurn({ turn: "busy", turnStartedAt: originalTurnStartedAt, message: null, lastRecordAt: h.wallClock() });
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  const before = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  const floor = before.runtimeEvidenceSince ?? before.startedAt;
  const result = await reportStageCompletion({ verdict: "pass", summary: "Tier boundary work completed" },
    { kind: "agent", role: "architect", conversationId: STAGE_CONVERSATION }, h.ports);
  expect(result.error).toBeUndefined();
  expect(result.report?.turnStartedAt).toBe(originalTurnStartedAt);
  const legacy = loadPipelines()[0]!;
  delete legacy.runs[0]!.attempts[0]!.report!.turnStartedAt;
  savePipelines([legacy]);
  h.cutState("turn-ended");
  await tickPipelines([], h.ports);
  const after = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(after.runtimeSwitches![0]).toMatchObject({ phase: "committed", tierCut: "turn-ended" });
  expect(after.runtimeSwitches![0]!.continuedAt).toBeUndefined();
  expect(after.runtimeEvidenceSince ?? after.startedAt).toBe(floor);
  expect(after.report?.verdict.status).toBe("pass");
  expect(h.continuations).toHaveLength(0);
});

test.each(["cut", "unknown", "host-gone"] as const)("an in-place %s boundary keeps report admission fenced", async state => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  h.cutState(state);
  expect(await reportStageCompletion({ verdict: "pass", summary: "Incomplete switch" },
    { kind: "agent", role: "architect", conversationId: STAGE_CONVERSATION }, h.ports))
    .toMatchObject({ code: "STAGE_REPORT_RUNTIME_SWITCH" });
});

test("#3976: a turn ending before its tier cut settles from its original completion evidence", async () => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  const completedAt = h.wallClock() + 1000;
  h.setTurn({ turn: "terminal", message: { text: 'Finished\n```json\n{"status":"pass"}\n```', ts: completedAt }, lastRecordAt: completedAt });
  h.advance(2000);
  h.cutState("turn-ended");
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
  expect(h.continuations).toHaveLength(0);
});

test("#3976: a report accepted before a native cut cannot settle the continuation", async () => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  expect(await reportStageCompletion({ verdict: "pass", summary: "Completed before the cut" },
    { kind: "agent", role: "builder", conversationId: STAGE_CONVERSATION }, h.ports)).toMatchObject({ report: { verdict: { status: "pass" } } });
  h.advance(2000);
  h.cutState("cut");
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);
  const afterCut = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(afterCut.state).toBe("running");
  expect(afterCut.verdict).toBeNull();
  h.setTurn({ turn: "terminal", message: null, lastRecordAt: h.wallClock() + 1 });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict).toBeNull();
});

test("#3976: an equal report and cut timestamp fences the predecessor report", async () => {
  const h = await inPlaceHarness();
  const originalTurnStartedAt = h.wallClock() - 100;
  h.setTurn({ turn: "busy", turnStartedAt: originalTurnStartedAt, message: null, lastRecordAt: h.wallClock() });
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  const result = await reportStageCompletion({ verdict: "pass", summary: "Predecessor result" },
    { kind: "agent", role: "builder", conversationId: STAGE_CONVERSATION }, h.ports);
  expect(result.error).toBeUndefined();
  expect(result.report?.turnStartedAt).toBe(originalTurnStartedAt);

  h.cutState("cut");
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches![0]!.cutAt).toBe(result.report!.at);
  expect(h.continuations).toHaveLength(1);
  expect(attempt.verdict).toBeNull();
});

test.each(["live host", "exited host"] as const)("#3976: continuation verdict owns settlement with a prior report and %s", async host => {
  const h = await inPlaceHarness();
  const originalTurnStartedAt = h.wallClock() - 100;
  h.setTurn({ turn: "busy", turnStartedAt: originalTurnStartedAt, message: null, lastRecordAt: h.wallClock() });
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  expect(await reportStageCompletion({ verdict: "pass", summary: "Predecessor result" },
    { kind: "agent", role: "builder", conversationId: STAGE_CONVERSATION }, h.ports)).toMatchObject({ report: { turnStartedAt: originalTurnStartedAt } });
  h.advance(2_000);
  h.cutState("cut");
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(1);

  h.advance(2_000);
  const continuationStartedAt = h.wallClock() + 1;
  const terminalAt = continuationStartedAt + 1;
  h.setTurn({ turn: "terminal", turnStartedAt: continuationStartedAt,
    message: { text: '```json\n{"status":"fail","findings":[]}\n```', ts: terminalAt }, lastRecordAt: terminalAt });
  if (host === "exited host") h.ports.conversationAgentActive = async () => false;
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.verdict?.status).toBe("fail");
  expect(attempt.output).not.toContain("Predecessor result");
  expect(h.continuations).toHaveLength(1);
});

test("#3976: a report without native turn identity cannot cross a confirmed cut by timestamp", async () => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  const reported = await reportStageCompletion({ verdict: "pass", summary: "Predecessor result" },
    { kind: "agent", role: "builder", conversationId: STAGE_CONVERSATION }, h.ports);
  expect(reported.error).toBeUndefined();

  // Legacy reports may lack the turn witness. A timestamp just after the cut
  // cannot establish ownership because the conversation is reused in place.
  const withoutTurnWitness = loadPipelines()[0]!;
  const attempt = withoutTurnWitness.runs[0]!.attempts[0]!;
  delete attempt.report!.turnStartedAt;
  savePipelines([withoutTurnWitness]);
  h.advance(2_000);
  h.cutState("cut");
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const cut = loadPipelines()[0]!;
  const cutAttempt = cut.runs[0]!.attempts[0]!;
  cutAttempt.runtimeSwitches![0]!.cutAt = new Date(Date.parse(reported.report!.at) - 1).toISOString();
  savePipelines([cut]);

  h.advance(2_000);
  const continuationStartedAt = h.wallClock() + 1;
  const terminalAt = continuationStartedAt + 1;
  h.setTurn({ turn: "terminal", turnStartedAt: continuationStartedAt,
    message: { text: '```json\n{"status":"fail","findings":[]}\n```', ts: terminalAt }, lastRecordAt: terminalAt });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);

  const settled = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(settled.verdict?.status).toBe("fail");
  expect(settled.output).not.toContain("Predecessor result");
  expect(h.continuations).toHaveLength(1);
});

test.each(["fresh", "legacy", "legacy with a later cut"] as const)("#3976: retained uncut tier settlement (%s)", async shape => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  const completedAt = h.wallClock() + 1000;
  h.advance(2000);
  h.cutState("turn-ended");
  await tickPipelines([], h.ports);

  const persisted = loadPipelines()[0]!;
  const attempt = persisted.runs[0]!.attempts[0]!;
  const record = attempt.runtimeSwitches![0]!;
  expect(record).toMatchObject({ phase: "committed", tierCut: "turn-ended" });
  expect(record.cutAt).toBeUndefined();
  if (shape !== "fresh") {
    record.continuedAt = record.settledAt!;
    attempt.runtimeEvidenceSince = record.continuedAt;
  }
  savePipelines([persisted]);
  const laterCut = shape === "legacy with a later cut";
  if (laterCut) {
    h.advance(1000);
    h.answer("cut");
    expect((await h.request({ serviceTier: "priority" })).error).toBeUndefined();
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches!.at(-1)).toMatchObject({
      phase: "committed", tierCut: "cut", continuedAt: expect.any(String),
    });
  }
  h.setTurn({ turn: "terminal", message: { text: 'Finished\n```json\n{"status":"pass"}\n```', ts: completedAt }, lastRecordAt: completedAt });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const final = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(final.state).toBe(laterCut ? "running" : "passed");
  expect(final.verdict?.status).toBe(laterCut ? undefined : "pass");
  expect(h.continuations).toHaveLength(laterCut ? 1 : 0);
  expect(h.spawnCount()).toBe(1);
});

test("#3976: an unconfirmed expired tier cut becomes a visible decision", async () => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  h.cutState("unknown");
  h.advance(11 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.stateDetail).toContain("cut outcome");
  expect(h.continuations).toHaveLength(0);
});

test.each([["session", 1], ["session", 2], ["account", 1], ["account", 2]] as const)("late tier cancellation keeps a changed %s fenced at read %d", async (change, changeOnRead) => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  h.advance(11 * 60_000);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  const generation = h.ports.conversationGeneration!(STAGE_CONVERSATION)!;
  let reads = 0;
  h.ports.runtimeSwitchTierCut = async (): Promise<"cancelled"> => {
    if (++reads === changeOnRead) {
      if (change === "session") h.ports.conversationGeneration = () => ({ ...generation, sessionId: "session-replacement" });
      else h.ports.allowedAccountIds = () => [];
    }
    return "cancelled";
  };
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(h.continuations).toHaveLength(0);
});

test.each(["cut", "generation", "account"] as const)("tier report admission rechecks %s after the preview", async change => {
  const h = await inPlaceHarness();
  h.answer("armed");
  await h.request({ applyNowCut: "boundary" });
  await tickPipelines([], h.ports);
  const read = h.ports.durableTurnEvidence;
  h.ports.durableTurnEvidence = async (...args) => {
    const evidence = await read(...args);
    if (change === "cut") h.cutState("cut");
    if (change === "account") h.ports.allowedAccountIds = () => [];
    if (change === "generation") {
      const generation = h.ports.conversationGeneration!(STAGE_CONVERSATION)!;
      h.ports.conversationGeneration = () => ({ ...generation, sessionId: "session-replacement" });
    }
    return evidence;
  };
  expect(await reportStageCompletion({ verdict: "pass", summary: "Admission changed" },
    { kind: "agent", role: "architect", conversationId: STAGE_CONVERSATION }, h.ports))
    .toMatchObject({ code: "STAGE_REPORT_RUNTIME_SWITCH" });
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.report).toBeUndefined();
});

test("in-place: a cut turn is continued exactly once on the same attempt", async () => {
  const h = await inPlaceHarness();
  h.answer("cut");
  expect((await h.request()).error).toBeUndefined();
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches![0]).toMatchObject({ phase: "committed", tierCut: "cut" });
  expect(h.continuations).toHaveLength(1);
  expect(h.operations.size).toBe(0);
  expect(attempt.effectiveRole.serviceTier).toBe("ultrafast");
  expect(h.spawnCount()).toBe(1);
});

test("a delivered tier continuation survives real controller process restarts without redispatch", async () => {
  const h = await inPlaceHarness();
  h.answer("cut");
  await h.request();
  await tickPipelines([], h.ports);
  const pipeline = loadPipelines()[0]!;
  expect(pipeline.runs[0]!.attempts[0]!.runtimeSwitches![0]!.phase).toBe("continuing");
  expect(h.continuations).toHaveLength(1);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tier-continuation-restart-"));
  const snapshot = path.join(root, "snapshot.json");
  const script = path.join(root, "restart.mjs");
  fs.writeFileSync(snapshot, JSON.stringify({ pipeline, at: h.ports.now() }));
  fs.writeFileSync(script, `
    import fs from "node:fs";
    import { driveRuntimeSwitch } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dir, "runtimeSwitch.ts")).href)};
    const { pipeline, at } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const attempt = pipeline.runs[0].attempts[0], record = attempt.runtimeSwitches[0];
    const admitted = record.continuationDispatch.at;
    const ports = {
      now: () => at, allowedAccountIds: () => ["default"],
      runtimeSwitchDelivery: async () => ({ state: "delivered", at: admitted }),
      conversationGeneration: () => ({ ...record.to, sessionId: record.from.sessionId, agentPath: record.from.agentPath }),
      durableTurnEvidence: async () => ({ turn: "busy", turnStartedAt: Date.parse(admitted) + 1 }),
      resumeSeveredTurn: async () => { throw new Error("duplicate continuation dispatch"); },
    };
    await driveRuntimeSwitch(pipeline, pipeline.stages[0], attempt, ports,
      () => fs.writeFileSync(process.argv[2], JSON.stringify({ pipeline, at })),
      async () => { throw new Error("unexpected successor launch"); });
    if (record.phase !== "committed") throw new Error("continuation did not reconcile: " + record.phase);
  `);
  try {
    for (let restart = 0; restart < 2; restart++) {
      const env: NodeJS.ProcessEnv = { ...process.env, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
      for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "LLV_STATE_DIR"]) {
        env[key] = path.join(root, `restart-${restart}`, key.toLowerCase());
        fs.mkdirSync(env[key]!, { recursive: true });
      }
      const child = Bun.spawn([process.execPath, script, snapshot], { env, stdout: "pipe", stderr: "pipe" });
      const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ exit, output: stdout + stderr }).toEqual({ exit: 0, output: "" });
    }
    expect(JSON.parse(fs.readFileSync(snapshot, "utf8")).pipeline.runs[0].attempts[0].runtimeSwitches[0].phase).toBe("committed");
    expect(h.continuations).toHaveLength(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("in-place: Turbo keeps the conversation's account when the automatic selector prefers another", async () => {
  const h = await inPlaceHarness();
  h.ports.allowedAccountIds = () => ["default", "other"];
  h.ports.resolveProjectSpawn = (_engine, request) => ({ kind: "available", account: { accountId: request.requestedId ?? "other" } } as never);
  const chosen = await h.request({ turbo: "turbo:2026-10-21T12:00:00.000Z", applyNowCut: "boundary" });
  expect(chosen.error).toBeUndefined();
  expect(chosen.runtimeSwitch).toMatchObject({ inPlace: true, to: { accountId: "default" } });
  await tickPipelines([], h.ports);
  expect(h.tierCalls).toHaveLength(1);
  expect(h.spawnCount()).toBe(1);
});

test("in-place: Turbo does not adopt another actor's open switch even when its tier matches", async () => {
  const h = await inPlaceHarness();
  expect((await h.request()).error).toBeUndefined();
  const turbo = await h.request({ turbo: "turbo:2026-10-21T12:00:00.000Z", applyNowCut: "boundary" });
  expect(turbo.status).toBe(409);
  expect(turbo.error).toContain("another runtime switch");
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toHaveLength(1);
});

test("in-place: Turbo clears the thread tier on revert even when the role now defaults to priority", async () => {
  const h = await inPlaceHarness();
  expect((await h.request({ turbo: "turbo:2026-10-21T12:00:00.000Z", applyNowCut: "boundary" })).error).toBeUndefined();
  await tickPipelines([], h.ports);
  h.ports.roleLookup = () => ({ engine: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: "priority", access: "read-only", promptScaffold: "Stage guidance" });
  h.ports.resolveProjectSpawn = () => { throw new Error("paid-credit approval ended; no capacity remains"); };
  const returned = await h.request({ serviceTier: null, applyNowCut: "none", turbo: "turbo:2026-10-21T12:00:00.000Z" });
  expect(returned.error).toBeUndefined();
  expect(returned.runtimeSwitch?.to.serviceTier).toBeNull();
  await tickPipelines([], h.ports);
  expect(h.tierCalls.at(-1)).toMatchObject({ serviceTier: null, cut: "none" });
  expect(h.continuations).toHaveLength(0);
});

test("in-place: Turbo returns on the live account while preserving a newer future account pin", async () => {
  const h = await inPlaceHarness();
  const turboKey = "turbo:2026-10-21T12:00:00.000Z";
  expect((await h.request({ turbo: turboKey, applyNowCut: "boundary" })).error).toBeUndefined();
  await tickPipelines([], h.ports);
  const pin = await h.request({ account: "other", serviceTier: null, applyNow: false, expectedAttempt: undefined, expectedConversationId: undefined, turbo: turboKey });
  expect(pin.error).toBeUndefined();
  const returned = await h.request({ serviceTier: null, applyNowCut: "none", turbo: turboKey });
  expect(returned.error).toBeUndefined();
  expect(returned.runtimeSwitch?.to).toMatchObject({ accountId: "default", serviceTier: null });
  await tickPipelines([], h.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches?.at(-1)?.phase).toBe("committed");
  expect(loadPipelines()[0]!.stages.find(stage => stage.id === "plan")!.account).toBe("other");
  expect(h.tierCalls.at(-1)).toMatchObject({ conversationId: STAGE_CONVERSATION, serviceTier: null, cut: "none" });
  expect(h.spawnCount()).toBe(1);
});

test("in-place: an armed cut waits for the tool call, then continues; a turn that ends first is not continued", async () => {
  const h = await inPlaceHarness();
  h.answer("armed");
  expect((await h.request()).error).toBeUndefined();
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]).toMatchObject({ phase: "switching", tierCut: "armed" });
  await tickPipelines([], h.ports);
  expect(h.continuations).toHaveLength(0);
  h.cutState("cut");
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]).toMatchObject({ phase: "committed", tierCut: "cut" });
  expect(h.continuations).toHaveLength(1);

  const ended = await inPlaceHarness();
  ended.answer("armed");
  expect((await ended.request()).error).toBeUndefined();
  await tickPipelines([], ended.ports);
  ended.cutState("turn-ended");
  await tickPipelines([], ended.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]).toMatchObject({ phase: "committed", tierCut: "turn-ended" });
  expect(ended.continuations).toHaveLength(0);

  // An unresolved cancellation keeps the operation open until terminal evidence arrives.
  const lost = await inPlaceHarness();
  lost.answer("armed");
  expect((await lost.request()).error).toBeUndefined();
  await tickPipelines([], lost.ports);
  lost.advance(11 * 60_000);
  await tickPipelines([], lost.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]).toMatchObject({ phase: "switching", tierCut: "armed" });
  expect(lost.cancelled).toHaveLength(1);
  expect(lost.continuations).toHaveLength(0);
  lost.cutState("cancelled");
  await tickPipelines([], lost.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]).toMatchObject({ phase: "committed", tierCut: "cancelled" });
});

test("in-place: Turbo's revert asks for no cut; a refusal fails the switch without a restart", async () => {
  const h = await inPlaceHarness();
  expect((await h.request({ serviceTier: null, applyNowCut: "none" })).error).toBeUndefined();
  // Already default: nothing to switch.
  expect(h.tierCalls).toHaveLength(0);
  expect((await h.request({ applyNowCut: "none" })).error).toBeUndefined();
  await tickPipelines([], h.ports);
  expect(h.tierCalls.at(-1)).toMatchObject({ serviceTier: "ultrafast", cut: "none" });

  const refused = await inPlaceHarness();
  refused.refuse("this conversation's host cannot change its speed in place");
  expect((await refused.request()).error).toBeUndefined();
  await tickPipelines([], refused.ports);
  const attempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(attempt.runtimeSwitches![0]!.phase).toBe("failed");
  expect(attempt.runtimeSwitches![0]!.outcome).toContain("keeps its speed");
  expect(attempt.state).toBe("running");
  expect(refused.operations.size).toBe(0); expect(refused.continuations).toHaveLength(0);
  expect(refused.spawnCount()).toBe(1);
});

test("in-place: expiry rechecks native cut evidence after cancellation", async () => {
  const h = await inPlaceHarness();
  h.answer("armed");
  expect((await h.request()).error).toBeUndefined();
  await tickPipelines([], h.ports);
  h.advance(11 * 60_000);
  const pipeline = loadPipelines()[0]!;
  const stage = pipeline.stages.find(item => item.id === "plan")!;
  const attempt = pipeline.runs[0]!.attempts[0]!;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  h.ports.cancelRuntimeSwitchTierCut = async () => { events.push("cancel-entered"); enter(); await held; h.cutState("cut"); events.push("cancelled"); };
  const { driveRuntimeSwitch } = await import("./runtimeSwitch");
  const work = driveRuntimeSwitch(pipeline, stage, attempt, h.ports, () => {
    if (attempt.runtimeSwitches!.at(-1)!.phase === "committed") events.push("committed");
  }, async () => { throw new Error("a tier switch never spawns a successor"); });
  await entered;
  release();
  await work;
  expect(events).toEqual(["cancel-entered", "cancelled"]);
  expect(h.continuations).toHaveLength(1);
  expect(attempt.runtimeSwitches!.at(-1)).toMatchObject({ phase: "continuing", tierCut: "cut" });
});

test("in-place applies only to a tier-only change; a model change still forks", async () => {
  const h = await inPlaceHarness();
  const fork = await h.request({ model: "gpt-6-astra" });
  expect(fork.runtimeSwitch?.mode).toBe("fork");
  expect(fork.runtimeSwitch?.inPlace).toBeUndefined();
  const other = await inPlaceHarness();
  expect((await other.request({ model: "gpt-6-astra", applyNowCut: "none" })).status).toBe(400);
});

// Exercise the public controls with real sessions, grants and workspace checks.
// Keep the controller asleep and substitute only its runtime and checkout ports.
const controls = {
  pause: { action: "pause" },
  stop: { action: "pause", stopNow: true },
  resume: { action: "resume" },
  model: { action: "override-stage", stageId: "plan", model: "opus" },
  switch: { action: "override-stage", stageId: "plan", model: "opus", applyNow: true },
  append: { action: "override-stage", stageId: "plan", prompt: "Plan\nCheck output" },
  replace: { action: "override-stage", stageId: "plan", prompt: "Check output" },
  retry: { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 },
  add: { action: "add-stage", stage: { id: "extra", kind: "run", role: { roleId: "architect" }, prompt: "Check output", next: null } },
  close: { action: "close" },
  parked: { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 },
} as const;

function parkForRetry(lane: import("./types").Pipeline, ports: PipelinePorts) {
  lane.state = "needs_decision";
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.state = "needs_decision";
  attempt.completedAt = ports.now();
  attempt.verdict = { status: "needs_decision", findings: [] };
  ports.conversationAgentActive = async () => false;
  ports.spawnReceipt = id => id === attempt.launchId ? { state: "completed", launchId: id,
    conversationId: STAGE_CONVERSATION, sessionId: "session-1", transcript: STAGE_TRANSCRIPT, paneId: null, accountId: "default" } : null;
}

function useControlPorts(engine: typeof import("./engine"), ports: PipelinePorts) {
  const patch = engine.patchPipeline;
  return spyOn(engine, "patchPipeline").mockImplementation((id, request, _, ...rest) =>
    patch(id, request, ports, ...rest));
}

async function controlService(agent: boolean) {
  const { productionDomainDependencies, viewerMcpBindings, viewerMcpToolPolicy } = await import("@/lib/mcp/bindings");
  const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
  const { withWorkspaceMcpFence } = await import("@/lib/mcp/workspaceFence");
  const engine = await import("./engine");
  const conversationId = "conversation_creator";
  const domain: typeof productionDomainDependencies = {
    ...productionDomainDependencies,
    patchPipeline: engine.patchPipeline,
    ...(agent && {
      attentionAuthority: () => ({ kind: "worker" as const, conversationId, role: "builder" }),
      callerAttribution: () => ({ kind: "agent" as const, conversationId, role: "builder" }),
      workspaceProject: () => "viewer",
      workspaceConversation: id => id === conversationId ? {
        id, projectOwnership: { project: "viewer" }, generations: [],
      } as unknown as import("@/lib/agent/registry").RegistryConversation : null,
    }),
  };
  return withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, domain),
    new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain)), domain);
}

function actionCaller(store: import("@/lib/team/store").TeamStore, memberId: string, createdAt: number) {
  const records = store.oauth();
  const clientId = "controls", resource = "fixture", grantId = "grant-" + memberId;
  const tokenHash = createHash("sha256").update(grantId).digest("hex");
  const fields = { memberId, clientId, resource, scope: "delegatus.read delegatus.act", createdAt, expiresAt: createdAt + 60000 };
  records.insertCode({ ...fields, codeHash: memberId, redirectUri: resource, codeChallenge: memberId, consumedAt: null, grantId: null });
  expect(records.exchangeCode(memberId, createdAt, () => ({
    grant: { ...fields, id: grantId, clientKind: "dcr", clientName: clientId, lastUsedAt: createdAt, revokedAt: null, revokedReason: null },
    tokens: [{ tokenHash, grantId, kind: "access", createdAt, expiresAt: fields.expiresAt, rotatedAt: null, revokedAt: null }],
  })).outcome).toBe("issued");
  return { memberId, grantId, action: { tokenHash, clientId, resource } };
}

for (const channel of ["HTTP", "MCP agent", "MCP action"] as const) {
  for (const access of ["owner", "member", "excluded"] as const) {
    test(`running controls through ${channel} as ${access}`, async () => {
      const { NextRequest } = await import("next/server");
      const { PATCH } = await import("@/app/api/pipelines/[id]/route");
      const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
      const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
      const { ACTIONS, callAction } = await import("@/lib/mcp/observer/actions");
      const { setOAuthClockForTests } = await import("@/lib/oauth/server");
      const engine = await import("./engine");
      const previous = process.env.LLV_STATE_DIR!;
      process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(previous, "controls-"));
      resetTeamStoreForTests();
      const h = switchHarness();
      const stops = spyOn(h.ports, "stopStageAgent");
      const writer = useControlPorts(engine, h.ports);
      try {
        const lane = await runningStage(h);
        const store = teamStore(), at = h.ports.now();
        const memberId = access === "owner" ? "m_owner" : "m_member";
        for (const role of ["member", "owner"] as const) store.insertMember({ id: "m_" + role, name: role,
          role, status: "active", color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null });
        store.insertWorkspace({ id: "w_controls", name: "Controls", nameKey: "controls", color: "teal", createdAt: at, updatedAt: at, createdBy: "m_owner" });
        store.insertWorkspaceProject({ project: lane.project, workspaceId: "w_controls", addedAt: at, addedBy: "m_owner" });
        store.putWorkspaceMember("w_controls", "m_member", "member", "m_owner", at);
        store.admitConversationMember("conversation_creator", memberId);
        setOAuthClockForTests(h.wallClock);
        const session = mintSession(store, memberId, "claim", { surface: "desktop", browser: "chrome" });
        const caller = actionCaller(store, memberId, h.wallClock());
        const service = await controlService(channel === "MCP agent");
        if (access === "excluded") store.removeWorkspaceMember("w_controls", memberId);
        for (const [label, body] of Object.entries(controls)) {
          const args = { ...body, clientRequestId: "control-" + label, pipelineId: lane.id };
          const external = ACTIONS.pipeline_action.input.safeParse(args);
          if (channel === "MCP action") {
            const supported = !["stop", "model", "switch", "append", "replace", "add"].includes(label);
            expect(external.success, label).toBe(supported);
            if (!supported) continue;
          }
          // Each command sees the same running attempt, including the refusal cases.
          const seed = structuredClone(lane);
          h.ports.conversationAgentActive = async () => true;
          h.ports.spawnReceipt = () => null;
          if (label === "resume") { seed.state = "paused"; seed.pausedState = "running"; }
          if (label === "parked") parkForRetry(seed, h.ports);
          savePipelines([seed]);
          const before = structuredClone(loadPipelines()[0]!);
          stops.mockClear();
          const invoke = async () => {
            if (channel === "HTTP") {
              const { viewerControlOrigin } = await import("@/lib/mcp/controlEndpoint");
              const url = new URL("/api/pipelines/" + lane.id, viewerControlOrigin({ LLV_VIEWER_PORT: "1" }));
              const request = new NextRequest(url, {
                method: "PATCH", body: JSON.stringify(body),
                headers: { host: url.host, "content-type": "application/json", cookie: MEMBER_COOKIE + "=" + session.value },
              });
              const response = await PATCH(request, { params: Promise.resolve({ id: lane.id }) });
              return { ...await response.json(), ok: response.ok, status: response.status };
            }
            if (channel === "MCP agent") return service.callTool("pipeline_action", args);
            return callAction("pipeline_action", ACTIONS.pipeline_action.input.parse(args), caller, store, service, new AbortController().signal);
          };
          const reply = await invoke() as { ok: boolean; code?: string; status?: number; error?: string };
          const after = loadPipelines()[0]!, attempt = after.runs[0]!.attempts[0]!;
          const check = (value: unknown) => expect(value, [label, reply.error ?? "accepted"].join(" "));
          check(h.spawnCount()).toBe(1);
          if (access === "excluded" || label === "retry") {
            check(reply.ok).toBe(false);
            if (access === "excluded") check(reply.code).toBe("workspace_forbidden");
            else check(reply.error).toContain("not confirmed stalled");
            if (channel === "HTTP") check(reply.status).toBe(access === "excluded" ? 403 : 409);
            check(after).toEqual(before);
            check(stops).toHaveBeenCalledTimes(0);
            continue;
          }
          check(reply.ok).toBe(true);
          if (channel === "HTTP") check(reply.status).toBe(200);
          check(after.state).toBe(body.action === "pause" ? "paused" : label === "close" ? "closed" : "running");
          check(stops).toHaveBeenCalledTimes(label === "stop" ? 1 : 0);
          const actor = channel === "MCP agent" ? "agent" : "operator";
          if (body.action === "pause") {
            check(after.pause?.actor?.kind).toBe(actor);
            check(Boolean(attempt.suspension?.stoppedAt)).toBe(label === "stop");
          }
          if (body.action === "add-stage" || "prompt" in body) {
            const target = after.stages[body.action === "add-stage" ? 1 : 0]!;
            check(target.prompt).toBe(body.action === "add-stage" ? body.stage.prompt : body.prompt);
            check(attempt.definition?.prompt).toBe("Plan");
            check(target.promptOrigin?.kind).toBe(actor);
            check(target.promptOrigin?.teammateId).toBe(access === "member" ? memberId : undefined);
          }
          if (body.action === "override-stage") {
            check(attempt.effectiveRole.model).toBe("fable");
            check(after.runs[0]!.attempts).toHaveLength(1);
            check(attempt.runtimeSwitches ?? []).toHaveLength(label === "switch" ? 1 : 0);
            if (label === "switch") check(attempt.runtimeSwitches).toMatchObject([{ actor: { kind: actor }, phase: "requested", to: { model: "opus" } }]);
            else {
              check(after.graphEdits?.at(-1)).toMatchObject({ actor: { kind: actor }, appliesFromAttempt: 2 });
              if ("model" in body) check(after.stages[0]!.effectiveRole.model).toBe("opus");
            }
          }
          if (label === "parked") check(after.cursor?.state).toBe("pending");
          if (label === "resume") check(after.pause).toBeUndefined();
          if (label === "close") check(after.cursor).toBeNull();
        }
      } finally {
        writer.mockRestore();
        stops.mockRestore();
        setOAuthClockForTests(null);
        resetTeamStoreForTests();
        process.env.LLV_STATE_DIR = previous;
      }
    }, 60000);
  }
}

test("background controls close a running stage after activation and during health cleanup", async () => {
  const engine = await import("./engine");
  const h = switchHarness();
  const lane = await runningStage(h);
  const { triageStuckLanes } = await import("@/lib/boardMaintenance/triage");
  const triage = await triageStuckLanes(lane.project, {
    sources: { now: h.wallClock, pipelines: () => [lane], tasks: () => [], liveness: async () => [] },
    save: () => {},
  });
  expect(triage.closed).toEqual([]);
  expect(loadPipelines()[0]!.state).toBe("running");
  lane.activationCloseRequested = true;
  savePipelines([lane]);
  await engine.drainStageActivations(h.ports);
  await engine.drainStageActivations(h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "closed", cursor: null });
  expect(h.spawnCount()).toBe(1);

  const health = switchHarness();
  const probe = await runningStage(health);
  const writer = useControlPorts(engine, health.ports);
  try {
    const { productionHealthCheckPorts } = await import("@/lib/onboarding/healthCheck");
    const ports = await productionHealthCheckPorts();
    const problems = await ports.cleanup({ pipelineId: probe.id, seatConversationId: null, stateDir: "check", project: null, repoDir: null });
    expect(problems).toEqual([]);
    expect(loadPipelines()[0]).toMatchObject({ state: "closed", cursor: null, closeTeardown: { acknowledgeHosts: true } });
    expect(health.spawnCount()).toBe(1);
  } finally { writer.mockRestore(); }
});

test("background controls pin the account and retry a parked stage once", async () => {
  const h = switchHarness();
  const lane = await runningStage(h);
  parkForRetry(lane, h.ports);
  savePipelines([lane]);
  const { productionPorts } = await import("@/lib/accounts/claudeAccountDecisionForms");
  const engine = await import("./engine");
  const writer = useControlPorts(engine, h.ports);
  try {
    const at = h.ports.now();
    const result = await productionPorts.moveStage({ version: 1, key: "parked", accountId: "default", problem: "limit",
      resetsAt: null, requestedAt: at, updatedAt: at, state: "open",
      work: { kind: "stage", pipelineId: lane.id, stageId: "plan", attempt: 1, project: lane.project, title: lane.task } }, "account-b");
    expect(result.ok, result.detail).toBe(true);
    expect(loadPipelines()[0]).toMatchObject({ state: "running", stages: [{ account: "account-b" }], cursor: { state: "pending" } });
    expect(writer.mock.calls.map(call => call[1].action)).toEqual(["override-stage", "override-stage", "retry-stage"]);
    expect(h.spawnCount()).toBe(1);
  } finally { writer.mockRestore(); }
});

test("background controls restore only the matching Turbo stage definition", async () => {
  const h = await inPlaceHarness();
  const { productionPorts } = await import("@/lib/monitor/turboRuntime");
  const ports = spyOn(await import("./engine"), "defaultPipelinePorts").mockReturnValue(h.ports);
  try {
    const stage = { pipelineId: h.lane.id, stageId: "plan", attempt: 1 };
    const episode = "turbo:" + h.ports.now();
    const turbo = productionPorts();
    await turbo.restoreStageDefinition(stage, "ultrafast", "ultrafast", episode);
    expect(loadPipelines()[0]!.graphEdits ?? []).toHaveLength(0);
    await turbo.restoreStageDefinition(stage, "ultrafast", null, episode);
    expect(loadPipelines()[0]!.stages[0]!.serviceTier).toBe("ultrafast");
    await turbo.restoreStageDefinition(stage, null, "ultrafast", episode);
    expect(loadPipelines()[0]!.stages[0]!.serviceTier).toBeNull();
    expect(h.tierCalls).toHaveLength(0);
  } finally { ports.mockRestore(); }
});
