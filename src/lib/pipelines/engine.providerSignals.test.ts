import {
  expect, spyOn, test, tickPipelines, loadPipelines, savePipelines, LIMITED_ACCOUNT, SPARE_ACCOUNT, stageTranscript, readFixtures,
  stampPipelinePrompt, providerRecoveryHarness, cutChainKit, CHAIN_RESET, otherKindCut, largeToolResult, engineModule,
  patchPipeline, ProjectAccountRefusedError, AgentRegistry, setAgentRegistryForTests, fs, path, realExec,
} from "./engine.fixture";
import { pipelineStageRead } from "@/lib/mcp/compactAnswers";
import { beginLegacySpawnFixture, structuredHostFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity } from "@/lib/processIdentity";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { classifyProviderCondition } from "./providerConditions";
import { providerRecoveryAttempt } from "./hostRetirement";
import { parseRuntimeProviderRecoveryRef } from "@/lib/runtime/commands";
import { claimIdleStop, readIdleStop, terminalIdleStopKey } from "./stageControlCustody";

type RefusalHarness = Awaited<ReturnType<typeof providerRecoveryHarness>>;
type StageAttempt = ReturnType<typeof loadPipelines>[number]["runs"][number]["attempts"][number];
const REFUSAL_NOTICE = "This content was flagged for possible cybersecurity risk.";

/** Hosts the refused attempts keep until the controller stops them idle-only. */
function refusalHosts(f: RefusalHarness) {
  const fixtures: Record<string, string> = {};
  const transcripts = new Map<string, Record<string, unknown>[]>();
  const resident = new Set<string>();
  const stops: number[] = [];
  let busy = false;
  f.h.ports.resolveProjectSpawn = engine => ({ kind: "available", account: {
    engine, accountId: LIMITED_ACCOUNT, kind: "managed", home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" },
  } });
  f.h.ports.stageHostResident = async target => resident.has(target.conversationId ?? "");
  f.h.ports.conversationHostProcess = async id => resident.has(id) ? { state: "alive", pid: 1234 } : { state: "gone", pid: null };
  f.h.ports.stopStageAgent = async (target, options) => {
    // Recovery may stop the refused host only while it is idle.
    expect(options?.onlyIfIdle).toBe(true);
    if (busy) return { outcome: "deferred" };
    stops.push(target.attempt);
    resident.delete(target.conversationId ?? "");
    return { outcome: "stopped" };
  };
  /** The attempt's open turn ends on a terminal Codex refusal: its first
      turn, or the turn the agent continued in after an earlier refusal. */
  const refuse = (attempt: StageAttempt, errorClass: string, message: string, later: (at: () => string) => Record<string, unknown>[] = () => []) => {
    resident.add(attempt.conversationId!);
    f.advance(1_000);
    const rows = transcripts.get(attempt.agentPath!) ?? [{ type: "event_msg", timestamp: f.h.ports.now(), payload: { type: "task_started" } }];
    f.advance(1_000);
    const refusal = { type: "event_msg", timestamp: f.h.ports.now(), payload: { type: "task_complete", error: {
      ...(message ? { message } : {}), codex_error_info: errorClass,
    } } };
    const at = () => { f.advance(1_000); return f.h.ports.now(); };
    rows.push(refusal, ...later(at));
    write(attempt, rows);
  };
  const write = (attempt: StageAttempt, rows: Record<string, unknown>[]) => {
    transcripts.set(attempt.agentPath!, rows);
    fixtures[attempt.agentPath!] = stageTranscript(`codex-refusal-${attempt.n}`, rows);
    readFixtures(f.h, fixtures);
  };
  /** The attempt's agent keeps writing after its last refusal. */
  const work = (attempt: StageAttempt, later: (at: () => string) => Record<string, unknown>[]) => {
    const at = () => { f.advance(1_000); return f.h.ports.now(); };
    write(attempt, [...transcripts.get(attempt.agentPath!)!, ...later(at)]);
  };
  /** While the refused host is still busy nothing is stopped or relaunched. */
  const busyPass = async (id: string) => {
    const before = { spawns: f.h.spawnInputs.length, stops: stops.length };
    busy = true;
    f.h.setConversationActive(true);
    await engineModule.recoverPipelineProviderTurn(id, f.h.ports);
    await tickPipelines([], f.h.ports);
    expect({ spawns: f.h.spawnInputs.length, stops: stops.length }).toEqual(before);
  };
  const settle = async (id: string) => {
    await busyPass(id);
    busy = false;
    f.h.setConversationActive(false);
    f.advance(30_000);
    await engineModule.recoverPipelineProviderTurn(id, f.h.ports);
    for (let tick = 0; tick < 4; tick++) await tickPipelines([], f.h.ports);
  };
  return { refuse, work, busyPass, settle, stops, resident };
}

const latest = () => loadPipelines()[0]!.runs[0]!.attempts.at(-1)!;

async function parkedRefusalFixture(legacyUnconfirmed = false) {
  const message = "Synthetic provider refusal";
  const f = await providerRecoveryHarness("codex", "cyber_policy", message);
  const lane = loadPipelines()[0]!;
  const stageId = lane.cursor!.stageId;
  const attempt = lane.runs[0]!.attempts[0]!;
  f.advance(1_000);
  const turnTs = f.now();
  const condition = classifyProviderCondition("codex", "cyber_policy", message);
  const detail = `stage recovery after ${condition.label} could not terminate its recorded host: ${legacyUnconfirmed ? "unconfirmed" : "deferred"}`;
  f.advance(1_000);
  const at = f.h.ports.now();
  const refusal = { type: "event_msg", timestamp: new Date(turnTs).toISOString(),
    payload: { type: "task_complete", error: { codex_error_info: "cyber_policy", message } } };
  lane.state = "needs_decision";
  lane.stateDetail = detail;
  Object.assign(attempt, {
    state: "needs_decision", error: detail, completedAt: at,
    providerWait: { condition, text: message, accountId: attempt.accountId, turnTs, tries: 0, startedAt: at, resumeAt: at, resetsAt: null },
    providerRecoveries: [{ action: "wait", condition, summary: `waiting for ${condition.label}`, at }, { action: "park", condition, summary: detail, at }],
  });
  return { f, lane, stageId, attempt, turnTs, condition, detail, at, refusal, message };
}

test.each(["idle", "active", "changed owner", "changed launch", "queued", "delivery during admission", "unverified", "newer output", "undated output and replay",
  "same timestamp output and replay", "ambiguous refusal", "unconfirmed stop", "legacy unconfirmed stop", "proven no effect"] as const)(
  "a retained terminal provider refusal retires only its verified idle host (%s)", async state => {
    const { f, lane, stageId, attempt, turnTs, condition, detail, at, refusal, message } = await parkedRefusalFixture(state === "legacy unconfirmed stop");
    const replay = state === "undated output and replay" || state === "same timestamp output and replay";
    const outputAt = state === "newer output" ? turnTs + 1 : turnTs;
    const outputTs = state === "undated output and replay" ? undefined : new Date(outputAt).toISOString();
    const transcript = stageTranscript("terminal-stage-refusal", state === "unverified" ? [] : [refusal,
      ...(state === "newer output" || replay ? [{ type: "event_msg", timestamp: outputTs,
        payload: { type: "agent_message", message: "Synthetic output" } }] : []),
      ...(replay || state === "ambiguous refusal" ? [refusal] : []),
    ]);
    readFixtures(f.h, { [attempt.agentPath!]: transcript });
    if (state === "proven no effect") attempt.launchId = "fixture-no-effect-launch";
    savePipelines([lane]);

    let resident = true;
    let stops = 0;
    f.h.setConversationActive(state === "active" || state === "proven no effect");
    if (state === "proven no effect") {
      const ownerKey = terminalIdleStopKey({ stageId, attempt: attempt.n, launchId: attempt.launchId,
        conversationId: attempt.conversationId, agentPath: attempt.agentPath, paneId: null });
      const { binding } = await claimIdleStop(ownerKey, { conversationId: attempt.conversationId!, transcriptPath: attempt.agentPath!,
        sessionKey: { engine: "codex", sessionId: attempt.sessionId! }, revision: 7, writerClaim: "fixture-writer" });
      f.h.ports.stageStopReceipt = async operationId => {
        expect(operationId).toBe(binding.operationId);
        return { operationId, replayed: true, receipt: { operationId, idempotencyKey: operationId,
          conversationId: binding.conversationId, kind: "kill", origin: "system", originAuthenticated: true,
          status: "failed", reason: "idle-retirement-deferred", revision: 7, at } };
      };
    }
    f.h.ports.stageHostResident = async () => resident;
    let queued = false;
    const readTurn = f.h.ports.durableTurnEvidence;
    f.h.ports.durableTurnEvidence = async (...args) => {
      const evidence = await readTurn(...args);
      queued ||= state === "queued";
      return evidence;
    };
    f.h.ports.conversationDeliveryOutstanding = () => queued;
    let admissionActivityReads: number | null = null;
    if (state === "delivery during admission") {
      const readActivity = f.h.ports.conversationAgentActive;
      f.h.ports.conversationAgentActive = async conversationId => {
        if (admissionActivityReads === null) return readActivity(conversationId);
        const read = ++admissionActivityReads;
        await Promise.resolve();
        if (read === 2) queued = true;
        return false;
      };
    }
    f.h.ports.stopStageAgent = async (target, options) => {
      const saved = loadPipelines()[0]!;
      expect(target).toMatchObject({ stageId, attempt: attempt.n, launchId: attempt.launchId,
        conversationId: attempt.conversationId, agentPath: attempt.agentPath });
      expect(options).toMatchObject({ onlyIfIdle: true, requireIdleEvidence: true,
        expectedSessionId: attempt.sessionId, operationId: expect.stringMatching(/^pipeline-idle-stop-/),
        providerRecovery: { pipelineId: lane.id, stageId, attempt: attempt.n, turnTs, launchId: attempt.launchId } });
      if (state === "delivery during admission") {
        admissionActivityReads = 0;
        try {
          const admitted = await options!.admissionGuard!();
          expect(admissionActivityReads).toBe(2);
          expect(admitted).toBe(false);
          return { outcome: "deferred", detail: "provider recovery turn or delivery proof changed before command dispatch" };
        } finally {
          admissionActivityReads = null;
          queued = false;
        }
      }
      const owner = providerRecoveryAttempt([saved], options!.providerRecovery!, { engine: "codex",
        launchId: state === "changed launch" ? "replacement-launch" : attempt.launchId!,
        conversationId: attempt.conversationId!, agentPath: attempt.agentPath, sessionId: state === "changed owner" ? "replacement" : attempt.sessionId! });
      if (!owner) return { outcome: "deferred", detail: "recorded host ownership changed" };
      stops++;
      if (state === "unconfirmed stop") return { outcome: "unconfirmed", operationId: "fixture-stop", detail: "kill accepted as queued but termination was not confirmed" };
      resident = false;
      return { outcome: "stopped" };
    };
    for (let tick = 0; tick < 3; tick++) await tickPipelines([], f.h.ports);
    const saved = loadPipelines()[0]!;
    expect(saved).toMatchObject({ state: "needs_decision", stateDetail: detail });
    expect(latest()).toMatchObject({ state: "needs_decision", error: detail, completedAt: at,
      providerWait: { condition, text: message, turnTs }, providerRecoveries: [{ action: "wait" }, { action: "park", summary: detail }] });
    expect(saved.runs[0]!.attempts).toHaveLength(1);
    expect(f.sends).toEqual([]);
    expect(f.h.spawnInputs).toHaveLength(1);
    expect(saved.graphEdits ?? []).toEqual([]);
    expect(stops).toBe(state === "idle" || state === "unconfirmed stop" ? 1 : 0);
    expect(resident).toBe(state !== "idle");
    if (state === "idle") {
      expect(saved.terminalReap?.settledAttempts).toContain(`${stageId}:${attempt.n}`);
      expect(saved.unconfirmedHosts).toBeUndefined();
    } else if (state === "unconfirmed stop" || state === "legacy unconfirmed stop") {
      expect(saved.unconfirmedHosts).toEqual([expect.objectContaining({ stageId, attempt: attempt.n,
        conversationId: attempt.conversationId, agentPath: attempt.agentPath, launchId: attempt.launchId, parkedRefusal: true,
        detail: state === "unconfirmed stop" ? "kill accepted as queued but termination was not confirmed"
          : "the earlier stage stop has no verified receipt or exit evidence",
        operationId: state === "unconfirmed stop" ? "fixture-stop" : null })]);
      expect(saved.terminalReap?.settledAttempts ?? []).not.toContain(`${stageId}:${attempt.n}`);
      resident = false;
      await tickPipelines([], f.h.ports);
      const settled = loadPipelines()[0]!;
      expect(settled.unconfirmedHosts).toBeUndefined();
      expect(settled.terminalReap?.settledAttempts).toContain(`${stageId}:${attempt.n}`);
      expect(stops).toBe(state === "unconfirmed stop" ? 1 : 0);
    } else {
      const reason = { active: "recorded host has an active turn", "proven no effect": "recorded host has an active turn",
        "changed owner": "recorded host ownership changed",
        "changed launch": "recorded host ownership changed", "newer output": "native agent output followed the recorded provider refusal",
        "undated output and replay": "native agent output followed the recorded provider refusal",
        "same timestamp output and replay": "native agent output followed the recorded provider refusal",
        "ambiguous refusal": "terminal provider refusal could not be verified",
        queued: "recorded host has queued delivery or recorded work", unverified: "terminal provider refusal could not be verified",
        "delivery during admission": "provider recovery turn or delivery proof changed before command dispatch" }[state];
      expect(pipelineStageRead(saved, stageId, attempt.n).attempt?.providerWait?.hostRetirementBlockedBy).toBe(reason);
    }
    if (state === "active" || state === "proven no effect") {
      f.h.setConversationActive(false);
      for (let tick = 0; tick < 2; tick++) await tickPipelines([], f.h.ports);
      expect(stops).toBe(1);
      expect(resident).toBe(false);
      expect(latest().providerWait?.hostRetirementBlockedBy).toBeUndefined();
      expect(latest().error).toBe(detail);
    }
  },
);

test.each(["original", "replacement generation", "foreign waiter", "changed launch", "missing entry", "late no-effect receipt", "late native output"] as const)(
  "a restarted controller observes the admitted refusal stop before consulting the %s row", async changed => {
    const { lane, stageId, attempt, turnTs, detail, at, refusal } = await parkedRefusalFixture();
    lane.publication = "internal";
    const fixtureDir = `refusal-restart-${changed.replaceAll(" ", "-")}`;
    const directory = path.join(process.env.LLV_STATE_DIR!, fixtureDir);
    fs.mkdirSync(directory);
    const registryFile = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
    const launch = beginLegacySpawnFixture(registry, { engine: "codex", cwd: process.env.LLV_STATE_DIR!, transport: "structured" });
    if (launch.kind !== "created") throw new Error("fixture launch was unavailable");
    const { launchId, conversationId } = launch.receipt;
    const key = { engine: "codex" as const, sessionId: "00000000-0000-0000-0000-000000009001" };
    const agentPath = stageTranscript(`${fixtureDir}/${key.sessionId}`, [refusal]);
    const processIdentity = captureProcessIdentity(process.pid);
    expect(registry.settleSpawn(launchId, {
      key, artifactPath: agentPath, structuredHostOperationId: launchId, cwd: process.env.LLV_STATE_DIR!, accountId: null,
      status: "idle", host: null, structuredHost: structuredHostFixture(processIdentity, "codex-app-server"),
      claimEpoch: 1, claimOwner: "fixture-writer", pendingAction: null,
    }).kind).toBe("settled");
    Object.assign(attempt, { launchId, conversationId, sessionId: key.sessionId, agentPath });
    savePipelines([lane]);
    const target = { stageId, attempt: attempt.n, launchId, conversationId, agentPath, paneId: null };
    const ownerKey = terminalIdleStopKey(target);
    const idle = { conversationId, sessionKey: key, artifactPath: agentPath, host: "hosted", turn: "idle",
      attentionIds: [], activeTurnId: null, retirementBlocked: false, writerClaim: "fixture-writer", revision: 7 };
    let dispatched: string | undefined;
    setAgentRegistryForTests(registry);
    try {
      const stop = await engineModule.retirePipelineStageAgent(target, {
        operationId: ownerKey, expectedSessionId: key.sessionId, requireIdleEvidence: true, budgetMs: 0,
        providerRecovery: { pipelineId: lane.id, stageId, attempt: attempt.n, launchId, turnTs, controlGeneration: null },
        client: { readSession: async () => idle } as unknown as RuntimeHostClient,
        action: async request => {
          expect(dispatched).toBeUndefined();
          dispatched = request.operationId;
          return { status: 202, body: { ok: true, operationId: dispatched, receipt: { status: "queued" } } };
        },
      });
      expect(stop.outcome, JSON.stringify(stop)).toBe("unconfirmed");
      expect(dispatched).toMatch(/^pipeline-stop-/);
      expect(stop).toHaveProperty("operationId", dispatched);
      const binding = await readIdleStop(ownerKey);
      expect(binding?.operationId).toBe(dispatched);
      expect(binding?.stopIdentities).toContainEqual(processIdentity);
      expect(loadPipelines()[0]!.unconfirmedHosts).toBeUndefined();
    } finally { setAgentRegistryForTests(null); }

    const original = registry.snapshot();
    const modified = structuredClone(original);
    const entryKey = `codex:${key.sessionId}`;
    if (changed === "changed launch") modified.entries[entryKey]!.structuredHostOperationId = "replacement-launch";
    if (changed === "missing entry") delete modified.entries[entryKey];
    if (changed === "replacement generation" || changed === "foreign waiter") {
      const generations = modified.conversations[conversationId]!.generations;
      const id = "00000000-0000-0000-0000-000000009002";
      const replacement = { ...generations.at(-1)!, id, path: path.join(directory, `${id}.jsonl`) };
      generations.push(replacement);
      modified.entries[`codex:${replacement.id}`] = { ...modified.entries[entryKey]!,
        key: { engine: "codex", sessionId: replacement.id }, artifactPath: replacement.path, structuredHostOperationId: "replacement-launch" };
    }
    fs.writeFileSync(registryFile, JSON.stringify(modified));

    // The sender saved the binding and dispatched. The lane's outcome is still
    // missing when a fresh process loads the registry and ticks the controller.
    const restarted = await realExec(process.execPath, ["-e", `
      import fs from "node:fs";
      import assert from "node:assert/strict";
      import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
      import { procBackend } from "@/lib/proc";
      import { captureProcessIdentity } from "@/lib/processIdentity";
      import { defaultPipelinePorts, retirePipelineStageAgent } from "@/lib/pipelines/engine";
      import { readIdleStop, terminalIdleStopKey } from "@/lib/pipelines/stageControlCustody";
      import { tickPipelinesController } from "@/lib/pipelines/controllerPass";
      import { settlePipelineStopReadLanes } from "@/lib/pipelines/controllerStopRead";
      import { registerPipelineTick } from "@/lib/pipelines/controllerSignal";
      import { loadPipelines } from "@/lib/pipelines/store";
      const { registryFile, entryKey, target, idle, dispatched, processIdentity, detail, at, changed } = JSON.parse(process.env.LLV_PARKED_REFUSAL_RESTART_FIXTURE);
      registerPipelineTick(async () => {});
      const snapshot = JSON.parse(fs.readFileSync(registryFile, "utf8"));
      const replacementProcess = captureProcessIdentity(process.pid);
      for (const entry of Object.values(snapshot.entries)) {
        if (entry.structuredHostOperationId === "replacement-launch") entry.structuredHost.process = replacementProcess;
      }
      if (changed === "foreign waiter") snapshot.entries[entryKey].pendingHostExits = [{ process: replacementProcess, launchId: "replacement-launch" }];
      fs.writeFileSync(registryFile, JSON.stringify(snapshot));
      setAgentRegistryForTests(new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" }));
      const before = fs.readFileSync(registryFile, "utf8");
      let receiptReads = 0, controlCalls = 0, effects = 0;
      let receipt = changed === "changed launch"
        ? { status: "failed", reason: "idle-retirement-deferred", originAuthenticated: false }
        : { status: "queued", originAuthenticated: true };
      let freshOperation, ownerChanged = false, active = false, delivery = false, injectedOutput = false;
      let now = Date.parse("2030-01-02T00:00:00Z");
      let schedulerReturned;
      const tickController = async () => {
        now += 31_000;
        schedulerReturned = Promise.withResolvers();
        try { await tickPipelinesController([], ports); }
        finally {
          // A slow stop continues after the scheduler returns. Finish that
          // lane before reading its receipt or changing the next observation.
          schedulerReturned.resolve();
          await settlePipelineStopReadLanes();
        }
      };
      const readReceipt = operationId => {
        receiptReads++;
        assert.ok(operationId === dispatched || operationId === freshOperation);
        const status = operationId === dispatched ? receipt : { status: "delivered", originAuthenticated: true };
        return { operationId, receipt: { operationId, idempotencyKey: operationId, conversationId: target.conversationId,
          kind: "kill", origin: "system", ...status, at } };
      };
      const ports = { ...defaultPipelinePorts(), now: () => new Date(now).toISOString(), monotonicNow: () => 0,
        worktreePresent: () => true, sourcePathAllowed: () => true,
        conversationAgentActive: async () => active, conversationOperatorStopped: async () => false,
        conversationDeliveryOutstanding: () => delivery,
        stageStopReceipt: async id => readReceipt(id),
        stopStageAgent: (target, { onlyIfIdle, ...options }) => {
          controlCalls++;
          assert.equal(onlyIfIdle, true);
          let stopNow = 0;
          return retirePipelineStageAgent(target, { ...options, budgetMs: 10, now: () => stopNow,
            client: { readSession: async () => {
              // The replacement session must fail ownership first. Inject
              // new output only while admitting the original writer.
              if (changed === "late native output" && !ownerChanged && !injectedOutput) {
                injectedOutput = true;
                fs.appendFileSync(target.agentPath, JSON.stringify({ type: "event_msg",
                  timestamp: new Date(Date.parse(at) + 10_000).toISOString(),
                  payload: { type: "agent_message", message: "Synthetic output after refusal" } }) + "\\n");
              }
              return ownerChanged ? { ...idle, sessionKey: { ...idle.sessionKey, sessionId: "replacement" } } : idle;
            },
              operationStatus: async id => readReceipt(id) },
            action: async request => {
              if (request.admissionGuard && !(await request.admissionGuard())) return { status: 409, body: { ok: false,
                code: "provider_recovery_admission_refused", error: "admission proof changed" } };
              effects++;
              assert.ok(changed === "late no-effect receipt" || changed === "late native output");
              assert.equal(freshOperation, undefined);
              assert.notEqual(request.operationId, dispatched);
              assert.equal(request.conversationId, target.conversationId);
              assert.equal(request.transcriptPath, target.agentPath);
              assert.equal(request.providerRecovery.launchId, target.launchId);
              assert.deepEqual(request.onlyIfIdle, { revision: idle.revision, writerClaim: idle.writerClaim });
              freshOperation = request.operationId;
              // Exercise the detached path even on an unloaded runner.
              if (changed === "late no-effect receipt") await schedulerReturned.promise;
              stopNow = 10;
              return { status: 202, body: { ok: true, operationId: freshOperation, receipt: { status: "queued" } } };
            } });
        },
        spawnAgent: async () => { effects++; throw new Error("unexpected spawn"); } };
      const lane = () => loadPipelines()[0];
      for (let tick = 0; tick < 3; tick++) {
        await tickController();
        assert.equal(lane().state, "needs_decision");
        assert.equal(lane().stateDetail, detail);
        assert.equal(lane().unconfirmedHosts?.length, 1);
        const { at, detail: custodyDetail, ...record } = lane().unconfirmedHosts[0];
        assert.ok(custodyDetail);
        assert.deepEqual(record, { ...target, parkedRefusal: true, operationId: dispatched });
      }
      assert.equal(fs.readFileSync(registryFile, "utf8"), before);
      assert.equal(controlCalls, 0);
      assert.equal(effects, 0);
      const tickThree = async () => { for (let tick = 0; tick < 3; tick++) await tickController(); };
      if (changed === "late no-effect receipt" || changed === "late native output") {
        receipt = { status: "failed", reason: "idle-retirement-deferred", originAuthenticated: false };
        await tickThree();
        assert.equal(lane().unconfirmedHosts?.[0]?.operationId, dispatched);
        assert.equal(effects, 0);
        receipt.originAuthenticated = true;
        ownerChanged = true;
        await tickThree();
        assert.equal(effects, 0);
        active = true;
        ownerChanged = false;
        await tickThree();
        assert.equal(effects, 0);
        delivery = true;
        active = false;
        await tickThree();
        assert.equal(effects, 0);
        delivery = false;
        assert.equal(injectedOutput, false);
        await tickThree();
        if (changed === "late native output") {
          assert.equal(injectedOutput, true);
          assert.equal(effects, 0);
          assert.equal(freshOperation, undefined);
          const retryable = await readIdleStop(terminalIdleStopKey(target));
          assert.equal(retryable?.dispatchSkipped, true);
          assert.ok(retryable?.operationId);
          assert.notEqual(retryable?.operationId, dispatched);
        } else {
          assert.equal(effects, 1);
          assert.equal(lane().unconfirmedHosts?.[0]?.operationId, freshOperation);
        }
      } else {
        receipt = { status: "delivered", originAuthenticated: true };
      }
      if (changed === "late native output") {
        const parked = lane();
        assert.equal(parked.state, "needs_decision");
        assert.equal(parked.stateDetail, detail);
        assert.equal(parked.runs[0].attempts[0].error, detail);
        assert.equal(parked.unconfirmedHosts, undefined);
        assert.equal(effects, 0);
        assert.equal(freshOperation, undefined);
        const retryable = await readIdleStop(terminalIdleStopKey(target));
        assert.equal(retryable?.dispatchSkipped, true);
        assert.ok(retryable?.operationId);
        assert.notEqual(retryable?.operationId, dispatched);
        assert.ok(receiptReads >= 1);
      } else {
      // Keep the replacement and the absent original row in place through
      // the last observation. Only the original generation can gain exit evidence.
      const original = snapshot.entries[entryKey];
      if (original?.structuredHostOperationId === target.launchId) {
        Object.assign(original, { status: "dead", structuredHost: null });
        delete original.hostExitProcess;
        if (changed === "original") original.structuredTerminationSurvivors = [replacementProcess];
        fs.writeFileSync(registryFile, JSON.stringify(snapshot));
      }
      const exitSnapshot = fs.readFileSync(registryFile, "utf8");
      const readIdentity = procBackend.processIdentity.bind(procBackend);
      let observedIdentity = null, survivorIdentity = replacementProcess.startIdentity;
      procBackend.processIdentity = pid => pid === processIdentity.pid ? observedIdentity
        : changed === "original" && pid === replacementProcess.pid ? survivorIdentity : readIdentity(pid);
      const pendingOperation = freshOperation ?? dispatched;
      await tickController();
      assert.equal(lane().unconfirmedHosts[0].operationId, pendingOperation);
      observedIdentity = "fixture-reused-pid";
      if (changed === "original") {
        await tickController();
        assert.equal(lane().unconfirmedHosts[0].operationId, pendingOperation);
        survivorIdentity = "fixture-reused-survivor-pid";
      }
      await tickThree();
      assert.equal(lane().unconfirmedHosts, undefined);
      assert.ok(lane().terminalReap.settledAttempts.includes(target.stageId + ":" + target.attempt));
      assert.equal(lane().state, "needs_decision");
      assert.equal(lane().stateDetail, detail);
      assert.equal(lane().runs[0].attempts[0].error, detail);
      assert.ok(receiptReads >= 1);
      assert.equal(fs.readFileSync(registryFile, "utf8"), exitSnapshot);
      }
      if (changed !== "late no-effect receipt" && changed !== "late native output") assert.equal(controlCalls, 0);
      assert.equal(effects, changed === "late no-effect receipt" ? 1 : 0);
    `], process.cwd(), { LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_STRUCTURED_HOSTS: "0",
      LLV_PARKED_REFUSAL_RESTART_FIXTURE: JSON.stringify({ registryFile, entryKey, target, idle, dispatched, processIdentity, detail, at, changed }) },
    { timeoutMs: 20_000 });
    expect(restarted.code, restarted.stderr).toBe(0);
  }, 30_000,
);

test.each([
  ["a fresh first attempt", "other", REFUSAL_NOTICE, false],
  ["an attempt launched after resume", "cyber_policy", "", true],
] as const)("a Codex cybersecurity refusal on %s retries on Codex once, then moves the stage to Claude Opus", async (_source, errorClass, message, resumed) => {
  const f = await providerRecoveryHarness("codex", errorClass, message);
  const initial = loadPipelines()[0]!;
  if (resumed) {
    f.h.ports.resolveProjectSpawn = engine => ({ kind: "available", account: {
      engine, accountId: LIMITED_ACCOUNT, kind: "managed", home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" },
    } });
    f.h.durableTurns.clear();
    f.h.setConversationActive(true);
    f.advance(1_000);
    const paused = (await patchPipeline(initial.id, { action: "pause", reason: "Maintenance" }, f.h.ports)).pipeline!;
    expect(paused).toMatchObject({ state: "paused", stateDetail: "paused by operator; host stopped" });
    expect(latest().suspension).toMatchObject({ reason: "pause", detail: "pipeline paused", stoppedAt: f.h.ports.now() });
    f.h.setConversationActive(false);
    f.advance(1_000);
    expect((await patchPipeline(initial.id, { action: "resume" }, f.h.ports)).pipeline?.state).toBe("running");
    await tickPipelines([], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({ state: "failed", error: "pipeline paused" });
  }
  const hosts = refusalHosts(f);
  const stageId = initial.cursor!.stageId;
  const first = latest();
  const launches = resumed ? 2 : 1;
  expect(first).toMatchObject({ n: launches, state: "running", effectiveRole: { engine: "codex" } });

  // 1-2: the first refusal stops the idle host and starts a fresh Codex attempt.
  hosts.refuse(first, errorClass, message);
  await hosts.settle(initial.id);
  const firstRead = pipelineStageRead(loadPipelines()[0]!, stageId, first.n).attempt!;
  expect(firstRead).toMatchObject({ state: "failed", error: "stage cut by Codex cybersecurity refusal" });
  expect(firstRead.providerRecoveries!.map(item => [item.action, item.condition])).toEqual([
    ["wait", "Codex cybersecurity refusal"], ["relaunch", "Codex cybersecurity refusal"],
  ]);
  expect(hosts.stops).toEqual([first.n]);
  const second = latest();
  expect(second).toMatchObject({ n: first.n + 1, state: "running", effectiveRole: { engine: "codex", model: "gpt-5.6-sol" } });
  expect(second.providerWait).toBeUndefined();
  expect(second.providerRecoveryBudget).toBeUndefined();
  expect(f.h.spawnInputs).toHaveLength(launches + 1);
  expect(loadPipelines()[0]!.stages[0]!.effectiveRole.engine).toBe("codex");

  // 3: the second refusal moves the stage to Claude Opus and relaunches there.
  hosts.refuse(second, errorClass, message);
  await hosts.settle(initial.id);
  expect(hosts.stops).toEqual([first.n, second.n]);
  const moved = loadPipelines()[0]!;
  const secondRead = pipelineStageRead(moved, stageId, second.n);
  expect(secondRead.attempt!.providerRecoveries!.map(item => [item.action, item.condition])).toEqual([
    ["wait", "Codex cybersecurity refusal"], ["switch", "Codex cybersecurity refusal"], ["relaunch", "Codex cybersecurity refusal"],
  ]);
  expect(secondRead.attempt!.providerRecoveries![1]!.summary).toBe("moving the stage to Claude opus after a second Codex cybersecurity refusal");
  expect(secondRead.stage).toMatchObject({ engine: "claude", model: "opus", effort: "high" });
  expect(moved.graphEdits?.at(-1)).toMatchObject({
    action: "override-stage", stageId, effect: "pending-next-attempt", appliesFromAttempt: second.n + 1,
    actor: { kind: "agent", role: "pipeline-controller", conversationId: null }, cause: "codex-cybersecurity-refusal",
    summary: `moved stage ${stageId} to Claude opus high after Codex refused it twice as a cybersecurity risk; applies from attempt ${second.n + 1}`,
  });
  const opus = latest();
  expect(opus).toMatchObject({ n: second.n + 1, state: "running", effectiveRole: { engine: "claude", model: "opus", effort: "high" } });
  expect(f.h.spawnInputs).toHaveLength(launches + 2);
  expect(f.h.spawnInputs.at(-1)!.role).toMatchObject({ engine: "claude", model: "opus" });
  expect({ wait: opus.providerWait, budget: opus.providerRecoveryBudget }).toEqual({ wait: undefined, budget: undefined });
  expect(f.sends).toEqual([]);
  expect(moved.state).toBe("running");
});

/** The stop the runtime would perform: it signals the refused host only when
    the running lane's own recovery admission names this launch. */
function runtimeAdmittedRefusalStops(f: RefusalHarness, hosts: ReturnType<typeof refusalHosts>, exitAfterChecks: number) {
  const calls: string[] = [];
  f.h.ports.conversationDeliveryOutstanding = () => false;
  f.h.ports.stopStageAgent = async (target, options) => {
    const saved = loadPipelines()[0]!;
    const attempt = saved.runs[0]!.attempts.at(-1)!;
    expect(attempt.n).toBe(target.attempt);
    expect(options).toMatchObject({ onlyIfIdle: true, requireIdleEvidence: true, expectedSessionId: attempt.sessionId,
      operationId: terminalIdleStopKey(target), providerRecovery: { pipelineId: saved.id, stageId: target.stageId,
        attempt: target.attempt, launchId: attempt.launchId, sessionId: attempt.sessionId, transcriptPath: attempt.agentPath } });
    const recovery = parseRuntimeProviderRecoveryRef(options!.providerRecovery);
    const admitted = providerRecoveryAttempt([saved], recovery, { engine: "codex", launchId: target.launchId!,
      conversationId: target.conversationId!, agentPath: target.agentPath, sessionId: attempt.sessionId! });
    if (!admitted || !await options!.admissionGuard!()) return { outcome: "deferred", detail: "provider recovery admission refused" };
    calls.push(options!.operationId!);
    if (calls.length === 1) hosts.stops.push(target.attempt);
    if (calls.length < exitAfterChecks) {
      return { outcome: "unconfirmed", operationId: options!.operationId!, detail: "kill accepted as queued but termination was not confirmed" };
    }
    hosts.resident.delete(target.conversationId!);
    return { outcome: exitAfterChecks === 2 ? "not-running" : "stopped" };
  };
  return calls;
}

test.each([1, 2])("a returning refusal host fences the last transcript read and pending launch after refusal %i", async n => {
  const f = await providerRecoveryHarness("codex", "other", REFUSAL_NOTICE);
  const hosts = refusalHosts(f);
  const id = loadPipelines()[0]!.id;
  if (n === 2) {
    hosts.refuse(latest(), "other", REFUSAL_NOTICE);
    await hosts.settle(id);
  }
  const prior = latest();
  hosts.refuse(prior, "other", REFUSAL_NOTICE);
  const ports = f.h.ports, read = ports.durableTurnEvidence;
  let delivery = false, restored = false;
  ports.conversationDeliveryOutstanding = () => delivery;
  ports.durableTurnEvidence = async (...args) => {
    const evidence = await read(...args);
    if (!restored && hosts.stops.includes(n)) {
      restored = true;
      hosts.resident.add(prior.conversationId!);
      f.h.setConversationActive(true);
      delivery = true;
    }
    return evidence;
  };
  await engineModule.recoverPipelineProviderTurn(id, ports);
  expect(restored).toBeTrue();
  expect(latest()).toMatchObject({ n, state: "running" });
  expect(f.h.spawnInputs).toHaveLength(n);
  f.h.setConversationActive(false);
  delivery = false;
  f.advance(61_000);
  await engineModule.recoverPipelineProviderTurn(id, ports);
  expect(latest()).toMatchObject({ n: n + 1, state: "pending" });
  hosts.resident.add(prior.conversationId!);
  ports.stageHostTreeStillRunning = () => null;
  ports.stopStageAgent = async () => ({ outcome: "deferred" });
  for (const held of ["resident", "delivery", "turn", "clear"]) {
    if (held !== "resident") hosts.resident.clear();
    delivery = held === "delivery";
    f.h.setConversationActive(held === "turn");
    f.advance(61_000);
    await tickPipelines([], ports);
    expect(f.h.spawnInputs, held).toHaveLength(held === "clear" ? n + 1 : n);
  }
  expect(latest()).toMatchObject({ state: "running", effectiveRole: { engine: n === 1 ? "codex" : "claude" } });
});

async function registryRefusal(name: string, alive: boolean) {
  const { f, lane, attempt, stageId, refusal, turnTs } = await parkedRefusalFixture();
  const registryFile = path.join(process.env.LLV_STATE_DIR!, name + ".json");
  const registry = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
  const cwd = process.env.LLV_STATE_DIR!;
  const launch = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured" });
  if (launch.kind !== "created") throw new Error("fixture launch was unavailable");
  const { launchId, conversationId } = launch.receipt;
  const key = { engine: "codex" as const, sessionId: "00000000-0000-0000-0000-000000009003" };
  fs.mkdirSync(path.join(cwd, name));
  const agentPath = stageTranscript(name + "/" + key.sessionId, [refusal]);
  const dead = { pid: 2_000_000_000, startIdentity: "exited" };
  expect(registry.settleSpawn(launchId, {
    key, artifactPath: agentPath, structuredHostOperationId: launchId, cwd, accountId: null,
    status: alive ? "idle" : "dead", host: null, structuredHost: structuredHostFixture(alive ? captureProcessIdentity(process.pid) : dead, "codex-app-server"),
    claimEpoch: 1, claimOwner: alive ? "fixture-writer" : null, pendingAction: null,
  }).kind).toBe("settled");
  Object.assign(attempt, { launchId, conversationId, sessionId: key.sessionId, agentPath, state: "running", completedAt: null, error: null });
  attempt.providerRecoveries!.pop();
  lane.state = "running";
  lane.stateDetail = null;
  savePipelines([lane]);
  refusalHosts(f);
  const ports = f.h.ports;
  const target = { stageId, attempt: attempt.n, launchId, conversationId, agentPath, paneId: null };
  const recovery = { pipelineId: lane.id, stageId, attempt: attempt.n, turnTs, controlGeneration: lane.controlGeneration ?? null,
    launchId, sessionId: key.sessionId, transcriptPath: agentPath };
  setAgentRegistryForTests(registry);
  const real = engineModule.defaultPipelinePorts();
  ports.stageHostResident = real.stageHostResident;
  ports.stageHostTermination = real.stageHostTermination;
  ports.stopStageAgent = real.stopStageAgent;
  ports.conversationDeliveryOutstanding = () => false;
  ports.sourcePathAllowed = () => true;
  readFixtures(f.h, { [agentPath]: agentPath });
  const pass = async () => {
    f.advance(61_000);
    await engineModule.recoverPipelineProviderTurn(lane.id, ports);
  };
  return { f, registry, registryFile, target, key, recovery, pass, ports, cwd, dead };
}

test("successor admission rechecks exit after reserving the retirement of a refused writer", async () => {
  const { registry, key, pass, ports, f, target, cwd } = await registryRefusal("reserved-retirement", false);
  try {
    await pass();
    expect(latest()).toMatchObject({ n: 2, state: "pending" });
    ports.stageHostTreeStillRunning = engineModule.defaultPipelinePorts().stageHostTreeStillRunning;
    let guard: (() => void) | undefined;
    ports.spawnAgent = async (input, onReserved, _prepare, _phase, beforeReserve) => {
      if (!input.refusedWriter || !beforeReserve) throw new Error("missing predecessor proof");
      beforeReserve();
      const begun = beginLegacySpawnFixture(registry, {
        engine: "codex", cwd, transport: "structured", supersedes: target.conversationId,
        supersedesReason: "stage-retry", clientAttemptId: input.clientAttemptId,
        requestDigest: "retirement-recheck", retireStageWriter: { ...input.refusedWriter, assertCurrent: beforeReserve },
      });
      if (begun.kind !== "created") throw new Error("successor reservation failed");
      const { launchId, conversationId } = begun.receipt;
      await onReserved({ launchId, conversationId });
      beforeReserve();
      guard = beforeReserve;
      return { launchId, conversationId, sessionId: null, transcript: null, paneId: null };
    };
    f.advance(61_000);
    await tickPipelines([], ports);
    expect(registry.hostEntry(key)?.structuredWriterRetired).toBeTrue();
    expect(guard).toBeDefined();
    expect(guard!).not.toThrow();
    registry.upsert({ ...registry.hostEntry(key)!, pendingHostExits: [
      { launchId: target.launchId, process: captureProcessIdentity(process.pid) },
    ] });
    expect(guard!).toThrow(String(process.pid));
  } finally { setAgentRegistryForTests(null); }
}, 30_000);

test("the pending checkpoint rejects a registry change after the final refusal read", async () => {
  const { registry, key, pass, f } = await registryRefusal("checkpoint", false);
  const { SqliteStateCollection, StateSnapshotChangedError } = await import("@/lib/state/sqliteStateStore");
  type Lane = ReturnType<typeof loadPipelines>[number];
  const reconcile = SqliteStateCollection.prototype.reconcileSnapshot;
  let restored = false;
  const hook = spyOn(SqliteStateCollection.prototype, "reconcileSnapshot").mockImplementation(function (this: unknown, operation, ...args) {
    return Reflect.apply(reconcile, this, [(rows: Lane[], persist: (records?: readonly Lane[]) => Promise<void>, current: (row: Lane) => void) =>
      operation(rows, async selected => {
        if (!restored && selected?.some(row => row.runs[0]?.attempts.at(-1)?.n === 2)) {
          restored = true;
          registry.setStructuredHost(key, structuredHostFixture(captureProcessIdentity(process.pid), "codex-app-server"), "idle");
        }
        await persist(selected);
      }, current), ...args]);
  });
  try {
    await expect(pass()).rejects.toBeInstanceOf(StateSnapshotChangedError);
    expect(restored).toBeTrue();
    expect(latest()).toMatchObject({ n: 1, state: "running" });
    expect(f.h.spawnInputs).toHaveLength(1);
  } finally { hook.mockRestore(); setAgentRegistryForTests(null); }
});

test("restart before dispatch reuses the refusal intent and a lost acknowledgement observes the same stop", async () => {
  const { registry, registryFile, target, key, recovery, pass, ports, f, dead } = await registryRefusal("intent", true);
  try {
    const owner = terminalIdleStopKey(target);
    const idle = { conversationId: target.conversationId, sessionKey: key, artifactPath: target.agentPath, host: "hosted",
      turn: "idle", attentionIds: [], activeTurnId: null, retirementBlocked: false, writerClaim: "fixture-writer", revision: 7 };
    const probes = { operationId: owner, providerRecovery: recovery, expectedSessionId: key.sessionId, refusalExit: {},
      client: { readSession: async () => idle } as unknown as RuntimeHostClient };
    let actions = 0;
    const before = await engineModule.retirePipelineStageAgent(target, { ...probes,
      observationGuard: () => ({ status: 409, error: "interrupted before dispatch" }),
      action: async () => { actions++; throw new Error("unexpected dispatch"); } });
    expect(before.outcome).toBe("deferred");
    expect(actions).toBe(0);
    const binding = await readIdleStop(owner);
    expect(binding).toMatchObject({ recovery, revision: 7, writerClaim: idle.writerClaim });
    const restarted = await realExec(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
      import { retirePipelineStageAgent } from "@/lib/pipelines/engine";
      import { readIdleStop, terminalIdleStopKey } from "@/lib/pipelines/stageControlCustody";
      const { registryFile, target, idle, recovery, binding } = JSON.parse(process.env.LLV_STOP_INTENT);
      setAgentRegistryForTests(new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" }));
      const owner = terminalIdleStopKey(target);
      assert.deepEqual(await readIdleStop(owner), binding);
      let journal = null, calls = 0, clock = 0;
      const run = (session = idle, ref = recovery) => retirePipelineStageAgent(target, {
        operationId: owner, providerRecovery: ref, expectedSessionId: idle.sessionKey.sessionId, refusalExit: {},
        budgetMs: 20, now: () => clock, sleep: async ms => { clock += ms; },
        client: { readSession: async () => session, operationStatus: async () => journal },
        action: async request => {
          calls++;
          assert.equal(request.operationId, binding.operationId);
          assert.deepEqual(request.providerRecovery, recovery);
          assert.deepEqual(request.onlyIfIdle, { revision: 7, writerClaim: idle.writerClaim });
          journal = { operationId: request.operationId, receipt: { operationId: request.operationId,
            idempotencyKey: request.operationId, conversationId: target.conversationId, kind: "kill",
            origin: "system", originAuthenticated: true, status: "queued" } };
          throw new Error("lost acknowledgement");
        },
      });
      await run({ ...idle, revision: 8 });
      await run({ ...idle, writerClaim: "replacement" });
      await run(idle, { ...recovery, turnTs: recovery.turnTs + 1 });
      await run(idle, { ...recovery, controlGeneration: "replacement" });
      assert.equal(calls, 0);
      await Promise.all([run(), run()]);
      assert.equal(calls, 1);
      assert.ok(journal);
      assert.equal((await run()).outcome, "unconfirmed");
      assert.equal(calls, 1);
      assert.deepEqual(await readIdleStop(owner), binding);
    `], process.cwd(), { LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_STRUCTURED_HOSTS: "0",
      LLV_STOP_INTENT: JSON.stringify({ registryFile, target, idle, recovery, binding }) }, { timeoutMs: 20_000 });
    expect(restarted.code, restarted.stderr).toBe(0);
    // Simulate exit of the exact host recorded by the sender.
    const { procBackend } = await import("@/lib/proc");
    const identity = procBackend.processIdentity;
    registry.setStructuredHost(key, structuredHostFixture(dead, "codex-app-server"), "dead");
    registry.terminateStructuredHost(key);
    try {
      procBackend.processIdentity = pid => pid === process.pid ? "reused" : identity.call(procBackend, pid);
      await pass();
    } finally { procBackend.processIdentity = identity; }
    expect(latest()).toMatchObject({ n: 2, state: "pending" });
    f.advance(61_000);
    await tickPipelines([], ports);
    expect(f.h.spawnInputs).toHaveLength(2);
  } finally { setAgentRegistryForTests(null); }
}, 30_000);

test.each([false, true])("a running refusal resumes the exit cursor after restart (live last waiter %s)", async live => {
  const { registry, registryFile, key, target, pass, ports, f, cwd, dead } = await registryRefusal("paged-" + live, false);
  try {
    const exits = Array.from({ length: 67 }, (_, i) => ({ launchId: target.launchId,
      process: { ...dead, pid: dead.pid + i + 1 } }));
    const original = registry.snapshot();
    const write = () => {
      original.entries["codex:" + key.sessionId]!.pendingHostExits = exits;
      fs.writeFileSync(registryFile, JSON.stringify(original));
    };
    if (live) exits[66]!.process = { pid: process.pid, startIdentity: captureProcessIdentity(process.pid).startIdentity! };
    write();
    await pass();
    expect(latest()).toMatchObject({ n: 1, refusalExitProgress: { next: 62 } });
    const restarted = await realExec(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
      import { defaultPipelinePorts, recoverPipelineProviderTurn } from "@/lib/pipelines/engine";
      import { loadPipelines } from "@/lib/pipelines/store";
      const { registryFile, live, now } = JSON.parse(process.env.LLV_RUNNING_REFUSAL);
      setAgentRegistryForTests(new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" }));
      const ports = { ...defaultPipelinePorts(), now: () => now, sourcePathAllowed: () => true,
        conversationOperatorStopped: async () => false, conversationAgentActive: async () => false,
        conversationDeliveryOutstanding: () => false, scheduleTick: () => {} };
      await recoverPipelineProviderTurn(loadPipelines()[0].id, ports);
      const attempt = loadPipelines()[0].runs[0].attempts.at(-1);
      assert.equal(attempt.n, live ? 1 : 2);
      assert.ok(attempt.refusalExitProgress.next >= 67);
    `], process.cwd(), { LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_STRUCTURED_HOSTS: "0",
      LLV_RUNNING_REFUSAL: JSON.stringify({ registryFile, live, now: new Date(f.now() + 61_000).toISOString() }) }, { timeoutMs: 20_000 });
    expect(restarted.code, restarted.stderr).toBe(0);
    if (live) {
      f.advance(61_000);
      exits[66]!.process = { ...dead, pid: dead.pid + 67 };
      write();
      await pass();
      expect(latest()).toMatchObject({ n: 1, refusalExitProgress: { next: 62 } });
      await pass();
    }
    expect(latest()).toMatchObject({ n: 2, state: "pending" });
    const returned = structuredHostFixture(captureProcessIdentity(process.pid), "codex-app-server");
    registry.setStructuredHost(key, returned, "idle");
    expect(await ports.stageHostResident(target)).toBeTrue();
    await tickPipelines([], ports);
    expect(f.h.spawnInputs).toHaveLength(1);
    write();
    for (let i = 0; i < 3 && latest().state === "pending"; i++) {
      f.advance(61_000);
      await tickPipelines([], ports);
    }
    expect(f.h.spawnInputs).toHaveLength(2);
    const writer = f.h.spawnInputs.at(-1)!.refusedWriter!;
    const request = { engine: "codex" as const, cwd, transport: "structured" as const,
      supersedes: target.conversationId, supersedesReason: "stage-retry" as const,
      retireStageWriter: { ...writer, assertCurrent: () => { throw new Error("stale proof"); } } };
    expect(() => beginLegacySpawnFixture(registry, request)).toThrow("stale proof");
    expect(registry.hostEntry(key)?.structuredWriterRetired).toBeUndefined();
    const begun = beginLegacySpawnFixture(registry, { ...request, retireStageWriter: { ...writer, assertCurrent: () => {
      expect(writer.launchId).toBe(target.launchId);
    } } });
    expect(begun.kind).toBe("created");
    expect(registry.hostEntry(key)?.structuredWriterRetired).toBeTrue();
    const reloaded = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
    expect(reloaded.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true })).toBeNull();
  } finally { setAgentRegistryForTests(null); }
}, 30_000);

test.each([2, 3])("a slow refusal host confirmed on check %i reaches Opus without overlapping attempts", async checks => {
  const f = await providerRecoveryHarness("codex", "other", REFUSAL_NOTICE);
  const hosts = refusalHosts(f);
  const { id, cursor } = loadPipelines()[0]!;
  const operations = new Set<string>();
  for (const n of [1, 2]) {
    const refused = latest();
    expect(refused).toMatchObject({ n, state: "running", effectiveRole: { engine: "codex" } });
    const calls = runtimeAdmittedRefusalStops(f, hosts, checks);
    hosts.refuse(refused, "other", REFUSAL_NOTICE);
    await engineModule.recoverPipelineProviderTurn(id, f.h.ports);
    for (let pass = 0; pass < 6 && latest().n === n; pass++) {
      await tickPipelines([], f.h.ports);
      const lane = loadPipelines()[0]!;
      expect(lane.state).toBe("running");
      if (hosts.resident.size) {
        expect(latest().n).toBe(n);
        expect(f.h.spawnInputs).toHaveLength(n);
        expect(lane.stateDetail).toContain("unconfirmed (kill accepted as queued but termination was not confirmed)");
      }
      f.advance(61_000);
    }
    expect(hosts.resident.size).toBe(0);
    expect(calls).toHaveLength(checks);
    expect(new Set(calls).size).toBe(1);
    operations.add(calls[0]!);
    for (let tick = 0; tick < 3; tick++) await tickPipelines([], f.h.ports);
    const lane = loadPipelines()[0]!;
    expect(lane.state).toBe("running");
    const read = pipelineStageRead(lane, cursor!.stageId, n).attempt!;
    expect(read).toMatchObject({ state: "failed", error: "stage cut by Codex cybersecurity refusal" });
    expect(read.providerRecoveries!.map(item => item.action)).toEqual(n === 1 ? ["wait", "relaunch"] : ["wait", "switch", "relaunch"]);
    expect(f.h.spawnInputs).toHaveLength(n + 1);
  }
  expect(operations.size).toBe(2);
  expect(hosts.stops).toEqual([1, 2]);
  expect(latest()).toMatchObject({ n: 3, state: "running", effectiveRole: { engine: "claude", model: "opus" } });
  expect(f.h.spawnInputs.at(-1)!.role).toMatchObject({ engine: "claude", model: "opus" });
  expect(f.sends).toEqual([]);
});

test("a refused host that never exits parks at the host-wait deadline with the stop's cause", async () => {
  const f = await providerRecoveryHarness("codex", "other", REFUSAL_NOTICE);
  const hosts = refusalHosts(f);
  const calls = runtimeAdmittedRefusalStops(f, hosts, Number.POSITIVE_INFINITY);
  const id = loadPipelines()[0]!.id;
  const refused = latest();
  hosts.refuse(refused, "other", REFUSAL_NOTICE);
  await engineModule.recoverPipelineProviderTurn(id, f.h.ports);
  for (let pass = 0; pass < 20 && loadPipelines()[0]!.state === "running"; pass++) {
    await tickPipelines([], f.h.ports);
    f.advance(61_000);
  }
  const detail = `stage recovery after Codex cybersecurity refusal could not terminate its recorded host for stage ${loadPipelines()[0]!.cursor!.stageId} attempt ${refused.n}: `
    + "unconfirmed (kill accepted as queued but termination was not confirmed)";
  expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision", stateDetail: detail });
  expect(latest()).toMatchObject({ n: refused.n, state: "needs_decision", error: detail });
  expect(calls.length).toBeGreaterThan(1);
  expect(new Set(calls).size).toBe(1);
  expect(f.h.spawnInputs).toHaveLength(1);
});

test.each(["launch", "provider"] as const)("an Opus attempt that cannot run after two Codex refusals parks with the reason (%s failure)", async failure => {
  const f = await providerRecoveryHarness("codex", "other", REFUSAL_NOTICE);
  const hosts = refusalHosts(f);
  const id = loadPipelines()[0]!.id;
  const stageId = loadPipelines()[0]!.cursor!.stageId;
  hosts.refuse(latest(), "other", REFUSAL_NOTICE);
  await hosts.settle(id);
  if (failure === "launch") {
    f.h.ports.spawnAgent = async () => { throw new ProjectAccountRefusedError({ kind: "unavailable", allowedAccountIds: [] }, "claude", "project-fixture"); };
  }
  hosts.refuse(latest(), "other", REFUSAL_NOTICE);
  await hosts.settle(id);
  const opus = latest();
  expect(opus).toMatchObject({ n: 3, effectiveRole: { engine: "claude", model: "opus" } });
  if (failure === "provider") {
    // Claude ends the Opus turn on its own refusal; nothing moves it further.
    expect(opus.state).toBe("running");
    f.h.durableTurns.set(opus.agentPath!, { turn: "terminal", message: { text: "API Error: refused", ts: Date.parse(f.h.ports.now()) + 2_000 },
      terminalProviderMessage: { text: "API Error: refused", ts: Date.parse(f.h.ports.now()) + 2_000, errorClass: "invalid_request" } });
    f.advance(3_000);
    f.h.ports.durableTurnEvidence = async (_engine, transcriptPath) => f.h.durableTurns.get(transcriptPath) ?? null;
    await engineModule.recoverPipelineProviderTurn(id, f.h.ports);
    for (let tick = 0; tick < 3; tick++) await tickPipelines([], f.h.ports);
  }
  const parked = loadPipelines()[0]!;
  // 4: only now the lane parks; the seat sees the reason on the decision.
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toBe(failure === "launch"
    ? "no allowed claude account is available for project project-fixture (project project-fixture allows no claude account)"
    : "stage cut by provider error after 0 tries; last: API Error: refused");
  expect(parked.stages[0]!.effectiveRole).toMatchObject({ engine: "claude", model: "opus" });
  expect(pipelineStageRead(parked, stageId, opus.n).attempt).toMatchObject({ state: "needs_decision" });
  expect(latest().n).toBe(3);
  // Later attempts of the stage in this lane stay on Opus.
  f.h.ports.spawnAgent = async (input, reserved) => {
    await reserved({ launchId: "launch-opus-retry", conversationId: "conversation_opus_retry", accountId: LIMITED_ACCOUNT });
    f.h.spawnInputs.push(structuredClone(input));
    return { launchId: "launch-opus-retry", conversationId: "conversation_opus_retry", sessionId: "session-opus-retry", transcript: "/claude/opus-retry.jsonl", paneId: null, accountId: LIMITED_ACCOUNT };
  };
  f.h.ports.spawnReceipt = launchId => opus.launchId && launchId === opus.launchId ? {
    state: "completed", launchId, conversationId: opus.conversationId!,
    sessionId: opus.sessionId, transcript: opus.agentPath, paneId: null,
  } : null;
  const retry = await patchPipeline(id, { action: "retry-stage", expectedStageId: stageId, expectedAttempt: opus.n }, f.h.ports);
  expect(retry.error).toBeUndefined();
  await tickPipelines([], f.h.ports);
  expect(latest()).toMatchObject({ n: 4, effectiveRole: { engine: "claude", model: "opus" } });
});

test("the move to Claude Opus clears a Codex account pin so the project's Claude selection applies", async () => {
  const f = await providerRecoveryHarness("codex", "other", REFUSAL_NOTICE, null, true);
  const hosts = refusalHosts(f);
  const id = loadPipelines()[0]!.id;
  const stageId = loadPipelines()[0]!.cursor!.stageId;
  expect(loadPipelines()[0]!.stages[0]!.account).toBe(LIMITED_ACCOUNT);
  hosts.refuse(latest(), "other", REFUSAL_NOTICE);
  await hosts.settle(id);
  // The fresh Codex attempt still binds the pin.
  expect(loadPipelines()[0]!.stages[0]!.account).toBe(LIMITED_ACCOUNT);
  expect(latest().definition?.account).toBe(LIMITED_ACCOUNT);
  hosts.refuse(latest(), "other", REFUSAL_NOTICE);
  await hosts.settle(id);
  const moved = loadPipelines()[0]!;
  expect(moved.stages[0]!.account).toBeUndefined();
  expect(moved.graphEdits?.at(-1)).toMatchObject({
    action: "override-stage", stageId, accountOverride: null, cause: "codex-cybersecurity-refusal",
    summary: `moved stage ${stageId} to Claude opus high after Codex refused it twice as a cybersecurity risk; the Codex account pin was cleared; applies from attempt 3`,
  });
  expect(latest()).toMatchObject({ n: 3, state: "running", effectiveRole: { engine: "claude", model: "opus" }, definition: { account: null } });
});

test("a second refusal whose move to Claude cannot be made parks the Codex attempt and releases its idle host", async () => {
  const f = await providerRecoveryHarness("codex", "other", REFUSAL_NOTICE);
  const hosts = refusalHosts(f);
  const id = loadPipelines()[0]!.id;
  const stageId = loadPipelines()[0]!.cursor!.stageId;
  hosts.refuse(latest(), "other", REFUSAL_NOTICE);
  await hosts.settle(id);
  const second = latest();
  expect(second).toMatchObject({ n: 2, effectiveRole: { engine: "codex" } });
  // The role registry cannot resolve the Claude configuration.
  f.h.ports.roleLookup = () => null;
  f.h.ports.conversationDeliveryOutstanding = () => false;
  hosts.refuse(second, "other", REFUSAL_NOTICE);
  await hosts.settle(id);
  const parked = loadPipelines()[0]!;
  const detail = `stage cut by Codex cybersecurity refusal twice; moving it to Claude Opus failed: Builder role is unavailable in the role registry; last: ${REFUSAL_NOTICE}`;
  expect(parked).toMatchObject({ state: "needs_decision", stateDetail: detail });
  expect(parked.stages[0]!.effectiveRole.engine).toBe("codex");
  expect(parked.graphEdits ?? []).toEqual([]);
  expect(pipelineStageRead(parked, stageId, second.n).attempt).toMatchObject({
    state: "needs_decision", error: detail,
    providerRecoveries: [
      { action: "wait", condition: "Codex cybersecurity refusal" },
      { action: "park", condition: "Codex cybersecurity refusal", summary: detail },
    ],
  });
  // The parked refusal's idle host is retired; nothing else launched.
  expect(parked.unconfirmedHosts).toBeUndefined();
  expect(hosts.stops).toEqual([1, 2]);
  expect(parked.terminalReap?.settledAttempts).toContain(`${stageId}:${second.n}`);
  expect(f.h.spawnInputs).toHaveLength(2);
  f.h.ports.spawnReceipt = launchId => launchId === second.launchId ? {
    state: "completed", launchId, conversationId: second.conversationId!,
    sessionId: second.sessionId, transcript: second.agentPath, paneId: null,
  } : null;
  const retry = await patchPipeline(id, { action: "retry-stage", expectedStageId: stageId, expectedAttempt: second.n }, f.h.ports);
  expect(retry).toMatchObject({ pipeline: { state: "running", cursor: { stageId, state: "pending" } } });
});

test("operator work after a Codex refusal keeps the attempt and its host; a second refusal of that attempt moves the stage to Claude Opus", async () => {
  const f = await providerRecoveryHarness("codex", "other", REFUSAL_NOTICE);
  const hosts = refusalHosts(f);
  const id = loadPipelines()[0]!.id;
  const source = latest();
  // The refusal is recorded while the host is still busy.
  hosts.refuse(source, "other", REFUSAL_NOTICE);
  await hosts.busyPass(id);
  expect(latest().providerRecoveries!.map(item => [item.action, item.condition.label])).toEqual([["wait", "Codex cybersecurity refusal"]]);
  // The operator answers the refused turn and the agent works on it.
  hosts.work(source, at => [
    { type: "event_msg", timestamp: at(), payload: { type: "user_message", message: "Continue without the flagged step" } },
    { type: "event_msg", timestamp: at(), payload: { type: "task_started" } },
    { type: "event_msg", timestamp: at(), payload: { type: "agent_message", message: "Continuing the stage" } },
  ]);
  await hosts.busyPass(id);
  for (let tick = 0; tick < 3; tick++) { f.advance(30_000); await hosts.busyPass(id); }
  expect(hosts.stops).toEqual([]);
  expect(hosts.resident.has(source.conversationId!)).toBe(true);
  expect(f.h.spawnInputs).toHaveLength(1);
  const lane = loadPipelines()[0]!;
  expect(lane.state).toBe("running");
  expect(lane.stages[0]!.effectiveRole.engine).toBe("codex");
  expect(latest()).toMatchObject({ n: source.n, state: "running", effectiveRole: { engine: "codex" } });
  expect(latest().providerRecoveries?.some(item => item.action === "relaunch" || item.action === "switch") ?? false).toBe(false);

  // Codex refuses the continued turn of the same attempt: that is the
  // stage's second refusal, so it leaves Codex now.
  hosts.refuse(source, "other", REFUSAL_NOTICE);
  await hosts.settle(id);
  expect(hosts.stops).toEqual([source.n]);
  const moved = loadPipelines()[0]!;
  expect(moved.stages[0]!.effectiveRole).toMatchObject({ engine: "claude", model: "opus" });
  const refused = moved.runs[0]!.attempts.find(item => item.n === source.n)!;
  expect(refused.providerRecoveries!.map(item => item.action)).toEqual(["wait", "wait", "switch", "relaunch"]);
  expect(moved.graphEdits?.at(-1)).toMatchObject({ action: "override-stage", cause: "codex-cybersecurity-refusal", appliesFromAttempt: source.n + 1 });
  expect(latest()).toMatchObject({ n: source.n + 1, state: "running", effectiveRole: { engine: "claude", model: "opus" } });
  expect(f.h.spawnInputs).toHaveLength(2);
  expect(f.h.spawnInputs.at(-1)!.role).toMatchObject({ engine: "claude", model: "opus" });
});

// A parked retry's confirmation wait goes with its chain when the next chain,
// read with no tick between, runs past the read bound.
for (const engine of ["claude", "codex"] as const) {
  test.each([false, true])(`${engine} an unticked closed parked chain's confirmation wait never binds a new chain over the read bound (pool=%p)`, async pool => {
    const f = await providerRecoveryHarness(engine, engine === "claude" ? "rate_limit" : "usage_limit_exceeded", "You've hit your session limit", null, !pool);
    f.advance(Date.parse("2026-10-05T17:22:09Z") - f.now());
    let reset = CHAIN_RESET["10pm"];
    const allowed = pool ? [LIMITED_ACCOUNT, SPARE_ACCOUNT] : [LIMITED_ACCOUNT];
    f.h.ports.allowedAccountIds = () => allowed;
    f.h.ports.resolveProjectSpawn = () => f.now() >= reset * 1000 + 60_000
      ? { kind: "available", account: { engine, accountId: LIMITED_ACCOUNT, kind: "managed", home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" } } }
      : { kind: "exhausted", resetsAt: reset, allowedAccountIds: allowed };
    const lane = loadPipelines()[0]!;
    lane.runs[0]!.attempts[0]!.providerRecoveryBudget = { tries: 3, startedAt: f.h.ports.now(), ...(pool ? { triedAccounts: allowed } : {}) };
    savePipelines([lane]);
    const records: Record<string, unknown>[] = [];
    const file = stageTranscript(`chain-unticked-parked-${engine}-${pool}`, []);
    const k = cutChainKit(f, engine, () => file, records);
    k.notice("10pm", reset);
    k.write();
    readFixtures(f.h, { "/codex/stage-1.jsonl": file });
    const tick = async () => { await tickPipelines([], { ...f.h.ports }); };
    const attempt = () => loadPipelines()[0]!.runs[0]!.attempts[0]!;
    await tick();
    expect(attempt().providerWait?.stageRetry).toBeDefined();
    // A harness wake is written just before the retry time; its answer is not yet.
    f.h.setConversationActive(true);
    f.advance(Date.parse("2026-10-05T19:00:58Z") - f.now());
    await k.harnessWake();
    k.write();
    f.advance(2_000);
    await tick();
    expect(attempt().controllerWait?.startedAt).toBe("2026-10-05T19:01:00.000Z");
    // The answer and a new chain over the read bound land before the next tick.
    f.advance(30_000);
    k.output();
    f.advance(20_000);
    reset = CHAIN_RESET["2am"];
    k.notice("2am", reset);
    const work = { type: "queue-operation", timestamp: f.h.ports.now(), padding: "x".repeat(1100) };
    for (let row = 0; row < 8500; row++) records.push(work);
    f.advance(1_000);
    k.notice("2am", reset);
    k.write();
    f.h.setConversationActive(false);
    await tick();
    expect({ state: loadPipelines()[0]!.state, resumeAt: attempt().providerWait?.resumeAt, retry: !!attempt().providerWait?.stageRetry, confirmation: attempt().controllerWait })
      .toEqual({ state: "needs_decision", resumeAt: new Date(reset * 1000 + 60_000).toISOString(), retry: true, confirmation: undefined });
    // Past the old chain's ten minutes the moved retry still holds.
    f.advance(Date.parse("2026-10-05T19:11:10Z") - f.now());
    await tick();
    expect(attempt().providerWait?.stageRetry).toBeDefined();
    // Output closes chain 2; chain 3 retries the stage at its reset.
    f.advance(10_000);
    k.output();
    f.advance(10_000);
    k.notice("2am", reset);
    k.write();
    await tick();
    expect(attempt().providerWait).toMatchObject({ turnTs: f.now(), stageRetry: {} });
    while (f.now() < reset * 1000 + 30_000) { f.advance(reset * 1000 - f.now() > 10 * 60_000 ? 10 * 60_000 : 30_000); await tick(); }
    expect(f.h.spawnInputs).toHaveLength(1);
    while (f.now() < reset * 1000 + 5 * 60_000 && f.h.spawnInputs.length < 2) { f.advance(30_000); await tick(); }
    expect({ spawns: f.h.spawnInputs.length, sends: f.sends.length }).toEqual({ spawns: 2, sends: 0 });
  }, 60_000);
}

// Tool or reasoning output closes a chain as text does; its budget goes with it.
for (const engine of ["claude", "codex"] as const) {
  for (const pool of [false, true]) {
    test.each(["tool-closed", "reasoning-closed", "tool-same-tick", "open"] as const)(`${engine} agent output without a text message frees the closed chain's budget (pool=${pool}, %s)`, async shape => {
      const f = await providerRecoveryHarness(engine, engine === "claude" ? "rate_limit" : "usage_limit_exceeded", "You've hit your session limit", null, !pool);
      f.advance(Date.parse("2026-10-05T17:22:09Z") - f.now());
      const reset = CHAIN_RESET["10pm"];
      if (pool) {
        f.h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
        f.h.ports.resolveProjectSpawn = () => f.now() >= reset * 1000 + 60_000
          ? { kind: "available", account: { engine, accountId: LIMITED_ACCOUNT, kind: "managed", home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" } } }
          : { kind: "exhausted", resetsAt: reset, allowedAccountIds: [LIMITED_ACCOUNT, SPARE_ACCOUNT] };
      }
      const lane = loadPipelines()[0]!;
      lane.runs[0]!.attempts[0]!.providerRecoveryBudget = { tries: 2, startedAt: f.h.ports.now() };
      savePipelines([lane]);
      const records: Record<string, unknown>[] = [];
      const file = stageTranscript(`chain-budget-${engine}-${pool}-${shape}`, []);
      const k = cutChainKit(f, engine, () => file, records);
      k.notice("10pm", reset);
      k.write();
      readFixtures(f.h, { "/codex/stage-1.jsonl": file });
      const tick = async () => { await tickPipelines([], { ...f.h.ports }); };
      await tick();
      f.advance(Date.parse("2026-10-05T19:01:30Z") - f.now());
      await tick();
      expect(f.sends).toHaveLength(1);
      expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerRecoveryBudget?.tries).toBe(3);
      // The engine's continuation, then work that writes no text message.
      f.advance(1_000);
      const text = "Continue the same stage";
      const at = f.h.ports.now();
      if (engine === "claude") records.push({ type: "user", uuid: `continued-${shape}`, timestamp: at, message: { content: text } });
      else records.push({ type: "event_msg", timestamp: at, payload: { type: "user_message", message: await (await import("@/lib/runtime/codexStructuredUserText.server")).encodeCodexStructuredUserText(text, undefined, null, { kind: "agent", role: "pipeline" }) } },
        { type: "event_msg", timestamp: at, payload: { type: "task_started" } });
      if (shape !== "open") {
        f.advance(1_000);
        if (shape === "reasoning-closed") {
          records.push(engine === "claude"
            ? { type: "assistant", timestamp: f.h.ports.now(), message: { model: "claude-opus", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "Nothing left to change" }] } }
            : { type: "response_item", timestamp: f.h.ports.now(), payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Nothing left to change" }] } });
        } else {
          k.output(true);
          f.advance(1_000);
          largeToolResult(f, engine, records, 100);
        }
        f.advance(1_000);
        records.push(engine === "claude" ? { type: "result", subtype: "success", timestamp: f.h.ports.now() }
          : { type: "event_msg", timestamp: f.h.ports.now(), payload: { type: "task_complete" } });
      }
      k.write();
      if (engine === "claude") await stampPipelinePrompt(file, `continued-${shape}`, text);
      if (shape !== "tool-same-tick") {
        f.advance(5_000);
        await tick();
        expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerRecoveryBudget?.tries).toBe(shape === "open" ? 3 : undefined);
      }
      f.advance(Date.parse("2026-10-05T21:30:00Z") - f.now());
      otherKindCut(f, engine, records, "capacity");
      k.write();
      f.h.setConversationActive(false);
      await tick();
      const wait = loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait;
      if (shape === "open") {
        // The chain the continuation entered is still open: its spent budget parks.
        expect(loadPipelines()[0]!.state).toBe("needs_decision");
        expect(loadPipelines()[0]!.stateDetail).toContain("after 3 tries");
        return;
      }
      expect(wait).toMatchObject({ condition: { kind: "transient" }, tries: 0, resumeAt: new Date(f.now() + 60_000).toISOString() });
      f.advance(60_000);
      await tick();
      expect({ sends: f.sends.length, state: loadPipelines()[0]!.state, spawns: f.h.spawnInputs.length })
        .toEqual({ sends: 2, state: "running", spawns: 1 });
    });
  }
}

// A closing Claude API error opens its own recovery read on the first tick.
for (const engine of ["claude", "codex"] as const) {
  for (const pool of [false, true]) {
    test.each(["cut", "reply-after"] as const)(`${engine} a closing capacity cut after large work owes its first backoff (pool=${pool}, %s)`, async activity => {
      const f = await providerRecoveryHarness(engine, engine === "claude" ? "rate_limit" : "usage_limit_exceeded", "You've hit your session limit", null, !pool);
      f.advance(Date.parse("2026-10-05T17:22:09Z") - f.now());
      if (pool) {
        f.h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
        f.h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine, accountId: LIMITED_ACCOUNT, kind: "managed", home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" } } });
      }
      const records: Record<string, unknown>[] = [];
      const file = stageTranscript(`closing-capacity-${engine}-${pool}-${activity}`, []);
      const k = cutChainKit(f, engine, () => file, records);
      k.operator("run the stage");
      f.advance(1_000);
      k.output(true);
      f.advance(1_000);
      largeToolResult(f, engine, records, 150_000);
      f.advance(1_000);
      otherKindCut(f, engine, records, "capacity");
      k.write();
      readFixtures(f.h, { "/codex/stage-1.jsonl": file });
      const tick = async () => { await tickPipelines([], { ...f.h.ports }); };
      await tick();
      expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait).toMatchObject({ condition: { kind: "transient" }, tries: 0 });
      if (activity === "reply-after") {
        f.advance(1_000);
        k.operator("Wait for my review");
        k.write();
      }
      for (let n = 0; n < 4; n++) { f.advance(30_000); await tick(); }
      if (activity === "cut") {
        expect({ sends: f.sends.length, state: loadPipelines()[0]!.state }).toEqual({ sends: 1, state: "running" });
      } else expect(f.sends).toHaveLength(0);
      expect(f.h.spawnInputs).toHaveLength(1);
    });
  }
}
