/**
 * retry-stage over MCP names the stage it retries (#1845, second slice).
 *
 * The engine reads a retry that carries stageId as an explicit launch-receipt
 * retry: it needs that attempt's launchId beside it and retries only a receipt
 * that settled failed or conflicted. A seat naming only the stage was refused
 * with "receipt retry requires both stageId and launchId", and a launchId
 * filled in for it would still be refused for every stage whose agent started
 * and then failed or parked. The tool sends such a stage as expectedStageId
 * and expectedAttempt instead, which retries the stage the lane waits on
 * whatever ended its attempt and refuses one that moved on.
 */
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";

import type { PipelinePorts, PipelineSpawnReceipt } from "@/lib/pipelines/engine";
import type { Pipeline } from "@/lib/pipelines/types";
import type { McpReceiptStore } from "./server";

// Establish every state root before importing production bindings.
setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
afterAll(() => setSystemTime());
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "retry-stage-launch-"));
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"]) {
  const dir = path.join(sandbox, key);
  fs.mkdirSync(dir, { recursive: true });
  process.env[key] = dir;
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "runtime.sock");
process.env.LLV_RUNTIME_HOST_CONTROL_SOCKET = path.join(sandbox, "absent.sock");
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const { productionDomainDependencies, viewerMcpBindings, viewerMcpToolPolicy } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore, SqliteMcpReceiptStore } = await import("./server");
const { pipelineCorpus } = await import("@/lib/pipelines/fixtures/corpus");
const { savePipelines, loadPipelines, pipelineIdentity, pipelineRevision } = await import("@/lib/pipelines/store");
const { defaultPipelinePorts, getPipeline, patchPipeline, tickPipelines } = await import("@/lib/pipelines/engine");
const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { publishRegistryBackendIdentity, REGISTRY_BACKEND_ENV } = await import("@/lib/agent/registryBackendIdentity");
const { captureProcessIdentity } = await import("@/lib/processIdentity");
const { observeHostExit, readHostExit } = await import("@/lib/runtime/hostExit");
const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
const { stateLockWaitsInFlight } = await import("@/lib/state/lockWait");
expect(loadPipelines()).toEqual([]);

const { POST } = await import("@/app/api/mcp/route");
const { setMcpHttpDependenciesForTests } = await import("./http");
let protocolSequence = 0;

const LAUNCH = "launch_build_2";

/** A lane parked on its build stage. By default the agent started and its
    stage ended on a fail verdict; `launchFailed` makes it a launch that never
    produced an agent, and `launchId: null` one that never launched at all. */
function parkedPipeline(options: { launchFailed?: boolean; launchId?: string | null } = {}): Pipeline {
  const [, pipeline] = pipelineCorpus(2, 2);
  // The corpus keeps a stored legacy review stage; these lanes are current ones.
  for (const stage of pipeline!.stages) if (stage.kind !== "run") Object.assign(stage, { kind: "run" });
  pipeline!.state = "needs_decision";
  pipeline!.cursor = { ...pipeline!.cursor!, stageId: "build", state: "pending" };
  const latest = pipeline!.runs.find((run) => run.stageId === "build")!.attempts.at(-1)!;
  const launchId = options.launchId === undefined ? LAUNCH : options.launchId;
  if (options.launchFailed) {
    pipeline!.stateDetail = "the build launch failed";
    Object.assign(latest, { state: "failed", verdict: null, launchId, paneId: null, completedAt: null, error: "structured spawn transport failed" });
  } else {
    pipeline!.stateDetail = "build: tests fail";
    Object.assign(latest, { state: "failed", verdict: { status: "fail", findings: ["tests fail"] }, launchId, conversationId: "conversation_build_2", paneId: null, error: null });
  }
  return pipeline!;
}

function receiptFor(state: PipelineSpawnReceipt["state"]) {
  return (launchId: string): PipelineSpawnReceipt | null => launchId === LAUNCH
    ? { state, launchId, conversationId: "conversation_build_2", sessionId: null, "transcript": null, paneId: null } as PipelineSpawnReceipt
    : null;
}

async function protocol(overrides?: Record<string, unknown>, receipts: McpReceiptStore = new MemoryMcpReceiptStore()) {
  const dependencies = { ...productionDomainDependencies, ...overrides };
  const bindings = viewerMcpBindings(undefined, undefined, dependencies);
  const service = createMcpToolService(bindings, receipts, viewerMcpToolPolicy(dependencies));
  const capability = "c".repeat(43);
  setMcpHttpDependenciesForTests({
    service: async () => ({ callTool: (name, args, context) => service.callTool(name, args, context) }),
    conversationForCapability: value => value === capability ? "conversation_orchestrator" : null,
  });
  let requests = 0;
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (request.method === "POST") {
      const body = await request.clone().json();
      if (body.method === "tools/call") requests++;
    }
    return POST(new NextRequest(request));
  } });
  const client = new Client({ name: "retry-stage-launch-test", version: "1" });
  const close = async () => { await client.close(); listener.stop(true); setMcpHttpDependenciesForTests(null); };
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", listener.url), {
      requestInit: { headers: { "x-llv-spawn-capability": capability } },
    }));
  } catch (error) { await close(); throw error; }
  const protocolId = ++protocolSequence;
  let sequence = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    const before = requests;
    const result = await client.callTool({ name, arguments: { clientRequestId: `retry-${protocolId}-${++sequence}`, ...args } });
    expect(requests).toBe(before + 1);
    return { isError: result.isError === true, answer: result.structuredContent as Record<string, unknown>, raw: JSON.stringify(result) };
  };
  return { client, call, close };
}

/** The MCP tools over the real engine, whose launch receipts are the ones given. */
function engineWithReceipts(spawnReceipt: (launchId: string) => PipelineSpawnReceipt | null, extra: Record<string, unknown> = {}) {
  /* A failed receipt is claimed for the retry in the agent registry, which this
     sandbox leaves empty; the claim is the engine's and succeeds here. */
  const ports = {
    ...defaultPipelinePorts(),
    spawnReceipt,
    // Both receipt reads must consult the same synthetic launch ledger.
    spawnReceiptState: (launchId: string) => spawnReceipt(launchId)?.state ?? null,
    claimSpawnRetry: () => "claimed" as const,
  };
  return protocol({
    callerAttribution: () => ({ kind: "manager", conversationId: "conversation_orchestrator", role: "orchestrator" }),
    readPipelineRecord: getPipeline,
    patchPipeline: (id: string, request: never) => patchPipeline(id, request, ports),
    ...extra,
  });
}

test("retry-stage naming only the stage reaches the engine as the stage and attempt it waits on", async () => {
  const pipeline = parkedPipeline();
  const requests: Array<Record<string, unknown>> = [];
  const p = await protocol({
    readPipelineRecord: (id: string) => (id === pipeline.id ? pipeline : null),
    patchPipeline: async (_id: string, request: Record<string, unknown>) => { requests.push(request); return { pipeline }; },
    callerAttribution: () => ({ kind: "manager", conversationId: "conversation_orchestrator", role: "orchestrator" }),
  });
  try {
    const named = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(named.isError).toBe(false);
    expect(requests.at(-1)).toMatchObject({ action: "retry-stage", expectedStageId: "build", expectedAttempt: 2 });
    expect(requests.at(-1)).not.toHaveProperty("stageId");
    expect(requests.at(-1)).not.toHaveProperty("launchId");

    /* A launch the caller names is passed as given, for the engine to judge. */
    await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build", launchId: "launch_older" });
    expect(requests.at(-1)).toMatchObject({ stageId: "build", launchId: "launch_older" });
    expect(requests.at(-1)).not.toHaveProperty("expectedAttempt");

    /* With no stage named, nothing is added: the engine picks the attempt. */
    await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage" });
    expect(requests.at(-1)).not.toHaveProperty("expectedStageId");
    expect(requests.at(-1)).not.toHaveProperty("stageId");

    /* A stage and a guard naming another stage are refused before the engine. */
    const count = requests.length;
    const conflicting = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build", expectedStageId: "review" });
    expect(conflicting.isError).toBe(true);
    expect(conflicting.raw).toContain("STAGE_CHANGED");
    expect(requests.length).toBe(count);
  } finally {
    await p.close();
  }
});

test("retry-stage by stage retries a stage whose agent started and ended on a fail verdict", async () => {
  const pipeline = parkedPipeline();
  savePipelines([pipeline]);
  const p = await engineWithReceipts(receiptFor("completed"));
  try {
    const read = await p.call("get_pipeline", { pipelineId: pipeline.id, stageId: "build" });
    expect(read.answer).toMatchObject({ attempt: { launchId: LAUNCH } });

    const retried = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(retried.raw).not.toContain("retry was cancelled");
    expect(retried.isError, retried.raw).toBe(false);
    /* Accepted: the lane leaves its park and re-provisions for attempt 3. */
    expect(loadPipelines()[0]!.state).not.toBe("needs_decision");
  } finally {
    await p.close();
  }
});

const failedSuspensionCases = [
  ["split", "confirmed exit"],
  ["split", "missing exit"],
  ["split", "new generation"],
  ["split", "queued delivery"],
  ["split", "delivery during writer admission"],
  ["split", "registry writer busy"],
  ["shared", "confirmed exit"],
  ["shared", "delivery during writer admission"],
  ["shared", "host claim during writer admission"],
] as const;
const pausedResumeCases = [
  ["split", "confirmed exit"],
  ["split", "stopped by the pause"],
  ["shared", "pending override"],
  ["split", "missing exit"],
  ["split", "live host"],
  ["split", "guarded decision"],
  ["split", "guarded retry"],
  ["split", "successor reservation"],
  ["split", "delivery at commit"],
  ["split", "delivery at decision commit"],
] as const;

test.each(failedSuspensionCases)("retry-stage preserves a failed suspension with %s storage and %s", (layout, custody) =>
  exerciseSuspendedStage(layout, "retry-stage", custody));
test.each(pausedResumeCases)("resume of a paused running stage with %s storage and %s", (layout, custody) =>
  exerciseSuspendedStage(layout, "resume", custody));

async function exerciseSuspendedStage(layout: "split" | "shared", action: "retry-stage" | "resume",
  custody: (typeof failedSuspensionCases | typeof pausedResumeCases)[number][1]) {
  const resuming = action === "resume";
  const root = fs.mkdtempSync(path.join(sandbox, "suspended-"));
  const pipeline = parkedPipeline();
  pipeline.repoDir = path.join(root, "repo");
  Object.assign(pipeline, pipelineIdentity(pipeline.id, pipeline.task, pipeline.repoDir));
  const checkout = pipeline.worktreeDir;
  fs.mkdirSync(pipeline.repoDir);
  const stage = pipeline.stages[0]!;
  stage.account = "spare";
  stage.prompt = "Continue work in the existing checkout.";
  pipeline.publication = "internal";
  pipeline.cursor!.state = "running";
  pipeline.stateDetail = "stage host exited after recovery was cancelled";
  const gitIn = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: {
      ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const git = (...args: string[]) => gitIn(checkout, ...args);
  // The controller launches only into a worktree its own repository registered.
  gitIn(pipeline.repoDir, "init", "--initial-branch", "main");
  gitIn(pipeline.repoDir, "-c", "user.name=Fixture", "-c", "user.email=fixture", "commit", "--allow-empty", "-m", "Fixture repository");
  gitIn(pipeline.repoDir, "worktree", "add", "-b", pipeline.branch, checkout);
  const work = path.join(checkout, "work.txt");
  fs.writeFileSync(work, "Before the attempt\n");
  git("add", "work.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture", "commit", "-m", "Fixture base");
  pipeline.lastPassedCommit = git("rev-parse", "HEAD");
  fs.writeFileSync(work, "Uncommitted work\n");
  const notes = path.join(checkout, "notes.txt");
  fs.writeFileSync(notes, "Untracked notes\n");
  const changes = git("diff");

  const stateDir = process.env.LLV_STATE_DIR!;
  const stateFile = path.join(layout === "shared" ? root : stateDir, "state.sqlite");
  const registryFile = layout === "shared" ? stateFile : path.join(root, "registry.sqlite");
  const registryJson = path.join(root, "registry.json");
  const openRegistry = () => {
    if (layout === "split") {
      return new AgentRegistry(registryJson, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename: registryFile });
    }
    // Open the shared file named by the published descriptor.
    new Database(registryFile, { create: true }).close();
    publishRegistryBackendIdentity(registryJson, "sqlite", registryFile);
    const registryMode = process.env[REGISTRY_BACKEND_ENV];
    delete process.env[REGISTRY_BACKEND_ENV];
    try {
      return new AgentRegistry(registryJson, undefined, undefined, { resolveBackendIdentity: true });
    } finally {
      if (registryMode !== undefined) process.env[REGISTRY_BACKEND_ENV] = registryMode;
    }
  };
  const registry = openRegistry();
  const receipts = new SqliteMcpReceiptStore(path.join(root, "mcp.sqlite"));
  const previousRegistry = agentRegistry();
  setAgentRegistryForTests(registry);
  const stopTick = registerPipelineTick(async () => {});
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const exited = new Promise<number | null>(resolve => child.once("exit", resolve));
  const run = (lane: Pipeline) => lane.runs.find(item => item.stageId === stage.id)!;
  const reservation = (round: number, accountId: string | null, clientAttemptId: string) => {
    const result = registry.beginSpawnRequest({ engine: "codex", cwd: checkout, transport: "structured", accountId, clientAttemptId,
      launchProfile: { title: `Suspended stage fixture ${round}` },
      conversationId: `conversation_suspended_${round}`, memberships: [{ kind: "pipeline", containerId: pipeline.id,
        role: "builder", slot: `${stage.id}:${round}`, stageId: stage.id, stageOrder: 0, round, parentConversationId: null }] });
    if (result.kind !== "created") throw new Error(`unexpected fixture reservation: ${result.kind}`);
    return result.receipt;
  };
  const settle = (launchId: string, generation: number, accountId: string, hostExitProcess?: ReturnType<typeof captureProcessIdentity>) => {
    const key = { engine: "codex" as const, sessionId: `00000000-0000-4000-8000-00000000000${generation}` };
    const artifactPath = path.join(process.env.LLV_CODEX_HOME!, `rollout-2026-01-01T00-00-00-${key.sessionId}.jsonl`);
    fs.writeFileSync(artifactPath, JSON.stringify({ type: "session_meta", payload: { id: key.sessionId, cwd: checkout } }) + "\n");
    expect(registry.settleSpawn(launchId, { key, artifactPath, cwd: checkout, accountId, structuredHostOperationId: launchId,
      status: hostExitProcess ? "dead" : "unhosted", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null, hostExitProcess }).kind).toBe("settled");
    return { sessionId: key.sessionId, transcript: artifactPath };
  };
  let p: Awaited<ReturnType<typeof protocol>> | undefined;
  let writer: Database | undefined;
  let deliveryRace: Promise<{ waited: boolean; delivery: ReturnType<typeof registry.holdDelivery> }> | undefined;
  let claimRace: Promise<{ launchId: string; claimOwner: string; claimEpoch: number }> | undefined;
  try {
    if (layout === "shared") process.env.LLV_STATE_DIR = root;
    const identity = captureProcessIdentity(child.pid!);
    if (custody !== "missing exit") observeHostExit(child, identity);
    const original = reservation(2, "limited", "fixture-original-attempt");
    const { sessionId, transcript } = settle(original.launchId, 2, "limited", identity);
    setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    if (custody !== "live host") {
      if (resuming) child.kill("SIGKILL");
      else child.stdin!.end();
      expect(await exited).toBe(resuming ? null : 0);
    }
    setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
    const exit = readHostExit(identity);
    if (custody === "missing exit" || custody === "live host") expect(exit?.exit).toBeNull();
    else expect(exit?.exit).toMatchObject(resuming ? { code: null, signal: "SIGKILL" } : { code: 0, signal: null });

    const startedAt = "2026-01-01T00:00:00.000Z";
    const completedAt = "2026-01-02T00:00:01.000Z";
    const condition = { kind: "usage_limit", scope: "usage", resetLabel: null, label: "Codex usage limit" };
    Object.assign(run(pipeline).attempts[1]!, { startedAt, completedAt, launchId: original.launchId, conversationId: original.conversationId,
      accountId: "limited", sessionId, agentPath: transcript, verdict: null, error: pipeline.stateDetail,
      suspension: { reason: "pause", detail: "Stage suspended", requestedAt: startedAt, stoppedAt: "2026-01-02T00:00:00.000Z",
        retryRequestedAt: "2026-01-02T00:00:02.000Z" },
      providerWait: { condition, text: "Usage limit reached", accountId: "limited", turnTs: Date.parse(startedAt), tries: 0,
        startedAt, resumeAt: completedAt, resetsAt: null, retryCancelled: true },
      providerRecoveries: [{ at: startedAt, condition, action: "wait", summary: "Waiting for account capacity" }],
    });
    if (resuming) {
      pipeline.state = "paused";
      pipeline.pausedState = "running";
      pipeline.pausedAt = "2026-01-02T00:00:00.000Z";
      pipeline.stateDetail = "Pipeline paused";
      pipeline.srcConversationId = "conversation_orchestrator";
      const attempt = run(pipeline).attempts[1]!;
      Object.assign(attempt, { state: "running", completedAt: null, error: null, output: "Retained producer output",
        suspension: { reason: "pause", detail: "Pipeline paused", requestedAt: pipeline.pausedAt, stoppedAt: pipeline.pausedAt,
          ...(custody === "stopped by the pause" ? { hostResident: true } : {}) } });
      delete attempt.providerWait;
      if (custody === "missing exit") {
        attempt.backgroundWait = { openedAt: startedAt, since: startedAt, until: "2026-01-03T00:01:00.000Z", silentSince: null, tasks: [] };
      }
      if (custody === "confirmed exit") {
        attempt.verdictRecovery = { state: "exhausted", checks: 3, maxChecks: 3, startedAt,
          lastCheckedAt: pipeline.pausedAt, nextCheckAt: null, reason: "Verdict missing before pause", messageTs: null };
      }
      if (custody === "pending override") {
        stage.prompt = "Use the pending override on the next attempt.";
        pipeline.graphEdits = [{ seq: 1, at: pipeline.pausedAt, actor: { kind: "operator" },
          action: "override-stage", stageId: stage.id, pipelineState: "paused", effect: "pending-next-attempt",
          appliesFromAttempt: 3, summary: "Update the prompt" }];
      }
    }
    savePipelines([pipeline]);
    const read = () => loadPipelines()[0]!;
    const before = read();
    const originalReceipt = registry.spawnReceipt(original.launchId);
    const registryReceipts = () => Object.values(registry.readOnlySnapshot().receipts);
    const production = defaultPipelinePorts();
    let injected = false;
    const spawns: Array<Parameters<PipelinePorts["spawnAgent"]>[0]> = [];
    const ports: PipelinePorts = { ...production, now: () => new Date().toISOString(), scheduleTick: () => {},
      structuredDeliveryPublication: () => "ready", drainHold: () => null, cpuPressureHold: () => null,
      engineReadiness: () => "connected",
      conversationAgentActive: async () => true,
      conversationHostProcess: async (...args) => {
        const host = await production.conversationHostProcess!(...args);
        if (!injected && custody === "new generation") {
          injected = true;
          const resumed = registry.beginSpawnRequest({ engine: "codex", cwd: checkout, accountId: "limited",
            launchProfile: { title: "Resumed stage fixture" },
            conversationId: original.conversationId, purpose: "resume-successor", clientAttemptId: "fixture-resume" });
          expect(resumed.kind).toBe("created");
          settle(resumed.receipt.launchId, 4, "limited");
        } else if (!injected && custody === "queued delivery") {
          injected = true;
          registry.holdDelivery(original.conversationId, "Continue the fixture", "fixture-delivery");
        }
        return host;
      },
      conversationDeliveryOutstanding: conversationId => {
        const outstanding = production.conversationDeliveryOutstanding!(conversationId);
        if (writer || conversationId !== original.conversationId) return outstanding;
        if (custody === "host claim during writer admission") {
          expect(outstanding).toBe(false);
          const stateWriter = new Database(stateFile);
          writer = stateWriter;
          stateWriter.exec("BEGIN IMMEDIATE");
          claimRace = new Promise<void>(resolve => setImmediate(resolve)).then(() => {
            const waited = stateLockWaitsInFlight().some(wait => wait.callSite === "state.transaction.pipelines");
            stateWriter.exec("ROLLBACK");
            expect(waited).toBe(true);
            const resume = registry.beginSpawnRequest({ engine: "codex", cwd: checkout, transport: "structured", accountId: "limited",
              launchProfile: { title: "Resume fixture" }, conversationId: original.conversationId, purpose: "resume-successor",
              expectedArtifactPath: transcript, clientAttemptId: "fixture-resume-claim" });
            expect(resume.kind).toBe("created");
            const claimed = registry.claimStructuredHost({ engine: "codex", sessionId }, captureProcessIdentity(process.pid), {
              allowUnhosted: true, setupHost: { kind: "codex-app-server", endpoint: "stdio:pending", process: null,
                eventCursor: 0, protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
            });
            if (!claimed?.claimOwner) throw new Error("fixture resume failed to claim the current generation");
            expect(production.spawnReceipt(original.launchId)?.generationMatches).toBe(true);
            expect(production.conversationDeliveryOutstanding!(original.conversationId)).toBe(false);
            return { launchId: resume.receipt.launchId, claimOwner: claimed.claimOwner, claimEpoch: claimed.claimEpoch };
          });
        } else if (custody === "delivery during writer admission") {
          expect(outstanding).toBe(false);
          const stateWriter = new Database(stateFile);
          writer = stateWriter;
          stateWriter.exec("BEGIN IMMEDIATE");
          deliveryRace = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
            try {
              const waited = stateLockWaitsInFlight().some(wait => wait.callSite === "state.transaction.pipelines");
              // With a shared file, release the blocking writer and give the
              // delivery the next write before yielding to the waiting retry.
              if (layout === "shared") stateWriter.exec("ROLLBACK");
              const delivery = layout === "shared"
                ? registry.holdDelivery(original.conversationId, "Continue the fixture", "fixture-race-delivery")
                : await registry.holdDeliveryOffLoop(original.conversationId, "Continue the fixture", "fixture-race-delivery");
              if (!delivery) throw new Error("fixture delivery failed to acquire the registry writer");
              const stored = registry.heldDeliveryById(delivery.id);
              if (!stored) throw new Error("fixture delivery is missing from the registry");
              return { waited, delivery: stored };
            } finally {
              if (stateWriter.inTransaction) stateWriter.exec("ROLLBACK");
            }
          });
        } else if (custody === "registry writer busy") {
          writer = new Database(registryFile);
          writer.exec("BEGIN IMMEDIATE");
        }
        return outstanding;
      },
      spawnAgent: async (input, reserved) => {
        spawns.push(input);
        const { round } = input.membership;
        if (round !== 3) throw new Error(`unexpected replacement round: ${round}`);
        const next = reservation(round, input.requestedAccountId, input.clientAttemptId);
        const accountId = next.accountId!;
        await reserved({ launchId: next.launchId, conversationId: next.conversationId, accountId });
        expect(run(read()).attempts.at(-1)).toMatchObject({ n: 3, launchId: next.launchId, accountId });
        expect(registry.spawnReceipt(next.launchId)).toMatchObject({ state: "starting", membershipAdmitted: true });
        return { launchId: next.launchId, conversationId: next.conversationId, accountId, paneId: null, ...settle(next.launchId, 3, accountId) };
      },
    };
    const patch: typeof patchPipeline = (id, request, _ports, ...authority) => patchPipeline(id, request, ports, ...authority);
    p = await protocol({ callerAttribution: () => ({ kind: "manager", conversationId: "conversation_orchestrator", role: "orchestrator" }),
      readPipelineRecord: getPipeline, patchPipeline: patch,
    }, receipts);
    const args = { pipelineId: pipeline.id, action: "retry-stage", stageId: stage.id };
    if (resuming) {
      if (custody === "successor reservation") {
        const next = registry.beginSpawnRequest({ engine: "codex", cwd: checkout, transport: "structured", accountId: "limited",
          launchProfile: { title: "Resume fixture" }, conversationId: original.conversationId,
          purpose: "resume-successor", clientAttemptId: "fixture-pending-successor" });
        expect(next.kind).toBe("created");
      }
      if (custody === "delivery at commit") {
        ports.withRetryRegistryWriter = (filename, validate, commit) => {
          registry.holdDelivery(original.conversationId, "Continue the fixture", "fixture-delivery-at-resume-commit");
          return production.withRetryRegistryWriter!(filename, validate, commit);
        };
      }
      const resume = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "resume" });
      const afterResume = read();
      const priorAttempt = run(before).attempts[1]!;
      const stoppedAttempt = run(afterResume).attempts[1]!;
      if (custody === "missing exit" || custody === "live host" || custody === "stopped by the pause") {
        expect(resume.isError, resume.raw).toBe(false);
        expect(afterResume).toMatchObject({ state: "running", pausedState: null, cursor: { state: "running" } });
        expect(stoppedAttempt).toMatchObject({ state: "running", verdict: null, completedAt: null,
          suspension: { requestedAt: afterResume.resumedAt } });
        expect(stoppedAttempt.suspension?.stoppedAt).toBeUndefined();
        expect(stoppedAttempt.backgroundWait).toEqual(priorAttempt.backgroundWait);
        expect(spawns).toHaveLength(0);
        expect(registryReceipts()).toHaveLength(1);
      } else if (custody === "successor reservation" || custody === "delivery at commit") {
        expect(resume.isError, resume.raw).toBe(true);
        expect(resume.raw).toContain("host exit or current custody could not be verified");
        expect(afterResume).toEqual(before);
        expect(spawns).toHaveLength(0);
        expect(registryReceipts()).toHaveLength(custody === "successor reservation" ? 2 : 1);
        if (custody === "delivery at commit") expect(production.conversationDeliveryOutstanding!(original.conversationId)).toBe(true);
      } else {
        expect(resume.isError, resume.raw).toBe(false);
        expect(afterResume).toMatchObject({ state: "needs_decision", pausedState: null, cursor: { stageId: stage.id, state: "pending" } });
        if (!afterResume.resumedAt || !afterResume.stateDetail) throw new Error("Resume did not record the decision time and exit reason");
        expect(afterResume.stateDetail).toContain("signal SIGKILL");
        expect(stoppedAttempt).toEqual({ ...priorAttempt, state: "needs_decision", verdict: { status: "needs_decision" },
          completedAt: afterResume.resumedAt, error: afterResume.stateDetail, pausedHostExit: afterResume.stateDetail });
        expect(afterResume.graphEdits).toEqual(before.graphEdits);
        if (custody === "confirmed exit") {
          ports.durableTurnEvidence = async () => ({ turn: "terminal", message: { text: '```json\n{"status":"pass"}\n```', ts: Date.now() } });
        }
        await tickPipelines([], ports);
        await tickPipelines([], ports);
        expect(read()).toMatchObject({ state: "needs_decision", stateDetail: afterResume.stateDetail });
        expect(run(read()).attempts).toHaveLength(2);
        expect(registryReceipts()).toHaveLength(1);
        expect(spawns).toHaveLength(0);

        if (custody === "guarded decision" || custody === "guarded retry" || custody === "delivery at decision commit") {
          const guard = { expectedStageId: stage.id, expectedAttempt: 2 };
          const guarded = custody !== "guarded retry" ? { pipelineId: pipeline.id, action: "resolve-decision",
            expectedRevision: pipelineRevision(read()), answer: "Continue in this checkout.", ...guard } : { ...args, ...guard };
          expect((await p.call("pipeline_action", { ...guarded, expectedAttempt: 1 })).raw).toContain("STAGE_CHANGED");
          if (custody === "delivery at decision commit") {
            const beforeAnswer = read();
            ports.withRetryRegistryWriter = (filename, validate, commit) => {
              registry.holdDelivery(original.conversationId, "Continue the fixture", "fixture-delivery-at-decision-commit");
              return production.withRetryRegistryWriter!(filename, validate, commit);
            };
            const refused = await p.call("pipeline_action", guarded);
            expect(refused.isError, refused.raw).toBe(true);
            expect(refused.raw).toContain("host exit or current custody could not be verified");
            expect(read()).toEqual(beforeAnswer);
            expect(registryReceipts()).toHaveLength(1);
            expect(spawns).toHaveLength(0);
          } else {
            const accepted = await p.call("pipeline_action", { ...guarded, clientRequestId: "fixture-continue-paused-exit" });
            expect(accepted.isError, accepted.raw).toBe(false);
            expect(run(read()).attempts).toHaveLength(3);
            expect(run(read()).attempts[2]).toMatchObject({ n: 3, state: "pending", launchId: null });
            expect(registryReceipts()).toHaveLength(1);
            await tickPipelines([], ports);
            await tickPipelines([], ports);
            expect(spawns).toHaveLength(1);
            expect(spawns[0]).toMatchObject({ cwd: checkout, membership: { stageId: stage.id, round: 3 } });
            expect(registryReceipts()).toHaveLength(2);
            const replay = await p.call("pipeline_action", { ...guarded, clientRequestId: "fixture-continue-paused-exit" });
            expect(replay.answer.replayed).toBe(true);
            expect(run(read()).attempts).toHaveLength(3);
            expect(spawns).toHaveLength(1);
          }
        }
      }
      expect(fs.readFileSync(transcript, "utf8")).toContain(sessionId);
      expect(git("rev-parse", "HEAD")).toBe(pipeline.lastPassedCommit);
    } else if (custody === "confirmed exit") {
      const guarded = { ...args, expectedStageId: stage.id, expectedAttempt: 2 };
      const keys = ["fixture-retry", "fixture-concurrent-retry"];
      const replies = await Promise.all(keys.map(clientRequestId => p!.client.callTool({ name: "pipeline_action", arguments: { ...guarded, clientRequestId } })));
      const accepted = replies.findIndex(result => result.isError !== true);
      expect(replies.filter(result => result.isError !== true), JSON.stringify(replies)).toHaveLength(1);
      expect(JSON.stringify(replies[1 - accepted])).toContain("STAGE_CHANGED");
      expect(replies[accepted]!.structuredContent).toMatchObject({ state: "running", cursor: { stageId: stage.id, state: "pending" } });
      expect(read()).toMatchObject({ state: "running", cursor: { stageId: stage.id, state: "pending" } });
      expect(run(read()).attempts).toHaveLength(3);
      expect(run(read()).attempts[2]).toMatchObject({ n: 3, state: "pending", launchId: null });
      expect(registryReceipts()).toHaveLength(1);
      await tickPipelines([], ports);
      expect((await p.call("pipeline_action", { ...guarded, clientRequestId: keys[accepted] })).answer.replayed).toBe(true);
      await tickPipelines([], ports);
      expect(spawns, read().stateDetail ?? undefined).toHaveLength(1);
      expect(spawns[0]).toMatchObject({ cwd: checkout, requestedAccountId: "spare", membership: { containerId: pipeline.id, stageId: stage.id, round: 3 } });
      expect(run(read()).attempts).toHaveLength(3);
      const next = run(read()).attempts[2]!;
      expect(next).toMatchObject({ n: 3, accountId: "spare" });
      expect(registryReceipts()).toHaveLength(2);
      expect(registry.spawnReceiptForClientAttempt(spawns[0]!.clientAttemptId)).toMatchObject({ launchId: next.launchId, state: "completed", accountId: "spare", cwd: checkout });
    } else if (custody === "host claim during writer admission") {
      const guarded = { ...args, expectedStageId: stage.id, expectedAttempt: 2, clientRequestId: "fixture-retry-active-claim" };
      const result = await p.call("pipeline_action", guarded);
      const resume = (await claimRace)!;
      const afterRefusal = read();
      await tickPipelines([], ports);
      const replay = await p.call("pipeline_action", guarded);
      expect({ refused: result.isError, replayRefused: replay.isError, attempts: run(read()).attempts.length, dispatches: spawns.length })
        .toEqual({ refused: true, replayRefused: true, attempts: 2, dispatches: 0 });
      expect(result.raw).toContain("unresolved registry writer custody");
      expect(replay.raw).toContain("unresolved registry writer custody");
      expect(replay.answer.replayed).toBe(true);
      expect(afterRefusal).toEqual(before);
      expect(read()).toMatchObject({ state: before.state, cursor: before.cursor });
      expect(registryReceipts()).toHaveLength(2);
      expect(registry.spawnReceipt(resume.launchId)).toMatchObject({
        state: "starting", purpose: "resume-successor", conversationId: original.conversationId,
      });
      expect(registry.hostEntry({ engine: "codex", sessionId })).toMatchObject({ claimOwner: resume.claimOwner, claimEpoch: resume.claimEpoch });
    } else if (custody === "delivery during writer admission") {
      const guarded = { ...args, expectedStageId: stage.id, expectedAttempt: 2, clientRequestId: "fixture-retry-writer-race" };
      const result = await p.call("pipeline_action", guarded);
      const race = await deliveryRace;
      expect(race).toMatchObject({ waited: true, delivery: { conversationId: original.conversationId, state: "assigned" } });
      const afterRefusal = read();
      await tickPipelines([], ports);
      const replay = await p.call("pipeline_action", guarded);
      expect({ refused: result.isError, replayRefused: replay.isError, attempts: run(read()).attempts.length, dispatches: spawns.length })
        .toEqual({ refused: true, replayRefused: true, attempts: 2, dispatches: 0 });
      expect(result.raw).toContain("pending delivery or continuation custody");
      expect(replay.raw).toContain("pending delivery or continuation custody");
      expect(replay.answer.replayed).toBe(true);
      expect(afterRefusal).toEqual(before);
      expect(read()).toMatchObject({ state: before.state, cursor: before.cursor });
      expect(registryReceipts()).toHaveLength(1);
      expect(registry.heldDeliveryById(race!.delivery.id)).toEqual(race!.delivery);
    } else {
      const result = await p.call("pipeline_action", args);
      expect(result.isError, result.raw).toBe(true);
      const refusal = custody === "queued delivery" ? "pending delivery or continuation custody"
        : custody === "registry writer busy" ? "registry writer was unavailable"
        : "host exit and current custody could not be verified";
      expect(result.raw).toContain(refusal);
      expect(read()).toEqual(before);
      expect(registryReceipts()).toHaveLength(custody === "new generation" ? 2 : 1);
      if (custody === "new generation") expect(production.spawnReceipt(original.launchId)?.generationMatches).toBe(false);
      expect(spawns).toHaveLength(0);
      if (custody === "queued delivery") expect(production.conversationDeliveryOutstanding!(original.conversationId)).toBe(true);
    }
    if (!resuming) expect(run(read()).attempts.slice(0, 2)).toEqual(run(before).attempts);
    expect(registry.spawnReceipt(original.launchId)).toEqual(originalReceipt);
    expect(readHostExit(identity)).toEqual(exit);
    expect(read()).toMatchObject({ id: pipeline.id, branch: pipeline.branch, worktreeDir: checkout });
    expect(git("branch", "--show-current")).toBe(pipeline.branch);
    expect(git("diff")).toBe(changes);
    expect(fs.readFileSync(work, "utf8")).toBe("Uncommitted work\n");
    expect(fs.readFileSync(notes, "utf8")).toBe("Untracked notes\n");
  } finally {
    await claimRace?.catch(() => undefined);
    await deliveryRace?.catch(() => undefined);
    writer?.close();
    setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
    if (child.exitCode === null && child.signalCode === null && !child.stdin!.writableEnded) child.stdin!.end();
    await exited;
    await p?.close();
    stopTick();
    setAgentRegistryForTests(previousRegistry);
    process.env.LLV_STATE_DIR = stateDir;
    registry.close();
    receipts.close();
  }
}

test("retry-stage by stage still retries a launch that failed, with or without its launchId", async () => {
  for (const launchId of [undefined, LAUNCH]) {
    const pipeline = parkedPipeline({ launchFailed: true });
    savePipelines([pipeline]);
    const p = await engineWithReceipts(receiptFor("failed"));
    try {
      const retried = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build", ...(launchId ? { launchId } : {}) });
      expect(retried.isError, retried.raw).toBe(false);
      expect(loadPipelines()[0]!.state).not.toBe("needs_decision");
    } finally {
      await p.close();
    }
  }
});

test("retry-stage naming the completed launch of a stage whose host was lost retries it (#1871)", async () => {
  /* The card and get_pipeline both name the attempt's launch. Its launch
     completed; a restart then lost the host before the stage reported, so the
     stage ended on its own and the named launch says nothing more than that. */
  const pipeline = parkedPipeline();
  const latest = pipeline.runs.find((run) => run.stageId === "build")!.attempts.at(-1)!;
  Object.assign(latest, { verdict: null, error: "historical attempt completed without a valid final JSON verdict" });
  pipeline.stateDetail = latest.error;
  savePipelines([pipeline]);
  const p = await engineWithReceipts(receiptFor("completed"));
  try {
    const retried = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build", launchId: LAUNCH });
    expect(retried.raw).not.toContain("retry was cancelled");
    expect(retried.isError, retried.raw).toBe(false);
    expect(loadPipelines()[0]!.state).not.toBe("needs_decision");
  } finally {
    await p.close();
  }
});

test("retry-stage by stage is refused with STAGE_CHANGED when the lane waits on another stage or attempt", async () => {
  const pipeline = parkedPipeline();
  savePipelines([pipeline]);
  const p = await engineWithReceipts(receiptFor("completed"));
  try {
    const otherStage = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "review" });
    expect(otherStage.isError).toBe(true);
    expect(otherStage.raw).toContain("STAGE_CHANGED");
    expect(otherStage.raw).toContain("expectedStageId");
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
  } finally {
    await p.close();
  }

  /* The record the tool read still showed attempt 1; the engine sees attempt 2. */
  const stale = structuredClone(pipeline);
  stale.runs.find((run) => run.stageId === "build")!.attempts.pop();
  const q = await engineWithReceipts(receiptFor("completed"), { readPipelineRecord: (id: string) => (id === stale.id ? stale : null) });
  try {
    const olderAttempt = await q.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(olderAttempt.isError).toBe(true);
    expect(olderAttempt.raw).toContain("STAGE_CHANGED");
    expect(olderAttempt.raw).toContain("expectedAttempt");
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
  } finally {
    await q.close();
  }
});

test("retry-stage on a stage whose attempt never launched is fenced the same way", async () => {
  const pipeline = parkedPipeline({ launchFailed: true, launchId: null });
  const requests: Array<Record<string, unknown>> = [];
  const p = await protocol({
    readPipelineRecord: (id: string) => (id === pipeline.id ? pipeline : null),
    patchPipeline: async (_id: string, request: Record<string, unknown>) => { requests.push(request); return { pipeline }; },
    callerAttribution: () => ({ kind: "manager", conversationId: "conversation_orchestrator", role: "orchestrator" }),
  });
  try {
    const answer = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(answer.isError).toBe(false);
    expect(requests.at(-1)).toMatchObject({ action: "retry-stage", expectedStageId: "build", expectedAttempt: 2 });
    expect(requests.at(-1)).not.toHaveProperty("stageId");
    expect(requests.at(-1)).not.toHaveProperty("launchId");

  } finally {
    await p.close();
  }
});

/** The build attempt ran for a long time and a provider error then parked it,
    while its launch receipt never closed (#3760). */
function providerCutPipeline(): Pipeline {
  const pipeline = parkedPipeline();
  const latest = pipeline.runs.find((run) => run.stageId === "build")!.attempts.at(-1)!;
  const detail = "stage cut by provider error after 0 tries; last: API Error: Connection lost";
  Object.assign(latest, { state: "needs_decision", verdict: null, error: detail, sessionId: "session_build_2",
    agentPath: path.join(sandbox, "build-2.jsonl"), completedAt: "2026-01-02T00:00:00.000Z" });
  pipeline.cursor = { ...pipeline.cursor!, state: "running" };
  pipeline.stateDetail = detail;
  return pipeline;
}

test("retry-stage retries a stage parked after it ran while its launch receipt is still open, stopping its host first (#3760)", async () => {
  const pipeline = providerCutPipeline();
  savePipelines([pipeline]);
  const stops: string[] = [];
  const spawnReceipt = receiptFor("path-pending");
  const ports = { ...defaultPipelinePorts(), spawnReceipt,
    spawnReceiptState: (launchId: string) => spawnReceipt(launchId)?.state ?? null,
    claimSpawnRetry: () => "claimed" as const,
    stopStageAgent: async (target: { conversationId?: string | null }) => { stops.push(String(target.conversationId)); return { outcome: "stopped" as const }; } };
  const p = await protocol({
    callerAttribution: () => ({ kind: "manager", conversationId: "conversation_orchestrator", role: "orchestrator" }),
    readPipelineRecord: getPipeline,
    patchPipeline: (id: string, request: never) => patchPipeline(id, request, ports as never),
  });
  try {
    const retried = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(retried.isError, retried.raw).toBe(false);
    expect(stops).toEqual(["conversation_build_2"]);
    expect(loadPipelines()[0]!.state).not.toBe("needs_decision");
  } finally {
    await p.close();
  }
});

test("that retry is refused, and the lane stays parked, while the old host has not confirmed its stop (#3760)", async () => {
  const pipeline = providerCutPipeline();
  savePipelines([pipeline]);
  const spawnReceipt = receiptFor("path-pending");
  const ports = { ...defaultPipelinePorts(), spawnReceipt,
    spawnReceiptState: (launchId: string) => spawnReceipt(launchId)?.state ?? null,
    claimSpawnRetry: () => "claimed" as const,
    stopStageAgent: async () => ({ outcome: "unconfirmed" as const, error: "the host is still running" }) };
  const p = await protocol({
    callerAttribution: () => ({ kind: "manager", conversationId: "conversation_orchestrator", role: "orchestrator" }),
    readPipelineRecord: getPipeline,
    patchPipeline: (id: string, request: never) => patchPipeline(id, request, ports as never),
  });
  try {
    const retried = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(retried.isError).toBe(true);
    const after = loadPipelines()[0]!;
    expect(after.state).toBe("needs_decision");
    expect(after.runs.find((run) => run.stageId === "build")!.attempts.length).toBe(pipeline.runs.find((run) => run.stageId === "build")!.attempts.length);
  } finally {
    await p.close();
  }
});

test("a launch that never produced a turn keeps its open receipt refusal (#3760)", async () => {
  const pipeline = parkedPipeline();
  const latest = pipeline.runs.find((run) => run.stageId === "build")!.attempts.at(-1)!;
  Object.assign(latest, { state: "needs_decision", verdict: null, error: "provider recovery parked", agentPath: null, sessionId: null });
  pipeline.stateDetail = latest.error;
  savePipelines([pipeline]);
  const p = await engineWithReceipts(receiptFor("path-pending"));
  try {
    const retried = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(retried.isError).toBe(true);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
  } finally {
    await p.close();
  }
});

// Retained records use the attempt's settlement, even when launch publication
// stopped before its acknowledgement. Reading them needs no migration.
test.each(["starting", "pane-bound", "path-pending", "prompt-delivered", "host-verified", "completed", "failed", "conflicted", null] as const)
("settled attempt retries through loopback MCP with a retained %s launch", async state => {
  for (const explicit of [false, true]) {
    const pipeline = parkedPipeline();
    const latest = pipeline.runs.find(run => run.stageId === "build")!.attempts.at(-1)!;
    Object.assign(latest, { startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-02T00:00:00.000Z" });
    savePipelines([pipeline]);
    const old = structuredClone(loadPipelines()[0]!.runs.find(run => run.stageId === "build")!.attempts.at(-1)!);
    let claims = 0;
    const receipt = state ? { ...receiptFor(state)(LAUNCH)!, error: 'structured launch recovery: {"phase":"uncertain","startedAt":1,"checks":0,"nextTryAt":1,"reason":"first-message acknowledgement pending"}' } : null;
    const p = await protocol({
      callerAttribution: () => ({ kind: "manager", conversationId: "conversation_orchestrator", role: "orchestrator" }),
      readPipelineRecord: getPipeline,
      patchPipeline: (id: string, request: never) => patchPipeline(id, request, {
        ...defaultPipelinePorts(), now: () => "2026-01-03T00:00:00.000Z",
        spawnReceipt: () => receipt, spawnReceiptState: () => state,
        claimSpawnRetry: () => { claims++; return "claimed"; },
      }),
    });
    try {
      const args = { pipelineId: pipeline.id, action: "retry-stage", stageId: "build", ...(explicit ? { launchId: LAUNCH } : {}), clientRequestId: "settled-retry" };
      const result = await p.call("pipeline_action", args);
      expect(result.isError, result.raw).toBe(false);
      expect((await p.call("pipeline_action", args)).answer.replayed).toBe(true);
      expect(claims).toBe(0);
      const after = loadPipelines()[0]!;
      expect(after.state).not.toBe("needs_decision");
      expect(after.runs.find(run => run.stageId === "build")!.attempts.at(-1)).toEqual(old);
      expect(receipt?.state ?? null).toBe(state);
    } finally { await p.close(); }
  }
});

test.each(["neither", "verdict only", "completion only"] as const)
("unsettled path-pending launch stays fenced with %s settlement through loopback MCP", async settlement => {
  const pipeline = parkedPipeline();
  const latest = pipeline.runs.find(run => run.stageId === "build")!.attempts.at(-1)!;
  Object.assign(latest, { state: "needs_decision", agentPath: null, sessionId: null,
    verdict: settlement === "verdict only" ? { status: "fail" } : null,
    completedAt: settlement === "completion only" ? "2026-01-02T00:00:00.000Z" : null });
  savePipelines([pipeline]);
  const before = structuredClone(loadPipelines()[0]);
  const p = await engineWithReceipts(receiptFor("path-pending"));
  try {
    const result = await p.call("pipeline_action", { pipelineId: pipeline.id, action: "retry-stage", stageId: "build" });
    expect(result.isError, result.raw).toBe(true);
    expect(result.raw).toContain("still path-pending");
    expect(loadPipelines()[0]).toEqual(before);
  } finally { await p.close(); }
});
