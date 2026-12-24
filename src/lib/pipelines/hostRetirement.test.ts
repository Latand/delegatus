import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { pipelineHostHasLiveWork } from "./hostRetirement";
import { classifyProviderCondition } from "./providerConditions";
import * as retirement from "./hostRetirement";
import { buildPipeline, isStoredPipeline, pipelineIdentity, savePipelines } from "./store";
import { pipelineRetirementReader } from "./retirementEvidence";
import { runtimeIdleKillMatches } from "@/lib/runtime/contracts";
import { registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { checkpointControlFacts } from "@/lib/agentState/control";
import { recordedAgentScope, recordedScopeProcess, sameAgentScope } from "@/lib/runtime/agentScope";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import { terminateStructuredHostTree } from "@/lib/runtime/structuredHostControl";
import type { Pipeline, PipelineStageAttempt } from "./types";

const roots: string[] = [];
const priorState = process.env.LLV_STATE_DIR;
afterEach(() => {
  if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const cut = Date.parse("2026-10-01T10:00:02Z");
const ref = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: cut, controlGeneration: "control-fixture" };

/** Execute the exact production queue callback with fake kernel boundaries.
    Source extraction keeps this suite independent of global controller timers. */
function productionTermination(dependencies: Record<string, unknown>) {
  const source = fs.readFileSync(path.join(import.meta.dir, "../runtime/structuredDeliveryController.ts"), "utf8");
  const begin = source.indexOf("    async (conversationId, expectedKey, onlyIfIdle, authority");
  const end = source.indexOf("\n    () => scheduleAutomaticRetry(),", begin);
  expect(begin).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(begin);
  const callback = source.slice(begin, end).trim().replace(/,$/, "");
  const javascript = new Bun.Transpiler({ loader: "ts" }).transformSync(`const callback = ${callback};`);
  return new Function(...Object.keys(dependencies), `${javascript} return callback;`)(...Object.values(dependencies)) as
    (conversation: string, key: { engine: "codex" | "claude"; sessionId: string }, idle: unknown, authority: unknown, recovery?: typeof ref) => Promise<boolean>;
}

function fixture(engine: "codex" | "claude" = "codex") {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "provider-retirement-"));
  roots.push(root);
  const transcript = path.join(root, "session.jsonl");
  const record = (time: number, payload: Record<string, unknown>) => ({ type: "event_msg", timestamp: new Date(time).toISOString(), payload });
  const nativeCut = (time: number) => engine === "codex"
    ? record(time, { type: "task_complete", error: { message: "capacity exhausted", codex_error_info: "usage_limit" } })
    : { type: "assistant", timestamp: new Date(time).toISOString(), isApiErrorMessage: true, error: "rate_limit",
        message: { content: [{ type: "text", text: "You've hit your session limit" }] } };
  fs.writeFileSync(transcript, [record(cut - 1000, { type: "task_started" }), nativeCut(cut)].map(row => JSON.stringify(row)).join("\n") + "\n");
  const conversationId = "conversation_fixture";
  const key = { engine, sessionId: "session-fixture" };
  const processRef = { pid: 987001, startIdentity: "fake-root", bootEpoch: "fake-boot" };
  const attempt = { n: 1, state: "running", conversationId, sessionId: key.sessionId, agentPath: transcript,
    paneId: null, launchId: "launch-fixture", startedAt: new Date(cut - 2000).toISOString(), completedAt: null,
    effectiveRole: { engine }, providerWait: { condition: { kind: "usage_limit", scope: null, resetLabel: null, label: "Usage limit" }, turnTs: cut } } as PipelineStageAttempt;
  const base = buildPipeline({ id: ref.pipelineId, task: "Fixture", project: "fixture", repoDir: "/fixture", srcPath: null, srcConversationId: null,
    now: new Date(cut - 2000).toISOString(), stages: [{ id: "builder", kind: "run", prompt: "Build", next: null,
      effectiveRole: { roleId: null, engine, model: null, effort: null, access: "read-only", promptScaffold: null } }] });
  Object.assign(attempt, { effectiveRole: base.stages[0]!.effectiveRole, flowId: null, activatedBy: null, output: null, error: null, verdict: null });
  Object.assign(attempt.providerWait!, { text: "Capacity exhausted", accountId: null, tries: 0, startedAt: base.createdAt, resumeAt: base.createdAt, resetsAt: null });
  const pipeline = { ...base, id: ref.pipelineId, state: "running", controlGeneration: ref.controlGeneration,
    srcConversationId: null, srcPath: null, cursor: { stageId: "builder", state: "running" },
    runs: [{ ...base.runs[0]!, stageId: "builder", attempts: [attempt] }] } as Pipeline;
  const pipelines = [pipeline];
  const entry = { key, artifactPath: transcript, host: null, status: "idle", claimOwner: "fixture", claimEpoch: 1,
    structuredHostOperationId: "launch-fixture",
    structuredHost: { process: processRef, writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    structuredTerminationSurvivors: [] as unknown[] };
  const conversation = { id: conversationId, engine, generations: [{ id: key.sessionId, path: transcript }] };
  const launch = { launchId: "launch-fixture", conversationId, key: { ...key }, artifactPath: transcript, transport: "structured", state: "completed" };
  const snapshot = { entries: { [`${engine}:session-fixture`]: entry }, memberships: {}, heldDeliveries: {}, receipts: { "launch-fixture": launch } };
  const claim = { executorId: "fixture-executor", process: processRef };
  const authority = { operationId: "fixture-retire", claim };
  const idle = { revision: 1, writerClaim: "fixture:1" };
  const session = { conversationId, sessionKey: key, host: "hosted", turn: "idle", activeTurnId: null,
    attentionIds: [], writerClaim: "fixture:1", revision: 1, retirementBlocked: false };
  const signals: number[] = [];
  const alive = new Set([processRef.pid, processRef.pid + 1]);
  let beforeSignal: (() => void) | undefined;
  const queue = {};
  const state = { activeQueue: queue };
  let pipelineReads = 0;
  const deps = {
    ...retirement, runtimeIdleKillMatches, sameRecordedProcessIdentity, blockingHostActivityFlags, registryRowsMatching, checkpointControlFacts,
    recordedAgentScope, recordedScopeProcess, sameAgentScope,
    stopped: false, state, queue, CONTROLLER_STOP_SOURCE: "controller-stop",
    client: { readSession: async () => session, operationStatus: async () => ({ receipt: { status: "delivering", retirementClaim: claim } }) },
    registry: { readOnlySnapshot: () => snapshot, conversation: () => conversation, hostEntry: () => entry,
      deliveryWriteOrBusy: async (_context: unknown, write: () => unknown) => write(),
      terminateInactiveStructuredHost: () => false,
      recordStructuredTerminationSurvivors: (_key: unknown, _ref: unknown, identities: unknown[]) => { entry.structuredTerminationSurvivors = identities; return true; },
      captureStructuredTerminationSurvivors: (_key: unknown, _ref: unknown, identities: unknown[]) => {
        const previous = entry.structuredTerminationSurvivors;
        entry.structuredTerminationSurvivors = identities;
        return { previous };
      },
      withdrawStructuredTerminationSurvivors: (_key: unknown, _ref: unknown, capture: { previous: unknown[] }) => {
        entry.structuredTerminationSurvivors = capture.previous;
        return true;
      },
      terminateStructuredHost: () => true },
    findPipelineRecord: () => { pipelineReads++; return pipeline; },
    conversationIdsResolvingTo: (_snapshot: unknown, id: string) => [id],
    pipelineRetirementReader: async () => {
      process.env.LLV_STATE_DIR = path.join(root, "state");
      let saved = "";
      const persist = () => {
        const serialized = JSON.stringify(pipelines);
        if (serialized !== saved) { savePipelines(pipelines); saved = serialized; }
      };
      persist();
      const reader = await pipelineRetirementReader();
      return (...args: Parameters<typeof reader>) => { persist(); return reader(...args); };
    },
    handoffQueue: () => ({ rows: () => [] }),
    sessionKeyId: () => `${engine}:session-fixture`, resolveConversationAlias: (_snapshot: unknown, id: string) => id,
    readOrchestratorSeatRetirementEvidenceOrNull: () => ({ seats: {}, pending: {}, revocations: [] }),
    canonicalOrchestratorProject: (id: string) => id,
    branchSharesRootHost: () => false, BRANCH_SHARED_HOST_ERROR: "shared host",
    structuredHostKillRefFromRegistry: () => ({ ok: true, ref: { ...processRef, conversationId, engine: key.engine, sessionId: key.sessionId } }),
    terminateStructuredHostTree: (target: Parameters<typeof terminateStructuredHostTree>[0], dependencies: Parameters<typeof terminateStructuredHostTree>[1]) =>
      terminateStructuredHostTree(target, { ...dependencies,
        processIdentity: pid => alive.has(pid) ? pid === processRef.pid ? "fake-root" : "fake-child" : null,
        bootEpoch: () => "fake-boot", pidAlive: pid => alive.has(pid),
        ppidMap: () => new Map([[processRef.pid + 1, processRef.pid]]), processGroupId: () => null,
        signal: pid => { signals.push(pid); alive.delete(pid); beforeSignal?.(); }, sleep: async () => {} }),
    refreshCurrentProjection: async () => {},
    settleKilledStructuredSpawnReceipts: async () => {},
  };
  const terminate = (recovery: typeof ref & { launchId?: string } = ref) => productionTermination(deps)(conversationId, key, idle, authority, recovery);
  const retire = () => productionTermination(deps)(conversationId, key, idle, authority);
  const append = (payload: Record<string, unknown>, time = cut + 1) => fs.appendFileSync(transcript, JSON.stringify(record(time, payload)) + "\n");
  return { pipeline, pipelines, attempt, entry, snapshot, conversation, session, signals, deps, terminate, retire, append, nativeCut, launch,
    transcript, setBeforeSignal: (callback: () => void) => { beforeSignal = callback; }, reads: () => pipelineReads };
}

test.each(["completed", "closed", "superseded"] as const)("the production idle callback releases a %s attempt without completion stamps", async outcome => {
  const f = fixture();
  if (outcome === "superseded") f.pipeline.runs[0]!.attempts.push({ ...f.attempt, n: 2, conversationId: "conversation_current",
    sessionId: "current-session", agentPath: "current-transcript" });
  else { f.pipeline.state = outcome; f.pipeline.cursor = null; }
  expect(await f.retire()).toBe(true);
  expect(f.signals).toEqual([987001, 987002]);
});

test("a superseded operational attempt retires ahead of adopted historical work", async () => {
  const f = fixture();
  const current = { ...f.attempt, n: 2, conversationId: "conversation_current", sessionId: "current-session", agentPath: "current-transcript" };
  const helper = { ...current, n: 3, historical: true, conversationId: "conversation_helper", sessionId: "helper-session", agentPath: "helper-transcript" };
  f.pipeline.runs[0]!.attempts = [f.attempt, current, helper];
  expect(await f.retire()).toBe(true);
  expect(f.signals).toEqual([987001, 987002]);
  for (const attempt of [current, helper]) expect(pipelineHostHasLiveWork([f.pipeline], attempt)).toBe(true);
});

test("the production idle callback releases a passed review before its lane completes", async () => {
  const f = fixture();
  f.attempt.state = "passed";
  f.attempt.verdict = { status: "pass", findings: [] };
  f.attempt.completedAt = new Date(cut).toISOString();
  delete f.attempt.providerWait;
  const id = "successor-review";
  const successor: Pipeline = { ...f.pipeline, id, ...pipelineIdentity(id, f.pipeline.task, f.pipeline.repoDir), state: "paused",
    runs: f.pipeline.runs.map(run => ({ ...run, attempts: [] })), srcConversationId: f.attempt.conversationId, srcPath: f.transcript };
  f.pipelines.push(successor);
  expect(f.pipelines.every(isStoredPipeline)).toBe(true);
  expect(await f.retire()).toBe(true);
  expect(f.signals).toEqual([987001, 987002]);
});

test.each([false, true])("terminal adopted work requires an idle turn at production actuation: %s", async resumed => {
  const f = fixture();
  f.pipeline.state = "completed";
  f.pipeline.cursor = null;
  f.attempt.historical = true;
  f.attempt.state = "passed";
  f.attempt.verdict = { status: "pass" };
  f.attempt.completedAt = "2026-10-13T00:00:01.000Z";
  const status = f.deps.client.operationStatus;
  f.deps.client.operationStatus = async () => {
    if (resumed) f.entry.structuredHost.activeTurnRef = "new-turn" as never;
    return status();
  };
  expect(await f.retire()).toBe(!resumed);
  expect(f.signals).toEqual(resumed ? [] : [987001, 987002]);
});

test.each(["turn", "writer", "replacement", "publication"] as const)("released attempts still refuse a changed %s after awaited admission", async change => {
  const f = fixture();
  f.pipeline.state = "completed";
  f.pipeline.cursor = null;
  const peer: Pipeline = { ...f.pipeline, id: "peer", worktreeDir: "/fixture-pipeline-peer", branch: "pipeline/fixture-peer" };
  if (change === "replacement") f.pipelines.push(peer);
  const status = f.deps.client.operationStatus;
  f.deps.client.operationStatus = async () => {
    if (change === "turn") f.entry.structuredHost.activeTurnRef = "new-turn" as never;
    if (change === "writer") f.entry.claimOwner = "replacement";
    if (change === "replacement") peer.state = "running";
    if (change === "publication") f.pipeline.publicationAdmission = { id: "publication", sha: "a".repeat(40), fence: "b".repeat(64), state: "pending" };
    return status();
  };
  expect(await f.retire()).toBe(false);
  expect(f.signals).toEqual([]);
});

test.each([true, false])("adopted historical work retains custody alongside an operational attempt: %s", async historicalTail => {
  const f = fixture();
  const other = { ...f.attempt, n: 2, historical: true, conversationId: "conversation_adopted", sessionId: "adopted-session", agentPath: "adopted-transcript" };
  f.pipeline.runs[0]!.attempts = historicalTail ? [f.attempt, other] : [{ ...other, n: 1 }, { ...f.attempt, n: 2 }];
  expect(await f.retire()).toBe(false);
  expect(pipelineHostHasLiveWork([f.pipeline], { conversationId: other.conversationId, agentPath: other.agentPath, paneId: null })).toBe(true);
  expect(f.signals).toEqual([]);
});

test.each([false, true])("a finished parent releases successor-source custody except publication: %s", async publishing => {
  const f = fixture();
  f.pipeline.state = "completed";
  f.pipeline.cursor = null;
  const successor: Pipeline = { ...f.pipeline, id: "successor", worktreeDir: "/fixture-pipeline-successor", branch: "pipeline/fixture-successor", state: "paused",
    runs: f.pipeline.runs.map(run => ({ ...run, attempts: [] })),
    srcConversationId: f.attempt.conversationId, srcPath: f.transcript };
  if (publishing) successor.publicationAdmission = { id: "publication", sha: "a".repeat(40), fence: "b".repeat(64), state: "pending" };
  f.pipelines.push(successor);
  expect(await f.retire()).toBe(!publishing);
  expect(f.signals).toEqual(publishing ? [] : [987001, 987002]);
});

test("provider recovery retires its own running cut through the production callback", async () => {
  const f = fixture();
  expect(pipelineHostHasLiveWork([f.pipeline], { conversationId: f.attempt.conversationId, agentPath: f.transcript, paneId: null, launchId: null })).toBe(true);
  expect(await f.terminate()).toBe(true);
  expect(f.signals).toEqual([987001, 987002]);
  expect(f.reads()).toBeGreaterThan(2);
});

test("provider recovery retires an unchanged parked quota retry", async () => {
  const f = fixture();
  f.pipeline.state = "needs_decision";
  f.pipeline.stateDetail = f.attempt.error = "quota park";
  f.attempt.state = "needs_decision";
  f.attempt.completedAt = new Date(cut + 1).toISOString();
  f.attempt.providerWait!.stageRetry = { controlGeneration: ref.controlGeneration, detail: "quota park" };
  expect(await f.terminate()).toBe(true);
});

test.each(["idle", "busy", "tool", "permission", "question", "newer-prompt", "changed-park", "legacy-workspace-error", "different-workspace-error"] as const)(
  "the production idle stop requires current authority for a parked provider error (%s)", async state => {
    const f = fixture();
    const condition = { kind: "other", scope: null, resetLabel: null, label: "provider error" } as const;
    const workspaceError = state === "legacy-workspace-error" || state === "different-workspace-error";
    const message = workspaceError ? "Failed to load workspace requirements: fixture rejected" : "Provider refused the turn";
    const parkedMessage = state === "different-workspace-error" ? "Different provider error" : message;
    const detail = `stage cut by provider error after 0 tries; last: ${parkedMessage}`;
    const completedAt = new Date(cut + 1).toISOString();
    f.pipeline.state = f.attempt.state = "needs_decision";
    f.pipeline.stateDetail = f.attempt.error = detail;
    f.attempt.completedAt = completedAt;
    f.attempt.providerWait!.condition = condition;
    f.attempt.providerWait!.text = parkedMessage;
    f.attempt.providerRecoveries = [{ at: completedAt, action: "park", condition, summary: detail }];
    fs.writeFileSync(f.transcript, JSON.stringify({ type: "event_msg", timestamp: new Date(cut).toISOString(),
      payload: { type: "task_complete", error: { message, codex_error_info: workspaceError ? "other" : "cyber_policy" } } }) + "\n");
    if (state === "busy") f.session.turn = "running";
    if (state === "tool") f.entry.structuredHost.activeFlags.push("executingTool" as never);
    if (state === "permission" || state === "question") f.session.attentionIds.push(state as never);
    if (state === "changed-park") f.pipeline.stateDetail = f.attempt.error = "paused by operator";
    if (state === "newer-prompt") {
      const original = f.deps.client.operationStatus;
      f.deps.client.operationStatus = async () => {
        f.append({ type: "user_message", message: "Continue this attempt" });
        return original();
      };
    }
    const shouldStop = state === "idle" || state === "legacy-workspace-error";
    expect(await f.terminate()).toBe(shouldStop);
    expect(f.signals).toEqual(shouldStop ? [987001, 987002] : []);
  },
);

test.each(["human", "human-before-new-cut", "control", "report", "verdict", "new-cut", "retry-cancelled", "other-attempt", "other-owner", "publication", "source-owner", "cursor", "session", "transcript", "writer", "seat", "delivery", "attention", "unknown", "incomplete", "reference-cut", "different-class", "prose", "pipeline-read", "claim", "generation", "rebind"] as const)("provider recovery refuses %s", async change => {
  const f = fixture();
  if (change === "human" || change === "human-before-new-cut") f.append({ type: "user_message", message: "operator followup" });
  if (change === "human-before-new-cut" || change === "new-cut") fs.appendFileSync(f.transcript, JSON.stringify(f.nativeCut(cut + 2)) + "\n");
  if (change === "control") f.pipeline.controlGeneration = "new-control";
  if (change === "report") f.attempt.report = { at: new Date(cut).toISOString() } as PipelineStageAttempt["report"];
  if (change === "verdict") f.attempt.verdict = { status: "pass" } as PipelineStageAttempt["verdict"];
  if (change === "retry-cancelled") f.attempt.providerWait!.retryCancelled = true;
  if (change === "other-attempt") f.pipeline.runs[0]!.attempts.push({ ...f.attempt, n: 2 });
  if (change === "other-owner") f.pipeline.stages.push({ ...f.pipeline.stages[0]!, id: "other" });
  if (change === "other-owner") f.pipeline.runs.push({ stageId: "other", attempts: [{ ...f.attempt, n: 1 }] } as Pipeline["runs"][number]);
  if (change === "publication") f.pipeline.publicationAdmission = { id: "publication", sha: "a".repeat(40), fence: "b".repeat(64), state: "pending" };
  if (change === "source-owner") f.pipeline.srcConversationId = f.attempt.conversationId;
  if (change === "cursor") f.pipeline.cursor!.stageId = "other";
  if (change === "session") f.attempt.sessionId = "other-session";
  if (change === "transcript") f.attempt.agentPath = path.join(path.dirname(f.transcript), "missing.jsonl");
  if (change === "writer") f.entry.claimOwner = "new-writer";
  if (change === "seat") f.deps.readOrchestratorSeatRetirementEvidenceOrNull = () => ({ seats: { fixture: { conversationId: f.attempt.conversationId, seatEpoch: 1, project: "fixture" } }, pending: {}, revocations: [] }) as never;
  if (change === "delivery") Object.assign(f.snapshot.heldDeliveries, { fixture: { conversationId: f.attempt.conversationId, state: "held" } });
  if (change === "attention") f.entry.structuredHost.pendingAttention.push("attention" as never);
  if (change === "unknown") fs.writeFileSync(f.transcript, "");
  if (change === "incomplete") fs.appendFileSync(f.transcript, '{"partial":');
  if (change === "reference-cut") f.attempt.providerWait!.turnTs += 1;
  if (change === "different-class") fs.writeFileSync(f.transcript, JSON.stringify({ type: "event_msg", timestamp: new Date(cut).toISOString(),
    payload: { type: "task_complete", error: { message: "connection failed", codex_error_info: "stream_disconnected" } } }) + "\n");
  if (change === "prose") fs.writeFileSync(f.transcript, JSON.stringify({ type: "response_item", timestamp: new Date(cut).toISOString(),
    payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "usage limit" }] } }) + "\n");
  if (change === "pipeline-read") f.deps.pipelineRetirementReader = async () => { throw new Error("ownership unknown"); };
  if (change === "claim") f.deps.client.operationStatus = async () => ({ receipt: { status: "delivering", retirementClaim: { executorId: "replacement", process: { pid: 987001, startIdentity: "fake-root", bootEpoch: "fake-boot" } } } });
  if (change === "generation") f.conversation.generations.push({ id: "new-generation", path: "successor.jsonl" });
  if (change === "rebind") f.deps.state.activeQueue = {};
  expect(await f.terminate()).toBe(false);
  expect(f.signals).toEqual([]);
});

test.each(["idle", "earlier output", "newer output", "same timestamp output", "undated output", "same timestamp output and replay",
  "undated output and replay", "changed control", "different terminal",
  "missing launch", "changed attempt launch", "changed receipt conversation", "changed receipt session", "changed receipt path",
  "queued after proof", "output after proof", "changed writer after proof", "changed launch after proof", "changed launch after first signal"] as const)(
  "a parked typed refusal requires current authority at actuation (%s)", async state => {
    const f = fixture();
    const text = "Synthetic provider refusal";
    const condition = classifyProviderCondition("codex", "cyber_policy", text);
    const detail = `stage recovery after ${condition.label} could not terminate its recorded host: deferred`;
    const at = new Date(cut + 1).toISOString();
    f.pipeline.state = f.attempt.state = "needs_decision";
    f.pipeline.stateDetail = f.attempt.error = detail;
    f.attempt.completedAt = at;
    Object.assign(f.attempt.providerWait!, { condition, text });
    f.attempt.providerRecoveries = [{ action: "park", condition, at, summary: detail }];
    const refusal = JSON.stringify({ type: "event_msg", timestamp: new Date(cut).toISOString(),
      payload: { type: "task_complete", error: { message: text, codex_error_info: state === "different terminal" ? "other" : "cyber_policy" } } }) + "\n";
    fs.writeFileSync(f.transcript, refusal);
    const output = { type: "agent_message", message: "Synthetic output" };
    if (state === "earlier output") fs.writeFileSync(f.transcript, JSON.stringify({ type: "event_msg", timestamp: new Date(cut - 1).toISOString(),
      payload: output }) + "\n" + fs.readFileSync(f.transcript, "utf8"));
    if (state === "newer output" || state.startsWith("same timestamp output")) f.append(output, state === "newer output" ? cut + 1 : cut);
    if (state.startsWith("undated output")) fs.appendFileSync(f.transcript, JSON.stringify({ type: "event_msg", payload: output }) + "\n");
    if (state.endsWith("and replay")) fs.appendFileSync(f.transcript, refusal);
    if (state === "changed control") f.pipeline.controlGeneration = "replacement-control";
    if (state === "changed attempt launch") f.attempt.launchId = "replacement-launch";
    if (state === "changed receipt conversation") f.launch.conversationId = "conversation_replacement";
    if (state === "changed receipt session") f.launch.key.sessionId = "replacement-session";
    if (state === "changed receipt path") f.launch.artifactPath = "successor.jsonl";
    const status = f.deps.client.operationStatus;
    f.deps.client.operationStatus = async () => {
      if (state === "queued after proof") Object.assign(f.snapshot.heldDeliveries, { fixture: { conversationId: f.attempt.conversationId, state: "held" } });
      if (state === "output after proof") f.append(output);
      if (state === "changed writer after proof") f.entry.claimOwner = "replacement-writer";
      if (state === "changed launch after proof") f.entry.structuredHostOperationId = "replacement-launch";
      return status();
    };
    const recovery = state === "missing launch" ? ref : { ...ref, launchId: "launch-fixture" };
    if (state === "changed launch after first signal") {
      f.setBeforeSignal(() => { f.entry.structuredHostOperationId = "replacement-launch"; });
      await expect(f.terminate(recovery)).rejects.toThrow("idle-retirement");
      expect(f.signals).toEqual([987001]);
    } else {
      const shouldStop = state === "idle" || state === "earlier output";
      expect(await f.terminate(recovery)).toBe(shouldStop);
      expect(f.signals).toEqual(shouldStop ? [987001, 987002] : []);
    }
  },
);

test.each(["idle", "missing launch", "changed attempt launch", "answered wait", "stage retry", "newer output", "different terminal",
  "other engine", "output after proof", "completed"] as const)(
  "a running typed refusal admits only its recorded launch's idle stop at actuation (%s)", async state => {
    const f = fixture();
    const text = "Synthetic provider refusal";
    const condition = classifyProviderCondition("codex", "cyber_policy", text);
    Object.assign(f.attempt.providerWait!, { condition, text });
    f.attempt.providerRecoveries = [{ action: "wait", condition, at: new Date(cut + 1).toISOString(), summary: `waiting for ${condition.label}` }];
    fs.writeFileSync(f.transcript, JSON.stringify({ type: "event_msg", timestamp: new Date(cut).toISOString(),
      payload: { type: "task_complete", error: { message: text, codex_error_info: state === "different terminal" ? "other" : "cyber_policy" } } }) + "\n");
    const output = { type: "agent_message", message: "Synthetic output" };
    if (state === "newer output") f.append(output);
    if (state === "changed attempt launch") f.attempt.launchId = "replacement-launch";
    if (state === "answered wait") f.attempt.providerWait!.actionAt = new Date(cut + 1).toISOString();
    if (state === "stage retry") f.attempt.providerWait!.stageRetry = { controlGeneration: ref.controlGeneration, detail: "retry" } as never;
    if (state === "other engine") f.attempt.effectiveRole = { ...f.attempt.effectiveRole, engine: "claude" };
    if (state === "completed") f.attempt.completedAt = new Date(cut + 1).toISOString();
    const status = f.deps.client.operationStatus;
    f.deps.client.operationStatus = async () => {
      if (state === "output after proof") f.append(output);
      return status();
    };
    const recovery = state === "missing launch" ? ref : { ...ref, launchId: "launch-fixture" };
    const shouldStop = state === "idle";
    expect(await f.terminate(recovery)).toBe(shouldStop);
    expect(f.signals).toEqual(shouldStop ? [987001, 987002] : []);
  },
);

test.each(["control", "report", "human", "new-cut", "other-owner", "publication", "writer"] as const)("provider recovery revalidates before the next signal: %s", async change => {
  const f = fixture();
  f.setBeforeSignal(() => {
    if (change === "control") f.pipeline.controlGeneration = "new-control";
    if (change === "report") f.attempt.report = { at: new Date(cut).toISOString() } as PipelineStageAttempt["report"];
    if (change === "human") f.append({ type: "user_message", message: "operator followup" });
    if (change === "new-cut") fs.appendFileSync(f.transcript, JSON.stringify(f.nativeCut(cut + 1)) + "\n");
    if (change === "other-owner") f.pipeline.stages.push({ ...f.pipeline.stages[0]!, id: "other" });
    if (change === "other-owner") f.pipeline.runs.push({ stageId: "other", attempts: [{ ...f.attempt, n: 1 }] } as Pipeline["runs"][number]);
    if (change === "publication") f.pipeline.publicationAdmission = { id: "publication", sha: "a".repeat(40), fence: "b".repeat(64), state: "pending" };
    if (change === "writer") f.entry.claimOwner = "new-writer";
  });
  await expect(f.terminate()).rejects.toThrow("idle-retirement");
  expect(f.signals).toEqual([987001]);
});

test("unrelated idle retirement keeps the running pipeline protection", async () => {
  const f = fixture();
  expect(await productionTermination(f.deps)(f.attempt.conversationId!, { engine: "codex", sessionId: f.attempt.sessionId! },
    { revision: 1, writerClaim: "fixture:1" }, { operationId: "fixture-retire", claim: { executorId: "fixture-executor", process: { pid: 987001, startIdentity: "fake-root", bootEpoch: "fake-boot" } } })).toBe(false);
  expect(f.signals).toEqual([]);
});


test("provider recovery accepts a native Claude cut and refuses a later SDK prompt", async () => {
  const f = fixture("claude");
  expect(await f.terminate()).toBe(true);
  const changed = fixture("claude");
  fs.appendFileSync(changed.transcript, JSON.stringify({ type: "user", timestamp: new Date(cut + 1).toISOString(),
    promptSource: "sdk", isMeta: true, message: { content: "operator followup" } }) + "\n");
  fs.appendFileSync(changed.transcript, JSON.stringify({ type: "assistant", timestamp: new Date(cut + 2).toISOString(),
    message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } }) + "\n");
  expect(await changed.terminate()).toBe(false);
  expect(changed.signals).toEqual([]);
});

test("provider recovery refuses prompt history beyond its verified read bound", async () => {
  const f = fixture();
  const padding = "x".repeat(64 * 1024);
  const row = JSON.stringify({ type: "event_msg", timestamp: new Date(cut + 1).toISOString(), payload: { type: "metadata", padding } }) + "\n";
  fs.appendFileSync(f.transcript, row.repeat(140));
  // The cut and any following prompt are outside even the 8 MiB verified window.
  expect(await f.terminate()).toBe(false);
  expect(f.signals).toEqual([]);
});


test.each([true, false])("provider recovery preserves live background work and permits harness expiry: %s", async persistent => {
  const f = fixture("claude");
  const task = { type: "user", timestamp: new Date(cut - 1000).toISOString(),
    message: { content: [{ tool_use_id: "fixture-monitor", type: "tool_result", content: "Monitor started (task fixture-monitor)." }] },
    toolUseResult: { taskId: "fixture-monitor", timeoutMs: 1, persistent } };
  fs.writeFileSync(f.transcript, JSON.stringify(task) + "\n" + fs.readFileSync(f.transcript, "utf8"));
  expect(await f.terminate()).toBe(!persistent);
  expect(f.signals).toEqual(persistent ? [] : [987001, 987002]);
});


test("an executor replacement during asynchronous ownership preparation cannot admit a signal", async () => {
  const f = fixture();
  const prepare = f.deps.pipelineRetirementReader;
  f.deps.pipelineRetirementReader = async () => {
    await Promise.resolve();
    f.deps.client.operationStatus = async () => ({ receipt: { status: "delivering", retirementClaim: { executorId: "replaced", process: { pid: 987001, startIdentity: "fake-root", bootEpoch: "fake-boot" } } } });
    return prepare();
  };
  expect(await f.terminate()).toBe(false);
  expect(f.signals).toEqual([]);
});
